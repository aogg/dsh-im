// Shared failure receipt: which failures earn a card, which buttons it carries,
// the exact card body, and the texts each press answers with.
//
// The card exists so the user can finish the message without remembering a
// command, so these assertions are about user-visible text and about the safety
// rules that decide which buttons may appear (no 重发 for a message whose
// attachments cannot be replayed).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTIONABLE_FAILURE_CODES,
  FAILURE_CARD_ACTIONS,
  FAILURE_CARD_CALLBACK_NAMESPACE,
  encodeFailureCardAction,
  failureCardActionText,
  failureCardButtonSpecs,
  failureCardClaimNotice,
  failureCardText,
  failureProgressText,
  isActionableFailure,
  parseFailureCardPress,
} from '../src/channels/shared/failure-card.mjs';
import { classifyMessageFailure } from '../src/channels/shared/message-failure.mjs';

function timeoutFailure() {
  const error = Object.assign(new Error('reply timed out'), { code: 'harness-reply-timeout' });
  return classifyMessageFailure(error, { referenceId: 'MF-8FF26280' });
}

test('a reply timeout classifies as MODEL_REPLY_TIMEOUT and earns a card', () => {
  const failure = timeoutFailure();
  assert.equal(failure.code, 'MODEL_REPLY_TIMEOUT');
  assert.equal(failure.referenceId, 'MF-8FF26280');
  assert.equal(isActionableFailure(failure), true);
  // 明确不可操作的一类不弹卡：凭据/权限/限流/未知问题重复点重发只会重复失败，
  // 这些失败保持原来的纯文本回执（其「错误码/参考号」就是用户要提供的全部）。
  for (const code of [
    'MODEL_AUTH', 'MODEL_QUOTA', 'MODEL_RATE_LIMIT', 'CHANNEL_PERMISSION',
    'SESSION_NOT_FOUND', 'INPUT_INVALID', 'INTERNAL_UNKNOWN',
  ]) {
    assert.equal(isActionableFailure({ code }), false, code);
  }
  assert.equal(isActionableFailure(null), false);
  for (const code of ACTIONABLE_FAILURE_CODES) {
    assert.equal(isActionableFailure({ code }), true, code);
  }
});

test('the card carries 重发/任务过程/查看状态/停止 in that order', () => {
  const specs = failureCardButtonSpecs(timeoutFailure());
  assert.deepEqual(specs.map((spec) => spec.label), ['重发', '任务过程', '查看状态', '停止']);
  assert.deepEqual(specs.map((spec) => spec.action), [
    FAILURE_CARD_ACTIONS.RESEND,
    FAILURE_CARD_ACTIONS.PROGRESS,
    FAILURE_CARD_ACTIONS.STATUS,
    FAILURE_CARD_ACTIONS.STOP,
  ]);
  assert.equal(specs[0].style, 'primary');
  assert.equal(specs[3].style, 'danger');

  // 原消息带图片/文件：不给「重发」，其余照旧。
  const noResend = failureCardButtonSpecs(timeoutFailure(), { resendable: false });
  assert.deepEqual(noResend.map((spec) => spec.label), ['任务过程', '查看状态', '停止']);
});

test('the card body keeps the failure sentence, the reference id and what each press does', () => {
  const failure = timeoutFailure();
  const idle = failureCardText(failure, { running: false });
  assert.match(idle, /⚠️ 这条消息没有顺利完成/u);
  assert.match(idle, /等待模型回复超时，任务可能仍在运行/u);
  assert.match(idle, /错误码：MODEL_REPLY_TIMEOUT；参考号：MF-8FF26280/u);
  assert.match(idle, /点「重发」会立即重新提交这条消息。/u);
  assert.doesNotMatch(idle, /先排队/u);

  // 有任务在跑时文案必须预告「会先排队」，否则用户会以为会并发跑两份。
  const running = failureCardText(failure, { running: true });
  assert.match(running, /重发会先排队（不会同时跑两份）/u);
  assert.match(running, /任务可能仍在后台运行/u);

  // 不能重发时明说原因，不留一个点了也没用的按钮。
  const noResend = failureCardText(failure, { resendable: false });
  assert.match(noResend, /原消息包含图片或文件，无法一键重发/u);
  assert.doesNotMatch(noResend, /点「重发」/u);
});

test('each press answers with its own state text', () => {
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'queued'), /已重新排队/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'started'), /已重新提交/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'error'), /重发没有完成/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'started', { resendable: false }),
    /原消息包含图片或文件/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.STATUS, 'sent'), /已发送当前状态/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.STOP, 'none'), /当前没有正在运行的任务/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.STOP, 'stopped'), /已发送停止指令/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.STOP, 'unavailable'), /暂时无法停止任务/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.PROGRESS, 'none'), /没有后台待推送的结果/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.PROGRESS, 'pending'), /任务仍在后台运行/u);
  // 权限与失效是统一的拒绝文案：卡片本身可能已被转发给别人。
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'denied'), /没有权限/u);
  assert.match(failureCardActionText(FAILURE_CARD_ACTIONS.RESEND, 'missing'), /这条消息已失效/u);
  assert.match(failureCardActionText('nope', 'unknown-action'), /无法识别/u);
});

test('「任务过程」reports pending background results, never a fake progress', () => {
  const none = failureProgressText({ pending: 0 });
  assert.match(none, /没有后台待推送的结果/u);
  const pending = failureProgressText({
    pending: 2, since: Date.now() - 90_000, attempts: 3,
  });
  assert.match(pending, /任务仍在后台运行：共 2 条待推送结果/u);
  assert.match(pending, /后台监视已持续 1 分 30 秒/u);
  assert.match(pending, /结果推送已尝试 3 次/u);
  assert.match(pending, /发送 \/stop 停止任务/u);
});

test('the callback namespace round-trips and rejects anything foreign', () => {
  const data = encodeFailureCardAction('nonce123', FAILURE_CARD_ACTIONS.STOP);
  assert.equal(data, 'fc1|nonce123|stop');
  assert.deepEqual(parseFailureCardPress(data), { nonce: 'nonce123', action: 'stop', data });
  // 卡片回调既可能带原始字符串，也可能被包成 { action } 值对象。
  assert.equal(parseFailureCardPress({ action: data })?.action, 'stop');
  assert.equal(parseFailureCardPress('qm1|nonce123|stop'), null, '排队回执的命名空间不能被误认');
  assert.equal(parseFailureCardPress('fc1|nonce123|nope nope'), null);
  assert.equal(parseFailureCardPress(undefined), null);
  assert.equal(FAILURE_CARD_CALLBACK_NAMESPACE.prefix, 'fc1');
});

test('the refused-claim notice comes from the shared card registry texts', () => {
  assert.match(failureCardClaimNotice('resolved'), /已处理/u);
  assert.match(failureCardClaimNotice('expired'), /过期/u);
});
