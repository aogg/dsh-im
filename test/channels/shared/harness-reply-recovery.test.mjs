import assert from 'node:assert/strict';
import test from 'node:test';

import { HarnessClient } from '../../../src/channels/shared/harness-client.mjs';

// 覆盖 harness-client.mjs 三个回复保障路径的单元测试：
// ① 方案②：抛 harness-reply-timeout 前按 promptRpcId 回查持久账本；
// ② 方案D：静默探测 fail-open（明确 false 才算停，异常退避重试）；
// ③ 方案E：轮询窗口滑出后按 beforeSeq 回翻补齐 turn 收尾事件（含预算耗尽）。
// mock 风格与 test/channels/feishu/harness-client.test.mjs 保持一致：
// 覆写 client.rpc / client.ensureRunning / client.isSessionRunning，
// 用极小的 timeoutMs 触发静默窗。session.history 按 maxMessages 区分用途：
// 1 = ask() 前的基线查询，50 = 回复轮询窗口，100 = 持久账本翻页。

const WORKSPACE = '/tmp/dsh-shared-workspace';

function turnStart(seq, turn) {
  return { event: { type: 'turn/start', seq, data: { turn } } };
}

function userMessage(seq, turn, rpcId) {
  return { event: { type: 'user/message', seq, data: { turn, source: { rpcId } } } };
}

function assistantMessage(seq, turn, text) {
  return {
    event: {
      type: 'assistant/message', seq,
      data: { turn, step: 1, message: { content: [{ type: 'text', text }] } },
    },
  };
}

function turnEnd(seq, turn, reason) {
  return { event: { type: 'turn/end', seq, data: { turn, reason } } };
}

function fillerMessage(seq, turn) {
  return assistantMessage(seq, turn, `其他会话的占位消息 ${seq}`);
}

function createAskClient(sessionId) {
  const client = new HarnessClient({
    baseUrl: 'http://127.0.0.1:3080',
    workspace: WORKSPACE,
  });
  client.ensureRunning = async () => undefined;
  const state = {
    sessionId,
    prompted: false,
    promptRpcId: null,
    historyPolls: 0,
    ledgerCalls: [],
    probeCalls: [],
  };
  const handlers = {
    // 50 条轮询窗口的返回值；默认空窗口。
    window: () => ({ events: [] }),
    // maxMessages:100 持久账本翻页的返回值；默认空账本。
    ledger: () => ({ events: [], hasMore: false }),
    // session.list 静默探测的返回值；默认明确已停。
    probe: async () => ({ items: [{ sessionId, running: false }] }),
  };
  client.rpc = async (method, payload, _timeoutMs, options) => {
    if (method === 'workspace.list') return { items: [], archivedSessionIds: [] };
    if (method === 'session.history') {
      if (!state.prompted) return { events: [] };
      if (payload.maxMessages === 50) {
        state.historyPolls += 1;
        return handlers.window();
      }
      if (payload.maxMessages === 100) {
        state.ledgerCalls.push({ beforeSeq: payload.beforeSeq });
        return handlers.ledger(payload);
      }
      return { events: [] };
    }
    if (method === 'session.prompt') {
      state.prompted = true;
      state.promptRpcId = options.rpcId;
      return {};
    }
    if (method === 'session.list') {
      state.probeCalls.push(payload);
      return handlers.probe();
    }
    throw new Error(`unexpected rpc ${method}`);
  };
  return { client, state, handlers };
}

// 方案D 的退避是真实的 5s/15s/30s sleep。仅在这些用例里把 ≥1s 的定时器
// 按 1/250 缩放（5s→20ms、15s→60ms），300ms 轮询节奏保持真实，避免套件变慢。
function scaleLongTimeouts(t) {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => (
    realSetTimeout(fn, typeof ms === 'number' && ms >= 1_000 ? Math.ceil(ms / 250) : ms, ...rest)
  ));
}

test('方案②：抛超时前回查账本查到 completed，按正常完成路径返回回复', async () => {
  const sessionId = 'session-durable-completed';
  const { client, state, handlers } = createAskClient(sessionId);
  // 50 条窗口里本 turn 迟迟没有收尾（静默超时的触发前提），只有持久账本
  // 翻页能看到 turn/end。账本 reason 用字符串形态，覆盖 #completedReplyEvents
  // 对 string / {kind} 两种 reason 的归一化分支。
  handlers.window = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
  });
  handlers.ledger = () => ({
    events: [
      turnStart(1, 1),
      userMessage(2, 1, state.promptRpcId),
      assistantMessage(3, 1, '最终结果'),
      turnEnd(4, 1, 'completed'),
    ],
    hasMore: false,
  });
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  const answer = await client.ask(sessionId, '长时间任务', { timeoutMs: 120 });

  assert.equal(answer, '最终结果');
  assert.ok(state.ledgerCalls.length >= 1, '抛超时前必须回查过一次持久账本');
  assert.equal(state.ledgerCalls[0].beforeSeq, undefined, '回查从最新事件向前翻第一页');
  assert.equal(state.probeCalls.length, 1, '探测明确返回已停后才进入终局核对');
});

test('方案②：账本里 turn 仍未结束（无 turn/end）→ 维持 harness-reply-timeout', async () => {
  const sessionId = 'session-durable-still-running';
  const { client, state, handlers } = createAskClient(sessionId);
  const ledger = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
    hasMore: false,
  });
  handlers.window = ledger;
  handlers.ledger = ledger;
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.consecutiveProbeFailures, 0);
      assert.equal(error?.details?.turn, 1);
      return true;
    },
  );
  assert.ok(state.ledgerCalls.length >= 1);
});

test('方案②：账本里 turn/end 非 completed（aborted）→ 不误报完成，照旧超时', async () => {
  const sessionId = 'session-durable-aborted';
  const { client, state, handlers } = createAskClient(sessionId);
  // 窗口里看不到中止事件（保持轮询不提前结束），只有账本翻页能看到。
  handlers.window = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
  });
  handlers.ledger = () => ({
    events: [
      turnStart(1, 1),
      userMessage(2, 1, state.promptRpcId),
      turnEnd(3, 1, { kind: 'aborted' }),
    ],
    hasMore: false,
  });
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.notEqual(error?.code, 'turn-aborted');
      return true;
    },
  );
});

test('方案②：账本回查翻页抛异常 → 仅告警，定性不变仍抛超时', async (t) => {
  const sessionId = 'session-durable-ledger-error';
  const warn = t.mock.method(console, 'warn', () => {});
  const { client, state, handlers } = createAskClient(sessionId);
  handlers.window = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
  });
  handlers.ledger = async () => {
    throw new Error('账本暂不可用');
  };
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.promptRpcId, state.promptRpcId);
      return true;
    },
  );
  assert.ok(
    warn.mock.calls.some((call) => call.arguments.join(' ').includes('final completed-turn check')),
    '回查失败必须只留下告警日志',
  );
});

test('方案D：探测明确返回 false → 立即按已停超时，consecutiveProbeFailures=0', async () => {
  const sessionId = 'session-probe-explicit-false';
  const { client, state, handlers } = createAskClient(sessionId);
  client.isSessionRunning = async (id, options) => {
    state.probeCalls.push([id, options]);
    return false;
  };
  const ledger = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
    hasMore: false,
  });
  handlers.window = ledger;
  handlers.ledger = ledger;

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.consecutiveProbeFailures, 0);
      return true;
    },
  );
  assert.equal(state.probeCalls.length, 1, '明确已停时不得退避重试');
});

test('方案D：探测异常连续 2 次退避重试后恢复 true → 不超时，按完成收尾', async (t) => {
  scaleLongTimeouts(t);
  const sessionId = 'session-probe-recovers';
  const { client, state, handlers } = createAskClient(sessionId);
  const ledgerEvents = [];
  handlers.window = () => {
    if (ledgerEvents.length === 0) {
      ledgerEvents.push(turnStart(1, 1), userMessage(2, 1, state.promptRpcId));
    }
    return { events: ledgerEvents };
  };
  handlers.ledger = () => ({ events: ledgerEvents, hasMore: false });
  let probes = 0;
  client.isSessionRunning = async () => {
    probes += 1;
    if (probes <= 2) throw new Error('probe unavailable');
    // 恢复即补齐收尾事件：下一条 300ms 轮询走正常完成分支，而不是超时。
    // 连续异常 2 次（< HARNESS_PROBE_FAILURE_LIMIT）先后吃满 5s/15s 两档
    // 退避（mock 按 1/250 缩放），恢复后照常继续等回复。
    ledgerEvents.push(
      assistantMessage(3, 1, '恢复后完成'),
      turnEnd(4, 1, { kind: 'completed' }),
    );
    return true;
  };

  const answer = await client.ask(sessionId, '长时间任务', { timeoutMs: 120 });

  assert.equal(answer, '恢复后完成');
  assert.equal(probes, 3, '前 2 次异常退避重试，第 3 次恢复即继续');
});

test('方案D：探测连续异常 3 次 → 按已停超时，consecutiveProbeFailures=3', async (t) => {
  scaleLongTimeouts(t);
  const sessionId = 'session-probe-keeps-failing';
  const { client, state, handlers } = createAskClient(sessionId);
  const ledger = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
    hasMore: false,
  });
  handlers.window = ledger;
  handlers.ledger = ledger;
  let probes = 0;
  client.isSessionRunning = async () => {
    probes += 1;
    throw new Error('probe unavailable');
  };

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.consecutiveProbeFailures, 3);
      return true;
    },
  );
  assert.equal(probes, 3, '连续失败达到上限后不得继续探测');
});

test('方案E：turn 事件滑出窗口且 hasMore → 回翻补齐 turn/end 正常收尾', async () => {
  const sessionId = 'session-window-slide-recovered';
  const { client, state, handlers } = createAskClient(sessionId);
  const fillers = [];
  for (let seq = 3; seq <= 62; seq += 1) fillers.push(fillerMessage(seq, 99));
  let polls = 0;
  handlers.window = () => {
    polls += 1;
    if (polls === 1) {
      return { events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)] };
    }
    // 本 turn 的事件已被挤出 50 条窗口，只剩其他 turn 的消息，账本还有更早事件。
    return { events: fillers, hasMore: true };
  };
  handlers.ledger = () => ({
    events: [
      turnStart(1, 1),
      userMessage(2, 1, state.promptRpcId),
      ...fillers,
      assistantMessage(63, 1, '窗口外完成'),
      turnEnd(64, 1, { kind: 'completed' }),
    ],
    hasMore: false,
  });

  const answer = await client.ask(sessionId, '长时间任务', { timeoutMs: 120 });

  assert.equal(answer, '窗口外完成');
  assert.ok(state.ledgerCalls.length >= 1, '窗口滑出后必须触发过一次账本回翻');
  assert.equal(state.probeCalls.length, 0, '回翻补齐后应在静默超时判定之前正常收尾');
});

test('方案E：回翻查不到 turn 收尾 → 返回空、维持原轮询直到超时', async () => {
  const sessionId = 'session-window-slide-incomplete';
  const { client, state, handlers } = createAskClient(sessionId);
  const fillers = [];
  for (let seq = 3; seq <= 62; seq += 1) fillers.push(fillerMessage(seq, 99));
  let polls = 0;
  handlers.window = () => {
    polls += 1;
    if (polls === 1) {
      return { events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)] };
    }
    return { events: fillers, hasMore: true };
  };
  // 账本里本 turn 只有开始没有结束：回翻无法证明收尾，必须维持原轮询。
  handlers.ledger = () => ({
    events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)],
    hasMore: false,
  });
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.turn, 1);
      assert.equal(error?.details?.consecutiveProbeFailures, 0);
      return true;
    },
  );
  assert.ok(state.ledgerCalls.length >= 2, '窗口滑出回翻至少尝试一次，② 终局核对再次翻页');
});

test('方案E：回翻 20 页预算耗尽仍查不到本 turn → 返回空、维持原轮询直到超时', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const sessionId = 'session-window-slide-budget';
  const { client, state, handlers } = createAskClient(sessionId);
  const fillers = [];
  for (let seq = 3; seq <= 62; seq += 1) fillers.push(fillerMessage(seq, 99));
  let polls = 0;
  handlers.window = () => {
    polls += 1;
    if (polls === 1) {
      return { events: [turnStart(1, 1), userMessage(2, 1, state.promptRpcId)] };
    }
    return { events: fillers, hasMore: true };
  };
  // 账本里只有 seq 1001..3000 的其他 turn 占位事件，永远 hasMore:true：
  // 本 turn 的痕迹一页都看不到，回翻必须耗尽 20 页预算后放弃。
  handlers.ledger = ({ beforeSeq } = {}) => {
    const top = beforeSeq ?? 3000;
    const events = [];
    for (let seq = Math.max(1001, top - 99); seq <= top; seq += 1) {
      events.push(fillerMessage(seq, 99));
    }
    return { events, hasMore: true };
  };
  handlers.probe = async () => ({ items: [{ sessionId, running: false }] });

  await assert.rejects(
    client.ask(sessionId, '长时间任务', { timeoutMs: 120 }),
    (error) => {
      assert.equal(error?.code, 'harness-reply-timeout');
      assert.equal(error?.details?.consecutiveProbeFailures, 0);
      return true;
    },
  );
  // 节奏确定：窗口滑出后 E 触发两次（第 2、3 次轮询，触发先于静默判定），
  // 每次打满 20 页；静默到期后 ② 终局核对再打满 20 页。合计 60 次。
  assert.equal(state.ledgerCalls.length, 60, 'E 回翻与 ② 终局核对各自吃满 20 页预算');
  assert.equal(state.ledgerCalls[0].beforeSeq, undefined, '每轮回翻都从最新事件向前翻第一页');
  assert.equal(state.ledgerCalls[1].beforeSeq, 2901, '第二页按第一页最旧 seq 继续');
  assert.equal(state.probeCalls.length, 1, '预算耗尽不改变超时定性，仍按已停收敛');
  assert.equal(
    warn.mock.calls.some((call) => call.arguments.join(' ').includes('final completed-turn check')),
    false,
    '预算耗尽是正常返回空数组，不是回查异常，不应留下告警',
  );
});
