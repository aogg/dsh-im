import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Context } from '@deepseek-ai/cordis';

import { setImHostLanguage } from '../src/channels/shared/i18n.mjs';
import { createImHostPlugin, inject, name } from '../plugin-src/host/index.mjs';

const NO_CHANNELS = Object.freeze({
  applyFeishu: async () => {}, applyWeixin: async () => {}, applyDingtalk: async () => {},
  applyWecom: async () => {}, applyWecomApp: async () => {}, applyQq: async () => {},
  applySlack: async () => {}, applyDiscord: async () => {}, applyWhatsapp: async () => {},
  applyIMessage: async () => {}, applyOffice: async () => {},
});

test('Host resolves the bot message language before channels start and serves its RPC', async () => {
  const order = [];
  let resolved = false;
  const controller = {
    apply: () => ({}),
    snapshot: () => ({}),
    mirror: async () => ({}),
    ready: Promise.resolve().then(() => { resolved = true; }),
  };
  const plugin = createImHostPlugin({
    ...NO_CHANNELS,
    createDeliveryService: () => ({}),
    installUpdateRpc: () => {}, installInboundTtlRpc: () => {},
    installDeliveryRpc: () => {}, installDeliveryHttp: () => {},
    installSessionSyncCoordinator: () => {},
    installHostLanguage: (_ctx, config) => {
      order.push(['language', config.language]);
      return controller;
    },
    installHostLanguageRpc: (_ctx, given, authority) => {
      order.push(['language-rpc', given === controller, authority]);
    },
    installSidebarSettingsRpc: (_ctx, { config }) => {
      order.push(['sidebar-rpc', config.rpcAuthority, config.language]);
    },
    applyTelegram: async () => { order.push(['telegram', resolved]); },
  });

  await plugin.apply({ connection: { fetch: {} } }, {
    language: 'en',
    rpcAuthority: 'trusted-host',
    telegram: {},
  });

  assert.deepEqual(order[0], ['language', 'en']);
  assert.deepEqual(order.find(([kind]) => kind === 'language-rpc'),
    ['language-rpc', true, 'trusted-host']);
  assert.deepEqual(order.find(([kind]) => kind === 'sidebar-rpc'),
    ['sidebar-rpc', 'trusted-host', 'en']);
  assert.deepEqual(order.find(([kind]) => kind === 'telegram'), ['telegram', true]);
});

test('Host composes IM channels and the AI Office connector inside one plugin context', async () => {
  const calls = [];
  const deliveryService = { marker: 'shared-delivery-service' };
  const plugin = createImHostPlugin({
    createDeliveryService: () => deliveryService,
    applyFeishu: async (ctx, config) => calls.push(['feishu', ctx, config]),
    applyWeixin: async (ctx, config) => calls.push(['weixin', ctx, config]),
    applyDingtalk: async (ctx, config) => calls.push(['dingtalk', ctx, config]),
    applyWecom: async (ctx, config) => calls.push(['wecom', ctx, config]),
    applyQq: async (ctx, config) => calls.push(['qq', ctx, config]),
    applySlack: async (ctx, config) => calls.push(['slack', ctx, config]),
    applyTelegram: async (ctx, config) => calls.push(['telegram', ctx, config]),
    applyDiscord: async (ctx, config) => calls.push(['discord', ctx, config]),
    applyWhatsapp: async (ctx, config) => calls.push(['whatsapp', ctx, config]),
    applyIMessage: async (ctx, config) => calls.push(['imessage', ctx, config]),
    applyOffice: async (ctx, config) => calls.push(['office', ctx, config]),
  });
  const ctx = { marker: 'shared-context' };
  const config = {
    rpcAuthority: 'trusted-host',
    groupByAgentPreset: true,
    feishu: { domain: 'feishu', groupByAgentPreset: false },
    weixin: { timeout: 30 },
    dingtalk: { replyTimeoutMs: 60_000 },
    wecom: { replyTimeoutMs: 60_000 },
    qq: { replyTimeoutMs: 60_000 },
    slack: { replyTimeoutMs: 60_000 },
    telegram: { replyTimeoutMs: 60_000 },
    discord: { replyTimeoutMs: 60_000 },
    whatsapp: { replyTimeoutMs: 60_000 },
    imessage: { replyTimeoutMs: 60_000 },
    office: { heartbeatSeconds: 30 },
  };

  await plugin.apply(ctx, config);

  assert.equal(name, 'dsh-im-host');
  assert.deepEqual(inject, [
    'connection',
    'credentials',
    'typertGateway',
  ]);
  // Feishu additionally receives the process-wide assistant-hub option and
  // workspace-switch option registries (the additive extension points), and
  // Telegram additionally receives the workspace-switch one (its workspace
  // keyboard card is rendered by the shared text bridge). Every other channel
  // config keeps the exact shape it had before those existed, and Telegram does
  // NOT get the assistant-hub registry.
  const [feishuCall, ...otherCalls] = calls;
  assert.equal(feishuCall[0], 'feishu');
  assert.equal(feishuCall[1], ctx);
  const { assistantOptions, workspaceSwitchOptions, ...feishuConfig } = feishuCall[2];
  assert.equal(typeof assistantOptions?.collect, 'function');
  assert.equal(typeof assistantOptions?.register, 'function');
  assert.equal(typeof workspaceSwitchOptions?.collect, 'function');
  assert.equal(typeof workspaceSwitchOptions?.register, 'function');
  // 渠道配置里多了一个宿主下发的 `onDemandStartup: true`（未配置机器人的渠道只挂
  // 管理 RPC、不创建 production，见 test/host-channel-lazy-startup.test.mjs）。
  assert.deepEqual(feishuConfig, {
    groupByAgentPreset: true, ...config.feishu, onDemandStartup: true,
    rpcAuthority: 'trusted-host', deliveryService,
  });
  const telegramCall = otherCalls.find(([channel]) => channel === 'telegram');
  assert.ok(telegramCall, 'the telegram channel was activated');
  const {
    workspaceSwitchOptions: telegramWorkspaceSwitchOptions,
    ...telegramConfig
  } = telegramCall[2];
  assert.equal(Object.hasOwn(telegramCall[2], 'assistantOptions'), false,
    'the assistant-hub registry stays Feishu-only');
  assert.ok(telegramWorkspaceSwitchOptions === workspaceSwitchOptions,
    'telegram receives the same process-wide workspace-switch registry');
  // Every other channel call stays exactly as before; only Telegram's entry gets
  // its registry stripped for the comparison below.
  const comparableCalls = otherCalls.map((call) => (
    call === telegramCall ? ['telegram', ctx, telegramConfig] : call
  ));
  assert.deepEqual(comparableCalls, [
    ['weixin', ctx, { groupByAgentPreset: true, ...config.weixin, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['dingtalk', ctx, { groupByAgentPreset: true, ...config.dingtalk, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['wecom', ctx, { groupByAgentPreset: true, ...config.wecom, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['qq', ctx, { groupByAgentPreset: true, ...config.qq, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['slack', ctx, { groupByAgentPreset: true, ...config.slack, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['telegram', ctx, telegramConfig],
    ['discord', ctx, { groupByAgentPreset: true, ...config.discord, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['whatsapp', ctx, { groupByAgentPreset: true, ...config.whatsapp, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['imessage', ctx, { groupByAgentPreset: true, ...config.imessage, onDemandStartup: true, rpcAuthority: 'trusted-host', deliveryService }],
    ['office', ctx, { groupByAgentPreset: true, ...config.office, onDemandStartup: true, rpcAuthority: 'trusted-host' }],
  ]);
});

test('Host provides #65 and installs #84 with the same delivery service', async () => {
  const sent = [];
  const historyReads = [];
  const created = [];
  const described = [];
  const deliveryService = {
    async describeConversation(sessionId) {
      described.push(sessionId);
      return { conversationKey: 'group:1', senderId: 'x' };
    },
    async historyChecked(...args) { historyReads.push(args); return {events:[],hasMore:false}; },
    async send(...args) { sent.push(args); return { sent: true }; },
    async listTargets(botId) {
      return { botId, channel: 'telegram', targets: [{ targetId: 'target' }] };
    },
    async createTarget(...args) {
      created.push(args);
      return { targetId: args[1].targetId };
    },
    async listBots() { return [{ botId: 'bot_one', channel: 'telegram' }]; },
  };
  const provided = [];
  const rpc = [];
  const http = [];
  const channelServices = [];
  const internals = Object.fromEntries(CHANNELS.map(([channel, applyName]) => [
    applyName,
    async (_ctx, config) => {
      if (channel !== 'office') channelServices.push(config.deliveryService);
    },
  ]));
  Object.assign(internals, {
    createDeliveryService: () => deliveryService,
    installUpdateRpc: () => {},
    installDeliveryRpc: (...args) => rpc.push(args),
    installDeliveryHttp: (...args) => http.push(args),
  });
  const logLines = [];
  const ctx = {
    connection: { fetch: {} },
    webServer: { register() {} },
    effect() {},
    provide: (...args) => provided.push(args),
    logger: () => ({ info: (...args) => logLines.push(args.join(' ')) }),
  };

  await createImHostPlugin(internals).apply(ctx, { rpcAuthority: 'trusted-host' });

  assert.equal(provided[0][0], 'dshIm');
  assert.equal(rpc[0][1], deliveryService);
  assert.deepEqual(rpc[0][2], {
    authority: 'trusted-host',
    listWorkspaces: rpc[0][2].listWorkspaces,
  });
  assert.equal(typeof rpc[0][2].listWorkspaces, 'function');
  assert.equal(http[0][1], deliveryService);
  assert.ok(channelServices.every((service) => service === deliveryService));
  assert.deepEqual(await provided[0][1].listTargets('bot_one'), [{ targetId: 'target' }]);
  assert.deepEqual(
    await provided[0][1].createTarget('bot_one', { targetId: 'new-target', kind: 'chat', route: { chatId: '123456789' } }),
    { targetId: 'new-target' },
  );
  assert.deepEqual(created, [['bot_one', { targetId: 'new-target', kind: 'chat', route: { chatId: '123456789' } }]]);
  assert.deepEqual(await provided[0][1].listBots(), [{ botId: 'bot_one', channel: 'telegram' }]);
  assert.deepEqual(await provided[0][1].send('bot_one', 'target', 'hello'), { sent: true });
  assert.deepEqual(sent, [['bot_one', 'target', 'hello', undefined]]);
  assert.deepEqual(await provided[0][1].historyChecked('bot_one', {messageId:'anchor'}, {scope:'thread',limit:1}, {}), {events:[],hasMore:false});
  assert.deepEqual(historyReads, [['bot_one',{messageId:'anchor'},{scope:'thread',limit:1},{}]]);
  // The public async lookup must be callable through `ctx.provide`, not just
  // constructed: a wrapper defined outside `apply()` used to throw
  // `ReferenceError: deliveryService is not defined` here.
  assert.deepEqual(await provided[0][1].describeConversation('session-1'), {
    conversationKey: 'group:1', senderId: 'x',
  });
  assert.deepEqual(described, ['session-1']);
  assert.equal(logLines.filter((line) => line.includes('describeConversation')).length, 1);
  await provided[0][1].describeConversation('session-1');
  assert.equal(logLines.filter((line) => line.includes('describeConversation')).length, 1, 'one line per session');
});

test('#65 activates a real Cordis consumer without crossing the Connection RPC', async (t) => {
  const ctx = new Context();
  const rpcCalls = [];
  ctx.provide('connection', {
    fetch: { register: () => async () => {} },
    rpc: {
      call: (...args) => rpcCalls.push(args),
    },
  });
  ctx.provide('credentials', {});
  ctx.provide('typertGateway', { stream() {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceController', {});

  const sent = [];
  const deliveryService = {
    async send(...args) {
      sent.push(args);
      return { sent: true };
    },
    async listTargets() { return { targets: [] }; },
    async listBots() { return []; },
  };
  const internals = Object.fromEntries(CHANNELS.map(([, applyName]) => [
    applyName,
    async () => {},
  ]));
  Object.assign(internals, {
    createDeliveryService: () => deliveryService,
    installUpdateRpc: () => async () => {},
    installDeliveryRpc: () => async () => {},
    // 本用例跑真实 cordis Context（有 ctx.on），且不覆写 dshHome：真实
    // installHostLifecycle 会往真实 DSH_HOME 写/删心跳与退出标记。心跳修复
    // 后它真的会落盘，测试残留会让下次真实重启误发 ❌[致命]——通知不是本
    // 用例主题，这里桩掉。
    installHostLifecycle: () => ({}),
  });

  const host = ctx.plugin(createImHostPlugin(internals));
  t.after(() => host.dispose());
  await host.await();

  let result;
  const consumer = ctx.plugin({
    name: 'dsh-im-delivery-consumer-test',
    inject: ['dshIm'],
    async apply(consumerCtx) {
      result = await consumerCtx.dshIm.send('bot_one', 'daily-report', '测试消息');
    },
  });
  t.after(() => consumer.dispose());
  await consumer.await();

  assert.deepEqual(result, { sent: true });
  assert.deepEqual(sent, [['bot_one', 'daily-report', '测试消息', undefined]]);
  assert.equal(rpcCalls.length, 0);
});

test('Host waits for modern Harness Controllers', async () => {
  for (const [modern, expected] of [
    [true, ['sessionController', 'workspaceController']],
  ]) {
    const injections = [];
    const calls = [];
    const plugin = createImHostPlugin(Object.fromEntries(CHANNELS.map(([channel, applyName]) => [
      applyName,
      async () => calls.push(channel),
    ])));
    const ctx = {
      credentials: {},
      typertGateway: modern ? { stream() {} } : { invoke() {} },
      inject(dependencies, callback) {
        injections.push(dependencies);
        if (dependencies.includes('tools') || dependencies.includes('webServer')) return {};
        return {
          then(resolve, reject) {
            Promise.resolve(callback(ctx)).then(resolve, reject);
          },
        };
      },
    };
    await plugin.apply(ctx, {});
    // 98b1afad 起技能注册改为 apply 顶层 reflect 直连、失败再 inject(['skills'])
    // 兜底：桩 ctx 无 reflect 时这次兜底注入排在控制器等待之前。控制器等待
    // 仍必须是除 skills 兜底外的最早注入，不能被其他服务先挡住。
    assert.deepEqual(injections.filter((deps) => !deps.includes('skills'))[0], expected);
    assert.deepEqual(calls, CHANNELS.map(([channel]) => channel));
  }
});

test('Host installs channel prefixes through the real Cordis sessions dependency', async (t) => {
  const previousLanguage = setImHostLanguage('zh');
  t.after(() => setImHostLanguage(previousLanguage));
  const ctx = new Context();
  ctx.provide('connection', { fetch: { register: () => () => {} } });
  ctx.provide('credentials', {});
  ctx.provide('typertGateway', { stream() {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceController', {});
  const data = { title: '自动标题', messageSeqs: [0], source: { kind: 'fallback' } };
  const events = [{ type: 'session/title', seq: 1, data }];
  const session = {
    id: 'weixin-old-session',
    snapshotEvents: () => events.slice(),
    append(type, value) { events.push({ type, data: value, seq: events.length + 1 }); },
  };
  ctx.provide('sessions', { get: () => session, list: () => [session] });
  const internals = Object.fromEntries(CHANNELS.map(([, applyName]) => [applyName, async () => {}]));
  Object.assign(internals, {
    installUpdateRpc: () => {}, installInboundTtlRpc: () => {},
    installDeliveryRpc: () => {}, installSessionSyncCoordinator: () => {},
    // The language test is about session-title prefixes, not the interface
    // language: keep it off the real ~/.dsh mirror so a language a tester set
    // locally cannot leak into this assertion.
    installHostLanguage: () => ({ ready: Promise.resolve() }),
    installHostLanguageRpc: () => {},
    // 真实 cordis Context 会激活通知块；不覆写 dshHome 时真实 installHostLifecycle
    // 会写/删真实 DSH_HOME 的心跳文件，这里桩掉（本用例与通知无关）。
    installHostLifecycle: () => ({}),
  });
  const host = ctx.plugin(createImHostPlugin(internals));
  t.after(() => host.dispose());
  await host.await();
  await new Promise((done) => setTimeout(done, 0));
  assert.deepEqual(events.at(-1).data, { ...data, title: '微信 · 自动标题' });
  assert.equal(events.length, 2);
});

test('Session title injection returns a valid Cordis startup effect', async () => {
  const effects = [];
  let installed = false;
  const ctx = {
    credentials: {}, typertGateway: { stream() {} },
    sessions: { get: () => undefined, list: () => [] },
    on: () => () => {},
    effect: (run) => { effects.push(run()); },
    inject(dependencies, callback) {
      if (dependencies.includes('sessions')) {
        const result = callback(ctx);
        assert.equal(result, undefined, 'a controller object makes Cordis unload the title observer');
        installed = true;
        return;
      }
      if (dependencies.includes('sessionController')) return callback(ctx);
    },
  };
  const internals = Object.fromEntries(CHANNELS.map(([, applyName]) => [applyName, async () => {}]));
  Object.assign(internals, {
    installSessionSyncCoordinator: () => {},
    // ctx 带 on/effect 会激活通知块；不覆写 dshHome 时真实 installHostLifecycle
    // 会写真实 DSH_HOME 的心跳文件，这里桩掉（本用例只验证 title 注入效果）。
    installHostLifecycle: () => ({}),
  });
  await createImHostPlugin(internals).apply(ctx);
  assert.equal(installed, true);
  for (const dispose of effects.reverse()) dispose?.();
});

const CHANNELS = [
  ['feishu', 'applyFeishu'],
  ['weixin', 'applyWeixin'],
  ['dingtalk', 'applyDingtalk'],
  ['wecom', 'applyWecom'],
  ['wecomApp', 'applyWecomApp'],
  ['qq', 'applyQq'],
  ['slack', 'applySlack'],
  ['telegram', 'applyTelegram'],
  ['discord', 'applyDiscord'],
  ['whatsapp', 'applyWhatsapp'],
  ['imessage', 'applyIMessage'],
  ['email', 'applyEmail'],
  ['matrix', 'applyMatrix'],
  ['office', 'applyOffice'],
];

function activationFixture(failedChannels) {
  const calls = [];
  const events = [];
  const errors = [];
  const failures = new Map();
  const internals = Object.fromEntries(CHANNELS.map(([channel, applyName]) => [
    applyName,
    async () => {
      calls.push(channel);
      events.push(`${channel}:start`);
      await new Promise((resolve) => setImmediate(resolve));
      if (failedChannels.has(channel)) {
        const error = new Error(`${channel} unavailable`);
        failures.set(channel, error);
        events.push(`${channel}:failed`);
        throw error;
      }
      events.push(`${channel}:end`);
    },
  ]));
  const ctx = { logger: { error: (...args) => errors.push(args) } };
  return { plugin: createImHostPlugin(internals), ctx, calls, events, errors, failures };
}

test('Host starts all channels before awaiting them and isolates activation failures', async () => {
  for (const [failedChannel] of CHANNELS) {
    const fixture = activationFixture(new Set([failedChannel]));

    await fixture.plugin.apply(fixture.ctx, {});

    assert.deepEqual(fixture.calls, CHANNELS.map(([channel]) => channel));
    assert.deepEqual(fixture.events, [
      ...CHANNELS.map(([channel]) => `${channel}:start`),
      ...CHANNELS.map(([channel]) => `${channel}:${channel === failedChannel ? 'failed' : 'end'}`),
    ]);
    assert.equal(fixture.errors.length, 1);
    assert.match(fixture.errors[0][0], new RegExp(`activate ${failedChannel}`));
    assert.equal(fixture.errors[0][1], fixture.failures.get(failedChannel));
  }
});

test('Host reports aggregate failure only after every channel was attempted', async () => {
  const fixture = activationFixture(new Set(CHANNELS.map(([channel]) => channel)));

  await assert.rejects(
    () => fixture.plugin.apply(fixture.ctx, {}),
    (error) => error instanceof AggregateError
      && error.errors.length === CHANNELS.length
      && /failed to activate every channel/.test(error.message),
  );
  assert.deepEqual(fixture.calls, CHANNELS.map(([channel]) => channel));
  assert.equal(fixture.errors.length, CHANNELS.length);
});

/**
 * apply() 的最小内部依赖桩：渠道与各安装器全部旁路，只留 delivery service
 * 观测点；ctx（事件总线 + logger）由用例自己构造，ctx.on 正是触发 bot
 * session 档案安装的那道门。
 */
function applyFixtureInternals({ channels = () => {}, archives = [] } = {}) {
  const internals = Object.fromEntries(CHANNELS.map(([channel, applyName]) => [
    applyName,
    async () => channels(channel),
  ]));
  return Object.assign(internals, {
    createDeliveryService: (options) => {
      archives.push(options.sessionOriginArchive);
      return {
        actionProviders: { register() {}, list() {} },
        attachSessionOriginArchive: (archive) => { archives.push(archive); },
        // DS Bot 提问同步在激活尾部无条件拉一次会话列表，这里返回空表。
        listDsBotSessions: async () => [],
      };
    },
    installHostLanguage: () => undefined,
    installHostLanguageRpc: () => {},
    installUpdateRpc: () => {},
    installInboundTtlRpc: () => {},
    installSidebarSettingsRpc: () => {},
    installInjectedContext: () => {},
    installDeliveryRpc: () => {},
    installBotSessionsRpc: () => {},
    installDeliveryHttp: () => {},
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => ({}),
    installHostLifecycle: () => ({}),
    scheduleStartupNotice: async () => {},
  });
}

test('Host apply() owns a logger before installing the bot session archive', async (t) => {
  // 回归：档案块误用了 activateChannels 作用域里的 logger。真实 Host 有
  // ctx.on 时先抛 ReferenceError，catch 里再抛一次，apply() 直接 reject，
  // 插件整体不激活，所有 dsh-im 管理 RPC 路由都缺失。
  const errors = [];
  const onEvents = [];
  const archives = [];
  const ctx = {
    on: (event, _handler, options) => {
      onEvents.push([event, options]);
      return () => {};
    },
    logger: () => ({ info() {}, warn() {}, error: (...args) => errors.push(args) }),
  };
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-im-host-apply-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const internals = applyFixtureInternals({ archives });

  await createImHostPlugin(internals).apply(ctx, { dshHome });

  assert.equal(errors.length, 0);
  const archive = archives[0];
  assert.equal(typeof archive?.channelOf, 'function');
  assert.equal(typeof archive?.originOf, 'function');
  assert.equal(archives[1], archive, 'the same archive reaches the activation hook');
  assert.ok(
    onEvents.some(([event, options]) => event === 'session/event' && options?.global === true),
    'the registry subscribed to global session events',
  );
});

test('Host apply() degrades a failed archive install and still starts channels', async () => {
  const errors = [];
  const channels = [];
  const archives = [];
  let onCalls = 0;
  const ctx = {
    // 第一次总线订阅属于档案安装：拒绝它就是“安装失败”这条路径。
    on: () => {
      onCalls += 1;
      if (onCalls === 1) throw new Error('event bus unavailable');
      return () => {};
    },
    logger: () => ({ info() {}, warn() {}, error: (...args) => errors.push(args) }),
  };
  const internals = applyFixtureInternals({
    archives,
    channels: (channel) => channels.push(channel),
  });

  await createImHostPlugin(internals).apply(ctx, { dshHome: tmpdir() });

  assert.equal(errors.length, 1, 'the apply-scope logger records the failure once');
  assert.match(errors[0][0], /bot session registry/);
  assert.equal(errors[0][1]?.message, 'event bus unavailable');
  // 先降级：delivery service 拿到 null 档案照样建起来；随后激活阶段按既有
  // 守卫再装一次，这次成功后把同一个 registry 接到投递服务上。
  assert.equal(archives[0], null);
  assert.equal(typeof archives[1]?.channelOf, 'function');
  assert.deepEqual(channels, CHANNELS.map(([channel]) => channel));
});
