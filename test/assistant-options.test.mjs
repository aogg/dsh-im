// Assistant-hub option providers: the additive extension point other plugins
// use to add their own entries to the Feishu `/m` menu card and receive the
// press.
//
// The tests pin the contract the docs promise: registration-time validation, a
// unique id, an idempotent disposer, priority ordering, fail-open collection
// (a throwing or hanging provider loses only its own entries), presses reaching
// the owning provider, and — the compatibility promise — a menu card that is
// byte-identical to the pre-extension build when nobody registered.

import assert from 'node:assert/strict';
import test from 'node:test';

import { Context } from '@deepseek-ai/cordis';

import {
  ASSISTANT_OPTION_MAX_OPTIONS,
  createAssistantOptionProviders,
} from '../src/channels/shared/assistant-options.mjs';
import { menuCard } from '../src/channels/feishu/feishu-cards.mjs';
import { FeishuHarnessBridge } from '../src/channels/feishu/bridge.mjs';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function menuContext(overrides = {}) {
  return {
    workspaces: [],
    currentWorkspace: null,
    currentSession: null,
    sessions: [],
    archiveVisible: false,
    presetCatalog: null,
    modelCatalog: null,
    newSessionAction: null,
    ...overrides,
  };
}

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

test('with no provider registered collect() is empty and the menu card is byte-identical', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  assert.deepEqual(await registry.collect({ channel: 'feishu' }), { options: [] });

  // The compatibility promise: no provider means no block, and passing an
  // explicit empty list renders exactly like passing nothing at all.
  const withoutKey = JSON.stringify(menuCard(menuContext()));
  const withEmpty = JSON.stringify(menuCard(menuContext({ assistantOptions: [] })));
  assert.equal(withEmpty, withoutKey);
  assert.doesNotMatch(withoutKey, /插件选项/u);
});

test('options render as buttons and one shared dropdown, never as a text blob', () => {
  const card = menuCard(menuContext({
    assistantOptions: [
      {
        providerId: 'demo-plugin', key: 'open', label: '打开面板', kind: 'button',
      },
      {
        providerId: 'demo-plugin', key: 'config', label: '插件配置', kind: 'select', description: '我的配置',
      },
    ],
  }));
  const rendered = card;
  assert.match(rendered, /插件选项/u);
  assert.match(rendered, /"action":"assistant_opt:demo-plugin:open"/u);
  assert.match(rendered, /"action":"assistant_pick"/u);
  assert.match(rendered, /"value":"demo-plugin:config"/u);
  assert.match(rendered, /我的配置/u);
});

test('more injected options than the card budget are dropped', () => {
  const options = Array.from({ length: ASSISTANT_OPTION_MAX_OPTIONS + 4 }, (_, index) => ({
    providerId: 'demo-plugin', key: `opt-${index}`, label: `选项 ${index}`, kind: 'button',
  }));
  const card = JSON.stringify(menuCard(menuContext({ assistantOptions: options })));
  assert.match(card, /选项 0/u);
  assert.doesNotMatch(card, new RegExp(`选项 ${ASSISTANT_OPTION_MAX_OPTIONS}`, 'u'));
});

test('register validates eagerly and rejects a duplicate id with a typed error', () => {
  const registry = createAssistantOptionProviders({ logger: silent });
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
    (error) => error.code === 'assistant-option-provider-exists',
  );
});

test('the disposer is idempotent and never removes a newer registration', () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  const first = registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) });
  assert.equal(first(), true);
  assert.equal(first(), false, 'a second call is a no-op');
  registry.register({ id: 'demo', resolve: () => [], handle: () => ({}) });
  assert.equal(first(), false, 'a stale disposer must not remove the new provider');
  assert.deepEqual(registry.list().map((provider) => provider.id), ['demo']);
});

test('list() exposes public metadata only', () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin', priority: 7, resolve: () => [], handle: () => ({}),
  });
  const [meta] = registry.list();
  assert.deepEqual(Object.keys(meta).sort(), ['id', 'optionKinds', 'priority']);
  assert.equal(meta.id, 'demo-plugin');
  assert.equal(meta.priority, 7);
  assert.equal(Object.hasOwn(meta, 'resolve'), false);
  assert.equal(Object.hasOwn(meta, 'handle'), false);
});

test('multiple providers merge in priority order and equal priorities keep registration order', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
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
  const registry = createAssistantOptionProviders({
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

test('a hanging provider times out instead of holding the menu card open', async () => {
  const registry = createAssistantOptionProviders({
    logger: silent,
    resolveTimeoutMs: 20,
  });
  registry.register({
    id: 'slow',
    resolve: () => new Promise(() => {}),
    handle: () => ({}),
  });
  registry.register({
    id: 'fast',
    resolve: () => [{ key: 'keep', label: '仍然出现' }],
    handle: () => ({}),
  });
  const started = Date.now();
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => option.key), ['keep']);
  assert.ok(Date.now() - started < 1_000);
});

test('malformed option items are dropped one by one, valid ones survive', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  registry.register({
    id: 'demo-plugin',
    resolve: () => ({
      options: [
        { key: 'good', label: '可用' },
        { key: 'Bad Key', label: '非法 key' },
        { key: 'no-label' },
        { key: 'bad-kind', label: '非法类型', kind: 'prompt' },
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

test('collect() caps the merged list at the card budget', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  registry.register({
    id: 'many',
    resolve: () => Array.from({ length: ASSISTANT_OPTION_MAX_OPTIONS + 5 }, (_, index) => ({
      key: `opt-${index}`, label: `选项 ${index}`,
    })),
    handle: () => ({}),
  });
  const { options } = await registry.collect({ channel: 'feishu' });
  assert.equal(options.length, ASSISTANT_OPTION_MAX_OPTIONS);
});

test('collect() gives every provider a frozen context, not a shared mutable object', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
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
  await registry.collect({ channel: 'feishu', conversationKey: 'p2p:ou_a' });
  assert.equal(seen[0].channel, 'feishu');
  assert.equal(seen[0].conversationKey, 'p2p:ou_a');
});

test('dispatch reaches the owning provider with the press context', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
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
  });
  assert.deepEqual(outcome, { ok: true, text: '已打开面板' });
  assert.equal(presses.length, 1);
  assert.equal(presses[0].providerId, 'demo-plugin');
  assert.equal(presses[0].optionKey, 'open');
  assert.equal(presses[0].actor, 'ou_a');
});

test('dispatch reports unknown providers/options and provider failures instead of throwing', async () => {
  const registry = createAssistantOptionProviders({ logger: silent, handleTimeoutMs: 20 });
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

// ── Host service surface ──────────────────────────────────────────────────

test('the host service exposes assistantOptionsVersion and forwards the registry to Feishu', async (t) => {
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
    name: 'dsh-im-assistant-option-consumer',
    inject: ['dshIm'],
    apply(consumerCtx) { service = consumerCtx.dshIm; },
  });
  t.after(() => consumer.dispose());
  await consumer.await();

  assert.equal(service.assistantOptionsVersion, 1);
  assert.equal(service.contractVersion, 1, 'the new capability is additive');
  assert.deepEqual(service.listAssistantOptionProviders(), []);
  assert.equal(typeof service.registerAssistantOptionProvider, 'function');
  assert.equal(typeof service.listAssistantOptionProviders, 'function');

  const dispose = service.registerAssistantOptionProvider({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开' }],
    handle: () => ({ text: '已打开' }),
  });
  assert.deepEqual(service.listAssistantOptionProviders().map((provider) => provider.id), ['demo-plugin']);
  assert.equal(Object.hasOwn(service.listAssistantOptionProviders()[0], 'resolve'), false);

  // The Feishu channel config carries the same registry, so its menu card sees
  // the provider that was just registered in this process.
  assert.equal(typeof channelConfigs.feishu?.assistantOptions?.collect, 'function');
  const { options } = await channelConfigs.feishu.assistantOptions.collect({ channel: 'feishu' });
  assert.deepEqual(options.map((option) => `${option.providerId}:${option.key}`), ['demo-plugin:open']);
  // Other channels keep the config shape they had before the extension point.
  assert.equal(Object.hasOwn(channelConfigs.telegram ?? {}, 'assistantOptions'), false);

  assert.equal(dispose(), true);
  assert.deepEqual(service.listAssistantOptionProviders(), []);
});

// ── Feishu menu card press ────────────────────────────────────────────────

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

function bridgeHarness() {
  return {
    ensureRunning: async () => true,
    currentWorkspace: () => '/work/dsh-im',
    currentConversationWorkspace: () => '/work/dsh-im',
    workspaceSwitchAllowed: () => true,
    listWorkspaceSessions: async () => ({ workspace: '/work/dsh-im', sessions: [] }),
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

function menuBridge(assistantOptions) {
  const fixture = cardFixture();
  const bridge = new FeishuHarnessBridge({
    client: fixture.client,
    channel: {},
    harness: bridgeHarness(),
    state: bridgeState(),
    status: bridgeStatus(),
    allowedSenderOpenIds: new Set(['ou_owner']),
    assistantOptions,
    logger: silent,
  });
  return { bridge, fixture };
}

function menuCards(sent) {
  return sent.filter((entry) => entry.msgType === 'interactive'
    && JSON.stringify(entry.content).includes('助手中心'));
}

test('the menu card carries the injected button and its press reaches the provider', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  const presses = [];
  registry.register({
    id: 'demo-plugin',
    resolve: () => [{ key: 'open', label: '打开面板', kind: 'button' }],
    handle(context) {
      presses.push(context);
      return { text: '面板已在 Web 打开' };
    },
  });
  const { bridge, fixture } = menuBridge(registry);
  await bridge.accept(event('m1', '/m'));
  const [menu] = menuCards(fixture.sent);
  assert.ok(menu, 'the menu card was sent');
  assert.match(JSON.stringify(menu.content), /assistant_opt:demo-plugin:open/u);

  await bridge.onCardAction(cardActionEvent(menu.messageId, 'assistant_opt:demo-plugin:open'));
  const textSends = fixture.sent.filter((entry) => entry.msgType === 'text');
  assert.ok(textSends.some((entry) => entry.text === '面板已在 Web 打开'),
    'the provider answer is delivered to the chat');
  assert.equal(presses.length, 1);
  assert.equal(presses[0].conversationKey, 'p2p:ou_owner');
  assert.equal(presses[0].actor, 'ou_owner');
  assert.equal(presses[0].providerId, 'demo-plugin');
  assert.equal(presses[0].optionKey, 'open');
});

test('a press for an option whose provider is gone answers explicitly', async () => {
  const registry = createAssistantOptionProviders({ logger: silent });
  const { bridge, fixture } = menuBridge(registry);
  await bridge.accept(event('m1', '/m'));
  const [menu] = menuCards(fixture.sent);
  await bridge.onCardAction(cardActionEvent(menu.messageId, 'assistant_opt:gone-plugin:open'));
  await eventually(
    () => fixture.sent.some((entry) => entry.msgType === 'text'
      && entry.text === '这个插件选项已不可用，请回复 /m 重新打开菜单。'),
    'the press did not answer with the unavailable notice',
  );
});
