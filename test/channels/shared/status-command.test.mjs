import assert from 'node:assert/strict';
import test from 'node:test';

import { getImHostLanguage, setImHostLanguage } from '../../../src/channels/shared/i18n.mjs';
import {
  STATUS_FIELD_TIMEOUT_MS,
  runStatusCommand,
} from '../../../src/channels/shared/status-command.mjs';
import {
  createTextBridgeStatus,
  TextHarnessBridge,
} from '../../../src/channels/shared/text-harness-bridge.mjs';

const SESSION_ID = 'session-abcdef1234567890';
const WORKSPACE = '/home/wings/project';

function stateWithSession(sessionId) {
  const sessions = new Map();
  if (sessionId) sessions.set('direct:chat-a', sessionId);
  const seen = new Set();
  return {
    sessionFor(key) { return sessions.get(key) ?? null; },
    async setSession(key, value) { sessions.set(key, value); },
    async clearSession(key) { sessions.delete(key); },
    hasSeen(messageId) { return seen.has(messageId); },
    async markSeen(messageId) { seen.add(messageId); },
    async unmarkSeen(messageId) { return seen.delete(messageId); },
  };
}

function harnessFixture({
  sessionId = SESSION_ID,
  session = {},
  workspace = WORKSPACE,
  settings = {
    agentPreset: 'marketing-jeep',
    agentPresetCatalog: { items: [{ id: 'marketing-jeep', label: '营销预设' }] },
  },
} = {}) {
  const fullSession = sessionId
    ? {
        async sessionExists() { return true; },
        async models() {
          return {
            groups: [],
            failures: [],
            current: {
              provider: 'deepseek-official',
              model: 'deepseek-v4-pro',
              reasoningEffort: 'high',
            },
          };
        },
        async isRunning() { return true; },
        ...session,
      }
    : null;
  return {
    async ensureRunning() {},
    currentWorkspace: () => workspace,
    currentConversationWorkspace: () => workspace,
    workspaceSession: (id) => (sessionId && id === sessionId ? fullSession : null),
    agentPresetSettings: async () => settings,
  };
}

function bridgeFor({ harness, state, bot }) {
  return new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram' },
    bot,
    harness,
    state,
    logger: { warn() {}, error() {} },
  });
}

function statusMessage(messageId) {
  return {
    messageId,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    content: '/status',
    addressed: true,
    replyTarget: { id: 'target-status' },
  };
}

async function askStatus({ harness, state }) {
  const sent = [];
  const bridge = bridgeFor({
    harness,
    state,
    bot: {
      async sendText(target, text) { sent.push({ target, text }); },
    },
  });
  await bridge.accept(statusMessage('status-message-1'));
  assert.equal(sent.length, 1, 'one /status message, not several');
  return sent[0].text;
}

test('status reports connection, workspace, session, model, preset and a running task', async () => {
  const text = await askStatus({
    harness: harnessFixture(),
    state: stateWithSession(SESSION_ID),
  });
  assert.deepEqual(text.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：session-abcd…',
    '当前模型：deepseek-official/deepseek-v4-pro',
    'Agent Preset（预设）：营销预设（marketing-jeep）',
    '🧭 IM 规划状态：运行中',
    '🖥 当前会话状态：运行中',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：session-abcd…（已运行 0 秒）',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ]);
});

test('status stays one readable message when the chat has no session or task', async () => {
  const text = await askStatus({
    harness: harnessFixture({
      sessionId: null,
      settings: { agentPreset: null, agentPresetCatalog: { items: [] } },
    }),
    state: stateWithSession(null),
  });
  assert.deepEqual(text.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：未绑定（发送消息后自动创建）',
    '当前模型：暂无（创建会话后显示）',
    'Agent Preset（预设）：跟随 Host 默认',
    '🧭 IM 规划状态：空闲',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：无',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ]);
  assert.match(text, /运行中任务：无/, 'the plan block reports an idle task rather than omitting it');
});

test('a failing status field degrades independently instead of failing the command', async () => {
  const broken = {
    async models() { throw new Error('models rpc failed'); },
    async isRunning() { throw new Error('run-state rpc failed'); },
  };
  const harness = harnessFixture({ session: broken });
  harness.agentPresetSettings = async () => {
    throw new Error('preset rpc failed');
  };
  const text = await askStatus({ harness, state: stateWithSession(SESSION_ID) });
  assert.deepEqual(text.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：session-abcd…',
    '🧭 IM 规划状态：空闲',
    // isRunning 读取失败按未运行判定、活动时间缺省降级为二态：绑定会话仍在，
    // 因此该行以「空闲」如实出现（行本身不因单次读取失败而消失）。
    '🖥 当前会话状态：空闲',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：无',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ]);
});

test('status localizes every added line', async (t) => {
  const previous = getImHostLanguage();
  t.after(() => setImHostLanguage(previous));
  setImHostLanguage('en');
  const text = await askStatus({
    harness: harnessFixture({
      settings: {
        agentPreset: 'marketing-jeep',
        agentPresetCatalog: { items: [{ id: 'marketing-jeep', label: 'Marketing Preset' }] },
      },
    }),
    state: stateWithSession(SESSION_ID),
  });
  assert.deepEqual(text.split('\n'), [
    'The Telegram bot is connected to DeepSeek Harness and working normally.',
    `Workspace: ${WORKSPACE}`,
    'Session: session-abcd…',
    'Current model: deepseek-official/deepseek-v4-pro',
    'Agent Preset: Marketing Preset（marketing-jeep）',
    '🧭 IM planning: Running',
    '🖥 Current session state: Running',
    '📥 Queued messages: 0',
    '▶️ Running task: session-abcd… (0s elapsed)',
    '❓ Waiting for you: 0 (questions 0 · approvals 0)',
    '📤 Results pending delivery: 0',
  ]);
});


test('a stuck Host cannot hold /status open: optional reads are bounded', async () => {
  assert.ok(Number.isSafeInteger(STATUS_FIELD_TIMEOUT_MS) && STATUS_FIELD_TIMEOUT_MS > 0
    && STATUS_FIELD_TIMEOUT_MS <= 5_000, 'the shared field timeout stays short');
  // Cooperative reader: it honours the abort signal the status command passes.
  const never = (options) => new Promise((_, reject) => {
    options?.signal?.addEventListener(
      'abort',
      () => reject(options.signal.reason ?? new Error('aborted')),
      { once: true },
    );
  });
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => WORKSPACE,
    currentConversationWorkspace: () => WORKSPACE,
    workspaceSession: () => ({ sessionExists: async () => true, models: never, isRunning: never }),
    agentPresetSettings: never,
  };
  let timer;
  let result;
  try {
    result = await Promise.race([
      runStatusCommand({
        descriptor: { label: 'Telegram' },
        harness,
        state: stateWithSession(SESSION_ID),
        conversationKey: 'direct:chat-a',
        fieldTimeoutMs: 20,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('/status did not return within the field timeout')), 1_500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(result.message.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：session-abcd…',
  ], 'timed-out fields are omitted, the connection line still arrives');
});

test('text channels without workspace or preset APIs (iMessage/Email) still answer /status', async () => {
  const sent = [];
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'imessage', label: 'iMessage' },
    bot: { async sendText(target, text) { sent.push(text); } },
    harness: { async ensureRunning() {} },
    state: stateWithSession(null),
    logger: { warn() {}, error() {} },
  });
  await bridge.accept({
    messageId: 'status-minimal-channel',
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    content: '/status',
    addressed: true,
    replyTarget: { id: 'target-status' },
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].split('\n'), [
    'iMessage机器人与 DeepSeek Harness 连接正常。',
    '绑定会话：未绑定（发送消息后自动创建）',
    '当前模型：暂无（创建会话后显示）',
    '🧭 IM 规划状态：空闲',
    '📥 排队消息：0 条',
    '▶️ 运行中任务：无',
    '❓ 等待回答：0 个（提问 0 · 审批 0）',
    '📤 待推送结果：0 条',
  ], 'missing optional harness APIs degrade to the connection + binding lines');
});

// Regression: the real Host preset chain (`agentPresetSettings()` →
// `createBotWorkspaceScope`) reads the preset directory BEFORE it re-checks the
// abort signal, so a stuck directory read never observes the status deadline.
// A signal-only timeout therefore still held the whole reply open. The deadline
// must be enforced by the status command itself.
test('a Host read that ignores the abort signal still cannot hold /status open', async () => {
  const ignoresSignal = () => new Promise(() => {});
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => WORKSPACE,
    currentConversationWorkspace: () => WORKSPACE,
    workspaceSession: () => ({
      sessionExists: async () => true,
      models: ignoresSignal,
      isRunning: ignoresSignal,
    }),
    agentPresetSettings: ignoresSignal,
  };
  const startedAt = Date.now();
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: stateWithSession(SESSION_ID),
    conversationKey: 'direct:chat-a',
    fieldTimeoutMs: 50,
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1_000, `the deadline must hold without cooperation, took ${elapsed} ms`);
  assert.deepEqual(result.message.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：session-abcd…',
  ], 'reads that never settle are omitted, the connection line still arrives');
});

test('an uncooperative /status field still resolves the same reply twice is impossible', async () => {
  const ignoresSignal = () => new Promise(() => {});
  const harness = {
    async ensureRunning() {},
    currentWorkspace: () => WORKSPACE,
    currentConversationWorkspace: () => WORKSPACE,
    workspaceSession: () => ({
      sessionExists: async () => true,
      models: ignoresSignal,
      isRunning: async () => true,
    }),
    agentPresetSettings: ignoresSignal,
  };
  const first = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: stateWithSession(SESSION_ID),
    conversationKey: 'direct:chat-a',
    fieldTimeoutMs: 30,
  });
  const second = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: stateWithSession(SESSION_ID),
    conversationKey: 'direct:chat-a',
    fieldTimeoutMs: 30,
  });
  assert.equal(first.message, second.message);
  assert.match(first.message, /运行中任务：有/, 'a cooperating read still lands');
  assert.doesNotMatch(first.message, /当前模型/);
});

// 「🖥 当前会话状态」行（/status 集成）：绑定会话时该行出现在 phase 与 queued
// 行之间，四态文案与规划快照共用同一判定源；not-running 报空闲、活动时间静默
// 超阈值报异常（含已静默时长）。
test('/status inserts the session state row between phase and queue while a session is bound', async () => {
  const freshUpdatedAt = Date.now() - 1_000;
  const runningHarness = harnessFixture();
  runningHarness.sessionUpdatedAt = async () => freshUpdatedAt;
  const runningText = await askStatus({ harness: runningHarness, state: stateWithSession(SESSION_ID) });
  const runningLines = runningText.split('\n');
  assert.ok(runningLines.includes('🖥 当前会话状态：运行中'));
  assert.ok(
    runningLines.indexOf('🧭 IM 规划状态：运行中') < runningLines.indexOf('🖥 当前会话状态：运行中')
    && runningLines.indexOf('🖥 当前会话状态：运行中') < runningLines.indexOf('📥 排队消息：0 条'),
    'the row sits exactly between the phase row and the queued row',
  );

  const idleHarness = harnessFixture({ session: { async isRunning() { return false; } } });
  idleHarness.sessionUpdatedAt = async () => freshUpdatedAt;
  const idleText = await askStatus({ harness: idleHarness, state: stateWithSession(SESSION_ID) });
  assert.ok(idleText.split('\n').includes('🖥 当前会话状态：空闲'),
    'not running reports idle even with a fresh activity time');

  const staleHarness = harnessFixture();
  staleHarness.sessionUpdatedAt = async () => Date.now() - 30 * 60_000;
  const staleText = await askStatus({ harness: staleHarness, state: stateWithSession(SESSION_ID) });
  assert.match(staleText, /🖥 当前会话状态：异常·疑似超时（已静默 30 分 \d+ 秒）/u,
    'a silent bound session is reported as a suspected timeout with its silence duration');
});

test('/status omits the session state row when no session is bound', async () => {
  const text = await askStatus({
    harness: harnessFixture({ sessionId: null }),
    state: stateWithSession(null),
  });
  assert.doesNotMatch(text, /当前会话状态/u,
    'the row never appears without a bound session');
  assert.match(text, /绑定会话：未绑定（发送消息后自动创建）/, 'the binding line still reports the absence');
});

// 既有约定：不传 planning（快照源缺失/降级）时输出逐字节保持旧行为——绑定会话
// 也绝不出现「🖥 当前会话状态」行，fallback 三行的口径不变。
test('without a planning snapshot the bound-session reply keeps the legacy wording byte for byte', async () => {
  const harness = harnessFixture();
  harness.sessionUpdatedAt = async () => Date.now() - 1_000;
  const result = await runStatusCommand({
    descriptor: { label: 'Telegram' },
    harness,
    state: stateWithSession(SESSION_ID),
    conversationKey: 'direct:chat-a',
  });
  assert.deepEqual(result.message.split('\n'), [
    'Telegram机器人与 DeepSeek Harness 连接正常。',
    `工作区：${WORKSPACE}`,
    '绑定会话：session-abcd…',
    '当前模型：deepseek-official/deepseek-v4-pro',
    'Agent Preset（预设）：营销预设（marketing-jeep）',
    '运行中任务：有（发送 /stop 可停止）',
  ], 'no planning block means no session-state row: exactly the legacy lines');
  assert.doesNotMatch(result.message, /当前会话状态/u);
});
