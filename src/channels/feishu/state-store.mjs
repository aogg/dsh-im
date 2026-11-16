import { deferredStateAccess, normalizeDeferredState } from '../shared/deferred-state.mjs';
import { conversationScopeOfKey } from './message-utils.mjs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const EMPTY_STATE = Object.freeze({
  version: 1,
  sessions: {},
  seenMessageIds: [],
  watches: {},
  deferred: {},
  includeArchivedSessions: false,
  topics: {},
  mirrors: {},
  pendingSessionTitles: {},
  cardRoutes: {},
});

/** One conversation key may watch at most this many sessions. */
export const MAX_WATCHES_PER_KEY = 20;

/** Assistant-center card routes kept per bot; matches the Bridge's in-memory LRU. */
export const MAX_CARD_ROUTES = 200;

/**
 * Titles staged by `/new <标题>`, one per chat: the next new Session this
 * conversation creates is renamed to it. Kept at the chat level (see
 * `conversationScopeOfKey`) so the title follows the reader wherever the next
 * message lands, and normalized defensively so a hand-edited or older file
 * cannot inject a non-string.
 */
function normalizePendingSessionTitles(value) {
  const titles = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return titles;
  for (const [key, title] of Object.entries(value)) {
    if (typeof key !== 'string' || !key || typeof title !== 'string' || !title) continue;
    titles[key] = title;
  }
  return titles;
}

/** A persisted watch entry: the watched session plus its delivery target. */
function validWatchEntry(value) {
  return value
    && typeof value === 'object'
    && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && typeof value.chatId === 'string' && value.chatId.length > 0;
}

function safeNonNegativeInteger(value, fallback = null) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function safePositiveIntegerOrNull(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * One assistant-center card route, keyed by the card's Feishu message id and
 * normalized defensively so a hand-edited or older file cannot inject junk:
 * only the whitelist fields survive, `key`/`chatId` are mandatory (an entry
 * without either is useless for routing and is dropped entirely), page/offset
 * numbers fall back to their in-Bridge defaults.
 */
function normalizeCardRoute(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.key !== 'string' || !value.key) return null;
  if (typeof value.chatId !== 'string' || !value.chatId) return null;
  return {
    key: value.key,
    chatId: value.chatId,
    // 卡片所属会话方向（direct/group）：提问卡可落在没有方向前缀的合成键
    // （notify:<botId>:<targetId>）上，重启后按压作答必须靠它套访问策略；
    // 只接受这两个字面量，其余（缺失/被手改成别的值）一律视为未知。
    conversationType: value.conversationType === 'direct' || value.conversationType === 'group'
      ? value.conversationType
      : null,
    conversationWorkspace: typeof value.conversationWorkspace === 'string'
      ? value.conversationWorkspace
      : null,
    // 菜单上下文是 Bridge 内存里的活动对象（含 newSessionAction 等），不可
    // 序列化复原；重启后的旧卡只恢复切换/翻页所需字段。
    menuContext: typeof value.menuContext === 'string' ? value.menuContext : null,
    sessionWorkspace: typeof value.sessionWorkspace === 'string' && value.sessionWorkspace
      ? value.sessionWorkspace
      : null,
    sessionPage: safeNonNegativeInteger(value.sessionPage, 0),
    modelOffset: safeNonNegativeInteger(value.modelOffset),
    presetPage: safeNonNegativeInteger(value.presetPage, 0),
    workspacePage: safeNonNegativeInteger(value.workspacePage, 0),
    runningPage: safeNonNegativeInteger(value.runningPage),
    sessionLimit: safePositiveIntegerOrNull(value.sessionLimit),
  };
}

function normalizeCardRoutes(value) {
  const routes = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return routes;
  const entries = Object.entries(value);
  // 最多保留插入序最后 MAX_CARD_ROUTES 条：超出丢最旧，与 Bridge 内存路由一致。
  for (const [messageId, route] of entries.slice(-MAX_CARD_ROUTES)) {
    if (typeof messageId !== 'string' || !messageId) continue;
    const normalized = normalizeCardRoute(route);
    if (normalized) routes[messageId] = normalized;
  }
  return routes;
}

export class StateStore {
  #path;
  #state = structuredClone(EMPTY_STATE);
  #writeQueue = Promise.resolve();
  #deferred = deferredStateAccess(() => this.#state, () => this.#persist());

  constructor(path) {
    this.#path = path;
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.#path, 'utf8'));
      this.#state = {
        version: 1,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        seenMessageIds: Array.isArray(parsed.seenMessageIds) ? parsed.seenMessageIds.slice(-1000) : [],
        watches: parsed.watches && typeof parsed.watches === 'object' ? parsed.watches : {},
        deferred: normalizeDeferredState(parsed.deferred),
        includeArchivedSessions: typeof parsed.includeArchivedSessions === 'boolean'
          ? parsed.includeArchivedSessions
          : false,
        topics: parsed.topics && typeof parsed.topics === 'object' ? parsed.topics : {},
        mirrors: parsed.mirrors && typeof parsed.mirrors === 'object' ? parsed.mirrors : {},
        pendingSessionTitles: normalizePendingSessionTitles(parsed.pendingSessionTitles),
        cardRoutes: normalizeCardRoutes(parsed.cardRoutes),
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await this.#persist();
    }
    return this;
  }

  deferredEntries() { return this.#deferred.entries(); }
  putDeferred(entry) { return this.#deferred.put(entry); }
  patchDeferred(id, patch) { return this.#deferred.patch(id, patch); }
  removeDeferred(id) { return this.#deferred.remove(id); }

  // ── Mirrors (persisted: open session-sync cards, recovered at startup) ──
  setMirror(sessionId, entry) {
    this.#state.mirrors[sessionId] = entry;
    return this.#persist();
  }

  clearMirror(sessionId) {
    delete this.#state.mirrors[sessionId];
    return this.#persist();
  }

  mirrorEntries() {
    return Object.entries(this.#state.mirrors ?? {});
  }

  sessionFor(key) {
    return this.#state.sessions[key] ?? null;
  }

  // ── Pending `/new <标题>` titles (persisted: consumed by one creation) ──

  /**
   * The `/new <标题>` title waiting to name this conversation's next new
   * Session, or null. Read at the chat level, with the exact key first so a
   * title staged under a full conversation key still wins.
   */
  pendingSessionTitle(key) {
    const titles = this.#state.pendingSessionTitles;
    if (!titles) return null;
    const exact = titles[key];
    if (typeof exact === 'string' && exact) return exact;
    const scope = conversationScopeOfKey(key);
    const scoped = scope ? titles[scope] : null;
    return typeof scoped === 'string' && scoped ? scoped : null;
  }

  /**
   * Stage the title `/new <标题>` promised. Persisted so the promise survives a
   * restart, and stored at the chat level because the next message may resolve
   * to a brand-new managed topic, an existing thread or the chat itself. A
   * later `/new` overwrites it; one committed creation consumes it.
   */
  async setPendingSessionTitle(key, title) {
    const scope = conversationScopeOfKey(key);
    if (!scope || typeof title !== 'string' || !title) {
      throw new TypeError('Invalid pending session title');
    }
    this.#state.pendingSessionTitles[scope] = title;
    await this.#persist();
  }

  /** Consume the staged title once a creation applied it. */
  async clearPendingSessionTitle(key) {
    const titles = this.#state.pendingSessionTitles;
    if (!titles) return;
    const scope = conversationScopeOfKey(key);
    let changed = false;
    for (const candidate of [key, scope]) {
      if (!candidate || !Object.hasOwn(titles, candidate)) continue;
      delete titles[candidate];
      changed = true;
    }
    if (!changed) return;
    await this.#persist();
  }

  async setSession(key, sessionId) {
    this.#state.sessions[key] = sessionId;
    await this.#persist();
  }

  async clearSession(key) {
    delete this.#state.sessions[key];
    await this.#persist();
  }

  async clearSessions() {
    this.#state.sessions = {};
    await this.#persist();
  }

  hasSeen(messageId) {
    return this.#state.seenMessageIds.includes(messageId);
  }

  async markSeen(messageId) {
    if (this.hasSeen(messageId)) return;
    this.#state.seenMessageIds.push(messageId);
    if (this.#state.seenMessageIds.length > 1000) {
      this.#state.seenMessageIds.splice(0, this.#state.seenMessageIds.length - 1000);
    }
    await this.#persist();
  }

  snapshot() {
    return structuredClone(this.#state);
  }

  // ── Watches (persisted: surviving restarts) ─────────────────────────────

  watchEntries(key) {
    const list = this.#state.watches[key];
    return Array.isArray(list) ? list.filter(validWatchEntry) : [];
  }

  watchEntry(key, sessionId) {
    return this.watchEntries(key).find((entry) => entry.sessionId === sessionId) ?? null;
  }

  async setWatch(key, entry) {
    const list = this.#state.watches[key] ?? [];
    const index = list.findIndex((existing) => existing.sessionId === entry.sessionId);
    if (index === -1) {
      if (list.length >= MAX_WATCHES_PER_KEY) list.shift();
      list.push(entry);
    } else {
      list[index] = entry;
    }
    this.#state.watches[key] = list;
    await this.#persist();
  }

  async removeWatch(key, sessionId) {
    const list = this.#state.watches[key] ?? [];
    this.#state.watches[key] = list.filter((entry) => entry.sessionId !== sessionId);
    await this.#persist();
  }

  async clearWatches(key) {
    delete this.#state.watches[key];
    await this.#persist();
  }

  /** Every conversation key currently watching the given session. */
  keysWatching(sessionId) {
    return Object.entries(this.#state.watches)
      .filter(([, list]) => Array.isArray(list) && list.some((entry) => validWatchEntry(entry) && entry.sessionId === sessionId))
      .map(([key]) => key);
  }

  /** Unique watched session ids across all keys (restart compensation). */
  watchedSessionIds() {
    const ids = new Set();
    for (const list of Object.values(this.#state.watches)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) if (validWatchEntry(entry)) ids.add(entry.sessionId);
    }
    return [...ids];
  }

  // ── Deferred delivery (persisted: surviving restarts) ───────────────────

  // ── Managed Feishu topics (thread_id → root message, persisted) ────────

  topicRootFor(threadId) {
    const entry = this.#state.topics[threadId];
    return entry && typeof entry === 'object'
      && typeof entry.rootMessageId === 'string' && entry.rootMessageId.length > 0
      && typeof entry.chatId === 'string' && entry.chatId.length > 0
      ? { rootMessageId: entry.rootMessageId, chatId: entry.chatId }
      : null;
  }

  async setTopic(threadId, root) {
    const validRoot = root && typeof root === 'object'
      && typeof root.rootMessageId === 'string' && root.rootMessageId.length > 0
      && typeof root.chatId === 'string' && root.chatId.length > 0;
    if (!validRoot) throw new TypeError('Invalid Feishu topic root');
    this.#state.topics[threadId] = {
      rootMessageId: root.rootMessageId,
      chatId: root.chatId,
    };
    await this.#persist();
  }

  // ── Assistant-center card routes (persisted: survive restarts) ──────────

  /**
   * Normalized `[messageId, route]` pairs; the Bridge hydrates its in-memory
   * card LRU from these at construction, so menu cards sent before a restart
   * stay switchable instead of hitting the fail-closed unknown-card branch.
   */
  cardRouteEntries() {
    const entries = [];
    for (const [messageId, route] of Object.entries(this.#state.cardRoutes ?? {})) {
      const normalized = normalizeCardRoute(route);
      if (normalized) entries.push([messageId, normalized]);
    }
    return entries;
  }

  /**
   * Remember which conversation a card belongs to, keyed by its message id.
   * Re-remembering moves the entry to the end, so the capacity cap below
   * evicts the least recently used route — same semantics as the Bridge LRU.
   */
  async rememberCardRoute(messageId, route) {
    const normalized = normalizeCardRoute(route);
    if (typeof messageId !== 'string' || !messageId || !normalized) {
      throw new TypeError('Invalid Feishu card route');
    }
    const routes = this.#state.cardRoutes;
    delete routes[messageId];
    routes[messageId] = normalized;
    const keys = Object.keys(routes);
    if (keys.length > MAX_CARD_ROUTES) {
      for (const oldest of keys.slice(0, keys.length - MAX_CARD_ROUTES)) delete routes[oldest];
    }
    await this.#persist();
  }

  /** Drop the route of an evicted card; a missing or bogus id is a no-op. */
  async dropCardRoute(messageId) {
    const routes = this.#state.cardRoutes;
    if (!routes || typeof messageId !== 'string' || !Object.hasOwn(routes, messageId)) return;
    delete routes[messageId];
    await this.#persist();
  }

  // ── Session-list archived policy (per bot) ───────────────────

  includesArchivedSessions() {
    return this.#state.includeArchivedSessions === true;
  }

  async setIncludeArchivedSessions(include) {
    this.#state.includeArchivedSessions = include === true;
    await this.#persist();
  }

  async #persist() {
    const snapshot = JSON.stringify(this.#state, null, 2) + '\n';
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      const temporary = `${this.#path}.tmp`;
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.#path);
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }
}
