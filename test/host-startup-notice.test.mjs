import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createImHostPlugin } from '../plugin-src/host/index.mjs';
import { createNotificationActionProviders } from '../plugin-src/host/notification-action-providers.mjs';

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

function channelStubs(record) {
  return Object.fromEntries(CHANNELS.map(([channel, applyName]) => [
    applyName,
    async () => { record.push(channel); },
  ]));
}

/** 通道之外的宿主安装器全部换成空实现，保证用例只观察被测接线。 */
function quietInternals(overrides = {}) {
  return {
    installHostLanguage: () => ({ ready: Promise.resolve() }),
    installHostLanguageRpc: () => {},
    installUpdateRpc: () => {},
    installInboundTtlRpc: () => {},
    installSidebarSettingsRpc: () => {},
    installInjectedContext: () => {},
    installDeliveryRpc: () => {},
    installDeliveryHttp: () => {},
    installHostLifecycle: () => ({}),
    ...overrides,
  };
}

function activation(internals) {
  const channels = [];
  const provided = {};
  const actionProviders = createNotificationActionProviders();
  const deliveryService = { listDsBotSessions: async () => [], actionProviders };
  const deliveryOptions = [];
  const logger = { info() {}, warn() {}, error() {} };
  const errors = [];
  logger.error = (...args) => errors.push(args);
  const ctx = {
    logger,
    on: () => () => {},
    provide: (name, value) => { provided[name] = value; },
  };
  const plugin = createImHostPlugin({
    ...channelStubs(channels),
    ...quietInternals({
      createDeliveryService: (options) => {
        deliveryOptions.push(options);
        return deliveryService;
      },
      ...internals,
    }),
  });
  return {
    deliveryService,
    deliveryOptions,
    actionProviders,
    provided,
    logger,
    errors,
    channels,
    apply: (config = {}) => plugin.apply(ctx, config),
  };
}

test('Host activation schedules the startup notice once through the injected hook', async () => {
  const sessionSync = [];
  const notifierInstalls = [];
  const startupNotices = [];
  const notifier = { close() {} };
  const fixture = activation({
    installSessionSyncCoordinator: (...args) => { sessionSync.push(args); },
    installWorkspaceNotifier: (...args) => {
      notifierInstalls.push(args);
      return notifier;
    },
    scheduleStartupNotice: (...args) => {
      startupNotices.push(args);
      return Promise.resolve(null);
    },
  });

  await fixture.apply();

  assert.deepEqual(fixture.channels, CHANNELS.map(([channel]) => channel));
  assert.equal(startupNotices.length, 1, '启动通知只排定一次');
  assert.equal(startupNotices[0][0], fixture.deliveryService, '通知发给同一个投递服务');
  assert.equal(startupNotices[0][1].logger, fixture.logger, '日志句柄沿安装时的 logger 传递');
  assert.equal(notifierInstalls.length, 1);
  assert.equal(notifierInstalls[0][1], fixture.deliveryService);
  assert.equal(
    fixture.deliveryService.workspaceQuestions,
    notifier,
    'notifier 仍通过 workspaceQuestions 挂到投递服务上',
  );
  assert.equal(sessionSync.length, 1, '同一安装流程里 Session sync 协调器照常启动');
  assert.equal(fixture.errors.length, 0, '正常路径没有错误日志');
});

test('Host activation wires one notification queue into the notifier and none into host-level notices', async () => {
  const order = [];
  const lifecycleInstalls = [];
  const notifierInstalls = [];
  const startupOptions = [];
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: (ctx, service, options) => {
      order.push('notifier');
      notifierInstalls.push(options);
      return { close() {} };
    },
    installHostLifecycle: (ctx, service, options) => {
      order.push('lifecycle');
      lifecycleInstalls.push(options);
      return {};
    },
    scheduleStartupNotice: (service, options) => {
      order.push('startup');
      startupOptions.push(options);
      return Promise.resolve(null);
    },
  });

  await fixture.apply();

  assert.deepEqual(order, ['notifier', 'lifecycle', 'startup'],
    '崩溃对账（生命周期安装）先于启动通知排定');
  // 通知一律入队（不再有「配额不足就丢」的令牌桶）：notifier 拿到的是一条
  // 投递队列，默认每目标上限 1000 条、最小间隔 1000ms。
  const queue = notifierInstalls[0].queue;
  assert.ok(queue, 'notifier 拿到投递队列');
  assert.equal(queue.maxPerTarget, 1000, '队列默认每目标上限 1000 条');
  assert.equal(queue.minIntervalMs, 1000, '队列默认最小间隔 1000ms');
  assert.equal(queue.errorMergeMs, 0, '同错误合并默认关闭（不再丢内容）');
  assert.equal(lifecycleInstalls[0].guard, undefined, '宿主生命周期不再拿限流守卫');
  assert.deepEqual(lifecycleInstalls[0].config, {});
  assert.equal(startupOptions[0].guard, undefined, '宿主级启动通知不入队、也不带守卫');
});

test('a failing host lifecycle installation cannot break activation either', async () => {
  const startupNotices = [];
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => ({ close() {} }),
    installHostLifecycle: () => {
      throw new Error('lifecycle exploded');
    },
    scheduleStartupNotice: (...args) => { startupNotices.push(args); return Promise.resolve(null); },
  });

  await assert.doesNotReject(() => fixture.apply());

  assert.deepEqual(fixture.channels, CHANNELS.map(([channel]) => channel),
    '生命周期安装失败时通道照常激活');
  assert.equal(fixture.errors.length, 1);
  assert.match(fixture.errors[0][0], /failed to activate notifications before channel startup/u);
  assert.equal(fixture.errors[0][1]?.message, 'lifecycle exploded');
  assert.equal(startupNotices.length, 0,
    '同一安装点已失败，启动通知不应再被排定');
});

test('a failing notifier installation cannot break activation or reach the startup hook', async () => {
  const startupNotices = [];
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => {
      throw new Error('notifier exploded');
    },
    scheduleStartupNotice: (...args) => { startupNotices.push(args); return Promise.resolve(null); },
  });

  await assert.doesNotReject(() => fixture.apply());

  assert.deepEqual(fixture.channels, CHANNELS.map(([channel]) => channel),
    'notifier 安装失败时通道照常激活');
  assert.equal(fixture.errors.length, 1);
  assert.match(fixture.errors[0][0], /failed to activate notifications before channel startup/u);
  assert.equal(fixture.errors[0][1]?.message, 'notifier exploded');
  assert.equal(startupNotices.length, 0,
    '安装点已失败，启动通知不应再被排定');
});

test('a synchronous scheduleStartupNotice failure cannot break activation either', async () => {
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => ({ close() {} }),
    scheduleStartupNotice: () => {
      throw new Error('startup scheduling exploded');
    },
  });

  await assert.doesNotReject(() => fixture.apply());

  assert.deepEqual(fixture.channels, CHANNELS.map(([channel]) => channel));
  assert.equal(fixture.errors.length, 1);
  assert.match(fixture.errors[0][0], /failed to activate notifications before channel startup/u);
  assert.equal(fixture.errors[0][1]?.message, 'startup scheduling exploded');
});

// ── 通知操作按钮的宿主接线（方案 §4.2/§7 阶段 2） ────────────────────────────

test('Host activation hands one provider registry to notifier, lifecycle and startup notice', async () => {
  const notifierInstalls = [];
  const lifecycleInstalls = [];
  const startupOptions = [];
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: (_ctx, _service, options) => {
      notifierInstalls.push(options);
      return { close() {} };
    },
    installHostLifecycle: (_ctx, _service, options) => {
      lifecycleInstalls.push(options);
      return {};
    },
    scheduleStartupNotice: (_service, options) => {
      startupOptions.push(options);
      return Promise.resolve(null);
    },
  });

  await fixture.apply();

  const registry = fixture.deliveryService.actionProviders;
  assert.ok(registry, 'the delivery service owns the process-wide registry');
  assert.equal(notifierInstalls[0].actionProviders, registry, 'turn notices collect from it');
  assert.equal(lifecycleInstalls[0].actionProviders, registry, 'the crash notice uses the same collector');
  assert.equal(startupOptions[0].actionProviders, registry, 'the startup notice uses the same collector');
});

test('the dshIm service exposes actionVersion 1 and the provider registration entry points', async () => {
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => ({ close() {} }),
    installHostLifecycle: () => ({}),
    scheduleStartupNotice: () => Promise.resolve(null),
  });

  await fixture.apply();

  const service = fixture.provided.dshIm;
  assert.ok(service, 'ctx.provide("dshIm") happened');
  assert.equal(service.actionVersion, 1);
  assert.equal(service.contractVersion, 1, 'the additive marker leaves the contract version alone');
  assert.equal(typeof service.registerActionProvider, 'function');
  assert.equal(typeof service.listActionProviders, 'function');

  const dispose = service.registerActionProvider({
    id: 'ci-pipeline',
    handle: async () => ({ ok: true }),
  });
  assert.deepEqual(service.listActionProviders().map((entry) => entry.id), ['ci-pipeline']);
  assert.equal(dispose(), true);
  assert.deepEqual(service.listActionProviders(), []);
});

test('Host activation hands the session-origin archive to the delivery service', async () => {
  // 事件通知「机器人本体」兜底的二级数据源：会话来源档案（bot-session-registry）。
  // 渠道 state 的 sessions 为空时，适配器要按 botId 从这份档案里反查私聊会话，
  // 所以必须由 Host 在创建投递服务时就交进去；丢掉它，二级兜底永远查不到东西。
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: () => ({ close() {} }),
    scheduleStartupNotice: () => Promise.resolve(null),
  });

  await fixture.apply({ dshHome: join(tmpdir(), 'dsh-im-host-startup-archive') });

  const options = fixture.deliveryOptions[0];
  assert.ok(options, '投递服务是通过注入口创建的');
  assert.equal(typeof options.sessionOriginArchive?.originsForBot, 'function',
    '机器人本体二级兜底要能从档案里按 botId 反查私聊会话');
  assert.deepEqual(options.unavailableSessionSyncChannels, [],
    '同一份选项里的其他装配不受影响');
});

test('the notificationActions config reaches the notifier as the resolve budget override', async () => {
  const notifierInstalls = [];
  const lifecycleInstalls = [];
  const fixture = activation({
    installSessionSyncCoordinator: () => {},
    installWorkspaceNotifier: (_ctx, _service, options) => {
      notifierInstalls.push(options);
      return { close() {} };
    },
    installHostLifecycle: (_ctx, _service, options) => {
      lifecycleInstalls.push(options);
      return {};
    },
    scheduleStartupNotice: () => Promise.resolve(null),
  });

  const config = { notificationActions: { resolveTimeoutMs: 150 } };
  await fixture.apply(config);

  assert.deepEqual(notifierInstalls[0].notificationActions, config.notificationActions);
  assert.deepEqual(lifecycleInstalls[0].config, config, 'the lifecycle keeps receiving the whole config');
});
