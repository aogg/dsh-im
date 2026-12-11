// Feishu: one queue receipt card with the receipt fields and the two qm1
// buttons, the two press paths (steer / stop-and-run), the status edits and the
// declared degradations (card send or card edit failure → text).
//
// Every assertion checks user-visible text or a real state transition: the
// card body, the button labels and callback payloads, and how many times the
// steer/stop harness methods were reached.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function eventually(predicate, message = 'condition was not met') {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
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
  return {
    sessions,
    seen,
    state: {
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => seen.add(id),
      sessionFor: (key) => sessions.get(key) ?? null,
      setSession: async (key, sessionId) => sessions.set(key, sessionId),
      clearSession: async (key) => sessions.delete(key),
    },
  };
}

/**
 * An outgoing Feishu client that records cards and text separately, so a
 * fallback can be told apart from the card it replaces. `failInteractive`
 * simulates the platform refusing an interactive message for both the threaded
 * reply and the plain create.
 */
function clientFixture({
  creates, replies, patches, failInteractive = false, failPatch = false,
} = {}) {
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
          throw new Error('threaded card reply refused');
        }
        record(replies, { data: { ...request.data, receive_id: request.path?.message_id } });
        return { code: 0, data: { message_id: nextId() } };
      },
      patch: async (request) => {
        if (failPatch) throw new Error('card patch refused');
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

function feishuFixture({
  sessions = [['p2p:ou_user', 'session-running']],
  failInteractive = false,
  failPatch = false,
  steerResult = true,
  stopResult = true,
  trackSteer = false,
} = {}) {
  const creates = [];
  const replies = [];
  const patches = [];
  const steers = [];
  const stops = [];
  const asked = [];
  const addedReactions = [];
  const removedReactions = [];
  const watchers = [];
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const fixture = stateFixture(sessions);
  const session = {
    sessionExists: async () => true,
    ask: async (text) => {
      asked.push(text);
      if (text === 'long task') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return `完成：${text}`;
    },
    steerActiveTurn: async (text, control, options) => {
      steers.push({ text, control });
      if (steerResult && typeof options?.onAccepted === 'function') {
        options.onAccepted({
          accepted: true, sessionId: 'session-running', turn: 7,
          rpcId: `rpc-queue-${steers.length}`,
        });
      }
      return steerResult;
    },
    stopActiveTurn: async (control) => {
      stops.push({ control });
      return stopResult;
    },
  };
  const harness = {
    sessionExists: async () => true,
    currentWorkspace: () => '/work/dsh-im',
    workspaceSession: () => session,
  };
  if (trackSteer) {
    harness.watchHarnessEvents = ({ signal, onSessionEvent, onReconnect } = {}) => {
      watchers.push({ onSessionEvent, onReconnect, signal });
      return Promise.resolve();
    };
    harness.rpc = async () => ({ events: [] });
  }
  const bridge = new FeishuHarnessBridge({
    client: clientFixture({ creates, replies, patches, failInteractive, failPatch }),
    channel: trackSteer
      ? {
        addReaction: async (messageId, emoji) => {
          addedReactions.push({ messageId, emoji });
          return { messageId, emoji };
        },
        removeReaction: async (target) => { removedReactions.push(target); },
      }
      : {},
    harness,
    state: fixture.state,
    status: bridgeStatus(),
    allowedSenderOpenIds: new Set(['ou_user']),
    botName: '飞书机器人',
    logger: { info() {}, warn() {}, error() {} },
  });
  return {
    bridge, fixture, harness, patches, steers, stops, asked, firstStarted, releaseFirst,
    creates,
    replies,
    addedReactions,
    removedReactions,
    watchers,
    queuedCards() {
      return creates.concat(replies)
        .filter((entry) => entry.msgType === 'interactive' && /消息已排队|排队消息/u.test(textFromCard(entry.content)));
    },
    textSends() {
      return creates.concat(replies).filter((entry) => entry.msgType === 'text');
    },
  };
}

test('a queued Feishu message gets one card with every field and the two buttons', async (t) => {
  const f = feishuFixture();
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));

  await eventually(() => f.queuedCards().length === 1, 'no queue receipt card was sent');
  assert.equal(f.queuedCards()[0].chatId, 'm2',
    'the receipt replies to the queued message, so it lands in the same topic');
  const card = f.queuedCards()[0].content;
  const body = textFromCard(card);
  assert.match(body, /^消息已排队$/mu);
  assert.match(body, /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(body, /当前任务：session-runn…（已运行 \d+ 秒）/u);
  assert.match(body, /消息预览：把首页也改成深色/u);
  assert.match(body, /机器人：飞书机器人/u);
  assert.match(body, /工作区：\/work\/dsh-im/u);
  assert.match(body, /排队时间：\d{2}:\d{2}:\d{2}/u);
  assert.doesNotMatch(body, /发送 \/steer 内容/u, 'the card carries buttons instead of the command hint');

  const buttons = buttonsFromCard(card);
  assert.deepEqual(buttons.map((button) => button.text.content), ['插话发送', '停止当前并立即运行']);
  const actions = buttons.map(callbackAction);
  assert.match(actions[0], /^qm1\|[A-Za-z0-9_-]{1,32}\|steer$/u);
  assert.match(actions[1], /^qm1\|[A-Za-z0-9_-]{1,32}\|run$/u);
  assert.equal(actions[0].split('|')[1], actions[1].split('|')[1], 'both buttons share one card identity');

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
});

test('a qm1 steer press injects the queued text once and retires the card', async (t) => {
  const f = feishuFixture();
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  const cardMessageId = f.replies.find((entry) => entry.msgType === 'interactive')?.chatId;
  const card = f.queuedCards()[0].content;
  const steerAction = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|steer'));
  const response = await f.bridge.onCardAction(cardActionEvent(cardMessageId, steerAction));
  assert.deepEqual(response, {});

  assert.equal(f.steers.length, 1, 'the queued text is injected exactly once');
  assert.equal(f.steers[0].text, '把首页也改成深色');
  assert.equal(f.steers[0].control.key, 'p2p:ou_user', 'the press acts on the queued conversation');
  await eventually(() => f.patches.length >= 1, 'the card was not edited after steering');
  const patched = JSON.parse(f.patches[0].data.content);
  assert.match(textFromCard(patched), /已插话发送/u);
  assert.match(textFromCard(patched), /这条排队消息已作为补充指令注入当前运行回合。/u);
  assert.deepEqual(buttonsFromCard(patched), [], 'the keyboard is retired');

  // A second press of the same card is answered, never re-submitted.
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, steerAction));
  assert.equal(f.steers.length, 1);
  assert.ok(f.textSends().some((entry) => /该操作已处理，无需重复操作。/u.test(entry.text)),
    'the repeated press gets the shared already-handled notice');

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
});

test('a qm1 run press stops the turn and keeps the promised "started" receipt', async (t) => {
  const f = feishuFixture();
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  const cardMessageId = f.replies.find((entry) => entry.msgType === 'interactive')?.chatId;
  const card = f.queuedCards()[0].content;
  const runAction = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|run'));
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, runAction));

  assert.equal(f.stops.length, 1, 'the stop button stops the running turn');
  assert.equal(f.stops[0].control.key, 'p2p:ou_user');
  await eventually(() => f.patches.length >= 1);
  const patched = JSON.parse(f.patches[0].data.content);
  assert.equal(textFromCard(patched), '已停止当前任务，本条已开始执行');
  assert.deepEqual(buttonsFromCard(patched), []);

  // The later running transition must not overwrite this receipt.
  f.releaseFirst.resolve();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.patches.length, 1, 'runRequested keeps the promised state on the card');
});

test('a run press behind another queued message is refused and stays clickable', async (t) => {
  const f = feishuFixture();
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', 'second task'));
  const third = f.bridge.accept(event('m3', 'third task'));
  await eventually(() => f.queuedCards().length === 2, 'both queued messages need receipts');

  const secondCard = f.queuedCards()[1].content;
  assert.match(textFromCard(secondCard), /本话题排队：第 2 条 \/ 共 2 条/u);
  const cardMessageId = f.replies.filter((entry) => entry.msgType === 'interactive')[1].chatId;
  const runAction = buttonsFromCard(secondCard).map(callbackAction).find((action) => action.endsWith('|run'));
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, runAction));

  assert.equal(f.stops.length, 0, 'a non-head message never stops the running turn');
  assert.ok(f.textSends().some((entry) => /本条前面还有 1 条排队消息，暂时无法直接运行；请先处理前序消息。/u.test(entry.text)),
    'the degradation is explained to the user');

  f.releaseFirst.resolve();
  await Promise.all([first, second, third]);
});

test('starting the queued turn edits the receipt card to "started"', async (t) => {
  const f = feishuFixture();
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
  await eventually(() => f.patches.length >= 1, 'the card was not edited when the message started');
  const patched = JSON.parse(f.patches[0].data.content);
  assert.match(textFromCard(patched), /排队消息已开始执行/u);
  assert.match(textFromCard(patched), /这条排队消息已开始执行，本轮回复会出现在当前对话中。/u);
  assert.deepEqual(buttonsFromCard(patched), []);
});

test('a card edit failure degrades to a text status message', async (t) => {
  const f = feishuFixture({ failPatch: true });
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  const cardMessageId = f.replies.find((entry) => entry.msgType === 'interactive')?.chatId;
  const card = f.queuedCards()[0].content;
  const steerAction = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|steer'));
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, steerAction));

  assert.equal(f.steers.length, 1);
  await eventually(() => f.textSends().some((entry) => /已插话发送/u.test(entry.text)),
    'a refused card edit must still tell the user the state changed');
  assert.equal(f.patches.length, 0);

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
});

test('a card that cannot be sent falls back to the text receipt', async (t) => {
  const f = feishuFixture({ failInteractive: true });
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));

  await eventually(() => f.textSends().length >= 1,
    'no text receipt was delivered when the card could not be sent');
  const receipt = f.textSends().find((entry) => /消息已排队/u.test(entry.text));
  assert.ok(receipt, 'the fallback keeps the receipt title');
  assert.match(receipt.text, /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(receipt.text, /消息预览：把首页也改成深色/u);
  assert.match(receipt.text, /机器人：飞书机器人/u);
  assert.ok(receipt.text.endsWith('发送 /steer 内容 可插话；发送 /stop 可停止当前任务。'),
    'the text fallback adds the command hint');

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
});

test('a qm1 steer press hands the queued message OnIt to the receipt instead of the queue lane', async (t) => {
  const f = feishuFixture({ trackSteer: true });
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  const queuedAdded = () => f.addedReactions.filter(({ messageId }) => messageId === 'm2');
  assert.deepEqual(queuedAdded().map(({ emoji }) => emoji), ['OnIt'],
    'a queued message keeps the arrival mark (queue mode is not deferred)');

  const cardMessageId = f.replies.find((entry) => entry.msgType === 'interactive')?.chatId;
  const card = f.queuedCards()[0].content;
  const steerAction = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|steer'));
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, steerAction));
  assert.equal(f.steers.length, 1);
  assert.equal(queuedAdded().length, 1, 'accepting the steer adds no second reaction');

  // The queue lane reaches the (now steered) message when the first turn ends:
  // it must skip without touching the receipt-owned reaction.
  f.releaseFirst.resolve();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.removedReactions.filter((target) => target === 'm2').length, 0,
    'the skipped queue lane never settles the mark');
  assert.equal(queuedAdded().length, 1);

  // Consumption is the one settler: OnIt → DONE.
  f.watchers[0].onSessionEvent({
    sessionId: 'session-running',
    event: { type: 'user/message', seq: 3, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-queue-1' } } },
  });
  await eventually(() => f.addedReactions.some(({ messageId, emoji }) => messageId === 'm2' && emoji === 'DONE'));
  assert.deepEqual(f.removedReactions.filter((target) => target === 'm2'), ['m2']);
});

test('a qm1 steer press that consumes first leaves the late queue lane a no-op', async (t) => {
  const f = feishuFixture({ trackSteer: true });
  t.after(async () => { f.releaseFirst.resolve(); await f.bridge.waitForIdle(); });
  const first = f.bridge.accept(event('m1', 'long task'));
  await f.firstStarted.promise;
  const second = f.bridge.accept(event('m2', '把首页也改成深色'));
  await eventually(() => f.queuedCards().length === 1);

  const cardMessageId = f.replies.find((entry) => entry.msgType === 'interactive')?.chatId;
  const card = f.queuedCards()[0].content;
  const steerAction = buttonsFromCard(card).map(callbackAction).find((action) => action.endsWith('|steer'));
  await f.bridge.onCardAction(cardActionEvent(cardMessageId, steerAction));

  f.watchers[0].onSessionEvent({
    sessionId: 'session-running',
    event: { type: 'user/message', seq: 3, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-queue-1' } } },
  });
  await eventually(() => f.addedReactions.some(({ messageId, emoji }) => messageId === 'm2' && emoji === 'DONE'));

  f.releaseFirst.resolve();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.addedReactions.filter(({ messageId, emoji }) => messageId === 'm2' && emoji === 'DONE').length, 1,
    'one mark, one settler: the queue lane adds nothing after the receipt settled');
  assert.equal(f.removedReactions.filter((target) => target === 'm2').length, 1);
});
