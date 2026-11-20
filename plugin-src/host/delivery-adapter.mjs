import { createHash } from 'node:crypto';
import {
  BOT_SELF_ORIGIN,
  archivedPrivateDeliverySuggestion,
  archivedPrivateDeliverySuggestions,
  botSelfDeliverySuggestion,
  deliverySuggestionRouteKey,
  deliverySuggestionsWithBotSelf,
  deliverySuggestionFromConversationKey,
  ownerDeliverySuggestion,
  privateConversationKeyMatchesTarget,
  privateDeliverySuggestionFromConversationKey,
  resolvePrivateConversationKey,
} from './delivery-suggestions.mjs';
import { parseConversationKey } from '../../src/channels/shared/conversation/describe.mjs';
import { withSessionBindingLock } from '../../src/channels/shared/session-binding-lock.mjs';
import { topicDimensionOfKey } from '../../src/channels/feishu/message-utils.mjs';
import { dsBotError } from './ds-bot-client.mjs';

const CHANNELS = new Set([
  'weixin',
  'feishu',
  'dingtalk',
  'wecom',
  'wecom-app',
  'qq',
  'slack',
  'telegram',
  'discord',
  'whatsapp',
  'imessage',
  'email',
  'matrix',
]);

/**
 * Synthetic id of the fallback notification recipient: the bot's own first
 * private chat（设置页里的「机器人本体」）. It is deliberately NOT a stored
 * delivery target — it is derived from the bot's persisted conversation state
 * at notification time, so a 事件通知 configuration that never got an explicit
 * 接收目标 still has one real recipient instead of silently delivering
 * nowhere.
 */
export const BOT_SELF_NOTIFICATION_TARGET_ID = '__bot_self__';

export function supportsDeliveryChannel(channel) {
  return CHANNELS.has(channel);
}

function invalidTarget(message) {
  const error = new Error(message);
  error.code = 'invalid-target';
  return error;
}

function sessionSyncUnavailable(message = 'Session sync is unavailable for this target') {
  const error = new Error(message);
  error.code = 'session-sync-unavailable';
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, allowed, label) {
  if (!isRecord(value)) throw invalidTarget(`${label} must be an object`);
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw invalidTarget(`${label} contains an unknown field`);
}

function requiredString(value, label) {
  if (typeof value !== 'string' || !value || value.trim() !== value) {
    throw invalidTarget(`${label} must be a non-empty string without surrounding whitespace`);
  }
  return value;
}

function targetName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw invalidTarget('target.name must contain 1 to 80 characters');
  }
  return value.trim();
}

function routeWithStrings(route, fields) {
  exactKeys(route, fields, 'route');
  const normalized = {};
  for (const field of fields) normalized[field] = requiredString(route[field], `route.${field}`);
  return normalized;
}

function oneOf(value, choices) {
  if (!choices.includes(value)) throw invalidTarget('target kind is not supported by this channel');
  return value;
}

function normalizeRoute(channel, kind, route) {
  switch (channel) {
    case 'weixin':
      oneOf(kind, ['user']);
      return routeWithStrings(route, ['toUserId']);
    case 'feishu':
      oneOf(kind, ['user', 'group']);
      return routeWithStrings(route, kind === 'user' ? ['openId'] : ['chatId']);
    case 'dingtalk':
      oneOf(kind, ['user', 'group']);
      return routeWithStrings(route, kind === 'user' ? ['userId'] : ['openConversationId']);
    case 'wecom':
      oneOf(kind, ['user', 'group']);
      return routeWithStrings(route, ['chatId']);
    case 'wecom-app':
      oneOf(kind, ['user']);
      return routeWithStrings(route, ['chatId']);
    case 'qq':
      oneOf(kind, ['user', 'group']);
      return routeWithStrings(route, kind === 'user' ? ['userOpenId'] : ['groupOpenId']);
    case 'slack': {
      oneOf(kind, ['conversation', 'thread']);
      const normalized = routeWithStrings(
        route,
        kind === 'conversation' ? ['channelId'] : ['channelId', 'threadTs'],
      );
      return normalized;
    }
    case 'telegram': {
      oneOf(kind, ['chat', 'topic']);
      exactKeys(route, kind === 'chat' ? ['chatId'] : ['chatId', 'messageThreadId'], 'route');
      const chatId = requiredString(route.chatId, 'route.chatId');
      if (!/^-?\d+$/.test(chatId)) throw invalidTarget('route.chatId must be a decimal string');
      if (kind === 'chat') return { chatId };
      if (!Number.isSafeInteger(route.messageThreadId) || route.messageThreadId <= 0) {
        throw invalidTarget('route.messageThreadId must be a positive integer');
      }
      return { chatId, messageThreadId: route.messageThreadId };
    }
    case 'discord':
      oneOf(kind, ['channel']);
      return routeWithStrings(route, ['channelId']);
    case 'whatsapp': {
      oneOf(kind, ['user', 'group']);
      const normalized = routeWithStrings(route, ['jid']);
      const valid = kind === 'user'
        ? /^\d{5,32}@(s\.whatsapp\.net|lid)$/.test(normalized.jid)
        : /^\d{5,32}(?:-\d{1,32})?@g\.us$/.test(normalized.jid);
      if (!valid) {
        throw invalidTarget(`route.jid must be a ${kind} WhatsApp JID`);
      }
      return normalized;
    }
    case 'imessage':
      oneOf(kind, ['user']);
      return routeWithStrings(route, ['chatGuid']);
    case 'email': {
      oneOf(kind, ['user']);
      const normalized = routeWithStrings(route, ['address']);
      // Mail addresses are normalized to lower case everywhere so a target
      // created from a mixed-case address still matches.
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(normalized.address)) {
        throw invalidTarget('route.address must be a valid email address');
      }
      return { address: normalized.address.toLowerCase() };
    }
    case 'matrix': {
      oneOf(kind, ['room', 'thread', 'dm']);
      const normalized = routeWithStrings(
        route,
        kind === 'room' ? ['roomId'] : kind === 'thread' ? ['roomId', 'threadId'] : ['userId'],
      );
      if (kind === 'dm' && !/^@[^:\s]+:[^\s:]+(?::\d{1,5})?$/u.test(normalized.userId)) {
        throw invalidTarget('route.userId must be a Matrix user id');
      }
      if (kind !== 'dm' && !/^[!][^:$\s]+:[^\s:$]+(?::\d{1,5})?$/.test(normalized.roomId)) {
        throw invalidTarget('route.roomId must be a Matrix room id');
      }
      if (kind === 'thread' && !/^\$[^\s]+/.test(normalized.threadId)) {
        throw invalidTarget('route.threadId must be a Matrix event id');
      }
      return normalized;
    }
    default:
      throw new TypeError(`Unsupported delivery channel: ${channel}`);
  }
}

/** Strictly validate and copy one channel delivery target. */
export function normalizeDeliveryTarget(channel, value, { targetIdRequired = true } = {}) {
  if (!supportsDeliveryChannel(channel)) throw new TypeError(`Unsupported delivery channel: ${channel}`);
  exactKeys(
    value,
    targetIdRequired ? ['targetId', 'name', 'kind', 'route'] : ['name', 'kind', 'route'],
    'target',
  );
  const normalized = {};
  if (targetIdRequired) normalized.targetId = requiredString(value.targetId, 'target.targetId');
  if (value.name !== undefined) normalized.name = targetName(value.name);
  normalized.kind = requiredString(value.kind, 'target.kind');
  normalized.route = normalizeRoute(channel, normalized.kind, value.route);
  return normalized;
}

/**
 * Strictly validate and copy one 投递设置 suggestion row: a route plus optional
 * display metadata. A suggestion is never saved as-is — the settings page fills
 * a targetId and posts a normal target — so it carries no targetId, and its
 * `origin` only tells the client which row means "the bot's own first private
 * chat" (`BOT_SELF_ORIGIN`) so the label can be composed in the user's language.
 */
export function normalizeDeliverySuggestion(channel, value) {
  if (!isRecord(value)) throw invalidTarget('suggestion must be an object');
  const extra = Object.keys(value).find((key) => !['name', 'kind', 'route', 'origin'].includes(key));
  if (extra !== undefined) throw invalidTarget('suggestion contains an unknown field');
  const normalized = normalizeDeliveryTarget(
    channel,
    {
      ...(value.name === undefined ? {} : { name: value.name }),
      kind: value.kind,
      route: value.route,
    },
    { targetIdRequired: false },
  );
  if (value.origin === undefined) return normalized;
  if (value.origin !== BOT_SELF_ORIGIN) throw invalidTarget('suggestion.origin is not supported');
  return { ...normalized, origin: value.origin };
}

function targetWithoutSessionSync(target) {
  return {
    targetId: target.targetId,
    ...(target.name === undefined ? {} : { name: target.name }),
    kind: target.kind,
    route: target.route,
  };
}

function sessionSyncConfigs(workspaces, botId) {
  if (typeof workspaces.listSessionSyncTargets !== 'function') return [];
  const targets = workspaces.listSessionSyncTargets();
  return botId === undefined ? targets : targets.filter((target) => target.botId === botId);
}

/** Bindings own their private-chat sync while active. Ordinary delivery
 * settings remain saved and resume after unbinding, without duplicate mirrors. */
export function configuredSessionSyncTargets(workspaces, botId) {
  const bindings = (workspaces.listDsBotBindings?.(botId) ?? []).map((binding) => ({
    ...binding,
    targetId: `__dsbot_${createHash('sha256').update(binding.conversationKey).digest('hex').slice(0, 32)}`,
  }));
  return [
    ...bindings,
    ...sessionSyncConfigs(workspaces, botId).filter((target) => !bindings.some((binding) => (
      binding.botId === target.botId && binding.conversationKey === target.conversationKey
    ))),
  ];
}

export function sessionSyncTarget(channel, workspaces, configured) {
  if (!configured) return null;
  if (!configured.dsBotId) return workspaces.deliveryTargetFor(configured.botId, configured.targetId);
  const target = privateDeliverySuggestionFromConversationKey(channel, configured.conversationKey);
  return target ? { ...target, targetId: configured.targetId } : null;
}

/** Describe the conversation of one channel's state that owns `sessionId`. */
function describeFromState(state, sessionId, channel) {
  const sessions = stateSessions(state);
  if (!sessions) return null;
  const conversationKey = Object.keys(sessions).find((key) => sessions[key] === sessionId);
  if (!conversationKey) return null;
  const snapshot = typeof state.snapshot === 'function' ? state.snapshot() : null;
  const authors = snapshot?.authors && typeof snapshot.authors === 'object'
    && !Array.isArray(snapshot.authors) ? snapshot.authors : null;
  const parsed = parseConversationKey(conversationKey, { channel });
  const author = authors?.[conversationKey] ?? null;
  return {
    conversationKey,
    chatType: parsed?.chatType ?? null,
    chatId: parsed?.chatId ?? null,
    threadId: parsed?.threadId ?? null,
    chatTitle: null,
    senderId: author?.senderId ?? parsed?.senderId ?? null,
    senderName: author?.senderName ?? null,
    senderUsername: author?.senderUsername ?? null,
    senderIsBot: author ? author.isBot === true : null,
  };
}

function botIdsOfChannel(workspaces) {
  try {
    return workspaces.listBotIds();
  } catch {
    return [];
  }
}

/** The bot and the conversation binding that own `sessionId`, awaiting each state. */
async function findBySession(workspaces, stateOf, sessionId, channel) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  for (const botId of botIdsOfChannel(workspaces)) {
    let state;
    try {
      state = await stateOf(botId);
    } catch {
      continue;
    }
    let binding = null;
    try {
      binding = describeFromState(state, sessionId, channel);
    } catch {
      continue;
    }
    if (binding !== null) return { botId, binding };
  }
  return null;
}

/**
 * The same lookup over states that are already in memory. Never awaits: prompt
 * assembly is synchronous, and a lookup that cannot answer right now has to say
 * `null` instead of starting work the caller will never see.
 */
function findBySessionSync(workspaces, stateOf, sessionId, channel) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  for (const botId of botIdsOfChannel(workspaces)) {
    let state;
    try {
      state = stateOf(botId);
    } catch {
      continue;
    }
    if (!state) continue;
    let binding = null;
    try {
      binding = describeFromState(state, sessionId, channel);
    } catch {
      continue;
    }
    if (binding !== null) return { botId, binding };
  }
  return null;
}

function stateSessions(state) {
  if (!state || typeof state.snapshot !== 'function') return null;
  const sessions = state.snapshot()?.sessions;
  return sessions && typeof sessions === 'object' && !Array.isArray(sessions) ? sessions : null;
}

function sessionSyncView(channel, target, sessions, configured) {
  if (configured) {
    const valid = privateConversationKeyMatchesTarget(
      channel,
      configured.conversationKey,
      target,
    );
    if (!valid || !sessions) return { enabled: true, state: 'unavailable' };
    return {
      enabled: true,
      state: typeof sessions[configured.conversationKey] === 'string'
        && Boolean(sessions[configured.conversationKey])
        ? 'active'
        : 'waiting',
    };
  }
  const conversationKey = sessions
    ? resolvePrivateConversationKey(channel, sessions, target)
    : null;
  return { enabled: false, state: conversationKey ? 'off' : 'unavailable' };
}

/**
 * Derive a proactive-delivery target from one conversation key, for presenting
 * a question back in the conversation that created a Session. Plain private/
 * group keys map through the shared suggestion table.
 *
 * Feishu thread / managed-topic keys keep their topic dimension instead of
 * degrading to the chat scope: `topicDimensionOfKey` recovers the scope for the
 * send route and the embedded anchor (`:managed:` carries the root message id;
 * `:thread:` names the thread the channel resolves to a replyable message), so
 * the question and later returns land inside the topic with `reply_in_thread`.
 * The returned `conversationKey` stays the full origin key and doubles as the
 * bridge pending key: the message pipeline derives that same key for messages
 * inside the topic, so plain-text answers route back to the pending, and the
 * bridge's one-pending-per-key guard keeps one question card per conversation
 * across routes and sessions.
 *
 * Keys of other channels that still carry a topic-shaped suffix keep the
 * historical behaviour: the dimension is stripped and the chat scope is used —
 * the topic root may be gone, but the chat itself stays reachable.
 */
function originConversationTarget(channel, conversationKey) {
  const direct = deliverySuggestionFromConversationKey(channel, conversationKey);
  if (direct) return { targetId: '__origin__', conversationKey, ...direct };
  if (typeof conversationKey !== 'string' || !conversationKey) return null;
  // 飞书话题键：保留完整维度作为回投目标（`topic` 供渠道还原锚点与
  // reply_in_thread），不再退化到聊天 scope。
  const topic = channel === 'feishu' ? topicDimensionOfKey(conversationKey) : null;
  const scope = topic?.scope ?? (() => {
    // 与飞书 message-utils 的 conversationScopeOfKey 同语义：去掉最后一段
    // `:thread:` / `:managed:` 话题维度，只保留聊天 scope。
    const markers = [conversationKey.lastIndexOf(':thread:'), conversationKey.lastIndexOf(':managed:')]
      .filter((index) => index > 0);
    return markers.length ? conversationKey.slice(0, Math.min(...markers)) : null;
  })();
  if (!scope) return null;
  const scoped = deliverySuggestionFromConversationKey(channel, scope);
  if (!scoped) return null;
  return {
    targetId: '__origin__',
    conversationKey: topic ? conversationKey : scope,
    ...scoped,
    ...(topic ? { topic } : {}),
  };
}

/** Bind one channel's existing workspace store and unwrapped controller to DeliveryService. */
export function createDeliveryAdapter({
  channel,
  workspaces,
  coreController,
  stateFor,
  stateForSync = null,
  dsBot,
  /**
   * 这台机器人所属渠道的 bot 配置读取器（只读，可为 null）。事件通知的第三级
   * 兜底要拿创建人标识（飞书 ownerOpenIds 等）来拼私聊收件人；读不到或抛错
   * 只降级成「没有这一级」，不影响前两级。
   */
  botConfigFor = null,
}) {
  if (!supportsDeliveryChannel(channel)) throw new TypeError(`Unsupported delivery channel: ${channel}`);
  if (!workspaces || typeof workspaces !== 'object') {
    throw new TypeError('delivery adapter requires a workspace store');
  }
  if (!coreController || typeof coreController !== 'object') {
    throw new TypeError('delivery adapter requires a proactive text controller');
  }
  if (typeof stateFor !== 'function') {
    throw new TypeError('delivery adapter requires a bot state getter');
  }
  const syncTarget = async (botId, targetId, sessionId, { allowParts = true } = {}) => {
    const configured = configuredSessionSyncTargets(workspaces, botId).find((entry) => entry.targetId === targetId);
    const target = sessionSyncTarget(channel, workspaces, configured);
    if (!configured || !target || !privateConversationKeyMatchesTarget(channel, configured.conversationKey, target)) {
      throw sessionSyncUnavailable('Session sync target is no longer enabled');
    }
    const sessions = stateSessions(await stateFor(botId));
    const bot = configured.dsBotId ? await dsBot?.resolve(configured.dsBotId) : null;
    const matches = configured.dsBotId
      ? bot && (bot.sessionId === sessionId || (allowParts && bot.parts?.includes(sessionId)))
      : sessions?.[configured.conversationKey] === sessionId;
    if (!matches) {
      throw sessionSyncUnavailable('Session sync target is no longer bound to this Session');
    }
    return { target, conversationKey: configured.conversationKey, dsBotId: configured.dsBotId };
  };
  const describeSyncTarget = async (botId, targetId, sessionId) => {
    const { conversationKey } = await syncTarget(botId, targetId, sessionId);
    return { conversationKey };
  };
  const presentSyncInteraction = async (method, botId, targetId, sessionId, interaction, options = {}) => {
    // Text from an old part may finish delivery, but a new question answer must
    // still belong to the Bot's current session.
    const routeOptions = { allowParts: method !== 'presentSessionSyncQuestion' };
    const original = await syncTarget(botId, targetId, sessionId, routeOptions);
    if (typeof coreController[method] !== 'function') return false;
    const validate = async () => {
      const current = await syncTarget(botId, targetId, sessionId, routeOptions);
      if (current.conversationKey !== original.conversationKey || current.dsBotId !== original.dsBotId
        || options.signal?.aborted) throw sessionSyncUnavailable('The interaction route changed or ended');
    };
    const guarded = {
      ...interaction,
      respond: async (result, responseOptions) => {
        try { await validate(); }
        catch (error) {
          await interaction.withdraw?.();
          throw Object.assign(new Error('Interaction route is no longer available', { cause: error }), {
            code: 'interaction-not-pending',
          });
        }
        return interaction.respond(result, responseOptions);
      },
    };
    return coreController[method](botId, original.target, guarded, {
      ...options, key: original.conversationKey, validate,
    });
  };
  // 「机器人本体」兜底的三级实现（见 notificationFallbackTargets）：每一级都
  // 只读、失败只 warn 并交回 null 让下一级接着试，绝不把异常抛给通知扇出。
  const fallbackWarn = (level, error) => {
    console.warn('[dsh-im] [事件通知] [机器人本体兜底]',
      `level=${level}`,
      `channel=${channel}`,
      `error=${error?.code ?? error?.name ?? error?.message ?? String(error)}`);
  };
  /** 一级：渠道 state 里第一个已绑定的私聊会话（历史口径，不变）。 */
  const stateBotSelfSuggestion = async (botId) => {
    try {
      return botSelfDeliverySuggestion(channel, stateSessions(await stateFor(botId)));
    } catch (error) {
      fallbackWarn('conversation-state', error);
      return null;
    }
  };
  /** 二级：会话来源档案（bot-session-registry）里这台机器人录过的第一条私聊键。 */
  const archivedBotSelfSuggestion = (botId, archive) => {
    try {
      if (!archive || typeof archive.originsForBot !== 'function') return null;
      return archivedPrivateDeliverySuggestion(channel, archive.originsForBot(botId));
    } catch (error) {
      fallbackWarn('session-origin-archive', error);
      return null;
    }
  };
  /** 三级：bot 配置里的创建人标识；拼出来的路由还要过一遍渠道校验才算数。 */
  const ownerBotSelfSuggestion = async (botId) => {
    try {
      if (typeof botConfigFor !== 'function') return null;
      const suggestion = ownerDeliverySuggestion(channel, await botConfigFor(botId));
      if (!suggestion) return null;
      const normalized = normalizeDeliveryTarget(channel, {
        targetId: BOT_SELF_NOTIFICATION_TARGET_ID,
        kind: suggestion.kind,
        route: suggestion.route,
      });
      return { kind: normalized.kind, route: normalized.route };
    } catch (error) {
      fallbackWarn('bot-owner', error);
      return null;
    }
  };
  return Object.freeze({
    channel,
    consumeInbound: (botId, options) => {
      if (typeof coreController.consumeInbound !== 'function')
        throw Object.assign(new Error('capability-unavailable'), { code: 'capability-unavailable' });
      return coreController.consumeInbound(botId, options);
    },
    historyChecked: (botId, route, query, options) => {
      if (typeof coreController.historyChecked !== 'function')
        throw Object.assign(new Error('capability-unavailable'), { code: 'capability-unavailable' });
      return coreController.historyChecked(botId, route, query, options);
    },
    replyChecked: (botId, route, text, options) => {
      if (typeof coreController.replyChecked !== 'function')
        throw Object.assign(new Error('capability-unavailable'), { code: 'capability-unavailable' });
      return coreController.replyChecked(botId, route, text, options);
    },
    describeAccount: (botId) => {
      if (typeof coreController.describeDeliveryAccount !== 'function') {
        const error = new Error('Verified account capability unavailable');
        error.code = 'capability-unavailable';
        throw error;
      }
      return coreController.describeDeliveryAccount(botId);
    },
    ownsBot: (botId) => workspaces.has(botId),
    listBots: () => workspaces.listBotIds(),
    listDsBotBindings: () => workspaces.listDsBotBindings().filter(({ conversationKey }) => (
      privateDeliverySuggestionFromConversationKey(channel, conversationKey)
    )),
    /**
     * Reverse lookup for a session: which conversation of this channel owns it.
     * Reads only what the channel already keeps (its state file), never the
     * network, and never throws — an unknown session is simply `null`.
     */
    async describeConversationBySession(sessionId) {
      const found = await findBySession(workspaces, stateFor, sessionId, channel);
      if (found === null) return null;
      const { botId, binding } = found;
      let botName = null;
      try {
        if (typeof coreController.describeDeliveryAccount === 'function') {
          botName = (await coreController.describeDeliveryAccount(botId))?.name ?? null;
        }
      } catch {
        botName = null;
      }
      return { channel, botId, botName, ...binding };
    },

    /**
     * The same lookup without a single `await`: prompt assembly is synchronous and
     * cannot wait for a promise. Reads only state that is already loaded in this
     * process, so a session of a bot that was never touched answers `null` — the
     * caller decides what an unknown session means. `botName` is left out on
     * purpose: naming a bot needs the network, and a never-awaited lookup must not
     * start one.
     */
    describeConversationBySessionSync(sessionId) {
      if (typeof stateForSync !== 'function') return null;
      const found = findBySessionSync(workspaces, stateForSync, sessionId, channel);
      if (found === null) return null;
      return { channel, botId: found.botId, botName: null, ...found.binding };
    },
    async listTargets(botId) {
      const targets = workspaces.listDeliveryTargets(botId);
      const configured = new Map(
        sessionSyncConfigs(workspaces, botId).map((target) => [target.targetId, target]),
      );
      let sessions = null;
      try {
        sessions = stateSessions(await stateFor(botId));
      } catch {
        // Target CRUD remains usable when its persisted conversation state cannot be read.
      }
      return targets.map((target) => ({
        ...target,
        sessionSync: sessionSyncView(channel, target, sessions, configured.get(target.targetId)),
      }));
    },
    /**
     * Implicit notification recipients for a bot that resolved to none of its
     * stored delivery targets: its own first private chat (机器人本体). Three
     * levels, first hit wins, all read-only (no network, no writes):
     *   1. the channel's persisted conversation state — its first bound private
     *      chat (historical 口径, unchanged);
     *   2. the durable session-origin archive (bot-session-registry) — a private
     *      conversation key this bot once served, still known after the state's
     *      `sessions` map was cleared or moved on;
     *   3. the creator/owner identity in the bot's own config (飞书
     *      ownerOpenIds / 微信 ownerUserId / QQ ownerUserOpenid / 钉钉
     *      approvedSenders / Telegram allowedUsers) — only for channels where
     *      that identity is itself a deliverable private route.
     * A level that throws is warned about and skipped (the next level still
     * runs), and with all three empty the answer is `[]`: a notification is
     * never invented into a stranger's chat, and the caller — not this method —
     * decides how to report "no recipient".
     */
    async notificationFallbackTargets(botId, { sessionOriginArchive = null } = {}) {
      let suggestion = await stateBotSelfSuggestion(botId);
      if (!suggestion) suggestion = archivedBotSelfSuggestion(botId, sessionOriginArchive);
      if (!suggestion) suggestion = await ownerBotSelfSuggestion(botId);
      if (!suggestion) return [];
      return [{
        targetId: BOT_SELF_NOTIFICATION_TARGET_ID,
        kind: suggestion.kind,
        route: structuredClone(suggestion.route),
      }];
    },
    async listDsBotConversations(botId) {
      const sessions = stateSessions(await stateFor(botId)) ?? {};
      const keys = new Set([...Object.keys(sessions), ...workspaces.dsBotConversationKeys(botId)]);
      return [...keys].flatMap((conversationKey) => {
        const route = privateDeliverySuggestionFromConversationKey(channel, conversationKey);
        if (!route) return [];
        const binding = workspaces.dsBotBindingFor(botId, conversationKey);
        const address = String(Object.values(route.route)[0]);
        return [{ conversationKey, address, ...(binding ? { dsBotId: binding.dsBotId } : {}) }];
      });
    },
    async bindDsBot(botId, conversationKey, dsBotId) {
      if (!dsBot) throw dsBotError();
      if (!privateDeliverySuggestionFromConversationKey(channel, conversationKey)) {
        throw dsBotError('ds-bot-private-required');
      }
      const state = await stateFor(botId);
      return withSessionBindingLock(state, conversationKey, async () => {
        if (workspaces.listDsBotBindings(botId).some((binding) => (
          binding.conversationKey === conversationKey || binding.dsBotId === dsBotId
        ))) throw dsBotError('ds-bot-binding-conflict');
        if (!state.sessionFor(conversationKey) && !workspaces.dsBotConversationKeys(botId).includes(conversationKey)) {
          throw dsBotError('ds-bot-private-required');
        }
        const bot = await dsBot.resolve(dsBotId);
        const previousSession = state.sessionFor(conversationKey);
        await state.setSession(conversationKey, bot.sessionId);
        try {
          return await workspaces.setDsBotBinding(botId, conversationKey, dsBotId);
        } catch (error) {
          if (previousSession) await state.setSession(conversationKey, previousSession);
          else await state.clearSession(conversationKey);
          throw error;
        }
      });
    },
    async unbindDsBot(botId, conversationKey) {
      const state = await stateFor(botId);
      return withSessionBindingLock(state, conversationKey, async () => {
        if (!workspaces.dsBotBindingFor(botId, conversationKey)) return false;
        await state.clearSession(conversationKey);
        await workspaces.setDsBotBinding(botId, conversationKey, null);
        return true;
      });
    },
    /**
     * 投递设置「从建议选择」的列表。私聊来源与事件通知兜底同一套：渠道 state
     * 的 `sessions` 私聊键、会话来源档案里这台机器人的私聊键（topic managed 键
     * 不能直投，跳过）、bot 配置里的创建人标识。
     *  - state 里已有私聊：第一行仍是那个「机器人本体」，档案里的其它私聊路由
     *    按普通建议追加在后面（同一路由不重复出现）；
     *  - state 里一条私聊都没有（例如只聊过话题、或 state 被清空过）：本体改由
     *    档案第一条私聊、再退到创建人标识补出来，放在最前面 —— 页面至少能看见
     *    并一键选择「机器人本体」，而不是 0 条；
     *  - 三处都推不出可直投路由：返回 []，不伪造建议。
     */
    async listSuggestions(botId, { sessionOriginArchive = null } = {}) {
      const state = await stateFor(botId);
      if (!state || typeof state.snapshot !== 'function') {
        throw new TypeError('delivery suggestion state cannot be inspected');
      }
      // 第一行固定是「机器人本体」：这台机器人第一个私聊会话（见
      // botSelfDeliverySuggestion），已有私聊时才出现。
      const suggestions = deliverySuggestionsWithBotSelf(channel, state.snapshot()?.sessions);
      const seen = new Set(suggestions.map(deliverySuggestionRouteKey));
      let archived = [];
      try {
        archived = archivedPrivateDeliverySuggestions(
          channel,
          typeof sessionOriginArchive?.originsForBot === 'function'
            ? sessionOriginArchive.originsForBot(botId)
            : [],
        );
      } catch (error) {
        // 档案读不出来只丢「档案来源的建议」，页面照常用 state 的结果。
        console.warn('[dsh-im] [投递建议] [会话来源档案]',
          `channel=${channel}`,
          `error=${error?.code ?? error?.name ?? error?.message ?? String(error)}`);
      }
      if (!suggestions.some((suggestion) => suggestion.origin === BOT_SELF_ORIGIN)) {
        // 本体候选：档案里的第一条私聊 → bot 配置里的创建人（不再猜别的来源）。
        const botSelf = archived[0] ?? await ownerBotSelfSuggestion(botId);
        if (botSelf) {
          // 同一路由已在 state 建议里出现过时，把那一行提升成「机器人本体」，
          // 而不是让同一条私聊出现两次。
          const key = deliverySuggestionRouteKey(botSelf);
          const existing = suggestions.findIndex((suggestion) => (
            deliverySuggestionRouteKey(suggestion) === key
          ));
          if (existing >= 0) suggestions.splice(existing, 1);
          suggestions.unshift({ ...botSelf, origin: BOT_SELF_ORIGIN });
          seen.add(key);
        }
      }
      for (const suggestion of archived) {
        const key = deliverySuggestionRouteKey(suggestion);
        if (seen.has(key)) continue;
        seen.add(key);
        suggestions.push(suggestion);
      }
      return suggestions.map((suggestion) => normalizeDeliverySuggestion(channel, suggestion));
    },
    notificationConfig: (botId) => workspaces.notificationFor(botId),
    listNotificationBots: () => workspaces.listNotificationBots(),
    setNotificationConfig: (botId, config) => workspaces.setNotification(botId, config),
    /**
     * 配置代际（单调自增整数）：bot-workspace-store 每次成功写入后自增。事件通知
     * 的判定按它缓存（见 delivery-service 的 #notificationConfigInputs）——配置
     * 一改签名就变，缓存整批作废，不可能读到上一代的旧值。store 不提供代际时
     * 返回 null，delivery-service 据此整份停用缓存。
     */
    configRevision: () => (typeof workspaces.revision === 'function' ? workspaces.revision() : null),
    /**
     * 便宜门：本渠道是否存在任何 session-sync 目标（含 ds-bot 绑定派生的目标）。
     * 纯同步、只读 store 的内存视图，给 session-sync 协调器与 notifier 做入口
     * 短路用。刻意不调 configuredSessionSyncTargets()：那个函数会做 map/filter
     * 与 sha256（为 ds-bot 目标派生 id），而这里只回答「有没有」，直接看两个
     * 配置数组的条数即可。比精确判定更宽松只会让门多开一会儿，绝不会误关。
     */
    hasSessionSyncTargets: () => {
      const bindings = workspaces.listDsBotBindings();
      if (Array.isArray(bindings) && bindings.length > 0) return true;
      if (typeof workspaces.listSessionSyncTargets !== 'function') return false;
      const targets = workspaces.listSessionSyncTargets();
      return Array.isArray(targets) && targets.length > 0;
    },
    /** 便宜门：本渠道是否存在任何 ds-bot 绑定（纯同步、只读内存视图）。 */
    hasDsBotBindings: () => workspaces.listDsBotBindings().length > 0,
    /** 机器人「可选模型列表」读取；未配置返回 null（全部模型）。 */
    modelOptions: (botId) => workspaces.modelOptionsFor(botId),
    setModelOptions: (botId, models) => workspaces.setModelOptions(botId, models),
    /** Present one Host question in a notification target and wait for its reply. */
    async presentNotificationQuestion(botId, targetId, interaction, options = {}) {
      const target = workspaces.deliveryTargetFor(botId, targetId);
      if (!target) return false;
      if (typeof coreController.presentSessionSyncQuestion !== 'function') return false;
      return coreController.presentSessionSyncQuestion(botId, target, interaction, options);
    },
    /**
     * Present one Host question back in the conversation that owns `conversation`
     * (the origin chat — or, for a Feishu topic origin, the exact topic — of a
     * bot-created Session). The target is derived from the conversation key
     * alone — the chat may no longer be bound to the Session, which is exactly
     * the case this route exists for; answering is correlated by interactionId
     * and needs no binding. Channels whose controller does not implement the
     * capability answer false, and the caller falls through to the previous
     * delivery steps unchanged.
     */
    async presentConversationQuestion(botId, conversation, interaction, options = {}) {
      const target = originConversationTarget(channel, conversation?.conversationKey);
      if (!target) return false;
      // 与 presentNotificationQuestion 相同的控制器入口：飞书的
      // presentSessionSyncQuestion 按 target.kind 分流（user=单聊收件、
      // group=群/话题收件），呈现状态机与作答语义共用同一套。
      if (typeof coreController.presentSessionSyncQuestion !== 'function') return false;
      return coreController.presentSessionSyncQuestion(botId, target, interaction, {
        ...options,
        // 默认 pending key = origin 会话键（含话题维度，如有）：话题来源时，
        // 消息管线对话题内每条消息推导出同一个带维度的话题键，成员在话题内
        // 的文字作答才能路由回这道题；普通聊天键维持历史语义（聊天内每条
        // 消息推导同一个 key）。按钮作答按 interactionId 关联，与此 key 无关。
        // 桥内每 key 单 pending 的守卫据此保证同一会话一次只有一张提问卡
        // （来源/会话同步/回合提问彼此互斥）。调用方显式传 key 时仍以调用方为准。
        key: typeof options.key === 'string' && options.key
          ? options.key
          : target.conversationKey,
      });
    },
    /**
     * Map one IM conversation key to its origin delivery target, keeping the
     * Feishu topic dimension (managed/thread) so a proactive notice can be
     * threaded back into the topic instead of landing in the chat main feed.
     * Read-only pure derivation; returns null for keys this channel cannot map.
     * Used by DeliveryService when routing session notifications to the chat
     * that created the Session.
     */
    originTarget(conversationKey) {
      return originConversationTarget(channel, conversationKey);
    },
    createTarget: (botId, target) => workspaces.createDeliveryTarget(
      botId,
      normalizeDeliveryTarget(channel, target),
    ),    updateTarget: (botId, targetId, replacement) => workspaces.updateDeliveryTarget(
      botId,
      targetId,
      normalizeDeliveryTarget(channel, replacement, { targetIdRequired: false }),
    ),
    deleteTarget: (botId, targetId) => workspaces.deleteDeliveryTarget(botId, targetId),
    /**
     * Forward a proactive text to the channel controller. `options` is passed
     * through untranslated: `format` selects Markdown, an optional structured
     * `notice` ({ title, severity, header, body, banner? }) lets a capable
     * channel (Feishu) render severity styling, and an optional `actions`
     * list rides along for channels that can carry buttons; channels that do
     * not know either receive the same flat `text` as before.
     */
    async sendProactiveCard(botId, target, payload, options = {}) {
      if (typeof coreController.sendProactiveCard !== 'function') return null;
      const normalized = normalizeDeliveryTarget(channel, targetWithoutSessionSync(target));
      return coreController.sendProactiveCard(botId, normalized, payload, options);
    },
    /** Rewrite or retire one previously delivered notification card. */
    async editProactiveCard(botId, target, cardRef, payload = {}, options = {}) {
      if (typeof coreController.editProactiveCard !== 'function') return null;
      const normalized = normalizeDeliveryTarget(channel, targetWithoutSessionSync(target));
      return coreController.editProactiveCard(botId, normalized, cardRef, payload, options);
    },

    async sendText(botId, target, text, options = {}) {
      const normalized = normalizeDeliveryTarget(channel, targetWithoutSessionSync(target));
      if (typeof coreController.sendProactiveText !== 'function') {
        throw new TypeError('delivery controller cannot send proactive text');
      }
      const result = await coreController.sendProactiveText(botId, normalized, text, options);
      return options.receipt === true ? result : { sent: true };
    },
    async setSessionSync(botId, targetId, enabled) {
      if (typeof workspaces.setDeliveryTargetSessionSync !== 'function') {
        throw sessionSyncUnavailable();
      }
      const target = workspaces.deliveryTargetFor(botId, targetId);
      if (!target) {
        const error = new Error('Unknown target');
        error.code = 'unknown-target';
        throw error;
      }
      if (!enabled) {
        await workspaces.setDeliveryTargetSessionSync(botId, targetId, null);
        let sessions = null;
        try {
          sessions = stateSessions(await stateFor(botId));
        } catch {
          // The setting is already safely disabled; only its availability is unknown.
        }
        return sessionSyncView(channel, target, sessions, null);
      }
      const sessions = stateSessions(await stateFor(botId));
      const conversationKey = resolvePrivateConversationKey(channel, sessions, target);
      if (!conversationKey) throw sessionSyncUnavailable();
      await workspaces.setDeliveryTargetSessionSync(botId, targetId, conversationKey);
      return { enabled: true, state: 'active' };
    },
    async listSessionSyncTargets(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) {
        throw new TypeError('sessionId is required');
      }
      const matches = [];
      for (const configured of configuredSessionSyncTargets(workspaces)) {
        const target = sessionSyncTarget(channel, workspaces, configured);
        if (!target || !privateConversationKeyMatchesTarget(
          channel,
          configured.conversationKey,
          target,
        )) continue;
        let currentId;
        try {
          currentId = configured.dsBotId
            ? (await dsBot?.resolve(configured.dsBotId))?.sessionId
            : stateSessions(await stateFor(configured.botId))?.[configured.conversationKey];
        } catch {
          continue;
        }
        if (currentId === sessionId) {
          matches.push({ botId: configured.botId, targetId: configured.targetId });
        }
      }
      return matches;
    },
    describeSessionSyncApprovalTarget: describeSyncTarget,
    describeSessionSyncQuestionTarget: describeSyncTarget,
    async presentSessionSyncApproval(botId, targetId, sessionId, interaction, options = {}) {
      return presentSyncInteraction('presentSessionSyncApproval', botId, targetId, sessionId, interaction, options);
    },
    async presentSessionSyncQuestion(botId, targetId, sessionId, interaction, options = {}) {
      return presentSyncInteraction('presentSessionSyncQuestion', botId, targetId, sessionId, interaction, options);
    },
    async sendSessionSyncText(botId, targetId, sessionId, text, options = {}) {
      if (typeof text !== 'string' || !text.trim()) throw new TypeError('text is required');
      const { target } = await syncTarget(botId, targetId, sessionId);
      if (typeof coreController.sendProactiveText !== 'function') {
        throw new TypeError('delivery controller cannot send proactive text');
      }
      const result = await coreController.sendProactiveText(botId, target, text, options);
      // Rich senders may report failure without throwing. Never report these
      // as success, or retry an uncertain send that may already be visible.
      if (result === false || result?.sent === false
        || result?.deliveryOutcome === 'failed' || result?.deliveryOutcome === 'unknown') {
        const error = new Error('Session sync delivery was not confirmed');
        error.code = result?.deliveryOutcome === 'unknown' ? 'send-result-unknown' : 'delivery-failed';
        throw error;
      }
      return { sent: true };
    },
  });
}
