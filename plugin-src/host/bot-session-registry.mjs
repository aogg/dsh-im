import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { IM_RPC_ID } from './session-title-prefix.mjs';
import { registerBotSessionGate } from './bot-session-gate.mjs';

/** Entries kept before the oldest `lastSeen` is evicted on write. */
export const BOT_SESSION_REGISTRY_LIMIT = 5000;
const FLUSH_DEBOUNCE_MS = 500;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validOrigin(value) {
  return isRecord(value)
    && typeof value.botId === 'string' && value.botId && value.botId.length <= 128
    && typeof value.conversationKey === 'string' && value.conversationKey
    && value.conversationKey.length <= 1_024;
}

function normalizedOrigin(value) {
  return { botId: value.botId, conversationKey: value.conversationKey };
}

/**
 * A durable "this Session once spoke through an IM channel" archive. Title
 * prefixes only survive while the title survives: a Web fork (重新运行/编辑
 * 重发) inherits neither the prefixed title nor the channel-shaped id, so its
 * bot origin is otherwise invisible to the Session list. The registry mirrors
 * the one authoritative signal — an accepted `user/message` whose
 * `source.rpcId` matches the IM RPC id — into `$DSH_HOME/integrations/dsh-im/
 * bot-sessions.json`, so grouping can still attribute the Session later.
 * An entry may also carry the conversation origin (`{ botId, conversationKey }`)
 * recorded by a channel adapter at bind/adopt time, so question notifications
 * can still find the originating chat after the live binding disappeared.
 *
 * 两份视图，各有各的用途：
 *   - `sessions`（Map）：完整档案，列目录/反查来源要它，允许 ≤5000 条。
 *   - `botSessions`（Set）：只装 sessionId，专供「这个会话是不是机器人会话」
 *     的 O(1) 前置门（其余监听器每个 session 事件都要问一次，线性扫绝对不行）。
 * 两者由同一批写入点维护（record / 载入 / 淘汰），永远一致。
 *
 * 载入改为**异步预加载**：`installBotSessionRegistry` 起来就 `readFile(...)`，
 * 首条 IM 消息的回调上不再有同步读盘。同步读取保留成一次性兜底（异步还没就绪
 * 时被同步访问器问到才走，且记一条 debug），保证「同步返回值」这个对外语义不变。
 * 写入仍然异步，且一个 debounce 窗口塌成一次原子 tmp+rename；写盘快照前先等
 * 预加载落定，避免「还没读进来就先写」把磁盘上的历史条目覆盖掉。
 */
export function createBotSessionRegistry({ file, logger = console } = {}) {
  if (typeof file !== 'string' || !file) {
    throw new TypeError('The bot session registry needs a storage file path');
  }
  const sessions = new Map();
  /** sessionId 的 O(1) 门视图：与 `sessions` 的键集合同步维护。 */
  const botSessions = new Set();
  // loaded = 磁盘内容已经进内存；ready = 预加载（异步或同步兜底）已经结束。
  // 门只在 ready 之后才允许「没命中 = 无关」的判定，否则会漏掉还没读进来的会话。
  let loaded = false;
  let ready = false;
  let dirty = false;
  let closed = false;
  let flushTimer;
  // Serialized so two flushes can never interleave their tmp files; a failed
  // write is logged once and the next schedule retries the whole snapshot.
  let writing = Promise.resolve();
  // 异步预加载的 Promise：写盘快照前要等它，否则会用「只有内存新增项」的快照
  // 覆盖掉磁盘上的历史档案。
  let loading = null;

  const warn = (error) => {
    logger?.warn?.('[dsh-im] bot session registry:', error?.message ?? error);
  };

  const markReady = () => {
    loaded = true;
    ready = true;
  };

  /** 把一条磁盘/内存记录放进两份视图（键集合永远一致）。 */
  const remember = (sessionId, entry) => {
    sessions.set(sessionId, entry);
    botSessions.add(sessionId);
  };

  /** 把已解析出的档案条目并入内存：内存里已有的（更新的）不覆盖。 */
  const absorb = (parsed) => {
    for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
      if (!isRecord(entry) || typeof entry.channel !== 'string' || !entry.channel) continue;
      if (sessions.has(sessionId)) continue;
      const lastSeen = Number(entry.lastSeen);
      remember(sessionId, {
        channel: entry.channel,
        lastSeen: Number.isFinite(lastSeen) ? lastSeen : 0,
        // origin 是后加的字段（提问来源反查用）：旧档案没有它要能照常读入，
        // 新档案多出的字段对旧读方也只是被忽略。
        ...(validOrigin(entry.origin) ? { origin: normalizedOrigin(entry.origin) } : {}),
      });
    }
  };

  const invalidDocument = () => {
    warn(new Error(`Ignoring unrecognized bot session registry at ${file}`));
  };

  /**
   * 一次性同步兜底读取：只有异步预加载还没就绪、又被同步访问器（channelOf /
   * originOf / originsForBot / channelMap）问到时才发生。记一条 debug 便于观察
   * 「本进程真的走到了同步读盘」这条退化路径。
   */
  const ensureLoaded = () => {
    if (loaded) return;
    logger?.debug?.(
      '[dsh-im][bot-session-registry][sync-fallback] async preload not ready yet;'
        + ' loading synchronously once fs=readFileSync',
    );
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      // A missing file is the empty registry; other read damage degrades to
      // empty too — losing a channel attribution must never break listing.
      if (error.code !== 'ENOENT') warn(error);
      markReady();
      return;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { warn(error); markReady(); return; }
    if (parsed?.version !== 1 || !isRecord(parsed.sessions)) { invalidDocument(); markReady(); return; }
    absorb(parsed);
    markReady();
  };

  /**
   * 异步预加载：安装即读一次，读失败降级为空档案（与同步兜底同一口径）。
   * 任何已发生的内存写入（record）都先于载入存在，absorb 不会覆盖它们。
   */
  const preload = () => {
    loading = readFile(file, 'utf8').then((raw) => {
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (error) {
        warn(error);
        markReady();
        return;
      }
      if (parsed?.version !== 1 || !isRecord(parsed.sessions)) { invalidDocument(); markReady(); return; }
      absorb(parsed);
      markReady();
    }, (error) => {
      if (error?.code !== 'ENOENT') warn(error);
      markReady();
    });
    return loading;
  };

  const evict = () => {
    while (sessions.size > BOT_SESSION_REGISTRY_LIMIT) {
      let oldest;
      for (const [sessionId, entry] of sessions) {
        if (!oldest || entry.lastSeen < oldest[1].lastSeen) oldest = [sessionId, entry];
      }
      sessions.delete(oldest[0]);
      // 门视图必须跟着淘汰：被丢掉的条目对列表已不可见，门也不该再命中。
      botSessions.delete(oldest[0]);
    }
  };

  const persist = async () => {
    if (!dirty) return;
    // 预加载未落定时先等它：否则这份「当前内存」快照会把磁盘上的历史条目抹掉。
    if (loading) await loading;
    // 等预加载期间可能又有新的 dirty 写入被别的路径合并，这里重新判断一次。
    if (!dirty) return;
    const snapshot = { version: 1, sessions: Object.fromEntries(sessions) };
    dirty = false;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(warn);
    }
  };

  const write = () => {
    writing = writing.then(persist, () => {}).then(() => {}, warn);
    return writing;
  };

  const scheduleFlush = () => {
    if (flushTimer !== undefined || closed) return;
    // Every record inside one debounce window merges into a single write.
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      write();
    }, FLUSH_DEBOUNCE_MS);
    // 档案落盘不阻止宿主退出：正常路径由 close() 立即写，别在退出时拖住进程。
    flushTimer?.unref?.();
  };

  const registry = {
    /**
     * Record one Session's channel, optionally with the conversation origin
     * ({ botId, conversationKey }) a question notification can fall back to
     * when the live chat binding has since moved on. `origin` is validated and
     * upserted; an invalid one leaves the plain channel record untouched.
     *
     * 这里**不**触发同步兜底读盘：预加载还没落定时先把记录放进内存，载入时
     * absorb 不会覆盖它，写盘前也会先等载入完成，所以不丢条目不丢历史。
     */
    record(sessionId, channel, origin) {
      if (typeof sessionId !== 'string' || !sessionId
        || typeof channel !== 'string' || !channel) return false;
      let normalized = null;
      if (origin !== undefined) {
        if (!validOrigin(origin)) return false;
        normalized = normalizedOrigin(origin);
      }
      const previous = sessions.get(sessionId);
      if (previous) {
        previous.lastSeen = Date.now();
        if (previous.channel !== channel) previous.channel = channel;
        if (normalized) previous.origin = normalized;
      } else {
        remember(sessionId, {
          channel,
          lastSeen: Date.now(),
          ...(normalized ? { origin: normalized } : {}),
        });
        evict();
      }
      dirty = true;
      scheduleFlush();
      return true;
    },
    /**
     * O(1)「这个 Session 是机器人会话吗」：档案命中即为真。
     * 预加载未结束前一律 false（调用方必须先看 isReady()，见 bot-session-gate）。
     */
    isBotSession(sessionId) {
      return typeof sessionId === 'string' && botSessions.has(sessionId);
    },
    /** 档案里是否已经有任何机器人会话（门的最外一层短路用）。 */
    hasBotSessions() {
      return botSessions.size > 0;
    },
    /** 预加载（异步或同步兜底）是否已经结束；没结束就不能做「没命中=无关」。 */
    isReady() {
      return ready;
    },
    channelOf(sessionId) {
      ensureLoaded();
      return sessions.get(sessionId)?.channel ?? null;
    },
    /**
     * The archived conversation origin of one Session, or null. A best-effort
     * memory: the conversation may have moved on to another Session since the
     * record was written, so callers keep the live binding lookup in front.
     */
    originOf(sessionId) {
      ensureLoaded();
      const entry = sessions.get(sessionId);
      return entry?.origin ? { channel: entry.channel, ...entry.origin } : null;
    },
    /**
     * 某一台机器人录过的全部会话来源（只读、同步）：`[{ channel, conversationKey }]`，
     * 按档案写入顺序。事件通知没有显式接收目标、渠道 state 的 `sessions` 又是空的
     * 时候，靠它找回「这台机器人曾经在哪条私聊里说过话」。空档案/未知机器人 = `[]`。
     */
    originsForBot(botId) {
      ensureLoaded();
      if (typeof botId !== 'string' || !botId) return [];
      const origins = [];
      for (const entry of sessions.values()) {
        if (entry.origin?.botId !== botId) continue;
        origins.push({ channel: entry.channel, conversationKey: entry.origin.conversationKey });
      }
      return origins;
    },
    /** A `sessionId → channel` copy for callers that snapshot the archive. */
    channelMap() {
      ensureLoaded();
      return new Map([...sessions].map(([sessionId, entry]) => [sessionId, entry.channel]));
    },
    /** 预加载 Promise（测试/关闭路径可以等它；没有预加载时为已解决的 Promise）。 */
    whenLoaded() {
      return loading ?? Promise.resolve();
    },
    flush() {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      return write();
    },
    close() {
      if (closed) return writing;
      closed = true;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      return write();
    },
    whenIdle() {
      return writing;
    },
  };

  preload();
  return registry;
}

/**
 * Watch every Session event for the IM RPC ids the title decorator also keys
 * on, and archive the match. Same global listener shape as
 * installSessionTitlePrefix; the returned registry cleans up through
 * ctx.effect() where the Host supports it.
 */
export function installBotSessionRegistry(ctx, options = {}) {
  if (typeof ctx?.on !== 'function') {
    throw new TypeError('The bot session registry requires Host events');
  }
  const registry = createBotSessionRegistry(options);
  // 门视图登记：其它监听器（notifier / session-sync / ds-bot / title-prefix）
  // 只读它做 O(1) 前置门，不需要为此改 index.mjs 的 wiring。
  const releaseGate = registerBotSessionGate(registry);
  const disposeEvent = ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
    const channel = IM_RPC_ID.exec(event.data.source.rpcId)?.[1];
    if (channel) registry.record(session?.id ?? session?.sessionId, channel);
  }, { global: true });
  const close = () => {
    disposeEvent?.();
    releaseGate();
    registry.close();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: bot session channel registry');
  }
  return registry;
}
