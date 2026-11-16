import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../../../src/channels/feishu/state-store.mjs';

test('StateStore persists sessions and dedupe ids', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-'));
  const path = join(dir, 'state.json');
  const first = await new StateStore(path).load();
  await first.setSession('group:one', 'session-one');
  await first.markSeen('message-one');

  const second = await new StateStore(path).load();
  assert.equal(second.sessionFor('group:one'), 'session-one');
  assert.equal(second.hasSeen('message-one'), true);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 1);
});

test('StateStore resumes writes after a rename failure and persists queued changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const backup = join(dir, 'state.backup.json');
  const store = await new StateStore(path).load();
  await store.setSession('group:one', 'session-before');

  // A directory at the destination makes rename fail on every supported OS.
  await rename(path, backup);
  await mkdir(path);
  await assert.rejects(store.markSeen('message-failed'), (error) => error.syscall === 'rename');
  assert.deepEqual(JSON.parse(await readFile(backup, 'utf8')).seenMessageIds, []);
  assert.deepEqual(JSON.parse(await readFile(`${path}.tmp`, 'utf8')).seenMessageIds, ['message-failed']);

  await rm(path, { recursive: true });
  await rename(backup, path);
  // Reuse the same instance: recovery must not depend on a bot restart.
  await Promise.all([
    store.markSeen('message-after'),
    store.setSession('group:one', 'session-after'),
    store.markSeen('message-last'),
  ]);

  const reloaded = await new StateStore(path).load();
  assert.equal(reloaded.sessionFor('group:one'), 'session-after');
  assert.deepEqual(reloaded.snapshot().seenMessageIds, [
    'message-failed', 'message-after', 'message-last',
  ]);
});

test('StateStore persists managed-topic roots (thread_id → root message)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-topics-'));
  const path = join(dir, 'state.json');
  const first = await new StateStore(path).load();
  assert.equal(first.topicRootFor('omt_missing'), null);
  await first.setTopic('omt_created', { rootMessageId: 'om_root', chatId: 'oc_group' });
  assert.deepEqual(first.topicRootFor('omt_created'), { rootMessageId: 'om_root', chatId: 'oc_group' });
  await first.setTopic('omt_second', { rootMessageId: 'om_root2', chatId: 'oc_group' });

  const second = await new StateStore(path).load();
  assert.deepEqual(second.topicRootFor('omt_created'), { rootMessageId: 'om_root', chatId: 'oc_group' });
  assert.deepEqual(second.topicRootFor('omt_second'), { rootMessageId: 'om_root2', chatId: 'oc_group' });
  assert.equal(second.topicRootFor('omt_missing'), null);
});

test('StateStore loads legacy documents without a topics field', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-legacy-'));
  const path = join(dir, 'state.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, JSON.stringify({ version: 1, sessions: {}, seenMessageIds: [], watches: {} }), 'utf8');
  const store = await new StateStore(path).load();
  assert.equal(store.topicRootFor('omt_anything'), null);
  await store.setTopic('omt_created', { rootMessageId: 'om_root', chatId: 'oc_group' });
  assert.deepEqual(store.topicRootFor('omt_created'), { rootMessageId: 'om_root', chatId: 'oc_group' });
});

test('separate bot StateStores isolate identical conversations and message ids', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-bots-'));
  const alpha = await new StateStore(join(dir, 'bot-alpha', 'state.json')).load();
  const beta = await new StateStore(join(dir, 'bot-beta', 'state.json')).load();

  await alpha.setSession('p2p:ou_same', 'session-alpha');
  await beta.setSession('p2p:ou_same', 'session-beta');
  await alpha.markSeen('om_same');

  assert.equal(alpha.sessionFor('p2p:ou_same'), 'session-alpha');
  assert.equal(beta.sessionFor('p2p:ou_same'), 'session-beta');
  assert.equal(alpha.hasSeen('om_same'), true);
  assert.equal(beta.hasSeen('om_same'), false);
});

test('StateStore persists deferred delivery entries (round-trip and filters)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-deferred-'));
  const path = join(dir, 'state.json');
  const store = await new StateStore(path).load();

  await store.putDeferred({
    id: 'k s1 3', key: 'k', chatId: 'oc', replyToMessageId: null, sessionId: 's1',
    turn: 3, afterSeq: 5, lastSeenEndSeq: -1, attempts: 0, status: 'pending', createdAt: 1,
  });
  await store.putDeferred({
    id: 'k s2 any', key: 'k', chatId: 'oc', replyToMessageId: null, sessionId: 's2',
    turn: null, afterSeq: -1, lastSeenEndSeq: -1, attempts: 0, status: 'pending', createdAt: 2,
  });

  assert.equal(store.deferredEntries().length, 2);

  const patched = await store.patchDeferred('k s1 3', { lastSeenEndSeq: 9 });
  assert.equal(patched.lastSeenEndSeq, 9);
  assert.equal(store.deferredEntries()[0].lastSeenEndSeq, 9);

  await store.removeDeferred('k s1 3');
  assert.deepEqual(store.deferredEntries().map((entry) => entry.sessionId), ['s2']);

  const reopened = await new StateStore(path).load();
  assert.deepEqual(reopened.deferredEntries().map((entry) => entry.id), ['k s2 any']);
});

test('StateStore rejects malformed deferred entries and unknown patches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-deferred-bad-'));
  const store = await new StateStore(join(dir, 'state.json')).load();
  await assert.rejects(() => store.putDeferred({ id: 'x', key: 'k' }), TypeError);
  assert.equal(await store.patchDeferred('missing id', { attempts: 1 }), null);
});

test('StateStore loads legacy documents without a deferred field', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-deferred-legacy-'));
  const path = join(dir, 'state.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, JSON.stringify({ version: 1, sessions: {}, seenMessageIds: [], watches: {} }), 'utf8');
  const store = await new StateStore(path).load();
  assert.deepEqual(store.deferredEntries(), []);
});

test('StateStore stages /new titles at the chat level and survives a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-pending-title-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = await new StateStore(path).load();

  await store.setPendingSessionTitle('group:oc_x:managed:om_1', 'zd');
  // The next message may resolve to a different message root, a thread or the
  // chat itself: every one of them reads the chat-level title.
  assert.equal(store.pendingSessionTitle('group:oc_x:managed:om_2'), 'zd');
  assert.equal(store.pendingSessionTitle('group:oc_x:thread:omt_y'), 'zd');
  assert.equal(store.pendingSessionTitle('group:oc_x'), 'zd');
  assert.equal(store.pendingSessionTitle('group:oc_other'), null, 'another chat must not read it');
  assert.equal(store.pendingSessionTitle('p2p:ou_a'), null);

  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(persisted.pendingSessionTitles['group:oc_x'], 'zd', 'stored under the chat-level key');

  const reloaded = await new StateStore(path).load();
  assert.equal(reloaded.pendingSessionTitle('group:oc_x:managed:om_2'), 'zd');
  assert.equal(reloaded.pendingSessionTitle('group:oc_x'), 'zd');
  assert.equal(reloaded.pendingSessionTitle('group:oc_other'), null);
});

test('StateStore ignores malformed persisted pending titles', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-pending-title-bad-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  await writeFile(path, JSON.stringify({
    version: 1,
    sessions: {},
    seenMessageIds: [],
    watches: {},
    pendingSessionTitles: {
      'group:oc_number': 42,
      'group:oc_empty': '',
      'group:oc_null': null,
      'group:oc_object': { title: 'zd' },
      'group:oc_array': ['zd'],
      'group:oc_boolean': true,
    },
  }), 'utf8');

  const store = await new StateStore(path).load();
  for (const key of [
    'group:oc_number', 'group:oc_empty', 'group:oc_null',
    'group:oc_object', 'group:oc_array', 'group:oc_boolean',
  ]) {
    assert.equal(store.pendingSessionTitle(key), null, key);
  }

  // A non-object map is equally harmless: loading must not throw or inject it.
  await writeFile(path, JSON.stringify({ version: 1, pendingSessionTitles: ['zd'] }), 'utf8');
  const arrayStore = await new StateStore(path).load();
  assert.equal(arrayStore.pendingSessionTitle('group:oc_x'), null);
});

test('StateStore clearPendingSessionTitle clears the chat-level title from any key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-pending-title-clear-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = await new StateStore(path).load();
  await store.setPendingSessionTitle('group:oc_x:managed:om_1', 'zd');

  await store.clearPendingSessionTitle('group:oc_x:thread:omt_9');
  assert.equal(store.pendingSessionTitle('group:oc_x:managed:om_1'), null);
  assert.equal(store.pendingSessionTitle('group:oc_x:managed:om_2'), null);
  assert.equal(store.pendingSessionTitle('group:oc_x'), null);

  const reloaded = await new StateStore(path).load();
  assert.equal(reloaded.pendingSessionTitle('group:oc_x'), null, 'the clear is persisted');

  // Clearing a conversation that staged nothing is a harmless no-op.
  await reloaded.clearPendingSessionTitle('group:oc_y');
  await assert.rejects(() => reloaded.setPendingSessionTitle('group:oc_y', ''), TypeError);
});

const fullCardRoute = {
  key: 'p2p:ou_owner',
  chatId: 'oc_chat',
  conversationType: 'direct',
  conversationWorkspace: '/work/a',
  menuContext: null,
  sessionWorkspace: '/work/a/s1',
  sessionPage: 2,
  modelOffset: 7,
  presetPage: 1,
  workspacePage: 3,
  runningPage: 4,
  sessionLimit: 10,
};

test('StateStore persists card routes through a restart (round trip)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-card-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = await new StateStore(path).load();
  await store.rememberCardRoute('om_menu', fullCardRoute);

  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(persisted.cardRoutes.om_menu, fullCardRoute, 'the whitelist shape lands on disk');

  const reloaded = await new StateStore(path).load();
  assert.deepEqual(reloaded.cardRouteEntries(), [['om_menu', fullCardRoute]]);

  // Overwriting an id replaces its route instead of duplicating it.
  await reloaded.rememberCardRoute('om_menu', { ...fullCardRoute, sessionPage: 5 });
  assert.equal(reloaded.cardRouteEntries().length, 1);
  assert.equal(reloaded.cardRouteEntries()[0][1].sessionPage, 5);

  // The whitelist drops unknown fields instead of persisting them.
  await reloaded.rememberCardRoute('om_extra', { ...fullCardRoute, hijacked: 'nope' });
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(Object.keys(stored.cardRoutes.om_extra).sort(), Object.keys(fullCardRoute).sort());
  assert.equal('hijacked' in stored.cardRoutes.om_extra, false);
});

test('StateStore rejects malformed rememberCardRoute input', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-card-routes-bad-'));
  const store = await new StateStore(join(dir, 'state.json')).load();
  await assert.rejects(() => store.rememberCardRoute('', fullCardRoute), TypeError);
  await assert.rejects(() => store.rememberCardRoute('om_x', null), TypeError);
  await assert.rejects(() => store.rememberCardRoute('om_x', { key: 'p2p:ou' }), TypeError);
  await assert.rejects(() => store.rememberCardRoute('om_x', { chatId: 'oc' }), TypeError);
  await assert.rejects(() => store.rememberCardRoute('om_x', { ...fullCardRoute, chatId: '' }), TypeError);
  assert.deepEqual(store.cardRouteEntries(), []);
});

test('StateStore load normalizes card routes: whitelist fields, defaults, invalid entries dropped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-card-routes-load-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  await writeFile(path, JSON.stringify({
    version: 1,
    sessions: {},
    seenMessageIds: [],
    watches: {},
    cardRoutes: {
      om_bad_key: { ...fullCardRoute, key: 42 },
      om_missing_key: { chatId: 'oc_chat' },
      om_empty_chat: { ...fullCardRoute, chatId: '' },
      om_not_object: 'om_card',
      om_defaults: { key: 'group:oc_g', chatId: 'oc_g', sessionPage: -3, modelOffset: 'x', sessionLimit: 0 },
      // 方向字段只接受 direct/group：手改成别的值一律当未知，不当成某个方向。
      om_bad_direction: { ...fullCardRoute, conversationType: 'channel' },
      om_good: fullCardRoute,
    },
  }), 'utf8');

  const store = await new StateStore(path).load();
  const entries = Object.fromEntries(store.cardRouteEntries());
  assert.deepEqual(Object.keys(entries).sort(), ['om_bad_direction', 'om_defaults', 'om_good'],
    'invalid entries drop entirely');
  assert.equal(entries.om_bad_direction.conversationType, null, 'an unknown direction literal is dropped to null');
  assert.deepEqual(entries.om_defaults, {
    key: 'group:oc_g',
    chatId: 'oc_g',
    // 缺失/非法方向一律归为未知（null），由访问策略按未知方向规则判定。
    conversationType: null,
    conversationWorkspace: null,
    menuContext: null,
    sessionWorkspace: null,
    sessionPage: 0,
    modelOffset: null,
    presetPage: 0,
    workspacePage: 0,
    runningPage: null,
    sessionLimit: null,
  }, 'page/offset fields fall back to their in-Bridge defaults');

  // A non-object map is equally harmless: loading must not throw or inject it.
  await writeFile(path, JSON.stringify({ version: 1, cardRoutes: ['om_card'] }), 'utf8');
  const arrayStore = await new StateStore(path).load();
  assert.deepEqual(arrayStore.cardRouteEntries(), []);
});

test('StateStore caps card routes at 200, evicting the least recently used', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-card-routes-cap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');

  // Loading a bloated file keeps only the last 200 (insertion order).
  const bloated = Object.fromEntries(
    Array.from({ length: 205 }, (_, index) => [`om_old_${index}`, fullCardRoute]),
  );
  await writeFile(path, JSON.stringify({ version: 1, sessions: {}, cardRoutes: bloated }), 'utf8');
  let store = await new StateStore(path).load();
  assert.equal(store.cardRouteEntries().length, 200);
  assert.equal(Object.fromEntries(store.cardRouteEntries()).om_old_0, undefined);
  assert.ok(Object.fromEntries(store.cardRouteEntries()).om_old_204);

  // Remembering past the cap evicts the oldest; re-remembering refreshes LRU order.
  store = await new StateStore(path).load();
  for (let index = 0; index < 199; index += 1) {
    await store.rememberCardRoute(`om_new_${index}`, fullCardRoute);
  }
  assert.equal(store.cardRouteEntries().length, 200, 'the cap holds while old entries drain out');
  await store.rememberCardRoute('om_old_5', fullCardRoute);
  await store.rememberCardRoute('om_brand_new', fullCardRoute);
  const ids = store.cardRouteEntries().map(([messageId]) => messageId);
  assert.equal(ids.length, 200);
  assert.ok(ids.includes('om_old_5'), 'the refreshed entry survives the eviction');
  assert.equal(ids.includes('om_old_204'), false, 're-remembering om_old_5 pushed om_old_204 into the eviction slot');
  assert.equal(ids.at(-1), 'om_brand_new');

  const reloaded = await new StateStore(path).load();
  assert.equal(reloaded.cardRouteEntries().length, 200, 'the cap is enforced on disk too');
});

test('StateStore dropCardRoute removes persisted routes and ignores unknown ids', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feishu-state-card-routes-drop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = await new StateStore(path).load();
  await store.rememberCardRoute('om_menu', fullCardRoute);

  await store.dropCardRoute('om_missing');
  assert.equal(store.cardRouteEntries().length, 1, 'a missing id is a resolved no-op');
  await store.dropCardRoute(undefined);
  assert.equal(store.cardRouteEntries().length, 1);

  await store.dropCardRoute('om_menu');
  assert.deepEqual(store.cardRouteEntries(), []);
  const reloaded = await new StateStore(path).load();
  assert.deepEqual(reloaded.cardRouteEntries(), [], 'the drop is persisted');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).cardRoutes, {}, 'the map persists empty');
});

