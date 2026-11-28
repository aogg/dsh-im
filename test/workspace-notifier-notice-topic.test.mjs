import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNotificationQueue } from '../plugin-src/host/notification-queue.mjs';
import { createWorkspaceNotifier } from '../plugin-src/host/workspace-notifier.mjs';

// ── 非 IM 会话：事件通知合成托管话题并按来源回投 ───────────────────────────
// 覆盖 timeout/completed/failed/提问 触发合成、sameRoute 去重、IM 来源不重复建、
// 提问优先 presentConversationQuestion 与各类降级不破坏原扇出。

const WORKSPACE = '/code/www/demo';
const SESSION = Object.freeze({ id: 'session-1', title: '修复登录', header: { cwd: WORKSPACE } });
const DEFAULT_TARGET = {
  channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one',
  target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
};

function topicMatch({ botId = 'bot-topic', chatId = 'oc_topic', root = 'om_topic' } = {}) {
  return {
    channel: 'feishu',
    botId,
    targetId: '__origin_notice__',
    target: { targetId: '__origin_notice__', kind: 'group', route: { chatId } },
    originTopic: { conversationKey: `group:${chatId}:managed:${root}`, rootMessageId: root },
    route: { chatId },
  };
}

/**
 * 投递服务假件。includeEnsure=false 时完全不暴露 ensureSessionNoticeTopic，
 * 用来验证「能力不存在」时 notifier 的零回归路径。
 */
function notifierHarness({
  targets = [DEFAULT_TARGET],
  ensure = null,
  origin = null,
  thresholdsFor = null,
  includeEnsure = true,
  includeResolve = true,
  presentConversationResult = true,
  includePresentConversation = true,
  presentWorkspaceResult = false,
  logger = null,
  queue = null,
} = {}) {
  const delivered = [];
  const calls = { ensure: [], resolve: [], presentConversation: [], presentWorkspace: [] };
  const service = {
    listWorkspaceNotificationTargets: async () => targets,
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text, options) => {
      delivered.push({ botId, targetId: target.targetId, target, text, options });
      return { sent: true };
    },
    presentWorkspaceQuestion: async (...args) => {
      calls.presentWorkspace.push(args);
      return presentWorkspaceResult;
    },
  };
  if (includeResolve) {
    service.resolveSessionOriginTarget = async (sessionId) => {
      calls.resolve.push(sessionId);
      return typeof origin === 'function' ? origin(sessionId) : origin;
    };
  }
  if (includeEnsure) {
    service.ensureSessionNoticeTopic = async (...args) => {
      calls.ensure.push(args);
      return typeof ensure === 'function' ? ensure(...args) : ensure;
    };
  }
  if (includePresentConversation) {
    service.presentConversationQuestion = async (...args) => {
      calls.presentConversation.push(args);
      return typeof presentConversationResult === 'function'
        ? presentConversationResult(...args) : presentConversationResult;
    };
  }
  if (thresholdsFor) service.timeoutNoticeThresholdsFor = thresholdsFor;

  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: logger ?? { debug() {}, warn() {} },
    queue,
  });
  return { notifier, service, delivered, calls };
}

function userMessage(text, rpcId) {
  return {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', ...(rpcId ? { rpcId } : {}) }, content: [{ type: 'text', text }] },
  };
}

async function runTurn(notifier, session, { turn = 1, userEvent = null, reason = { kind: 'completed' } } = {}) {
  await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn } }, 'other');
  if (userEvent) await notifier.enqueue(session.id, session, userEvent, 'im');
  await notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn, reason } }, 'other');
  await notifier.whenIdle();
}

const flushAsync = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('completed synthesizes a topic, dedupes sameRoute targets and carries the root shape', async () => {
  const topic = topicMatch();
  const targets = [
    { channel: 'feishu', botId: 'bot-topic', targetId: 'dup', target: { kind: 'group', route: { chatId: 'oc_topic' } } },
    { channel: 'feishu', botId: 'bot-other', targetId: 'keep', target: { kind: 'group', route: { chatId: 'oc_other' } } },
  ];
  const { notifier, delivered, calls } = notifierHarness({ targets, ensure: topic });
  await runTurn(notifier, SESSION, { userEvent: userMessage('实现话题聚合', 'rpc-1') });

  assert.equal(calls.resolve.length, 1);
  assert.equal(calls.ensure.length, 1, '无 IM 来源时触发话题合成');
  const [sessionId, workspace, rootNotice, options] = calls.ensure[0];
  assert.equal(sessionId, 'session-1');
  assert.equal(workspace, WORKSPACE);
  assert.equal(options.event, 'completed');
  assert.deepEqual(options.targets, targets, '工作区目标原样透传给合成逻辑');
  // 话题根消息：标题 + 与 completedNotice 同款基本信息字段块（纯常量标题）。
  assert.match(rootNotice, /^🧵\[话题\] 会话通知聚合\n/u);
  assert.match(rootNotice, /工作区：/u);
  assert.match(rootNotice, /会话：修复登录/u);
  assert.match(rootNotice, /Session ID：session-1/u);
  assert.match(rootNotice, /首条提示词：实现话题聚合/u);
  assert.match(rootNotice, /本条提示词：实现话题聚合/u);
  assert.match(rootNotice, /时间：/u);
  assert.match(rootNotice, /耗时：/u);
  assert.match(rootNotice, /本话题聚合该会话的后续通知/u);

  assert.equal(delivered.length, 2, '同路由的 dup 让位给话题来源，keep 保留');
  assert.equal(delivered.some((entry) => entry.targetId === 'dup'), false, 'sameRoute 去重');
  const origin = delivered.find((entry) => entry.targetId === '__origin_notice__');
  assert.ok(origin, '话题来源加入通知目标');
  assert.deepEqual(origin.options.originTopic, topic.originTopic, '投递带话题锚点');
  assert.equal(origin.botId, 'bot-topic');
});

test('failed also triggers topic synthesis', async () => {
  const { notifier, calls, delivered } = notifierHarness({ ensure: topicMatch() });
  await runTurn(notifier, SESSION, {
    reason: { kind: 'error', error: { message: 'boom' } },
  });
  assert.equal(calls.ensure.length, 1);
  assert.equal(calls.ensure[0][3].event, 'failed');
  assert.ok(delivered.some((entry) => entry.targetId === '__origin_notice__'));
});

test('timeout triggers topic synthesis and routes the notice into the topic', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const topic = topicMatch({ chatId: 'oc_timeout' });
  const { notifier, calls, delivered } = notifierHarness({
    ensure: topic, thresholdsFor: async () => [40],
  });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('超时提示词', 'rpc-1'), 'im');

  t.mock.timers.tick(39 * 60_000);
  await flushAsync();
  assert.equal(calls.ensure.length, 0, '未到阈值不合成话题');

  t.mock.timers.tick(1 * 60_000);
  await flushAsync();
  assert.equal(calls.ensure.length, 1);
  assert.equal(calls.ensure[0][3].event, 'timeout');
  assert.ok(delivered.some((entry) => entry.targetId === '__origin_notice__'));
});

test('an existing IM origin is reused and no topic is synthesized', async () => {
  const imOrigin = {
    channel: 'feishu', botId: 'bot-im', targetId: '__origin_notice__',
    target: { targetId: '__origin_notice__', kind: 'user', route: { openId: 'ou_im' } },
    originTopic: null, route: { openId: 'ou_im' },
  };
  const { notifier, calls, delivered } = notifierHarness({
    ensure: topicMatch(), origin: imOrigin,
  });
  await runTurn(notifier, SESSION);
  assert.equal(calls.resolve.length, 1);
  assert.equal(calls.ensure.length, 0, '已有 IM 来源不重复合成话题');
  assert.ok(delivered.some((entry) => entry.botId === 'bot-im' && entry.targetId === '__origin_notice__'));
});

test('missing / null / throwing ensureSessionNoticeTopic keeps the original fan-out', async () => {
  const variants = [
    { name: '能力不存在', options: { includeEnsure: false } },
    { name: '返回 null', options: { ensure: null } },
    { name: '抛错', options: { ensure: async () => { throw new Error('topic store down'); } } },
  ];
  for (const variant of variants) {
    const { notifier, delivered, calls } = notifierHarness(variant.options);
    await runTurn(notifier, SESSION);
    assert.equal(delivered.length, 1, `${variant.name}: 原工作区目标照常投递`);
    assert.equal(delivered[0].targetId, DEFAULT_TARGET.targetId);
    assert.equal(delivered[0].options.originTopic, undefined, `${variant.name}: 不带话题锚点`);
    assert.equal(calls.ensure.length, variant.options.includeEnsure === false ? 0 : 1);
  }
});

test('presentQuestion synthesizes a topic and prefers presentConversationQuestion', async () => {
  const topic = topicMatch();
  const { notifier, calls } = notifierHarness({ ensure: topic, presentConversationResult: true });
  const ok = await notifier.presentQuestion('session-1', WORKSPACE, { id: 'q1', questions: [] }, {});
  assert.equal(ok, true);
  assert.equal(calls.ensure.length, 1);
  assert.equal(calls.ensure[0][3].event, 'question');
  assert.match(calls.ensure[0][2], /^🧵\[话题\] 会话通知聚合/u);
  assert.equal(calls.presentConversation.length, 1);
  assert.equal(calls.presentWorkspace.length, 0, '话题呈现成功不再走工作区提问兜底');
  const [sessionId, interaction, options] = calls.presentConversation[0];
  assert.equal(sessionId, 'session-1');
  assert.ok(interaction.questionNotice, '提问卡带 workspaceLabel/firstPrompt 上下文');
  assert.deepEqual(options, {});
});

test('presentQuestion falls back to presentWorkspaceQuestion when conversation presentation fails', async () => {
  const { notifier, calls } = notifierHarness({
    ensure: topicMatch(), presentConversationResult: false,
  });
  const ok = await notifier.presentQuestion('session-1', WORKSPACE, { id: 'q1', questions: [] }, {});
  assert.equal(ok, false);
  assert.equal(calls.presentConversation.length, 1);
  assert.equal(calls.presentWorkspace.length, 1, '呈现失败回落到工作区事件通知目标');
  assert.equal(calls.presentWorkspace[0][0], 'session-1');
  assert.equal(calls.presentWorkspace[0][1], WORKSPACE);
});

test('presentQuestion falls back when the topic is unavailable or conversation presentation is missing', async () => {
  const variants = [
    { name: '能力不存在', options: { includeEnsure: false } },
    { name: '返回 null', options: { ensure: null } },
    { name: '抛错', options: { ensure: async () => { throw new Error('boom'); } } },
    { name: 'presentConversationQuestion 不存在', options: { ensure: topicMatch(), includePresentConversation: false } },
  ];
  for (const variant of variants) {
    const { notifier, calls } = notifierHarness(variant.options);
    await notifier.presentQuestion('session-1', WORKSPACE, { id: 'q1', questions: [] }, {});
    assert.equal(calls.presentWorkspace.length, 1, `${variant.name}: 回落工作区提问`);
    assert.equal(calls.presentWorkspace[0][0], 'session-1');
  }
});

test('the delivery queue never lets the second notice of a session overtake the topic-creating first one', async () => {
  // 队列负责「有序、节流」，所以必须证明：同一会话首条通知**先发出去** → 话题
  // 建好 → 后续通知才进话题。这里把首条发送卡在队列里，再让第二条回合的事件进来：
  // 如果 notify() 不等队列（或队列打乱同会话顺序），第二条会看不到话题锚点、走回
  // 主 feed，甚至重复建话题——那才是 bug。
  const topic = topicMatch();
  let created = false;
  const sends = [];
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  let gated = false;
  const ensureCalls = [];
  const service = {
    listWorkspaceNotificationTargets: async () => [DEFAULT_TARGET],
    listSessionSyncTargets: async () => [],
    resolveSessionOriginTarget: async () => (created ? topic : null),
    sendWorkspaceNotice: async (botId, target, text, options) => {
      sends.push({
        targetId: target.targetId,
        hasOriginTopic: Boolean(options?.originTopic),
        text,
      });
      if (!gated) {
        gated = true;
        await gate;
      }
      return { sent: true };
    },
    ensureSessionNoticeTopic: async () => {
      ensureCalls.push(created);
      created = true;
      return topic;
    },
    presentWorkspaceQuestion: async () => false,
  };
  const queue = createNotificationQueue({ minIntervalMs: 0, logger: { debug() {}, warn() {}, info() {} } });
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: { debug() {}, warn() {} },
    queue,
  });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  // 第 1 回合：turn/end 的 Promise 会一直卡到队列把这条通知发出去。
  const turnRun = (turn) => (async () => {
    await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn } }, 'other');
    await notifier.enqueue(SESSION.id, SESSION, userMessage(`第 ${turn} 回合提示词`, `rpc-${turn}`), 'im');
    await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }, 'other');
  })();
  const runs = [turnRun(1)];
  await waitFor(() => gated, 'the first notice to be in flight');
  // 首条还卡在队列里时，第 2 回合的事件才进来（真实场景：首条没发完用户又跑一回合）。
  runs.push(turnRun(2));
  assert.equal(ensureCalls.length, 1, '首条通知发出前已经合成话题');
  const firstTurn = sends.filter((entry) => entry.text.includes('本条提示词：第 1 回合提示词'));
  assert.ok(firstTurn.length >= 1, '第一条通知属于第 1 回合');
  assert.equal(firstTurn[0].targetId, DEFAULT_TARGET.targetId, '首条按工作区目标发送');
  assert.equal(firstTurn[0].hasOriginTopic, false, '首条还不知道话题锚点');
  // 给第二回合充分的机会去抢跑：只要 notifier 不等队列，这里就会多出第 2 回合的发送。
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sends.filter((entry) => entry.text.includes('本条提示词：第 2 回合提示词')).length, 0,
    '首条还没发完，第二条不能抢跑');
  assert.equal(ensureCalls.length, 1, '这段时间里没有重复合成话题');
  openGate();
  await Promise.all(runs);
  await notifier.whenIdle();
  assert.equal(sends.length, 4, '两个回合各自两个目标（工作区目标 + 话题来源）');
  const order = sends.map((entry) => (entry.text.includes('本条提示词：第 1 回合提示词') ? 1 : 2));
  assert.deepEqual(order, [1, 1, 2, 2], '第 1 回合的两条都先于第 2 回合');
  assert.deepEqual(sends.filter((entry) => entry.targetId === '__origin_notice__').map((e) => e.hasOriginTopic),
    [true, true], '话题来源的两条都带话题锚点');
  assert.equal(ensureCalls.length, 1, '只合成一次话题，后续回合复用锚点');
  await queue.close();
});
