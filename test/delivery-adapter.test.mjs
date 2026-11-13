import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DingtalkStateStore } from '../src/channels/dingtalk/state-store.mjs';
import { DiscordStateStore } from '../src/channels/discord/state-store.mjs';
import { normalizeEmail } from '../src/channels/email/email-runtime.mjs';
import { StateStore as FeishuStateStore } from '../src/channels/feishu/state-store.mjs';
import { QqStateStore } from '../src/channels/qq/state-store.mjs';
import { SlackStateStore } from '../src/channels/slack/state-store.mjs';
import { TelegramStateStore } from '../src/channels/telegram/state-store.mjs';
import { WecomStateStore } from '../src/channels/wecom/state-store.mjs';
import { WecomAppStateStore } from '../src/channels/wecom-app/state-store.mjs';
import { WeixinStateStore } from '../src/channels/weixin/state-store.mjs';
import { WhatsappStateStore } from '../src/channels/whatsapp/state-store.mjs';
import {
  createDeliveryAdapter,
  normalizeDeliveryTarget,
} from '../plugin-src/host/delivery-adapter.mjs';
import {
  botSelfDeliverySuggestion,
  deliverySuggestionsFromSessions,
  deliverySuggestionsWithBotSelf,
  privateDeliverySuggestionFromConversationKey,
} from '../plugin-src/host/delivery-suggestions.mjs';

const TARGETS = {
  weixin: { targetId: 'daily', kind: 'user', route: { toUserId: 'wx-user' } },
  feishu: { targetId: 'daily', kind: 'group', route: { chatId: 'oc_group' } },
  dingtalk: {
    targetId: 'daily', kind: 'group', route: { openConversationId: 'cid_group' },
  },
  wecom: { targetId: 'daily', kind: 'user', route: { chatId: 'wecom-user' } },
  'wecom-app': { targetId: 'daily', kind: 'user', route: { chatId: 'wecomapp-user' } },
  qq: { targetId: 'daily', kind: 'group', route: { groupOpenId: 'qq-group' } },
  slack: {
    targetId: 'daily', kind: 'thread', route: { channelId: 'C123', threadTs: '123.456' },
  },
  telegram: {
    targetId: 'daily', kind: 'topic', route: { chatId: '-100123', messageThreadId: 42 },
  },
  discord: { targetId: 'daily', kind: 'channel', route: { channelId: '123456789' } },
  whatsapp: {
    targetId: 'daily', kind: 'group', route: { jid: '123456789-120363000000000000@g.us' },
  },
};

const STATE_STORES = {
  weixin: WeixinStateStore,
  feishu: FeishuStateStore,
  dingtalk: DingtalkStateStore,
  wecom: WecomStateStore,
  'wecom-app': WecomAppStateStore,
  qq: QqStateStore,
  slack: SlackStateStore,
  telegram: TelegramStateStore,
  discord: DiscordStateStore,
  whatsapp: WhatsappStateStore,
};

const SESSION_SUGGESTIONS = {
  matrix: { sessions: { 'direct:dm:@alice:example.org': 'session-matrix' }, suggestions: [{ kind: 'dm', route: { userId: '@alice:example.org' } }] },
  weixin: {
    sessions: { 'p2p:wx-user': 'session-weixin', 'group:ignored': 'session-ignored' },
    suggestions: [{ kind: 'user', route: { toUserId: 'wx-user' } }],
  },
  feishu: {
    sessions: {
      'p2p:ou_user': 'session-user',
      'p2p:legacy-user-id': 'session-without-open-id',
      'group:oc_group': 'session-group',
    },
    suggestions: [
      { kind: 'user', route: { openId: 'ou_user' } },
      { kind: 'group', route: { chatId: 'oc_group' } },
    ],
  },
  dingtalk: {
    sessions: { 'p2p:staff-one': 'session-user', 'group:cid_group': 'session-group' },
    suggestions: [
      { kind: 'user', route: { userId: 'staff-one' } },
      { kind: 'group', route: { openConversationId: 'cid_group' } },
    ],
  },
  wecom: {
    sessions: { 'direct:member-one': 'session-user', 'group:wr_group': 'session-group' },
    suggestions: [
      { kind: 'user', route: { chatId: 'member-one' } },
      { kind: 'group', route: { chatId: 'wr_group' } },
    ],
  },
  'wecom-app': {
    sessions: { 'p2p:wecomapp-user': 'session-user' },
    suggestions: [{ kind: 'user', route: { chatId: 'wecomapp-user' } }],
  },
  qq: {
    sessions: { 'c2c:user-openid': 'session-user', 'group:group-openid': 'session-group' },
    suggestions: [
      { kind: 'user', route: { userOpenId: 'user-openid' } },
      { kind: 'group', route: { groupOpenId: 'group-openid' } },
    ],
  },
  slack: {
    sessions: {
      'direct:D123456': 'session-direct',
      'group:C123456:1712345678.123456': 'session-thread',
    },
    suggestions: [
      { kind: 'conversation', route: { channelId: 'D123456' } },
      { kind: 'thread', route: { channelId: 'C123456', threadTs: '1712345678.123456' } },
    ],
  },
  telegram: {
    sessions: {
      'direct:88': 'session-direct',
      'group:88': 'session-duplicate-chat',
      'group:-1001234567890:42': 'session-topic',
    },
    suggestions: [
      { kind: 'chat', route: { chatId: '88' } },
      { kind: 'topic', route: { chatId: '-1001234567890', messageThreadId: 42 } },
    ],
  },
  discord: {
    sessions: {
      'direct:123456789012345678': 'session-direct',
      'group:123456789012345678': 'session-duplicate-channel',
      'group:223456789012345678': 'session-thread',
    },
    suggestions: [
      { kind: 'channel', route: { channelId: '123456789012345678' } },
      { kind: 'channel', route: { channelId: '223456789012345678' } },
    ],
  },
  whatsapp: {
    sessions: {
      'direct:16505550123@s.whatsapp.net': 'session-user',
      'group:120363000000000000@g.us': 'session-group',
      'group:123456789-120363000000000001@g.us': 'session-legacy-group',
    },
    suggestions: [
      { kind: 'user', route: { jid: '16505550123@s.whatsapp.net' } },
      { kind: 'group', route: { jid: '120363000000000000@g.us' } },
      { kind: 'group', route: { jid: '123456789-120363000000000001@g.us' } },
    ],
  },
};

/**
 * 第一行固定是「机器人本体」建议（该机器人第一个私聊会话，origin=bot-self），
 * 与同路由的普通建议合并成一条；其余建议顺序不变。
 */
function withBotSelf(suggestions) {
  return [{ ...suggestions[0], origin: 'bot-self' }, ...suggestions.slice(1)];
}

const PRIVATE_TARGETS = {
  matrix: { targetId: 'private', kind: 'dm', route: { userId: '@alice:example.org' } },
  weixin: { targetId: 'private', kind: 'user', route: { toUserId: 'wx-user' } },
  feishu: { targetId: 'private', kind: 'user', route: { openId: 'ou_user' } },
  dingtalk: { targetId: 'private', kind: 'user', route: { userId: 'staff-one' } },
  wecom: { targetId: 'private', kind: 'user', route: { chatId: 'member-one' } },
  'wecom-app': { targetId: 'private', kind: 'user', route: { chatId: 'wecomapp-user' } },
  qq: { targetId: 'private', kind: 'user', route: { userOpenId: 'user-openid' } },
  slack: { targetId: 'private', kind: 'conversation', route: { channelId: 'D123456' } },
  telegram: { targetId: 'private', kind: 'chat', route: { chatId: '88' } },
  discord: {
    targetId: 'private', kind: 'channel', route: { channelId: '123456789012345678' },
  },
  whatsapp: {
    targetId: 'private', kind: 'user', route: { jid: '16505550123@s.whatsapp.net' },
  },
};

test('all ten delivery adapters validate and forward one stable target', async () => {
  for (const [channel, target] of Object.entries(TARGETS)) {
    const calls = [];
    const workspaces = {
      has: (botId) => botId === `bot-${channel}`,
      listDeliveryTargets: () => [target],
      createDeliveryTarget: async (...args) => calls.push(['create', ...args]),
      updateDeliveryTarget: async (...args) => calls.push(['update', ...args]),
      deleteDeliveryTarget: async (...args) => calls.push(['delete', ...args]),
    };
    const coreController = {
      async sendProactiveText(...args) { calls.push(['send', ...args]); },
    };
    const { sessions, suggestions } = SESSION_SUGGESTIONS[channel];
    const adapter = createDeliveryAdapter({
      channel,
      workspaces,
      coreController,
      stateFor: async () => ({ snapshot: () => ({ sessions }) }),
    });

    assert.equal(adapter.channel, channel);
    assert.equal(adapter.ownsBot(`bot-${channel}`), true);
    assert.equal(adapter.ownsBot('bot-other'), false);
    const listed = await adapter.listTargets(`bot-${channel}`);
    assert.deepEqual(listed.map(({ sessionSync: _sessionSync, ...entry }) => entry), [target]);
    assert.equal(listed[0].sessionSync.enabled, false);
    assert.deepEqual(await adapter.listSuggestions(`bot-${channel}`), withBotSelf(suggestions));
    assert.deepEqual(
      await adapter.sendText(`bot-${channel}`, target, 'hello', { signal: undefined }),
      { sent: true },
    );
    assert.deepEqual(calls[0], [
      'send', `bot-${channel}`, target, 'hello', { signal: undefined },
    ]);
  }
});

test('email Message-IDs and bound sessions never become delivery recipients', async () => {
  const sessions = {};
  for (const messageId of [
    '<m1@mail.example>',
    '<tencent_0123456789abcdef0123456789abcdef@qq.com>',
  ]) {
    const message = normalizeEmail({
      messageId,
      from: { value: [{ address: 'user@example.com' }] },
      text: 'Hello',
    });
    assert.equal(message.replyTarget.to, 'user@example.com');
    assert.equal(message.conversationId, messageId);
    sessions[`${message.kind}:${message.conversationId}`] = 'session-email';
  }
  // Neither unwrapped identifiers nor fixed bindings identify a recipient.
  sessions['direct:m1@mail.example'] = 'session-unwrapped';
  sessions['direct:bound:session-fixed'] = 'session-fixed';
  const adapter = createDeliveryAdapter({
    channel: 'email',
    workspaces: { dsBotConversationKeys: () => [] },
    coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions }) }),
  });

  assert.deepEqual(await adapter.listSuggestions('bot-email'), []);
  assert.deepEqual(await adapter.listDsBotConversations('bot-email'), []);
  for (const key of Object.keys(sessions)) {
    assert.equal(privateDeliverySuggestionFromConversationKey('email', key), null, key);
  }
});

test('email delivery creates and sends explicit recipients without inferring Session sync', async () => {
  const botId = 'bot-email';
  const calls = [];
  let saved;
  const adapter = createDeliveryAdapter({
    channel: 'email',
    workspaces: {
      createDeliveryTarget: async (id, target) => {
        assert.equal(id, botId);
        saved = target;
        return target;
      },
      listDeliveryTargets: () => [saved],
      deliveryTargetFor: () => saved,
      setDeliveryTargetSessionSync: () => assert.fail('Email has no recipient-to-session mapping'),
    },
    coreController: {
      async sendProactiveText(...args) { calls.push(args); },
    },
    stateFor: async () => ({ snapshot: () => ({
      sessions: { 'direct:<user@example.com>': 'message-id-session' },
    }) }),
  });
  const target = await adapter.createTarget(botId, {
    targetId: 'recipient', kind: 'user', route: { address: 'User@Example.COM' },
  });
  assert.deepEqual(target, {
    targetId: 'recipient', kind: 'user', route: { address: 'user@example.com' },
  });
  const [listed] = await adapter.listTargets(botId);
  assert.deepEqual(listed.sessionSync, { enabled: false, state: 'unavailable' });
  await assert.rejects(adapter.setSessionSync(botId, target.targetId, true), {
    code: 'session-sync-unavailable',
  });
  assert.deepEqual(await adapter.sendText(botId, listed, 'hello'), { sent: true });
  assert.deepEqual(calls, [[botId, target, 'hello', {}]]);
  assert.throws(() => adapter.createTarget(botId, {
    targetId: 'invalid', kind: 'user', route: { address: '<m1@mail.example>' },
  }), { code: 'invalid-target' });
});

test('all adapters enable, resolve, and revalidate one private Session target', async () => {
  for (const [channel, target] of Object.entries(PRIVATE_TARGETS)) {
    const botId = `bot-${channel}`;
    const sessions = { ...SESSION_SUGGESTIONS[channel].sessions };
    const conversationKey = Object.keys(sessions).find((key) => (
      sessions[key] === SESSION_SUGGESTIONS[channel].sessions[Object.keys(sessions)[0]]
    ));
    const sessionId = sessions[conversationKey];
    let syncKey = null;
    const sends = [];
    const approvals = [];
    let sendResult;
    const workspaces = {
      has: (candidate) => candidate === botId,
      listBotIds: () => [botId],
      listDeliveryTargets: () => [structuredClone(target)],
      deliveryTargetFor: (_botId, targetId) => (
        targetId === target.targetId ? structuredClone(target) : null
      ),
      listSessionSyncTargets: () => syncKey
        ? [{ botId, targetId: target.targetId, conversationKey: syncKey }]
        : [],
      async setDeliveryTargetSessionSync(_botId, _targetId, value) { syncKey = value; },
      createDeliveryTarget() {},
      updateDeliveryTarget() {},
      deleteDeliveryTarget() {},
    };
    const adapter = createDeliveryAdapter({
      channel,
      workspaces,
      coreController: {
        async sendProactiveText(...args) { sends.push(args); return sendResult; },
        async presentSessionSyncApproval(...args) { approvals.push(args); return true; },
      },
      stateFor: async () => ({ snapshot: () => ({ sessions }) }),
    });

    assert.deepEqual((await adapter.listTargets(botId))[0].sessionSync, {
      enabled: false, state: 'off',
    }, channel);
    assert.deepEqual(await adapter.setSessionSync(botId, target.targetId, true), {
      enabled: true, state: 'active',
    }, channel);
    assert.equal(syncKey, conversationKey, channel);
    assert.deepEqual(await adapter.listSessionSyncTargets(sessionId), [{
      botId, targetId: target.targetId,
    }], channel);
    assert.deepEqual(
      await adapter.sendSessionSyncText(botId, target.targetId, sessionId, 'synced'),
      { sent: true },
      channel,
    );
    assert.deepEqual(sends.at(-1), [botId, target, 'synced', {}], channel);
    await adapter.sendSessionSyncText(botId, target.targetId, sessionId, '**answer**', { format: 'markdown' });
    assert.deepEqual(sends.at(-1), [botId, target, '**answer**', { format: 'markdown' }], channel);
    for (const result of [false, { sent: false }, { deliveryOutcome: 'failed' }, { deliveryOutcome: 'unknown' }]) {
      sendResult = result;
      const count = sends.length;
      await assert.rejects(adapter.sendSessionSyncText(botId, target.targetId, sessionId, '**answer**', { format: 'markdown' }), {
        code: result?.deliveryOutcome === 'unknown' ? 'send-result-unknown' : 'delivery-failed',
      }, channel);
      assert.equal(sends.length, count + 1, 'never retry failed or uncertain delivery in the adapter');
    }
    sendResult = undefined;

    let decisions = 0;
    let withdrawn = 0;
    const interaction = { respond: async () => { decisions++; }, withdraw: async () => { withdrawn++; } };
    assert.equal(await adapter.presentSessionSyncApproval(botId, target.targetId, sessionId, interaction), true);
    assert.equal(approvals[0][3].key, conversationKey);
    await approvals[0][2].respond({});
    assert.equal(decisions, 1);
    sessions[conversationKey] = `${sessionId}-new`;
    await assert.rejects(approvals[0][2].respond({}), { code: 'interaction-not-pending' });
    assert.equal(decisions, 1);
    assert.equal(withdrawn, 1);
    assert.deepEqual(await adapter.listSessionSyncTargets(sessionId), [], channel);
    await assert.rejects(
      adapter.sendSessionSyncText(botId, target.targetId, sessionId, 'stale'),
      { code: 'session-sync-unavailable' },
      channel,
    );
    delete sessions[conversationKey];
    assert.deepEqual((await adapter.listTargets(botId))[0].sessionSync, {
      enabled: true, state: 'waiting',
    }, channel);
    await adapter.setSessionSync(botId, target.targetId, false);
    assert.equal(syncKey, null, channel);
  }
});

test('the origin question route derives a proactive chat target and defaults the pending key to the conversation key', async () => {
  const presented = [];
  const workspaces = { has: () => true, dsBotConversationKeys: () => [] };
  const adapter = createDeliveryAdapter({
    channel: 'feishu',
    workspaces,
    coreController: {
      async presentSessionSyncQuestion(...args) { presented.push(args); return true; },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
  const interaction = { kind: 'question', interactionId: 'i-origin' };

  assert.equal(await adapter.presentConversationQuestion('bot-feishu', {
    channel: 'feishu', botId: 'bot-feishu', conversationKey: 'group:oc_chat',
  }, interaction), true);
  assert.deepEqual(presented.at(-1), [
    'bot-feishu',
    { targetId: '__origin__', conversationKey: 'group:oc_chat', kind: 'group', route: { chatId: 'oc_chat' } },
    interaction,
    { key: 'group:oc_chat' },
  ], 'the pending key defaults to the chat scope key the message pipeline derives');

  assert.equal(await adapter.presentConversationQuestion('bot-feishu', {
    conversationKey: 'p2p:ou_user',
  }, interaction), true);
  assert.deepEqual(presented.at(-1)[1], {
    targetId: '__origin__', conversationKey: 'p2p:ou_user', kind: 'user', route: { openId: 'ou_user' },
  });

  // A thread / managed-topic origin key keeps its topic dimension: the send
  // route still resolves through the chat scope, while the full key doubles as
  // the default pending key (the message pipeline derives the same key inside
  // the topic) and `topic` hands the channel the dimension it needs to anchor
  // reply_in_thread.
  for (const [originKey, expected] of [
    ['group:oc_chat:thread:om_1', {
      targetId: '__origin__', conversationKey: 'group:oc_chat:thread:om_1',
      kind: 'group', route: { chatId: 'oc_chat' },
      topic: { kind: 'thread', scope: 'group:oc_chat', id: 'om_1', threadId: 'om_1' },
    }],
    ['group:oc_chat:managed:om_root', {
      targetId: '__origin__', conversationKey: 'group:oc_chat:managed:om_root',
      kind: 'group', route: { chatId: 'oc_chat' },
      topic: { kind: 'managed', scope: 'group:oc_chat', id: 'om_root', rootMessageId: 'om_root' },
    }],
    ['p2p:ou_user:managed:om_root', {
      targetId: '__origin__', conversationKey: 'p2p:ou_user:managed:om_root',
      kind: 'user', route: { openId: 'ou_user' },
      topic: { kind: 'managed', scope: 'p2p:ou_user', id: 'om_root', rootMessageId: 'om_root' },
    }],
    ['p2p:ou_user:thread:om_2', {
      targetId: '__origin__', conversationKey: 'p2p:ou_user:thread:om_2',
      kind: 'user', route: { openId: 'ou_user' },
      topic: { kind: 'thread', scope: 'p2p:ou_user', id: 'om_2', threadId: 'om_2' },
    }],
  ]) {
    assert.equal(await adapter.presentConversationQuestion('bot-feishu', {
      conversationKey: originKey,
    }, interaction), true, originKey);
    assert.deepEqual(presented.at(-1)[1], expected, originKey);
    assert.equal(presented.at(-1)[3].key, originKey, originKey);
  }

  // Another channel keeps the historical behaviour: a topic-shaped suffix it
  // cannot map degrades to the reachable chat scope.
  const slackAdapter = createDeliveryAdapter({
    channel: 'slack',
    workspaces,
    coreController: {
      async presentSessionSyncQuestion(...args) { presented.push(args); return true; },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
  assert.equal(await slackAdapter.presentConversationQuestion('bot-slack', {
    channel: 'slack', conversationKey: 'group:C1:1700000000.000100',
  }, interaction), true);
  assert.deepEqual(presented.at(-1)[1], {
    targetId: '__origin__', conversationKey: 'group:C1:1700000000.000100',
    kind: 'thread', route: { channelId: 'C1', threadTs: '1700000000.000100' },
  }, 'slack thread keys map directly through the shared suggestion table');

  // An explicit caller key wins over the derived default.
  await adapter.presentConversationQuestion('bot-feishu', {
    conversationKey: 'group:oc_chat:thread:om_1',
  }, interaction, { key: 'caller-key' });
  assert.equal(presented.at(-1)[3].key, 'caller-key');

  // Unmappable keys answer false without calling the controller.
  const before = presented.length;
  for (const conversationKey of [undefined, '', 'weird', 'group:', 'oc_chat']) {
    assert.equal(await adapter.presentConversationQuestion('bot-feishu', {
      conversationKey,
    }, interaction), false, String(conversationKey));
  }
  assert.equal(presented.length, before);

  // A controller without the question capability stays silent.
  const incapable = createDeliveryAdapter({
    channel: 'feishu', workspaces, coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
  assert.equal(await incapable.presentConversationQuestion('bot-feishu', {
    conversationKey: 'group:oc_chat',
  }, interaction), false);
});

test('delivery adapter delegates target CRUD to the existing workspace store', async () => {
  const calls = [];
  const workspaces = {
    has: () => true,
    listDeliveryTargets: () => [],
    createDeliveryTarget: async (...args) => calls.push(['create', ...args]),
    updateDeliveryTarget: async (...args) => calls.push(['update', ...args]),
    deleteDeliveryTarget: async (...args) => calls.push(['delete', ...args]),
  };
  const adapter = createDeliveryAdapter({
    channel: 'feishu',
    workspaces,
    coreController: { sendProactiveText() {} },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
  const target = {
    targetId: 'ops', name: '  Ops  ', kind: 'user', route: { openId: 'ou_ops' },
  };

  await adapter.createTarget('bot-one', target);
  await adapter.updateTarget('bot-one', 'ops', {
    name: 'On call', kind: 'group', route: { chatId: 'oc_oncall' },
  });
  await adapter.deleteTarget('bot-one', 'ops');

  assert.deepEqual(calls, [
    ['create', 'bot-one', {
      targetId: 'ops', name: 'Ops', kind: 'user', route: { openId: 'ou_ops' },
    }],
    ['update', 'bot-one', 'ops', {
      name: 'On call', kind: 'group', route: { chatId: 'oc_oncall' },
    }],
    ['delete', 'bot-one', 'ops'],
  ]);
});

test('suggestion parser strictly filters malformed keys, de-duplicates routes, and never leaks state values', () => {
  const sessions = {
    'direct:88': 'secret-session-one',
    'group:88': { sessionId: 'secret-session-two', replyToMessageId: 7 },
    'group:-100:42': 'secret-topic-session',
    'direct:88:7': 'transient-reply-key',
    'group:-100:0': 'invalid-topic',
    'group:not-a-number': 'invalid-chat',
    'other:88': 'wrong-prefix',
  };
  const suggestions = deliverySuggestionsFromSessions('telegram', sessions);
  assert.deepEqual(suggestions, [
    { kind: 'chat', route: { chatId: '88' } },
    { kind: 'topic', route: { chatId: '-100', messageThreadId: 42 } },
  ]);
  assert.deepEqual(
    suggestions.map((suggestion) => Object.keys(suggestion)),
    [['kind', 'route'], ['kind', 'route']],
  );
  assert.doesNotMatch(JSON.stringify(suggestions), /session|reply|secret/i);
  assert.deepEqual(deliverySuggestionsFromSessions('telegram', null), []);
  assert.deepEqual(deliverySuggestionsFromSessions('unknown', sessions), []);
});

test('the bot-self suggestion is the first private conversation and wins its route', async () => {
  // 私聊键不一定是第一个：群键先入、两个私聊键随后。取「第一个私聊」而不是
  // 「第一个会话」，且与同路由的普通建议合并成一条（不重复出现）。
  const sessions = {
    'group:oc_group': 'session-group',
    'p2p:ou_first': 'session-first',
    'p2p:ou_second': 'session-second',
  };
  const adapter = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: {},
    coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions }) }),
  });
  assert.deepEqual(await adapter.listSuggestions('bot-feishu'), [
    { kind: 'user', route: { openId: 'ou_first' }, origin: 'bot-self' },
    { kind: 'group', route: { chatId: 'oc_group' } },
    { kind: 'user', route: { openId: 'ou_second' } },
  ]);

  // 最早那个私聊没了以后，落到下一个私聊键（而不是落到群）。
  const withoutFirst = { 'group:oc_group': 'session-group', 'p2p:ou_second': 'session-second' };
  const second = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: {},
    coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions: withoutFirst }) }),
  });
  assert.deepEqual(await second.listSuggestions('bot-feishu'), [
    { kind: 'user', route: { openId: 'ou_second' }, origin: 'bot-self' },
    { kind: 'group', route: { chatId: 'oc_group' } },
  ]);
});

test('a bot with no private conversation gets no bot-self suggestion', async () => {
  const groupOnly = { 'group:oc_group': 'session-group', 'group:oc_other': 'session-other' };
  const adapter = createDeliveryAdapter({
    channel: 'feishu',
    workspaces: {},
    coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions: groupOnly }) }),
  });
  assert.deepEqual(await adapter.listSuggestions('bot-feishu'), [
    { kind: 'group', route: { chatId: 'oc_group' } },
    { kind: 'group', route: { chatId: 'oc_other' } },
  ]);

  // 没有绑定 Session 的私聊键不算「私聊用户」；没有任何会话时什么都不造。
  assert.equal(botSelfDeliverySuggestion('feishu', { 'p2p:ou_first': '' }), null);
  assert.equal(botSelfDeliverySuggestion('feishu', {}), null);
  assert.equal(botSelfDeliverySuggestion('matrix', null), null);
  // 邮箱等无法从会话键推导私聊的渠道永远不会出现本体目标。
  assert.equal(botSelfDeliverySuggestion('email', { 'user:someone@example.com': 's' }), null);
  assert.deepEqual(deliverySuggestionsWithBotSelf('email', {}), []);
});

// ── 建议列表的兜底来源：会话来源档案 + bot 配置创建人 ─────────────────────────
//
// 现场：飞书 bot 的 state.sessions 三条全是话题（managed）键，话题不能直投（要根
// 消息 id），于是「投递设置 → 新建目标 → 从建议选择」是 0 条 —— 用户在页面上既看
// 不到也选不到「机器人本体」，尽管事件通知已经能发出去。建议列表现在走与通知兜底
// 同一套来源：渠道 state 的私聊键 → 会话来源档案里该机器人的私聊键 → bot 配置里的
// 创建人标识；三处都推不出可直投路由时仍然是 []。

/** 只聊过话题的飞书 bot（真实数据的形状）。 */
const MANAGED_TOPIC_SESSIONS = {
  'p2p:ou_owner:managed:om_topic_one': 'session-topic-1',
  'p2p:ou_owner:managed:om_topic_two': 'session-topic-2',
  'p2p:ou_owner:managed:om_topic_three': 'session-topic-3',
};

function archiveOrigins(entries, botId = 'bot-feishu') {
  return { originsForBot: (id) => (id === botId ? entries : []) };
}

function suggestionsAdapter({ channel = 'feishu', sessions, botConfigFor } = {}) {
  return createDeliveryAdapter({
    channel,
    workspaces: {},
    coreController: {},
    stateFor: async () => ({ snapshot: () => ({ sessions }) }),
    ...(botConfigFor === undefined ? {} : { botConfigFor }),
  });
}

test('a bot that only ever talked in topics still lists 机器人本体 from the archive', async () => {
  const adapter = suggestionsAdapter({ sessions: MANAGED_TOPIC_SESSIONS });
  // 先确认历史口径：只给 state（全是话题键）时一条建议都推不出来。
  assert.deepEqual(await adapter.listSuggestions('bot-feishu'), []);

  // 档案里有这条私聊：本体由它补出来放最前；话题键/别渠道键跳过，重复路由去重。
  assert.deepEqual(await adapter.listSuggestions('bot-feishu', {
    sessionOriginArchive: archiveOrigins([
      { channel: 'feishu', conversationKey: 'p2p:ou_owner:managed:om_topic_one' },
      { channel: 'qq', conversationKey: 'c2c:OPENID' },
      { channel: 'feishu', conversationKey: 'p2p:ou_owner' },
      { channel: 'feishu', conversationKey: 'p2p:ou_owner' },
    ]),
  }), [{ kind: 'user', route: { openId: 'ou_owner' }, origin: 'bot-self' }]);
});

test('the archive adds other known private chats as plain suggestions, deduped', async () => {
  // state 里有一条私聊：第一行仍是它（本体），档案里别的私聊按普通建议追加在后面，
  // 同一路由（含本体自己）不重复出现。
  const adapter = suggestionsAdapter({ sessions: { 'p2p:ou_state': 'session-state' } });
  assert.deepEqual(await adapter.listSuggestions('bot-feishu', {
    sessionOriginArchive: archiveOrigins([
      { channel: 'feishu', conversationKey: 'p2p:ou_state' },
      { channel: 'feishu', conversationKey: 'p2p:ou_archived' },
      { channel: 'feishu', conversationKey: 'p2p:ou_archived:managed:om_topic' },
      { channel: 'feishu', conversationKey: 'p2p:ou_archived' },
      { channel: 'feishu', conversationKey: 'p2p:ou_third' },
    ]),
  }), [
    { kind: 'user', route: { openId: 'ou_state' }, origin: 'bot-self' },
    { kind: 'user', route: { openId: 'ou_archived' } },
    { kind: 'user', route: { openId: 'ou_third' } },
  ]);
});

test('a route already listed from another key is promoted to 机器人本体, not duplicated', async () => {
  // Telegram：'group:88' 与 'direct:88' 推导出同一条 chat 路由，但只有 direct 键算私聊。
  // state 只给出 group:88（普通建议）时本体为空，档案里的 direct:88 要把它提升成本体，
  // 而不是让同一路由出现两次。
  const adapter = suggestionsAdapter({
    channel: 'telegram',
    sessions: { 'group:88': 'session-group' },
  });
  assert.deepEqual(await adapter.listSuggestions('bot-telegram', {
    sessionOriginArchive: archiveOrigins([
      { channel: 'telegram', conversationKey: 'direct:88' },
    ], 'bot-telegram'),
  }), [{ kind: 'chat', route: { chatId: '88' }, origin: 'bot-self' }]);
});

test('the bot config creator fills 机器人本体 when the archive has nothing', async () => {
  const adapter = suggestionsAdapter({
    sessions: MANAGED_TOPIC_SESSIONS,
    botConfigFor: async () => ({ ownerOpenIds: ['ou_9b1ba5a8908738582971d73b9c80fd68'] }),
  });
  assert.deepEqual(await adapter.listSuggestions('bot-feishu', {
    sessionOriginArchive: archiveOrigins([]),
  }), [{
    kind: 'user',
    route: { openId: 'ou_9b1ba5a8908738582971d73b9c80fd68' },
    origin: 'bot-self',
  }]);

  // 通配符创建人（`ownerOpenIds: ['*']`，真实新 bot 的配置）不是收件人：仍然 0 条。
  const wildcard = suggestionsAdapter({
    sessions: MANAGED_TOPIC_SESSIONS,
    botConfigFor: async () => ({ ownerOpenIds: ['*'] }),
  });
  assert.deepEqual(await wildcard.listSuggestions('bot-feishu', {
    sessionOriginArchive: archiveOrigins([]),
  }), []);
  // 创建人配置读取失败：只丢这一级，不抛出、不伪造建议。
  const broken = suggestionsAdapter({
    sessions: MANAGED_TOPIC_SESSIONS,
    botConfigFor: async () => { throw Object.assign(new Error('config unreadable'), { code: 'config-unreadable' }); },
  });
  assert.deepEqual(await broken.listSuggestions('bot-feishu', {
    sessionOriginArchive: archiveOrigins([]),
  }), []);
});

test('an unreadable archive keeps the state suggestions and never breaks the page', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const adapter = suggestionsAdapter({ sessions: { 'p2p:ou_state': 'session-state' } });
    assert.deepEqual(await adapter.listSuggestions('bot-feishu', {
      sessionOriginArchive: {
        originsForBot: () => { throw Object.assign(new Error('archive down'), { code: 'archive-unreadable' }); },
      },
    }), [{ kind: 'user', route: { openId: 'ou_state' }, origin: 'bot-self' }]);
    assert.match(warnings.join('\n'), /\[dsh-im\] \[投递建议\] \[会话来源档案\]/u);
    assert.match(warnings.join('\n'), /error=archive-unreadable/u);

    // 没有档案参数（老调用方）时行为与以前逐字一致。
    const legacy = suggestionsAdapter({ sessions: MANAGED_TOPIC_SESSIONS });
    assert.deepEqual(await legacy.listSuggestions('bot-feishu', {}), []);
  } finally {
    console.warn = originalWarn;
  }
});

test('the bot-self suggestion keeps the channel private route shape', () => {
  assert.deepEqual(
    deliverySuggestionsWithBotSelf('telegram', {
      'group:-100:42': 'session-topic',
      'direct:88': 'session-direct',
    }),
    [
      { kind: 'chat', route: { chatId: '88' }, origin: 'bot-self' },
      { kind: 'topic', route: { chatId: '-100', messageThreadId: 42 } },
    ],
  );
  assert.deepEqual(
    deliverySuggestionsWithBotSelf('wecom', { 'direct:member-one': 'session-user' }),
    [{ kind: 'user', route: { chatId: 'member-one' }, origin: 'bot-self' }],
  );
  // 本体建议仍只有 kind/route/origin 三个字段，不带任何 Session 信息。
  assert.deepEqual(
    Object.keys(deliverySuggestionsWithBotSelf('slack', { 'direct:D123456': 'secret-session' })[0]),
    ['kind', 'route', 'origin'],
  );
});

test('all ten adapters list suggestions from reloaded bot state while no runtime is connected', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-delivery-suggestions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [channel, StateStore] of Object.entries(STATE_STORES)) {
    const path = join(directory, `${channel}.json`);
    const [conversationKey] = Object.keys(SESSION_SUGGESTIONS[channel].sessions);
    await (await new StateStore(path).load()).setSession(conversationKey, `session-${channel}`);
    const reloaded = await new StateStore(path).load();
    const adapter = createDeliveryAdapter({
      channel,
      workspaces: {
        has: () => true,
        listDeliveryTargets: () => [],
        createDeliveryTarget() {},
        updateDeliveryTarget() {},
        deleteDeliveryTarget() {},
      },
      coreController: {},
      stateFor: async () => reloaded,
    });
    assert.deepEqual(
      await adapter.listSuggestions(`bot-${channel}`),
      withBotSelf(SESSION_SUGGESTIONS[channel].suggestions.slice(0, 1)),
      channel,
    );
  }
});

test('every channel rejects unknown or transient route fields', () => {
  for (const [channel, target] of Object.entries(TARGETS)) {
    assert.throws(
      () => normalizeDeliveryTarget(channel, {
        ...target,
        route: { ...target.route, sessionId: 'unstable' },
      }),
      (error) => error?.code === 'invalid-target',
      channel,
    );
  }
});

test('channel-specific route kinds stay strict', () => {
  assert.throws(
    () => normalizeDeliveryTarget('weixin', {
      targetId: 'group', kind: 'group', route: { toUserId: 'wx-user' },
    }),
    (error) => error?.code === 'invalid-target',
  );
  assert.throws(
    () => normalizeDeliveryTarget('telegram', {
      targetId: 'topic', kind: 'topic', route: { chatId: '-100', messageThreadId: '42' },
    }),
    (error) => error?.code === 'invalid-target',
  );
  assert.throws(
    () => normalizeDeliveryTarget('whatsapp', {
      targetId: 'broadcast', kind: 'group', route: { jid: 'status@broadcast' },
    }),
    (error) => error?.code === 'invalid-target',
  );
});

test('origin route strips topic-shaped suffixes it cannot anchor', async () => {
  const presented = [];
  const workspaces = { has: () => true, dsBotConversationKeys: () => [] };
  const makeAdapter = (channel) => createDeliveryAdapter({
    channel,
    workspaces,
    coreController: {
      async presentSessionSyncQuestion(...args) { presented.push(args); return true; },
    },
    stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
  });
  const interaction = { kind: 'question', interactionId: 'i-strip' };

  // 非飞书渠道带话题形后缀：剥维度回退可触达的聊天 scope（历史行为），
  // pending key 同步降级为聊天 scope，且不带 topic 维度。
  const dingtalk = makeAdapter('dingtalk');
  assert.equal(await dingtalk.presentConversationQuestion('bot-dingtalk', {
    channel: 'dingtalk', conversationKey: 'p2p:user01:managed:om_root',
  }, interaction), true);
  assert.deepEqual(presented.at(-1), [
    'bot-dingtalk',
    { targetId: '__origin__', conversationKey: 'p2p:user01', kind: 'user', route: { userId: 'user01' } },
    interaction,
    { key: 'p2p:user01' },
  ], 'the pending key degrades to the chat scope together with the target');

  // 飞书键带空 id 的 :thread:/:managed: 维度：还原不出锚点 → 剥维度降级聊天
  // scope，不携带 topic（宁可落主界面也不猜锚点）。
  const feishu = makeAdapter('feishu');
  for (const originKey of ['group:oc_chat:managed:', 'group:oc_chat:thread:', 'p2p:ou_user:managed:']) {
    assert.equal(await feishu.presentConversationQuestion('bot-feishu', {
      conversationKey: originKey,
    }, interaction), true, originKey);
    const [botId, target, forwarded, options] = presented.at(-1);
    assert.equal(botId, 'bot-feishu', originKey);
    assert.equal(forwarded, interaction, originKey);
    const scope = originKey.replace(/:managed:$/u, '').replace(/:thread:$/u, '');
    assert.deepEqual(target, {
      targetId: '__origin__', conversationKey: scope,
      ...(scope.startsWith('group:')
        ? { kind: 'group', route: { chatId: scope.slice('group:'.length) } }
        : { kind: 'user', route: { openId: scope.slice('p2p:'.length) } }),
    }, originKey);
    assert.equal('topic' in target, false, originKey);
    assert.equal(options.key, scope, originKey);
  }
  assert.equal(presented.length, 4);
});
