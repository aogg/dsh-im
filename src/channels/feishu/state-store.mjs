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

/**
 * 状态写盘的合并策略：同一轮事件循环内的后续变更合并成一次写。
 *
 * 一条飞书入站常常连着改好几处状态（markSeen → rememberCardRoute → setMirror），
 * 每次都是整份 JSON + tmp + rename 的全量重写。
 *
 * 合并点用 `setImmediate`，刻意**不用 `setTimeout`**：本仓库有多个飞书用例用
 * `t.mock.timers.enable({ apis: ['setTimeout'] })` 把 setTimeout 换成需要手动 tick
 * 的假定时器，写盘一旦依赖它，那些用例里 `await store.markSeen()` 就永远不落定。
 * setImmediate 在 check 阶段（所有微任务之后）才跑，所以一次消息处理里跨多个
 * await 的改动仍落在同一批里。
 *
 * 语义保证：每次调用返回的 Promise 都等到「包含自己这次改动」的那次真实写盘完成；
 * 没有在途写时立即写（单次变更与改造前一样快）；flush() 跳过排队立即写。
 */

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
  /** `seenMessageIds` 的 Set 索引视图（惰性构建，随数组替换重建）。 */
  #seenSet = null;
  #seenSource = null;
  /** 排队的尾写（见 #persist）；pendingWrite 是 {promise,resolve,reject}。 */
  #pendingWrite = null;
  #writeHandle = null;
  #inFlight = 0;

  constructor(path) {
    this.#path = path;
  }

  /**
   * `seenMessageIds` 的 Set 索引。
   *
   * 用「数组身份」判定是否需要重建：`load()` 会整体换掉数组，此时索引必然失效；
   * `markSeen` 自己同步维护 Set，所以内存里两者永远一致。落盘格式不变。
   */
  #seenIndex() {
    const list = this.#state.seenMessageIds;
    if (this.#seenSource !== list) {
      this.#seenSet = new Set(list);
      this.#seenSource = list;
    }
    return this.#seenSet;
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

  /**
   * 这条消息处理过吗。走 Set（O(1)）：去重列表最长 1000 条，而飞书每条入站
   * 都要问一次；原来的 Array.includes 最坏是 1000 次字符串比较。
   * 落盘格式不变（仍是 seenMessageIds 数组），Set 只是同一份数据的索引视图。
   */
  hasSeen(messageId) {
    return this.#seenIndex().has(messageId);
  }

  async markSeen(messageId) {
    if (this.hasSeen(messageId)) return;
    const seen = this.#seenIndex();
    this.#state.seenMessageIds.push(messageId);
    seen.add(messageId);
    if (this.#state.seenMessageIds.length > 1000) {
      // 淘汰与数组同步：被挤出去的 id 必须同时从 Set 删掉，否则「内存在集合里、
      // 落盘数组里没有」的 id 会在重启后重新被处理（重复回复）。
      const dropped = this.#state.seenMessageIds.splice(
        0, this.#state.seenMessageIds.length - 1000,
      );
      for (const id of dropped) seen.delete(id);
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

  /**
   * 落盘（同一轮事件循环内合并，见文件头的 PERSIST 说明）：整份状态 JSON + tmp
   * + rename 全量重写，而一条飞书入站常常连着改好几处（markSeen →
   * rememberCardRoute → setMirror → setSession），每处一次全量写就是同一个文件
   * 的多次重写。
   *
   * 语义保证（保住所有既有 await 用法）：每次调用返回的 Promise 都等到「包含
   * 自己这次改动」的那次真实写盘完成；没有在途写时立即写，所以单次变更和改造
   * 前一样快；这一轮里的后续变更合并成一次尾写并被多个等待者共享；flush()
   * 跳过排队立即写。
   */
  async #persist() {
    // 已经排队的尾写：所有等待者共享同一次写盘。
    if (this.#pendingWrite !== null) return this.#pendingWrite.promise;
    // 没有在途写：立即写（单次变更与改造前一样快）。
    if (this.#inFlight === 0) return this.#writeNow();
    // 有在途写：排一次尾写，把这一轮里后续的全部改动一起写掉。
    const deferred = Promise.withResolvers();
    this.#pendingWrite = deferred;
    // 刻意**不** unref：这个句柄背后有调用方在 await 自己的写盘，unref 之后
    // 一旦事件循环里没有别的句柄，循环会先退出、写入永远不落定。它只存在到
    // 下一个 check 阶段，对宿主退出没有影响。
    this.#writeHandle = setImmediate(() => {
      this.#writeHandle = null;
      this.#pendingWrite = null;
      this.#writeNow().then(deferred.resolve, deferred.reject);
    });
    return deferred.promise;
  }

  /** 立即落盘并等待（关闭/退出路径用），把排队的改动一起写掉。 */
  async flush() {
    if (this.#writeHandle !== null) {
      clearImmediate(this.#writeHandle);
      this.#writeHandle = null;
    }
    // 排队里已经在等的调用方由这次写盘一起落定，绝不让它们的 Promise 悬空。
    const deferred = this.#pendingWrite;
    this.#pendingWrite = null;
    const task = this.#writeNow();
    if (deferred) task.then(deferred.resolve, deferred.reject);
    return task;
  }

  /** 真正落盘一次：快照在写盘这一刻取，因此必然包含之前所有内存改动。 */
  #writeNow() {
    const snapshot = JSON.stringify(this.#state, null, 2) + '\n';
    this.#inFlight += 1;
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      const temporary = `${this.#path}.tmp`;
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.#path);
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    return operation.then(
      (value) => { this.#inFlight -= 1; return value; },
      (error) => { this.#inFlight -= 1; throw error; },
    );
  }
}
