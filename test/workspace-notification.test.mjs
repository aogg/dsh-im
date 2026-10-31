import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BotWorkspaceStore, CURRENT_DOCUMENT_VERSION } from '../src/channels/shared/bot-workspace-store.mjs';
import { workspaceMatchesBinding } from '../src/channels/shared/workspace-binding.mjs';
import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';
import { createWorkspaceNotifier } from '../plugin-src/host/workspace-notifier.mjs';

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
  assert.deepEqual(saved.events, { completed: true, failed: false, question: true });
  assert.deepEqual(saved.workspaces, [workspace]);

  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION);
  assert.deepEqual(document.notifications['bot-a'].events, { completed: true, failed: false, question: true });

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
