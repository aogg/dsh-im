import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TelegramHarnessBridge } from '../../../src/channels/telegram/telegram-bridge.mjs';
import { ConversationStateStore } from '../../../src/channels/shared/conversation-state-store.mjs';
import { isSharedLocalCommand } from '../../../src/channels/shared/command-permission.mjs';
import {
  newSessionTitleNotice,
  parseNewCommand,
  resetSessionForNewCommand,
  runNewCommand,
  startNewConversation,
} from '../../../src/channels/shared/new-command.mjs';
import { askInWorkspaceSession } from '../../../src/channels/shared/workspace-session.mjs';

const KEY = 'direct:88';

async function stateFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-new-command-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'state.json');
  return { store: await new ConversationStateStore(path).load(), path };
}

test('parseNewCommand treats the bare command and whitespace-only content as bare', () => {
  for (const text of ['/new', '/new   ', '/new\t', '  /new  ']) {
    assert.deepEqual(parseNewCommand(text), { matched: true, title: null }, text);
  }
});

test('parseNewCommand is case-insensitive and never matches glued words', () => {
  assert.deepEqual(parseNewCommand('/NEW 修复登录页'), { matched: true, title: '修复登录页' });
  assert.deepEqual(parseNewCommand('/New Fix the login page'), { matched: true, title: 'Fix the login page' });
  for (const text of ['/newxxx', '/new-fix', '/newfix', '新会话 /new', '/newx 标题', undefined, 7]) {
    assert.deepEqual(parseNewCommand(text), { matched: false, title: null }, String(text));
  }
});

test('parseNewCommand cleans the title with the session-title rules', () => {
  assert.equal(parseNewCommand('/new   多  空格 \t ').title, '多 空格');
  assert.equal(parseNewCommand('/new \u0007\u001b[31mred\u001b[0m').title, 'red');
  assert.equal(parseNewCommand('/new 标题\u200b剩下的').title, '标题剩下的');
  const long = parseNewCommand(`/new ${'长'.repeat(40)}`);
  assert.equal(Buffer.byteLength(long.title, 'utf8'), 60);
  assert.ok(long.title.endsWith('…'), 'a capped title ends with the ellipsis');
  // A title that cleans down to nothing is the bare command.
  assert.deepEqual(parseNewCommand('/new \u0007 \u001b[31m'), { matched: true, title: null });
});

test('startNewConversation stages a pending title and keeps the bare receipt', async (t) => {
  const { store, path } = await stateFixture(t);
  const cleared = [];
  const state = {
    clearSession: async (key) => { cleared.push(key); return store.clearSession(key); },
    setPendingSessionTitle: (key, title) => store.setPendingSessionTitle(key, title),
    pendingSessionTitle: (key) => store.pendingSessionTitle(key),
    clearPendingSessionTitle: (key) => store.clearPendingSessionTitle(key),
  };
  const harness = { prepareConversationDirectory: async () => ({ warning: null }) };

  const receipt = await startNewConversation({ state, harness, key: KEY, title: '修复登录页' });
  assert.deepEqual(cleared, [KEY]);
  assert.equal(store.pendingSessionTitle(KEY), '修复登录页');
  assert.equal(receipt, '已开启全新 Harness 会话；下一条消息创建的新会话将使用标题「修复登录页」。');

  const warned = await startNewConversation({
    state, harness: { prepareConversationDirectory: async () => ({ warning: '目录警告' }) },
    key: 'direct:warn', title: 'T',
  });
  assert.equal(warned, '已开启全新 Harness 会话；下一条消息创建的新会话将使用标题「T」。\n目录警告');

  // The bare command stages nothing and keeps its original receipt.
  const bareReceipt = await startNewConversation({ state, harness, key: 'direct:other' });
  assert.equal(bareReceipt, '已开启全新 Harness 会话。');
  assert.equal(store.pendingSessionTitle('direct:other'), null);

  // The staged title follows the session mapping into persistence.
  const reloaded = await new ConversationStateStore(path).load();
  assert.equal(reloaded.pendingSessionTitle(KEY), '修复登录页');
});

test('resetSessionForNewCommand composes the inline receipt around the channel text', async (t) => {
  const { store } = await stateFixture(t);
  const bare = await resetSessionForNewCommand({ state: store, key: KEY, title: null, receipt: 'bare' });
  assert.equal(bare, 'bare');
  assert.equal(store.pendingSessionTitle(KEY), null);
  const titled = await resetSessionForNewCommand({ state: store, key: KEY, title: 'T', receipt: 'bare' });
  assert.equal(titled, `bare\n${newSessionTitleNotice('T')}`);
  assert.equal(store.pendingSessionTitle(KEY), 'T');
});

test('runNewCommand answers non-commands and media with null so the chain falls through', async (t) => {
  const { store } = await stateFixture(t);
  assert.equal(await runNewCommand('普通问题', {}, store, KEY), null);
  assert.equal(await runNewCommand('/newxxx', {}, store, KEY), null);
  assert.equal(await runNewCommand('/new 标题', {}, store, KEY, { hasImages: true }), null);
  assert.equal(await runNewCommand('/new 标题', {}, store, KEY, { hasFiles: true }), null);
  assert.equal(store.sessionFor(KEY), null);
  assert.equal(store.pendingSessionTitle(KEY), null);
});

test('runNewCommand refuses while a question or approval waits and keeps the binding', async (t) => {
  const { store } = await stateFixture(t);
  await store.setSession(KEY, 'session-live');
  const result = await runNewCommand('/new 标题', {}, store, KEY, { pendingInteraction: true });
  assert.deepEqual(result, {
    message: '当前有等待回答的问题或待审批的请求，请先作答或审批；要放弃请发送 /stop 后再发 /new。',
  });
  assert.equal(store.sessionFor(KEY), 'session-live');
  assert.equal(store.pendingSessionTitle(KEY), null);
});

test('runNewCommand unbinds at once and appends the busy note only while busy', async (t) => {
  const { store } = await stateFixture(t);
  await store.setSession(KEY, 'session-live');

  const busy = await runNewCommand('/NEW 修复登录页', {}, store, KEY, { busy: true });
  assert.equal(store.sessionFor(KEY), null);
  assert.equal(store.pendingSessionTitle(KEY), '修复登录页');
  assert.equal(busy.message,
    `旧会话的任务仍在继续运行，结果会回到旧会话；本聊天的新消息将从新会话开始。\n已开启新会话。请发送你的问题。\n${newSessionTitleNotice('修复登录页')}`);

  const idle = await runNewCommand('/new', {}, store, KEY);
  assert.equal(idle.message, '已开启新会话。请发送你的问题。');
  // A bare /new stages nothing and leaves an earlier staged title untouched.
  assert.equal(store.pendingSessionTitle(KEY), '修复登录页');
});

function askFixture() {
  const calls = [];
  let created = 0;
  const harness = {
    canChooseSessionId: true,
    createSession: async () => {
      created += 1;
      calls.push(['createSession']);
      return `session-${created}`;
    },
    sessionExists: async () => true,
    renameSession: async (sessionId, title) => {
      calls.push(['renameSession', sessionId, title]);
      return { title };
    },
    ask: async (sessionId, prompt) => {
      calls.push(['ask', sessionId, prompt]);
      return 'ok';
    },
  };
  return { harness, calls };
}

test('a staged title names the next created session and never reaches the prompt', async (t) => {
  const { store } = await stateFixture(t);
  await startNewConversation({ state: store, harness: {}, key: KEY, title: '修复登录页' });
  const { harness, calls } = askFixture();

  const answer = await askInWorkspaceSession({ harness, state: store, key: KEY, text: '你好' });
  assert.equal(answer.answer, 'ok');
  assert.deepEqual(calls.filter(([operation]) => operation === 'renameSession'),
    [['renameSession', 'session-1', '修复登录页']]);
  assert.deepEqual(calls.find(([operation]) => operation === 'ask'), ['ask', 'session-1', '你好'],
    'the command text must not leak into the prompt');
  assert.equal(store.pendingSessionTitle(KEY), null, 'one creation consumes the staged title');

  // The next message reuses the session: no second creation, no second rename.
  await askInWorkspaceSession({ harness, state: store, key: KEY, text: '第二条' });
  assert.equal(calls.filter(([operation]) => operation === 'createSession').length, 1);
  assert.equal(calls.filter(([operation]) => operation === 'renameSession').length, 1);
});

test('a staged title outranks the derived initial title without contextEnhanced', async (t) => {
  const { store } = await stateFixture(t);
  await startNewConversation({ state: store, harness: {}, key: KEY, title: '待用标题' });
  const { harness, calls } = askFixture();

  await askInWorkspaceSession({ harness, state: store, key: KEY, text: '原始标题文本', contextEnhanced: true });
  assert.deepEqual(calls.filter(([operation]) => operation === 'renameSession'),
    [['renameSession', 'session-1', '待用标题']]);
});

test('a stale retry keeps the staged title and applies it to the retrying creation', async (t) => {
  const { store } = await stateFixture(t);
  await startNewConversation({ state: store, harness: {}, key: KEY, title: '重启后的标题' });
  const { harness, calls } = askFixture();
  let generation = 1;
  harness.conversationWorkspaceGeneration = () => generation;
  harness.renameSession = async (sessionId, title) => {
    calls.push(['renameSession', sessionId, title]);
    if (generation === 1) {
      // A workspace switch commits while the title is being set: it clears the
      // binding and moves the conversation's generation, like the real Host.
      generation = 2;
      await store.clearSession(KEY);
    }
    return { title };
  };

  const answer = await askInWorkspaceSession({ harness, state: store, key: KEY, text: '你好' });
  assert.equal(answer.answer, 'ok');
  assert.deepEqual(calls.filter(([operation]) => operation === 'renameSession'), [
    ['renameSession', 'session-1', '重启后的标题'],
    ['renameSession', 'session-2', '重启后的标题'],
  ], 'the retry creates again and re-applies the same staged title');
  assert.deepEqual(calls.filter(([operation]) => operation === 'ask'), [['ask', 'session-2', '你好']]);
  assert.equal(store.pendingSessionTitle(KEY), null);
});

test('the telegram bridge answers /new with a title and the next message renames the session', async (t) => {
  const { store } = await stateFixture(t);
  const replies = [];
  const { harness, calls } = askFixture();
  const bridge = new TelegramHarnessBridge({
    bot: { sendText: async (_target, text) => { replies.push(text); } },
    harness,
    state: store,
  });
  await bridge.accept({
    messageId: 'm-new', senderId: '42', kind: 'direct', conversationId: '88',
    content: '/NEW  修复登录页 ', replyTarget: {},
  });
  assert.equal(store.pendingSessionTitle(KEY), '修复登录页');
  assert.match(replies[0], /已开启全新 Harness 会话；下一条消息创建的新会话将使用标题「修复登录页」。/);

  await bridge.accept({
    messageId: 'm-ask', senderId: '42', kind: 'direct', conversationId: '88',
    content: '你好', replyTarget: {},
  });
  assert.deepEqual(calls.filter(([operation]) => operation === 'renameSession'),
    [['renameSession', 'session-1', '修复登录页']]);
  assert.ok(calls.some(([operation, , prompt]) => operation === 'ask' && prompt === '你好'),
    'the title never becomes part of the prompt');
  assert.equal(store.pendingSessionTitle(KEY), null);
});
