import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  BotWorkspaceStore,
  CURRENT_DOCUMENT_VERSION,
  DEFAULT_TIMEOUT_NOTICE_MINUTES,
} from '../src/channels/shared/bot-workspace-store.mjs';
import { workspaceMatchesBinding } from '../src/channels/shared/workspace-binding.mjs';
import {
  BOT_SELF_NOTIFICATION_TARGET_ID,
  createDeliveryAdapter,
} from '../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';
import { ownerDeliverySuggestion } from '../plugin-src/host/delivery-suggestions.mjs';
import {
  createWorkspaceNotifier,
  crashNoticeText,
  scheduleStartupNotice,
  sendHostEventNotice,
  shutdownNoticeText,
} from '../plugin-src/host/workspace-notifier.mjs';
import { createNotificationActionProviders } from '../plugin-src/host/notification-action-providers.mjs';
import { createNotificationQueue } from '../plugin-src/host/notification-queue.mjs';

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
  assert.deepEqual(saved.events, {
    completed: true, failed: false, question: true, startup: false, shutdown: true, crash: true, timeout: false,
  });
  assert.deepEqual(saved.workspaces, [workspace]);

  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION);
  assert.deepEqual(document.notifications['bot-a'].events, {
    completed: true, failed: false, question: true, startup: false, shutdown: true, crash: true, timeout: false,
  });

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

test('ssh:// directories cover remote workspaces without touching the local filesystem', () => {
  // 目录前缀命中：远端绝对路径与其下（含后续新建的）工作区。
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/proj', { directories: ['ssh://win/D:/code/www'] }), true);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www', { directories: ['ssh://win/D:/code/www'] }), true);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/deep/new-proj', { directories: ['ssh://win/D:/code/www'] }), true);
  // 同一机器的其他盘 / 其他机器的别名不命中；兄弟目录不误伤。
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www-other', { directories: ['ssh://win/D:/code/www'] }), false);
  assert.equal(workspaceMatchesBinding('ssh://win/E:/code/www/proj', { directories: ['ssh://win/D:/code/www'] }), false);
  assert.equal(workspaceMatchesBinding('ssh://linux/code/www/proj', { directories: ['ssh://win/D:/code/www'] }), false);
  // Windows 反斜杠与末尾分隔符归一化后等价。
  assert.equal(workspaceMatchesBinding('ssh://win/D:\\code\\www\\proj', { directories: ['ssh://win/D:/code/www'] }), true);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/proj', { directories: ['ssh://win/D:/code/www/'] }), true);
  // 精确条目同样接受 ssh://；scheme 大小写不敏感，路径大小写保留。
  assert.equal(workspaceMatchesBinding('ssh://win/D:/proj', { workspaces: ['SSH://win/D:/proj'] }), true);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/Proj', { workspaces: ['ssh://win/D:/proj'] }), false);
  // 未绑定的本地路径依旧不命中；本地目录匹配不吸收 ssh:// 键。
  assert.equal(workspaceMatchesBinding('/code/www/demo', { directories: ['ssh://win/D:/code/www'] }), false);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/proj', { directories: ['/code/www'] }), false);
  // 未识别的 scheme 保持本地解释，永远匹配不到远程会话（明确降级）。
  assert.equal(workspaceMatchesBinding('sftp://win/D:/code/www/proj', { directories: ['ssh://win/D:/code/www'] }), false);
});

test('all:true matches every workspace, local and ssh:// alike; default stays exact', () => {
  // all:true：两个列表为空也命中任意可归一化的非空 workspace（含以后新建的）。
  assert.equal(workspaceMatchesBinding('/code/www/a', { all: true }), true);
  assert.equal(workspaceMatchesBinding('/code/www/brand-new/nested', {
    all: true, workspaces: [], directories: [],
  }), true);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/proj', { all: true }), true);
  assert.equal(workspaceMatchesBinding('ssh://linux/code/www/another', { all: true }), true);
  // Windows 反斜杠与末尾分隔符归一化后同样命中。
  assert.equal(workspaceMatchesBinding('ssh://win/D:\\code\\www\\proj', { all: true }), true);
  assert.equal(workspaceMatchesBinding('/code/www/proj/', { all: true }), true);

  // 缺省与显式 false：行为不变——空列表不命中任何路径。
  assert.equal(workspaceMatchesBinding('/code/www/a', {}), false);
  assert.equal(workspaceMatchesBinding('/code/www/a', { all: false }), false);
  assert.equal(workspaceMatchesBinding('ssh://win/D:/code/www/proj', { all: false }), false);
  // false 时不吞掉精确/目录匹配：原有口径原样保留。
  assert.equal(workspaceMatchesBinding('/code/www/a', { all: false, workspaces: ['/code/www/a'] }), true);
  assert.equal(workspaceMatchesBinding('/code/www/a/new', { all: false, directories: ['/code/www/a'] }), true);

  // 不可归一化（空白）workspace 在 all:true 下也不命中。
  assert.equal(workspaceMatchesBinding('   ', { all: true }), false);
});

test('notification config accepts the additive all switch, defaults false, rejects non-boolean', async () => {
  const { path, workspace, store } = await storeWithBot();
  // 缺省读回 false：存量文档不含该键不受影响。
  const defaulted = await store.setNotification('bot-a', { events: {}, workspaces: [workspace] });
  assert.equal(defaulted.all, false);

  // 显式 true 持久化并跨实例重载读回 true。
  const saved = await store.setNotification('bot-a', {
    events: {}, all: true, workspaces: [], directories: [],
  });
  assert.equal(saved.all, true);
  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION, '纯增量键 all 不 bump 文档版本');
  assert.equal(document.notifications['bot-a'].all, true);
  const reloaded = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await reloaded.load();
  assert.equal(reloaded.notificationFor('bot-a').all, true);

  // 显式 false 合法。
  const off = await store.setNotification('bot-a', { events: {}, all: false });
  assert.equal(off.all, false);

  // 非布尔整单拒绝：字符串、数字、null。
  for (const bad of ['true', 1, null]) {
    await assert.rejects(store.setNotification('bot-a', { events: {}, all: bad }),
      undefined, `all=${JSON.stringify(bad)} 应被拒绝`);
  }
});

function harness({
  workspace, delivered, workspaceEntries, targets = null, originTarget = null,
  actionProviders = null, notificationActions = null, logger = null, queue = null,
} = {}) {
  const service = {
    listWorkspaceNotificationTargets: async () => (targets ?? [{
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }]),
    listSessionSyncTargets: async () => [],
    resolveSessionOriginTarget: async (sessionId) => (typeof originTarget === 'function'
      ? originTarget(sessionId) : originTarget),
    sendWorkspaceNotice: async (botId, target, text, options) => {
      delivered.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
    presentWorkspaceQuestion: async (...args) => {
      delivered.push({ question: true, args });
      return false;
    },
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: logger ?? { debug() {}, warn() {} },
    workspaceEntries,
    actionProviders,
    notificationActions,
    queue,
  });
  return { notifier, workspace, service };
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
  assert.match(text, /✅\[完成\] 任务完成/);
  assert.match(text, /工作区：演示工作区（\/code\/www\/demo）/);
  assert.match(text, /会话：修复登录/);
  assert.match(text, /Session ID：session-1/);
  assert.match(text, new RegExp(`首条提示词：${'详细'.repeat(60)}…`));
  assert.match(text, new RegExp(`本条提示词：${'详细'.repeat(60)}…`));
  assert.match(text, /最终回复：做完了/);
  assert.match(text, /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.match(text, /耗时：(?:\d+分)?\d+秒/);
});

test('completed notice carries model/steps/token/context metrics sampled from the turn', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' } },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'request/header',
    data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'new' },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'step/start', data: { turn: 1, step: 0 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'tool/call', data: { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{}' },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'request/context', data: { turn: 1, contextWindow: 1_000_000 },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1, step: 0,
      message: { content: [{ type: 'text', text: '做完了' }] },
      usage: { inputTokens: 600_000, cacheReadTokens: 200_000, outputTokens: 100_000 },
    },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
  }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /模型：deepseek\/deepseek-chat\n/u);
  assert.match(text, /步数：1 步 · 工具调用 1 次\n/u);
  assert.match(text, /Token：入 60\.00万 · 出 10\.00万（缓存读 20\.00万）\n/u);
  assert.match(text, /上下文：80\.00万 \/ 100\.00万（80%）\n/u);
  // 既有七行字段块与正文原样保留。
  assert.match(text, /✅\[完成\] 任务完成\n/u);
  assert.match(text, /耗时：(?:\d+分)?\d+秒\n/u);
  assert.match(text, /最终回复：做完了/u);
});

test('completed notice degrades the four metric lines to — when usage and context are absent', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' } },
  }, 'other');
  // turn 不匹配的 request/context 必须被忽略，不能污染本回合的窗口字段。
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'request/context', data: { turn: 2, contextWindow: 1_000_000 },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message', surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '做完了' }] } },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
  }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /模型：—\n/u);
  assert.match(text, /步数：— · 工具调用 —\n/u);
  assert.match(text, /Token：—\n/u);
  assert.match(text, /上下文：—\n/u);
  assert.match(text, /最终回复：做完了/u);
  assert.match(text, /耗时：(?:\d+分)?\d+秒\n/u);
});

test('completed notice keeps the latest prompt-side sample and counts interrupted messages', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'request/context', data: { turn: 1, contextWindow: 1_000_000 },
  }, 'other');
  // 被中断的消息：usage 与 pressure 同样计入（与 usage 累加同口径）。
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message', surfaceOp: 'append',
    data: { turn: 1, step: 0, interrupted: true, message: { content: [] }, usage: { inputTokens: 200_000 } },
  }, 'other');
  // 后一次常规采样覆盖前值：400000+100000=500000 → 50%。
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message', surfaceOp: 'append',
    data: {
      turn: 1, step: 1,
      message: { content: [{ type: 'text', text: '做完了' }] },
      usage: { inputTokens: 400_000, cacheReadTokens: 100_000 },
    },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
  }, 'other');
  await notifier.whenIdle();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /上下文：50\.00万 \/ 100\.00万（50%）\n/u);
  assert.match(text, /Token：入 60\.00万 · 出 0（缓存读 10\.00万）\n/u);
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
  assert.match(text, /⚠️\[异常\] 任务异常结束/);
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

test('shutdown and crash persist as additive host-level keys defaulting to true', async () => {
  const { path, workspace, store } = await storeWithBot();
  const saved = await store.setNotification('bot-a', {
    events: { startup: true },
    workspaces: [],
    directories: [],
    targets: [],
  });
  // 缺省补 true：shutdown/crash 是宿主级兜底通知，没选过的存量配置也要覆盖。
  assert.deepEqual(saved.events, {
    completed: false, failed: false, question: false, startup: true, shutdown: true, crash: true, timeout: false,
  });
  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION, '纯增量键不 bump 文档版本');

  // 旧 v6 文档的 events 没有 startup/shutdown/crash 键：加载不受影响，
  // 读取时 startup 补 false、shutdown/crash 补 true。
  delete document.notifications['bot-a'].events.startup;
  delete document.notifications['bot-a'].events.shutdown;
  delete document.notifications['bot-a'].events.crash;
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
  const reloaded = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await reloaded.load();
  assert.deepEqual(reloaded.notificationFor('bot-a').events, {
    completed: false, failed: false, question: false, startup: false, shutdown: true, crash: true, timeout: false,
  });

  // 显式 false 才是关闭；未列入的键依旧整份拒绝。
  const off = await store.setNotification('bot-a', { events: { shutdown: false, crash: false } });
  assert.equal(off.events.shutdown, false);
  assert.equal(off.events.crash, false);
  await assert.rejects(store.setNotification('bot-a', { events: { done: true } }));
});

test('timeout stays opt-in and timeoutNotice normalizes with 40/40 defaults', async () => {
  const { store } = await storeWithBot();
  assert.equal(DEFAULT_TIMEOUT_NOTICE_MINUTES, 40, '存储层默认分钟数为 40，两侧口径一致');

  // 缺省：timeout 读回 false（旧机器人不得突然开始收到超时通知），
  // timeoutNotice 两侧都补单元素默认数组 [40]。
  const saved = await store.setNotification('bot-a', { events: {}, targets: [] });
  assert.equal(saved.events.timeout, false);
  assert.deepEqual(saved.timeoutNotice, { main: [40], sub: [40] });

  // 合法边界 1 与 10080 收下；部分字段缺省补 [40]。
  const bounded = await store.setNotification('bot-a', {
    events: { timeout: true },
    timeoutNotice: { main: [1], sub: [10_080] },
  });
  assert.equal(bounded.events.timeout, true, '显式勾选 timeout 持久化为 true');
  assert.deepEqual(bounded.timeoutNotice, { main: [1], sub: [10_080] });
  const partial = await store.setNotification('bot-a', { timeoutNotice: { main: [70] } });
  assert.deepEqual(partial.timeoutNotice, { main: [70], sub: [40] }, '缺 sub 键读回默认 [40]');

  // 旧 number 形状（旧页面缓存直接写回）：包成单元素数组，与数组同口径。
  const legacy = await store.setNotification('bot-a', { timeoutNotice: { main: 40, sub: 40 } });
  assert.deepEqual(legacy.timeoutNotice, { main: [40], sub: [40] }, '旧 number 读回单元素数组');
  const legacySingle = await store.setNotification('bot-a', { timeoutNotice: { main: 0, sub: 40 } });
  assert.deepEqual(legacySingle.timeoutNotice, { main: [], sub: [40] },
    '0 表示不通知：丢弃后该侧为空数组，另一侧照常');

  // 多阈值：去重升序，0 丢弃；空数组与全 0 都表示该类型关闭。
  const multi = await store.setNotification('bot-a', {
    timeoutNotice: { main: [120, 40, 120, 0], sub: [0] },
  });
  assert.deepEqual(multi.timeoutNotice, { main: [40, 120], sub: [] },
    '多阈值去重升序，0 丢弃，全 0 = 该类型关闭');
  const closed = await store.setNotification('bot-a', { timeoutNotice: { main: [], sub: 0 } });
  assert.deepEqual(closed.timeoutNotice, { main: [], sub: [] }, '空数组与 0 都关闭该类型');

  // 非法值整单拒绝：负数、超上限、小数、非数字项、混合类型项、null、true、
  // 超 16 条、多余键、顶层字符串、顶层数组。
  for (const bad of [
    { main: -1 },
    { main: [1.5] },
    { main: ['40'] },
    { main: [40, '40'] },
    { main: Array(17).fill(1) },
    { main: null },
    { main: true },
    { main: [40], other: 1 },
    '40',
    [],
  ]) {
    await assert.rejects(store.setNotification('bot-a', { timeoutNotice: bad }),
      undefined, `timeoutNotice ${JSON.stringify(bad)} 应被拒绝`);
  }
});

test('documents saved before timeoutNotice read back the 40/40 default', async () => {
  const { path, workspace, store } = await storeWithBot();
  await store.setNotification('bot-a', {
    events: { timeout: true, completed: true },
    workspaces: [workspace],
    timeoutNotice: { main: [50], sub: [60] },
  });
  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(document.version, CURRENT_DOCUMENT_VERSION,
    'timeout 键与 timeoutNotice 字段都是纯增量，不 bump 文档版本');

  // 模拟旧版本落盘文档：没有 timeout 事件键，也没有 timeoutNotice 字段。
  delete document.notifications['bot-a'].events.timeout;
  delete document.notifications['bot-a'].timeoutNotice;
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
  const reloaded = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await reloaded.load();
  const config = reloaded.notificationFor('bot-a');
  assert.equal(config.events.timeout, false, 'timeout 缺键读回 false');
  assert.deepEqual(config.timeoutNotice, { main: [40], sub: [40] }, 'timeoutNotice 缺字段读回 [40]/[40] 默认');
  assert.equal(config.events.completed, true, '其余字段不受增量回填影响');

  // 更早的版本落盘的是 number 形状：读回单元素数组，而不是当作非法丢弃。
  document.notifications['bot-a'].timeoutNotice = { main: 25, sub: 90 };
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
  const legacy = new BotWorkspaceStore(path, { defaultWorkspace: workspace });
  await legacy.load();
  assert.deepEqual(legacy.notificationFor('bot-a').timeoutNotice, { main: [25], sub: [90] },
    '已存 number 值读回数组');
});

test('notification binding entries accept ssh:// paths and keep rejecting the rest', async () => {
  const { store } = await storeWithBot();
  const saved = await store.setNotification('bot-a', {
    events: { completed: true },
    workspaces: ['ssh://win/D:/code/www/proj'],
    directories: ['ssh://win/D:/code/www', 'ssh://win/D:\\code\\www\\nested\\'],
    targets: [],
  });
  assert.deepEqual(saved.workspaces, ['ssh://win/D:/code/www/proj']);
  assert.deepEqual(saved.directories, ['ssh://win/D:/code/www', 'ssh://win/D:/code/www/nested']);
  await assert.rejects(store.setNotification('bot-a', { directories: ['ssh:///no-host'] }),
    undefined, '无主机名的 ssh:// 拒绝保存');
  await assert.rejects(store.setNotification('bot-a', { directories: ['file:///etc'] }),
    undefined, '非 ssh scheme 不按远程键收下');
  await assert.rejects(store.setNotification('bot-a', { directories: ['relative/path'] }),
    undefined, '相对路径依旧拒绝');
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

test('severity mapping covers the whole turn-end reason table', async () => {
  const cases = [
    { reason: { kind: 'completed' }, match: /✅\[完成\] 任务完成/ },
    { reason: { kind: 'error', error: { message: 'boom' } }, match: /⚠️\[异常\] 任务异常结束/ },
    { reason: { kind: 'blocked' }, match: /⚠️\[异常\] 任务异常结束/ },
    { reason: { kind: 'max-tokens' }, match: /⚠️\[异常\] 任务异常结束/ },
    { reason: { kind: 'interrupted' }, match: /ℹ️\[信息\] 任务已中断/ },
    { reason: { kind: 'aborted', reason: { kind: 'system' } }, match: /ℹ️\[信息\] 任务已中断/ },
    { reason: { kind: 'aborted' }, match: /ℹ️\[信息\] 任务已中断/ },
  ];
  for (const [index, item] of cases.entries()) {
    const delivered = [];
    const { notifier } = harness({ workspace: `/code/www/demo-${index}`, delivered });
    const session = { id: `session-sev-${index}`, header: { cwd: `/code/www/demo-${index}` } };
    await runTurn(notifier, session, { reason: item.reason });
    assert.equal(delivered.length, 1, `reason ${JSON.stringify(item.reason)} 应通知一次`);
    assert.match(delivered[0].text, item.match);
    if (item.reason.kind !== 'completed') {
      assert.match(delivered[0].text, new RegExp(`原因：${item.reason.kind}`));
    }
  }
});

test('interrupted notices keep the failure skeleton but downgrade to info', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { reason: { kind: 'interrupted' } });
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /ℹ️\[信息\] 任务已中断/);
  assert.doesNotMatch(text, /⚠️/);
  assert.match(text, /工作区：demo（\/code\/www\/demo）/);
  assert.match(text, /原因：interrupted/);
});

test('an empty recipient list logs a diagnosable warn instead of staying silent', async () => {
  // 「没有接收者」是配置问题，不是正常路径：日志要能直接回答「为什么没收到」，
  // 因此从 debug 提升为 warn，并带上事件/工作区/会话三个定位字段。
  const warnings = [];
  const service = {
    listWorkspaceNotificationTargets: async () => [],
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: { debug() {}, warn: (message) => warnings.push(message) },
  });
  await runTurn(notifier, SESSION);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[事件通知\]\[无接收者\]/u);
  assert.match(warnings[0], /event=completed/u);
  assert.match(warnings[0], /workspace="\/code\/www\/demo"/u);
  assert.match(warnings[0], /session=session-1/u);
});

test('the notifier hands every target to the delivery queue instead of dropping over a quota', async () => {
  // 改造前这里有一个 (bot,target) 令牌桶 + 同错误合并窗口，配额不足直接丢通知。
  // 现在通知一律入队（队列自己按顺序/上限/节流投递）：notifier 只负责「把这一条
  // 交给队列并等结果」，没有任何「拦下就丢」的分支。
  const delivered = [];
  const enqueued = [];
  const service = {
    listWorkspaceNotificationTargets: async () => [{
      channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }, {
      channel: 'telegram', botId: 'bot-b', targetId: 'tgt_two',
      target: { targetId: 'tgt_two', kind: 'chat', route: { chatId: '100' } },
    }],
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text, options) => {
      delivered.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
  };
  const queue = {
    enqueue(item) {
      enqueued.push(item);
      return item.deliver().then(() => true, () => false);
    },
    close: async () => ({ drained: true, remaining: 0, perSession: [] }),
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: { warn() {}, debug() {} },
    queue,
  });

  await runTurn(notifier, SESSION);

  assert.equal(enqueued.length, 2, '每个目标各一条队列条目');
  assert.deepEqual(enqueued.map((item) => item.targetId), ['tgt_one', 'tgt_two']);
  assert.deepEqual(enqueued.map((item) => item.sessionId), [SESSION.id, SESSION.id],
    '会话键 = sessionId：同会话内 FIFO，跨会话最新优先');
  assert.equal(enqueued[0].error, null, '成功通知不带错误指纹');
  assert.equal(delivered.length, 2, '两个目标都真的发出去了');
  assert.match(delivered[0].text, /✅\[完成\] 任务完成/);

  // 失败通知把 kind + message 作为错误指纹交给队列：只有显式配置
  // errorMergeMs > 0 时才可能被合并，默认（0）两条一模一样的失败也要各发一条。
  enqueued.length = 0;
  delivered.length = 0;
  const boom = { kind: 'error', error: { message: 'boom' } };
  await runTurn(notifier, SESSION, { reason: boom });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 2 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/end', data: { turn: 2, reason: boom } }, 'other');
  await notifier.whenIdle();
  assert.equal(enqueued.length, 4, '两次失败 × 两个目标，一条都没被合并掉');
  assert.deepEqual(enqueued[0].error, { kind: 'error', message: 'boom' }, '错误指纹进队列，由队列决定是否合并');
  assert.equal(delivered.length, 4, '默认不合并：重复错误正文照发');
});

test('notifications enqueued by the notifier keep the pre-queue body and options byte for byte', async () => {
  // 队列只接管顺序与节奏，正文/按钮/结构化 notice 与直接发送路径必须逐字一致。
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  const queuedDelivered = [];
  const queuedService = harness({ workspace: '/code/www/demo', delivered: queuedDelivered });
  const queued = createNotificationQueue({ minIntervalMs: 0, logger: { debug() {}, warn() {}, info() {} } });
  const queuedNotifier = createWorkspaceNotifier({
    deliveryService: queuedService.service,
    logger: { warn() {}, debug() {} },
    queue: queued,
  });
  await runTurn(notifier, SESSION);
  await runTurn(queuedNotifier, SESSION);
  assert.equal(delivered.length, 1);
  assert.equal(queuedDelivered.length, 1);
  assert.equal(queuedDelivered[0].text, delivered[0].text, '正文逐字一致');
  // noticeId / notificationId 是每次通知新生成的实例 id（本来就不该相等），
  // 其余交付选项必须逐字一致：按钮、结构化 notice 的正文/头部/严重度。
  const stripIds = (options) => ({
    ...options,
    notice: options.notice
      ? { ...options.notice, noticeId: '<id>' }
      : options.notice,
    actions: options.actions
      ? { ...options.actions, notificationId: '<id>' }
      : options.actions,
  });
  assert.deepEqual(stripIds(queuedDelivered[0].options), stripIds(delivered[0].options),
    '交付选项逐字一致（除实例 id）');
  await queued.close();
});

test('ten web sessions completing at once are all delivered, newest session first', async () => {
  // 用户要的「不丢」：改造前的 5 条/分钟令牌桶会静默丢掉 4~5 条。现在 10 条全部
  // 发出，且顺序符合「每会话 FIFO + 跨会话最新优先」（这里每个会话只有一条）。
  const delivered = [];
  const enqueueOrder = [];
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  let gated = false;
  const service = {
    listWorkspaceNotificationTargets: async () => [{
      channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }],
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      delivered.push(text.match(/Session ID：(\S+)/u)?.[1] ?? null);
      if (!gated) {
        // 第一条卡住：保证 10 条通知在同一个排队窗口里入队（顺序判定的输入）。
        gated = true;
        await gate;
      }
      return { sent: true };
    },
  };
  const inner = createNotificationQueue({ minIntervalMs: 0, logger: { debug() {}, warn() {}, info() {} } });
  const queue = {
    enqueue(item) {
      enqueueOrder.push(item.sessionId);
      return inner.enqueue(item);
    },
    close: () => inner.close(),
    stats: () => inner.stats(),
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: { warn() {}, debug() {} },
    queue,
  });
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    id: `session-${index + 1}`,
    title: `会话 ${index + 1}`,
    header: { cwd: `/code/www/demo-${index + 1}` },
  }));
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  // 十个会话并发跑完：先让这十条通知全部在队列里排好（第一条卡在 gate 上），
  // 再放行，检验真实出队顺序与「一条都不丢」。
  const runs = sessions.map((session) => (async () => {
    await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn: 1 } }, 'other');
    await notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  })());
  await waitFor(() => inner.stats().pending === 10, 'all ten notices to be queued');
  openGate();
  await Promise.all(runs);
  await notifier.whenIdle();

  assert.equal(enqueueOrder.length, 10);
  assert.equal(delivered.length, 10, '十条全部发出（一条都不丢）');
  assert.equal(new Set(delivered).size, 10, '没有重复投递');
  assert.equal(delivered[0], enqueueOrder[0], '最早入队的那条先出（它占住了第一次发送）');
  assert.deepEqual(delivered.slice(1), enqueueOrder.slice(1).reverse(),
    '其余按会话最近入队倒序：最后入队的会话先出');
  await notifier.close();
});

test('host-level event targets enumerate per event key with channel dedupe', async () => {
  const service = createDeliveryService();
  service.registerAdapter(startupAdapter('telegram',
    (botId) => ({
      events: {
        completed: false, failed: false, question: false,
        startup: false,
        shutdown: botId === 'bot_one',
        crash: botId === 'bot_two',
      },
      workspaces: [],
      directories: [],
      targets: botId === 'bot_one' ? ['tgt_one'] : ['tgt_two'],
    }),
    () => [
      { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } },
    ]));
  service.registerAdapter(startupAdapter('slack',
    (botId) => ({
      events: {
        completed: false, failed: false, question: false,
        startup: false,
        shutdown: botId === 'bot_one',
        crash: false,
      },
      workspaces: [],
      directories: [],
      targets: [],
    }),
    () => [
      { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } },
    ]));
  const ids = async (event) => (await service.listStartupNotificationTargets(event))
    .map((match) => [match.channel, match.botId, match.targetId]);
  assert.deepEqual(await ids('shutdown'), [
    ['telegram', 'bot_one', 'tgt_one'],
    ['slack', 'bot_one', 'tgt_two'],
  ], 'shutdown 按勾选枚举并按 bot+target 去重');
  assert.deepEqual(await ids('crash'), [['telegram', 'bot_two', 'tgt_two']],
    'crash 只发给勾选的机器人');
  assert.deepEqual(await ids(), [], 'startup 未勾选时为空');
});

test('sendHostEventNotice delivers to every target and degrades explicitly', async () => {
  const sends = [];
  const debugs = [];
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message), debug: (message) => debugs.push(message) };
  const targets = [
    { channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } } },
    { channel: 'telegram', botId: 'bot_one', targetId: 'tgt_two', target: { targetId: 'tgt_two', kind: 'chat', route: { chatId: '200' } } },
    { channel: 'telegram', botId: 'bot_one', targetId: 'tgt_three', target: { targetId: 'tgt_three', kind: 'chat', route: { chatId: '300' } } },
  ];
  const service = {
    listStartupNotificationTargets: async (event) => (event === 'shutdown' ? targets : []),
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ targetId: target.targetId, text });
      return { sent: true };
    },
  };
  // 宿主级通知（启动/停止/异常退出）刻意不入投递队列：进程正在启动或正在退出，
  // 排队等于丢给一个不会再有下一拍的队列。改造后它也**不再过任何限流**——就算
  // 调用方还按旧签名传一个「全拦」的守卫替身，也一条都拦不住（丢弃路径已删除）。
  const guard = { calls: 0, admit() { this.calls += 1; return false; } };
  assert.equal(await sendHostEventNotice(service, 'shutdown', shutdownNoticeText(), { logger, guard }), 3);
  assert.equal(sends.length, 3, '三个目标全部发送');
  assert.equal(guard.calls, 0, '宿主级通知不再调用任何限流守卫');
  assert.deepEqual(debugs, [], '不再有 suppressed debug');
  assert.match(sends[0].text, /^🛑\[停止\] DSH 宿主已停止\n时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);

  // 查询失败只警告不抛出；没有勾选者保持安静。
  const failing = {
    listStartupNotificationTargets: async () => {
      throw Object.assign(new Error('registry down'), { code: 'registry-down' });
    },
  };
  assert.equal(await sendHostEventNotice(failing, 'crash', crashNoticeText(), { logger }), 0);
  assert.match(warnings[0], /crash notification lookup failure/u);
  const idle = { listStartupNotificationTargets: async () => [] };
  assert.equal(await sendHostEventNotice(idle, 'crash', crashNoticeText(), { logger }), 0);
  assert.match(crashNoticeText(Number.NaN), /^❌\[致命\] 上次宿主异常退出（疑似 kill\/崩溃）\n时间：—$/u);
});

// ── 通知操作按钮：宿主收集层（方案 §4.2/§4.3/§4.6） ─────────────────────────

function builtInActionIds(options) {
  return (options?.actions?.buttons ?? []).map((entry) => entry.id);
}

test('completed notices carry the built-in 复制会话ID/打开会话/状态 buttons', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION);

  const { options } = delivered[0];
  assert.equal(options.format, 'markdown');
  assert.deepEqual(
    options.actions.buttons.map((entry) => [entry.id, entry.kind, entry.command]),
    [
      ['copy-session-id', 'command', 'copy-session-id'],
      ['open-session', 'command', 'open-session'],
      ['status', 'command', 'status'],
    ],
  );
  assert.equal(options.actions.sessionId, 'session-1');
  assert.match(options.actions.notificationId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
  assert.equal(options.actions.buttons[0].style, 'secondary', '复制会话ID is a plain secondary action');
  assert.equal(
    options.actions.buttons.some((entry) => entry.style === 'primary'),
    false,
    'completed no longer carries the primary 继续 button',
  );
  for (const entry of options.actions.buttons) assert.ok(entry.label.length > 0);
});

test('failed notices carry 重试任务/打开会话/状态 instead of 继续', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, { reason: { kind: 'error', error: { message: 'boom' } } });

  const { options } = delivered[0];
  assert.deepEqual(
    options.actions.buttons.map((entry) => [entry.id, entry.command]),
    [
      ['retry', 'retry'],
      ['open-session', 'open-session'],
      ['status', 'status'],
    ],
  );
  assert.equal(options.actions.buttons[0].style, 'primary');
});

test('a session id of an unusable shape drops the 打开会话/复制会话ID buttons but keeps the notice', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, { ...SESSION, id: 'bad session id' });
  assert.deepEqual(builtInActionIds(delivered[0].options), ['status']);
});

test('provider buttons are appended after the built-ins, with owner filled by dsh-im', async () => {
  const delivered = [];
  const contexts = [];
  const registry = createNotificationActionProviders();
  registry.register({
    id: 'ci-pipeline',
    events: ['completed'],
    async resolve(context) {
      contexts.push(context);
      return [{ id: 'rerun', label: '重跑构建', kind: 'callback', payload: { jobId: 42 } }];
    },
    async handle() { return { ok: true }; },
  });
  const { notifier } = harness({ workspace: '/code/www/demo', delivered, actionProviders: registry });
  await runTurn(notifier, SESSION);

  const buttons = delivered[0].options.actions.buttons;
  assert.deepEqual(buttons.map((entry) => entry.id), ['copy-session-id', 'open-session', 'status', 'rerun']);
  const rerun = buttons.at(-1);
  assert.equal(rerun.owner, 'ci-pipeline', 'the provider may not name another owner');
  assert.equal(rerun.once, true, 'callback buttons are one-shot by default');
  assert.deepEqual(rerun.payload, { jobId: 42 });

  assert.equal(contexts.length, 1, 'one notification collects once, not once per target');
  assert.equal(contexts[0].event, 'completed');
  assert.equal(contexts[0].workspace, '/code/www/demo');
  assert.equal(contexts[0].sessionId, 'session-1');
  assert.equal(contexts[0].severity, 'success');
  assert.deepEqual(contexts[0].channels, ['feishu']);
  assert.equal(typeof contexts[0].text, 'string');
  assert.ok(contexts[0].text.includes('任务完成'));
  assert.equal(contexts[0].notificationId, delivered[0].options.actions.notificationId);
});

test('a provider whose resolve never settles still lets the notice go out', async () => {
  const delivered = [];
  const registry = createNotificationActionProviders();
  let resolveCalls = 0;
  registry.register({
    id: 'slow-plugin',
    async resolve() {
      resolveCalls += 1;
      return new Promise(() => {});
    },
    async handle() { return { ok: true }; },
  });
  const { notifier } = harness({
    workspace: '/code/www/demo',
    delivered,
    actionProviders: registry,
    notificationActions: { resolveTimeoutMs: 25 },
  });

  const startedAt = Date.now();
  await runTurn(notifier, SESSION);
  const elapsed = Date.now() - startedAt;

  assert.equal(delivered.length, 1, 'the notice is never blocked by a stuck provider');
  assert.equal(resolveCalls, 1);
  assert.deepEqual(builtInActionIds(delivered[0].options), ['copy-session-id', 'open-session', 'status']);
  assert.ok(delivered[0].options.actions.buttons.every((entry) => entry.owner === undefined));
  assert.ok(elapsed < 2_000, `collection budget is bounded, took ${elapsed}ms`);
});

test('a provider that throws or returns an invalid button is dropped without silencing the notice', async () => {
  const delivered = [];
  const warnings = [];
  const registry = createNotificationActionProviders();
  registry.register({
    id: 'broken-plugin',
    events: ['completed'],
    async resolve() { throw new Error('boom'); },
    async handle() { return { ok: true }; },
  });
  registry.register({
    id: 'owner-forging-plugin',
    events: ['completed'],
    async resolve() {
      return [
        { id: 'rerun', label: '重跑', kind: 'callback', owner: 'another-plugin' },
        { id: 'Bad Id', label: '坏的', kind: 'command', command: 'status' },
      ];
    },
    async handle() { return { ok: true }; },
  });
  const { notifier } = harness({
    workspace: '/code/www/demo',
    delivered,
    actionProviders: registry,
    logger: { debug() {}, warn: (...args) => warnings.push(args.join(' ')) },
  });
  await runTurn(notifier, SESSION);

  assert.equal(delivered.length, 1);
  assert.deepEqual(builtInActionIds(delivered[0].options), ['copy-session-id', 'open-session', 'status']);
  assert.ok(warnings.some((line) => line.includes('owner-forging-plugin')), 'the invalid button is reported');
  assert.ok(warnings.some((line) => line.includes('a provider button must not set owner')));
});

test('startup and crash notices never call a provider, shutdown carries no buttons at all', async () => {
  const deliveries = [];
  let resolveCalls = 0;
  const registry = createNotificationActionProviders();
  registry.register({
    id: 'ci-pipeline',
    async resolve() { resolveCalls += 1; return []; },
    async handle() { return { ok: true }; },
  });
  const service = {
    async listStartupNotificationTargets() {
      return [{ botId: 'bot-a', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'user', route: {} } }];
    },
    async sendWorkspaceNotice(botId, target, text, options) {
      deliveries.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
  };
  const logger = { debug() {}, warn() {} };

  await sendHostEventNotice(service, 'startup', '🚀 DSH 已启动', { actionProviders: registry, logger });
  await sendHostEventNotice(service, 'crash', '❌ 上次宿主异常退出', { actionProviders: registry, logger });
  await sendHostEventNotice(service, 'shutdown', '👋 DSH 已停止', { actionProviders: registry, logger });

  assert.equal(deliveries.length, 3);
  assert.deepEqual(builtInActionIds(deliveries[0].options), ['status', 'menu']);
  assert.deepEqual(builtInActionIds(deliveries[1].options), ['status', 'menu']);
  assert.equal(deliveries[2].options.actions, undefined, 'shutdown keeps the exact pre-actions shape');
  assert.deepEqual(Object.keys(deliveries[2].options), ['format']);
  assert.equal(resolveCalls, 0, 'boot/crash/shutdown never depend on third-party plugins');
});

test('the startup notice path uses the same provider registry but still skips provider collection', async () => {
  const deliveries = [];
  let resolveCalls = 0;
  const registry = createNotificationActionProviders();
  registry.register({
    id: 'ci-pipeline',
    async resolve() { resolveCalls += 1; return []; },
    async handle() { return { ok: true }; },
  });
  const service = {
    async listStartupNotificationTargets() {
      return [{ botId: 'bot-a', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'user', route: {} } }];
    },
    async sendWorkspaceNotice(botId, target, text, options) {
      deliveries.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
  };

  const count = await scheduleStartupNotice(service, {
    logger: { debug() {}, warn() {} },
    uptime: () => 0,
    delayMs: 0,
    actionProviders: registry,
    setTimer: (fn) => { fn(); return { unref() {} }; },
  });
  assert.equal(count, 1);
  assert.deepEqual(builtInActionIds(deliveries[0].options), ['status', 'menu']);
  assert.equal(resolveCalls, 0);
});

test('one fan-out to several targets shares a single notificationId and one provider resolve', async () => {
  const delivered = [];
  const targets = [
    { channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } } },
    { channel: 'telegram', botId: 'bot-b', targetId: 'tgt_two', target: { targetId: 'tgt_two', kind: 'chat', route: { chatId: '9' } } },
  ];
  let resolveCalls = 0;
  const registry = createNotificationActionProviders();
  registry.register({
    id: 'ci-pipeline',
    async resolve() {
      resolveCalls += 1;
      return [{ id: 'rerun', label: '重跑构建', kind: 'callback' }];
    },
    async handle() { return { ok: true }; },
  });
  const { notifier } = harness({ workspace: '/code/www/demo', delivered, targets, actionProviders: registry });
  await runTurn(notifier, SESSION);

  assert.equal(delivered.length, 2);
  assert.equal(resolveCalls, 1, 'one user-visible notification collects buttons once');
  const [first, second] = delivered;
  assert.equal(first.options.actions.notificationId, second.options.actions.notificationId);
  assert.deepEqual(builtInActionIds(first.options), builtInActionIds(second.options));
  assert.ok(builtInActionIds(first.options).includes('rerun'));
});

test('a host question is still presented without notification buttons', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  const presented = await notifier.presentQuestion('session-1', '/code/www/demo', {
    id: 'question-1', questions: [{ id: 'q1', text: '继续吗？', options: [] }],
  }, { signal: undefined });
  assert.equal(presented, false);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].question, true);
  const options = delivered[0].args[3] ?? {};
  assert.equal(Object.hasOwn(options, 'actions'), false, 'question cards already carry their own interaction');
});

test('a turn notice carries severity styling and action buttons in one delivery', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await runTurn(notifier, SESSION, {
    reason: { kind: 'error', error: { message: 'boom' } },
  });

  assert.equal(delivered.length, 1);
  const options = delivered[0].options;
  assert.equal(options.format, 'markdown');
  // severity 线：结构化 notice 决定飞书样式卡。
  assert.equal(options.notice.severity, 'warning');
  assert.match(options.notice.title, /异常/u);
  assert.match(options.notice.banner, /^\*\*⚠️\[异常\] 任务异常结束\*\*/u);
  // 操作按钮线：同一份投递选项里带内置按钮，两条线共存不互相覆盖。
  assert.deepEqual(
    options.actions.buttons.map((entry) => entry.id),
    ['retry', 'open-session', 'status'],
  );
  assert.equal(options.actions.sessionId, 'session-1');
  assert.equal(typeof options.actions.notificationId, 'string');

  // 非 notify 的纯文本保持不变：文案首行仍是 severity 首行，动作只在选项里。
  assert.match(delivered[0].text, /^⚠️\[异常\] 任务异常结束\n/u);
  assert.equal(delivered[0].text.includes('操作：'), false);
});

// ── 会话超时通知（timeout 事件）──────────────────────────────────────────────
// 计时器走真实 setTimeout（notifier 不注入），这里用 node:test 的 mock.timers
// 快进分钟级时长，真实等待为 0；notifier 的内部异步用 setImmediate 排空。

const TIMEOUT_TICK = (minutes) => minutes * 60_000;
/** notifier 的模型兜底读取时限（3 秒）；测试用同一常量快进有界竞速的兜底计时器。 */
const TIMEOUT_MODEL_READ_FALLBACK_MS = 3_000;

async function flushAsync() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function timeoutHarness({ delivered, thresholdsFor, logger = null, listTargets = null } = {}) {
  const service = {
    // 默认一个工作区通知目标；listTargets(workspace, event) 让用例按工作区/
    // 事件造「没有接收者」的真实失败路径（血缘去重要求空投递不吞族内通知）。
    listWorkspaceNotificationTargets: async (workspace, event) => (listTargets
      ? listTargets(workspace, event)
      : [{
        channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one',
        target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
      }]),
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text, options) => {
      delivered.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
    presentWorkspaceQuestion: async () => false,
    // notifier 按阈值数组安排计时器；返回 number[]（空数组 = 该类型关闭）。
    ...(thresholdsFor ? { timeoutNoticeThresholdsFor: thresholdsFor } : {}),
  };
  return createWorkspaceNotifier({
    deliveryService: service,
    logger: logger ?? { debug() {}, warn() {} },
  });
}

function userMessage(text, rpcId) {
  return {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', ...(rpcId ? { rpcId } : {}) }, content: [{ type: 'text', text }] },
  };
}

test('an armed timeout timer fires one info notice with status and open-session buttons', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('还没跑完的提示词', 'rpc-1'), 'im');

  // 39 分钟未到阈值；第 40 分钟整点回合仍未结束 → 发送一条超时通知。
  t.mock.timers.tick(TIMEOUT_TICK(39));
  await flushAsync();
  assert.equal(delivered.length, 0);

  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /^⏰\[超时\] 会话运行超时\n/u);
  assert.match(text, /工作区：demo（\/code\/www\/demo）/);
  assert.match(text, /会话：修复登录/);
  assert.match(text, /Session ID：session-1/);
  assert.match(text, /首条提示词：还没跑完的提示词/);
  assert.match(text, /本条提示词：还没跑完的提示词/);
  assert.match(text, /已超过设定阈值（40 分钟）仍未结束/);

  const { options } = delivered[0];
  assert.equal(options.notice.severity, 'info');
  assert.equal(options.notice.title, '⏰[超时] 会话运行超时');
  assert.equal(options.notice.banner, undefined, 'info 通知不产生异常横幅');
  assert.equal(options.notice.header.split('\n')[0], '工作区：demo（/code/www/demo）',
    '主会话字段块没有类型行');
  assert.equal(options.format, 'markdown');
  // 按钮只有 状态 + 打开会话：回合仍在跑，没有可续跑的主操作。
  assert.deepEqual(
    options.actions.buttons.map((entry) => [entry.id, entry.kind, entry.command]),
    [
      ['status', 'command', 'status'],
      ['open-session', 'command', 'open-session'],
    ],
  );
  assert.equal(options.actions.sessionId, 'session-1');

  // 计时器是一次性的：再多走一小时也不重复发送。
  t.mock.timers.tick(TIMEOUT_TICK(60));
  await flushAsync();
  assert.equal(delivered.length, 1);
});

test('multiple thresholds each fire one notice carrying its own minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  // 并集查询返回多条阈值（升序）：每条各安排一个计时器、各发一条通知。
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40, 120, 240] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('多阈值提示词', 'rpc-1'), 'im');

  // 39 分钟：一条都还没到。
  t.mock.timers.tick(TIMEOUT_TICK(39));
  await flushAsync();
  assert.equal(delivered.length, 0);

  // 40 分钟：第一条（正文写它自己的阈值）。
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /已超过设定阈值（40 分钟）仍未结束/);

  // 120 分钟：第二条，去重键含阈值所以不会被第一条挡住。
  t.mock.timers.tick(TIMEOUT_TICK(80));
  await flushAsync();
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /已超过设定阈值（120 分钟）仍未结束/);

  // 240 分钟：第三条。
  t.mock.timers.tick(TIMEOUT_TICK(120));
  await flushAsync();
  assert.equal(delivered.length, 3);
  assert.match(delivered[2].text, /已超过设定阈值（240 分钟）仍未结束/);
  assert.deepEqual(delivered.map((entry) => entry.options.notice.title),
    ['⏰[超时] 会话运行超时', '⏰[超时] 会话运行超时', '⏰[超时] 会话运行超时']);

  // 每个阈值只发一次：再走一小时没有第四条。
  t.mock.timers.tick(TIMEOUT_TICK(60));
  await flushAsync();
  assert.equal(delivered.length, 3);
});

test('a timeout notice carries the running model and agent performance metrics', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('长任务提示词', 'rpc-1'), 'im');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'request/header',
    data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } }, reason: 'new' },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'step/start', data: { turn: 1, step: 0 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'tool/call', data: { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{}' } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'tool/result', data: { turn: 1, step: 0, message: {} } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1, step: 0,
      message: { content: [{ type: 'text', text: '进展顺利' }] },
      usage: { inputTokens: 123_456, outputTokens: 45_678, cacheReadTokens: 89_012, reasoningTokens: 23_456 },
    },
  }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'step/start', data: { turn: 1, step: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{}' } }, 'other');

  // 39 分钟处工具返回，最后活动刷新到 1 分钟前；到点提示「仍在产出」。
  t.mock.timers.tick(TIMEOUT_TICK(39));
  await flushAsync();
  await notifier.enqueue(SESSION.id, SESSION, { type: 'tool/result', data: { turn: 1, step: 1, message: {} } }, 'other');

  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /模型：deepseek\/deepseek-chat（推理 high）\n/u);
  assert.match(text, /步数：2 步 · 工具调用 2 次\n/u);
  assert.match(text, /Token：入 12\.35万 · 出 4\.57万（缓存读 8\.90万 · 推理 2\.35万）\n/u);
  assert.match(text, /最后活动：1分0秒前（工具 read）\n/u);
  assert.match(text, /已超过设定阈值（40 分钟）仍未结束，请留意任务进度。\n回合仍在产出新的模型\/工具事件，可继续等待其完成。/u);
});

test('a stalled turn gets the stuck hint instead of the still-producing one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'new' } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'step/start', data: { turn: 1, step: 0 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, { type: 'tool/call', data: { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{}' } }, 'other');
  // 开局后 40 分钟无任何新事件：最后活动停在 40 分钟前，判定为可能卡住。
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 1);
  const text = delivered[0].text;
  assert.match(text, /模型：deepseek\/deepseek-chat\n/u, '无 reasoningEffort 时省略推理括号');
  assert.match(text, /步数：1 步 · 工具调用 1 次\n/u);
  assert.match(text, /最后活动：40分0秒前（工具 bash）\n/u);
  assert.match(text, /最近 40分0秒 无新的模型\/工具事件，回合可能已卡住，建议检查进度或停止后重试。/u);
});

test('timeout metrics degrade to — and the model falls back to session.models()', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delivered = [];
  // 无 request/header 时兜底走 session.models() 的 current；缺失 / 抛错 /
  // 永不落定（有界竞速兜住）的会话各自落「—」。
  const slowSession = { ...SESSION, id: 'session-slow', models: () => new Promise(() => {}) };
  const badSession = { ...SESSION, id: 'session-bad', models: async () => { throw new Error('boom'); } };
  const goodSession = {
    ...SESSION,
    id: 'session-good',
    models: async () => ({ current: { provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'medium' } }),
  };
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  for (const session of [slowSession, badSession, goodSession]) {
    await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn: 1 } }, 'other');
    await notifier.enqueue(session.id, session, userMessage('兜底提示词', 'rpc-1'), 'im');
  }
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  // 立即落定（正常返回 / 抛错）的两条先发；永不落定的慢会话还挂在有界读取上，
  // 3 秒兜底计时器此刻才创建，属于 40 分钟 tick 窗口之外。
  assert.equal(delivered.length, 2);
  t.mock.timers.tick(TIMEOUT_MODEL_READ_FALLBACK_MS);
  await flushAsync();
  assert.equal(delivered.length, 3);
  const bySession = Object.fromEntries(delivered.map((entry) => [entry.text.match(/Session ID：([\w-]+)/u)[1], entry.text]));
  assert.match(bySession['session-good'], /模型：openai\/gpt-5\.2（推理 medium）\n/u);
  assert.match(bySession['session-slow'], /模型：—\n/u);
  assert.match(bySession['session-bad'], /模型：—\n/u);
  for (const text of Object.values(bySession)) {
    assert.match(text, /步数：— · 工具调用 —\n/u);
    assert.match(text, /Token：—\n/u);
    assert.match(text, /最后活动：—\n/u);
    // 无任何活动记录时不给卡住/产出解读，正文保持单行。
    assert.equal(text.split('\n\n')[1].includes('\n'), false);
  }
});

test('an empty threshold list arms nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  // 该类型关闭（空数组），或阈值列表里的条目都不可用（0 / 非整数 / 重复）：
  // 一律不安排计时器，也不产生任何通知。
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('关闭了超时通知', 'rpc-1'), 'im');
  t.mock.timers.tick(TIMEOUT_TICK(300));
  await flushAsync();
  assert.equal(delivered.length, 0);

  // 只有不可用条目（0 / 小数 / 重复）时同样安静：防御 service 的异常返回。
  const odd = timeoutHarness({ delivered, thresholdsFor: async () => [0, 1.5, -5, 40, 40] });
  await odd.enqueue('session-2', { id: 'session-2', header: { cwd: '/code/www/demo' } },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 1, '只有合法的 40 被安排，且重复条目只发一条');
  assert.match(delivered[0].text, /已超过设定阈值（40 分钟）/);
});

test('a multi-threshold turn is fully cleared by turn/end and by close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [10, 20, 30] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('三条阈值', 'rpc-1'), 'im');

  // 10 分钟那条先到点，已经发出。
  t.mock.timers.tick(TIMEOUT_TICK(10));
  await flushAsync();
  assert.equal(delivered.length, 1);

  // 回合结束：剩下 20/30 两条一起清掉，之后不会补发超时通知
  // （turn/end 本身只多一条完成通知）。
  await notifier.enqueue(SESSION.id, SESSION,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await flushAsync();
  const afterTurnEnd = delivered.length;
  assert.equal(afterTurnEnd, 2, '超时一条 + 完成一条');
  t.mock.timers.tick(TIMEOUT_TICK(30));
  await flushAsync();
  assert.equal(delivered.length, afterTurnEnd, 'turn/end 清掉剩余全部阈值');

  // close() 同样清掉整组阈值：新回合里一条都不发。
  const closed = timeoutHarness({ delivered, thresholdsFor: async () => [5, 15] });
  await closed.enqueue('session-2', { id: 'session-2', header: { cwd: '/code/www/demo' } },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  closed.close();
  t.mock.timers.tick(TIMEOUT_TICK(15));
  await flushAsync();
  assert.equal(delivered.length, afterTurnEnd, 'close 清掉剩余全部阈值');
});

test('a subagent timeout notice leads with the 子会话 marker and asks for the sub threshold', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const lookups = [];
  const notifier = timeoutHarness({
    delivered,
    thresholdsFor: async (workspace, isSub) => {
      lookups.push([workspace, isSub]);
      return isSub ? [15] : [40];
    },
  });
  const sub = { ...SESSION, id: 'session-sub', header: { cwd: '/code/www/demo', origin: 'subagent' } };
  await notifier.enqueue(sub.id, sub, { type: 'turn/start', data: { turn: 1 } }, 'other');
  assert.deepEqual(lookups, [['/code/www/demo', true]], '子会话按 sub 字段查询阈值');

  // 14 分钟未到子会话阈值。
  t.mock.timers.tick(TIMEOUT_TICK(14));
  await flushAsync();
  assert.equal(delivered.length, 0);

  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  assert.equal(delivered.length, 1);
  const { options } = delivered[0];
  assert.equal(options.notice.header.split('\n')[0], '类型：子会话', '子会话字段块首行是类型行');
  assert.match(delivered[0].text, /类型：子会话\n工作区：demo（\/code\/www\/demo）/);
  assert.match(delivered[0].text, /已超过设定阈值（15 分钟）/);
});

test('turn/end before the threshold disarms the timer and sends nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  // 用户主动取消保持静默：超时计时器随 turn/end 清理，也不会混入完成通知。
  await notifier.enqueue(SESSION.id, SESSION,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 0);
});

test('nothing is armed without a listening bot, a workspace, or a working lookup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];

  // 没有机器人勾选 timeout（查询返回 []，即该类型关闭）：不安排、不发送。
  const idle = timeoutHarness({ delivered, thresholdsFor: async () => [] });
  await idle.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 0);

  // 查询抛错：只 warn 一条，不安排计时器、不抛出。
  const warnings = [];
  const broken = timeoutHarness({
    delivered,
    thresholdsFor: async () => {
      throw Object.assign(new Error('registry down'), { code: 'registry-down' });
    },
    logger: { debug() {}, warn: (message) => warnings.push(message) },
  });
  await broken.enqueue('session-2', { id: 'session-2', header: { cwd: '/code/www/demo' } },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 0);
  assert.equal(warnings.length, 1, '查询失败只 warn 一条');
  assert.match(warnings[0], /session-timeout lookup failure/);

  // 查询返回非数组（防御性）：同样不安排，不抛错。
  const notArray = timeoutHarness({ delivered, thresholdsFor: async () => 40 });
  await notArray.enqueue('session-4', { id: 'session-4', header: { cwd: '/code/www/demo' } },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 0);

  // 会话没有工作区：连阈值查询都不发生。
  const lookups = [];
  const homeless = timeoutHarness({
    delivered,
    thresholdsFor: async (...args) => lookups.push(args),
  });
  await homeless.enqueue('session-3', { id: 'session-3', header: {} },
    { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(lookups.length, 0);
  assert.equal(delivered.length, 0);
});

test('a pending question defers the timeout until the next user message restarts it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [30] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, userMessage('继续部署'), 'im');

  // 问题挂出：计时器立即清理，挂起期间到点不发。
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', {
    id: 'question-1', questions: [{ id: 'q1', text: '继续吗？', options: [] }],
  });
  t.mock.timers.tick(TIMEOUT_TICK(30));
  await flushAsync();
  assert.equal(delivered.length, 0, '提问挂起期间超时通知被顺延');

  // 同回合再收到 user/message：重新起算，29 分钟仍未到阈值。
  await notifier.enqueue(SESSION.id, SESSION, userMessage('继续', 'rpc-2'), 'im');
  t.mock.timers.tick(TIMEOUT_TICK(29));
  await flushAsync();
  assert.equal(delivered.length, 0);

  // 重新起算后 30 分钟到点：照常发送。
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /已超过设定阈值（30 分钟）/);
});

test('a re-armed timer in the same turn cannot send a second timeout notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [20] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  t.mock.timers.tick(TIMEOUT_TICK(20));
  await flushAsync();
  assert.equal(delivered.length, 1);

  // 同回合内再次起算（提问挂起后来了新消息）：sent key 挡住第二条。
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', { id: 'q', questions: [] });
  await notifier.enqueue(SESSION.id, SESSION, userMessage('再等等'), 'im');
  t.mock.timers.tick(TIMEOUT_TICK(20));
  await flushAsync();
  assert.equal(delivered.length, 1, '每回合至多一条超时通知');
});

test('close() clears every armed timeout timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  notifier.close();
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(delivered.length, 0);
  // close 之后事件不再产生任何通知（turn/end 的完成通知同样静默）。
  await notifier.enqueue(SESSION.id, SESSION,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, 'other');
  await flushAsync();
  assert.equal(delivered.length, 0);
});

// ── 会话超时通知：血缘（父/子/孙）去重 ──────────────────────────────────────
// 父子/祖孙会话共享 familyKey：一次连续活动窗口内同一阈值只发一条（先到点者
// 发），不同阈值各自独立；只有 notify() 真的投递到 ≥1 个准入目标才记账；族内
// 回合全部结束后才清账（close() 全清）。下面全部用真实事件流 + mock 计时器。

/** delivered 里还混着 turn/end 的完成通知，计数只挑「超时」这一类。 */
const timeoutNotices = (delivered) => delivered.filter((entry) => entry.text.startsWith('⏰[超时]'));

/** 父会话：没有 parentSession，是血缘链的根。 */
const parentSessionOf = (id, cwd = '/code/www/demo') => ({ id, title: '父会话', header: { cwd } });

/** 子会话：header.parentSession 指向直接父、origin=subagent。 */
const childSessionOf = (id, parentId, cwd = '/code/www/demo') => ({
  id, title: '子会话', header: { cwd, origin: 'subagent', parentSession: parentId },
});

/** debug/warn 分桶记录：断言跳过原因只写 debug、空投递写 warn 等行为。 */
function recordingLogger() {
  const debug = [];
  const warn = [];
  return {
    debug,
    warn,
    logger: { debug: (message) => debug.push(message), warn: (message) => warn.push(message) },
  };
}

const startTurn = (notifier, session, turn = 1) =>
  notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn } }, 'other');

const endTurn = (notifier, session, turn = 1, reason = { kind: 'completed' }) =>
  notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn, reason } }, 'other');

const promptTurn = (notifier, session, text, rpcId) =>
  notifier.enqueue(session.id, session, userMessage(text, rpcId), 'im');

test('parent and child sharing a threshold emit exactly one family timeout notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40], logger });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  // 真实场景里两个会话不会同毫秒开工：父先跑 1 分钟再开子会话，让父子计时器
  // 各自独立到点（不是同一次 tick 里靠族内并发串行化兜住去重）。
  await startTurn(notifier, parent);
  await promptTurn(notifier, parent, '先跑父任务', 'rpc-parent');
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  await startTurn(notifier, child);
  await promptTurn(notifier, child, '再跑子任务', 'rpc-child');
  assert.equal(timeoutNotices(delivered).length, 0);

  // 39 分钟之后父会话到点（t=40）：先到点者发一条。
  t.mock.timers.tick(TIMEOUT_TICK(39));
  await flushAsync();
  let notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Session ID：session-parent/u, '先到点的父会话发');
  assert.match(notices[0].text, /已超过设定阈值（40 分钟）仍未结束/u);

  // 1 分钟后子会话到点（t=41）：同一阈值已在族内记过，不再发；只留一条 debug
  //（带 sessionId 与分钟数，不带用户可见内容）。
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1, '父子同阈值一族只发一条');
  const skipped = debug.filter((line) => line.includes('session-timeout notice skipped'));
  assert.equal(skipped.length, 1, '子会话记一条跳过 debug');
  assert.match(skipped[0], /minutes=40/u);
  assert.match(skipped[0], /session=session-child/u);
  assert.equal(notices[0].text.includes('skipped'), false, '跳过原因不进正文');

  // 再走一小时也不会补出第二条。
  t.mock.timers.tick(TIMEOUT_TICK(60));
  await flushAsync();
  assert.equal(timeoutNotices(delivered).length, 1);
});

test('different thresholds in one family each notify once with their own minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  // 主会话阈值 [40]、子会话阈值 [120]：族内比对只看阈值数值，不同阈值不互相吞。
  const notifier = timeoutHarness({
    delivered,
    thresholdsFor: async (workspace, isSub) => (isSub ? [120] : [40]),
  });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);

  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  let notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  assert.match(notices[0].text, /已超过设定阈值（40 分钟）仍未结束/u);

  // 子会话的 120 分钟到点：另一条阈值照常发，正文写它自己的分钟数。
  t.mock.timers.tick(TIMEOUT_TICK(80));
  await flushAsync();
  notices = timeoutNotices(delivered);
  assert.equal(notices.length, 2, '不同阈值各自独立');
  assert.match(notices[1].text, /类型：子会话\n/u);
  assert.match(notices[1].text, /Session ID：session-child/u);
  assert.match(notices[1].text, /已超过设定阈值（120 分钟）仍未结束/u);
});

test('the family ledger resets only after every turn in the family has ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40] });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(timeoutNotices(delivered).length, 1);

  // 反例：只父会话 turn/end（子会话还在跑），族内窗口不结束、记账不清；父子
  // 重开新回合后同一阈值仍然不再发。
  await endTurn(notifier, parent, 1);
  await startTurn(notifier, parent, 2);
  await endTurn(notifier, child, 1);
  await startTurn(notifier, child, 2);
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  assert.equal(timeoutNotices(delivered).length, 1,
    '族内仍有活动回合时窗口不重置，新回合不再发同一阈值');

  // 正向：族内回合全部结束后才清账，下一次工作重新从零计数。
  await endTurn(notifier, parent, 2);
  await endTurn(notifier, child, 2);
  await flushAsync();
  await startTurn(notifier, parent, 3);
  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  const notices = timeoutNotices(delivered);
  assert.equal(notices.length, 2, '族内全部回合结束后重新计数');
  assert.match(notices[1].text, /Session ID：session-parent/u);
  assert.match(notices[1].text, /已超过设定阈值（40 分钟）仍未结束/u);
});

test('a failed family delivery does not swallow a later sibling timeout notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { debug, warn, logger } = recordingLogger();
  // 父会话所在工作区一个接收目标都没有（连机器人本体兜底也拿不到目标）：notify()
  // 记「无接收者」warn、返回 false，不写族内记账；子会话工作区有目标，后到点仍发。
  const notifier = timeoutHarness({
    delivered,
    thresholdsFor: async () => [40],
    logger,
    listTargets: (workspace) => (workspace === '/code/www/parent-empty'
      ? []
      : [{
        channel: 'feishu', botId: 'bot-a', targetId: 'tgt_one',
        target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
      }]),
  });
  const parent = parentSessionOf('session-parent', '/code/www/parent-empty');
  const child = childSessionOf('session-child', 'session-parent', '/code/www/demo');
  await startTurn(notifier, parent);
  // 父会话先到点：先走 5 分钟，再开子会话回合（它的 40 分钟在 t=45 到点）。
  t.mock.timers.tick(TIMEOUT_TICK(5));
  await flushAsync();
  await startTurn(notifier, child);

  t.mock.timers.tick(TIMEOUT_TICK(35));
  await flushAsync();
  assert.equal(timeoutNotices(delivered).length, 0, '父会话空投递，没有发出超时通知');
  assert.ok(warn.some((line) => line.includes('[事件通知][无接收者]')
    && line.includes('event=timeout')
    && line.includes('workspace="/code/www/parent-empty"')
    && line.includes('session=session-parent')
    && line.includes('fallback=bot-self-unavailable')),
  '空投递留下可定位的无接收者 warn');

  t.mock.timers.tick(TIMEOUT_TICK(5));
  await flushAsync();
  const notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1, '父会话空投递不记账，子会话照常补发');
  assert.match(notices[0].text, /类型：子会话\n/u);
  assert.match(notices[0].text, /Session ID：session-child/u);
  assert.equal(debug.some((line) => line.includes('session-timeout notice skipped')), false,
    '子会话不是被族内去重跳过');
});

test('sibling sessions under one parent share a single timeout notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40], logger });
  const parent = parentSessionOf('session-parent');
  const first = childSessionOf('session-child-a', 'session-parent');
  const second = childSessionOf('session-child-b', 'session-parent');
  // 三个会话相隔 1 分钟开工：计时器各自到点，只靠族内记账去重。
  await startTurn(notifier, parent);
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  await startTurn(notifier, first);
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  await startTurn(notifier, second);

  // t=40 父会话到点发一条。
  t.mock.timers.tick(TIMEOUT_TICK(38));
  await flushAsync();
  let notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Session ID：session-parent/u);

  // t=41 / t=42 两个子会话先后到点：同一父下共一个 familyKey，都被记过挡下。
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  t.mock.timers.tick(TIMEOUT_TICK(1));
  await flushAsync();
  notices = timeoutNotices(delivered);
  assert.equal(notices.length, 1, '同一父下的三个会话共一个 familyKey，只发一条');
  const skipped = debug.filter((line) => line.includes('session-timeout notice skipped'));
  assert.equal(skipped.length, 2, '两个子会话各记一条跳过 debug');
  assert.ok(skipped.some((line) => line.includes('session=session-child-a')));
  assert.ok(skipped.some((line) => line.includes('session=session-child-b')));
});

test('independent sessions without a parent each keep their own timeout notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, thresholdsFor: async () => [40], logger });
  const rootA = { id: 'session-root-a', title: '独立会话 A', header: { cwd: '/code/www/demo' } };
  const rootB = { id: 'session-root-b', title: '独立会话 B', header: { cwd: '/code/www/demo' } };
  await startTurn(notifier, rootA);
  await startTurn(notifier, rootB);

  t.mock.timers.tick(TIMEOUT_TICK(40));
  await flushAsync();
  const notices = timeoutNotices(delivered);
  assert.equal(notices.length, 2, '无血缘的两个会话互不影响，各发一条');
  assert.deepEqual(
    notices.map((entry) => entry.text.match(/Session ID：([\w-]+)/u)[1]).sort(),
    ['session-root-a', 'session-root-b'],
  );
  assert.equal(debug.some((line) => line.includes('session-timeout notice skipped')), false,
    '没有血缘的会话不会被族内去重跳过');
});

// ── 完成通知族级压发 ───────────────────────────────────────────────────────
// 父会话先跑完、子代理还在干活时立刻发「完成」在 IM 侧是假的（活刚派下去），而
// 子代理真正干完那一刻反而完全静默。族里还有活动回合就把这条通知压住，等最后
// 一个活动回合结束时只发一条，正文/头信息取父会话那一回合的快照。

/** 只挑完成/失败类通知（delivered 里可能还混着超时通知）。 */
const turnEndNotices = (delivered) => delivered.filter((entry) => (
  /^(✅\[完成\]|⚠️\[异常\]|ℹ️\[信息\])/u.test(entry.text)
));

/** 子代理会话的中间输出：只进 state，不该出现在父会话的完成通知正文里。 */
const assistantSays = (notifier, session, text, turn = 1) =>
  notifier.enqueue(session.id, session, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn, step: 0, message: { content: [{ type: 'text', text }] } },
  }, 'other');

/** 一次工具调用事件：A（派生工具短延时复查）的判定输入。 */
const toolCall = (notifier, session, name, turn = 1) =>
  notifier.enqueue(session.id, session, { type: 'tool/call', data: { turn, name } }, 'other');

// 与 workspace-notifier 里的常量同值（这里显式钉住量级，实现改大/改小会让用例红）：
// 派生工具短延时复查 2s、压住期间的周期复查 30min、族内回合的陈旧时限 3h。
const SPAWNED_RECHECK_TICK = 2_000;
const HOLD_RECHECK_TICK = 30 * 60_000;
const STALE_FAMILY_TURN_TICK = 3 * 60 * 60_000;

test('a parent turn ending while a subagent still runs holds the notice until the family idles', async () => {
  const delivered = [];
  const { logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await promptTurn(notifier, parent, '父任务提示词', 'rpc-parent');
  await assistantSays(notifier, parent, '父会话的最终回复');
  await startTurn(notifier, child);
  await assistantSays(notifier, child, '子代理中间输出');

  // 父会话先结束：子代理还有活动回合 → 压住，一条都不发。
  await endTurn(notifier, parent, 1);
  assert.equal(delivered.length, 0, '父会话先结束而子代理仍在跑时不投递');

  // 子代理（族里最后一个活动回合）结束：补发恰好一条，正文是父会话的最终回复。
  await endTurn(notifier, child, 1);
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '族空闲时恰好投递一条');
  assert.match(notices[0].text, /^✅\[完成\] 任务完成\n/u);
  assert.match(notices[0].text, /最终回复：父会话的最终回复/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  assert.match(notices[0].text, /会话：父会话/u);
  assert.match(notices[0].text, /本条提示词：父任务提示词/u);
  assert.doesNotMatch(notices[0].text, /子代理中间输出/u, '正文不混入子代理输出');
  // 按钮/结构化通知仍走既有 notify 路径，会话 ID 是父会话的。
  assert.equal(notices[0].options.notice.severity, 'success');
  assert.equal(notices[0].options.actions.sessionId, 'session-parent');
});

test('a two-level subagent chain delivers its family notice only when the last turn ends', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  const grandchild = childSessionOf('session-grandchild', 'session-child');
  await startTurn(notifier, parent);
  await assistantSays(notifier, parent, '两级父回复');
  await startTurn(notifier, child);
  await startTurn(notifier, grandchild);

  await endTurn(notifier, parent, 1);
  assert.equal(delivered.length, 0, '子/孙还在跑，父会话结束不投递');
  await endTurn(notifier, child, 1);
  assert.equal(delivered.length, 0, '孙代理还在跑时依然压住');

  await endTurn(notifier, grandchild, 1);
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '父→子→孙整条链只在最后一条回合结束时发一条');
  assert.match(notices[0].text, /最终回复：两级父回复/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
});

test('a second parent turn overwrites the held notice and the family still sends one notice', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent, 1);
  await assistantSays(notifier, parent, '第一次回复', 1);
  await startTurn(notifier, child, 1);
  await endTurn(notifier, parent, 1);
  assert.equal(delivered.length, 0);

  // 父会话又跑一回合再结束，子代理仍未结束：用最新这次快照覆盖旧 pending。
  await startTurn(notifier, parent, 2);
  await assistantSays(notifier, parent, '第二次回复', 2);
  await endTurn(notifier, parent, 2);
  assert.equal(delivered.length, 0, '子代理仍在跑，第二条也压住，不堆积');

  await endTurn(notifier, child, 1);
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '整族一次连续活动窗口内只发一条');
  assert.match(notices[0].text, /最终回复：第二次回复/u);
  assert.doesNotMatch(notices[0].text, /第一次回复/u, '旧快照被最新一回合覆盖');
});

test('a parent failure with a running subagent is held and reported with its own severity', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  await endTurn(notifier, parent, 1, { kind: 'error', error: { message: 'boom' } });
  assert.equal(delivered.length, 0, '失败通知同样压住');

  await endTurn(notifier, child, 1);
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /^⚠️\[异常\] 任务异常结束\n/u);
  assert.match(notices[0].text, /原因：error/u);
  assert.match(notices[0].text, /boom/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  assert.equal(notices[0].options.notice.severity, 'warning', 'severity 与被压回合一致');
});

test('a subagent turn with no held family notice stays completely silent', async () => {
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, child);
  await assistantSays(notifier, child, '子代理独跑');
  await endTurn(notifier, child, 1);
  assert.equal(delivered.length, 0, '子代理会话自己永远不发完成/失败通知');
  assert.equal(debug.some((line) => line.includes('[族级压发]')), false,
    '没有 pending 时不走族级补发');
});

test('a user-cancelled parent turn leaves no held notice behind', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  await endTurn(notifier, parent, 1, { kind: 'aborted', reason: { kind: 'user' } });
  assert.equal(delivered.length, 0, '用户主动取消保持静默');

  // 子代理结束时族里没有 pending：不会凭空补出一条取消回合的通知。
  await endTurn(notifier, child, 1);
  assert.equal(delivered.length, 0, '取消的回合不产生 pending');
});

test('a parent turn that spawned a subagent defers the notice and waits for the child turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await promptTurn(notifier, parent, '父任务提示词', 'rpc-parent');
  // 本回合调用了派生工具（后台派发）：父回合结束时子会话的 turn/start 可能还没到。
  await toolCall(notifier, parent, 'subagent');
  await assistantSays(notifier, parent, '父会话的最终回复');

  await endTurn(notifier, parent, 1);
  assert.equal(turnEndNotices(delivered).length, 0, '调用过派生工具的回合先压住，不立刻发');
  assert.equal(notifier.stats().pendingFamilyNotices, 1);
  assert.equal(notifier.stats().deferTimers, 1, '短延时复查已安排');

  // 短延时内不投递。
  t.mock.timers.tick(SPAWNED_RECHECK_TICK - 1);
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 0);

  // 子会话 turn/start 在复查到点之前到达：族已活动，继续压着。
  await startTurn(notifier, child);
  await assistantSays(notifier, child, '子代理中间输出');
  t.mock.timers.tick(1);
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 0, '复查时族已活动 → 继续压住');
  assert.equal(notifier.stats().pendingFamilyNotices, 1);
  assert.equal(notifier.stats().deferTimers, 0, '一次性短延时复查不再重排');

  // 子会话结束：补发恰好一条，正文/头信息取父会话那一回合。
  await endTurn(notifier, child, 1);
  await flushAsync();
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '整族空闲时恰好一条');
  assert.match(notices[0].text, /最终回复：父会话的最终回复/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  assert.match(notices[0].text, /本条提示词：父任务提示词/u);
  assert.doesNotMatch(notices[0].text, /子代理中间输出/u);
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 0, deferTimers: 0, holdTimers: 0 });

  // 再走两小时也不会有第二条（补发后计时器全部清掉，不再空转）。
  t.mock.timers.tick(TIMEOUT_TICK(120));
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 1);
});

test('a parent turn that spawned nothing still notifies immediately', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  await startTurn(notifier, parent);
  // 普通工具（bash 等）不属于派生工具集合：不引入任何延迟。
  await toolCall(notifier, parent, 'bash');
  await toolCall(notifier, parent, 'read');
  await assistantSays(notifier, parent, '普通回合的最终回复');
  await endTurn(notifier, parent, 1);
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '没调用派生工具的回合照旧立刻投递');
  assert.match(notices[0].text, /最终回复：普通回合的最终回复/u);
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 0, deferTimers: 0, holdTimers: 0 },
    '立刻发的路径不留 pending 与计时器');
});

test('a spawned parent turn with no subagent starting still flushes after the short recheck', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const parent = parentSessionOf('session-parent');
  await startTurn(notifier, parent);
  await toolCall(notifier, parent, 'subagent_fork');
  await assistantSays(notifier, parent, '派发了但子代理没起来的回复');
  await endTurn(notifier, parent, 1);
  assert.equal(turnEndNotices(delivered).length, 0, '先压住');

  // 子代理根本没起来：族始终空闲，短延时到点补发一条。
  t.mock.timers.tick(SPAWNED_RECHECK_TICK - 1);
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 0, '短延时未到不投递');
  t.mock.timers.tick(1);
  await flushAsync();
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '短延时到点、族仍空闲 → 补发一条');
  assert.match(notices[0].text, /最终回复：派发了但子代理没起来的回复/u);
  assert.ok(debug.some((line) => line.includes('spawn-recheck idle')), '补发理由有 debug 可查');
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 0, deferTimers: 0, holdTimers: 0 });
});

test('a stale family turn no longer blocks the parent notice', async (t) => {
  // Date 一起 mock：靠推进时钟把子会话回合的 startedAt 变成 3 小时前（模拟丢了 turn/end）。
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  await assistantSays(notifier, parent, '陈旧族回合下的父回复');

  // 子会话回合 3 小时没有任何模型/工具事件：按不活动处理。
  t.mock.timers.tick(STALE_FAMILY_TURN_TICK + 60_000);
  await flushAsync();
  await endTurn(notifier, parent, 1);
  await flushAsync();

  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '陈旧族回合不再算活动，父会话回合立刻发（不会永久静默）');
  assert.match(notices[0].text, /最终回复：陈旧族回合下的父回复/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  const stale = debug.filter((line) => line.includes('stale-turn ignored'));
  assert.equal(stale.length, 1, '陈旧判定留一条 debug');
  assert.match(stale[0], /session=session-child/u);
  assert.match(stale[0], /silent=\d+min/u);
  assert.doesNotMatch(stale[0], /陈旧族回合下的父回复/u, 'debug 不带用户内容');
});

test('the periodic recheck flushes the held notice once the family goes stale', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delivered = [];
  const { debug, logger } = recordingLogger();
  const notifier = timeoutHarness({ delivered, logger });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  await assistantSays(notifier, parent, '周期复查补发的父回复');
  // 父会话先结束：子代理活动 → 压住。
  await endTurn(notifier, parent, 1);
  assert.equal(turnEndNotices(delivered).length, 0);
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 1, deferTimers: 0, holdTimers: 1 });

  // 第一次周期复查（30 分钟）：子会话回合仍新鲜 → 不补发，重新计时。
  t.mock.timers.tick(HOLD_RECHECK_TICK);
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 0, '族仍有新鲜活动，不补发');
  assert.ok(debug.some((line) => line.includes('hold-recheck still-active')));
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 1, deferTimers: 0, holdTimers: 1 },
    '重新计时，pending 继续压着');

  // 再走到陈旧时限之后（子会话静默 3.5 小时）：周期复查到点补发一条。
  t.mock.timers.tick(STALE_FAMILY_TURN_TICK);
  await flushAsync();
  const notices = turnEndNotices(delivered);
  assert.equal(notices.length, 1, '陈旧族回合在复查到点后补发（不会永久静默）');
  assert.match(notices[0].text, /最终回复：周期复查补发的父回复/u);
  assert.match(notices[0].text, /Session ID：session-parent/u);
  assert.ok(debug.some((line) => line.includes('hold-recheck idle')));
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 0, deferTimers: 0, holdTimers: 0 });
});

test('stats() exposes the held notice and its timers, and close() clears all of them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  const spawnParent = parentSessionOf('session-spawn-parent');
  // 族 A：父会话先结束、子代理仍在跑 → 压住（只有周期复查计时器）。
  await startTurn(notifier, parent);
  await startTurn(notifier, child);
  await endTurn(notifier, parent, 1);
  // 族 B：父回合调用了派生工具、族空闲 → 压住（周期复查 + 短延时复查）。
  await startTurn(notifier, spawnParent);
  await toolCall(notifier, spawnParent, 'subagent');
  await endTurn(notifier, spawnParent, 1);
  assert.equal(delivered.length, 0);
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 2, deferTimers: 1, holdTimers: 2 },
    'stats() 只读暴露 pending 与两侧计时器的数量');

  notifier.close();
  assert.deepEqual(notifier.stats(), { pendingFamilyNotices: 0, deferTimers: 0, holdTimers: 0 },
    'close() 清空 pending 与全部复查计时器');

  // close 之后再来的子代理 turn/end 一律不处理：压住的那条不会在关闭后补发；
  // 定时器也已清掉，走到复查点也不会补发。
  await endTurn(notifier, child, 1);
  t.mock.timers.tick(STALE_FAMILY_TURN_TICK);
  await flushAsync();
  assert.equal(delivered.length, 0, 'close() 后不补发任何完成通知');
});

test('a turn without a workspace drops the family pending instead of flushing an older turn', async () => {
  const delivered = [];
  const notifier = timeoutHarness({ delivered });
  const parent = parentSessionOf('session-parent');
  const child = childSessionOf('session-child', 'session-parent');
  await startTurn(notifier, parent);
  await assistantSays(notifier, parent, '第一回合的回复');
  await startTurn(notifier, child);
  // 子代理活动 → 第一回合的完成通知被压住。
  await endTurn(notifier, parent, 1);
  assert.equal(notifier.stats().pendingFamilyNotices, 1);

  // 父会话第二回合没有工作区（header.cwd 缺失）：这一回合不产通知，但必须把旧
  // 回合的快照丢掉——否则子代理结束时会补发那条本该被取代的通知。
  const workspaceLessParent = { id: 'session-parent', title: '父会话', header: {} };
  await startTurn(notifier, workspaceLessParent, 2);
  await endTurn(notifier, workspaceLessParent, 2);
  assert.equal(notifier.stats().pendingFamilyNotices, 0, '无工作区早退时清掉该族残留 pending');

  await endTurn(notifier, child, 1);
  await flushAsync();
  assert.equal(turnEndNotices(delivered).length, 0, '旧回合的通知不会被子代理结束补发出去');
});

// ── 提问通知补字段（questionNotice）────────────────────────────────────────
// presentQuestion() 向工作区通知目标呈现提问前，给 interaction 挂只读展示上
// 下文 questionNotice { workspaceLabel, firstPrompt }；mock 服务从 delivered
// 里以 { question: true, args } 记录投递参数，args[2] 即 enrichment 后的
// interaction。

function lastPresentedQuestion(delivered) {
  return delivered.filter((entry) => entry.question).at(-1);
}

test('question notice derives its workspace label through the same call as completed', async () => {
  const delivered = [];
  const { notifier } = harness({
    workspace: '/code/www/demo',
    delivered,
    workspaceEntries: () => [{ path: '/code/www/demo', title: '演示工作区' }],
  });
  // 完成通知的字段行是同一 workspaceLabel(workspace, entries) 的输出基准。
  await runTurn(notifier, SESSION);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /工作区：演示工作区（\/code\/www\/demo）/u);

  const interaction = { id: 'question-1', questions: [{ id: 'q1', question: '继续吗？', options: [] }] };
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', interaction, {});
  const presented = lastPresentedQuestion(delivered);
  assert.equal(presented.args[0], SESSION.id);
  assert.equal(presented.args[1], '/code/www/demo');
  assert.equal(presented.args[2].questionNotice.workspaceLabel, '演示工作区（/code/www/demo）');
  // 只读投影：原 interaction 不被就地修改。
  assert.equal(Object.hasOwn(interaction, 'questionNotice'), false);
});

test('a fresh session question carries the current prompt as its first prompt', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '部署前先跑一遍全量测试吗？' }] },
  }, 'im');
  await notifier.whenIdle();
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', {
    id: 'question-1', questions: [{ id: 'q1', question: '选个部署目录', options: [] }],
  }, {});
  const presented = lastPresentedQuestion(delivered);
  assert.equal(presented.args[2].questionNotice.firstPrompt, '部署前先跑一遍全量测试吗？');
});

test('a multi-turn session question still shows the opening prompt, not the latest one', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '开场先看下构建状态' }] },
  }, 'im');
  await notifier.whenIdle();
  // 同会话第二轮：提问被回答后的新输入不得覆盖首条提示词。
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二步：继续部署' }] },
  }, 'im');
  await notifier.whenIdle();
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', {
    id: 'question-2', questions: [{ id: 'q2', question: '回滚还是继续？', options: [] }],
  }, {});
  const presented = lastPresentedQuestion(delivered);
  assert.equal(presented.args[2].questionNotice.firstPrompt, '开场先看下构建状态');
});

test('the first prompt rides the existing 120-character notifier clip', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  await notifier.enqueue(SESSION.id, SESSION, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(SESSION.id, SESSION, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '详'.repeat(130) }] },
  }, 'im');
  await notifier.whenIdle();
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', {
    id: 'question-1', questions: [{ id: 'q1', question: '继续吗？', options: [] }],
  }, {});
  const presented = lastPresentedQuestion(delivered);
  assert.equal(presented.args[2].questionNotice.firstPrompt, `${'详'.repeat(120)}…`);
});

test('an empty in-memory prompt table (host restart) never throws and falls back', async () => {
  const delivered = [];
  const { notifier } = harness({ workspace: '/code/www/demo', delivered });
  // 不灌任何事件：模拟宿主重启后的空内存表，提问呈现照常完成。
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', {
    id: 'question-1', questions: [{ id: 'q1', question: '继续吗？', options: [] }],
  }, {});
  const presented = lastPresentedQuestion(delivered);
  // firstPrompt 为 null 走展示层兜底（「—」）；工作区标签回落 basename。
  assert.deepEqual(presented.args[2].questionNotice, {
    workspaceLabel: 'demo（/code/www/demo）',
    firstPrompt: null,
  });
  // interaction 为非对象时原样透传，不挂 questionNotice。
  await notifier.presentQuestion(SESSION.id, '/code/www/demo', null, {});
  assert.equal(lastPresentedQuestion(delivered).args[2], null);
});

// ── IM 创建的会话：事件通知回投来源聊天/话题 ─────────────────────────────

const ORIGIN_TOPIC = Object.freeze({
  conversationKey: 'group:oc_x:managed:om_root',
  rootMessageId: 'om_root',
});

function originNoticeTarget({ chatId = 'oc_x', topic = ORIGIN_TOPIC } = {}) {
  return {
    channel: 'feishu',
    botId: 'bot-a',
    targetId: '__origin_notice__',
    target: { targetId: '__origin_notice__', kind: 'group', route: { chatId } },
    route: { chatId },
    originTopic: topic,
  };
}

test('IM-created session notices go to the origin topic instead of the same-chat workspace target', async () => {
  const delivered = [];
  const { notifier } = harness({
    workspace: '/code/www/demo', delivered,
    targets: [{
      channel: 'feishu', botId: 'bot-a', targetId: 'tgt_main',
      target: { targetId: 'tgt_main', kind: 'group', route: { chatId: 'oc_x' } },
    }],
    originTarget: originNoticeTarget(),
  });
  await runTurn(notifier, SESSION);
  // 同一聊天的工作区目标让位：通知只回投到 /new 创建的话题，不在主 feed 重复。
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetId, '__origin_notice__');
  assert.match(delivered[0].text, /任务完成/);
  assert.deepEqual(delivered[0].options.originTopic, ORIGIN_TOPIC);
});

test('an IM origin in another chat is added on top of the workspace notification targets', async () => {
  const delivered = [];
  const { notifier } = harness({
    workspace: '/code/www/demo', delivered,
    targets: [{
      channel: 'feishu', botId: 'bot-a', targetId: 'tgt_monitor',
      target: { targetId: 'tgt_monitor', kind: 'group', route: { chatId: 'oc_monitor' } },
    }],
    originTarget: originNoticeTarget({ chatId: 'oc_topic' }),
  });
  await runTurn(notifier, SESSION);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered.map((entry) => entry.targetId).sort(),
    ['__origin_notice__', 'tgt_monitor']);
  assert.equal(delivered.find((entry) => entry.targetId === '__origin_notice__')
    .options.originTopic.rootMessageId, 'om_root');
  assert.equal(delivered.find((entry) => entry.targetId === 'tgt_monitor')
    .options.originTopic, undefined);
});

test('origin lookup failure keeps the historical workspace fan-out', async () => {
  const delivered = [];
  const { notifier } = harness({
    workspace: '/code/www/demo', delivered,
    originTarget: () => { throw new Error('origin lookup failed'); },
  });
  await runTurn(notifier, SESSION);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetId, 'tgt_one');
});

// ── 未配置接收目标时的「机器人本体」兜底 ────────────────────────────────────
//
// 现场：events.completed=true、工作区选了「全部工作区」，但 targets/workspaces/
// directories 全为空，且该机器人从未在「投递设置」里新建过投递目标。旧口径下
// 「targets 为空 = 全部投递目标」，全部投递目标又是空集，于是每次完成通知都在
// 解析阶段静默丢弃——用户在自己的私聊里什么也收不到。

/** 一个只实现了通知路径所需方法的投递服务适配器。 */
function notificationAdapter({
  channel = 'feishu', botId = 'bot-a', targets = [], fallbackTargets = [], notification = null,
  sends = [],
} = {}) {
  return {
    channel,
    ownsBot: (id) => id === botId,
    listBots: () => [botId],
    listNotificationBots: () => [botId],
    notificationConfig: () => notification ?? {
      events: { completed: true, failed: true, startup: true },
      workspaces: [], directories: [], targets: [], all: true,
    },
    listTargets: () => targets,
    listSuggestions: () => [],
    listSessionSyncTargets: () => [],
    listDeliveryTargets: () => targets,
    createTarget: async () => null,
    updateTarget: async () => null,
    deleteTarget: async () => null,
    ...(fallbackTargets.length > 0 || fallbackTargets === null
      ? { notificationFallbackTargets: async () => fallbackTargets ?? [] }
      : {}),
    async sendText(...args) { sends.push(args); return { sent: true }; },
    async sendProactiveCard() { return null; },
  };
}

test('a bot with no explicit delivery target falls back to 机器人本体', async () => {
  const service = createDeliveryService();
  service.registerAdapter(notificationAdapter({
    fallbackTargets: [{
      targetId: BOT_SELF_NOTIFICATION_TARGET_ID,
      kind: 'user',
      route: { openId: 'ou_first' },
    }],
  }));

  // 私聊里没有投递目标、只勾了「全部工作区」+ completed：
  // 接收者必须落到该机器人第一个私聊（机器人本体），并标记 implicit。
  const matches = await service.listWorkspaceNotificationTargets('/code/www/demo', 'completed');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].targetId, BOT_SELF_NOTIFICATION_TARGET_ID);
  assert.equal(matches[0].implicit, true);
  assert.deepEqual(matches[0].target.route, { openId: 'ou_first' });

  // 宿主生命周期事件（startup/shutdown/crash）同一兜底。
  const startup = await service.listStartupNotificationTargets('startup');
  assert.deepEqual(startup.map((match) => match.targetId), [BOT_SELF_NOTIFICATION_TARGET_ID]);
});

test('explicit targets win over the bot-self fallback, and a stale selection still falls back', async () => {
  const explicit = notificationAdapter({
    targets: [{ targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } }],
    fallbackTargets: [{
      targetId: BOT_SELF_NOTIFICATION_TARGET_ID, kind: 'user', route: { openId: 'ou_first' },
    }],
  });
  const service = createDeliveryService();
  service.registerAdapter(explicit);
  assert.deepEqual(
    (await service.listWorkspaceNotificationTargets('/code/www/demo', 'completed')).map((m) => m.targetId),
    ['tgt_one'],
  );

  // 勾了接收目标但那个目标已被删除：不静默丢通知，仍回落到机器人本体。
  const stale = createDeliveryService();
  stale.registerAdapter(notificationAdapter({
    notification: {
      events: { completed: true }, workspaces: [], directories: [], targets: ['tgt_gone'], all: true,
    },
    fallbackTargets: [{
      targetId: BOT_SELF_NOTIFICATION_TARGET_ID, kind: 'user', route: { openId: 'ou_first' },
    }],
  }));
  const staleMatches = await stale.listWorkspaceNotificationTargets('/code/www/demo', 'completed');
  assert.deepEqual(staleMatches.map((match) => match.targetId), [BOT_SELF_NOTIFICATION_TARGET_ID]);
  assert.equal(staleMatches[0].implicit, true);
});

test('a bot without any private chat still delivers nowhere instead of inventing a recipient', async () => {
  const service = createDeliveryService();
  // 适配器能回答兜底，但没有私聊会话 → 空数组。
  service.registerAdapter(notificationAdapter({ fallbackTargets: [] }));
  assert.deepEqual(await service.listWorkspaceNotificationTargets('/code/www/demo', 'completed'), []);

  // 适配器根本不支持兜底（例如邮箱）→ 维持历史口径：空。
  const legacy = createDeliveryService();
  legacy.registerAdapter(notificationAdapter());
  assert.deepEqual(await legacy.listWorkspaceNotificationTargets('/code/www/demo', 'completed'), []);
  assert.deepEqual(await legacy.listStartupNotificationTargets('startup'), []);
});

test('机器人本体 derives from the first bound private chat of the channel state', async () => {
  const calls = [];
  const adapter = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: {
      has: (botId) => botId === 'bot-self',
      listDeliveryTargets: () => [],
    },
    coreController: { async sendProactiveText(...args) { calls.push(args); } },
    stateFor: async () => ({
      // 群键在前也不影响：机器人本体只认第一条已绑定的私聊会话。
      snapshot: () => ({
        sessions: {
          'group:oc_group': 'session-group',
          'p2p:ou_first': 'session-first',
          'p2p:ou_second': 'session-second',
        },
      }),
    }),
  });
  assert.deepEqual(await adapter.notificationFallbackTargets('bot-self'), [{
    targetId: BOT_SELF_NOTIFICATION_TARGET_ID,
    kind: 'user',
    route: { openId: 'ou_first' },
  }]);

  // 只有群会话 / 未绑定（sessionId 为空）的私聊键 → 不伪造收件人。
  const noPrivate = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: { has: () => true, listDeliveryTargets: () => [] },
    coreController: {},
    stateFor: async () => ({
      snapshot: () => ({ sessions: { 'group:oc_group': 'session-group', 'p2p:ou_first': '' } }),
    }),
  });
  assert.deepEqual(await noPrivate.notificationFallbackTargets('bot-self'), []);

  // 状态不可读时不抛出：只回落成「没有兜底收件人」。
  const unreadable = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: { has: () => true, listDeliveryTargets: () => [] },
    coreController: {},
    stateFor: async () => { throw Object.assign(new Error('state unreadable'), { code: 'state-unreadable' }); },
  });
  assert.deepEqual(await unreadable.notificationFallbackTargets('bot-self'), []);
});

test('完成通知实际投递到机器人本体，且无兜底时留下可诊断的 warn 日志', async () => {
  const sends = [];
  const service = createDeliveryService();
  service.registerAdapter(notificationAdapter({
    targets: [],
    sends,
    fallbackTargets: [{
      targetId: BOT_SELF_NOTIFICATION_TARGET_ID,
      kind: 'user',
      route: { openId: 'ou_first' },
    }],
  }));
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: { debug() {}, warn() {} },
  });
  await runTurn(notifier, SESSION);
  assert.equal(sends.length, 1, 'completed 通知必须发到机器人本体而不是被丢弃');
  assert.equal(sends[0][0], 'bot-a');
  assert.deepEqual(sends[0][1].route, { openId: 'ou_first' });
  assert.match(sends[0][2], /任务完成/);
  notifier.close?.();

  // 连机器人本体都解析不出来：不再静默，warn 里带事件/工作区/会话字段。
  const warnings = [];
  const deadService = createDeliveryService();
  deadService.registerAdapter(notificationAdapter({ targets: [], fallbackTargets: [] }));
  const deadNotifier = createWorkspaceNotifier({
    deliveryService: deadService,
    logger: { debug() {}, warn: (...args) => warnings.push(args.join(' ')) },
  });
  await runTurn(deadNotifier, SESSION);
  assert.equal(warnings.some((line) => line.includes('[事件通知][无接收者]')
    && line.includes('event=completed') && line.includes('session=session-1')), true);
  deadNotifier.close?.();
});

// ── 事件通知「无接收者」的多级兜底（state → 会话来源档案 → 创建人） ───────────
//
// 现场：飞书机器人在事件通知里勾了 startup、没有显式接收目标，兜底只看渠道
// state.json 的 sessions（活绑定）里第一条私聊。该机器人的 sessions 恰好是空的
// （`"sessions": {}`），于是 🚀 启动通知在解析阶段被静默丢弃，日志里一个字都没
// 留下。现在按三级回落：state.sessions → 会话来源档案（dsh-im/bot-sessions.json
// 里这台机器人的 origin）→ bot 配置里的创建人标识，前一级有结果就不看下一级。

/** 一个能让「机器人本体」三级兜底整条链路跑起来的真实适配器（默认飞书）。 */
function botSelfHarness({
  channel = 'feishu', botId = 'bot-self', sessions = null, targets = [],
  notification = null, botConfigFor,
  coreController = { async sendProactiveText() {} },
} = {}) {
  const workspaces = {
    has: (id) => id === botId,
    listBotIds: () => [botId],
    listNotificationBots: () => [botId],
    notificationFor: () => notification ?? {
      // startup/shutdown/crash 都是宿主级事件，默认全勾上（与默认配置一致）。
      events: {
        completed: true, failed: true, question: true, startup: true, shutdown: true, crash: true,
      },
      workspaces: [], directories: [], targets: [], all: true,
    },
    listDeliveryTargets: () => targets,
    listSuggestions: () => targets,
    listSessionSyncTargets: () => [],
  };
  const adapter = createDeliveryAdapter({
    channel,
    workspaces,
    coreController,
    stateFor: async () => ({ snapshot: () => ({ sessions: sessions ?? {} }) }),
    ...(botConfigFor === undefined ? {} : { botConfigFor }),
  });
  return { adapter, workspaces };
}

test('机器人本体 二级兜底：state 私聊为空时回落到会话来源档案', async () => {
  // 真实数据形状：state.sessions 是空的，但 bot-sessions.json 里留着这台飞书
  // 机器人的 p2p 会话键（含带话题维度的 managed 键，那种不能当私聊收件人）。
  const archive = {
    originsForBot: (botId) => (botId === 'bot-self'
      ? [
        { channel: 'feishu', conversationKey: 'p2p:ou_archive:managed:om_thread' },
        { channel: 'wechat', conversationKey: 'p2p:ou_other_channel' },
        { channel: 'feishu', conversationKey: 'p2p:ou_archive' },
        { channel: 'feishu', conversationKey: 'p2p:ou_archive' },
      ]
      : []),
  };
  const { adapter } = botSelfHarness({ botConfigFor: async () => null });
  const service = createDeliveryService({ sessionOriginArchive: archive });
  service.registerAdapter(adapter);

  const matches = await service.listStartupNotificationTargets('startup');
  assert.equal(matches.length, 1, '二级兜底必须补出一个真实收件人');
  assert.equal(matches[0].channel, 'feishu');
  assert.equal(matches[0].targetId, BOT_SELF_NOTIFICATION_TARGET_ID);
  assert.equal(matches[0].implicit, true);
  // 话题键/别渠道的键被跳过，同一路由去重后只留第一条。
  assert.deepEqual(matches[0].target.route, { openId: 'ou_archive' });
});

test('机器人本体 一级优先：state 里有私聊时不看档案和创建人', async () => {
  const archive = {
    originsForBot: () => [{ channel: 'feishu', conversationKey: 'p2p:ou_archive' }],
  };
  const { adapter } = botSelfHarness({
    sessions: { 'p2p:ou_state': 'session-state' },
    botConfigFor: async () => ({ ownerOpenIds: ['ou_owner'] }),
  });
  const service = createDeliveryService({ sessionOriginArchive: archive });
  service.registerAdapter(adapter);
  const matches = await service.listStartupNotificationTargets('startup');
  assert.deepEqual(matches.map((match) => match.target.route), [{ openId: 'ou_state' }]);
});

test('机器人本体 三级兜底：state 与档案都空时用 bot 配置里的创建人标识', async () => {
  const { adapter } = botSelfHarness({
    botConfigFor: async (botId) => (botId === 'bot-self'
      ? { ownerOpenIds: ['ou_9b1ba5a8908738582971d73b9c80fd68'] }
      : null),
  });
  const service = createDeliveryService({
    sessionOriginArchive: { originsForBot: () => [] },
  });
  service.registerAdapter(adapter);
  const matches = await service.listStartupNotificationTargets('startup');
  assert.equal(matches.length, 1, '有创建人标识就必须有一个真实收件人');
  assert.equal(matches[0].targetId, BOT_SELF_NOTIFICATION_TARGET_ID);
  assert.equal(matches[0].implicit, true);
  assert.deepEqual(matches[0].target.route, { openId: 'ou_9b1ba5a8908738582971d73b9c80fd68' });

  // shutdown/crash 共用同一份兜底。
  const crash = await service.listStartupNotificationTargets('crash');
  assert.deepEqual(crash.map((match) => match.target.route), [{ openId: 'ou_9b1ba5a8908738582971d73b9c80fd68' }]);
});

test('创建人三级兜底按渠道自己的 user 字段拼路由，拿不到标识的渠道静默跳过', () => {
  // 各渠道 bot 配置里的创建人/授权用户字段 → 该渠道 user 类目标的 route 字段。
  assert.deepEqual(ownerDeliverySuggestion('feishu', { ownerOpenIds: ['ou_owner'] }),
    { kind: 'user', route: { openId: 'ou_owner' } });
  assert.deepEqual(ownerDeliverySuggestion('feishu', { ownerOpenId: 'ou_single' }),
    { kind: 'user', route: { openId: 'ou_single' } });
  assert.deepEqual(ownerDeliverySuggestion('weixin', { ownerUserId: 'wxid_owner' }),
    { kind: 'user', route: { toUserId: 'wxid_owner' } });
  assert.deepEqual(ownerDeliverySuggestion('qq', { ownerUserOpenid: 'USER_OPENID' }),
    { kind: 'user', route: { userOpenId: 'USER_OPENID' } });
  assert.deepEqual(ownerDeliverySuggestion('dingtalk', {
    approvedSenders: [{ staffId: 'staff_one' }, { staffId: 'staff_two' }],
  }), { kind: 'user', route: { userId: 'staff_one' } });
  assert.deepEqual(ownerDeliverySuggestion('telegram', { allowedUsers: ['123456789'] }),
    { kind: 'chat', route: { chatId: '123456789' } });

  // 通配符不是收件人；没有创建人标识 / 标识本身不是投递路由的渠道一律 null。
  assert.equal(ownerDeliverySuggestion('feishu', { ownerOpenIds: ['*'] }), null);
  assert.equal(ownerDeliverySuggestion('feishu', { ownerOpenIds: [] }), null);
  assert.equal(ownerDeliverySuggestion('feishu', {}), null);
  assert.equal(ownerDeliverySuggestion('telegram', { allowedUsers: ['@someone'] }), null);
  assert.equal(ownerDeliverySuggestion('wecom', { remoteBotId: 'wecom_bot' }), null);
  assert.equal(ownerDeliverySuggestion('slack', { username: 'dsh' }), null);
  assert.equal(ownerDeliverySuggestion('matrix', { userId: '@bot:example.org' }), null);
  assert.equal(ownerDeliverySuggestion('not-a-channel', { ownerOpenIds: ['ou_owner'] }), null);
});

test('三级兜底全空返回空数组且不抛，任一级异常只 warn 后继续下一级', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    // 三级全空：state 空、档案空、配置读不到 → []，一个收件人都不伪造。
    const empty = botSelfHarness({ botConfigFor: async () => null });
    assert.deepEqual(
      await empty.adapter.notificationFallbackTargets('bot-self', {
        sessionOriginArchive: { originsForBot: () => [] },
      }),
      [],
    );

    // 每一级都炸：只 warn，不抛，最后仍是 []。
    const broken = createDeliveryAdapter({
      channel: 'feishu',
      workspaces: { has: () => true, listDeliveryTargets: () => [] },
      coreController: {},
      stateFor: async () => { throw Object.assign(new Error('state unreadable'), { code: 'state-unreadable' }); },
      botConfigFor: async () => { throw Object.assign(new Error('config unreadable'), { code: 'config-unreadable' }); },
    });
    assert.deepEqual(
      await broken.notificationFallbackTargets('bot-self', {
        sessionOriginArchive: {
          originsForBot: () => { throw Object.assign(new Error('archive unreadable'), { code: 'archive-unreadable' }); },
        },
      }),
      [],
    );
    const text = warnings.join('\n');
    assert.match(text, /\[事件通知\] \[机器人本体兜底\] level=conversation-state/u);
    assert.match(text, /error=state-unreadable/u);
    assert.match(text, /\[事件通知\] \[机器人本体兜底\] level=session-origin-archive/u);
    assert.match(text, /error=archive-unreadable/u);
    assert.match(text, /\[事件通知\] \[机器人本体兜底\] level=bot-owner/u);
    assert.match(text, /error=config-unreadable/u);

    // 一级炸了，二级照样接上（异常不能变成「没有收件人」）。
    const rescued = createDeliveryAdapter({
      channel: 'feishu',
      workspaces: { has: () => true, listDeliveryTargets: () => [] },
      coreController: {},
      stateFor: async () => { throw Object.assign(new Error('state unreadable'), { code: 'state-unreadable' }); },
    });
    assert.deepEqual(
      await rescued.notificationFallbackTargets('bot-self', {
        sessionOriginArchive: {
          originsForBot: () => [{ channel: 'feishu', conversationKey: 'p2p:ou_archive' }],
        },
      }),
      [{ targetId: BOT_SELF_NOTIFICATION_TARGET_ID, kind: 'user', route: { openId: 'ou_archive' } }],
    );

    // 创建人拼出来的路由还要过渠道校验：不合法的形状不当作收件人。
    const invalidOwner = botSelfHarness({
      botConfigFor: async () => ({ ownerOpenIds: ['not an open id'] }),
    });
    assert.deepEqual(await invalidOwner.adapter.notificationFallbackTargets('bot-self'), []);
    assert.match(warnings.join('\n'), /\[事件通知\] \[机器人本体兜底\] level=bot-owner/u);
  } finally {
    console.warn = originalWarn;
  }
});

test('显式接收目标优先于创建人兜底', async () => {
  const explicit = { targetId: 'tgt_one', kind: 'group', route: { chatId: 'oc_group' } };
  const { adapter } = botSelfHarness({
    targets: [explicit],
    notification: {
      events: { completed: true, failed: true, question: true, startup: true },
      workspaces: [], directories: [], targets: ['tgt_one'], all: true,
    },
    botConfigFor: async () => ({ ownerOpenIds: ['ou_owner'] }),
  });
  const service = createDeliveryService();
  service.registerAdapter(adapter);
  const startup = await service.listStartupNotificationTargets('startup');
  assert.deepEqual(startup.map((match) => match.targetId), ['tgt_one']);
  assert.equal(startup[0].implicit, undefined, '显式目标不带 implicit 标记');
  const completed = await service.listWorkspaceNotificationTargets('/code/www/demo', 'completed');
  assert.deepEqual(completed.map((match) => match.targetId), ['tgt_one']);
});

test('listNotificationSubscribers 只报「勾选了事件却解析不到目标」的机器人', async () => {
  const service = createDeliveryService();
  // bot-a：勾了 startup、没有显式目标、兜底也空 → 必须报出来。
  service.registerAdapter(notificationAdapter({
    channel: 'feishu', botId: 'bot-a', targets: [], fallbackTargets: [],
  }));
  // bot-b：根本没勾 startup → 不是「勾了发不出去」。
  service.registerAdapter(notificationAdapter({
    channel: 'telegram', botId: 'bot-b', targets: [],
    notification: { events: { completed: true }, workspaces: [], directories: [], targets: [], all: true },
    fallbackTargets: [],
  }));
  // bot-c：勾了 startup 且有显式目标 → 发得出去，不报。
  service.registerAdapter(notificationAdapter({
    channel: 'slack', botId: 'bot-c',
    targets: [{ targetId: 'tgt_c', kind: 'conversation', route: { channelId: 'C0123456789' } }],
    notification: {
      events: { startup: true }, workspaces: [], directories: [], targets: [], all: true,
    },
    fallbackTargets: [],
  }));
  // bot-d：勾的目标 id 已经不存在、兜底也空 → 报 targets-unresolved。
  service.registerAdapter(notificationAdapter({
    channel: 'qq', botId: 'bot-d', targets: [],
    notification: {
      events: { startup: true }, workspaces: [], directories: [], targets: ['tgt_gone'], all: true,
    },
    fallbackTargets: [],
  }));

  const unresolved = await service.listNotificationSubscribers('startup');
  assert.deepEqual(unresolved.map((entry) => [entry.channel, entry.botId, entry.reason]), [
    ['feishu', 'bot-a', 'no-delivery-target'],
    ['qq', 'bot-d', 'targets-unresolved'],
  ]);
  // 只读诊断：重复查询结果一致，且不会把能发出去的机器人算进来。
  assert.deepEqual((await service.listNotificationSubscribers('startup')).map((entry) => entry.botId),
    ['bot-a', 'bot-d']);
});

test('启动通知没有接收者时区分两种日志：无订阅者 debug / 有订阅者 warn', async () => {
  // (a) 没有任何机器人勾选 startup：正常的「没人订阅」，只留一行 debug。
  const quietWarnings = [];
  const quietDebug = [];
  const quiet = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
  };
  assert.equal(await scheduleStartupNotice(quiet, {
    logger: { warn: (...args) => quietWarnings.push(args.join(' ')), debug: (...args) => quietDebug.push(args.join(' ')) },
    uptime: () => 3, delayMs: 1, unrefTimer: false,
  }), null);
  assert.deepEqual(quietWarnings, [], '没人订阅是正常配置，不刷 warn');
  assert.match(quietDebug.join('\n'), /\[dsh-im\]\[事件通知\] event=startup .*subscribed=0 reason=no-subscriber/u);

  // (b) 有机器人勾选却解析不到接收目标：异常，必须 warn 出 bot/channel/原因。
  const warnings = [];
  const subscribed = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [
      { channel: 'feishu', botId: 'bot-self', reason: 'no-delivery-target', targetCount: 0, selectedCount: 0 },
    ],
  };
  assert.equal(await scheduleStartupNotice(subscribed, {
    logger: { warn: (...args) => warnings.push(args.join(' ')), debug() {} },
    uptime: () => 3, delayMs: 1, unrefTimer: false,
  }), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[dsh-im\]\[事件通知\]\[无接收者\] host event dropped/u);
  assert.match(warnings[0], /event=startup/u);
  assert.match(warnings[0], /subscribed=1/u);
  assert.match(warnings[0], /bots=feishu:bot-self/u);
  assert.match(warnings[0], /reasons=no-delivery-target/u);
  assert.match(warnings[0], /fallback=bot-self-unavailable/u);
});

test('shutdown/crash 通知没有接收者时同样是「无订阅者 debug / 有订阅者 warn」', async () => {
  const quietDebug = [];
  const quietWarnings = [];
  const quiet = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  assert.equal(await sendHostEventNotice(quiet, 'shutdown', 'bye', {
    logger: { debug: (...args) => quietDebug.push(args.join(' ')), warn: (...args) => quietWarnings.push(args.join(' ')) },
  }), 0);
  assert.deepEqual(quietWarnings, []);
  assert.match(quietDebug.join('\n'), /event=shutdown .*no-subscriber/u);

  const warnings = [];
  const dead = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [
      { channel: 'telegram', botId: 'bot-one', reason: 'no-bot-self-target' },
      { channel: 'qq', botId: 'bot-two', reason: 'targets-unresolved' },
    ],
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  assert.equal(await sendHostEventNotice(dead, 'crash', 'boom', {
    logger: { debug() {}, warn: (...args) => warnings.push(args.join(' ')) },
  }), 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /event=crash/u);
  assert.match(warnings[0], /bots=telegram:bot-one,qq:bot-two/u);
  assert.match(warnings[0], /reasons=no-bot-self-target,targets-unresolved/u);
});

test('订阅诊断自己失败时只降级成一条 warn，通知流程照旧 fail-open', async () => {
  const warnings = [];
  const brokenDiagnosis = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => {
      throw Object.assign(new Error('diagnosis down'), { code: 'diagnosis-unreadable' });
    },
  };
  assert.equal(await scheduleStartupNotice(brokenDiagnosis, {
    logger: { warn: (...args) => warnings.push(args.join(' ')), debug() {} },
    uptime: () => 3, delayMs: 1, unrefTimer: false,
  }), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /event=startup/u);
  assert.match(warnings[0], /reason=diagnostic-failed/u);
  assert.match(warnings[0], /error=diagnosis-unreadable/u);

  // 老服务没有诊断方法：连 warn 都不该有，只留 debug。
  const debugLines = [];
  const legacy = { listStartupNotificationTargets: async () => [] };
  assert.equal(await scheduleStartupNotice(legacy, {
    logger: { warn: () => assert.fail('诊断缺失不该 warn'), debug: (...args) => debugLines.push(args.join(' ')) },
    uptime: () => 3, delayMs: 1, unrefTimer: false,
  }), null);
  assert.match(debugLines.join('\n'), /reason=diagnostic-unavailable/u);
});

// ── 宿主事件「等渠道挂载」的有界轮询（启动查表竞态回归，见 6b2b2014） ─────────
//
// workspace-notifier.mjs 的 HOST_EVENT_CHANNEL_POLL_MS=5_000 与
// HOST_EVENT_CHANNEL_WAIT_BUDGET_MS=90_000 是模块私有常量，用例按字面值钉住契约。

/** 手动驱动的假 timer：注册只记录不自行触发，由 nextTimer/drain 显式推进。 */
function manualTimers() {
  const pending = [];
  const delays = [];
  let unrefCount = 0;
  const setTimer = (fn, ms) => {
    delays.push(ms);
    pending.push(fn);
    return { unref() { unrefCount += 1; } };
  };
  const spin = () => new Promise((resolveSpin) => setImmediate(resolveSpin));
  // 触发下一个已注册计时器，并让被唤醒的 await 链跑到下一次注册（或整条链结束）。
  const nextTimer = async () => {
    for (let spins = 0; spins < 100 && pending.length === 0; spins += 1) await spin();
    const fire = pending.shift();
    if (fire === undefined) return false;
    fire();
    await spin();
    return true;
  };
  // 发送链收尾后不应再注册任何计时器：把残余异步链跑到静止状态。
  const drain = async () => {
    for (let spins = 0; spins < 100 && pending.length > 0; spins += 1) await nextTimer();
  };
  // 等到第一个计时器出现但不触发它：让被测代码先把 deadline 等按当前时钟落定。
  const settle = async () => {
    for (let spins = 0; spins < 100 && pending.length === 0; spins += 1) await spin();
  };
  return {
    setTimer, delays, nextTimer, drain, settle,
    unrefCount: () => unrefCount,
    pendingCount: () => pending.length,
  };
}

function pollingTarget() {
  return {
    channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one',
    target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
  };
}

test('启动通知在渠道未挂载时有界轮询，渠道挂载并解析出目标后恰好发送一次', async () => {
  let channelCount = 0;
  let table = [];
  const sends = [];
  const infos = [];
  const lookupCounts = [];
  const service = {
    registeredChannelCount: () => channelCount,
    listStartupNotificationTargets: async () => {
      lookupCounts.push(channelCount);
      return table;
    },
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const timers = manualTimers();
  const pending = scheduleStartupNotice(service, {
    logger: { warn() {}, debug() {}, info: (line) => infos.push(line) },
    uptime: () => 3,
    setTimer: timers.setTimer,
  });
  // 渠道数为 0：查表必空只说明「渠道还没挂载」，轮询等待而不是下结论。
  assert.equal(await timers.nextTimer(), true, '首查为空且 0 渠道时应注册轮询计时器');
  assert.equal(sends.length, 0,
    `渠道未挂载（registeredChannelCount=${channelCount}）时不应发送，sends.length=${sends.length}`);
  assert.equal(timers.delays.at(-1), 5_000,
    `轮询间隔应为 5s，delays=${JSON.stringify(timers.delays)}`);
  // 渠道挂载、订阅表解析出目标：下一次轮询拿到目标并进入发送路径。
  channelCount = 1;
  table = [pollingTarget()];
  assert.equal(await timers.nextTimer(), true, '目标出现前应继续注册下一轮轮询计时器');
  const delivered = await pending;
  assert.equal(delivered, 1, `渠道挂载后应发送 1 个目标，delivered=${delivered}`);
  assert.equal(sends.length, 1, `只发送一次，sends.length=${sends.length}`);
  assert.equal(sends[0].targetId, 'tgt_one', `应发给解析出的目标，targetId=${sends[0]?.targetId}`);
  assert.match(sends[0].text, /^🚀 DSH 已启动\n时间：/u);
  assert.deepEqual(timers.delays, [5_000, 5_000],
    `waited 语义下不应再叠 20s 稳定窗，只有两次 5s 轮询，delays=${JSON.stringify(timers.delays)}`);
  assert.deepEqual(lookupCounts, [0, 0, 1], `逐轮查表轨迹应为 [0,0,1]，实际 ${JSON.stringify(lookupCounts)}`);
  await timers.drain();
  assert.equal(timers.pendingCount(), 0, `发送后不应再轮询，残余计时器 ${timers.pendingCount()} 个`);
  assert.equal(timers.unrefCount(), timers.delays.length,
    `每个等待计时器都应 unref（${timers.unrefCount()}/${timers.delays.length}）`);
  assert.match(infos.join('\n'), /\[dsh-im\]\[事件通知\] host event notice sent event=startup targets=1/u,
    `成功路径应有 info 日志，infos=${JSON.stringify(infos)}`);
});

test('首查即有目标时仍保留 20s 稳定窗且只发送一次', async () => {
  const sends = [];
  const service = {
    registeredChannelCount: () => 1,
    listStartupNotificationTargets: async () => [pollingTarget()],
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const timers = manualTimers();
  const pending = scheduleStartupNotice(service, {
    logger: { warn() {}, debug() {}, info() {} },
    uptime: () => 3,
    setTimer: timers.setTimer,
  });
  // 先 settle（只等注册、不触发）：窗口期内不应有任何发送。
  await timers.settle();
  assert.equal(sends.length, 0, `稳定窗结束前不应发送，sends.length=${sends.length}`);
  assert.deepEqual(timers.delays, [20_000],
    `稳定窗沿用 STARTUP_NOTICE_DELAY_MS=20s，delays=${JSON.stringify(timers.delays)}`);
  await timers.nextTimer();
  const delivered = await pending;
  assert.equal(delivered, 1, `稳定窗后应发送 1 个目标，delivered=${delivered}`);
  assert.equal(sends.length, 1, `只发送一次，sends.length=${sends.length}`);
  await timers.drain();
  assert.equal(timers.pendingCount(), 0, `发送后无残余计时器，残余 ${timers.pendingCount()} 个`);
});

test('渠道已挂载而目标为空时不轮询，直接落订阅诊断且 debug 带 channels=N', async () => {
  const debugs = [];
  const warnings = [];
  const noPoll = (fn, ms) => { throw new Error(`渠道已注册时不得轮询（ms=${ms}）`); };
  // startup：2 个渠道已注册、目标仍为空 = 真实无人订阅。
  const startup = {
    registeredChannelCount: () => 2,
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
  };
  const result = await scheduleStartupNotice(startup, {
    logger: { warn: (line) => warnings.push(line), debug: (line) => debugs.push(line), info() {} },
    uptime: () => 3,
    setTimer: noPoll,
  });
  assert.equal(result, null, `渠道已挂载且空表应直接返回 null，result=${result}`);
  assert.match(debugs.join('\n'), /event=startup .*subscribed=0 reason=no-subscriber channels=2/u,
    `subscribed=0 的 debug 行要带 channels=N，debug=${JSON.stringify(debugs)}`);
  assert.deepEqual(warnings, [], `无人订阅是正常配置不 warn，warnings=${JSON.stringify(warnings)}`);
});

test('崩溃通知（waitChannels）渠道已挂载而目标为空时不轮询，debug 带 channels=N', async () => {
  const crashDebugs = [];
  const noPoll = (fn, ms) => { throw new Error(`渠道已注册时不得轮询（ms=${ms}）`); };
  const crash = {
    registeredChannelCount: () => 3,
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  const delivered = await sendHostEventNotice(crash, 'crash', crashNoticeText(), {
    logger: { warn() {}, debug: (line) => crashDebugs.push(line) },
    waitChannels: true,
    setTimer: noPoll,
  });
  assert.equal(delivered, 0, `崩溃通知无人订阅应返回 0，delivered=${delivered}`);
  assert.match(crashDebugs.join('\n'), /event=crash .*subscribed=0 reason=no-subscriber channels=3/u,
    `崩溃诊断同样带 channels=N，debug=${JSON.stringify(crashDebugs)}`);
});

test('轮询预算耗尽（90s）后放弃且不再轮询，落既有订阅诊断', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const sends = [];
  const debugs = [];
  const service = {
    registeredChannelCount: () => 0,
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const timers = manualTimers();
  const pending = scheduleStartupNotice(service, {
    logger: { warn() {}, debug: (line) => debugs.push(line), info() {} },
    uptime: () => 3,
    setTimer: timers.setTimer,
  });
  // 先让首查完成（deadline 按未推进的时钟落定），再逐轮把假时钟推进一个
  // 轮询间隔（5s）并触发对应计时器，直到预算（90s）耗尽。
  await timers.settle();
  for (let guard = 0; guard < 30; guard += 1) {
    t.mock.timers.tick(5_000);
    if (!(await timers.nextTimer())) break;
  }
  const result = await pending;
  assert.equal(result, null, `预算耗尽应放弃并返回 null，result=${result}`);
  assert.deepEqual(timers.delays, Array(18).fill(5_000),
    `90s 预算内每 5s 一查、共 18 轮后停止，delays=${JSON.stringify(timers.delays)}`);
  assert.equal(sends.length, 0, `预算耗尽后不应发送，sends.length=${sends.length}`);
  assert.match(debugs.join('\n'), /event=startup .*subscribed=0 reason=no-subscriber channels=0/u,
    `放弃后落既有订阅诊断（channels=0），debug=${JSON.stringify(debugs)}`);
});

test('替身没有 registeredChannelCount 时不轮询：startup 空表照旧直接落诊断', async () => {
  const noPoll = (fn, ms) => { throw new Error(`旧版语义不得轮询（ms=${ms}）`); };
  // 空表 → 不等待，直接落订阅诊断；渠道数未知记 channels=?。
  const debugs = [];
  const legacyEmpty = {
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
  };
  const result = await scheduleStartupNotice(legacyEmpty, {
    logger: { warn() {}, debug: (line) => debugs.push(line), info() {} },
    uptime: () => 3,
    setTimer: noPoll,
  });
  assert.equal(result, null, `旧替身空表应返回 null，result=${result}`);
  assert.match(debugs.join('\n'), /subscribed=0 reason=no-subscriber channels=\?/u,
    `渠道数未知时 debug 记 channels=?，debug=${JSON.stringify(debugs)}`);
});

test('替身没有 registeredChannelCount 时不轮询：crash + waitChannels 照旧直接发送', async () => {
  const noPoll = (fn, ms) => { throw new Error(`旧版语义不得轮询（ms=${ms}）`); };
  const sends = [];
  const legacy = {
    listStartupNotificationTargets: async () => [pollingTarget()],
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const delivered = await sendHostEventNotice(legacy, 'crash', crashNoticeText(), {
    logger: { warn() {}, debug() {} },
    waitChannels: true,
    setTimer: noPoll,
  });
  assert.equal(delivered, 1, `旧替身应照常发送 1 条崩溃通知，delivered=${delivered}`);
  assert.equal(sends.length, 1, `旧替身只发一次，sends.length=${sends.length}`);
  assert.match(sends[0].text, /^❌\[致命\]/u);
});
