import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BotWorkspaceStore, CURRENT_DOCUMENT_VERSION } from '../src/channels/shared/bot-workspace-store.mjs';
import { workspaceMatchesBinding } from '../src/channels/shared/workspace-binding.mjs';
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

test('workspace binding matches exact entries and later workspaces under a folder', () => {
  assert.equal(workspaceMatchesBinding('/code/www/a', { workspaces: ['/code/www/a'] }), true);
  assert.equal(workspaceMatchesBinding('/code/www/b', { workspaces: ['/code/www/a'] }), false);
  assert.equal(workspaceMatchesBinding('/code/www/new-project', { directories: ['/code/www'] }), true);
  assert.equal(workspaceMatchesBinding('/code/www-other', { directories: ['/code/www'] }), false);
  assert.equal(workspaceMatchesBinding('/code/www', { directories: ['/code/www'] }), true);
});

function harness({ workspace, delivered }) {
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
  const notifier = createWorkspaceNotifier({ deliveryService: service, logger: { warn() {} } });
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

test('IM-originated turns and subagent sessions stay silent', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { origin: 'im' });
  await runTurn(notifier, { ...SESSION, header: { cwd: '/code/www/demo', origin: 'subagent' } });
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
