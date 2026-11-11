import { managementFetch } from './fixtures/management-rpc.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DELIVERY_RPC_CHANNEL,
  DELIVERY_TEST_MESSAGE,
  createDeliveryRpcHandler,
  installDeliveryRpc,
} from '../plugin-src/host/delivery-rpc.mjs';

function serviceFixture() {
  const calls = [];
  const service = {};
  for (const method of [
    'send',
    'listTargets',
    'listSuggestions',
    'createTarget',
    'updateTarget',
    'deleteTarget',
    'setSessionSync',
  ]) {
    service[method] = async (...args) => {
      calls.push([method, ...args]);
      return { method };
    };
  }
  return { service, calls };
}

test('delivery RPC forwards all endpoints and both target.test payloads to the shared service', async () => {
  const { service, calls } = serviceFixture();
  const handle = createDeliveryRpcHandler(service);
  const signal = new AbortController().signal;
  const target = {
    targetId: 'daily-report',
    name: 'Daily report',
    kind: 'group',
    route: { chatId: 'chat-one' },
  };
  const replacement = { kind: 'group', route: { chatId: 'chat-two' } };
  const draft = { kind: 'group', route: { chatId: 'chat-draft' } };

  for (const [endpoint, payload] of [
    ['message.send', { botId: 'bot_one', targetId: 'daily-report', text: 'hello' }],
    ['target.list', { botId: 'bot_one' }],
    ['target.suggestion.list', { botId: 'bot_one' }],
    ['target.create', { botId: 'bot_one', target }],
    ['target.update', { botId: 'bot_one', targetId: 'daily-report', target: replacement }],
    ['target.delete', { botId: 'bot_one', targetId: 'daily-report' }],
    ['target.session-sync.set', {
      botId: 'bot_one', targetId: 'daily-report', enabled: true,
    }],
    ['target.test', { botId: 'bot_one', targetId: 'daily-report' }],
    ['target.test', { botId: 'bot_one', target: draft }],
  ]) {
    assert.equal((await handle(endpoint, payload, signal)).ok, true);
  }
  assert.deepEqual(calls, [
    ['send', 'bot_one', 'daily-report', 'hello', { signal }],
    ['listTargets', 'bot_one'],
    ['listSuggestions', 'bot_one'],
    ['createTarget', 'bot_one', target],
    ['updateTarget', 'bot_one', 'daily-report', replacement],
    ['deleteTarget', 'bot_one', 'daily-report'],
    ['setSessionSync', 'bot_one', 'daily-report', true],
    ['send', 'bot_one', 'daily-report', DELIVERY_TEST_MESSAGE, { signal }],
    ['send', 'bot_one', draft, DELIVERY_TEST_MESSAGE, { signal }],
  ]);
});

test('delivery RPC rejects unknown, missing, and extra fields before calling the service', async () => {
  const { service, calls } = serviceFixture();
  const handle = createDeliveryRpcHandler(service);
  for (const [endpoint, payload] of [
    ['unknown', {}],
    ['message.send', { botId: 'bot_one', targetId: 'target', text: 'hello', sessionId: 'no' }],
    ['message.send', { botId: 'bot_one', targetId: 'target', text: '   ' }],
    ['target.list', { botId: '../bot' }],
    ['target.suggestion.list', { botId: 'bot_one', sessionId: 'no' }],
    ['target.create', {
      botId: 'bot_one',
      target: { targetId: 'bad target', kind: 'group', route: { chatId: 'one' } },
    }],
    ['target.update', {
      botId: 'bot_one',
      targetId: 'old',
      target: { targetId: 'new', kind: 'group', route: { chatId: 'one' } },
    }],
    ['target.delete', { botId: 'bot_one', targetId: 'target', confirm: true }],
    ['target.session-sync.set', { botId: 'bot_one', targetId: 'target', enabled: 'yes' }],
    ['target.session-sync.set', {
      botId: 'bot_one', targetId: 'target', enabled: true, sessionId: 'no',
    }],
    ['target.test', ['bot_one', 'target']],
    ['target.test', { botId: 'bot_one', targetId: 'target', target: {
      kind: 'group', route: { chatId: 'one' },
    } }],
    ['target.test', { botId: 'bot_one', target: {
      targetId: 'target', kind: 'group', route: { chatId: 'one' },
    } }],
    ['target.test', { botId: 'bot_one', target: {
      name: 'Draft', kind: 'group', route: { chatId: 'one' },
    } }],
    ['target.test', { botId: 'bot_one', target: { kind: 'group' } }],
  ]) {
    assert.equal((await handle(endpoint, payload)).error.code, 'bad-request');
  }
  assert.deepEqual(calls, []);
});

test('delivery RPC returns only stable public errors and handles pre-cancelled calls', async () => {
  const { service } = serviceFixture();
  service.listTargets = async () => {
    throw new Error('token=secret /Users/private/workspaces.json');
  };
  const handle = createDeliveryRpcHandler(service);
  assert.deepEqual(await handle('target.list', { botId: 'bot_one' }), {
    ok: false,
    error: { code: 'delivery-failed', message: 'delivery-failed', details: {} },
  });

  const abort = new AbortController();
  abort.abort();
  assert.deepEqual(await handle('target.list', { botId: 'bot_one' }, abort.signal), {
    ok: false,
    error: { code: 'cancelled', message: 'cancelled', details: {} },
  });
});

test('delivery RPC uses its own channel and accepts Harness-admitted LAN requests by default', async () => {
  const { service } = serviceFixture();
  const calls = [];
  installDeliveryRpc({
    connection: { fetch: managementFetch((...args) => calls.push(args)) },
  }, service);
  assert.equal(calls[0][0], DELIVERY_RPC_CHANNEL);
  assert.equal(typeof calls[0][1], 'function');
  assert.deepEqual(await calls[0][1]('target.list', { botId: 'bot_one' }, undefined, {
    host: '192.168.1.100:3080', origin: 'http://192.168.1.100:3080',
  }), { ok: true, value: { method: 'listTargets' } });
});

test('notification.set accepts the startup event key and still rejects unknown keys', async () => {
  const { service } = serviceFixture();
  service.setNotification = async () => ({ saved: true });
  const handle = createDeliveryRpcHandler(service);
  const payloadWith = (events) => ({
    botId: 'bot_one',
    config: { events, workspaces: [], directories: [], targets: [] },
  });
  assert.equal((await handle('notification.set', payloadWith({ startup: true }))).ok, true);
  assert.equal((await handle('notification.set', payloadWith({ completed: true, startup: false }))).ok, true);
  const rejected = await handle('notification.set', payloadWith({ done: true }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'bad-request');
});

test('notification.set accepts timeoutNotice arrays as well as the legacy number shape', async () => {
  const { service } = serviceFixture();
  const setCalls = [];
  service.setNotification = async (botId, config) => {
    setCalls.push(config);
    return { saved: true };
  };
  const handle = createDeliveryRpcHandler(service);
  const events = {
    completed: false, failed: false, question: false,
    timeout: true, startup: false, shutdown: false, crash: false,
  };
  const config = {
    events,
    workspaces: [],
    directories: [],
    targets: [],
    timeoutNotice: { main: [1], sub: [10_080] },
  };
  const accepted = await handle('notification.set', { botId: 'bot_one', config });
  assert.equal(accepted.ok, true, '数组形状的 timeoutNotice 与 timeout 事件键放行');
  assert.deepEqual(setCalls[0], config, '放行的配置原样转发给 service');

  // 旧 number 形状（缓存页面）与关闭语义（0 / [0] / []）同样放行。
  for (const goodTimeoutNotice of [
    { main: 40, sub: 40 },
    { main: 0 },
    { main: [0] },
    { main: [] },
  ]) {
    const ok = await handle('notification.set', {
      botId: 'bot_one',
      config: { events, timeoutNotice: goodTimeoutNotice },
    });
    assert.equal(ok.ok, true, `timeoutNotice ${JSON.stringify(goodTimeoutNotice)} 应放行`);
  }

  // 部分字段也放行：缺省键由存储层补默认（RPC 与 store 同一份 allowed 口径）。
  assert.equal((await handle('notification.set', {
    botId: 'bot_one',
    config: { events: { timeout: true }, timeoutNotice: { main: [70] } },
  })).ok, true);

  // 非法值整单拒绝：负数、超上限、小数、非数字项、混合类型项、null、超 16 条、
  // 多余键、顶层字符串、顶层数组。
  for (const badTimeoutNotice of [
    { main: 40, sub: 10_081 },
    { main: 1.5 },
    { main: -1 },
    { main: [10081] },
    { main: ['40'] },
    { main: [40, '40'] },
    { main: Array(17).fill(1) },
    { main: null },
    { main: 40, extra: 1 },
    '40',
    [],
  ]) {
    const rejected = await handle('notification.set', {
      botId: 'bot_one',
      config: { events: { timeout: true }, timeoutNotice: badTimeoutNotice },
    });
    assert.equal(rejected.ok, false, `timeoutNotice ${JSON.stringify(badTimeoutNotice)} 应整单拒绝`);
    assert.equal(rejected.error.code, 'bad-request');
  }
  assert.equal((await handle('notification.set', {
    botId: 'bot_one',
    config: { events: { timeout: true, done: true } },
  })).error.code, 'bad-request', '未知事件键依旧拒绝');
  assert.equal(setCalls.length, 6, '被拒绝的请求不会触达 service');
});

test('notification bindings accept ssh:// remote entries exactly like the store', async () => {
  const { service, calls } = serviceFixture();
  service.setNotification = async (botId, config) => {
    calls.push(config);
    return { saved: true };
  };
  const handle = createDeliveryRpcHandler(service);
  const events = { completed: true };
  // 与存储层 normalizeNotificationPaths、设置页 isBindableDirectory 同一口径：
  // 本地绝对路径与 `ssh://<别名>/<路径>` 远程键都放行——远程工作区本来就没有
  // 本地路径，只认 isAbsolute 会让「存储层能存、RPC 却拒」变成一句英文报错。
  const config = {
    events,
    workspaces: ['ssh://win/D:/code/www/my/proj'],
    directories: ['ssh://win/D:/code/www', '/code/www'],
    targets: [],
    timeoutNotice: { main: [40], sub: [40] },
  };
  const accepted = await handle('notification.set', { botId: 'bot_one', config });
  assert.equal(accepted.ok, true, 'ssh:// 远程工作区绑定应被宿主接受');
  assert.deepEqual(calls[0], config, '放行的配置原样转发给 service');

  // ssh:// 只有在带主机名与路径时才成立；其余非法条目继续整单拒绝。
  for (const [field, entry] of [
    ['workspaces', 'relative/dir'],
    ['directories', 'ssh:///no-host'],
    ['directories', 'ssh://host'],
    ['workspaces', ''],
    ['directories', 42],
  ]) {
    const rejected = await handle('notification.set', {
      botId: 'bot_one',
      config: { events, [field]: [entry] },
    });
    assert.equal(rejected.ok, false, `${field}=${JSON.stringify(entry)} 应继续拒绝`);
    assert.equal(rejected.error.code, 'bad-request');
  }
});

test('notification.set accepts the additive all switch and rejects non-boolean values', async () => {
  const { service, calls } = serviceFixture();
  service.setNotification = async (botId, config) => {
    calls.push(config);
    return { saved: true };
  };
  const handle = createDeliveryRpcHandler(service);
  const events = { completed: true };
  // all:true（两个列表为空）放行，并原样转发给 service。
  const config = { events, all: true, workspaces: [], directories: [], targets: [] };
  const accepted = await handle('notification.set', { botId: 'bot_one', config });
  assert.equal(accepted.ok, true, 'all:true 应放行');
  assert.deepEqual(calls.at(-1), config, '放行的配置原样转发给 service');

  // 缺省键放行（存储层补 false）；显式 false 同样放行——RPC 与存储层同一口径。
  assert.equal((await handle('notification.set', {
    botId: 'bot_one',
    config: { events },
  })).ok, true);
  assert.equal((await handle('notification.set', {
    botId: 'bot_one',
    config: { events, all: false },
  })).ok, true);

  // 非布尔整单拒绝：字符串、数字、null。
  for (const bad of ['true', 1, null]) {
    const rejected = await handle('notification.set', {
      botId: 'bot_one',
      config: { events, all: bad },
    });
    assert.equal(rejected.ok, false, `all=${JSON.stringify(bad)} 应整单拒绝`);
    assert.equal(rejected.error.code, 'bad-request');
  }
  assert.equal(calls.length, 3, '被拒绝的请求不会触达 service');
});

test('notification.get accepts the bot ids the channels actually generate', async () => {
  const { service } = serviceFixture();
  service.getNotification = async (botId) => ({ botId, config: null, targets: [] });
  const handle = createDeliveryRpcHandler(service);
  for (const botId of [
    'bot_e6587e698c9a42839407ec7fdcb55dd7', // 飞书 provisioning：bot_<uuid 去横线>
    'feishu_0123456789abcdef01234567', // 令牌渠道：<前缀>_<sha256 前 24 位>
    'tg_0123456789abcdef01234567',
  ]) {
    assert.equal((await handle('notification.get', { botId })).ok, true, botId);
  }
});

test('bad requests keep the bad-request code but carry an actionable Chinese message', async () => {
  const { service } = serviceFixture();
  const handle = createDeliveryRpcHandler(service);

  const unknown = await handle('notification.get.legacy', { botId: 'bot_one' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'bad-request', '错误码语义不变');
  assert.match(unknown.error.message, /宿主没有提供「notification\.get\.legacy」接口/u);
  assert.match(unknown.error.message, /重启 DSH/u, '告诉用户更新/重启，而不是英文原句');

  const invalid = await handle('notification.get', { botId: 'bot_one', channel: 'feishu' });
  assert.equal(invalid.error.code, 'bad-request');
  assert.match(invalid.error.message, /[\u3400-\u9fff]/u, '消息是中文，不把英文原文透传给用户');
  assert.doesNotMatch(invalid.error.message, /Invalid delivery request/u);
  assert.deepEqual(invalid.error.details, {});
});

// 上游 @xmanrui/dsh-im（5.9 / 5.10）没有事件通知与可选模型接口：合并上游时如果
// 整份 delivery-rpc.mjs 被上游版本覆盖，设置页就会从「有数据」退化成一句
// bad-request。这里用功能级断言把 fork 自己的接口钉住。
test('fork-only settings endpoints stay reachable through the delivery RPC', async () => {
  const { service } = serviceFixture();
  service.getNotification = async (botId) => ({ botId, config: null, targets: [] });
  service.setNotification = async (botId, config) => ({ botId, config });
  service.getModelOptions = async (botId) => ({ botId, models: null });
  service.setModelOptions = async (botId, models) => ({ botId, models });
  const handle = createDeliveryRpcHandler(service, {
    listWorkspaces: async () => [{ path: '/code/www/my/github/dsh-im' }],
  });

  assert.deepEqual(await handle('notification.get', { botId: 'bot_one' }), {
    ok: true,
    value: { botId: 'bot_one', config: null, targets: [] },
  });
  assert.deepEqual(await handle('notification.set', {
    botId: 'bot_one',
    config: { events: { completed: true } },
  }), { ok: true, value: { botId: 'bot_one', config: { events: { completed: true } } } });
  assert.deepEqual(await handle('workspace.list', {}), {
    ok: true,
    value: [{ path: '/code/www/my/github/dsh-im' }],
  });
  assert.deepEqual(await handle('bot.model-options.get', { botId: 'bot_one' }), {
    ok: true,
    value: { botId: 'bot_one', models: null },
  });
  assert.deepEqual(await handle('bot.model-options.set', { botId: 'bot_one', models: [] }), {
    ok: true,
    value: { botId: 'bot_one', models: [] },
  });
});
