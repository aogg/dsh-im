import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';

import {
  AssistantTextAccumulator,
  peekDshImInputOrigin,
  textFromHarnessContent,
} from '../../src/channels/shared/harness-client.mjs';
import { normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';
import { createNotificationGuard } from './notification-guards.mjs';

const MAX_PROMPT_LENGTH = 120;
/**
 * 通知正文（最终回复 / 错误详情）不再为「单条消息装得下」而截断：内容是否
 * 会被截断由渠道发送层按编码字节判定，超限时飞书转分页卡、其余渠道分段
 * 发送。这里只保留一个防失控的硬上限（异常巨大的回复也受界），触顶时用
 * 显式标记行声明截断，不做静默丢弃。
 */
const MAX_NOTICE_BODY_CHARS = 100_000;
const NOTICE_BODY_CEILING_MARKER = `……（正文超过 ${MAX_NOTICE_BODY_CHARS} 字上限，其余部分未收录）`;
/** Session id → first prompt, process-local; a restart simply shows 「—」. */
const MAX_FIRST_PROMPTS = 500;
/** A host boot counts only while the process is younger than this. */
const STARTUP_UPTIME_LIMIT_SECONDS = 120;
/** Grace delay so the IM channels are connected before the notice goes out. */
const STARTUP_NOTICE_DELAY_MS = 20_000;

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

function workspaceLabel(workspace, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const target = normalizeBindingPath(workspace);
  const match = list.find((entry) => normalizeBindingPath(entry?.path) === target);
  const title = typeof match?.title === 'string' && match.title.trim()
    ? match.title.trim()
    : basename(workspace);
  return `${title}（${workspace}）`;
}

/**
 * 组装一条 turn-end 通知的结构化文案。返回：
 * - `title`：severity 头部行（✅[完成] / ⚠️[异常] / ℹ️[信息] …），飞书分页卡用作卡片标题；
 * - `header`：工作区/会话/Session ID/首条提示词/本条提示词/时间/耗时 字段块，
 *   飞书分页卡第一页保留；
 * - `body`：完整正文（最终回复或原因+详情），不再预截断；
 * - `text`：扁平全文，即短通知与无结构化能力渠道收到的形态，行序与历史一致。
 * 本文件的中文文案沿用既有通知样式（不经 t()）：通知正文与 severity 头部
 * 是渠道无关的宿主文案，历史上未接入 i18n，本次保持原样。
 */
function noticeContextLines({ label, title, sessionId, firstPrompt, prompt, startedAt }) {
  return [
    `工作区：${label}`,
    `会话：${title ?? '—'}`,
    `Session ID：${sessionId ?? '—'}`,
    `首条提示词：${firstPrompt ?? '—'}`,
    `本条提示词：${prompt ?? '—'}`,
    `时间：${formatLocalTime(Date.now())}`,
    `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
  ];
}

function completedNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, body }) {
  const header = noticeContextLines({ label, title, sessionId, firstPrompt, prompt, startedAt });
  const fullBody = `最终回复：${body ?? '—'}`;
  return {
    title: COMPLETED_HEADER,
    header: header.join('\n'),
    body: fullBody,
    text: [COMPLETED_HEADER, ...header, '', fullBody].join('\n'),
  };
}

function failureNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, reason, severity = 'warning' }) {
  const kind = failureLabel(reason);
  const detail = ceiling(reason?.error?.message);
  const header = noticeContextLines({ label, title, sessionId, firstPrompt, prompt, startedAt });
  const headerTitle = FAILURE_HEADERS[severity] ?? FAILURE_HEADERS.warning;
  const bodyLines = [`原因：${kind}`, ...(detail ? [detail] : [])];
  return {
    title: headerTitle,
    header: header.join('\n'),
    body: bodyLines.join('\n'),
    text: [headerTitle, ...header, '', ...bodyLines].join('\n'),
  };
}

/** The startup notice body; same text style as the workspace notices. */
export function startupNoticeText(now = Date.now()) {
  return ['🚀 DSH 已启动', `时间：${formatLocalTime(now)}`].join('\n');
}

/** The clean-stop notice body, sent best-effort while handling SIGTERM/SIGINT. */
export function shutdownNoticeText(now = Date.now()) {
  return ['🛑[停止] DSH 宿主已停止', `时间：${formatLocalTime(now)}`].join('\n');
}

/** The crash notice body, sent when the previous boot left a stale heartbeat. */
export function crashNoticeText(now = Date.now()) {
  return ['❌[致命] 上次宿主异常退出（疑似 kill/崩溃）', `时间：${formatLocalTime(now)}`].join('\n');
}

/**
 * Send one host-level notice (startup/shutdown/crash) to every bot that
 * checked `event`. Host events are workspace-independent, so the recipient
 * lookup is the same listing the startup notice uses. Best-effort: lookup and
 * send failures are warned about, never thrown; with a guard, targets the
 * bucket blocks are skipped with a debug line. Returns the delivered count.
 */
export async function sendHostEventNotice(deliveryService, event, text, {
  logger = console,
  guard = null,
} = {}) {
  let targets;
  try {
    targets = await deliveryService.listStartupNotificationTargets(event);
  } catch (error) {
    logger.warn?.(`[dsh-im] ignored ${event} notification lookup failure [${error?.code ?? error?.name}]`);
    return 0;
  }
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] ${event} notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, { format: 'markdown' },
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] ${event} notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
    );
  }
  return admitted.length;
}

/**
 * Announce one DSH host boot to every bot that checked the startup event. A
 * plugin re-mounted into a long-running host is not a boot, and with no
 * subscriber nothing is scheduled at all — no timer, no send. The notice is
 * workspace-independent (delivered even to unbound bots) and best-effort: a
 * failed target is warned about, never thrown. The timer is unref'd so a
 * host shutdown is never delayed by the pending notice. Resolves once the
 * send pass finished; resolves null when nothing was scheduled.
 */
export async function scheduleStartupNotice(deliveryService, {
  logger = console,
  uptime = () => process.uptime(),
  delayMs = STARTUP_NOTICE_DELAY_MS,
  setTimer = setTimeout,
  unrefTimer = true,
  guard = null,
} = {}) {
  // A startup belongs to a freshly booted host; a later plugin reload must
  // stay silent, so the uptime gate comes before any lookup.
  if (!(uptime() < STARTUP_UPTIME_LIMIT_SECONDS)) return null;
  let targets;
  try {
    targets = await deliveryService.listStartupNotificationTargets();
  } catch (error) {
    logger.warn?.(`[dsh-im] ignored startup notification lookup failure [${error?.code ?? error?.name}]`);
    return null;
  }
  if (targets.length === 0) return null;
  const text = startupNoticeText();
  await new Promise((resolve) => {
    const timer = setTimer(resolve, delayMs);
    if (unrefTimer && typeof timer?.unref === 'function') timer.unref();
  });
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] startup notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, { format: 'markdown' },
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] startup notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
    );
  }
  return admitted.length;
}

export function createWorkspaceNotifier({
  deliveryService, logger = console, inputScope, workspaceEntries = null, guard = null,
}) {
  const turns = new Map();
  const sent = new Set();
  const firstPrompts = new Map();
  let closed = false;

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

  const notify = async (session, state, event, text, { severity = 'success', error = null, notice = null } = {}) => {
    const workspace = state.workspace;
    if (!workspace) return;
    const key = `${state.sessionId}:${state.turn}:${event}`;
    if (sent.has(key)) return;
    let targets;
    try {
      targets = await targetsFor(state.sessionId, workspace, event);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored workspace notification lookup failure [${error?.code ?? error?.name}]`);
      return;
    }
    if (targets.length === 0) {
      // No recipient: previously a silent return, now one debug line so the
      // "why did nothing arrive" question has an answer in the host log.
      logger.debug?.(`[dsh-im] workspace notification (${event}) has no recipient for ${workspace}`);
      return;
    }
    remember(key);
    const admitted = guard
      ? targets.filter((match) => guard.admit(match.botId, match.targetId, error))
      : targets;
    if (admitted.length === 0) {
      logger.debug?.(
        `[dsh-im] workspace notification (${event}) suppressed for ${targets.length} target(s)`
          + ' by rate/merge guards',
      );
      return;
    }
    const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
      match.botId, match.target, text, {
        format: 'markdown',
        // 结构化 notice 只在 markdown 短路失败（渠道侧判超限）时被用到；
        // delivery-service 会对形状做 fail-closed 校验。
        ...(notice ? { notice } : {}),
      },
    )));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      logger.warn?.(
        `[dsh-im] workspace notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
      );
    }
  };

  const processEvent = async (sessionId, session, event, origin) => {
    if (closed || !event || typeof event !== 'object') return;
    if (event.type === 'turn/start') {
      const turn = event.data?.turn;
      if (!Number.isSafeInteger(turn)) return;
      turns.set(sessionId, {
        sessionId,
        session,
        turn,
        step: null,
        origin: 'unknown',
        workspace: sessionWorkspace(session),
        startedAt: Date.now(),
        prompt: null,
        assistant: new AssistantTextAccumulator(),
      });
      return;
    }
    const state = turns.get(sessionId);
    if (!state) return;
    if (event.type === 'step/start') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      state.step = Number.isSafeInteger(event.data?.step) ? event.data.step : null;
      return;
    }
    if (event.type === 'user/message') {
      if (event.surfaceOp !== 'append') return;
      if (state.origin === 'unknown') state.origin = origin;
      rememberFirstPrompt(sessionId, event);
      const prompt = promptTextOf(event);
      if (prompt) state.prompt = clip(prompt, MAX_PROMPT_LENGTH);
      return;
    }
    if (event.type === 'assistant/message') {
      if (event.surfaceOp !== 'append' || event.data?.interrupted === true
        || (event.data?.turn !== undefined && event.data.turn !== state.turn)) return;
      const step = Number.isSafeInteger(event.data?.step) ? event.data.step : state.step;
      state.assistant.setCanonical(step, textFromHarnessContent(event.data?.message?.content));
      return;
    }
    if (event.type !== 'turn/end' || event.data?.turn !== state.turn) return;
    turns.delete(sessionId);
    if (!state.workspace) return;
    if (state.session?.header?.origin === 'subagent') return;
    const title = sessionTitle(state.session);
    const reason = event.data?.reason;
    const entries = typeof workspaceEntries === 'function'
      ? (() => { try { return workspaceEntries() ?? []; } catch { return []; } })()
      : [];
    const label = workspaceLabel(state.workspace, entries);
    const context = {
      label,
      title,
      sessionId: state.sessionId,
      firstPrompt: firstPrompts.get(state.sessionId) ?? null,
      prompt: state.prompt,
      startedAt: state.startedAt,
    };
    const outcome = turnOutcome(reason);
    if (!outcome) return;
    // 通知实例 id：同一事件的多个投递目标共用一个 noticeId，飞书 bridge 侧
    // 再按 chatId 派生各自的状态键（见 presentNoticeCard）。
    const noticeId = randomUUID();
    if (outcome.family === 'completed') {
      const notice = completedNotice({
        ...context,
        body: ceiling(state.assistant.text) || null,
      });
      await notify(state.session, state, 'completed', notice.text, {
        severity: outcome.severity,
        notice: {
          noticeId,
          title: notice.title,
          header: notice.header,
          body: notice.body,
          severity: outcome.severity,
        },
      });
      return;
    }
    const notice = failureNotice({
      ...context, reason, severity: outcome.severity,
    });
    await notify(state.session, state, 'failed', notice.text, {
      severity: outcome.severity,
      notice: {
        noticeId,
        title: notice.title,
        header: notice.header,
        body: notice.body,
        severity: outcome.severity,
      },
      // Warning and info notices merge on kind + message head; the guard
      // decides whether this exact failure was already reported recently.
      error: {
        kind: failureLabel(reason),
        message: reason?.error?.message ?? reason?.message ?? '',
      },
    });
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
      return deliveryService.presentWorkspaceQuestion(sessionId, workspace, interaction, options);
    },
    async whenIdle() {
      while (tails.size > 0) await Promise.allSettled([...tails.values()]);
    },
    close() {
      closed = true;
      turns.clear();
    },
    inputOrigin,
  });
}

export function installWorkspaceNotifier(ctx, deliveryService, {
  logger = console,
  inputScope = ctx?.root ?? ctx,
  workspaceEntries = null,
  guard = null,
  notificationLimits = null,
} = {}) {
  if (typeof ctx?.on !== 'function') throw new TypeError('Workspace notifications require Host session events');
  // The rate/merge guard is shared with the host lifecycle (startup, shutdown,
  // crash notices) when the wiring passes one in; otherwise the notifier owns
  // a default-configured guard (5 notices per bot+target per minute).
  const ownedGuard = guard ?? (notificationLimits !== null
    ? createNotificationGuard(notificationLimits)
    : createNotificationGuard());
  const notifier = createWorkspaceNotifier({
    deliveryService, logger, inputScope,
    guard: ownedGuard,
    // Session cwd → workspace title for the notification body; a registry
    // without a list simply degrades every label to the path's last segment.
    workspaceEntries: workspaceEntries ?? (() => {
      const registry = ctx?.workspaceRegistry;
      if (!registry || typeof registry.list !== 'function') return [];
      return registry.list();
    }),
  });
  const disposeEvent = ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const origin = event?.type === 'user/message' ? notifier.inputOrigin(inputScope, event) : 'other';
    void notifier.enqueue(sessionId, session, event, origin);
  }, { global: true });
  let disposed = false;
  const close = () => {
    if (disposed) return;
    disposed = true;
    disposeEvent?.();
    notifier.close();
    if (guard === null) ownedGuard.dispose();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Workspace notifier');
  }
  return Object.freeze({ ...notifier, close, guard: ownedGuard });
}
