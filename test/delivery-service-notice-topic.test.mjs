import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';

// ── ensureSessionNoticeTopic：非 IM 会话的通知聚合话题合成 ──────────────────
// 覆盖入参守卫、IM 来源跳过、档案复用（重记来源档案）、并发去重、飞书群根消息
// 合成与失败降级。store 用最小内存假件，精确断言 set 调用与并发次数。

/** 最小内存 store 假件：ensureSessionNoticeTopic 只用到 get/set。 */
function fakeStore(initial = {}) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, structuredClone(value)]));
  const setCalls = [];
  return {
    entries,
    setCalls,
    get: (sessionId) => (entries.has(sessionId) ? structuredClone(entries.get(sessionId)) : null),
    has: (sessionId) => entries.has(sessionId),
    set: (sessionId, value) => {
      entries.set(sessionId, structuredClone(value));
      setCalls.push([sessionId, structuredClone(value)]);
      return true;
    },
  };
}

/** 完整渠道适配器（满足 registerAdapter 的 ADAPTER_METHODS 校验）。 */
function feishuAdapter({ botId = 'bot-a', channel = 'feishu', sendText = null } = {}) {
  const sends = [];
  const adapter = {
    channel,
    sends,
    ownsBot: (candidate) => candidate === botId,
    listBots: () => [botId],
    listTargets: () => [],
    listSuggestions: () => [],
    createTarget: async () => ({}),
    updateTarget: async () => ({}),
    deleteTarget: async () => {},
    sendText: async (...args) => {
      sends.push(args);
      return sendText ? sendText(...args) : { receipt: { messageId: 'om_root' } };
    },
  };
  return adapter;
}

function groupTarget(botId = 'bot-a', chatId = 'oc_group') {
  return {
    channel: 'feishu', botId, targetId: 'tgt_group',
    target: { targetId: 'tgt_group', kind: 'group', route: { chatId } },
  };
}

function userTarget(botId = 'bot-a', openId = 'ou_user') {
  return {
    channel: 'feishu', botId, targetId: 'tgt_user',
    target: { targetId: 'tgt_user', kind: 'user', route: { openId } },
  };
}

test('ensureSessionNoticeTopic guards invalid inputs and a missing store', async () => {
  const store = fakeStore();
  const service = createDeliveryService({ sessionNoticeTopicStore: store });
  assert.equal(await service.ensureSessionNoticeTopic('', '/ws', 'root'), null);
  assert.equal(await service.ensureSessionNoticeTopic(null, '/ws', 'root'), null);
  assert.equal(await service.ensureSessionNoticeTopic(42, '/ws', 'root'), null);
  assert.equal(await service.ensureSessionNoticeTopic('session-1', '', 'root'), null);
  assert.equal(await service.ensureSessionNoticeTopic('session-1', null, 'root'), null);
  assert.equal(await service.ensureSessionNoticeTopic('session-1', '/ws', '   '), null);
  assert.equal(await service.ensureSessionNoticeTopic('session-1', '/ws', null), null);
  assert.equal(store.setCalls.length, 0);

  const noStore = createDeliveryService();
  assert.equal(await noStore.ensureSessionNoticeTopic('session-1', '/ws', 'root'), null);
});

test('attachSessionNoticeTopicStore enables the capability after construction', async () => {
  const service = createDeliveryService();
  const adapter = feishuAdapter();
  service.registerAdapter(adapter);
  assert.equal(await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [groupTarget()] }), null,
    '未挂存档时直接降级');
  service.attachSessionNoticeTopicStore(fakeStore());
  const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [groupTarget()] });
  assert.equal(result.originTopic.conversationKey, 'group:oc_group:managed:om_root');
});

test('an existing IM origin is left untouched — no topic is created', async () => {
  const store = fakeStore();
  const adapter = feishuAdapter();
  const service = createDeliveryService({ sessionNoticeTopicStore: store });
  service.registerAdapter(adapter);
  service.resolveSessionOriginTarget = async () => ({
    botId: 'bot-a', target: { kind: 'user', route: { openId: 'ou_im' } }, route: { openId: 'ou_im' },
  });
  const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [groupTarget()] });
  assert.equal(result, null);
  assert.equal(store.setCalls.length, 0, 'IM 会话不写话题存档');
  assert.equal(adapter.sends.length, 0, 'IM 会话不发话题根消息');
});

test('an archived topic is reused and the origin archive is re-recorded', async () => {
  const archived = {
    channel: 'feishu',
    botId: 'bot-a',
    targetId: '__origin_notice__',
    target: { targetId: '__origin_notice__', kind: 'group', route: { chatId: 'oc_archived' } },
    route: { chatId: 'oc_archived' },
    originTopic: { conversationKey: 'group:oc_archived:managed:om_arch', rootMessageId: 'om_arch' },
    createdAt: 1,
  };
  const store = fakeStore({ s: archived });
  const recordCalls = [];
  const service = createDeliveryService({
    sessionNoticeTopicStore: store,
    sessionOriginArchive: { record: (...args) => { recordCalls.push(args); return true; } },
  });
  // 没有适配器/来源档案 → resolveSessionOriginTarget 返回 null，走「档案复用」分支。
  const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [groupTarget()] });
  assert.equal(result.channel, 'feishu');
  assert.equal(result.botId, 'bot-a');
  assert.equal(result.targetId, '__origin_notice__');
  assert.deepEqual(result.target, { ...archived.target, targetId: '__origin_notice__' });
  assert.deepEqual(result.route, archived.route);
  assert.deepEqual(result.originTopic, archived.originTopic);
  assert.deepEqual(recordCalls, [[
    's', 'feishu', { botId: 'bot-a', conversationKey: 'group:oc_archived:managed:om_arch' },
  ]]);
  assert.equal(store.setCalls.length, 0, '复用不重复写档');
});

test('concurrent calls for the same session create the topic only once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let sendCount = 0;
  const adapter = feishuAdapter({
    sendText: async () => {
      sendCount += 1;
      await gate;
      return { receipt: { messageId: 'om_concurrent' } };
    },
  });
  const store = fakeStore();
  const service = createDeliveryService({ sessionNoticeTopicStore: store });
  service.registerAdapter(adapter);
  const targets = [groupTarget()];
  const first = service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets });
  const second = service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(sendCount, 1, '同一会话并发只向渠道要一次根消息');
  assert.deepEqual(a, b);
  assert.equal(store.setCalls.length, 1);
});

test('a Feishu group target yields a managed-topic origin and writes the archive', async () => {
  const adapter = feishuAdapter();
  const store = fakeStore();
  const recordCalls = [];
  const service = createDeliveryService({
    sessionNoticeTopicStore: store,
    sessionOriginArchive: { record: (...args) => { recordCalls.push(args); return true; } },
  });
  service.registerAdapter(adapter);
  const targets = [groupTarget('bot-a', 'oc_group')];

  const result = await service.ensureSessionNoticeTopic('s', '/ws', '话题根消息正文', {
    event: 'completed', targets,
  });
  assert.equal(result.channel, 'feishu');
  assert.equal(result.botId, 'bot-a');
  assert.equal(result.targetId, '__origin_notice__');
  assert.deepEqual(result.target, {
    targetId: '__origin_notice__', kind: 'group', route: { chatId: 'oc_group' },
  });
  assert.deepEqual(result.originTopic, {
    conversationKey: 'group:oc_group:managed:om_root', rootMessageId: 'om_root',
  });
  assert.deepEqual(result.route, { chatId: 'oc_group' });

  assert.equal(adapter.sends.length, 1);
  assert.deepEqual(adapter.sends[0].slice(0, 3), ['bot-a', targets[0].target, '话题根消息正文']);
  assert.deepEqual(adapter.sends[0][3], { receipt: true });
  assert.equal(store.setCalls.length, 1);
  assert.equal(store.setCalls[0][0], 's');
  assert.equal(store.setCalls[0][1].originTopic.conversationKey, 'group:oc_group:managed:om_root');
  assert.ok(Number.isFinite(store.setCalls[0][1].createdAt));
  assert.deepEqual(recordCalls, [[
    's', 'feishu', { botId: 'bot-a', conversationKey: 'group:oc_group:managed:om_root' },
  ]]);
});

test('without explicit targets it queries workspace notification targets for the event', async () => {
  const adapter = feishuAdapter();
  const service = createDeliveryService({ sessionNoticeTopicStore: fakeStore() });
  service.registerAdapter(adapter);
  const calls = [];
  service.listWorkspaceNotificationTargets = async (workspace, event) => {
    calls.push([workspace, event]);
    return [groupTarget()];
  };
  const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', { event: 'timeout' });
  assert.deepEqual(calls, [['/ws', 'timeout']]);
  assert.ok(result?.originTopic);
});

test('no Feishu group target degrades to null', async () => {
  const adapter = feishuAdapter();
  const store = fakeStore();
  const service = createDeliveryService({ sessionNoticeTopicStore: store });
  service.registerAdapter(adapter);
  assert.equal(await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [] }), null);
  assert.equal(await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [userTarget()] }), null,
    '单聊目标明确降级');
  assert.equal(await service.ensureSessionNoticeTopic('s', '/ws', 'root', {
    targets: [{ channel: 'telegram', botId: 'bot-a', targetId: 't', target: { kind: 'group', route: { chatId: 'x' } } }],
  }), null, '非飞书目标降级');
  assert.equal(store.setCalls.length, 0);
  assert.equal(adapter.sends.length, 0);
});

test('a non-Feishu adapter cannot synthesize a topic even for a group-looking target', async () => {
  const adapter = feishuAdapter({ channel: 'telegram' });
  const service = createDeliveryService({ sessionNoticeTopicStore: fakeStore() });
  service.registerAdapter(adapter);
  const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', {
    targets: [groupTarget('bot-a', 'oc_group')],
  });
  assert.equal(result, null);
  assert.equal(adapter.sends.length, 0);
});

test('send failure, missing receipt or missing messageId degrades to null', async () => {
  const cases = [
    { name: 'sendText throws', sendText: async () => { throw new Error('network down'); } },
    { name: 'no receipt', sendText: async () => ({}) },
    { name: 'no messageId', sendText: async () => ({ receipt: {} }) },
    { name: 'non-string messageId', sendText: async () => ({ receipt: { messageId: 123 } }) },
    { name: 'empty messageId', sendText: async () => ({ receipt: { messageId: '' } }) },
  ];
  for (const item of cases) {
    const adapter = feishuAdapter({ sendText: item.sendText });
    const store = fakeStore();
    const service = createDeliveryService({ sessionNoticeTopicStore: store });
    service.registerAdapter(adapter);
    const result = await service.ensureSessionNoticeTopic('s', '/ws', 'root', { targets: [groupTarget()] });
    assert.equal(result, null, item.name);
    assert.equal(store.setCalls.length, 0, `${item.name}: 不写档`);
  }
});
