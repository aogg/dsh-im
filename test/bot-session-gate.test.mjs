// 「只有机器人会话才进重量级监听」这条约束的回归测试。
//
// 覆盖四件事：
//   ① bot-session-registry 的 O(1) 门与档案一致，且不改 bot-sessions.json 的落盘格式；
//   ② 非机器人会话的 session/event 不会触发 notifier / session-sync / ds-bot 的
//      适配器扫描（用假服务计数断言为 0）；
//   ③ 这些监听回调必须**入口同步、立即返回**（返回 undefined、不 await、不 pending）；
//   ④ title-prefix 不对非 IM 会话做 snapshotEvents 快照。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBotSessionRegistry, installBotSessionRegistry } from '../plugin-src/host/bot-session-registry.mjs';
import { currentBotSessionGate, isDefinitelyNotBotSession } from '../plugin-src/host/bot-session-gate.mjs';
import { installDsBotQuestionSync } from '../plugin-src/host/ds-bot-question-sync.mjs';
import { installSessionSyncCoordinator } from '../plugin-src/host/session-sync-coordinator.mjs';
import { installSessionTitlePrefix } from '../plugin-src/host/session-title-prefix.mjs';
import { installWorkspaceNotifier } from '../plugin-src/host/workspace-notifier.mjs';

const BOT_SESSION = 'bot-session';
const WEB_SESSION = 'web-session';
const ARCHIVE = {
  version: 1,
  sessions: {
    [BOT_SESSION]: { channel: 'feishu', lastSeen: 1, origin: { botId: 'bot-a', conversationKey: 'p2p:alice' } },
  },
};

/** 一个只记录监听器的假 Host 上下文（与既有测试同风格）。 */
function fakeHost() {
  const handlers = new Map();
  const effects = [];
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(effect) { effects.push(effect()); },
  };
  return {
    ctx,
    emit(name, ...args) {
      for (const handler of handlers.get(name) ?? []) handler(...args);
    },
    handler(name) {
      const [first] = handlers.get(name) ?? [];
      return first;
    },
    all(name) {
      return [...(handlers.get(name) ?? [])];
    },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose?.(); },
  };
}

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-cost-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function botSession(id = BOT_SESSION) {
  return { id, header: { cwd: '/code/www/demo' } };
}

test('the bot session gate answers exactly like the archive and keeps the persisted shape', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE, null, 2)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  assert.equal(registry.isReady(), true);
  assert.equal(registry.isBotSession(BOT_SESSION), true);
  assert.equal(registry.isBotSession(WEB_SESSION), false);
  // 门视图与档案一致：命中/未命中双向都断言，避免「永远 false」也能过。
  assert.equal(isDefinitelyNotBotSession(BOT_SESSION), false);
  assert.equal(isDefinitelyNotBotSession(WEB_SESSION), true);

  // 新会话由 IM 消息事件补登记后立刻可命中，且 archive 视图同步。
  host.emit('session/event', { id: 'late-session' }, {
    type: 'user/message',
    data: { source: { kind: 'user', rpcId: 'feishu-steer-00000000-0000-4000-8000-000000000000' } },
  });
  assert.equal(registry.isBotSession('late-session'), true);
  assert.equal(registry.channelOf('late-session'), 'feishu');
  assert.equal(isDefinitelyNotBotSession('late-session'), false);

  // 落盘格式不变：version 1 + sessions 对象 + origin 原样保留，且没有多余键。
  await registry.flush();
  const document = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(document.version, 1);
  assert.deepEqual(document.sessions[BOT_SESSION], ARCHIVE.sessions[BOT_SESSION]);
  assert.deepEqual(document.sessions['late-session'].channel, 'feishu');
  assert.deepEqual(Object.keys(document).sort(), ['sessions', 'version']);
});

test('a preloaded archive does not need a synchronous read on first use', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const debug = [];
  const registry = createBotSessionRegistry({
    file,
    logger: { warn() {}, debug: (...args) => debug.push(args.join(' ')) },
  });
  await registry.whenLoaded();
  assert.equal(registry.isBotSession(BOT_SESSION), true);
  assert.equal(registry.channelOf(BOT_SESSION), 'feishu');
  // 异步预加载已经就位：同步兜底那条路径不该被走到（它有一条 debug 日志）。
  assert.deepEqual(debug, []);
});

test('closed switches and non-bot sessions reach no adapter scan', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  // 三个门都由开关驱动：改成 false 就是「这台宿主没人要这些通知」。
  const switches = { anyEvent: false, anySync: false, anyDsBot: false };
  const scans = { notifier: 0, timeout: 0, sync: 0, dsBot: 0 };
  const deliveryService = {
    hasAnyNotificationEvent: () => switches.anyEvent,
    hasAnySessionSyncTarget: () => switches.anySync,
    hasAnyDsBotBinding: () => switches.anyDsBot,
    async listWorkspaceNotificationTargets() { scans.notifier += 1; return []; },
    async timeoutNoticeThresholdsFor() { scans.timeout += 1; return []; },
    async listSessionSyncTargets() { scans.sync += 1; return []; },
    async sendSessionSyncText() { throw new Error('no target may be mirrored'); },
    async listDsBotSessions() { scans.dsBot += 1; return []; },
    dsBot: { status: async () => ({ state: 'ready', bots: [] }), question: async () => null },
    async presentSessionSyncQuestion() { return false; },
  };
  const notifier = installWorkspaceNotifier(host.ctx, deliveryService, {
    logger: { warn() {}, debug() {}, error() {} },
    firstPromptFile: join(directory, 'first-prompts.json'),
    sessionNoticeTopicFile: join(directory, 'notice-topics.json'),
  });
  const sync = installSessionSyncCoordinator(host.ctx, deliveryService, { logger: { warn() {} } });
  const dsBot = installDsBotQuestionSync(host.ctx, deliveryService, { logger: { warn() {} } });
  t.after(async () => {
    await notifier.close();
    sync.close();
    dsBot.close();
    await dsBot.ready;
  });
  await dsBot.ready;

  const runTurn = async (session) => {
    host.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
    host.emit('session/event', session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { source: { kind: 'user', rpcId: 'prompt' }, content: [{ type: 'text', text: '你好' }] },
    });
    host.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await notifier.whenIdle();
    await sync.whenIdle();
  };

  // ① 三个开关全关：任何会话、任何事件都不该产生适配器扫描。
  await runTurn({ id: WEB_SESSION, header: { cwd: '/code/www/demo' } });
  assert.deepEqual(scans, { notifier: 0, timeout: 0, sync: 0, dsBot: 0 });

  // ② 通知开关打开、但没有 session-sync 目标：非机器人会话仍然一条扫描都不该有
  //    （机器人会话门生效），这是「不是机器人创建的会话不管它」的正面证据。
  switches.anyEvent = true;
  switches.anyDsBot = true;
  await runTurn({ id: WEB_SESSION, header: { cwd: '/code/www/demo' } });
  assert.equal(scans.notifier, 0);
  assert.equal(scans.timeout, 0);
  assert.equal(scans.sync, 0);
  assert.ok(scans.dsBot >= 1, 'DS Bot 同步没有会话门（按键绑定门），turn/end 仍会刷新');

  // ③ 同一个事件换成机器人会话：notifier 必须真的走到扫描，证明 ② 里的 0 不是
  //    因为链路整个坏掉。
  await runTurn({ id: BOT_SESSION, header: { cwd: '/code/www/demo' } });
  assert.ok(scans.timeout >= 1, 'a bot session arms timeout timers through the adapter scan');

  // ④ 打开 session-sync 的开关后，非机器人会话的镜像查询必须照常发生（镜像的
  //    语义就是 Web/桌面会话，所以它**不能**用机器人会话门）。
  switches.anySync = true;
  const syncBefore = scans.sync;
  await runTurn({ id: WEB_SESSION, header: { cwd: '/code/www/demo' } });
  assert.ok(scans.sync > syncBefore, 'session sync mirrors non-bot sessions and must not use the bot gate');
});

test('the session/event listeners stay synchronous and never return a pending promise', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  const deliveryService = {
    hasAnyNotificationEvent: () => false,
    hasAnySessionSyncTarget: () => false,
    hasAnyDsBotBinding: () => false,
    async listWorkspaceNotificationTargets() { throw new Error('must not be reached'); },
    async timeoutNoticeThresholdsFor() { throw new Error('must not be reached'); },
    async listSessionSyncTargets() { throw new Error('must not be reached'); },
    async sendSessionSyncText() { throw new Error('must not be reached'); },
    async listDsBotSessions() { throw new Error('must not be reached'); },
    dsBot: { status: async () => ({ state: 'ready', bots: [] }) },
  };
  const notifier = installWorkspaceNotifier(host.ctx, deliveryService, {
    logger: { warn() {}, debug() {}, error() {} },
    firstPromptFile: join(directory, 'first-prompts.json'),
    sessionNoticeTopicFile: join(directory, 'notice-topics.json'),
  });
  const sync = installSessionSyncCoordinator(host.ctx, deliveryService, { logger: { warn() {} } });
  const dsBot = installDsBotQuestionSync(host.ctx, deliveryService, { logger: { warn() {} } });
  t.after(async () => {
    await notifier.close();
    sync.close();
    dsBot.close();
    await dsBot.ready;
  });
  await dsBot.ready;

  // 每个 session/event 回调都必须**同步返回 undefined**：没有未决 Promise 被
  // fire-and-forget 出去（那会变成每事件一个新微任务，堵的就是事件派发本身）。
  const event = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } };
  const session = { id: WEB_SESSION, header: { cwd: '/code/www/demo' } };
  let called = 0;
  for (const handler of host.all('session/event')) {
    called += 1;
    assert.equal(handler(session, event), undefined);
  }
  assert.ok(called >= 3, 'registry + notifier + session sync all install a listener');
  await notifier.whenIdle();
  await sync.whenIdle();
});

test('title prefixes never snapshot sessions that are not IM sessions', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  const snapshots = [];
  const live = new Map();
  const make = (id) => ({
    id,
    header: {},
    snapshotEvents() { snapshots.push(id); return [{ type: 'session/title', seq: 1, data: { title: '自动标题', source: { kind: 'fallback' }, messageSeqs: [0] } }]; },
    append() { assert.fail('a non-IM session must never be decorated'); },
  });
  const web = make(WEB_SESSION);
  const bot = make(BOT_SESSION);
  live.set(WEB_SESSION, web);
  live.set(BOT_SESSION, bot);
  host.ctx.sessions = { get: (id) => live.get(id), list: () => [...live.values()] };

  const decorator = installSessionTitlePrefix(host.ctx, { logger: { warn() {} } });
  t.after(() => decorator.close());
  await decorator.whenIdle();
  // 启动回扫只碰机器人会话（web 会话连 snapshotEvents 都不该被调用）。
  assert.deepEqual(snapshots, [BOT_SESSION]);

  snapshots.length = 0;
  host.emit('session/created', make('brand-new-web'));
  host.emit('session/event', web, { type: 'session/title', data: { title: '新标题', source: { kind: 'fallback' }, messageSeqs: [0] } });
  await decorator.whenIdle();
  assert.deepEqual(snapshots, []);
});

test('the gate module is empty until a Host installs the archive', () => {
  // 未安装时任何会话都「不能判定为无关」：这是所有监听器保守放行的前提。
  assert.equal(currentBotSessionGate(), null);
  assert.equal(isDefinitelyNotBotSession(WEB_SESSION), false);
});
