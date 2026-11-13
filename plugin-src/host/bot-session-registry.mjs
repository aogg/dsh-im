import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { IM_RPC_ID } from './session-title-prefix.mjs';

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
 * Lookups are synchronous by design: grouping runs inside a synchronous pure
 * function and the archive is small (≤5000 entries), so the lazy load is one
 * blocking read on first access. Writes stay asynchronous and collapse into a
 * single atomic tmp+rename per debounce window.
 */
export function createBotSessionRegistry({ file, logger = console } = {}) {
  if (typeof file !== 'string' || !file) {
    throw new TypeError('The bot session registry needs a storage file path');
  }
  const sessions = new Map();
  let loaded = false;
  let dirty = false;
  let closed = false;
  let flushTimer;
  // Serialized so two flushes can never interleave their tmp files; a failed
  // write is logged once and the next schedule retries the whole snapshot.
  let writing = Promise.resolve();

  const warn = (error) => {
    logger?.warn?.('[dsh-im] bot session registry:', error?.message ?? error);
  };

  const ensureLoaded = () => {
    if (loaded) return;
    loaded = true;
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      // A missing file is the empty registry; other read damage degrades to
      // empty too — losing a channel attribution must never break listing.
      if (error.code !== 'ENOENT') warn(error);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { warn(error); return; }
    if (parsed?.version !== 1 || !isRecord(parsed.sessions)) {
      warn(new Error(`Ignoring unrecognized bot session registry at ${file}`));
      return;
    }
    for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
      if (!isRecord(entry) || typeof entry.channel !== 'string' || !entry.channel) continue;
      const lastSeen = Number(entry.lastSeen);
      sessions.set(sessionId, {
        channel: entry.channel,
        lastSeen: Number.isFinite(lastSeen) ? lastSeen : 0,
        // origin 是后加的字段（提问来源反查用）：旧档案没有它要能照常读入，
        // 新档案多出的字段对旧读方也只是被忽略。
        ...(validOrigin(entry.origin) ? { origin: normalizedOrigin(entry.origin) } : {}),
      });
    }
  };

  const evict = () => {
    while (sessions.size > BOT_SESSION_REGISTRY_LIMIT) {
      let oldest;
      for (const [sessionId, entry] of sessions) {
        if (!oldest || entry.lastSeen < oldest[1].lastSeen) oldest = [sessionId, entry];
      }
      sessions.delete(oldest[0]);
    }
  };

  const persist = async () => {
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
  };

  return {
    /**
     * Record one Session's channel, optionally with the conversation origin
     * ({ botId, conversationKey }) a question notification can fall back to
     * when the live chat binding has since moved on. `origin` is validated and
     * upserted; an invalid one leaves the plain channel record untouched.
     */
    record(sessionId, channel, origin) {
      if (typeof sessionId !== 'string' || !sessionId
        || typeof channel !== 'string' || !channel) return false;
      let normalized = null;
      if (origin !== undefined) {
        if (!validOrigin(origin)) return false;
        normalized = normalizedOrigin(origin);
      }
      ensureLoaded();
      const previous = sessions.get(sessionId);
      if (previous) {
        previous.lastSeen = Date.now();
        if (previous.channel !== channel) previous.channel = channel;
        if (normalized) previous.origin = normalized;
      } else {
        sessions.set(sessionId, {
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
  const disposeEvent = ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
    const channel = IM_RPC_ID.exec(event.data.source.rpcId)?.[1];
    if (channel) registry.record(session?.id ?? session?.sessionId, channel);
  }, { global: true });
  const close = () => {
    disposeEvent?.();
    registry.close();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: bot session channel registry');
  }
  return registry;
}
