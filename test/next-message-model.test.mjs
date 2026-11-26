// 「下一条消息使用的模型」三级取值判定的单元测试。
//
// 只测共享模块本身：不建会话、不起渠道、不碰宿主。渠道侧的回执在
// test/workspace-switch-scope.test.mjs（/ws）与 test/channels/feishu/bridge.test.mjs
// （飞书卡片）里覆盖。
import assert from 'node:assert/strict';
import test from 'node:test';

import { EN } from '../src/channels/shared/i18n-en.mjs';
import { RU } from '../src/channels/shared/i18n-ru.mjs';
import { resolveNextMessageModel } from '../src/channels/shared/next-message-model.mjs';

const SESSION = { provider: 'gs', model: 'session-model', reasoningEffort: 'high' };
const WORKSPACE = { provider: 'gs', model: 'workspace-model' };
const BOT = { provider: 'gs', model: 'bot-model' };
const DEFAULT = { provider: 'gs', model: 'default-model' };

function logger() {
  const warnings = [];
  return {
    warnings,
    warn: (...args) => { warnings.push(args.join(' ')); },
  };
}

test('a still-bound session wins and the model catalog is never read', async () => {
  const calls = [];
  const harness = {
    async getSessionModels(sessionId, options) {
      calls.push(['session', sessionId]);
      assert.ok(options?.signal instanceof AbortSignal, 'the shared budget is a real signal');
      return { current: SESSION, groups: [], failures: [], routable: true };
    },
    async nextSessionModel() {
      calls.push(['nextSessionModel']);
      return { selection: WORKSPACE, source: 'workspace' };
    },
    async listModels() {
      calls.push(['listModels']);
      return { current: DEFAULT, groups: [], failures: [] };
    },
  };
  assert.deepEqual(await resolveNextMessageModel(harness, { sessionId: 'session-1' }), {
    ...SESSION,
    source: 'session',
  });
  assert.deepEqual(calls, [['session', 'session-1']], 'a hit short-circuits the whole chain');
});

test('without a session the new-session memory decides, and the catalog stays unread', async () => {
  const calls = [];
  const harness = {
    async getSessionModels() {
      calls.push(['session']);
      throw new Error('must not be called without a session id');
    },
    async nextSessionModel(options) {
      calls.push(['nextSessionModel', options.conversationKey]);
      return { selection: WORKSPACE, source: 'workspace' };
    },
    async listModels() {
      calls.push(['listModels']);
      return { current: DEFAULT };
    },
  };
  assert.deepEqual(await resolveNextMessageModel(harness, { conversationKey: 'group:A' }), {
    ...WORKSPACE,
    source: 'workspace',
  });
  assert.deepEqual(calls, [['nextSessionModel', 'group:A']]);

  // 机器人级记忆：来源如实报 'bot'，回执据此不加「该工作区保存的模型」。
  const botOnly = { async nextSessionModel() { return { selection: BOT, source: 'bot' }; } };
  assert.deepEqual(await resolveNextMessageModel(botOnly, { conversationKey: 'group:A' }), {
    ...BOT,
    source: 'bot',
  });

  // 两级记忆都没有：返回 null，调用方继续退部署默认。
  const empty = { async nextSessionModel() { return null; } };
  assert.equal(await resolveNextMessageModel(empty, { conversationKey: 'group:A' }), null);
});

test('the deployment default is the last resort and accepts current or default', async () => {
  const harness = {
    async nextSessionModel() { return null; },
    async listModels(options) {
      assert.ok(options?.signal instanceof AbortSignal, 'the shared budget is a real signal');
      return { default: DEFAULT, groups: [], failures: [], routableProviders: ['gs'] };
    },
  };
  assert.deepEqual(await resolveNextMessageModel(harness, { conversationKey: 'group:A' }), {
    ...DEFAULT,
    source: 'default',
  });

  // 会话级目录里同一位置叫 current，两种形状都认。
  const withCurrent = {
    async listModels() { return { current: DEFAULT }; },
  };
  assert.deepEqual(await resolveNextMessageModel(withCurrent, {}), { ...DEFAULT, source: 'default' });
});

test('every level failing degrades to null without throwing and logs each stage once', async () => {
  const log = logger();
  let listModelsCalls = 0;
  const harness = {
    async getSessionModels() { throw new Error('session gone'); },
    async nextSessionModel() { throw new Error('memory unavailable'); },
    async listModels() { listModelsCalls += 1; throw new Error('catalog unavailable'); },
  };
  assert.equal(await resolveNextMessageModel(harness, {
    sessionId: 'session-1',
    conversationKey: 'group:A',
    logger: log,
    logLabel: 'workspace switch',
  }), null);
  assert.equal(listModelsCalls, 1);
  assert.equal(log.warnings.length, 3, 'one diagnostic per failed level, no storm');
  assert.match(log.warnings[0], /\(session\)/u);
  assert.match(log.warnings[1], /\(workspace memory\)/u);
  assert.match(log.warnings[2], /\(deployment default\)/u);
  assert.match(log.warnings[0], /workspace switch/u, 'the diagnostic carries the scenario label');
  assert.match(log.warnings[0], /session gone/u, 'the diagnostic carries the cause');

  // 没有 logger（纯命令模块）也绝不抛。
  assert.equal(await resolveNextMessageModel(harness, { conversationKey: 'group:A' }), null);

  // 宿主是空对象 / null（老宿主、测试假对象）：直接 null。
  assert.equal(await resolveNextMessageModel({}, {}), null);
  assert.equal(await resolveNextMessageModel(null, {}), null);
});

test('a host that returns garbage is treated as unreadable, never as a model', async () => {
  const harness = {
    async getSessionModels() { return { current: { provider: '', model: 42 } }; },
    async nextSessionModel() { return { selection: { provider: 'gs' } }; },
    async listModels() { return { current: null, default: {} }; },
  };
  assert.equal(await resolveNextMessageModel(harness, {
    sessionId: 'session-1',
    conversationKey: 'group:A',
  }), null);
});

test('an already-aborted caller signal returns null without reading anything', async () => {
  let calls = 0;
  const harness = {
    async getSessionModels() { calls += 1; return { current: SESSION }; },
    async nextSessionModel() { calls += 1; return { selection: WORKSPACE, source: 'workspace' }; },
    async listModels() { calls += 1; return { current: DEFAULT }; },
  };
  const controller = new AbortController();
  controller.abort(new Error('switch cancelled'));
  assert.equal(await resolveNextMessageModel(harness, {
    sessionId: 'session-1',
    conversationKey: 'group:A',
    signal: controller.signal,
  }), null);
  assert.equal(calls, 0);
});

test('the model line and its notes are fully translated in English and Russian', () => {
  // T13：新增字面量逐条在 en / ru 都有，占位符逐字节一致。
  const keys = [
    '{scope}下一条消息继续使用刚绑定的会话。',
    '下一条消息使用的模型：{model}',
    '（该工作区保存的模型）',
    '（思考强度：{effort}）',
    '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）',
  ];
  for (const key of keys) {
    for (const [label, dictionary] of [['en', EN], ['ru', RU]]) {
      assert.ok(Object.hasOwn(dictionary, key), `${label} is missing: ${key}`);
      assert.notEqual(dictionary[key], key, `${label} did not translate: ${key}`);
      const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/gu)].map((m) => m[1]).sort();
      assert.deepEqual(placeholders(dictionary[key]), placeholders(key), `${label}: ${key}`);
    }
  }
});
