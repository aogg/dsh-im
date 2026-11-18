import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { QqHarnessBridge } from '../../../src/channels/qq/qq-bridge.mjs';
import { QqStateStore } from '../../../src/channels/qq/state-store.mjs';
import { QqMenuStore, QQ_MENU_TTL_MS, qqMenuView, qqMenuKeyboard, qqMenuText,
  parseQqMenuCommand, sendQqMenu } from '../../../src/channels/qq/qq-menu.mjs';
import { directAccessPolicy } from '../access-policy-fixture.mjs';

const key = 'c2c:owner';
const quiet = { warn() {}, error() {} };
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
async function eventually(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('Expected event did not arrive');
}
async function fixture(t, { rejection, policy, group = false } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'qq-menu-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const other = join(dir, 'other');
  await mkdir(other);
  const state = await new QqStateStore(join(dir, 'state.json')).load();
  const route = group ? 'group:group-one' : key;
  await state.setSession(route, 'session-original');
  let workspace = dir;
  let selected = { provider: 'provider', model: 'model-1' };
  let preset = null;
  let sequence = 0;
  const calls = [];
  const sent = [];
  const sessions = Array.from({ length: 9 }, (_, i) => ({
    sessionId: `session-${i}`, title: `会话 ${i}`, archived: i === 8,
  }));
  const catalog = () => ({ current: selected, routable: true, failures: [],
    groups: [{ id: 'provider', name: '模型提供方', models: Array.from({ length: 9 }, (_, i) => ({ id: `model-${i}`, name: `模型 ${i}` })) }] });
  const settings = () => ({ agentPreset: preset, agentPresetCatalog: {
    defaultId: 'standard', items: [{ id: 'standard', label: '标准模式' }, { id: '123', label: '数字预设' }],
  } });
  const harness = {
    currentWorkspace: () => workspace,
    ensureRunning: async () => {},
    listWorkspaces: async () => [workspace, other],
    listWorkspaceSessions: async () => ({ sessions }),
    sessionExists: async () => true,
    createSession: async () => 'session-new',
    ask: async (id, text) => { calls.push(['ask', id, text]); return '测试回复'; },
    listModels: async () => catalog(),
    agentPresetSettings: async () => settings(),
    updateAgentPreset: async (id) => { calls.push(['preset', id]); preset = id; return settings(); },
    switchWorkspace: async (path) => { calls.push(['workspace', path]); workspace = path; await state.clearSessions(); return path; },
    bindWorkspaceSession: async (route, id) => {
      calls.push(['bind', route, id]); await state.setSession(route, id);
      return { workspace, sessionId: id, title: id, archived: false };
    },
    executeCommand: async (id, cmd) => { calls.push(['compact', id, cmd]); return { result: { kind: 'success', text: 'Compacted 4 history items (~500 tokens).' } }; },
    workspaceSession: (id) => ({
      ask: (text, options) => harness.ask(id, text, options),
      executeCommand: (command, options) => harness.executeCommand(id, command, options),
      sessionExists: async () => true, models: async () => catalog(), isRunning: async () => false, hasActiveTurn: async () => false,
      selectModel: async (selection) => { calls.push(['model', selection]); selected = selection; return { selected }; },
      stopActiveTurn: async (control) => { calls.push(['stop', control.key]); return true; },
      steerActiveTurn: async (text, control) => { calls.push(['steer', text, control.key]); return true; },
    }),
  };
  const bot = {
    sendText: async (target, text) => { sent.push({ target, text }); return { id: `reply-${sent.length}` }; },
    send: async (args) => {
      if (rejection && args.keyboard) throw rejection;
      sent.push({ ...args, text: args.markdown?.content ?? args.content });
      return { id: `reply-${sent.length}` };
    },
  };
  const bridge = new QqHarnessBridge({ bot, ownerUserOpenid: '*', harness, state, logger: quiet, accessPolicy: policy });
  const message = (content, overrides = {}) => {
    const id = `message-${++sequence}`;
    return { kind: group ? 'group' : 'c2c', groupOpenid: group ? 'group-one' : undefined,
      rawEventType: group ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE', senderId: 'owner', messageId: id,
      content, replyTarget: { scope: group ? 'group' : 'c2c', targetId: group ? 'group-one' : 'owner', msgId: id }, ...overrides };
  };
  const send = (text, overrides) => bridge.accept(message(text, overrides));
  const latestMenu = () => sent.findLast((entry) => entry.keyboard);
  const pick = (number, menu = latestMenu(), overrides) => send(menu.keyboard.content.rows.flatMap((r) => r.buttons)[number - 1].action.data, overrides);
  return { dir, other, route, state, calls, sent, harness, bridge, bot, send, message, pick, latestMenu, sessions };
}

test('QQ main menu contains the agreed thirteen actions without watches or reasoning selection', async (t) => {
  const f = await fixture(t);
  await f.send('/m');
  const menu = f.latestMenu();
  const buttons = menu.keyboard.content.rows.flatMap((r) => r.buttons);
  assert.equal(buttons.length, 13);
  assert.ok(menu.keyboard.content.rows.length <= 5);
  assert.ok(menu.keyboard.content.rows.every((r) => r.buttons.length <= 5));
  assert.doesNotMatch(menu.text, /关注|推理等级/);
  assert.match(menu.text, /标准模式/);
  for (const button of buttons) {
    assert.equal(button.action.type, 2);
    assert.equal(button.action.enter, true);
    assert.ok(parseQqMenuCommand(button.action.data).token);
  }
  assert.equal(f.calls.length, 0);
});

test('QQ all-message events retain menu commands and numeric selection after self mention cleanup', async (t) => {
  const f = await fixture(t, { group: true });
  const mentioned = { rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [{ is_you: true, id: 'self-openid' }] };
  await f.send('<@self-openid> /m sessions', mentioned);
  assert.ok(f.latestMenu());
  await f.send('1', { rawEventType: 'GROUP_MESSAGE_CREATE' });
  assert.equal(f.calls.length, 0, 'an unmentioned selection stays silent');
  await f.send('<@!self-openid> 1', mentioned);
  assert.deepEqual(f.calls, [['bind', f.route, 'session-0']]);
});

test('QQ numbered session pages select the displayed ID even after the catalog is reordered', async (t) => {
  const f = await fixture(t);
  await f.send('/m sessions');
  assert.doesNotMatch(f.latestMenu().text, /会话 8/);
  const first = f.latestMenu();
  f.sessions.reverse();
  await f.pick(7, first); // next page from the original list
  assert.match(f.latestMenu().text, /会话 6/);
  await f.send('1');
  assert.equal(f.state.sessionFor(key), 'session-6');
  await f.pick(1, first);
  assert.match(f.sent.at(-1).text, /过期/);
  assert.equal(f.calls.filter(([op]) => op === 'bind').length, 1);
});

test('QQ model and preset choices execute existing commands with stable IDs', async (t) => {
  const f = await fixture(t);
  await f.send('/m models');
  await f.pick(3);
  assert.deepEqual(f.calls.find(([op]) => op === 'model'), ['model', { provider: 'provider', model: 'model-2' }]);
  await f.send('/m presets');
  await f.pick(3);
  assert.deepEqual(f.calls.find(([op]) => op === 'preset'), ['preset', '123']);
  assert.match(f.sent.at(-1).text, /新会话/);
});

test('QQ workspace, new session, compact, stop, quick steer and custom steer work', async (t) => {
  const f = await fixture(t);
  await f.send('/m workspaces');
  await f.pick(2);
  assert.equal(f.harness.currentWorkspace(), f.other);
  await f.state.setSession(key, 'test-session');
  await f.send('/m'); await f.pick(8);
  assert.deepEqual(f.calls.find(([op]) => op === 'compact'), ['compact', 'test-session', '/compact']);
  await f.send('/m'); await f.pick(7);
  assert.deepEqual(f.calls.find(([op]) => op === 'stop'), ['stop', key]);
  await f.send('/m steer'); await f.pick(3);
  assert.deepEqual(f.calls.find(([op]) => op === 'steer'), ['steer', '总结当前进展', key]);
  await f.send('/m steer'); await f.pick(6);
  assert.match(f.latestMenu().text, /\/steer/);
  await f.send('/steer 自定义测试');
  assert.ok(f.calls.some(([op, text]) => op === 'steer' && text === '自定义测试'));
  await f.send('/m'); await f.pick(5);
  assert.equal(f.state.sessionFor(key), null);
});

test('QQ archive visibility survives reload and never archives a session', async (t) => {
  const f = await fixture(t);
  await f.send('/m'); await f.pick(11);
  assert.equal(f.state.includesArchivedSessions(), true);
  const restored = await new QqStateStore(join(f.dir, 'state.json')).load();
  assert.equal(restored.includesArchivedSessions(), true);
  assert.equal(restored.sessionFor(key), 'session-original');
  await f.send('/m sessions'); await f.pick(7);
  assert.match(f.latestMenu().text, /已归档/);
  assert.equal(f.calls.length, 0);
  await f.send('/m'); await f.pick(11);
  assert.equal(f.state.includesArchivedSessions(), false);
});

test('QQ old state files retain sessions and deduplication while defaulting to hidden archives', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.dir, 'legacy.json'), JSON.stringify({ version: 1, sessions: { [key]: 'old' }, seenMessageIds: ['old-message'] }));
  const restored = await new QqStateStore(join(f.dir, 'legacy.json')).load();
  assert.equal(restored.includesArchivedSessions(), false);
  assert.equal(restored.sessionFor(key), 'old');
  assert.equal(restored.hasSeen('old-message'), true);
});

test('QQ definite keyboard rejection falls back to usable numbered text', async (t) => {
  const f = await fixture(t, { rejection: new ApiError('no keyboard permission', 403, '/messages', 40034090) });
  await f.send('/m');
  assert.match(f.sent.at(-1).text, /无法展示按钮/);
  await f.send('4');
  assert.match(f.sent.at(-1).text, /模型 0/);
  await f.send('2');
  assert.ok(f.calls.some(([op]) => op === 'model'));
});

test('QQ unknown delivery outcomes never cause a second menu delivery', async () => {
  let fallback = 0;
  const bot = { send: async () => { throw new Error('timeout'); }, sendText: async () => { fallback++; } };
  await assert.rejects(sendQqMenu(bot, {}, { title: '菜单', entries: [] }, 'token'), /timeout/);
  assert.equal(fallback, 0);
});

test('QQ stale context, repeated clicks, and other group members cannot apply an old selection', async (t) => {
  const f = await fixture(t, { group: true });
  await f.send('/m');
  const menu = f.latestMenu();
  await f.pick(5, menu, { senderId: 'other' });
  assert.equal(f.state.sessionFor(f.route), 'session-original');
  await f.state.setSession(f.route, 'changed-session');
  await f.pick(5, menu);
  assert.match(f.sent.at(-1).text, /会话或工作区已变化/);
  await f.send('/m');
  const fresh = f.latestMenu();
  await Promise.all([f.pick(5, fresh), f.pick(5, fresh)]);
  assert.equal(f.state.sessionFor(f.route), null);
  assert.equal(f.sent.filter((item) => item.text === '已开启新会话。请发送你的问题。').length, 1);
});

test('QQ menu selections enforce command permission again after it changes', async (t) => {
  const policy = directAccessPolicy({ users: [{ id: 'owner', canExecuteCommands: true }] });
  const f = await fixture(t, { policy });
  await f.send('/m');
  const menu = f.latestMenu();
  policy.getSettings().direct.allowlist.users[0].canExecuteCommands = false;
  for (const text of ['/m', '5', menu.keyboard.content.rows[1].buttons[1].action.data]) {
    await f.send(text);
    assert.match(f.sent.at(-1).text, /没有执行命令的权限/);
  }
  assert.equal(f.state.sessionFor(key), 'session-original');
  assert.equal(f.calls.length, 0);
});

test('QQ ordinary input exits number selection and batches keep numeric text', async (t) => {
  const f = await fixture(t);
  await f.send('/m');
  await f.send('普通消息');
  await f.send('5');
  assert.deepEqual(f.calls.filter(([op]) => op === 'ask').map((call) => call[2]), ['普通消息', '5']);
  await f.send('/m');
  await f.send('/batch');
  await f.send('/m');
  assert.match(f.sent.at(-1).text, /批量输入/);
  await f.send('5'); await f.send('/send');
  assert.match(f.calls.findLast(([op]) => op === 'ask')[2], /5/);
  assert.equal(f.state.sessionFor(key), 'session-original');
});

test('QQ menus do not consume pending answers; stop remains immediate during a running prompt', async (t) => {
  const f = await fixture(t);
  const answered = deferred();
  let result;
  f.harness.ask = async (sessionId, text, options) => {
    await options.onInteraction({ kind: 'question', interactionId: 'menu-question', rpcId: 'menu-question', sessionId,
      payload: { questions: [{ id: 'environment', question: '请选择环境', options: [{ label: '测试环境' }] }] },
      respond: async (response) => { result = response; answered.resolve(); return { accepted: true }; },
    });
    await answered.promise;
    return '已完成';
  };
  const prompt = f.send('启动问题');
  await eventually(() => f.sent.some((item) => item.text.includes('请选择环境')));
  await f.send('/m');
  const menu = f.latestMenu();
  await f.pick(5, menu);
  assert.match(f.sent.at(-1).text, /当前有等待回答的问题或待审批的请求/);
  assert.equal(f.state.sessionFor(key), 'session-original');
  await f.send('1'); await prompt;
  assert.deepEqual(result.value.answer.answers[0].selected, ['测试环境']);

  const running = deferred();
  f.harness.ask = async () => { await running.promise; return '结束'; };
  const active = f.send('运行测试');
  await f.send('/m'); await f.pick(7);
  assert.ok(f.calls.some(([op]) => op === 'stop'));
  running.resolve(); await active;
});

test('QQ menu store expires, caps tracking, and rejects unavailable or invalid choices', () => {
  let now = 0;
  const store = new QqMenuStore({ now: () => now });
  const context = { workspace: 'workspace', sessionId: 'session' };
  const entry = store.begin('route', 'actor', context);
  const view = { entries: [{ label: '新会话', action: { text: '/new' } }] };
  assert.match(store.take('route', 'actor', 1, entry.token, context).error, /过期/);
  store.publish('route', 'actor', entry, view);
  assert.match(store.take('route', 'actor', 8, entry.token, context).error, /编号/);
  now = QQ_MENU_TTL_MS;
  assert.match(store.take('route', 'actor', 1, entry.token, context).error, /过期/);
  for (let i = 0; i < 256; i++) store.begin('route', `actor-${i}`, context);
  assert.equal(store.has('route', 'actor'), false);
});

test('QQ queued menu actions recheck running work before changing the session', async (t) => {
  const f = await fixture(t);
  const selecting = deferred();
  const selected = deferred();
  const running = deferred();
  const originalSession = f.harness.workspaceSession;
  f.harness.workspaceSession = (id) => ({ ...originalSession(id), selectModel: async (selection) => {
    selecting.resolve();
    await selected.promise;
    return { selected: selection };
  } });
  await f.send('/m models');
  const changeModel = f.pick(1);
  await selecting.promise;
  await f.send('/m sessions');
  const originalSessionFor = f.state.sessionFor.bind(f.state);
  let selectionClaimed = false;
  f.state.sessionFor = (route) => { selectionClaimed = true; return originalSessionFor(route); };
  // A /session pick stays needsIdle-gated: it queues behind the slow model
  // mutation and must recheck the running prompt before rebinding.
  const changeSession = f.pick(1);
  await eventually(() => selectionClaimed);
  f.harness.ask = async () => { await running.promise; return '完成'; };
  const prompt = f.send('继续原会话');
  selected.resolve();
  await changeModel;
  await changeSession;
  assert.equal(f.state.sessionFor(key), 'session-original');
  assert.ok(f.sent.some((item) => item.text.includes('当前任务仍在运行')));
  running.resolve();
  await prompt;
});

test('QQ menu /new unbinds immediately while a prompt runs and says the old session keeps it', async (t) => {
  const f = await fixture(t);
  const running = deferred();
  f.harness.ask = async (sessionId, text) => {
    f.calls.push(['ask', sessionId, text]);
    await running.promise;
    return '完成';
  };
  const prompt = f.send('长任务');
  await eventually(() => f.calls.some(([op]) => op === 'ask'));
  await f.send('/m');
  await f.pick(5);
  assert.equal(f.state.sessionFor(key), null);
  const receipt = f.sent.findLast((item) => item.text.includes('已开启新会话。请发送你的问题。'));
  assert.match(receipt.text, /旧会话的任务仍在继续运行，结果会回到旧会话；本聊天的新消息将从新会话开始。/);
  assert.equal(f.calls.filter(([op]) => op === 'ask').length, 1, 'the running turn is not interrupted');
  running.resolve();
  await prompt;
});

test('QQ status, help and partial catalogs retain usable navigation and escape Markdown labels', async (t) => {
  const f = await fixture(t);
  await f.send('/m status');
  assert.match(f.latestMenu().text, /连接正常/);
  await f.send('/m help');
  assert.match(f.latestMenu().text, /15 分钟/);
  f.harness.listModels = async () => { throw new Error('catalog down'); };
  f.harness.workspaceSession = () => ({ models: f.harness.listModels });
  await f.send('/m');
  assert.equal(f.latestMenu().keyboard.content.rows.flatMap((r) => r.buttons).length, 13);
  assert.match(f.latestMenu().text, /部分设置暂未加载/);
  const view = { title: '菜单', entries: [{ label: '[标题](https://example.invalid)', action: { kind: 'command', text: '/new' } }] };
  assert.ok(qqMenuText(view).includes('[标题]'));
  await sendQqMenu(f.bot, {}, view, 'token');
  assert.ok(f.sent.at(-1).text.includes('\\[标题\\]'));
});

test('QQ hides the workspace section while the bot has no notification binding', async (t) => {
  const gated = await fixture(t);
  gated.harness.workspaceSwitchAllowed = () => false;
  await gated.send('/m');
  assert.doesNotMatch(gated.latestMenu().text, /📁 工作区/);
  await gated.send('/m workspaces');
  const page = gated.latestMenu();
  assert.match(page.text, /当前机器人未绑定工作区，暂不能切换。/);
  assert.doesNotMatch(page.text, /✓/, 'no workspace paths stay listed while gated');

  for (const workspaceSwitchAllowed of [undefined, () => true]) {
    const open = await fixture(t);
    if (workspaceSwitchAllowed) open.harness.workspaceSwitchAllowed = workspaceSwitchAllowed;
    await open.send('/m');
    assert.match(open.latestMenu().text, /📁 工作区/);
    await open.send('/m workspaces');
    assert.match(open.latestMenu().text, /✓/);
    assert.ok(open.latestMenu().text.includes(open.dir), 'the bound workspace path stays listed');
  }
});

test('QQ workspaces page offers workspace creation through /wsnew', async (t) => {
  const f = await fixture(t);
  await f.send('/m workspaces');
  const page = f.latestMenu();
  const createNumber = Number((page.text.match(/^(\d+)\. .*🆕 新建工作区/m) ?? [])[1]);
  assert.ok(createNumber > 0, 'the create-workspace entry stays listed on the page');
  await f.pick(createNumber);
  assert.ok(f.sent.some((entry) => entry.text?.includes('用法：/wsnew')),
    'picking the entry runs the /wsnew text command');

  const gated = await fixture(t);
  gated.harness.workspaceSwitchAllowed = () => false;
  await gated.send('/m workspaces');
  assert.doesNotMatch(gated.latestMenu().text, /新建工作区/);
  assert.ok(gated.calls.length === 0 || gated.calls.every(([op]) => op !== 'workspace'),
    'a gated bot cannot trigger workspace creation');
});

// 「🖥 当前会话状态」行：助手中心 main 视图在「任务状态」行后追加绑定会话的
// 真实运行态。绑定+读取成功如实显示；asking 优先显示「等回答」；未绑定或任一
// 读取被拒整行消失；能力缺失按降级口径判定（无 isRunning → 未运行；无
// sessionUpdatedAt → 二态），绝不抛错、绝不造时间。
test('QQ assistant center reports the bound session state with honest degradation', async (t) => {
  const f = await fixture(t);
  await f.send('/m');
  const main = f.latestMenu().text;
  assert.match(main, /🖥 当前会话状态：空闲/,
    'the fixture session is not running, so the degraded judgment is idle');
  assert.ok(main.indexOf('任务状态') < main.indexOf('当前会话状态'),
    'the session state line follows the task status line');

  const sessions = [{ sessionId: 'session-bound', title: '绑定会话', archived: false }];
  const baseHarness = (overrides = {}) => ({
    currentWorkspace: () => '/work',
    listWorkspaceSessions: async () => ({ sessions }),
    agentPresetSettings: async () => ({ agentPreset: null, agentPresetCatalog: { items: [] } }),
    workspaceSession: () => ({ isRunning: async () => true }),
    sessionUpdatedAt: async () => Date.now() - 1_000,
    ...overrides,
  });
  const bound = { sessionFor: () => 'session-bound' };
  const running = await qqMenuView('main', baseHarness(), bound, key);
  assert.match(running.detail, /🖥 当前会话状态：运行中/);

  const asking = await qqMenuView('main', baseHarness(), bound, key, { asking: true });
  assert.match(asking.detail, /🖥 当前会话状态：等回答/,
    'a session suspended on a question outranks running');

  const unbound = await qqMenuView('main', baseHarness(), { sessionFor: () => null }, key);
  assert.doesNotMatch(unbound.detail, /当前会话状态/u,
    'the line never appears without a bound session');

  const rejectedIsRunning = await qqMenuView('main', baseHarness({
    workspaceSession: () => ({ isRunning: async () => { throw new Error('run-state rpc failed'); } }),
  }), bound, key);
  assert.doesNotMatch(rejectedIsRunning.detail, /当前会话状态/u,
    'a rejected isRunning read hides the whole line instead of guessing a state');

  const rejectedUpdatedAt = await qqMenuView('main', baseHarness({
    sessionUpdatedAt: async () => { throw new Error('updatedAt rpc failed'); },
  }), bound, key);
  assert.doesNotMatch(rejectedUpdatedAt.detail, /当前会话状态/u,
    'a rejected sessionUpdatedAt read hides the whole line too');

  const degraded = await qqMenuView('main', baseHarness({
    workspaceSession: undefined, sessionUpdatedAt: undefined,
  }), bound, key);
  assert.match(degraded.detail, /🖥 当前会话状态：空闲/,
    'missing harness APIs degrade to the honest two-state judgment without erroring');
});
