import assert from 'node:assert/strict';
import test from 'node:test';
import { QqHarnessBridge } from '../../../src/channels/qq/qq-bridge.mjs';
import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';
import { WeixinHarnessBridge } from '../../../src/channels/weixin/weixin-bridge.mjs';
import { WecomHarnessBridge } from '../../../src/channels/wecom/wecom-bridge.mjs';
import { WecomAppBridge } from '../../../src/channels/wecom-app/wecom-app-bridge.mjs';
import { DingtalkHarnessBridge } from '../../../src/channels/dingtalk/dingtalk-bridge.mjs';

const shared = Object.fromEntries(await Promise.all([
  ['slack', 'Slack'], ['telegram', 'Telegram'], ['discord', 'Discord'],
  ['whatsapp', 'Whatsapp'], ['imessage', 'IMessage'], ['email', 'Email'], ['matrix', 'Matrix'],
].map(async ([channel, name]) => [channel,
  (await import(`../../../src/channels/${channel}/${channel}-bridge.mjs`))[`${name}HarnessBridge`]])));
const channels = [...Object.keys(shared), 'qq', 'feishu', 'weixin', 'wecom', 'wecom-app', 'dingtalk'];
const logger = { info() {}, warn() {}, error() {} };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
async function eventually(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.fail('expected bridge action was not reached');
}
function fixture(channel, { mode = 'queue', canCommand = true } = {}) {
  const sessions = new Map();
  const seen = new Set();
  const asks = [];
  const steers = [];
  const replies = [];
  const active = new Map();
  const status = { messagesReceived: 0, messagesReplied: 0, messagesRejected: 0 };
  const first = deferred();
  let createdSessions = 0;
  let failSteer = false;
  let refuseSteer = false;
  let failReceipt = false;
  const state = {
    sessionFor: (key) => sessions.get(key),
    setSession: async (key, id) => { sessions.set(key, id); },
    clearSession: async (key) => { sessions.delete(key); },
    hasSeen: (id) => seen.has(id), markSeen: async (id) => { seen.add(id); },
    unmarkSeen: async (id) => seen.delete(id), pendingSenders: () => [],
    pendingSessionTitles: new Map(),
    setPendingSessionTitle: async (key, title) => { state.pendingSessionTitles.set(key, title); },
    pendingSessionTitle: (key) => state.pendingSessionTitles.get(key) ?? null,
    clearPendingSessionTitle: async (key) => { state.pendingSessionTitles.delete(key); },
  };
  const harness = {
    currentBusyMessageMode: () => mode,
    ensureRunning: async () => {}, currentWorkspace: () => null,
    createSession: async () => `session-${++createdSessions}`,
    sessionExists: async () => true, hasActiveTurn: async () => active.size > 0,
    isSessionRunning: async () => active.size > 0,
    workspaceSession: (id) => ({
      sessionExists: async () => true,
      hasActiveTurn: async () => active.has(id),
      isRunning: async () => active.has(id),
      ask: async (text, options) => {
        asks.push({ id, text, options });
        active.set(id, options.control);
        if (asks.length === 1) await first.promise;
        active.delete(id);
        return 'answer';
      },
      steerActiveTurn: async (text, control) => {
        const owner = active.get(id);
        if (!owner || owner.owner !== control.owner || owner.key !== control.key || refuseSteer) return false;
        steers.push({ id, text, control });
        if (failSteer) throw new Error('submission result uncertain');
        return true;
      },
    }),
  };
  const sendText = async (...args) => {
    const serialized = JSON.stringify(args);
    if (failReceipt && serialized.includes('已提交补充指令')) throw new Error('receipt failed');
    replies.push(serialized);
    return { messageId: 'reply', message_id: 'reply', id: 'reply' };
  };
  const scope = { mode: 'open', open: { defaultCanExecuteCommands: canCommand, commandPermissionOverrides: [] }, allowlist: { users: [] } };
  const accessPolicy = { getSettings: () => ({ direct: scope, group: scope }) };
  const contextEnhancement = { botId: 'test-bot', getSettings: () => ({
    direct: { enabled: true, fields: ['channel', 'senderId'], guidance: '' },
    group: { enabled: true, fields: ['channel', 'senderId'], guidance: '' },
  }) };
  const options = { harness, state, status, logger, accessPolicy, contextEnhancement };
  let bridge;
  if (shared[channel]) bridge = new shared[channel]({ ...options, bot: { sendText } });
  if (channel === 'qq') bridge = new QqHarnessBridge({ ...options, ownerUserOpenid: '*', bot: { sendText } });
  if (channel === 'weixin') bridge = new WeixinHarnessBridge({ ...options, ownerUserId: 'actor',
    baseUrl: 'https://ilinkai.weixin.qq.com', token: 'fixture', api: { sendText,
      inboundImages: () => [], inboundFiles: () => [] } });
  if (channel === 'wecom') bridge = new WecomHarnessBridge({ ...options,
    client: { sendMessage: sendText, replyStream: sendText }, generateStreamId: () => 'stream' });
  if (channel === 'wecom-app') bridge = new WecomAppBridge({ ...options, api: { sendText } });
  if (channel === 'dingtalk') bridge = new DingtalkHarnessBridge({ ...options,
    clientId: 'fixture', clientSecret: 'fixture', api: { sendText } });
  if (channel === 'feishu') bridge = new FeishuHarnessBridge({ ...options,
    allowedSenderOpenIds: new Set(['*']), interactionCards: false, mentionTopicReply: false,
    channel: {}, client: { im: { v1: { message: { create: async (request) => {
      await sendText(request); return { code: 0, data: { message_id: 'reply' } };
    } } } } } });
  function message(id, text, { actor = 'actor', group = false } = {}) {
    if (shared[channel]) return { messageId: id, content: text, senderId: actor, kind: group ? 'group' : 'direct',
      conversationId: 'chat', addressed: true, plainText: true, replyTarget: { id } };
    if (channel === 'qq') return { messageId: id, content: text, senderId: actor, kind: group ? 'group' : 'c2c',
      rawEventType: group ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE', groupOpenid: 'chat',
      replyTarget: { scope: group ? 'group' : 'c2c', targetId: group ? 'chat' : actor, msgId: id } };
    if (channel === 'weixin') return { message_id: id, message_type: 1, from_user_id: actor, context_token: 'context',
      item_list: [{ type: 1, text_item: { text } }] };
    if (channel === 'wecom') return { headers: { req_id: id }, body: { msgid: id, from: { userid: actor },
      chattype: group ? 'group' : 'single', chatid: 'chat', msgtype: 'text', text: { content: text } } };
    if (channel === 'wecom-app') return { msgid: id, from: { userid: actor }, msgtype: 'text', text: { content: text } };
    if (channel === 'dingtalk') return { msgId: id, msgtype: 'text', text: { content: text }, senderStaffId: actor,
      conversationType: group ? '2' : '1', conversationId: 'chat', isInAtList: true,
      sessionWebhook: 'https://oapi.dingtalk.com/robot/reply?ticket=test' };
    return { sender: { sender_type: 'user', sender_id: { open_id: actor } }, message: {
      message_id: id, message_type: 'text', chat_type: group ? 'group' : 'p2p', chat_id: 'chat',
      content: JSON.stringify({ text }), mentions: group ? [{ key: '@bot', id: { open_id: 'bot' } }] : [],
    } };
  }
  return { bridge, harness, state, sessions, asks, steers, replies, status, first, created: () => createdSessions, message,
    mode: (value) => { mode = value; }, failSteer: () => { failSteer = true; },
    refuseSteer: () => { refuseSteer = true; }, failReceipt: () => { failReceipt = true; } };
}

for (const channel of channels) {
  test(`${channel}: live steering retains sender, skips queue, deduplicates and preserves commands`, async (t) => {
    const f = fixture(channel, { mode: 'steer' });
    t.after(() => f.first.resolve());
    const group = !['weixin', 'wecom-app'].includes(channel);
    const first = f.bridge.accept(f.message('one', 'long task', { group }));
    await eventually(() => f.asks.length === 1);
    const correction = f.message('two', 'correct the task', { group, actor: group ? 'second-actor' : 'actor' });
    await f.bridge.accept(correction);
    await f.bridge.accept(correction);
    assert.equal(f.asks.length, 1);
    assert.equal(f.steers.length, 1);
    assert.match(f.steers[0].text, /correct the task/);
    assert.match(f.steers[0].text, new RegExp(`"senderId":"${group ? 'second-actor' : 'actor'}"`));
    assert.ok(f.replies.some((text) => text.includes('已提交补充指令')));
    await f.bridge.accept(f.message('version', '/version', { group }));
    assert.equal(f.steers.length, 1);
    await f.bridge.accept(f.message('clear', '/clear', { group }));
    assert.equal(f.steers.length, 1, '/clear remains a local command in steer mode');
    assert.equal(f.asks.length, 1);
    assert.ok(f.replies.some((text) => text.includes('当前会话正在生成回复或等待交互')));
    await f.bridge.accept(f.message('unknown', '/unknown user text', { group }));
    assert.equal(f.steers.length, 2);
    f.first.resolve();
    await first;
    await f.bridge.waitForIdle();
    assert.equal(f.asks.length, 1);
    assert.equal(f.status.messagesReceived, 5);
  });
  test(`${channel}: queue is default, mode changes leave queued input intact, manual steer still works`, async (t) => {
    const f = fixture(channel);
    t.after(() => f.first.resolve());
    const first = f.bridge.accept(f.message('one', 'long task'));
    await eventually(() => f.asks.length === 1);
    const queued = f.bridge.accept(f.message('two', 'next task'));
    await eventually(() => f.replies.some((text) => text.includes('已排队')));
    assert.equal(f.asks.length, 1);
    assert.equal(f.steers.length, 0);
    await f.bridge.accept(f.message('manual', '/steer correction'));
    assert.equal(f.steers.length, 1);
    f.mode('steer');
    await f.bridge.accept(f.message('three', 'automatic correction'));
    assert.equal(f.steers.length, 2);
    f.first.resolve();
    await Promise.all([first, queued]);
    assert.equal(f.asks.length, 2);
    assert.match(f.asks[1].text, /next task/);
  });
  test(`${channel}: ordinary chat permission cannot gain steer control`, async (t) => {
    const f = fixture(channel, { mode: 'steer', canCommand: false });
    t.after(() => f.first.resolve());
    const first = f.bridge.accept(f.message('one', 'long task'));
    await eventually(() => f.asks.length === 1);
    const next = f.bridge.accept(f.message('two', 'ordinary followup'));
    await eventually(() => f.replies.some((text) => text.includes('已排队')));
    assert.equal(f.steers.length, 0);
    f.first.resolve();
    await Promise.all([first, next]);
    assert.equal(f.asks.length, 2);
  });
  test(`${channel}: /new while busy unbinds immediately, stages the title and leaves the turn alone`, async (t) => {
    const f = fixture(channel);
    t.after(() => f.first.resolve());
    const first = f.bridge.accept(f.message('one', 'long task'));
    await eventually(() => f.asks.length === 1);
    const key = [...f.sessions.keys()][0];
    assert.ok(key, 'the running turn has bound a session');
    const reply = f.bridge.accept(f.message('newcmd', '/new 标题'));
    await reply;
    assert.equal(f.sessions.get(key), undefined, 'the binding clears at once, not after the turn');
    assert.equal(f.state.pendingSessionTitles.get(key), '标题');
    assert.ok(f.replies.some((text) => text.includes('旧会话的任务仍在继续运行，结果会回到旧会话')),
      'the busy receipt explains where the old result lands');
    assert.ok(f.replies.some((text) => text.includes('下一条消息创建的新会话将使用标题「标题」')),
      'the staged title is announced');
    assert.ok(!f.replies.some((text) => text.includes('已排队')), '/new must not join the queue');
    assert.equal(f.asks.length, 1, 'the running turn is not interrupted');
    assert.equal(f.steers.length, 0);
    f.first.resolve();
    await first;
    await f.bridge.waitForIdle();
    assert.equal(f.asks.length, 1, 'no extra turn was started by /new');
    // The next message after the old turn starts the new session.
    const next = f.bridge.accept(f.message('after-new', '新话题问题'));
    await next;
    assert.equal(f.asks.length, 2);
    assert.notEqual(f.asks[1].id, f.asks[0].id, 'the follow-up runs on a fresh session');
    assert.equal(f.created(), 2, 'a second session was created for the new topic');
    assert.equal(f.state.pendingSessionTitles.get(key), undefined, 'the staged title was consumed');
  });
  test(`${channel}: /new still refuses while a question or approval waits`, async (t) => {
    const f = fixture(channel);
    t.after(() => f.first.resolve());
    const answered = deferred();
    const originalAsk = f.harness.workspaceSession;
    const askWrapper = (id) => ({
      ...originalAsk(id),
      ask: async (text, options) => {
        await options.onInteraction({
          kind: 'question', interactionId: `question-${channel}`, rpcId: `question-${channel}`, sessionId: id,
          payload: { type: 'question/requested', sessionId: id, questions: [{ id: 'answer', question: '请回答' }] },
          respond: async (value) => { answered.value = value; answered.resolve(); return { accepted: true }; },
        });
        await answered.promise;
        return '完成';
      },
    });
    f.harness.workspaceSession = askWrapper;
    const first = f.bridge.accept(f.message('one', 'start a question'));
    await eventually(() => f.replies.some((text) => text.includes('请回答')));
    const key = [...f.sessions.keys()][0];
    await f.bridge.accept(f.message('newcmd', '/new'));
    assert.ok(f.replies.some((text) => text.includes('当前有等待回答的问题或待审批的请求')),
      'the pending question keeps /new away');
    assert.equal(f.sessions.get(key), 'session-1', 'the refusal keeps the binding');
    assert.equal(f.state.pendingSessionTitles.size, 0);
    f.first.resolve();
    answered.resolve({ ok: true });
    await first;
  });
  for (const outcome of ['refuseSteer', 'failSteer', 'failReceipt']) {
    test(`${channel}: ${outcome} preserves exactly one message path`, async (t) => {
      const f = fixture(channel, { mode: 'steer' });
      t.after(() => f.first.resolve());
      const first = f.bridge.accept(f.message('one', 'long task'));
      await eventually(() => f.asks.length === 1);
      f[outcome]();
      const next = f.bridge.accept(f.message('two', 'followup'));
      if (outcome === 'refuseSteer') await eventually(() => f.replies.some((text) => text.includes('已排队')));
      else await next;
      assert.equal(f.asks.length, 1);
      f.first.resolve();
      await Promise.all([first, next]);
      await f.bridge.accept(f.message('two', 'followup'));
      assert.equal(f.asks.length, outcome === 'refuseSteer' ? 2 : 1);
      assert.equal(f.status.messagesReceived, 2);
    });
  }
}

// ── 排队回执（文字渠道） ────────────────────────────────────────────────
// 没有卡片能力的渠道发同样字段的文字回执，并附手动命令提示。这里用真实
// Bridge 和真实队列触发一次等待，断言用户实际读到的文案，而不是 mock 调用
// 次数：位置/总数、当前任务、消息预览、机器人、排队时间与命令提示都要在。
// 飞书与支持内联键盘的 Telegram 发卡片，由各自的 queue-card 测试覆盖。

const textReceiptChannels = [
  // 独立 Bridge：没有卡片能力，只能发文字。
  'qq', 'dingtalk', 'wecom', 'wecom-app', 'weixin',
  // 共享 TextHarnessBridge：测试 bot 只有 sendText，因此走文字降级。
  'slack', 'discord', 'whatsapp', 'imessage', 'email', 'matrix', 'telegram',
];

for (const channel of textReceiptChannels) {
  test(`${channel}: a queued message gets the text receipt with fields and command hint`, async (t) => {
    const f = fixture(channel);
    t.after(() => f.first.resolve());
    const first = f.bridge.accept(f.message('one', 'long task'));
    await eventually(() => f.asks.length === 1);
    const queued = f.bridge.accept(f.message('two', '把首页也改成深色'));

    await eventually(() => f.replies.some((text) => text.includes('消息已排队')));
    const receipts = f.replies.filter((text) => text.includes('消息已排队'));
    assert.equal(receipts.length, 1, 'only the message that really waits gets a receipt');
    const receipt = receipts[0];
    assert.match(receipt, /本话题排队：第 1 条 \/ 共 1 条/u);
    assert.match(receipt, /当前任务：session-1/u, 'the running task line names the bound session');
    assert.match(receipt, /消息预览：把首页也改成深色/u);
    assert.match(receipt, /机器人：[^"，\\]*机器人/u, 'the channel bot name is in the receipt');
    assert.doesNotMatch(receipt, /工作区：/u, 'a channel without a workspace omits the line');
    assert.match(receipt, /排队时间：\d{2}:\d{2}:\d{2}/u);
    assert.match(receipt, /发送 \/steer 内容 可插话；发送 \/stop 可停止当前任务。/u);

    f.first.resolve();
    await Promise.all([first, queued]);
    await f.bridge.waitForIdle();
    assert.equal(f.asks.length, 2, 'the queued message still runs after the first turn');
    assert.match(f.asks[1].text, /把首页也改成深色/u);
  });
}
