// queue-notice.mjs: what a queued message looks like and what its two buttons
// do. The receipt fields are user-facing text, so the tests assert the rendered
// lines (position/total, running task, preview, bot, workspace, enqueue time,
// command hint) and every refusal text, not just that a function was called.
//
// The press pipeline is exercised with a real `ActionCardRegistry` and a real
// `QueueEntryRegistry`: claim, entry status and card edit must stay in the one
// order the design promises.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { ActionCardRegistry, ACTION_CARD_STATUS } from '../../../src/channels/shared/action-card.mjs';
import { EN } from '../../../src/channels/shared/i18n-en.mjs';
import { RU } from '../../../src/channels/shared/i18n-ru.mjs';
import { setImHostLanguage } from '../../../src/channels/shared/i18n.mjs';
import {
  QUEUE_ENTRY_STATUS,
  QueueEntryRegistry,
} from '../../../src/channels/shared/queue-registry.mjs';
import {
  encodeQueueCardAction,
  formatQueueElapsed,
  formatQueueTime,
  handleQueueCardPress,
  parseQueueCardPress,
  QUEUE_CARD_ACTIONS,
  QUEUE_NOTICE_STATUS,
  queueCardButtonSpecs,
  queueCardClaimNotice,
  queueCardText,
  queueNoticeFields,
  queueNoticeStatusText,
  queueTextNotice,
  updateQueueCard,
} from '../../../src/channels/shared/queue-notice.mjs';

after(() => setImHostLanguage('zh'));

const quietLogger = { warn() {}, error() {} };

function fieldsFixture(overrides = {}) {
  return queueNoticeFields({
    position: 2,
    total: 3,
    preview: '把首页也改成深色',
    botName: '飞书机器人',
    workspace: '/work/dsh-im',
    queuedAt: new Date(2026, 0, 5, 9, 7, 3).getTime(),
    sessionId: 'session-abcdefghijkl',
    taskLabel: null,
    runningSince: Date.now() - 30_000,
    ...overrides,
  });
}

test('queue buttons carry the two documented actions in order', () => {
  const buttons = queueCardButtonSpecs();
  assert.deepEqual(buttons.map((button) => button.action), ['steer', 'run']);
  assert.deepEqual(buttons.map((button) => button.label), ['插话发送', '停止当前并立即运行']);
  assert.deepEqual(buttons.map((button) => button.style), ['primary', 'danger']);
});

test('qm1 callback values round-trip and reject malformed presses', () => {
  const encoded = encodeQueueCardAction('AbC-123_xyz', 'steer');
  assert.equal(encoded, 'qm1|AbC-123_xyz|steer');
  assert.deepEqual(parseQueueCardPress(encoded), {
    nonce: 'AbC-123_xyz', action: 'steer', data: encoded,
  });
  assert.deepEqual(parseQueueCardPress({ action: encoded }), {
    nonce: 'AbC-123_xyz', action: 'steer', data: encoded,
  });
  assert.equal(parseQueueCardPress('ap1|AbC-123_xyz|steer'), null, 'a foreign namespace is not ours');
  assert.equal(parseQueueCardPress('qm1|bad nonce!|steer'), null);
  assert.equal(parseQueueCardPress('qm1|only-two-parts'), null);
  assert.equal(parseQueueCardPress({ value: encoded }), null);
  assert.equal(parseQueueCardPress(null), null);
  assert.equal(parseQueueCardPress(''), null);
  assert.throws(() => encodeQueueCardAction('bad nonce!', 'steer'), /nonce is invalid/u);
  assert.throws(() => encodeQueueCardAction('n1', 'bad action!'), /action is invalid/u);
});

test('receipt fields keep a position/total of at least 1/1 and omit unknown values', () => {
  const bare = queueNoticeFields({});
  assert.deepEqual(bare, {
    position: 1, total: 1, preview: '', botName: null, workspace: null, queuedAt: null, task: null,
  });
  assert.equal(queueNoticeFields({ position: 0, total: -2 }).position, 1);
  assert.equal(queueNoticeFields({ position: Number.NaN, total: '3' }).total, 1);

  const labelled = queueNoticeFields({
    position: 1, total: 2, sessionId: 'session-abcdefghijkl', taskLabel: '修复登录',
    runningSince: 500,
  });
  assert.deepEqual(labelled.task, { label: '修复登录', since: 500 }, 'a task label wins over the session id');

  const sessionOnly = queueNoticeFields({ sessionId: 'session-abcdefghijkl' });
  assert.equal(sessionOnly.task.label, 'session-abcd…', 'a long session id is shortened');
  assert.equal(sessionOnly.task.since, null);
  assert.equal(queueNoticeFields({ sessionId: 'short' }).task.label, 'short');

  const blank = queueNoticeFields({ botName: '', workspace: '', taskLabel: '', preview: 42 });
  assert.equal(blank.botName, null);
  assert.equal(blank.workspace, null);
  assert.equal(blank.task, null);
  assert.equal(blank.preview, '');
});

test('queueCardText renders every documented field in order', () => {
  const fields = fieldsFixture({
    runningSince: Date.now(),
  });
  const lines = queueCardText(fields).split('\n');
  assert.equal(lines[0], '消息已排队');
  assert.equal(lines[1], '本话题排队：第 2 条 / 共 3 条');
  assert.match(lines[2], /^当前任务：session-abcd…（已运行 \d+ 秒）$/u,
    'the task line shows the shortened session id and the running duration');
  assert.equal(lines[3], '消息预览：把首页也改成深色');
  assert.equal(lines[4], '机器人：飞书机器人');
  assert.equal(lines[5], '工作区：/work/dsh-im');
  assert.equal(lines[6], '排队时间：09:07:03');
  assert.equal(lines.length, 7);
});

test('queueCardText omits the optional lines it cannot read', () => {
  const minimal = queueCardText(queueNoticeFields({ position: 1, total: 1, preview: '' }));
  assert.equal(minimal, '消息已排队\n本话题排队：第 1 条 / 共 1 条');

  const taskWithoutDuration = queueCardText(queueNoticeFields({ taskLabel: '修复登录' }));
  assert.match(taskWithoutDuration, /^当前任务：修复登录$/mu);
  assert.doesNotMatch(taskWithoutDuration, /已运行/u);
});

test('the text fallback keeps every field and appends the steer/stop hint', () => {
  const text = queueTextNotice(fieldsFixture({ runningSince: Date.now() }));
  assert.equal(text.endsWith('\n\n发送 /steer 内容 可插话；发送 /stop 可停止当前任务。'), true,
    'the text receipt explains how to steer and stop by command');
  assert.match(text, /消息已排队/u);
  assert.match(text, /本话题排队：第 2 条 \/ 共 3 条/u);
  assert.match(text, /当前任务：session-abcd…/u);
  assert.match(text, /消息预览：把首页也改成深色/u);
  assert.match(text, /机器人：飞书机器人/u);
  assert.match(text, /工作区：\/work\/dsh-im/u);
  assert.match(text, /排队时间：09:07:03/u);
  assert.doesNotMatch(queueCardText(fieldsFixture()), /\/steer 内容/u,
    'a card does not repeat the command hint, its buttons already act');
});

test('formatQueueTime and formatQueueElapsed render stable local values', () => {
  assert.equal(formatQueueTime(new Date(2026, 0, 5, 9, 7, 3).getTime()), '09:07:03');
  assert.equal(formatQueueTime(new Date(2026, 11, 31, 23, 59, 58).getTime()), '23:59:58');
  assert.equal(formatQueueTime(Number.NaN), '');
  assert.equal(formatQueueTime(undefined), '');

  const now = 1_000_000;
  assert.equal(formatQueueElapsed(now - 45_000, now), '45 秒');
  assert.equal(formatQueueElapsed(now - 125_000, now), '2 分 5 秒');
  assert.equal(formatQueueElapsed(now - 3_665_000, now), '1 小时 1 分');
  assert.equal(formatQueueElapsed(now + 5_000, now), '0 秒', 'a future start never renders negative time');
  assert.equal(formatQueueElapsed(Number.NaN, now), '');
});

test('status transitions render their documented receipt', () => {
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.STEERED),
    '已插话发送\n\n这条排队消息已作为补充指令注入当前运行回合。');
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.RUNNING),
    '排队消息已开始执行\n\n这条排队消息已开始执行，本轮回复会出现在当前对话中。');
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.STOPPED_RUN),
    '已停止当前任务，本条已开始执行');
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.QUEUED_SOON),
    '任务已结束，本条会按排队顺序开始执行。\n\n这条排队消息仍在队列中，轮到它时会自动开始。');
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.CANCELLED), '排队消息已取消');
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.EXPIRED), '排队消息已过期');
  assert.equal(queueNoticeStatusText('unknown', fieldsFixture()),
    queueCardText(fieldsFixture()), 'an unknown status re-renders the receipt fields');
  assert.equal(queueNoticeStatusText('unknown'), '排队消息状态已变化。');
});

test('a dead card press reuses the shared claim notices', () => {
  assert.equal(queueCardClaimNotice(ACTION_CARD_STATUS.RESOLVED), '该操作已处理，无需重复操作。');
  assert.equal(queueCardClaimNotice(ACTION_CARD_STATUS.EXPIRED), '该操作已过期，请重新打开。');
  assert.equal(queueCardClaimNotice(ACTION_CARD_STATUS.UNKNOWN), '该操作已失效或不存在。');
});

test('new receipts are translated in the shipped English and Russian dictionaries', () => {
  const keys = [
    '插话发送', '停止当前并立即运行', '消息已排队',
    '本话题排队：第 {position} 条 / 共 {total} 条',
    '当前任务：{task}', '当前任务：{task}（已运行 {elapsed}）',
    '消息预览：{preview}', '机器人：{name}', '工作区：{path}', '排队时间：{time}',
    '发送 /steer 内容 可插话；发送 /stop 可停止当前任务。',
    '已插话发送', '这条排队消息已作为补充指令注入当前运行回合。',
    '排队消息已开始执行', '这条排队消息已开始执行，本轮回复会出现在当前对话中。',
    '已停止当前任务，本条已开始执行', '任务已结束，本条会按排队顺序开始执行。',
    '这条排队消息仍在队列中，轮到它时会自动开始。', '排队消息已取消', '排队消息已过期',
    '排队消息状态已变化。', '你没有权限操作这条排队消息。',
    '机器人重启后这条排队消息已丢失，请重新发送。',
    '这条排队消息已开始执行，无法再插话。', '这条排队消息已在处理中，请稍候。',
    '当前任务正在等待你的回答或审批，请先处理后再操作。',
    '插话失败，本条会继续排队；请稍后重试。',
    '本条前面还有 {count} 条排队消息，暂时无法直接运行；请先处理前序消息。',
    '无法停止当前任务，本条仍在排队；请稍后重试。',
    '当前没有正在运行的任务，本条会按排队顺序开始执行。',
    '这条排队消息的操作无法识别，未执行任何操作。',
    '{seconds} 秒', '{minutes} 分 {seconds} 秒', '{hours} 小时 {minutes} 分',
  ];
  for (const key of keys) {
    assert.ok(Object.hasOwn(EN, key), `EN is missing the queue receipt key: ${key}`);
    assert.ok(Object.hasOwn(RU, key), `RU is missing the queue receipt key: ${key}`);
    assert.ok(EN[key] && EN[key] !== key, `EN did not translate: ${key}`);
    assert.ok(RU[key] && RU[key] !== key, `RU did not translate: ${key}`);
  }

  setImHostLanguage('en');
  const fields = fieldsFixture({ runningSince: Date.now() });
  assert.match(queueCardText(fields), /^Message queued$/mu);
  assert.match(queueCardText(fields), /^Queued in this topic: #2 of 3$/mu);
  assert.match(queueCardText(fields), /^Bot: 飞书机器人$/mu, 'a configured bot name is data, not a literal');
  assert.match(queueTextNotice(fields),
    /Send \/steer <guidance> to inject it; send \/stop to stop the current task\./u);
  assert.equal(queueNoticeStatusText(QUEUE_NOTICE_STATUS.STEERED).split('\n')[0], 'Sent as guidance');
  assert.deepEqual(queueCardButtonSpecs().map((button) => button.label),
    ['Send as guidance', 'Stop current and run now']);
  setImHostLanguage('zh');
});

test('updateQueueCard falls back to a text status when the card cannot be edited', async () => {
  const notified = [];
  const warnings = [];
  const errors = [];
  const logger = {
    warn: (...args) => warnings.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
  assert.equal(await updateQueueCard({
    text: '已插话发送',
    editCard: async () => true,
    notify: async (text) => notified.push(text),
    logger,
  }), true);
  assert.deepEqual(notified, []);
  assert.equal(await updateQueueCard({
    text: '已插话发送',
    editCard: async () => false,
    notify: async (text) => notified.push(text),
    logger,
  }), false, 'a refused edit is reported as not updated');
  assert.deepEqual(notified, ['已插话发送'], 'the state still reaches the user as text');
  assert.equal(warnings.length, 1);

  assert.equal(await updateQueueCard({
    text: '已停止当前任务，本条已开始执行',
    editCard: async () => { throw new Error('card is gone'); },
    notify: async (text) => notified.push(text),
    logger,
  }), false);
  assert.equal(notified.at(-1), '已停止当前任务，本条已开始执行');
  assert.match(warnings.at(-1), /card is gone/u);

  assert.equal(await updateQueueCard({
    text: '排队消息已取消',
    editCard: async () => false,
    notify: async () => { throw new Error('network down'); },
    logger,
  }), false);
  assert.match(errors.at(-1), /network down/u, 'a failed fallback is logged, never silently lost');
});

function pressFixture({
  action = QUEUE_CARD_ACTIONS.STEER,
  status = QUEUE_ENTRY_STATUS.QUEUED,
  access = null,
  pendingInteraction = false,
  isQueueHead = null,
  routeEntry = true,
  ahead = 0,
  preClaim = false,
  entryOverrides = {},
} = {}) {
  const queue = new QueueEntryRegistry({ now: () => 1_000 });
  for (let index = 0; index < ahead; index += 1) {
    queue.register({ key: 'p2p:chat', messageId: `ahead-${index}`, text: 'earlier task' });
  }
  const entry = queue.register({
    key: 'p2p:chat', messageId: 'm1', text: '把首页也改成深色', ...entryOverrides,
  });
  if (status === QUEUE_ENTRY_STATUS.RUNNING) entry.prepareRun();
  else if (status === QUEUE_ENTRY_STATUS.STEERED) { entry.beginSteer(); entry.endSteer(true); }
  else if (status === QUEUE_ENTRY_STATUS.STEERING) entry.beginSteer();
  else if (status === QUEUE_ENTRY_STATUS.CANCELLED) entry.cancel();
  else if (status === QUEUE_ENTRY_STATUS.EXPIRED) entry.expire();

  let sequence = 0;
  const registry = new ActionCardRegistry({ now: () => 1_000, createNonce: () => `nonce-${++sequence}` });
  const issued = registry.issue({
    conversationKey: `queue:${entry.key}:${entry.messageId}`, kind: 'queue', supersede: false,
  });
  const routes = new Map();
  if (routeEntry) {
    routes.set(issued.nonce, { nonce: issued.nonce, key: entry.key, chatId: 'chat', messageId: 'card-1', entry });
  }
  if (preClaim) registry.claim(issued.nonce);

  const notified = [];
  const edits = [];
  const steered = [];
  const stopped = [];
  const transitions = [];
  entry.onChange((_changed, next) => transitions.push(next));
  const press = parseQueueCardPress(encodeQueueCardAction(issued.nonce, action));
  const handle = (overrides = {}) => handleQueueCardPress({
    registry,
    routes,
    press,
    access,
    pendingInteraction,
    isQueueHead: isQueueHead ?? (() => entry.position === 1),
    steer: async (payload) => {
      steered.push(payload);
      return overrides.steerResult ?? true;
    },
    stop: async (payload) => {
      stopped.push(payload);
      return overrides.stopResult ?? true;
    },
    editCard: async (payload) => {
      edits.push(payload);
      return overrides.editResult ?? true;
    },
    notify: async (text) => { notified.push(text); },
    logger: quietLogger,
    ...overrides,
  });
  return {
    entry, queue, registry, routes, issued, press, transitions,
    notified, edits, steered, stopped, handle,
  };
}

test('a steered message edits the card to "sent as guidance" and cannot be pressed twice', async () => {
  const fixture = pressFixture();
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'steered' });
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.STEERED);
  assert.deepEqual(fixture.transitions, [QUEUE_ENTRY_STATUS.STEERED]);
  assert.equal(fixture.steered.length, 1);
  assert.equal(fixture.steered[0].entry, fixture.entry, 'steer receives the entry whose text to inject');
  assert.deepEqual(fixture.notified, []);
  assert.deepEqual(fixture.edits, [], 'the presenter edits the card from the status listener');
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.RESOLVED,
    'a handled button is consumed');

  const second = await fixture.handle();
  assert.deepEqual(second, { handled: true, outcome: 'claimed', status: ACTION_CARD_STATUS.RESOLVED });
  assert.deepEqual(fixture.notified, ['该操作已处理，无需重复操作。']);
  assert.equal(fixture.steered.length, 1, 'the second press never reaches steer');
});

test('a declined steer puts the message back in the queue and says so', async () => {
  const fixture = pressFixture();
  const result = await fixture.handle({ steerResult: false });
  assert.deepEqual(result, { handled: true, outcome: 'steer-declined' });
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED, 'the message still runs in queue order');
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.RESOLVED);
  assert.equal(fixture.edits.length, 1);
  assert.equal(fixture.edits[0].text, queueNoticeStatusText(QUEUE_NOTICE_STATUS.QUEUED_SOON));
  assert.equal(fixture.edits[0].retireKeyboard, true);
  assert.equal(fixture.entry.prepareRun(), 'run', 'the queued chain continues normally');
});

test('a failed steer keeps the message queued and makes the card pressable again', async () => {
  const fixture = pressFixture();
  const result = await fixture.handle({
    steer: async () => { throw new Error('steer submission failed'); },
  });
  assert.equal(result.outcome, 'error');
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.deepEqual(fixture.notified, ['插话失败，本条会继续排队；请稍后重试。']);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE,
    'a retryable failure releases the claim');
  assert.equal(fixture.entry.prepareRun(), 'run');
});

test('stop-and-run at the queue head stops the turn and keeps the promised receipt', async () => {
  const fixture = pressFixture({ action: QUEUE_CARD_ACTIONS.RUN });
  const result = await fixture.handle({ stopResult: true });
  assert.deepEqual(result, { handled: true, outcome: 'stopped-and-running' });
  assert.equal(fixture.stopped.length, 1);
  assert.equal(fixture.entry.runRequested, true,
    'the later running transition must not overwrite the receipt with "started"');
  assert.equal(fixture.edits.length, 1);
  assert.equal(fixture.edits[0].text, '已停止当前任务，本条已开始执行');
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.RESOLVED);
});

test('stop-and-run without an active turn explains the queue order instead of lying', async () => {
  const fixture = pressFixture({ action: QUEUE_CARD_ACTIONS.RUN });
  const result = await fixture.handle({ stopResult: false });
  assert.deepEqual(result, { handled: true, outcome: 'no-active-turn' });
  assert.equal(fixture.edits.length, 1);
  assert.equal(fixture.edits[0].text, '当前没有正在运行的任务，本条会按排队顺序开始执行。');
  assert.equal(fixture.entry.prepareRun(), 'run', 'the message still runs when its turn comes');
});

test('a stop failure keeps the message queued and releases the claim', async () => {
  const fixture = pressFixture({ action: QUEUE_CARD_ACTIONS.RUN });
  const result = await fixture.handle({
    stop: async () => { throw new Error('stop RPC failed'); },
  });
  assert.equal(result.outcome, 'error');
  assert.deepEqual(fixture.notified, ['无法停止当前任务，本条仍在排队；请稍后重试。']);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE);
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
});

test('stop-and-run behind other waiting messages refuses explicitly and keeps the card clickable', async () => {
  const fixture = pressFixture({ action: QUEUE_CARD_ACTIONS.RUN, ahead: 1 });
  assert.equal(fixture.entry.position, 2);
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'not-head' });
  assert.deepEqual(fixture.notified, ['本条前面还有 1 条排队消息，暂时无法直接运行；请先处理前序消息。']);
  assert.equal(fixture.entry.runRequested, false);
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE,
    'the head-only degradation is retryable once it becomes head');
});

test('a press without permission is refused before any steer or stop', async () => {
  const fixture = pressFixture({ access: { allowed: false } });
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'denied' });
  assert.deepEqual(fixture.notified, ['你没有权限操作这条排队消息。']);
  assert.equal(fixture.steered.length, 0);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE,
    'a permissions refusal is not the card outcome');
});

test('a waiting question or approval blocks both buttons', async () => {
  const fixture = pressFixture({ pendingInteraction: true });
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'interaction-pending' });
  assert.deepEqual(fixture.notified, ['当前任务正在等待你的回答或审批，请先处理后再操作。']);
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE);
});

test('terminal, running, missing and already-processing entries answer with their own notice', async () => {
  const steered = pressFixture({ status: QUEUE_ENTRY_STATUS.STEERED });
  const steeredResult = await steered.handle();
  assert.deepEqual(steeredResult, { handled: true, outcome: 'terminal', status: 'steered' });
  assert.equal(steered.edits[0].text, queueNoticeStatusText(QUEUE_NOTICE_STATUS.STEERED));
  assert.equal(steered.entry.status, QUEUE_ENTRY_STATUS.STEERED, 'a terminal entry is not un-retired');

  const cancelled = pressFixture({ status: QUEUE_ENTRY_STATUS.CANCELLED });
  assert.deepEqual(await cancelled.handle(),
    { handled: true, outcome: 'terminal', status: 'cancelled' });
  assert.equal(cancelled.edits[0].text, '排队消息已取消');

  const expired = pressFixture({ status: QUEUE_ENTRY_STATUS.EXPIRED });
  assert.deepEqual(await expired.handle(),
    { handled: true, outcome: 'terminal', status: 'expired' });
  assert.equal(expired.edits[0].text, '排队消息已过期');

  const running = pressFixture({ status: QUEUE_ENTRY_STATUS.RUNNING });
  const runningResult = await running.handle();
  assert.deepEqual(runningResult, { handled: true, outcome: 'running' });
  assert.equal(running.edits[0].text, '这条排队消息已开始执行，无法再插话。');
  assert.equal(running.edits[0].retireKeyboard, true);

  const missing = pressFixture({ routeEntry: false });
  const missingResult = await missing.handle();
  assert.deepEqual(missingResult, { handled: true, outcome: 'missing' });
  assert.deepEqual(missing.notified, ['机器人重启后这条排队消息已丢失，请重新发送。']);
  assert.equal(missing.registry.get(missing.issued.nonce).status, ACTION_CARD_STATUS.STALE);

  const steering = pressFixture({ status: QUEUE_ENTRY_STATUS.STEERING });
  const steeringResult = await steering.handle();
  assert.deepEqual(steeringResult, { handled: true, outcome: 'busy' });
  assert.deepEqual(steering.notified, ['这条排队消息已在处理中，请稍候。']);
  assert.equal(steering.registry.get(steering.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE);
});

test('a second client pressing the claimed card is answered without touching the message', async () => {
  const fixture = pressFixture({ preClaim: true });
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'claimed', status: ACTION_CARD_STATUS.CLAIMED });
  assert.deepEqual(fixture.notified, ['正在提交，请稍候。']);
  assert.equal(fixture.steered.length, 0);
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
});

test('an unrecognized button action does nothing and gives the keyboard back', async () => {
  const fixture = pressFixture({ action: 'bogus' });
  const result = await fixture.handle();
  assert.deepEqual(result, { handled: true, outcome: 'unknown-action' });
  assert.deepEqual(fixture.notified, ['这条排队消息的操作无法识别，未执行任何操作。']);
  assert.equal(fixture.registry.get(fixture.issued.nonce).status, ACTION_CARD_STATUS.ACTIVE);
  assert.equal(fixture.entry.status, QUEUE_ENTRY_STATUS.QUEUED);
});
