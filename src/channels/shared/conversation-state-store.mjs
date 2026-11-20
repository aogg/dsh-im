import { deferredStateAccess, normalizeDeferredState } from './deferred-state.mjs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Additional persisted keys a subclass may own. Kept intentionally small and
 * explicit: a subclass reads and writes them through extensionState().
 */
const EXTENSION_KEYS = Object.freeze([
  'emailBindings', 'mailCursor', 'pendingAuth', 'threadIds', 'rootAnchors',
  'whatsappBotMessageIds',
]);

const PENDING_MESSAGE_LIMIT = 200;

/**
 * 状态写盘的合并策略：**同一轮事件循环内的后续变更合并成一次写**。
 *
 * 一条入站消息常常连着改好几处状态（markSeen → rememberAuthor → setSession →
 * putDeferred），每处都是「整份 JSON + tmp + rename」的全量重写。
 *
 * 合并点用 `setImmediate`，刻意**不用 `setTimeout`**：仓库里有多个渠道的用例用
 * `t.mock.timers.enable({ apis: ['setTimeout'] })` 把 setTimeout 变成必须手动
 * tick 的假定时器——一旦写盘依赖 setTimeout，那些用例里 `await store.markSeen()`
 * 就永远不落定。setImmediate（check 阶段）在所有微任务之后才跑，所以一次消息
 * 处理里跨多个 await 的改动仍然落在同一批里，既拿到合并收益又不与假定时器冲突。
 *
 * 语义保证（保住所有既有 await 用法）：
 *   - 每次调用返回的 Promise 都等到「包含自己这次改动」的那次真实写盘完成；
 *   - 没有在途写时立即写（单次变更与改造前一样快，「await 之后立刻读文件」不变）；
 *   - 有在途写时排一次尾写，这一轮里的全部后续改动共享它；
 *   - flush()/close 跳过排队立即写。
 */

/**
 * How many conversations remember their last author. One entry per
 * conversation, overwritten on every inbound message, so this is a bounded
 * map of "who spoke here last" -- never a transcript.
 */
const AUTHOR_LIMIT = 500;

/**
 * Keep only what identifies the speaker: no message text, no display extras.
 * A missing or malformed id drops the entry instead of storing a half record.
 */
function normalizeAuthor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const senderId = typeof value.senderId === 'string' ? value.senderId : '';
  if (!senderId) return null;
  const author = { senderId, isBot: value.isBot === true };
  if (typeof value.senderName === 'string' && value.senderName) author.senderName = value.senderName;
  if (typeof value.senderUsername === 'string' && value.senderUsername) author.senderUsername = value.senderUsername;
  if (typeof value.at === 'string' && value.at) author.at = value.at;
  return author;
}

function normalizeAuthors(value) {
  const authors = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return authors;
  const keys = Object.keys(value);
  for (const key of keys.slice(Math.max(0, keys.length - AUTHOR_LIMIT))) {
    if (typeof key !== 'string' || !key) continue;
    const author = normalizeAuthor(value[key]);
    if (author) authors[key] = author;
  }
  return authors;
}

const EMPTY_STATE = Object.freeze({ version: 1, sessions: {}, seenMessageIds: [], cursor: null });

/**
 * A message persisted when it enters a bridge's in-memory queue, so a restart
 * before its turn runs can replay it (submitted: false) or report it
 * (submitted: true, meaning the Harness inbox already owns it).
 *
 * Wired today by TextHarnessBridge (telegram, slack, discord, matrix,
 * whatsapp, email, imessage) and QqHarnessBridge. The channels that run their
 * own queue path (weixin, dingtalk, wecom, wecom-app, feishu) still need the
 * same treatment.
 */
function validPendingMessage(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && ['id', 'key', 'messageId', 'kind', 'text']
      .every((field) => typeof value[field] === 'string' && value[field]);
}

function normalizePendingMessage(value) {
  if (!validPendingMessage(value)) return null;
  const entry = {
    id: value.id,
    key: value.key,
    messageId: value.messageId,
    kind: value.kind,
    text: value.text,
    submitted: value.submitted === true,
  };
  if (typeof value.senderId === 'string' && value.senderId) entry.senderId = value.senderId;
  if (typeof value.createdAt === 'string' && value.createdAt) entry.createdAt = value.createdAt;
  if (value.target !== undefined) {
    try {
      entry.target = structuredClone(value.target);
    } catch {
      // A target that cannot be persisted is dropped; the entry still replays.
    }
  }
  return entry;
}

function normalizePendingMessages(value) {
  if (!Array.isArray(value)) return [];
  return value.map(normalizePendingMessage).filter(Boolean).slice(-PENDING_MESSAGE_LIMIT);
}

function normalizeState(value) {
  if (!value || typeof value !== 'object') return structuredClone(EMPTY_STATE);
  const sessions = {};
  if (value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)) {
    for (const [key, sessionId] of Object.entries(value.sessions)) {
      if (typeof key === 'string' && key && typeof sessionId === 'string' && sessionId) {
        sessions[key] = sessionId;
      }
    }
  }
  // Titles staged by `/new <标题>`: one entry per conversation, consumed by
  // the next new Session that conversation creates. Survives a restart like
  // the session mapping it complements.
  const pendingSessionTitles = {};
  if (value.pendingSessionTitles && typeof value.pendingSessionTitles === 'object'
    && !Array.isArray(value.pendingSessionTitles)) {
    for (const [key, title] of Object.entries(value.pendingSessionTitles)) {
      if (typeof key === 'string' && key && typeof title === 'string' && title) {
        pendingSessionTitles[key] = title;
      }
    }
  }
  // An empty queue leaves no key behind, so an untouched state file keeps the
  // shape earlier versions wrote.
  const pendingMessages = normalizePendingMessages(value.pendingMessages);
  // Authors are optional: a state file written before this field existed loads
  // unchanged and simply reports no author.
  const authors = normalizeAuthors(value.authors);
  const normalized = {
    version: 1,
    sessions,
    ...(Object.keys(pendingSessionTitles).length ? { pendingSessionTitles } : {}),
    ...(Object.keys(authors).length ? { authors } : {}),
    ...(pendingMessages.length ? { pendingMessages } : {}),
    ...(value.deferred ? { deferred: normalizeDeferredState(value.deferred) } : {}),
    seenMessageIds: Array.isArray(value.seenMessageIds)
      ? value.seenMessageIds.filter((id) => typeof id === 'string' && id).slice(-1_000)
      : [],
    cursor: Number.isSafeInteger(value.cursor) && value.cursor >= 0 ? value.cursor : null,
  };
  // Channel-specific extensions survive a reload; each is normalized by the
  // subclass that owns it (see extensionKeys()).
  for (const key of EXTENSION_KEYS) {
    if (Object.hasOwn(value, key)) normalized[key] = value[key];
  }
  return normalized;
}

export class ConversationStateStore {
  #path;
  #state = structuredClone(EMPTY_STATE);
  #writeQueue = Promise.resolve();
  #deferred = deferredStateAccess(() => this.#state, () => this.#persist());
  /** `seenMessageIds` 的 Set 索引视图（惰性构建，随数组替换重建）。 */
  #seenSet = null;
  #seenSource = null;
  /** 排队的尾写：{promise,resolve,reject}，同一轮里的后续变更共享它。 */
  #pendingWrite = null;
  /** 尾写的 setImmediate 句柄。 */
  #writeHandle = null;
  /** 在途真实写盘的个数（决定「立即写」还是「排队合并」）。 */
  #inFlight = 0;

  constructor(path) {
    this.#path = path;
  }

  /**
   * `seenMessageIds` 的 Set 索引。
   *
   * 用「数组身份」判定是否需要重建：`load()`/`remove()` 会整体换掉数组，此时
   * 索引一定失效；而 `markSeen`/`unmarkSeen` 自己同步维护 Set，所以内存里两者
   * 永远一致。落盘格式仍然是那个数组，不新增任何持久字段。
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
      this.#state = normalizeState(JSON.parse(await readFile(this.#path, 'utf8')));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.#state = structuredClone(EMPTY_STATE);
      await this.#persist();
    }
    return this;
  }

  deferredEntries() { return this.#deferred.entries(); }
  putDeferred(entry) { return this.#deferred.put(entry); }
  patchDeferred(id, patch) { return this.#deferred.patch(id, patch); }
  removeDeferred(id) { return this.#deferred.remove(id); }

  pendingMessages() {
    return structuredClone(this.#state.pendingMessages ?? []);
  }

  async putPendingMessage(entry) {
    const normalized = normalizePendingMessage({
      createdAt: new Date().toISOString(),
      ...entry,
    });
    if (!normalized) throw new TypeError('Invalid pending message entry');
    const list = this.#state.pendingMessages ??= [];
    const index = list.findIndex((candidate) => candidate.id === normalized.id);
    if (index < 0) list.push(normalized);
    else list[index] = normalized;
    if (list.length > PENDING_MESSAGE_LIMIT) {
      list.splice(0, list.length - PENDING_MESSAGE_LIMIT);
    }
    await this.#persist();
  }

  async patchPendingMessage(id, patch) {
    const current = (this.#state.pendingMessages ?? []).find((entry) => entry.id === id);
    if (!current) return null;
    const next = {
      ...current,
      ...patch,
      id: current.id,
      key: current.key,
      messageId: current.messageId,
      kind: current.kind,
      text: current.text,
    };
    await this.putPendingMessage(next);
    return normalizePendingMessage(next);
  }

  async removePendingMessage(id) {
    const list = this.#state.pendingMessages ?? [];
    const next = list.filter((entry) => entry.id !== id);
    if (next.length === list.length) return;
    if (next.length) this.#state.pendingMessages = next;
    else delete this.#state.pendingMessages;
    await this.#persist();
  }

  sessionFor(key) {
    return this.#state.sessions[key] ?? null;
  }

  /** The last speaker of a conversation, or null when none was recorded. */
  authorFor(key) {
    const author = this.#state.authors?.[key];
    return author ? structuredClone(author) : null;
  }

  /**
   * Remember who last spoke in a conversation. Persisted so the answer survives
   * a restart; overwritten on every inbound message and bounded by AUTHOR_LIMIT.
   */
  async rememberAuthor(key, value) {
    const author = normalizeAuthor({ at: new Date().toISOString(), ...value });
    if (typeof key !== 'string' || !key || !author) return null;
    const authors = this.#state.authors ??= {};
    delete authors[key];
    authors[key] = author;
    const keys = Object.keys(authors);
    if (keys.length > AUTHOR_LIMIT) {
      for (const stale of keys.slice(0, keys.length - AUTHOR_LIMIT)) delete authors[stale];
    }
    await this.#persist();
    return structuredClone(author);
  }

  async setSession(key, sessionId) {
    this.#state.sessions[key] = sessionId;
    await this.#persist();
  }

  /** The `/new <标题>` title waiting to name this conversation's next new Session. */
  pendingSessionTitle(key) {
    return this.#state.pendingSessionTitles?.[key] ?? null;
  }

  /**
   * Stage the title `/new <标题>` promised: the next new Session this
   * conversation creates is renamed to it. Persisted so the promise survives
   * a restart; one entry per conversation, overwritten by a later /new.
   */
  async setPendingSessionTitle(key, title) {
    if (typeof key !== 'string' || !key || typeof title !== 'string' || !title) {
      throw new TypeError('Invalid pending session title');
    }
    const titles = this.#state.pendingSessionTitles ??= {};
    titles[key] = title;
    await this.#persist();
  }

  /** Consume the staged title once a creation applied it. */
  async clearPendingSessionTitle(key) {
    const titles = this.#state.pendingSessionTitles;
    if (!titles || !Object.hasOwn(titles, key)) return;
    delete titles[key];
    if (!Object.keys(titles).length) delete this.#state.pendingSessionTitles;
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
   * 这条消息处理过吗。走 Set（O(1)）：去重列表最长 1000 条，而轮询类渠道每条
   * 入站都要问一次，原来的 Array.includes 最坏是 1000 次字符串比较。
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
    if (this.#state.seenMessageIds.length > 1_000) {
      // 淘汰与数组同步：被挤出去的 id 必须同时从 Set 删掉，否则会出现「内存在
      // 集合里、落盘数组里没有」的 id，重启后重新被处理（重复回复）。
      const dropped = this.#state.seenMessageIds.splice(
        0, this.#state.seenMessageIds.length - 1_000,
      );
      for (const id of dropped) seen.delete(id);
    }
    await this.#persist();
  }

  /**
   * Take back a `markSeen` whose delivery never happened.
   *
   * `markSeen` means "this message was handled". A turn that failed before
   * producing anything is not handled, so keeping the mark makes the id a
   * permanent tombstone: every later poll short-circuits on `hasSeen` and the
   * mail is never retried. The bridge calls this to separate "attempted" from
   * "done". A message that already succeeded is never unmarked.
   */
  async unmarkSeen(messageId) {
    const index = this.#state.seenMessageIds.indexOf(messageId);
    if (index === -1) return false;
    this.#state.seenMessageIds.splice(index, 1);
    this.#seenIndex().delete(messageId);
    await this.#persist();
    return true;
  }

  cursor() {
    return this.#state.cursor;
  }

  async setCursor(cursor) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new TypeError('Invalid update cursor');
    this.#state.cursor = cursor;
    await this.#persist();
  }

  snapshot() {
    return structuredClone(this.#state);
  }

  /**
   * Live view of the private state for subclasses that persist their own keys.
   * Returns the real object (not a clone) so an extension can be written in
   * place; call persist() afterwards.
   */
  extensionState() {
    return this.#state;
  }

  /** Flush the current state to disk after an extension write. */
  persist() {
    return this.#persist();
  }

  /**
   * 立即落盘并等待（关闭/退出路径用）。带上排队里还没写的改动。
   */
  flush() {
    return this.#persist({ immediate: true });
  }

  async remove() {
    try {
      await unlink(this.#path);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    this.#state = structuredClone(EMPTY_STATE);
  }

  /**
   * 落盘（同一轮事件循环内合并，见文件头的 PERSIST 说明）。
   *
   * 为什么合并：整份状态被 `JSON.stringify` + tmp + rename 全量重写，而一条入站
   * 消息常常连着改好几处（markSeen → rememberAuthor → setSession → putDeferred），
   * 每处一次全量写就是同一个文件的 4 次重写。
   *
   * 语义保证（保住所有既有 await 用法）：
   *   - 每次调用返回的 Promise 都等到「包含自己这次改动」的那次真实写盘完成；
   *   - 没有在途写时立即写（单次变更和改造前一样快，await 之后立刻读文件仍读得到）；
   *   - 有在途写时这一轮里的后续变更合并进一次尾写，多个等待者共享它；
   *   - `immediate: true`（flush/close）跳过排队立即写。
   */
  async #persist({ immediate = false } = {}) {
    if (immediate) {
      // flush/close：把排队的改动并进这一次真实写盘。已经在等的调用方必须一起
      // 被这次写盘落定（它们的改动就在这份快照里），绝不能让 Promise 悬空。
      if (this.#writeHandle !== null) {
        clearImmediate(this.#writeHandle);
        this.#writeHandle = null;
      }
      const deferred = this.#pendingWrite;
      this.#pendingWrite = null;
      const task = this.#writeNow();
      if (deferred) task.then(deferred.resolve, deferred.reject);
      return task;
    }
    // 已经排队的尾写：所有等待者共享同一次写盘。
    if (this.#pendingWrite !== null) return this.#pendingWrite.promise;
    // 没有在途写：立即写（单次变更与改造前一样快）。
    if (this.#inFlight === 0) return this.#writeNow();
    // 有在途写：排一次尾写，把这一轮里后续的全部改动一起写掉。
    const deferred = Promise.withResolvers();
    this.#pendingWrite = deferred;
    // 刻意**不** unref：这个句柄背后有调用方在 await 自己的写盘，unref 之后一旦
    // 事件循环里没有别的句柄（短命进程/纯状态用例），循环会先退出、写入永远不
    // 落定。它只存在到下一个 check 阶段，对宿主退出没有影响。
    this.#writeHandle = setImmediate(() => {
      this.#writeHandle = null;
      this.#pendingWrite = null;
      this.#writeNow().then(deferred.resolve, deferred.reject);
    });
    return deferred.promise;
  }

  /** 真正落盘一次：快照在写盘这一刻取，所以一定包含之前的所有内存改动。 */
  #writeNow() {
    const snapshot = `${JSON.stringify(this.#state, null, 2)}\n`;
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
