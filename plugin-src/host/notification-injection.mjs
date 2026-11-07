/**
 * Pre-send injection pipeline for dsh-im's automatic notifications.
 *
 * Every notification that dsh-im is about to fan out to IM targets (the five
 * turn/host events in `workspace-notifier.mjs`) passes through
 * `runNotificationProviders` after its recipients are known and before the
 * rate guards admit anyone. A provider registered on the process-wide
 * notification registry may then:
 *
 * - cancel the whole fan-out ({ cancel: true } / { send: false }),
 * - rewrite the flat body ({ text }) and/or the structured notice ({ notice }),
 * - append up to three extra notices sent after the main one ({ add }).
 *
 * Fail-open is the hard rule: a provider that throws, hangs or returns garbage
 * is dropped with a log line and the original notification goes out untouched.
 */

/** Shared budget for the whole chain; `config.notificationProviders.resolveTimeoutMs` overrides it. */
export const DEFAULT_NOTIFICATION_RESOLVE_TIMEOUT_MS = 400;
/** Same ceiling the notification body itself uses (workspace-notifier.mjs). */
export const MAX_NOTIFICATION_TEXT_CHARS = 100_000;
/** Cumulative appended-notice budget for one notification, across all providers. */
export const MAX_ADDITIONAL_NOTICES = 3;

/** Marker returned by the bounded probe below when a provider ran out of time. */
const TIMED_OUT = Symbol('notification-provider-timeout');

/** Fields a Decision may carry; anything else invalidates the whole Decision. */
const DECISION_FIELDS = new Set(['cancel', 'send', 'reason', 'text', 'notice', 'add']);
const ADDITION_FIELDS = new Set(['text', 'notice']);

/**
 * Resolve one promise against a wall-clock budget. The timer is unref'd so a
 * pending provider can never keep the Host alive; a rejection is returned as
 * `{ error }` instead of propagating, because one bad provider must not fail
 * the notification.
 */
function probeWithin(promise, timeoutMs) {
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

/** `unknown field` diagnostics name fields only — never values, never payloads. */
function invalid(code, message) {
  return { ok: false, code, message };
}

function validText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_NOTIFICATION_TEXT_CHARS;
}

/**
 * Validate one `add[]` entry. Same fail-open rule as the Decision itself: one
 * malformed entry discards the provider's whole Decision, because a partially
 * applied decision is impossible to reason about from the provider side.
 */
function normalizeAddition(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return invalid('notification-invalid', 'add entries must be objects');
  }
  for (const key of Object.keys(entry)) {
    if (!ADDITION_FIELDS.has(key)) {
      return invalid('notification-invalid', `add entry has an unknown field: ${key}`);
    }
  }
  if (!validText(entry.text)) {
    return invalid('notification-invalid', `add entry text must be a non-empty string of at most ${MAX_NOTIFICATION_TEXT_CHARS} characters`);
  }
  const addition = { text: entry.text };
  if (Object.hasOwn(entry, 'notice')) {
    if (entry.notice !== null && (typeof entry.notice !== 'object' || Array.isArray(entry.notice))) {
      return invalid('notification-invalid', 'add entry notice must be an object or null');
    }
    addition.notice = entry.notice;
  }
  return { ok: true, value: addition };
}

/**
 * Validate one provider Decision and normalize it. Unknown fields and wrong
 * field types reject the whole Decision (`{ ok: false }`); `null`/`undefined`
 * means "no opinion" and never reaches here. `notice` keeps the
 * absent-vs-explicit-null distinction the caller needs, and the delivery layer
 * still runs its own `sanitizeNotice` over whatever survived.
 */
export function normalizeNotificationDecision(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('notification-invalid', 'a decision must be an object or null');
  }
  for (const key of Object.keys(raw)) {
    if (!DECISION_FIELDS.has(key)) {
      return invalid('notification-invalid', `unknown decision field: ${key}`);
    }
  }
  if (raw.cancel !== undefined && typeof raw.cancel !== 'boolean') {
    return invalid('notification-invalid', 'cancel must be a boolean');
  }
  if (raw.send !== undefined && typeof raw.send !== 'boolean') {
    return invalid('notification-invalid', 'send must be a boolean');
  }
  if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== 'string') {
    return invalid('notification-invalid', 'reason must be a string');
  }
  if (raw.text !== undefined && !validText(raw.text)) {
    return invalid('notification-invalid', `text must be a non-empty string of at most ${MAX_NOTIFICATION_TEXT_CHARS} characters`);
  }
  if (raw.notice !== undefined && raw.notice !== null
    && (typeof raw.notice !== 'object' || Array.isArray(raw.notice))) {
    return invalid('notification-invalid', 'notice must be an object or null');
  }
  if (raw.add !== undefined && !Array.isArray(raw.add)) {
    return invalid('notification-invalid', 'add must be an array');
  }
  const decision = {
    cancel: raw.cancel === true || raw.send === false,
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
  };
  if (raw.text !== undefined) decision.text = raw.text;
  decision.hasNotice = Object.hasOwn(raw, 'notice');
  if (decision.hasNotice) decision.notice = raw.notice;
  decision.add = [];
  for (const entry of raw.add ?? []) {
    const addition = normalizeAddition(entry);
    if (!addition.ok) return addition;
    decision.add.push(addition.value);
  }
  return { ok: true, value: decision };
}

/**
 * The frozen context one provider sees. A fresh object per call, carrying the
 * body/notice as they stand *after* the providers that already ran, so
 * priority order is observable. No bot ids, target ids or credentials — a
 * provider must not be able to address a chat directly.
 */
function providerContext({ event, notificationId, sessionId, workspace, workspaceLabel, title, severity, text, notice, channels }) {
  return Object.freeze({
    event,
    notificationId,
    sessionId: sessionId ?? null,
    workspace: workspace ?? null,
    workspaceLabel: workspaceLabel ?? null,
    title: title ?? null,
    severity: severity ?? null,
    text,
    // Shallow clone: a provider can read the notice but mutating it cannot
    // reach the delivery. Rewrites must be returned as `{ notice }`.
    notice: notice && typeof notice === 'object' ? Object.freeze({ ...notice }) : null,
    channels: Object.freeze([...channels]),
  });
}

function cancelLogLine(event, providerId, reason) {
  return `[dsh-im] notification (${event}) cancelled by ${providerId}${reason ? `: ${reason}` : ''}`;
}

/**
 * Run the pre-send chain for one notification.
 *
 * Returns the (possibly rewritten) `text`/`notice`, the appended `additions`
 * (already capped at `MAX_ADDITIONAL_NOTICES`) and whether a provider
 * cancelled the fan-out. Never throws: every provider failure degrades to a
 * debug line and the notification continues with whatever survived.
 */
export async function runNotificationProviders(registry, {
  event,
  notificationId = null,
  sessionId = null,
  workspace = null,
  workspaceLabel = null,
  title = null,
  severity = null,
  text,
  notice = null,
  channels = [],
} = {}, {
  logger = console,
  resolveTimeoutMs = DEFAULT_NOTIFICATION_RESOLVE_TIMEOUT_MS,
} = {}) {
  let currentText = text;
  let currentNotice = notice ?? null;
  const additions = [];
  const result = (cancelled, cancelledBy = null, reason = null) => Object.freeze({
    cancelled,
    cancelledBy,
    reason,
    text: currentText,
    notice: currentNotice,
    additions: Object.freeze(additions),
  });
  const providers = registry && typeof registry.resolveProviders === 'function'
    ? registry.resolveProviders({ event, workspace })
    : [];
  if (providers.length === 0) return result(false);
  const budget = typeof resolveTimeoutMs === 'number' && Number.isFinite(resolveTimeoutMs) && resolveTimeoutMs > 0
    ? resolveTimeoutMs
    : DEFAULT_NOTIFICATION_RESOLVE_TIMEOUT_MS;
  const channelList = [...new Set((Array.isArray(channels) ? channels : [])
    .filter((channel) => typeof channel === 'string' && channel))];
  const deadline = Date.now() + budget;
  let cancelledBy = null;
  let cancelReason = null;
  for (const provider of providers) {
    const remaining = Math.max(1, deadline - Date.now());
    const probe = await probeWithin(
      Promise.resolve().then(() => provider.resolve(providerContext({
        event, notificationId, sessionId, workspace, workspaceLabel, title, severity,
        text: currentText, notice: currentNotice, channels: channelList,
      }))),
      remaining,
    );
    if (probe === TIMED_OUT) {
      logger.debug?.(`[dsh-im] notification provider timed out: ${provider.id}`);
      continue;
    }
    if (probe?.error) {
      logger.debug?.(`[dsh-im] notification provider failed: ${provider.id}`);
      continue;
    }
    const raw = probe?.value;
    if (raw === null || raw === undefined) continue;
    const validated = normalizeNotificationDecision(raw);
    if (!validated.ok) {
      logger.warn?.(`[dsh-im] ignored notification decision from ${provider.id} [${validated.code}] ${validated.message}`);
      continue;
    }
    const decision = validated.value;
    // A cancel outranks the same Decision's text/notice/add fields: the whole
    // fan-out stops here and later providers never run.
    if (decision.cancel) {
      cancelledBy = provider.id;
      cancelReason = decision.reason;
      logger.debug?.(cancelLogLine(event, provider.id, decision.reason));
      return result(true, cancelledBy, cancelReason);
    }
    if (decision.text !== undefined) currentText = decision.text;
    if (decision.hasNotice) currentNotice = decision.notice;
    for (const addition of decision.add) {
      if (additions.length >= MAX_ADDITIONAL_NOTICES) {
        logger.debug?.(
          `[dsh-im] notification (${event}) appended notice from ${provider.id} dropped:`
            + ` at most ${MAX_ADDITIONAL_NOTICES} additions per notification`,
        );
        break;
      }
      additions.push(addition);
    }
  }
  return result(false, cancelledBy, cancelReason);
}
