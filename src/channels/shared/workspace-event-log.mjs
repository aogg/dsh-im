import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * 工作区切换事件日志：一行 JSON append 到本地文件，用来回答「这次切换到底
 * 清了谁的绑定、保留了谁、切前切后是哪个目录」。
 *
 * 为什么单独一条日志而不是走 logger：切换是本插件里最容易「把别人的对话弄丢」
 * 的一类操作，事后追责需要按 botId / 事件 id 精确 grep，而 logger 会按渠道、
 * 机器人前缀各写一遍，还可能被 pretty-print 折成多行。这里固定一行一条，字段
 * 固定（见 workspaceEventRecord），便于脚本统计。
 *
 * 写日志永远不能影响切换本身：任何写入失败只 warn，绝不向上抛。
 */

/** 事件日志文件名，落在 `$DSH_HOME/integrations/dsh-im/` 下。 */
export const WORKSPACE_EVENT_LOG_FILE = 'workspace-events.jsonl';

/** 事件追踪 id：`WS-` + 8 位十六进制（与投递失败参考号同一风格）。 */
export function createWorkspaceEventId() {
  return `WS-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
}

/**
 * 事件日志的绝对路径。
 *
 * 优先级：
 * 1. `path` 显式覆盖（调用方给了就用它）；
 * 2. `storePath` 给定时按「就近」规则：生产环境的 workspace 文档落在
 *    `<DSH_HOME>/integrations/<渠道>/` 下，这种情况统一写到
 *    `<DSH_HOME>/integrations/dsh-im/workspace-events.jsonl`（一份日志看懂所有
 *    渠道的切换）；其它位置（测试临时目录、自定义 dataDir）就近写在文档旁边，
 *    避免测试往真实 DSH_HOME 里写事件；
 * 3. 都没有时直接按 DSH_HOME 推算。
 *
 * `dshHome` 未给时取 `DSH_HOME` 环境变量，再退回 `~/.dsh`。
 */
export function workspaceEventLogPath({ dshHome, path, storePath } = {}) {
  if (typeof path === 'string' && path.trim()) return resolve(path);
  const home = typeof dshHome === 'string' && dshHome.trim()
    ? resolve(dshHome)
    : resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'));
  const pluginEvents = resolve(home, 'integrations', 'dsh-im', WORKSPACE_EVENT_LOG_FILE);
  if (typeof storePath === 'string' && storePath.trim()) {
    const dataDir = dirname(resolve(storePath));
    if (basename(dirname(dataDir)) !== 'integrations') {
      return resolve(dataDir, WORKSPACE_EVENT_LOG_FILE);
    }
  }
  return pluginEvents;
}

function text(value) {
  return typeof value === 'string' && value ? value : null;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function generation(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function keyList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string' && item);
}

/**
 * 固定字段、固定顺序的一条事件记录。缺失值写 null 而不是省略，脚本按列取值
 * 时不必判断键是否存在。
 */
export function workspaceEventRecord(entry = {}) {
  const source = text(entry.source);
  return {
    event: text(entry.event) ?? 'unknown',
    stage: text(entry.stage),
    // 未传记来源的调用方一律记 unknown，并额外补一条 switch.missing-source，
    // 让「谁干的」这个问题从日志里暴露出来，而不是被静默当成正常切换。
    source: source ?? 'unknown',
    botId: text(entry.botId),
    fromWorkspace: text(entry.fromWorkspace),
    toWorkspace: text(entry.toWorkspace),
    generationBefore: generation(entry.generationBefore),
    generationAfter: generation(entry.generationAfter),
    clearedKeys: keyList(entry.clearedKeys),
    retainedCount: count(entry.retainedCount),
    actorChatId: text(entry.actorChatId),
    actorMessageId: text(entry.actorMessageId),
    eventId: text(entry.eventId) ?? createWorkspaceEventId(),
    // 同一事件的两条线（正常记录 + switch.missing-source）共用同一个时间戳。
    time: text(entry.time) ?? new Date().toISOString(),
  };
}

/**
 * 追加一条（或两条：缺来源时再加一条 switch.missing-source）事件记录。
 * 返回写出的行文本（失败为 null），调用方可以据此打点或断言，但绝不依赖它。
 */
export async function appendWorkspaceEvent(entry, { path, dshHome, logger } = {}) {
  const target = workspaceEventLogPath({ dshHome, path });
  const record = workspaceEventRecord(entry);
  const records = [record];
  if (record.source === 'unknown') {
    records.push(workspaceEventRecord({
      ...entry,
      event: 'switch.missing-source',
      stage: record.stage,
      // 同一条事件的两个视角：共用 eventId，便于把两条日志串起来。
      eventId: record.eventId,
      time: record.time,
      source: 'unknown',
    }));
  }
  const payload = records.map((item) => JSON.stringify(item)).join('\n') + '\n';
  const warn = typeof logger?.warn === 'function'
    ? (...args) => logger.warn(...args)
    : (...args) => console.warn(...args);
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await appendFile(target, payload, { encoding: 'utf8', mode: 0o600 });
    return payload;
  } catch (error) {
    warn(`[dsh-im] workspace event log write failed (${target}): ${error?.message ?? error}`);
    return null;
  }
}
