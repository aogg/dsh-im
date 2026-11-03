import assert from 'node:assert/strict';
import test from 'node:test';

import { stripBotAddressPrefix } from '../../../src/channels/shared/bot-address.mjs';
import { parseNewCommand } from '../../../src/channels/shared/new-command.mjs';

/** The bot's display name as Feishu reports it in the mention entry. */
const BOT_NAMES = ['AI 助手，杂项'];

/** The exact body a Feishu reader produced (mention placeholder at the end). */
const PRODUCTION_TEXT =
  '@ AI 助手，杂项  /new zd   刚这个消息还是没有新建话题要和/new一样不管/new 后面是什么内容  @_user_1';

/** What the channel layer hands the helper after removing mention placeholders. */
const PRODUCTION_BODY = PRODUCTION_TEXT.replaceAll('@_user_1', '');

test('a plain-text bot name in front of a command is removed (production text)', () => {
  const stripped = stripBotAddressPrefix(PRODUCTION_BODY, BOT_NAMES);
  assert.ok(stripped.startsWith('/new'), `expected a leading /new, got ${JSON.stringify(stripped)}`);
  const parsed = parseNewCommand(stripped);
  assert.equal(parsed.matched, true);
  assert.ok(parsed.title && parsed.title.startsWith('zd '), `expected a title, got ${parsed.title}`);
  assert.equal(stripped, '/new zd   刚这个消息还是没有新建话题要和/new一样不管/new 后面是什么内容  ');
});

test('the address may be glued to the command or separated by any client punctuation', () => {
  for (const text of [
    '@ AI 助手，杂项 /new',
    '@AI 助手，杂项 /new',
    '@AI 助手，杂项/new',
    '@AI 助手，杂项，/new',
    '@AI助手，杂项 /new',
    '@AI 助手，杂项， /new',
    '＠AI 助手，杂项 /new',
  ]) {
    assert.equal(stripBotAddressPrefix(text, BOT_NAMES), '/new', text);
  }
});

test('a bare command after the address keeps the bare command semantics', () => {
  assert.deepEqual(parseNewCommand(stripBotAddressPrefix('@ AI 助手，杂项 /new', BOT_NAMES)), {
    matched: true,
    title: null,
  });
});

test('other addressees, mid-text mentions and longer words are never stripped', () => {
  // Another member's address is not this bot.
  assert.equal(stripBotAddressPrefix('@张三 /new', BOT_NAMES), '@张三 /new');
  // An "@" after the start of the body belongs to the reader's own words.
  assert.equal(
    stripBotAddressPrefix('你好 @ AI 助手，杂项 /new', BOT_NAMES),
    '你好 @ AI 助手，杂项 /new',
  );
  // The bot name is only a prefix of a longer word: stripping would mangle it.
  assert.equal(
    stripBotAddressPrefix('@AI 助手，杂项组 /new', BOT_NAMES),
    '@AI 助手，杂项组 /new',
  );
  for (const text of ['@张三 /new', '你好 @ AI 助手，杂项 /new', '@AI 助手，杂项组 /new']) {
    assert.equal(parseNewCommand(stripBotAddressPrefix(text, BOT_NAMES)).matched, false, text);
  }
});

test('/newxxx stays an ordinary prompt even behind the bot name', () => {
  assert.equal(stripBotAddressPrefix('/newxxx', BOT_NAMES), '/newxxx');
  assert.equal(parseNewCommand(stripBotAddressPrefix('/newxxx', BOT_NAMES)).matched, false);
  const glued = stripBotAddressPrefix('@AI 助手，杂项/newxxx', BOT_NAMES);
  assert.equal(glued, '/newxxx');
  assert.equal(parseNewCommand(glued).matched, false);
});

test('the longest matching name wins over a prefix of it', () => {
  const names = ['AI 助手', 'AI 助手，杂项'];
  // The shorter name would leave "，杂项 /new 标题" behind; longest-first removes
  // the whole address.
  assert.equal(stripBotAddressPrefix('@ AI 助手，杂项 /new 标题', names), '/new 标题');
});

test('repeated addresses are peeled layer by layer, bounded to three', () => {
  assert.equal(stripBotAddressPrefix('@AI 助手 @AI 助手 /new', ['AI 助手']), '/new');
  assert.equal(
    stripBotAddressPrefix('@AI 助手 @AI 助手 @AI 助手 @AI 助手 /new', ['AI 助手']),
    '@AI 助手 /new',
    'only three address layers are peeled',
  );
});

test('without a resolved bot name nothing is guessed or removed', () => {
  for (const names of [undefined, null, [], [''], ['   '], [7]]) {
    assert.equal(
      stripBotAddressPrefix('@ AI 助手，杂项 /new', names),
      '@ AI 助手，杂项 /new',
      JSON.stringify(names),
    );
  }
  assert.equal(stripBotAddressPrefix(undefined, BOT_NAMES), undefined);
  assert.equal(stripBotAddressPrefix('', BOT_NAMES), '');
  assert.equal(stripBotAddressPrefix(7, BOT_NAMES), 7);
});
