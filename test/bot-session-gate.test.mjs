// 「回合级事件对所有会话生效、过程类监听只认机器人会话」这条约束的回归测试。
//
// 5.8.45 曾经用一道「不是机器人创建的会话就不管」的入口门把回合级事件通知也挡掉了；
// 5.8.52 起该门收敛为**纯配置门**（没有任何机器人勾选回合级事件才短路）。因此本文件
// 现在覆盖五件事：
//   ① bot-session-registry 的 O(1) 门与档案一致，且不改 bot-sessions.json 的落盘格式；
//   ② 非机器人会话的**回合级事件**（turn/start → … → turn/end）一定会产生通知，且
//      真的发出去——包括「派生子代理后只发一条合并通知」与「四类事件全关则一条不发」；
//   ③ **过程类**监听对非机器人会话仍然是零扫描：session-sync（无目标时）、
//      title-prefix 的 snapshotEvents、modern-harness-api 的 mux / assistant-stream
//      一行都不放开（本文件用「过程事件不产生任何通知」+「无目标时零扫描」证伪）；
//   ④ 这些监听回调必须**入口同步、立即返回**（返回 undefined、不 await、不 pending）；
//   ⑤ title-prefix 不对非 IM 会话做 snapshotEvents 快照。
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
import { createNotificationQueue } from '../plugin-src/host/notification-queue.mjs';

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

/** 四类回合级事件的键（与 `delivery-service.mjs` 的 `SESSION_NOTICE_EVENTS` 同口径）。 */
const ANY_EVENT_KEYS = ['completed', 'failed', 'question', 'timeout'];

/** 默认的通知接收目标：机器人本体私聊（与用户线上配置同形状）。 */
const DEFAULT_TARGETS = [{
  channel: 'feishu',
  botId: 'bot-a',
  targetId: 'tgt_one',
  target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
}];

/**
 * 一个「真的会发通知」的最小装配：假投递服务 + 真投递队列（最小间隔 0）+ notifier。
 *
 * 与既有用例里「只数扫描次数」的假服务不同，这里关心**用户能收到几条**：`delivered`
 * 收 `sendWorkspaceNotice` 的正文，`queued` 收队列条目，`emit()` 走 `host.emit`
 * 派发 `session/event`（这样才会经过 notifier 第一行的入口门，直接调 `enqueue()`
 * 是绕门路径，测不到门）。
 */
async function noticeHarness(t, {
  events = { completed: true, failed: true, question: true, timeout: true },
  targets = DEFAULT_TARGETS,
  syncTargets = [],
} = {}) {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  const delivered = [];
  const queued = [];
  const scans = { targets: 0, syncForDedupe: 0, timeout: 0 };
  const deliveryService = {
    hasAnyNotificationEvent: () => ANY_EVENT_KEYS.some((key) => events?.[key] === true),
    hasAnySessionSyncTarget: () => syncTargets.length > 0,
    async listWorkspaceNotificationTargets() { scans.targets += 1; return targets; },
    // notify() 里「已镜像目标让位」的那次查询：与 session-sync 的镜像扫描是两回事。
    async listSessionSyncTargets() { scans.syncForDedupe += 1; return syncTargets; },
    async timeoutNoticeThresholdsFor() { scans.timeout += 1; return []; },
    async sendWorkspaceNotice(botId, target, text) {
      delivered.push({ botId, targetId: target?.targetId, text });
      return { sent: true };
    },
  };
  // 用真的排队实现（最小间隔 0）：断言的是「队列条目数 = 实际发出条数」。
  const inner = createNotificationQueue({ minIntervalMs: 0, logger: { debug() {}, warn() {}, info() {} } });
  const queue = {
    enqueue(item) { queued.push(item); return inner.enqueue(item); },
    close: () => inner.close(),
    stats: () => inner.stats(),
  };
  const notifier = installWorkspaceNotifier(host.ctx, deliveryService, {
    logger: { warn() {}, debug() {}, error() {} },
    queue,
    firstPromptFile: join(directory, 'first-prompts.json'),
    sessionNoticeTopicFile: join(directory, 'notice-topics.json'),
  });
  t.after(() => notifier.close());
  const emit = async (session, event) => {
    host.emit('session/event', session, event);
    await notifier.whenIdle();
  };
  const run = async (session, events_) => {
    for (const event of events_) await emit(session, event);
  };
  return { host, registry, notifier, delivered, queued, scans, emit, run };
}

/** 一个非机器人（Web / 桌面 / CLI）会话。 */
function webSession(id = WEB_SESSION) {
  return { id, header: { cwd: '/code/www/demo' } };
}

/** 一个回合的完整事件序列，`middle` 插在 turn/start 与 turn/end 之间。 */
function turnEvents(middle = []) {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: 'prompt' }, content: [{ type: 'text', text: '你好' }] } },
    ...middle,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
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

test('turn-level events reach every session while process-class listeners stay bot-only', async (t) => {
  const directory = await tempDir(t);
  const file = join(directory, 'bot-sessions.json');
  await writeFile(file, `${JSON.stringify(ARCHIVE)}\n`, 'utf8');
  const host = fakeHost();
  const registry = installBotSessionRegistry(host.ctx, { file, logger: { warn() {} } });
  t.after(() => host.dispose());
  await registry.whenLoaded();

  // 只剩门①（配置级）：没有任何机器人勾选回合级事件时整条链路短路。
  // 门②（有 session-sync 目标就放行）与门③（不是机器人会话就 return）已在 5.8.52 删除。
  const switches = { anyEvent: false, anySync: false, anyDsBot: false };
  const scans = { notifier: 0, timeout: 0, dsBot: 0 };
  const delivered = [];
  const deliveryService = {
    hasAnyNotificationEvent: () => switches.anyEvent,
    hasAnySessionSyncTarget: () => switches.anySync,
    hasAnyDsBotBinding: () => switches.anyDsBot,
    async listWorkspaceNotificationTargets() {
      scans.notifier += 1;
      return DEFAULT_TARGETS;
    },
    async timeoutNoticeThresholdsFor() { scans.timeout += 1; return []; },
    async listSessionSyncTargets() { return []; },
    async sendWorkspaceNotice(botId, target, text) {
      delivered.push({ botId, targetId: target?.targetId, text });
      return { sent: true };
    },
    async sendSessionSyncText() { throw new Error('no target may be mirrored'); },
    async listDsBotSessions() { scans.dsBot += 1; return []; },
    dsBot: { status: async () => ({ state: 'ready', bots: [] }), question: async () => null },
    async presentSessionSyncQuestion() { return false; },
  };
  // session-sync 用**独立的**假服务：它的镜像扫描次数是本用例要证伪的「过程类零扫描」，
  // 不能和 notifier 里那次「已镜像目标让位」的查询混在一个计数器里。
  const syncScans = { list: 0 };
  const syncService = {
    hasAnySessionSyncTarget: () => switches.anySync,
    async listSessionSyncTargets() { syncScans.list += 1; return []; },
    async sendSessionSyncText() { throw new Error('no target may be mirrored'); },
    async presentSessionSyncQuestion() { return false; },
  };
  const notifier = installWorkspaceNotifier(host.ctx, deliveryService, {
    logger: { warn() {}, debug() {}, error() {} },
    firstPromptFile: join(directory, 'first-prompts.json'),
    sessionNoticeTopicFile: join(directory, 'notice-topics.json'),
    notificationLimits: { queueMinIntervalMs: 0 },
  });
  const sync = installSessionSyncCoordinator(host.ctx, syncService, { logger: { warn() {} } });
  const dsBot = installDsBotQuestionSync(host.ctx, deliveryService, { logger: { warn() {} } });
  t.after(async () => {
    await notifier.close();
    sync.close();
    dsBot.close();
    await dsBot.ready;
  });
  await dsBot.ready;

  const runTurn = async (session, turn = 1) => {
    host.emit('session/event', session, { type: 'turn/start', data: { turn } });
    host.emit('session/event', session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { source: { kind: 'user', rpcId: 'prompt' }, content: [{ type: 'text', text: '你好' }] },
    });
    host.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    await notifier.whenIdle();
    await sync.whenIdle();
  };

  // ① 开关全关（含「四类事件一个都没勾」）：任何会话、任何事件都不该产生扫描与通知。
  await runTurn(webSession());
  assert.deepEqual(scans, { notifier: 0, timeout: 0, dsBot: 0 });
  assert.equal(delivered.length, 0);
  assert.equal(syncScans.list, 0);

  // ② 通知开关打开、没有 session-sync 目标：**非机器人会话的回合级事件务必发出去**。
  //    这是 5.8.45「非机器人会话一条都不发」的翻转断言；过程类监听（session-sync）
  //    在同一场景下仍是零扫描，说明放开只作用在回合级事件上。
  switches.anyEvent = true;
  switches.anyDsBot = true;
  await runTurn(webSession());
  assert.equal(delivered.length, 1, '非机器人会话的 turn/end 必须产生 1 条完成通知');
  assert.match(delivered[0].text, /✅\[完成\] 任务完成/u);
  assert.ok(scans.notifier >= 1, '通知链路真的走到了接收者查询');
  assert.ok(scans.timeout >= 1, '非机器人会话也会安排超时计时器（同一入口门）');
  assert.equal(syncScans.list, 0, '过程类监听（session-sync）对非机器人会话仍是零扫描门');
  assert.ok(scans.dsBot >= 1, 'DS Bot 同步没有会话门（按键绑定门），turn/end 仍会刷新');

  // ③ 同一个事件换成机器人会话：行为与 ② 一致（事件通知本来就覆盖它），
  //    证明 ② 里的那条通知不是因为链路串了才出现。
  await runTurn(botSession());
  assert.equal(delivered.length, 2, '机器人会话照常 1 条');
  assert.ok(scans.timeout >= 2);

  // ④ 打开 session-sync 的开关后，非机器人会话的镜像查询必须照常发生（镜像的
  //    语义就是 Web/桌面会话，所以它**不能**用机器人会话门）。
  switches.anySync = true;
  const syncBefore = syncScans.list;
  // 换一个回合号：通知的去重键是「会话:回合:事件」，同回合重复发是幂等去重（不重复发），
  // 这里要验的是「session-sync 打开后事件通知照发」，所以必须是一个新回合。
  await runTurn(webSession(), 2);
  assert.ok(syncScans.list > syncBefore, 'session sync mirrors non-bot sessions and must not use the bot gate');
  assert.equal(delivered.length, 3, 'session-sync 打开不影响事件通知条数');
});

test('a pre-existing bot archive no longer decides whether a session gets a notice', async (t) => {
  // 直接对照：档案里只登记了 bot-session，web-session 从未命中，但它的 turn/end
  // 一样产出 1 条完成通知且真的发出（5.8.45 会在这里丢成 0 条）。
  const { delivered, queued, run } = await noticeHarness(t);
  assert.equal(isDefinitelyNotBotSession(WEB_SESSION), true, '前提：它确实不是机器人会话');
  await run(webSession(), turnEvents());
  assert.equal(queued.length, 1, '恰好一条队列条目：回合末的完成通知');
  assert.equal(delivered.length, 1, '队列真的把它发了出去');
  assert.match(delivered[0].text, /✅\[完成\] 任务完成/u);
  assert.match(delivered[0].text, new RegExp(`Session ID：${WEB_SESSION}`, 'u'));
  assert.equal(delivered[0].targetId, 'tgt_one');
});

test('a non-bot session that runs tools gets no process message, only the terminal notice', async (t) => {
  const { delivered, queued, run } = await noticeHarness(t);
  const web = webSession();
  // 回合内的一串「过程」事件：工具调用/结果、模型输出。它们只进本回合的内存 state
  // （超时通知的指标来源），本 notifier 从不产出过程卡或过程消息。
  await run(web, [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: 'prompt' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'tool/call', data: { turn: 1, name: 'bash' } },
    { type: 'tool/result', data: { turn: 1, name: 'bash' } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: '好的' }] } } },
    { type: 'tool/call', data: { turn: 1, name: 'read' } },
    { type: 'tool/result', data: { turn: 1, name: 'read' } },
  ]);
  assert.equal(delivered.length, 0, '回合进行中零输出：没有过程卡、没有过程消息');
  assert.equal(queued.length, 0, '也没有任何队列条目');
  await run(web, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]);
  assert.equal(queued.length, 1, '整个回合只有回合末那一条终态通知');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /✅\[完成\] 任务完成/u);
  assert.equal(queued[0].error, null);
});

test('a non-bot session that spawns subagents gets one merged notice for the family', async (t) => {
  // 族级压发（父子合并）此前从没在 Web 会话上跑过（5.8.45 起 Web 会话的 turn/start
  // 连 turns 表都进不去）；本用例验证它在非机器人会话上首次生效。
  const { delivered, queued, run } = await noticeHarness(t);
  const parent = webSession('web-parent');
  const child = {
    id: 'web-parent-child',
    header: { cwd: '/code/www/demo', origin: 'subagent', parentSession: 'web-parent' },
  };
  await run(parent, [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: 'prompt' }, content: [{ type: 'text', text: '派个子代理' }] } },
    { type: 'tool/call', data: { turn: 1, name: 'subagent' } },
  ]);
  await run(child, [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'tool/call', data: { turn: 1, name: 'bash' } },
  ]);
  // 父会话这一回合结束时子代理还在跑：只压一份快照，不发「假的完成」。
  await run(parent, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]);
  assert.equal(delivered.length, 0, '父会话的完成被子代理压住');
  assert.equal(queued.length, 0);
  // 族里最后一个回合结束：补发一条合并通知，正文对应父会话。
  await run(child, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]);
  assert.equal(delivered.length, 1, '整族只发一条合并通知');
  assert.equal(queued.length, 1);
  assert.match(delivered[0].text, /✅\[完成\] 任务完成/u);
  assert.match(delivered[0].text, new RegExp(`Session ID：${parent.id}`, 'u'), '正文对应父会话');
});

test('all four event switches off: a non-bot session produces no notice and no queue entry', async (t) => {
  const { delivered, queued, scans, run } = await noticeHarness(t, {
    events: { completed: false, failed: false, question: false, timeout: false },
  });
  await run(webSession(), turnEvents());
  assert.equal(queued.length, 0, '没有任何队列条目');
  assert.equal(delivered.length, 0, '也没有任何通知');
  // 门①是第一行短路：连接收者查询与超时阈值查询都不该发生。
  assert.equal(scans.targets, 0);
  assert.equal(scans.timeout, 0);
});

test('event notices are delivered with session sync off and never duplicated with it on', async (t) => {
  const twoTargets = [
    {
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_in',
      target: { targetId: 'tgt_in', kind: 'group', route: { chatId: 'oc_in' } },
    },
    {
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_out',
      target: { targetId: 'tgt_out', kind: 'user', route: { openId: 'ou_out' } },
    },
  ];

  // sessionSync 全关：事件通知照常发到两个目标。
  const off = await noticeHarness(t, { targets: twoTargets });
  await off.run(webSession(), turnEvents());
  assert.deepEqual(off.delivered.map((item) => item.targetId).sort(), ['tgt_in', 'tgt_out']);
  assert.equal(off.queued.length, 2);

  // sessionSync 全开、且镜像已覆盖 tgt_in：那条聊天的内容由「会话双向同步」投递，
  // 事件通知让位（同一聊天不出现两次），另一个目标照常发——门③删除后这条「让位」
  // 判定仍在，且与「放不放行」完全无关。
  const on = await noticeHarness(t, {
    targets: twoTargets,
    syncTargets: [{ botId: 'bot-a', targetId: 'tgt_in' }],
  });
  await on.run(webSession(), turnEvents());
  assert.deepEqual(on.delivered.map((item) => item.targetId), ['tgt_out'], '已镜像目标让位，不在同一聊天重复');
  assert.equal(on.queued.length, 1);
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
