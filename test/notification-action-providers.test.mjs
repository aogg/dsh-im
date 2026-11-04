import assert from 'node:assert/strict';
import test from 'node:test';

import { createNotificationActionProviders } from '../plugin-src/host/notification-action-providers.mjs';

/** The smallest provider that passes validation. */
function provider(id, overrides = {}) {
  return { id, handle: async () => ({ ok: true }), ...overrides };
}

function rejectsWith(message) {
  return (error) => {
    assert.match(error?.message ?? '', message);
    return true;
  };
}

test('a provider registers, appears in the public list and unregisters through its disposer', () => {
  const registry = createNotificationActionProviders();
  const resolve = async () => [];
  const handle = async () => ({ ok: true, text: '已重新排队' });
  const dispose = registry.register(provider('ci-pipeline', {
    resolve, handle, events: ['completed', 'failed'],
  }));

  assert.equal(registry.has('ci-pipeline'), true);
  assert.equal(registry.get('ci-pipeline')?.handle, handle);

  // list() is public metadata only: never the callbacks themselves.
  const listed = registry.list();
  assert.deepEqual(listed, [{
    id: 'ci-pipeline',
    events: ['completed', 'failed'],
    workspaces: null,
    priority: 100,
  }]);
  for (const entry of listed) {
    assert.equal(Object.hasOwn(entry, 'handle'), false);
    assert.equal(Object.hasOwn(entry, 'resolve'), false);
  }
  // The list copies its arrays so a caller cannot mutate the registration.
  listed[0].events.push('crash');
  assert.deepEqual(registry.list()[0].events, ['completed', 'failed']);

  assert.equal(dispose(), true);
  assert.equal(registry.has('ci-pipeline'), false);
  assert.equal(registry.get('ci-pipeline'), null);
  assert.deepEqual(registry.list(), []);
});

test('the disposer is idempotent and cannot remove a re-registered provider', () => {
  const registry = createNotificationActionProviders();
  const first = registry.register(provider('ci-pipeline'));
  assert.equal(first(), true);
  assert.equal(first(), false, 'a second dispose is a no-op');

  const second = registry.register(provider('ci-pipeline'));
  assert.equal(first(), false, 'a stale disposer must not unregister the new provider');
  assert.equal(registry.has('ci-pipeline'), true);
  assert.equal(second(), true);
});

test('a duplicate provider id is refused instead of silently replaced', () => {
  const registry = createNotificationActionProviders();
  registry.register(provider('ci-pipeline'));
  assert.throws(
    () => registry.register(provider('ci-pipeline')),
    (error) => {
      assert.equal(error.code, 'action-provider-exists');
      assert.match(error.message, /already registered/u);
      return true;
    },
  );
  assert.equal(registry.list().length, 1);
});

test('registration validates ids, callbacks and filter shapes before storing anything', () => {
  const registry = createNotificationActionProviders();
  const invalid = [
    [null, /must be an object/u],
    [[], /must be an object/u],
    ['ci-pipeline', /must be an object/u],
    [{ id: 'CI', handle: async () => {} }, /id must match/u],
    [{ id: 'c', handle: async () => {} }, /id must match/u],
    [{ id: 'a'.repeat(33), handle: async () => {} }, /id must match/u],
    [{ id: 'ci_pipeline', handle: async () => {} }, /id must match/u],
    [{ id: 'ci-pipeline' }, /handle\(\) function/u],
    [{ id: 'ci-pipeline', handle: 'run' }, /handle\(\) function/u],
    [provider('ci-pipeline', { resolve: 'soon' }), /resolve must be a function/u],
    [provider('ci-pipeline', { events: [] }), /events must be a non-empty array/u],
    [provider('ci-pipeline', { events: 'completed' }), /events must be a non-empty array/u],
    [provider('ci-pipeline', { events: ['done'] }), /unknown event/u],
    [provider('ci-pipeline', { workspaces: '/code/www/a' }), /workspaces must be an array/u],
    [provider('ci-pipeline', { workspaces: [''] }), /non-empty paths/u],
    [provider('ci-pipeline', { workspaces: [7] }), /non-empty paths/u],
    [provider('ci-pipeline', { priority: 'high' }), /priority must be a finite number/u],
    [provider('ci-pipeline', { priority: Number.POSITIVE_INFINITY }), /priority must be a finite number/u],
  ];
  for (const [candidate, message] of invalid) {
    assert.throws(() => registry.register(candidate), rejectsWith(message));
  }
  assert.deepEqual(registry.list(), [], 'a refused provider must not be half-registered');
});

test('resolveProviders narrows by event and workspace, in ascending priority order', () => {
  const registry = createNotificationActionProviders();
  registry.register(provider('any', { priority: 100 }));
  registry.register(provider('failed-only', { events: ['failed'], priority: 50 }));
  registry.register(provider('workspace-a', { workspaces: ['/code/www/a'], priority: 10 }));
  registry.register(provider('workspace-remote', { workspaces: ['ssh://host/code/www'], priority: 30 }));

  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/code/www/a' }).map((entry) => entry.id),
    ['workspace-a', 'any'],
    'failed-only is filtered by event; priorities sort ascending',
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'failed', workspace: '/code/www/a' }).map((entry) => entry.id),
    ['workspace-a', 'failed-only', 'any'],
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'startup', workspace: '/code/www/a' }).map((entry) => entry.id),
    ['workspace-a', 'any'],
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/code/www/b' }).map((entry) => entry.id),
    ['any'],
    'a workspace binding does not leak to a sibling path',
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/code/www/a/nested' }).map((entry) => entry.id),
    ['workspace-a', 'any'],
    'a workspace binding covers its descendants',
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: 'ssh://host/code/www/repo' }).map((entry) => entry.id),
    ['workspace-remote', 'any'],
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'shutdown', workspace: '/code/www/a' }).map((entry) => entry.id),
    ['workspace-a', 'any'],
    'the registry does not know which events skip collection; that is the caller’s rule',
  );
});

test('resolveProviders keeps registration order for equal priorities and ignores channels', () => {
  const registry = createNotificationActionProviders();
  registry.register(provider('first'));
  registry.register(provider('second'));
  registry.register(provider('third', { priority: 5 }));

  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/w', channels: ['telegram'] }).map((entry) => entry.id),
    ['third', 'first', 'second'],
  );
  // `channels` is context for the resolve() call, not a registry-side filter.
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/w', channels: [] }).map((entry) => entry.id),
    ['third', 'first', 'second'],
  );
  // Missing filters match every provider.
  assert.deepEqual(registry.resolveProviders().map((entry) => entry.id), ['third', 'first', 'second']);
  // A workspace-filtered provider matches only a supplied workspace. `null` is
  // supplied (a notice without a workspace) and therefore matches nothing.
  registry.register(provider('pinned', { workspaces: ['/w'] }));
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: null }).map((entry) => entry.id),
    ['third', 'first', 'second'],
  );
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: '/w' }).map((entry) => entry.id),
    ['third', 'first', 'second', 'pinned'],
  );
});

test('a provider without a resolve function stays registered but never collects buttons', () => {
  const registry = createNotificationActionProviders();
  registry.register(provider('handle-only'));
  const [entry] = registry.resolveProviders({ event: 'completed', workspace: '/w' });
  assert.equal(entry.id, 'handle-only');
  assert.equal(entry.resolve, null);
});
