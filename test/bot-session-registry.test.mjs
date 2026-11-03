import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

  const corrupt = createBotSessionRegistry({ file: join(dir, 'broken.json'), logger });
  await writeFile(join(dir, 'broken.json'), '{not json', 'utf8');
  assert.equal(corrupt.channelOf('any'), null);
  assert.equal(warnings.length, 1);

  warnings.length = 0;
  const alien = createBotSessionRegistry({ file: join(dir, 'alien.json'), logger });
  await writeFile(join(dir, 'alien.json'), JSON.stringify({ version: 9, sessions: {} }), 'utf8');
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
