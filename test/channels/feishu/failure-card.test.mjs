// Feishu: an actionable failure (reply timeout / unconfirmed submit) is shown as
// a card with 重发/任务过程/查看状态/停止 instead of a bare text receipt.
//
// The assertions are user-visible: the card body (failure sentence, 错误码与参考号,
// what each press does), the button identities, and how many times the harness
// was actually reached (a resend must submit once, a second tap must not).

import assert from 'node:assert/strict';
import test from 'node:test';

import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';

function eventually(predicate, message = 'condition was not met') {
  return (async () => {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(message);
  })();
}

function event(messageId, text, overrides = {}) {
  const { senderOpenId = 'ou_user', ...messageOverrides } = overrides;
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      message_type: 'text',
      chat_type: 'p2p',
      chat_id: 'oc_chat',
      content: JSON.stringify({ text }),
      ...messageOverrides,
    },
  };
}

function bridgeStatus() {
  return {
    messagesReceived: 0,
    messagesReplied: 0,
    messagesRejected: 0,
    lastMessageAt: null,
    lastReplyAt: null,
    lastRejectedAt: null,
    lastError: null,
  };
}

function stateFixture(initialSessions = []) {
  const sessions = new Map(initialSessions);
  const seen = new Set();
  // 延迟交付的持久化接口：有它，MODEL_REPLY_TIMEOUT 才会真的登记一条后台任务，
  // 卡片上的「任务仍在后台运行 / 重发会先排队」才有事实依据。
  const deferred = new Map();
  return {
    sessions,
    deferred,
    state: {
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => seen.add(id),
      sessionFor: (key) => sessions.get(key) ?? null,
      setSession: async (key, sessionId) => sessions.set(key, sessionId),
      clearSession: async (key) => sessions.delete(key),
      deferredEntries: async () => [...deferred.values()],
      putDeferred: async (entry) => { deferred.set(entry.id, entry); },
      patchDeferred: async (id, patch) => {
        const current = deferred.get(id);
        if (current) deferred.set(id, { ...current, ...patch });
      },
      removeDeferred: async (id) => { deferred.delete(id); },
    },
  };
}

function clientFixture({ creates, replies, patches, failInteractive = false } = {}) {
  let sequence = 0;
  const nextId = () => {
    sequence += 1;
    return `om_${sequence}`;
  };
  const record = (sink, request) => {
    const interactive = request?.data?.msg_type === 'interactive';
    sink.push({
      chatId: request?.data?.receive_id ?? request?.path?.message_id,
      msgType: request?.data?.msg_type,
      content: interactive ? JSON.parse(request.data.content) : request.data.content,
      text: interactive ? null : JSON.parse(request.data.content).text,
    });
  };
  return {
    im: { v1: { message: {
      create: async (request) => {
        if (request?.data?.msg_type === 'interactive' && failInteractive) {
          throw new Error('card create refused');
        }
        record(creates, request);
        return { code: 0, data: { message_id: nextId(), chat_id: request.data.receive_id } };
      },
      reply: async (request) => {
        if (request?.data?.msg_type === 'interactive' && failInteractive) {
          throw new Error('card reply refused');
        }
        record(replies, { data: { ...request.data, receive_id: request.path?.message_id } });
        return { code: 0, data: { message_id: nextId() } };
      },
      patch: async (request) => {
        patches.push(request);
        return { code: 0 };
      },
    } } },
  };
}

function textFromCard(card) {
  const first = card?.body?.elements?.[0];
  return typeof first?.content === 'string' ? first.content : '';
}

function buttonsFromCard(card) {
  const buttons = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.tag === 'button') buttons.push(value);
    for (const child of Object.values(value)) visit(child);
  };
  visit(card?.body?.elements);
  return buttons;
}

function callbackAction(button) {
  return button.behaviors?.find((behavior) => behavior?.type === 'callback')?.value?.action;
}

function cardActionEvent(messageId, encodedAction, operatorOpenId = 'ou_user') {
  return {
    operator: { open_id: operatorOpenId },
    action: { value: { action: encodedAction } },
    context: { open_message_id: messageId },
  };
}

function failureFixture({
  failInteractive = false,
  failureCode = 'harness-reply-timeout',
  providerCode = null,
  stopResult = true,
} = {}) {
  const creates = [];
  const replies = [];
  const patches = [];
  const asked = [];
  const stops = [];
  const fixture = stateFixture([['p2p:ou_user', 'session-timeout']]);
  let askCount = 0;
  const session = {
    sessionExists: async () => true,
    ask: async (text) => {
      askCount += 1;
      asked.push(text);
      if (askCount === 1) {
        throw Object.assign(new Error('reply timed out'), {
          code: failureCode,
          ...(providerCode ? { providerCode } : {}),
          details: { sessionId: 'session-timeout', turn: 1 },
        });
      }
      return `完成：${text}`;
    },
    stopActiveTurn: async (control) => {
      stops.push({ control });
      return stopResult;
    },
    steerActiveTurn: async () => false,
  };
  const harness = {
    sessionExists: async () => true,
    ensureRunning: async () => true,
    currentWorkspace: () => '/work/dsh-im',
    workspaceSession: () => session,
    // 后台结果读取：这里只回答「这一回合还没有终局事件」，任务继续等待。
    rpc: async () => ({ events: [], hasMore: false }),
  };
  const bridge = new FeishuHarnessBridge({
    client: clientFixture({ creates, replies, patches, failInteractive }),
    channel: {},
    harness,
    state: fixture.state,
    status: bridgeStatus(),
    allowedSenderOpenIds: new Set(['ou_user']),
    botName: '飞书机器人',
    logger: { info() {}, warn() {}, error() {} },
  });
  const all = () => creates.concat(replies);
  return {
    bridge,
    asked,
    stops,
    creates,
    replies,
    failureCards() {
      return all().filter((entry) => entry.msgType === 'interactive'
        && /这条消息没有顺利完成/u.test(textFromCard(entry.content)));
    },
    textSends() {
      return all().filter((entry) => entry.msgType === 'text');
    },
  };
}

test('MODEL_REPLY_TIMEOUT arrives as a card, not a wall of text', async () => {
  const f = failureFixture();
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1, 'no failure receipt card was sent');

  const cardEntry = f.failureCards()[0];
  const card = cardEntry.content;
  const body = textFromCard(card);
  assert.match(body, /⚠️ 这条消息没有顺利完成/u);
  assert.match(body, /等待模型回复超时，任务可能仍在运行/u);
  assert.match(body, /错误码：MODEL_REPLY_TIMEOUT；参考号：MF-[A-Z0-9]+/u);
  // 回复超时说明这次回合还在后台跑：卡片必须预告「重发先排队」，避免重复跑。
  assert.match(body, /重发会先排队（不会同时跑两份）/u);
  assert.match(body, /任务可能仍在后台运行/u);

  // 回执回在用户那条消息下方，落在同一个话题里。
  assert.equal(cardEntry.chatId, 'm1');

  const buttons = buttonsFromCard(card);
  assert.deepEqual(buttons.map((button) => button.text.content), ['重发', '任务过程', '查看状态', '停止']);
  const actions = buttons.map(callbackAction);
  assert.match(actions[0], /^fc1\|[A-Za-z0-9_-]{1,32}\|resend$/u);
  assert.match(actions[3], /^fc1\|[A-Za-z0-9_-]{1,32}\|stop$/u);
  assert.equal(actions[0].split('|')[1], actions[3].split('|')[1], 'all buttons share one receipt');

  // 不再额外发一条同样内容的纯文本失败回执。
  assert.equal(f.textSends().filter((entry) => /等待模型回复超时/u.test(entry.text)).length, 0);
});

test('重发 replays the same message through the normal pipeline exactly once', async () => {
  const f = failureFixture();
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1);
  const card = f.failureCards()[0].content;
  const cardMessageId = f.failureCards()[0].chatId;
  const resend = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|resend'));

  await f.bridge.onCardAction(cardActionEvent(cardMessageId, resend));
  await eventually(() => f.asked.length === 2, 'the resend did not reach the session');
  assert.deepEqual(f.asked, ['帮我整理周报', '帮我整理周报'], 'the same text is submitted again');
  await eventually(() => f.textSends().some((entry) => /已重新提交/u.test(entry.text)),
    'the resend receipt was not confirmed in text');

  // 同一次呈现只能被领取一次：再点一次不会出现第三份提交。
  const second = await f.bridge.onCardAction(cardActionEvent(cardMessageId, resend));
  assert.deepEqual(second, {});
  assert.equal(f.asked.length, 2, 'a second tap must not submit the message again');
  await eventually(() => f.textSends().some((entry) => /已处理|无需重复操作/u.test(entry.text)),
    'the duplicate tap was not refused');
  await f.bridge.waitForIdle();
});

test('停止 on the receipt reaches the /stop path', async () => {
  const f = failureFixture();
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1);
  const card = f.failureCards()[0].content;
  const stop = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|stop'));

  await f.bridge.onCardAction(cardActionEvent(f.failureCards()[0].chatId, stop));
  await eventually(() => f.stops.length === 1, 'the stop button did not reach the session');
  assert.equal(f.stops[0].control.key, 'p2p:ou_user');
  await eventually(() => f.textSends().some((entry) => /已请求停止当前任务/u.test(entry.text)));
  await f.bridge.waitForIdle();
});

test('任务过程 reports the pending background result of a timed-out turn', async () => {
  const f = failureFixture();
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1);
  const card = f.failureCards()[0].content;
  const progress = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|progress'));

  await f.bridge.onCardAction(cardActionEvent(f.failureCards()[0].chatId, progress));
  await eventually(() => f.textSends().some((entry) => /任务仍在后台运行：共 \d+ 条待推送结果/u.test(entry.text)),
    'the progress button did not report the pending result');
  await f.bridge.waitForIdle();
});

test('任务过程 says there is nothing pending for a failure with no background task', async () => {
  // MODEL_TIMEOUT 属于可操作类，但不会登记后台延迟交付任务：没有待推送结果。
  const f = failureFixture({ failureCode: 'harness-turn-failed', providerCode: 'TIMEOUT' });
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1);
  const card = f.failureCards()[0].content;
  const progress = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|progress'));

  await f.bridge.onCardAction(cardActionEvent(f.failureCards()[0].chatId, progress));
  await eventually(() => f.textSends().some((entry) => /没有后台待推送的结果/u.test(entry.text)),
    'the progress button did not answer');
  await f.bridge.waitForIdle();
});

test('查看状态 answers with the status the /status command prints', async () => {
  const f = failureFixture();
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.failureCards().length === 1);
  const card = f.failureCards()[0].content;
  const status = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|status'));

  await f.bridge.onCardAction(cardActionEvent(f.failureCards()[0].chatId, status));
  await eventually(() => f.textSends().some((entry) => /连接正常/u.test(entry.text)
    && /工作区：\/work\/dsh-im/u.test(entry.text)), 'the status button did not answer');
  await f.bridge.waitForIdle();
});

test('a failure that offers no next step keeps the plain text receipt', async () => {
  const f = failureFixture({ failureCode: 'channel-permission' });
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.textSends().length >= 1, 'no text receipt was sent');
  assert.equal(f.failureCards().length, 0, 'a permission failure must not offer 重发');
  await f.bridge.waitForIdle();
});

test('a refused card degrades to the original text receipt', async () => {
  const f = failureFixture({ failInteractive: true });
  await f.bridge.accept(event('m1', '帮我整理周报'));
  await eventually(() => f.textSends().length >= 1, 'no text fallback was sent');
  assert.match(f.textSends().at(-1).text, /等待模型回复超时/u);
  assert.match(f.textSends().at(-1).text, /错误码：MODEL_REPLY_TIMEOUT/u);
  await f.bridge.waitForIdle();
});
