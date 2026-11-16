import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 会话通知话题档案的保留上限：内存 Map 与档案同限，插入序先入先出淘汰。 */
export const SESSION_NOTICE_TOPIC_STORE_LIMIT = 2_000;
const FLUSH_DEBOUNCE_MS = 500;
const STORE_VERSION = 1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 「Session id → 会话通知聚合话题」的磁盘存档（`$DSH_HOME/integrations/dsh-im/
 * session-notice-topics.json`）。非 IM 创建的会话没有来源聊天，事件通知散落在
 * 工作区主 feed；本档案记下为该会话合成的托管话题来源（managed topic 的根消息
 * id），让 deliveryService 在会话后续事件（超时/提问/完成等）里把它当成来源
 * 回投进同一话题。数据只需在重启后恢复「这个会话已经有一个通知话题」，是纯
 * 路由信息，任何读损伤都降级为空档案，绝不拖垮插件启动或通知链路。
 *
 * 写入沿用 first-prompt-store 的「脏标记 + debounce 合并写 + 临时文件 wx/0600
 * + rename（目录 0700）」写法：本存档自己持有 Map，`set()` 更新后标脏，
 * debounce 窗口内的多次写入合并为一次全量原子落盘；写盘异步且串行化，两次写
 * 永不交错各自的临时文件。加载同步一次性读（存档上限 2000 条）。
 */
export function createSessionNoticeTopicStore({
  file, logger = console, limit = SESSION_NOTICE_TOPIC_STORE_LIMIT,
} = {}) {
  if (typeof file !== 'string' || !file) {
    throw new TypeError('The session notice topic store needs a storage file path');
  }
  const entries = new Map();
  let dirty = false;
  let closed = false;
  let flushTimer;
  // 串行化：两次落盘永不交错各自的临时文件；一次写失败只 warn 一条，下一
  // 次排程重写全量快照。
  let writing = Promise.resolve();

  const warn = (error) => {
    logger?.warn?.(`[dsh-im][通知话题存档] store io failed file=${file}: ${error?.message ?? error}`);
  };

  /** 单条记录形状校验：只接受能还原成来源回投目标的完整记录。 */
  const validEntry = (value) => {
    if (!isRecord(value)) return false;
    if (typeof value.botId !== 'string' || !value.botId) return false;
    if (typeof value.channel !== 'string' || !value.channel) return false;
    const topic = value.originTopic;
    if (!isRecord(topic) || typeof topic.conversationKey !== 'string'
      || !topic.conversationKey) return false;
    if (topic.rootMessageId !== undefined
      && (typeof topic.rootMessageId !== 'string' || !topic.rootMessageId)) return false;
    if (topic.threadId !== undefined
      && (typeof topic.threadId !== 'string' || !topic.threadId)) return false;
    return true;
  };

  /** 复制一份对外可见的记录（含嵌套对象），避免调用方改到存档内部状态。 */
  const copyEntry = (value) => ({
    channel: value.channel,
    botId: value.botId,
    ...(typeof value.targetId === 'string' ? { targetId: value.targetId } : {}),
    ...(isRecord(value.target) ? { target: structuredClone(value.target) } : {}),
    ...(isRecord(value.route) ? { route: structuredClone(value.route) } : {}),
    originTopic: structuredClone(value.originTopic),
    ...(Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
  });

  /**
   * 启动 best-effort 回填。文件缺失（ENOENT）、JSON 损坏、version 不符都当
   * 空档案，只各 warn 一条；非法条目逐条跳过，最后按插入序先入先出裁到 limit。
   */
  const load = () => {
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') warn(error);
      return entries;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { warn(error); return entries; }
    if (parsed?.version !== STORE_VERSION || !isRecord(parsed.topics)) {
      warn(new Error(`Ignoring unrecognized session notice topic store at ${file}`
        + ` version=${parsed?.version ?? 'none'} expected=${STORE_VERSION}`));
      return entries;
    }
    for (const [sessionId, value] of Object.entries(parsed.topics)) {
      if (typeof sessionId !== 'string' || !sessionId || !validEntry(value)) continue;
      entries.set(sessionId, copyEntry(value));
    }
    while (entries.size > limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    return entries;
  };

  const persist = async () => {
    if (!dirty) return;
    const payload = {
      version: STORE_VERSION,
      topics: Object.fromEntries(entries),
    };
    dirty = false;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(warn);
    }
  };

  const write = () => {
    writing = writing.then(persist, () => {}).then(() => {}, warn);
    return writing;
  };

  /** 标脏 + 排程：debounce 窗口内的多次记录合并为一次全量原子写。 */
  const markDirty = () => {
    dirty = true;
    if (flushTimer !== undefined || closed) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      write();
    }, FLUSH_DEBOUNCE_MS);
  };

  return {
    load,
    /** 只读取出一条记录（副本），缺失返回 null。 */
    get(sessionId) {
      const value = entries.get(sessionId);
      return value ? copyEntry(value) : null;
    },
    has(sessionId) {
      return entries.has(sessionId);
    },
    /** 写入/覆盖一条记录并标脏排程；插入序先入先出淘汰到 limit。 */
    set(sessionId, value) {
      if (typeof sessionId !== 'string' || !sessionId || !validEntry(value)) return false;
      entries.delete(sessionId);
      entries.set(sessionId, copyEntry(value));
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      markDirty();
      return true;
    },
    markDirty,
    /** 立即落盘（清掉挂起的 debounce 计时器），返回写盘 Promise。 */
    flush() {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      return write();
    },
    /** 关闭前最后一次落盘；重复关闭只返回同一个 Promise。 */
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
