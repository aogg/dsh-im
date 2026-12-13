import { randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';

import {
  AssistantTextAccumulator,
  peekDshImInputOrigin,
  textFromHarnessContent,
} from '../../src/channels/shared/harness-client.mjs';
import { t } from '../../src/channels/shared/i18n.mjs';
import {
  NOTIFICATION_ACTION_SESSION_ID_PATTERN,
  mergeActionButtons,
  normalizeNotificationActions,
} from '../../src/channels/shared/notification-actions.mjs';
import { normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';
import { createNotificationQueue, notificationQueueOptions } from './notification-queue.mjs';
import { rootScope } from './root-scope.mjs';
import {
  DEFAULT_NOTIFICATION_RESOLVE_TIMEOUT_MS,
  runNotificationProviders,
} from './notification-injection.mjs';
import { createFirstPromptStore, FIRST_PROMPT_STORE_LIMIT } from './first-prompt-store.mjs';
import { createSessionNoticeTopicStore } from './session-notice-topic-store.mjs';

const MAX_PROMPT_LENGTH = 120;
/**
 * 通知正文（最终回复 / 错误详情）不再为「单条消息装得下」而截断：内容是否
 * 会被截断由渠道发送层按编码字节判定，超限时飞书转分页卡、其余渠道分段
 * 发送。这里只保留一个防失控的硬上限（异常巨大的回复也受界），触顶时用
 * 显式标记行声明截断，不做静默丢弃。
 */
const MAX_NOTICE_BODY_CHARS = 100_000;
const NOTICE_BODY_CEILING_MARKER = `……（正文超过 ${MAX_NOTICE_BODY_CHARS} 字上限，其余部分未收录）`;
/**
 * Session id → first prompt. 内存 Map 与磁盘存档（first-prompt-store）同一
 * 上限，按插入序先入先出淘汰；存档让首条提示词跨宿主重启存活，重启后只剩
 * triggerKind 兜底文案一条退路。
 */
const MAX_FIRST_PROMPTS = FIRST_PROMPT_STORE_LIMIT;
/** Session id → direct parent Session id, bounded the same way as firstPrompts. */
const MAX_SESSION_PARENTS = 1_000;
/**
 * 族上「待发完成通知」的条数上限：一个族最多压住一条，因此这里等价于族数上限。
 * 淘汰口径是「最久未更新的族优先」——写入用 delete+set，重复压住的族会被挪到
 * 插入序末尾，所以 Map 的插入序就是「最近压住优先」（LRU 语义），与 firstPrompts/
 * sessionParents 的纯插入序先入先出淘汰不同。有界保证「族永远不空闲」（子代理
 * 会话中途死掉、再没有 turn/end）时也不会无限增长。
 */
const MAX_PENDING_FAMILY_NOTICES = 1_000;
/** Upper bound for one parent-chain walk when resolving a session family key. */
const MAX_FAMILY_DEPTH = 64;
/**
 * 会派生「后台会话」的工具名（A：派生工具短延时复查的判定输入）。
 * `subagent` / `subagent_fork` / `workflow` 是本宿主确实注册的工具；
 * `spawn_teammate` 是队友/团队线可能引入的同类派生入口，先按名字并进来。
 */
const SPAWN_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'spawn_teammate']);
/**
 * 派生工具短延时复查（A）的延时：父会话在自己回合里调用了派生工具，但子会话的
 * `turn/start` 还没被处理时，`turns` 里看不到活动族回合——立刻发就是一条假的
 * 「完成」（活刚派下去）。先压住 SPAWNED_RECHECK_MS 再复查一次：子会话在 2 秒内
 * 起来就继续压着（交给子代理 turn/end 补发），根本没起来（派发失败/子会话立刻
 * 秒退）就在 2 秒后补发。2 秒只作用于「明确调用了派生工具」的回合，绝大多数
 * 通知不因此增加任何延迟；也远短于人对「已完成」的感知窗口。
 */
const SPAWNED_RECHECK_MS = 2_000;
/**
 * 族内回合的「陈旧时限」（B）：`turns` 里某会话的 state 只在它最近一次模型/工具
 * 活动（没有就退回 turn/start 时刻）距今不超过这个时限时才算「族还活动」。
 * 取 3 小时的理由：与 40 分钟超时通知相邻的所有正常场景都远小于它——一次子代理
 * 回合即使长时间跑一个工具，也会有 tool/call、tool/result 或模型输出不断刷新
 * lastActivityAt，真到 3 小时没有任何事件基本只剩「turn/end 丢了」（进程被杀、
 * 事件缺口），这时若仍按活动处理，族会永远「活动」，父会话后续的完成通知会一直
 * 压到宿主重启为止（永久静默）。上限再放大也只是推迟「恢复通知」的时间，因此取
 * 「比任何正常回合都长、又不至于让用户当天收不到通知」的量级。
 */
const STALE_FAMILY_TURN_MS = 3 * 60 * 60_000;
/**
 * 压住期间的周期性复查（B）：pending 在族上停留时每 HOLD_RECHECK_MS 复查一次，
 * 族已空闲（含上面的陈旧时限口径）就补发、否则重新计时。30 分钟是「丢 turn/end
 * 的族最多晚这么久被发现」与「空闲族不会无谓空转」的折中；与 40 分钟超时通知
 * 同一量级，用户侧看起来仍是同一档延迟。每次到点只做一次内存判定，不查接收者。
 */
const HOLD_RECHECK_MS = 30 * 60_000;
/** A host boot counts only while the process is younger than this. */
const STARTUP_UPTIME_LIMIT_SECONDS = 120;
/** Grace delay so the IM channels are connected before the notice goes out. */
const STARTUP_NOTICE_DELAY_MS = 20_000;
/** 宿主事件等待渠道挂载的重查间隔：渠道还在连接时查表必空，逐次短查。 */
const HOST_EVENT_CHANNEL_POLL_MS = 5_000;
/**
 * 宿主事件等待渠道挂载的总预算（含启动通知历史上「先等 20s 再查一次」的
 * 等待额度）：现场实测飞书渠道在插件 apply 后约 31s 才 registerAdapter，
 * 90s 覆盖慢连接并留有余量。预算耗尽即按真实空表收尾，绝不无限轮询。
 */
const HOST_EVENT_CHANNEL_WAIT_BUDGET_MS = 90_000;
/**
 * Hard ceiling for collecting provider buttons for one notice (§4.2). The
 * value is a design number, overridable through
 * `config.notificationActions.resolveTimeoutMs`; collection never blocks the
 * notification itself for longer than this.
 */
const NOTIFICATION_RESOLVE_TIMEOUT_MS = 400;
/** Marker returned by the bounded probe below when a provider ran out of time. */
const TIMED_OUT = Symbol('notification-action-resolve-timeout');

function sessionIdOf(session) {
  const value = session?.id ?? session?.sessionId;
  return typeof value === 'string' && value ? value : null;
}

function sessionWorkspace(session) {
  const cwd = session?.header?.cwd ?? session?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : null;
}

function sessionTitle(session) {
  const title = session?.title ?? session?.header?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

/** Question answers and reminders are internal input, never IM-originated prompts. */
function inputOrigin(scope, event) {
  const source = event?.data?.source;
  if (source?.kind === 'schedule' || source?.kind === 'user-question-reply') return 'dsh';
  if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId) return 'other';
  return peekDshImInputOrigin(scope, source.rpcId) ? 'im' : 'dsh';
}

/** One field of the notification body; missing values render as 「—」. */
function clip(value, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '—';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/**
 * 通知正文的防失控上限：超过硬上限时保留前段并追加显式标记行。与旧的
 * 3000/600 字符截断不同，这只在异常巨大的正文下才会触发，正常长回复
 * 完整进入分页链路。
 */
function ceiling(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= MAX_NOTICE_BODY_CHARS) return text;
  return `${text.slice(0, MAX_NOTICE_BODY_CHARS)}\n${NOTICE_BODY_CEILING_MARKER}`;
}

/** User prompt text carried by a user/message append event, pre-clipped. */
function promptTextOf(event) {
  if (event?.data?.source?.kind !== 'user') return null;
  const text = textFromHarnessContent(event?.data?.content)?.trim();
  return text ? text : null;
}

/** user/message append 事件的来源 kind（回合 triggerKind 的记录口径）。 */
function sourceKindOf(event) {
  const kind = event?.data?.source?.kind;
  return typeof kind === 'string' && kind ? kind : null;
}

/**
 * 取不到 firstPrompt 存档时的自解释兜底文案：goal/schedule 等来源驱动的回合
 * 根本没有「首条提示词」，与其让接收者看到无信息的「—」，不如声明本回合由
 * 什么触发。`triggerKind` 是本回合第一条 user/message append 事件的
 * source.kind（见 processEvent 的 user/message 分支）；完全未知（回合内没有
 * 该类事件）时返回 null，继续走「—」的既有缺省渲染。通知文本与「首条提示
 * 词：」行一样不经 t()，中文按字面量原样输出，无需 i18n 词条。
 */
function firstPromptFallback(triggerKind) {
  switch (triggerKind) {
    case 'goal': return '无用户输入：goal 自动续跑';
    case 'schedule': return '无用户输入：定时触发';
    case 'user-question-reply': return '无用户输入：提问回答';
    case 'agent-message': return '无用户输入：会话消息唤醒';
    case 'user': return '首条输入无文本内容';
    default: return triggerKind ? '无用户输入' : null;
  }
}

/** 通知字段的 firstPrompt 取值链：存档优先，其次 triggerKind 兜底，最后 null（→「—」）。 */
function firstPromptOf(firstPrompts, sessionId, triggerKind) {
  return firstPrompts.get(sessionId) ?? firstPromptFallback(triggerKind);
}

/** Shared local-time renderer for every notification body (`时间：` lines). */
export function formatLocalTime(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}时${minutes}分${seconds}秒`;
  if (minutes > 0) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}

/**
 * 超时通知的「最后活动」卡住判定线：距最近一次模型/工具事件超过该时长，
 * 提示回合可能已卡住；否则提示仍在产出。一次长工具调用可能静默数分钟，
 * 阈值取 5 分钟，避免把正常的长工具运行误报成卡死。
 */
const TIMEOUT_IDLE_STALL_MS = 5 * 60_000;
/**
 * 兜底读取当前模型的时限：回合里从未收到 request/header（如进程刚重启、
 * 事件缺口）时向 session.models() 发起的有界读取，与 /status 可选字段同口径。
 */
const TIMEOUT_MODEL_READ_TIMEOUT_MS = 3_000;

/** token 数的可读缩写：一万以内原样，更大按「万/亿」统一保留 2 位小数。 */
function formatTokens(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value < 10_000) return String(Math.round(value));
  if (value < 100_000_000) return `${(value / 10_000).toFixed(2)}万`;
  return `${(value / 100_000_000).toFixed(2)}亿`;
}

/** 把一条 assistant/message 的 provider 用量累进回合累计值；缺失或非法字段静默跳过。 */
function accumulateUsage(state, usage) {
  if (!usage || typeof usage !== 'object') return;
  if (!state.usage) {
    state.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  }
  const add = (key, value) => {
    if (Number.isFinite(value) && value >= 0) state.usage[key] += value;
  };
  add('input', usage.inputTokens);
  add('output', usage.outputTokens);
  add('cacheRead', usage.cacheReadTokens);
  add('cacheWrite', usage.cacheWriteTokens);
  add('reasoning', usage.reasoningTokens);
}

/** 记录回合最后一次 agent 侧活动的时间与描述（模型输出 / 工具调用）。 */
function touchActivity(state, description) {
  state.lastActivityAt = Date.now();
  if (description) state.lastActivity = description;
}

/** request/header 的调用配置 → 通知用的模型三元组；字段不完整一律视为未知。 */
function modelOfHeader(config) {
  if (!config || typeof config !== 'object') return null;
  const provider = typeof config.provider === 'string' && config.provider ? config.provider : null;
  const model = typeof config.model === 'string' && config.model ? config.model : null;
  if (!provider || !model) return null;
  const effort = typeof config.reasoningEffort === 'string' && config.reasoningEffort
    ? config.reasoningEffort
    : null;
  return { provider, model, effort };
}

/** 「模型：provider/model（推理 effort）」文本；未知返回 null（由行构建器落「—」）。 */
function modelText(model) {
  if (!model?.provider || !model?.model) return null;
  return `${model.provider}/${model.model}${model.effort ? `（推理 ${model.effort}）` : ''}`;
}

/** Token 累计行的统一渲染：入/出·缓存读·缓存写·推理，全空落「Token：—」。 */
function tokenUsageLine(usage) {
  if (usage && Object.values(usage).some((value) => value > 0)) {
    const extras = [];
    if (usage.cacheRead > 0) extras.push(`缓存读 ${formatTokens(usage.cacheRead)}`);
    if (usage.cacheWrite > 0) extras.push(`缓存写 ${formatTokens(usage.cacheWrite)}`);
    if (usage.reasoning > 0) extras.push(`推理 ${formatTokens(usage.reasoning)}`);
    return `Token：入 ${formatTokens(usage.input)} · 出 ${formatTokens(usage.output)}`
      + (extras.length > 0 ? `（${extras.join(' · ')}）` : '');
  }
  return 'Token：—';
}

/**
 * 完成通知的四行性能字段（固定行数，缺值落「—」，与超时通知同约定）：
 * 模型 / 步数·工具调用 / Token 累计 / 上下文占用。供 composeTurnNotice 用回合
 * state 生成，族级压发的冻结快照因此也带上这些字段；不发起任何 RPC。
 */
function completionMetricsLines({ model = null, steps = null, toolCalls = 0, usage = null, contextWindow = null, pressureTokens = null } = {}) {
  const modelLine = `模型：${modelText(model) ?? '—'}`;
  const stepText = Number.isSafeInteger(steps) ? `${steps + 1} 步` : null;
  const toolText = toolCalls > 0 ? `${toolCalls} 次` : null;
  let progressLine;
  if (stepText && toolText) progressLine = `步数：${stepText} · 工具调用 ${toolText}`;
  else if (stepText) progressLine = `步数：${stepText} · 工具调用 —`;
  else if (toolText) progressLine = `步数：— · 工具调用 ${toolText}`;
  else progressLine = '步数：— · 工具调用 —';
  const tokenLine = tokenUsageLine(usage);
  const windowText = formatTokens(contextWindow);
  const pressureText = formatTokens(pressureTokens);
  let contextLine = '上下文：—';
  if (windowText && pressureText && contextWindow > 0) {
    contextLine = `上下文：${pressureText} / ${windowText}（${Math.round(pressureTokens / contextWindow * 100)}%）`;
  }
  return [modelLine, progressLine, tokenLine, contextLine];
}

/**
 * 超时通知的四行性能字段（固定行数，缺值落「—」，与既有字段块同约定）：
 * 模型 / 步数·工具调用 / Token 累计 / 最后活动。全部来自进程内事件累计，
 * 不发起任何 RPC；model 允许调用方传入兜底读取的结果。
 */
function timeoutMetricsLines({ model = null, steps = null, toolCalls = 0, usage = null, lastActivityAt = null, lastActivity = null } = {}) {
  const modelLine = `模型：${modelText(model) ?? '—'}`;
  const stepText = Number.isSafeInteger(steps) ? `${steps + 1} 步` : null;
  const toolText = toolCalls > 0 ? `${toolCalls} 次` : null;
  let progressLine;
  if (stepText && toolText) progressLine = `步数：${stepText} · 工具调用 ${toolText}`;
  else if (stepText) progressLine = `步数：${stepText} · 工具调用 —`;
  else if (toolText) progressLine = `步数：— · 工具调用 ${toolText}`;
  else progressLine = '步数：— · 工具调用 —';
  const tokenLine = tokenUsageLine(usage);
  let activityLine = '最后活动：—';
  if (lastActivityAt != null) {
    const idle = Math.max(0, Date.now() - lastActivityAt);
    activityLine = `最后活动：${formatDuration(idle)}前${lastActivity ? `（${lastActivity}）` : ''}`;
  }
  return [modelLine, progressLine, tokenLine, activityLine];
}

/** 超时正文的第二行：按「最后活动距今多久」给出卡住/仍在产出两种解读。 */
function timeoutBodyHint({ lastActivityAt = null } = {}, now = Date.now()) {
  if (lastActivityAt == null) return null;
  const idle = Math.max(0, now - lastActivityAt);
  return idle >= TIMEOUT_IDLE_STALL_MS
    ? `最近 ${formatDuration(idle)} 无新的模型/工具事件，回合可能已卡住，建议检查进度或停止后重试。`
    : '回合仍在产出新的模型/工具事件，可继续等待其完成。';
}

/**
 * 有界竞速：promise 既不抛错也不允许超过 timeoutMs——宿主侧读取链可能无视
 * signal，超时/失败一律落 null，绝不拖住通知本身的发送。
 */
function withinTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    timer?.unref?.();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

/** 兜底模型读取：session.models() 的 current（provider/model/reasoningEffort），失败为 null。 */
async function readSessionModel(session) {
  if (typeof session?.models !== 'function') return null;
  try {
    const catalog = await withinTimeout(
      session.models({ signal: AbortSignal.timeout(TIMEOUT_MODEL_READ_TIMEOUT_MS) }),
      TIMEOUT_MODEL_READ_TIMEOUT_MS,
    );
    return modelOfHeader(catalog?.current);
  } catch {
    return null;
  }
}

function failureLabel(reason) {
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  if (kind === 'error') return 'error';
  if (kind === 'blocked') return 'blocked';
  if (kind === 'max-tokens') return 'max-tokens';
  if (kind === 'interrupted') return 'interrupted';
  if (kind === 'aborted') return 'aborted';
  return typeof kind === 'string' && kind ? kind : 'unknown';
}

function completedTurn(reason) {
  return (typeof reason === 'string' ? reason : reason?.kind) === 'completed';
}

function userCancelled(reason) {
  if (typeof reason !== 'object' || reason?.kind !== 'aborted') return false;
  return reason?.reason?.kind === 'user';
}

/**
 * Severity of one turn end: `success` for a completed turn, `warning` for
 * error/blocked/max-tokens, `info` for an interruption nobody asked for
 * (interrupted, or aborted for a non-user reason). A user's own abort stays
 * silent. `family` selects the event key ('completed'/'failed') the turn
 * reports under; the severity rides along as the message header tag.
 */
function turnOutcome(reason) {
  if (completedTurn(reason)) return { family: 'completed', severity: 'success' };
  if (userCancelled(reason)) return null;
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  const informational = kind === 'interrupted' || kind === 'aborted';
  return { family: 'failed', severity: informational ? 'info' : 'warning' };
}

/** First line of a turn-end notice: icon + tag + one-line summary, per severity. */
const COMPLETED_HEADER = '✅[完成] 任务完成';
const FAILURE_HEADERS = Object.freeze({
  warning: '⚠️[异常] 任务异常结束',
  info: 'ℹ️[信息] 任务已中断',
});
/** 会话超时通知的首行；通知标题是纯常量（与 completed/failed 同策略，不过 t()）。 */
const TIMEOUT_HEADER = '⏰[超时] 会话运行超时';
/**
 * 非 IM 会话通知聚合话题的根消息首行。标题是纯常量（与 completed/failed/
 * timeout 同策略，不过 t()，不新增宿主 i18n 词条），让用户一眼分辨这是本会话
 * 的后续通知聚合话题，而不是某条具体事件通知。
 */
const SESSION_NOTICE_TOPIC_HEADER = '🧵[话题] 会话通知聚合';
/** 会合成通知聚合话题的回合事件；提问另在 presentQuestion 里触发。 */
const TOPIC_SYNTH_EVENTS = new Set(['completed', 'failed', 'timeout']);

function workspaceLabel(workspace, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const target = normalizeBindingPath(workspace);
  const match = list.find((entry) => normalizeBindingPath(entry?.path) === target);
  const title = typeof match?.title === 'string' && match.title.trim()
    ? match.title.trim()
    : basename(workspace);
  return `${title}（${workspace}）`;
}

/** 异常组 severity：warning=任务异常、fatal=宿主异常退出；其余都算非异常组。 */
const NOTICE_EXCEPTION_SEVERITIES = new Set(['warning', 'fatal']);
/** 异常横幅里「错误详情首行」的字符上限；超出截断并补省略号，避免横幅吃掉整屏。 */
const MAX_BANNER_DETAIL_CHARS = 160;

/**
 * 异常组横幅文案：粗体标题 + `原因：<kind>` + 错误详情首行（无详情则省略该行）。
 * 过长的详情按字符截断，横幅永远只有三行以内，保证「大片红」但不撑爆卡片。
 */
function exceptionBanner({ title, kind, detail }) {
  const reason = typeof kind === 'string' && kind ? kind : 'unknown';
  const firstLine = typeof detail === 'string' ? detail.trim().split('\n', 1)[0].trim() : '';
  const clipped = firstLine.length <= MAX_BANNER_DETAIL_CHARS
    ? firstLine
    : `${firstLine.slice(0, MAX_BANNER_DETAIL_CHARS)}…`;
  return [`**${title}**`, `原因：${reason}`, ...(clipped ? [clipped] : [])].join('\n');
}

/**
 * 组装一条结构化通知与其扁平全文：
 * - notice：{ title, severity, header, body, banner? }（全字符串；severity ∈
 *   success|warning|info|stop|fatal，异常组额外带 banner，交给渠道渲染原生卡片）
 * - text：标题 + 字段块 + 空行 + 正文，逐字与历史纯文本通知一致
 * `kind`/`detail` 只用于拼异常横幅，不写进 notice 字段本身。
 */
function composeNotice({ title, severity, header = '', body = '', kind = null, detail = null }) {
  const notice = { title, severity, header, body };
  if (NOTICE_EXCEPTION_SEVERITIES.has(severity)) {
    notice.banner = exceptionBanner({ title, kind, detail });
  }
  // 历史通知的扁平全文：标题与字段块之间、字段块与正文之间各一个换行
  const text = body ? `${title}\n${header}\n\n${body}` : `${title}\n${header}`;
  return { notice, text };
}

/** 完成通知（success，✅[完成]）：七行字段块 + `最终回复：…`。 */
function completedNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, body, metrics = [] }) {
  return composeNotice({
    title: COMPLETED_HEADER,
    severity: 'success',
    header: [
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
      ...metrics,
    ].join('\n'),
    body: `最终回复：${body ?? '—'}`,
  });
}

/**
 * 失败通知：severity 决定标题（⚠️[异常] / ℹ️[信息]），正文为 `原因：<kind>`
 * 加错误详情；异常组额外产出横幅（同一个 kind 与详情首行）。
 */
function failureNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, reason, severity = 'warning' }) {
  const kind = failureLabel(reason);
  // 与 completed 正文同用防失控上限（ceiling），不再按 600 字符截断；
  // 空值回落为「—」，保持与 clip 时代一致的缺省渲染。
  const detail = ceiling(reason?.error?.message) || '—';
  return composeNotice({
    title: FAILURE_HEADERS[severity] ?? FAILURE_HEADERS.warning,
    severity,
    header: [
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    ].join('\n'),
    body: [`原因：${kind}`, ...(detail === '—' ? [] : [detail])].join('\n'),
    kind,
    detail: detail === '—' ? null : detail,
  });
}

/**
 * 会话超时通知（info，⏰[超时]）：字段块与 completed 同款式；子会话在字段块
 * 最前面多一行「类型：子会话」。`minutes` 是触发本条通知的那条阈值（分钟）；
 * 一个回合里每条生效阈值各发一条。`metrics` 是四行性能字段（模型 / 步数·工具
 * 调用 / Token / 最后活动，缺值落「—」），`hint` 是按最后活动距今时长给出的
 * 卡住/仍在产出解读行，两者都由 fireTimeoutNotice 组好传入。
 */
function timeoutNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, minutes, isSub, metrics = [], hint = null }) {
  return composeNotice({
    title: TIMEOUT_HEADER,
    severity: 'info',
    header: [
      ...(isSub ? ['类型：子会话'] : []),
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
      ...metrics,
    ].join('\n'),
    body: hint
      ? `已超过设定阈值（${minutes} 分钟）仍未结束，请留意任务进度。\n${hint}`
      : `已超过设定阈值（${minutes} 分钟）仍未结束，请留意任务进度。`,
  });
}

/**
 * 非 IM 会话通知聚合话题的根消息：标题 + 与 completedNotice 同款的基本信息
 * 字段块（工作区/会话/Session ID/首条提示词/本条提示词/时间/耗时），方便用户
 * 一眼分辨这个话题归属哪个会话。只作为话题根，不携带按钮或 severity 样式。
 */
function sessionNoticeTopicRoot({ label, title, sessionId, firstPrompt, prompt, startedAt }) {
  return [
    SESSION_NOTICE_TOPIC_HEADER,
    `工作区：${label}`,
    `会话：${title ?? '—'}`,
    `Session ID：${sessionId ?? '—'}`,
    `首条提示词：${firstPrompt ?? '—'}`,
    `本条提示词：${prompt ?? '—'}`,
    `时间：${formatLocalTime(Date.now())}`,
    `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    '',
    '本话题聚合该会话的后续通知（完成、失败、超时、提问）。',
  ].join('\n');
}

/** 启动通知（info，🚀）：字段块只有时间。 */
export function startupNotice(now = Date.now()) {
  return composeNotice({
    title: '🚀 DSH 已启动',
    severity: 'info',
    header: `时间：${formatLocalTime(now)}`,
  });
}

/** 干净停止通知（stop，🛑[停止]）：SIGTERM/SIGINT 处理中尽力发送。 */
export function shutdownNotice(now = Date.now()) {
  return composeNotice({
    title: '🛑[停止] DSH 宿主已停止',
    severity: 'stop',
    header: `时间：${formatLocalTime(now)}`,
  });
}

/** 崩溃通知（fatal，❌[致命]）：上次启动留下的心跳无人认领。 */
export function crashNotice(now = Date.now()) {
  return composeNotice({
    title: '❌[致命] 上次宿主异常退出（疑似 kill/崩溃）',
    severity: 'fatal',
    header: `时间：${formatLocalTime(now)}`,
    kind: 'crash',
  });
}

/** 启动通知的扁平文本（历史导出；纯文本渠道与既有测试沿用）。 */
export function startupNoticeText(now = Date.now()) {
  return startupNotice(now).text;
}

/** 停止通知的扁平文本（历史导出）。 */
export function shutdownNoticeText(now = Date.now()) {
  return shutdownNotice(now).text;
}

/** 崩溃通知的扁平文本（历史导出）。 */
export function crashNoticeText(now = Date.now()) {
  return crashNotice(now).text;
}

/**
 * 通知投递选项：只有拿到结构化 notice 时才随 markdown 一起下发；没有 notice
 * 时保持历史的 `{ format: 'markdown' }`，非飞书渠道收到的 text 逐字不变。
 */
function noticeDeliveryOptions(notice) {
  return notice ? { format: 'markdown', notice } : { format: 'markdown' };
}

function validSessionId(value) {
  return typeof value === 'string' && NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(value);
}

function openSessionButton(sessionId) {
  // Without a well-formed Harness id the button could only produce an invalid
  // command, so it is simply left out — the notice itself stays untouched.
  if (!validSessionId(sessionId)) return [];
  return [{ id: 'open-session', label: t('打开会话'), kind: 'command', command: 'open-session' }];
}

function copySessionIdButton(sessionId) {
  // 「复制会话ID」与「打开会话」同一形态：会话 ID 非法/缺失时整个省略。
  // 按压后由共享按压管线回复裸会话 ID 文本（IM 机器人无法写用户剪贴板），
  // 共享层见 notification-actions.mjs 的 replySessionId / reply 原语。
  if (!validSessionId(sessionId)) return [];
  return [{
    id: 'copy-session-id',
    label: t('复制会话ID'),
    style: 'secondary',
    kind: 'command',
    command: 'copy-session-id',
  }];
}

/**
 * dsh-im's own buttons (§4.3). Failed turns keep the primary 重试任务 first;
 * completed carries 导航/取 ID only——「继续」按钮已移除（完成通知的续跑入口
 * 改为插话/打开会话，复制会话ID 顶替原「继续」的位置）；host events carry
 * navigation only, because the plugins that could offer richer actions are
 * not reliably injected at boot/crash time and a shutdown nonce dies with the
 * process. `null` means the event must not carry any button at all.
 */
function builtInNoticeButtons(event, { sessionId = null } = {}) {
  if (event === 'completed') {
    return [
      ...copySessionIdButton(sessionId),
      ...openSessionButton(sessionId),
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
    ];
  }
  if (event === 'failed') {
    return [
      { id: 'retry', label: t('重试任务'), style: 'primary', kind: 'command', command: 'retry' },
      ...openSessionButton(sessionId),
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
    ];
  }
  if (event === 'timeout') {
    // 超时通知没有可续跑的主操作（回合仍在运行）：状态 + 打开会话。
    return [
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
      ...openSessionButton(sessionId),
    ];
  }
  if (event === 'startup' || event === 'crash') {
    return [
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
      { id: 'menu', label: t('菜单'), kind: 'command', command: 'menu' },
    ];
  }
  return null;
}

/**
 * Resolve one promise against a wall-clock budget. The timer is unref'd so a
 * pending provider can never keep the Host alive; a rejection is returned as
 * `{ error }` instead of propagating, because one bad provider must not fail
 * the notice.
 */
function probeProvider(promise, timeoutMs) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe(value);
    };
    const timer = setTimeout(() => finish(TIMED_OUT), timeoutMs);
    timer?.unref?.();
    Promise.resolve(promise).then(
      (value) => finish({ value }),
      (error) => finish({ error }),
    );
  });
}

/** Validate one provider descriptor, with dsh-im filling in its `owner`. */
function normalizeProviderButton(candidate, provider, { sessionId, hasProvider }) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('a provider button must be an object');
  }
  if (Object.hasOwn(candidate, 'owner')) {
    // The owner is the provider's identity; letting it name another provider
    // would turn one plugin's resolution into another plugin's action.
    throw new TypeError('a provider button must not set owner');
  }
  const actions = normalizeNotificationActions({
    // `owner` is a callback-only field: filling it into a command/url button
    // would make the validator (correctly) reject the button.
    buttons: [candidate.kind === 'callback' ? { ...candidate, owner: provider.id } : { ...candidate }],
    ...(validSessionId(sessionId) ? { sessionId } : {}),
  }, { hasProvider });
  return actions.buttons[0];
}

/**
 * Turn a provider's `resolve()` result into validated buttons. A provider
 * whose call throws, times out or returns a non-array is dropped with one
 * debug line that names only the provider id (§4.2); individual invalid
 * descriptors are dropped with a warn, so a broken button cannot silence the
 * rest of the notice.
 */
async function resolveProviderButtons(providers, context, {
  deadline,
  sessionId = null,
  hasProvider = null,
  logger = console,
} = {}) {
  if (providers.length === 0) return [];
  const groups = await Promise.all(providers.map(async (provider) => {
    const remaining = Math.max(1, deadline - Date.now());
    const probe = await probeProvider(
      Promise.resolve().then(() => provider.resolve(context)),
      remaining,
    );
    if (probe === TIMED_OUT) {
      logger.debug?.(`[dsh-im] notification action provider timed out: ${provider.id}`);
      return [];
    }
    if (probe?.error) {
      logger.debug?.(`[dsh-im] notification action provider failed: ${provider.id}`);
      return [];
    }
    const raw = probe?.value;
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) {
      logger.warn?.(`[dsh-im] ignored notification buttons from ${provider.id}: resolve must return an array or null`);
      return [];
    }
    const buttons = [];
    for (const candidate of raw) {
      try {
        buttons.push(normalizeProviderButton(candidate, provider, { sessionId, hasProvider }));
      } catch (error) {
        // The validator's messages name fields, never payload values.
        logger.warn?.(`[dsh-im] ignored notification button from ${provider.id} [${error?.code ?? 'action-invalid'}] ${error?.message ?? ''}`.trim());
      }
    }
    return buttons;
  }));
  return groups;
}

/**
 * The one button collector behind every automatic notice (§4.2/§4.3): dsh-im
 * built-ins first, then provider buttons in priority order, merged by id with
 * a hard cap of four. Host events short-circuit before any provider call;
 * `null` means "no buttons at all" (shutdown), `[]` means "merge produced
 * nothing" and the caller keeps the pre-actions plain-text send.
 */
async function collectNoticeButtons({
  event,
  context = null,
  actionProviders = null,
  sessionId = null,
  logger = console,
  resolveTimeoutMs = NOTIFICATION_RESOLVE_TIMEOUT_MS,
} = {}) {
  const builtIns = builtInNoticeButtons(event, { sessionId });
  if (builtIns === null) return null;
  const registry = actionProviders && typeof actionProviders.resolveProviders === 'function'
    ? actionProviders
    : null;
  // Boot/crash notices deliberately skip providers (§4.3): at boot the other
  // plugins may not be injected yet, and a crash must not depend on them.
  const collect = context !== null && registry !== null
    && event !== 'startup' && event !== 'crash';
  const providerGroups = collect
    ? await resolveProviderButtons(
      registry.resolveProviders({
        event, workspace: context.workspace, channels: context.channels,
      }).filter((provider) => typeof provider.resolve === 'function'),
      context,
      {
        deadline: Date.now() + resolveTimeoutMs,
        sessionId,
        hasProvider: (owner) => registry.has(owner) === true,
        logger,
      },
    )
    : [];
  return mergeActionButtons([builtIns, ...providerGroups], {
    onDebug: (id, reason) => logger.debug?.(`[dsh-im] dropped notification button ${id} (${reason})`),
  });
}

/** One shared action bag for every target of a host-event fan-out. */
async function hostEventSendOptions(event, {
  actionProviders = null,
  logger = console,
  notice = null,
} = {}) {
  // 结构化 notice（severity 样式卡）与操作按钮（actions）在同一份投递选项里
  // 共存；任一侧缺失都退回该侧历史的形状。
  const base = noticeDeliveryOptions(notice);
  const buttons = await collectNoticeButtons({ event, actionProviders, logger });
  if (!buttons || buttons.length === 0) return base;
  return {
    ...base,
    actions: { notificationId: randomUUID(), buttons },
  };
}

/**
 * The configured pre-send budget for the notification-provider chain, or the
 * shared 400ms default (`config.notificationProviders.resolveTimeoutMs`).
 */
function resolveInjectionTimeout(notificationProviderConfig) {
  const configured = notificationProviderConfig?.resolveTimeoutMs;
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_NOTIFICATION_RESOLVE_TIMEOUT_MS;
}

/**
 * Send the notices a provider appended (`Decision.add`) after the main notice
 * went out: same targets, no buttons, and deliberately **not** re-queued (this
 * is the same user-visible notification as the main one, already ordered after
 * it, and it paid the queue slot together with it) — exactly the pre-queue
 * timing. Best-effort: a failed target is warned about, never thrown.
 */
async function sendAdditionalNotices(deliveryService, targets, additions, {
  event = 'notification',
  logger = console,
} = {}) {
  if (!Array.isArray(additions) || additions.length === 0) return;
  for (const addition of additions) {
    const options = addition?.notice
      ? { format: 'markdown', notice: addition.notice }
      : { format: 'markdown' };
    const results = await Promise.allSettled(targets.map((match) => deliveryService.sendWorkspaceNotice(
      match.botId, match.target, addition.text,
      match.originTopic ? { ...options, originTopic: match.originTopic } : options,
    )));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      logger.warn?.(
        `[dsh-im] ${event} appended notification delivery failed for ${failed.length}/${targets.length} target(s)`,
      );
    }
  }
}

/**
 * Channels involved in one fan-out, for the provider context. Taken before the
 * delivery queue sees anyone, so it describes the notification rather than the
 * targets that happened to still be queued.
 */
function fanOutChannels(targets) {
  return [...new Set((Array.isArray(targets) ? targets : [])
    .map((match) => match?.channel)
    .filter((channel) => typeof channel === 'string' && channel))];
}

/** 已注册渠道数的只读探测：服务没有该方法（旧版本服务/测试替身）时返回 null（未知）。 */
function registeredChannelCountOf(deliveryService) {
  if (typeof deliveryService?.registeredChannelCount !== 'function') return null;
  const count = deliveryService.registeredChannelCount();
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : null;
}

/** unref'd 一次性等待：unref 之后定时器不再阻止宿主进程退出。 */
function unrefSleep(setTimer, ms, unrefTimer) {
  return new Promise((resolveWait) => {
    const timer = setTimer(resolveWait, ms);
    if (unrefTimer && typeof timer?.unref === 'function') timer.unref();
  });
}

/**
 * 宿主事件接收目标解析（startup/crash 共用），含「等渠道挂载」的有界轮询。
 *
 * 为什么不能把「查表为空」直接当成「无人订阅」：宿主插件的 apply 先于渠道
 * 适配器挂载（渠道要等 `createProduction()` 完成后才 registerAdapter），而
 * 订阅查表遍历的正是进程内已注册的适配器——启动极早期的空表只说明「渠道
 * 还没到」，不能证明「没人勾选 startup/crash」。历史上只重查一次（+20s）
 * 的实现被慢渠道（实测 31s 挂载）撞穿，通知被静默丢弃。
 *
 * 因此：目标为空且一个渠道都没注册（registeredChannelCount()=0）时，每
 * `pollMs` 重查一次，总预算 `budgetMs`；一旦「有渠道注册而目标仍为空」或
 * 预算耗尽，立即返回真实空表，交给调用方按「无人订阅」的既有语义收尾
 * （此时 subscribed=0/warn 才真实可信）。服务没有 registeredChannelCount
 * （旧版本/测试替身）时视为渠道已在位，不等待、行为与旧的即时查表一致。
 * 计时器全部 unref'd，等待绝不阻塞宿主进程退出。返回 `{ targets, waited,
 * lookupFailed }`：`waited` 表示是否真的等待过（调用方可据此决定是否再留
 * 一段渠道稳定时间）；`lookupFailed` = 查表抛错（沿用旧语义：warn 一行、
 * 不做订阅诊断，由调用方静默放弃）。
 */
async function listHostEventTargetsWaitingForChannels(deliveryService, event, {
  logger,
  setTimer = setTimeout,
  unrefTimer = true,
  pollMs = HOST_EVENT_CHANNEL_POLL_MS,
  budgetMs = HOST_EVENT_CHANNEL_WAIT_BUDGET_MS,
} = {}) {
  let lookupFailed = false;
  const lookup = async () => {
    try {
      return await deliveryService.listStartupNotificationTargets(event);
    } catch (error) {
      lookupFailed = true;
      logger.warn?.(`[dsh-im] ignored ${event} notification lookup failure [${error?.code ?? error?.name}]`);
      return [];
    }
  };
  let targets = await lookup();
  let waited = false;
  // 渠道挂载等待：0 渠道注册 + 空表 = 渠道还没挂载，逐次重查直到渠道就位/
  // 目标出现/预算耗尽；有渠道注册后的空表就是真实答案，立即退出。
  if (targets.length === 0 && registeredChannelCountOf(deliveryService) === 0) {
    const deadline = Date.now() + budgetMs;
    while (targets.length === 0
      && registeredChannelCountOf(deliveryService) === 0
      && Date.now() < deadline) {
      await unrefSleep(setTimer, pollMs, unrefTimer);
      waited = true;
      targets = await lookup();
    }
  }
  return { targets, waited, lookupFailed };
}

/**
 * 「宿主事件一个接收目标都没有」的可诊断日志。两种情况必须区分开：
 *   (a) 没有任何机器人勾选该事件 —— 正常配置，debug 一行即可；
 *   (b) 有机器人勾选、却解析不到任何接收目标 —— 异常，必须 warn，并带上
 *       勾选该事件的 channel:botId 列表和每个机器人的失败原因。
 * 诊断由投递服务的只读方法 `listNotificationSubscribers` 提供；它失败（或老版本
 * 服务没有这个方法）只能降级成一条 warn，绝不能让 fail-open 的通知流程抛错。
 */
async function reportHostEventWithoutTargets(deliveryService, event, logger) {
  const prefix = `[dsh-im][事件通知] event=${event}`;
  if (typeof deliveryService.listNotificationSubscribers !== 'function') {
    logger.debug?.(`${prefix} no recipient subscribed=unknown reason=diagnostic-unavailable`);
    return;
  }
  let subscribers;
  try {
    subscribers = await deliveryService.listNotificationSubscribers(event);
  } catch (error) {
    logger.warn?.(
      `${prefix} no recipient subscribed=unknown reason=diagnostic-failed`
        + ` error=${error?.code ?? error?.name ?? error?.message ?? String(error)}`,
    );
    return;
  }
  const unresolved = Array.isArray(subscribers) ? subscribers : [];
  if (unresolved.length === 0) {
    // (a) 没有订阅者：正常的「没人勾」，不是故障。channels=N 帮助回答
    // 「当时到底有没有渠道在位」，空表结论只有在渠道注册后才真实可信。
    logger.debug?.(
      `${prefix} no recipient subscribed=0 reason=no-subscriber`
        + ` channels=${registeredChannelCountOf(deliveryService) ?? '?'}`,
    );
    return;
  }
  // (b) 有订阅者但谁也发不出去：配置问题，必须能直接回答「为什么没收到」。
  logger.warn?.(
    '[dsh-im][事件通知][无接收者] host event dropped'
      + ` event=${event} subscribed=${unresolved.length}`
      + ` bots=${unresolved.map((entry) => `${entry?.channel ?? '?'}:${entry?.botId ?? '?'}`).join(',')}`
      + ` reasons=${[...new Set(unresolved.map((entry) => entry?.reason ?? 'unknown'))].join(',')}`
      + ' recipient=0 fallback=bot-self-unavailable',
  );
}

/**
 * Send one host-level notice (startup/shutdown/crash) to every bot that
 * checked `event`. Host events are workspace-independent, so the recipient
 * lookup is the same listing the startup notice uses. `text` is always the
 * historical flat text (non-Feishu channels receive it byte for byte); the
 * optional structured `notice` only rides along for channels that can render
 * severity styling.
 *
 * **宿主级通知刻意不入投递队列**：这些通知发生在「进程正在启动 / 正在退出」
 * 的时刻，排队会让它排在一个即将消失的进程后面（退出路径 ~3 秒就强制走人），
 * 等于把通知丢给一个不会再有下一拍的队列。因此这里保持直接发送：best-effort，
 * 查表/发送失败只 warn，不抛。三个事件本身一次宿主生命周期各一条，不存在需要
 * 靠队列削峰的突发量。Returns the delivered count.
 */
export async function sendHostEventNotice(deliveryService, event, text, {
  logger = console,
  notice = null,
  actionProviders = null,
  notificationProviders = null,
  notificationProviderConfig = null,
  waitChannels = false,
  setTimer = setTimeout,
} = {}) {
  // lookupFailed 必须在本作用域声明：ESM 严格模式下解构赋值给未声明标识符
  // 会直接 ReferenceError，让崩溃对账路径（waitChannels=true）整个炸掉。
  let targets;
  let lookupFailed = false;
  if (waitChannels) {
    // 崩溃对账这类启动极早期的宿主事件：允许有界等渠道挂载后再下「无人订阅」
    // 的结论（见 listHostEventTargetsWaitingForChannels）；查表抛错沿用旧
    // 语义——warn 一行后静默放弃，不做订阅诊断。
    ({ targets, lookupFailed } = await listHostEventTargetsWaitingForChannels(deliveryService, event, {
      logger, setTimer,
    }));
    if (lookupFailed) return 0;
  } else {
    try {
      targets = await deliveryService.listStartupNotificationTargets(event);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored ${event} notification lookup failure [${error?.code ?? error?.name}]`);
      return 0;
    }
  }
  // 没有接收目标就没有「这次通知」：不调用提供者（与回合通知一致）。
  if (targets.length === 0) {
    await reportHostEventWithoutTargets(deliveryService, event, logger);
    return 0;
  }
  // 发送前管线：宿主级事件没有会话，sessionId/workspace/workspaceLabel 一律 null，
  // 因此带 workspaces 过滤的提供者不会命中（与通知提供者的过滤口径一致）。
  // 跑在发送之前：取消不产生任何一条发送。
  const injection = await runNotificationProviders(notificationProviders, {
    event,
    sessionId: null,
    workspace: null,
    workspaceLabel: null,
    title: null,
    severity: notice?.severity ?? null,
    text,
    notice,
    channels: fanOutChannels(targets),
  }, {
    logger,
    resolveTimeoutMs: resolveInjectionTimeout(notificationProviderConfig),
  });
  if (injection.cancelled) return 0;
  const options = await hostEventSendOptions(event, { actionProviders, logger, notice: injection.notice });

  const results = await Promise.allSettled(targets.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, injection.text, options,
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] ${event} notification delivery failed for ${failed.length}/${targets.length} target(s)`,
    );
  }
  await sendAdditionalNotices(deliveryService, targets, injection.additions, { event, logger });
  return targets.length;
}

/**
 * Announce one DSH host boot to every bot that checked the startup event. A
 * plugin re-mounted into a long-running host is not a boot, and with no
 * subscriber nothing is scheduled at all — no timer, no send. The notice is
 * workspace-independent (delivered even to unbound bots) and best-effort: a
 * failed target is warned about, never thrown. When the first lookup is empty
 * while no channel adapter has mounted yet — the plugin applies before the
 * channels, so an empty table there means "channels still connecting", not
 * "nobody subscribed" — the lookup polls on a bounded budget
 * (HOST_EVENT_CHANNEL_WAIT_BUDGET_MS) until a channel mounts, targets appear,
 * or the budget runs out. All timers are unref'd so a host shutdown is never
 * delayed by the pending notice. Resolves once the send pass finished;
 * resolves null when nothing was scheduled.
 */
export async function scheduleStartupNotice(deliveryService, {
  logger = console,
  uptime = () => process.uptime(),
  delayMs = STARTUP_NOTICE_DELAY_MS,
  setTimer = setTimeout,
  unrefTimer = true,
  actionProviders = null,
  notificationProviders = null,
  notificationProviderConfig = null,
} = {}) {
  // A startup belongs to a freshly booted host; a later plugin reload must
  // stay silent, so the uptime gate comes before any lookup.
  if (!(uptime() < STARTUP_UPTIME_LIMIT_SECONDS)) return null;
  const waitOnce = (ms = delayMs) => unrefSleep(setTimer, ms, unrefTimer);
  // 目标为空不再直接当成「没人订阅」：插件 apply 早于渠道挂载，启动极早期
  // 的空表与「渠道还没挂载」是同一件事（详见
  // listHostEventTargetsWaitingForChannels）。这里先有界等渠道就位；一旦有
  // 渠道注册而目标仍为空（或预算耗尽），才落到下面的订阅诊断，此时结论才
  // 真实可信。只发送一次：拿到目标就走发送路径，不做多次扇出。
  const { targets, waited, lookupFailed } = await listHostEventTargetsWaitingForChannels(deliveryService, 'startup', {
    logger, setTimer, unrefTimer,
  });
  if (lookupFailed) return null;
  if (targets.length === 0) {
    // 渠道就位（或预算耗尽）后仍一个接收目标都解析不出来：不能再静默返回。
    // 区分「没人勾选 startup」（正常，debug）与「勾了却解析不到接收目标」
    // （异常，warn + 订阅者清单）。
    await reportHostEventWithoutTargets(deliveryService, 'startup', logger);
    return null;
  }
  const startup = startupNotice();
  // 渠道就位后仍留一段稳定时间再发（查表为空等到目标的那条路径除外——等待
  // 本身已经给了渠道挂载与稳定的时间，行为不回退）。
  if (!waited) await waitOnce();
  // 发送前管线与回合通知同一套规则：宿主事件不带会话/工作区。
  const injection = await runNotificationProviders(notificationProviders, {
    event: 'startup',
    sessionId: null,
    workspace: null,
    workspaceLabel: null,
    title: null,
    severity: startup.notice?.severity ?? null,
    text: startup.text,
    notice: startup.notice,
    channels: fanOutChannels(targets),
  }, {
    logger,
    resolveTimeoutMs: resolveInjectionTimeout(notificationProviderConfig),
  });
  if (injection.cancelled) return 0;
  const options = await hostEventSendOptions('startup', {
    actionProviders, logger, notice: injection.notice,
  });

  const results = await Promise.allSettled(targets.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, injection.text, options,
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] startup notification delivery failed for ${failed.length}/${targets.length} target(s)`,
    );
  }
  await sendAdditionalNotices(deliveryService, targets, injection.additions, {
    event: 'startup', logger,
  });
  // 成功路径补一行 info：历史上成功时零日志，出事时无法回答「到底发没发」。
  // 记录事件名与发送目标数（扇出结果逐目标的成败已由上面的 warn/debug 覆盖）。
  logger.info?.(`[dsh-im][事件通知] host event notice sent event=startup targets=${targets.length}`);
  return targets.length;
}

export function createWorkspaceNotifier({
  deliveryService, logger = console, inputScope, workspaceEntries = null, queue = null,
  actionProviders = null, notificationActions = null,
  notificationProviders = null, notificationProviderConfig = null,
  firstPromptFile = null, sessionNoticeTopicFile = null,
}) {
  const turns = new Map();
  // 投递队列（可选注入的协作者）：一条「已决定要发的通知」进队后由它负责顺序与
  // 节流，配额不再是丢弃理由。生产装配（installWorkspaceNotifier / index.mjs）
  // 必定注入；不注入（既有单测/纯内存用法）时 notify 直接发送，行为与改造前
  // 一致（除了不再有任何限流丢弃）。
  // 队列的族级压发口径不变：压发发生在入队**之前**，队列只负责「这一条」。
  const deliveryQueue = queue ?? null;
  const sent = new Set();
  const firstPrompts = new Map();
  // 首条提示词磁盘存档（可选注入）：生产路径由 installWorkspaceNotifier 传
  // 入 `$DSH_HOME/integrations/dsh-im/` 下的存档文件；不传（既有单测/纯内存
  // 用法）时零文件副作用，行为与纯内存版一致。创建时 best-effort 回填内存
  // Map：文件缺失/损坏/版本不符都当空档案，绝不影响通知链路；回填后
  // rememberFirstPrompt 的「只记第一条」守卫（has 检查）跨重启仍然成立，
  // 中途消息覆盖不了存档里的首条提示词。
  const firstPromptStore = firstPromptFile
    ? createFirstPromptStore({ file: firstPromptFile, logger, snapshot: () => firstPrompts })
    : null;
  if (firstPromptStore) {
    for (const [archivedSession, archivedPrompt] of firstPromptStore.load()) {
      firstPrompts.set(archivedSession, archivedPrompt);
    }
  }
  // 非 IM 会话通知聚合话题的磁盘存档（可选注入）：与 first-prompt-store 同目录
  // 惯例。创建时 best-effort 回填并挂到 deliveryService；不传（既有单测/纯内存
  // 用法）时零文件副作用，话题合成能力降级为「不建话题」，其余行为不变。
  const sessionNoticeTopicStore = sessionNoticeTopicFile
    ? createSessionNoticeTopicStore({ file: sessionNoticeTopicFile, logger })
    : null;
  if (sessionNoticeTopicStore) {
    sessionNoticeTopicStore.load();
    deliveryService?.attachSessionNoticeTopicStore?.(sessionNoticeTopicStore);
  }
  // 会话血缘（父/子/孙）：Session id → 直接父 Session id（null = 已知根）。
  // 只活在本进程里，上限 MAX_SESSION_PARENTS，先入先出淘汰（同 firstPrompts）。
  const sessionParents = new Map();
  // 族内去重记账：familyKey → 已投递成功的阈值集合；窗口结束（族内不再有
  // 任何回合在跑）时删掉，下一次工作重新从零计数。
  const familyFired = new Map();
  // 同族同阈值正在投递的窗口：键是 `familyKey\0minutes`，值是会在投递结束时
  // 落定的 Promise<boolean>（是否真的投递出去了）。它只用来串行化并发的同阈值
  // 到点事件——失败时不记账，等它的兄弟看到 false 后照常补发。
  const familyInflight = new Map();
  // 族上「待发完成/失败通知」：familyKey → 父会话那一回合的发送快照。
  //
  // 为什么需要：父会话的 turn/end 先到、子代理（乃至孙代理）还在干活时，IM 侧
  // 立刻收到的「任务完成」是假的——父会话只是把活派下去了；而子代理真正干完
  // 那一刻反而完全静默（子代理会话自己不产通知）。所以族里还有活动回合时把
  // 这条通知压在这里，等最后一个活动回合结束时只发一条，正文取父会话那一回合
  // 的最终回复。同族只留最新一份快照（父会话中途又跑一回合就覆盖），整族一次
  // 连续活动窗口内至多一条。只活在内存里：宿主重启即丢，与超时通知记账同口径。
  const pendingFamilyNotices = new Map();
  // 压住期间的两种复查计时器（都与 pending 同生命周期，句柄一律 unref，绝不阻止
  // 宿主退出；pending 被覆盖/补发/淘汰/close() 时一并清掉，不会残留）：
  // - deferTimers（A）：familyKey → 一次性短延时复查句柄（派生工具场景）；
  // - holdTimers（B）：familyKey → 循环复查句柄（每次到点重新 arm）。
  const deferTimers = new Map();
  const holdTimers = new Map();
  let closed = false;
  // The registry lives on the delivery service (one per process); the option
  // exists so a caller can inject one explicitly. Without a registry the
  // collector still emits dsh-im's own buttons and never calls a provider.
  const providerRegistry = actionProviders ?? deliveryService?.actionProviders ?? null;
  const configuredResolveTimeoutMs = notificationActions?.resolveTimeoutMs;
  const resolveTimeoutMs = typeof configuredResolveTimeoutMs === 'number'
    && Number.isFinite(configuredResolveTimeoutMs) && configuredResolveTimeoutMs > 0
    ? configuredResolveTimeoutMs
    : NOTIFICATION_RESOLVE_TIMEOUT_MS;
  // 发送前注入用的注册表与时限：注册表同样是进程内单例（由 host 插件创建并传
  // 进来），没有注册表时管线直接跳过，行为与没有这个功能时逐字节一致。
  const injectionProviders = notificationProviders ?? null;
  const injectionTimeoutMs = resolveInjectionTimeout(notificationProviderConfig);

  const remember = (key) => {
    sent.add(key);
    if (sent.size > 2_000) {
      const oldest = sent.values().next().value;
      if (oldest !== undefined) sent.delete(oldest);
    }
  };

  const rememberFirstPrompt = (sessionId, event) => {
    const text = promptTextOf(event);
    if (!text || firstPrompts.has(sessionId)) return;
    firstPrompts.set(sessionId, clip(text, MAX_PROMPT_LENGTH));
    while (firstPrompts.size > MAX_FIRST_PROMPTS) {
      const oldest = firstPrompts.keys().next().value;
      if (oldest === undefined) break;
      firstPrompts.delete(oldest);
    }
    // 真正新记了一条才标脏 + 排程写：debounce 窗口内的多次记录合并为一次
    // 全量原子落盘（快照读取器指向内存 Map，写盘时取当下值）。没有存档时
    // 是 no-op，通知行为不变。
    firstPromptStore?.markDirty();
  };

  // ---- 会话血缘（父/子/孙）----
  // 每处理一次会话事件就把 header.parentSession 记下来（只认字符串）。自我
  // 引用按「没有父」记 null；父链上的成环由 resolveFamilyKey 的环保护兜住。
  const rememberParent = (sessionId, session) => {
    const parent = session?.header?.parentSession;
    const direct = typeof parent === 'string' && parent && parent !== sessionId ? parent : null;
    if (direct === null && sessionParents.has(sessionId)) {
      // 已经知道父（或已知是根）就不再被后来的快照覆盖：父链不随时间变化。
      return;
    }
    // 子代理会话缺 header.parentSession（DSH 里该字段是 optional）时，族关系会
    // 退化：父会话查不到这条血缘就不再压它的完成通知（假完成照发、子代理真干完
    // 仍静默）。这里只记一条 warn 便于诊断（每个会话一次，不含任何用户内容）。
    if (direct === null && session?.header?.origin === 'subagent') {
      logger.warn?.(
        '[dsh-im][事件通知][完成通知][族级压发] subagent session without header.parentSession'
          + ` session=${sessionId}`,
      );
    }
    sessionParents.set(sessionId, direct);
    while (sessionParents.size > MAX_SESSION_PARENTS) {
      const oldest = sessionParents.keys().next().value;
      if (oldest === undefined) break;
      sessionParents.delete(oldest);
    }
  };

  /**
   * 一次连续活动窗口的血缘键：从直接父会话开始沿已记录的父链向上走（最长
   * MAX_FAMILY_DEPTH 层，带环保护），走到尽头的那个会话 id 就是 familyKey。
   *
   * - 无父（自己就是根）：familyKey = 自身 sessionId；
   * - 父从未见过其事件（映射里没有）：familyKey = 直接父 id，这样同父的兄弟
   *   会话即使父会话本身没记到，也能共享同一个键去重；
   * - 成环：取这一圈里字典序最小的 id，环上每个成员解析出同一个键。
   */
  const resolveFamilyKey = (sessionId) => {
    const parent = sessionParents.get(sessionId);
    if (!parent) return sessionId;
    const seen = new Set([sessionId]);
    let current = parent;
    for (let depth = 0; depth < MAX_FAMILY_DEPTH; depth += 1) {
      if (seen.has(current)) return [...seen].sort()[0];
      seen.add(current);
      const up = sessionParents.get(current);
      if (!up) return current;
      current = up;
    }
    // 层数触顶：停在当前节点，异常深的父链不能拖住 turn/start。
    logger.debug?.(`[dsh-im] session family walk hit ${MAX_FAMILY_DEPTH} levels (session=${sessionId})`);
    return current;
  };

  /** 记录一次真正投递成功的族内阈值；同一族同一阈值只记一次。 */
  const rememberFamilyFire = (familyKey, minutes) => {
    let fired = familyFired.get(familyKey);
    if (!fired) {
      fired = new Set();
      familyFired.set(familyKey, fired);
    }
    fired.add(minutes);
  };

  /** 族内窗口结束判定：turns 里再没有同 familyKey 的活动回合才清掉记账。 */
  const releaseFamily = (familyKey) => {
    if (typeof familyKey !== 'string' || !familyKey) return;
    for (const state of turns.values()) {
      if (state.familyKey === familyKey) return;
    }
    familyFired.delete(familyKey);
  };

  // ---- 会话超时通知（timeout 事件）----
  // 每个会话每回合为「勾选 timeout 且绑定命中该会话 cwd 的机器人」该类型阈值
  // 的并集里每个阈值各安排一个一次性计时器（unref），到点回合仍未结束才发。
  //
  // 去重有两层：
  // 1. 每会话每回合每阈值至多一条（sent 键 sessionId:turn:timeout:minutes）；
  // 2. **族内去重**（familyFired）：父子/祖孙会话共享 familyKey，在一次连续
  //    活动窗口内（族内任一会话的回合还在跑）同一阈值只发一条，由先到点者发。
  //    不同阈值各自独立（主 [40] + 子 [120] 仍各发一条），比对只看阈值数值，
  //    与通知来自主会话还是子会话无关。族内同阈值的记账只在实际投递成功后
  //    写入（notify 返回 true），族内工作区不同、其中一个没有接收者的会话因此
  //    不会把整族的通知吞掉。
  //
  // 计时器与记账都只活在内存里：宿主重启即消失，重启后不再有旧回合的 state，
  // 天然不会补发陈旧通知。
  const timeoutTimers = new Map();
  // 提问挂起顺延：问题挂到聊天上等待用户回答的整段时间不计超时；同回合再
  // 收到 user/message（append，回答或排队消息都算）时重新安排全部阈值。
  const pendingQuestions = new Set();

  const clearTimeoutTimers = (sessionId) => {
    const timers = timeoutTimers.get(sessionId);
    if (timers === undefined) return;
    for (const timer of timers.values()) clearTimeout(timer);
    timeoutTimers.delete(sessionId);
  };

  const workspaceEntriesNow = () => {
    if (typeof workspaceEntries !== 'function') return [];
    try {
      return workspaceEntries() ?? [];
    } catch {
      return [];
    }
  };

  const fireTimeoutNotice = async (state, minutes) => {
    const sessionId = state.sessionId;
    if (closed || pendingQuestions.has(sessionId)) return;
    // 到点时校验登记仍属同一回合：turn/end 已清 state、新回合已换 state、
    // 提问挂起顺延中——都不发。state 是逐回合重建的对象，身份比较足够。
    if (turns.get(sessionId) !== state) return;
    // 族内去重（父/子/孙共享 familyKey）：同一阈值在一次连续活动窗口内只发
    // 一条，先到点者发。跳过原因只写 debug 日志（含 sessionId 与分钟数，不带
    // 用户可见内容）。
    const familyKey = state.familyKey ?? sessionId;
    const inflightKey = `${familyKey}\u0000${minutes}`;
    const skipInFamily = (reason) => {
      logger.debug?.(
        `[dsh-im] session-timeout notice skipped (${reason})`
          + ` session=${sessionId} minutes=${minutes}`,
      );
    };
    // 同族同阈值：已记过就跳过；另一条同阈值的族内通知正在投递时等它的结果
    // ——成功则本条跳过，失败（没有接收者 / 队列没发出去 / 查询失败）则
    // 本条照常补发，不让一次空投递吞掉整族通知。
    for (;;) {
      if (familyFired.get(familyKey)?.has(minutes)) {
        skipInFamily('delivered-in-family');
        return;
      }
      const pending = familyInflight.get(inflightKey);
      if (!pending) break;
      if (await pending) {
        skipInFamily('delivered-in-family');
        return;
      }
    }
    // 等待期间回合可能已经结束 / notifier 已关闭：等完再确认一次身份，不补发
    // 已经不属于这次活动的通知。
    if (closed || pendingQuestions.has(sessionId) || turns.get(sessionId) !== state) return;
    let settleInflight;
    const inflight = new Promise((resolveInflight) => { settleInflight = resolveInflight; });
    familyInflight.set(inflightKey, inflight);
    let delivered = false;
    try {
      const label = workspaceLabel(state.workspace, workspaceEntriesNow());
      const title = sessionTitle(state.session);
      const isSub = state.session?.header?.origin === 'subagent';
      // 模型兜底：回合里没收到过 request/header（进程刚重启错过、事件缺口）时，
      // 有界读一次 session.models() 的 current；仍拿不到就落「—」。
      const model = state.model ?? await readSessionModel(state.session);
      const metrics = timeoutMetricsLines({ ...state, model });
      const hint = timeoutBodyHint(state);
      const notice = timeoutNotice({
        label,
        title,
        sessionId: state.sessionId,
        firstPrompt: firstPromptOf(firstPrompts, sessionId, state.triggerKind),
        prompt: state.prompt,
        startedAt: state.startedAt,
        minutes,
        isSub,
        metrics,
        hint,
      });
      delivered = await notify(state.session, state, 'timeout', notice.text, {
        severity: 'info',
        notice: { ...notice.notice, noticeId: randomUUID() },
        title,
        label,
        // 去重键含阈值：同一回合的每条阈值各发一条，重排后同阈值不重复发。
        dedupeSuffix: minutes,
      });
      // 只有实际投递成功才在族内记这一条阈值：工作区绑定不同、其中一个会话
      // 没有接收者的族，仍能让别的会话各自投递。
      if (delivered) rememberFamilyFire(familyKey, minutes);
    } finally {
      if (familyInflight.get(inflightKey) === inflight) familyInflight.delete(inflightKey);
      // 等待者拿到真实结果（异常照旧抛出，由计时器回调的 catch 记一条 warn）。
      settleInflight(delivered === true);
    }
  };

  const armTimeoutTimers = async (state) => {
    const sessionId = state.sessionId;
    clearTimeoutTimers(sessionId);
    const workspace = state.workspace;
    if (!workspace || typeof deliveryService?.timeoutNoticeThresholdsFor !== 'function') return;
    const isSub = state.session?.header?.origin === 'subagent';
    let thresholds;
    try {
      thresholds = await deliveryService.timeoutNoticeThresholdsFor(workspace, isSub);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored session-timeout lookup failure [${error?.code ?? error?.name}]`);
      return;
    }
    if (closed || pendingQuestions.has(sessionId)) return;
    if (turns.get(sessionId) !== state) return;
    if (!Array.isArray(thresholds)) return;
    const timers = new Map();
    for (const minutes of thresholds) {
      if (!Number.isInteger(minutes) || minutes <= 0 || timers.has(minutes)) continue;
      const timer = setTimeout(() => {
        // 只处理仍然登记在册的那一次安排：被清理/替换过的计时器是陈旧的。
        const registered = timeoutTimers.get(sessionId);
        if (registered?.get(minutes) !== timer) return;
        registered.delete(minutes);
        if (registered.size === 0) timeoutTimers.delete(sessionId);
        void fireTimeoutNotice(state, minutes).catch((error) => {
          logger.warn?.(`[dsh-im] session-timeout notice failed [${error?.code ?? error?.name}]`);
        });
      }, minutes * 60_000);
      timer?.unref?.();
      timers.set(minutes, timer);
    }
    if (timers.size > 0) timeoutTimers.set(sessionId, timers);
  };

  const targetsFor = async (sessionId, workspace, event) => {
    const matches = await deliveryService.listWorkspaceNotificationTargets(workspace, event);
    if (matches.length === 0) return [];
    let synced = [];
    try {
      synced = await deliveryService.listSessionSyncTargets(sessionId);
    } catch {
      synced = [];
    }
    return matches.filter((match) => !synced.some((target) => (
      target.botId === match.botId && target.targetId === match.targetId
    )));
  };

  /**
   * 一次通知扇出。返回布尔：真正把通知交出去（入队）才是 true——没有工作区、
   * 本回合已发过同键通知、接收者查询失败、发送前管线取消、无接收者都是 false。
   * completed/failed 路径不看返回值（与历史行为逐字一致），只有超时通知的族内
   * 记账用它决定「这条阈值算不算发过了」。
   */
  const notify = async (session, state, event, text, {
    severity = 'success', error = null, notice = null, title = null, label = null,
    dedupeSuffix = null,
  } = {}) => {
    const workspace = state.workspace;
    if (!workspace) return false;
    // 去重键默认是「会话:回合:事件」；超时通知按阈值各发一条，用可选的
    // dedupeSuffix 把阈值拼进去（completed/failed/question 的键保持不变）。
    const key = dedupeSuffix === null
      ? `${state.sessionId}:${state.turn}:${event}`
      : `${state.sessionId}:${state.turn}:${event}:${dedupeSuffix}`;
    if (sent.has(key)) return false;
    let targets;
    try {
      targets = await targetsFor(state.sessionId, workspace, event);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored workspace notification lookup failure [${error?.code ?? error?.name}]`);
      return false;
    }
    // IM 创建的会话：事件通知回投到创建该会话的 IM 独立聊天/话题（例如 /new
    // 创建的飞书话题），而不是发送 /new 的地方。解析失败/无来源一律保持既有
    // 工作区通知目标扇出，零回归；同一聊天的工作区目标让位，避免主 feed 与
    // 话题里重复出现同一条通知。
    let origin = null;
    if (typeof deliveryService?.resolveSessionOriginTarget === 'function') {
      try {
        origin = await deliveryService.resolveSessionOriginTarget(state.sessionId);
      } catch (error) {
        logger.debug?.(`[dsh-im] ignored session origin lookup [${error?.code ?? error?.name}]`);
      }
    }
    // 非 IM 会话（Web/CLI/Desktop 发起，无来源聊天）：首次超时/完成/失败时给
    // 会话合成一个通知聚合话题，把这条通知也送进话题；此后所有事件都按来源
    // 回投同一话题。话题创建失败/渠道不支持时保持既有主 feed 扇出（零回归）。
    if (!origin && TOPIC_SYNTH_EVENTS.has(event)
      && typeof deliveryService?.ensureSessionNoticeTopic === 'function') {
      try {
        const rootNotice = sessionNoticeTopicRoot({
          label: label ?? workspaceLabel(workspace, workspaceEntriesNow()),
          title: title ?? sessionTitle(state.session),
          sessionId: state.sessionId,
          firstPrompt: firstPromptOf(firstPrompts, state.sessionId, state.triggerKind),
          prompt: state.prompt,
          startedAt: state.startedAt,
        });
        origin = await deliveryService.ensureSessionNoticeTopic(
          state.sessionId, workspace, rootNotice, { event, targets },
        );
      } catch (error) {
        logger.debug?.(`[dsh-im] ignored session notice topic creation [${error?.code ?? error?.name}]`);
      }
    }
    if (origin) {
      const sameRoute = (match) => match.botId === origin.botId
        && match.target?.kind === origin.target.kind
        && (match.target?.route?.chatId ?? null) === (origin.route?.chatId ?? null)
        && (match.target?.route?.openId ?? null) === (origin.route?.openId ?? null);
      targets = [...targets.filter((match) => !sameRoute(match)), origin];
    }
    if (targets.length === 0) {
      // No recipient: the fan-out silently returning used to leave the "why did
      // nothing arrive" question unanswered. Warn with the facts needed to act
      // (event, workspace, session) — a bot that checked an event but has no
      // 接收目标 now falls back to 机器人本体 inside the delivery service, so
      // reaching this line means even that derivation had nothing to send to.
      logger.warn?.(
        '[dsh-im][事件通知][无接收者] notification dropped'
          + ` event=${event} workspace="${workspace}" session=${state.sessionId}`
          + ' recipient=0 fallback=bot-self-unavailable',
      );
      return false;
    }
    const entries = workspaceEntriesNow();
    const workspaceLabelText = label ?? workspaceLabel(workspace, entries);
    // Provider buttons are collected once per notification, not once per
    // target: one fan-out is one user-visible notification (§4.6).
    const notificationId = randomUUID();
    // 发送前管线（本功能的扩展点）：别的插件可以在这里改写正文/结构化通知、
    // 追加要发送的通知，或者取消整次扇出。取消发生在 remember(key) 与入队之前：
    // 不产生队列条目、不发送、不收集按钮。管线失败一律 fail-open
    // （见 notification-injection.mjs），不会挡住原通知。
    const injection = await runNotificationProviders(injectionProviders, {
      event,
      notificationId,
      sessionId: state.sessionId,
      workspace,
      workspaceLabel: workspaceLabelText,
      title: title ?? sessionTitle(state.session),
      severity,
      text,
      notice,
      channels: fanOutChannels(targets),
    }, { logger, resolveTimeoutMs: injectionTimeoutMs });
    if (injection.cancelled) return false;
    const noticeText = injection.text;
    remember(key);
    // 每个目标一条队列条目：配额不再拦通知（改造前这里有令牌桶 + 同错误合并，
    // 拦下就丢、只写一行 debug）。队列按 (bot,target) 串行投递，顺序/上限/节流
    // 全在 notification-queue.mjs 里，这里只负责「把这一条交出去并等结果」。
    // 按钮收集用**全部**目标（准入集合已不存在），保持「一次扇出 = 一条用户可见
    // 通知、按钮只收集一次」的既有口径。
    const buttons = await collectNoticeButtons({
      event,
      context: {
        event,
        notificationId,
        sessionId: state.sessionId,
        workspace,
        workspaceLabel: workspaceLabelText,
        title: title ?? sessionTitle(state.session),
        severity,
        text: noticeText,
        channels: fanOutChannels(targets),
      },
      actionProviders: providerRegistry,
      sessionId: state.sessionId,
      logger,
      resolveTimeoutMs,
    });
    // notice 与 actions 共存：notice 决定飞书样式卡（severity/横幅），actions
    // 决定按钮区。没有按钮时保持 severity 线的原形状，没有 notice 时保持
    // 操作按钮线的原形状——两条线各自的无回归路径都不变。
    const base = noticeDeliveryOptions(injection.notice);
    const options = buttons && buttons.length > 0
      ? {
        ...base,
        actions: {
          notificationId,
          ...(validSessionId(state.sessionId) ? { sessionId: state.sessionId } : {}),
          buttons,
        },
      }
      : base;

    const results = await Promise.all(targets.map((match) => {
      const targetOptions = match.originTopic ? { ...options, originTopic: match.originTopic } : options;
      const send = () => deliveryService.sendWorkspaceNotice(match.botId, match.target, noticeText, targetOptions);
      if (deliveryQueue === null) return Promise.resolve().then(send).then(() => true, () => false);
      return deliveryQueue.enqueue({
        botId: match.botId,
        targetId: match.targetId,
        // 会话键就是 sessionId：同一会话内严格 FIFO，跨会话最新优先。
        sessionId: state.sessionId,
        error,
        deliver: send,
      });
    }));
    const failed = results.filter((delivered) => delivered !== true);
    if (failed.length > 0) {
      logger.warn?.(
        `[dsh-im] workspace notification delivery failed for ${failed.length}/${targets.length} target(s)`,
      );
    }
    // 追加通知：主通知发出后按同一批目标 best-effort 补发，不带按钮、不再排队
    // （同一条用户可见通知的补充行，已按顺序跟在主通知后面），单条失败只 warn。
    await sendAdditionalNotices(deliveryService, targets, injection.additions, { event, logger });
    return true;
  };

  /**
   * 族里是否还有本会话之外的「活动」回合（`turns` 每会话至多一个 state）。判定
   * 口径与超时通知的族内窗口一致（同 `familyKey` 即同一次连续活动窗口），但多了
   * 一层活动时限（B）：某条 state 的最近一次模型/工具活动（没有就退回 turn/start
   * 时刻）距今超过 STALE_FAMILY_TURN_MS 就按「不活动」处理并记一条 debug——
   * 子会话的 turn/end 丢了（进程被杀、事件缺口）时它会让族永远「活动」，父会话
   * 后续的全部完成通知都会一直压到宿主重启（永久静默）；时限一到就退化为不活动，
   * 由调用方立刻发或交给周期性复查补发。超时成员的 debug 只带 id 与静默分钟数，
   * 不含任何用户内容。
   */
  const hasActiveFamilyTurns = (familyKey, sessionId) => {
    const now = Date.now();
    for (const [activeId, active] of turns) {
      if (activeId === sessionId) continue;
      if ((active.familyKey ?? activeId) !== familyKey) continue;
      const lastAt = active.lastActivityAt ?? active.startedAt;
      const silentMs = Number.isFinite(lastAt) ? now - lastAt : 0;
      if (silentMs <= STALE_FAMILY_TURN_MS) return true;
      logger.debug?.(
        '[dsh-im][事件通知][完成通知][族级压发] stale-turn ignored'
          + ` family=${familyKey} session=${activeId} silent=${Math.round(silentMs / 60_000)}min`,
      );
    }
    return false;
  };

  // ---- 压住期间的复查计时器（A/B）----
  // 两个 Map 只挂「族上确实有 pending」的键；所有句柄 unref，不阻止宿主退出。

  const clearDeferTimer = (familyKey) => {
    const timer = deferTimers.get(familyKey);
    if (timer === undefined) return;
    clearTimeout(timer);
    deferTimers.delete(familyKey);
  };

  const clearHoldTimer = (familyKey) => {
    const timer = holdTimers.get(familyKey);
    if (timer === undefined) return;
    clearTimeout(timer);
    holdTimers.delete(familyKey);
  };

  /** pending 的生命周期终点：补发/覆盖/淘汰/close 都走这里清干净两个计时器。 */
  const clearFamilyTimers = (familyKey) => {
    clearDeferTimer(familyKey);
    clearHoldTimer(familyKey);
  };

  /**
   * 定时器回调里的异常不能变成 unhandledRejection：记一条 warn 收尾（带 familyKey，
   * 不含用户内容）。补发本身走既有 notify()，失败语义与事件链里的发送一致。
   */
  const runFamilyRecheck = (familyKey, label, task) => {
    task().catch((error) => {
      logger.warn?.(
        `[dsh-im][事件通知][完成通知][族级压发] ${label} failed`
          + ` family=${familyKey} [${error?.code ?? error?.name}]`,
      );
    });
  };

  /**
   * 周期性复查（B）：pending 还在族上时每 HOLD_RECHECK_MS 复查一次——族已空闲
   * （含陈旧时限口径）就立刻补发，族仍活动就重新 arm。这样「丢了 turn/end」的族
   * 在 STALE_FAMILY_TURN_MS 之外最多再等一个复查周期就能收到父会话那条通知，
   * 不会永久静默；pending 不存在时不会空转（到点发现没 pending 就不再 arm）。
   * 注：flushPendingFamilyNotice 定义在本函数之后，只在定时器回调里调用。
   */
  const armHoldRecheck = (familyKey) => {
    if (closed) return;
    clearHoldTimer(familyKey);
    const timer = setTimeout(() => {
      holdTimers.delete(familyKey);
      runFamilyRecheck(familyKey, 'hold-recheck', async () => {
        if (closed) return;
        const pending = pendingFamilyNotices.get(familyKey);
        if (!pending) return;
        if (hasActiveFamilyTurns(familyKey, pending.state.sessionId)) {
          logger.debug?.(
            `[dsh-im][事件通知][完成通知][族级压发] hold-recheck still-active family=${familyKey}`,
          );
          armHoldRecheck(familyKey);
          return;
        }
        logger.debug?.(
          `[dsh-im][事件通知][完成通知][族级压发] hold-recheck idle family=${familyKey}`
            + ` session=${pending.state.sessionId}`,
        );
        await flushPendingFamilyNotice(familyKey);
      });
    }, HOLD_RECHECK_MS);
    timer?.unref?.();
    holdTimers.set(familyKey, timer);
  };

  /**
   * 派生工具短延时复查（A）：本回合调用过派生工具、但族当前看起来空闲时，先压住
   * 快照 SPAWNED_RECHECK_MS 再复查——子代理的 turn/start 可能还在事件队列里没被
   * 处理，立刻发就是假的「完成」。到点仍空闲（子代理根本没起来）才补发；族已
   * 活动就保持压住，交给子代理 turn/end（以及 B 的周期复查）。
   */
  const armSpawnedRecheck = (familyKey) => {
    if (closed) return;
    clearDeferTimer(familyKey);
    const timer = setTimeout(() => {
      deferTimers.delete(familyKey);
      runFamilyRecheck(familyKey, 'spawn-recheck', async () => {
        if (closed) return;
        const pending = pendingFamilyNotices.get(familyKey);
        if (!pending) return;
        if (hasActiveFamilyTurns(familyKey, pending.state.sessionId)) {
          logger.debug?.(
            `[dsh-im][事件通知][完成通知][族级压发] spawn-recheck kept family=${familyKey}`
              + ' (family active again)',
          );
          return;
        }
        logger.debug?.(
          `[dsh-im][事件通知][完成通知][族级压发] spawn-recheck idle family=${familyKey}`
            + ` session=${pending.state.sessionId}`,
        );
        await flushPendingFamilyNotice(familyKey);
      });
    }, SPAWNED_RECHECK_MS);
    timer?.unref?.();
    deferTimers.set(familyKey, timer);
  };

  /** 本回合是否调用过可能派生后台会话的工具（A 的判定输入）。 */
  const turnSpawnedAgents = (state) => {
    if (!(state.tools instanceof Set) || state.tools.size === 0) return false;
    for (const name of state.tools) {
      if (SPAWN_TOOLS.has(name)) return true;
    }
    return false;
  };

  /**
   * 记/覆盖族上的待发通知：同族只留最新一份快照（父会话又跑完一回合就覆盖，
   * 不堆积多条），族数超上限时淘汰「最久未更新的族」——写入是 delete+set，重复
   * 压住的族会被挪到插入序末尾，因此插入序即「最近压住优先」（LRU 语义），不是
   * 纯插入序的先入先出。压住的同时 arm 周期性复查（B），被淘汰/覆盖的族两侧
   * 计时器一并清掉。
   */
  const rememberPendingFamilyNotice = (familyKey, pending) => {
    pendingFamilyNotices.delete(familyKey);
    pendingFamilyNotices.set(familyKey, pending);
    armHoldRecheck(familyKey);
    while (pendingFamilyNotices.size > MAX_PENDING_FAMILY_NOTICES) {
      const oldest = pendingFamilyNotices.keys().next().value;
      if (oldest === undefined) break;
      pendingFamilyNotices.delete(oldest);
      clearFamilyTimers(oldest);
      logger.debug?.(
        `[dsh-im][事件通知][完成通知][族级压发] evicted family=${oldest}`
          + ` limit=${MAX_PENDING_FAMILY_NOTICES}`,
      );
    }
  };

  /**
   * 一条回合结束通知的完整发送快照。压住期间不再重算任何字段——时间与耗时都
   * 停在父会话 turn/end 那一刻，补发时正文/结构化 notice/noticeId 逐字复用。
   */
  const composeTurnNotice = (state, reason, outcome) => {
    const title = sessionTitle(state.session);
    const label = workspaceLabel(state.workspace, workspaceEntriesNow());
    const context = {
      label,
      title,
      sessionId: state.sessionId,
      firstPrompt: firstPromptOf(firstPrompts, state.sessionId, state.triggerKind),
      prompt: state.prompt,
      startedAt: state.startedAt,
    };
    // 通知实例 id：同一事件的多个投递目标共用一个 noticeId，飞书 bridge 侧
    // 再按 chatId 派生各自的状态键（见 presentNoticeCard）。
    const noticeId = randomUUID();
    if (outcome.family === 'completed') {
      const metrics = completionMetricsLines({
        model: state.model,
        steps: state.steps,
        toolCalls: state.toolCalls,
        usage: state.usage,
        contextWindow: state.contextWindow,
        pressureTokens: state.pressureTokens,
      });
      const completed = completedNotice({
        ...context,
        body: ceiling(state.assistant.text) || null,
        metrics,
      });
      return {
        event: 'completed',
        text: completed.text,
        severity: outcome.severity,
        notice: { ...completed.notice, noticeId },
        title,
        label,
        error: null,
      };
    }
    const failed = failureNotice({ ...context, reason, severity: outcome.severity });
    return {
      event: 'failed',
      text: failed.text,
      severity: outcome.severity,
      notice: { ...failed.notice, noticeId },
      title,
      label,
      // 同错误指纹（kind + message 头 80 字）：只在显式配置
      // `notificationLimits.errorMergeMs > 0` 时才会被投递队列合并掉，默认
      // （0）保留每一条失败通知的原文，不做任何内容丢弃。
      error: {
        kind: failureLabel(reason),
        message: reason?.error?.message ?? reason?.message ?? '',
      },
    };
  };

  /** 按快照真正投递一条通知：回投、限流、按钮、注入管线全走既有 notify 路径。 */
  const sendTurnNotice = async (state, composed) => {
    await notify(state.session, state, composed.event, composed.text, {
      severity: composed.severity,
      notice: composed.notice,
      title: composed.title,
      label: composed.label,
      ...(composed.error ? { error: composed.error } : {}),
    });
  };

  /**
   * 族里最后一个活动回合结束（某个子代理会话 turn/end）时补发压住的那条通知。
   * 取走 pending 是同步的：enqueue 只按会话串行，同族两条 subagent turn/end
   * 可能并行到这里——先取走的发，后到的看到空直接放弃，保证族内只发一条。
   * 补发即 pending 的生命周期终点：两个复查计时器一并清掉（不会残留空转）。
   */
  const flushPendingFamilyNotice = async (familyKey) => {
    const pending = pendingFamilyNotices.get(familyKey);
    if (!pending) {
      clearFamilyTimers(familyKey);
      return;
    }
    pendingFamilyNotices.delete(familyKey);
    clearFamilyTimers(familyKey);
    logger.debug?.(
      `[dsh-im][事件通知][完成通知][族级压发] flushed family=${familyKey}`
        + ` session=${pending.state.sessionId} event=${pending.event}`,
    );
    await sendTurnNotice(pending.state, pending);
  };

  const processEvent = async (sessionId, session, event, origin) => {
    if (closed || !event || typeof event !== 'object') return;
    // 血缘记忆入口：任何一次会话事件都带着 header.parentSession，记下来供
    // turn/start 解析 familyKey（父链可能在子会话开跑之后才被记到）。
    rememberParent(sessionId, session);
    if (event.type === 'turn/start') {
      const turn = event.data?.turn;
      if (!Number.isSafeInteger(turn)) return;
      const state = {
        sessionId,
        session,
        turn,
        step: null,
        origin: 'unknown',
        workspace: sessionWorkspace(session),
        startedAt: Date.now(),
        prompt: null,
        // 本回合第一条 user/message append 事件的来源 kind（无论 kind 是否
        // 'user'、无论有无文本都记）：取不到 firstPrompt 存档时按它给自解释
        // 兜底文案（firstPromptFallback），goal/schedule 等来源驱动的回合
        // 不再显示无信息的「—」。
        triggerKind: null,
        assistant: new AssistantTextAccumulator(),
        // 超时通知的性能字段（进程内事件累计，turn/end 随 state 一起消失）：
        // model 是最近一次 request/header 的调用配置（正在跑哪个模型），
        // steps 是 0 基的最大步号，usage 是回合内各次模型调用的 token 累计，
        // lastActivityAt/lastActivity 供「最后活动」与卡住判定使用。
        model: null,
        steps: null,
        toolCalls: 0,
        lastTool: null,
        usage: null,
        // 完成通知的上下文占用字段：contextWindow 来自 request/context 的 token
        // 上限，pressureTokens 是最近一次模型调用采样到的 prompt 侧 token
        // （input+cacheRead+cacheWrite，与 harness dsh-token-meter 同口径）。
        contextWindow: null,
        pressureTokens: null,
        lastActivityAt: null,
        lastActivity: null,
        // 本回合调用过的工具名（A：turn/end 时据此判断「这一回合有没有派生后台
        // 会话」——派生了就先短延时复查一次，别把假的「完成」立刻发出去）。
        tools: new Set(),
        // 血缘键：父子/祖孙同一个键，超时通知按它做族内去重（见 fireTimeoutNotice）。
        familyKey: resolveFamilyKey(sessionId),
      };
      turns.set(sessionId, state);
      // 会话超时通知：本回合每个生效阈值各一个一次性计时器。无工作区、无
      // 勾选 timeout 的绑定机器人（或该类型阈值为空）或查询失败时不安排
      // （查询失败只 warn 一条）。await 让同一会话的事件链保持有序：turn/end
      // 一定在安排落定之后才清理计时器。
      await armTimeoutTimers(state);
      return;
    }
    const state = turns.get(sessionId);
    if (!state) return;
    if (event.type === 'step/start') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      state.step = Number.isSafeInteger(event.data?.step) ? event.data.step : null;
      if (Number.isSafeInteger(state.step) && (state.steps === null || state.step > state.steps)) {
        state.steps = state.step;
      }
      return;
    }
    // 超时通知的性能字段来源：request/header 携带本回合实际使用的模型路由
    // （provider/model/reasoningEffort，循环只在校验快照时落盘），tool/call、
    // tool/result 与 assistant/message 的 usage 逐步累计工具与 token 指标。
    // 这些事件不参与 completed/failed 的正文，只被超时通知消费。
    if (event.type === 'request/header') {
      const model = modelOfHeader(event.data?.header?.config);
      if (model) state.model = model;
      return;
    }
    // 完成通知的上下文窗口：agent-loop 在 request/context 里带出 token 上限，
    // 只接受正的安全整数；带上 turn 且不属于本回合的事件忽略。
    if (event.type === 'request/context') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      const contextWindow = event.data?.contextWindow;
      if (Number.isSafeInteger(contextWindow) && contextWindow > 0) state.contextWindow = contextWindow;
      return;
    }
    if (event.type === 'tool/call') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      state.toolCalls += 1;
      const name = typeof event.data?.name === 'string' && event.data.name ? event.data.name : null;
      if (name) {
        state.lastTool = name;
        // A 的判定输入：记下本回合调用过的工具名（Set 去重，通常个位数条）。
        state.tools.add(name);
      }
      touchActivity(state, name ? `工具 ${name}` : '工具调用');
      return;
    }
    if (event.type === 'tool/result') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      touchActivity(state, state.lastTool ? `工具 ${state.lastTool}` : '工具调用');
      return;
    }
    if (event.type === 'user/message') {
      if (event.surfaceOp !== 'append') return;
      if (state.origin === 'unknown') state.origin = origin;
      // 回合触发来源只认本回合第一条 append（后续消息不覆盖）：非 user 来源
      // 与无文本消息也都要记，它们正是兜底文案的判定依据。
      if (state.triggerKind === null) state.triggerKind = sourceKindOf(event);
      rememberFirstPrompt(sessionId, event);
      const prompt = promptTextOf(event);
      if (prompt) state.prompt = clip(prompt, MAX_PROMPT_LENGTH);
      // 提问挂起顺延的另一半：挂起期间问题被回答（或排队消息进来）后，同
      // 回合又有了新输入，超时计数从当前生效阈值集重新起算。
      if (pendingQuestions.delete(sessionId)) await armTimeoutTimers(state);
      return;
    }
    if (event.type === 'assistant/message') {
      // usage 与中断标记无关：即使本条输出被中断，已消耗的 token 也计入累计。
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      const usage = event.data?.usage;
      accumulateUsage(state, usage);
      // 上下文占用采样：prompt 侧 token = input + cacheRead + cacheWrite（与
      // harness dsh-token-meter 的 pressureFrom 同口径，缓存字段缺省按 0）。
      // 最近一次模型调用覆盖前值；与 usage 同口径，被中断的消息也计入。只有
      // 算出非负有限数才写入，缺失/非法时保持 null 或上一次采样。
      if (usage && typeof usage === 'object') {
        const pressure = (usage.inputTokens ?? 0)
          + (usage.cacheReadTokens ?? 0)
          + (usage.cacheWriteTokens ?? 0);
        if (Number.isFinite(pressure) && pressure >= 0) state.pressureTokens = pressure;
      }
      if (event.surfaceOp !== 'append' || event.data?.interrupted === true) return;
      const step = Number.isSafeInteger(event.data?.step) ? event.data.step : state.step;
      state.assistant.setCanonical(step, textFromHarnessContent(event.data?.message?.content));
      touchActivity(state, '模型输出');
      return;
    }
    if (event.type !== 'turn/end' || event.data?.turn !== state.turn) return;
    turns.delete(sessionId);
    clearTimeoutTimers(sessionId);
    pendingQuestions.delete(sessionId);
    // 族内窗口判定：本回合结束后族里再没有活动回合，才清掉该族已发阈值，
    // 下一次工作重新从零计数（父会话先结束、子会话还在跑时不清）。
    releaseFamily(state.familyKey);
    const familyKey = state.familyKey ?? sessionId;
    // 子代理会话自己从来不发完成/失败通知（它的回合属于父会话派生的工作），但
    // 它可能是族里最后一个结束的回合：父会话那一回合的通知正压在族上，此时补发
    // 出去。没有 pending 时保持「子代理会话静默」的既有语义。
    if (state.session?.header?.origin === 'subagent') {
      if (pendingFamilyNotices.has(familyKey) && !hasActiveFamilyTurns(familyKey, sessionId)) {
        await flushPendingFamilyNotice(familyKey);
      }
      return;
    }
    if (!state.workspace) {
      // 没有工作区的回合不产通知（既有口径）。但同族可能还压着上一回合的快照：
      // 必须一并丢掉，否则之后子代理 turn/end 会把那条旧回合的通知补发出去
      // （实测多发一条本该被这一回合取代的通知）。计时器同生命周期一起清。
      if (pendingFamilyNotices.delete(familyKey)) {
        clearFamilyTimers(familyKey);
        logger.debug?.(
          `[dsh-im][事件通知][完成通知][族级压发] dropped pending without workspace`
            + ` family=${familyKey} session=${sessionId}`,
        );
      }
      return;
    }
    const reason = event.data?.reason;
    const outcome = turnOutcome(reason);
    // 用户主动取消：静默，也不留 pending。
    if (!outcome) return;
    const composed = composeTurnNotice(state, reason, outcome);
    // 父会话先跑完、子代理还在干活：这条「完成」在 IM 侧是假的（活刚派下去），
    // 而子代理真正干完那一刻反而完全静默。族里还有活动回合就只压一份快照，等
    // 最后一个活动回合结束时统一补发，整族一次连续活动窗口内至多一条。
    if (hasActiveFamilyTurns(familyKey, sessionId)) {
      rememberPendingFamilyNotice(familyKey, { familyKey, state, ...composed });
      logger.debug?.(
        `[dsh-im][事件通知][完成通知][族级压发] held family=${familyKey}`
          + ` session=${sessionId} event=${composed.event}`,
      );
      return;
    }
    // A：族此刻看起来空闲，但本回合调用过派生工具（subagent/fork/workflow 等）——
    // 子会话的 turn/start 可能还在事件队列里没被处理，立刻发就是一条假的「完成」。
    // 先压住并短延时复查：子会话起来就继续压着（交给子代理 turn/end 补发），
    // 根本没起来就在 SPAWNED_RECHECK_MS 后补发。
    if (turnSpawnedAgents(state)) {
      rememberPendingFamilyNotice(familyKey, { familyKey, state, ...composed });
      armSpawnedRecheck(familyKey);
      logger.debug?.(
        `[dsh-im][事件通知][完成通知][族级压发] held-spawn family=${familyKey}`
          + ` session=${sessionId} event=${composed.event} recheck=${SPAWNED_RECHECK_MS}ms`,
      );
      return;
    }
    // 族里没有别的活动回合、本回合也没派生活儿：立刻照常发（与历史行为逐字一致），
    // 并清掉该族可能残留的 pending 与计时器——父会话上一回合压下的那条已被这一
    // 回合取代。
    pendingFamilyNotices.delete(familyKey);
    clearFamilyTimers(familyKey);
    await sendTurnNotice(state, composed);
  };

  const tails = new Map();
  const enqueue = (sessionId, session, event, origin) => {
    if (closed || !sessionId) return Promise.resolve();
    const previous = tails.get(sessionId) ?? Promise.resolve();
    const task = previous.then(
      () => processEvent(sessionId, session, event, origin),
      () => processEvent(sessionId, session, event, origin),
    );
    const tail = task.catch((error) => {
      logger.warn?.(`[dsh-im] workspace notification handler failed [${error?.code ?? error?.name}]`);
    }).finally(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    tails.set(sessionId, tail);
    return tail;
  };

  return Object.freeze({
    enqueue,
    async presentQuestion(sessionId, workspace, interaction, options = {}) {
      if (closed || !workspace) return false;
      // 提问挂起顺延：问题挂出去等用户回答的整段时间不计超时，先清掉本回合
      // 的计时器；用户作答或新消息进来时（processEvent 的 user/message 分支）
      // 再按当前生效的阈值集重新安排。
      if (sessionId) {
        pendingQuestions.add(sessionId);
        clearTimeoutTimers(sessionId);
      }
      // 提问通知补齐与完成通知同口径的两类信息：工作区（与 completed 的
      // workspaceLabel 同一个函数、同一份 entries）与该会话第一条用户提示词
      // （firstPrompts，磁盘存档回填的内存 Map；仍取不到时按本回合的
      // triggerKind 给自解释兜底文案，再没有才落到「—」）。全部是只读内存
      // 取值，不抛错；interaction 为非对象时原样透传，投递链路任何一步都不
      // 因这里的取值而失败。
      const enriched = interaction && typeof interaction === 'object'
        ? {
          ...interaction,
          questionNotice: {
            workspaceLabel: workspaceLabel(workspace, workspaceEntriesNow()),
            firstPrompt: typeof sessionId === 'string' && sessionId
              ? firstPromptOf(firstPrompts, sessionId, turns.get(sessionId)?.triggerKind)
              : null,
          },
        }
        : interaction;
      // 非 IM 会话：提问本身也触发聚合话题的创建（若之前超时/完成还没建过）。
      // 话题就绪后走来源回投（presentConversationQuestion 按归档的 managed key
      // 还原话题锚点），提问卡以 reply_in_thread 落进话题；话题能力缺失/呈现
      // 失败时回落到既有的工作区事件通知目标，行为不变。
      if (sessionId && typeof deliveryService?.ensureSessionNoticeTopic === 'function') {
        try {
          const topic = await deliveryService.ensureSessionNoticeTopic(
            sessionId, workspace,
            sessionNoticeTopicRoot({
              label: workspaceLabel(workspace, workspaceEntriesNow()),
              title: sessionTitle(turns.get(sessionId)?.session),
              sessionId,
              firstPrompt: firstPromptOf(firstPrompts, sessionId, turns.get(sessionId)?.triggerKind),
              prompt: turns.get(sessionId)?.prompt ?? null,
              startedAt: turns.get(sessionId)?.startedAt,
            }),
            { event: 'question' },
          );
          if (topic && typeof deliveryService?.presentConversationQuestion === 'function'
            && await deliveryService.presentConversationQuestion(sessionId, enriched, options)) {
            return true;
          }
        } catch (error) {
          logger.debug?.(`[dsh-im] ignored question notice topic routing [${error?.code ?? error?.name}]`);
        }
      }
      return deliveryService.presentWorkspaceQuestion(sessionId, workspace, enriched, options);
    },
    async whenIdle() {
      while (tails.size > 0) await Promise.allSettled([...tails.values()]);
    },
    /**
     * 只读统计入口：只读内存 Map/Set 的 size，纯取值、不抛错、不进任何发送路径
     * （不查接收者、不入队、不写盘），因此可以在任何时刻取。给 close()/生命周期
     * 用例一个可证伪的观察面：pending 与两侧复查计时器在 pending 被覆盖、补发、
     * 淘汰、close() 之后必须归零，否则说明清理漏了。
     */
    stats() {
      return {
        pendingFamilyNotices: pendingFamilyNotices.size,
        deferTimers: deferTimers.size,
        holdTimers: holdTimers.size,
      };
    },
    close() {
      closed = true;
      turns.clear();
      for (const timers of timeoutTimers.values()) {
        for (const timer of timers.values()) clearTimeout(timer);
      }
      timeoutTimers.clear();
      pendingQuestions.clear();
      // 血缘记忆与族内记账都是进程内观察，关闭时一并清空。
      familyFired.clear();
      familyInflight.clear();
      sessionParents.clear();
      // 压在族上的待发完成通知与它的两种复查计时器同样是进程内观察：关闭后不再
      // 补发，也不让任何定时器在关闭后回调（先清定时器再清 pending）。
      for (const timer of deferTimers.values()) clearTimeout(timer);
      deferTimers.clear();
      for (const timer of holdTimers.values()) clearTimeout(timer);
      holdTimers.clear();
      pendingFamilyNotices.clear();
      // 首条提示词/通知话题存档收尾：立即写掉 debounce 窗口内还没落盘的改动
      // （返回 Promise，宿主若等待 effect 清理则写盘先于退出完成）。没有存档
      // 时保持原有的同步收尾不变（返回 undefined）。
      const firstPromptClosing = firstPromptStore ? firstPromptStore.close() : null;
      const topicClosing = sessionNoticeTopicStore ? sessionNoticeTopicStore.close() : null;
      // 投递队列收尾：停止排程并在 3 秒内尽力排空（超时由队列自己记一条带剩余
      // 条数与每会话条数摘要的 warn，绝不静默丢弃）。队列由本 notifier 负责关闭：
      // 生产装配里 index.mjs 只把这个实例交给它，没有第二个使用者。
      const queueClosing = deliveryQueue !== null && typeof deliveryQueue.close === 'function'
        ? deliveryQueue.close()
        : null;
      const closings = [firstPromptClosing, topicClosing, queueClosing].filter(Boolean);
      if (closings.length === 0) return undefined;
      return Promise.all(closings);
    },
    inputOrigin,
  });
}

export function installWorkspaceNotifier(ctx, deliveryService, {
  logger = console,
  // 根上下文事件入口（rootScope 兼容 cordis 4.1/4.2 两种根挂法）。
  inputScope = rootScope(ctx),
  workspaceEntries = null,
  queue = null,
  notificationLimits = null,
  actionProviders = null,
  notificationActions = null,
  notificationProviders = null,
  notificationProviderConfig = null,
  firstPromptFile = null,
  sessionNoticeTopicFile = null,
} = {}) {
  if (typeof ctx?.on !== 'function') throw new TypeError('Workspace notifications require Host session events');
  // 投递队列：正常情况下由 index.mjs 用 `config.notificationLimits` 建好传进来
  // （那里还会把废弃的 perMinute 记一条 debug）；直接调用本函数时（单测/其它宿主）
  // 就自己按同一份配置建一个。任何一个目标都不会因为「配额」被丢通知。
  const ownedQueue = queue ?? createNotificationQueue({
    logger,
    ...notificationQueueOptions(notificationLimits, { logger }),
  });
  const notifier = createWorkspaceNotifier({
    deliveryService, logger, inputScope,
    queue: ownedQueue,
    // Session cwd → workspace title for the notification body; a registry
    // without a list simply degrades every label to the path's last segment.
    workspaceEntries: workspaceEntries ?? (() => {
      const registry = ctx?.workspaceRegistry;
      if (!registry || typeof registry.list !== 'function') return [];
      return registry.list();
    }),
    // The delivery service already owns the process-wide provider registry;
    // the explicit option exists so tests and future hosts can inject one.
    actionProviders: actionProviders ?? deliveryService?.actionProviders ?? null,
    notificationActions,
    // 发送前注入：进程内单例注册表（host 插件创建）+ 插件 config 的时限覆盖。
    notificationProviders,
    notificationProviderConfig,
    // 首条提示词的跨进程存档：沿用本插件的档案目录惯例
    // `<dshHome>/integrations/dsh-im/`（同 bot-sessions.json）。dshHome 解析
    // 与 index.mjs 同口径，取 DSH_HOME 环境变量，缺省 ~/.dsh；调用方可用
    // firstPromptFile 覆盖。存档只承载展示信息，加载/写入失败一律降级，
    // 绝不影响通知链路。
    firstPromptFile: firstPromptFile ?? join(
      resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh')),
      'integrations', 'dsh-im', 'notification-first-prompts.json',
    ),
    // 非 IM 会话通知聚合话题的跨进程存档：与 firstPromptFile 同目录同口径，
    // 调用方可用 sessionNoticeTopicFile 覆盖。只承载话题路由信息，加载/写入
    // 失败一律降级，绝不影响通知链路。
    sessionNoticeTopicFile: sessionNoticeTopicFile ?? join(
      resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh')),
      'integrations', 'dsh-im', 'session-notice-topics.json',
    ),
  });
  /**
   * 事件通知的**入口门**（要求：第一行、O(1)、不构造 Promise、不 enqueue）。
   *
   * 口径（5.8.52 起）：**回合级事件通知对宿主内的所有会话生效**——Web / 桌面 /
   * 命令行 / 子代理的 turn/end，只要工作区绑定命中，就产一条完成（或异常）通知。
   * 所以这里只剩一道**配置级**前置门，与会话身份完全无关：
   *
   *   ① 没有任何机器人勾选任何回合级事件（completed / failed / question /
   *      timeout）→ 整条扇出链永远不会有接收者，直接 return（读的是带代际缓存
   *      的布尔，O(1)）。
   *
   * 为什么执行过程通知不在这里：命令执行 / 工具调用 / 思考流式的「过程卡」由
   * 渠道自己的会话同步订阅驱动（`session-sync-coordinator`、
   * `modern-harness-api` 的 mux 与 assistant-stream、飞书过程卡与直播 COT），
   * 本 notifier **从不产出任何过程消息**——`tool/call`、`tool/result`、
   * `assistant/message` 只在本回合的内存 state 里计数/累加，随 turn/end 一起
   * 丢弃。因此放开这道门不会给非机器人会话带来任何一张过程卡，也不会让
   * assistant-stream 的累积重新开始（它仍然按「有没有订阅者」短路）。用户口径
   * 的另一半「非机器人会话不用监听命令执行过程」因此天然成立，不需要在这里
   * 加第二道门。
   *
   * 为什么 session-sync 与事件通知解耦：5.8.45 曾把「存在 session-sync 目标」
   * 当放行依据，那只为绕过当时的「机器人会话门」而存在；门③删除后它既无作用
   * 也无意义。现在三个功能各自单一门：事件通知 = 本门 + 工作区绑定；会话双向
   * 同步 = `hasAnySessionSyncTarget()`；DS Bot 提问卡 = `hasAnyDsBotBinding()`。
   * `targetsFor()` 里「已镜像目标让位」的判定**保留**，它解决的是「同一条消息
   * 别在同一聊天里出现两次」，与放行无关。
   */
  const shouldHandleSession = () => {
    if (typeof deliveryService?.hasAnyNotificationEvent === 'function'
      && deliveryService.hasAnyNotificationEvent() === false) return false;
    return true;
  };
  const disposeEvent = ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    // 入口短路：这台宿主没有任何机器人勾选回合级事件时，连 Promise 都不排。
    // 会话身份不参与判定——事件通知对所有会话生效（见上面的门注释）。
    if (!shouldHandleSession()) return;
    const origin = event?.type === 'user/message' ? notifier.inputOrigin(inputScope, event) : 'other';
    void notifier.enqueue(sessionId, session, event, origin);
  }, { global: true });
  let disposed = false;
  const close = () => {
    if (disposed) return;
    disposed = true;
    disposeEvent?.();
    // notifier.close() 现在可能携带三种收尾 Promise：首条提示词存档与通知话题
    // 存档的最终落盘、投递队列的排空。返回它们，宿主若等待 effect 清理就能把
    // debounce 窗口内的改动写完、把队列里剩下的通知尽力发完再退出（没有任何
    // 存档/积压时是 undefined，与历史行为一致）。
    const closing = notifier.close();
    return closing;
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Workspace notifier');
  }
  return Object.freeze({ ...notifier, close, queue: ownedQueue });
}
