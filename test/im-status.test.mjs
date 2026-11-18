// IM planning status: the 「当前 IM 规划状态」 block of /status and the
// assistant hub's 状态 card.
//
// The block answers "what is the IM doing right now", so the tests pin the two
// things a user actually notices: the overall phase (空闲/排队中/运行中/等回答)
// and the per-signal counts. All inputs are best-effort, so malformed values
// must degrade to zero instead of breaking the whole status reply.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BusyMessageDispatcher } from '../src/channels/shared/busy-message-dispatcher.mjs';
import {
  IM_PLANNING_PHASE,
  buildImPlanningStatus,
  imPlanningPhaseIcon,
  imPlanningPhaseText,
  imPlanningStatusLines,
  imPlanningStatusRows,
  imPlanningTaskLabel,
  imSessionStateText,
} from '../src/channels/shared/im-status.mjs';
import { runStatusCommand } from '../src/channels/shared/status-command.mjs';

const NOW = 1_700_000_000_000;

test('an empty snapshot is idle and carries zeroed counts', () => {
  const status = buildImPlanningStatus({ now: NOW });
  assert.equal(status.phase, IM_PLANNING_PHASE.IDLE);
  assert.deepEqual(status.counts, {
    queued: 0,
    running: 0,
    questions: 0,
    approvals: 0,
    waiting: 0,
    deferred: 0,
    otherRunning: 0,
  });
  assert.deepEqual(status.tasks, []);
  assert.equal(status.queuedPreview, null);
  assert.equal(status.unavailable, false);
  assert.deepEqual(imPlanningStatusLines(status), [
    '🧭 IM 规划状态：空闲',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：无',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ]);
});

test('waiting messages make the phase 排队中 and keep the earliest preview', () => {
  const status = buildImPlanningStatus({
    now: NOW,
    queued: 3,
    queuedPreview: '  帮我   看一下\n这个  ',
  });
  assert.equal(status.phase, IM_PLANNING_PHASE.QUEUED);
  assert.equal(status.counts.queued, 3);
  assert.equal(status.queuedPreview, '帮我 看一下 这个', 'whitespace folds into one line');
  const rows = imPlanningStatusRows(status);
  assert.equal(rows.find((row) => row.id === 'queued-preview').text, '下一条：帮我 看一下 这个');
});

test('a very long queue preview is truncated instead of blowing up the card', () => {
  const status = buildImPlanningStatus({ now: NOW, queuedPreview: 'x'.repeat(200) });
  assert.ok([...status.queuedPreview].length <= 41);
  assert.match(status.queuedPreview, /…$/u);
});

test('a running turn reports 运行中 with its title and elapsed time', () => {
  const status = buildImPlanningStatus({
    now: NOW,
    running: true,
    runningSince: NOW - 65_000,
    runningTitle: '修复飞书卡片',
    runningPreview: '修复状态卡',
    sessionId: 'session-abcdef1234567890',
  });
  assert.equal(status.phase, IM_PLANNING_PHASE.RUNNING);
  assert.equal(status.counts.running, 1);
  assert.equal(status.tasks.length, 1);
  assert.equal(status.tasks[0].title, '修复飞书卡片');
  assert.equal(status.tasks[0].sessionId, 'session-abcd…');
  assert.equal(status.tasks[0].elapsedMs, 65_000);
  assert.equal(status.tasks[0].elapsedText, '1 分 5 秒');
  assert.deepEqual(imPlanningStatusLines(status), [
    '🧭 IM 规划状态：运行中',
    // 绑定了会话（sessionId 非空）时，「🖥 当前会话状态」行出现在 phase 与
    // queued 行之间；本快照未提供 runningUpdatedAt，判定降级为「运行中」。
    '🖥 当前会话状态：运行中',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：修复飞书卡片（已运行 1 分 5 秒）',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ]);
});

test('without a title the task label falls back to the prompt, then the session id', () => {
  const withPreview = buildImPlanningStatus({
    now: NOW, running: true, runningSince: NOW - 1_000, runningPreview: '跑一下测试',
    sessionId: 'session-abcdef1234567890',
  });
  assert.equal(imPlanningTaskLabel(withPreview.tasks[0]), '跑一下测试');
  const bare = buildImPlanningStatus({
    now: NOW, running: true, runningSince: NOW - 1_000, sessionId: 'short',
  });
  assert.equal(imPlanningTaskLabel(bare.tasks[0]), 'short');
  assert.equal(imPlanningTaskLabel(null), '');
});

test('a running turn with an unknown start still reports 运行中 without a made-up duration', () => {
  const status = buildImPlanningStatus({ now: NOW, running: true, runningSince: null });
  assert.equal(status.phase, IM_PLANNING_PHASE.RUNNING);
  assert.equal(status.tasks[0].runningSince, null);
  assert.equal(status.tasks[0].elapsedText, null);
  assert.equal(
    imPlanningStatusLines(status).find((line) => line.startsWith('▶️')),
    '▶️ 运行中任务：当前任务',
  );
});

test('waiting for the user outranks running and queued', () => {
  const status = buildImPlanningStatus({
    now: NOW, queued: 2, running: true, runningSince: NOW - 1_000, questions: 1,
  });
  assert.equal(status.phase, IM_PLANNING_PHASE.WAITING);
  assert.equal(status.counts.waiting, 1);
  const rows = imPlanningStatusRows(status);
  assert.deepEqual(rows.map((row) => row.id), [
    'phase', 'queued', 'running', 'waiting', 'deferred',
  ]);
});

test('approvals and questions are counted together but kept apart', () => {
  const status = buildImPlanningStatus({ now: NOW, questions: 2, approvals: 1, deferred: 4 });
  assert.deepEqual(status.counts, {
    queued: 0,
    running: 0,
    questions: 2,
    approvals: 1,
    waiting: 3,
    deferred: 4,
    otherRunning: 0,
  });
  assert.match(
    imPlanningStatusLines(status).find((line) => line.startsWith('❓')),
    /等待回答：3 个（提问 2 · 审批 1）/u,
  );
});

test('other running sessions only appear when there are some', () => {
  const none = buildImPlanningStatus({ now: NOW });
  assert.equal(imPlanningStatusLines(none).some((line) => line.includes('其它运行中会话')), false);
  const some = buildImPlanningStatus({ now: NOW, otherRunning: 2 });
  assert.ok(imPlanningStatusLines(some).includes('🛰️ 其它运行中会话：2 个'));
});

test('malformed input degrades to zero instead of throwing', () => {
  const status = buildImPlanningStatus({
    now: Number.NaN,
    queued: -3,
    questions: Number.POSITIVE_INFINITY,
    approvals: '2',
    deferred: 1.8,
    otherRunning: Number.NaN,
    runningSince: 'soon',
    queuedPreview: 42,
  });
  assert.equal(status.phase, IM_PLANNING_PHASE.IDLE, 'nothing valid to report means idle');
  assert.equal(status.counts.queued, 0);
  assert.equal(status.counts.waiting, 0);
  assert.equal(status.counts.deferred, 1, 'a positive fraction floors to its integer part');
  assert.equal(status.queuedPreview, null);
});

test('a status without data renders nothing, so callers can keep their output unchanged', () => {
  assert.deepEqual(imPlanningStatusLines(null), []);
  assert.deepEqual(imPlanningStatusLines(undefined), []);
  assert.deepEqual(imPlanningStatusRows(null), []);
  assert.equal(imPlanningPhaseText('unknown'), '空闲');
  assert.deepEqual(
    [IM_PLANNING_PHASE.IDLE, IM_PLANNING_PHASE.QUEUED, IM_PLANNING_PHASE.RUNNING, IM_PLANNING_PHASE.WAITING]
      .map(imPlanningPhaseIcon),
    ['💤', '📥', '▶️', '❓'],
  );
});

test('the busy dispatcher queue snapshot is read-only and zero for a quiet conversation', () => {
  const dispatcher = new BusyMessageDispatcher();
  assert.deepEqual(dispatcher.queueSnapshot('chat'), {
    queued: 0,
    preview: null,
    runningPreview: null,
    runningSince: null,
  });
});

test('the busy dispatcher queue snapshot counts messages still waiting in one conversation', async () => {
  const dispatcher = new BusyMessageDispatcher();
  const turn = new Promise(() => {});
  const seen = new Set();
  const dispatch = (key, messageId, text) => dispatcher.dispatch({
    key,
    messageId,
    text,
    eligible: true,
    status: {},
    state: {
      sessionFor: () => 'session',
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => { seen.add(id); },
    },
    harness: { currentBusyMessageMode: () => 'queue', workspaceSession: () => null },
    acceptedMessageIds: new Map(),
    pendingInteraction: () => false,
    isQueued: () => true,
    enqueue: () => turn,
    send: async () => {},
    logger: { error() {}, warn() {} },
  });
  dispatch('chat', 'one', '  第一条   要排队 的消息 ');
  dispatch('chat', 'two', '第二条消息');
  dispatch('other-chat', 'three', '另一个会话');
  // The second message of one conversation reserves its place after the first
  // one's routing decision, so let the FIFO settle before reading the snapshot.
  await new Promise((done) => setImmediate(done));
  const snapshot = dispatcher.queueSnapshot('chat');
  assert.equal(snapshot.queued, 2);
  assert.equal(snapshot.preview, '第一条 要排队 的消息', 'the preview is the earliest waiting message');
  assert.equal(dispatcher.queueSnapshot('other-chat').queued, 1);
  assert.equal(dispatcher.queueSnapshot('quiet').queued, 0, 'no entry is created by observing');
});

test('status command appends a planning block built from a caller snapshot', async () => {
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => '/home/wings/project',
    workspaceSession: () => ({
      async models() {
        return { groups: [], failures: [], current: { provider: 'p', model: 'm' } };
      },
      async isRunning() { return true; },
    }),
    async agentPresetSettings() {
      return { agentPreset: null, agentPresetCatalog: { items: [] } };
    },
  };
  const state = { sessionFor: () => 'session-abcdef1234567890' };
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state,
    conversationKey: 'direct:chat-a',
    planning: ({ sessionId, running }) => buildImPlanningStatus({
      now: NOW,
      running,
      runningSince: NOW - 120_000,
      sessionId,
      queued: 1,
      deferred: 2,
    }),
  });
  const lines = result.message.split('\n');
  assert.ok(lines.includes('🧭 IM 规划状态：运行中'));
  assert.ok(lines.includes('▶️ 运行中任务：session-abcd…（已运行 2 分 0 秒）'));
  assert.equal(lines.includes('运行中任务：有（发送 /stop 可停止）'), false,
    'the planning block replaces the bare running line');
});

// 绑定会话的真实运行态：running 且长时间静默 → 任务行如实报「异常·疑似超时」
// 并给出静默时长，不再笼统显示「运行中」；updatedAt 缺失时降级为原行文。
test('a running turn whose session went silent reports the stale suspected-timeout state', () => {
  const status = buildImPlanningStatus({
    now: NOW,
    running: true,
    runningSince: NOW - 120_000,
    runningUpdatedAt: NOW - 30 * 60_000,
    sessionId: 'session-stale-1',
  });
  assert.deepEqual(status.tasks, [{
    sessionId: 'session-stal…',
    title: null,
    preview: null,
    runningSince: NOW - 120_000,
    elapsedMs: 120_000,
    elapsedText: '2 分 0 秒',
    state: 'stale',
    silentText: '30 分 0 秒',
  }]);
  const lines = imPlanningStatusLines(status);
  assert.ok(lines.includes('⚠️ 运行中任务：session-stal…（异常·疑似超时，已静默 30 分 0 秒）'));
  assert.equal(lines.some((line) => line.includes('已运行')), false,
    'a stale session must not be described as plainly running');
});

test('a stale session without a readable activity time degrades to the plain hint', () => {
  const status = buildImPlanningStatus({
    now: NOW,
    running: true,
    runningUpdatedAt: null,
    sessionId: 'session-stale-2',
  });
  assert.equal(status.tasks[0].state, 'running', 'missing updatedAt never invents staleness');
  assert.equal(status.tasks[0].silentText, null);
  assert.ok(imPlanningStatusLines(status).includes('▶️ 运行中任务：session-stal…'));
});

// 「🖥 当前会话状态」行的唯一判定源是快照的 sessionState 四态：asking（提问/
// 审批挂起）优先于 running/stale——等回答永远最该被看见；stale 带已静默时长；
// 未运行为 idle，且任何非 stale 态都不携带静默时长。
test('the bound session state ranks asking first, then stale with silence, running, idle', () => {
  const asking = buildImPlanningStatus({
    now: NOW,
    running: true,
    runningSince: NOW - 1_000,
    runningUpdatedAt: NOW - 30 * 60_000,
    questions: 1,
  });
  assert.equal(asking.sessionState, 'asking', 'a waiting question wins over running and stale');
  assert.equal(asking.sessionSilentText, null, 'asking never reports a silent duration');
  assert.equal(asking.phase, IM_PLANNING_PHASE.WAITING);

  const stale = buildImPlanningStatus({
    now: NOW,
    running: true,
    runningSince: NOW - 120_000,
    runningUpdatedAt: NOW - 30 * 60_000,
  });
  assert.equal(stale.sessionState, 'stale');
  assert.equal(stale.sessionSilentText, '30 分 0 秒', 'the stale state carries its silence duration');

  const running = buildImPlanningStatus({
    now: NOW, running: true, runningSince: NOW - 1_000, runningUpdatedAt: NOW - 1_000,
  });
  assert.equal(running.sessionState, 'running');
  assert.equal(running.sessionSilentText, null);

  const idle = buildImPlanningStatus({ now: NOW });
  assert.equal(idle.sessionState, 'idle');
  assert.equal(idle.sessionSilentText, null);
});

// 行集与顺序契约：绑定了会话时 session-state 行严格位于 phase 与 queued 之间；
// 未绑定（或 sessionId 非字符串）时该行整体消失，其余行序不变。
test('the session-state row sits between phase and queued only while a session is bound', () => {
  const bound = imPlanningStatusRows(buildImPlanningStatus({
    now: NOW, running: true, runningSince: NOW - 1_000, runningUpdatedAt: NOW - 1_000,
    sessionId: 'session-bound-1',
  }));
  assert.deepEqual(bound.map((row) => row.id),
    ['phase', 'session-state', 'queued', 'running', 'waiting', 'deferred']);
  assert.equal(bound[1].text, '🖥 当前会话状态：运行中');

  const unbound = imPlanningStatusRows(buildImPlanningStatus({
    now: NOW, running: true, runningSince: NOW - 1_000, sessionId: '',
  }));
  assert.deepEqual(unbound.map((row) => row.id),
    ['phase', 'queued', 'running', 'waiting', 'deferred'],
    'no bound session means no session-state row');

  const nonString = imPlanningStatusRows(buildImPlanningStatus({ now: NOW, sessionId: 42 }));
  assert.equal(nonString.some((row) => row.id === 'session-state'), false,
    'a non-string session id never binds a session-state row');
});

// imSessionStateText 是「🖥 当前会话状态」行与 QQ 助手中心共用的唯一文案源，
// 四个分支（含未知态降级）与 stale 的两条退化路径都要钉住。
test('imSessionStateText words every runtime state branch from one source', () => {
  assert.equal(imSessionStateText('asking'), '等回答');
  assert.equal(imSessionStateText('stale', { silentText: '30 分 0 秒' }), '异常·疑似超时（已静默 30 分 0 秒）');
  assert.equal(imSessionStateText('stale', {}), '异常·疑似超时', 'a missing silent duration keeps the plain warning');
  assert.equal(imSessionStateText('stale'), '异常·疑似超时');
  assert.equal(imSessionStateText('running'), '运行中');
  assert.equal(imSessionStateText('idle'), '空闲');
  assert.equal(imSessionStateText('anything-else'), '空闲', 'unknown states degrade to idle');
});

// 手工快照（旧生产者、部分构建）没有 sessionSilentText 字段时，stale 行退化为
// 不带时长的「异常·疑似超时」，绝不出第二个判定路径或凭空造时长。
test('a stale snapshot without sessionSilentText degrades to the plain suspected-timeout wording', () => {
  const lines = imPlanningStatusLines({
    phase: IM_PLANNING_PHASE.RUNNING,
    sessionId: 'session-stale-9',
    sessionState: 'stale',
    counts: {
      queued: 0, running: 1, questions: 0, approvals: 0, waiting: 0, deferred: 0, otherRunning: 0,
    },
    tasks: [],
  });
  assert.ok(lines.includes('🖥 当前会话状态：异常·疑似超时'));
  assert.equal(lines.some((line) => line.includes('已静默')), false,
    'no silent duration is invented when the snapshot carries none');
});

test('status command reports the stale bound session and its silence duration', async () => {
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => '/home/wings/project',
    workspaceSession: () => ({
      async isRunning() { return true; },
    }),
    async sessionUpdatedAt() { return NOW - 45 * 60_000; },
    async agentPresetSettings() {
      return { agentPreset: null, agentPresetCatalog: { items: [] } };
    },
  };
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: { sessionFor: () => 'session-abcdef1234567890' },
    conversationKey: 'direct:chat-a',
    now: NOW,
  });
  assert.equal(result.runtimeState, 'stale');
  assert.match(result.message, /⚠️ 绑定会话运行异常（疑似超时）：已静默 45 分 0 秒（发送 \/stop 可停止）/u);
  assert.doesNotMatch(result.message, /运行中任务：有/u);
});

test('status command hands the session activity time to the planning callback', async () => {
  let received = null;
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => '/home/wings/project',
    workspaceSession: () => ({
      async isRunning() { return true; },
    }),
    async sessionUpdatedAt() { return NOW - 45 * 60_000; },
    async agentPresetSettings() {
      return { agentPreset: null, agentPresetCatalog: { items: [] } };
    },
  };
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: { sessionFor: () => 'session-abcdef1234567890' },
    conversationKey: 'direct:chat-a',
    planning: ({ runningUpdatedAt, runtimeState }) => {
      received = { runningUpdatedAt, runtimeState };
      return buildImPlanningStatus({
        now: NOW,
        running: true,
        runningUpdatedAt,
        sessionId: 'session-abcdef1234567890',
      });
    },
  });
  assert.deepEqual(received, { runningUpdatedAt: NOW - 45 * 60_000, runtimeState: 'stale' });
  assert.ok(result.message.includes('⚠️ 运行中任务：session-abcd…（异常·疑似超时，已静默 45 分 0 秒）'));
});

test('a harness without sessionUpdatedAt keeps the legacy /status wording byte for byte', async () => {
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => '/home/wings/project',
    workspaceSession: () => ({
      async isRunning() { return true; },
    }),
    async agentPresetSettings() {
      return { agentPreset: null, agentPresetCatalog: { items: [] } };
    },
  };
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: { sessionFor: () => 'session-abcdef1234567890' },
    conversationKey: 'direct:chat-a',
  });
  assert.equal(result.runtimeState, 'running');
  assert.match(result.message, /运行中任务：有（发送 \/stop 可停止）/u);
  assert.doesNotMatch(result.message, /异常/u);
});

test('a planning provider that fails is ignored and the legacy reply is kept intact', async () => {
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => '/home/wings/project',
    workspaceSession: () => ({
      async models() {
        return { groups: [], failures: [], current: { provider: 'p', model: 'm' } };
      },
      async isRunning() { return true; },
    }),
    async agentPresetSettings() {
      return { agentPreset: null, agentPresetCatalog: { items: [] } };
    },
  };
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: { sessionFor: () => 'session-abcdef1234567890' },
    conversationKey: 'direct:chat-a',
    planning: () => { throw new Error('planning source failed'); },
  });
  assert.match(result.message, /运行中任务：有（发送 \/stop 可停止）/u);
  assert.doesNotMatch(result.message, /IM 规划状态/u);
});
