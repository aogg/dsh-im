import assert from 'node:assert/strict';
import test from 'node:test';

import { ACTION_CARD_STATUS, ActionCardRegistry } from '../../../src/channels/shared/action-card.mjs';
import { NOTIFICATION_ACTION_CALLBACK_NAMESPACE as NS } from '../../../src/channels/shared/notification-actions.mjs';
import { TelegramNotificationCard } from '../../../src/channels/telegram/notification-card.mjs';

const TARGET = Object.freeze({ chatId: '42', kind: 'user' });

/** Normalized buttons as the delivery service hands them to the channel. */
function buttons() {
  return [
    { id: 'continue', label: '继续', style: 'primary', kind: 'command', once: false, command: 'continue' },
    { id: 'status', label: '状态', style: 'secondary', kind: 'command', once: false, command: 'status' },
    { id: 'log', label: '查看日志', style: 'secondary', kind: 'url', once: false, url: 'https://ci.example.com/j/42' },
    { id: 'rerun', label: '重跑构建', style: 'secondary', kind: 'callback', once: true, owner: 'ci-pipeline', payload: { jobId: 42 } },
  ];
}

function actions(overrides = {}) {
  return { notificationId: 'notice-1', sessionId: 'session-1', buttons: buttons(), ...overrides };
}

/** Minimal Bot API surface the notification card depends on. */
function fakeBot({ sendFails = false } = {}) {
  const sent = [];
  const edits = [];
  const updates = [];
  return {
    sent,
    edits,
    updates,
    async sendInteractionCard(target, payload) {
      sent.push({ target, payload });
      if (sendFails) throw new Error('telegram is down');
      return { providerMessageIds: [`777${sent.length}`] };
    },
    async editInteractionCard(target, messageId, payload) {
      edits.push({ target, messageId, payload });
    },
    async updateInteractionCard(target, messageId, payload) {
      updates.push({ target, messageId, payload });
    },
  };
}

/** A deterministic registry, so callback data can be asserted exactly. */
function fixedNonceCard(nonce = 'nonce-1') {
  const registry = new ActionCardRegistry({ createNonce: () => nonce });
  return new TelegramNotificationCard({ registry });
}

function keyboardOf(sent) {
  return sent.payload.markup.inline_keyboard.flat();
}

function pressOf(encoded, senderId = 'owner-1') {
  return {
    data: encoded,
    senderId,
    kind: 'direct',
  };
}

function pressFor(card, actionId, bot) {
  // The encoded value is what Telegram sends back; rebuild it from the keyboard
  // actually rendered so the test never guesses at the channel's encoding.
  const button = keyboardOf(bot.sent.at(-1))
    .find((candidate) => candidate.callback_data?.endsWith(`|${actionId}`));
  assert.ok(button, `no keyboard button for ${actionId}`);
  return button.callback_data;
}

const OWNER_ACCESS = Object.freeze({ isPrivileged: () => true });

function silentLogger() {
  const warnings = [];
  return { warnings, debug() {}, warn: (...args) => warnings.push(args.join(' ')) };
}

test('present renders one keyboard row with nx1 callback data and url buttons as links', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();

  const result = await card.present({ bot, target: TARGET, text: '✅ 任务完成', actions: actions() });

  assert.equal(result.sent, true);
  assert.equal(result.messageId, '7771');
  assert.deepEqual(result.cardRef, { nonce: 'nonce-1', notificationId: 'notice-1', messageId: '7771' });
  assert.equal(bot.sent.length, 1);
  assert.deepEqual(bot.sent[0].payload.text, '✅ 任务完成');
  const keyboard = keyboardOf(bot.sent[0]);
  assert.equal(keyboard.length, 4);
  assert.deepEqual(keyboard.map((entry) => entry.text), ['继续', '状态', '查看日志', '重跑构建']);
  const [continueButton, statusButton, logButton, rerunButton] = keyboard;
  for (const [button, actionId] of [
    [continueButton, 'continue'],
    [statusButton, 'status'],
    [rerunButton, 'rerun'],
  ]) {
    assert.equal(button.callback_data, NS.encode({ nonce: 'nonce-1', action: actionId }));
    assert.deepEqual(NS.parse(button.callback_data), { nonce: 'nonce-1', action: actionId });
  }
  assert.equal(logButton.url, 'https://ci.example.com/j/42');
  assert.equal(logButton.callback_data, undefined, 'url buttons open a link, no callback');
});

test('present declines cards it cannot carry so the caller keeps the plain text', async () => {
  const card = new TelegramNotificationCard();
  const bot = fakeBot();
  assert.equal(
    await card.present({ bot, target: TARGET, text: 'x'.repeat(card.maxCardChars + 1), actions: actions() }),
    null,
    'an oversized body falls back to the plain-text send',
  );
  assert.equal(
    await card.present({ bot, target: TARGET, text: 'ok', actions: actions({ buttons: [] }) }),
    null,
    'no buttons means no card',
  );
  assert.equal(
    await card.present({ bot: {}, target: TARGET, text: 'ok', actions: actions() }),
    null,
    'a bot without card capability means no card',
  );
  assert.equal(bot.sent.length, 0);
});

test('a card send failure revokes its nonce before the caller falls back', async () => {
  const card = fixedNonceCard('nonce-one');
  const bot = fakeBot({ sendFails: true });
  await assert.rejects(
    card.present({ bot, target: TARGET, text: 'ok', actions: actions() }),
    /telegram is down/u,
  );
  // The registry kept the entry so a replayed press is answered, not dispatched.
  const entry = card.registry.get('nonce-one');
  assert.equal(entry.status, ACTION_CARD_STATUS.REVOKED);
  assert.equal(card.registry.claim('nonce-one').status, ACTION_CARD_STATUS.REVOKED);
});

test('a callback press calls the provider once, edits the receipt and retires siblings', async () => {
  const registry = new ActionCardRegistry({ createNonce: (() => {
    let index = 0;
    return () => `nonce-${++index}`;
  })() });
  const card = new TelegramNotificationCard({ registry, logger: silentLogger() });
  // One bridge = one bot; a fan-out sends two cards for the same notification
  // to different chats of that bot.
  const bot = fakeBot();

  await card.present({
    bot, target: { chatId: '43' }, text: '✅ 任务完成', actions: actions(),
  });
  await card.present({
    bot, target: TARGET, text: '✅ 任务完成', actions: actions(),
  });

  const handleCalls = [];
  const answers = [];
  const provider = {
    handle: async (press) => {
      handleCalls.push(press);
      return { ok: true, text: '已重新排队', edit: { appendText: '已重新排队：job#43' } };
    },
  };

  const first = await card.handlePress(pressOf(pressFor(card, 'rerun', bot)), {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: (owner) => (owner === 'ci-pipeline' ? provider : null),
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });

  assert.deepEqual(first, { handled: true, status: ACTION_CARD_STATUS.RESOLVED });
  assert.equal(handleCalls.length, 1);
  assert.equal(handleCalls[0].notificationId, 'notice-1');
  assert.equal(handleCalls[0].actionId, 'rerun');
  assert.deepEqual(handleCalls[0].payload, { jobId: 42 });
  assert.deepEqual(answers, ['已重新排队']);
  assert.equal(bot.edits.length, 1);
  assert.match(bot.edits[0].payload.text, /已重新排队：job#43/u);
  assert.deepEqual(bot.edits[0].payload.markup, { inline_keyboard: [] });
  // The sibling card for the same notification loses only its keyboard.
  assert.equal(bot.updates.length, 1);
  assert.equal(bot.updates[0].messageId, 7771, 'the Bot API takes the numeric message id');
  assert.deepEqual(bot.updates[0].payload, { markup: { inline_keyboard: [] } });

  // A second press of the same card is answered, never dispatched twice.
  answers.length = 0;
  await card.handlePress(pressOf(pressFor(card, 'rerun', bot)), {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: () => provider,
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });
  assert.equal(handleCalls.length, 1);
  assert.equal(answers.length, 1);
  assert.match(answers[0], /无需重复操作/u);
});

test('a plain command button replays the whitelisted command on every press', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();
  await card.present({ bot, target: TARGET, text: '✅ 任务完成', actions: actions() });

  const commands = [];
  const options = {
    bot,
    accessPolicy: OWNER_ACCESS,
    answer: () => {},
    runCommand: (text, extra) => commands.push([text, extra]),
    logger: silentLogger(),
  };
  const press = pressOf(pressFor(card, 'continue', bot));
  await card.handlePress(press, options);
  await card.handlePress(press, options);
  assert.deepEqual(commands.map(([text]) => text), ['/steer 继续', '/steer 继续']);
});

test('a copy-session-id press sends the bare id on a line of its own and keeps the card pressable', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();
  await card.present({
    bot,
    target: TARGET,
    text: '✅ 任务完成',
    actions: actions({
      buttons: [
        { id: 'copy-session-id', label: '复制会话ID', style: 'secondary', kind: 'command', once: false, command: 'copy-session-id' },
        { id: 'status', label: '状态', style: 'secondary', kind: 'command', once: false, command: 'status' },
      ],
    }),
  });

  const answers = [];
  const options = {
    bot,
    accessPolicy: OWNER_ACCESS,
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  };
  // The press data comes from the card keyboard; capture it before the reply
  // message lands, since pressFor reads the last sent payload.
  const press = pressOf(pressFor(card, 'copy-session-id', bot));
  const result = await card.handlePress(press, options);

  assert.deepEqual(result, { handled: true, status: 'dispatched' });
  // One extra plain message with the bare id alone, no keyboard attached and
  // no markup marker that a copy would drag along.
  assert.equal(bot.sent.length, 2);
  assert.equal(bot.sent[1].payload.text, 'session-1');
  assert.equal(bot.sent[1].payload.markup, undefined);
  assert.deepEqual(answers, ['已发送会话ID']);
  assert.equal(card.registry.get('nonce-1').status, ACTION_CARD_STATUS.ACTIVE);

  // Re-pressable: the second press replies again instead of hitting a claim.
  await card.handlePress(press, options);
  assert.equal(bot.sent.length, 3);
  assert.equal(bot.sent[2].payload.text, 'session-1');
});

test('an owner-refused press answers without consuming the callback', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();
  await card.present({ bot, target: TARGET, text: '✅ 任务完成', actions: actions() });
  const answers = [];
  let handleCalls = 0;
  const provider = { handle: async () => { handleCalls += 1; return { ok: true }; } };

  const press = pressOf(pressFor(card, 'rerun', bot), 'stranger');
  await card.handlePress(press, {
    bot,
    accessPolicy: null,
    resolveProvider: () => provider,
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });
  assert.equal(handleCalls, 0);
  assert.match(answers[0], /只有机器人所有者/u);
  assert.equal(card.registry.get('nonce-1').status, ACTION_CARD_STATUS.ACTIVE);

  await card.handlePress({ ...press, senderId: 'owner-1' }, {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: () => provider,
    answer: () => {},
    logger: silentLogger(),
  });
  assert.equal(handleCalls, 1, 'the owner press still wins the single claim');
});

test('a provider that throws clears the keyboard and answers the shared failure text', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();
  await card.present({ bot, target: TARGET, text: '✅ 任务完成', actions: actions() });
  const answers = [];

  await card.handlePress(pressOf(pressFor(card, 'rerun', bot)), {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: () => ({ handle: async () => { throw new Error('boom'); } }),
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });
  assert.match(answers.at(-1), /操作处理失败/u);
  assert.equal(card.registry.get('nonce-1').status, ACTION_CARD_STATUS.STALE);
  assert.equal(bot.updates.length, 1);
  assert.deepEqual(bot.updates[0].payload, { markup: { inline_keyboard: [] } });
});

test('a retryable provider failure restores the keyboard for the next press', async () => {
  const card = fixedNonceCard();
  const bot = fakeBot();
  await card.present({ bot, target: TARGET, text: '✅ 任务完成', actions: actions() });
  let attempts = 0;
  const answers = [];

  const result = await card.handlePress(pressOf(pressFor(card, 'rerun', bot)), {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: () => ({
      handle: async () => {
        attempts += 1;
        return attempts === 1
          ? { ok: false, retryable: true, text: '链路抖动，请重试' }
          : { ok: true, text: '好了' };
      },
    }),
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'retryable' });
  assert.deepEqual(answers, ['链路抖动，请重试']);
  assert.deepEqual(bot.updates, [], 'no terminal keyboard edit on a retryable failure');
  assert.equal(card.registry.get('nonce-1').status, ACTION_CARD_STATUS.ACTIVE);

  await card.handlePress(pressOf(pressFor(card, 'rerun', bot)), {
    bot,
    accessPolicy: OWNER_ACCESS,
    resolveProvider: () => ({ handle: async () => ({ ok: true, text: '好了' }) }),
    answer: (text) => answers.push(text),
    logger: silentLogger(),
  });
  assert.equal(answers.at(-1), '好了');
  assert.equal(bot.edits.length, 1);
});

test('payloads from other keyboards are left to their own branches', async () => {
  const card = new TelegramNotificationCard();
  const handled = await card.handlePress({ data: 'q|nonce|0|1', senderId: 'owner-1' }, {
    bot: fakeBot(),
    accessPolicy: OWNER_ACCESS,
    logger: silentLogger(),
  });
  assert.equal(handled, false);
});
