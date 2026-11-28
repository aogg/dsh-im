import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  IM_DEFAULT_PROMPT_MAX_LENGTH,
  IM_DEFAULT_PROMPT_TEXT,
} from '../../src/channels/shared/im-default-prompt.mjs';

const FLUSH_DEBOUNCE_MS = 500;
const STORE_VERSION = 1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 「IM 默认系统提示词」的磁盘存档（`$DSH_HOME/integrations/dsh-im/
 * im-default-prompt.json`，形状 `{ version: 1, text }`）。全局一份：所有机器
 * 人共用，与「上下文增强」的按渠道/按机器人设置无关。
 *
 * 数据只在启动时同步读一次：文档只有一段文字（上限 4000 字符），而系统提示词
 * 上下文是**同步**求值的，注入发生时必须已经拿到当前值，所以这里不做异步预
 * 加载，也没有「没读进来 = 空」的窗口。
 *
 * 降级口径：文件缺失（ENOENT）与内容损坏都等于**默认值**而不是空——默认提示词
 * 是产品默认行为，不该因为一次读损伤就悄悄关掉整条注入；两条路径都只 warn 一条
 * （带 file 定位字段），绝不抛错、不拖垮插件启动。
 *
 * 写盘沿用 first-prompt-store / session-notice-topic-store 的「脏标记 +
 * debounce 合并写 + 临时文件 wx/0600 + rename（目录 0700）」写法：异步且串行化，
 * 两次写永不交错各自的临时文件，一次失败只 warn 一条，下一次排程重写。
 */
export function createImDefaultPromptStore({
  file,
  logger = console,
  defaultText = IM_DEFAULT_PROMPT_TEXT,
  maxLength = IM_DEFAULT_PROMPT_MAX_LENGTH,
} = {}) {
  if (typeof file !== 'string' || !file) {
    throw new TypeError('The IM default prompt store needs a storage file path');
  }
  const fallbackText = typeof defaultText === 'string' ? defaultText : IM_DEFAULT_PROMPT_TEXT;
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : IM_DEFAULT_PROMPT_MAX_LENGTH;
  /** 当前生效文本；空字符串是合法值（= 不注入），不是「没配置」。 */
  let text = fallbackText;
  let dirty = false;
  let closed = false;
  let flushTimer;
  // 串行化：两次落盘永不交错各自的临时文件。
  let writing = Promise.resolve();

  const warn = (error) => {
    logger?.warn?.(`[dsh-im][默认系统提示词存档] store io failed file=${file}: ${error?.message ?? error}`);
  };

  /**
   * 启动 best-effort 读取（同步一次）。文件缺失静默保持默认值；JSON 损坏、
   * version 不符或 `text` 不是字符串都当默认值并 warn 一条；超长文本按上限
   * 截断（磁盘上可能是旧版本或手改过的文档）。
   */
  const load = () => {
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') warn(error);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { warn(error); return; }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION || typeof parsed.text !== 'string') {
      warn(new Error(`Ignoring unrecognized default prompt store at ${file}`
        + ` version=${parsed?.version ?? 'none'} expected=${STORE_VERSION}`));
      return;
    }
    text = parsed.text.slice(0, limit);
  };

  const persist = async () => {
    if (!dirty) return;
    const payload = { version: STORE_VERSION, text };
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

  /** 标脏 + 排程：debounce 窗口内的多次保存合并为一次原子写。 */
  const markDirty = () => {
    dirty = true;
    if (flushTimer !== undefined || closed) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      write();
    }, FLUSH_DEBOUNCE_MS);
    // 存档落盘不阻止宿主退出：正常路径由 close() 立即写。
    flushTimer?.unref?.();
  };

  load();

  return {
    /** 当前生效文本（原始内容，不做本地化改写）；空字符串表示不注入。 */
    text() {
      return text;
    },
    /** 产品默认文本，供管理接口/测试核对默认值口径。 */
    defaultText() {
      return fallbackText;
    },
    /** 允许的最长字符数。 */
    maxLength() {
      return limit;
    },
    /**
     * 保存一段新文本并排程落盘。非法输入抛错（调用方负责翻成稳定错误码）：
     * 类型不对是 TypeError，超过上限是 RangeError。文本逐字保留，不清洗、
     * 不 trim——用户清空后必须仍然是空（= 不注入）。
     *
     * @returns 保存后的文本。
     */
    set(next) {
      if (typeof next !== 'string') {
        throw new TypeError('The IM default prompt must be a string');
      }
      if (next.length > limit) {
        throw new RangeError(`The IM default prompt exceeds ${limit} characters`);
      }
      if (next === text) return text;
      text = next;
      markDirty();
      return text;
    },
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
