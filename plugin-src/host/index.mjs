import { installGroupHistoryTools } from '../../src/channels/shared/group-history-access.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  installLazyChannelRoute,
  lazyChannelApply,
  lazyChannelDirectory,
} from './channel-lazy-load.mjs';
import { rootScope } from './root-scope.mjs';
import { probeChannelStartup } from './channels/shared/channel-startup-probe.mjs';
import { installOutboundArtifactTool } from '../../src/channels/shared/semantic/artifact.mjs';
import { installHostLanguage } from './host-language.mjs';
import { installHostLanguageRpc } from './host-language-rpc.mjs';
import { installDeliveryRpc } from './delivery-rpc.mjs';
import { installDeliveryHttp } from './delivery-http.mjs';
import { createDeliveryService } from './delivery-service.mjs';
import { createDsBotClient } from './ds-bot-client.mjs';
import { installDsBotQuestionSync } from './ds-bot-question-sync.mjs';
import { installInboundTtlRpc } from './inbound-ttl-rpc.mjs';
import { installSidebarSettingsRpc } from './sidebar-settings.mjs';
import { installInjectedContext } from './injected-context.mjs';
import { installSessionSyncCoordinator } from './session-sync-coordinator.mjs';
import { installWorkspaceNotifier, scheduleStartupNotice } from './workspace-notifier.mjs';
import { installHostLifecycle } from './host-lifecycle.mjs';
import { createNotificationQueue, notificationQueueOptions } from './notification-queue.mjs';
import { installSessionTitlePrefix } from './session-title-prefix.mjs';
import { installBotSessionRegistry } from './bot-session-registry.mjs';
import { installBotSessionsRpc } from './bot-sessions-rpc.mjs';
import {
  ensureCompletionSummarySkillFile,
  installCompletionSummarySkill,
  recordBreadcrumbFields,
} from './completion-summary-skill.mjs';
import { installPromptsRpc } from './prompts-rpc.mjs';
import { createImDefaultPromptStore } from './im-default-prompt-store.mjs';
import { installUpdateRpc } from './update-rpc.mjs';
import { createNotificationActionProviders } from './notification-action-providers.mjs';
import { createNotificationProviders } from './notification-providers.mjs';
import { createAssistantOptionProviders } from '../../src/channels/shared/assistant-options.mjs';
import { createWorkspaceSwitchProviders } from '../../src/channels/shared/workspace-switch-options.mjs';

export const name = 'dsh-im-host';
export const inject = [
  'connection',
  'credentials',
  'typertGateway',
];

function channelConfig(config, name, deliveryService, assistantOptions = null, workspaceSwitchOptions = null) {
  const channel = {
    ...(config.dshHome ? { dshHome: config.dshHome } : {}),
    ...(config.groupByAgentPreset === undefined ? {} : { groupByAgentPreset: config.groupByAgentPreset }),
    // 工作区切换会话绑定影响范围的回滚开关（'topic' 默认 / 'all' 旧行为）：
    // 全局配置从这里下发到每个渠道；机器人级配置在渠道内优先。
    ...(config.workspaceSwitchScope === undefined ? {} : { workspaceSwitchScope: config.workspaceSwitchScope }),
    ...config[name],
  };
  // 宿主装配默认按需启动：未配置机器人的渠道只挂管理 RPC、不创建 production
  // （不加载渠道 SDK、不连平台、不起定时器）。可用渠道级配置显式关掉。
  if (channel.onDemandStartup === undefined) channel.onDemandStartup = true;
  const withAuthority = config.rpcAuthority === undefined
    ? channel
    : { ...channel, rpcAuthority: config.rpcAuthority };
  const resolved = name === 'office' ? withAuthority : { ...withAuthority, deliveryService };
  // 助手中心 / 工作区切换注入选项只有渲染它们的渠道需要拿到注册表；其它渠道的
  // config 形状不变。注册表缺失时不加键，卡片与扩展前逐字节一致。
  if (name === 'feishu') {
    return {
      ...resolved,
      ...(assistantOptions ? { assistantOptions } : {}),
      ...(workspaceSwitchOptions ? { workspaceSwitchOptions } : {}),
    };
  }
  // Telegram 的工作区键盘卡由共享文本桥渲染，同一条扩展点也要接进去；助手中心
  // 选项仍然只有飞书拿到，所以这里只加工作区切换这一个键。
  if (name === 'telegram') {
    return {
      ...resolved,
      ...(workspaceSwitchOptions ? { workspaceSwitchOptions } : {}),
    };
  }
  return resolved;
}

export function createImHostPlugin(internals = {}) {
  const startHostLanguage = internals.installHostLanguage ?? installHostLanguage;
  const startHostLanguageRpc = internals.installHostLanguageRpc ?? installHostLanguageRpc;
  const startUpdate = internals.installUpdateRpc ?? installUpdateRpc;
  const startInboundTtl = internals.installInboundTtlRpc ?? installInboundTtlRpc;
  const startSidebarSettings = internals.installSidebarSettingsRpc ?? installSidebarSettingsRpc;
  const startInjectedContext = internals.installInjectedContext ?? installInjectedContext;
  const startDelivery = internals.installDeliveryRpc ?? installDeliveryRpc;
  const startBotSessions = internals.installBotSessionsRpc ?? installBotSessionsRpc;
  const startPrompts = internals.installPromptsRpc ?? installPromptsRpc;
  const startDeliveryHttp = internals.installDeliveryHttp ?? installDeliveryHttp;
  const startSessionSync = internals.installSessionSyncCoordinator
    ?? installSessionSyncCoordinator;
  const startWorkspaceNotifier = internals.installWorkspaceNotifier
    ?? installWorkspaceNotifier;
  const startStartupNotice = internals.scheduleStartupNotice ?? scheduleStartupNotice;
  const startHostLifecycle = internals.installHostLifecycle ?? installHostLifecycle;
  const makeDeliveryService = internals.createDeliveryService ?? createDeliveryService;
  // 渠道 apply 一律惰性取得：注入覆盖（单测/嵌入式）优先，否则渠道模块在真正
  // 需要挂载时才被 import；因此启动期不再解析 14 个渠道与它们的重型 SDK。
  const startFeishu = lazyChannelApply('feishu', internals.applyFeishu);
  const startWeixin = lazyChannelApply('weixin', internals.applyWeixin);
  const startDingtalk = lazyChannelApply('dingtalk', internals.applyDingtalk);
  const startWecom = lazyChannelApply('wecom', internals.applyWecom);
  const startWecomApp = lazyChannelApply('wecomApp', internals.applyWecomApp);
  const startQq = lazyChannelApply('qq', internals.applyQq);
  const startSlack = lazyChannelApply('slack', internals.applySlack);
  const startTelegram = lazyChannelApply('telegram', internals.applyTelegram);
  const startDiscord = lazyChannelApply('discord', internals.applyDiscord);
  const startOffice = lazyChannelApply('office', internals.applyOffice);
  const startWhatsapp = lazyChannelApply('whatsapp', internals.applyWhatsapp);
  const startIMessage = lazyChannelApply('imessage', internals.applyIMessage);
  const startEmail = lazyChannelApply('email', internals.applyEmail);
  const startMatrix = lazyChannelApply('matrix', internals.applyMatrix);
  // 第三个元素：该渠道是否有注入的 apply 覆盖（单测/嵌入式）。有覆盖时它本来就是
  // 「已加载的渠道实现」，不需要惰性加载，也不参与「未配置就不 import」的跳过。
  const channels = [
    ['feishu', startFeishu, typeof internals.applyFeishu === 'function'],
    ['weixin', startWeixin, typeof internals.applyWeixin === 'function'],
    ['dingtalk', startDingtalk, typeof internals.applyDingtalk === 'function'],
    ['wecom', startWecom, typeof internals.applyWecom === 'function'],
    ['wecomApp', startWecomApp, typeof internals.applyWecomApp === 'function'],
    ['qq', startQq, typeof internals.applyQq === 'function'],
    ['slack', startSlack, typeof internals.applySlack === 'function'],
    ['telegram', startTelegram, typeof internals.applyTelegram === 'function'],
    ['discord', startDiscord, typeof internals.applyDiscord === 'function'],
    ['whatsapp', startWhatsapp, typeof internals.applyWhatsapp === 'function'],
    ['imessage', startIMessage, typeof internals.applyIMessage === 'function'],
    ['email', startEmail, typeof internals.applyEmail === 'function'],
    ['matrix', startMatrix, typeof internals.applyMatrix === 'function'],
    ['office', startOffice, typeof internals.applyOffice === 'function'],
  ];
  return Object.freeze({
    name,
    inject,
    async apply(ctx, config = {}) {
      // Same binding as activateChannels: apply() logs before (and independently
      // of) channel activation, so it cannot borrow that scope's `logger`.
      const logger = typeof ctx?.logger === 'function'
        ? ctx.logger(name)
        : (ctx?.logger ?? console);
      const unavailableSessionSyncChannels = channels
        .map(([channel]) => channel)
        .filter((channel) => channel !== 'office'
          && config[channel]?.harnessBaseUrl !== undefined);
      // The archive has to exist before the delivery service: question delivery
      // reads archived conversation origins from it as the fallback when the
      // live chat binding has moved on, and the Feishu adapter records origins
      // into it at bind/adopt time. A missing Host event bus only loses that
      // enhancement; the registry's own install guard stays in charge.
      let botSessionArchive = null;
      if (typeof ctx?.on === 'function') {
        try {
          botSessionArchive = installBotSessionRegistry(ctx, {
            file: join(
              resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')),
              'integrations', 'dsh-im', 'bot-sessions.json',
            ),
            logger,
          });
        } catch (error) {
          logger.error?.('[dsh-im] failed to activate the bot session registry; channel origins fall back to titles only', error);
        }
      }
      const deliveryService = makeDeliveryService({
        unavailableSessionSyncChannels: unavailableSessionSyncChannels.map((channel) => channel === 'wecomApp' ? 'wecom-app' : channel),
        dsBot: createDsBotClient(ctx),
        sessionOriginArchive: botSessionArchive,
        // One registry per process: provider ids are unique across channels,
        // and presses from any channel resolve their owner through it.
        actionProviders: createNotificationActionProviders(),
      });
      // One pre-send provider registry per process as well: it is consulted by
      // every automatic notification (turn events through the notifier, host
      // events through the lifecycle/startup paths), so provider ids are unique
      // across all of them.
      const notificationProviders = createNotificationProviders();
      // 助手中心扩展点：进程内单例注册表。没有任何提供者时 collect() 返回空列表，
      // 菜单卡与扩展前逐字节一致（有单测守护）。
      const assistantOptionProviders = createAssistantOptionProviders({
        logger,
        resolveTimeoutMs: config.assistantOptions?.resolveTimeoutMs,
        handleTimeoutMs: config.assistantOptions?.handleTimeoutMs,
      });
      // 工作区切换扩展点：进程内单例注册表。没有任何提供者时 collect() 返回空列表，
      // 工作区列表卡与扩展前逐字节一致（有单测守护）。
      const workspaceSwitchProviders = createWorkspaceSwitchProviders({
        logger,
        resolveTimeoutMs: config.workspaceSwitchOptions?.resolveTimeoutMs,
        handleTimeoutMs: config.workspaceSwitchOptions?.handleTimeoutMs,
      });
      /** Sessions already reported, so the log stays one line per session. */
      const describedSessions = new Set();
      const describeConversationLogged = async (sessionId) => {
        const described = await deliveryService.describeConversation(sessionId);
        if (described && !describedSessions.has(sessionId)) {
          describedSessions.add(sessionId);
          const log = typeof ctx?.logger === 'function' ? ctx.logger(name) : (ctx?.logger ?? console);
          try {
            log?.info?.(`describeConversation session=${sessionId} chat=${described.conversationKey} sender=${described.senderId ?? '-'}`);
          } catch {
            // Logging must never break the lookup.
          }
        }
        return described;
      };
      if (typeof ctx?.provide === 'function') {
        ctx.provide('dshIm', Object.freeze({
          contractVersion: 1,
          receiptVersion: 1,
          inboundVersion: 1,
          // Additive capability marker for the notification action buttons
          // (same pattern as receiptVersion/inboundVersion): consumers check
          // `actionVersion === 1` before using the members below.
          actionVersion: 1,
          // Additive capability marker for the pre-send notification providers
          // (新增/改写/取消一条自动通知): consumers check
          // `notificationVersion === 1` before using the two members below.
          notificationVersion: 1,
          // Additive capability marker for the assistant-hub option providers
          // (其它插件向助手中心注入额外选项并接收点击): consumers check
          // `assistantOptionsVersion === 1` before using the two members below.
          assistantOptionsVersion: 1,
          // Additive capability marker for the workspace-switch option providers
          // (其它插件向工作区切换列表注入额外选项并接收点击): consumers check
          // `workspaceSwitchVersion === 1` before using the two members below.
          workspaceSwitchVersion: 1,
          // Additive capability marker for hiding workspaces (5.8.39): a
          // workspace-switch provider's `resolve()` may also return
          // `exclude` paths, and dsh-im hides exactly those from the workspace
          // switcher (cards, dropdowns, `/wsl` listing and the numbered
          // `/workspace N` / `/sessionlist N` resolution). The current
          // workspace is never hidden. Old dsh-im builds do not expose this
          // member at all, so a consumer checks it before relying on `exclude`
          // (its `exclude` would otherwise be ignored, never an error).
          workspaceSwitchExcludeVersion: 1,
          consumeInbound: (botId, options) => deliveryService.consumeInbound(botId, options),
          historyChecked: (botId, route, query, options) => deliveryService.historyChecked(botId, route, query, options),
          replyChecked: (botId, route, text, options) => deliveryService.replyChecked(botId, route, text, options),
          describeConversation: (sessionId) => describeConversationLogged(sessionId),
          // Prompt assembly is synchronous, so a caller that needs the identity
          // before the first step cannot await the async variant.
          describeConversationSync: (sessionId) => deliveryService.describeConversationSync(sessionId),
          describeBot: (botId) => deliveryService.describeBot(botId),
          sendChecked: (botId, targetId, text, options) => deliveryService.sendChecked(botId, targetId, text, options),
          send: (botId, targetId, text, options) => (
            deliveryService.send(botId, targetId, text, options)
          ),
          listTargets: async (botId) => (await deliveryService.listTargets(botId)).targets,
          createTarget: (botId, target) => deliveryService.createTarget(botId, target),
          listBots: () => deliveryService.listBots(),
          registerActionProvider: (provider) => deliveryService.actionProviders.register(provider),
          listActionProviders: () => deliveryService.actionProviders.list(),
          // 发送前注入：注册（返回幂等 disposer）与只读元数据列表；list() 绝不
          // 返回 resolve 函数，注册表只活在进程内存里（重启需重新注册）。
          registerNotificationProvider: (provider) => notificationProviders.register(provider),
          listNotificationProviders: () => notificationProviders.list(),
          // 助手中心扩展选项：注册（返回幂等 disposer）与只读元数据列表；
          // list() 绝不返回 resolve/handle，注册表只活在进程内存里。
          registerAssistantOptionProvider: (provider) => assistantOptionProviders.register(provider),
          listAssistantOptionProviders: () => assistantOptionProviders.list(),
          // 工作区切换扩展选项：注册（返回幂等 disposer）与只读元数据列表；
          // list() 绝不返回 resolve/handle，注册表只活在进程内存里。
          registerWorkspaceSwitchProvider: (provider) => workspaceSwitchProviders.register(provider),
          listWorkspaceSwitchProviders: () => workspaceSwitchProviders.list(),
        }));
      }
      // 会话完成总结技能（runtime、仅模型可见）：注册进宿主 SkillRegistry。
      // 5.8.33 起技能交付以「用户技能根文件」为主通道（见上方
      // ensureCompletionSummarySkillFile），这里保留 runtime 注册：注册虽在本
      // 环境下 scope 不可见，但同 scope 内会话仍能看到，且对宿主无害。
      // 实测 activateChannels 里的 ctx.inject(['skills'], …) 挂接未生效（回调未执行
      // 或注册进了局部作用域）：重启后宿主技能目录没有 im-completion-summary，也
      // 没有任何注册成功/失败日志。照 dsh-resume-on-restart 的生产模式（在 apply
      // 顶层 ctx 上直接 ctx.reflect.get('skills') 后 skills.register，注册成功日志
      // 可见、技能进入全局技能目录），这里在 apply 的最早可用顶层 ctx（provide
      // 之后、渠道激活之前）先直连注册；skills 服务此刻未就绪（安装器返回
      // ok:false）且 inject 可用时再兜底 inject(['skills']) 一次。两条路径都把
      // 返回的 dispose 挂回 effect 清理（直连路径立即挂，兜底路径在回调内挂），
      // 且直连成功就不再兜底，保证全程只注册一次。
      // 观测加固：进程 stdout 是容器管道、不可读，注册成败改为落面包屑 JSON
      // 文件（integrations/dsh-im/completion-summary-skill.json，dshHome 解析
      // 与下面 bot-sessions.json 同口径），phase 区分直连/兜底/定时三条路径。
      const resolvedDshHome = resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'));
      // 全局默认系统提示词（IM 会话专用）的持久化存档。路径与 bot-sessions.json
      // 同口径（config.dshHome 优先，其次 env DSH_HOME，最后 ~/.dsh）：测试实例
      // 用独立 dshHome 启动时，这份设置也完全隔离，不碰生产的那一份。
      // 存档构造只做一次很小的同步读，任何读损伤都在 store 内部降级为内置默认
      // 文本；这里再包一层，保证即使构造本身出意外也只是「不注入」，不影响
      // 插件启动与渠道激活。生命周期在 dispose 时 close（最后一次落盘）。
      let defaultPromptStore = null;
      try {
        defaultPromptStore = createImDefaultPromptStore({
          file: join(resolvedDshHome, 'integrations', 'dsh-im', 'im-default-prompt.json'),
          logger,
        });
        if (typeof ctx?.effect === 'function') {
          ctx.effect(
            () => () => defaultPromptStore.close(),
            'dsh-im-host: IM default system prompt store',
          );
        }
      } catch (error) {
        logger.warn?.(
          '[dsh-im][默认系统提示词] failed to open the default prompt store;'
            + ' the built-in text stays in force',
          error,
        );
      }
      const summarySkillBreadcrumbPath = join(
        resolvedDshHome,
        'integrations', 'dsh-im', 'completion-summary-skill.json',
      );
      // 技能交付主通道（5.8.33 起）：写成「用户技能根文件」而不是 runtime 注册。
      // 实测本环境里 ctx.skills.register 落在某个 scope 层——注册返回成功、面包屑
      // registered:true，但全局 skills.list() 看不到本技能；文件通道走的是
      // @deepseek-ai/dsh-skill-filesystem 的目录扫描（用户根 <dshHome>/skills，
      // source=user-dsh、rank 400，目录包 <根>/<name>/SKILL.md，watcher 热发现），
      // 完全不过上述 scope。写入幂等（内容一致不写盘）且原子（临时文件 + rename），
      // 失败只降级，不影响激活。结果合并进面包屑的 skillFile 字段备查。
      const summarySkillFile = ensureCompletionSummarySkillFile({
        dshHome: resolvedDshHome,
        logger,
      });
      recordBreadcrumbFields(
        summarySkillBreadcrumbPath,
        { skillFile: summarySkillFile.action },
        { logger },
      );
      // 重入保护（apply 内简单布尔）：任一路径 registered:true 后，inject 兜底
      // 与定时重试都不再重复注册。
      let summarySkillRegistered = false;
      // 注册表来源：优先根上下文。dsh-skill 的 register() 用 this.ctx 的 scope
      // 决定技能落在哪一层（scopeOf(ctx) 未定义 → 全局层；有 scope → 该层），
      // 而 list() 只合并「全局层 + 读者自己的 scope 链」。5.8.31 的面包屑证明
      // registered:true 但 listContainsSelf:false，剩下的两种可能正好对应这两点：
      // ①注册进了非全局层；②list() 的实例不是全局视图。这里先把注册固定到
      // 根上下文（rootScope，见 root-scope.mjs：cordis 4.2 / DSH 0.3 起根挂在
      // Symbol.for('cordis.root')，直接读 ctx.root 会抛 without-inject）的
      // 注册表上（scope 未定义 → 全局层），并用面包屑的 usedRoot /
      // listNames 做决定性观测。
      // usedRoot 判定口径：只有 root 存在、root !== ctx、且 root 的注册表真能
      // register 时记 true；root === ctx（或取不到根注册表）时退回 ctx 自己的
      // 反射层并记 false——此时「用根」与「用自己」是同一个对象，记 true 反而
      // 会误导排查。
      const resolveSkillRegistry = (skillCtx) => {
        const skillRoot = rootScope(skillCtx);
        const rootSkills = skillRoot?.reflect?.get?.('skills');
        if (skillRoot && skillRoot !== skillCtx && typeof rootSkills?.register === 'function') {
          return { registry: rootSkills, usedRoot: true };
        }
        return { registry: skillCtx?.reflect?.get?.('skills'), usedRoot: false };
      };
      const startSummarySkill = (skillCtx, phase = 'apply-direct') => {
        const { registry, usedRoot } = resolveSkillRegistry(skillCtx);
        const result = installCompletionSummarySkill(skillCtx, {
          logger,
          breadcrumbPath: summarySkillBreadcrumbPath,
          phase,
          registry,
          usedRoot,
        });
        if (result?.registered === true) summarySkillRegistered = true;
        if (typeof result?.dispose === 'function' && typeof skillCtx?.effect === 'function') {
          skillCtx.effect(result.dispose, 'dsh-im-host: completion summary skill');
        }
        return result;
      };
      const summarySkill = startSummarySkill(ctx, 'apply-direct');
      if (summarySkill?.ok !== true) {
        if (typeof ctx?.inject === 'function') {
          logger.info?.('[dsh-im] skills service not ready at apply, defer skill "im-completion-summary" registration to ctx.inject(["skills"])');
          ctx.inject(['skills'], (skillsCtx) => startSummarySkill(skillsCtx, 'inject-deferred'));
        }
        // 定时兜底重试：直连失败后约 3 秒、10 秒各再试一次（防宿主 skills 服务
        // 就绪时序问题），phase 记 'timer-retry'。定时能力优先 timer 服务的
        // timeout(callback, delay)（返回 disposer，内部本身走 effect 随上下文
        // 清理）；没有 timer 服务时若 ctx.effect 可用则用裸 setTimeout，并把
        // clear 挂进 effect 清理，两者都没有就放弃重试。
        // timer 必须经 ctx.reflect.get 探测：直接读 ctx.timer 在没声明 inject
        // 的上下文（裸宿主夹具、只要 skills 的最小宿主）里会被 Context 代理抛
        // 「cannot get property "timer" without inject」，把整条 apply 打断，
        // 下面这条「没有 timer 服务就退化」的兜底也就永远走不到。
        // 每次触发前先查重入布尔：已注册成功（含 inject 兜底先到）就不再重复。
        const timerService = ctx?.reflect?.get?.('timer');
        for (const retryDelayMs of [3000, 10000]) {
          const retryOnTimer = () => {
            if (summarySkillRegistered) return;
            logger.info?.(`[dsh-im] timer fallback retry for skill "im-completion-summary" registration (+${retryDelayMs}ms)`);
            startSummarySkill(ctx, 'timer-retry');
          };
          let cancelRetryTimer = null;
          if (typeof timerService?.timeout === 'function') {
            cancelRetryTimer = timerService.timeout(retryOnTimer, retryDelayMs);
          } else if (typeof ctx?.effect === 'function') {
            const retryHandle = setTimeout(retryOnTimer, retryDelayMs);
            cancelRetryTimer = () => clearTimeout(retryHandle);
          }
          if (cancelRetryTimer && typeof ctx?.effect === 'function') {
            ctx.effect(cancelRetryTimer, 'dsh-im-host: completion summary skill retry timer');
          }
        }
      }
      // The notification infrastructure must never wait behind the channel
      // startup join: activateChannels reaches the ctx.on block only after
      // every channel start settles, so a single channel that never settles —
      // or any failure raised at the join itself — used to silently swallow
      // the whole notification lifecycle (heartbeat, clean-exit marker,
      // startup greeting included) with zero log output. Everything below is
      // local-first and independent of channel readiness: the heartbeat and
      // the exit marker are plain files under dshHome, the notifier subscribes
      // to Host session events that fire on their own schedule, and the
      // startup notice is a best-effort direct send (host-level notices never
      // queue) that fails soft (with one short delayed re-lookup) while the
      // channel adapters are still mounting.
      const notificationLogger = typeof ctx?.logger === 'function'
        ? ctx.logger(name)
        : (ctx?.logger ?? console);
      if (typeof ctx?.on === 'function') {
        try {
          // 通知投递队列：每个 (bot,target) 一条，顺序（每会话 FIFO + 跨会话
          // 最新优先）+ 上限（默认 1000）+ 最小间隔（默认 1000ms）都在
          // notification-queue.mjs 里；参数来自 `config.notificationLimits`
          // （queueMaxPerTarget / queueMinIntervalMs / errorMergeMs，旧键
          // perMinute 仍解析但已不用于丢弃，读到会记一条 debug）。
          // 宿主级通知（启动/停止/异常退出）刻意不入队，直接发送。
          const notificationQueue = createNotificationQueue({
            logger: notificationLogger,
            ...notificationQueueOptions(config.notificationLimits ?? null, { logger: notificationLogger }),
          });
          const notifier = startWorkspaceNotifier(ctx, deliveryService, {
            logger: notificationLogger,
            // 事件入口挂根上下文（rootScope 兼容 cordis 4.1/4.2 两种根挂法）。
            inputScope: rootScope(ctx),
            queue: notificationQueue,
            // Phase 2 collection: the process-wide provider registry lives on
            // the delivery service; the optional config overrides the 400ms
            // resolve budget.
            actionProviders: deliveryService.actionProviders,
            notificationActions: config.notificationActions ?? null,
            // 发送前注入：进程内单例注册表 + 插件 config 的时限覆盖
            // （config.notificationProviders.resolveTimeoutMs）。
            notificationProviders,
            notificationProviderConfig: config.notificationProviders ?? null,
            // 首条提示词存档路径与 installBotSessionRegistry 的 bot-sessions.json 同口径
            // （config.dshHome 优先，其次 env DSH_HOME，最后 ~/.dsh）。
            firstPromptFile: join(
              resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')),
              'integrations', 'dsh-im', 'notification-first-prompts.json',
            ),
            // 非 IM 会话通知聚合话题存档：与 firstPromptFile/bot-sessions.json
            // 同目录同 dshHome 口径，重启后把「会话→通知话题」回填。
            sessionNoticeTopicFile: join(
              resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')),
              'integrations', 'dsh-im', 'session-notice-topics.json',
            ),
          });
          // The Host question waterfall reaches the notifier through the
          // service, which is created before the channels and stays the same
          // object for their whole lifetime.
          deliveryService.workspaceQuestions = notifier;
          // Host lifecycle: crash reconciliation reads the previous boot's
          // heartbeat (and clean-exit marker) before this boot writes its own,
          // then the heartbeat proves liveness and SIGTERM/SIGINT send the
          // stop notice under a hard ceiling. The action registry rides along
          // so the crash notice goes through the same button collector (host
          // events still never call an action provider, §4.3); the
          // notification-provider registry rides along too, because those
          // providers do run on host events.
          startHostLifecycle(ctx, deliveryService, {
            logger: notificationLogger,
            config,
            actionProviders: deliveryService.actionProviders,
            notificationProviders,
            notificationProviderConfig: config.notificationProviders ?? null,
          });
          // Best-effort one-shot: a freshly booted DSH host may greet the bots
          // that checked the startup event. Fire-and-forget; it never throws —
          // the outer catch only keeps an unexpected rejection from becoming
          // an unhandled one.
          startStartupNotice(deliveryService, {
            logger: notificationLogger,
            actionProviders: deliveryService.actionProviders,
            notificationProviders,
            notificationProviderConfig: config.notificationProviders ?? null,
          })
            .catch((error) => notificationLogger.warn?.(
              `[dsh-im] startup notice failed unexpectedly [${error?.code ?? error?.name}]`,
            ));
        } catch (error) {
          notificationLogger.error?.('[dsh-im] failed to activate notifications before channel startup; channels continue without them until they settle', error);
        }
      }
      const activate = async (readyCtx) => {
        await activateChannels(
          readyCtx, config, deliveryService, botSessionArchive,
          assistantOptionProviders, workspaceSwitchProviders,
          { defaultPrompt: defaultPromptStore },
        );
      };
      if (typeof ctx?.inject === 'function') {
        await ctx.inject(
          ['sessionController', 'workspaceController'],
          activate,
        );
        ctx.inject(['webServer'], (httpCtx) => {
          startDeliveryHttp(httpCtx, deliveryService);
        });
        return;
      }
      await activate(ctx);
      if (ctx?.webServer?.register && typeof ctx?.effect === 'function') {
        startDeliveryHttp(ctx, deliveryService);
      }
    },
  });

  async function activateChannels(
    ctx, config, deliveryService, botSessionRegistry = null, assistantOptions = null,
    workspaceSwitchOptions = null, hostServices = {},
  ) {
    // Bind the bot message language before any channel connects, so the first
    // command menu a platform stores is already in the interface language.
    const hostLanguage = startHostLanguage(ctx, config);
    await hostLanguage?.ready;
    const logger = typeof ctx?.logger === 'function'
      ? ctx.logger(name)
      : (ctx?.logger ?? console);
    const startTitlePrefix = (titleCtx) => {
      // The installer owns its cleanup through ctx.effect(). Cordis startup
      // callbacks must not return its controller object as an effect.
      installSessionTitlePrefix(titleCtx, {
        logger: typeof titleCtx?.logger === 'function'
          ? titleCtx.logger('dsh-im:session-title') : (titleCtx?.logger ?? console),
      });
    };
    // The archive that lets the Session list still recognize a channel-created
    // Session after a Web re-run fork stripped the prefixed title. It mirrors
    // the title decorator's event judgment and its dshHome JSON conventions;
    // like the Session sync coordinator it listens on the activation context.
    // The instance itself is created in apply() before the delivery service so
    // question delivery can read archived conversation origins from it; this
    // side only reuses it for the Session listing RPC.
    if (!botSessionRegistry && typeof ctx?.on === 'function') {
      try {
        botSessionRegistry = installBotSessionRegistry(ctx, {
          file: join(
            resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')),
            'integrations', 'dsh-im', 'bot-sessions.json',
          ),
          logger,
        });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate the bot session registry; channel origins fall back to titles only', error);
      }
    }
    // 提问通知的来源档案兜底：飞书绑定/采纳会话成功时渠道层把 conversation
    // origin 记进这份档案（production.mjs 注入回调），事件通知/来源回投在
    // 活绑定反查失败后按档案找回曾创建该 Session 的聊天。投递服务先于本激活
    // 步骤创建，这里接上；安装失败（registry 为 null）时保持未接状态，
    // 服务按无档案处理，其余行为完全不变。
    deliveryService.attachSessionOriginArchive?.(botSessionRegistry);
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['sessions'], startTitlePrefix);
    } else if (ctx?.sessions && typeof ctx.on === 'function') {
      startTitlePrefix(ctx);
    }
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['tools', 'systemPrompt'], (artifactCtx) => {
        installOutboundArtifactTool(artifactCtx);
        installGroupHistoryTools(artifactCtx);
      });
    } else {
      installOutboundArtifactTool(ctx);
      installGroupHistoryTools(ctx);
    }
    try {
      // 默认系统提示词：与来源指引同一层（systemPrompt.context），但只对
      // 「该会话由 dsh-im 渠道创建」生效——判定来自机器人会话档案，非 IM 会话
      // （Web/桌面/子代理）一律注入空字符串。存档缺失时退回内置默认文本；
      // 用户清空文本后 readDefaultPrompt 返回 ''，注入自然关闭。
      startInjectedContext(ctx, {
        logger,
        ...(hostServices?.defaultPrompt
          ? { readDefaultPrompt: () => hostServices.defaultPrompt.text() }
          : {}),
        channelOf: (sessionId) => botSessionRegistry?.channelOf?.(sessionId) ?? null,
      });
    } catch (error) {
      logger.error?.('[dsh-im] failed to activate injected-context pairing; prompts keep the inline prefix', error);
    }
    if (ctx?.connection?.fetch) {
      if (hostLanguage) {
        try {
          startHostLanguageRpc(ctx, hostLanguage, config.rpcAuthority);
        } catch (error) {
          logger.error?.('[dsh-im] failed to activate interface language mirroring; continuing with channels', error);
        }
      }
      try {
        startUpdate(ctx);
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate update management; continuing with channels', error);
      }
      try {
        startSidebarSettings(ctx, { config });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate sidebar settings; continuing with channels', error);
      }
      try {
        startInboundTtl(ctx, { config });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate inbound TTL settings; continuing with channels', error);
      }
      try {
        startDelivery(ctx, deliveryService, {
          authority: config.rpcAuthority,
          // The settings page lists Workspaces to bind; the registry only answers
          // for this Host account, and paths are what the binding stores.
          listWorkspaces: () => {
            const registry = ctx?.workspaceRegistry;
            if (!registry || typeof registry.list !== 'function') return [];
            return registry.list().map((workspace) => ({
              path: workspace.path,
              title: workspace.title,
            }));
          },
        });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate delivery management; continuing with channels', error);
      }
      try {
        // The settings page groups bot Sessions by Workspace, so the list comes
        // from the same Workspace and Session projections the DSH sidebar reads.
        // The registry adds the archived channel origins for forked Sessions.
        startBotSessions(ctx, { authority: config.rpcAuthority, registry: botSessionRegistry });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate bot session listing; continuing with channels', error);
      }
      try {
        // The prompts page edits the global default system prompt, then shows
        // the completion-summary skill and the model tools it relies on; it
        // reads the live skill registration plus the pure tool metadata, so it
        // needs no other service to be up.
        startPrompts(ctx, {
          authority: config.rpcAuthority,
          logger,
          defaultPrompt: hostServices?.defaultPrompt ?? null,
        });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate the prompts panel RPC; continuing with channels', error);
      }
    }
    const failures = [];
    // Each channel mounts its management RPC before awaiting initialization.
    // Start them together so a slow channel cannot leave later routes absent.
    await Promise.all(channels.map(async ([channel, start, injected]) => {
      try {
        const channelSettings = channelConfig(config, channel, deliveryService, assistantOptions, workspaceSwitchOptions);
        let probe;
        // 按需启动的第二个层次：先读配置判断「这个渠道到底有没有机器人」，未配置时
        // 连渠道模块都不 import（不解析渠道代码/rpc/i18n，更不碰平台 SDK），只挂一条
        // 占位管理路由；设置页第一次请求时才 import 并安装真实 handler。
        if (!injected && channelSettings.onDemandStartup === true) {
          probe = await probeChannelStartup(channelSettings, lazyChannelDirectory(channel), { logger });
          if (probe.configured !== true) {
            installLazyChannelRoute(ctx, { channel, config: channelSettings, logger });
            logger.info?.(
              `[dsh-im][channel-startup] channel=${channel} action=lazy-route `
              + `botCount=${probe.botCount} configPath=${probe.configPath} reason=${probe.reason} `
              + '(未配置机器人：不加载渠道代码，只挂占位管理路由)',
            );
            return;
          }
        }
        await start(ctx, channelSettings, probe);
      } catch (error) {
        failures.push(error);
        logger.error?.(`[dsh-im] failed to activate ${channel}; continuing with the remaining channels`, error);
      }
    }));
    if (failures.length === channels.length) {
      throw new AggregateError(failures, 'dsh-im failed to activate every channel');
    }
    if (typeof ctx?.on === 'function') {
      try {
        startSessionSync(ctx, deliveryService, {
          logger,
          // 与 workspace-notifier 同口径：事件入口挂根上下文（rootScope）。
          inputScope: rootScope(ctx),
        });
        // The notification queue, the workspace notifier, the host lifecycle
        // and the startup notice are installed in apply() BEFORE the channels
        // (see the comment there): a channel that never settles must not
        // swallow them. What deliberately stays behind the join is the Session
        // sync coordinator — it mirrors channel-created Sessions and only
        // makes sense once the channels had their chance to mount.
        installDsBotQuestionSync(ctx, deliveryService, { logger });
      } catch (error) {
        logger.error?.('[dsh-im] failed to activate Session sync; continuing with channels', error);
      }
    }
  }
}

export async function apply(ctx, config = {}) {
  return createImHostPlugin().apply(ctx, config);
}
