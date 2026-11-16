import { randomUUID } from 'node:crypto';

import {
  ACTION_CARD_STATUS,
  actionCardStateText,
  createCallbackNamespace,
} from './action-card.mjs';
import { COMMAND_PERMISSION_DENIED_MESSAGE, evaluateInboundAccess } from './inbound-access.mjs';
import { t } from './i18n.mjs';

/**
 * Channel-agnostic foundation for notification action buttons.
 *
 * A notification ("turn finished", "host started") may carry up to four buttons
 * described in plain semantics (§4.1 of the notification-actions plan). This
 * module owns everything that is identical across channels:
 *
 * - descriptor normalization and validation (one strict schema, one error code
 *   per rejection reason, so callers learn that a button did not take effect);
 * - the whitelisted command table: a descriptor names a key, never raw command
 *   text, so a foreign payload cannot make a button run an arbitrary command;
 * - the merge rules (dedupe by id keeping the first, hard cap of four buttons);
 * - the text fallback line for channels without keyboards (enabled by the
 *   delivery layer in a later phase);
 * - the shared press pipeline: ack → access check → synchronous first-press
 *   claim → dispatch, with one terminal state per outcome. Channels only
 *   supply their platform primitives (ack, card edit, command replay) and the
 *   provider registry lookup, so Telegram and Feishu cannot drift apart on the
 *   claim/handle safety story.
 *
 * Callbacks ride the versioned `nx1|<nonce>|<actionId>` namespace on top of the
 * shared action-card registry; a card that no server remembers (process
 * restart) answers with the existing "unknown action" notice.
 */

/** At most four buttons per notification, including built-in ones. */
export const NOTIFICATION_ACTION_MAX_BUTTONS = 4;
/** The rendered labels of one card stay within this total character budget. */
export const NOTIFICATION_ACTION_MAX_LABEL_CHARS = 96;
/** A button label is at most 24 characters and 72 UTF-8 bytes. */
export const NOTIFICATION_ACTION_LABEL_MAX_CHARS = 24;
export const NOTIFICATION_ACTION_LABEL_MAX_BYTES = 72;
/** A serialized payload is at most 512 bytes and carries no control characters. */
export const NOTIFICATION_ACTION_PAYLOAD_MAX_BYTES = 512;
/** A URL button points at an https URL of at most 2048 characters. */
export const NOTIFICATION_ACTION_URL_MAX_CHARS = 2048;
/** A notification keeps its buttons for at most seven days. */
export const NOTIFICATION_ACTION_TTL_MS_MAX = 7 * 24 * 60 * 60 * 1000;
/** One provider `handle()` call may take at most this long before it times out. */
export const NOTIFICATION_ACTION_HANDLE_TIMEOUT_MS = 8_000;
/**
 * A toast answered within this window is still visible on the client. Beyond
 * it the press is acknowledged silently and the outcome travels through the
 * card edit instead.
 */
export const NOTIFICATION_ACTION_TOAST_WINDOW_MS = 800;

export const NOTIFICATION_ACTION_ID_PATTERN = /^[a-z][a-z0-9_-]{0,15}$/u;
export const NOTIFICATION_ACTION_OWNER_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;
export const NOTIFICATION_ACTION_NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
/** Session ids carried for `open-session` are Harness ids, never free text. */
export const NOTIFICATION_ACTION_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const LABEL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export const NOTIFICATION_ACTION_KINDS = Object.freeze(['callback', 'command', 'url']);
export const NOTIFICATION_ACTION_STYLES = Object.freeze(['primary', 'secondary', 'danger']);
export const NOTIFICATION_ACTION_EVENTS = Object.freeze([
  'completed', 'failed', 'startup', 'shutdown', 'crash', 'custom',
]);

/** Versioned callback namespace (`nx1|<nonce>|<actionId>`), inside 64 bytes. */
export const NOTIFICATION_ACTION_NAMESPACE_PREFIX = 'nx1';
export const NOTIFICATION_ACTION_CALLBACK_NAMESPACE = createCallbackNamespace(
  NOTIFICATION_ACTION_NAMESPACE_PREFIX,
);

/**
 * The command whitelist: a descriptor carries the key, the command text lives
 * only here. Clicking is meant to be equivalent to the user typing the command
 * in that conversation — nothing more can be expressed, which is the point.
 * `open-session` is the only key with a parameter; its sessionId is filled by
 * dsh-im, validated here, and never accepted from callback data. The one
 * reply-type exception is `copy-session-id`: it answers with the session id
 * text itself instead of replaying anything, because an IM bot cannot write
 * the user's clipboard.
 */
export const NOTIFICATION_ACTION_COMMANDS = Object.freeze({
  status: Object.freeze({ command: '/status' }),
  menu: Object.freeze({ command: '/menu' }),
  help: Object.freeze({ command: '/help' }),
  'open-session': Object.freeze({ requiresSessionId: true }),
  'copy-session-id': Object.freeze({ requiresSessionId: true, replySessionId: true }),
  continue: Object.freeze({ command: '/steer 继续' }),
  retry: Object.freeze({ command: '/steer 重试' }),
});

function actionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function delay(ms, value) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(value), ms);
    timer.unref?.();
  });
}

/**
 * The raw `nx1|<nonce>|<actionId>` payload carried by a platform button value.
 * Channels store it either as the value itself (Feishu `value.action`) or as
 * a nested field, so both shapes resolve to the same string.
 */
export function notificationActionPayload(value) {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.action === 'string') return value.action;
  return null;
}

/**
 * Parse one platform button value into `{ nonce, action, data }`; null means
 * "not a notification press" and lets the channel fall back to its own card
 * branches unchanged. `data` is the raw encoded string the shared press
 * pipeline re-parses, so a caller never has to reconstruct it.
 */
export function parseNotificationActionPress(value) {
  const data = notificationActionPayload(value);
  if (data === null) return null;
  const parsed = NOTIFICATION_ACTION_CALLBACK_NAMESPACE.parse(data);
  return parsed ? { ...parsed, data } : null;
}

/** The command text one button executes, or null when it cannot be resolved. */
export function notificationCommandText(button, { sessionId = null } = {}) {
  const definition = NOTIFICATION_ACTION_COMMANDS[button?.command];
  if (!definition) return null;
  if (definition.replySessionId) {
    // Reply-type buttons answer with the session id text itself; there is no
    // command to replay, so they also cannot degrade into the fallback line.
    return null;
  }
  if (definition.requiresSessionId) {
    const id = typeof sessionId === 'string' ? sessionId : '';
    if (!NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(id)) return null;
    return `/session ${id}`;
  }
  return definition.command;
}

/**
 * The one-line plain message a `copy-session-id` press answers with: the bare
 * session id alone on the line. An IM bot cannot write the user's clipboard,
 * so this reply *is* the copy affordance — and it carries no marker of any
 * kind (no inline code, no prefix, no prose), because platforms disagree on
 * markup: Feishu delivers plain text, so backticks would land in the copied
 * value, and Telegram would render them as formatting. A bare id is copied
 * clean on every channel, and there is nothing else on the line to select.
 */
export function notificationSessionIdReplyText(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (!NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(id)) return null;
  return id;
}

/**
 * Validate and freeze one notification context. Unknown fields are rejected:
 * an actions option that carries a field this version does not understand must
 * fail loudly instead of silently dropping part of the caller's intent.
 */
export function normalizeNotificationActions(value, {
  hasProvider = null,
  sessionId = null,
  onDebug = null,
  createId = randomUUID,
} = {}) {
  if (!isRecord(value)) throw actionError('action-invalid', 'Notification actions must be an object');
  const allowedKeys = ['notificationId', 'ttlMs', 'buttons', 'sessionId'];
  const extraKey = Object.keys(value).find((key) => !allowedKeys.includes(key));
  if (extraKey !== undefined) {
    throw actionError('action-invalid', `Unknown notification actions field: ${extraKey}`);
  }
  let notificationId;
  if (value.notificationId === undefined || value.notificationId === null) {
    notificationId = createId();
  } else if (typeof value.notificationId === 'string'
    && NOTIFICATION_ACTION_NOTIFICATION_ID_PATTERN.test(value.notificationId)) {
    notificationId = value.notificationId;
  } else {
    throw actionError('action-invalid', 'actions.notificationId is invalid');
  }
  let ttlMs = null;
  if (value.ttlMs !== undefined && value.ttlMs !== null) {
    if (typeof value.ttlMs !== 'number' || !Number.isFinite(value.ttlMs) || value.ttlMs <= 0) {
      throw actionError('action-invalid', 'actions.ttlMs must be a positive number');
    }
    ttlMs = Math.min(value.ttlMs, NOTIFICATION_ACTION_TTL_MS_MAX);
  }
  let resolvedSessionId = null;
  const rawSessionId = value.sessionId !== undefined ? value.sessionId : sessionId;
  if (rawSessionId !== undefined && rawSessionId !== null) {
    if (typeof rawSessionId !== 'string'
      || !NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(rawSessionId)) {
      throw actionError('action-invalid', 'actions.sessionId is invalid');
    }
    resolvedSessionId = rawSessionId;
  }
  if (!Array.isArray(value.buttons)) {
    throw actionError('action-invalid', 'actions.buttons must be an array');
  }
  const buttons = mergeActionButtons([
    value.buttons.map((raw, index) => normalizeActionButton(raw, index, {
      hasProvider,
      sessionId: resolvedSessionId,
    })),
  ], { onDebug });
  return Object.freeze({
    notificationId,
    ...(ttlMs !== null ? { ttlMs } : {}),
    ...(resolvedSessionId !== null ? { sessionId: resolvedSessionId } : {}),
    buttons: Object.freeze(buttons),
  });
}

/** Validate one descriptor against the §4.1 schema. */
function normalizeActionButton(raw, index, { hasProvider, sessionId }) {
  if (!isRecord(raw)) {
    throw actionError('action-invalid', `buttons[${index}] must be an object`);
  }
  const allowedKeys = ['id', 'label', 'style', 'kind', 'owner', 'payload', 'command', 'url', 'once', 'confirm'];
  const extraKey = Object.keys(raw).find((key) => !allowedKeys.includes(key));
  if (extraKey !== undefined) {
    throw actionError('action-invalid', `buttons[${index}] has an unknown field: ${extraKey}`);
  }
  if (typeof raw.id !== 'string' || !NOTIFICATION_ACTION_ID_PATTERN.test(raw.id)) {
    throw actionError('action-invalid', `buttons[${index}].id is invalid`);
  }
  const label = raw.label;
  if (typeof label !== 'string' || label.length < 1
    || label.length > NOTIFICATION_ACTION_LABEL_MAX_CHARS
    || Buffer.byteLength(label, 'utf8') > NOTIFICATION_ACTION_LABEL_MAX_BYTES
    || LABEL_CONTROL_CHARACTERS.test(label)) {
    throw actionError('action-invalid', `buttons[${index}].label is invalid`);
  }
  const style = raw.style === undefined ? 'secondary' : raw.style;
  if (!NOTIFICATION_ACTION_STYLES.includes(style)) {
    throw actionError('action-invalid', `buttons[${index}].style is invalid`);
  }
  const kind = raw.kind;
  if (!NOTIFICATION_ACTION_KINDS.includes(kind)) {
    throw actionError('action-invalid', `buttons[${index}].kind is invalid`);
  }
  if (raw.confirm === true) {
    // Reserved for a future dangerous-action confirmation; honoring it as a
    // no-op now would let callers believe a confirmation gate exists.
    throw actionError('action-invalid', `buttons[${index}].confirm is not supported yet`);
  }
  let once;
  if (raw.once === undefined) once = kind === 'callback';
  else if (typeof raw.once === 'boolean') once = raw.once;
  else throw actionError('action-invalid', `buttons[${index}].once must be a boolean`);

  const button = { id: raw.id, label, style, kind, once };
  if (kind === 'callback') {
    const owner = raw.owner;
    if (typeof owner !== 'string' || !NOTIFICATION_ACTION_OWNER_PATTERN.test(owner)) {
      throw actionError('action-invalid', `buttons[${index}].owner is required for callback buttons`);
    }
    if (typeof hasProvider === 'function' && hasProvider(owner) !== true) {
      throw actionError('action-provider-unknown', `Unknown notification action provider: ${owner}`);
    }
    button.owner = owner;
    button.payload = normalizeActionPayload(raw.payload, index);
  } else {
    if (raw.owner !== undefined || raw.payload !== undefined) {
      throw actionError('action-invalid', `buttons[${index}] carries callback-only fields`);
    }
    if (kind === 'command') {
      if (typeof raw.command !== 'string' || !NOTIFICATION_ACTION_COMMANDS[raw.command]) {
        throw actionError('action-invalid', `buttons[${index}].command must be a whitelisted key`);
      }
      // Session-parameterized commands need the id at delivery time: a button
      // that could never resolve must not reach a card at all.
      if ((raw.command === 'open-session' || raw.command === 'copy-session-id')
        && !NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(sessionId ?? '')) {
        throw actionError('action-invalid', `buttons[${index}] needs a valid sessionId for ${raw.command}`);
      }
      button.command = raw.command;
    } else {
      button.url = normalizeActionUrl(raw.url, index);
    }
  }
  return Object.freeze(button);
}

/**
 * Control characters are checked on the payload value itself, not on its JSON
 * text: `JSON.stringify` escapes U+0000-U+001F into `\u00XX`, so a text-level
 * regex can never see them. Object keys count as well — a key may carry them
 * after an `\u` escape in the serialized form.
 */
function payloadCarriesControlCharacters(value) {
  if (typeof value === 'string') return /[\u0000-\u001f]/u.test(value);
  if (Array.isArray(value)) return value.some(payloadCarriesControlCharacters);
  if (isRecord(value)) {
    return Object.keys(value).some((key) => /[\u0000-\u001f]/u.test(key))
      || Object.values(value).some(payloadCarriesControlCharacters);
  }
  return false;
}

/** Payloads are JSON values of at most 512 serialized bytes, control-char free. */
function normalizeActionPayload(payload, index) {
  if (payload === undefined || payload === null) return Object.freeze({});
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw actionError('action-invalid', `buttons[${index}].payload must be JSON-serializable`);
  }
  if (serialized === undefined) {
    throw actionError('action-invalid', `buttons[${index}].payload must be JSON-serializable`);
  }
  // Validate the JSON round-trip: this is the exact value the provider will
  // receive, with `toJSON` applied and control characters restored to their
  // real code points, so the check sees what the JSON text cannot show.
  const value = JSON.parse(serialized);
  if (Buffer.byteLength(serialized, 'utf8') > NOTIFICATION_ACTION_PAYLOAD_MAX_BYTES
    || payloadCarriesControlCharacters(value)) {
    throw actionError('action-invalid', `buttons[${index}].payload is too large or contains control characters`);
  }
  return Object.freeze(value);
}

/** Only https URLs without embedded credentials are accepted. */
function normalizeActionUrl(url, index) {
  if (typeof url !== 'string' || url.length > NOTIFICATION_ACTION_URL_MAX_CHARS) {
    throw actionError('action-invalid', `buttons[${index}].url is invalid`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw actionError('action-invalid', `buttons[${index}].url is invalid`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw actionError('action-invalid', `buttons[${index}].url must be an https URL without credentials`);
  }
  return url;
}

/**
 * Merge button groups into one card's keyboard: same id keeps the first, the
 * cap is four buttons and the total label budget is 96 characters. Dropped
 * buttons are reported through `onDebug` instead of failing the notification —
 * a button the cap rejected must not silence the notification itself.
 */
export function mergeActionButtons(groups, { onDebug = null } = {}) {
  const dropped = (button, reason) => {
    if (typeof onDebug === 'function') onDebug(button?.id ?? 'unknown', reason);
  };
  const merged = [];
  const seen = new Set();
  let labelChars = 0;
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const button of group) {
      if (!button || typeof button.id !== 'string') continue;
      if (seen.has(button.id)) {
        dropped(button, 'duplicate-id');
        continue;
      }
      const labelLength = typeof button.label === 'string' ? button.label.length : 0;
      if (merged.length >= NOTIFICATION_ACTION_MAX_BUTTONS
        || labelChars + labelLength > NOTIFICATION_ACTION_MAX_LABEL_CHARS) {
        dropped(button, 'budget-exceeded');
        continue;
      }
      seen.add(button.id);
      labelChars += labelLength;
      merged.push(button);
    }
  }
  return merged;
}

/**
 * Evaluate one press's access decisions up front. Callback buttons default to
 * owner-only: only a sender the policy recognizes as privileged may trigger a
 * third-party action. Command buttons walk the ordinary command permission,
 * exactly like the typed command would.
 */
export function evaluateNotificationPressAccess(accessPolicy, { conversationType, senderIds }) {
  const callbackDecision = evaluateInboundAccess(accessPolicy, {
    conversationType,
    senderIds,
    isCommand: false,
  });
  const commandDecision = evaluateInboundAccess(accessPolicy, {
    conversationType,
    senderIds,
    isCommand: true,
  });
  return {
    callbackDecision,
    commandDecision,
    callbackAllowed: callbackDecision.reason === 'privileged-sender',
    commandAllowed: commandDecision.allowed === true,
  };
}

/** Short chat message shown when a toast is unavailable or already spent. */
export function notificationPressFailureText() {
  return t('操作处理失败，请稍后重试。');
}

/**
 * The shared press pipeline for one notification card button.
 *
 * Order is the safety story, borrowed from the approval card: acknowledge
 * first (the client spinner stops even when the press loses), refuse presses
 * the access policy rejects **before** claiming (a stranger's tap must not
 * consume the owner's click), then claim synchronously so concurrent taps
 * execute once, and only then dispatch.
 *
 * The channel supplies the platform primitives:
 * - `answer(text?)` — the one callback acknowledgement/toast;
 * - `runCommand(text, { accessDecision })` — replay a whitelisted command as
 *   if the user had typed it;
 * - `reply(text)` — send one plain chat message as the press outcome. Only
 *   the reply-type `copy-session-id` button uses it: an IM bot cannot write
 *   the user's clipboard, so the press answers with the bare session id on a
 *   line of its own (no markup, nothing else to select) that the user can
 *   copy. A channel that cannot send plain messages omits the primitive and
 *   the press honestly reports the failure;
 * - `editCard({ nonce, messageId, text?, retireKeyboard? })` — in-place edit
 *   of the pressed card;
 * - `retireRelatedCards({ notificationId, exceptNonce })` — clear the
 *   keyboards of the sibling cards fanned out for the same notification;
 * - `resolveProvider(owner)` — the in-process provider registry lookup.
 *
 * Returns `{ handled: true, status }`; `handled` is only false when the
 * payload was not ours, so the caller can fall back to its own branches.
 */
export async function handleNotificationPress({
  press,
  registry,
  access,
  answer,
  runCommand,
  reply,
  editCard,
  retireRelatedCards,
  resolveProvider,
  logger = console,
  handleTimeoutMs = NOTIFICATION_ACTION_HANDLE_TIMEOUT_MS,
  toastWindowMs = NOTIFICATION_ACTION_TOAST_WINDOW_MS,
  now = Date.now,
} = {}) {
  const parsed = NOTIFICATION_ACTION_CALLBACK_NAMESPACE.parse(press?.data);
  if (!parsed) return { handled: false };
  const nonce = parsed.nonce;
  const ack = async (text) => { await answer?.(text); };
  const retireKeyboardOnly = async () => {
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
  };
  const entry = registry?.get(nonce) ?? null;
  if (!entry) {
    // Process restart (or a foreign replay): the nonce is gone, say so.
    await ack(actionCardStateText(ACTION_CARD_STATUS.UNKNOWN));
    await retireKeyboardOnly();
    logger.debug?.(`[dsh-im] notification action action=${parsed.action} status=unknown`);
    return { handled: true, status: ACTION_CARD_STATUS.UNKNOWN };
  }
  const card = entry.payload ?? {};
  const button = (Array.isArray(card.buttons) ? card.buttons : [])
    .find((candidate) => candidate?.id === parsed.action);
  if (!button) {
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    await ack(actionCardStateText(ACTION_CARD_STATUS.UNKNOWN));
    await retireKeyboardOnly();
    return { handled: true, status: ACTION_CARD_STATUS.STALE };
  }
  // Access before claim: a refused press must not consume the one-shot click.
  if (button.kind === 'callback' && access?.callbackAllowed !== true) {
    await ack(t('只有机器人所有者可以执行这个操作。'));
    return { handled: true, status: 'owner-denied' };
  }
  if (button.kind === 'command' && access?.commandAllowed !== true) {
    await ack(t(COMMAND_PERMISSION_DENIED_MESSAGE));
    return { handled: true, status: 'command-denied' };
  }
  // Callbacks are one-shot by default; `once: true` retires the card after the
  // first press of any kind. Plain command/url buttons stay re-pressable, so
  // they skip the claim entirely.
  const needsClaim = button.kind === 'callback' || button.once === true;
  if (needsClaim) {
    const claimed = registry.claim(nonce);
    if (claimed.status !== ACTION_CARD_STATUS.ACTIVE) {
      await ack(actionCardStateText(claimed.status));
      if (claimed.status !== ACTION_CARD_STATUS.CLAIMED) {
        await retireKeyboardOnly();
      }
      return { handled: true, status: claimed.status };
    }
  }
  if (button.kind === 'command') {
    if (NOTIFICATION_ACTION_COMMANDS[button.command]?.replySessionId === true) {
      return dispatchSessionIdReplyPress({
        button, entry, nonce, press, ack, reply, editCard, registry, logger,
      });
    }
    return dispatchCommandPress({
      button, entry, nonce, press, ack, runCommand, editCard, retireRelatedCards, logger,
      registry, access,
    });
  }
  if (button.kind === 'url') {
    // The platform opens the link itself; no callback reaches this handler.
    return { handled: true, status: 'url' };
  }
  return dispatchCallbackPress({
    button, entry, nonce, press, ack, editCard, retireRelatedCards, resolveProvider,
    registry, logger, handleTimeoutMs, toastWindowMs, now,
  });
}

/** Command presses replay the whitelisted text through the channel. */
async function dispatchCommandPress({
  button, entry, nonce, press, ack, runCommand, editCard, retireRelatedCards, logger,
  registry, access,
}) {
  const commandText = notificationCommandText(button, { sessionId: entry.payload?.sessionId });
  if (!commandText) {
    // Unresolvable at press time (session id lost or malformed): the button can
    // never run, so retire the card instead of guessing. This is a terminal
    // stale outcome with the same "no longer exists" notice as every other
    // unresolvable card, and it must not throw on the way.
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    await ack(actionCardStateText(ACTION_CARD_STATUS.UNKNOWN));
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
    return { handled: true, status: ACTION_CARD_STATUS.STALE };
  }
  logger.debug?.(`[dsh-im] notification action command=${button.command} status=dispatched`);
  if (button.once === true) {
    registry.settle(nonce, ACTION_CARD_STATUS.RESOLVED);
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
    await retireRelatedCards?.({ notificationId: entry.payload?.notificationId, exceptNonce: nonce });
  }
  try {
    await runCommand?.(commandText, { accessDecision: access?.commandDecision ?? null });
  } catch (error) {
    logger.warn?.(
      `[dsh-im] notification action command=${button.command} status=failed:`,
      error?.message ?? error,
    );
  }
  await ack(t('已执行。'));
  return { handled: true, status: 'dispatched' };
}

/**
 * Reply-type presses (`copy-session-id`) answer with the bare session id text
 * instead of replaying a command. Like plain command buttons they skip the
 * claim and stay re-pressable; the session id comes from the card payload,
 * never from the callback. An unusable id is the same terminal stale outcome
 * as an unresolvable command press.
 */
async function dispatchSessionIdReplyPress({
  button, entry, nonce, press, ack, reply, editCard, logger, registry,
}) {
  const replyText = notificationSessionIdReplyText(entry.payload?.sessionId);
  if (!replyText) {
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    await ack(actionCardStateText(ACTION_CARD_STATUS.UNKNOWN));
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
    return { handled: true, status: ACTION_CARD_STATUS.STALE };
  }
  logger.debug?.(`[dsh-im] notification action command=${button.command} status=dispatched`);
  if (typeof reply !== 'function') {
    // No reply primitive means the channel cannot deliver the answer; say so
    // instead of acknowledging a send that never happened.
    logger.warn?.(`[dsh-im] notification action command=${button.command} status=failed: no reply primitive`);
    await ack(notificationPressFailureText());
    return { handled: true, status: 'dispatch-failed' };
  }
  try {
    await reply(replyText);
  } catch (error) {
    logger.warn?.(
      `[dsh-im] notification action command=${button.command} status=failed:`,
      error?.message ?? error,
    );
    await ack(notificationPressFailureText());
    return { handled: true, status: 'dispatch-failed' };
  }
  await ack(t('已发送会话ID'));
  return { handled: true, status: 'dispatched' };
}

/** Callback presses invoke the owning provider under a hard timeout. */
async function dispatchCallbackPress({
  button, entry, nonce, press, ack, editCard, retireRelatedCards, resolveProvider,
  registry, logger, handleTimeoutMs, toastWindowMs, now,
}) {
  const provider = typeof resolveProvider === 'function' ? resolveProvider(button.owner) : null;
  if (!provider || typeof provider.handle !== 'function') {
    registry.settle(nonce, ACTION_CARD_STATUS.REVOKED);
    await ack(actionCardStateText(ACTION_CARD_STATUS.UNKNOWN));
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
    await retireRelatedCards?.({ notificationId: entry.payload?.notificationId, exceptNonce: nonce });
    logger.debug?.(
      `[dsh-im] notification action provider=${button.owner} action=${button.id} status=revoked`,
    );
    return { handled: true, status: ACTION_CARD_STATUS.REVOKED };
  }
  const startedAt = now();
  const invocation = (async () => {
    try {
      const value = await provider.handle({
        notificationId: entry.payload?.notificationId ?? null,
        actionId: button.id,
        payload: button.payload ?? {},
        actor: press?.senderId ?? null,
        conversationKey: entry.conversationKey ?? null,
        nonce,
      });
      return { kind: 'outcome', value };
    } catch (error) {
      return { kind: 'error', error };
    }
  })();
  const outcome = await Promise.race([
    invocation,
    delay(toastWindowMs, { kind: 'toast-window' }),
  ]);
  let callbackResult;
  if (outcome.kind === 'toast-window') {
    // The provider is slower than the toast window: stop the spinner now and
    // let the outcome travel through the card edit or a follow-up notice.
    await ack();
    const settled = await Promise.race([
      invocation,
      delay(Math.max(handleTimeoutMs - toastWindowMs, 0), { kind: 'timeout' }),
    ]);
    callbackResult = callbackOutcome({
      outcome: settled.kind === 'timeout' ? { kind: 'timeout' } : settled,
      registry, nonce, button, logger, startedAt, now,
    });
  } else {
    callbackResult = callbackOutcome({
      outcome, registry, nonce, button, logger, startedAt, now,
    });
  }
  const { status, toast, receiptAppend } = callbackResult;
  await ack(toast);
  if (status === ACTION_CARD_STATUS.RESOLVED) {
    const receiptText = appendReceiptText(entry.payload?.text, receiptAppend);
    const messageId = entry.payload?.messageId ?? press?.providerMessageId;
    await editCard?.({ nonce, messageId, text: receiptText, retireKeyboard: true }).catch((error) => {
      logger.warn?.(
        `[dsh-im] notification action provider=${button.owner} action=${button.id} status=edit-failed:`,
        error?.message ?? error,
      );
    });
    await retireRelatedCards?.({ notificationId: entry.payload?.notificationId, exceptNonce: nonce });
  } else if (status !== 'retryable') {
    await editCard?.({ nonce, messageId: press?.providerMessageId, retireKeyboard: true }).catch(() => undefined);
  }
  return { handled: true, status };
}

/** Map one provider result onto the card's next state and feedback text. */
function callbackOutcome({ outcome, registry, nonce, button, logger, startedAt, now }) {
  const elapsed = now() - startedAt;
  if (outcome.kind === 'timeout') {
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    return finishOutcome({
      status: ACTION_CARD_STATUS.STALE,
      toast: notificationPressFailureText(),
      logger,
      providerId: button?.owner,
      actionId: button?.id,
      detail: 'timeout',
      elapsed,
    });
  }
  if (outcome.kind === 'error') {
    // Only provider, action and status reach the log — never payload or URL.
    logger.warn?.(
      `[dsh-im] notification action provider=${button?.owner ?? 'unknown'}`
        + ` action=${button?.id ?? 'unknown'} status=error:`,
      outcome.error?.message ?? outcome.error,
    );
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    return finishOutcome({
      status: ACTION_CARD_STATUS.STALE,
      toast: notificationPressFailureText(),
      logger,
      providerId: button?.owner,
      actionId: button?.id,
      detail: 'error',
      elapsed,
    });
  }
  const value = outcome.value;
  if (isRecord(value) && value.ok === false && value.retryable === true) {
    registry.releaseClaim(nonce);
    return finishOutcome({
      status: 'retryable',
      toast: pickText(value.text) ?? t('操作未能完成，请稍后重试。'),
      logger,
      providerId: button?.owner,
      actionId: button?.id,
      detail: 'retryable',
      elapsed,
    });
  }
  if (isRecord(value) && value.ok === false) {
    registry.settle(nonce, ACTION_CARD_STATUS.STALE);
    return finishOutcome({
      status: ACTION_CARD_STATUS.STALE,
      toast: pickText(value.text) ?? notificationPressFailureText(),
      logger,
      providerId: button?.owner,
      actionId: button?.id,
      detail: 'rejected',
      elapsed,
    });
  }
  registry.settle(nonce, ACTION_CARD_STATUS.RESOLVED);
  return finishOutcome({
    status: ACTION_CARD_STATUS.RESOLVED,
    toast: pickText(value?.text) ?? t('✅ 操作已完成。'),
    receiptAppend: pickText(value?.edit?.appendText) ?? pickText(value?.text) ?? t('✅ 操作已完成。'),
    logger,
    providerId: button?.owner,
    actionId: button?.id,
    detail: 'resolved',
    elapsed,
  });
}

function finishOutcome({ status, toast, receiptAppend = null, logger, providerId, actionId, detail, elapsed }) {
  const level = status === ACTION_CARD_STATUS.RESOLVED || status === 'retryable' ? 'debug' : 'warn';
  logger[level]?.(
    `[dsh-im] notification action provider=${providerId ?? 'unknown'} action=${actionId ?? 'unknown'}`
      + ` status=${detail} elapsedMs=${Number.isFinite(elapsed) ? Math.round(elapsed) : '?'}`,
  );
  return { status, toast, receiptAppend };
}

function pickText(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function appendReceiptText(cardText, appendText) {
  const base = typeof cardText === 'string' && cardText ? cardText : '';
  const append = typeof appendText === 'string' && appendText.trim() ? appendText : null;
  if (!append) return base;
  return base ? `${base}\n\n${append}` : append;
}

/**
 * The fixed text fallback for channels without keyboards. Only notifications
 * that carry buttons get a line; the notice body itself stays untouched. The
 * delivery layer enables the line in a later phase; the format is fixed here
 * so every channel degrades identically.
 */
export function notificationActionFallbackLine(buttons, { sessionId = null } = {}) {
  const commands = [];
  const urls = [];
  for (const button of Array.isArray(buttons) ? buttons : []) {
    if (button?.kind === 'command') {
      const text = notificationCommandText(button, { sessionId });
      if (text) commands.push(text);
    } else if (button?.kind === 'url' && typeof button.url === 'string') {
      urls.push(button.url);
    }
    // Callback buttons cannot degrade: their outcome needs a live provider,
    // so a text copy would promise an interaction the channel cannot deliver.
  }
  const lines = [];
  if (commands.length > 0) {
    lines.push(t('操作：{actions}', { actions: commands.join(' ｜ ') }));
    lines.push(t('也可以直接回复「继续」或「重试」。'));
  }
  for (const url of urls) lines.push(url);
  return lines.length > 0 ? lines.join('\n') : null;
}
