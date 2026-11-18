// im-status.mjs — the "IM 规划状态" block of a status reply.
//
// /status used to answer "is the bot connected, which workspace/model is it
// using". The assistant hub's 「📊 状态」 now additionally answers "what is the
// IM doing right now": how many messages are waiting in this conversation's
// queue, which task is actually running (and since when), whether a question
// or approval is waiting for the user, and how many background results are
// still queued for delivery. The presentation口径 follows the reference
// plugin's 「活跃会话」 concept: one overall state plus per-signal counts,
// rather than one long sentence.
//
// This module owns the channel-agnostic part only:
//   · normalize one raw snapshot into a stable shape (buildImPlanningStatus);
//   · judge the overall phase (空闲 / 排队中 / 运行中 / 等回答);
//   · render the plain-text fallback lines every text channel shares.
// Card-capable channels (Feishu) render the same shape with their own
// primitives; they never re-derive the judgment.
//
// Every input is best-effort: a channel that cannot read one signal passes
// nothing and the field is simply absent instead of being guessed.

import { t } from './i18n.mjs';
import { formatQueueElapsed } from './queue-notice.mjs';
import { queueTextPreview } from './queue-registry.mjs';
import { sessionRuntimeState } from './session-runtime-state.mjs';

/** The overall state of one conversation, in priority order. */
export const IM_PLANNING_PHASE = Object.freeze({
  /** Nothing queued, nothing running, nothing waiting for the user. */
  IDLE: 'idle',
  /** Messages are waiting behind a running turn. */
  QUEUED: 'queued',
  /** A turn is executing in this conversation. */
  RUNNING: 'running',
  /** The most actionable state: the turn waits for a question/approval. */
  WAITING: 'waiting',
});

/** Task labels/previews stay one short line each on the status card. */
export const IM_PLANNING_LABEL_MAX_CHARS = 40;

function normalizedCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function normalizedText(value, maxChars = IM_PLANNING_LABEL_MAX_CHARS) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/gu, ' ').trim();
  return normalized ? queueTextPreview(normalized, maxChars) : null;
}

function shortenedSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  return sessionId.length > 12 ? `${sessionId.slice(0, 12)}…` : sessionId;
}

/**
 * Normalize one snapshot of this conversation's planning state.
 *
 * @param {object} input
 * @param {number} [input.now] Clock used for the elapsed time (tests inject it).
 * @param {number} [input.queued] Messages of this conversation still waiting.
 * @param {string|null} [input.queuedPreview] Preview of the earliest waiting message.
 * @param {boolean} [input.running] Whether a turn of this conversation is executing.
 * @param {number|null} [input.runningSince] Epoch ms the running turn started.
 * @param {number|null} [input.runningUpdatedAt] Epoch ms the running Session was
 *   last active. Feeds the shared stale judgment: a running turn whose Session
 *   went silent beyond the threshold is reported as 异常·疑似超时 instead of a
 *   plain 运行中. Missing values degrade to the legacy running row.
 * @param {string|null} [input.runningPreview] Prompt summary of the running message.
 * @param {string|null} [input.runningTitle] Session title of the running task.
 * @param {string|null} [input.sessionId] Bound Harness Session of the conversation.
 * @param {number} [input.questions] Questions waiting for the user.
 * @param {number} [input.approvals] Approvals waiting for the user.
 * @param {number} [input.deferred] Background results still to be pushed here.
 * @param {number} [input.otherRunning] Other bot sessions of this bot that run now.
 * @param {boolean} [input.unavailable] The snapshot source could not be read.
 */
export function buildImPlanningStatus({
  now = Date.now(),
  queued = 0,
  queuedPreview = null,
  running = false,
  runningSince = null,
  runningUpdatedAt = null,
  runningPreview = null,
  runningTitle = null,
  sessionId = null,
  questions = 0,
  approvals = 0,
  deferred = 0,
  otherRunning = 0,
  unavailable = false,
} = {}) {
  const queuedCount = normalizedCount(queued);
  const questionCount = normalizedCount(questions);
  const approvalCount = normalizedCount(approvals);
  const waitingCount = questionCount + approvalCount;
  const deferredCount = normalizedCount(deferred);
  const otherRunningCount = normalizedCount(otherRunning);
  const since = typeof runningSince === 'number' && Number.isFinite(runningSince) && runningSince > 0
    ? runningSince
    : null;
  const isRunning = running === true;
  const clock = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const elapsedMs = isRunning && since !== null ? Math.max(0, clock - since) : null;
  // 绑定会话的真实运行态：stale（静默超过阈值）时行文案如实报异常，绝不把
  // 卡死会话继续笼统标成「运行中」。判定与图标/标签共用一个 helper 口径。
  const runtimeState = sessionRuntimeState({
    running: isRunning,
    updatedAt: runningUpdatedAt,
    now: clock,
  });
  const silentText = runtimeState === 'stale'
    ? formatQueueElapsed(runningUpdatedAt, clock)
    : null;
  // 绑定会话自身的四态（「🖥 当前会话状态」行的唯一判定源）：与 tasks[].state
  // 是两个口径——asking（会话挂在提问/审批上）是会话态，不是任务的一种运行态，
  // 任务行不出现它；这里 asking 优先于 running/stale，等回答永远最该被看见。
  const sessionState = sessionRuntimeState({
    running: isRunning,
    asking: waitingCount > 0,
    updatedAt: runningUpdatedAt,
    now: clock,
  });
  const sessionSilentText = sessionState === 'stale'
    ? formatQueueElapsed(runningUpdatedAt, clock)
    : null;
  const tasks = isRunning
    ? [Object.freeze({
      sessionId: shortenedSessionId(sessionId),
      title: normalizedText(runningTitle),
      preview: normalizedText(runningPreview),
      runningSince: since,
      elapsedMs,
      elapsedText: since === null ? null : formatQueueElapsed(since, clock),
      state: runtimeState,
      silentText,
    })]
    : [];
  const phase = waitingCount > 0
    ? IM_PLANNING_PHASE.WAITING
    : isRunning
      ? IM_PLANNING_PHASE.RUNNING
      : queuedCount > 0
        ? IM_PLANNING_PHASE.QUEUED
        : IM_PLANNING_PHASE.IDLE;
  return Object.freeze({
    phase,
    // 绑定会话与本会话运行态：sessionId 为非空字符串时，「🖥 当前会话状态」
    // 行才会出现（imPlanningStatusRows 以此为准）；未绑定时两者照常存在，
    // 但任何呈现面都不得在没有绑定会话时展示该行。
    sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
    sessionState,
    // 仅 stale（判定本身保证 updatedAt 可读）时给出已静默时长，其余为 null。
    sessionSilentText,
    counts: Object.freeze({
      queued: queuedCount,
      running: isRunning ? 1 : 0,
      questions: questionCount,
      approvals: approvalCount,
      waiting: waitingCount,
      deferred: deferredCount,
      otherRunning: otherRunningCount,
    }),
    queuedPreview: normalizedText(queuedPreview),
    tasks: Object.freeze(tasks),
    unavailable: unavailable === true,
  });
}

/** The localized name of the overall phase. */
export function imPlanningPhaseText(phase) {
  switch (phase) {
    case IM_PLANNING_PHASE.WAITING: return t('等回答');
    case IM_PLANNING_PHASE.RUNNING: return t('运行中');
    case IM_PLANNING_PHASE.QUEUED: return t('排队中');
    default: return t('空闲');
  }
}

/** A one-glyph icon so the phase is scannable without reading the text. */
export function imPlanningPhaseIcon(phase) {
  switch (phase) {
    case IM_PLANNING_PHASE.WAITING: return '❓';
    case IM_PLANNING_PHASE.RUNNING: return '▶️';
    case IM_PLANNING_PHASE.QUEUED: return '📥';
    default: return '💤';
  }
}

/**
 * The localized text of the bound session's own runtime state (the four states
 * of {@link sessionRuntimeState}). The 「🖥 当前会话状态」 row and the QQ
 * assistant center share this one wording source, so no presentation invents
 * its own state names. `silentText` is the pre-formatted silent duration from
 * the snapshot; the stale judgment guarantees a readable updatedAt, so the
 * plain hint below is a defensive fallback, never a second judgment path.
 */
export function imSessionStateText(state, { silentText = null } = {}) {
  switch (state) {
    case 'asking': return t('等回答');
    case 'stale':
      return silentText
        ? t('异常·疑似超时（已静默 {silent}）', { silent: silentText })
        : t('异常·疑似超时');
    case 'running': return t('运行中');
    default: return t('空闲');
  }
}

/**
 * The best one-line name of a running task: session title first, then the
 * prompt summary, then the shortened Session id. Never invents text.
 */
export function imPlanningTaskLabel(task) {
  if (!task || typeof task !== 'object') return '';
  if (task.title) return task.title;
  if (task.preview) return task.preview;
  if (task.sessionId) return task.sessionId;
  return t('当前任务');
}

/**
 * The localized rows of the planning block, in display order, as data.
 *
 * One source of truth for both presentations: text channels join
 * {@link imPlanningStatusLines}, the Feishu status card puts each row in its own
 * card block (so it never collapses into one wall of text). `id` is a stable
 * semantic key a renderer may style differently; it is never shown.
 *
 * When the snapshot carries a bound session (`sessionId` is a non-empty
 * string), a 「🖥 当前会话状态」 row (`id: 'session-state'`) sits between the
 * phase row and the queued row, reporting the bound session's real runtime
 * state; with no bound session the row is omitted entirely.
 */
export function imPlanningStatusRows(status) {
  if (!status || typeof status !== 'object') return [];
  const counts = status.counts ?? {};
  const boundSessionId = typeof status.sessionId === 'string' && status.sessionId
    ? status.sessionId
    : null;
  const rows = [{
    id: 'phase',
    text: t('🧭 IM 规划状态：{phase}', { phase: imPlanningPhaseText(status.phase) }),
  }];
  if (boundSessionId) {
    // 会话已绑定才出现：绑定会话的真实运行态（四态），stale 带已静默时长。
    rows.push({
      id: 'session-state',
      text: t('🖥 当前会话状态：{state}', {
        state: imSessionStateText(status.sessionState, {
          silentText: status.sessionSilentText ?? null,
        }),
      }),
    });
  }
  rows.push({
    id: 'queued',
    text: t('📥 排队消息：{count} 条', { count: normalizedCount(counts.queued) }),
  });
  if (status.queuedPreview) {
    rows.push({ id: 'queued-preview', text: t('下一条：{preview}', { preview: status.queuedPreview }) });
  }
  const tasks = Array.isArray(status.tasks) ? status.tasks : [];
  if (tasks.length === 0) {
    rows.push({ id: 'running', text: t('▶️ 运行中任务：无') });
  } else {
    for (const task of tasks) {
      if (task.state === 'stale') {
        // 异常（疑似超时）：给出静默时长，让用户知道这个「运行中」已经多久
        // 没有任何活动；silentText 为空（读不到活动时间）时退回不带时长的提示。
        rows.push({
          id: 'running',
          text: task.silentText
            ? t('⚠️ 运行中任务：{task}（异常·疑似超时，已静默 {silent}）', {
              task: imPlanningTaskLabel(task),
              silent: task.silentText,
            })
            : t('⚠️ 运行中任务：{task}（异常·疑似超时）', {
              task: imPlanningTaskLabel(task),
            }),
        });
        continue;
      }
      rows.push({
        id: 'running',
        text: task.elapsedText
          ? t('▶️ 运行中任务：{task}（已运行 {elapsed}）', {
            task: imPlanningTaskLabel(task),
            elapsed: task.elapsedText,
          })
          : t('▶️ 运行中任务：{task}', { task: imPlanningTaskLabel(task) }),
      });
    }
  }
  rows.push({
    id: 'waiting',
    text: t('❓ 等待回答：{count} 个（提问 {questions} · 审批 {approvals}）', {
      count: normalizedCount(counts.waiting),
      questions: normalizedCount(counts.questions),
      approvals: normalizedCount(counts.approvals),
    }),
  });
  rows.push({
    id: 'deferred',
    text: t('📤 待推送结果：{count} 条', { count: normalizedCount(counts.deferred) }),
  });
  const other = normalizedCount(counts.otherRunning);
  if (other > 0) {
    rows.push({ id: 'other-running', text: t('🛰️ 其它运行中会话：{count} 个', { count: other }) });
  }
  return rows;
}

/**
 * Plain-text rendering shared by every text channel's /status.
 *
 * Returns an empty array when there is no status: the caller appends nothing
 * and its reply stays byte-identical to the pre-planning implementation.
 */
export function imPlanningStatusLines(status) {
  return imPlanningStatusRows(status).map((row) => row.text);
}
