// 飞书插话回执：提交接受后表情保持 OnIt，事件流里出现 source.rpcId 匹配的
// user/message 才切 DONE；回合停止/失败时回一条说明并继续排队。

import assert from 'node:assert/strict';
import test from 'node:test';

import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';

const tick = () => new Promise((done) => setImmediate(done));
async function eventually(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.fail('condition was not met before timeout');
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture({ mode = 'steer', history = [], gate = null, accepted = true, fail = null } = {}) {
  const sent = [];
  const addedReactions = [];
  const removedReactions = [];
  const watchers = [];
  const steers = [];
  let nextRpc = 0;
  const sessions = new Map([['p2p:ou_owner', 'session-active']]);
  const historyReads = [];
  const historyEvents = [...history];
  const state = {
    hasSeen: () => false,
    markSeen: async () => {},
    sessionFor: (key) => sessions.get(key) ?? null,
    setSession: async (key, value) => sessions.set(key, value),
    clearSession: async (key) => sessions.delete(key),
  };
  const harness = {
    currentBusyMessageMode: () => mode,
    ensureRunning: async () => true,
    watchHarnessEvents: ({ signal, onSessionEvent, onReconnect } = {}) => {
      watchers.push({ onSessionEvent, onReconnect, signal });
      return Promise.resolve();
    },
    rpc: async (method) => {
      if (method === 'session.history') {
        historyReads.push(method);
        return { events: historyEvents };
      }
      return {};
    },
    workspaceSession: (id) => ({
      sessionId: id,
      sessionExists: async () => true,
      steerActiveTurn: async (text, control, options) => {
        const rpcId = `rpc-${++nextRpc}`;
        steers.push({ text, control, rpcId });
        if (fail) throw fail;
        if (gate) await gate.promise;
        if (!accepted) return false;
        options?.onAccepted?.({ accepted: true, sessionId: id, turn: 7, rpcId });
        return true;
      },
    }),
  };
  const client = {
    im: { v1: { message: {
      create: async (request) => {
        sent.push({
          chatId: request.data.receive_id,
          text: JSON.parse(request.data.content).text,
          replyTo: null,
        });
        return { code: 0, data: { message_id: `om_reply_${sent.length}` } };
      },
      reply: async (request) => {
        sent.push({
          chatId: request.path.message_id,
          text: JSON.parse(request.data.content).text,
          replyTo: request.path.message_id,
        });
        return { code: 0, data: { message_id: `om_reply_${sent.length}` } };
      },
    } } },
  };
  const channel = {
    addReaction: async (messageId, emoji) => {
      addedReactions.push({ messageId, emoji });
      return { messageId, emoji };
    },
    removeReaction: async (target) => { removedReactions.push(target); },
  };
  const bridge = new FeishuHarnessBridge({
    client,
    channel,
    harness,
    state,
    status: {
      messagesReceived: 0, messagesReplied: 0, messagesRejected: 0,
      lastMessageAt: null, lastReplyAt: null, lastRejectedAt: null, lastError: null,
      reactionsAdded: 0, reactionsRemoved: 0, reactionErrors: 0,
    },
    allowedSenderOpenIds: new Set(['ou_owner']),
    logger: { warn() {}, error() {}, info() {} },
  });
  return {
    bridge, sent, addedReactions, removedReactions, watchers, steers, historyReads,
    setHistory: (events) => { historyEvents.length = 0; historyEvents.push(...events); },
  };
}

function event(messageId, text, overrides = {}) {
  const { senderOpenId = 'ou_owner', ...messageOverrides } = overrides;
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

test('飞书：自动插话提交后保持 OnIt，消费后切 DONE', async (t) => {
  const f = fixture();
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_1', '补充一点'));
  await f.bridge.waitForIdle();

  assert.deepEqual(f.sent.map(({ text }) => text), ['已收到插话请求，正在加入当前任务队列。']);
  assert.equal(f.sent[0].replyTo, 'om_user_1', 'the receipt replies to the original message');
  assert.deepEqual(f.addedReactions, [{ messageId: 'om_user_1', emoji: 'OnIt' }],
    'the submission acknowledges with the queued reaction only');
  assert.equal(f.watchers.length, 1);

  f.watchers[0].onSessionEvent({
    sessionId: 'session-active',
    event: { type: 'user/message', seq: 3, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.addedReactions.some(({ emoji }) => emoji === 'DONE'));
  assert.deepEqual(f.removedReactions, ['om_user_1'], 'the queued reaction is removed for the done one');
  assert.equal(f.sent.length, 1, 'a consumed steer never sends a second text');
});

test('飞书：回合停止时回一条说明、表情继续排队，下一轮消费才 DONE', async (t) => {
  const f = fixture();
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_1', '补充一点'));
  await f.bridge.waitForIdle();

  f.watchers[0].onSessionEvent({
    sessionId: 'session-active',
    event: { type: 'turn/end', seq: 4, data: { turn: 7, reason: { kind: 'aborted' } } },
  });
  await eventually(() => f.sent.some(({ text }) => text.includes('本轮任务已停止')));
  assert.equal(f.sent.filter(({ text }) => text.includes('本轮任务已停止')).length, 1);
  assert.deepEqual(f.addedReactions.map(({ emoji }) => emoji), ['OnIt'],
    'a stopped turn keeps the queued reaction');

  f.watchers[0].onSessionEvent({
    sessionId: 'session-active',
    event: { type: 'user/message', seq: 9, data: { turn: 8, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.addedReactions.some(({ emoji }) => emoji === 'DONE'));
});

test('飞书：显式 /steer 只回一条提交文本，消费后才 DONE', async (t) => {
  const f = fixture();
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_2', '/steer 加一句'));
  await f.bridge.waitForIdle();

  assert.deepEqual(f.sent.map(({ text }) => text), ['已提交补充指令，Agent 会在下一步读取。']);
  assert.deepEqual(f.addedReactions.map(({ emoji }) => emoji), ['OnIt'],
    'the command reply does not settle the reaction on submit');
  assert.equal(f.steers.length, 1);

  f.watchers[0].onSessionEvent({
    sessionId: 'session-active',
    event: { type: 'user/message', seq: 5, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await eventually(() => f.addedReactions.some(({ emoji }) => emoji === 'DONE'));
  assert.equal(f.sent.length, 1);
});

test('飞书：消费事件早于登记到达时，登记后的补扫仍然切 DONE', async (t) => {
  // 接受成功的 RPC 响应与 user/message 事件没有顺序保证：事件已写进历史、
  // mux 那份在登记前被丢掉。登记后的立即补扫必须把它结算回来。
  const f = fixture({
    history: [{ event: { type: 'user/message', seq: 2, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } } }],
  });
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_race', '补充一点'));
  await eventually(() => f.addedReactions.some(({ emoji }) => emoji === 'DONE'));
  assert.deepEqual(f.removedReactions, ['om_user_race'],
    'OnIt is replaced by DONE from the post-registration history rescan');
  assert.ok(f.historyReads.length >= 1, 'the registration triggers one bounded history read');
  assert.equal(f.sent.filter(({ text }) => text.includes('本轮任务已停止')).length, 0,
    'a consumed steer never explains a stopped turn');

  // 迟到的同一事件不重复结算。
  f.watchers[0].onSessionEvent({
    sessionId: 'session-active',
    event: { type: 'user/message', seq: 2, data: { turn: 7, source: { kind: 'user', rpcId: 'rpc-1' } } },
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(f.addedReactions.filter(({ emoji }) => emoji === 'DONE').length, 1);
  assert.equal(f.removedReactions.length, 1);
});

test('飞书：提交前只发「正在加入」文字，接受后才挂 OnIt', async (t) => {
  const gate = deferred();
  const f = fixture({ gate });
  t.after(() => f.bridge.close?.());
  await tick();
  const processing = f.bridge.accept(event('om_user_gate', '补充一点'));
  await eventually(() => f.steers.length === 1);
  assert.deepEqual(f.sent.map(({ text }) => text), ['已收到插话请求，正在加入当前任务队列。']);
  assert.deepEqual(f.addedReactions, [], 'the OnIt mark must follow the accepted submission');
  gate.resolve();
  await processing;
  await eventually(() => f.addedReactions.some(({ emoji }) => emoji === 'OnIt'));
  assert.equal(f.sent.length, 1, 'acceptance adds no second text');
});

test('飞书：未接受时回落排队并补发说明，消息仍是排队表情', async (t) => {
  const f = fixture({ accepted: false });
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_fallback', '补充一点'));
  await f.bridge.waitForIdle();
  assert.deepEqual(f.sent.slice(0, 2).map(({ text }) => text), [
    '已收到插话请求，正在加入当前任务队列。',
    '插话未能加入当前任务队列，已改为排队。',
  ]);
  assert.equal(f.addedReactions[0]?.emoji, 'OnIt', 'the message stays in the queued state');
});

test('飞书：提交失败时补发可读失败原因并置 ERROR，不留 OnIt', async (t) => {
  const f = fixture({ fail: Object.assign(new Error('session archived'), { code: 'session-not-found' }) });
  t.after(() => f.bridge.close?.());
  await tick();
  await f.bridge.accept(event('om_user_fail', '补充一点'));
  await f.bridge.waitForIdle();
  assert.equal(f.sent[0].text, '已收到插话请求，正在加入当前任务队列。');
  assert.match(f.sent.at(-1).text, /^插话加入任务队列失败：.+。$/u);
  assert.match(f.sent.at(-1).text, /会话已不存在/u);
  assert.deepEqual(f.addedReactions.map(({ emoji }) => emoji), ['ERROR'],
    'a failed submission is marked as an error, never as queued');
});
