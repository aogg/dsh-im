import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BotWorkspaceStore, CURRENT_DOCUMENT_VERSION } from '../src/channels/shared/bot-workspace-store.mjs';
import { workspaceMatchesBinding } from '../src/channels/shared/workspace-binding.mjs';
import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';
import { createWorkspaceNotifier, scheduleStartupNotice } from '../plugin-src/host/workspace-notifier.mjs';

async function storeWithBot() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notification-'));
  const path = join(directory, 'config.json');
  const workspace = join(directory, 'workspace');
  const store = new BotWorkspaceStore(path, { defaultWorkspace: directory });
  await store.load();
  await store.ensure('bot-a', { workspace });
  return { directory, path, workspace, store };
}

test('notification config persists and reloads at the current document version', async () => {
  const { path, workspace, store } = await storeWithBot();
  const saved = await store.setNotification('bot-a', {
    events: { completed: true, question: true },
    workspaces: [workspace],
    directories: [join(workspace, 'nested')],
    targets: ['tgt_one'],
  });
  assert.deepEqual(saved.events, { completed: true, failed: false, question: true, startup: false });
  assert.deepEqual(saved.workspaces, [workspace]);

  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION);
  assert.deepEqual(document.notifications['bot-a'].events, { completed: true, failed: false, question: true, startup: false });

  const reloaded = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await reloaded.load();
  assert.deepEqual(reloaded.notificationFor('bot-a'), saved);
  assert.deepEqual(reloaded.listNotificationBots(), ['bot-a']);
});

test('notification config rejects unknown fields and relative paths', async () => {
  const { store } = await storeWithBot();
  await assert.rejects(store.setNotification('bot-a', {
    events: { completed: true }, extra: true,
  }));
  await assert.rejects(store.setNotification('bot-a', {
    events: { completed: true }, directories: ['relative/path'],
  }));
  await assert.rejects(store.setNotification('bot-a', {
    events: { done: true },
  }));
});

test('hasNotificationBinding requires a workspace or folder entry', async () => {
  const { store, workspace } = await storeWithBot();
  assert.equal(store.hasNotificationBinding('bot-a'), false);
  await store.setNotification('bot-a', { events: { completed: true } });
  assert.equal(store.hasNotificationBinding('bot-a'), false);
  await store.setNotification('bot-a', { events: { completed: true }, workspaces: [workspace] });
  assert.equal(store.hasNotificationBinding('bot-a'), true);
  await store.setNotification('bot-a', { events: {}, directories: [workspace] });
  assert.equal(store.hasNotificationBinding('bot-a'), true);
  assert.equal(store.hasNotificationBinding('bot-unknown'), false);
});

test('workspace binding matches exact entries and later workspaces under a folder', () => {
  assert.equal(workspaceMatchesBinding('/code/www/a', { workspaces: ['/code/www/a'] }), true);
  assert.equal(workspaceMatchesBinding('/code/www/b', { workspaces: ['/code/www/a'] }), false);
  assert.equal(workspaceMatchesBinding('/code/www/new-project', { directories: ['/code/www'] }), true);
  assert.equal(workspaceMatchesBinding('/code/www-other', { directories: ['/code/www'] }), false);
  assert.equal(workspaceMatchesBinding('/code/www', { directories: ['/code/www'] }), true);
});

function harness({ workspace, delivered, workspaceEntries } = {}) {
  const service = {
    listWorkspaceNotificationTargets: async () => ([{
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }]),
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      delivered.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
    presentWorkspaceQuestion: async () => false,
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service, logger: { warn() {} }, workspaceEntries,
  });
  return { notifier, workspace };
}

const SESSION = Object.freeze({ id: 'session-1', title: '修复登录', header: { cwd: '/code/www/demo' } });

async function runTurn(notifier, session, { origin = 'other', text = '做完了', reason = { kind: 'completed' } } = {}) {
  await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(session.id, session, { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' } } }, origin);
  await notifier.enqueue(session.id, session, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text }] } },
  }, 'other');
  await notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn: 1, reason } }, 'other');
  await notifier.whenIdle();
}

test('completed turn notifies the bound workspace with the final answer', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /任务完成/);
  assert.match(delivered[0].text, /修复登录/);
  assert.match(delivered[0].text, /做完了/);
});

test('failed turn reports the reason instead of the answer', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { reason: { kind: 'error', error: { message: 'boom' } } });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /异常结束/);
  assert.match(delivered[0].text, /error/);
  assert.match(delivered[0].text, /boom/);
});

test('IM-originated turns notify like any other; subagent sessions stay silent', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { origin: 'im' });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /任务完成/);
  await runTurn(notifier, {
    ...SESSION, id: 'session-2', header: { cwd: '/code/www/demo', origin: 'subagent' },
  }, { text: '子代理回答' });
  assert.equal(delivered.length, 1);
});

test('user-cancelled turns stay silent', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { reason: { kind: 'aborted', reason: { kind: 'user' } } });
  assert.equal(delivered.length, 0);
});

test('the same turn notifies only once', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION);
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
});

test('completed notices carry workspace title, session id, prompts, time and duration', async () => {
  const delivered = [];
  const { notifier } = harness({
    workspace: '/code/www/demo',
    delivered,
    workspaceEntries: () => [{ path: '/code/www/demo', title: '演示工作区' }],
  });
  const longPrompt = '详细'.repeat(100);
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: longPrompt }] },
  }, 'im');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '做完了' }] } },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /✅ 任务完成/);
  assert.match(text, /工作区：演示工作区（\/code\/www\/demo）/);
  assert.match(text, /会话：修复登录/);
  assert.match(text, /Session ID：session-1/);
  assert.match(text, new RegExp(`首条提示词：${'详细'.repeat(60)}…`));
  assert.match(text, new RegExp(`本条提示词：${'详细'.repeat(60)}…`));
  assert.match(text, /最终回复：做完了/);
  assert.match(text, /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.match(text, /耗时：(?:\d+分)?\d+秒/);
});

test('the first prompt of a session survives later turns; unknown fields render as —', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '第一条提示词' }] },
  }, 'im');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '第一轮回答' }] } },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 2 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: '第二条提示词' }] },
  }, 'im');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 2);
  assert.match(delivered[0].text, /首条提示词：第一条提示词/);
  assert.match(delivered[1].text, /首条提示词：第一条提示词/);
  assert.match(delivered[1].text, /本条提示词：第二条提示词/);
  // A turn without a prompt and an unlisted workspace fall back to — and the path tail.
  const bare = [];
  const { notifier: bareNotifier } = harness({ workspace: '/code/www/untitled', delivered: bare });
  await bareNotifier.enqueue('session-9', { id: 'session-9', header: { cwd: '/code/www/untitled' } },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  await bareNotifier.enqueue('session-9', { id: 'session-9', header: { cwd: '/code/www/untitled' } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await bareNotifier.whenIdle();
  assert.equal(bare.length, 1);
  assert.match(bare[0].text, /工作区：untitled（\/code\/www\/untitled）/);
  assert.match(bare[0].text, /首条提示词：—/);
  assert.match(bare[0].text, /本条提示词：—/);
  assert.match(bare[0].text, /最终回复：—/);
  assert.match(delivered[0].text, /会话：修复登录/);
});

test('failed notices keep the reason label and the error summary', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '出错的提示' }] },
  }, 'im');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /⚠️ 任务异常结束/);
  assert.match(text, /工作区：demo（\/code\/www\/demo）/);
  assert.match(text, /Session ID：session-1/);
  assert.match(text, /首条提示词：出错的提示/);
  assert.match(text, /原因：error/);
  assert.match(text, /boom/);
});

test('notification targets resolve through exact and folder bindings and deliver', async () => {
  const sends = [];
  const service = createDeliveryService();
  service.registerAdapter(createDeliveryAdapter({
    channel: 'telegram',
    workspaces: {
      has: (botId) => botId === 'bot_one',
      listBotIds: () => ['bot_one'],
      listNotificationBots: () => ['bot_one'],
      notificationFor: (botId) => (botId === 'bot_one' ? {
        events: { completed: true, failed: true, question: false },
        workspaces: ['/code/www/demo'],
        directories: ['/code/www/my'],
        targets: [],
      } : null),
      listDeliveryTargets: (botId) => (botId === 'bot_one' ? [
        { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
        { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } },
      ] : []),
      listSessionSyncTargets: () => [],
      listDsBotBindings: () => [],
      dsBotConversationKeys: () => [],
    },
    coreController: {
      async sendProactiveText(...args) { sends.push(args); return { sent: true }; },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  }));
  const targetIds = async (workspace, event) => (await service.listWorkspaceNotificationTargets(workspace, event))
    .map((match) => match.targetId).sort();

  // 精确绑定命中；文件夹绑定覆盖其下新建工作区；未绑定路径与未勾选事件不投递。
  assert.deepEqual(await targetIds('/code/www/demo', 'completed'), ['tgt_one', 'tgt_two']);
  assert.deepEqual(await targetIds('/code/www/my/new-project', 'failed'), ['tgt_one', 'tgt_two']);
  assert.deepEqual(await targetIds('/code/www/other', 'completed'), []);
  assert.deepEqual(await targetIds('/code/www/demo', 'question'), []);

  // 发送链路走 adapter.sendText → coreController.sendProactiveText。
  await service.sendWorkspaceNotice('bot_one', { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } }, '任务通知');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][0], 'bot_one');
  assert.equal(sends[0][2], '任务通知');
});

test('startup event persists as a pure additive key and old documents still load', async () => {
  const { path, workspace, store } = await storeWithBot();
  const saved = await store.setNotification('bot-a', {
    events: { startup: true },
    workspaces: [],
    directories: [],
    targets: [],
  });
  assert.deepEqual(saved.events, { completed: false, failed: false, question: false, startup: true });
  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION);

  // 旧 v6 文档的 events 没有 startup 键：加载不受影响，读取时补全为 false。
  delete document.notifications['bot-a'].events.startup;
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
  const reloaded = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await reloaded.load();
  assert.deepEqual(reloaded.notificationFor('bot-a').events,
    { completed: false, failed: false, question: false, startup: false });

  // startup 键在白名单内；未列入的键依旧整份拒绝。
  await assert.rejects(store.setNotification('bot-a', { events: { done: true } }));
});

function startupAdapter(channel, notificationFor, listDeliveryTargets) {
  return createDeliveryAdapter({
    channel,
    workspaces: {
      has: () => true,
      listBotIds: () => ['bot_one', 'bot_two'],
      listNotificationBots: () => ['bot_one', 'bot_two'],
      notificationFor,
      listDeliveryTargets,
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

test('startup targets enumerate opted-in bots without workspace bindings and dedupe', async () => {
  const service = createDeliveryService();
  // bot_one 勾选 startup（指定 tgt_one），无任何工作区绑定；bot_two 未勾选。
  service.registerAdapter(startupAdapter('telegram',
    (botId) => ({
      events: { completed: false, failed: false, question: false, startup: botId === 'bot_one' },
      workspaces: [],
      directories: [],
      targets: botId === 'bot_one' ? ['tgt_one'] : [],
    }),
    () => [
      { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } },
      { targetId: 'tgt_three', kind: 'chat', route: { chatId: '300' } },
    ]));
  // 同一 bot_one+tgt_one 也出现在另一渠道（全部目标），按 bot+target 去重后只保留一份。
  service.registerAdapter(startupAdapter('slack',
    (botId) => ({
      events: { completed: false, failed: false, question: false, startup: botId === 'bot_one' },
      workspaces: [],
      directories: [],
      targets: [],
    }),
    () => [
      { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } },
    ]));
  const matches = await service.listStartupNotificationTargets();
  // telegram 只给出 bot_one 勾选的 tgt_one；slack 的 bot_one 未勾选目标 → 全部目标，
  // 其中 tgt_one 与 telegram 重复被按 bot+target 去重；未勾选 startup 的 bot_two 不出现。
  assert.deepEqual(matches.map((match) => [match.channel, match.botId, match.targetId]), [
    ['telegram', 'bot_one', 'tgt_one'],
    ['slack', 'bot_one', 'tgt_two'],
  ]);
});

function startupService({ targets, failTargetId } = {}) {
  const sends = [];
  const warnings = [];
  const service = {
    listStartupNotificationTargets: async () => targets,
    sendWorkspaceNotice: async (botId, target, text) => {
      if (failTargetId !== undefined && target.targetId === failTargetId) {
        throw Object.assign(new Error('channel down'), { code: 'delivery-failed' });
      }
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  return { service, sends, warnings, logger: { warn: (message) => warnings.push(message) } };
}

test('startup notice stays silent for a stale mount or without opted-in bots', async () => {
  const { service, sends } = startupService({
    targets: [{ channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } } }],
  });
  // 插件被重挂进已运行 2 分钟以上的宿主：不是「DSH 启动」，连枚举都不发生。
  assert.equal(await scheduleStartupNotice(service, { uptime: () => 120, delayMs: 1, unrefTimer: false }), null);
  assert.equal(sends.length, 0);
  // 没有机器人勾选 startup：不发、不定时。
  const idle = startupService({ targets: [] });
  assert.equal(await scheduleStartupNotice(idle.service, { uptime: () => 5, delayMs: 1, unrefTimer: false }), null);
  assert.equal(idle.sends.length, 0);
});

test('startup notice sends once after the grace delay and tolerates a failed target', async () => {
  const { service, sends, warnings, logger } = startupService({
    targets: [
      { channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } } },
      { channel: 'telegram', botId: 'bot_one', targetId: 'tgt_two', target: { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } } },
    ],
    failTargetId: 'tgt_two',
  });
  let unrefCalled = false;
  let scheduledDelay;
  await scheduleStartupNotice(service, {
    logger,
    uptime: () => 3,
    delayMs: 1,
    setTimer: (resolve, ms) => {
      scheduledDelay = ms;
      const timer = setTimeout(resolve, ms);
      // 包装 unref：只记录调用，真实定时器保持引用以便测试等待。
      return { unref() { unrefCalled = true; } };
    },
  });
  assert.equal(scheduledDelay, 1);
  assert.equal(unrefCalled, true);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].botId, 'bot_one');
  assert.match(sends[0].text, /^🚀 DSH 已启动\n时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  assert.match(warnings[0], /startup notification delivery failed for 1\/2 target/u);
});
