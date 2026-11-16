import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';
import { StateStore } from '../../../src/channels/feishu/state-store.mjs';
import {
  createAccessPolicy,
  createAccessPolicyScope,
} from '../../../src/channels/shared/access-policy.mjs';

// 提问作答按钮（answer:/answerCustom:）的放行口径：按机器人当前访问策略判定，
// 而不是因为卡片落在没有方向前缀的合成键（notify:<botId>:<targetId>）上、
// 判不出私聊/群聊就一律当没权限。判定顺序见 Bridge#cardConversationType：
// 发卡时记录的类型 → 该键 pending 记录的类型 → 键前缀 → 未知方向交集规则。

const NOTIFY_KEY = 'notify:bot-1:target-1';
const DENIED_ANSWER_TEXT = '你没有权限回答这个问题。';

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

/** 记录型客户端：出站消息（含卡片 JSON）全部推给 onSend，patch 只记成功。 */
function cardClient(onSend) {
  let sequence = 0;
  let replySequence = 0;
  const client = {
    im: { v1: { message: {
      create: async (request) => {
        sequence += 1;
        const outgoing = {
          messageId: `om_card_${sequence}`,
          chatId: request.data.receive_id,
          msgType: request.data.msg_type,
          content: request.data.msg_type === 'interactive'
            ? JSON.parse(request.data.content)
            : request.data.content,
        };
        await onSend(outgoing);
        return { code: 0, data: { message_id: outgoing.messageId, chat_id: request.data.receive_id } };
      },
      patch: async () => ({ code: 0 }),
      reply: async (request) => {
        replySequence += 1;
        const outgoing = {
          messageId: `om_reply_${replySequence}`,
          replyTo: request.path.message_id,
          msgType: request.data.msg_type,
          content: request.data.msg_type === 'interactive'
            ? JSON.parse(request.data.content)
            : request.data.content,
        };
        await onSend(outgoing);
        return { code: 0, data: { message_id: outgoing.messageId } };
      },
    } } },
  };
  return client;
}

function openScope() {
  return createAccessPolicyScope({
    mode: 'open',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
    allowlist: { users: [] },
  });
}

function allowlistScope(ids = []) {
  return createAccessPolicyScope({
    mode: 'allowlist',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
    allowlist: { users: ids.map((id) => ({ id, canExecuteCommands: true })) },
  });
}

/** 只读策略提供者：不带 owner 特权，判定只走持久化策略本身。 */
function accessPolicyFor(policy) {
  return { getSettings: () => policy, isPrivileged: () => false };
}

/** 卡片 JSON 里所有 answer:/answerCustom: 回调动作值。 */
function answerActions(content) {
  const actions = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    const value = node.behaviors?.[0]?.value?.action;
    if (typeof value === 'string'
      && (value.startsWith('answer:') || value.startsWith('answerCustom:'))) {
      actions.push(value);
    }
    for (const entry of Object.values(node)) walk(entry);
  };
  walk(content);
  return actions;
}

/** 真实卡片按压事件形态（operator/action.value/context）。 */
function pressEvent({ messageId, action, operatorOpenId, chatId }) {
  return {
    operator: { open_id: operatorOpenId },
    action: { value: { action } },
    context: { open_message_id: messageId, open_chat_id: chatId },
  };
}

function fixture({ policy, state = null }) {
  const sent = [];
  const responses = [];
  const seen = new Set();
  const sessions = new Map();
  const bridge = new FeishuHarnessBridge({
    client: cardClient(async (outgoing) => sent.push(outgoing)),
    channel: {},
    harness: { ensureRunning: async () => true },
    state: state ?? {
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => seen.add(id),
      sessionFor: (key) => sessions.get(key) ?? null,
      setSession: async (key, sessionId) => sessions.set(key, sessionId),
      clearSession: async (key) => sessions.delete(key),
    },
    status: bridgeStatus(),
    allowedSenderOpenIds: new Set(['*']),
    botOpenId: 'ou_bot',
    accessPolicy: accessPolicyFor(policy),
    logger: { info() {}, warn() {}, error() {} },
  });
  const interaction = {
    kind: 'question',
    rpcId: 'rpc-notify-1',
    interactionId: 'interaction-notify-1',
    sessionId: 'session-notify-1',
    payload: {
      questions: [{
        id: 'q1',
        question: '继续用哪个方案？',
        options: [{ label: '方案 A' }, { label: '方案 B' }],
      }],
    },
    respond: async (result) => { responses.push(result); },
    withdraw: async () => {},
  };
  return { bridge, sent, responses, interaction };
}

/** DM 形态的通知目标提问卡（target.kind === 'user' → direct）。 */
function directContext(overrides = {}) {
  return {
    key: NOTIFY_KEY,
    actor: 'ou_owner',
    chatId: 'ou_owner',
    receiveIdType: 'open_id',
    requiresMention: false,
    // 生产链路（feishu-runtime.presentSessionSyncQuestion）按投递目标 kind
    // 给出方向，这里原样模拟；旧卡没有该字段时由用例显式去掉。
    conversationType: 'direct',
    validate: async () => {},
    ...overrides,
  };
}

/** 群形态的通知目标提问卡（target.kind === 'group' → group）。 */
function groupContext(overrides = {}) {
  return {
    key: NOTIFY_KEY,
    actor: '',
    group: true,
    chatId: 'oc_group',
    receiveIdType: 'chat_id',
    requiresMention: false,
    conversationType: 'group',
    validate: async () => {},
    // 群目标的 validate 只校验聊天仍可达，作答资格由按压时的访问策略判定。
    ...overrides,
  };
}

async function presentCard(bridge, interaction, context) {
  const presented = await bridge.presentSessionSyncQuestion(interaction, context, {
    completion: new Promise(() => {}),
  });
  assert.equal(presented, true, 'the question card must register a pending interaction');
}

function questionCardOf(sent) {
  const card = sent.find((message) => message.msgType === 'interactive'
    && answerActions(message.content).length > 0);
  assert.ok(card, 'the question card must carry answer buttons');
  return card;
}

function denialTexts(sent) {
  return sent.filter((message) => message.msgType !== 'interactive')
    .map((message) => JSON.parse(message.content).text)
    .filter((text) => text === DENIED_ANSWER_TEXT);
}

async function pressAnswer(bridge, sent, { operatorOpenId, chatId }) {
  const card = questionCardOf(sent);
  const action = answerActions(card.content).find((value) => value.startsWith('answer:'));
  assert.ok(action, 'the card must expose an option button');
  await bridge.onCardAction(pressEvent({
    messageId: card.messageId,
    action,
    operatorOpenId,
    chatId,
  }));
  await bridge.waitForIdle();
}

test('a notify: question card recorded as direct is answered by a member the direct scope allows', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    policy: createAccessPolicy({ direct: openScope(), group: allowlistScope() }),
  });
  await presentCard(bridge, interaction, directContext());
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_owner', chatId: 'ou_owner' });
  assert.equal(responses.length, 1, 'a policy-allowed answer must be submitted');
  assert.equal(responses[0].ok, true);
  assert.deepEqual(denialTexts(sent), [], 'an allowed answer never gets the permission denial');
});

test('a notify: question card recorded as direct is denied when the direct scope does not allow the sender', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    // 群聊开放、私聊不开放：卡片方向记录为私聊，不能借用群聊设置放行。
    // 私聊形态的呈现会先校验收件人（收件人不在私聊名单时根本发不出卡），
    // 这里用群形态承载一张「记录类型为 direct」的卡，单独验证按压侧规则：
    // 记录的类型优先，绝不回退到另一个开放的场景。
    policy: createAccessPolicy({ direct: allowlistScope(), group: openScope() }),
  });
  await presentCard(bridge, interaction, groupContext({ conversationType: 'direct' }));
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_owner', chatId: 'oc_group' });
  assert.equal(responses.length, 0, 'the denied press must not submit an answer');
  assert.deepEqual(denialTexts(sent), [DENIED_ANSWER_TEXT]);
});

test('a notify: question card recorded as group is answered by a member the group scope allows', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    // 私聊开放、群聊放行该成员：合成键没有 group: 前缀，只能靠记录的类型判定。
    policy: createAccessPolicy({ direct: allowlistScope(), group: allowlistScope(['ou_member']) }),
  });
  await presentCard(bridge, interaction, groupContext());
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_member', chatId: 'oc_group' });
  assert.equal(responses.length, 1, 'the group member allowed by the group scope may answer');
  assert.deepEqual(denialTexts(sent), []);
});

test('a notify: question card recorded as group is denied when the group scope does not allow the member', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    policy: createAccessPolicy({ direct: openScope(), group: allowlistScope(['ou_other']) }),
  });
  await presentCard(bridge, interaction, groupContext());
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_member', chatId: 'oc_group' });
  assert.equal(responses.length, 0);
  assert.deepEqual(denialTexts(sent), [DENIED_ANSWER_TEXT]);
});

test('a legacy notify: card without a recorded type is decided by policy instead of being rejected', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    // 两个方向都开放：过去因「会话类型判不出」被当成无权限，现在按配置放行。
    policy: createAccessPolicy({ direct: openScope(), group: openScope() }),
  });
  await presentCard(bridge, interaction, directContext({ conversationType: undefined }));
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_owner', chatId: 'ou_owner' });
  assert.equal(responses.length, 1, 'unknown direction + both scopes open must answer');
  assert.deepEqual(denialTexts(sent), []);
});

test('a legacy notify: card without a recorded type stays denied when only one scope is open', async () => {
  const { bridge, sent, responses, interaction } = fixture({
    policy: createAccessPolicy({ direct: openScope(), group: allowlistScope() }),
  });
  await presentCard(bridge, interaction, directContext({ conversationType: undefined }));
  await pressAnswer(bridge, sent, { operatorOpenId: 'ou_owner', chatId: 'ou_owner' });
  assert.equal(responses.length, 0, 'an ambiguous direction must not borrow the open scope');
  assert.deepEqual(denialTexts(sent), [DENIED_ANSWER_TEXT]);
});

test('the recorded conversation type persists with the card route and survives a restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notify-question-access-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const store = new StateStore(path);
  await store.load();
  const policy = createAccessPolicy({ direct: openScope(), group: allowlistScope() });
  const first = fixture({ policy, state: store });
  await presentCard(first.bridge, first.interaction, directContext());
  await first.bridge.waitForIdle();
  const routes = store.cardRouteEntries();
  assert.equal(routes.length, 1, 'the question card route is persisted');
  assert.equal(routes[0][1].conversationType, 'direct', 'the route keeps the delivery target type');

  // 重启：新 Bridge 只从 StateStore 水合路由，pending 已不存在。
  const restored = new StateStore(path);
  await restored.load();
  const second = fixture({ policy, state: restored });
  const messageId = routes[0][0];
  await second.bridge.onCardAction(pressEvent({
    messageId,
    action: 'answer:interaction-notify-1:0:方案 A',
    operatorOpenId: 'ou_owner',
    chatId: 'ou_owner',
  }));
  await second.bridge.waitForIdle();
  assert.deepEqual(denialTexts(second.sent), [],
    'the hydrated route type still lets the allowed sender through the access gate');
});
