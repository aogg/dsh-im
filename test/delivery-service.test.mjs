import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { t } from '../src/channels/shared/i18n.mjs';
import { harnessQuestionText } from '../src/channels/shared/harness-question.mjs';
import { createNotificationActionProviders } from '../plugin-src/host/notification-action-providers.mjs';
import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';

function memoryAdapter({ channel = 'telegram', botId = 'bot_one' } = {}) {
  const targets = new Map();
  const sends = [];
  return {
    channel,
    sends,
    listBots: () => [botId],
    ownsBot: (candidate) => candidate === botId,
    listTargets: () => [...targets.values()].map((target) => structuredClone(target)),
    listSuggestions: () => [{ kind: 'chat', route: { chatId: '123' } }],
    async createTarget(_botId, target) {
      if (targets.has(target.targetId)) {
        const error = new Error('duplicate');
        error.code = 'target-conflict';
        throw error;
      }
      targets.set(target.targetId, structuredClone(target));
      return structuredClone(target);
    },
    async updateTarget(_botId, targetId, replacement) {
      if (!targets.has(targetId)) {
        const error = new Error('missing');
        error.code = 'unknown-target';
        throw error;
      }
      const target = { targetId, ...structuredClone(replacement) };
      targets.set(targetId, target);
      return structuredClone(target);
    },
    async deleteTarget(_botId, targetId) {
      if (!targets.delete(targetId)) {
        const error = new Error('missing');
        error.code = 'unknown-target';
        throw error;
      }
    },
    async sendText(...args) { sends.push(args); },
  };
}

test('DeliveryService shares target CRUD and sending through one adapter', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  service.registerAdapter(adapter);
  const target = {
    targetId: 'daily-report',
    name: 'Daily report',
    kind: 'chat',
    route: { chatId: 123 },
  };

  assert.deepEqual(await service.createTarget('bot_one', target), target);
  assert.deepEqual(await service.listTargets('bot_one'), {
    botId: 'bot_one',
    channel: 'telegram',
    targets: [{
      ...target,
      sessionSync: { enabled: false, state: 'unavailable' },
    }],
  });
  assert.deepEqual(await service.listBots(), [{ botId: 'bot_one', channel: 'telegram' }]);
  assert.deepEqual(await service.listSuggestions('bot_one'), {
    botId: 'bot_one',
    channel: 'telegram',
    suggestions: [{ kind: 'chat', route: { chatId: '123' } }],
  });
  assert.deepEqual(await service.updateTarget('bot_one', 'daily-report', {
    name: 'New target',
    kind: 'chat',
    route: { chatId: 456 },
  }), {
    targetId: 'daily-report',
    name: 'New target',
    kind: 'chat',
    route: { chatId: 456 },
  });

  const signal = new AbortController().signal;
  assert.deepEqual(
    await service.send('bot_one', 'daily-report', 'keep original whitespace\n', { signal }),
    { sent: true },
  );
  assert.deepEqual(adapter.sends, [[
    'bot_one',
    {
      targetId: 'daily-report',
      name: 'New target',
      kind: 'chat',
      route: { chatId: 456 },
    },
    'keep original whitespace\n',
    { signal },
  ]]);
  assert.deepEqual(await service.deleteTarget('bot_one', 'daily-report'), { deleted: true });
  await assert.rejects(service.send('bot_one', 'daily-report', 'missing'), { code: 'unknown-target' });
});

test('listSuggestions hands the session-origin archive to the adapter', async () => {
  // 建议列表的兜底来源由投递服务统一提供（与事件通知兜底同一个档案实例）：
  // 只聊过话题的机器人在页面上靠它才看得到「机器人本体」。
  const archive = { originsForBot: () => [] };
  const service = createDeliveryService({ sessionOriginArchive: archive });
  const received = [];
  service.registerAdapter({
    channel: 'feishu',
    ownsBot: (botId) => botId === 'bot_archive',
    listBots: () => ['bot_archive'],
    listTargets: () => [],
    listSuggestions: (_botId, options) => { received.push(options); return []; },
    createTarget: async () => null,
    updateTarget: async () => null,
    deleteTarget: async () => null,
    sendText: async () => ({ sent: true }),
  });

  assert.deepEqual(await service.listSuggestions('bot_archive'), {
    botId: 'bot_archive',
    channel: 'feishu',
    suggestions: [],
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].sessionOriginArchive, archive,
    '服务把自己持有的会话来源档案原样交给适配器');

  // 没有档案时传 null（适配器照常只用 state 的私聊键）。
  const bare = createDeliveryService();
  const bareReceived = [];
  bare.registerAdapter({
    channel: 'feishu',
    ownsBot: () => true,
    listBots: () => ['bot_archive'],
    listTargets: () => [],
    listSuggestions: (_botId, options) => { bareReceived.push(options); return []; },
    createTarget: async () => null,
    updateTarget: async () => null,
    deleteTarget: async () => null,
    sendText: async () => ({ sent: true }),
  });
  await bare.listSuggestions('bot_archive');
  assert.equal(bareReceived[0].sessionOriginArchive, null);
});

test('DeliveryService validates public ids, text, cancellation, and unknown bots', async () => {
  const service = createDeliveryService();
  service.registerAdapter(memoryAdapter());
  await assert.rejects(service.listTargets('../bot'), { code: 'bad-request' });
  await assert.rejects(service.listSuggestions('../bot'), { code: 'bad-request' });
  await assert.rejects(service.listTargets('bot_missing'), { code: 'unknown-bot' });
  await assert.rejects(service.listSuggestions('bot_missing'), { code: 'unknown-bot' });
  await assert.rejects(service.send('bot_one', 'bad target', 'hello'), { code: 'bad-request' });
  await assert.rejects(service.send('bot_one', 'target', '   '), { code: 'bad-request' });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(service.send('bot_one', 'target', 'hello', { signal: abort.signal }), {
    code: 'cancelled',
  });
  await assert.rejects(
    service.updateTarget('bot_one', 'target', {
      targetId: 'renamed', kind: 'chat', route: { chatId: 1 },
    }),
    { code: 'bad-request' },
  );
});

test('DeliveryService tests a validated draft route without reading or persisting targets', async () => {
  const service = createDeliveryService();
  const workspaceCalls = [];
  const sends = [];
  service.registerAdapter(createDeliveryAdapter({
    channel: 'telegram',
    workspaces: {
      has: (botId) => botId === 'bot_one',
      listDeliveryTargets: (...args) => workspaceCalls.push(['list', ...args]),
      createDeliveryTarget: (...args) => workspaceCalls.push(['create', ...args]),
      updateDeliveryTarget: (...args) => workspaceCalls.push(['update', ...args]),
      deleteDeliveryTarget: (...args) => workspaceCalls.push(['delete', ...args]),
    },
    coreController: {
      async sendProactiveText(...args) { sends.push(args); },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  }));
  const signal = new AbortController().signal;
  const draft = {
    kind: 'topic',
    route: { chatId: '-1001234567890', messageThreadId: 42 },
  };

  assert.deepEqual(
    await service.send('bot_one', draft, 'draft test', { signal }),
    { sent: true },
  );
  assert.deepEqual(workspaceCalls, []);
  assert.deepEqual(sends, [[
    'bot_one',
    { targetId: '__test__', ...draft },
    'draft test',
    { signal },
  ]]);
  assert.deepEqual(draft, {
    kind: 'topic',
    route: { chatId: '-1001234567890', messageThreadId: 42 },
  });

  await assert.rejects(
    service.send('bot_one', { ...draft, targetId: 'must-not-participate' }, 'draft test'),
    { code: 'bad-request' },
  );
  await assert.rejects(
    service.send('bot_one', { ...draft, name: 'must-not-participate' }, 'draft test'),
    { code: 'bad-request' },
  );
  await assert.rejects(
    service.send('bot_one', {
      kind: 'topic', route: { chatId: '-1001234567890', messageThreadId: '42' },
    }, 'draft test'),
    { code: 'invalid-target' },
  );
  assert.deepEqual(workspaceCalls, []);
  assert.equal(sends.length, 1);
});

test('DeliveryService revalidates suggestions before exposing adapter output', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  service.registerAdapter(adapter);

  adapter.listSuggestions = () => [{
    kind: 'chat',
    route: { chatId: '123' },
    sessionId: 'secret-session',
  }];
  await assert.rejects(service.listSuggestions('bot_one'), { code: 'invalid-target' });

  adapter.listSuggestions = () => [{
    kind: 'chat',
    route: { chatId: '123', replyTarget: 'secret-reply' },
  }];
  await assert.rejects(service.listSuggestions('bot_one'), { code: 'invalid-target' });
});

test('DeliveryService keeps the bot-self marker and rejects an unknown suggestion origin', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  service.registerAdapter(adapter);

  // 「机器人本体」建议：只有 kind/route/origin，origin 只允许 bot-self。
  adapter.listSuggestions = () => [{
    kind: 'chat',
    route: { chatId: '123' },
    origin: 'bot-self',
  }];
  assert.deepEqual(await service.listSuggestions('bot_one'), {
    botId: 'bot_one',
    channel: 'telegram',
    suggestions: [{ kind: 'chat', route: { chatId: '123' }, origin: 'bot-self' }],
  });

  adapter.listSuggestions = () => [{
    kind: 'chat',
    route: { chatId: '123' },
    origin: 'somewhere-else',
  }];
  await assert.rejects(service.listSuggestions('bot_one'), { code: 'invalid-target' });

  // targetId 仍然不会被建议带进目标列表：suggestion 不是目标。
  adapter.listSuggestions = () => [{
    targetId: 'tgt_sneaky',
    kind: 'chat',
    route: { chatId: '123' },
  }];
  await assert.rejects(service.listSuggestions('bot_one'), { code: 'invalid-target' });
});

test('DeliveryService maps an adapter abort to cancelled', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  adapter.sendText = async () => {
    const error = new Error('aborted downstream');
    error.name = 'AbortError';
    throw error;
  };
  service.registerAdapter(adapter);
  await service.createTarget('bot_one', {
    targetId: 'target', kind: 'chat', route: { chatId: 1 },
  });
  await assert.rejects(service.send('bot_one', 'target', 'hello'), { code: 'cancelled' });
});

test('DeliveryService adapter replacement has stale-safe unregister semantics', async () => {
  const service = createDeliveryService();
  const first = memoryAdapter();
  const second = memoryAdapter();
  const unregisterFirst = service.registerAdapter(first);
  const unregisterSecond = service.registerAdapter(second);
  assert.equal(unregisterFirst(), false);
  await service.createTarget('bot_one', {
    targetId: 'current', kind: 'chat', route: { chatId: 1 },
  });
  assert.equal((await service.listTargets('bot_one')).targets.length, 1);
  assert.equal(unregisterSecond(), true);
  await assert.rejects(service.listTargets('bot_one'), { code: 'unknown-bot' });
});

test('DeliveryService exposes and revalidates local Session sync without changing public send', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  const syncCalls = [];
  adapter.listTargets = () => [{
    targetId: 'direct', kind: 'chat', route: { chatId: '123' },
    sessionSync: { enabled: false, state: 'off' },
  }];
  adapter.setSessionSync = async (...args) => {
    syncCalls.push(['set', ...args]);
    return { enabled: args[2], state: args[2] ? 'active' : 'off' };
  };
  adapter.listSessionSyncTargets = async (sessionId) => (
    sessionId === 'session-one' ? [{ botId: 'bot_one', targetId: 'direct' }] : []
  );
  adapter.sendSessionSyncText = async (...args) => syncCalls.push(['send', ...args]);
  service.registerAdapter(adapter);

  assert.deepEqual((await service.listTargets('bot_one')).targets[0].sessionSync, {
    enabled: false, state: 'off',
  });
  assert.deepEqual(await service.setSessionSync('bot_one', 'direct', true), {
    enabled: true, state: 'active',
  });
  assert.deepEqual(await service.listSessionSyncTargets('session-one'), [{
    channel: 'telegram', botId: 'bot_one', targetId: 'direct',
  }]);
  assert.deepEqual(
    await service.sendSessionSyncText('bot_one', 'direct', 'session-one', 'hello'),
    { sent: true },
  );
  assert.deepEqual(syncCalls, [
    ['set', 'bot_one', 'direct', true],
    ['send', 'bot_one', 'direct', 'session-one', 'hello', { signal: undefined, format: 'plain' }],
  ]);
  const signal = new AbortController().signal;
  await service.sendSessionSyncText('bot_one', 'direct', 'session-one', '**answer**', { signal, format: 'markdown' });
  assert.deepEqual(syncCalls.at(-1), ['send', 'bot_one', 'direct', 'session-one', '**answer**', { signal, format: 'markdown' }]);
  const sent = syncCalls.length;
  for (const format of ['html', '', null, false]) {
    await assert.rejects(service.sendSessionSyncText('bot_one', 'direct', 'session-one', 'answer', { format }), { code: 'bad-request' });
  }
  await assert.rejects(service.sendSessionSyncText('bot_one', 'direct', 'session-one', 'answer', {
    format: 'markdown', signal: AbortSignal.abort(),
  }), { code: 'cancelled' });
  assert.equal(syncCalls.length, sent);
});

test('DeliveryService marks explicit remote Harness channels unavailable for Session sync', async () => {
  const service = createDeliveryService({ unavailableSessionSyncChannels: ['telegram'] });
  const adapter = memoryAdapter();
  const calls = [];
  adapter.listTargets = () => [{
    targetId: 'direct', kind: 'chat', route: { chatId: '123' },
    sessionSync: { enabled: true, state: 'active' },
  }];
  adapter.setSessionSync = async (...args) => {
    calls.push(args);
    return { enabled: false, state: 'off' };
  };
  adapter.listSessionSyncTargets = async () => [{ botId: 'bot_one', targetId: 'direct' }];
  adapter.sendSessionSyncText = async () => {};
  service.registerAdapter(adapter);

  assert.deepEqual((await service.listTargets('bot_one')).targets[0].sessionSync, {
    enabled: true, state: 'unavailable',
  });
  await assert.rejects(service.setSessionSync('bot_one', 'direct', true), {
    code: 'session-sync-unavailable',
  });
  assert.deepEqual(await service.listSessionSyncTargets('session-one'), []);
  assert.deepEqual(await service.setSessionSync('bot_one', 'direct', false), {
    enabled: false, state: 'off',
  });
  assert.deepEqual(calls, [['bot_one', 'direct', false]]);
});

function checkedFixture() {
  const service = createDeliveryService();
  const adapter = memoryAdapter({channel: 'feishu'});
  const fingerprint = 'a'.repeat(64);
  adapter.describeAccount = async () => ({version: 1, botId: 'bot_one', channel: 'feishu',
    connected: true, capabilities: ['proactive-text-checked'], account: {fingerprint}});
  return {service, adapter, fingerprint};
}

async function checkedTarget(fx) {
  const target = {targetId: 'self', kind: 'user', route: {openId: 'ou_self'}};
  await fx.service.createTarget('bot_one', target);
  const {createHash} = await import('node:crypto');
  return createHash('sha256').update(JSON.stringify({kind: target.kind, route: target.route})).digest('hex');
}

test('checked sending rejects changed targets and account identities before a side effect', async () => {
  const fx = checkedFixture(); fx.service.registerAdapter(fx.adapter);
  const digest = await checkedTarget(fx);
  await assert.rejects(fx.service.sendChecked('bot_one', 'self', 'hello', {
    expectedFingerprint: 'b'.repeat(64), expectedTargetDigest: digest,
  }), {code: 'account-changed'});
  await fx.service.updateTarget('bot_one', 'self', {kind: 'user', route: {openId: 'ou_other'}});
  await assert.rejects(fx.service.sendChecked('bot_one', 'self', 'hello', {
    expectedFingerprint: fx.fingerprint, expectedTargetDigest: digest,
  }), {code: 'target-changed'});
  assert.equal(fx.adapter.sends.length, 0);
});

test('checked sending freezes the authorized route across an alias edit during account verification', async () => {
  const fx = checkedFixture(); fx.service.registerAdapter(fx.adapter);
  const digest = await checkedTarget(fx);
  const describe = fx.adapter.describeAccount;
  fx.adapter.describeAccount = async () => {
    await fx.adapter.updateTarget('bot_one', 'self', {kind: 'user', route: {openId: 'ou_other'}});
    return describe();
  };
  assert.deepEqual(await fx.service.sendChecked('bot_one', 'self', 'hello', {
    expectedFingerprint: fx.fingerprint, expectedTargetDigest: digest,
  }), {sent: true});
  assert.deepEqual(fx.adapter.sends[0][1].route, {openId: 'ou_self'});
  assert.equal(fx.adapter.sends[0][3].expectedFingerprint, fx.fingerprint);
});

test('checked sending fails closed when its Registration is disposed during preflight', async () => {
  const fx = checkedFixture(); const dispose = fx.service.registerAdapter(fx.adapter);
  const digest = await checkedTarget(fx);
  const describe = fx.adapter.describeAccount;
  fx.adapter.describeAccount = async () => {dispose(); return describe();};
  await assert.rejects(fx.service.sendChecked('bot_one', 'self', 'hello', {
    expectedFingerprint: fx.fingerprint, expectedTargetDigest: digest,
  }), {code: 'capability-unavailable'});
  assert.equal(fx.adapter.sends.length, 0);
});

test('legacy providers cannot advertise checked sending implicitly', async () => {
  const fx = checkedFixture(); delete fx.adapter.describeAccount; fx.service.registerAdapter(fx.adapter);
  await assert.rejects(fx.service.describeBot('bot_one'), {code: 'capability-unavailable'});
});


test('checked account discovery fences replacement even when the same adapter object is registered again', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter();
  let calls = 0;
  adapter.describeAccount = async () => {
    ++calls;
    service.registerAdapter(adapter);
    return {version: 1, botId: 'bot_one', channel: 'telegram', account: {fingerprint: 'a'.repeat(64)}, connected: true, capabilities: ['proactive-text-checked']};
  };
  service.registerAdapter(adapter);
  await assert.rejects(service.describeBot('bot_one'), {code: 'capability-unavailable'});
  assert.equal(calls, 1);
  assert.equal(adapter.sends.length, 0);
});

test('checked receipt requires capability and exact frozen group correspondence, never resends', async () => {
  const fx = checkedFixture(); fx.service.registerAdapter(fx.adapter);
  const target = { targetId: 'group', kind: 'group', route: { chatId: 'oc_group' } };
  await fx.service.createTarget('bot_one', target);
  const { createHash } = await import('node:crypto');
  const expectedTargetDigest = createHash('sha256').update(JSON.stringify({ kind: target.kind, route: target.route })).digest('hex');
  const options = { expectedFingerprint: fx.fingerprint, expectedTargetDigest, receipt: true };
  await assert.rejects(fx.service.sendChecked('bot_one', 'group', 'report', options), { code: 'capability-unavailable' });
  assert.equal(fx.adapter.sends.length, 0);
  fx.adapter.describeAccount = async () => ({ version: 1, capabilities: ['proactive-text-checked', 'proactive-receipt-checked'], account: { fingerprint: fx.fingerprint } });
  let calls = 0;
  fx.adapter.sendText = async (_id, saved, _text, opts) => {
    calls++; assert.equal(saved.route.chatId, 'oc_group'); assert.equal(opts.receipt, true);
    return { sent: true, receipt: { version: 1, messageId: 'om_report', conversationId: 'oc_group', secret: 'not exposed' } };
  };
  assert.deepEqual(await fx.service.sendChecked('bot_one', 'group', 'report', options), { sent: true, receipt: { version: 1, messageId: 'om_report', conversationId: 'oc_group' } });
  fx.adapter.sendText = async () => { calls++; return { sent: true, receipt: { version: 1, messageId: 'om_other', conversationId: 'oc_other' } }; };
  await assert.rejects(fx.service.sendChecked('bot_one', 'group', 'report', options), { code: 'send-result-unknown' });
  assert.equal(calls, 2);
});

test('consumer replacement aborts the old account lease and stale dispose cannot remove its successor', async () => {
  const fx = checkedFixture();
  let lease;
  fx.adapter.consumeInbound = async (_id, options) => {
    lease = options;
    return () => {};
  };
  const oldDispose = fx.service.registerAdapter(fx.adapter);
  await fx.service.consumeInbound('bot_one', { expectedFingerprint: fx.fingerprint, onEvent: async () => ({ accepted: true }) });
  fx.service.registerAdapter(fx.adapter);
  assert.equal(lease.signal.aborted, true);
  assert.equal(oldDispose(), false);
  await assert.rejects(lease.onEvent({}, {}), { code: 'capability-unavailable' });
  assert.equal((await fx.service.describeBot('bot_one')).account.fingerprint, fx.fingerprint);
});

test('a reply waiting for provider preflight cannot send after its Registration disappears', async () => {
  const fx = checkedFixture();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let resume;
  const ready = new Promise(resolve => { resume = resolve; });
  let sends = 0;
  fx.adapter.replyChecked = async (_id, _route, _text, options) => {
    entered(); await ready;
    options.signal.throwIfAborted();
    sends++;
    return { sent: true };
  };
  const dispose = fx.service.registerAdapter(fx.adapter);
  const result = fx.service.replyChecked('bot_one', { messageId: 'message' }, 'hello', { expectedFingerprint: fx.fingerprint });
  await started;
  dispose(); resume();
  await assert.rejects(result, { code: 'provider-unavailable' });
  assert.equal(sends, 0);
});

test('optional checked history refuses legacy adapters and preserves public read refusals', async () => {
 const fx=checkedFixture();fx.service.registerAdapter(fx.adapter);
 await assert.rejects(fx.service.historyChecked('bot_one',{}, {}, {expectedFingerprint:fx.fingerprint}),{code:'capability-unavailable'});
 for(const code of ['history-permission-denied','stale-route','thread-unavailable','untrusted-source']) {
  fx.adapter.historyChecked=async()=>{throw Object.assign(new Error('refused'),{code});};
  await assert.rejects(fx.service.historyChecked('bot_one',{}, {}, {expectedFingerprint:fx.fingerprint}),{code});
 }
});

test('checked history discards an in-flight result after provider replacement or caller cancellation', async () => {
 for(const cancel of [false,true]) {
  const fx=checkedFixture();fx.service.registerAdapter(fx.adapter);let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});const gate=new Promise(resolve=>{release=resolve;});
  fx.adapter.historyChecked=async()=>{entered();await gate;return {events:['must not escape']};};
  const abort=new AbortController();
  const pending=fx.service.historyChecked('bot_one',{}, {}, {expectedFingerprint:fx.fingerprint,signal:abort.signal});
  await started;
  if(cancel)abort.abort();else fx.service.registerAdapter(fx.adapter);
  release();await assert.rejects(pending,{code:cancel?'cancelled':'capability-unavailable'});
 }
});

function approvalAdapter(channel, keys, { present = async () => true } = {}) {
  const botId = `bot_${channel.replaceAll('-', '_')}`;
  const adapter = memoryAdapter({ channel, botId });
  const offers = [];
  const notices = [];
  Object.assign(adapter, {
    setSessionSync() {},
    listSessionSyncTargets: () => keys.map((_, index) => ({ botId, targetId: `target${index}` })),
    describeSessionSyncApprovalTarget: (_bot, targetId) => ({ conversationKey: keys[Number(targetId.slice(6))] }),
    sendSessionSyncText: async (...args) => notices.push(args),
    presentSessionSyncApproval: async (...args) => { offers.push(args); return present(...args); },
  });
  return { adapter, offers, notices };
}

for (const scenario of ['aliases', 'multiple-chats', 'unresolved', 'unsupported', 'failed']) {
  test(`synced questions: ${scenario} routes to one private chat or sends a desktop notice`, async () => {
    const service = createDeliveryService();
    const keys = scenario === 'multiple-chats' ? ['p2p:a', 'p2p:b'] : ['p2p:a', 'p2p:a'];
    const { adapter, notices } = approvalAdapter('feishu', keys);
    const offered = [];
    adapter.describeSessionSyncQuestionTarget = (_bot, id) => {
      if (scenario === 'unresolved' && id === 'target1') throw new Error('binding unavailable');
      return { conversationKey: keys[Number(id.slice(6))] };
    };
    if (scenario !== 'unsupported') adapter.presentSessionSyncQuestion = async (...args) => {
      offered.push(args);
      return scenario !== 'failed';
    };
    service.registerAdapter(adapter);
    assert.equal(await service.presentSessionSyncQuestion('session', { kind: 'question' }), scenario === 'aliases');
    assert.equal(offered.length, ['aliases', 'failed'].includes(scenario) ? 1 : 0);
    if (scenario === 'aliases') assert.equal(notices.length, 0);
    else {
      assert.equal(notices.length, 2);
      assert.match(notices[0][3], /桌面端回答/);
    }
  });
}

for (const channel of ['feishu', 'weixin', 'dingtalk', 'wecom', 'wecom-app', 'qq', 'telegram', 'slack', 'discord', 'whatsapp', 'matrix']) {
  test(`${channel}: one real bound private chat gets one approval despite target aliases`, async () => {
    const service = createDeliveryService();
    const { adapter, offers, notices } = approvalAdapter(channel, ['private:actor', 'private:actor']);
    service.registerAdapter(adapter);
    const interaction = { payload: { toolName: 'bash' } };
    assert.equal(await service.presentSessionSyncApproval('session', interaction, {
      completion: new Promise(() => {}),
    }), true);
    assert.equal(offers.length, 1);
    assert.equal(offers[0][3], interaction);
    assert.equal(notices.length, 0);
  });
}

test('multiple bound chats receive a Web notice and cannot compete for approval', async () => {
  const service = createDeliveryService();
  const first = approvalAdapter('feishu', ['p2p:a']);
  const second = approvalAdapter('telegram', ['direct:2']);
  service.registerAdapter(first.adapter);
  service.registerAdapter(second.adapter);
  let finish;
  const completion = new Promise((resolve) => { finish = resolve; });
  assert.equal(await service.presentSessionSyncApproval('session', { payload: { toolName: 'bash' } }, { completion }), false);
  assert.equal(first.offers.length + second.offers.length, 0);
  assert.match(first.notices[0][3], /Web/);
  finish('unavailable');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(first.notices.at(-1)[3], /未获批准/);
});

for (const channel of ['imessage', 'email', 'office']) {
  test(`${channel}: excluded channels never receive competitive approvals`, async () => {
    const service = createDeliveryService();
    const { adapter, offers, notices } = approvalAdapter(channel, ['private:actor']);
    service.registerAdapter(adapter);
    assert.equal(await service.presentSessionSyncApproval('session', { payload: { toolName: 'bash' } }), false);
    assert.equal(offers.length + notices.length, 0);
  });
}


test('an unresolved second binding cannot make the first chat look unique', async () => {
  const service = createDeliveryService();
  const first = approvalAdapter('feishu', ['p2p:a']);
  const second = approvalAdapter('telegram', ['direct:2']);
  second.adapter.describeSessionSyncApprovalTarget = () => { throw new Error('state unavailable'); };
  service.registerAdapter(first.adapter);
  service.registerAdapter(second.adapter);
  assert.equal(await service.presentSessionSyncApproval('session', { payload: { toolName: 'bash' } }, {
    completion: new Promise(() => {}),
  }), false);
  assert.equal(first.offers.length + second.offers.length, 0);
});

// ── 无按钮渠道的文字降级（方案 §4.7 / 附录 C-2） ──────────────────────────

const NOTICE_TEXT = '✅[完成] 任务完成\n工作区：dsh-im\nSession ID：session-1';

/** A normalized action bag with the three built-in style command buttons. */
function noticeActions(overrides = {}) {
  return {
    notificationId: 'notice-1',
    sessionId: 'session-1',
    buttons: [
      { id: 'continue', label: '继续', kind: 'command', command: 'continue' },
      { id: 'open-session', label: '打开会话', kind: 'command', command: 'open-session' },
      { id: 'status', label: '状态', kind: 'command', command: 'status' },
    ],
    ...overrides,
  };
}

const TARGET = Object.freeze({ targetId: 'daily-report', kind: 'chat', route: { chatId: '123' } });

function noticeFixture() {
  const service = createDeliveryService({ actionProviders: createNotificationActionProviders() });
  const adapter = memoryAdapter();
  service.registerAdapter(adapter);
  return { service, adapter };
}

test('a channel without cards receives the exact notice plus one shared action line', async () => {
  const plain = noticeFixture();
  await plain.service.createTarget('bot_one', TARGET);
  await plain.service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, { format: 'markdown' });
  assert.equal(plain.adapter.sends.length, 1);
  const [plainBot, plainTarget, plainBody, plainOptions] = plain.adapter.sends[0];
  assert.equal(plainBody, NOTICE_TEXT, 'without actions the body is byte-identical');

  const degraded = noticeFixture();
  await degraded.service.createTarget('bot_one', TARGET);
  await degraded.service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    format: 'markdown', actions: noticeActions(),
  });
  assert.equal(degraded.adapter.sends.length, 1);
  const [bot, target, body, options] = degraded.adapter.sends[0];

  assert.equal(bot, plainBot);
  assert.deepEqual(target, plainTarget);
  assert.deepEqual(options, plainOptions, 'the adapter call shape is unchanged');
  assert.deepEqual(
    body,
    `${NOTICE_TEXT}\n\n${t('操作：{actions}', {
      actions: '/steer 继续 ｜ /session session-1 ｜ /status',
    })}\n${t('也可以直接回复「继续」或「重试」。')}`,
    'the notice keeps its bytes and only gains the appended action line',
  );
  assert.ok(body.startsWith(`${NOTICE_TEXT}\n\n`));
});

test('a callback-only keyboard degrades to nothing, so the body stays byte-identical', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  service.actionProviders.register({
    id: 'ci-pipeline',
    handle: async () => ({ ok: true }),
  });
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    actions: {
      notificationId: 'notice-2',
      buttons: [{ id: 'rerun', label: '重跑构建', kind: 'callback', owner: 'ci-pipeline' }],
    },
  });
  assert.equal(adapter.sends[0][2], NOTICE_TEXT);
});

test('url buttons degrade to a bare link line', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    actions: {
      notificationId: 'notice-3',
      buttons: [{ id: 'log', label: '查看日志', kind: 'url', url: 'https://ci.example.com/j/42' }],
    },
  });
  assert.equal(adapter.sends[0][2], `${NOTICE_TEXT}\n\nhttps://ci.example.com/j/42`);
});

test('actions are validated before anything is sent', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  await assert.rejects(service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    actions: noticeActions({
      buttons: [{ id: 'Bad Id', label: '坏的', kind: 'command', command: 'status' }],
    }),
  }), { code: 'action-invalid' });
  assert.equal(adapter.sends.length, 0, 'a rejected button never reaches the channel as plain text');
});

test('a card-capable channel keeps the body on the card and skips the text path', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  const cards = [];
  adapter.sendProactiveCard = async (botId, target, payload, options) => {
    cards.push({ botId, target, payload, options });
    return { sent: true, messageId: '77' };
  };
  const actions = noticeActions();
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, { format: 'markdown', actions });

  assert.equal(adapter.sends.length, 0, 'the plain-text fallback is not used');
  assert.equal(adapter.sends.length + cards.length, 1);
  assert.equal(cards[0].payload.text, NOTICE_TEXT, 'the card body never carries the degraded line');
  assert.equal(cards[0].payload.notificationId, 'notice-1');
  assert.equal(cards[0].payload.sessionId, 'session-1');
  assert.deepEqual(cards[0].payload.actions.buttons.map((entry) => entry.id), [
    'continue', 'open-session', 'status',
  ]);
  assert.equal(cards[0].payload.actions.buttons[0].once, false);
  assert.deepEqual(cards[0].options, { signal: undefined, format: 'markdown' });
});

test('a structured notice rides through the card path together with the buttons', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  const cards = [];
  adapter.sendProactiveCard = async (botId, target, payload, options) => {
    cards.push({ payload, options });
    return { sent: true, messageId: '88' };
  };
  const notice = {
    title: '⚠️[异常] 任务异常结束',
    severity: 'warning',
    header: '工作区：dsh-im',
    body: '原因：error',
    banner: '**⚠️[异常] 任务异常结束**\n原因：error',
  };
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    format: 'markdown', actions: noticeActions(), notice,
  });

  assert.equal(adapter.sends.length, 0, 'the card path wins over the plain-text fallback');
  assert.deepEqual(cards[0].payload.notice, notice, 'the card carries the severity notice');
  assert.deepEqual(cards[0].options.notice, notice, 'and the adapter options carry it too');
  assert.deepEqual(
    cards[0].payload.actions.buttons.map((entry) => entry.id),
    ['continue', 'open-session', 'status'],
  );
});

test('an invalid notice with actions still delivers the text and the action line', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    format: 'markdown', actions: noticeActions(), notice: { title: '', severity: 'nope' },
  });
  assert.equal(adapter.sends.length, 1);
  assert.equal(Object.hasOwn(adapter.sends[0][3], 'notice'), false, 'a malformed notice is dropped, not thrown');
  assert.match(adapter.sends[0][2], /^✅\[完成\] 任务完成/u);
  assert.match(adapter.sends[0][2], /操作：/u);
});

test('a card-capable channel that declines the card still degrades to the text line', async () => {
  const { service, adapter } = noticeFixture();
  await service.createTarget('bot_one', TARGET);
  adapter.sendProactiveCard = async () => null;
  await service.sendWorkspaceNotice('bot_one', TARGET, NOTICE_TEXT, {
    format: 'markdown', actions: noticeActions({ buttons: [
      { id: 'status', label: '状态', kind: 'command', command: 'status' },
    ] }),
  });
  assert.equal(adapter.sends.length, 1);
  assert.equal(
    adapter.sends[0][2],
    `${NOTICE_TEXT}\n\n${t('操作：{actions}', { actions: '/status' })}\n${t('也可以直接回复「继续」或「重试」。')}`,
  );
});

test('ctx.dshIm.send and sendChecked inherit the same degraded action line', async () => {
  const fx = noticeFixture();
  await fx.service.createTarget('bot_one', TARGET);
  await fx.service.send('bot_one', 'daily-report', NOTICE_TEXT, {
    format: 'markdown', actions: noticeActions(),
  });
  assert.equal(fx.adapter.sends.length, 1);
  assert.equal(
    fx.adapter.sends[0][2],
    `${NOTICE_TEXT}\n\n${t('操作：{actions}', {
      actions: '/steer 继续 ｜ /session session-1 ｜ /status',
    })}\n${t('也可以直接回复「继续」或「重试」。')}`,
  );

  const checked = checkedFixture();
  checked.service.registerAdapter(checked.adapter);
  const digest = await checkedTarget(checked);
  await checked.service.sendChecked('bot_one', 'self', NOTICE_TEXT, {
    expectedFingerprint: checked.fingerprint,
    expectedTargetDigest: digest,
    actions: noticeActions(),
  });
  assert.equal(checked.adapter.sends.length, 1);
  assert.equal(
    checked.adapter.sends[0][2],
    `${NOTICE_TEXT}\n\n${t('操作：{actions}', {
      actions: '/steer 继续 ｜ /session session-1 ｜ /status',
    })}\n${t('也可以直接回复「继续」或「重试」。')}`,
  );
});

test('without actions the plain-text path is unchanged for send() and sendChecked()', async () => {
  const fx = noticeFixture();
  await fx.service.createTarget('bot_one', TARGET);
  await fx.service.send('bot_one', 'daily-report', NOTICE_TEXT, { format: 'markdown' });
  assert.equal(fx.adapter.sends[0][2], NOTICE_TEXT);

  const checked = checkedFixture();
  checked.service.registerAdapter(checked.adapter);
  const digest = await checkedTarget(checked);
  await checked.service.sendChecked('bot_one', 'self', NOTICE_TEXT, {
    expectedFingerprint: checked.fingerprint,
    expectedTargetDigest: digest,
  });
  assert.equal(checked.adapter.sends[0][2], NOTICE_TEXT);
});
function originQuestionAdapter({
  described = null,
  describeThrows = false,
  synced = [],
  presentResult = true,
  presentThrows = null,
  withCapability = true,
} = {}) {
  const adapter = memoryAdapter({ channel: 'feishu' });
  const calls = { described: 0, syncTargets: 0, presented: [] };
  adapter.describeConversationBySession = async (sessionId) => {
    calls.described += 1;
    if (describeThrows) throw new Error('binding lookup failed');
    return described;
  };
  adapter.setSessionSync = () => {};
  adapter.listSessionSyncTargets = async (sessionId) => {
    calls.syncTargets += 1;
    assert.equal(typeof sessionId, 'string');
    return synced;
  };
  adapter.sendSessionSyncText = async () => {};
  if (withCapability) {
    adapter.presentConversationQuestion = async (...args) => {
      calls.presented.push(args);
      if (presentThrows) throw presentThrows;
      return presentResult;
    };
  }
  return { adapter, calls };
}

const ORIGIN_DESCRIPTION = {
  channel: 'feishu',
  botId: 'bot_one',
  botName: 'DSH Assistant',
  conversationKey: 'group:oc_live',
  chatType: 'group',
  chatId: 'oc_live',
  threadId: null,
  senderId: null,
};

test('a live binding presents the conversation question through its adapter', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({ described: ORIGIN_DESCRIPTION });
  service.registerAdapter(adapter);
  const interaction = { kind: 'question', interactionId: 'i-live' };
  const signal = new AbortController().signal;

  assert.equal(await service.presentConversationQuestion('session-live', interaction, { signal }), true);
  assert.equal(calls.described, 1);
  assert.equal(calls.syncTargets, 1, 'the letting-go check still runs once per live binding');
  assert.deepEqual(calls.presented, [[
    'bot_one',
    {
      channel: 'feishu',
      botId: 'bot_one',
      conversationKey: 'group:oc_live',
      chatType: 'group',
      chatId: 'oc_live',
      threadId: null,
    },
    interaction,
    { signal },
  ]]);
});

test('a live binding covered by a same-bot session sync target yields without presenting', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({
    described: ORIGIN_DESCRIPTION,
    synced: [{ botId: 'bot_one', targetId: 'direct' }],
  });
  service.registerAdapter(adapter);

  assert.equal(await service.presentConversationQuestion('session-live', { kind: 'question' }), false);
  assert.equal(calls.presented.length, 0, 'the same chat must not receive a second card');
  assert.equal(calls.described, 1);
});

test('a session sync target of another bot does not make the origin chat yield', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({
    described: ORIGIN_DESCRIPTION,
    synced: [{ botId: 'bot_two', targetId: 'direct' }],
  });
  service.registerAdapter(adapter);

  assert.equal(await service.presentConversationQuestion('session-live', { kind: 'question' }), true);
  assert.equal(calls.presented.length, 1);
});

test('a missing live binding falls back to the archived conversation origin', async () => {
  const service = createDeliveryService();
  const archive = {
    originOf: (sessionId) => (sessionId === 'session-archived'
      ? { channel: 'feishu', botId: 'bot_one', conversationKey: 'p2p:ou_old' }
      : null),
  };
  service.attachSessionOriginArchive(archive);
  const { adapter, calls } = originQuestionAdapter({ described: null });
  service.registerAdapter(adapter);
  const interaction = { kind: 'question', interactionId: 'i-archived' };

  assert.equal(await service.presentConversationQuestion('session-archived', interaction), true);
  assert.deepEqual(calls.presented, [[
    'bot_one',
    {
      channel: 'feishu',
      botId: 'bot_one',
      conversationKey: 'p2p:ou_old',
    },
    interaction,
    {},
  ]], 'an archived origin carries no live chatType/chatId/threadId dimensions');
  // A failed binding lookup falls through to the archive as well.
  const failing = createDeliveryService();
  failing.attachSessionOriginArchive(archive);
  const failingAdapter = originQuestionAdapter({ describeThrows: true });
  failing.registerAdapter(failingAdapter.adapter);
  assert.equal(await failing.presentConversationQuestion('session-archived', interaction), true);
  assert.equal(failingAdapter.calls.presented.length, 1);
});

test('a failed same-bot sync lookup does not hide the archived origin fallback', async () => {
  const service = createDeliveryService();
  service.attachSessionOriginArchive({
    originOf: () => ({ channel: 'feishu', botId: 'bot_one', conversationKey: 'p2p:ou_old' }),
  });
  const { adapter, calls } = originQuestionAdapter({ described: null });
  adapter.listSessionSyncTargets = async () => { throw new Error('sync registry unavailable'); };
  service.registerAdapter(adapter);

  assert.equal(await service.presentConversationQuestion('session-archived', { kind: 'question' }), true);
  assert.equal(calls.presented.length, 1);
});

test('no live binding and no archived origin answers false without presenting', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({ described: null });
  service.registerAdapter(adapter);
  service.attachSessionOriginArchive({ originOf: () => null });

  assert.equal(await service.presentConversationQuestion('session-unknown', { kind: 'question' }), false);
  assert.equal(calls.presented.length, 0);
  // Without any attached archive the behavior is identical.
  const bare = createDeliveryService();
  const bareAdapter = originQuestionAdapter({ described: null });
  bare.registerAdapter(bareAdapter.adapter);
  assert.equal(await bare.presentConversationQuestion('session-unknown', { kind: 'question' }), false);
  assert.equal(bareAdapter.calls.presented.length, 0);
  assert.equal(bareAdapter.calls.described, 1);
});

test('an adapter without the conversation question capability answers false', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({ described: ORIGIN_DESCRIPTION, withCapability: false });
  service.registerAdapter(adapter);

  assert.equal(await service.presentConversationQuestion('session-live', { kind: 'question' }), false);
  assert.equal(calls.described, 1, 'the lookup ran, the channel just cannot present');
  assert.equal(calls.presented.length, 0);
});

test('a throwing presentation is reported as false instead of failing the caller', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const service = createDeliveryService();
    const { adapter, calls } = originQuestionAdapter({
      described: ORIGIN_DESCRIPTION,
      presentThrows: Object.assign(new Error('channel offline'), { code: 'channel-offline' }),
    });
    service.registerAdapter(adapter);
    assert.equal(await service.presentConversationQuestion('session-live', { kind: 'question' }), false);
    assert.equal(calls.presented.length, 1);
    assert.ok(warnings.some(([message]) => String(message).includes('conversation question delivery unavailable')));
  } finally {
    console.warn = originalWarn;
  }
});

test('an aborted or empty request never starts a conversation question lookup', async () => {
  const service = createDeliveryService();
  const { adapter, calls } = originQuestionAdapter({ described: ORIGIN_DESCRIPTION });
  service.registerAdapter(adapter);
  const aborted = new AbortController();
  aborted.abort();

  assert.equal(await service.presentConversationQuestion('session-live', { kind: 'question' }, {
    signal: aborted.signal,
  }), false);
  assert.equal(await service.presentConversationQuestion('', { kind: 'question' }), false);
  assert.equal(await service.presentConversationQuestion(undefined, { kind: 'question' }), false);
  assert.deepEqual(calls, { described: 0, syncTargets: 0, presented: [] });
});

test('rememberConversationSession archives the origin through the attached registry', async () => {
  const recorded = [];
  const service = createDeliveryService();
  service.attachSessionOriginArchive({
    record: (sessionId, channel, origin) => {
      recorded.push([sessionId, channel, origin]);
      return true;
    },
  });
  assert.equal(service.rememberConversationSession('bot_one', 'feishu', 'p2p:ou_user', 'session-1'), true);
  assert.deepEqual(recorded, [['session-1', 'feishu', { botId: 'bot_one', conversationKey: 'p2p:ou_user' }]]);

  for (const args of [
    [undefined, 'feishu', 'p2p:ou_user', 'session-1'],
    ['bot_one', undefined, 'p2p:ou_user', 'session-1'],
    ['bot_one', 'feishu', '', 'session-1'],
    ['bot_one', 'feishu', 'p2p:ou_user', ''],
    [42, 'feishu', 'p2p:ou_user', 'session-1'],
  ]) {
    assert.equal(service.rememberConversationSession(...args), false, `expected refusal for ${JSON.stringify(args)}`);
  }
  assert.equal(recorded.length, 1);

  const throwing = createDeliveryService();
  throwing.attachSessionOriginArchive({ record: () => { throw new Error('disk full'); } });
  assert.equal(throwing.rememberConversationSession('bot_one', 'feishu', 'p2p:ou_user', 'session-1'), false);

  const bare = createDeliveryService();
  assert.equal(bare.rememberConversationSession('bot_one', 'feishu', 'p2p:ou_user', 'session-1'), false);
  const archivelessRecord = createDeliveryService();
  archivelessRecord.attachSessionOriginArchive({});
  assert.equal(archivelessRecord.rememberConversationSession('bot_one', 'feishu', 'p2p:ou_user', 'session-1'), false);
});

test('a non-object archive attachment behaves like no archive', async () => {
  const service = createDeliveryService();
  service.attachSessionOriginArchive('not-an-archive');
  const { adapter, calls } = originQuestionAdapter({ described: null });
  service.registerAdapter(adapter);
  assert.equal(await service.presentConversationQuestion('session-unknown', { kind: 'question' }), false);
  assert.equal(service.rememberConversationSession('bot_one', 'feishu', 'p2p:ou_user', 'session-1'), false);
  assert.equal(calls.presented.length, 0);
});

// ── 会话超时阈值查询（timeoutNoticeThresholdsFor）────────────────────────────

function notificationAdapter(channel, notificationFor, { listNotificationBots } = {}) {
  return createDeliveryAdapter({
    channel,
    workspaces: {
      has: () => true,
      listBotIds: () => ['bot_one', 'bot_two'],
      ...(listNotificationBots ? { listNotificationBots } : { listNotificationBots: () => ['bot_one', 'bot_two'] }),
      notificationFor,
      listDeliveryTargets: () => [],
      listSessionSyncTargets: () => [],
      listDsBotBindings: () => [],
      dsBotConversationKeys: () => [],
    },
    coreController: {
      async sendProactiveText(...args) { return { sent: true, args }; },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
}

test('timeoutNoticeThresholdsFor returns the ascending union of the opted-in thresholds per audience', async () => {
  const service = createDeliveryService();
  // bot_one 精确绑定 demo，bot_two 用目录绑定覆盖 demo：主/子阈值各不同。
  service.registerAdapter(notificationAdapter('telegram', (botId) => ({
    events: { timeout: true },
    workspaces: botId === 'bot_one' ? ['/code/www/demo'] : [],
    directories: botId === 'bot_two' ? ['/code/www'] : [],
    targets: [],
    timeoutNotice: botId === 'bot_one'
      ? { main: [90], sub: [20] }
      : { main: [45], sub: [70] },
  })));
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', false), [45, 90],
    '主会话取命中机器人 main 阈值的升序并集');
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', true), [20, 70],
    '子会话取命中机器人 sub 阈值的升序并集');
});

test('timeoutNoticeThresholdsFor dedupes the union and treats an empty list as closed', async () => {
  const service = createDeliveryService();
  // bot_one 主会话 [120,40]、子会话 [0]（全 0 = 关闭）；bot_two 主 [40,240]、子 [90]。
  service.registerAdapter(notificationAdapter('telegram', (botId) => ({
    events: { timeout: true },
    workspaces: ['/code/www/demo'],
    targets: [],
    timeoutNotice: botId === 'bot_one'
      ? { main: [120, 40], sub: [0] }
      : { main: [40, 240], sub: [90] },
  })));
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', false), [40, 120, 240],
    '并集去重升序：bot_one[40,120] + bot_two[40,240]，重复的 40 只留一条');
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', true), [90],
    'bot_one 的 sub 全为 0（关闭）不贡献，只剩 bot_two 的 90');

  // 旧 number 形状（旧文档/旧页面缓存）：读成单元素阈值列表。
  const legacy = createDeliveryService();
  legacy.registerAdapter(notificationAdapter('telegram', () => ({
    events: { timeout: true },
    workspaces: ['/code/www/demo'],
    targets: [],
    timeoutNotice: { main: 40, sub: 40 },
  })));
  assert.deepEqual(await legacy.timeoutNoticeThresholdsFor('/code/www/demo', false), [40],
    '旧 number 40 读回 [40]');

  // 空数组 = 该类型关闭：一条阈值都不贡献，调用方不得安排计时器。
  const off = createDeliveryService();
  off.registerAdapter(notificationAdapter('telegram', () => ({
    events: { timeout: true },
    workspaces: ['/code/www/demo'],
    targets: [],
    timeoutNotice: { main: [], sub: [40] },
  })));
  assert.deepEqual(await off.timeoutNoticeThresholdsFor('/code/www/demo', false), [],
    'main 为空数组（关闭）没有阈值');
  assert.deepEqual(await off.timeoutNoticeThresholdsFor('/code/www/demo', true), [40],
    '另一侧不受影响');
});

test('timeoutNoticeThresholdsFor falls back to the default and reports an empty list without listeners', async () => {
  const service = createDeliveryService();
  // 勾选 timeout 但没有 timeoutNotice 字段：读回共享默认 40（两侧同口径）。
  service.registerAdapter(notificationAdapter('telegram', () => ({
    events: { timeout: true },
    workspaces: ['/code/www/demo'],
    targets: [],
  })));
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', false), [40]);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', true), [40]);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/other', false), [],
    '未绑定路径没有监听者');

  // 未勾选 timeout 的绑定不参与并集计算（即便配了阈值）。
  service.registerAdapter(notificationAdapter('slack', () => ({
    events: { completed: true },
    workspaces: ['/code/www/demo'],
    targets: [],
    timeoutNotice: { main: [5], sub: [5] },
  })));
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', false), [40],
    '未勾选 timeout 的机器人不加入阈值');
});

test('timeoutNoticeThresholdsFor skips broken adapters and rejects unusable workspaces', async () => {
  const service = createDeliveryService();
  // notificationFor 抛错：该机器人静默跳过，查询整体返回 [] 而不是抛出。
  service.registerAdapter(notificationAdapter('telegram', () => {
    throw Object.assign(new Error('store closed'), { code: 'store-closed' });
  }));
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('/code/www/demo', false), []);

  // listNotificationBots 抛错：整个 adapter 静默跳过。
  const brokenBots = createDeliveryService();
  brokenBots.registerAdapter(notificationAdapter('slack', () => ({
    events: { timeout: true },
    workspaces: ['/code/www/demo'],
    targets: [],
    timeoutNotice: { main: [10], sub: [10] },
  }), { listNotificationBots: () => { throw new Error('bot list down'); } }));
  assert.deepEqual(await brokenBots.timeoutNoticeThresholdsFor('/code/www/demo', true), []);

  // 非字符串或空工作区：直接 []，不发生查询。
  assert.deepEqual(await service.timeoutNoticeThresholdsFor('', false), []);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor(undefined, true), []);
});

// ── 提问通知的纯文本兜底（questionNoticeText）────────────────────────────
// 没有提问卡能力的渠道走 presentWorkspaceQuestion 的文本兜底：带 questionNotice
// 时字段块前置为「字段块+空行+正文」；不带时输出与改动前逐字一致。

function questionFallbackAdapter() {
  const adapter = memoryAdapter();
  // 故意不实现 presentNotificationQuestion：渠道没有提问卡能力，只能走纯文本。
  Object.assign(adapter, {
    listNotificationBots: () => ['bot_one'],
    notificationConfig: () => ({
      events: { question: true },
      workspaces: ['/code/www/demo'],
      targets: [],
    }),
  });
  return adapter;
}

async function questionFallbackService() {
  const service = createDeliveryService();
  const adapter = questionFallbackAdapter();
  service.registerAdapter(adapter);
  await service.createTarget('bot_one', { targetId: 'tgt_q', kind: 'chat', route: { chatId: '42' } });
  return { service, adapter };
}

test('workspace question text fallback prefixes the notice fields and keeps the body', async () => {
  const { service, adapter } = await questionFallbackService();
  const question = { id: 'q1', question: '继续部署吗？', options: [{ label: '继续' }, { label: '取消' }] };
  const interaction = {
    kind: 'question',
    interactionId: 'i-fallback',
    payload: { questions: [question] },
    questionNotice: { workspaceLabel: '演示工作区（/code/www/demo）', firstPrompt: '部署前先跑测试吗？' },
  };
  assert.equal(await service.presentWorkspaceQuestion('session-1', '/code/www/demo', interaction), true);
  assert.equal(adapter.sends.length, 1);
  const body = harnessQuestionText(question, 0, 1, { hasButtons: false });
  assert.equal(
    adapter.sends[0][2],
    `工作区：演示工作区（/code/www/demo）\n首条提示词：部署前先跑测试吗？\n\n${body}`,
  );
});

test('workspace question text fallback stays byte-identical without questionNotice', async () => {
  const { service, adapter } = await questionFallbackService();
  const question = { id: 'q1', question: '继续部署吗？', options: [{ label: '继续' }, { label: '取消' }] };
  // 改动前形态：正文就是 harnessQuestionText 的逐字输出，前后都不多一个字节。
  await service.presentWorkspaceQuestion('session-1', '/code/www/demo', {
    kind: 'question', interactionId: 'i-plain', payload: { questions: [question] },
  });
  assert.equal(adapter.sends[0][2], harnessQuestionText(question, 0, 1, { hasButtons: false }));

  // 没有问题可发时保持桌面端兜底句，questionNotice 不泄漏进文本。
  await service.presentWorkspaceQuestion('session-1', '/code/www/demo', {
    kind: 'question', interactionId: 'i-empty', payload: { questions: [] },
    questionNotice: { workspaceLabel: '演示工作区', firstPrompt: '开场那条' },
  });
  assert.equal(adapter.sends[1][2], t('本会话有问题等待回答，请在桌面端回答。'));
});

// ── IM 创建的会话：来源会话/话题 → 事件通知投递目标 ──────────────────────

test('resolveSessionOriginTarget maps a live managed-topic binding into a notice target', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter({ channel: 'feishu', botId: 'bot_one' });
  adapter.describeConversationBySession = async () => ({
    channel: 'feishu', botId: 'bot_one', botName: 'B',
    conversationKey: 'group:oc_x:managed:om_root',
    chatType: 'group', chatId: 'oc_x', threadId: null, senderId: null,
  });
  adapter.originTarget = (key) => ({
    targetId: '__origin__', conversationKey: key,
    kind: 'group', route: { chatId: 'oc_x' },
    topic: { kind: 'managed', scope: 'group:oc_x', id: 'om_root', rootMessageId: 'om_root' },
  });
  service.registerAdapter(adapter);
  const origin = await service.resolveSessionOriginTarget('session-1');
  assert.equal(origin.channel, 'feishu');
  assert.equal(origin.botId, 'bot_one');
  assert.equal(origin.targetId, '__origin_notice__');
  assert.deepEqual(origin.target, {
    targetId: '__origin_notice__', kind: 'group', route: { chatId: 'oc_x' },
  });
  assert.deepEqual(origin.originTopic, {
    conversationKey: 'group:oc_x:managed:om_root', rootMessageId: 'om_root',
  });
  assert.deepEqual(origin.route, { chatId: 'oc_x' });
});

test('resolveSessionOriginTarget falls back to the archived origin and degrades plain chat keys', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter({ channel: 'feishu', botId: 'bot_one' });
  adapter.describeConversationBySession = async () => null;
  adapter.originTarget = (key) => ({
    targetId: '__origin__', conversationKey: key,
    kind: 'user', route: { openId: 'ou_user' },
  });
  service.registerAdapter(adapter);
  service.attachSessionOriginArchive({
    originOf: () => ({ channel: 'feishu', botId: 'bot_one', conversationKey: 'p2p:ou_user' }),
  });
  const origin = await service.resolveSessionOriginTarget('session-2');
  assert.equal(origin.targetId, '__origin_notice__');
  assert.equal(origin.originTopic, null, 'plain chat keys have no topic to thread into');
  assert.deepEqual(origin.target.route, { openId: 'ou_user' });
});

test('resolveSessionOriginTarget answers null when a session has no IM origin', async () => {
  const service = createDeliveryService();
  const adapter = memoryAdapter({ channel: 'feishu', botId: 'bot_one' });
  adapter.describeConversationBySession = async () => null;
  adapter.originTarget = () => ({ targetId: '__origin__', kind: 'user', route: { openId: 'ou_user' } });
  service.registerAdapter(adapter);
  assert.equal(await service.resolveSessionOriginTarget('session-3'), null);
  assert.equal(await service.resolveSessionOriginTarget(''), null);
  assert.equal(await service.resolveSessionOriginTarget(null), null);
});

test('registeredChannelCount 只读反映已注册渠道适配器数量', () => {
  const service = createDeliveryService();
  assert.equal(service.registeredChannelCount(), 0,
    `初始没有任何适配器，registeredChannelCount()=${service.registeredChannelCount()} 应为 0`);
  const telegram = memoryAdapter({ channel: 'telegram' });
  const disposeTelegram = service.registerAdapter(telegram);
  assert.equal(service.registeredChannelCount(), 1,
    `注册 1 个渠道后 registeredChannelCount()=${service.registeredChannelCount()} 应为 1`);
  const slack = memoryAdapter({ channel: 'slack' });
  const disposeSlack = service.registerAdapter(slack);
  assert.equal(service.registeredChannelCount(), 2,
    `第 2 个渠道注册后 registeredChannelCount()=${service.registeredChannelCount()} 应为 2`);
  // 同渠道重复注册是整体替换，不是叠加。
  const replacement = memoryAdapter({ channel: 'telegram', botId: 'bot_two' });
  const disposeReplacement = service.registerAdapter(replacement);
  assert.equal(service.registeredChannelCount(), 2,
    `同渠道替换后 registeredChannelCount()=${service.registeredChannelCount()} 仍应为 2`);
  assert.equal(disposeTelegram(), false,
    `被替换的旧 telegram 句柄应失效返回 false，dispose()=${disposeTelegram()}`);
  assert.equal(disposeReplacement(), true,
    `现任 telegram 句柄注销应返回 true，dispose()=${disposeReplacement()}`);
  assert.equal(service.registeredChannelCount(), 1,
    `注销一个渠道后 registeredChannelCount()=${service.registeredChannelCount()} 应为 1`);
  assert.equal(disposeSlack(), true,
    `slack 句柄注销应返回 true，dispose()=${disposeSlack()}`);
  assert.equal(service.registeredChannelCount(), 0,
    `全部注销后 registeredChannelCount()=${service.registeredChannelCount()} 应回到 0`);
});
