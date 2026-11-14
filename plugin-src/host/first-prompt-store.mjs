import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 会话首条提示词存档的保留上限：内存 Map 与档案同限，插入序先入先出淘汰。 */
export const FIRST_PROMPT_STORE_LIMIT = 2_000;
const FLUSH_DEBOUNCE_MS = 500;
const STORE_VERSION = 1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 「Session id → 首条提示词」的磁盘存档（`$DSH_HOME/integrations/dsh-im/
 * notification-first-prompts.json`）。workspace-notifier 里的内存 Map 只活在
 * 进程里，宿主一重启首条提示词就集体变「—」；本存档把它镜像到磁盘，重启后
 * 回填内存，通知里的首条提示词跨进程存活。数据是纯展示信息，任何读损伤都
 * 降级为空档案，绝不拖垮插件启动或通知链路。
 *
 * 数据的所有权仍在调用方的内存 Map：本存档不保存自己的副本，只在
 * `markDirty()` 后的 debounce 窗口里把 `snapshot()`（调用方给的全量快照读取
 * 器）原子落盘，与 bot-session-registry 同一套「脏标记 + debounce 合并写 +
 * 临时文件 wx/0600 + rename（目录 0700）」写法。加载是同步一次性读（存档
 * ≤2000 条）；写盘异步且串行化，两次写永不交错各自的临时文件。
 */
export function createFirstPromptStore({
  file, logger = console, snapshot, limit = FIRST_PROMPT_STORE_LIMIT,
} = {}) {
  if (typeof file !== 'string' || !file) {
    throw new TypeError('The first prompt store needs a storage file path');
  }
  if (typeof snapshot !== 'function') {
    throw new TypeError('The first prompt store needs a snapshot provider');
  }
  let dirty = false;
  let closed = false;
  let flushTimer;
  // 串行化：两次落盘永不交错各自的临时文件；一次写失败只 warn 一条，下一
  // 次排程重写全量快照。
  let writing = Promise.resolve();

  const warn = (error) => {
    logger?.warn?.(`[dsh-im][首条提示词存档] store io failed file=${file}: ${error?.message ?? error}`);
  };

  /**
   * 启动 best-effort 回填：返回 `sessionId → 首条提示词` 的 Map。文件缺失
   * （ENOENT）是首次运行的空档案；JSON 损坏或 version 不符同样当空档案，
   * 只各 warn 一条（带 file/version 字段）。非法条目（非字符串键/空文本）
   * 逐条跳过，最后按插入序先入先出裁到 limit。
   */
  const load = () => {
    const prompts = new Map();
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') warn(error);
      return prompts;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { warn(error); return prompts; }
    if (parsed?.version !== STORE_VERSION || !isRecord(parsed.prompts)) {
      warn(new Error(`Ignoring unrecognized first prompt store at ${file}`
        + ` version=${parsed?.version ?? 'none'} expected=${STORE_VERSION}`));
      return prompts;
    }
    for (const [sessionId, text] of Object.entries(parsed.prompts)) {
      if (typeof sessionId !== 'string' || !sessionId) continue;
      if (typeof text !== 'string' || !text) continue;
      prompts.set(sessionId, text);
    }
    while (prompts.size > limit) {
      const oldest = prompts.keys().next().value;
      if (oldest === undefined) break;
      prompts.delete(oldest);
    }
    return prompts;
  };

  const persist = async () => {
    if (!dirty) return;
    const entries = snapshot();
    const payload = {
      version: STORE_VERSION,
      prompts: Object.fromEntries(entries instanceof Map ? entries : new Map()),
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
