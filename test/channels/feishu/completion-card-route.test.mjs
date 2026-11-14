import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile, writeFile } from 'node:fs/promises';
import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';
import { StateStore } from '../../../src/channels/feishu/state-store.mjs';
import { createAccessPolicy, createAccessPolicyScope } from '../../../src/channels/shared/access-policy.mjs';
import {
  COMMAND_PERMISSION_DENIED_MESSAGE,
  configuredAccessPolicy,
} from '../access-policy-fixture.mjs';

/** 私聊+群聊同名单的 allowlist 策略，用于统一回执口径用例。 */
function allowlistScopeBoth(userEntries) {
  return createAccessPolicy({
    direct: createAccessPolicyScope({
      mode: 'allowlist',
      open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
      allowlist: { users: userEntries },
    }),
    group: createAccessPolicyScope({
      mode: 'allowlist',
      open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
      allowlist: { users: userEntries },
    }),
  });
}

// ── helpers (mirror the bridge.test.mjs fixtures) ──────────────────────────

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

/**
 * 记录型客户端：create 与 reply 的每条出站消息（含 messageId）都推给 onSend，
 * 话题内回复与主聊天消息在断言里无差别可见。
 */
function cardClient(onSend, onPatch = null) {
  let sequence = 0;
  let replySequence = 0;
  const client = {
    im: { v1: { message: { create: async (request) => {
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
    } } } },
  };
  if (typeof onPatch === 'function') {
    client.im.v1.message.patch = async (request) => (
      await onPatch(request) ?? { code: 0 }
    );
  }
  client.im.v1.message.reply = async (request) => {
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
  };
  return client;
}

function cards(messages) { return messages.filter((m) => m.msgType === 'interactive'); }

function cardsByTitle(messages, title) {
  return cards(messages).filter((card) => card.content.header?.title?.content === title);
}

function textMessages(messages) {
  return messages.filter((m) => m.msgType !== 'interactive')
    .map((m) => JSON.parse(m.content).text);
}

/**
 * 飞书卡片按压的真实事件形态：operator.open_id、action.value（卡片按钮
 * behaviors 里登记的回调值）、context.open_message_id（卡片消息本身）、
 * context.open_chat_id（卡片所在聊天）。
 */
function pressEvent({ messageId, action, operatorOpenId, chatId }) {
  return {
    operator: { open_id: operatorOpenId },
    action: { value: { action } },
    context: {
      open_message_id: messageId,
      open_chat_id: chatId,
    },
  };
}

async function stateStoreFixture() {
  const path = join(tmpdir(), `dsh-im-completion-route-${Math.random().toString(36).slice(2)}.json`);
  const store = new StateStore(path);
  await store.load();
  return { path, store, state: store };
}

function watchHarness() {
  const listeners = [];
  // selectedWorkspacePath 会对工作区做 stat 校验，fixture 必须给真实存在的目录。
  const workspaceRoot = join(tmpdir(), 'dsh-im-completion-route-work');
  mkdirSync(workspaceRoot, { recursive: true });
  const workspace = realpathSync(workspaceRoot);
  return {
    ensureRunning: async () => true,
    currentWorkspace: () => workspace,
    listWorkspaces: async () => [workspace],
    listWorkspaceSessions: async (workspacePath) => ({
      workspace: workspacePath,
      sessions: [{ sessionId: 'thread-session', title: 'Thread Session' }],
    }),
    bindWorkspaceSession: async (_key, sessionId) => ({ sessionId, title: `Title ${sessionId}` }),
    switchWorkspace: async (path) => path,
    rpc: async (method) => (method === 'session.history' ? { events: [] } : null),
    watchHarnessEvents: ({ signal, onSessionEvent, onReconnect }) => {
      listeners.push({ signal, onSessionEvent, onReconnect });
      return new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
    },
    _listeners: listeners,
  };
}

/** 话题键的 watch 条目：完成卡以话题内回复形式推送（replyToMessageId）。 */
async function threadWatchFixture({ lastSeq = 10 } = {}) {
  const fixture = await stateStoreFixture();
  await fixture.state.setWatch('group:oc_chat:thread:ot_tid', {
    sessionId: 'thread-session',
    title: 'Thread Session',
    chatId: 'oc_chat',
    lastSeq,
    replyToMessageId: 'om_root',
  });
  return fixture;
}

async function deliverCompletion(harness) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness._listeners.length, 1, 'the event watcher must be registered');
  harness._listeners[0].onSessionEvent({
    sessionId: 'thread-session',
    event: {
      type: 'turn/end', seq: 11, time: Date.now(),
      data: { turn: 'topic', reason: { kind: 'completed' } },
    },
  });
}

function menuCards(messages) {
  return cards(messages).filter((card) => typeof card.content.header?.title?.content === 'string'
    && card.content.header.title.content.includes('助手'));
}

test('completion card delivered into a topic keeps a pressable route', async () => {
  const fixture = await threadWatchFixture();
  try {
    const sent = [];
    const harness = watchHarness();
    const bridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      harness,
      state: fixture.state,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });
    await deliverCompletion(harness);
    await bridge.waitForIdle();

    const completionCards = cardsByTitle(sent, '✅ 任务完成');
    assert.equal(completionCards.length, 1, 'exactly one completion card is pushed');
    const completionMessageId = completionCards[0].messageId;
    assert.ok(completionMessageId, 'the completion card message id is known');

    await bridge.onCardAction(pressEvent({
      messageId: completionMessageId,
      action: 'sessions',
      operatorOpenId: 'ou_owner',
      chatId: 'oc_chat',
    }));
    await bridge.waitForIdle();
    assert.equal(
      cardsByTitle(sent, '📂 会话列表').length,
      1,
      'pressing 会话列表 on the completion card opens the session list',
    );

    await bridge.onCardAction(pressEvent({
      messageId: completionMessageId,
      action: 'back_to_menu',
      operatorOpenId: 'ou_owner',
      chatId: 'oc_chat',
    }));
    await bridge.waitForIdle();
    assert.ok(
      menuCards(sent).length >= 1,
      'pressing 返回菜单 on the completion card reopens the menu',
    );
  } finally {
    await rm(fixture.path, { force: true });
  }
});

test('completion card buttons still work after a restart via the persisted route', async () => {
  const fixture = await threadWatchFixture();
  try {
    const harness = watchHarness();
    const firstBridge = new FeishuHarnessBridge({
      client: cardClient(async () => {}),
      channel: {},
      harness,
      state: fixture.state,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });
    await deliverCompletion(harness);
    await firstBridge.waitForIdle();

    // Restart hydration reads state.json back into a fresh bridge + store.
    const revived = new StateStore(fixture.path);
    await revived.load();
    const sent = [];
    const secondBridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      harness: watchHarness(),
      state: revived,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });

    await secondBridge.onCardAction(pressEvent({
      messageId: 'om_reply_1',
      action: 'sessions',
      operatorOpenId: 'ou_owner',
      chatId: 'oc_chat',
    }));
    await secondBridge.waitForIdle();
    assert.equal(
      cardsByTitle(sent, '📂 会话列表').length,
      1,
      'after a restart the completion card still opens the session list',
    );
  } finally {
    await rm(fixture.path, { force: true });
  }
});

test('completion card press after route eviction reaches a watch-only topic by reconstruction', async () => {
  const fixture = await threadWatchFixture();
  // 真实淘汰模拟：把 cardRoutes 从持久化状态里剥掉（等价于被 200 容量淘汰 +
  // dropCardRoute），只剩 watch 条目还能证明 om_reply_1 属于哪个话题。
  const evictedPath = `${fixture.path}.evicted.json`;
  const raw = JSON.parse(await readFile(fixture.path, 'utf8'));
  delete raw.cardRoutes;
  await writeFile(evictedPath, JSON.stringify(raw));
  const evictedStore = new StateStore(evictedPath);
  await evictedStore.load();
  try {
    const harness = watchHarness();
    const firstBridge = new FeishuHarnessBridge({
      client: cardClient(async () => {}),
      channel: {},
      harness,
      state: fixture.state,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });
    await deliverCompletion(harness);
    await firstBridge.waitForIdle();

    const sent = [];
    const evictedBridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      harness: watchHarness(),
      state: evictedStore,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });

    await evictedBridge.onCardAction(pressEvent({
      messageId: 'om_reply_1',
      action: 'sessions',
      operatorOpenId: 'ou_owner',
      chatId: 'oc_chat',
    }));
    await evictedBridge.waitForIdle();
    assert.equal(
      cardsByTitle(sent, '📂 会话列表').length,
      1,
      'a watch-only topic card reconstructs its route and opens the session list',
    );
  } finally {
    await rm(fixture.path, { force: true });
    await rm(evictedPath, { force: true });
  }
});

test('an unroutable card answers an allowed operator with an explicit receipt', async () => {
  const fixture = await stateStoreFixture();
  try {
    const sent = [];
    const bridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      harness: watchHarness(),
      state: fixture.state,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });

    await bridge.onCardAction(pressEvent({
      messageId: 'om_gone',
      action: 'sessions',
      operatorOpenId: 'ou_owner',
      chatId: 'oc_stray',
    }));
    await bridge.waitForIdle();
    const texts = textMessages(sent);
    assert.ok(
      texts.some((text) => text.includes('过期')),
      `an unroutable card must answer with explicit guidance, got: ${JSON.stringify(texts)}`,
    );
  } finally {
    await rm(fixture.path, { force: true });
  }
});

test('an unroutable card stays silent for an operator the policy denies', async () => {
  const fixture = await stateStoreFixture();
  try {
    const sent = [];
    const bridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      accessPolicy: configuredAccessPolicy({
        channel: 'feishu',
        config: { ownerOpenIds: ['ou_owner'] },
        users: [{ id: 'ou_member', canExecuteCommands: true }],
      }),
      harness: watchHarness(),
      state: fixture.state,
      status: bridgeStatus(),
    });

    await bridge.onCardAction(pressEvent({
      messageId: 'om_gone',
      action: 'sessions',
      operatorOpenId: 'ou_stranger',
      chatId: 'oc_stray',
    }));
    await bridge.waitForIdle();
    assert.deepEqual(sent, [], 'an unroutable card must stay silent for a denied operator');
  } finally {
    await rm(fixture.path, { force: true });
  }
});

test('an unroutable card answers a policy-allowed operator with an explicit receipt', async () => {
  const fixture = await stateStoreFixture();
  const allowlisted = allowlistScopeBoth([{ id: 'ou_member', canExecuteCommands: true }]);
  try {
    const sent = [];
    const bridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      accessPolicy: { getSettings: () => allowlisted },
      harness: watchHarness(),
      state: fixture.state,
      status: bridgeStatus(),
    });

    await bridge.onCardAction(pressEvent({
      messageId: 'om_gone',
      action: 'sessions',
      operatorOpenId: 'ou_member',
      chatId: 'oc_stray',
    }));
    await bridge.waitForIdle();
    const texts = textMessages(sent);
    assert.ok(
      texts.some((text) => text.includes('过期')),
      `a policy-allowed operator must get explicit guidance on an unroutable card, got: ${JSON.stringify(texts)}`,
    );
    assert.equal(cards(sent).length, 0, 'no menu or list may open for an unroutable card');
  } finally {
    await rm(fixture.path, { force: true });
  }
});

test('a command-denied operator pressing an evicted completion card gets an explicit denial', async () => {
  const fixture = await threadWatchFixture();
  const evictedPath = `${fixture.path}.evicted.json`;
  const raw = JSON.parse(await readFile(fixture.path, 'utf8'));
  delete raw.cardRoutes;
  await writeFile(evictedPath, JSON.stringify(raw));
  const evictedStore = new StateStore(evictedPath);
  await evictedStore.load();
  try {
    const harness = watchHarness();
    const firstBridge = new FeishuHarnessBridge({
      client: cardClient(async () => {}),
      channel: {},
      harness,
      state: fixture.state,
      status: bridgeStatus(),
      allowedSenderOpenIds: new Set(['ou_owner']),
    });
    await deliverCompletion(harness);
    await firstBridge.waitForIdle();

    const sent = [];
    const evictedBridge = new FeishuHarnessBridge({
      client: cardClient(async (outgoing) => sent.push(outgoing)),
      channel: {},
      accessPolicy: {
        getSettings: () => allowlistScopeBoth([{ id: 'ou_member', canExecuteCommands: false }]),
      },
      harness: watchHarness(),
      state: evictedStore,
      status: bridgeStatus(),
    });

    await evictedBridge.onCardAction(pressEvent({
      messageId: 'om_reply_1',
      action: 'sessions',
      operatorOpenId: 'ou_member',
      chatId: 'oc_chat',
    }));
    await evictedBridge.waitForIdle();
    const texts = textMessages(sent);
    assert.ok(
      texts.includes(COMMAND_PERMISSION_DENIED_MESSAGE),
      `a command-denied operator must get the explicit denial, got: ${JSON.stringify(texts)}`,
    );
    assert.equal(
      cardsByTitle(sent, '📂 会话列表').length,
      0,
      'a command-denied operator must not open the session list',
    );
  } finally {
    await rm(fixture.path, { force: true });
    await rm(evictedPath, { force: true });
  }
});
