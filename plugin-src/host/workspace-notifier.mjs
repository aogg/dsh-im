import { basename, resolve } from 'node:path';

import {
  AssistantTextAccumulator,
  peekDshImInputOrigin,
  textFromHarnessContent,
} from '../../src/channels/shared/harness-client.mjs';
import { normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';
import { createNotificationGuard } from './notification-guards.mjs';

const MAX_BODY_LENGTH = 3_000;
const MAX_PROMPT_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 600;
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

function truncate(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= MAX_BODY_LENGTH) return text;
  return `${text.slice(0, MAX_BODY_LENGTH)}…`;
}

/** One field of the notification body; missing values render as 「—」. */
function clip(value, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '—';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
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
function completedNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, body }) {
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
  const detail = clip(reason?.error?.message, MAX_SUMMARY_LENGTH);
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

/**
 * Send one host-level notice (startup/shutdown/crash) to every bot that
 * checked `event`. Host events are workspace-independent, so the recipient
 * lookup is the same listing the startup notice uses. `text` is always the
 * historical flat text (non-Feishu channels receive it byte for byte); the
 * optional structured `notice` only rides along for channels that can render
 * severity styling. Best-effort: lookup and send failures are warned about,
 * never thrown; with a guard, targets the bucket blocks are skipped with a
 * debug line. Returns the delivered count.
 */
export async function sendHostEventNotice(deliveryService, event, text, {
  logger = console,
  guard = null,
  notice = null,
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
  const options = noticeDeliveryOptions(notice);
  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, options,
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
  const waitOnce = () => new Promise((resolve) => {
    const timer = setTimer(resolve, delayMs);
    if (unrefTimer && typeof timer?.unref === 'function') timer.unref();
  });
  let targets;
  try {
    targets = await deliveryService.listStartupNotificationTargets();
  } catch (error) {
    logger.warn?.(`[dsh-im] ignored startup notification lookup failure [${error?.code ?? error?.name}]`);
    return null;
  }
  // The notification block starts BEFORE the channels mount their adapters, so
  // an empty first lookup usually means "channels still connecting", not
  // "nobody subscribed". Wait once — the same unref'd delay the send pass
  // already uses — and look again; still empty means nobody checked the
  // startup event and the notice stays silent. One retry, no error paths.
  let waited = false;
  if (targets.length === 0) {
    await waitOnce();
    waited = true;
    try {
      targets = await deliveryService.listStartupNotificationTargets();
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored startup notification lookup failure [${error?.code ?? error?.name}]`);
      return null;
    }
    if (targets.length === 0) return null;
  }
  const startup = startupNotice();
  const text = startup.text;
  if (!waited) await waitOnce();
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] startup notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const options = noticeDeliveryOptions(startup.notice);
  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, options,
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

  const notify = async (session, state, event, text, {
    severity = 'success', error = null, notice = null,
  } = {}) => {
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
    const options = noticeDeliveryOptions(notice);
    const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
      match.botId, match.target, text, options,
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
    if (outcome.family === 'completed') {
      const completed = completedNotice({
        ...context,
        body: clip(state.assistant.text, MAX_SUMMARY_LENGTH),
      });
      await notify(state.session, state, 'completed', completed.text, {
        severity: outcome.severity,
        notice: completed.notice,
      });
      return;
    }
    const failed = failureNotice({ ...context, reason, severity: outcome.severity });
    await notify(state.session, state, 'failed', failed.text, {
      severity: outcome.severity,
      notice: failed.notice,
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
