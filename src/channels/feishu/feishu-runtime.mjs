import { createConnectionDiagnostics, atConnectionStage } from '../shared/connection-error.mjs';
import { readExternalHistory } from './history-reader.mjs';
import { randomUUID } from 'node:crypto';
import { FeishuHarnessBridge } from './bridge.mjs';
import {
  NOTICE_CARD_MAX_BYTES,
  cardActionProbeCard,
  noticeCard,
  splitNoticeBodyMarkdown,
  validNotice,
} from './feishu-cards.mjs';
import { VerifiedFeishuChannel, waitForFeishuOperation } from './feishu-channel.mjs';
import { normalizeFeishuGroupResponseMode, FEISHU_GROUP_RESPONSE_MODES } from './group-response-mode.mjs';
import { normalizeFeishuStepPushMode, normalizeFeishuStepCardPanels } from './step-push-mode.mjs';
import { createVoice } from './voice.mjs';
import {
  syncSlashCommands,
  SLASH_COMMAND_MANIFEST,
} from './slash-command-registry.mjs';
import { normalizeSlashPanelConfig } from './slash-command-panel.mjs';
import {
  connectionTestTargetUnavailable,
  sendRememberedConnectionTest,
} from '../shared/connection-test.mjs';
import { t } from '../shared/i18n.mjs';
import { parseNotificationActionPress } from '../shared/notification-actions.mjs';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const CALLBACK_PROBE_SUCCESS_NOTICE = '✅ 修复完成：已实测收到 card.action.trigger，菜单按钮现在可用。';
const CALLBACK_PROBE_TIMEOUT_NOTICE = '⚠️ 修复验证超时：未收到测试卡按钮的 card.action.trigger，不能确认按钮已修复。请不要重复授权；先检查飞书开放平台的卡片回调配置，确认后再发送 /repair。';
const CALLBACK_PROBE_SEND_FAILURE_NOTICE = '⚠️ 修复验证失败：无法发送专用测试卡，不能确认 card.action.trigger 已恢复。请不要重复授权；先检查机器人消息权限和连接状态。';
const CALLBACK_PROBE_ABORT_NOTICE = '⚠️ 修复验证中断：Runtime 已停止，未完成 card.action.trigger 实测，不能确认修复成功。请不要重复授权；先等待机器人恢复连接。';
const REUSABLE_WS_STATES = new Set(['connected', 'connecting', 'reconnecting']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function strictCardOperatorOpenId(event) {
  return nonEmptyString(event?.operator?.open_id)
    ?? nonEmptyString(event?.operator?.operator_id?.open_id);
}

function websocketState(wsClient, fallback) {
  try {
    const state = wsClient?.getConnectionStatus?.()?.state;
    return typeof state === 'string' && state ? state : fallback;
  } catch {
    return fallback;
  }
}

function probeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function httpInstanceWithTimeout(httpInstance, timeoutMs) {
  if (!httpInstance || typeof httpInstance.request !== 'function') return undefined;
  const optionsWithTimeout = (options) => ({
    ...(options ?? {}),
    timeout: options?.timeout ?? timeoutMs,
  });
  return {
    request: (options) => httpInstance.request(optionsWithTimeout(options)),
    get: (url, options) => httpInstance.get(url, optionsWithTimeout(options)),
    delete: (url, options) => httpInstance.delete(url, optionsWithTimeout(options)),
    head: (url, options) => httpInstance.head(url, optionsWithTimeout(options)),
    options: (url, options) => httpInstance.options(url, optionsWithTimeout(options)),
    post: (url, data, options) => httpInstance.post(url, data, optionsWithTimeout(options)),
    put: (url, data, options) => httpInstance.put(url, data, optionsWithTimeout(options)),
    patch: (url, data, options) => httpInstance.patch(url, data, optionsWithTimeout(options)),
  };
}

export function createBridgeStatus({ allowedSenderCount = 1 } = {}) {
  return {
    startedAt: null,
    ready: false,
    feishuLongConnectionState: 'idle',
    harnessReachable: false,
    messagesReceived: 0,
    messagesReplied: 0,
    messagesRejected: 0,
    reactionsAdded: 0,
    reactionsRemoved: 0,
    reactionErrors: 0,
    streamResponses: 0,
    streamUpdates: 0,
    streamFallbacks: 0,
    streamErrors: 0,
    cardActionsReceived: 0,
    cardActionProbesVerified: 0,
    lastMessageAt: null,
    lastReplyAt: null,
    lastRejectedAt: null,
    lastCardActionAt: null,
    lastError: null,
    agentPreset: 'standard',
    authorizationMode: 'sender-open-id-allowlist',
    allowedSenderCount,
    slashCommandRegistration: 'idle',
    slashCommandsRegistered: 0,
    slashCommandsExisting: 0,
    slashCommandsFailed: 0,
    slashCommandsRemoved: 0,
    slashCommandsError: null,
  };
}

/**
 * Owns one live Feishu long connection and the already-tested bridge stack.
 * The class intentionally receives the SDK and Harness dependencies so the
 * plugin can run it in-process while tests exercise the lifecycle without a
 * real Feishu tenant.
 */
export class FeishuRuntime {
  #lark;
  #botId;
  #botName = null;
  #appId;
  #appSecret;
  #domain;
  #botOpenId;
  #groupResponseMode;
  #mentionTopicReply;
  #stepPush;
  #stepPushMode;
  #stepCardPanels;
  #voice = null;
  #sessionSyncTargetsFor;
  #runningSessionsFor = null;
  /** In-process notification action provider lookup (host plugin registry). */
  #resolveNotificationProvider = null;
  /** In-process assistant-hub option registry (host plugin extension point). */
  #assistantOptions = null;
  /** In-process workspace-switch option registry (host plugin extension point). */
  #workspaceSwitchOptions = null;
  #ownerOpenIds;
  #harness;
  #state;
  #contextEnhancement;
  #groupHistory;
  #accessPolicy;
  #replyTimeoutMs;
  #connectTimeoutMs;
  #requestTimeoutMs;
  #wsAgent;
  #logger;
  #diagnostics;
  #repair;
  #client = null;
  #bridge = null;
  #consumerMode;
  #acceptExternal;
  #wsClient = null;
  #starting = null;
  #stopping = null;
  #abortController = null;
  #pendingCardActionProbes = new Map();
  #status;
  #slashCommands = true;
  /** Which commands the "/" panel should offer, and in which order. */
  #slashPanel = null;
  /** HTTP instance kept for panel re-syncs after startup. */
  #slashHttpInstance = null;
  /**
   * Bumped on every panel change: a sync started for an older config stops at
   * its next checkpoint instead of racing the newer one (last writer wins).
   */
  #slashSyncEpoch = 0;
  /** Cancels the panel sync in flight; it stops before its next request. */
  #slashSyncCancel = null;
  /** Panel syncs run one after another, so two plans never interleave. */
  #slashSyncQueue = Promise.resolve();

  constructor({
    lark,
    consumerMode = 'standalone',
    acceptExternal,
    botId,
    botName = null,
    appId,
    appSecret,
    domain = 'feishu',
    botOpenId,
    groupResponseMode,
    mentionTopicReply = true,
    stepPush = false,
    stepPushMode = 'post',
    stepCardPanels,
    voice = null,
    sessionSyncTargetsFor = null,
    runningSessionsFor = null,
    resolveNotificationProvider = null,
    assistantOptions = null,
    workspaceSwitchOptions = null,
    ownerOpenId,
    ownerOpenIds,
    harness,
    state,
    contextEnhancement,
    groupHistory,
    accessPolicy,
    repair,
    replyTimeoutMs = 600000,
    connectTimeoutMs = 15000,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    slashCommands = true,
    slashPanel = null,
    wsAgent,
    logger = console,
  }) {
    if (!lark) throw new Error('FeishuRuntime requires the Feishu SDK');
    if (!appId || !appSecret) throw new Error('FeishuRuntime requires app credentials');
    const allowedOwners = Array.isArray(ownerOpenIds) ? ownerOpenIds : [ownerOpenId];
    const normalizedOwners = [...new Set(allowedOwners.filter((value) => typeof value === 'string' && value))];
    if (normalizedOwners.length === 0) throw new Error('FeishuRuntime requires at least one owner open_id');
    if (!harness) throw new Error('FeishuRuntime requires a Harness client');
    if (!state) throw new Error('FeishuRuntime requires a state store');
    if (repair !== undefined && repair !== null && !nonEmptyString(botId)) {
      throw new TypeError('FeishuRuntime repair capability requires a botId');
    }
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new TypeError('FeishuRuntime requestTimeoutMs must be a positive number');
    }

    this.#consumerMode = consumerMode;
    this.#acceptExternal = acceptExternal;
    this.#lark = lark;
    this.#botId = nonEmptyString(botId);
    this.#botName = typeof botName === 'string' && botName.trim() ? botName.trim() : null;
    this.#appId = appId;
    this.#appSecret = appSecret;
    this.#domain = domain;
    this.#botOpenId = nonEmptyString(botOpenId);
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(groupResponseMode);
    this.#mentionTopicReply = mentionTopicReply !== false;
    this.#stepPush = stepPush === true;
    this.#stepPushMode = normalizeFeishuStepPushMode(stepPushMode);
    this.#stepCardPanels = normalizeFeishuStepCardPanels(stepCardPanels);
    // voice 为 { config, secret } 来源;凭据缺失时 createVoice 返回禁用对象,
    // 桥接层完全跳过语音路径,不影响连接。
    this.#voice = voice == null
      ? null
      : createVoice({ settings: voice.config, secret: voice.secret, logger });
    this.#sessionSyncTargetsFor = typeof sessionSyncTargetsFor === 'function'
      ? sessionSyncTargetsFor
      : null;
    this.#runningSessionsFor = typeof runningSessionsFor === 'function'
      ? runningSessionsFor
      : null;
    this.#resolveNotificationProvider = typeof resolveNotificationProvider === 'function'
      ? resolveNotificationProvider
      : null;
    this.#assistantOptions = assistantOptions && typeof assistantOptions.collect === 'function'
      ? assistantOptions
      : null;
    this.#workspaceSwitchOptions = workspaceSwitchOptions && typeof workspaceSwitchOptions.collect === 'function'
      ? workspaceSwitchOptions
      : null;
    this.#ownerOpenIds = normalizedOwners;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#groupHistory = groupHistory;
    this.#accessPolicy = accessPolicy;
    this.#repair = repair ?? null;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#slashCommands = consumerMode !== 'external-consumer' && Boolean(slashCommands);
    this.#slashPanel = normalizeSlashPanelConfig(slashPanel);
    this.#wsAgent = wsAgent;
    this.#logger = logger; this.#diagnostics = createConnectionDiagnostics({ channel: 'feishu', logger });
    this.#status = createBridgeStatus({ allowedSenderCount: normalizedOwners.length });
  }

  get status() {
    return structuredClone(this.#status);
  }

  setGroupResponseMode(value) {
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(value);
    this.#bridge?.setGroupResponseMode(this.#groupResponseMode);
  }

  setMentionTopicReply(value) {
    this.#mentionTopicReply = value !== false;
    this.#bridge?.setMentionTopicReply(this.#mentionTopicReply);
  }

  setStepPush(value) {
    this.#stepPush = value === true;
    this.#bridge?.setStepPush(this.#stepPush);
  }

  setStepPushMode(value) {
    this.#stepPushMode = normalizeFeishuStepPushMode(value);
    this.#bridge?.setStepPushMode(this.#stepPushMode);
  }

  setStepCardPanels(value) {
    this.#stepCardPanels = normalizeFeishuStepCardPanels(value);
    this.#bridge?.setStepCardPanels(this.#stepCardPanels);
  }

  setVoice(source) {
    this.#voice = source == null
      ? null
      : createVoice({ settings: source.config, secret: source.secret, logger: this.#logger });
    this.#bridge?.setVoice(this.#voice);
  }

  /**
   * Record which commands the "/" panel should offer. The panel itself lives on
   * Feishu's side, so a connected bot re-syncs it in the background; the newer
   * config wins and any sync still running for the older one stops.
   */
  setSlashPanel(value) {
    this.#slashPanel = normalizeSlashPanelConfig(value);
    this.#slashSyncEpoch += 1;
    this.#scheduleSlashPanelSync();
  }

  async start() {
    while (true) {
      while (this.#stopping) await this.#stopping;
      if (this.#starting) return this.#starting;

      const wsClient = this.#wsClient;
      if (wsClient) {
        const state = websocketState(wsClient, this.#status.feishuLongConnectionState);
        if (REUSABLE_WS_STATES.has(state)) return this.status;

        await this.stop({ preserveError: state === 'failed' });
        continue;
      }

      // A partial/failed attempt may have created resources before its
      // WSClient became observable. Drain them before assigning a new attempt.
      if (this.#client || this.#bridge || this.#abortController) {
        await this.stop({
          preserveError: this.#status.feishuLongConnectionState === 'failed',
        });
        continue;
      }

      break;
    }

    let starting;
    starting = this.#start().finally(() => {
      if (this.#starting === starting) this.#starting = null;
    });
    this.#starting = starting;
    return starting;
  }

  async #start() {
    const abortController = new AbortController();
    this.#abortController = abortController;
    const { signal } = abortController;
    const abortError = () => (
      signal.reason ?? new DOMException('Feishu runtime stopped', 'AbortError')
    );
    const isCurrentStart = () => (
      !signal.aborted && this.#abortController === abortController
    );
    const assertCurrentStart = () => {
      if (!isCurrentStart()) throw abortError();
    };
    this.#status.startedAt = new Date().toISOString();
    this.#status.feishuLongConnectionState = 'connecting';
    this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();

    try {
      await atConnectionStage('harness.check', () => this.#harness.ensureRunning({ signal }));
      assertCurrentStart();
      this.#status.harnessReachable = true;

      const sdkDomain = this.#domain === 'lark'
        ? this.#lark.Domain.Lark
        : this.#lark.Domain.Feishu;
      const larkConfig = {
        appId: this.#appId,
        appSecret: this.#appSecret,
        domain: sdkDomain,
      };
      const httpInstance = httpInstanceWithTimeout(
        this.#lark.defaultHttpInstance,
        this.#requestTimeoutMs,
      );
      if (httpInstance) larkConfig.httpInstance = httpInstance;
      const client = new this.#lark.Client(larkConfig);
      this.#client = client;
      const channel = new VerifiedFeishuChannel({
        client,
        initialText: t('已连接 DeepSeek Harness，正在思考…'),
      });
      const bridge = this.#consumerMode === 'external-consumer' ? null : new FeishuHarnessBridge({
        client,
        channel,
        harness: this.#harness,
        state: this.#state,
        contextEnhancement: this.#contextEnhancement,
      groupHistory: this.#groupHistory,
        groupHistoryScope: this.#domain,
        accessPolicy: this.#accessPolicy,
        status: this.#status,
        allowedSenderOpenIds: new Set(this.#ownerOpenIds),
        botId: this.#botId,
        botName: this.#botName,
        appId: this.#appId,
        botOpenId: this.#botOpenId,
        groupResponseMode: this.#groupResponseMode,
        mentionTopicReply: this.#mentionTopicReply,
        stepPush: this.#stepPush,
        stepPushMode: this.#stepPushMode,
        stepCardPanels: this.#stepCardPanels,
        voice: this.#voice,
        sessionSyncTargetsFor: this.#sessionSyncTargetsFor,
        runningSessionsFor: this.#runningSessionsFor,
        resolveNotificationProvider: this.#resolveNotificationProvider,
        assistantOptions: this.#assistantOptions,
        workspaceSwitchOptions: this.#workspaceSwitchOptions,
        repair: this.#repair,
        requestTimeoutMs: this.#requestTimeoutMs,
        replyTimeoutMs: this.#replyTimeoutMs,
        // Interaction cards (approval/question buttons) are on by default.
        // Set DSH_IM_INTERACTION_CARDS=0 to fall back to plain-text replies.
        interactionCards: !['0', 'false', 'no', 'off'].includes(
          String(process.env.DSH_IM_INTERACTION_CARDS ?? '').trim().toLowerCase(),
        ),
        signal,
        logger: this.#logger,
      });
      this.#bridge = bridge;

      const dispatcher = new this.#lark.EventDispatcher({}).register({
        'im.message.receive_v1': (event) => {
          if (this.#consumerMode === 'external-consumer') {
            assertCurrentStart();
            if (typeof this.#acceptExternal !== 'function')
              throw Object.assign(new Error('consumer-unavailable'), { code: 'consumer-unavailable' });
            return this.#acceptExternal(event, { signal });
          }
          if (isCurrentStart()) void bridge.accept(event);
        },
        'im.message.reaction.created_v1': () => undefined,
        'im.message.reaction.deleted_v1': () => undefined,
        // Interactive-card button callbacks (only delivered when the app
        // subscribes card.action.trigger; the number-reply fallback covers
        // apps that do not).
        'card.action.trigger': (event) => {
          if (!isCurrentStart() || this.#consumerMode === 'external-consumer') return;
          this.#status.cardActionsReceived += 1;
          this.#status.lastCardActionAt = new Date().toISOString();
          if (this.#consumeCardActionProbe(event)) return;
          const handled = bridge.onCardAction(event);
          // Notification presses answer with a toast, and the dispatcher's
          // return value is that callback response: awaiting them keeps the
          // client spinner honest. Every other card action stays
          // fire-and-forget, because an approval flow can take far longer than
          // Feishu's callback response window.
          if (parseNotificationActionPress(event?.action?.value)) return handled;
          void handled;
        },
      });

      let settleReady;
      let settleError;
      const ready = new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          settleError(abortError());
        };
        const settle = (callback, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          callback(value);
        };
        const timer = setTimeout(() => {
          settle(
            reject,
            new Error(`Feishu WebSocket handshake timed out after ${this.#connectTimeoutMs}ms`),
          );
        }, this.#connectTimeoutMs);
        settleReady = () => {
          settle(resolve);
        };
        settleError = (error) => {
          settle(reject, error);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      // The SDK constructor can throw before Promise.all attaches below.
      // Keep the abort-driven rejection observed in that path as well.
      void ready.catch(() => undefined);

      const wsClient = new this.#lark.WSClient({
        ...larkConfig,
        ...(this.#wsAgent ? { agent: this.#wsAgent } : {}),
        loggerLevel: this.#lark.LoggerLevel.info,
        handshakeTimeoutMs: this.#connectTimeoutMs,
        onReady: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'connected';
          this.#status.ready = true;
          this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
          settleReady();
        },
        onError: (error) => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'failed';
          this.#status.ready = false;
          this.#status.error = this.#diagnostics.report(error, { operation: 'connection.monitor', botId: this.#botId, automatic: true }).publicError;
          this.#status.lastError = this.#status.error.message;

          settleError(error);
        },
        onReconnecting: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'reconnecting';
          this.#status.ready = false;
        },
        onReconnected: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'connected';
          this.#status.ready = true;
          this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
        },
      });
      this.#wsClient = wsClient;
      const wsStarted = Promise.resolve()
        .then(() => wsClient.start({ eventDispatcher: dispatcher }))
        .catch((error) => {
          settleError(error);
          throw error;
        });
      await Promise.all([wsStarted, ready]);
      assertCurrentStart();
      // Register the native Slash Command panel best-effort and asynchronously
      // so it never blocks the long-connection startup. The panel is only a
      // client-side convenience; failure here must not take the bot down. The
      // HTTP instance is kept so a later panel change can re-sync while running.
      if (this.#slashCommands && httpInstance) {
        this.#slashHttpInstance = httpInstance;
        this.#scheduleSlashPanelSync();
      }
      return this.status;
    } catch (error) {
      // stop() owns the terminal idle state for an explicitly aborted start.
      // In particular, do not let the rejected handshake waiter overwrite it.
      if (signal.aborted) throw error;
      this.#status.ready = false;
      this.#status.feishuLongConnectionState = 'failed';
      this.#status.error = this.#diagnostics.report(error, { operation: 'connection.restore', reuse: true, botId: this.#botId, automatic: true }).publicError;
      this.#status.lastError = this.#status.error.message;
      await this.#cleanup({ preserveError: true, abortController });
      throw error;
    }
  }

  /**
   * Send a one-shot callback card and resolve only after Feishu delivers the
   * exact message/nonce/operator tuple over card.action.trigger. The controller
   * uses this as the final proof for both browser- and chat-initiated repairs.
   */
  async beginCardActionProbe({ expectedOperatorOpenId, timeoutMs = 90_000 } = {}) {
    if (!this.#status.ready || !this.#client) {
      throw probeError('card_action_probe_unavailable', '飞书机器人尚未连接');
    }
    const operatorOpenId = nonEmptyString(expectedOperatorOpenId);
    if (!operatorOpenId || operatorOpenId === '*') {
      throw new TypeError('A precise Feishu operator open_id is required');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 10 * 60_000) {
      throw new TypeError('Card-action probe timeout must be between 1 and 600000ms');
    }

    const nonce = randomUUID().replaceAll('-', '');
    let response;
    try {
      response = await this.#client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: operatorOpenId,
          msg_type: 'interactive',
          content: cardActionProbeCard(nonce),
        },
      });
    } catch {
      void this.#sendCardActionProbeNotice(
        operatorOpenId,
        t(CALLBACK_PROBE_SEND_FAILURE_NOTICE),
        'failure',
      );
      throw probeError('card_action_probe_send_failed', '无法发送飞书卡片回调测试');
    }
    if (response?.code && response.code !== 0) {
      void this.#sendCardActionProbeNotice(
        operatorOpenId,
        t(CALLBACK_PROBE_SEND_FAILURE_NOTICE),
        'failure',
      );
      throw probeError('card_action_probe_send_failed', '无法发送飞书卡片回调测试');
    }
    const messageId = nonEmptyString(response?.data?.message_id)
      ?? nonEmptyString(response?.message_id);
    if (!messageId) {
      void this.#sendCardActionProbeNotice(
        operatorOpenId,
        t(CALLBACK_PROBE_SEND_FAILURE_NOTICE),
        'failure',
      );
      throw probeError('card_action_probe_send_failed', '飞书未返回测试卡片的消息 ID');
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const current = this.#pendingCardActionProbes.get(messageId);
        if (!current || current.nonce !== nonce) return;
        this.#pendingCardActionProbes.delete(messageId);
        void this.#sendCardActionProbeNotice(
          operatorOpenId,
          t(CALLBACK_PROBE_TIMEOUT_NOTICE),
          'timeout',
        );
        reject(probeError(
          'card_action_probe_timeout',
          '在规定时间内未收到飞书卡片按钮回调',
        ));
      }, timeoutMs);
      timeout.unref?.();
      this.#pendingCardActionProbes.set(messageId, {
        messageId,
        nonce,
        expectedOperatorOpenId: operatorOpenId,
        timeout,
        resolve,
        reject,
      });
    });
  }

  #consumeCardActionProbe(event) {
    const messageId = nonEmptyString(event?.context?.open_message_id);
    if (!messageId) return false;
    const probe = this.#pendingCardActionProbes.get(messageId);
    if (!probe) return false;
    const value = event?.action?.value;
    const operatorOpenId = strictCardOperatorOpenId(event);
    if (value?.action !== 'repair_verify'
      || value?.nonce !== probe.nonce
      || operatorOpenId !== probe.expectedOperatorOpenId) {
      return false;
    }
    clearTimeout(probe.timeout);
    this.#pendingCardActionProbes.delete(messageId);
    this.#status.cardActionProbesVerified += 1;
    // Start the terminal notification before resolving the controller-facing
    // probe. A repair may rotate the App Secret and immediately replace this
    // runtime after resolution; initiating the send here keeps chat and web
    // repair flows equally observable. Notification failure never invalidates
    // the callback proof itself.
    void this.#sendCardActionProbeNotice(
      operatorOpenId,
      t(CALLBACK_PROBE_SUCCESS_NOTICE),
      'success',
    ).finally(() => {
      probe.resolve({
        verified: true,
        messageId,
        operatorOpenId,
      });
    });
    return true;
  }

  #sendCardActionProbeNotice(operatorOpenId, text, outcome) {
    const client = this.#client;
    if (!client) {
      this.#logger.warn?.(`[dsh-feishu] unable to send the callback repair ${outcome} notice`);
      return Promise.resolve(false);
    }
    return Promise.resolve().then(async () => {
      const response = await client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: operatorOpenId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
      if (response?.code && response.code !== 0) {
        throw new Error('Feishu callback repair notice failed');
      }
      return true;
    }).catch(() => {
      this.#logger.warn?.(`[dsh-feishu] unable to send the callback repair ${outcome} notice`);
      return false;
    });
  }

  async sendConnectionTest(text) {
    if (!this.#status.ready || !this.#client) {
      const error = new Error('飞书机器人尚未连接');
      error.code = 'test-target-unavailable';
      throw error;
    }
    if (typeof text !== 'string' || !text.trim()) {
      throw new TypeError('Feishu connection test text is required');
    }
    const send = async (receiveIdType, receiveId, content) => {
      const response = await this.#client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text: content }),
        },
      });
      if (response?.code && response.code !== 0) {
        throw new Error(`Feishu connection test failed: ${response.msg || response.code}`);
      }
    };

    const ownerOpenId = this.#ownerOpenIds.find((value) => value !== '*');
    if (ownerOpenId) {
      await send('open_id', ownerOpenId, text);
      return { sent: true };
    }

    return sendRememberedConnectionTest({
      state: this.#state,
      text,
      channelLabel: t('飞书机器人'),
      send: async (target, content) => {
        const chatId = typeof target?.chatId === 'string' ? target.chatId.trim() : '';
        if (!chatId) throw connectionTestTargetUnavailable(t('飞书机器人'));
        await send('chat_id', chatId, content);
      },
    });
  }

  /**
   * The topic dimension an origin-return target carries, or null. Only the
   * well-formed shape produced by the delivery adapter (`{ kind: 'managed' |
   * 'thread', scope, id, ... }`) is accepted; anything else degrades to the
   * historical chat-level presentation.
   */
  #originTopicOf(target) {
    const topic = target?.topic;
    if (!topic || typeof topic !== 'object' || Array.isArray(topic)) return null;
    if (topic.kind !== 'managed' && topic.kind !== 'thread') return null;
    return topic;
  }

  /** Topic passthrough fields for the bridge's origin-return anchor arming. */
  #originTopicContext(target) {
    const topic = this.#originTopicOf(target);
    if (!topic || typeof target?.conversationKey !== 'string' || !target.conversationKey) return {};
    return {
      topicKey: target.conversationKey,
      ...(typeof topic.rootMessageId === 'string' && topic.rootMessageId
        ? { topicRootMessageId: topic.rootMessageId }
        : {}),
      ...(typeof topic.threadId === 'string' && topic.threadId
        ? { topicThreadId: topic.threadId }
        : {}),
    };
  }

  async presentSessionSyncApproval(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge) return false;
    const actor = typeof target?.route?.openId === 'string' ? target.route.openId.trim() : '';
    if (!actor) return false;
    return this.#bridge.presentSessionSyncApproval(interaction, {
      key: options.key, actor, validate: options.validate,
      chatId: actor, receiveIdType: 'open_id',
      send: (text) => this.sendProactiveText(target, text),
    }, options);
  }

  async presentSessionSyncQuestion(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge) return false;
    const topicContext = this.#originTopicContext(target);
    // DM 目标：保持既有语义——open_id 收件，作答资格沿用 validate 的收件人校验。
    // 来源档案带托管话题维度（p2p:ou:managed:<root>）时把维度一并交给桥：
    // 呈现前桥会按它还原 reply_in_thread 意图，提问卡以 reply_in_thread 落进
    // 话题，而不是在单聊主界面开新消息。
    if (target?.kind === 'user') {
      const actor = nonEmptyString(target.route?.openId);
      if (!actor) return false;
      return this.#bridge.presentSessionSyncQuestion(interaction, {
        key: options.key, actor, validate: options.validate,
        chatId: actor, receiveIdType: 'open_id', requiresMention: false,
        // 投递目标 kind 就是会话方向的权威来源：事件通知的合成键
        // （notify:<botId>:<targetId>）没有方向前缀，按压作答时只能靠随
        // 卡片路由持久化的这条记录去套访问策略。
        conversationType: 'direct',
        ...topicContext,
      }, options);
    }
    // 群/话题目标：同样发交互提问卡（chat_id 收件）。此前在这里被
    // `kind !== 'user'` 一刀切拒绝，事件通知/来源回投的提问在群里只能
    // 降级成纯文本，无法点按钮或文字作答。
    if (target?.kind !== 'group') return false;
    const chatId = nonEmptyString(target.route?.chatId);
    if (!chatId) return false;
    // pending key 交给调用方：来源回投由 adapter 缺省给 origin 会话键（话题
    // 来源时含 :thread:/:managed: 维度，话题内文字作答才能路由回这道题），
    // 通知目标呈现沿用 notify:<botId>:<targetId>（按钮/引用回复作答，纯文本
    // 不路由，与既有行为一致）；两者都缺省时回退群 scope key。需要 @ 的群
    // 沿用既有群消息规则，纯文本兜底提示 @机器人 后作答。话题维度同时交给
    // 桥：呈现前还原锚点消息并把卡以 reply_in_thread 送回话题。
    return this.#bridge.presentSessionSyncQuestion(interaction, {
      key: typeof options.key === 'string' && options.key ? options.key : `group:${chatId}`,
      actor: '', group: true, validate: options.validate,
      chatId, receiveIdType: 'chat_id',
      requiresMention: this.#groupResponseMode !== FEISHU_GROUP_RESPONSE_MODES.ALL,
      // 群/话题目标：方向同样是投递目标 kind，随卡片路由持久化，
      // 让群通知目标上的提问卡按「群聊」场景的访问设置判定作答者。
      conversationType: 'group',
      ...topicContext,
    }, options);
  }

  /**
   * 事件通知回投 IM 来源话题时的可回复锚点：`originTopic` 是宿主侧按会话键
   * 还原的话题维度（`:managed:` 自带根消息 id、`:thread:` 带 threadId）。交给
   * 桥按持久托管登记/内存锚点表解析；解析不出返回 null，投递退化为聊天级新
   * 消息（保投递优先于保话题，与桥内既有降级一致）。
   */
  #originNoticeAnchor(originTopic) {
    if (!originTopic || typeof originTopic !== 'object' || !this.#bridge
      || typeof this.#bridge.armOriginTopicAnchor !== 'function') return null;
    const anchor = this.#bridge.armOriginTopicAnchor({
      topicKey: originTopic.conversationKey,
      ...(typeof originTopic.rootMessageId === 'string' && originTopic.rootMessageId
        ? { topicRootMessageId: originTopic.rootMessageId } : {}),
      ...(typeof originTopic.threadId === 'string' && originTopic.threadId
        ? { topicThreadId: originTopic.threadId } : {}),
    });
    return typeof anchor === 'string' && anchor ? anchor : null;
  }

  async sendProactiveText(target, text, {
    signal, format = 'plain', receipt = false, notice = null, originTopic = null,
  } = {}) {
    if (!this.#status.ready || !this.#client) {
      const error = new Error('飞书机器人尚未连接');
      error.code = 'bot-not-connected';
      throw error;
    }
    const receiveIdType = target?.kind === 'user' ? 'open_id'
      : target?.kind === 'group' ? 'chat_id' : null;
    const receiveId = target?.kind === 'user'
      ? nonEmptyString(target?.route?.openId)
      : target?.kind === 'group'
        ? nonEmptyString(target?.route?.chatId)
        : null;
    if (!receiveIdType || !receiveId) {
      const error = new TypeError('Invalid Feishu proactive delivery target');
      error.code = 'invalid-target';
      throw error;
    }
    if (format !== 'plain' && format !== 'markdown') {
      const error = new TypeError('Message format must be plain or markdown');
      error.code = 'bad-request';
      throw error;
    }
    if (typeof receipt !== 'boolean' || (receipt && target.kind !== 'group'))
      throw Object.assign(new Error('capability-unavailable'), { code: 'capability-unavailable' });
    signal?.throwIfAborted();
    const activeSignal = signal
      ? AbortSignal.any([signal, this.#abortController.signal])
      : this.#abortController.signal;
    // IM 来源通知：解析话题锚点，后续 create/reply 都带它，消息以
    // reply_in_thread 落进 /new 创建的话题，而不是聊天主 feed。
    const replyTo = this.#originNoticeAnchor(originTopic);
    if (format === 'markdown') {
      return this.#sendProactiveMarkdown({ receiveIdType, receiveId, text, notice, receipt, activeSignal, replyTo });
    }
    const response = await this.#createProactiveMessage(
      receiveIdType, receiveId, 'text', JSON.stringify({ text }), activeSignal, replyTo,
    );
    return this.#proactiveSendResult(response, receiveId, receipt);
  }

  /**
   * 一条主动消息的 im.message.create 调用（卡片/文本共用）。带 `replyTo` 时改用
   * message.reply + reply_in_thread，把通知送回话题；引用消息被删/撤回或回复
   * 失败时自动回退到聊天级 create，保证通知绝不丢失。
   */
  async #createProactiveMessage(receiveIdType, receiveId, msgType, content, activeSignal, replyTo = null) {
    if (replyTo) {
      try {
        return await waitForFeishuOperation(() => this.#client.im.v1.message.reply({
          path: { message_id: replyTo },
          data: { msg_type: msgType, content, reply_in_thread: true },
        }), {
          signal: activeSignal,
          timeoutMs: this.#requestTimeoutMs,
          stage: `origin notice reply (${this.#requestTimeoutMs}ms)`,
        });
      } catch (error) {
        if (activeSignal.aborted) throw error;
        this.#logger.warn?.(
          '[dsh-feishu] origin topic notice reply failed; falling back to chat-level send:',
          error?.message ?? String(error),
        );
      }
    }
    return waitForFeishuOperation(() => this.#client.im.v1.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: receiveId,
        msg_type: msgType,
        content,
      },
    }), {
      signal: activeSignal,
      timeoutMs: this.#requestTimeoutMs,
      stage: `proactive text send (${this.#requestTimeoutMs}ms)`,
    });
  }

  /** 主动消息的统一结果：错误码映射 + 可选回执校验。 */
  #proactiveSendResult(response, receiveId, receipt) {
    if (response?.code && response.code !== 0) {
      const error = new Error(`Feishu proactive delivery failed: ${response.msg || response.code}`);
      error.code = 'target-rejected';
      throw error;
    }
    if (!receipt) return { sent: true };
    const messageId = response?.data?.message_id;
    const conversationId = response?.data?.chat_id;
    if (typeof messageId !== 'string' || !messageId || messageId.length > 512 || conversationId !== receiveId)
      throw Object.assign(new Error('send-result-unknown'), { code: 'send-result-unknown' });
    return { sent: true, receipt: { version: 1, messageId, conversationId } };
  }

  /**
   * markdown 主动消息（事件通知走这里）。截断判定基准是这张单元素卡
   * 序列化后的实际 UTF-8 字节数（NOTICE_CARD_MAX_BYTES，与流式过程卡同一
   * 安全预算）：恰好不超限的通知发出的字节与今天完全一致，绝不误分页；
   * 超限时交给分页链路，内容一字不丢。宿主带结构化 notice 时先试 severity
   * 样式卡（上色 + 异常红横幅），被飞书拒绝时降级重试一次裸 markdown 卡。
   */
  async #sendProactiveMarkdown({ receiveIdType, receiveId, text, notice, receipt, activeSignal, replyTo = null }) {
    const singleCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: text }] },
    });
    // 结构化通知（飞书专属）：按 severity 上色，异常组带整宽红色横幅
    const styled = validNotice(notice)
      && Buffer.byteLength(singleCard, 'utf8') <= NOTICE_CARD_MAX_BYTES
      ? noticeCard(notice)
      : null;
    if (styled) {
      let styledResponse = null;
      try {
        const response = await this.#createProactiveMessage(
          receiveIdType, receiveId, 'interactive', styled, activeSignal, replyTo,
        );
        // 业务 code 非 0 同样是「样式卡被拒」：必须在这里（try 内）抛出，
        // 才能落进下方 catch 走降级。恢复 ae043d28 原契约——其 dispatch()
        // 就是把 code 非 0 检查放在 try 内抛 target-rejected；2d7652b6 重构
        // 时把该检查挪出 try 且未声明，17ab55ac 合并解决冲突沿用后，HTTP
        // 不报错、code 非 0 的拒绝不再触发裸卡降级，整条通知以
        // target-rejected 丢失（5.8.9–5.8.11 线上回归）。
        if (response?.code && response.code !== 0) {
          const error = new Error(`Feishu proactive delivery failed: ${response.msg || response.code}`);
          error.code = 'target-rejected';
          throw error;
        }
        // 仅在样式卡确实被接受时记录；被拒路径 styledResponse 保持 null，
        // 自然落到下方裸 markdown 单卡降级发送。
        styledResponse = response;
      } catch (error) {
        // 样式卡被飞书拒绝/发送报错时降级重试裸 markdown 卡，保证通知不丢；
        // 信号已中止则直接交回调用方（不静默吞掉投递失败）。
        if (activeSignal.aborted) throw error;
        this.#logger.warn?.(
          `[dsh-feishu] styled notice card rejected, retrying a plain markdown card [${error?.code ?? error?.name}]`,
        );
      }
      if (styledResponse) return this.#proactiveSendResult(styledResponse, receiveId, receipt);
    }
    if (Buffer.byteLength(singleCard, 'utf8') <= NOTICE_CARD_MAX_BYTES) {
      const response = await this.#createProactiveMessage(receiveIdType, receiveId, 'interactive', singleCard, activeSignal, replyTo);
      return this.#proactiveSendResult(response, receiveId, receipt);
    }
    return this.#sendPaginatedNotice({ receiveIdType, receiveId, text, notice, receipt, activeSignal, replyTo });
  }

  /**
   * 超限通知的两条出路：
   * 1. 宿主带了结构化 notice 且 bridge 进程在（同进程宿主插件）：发一页式
   *    交互翻页卡，◀/▶ 由 bridge 保存的分页状态原地 patch（presentNoticeCard）。
   * 2. 无 bridge（external-consumer）或无结构化 notice：按字节预算顺序分段
   *    发送，每段显式标注页码（第 x/y 页 · 共 n 字），内容一字不丢，只是
   *    没有翻页按钮。回执以最后一段为准。
   */
  async #sendPaginatedNotice({ receiveIdType, receiveId, text, notice, receipt, activeSignal, replyTo = null }) {
    if (notice && typeof notice.noticeId === 'string' && notice.noticeId && this.#bridge) {
      const messageId = await this.#bridge.presentNoticeCard(notice, {
        chatId: receiveId, receiveIdType, ...(replyTo ? { replyTo } : {}),
      });
      if (!receipt) return { sent: true };
      if (typeof messageId !== 'string' || !messageId || messageId.length > 512) {
        throw Object.assign(new Error('send-result-unknown'), { code: 'send-result-unknown' });
      }
      return { sent: true, receipt: { version: 1, messageId, conversationId: receiveId } };
    }
    const totalChars = [...text].length;
    // 页码行 + 卡片 JSON 包装的开销统一按 1KB 预留。
    const pages = splitNoticeBodyMarkdown(text, NOTICE_CARD_MAX_BYTES - 1_024);
    let lastResponse = null;
    for (const [index, page] of pages.entries()) {
      activeSignal?.throwIfAborted();
      const label = pages.length > 1
        ? `${t('第 {page}/{pages} 页 · 共 {total} 字', {
          page: index + 1, pages: pages.length, total: totalChars,
        })}\n\n`
        : '';
      lastResponse = await this.#createProactiveMessage(receiveIdType, receiveId, 'interactive', JSON.stringify({
        schema: '2.0',
        body: { elements: [{ tag: 'markdown', content: `${label}${page}` }] },
      }), activeSignal, replyTo);
    }
    return this.#proactiveSendResult(lastResponse, receiveId, receipt);
  }

  /**
   * Deliver one notification as an interactive card carrying its action
   * buttons. `payload.actions` is already normalized by the Host delivery
   * service; presentation and the messageId → nonce route live in the bridge.
   *
   * Returns null when this runtime cannot present a card (not connected, no
   * bridge, no buttons, oversized body): the delivery layer then falls back to
   * the existing markdown send, buttons dropped. A send failure is logged and
   * also answered with null, because the bridge has already retired the nonce
   * — the fallback must never leave a pressable keyboard behind.
   */
  async sendProactiveCard(target, payload = {}, options = {}) {
    options.signal?.throwIfAborted();
    const bridge = this.#bridge;
    if (!this.#status.ready || !bridge || typeof bridge.sendProactiveCard !== 'function') return null;
    try {
      return await bridge.sendProactiveCard(target, payload, options);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      this.#logger.warn?.(
        '[dsh-feishu] unable to send a notification card; the notice continues as plain text:',
        error?.message ?? error,
      );
      return null;
    }
  }

  /** Rewrite or retire one previously delivered notification card. */
  async editProactiveCard(target, cardRef, payload = {}, options = {}) {
    void target;
    options.signal?.throwIfAborted();
    const bridge = this.#bridge;
    if (!bridge || typeof bridge.editProactiveCard !== 'function') return { updated: false };
    return bridge.editProactiveCard(cardRef, payload, options);
  }

  async historyChecked(identity, route, query, { signal } = {}) {
    const client = this.#client;
    if (!client || this.#consumerMode !== 'external-consumer')
      throw Object.assign(new Error('bot-not-connected'), { code: 'bot-not-connected' });
    const result = await readExternalHistory(client, identity, route, query, signal);
    signal?.throwIfAborted();
    if (this.#client !== client)
      throw Object.assign(new Error('bot-not-connected'), { code: 'bot-not-connected' });
    return result;
  }

  async replyChecked(route, text, { signal } = {}) {
    if (!route || typeof route.messageId !== 'string' || typeof route.conversationId !== 'string'
      || typeof route.actorId !== 'string' || typeof text !== 'string' || !text.trim() || text.length > 4000)
      throw Object.assign(new Error('bad-request'), { code: 'bad-request' });
    const client = this.#client;
    if (!client || this.#consumerMode !== 'external-consumer')
      throw Object.assign(new Error('bot-not-connected'), { code: 'bot-not-connected' });
    signal?.throwIfAborted();
    const current = await client.im.v1.message.get({ path: { message_id: route.messageId } });
    const source = current?.data?.items?.find(item => item.message_id === route.messageId);
    if (current?.code || !source || source.deleted === true || source.chat_id !== route.conversationId
      || source.sender?.sender_type !== 'user' || source.sender?.id_type !== 'open_id'
      || source.sender?.id !== route.actorId || (source.thread_id || undefined) !== route.threadId
      || (source.root_id || undefined) !== route.rootId || (source.parent_id || undefined) !== route.parentId)
      throw Object.assign(new Error('stale-route'), { code: 'stale-route' });
    signal?.throwIfAborted();
    if (this.#client !== client) throw Object.assign(new Error('bot-not-connected'), { code: 'bot-not-connected' });
    let response;
    try {
      response = await client.im.v1.message.reply({
        path: { message_id: route.messageId },
        data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: Boolean(route.threadId) },
      });
    } catch (cause) {
      // The request may have reached Lark. Do not turn an ambiguous result into
      // a retryable pre-send failure or send again on the group mainline.
      throw Object.assign(new Error('reply-result-unknown', { cause }), { code: 'reply-result-unknown' });
    }
    const messageId = response?.data?.message_id;
    if (response?.code || typeof messageId !== 'string' || !messageId)
      throw Object.assign(new Error('reply-result-unknown'), { code: 'reply-result-unknown' });
    return { sent: true, messageId };
  }

  /**
   * Queue one panel sync for the current config.
   *
   * Two saves in a row used to run two syncs concurrently, and the older one
   * kept deleting and creating commands from a plan nobody wanted anymore. Here
   * the run in flight is cancelled first — it stops at its next checkpoint while
   * requests already sent are left to finish — and the new run starts only once
   * it has settled, so the panel converges to the newest config.
   */
  #scheduleSlashPanelSync() {
    const httpInstance = this.#slashHttpInstance;
    const connectionSignal = this.#abortController?.signal;
    if (!this.#slashCommands || !httpInstance || !connectionSignal || connectionSignal.aborted) return;
    const epoch = this.#slashSyncEpoch;
    this.#slashSyncCancel?.();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const forwardAbort = () => cancel();
    this.#slashSyncCancel = cancel;
    connectionSignal.addEventListener('abort', forwardAbort, { once: true });
    if (connectionSignal.aborted) cancel();
    const run = this.#slashSyncQueue.then(() => this.#registerSlashCommands(
      httpInstance,
      () => !connectionSignal.aborted && this.#abortController?.signal === connectionSignal,
      controller.signal,
      epoch,
    ));
    const settled = run.then(() => {}, () => {});
    this.#slashSyncQueue = settled;
    void settled.then(() => {
      connectionSignal.removeEventListener('abort', forwardAbort);
      if (this.#slashSyncCancel === cancel) this.#slashSyncCancel = null;
    });
  }

  async #registerSlashCommands(httpInstance, isCurrentStart, signal, epoch = this.#slashSyncEpoch) {
    this.#status.slashCommandRegistration = 'registering';
    this.#status.slashCommandsError = null;
    try {
      const result = await syncSlashCommands({
        appId: this.#appId,
        appSecret: this.#appSecret,
        domain: this.#domain,
        httpInstance,
        signal,
        manifest: SLASH_COMMAND_MANIFEST,
        config: this.#slashPanel,
      });
      // A newer panel config took over while this sync was running: its own run
      // reports the outcome, so this one only stops.
      if (!isCurrentStart() || epoch !== this.#slashSyncEpoch || result.superseded === true) return;
      this.#status.slashCommandRegistration = 'done';
      this.#status.slashCommandsRegistered = result.created.length;
      this.#status.slashCommandsExisting = result.existing.length;
      this.#status.slashCommandsFailed = result.failed.length;
      this.#status.slashCommandsRemoved = result.deleted.length;
      this.#status.slashCommandsError = result.failed.length > 0
        ? result.failed.map((f) => `/${f.command}: ${f.error?.message ?? String(f.error)}`).join('; ')
        : null;
      if (result.created.length > 0 || result.deleted.length > 0) {
        this.#logger.info?.(
          `[dsh-feishu] slash panel synced: ${result.created.length} added, ${result.deleted.length} removed`,
        );
      }
      if (result.failed.length > 0) {
        this.#logger.warn?.(
          `[dsh-feishu] ${result.failed.length} slash command(s) failed to register: ${this.#status.slashCommandsError}`,
        );
      }
    } catch (error) {
      if (!isCurrentStart()) return;
      this.#status.slashCommandRegistration = 'failed';
      this.#status.slashCommandsError = error?.message ?? String(error);
      this.#logger.warn?.(
        `[dsh-feishu] slash command registration skipped: ${this.#status.slashCommandsError}`,
      );
    }
  }

  stop(options = {}) {
    if (this.#stopping) return this.#stopping;

    let stopping;
    stopping = this.#stop(options).finally(() => {
      if (this.#stopping === stopping) this.#stopping = null;
    });
    this.#stopping = stopping;
    return stopping;
  }

  async #stop({ preserveError = false } = {}) {
    const abortController = this.#abortController;
    if (this.#abortController === abortController) this.#abortController = null;
    abortController?.abort(new DOMException('Feishu runtime stopped', 'AbortError'));

    const starting = this.#starting;
    if (starting) await starting.catch(() => undefined);
    return this.#cleanup({ preserveError, abortController });
  }

  async #cleanup({ preserveError = false, abortController } = {}) {
    const error = preserveError ? this.#status.lastError : null;
    const diagnostic = preserveError ? this.#status.error : null;
    if (this.#abortController === abortController) this.#abortController = null;
    abortController?.abort(new DOMException('Feishu runtime stopped', 'AbortError'));
    for (const probe of this.#pendingCardActionProbes.values()) {
      clearTimeout(probe.timeout);
      void this.#sendCardActionProbeNotice(
        probe.expectedOperatorOpenId,
        t(CALLBACK_PROBE_ABORT_NOTICE),
        'abort',
      );
      probe.reject(probeError('abort', '飞书运行时已停止'));
    }
    this.#pendingCardActionProbes.clear();
    this.#status.ready = false;
    const wsClient = this.#wsClient;
    this.#wsClient = null;
    wsClient?.close({ force: true });
    const bridge = this.#bridge;
    this.#bridge = null;
    let timer;
    try {
      const idle = await Promise.race([
        (bridge?.waitForIdle() ?? Promise.resolve()).then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), 2_000);
          timer.unref?.();
        }),
      ]);
      if (!idle) this.#logger.warn?.('[dsh-feishu] bridge idle wait timed out after 2000ms; continuing cleanup');
    } finally {
      clearTimeout(timer);
    }
    this.#client = null;
    this.#status.feishuLongConnectionState = preserveError ? 'failed' : 'idle';
    this.#status.slashCommandRegistration = 'idle';
    this.#status.error = diagnostic;
    this.#status.lastError = error;
    if (!preserveError) this.#diagnostics.clear();
    return this.status;
  }
}
