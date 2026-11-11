// failure-card.mjs — the card-shaped receipt for a message that failed in a way
// the user can act on (a reply timeout, an unconfirmed submission, a transient
// transport error…).
//
// Plain text tells the user what happened; a card lets them *finish* what the
// message was doing without composing a command. The four buttons are the
// smallest complete set:
//
//   重发   — submit the same message again. It goes through the normal inbound
//            pipeline, so a still-running turn makes it queue (with the usual
//            queue receipt) instead of starting a second, duplicate turn.
//   任务过程 — when the task is still running in the background, report that a
//            late result will be pushed here; when it is not, say so plainly.
//   查看状态 — the same fields as typing /status.
//   停止   — stop the turn this receipt is about (the /stop path).
//
// Safety rules, all shared instead of re-implemented per channel:
//   1. `ActionCardRegistry.claim()` runs before the first `await`, so two taps
//      can never both resubmit;
//   2. every press re-checks live state and answers with an explicit refusal
//      text instead of silently doing nothing;
//   3. a receipt whose original message carried images/files offers no 重发
//      button — the attachments have their own TTL and cannot be replayed.

import { actionCardStateText, createCallbackNamespace } from './action-card.mjs';
import { messageFailureText } from './message-failure.mjs';
import { t } from './i18n.mjs';

/** Versioned, 64-byte-safe callback namespace for failure receipts. */
export const FAILURE_CARD_CALLBACK_NAMESPACE = createCallbackNamespace('fc1');

export const FAILURE_CARD_ACTIONS = Object.freeze({
  RESEND: 'resend',
  PROGRESS: 'progress',
  STATUS: 'status',
  STOP: 'stop',
});

/**
 * The failure codes whose next step is a user decision, i.e. exactly the
 * "we are not sure this message got anywhere / it may still be running" family
 * and the transient transport stalls behind it.
 *
 * Deliberately excluded: credential, quota, permission and content failures (a
 * 重发 there only reproduces the same failure), and the deterministic outcome
 * failures (rate limit, internal unknown) whose existing text receipt already
 * ends with the 错误码/参考号 line users quote to support. A card is not a
 * cosmetic upgrade — it is reserved for the failures where the four buttons are
 * the actual next step.
 */
export const ACTIONABLE_FAILURE_CODES = Object.freeze([
  'MODEL_REPLY_TIMEOUT',
  'HARNESS_RESULT_UNCERTAIN',
  'HARNESS_TIMEOUT',
  'REQUEST_TIMEOUT',
  'NETWORK_ERROR',
  'MODEL_TIMEOUT',
  'MODEL_TRANSPORT',
  'MODEL_SERVICE',
  'MODEL_STREAM',
]);

/** Encode one button value: `fc1|<nonce>|<action>`. */
export function encodeFailureCardAction(nonce, action) {
  return FAILURE_CARD_CALLBACK_NAMESPACE.encode({ nonce, action });
}

/** Parse a press from either a raw string or a `{ action }` callback value. */
export function parseFailureCardPress(value) {
  const data = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && typeof value.action === 'string' ? value.action : null);
  if (!data) return null;
  const parsed = FAILURE_CARD_CALLBACK_NAMESPACE.parse(data);
  return parsed ? { ...parsed, data } : null;
}

/** Whether this failure is worth a card (and, therefore, worth buttons). */
export function isActionableFailure(failure) {
  return Boolean(failure)
    && typeof failure.code === 'string'
    && ACTIONABLE_FAILURE_CODES.includes(failure.code);
}

/**
 * The buttons, in render order. `resendable: false` (the original message
 * carried images or files) keeps the card but drops the one action that would
 * silently swallow those attachments.
 */
export function failureCardButtonSpecs(failure, { resendable = true } = {}) {
  const buttons = [];
  if (resendable) {
    buttons.push({ action: FAILURE_CARD_ACTIONS.RESEND, label: t('重发'), style: 'primary' });
  }
  buttons.push(
    { action: FAILURE_CARD_ACTIONS.PROGRESS, label: t('任务过程'), style: 'default' },
    { action: FAILURE_CARD_ACTIONS.STATUS, label: t('查看状态'), style: 'default' },
    { action: FAILURE_CARD_ACTIONS.STOP, label: t('停止'), style: 'danger' },
  );
  return buttons;
}

/**
 * The card body: the same failure sentence and reference id the text receipt
 * carried, plus what each button will actually do in the current state.
 * `messageFailureText` stays the single source for the failure sentence and the
 * 错误码/参考号 line, so the card and the text fallback never drift.
 */
export function failureCardText(failure, { resendable = true, running = false } = {}) {
  const lines = [t('⚠️ 这条消息没有顺利完成'), '', messageFailureText(failure), ''];
  if (resendable) {
    lines.push(running
      ? t('点「重发」会把这条消息重新提交；当前任务仍在运行，重发会先排队（不会同时跑两份）。')
      : t('点「重发」会立即重新提交这条消息。'));
  } else {
    lines.push(t('原消息包含图片或文件，无法一键重发；请重新发送这条消息。'));
  }
  if (running) {
    lines.push(t('任务可能仍在后台运行：结果出来会自动推送到这里，也可点「任务过程」查看。'));
  }
  return lines.join('\n');
}

/** The state text of one press outcome, used for the card edit / reply. */
export function failureCardActionText(action, outcome, { resendable = true } = {}) {
  if (outcome === 'denied') return t('你没有权限操作这条消息。');
  if (outcome === 'missing') return t('这条消息已失效，请重新发送。');
  if (outcome === 'claimed') return failureCardClaimNotice(outcome);
  if (action === FAILURE_CARD_ACTIONS.RESEND) {
    if (!resendable) return t('原消息包含图片或文件，无法一键重发；请重新发送这条消息。');
    if (outcome === 'queued') return t('已重新排队：当前任务结束后会接着执行。');
    if (outcome === 'started') return t('已重新提交，本轮结果会出现在当前对话中。');
    return t('重发没有完成，请稍后重新发送这条消息。');
  }
  if (action === FAILURE_CARD_ACTIONS.PROGRESS) {
    if (outcome === 'pending') return t('任务仍在后台运行；结果出来会自动推送到这里。');
    return t('这条任务已经没有后台待推送的结果，可以点「查看状态」确认会话状态。');
  }
  if (action === FAILURE_CARD_ACTIONS.STATUS) {
    return t('已发送当前状态。');
  }
  if (action === FAILURE_CARD_ACTIONS.STOP) {
    if (outcome === 'stopped') return t('已发送停止指令，任务正在停止。');
    if (outcome === 'none') return t('当前没有正在运行的任务，无需停止。');
    return t('暂时无法停止任务，请稍后重试或发送 /stop。');
  }
  return t('这条消息的操作无法识别，未执行任何操作。');
}

/** The notice for a press whose claim was refused by the shared registry. */
export function failureCardClaimNotice(status) {
  return actionCardStateText(status);
}

/**
 * 「任务过程」report for a task that is (or was) running in the background.
 * `since` is the moment the deferred delivery started watching it; `attempts`
 * counts failed push attempts, which is exactly what "still trying" means.
 */
export function failureProgressText({ pending = 0, since = null, attempts = 0 } = {}) {
  if (!Number.isFinite(pending) || pending <= 0) return failureCardActionText(FAILURE_CARD_ACTIONS.PROGRESS, 'none');
  const lines = [t('任务仍在后台运行：共 {count} 条待推送结果。', { count: pending })];
  if (Number.isFinite(since) && since > 0) {
    const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
    lines.push(t('后台监视已持续 {elapsed}。', { elapsed: formatElapsed(seconds) }));
  }
  if (Number.isFinite(attempts) && attempts > 0) {
    lines.push(t('结果推送已尝试 {attempts} 次，仍在重试。', { attempts }));
  }
  lines.push(t('结果出来会自动推送到这里，也可以发送 /stop 停止任务。'));
  return lines.join('\n');
}

function formatElapsed(totalSeconds) {
  if (totalSeconds < 60) return t('{seconds} 秒', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return t('{minutes} 分 {seconds} 秒', { minutes, seconds: totalSeconds % 60 });
  return t('{hours} 小时 {minutes} 分', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}
