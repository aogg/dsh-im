// 工作区键盘卡上的「插件注入选项」：Telegram 紧凑编码 + 共享文本桥的收集/分派。
//
// 这里只看 Telegram（唯一使用共享文本桥 workspaceCard 的渠道）：卡片渲染、
// `w2|` 编码预算、按压的权限/过期/防重复/刷新口径，以及「没有提供者时与旧版
// 逐字节一致」这条护栏。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAccessPolicy, createAccessPolicyScope } from '../../../src/channels/shared/access-policy.mjs';
import { COMMAND_PERMISSION_DENIED_MESSAGE } from '../../../src/channels/shared/inbound-access.mjs';
import { TextHarnessBridge } from '../../../src/channels/shared/text-harness-bridge.mjs';
import { workspaceLabels } from '../../../src/channels/shared/workspace-labels.mjs';
import { createWorkspaceSwitchProviders } from '../../../src/channels/shared/workspace-switch-options.mjs';
import {
  TELEGRAM_WORKSPACE_CARD,
  TelegramHarnessBridge,
  parseTelegramWorkspaceCallback,
  parseTelegramWorkspaceOptionCallback,
} from '../../../src/channels/telegram/telegram-bridge.mjs';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

async function workspaceFixture(count = 3) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-option-card-')));
  const paths = [];
  for (let index = 0; index < count; index += 1) {
    const path = join(root, `w${index}`);
    await mkdir(path);
    paths.push(path);
  }
  return { root, paths };
}

function stateFixture() {
  const seen = new Set();
  const sessions = new Map([['direct:chat-a', 'session-a']]);
  return {
    hasSeen: (id) => seen.has(id),
    async markSeen(id) { seen.add(id); },
    sessionFor: (key) => sessions.get(key) ?? null,
  };
}

function bridgeFixture({
  paths,
  titles = {},
  current = paths[0],
  registry = null,
  workspaceSwitchAllowed = null,
  accessPolicy,
  harnessExtra = {},
} = {}) {
  const sent = [];
  const cards = [];
  const notices = [];
  const edits = [];
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram', reactions: {} },
    state: stateFixture(),
    workspaceCard: TELEGRAM_WORKSPACE_CARD,
    workspaceSwitchOptions: registry,
    botId: 'bot-1',
    botName: 'demo-bot',
    accessPolicy,
    bot: {
      async sendText(_target, text) { sent.push(text); },
      async sendInteractionCard(_target, { text, markup }) {
        cards.push({ text, markup });
        return { providerMessageIds: [String(700 + cards.length)] };
      },
      async updateInteractionCard(_target, messageId, { markup }) {
        edits.push({ messageId, markup });
      },
      async answerInteractionCallback(queryId, text) {
        notices.push({ queryId, text });
      },
    },
    harness: {
      currentWorkspace: () => current,
      async listWorkspaces() { return [...paths]; },
      async listWorkspaceEntries() {
        return paths.map((path) => ({ path, title: titles[path] }));
      },
      async switchWorkspace(path) {
        current = path;
        return path;
      },
      assertWorkspaceScope() {},
      ...(workspaceSwitchAllowed === null
        ? {}
        : { workspaceSwitchAllowed: () => workspaceSwitchAllowed }),
      ...harnessExtra,
    },
    logger: silent,
  });
  return { bridge, sent, cards, notices, edits };
}

let messageSeq = 0;
function message(content, overrides = {}) {
  messageSeq += 1;
  return {
    messageId: `msg-${messageSeq}`,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    content,
    addressed: true,
    replyTarget: { chatId: 42 },
    ...overrides,
  };
}

function callback(data, overrides = {}) {
  return {
    messageId: `update-${messageSeq}`,
    callbackQueryId: 'cb-option',
    providerMessageId: 701,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    addressed: true,
    replyTarget: { chatId: 42 },
    data,
    ...overrides,
  };
}

function buttons(cards) {
  return (cards.at(-1)?.markup?.inline_keyboard ?? []).flat();
}

function optionButtons(cards) {
  return buttons(cards).filter((button) => button.callback_data.startsWith('w2|'));
}

function workspaceButtons(cards) {
  return buttons(cards).filter((button) => button.callback_data.startsWith('w1|'));
}

function registryWith(resolve, handle) {
  const registry = createWorkspaceSwitchProviders({ logger: silent });
  registry.register({ id: 'demo-plugin', resolve, handle });
  return registry;
}

// ── Card rendering ────────────────────────────────────────────────────────

test('with no injected option the telegram card is byte-identical to the old one', () => {
  const paths = ['/srv/alpha', '/srv/beta'];
  const listing = { paths, current: paths[0], titles: { [paths[0]]: 'wings' } };
  const nonce = 'abcdefgh';
  const labels = workspaceLabels(paths, listing.titles);
  // The pre-extension card, reconstructed: one row per workspace, nothing else.
  const legacy = {
    text: '选择要切换的工作区（共 2 个）：',
    markup: {
      inline_keyboard: [
        [{ text: `✓ 1. ${labels[0].label}`, callback_data: `w1|${nonce}|0` }],
        [{ text: `2. ${labels[1].label}`, callback_data: `w1|${nonce}|1` }],
      ],
    },
  };
  assert.deepEqual(TELEGRAM_WORKSPACE_CARD.render(listing, { nonce }), legacy);
  // An empty option list is the same card, not an extra (empty) row block.
  assert.deepEqual(TELEGRAM_WORKSPACE_CARD.render(listing, { nonce, options: [] }), legacy);
  assert.equal(JSON.stringify(TELEGRAM_WORKSPACE_CARD.render(listing, { nonce })), JSON.stringify(legacy));
});

test('injected options append rows and keep the callback inside the 64-byte budget', () => {
  const paths = ['/srv/alpha', '/srv/beta'];
  const nonce = 'Zm9vYmFy_-';
  const options = Object.freeze([
    Object.freeze({ providerId: 'demo-plugin', key: 'open', label: '打开面板', kind: 'button', style: 'default' }),
    Object.freeze({ providerId: 'demo-plugin', key: 'sync', label: '同步环境', kind: 'button', style: 'default' }),
  ]);
  const card = TELEGRAM_WORKSPACE_CARD.render({ paths, current: paths[0] }, { nonce, options });
  assert.equal(card.markup.inline_keyboard.length, 4, 'two workspace rows + two injected rows');
  const injected = card.markup.inline_keyboard.slice(2).map((row) => row[0]);
  assert.match(injected[0].text, /打开面板/u);
  assert.match(injected[1].text, /同步环境/u);
  // A recognizable marker separates plugin rows from workspace rows.
  assert.match(injected[0].text, /^🧩 /u);
  for (const [slot, button] of injected.entries()) {
    assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64, 'within Telegram callback_data budget');
    assert.equal(button.callback_data, `w2|${nonce}|${slot}`);
    assert.deepEqual(parseTelegramWorkspaceOptionCallback(button.callback_data), { nonce, slot });
  }
  // The two families stay distinguishable in both directions.
  assert.equal(parseTelegramWorkspaceCallback(injected[0].callback_data), null);
  assert.equal(parseTelegramWorkspaceOptionCallback(`w1|${nonce}|0`), null);
  assert.deepEqual(
    TELEGRAM_WORKSPACE_CARD.parse(`w1|${nonce}|1`),
    { kind: 'workspace', nonce, index: 1 },
  );
  assert.deepEqual(
    TELEGRAM_WORKSPACE_CARD.parse(`w2|${nonce}|3`),
    { kind: 'option', nonce, slot: 3 },
  );
  assert.equal(TELEGRAM_WORKSPACE_CARD.parse('q|nonce|0|0'), null);
});

test('the card never renders more than 8 injected rows', () => {
  const options = Array.from({ length: 12 }, (_, index) => ({
    providerId: 'demo-plugin', key: `o${index}`, label: `选项${index}`, kind: 'button', style: 'default',
  }));
  const card = TELEGRAM_WORKSPACE_CARD.render({ paths: ['/srv/a'], current: '/srv/a' }, {
    nonce: 'abcdefgh', options,
  });
  assert.equal(card.markup.inline_keyboard.length, 1 + 8);
});

// ── Bridge: collect ───────────────────────────────────────────────────────

test('a registry without options keeps the telegram card exactly as before', async () => {
  const { paths } = await workspaceFixture(3);
  const registry = registryWith(() => [], () => true);
  const { bridge, cards } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  assert.equal(cards.length, 1);
  assert.equal(buttons(cards).length, 3, 'no extra row for an empty option list');
  assert.equal(optionButtons(cards).length, 0);
});

test('an injected option renders into the card and carries its frozen context', async () => {
  const { paths } = await workspaceFixture(2);
  const collected = [];
  const registry = registryWith((context) => {
    collected.push(context);
    // The provider sees exactly the snapshot the card is about to show.
    assert.equal(context.channel, 'telegram');
    assert.equal(context.botId, 'bot-1');
    assert.equal(context.botName, 'demo-bot');
    assert.equal(context.conversationKey, 'direct:chat-a');
    assert.equal(context.workspace, paths[0]);
    assert.equal(context.sessionId, 'session-a');
    assert.equal(context.signal, null);
    assert.deepEqual([...context.paths], paths);
    assert.equal(context.current, paths[0]);
    assert.equal(Object.isFrozen(context), true);
    assert.equal(Object.isFrozen(context.paths), true);
    return [{ key: 'open', label: '打开面板' }];
  }, () => ({ text: '已打开' }));
  const { bridge, cards } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  // Two passes by design (§9.9): the first filters the workspace listing (and
  // learns the hidden paths), the second collects the injected buttons. Both
  // see the same snapshot, so the assertions above run twice.
  assert.equal(collected.length, 2);
  const injected = optionButtons(cards);
  assert.equal(injected.length, 1);
  assert.match(injected[0].text, /打开面板/u);
  assert.equal(workspaceButtons(cards).length, 2);
});

// ── Bridge: press ─────────────────────────────────────────────────────────

test('a press dispatches the provider, answers the toast and refreshes the card', async () => {
  const { paths } = await workspaceFixture(3);
  const presses = [];
  const registry = registryWith(
    () => [{ key: 'open', label: '打开面板' }],
    (context) => {
      presses.push(context);
      return { text: '面板已在 Web 打开' };
    },
  );
  const { bridge, cards, notices, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  const injected = optionButtons(cards)[0];
  await bridge.acceptCallback(callback(injected.callback_data));

  assert.equal(presses.length, 1, 'the provider ran once');
  assert.equal(presses[0].providerId, 'demo-plugin');
  assert.equal(presses[0].optionKey, 'open');
  assert.equal(presses[0].channel, 'telegram');
  assert.equal(presses[0].conversationKey, 'direct:chat-a');
  assert.equal(presses[0].actor, 'actor-a');
  assert.equal(presses[0].current, paths[0]);
  assert.deepEqual([...presses[0].paths], paths);
  assert.equal(Object.isFrozen(presses[0]), true);
  assert.equal(Object.isFrozen(presses[0].paths), true);
  // The press owns its own AbortSignal, never the card's send signal (null here).
  assert.ok(presses[0].signal instanceof AbortSignal);

  assert.equal(notices.at(-1)?.text, '面板已在 Web 打开', 'the provider answer is toasted');
  assert.equal(edits.length, 1, 'the pressed card is refreshed in place');
  assert.equal(edits[0].messageId, '701');
  const rows = edits[0].markup.inline_keyboard;
  assert.equal(rows.length, 4, 'the refresh keeps both workspaces and the injected row');
  assert.match(rows[0][0].text, /✓/u, 'the current marker survives the refresh');
  assert.match(rows.at(-1)[0].text, /打开面板/u);
});

test('a silent provider gets no toast but the card is still refreshed', async () => {
  const { paths } = await workspaceFixture(2);
  const registry = registryWith(() => [{ key: 'open', label: '打开面板' }], () => true);
  const { bridge, cards, notices, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  await bridge.acceptCallback(callback(optionButtons(cards)[0].callback_data));
  assert.deepEqual(notices, [], 'a silent provider is not toasted');
  assert.equal(edits.length, 1);
});

test('a failing provider answers with the shared failure text', async () => {
  const { paths } = await workspaceFixture(2);
  const registry = registryWith(
    () => [{ key: 'open', label: '打开面板' }],
    () => { throw new Error('provider exploded'); },
  );
  const { bridge, cards, notices, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  await bridge.acceptCallback(callback(optionButtons(cards)[0].callback_data));
  assert.equal(notices.at(-1)?.text, '插件选项执行失败，请稍后重试。');
  // Same as the Feishu picker: a failed press answers and stops; no refresh is
  // claimed for work that did not happen.
  assert.equal(edits.length, 0);
});

test('a press without command permission never reaches the provider', async () => {
  const { paths } = await workspaceFixture(2);
  const policy = createAccessPolicy({
    direct: createAccessPolicyScope({
      mode: 'open',
      open: {
        defaultCanExecuteCommands: true,
        commandPermissionOverrides: [{ id: 'actor-b', canExecuteCommands: false }],
      },
      allowlist: { users: [] },
    }),
    group: createAccessPolicyScope({
      mode: 'open',
      open: { defaultCanExecuteCommands: true, commandPermissionOverrides: [] },
      allowlist: { users: [] },
    }),
  });
  let presses = 0;
  const registry = registryWith(() => [{ key: 'open', label: '打开面板' }], () => { presses += 1; return { text: '不该到' }; });
  const { bridge, cards, notices } = bridgeFixture({
    paths,
    registry,
    accessPolicy: { getSettings: () => policy },
  });
  await bridge.accept(message('/ws'));
  await bridge.acceptCallback(callback(optionButtons(cards)[0].callback_data, { senderId: 'actor-b' }));
  assert.equal(presses, 0, 'a keyboard is not a permission bypass');
  assert.equal(notices.at(-1)?.text, COMMAND_PERMISSION_DENIED_MESSAGE);
});

test('a second press while the provider runs does not run it twice', async () => {
  const { paths } = await workspaceFixture(2);
  let release = null;
  let presses = 0;
  const registry = registryWith(
    () => [{ key: 'open', label: '打开面板' }],
    async () => {
      presses += 1;
      await new Promise((resolve) => { release = resolve; });
      return { text: '完成' };
    },
  );
  const { bridge, cards, notices } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  const data = optionButtons(cards)[0].callback_data;
  const first = bridge.acceptCallback(callback(data));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = bridge.acceptCallback(callback(data));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(presses, 1, 'only the first press runs the provider');
  assert.match(notices.at(-1)?.text ?? '', /正在切换工作区/u);
  release();
  await Promise.all([first, second]);
});

test('a stale, forged or foreign option press is refused', async () => {
  const { paths } = await workspaceFixture(2);
  const registry = registryWith(() => [{ key: 'open', label: '打开面板' }], () => ({ text: '不该到' }));
  const { bridge, cards, notices, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  const realData = optionButtons(cards)[0].callback_data;
  const nonce = parseTelegramWorkspaceOptionCallback(realData).nonce;

  // Unknown presentation.
  await bridge.acceptCallback(callback('w2|doesnotexist|0'));
  assert.match(notices.at(-1)?.text ?? '', /过期/u);
  // Known card, slot outside the mapping (a forged payload).
  await bridge.acceptCallback(callback(`w2|${nonce}|9`));
  assert.match(notices.at(-1)?.text ?? '', /过期/u);
  // Known card, another conversation.
  await bridge.acceptCallback(callback(realData, { conversationId: 'chat-b' }));
  assert.match(notices.at(-1)?.text ?? '', /过期/u);
  assert.equal(edits.length, 0, 'nothing was refreshed');
});

test('without a registry a w2 press is refused instead of crashing', async () => {
  const { paths } = await workspaceFixture(2);
  const { bridge, cards, notices } = bridgeFixture({ paths, registry: null });
  await bridge.accept(message('/ws'));
  assert.equal(optionButtons(cards).length, 0);
  const nonce = parseTelegramWorkspaceCallback(workspaceButtons(cards)[0].callback_data).nonce;
  await bridge.acceptCallback(callback(`w2|${nonce}|0`));
  assert.match(notices.at(-1)?.text ?? '', /过期/u);
});

test('more than 20 workspaces still fall back to the text list, and the card never collects', async () => {
  const { paths } = await workspaceFixture(21);
  let resolves = 0;
  const makeRegistry = () => registryWith(
    () => { resolves += 1; return [{ key: 'open', label: '打开面板' }]; },
    () => ({ text: '不该到' }),
  );
  const first = bridgeFixture({ paths, registry: makeRegistry() });
  await first.bridge.accept(message('/ws'));
  assert.equal(first.cards.length, 0, 'no keyboard at all');
  assert.match(first.sent.join('\n'), /当前 Harness Host 上存在的工作区（21）/u);
  // The cap is decided before the card would collect, so a listing this keyboard
  // cannot hold never spends the shared deadline on it: the only call left is
  // the separate pre-card exclusion lookup the listing snapshot runs (§9.9).
  assert.equal(resolves, 1, 'the card path does not wake a provider for a list it cannot draw');
  // With the exclusion lookup out of the picture (no binding, so it is not
  // wired) the card path is the only possible collector — and it collects
  // nothing at all.
  resolves = 0;
  const second = bridgeFixture({ paths, registry: makeRegistry(), workspaceSwitchAllowed: false });
  await second.bridge.accept(message('/ws'));
  assert.equal(second.cards.length, 0, 'still no keyboard');
  assert.equal(resolves, 0, 'nothing collects for a card that cannot render');
});

test('a workspace press keeps the injected rows on the refreshed card', async () => {
  const { paths } = await workspaceFixture(3);
  const registry = registryWith(() => [{ key: 'open', label: '打开面板' }], () => ({ text: '不该到' }));
  const { bridge, cards, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  await bridge.acceptCallback(callback(workspaceButtons(cards)[1].callback_data));
  const rows = edits.at(-1)?.markup?.inline_keyboard ?? [];
  assert.equal(rows.length, 4, 'three workspaces + the injected row');
  assert.match(rows[1][0].text, /✓/u, 'the new current is marked');
  assert.match(rows.at(-1)[0].text, /打开面板/u, 'the injected row is re-rendered too');
});

// ── The unbound-workspace gate does not apply to text bridges ─────────────

test('the workspace-binding gate does not hide or block injected rows on a text bridge', async () => {
  const { paths } = await workspaceFixture(2);
  let presses = 0;
  const registry = registryWith(
    () => [{ key: 'open', label: '打开面板' }],
    () => { presses += 1; return { text: '已打开' }; },
  );
  // The real scope probe of a Telegram bot with no notification binding answers
  // `false` (bot-workspace-store: `hasNotificationBinding(botId)`). The shared
  // text bridge does not consult it: `/ws` and its workspace buttons never did
  // on this path, so the injected row sits under the same permission story.
  const { bridge, cards, notices, edits } = bridgeFixture({ paths, registry, workspaceSwitchAllowed: false });
  await bridge.accept(message('/ws'));
  assert.equal(cards.length, 1, 'the workspace rows still render');
  assert.equal(optionButtons(cards).length, 1, 'the injected row renders without a binding');
  await bridge.acceptCallback(callback(optionButtons(cards)[0].callback_data));
  assert.equal(presses, 1, 'the press reaches the provider');
  assert.equal(notices.at(-1)?.text, '已打开');
  assert.equal(edits.length, 1, 'the card is refreshed after the press');
});

test('the command-permission gate still refuses a text-bridge press with no binding', async () => {
  const { paths } = await workspaceFixture(2);
  const policy = createAccessPolicy({
    direct: createAccessPolicyScope({
      mode: 'open',
      open: {
        defaultCanExecuteCommands: true,
        commandPermissionOverrides: [{ id: 'actor-b', canExecuteCommands: false }],
      },
      allowlist: { users: [] },
    }),
    group: createAccessPolicyScope({
      mode: 'open',
      open: { defaultCanExecuteCommands: true, commandPermissionOverrides: [] },
      allowlist: { users: [] },
    }),
  });
  let presses = 0;
  const registry = registryWith(
    () => [{ key: 'open', label: '打开面板' }],
    () => { presses += 1; return { text: '不该到' }; },
  );
  const { bridge, cards, notices } = bridgeFixture({
    paths,
    registry,
    workspaceSwitchAllowed: false,
    accessPolicy: { getSettings: () => policy },
  });
  await bridge.accept(message('/ws'));
  assert.equal(optionButtons(cards).length, 1, 'still rendered without a binding');
  await bridge.acceptCallback(callback(optionButtons(cards)[0].callback_data, { senderId: 'actor-b' }));
  assert.equal(presses, 0, 'the command gate is the gate that protects this surface');
  assert.equal(notices.at(-1)?.text, COMMAND_PERMISSION_DENIED_MESSAGE);
});

// ── Channels without a workspace card ─────────────────────────────────────

test('a text bridge without a workspace card keeps its /ws text behavior', async () => {
  const { paths } = await workspaceFixture(2);
  const sent = [];
  const registry = registryWith(() => [{ key: 'open', label: '打开面板' }], () => true);
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'whatsapp', label: 'WhatsApp', reactions: {} },
    state: stateFixture(),
    workspaceSwitchOptions: registry,
    bot: { async sendText(_target, text) { sent.push(text); } },
    harness: {
      currentWorkspace: () => paths[0],
      async listWorkspaces() { return [...paths]; },
      async listWorkspaceEntries() { return paths.map((path) => ({ path })); },
    },
    logger: silent,
  });
  await bridge.accept(message('/ws'));
  assert.equal(sent.length, 1, 'the plain text list is still the only reply');
  assert.match(sent[0], /当前 Harness Host 上存在的工作区（2）/u);
});

// ── Telegram bridge pass-through ──────────────────────────────────────────

test('TelegramHarnessBridge forwards the registry and botId to the text bridge', async () => {
  const { paths } = await workspaceFixture(2);
  const pressed = [];
  const registry = registryWith(
    (context) => {
      assert.equal(context.botId, 'bot-tg');
      return [{ key: 'open', label: '打开面板' }];
    },
    (context) => { pressed.push(context); return { text: 'ok' }; },
  );
  const cards = [];
  const notices = [];
  const bridge = new TelegramHarnessBridge({
    workspaceSwitchOptions: registry,
    botId: 'bot-tg',
    botName: 'tg-bot',
    state: stateFixture(),
    logger: silent,
    bot: {
      async sendText() {},
      async sendInteractionCard(_target, card) {
        cards.push(card);
        return { providerMessageIds: ['901'] };
      },
      async updateInteractionCard() {},
      async answerInteractionCallback(_queryId, text) { notices.push(text); },
    },
    harness: {
      currentWorkspace: () => paths[0],
      async listWorkspaces() { return [...paths]; },
      async listWorkspaceEntries() { return paths.map((path) => ({ path })); },
      async switchWorkspace(path) { return path; },
    },
  });
  await bridge.accept(message('/ws'));
  assert.equal(cards.length, 1);
  const injected = cards[0].markup.inline_keyboard.slice(2).map((row) => row[0]);
  assert.equal(injected.length, 1, 'the subclass passes workspaceSwitchOptions through');
  const slot = parseTelegramWorkspaceOptionCallback(injected[0].callback_data);
  assert.equal(slot.slot, 0);
  await bridge.acceptCallback(callback(injected[0].callback_data, { providerMessageId: 901 }));
  assert.equal(pressed.length, 1);
  assert.equal(pressed[0].botId, 'bot-tg');
  assert.equal(notices.at(-1), 'ok');
});

// ── Hidden workspaces (5.8.39) ────────────────────────────────────────────

test('a provider exclude hides workspaces from the telegram keyboard card', async () => {
  const { paths } = await workspaceFixture(3);
  const registry = registryWith(() => ({ exclude: [paths[1]] }), () => true);
  const { bridge, cards, sent } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  assert.equal(cards.length, 1, 'the filtered list still fits a keyboard card');
  assert.equal(workspaceButtons(cards).length, 2);
  assert.match(cards[0].text, /共 2 个/u);
  const rendered = JSON.stringify(cards[0]);
  assert.equal(rendered.includes(`w1|`), true);
  assert.equal(rendered.includes(paths[1]), false, 'the hidden workspace is not in the card');
  assert.equal(rendered.includes('w2|'), false, 'no injected row for an exclusion-only provider');
  // The text list (never printed when the card renders) is filtered too.
  assert.equal(sent.some((text) => text.includes(paths[1])), false);
});

test('the filtered snapshot is what a press switches to and what the refresh keeps', async () => {
  const { paths } = await workspaceFixture(3);
  const registry = registryWith(() => ({ exclude: [paths[1]] }), () => true);
  const { bridge, cards, edits } = bridgeFixture({ paths, registry });
  await bridge.accept(message('/ws'));
  const visible = workspaceButtons(cards);
  assert.equal(visible.length, 2);
  const press = parseTelegramWorkspaceCallback(visible[1].callback_data);
  assert.ok(press);
  await bridge.acceptCallback(callback(visible[1].callback_data));
  assert.equal(edits.length > 0, true, 'the keyboard was refreshed after the switch');
  assert.equal(
    (edits.at(-1).markup.inline_keyboard ?? []).flat()
      .filter((button) => button.callback_data.startsWith('w1|')).length,
    2,
    'the refresh reuses the filtered paths, so the hidden workspace never comes back',
  );
});

test('without a provider the telegram workspace card is byte-identical to the old one', async () => {
  const { paths } = await workspaceFixture(3);
  const { bridge, cards } = bridgeFixture({ paths, registry: null });
  await bridge.accept(message('/ws'));
  assert.equal(cards.length, 1);
  const [first] = workspaceButtons(cards);
  const { nonce } = parseTelegramWorkspaceCallback(first.callback_data);
  const legacy = TELEGRAM_WORKSPACE_CARD.render({ paths, current: paths[0] }, { nonce });
  assert.deepEqual(cards[0], legacy);
});

test('hiding workspaces can bring a >20 list back inside the keyboard card', async () => {
  const { paths } = await workspaceFixture(21);
  const withoutExclusion = bridgeFixture({
    paths,
    registry: registryWith(() => [], () => true),
  });
  await withoutExclusion.bridge.accept(message('/ws'));
  assert.equal(withoutExclusion.cards.length, 0, '21 workspaces fall back to the text list');
  assert.equal(withoutExclusion.sent.some((text) => text.includes('存在的工作区（21）')), true);

  const withExclusion = bridgeFixture({
    paths,
    registry: registryWith(() => ({ exclude: [paths[0]] }), () => true),
  });
  // paths[0] is the current workspace, so it is never hidden; this provider
  // hides nothing and the card still falls back. Hide a non-current one.
  await withExclusion.bridge.accept(message('/ws'));
  assert.equal(withExclusion.cards.length, 0, 'current is never hidden, so 21 stays 21');

  const hidingOne = bridgeFixture({
    paths,
    registry: registryWith(() => ({ exclude: [paths[1]] }), () => true),
  });
  await hidingOne.bridge.accept(message('/ws'));
  assert.equal(hidingOne.cards.length, 1, '20 visible workspaces fit the keyboard again');
  assert.equal(workspaceButtons(hidingOne.cards).length, 20);
});
