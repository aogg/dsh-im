import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOT_SESSION_REGISTRY_LIMIT,
  createBotSessionRegistry,
  installBotSessionRegistry,
} from '../plugin-src/host/bot-session-registry.mjs';

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-bot-sessions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'integrations', 'dsh-im', 'bot-sessions.json');
}

const RPC_UUID = '00000000-0000-4000-8000-000000000000';
const imMessage = (channel, rpcId = `${channel}-${RPC_UUID}`) => ({
  type: 'user/message',
  seq: 0,
  data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user', rpcId } },
});

function eventFixture() {
  const handlers = new Map();
  const effects = [];
  const emit = (name, ...args) => {
    for (const handler of handlers.get(name) ?? []) handler(...args);
  };
  const ctx = {
    on(name, handler, options) {
      assert.equal(options.global, true);
      const listeners = handlers.get(name) ?? new Set();
      listeners.add(handler);
      handlers.set(name, listeners);
      return () => listeners.delete(handler);
    },
    effect: (effect) => effects.push(effect()),
  };
  return { ctx, emit, effects };
}

test('records a channel per session and answers synchronous lookups', async (t) => {
  const file = await tempFile(t);
  const warnings = [];
  const registry = createBotSessionRegistry({
    file,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(registry.channelOf('s1'), null, 'an empty registry has no channel');
  assert.equal(await registry.channelOf('s1'), null);

  assert.equal(registry.record('s1', 'feishu'), true);
  registry.record('s1', 'feishu'); // Same channel again: deduped, fresh lastSeen.
  registry.record('s1', 'qq'); // A steer through another channel wins by recency.
  await registry.flush();

  assert.equal(registry.channelOf('s1'), 'qq');
  assert.deepEqual(
    [...registry.channelMap().entries()],
    [['s1', 'qq']],
  );
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.version, 1);
  assert.deepEqual(Object.keys(stored.sessions), ['s1']);
  assert.equal(stored.sessions.s1.channel, 'qq');
  assert.equal(typeof stored.sessions.s1.lastSeen, 'number');
  assert.deepEqual(warnings, []);
});

test('writes collapse into one debounced atomic snapshot that a fresh registry reads back', async (t) => {
  const file = await tempFile(t);
  const first = createBotSessionRegistry({ file, logger: console });
  first.record('a', 'weixin');
  first.record('b', 'telegram');
  const firstWrite = first.flush();
  first.record('c', 'qq'); // After flush() but before the write microtask runs.
  await firstWrite;
  await first.flush();

  const second = createBotSessionRegistry({ file, logger: console });
  assert.deepEqual(
    [...second.channelMap().entries()].sort(([left], [right]) => left.localeCompare(right)),
    [['a', 'weixin'], ['b', 'telegram'], ['c', 'qq']],
  );

  // Only the final merged snapshot file remains next to the target.
  const dir = join(file, '..');
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(raw.sessions).sort(), ['a', 'b', 'c']);
});

test('survives a missing or damaged file with a warning instead of a throw', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-bot-sessions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };

  const missing = createBotSessionRegistry({ file: join(dir, 'absent.json'), logger });
  assert.equal(missing.channelOf('any'), null);
  missing.record('any', 'slack');
  await missing.flush();
  assert.deepEqual(warnings, []);

  // 档案现在在构造时就异步预加载一次（不再是首次访问才同步读），所以损坏内容
  // 必须在构造之前就位，才谈得上「读坏了要告警而不是抛错」。
  await writeFile(join(dir, 'broken.json'), '{not json', 'utf8');
  const corrupt = createBotSessionRegistry({ file: join(dir, 'broken.json'), logger });
  assert.equal(corrupt.channelOf('any'), null);
  assert.equal(warnings.length, 1);

  warnings.length = 0;
  await writeFile(join(dir, 'alien.json'), JSON.stringify({ version: 9, sessions: {} }), 'utf8');
  const alien = createBotSessionRegistry({ file: join(dir, 'alien.json'), logger });
  assert.equal(alien.channelOf('any'), null);
  assert.equal(warnings.length, 1);
});

test('keeps at most the configured number of entries, evicting the oldest lastSeen', async (t) => {
  const file = await tempFile(t);
  const registry = createBotSessionRegistry({ file, logger: console });
  for (let index = 0; index < BOT_SESSION_REGISTRY_LIMIT; index += 1) {
    registry.record(`s${index}`, 'qq');
  }
  const oldestKey = 's0';
  registry.record('fresh', 'feishu'); // One over the limit: s0 must go.
  await registry.flush();

  assert.equal(registry.channelOf(oldestKey), null);
  assert.equal(registry.channelOf('fresh'), 'feishu');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(Object.keys(stored.sessions).length, BOT_SESSION_REGISTRY_LIMIT);
  assert.ok(!(oldestKey in stored.sessions));
  assert.ok('fresh' in stored.sessions);
});

test('invalid record arguments are ignored without touching the archive', async (t) => {
  const file = await tempFile(t);
  const registry = createBotSessionRegistry({ file, logger: console });
  for (const [sessionId, channel] of [[undefined, 'qq'], ['', 'qq'], ['s1', ''], ['s1', 42]]) {
    assert.equal(registry.record(sessionId, channel), false);
  }
  await registry.flush();
  assert.deepEqual([...registry.channelMap().entries()], []);
});

test('records a conversation origin and answers originOf lookups', async (t) => {
  const file = await tempFile(t);
  const registry = createBotSessionRegistry({ file, logger: console });

  assert.equal(registry.originOf('s-origin'), null, 'an empty registry has no origin');
  assert.equal(registry.record('s-origin', 'feishu', { botId: 'bot_feishu', conversationKey: 'p2p:ou_user' }), true);
  assert.deepEqual(registry.originOf('s-origin'), {
    channel: 'feishu', botId: 'bot_feishu', conversationKey: 'p2p:ou_user',
  });
  // Extra origin fields are dropped: only the validated pair is kept.
  assert.equal(registry.record('s-origin', 'feishu', {
    botId: 'bot_feishu', conversationKey: 'p2p:ou_user', injected: 'must-not-persist',
  }), true);
  assert.deepEqual(registry.originOf('s-origin'), {
    channel: 'feishu', botId: 'bot_feishu', conversationKey: 'p2p:ou_user',
  });
  // A channel steer keeps the newest channel; the origin survives it.
  assert.equal(registry.record('s-origin', 'qq'), true);
  assert.deepEqual(registry.originOf('s-origin'), {
    channel: 'qq', botId: 'bot_feishu', conversationKey: 'p2p:ou_user',
  });
  // Recording a new origin replaces the previous one (upsert).
  assert.equal(registry.record('s-origin', 'qq', { botId: 'bot_qq', conversationKey: 'c2c:OPENID1' }), true);
  assert.deepEqual(registry.originOf('s-origin'), {
    channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:OPENID1',
  });

  await registry.flush();
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored.sessions['s-origin'].origin, {
    botId: 'bot_qq', conversationKey: 'c2c:OPENID1',
  });

  // A fresh registry reads the origin back from the snapshot.
  const second = createBotSessionRegistry({ file, logger: console });
  assert.deepEqual(second.originOf('s-origin'), {
    channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:OPENID1',
  });
  assert.equal(second.originOf('s-never-recorded'), null);
});

test('originsForBot answers every archived origin of one bot, read-only', async (t) => {
  const file = await tempFile(t);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify({
    version: 1,
    sessions: {
      's-first': { channel: 'feishu', lastSeen: 1_000, origin: { botId: 'bot_feishu', conversationKey: 'p2p:ou_first' } },
      's-other-bot': { channel: 'feishu', lastSeen: 2_000, origin: { botId: 'bot_other', conversationKey: 'p2p:ou_other' } },
      's-no-origin': { channel: 'feishu', lastSeen: 3_000 },
      's-second': { channel: 'feishu', lastSeen: 4_000, origin: { botId: 'bot_feishu', conversationKey: 'group:oc_group' } },
    },
  }), 'utf8');
  const registry = createBotSessionRegistry({ file, logger: console });

  // 事件通知「机器人本体」二级兜底：按 botId 反查这台机器人录过的会话来源。
  assert.deepEqual(registry.originsForBot('bot_feishu'), [
    { channel: 'feishu', conversationKey: 'p2p:ou_first' },
    { channel: 'feishu', conversationKey: 'group:oc_group' },
  ], '按档案顺序返回，别的机器人/没有来源的条目都不算');
  assert.deepEqual(registry.originsForBot('bot_unknown'), []);
  assert.deepEqual(registry.originsForBot(''), []);
  assert.deepEqual(registry.originsForBot(undefined), []);
  // 只读：查完档案文件内容不变，也不会把空结果写成 dirty。
  await registry.flush();
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(stored.sessions).sort(),
    ['s-first', 's-no-origin', 's-other-bot', 's-second']);
});

test('a legacy archive without origin fields reads back with originOf null', async (t) => {
  const file = await tempFile(t);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify({
    version: 1,
    sessions: {
      legacy: { channel: 'feishu', lastSeen: 1_000 },
      mixed: { channel: 'qq', lastSeen: 2_000, origin: { botId: 'bot_qq', conversationKey: 'c2c:OPENID1' } },
      brokenOrigin: { channel: 'qq', lastSeen: 3_000, origin: { botId: 42 } },
    },
  }), 'utf8');
  const registry = createBotSessionRegistry({ file, logger: console });

  assert.equal(registry.channelOf('legacy'), 'feishu');
  assert.equal(registry.originOf('legacy'), null, 'a pre-origin entry has no origin');
  assert.deepEqual(registry.originOf('mixed'), {
    channel: 'qq', botId: 'bot_qq', conversationKey: 'c2c:OPENID1',
  });
  assert.equal(registry.originOf('brokenOrigin'), null, 'an invalid persisted origin is ignored');
  // Re-recording upgrades the legacy entry without corrupting the file.
  assert.equal(registry.record('legacy', 'feishu', { botId: 'bot_feishu', conversationKey: 'p2p:ou_user' }), true);
  await registry.flush();
  const second = createBotSessionRegistry({ file, logger: console });
  assert.deepEqual(second.originOf('legacy'), {
    channel: 'feishu', botId: 'bot_feishu', conversationKey: 'p2p:ou_user',
  });
});

test('invalid origin arguments are refused and leave the plain channel record untouched', async (t) => {
  const file = await tempFile(t);
  const registry = createBotSessionRegistry({ file, logger: console });
  assert.equal(registry.record('s-origin', 'feishu'), true, 'a plain record without origin stays valid');
  const invalid = [
    null,
    'origin',
    42,
    [],
    { botId: '', conversationKey: 'p2p:ou_user' },
    { botId: 'bot_feishu', conversationKey: '' },
    { conversationKey: 'p2p:ou_user' },
    { botId: 'bot_feishu' },
    { botId: 42, conversationKey: 'p2p:ou_user' },
    { botId: 'bot_feishu', conversationKey: 42 },
    { botId: `b${'x'.repeat(128)}`, conversationKey: 'p2p:ou_user' },
    { botId: 'bot_feishu', conversationKey: `p2p:${'k'.repeat(1_024)}` },
  ];
  for (const origin of invalid) {
    assert.equal(registry.record('s-origin', 'feishu', origin), false, `expected refusal for ${JSON.stringify(origin)}`);
  }
  assert.equal(registry.channelOf('s-origin'), 'feishu');
  assert.equal(registry.originOf('s-origin'), null);
  await registry.flush();
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal('origin' in stored.sessions['s-origin'], false);
});

test('the installer archives IM RPC user messages and stops after close', async (t) => {
  const file = await tempFile(t);
  const f = eventFixture();
  const registry = installBotSessionRegistry(f.ctx, { file, logger: console });
  assert.deepEqual(f.effects.map((effect) => typeof effect), ['function']);

  const session = { id: 'web-fork' };
  f.emit('session/event', session, imMessage('feishu'));
  f.emit('session/event', session, imMessage('qq', `qq-steer-${RPC_UUID}`));
  f.emit('session/event', session, {
    type: 'user/message',
    data: { source: { kind: 'assistant', rpcId: `qq-${RPC_UUID}` } },
  });
  f.emit('session/event', session, {
    type: 'assistant/message',
    data: { source: { kind: 'user', rpcId: `qq-${RPC_UUID}` } },
  });
  f.emit('session/event', session, imMessage('qq', 'browser-00000000-0000-4000-8000-000000000000'));
  f.emit('session/event', { sessionId: 'by-sessionid' }, imMessage('telegram'));
  await registry.flush();

  assert.equal(registry.channelOf('web-fork'), 'qq');
  assert.equal(registry.channelOf('by-sessionid'), 'telegram');

  for (const dispose of f.effects) dispose(); // ctx.effect cleanup.
  f.emit('session/event', { id: 'closed' }, imMessage('weixin'));
  await registry.flush();
  assert.equal(registry.channelOf('closed'), null);
  assert.deepEqual(await registry.whenIdle(), undefined);
});

test('registry construction requires a storage path and install requires Host events', async (t) => {
  assert.throws(() => createBotSessionRegistry({}), TypeError);
  assert.throws(() => installBotSessionRegistry({}), TypeError);
});
