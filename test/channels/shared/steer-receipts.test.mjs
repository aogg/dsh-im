// 插话回执状态：接受 → 排队中表情 → 消费转完成 → 停止/失败说明 → 超时清理。
//
// 这些用例直接盯住用户看到的三件事：
//   1. 提交被接受时立刻回一条「已收到插话」的文字，表情仍是排队态；
//   2. 只有运行中的回合真的读走这条输入（source.rpcId 匹配）才切成完成态；
//   3. 回合以停止/失败结束而插话未被消费时，只解释一次、表情继续排队。

import assert from 'node:assert/strict';
import test from 'node:test';

import { BusyMessageDispatcher } from '../../../src/channels/shared/busy-message-dispatcher.mjs';
import { setImHostLanguage, t } from '../../../src/channels/shared/i18n.mjs';
import {
  STEER_RECEIPT_TIMEOUT_MS,
  SteerReceiptTracker,
  steerTurnEndKind,
  steerTurnNoticeText,
} from '../../../src/channels/shared/steer-receipts.mjs';
import { createTextBridgeStatus, TextHarnessBridge } from '../../../src/channels/shared/text-harness-bridge.mjs';

const tick = () => new Promise((done) => setImmediate(done));
async function eventually(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.fail('condition was not met before timeout');
}

function quietLogger() {
  const warnings = [];
  return { warnings, warn: (...args) => warnings.push(args.join(' ')), error() {} };
}

// ── 结算表本体 ────────────────────────────────────────────────────────────

test('a matching user/message settles the steer exactly once', () => {
  const tracker = new SteerReceiptTracker({ label: 'unit' });
  const settled = [];
  assert.equal(tracker.register({
    sessionId: 'session-one', turn: 7, rpcId: 'rpc-1', messageId: 'm1',
    settle: () => settled.push('m1'),
  }), true);
  assert.equal(tracker.size, 1);
  const event = { type: 'user/message', seq: 9, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } };
  assert.equal(tracker.onSessionEvent('session-one', event), true);
  assert.deepEqual(settled, ['m1']);
  assert.equal(tracker.size, 0, 'a settled receipt leaves nothing pending');
  assert.equal(tracker.onSessionEvent('session-one', event), false, 'the same event never settles twice');
  assert.deepEqual(settled, ['m1']);
  tracker.close();
});

test('an unrelated rpcId or another session never settles a pending steer', () => {
  const tracker = new SteerReceiptTracker({ label: 'unit' });
  const settled = [];
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-1', settle: () => settled.push('settled') });
  const otherRpc = { type: 'user/message', seq: 1, data: { source: { rpcId: 'rpc-other' } } };
  assert.equal(tracker.onSessionEvent('session-one', otherRpc), false);
  const otherSession = { type: 'user/message', seq: 2, data: { source: { rpcId: 'rpc-1' } } };
  assert.equal(tracker.onSessionEvent('session-two', otherSession), false);
  assert.deepEqual(settled, []);
  assert.equal(tracker.size, 1);
  tracker.close();
});

test('a stopped turn explains once per session+turn and keeps the steer queued', () => {
  const tracker = new SteerReceiptTracker({ label: 'unit' });
  const notices = [];
  const settled = [];
  for (const [messageId, rpcId] of [['m1', 'rpc-1'], ['m2', 'rpc-2']]) {
    tracker.register({
      sessionId: 'session-one', turn: 7, rpcId, messageId,
      settle: () => settled.push(messageId),
      notify: async (text) => { notices.push(text); },
    });
  }
  const aborted = { type: 'turn/end', seq: 10, data: { turn: 7, reason: { kind: 'aborted' } } };
  assert.equal(tracker.onSessionEvent('session-one', aborted), true);
  return tick().then(() => {
    assert.deepEqual(notices, ['本轮任务已停止，插话已保留，将在新一轮继续执行。'],
      'two steers in the same turn share one explanation');
    assert.deepEqual(settled, [], 'the reactions stay queued: the inbox keeps the input');
    assert.equal(tracker.size, 2);
    // 同一 turn 的第二个 turn/end 事件（重放/重复推送）不再发第二条说明。
    tracker.onSessionEvent('session-one', { ...aborted, seq: 11 });
    // 新一轮真正消费其中一条时，它才切成完成态。
    assert.equal(tracker.onSessionEvent('session-one', {
      type: 'user/message', seq: 12, data: { turn: 8, source: { kind: 'user', rpcId: 'rpc-2' } },
    }), true);
    return tick().then(() => {
      assert.deepEqual(settled, ['m2']);
      assert.deepEqual(notices, ['本轮任务已停止，插话已保留，将在新一轮继续执行。']);
      assert.equal(tracker.size, 1);
      tracker.close();
    });
  });
});

test('a failed turn uses the failure copy and a completed turn says nothing', () => {
  const tracker = new SteerReceiptTracker({ label: 'unit' });
  const notices = [];
  tracker.register({
    sessionId: 'session-one', turn: 3, rpcId: 'rpc-1', messageId: 'm1',
    notify: async (text) => { notices.push(text); },
  });
  tracker.onSessionEvent('session-one', { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  return tick().then(() => {
    assert.deepEqual(notices, [], 'a normally finished turn never explains a still-queued steer');
    tracker.onSessionEvent('session-one', { type: 'turn/end', data: { turn: 3, reason: { kind: 'error' } } });
    return tick().then(() => {
      assert.deepEqual(notices, ['本轮任务失败，插话已保留，将在新一轮继续执行。']);
      tracker.close();
    });
  });
});

test('a steer nobody consumed clears its reaction after the timeout and logs', () => {
  const logger = quietLogger();
  const tracker = new SteerReceiptTracker({ label: 'unit', logger, timeoutMs: 25 });
  const expired = [];
  const settled = [];
  tracker.register({
    sessionId: 'session-one', rpcId: 'rpc-1', messageId: 'm1',
    settle: () => settled.push('settled'),
    expire: () => expired.push('cleared'),
  });
  return new Promise((done) => setTimeout(done, 80)).then(() => {
    assert.deepEqual(expired, ['cleared']);
    assert.deepEqual(settled, [], 'an expired receipt is not reported as done');
    assert.equal(tracker.size, 0);
    assert.equal(logger.warnings.some((line) => line.includes('steer-receipt-expired')), true);
    tracker.close();
  });
});

test('a reconnect replays matching history instead of leaving the reaction stuck', async () => {
  const tracker = new SteerReceiptTracker({
    label: 'unit',
    readHistory: async (sessionId) => [
      { event: { type: 'user/message', seq: 1, data: { source: { rpcId: 'rpc-other' } } } },
      { event: { type: 'user/message', seq: 2, data: { source: { rpcId: 'rpc-1' } } } },
    ],
  });
  const settled = [];
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-1', settle: () => settled.push('settled') });
  assert.equal(await tracker.resume(), 1);
  assert.deepEqual(settled, ['settled']);
  assert.equal(tracker.size, 0);
  tracker.close();
});

test('an event that arrived before registration is settled by the post-registration rescan', async () => {
  // 竞态：消费事件的 user/message 在 register() 之前就已写入历史并被 mux 丢掉。
  const reads = [];
  const tracker = new SteerReceiptTracker({
    label: 'unit',
    readHistory: async (sessionId) => {
      reads.push(sessionId);
      return [
        { event: { type: 'user/message', seq: 4, data: { turn: 7, source: { rpcId: 'rpc-early' } } } },
      ];
    },
  });
  const settled = [];
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-early', settle: () => settled.push('settled') });
  // 登记后立即补扫（生产代码就是这么接的）。
  assert.equal(await tracker.requestRescan('session-one'), 1);
  assert.deepEqual(settled, ['settled'], 'the missed consumption is settled from history');
  assert.equal(tracker.size, 0);
  // 同一个事件随后才从 mux 到达：已经销账，不会重复结算。
  assert.equal(tracker.onSessionEvent('session-one', {
    type: 'user/message', data: { source: { rpcId: 'rpc-early' } },
  }), false);
  assert.deepEqual(settled, ['settled']);
  // 已经没有任何待结算项：不会再读历史。
  const before = reads.length;
  await tracker.requestRescan('session-one');
  assert.equal(reads.length, before);
  tracker.close();
});

test('consecutive steers in one Session merge into at most two history reads', async () => {
  let release;
  const gate = new Promise((done) => { release = done; });
  const reads = [];
  const tracker = new SteerReceiptTracker({
    label: 'unit',
    readHistory: async () => {
      reads.push(reads.length + 1);
      const call = reads.length;
      await gate;
      // 第一次读取的快照里只有第一条（后两条是读取在途时才登记的），所以必须
      // 补跑一遍才能把它们结算掉。
      const events = [
        { event: { type: 'user/message', data: { source: { rpcId: 'rpc-1' } } } },
        { event: { type: 'user/message', data: { source: { rpcId: 'rpc-2' } } } },
        { event: { type: 'user/message', data: { source: { rpcId: 'rpc-3' } } } },
      ];
      return call === 1 ? events.slice(0, 1) : events;
    },
  });
  const settled = [];
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-1', settle: () => settled.push(1) });
  const first = tracker.requestRescan('session-one');
  // 首次读取在途时连续登记两条：只排一次「读完补一遍」，不会各起一次读取。
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-2', settle: () => settled.push(2) });
  const second = tracker.requestRescan('session-one');
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-3', settle: () => settled.push(3) });
  const third = tracker.requestRescan('session-one');
  release();
  await Promise.all([first, second, third]);
  assert.equal(reads.length, 2, 'one read in flight plus one merged follow-up pass');
  assert.deepEqual(settled.sort(), [1, 2, 3]);
  assert.equal(tracker.size, 0);
  tracker.close();
});

test('a failed history read only warns and leaves the receipt pending', async () => {
  const logger = quietLogger();
  const tracker = new SteerReceiptTracker({
    label: 'unit',
    logger,
    readHistory: async () => { throw new Error('history unavailable'); },
  });
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-1', messageId: 'm1' });
  assert.equal(await tracker.requestRescan('session-one'), 0);
  assert.equal(tracker.size, 1, 'the receipt keeps waiting for a mux event');
  assert.equal(logger.warnings.some((line) => line.includes('could not read the Session history')), true);
  tracker.close();
});

test('registration refuses what it cannot settle and close drops everything', () => {
  const tracker = new SteerReceiptTracker({ label: 'unit' });
  assert.equal(tracker.register({ sessionId: 'session-one', rpcId: '' }), false);
  assert.equal(tracker.register({ sessionId: '', rpcId: 'rpc-1' }), false);
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-1' });
  // 同一条消息重复登记：后来的覆盖前面的，不会挂两个待结算项。
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-2', messageId: 'm1' });
  tracker.register({ sessionId: 'session-one', rpcId: 'rpc-3', messageId: 'm1' });
  assert.equal(tracker.size, 2, 'the message-keyed entry replaced its predecessor, the other stays');
  tracker.close();
  assert.equal(tracker.size, 0);
  assert.equal(tracker.register({ sessionId: 'session-one', rpcId: 'rpc-9' }), false);
});

test('turn end reasons separate stop, failure, and a normal finish', () => {
  assert.equal(steerTurnEndKind({ kind: 'aborted' }), 'stopped');
  assert.equal(steerTurnEndKind('cancelled'), 'stopped');
  assert.equal(steerTurnEndKind({ kind: 'error' }), 'failed');
  assert.equal(steerTurnEndKind({ kind: 'completed' }), null);
  assert.equal(steerTurnEndKind('max-tokens'), null);
  assert.equal(steerTurnEndKind(undefined), null);
  assert.equal(STEER_RECEIPT_TIMEOUT_MS, 30 * 60 * 1000);
});

// ── busy 分流：接收文案与提交身份 ─────────────────────────────────────────

function dispatcherFixture({ accepted = true, reportRpcId = true } = {}) {
  const dispatcher = new BusyMessageDispatcher();
  const calls = { steers: [], replies: [], queued: [], steered: [] };
  const seen = new Set();
  const state = {
    sessionFor: () => 'session-one',
    hasSeen: (id) => seen.has(id),
    markSeen: async (id) => { seen.add(id); },
  };
  const harness = {
    currentBusyMessageMode: () => 'steer',
    workspaceSession: () => ({
      sessionId: 'session-one',
      steerActiveTurn: async (text, control, options) => {
        calls.steers.push({ text, control });
        if (reportRpcId) {
          options?.onAccepted?.({
            accepted: true, sessionId: 'session-one', turn: 4, rpcId: 'rpc-steer-1',
          });
        }
        return accepted;
      },
    }),
  };
  const task = dispatcher.dispatch({
    key: 'direct:chat',
    messageId: 'm1',
    text: '补充一点',
    eligible: true,
    harness,
    state,
    status: {},
    acceptedMessageIds: new Map(),
    pendingInteraction: () => false,
    isQueued: () => true,
    enqueue: (options) => { calls.queued.push(options); return Promise.resolve('queued'); },
    send: async (text) => { calls.replies.push(text); },
    logger: { warn() {}, error() {} },
    onSteered: (info) => { calls.steered.push(info); },
  });
  return { calls, task, dispatcher };
}

test('an accepted steer answers with the receipt copy and reports its rpcId', async () => {
  const f = dispatcherFixture();
  const result = await f.task;
  assert.deepEqual(result, { steered: true }, 'the accepted steer is not an ordinary queue completion');
  assert.deepEqual(f.calls.replies, ['已收到插话，已加入当前任务，将在下一步执行。']);
  assert.deepEqual(f.calls.steered, [{
    key: 'direct:chat',
    messageId: 'm1',
    text: '补充一点',
    sessionId: 'session-one',
    turn: 4,
    rpcId: 'rpc-steer-1',
  }]);
  assert.deepEqual(f.calls.queued, [], 'an accepted steer never enters the queue');
  await f.dispatcher.whenIdle();
});

test('a declined steer keeps the existing queue fallback untouched', async () => {
  const f = dispatcherFixture({ accepted: false });
  const result = await f.task;
  assert.equal(f.calls.replies.some((text) => text.includes('已排队')), true);
  assert.equal(f.calls.replies.some((text) => text.includes('已收到插话')), false);
  assert.deepEqual(f.calls.steered, [], 'nothing is tracked when no submission was accepted');
  assert.equal(f.calls.queued.length, 1);
  assert.notDeepEqual(result, { steered: true });
  await f.dispatcher.whenIdle();
});

test('a Harness that does not report its rpcId still answers the receipt once', async () => {
  const f = dispatcherFixture({ reportRpcId: false });
  await f.task;
  assert.deepEqual(f.calls.replies, ['已收到插话，已加入当前任务，将在下一步执行。']);
  assert.deepEqual(f.calls.steered, [{
    key: 'direct:chat',
    messageId: 'm1',
    text: '补充一点',
    sessionId: 'session-one',
    turn: null,
    rpcId: null,
  }]);
  await f.dispatcher.whenIdle();
});

// ── 共享桥端到端：飞书同源的 TextHarnessBridge 渠道 ────────────────────────

const TEST_DESCRIPTOR = Object.freeze({
  key: 'test',
  label: 'Test',
  connectionLabel: '',
  reactions: Object.freeze({ processing: '👀', success: '✅', error: '❌' }),
});

function bridgeFixture({ mode = 'steer', watch = true } = {}) {
  const sent = [];
  const added = [];
  const removed = [];
  const watchers = [];
  const steers = [];
  let nextRpc = 0;
  let history = [];
  const bot = {
    sendText: async (target, text) => { sent.push({ target, text }); return { id: 'reply' }; },
    addReaction: async (target, emoji) => {
      added.push(emoji);
      return { target, emoji };
    },
    removeReaction: async (target, reaction) => { removed.push(reaction); },
  };
  const harness = {
    currentBusyMessageMode: () => mode,
    rpc: async (method) => (method === 'session.history' ? { events: history } : {}),
    workspaceSession: (id) => ({
      sessionId: id,
      sessionExists: async () => true,
      steerActiveTurn: async (text, control, options) => {
        const rpcId = `rpc-${++nextRpc}`;
        steers.push({ text, control, rpcId });
        options?.onAccepted?.({ accepted: true, sessionId: id, turn: 7, rpcId });
        return true;
      },
    }),
  };
  if (watch) {
    harness.watchHarnessEvents = ({ signal, onSessionEvent, onReconnect } = {}) => {
      watchers.push({ onSessionEvent, onReconnect, signal });
      return Promise.resolve();
    };
  }
  const state = {
    sessionFor: () => 'session-one',
    hasSeen: () => false,
    markSeen: async () => {},
  };
  const bridge = new TextHarnessBridge({
    descriptor: TEST_DESCRIPTOR,
    bot,
    harness,
    state,
    status: createTextBridgeStatus(),
    logger: { warn() {}, error() {} },
  });
  return {
    bridge,
    sent,
    added,
    removed,
    watchers,
    steers,
    setHistory: (events) => { history = events; },
  };
}

const message = (id, content) => ({
  messageId: id,
  senderId: 'actor',
  senderIsBot: false,
  kind: 'direct',
  conversationId: 'chat',
  content,
  addressed: true,
  plainText: true,
  replyTarget: { id: `reply-${id}` },
  reactionTarget: { id: `reaction-${id}` },
});

test('an automatic steer keeps 👀 on submit and turns ✅ only when the turn consumes it', async () => {
  const f = bridgeFixture();
  await f.bridge.accept(message('m1', '补充一点'));
  assert.deepEqual(f.sent.map(({ text }) => text), ['已收到插话，已加入当前任务，将在下一步执行。']);
  assert.deepEqual(f.added, ['👀'], 'the submission is acknowledged with the queued reaction');
  assert.deepEqual(f.removed, [], 'the reaction must not flip to done on submit');
  assert.equal(f.watchers.length, 1, 'a pending steer holds exactly one mux subscription');

  f.watchers[0].onSessionEvent({
    sessionId: 'session-one',
    event: { type: 'user/message', seq: 3, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.added.includes('✅'));
  assert.deepEqual(f.removed, [{ target: { id: 'reaction-m1' }, emoji: '👀' }]);
  assert.equal(f.watchers[0].signal.aborted, true, 'nothing pending releases the subscription');
  await f.bridge.waitForIdle();
});

test('a stopped turn explains once, keeps 👀, and settles on the next consumption', async () => {
  const f = bridgeFixture();
  await f.bridge.accept(message('m1', '补充一点'));
  await f.bridge.accept(message('m2', '再补充一点'));
  assert.equal(f.watchers[0].signal.aborted, false);

  f.watchers[0].onSessionEvent({
    sessionId: 'session-one',
    event: { type: 'turn/end', seq: 4, data: { turn: 7, reason: { kind: 'aborted' } } },
  });
  await eventually(() => f.sent.some(({ text }) => text.includes('本轮任务已停止')));
  assert.equal(f.sent.filter(({ text }) => text.includes('本轮任务已停止')).length, 1,
    'two steers in one stopped turn share one explanation');
  assert.deepEqual(f.removed, [], 'a stopped turn never flips the queued reactions');

  // 下一轮真正执行它：rpcId 匹配即切完成态。
  f.watchers[0].onSessionEvent({
    sessionId: 'session-one',
    event: { type: 'user/message', seq: 8, data: { turn: 8, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.removed.length === 1);
  assert.equal(f.added.filter((emoji) => emoji === '✅').length, 1);
  await f.bridge.waitForIdle();
});

test('an explicit /steer answers once and settles on consumption, not on submit', async () => {
  const f = bridgeFixture();
  await f.bridge.accept(message('s1', '/steer 加一句'));
  assert.deepEqual(f.sent.map(({ text }) => text), ['已提交补充指令，Agent 会在下一步读取。']);
  assert.deepEqual(f.added, ['👀']);
  assert.deepEqual(f.removed, []);
  assert.equal(f.steers.length, 1);

  f.watchers[0].onSessionEvent({
    sessionId: 'session-one',
    event: { type: 'user/message', seq: 9, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.added.includes('✅'));
  assert.equal(f.sent.length, 1, 'settling never sends a second text');
  await f.bridge.waitForIdle();
});

test('a consumption event that raced ahead of registration still settles ✅ right away', async () => {
  const f = bridgeFixture();
  // 事件已经写进历史（mux 那一份在登记前就被丢掉了），登记时历史里已经消费过。
  f.setHistory([{ event: { type: 'user/message', seq: 2, data: { turn: 7, source: { rpcId: 'rpc-1' } } } }]);
  // watcher 存在，但这一个事件不会再从 mux 到达（它早于登记就被丢掉了）。
  await f.bridge.accept(message('m1', '补充一点'));
  await eventually(() => f.added.includes('✅'));
  assert.deepEqual(f.removed, [{ target: { id: 'reaction-m1' }, emoji: '👀' }],
    'the 👀 is replaced by the done state from the post-registration rescan');
  // 迟到的同一事件不会重复结算。
  f.watchers[0].onSessionEvent({
    sessionId: 'session-one',
    event: { type: 'user/message', seq: 2, data: { turn: 7, source: { rpcId: 'rpc-1' } } },
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(f.added.filter((emoji) => emoji === '✅').length, 1);
  assert.equal(f.removed.length, 1);
  assert.equal(f.sent.filter(({ text }) => text.includes('本轮任务已停止')).length, 0,
    'a consumed steer never explains a stopped turn');
  await f.bridge.waitForIdle();
});

test('a reconnect replays history for a pending steer', async () => {
  const f = bridgeFixture();
  await f.bridge.accept(message('m1', '补充一点'));
  f.setHistory([{ event: { type: 'user/message', seq: 2, data: { source: { rpcId: 'rpc-1' } } } }]);
  await f.watchers[0].onReconnect();
  await eventually(() => f.added.includes('✅'));
  assert.deepEqual(f.removed, [{ target: { id: 'reaction-m1' }, emoji: '👀' }]);
  await f.bridge.waitForIdle();
});

test('a channel without an event stream settles the receipt immediately', async () => {
  const f = bridgeFixture({ watch: false });
  await f.bridge.accept(message('m1', '补充一点'));
  assert.deepEqual(f.sent.map(({ text }) => text), ['已收到插话，已加入当前任务，将在下一步执行。']);
  await eventually(() => f.added.includes('✅'));
  assert.deepEqual(f.removed, [{ target: { id: 'reaction-m1' }, emoji: '👀' }],
    'without a way to observe consumption the reaction settles right away');
  await f.bridge.waitForIdle();
});

// ── i18n ────────────────────────────────────────────────────────────────

test('the new steer receipts are translated for English and Russian', (context) => {
  context.after(() => setImHostLanguage('zh'));
  const keys = [
    '已收到插话，已加入当前任务，将在下一步执行。',
    '本轮任务已停止，插话已保留，将在新一轮继续执行。',
    '本轮任务失败，插话已保留，将在新一轮继续执行。',
  ];
  setImHostLanguage('zh');
  for (const key of keys) assert.equal(t(key), key);
  setImHostLanguage('en');
  assert.equal(t(keys[0]), 'Instruction received; it has joined the current task and will run at the next step.');
  assert.equal(t(keys[1]), 'This task was stopped. Your instruction is kept and will run in the next turn.');
  assert.equal(t(keys[2]), 'This task failed. Your instruction is kept and will run in the next turn.');
  assert.equal(steerTurnNoticeText('stopped'), t(keys[1]));
  setImHostLanguage('ru');
  assert.match(t(keys[0]), /Указание получено/u);
  assert.match(t(keys[1]), /Указание сохранено/u);
  assert.match(t(keys[2]), /Указание сохранено/u);
});
