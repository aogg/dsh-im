import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';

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

function completedText({ label, title, sessionId, firstPrompt, prompt, startedAt, body }) {
  return [
    COMPLETED_HEADER,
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

function failureText({ label, title, sessionId, firstPrompt, prompt, startedAt, reason, severity = 'warning' }) {
  const kind = failureLabel(reason);
  const detail = clip(reason?.error?.message, MAX_SUMMARY_LENGTH);
  return [
    FAILURE_HEADERS[severity] ?? FAILURE_HEADERS.warning,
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

/** The clean-stop notice body, sent best-effort while handling SIGTERM/SIGINT. */
export function shutdownNoticeText(now = Date.now()) {
  return ['🛑[停止] DSH 宿主已停止', `时间：${formatLocalTime(now)}`].join('\n');
}

/** The crash notice body, sent when the previous boot left a stale heartbeat. */
export function crashNoticeText(now = Date.now()) {
  return ['❌[致命] 上次宿主异常退出（疑似 kill/崩溃）', `时间：${formatLocalTime(now)}`].join('\n');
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

/**
 * dsh-im's own buttons (§4.3). Turn notices carry the primary action first;
 * host events carry navigation only, because the plugins that could offer
 * richer actions are not reliably injected at boot/crash time and a shutdown
 * nonce dies with the process. `null` means the event must not carry any
 * button at all.
 */
function builtInNoticeButtons(event, { sessionId = null } = {}) {
  if (event === 'completed') {
    return [
      { id: 'continue', label: t('继续'), style: 'primary', kind: 'command', command: 'continue' },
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
async function hostEventSendOptions(event, { actionProviders = null, logger = console } = {}) {
  const buttons = await collectNoticeButtons({ event, actionProviders, logger });
  if (!buttons || buttons.length === 0) return { format: 'markdown' };
  return {
    format: 'markdown',
    actions: { notificationId: randomUUID(), buttons },
  };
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
  actionProviders = null,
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
  const options = await hostEventSendOptions(event, { actionProviders, logger });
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
  actionProviders = null,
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
  const text = startupNoticeText();
  if (!waited) await waitOnce();
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] startup notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const options = await hostEventSendOptions('startup', { actionProviders, logger });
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
  actionProviders = null, notificationActions = null,
}) {
  const turns = new Map();
  const sent = new Set();
  const firstPrompts = new Map();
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
    severity = 'success', error = null, title = null, label = null,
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
    const entries = typeof workspaceEntries === 'function'
      ? (() => { try { return workspaceEntries() ?? []; } catch { return []; } })()
      : [];
    const workspaceLabelText = label ?? workspaceLabel(workspace, entries);
    // Provider buttons are collected once per notification, not once per
    // target: one fan-out is one user-visible notification (§4.6).
    const notificationId = randomUUID();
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
        text,
        channels: [...new Set(admitted
          .map((match) => match?.channel)
          .filter((channel) => typeof channel === 'string' && channel))],
      },
      actionProviders: providerRegistry,
      sessionId: state.sessionId,
      logger,
      resolveTimeoutMs,
    });
    // Without buttons the call keeps the exact pre-actions shape, so a
    // channel that cannot collect anything sees byte-identical behavior.
    const options = buttons && buttons.length > 0
      ? {
        format: 'markdown',
        actions: {
          notificationId,
          ...(validSessionId(state.sessionId) ? { sessionId: state.sessionId } : {}),
          buttons,
        },
      }
      : { format: 'markdown' };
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
      await notify(state.session, state, 'completed', completedText({
        ...context,
        body: clip(state.assistant.text, MAX_SUMMARY_LENGTH),
      }), { severity: outcome.severity, title, label });
      return;
    }
    await notify(state.session, state, 'failed', failureText({
      ...context, reason, severity: outcome.severity,
    }), {
      severity: outcome.severity,
      title,
      label,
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
  actionProviders = null,
  notificationActions = null,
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
    // The delivery service already owns the process-wide provider registry;
    // the explicit option exists so tests and future hosts can inject one.
    actionProviders: actionProviders ?? deliveryService?.actionProviders ?? null,
    notificationActions,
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
