import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BotWorkspaceStore,
  constrainConfiguredBotWorkspaces,
  createBotWorkspaceScope,
  createWorkspaceAwareController,
} from '../src/channels/shared/bot-workspace-store.mjs';
import { ConversationStateStore } from '../src/channels/shared/conversation-state-store.mjs';
import { setImHostLanguage } from '../src/channels/shared/i18n.mjs';
import {
  DEFAULT_WORKSPACE_SWITCH_SCOPE,
  normalizeWorkspaceSwitchScope,
  resolveWorkspaceSwitchScope,
} from '../src/channels/shared/workspace-switch-scope.mjs';
import { runWorkspaceCommand, workspaceSwitchFailureText, workspaceSwitchNotice } from '../src/channels/shared/workspace-command.mjs';
import { askInWorkspaceSession } from '../src/channels/shared/workspace-session.mjs';

const NOTIFICATION_BINDING = { events: { completed: true }, workspaces: [], directories: ['/'] };

async function fixture(t, { botId = 'bot_switch_scope', workspaceSwitchScope } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-switch-scope-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstWorkspace = join(root, 'first');
  const secondWorkspace = join(root, 'second');
  await Promise.all([firstWorkspace, secondWorkspace].map((path) => mkdir(path)));
  const eventsPath = join(root, 'workspace-events.jsonl');
  const workspaces = await new BotWorkspaceStore(join(root, 'workspaces.json'), {
    defaultWorkspace: firstWorkspace,
    workspaceEventsPath: eventsPath,
  }).load();
  await workspaces.ensure(botId);
  await workspaces.setNotification(botId, NOTIFICATION_BINDING);
  const state = await new ConversationStateStore(join(root, 'state.json')).load();
  const sessions = new Map();
  const created = [];
  const asked = [];
  const selectedModels = [];
  let sessionNumber = 0;
  const harness = {
    async createSession(options = {}) {
      sessionNumber += 1;
      const sessionId = `session-created-${sessionNumber}`;
      sessions.set(sessionId, options.workspace);
      created.push({
        sessionId,
        workspace: options.workspace,
        conversationKey: options.conversationKey ?? null,
      });
      return sessionId;
    },
    async sessionExists(sessionId) { return sessions.has(sessionId); },
    async ask(sessionId, text) {
      asked.push({ sessionId, workspace: sessions.get(sessionId) ?? null, text });
      return 'answer';
    },
    // 记录 createSession 真正给会话选了什么模型：nextSessionModel 的读数必须与它
    // 逐字段一致（同一份判定，不是两套各算一次）。
    async selectSessionModel(sessionId, selection) {
      selectedModels.push({ ...selection });
      return { selected: { ...selection } };
    },
  };
  const scope = createBotWorkspaceScope(harness, {
    botId,
    workspaces,
    state,
    ...(workspaceSwitchScope ? { workspaceSwitchScope } : {}),
  });
  return {
    root,
    botId,
    firstWorkspace,
    secondWorkspace,
    eventsPath,
    workspaces,
    state,
    scope,
    sessions,
    created,
    asked,
    selectedModels,
  };
}

/** 把已有会话登记成「存在」，让复用路径可以命中。 */
function seedSession(f, key, sessionId, workspace = f.firstWorkspace) {
  f.sessions.set(sessionId, workspace);
  return f.state.setSession(key, sessionId);
}

async function readEvents(path) {
  const raw = await readFile(path, 'utf8');
  return raw.trim().split('\n').map((line) => JSON.parse(line));
}

// ── 1. 话题内切换：只清发起处，其他话题原地保留并继续复用原会话 ───────────────

test('a switch inside topic A clears only topic A and leaves topic B reusing its session', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  await seedSession(f, 'group:B', 'session-b');
  const generationBefore = f.workspaces.generationFor(f.botId);

  await f.scope.harness.switchWorkspace(f.secondWorkspace, { conversationKey: 'group:A' });

  // 有发起键 → 代际推进，且只推进一次：切换前解析出来的句柄全部按过期处理。
  assert.notEqual(f.workspaces.generationFor(f.botId), generationBefore);
  assert.equal(f.workspaces.workspaceFor(f.botId), f.secondWorkspace);
  assert.equal(f.state.sessionFor('group:A'), null, 'the initiating topic starts a new session');
  assert.equal(f.state.sessionFor('group:B'), 'session-b', 'the other topic keeps its binding');

  // 发起处：下一条消息新建会话，落在新目录；话题（会话键）本身不变。
  const a = await askInWorkspaceSession({
    harness: f.scope.harness, state: f.scope.state, key: 'group:A', text: 'A again',
  });
  assert.notEqual(a.sessionId, 'session-a');
  assert.deepEqual(f.created, [{
    sessionId: a.sessionId, workspace: f.secondWorkspace, conversationKey: null,
  }]);
  assert.equal(f.state.sessionFor('group:A'), a.sessionId);

  // 其他话题：下一条消息继续复用原会话，仍在原目录。
  const b = await askInWorkspaceSession({
    harness: f.scope.harness, state: f.scope.state, key: 'group:B', text: 'B again',
  });
  assert.deepEqual(b, { sessionId: 'session-b', answer: 'answer' });
  assert.deepEqual(f.asked, [
    { sessionId: a.sessionId, workspace: f.secondWorkspace, text: 'A again' },
    { sessionId: 'session-b', workspace: f.firstWorkspace, text: 'B again' },
  ]);
  assert.equal(f.state.sessionFor('group:B'), 'session-b');
  assert.equal(f.created.length, 1, 'the preserved topic never creates a replacement session');
});

test('a clearScopes list clears exactly those keys and keeps the rest', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  await seedSession(f, 'p2p:user', 'session-private');
  await seedSession(f, 'group:B', 'session-b');

  await f.scope.harness.switchWorkspace(f.secondWorkspace, {
    clearScopes: ['group:A', 'p2p:user'],
  });

  assert.equal(f.state.sessionFor('group:A'), null);
  assert.equal(f.state.sessionFor('p2p:user'), null);
  assert.equal(f.state.sessionFor('group:B'), 'session-b');
});

test('a scoped switch only touches the initiating bot', async (t) => {
  const f = await fixture(t);
  const otherBot = 'bot_switch_scope_other';
  await f.workspaces.ensure(otherBot);
  await f.workspaces.setNotification(otherBot, NOTIFICATION_BINDING);
  await seedSession(f, 'group:A', 'session-a');

  await f.scope.harness.switchWorkspace(f.secondWorkspace, { conversationKey: 'group:A' });

  assert.equal(f.workspaces.workspaceFor(otherBot), f.firstWorkspace);
  assert.equal(f.state.sessionFor('group:A'), null);
});

// ── 2. 管理页改目录：不清任何绑定、不推进代际，老话题继续复用原会话 ────────────

test('a management-page workspace update clears nothing and keeps every binding usable', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  const generationBefore = f.workspaces.generationFor(f.botId);
  let clearSessionsCalls = 0;
  let clearSessionCalls = 0;
  const clearSessions = f.state.clearSessions.bind(f.state);
  const clearSession = f.state.clearSession.bind(f.state);
  f.state.clearSessions = async () => { clearSessionsCalls += 1; return clearSessions(); };
  f.state.clearSession = async (...args) => { clearSessionCalls += 1; return clearSession(...args); };

  const controller = createWorkspaceAwareController({
    status() { return { bots: [{ botId: f.botId }] }; },
  }, { workspaces: f.workspaces, stateFor: async () => f.state });

  const updated = await controller.updateWorkspace(f.botId, f.secondWorkspace);

  assert.equal(updated.bots[0].workspace, f.secondWorkspace);
  assert.equal(clearSessionsCalls, 0, 'a switch without an initiating conversation clears nothing');
  assert.equal(clearSessionCalls, 0);
  assert.equal(f.workspaces.generationFor(f.botId), generationBefore,
    'no generation change: existing handles must stay valid');
  assert.equal(f.state.sessionFor('group:A'), 'session-a');

  const reply = await askInWorkspaceSession({
    harness: f.scope.harness, state: f.scope.state, key: 'group:A', text: 'next',
  });
  assert.deepEqual(reply, { sessionId: 'session-a', answer: 'answer' });
  assert.deepEqual(f.asked, [{
    sessionId: 'session-a', workspace: f.firstWorkspace, text: 'next',
  }]);
  assert.equal(f.created.length, 0, 'the next message reuses the original session');
});

// ── 3. 启动归位：不清绑定、代际不变，仍返回 {from,to}；只有 'all' 才清 ────────

test('startup constrain reports {from,to} without clearing bindings or advancing the generation', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  // 制造「无绑定但漂移」的历史形态：解锁切走，再解绑。
  await f.workspaces.setWorkspace(f.botId, f.secondWorkspace);
  await f.workspaces.setNotification(f.botId, null);
  assert.equal(f.workspaces.workspaceFor(f.botId), f.secondWorkspace);
  const generationBefore = f.workspaces.generationFor(f.botId);
  const cleared = [];

  const moved = await f.workspaces.constrainBotWorkspace(f.botId, {
    clearSessions: () => cleared.push('*'),
    clearSession: (key) => cleared.push(key),
  });

  assert.deepEqual(moved, { from: f.secondWorkspace, to: f.firstWorkspace });
  assert.deepEqual(cleared, [], 'no initiating conversation: nothing is cleared');
  assert.equal(f.workspaces.generationFor(f.botId), generationBefore);
  assert.equal(f.state.sessionFor('group:A'), 'session-a');

  const reply = await askInWorkspaceSession({
    harness: f.scope.harness, state: f.scope.state, key: 'group:A', text: 'next',
  });
  assert.deepEqual(reply, { sessionId: 'session-a', answer: 'answer' });
  assert.equal(f.created.length, 0);
});

test('constrainConfiguredBotWorkspaces keeps every binding unless the rollback switch is on', async (t) => {
  const f = await fixture(t);
  const otherBot = 'bot_switch_scope_other';
  await f.workspaces.ensure(otherBot);
  await f.workspaces.setNotification(otherBot, NOTIFICATION_BINDING);
  for (const botId of [f.botId, otherBot]) {
    await f.workspaces.setWorkspace(botId, f.secondWorkspace);
    await f.workspaces.setNotification(botId, null);
  }
  await seedSession(f, 'group:A', 'session-a');
  const generations = new Map([f.botId, otherBot]
    .map((botId) => [botId, f.workspaces.generationFor(botId)]));
  const cleared = [];

  const moved = await constrainConfiguredBotWorkspaces({
    workspaces: f.workspaces,
    botIds: [f.botId, otherBot, 'bot_missing'],
    clearSessionsFor: (botId) => { cleared.push(botId); },
    logger: { warn() {} },
  });

  assert.deepEqual(moved, [
    { botId: f.botId, from: f.secondWorkspace, to: f.firstWorkspace },
    { botId: otherBot, from: f.secondWorkspace, to: f.firstWorkspace },
  ]);
  assert.deepEqual(cleared, [], 'the default scope never calls clearSessionsFor');
  for (const [botId, generation] of generations) {
    assert.equal(f.workspaces.generationFor(botId), generation, botId);
  }
  assert.equal(f.state.sessionFor('group:A'), 'session-a');

  // 回滚开关：'all' 时回到「推进代际 + 清空全部绑定」。
  const legacyCleared = [];
  await f.workspaces.setNotification(f.botId, NOTIFICATION_BINDING);
  await f.workspaces.setWorkspace(f.botId, f.secondWorkspace);
  await f.workspaces.setNotification(f.botId, null);
  const legacyGeneration = f.workspaces.generationFor(f.botId);
  const legacyMoved = await constrainConfiguredBotWorkspaces({
    workspaces: f.workspaces,
    botIds: [f.botId],
    switchScope: 'all',
    clearSessionsFor: () => { legacyCleared.push(f.botId); },
    logger: { warn() {} },
  });
  assert.deepEqual(legacyMoved, [{ botId: f.botId, from: f.secondWorkspace, to: f.firstWorkspace }]);
  assert.deepEqual(legacyCleared, [f.botId]);
  assert.notEqual(f.workspaces.generationFor(f.botId), legacyGeneration);
});

// ── 4. 回滚开关：'all' = 旧行为（推进代际 + 清空全部 + 旧回执文案） ────────────

test('the workspaceSwitchScope "all" rollback switch restores the clear-everything behavior', async (t) => {
  const f = await fixture(t, { workspaceSwitchScope: 'all' });
  await seedSession(f, 'group:A', 'session-a');
  await seedSession(f, 'group:B', 'session-b');
  const generationBefore = f.workspaces.generationFor(f.botId);
  let summary = null;

  const current = await f.scope.harness.switchWorkspace(f.secondWorkspace, {
    conversationKey: 'group:A',
    source: 'test:rollback',
    onCommitted: (value) => { summary = value; },
  });

  assert.equal(current, f.secondWorkspace);
  assert.notEqual(f.workspaces.generationFor(f.botId), generationBefore);
  assert.equal(f.state.sessionFor('group:A'), null);
  assert.equal(f.state.sessionFor('group:B'), null, 'the rollback switch clears every mapping');
  assert.equal(summary.switchScope, 'all');
  assert.deepEqual(summary.clearedKeys, ['*']);
  // 旧行为下调用方回退到原来的回执文案（不是四要素通知）。
  assert.equal(workspaceSwitchNotice(summary), null);
});

test('the legacy setWorkspace call shape (no new options) still clears every mapping', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  await seedSession(f, 'group:B', 'session-b');
  const generationBefore = f.workspaces.generationFor(f.botId);
  let clearSessionsCalls = 0;

  // 仓库外/旧调用方只传 clearSessions：两个新参数都不传 = 老调用方，行为与
  // 改动前一致（推进代际 + 清空全部绑定）。
  await f.workspaces.setWorkspace(f.botId, f.secondWorkspace, {
    clearSessions: () => { clearSessionsCalls += 1; },
  });

  assert.equal(clearSessionsCalls, 1);
  assert.notEqual(f.workspaces.generationFor(f.botId), generationBefore);
});

test('only the exact "all" value opens the destructive rollback behavior', () => {
  assert.equal(DEFAULT_WORKSPACE_SWITCH_SCOPE, 'topic');
  assert.equal(normalizeWorkspaceSwitchScope('all'), 'all');
  assert.equal(normalizeWorkspaceSwitchScope(' ALL '), 'all');
  // 缺省、拼错、未来新增的值一律按默认的新行为处理：一个手改坏的配置不能把
  // 「清空全部绑定」这个破坏性行为打开。
  for (const value of [undefined, null, '', 'ALLS', 'true', 1, 'topic']) {
    assert.equal(normalizeWorkspaceSwitchScope(value), 'topic', String(value));
  }
  // 按优先级取第一个有值的配置：bot 级 > 渠道/全局 > 默认。
  assert.equal(resolveWorkspaceSwitchScope('all', 'topic'), 'all');
  assert.equal(resolveWorkspaceSwitchScope(undefined, 'all'), 'all');
  assert.equal(resolveWorkspaceSwitchScope('', '  ', undefined), 'topic');
});

// ── 5. 回执文案：四要素 / 本私聊 / 什么都没清时返回 null ─────────────────────

test('workspaceSwitchNotice spells out the scope, the other topics and the next new Session', () => {
  setImHostLanguage('zh');
  const notice = workspaceSwitchNotice({
    switchScope: 'topic',
    clearedKeys: ['group:A'],
    fromWorkspace: '/old/dir',
    toWorkspace: '/new/dir',
  });

  const lines = notice.split('\n');
  assert.equal(lines.length, 4);
  // ① 切到哪
  assert.equal(lines[0], '已切换工作区：/old/dir → /new/dir');
  // ② 仅本话题 ③ 其他话题不受影响
  assert.match(lines[1], /影响范围：仅本话题/u);
  assert.match(lines[1], /其他话题的对话不受影响/u);
  // ④ 本话题下一条消息新建会话
  assert.match(lines[2], /本话题下一条消息将新建会话/u);
  assert.match(lines[2], /使用新目录/u);
  // ⑤ 下一条消息使用的模型：没取到也照写，不留空
  assert.equal(lines[3], '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）');

  // 私聊主界面：同一份通知但说「本私聊」。
  const privateNotice = workspaceSwitchNotice({
    switchScope: 'topic',
    clearedKeys: ['p2p:user'],
    fromWorkspace: null,
    toWorkspace: '/new/dir',
  }, { privateChat: true });
  assert.equal(privateNotice.split('\n')[0], '已切换工作区：/new/dir');
  assert.match(privateNotice, /仅本私聊/u);
  assert.equal(privateNotice.includes('本话题'), false);

  // 没有清任何绑定 → 没有第二、三条可说，调用方沿用旧回执。
  assert.equal(workspaceSwitchNotice({ switchScope: 'topic', clearedKeys: [], toWorkspace: '/new/dir' }), null);
  assert.equal(workspaceSwitchNotice({ switchScope: 'topic', toWorkspace: '/new/dir' }), null);
  // 回滚开关（旧行为）下同样回退旧回执。
  assert.equal(workspaceSwitchNotice({
    switchScope: 'all', clearedKeys: ['*'], toWorkspace: '/new/dir',
  }), null);
  assert.equal(workspaceSwitchNotice(null), null);
});

test('the workspace-switch notice writes the model the next message will use', () => {
  setImHostLanguage('zh');
  const summary = {
    switchScope: 'topic',
    clearedKeys: ['group:A'],
    fromWorkspace: '/old/dir',
    toWorkspace: '/new/dir',
  };
  const line = (notice) => notice.split('\n')[3];

  // T1：工作区记忆命中的模型：写 provider/model，并说明它来自该工作区的记忆。
  const fromWorkspace = workspaceSwitchNotice(summary, {
    model: { provider: 'gs', model: 'deepseek-flash-deepseek.com', source: 'workspace' },
  });
  assert.equal(fromWorkspace.split('\n').length, 4);
  assert.equal(line(fromWorkspace),
    '下一条消息使用的模型：gs/deepseek-flash-deepseek.com（该工作区保存的模型）');

  // T2：部署默认 / 机器人记忆：只有模型名，不带「该工作区保存」。
  const fromDefault = workspaceSwitchNotice(summary, {
    model: { provider: 'gs', model: 'deepseek-flash-deepseek.com', source: 'default' },
  });
  assert.equal(line(fromDefault), '下一条消息使用的模型：gs/deepseek-flash-deepseek.com');
  assert.equal(fromDefault.includes('该工作区保存的模型'), false);

  // B1：记忆里带思考强度时一起写出来，避免显示的和实际跑的不一致。
  const withEffort = workspaceSwitchNotice(summary, {
    model: {
      provider: 'gs', model: 'deepseek-flash-deepseek.com', reasoningEffort: 'high', source: 'bot',
    },
  });
  assert.equal(line(withEffort),
    '下一条消息使用的模型：gs/deepseek-flash-deepseek.com（思考强度：high）');

  // T3：读不到（null / 残缺的模型选择）都必须明确说读不到。
  const unavailable = '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）';
  assert.equal(line(workspaceSwitchNotice(summary, { model: null })), unavailable);
  assert.equal(line(workspaceSwitchNotice(summary)), unavailable);
  assert.equal(line(workspaceSwitchNotice(summary, { model: { provider: 'gs' } })), unavailable);

  // C1：采纳已有会话时第三行不能再说「新建会话」。
  const adopted = workspaceSwitchNotice(summary, {
    adopted: true,
    model: { provider: 'gs', model: 'deepseek-flash-deepseek.com', source: 'session' },
  });
  const adoptedLines = adopted.split('\n');
  assert.equal(adoptedLines.length, 4);
  assert.equal(adoptedLines[2], '本话题下一条消息继续使用刚绑定的会话。');
  assert.equal(adoptedLines[3], '下一条消息使用的模型：gs/deepseek-flash-deepseek.com');
  assert.equal(workspaceSwitchNotice(summary, { adopted: true }).split('\n')[2],
    '本话题下一条消息继续使用刚绑定的会话。');
});

test('the /ws command answers with the four-element notice and falls back to the legacy line', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');

  const scoped = await runWorkspaceCommand(`/ws ${f.secondWorkspace}`, f.scope.harness, 'group:A');
  assert.match(scoped.message, /已切换工作区：/u);
  assert.match(scoped.message, /影响范围：仅本话题/u);
  assert.match(scoped.message, /其他话题的对话不受影响/u);
  assert.match(scoped.message, /本话题下一条消息将新建会话/u);
  assert.equal(scoped.message.includes(`工作区已切换为：${f.secondWorkspace}`), false);
  // 没有模型记忆也没有模型目录时仍写一行「暂时无法读取」，不留空。
  assert.equal(scoped.message.split('\n').at(-1),
    '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）');

  // 私聊主界面：同样的通知说「本私聊」。
  await seedSession(f, 'p2p:user', 'session-private');
  const privateChat = await runWorkspaceCommand(
    `/ws ${f.firstWorkspace}`, f.scope.harness, 'p2p:user', { privateChat: true },
  );
  assert.match(privateChat.message, /仅本私聊/u);

  // 没有发起键（一个绑定都没清）→ 回退到原来的回执文案。
  const legacy = await runWorkspaceCommand(`/workspace ${f.secondWorkspace}`, f.scope.harness);
  assert.equal(legacy.message, `工作区已切换为：${f.secondWorkspace}`);
});

// ── 5b. 回执里的模型必须与真正建会话时选的模型一致 ────────────────────────────

test('the /ws receipt names the model the next message will actually get', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  await f.workspaces.setModel(f.botId, { provider: 'gs', model: 'bot-memory' });
  await f.workspaces.setWorkspaceModel(f.botId, f.secondWorkspace, {
    provider: 'gs', model: 'workspace-memory', reasoningEffort: 'high',
  });

  const scoped = await runWorkspaceCommand(`/ws ${f.secondWorkspace}`, f.scope.harness, 'group:A');
  // 切到新目录后，有效工作区就是新目录 → 命中它的工作区记忆。
  assert.equal(scoped.message.split('\n').at(-1),
    '下一条消息使用的模型：gs/workspace-memory（思考强度：high）（该工作区保存的模型）');

  // 下一条消息真的会用这个模型：createSession 的选模结果与它逐字段一致。
  const sessionId = await f.scope.harness.createSession({ conversationKey: 'group:A' });
  assert.ok(sessionId);
  assert.deepEqual(f.selectedModels, [
    { provider: 'gs', model: 'workspace-memory', reasoningEffort: 'high' },
  ]);
});

test('the /ws receipt degrades to one line when the model cannot be read', async () => {
  // 模型读取整体失败：其它三行逐字不变，只有第四行写「暂时无法读取」，
  // 切换本身仍然成功（不走失败文案）。
  const calls = [];
  const summary = {
    switchScope: 'topic',
    clearedKeys: ['group:A'],
    fromWorkspace: '/old/dir',
    toWorkspace: '/new/dir',
  };
  const harness = {
    async switchWorkspace(workspace, options = {}) {
      calls.push(workspace);
      options.onCommitted?.(summary);
      return workspace;
    },
    async nextSessionModel() { throw new Error('workspace memory unavailable'); },
    async listModels() { throw new Error('model catalog unavailable'); },
  };
  const result = await runWorkspaceCommand('/ws /new/dir', harness, 'group:A');
  assert.deepEqual(calls, ['/new/dir']);
  const noticeLines = workspaceSwitchNotice(summary).split('\n');
  const resultLines = result.message.split('\n');
  assert.equal(resultLines.length, 4);
  // 前三行逐字不变（只有模型那一行降级）。
  assert.deepEqual(resultLines.slice(0, 3), noticeLines.slice(0, 3));
  assert.equal(resultLines[3], '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）');
});

test('a failed /ws switch keeps its exact failure text and never mentions a model', async () => {
  const error = new Error('nope');
  error.code = 'workspace-not-found';
  const harness = {
    async switchWorkspace() { throw error; },
    async nextSessionModel() { throw new Error('must not be called'); },
  };
  const result = await runWorkspaceCommand('/ws /missing/dir', harness, 'group:A');
  assert.equal(result.message, workspaceSwitchFailureText(error));
  assert.equal(result.message.includes('下一条消息使用的模型'), false);
  assert.equal(result.message.includes('影响范围'), false);
});

test('the nextSessionModel read agrees with what createSession actually selects', async (t) => {
  const f = await fixture(t);

  // T6：两级记忆都没有 → null（调用方再退部署默认）。
  assert.equal(await f.scope.harness.nextSessionModel({ conversationKey: 'group:A' }), null);

  // T4：只有机器人记忆 → source 'bot'。
  await f.workspaces.setModel(f.botId, { provider: 'gs', model: 'bot-memory' });
  assert.deepEqual(await f.scope.harness.nextSessionModel({ conversationKey: 'group:A' }), {
    selection: { provider: 'gs', model: 'bot-memory' },
    source: 'bot',
  });

  // 工作区记忆优先（键 = 该会话的有效工作区）。
  await f.workspaces.setWorkspaceModel(f.botId, f.firstWorkspace, {
    provider: 'gs', model: 'workspace-memory', reasoningEffort: 'high',
  });
  const fromWorkspace = {
    selection: { provider: 'gs', model: 'workspace-memory', reasoningEffort: 'high' },
    source: 'workspace',
  };
  assert.deepEqual(await f.scope.harness.nextSessionModel({ conversationKey: 'group:A' }),
    fromWorkspace);

  // T7：读到的就是 createSession 会选的（同一份判定，防空转）。
  await f.scope.harness.createSession({ conversationKey: 'group:A' });
  assert.deepEqual(f.selectedModels.at(-1), fromWorkspace.selection);

  // T5：工作区记忆被「可选模型列表」排除 → 回退机器人记忆，且 createSession 同步。
  await f.workspaces.setModelOptions(f.botId, ['gs/bot-memory']);
  assert.deepEqual(await f.scope.harness.nextSessionModel({ conversationKey: 'group:A' }), {
    selection: { provider: 'gs', model: 'bot-memory' },
    source: 'bot',
  });
  await f.scope.harness.createSession({ conversationKey: 'group:A' });
  assert.deepEqual(f.selectedModels.at(-1), { provider: 'gs', model: 'bot-memory' });

  // 列表把两级记忆都排除 → 新会话不选模型（部署默认），读数同样是 null。
  // 先清掉机器人记忆：setModelOptions 会把「当前默认模型」自动并回列表，否则
  // 它仍然可选，这里就测不到「全被排除」。
  await f.workspaces.setModel(f.botId, null);
  await f.workspaces.setModelOptions(f.botId, ['gs/other-model']);
  assert.equal(await f.scope.harness.nextSessionModel({ conversationKey: 'group:A' }), null);
  const selectedBefore = f.selectedModels.length;
  await f.scope.harness.createSession({ conversationKey: 'group:A' });
  assert.equal(f.selectedModels.length, selectedBefore, 'no model is selected for the new session');
});

// ── 6. 事件日志：begin/commit、同 eventId、clearedKeys、无键切换代际不变 ──────

test('a scoped switch writes begin and commit lines that share one event id', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');
  await seedSession(f, 'group:B', 'session-b');

  await f.scope.harness.switchWorkspace(f.secondWorkspace, {
    conversationKey: 'group:A',
    source: 'test:scoped',
    actorChatId: 'oc_chat',
    actorMessageId: 'om_message',
  });

  const lines = await readEvents(f.eventsPath);
  assert.deepEqual(lines.map((line) => line.event), ['workspace.switch.begin', 'workspace.switch.commit']);
  const [begin, commit] = lines;
  assert.match(begin.eventId, /^WS-[0-9A-F]{8}$/u);
  assert.equal(commit.eventId, begin.eventId);
  assert.equal(begin.source, 'test:scoped');
  assert.equal(commit.source, 'test:scoped');
  assert.equal(begin.stage, 'clear');
  assert.equal(commit.stage, 'persist');
  assert.equal(begin.botId, f.botId);
  assert.equal(begin.fromWorkspace, f.firstWorkspace);
  assert.equal(begin.toWorkspace, f.secondWorkspace);
  assert.equal(begin.actorChatId, 'oc_chat');
  assert.equal(begin.actorMessageId, 'om_message');
  assert.deepEqual(begin.clearedKeys, ['group:A']);
  assert.deepEqual(commit.clearedKeys, ['group:A']);
  // 有键 → 代际推进；begin 只报代际与要清的键（保留数量在 carry 之后才知道）。
  assert.equal(begin.generationAfter, commit.generationAfter);
  assert.notEqual(commit.generationAfter, commit.generationBefore);
  assert.equal(begin.retainedCount, null);
  assert.equal(commit.retainedCount, 1, 'topic B is carried over to the new generation');
});

test('a switch without an initiating conversation logs equal generations and no cleared keys', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');

  await f.scope.harness.switchWorkspace(f.secondWorkspace, { source: 'test:nokey' });

  const lines = await readEvents(f.eventsPath);
  assert.deepEqual(lines.map((line) => line.event), ['workspace.switch.begin', 'workspace.switch.commit']);
  const [begin, commit] = lines;
  assert.equal(begin.generationBefore, begin.generationAfter);
  assert.equal(commit.generationBefore, commit.generationAfter);
  assert.equal(begin.generationAfter, commit.generationAfter);
  assert.deepEqual(commit.clearedKeys, []);
  assert.equal(commit.retainedCount, null, 'nothing was touched, so nothing is counted as retained');
  assert.equal(f.state.sessionFor('group:A'), 'session-a');
});

test('a switch entry without a source also logs switch.missing-source', async (t) => {
  const f = await fixture(t);
  await seedSession(f, 'group:A', 'session-a');

  // 仓库外/旧调用方可能不传 source：直接调 harness 入口，模拟这种调用。
  await f.scope.harness.switchWorkspace(f.secondWorkspace, { conversationKey: 'group:A' });

  const lines = await readEvents(f.eventsPath);
  const missing = lines.filter((line) => line.event === 'switch.missing-source');
  assert.equal(missing.length, 2, 'one extra line per written event (begin + commit)');
  assert.deepEqual([...new Set(lines.map((line) => line.source))], ['unknown']);
  assert.equal(new Set(lines.map((line) => line.eventId)).size, 1, 'all four lines share one event id');
  // 同一次 append 写出的「正常记录 + missing-source」共用同一个时间戳。
  assert.equal(missing[0].time, lines[0].time);
  assert.equal(missing[1].time, lines[2].time);
});

// ── 7. 私聊主界面（chat 级 scope 键 + managed 话题键）也要一起清 ───────────────

test('the private-chat main interface clears both its scope key and its managed topic key', async (t) => {
  const f = await fixture(t);
  const managedKey = 'p2p:user:managed:om_root';
  await seedSession(f, managedKey, 'session-managed');
  await seedSession(f, 'p2p:user', 'session-scope');
  await seedSession(f, 'group:other:thread:omt_1', 'session-other-thread');

  // 飞书桥把「主界面消息合成的 managed 话题键 + chat 级 scope 键」一起作为
  // clearScopes 传进来（见 bridge.mjs #workspaceSwitchClearScopes）。
  await f.scope.harness.switchWorkspace(f.secondWorkspace, {
    conversationKey: managedKey,
    clearScopes: [managedKey, 'p2p:user'],
    source: 'command:/ws',
  });

  assert.equal(f.state.sessionFor(managedKey), null);
  assert.equal(f.state.sessionFor('p2p:user'), null);
  assert.equal(f.state.sessionFor('group:other:thread:omt_1'), 'session-other-thread');
});
