import { createHash } from 'node:crypto';

import { DEFAULT_TIMEOUT_NOTICE_MINUTES } from '../../src/channels/shared/bot-workspace-store.mjs';
import { normalizeDeliverySuggestion, normalizeDeliveryTarget } from './delivery-adapter.mjs';
import { COMPETITIVE_APPROVAL_CHANNELS } from '../../src/channels/shared/harness-approval.mjs';
import { t } from '../../src/channels/shared/i18n.mjs';
import { managedTopicKey } from '../../src/channels/feishu/message-utils.mjs';
import { validateModelOptions } from '../../src/channels/shared/model-setting.mjs';
import { workspaceMatchesBinding } from '../../src/channels/shared/workspace-binding.mjs';
import { harnessQuestionText, questionNoticeFieldsText } from '../../src/channels/shared/harness-question.mjs';
import {
  normalizeNotificationActions,
  notificationActionFallbackLine,
} from '../../src/channels/shared/notification-actions.mjs';

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TARGET_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const DRAFT_TARGET_ID = '__test__';
/** Synthetic delivery target id for notices routed to a Session's origin IM chat. */
const ORIGIN_NOTICE_TARGET_ID = '__origin_notice__';
/**
 * 「回合级」事件通知的关键字：只有勾了这些之一，session/event 才有事可做。
 * startup / shutdown / crash 是宿主生命周期通知（走另一条路，且 shutdown/crash
 * 缺省为 true），不能算进这道门。
 */
const SESSION_NOTICE_EVENTS = Object.freeze(['completed', 'failed', 'question', 'timeout']);

const ADAPTER_METHODS = Object.freeze([
  'ownsBot',
  'listBots',
  'listTargets',
  'listSuggestions',
  'createTarget',
  'updateTarget',
  'deleteTarget',
  'sendText',
]);

const DELIVERY_ERROR_CODES = new Set([
  'ds-bot-unavailable',
  'ds-bot-not-found',
  'ds-bot-bound',
  'ds-bot-private-required',
  'ds-bot-binding-conflict',
  'bad-request',
  'account-unverified',
  'account-changed',
  'target-changed',
  'capability-unavailable',
  'unknown-bot',
  'unknown-target',
  'target-conflict',
  'invalid-target',
  'invalid-model-options',
  'bot-not-connected',
  'target-rejected',
  'delivery-failed',
  'send-result-unknown',
  'session-sync-unavailable',
  'cancelled',
  'provider-unavailable',
  'consumer-unavailable',
  'consumer-conflict',
  'ingress-not-accepted',
  'invalid-inbound',
  'stale-route',
  'reply-result-unknown',
  'history-permission-denied',
  'history-unavailable',
  'thread-unavailable',
  'untrusted-source',
  // Notification action buttons: a descriptor that failed validation, a
  // callback button whose owner never registered, or a duplicate registration.
  'action-provider-unknown',
  'action-provider-exists',
  'action-invalid',
  'action-unsupported',
]);

const SESSION_SYNC_METHODS = Object.freeze([
  'setSessionSync',
  'listSessionSyncTargets',
  'sendSessionSyncText',
]);

function deliveryError(code, message = code, options) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function botIdOf(value) {
  if (typeof value !== 'string' || !BOT_ID_PATTERN.test(value)) {
    throw deliveryError('bad-request', 'Invalid bot id');
  }
  return value;
}

function targetIdOf(value) {
  if (typeof value !== 'string' || !TARGET_ID_PATTERN.test(value)) {
    throw deliveryError('bad-request', 'Invalid target id');
  }
  return value;
}

function conversationKeyOf(value) {
  if (typeof value !== 'string' || !value || value.length > 1_024
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw deliveryError('bad-request', 'Invalid private conversation');
  }
  return value;
}

function targetObject(value, { includesTargetId } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw deliveryError('bad-request', 'Invalid target');
  }
  if (includesTargetId) targetIdOf(value.targetId);
  else if (Object.hasOwn(value, 'targetId')) {
    throw deliveryError('bad-request', 'A target id cannot be changed');
  }
  return value;
}

function draftTargetObject(value) {
  targetObject(value);
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('route')) {
    throw deliveryError('bad-request', 'Invalid draft target');
  }
  return value;
}

function cancellation(signal) {
  if (signal?.aborted) throw deliveryError('cancelled', 'Request cancelled');
}

/** timeoutNotice 单个阈值的上限：一周（10080 分钟），与存储层一致。 */
const TIMEOUT_NOTICE_MINUTES_MAX = 10_080;

/**
 * 一侧阈值列表的读取容错：number（旧形状）/数组 → 有效阈值（整数 1–10080，
 * 0 与其他非法值丢弃）；字段缺失或形状不可读 → 共享默认 40。数组为空（该侧
 * 明确关闭）原样返回 []。
 */
function timeoutThresholdList(configured) {
  if (configured === undefined || (!Array.isArray(configured) && typeof configured !== 'number')) {
    return [DEFAULT_TIMEOUT_NOTICE_MINUTES];
  }
  const entries = Array.isArray(configured) ? configured : [configured];
  return entries.filter((minutes) => Number.isInteger(minutes)
    && minutes >= 1 && minutes <= TIMEOUT_NOTICE_MINUTES_MAX);
}

/** 结构化通知允许的 severity；与卡片模板色一一对应。 */
const NOTICE_SEVERITIES = new Set(['success', 'warning', 'info', 'stop', 'fatal']);

/**
 * 校验并规范化一条结构化通知（形状见 workspace-notifier 的 composeNotice）：
 * `{ title, severity, header, body, banner? }` 全字符串，severity 必须命中枚举。
 * 形状不合法返回 null——调用方据此按「没有 notice」投递纯文本，绝不让样式
 * 问题把原本能成功的通知打失败（fail-closed 到历史行为）。
 */
function sanitizeNotice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { title, severity, header = '', body = '', banner } = value;
  if (typeof title !== 'string' || !title.trim()) return null;
  if (!NOTICE_SEVERITIES.has(severity)) return null;
  if (typeof header !== 'string' || typeof body !== 'string') return null;
  if (banner !== undefined && banner !== null && typeof banner !== 'string') return null;
  const notice = { title, severity, header, body };
  if (typeof banner === 'string' && banner) notice.banner = banner;
  return notice;
}

function publicOperationError(error, fallback = 'delivery-failed') {
  if (error?.code === 'workspace-bot-not-found') {
    return deliveryError('unknown-bot', 'Unknown bot', { cause: error });
  }
  if (DELIVERY_ERROR_CODES.has(error?.code)) return error;
  return deliveryError(fallback, fallback, { cause: error });
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object'
    || typeof adapter.channel !== 'string' || !CHANNEL_PATTERN.test(adapter.channel)) {
    throw new TypeError('A delivery adapter with a valid channel is required');
  }
  for (const method of ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new TypeError(`A complete delivery adapter is required (${method})`);
    }
  }
  return adapter;
}

function sessionSyncState(value, available) {
  const enabled = value?.enabled === true;
  if (!available) return { enabled, state: 'unavailable' };
  const state = value?.state;
  if (['off', 'active', 'waiting', 'unavailable'].includes(state)) {
    return { enabled, state };
  }
  return { enabled: false, state: 'unavailable' };
}

function questionNoticeText(interaction) {
  const questions = Array.isArray(interaction?.payload?.questions) ? interaction.payload.questions : [];
  const first = questions[0];
  if (!first) return t('本会话有问题等待回答，请在桌面端回答。');
  // 事件通知的提问兜底文本：工作区与首条提示词字段块前置（与完成通知字段
  // 块同口径，见 harness-question.questionNoticeFieldsText）；interaction 不
  // 携带该上下文（来源聊天等其余呈现路径）时保持原文一字不变。
  const fields = questionNoticeFieldsText(interaction);
  const body = harnessQuestionText(first, 0, questions.length, { hasButtons: false });
  return fields ? `${fields}\n\n${body}` : body;
}

/**
 * The plain-text body of a notification that could not be delivered as a card
 * because the channel has no notification-card capability: the caller's text,
 * byte-identical, plus the one uniform degraded action line (§4.7 of the
 * notification-actions plan). Every degraded channel gets the same line from
 * here, so the nine channels without keyboards cannot drift apart.
 *
 * Without actions — or when the buttons degrade to nothing (callback buttons
 * have no text equivalent) — the text is returned untouched, which keeps a
 * no-button notification byte-identical to the pre-actions send.
 */
function textWithActionFallback(text, actions) {
  if (!actions) return text;
  const line = notificationActionFallbackLine(actions.buttons, {
    sessionId: typeof actions.sessionId === 'string' ? actions.sessionId : null,
  });
  return line === null ? text : `${text}\n\n${line}`;
}

export class DeliveryService {
  #adapters = new Map();
  #unavailableSessionSyncChannels;
  #sessionOriginArchive;
  /**
   * 通知配置的「代际缓存」（配置只读视图）。
   *
   * 为什么需要：事件通知的判定是 per-(适配器, 机器人, 事件) 的——「这台机器人
   * 勾了 completed 吗」「它绑定了这个工作区吗」「它的超时阈值是多少」。这些
   * 判定每个 turn/start、每个 turn/end 都会重跑一遍 14 个适配器 × 全部机器人，
   * 而且每次都要从 store 深拷贝一份配置（structuredClone）。配置本身只在人工
   * 操作时改变，所以按「配置代际」缓存即可：适配器暴露 configRevision()（一个
   * 单调自增整数，任何配置写入后变化），签名变了就整批丢弃重算。
   *
   * 只缓存**纯配置判定**（机器人列表、配置快照、阈值）；依赖活会话状态的部分
   * （listTargets 的 sessionSync 视图、机器人本体兜底）一律照旧每次现算，因为
   * 它们会在没有任何配置写入的情况下变化。
   */
  #notificationCache = new Map();
  /** 上一次看到的适配器配置签名；与当前签名不一致时整批作废。 */
  #notificationCacheSignature = null;
  /**
   * 非 IM 会话的「通知聚合话题」档案（session-notice-topic-store）。首次超时/
   * 提问/完成时给会话合成一个飞书托管话题来源，后续所有事件通知都按来源回投
   * 进这个话题。缺省 null 时 `ensureSessionNoticeTopic` 直接降级，行为不变。
   */
  #sessionNoticeTopics;
  /** 同一 sessionId 的话题创建在途 Promise：并发只向渠道要一次根消息。 */
  #noticeTopicInflight = new Map();
  dsBot;
  /**
   * The process-wide notification action provider registry. Public on purpose:
   * the channel controllers read it from `config.deliveryService` to dispatch
   * presses back to the owning plugin, exactly like `dsBot` above.
   */
  actionProviders;

  constructor({
    unavailableSessionSyncChannels = [], dsBot, actionProviders = null,
    sessionOriginArchive = null, sessionNoticeTopicStore = null,
  } = {}) {
    if (!Array.isArray(unavailableSessionSyncChannels)
      || unavailableSessionSyncChannels.some((channel) => (
        typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)
      ))) {
      throw new TypeError('unavailableSessionSyncChannels must contain valid channel ids');
    }
    this.#unavailableSessionSyncChannels = new Set(unavailableSessionSyncChannels);
    this.dsBot = dsBot;
    this.actionProviders = actionProviders;
    // 会话来源档案（bot-session-registry）：聊天切走、活绑定消失后的反查兜底。
    // 缺省 null 只丢「按来源回投提问」这一增强，其余行为完全不变。
    this.#sessionOriginArchive = sessionOriginArchive;
    // 非 IM 会话的通知聚合话题档案；缺省 null 时话题合成直接降级。
    this.#sessionNoticeTopics = sessionNoticeTopicStore;
  }

  /**
   * Attach the durable session-origin archive (bot-session-registry) after
   * construction. The Host installs the registry on the channel activation
   * context, which runs after the delivery service exists; until the archive
   * is attached the service behaves exactly as if none were configured.
   */
  attachSessionOriginArchive(archive) {
    this.#sessionOriginArchive = archive && typeof archive === 'object' ? archive : null;
  }

  /**
   * Attach the durable session-notice-topic archive after construction (same
   * lifecycle as the session-origin archive: the Host creates the store when
   * the notifier mounts and hands it over through this method). Until attached
   * the service behaves exactly as if no topic archive were configured.
   */
  attachSessionNoticeTopicStore(store) {
    this.#sessionNoticeTopics = store && typeof store === 'object' ? store : null;
  }

  async listDsBotSessions() {
    const ids = new Set();
    for (const { adapter } of this.#adapters.values()) {
      if (!this.#supportsSessionSync(adapter)) continue;
      for (const binding of await adapter.listDsBotBindings?.() ?? []) ids.add(binding.dsBotId);
    }
    if (!ids.size) return [];
    const result = await this.dsBot?.status();
    if (result?.state !== 'ready') return [];
    // Only current, bound sessions and public appearance; no private routes,
    // account configuration, conversation contents, or historical parts.
    return result.bots.filter((bot) => ids.has(bot.id)).map(({ sessionId, id, name, color, avatar }) => ({
      sessionId,
      bot: { id, name, ...(color ? { color } : {}), ...(avatar ? { avatar } : {}) },
    }));
  }

  async dsBotStatus(botId) {
    const adapter = await this.#adapterFor(botIdOf(botId));
    const result = this.#supportsSessionSync(adapter)
      ? await this.dsBot?.status() ?? { state: 'unavailable', bots: [] }
      : { state: 'remote', bots: [] };
    return {
      state: result.state,
      bots: result.bots.map(({ id, name, color, avatar }) => ({
        id, name, ...(color ? { color } : {}), ...(avatar ? { avatar } : {}),
      })),
      conversations: await adapter.listDsBotConversations?.(botId) ?? [],
    };
  }

  async bindDsBot(botId, conversationKey, dsBotId) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    if (!this.#supportsSessionSync(adapter) || !adapter.bindDsBot) {
      throw deliveryError('ds-bot-unavailable');
    }
    try {
      return await adapter.bindDsBot(id, conversationKeyOf(conversationKey), botIdOf(dsBotId));
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async unbindDsBot(botId, conversationKey) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    try {
      return await adapter.unbindDsBot(id, conversationKeyOf(conversationKey));
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  registerAdapter(value) {
    const adapter = validateAdapter(value);
    this.#adapters.get(adapter.channel)?.controller.abort(deliveryError('provider-unavailable'));
    const registration = Object.freeze({ adapter, controller: new AbortController() });
    this.#adapters.set(adapter.channel, registration);
    return () => {
      if (this.#adapters.get(adapter.channel) !== registration) return false;
      this.#adapters.delete(adapter.channel);
      registration.controller.abort(deliveryError('provider-unavailable'));
      return true;
    };
  }

  /**
   * 只读诊断：当前已注册的渠道适配器数量。0 = 渠道都还没挂载——宿主事件
   * （startup/crash）的订阅查表遍历的就是这张表，启动极早期「查表为空」与
   * 「渠道还没挂载」是同一件事，调用方据此区分「还没到查的时候」和
   * 「真的没人订阅」。只读计数，不改变任何注册/注销行为。
   */
  registeredChannelCount() {
    return this.#adapters.size;
  }

  async listTargets(botId) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    try {
      const targets = await adapter.listTargets(id);
      if (!Array.isArray(targets)) throw new TypeError('Adapter returned invalid targets');
      const available = this.#supportsSessionSync(adapter);
      return {
        botId: id,
        channel: adapter.channel,
        targets: targets.map((target) => ({
          ...target,
          sessionSync: sessionSyncState(target?.sessionSync, available),
        })),
      };
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async listBots() {
    const bots = [];
    for (const { adapter } of this.#adapters.values()) {
      try {
        const ids = await adapter.listBots();
        if (!Array.isArray(ids)) throw new TypeError('Adapter returned invalid bots');
        for (const botId of ids) bots.push({ botId: botIdOf(botId), channel: adapter.channel });
      } catch (error) {
        throw publicOperationError(error);
      }
    }
    return bots;
  }

  async listSuggestions(botId) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    try {
      // 与事件通知兜底同一个会话来源档案：只聊过话题、或 state 被清空过的机器人，
      // 建议列表也要能看到并选择「机器人本体」（老适配器忽略这个参数）。
      const suggestions = await adapter.listSuggestions(id, {
        sessionOriginArchive: this.#sessionOriginArchive,
      });
      if (!Array.isArray(suggestions)) throw new TypeError('Adapter returned invalid suggestions');
      return {
        botId: id,
        channel: adapter.channel,
        suggestions: suggestions.map((suggestion) => normalizeDeliverySuggestion(
          adapter.channel,
          suggestion,
        )),
      };
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async createTarget(botId, target) {
    const id = botIdOf(botId);
    targetObject(target, { includesTargetId: true });
    const adapter = await this.#adapterFor(id);
    try {
      return await adapter.createTarget(id, target);
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async updateTarget(botId, targetId, replacement) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    targetObject(replacement);
    const adapter = await this.#adapterFor(id);
    try {
      return await adapter.updateTarget(id, targetKey, replacement);
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async deleteTarget(botId, targetId) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    const adapter = await this.#adapterFor(id);
    try {
      await adapter.deleteTarget(id, targetKey);
      return { deleted: true };
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async setSessionSync(botId, targetId, enabled) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    if (typeof enabled !== 'boolean') throw deliveryError('bad-request', 'Invalid enabled state');
    const adapter = await this.#adapterFor(id);
    const hasMethods = SESSION_SYNC_METHODS.every((method) => typeof adapter[method] === 'function');
    if (!hasMethods || (enabled && !this.#supportsSessionSync(adapter))) {
      throw deliveryError('session-sync-unavailable', 'Session sync is unavailable');
    }
    try {
      return await adapter.setSessionSync(id, targetKey, enabled);
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async listSessionSyncTargets(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw deliveryError('bad-request', 'Invalid Session id');
    }
    const targets = [];
    for (const { adapter } of this.#adapters.values()) {
      if (!this.#supportsSessionSync(adapter)) continue;
      try {
        const listed = await adapter.listSessionSyncTargets(sessionId);
        if (!Array.isArray(listed)) throw new TypeError('Adapter returned invalid sync targets');
        for (const target of listed) {
          targets.push({
            channel: adapter.channel,
            botId: botIdOf(target?.botId),
            targetId: targetIdOf(target?.targetId),
          });
        }
      } catch (error) {
        console.warn(
          `[dsh-im] ignored ${adapter.channel} Session sync target lookup failure`
            + ` (${error?.code ?? error?.name ?? 'unknown-error'})`,
        );
      }
    }
    return targets;
  }

  /** Offer a question to one unambiguous bound private chat, like synced approvals. */
  async presentSessionSyncQuestion(sessionId, interaction, options = {}) {
    const { signal } = options;
    const targets = await this.listSessionSyncTargets(sessionId);
    if (signal?.aborted || targets.length === 0) return false;
    const candidates = new Map();
    let unresolvedTarget = false;
    for (const target of targets) {
      try {
        const adapter = await this.#adapterFor(target.botId);
        if (typeof adapter.describeSessionSyncQuestionTarget !== 'function') {
          unresolvedTarget = true;
          continue;
        }
        const info = await adapter.describeSessionSyncQuestionTarget(target.botId, target.targetId, sessionId);
        candidates.set(JSON.stringify([target.channel, target.botId, info.conversationKey]), { adapter, target });
      } catch {
        unresolvedTarget = true;
      }
    }
    if (signal?.aborted) return false;
    if (!unresolvedTarget && candidates.size === 1) {
      const { adapter, target } = candidates.values().next().value;
      try {
        if (await adapter.presentSessionSyncQuestion?.(target.botId, target.targetId, sessionId, interaction, options)) {
          return true;
        }
      } catch (error) {
        if (!signal?.aborted) console.warn('[dsh-im] synced question unavailable:', error?.code ?? error?.name);
      }
    }
    if (!signal?.aborted) {
      const results = await Promise.allSettled(targets.map((target) => this.sendSessionSyncText(
        target.botId, target.targetId, sessionId, t('本会话有问题等待回答，请在桌面端回答。'), { signal },
      )));
      if (results.every((result) => result.status === 'rejected')) {
        console.warn('[dsh-im] synced question notice could not be delivered');
      }
    }
    return false;
  }

  /** Offer one existing bound private chat the same approval the Host is awaiting. */
  async presentSessionSyncApproval(sessionId, interaction, { signal, completion } = {}) {
    const targets = (await this.listSessionSyncTargets(sessionId))
      .filter((target) => COMPETITIVE_APPROVAL_CHANNELS.includes(target.channel));
    if (signal?.aborted || targets.length === 0) return false;
    let outcome = null;
    let notified = false;
    const notify = async (finished = false) => {
      if (!finished && (signal?.aborted || outcome !== null)) return;
      const text = finished
        ? t('未找到可处理端，本次操作未获批准。')
        : t('有操作在等待审批：{tool}，请到 Web 处理。', { tool: interaction.payload.toolName });
      const results = await Promise.allSettled(targets.map((target) => this.sendSessionSyncText(
        target.botId, target.targetId, sessionId, text, finished ? {} : { signal },
      )));
      notified ||= results.some((result) => result.status === 'fulfilled');
    };
    Promise.resolve(completion).then(async (value) => {
      outcome = value;
      if (value === 'unavailable' && notified) await notify(true);
    }).catch((error) => console.warn('[dsh-im] approval status notification failed:', error?.code ?? error?.name));
    const candidates = new Map();
    let unresolvedTarget = false;
    for (const target of targets) {
      try {
        const adapter = await this.#adapterFor(target.botId);
        if (typeof adapter.describeSessionSyncApprovalTarget !== 'function') {
          unresolvedTarget = true;
          continue;
        }
        const info = await adapter.describeSessionSyncApprovalTarget(target.botId, target.targetId, sessionId);
        candidates.set(JSON.stringify([target.channel, target.botId, info.conversationKey]), { adapter, target });
      } catch (error) {
        unresolvedTarget = true;
        console.warn('[dsh-im] approval target unavailable:', error?.code ?? error?.name);
      }
    }
    if (signal?.aborted) return false;
    if (!unresolvedTarget && candidates.size === 1) {
      const { adapter, target } = candidates.values().next().value;
      try {
        if (await adapter.presentSessionSyncApproval(target.botId, target.targetId, sessionId, interaction, {
          signal, completion,
        })) return true;
      } catch (error) {
        if (!signal?.aborted) console.warn('[dsh-im] synced approval unavailable:', error?.code ?? error?.name);
      }
    }
    if (outcome === 'unavailable') await notify(true);
    else await notify();
    return false;
  }

  async sendSessionSyncText(botId, targetId, sessionId, text, { signal, format = 'plain' } = {}) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    if (typeof sessionId !== 'string' || !sessionId
      || typeof text !== 'string' || !text.trim()
      || (format !== 'plain' && format !== 'markdown')) {
      throw deliveryError('bad-request', 'Invalid session sync delivery');
    }
    cancellation(signal);
    const adapter = await this.#adapterFor(id);
    if (!this.#supportsSessionSync(adapter)) {
      throw deliveryError('session-sync-unavailable', 'Session sync is unavailable');
    }
    try {
      await adapter.sendSessionSyncText(id, targetKey, sessionId, text, { signal, format });
      return { sent: true };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw deliveryError('cancelled', 'Request cancelled', { cause: error });
      }
      throw publicOperationError(error);
    }
  }

  async getNotification(botId) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    if (typeof adapter.notificationConfig !== 'function') {
      throw deliveryError('capability-unavailable');
    }
    let config;
    try {
      config = await adapter.notificationConfig(id);
    } catch (error) {
      throw publicOperationError(error);
    }
    let targets = [];
    try {
      targets = await adapter.listTargets(id);
    } catch (error) {
      throw publicOperationError(error);
    }
    return {
      botId: id,
      channel: adapter.channel,
      config: config ?? {
        events: {
          completed: false, failed: false, question: false, startup: false, timeout: false,
        },
        workspaces: [],
        directories: [],
        targets: [],
      },
      targets: targets.map((target) => ({
        targetId: targetIdOf(target?.targetId),
        kind: typeof target?.kind === 'string' ? target.kind : 'unknown',
        ...(typeof target?.name === 'string' && target.name ? { name: target.name } : {}),
      })),
    };
  }

  async setNotification(botId, config) {
    const id = botIdOf(botId);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw deliveryError('bad-request', 'Invalid notification config');
    }
    const adapter = await this.#adapterFor(id);
    if (typeof adapter.setNotificationConfig !== 'function') {
      throw deliveryError('capability-unavailable');
    }
    try {
      return await adapter.setNotificationConfig(id, config);
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  /** 机器人「可选模型列表」：未配置返回空数组语义的 null（全部模型）。 */
  async getModelOptions(botId) {
    const id = botIdOf(botId);
    const adapter = await this.#adapterFor(id);
    if (typeof adapter.modelOptions !== 'function') {
      throw deliveryError('capability-unavailable');
    }
    try {
      return {
        botId: id,
        channel: adapter.channel,
        models: await adapter.modelOptions(id),
      };
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  async setModelOptions(botId, models) {
    const id = botIdOf(botId);
    // 严格校验沿用 model-setting 的规则：元素必须是合法的 provider/model id，
    // 去重后不超过上限；空数组 = 清除配置（全部模型）。
    const normalized = validateModelOptions(models);
    const adapter = await this.#adapterFor(id);
    if (typeof adapter.setModelOptions !== 'function') {
      throw deliveryError('capability-unavailable');
    }
    try {
      return await adapter.setModelOptions(id, normalized);
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  /**
   * 适配器侧的配置代际签名（纯同步、O(适配器数)）：任何一项变化都意味着
   * 「上一轮算出来的通知判定」不再可信。
   *
   * 组成（数值混合，零分配）：
   *   ① 已注册适配器的数量——provider 注册/注销会改变它；
   *   ② 每台适配器的 `configRevision()`——bot-workspace-store 每次成功写入后
   *      自增，覆盖通知配置/投递目标/工作区绑定/ds-bot 绑定的全部写入口；
   *   ③ 每台适配器是否具备 `listNotificationBots`（被替换成能力不同的实现时
   *      签名也要变）。
   * 只要有一台适配器不提供 configRevision（例如测试里的假适配器），整份签名
   * 就返回 null，缓存整体停用——宁可不缓存，也不返回过期判定。
   */
  #configRevisionSignature() {
    // 数值签名而不是字符串：这道签名在每个 session 事件上都会算一次（便宜门
    // 第一行），所以要求零分配。混入顺序稳定（Map 迭代序 = 注册序），代际只增，
    // 任何单点变化都会改变这个混合值；适配器数量也混进去，注册/注销同样生效。
    let signature = this.#adapters.size;
    for (const { adapter } of this.#adapters.values()) {
      const revision = typeof adapter.configRevision === 'function' ? adapter.configRevision() : null;
      if (!Number.isFinite(revision)) return null;
      signature = (signature * 1_000_003 + revision + (typeof adapter.listNotificationBots === 'function' ? 7 : 0))
        % Number.MAX_SAFE_INTEGER;
    }
    return signature;
  }

  /**
   * 读取（并缓存）**纯配置**的通知输入：每台适配器报的机器人列表 + 逐机器人的
   * 配置快照。返回 null 表示「本进程无法缓存」（假适配器/读配置抛错），调用方
   * 走原来的逐次读取路径。
   *
   * 缓存键含签名：签名一变整批丢弃，所以任何配置写入（勾选事件、改绑定、改阈值）
   * 都不会读到上一代的旧值。读配置抛错的适配器按原有语义静默跳过。
   */
  #notificationConfigInputs() {
    const signature = this.#configRevisionSignature();
    if (signature === null) return null;
    this.#syncCacheSignature(signature);
    const inputs = [];
    for (const [channel, { adapter }] of this.#adapters) {
      if (typeof adapter.listNotificationBots !== 'function') continue;
      const cacheKey = `${channel}\u0000bots`;
      let bots = this.#notificationCache.get(cacheKey);
      if (bots === undefined) {
        let botIds;
        try {
          botIds = adapter.listNotificationBots();
        } catch (error) {
          console.warn(`[dsh-im] ignored ${channel} notification bot listing failure`
            + ` (${error?.code ?? error?.name ?? 'unknown-error'})`);
          botIds = [];
        }
        bots = Array.isArray(botIds) ? [...botIds] : [];
        this.#notificationCache.set(cacheKey, bots);
      }
      const configs = new Map();
      for (const botId of bots) {
        const configKey = `${channel}\u0000${botId}\u0000config`;
        if (this.#notificationCache.has(configKey)) {
          configs.set(botId, this.#notificationCache.get(configKey));
          continue;
        }
        let config = null;
        try {
          config = adapter.notificationConfig(botId);
        } catch (error) {
          console.warn(`[dsh-im] ignored ${channel}/${botId} notification config failure`
            + ` (${error?.code ?? error?.name ?? 'unknown-error'})`);
        }
        this.#notificationCache.set(configKey, config);
        configs.set(botId, config);
      }
      inputs.push({ adapter, bots, configs });
    }
    return inputs;
  }

  /**
   * 便宜门（纯同步、代际缓存命中）：进程里是否至少有一台机器人勾选了**回合级**
   * 事件通知（completed / failed / question / timeout）。
   *
   * 为什么只算这四个：startup / shutdown / crash 是宿主生命周期通知，走的是
   * host-lifecycle / startup 那条路，与 session/event 无关；而且 shutdown/crash
   * 缺省读回 true，把它们算进来会让这道门永远开不了。全都没勾时，事件通知的
   * 扇出链（目标解析、来源回投、话题合成、发送前管线）一条都不该跑——
   * workspace-notifier 用它做 session/event 的第一行短路。
   *
   * 无法判定（假适配器/配置读不出来）时保守返回 true，保持原有行为：通知宁可
   * 多算一次，也不能被这个门吞掉。
   */
  hasAnyNotificationEvent() {
    const inputs = this.#notificationConfigInputs();
    if (inputs === null) return true;
    // 结果本身也进同一份代际缓存：这个门每个 session 事件都会问一次，绝不能
    // 每次都把 14 × 机器人的配置再翻一遍（签名变时整批缓存已被清掉）。
    const cached = this.#notificationCache.get('any-event');
    if (cached !== undefined) return cached;
    let answer = false;
    for (const { configs } of inputs) {
      for (const config of configs.values()) {
        if (!config || typeof config !== 'object') continue;
        const events = config.events;
        if (!events || typeof events !== 'object') continue;
        if (SESSION_NOTICE_EVENTS.some((name) => events[name] === true)) { answer = true; break; }
      }
      if (answer) break;
    }
    this.#notificationCache.set('any-event', answer);
    return answer;
  }

  /**
   * 便宜门（纯同步）：进程里是否存在任何 session-sync 目标（含 ds-bot 绑定派生
   * 的目标）。session-sync 的语义是「镜像 Web/桌面会话」，所以它**不能**用机器人
   * 会话门；这个「有没有目标」的门才是它能用的 O(适配器数) 前置判断。
   *
   * 适配器不提供判定（假适配器）时返回 null，调用方保持原有行为不做过滤。
   */
  hasAnySessionSyncTarget() {
    // 结果进同一份代际缓存（与通知配置同一个签名）：这个门每个 session 事件都
    // 会被问一次，不能每次都把每台适配器的配置数组重建一遍。
    const signature = this.#configRevisionSignature();
    if (signature !== null) {
      this.#syncCacheSignature(signature);
      const cached = this.#notificationCache.get('any-sync');
      if (cached !== undefined) return cached;
    }
    let answer = false;
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.hasSessionSyncTargets !== 'function') return null;
      if (adapter.hasSessionSyncTargets() === true) answer = true;
    }
    if (signature !== null) this.#notificationCache.set('any-sync', answer);
    return answer;
  }

  /** 缓存签名同步：签名变了就把整份缓存清掉（三个便宜门与目标判定共用）。 */
  #syncCacheSignature(signature) {
    if (this.#notificationCacheSignature === signature) return;
    this.#notificationCache.clear();
    this.#notificationCacheSignature = signature;
  }

  /**
   * 便宜门（纯同步）：进程里是否存在任何 ds-bot 绑定。没有绑定就不可能有
   * DS Bot 提问卡待同步，turn/end 的整轮适配器扫描可以直接跳过。
   *
   * 适配器不提供判定时返回 null（调用方保持原有行为）。
   */
  hasAnyDsBotBinding() {
    const signature = this.#configRevisionSignature();
    if (signature !== null) {
      this.#syncCacheSignature(signature);
      const cached = this.#notificationCache.get('any-ds-bot');
      if (cached !== undefined) return cached;
    }
    let answer = false;
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.hasDsBotBindings !== 'function') return null;
      if (adapter.hasDsBotBindings() === true) answer = true;
    }
    if (signature !== null) this.#notificationCache.set('any-ds-bot', answer);
    return answer;
  }

  /**
   * Every delivery target whose bot selected `event` for a workspace binding
   * that contains `workspace`. Adapters that cannot answer stay silent.
   *
   * 「这台机器人勾了这个事件吗 / 绑定包含这个工作区吗」走代际缓存（纯配置），
   * 而 listTargets 与机器人本体兜底仍然每次现算（它们依赖活会话状态）。
   */
  async listWorkspaceNotificationTargets(workspace, event) {
    if (typeof workspace !== 'string' || !workspace) return [];
    const matches = [];
    const inputs = this.#notificationConfigInputs();
    if (inputs !== null) {
      for (const { adapter, bots, configs } of inputs) {
        for (const botId of bots) {
          const config = configs.get(botId);
          if (!config || config.events?.[event] !== true) continue;
          if (!workspaceMatchesBinding(workspace, config)) continue;
          let targets;
          try {
            targets = await adapter.listTargets(botId);
          } catch (error) {
            console.warn(`[dsh-im] ignored ${adapter.channel}/${botId} delivery target lookup failure`
              + ` (${error?.code ?? error?.name ?? 'unknown-error'})`);
            continue;
          }
          await this.#appendNotificationMatches(matches, adapter, botId, config, targets);
        }
      }
      return matches;
    }
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.listNotificationBots !== 'function') continue;
      let botIds;
      try {
        botIds = await adapter.listNotificationBots();
      } catch {
        continue;
      }
      for (const botId of botIds) {
        let config;
        let targets;
        try {
          config = await adapter.notificationConfig(botId);
          if (!config || config.events?.[event] !== true) continue;
          if (!workspaceMatchesBinding(workspace, config)) continue;
          targets = await adapter.listTargets(botId);
        } catch {
          continue;
        }
        await this.#appendNotificationMatches(matches, adapter, botId, config, targets);
      }
    }
    return matches;
  }

  /**
   * 把一台机器人的投递目标折成通知接收目标（显式勾选优先，否则机器人本体兜底）。
   * 抽出来只为一件事：缓存路径与未缓存路径共用同一份判定，两种模式不可能漂移。
   */
  async #appendNotificationMatches(matches, adapter, botId, config, targets) {
    const selected = Array.isArray(config.targets) && config.targets.length > 0
      ? targets.filter((target) => config.targets.includes(target?.targetId))
      : targets;
    const { list: resolved, implicit } = selected.length > 0
      ? { list: selected, implicit: false }
      : { list: await this.#fallbackNotificationTargets(adapter, botId), implicit: true };
    for (const target of resolved) {
      if (typeof target?.targetId !== 'string' || typeof target?.kind !== 'string') continue;
      matches.push({
        channel: adapter.channel,
        botId,
        targetId: target.targetId,
        target: { targetId: target.targetId, kind: target.kind, route: target.route },
        ...(implicit ? { implicit: true } : {}),
      });
    }
  }

  /**
   * Effective session-timeout thresholds in whole minutes for one workspace:
   * the ascending, deduplicated union of every `timeoutNotice` threshold that
   * the bots selecting the `timeout` event for a binding containing
   * `workspace` configured for that audience. `isSub` picks the subagent list
   * (`true`) or the primary-session one (`false`); a config without the field
   * falls back to the shared default, `0` entries and non-integers are
   * ignored (0 means "do not notify"), and an old number-shaped value reads as
   * a one-entry list. An empty array means no bot listens for timeouts here
   * (or the audience is disabled) — the caller must not arm a timer. Adapters
   * that cannot answer stay silent, mirroring
   * `listWorkspaceNotificationTargets`.
   */
  async timeoutNoticeThresholdsFor(workspace, isSub = false) {
    if (typeof workspace !== 'string' || !workspace) return [];
    const field = isSub ? 'sub' : 'main';
    const inputs = this.#notificationConfigInputs();
    // 阈值完全由配置决定（工作区绑定 + 勾选 timeout + timeoutNotice 列表），
    // 所以结果可以连同代际签名一起缓存：turn/start 每次都问一次的地方不再重复
    // 扫 14 个适配器。签名变了缓存自动作废（见 #configRevisionSignature）。
    if (inputs !== null) {
      const cacheKey = `thresholds\u0000${field}\u0000${workspace}`;
      const cached = this.#notificationCache.get(cacheKey);
      if (cached !== undefined) return [...cached];
      const collected = new Set();
      for (const { configs } of inputs) {
        for (const config of configs.values()) {
          if (!config || config.events?.timeout !== true) continue;
          if (!workspaceMatchesBinding(workspace, config)) continue;
          for (const minutes of timeoutThresholdList(config.timeoutNotice?.[field])) {
            collected.add(minutes);
          }
        }
      }
      const result = [...collected].sort((left, right) => left - right);
      this.#notificationCache.set(cacheKey, Object.freeze(result));
      return [...result];
    }
    const thresholds = new Set();
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.listNotificationBots !== 'function') continue;
      let botIds;
      try {
        botIds = await adapter.listNotificationBots();
      } catch {
        continue;
      }
      for (const botId of botIds) {
        let config;
        try {
          config = await adapter.notificationConfig(botId);
        } catch {
          continue;
        }
        if (!config || config.events?.timeout !== true) continue;
        if (!workspaceMatchesBinding(workspace, config)) continue;
        for (const minutes of timeoutThresholdList(config.timeoutNotice?.[field])) {
          thresholds.add(minutes);
        }
      }
    }
    return [...thresholds].sort((left, right) => left - right);
  }

  /**
   * Every delivery target whose bot selected the given host-level event
   * (`startup` by default; `shutdown` and `crash` share the same listing). A
   * host notice belongs to the DSH host lifecycle, not to any workspace, so
   * bindings play no role: no workspace match filters the result and an
   * unbound bot still receives it. Without explicit recipients a bot answers
   * with all of its delivery targets, and the same bot+target pair seen
   * through two channels is delivered once.
   */
  async listStartupNotificationTargets(event = 'startup') {
    const matches = [];
    const seen = new Set();
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.listNotificationBots !== 'function') continue;
      let botIds;
      try {
        botIds = await adapter.listNotificationBots();
      } catch {
        continue;
      }
      for (const botId of botIds) {
        let selection;
        try {
          selection = await this.#notificationSelection(adapter, botId, event);
        } catch {
          continue;
        }
        if (!selection) continue;
        const { list: resolved, implicit } = selection;
        for (const target of resolved) {
          if (typeof target?.targetId !== 'string' || typeof target?.kind !== 'string') continue;
          const key = `${botId}\u0000${target.targetId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          matches.push({
            channel: adapter.channel,
            botId,
            targetId: target.targetId,
            target: { targetId: target.targetId, kind: target.kind, route: target.route },
            ...(implicit ? { implicit: true } : {}),
          });
        }
      }
    }
    return matches;
  }

  /**
   * 只读诊断：哪些机器人勾选了宿主事件 `event`，却一个接收目标都解析不出来。
   * 给 notifier 在「目标为空」时补上下文用——只回答「谁勾了但发不出去」，
   * 不改写任何配置、不发消息，查不到的适配器/机器人直接跳过（fail-open）。
   * 每条带 `reason`：`no-delivery-target` = 这台机器人一个投递目标都没有；
   * `no-bot-self-target` = 有投递目标但没勾选（按全部目标取）、或选的 id 已失效，
   * 而机器人本体兜底三级也全空；`targets-unresolved` = 勾选的目标 id 全部失效
   * （兜底同样为空）。工作区绑定过滤不在本方法的职责里——它只对宿主级事件
   * （startup/shutdown/crash）有诊断意义。
   */
  async listNotificationSubscribers(event = 'startup') {
    const unresolved = [];
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.listNotificationBots !== 'function') continue;
      let botIds;
      try {
        botIds = await adapter.listNotificationBots();
      } catch {
        continue;
      }
      for (const botId of botIds) {
        let selection;
        try {
          selection = await this.#notificationSelection(adapter, botId, event);
        } catch {
          continue;
        }
        if (!selection) continue;
        // 与扇出同一口径：形状不完整的目标在发送时会被丢掉，这里也算「发不出去」。
        const deliverable = selection.list.filter((target) => (
          typeof target?.targetId === 'string' && typeof target?.kind === 'string'
        ));
        if (deliverable.length > 0) continue;
        const { targets, selected, explicit } = selection;
        unresolved.push({
          channel: adapter.channel,
          botId,
          reason: explicit
            ? 'targets-unresolved'
            : targets.length > 0 ? 'no-bot-self-target' : 'no-delivery-target',
          targetCount: targets.length,
          selectedCount: selected.length,
        });
      }
    }
    return unresolved;
  }

  /**
   * 一台机器人对某个通知事件的接收目标解析（`listStartupNotificationTargets`
   * 与 `listNotificationSubscribers` 共用同一口径，避免「诊断说发得出去、扇出
   * 却发不出去」）。没勾选该事件返回 null；勾了就把「显式目标优先，否则机器人
   * 本体兜底」的结果一并带回。抛错由调用方按原有的 fail-open 语义吞掉。
   */
  async #notificationSelection(adapter, botId, event) {
    const config = await adapter.notificationConfig(botId);
    if (!config || config.events?.[event] !== true) return null;
    const targets = await adapter.listTargets(botId);
    // 是否勾了显式接收目标（勾了但 id 已失效也算「选了」）：诊断按它区分
    // 「选的目标没了」和「压根没选，靠机器人本体兜底」。
    const explicit = Array.isArray(config.targets) && config.targets.length > 0;
    const selected = explicit
      ? targets.filter((target) => config.targets.includes(target?.targetId))
      : targets;
    const { list, implicit } = selected.length > 0
      ? { list: selected, implicit: false }
      : { list: await this.#fallbackNotificationTargets(adapter, botId), implicit: true };
    return { targets, explicit, selected, list, implicit };
  }

  /**
   * Send one workspace notice as a proactive message. `text` is always the flat
   * notification (every channel receives it verbatim), while the optional
   * structured `notice` rides along in the adapter options so a channel that
   * can render severity styling (Feishu) uses it; a valid `noticeId` travels
   * inside the notice so the same channel can turn an oversized body into its
   * interactive pagination card. The optional `actions` list lets a
   * card-capable channel carry buttons; both travel in the same send.
   * An invalid shape is ignored rather than failing the delivery.
   */
  async sendWorkspaceNotice(botId, target, text, {
    signal, format = 'plain', notice = null, actions, originTopic = null,
  } = {}) {
    const id = botIdOf(botId);
    if (typeof text !== 'string' || !text.trim()) throw deliveryError('bad-request', 'Invalid notice text');
    cancellation(signal);
    const registration = await this.#checkedRegistrationFor(id);
    const { adapter } = registration;
    if (typeof adapter.sendText !== 'function') throw deliveryError('capability-unavailable');
    const normalized = normalizeDeliveryTarget(adapter.channel, {
      targetId: targetIdOf(target?.targetId),
      kind: target?.kind,
      route: structuredClone(target?.route),
    });
    this.#assertRegistered(registration);
    const styledNotice = sanitizeNotice(notice);
    // 分页需要 noticeId（拼进飞书翻页动作值）：形状合法才透传，绝不打断
    // 原本一定成功的纯文本/样式卡投递；无合法 noticeId 时样式卡仍是单页卡。
    if (styledNotice && typeof notice?.noticeId === 'string'
      && notice.noticeId && !notice.noticeId.includes(':')) {
      styledNotice.noticeId = notice.noticeId;
    }
    // Actions are validated before anything is sent, so a caller never learns
    // about a rejected button after its notice already went out as plain text.
    const normalizedActions = this.#normalizeActions(actions);

    try {
      if (normalizedActions) {
        // notice 与 actions 同一张卡：飞书据此渲染「样式卡 + 按钮」。
        const card = await this.#sendProactiveCardVia(registration.adapter, id, normalized, text, {
          signal, format, actions: normalizedActions, notice: styledNotice,
          ...(originTopic ? { originTopic } : {}),
        });
        if (card) return { sent: true };
      }
      // No card on this channel (or the card declined): the text keeps the
      // caller's bytes and gains the shared degraded action line. A card send
      // failure that throws is not retried here — the channel already retired
      // its nonce and the existing error path stays exactly as it was.
      const body = textWithActionFallback(text, normalizedActions);
      const result = await adapter.sendText(id, normalized, body, {
        signal,
        ...(format === 'markdown' ? { format } : {}),
        // 结构化通知（noticeId/title/header/body/severity/banner）只随
        // markdown 下发，支持的渠道（飞书）据此渲染样式卡与超限分页卡；
        // 形状不对时按无 notice 处理。
        ...(styledNotice ? { notice: styledNotice } : {}),
        // IM 来源通知：话题维度透传到渠道层，由飞书按 reply_in_thread 回投话题。
        ...(originTopic ? { originTopic } : {}),
      });
      if (result === false || result?.sent === false) throw deliveryError('delivery-failed');
      return { sent: true };
    } catch (error) {
      throw publicOperationError(error);
    }
  }

  /**
   * Offer a pending Host question to the notification targets of one workspace.
   * Targets already mirrored by session sync are skipped. With one target the
   * channel's interactive question card is used; with several, every target gets
   * a card and the first answer settles the rest through `completion`.
   */
  async presentWorkspaceQuestion(sessionId, workspace, interaction, options = {}) {
    const { signal, completion } = options;
    if (signal?.aborted) return false;
    const matches = await this.listWorkspaceNotificationTargets(workspace, 'question');
    if (signal?.aborted || matches.length === 0) return false;
    let synced = [];
    try {
      synced = await this.listSessionSyncTargets(sessionId);
    } catch {
      synced = [];
    }
    const available = matches.filter((match) => !synced.some((target) => (
      target.botId === match.botId && target.targetId === match.targetId
    )));
    if (available.length === 0) return false;
    const presented = await Promise.allSettled(available.map(async (match) => {
      const adapter = await this.#adapterFor(match.botId);
      if (typeof adapter.presentNotificationQuestion !== 'function') return false;
      return adapter.presentNotificationQuestion(match.botId, match.targetId, interaction, {
        ...options,
        key: `notify:${match.botId}:${match.targetId}`,
      });
    }));
    if (presented.some((result) => result.status === 'fulfilled' && result.value === true)) {
      return true;
    }
    if (signal?.aborted) return false;
    const text = questionNoticeText(interaction);
    const results = await Promise.allSettled(available.map((match) => this.sendWorkspaceNotice(
      match.botId, match.target, text, { signal },
    )));
    return results.some((result) => result.status === 'fulfilled');
  }

  /**
   * Offer a pending Host question in the chat that created the Session (the
   * origin conversation of a bot-created Session), so the question travels back
   * to where the conversation started instead of only reaching workspace event
   * notification targets. The reverse lookup prefers the live chat binding and
   * falls back to the archived origin; either way the interactive card is keyed
   * by interactionId, so answering never requires the chat to still be bound.
   * Pure enhancement: any failure answers `false` and the caller's next
   * delivery step (workspace notification targets, then withdraw) runs as
   * before.
   */
  async presentConversationQuestion(sessionId, interaction, options = {}) {
    const { signal } = options;
    if (typeof sessionId !== 'string' || !sessionId || signal?.aborted) return false;
    // 1) 活绑定反查：会话仍挂在某个聊天上时描述就是权威答案。
    let described = null;
    try {
      described = await this.describeConversation(sessionId);
    } catch {
      described = null;
    }
    // 1.5) 同步目标已覆盖即让位：这条会话的活绑定聊天就是一个已开启会话同步
    //      的私聊时，同步步骤刚刚在同一聊天尝试过呈现（无论成败）。来源回投
    //      只会把同一张卡对这个聊天再发一遍（同步卡与来源卡的 key 不同，桥
    //      内的每 key 单 pending 去重拦不住它），所以这里直接 false，把去重
    //      收敛在投递编排层——同一聊天始终只有一次呈现机会。
    if (described) {
      let synced = [];
      try {
        synced = await this.listSessionSyncTargets(sessionId);
      } catch {
        synced = [];
      }
      if (signal?.aborted) return false;
      if (synced.some((target) => target.botId === described.botId)) return false;
    }
    // 2) 档案反查：聊天已切走（活绑定消失）时回退到绑定/采纳成功时记下的
    //    来源档案。档案只是「曾经绑定在这里」的记忆，可能已过期——渠道层会
    //    以当前的呈现成败为准。
    let archived = null;
    if (!described && typeof this.#sessionOriginArchive?.originOf === 'function') {
      try {
        archived = this.#sessionOriginArchive.originOf(sessionId);
      } catch {
        archived = null;
      }
    }
    const botId = described?.botId ?? archived?.botId ?? null;
    const conversationKey = described?.conversationKey ?? archived?.conversationKey ?? null;
    if (!botId || !conversationKey) return false;
    let adapter;
    try {
      adapter = await this.#adapterFor(botId);
    } catch {
      return false;
    }
    if (typeof adapter.presentConversationQuestion !== 'function') return false;
    try {
      return await adapter.presentConversationQuestion(botId, {
        channel: described?.channel ?? archived?.channel ?? adapter.channel,
        botId,
        conversationKey,
        ...(described ? {
          chatType: described.chatType ?? null,
          chatId: described.chatId ?? null,
          threadId: described.threadId ?? null,
        } : {}),
      }, interaction, options) === true;
    } catch (error) {
      if (!signal?.aborted) {
        console.warn('[dsh-im] conversation question delivery unavailable:', error?.code ?? error?.name);
      }
      return false;
    }
  }

  /**
   * Resolve the IM conversation that created `sessionId` into a notification
   * fan-out target. Prefers the live chat binding (describeConversation) and
   * falls back to the archived origin of a bot-created Session. Returns a match
   * shaped like listWorkspaceNotificationTargets plus an `originTopic`
   * descriptor (Feishu managed/thread keys) that the channel uses to thread the
   * notice back into the topic instead of dropping it in the chat main feed.
   * Read-only and best-effort: any failure answers null, and the caller keeps
   * the historical workspace-target fan-out untouched.
   */
  async resolveSessionOriginTarget(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    let described = null;
    try {
      described = await this.describeConversation(sessionId);
    } catch {
      described = null;
    }
    let archived = null;
    if (!described && typeof this.#sessionOriginArchive?.originOf === 'function') {
      try {
        archived = this.#sessionOriginArchive.originOf(sessionId);
      } catch {
        archived = null;
      }
    }
    const botId = described?.botId ?? archived?.botId ?? null;
    const conversationKey = described?.conversationKey ?? archived?.conversationKey ?? null;
    if (!botId || typeof conversationKey !== 'string' || !conversationKey) return null;
    let adapter;
    try {
      adapter = await this.#adapterFor(botId);
    } catch {
      return null;
    }
    if (typeof adapter.originTarget !== 'function') return null;
    let target;
    try {
      target = adapter.originTarget(conversationKey);
    } catch {
      return null;
    }
    if (!target || typeof target.kind !== 'string' || !target.route) return null;
    const topic = target.topic ?? null;
    return {
      channel: adapter.channel,
      botId,
      targetId: ORIGIN_NOTICE_TARGET_ID,
      target: {
        targetId: ORIGIN_NOTICE_TARGET_ID,
        kind: target.kind,
        route: structuredClone(target.route),
      },
      // 话题维度交给渠道层还原 reply_in_thread 锚点；非话题键为 null（聊天级）。
      originTopic: topic ? {
        conversationKey: typeof target.conversationKey === 'string' && target.conversationKey
          ? target.conversationKey : conversationKey,
        ...(typeof topic.rootMessageId === 'string' && topic.rootMessageId
          ? { rootMessageId: topic.rootMessageId } : {}),
        ...(typeof topic.threadId === 'string' && topic.threadId
          ? { threadId: topic.threadId } : {}),
      } : null,
      // 供编排层按「同一聊天」去重：避免通知在主 feed 与话题里重复出现。
      route: structuredClone(target.route),
    };
  }

  /**
   * 给「非 IM 创建的会话」合成一个通知聚合话题：把该会话后续的事件通知都当成
   * 来源话题回投（与 IM 会话的 originTopic 回投复用同一条链路）。
   *
   * - 已有 IM 来源（resolveSessionOriginTarget 命中）→ 不建新话题，保持原来源；
   * - 档案里已有本会话的话题 → 复用（顺手重记一次来源档案，防存档淘汰）；
   * - 同一 sessionId 并发只向渠道要一次根消息（inflight Map）；
   * - 否则向工作区通知目标（飞书群）发一条根消息，拿它的 message_id 合成
   *   managed-topic 键，记进来源档案 + 本存档，返回可直接塞进 targets 的
   *   origin match；
   * - 非飞书/无群目标/发送失败/无 message_id/无存档 → 返回 null，调用方维持
   *   既有工作区扇出，零回归。
   *
   * @returns {Promise<object|null>} 形如 resolveSessionOriginTarget 的 match
   *   （含 originTopic / target / route），或 null 表示未建/无需建话题。
   */
  async ensureSessionNoticeTopic(sessionId, workspace, rootNotice, {
    event = 'completed', targets = null,
  } = {}) {
    if (typeof sessionId !== 'string' || !sessionId
      || typeof workspace !== 'string' || !workspace
      || !this.#sessionNoticeTopics
      || typeof rootNotice !== 'string' || !rootNotice.trim()) return null;
    // 1) IM 会话（或此前已合成过）已有来源：直接沿用，不另建话题。
    let origin = null;
    try {
      origin = await this.resolveSessionOriginTarget(sessionId);
    } catch {
      origin = null;
    }
    if (origin) return null;
    // 2) 本会话已有聚合话题档案：复用。重记一次来源档案，避免档案被 LRU
    //    淘汰后 resolveSessionOriginTarget 找不到来源。
    const archived = this.#sessionNoticeTopics.get(sessionId);
    if (archived?.originTopic) {
      this.rememberConversationSession(
        archived.botId, archived.channel ?? 'feishu',
        archived.originTopic.conversationKey, sessionId,
      );
      return this.#noticeMatchFromArchive(archived);
    }
    // 3) 并发去重：同一会话的多条同时到达的通知共享同一次话题创建。
    if (this.#noticeTopicInflight.has(sessionId)) return this.#noticeTopicInflight.get(sessionId);
    const pending = this.#createSessionNoticeTopic(sessionId, workspace, rootNotice, { event, targets })
      .catch(() => null)
      .finally(() => this.#noticeTopicInflight.delete(sessionId));
    this.#noticeTopicInflight.set(sessionId, pending);
    return pending;
  }

  /** 把档案记录还原成 resolveSessionOriginTarget 同形的 origin match。 */
  #noticeMatchFromArchive(archived) {
    const topic = archived.originTopic;
    const route = structuredClone(archived.route ?? archived.target?.route ?? {});
    const target = archived.target && typeof archived.target === 'object'
      && !Array.isArray(archived.target)
      ? structuredClone(archived.target)
      : { targetId: ORIGIN_NOTICE_TARGET_ID, kind: 'group', route: structuredClone(route) };
    return {
      channel: archived.channel ?? 'feishu',
      botId: archived.botId,
      targetId: ORIGIN_NOTICE_TARGET_ID,
      target: { ...target, targetId: ORIGIN_NOTICE_TARGET_ID },
      originTopic: structuredClone(topic),
      route,
    };
  }

  /**
   * 真正创建话题：发一条根消息到飞书群通知目标，用它的 message_id 作为托管
   * 话题根，写来源档案与本存档。任何一步失败都 fail-open 返回 null。
   */
  async #createSessionNoticeTopic(sessionId, workspace, rootNotice, { event, targets }) {
    const candidates = Array.isArray(targets)
      ? targets
      : await this.listWorkspaceNotificationTargets(workspace, event);
    // 只有飞书群目标支持 receipt 回执（拿根消息 id）；其他渠道/单聊明确降级。
    const match = candidates.find((candidate) => (
      candidate?.channel === 'feishu'
      && candidate.target?.kind === 'group'
      && typeof candidate.target?.route?.chatId === 'string'
      && candidate.target.route.chatId
    ));
    if (!match) return null;
    const adapter = await this.#adapterFor(match.botId);
    if (adapter.channel !== 'feishu' || typeof adapter.sendText !== 'function') return null;
    const result = await adapter.sendText(match.botId, match.target, rootNotice, { receipt: true });
    const messageId = result?.receipt?.messageId;
    if (typeof messageId !== 'string' || !messageId) return null;
    const chatId = match.target.route.chatId;
    // 托管话题键：`group:<chatId>:managed:<根消息id>`；飞书对根消息的
    // reply_in_thread 回复即落进这个话题。
    const conversationKey = managedTopicKey(`group:${chatId}`, messageId);
    const originTopic = { conversationKey, rootMessageId: messageId };
    this.rememberConversationSession(match.botId, 'feishu', conversationKey, sessionId);
    const noticeMatch = {
      channel: 'feishu',
      botId: match.botId,
      targetId: ORIGIN_NOTICE_TARGET_ID,
      target: { targetId: ORIGIN_NOTICE_TARGET_ID, kind: 'group', route: { chatId } },
      originTopic,
      route: { chatId },
    };
    this.#sessionNoticeTopics.set(sessionId, { ...noticeMatch, createdAt: Date.now() });
    return noticeMatch;
  }

  /**
   * Archive one channel conversation's current Session binding (recorded by the
   * channel adapter at bind/adopt time), so the origin chat of a bot-created
   * Session stays findable after the chat moved on. Best effort: the archive
   * never blocks the binding itself.
   */
  rememberConversationSession(botId, channel, conversationKey, sessionId) {
    const archive = this.#sessionOriginArchive;
    if (typeof archive?.record !== 'function') return false;
    if (typeof botId !== 'string' || !botId
      || typeof channel !== 'string' || !channel
      || typeof conversationKey !== 'string' || !conversationKey
      || typeof sessionId !== 'string' || !sessionId) return false;
    try {
      return archive.record(sessionId, channel, { botId, conversationKey }) !== false;
    } catch {
      return false;
    }
  }

  #assertRegistered(registration) {
    if (this.#adapters.get(registration.adapter.channel) !== registration) {
      throw deliveryError('capability-unavailable');
    }
  }

  /**
   * Describe the conversation a session belongs to, or null when no channel
   * owns it. Pure lookup: no network, no session creation, no throwing.
   * @param {string} sessionId harness session id
   */
  async describeConversation(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.describeConversationBySession !== 'function') continue;
      try {
        const described = await adapter.describeConversationBySession(sessionId);
        if (described) return described;
      } catch {
        // A channel that cannot answer must not hide the others.
        continue;
      }
    }
    return null;
  }

  /**
   * The same lookup, answered from memory only: no await, no network. A session
   * whose channel has not loaded its state yet answers null — which is exactly the
   * truth a synchronous prompt assembly can act on.
   * @param {string} sessionId harness session id
   */
  describeConversationSync(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    for (const { adapter } of this.#adapters.values()) {
      if (typeof adapter.describeConversationBySessionSync !== 'function') continue;
      try {
        const described = adapter.describeConversationBySessionSync(sessionId);
        if (described) return described;
      } catch {
        continue;
      }
    }
    return null;
  }

  async describeBot(botId) {
    const id = botIdOf(botId);
    const registration = await this.#checkedRegistrationFor(id);
    const { adapter } = registration;
    if (typeof adapter.describeAccount !== 'function') throw deliveryError('capability-unavailable');
    this.#assertRegistered(registration);
    try {
      const account = await adapter.describeAccount(id);
      this.#assertRegistered(registration);
      return account;
    } catch (error) { throw publicOperationError(error); }
  }

  async consumeInbound(botId, options = {}) {
    const id = botIdOf(botId);
    cancellation(options.signal);
    if (!/^[a-f0-9]{64}$/.test(options.expectedFingerprint ?? '') || typeof options.onEvent !== 'function')
      throw deliveryError('bad-request');
    const registration = await this.#checkedRegistrationFor(id);
    if (typeof registration.adapter.consumeInbound !== 'function' || typeof options.onEvent !== 'function')
      throw deliveryError('capability-unavailable');
    this.#assertRegistered(registration);
    const dispose = await registration.adapter.consumeInbound(id, {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, registration.controller.signal]) : registration.controller.signal,
      onEvent: async (evidence, context) => {
        this.#assertRegistered(registration);
        const result = await options.onEvent(evidence, context);
        this.#assertRegistered(registration);
        return result;
      },
    });
    try { this.#assertRegistered(registration); } catch (error) { dispose(); throw error; }
    return dispose;
  }

  async historyChecked(botId, route, query, options = {}) {
    const id = botIdOf(botId);
    cancellation(options.signal);
    if (!/^[a-f0-9]{64}$/.test(options.expectedFingerprint ?? '')) throw deliveryError('bad-request');
    const registration = await this.#checkedRegistrationFor(id);
    if (typeof registration.adapter.historyChecked !== 'function') throw deliveryError('capability-unavailable');
    this.#assertRegistered(registration);
    const signal = options.signal ? AbortSignal.any([options.signal, registration.controller.signal]) : registration.controller.signal;
    try {
      const result = await registration.adapter.historyChecked(id, structuredClone(route), structuredClone(query), { ...options, signal });
      this.#assertRegistered(registration);
      cancellation(options.signal);
      return result;
    } catch (error) {
      this.#assertRegistered(registration);
      if (signal.aborted || error?.name === 'AbortError') throw deliveryError('cancelled');
      throw publicOperationError(error, 'history-unavailable');
    }
  }

  async replyChecked(botId, route, text, options = {}) {
    const id = botIdOf(botId);
    cancellation(options.signal);
    if (!/^[a-f0-9]{64}$/.test(options.expectedFingerprint ?? '')
      || typeof text !== 'string' || !text.trim() || text.length > 4000)
      throw deliveryError('bad-request');
    const registration = await this.#checkedRegistrationFor(id);
    if (typeof registration.adapter.replyChecked !== 'function') throw deliveryError('capability-unavailable');
    this.#assertRegistered(registration);
    try { return await registration.adapter.replyChecked(id, structuredClone(route), text, {
      ...options, signal: options.signal ? AbortSignal.any([options.signal, registration.controller.signal]) : registration.controller.signal,
    }); }
    catch (error) { throw publicOperationError(error); }
  }

  async sendChecked(botId, targetId, text, { expectedFingerprint, expectedTargetDigest, signal, format = 'plain', receipt = false, actions } = {}) {
    const id = botIdOf(botId);
    const key = targetIdOf(targetId);
    if (typeof text !== 'string' || !text.trim() || !['plain', 'markdown'].includes(format) || typeof receipt !== 'boolean'
      || !/^[a-f0-9]{64}$/.test(expectedFingerprint ?? '') || !/^[a-f0-9]{64}$/.test(expectedTargetDigest ?? '')) {
      throw deliveryError('bad-request');
    }
    cancellation(signal);
    const registration = await this.#checkedRegistrationFor(id);
    const { adapter } = registration;
    if (typeof adapter.describeAccount !== 'function') throw deliveryError('capability-unavailable');
    this.#assertRegistered(registration);
    const normalizedActions = this.#normalizeActions(actions);
    try {
      const candidates = await adapter.listTargets(id);
      const saved = candidates.find((target) => target?.targetId === key);
      if (!saved) throw deliveryError('unknown-target');
      const target = normalizeDeliveryTarget(adapter.channel, {
        targetId: saved.targetId, kind: saved.kind, route: structuredClone(saved.route),
      });
      const digest = createHash('sha256').update(JSON.stringify({ kind: target.kind,
        route: Object.fromEntries(Object.entries(target.route).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) })).digest('hex');
      if (digest !== expectedTargetDigest) throw deliveryError('target-changed');
      const account = await adapter.describeAccount(id);
      if (account?.version !== 1 || !account.capabilities?.includes('proactive-text-checked')) {
        throw deliveryError('capability-unavailable');
      }
      if (account.account?.fingerprint !== expectedFingerprint) throw deliveryError('account-changed');
      if (receipt && (!account.capabilities?.includes('proactive-receipt-checked') || target.kind !== 'group'))
        throw deliveryError('capability-unavailable');
      const beforeSend = () => {
        cancellation(signal);
        this.#assertRegistered(registration);
      };
      beforeSend();
      if (normalizedActions) {
        const card = await this.#sendProactiveCardVia(adapter, id, target, text, {
          signal, format, actions: normalizedActions,
        });
        if (card) {
          if (!receipt) return { sent: true };
          // The receipt's messageId is the card message's id (§5.1); without
          // one the send is acknowledged but its result stays unknown.
          if (!card.receipt) throw deliveryError('send-result-unknown');
          return { sent: true, receipt: card.receipt };
        }
        // No card capability on this channel: fall through to the plain-text
        // path below, which appends the shared degraded action line.
      }
      const body = textWithActionFallback(text, normalizedActions);
      const result = await adapter.sendText(id, target, body, { signal, expectedFingerprint, beforeSend,
        ...(receipt ? { receipt: true } : {}),
        ...(format === 'markdown' ? { format } : {}) });
      if (!receipt) return { sent: true };
      if (result?.sent !== true || result.receipt?.version !== 1
        || typeof result.receipt.messageId !== 'string' || !result.receipt.messageId || result.receipt.messageId.length > 512
        || result.receipt.conversationId !== target.route.chatId)
        throw deliveryError('send-result-unknown');
      return { sent: true, receipt: { version: 1, messageId: result.receipt.messageId, conversationId: result.receipt.conversationId } };
    } catch (error) { throw publicOperationError(error); }
  }

  async send(botId, targetIdOrDraft, text, { signal, format = 'plain', actions } = {}) {
    const id = botIdOf(botId);
    const targetKey = typeof targetIdOrDraft === 'string'
      ? targetIdOf(targetIdOrDraft)
      : null;
    const draft = targetKey === null ? draftTargetObject(targetIdOrDraft) : null;
    if (typeof text !== 'string' || !text.trim()) {
      throw deliveryError('bad-request', 'Message text is required');
    }
    if (format !== 'plain' && format !== 'markdown') {
      throw deliveryError('bad-request', 'Message format must be plain or markdown');
    }
    cancellation(signal);
    const adapter = await this.#adapterFor(id);
    const normalizedActions = this.#normalizeActions(actions);
    try {
      let target;
      if (draft) {
        target = { targetId: DRAFT_TARGET_ID, ...draft };
      } else {
        const targets = await adapter.listTargets(id);
        if (!Array.isArray(targets)) throw new TypeError('Adapter returned invalid targets');
        target = targets.find((candidate) => candidate?.targetId === targetKey);
        if (!target) throw deliveryError('unknown-target', 'Unknown target');
      }
      cancellation(signal);
      if (normalizedActions) {
        const card = await this.#sendProactiveCardVia(adapter, id, target, text, {
          signal, format, actions: normalizedActions,
        });
        if (card) return { sent: true };
      }
      await adapter.sendText(id, target, textWithActionFallback(text, normalizedActions), {
        signal,
        ...(format === 'markdown' ? { format } : {}),
      });
      return { sent: true };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw deliveryError('cancelled', 'Request cancelled', { cause: error });
      }
      throw publicOperationError(error);
    }
  }

  /** Validate an `actions` option; undefined/null means "no buttons". */
  #normalizeActions(actions) {
    if (actions === undefined || actions === null) return null;
    return normalizeNotificationActions(actions, {
      hasProvider: (owner) => this.actionProviders?.has(owner) === true,
    });
  }

  /**
   * Send one notification as a native card through the adapter's optional
   * `sendProactiveCard`. Returns null — never throws — when the channel
   * cannot carry a card, so the caller falls back to the exact plain-text
   * path it used before actions existed.
   */
  async #sendProactiveCardVia(adapter, botId, target, text, {
    signal, format, actions, notice = null, originTopic = null,
  }) {
    if (typeof adapter.sendProactiveCard !== 'function') return null;
    const result = await adapter.sendProactiveCard(botId, target, {
      text,
      actions,
      notificationId: actions.notificationId,
      sessionId: actions.sessionId ?? null,
      conversationKey: null,
      // 结构化通知与按钮同卡：渠道有样式能力时渲染 severity 样式卡 + 按钮，
      // 没有样式能力时仍按按钮卡渲染（notice 被忽略）。
      ...(notice ? { notice } : {}),
    }, {
      signal,
      ...(format === 'markdown' ? { format } : {}),
      ...(notice ? { notice } : {}),
      ...(originTopic ? { originTopic } : {}),
    });
    if (!result || result.sent !== true) return null;
    const messageId = typeof result.messageId === 'string' || typeof result.messageId === 'number'
      ? String(result.messageId) : null;
    const conversationId = typeof target?.route === 'object' && target.route !== null
      ? Object.values(target.route).find((value) => typeof value === 'string' && value) ?? null
      : null;
    return {
      sent: true,
      ...(messageId && conversationId ? {
        receipt: { version: 1, messageId, conversationId },
      } : {}),
    };
  }

  async #checkedRegistrationFor(botId) {
    for (const registration of this.#adapters.values()) {
      let ownsBot;
      try { ownsBot = await registration.adapter.ownsBot(botId); }
      catch (error) { throw publicOperationError(error); }
      if (ownsBot) {
        this.#assertRegistered(registration);
        return registration;
      }
    }
    throw deliveryError('unknown-bot', 'Unknown bot');
  }

  /**
   * Implicit recipients for one bot whose 接收目标 selection resolved to none:
   * the adapter's 机器人本体 target (the bot's own first private chat). Without
   * this, `targets: []` (or a set of stale target ids) meant "all delivery
   * targets", which for a bot that never created one is the empty set — every
   * event notification was then dropped with nothing but a debug line.
   * The service owns the process-wide session-origin archive, so it is handed
   * to the adapter here: the adapter's second fallback level looks up a private
   * chat this bot once served even after its state `sessions` map went empty.
   * Failures degrade to "no recipient" instead of failing the fan-out.
   */
  async #fallbackNotificationTargets(adapter, botId) {
    if (typeof adapter.notificationFallbackTargets !== 'function') return [];
    try {
      const fallback = await adapter.notificationFallbackTargets(botId, {
        sessionOriginArchive: this.#sessionOriginArchive,
      });
      return Array.isArray(fallback) ? fallback : [];
    } catch (error) {
      console.warn('[dsh-im] [事件通知] [机器人本体兜底] target derivation failed:',
        `channel=${adapter.channel}`, `bot=${botId}`,
        `error=${error?.code ?? error?.name ?? error?.message ?? String(error)}`);
      return [];
    }
  }

  async #adapterFor(botId) {
    for (const { adapter } of this.#adapters.values()) {
      let ownsBot;
      try {
        ownsBot = await adapter.ownsBot(botId);
      } catch (error) {
        throw publicOperationError(error);
      }
      if (ownsBot) return adapter;
    }
    throw deliveryError('unknown-bot', 'Unknown bot');
  }

  #supportsSessionSync(adapter) {
    return !this.#unavailableSessionSyncChannels.has(adapter.channel)
      && SESSION_SYNC_METHODS.every((method) => typeof adapter[method] === 'function');
  }
}

export function createDeliveryService(options) {
  return new DeliveryService(options);
}
