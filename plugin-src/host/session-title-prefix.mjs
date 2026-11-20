import { getImHostLanguage } from '../../src/channels/shared/i18n.mjs';
import { SESSION_CHANNEL_LABELS as CHANNEL_LABELS } from '../../src/channels/shared/session-channel-labels.mjs';
import { isDefinitelyNotBotSession, whenBotSessionGateReady } from './bot-session-gate.mjs';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// HarnessClient uses these ids for prompts and steering, independently of
// context enhancement. Read the durable source, never the message's text.
// Shared verbatim with the bot-session registry: a match is the authoritative
// proof that this user message arrived through an IM channel.
export const IM_RPC_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-(?:steer-)?${UUID}$`, 'u');
/** 渠道直接命名的历史 Session id（`feishu-…` 这类）：id 形态就证明来自 IM。 */
export const LEGACY_SESSION_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-.+`, 'u');

function eventsOf(session) {
  const events = typeof session?.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : session?.events;
  return Array.isArray(events) ? events : [];
}

function channelOf(session, events) {
  // A Web-created fork must not acquire a channel just from its parent's
  // messages. Both supported Session implementations expose this boundary.
  const inherited = session.inheritedEventCount;
  if (session.header?.parentSession && !Number.isSafeInteger(inherited)) return null;
  for (const event of events) {
    if (Number.isSafeInteger(inherited) && event.seq < inherited) continue;
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
    const channel = IM_RPC_ID.exec(event.data.source.rpcId)?.[1];
    if (channel) return channel;
  }
  if (session.header?.parentSession) return null;
  return LEGACY_SESSION_ID.exec(session.id ?? session.sessionId)?.[1] ?? null;
}

export function withSessionChannelPrefix(title, channel, language = getImHostLanguage()) {
  const labels = CHANNEL_LABELS[channel];
  if (!labels || typeof title !== 'string' || !title.trim()) return title;
  // Keep the original title intact, including Unicode graphemes. The Host
  // has already normalized and capped its generated text before this point.
  if (labels.some((label) => title.startsWith(`${label} · `))) return title;
  return `${labels[language === 'en' ? 1 : 0]} · ${title}`;
}

function validTitleData(data) {
  if (typeof data?.title !== 'string' || !data.title.trim()
    || !Array.isArray(data.messageSeqs)) return false;
  if (data.source?.kind === 'user') return data.messageSeqs.length === 0;
  if (!['fallback', 'provider'].includes(data.source?.kind)
    || data.messageSeqs.length === 0
    || data.messageSeqs.some((seq) => !Number.isSafeInteger(seq) || seq < 0)) return false;
  return data.source.kind !== 'provider'
    || (typeof data.source.provider === 'string' && Boolean(data.source.provider));
}

/**
 * Decorate accepted titles without session.rename(): rename pins them as
 * user-owned and supersedes automatic generation. Appending a log-only title
 * with the same source and citations preserves the Host's scheduling and
 * explicit-rename semantics. No provider, prompt, or stored event is changed.
 */
export function installSessionTitlePrefix(ctx, { logger = console } = {}) {
  if (typeof ctx?.on !== 'function' || typeof ctx?.sessions?.get !== 'function'
    || typeof ctx?.sessions?.list !== 'function') {
    throw new TypeError('Session title prefixes require Host sessions and events');
  }
  const pending = new Map();
  let closed = false;

  const decorate = (session) => {
    if (closed || ctx.sessions.get(session.id ?? session.sessionId) !== session
      || typeof session.append !== 'function') return;
    const events = eventsOf(session);
    const channel = channelOf(session, events);
    if (!channel) return;
    const latest = events.findLast((event) => event.type === 'session/title');
    if (!validTitleData(latest?.data)) return;
    const title = withSessionChannelPrefix(latest.data.title, channel);
    if (title === latest.data.title) return;
    // There is no await between the latest-title read and this append. A
    // queued old result can therefore never replace a newer/manual title.
    session.append('session/title', {
      ...structuredClone(latest.data),
      title,
    });
  };

  const enqueue = (session) => {
    if (closed || pending.has(session)) return;
    // Leave the current append/notification stack before writing another
    // event, so persistence and client projections observe monotonically
    // ordered events. Read the newest title when the microtask runs.
    const task = Promise.resolve().then(() => {
      pending.delete(session);
      decorate(session);
    }).catch((error) => {
      logger.warn?.('[dsh-im] unable to add Session channel prefix:', error?.message ?? error);
    }).finally(() => {
      if (pending.get(session) === task) pending.delete(session);
    });
    pending.set(session, task);
  };

  const idOf = (session) => session?.id ?? session?.sessionId ?? null;

  /**
   * 这个 Session 值得排一次前缀装饰吗。
   *
   * 全量 Session（Web/桌面/子代理）都会走到这里；装饰本身要 `snapshotEvents()`
   * 全量拷贝 + 逐事件找 IM rpcId，所以在**排队之前**就用两条 O(1) 判据把它挡掉：
   *   ① id 是渠道命名形态（`feishu-…`），形态本身就证明来自 IM；
   *   ② 机器人会话档案命中（档案是 IM 消息的权威落盘记录）。
   * 都不成立时连 microtask 都不排——这就是「非 IM 会话不进装饰链」的全部代价。
   */
  const isImSession = (session) => {
    const sessionId = idOf(session);
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (LEGACY_SESSION_ID.test(sessionId)) return true;
    return !isDefinitelyNotBotSession(sessionId);
  };

  const disposeEvent = ctx.on('session/event', (session, event) => {
    // 便宜前置：事件类型先过（`session/title` 少见，user/message 还必须带 IM rpcId）。
    if (event?.type !== 'session/title'
      && !(event?.type === 'user/message' && IM_RPC_ID.test(event.data?.source?.rpcId))) return;
    if (!isImSession(session)) return;
    enqueue(session);
  }, { global: true });
  // `session/created` 是宿主启动后每个新会话一条，量大：先按 IM 判据筛，再排。
  const disposeCreated = ctx.on('session/created', (session) => {
    if (!isImSession(session)) return;
    enqueue(session);
  }, { global: true });
  const close = () => {
    if (closed) return;
    closed = true;
    disposeEvent?.();
    disposeCreated?.();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Session title channel prefixes');
  }
  // 启动期历史回扫：同样只排 IM 会话。分两档，因为「能判定」的时刻不同：
  //   ① id 是渠道命名形态（`weixin-…`）——id 本身就是证据，不用等任何东西，
  //      安装当场就排（与改造前一样早，不能因为等档案把这段装饰推迟）。
  //   ② 其余会话——只能靠机器人会话档案判定，而档案是异步预加载的：必须等它
  //      落定，否则内存里还没有磁盘上的历史条目，判不了就等于把全部历史会话都
  //      排一遍（这正是要消掉的那份开销）。
  const legacyShaped = (session) => {
    const sessionId = idOf(session);
    return typeof sessionId === 'string' && sessionId !== '' && LEGACY_SESSION_ID.test(sessionId);
  };
  const rescan = async () => {
    const sessions = ctx.sessions.list();
    for (const session of sessions) if (legacyShaped(session)) enqueue(session);
    await whenBotSessionGateReady();
    if (closed) return;
    for (const session of sessions) {
      if (legacyShaped(session)) continue;
      if (!isImSession(session)) continue;
      enqueue(session);
    }
  };
  // whenIdle() 必须把这次异步回扫也算进去：它是「安装即排队」的一部分，调用方
  // （含测试）在 whenIdle() 之后就该看到全部装饰已经落定。
  const startup = rescan().catch((error) => {
    logger.warn?.('[dsh-im] unable to rescan Session titles for channel prefixes:',
      error?.message ?? error);
  });
  return Object.freeze({
    close,
    async whenIdle() {
      await startup;
      while (pending.size) await Promise.allSettled([...pending.values()]);
    },
  });
}
