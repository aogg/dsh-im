import { getGroupHistoryStore } from '../../group-history-runtime.mjs';
import { getImageInputSettingsStore } from '../../../../src/channels/shared/image-input-settings-store.mjs';
import { t } from '../../../../src/channels/shared/i18n.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { unlink } from 'node:fs/promises';
import * as Lark from '@larksuiteoapi/node-sdk';
import HttpsProxyAgent from 'https-proxy-agent';
import { createConnectionSupervisor } from './connection-supervisor.mjs';
import { createHarnessCommandExecutor } from '../../harness-command-executor.mjs';
import { harnessConnection } from '../../harness-connection.mjs';
import { createHarnessSessionExecutors } from '../../harness-session-coordinator.mjs';
import {
  getInboundTtlRuntime,
  registerInboundTtlWorkspaces,
} from '../../inbound-ttl-runtime.mjs';
import { verifyFeishuApp } from '../../../../src/channels/feishu/feishu-app.mjs';
import { FeishuRuntime } from '../../../../src/channels/feishu/feishu-runtime.mjs';
import { HarnessClient } from '../../../../src/channels/feishu/harness-client.mjs';
import {
  LEGACY_FEISHU_SECRET_REF,
  PluginConfigStore,
} from '../../../../src/channels/feishu/plugin-config-store.mjs';
import { MultiBotDshFeishuController } from '../../../../src/channels/feishu/multi-bot-controller.mjs';
import { StateStore } from '../../../../src/channels/feishu/state-store.mjs';
import {
  BotWorkspaceStore,
  constrainConfiguredBotWorkspaces,
  createBotWorkspaceScope,
  createWorkspaceAwareController,
  observeBotWorkspaceRemovals,
} from '../../../../src/channels/shared/bot-workspace-store.mjs';
import { prepareBotWorkspace } from '../../../../src/channels/shared/default-workspace.mjs';
import { listAgentPresetCatalog } from '../../../../src/channels/shared/agent-preset.mjs';
import { listModelCatalog } from '../../../../src/channels/shared/model-setting.mjs';
import { createDeliveryAdapter, configuredSessionSyncTargets, sessionSyncTarget } from '../../delivery-adapter.mjs';
import { BOT_SESSIONS_ENDPOINTS, createBotSessionsHandler } from '../../bot-sessions-rpc.mjs';
import {
  accessPolicyProvider,
  initialAccessPolicyFor,
  newBotAccessPolicyFor,
} from '../shared/access-policy-production.mjs';

// The WebSocket agent built here is only used for the Feishu long connection,
// whose endpoint is open.feishu.cn (Feishu) or open.larksuite.com (Lark).
// Honor NO_PROXY/no_proxy for those hosts so users with blanket proxy
// environments exported in their shell (Clash/V2Ray etc.) keep a direct
// connection to Feishu instead of routing the WSS handshake through the proxy.
const LONG_CONNECTION_HOSTS = ['open.feishu.cn', 'open.larksuite.com'];

function hostExcludedByNoProxyEntry(host, entry) {
  if (entry === '*') return true;
  const bare = entry.startsWith('.') ? entry.slice(1) : entry;
  if (!bare) return false;
  return host === bare || host.endsWith(`.${bare}`);
}

function longConnectionExcludedByNoProxy(env) {
  for (const key of ['no_proxy', 'NO_PROXY']) {
    const value = env?.[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const entries = value.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (LONG_CONNECTION_HOSTS.some((host) => entries.some((entry) => hostExcludedByNoProxyEntry(host, entry)))) {
      return true;
    }
  }
  return false;
}

function webSocketProxyUrl(env) {
  if (longConnectionExcludedByNoProxy(env)) return undefined;
  for (const key of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']) {
    const value = env?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export function createFeishuWebSocketAgent(
  env,
  createAgent = (url) => new HttpsProxyAgent(url),
) {
  const proxyUrl = webSocketProxyUrl(env);
  return proxyUrl ? createAgent(proxyUrl) : undefined;
}

function pluginPaths(config) {
  const dshHome = resolve(config.dshHome
    ?? process.env.DSH_HOME
    ?? join(homedir(), '.dsh'));
  const root = resolve(config.dataDir ?? join(dshHome, 'integrations', 'dsh-feishu'));
  return {
    root,
    config: resolve(config.configPath ?? join(root, 'config.json')),
    legacyState: resolve(config.statePath ?? join(root, 'state.json')),
    bots: resolve(config.botsDir ?? join(root, 'bots')),
    workspaces: resolve(config.workspacesPath ?? join(root, 'workspaces.json')),
  };
}

/**
 * Assemble the production controller from DSH Host services and local plugin
 * classes. No bridge process or environment App credentials are required.
 */
export async function createProductionController(ctx, config = {}, internals = {}) {
  if (!ctx?.credentials) throw new TypeError('dsh-feishu requires ctx.credentials');
  const connection = harnessConnection(ctx, config, { competitiveApprovals: true });

  const lark = internals.lark ?? Lark;
  const Controller = internals.Controller ?? MultiBotDshFeishuController;
  const ConfigStore = internals.ConfigStore ?? PluginConfigStore;
  const SessionStateStore = internals.StateStore ?? StateStore;
  const Harness = internals.HarnessClient ?? HarnessClient;
  const Runtime = internals.FeishuRuntime ?? FeishuRuntime;
  const verify = internals.verifyFeishuApp ?? verifyFeishuApp;
  const verifyApp = (options) => verify({
    ...options,
    httpInstance: lark.defaultHttpInstance,
  });
  const createSupervisor = internals.createConnectionSupervisor ?? createConnectionSupervisor;
  const logger = typeof ctx.logger === 'function'
    ? ctx.logger('dsh-feishu')
    : (ctx.logger ?? console);
  const agentPresetCatalog = () => listAgentPresetCatalog(ctx);
  const paths = pluginPaths(config);
  const configStore = await new ConfigStore(paths.config).load();
  const { defaultWorkspace, ungroupedWorkspace } = await prepareBotWorkspace(config);
  const WorkspaceStore = internals.WorkspaceStore ?? BotWorkspaceStore;
  const workspaces = internals.workspaces
    ?? await new WorkspaceStore(paths.workspaces, { defaultWorkspace, ungroupedWorkspace, groupByAgentPreset: config.groupByAgentPreset }).load();
  const canListConfiguredBots = typeof configStore.list === 'function';
  const listConfiguredBots = () => canListConfiguredBots ? configStore.list() : [];
  const configuredBots = listConfiguredBots();
  if (canListConfiguredBots) {
    await workspaces.reconcile(configuredBots.map((bot) => bot.id));
  }
  await Promise.all(configuredBots.map((bot) => workspaces.ensure(bot.id, {
    defaultAgentPreset: config.agentPreset,
    initialAccessPolicy: initialAccessPolicyFor('feishu', bot),
  })));
  const observedConfigStore = typeof configStore.removeBot === 'function'
    ? observeBotWorkspaceRemovals(configStore, {
        workspaces,
        method: 'removeBot',
        botIdFromRemoved: (removed) => removed.id,
        saveMethod: 'saveBot',
        botIdFromSave: (bot) => bot?.id,
      })
    : configStore;
  // State is lazy per bot. A corrupt legacy file can therefore fail only the
  // migrated bot and cannot prevent healthy v2 bots from starting.
  const stateStores = new Map();
  const statePathFor = (botConfig) => !botConfig.id
    || !botConfig.secretRef
    || botConfig.secretRef === LEGACY_FEISHU_SECRET_REF
    ? paths.legacyState
    : resolve(paths.bots, botConfig.id, 'state.json');
  // 来源档案（提问通知按来源路由的反查兜底）：飞书绑定/采纳会话成功
  // （state.setSession 落库成功）时，把 {botId, conversationKey, sessionId}
  // 记入宿主侧 bot-session-registry。聊天切走、活绑定消失后，提问通知仍能
  // 按档案把交互提问卡送回来源聊天。记录失败绝不影响绑定本身；宿主侧未提供
  // 档案（旧版本宿主/测试环境）时零包装直通，行为与从前完全一致。
  const recordSessionOrigin = typeof config.deliveryService?.rememberConversationSession === 'function'
    ? config.deliveryService.rememberConversationSession.bind(config.deliveryService)
    : null;
  const originRecordingStates = new Map();
  const withSessionOriginRecording = (state, botId) => {
    if (!recordSessionOrigin || typeof botId !== 'string' || !botId) return state;
    let wrapped = originRecordingStates.get(state);
    if (wrapped) return wrapped;
    wrapped = new Proxy(state, {
      get(target, property) {
        if (property === 'setSession') {
          return async (key, sessionId, ...args) => {
            const result = await target.setSession(key, sessionId, ...args);
            // setSession 返回 false 表示工作区 scope 拒绝了这次绑定，不能记档。
            if (result !== false && typeof key === 'string' && key
              && typeof sessionId === 'string' && sessionId) {
              try {
                recordSessionOrigin(botId, 'feishu', key, sessionId);
              } catch {
                // 档案只是反查兜底，写入失败不必追溯。
              }
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    originRecordingStates.set(state, wrapped);
    return wrapped;
  };
  const stateFor = async (botConfig) => {
    const stateKey = botConfig.id ?? '__legacy__';
    let state = stateStores.get(stateKey);
    if (!state) {
      state = await new SessionStateStore(statePathFor(botConfig)).load();
      stateStores.set(stateKey, state);
    }
    // 包装层按 state 缓存（恒等稳定：连接测试/绑定锁按对象身份取锁），
    // delivery-adapter 的绑定与 workspace scope 的采纳共用同一条记录路径。
    return withSessionOriginRecording(state, botConfig.id);
  };
  const stateForBotId = async (botId) => {
    const botConfig = listConfiguredBots().find((bot) => bot.id === botId);
    if (!botConfig) throw new Error('Unknown Feishu bot');
    return stateFor(botConfig);
  };
  // 启动归位：未绑定通知工作区的机器人固定在默认 IM 工作区（默认即
  // $DSH_HOME/im），历史漂移的记录连同旧会话绑定一起被拉回，防止旧工作区
  // 的会话把新回合继续带去别的目录。单台失败只记日志，不阻断渠道启动。
  await constrainConfiguredBotWorkspaces({
    workspaces,
    botIds: configuredBots.map((bot) => bot.id),
    clearSessionsFor: (botId) => stateForBotId(botId).then((state) => state.clearSessions()),
    // 归位按新语义不清任何已有绑定（只影响后续新建会话）；旧行为由开关打开。
    switchScope: config.workspaceSwitchScope,
    logger,
  });
  /**
   * 同一份状态的同步读取（只返回已加载的）。给 deliveryService 的同步会话反查
   * 用：未加载的机器人返回 null，而不是在同步路径里启动磁盘读取。
   */
  const loadedStateForBotId = (botId) => {
    const botConfig = listConfiguredBots().find((bot) => bot.id === botId);
    if (!botConfig) return null;
    return stateStores.get(botConfig.id ?? '__legacy__') ?? null;
  };
  // Session-sync mirror targets: which synced DMs (openId) belong to a
  // Session. Resolved lazily per turn start so rebinding a delivery target
  // takes effect without a restart.
  const sessionSyncTargetsFor = async (sessionId) => {
    if (typeof workspaces.listSessionSyncTargets !== 'function') return [];
    const matches = [];
    for (const entry of configuredSessionSyncTargets(workspaces)) {
      let state;
      try {
        state = await stateForBotId(entry.botId);
      } catch {
        continue;
      }
      let bound;
      try {
        bound = entry.dsBotId
          ? (await config.deliveryService?.dsBot?.resolve(entry.dsBotId))?.sessionId
          : state?.snapshot?.().sessions?.[entry.conversationKey];
      } catch {
        continue;
      }
      if (bound !== sessionId) continue;
      const target = sessionSyncTarget('feishu', workspaces, entry);
      const openId = target?.route?.openId;
      if (openId) matches.push({ openId, botId: entry.botId, targetId: entry.targetId });
    }
    return matches;
  };
  // 助手中心「运行中会话」数据源：复用管理面板同一个 bot-session 聚合（标题
  // 前缀 / 旧式 id 识别渠道，running + 未回答提问的 asking），再用
  // deliveryService.describeConversationSync 反查归属——同步版只读已加载状态，
  // 不触发机器人账号的联网校验，才扛得住卡片每 5 秒一次的静默刷新。机器人别名
  // 取本地配置；单条归属查不到就保留渠道名，不因此丢掉整行。
  const listBotSessions = createBotSessionsHandler(ctx);
  const runningSessionsFor = async ({ signal } = {}) => {
    const listed = await listBotSessions(BOT_SESSIONS_ENDPOINTS.list, {}, signal);
    if (listed?.ok !== true) {
      throw new Error(listed?.error?.message ?? 'Session list is unavailable');
    }
    const groups = Array.isArray(listed.value?.groups) ? listed.value.groups : [];
    const bots = listConfiguredBots();
    const botNames = new Map(bots.map((bot) => [bot.id, bot.botName ?? null]));
    // 先把各机器人状态读进内存：describeConversationSync 是纯内存查询，
    // 从未加载过的机器人状态会让归属落空。读失败只影响该机器人的会话归属。
    for (const bot of bots) {
      try {
        await stateForBotId(bot.id);
      } catch {
        // 状态不可读的机器人跳过，不能因此让整块运行中会话变成 unavailable。
      }
    }
    // 兜底归属：deliveryService 未注册/未就绪时，直接按各机器人状态里的
    // conversationKey → sessionId 反查。DS Bot 绑定的会话没有聊天绑定，不在此列，
    // 卡片上按渠道名只读展示，不提供跨机器人切换。
    const ownerBySession = new Map();
    for (const bot of bots) {
      let snapshot;
      try {
        snapshot = (await stateForBotId(bot.id))?.snapshot?.();
      } catch {
        continue;
      }
      const sessions = snapshot?.sessions;
      if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) continue;
      for (const sessionId of Object.values(sessions)) {
        if (typeof sessionId === 'string' && sessionId && !ownerBySession.has(sessionId)) {
          ownerBySession.set(sessionId, bot);
        }
      }
    }
    const running = [];
    for (const group of groups) {
      for (const session of Array.isArray(group?.sessions) ? group.sessions : []) {
        if (session?.running !== true) continue;
        const owner = ownerBySession.get(session.sessionId) ?? null;
        // 归属优先用宿主统一的会话→聊天反查（同步版只读内存），它同时能认出
        // 其它渠道机器人创建的会话；它答不上来时退回本地扫描。
        let described = null;
        try {
          described = config.deliveryService?.describeConversationSync?.(session.sessionId) ?? null;
        } catch {
          described = null;
        }
        const botId = typeof described?.botId === 'string' && described.botId
          ? described.botId
          : (owner?.id ?? null);
        running.push({
          sessionId: session.sessionId,
          title: session.title ?? null,
          channel: described?.channel ?? session.channel ?? 'feishu',
          botId,
          botName: botId ? (botNames.get(botId) ?? owner?.botName ?? null) : null,
          workspaceTitle: typeof group.title === 'string' ? group.title : null,
          workspacePath: typeof group.path === 'string' ? group.path : null,
          updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : null,
          running: true,
          asking: session.asking === true,
        });
      }
    }
    // 最近活动优先；没有 updatedAt 的排最后。
    running.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
    return { sessions: running };
  };
  const commandExecutor = createHarnessCommandExecutor(ctx, internals.commandExecutor);
  const inboundTtl = internals.inboundTtl ?? getInboundTtlRuntime(ctx, config);
  const inboundTtlService = inboundTtl?.service ?? inboundTtl;
  registerInboundTtlWorkspaces(ctx, inboundTtlService, {
    workspaces,
    configStore: observedConfigStore,
    defaultWorkspace,
    botIdFrom: (bot) => bot?.id,
  });
  const { controlExecutor, sessionMaintenanceExecutor, fileIngressExecutor } = createHarnessSessionExecutors(ctx, {
    controlExecutor: internals.controlExecutor,
    sessionMaintenanceExecutor: internals.sessionMaintenanceExecutor,
    fileIngressExecutor: internals.fileIngressExecutor,
    inboundTtlService,
  });
  const harness = new Harness({
    ...connection,
    workspace: defaultWorkspace,
    ungroupedWorkspace,
    // This plugin is already hosted by a running DSH process. Starting a
    // second DSH would create a competing server and lifecycle.
    logger,
    autostart: false,
    dshBin: config.dshBin ?? 'dsh',
    ...(commandExecutor ? { commandExecutor } : {}),
    ...(controlExecutor ? { controlExecutor } : {}),
    ...(sessionMaintenanceExecutor ? { sessionMaintenanceExecutor } : {}),
    ...(fileIngressExecutor ? { fileIngressExecutor } : {}),
    imageInputPolicy: () => getImageInputSettingsStore(config).get(),
  });
  const proxyEnv = internals.proxyEnv ?? process.env;
  const wsAgent = createFeishuWebSocketAgent(proxyEnv, internals.createProxyAgent);

  const modelCatalog = (options) => listModelCatalog(harness, options);
  const coreController = new Controller({
    logger,
    registerApp: (options) => lark.registerApp(options),
    verifyApp,
    credentials: ctx.credentials,
    configStore: observedConfigStore,
    createRuntime: async ({ botId, config: botConfig, appSecret, repair, acceptExternal }) => {
      const state = await stateFor(botConfig);
      const id = botId ?? botConfig.id ?? botConfig.appId;
      await workspaces.ensure(id, {
        defaultAgentPreset: config.agentPreset,
        initialAccessPolicy: newBotAccessPolicyFor('feishu', botConfig),
      });
      const workspaceScope = createBotWorkspaceScope(harness, {
        dsBot: config.deliveryService?.dsBot,
        botId: id, workspaces, state, agentPresetCatalog,
        // 切换工作区时只影响发起处（默认）还是清空全部绑定（回滚开关）：
        // bot 配置优先，兜底渠道/全局配置。
        workspaceSwitchScope: botConfig.workspaceSwitchScope ?? config.workspaceSwitchScope,
      });
      // 语音是可选渠道能力:凭据读取失败时静默禁用,不阻断机器人连接。
      let voiceSource = null;
      if (botConfig.voice) {
        try {
          const resolved = await ctx.credentials.resolve(botConfig.voice.secretRef);
          if (resolved?.value) voiceSource = { config: botConfig.voice, secret: resolved.value };
        } catch (error) {
          logger.warn?.('[dsh-feishu-voice] 语音凭据读取失败,语音已禁用:', error?.message ?? String(error));
        }
      }
      return new Runtime({
        lark,
        consumerMode: botConfig.consumerMode,
        acceptExternal,
        botId: id,
        botName: botConfig.botName ?? null,
        repair,
        appId: botConfig.appId,
        appSecret,
        domain: botConfig.domain,
        botOpenId: botConfig.botOpenId,
        groupResponseMode: botConfig.groupResponseMode,
        mentionTopicReply: botConfig.mentionTopicReply,
        stepPush: botConfig.stepPush,
        stepPushMode: botConfig.stepPushMode,
        stepCardPanels: botConfig.stepCardPanels,
        voice: voiceSource,
        sessionSyncTargetsFor: sessionSyncTargetsFor,
        runningSessionsFor: runningSessionsFor,
        // Notification action presses resolve their owner through the one
        // process-wide provider registry the Host plugin created. Without a
        // registry the press answers "provider unknown" instead of guessing.
        resolveNotificationProvider: (owner) => (
          config.deliveryService?.actionProviders?.get?.(owner) ?? null
        ),
        // 助手中心注入选项：进程内单例注册表由 Host 插件创建并传进来，渠道只负责
        // 渲染选项并把点击分派回提供者。未传时为 null，菜单卡与扩展前一致。
        assistantOptions: config.assistantOptions ?? null,
        // 工作区切换注入选项：进程内单例注册表由 Host 插件创建并传进来，飞书渠道
        // 只负责渲染选项并把点击分派回提供者。未传时为 null，列表卡与扩展前一致。
        workspaceSwitchOptions: config.workspaceSwitchOptions ?? null,
        ownerOpenIds: botConfig.ownerOpenIds ?? [botConfig.ownerOpenId],
        harness: workspaceScope.harness,
        state: workspaceScope.state,
        groupHistory: internals.groupHistory ?? getGroupHistoryStore(ctx, config),
        contextEnhancement: { botId: id, getSettings: () => workspaces.contextEnhancementFor(id) },
        accessPolicy: accessPolicyProvider(workspaces, id, {
          channel: 'feishu', config: botConfig,
        }),
        replyTimeoutMs: config.replyTimeoutMs ?? 600_000,
        slashCommands: config.slashCommands !== false,
        slashPanel: botConfig.slashPanel,
        ...(wsAgent ? { wsAgent } : {}),
        logger: {
          error: (...args) => logger.error?.(`[${botId ?? botConfig.id}]`, ...args),
          warn: (...args) => logger.warn?.(`[${botId ?? botConfig.id}]`, ...args),
          info: (...args) => logger.info?.(`[${botId ?? botConfig.id}]`, ...args),
          debug: (...args) => logger.debug?.(`[${botId ?? botConfig.id}]`, ...args),
        },
      });
    },
    deleteState: async ({ botId, config: botConfig }) => {
      stateStores.delete(botId);
      try {
        await unlink(statePathFor(botConfig));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
  });
  const controller = createWorkspaceAwareController(coreController, {
    harness,
    workspaces,
    stateFor: stateForBotId,
    agentPresetCatalog,
    modelCatalog,
    workspaceSwitchScope: config.workspaceSwitchScope,
    validateAccessPolicyForBot(botId, policy) {
      const botOpenId = configStore.getBot(botId)?.botOpenId;
      if (!botOpenId) return;
      if ([policy.direct, policy.group].some((scope) => scope.mode === 'allowlist'
        && scope.allowlist.users.some((user) => user.id === botOpenId))) {
        const error = new TypeError(t('这里需要填写用户的 Open ID，不能填写机器人自己的 Open ID。'));
        error.code = 'access-policy-invalid';
        throw error;
      }
    },
  });

  const supervisor = createSupervisor({
    controller,
    harness,
    logger,
    retryDelaysMs: config.retryDelaysMs,
    healthyIntervalMs: config.healthyIntervalMs,
  }).start();
  return {
    controller,
    deliveryAdapter: createDeliveryAdapter({ dsBot: config.deliveryService?.dsBot,
      channel: 'feishu', workspaces, coreController, stateFor: stateForBotId,
      stateForSync: loadedStateForBotId,
      // 事件通知三级兜底的「创建人」标识来源（ownerOpenIds）；只读，配置读不到
      // 时这一级自动跳过，前两级不受影响。
      botConfigFor: (botId) => configStore.getBot(botId),
    }),
    ready: supervisor.ready,
    async close() {
      await supervisor.close();
      await controller.close();
      harness.stopManagedProcess();
      wsAgent?.destroy?.();
    },
  };
}
