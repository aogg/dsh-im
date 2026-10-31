import { basename, resolve } from 'node:path';

import {
  AssistantTextAccumulator,
  peekDshImInputOrigin,
  textFromHarnessContent,
} from '../../src/channels/shared/harness-client.mjs';
import { normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';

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

function workspaceLabel(workspace, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const target = normalizeBindingPath(workspace);
  const match = list.find((entry) => normalizeBindingPath(entry?.path) === target);
  const title = typeof match?.title === 'string' && match.title.trim()
    ? match.title.trim()
    : basename(workspace);
  return `${title}（${workspace}）`;
}

function completedText({ label, title, sessionId, firstPrompt, prompt, startedAt, body }) {
  return [
    '✅ 任务完成',
    `工作区：${label}`,
    `会话：${title ?? '—'}`,
    `Session ID：${sessionId ?? '—'}`,
    `首条提示词：${firstPrompt ?? '—'}`,
    `本条提示词：${prompt ?? '—'}`,
    `时间：${formatLocalTime(Date.now())}`,
    `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    '',
    `最终回复：${body ?? '—'}`,
  ].join('\n');
}

function failureText({ label, title, sessionId, firstPrompt, prompt, startedAt, reason }) {
  const kind = failureLabel(reason);
  const detail = clip(reason?.error?.message, MAX_SUMMARY_LENGTH);
  return [
    '⚠️ 任务异常结束',
    `工作区：${label}`,
    `会话：${title ?? '—'}`,
    `Session ID：${sessionId ?? '—'}`,
    `首条提示词：${firstPrompt ?? '—'}`,
    `本条提示词：${prompt ?? '—'}`,
    `时间：${formatLocalTime(Date.now())}`,
    `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    '',
    `原因：${kind}`,
    ...(detail === '—' ? [] : [detail]),
  ].join('\n');
}

/** The startup notice body; same text style as the workspace notices. */
export function startupNoticeText(now = Date.now()) {
  return ['🚀 DSH 已启动', `时间：${formatLocalTime(now)}`].join('\n');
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
  const results = await Promise.allSettled(targets.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, { format: 'markdown' },
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] startup notification delivery failed for ${failed.length}/${targets.length} target(s)`,
    );
  }
  return targets.length;
}

export function createWorkspaceNotifier({
  deliveryService, logger = console, inputScope, workspaceEntries = null,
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

  const notify = async (session, state, event, text) => {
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
    if (targets.length === 0) return;
    remember(key);
    const results = await Promise.allSettled(targets.map((match) => deliveryService.sendWorkspaceNotice(
      match.botId, match.target, text, { format: 'markdown' },
    )));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      logger.warn?.(
        `[dsh-im] workspace notification delivery failed for ${failed.length}/${targets.length} target(s)`,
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
    if (completedTurn(reason)) {
      await notify(state.session, state, 'completed', completedText({
        ...context,
        body: clip(state.assistant.text, MAX_SUMMARY_LENGTH),
      }));
      return;
    }
    if (userCancelled(reason)) return;
    await notify(state.session, state, 'failed', failureText({ ...context, reason }));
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
} = {}) {
  if (typeof ctx?.on !== 'function') throw new TypeError('Workspace notifications require Host session events');
  const notifier = createWorkspaceNotifier({
    deliveryService, logger, inputScope,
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
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Workspace notifier');
  }
  return Object.freeze({ ...notifier, close });
}
