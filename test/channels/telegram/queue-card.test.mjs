// Telegram: the same queue receipt as an inline-keyboard card (qm1 buttons),
// its two press paths, and the declared degradation when the card cannot be
// edited. Telegram's fake Bot API records the exact payloads, so the assertions
// can read the card text, the keyboard and the edit that retires it.

import assert from 'node:assert/strict';
import test from 'node:test';

import { setImHostLanguage } from '../../../src/channels/shared/i18n.mjs';
import { TelegramHarnessBridge } from '../../../src/channels/telegram/telegram-bridge.mjs';
import {
  TelegramBotClient,
  normalizeTelegramUpdate,
} from '../../../src/channels/telegram/telegram-runtime.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function bounded(promise, message, timeoutMs = 1_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function memoryState() {
  const sessions = new Map();
  const seen = new Set();
  return {
    sessionFor: (key) => sessions.get(key) ?? null,
    setSession: async (key, value) => sessions.set(key, value),
    clearSession: async (key) => sessions.delete(key),
    hasSeen: (id) => seen.has(id),
    markSeen: async (id) => seen.add(id),
  };
}

function incoming(updateId, text, { chatId = 42, threadId = 66 } = {}) {
  return normalizeTelegramUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      ...(threadId === undefined ? {} : { message_thread_id: threadId }),
      chat: { id: chatId, type: 'private' },
      from: { id: chatId },
      text,
    },
  }, { botId: '123456789' });
}

function telegramFixture({
  steerResult = true,
  stopResult = true,
  failCardSend = false,
  failCardEdit = false,
  trackSteer = false,
} = {}) {
  const sent = [];
  const edits = [];
  const deleted = [];
  const acknowledgements = [];
  const keyboardEdits = [];
  const steers = [];
  const stops = [];
  const asked = [];
  const reactions = [];
  const watchers = [];
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const session = {
    sessionExists: async () => true,
    ask: async (text, options) => {
      asked.push(text);
      if (text === 'long task') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return `answer:${text}`;
    },
    steerActiveTurn: async (text, control, options) => {
      steers.push({ text, control });
      if (steerResult && typeof options?.onAccepted === 'function') {
        options.onAccepted({
          accepted: true, sessionId: 'session-queue-1', turn: 7,
          rpcId: `rpc-queue-${steers.length}`,
        });
      }
      return steerResult;
    },
    stopActiveTurn: async (control) => {
      stops.push({ control });
      return stopResult;
    },
  };
  const api = {
    sendChatAction: async () => true,
    setMessageReaction: async (payload) => { reactions.push(payload); return true; },
    answerCallbackQuery: async (payload) => { acknowledgements.push(payload); return true; },
    sendMessage: async (payload) => {
      if (failCardSend && payload.replyMarkup) throw new Error('inline keyboard refused');
      sent.push(payload);
      return { message_id: 900 + sent.length };
    },
    editMessageText: async (payload) => {
      if (failCardEdit) throw new Error('message edit refused');
      edits.push(payload);
      return true;
    },
    editMessageReplyMarkup: async (payload) => {
      keyboardEdits.push(payload);
      return true;
    },
    deleteMessage: async (payload) => { deleted.push(payload.messageId); return true; },
  };
  const state = memoryState();
  // The bridge resolves steer/stop through the conversation's bound session.
  void state.setSession('direct:42:66', 'session-queue-1');
  const client = new TelegramBotClient({ api, logger: { warn() {} } });
  const harness = { workspaceSession: () => session };
  if (trackSteer) {
    harness.watchHarnessEvents = ({ signal, onSessionEvent, onReconnect } = {}) => {
      watchers.push({ onSessionEvent, onReconnect, signal });
      return Promise.resolve();
    };
    harness.rpc = async () => ({ events: [] });
  }
  const bridge = new TelegramHarnessBridge({
    bot: client,
    state,
    thinkingTraces: false,
    harness,
    logger: { warn() {}, error() {} },
  });
  const pending = [];
  const finish = async () => {
    releaseFirst.resolve();
    await Promise.allSettled(pending);
  };
  return {
    bridge, state, sent, edits, deleted, acknowledgements, keyboardEdits, steers, stops, asked,
    reactions, watchers,
    firstStarted, releaseFirst, pending, finish,
    queueCards() { return sent.filter((entry) => entry.replyMarkup); },
    textSends() { return sent.filter((entry) => !entry.replyMarkup); },
    press(data, { senderId = '42', kind = 'direct', conversationId = '42:66' } = {}) {
      return bridge.acceptCallback({
        conversationId,
        senderId,
        messageId: 'cb-message',
        kind,
        data,
        callbackQueryId: 'cb-1',
        replyTarget: { chatId: 42, messageThreadId: 66 },
      });
    },
  };
}

function cardButtons(card) {
  return (card.replyMarkup?.inline_keyboard ?? []).flat();
}

async function queueOne(f, { text = '把首页也改成深色', updateId = 101 } = {}) {
  const prompt = f.bridge.accept(incoming(100, 'long task'));
  f.pending.push(prompt);
  await bounded(f.firstStarted.promise, 'the long task never started');
  const followUp = f.bridge.accept(incoming(updateId, text));
  f.pending.push(followUp);
  await bounded((async () => {
    while (f.queueCards().length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  })(), 'no queue receipt card was sent');
  return { prompt, followUp, card: f.queueCards()[0] };
}

test('a queued Telegram message gets an inline-keyboard card with every field', async (t) => {
  const f = telegramFixture();
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  assert.equal(card.messageThreadId, 66, 'the receipt lands in the original topic');
  assert.match(card.text, /^消息已排队$/mu);
  assert.match(card.text, /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(card.text, /当前任务：session-[a-z0-9]+…（已运行 \d+ 秒）/u);
  assert.match(card.text, /消息预览：把首页也改成深色/u);
  assert.match(card.text, /机器人：Telegram机器人/u);
  assert.match(card.text, /排队时间：\d{2}:\d{2}:\d{2}/u);
  assert.doesNotMatch(card.text, /发送 \/steer 内容/u);

  const buttons = cardButtons(card);
  assert.deepEqual(buttons.map((button) => button.text), ['插话发送', '停止当前并立即运行']);
  assert.match(buttons[0].callback_data, /^qm1\|[A-Za-z0-9_-]{1,32}\|steer$/u);
  assert.match(buttons[1].callback_data, /^qm1\|[A-Za-z0-9_-]{1,32}\|run$/u);
  assert.equal(buttons[0].callback_data.split('|')[1], buttons[1].callback_data.split('|')[1]);
  assert.ok(card.replyToMessageId, 'the receipt replies to the queued message, not the placeholder');

  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
});

test('a qm1 steer press injects the queued text and edits the card to "sent as guidance"', async (t) => {
  const f = telegramFixture();
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  const steerData = cardButtons(card).find((button) => button.callback_data.endsWith('|steer')).callback_data;

  await bounded(f.press(steerData), 'the steer press did not settle');
  assert.equal(f.steers.length, 1);
  assert.equal(f.steers[0].text, '把首页也改成深色');
  assert.equal(f.steers[0].control.key, 'direct:42:66', 'the press acts on this conversation');
  assert.equal(f.acknowledgements.length, 1, 'the client spinner is acknowledged first');

  await bounded((async () => {
    while (f.edits.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  })(), 'the card was not edited after steering');
  assert.equal(f.edits[0].messageId, 902, 'the receipt card itself is edited');
  assert.match(f.edits[0].text, /已插话发送/u);
  assert.deepEqual(f.edits[0].replyMarkup, { inline_keyboard: [] }, 'the keyboard is retired');

  await bounded(f.press(steerData), 'the repeated press did not settle');
  assert.equal(f.steers.length, 1, 'a repeated press is never re-submitted');
  assert.ok(f.textSends().some((entry) => /该操作已处理，无需重复操作。/u.test(entry.text)),
    'the repeated press is answered with the shared already-handled notice');

  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
});

test('a qm1 run press stops the turn and the started receipt is not overwritten', async (t) => {
  const f = telegramFixture();
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  const runData = cardButtons(card).find((button) => button.callback_data.endsWith('|run')).callback_data;

  await bounded(f.press(runData), 'the run press did not settle');
  assert.equal(f.stops.length, 1);
  assert.equal(f.stops[0].control.key, 'direct:42:66');
  await bounded((async () => {
    while (f.edits.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  })());
  assert.equal(f.edits[0].text, '已停止当前任务，本条已开始执行');
  assert.deepEqual(f.edits[0].replyMarkup, { inline_keyboard: [] });

  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.edits.length, 1, 'runRequested keeps the promised receipt on the card');
});

test('starting a queued Telegram message edits its card to "started"', async (t) => {
  const f = telegramFixture();
  t.after(async () => { await f.finish(); });
  const { prompt, followUp } = await queueOne(f);
  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
  await bounded((async () => {
    while (f.edits.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  })(), 'the card was not edited when the message started');
  assert.equal(f.edits[0].messageId, 902);
  assert.match(f.edits[0].text, /排队消息已开始执行/u);
  assert.deepEqual(f.edits[0].replyMarkup, { inline_keyboard: [] });
});

test('a failed card edit degrades to a text status message', async (t) => {
  const f = telegramFixture({ failCardEdit: true });
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  const steerData = cardButtons(card).find((button) => button.callback_data.endsWith('|steer')).callback_data;
  await bounded(f.press(steerData), 'the steer press did not settle');
  assert.equal(f.steers.length, 1);
  await bounded((async () => {
    while (!f.textSends().some((entry) => /已插话发送/u.test(entry.text))) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })(), 'a refused card edit must still tell the user the state changed');
  assert.equal(f.edits.length, 0);
  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
});

test('a card that cannot be sent falls back to the text receipt', async (t) => {
  const f = telegramFixture({ failCardSend: true });
  t.after(async () => { await f.finish(); });
  const prompt = f.bridge.accept(incoming(100, 'long task'));
  f.pending.push(prompt);
  await bounded(f.firstStarted.promise, 'the long task never started');
  const followUp = f.bridge.accept(incoming(101, '把首页也改成深色'));
  f.pending.push(followUp);
  await bounded((async () => {
    while (!f.textSends().some((entry) => /消息已排队/u.test(entry.text))) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })(), 'no text receipt was delivered when the card could not be sent');
  const receipt = f.textSends().find((entry) => /消息已排队/u.test(entry.text));
  assert.ok(receipt, 'the fallback keeps the receipt title');
  assert.match(receipt.text, /本话题排队：第 1 条 \/ 共 1 条/u);
  assert.match(receipt.text, /消息预览：把首页也改成深色/u);
  assert.ok(receipt.text.endsWith('发送 /steer 内容 可插话；发送 /stop 可停止当前任务。'),
    'the text fallback adds the command hint');
  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
});

test('the queue receipt is sent in the configured interface language', async (t) => {
  setImHostLanguage('en');
  t.after(() => setImHostLanguage('zh'));
  const f = telegramFixture();
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  assert.match(card.text, /^Message queued$/mu);
  assert.deepEqual(cardButtons(card).map((button) => button.text),
    ['Send as guidance', 'Stop current and run now']);
  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
});

test('a qm1 steer press hands the queued message 👀 to the receipt, not the queue lane', async (t) => {
  const f = telegramFixture({ trackSteer: true });
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  const steerData = cardButtons(card).find((button) => button.callback_data.endsWith('|steer')).callback_data;

  const queuedOps = () => f.reactions.filter((entry) => entry.messageId === 101);
  assert.deepEqual(queuedOps().map((entry) => entry.emoji), ['👀'],
    'a queued message keeps the arrival mark (queue mode is not deferred)');

  await bounded(f.press(steerData), 'the steer press did not settle');
  assert.equal(f.steers.length, 1);
  assert.equal(queuedOps().length, 1, 'accepting the steer adds no second reaction');

  // The queue lane reaches the steered message when the first turn ends: it must
  // skip without clearing the receipt-owned mark.
  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(queuedOps().length, 1, 'the skipped queue lane never clears 👀');

  // Consumption settles it (Telegram has no success emoji: the 👀 is removed).
  f.watchers[0].onSessionEvent({
    sessionId: 'session-queue-1',
    event: { type: 'user/message', data: { source: { rpcId: 'rpc-queue-1' } } },
  });
  await bounded((async () => {
    while (!(queuedOps().length === 2 && queuedOps()[1].emoji === undefined)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })(), 'consumption never settled the queued mark');
});

test('a qm1 steer press that consumes first leaves the late queue lane a no-op', async (t) => {
  const f = telegramFixture({ trackSteer: true });
  t.after(async () => { await f.finish(); });
  const { prompt, followUp, card } = await queueOne(f);
  const steerData = cardButtons(card).find((button) => button.callback_data.endsWith('|steer')).callback_data;
  await bounded(f.press(steerData), 'the steer press did not settle');

  f.watchers[0].onSessionEvent({
    sessionId: 'session-queue-1',
    event: { type: 'user/message', data: { source: { rpcId: 'rpc-queue-1' } } },
  });
  await bounded((async () => {
    while (f.reactions.filter((entry) => entry.messageId === 101).length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })(), 'consumption never settled the queued mark');

  f.releaseFirst.resolve();
  await Promise.all([prompt, followUp]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.reactions.filter((entry) => entry.messageId === 101).length, 2,
    'one mark, one settler: the queue lane adds nothing after the receipt settled');
});
