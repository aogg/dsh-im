// queue-registry.mjs: the observable bookkeeping of one conversation's queued
// messages. The FIFO itself is the bridge's promise chain; this table only
// records position/status so a receipt can be rendered and a button press can
// hand the waiting message a synchronous "run or skip" decision.
//
// Assertions below are about the state machine and its timing, not about mock
// call counts: `prepareRun()` must decide synchronously, a steer attempt must
// never let the same text both be injected and executed, and a message that is
// still waiting must never be dropped by TTL.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  QueueEntry,
  QueueEntryRegistry,
  QUEUE_ENTRY_STATUS,
  queueContextFor,
  queueTextPreview,
} from '../../../src/channels/shared/queue-registry.mjs';

function clockFixture(options = {}) {
  let now = 1_000;
  const registryOptions = { now: () => now, ...options };
  return {
    registry: new QueueEntryRegistry(registryOptions),
    advance: (milliseconds) => { now += milliseconds; },
    set: (value) => { now = value; },
  };
}

test('queueTextPreview folds whitespace and truncates at 80 characters', () => {
  assert.equal(queueTextPreview('  hello\n\tworld  '), 'hello world');
  assert.equal(queueTextPreview(''), '');
  assert.equal(queueTextPreview('   \n\t '), '');
  assert.equal(queueTextPreview(null), '');
  assert.equal(queueTextPreview(42), '');
  const exactlyEighty = 'a'.repeat(80);
  assert.equal(queueTextPreview(exactlyEighty), exactlyEighty, '80 characters stay intact');
  const eightyOne = 'a'.repeat(81);
  assert.equal(queueTextPreview(eightyOne), `${'a'.repeat(80)}…`);
  // Characters are counted by code point, not UTF-16 unit.
  assert.equal(queueTextPreview('😀'.repeat(81)), `${'😀'.repeat(80)}…`);
});

test('register keeps position/total per conversation and reuses an active duplicate', () => {
  const { registry } = clockFixture();
  const first = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'first task' });
  const second = registry.register({ key: 'p2p:chat', messageId: 'm2', text: 'second task' });
  const elsewhere = registry.register({ key: 'group:chat', messageId: 'm3', text: 'other chat' });

  assert.equal(first.status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.equal(first.position, 1);
  assert.equal(first.total, 2);
  assert.equal(second.position, 2);
  assert.equal(second.total, 2);
  assert.equal(elsewhere.position, 1, 'another conversation has its own queue');
  assert.equal(elsewhere.total, 1);
  assert.equal(registry.size, 3);
  assert.equal(first.preview, 'first task');
  assert.equal(first.enqueuedAt, 1_000);

  // A duplicate delivery of the same still-waiting message shares its place.
  const duplicate = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'first task' });
  assert.equal(duplicate, first);
  assert.equal(registry.size, 3, 'a duplicate delivery is not counted twice');
  assert.equal(registry.total('p2p:chat'), 2);

  // A settled record is stale: the same id arriving again is a retry and gets a
  // fresh, waiting entry.
  first.cancel();
  const retry = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'first task' });
  assert.notEqual(retry, first);
  assert.equal(retry.status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.equal(retry.position, 2, 'the cancelled record no longer holds a place');
});

test('register validates its identity and cannot register empty ids', () => {
  const { registry } = clockFixture();
  assert.throws(() => registry.register({ messageId: 'm1' }), /conversation key/u);
  assert.throws(() => registry.register({ key: 'p2p:chat' }), /message id/u);
  assert.throws(() => registry.register({ key: '', messageId: 'm1' }), /conversation key/u);
});

test('prepareRun decides synchronously: queued runs once, then every call skips', () => {
  const { registry } = clockFixture();
  const first = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'first' });
  const second = registry.register({ key: 'p2p:chat', messageId: 'm2', text: 'second' });

  assert.equal(first.total, 2);
  assert.equal(first.prepareRun(), 'run', 'the decision is a plain value, not a promise');
  assert.equal(first.status, QUEUE_ENTRY_STATUS.RUNNING);
  assert.equal(first.startedAt, 1_000);
  assert.equal(first.isActive, false, 'a running message no longer occupies a queue slot');
  assert.equal(registry.runningSince('p2p:chat'), 1_000);
  assert.equal(first.position, 0, 'a running message has no waiting position');
  assert.equal(second.position, 1, 'the next waiting message moves to the head');
  assert.equal(second.total, 1);

  assert.equal(first.prepareRun(), 'skip', 'a running message is never started twice');
  first.cancel();
  assert.equal(first.status, QUEUE_ENTRY_STATUS.RUNNING, 'cancel cannot retire a running message');
});

test('queued → steering → steered: prepareRun waits for the steer decision and skips on success', async () => {
  const { registry } = clockFixture();
  const entry = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'guidance' });

  assert.equal(entry.beginSteer(), true);
  assert.equal(entry.status, QUEUE_ENTRY_STATUS.STEERING);
  assert.equal(entry.isActive, true, 'a steering message still holds its queue place');
  assert.equal(entry.total, 1);
  assert.equal(entry.beginSteer(), false, 'a second steer attempt cannot claim the same message');

  const decision = entry.prepareRun();
  assert.equal(typeof decision.then, 'function', 'a steering message waits for its decision');

  assert.equal(entry.endSteer(true), true);
  assert.equal(entry.status, QUEUE_ENTRY_STATUS.STEERED);
  assert.equal(entry.settledAt, 1_000);
  assert.equal(await decision, 'skip');
  assert.equal(entry.total, 0);
  assert.equal(entry.prepareRun(), 'skip');
  assert.equal(entry.endSteer(true), false, 'a settled message cannot be steered again');
});

test('endSteer(false) hands the message back to the queue and it runs', async () => {
  const { registry } = clockFixture();
  const entry = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'next task' });

  entry.beginSteer();
  const decision = entry.prepareRun();
  assert.equal(entry.endSteer(false), true);
  assert.equal(entry.status, QUEUE_ENTRY_STATUS.QUEUED, 'a declined steer leaves the message queued');
  assert.equal(entry.settledAt, null);
  assert.equal(entry.total, 1);
  assert.equal(await decision, 'run');
  assert.equal(entry.status, QUEUE_ENTRY_STATUS.RUNNING);
});

test('cancel and expire retire only waiting messages and release a waiting decision', async () => {
  const { registry } = clockFixture();
  const queued = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'one' });
  const steering = registry.register({ key: 'p2p:chat', messageId: 'm2', text: 'two' });

  steering.beginSteer();
  const decision = steering.prepareRun();
  assert.equal(steering.cancel(), true);
  assert.equal(steering.status, QUEUE_ENTRY_STATUS.CANCELLED);
  assert.equal(steering.settledAt, 1_000);
  assert.equal(await decision, 'skip', 'cancelling ends the queued chain without running');
  assert.equal(steering.cancel(), false, 'an already cancelled message stays cancelled');

  assert.equal(queued.expire(), true);
  assert.equal(queued.status, QUEUE_ENTRY_STATUS.EXPIRED);
  assert.equal(queued.isActive, false);
  assert.equal(registry.total('p2p:chat'), 0);
  assert.equal(queued.prepareRun(), 'skip');
});

test('listeners observe transitions; a listener failure is logged and isolated', () => {
  const { registry } = clockFixture();
  const warnings = [];
  const observed = [];
  const isolated = new QueueEntryRegistry({ logger: { warn: (...args) => warnings.push(args) } });
  const entry = isolated.register({ key: 'p2p:chat', messageId: 'm1', text: 'one' });
  entry.onChange((_changed, status) => { throw new Error('listener broke'); });
  const unsubscribe = entry.onChange((_changed, status) => observed.push(status));

  entry.prepareRun();
  assert.deepEqual(observed, [QUEUE_ENTRY_STATUS.RUNNING]);
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /queue entry listener failed/u);

  unsubscribe();
  entry.onChange(() => {});
  entry.cancel();
  assert.deepEqual(observed, [QUEUE_ENTRY_STATUS.RUNNING], 'the unsubscribed listener stops hearing');

  assert.deepEqual(registry.entriesFor('missing'), []);
  assert.throws(() => registry.register({ key: 'x', messageId: 'y' }).onChange('nope'), /function/u);
});

test('TTL purge reaps settled entries only; waiting messages always survive', () => {
  const { registry, advance } = clockFixture({ ttlMs: 1_000 });
  const settled = registry.register({ key: 'p2p:chat', messageId: 'done', text: 'finished' });
  settled.prepareRun();
  const waiting = registry.register({ key: 'p2p:chat', messageId: 'waiting', text: 'still here' });

  advance(999);
  registry.purge();
  assert.ok(registry.get('p2p:chat', 'done'), 'not expired before the TTL');

  advance(1_000);
  registry.purge();
  assert.equal(registry.get('p2p:chat', 'done'), null, 'the settled bookkeeping is reclaimed');
  assert.equal(registry.get('p2p:chat', 'waiting'), waiting, 'a waiting message is never dropped');
  assert.equal(waiting.prepareRun(), 'run');
});

test('per-conversation capacity evicts the oldest record without touching other chats', () => {
  const { registry } = clockFixture({ maxPerKey: 2 });
  const first = registry.register({ key: 'p2p:chat', messageId: 'm1', text: 'one' });
  registry.register({ key: 'p2p:chat', messageId: 'm2', text: 'two' });
  registry.register({ key: 'group:chat', messageId: 'other', text: 'elsewhere' });
  registry.register({ key: 'p2p:chat', messageId: 'm3', text: 'three' });

  assert.equal(registry.get('p2p:chat', 'm1'), null, 'the oldest record is evicted first');
  assert.equal(registry.get('p2p:chat', 'm2').status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.ok(registry.get('p2p:chat', 'm3'));
  assert.ok(first.position === 0, 'the evicted record is no longer part of the queue');
  assert.equal(registry.total('p2p:chat'), 2);
  assert.equal(registry.total('group:chat'), 1, 'another conversation keeps its own records');
});

test('runningSince tracks the current turn start and is bounded', () => {
  const { registry, advance } = clockFixture();
  registry.noteRunning('a', 10);
  assert.equal(registry.runningSince('a'), 10);
  advance(5);
  registry.noteRunning('a', 15);
  assert.equal(registry.runningSince('a'), 15, 'a later turn replaces the start time');
  assert.equal(registry.runningSince('unknown'), null);

  for (let index = 0; index < 501; index += 1) registry.noteRunning(`k${index}`, index);
  assert.equal(registry.runningSince('k0'), null, 'the oldest turn start is evicted');
  assert.equal(registry.runningSince('k500'), 500);
});

test('queueContextFor resolves bot, task label and workspace with explicit fallbacks', () => {
  const harness = {
    currentConversationWorkspace: (key) => (key === 'p2p:chat' ? '/work/topic' : null),
    currentWorkspace: () => '/work/default',
  };
  assert.deepEqual(queueContextFor(harness, 'p2p:chat', { botName: '飞书机器人', taskLabel: '标题' }), {
    botName: '飞书机器人',
    workspace: '/work/topic',
    taskLabel: '标题',
  });
  assert.deepEqual(queueContextFor(harness, 'group:chat'), {
    botName: null,
    workspace: '/work/default',
    taskLabel: null,
  }, 'a missing conversation workspace falls back to the harness workspace');
  assert.deepEqual(queueContextFor(null, 'p2p:chat'), {
    botName: null, workspace: null, taskLabel: null,
  });
  assert.deepEqual(queueContextFor({ currentConversationWorkspace: () => '' }, 'p2p:chat', {
    botName: '', taskLabel: '',
  }), { botName: null, workspace: null, taskLabel: null }, 'blank values are omitted, not echoed');
});

test('registry construction rejects unusable limits', () => {
  assert.throws(() => new QueueEntryRegistry({ ttlMs: 0 }), /TTL must be positive/u);
  assert.throws(() => new QueueEntryRegistry({ maxPerKey: 0 }), /capacity must be a positive integer/u);
  assert.throws(() => new QueueEntryRegistry({ maxPerKey: 1.5 }), /capacity must be a positive integer/u);
  assert.throws(() => new QueueEntryRegistry({ now: 'later' }), /clock must be a function/u);
});

test('QueueEntry exposes its identity and metadata without leaking internals', () => {
  const { registry } = clockFixture();
  const entry = registry.register({
    key: 'p2p:chat',
    messageId: 'm1',
    text: '  hello   queue  ',
    meta: { enhancement: { snapshot: { config: { guidance: 'g' } } } },
  });
  assert.ok(entry instanceof QueueEntry);
  assert.equal(entry.key, 'p2p:chat');
  assert.equal(entry.messageId, 'm1');
  assert.equal(entry.text, '  hello   queue  ', 'the raw text is kept for steering');
  assert.equal(entry.preview, 'hello queue', 'the receipt gets one folded line');
  assert.equal(entry.meta.enhancement.snapshot.config.guidance, 'g');
});
