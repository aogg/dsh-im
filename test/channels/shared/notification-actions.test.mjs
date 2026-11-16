import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACTION_CARD_STATUS,
  ActionCardRegistry,
  actionCardStateText,
} from '../../../src/channels/shared/action-card.mjs';
import { t } from '../../../src/channels/shared/i18n.mjs';
import {
  NOTIFICATION_ACTION_CALLBACK_NAMESPACE,
  NOTIFICATION_ACTION_COMMANDS,
  NOTIFICATION_ACTION_LABEL_MAX_BYTES,
  NOTIFICATION_ACTION_LABEL_MAX_CHARS,
  NOTIFICATION_ACTION_MAX_BUTTONS,
  NOTIFICATION_ACTION_MAX_LABEL_CHARS,
  NOTIFICATION_ACTION_PAYLOAD_MAX_BYTES,
  NOTIFICATION_ACTION_SESSION_ID_PATTERN,
  NOTIFICATION_ACTION_TTL_MS_MAX,
  NOTIFICATION_ACTION_URL_MAX_CHARS,
  evaluateNotificationPressAccess,
  handleNotificationPress,
  mergeActionButtons,
  notificationActionFallbackLine,
  normalizeNotificationActions,
  notificationCommandText,
  notificationSessionIdReplyText,
  notificationPressFailureText,
  parseNotificationActionPress,
} from '../../../src/channels/shared/notification-actions.mjs';

const SESSION_ID = '01JABCDEF0123456789';

/** A minimal valid command button; each test overrides only what it probes. */
function button(overrides = {}) {
  return {
    id: 'status',
    label: '状态',
    kind: 'command',
    command: 'status',
    ...overrides,
  };
}

/** Normalize one button list through the public entry point. */
function normalize(buttons, options = {}) {
  return normalizeNotificationActions({ buttons }, options);
}

function rejectsCode(code, pattern = null) {
  return (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

function silentLogger() {
  const lines = [];
  const at = (level) => (...args) => lines.push([level, ...args]);
  return { lines, debug: at('debug'), warn: at('warn'), info: at('info'), error: at('error') };
}

function recordingRegistry() {
  return new ActionCardRegistry({ createNonce: (() => {
    let index = 0;
    return () => `nonce-${++index}`;
  })() });
}

/** Issue one notification card carrying the buttons under test. */
function issueNotificationCard(registry, buttons, payload = {}) {
  return registry.issue({
    conversationKey: 'notification:1',
    kind: 'notification',
    supersede: false,
    payload: {
      notificationId: 'notice-1',
      buttons,
      sessionId: SESSION_ID,
      text: '任务完成',
      messageId: '4242',
      ...payload,
    },
  });
}

function pressOf(entry, actionId) {
  return {
    data: NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({ nonce: entry.nonce, action: actionId }),
    senderId: 'owner-1',
    providerMessageId: '4242',
  };
}

const ALLOWED_ACCESS = Object.freeze({ callbackAllowed: true, commandAllowed: true });

// ── §4.1 descriptor normalization ──────────────────────────────────────────

test('a legal descriptor set normalizes, freezes and applies kind-based defaults', () => {
  const normalized = normalizeNotificationActions({
    notificationId: 'notice-1',
    ttlMs: 60_000,
    sessionId: SESSION_ID,
    buttons: [
      {
        id: 'rerun',
        label: '重跑构建',
        style: 'primary',
        kind: 'callback',
        owner: 'ci-pipeline',
        payload: { jobId: 42 },
      },
      button({ id: 'help', label: '帮助', command: 'help' }),
      { id: 'log', label: '查看日志', kind: 'url', url: 'https://ci.example.com/j/42' },
      button({ id: 'session', label: '打开会话', command: 'open-session' }),
    ],
  }, { hasProvider: (owner) => owner === 'ci-pipeline' });

  assert.equal(normalized.notificationId, 'notice-1');
  assert.equal(normalized.ttlMs, 60_000);
  assert.equal(normalized.sessionId, SESSION_ID);
  assert.equal(normalized.buttons.length, 4);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.buttons), true);
  assert.equal(Object.isFrozen(normalized.buttons[0]), true);

  const [callback, command, url, openSession] = normalized.buttons;
  assert.deepEqual(callback, {
    id: 'rerun',
    label: '重跑构建',
    style: 'primary',
    kind: 'callback',
    once: true,
    owner: 'ci-pipeline',
    payload: { jobId: 42 },
  });
  assert.equal(command.style, 'secondary', 'style defaults to secondary');
  assert.equal(command.once, false, 'command buttons stay re-pressable by default');
  assert.equal(url.once, false, 'url buttons stay re-pressable by default');
  assert.equal(openSession.command, 'open-session');
});

test('a generated notification id and a clamped TTL fill the optional fields', () => {
  const normalized = normalizeNotificationActions({ ttlMs: Number.MAX_SAFE_INTEGER, buttons: [button()] }, {
    createId: () => 'generated-id',
  });
  assert.equal(normalized.notificationId, 'generated-id');
  assert.equal(normalized.ttlMs, NOTIFICATION_ACTION_TTL_MS_MAX);
  assert.equal(normalized.sessionId, undefined);
});

test('action ids outside ^[a-z][a-z0-9_-]{0,15}$ are rejected one by one', () => {
  for (const id of ['', 'A', '1abc', 'a'.repeat(17), 'rerun!', 're run', '-abc', '_abc']) {
    assert.throws(
      () => normalize([button({ id })]),
      rejectsCode('action-invalid', /\.id is invalid/u),
      `id rejected: ${JSON.stringify(id)}`,
    );
  }
  for (const id of ['a', 'a1', 'rerun-2', 'open_session', 'a'.repeat(16)]) {
    assert.equal(normalize([button({ id })]).buttons[0].id, id);
  }
});

test('labels are 1..24 characters, at most 72 UTF-8 bytes and single-line', () => {
  // 24 CJK characters are exactly 72 bytes: the widest legal label.
  const widest = '汉'.repeat(24);
  assert.equal(normalize([button({ label: widest })]).buttons[0].label, widest);
  assert.equal(Buffer.byteLength(widest, 'utf8'), NOTIFICATION_ACTION_LABEL_MAX_BYTES);
  // Emoji are two UTF-16 code units each, so twelve of them already fill the
  // 24-character budget.
  assert.equal(normalize([button({ label: '😀'.repeat(12) })]).buttons[0].label.length, 24);

  for (const label of [
    '',
    'a'.repeat(NOTIFICATION_ACTION_LABEL_MAX_CHARS + 1),
    '汉'.repeat(NOTIFICATION_ACTION_LABEL_MAX_CHARS + 1),
    '😀'.repeat(13),
    '重跑\n构建',
    '重跑\u0000构建',
    '重跑\t构建',
    7,
    null,
  ]) {
    assert.throws(
      () => normalize([button({ label })]),
      rejectsCode('action-invalid', /\.label is invalid/u),
      `label rejected: ${JSON.stringify(label)}`,
    );
  }
});

test('payloads are JSON values within 512 bytes and free of control characters', () => {
  assert.deepEqual(
    normalize([button({
      kind: 'callback', owner: 'ci-pipeline', payload: { jobId: 42, note: 'ok' },
    })]).buttons[0].payload,
    { jobId: 42, note: 'ok' },
  );
  assert.deepEqual(
    normalize([button({ kind: 'callback', owner: 'ci-pipeline' })]).buttons[0].payload,
    {},
    'a missing payload normalizes to an empty object',
  );
  const big = 'x'.repeat(NOTIFICATION_ACTION_PAYLOAD_MAX_BYTES);
  assert.throws(
    () => normalize([button({ kind: 'callback', owner: 'ci-pipeline', payload: { big } })]),
    rejectsCode('action-invalid', /payload is too large or contains control characters/u),
  );
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(
    () => normalize([button({ kind: 'callback', owner: 'ci-pipeline', payload: cyclic })]),
    rejectsCode('action-invalid', /payload must be JSON-serializable/u),
  );
  // Properties JSON cannot represent are dropped, not rejected: the normalized
  // value is exactly what the provider would receive.
  assert.deepEqual(
    normalize([button({
      kind: 'callback',
      owner: 'ci-pipeline',
      payload: { keep: 1, missing: undefined, handler: () => {} },
    })]).buttons[0].payload,
    { keep: 1 },
  );
});

test('payload control characters are rejected wherever they hide in the value', () => {
  // Regression: the check used to run on JSON.stringify output, which always
  // escapes U+0000-U+001F, so every one of these was silently accepted.
  for (const payload of [
    { text: 'a\u0001b' },
    { text: '重跑\n构建' },
    { nested: { text: 'a\u0000b' } },
    { list: ['ok', { deep: 'x\u001f' }] },
    { 'bad\u0001key': 'ok' },
    { outer: [{ 'inner\nkey': 'ok' }] },
  ]) {
    assert.throws(
      () => normalize([button({ kind: 'callback', owner: 'ci-pipeline', payload })]),
      rejectsCode('action-invalid', /payload is too large or contains control characters/u),
      `payload rejected: ${JSON.stringify(payload)}`,
    );
  }
  // Printable whitespace-adjacent characters above U+001F stay legal.
  assert.deepEqual(
    normalize([button({ kind: 'callback', owner: 'ci-pipeline', payload: { text: 'line one line two' } })])
      .buttons[0].payload,
    { text: 'line one line two' },
  );
});

test('url buttons accept only https without embedded credentials', () => {
  const accepted = 'https://ci.example.com/j/42';
  assert.equal(
    normalize([{ id: 'log', label: '日志', kind: 'url', url: accepted }]).buttons[0].url,
    accepted,
  );
  for (const url of [
    'http://ci.example.com/j/42',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'https://user:pass@ci.example.com/j/42',
    'https://user@ci.example.com/j/42',
    `https://ci.example.com/${'a'.repeat(NOTIFICATION_ACTION_URL_MAX_CHARS)}`,
    '/relative/path',
    '',
    42,
    null,
  ]) {
    assert.throws(
      () => normalize([{ id: 'log', label: '日志', kind: 'url', url }]),
      rejectsCode('action-invalid'),
      `url rejected: ${String(url).slice(0, 40)}`,
    );
  }
});

test('command buttons only accept keys from the whitelist, never command text', () => {
  for (const [key, definition] of Object.entries(NOTIFICATION_ACTION_COMMANDS)) {
    const options = definition.requiresSessionId
      ? { sessionId: SESSION_ID }
      : {};
    const normalized = normalizeNotificationActions({
      buttons: [button({ id: 'go', label: '执行', command: key })],
      ...options,
    });
    assert.equal(normalized.buttons[0].command, key);
  }
  for (const command of ['/status', '/steer 继续', 'rm -rf /', 'STATUS', '', null, 7]) {
    assert.throws(
      () => normalize([button({ command })]),
      rejectsCode('action-invalid', /command must be a whitelisted key/u),
      `command rejected: ${JSON.stringify(command)}`,
    );
  }
  // open-session / copy-session-id carry the parameter, and it is never
  // taken from callback data.
  assert.throws(
    () => normalize([button({ id: 'open', command: 'open-session' })]),
    rejectsCode('action-invalid', /needs a valid sessionId/u),
  );
  assert.throws(
    () => normalize([button({ id: 'copy', label: '复制会话ID', command: 'copy-session-id' })]),
    rejectsCode('action-invalid', /needs a valid sessionId for copy-session-id/u),
  );
  assert.throws(
    () => normalizeNotificationActions({
      buttons: [button({ id: 'open', command: 'open-session' })],
      sessionId: 'not a session id',
    }),
    rejectsCode('action-invalid', /actions.sessionId is invalid/u),
  );
  const copy = normalize([button({ id: 'copy', label: '复制会话ID', style: 'secondary', command: 'copy-session-id' })], {
    sessionId: SESSION_ID,
  });
  assert.equal(copy.buttons[0].command, 'copy-session-id', 'a valid sessionId lets the copy button through');
});

test('style, kind, once, confirm and unknown fields are each rejected', () => {
  assert.throws(
    () => normalize([button({ style: 'fancy' })]),
    rejectsCode('action-invalid', /\.style is invalid/u),
  );
  assert.throws(
    () => normalize([button({ kind: 'popup' })]),
    rejectsCode('action-invalid', /\.kind is invalid/u),
  );
  assert.throws(
    () => normalize([button({ once: 'yes' })]),
    rejectsCode('action-invalid', /\.once must be a boolean/u),
  );
  assert.throws(
    () => normalize([button({ confirm: true })]),
    rejectsCode('action-invalid', /\.confirm is not supported yet/u),
  );
  assert.throws(
    () => normalize([button({ danger: true })]),
    rejectsCode('action-invalid', /unknown field: danger/u),
  );
  assert.throws(
    () => normalizeNotificationActions({ buttons: [button()], extra: 1 }),
    rejectsCode('action-invalid', /Unknown notification actions field: extra/u),
  );
  // confirm: false is the documented default and stays legal.
  assert.equal(normalize([button({ confirm: false })]).buttons.length, 1);
});

test('callback buttons need a well-formed, registered owner and reject callback-only fields elsewhere', () => {
  for (const owner of [undefined, '', 'A', 'ci pipeline', 'c', 'ci_pipeline']) {
    assert.throws(
      () => normalize([button({ kind: 'callback', owner })]),
      rejectsCode('action-invalid', /owner is required for callback buttons/u),
      `owner rejected: ${JSON.stringify(owner)}`,
    );
  }
  assert.throws(
    () => normalize([button({ kind: 'callback', owner: 'ci-pipeline' })], {
      hasProvider: () => false,
    }),
    rejectsCode('action-provider-unknown', /Unknown notification action provider/u),
  );
  for (const extra of [
    button({ owner: 'ci-pipeline', command: 'status' }),
    { id: 'log', label: '日志', kind: 'url', url: 'https://x.example.com', owner: 'ci-pipeline' },
  ]) {
    assert.throws(
      () => normalize([extra]),
      rejectsCode('action-invalid', /callback-only fields/u),
    );
  }
});

test('the notification envelope validates ids, TTL and the buttons array', () => {
  for (const value of [null, 'buttons', 7, []]) {
    assert.throws(
      () => normalizeNotificationActions(value),
      rejectsCode('action-invalid', /must be an object/u),
    );
  }
  for (const notificationId of ['', ' ', '-abc', 'a'.repeat(129), 7, true]) {
    assert.throws(
      () => normalizeNotificationActions({ notificationId, buttons: [] }),
      rejectsCode('action-invalid', /notificationId is invalid/u),
      `notificationId rejected: ${JSON.stringify(notificationId)}`,
    );
  }
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '60000']) {
    assert.throws(
      () => normalizeNotificationActions({ ttlMs, buttons: [] }),
      rejectsCode('action-invalid', /ttlMs must be a positive number/u),
      `ttlMs rejected: ${String(ttlMs)}`,
    );
  }
  assert.throws(
    () => normalizeNotificationActions({ buttons: 'status' }),
    rejectsCode('action-invalid', /buttons must be an array/u),
  );
});

// ── §4.2 merge rules ───────────────────────────────────────────────────────

test('merging keeps the first of a duplicate id and caps the keyboard at four', () => {
  const debug = [];
  const merged = mergeActionButtons([
    [
      { id: 'continue', label: '继续' },
      { id: 'open-session', label: '打开会话' },
      { id: 'status', label: '状态' },
    ],
    [
      { id: 'continue', label: '重复的继续' },
      { id: 'menu', label: '菜单' },
      { id: 'help', label: '帮助' },
    ],
  ], { onDebug: (id, reason) => debug.push([id, reason]) });

  assert.deepEqual(merged.map((entry) => entry.id), ['continue', 'open-session', 'status', 'menu']);
  assert.equal(merged[0].label, '继续', 'the first button wins a duplicate id');
  assert.equal(merged.length, NOTIFICATION_ACTION_MAX_BUTTONS);
  assert.deepEqual(debug, [
    ['continue', 'duplicate-id'],
    ['help', 'budget-exceeded'],
  ]);
});

test('merging enforces the 96-character label budget and reports every drop', () => {
  const debug = [];
  const merged = mergeActionButtons([
    [
      { id: 'one', label: 'a'.repeat(40) },
      { id: 'two', label: 'b'.repeat(40) },
      { id: 'three', label: 'c'.repeat(40) },
    ],
  ], { onDebug: (id, reason) => debug.push([id, reason]) });
  assert.deepEqual(merged.map((entry) => entry.id), ['one', 'two']);
  assert.ok(merged.reduce((sum, entry) => sum + entry.label.length, 0) <= NOTIFICATION_ACTION_MAX_LABEL_CHARS);
  assert.deepEqual(debug, [['three', 'budget-exceeded']]);
});

test('merging tolerates empty and non-array groups', () => {
  assert.deepEqual(mergeActionButtons([]), []);
  assert.deepEqual(mergeActionButtons([null, undefined, 'x', []]), []);
});

// ── §4.4 command whitelist / §4.7 text fallback ────────────────────────────

test('command keys map to the exact whitelisted command text', () => {
  assert.equal(notificationCommandText({ command: 'status' }), '/status');
  assert.equal(notificationCommandText({ command: 'menu' }), '/menu');
  assert.equal(notificationCommandText({ command: 'help' }), '/help');
  assert.equal(notificationCommandText({ command: 'continue' }), '/steer 继续');
  assert.equal(notificationCommandText({ command: 'retry' }), '/steer 重试');
  assert.equal(
    notificationCommandText({ command: 'open-session' }, { sessionId: SESSION_ID }),
    `/session ${SESSION_ID}`,
  );
  assert.equal(notificationCommandText({ command: 'open-session' }), null, 'no session id, no command');
  assert.equal(
    notificationCommandText({ command: 'open-session' }, { sessionId: 'bad id' }),
    null,
  );
  assert.equal(
    notificationCommandText({ command: 'copy-session-id' }, { sessionId: SESSION_ID }),
    null,
    'a reply-type button replays no command, not even with a valid id',
  );
  assert.equal(notificationCommandText({ command: '/status' }), null, 'raw text is not a key');
  assert.equal(notificationCommandText(null), null);
});

test('the copy-session-id reply text is the bare id alone on its line, or nothing', () => {
  // No marker of any kind: Feishu delivers plain text (backticks would be
  // copied verbatim) and Telegram would render them as formatting.
  assert.equal(notificationSessionIdReplyText(SESSION_ID), SESSION_ID);
  assert.equal(notificationSessionIdReplyText('bad id'), null);
  assert.equal(notificationSessionIdReplyText(''), null);
  assert.equal(notificationSessionIdReplyText(null), null);
  assert.equal(notificationSessionIdReplyText(undefined), null);
});

test('the fallback line spells out command buttons and degrades urls to bare links', () => {
  const buttons = [
    { id: 'continue', label: '继续', kind: 'command', command: 'continue' },
    { id: 'open', label: '打开会话', kind: 'command', command: 'open-session' },
    { id: 'status', label: '状态', kind: 'command', command: 'status' },
    { id: 'log', label: '查看日志', kind: 'url', url: 'https://ci.example.com/j/42' },
    { id: 'rerun', label: '重跑', kind: 'callback', owner: 'ci-pipeline' },
  ];
  assert.equal(
    notificationActionFallbackLine(buttons, { sessionId: SESSION_ID }),
    [
      t('操作：{actions}', { actions: `/steer 继续 ｜ /session ${SESSION_ID} ｜ /status` }),
      t('也可以直接回复「继续」或「重试」。'),
      'https://ci.example.com/j/42',
    ].join('\n'),
  );
});

test('the fallback line appears only when something can be expressed as text', () => {
  const onlyCallback = [{ id: 'rerun', label: '重跑', kind: 'callback', owner: 'ci-pipeline' }];
  assert.equal(notificationActionFallbackLine(onlyCallback), null);
  assert.equal(notificationActionFallbackLine([]), null);
  assert.equal(notificationActionFallbackLine(null), null);
  assert.equal(notificationActionFallbackLine(undefined), null);
  // A url-only keyboard degrades to the link alone, without the command header.
  assert.equal(
    notificationActionFallbackLine([{ id: 'log', label: '日志', kind: 'url', url: 'https://x.example.com/a' }]),
    'https://x.example.com/a',
  );
  // open-session with an unusable session id cannot degrade: nothing is shown.
  assert.equal(
    notificationActionFallbackLine([{ id: 'open', label: '打开会话', kind: 'command', command: 'open-session' }]),
    null,
  );
  // copy-session-id never degrades either, valid id or not: the answer is the
  // press reply, and the notice body already carries the id for text channels.
  assert.equal(
    notificationActionFallbackLine(
      [{ id: 'copy', label: '复制会话ID', kind: 'command', command: 'copy-session-id' }],
      { sessionId: SESSION_ID },
    ),
    null,
  );
  assert.equal(
    notificationActionFallbackLine([
      { id: 'open', label: '打开会话', kind: 'command', command: 'open-session' },
      { id: 'status', label: '状态', kind: 'command', command: 'status' },
    ]),
    [t('操作：{actions}', { actions: '/status' }), t('也可以直接回复「继续」或「重试」。')].join('\n'),
  );
});

// ── nx1 callback namespace ─────────────────────────────────────────────────

test('the nx1 namespace round-trips inside the 64-byte callback budget', () => {
  const widest = NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({
    nonce: 'n'.repeat(32),
    action: 'a'.repeat(16),
  });
  assert.ok(
    Buffer.byteLength(widest, 'utf8') <= 64,
    `nx1 callback data must fit 64 UTF-8 bytes, got ${Buffer.byteLength(widest, 'utf8')}`,
  );
  assert.deepEqual(NOTIFICATION_ACTION_CALLBACK_NAMESPACE.parse(widest), {
    nonce: 'n'.repeat(32),
    action: 'a'.repeat(16),
  });
  assert.equal(NOTIFICATION_ACTION_CALLBACK_NAMESPACE.prefix, 'nx1');
  assert.match(widest, /^nx1\|/u);
  assert.throws(
    () => NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({ nonce: 'n', action: 'a'.repeat(17) }),
    /action is invalid/u,
  );
});

test('parseNotificationActionPress recognizes only nx1 payloads', () => {
  const data = NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({ nonce: 'nonce-1', action: 'rerun' });
  assert.deepEqual(parseNotificationActionPress(data), {
    nonce: 'nonce-1',
    action: 'rerun',
    data,
  });
  assert.deepEqual(parseNotificationActionPress({ action: data }), {
    nonce: 'nonce-1',
    action: 'rerun',
    data,
  });
  for (const foreign of [
    'ap1|nonce-1|rerun',
    'nx1|nonce-1',
    'nx1||rerun',
    'nx1|nonce-1|rerun|extra',
    'nx1|bad nonce|rerun',
    'nx1|nonce-1|bad!action',
    '',
    null,
    undefined,
    7,
    { action: 7 },
    { value: data },
  ]) {
    assert.equal(
      parseNotificationActionPress(foreign),
      null,
      `foreign payload rejected: ${JSON.stringify(foreign)}`,
    );
  }
});

// ── §4.8 press access decisions ────────────────────────────────────────────

test('callback presses require a privileged owner while command presses follow command permission', () => {
  const owner = evaluateNotificationPressAccess({ isPrivileged: () => true }, {
    conversationType: 'group',
    senderIds: ['owner-1'],
  });
  assert.equal(owner.callbackAllowed, true);
  assert.equal(owner.commandAllowed, true);
  assert.equal(owner.callbackDecision.reason, 'privileged-sender');

  // No policy configured: ordinary messages stay allowed, owner-only callbacks do not.
  const unconfigured = evaluateNotificationPressAccess(null, {
    conversationType: 'group',
    senderIds: ['stranger'],
  });
  assert.equal(unconfigured.callbackAllowed, false);
  assert.equal(unconfigured.commandAllowed, true);
});

// ── §4.6 shared press pipeline ─────────────────────────────────────────────

test('a callback press dispatches to its provider once, appends the receipt and retires siblings', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'rerun',
    label: '重跑构建',
    style: 'primary',
    kind: 'callback',
    once: true,
    owner: 'ci-pipeline',
    payload: { jobId: 42 },
  }]);
  const handleCalls = [];
  const answers = [];
  const edits = [];
  const retirements = [];
  const provider = {
    handle: async (press) => {
      handleCalls.push(press);
      return { ok: true, text: '已重新排队', edit: { appendText: '已重新排队：job#43' } };
    },
  };

  const result = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    runCommand: () => assert.fail('a callback button must not replay a command'),
    editCard: async (payload) => { edits.push(payload); },
    retireRelatedCards: (payload) => retirements.push(payload),
    resolveProvider: (owner) => (owner === 'ci-pipeline' ? provider : null),
    logger: silentLogger(),
  });

  assert.deepEqual(result, { handled: true, status: ACTION_CARD_STATUS.RESOLVED });
  assert.equal(handleCalls.length, 1);
  assert.deepEqual(handleCalls[0], {
    notificationId: 'notice-1',
    actionId: 'rerun',
    payload: { jobId: 42 },
    actor: 'owner-1',
    conversationKey: 'notification:1',
    nonce: entry.nonce,
  });
  assert.deepEqual(answers, ['已重新排队']);
  assert.deepEqual(edits, [{
    nonce: entry.nonce,
    messageId: '4242',
    text: '任务完成\n\n已重新排队：job#43',
    retireKeyboard: true,
  }]);
  assert.deepEqual(retirements, [{ notificationId: 'notice-1', exceptNonce: entry.nonce }]);
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.RESOLVED);

  // The second press finds a resolved card: no dispatch, one unified notice.
  answers.length = 0;
  const second = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    editCard: async (payload) => { edits.push(payload); },
    resolveProvider: () => provider,
    logger: silentLogger(),
  });
  assert.deepEqual(second, { handled: true, status: ACTION_CARD_STATUS.RESOLVED });
  assert.equal(handleCalls.length, 1, 'a one-shot button runs exactly once');
  assert.deepEqual(answers, [actionCardStateText(ACTION_CARD_STATUS.RESOLVED)]);
});

test('a refused owner press does not consume the one-shot click', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'rerun', label: '重跑', kind: 'callback', once: true, owner: 'ci-pipeline',
  }]);
  const answers = [];
  let handleCalls = 0;
  const provider = { handle: async () => { handleCalls += 1; return { ok: true }; } };

  const result = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: { callbackAllowed: false, commandAllowed: false },
    answer: (text) => answers.push(text),
    resolveProvider: () => provider,
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'owner-denied' });
  assert.deepEqual(answers, [t('只有机器人所有者可以执行这个操作。')]);
  assert.equal(handleCalls, 0);
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE, 'claim happens after access');

  // The owner presses afterwards and still wins the single allowed execution.
  const allowed = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    resolveProvider: () => provider,
    logger: silentLogger(),
  });
  assert.equal(allowed.status, ACTION_CARD_STATUS.RESOLVED);
  assert.equal(handleCalls, 1);
});

test('a command press replays the whitelisted text and needs no claim', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [button({ id: 'status' })]);
  const commands = [];
  const answers = [];

  const result = await handleNotificationPress({
    press: pressOf(entry, 'status'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    runCommand: (text, options) => commands.push([text, options]),
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'dispatched' });
  assert.deepEqual(commands.map(([text]) => text), ['/status']);
  assert.deepEqual(answers, [t('已执行。')]);
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE, 'plain command buttons stack');
});

test('open-session replays the session id from the card payload, never from the callback', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [button({ id: 'open', command: 'open-session' })]);
  const commands = [];

  const result = await handleNotificationPress({
    press: pressOf(entry, 'open'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    runCommand: (text) => commands.push(text),
    logger: silentLogger(),
  });
  assert.equal(result.status, 'dispatched');
  assert.deepEqual(commands, [`/session ${SESSION_ID}`]);
});

test('an open-session press with no usable session id goes stale instead of throwing', async () => {
  // Regression: dispatchCommandPress referenced an undeclared `registry` and
  // threw ReferenceError. A card whose sessionId is missing or malformed has
  // no command text to replay, so it must settle stale, acknowledge with the
  // unified invalid-operation text and retire the keyboard.
  for (const sessionId of [null, 'bad id', undefined, 'a/b']) {
    const registry = recordingRegistry();
    const entry = issueNotificationCard(registry, [button({ id: 'open', command: 'open-session' })], { sessionId });
    const answers = [];
    const edits = [];

    const result = await handleNotificationPress({
      press: pressOf(entry, 'open'),
      registry,
      access: ALLOWED_ACCESS,
      answer: (text) => answers.push(text),
      runCommand: () => assert.fail('an unresolvable command must not replay'),
      editCard: async (payload) => { edits.push(payload); },
      logger: silentLogger(),
    });

    assert.deepEqual(
      result,
      { handled: true, status: ACTION_CARD_STATUS.STALE },
      `sessionId rejected: ${JSON.stringify(sessionId)}`,
    );
    assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.STALE);
    assert.deepEqual(answers, [actionCardStateText(ACTION_CARD_STATUS.UNKNOWN)]);
    assert.deepEqual(edits, [{ nonce: entry.nonce, messageId: '4242', retireKeyboard: true }]);
  }

  // A failing card edit must not turn the stale outcome into a throw either.
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [button({ id: 'open', command: 'open-session' })], { sessionId: '' });
  const stale = await handleNotificationPress({
    press: pressOf(entry, 'open'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    editCard: async () => { throw new Error('edit failed'); },
    logger: silentLogger(),
  });
  assert.deepEqual(stale, { handled: true, status: ACTION_CARD_STATUS.STALE });
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.STALE);
});

test('a copy-session-id press replies the bare session id and stays re-pressable', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [
    button({ id: 'copy', label: '复制会话ID', style: 'secondary', command: 'copy-session-id' }),
  ]);
  const replies = [];
  const answers = [];
  let runs = 0;

  const result = await handleNotificationPress({
    press: pressOf(entry, 'copy'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    runCommand: () => { runs += 1; },
    reply: (text) => replies.push(text),
    logger: silentLogger(),
  });

  assert.deepEqual(result, { handled: true, status: 'dispatched' });
  assert.deepEqual(replies, [SESSION_ID], 'the bare id alone, no marker and no prose around it');
  assert.deepEqual(answers, [t('已发送会话ID')]);
  assert.equal(runs, 0, 'a reply-type button never replays a command');
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE, 'no claim: the press does not consume the card');

  // Re-pressable like 状态: the second press answers again.
  const second = await handleNotificationPress({
    press: pressOf(entry, 'copy'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    reply: (text) => replies.push(text),
    logger: silentLogger(),
  });
  assert.deepEqual(second, { handled: true, status: 'dispatched' });
  assert.equal(replies.length, 2);
});

test('a copy-session-id press with no usable session id goes stale instead of replying', async () => {
  for (const sessionId of [null, 'bad id', '', 'a/b']) {
    const registry = recordingRegistry();
    const entry = issueNotificationCard(registry, [
      button({ id: 'copy', label: '复制会话ID', command: 'copy-session-id' }),
    ], { sessionId });
    const answers = [];
    const replies = [];
    const edits = [];

    const result = await handleNotificationPress({
      press: pressOf(entry, 'copy'),
      registry,
      access: ALLOWED_ACCESS,
      answer: (text) => answers.push(text),
      reply: (text) => replies.push(text),
      editCard: async (payload) => { edits.push(payload); },
      logger: silentLogger(),
    });

    assert.deepEqual(
      result,
      { handled: true, status: ACTION_CARD_STATUS.STALE },
      `sessionId rejected: ${JSON.stringify(sessionId)}`,
    );
    assert.deepEqual(replies, [], 'nothing is replied when the id cannot be validated');
    assert.deepEqual(answers, [actionCardStateText(ACTION_CARD_STATUS.UNKNOWN)]);
    assert.deepEqual(edits, [{ nonce: entry.nonce, messageId: '4242', retireKeyboard: true }]);
  }
});

test('a copy-session-id press without a working reply primitive fails honestly', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [
    button({ id: 'copy', label: '复制会话ID', command: 'copy-session-id' }),
  ]);
  const logger = silentLogger();
  const answers = [];

  // The primitive is missing entirely: no acknowledged send that never happened.
  const missing = await handleNotificationPress({
    press: pressOf(entry, 'copy'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    logger,
  });
  assert.deepEqual(missing, { handled: true, status: 'dispatch-failed' });
  assert.deepEqual(answers, [notificationPressFailureText()]);
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE, 'a wiring bug does not consume the card');
  assert.ok(
    logger.lines.some(([level, message]) => level === 'warn' && String(message).includes('no reply primitive')),
  );

  // A throwing send answers the failure text too.
  const throwing = await handleNotificationPress({
    press: pressOf(entry, 'copy'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    reply: async () => { throw new Error('feishu is down'); },
    logger: silentLogger(),
  });
  assert.deepEqual(throwing, { handled: true, status: 'dispatch-failed' });
  assert.equal(answers.at(-1), notificationPressFailureText());
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE);
});

test('a copy-session-id press follows command access, so a stranger cannot harvest the id', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [
    button({ id: 'copy', label: '复制会话ID', command: 'copy-session-id' }),
  ]);
  const answers = [];
  const replies = [];

  const result = await handleNotificationPress({
    press: pressOf(entry, 'copy'),
    registry,
    access: { callbackAllowed: false, commandAllowed: false },
    answer: (text) => answers.push(text),
    reply: (text) => replies.push(text),
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'command-denied' });
  assert.deepEqual(replies, [], 'no session id ever leaves the bot');
  assert.match(answers[0], /没有执行命令的权限/u);
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE);
});

test('a command press the policy refuses gets the shared command denial', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [button({ id: 'status' })]);
  const answers = [];
  let runs = 0;

  const result = await handleNotificationPress({
    press: pressOf(entry, 'status'),
    registry,
    access: { callbackAllowed: false, commandAllowed: false },
    answer: (text) => answers.push(text),
    runCommand: () => { runs += 1; },
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'command-denied' });
  assert.equal(runs, 0);
  assert.equal(answers.length, 1);
  assert.match(answers[0], /没有执行命令的权限/u);
});

test('a provider error clears the keyboard and never logs the payload', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'rerun', label: '重跑', kind: 'callback', once: true, owner: 'ci-pipeline',
    payload: { secret: 'do-not-log' },
  }]);
  const logger = silentLogger();
  const answers = [];
  const edits = [];

  const result = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    editCard: async (payload) => { edits.push(payload); },
    resolveProvider: () => ({ handle: async () => { throw new Error('boom'); } }),
    logger,
  });

  assert.deepEqual(result, { handled: true, status: ACTION_CARD_STATUS.STALE });
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.STALE);
  assert.deepEqual(answers, [notificationPressFailureText()]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].retireKeyboard, true);
  const warnings = logger.lines.filter(([level]) => level === 'warn')
    .map(([, message]) => message).join('\n');
  assert.match(warnings, /provider=ci-pipeline action=rerun status=error/u);
  assert.doesNotMatch(warnings, /do-not-log/u, 'payload values never reach the log');
});

test('a retryable provider answer restores the keyboard for a later press', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'rerun', label: '重跑', kind: 'callback', once: true, owner: 'ci-pipeline',
  }]);
  const answers = [];
  const edits = [];
  const provider = { handle: async () => ({ ok: false, retryable: true, text: '链路抖动，请重试' }) };

  const result = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    editCard: async (payload) => { edits.push(payload); },
    resolveProvider: () => provider,
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'retryable' });
  assert.deepEqual(answers, ['链路抖动，请重试']);
  assert.deepEqual(edits, [], 'no terminal edit while the action is retryable');
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE);

  const second = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    resolveProvider: () => ({ handle: async () => ({ ok: true, text: '好了' }) }),
    logger: silentLogger(),
  });
  assert.equal(second.status, ACTION_CARD_STATUS.RESOLVED);
});

test('a provider slower than the handle budget goes stale instead of hanging the press', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'rerun', label: '重跑', kind: 'callback', once: true, owner: 'ci-pipeline',
  }]);
  const answers = [];
  const edits = [];

  const result = await handleNotificationPress({
    press: pressOf(entry, 'rerun'),
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    editCard: async (payload) => { edits.push(payload); },
    resolveProvider: () => ({ handle: () => new Promise(() => {}) }),
    logger: silentLogger(),
    toastWindowMs: 5,
    handleTimeoutMs: 20,
  });
  assert.deepEqual(result, { handled: true, status: ACTION_CARD_STATUS.STALE });
  assert.equal(answers.at(-1), notificationPressFailureText());
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.STALE);
  assert.equal(edits.length, 1);
});

test('unknown or foreign presses are answered without dispatching anything', async () => {
  const registry = recordingRegistry();
  const answers = [];
  const edits = [];
  const unknown = await handleNotificationPress({
    press: { data: NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({ nonce: 'gone', action: 'rerun' }) },
    registry,
    access: ALLOWED_ACCESS,
    answer: (text) => answers.push(text),
    editCard: async (payload) => { edits.push(payload); },
    resolveProvider: () => assert.fail('no provider for a dead nonce'),
    logger: silentLogger(),
  });
  assert.deepEqual(unknown, { handled: true, status: ACTION_CARD_STATUS.UNKNOWN });
  assert.deepEqual(answers, [actionCardStateText(ACTION_CARD_STATUS.UNKNOWN)]);
  assert.equal(edits[0].retireKeyboard, true);

  const foreign = await handleNotificationPress({
    press: { data: 'ap1|nonce-1|approve' },
    registry,
    access: ALLOWED_ACCESS,
    answer: () => assert.fail('foreign payload must not be answered'),
    logger: silentLogger(),
  });
  assert.deepEqual(foreign, { handled: false });

  // A live nonce whose card no longer carries that action id is stale, not valid.
  const entry = issueNotificationCard(registry, [button({ id: 'status' })]);
  const missing = await handleNotificationPress({
    press: pressOf(entry, 'help'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => {},
    logger: silentLogger(),
  });
  assert.deepEqual(missing, { handled: true, status: ACTION_CARD_STATUS.STALE });
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.STALE);
});

test('a url press is handled but leaves dispatch to the platform', async () => {
  const registry = recordingRegistry();
  const entry = issueNotificationCard(registry, [{
    id: 'log', label: '查看日志', kind: 'url', url: 'https://ci.example.com/j/42',
  }]);
  const result = await handleNotificationPress({
    press: pressOf(entry, 'log'),
    registry,
    access: ALLOWED_ACCESS,
    answer: () => assert.fail('url presses are not acknowledged as callbacks'),
    runCommand: () => assert.fail('url presses replay no command'),
    resolveProvider: () => assert.fail('url presses reach no provider'),
    logger: silentLogger(),
  });
  assert.deepEqual(result, { handled: true, status: 'url' });
  assert.equal(registry.get(entry.nonce).status, ACTION_CARD_STATUS.ACTIVE);
});

test('session ids carried by open-session match the Harness id shape', () => {
  assert.equal(NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(SESSION_ID), true);
  for (const id of ['', 'a b', 'a/b', 'session\u0000', 'a'.repeat(65)]) {
    assert.equal(NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(id), false, `rejected: ${id}`);
  }
});
