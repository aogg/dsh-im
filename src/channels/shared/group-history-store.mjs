import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { stageInboundFiles } from './inbound-file.mjs';

export const GROUP_HISTORY_CHANNELS = Object.freeze(['whatsapp', 'feishu', 'telegram', 'discord', 'slack', 'qq']);
export const DEFAULT_GROUP_HISTORY_DAYS = 14;
const DAY = 86_400_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

function untilAbort(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function normalizeGroupHistoryDays(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
  const days = Number(value);
  return Number.isSafeInteger(days) && days > 0 && Number.isSafeInteger(days * DAY) ? days : null;
}

function invalid(message) { return Object.assign(new Error(message), { code: 'group-history-invalid' }); }
function text(value, max = 512) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function timestamp(value, fallback) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function attachmentView(row) {
  return { id: row.id, messageId: row.message_id, name: row.name, mimeType: row.mime_type,
    sizeBytes: row.size_bytes, status: row.status, error: row.last_error || null };
}

/** 群身份缓存键：渠道 + 平台作用域 + 平台群 id（与 UNIQUE 约束同口径）。 */
function groupKeyOf(channel, scope, platformGroupId) {
  return `${channel}\u0000${scope}\u0000${platformGroupId}`;
}

/** A single group-owned archive. Bot credentials and AI session ownership never enter this database. */
export class GroupHistoryStore {
  #root;
  #db;
  #ready;
  #days = DEFAULT_GROUP_HISTORY_DAYS;
  #settingsError = null;
  #maintenance = Promise.resolve();
  #now;
  #logger;
  #timer;
  #closing = false;
  #jobs = new Map();
  #active = new Map();
  #idle = [];
  #sweep;
  #maxFileBytes;
  #downloadTimeoutMs;
  #copyService;
  #close;
  /**
   * 群身份缓存：`channel\0scope\0platformGroupId` → `{ id, name, capability, dirty }`。
   * 载入时用一次 SELECT 建好，之后归并在内存里做（入站路径不再查库拿 group 行）。
   */
  #groups = new Map();
  /** 已落盘的群身份键（判定「这条群身份是否需要 INSERT」）。 */
  #knownGroups = new Set();
  /** 入站待写队列：一条群消息一个写入描述，微批合并成一次事务。 */
  #pending = [];
  /** 排队/进行中的批量写：setImmediate 合并同一轮的多次 capture。 */
  #flushHandle = null;
  #flushChain = Promise.resolve();
  #flushFailures = 0;
  /** 只读诊断计数（测试用来证明「入站没阻塞」且「确实合并成了一次写」）。 */
  #stats = { captured: 0, flushes: 0, written: 0, droppedBatches: 0 };

  constructor(root, { now = Date.now, logger = console, maxFileBytes = MAX_FILE_BYTES, downloadTimeoutMs = 60_000, copyService } = {}) {
    this.#root = resolve(root);
    this.#now = now;
    this.#logger = logger;
    this.#maxFileBytes = maxFileBytes;
    this.#downloadTimeoutMs = downloadTimeoutMs;
    this.#copyService = copyService;
  }

  get root() { return this.#root; }
  ready() { return this.#ready ??= this.#load(); }
  cutoff() { return this.#now() - this.#days * DAY; }

  async #load() {
    await mkdir(join(this.#root, 'group-files'), { recursive: true, mode: 0o700 });
    try {
      const data = JSON.parse(await readFile(join(this.#root, 'general-settings.json'), 'utf8'));
      const days = normalizeGroupHistoryDays(data.groupHistoryRetentionDays);
      if (data.version !== 1 || days === null) throw invalid('群记录设置损坏，请重新保存保留天数。');
      this.#days = days;
    } catch (error) {
      if (error.code !== 'ENOENT') this.#settingsError = '群记录设置无法读取，已暂停自动清理，请重新保存保留天数。';
    }
    const path = join(this.#root, 'group-history.sqlite');
    this.#db = new DatabaseSync(path);
    await chmod(path, 0o600);
    this.#db.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY, channel TEXT NOT NULL, platform_scope TEXT NOT NULL DEFAULT '',
        platform_group_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
        recording_started_at INTEGER, last_received_at INTEGER, capability TEXT NOT NULL DEFAULT '',
        UNIQUE(channel, platform_scope, platform_group_id));
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), platform_message_id TEXT NOT NULL,
        sender_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '', sent_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
        thread_id TEXT, reply_to_message_id TEXT, UNIQUE(group_id, platform_message_id));
      CREATE INDEX IF NOT EXISTS messages_group_time ON messages(group_id, sent_at, id);
      CREATE INDEX IF NOT EXISTS messages_expiry ON messages(sent_at);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        source_attachment_key TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
        size_bytes INTEGER, relative_path TEXT, status TEXT NOT NULL, last_error TEXT NOT NULL DEFAULT '',
        UNIQUE(message_id, source_attachment_key));`);
    this.#db.prepare("UPDATE attachments SET status = 'unavailable', last_error = ? WHERE status = 'pending'")
      .run('下载被重启中断，原文件尚未保存。');
    // Only our fixed-depth partial files are removed; ready files remain untouched.
    for (const group of await readdir(join(this.#root, 'group-files'), { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const groupPath = join(this.#root, 'group-files', group.name);
      for (const message of await readdir(groupPath, { withFileTypes: true })) {
        if (!message.isDirectory()) continue;
        const messagePath = join(groupPath, message.name);
        for (const file of await readdir(messagePath, { withFileTypes: true })) {
          if (file.isFile() && file.name.endsWith('.part')) await rm(join(messagePath, file.name), { force: true });
        }
      }
    }
    // 群身份缓存：一次 SELECT 建好，入站路径之后不再查库拿 group 行。
    for (const row of this.#db.prepare('SELECT id, channel, platform_scope, platform_group_id, name, capability FROM groups').all()) {
      const key = groupKeyOf(row.channel, row.platform_scope, row.platform_group_id);
      this.#knownGroups.add(key);
      this.#groups.set(key, {
        id: row.id,
        // 完整身份字段必须一起缓存：批量写里的 INSERT/UPDATE 要按它们落库。
        channel: row.channel,
        scope: row.platform_scope,
        platformGroupId: row.platform_group_id,
        name: typeof row.name === 'string' ? row.name : '',
        capability: typeof row.capability === 'string' ? row.capability : '',
        // 库里已经有的群身份：不需要再 INSERT。
        known: true,
        dirty: false,
      });
    }
    return this;
  }

  async start() {
    await this.ready();
    if (this.#timer || this.#closing) return;
    await this.sweep();
    if (this.#closing) return;
    this.#timer = setInterval(() => void this.sweep().catch((error) => this.#warn(error)), 3_600_000);
    this.#timer.unref?.();
  }

  #warn(error) { this.#logger.warn?.('[dsh-im] group history:', error?.message ?? 'operation failed'); }

  /**
   * 只读诊断（纯取值、不触发任何写）：待写条数、合并写次数、已写入条数、
   * 因连续失败被丢弃的批次数。给测试证明「入站 capture 不阻塞」与「微批合并」。
   */
  writeStats() {
    return { ...this.#stats, pendingWrites: this.#pending.length };
  }

  async settings() {
    await this.ready();
    return { groupHistoryRetentionDays: this.#days, ...(this.#settingsError ? { error: this.#settingsError } : {}) };
  }

  setRetentionDays(value) {
    const days = normalizeGroupHistoryDays(value);
    if (days === null) return Promise.reject(invalid('保留天数必须为正整数。'));
    const write = this.#maintenance.catch(() => {}).then(async () => {
      await this.ready();
      const path = join(this.#root, 'general-settings.json');
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify({ version: 1, groupHistoryRetentionDays: days }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
      this.#days = days;
      this.#settingsError = null;
      void this.sweep().catch((error) => this.#warn(error));
      return this.settings();
    });
    this.#maintenance = write;
    return write;
  }

  /**
   * 记录一条群消息（入站关键路径）。
   *
   * 这条方法**不再碰数据库**：群身份从内存缓存取（载入时一次 SELECT 建好），
   * 消息/附件/群计时的写入进内存队列，由 setImmediate 微批合并成一次事务。
   * 为什么必须这样：原来每条群消息都在入站 await 链上做一次同步 SQLite 事务
   * （node:sqlite 的 DatabaseSync 是同步 API），群消息一密集就整段堵住事件循环。
   * 代价是「capture 返回 ≠ 已落盘」——所有读取路径（query/listGroups/
   * materialize/sweep/close）都会先 flush 队列，所以读方一定读到自己刚写的。
   */
  async capture(entry) {
    await this.ready();
    if (this.#closing || !entry || !GROUP_HISTORY_CHANNELS.includes(entry.channel)) return null;
    const platformGroupId = text(entry.groupId);
    if (!platformGroupId) return null;
    const scope = text(entry.scope);
    const group = this.#groupFor(entry.channel, scope, platformGroupId, entry);
    // groupId 用 getter 取当前值：批量写可能把内存里预分配的 id 校正成库里真实的
    // id（外部写入过同一个群身份时），context 要跟着反映真实 id。
    const context = Object.freeze({ store: this, get groupId() { return group.id; } });
    // 群身份本身要落库（首次登记，或名字/能力有变化）：即使这条消息随后被跳过
    // （过期/没 id/设置读不出来），「这个群被记录过」这件事也不能丢。
    if (!group.known || group.dirty) {
      this.#pending.push({ group, entry: null });
      this.#scheduleFlush();
    }
    // Older databases may retain an enabled column. It no longer gates
    // recording: every group delivered by the platform is recorded by default.
    if (this.#settingsError) return context;
    const messageId = text(entry.messageId, 2048);
    if (!messageId || !entry.senderId) return context;
    const now = this.#now();
    const sentAt = timestamp(entry.sentAt, now);
    if (sentAt < this.cutoff()) return context;
    // 核心逻辑：只入内存队列 + 排一次批量写（不 await、不做同步 IO）。
    this.#pending.push({ group, entry, messageId, sentAt, now });
    this.#stats.captured += 1;
    this.#scheduleFlush();
    return context;
  }

  /** 取（必要时登记）内存里的群身份；名字/能力变化只标脏，等批量写统一落库。 */
  #groupFor(channel, scope, platformGroupId, entry) {
    const key = groupKeyOf(channel, scope, platformGroupId);
    const name = text(entry.groupName);
    const capability = text(entry.capability, 1000);
    let group = this.#groups.get(key);
    if (!group) {
      group = {
        id: randomUUID(),
        channel,
        scope,
        platformGroupId,
        name,
        capability,
        // 是否已落库：载入时已有的群身份不用再 INSERT。
        known: this.#knownGroups.has(key),
        dirty: true,
      };
      this.#groups.set(key, group);
      return group;
    }
    if (name && name !== group.name) { group.name = name; group.dirty = true; }
    if (capability && capability !== group.capability) { group.capability = capability; group.dirty = true; }
    return group;
  }

  /** 排一次批量写（setImmediate 合并同一轮事件循环里的全部 capture）。 */
  #scheduleFlush() {
    if (this.#flushHandle !== null || this.#pending.length === 0 || !this.#db) return;
    this.#flushHandle = setImmediate(() => {
      this.#flushHandle = null;
      this.#flushChain = this.#flushChain.then(() => this.#flushBatch());
    });
    this.#flushHandle.unref?.();
  }

  /**
   * 立即把队列写掉并等它落盘。所有读取路径与关闭路径都先调它，保证「读到自己
   * 刚写的」。失败会重排最多 3 次，仍失败则记一条 error 并丢弃该批（明确降级，
   * 不静默吞掉：日志里带批次大小）。
   */
  async flushPendingWrites() {
    if (this.#flushHandle !== null) {
      clearImmediate(this.#flushHandle);
      this.#flushHandle = null;
    }
    for (let attempt = 0; attempt < 3 && this.#pending.length > 0 && this.#db; attempt += 1) {
      this.#flushChain = this.#flushChain.then(() => this.#flushBatch());
      await this.#flushChain.catch(() => undefined);
      if (this.#pending.length === 0) break;
    }
    await this.#flushChain.catch(() => undefined);
  }

  /**
   * 一次事务写完整批：群身份 upsert/更新 → 消息 upsert → 附件 upsert → 群计时。
   * 事务内没有任何 await（DatabaseSync 是同步 API），中途不会插入别的写。
   */
  async #flushBatch() {
    // 注意：这里不看 #closing——关闭路径（close）恰恰要靠这一次 flush 把入站队列
    // 写掉，再关库；capture 在 #closing 之后已经不会再入队了。
    if (this.#pending.length === 0 || !this.#db) return;
    const batch = this.#pending.splice(0);
    const queued = [];
    try {
      this.#db.exec('BEGIN');
      for (const job of batch) {
        const { group, entry, messageId, sentAt, now } = job;
        // 群身份：第一次落库用 INSERT OR IGNORE + 回读真实 id（外部写入过同一个
        // 群身份时，库里已有的行优先，内存 id 跟着校正）；之后只更新变化过的字段。
        if (!group.known) {
          this.#db.prepare(`INSERT INTO groups(id, channel, platform_scope, platform_group_id, name, capability)
            VALUES(?,?,?,?,?,?) ON CONFLICT(channel, platform_scope, platform_group_id) DO NOTHING`)
            .run(group.id, group.channel, group.scope, group.platformGroupId, group.name, group.capability);
          const row = this.#db.prepare('SELECT id FROM groups WHERE channel = ? AND platform_scope = ? AND platform_group_id = ?')
            .get(group.channel, group.scope, group.platformGroupId);
          if (row && row.id !== group.id) group.id = row.id;
          group.known = true;
          group.dirty = false;
          group.name = group.name || '';
        } else if (group.dirty) {
          this.#db.prepare('UPDATE groups SET name = ?, capability = ? WHERE id = ?')
            .run(group.name, group.capability, group.id);
          group.dirty = false;
        }
        // 只登记群身份的条目（消息被跳过时）：群 upsert 完成即结束。
        if (!entry) continue;
        this.#db.prepare(`INSERT INTO messages(id,group_id,platform_message_id,sender_id,sender_name,sent_at,received_at,type,text,thread_id,reply_to_message_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(group_id,platform_message_id) DO NOTHING`)
          .run(randomUUID(), group.id, messageId, text(entry.senderId), text(entry.senderName), sentAt, now,
            text(entry.type) || 'text', typeof entry.text === 'string' ? entry.text : '', text(entry.threadId) || null, text(entry.replyToMessageId, 2048) || null);
        const message = this.#db.prepare('SELECT id FROM messages WHERE group_id = ? AND platform_message_id = ?').get(group.id, messageId);
        if (!message) continue;
        // Repeated delivery may carry metadata missing from the first event.
        for (const [index, source] of (entry.attachments ?? []).entries()) {
          const key = text(source.key) || String(index);
          const size = Number.isSafeInteger(source.size) && source.size >= 0 ? source.size : null;
          this.#db.prepare(`INSERT INTO attachments(id,message_id,source_attachment_key,name,mime_type,size_bytes,status)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(message_id,source_attachment_key) DO NOTHING`)
            .run(randomUUID(), message.id, key, text(source.name) || `file-${index + 1}`, text(source.mediaType) || 'application/octet-stream', size, 'pending');
          const attachment = this.#db.prepare('SELECT * FROM attachments WHERE message_id = ? AND source_attachment_key = ?').get(message.id, key);
          if (attachment.status !== 'ready' && !this.#jobs.has(attachment.id) && !this.#active.has(attachment.id)) {
            queued.push({ attachment, source, groupId: group.id, messageId: message.id });
          }
        }
        this.#db.prepare('UPDATE groups SET last_received_at = ?, recording_started_at = coalesce(recording_started_at, ?) WHERE id = ?')
          .run(now, now, group.id);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch (rollbackError) { this.#warn(rollbackError); }
      this.#flushFailures += 1;
      if (this.#flushFailures <= 3) {
        // 明确降级的第一档：整批放回队首，稍后重试（不静默丢消息）。
        this.#pending.unshift(...batch);
        this.#logger.warn?.('[dsh-im][群记录][批量写入] retry scheduled'
          + ` batch=${batch.length} attempt=${this.#flushFailures}`
          + ` error=${error?.code ?? error?.name ?? error?.message ?? 'unknown-error'}`);
        return;
      }
      // 明确降级的第二档：连续失败超过 3 次，丢弃该批并记 error（不静默吞）。
      this.#stats.droppedBatches += 1;
      this.#logger.error?.('[dsh-im][群记录][批量写入] batch dropped'
        + ` batch=${batch.length} failures=${this.#flushFailures}`
        + ` error=${error?.code ?? error?.name ?? error?.message ?? 'unknown-error'}`);
      return;
    }
    this.#flushFailures = 0;
    this.#stats.flushes += 1;
    this.#stats.written += batch.length;
    for (const job of queued) this.#jobs.set(job.attachment.id, job);
    this.#pump();
  }

  #pump() {
    while (this.#active.size < 2 && this.#jobs.size) {
      const [id, job] = this.#jobs.entries().next().value;
      this.#jobs.delete(id);
      const task = this.#download(job).catch((error) => this.#warn(error)).finally(() => {
        this.#active.delete(id);
        this.#pump();
      });
      this.#active.set(id, task);
    }
    if (!this.#active.size && !this.#jobs.size) for (const done of this.#idle.splice(0)) done();
  }

  async #download({ attachment, source, groupId, messageId }) {
    const relativePath = join('group-files', groupId, messageId, attachment.id);
    const path = join(this.#root, relativePath);
    const temporary = `${path}.part`;
    let handle;
    let iterator;
    try {
      if (typeof source.load !== 'function') throw invalid('平台没有提供可下载的文件。');
      if (attachment.size_bytes > this.#maxFileBytes) throw invalid('文件超过群文件保存大小上限。');
      this.#db.prepare("UPDATE attachments SET status = 'pending', last_error = '' WHERE id = ?").run(attachment.id);
      const signal = AbortSignal.timeout(this.#downloadTimeoutMs);
      const loaded = await untilAbort(source.load({ signal, maxBytes: this.#maxFileBytes }), signal);
      const value = Buffer.isBuffer(loaded) || loaded instanceof Uint8Array
        ? loaded : loaded?.stream ?? loaded?.data ?? loaded?.buffer ?? loaded;
      const stream = Buffer.isBuffer(value) || value instanceof Uint8Array ? [value] : value;
      if (!stream || !(Symbol.asyncIterator in Object(stream) || Symbol.iterator in Object(stream))) throw invalid('文件下载未返回内容。');
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      handle = await open(temporary, 'w', 0o600);
      let size = 0;
      iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]();
      while (true) {
        const { value: chunk, done } = await untilAbort(iterator.next(), signal);
        if (done) break;
        signal.throwIfAborted();
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > this.#maxFileBytes) throw invalid('文件超过群文件保存大小上限。');
        await handle.writeFile(bytes);
      }
      await handle.close(); handle = null;
      const message = this.#db.prepare('SELECT sent_at FROM messages WHERE id = ?').get(messageId);
      if (!message || message.sent_at < this.cutoff()) throw invalid('消息已过期，未保存文件。');
      await rename(temporary, path);
      this.#db.prepare("UPDATE attachments SET status = 'ready', relative_path = ?, size_bytes = ?, last_error = '' WHERE id = ?")
        .run(relativePath, size, attachment.id);
    } catch (error) {
      // A provider that ignores abort must not hold a download slot forever.
      try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch {}
      await handle?.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
      this.#db.prepare("UPDATE attachments SET status = ?, last_error = ? WHERE id = ?")
        .run(error.code === 'group-history-invalid' ? 'unavailable' : 'failed',
          error.code === 'group-history-invalid' ? error.message : '文件下载失败或链接已过期。', attachment.id);
    }
  }

  /**
   * 等到「已入队的东西全部处理完」：先把入站队列写掉（附件下载任务是在写盘时
   * 才登记的），再等下载任务收敛。改造前 capture 是同步写盘，所以 idle() 只需
   * 等下载；现在必须先把队列 flush 掉，否则 idle() 会在附件还没开始下载时就返回。
   */
  async idle() {
    await this.flushPendingWrites();
    if (this.#active.size || this.#jobs.size) {
      await new Promise((done) => this.#idle.push(done));
    }
  }

  async query(groupId, { kind = 'messages', from, to, keyword = '', cursor, limit = 100 } = {}) {
    await this.ready();
    // 读取前先把入站队列写掉：调用方必须读到自己刚写的消息。
    await this.flushPendingWrites();
    if (this.#settingsError) throw invalid(this.#settingsError);
    const group = this.#db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
    if (!group) throw invalid('当前群没有已保存记录。');
    if (!['messages', 'files'].includes(kind)) throw invalid('查询类型无效。');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('每页条数必须为 1–100。');
    const lower = Math.max(this.cutoff(), from === undefined ? this.cutoff() : timestamp(from, NaN));
    const upper = to === undefined ? this.#now() : timestamp(to, NaN);
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper) throw invalid('时间范围无效。');
    let after = [lower, ''];
    if (cursor) {
      try {
        const data = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (data.groupId !== groupId || data.kind !== kind || !Number.isSafeInteger(data.time) || typeof data.id !== 'string') throw new Error();
        after = [data.time, data.id];
      } catch { throw invalid('分页游标无效。'); }
    }
    const table = kind === 'files' ? 'attachments a JOIN messages m ON m.id = a.message_id' : 'messages m';
    const id = kind === 'files' ? 'a.id' : 'm.id';
    const content = kind === 'files' ? 'a.name' : 'm.text';
    const fields = kind === 'files' ? 'a.*, m.sent_at' : 'm.*';
    const rows = this.#db.prepare(`SELECT ${fields} FROM ${table} WHERE m.group_id = ? AND m.sent_at >= ? AND m.sent_at <= ?
      AND (m.sent_at > ? OR (m.sent_at = ? AND ${id} > ?)) AND instr(lower(${content}), lower(?)) > 0
      ORDER BY m.sent_at, ${id} LIMIT ?`).all(groupId, lower, upper, after[0], after[0], after[1], text(keyword), limit + 1);
    const items = []; let bytes = 0; let last;
    for (const row of rows.slice(0, limit)) {
      let item;
      if (kind === 'files') item = { ...attachmentView(row), sentAt: row.sent_at };
      else item = { id: row.id, senderId: row.sender_id, senderName: row.sender_name,
        sentAt: row.sent_at, type: row.type, text: row.text.slice(0, 8000), textTruncated: row.text.length > 8000,
        threadId: row.thread_id, replyToMessageId: row.reply_to_message_id,
        attachments: this.#db.prepare('SELECT * FROM attachments WHERE message_id = ? ORDER BY source_attachment_key LIMIT 11').all(row.id).map(attachmentView) };
      if (item.attachments?.length > 10) { item.attachments.pop(); item.attachmentsTruncated = true; }
      // Bound even the first item, including UTF-8 text and many attachment names.
      while (Buffer.byteLength(JSON.stringify(item)) > 20_000) {
        if (item.attachments?.length) { item.attachments.pop(); item.attachmentsTruncated = true; }
        else { item.text = item.text.slice(0, Math.floor(item.text.length / 2)); item.textTruncated = true; }
      }
      const length = Buffer.byteLength(JSON.stringify(item));
      if (items.length && bytes + length > 20_000) break;
      items.push(item); bytes += length; last = row;
    }
    return { groupName: group.name || group.platform_group_id, retentionDays: this.#days,
      recordingStartedAt: group.recording_started_at, from: lower, to: upper, items,
      nextCursor: last && rows.length > items.length ? Buffer.from(JSON.stringify({ groupId, kind, time: last.sent_at, id: last.id })).toString('base64url') : null,
      coverage: 'Only messages actually received by this plugin; not complete platform history.' };
  }

  /**
   * Groups this channel has archived, newest activity first.
   *
   * Used by channel settings that are scoped per chat (Telegram's per-group
   * reply rules) so the panel can offer real chat IDs with their titles.
   */
  async listGroups({ channel } = {}) {
    await this.ready();
    // 群列表来自库里：同样先 flush，保证刚建的群立刻出现在列表里。
    await this.flushPendingWrites();
    if (!GROUP_HISTORY_CHANNELS.includes(channel)) return [];
    const rows = this.#db.prepare(`SELECT g.platform_group_id AS chat_id, g.name AS title,
        g.last_received_at AS last_received_at, g.capability AS capability,
        (SELECT m.sender_name FROM messages m WHERE m.group_id = g.id
          ORDER BY m.sent_at DESC, m.received_at DESC LIMIT 1) AS last_sender_name
      FROM groups g WHERE g.channel = ? ORDER BY coalesce(g.last_received_at, 0) DESC`).all(channel);
    return rows.map((row) => ({
      chatId: String(row.chat_id),
      title: typeof row.title === 'string' && row.title ? row.title : null,
      // The archive stores no chat type; the platform reported a group.
      type: null,
      lastSeenAt: Number.isSafeInteger(row.last_received_at) && row.last_received_at > 0
        ? new Date(row.last_received_at).toISOString() : null,
      lastSenderName: typeof row.last_sender_name === 'string' && row.last_sender_name
        ? row.last_sender_name : null,
    }));
  }

  async materialize(groupId, attachmentId, workspace) {
    await this.ready();
    // 附件行可能还在入站队列里：先 flush 才能按 id 查到。
    await this.flushPendingWrites();
    if (this.#settingsError) throw invalid(this.#settingsError);
    const row = this.#db.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id
      WHERE a.id = ? AND m.group_id = ? AND m.sent_at >= ?`).get(attachmentId, groupId, this.cutoff());
    if (!row || row.status !== 'ready' || !row.relative_path) throw invalid('该文件不属于当前群、已过期或尚未下载成功。');
    if (typeof workspace !== 'string' || !workspace) throw invalid('当前会话没有可用的文件目录。');
    const staged = await stageInboundFiles({ files: [{ name: row.name, mediaType: row.mime_type,
      load: () => ({ stream: createReadStream(join(this.#root, row.relative_path)) }),
    }] }, { workspace, retention: this.#copyService?.stagingRetention() ?? 'turn',
      onStagedDirectory: this.#copyService ? (directory) => this.#copyService.trackDirectory(directory) : null });
    const tracked = this.#copyService?.trackStaged(staged) ?? staged;
    return { ...attachmentView(row), path: resolve(workspace, staged.files[0].path), cleanup: () => tracked.cleanup(),
      note: 'Session copy. Read this file to inspect its contents; the shared original is unchanged.' };
  }

  sweep() {
    if (this.#sweep) return this.#sweep;
    this.#sweep = this.#maintenance.catch(() => {}).then(() => this.#sweepExpired()).finally(() => { this.#sweep = null; });
    this.#maintenance = this.#sweep;
    return this.#sweep;
  }

  async #sweepExpired() {
    await this.ready();
    // 清理前先落盘入站队列：过期判定要看到最新写入的行。
    await this.flushPendingWrites();
    if (this.#settingsError) return { deletedMessages: 0, error: this.#settingsError };
    let deletedMessages = 0;
    const cutoff = this.cutoff();
    let after = [0, ''];
    while (true) {
      const rows = this.#db.prepare(`SELECT id,group_id,sent_at FROM messages WHERE sent_at < ?
        AND (sent_at > ? OR (sent_at = ? AND id > ?)) ORDER BY sent_at,id LIMIT 500`).all(cutoff, after[0], after[0], after[1]);
      if (!rows.length) break;
      for (const message of rows) {
        after = [message.sent_at, message.id];
        const attachments = this.#db.prepare('SELECT id FROM attachments WHERE message_id = ?').all(message.id);
        if (attachments.some((item) => this.#active.has(item.id))) continue;
        for (const item of attachments) this.#jobs.delete(item.id);
        try {
          await rm(join(this.#root, 'group-files', message.group_id, message.id), { recursive: true, force: true });
          this.#db.prepare('DELETE FROM messages WHERE id = ? AND sent_at < ?').run(message.id, cutoff);
          deletedMessages += 1;
        } catch (error) { this.#warn(error); }
      }
    }
    return { deletedMessages };
  }

  close() { return this.#close ??= this.#shutdown(); }

  async #shutdown() {
    this.#closing = true;
    clearInterval(this.#timer);
    if (!this.#ready) return;
    await this.ready();
    await this.#maintenance.catch(() => {});
    // 关闭前把入站队列写掉，否则最后一批群消息会随进程消失。
    await this.flushPendingWrites();
    await this.idle();
    await this.#sweep;
    this.#db.close();
  }
}
