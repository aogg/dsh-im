import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createNotificationProviders,
  NOTIFICATION_PROVIDER_EVENTS,
} from '../plugin-src/host/notification-providers.mjs';

const WORKSPACE = '/code/www/my/github/demo';

function provider(overrides = {}) {
  return { id: 'demo-provider', resolve: () => null, ...overrides };
}

test('the registry lists public metadata and never the resolve function', () => {
  const registry = createNotificationProviders();
  const dispose = registry.register(provider({
    events: ['completed', 'failed'],
    workspaces: [WORKSPACE],
    priority: 20,
  }));
  assert.equal(typeof dispose, 'function');
  const listed = registry.list();
  assert.deepEqual(listed, [{
    id: 'demo-provider',
    events: ['completed', 'failed'],
    workspaces: [WORKSPACE],
    priority: 20,
  }]);
  assert.equal(Object.hasOwn(listed[0], 'resolve'), false);
  // Filters are copied out, so a caller cannot mutate the registration.
  listed[0].events.push('crash');
  assert.deepEqual(registry.list()[0].events, ['completed', 'failed']);
  // Defaults: every event, every workspace, priority 100.
  const bare = createNotificationProviders();
  bare.register(provider());
  assert.deepEqual(bare.list(), [{
    id: 'demo-provider', events: null, workspaces: null, priority: 100,
  }]);
});

test('the disposer is idempotent and a duplicate id is rejected', () => {
  const registry = createNotificationProviders();
  const dispose = registry.register(provider());
  assert.equal(registry.has('demo-provider'), true);
  assert.equal(dispose(), true);
  assert.equal(registry.has('demo-provider'), false);
  assert.equal(dispose(), false, 'second dispose is a no-op');
  // A stale disposer must not remove a provider that re-uses the id.
  const first = registry.register(provider());
  first();
  registry.register(provider());
  assert.equal(first(), false, 'stale disposer cannot remove the new registration');
  assert.equal(registry.has('demo-provider'), true);

  assert.throws(() => registry.register(provider()), (error) => {
    assert.match(error.message, /already registered/u);
    assert.equal(error.code, 'notification-provider-exists');
    return true;
  });
});

test('illegal descriptors are rejected with a TypeError', () => {
  const registry = createNotificationProviders();
  const rejects = [
    [null, /must be an object/u],
    [[], /must be an object/u],
    [provider({ id: 'Bad' }), /id must match/u],
    [provider({ id: 'a' }), /id must match/u],
    [provider({ id: 'x'.repeat(33) }), /id must match/u],
    [provider({ resolve: undefined }), /resolve\(\) function/u],
    [provider({ events: [] }), /events must be a non-empty array/u],
    [provider({ events: 'completed' }), /events must be a non-empty array/u],
    [provider({ events: ['completed', 'done'] }), /unknown event: done/u],
    [provider({ workspaces: [] }), /workspaces must be a non-empty array/u],
    [provider({ workspaces: ['relative/path'] }), /workspaces must contain absolute paths/u],
    [provider({ workspaces: [''] }), /workspaces must contain absolute paths/u],
    [provider({ priority: Number.NaN }), /priority must be a finite number/u],
    [provider({ priority: '20' }), /priority must be a finite number/u],
  ];
  for (const [descriptor, pattern] of rejects) {
    assert.throws(() => registry.register(descriptor), pattern);
  }
  assert.deepEqual(registry.list(), [], 'a rejected descriptor is never registered');
});

test('unknown descriptor fields are ignored, ssh:// workspace prefixes are accepted', () => {
  const registry = createNotificationProviders();
  registry.register(provider({
    workspaces: ['ssh://win/D:/code/www'],
    extraField: 'ignored',
    resolve: () => null,
  }));
  assert.deepEqual(registry.list(), [{
    id: 'demo-provider',
    events: null,
    workspaces: ['ssh://win/D:/code/www'],
    priority: 100,
  }]);
});

test('events and workspaces narrow which providers run', () => {
  const registry = createNotificationProviders();
  registry.register(provider({ id: 'all-events' }));
  registry.register(provider({ id: 'failed-only', events: ['failed'] }));
  registry.register(provider({ id: 'this-tree', workspaces: [WORKSPACE] }));
  registry.register(provider({ id: 'other-tree', workspaces: ['/code/www/other'] }));

  const ids = (event, workspace) => registry.resolveProviders({ event, workspace })
    .map((match) => match.id);
  assert.deepEqual(ids('completed', WORKSPACE), ['all-events', 'this-tree']);
  assert.deepEqual(ids('failed', `${WORKSPACE}/nested`), ['all-events', 'failed-only', 'this-tree']);
  assert.deepEqual(ids('timeout', '/code/www/other/repo'), ['all-events', 'other-tree']);
  // A folder prefix does not cover a sibling with the same leading characters.
  assert.deepEqual(ids('completed', '/code/www/my/github/demo-second'), ['all-events']);
  // Host-level notifications carry no workspace, so a header-level provider
  // that declared workspaces never matches one.
  assert.deepEqual(ids('startup', null), ['all-events']);
  assert.deepEqual(ids('crash', undefined), ['all-events']);
});

test('priority orders providers and equal priorities keep registration order', () => {
  const registry = createNotificationProviders();
  registry.register(provider({ id: 'slow-tail', priority: 300 }));
  registry.register(provider({ id: 'first-a', priority: 10 }));
  registry.register(provider({ id: 'first-b', priority: 10 }));
  registry.register(provider({ id: 'default-priority' }));
  registry.register(provider({ id: 'middle', priority: 50 }));
  assert.deepEqual(
    registry.resolveProviders({ event: 'completed', workspace: WORKSPACE }).map((match) => match.id),
    ['first-a', 'first-b', 'middle', 'default-priority', 'slow-tail'],
  );
});

test('the registry exposes the live resolve of matching providers', () => {
  const registry = createNotificationProviders();
  const resolve = () => ({ text: 'from-provider' });
  registry.register(provider({ resolve }));
  const [match] = registry.resolveProviders({ event: 'completed', workspace: WORKSPACE });
  assert.equal(match.resolve, resolve, 'the pipeline needs the real function');
  assert.equal(match.id, 'demo-provider');
  assert.deepEqual(NOTIFICATION_PROVIDER_EVENTS, [
    'completed', 'failed', 'timeout', 'startup', 'shutdown', 'crash',
  ]);
});
