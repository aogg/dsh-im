// BusyMessageDispatcher's queue receipt: exactly one notice per message that
// really had to wait, a card when the channel can present one, and the same
// fields as text when it cannot. An immediately dispatched message must leave
// no receipt and no registry state behind.
//
// The assertions read the fields handed to the channel (position, total,
// preview, bot, workspace, task) and the fallback text a user actually sees.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BusyMessageDispatcher } from '../src/channels/shared/busy-message-dispatcher.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const tick = () => new Promise((done) => setImmediate(done));

function fixture({
  queued = true,
  present = () => true,
  queueContext = null,
  sessionId = null,
  sendFailure = false,
} = {}) {
  const dispatcher = new BusyMessageDispatcher();
  const receipts = [];
  const texts = [];
  const entries = [];
  const turns = [];
  const warnings = [];
  let queueState = queued;
  const options = {
    key: 'p2p:chat',
    eligible: false,
    text: 'next task',
    status: {},
    state: {
      hasSeen: () => false,
      markSeen: async () => {},
      sessionFor: () => sessionId,
    },
    harness: { currentBusyMessageMode: () => 'queue' },
    acceptedMessageIds: new Map(),
    pendingInteraction: () => false,
    isQueued: () => queueState,
    enqueue: ({ queueEntry }) => {
      if (queueEntry) entries.push(queueEntry);
      const turn = deferred();
      turns.push(turn);
      return turn.promise;
    },
    send: async (text) => {
      if (sendFailure) throw new Error('text send failed');
      texts.push(text);
    },
    logger: {
      warn: (...args) => warnings.push(args.join(' ')),
      error: () => {},
    },
    presentQueueNotice: typeof present === 'function' ? present : null,
    queueContext,
  };
  const dispatch = (id, extra = {}) => dispatcher.dispatch({ ...options, messageId: id, ...extra });
  const setQueued = (value) => { queueState = value; };
  return { dispatcher, receipts, texts, entries, turns, warnings, dispatch, setQueued };
}

test('an immediately dispatched message gets no receipt at all', async () => {
  const f = fixture({
    queued: false,
    present: () => true,
  });
  const task = f.dispatch('m1');
  await tick();
  f.turns[0].resolve();
  await task;
  assert.equal(f.receipts.length, 0, 'no waiting, no card');
  assert.equal(f.texts.length, 0, 'no waiting, no text receipt');
  assert.equal(f.entries.length, 0, 'an immediate message is not registered as queued');
});

test('a queued message presents a card with the receipt fields, not a text fallback', async () => {
  const f = fixture({
    present: ({ entry, fields }) => {
      f.receipts.push({ entry, fields });
      return true;
    },
    queueContext: () => ({ botName: '钉钉机器人', workspace: '/work/dsh-im', taskLabel: null }),
  });
  const task = f.dispatch('m1');
  await tick();
  // The receipt is sent while the message still waits, before its turn starts.
  assert.equal(f.receipts.length, 1);
  const [{ entry, fields }] = f.receipts;
  assert.equal(entry.status, 'queued');
  assert.equal(fields.position, 1);
  assert.equal(fields.total, 1);
  assert.equal(fields.preview, 'next task');
  assert.equal(fields.botName, '钉钉机器人');
  assert.equal(fields.workspace, '/work/dsh-im');
  assert.equal(fields.queuedAt, entry.enqueuedAt);
  assert.equal(fields.task, null, 'no session and no task label means the task line is omitted');
  assert.equal(f.texts.length, 0, 'a presented card is not doubled as text');
  f.turns[0].resolve();
  await task;
});

test('position and total are the snapshot taken when each message was registered', async () => {
  const f = fixture({
    present: ({ fields }) => { f.receipts.push(fields); return true; },
  });
  const first = f.dispatch('m1', { text: 'first' });
  const second = f.dispatch('m2', { text: 'second' });
  await tick();
  assert.equal(f.receipts.length, 2);
  // The first receipt is rendered before the second message registered (the
  // dispatcher serializes routing), and it is never rewritten afterwards:
  // position/total are the snapshot at receipt time, not a live view.
  assert.deepEqual(f.receipts.map(({ position, total }) => [position, total]), [[1, 1], [2, 2]],
    'each receipt records its own place in this conversation');
  assert.equal(f.receipts[0].preview, 'first');
  assert.equal(f.receipts[1].preview, 'second');
  f.turns.forEach((turn) => turn.resolve());
  await Promise.all([first, second]);
});

test('a refused card falls back to the full text receipt with the command hint', async () => {
  const f = fixture({ present: () => false });
  const task = f.dispatch('m1');
  await tick();
  assert.equal(f.receipts.length, 0);
  assert.equal(f.texts.length, 1);
  assert.match(f.texts[0], /消息已排队/u);
  assert.match(f.texts[0], /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(f.texts[0], /消息预览：next task/u);
  assert.ok(f.texts[0].endsWith('发送 /steer 内容 可插话；发送 /stop 可停止当前任务。'),
    'the text fallback explains how to steer and stop');
  f.turns[0].resolve();
  await task;
});

test('a card presentation that throws degrades to text and is logged', async () => {
  const f = fixture({ present: () => { throw new Error('card endpoint is down'); } });
  const task = f.dispatch('m1');
  await tick();
  assert.equal(f.texts.length, 1);
  assert.match(f.texts[0], /消息已排队/u);
  assert.ok(f.warnings.some((warning) => /card endpoint is down/u.test(warning)));
  f.turns[0].resolve();
  await task;
});

test('a chat channel without a card presenter always receives the text receipt', async () => {
  const f = fixture({ present: null });
  const task = f.dispatch('m1');
  await tick();
  assert.equal(f.texts.length, 1);
  assert.match(f.texts[0], /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(f.texts[0], /发送 \/steer 内容 可插话/u);
  f.turns[0].resolve();
  await task;
});

test('the receipt carries the running task and its start time from the queue context', async () => {
  const f = fixture({
    present: ({ fields }) => { f.receipts.push(fields); return true; },
    queueContext: () => ({
      botName: '飞书机器人', workspace: '/work/topic', taskLabel: '修复登录', runningSince: 5_000,
    }),
  });
  const task = f.dispatch('m1');
  await tick();
  assert.deepEqual(f.receipts[0].task, { label: '修复登录', since: 5_000 },
    'the channel-provided task label and start time win');
  f.turns[0].resolve();
  await task;
});

test('without a context start time the registry hands over the time the running turn began', async () => {
  const f = fixture({
    present: ({ fields }) => { f.receipts.push(fields); return true; },
    sessionId: 'session-abcdefghijkl',
  });
  // An immediate message first: it records when this conversation's turn began
  // without becoming a queue entry.
  f.setQueued(false);
  const running = f.dispatch('running');
  await tick();
  f.turns[0].resolve();
  await running;
  f.setQueued(true);
  const queued = f.dispatch('queued');
  await tick();
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].task.label, 'session-abcd…', 'the session id is the synchronous task label');
  assert.equal(typeof f.receipts[0].task.since, 'number');
  assert.equal(f.receipts[0].position, 1, 'the running message left no waiting entry behind');
  f.turns[1].resolve();
  await queued;
});

test('a failed text fallback never fails the dispatched message', async () => {
  const f = fixture({ present: () => false, sendFailure: true });
  const task = f.dispatch('m1');
  await tick();
  f.turns[0].resolve();
  await task;
  assert.equal(f.texts.length, 0);
  assert.ok(f.warnings.some((warning) => /text send failed/u.test(warning)),
    'the delivery failure is logged, not thrown into the queue');
});
