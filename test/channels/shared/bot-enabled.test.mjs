// 单机器人启用/停用（enabled）的回归用例。
//
// 覆盖三类最容易回退的点：
// 1. 配置归一化保留 enabled（白名单式重写会丢字段）；
// 2. 控制器只给启用的机器人建连，计数只算启用的那几台；
// 3. 启动探测：全部停用仍然算「已配置」，不会退回懒加载。

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TelegramConfigStore, deriveTelegramBotIdentity } from '../../../src/channels/telegram/config-store.mjs';
import { TelegramController } from '../../../src/channels/telegram/telegram-controller.mjs';
import { PluginConfigStore } from '../../../src/channels/feishu/plugin-config-store.mjs';
import { probeChannelStartup } from '../../../plugin-src/host/channels/shared/channel-startup-probe.mjs';
import { createTokenChannelApi } from '../../../plugin-src/client/channels/shared/token-api.js';

const TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123456';

function credentials() {
  const values = new Map();
  return {
    values,
    async resolve(ref) {
      return values.has(ref) ? { value: values.get(ref), source: 'test' } : undefined;
    },
    async set(ref, value) { values.set(ref, value); },
    async unset(ref) { values.delete(ref); },
  };
}

function botRecord(platformId, name, extra = {}) {
  const identity = deriveTelegramBotIdentity(platformId);
  return {
    botId: identity.botId,
    platformId,
    tokenRef: identity.tokenRef,
    name,
    username: name,
    createdAt: '2026-12-04T00:00:00.000Z',
    ...extra,
  };
}

test('token 配置归一化保留显式停用，缺省不补写键', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-bot-enabled-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'config.json');
  const enabledBot = botRecord('111111111', 'enabled-bot');
  const disabledBot = botRecord('222222222', 'disabled-bot', { enabled: false });
  await writeFile(path, `${JSON.stringify({ version: 1, bots: [enabledBot, disabledBot] }, null, 2)}\n`);

  const store = await new TelegramConfigStore(path).load();
  const [enabled, disabled] = store.list();
  assert.equal(enabled.enabled, undefined, '缺字段不补写 enabled');
  assert.equal(disabled.enabled, false);

  // 改一条别的设置（名称/用户名）再保存：enabled 不能丢。
  await store.save({ ...enabled, name: 'renamed-enabled' });
  await store.save({ ...disabled, name: 'renamed-disabled' });
  const restored = await new TelegramConfigStore(path).load();
  const [first, second] = restored.list();
  assert.equal(first.name, 'renamed-enabled');
  assert.equal(first.enabled, undefined);
  assert.equal(second.name, 'renamed-disabled');
  assert.equal(second.enabled, false, '保存路径必须保留 enabled:false');
  assert.match(await readFile(path, 'utf8'), /"enabled": false/);
});

test('飞书配置归一化保留 enabled', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-feishu-enabled-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'config.json');
  const bot = {
    id: 'bot_aaaaaaaaaaaaaaaaaaaaaaaa',
    appId: 'cli_test_app',
    secretRef: 'DSH_FEISHU_APP_SECRET_TEST',
    ownerOpenIds: ['ou_owner'],
    enabled: false,
  };
  await writeFile(path, `${JSON.stringify({ version: 2, bots: [bot] }, null, 2)}\n`);
  const store = await new PluginConfigStore(path).load();
  assert.equal(store.list()[0].enabled, false);
  await store.saveBot({ ...store.list()[0], botName: 'renamed' });
  const reloaded = await new PluginConfigStore(path).load();
  assert.equal(reloaded.list()[0].botName, 'renamed');
  assert.equal(reloaded.list()[0].enabled, false);
});

test('控制器只给启用的机器人建连，计数不误报', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-controller-enabled-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'config.json');
  const enabledBot = botRecord('111111111', 'enabled-bot');
  const disabledBot = botRecord('222222222', 'disabled-bot', { enabled: false });
  await writeFile(path, `${JSON.stringify({ version: 1, bots: [enabledBot, disabledBot] }, null, 2)}\n`);

  const credentialStore = credentials();
  credentialStore.values.set(enabledBot.tokenRef, TOKEN);
  credentialStore.values.set(disabledBot.tokenRef, TOKEN);
  const started = [];
  const controller = new TelegramController({
    credentials: credentialStore,
    configStore: await new TelegramConfigStore(path).load(),
    inspectToken: async () => ({ platformId: '111111111', name: 'bot' }),
    createRuntime: async ({ botId }) => {
      started.push(botId);
      return {
        status: {
          ready: true,
          connectionState: 'connected',
          harnessReachable: true,
          lastCheckedAt: 10,
        },
        async start() {},
        async stop() {},
      };
    },
  });

  const status = await controller.initialize();
  assert.deepEqual(started, [enabledBot.botId], '停用的机器人不建连');
  assert.equal(status.bots.length, 2, '停用的机器人仍然出现在列表里');
  assert.equal(status.bots.find((bot) => bot.botId === disabledBot.botId).state, 'disabled');
  assert.equal(status.bots.find((bot) => bot.botId === disabledBot.botId).enabled, false);
  assert.equal(status.totals.configured, 1, 'configured 只算启用的机器人');
  assert.equal(status.totals.connected, 1);
  assert.equal(status.totals.disabled, 1);

  // 停用的机器人不能被重连接口绕过去拉起来。
  await assert.rejects(
    () => controller.reconnectBot(disabledBot.botId),
    (error) => error.code === 'bot-disabled',
  );

  // 启用：保存后立刻建连，不需要看护重试。
  const enabledAgain = await controller.setBotEnabled(disabledBot.botId, true);
  assert.equal(enabledAgain.totals.configured, 2);
  assert.equal(enabledAgain.bots.find((bot) => bot.botId === disabledBot.botId).enabled, true);
  assert.ok(started.includes(disabledBot.botId));

  // 停用：先落盘、再停连接，计数回到 1。
  const disabledAgain = await controller.setBotEnabled(disabledBot.botId, false);
  assert.equal(disabledAgain.totals.configured, 1);
  assert.equal(disabledAgain.bots.find((bot) => bot.botId === disabledBot.botId).state, 'disabled');
  const persisted = await new TelegramConfigStore(path).load();
  assert.equal(persisted.get(disabledBot.botId).enabled, false);
});

test('启动探测：全部停用仍算已配置，只把可建连数量算 0', async (t) => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-im-probe-enabled-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const directory = join(dshHome, 'integrations', 'dsh-telegram');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.json'), `${JSON.stringify({
    version: 1,
    bots: [
      botRecord('111111111', 'a', { enabled: false }),
      botRecord('222222222', 'b', { enabled: false }),
    ],
  }, null, 2)}\n`);

  const probe = await probeChannelStartup({ dshHome }, 'telegram');
  assert.equal(probe.configured, true, '停用不是「没配过」');
  assert.equal(probe.botCount, 0);
  assert.equal(probe.disabledCount, 2);
  assert.equal(probe.reason, 'bots-all-disabled');
});

test('客户端归一化保留 enabled，停用不计入在线/已配置', () => {
  const api = createTokenChannelApi('Telegram', ' Bot API 长轮询');
  const snapshot = api.normalizeSnapshot({
    revision: 3,
    bots: [
      {
        botId: 'bot_enabled',
        connected: true,
        configured: true,
        state: 'connected',
        bot: { name: 'A' },
        health: { summary: 'ok' },
      },
      {
        botId: 'bot_disabled',
        connected: false,
        enabled: false,
        state: 'disabled',
        bot: { name: 'B' },
        health: { summary: '' },
      },
    ],
  });
  const disabled = snapshot.bots.find((bot) => bot.botId === 'bot_disabled');
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.state, 'disabled');
  assert.equal(snapshot.totals.configured, 1);
  assert.equal(snapshot.totals.connected, 1);
  assert.equal(snapshot.totals.disabled, 1);
});
