import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BotWorkspaceStore,
  constrainConfiguredBotWorkspaces,
} from '../src/channels/shared/bot-workspace-store.mjs';
import { workspaceSwitchFailureText } from '../src/channels/shared/workspace-command.mjs';

const LOCKED_MESSAGE = '当前机器人未绑定工作区，暂不能切换。';
const INERT_BINDING = { events: { completed: true }, workspaces: [], directories: ['/'] };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-workspace-lock-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaultWorkspace = join(root, 'im');
  const driftedWorkspace = join(root, 'repo');
  await Promise.all([mkdir(defaultWorkspace), mkdir(driftedWorkspace)]);
  const store = await new BotWorkspaceStore(join(root, 'workspaces.json'), {
    defaultWorkspace,
    ungroupedWorkspace: defaultWorkspace,
  }).load();
  return { root, store, defaultWorkspace, driftedWorkspace };
}

test('setWorkspace locks a bot without a notification binding to the default workspace', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_locked');
  await assert.rejects(store.setWorkspace('bot_locked', driftedWorkspace), {
    code: 'workspace-locked-ungrouped',
    message: LOCKED_MESSAGE,
  });
  assert.equal(store.workspaceFor('bot_locked'), defaultWorkspace);
  // 指回默认目录是允许的（等价一次归位），不改变任何记录。
  assert.equal(await store.setWorkspace('bot_locked', defaultWorkspace), defaultWorkspace);

  // 绑定通知工作区后解锁，切换放行。
  await store.setNotification('bot_locked', INERT_BINDING);
  assert.equal(await store.setWorkspace('bot_locked', driftedWorkspace), driftedWorkspace);
  // 解绑后重新上锁：再切回默认目录仍允许。
  await store.setNotification('bot_locked', null);
  assert.equal(await store.setWorkspace('bot_locked', defaultWorkspace), defaultWorkspace);
  await assert.rejects(store.setWorkspace('bot_locked', driftedWorkspace), {
    code: 'workspace-locked-ungrouped',
  });
});

test('all:true alone unlocks the workspace switch without any list entry', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_all');
  // 只配 all:true（两个列表为空）也算有效绑定：IM 工作区切换解锁。
  await store.setNotification('bot_all', { events: {}, all: true, workspaces: [], directories: [] });
  assert.equal(await store.setWorkspace('bot_all', driftedWorkspace), driftedWorkspace);

  // 关掉开关后重新上锁；指回默认目录仍允许（等价一次归位）。
  await store.setNotification('bot_all', { events: {}, all: false });
  await assert.rejects(store.setWorkspace('bot_all', driftedWorkspace), {
    code: 'workspace-locked-ungrouped',
    message: LOCKED_MESSAGE,
  });
  assert.equal(await store.setWorkspace('bot_all', defaultWorkspace), defaultWorkspace);
});

test('conversation workspace overrides honour the same lock', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_conv');
  const state = { async clearSession() {} };
  const token = store.publishConversationWorkspaceSwitch('bot_conv', 'group:1');
  await assert.rejects(store.applyConversationWorkspaceSwitch('bot_conv', 'group:1', driftedWorkspace, {
    token, clearSession: () => state.clearSession(),
  }), { code: 'workspace-locked-ungrouped' });
  assert.equal(store.conversationWorkspaceFor('bot_conv', 'group:1'), defaultWorkspace);

  await store.setNotification('bot_conv', INERT_BINDING);
  const retry = store.publishConversationWorkspaceSwitch('bot_conv', 'group:1');
  assert.equal(await store.applyConversationWorkspaceSwitch('bot_conv', 'group:1', driftedWorkspace, {
    token: retry, clearSession: () => state.clearSession(),
  }), driftedWorkspace);
  // 清除覆盖（回落 bot 默认）不受门禁限制：覆盖被移除后回到 bot 默认工作区。
  const clear = store.publishConversationWorkspaceSwitch('bot_conv', 'group:1');
  assert.equal(await store.applyConversationWorkspaceSwitch('bot_conv', 'group:1', null, {
    token: clear, clearSession: () => state.clearSession(),
  }), defaultWorkspace, '清除覆盖回落到 bot 默认工作区');
});

test('constrainBotWorkspace moves a drifted unbound bot back without clearing its sessions', async (t) => {
  const { root, store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_drift');
  // 通过解锁路径制造漂移记录，再解绑复现「无绑定但漂移」的历史误配置形态。
  await store.setNotification('bot_drift', INERT_BINDING);
  await store.setWorkspace('bot_drift', driftedWorkspace);
  await store.setNotification('bot_drift', null);
  assert.equal(store.workspaceFor('bot_drift'), driftedWorkspace);

  const generationBefore = store.generationFor('bot_drift');
  const cleared = [];
  const clearedKeys = [];
  let carried = 0;
  // 启动归位没有「发起话题」：不清任何绑定、不推进代际，只有新建会话才落到
  // 归位后的目录。carry 也不会被调用——没有要作废的键，没有谁需要重戳。
  const moved = await store.constrainBotWorkspace('bot_drift', {
    clearSessions: () => cleared.push('*'),
    clearSession: (key) => clearedKeys.push(key),
    carryRetainedBindings: () => { carried += 1; return { retainedCount: 0 }; },
  });
  assert.deepEqual(moved, { from: driftedWorkspace, to: defaultWorkspace });
  assert.deepEqual(cleared, [], 'constrain no longer clears every binding');
  assert.deepEqual(clearedKeys, [], 'constrain has no initiating conversation to clear');
  assert.equal(carried, 0, 'nothing is invalidated, so nothing needs re-stamping');
  assert.equal(store.generationFor('bot_drift'), generationBefore,
    'an unchanged generation keeps every existing session handle valid');
  assert.equal(store.workspaceFor('bot_drift'), defaultWorkspace);

  // 归位已落盘：重新加载后记录仍是默认目录。
  const reloaded = await new BotWorkspaceStore(join(root, 'workspaces.json'), {
    defaultWorkspace,
    ungroupedWorkspace: defaultWorkspace,
  }).load();
  assert.equal(reloaded.workspaceFor('bot_drift'), defaultWorkspace);

  // 已在默认目录时是 no-op；有绑定的机器人不受影响。
  assert.equal(await store.constrainBotWorkspace('bot_drift'), null);
  await store.ensure('bot_bound', { workspace: driftedWorkspace });
  await store.setNotification('bot_bound', INERT_BINDING);
  assert.equal(await store.constrainBotWorkspace('bot_bound'), null);
  assert.equal(store.workspaceFor('bot_bound'), driftedWorkspace);
});

test('constrainBotWorkspace keeps the legacy clear-everything behavior under the rollback switch', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_drift_legacy');
  await store.setNotification('bot_drift_legacy', INERT_BINDING);
  await store.setWorkspace('bot_drift_legacy', driftedWorkspace);
  await store.setNotification('bot_drift_legacy', null);
  const generationBefore = store.generationFor('bot_drift_legacy');

  const cleared = [];
  const moved = await store.constrainBotWorkspace('bot_drift_legacy', {
    switchScope: 'all',
    clearSessions: () => cleared.push('*'),
    clearSession: () => assert.fail('the rollback switch clears every mapping, not one key'),
  });

  assert.deepEqual(moved, { from: driftedWorkspace, to: defaultWorkspace });
  assert.deepEqual(cleared, ['*']);
  assert.notEqual(store.generationFor('bot_drift_legacy'), generationBefore,
    'the old behavior advances the generation so every old handle is invalidated');
  assert.equal(store.workspaceFor('bot_drift_legacy'), defaultWorkspace);
});

test('decorateStatus reports workspaceSwitchAllowed per bot', async (t) => {
  const { store, defaultWorkspace } = await fixture(t);
  await store.ensure('bot_open');
  await store.ensure('bot_bound');
  await store.setNotification('bot_bound', INERT_BINDING);
  const decorated = store.decorateStatus({
    bots: [{ botId: 'bot_open', bot: 'open' }, { botId: 'bot_bound', bot: 'bound' }],
  });
  assert.deepEqual(decorated.bots.map((bot) => bot.workspaceSwitchAllowed), [false, true]);
  assert.equal(decorated.bots[0].workspace, defaultWorkspace);
});

test('workspaceSwitchFailureText maps the lock error for text commands', (t) => {
  const failure = workspaceSwitchFailureText({ code: 'workspace-locked-ungrouped' });
  assert.equal(failure, LOCKED_MESSAGE);
  assert.match(workspaceSwitchFailureText({ code: 'workspace-not-found' }), /用法：\/workspace/,
    '路径类错误保持既有文案分支');
});

test('constrainConfiguredBotWorkspaces reports moves without touching bindings by default', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace, root } = await fixture(t);
  await store.ensure('bot_ok');
  await store.ensure('bot_skip');
  // 制造一个「无绑定但漂移」的机器人：绑定解锁 → 切走 → 解绑。
  await store.setNotification('bot_ok', INERT_BINDING);
  await store.setWorkspace('bot_ok', driftedWorkspace);
  await store.setNotification('bot_ok', null);

  const generationBefore = store.generationFor('bot_ok');
  const warnings = [];
  const cleared = [];
  const moved = await constrainConfiguredBotWorkspaces({
    workspaces: store,
    botIds: ['bot_ok', 'bot_skip', 'bot_missing'],
    // 默认（topic）下归位一个绑定都不清：这个回调根本不会被调用。
    clearSessionsFor: (botId) => {
      cleared.push(botId);
      return Promise.resolve();
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  // bot_skip 无漂移、bot_missing 不在 store 里，都不出现在清单。
  assert.deepEqual(moved, [{ botId: 'bot_ok', from: driftedWorkspace, to: defaultWorkspace }]);
  assert.deepEqual(warnings.filter((line) => line.includes('failed')), []);
  assert.deepEqual(cleared, [], 'the default scope never calls clearSessions');
  assert.equal(store.generationFor('bot_ok'), generationBefore);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'workspaces.json'), 'utf8')).workspaces['bot_ok'], defaultWorkspace);
});

test('constrainConfiguredBotWorkspaces tolerates per-bot failures and honours the rollback switch', async (t) => {
  const { store, defaultWorkspace, driftedWorkspace } = await fixture(t);
  await store.ensure('bot_ok');
  // 同一个「无绑定但漂移」的历史形态。
  await store.setNotification('bot_ok', INERT_BINDING);
  await store.setWorkspace('bot_ok', driftedWorkspace);
  await store.setNotification('bot_ok', null);

  const warnings = [];
  // 回滚开关 'all' 会真的调用 clearSessions，这里让它抛错，验证逐台容错。
  const moved = await constrainConfiguredBotWorkspaces({
    workspaces: store,
    botIds: ['bot_ok'],
    switchScope: 'all',
    clearSessionsFor: () => { throw new Error('state store down'); },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  assert.deepEqual(moved, []);
  assert.ok(warnings.some((line) => line.includes('bot_ok workspace constraint failed')),
    'clearSessions 抛错只记日志：' + warnings.join('|'));
  assert.equal(store.workspaceFor('bot_ok'), driftedWorkspace);

  // clearSessions 恢复后重跑：漂移机器人归位并出现在清单里。
  const movedAgain = await constrainConfiguredBotWorkspaces({
    workspaces: store,
    botIds: ['bot_ok'],
    switchScope: 'all',
    clearSessionsFor: () => Promise.resolve(),
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  assert.deepEqual(movedAgain, [{ botId: 'bot_ok', from: driftedWorkspace, to: defaultWorkspace }]);
  assert.equal(store.workspaceFor('bot_ok'), defaultWorkspace);
});
