import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { Context } from '@deepseek-ai/cordis';

import { createNotificationActionProviders } from '../plugin-src/host/notification-action-providers.mjs';
import { createNotificationGuard } from '../plugin-src/host/notification-guards.mjs';
import { createNotificationProviders } from '../plugin-src/host/notification-providers.mjs';
import {
  hostLifecyclePaths,
  installHostExitNotice,
  reconcileHostCrashNotice,
} from '../plugin-src/host/host-lifecycle.mjs';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';
import {
  createWorkspaceNotifier,
  scheduleStartupNotice,
  sendHostEventNotice,
} from '../plugin-src/host/workspace-notifier.mjs';

const WORKSPACE = '/code/www/demo';
const SESSION = Object.freeze({ id: 'session-1', title: '修复登录', header: { cwd: WORKSPACE } });
const TARGETS = [
  {
    channel: 'feishu',
    botId: 'bot-a',
    targetId: 'tgt_one',
    target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
  },
  {
    channel: 'telegram',
    botId: 'bot-b',
    targetId: 'tgt_two',
    target: { targetId: 'tgt_two', kind: 'chat', route: { chatId: '100' } },
  },
];

function collector() {
  const delivered = [];
  const logs = [];
  const sendWorkspaceNotice = async (botId, target, text, options) => {
    delivered.push({ botId, targetId: target?.targetId, text, options });
    return { sent: true };
  };
  const logger = {
    debug: (line) => logs.push({ level: 'debug', line }),
    warn: (line) => logs.push({ level: 'warn', line }),
  };
  return { delivered, logs, sendWorkspaceNotice, logger };
}

/** A workspace-notification harness: real notifier, real pipeline, fake delivery. */
function harness({
  providers = null,
  providerConfig = null,
  actionProviders = null,
  guard = null,
  targets = TARGETS,
  sendWorkspaceNotice = null,
} = {}) {
  const { delivered, logs, sendWorkspaceNotice: fakeSend, logger } = collector();
  const service = {
    listWorkspaceNotificationTargets: async () => targets,
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: sendWorkspaceNotice ?? fakeSend,
    presentWorkspaceQuestion: async () => false,
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger,
    guard,
    actionProviders,
    notificationProviders: providers,
    notificationProviderConfig: providerConfig,
  });
  return { notifier, delivered, logs, service, logger };
}

async function runTurn(notifier, session = SESSION, { text = '做完了', reason = { kind: 'completed' } } = {}) {
  await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(session.id, session, { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' } } }, 'other');
  await notifier.enqueue(session.id, session, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text }] } },
  }, 'other');
  await notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn: 1, reason } }, 'other');
  await notifier.whenIdle();
}

/** The untouched notification body, for byte-for-byte regression comparisons. */
async function baselineTexts() {
  const control = harness();
  await runTurn(control.notifier);
  return control.delivered.map((send) => send.text);
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a provider rewrites the body and the structured notice before the fan-out', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'rewriter',
    events: ['completed'],
    resolve: (context) => ({
      text: `${context.text}\n补充：来自插件`,
      notice: { ...context.notice, body: '改写后的正文行' },
    }),
  });
  // 按钮收集在管线之后：它拿到的必须是改写后的正文。
  const seen = [];
  const actionProviders = createNotificationActionProviders();
  actionProviders.register({
    id: 'buttons',
    handle: () => ({}),
    resolve: (context) => {
      seen.push(context.text);
      return [];
    },
  });
  const run = harness({ providers: registry, actionProviders });
  await runTurn(run.notifier);
  assert.equal(run.delivered.length, TARGETS.length, 'one send per target');
  for (const send of run.delivered) {
    assert.ok(send.text.startsWith('✅[完成] 任务完成\n'));
    assert.ok(send.text.endsWith('补充：来自插件'));
    assert.equal(send.options.notice.body, '改写后的正文行', 'the structured notice was replaced');
    assert.equal(send.options.notice.severity, 'success', 'untouched notice fields survive');
  }
  assert.equal(seen.length, 1, 'buttons are collected once per fan-out');
  assert.ok(seen[0].endsWith('补充：来自插件'), 'the button collector sees the rewritten text');
});

test('a cancel stops the whole fan-out and never consumes the rate guard', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'maintenance',
    events: ['completed'],
    resolve: () => ({ cancel: true, reason: '维护窗口' }),
  });
  let admitCalls = 0;
  const guard = {
    admit() {
      admitCalls += 1;
      return true;
    },
  };
  const run = harness({ providers: registry, guard });
  await runTurn(run.notifier);
  assert.equal(run.delivered.length, 0, 'not one target received anything');
  assert.equal(admitCalls, 0, 'cancellation happens before the rate guard');
  assert.ok(run.logs.some(({ level, line }) => level === 'debug'
    && line === '[dsh-im] notification (completed) cancelled by maintenance: 维护窗口'));

  // `{ send: false }` is the same verdict under the other name.
  const second = createNotificationProviders();
  second.register({ id: 'quiet-hours', events: ['completed'], resolve: () => ({ send: false }) });
  const quiet = harness({ providers: second });
  await runTurn(quiet.notifier);
  assert.equal(quiet.delivered.length, 0);
  assert.ok(quiet.logs.some(({ line }) => line === '[dsh-im] notification (completed) cancelled by quiet-hours'));
});

test('a cancel outranks the same decision and stops later providers', async () => {
  const registry = createNotificationProviders();
  const calls = [];
  registry.register({
    id: 'first',
    priority: 10,
    resolve: () => {
      calls.push('first');
      return { cancel: true, text: '这段不该生效' };
    },
  });
  registry.register({
    id: 'second',
    priority: 20,
    resolve: () => {
      calls.push('second');
      return { text: '也不该生效' };
    },
  });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  assert.deepEqual(calls, ['first'], 'later providers never run after a cancel');
  assert.equal(run.delivered.length, 0);
});

test('appended notices follow the main notice to the same admitted targets', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'appender',
    events: ['completed'],
    resolve: () => ({
      add: [
        { text: '补充一' },
        { text: '补充二', notice: { title: '额外卡片', severity: 'info', header: '', body: '' } },
      ],
    }),
  });
  const [baseline] = await baselineTexts();
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  const textsOf = (targetId) => run.delivered
    .filter((send) => send.targetId === targetId)
    .map((send) => send.text);
  for (const target of TARGETS) {
    assert.deepEqual(textsOf(target.targetId), [baseline, '补充一', '补充二']);
  }
  const card = run.delivered.find((send) => send.text === '补充二');
  assert.equal(card.options.notice.title, '额外卡片', 'an appended notice carries its own structured notice');
  const plain = run.delivered.find((send) => send.text === '补充一');
  assert.equal(plain.options.notice, undefined);
});

test('appended notices are capped at three per notification with a debug line', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'too-eager',
    events: ['completed'],
    resolve: () => ({ add: ['一', '二', '三', '四'].map((text) => ({ text: `补充${text}` })) }),
  });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  const appended = run.delivered.filter((send) => send.text.startsWith('补充'));
  assert.equal(appended.length, 3 * TARGETS.length, 'three additions reach both targets');
  assert.ok(run.logs.some(({ level, line }) => level === 'debug'
    && line.includes('appended notice from too-eager dropped')
    && line.includes('at most 3 additions')));
});

test('a failing appended notice only warns and never fails the main notice', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'appender',
    events: ['completed'],
    resolve: () => ({ add: [{ text: '补充一' }] }),
  });
  const run = harness({
    providers: registry,
    sendWorkspaceNotice: async (botId, target, text) => {
      if (text === '补充一' && target.targetId === 'tgt_two') {
        throw Object.assign(new Error('channel down'), { code: 'delivery-failed' });
      }
      run.delivered.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  });
  await runTurn(run.notifier);
  assert.equal(run.delivered.length, TARGETS.length + 1, 'main notice plus the surviving append');
  assert.ok(run.logs.some(({ level, line }) => level === 'warn'
    && line === '[dsh-im] completed appended notification delivery failed for 1/2 target(s)'));
});

test('events and workspaces filters keep unrelated providers out of the chain', async () => {
  const registry = createNotificationProviders();
  const calls = [];
  registry.register({ id: 'failed-only', events: ['failed'], resolve: () => { calls.push('failed-only'); } });
  registry.register({ id: 'other-tree', workspaces: ['/code/www/other'], resolve: () => { calls.push('other-tree'); } });
  registry.register({ id: 'this-tree', workspaces: [WORKSPACE], resolve: () => { calls.push('this-tree'); } });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  assert.deepEqual(calls, ['this-tree']);
  assert.equal(run.delivered.length, TARGETS.length);
});

test('providers run in priority order and see the previous rewrite', async () => {
  const registry = createNotificationProviders();
  const seen = [];
  registry.register({
    id: 'second',
    priority: 20,
    resolve: (context) => {
      seen.push(['second', context.text]);
      return { text: '第二版的正文' };
    },
  });
  registry.register({
    id: 'first',
    priority: 10,
    resolve: (context) => {
      seen.push(['first', context.text]);
      return { text: '第一版的正文' };
    },
  });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  const [baseline] = await baselineTexts();
  assert.deepEqual(seen.map(([id]) => id), ['first', 'second']);
  assert.equal(seen[0][1], baseline, 'the first provider sees the original body');
  assert.equal(seen[1][1], '第一版的正文', 'the second provider sees the first one’s rewrite');
  assert.equal(run.delivered[0].text, '第二版的正文');
});

test('the resolve context is frozen and read-only', async () => {
  const registry = createNotificationProviders();
  const problems = [];
  registry.register({
    id: 'mutator',
    events: ['completed'],
    resolve: (context) => {
      assert.equal(Object.isFrozen(context), true);
      assert.equal(Object.isFrozen(context.channels), true);
      for (const mutate of [
        () => { context.text = '不生效'; },
        () => { context.workspace = '/elsewhere'; },
        () => { context.channels.push('slack'); },
        () => { context.notice.title = '不生效'; },
      ]) {
        try {
          mutate();
          problems.push('mutation was allowed');
        } catch (error) {
          if (!(error instanceof TypeError)) problems.push(`unexpected error: ${error?.name}`);
        }
      }
      return null;
    },
  });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  assert.deepEqual(problems, []);
  const [baseline] = await baselineTexts();
  assert.equal(run.delivered[0].text, baseline, 'the delivered notice is untouched');
});

test('the resolve context exposes no bot or target ids', async () => {
  const registry = createNotificationProviders();
  let context = null;
  registry.register({ id: 'inspector', events: ['completed'], resolve: (given) => { context = given; return null; } });
  const run = harness({ providers: registry });
  await runTurn(run.notifier);
  assert.deepEqual(Object.keys(context).sort(), [
    'channels', 'event', 'notice', 'notificationId', 'sessionId', 'severity',
    'text', 'title', 'workspace', 'workspaceLabel',
  ]);
  assert.equal(context.event, 'completed');
  assert.equal(context.sessionId, SESSION.id);
  assert.equal(context.workspace, WORKSPACE);
  assert.deepEqual(context.channels, ['feishu', 'telegram']);
  assert.equal(JSON.stringify(context).includes('bot-a'), false, 'no bot ids leak into the context');
  assert.equal(JSON.stringify(context).includes('tgt_one'), false, 'no target ids leak into the context');
});

test('a provider that throws, hangs or returns garbage never blocks the notice', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'thrower',
    priority: 10,
    resolve: () => {
      throw new Error('boom');
    },
  });
  registry.register({
    id: 'hanger',
    priority: 20,
    resolve: () => new Promise(() => {}),
  });
  registry.register({
    id: 'unknown-field',
    priority: 30,
    resolve: () => ({ text: '被丢弃的正文', extra: true }),
  });
  registry.register({
    id: 'wrong-type',
    priority: 40,
    resolve: () => ({ text: 42 }),
  });
  registry.register({
    id: 'bad-cancel',
    priority: 50,
    resolve: () => ({ cancel: 'yes' }),
  });
  registry.register({
    id: 'bad-add',
    priority: 60,
    resolve: () => ({ add: [{ text: '' }] }),
  });
  registry.register({
    id: 'fine',
    priority: 70,
    resolve: () => ({ text: '最后一个正常改写' }),
  });
  const [baseline] = await baselineTexts();
  const run = harness({ providers: registry, providerConfig: { resolveTimeoutMs: 20 } });
  await runTurn(run.notifier);
  assert.equal(run.delivered[0].text, '最后一个正常改写');
  assert.ok(run.logs.some(({ level, line }) => level === 'debug'
    && line === '[dsh-im] notification provider failed: thrower'));
  assert.ok(run.logs.some(({ level, line }) => level === 'debug'
    && line === '[dsh-im] notification provider timed out: hanger'));
  for (const id of ['unknown-field', 'wrong-type', 'bad-cancel', 'bad-add']) {
    assert.ok(run.logs.some(({ level, line }) => level === 'warn'
      && line.startsWith(`[dsh-im] ignored notification decision from ${id} [notification-invalid]`)), id);
  }
  // And with only the broken providers registered the original body stays byte-identical.
  const broken = createNotificationProviders();
  for (const id of ['thrower', 'unknown-field', 'wrong-type']) {
    broken.register({
      id,
      resolve: () => {
        if (id === 'thrower') throw new Error('boom');
        return id === 'unknown-field' ? { extra: true } : { text: 42 };
      },
    });
  }
  const onlyBroken = harness({ providers: broken });
  await runTurn(onlyBroken.notifier);
  assert.equal(onlyBroken.delivered[0].text, baseline);
});

test('the configured resolveTimeoutMs bounds the whole chain', async () => {
  const registry = createNotificationProviders();
  registry.register({
    id: 'slow',
    resolve: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { text: '来得太晚' };
    },
  });
  const [baseline] = await baselineTexts();
  const run = harness({ providers: registry, providerConfig: { resolveTimeoutMs: 5 } });
  await runTurn(run.notifier);
  assert.equal(run.delivered[0].text, baseline);
  assert.ok(run.logs.some(({ line }) => line === '[dsh-im] notification provider timed out: slow'));
});

test('host-level notices go through the same chain: cancel and rewrite', async () => {
  const { delivered, logs, sendWorkspaceNotice, logger } = collector();
  const service = {
    listStartupNotificationTargets: async () => TARGETS,
    sendWorkspaceNotice,
  };
  // startup：取消整次扇出（不发送、返回 0）。
  const cancelling = createNotificationProviders();
  cancelling.register({ id: 'no-startup', events: ['startup'], resolve: () => ({ cancel: true, reason: '静默启动' }) });
  assert.equal(await scheduleStartupNotice(service, {
    logger,
    uptime: () => 3,
    delayMs: 1,
    unrefTimer: false,
    notificationProviders: cancelling,
  }), 0);
  assert.equal(delivered.length, 0);
  assert.ok(logs.some(({ line }) => line === '[dsh-im] notification (startup) cancelled by no-startup: 静默启动'));

  // startup：改写正文与结构化 notice。
  const rewriting = createNotificationProviders();
  rewriting.register({
    id: 'startup-greeting',
    events: ['startup'],
    resolve: () => ({ text: '🚀 启动完成（改写）', notice: null }),
  });
  assert.equal(await scheduleStartupNotice(service, {
    logger,
    uptime: () => 3,
    delayMs: 1,
    unrefTimer: false,
    notificationProviders: rewriting,
  }), TARGETS.length);
  assert.deepEqual(delivered.map((send) => send.text), ['🚀 启动完成（改写）', '🚀 启动完成（改写）']);
  assert.equal(delivered[0].options.notice, undefined, 'notice: null drops the structured card');

  // shutdown / crash 同样经过管线：取消 shutdown。
  delivered.length = 0;
  const shutdownCancel = createNotificationProviders();
  shutdownCancel.register({ id: 'no-shutdown', events: ['shutdown'], resolve: () => ({ send: false }) });
  assert.equal(await sendHostEventNotice(service, 'shutdown', '🛑[停止] DSH 宿主已停止', {
    logger, notificationProviders: shutdownCancel,
  }), 0);
  assert.equal(delivered.length, 0);

  // crash 改写：宿主事件没有会话/工作区，context 里对应字段是 null。
  const crashRewrite = createNotificationProviders();
  const seen = [];
  crashRewrite.register({
    id: 'crash-note',
    events: ['crash'],
    resolve: (context) => {
      seen.push(context);
      return { text: '❌[致命] 上次宿主异常退出（已改写）' };
    },
  });
  assert.equal(await sendHostEventNotice(service, 'crash', '❌[致命] 上次宿主异常退出', {
    logger, notificationProviders: crashRewrite,
  }), TARGETS.length);
  assert.deepEqual(seen[0].sessionId, null);
  assert.deepEqual(seen[0].workspace, null);
  assert.deepEqual(seen[0].workspaceLabel, null);
  assert.deepEqual(seen[0].channels, ['feishu', 'telegram']);
  assert.equal(delivered[0].text, '❌[致命] 上次宿主异常退出（已改写）');
});

test('a provider filtered to a workspace never touches a host-level notice', async () => {
  const { delivered, sendWorkspaceNotice, logger } = collector();
  const service = {
    listStartupNotificationTargets: async () => TARGETS,
    sendWorkspaceNotice,
  };
  const registry = createNotificationProviders();
  let calls = 0;
  registry.register({
    id: 'workspace-only',
    events: ['startup'],
    workspaces: [WORKSPACE],
    resolve: () => {
      calls += 1;
      return { cancel: true };
    },
  });
  assert.equal(await scheduleStartupNotice(service, {
    logger, uptime: () => 3, delayMs: 1, unrefTimer: false, notificationProviders: registry,
  }), TARGETS.length);
  assert.equal(calls, 0, 'a host event carries no workspace, so the filter excludes the provider');
  assert.equal(delivered.length, TARGETS.length);
});

test('timeout notices run through the chain and can be cancelled or rewritten', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const registry = createNotificationProviders();
  registry.register({ id: 'timeout-rewrite', events: ['timeout'], resolve: () => ({ text: '⏰[超时] 已改写' }) });
  const delivered = [];
  const notifier = createWorkspaceNotifier({
    deliveryService: {
      listWorkspaceNotificationTargets: async () => TARGETS,
      listSessionSyncTargets: async () => [],
      sendWorkspaceNotice: async (botId, target, text) => {
        delivered.push({ botId, targetId: target.targetId, text });
        return { sent: true };
      },
      timeoutNoticeThresholdsFor: async () => [40],
    },
    logger: { debug() {}, warn() {} },
    notificationProviders: registry,
  });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(40 * 60_000);
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delivered.map((send) => send.text), ['⏰[超时] 已改写', '⏰[超时] 已改写']);
  notifier.close();
});

test('without a registry the notification body stays byte-identical', async () => {
  const [baseline] = await baselineTexts();
  const run = harness();
  await runTurn(run.notifier);
  assert.deepEqual(run.delivered.map((send) => send.text), [baseline, baseline]);
  assert.deepEqual(run.logs, []);
});

test('the host service exposes notificationVersion and wires the process registry', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notification-providers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = new Context();
  ctx.provide('connection', { fetch: { register: () => async () => {} }, rpc: { call: () => {} } });
  ctx.provide('credentials', {});
  ctx.provide('typertGateway', { stream() {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceController', {});
  const delivered = [];
  const deliveryService = {
    listStartupNotificationTargets: async () => [],
    listWorkspaceNotificationTargets: async () => TARGETS,
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      delivered.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
    presentWorkspaceQuestion: async () => false,
  };
  const channels = ['feishu', 'weixin', 'dingtalk', 'wecom', 'wecomApp', 'qq', 'slack',
    'telegram', 'discord', 'whatsapp', 'imessage', 'email', 'matrix', 'office'];
  const internals = Object.fromEntries(channels.map((channel) => [
    `apply${channel.charAt(0).toUpperCase()}${channel.slice(1)}`,
    async () => {},
  ]));
  Object.assign(internals, {
    createDeliveryService: () => deliveryService,
    // 通知不是本用例主题：心跳/退出标记不落真实 DSH_HOME，启动通知不等待 20s。
    installHostLifecycle: () => ({}),
    scheduleStartupNotice: async () => null,
    installUpdateRpc: () => async () => {},
    installDeliveryRpc: () => async () => {},
    installDeliveryHttp: () => {},
    installBotSessionsRpc: () => {},
    installInboundTtlRpc: () => {},
    installSidebarSettingsRpc: () => {},
    installInjectedContext: () => {},
    installHostLanguage: () => ({ ready: Promise.resolve() }),
  });
  const host = ctx.plugin(createImHostPlugin(internals));
  t.after(() => host.dispose());
  await host.await();

  let service = null;
  const consumer = ctx.plugin({
    name: 'dsh-im-notification-provider-consumer',
    inject: ['dshIm'],
    apply(consumerCtx) {
      service = consumerCtx.dshIm;
    },
  });
  t.after(() => consumer.dispose());
  await consumer.await();

  assert.equal(service.notificationVersion, 1);
  assert.equal(service.contractVersion, 1, 'the new capability is additive');
  assert.deepEqual(service.listNotificationProviders(), []);
  const dispose = service.registerNotificationProvider({
    id: 'rewriter',
    events: ['completed'],
    resolve: () => ({ text: '由别的插件改写' }),
  });
  assert.deepEqual(service.listNotificationProviders().map((provider) => provider.id), ['rewriter']);
  assert.equal(Object.hasOwn(service.listNotificationProviders()[0], 'resolve'), false);
  assert.equal(dispose(), true);
  assert.deepEqual(service.listNotificationProviders(), []);

  // Re-register and prove the wiring: a real session/turn event rewrites the notice.
  service.registerNotificationProvider({
    id: 'rewriter',
    events: ['completed'],
    resolve: () => ({ text: '由别的插件改写' }),
  });
  const session = { id: 'session-wired', title: '接线', header: { cwd: WORKSPACE } };
  ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await waitFor(() => delivered.length > 0);
  assert.equal(delivered[0].text, '由别的插件改写');
});

test('the host lifecycle passes the registry to crash and shutdown notices', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notification-injection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  // 上一次启动留下的心跳 + 没有干净退出标记 = 待认领的崩溃。
  await writeFile(paths.heartbeatFile, `${JSON.stringify({
    version: 1, bootId: 'boot-previous', pid: 111, startedAt: 1, updatedAt: 2,
  })}\n`, 'utf8');
  const sends = [];
  const service = {
    listStartupNotificationTargets: async () => TARGETS,
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push(text);
      return { sent: true };
    },
  };
  const quiet = { warn() {}, debug() {}, info() {} };
  const crashRegistry = createNotificationProviders();
  crashRegistry.register({ id: 'crash-rewrite', events: ['crash'], resolve: () => ({ text: '❌[致命] 崩溃通知已改写' }) });
  assert.equal(await reconcileHostCrashNotice(service, {
    logger: quiet,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: 'boot-current',
    notificationProviders: crashRegistry,
  }), true);
  assert.deepEqual(sends, ['❌[致命] 崩溃通知已改写', '❌[致命] 崩溃通知已改写']);

  // SIGTERM 的停止通知同样经过注册表：这里让它整次取消。
  sends.length = 0;
  const shutdownRegistry = createNotificationProviders();
  shutdownRegistry.register({ id: 'shutdown-cancel', events: ['shutdown'], resolve: () => ({ cancel: true }) });
  const handlers = new Map();
  const exits = [];
  const processLike = {
    pid: 777,
    on(name, handler) { handlers.set(name, handler); },
    removeListener(name) { handlers.delete(name); },
    exit(code) { exits.push(code); },
  };
  const exitNotice = installHostExitNotice(null, service, {
    logger: quiet,
    cleanExitFile: paths.cleanExitFile,
    bootId: 'boot-current',
    deadlineMs: 5_000,
    processLike,
    notificationProviders: shutdownRegistry,
  });
  handlers.get('SIGTERM')('SIGTERM');
  await waitFor(() => exits.length > 0);
  assert.equal(exits[0], 0, 'the handler still exits the process');
  assert.equal(sends.length, 0, 'the cancelled shutdown notice was never sent');
  exitNotice.dispose();
});

test('the rate guard still admits notifications when no provider cancelled', async () => {
  const guard = createNotificationGuard();
  const registry = createNotificationProviders();
  registry.register({ id: 'rewriter', events: ['completed'], resolve: (context) => ({ text: `${context.text}!` }) });
  const run = harness({ providers: registry, guard });
  await runTurn(run.notifier);
  assert.equal(run.delivered.length, TARGETS.length);
  assert.ok(run.delivered[0].text.endsWith('!'));
});
