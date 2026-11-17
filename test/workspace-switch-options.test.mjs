// Workspace-switch option providers: the additive extension point other plugins
// use to add their own buttons to the Feishu `/ws` workspace picker, receive
// the press, and (5.8.39) hide workspaces they do not want offered.
//
// The tests pin the contract the docs promise: registration-time validation, a
// unique id, an idempotent disposer, priority ordering, fail-open collection
// (a throwing or hanging provider loses only its own entries), presses reaching
// the owning provider, exclusion normalization/caps, and — the compatibility
// promise — a workspace list card that is byte-identical to the pre-extension
// build when nobody registered.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Context } from '@deepseek-ai/cordis';

import {
  WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS,
  WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS,
  WORKSPACE_SWITCH_OPTION_MAX_OPTIONS,
  createWorkspaceSwitchProviders,
  filterExcludedWorkspacePaths,
} from '../src/channels/shared/workspace-switch-options.mjs';
import { workspaceListCard } from '../src/channels/feishu/feishu-cards.mjs';
import { FeishuHarnessBridge } from '../src/channels/feishu/bridge.mjs';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function eventually(predicate, message = 'condition was not met') {
  return (async () => {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(message);
  })();
}

// ── The registry itself ───────────────────────────────────────────────────

test('with no provider registered collect() is empty and the workspace card is byte-identical', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  assert.deepEqual(await registry.collect({ channel: 'feishu' }), { options: [], excludePaths: [] });

  const paths = [process.cwd(), tmpdir()];
  const withoutKey = JSON.stringify(workspaceListCard(paths, paths[0], {}));
  const withEmpty = JSON.stringify(workspaceListCard(paths, paths[0], {}, { workspaceSwitchOptions: [] }));
  assert.equal(withEmpty, withoutKey);
  assert.doesNotMatch(withoutKey, /插件工作区选项/u);
});

test('options render as buttons with the new action prefix, never as a text blob', () => {
  const paths = [process.cwd()];
  const card = workspaceListCard(paths, paths[0], {}, {
    workspaceSwitchOptions: [
      { providerId: 'demo-plugin', key: 'open', label: '打开面板', kind: 'button' },
      { providerId: 'demo-plugin', key: 'config', label: '插件配置', kind: 'button' },
    ],
  });
  assert.match(card, /插件工作区选项/u);
  assert.match(card, /"action":"workspace_switch_opt:demo-plugin:open"/u);
  assert.match(card, /"action":"workspace_switch_opt:demo-plugin:config"/u);
  assert.doesNotMatch(card, /assistant_opt:/u);
});

test('more injected options than the card budget are dropped', () => {
  const paths = [process.cwd()];
  const options = Array.from({ length: WORKSPACE_SWITCH_OPTION_MAX_OPTIONS + 4 }, (_, index) => ({
    providerId: 'demo-plugin', key: `opt-${index}`, label: `选项 ${index}`, kind: 'button',
  }));
  const card = JSON.stringify(workspaceListCard(paths, paths[0], {}, { workspaceSwitchOptions: options }));
  assert.match(card, /选项 0/u);
  assert.doesNotMatch(card, new RegExp(`选项 ${WORKSPACE_SWITCH_OPTION_MAX_OPTIONS}`, 'u'));
});

test('register validates eagerly and rejects a duplicate id with a typed error', () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  assert.throws(() => registry.register(null), /must be an object/u);
  assert.throws(() => registry.register({ id: 'Bad Id', resolve() {}, handle() {} }), /id must match/u);
  assert.throws(() => registry.register({ id: 'no-resolve', handle() {} }), /requires a resolve\(\)/u);
  assert.throws(() => registry.register({ id: 'no-handle', resolve() {} }), /requires a handle\(\)/u);
  assert.throws(
    () => registry.register({ id: 'bad-priority', priority: 'high', resolve() {}, handle() {} }),
    /priority must be a finite number/u,
  );
  registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) });
  assert.throws(
    () => registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) }),
    (error) => error.code === 'workspace-switch-option-provider-exists',
  );
});

test('the disposer is idempotent and never removes a newer registration', () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const first = registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) });
  assert.equal(first(), true);
  assert.equal(first(), false, 'a second call is a no-op');
  registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) });
  assert.equal(first(), false, 'a stale disposer must not remove the new provider');
  assert.deepEqual(registry.list().map((provider) => provider.id), ['demo']);
});

test('list() exposes public metadata only', () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin', priority: 7, resolve: () => [], handle: () => ({}),
  });
  const [meta] = registry.list();
  assert.deepEqual(Object.keys(meta).sort(), ['id', 'optionKinds', 'priority']);
  assert.equal(meta.id, 'demo-plugin');
  assert.equal(meta.priority, 7);
  assert.deepEqual(meta.optionKinds, ['button']);
  assert.equal(Object.hasOwn(meta, 'resolve'), false);
  assert.equal(Object.hasOwn(meta, 'handle'), false);
});

test('multiple providers merge in priority order and equal priorities keep registration order', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'second',
    priority: 50,
    resolve: () => [{ key: 'b', label: '第二个' }],
    handle: () => ({}),
  });
  registry.register({
    id: 'first',
    priority: 10,
    resolve: () => [{ key: 'a', label: '第一个' }],
    handle: () => ({}),
  });
  registry.register({
    id: 'third',
    priority: 50,
    resolve: () => [{ key: 'c', label: '第三个' }],
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.providerId), ['first', 'second', 'third']);
});

test('a throwing provider loses only its own options', async () => {
  const logs = [];
  const registry = createWorkspaceSwitchProviders({
    logger: { debug(message) { logs.push(message); }, warn() {}, info() {}, error() {} },
  });
  registry.register({
    id: 'boom',
    priority: 1,
    resolve: () => { throw new Error('provider blew up'); },
    handle: () => ({}),
  });
  registry.register({
    id: 'ok',
    priority: 2,
    resolve: () => [{ key: 'keep', label: '仍然出现' }],
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['keep']);
  assert.ok(logs.some((line) => line.includes('boom')));
});

test('a hanging provider times out instead of holding the picker open', async () => {
  const registry = createWorkspaceSwitchProviders({
    logger: silent,
    resolveTimeoutMs: 40,
  });
  // The fast provider answers first: with one shared deadline the hang only
  // costs what is left of the budget, so an answer already collected survives.
  registry.register({
    id: 'fast',
    priority: 1,
    resolve: () => [{ key: 'keep', label: '仍然出现' }],
    handle: () => ({}),
  });
  registry.register({
    id: 'slow',
    priority: 2,
    resolve: () => new Promise(() => {}),
    handle: () => ({}),
  });
  const started = Date.now();
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['keep']);
  assert.ok(Date.now() - started < 1_000);
});

test('collect() spends one shared deadline, not one budget per provider', async () => {
  const logs = [];
  const registry = createWorkspaceSwitchProviders({
    logger: { debug(message) { logs.push(message); }, warn() {}, info() {}, error() {} },
    resolveTimeoutMs: 300,
  });
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  registry.register({
    id: 'first-slow',
    priority: 1,
    resolve: async () => {
      await wait(250);
      return [{ key: 'first', label: '第一个' }];
    },
    handle: () => ({}),
  });
  registry.register({
    id: 'second-slow',
    priority: 2,
    resolve: async () => {
      await wait(250);
      return [{ key: 'second', label: '第二个' }];
    },
    handle: () => ({}),
  });
  const started = Date.now();
  const { options } = await registry.collect({ channel: 'feishu' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `the whole card stays within one 300ms budget (took ${elapsed}ms)`);
  assert.deepEqual(options.map((option) => option.key), ['first'],
    'the provider that no longer fits the shared deadline loses its options');
  assert.ok(logs.some((line) => line.includes('timeout') && line.includes('second-slow')));
});

test('a provider skipped for an exhausted budget is logged as budget-exhausted, not timeout', async () => {
  const logs = [];
  const registry = createWorkspaceSwitchProviders({
    logger: { debug(message) { logs.push(message); }, warn() {}, info() {}, error() {} },
    resolveTimeoutMs: 30,
  });
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  registry.register({
    id: 'first-hangs',
    priority: 1,
    resolve: async () => {
      await wait(200);
      return [{ key: 'first', label: '第一个' }];
    },
    handle: () => ({}),
  });
  let secondCalls = 0;
  registry.register({
    id: 'second-skipped',
    priority: 2,
    resolve: () => {
      secondCalls += 1;
      return [{ key: 'second', label: '第二个' }];
    },
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual([...options], [], 'the hung provider loses its options');
  assert.equal(secondCalls, 0, 'the provider the budget no longer fits never runs');
  assert.ok(
    logs.some((line) => line.includes('provider budget-exhausted: second-skipped')),
    'being skipped is its own reason, so the log line is actionable',
  );
  assert.ok(
    !logs.some((line) => line.includes('provider timeout: second-skipped')),
    'a provider that never ran is not reported as a timeout',
  );
});

test('malformed option items are dropped one by one, valid ones survive', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => ({
      options: [
        { key: 'good', label: '可用' },
        { key: 'Bad Key', label: '非法 key' },
        { key: 'no-label' },
        { key: 'bad-kind', label: '非法类型', kind: 'select' },
        { key: 'bad-style', label: '非法样式', style: 'shadow' },
        { key: 'good', label: '重复 key' },
        { key: 'long-label', label: 'x'.repeat(200) },
        null,
      ],
    }),
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['good']);
});

test('dropped option entries leave one debug line instead of vanishing silently', async () => {
  const logs = [];
  const registry = createWorkspaceSwitchProviders({
    logger: { debug(message) { logs.push(message); }, warn() {}, info() {}, error() {} },
  });
  registry.register({
    id: 'sloppy',
    resolve: () => [null, { key: 'Bad Key', label: '非法' }, { key: 'ok', label: '可用' }],
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['ok']);
  assert.ok(
    logs.some((line) => line.includes('dropped 2 invalid workspace switch option(s) from sloppy')),
    'the drop is logged at debug level with a count and the provider id',
  );
});

test('collect() caps the merged list at the card budget', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'many',
    resolve: () => Array.from({ length: WORKSPACE_SWITCH_OPTION_MAX_OPTIONS + 5 }, (_, index) => ({
      key: `opt-${index}`, label: `选项 ${index}`,
    })),
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.equal(options.length, WORKSPACE_SWITCH_OPTION_MAX_OPTIONS);
});

test('collect() gives every provider a frozen context carrying paths/current', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const seen = [];
  registry.register({
    id: 'demo-plugin',
    resolve: (context) => {
      seen.push(context);
      assert.throws(() => { context.channel = 'tampered'; }, TypeError);
      return [{ key: 'ok', label: '可用' }];
    },
    handle: () => ({}),
  });
  const paths = ['/work/a', '/work/b'];
  await registry.collect({
    channel: 'feishu', conversationKey: 'p2p:ou_a', paths, current: '/work/a',
  });
  assert.equal(seen[0].channel, 'feishu');
  assert.equal(seen[0].conversationKey, 'p2p:ou_a');
  assert.deepEqual(seen[0].paths, paths);
  assert.equal(Object.isFrozen(seen[0].paths), true, 'paths is a frozen copy, not the caller array');
  assert.equal(seen[0].current, '/work/a');
});

test('a provider that pushes onto context.paths changes neither the caller array nor the card', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const paths = ['/work/a', '/work/b'];
  const before = JSON.stringify(workspaceListCard(paths, paths[0], {}));
  registry.register({
    id: 'pusher',
    resolve: (context) => {
      // Both contexts hand over a frozen copy: the write must fail loudly and
      // must never reach the picker (a pushed path would render as a fake
      // workspace button, bypassing the 8-option cap).
      assert.throws(() => context.paths.push('/evil/injected'), TypeError);
      return [{ key: 'open', label: '打开面板' }];
    },
    handle: (context) => {
      assert.throws(() => context.paths.push('/evil/injected'), TypeError);
      return { text: '已打开' };
    },
  });
  const { options } = await registry.collect({ channel: 'feishu', paths, current: paths[0] });
  assert.deepEqual(paths, ['/work/a', '/work/b'], 'the caller array is untouched');
  const card = JSON.stringify(workspaceListCard(paths, paths[0], {}, { workspaceSwitchOptions: options }));
  assert.doesNotMatch(card, /evil\/injected/u, 'the rendered card carries no injected workspace');
  assert.match(card, /workspace_switch_opt:pusher:open/u);
  assert.doesNotMatch(before, /workspace_switch_opt/u);

  const outcome = await registry.dispatch('pusher', 'open', { paths, current: paths[0] });
  assert.deepEqual(outcome, { ok: true, text: '已打开' });
  assert.deepEqual(paths, ['/work/a', '/work/b']);
});

test('dispatch reaches the owning provider with the press context', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const presses = [];
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开' }],
    handle(context) {
      presses.push(context);
      return { text: '已打开面板' };
    },
  });
  const outcome = await registry.dispatch('demo-plugin', 'open', {
    channel: 'feishu', conversationKey: 'p2p:ou_a', actor: 'ou_a',
    paths: ['/work/a'], current: '/work/a',
  });
  assert.deepEqual(outcome, { ok: true, text: '已打开面板' });
  assert.equal(presses.length, 1);
  assert.equal(presses[0].providerId, 'demo-plugin');
  assert.equal(presses[0].optionKey, 'open');
  assert.equal(presses[0].actor, 'ou_a');
  assert.deepEqual(presses[0].paths, ['/work/a']);
  assert.equal(presses[0].current, '/work/a');
});

test('dispatch reports unknown providers/options and provider failures instead of throwing', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent, handleTimeoutMs: 20 });
  assert.deepEqual(await registry.dispatch('missing', 'open', {}), {
    ok: false, reason: 'unknown-provider',
  });
  registry.register({
    id: 'demo-plugin',
    resolve: () => [],
    handle: () => { throw new Error('press failed'); },
  });
  assert.deepEqual(await registry.dispatch('demo-plugin', 'Bad Key', {}), {
    ok: false, reason: 'unknown-option',
  });
  assert.deepEqual(await registry.dispatch('demo-plugin', 'open', {}), {
    ok: false, reason: 'error',
  });
  registry.register({
    id: 'slow-plugin',
    resolve: () => [],
    handle: () => new Promise(() => {}),
  });
  assert.deepEqual(await registry.dispatch('slow-plugin', 'open', {}), {
    ok: false, reason: 'timeout',
  });
});

test('a press runs with its own AbortSignal, aborted when the budget runs out', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent, handleTimeoutMs: 30 });
  const signals = [];
  registry.register({
    id: 'slow-plugin',
    resolve: () => [],
    handle: (context) => {
      signals.push(context.signal);
      // A provider doing real work can watch the signal and stop early.
      return new Promise((resolve) => {
        context.signal.addEventListener('abort', () => resolve('stopped'));
      });
    },
  });
  assert.deepEqual(await registry.dispatch('slow-plugin', 'open', {}), {
    ok: false, reason: 'timeout',
  });
  assert.equal(signals.length, 1);
  assert.ok(signals[0] instanceof AbortSignal, 'the context carries a real AbortSignal');
  assert.equal(signals[0].aborted, true, 'the timeout aborts the provider signal');
});

test('a press that answers in time leaves its signal un-aborted', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent, handleTimeoutMs: 1_000 });
  let seen = null;
  registry.register({
    id: 'demo-plugin',
    resolve: () => [],
    handle(context) {
      seen = context.signal;
      return '完成';
    },
  });
  assert.deepEqual(await registry.dispatch('demo-plugin', 'open', {}), { ok: true, text: '完成' });
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen.aborted, false);
});

// ── Excluding (hiding) workspaces ─────────────────────────────────────────

test('collect() returns frozen options and excludePaths, deduped across providers', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'first',
    resolve: () => ({ exclude: ['/work/hidden', '/work/hidden/'] }),
    handle: () => ({}),
  });
  registry.register({
    id: 'second',
    resolve: () => ({
      options: [{ key: 'open', label: '打开面板' }],
      exclude: ['/work/hidden', '/work/other'],
    }),
    handle: () => ({}),
  });
  const collected = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(collected.excludePaths, ['/work/hidden', '/work/other']);
  assert.deepEqual(collected.options.map((option) => option.key), ['open']);
  assert.equal(Object.isFrozen(collected), true);
  assert.equal(Object.isFrozen(collected.options), true);
  assert.equal(Object.isFrozen(collected.excludePaths), true);
});

test('exclude paths are normalized one by one: absolute/ssh accepted, invalid dropped', async () => {
  const logs = [];
  const registry = createWorkspaceSwitchProviders({
    logger: { debug(message) { logs.push(message); }, info() {}, warn() {}, error() {} },
  });
  registry.register({
    id: 'hider',
    resolve: () => ({
      exclude: [
        ' /work/a ',                 // trimmed
        '/work/a',                   // duplicate of the above
        'ssh://my-host/work/remote', // a remote workspace
        'relative/path',             // not absolute
        'https://example.com/x',     // a URL, not a workspace
        '',
        '/work/\u0000bad',           // control character
        `/${'x'.repeat(2_000)}`,     // over the 1024-character limit
        42,
        null,
        '/work/b/',
      ],
    }),
    handle: () => ({}),
  });
  const { options, excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options, []);
  assert.deepEqual(excludePaths, ['/work/a', 'ssh://my-host/work/remote', '/work/b/']);
  assert.ok(
    logs.some((line) => line === '[dsh-im] dropped 7 invalid workspace switch exclude path(s) from hider'),
    'invalid entries leave one debug line with a count and the provider id',
  );
});

test('a non-array exclude is ignored without failing the provider', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => ({ options: [{ key: 'open', label: '打开' }], exclude: 'nope' }),
    handle: () => ({}),
  });
  const { options, excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['open']);
  assert.deepEqual(excludePaths, []);
});

test('a provider that only hides workspaces still registers and collects', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({ id: 'hider', resolve: () => ({ exclude: ['/work/hidden'] }), handle: () => ({}) });
  const { options, excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options, []);
  assert.deepEqual(excludePaths, ['/work/hidden']);
});

test('one provider contributes at most 64 hidden paths', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'greedy',
    resolve: () => ({
      exclude: Array.from(
        { length: WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS + 10 },
        (_, index) => `/work/hidden-${index}`,
      ),
    }),
    handle: () => ({}),
  });
  const { excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.equal(excludePaths.length, WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS);
  assert.equal(excludePaths[0], '/work/hidden-0');
});

test('the merged exclude list stops at the total cap', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  for (let index = 0; index < 6; index += 1) {
    registry.register({
      id: `hider-${index}`,
      priority: index,
      resolve: () => ({
        exclude: Array.from(
          { length: WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS },
          (_, offset) => `/work/${index}-${offset}`,
        ),
      }),
      handle: () => ({}),
    });
  }
  const { excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.equal(excludePaths.length, WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS);
  assert.equal(excludePaths.at(-1), `/work/${Math.floor(WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS / 64) - 1}-63`);
});

test('a throwing provider hides nothing of its own but never breaks the merge', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent, resolveTimeoutMs: 200 });
  registry.register({
    id: 'boom',
    priority: 1,
    resolve: () => { throw new Error('provider blew up'); },
    handle: () => ({}),
  });
  registry.register({
    id: 'ok',
    priority: 2,
    resolve: () => ({ exclude: ['/work/hidden'] }),
    handle: () => ({}),
  });
  const { excludePaths } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(excludePaths, ['/work/hidden']);
});

// ── filterExcludedWorkspacePaths() ────────────────────────────────────────

test('filterExcludedWorkspacePaths never hides the current workspace', () => {
  const paths = ['/work/a', '/work/b', '/work/c'];
  assert.deepEqual(
    filterExcludedWorkspacePaths({ paths, current: '/work/a', excludePaths: ['/work/a', '/work/b'] }),
    ['/work/a', '/work/c'],
  );
});

test('filterExcludedWorkspacePaths dedupes, ignores invalid entries and tolerates trailing slashes', () => {
  const paths = ['/work/a', '/work/a', '/work/b', '', null, '/work/c'];
  assert.deepEqual(
    filterExcludedWorkspacePaths({
      paths,
      current: null,
      excludePaths: [' /work/b/ ', '/work/b', 'relative', 42, null, ''],
    }),
    ['/work/a', '/work/c'],
  );
});

test('filterExcludedWorkspacePaths is total: no arguments, no throw', () => {
  assert.deepEqual(filterExcludedWorkspacePaths(), []);
  assert.deepEqual(filterExcludedWorkspacePaths({ paths: ['/work/a'], excludePaths: 'nope' }), ['/work/a']);
  assert.deepEqual(filterExcludedWorkspacePaths({ paths: ['/work/a'] }), ['/work/a']);
});

test('filterExcludedWorkspacePaths caps how many hidden paths it honours', () => {
  const many = Array.from(
    { length: WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS + 20 },
    (_, index) => `/work/hidden-${index}`,
  );
  const kept = filterExcludedWorkspacePaths({
    paths: ['/work/hidden-0', '/work/hidden-300', '/work/hidden-275', '/work/visible'],
    current: null,
    excludePaths: many,
  });
  // Only the first 256 hidden entries are honoured, so the overflow hides nothing.
  assert.deepEqual(kept, ['/work/hidden-300', '/work/hidden-275', '/work/visible']);
});

// ── Host service surface ──────────────────────────────────────────────────

test('the host service exposes workspaceSwitchVersion and forwards the registry to Feishu', async (t) => {
  const ctx = new Context();
  ctx.provide('connection', { fetch: { register: () => async () => {} }, rpc: { call: () => {} } });
  ctx.provide('credentials', {});
  ctx.provide('typertGateway', { stream() {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceController', {});
  const deliveryService = {
    listStartupNotificationTargets: async () => [],
    listWorkspaceNotificationTargets: async () => [],
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async () => ({ sent: true }),
    presentWorkspaceQuestion: async () => false,
  };
  const channelNames = ['feishu', 'weixin', 'dingtalk', 'wecom', 'wecomApp', 'qq', 'slack',
    'telegram', 'discord', 'whatsapp', 'imessage', 'email', 'matrix', 'office'];
  const channelConfigs = {};
  const internals = Object.fromEntries(channelNames.map((channel) => [
    `apply${channel.charAt(0).toUpperCase()}${channel.slice(1)}`,
    async (_ctx, config) => { channelConfigs[channel] = config; },
  ]));
  Object.assign(internals, {
    createDeliveryService: () => deliveryService,
    installHostLifecycle: () => ({}),
    scheduleStartupNotice: async () => null,
    installUpdateRpc: () => async () => {},
    installDeliveryRpc: () => async () => {},
    installDeliveryHttp: () => {},
    installBotSessionsRpc: () => {},
    installInboundTtlRpc: () => {},
    installSidebarSettingsRpc: () => {},
    installInjectedContext: () => {},
    installHostLanguage: () => ({ ready: Promise.resolve() }),
  });
  const host = ctx.plugin(createImHostPlugin(internals));
  t.after(() => host.dispose());
  await host.await();

  let service = null;
  const consumer = ctx.plugin({
    name: 'dsh-im-workspace-switch-option-consumer',
    inject: ['dshIm'],
    apply(consumerCtx) { service = consumerCtx.dshIm; },
  });
  t.after(() => consumer.dispose());
  await consumer.await();

  assert.equal(service.workspaceSwitchVersion, 1);
  assert.equal(service.workspaceSwitchExcludeVersion, 1, '5.8.39 capability: a provider may hide workspaces');
  assert.equal(service.contractVersion, 1, 'the new capability is additive');
  assert.deepEqual(service.listWorkspaceSwitchProviders(), []);
  assert.equal(typeof service.registerWorkspaceSwitchProvider, 'function');
  assert.equal(typeof service.listWorkspaceSwitchProviders, 'function');

  const dispose = service.registerWorkspaceSwitchProvider({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开' }],
    handle: () => ({ text: '已打开' }),
  });
  assert.deepEqual(service.listWorkspaceSwitchProviders().map((provider) => provider.id), ['demo-plugin']);
  assert.equal(Object.hasOwn(service.listWorkspaceSwitchProviders()[0], 'resolve'), false);

  // The Feishu channel config carries the same registry, so its picker sees the
  // provider that was just registered in this process.
  assert.equal(typeof channelConfigs.feishu?.workspaceSwitchOptions?.collect, 'function');
  const { options } = await channelConfigs.feishu.workspaceSwitchOptions.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => `${option.providerId}:${option.key}`), ['demo-plugin:open']);
  // Telegram's workspace keyboard card is rendered by the shared text bridge, so
  // it receives the same registry (assistant-hub options stay Feishu-only).
  assert.equal(typeof channelConfigs.telegram?.workspaceSwitchOptions?.collect, 'function');
  assert.equal(
    channelConfigs.telegram.workspaceSwitchOptions,
    channelConfigs.feishu.workspaceSwitchOptions,
    'both channels share one process-wide registry',
  );
  assert.equal(Object.hasOwn(channelConfigs.telegram, 'assistantOptions'), false);
  // Other channels keep the config shape they had before the extension point.
  assert.equal(Object.hasOwn(channelConfigs.dingtalk ?? {}, 'workspaceSwitchOptions'), false);
  assert.equal(Object.hasOwn(channelConfigs.qq ?? {}, 'workspaceSwitchOptions'), false);

  assert.equal(dispose(), true);
  assert.deepEqual(service.listWorkspaceSwitchProviders(), []);
});

// ── Feishu workspace picker end-to-end ────────────────────────────────────

function event(messageId, text) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: messageId,
      message_type: 'text',
      chat_type: 'p2p',
      chat_id: 'oc_chat',
      content: JSON.stringify({ text }),
    },
  };
}

function cardActionEvent(messageId, action) {
  return {
    operator: { open_id: 'ou_owner' },
    action: { value: { action } },
    context: { open_message_id: messageId },
  };
}

function bridgeStatus() {
  return {
    messagesReceived: 0,
    messagesReplied: 0,
    messagesRejected: 0,
    lastMessageAt: null,
    lastReplyAt: null,
    lastRejectedAt: null,
    lastError: null,
  };
}

function cardFixture() {
  const sent = [];
  const patches = [];
  let sequence = 0;
  const record = (request) => {
    sequence += 1;
    const interactive = request?.data?.msg_type === 'interactive';
    const messageId = `om_${sequence}`;
    sent.push({
      messageId,
      chatId: request?.data?.receive_id,
      msgType: request?.data?.msg_type,
      content: interactive ? JSON.parse(request.data.content) : null,
      text: interactive ? null : JSON.parse(request.data.content).text,
    });
    return { code: 0, data: { message_id: messageId, chat_id: request?.data?.receive_id } };
  };
  return {
    sent,
    patches,
    client: {
      im: { v1: { message: {
        create: async (request) => record(request),
        reply: async (request) => record({ data: { ...request.data, receive_id: request.path?.message_id } }),
        patch: async (request) => {
          patches.push(request);
          return { code: 0 };
        },
      } } },
    },
  };
}

function pickerHarness(paths = [process.cwd(), tmpdir()], { workspaceSwitchAllowed = () => true, switches = [] } = {}) {
  return {
    listWorkspaces: async () => paths,
    currentWorkspace: () => paths[0],
    currentConversationWorkspace: () => paths[0],
    workspaceSwitchAllowed,
    switchWorkspace: async (path) => {
      switches.push(path);
      return path ?? paths[0];
    },
    ensureRunning: async () => true,
    listWorkspaceSessions: async (workspace) => ({ workspace, sessions: [] }),
    agentPresetSettings: async () => ({
      agentPreset: null,
      agentPresetCatalog: { defaultId: null, items: [] },
    }),
    listModels: async () => ({ groups: [], current: null }),
  };
}

function bridgeState() {
  const sessions = new Map();
  const seen = new Set();
  return {
    hasSeen: (id) => seen.has(id),
    markSeen: async (id) => seen.add(id),
    sessionFor: (key) => sessions.get(key) ?? null,
    setSession: async (key, sessionId) => sessions.set(key, sessionId),
    clearSession: async (key) => sessions.delete(key),
  };
}

function pickerBridge(workspaceSwitchOptions, harnessOptions = {}) {
  const fixture = cardFixture();
  const switches = [];
  const bridge = new FeishuHarnessBridge({
    client: fixture.client,
    channel: {},
    harness: pickerHarness(harnessOptions.paths, { ...harnessOptions, switches }),
    state: bridgeState(),
    status: bridgeStatus(),
    allowedSenderOpenIds: new Set(['ou_owner']),
    workspaceSwitchOptions,
    logger: silent,
  });
  return { bridge, fixture, switches };
}

/** `count` real directories (the picker only lists paths that exist on disk). */
async function workspaceDirectories(t, count) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-ws-picker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = [];
  for (let index = 1; index <= count; index += 1) {
    const directory = join(root, `ws-${String(index).padStart(2, '0')}`);
    await mkdir(directory);
    paths.push(await realpath(directory));
  }
  return paths;
}

function pickerCard(fixture) {
  const picker = fixture.sent.find((entry) => entry.msgType === 'interactive'
    && JSON.stringify(entry.content).includes('🗂 工作区'));
  assert.ok(picker, 'the workspace picker card was sent');
  return picker;
}

test('the workspace card carries the injected button and its press reaches the provider', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const presses = [];
  registry.register({
    id: 'demo-plugin',
    resolve: (context) => {
      // The provider sees the exact snapshot the picker is about to show.
      assert.ok(Array.isArray(context.paths) && context.paths.length > 0);
      return [{ key: 'open', label: '打开面板', kind: 'button' }];
    },
    handle(context) {
      presses.push(context);
      return { text: '面板已在 Web 打开' };
    },
  });
  const { bridge, fixture } = pickerBridge(registry);
  await bridge.accept(event('m1', '/ws'));
  const picker = fixture.sent.find((entry) => entry.msgType === 'interactive'
    && JSON.stringify(entry.content).includes('🗂 工作区'));
  assert.ok(picker, 'the workspace picker card was sent');
  assert.match(JSON.stringify(picker.content), /workspace_switch_opt:demo-plugin:open/u);

  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspace_switch_opt:demo-plugin:open'));
  const textSends = fixture.sent.filter((entry) => entry.msgType === 'text');
  assert.ok(textSends.some((entry) => entry.text === '面板已在 Web 打开'),
    'the provider answer is delivered to the chat');
  assert.equal(presses.length, 1);
  assert.equal(presses[0].conversationKey, 'p2p:ou_owner');
  assert.equal(presses[0].actor, 'ou_owner');
  assert.equal(presses[0].providerId, 'demo-plugin');
  assert.equal(presses[0].optionKey, 'open');
  assert.ok(Array.isArray(presses[0].paths) && presses[0].paths.length > 0);
});

test('a press for an option whose provider is gone answers explicitly', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const { bridge, fixture } = pickerBridge(registry);
  await bridge.accept(event('m1', '/ws'));
  const picker = fixture.sent.find((entry) => entry.msgType === 'interactive'
    && JSON.stringify(entry.content).includes('🗂 工作区'));
  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspace_switch_opt:gone-plugin:open'));
  await eventually(
    () => fixture.sent.some((entry) => entry.msgType === 'text'
      && entry.text === '这个插件选项已不可用，请重新发送 /ws。'),
    'the press did not answer with the unavailable notice',
  );
});

test('a plugin press refreshes the workspace card on the page it was on', async (t) => {
  const paths = await workspaceDirectories(t, 12);
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开面板', kind: 'button' }],
    handle: () => ({ text: '面板已在 Web 打开' }),
  });
  const { bridge, fixture } = pickerBridge(registry, { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  // Move the card itself to page 2 through its own pagination button.
  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspaces:1'));
  const pageTwo = fixture.patches.at(-1);
  assert.ok(pageTwo, 'the card was patched into page 2');
  assert.match(JSON.stringify(pageTwo.data.content), /第 2\/2 页/u);
  const patchesBefore = fixture.patches.length;
  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspace_switch_opt:demo-plugin:open'));
  assert.ok(fixture.patches.length > patchesBefore, 'the picker was refreshed after the press');
  const refreshed = JSON.stringify(fixture.patches.at(-1).data.content);
  assert.match(refreshed, /第 2\/2 页/u, 'the refresh stays on page 2 instead of jumping to page 1');
  assert.match(refreshed, /11\. ws-11/u);
});

test('a press on an older picker card still gets that card own workspace snapshot', async (t) => {
  const paths = await workspaceDirectories(t, 2);
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  const presses = [];
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开面板', kind: 'button' }],
    handle: (context) => {
      presses.push(context);
      return { text: '已打开' };
    },
  });
  const { bridge, fixture } = pickerBridge(registry, { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  // Any other menu card overwrites the single conversation-level menu slot.
  await bridge.accept(event('m2', '/m'));
  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspace_switch_opt:demo-plugin:open'));
  assert.equal(presses.length, 1);
  assert.deepEqual(presses[0].paths, paths,
    'the pressed card own snapshot wins over the overwritten menu slot');
  assert.equal(presses[0].current, paths[0]);
});

test('the assistant-center gate hides injected options and refuses their presses', async () => {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  let presses = 0;
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开面板', kind: 'button' }],
    handle: () => {
      presses += 1;
      return { text: '已打开' };
    },
  });
  const { bridge, fixture } = pickerBridge(registry, { workspaceSwitchAllowed: () => false });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  const rendered = JSON.stringify(picker.content);
  assert.doesNotMatch(rendered, /workspace_switch_opt/u, 'no injected button without a binding');
  assert.doesNotMatch(rendered, /插件工作区选项/u, 'the injected block is not rendered at all');
  assert.match(rendered, /🗂 工作区/u, 'the picker card itself keeps its existing shape');
  // A card rendered before the binding went away must not dispatch either.
  await bridge.onCardAction(cardActionEvent(picker.messageId, 'workspace_switch_opt:demo-plugin:open'));
  assert.equal(presses, 0, 'the provider never runs behind the gate');
  await eventually(
    () => fixture.sent.some((entry) => entry.msgType === 'text'
      && entry.text === '当前机器人未绑定工作区，暂不能切换。'),
    'the press is refused with the same notice as the workspace entry',
  );
});

// ── Feishu: hiding workspaces (5.8.39) ────────────────────────────────────

/** An exclusion-only provider: no button, just workspaces to hide. */
function hidingRegistry(exclude) {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => ({ exclude }),
    handle: () => ({}),
  });
  return registry;
}

test('the workspace card hides provider-excluded workspaces and keeps its numbering dense', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const { bridge, fixture } = pickerBridge(hidingRegistry([paths[1]]), { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  const visible = [paths[0], paths[2]];
  // Byte-for-byte: same card the picker would render from the filtered list.
  assert.equal(JSON.stringify(picker.content), workspaceListCard(visible, paths[0], {}));
  assert.doesNotMatch(JSON.stringify(picker.content), new RegExp(paths[1].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
});

test('the current workspace stays on the card even when a provider excludes it', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const { bridge, fixture } = pickerBridge(hidingRegistry([paths[0], paths[1]]), { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  const rendered = JSON.stringify(picker.content);
  assert.match(rendered, /ws-01/u, 'the current workspace is never hidden');
  assert.match(rendered, /（当前）/u);
  assert.doesNotMatch(rendered, /ws-02/u, 'the other excluded workspace is hidden');
  assert.equal(JSON.stringify(picker.content), workspaceListCard([paths[0], paths[2]], paths[0], {}));
});

test('a numeric reply switches to the workspace shown at that number', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const { bridge, fixture, switches } = pickerBridge(hidingRegistry([paths[1]]), { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  assert.equal(JSON.stringify(picker.content), workspaceListCard([paths[0], paths[2]], paths[0], {}));
  // The card numbering is 1 = paths[0]（当前）, 2 = paths[2]; the single-slot
  // menu snapshot the card left behind must resolve that same list.
  await bridge.accept(event('m2', '2'));
  assert.deepEqual(switches, [paths[2]]);
});

test('the menu card workspace dropdown hides excluded workspaces', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const { bridge, fixture } = pickerBridge(hidingRegistry([paths[2]]), { paths });
  await bridge.accept(event('m1', '/m'));
  const menu = fixture.sent.find((entry) => entry.msgType === 'interactive'
    && JSON.stringify(entry.content).includes('workspace_pick'));
  assert.ok(menu, 'the menu card was sent');
  const rendered = JSON.stringify(menu.content);
  assert.match(rendered, new RegExp(paths[1].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  assert.doesNotMatch(rendered, new RegExp(paths[2].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
});

test('without a provider the picker card is byte-identical to 5.8.38', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const { bridge, fixture } = pickerBridge(null, { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  assert.equal(JSON.stringify(picker.content), workspaceListCard(paths, paths[0], {}));
});

test('a provider with only options (no exclude) leaves the workspace paths untouched', async (t) => {
  const paths = await workspaceDirectories(t, 3);
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开面板' }],
    handle: () => ({}),
  });
  const { bridge, fixture } = pickerBridge(registry, { paths });
  await bridge.accept(event('m1', '/ws'));
  const picker = pickerCard(fixture);
  assert.equal(
    JSON.stringify(picker.content),
    workspaceListCard(paths, paths[0], {}, {
      workspaceSwitchOptions: [{
        providerId: 'demo-plugin', key: 'open', label: '打开面板', kind: 'button', style: 'default', description: null,
      }],
    }),
  );
});
