import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createWorkspaceNotifier } from '../plugin-src/host/workspace-notifier.mjs';

// ── 会话首条提示词：磁盘持久化 + 空值自解释兜底 ─────────────────────────────
// notifier 的内存 Map 只活在进程里；磁盘存档（firstPromptFile）让首条提示词跨
// 宿主重启存活，存档取不到时再按本回合 triggerKind 给自解释兜底文案。本文件用
// 临时目录文件注入 firstPromptFile，直接对 notify 发出的文本断言。

const WORKSPACE = '/code/www/demo';

const SESSION = Object.freeze({ id: 'session-1', title: '修复登录', header: { cwd: WORKSPACE } });

/** 最小投递服务假件：捕获 sendWorkspaceNotice 的文本与 presentQuestion 的参数。 */
function firstPromptHarness({ delivered, firstPromptFile, logger = null } = {}) {
  const service = {
    listWorkspaceNotificationTargets: async () => [{
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }],
    listSessionSyncTargets: async () => [],
    resolveSessionOriginTarget: async () => null,
    sendWorkspaceNotice: async (botId, target, text, options) => {
      delivered.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
    presentWorkspaceQuestion: async (...args) => {
      delivered.push({ question: true, args });
      return false;
    },
  };
  const notifier = createWorkspaceNotifier({
    deliveryService: service,
    logger: logger ?? { debug() {}, warn() {} },
    ...(firstPromptFile ? { firstPromptFile } : {}),
  });
  return { notifier, service };
}

/** delivered 里只挑通知正文（presentQuestion 的捕获带 question 标记）。 */
function noticeTexts(delivered) {
  return delivered.filter((entry) => !entry.question).map((entry) => entry.text);
}

function presentedQuestions(delivered) {
  return delivered.filter((entry) => entry.question);
}

function userMessage(text, rpcId) {
  return {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', ...(rpcId ? { rpcId } : {}) }, content: [{ type: 'text', text }] },
  };
}

const goalMessage = () => ({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'goal' } } });

async function runTurn(notifier, session, { turn = 1, userEvent = null, reason = { kind: 'completed' } } = {}) {
  await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn } }, 'other');
  if (userEvent) await notifier.enqueue(session.id, session, userEvent, 'im');
  await notifier.enqueue(session.id, session, { type: 'turn/end', data: { turn, reason } }, 'other');
  await notifier.whenIdle();
}

async function withTempDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notifier-first-prompt-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('the first prompt persists to disk and reloads into a restarted notifier', async () => {
  await withTempDirectory(async (directory) => {
    // 嵌套路径不存在：notifier 建存档时要自建目录（与生产 $DSH_HOME 同形状）。
    const file = join(directory, 'integrations', 'dsh-im', 'notification-first-prompts.json');
    const boot1 = [];
    const { notifier: first } = firstPromptHarness({ delivered: boot1, firstPromptFile: file });
    await runTurn(first, SESSION, { userEvent: userMessage('实现会话首条提示词持久化', 'rpc-1') });
    assert.equal(boot1.length, 1);
    assert.match(boot1[0].text, /首条提示词：实现会话首条提示词持久化/u);
    // close 落盘 debounce 窗口内的改动，之后档案里能读到首条提示词。
    await first.close();
    const document = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(document.version, 1);
    assert.equal(document.prompts['session-1'], '实现会话首条提示词持久化');

    // 重启后的 notifier：内存 Map 从零起步，只靠存档回填。
    const boot2 = [];
    const { notifier: second } = firstPromptHarness({ delivered: boot2, firstPromptFile: file });
    await runTurn(second, SESSION);
    assert.equal(boot2.length, 1);
    assert.match(boot2[0].text, /首条提示词：实现会话首条提示词持久化/u);
    await second.close();
  });
});

test('the archived first prompt wins over a later different user message', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'notification-first-prompts.json');
    const { notifier: first } = firstPromptHarness({ delivered: [], firstPromptFile: file });
    await runTurn(first, SESSION, { userEvent: userMessage('第一条提示词原文', 'rpc-1') });
    await first.close();

    // 重启后同一会话再来一条不一样的用户输入：存档里的首条不被覆盖。
    const boot2 = [];
    const { notifier: second } = firstPromptHarness({ delivered: boot2, firstPromptFile: file });
    await runTurn(second, SESSION, { userEvent: userMessage('重启后第二条不一样的输入', 'rpc-2') });
    const text = noticeTexts(boot2).at(-1);
    assert.match(text, /首条提示词：第一条提示词原文/u);
    assert.match(text, /本条提示词：重启后第二条不一样的输入/u);
    // has 守卫跨重启仍然成立：新输入没有写进存档。
    await second.close();
    const document = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(document.prompts, { 'session-1': '第一条提示词原文' });
  });
});

test('a goal-driven turn falls back to the self-explanatory notice line', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'notification-first-prompts.json');
    const delivered = [];
    const { notifier } = firstPromptHarness({ delivered, firstPromptFile: file });
    const goalSession = { id: 'session-goal', title: 'Goal 会话', header: { cwd: WORKSPACE } };
    await runTurn(notifier, goalSession, { userEvent: goalMessage() });
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /首条提示词：无用户输入：goal 自动续跑/u);
    // goal 回合没有「首条提示词」可记：不标脏、不建档案文件。
    await notifier.close();
    assert.equal(existsSync(file), false);
  });
});

test('a user message without text falls back to 首条输入无文本内容', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'notification-first-prompts.json');
    const delivered = [];
    const { notifier } = firstPromptHarness({ delivered, firstPromptFile: file });
    // source.kind=user 但 content 为空数组：无文本内容。
    await runTurn(notifier, { id: 'session-empty', title: '空输入', header: { cwd: WORKSPACE } }, {
      userEvent: { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [] } },
    });
    // 纯图片 content 同口径：textFromHarnessContent 只取 text 块。
    await runTurn(notifier, { id: 'session-image', title: '图片输入', header: { cwd: WORKSPACE } }, {
      turn: 1,
      userEvent: {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'image', source: { kind: 'base64', mime: 'image/png', data: 'x' } }],
        },
      },
    });
    const texts = noticeTexts(delivered);
    assert.equal(texts.length, 2);
    assert.match(texts[0], /首条提示词：首条输入无文本内容/u);
    assert.match(texts[1], /首条提示词：首条输入无文本内容/u);
    await notifier.close();
    // 无文本的用户输入没有可存的首条提示词：同样不建档案。
    assert.equal(existsSync(file), false);
  });
});

test('a turn without any user/message event keeps the — placeholder', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'notification-first-prompts.json');
    const delivered = [];
    const { notifier } = firstPromptHarness({ delivered, firstPromptFile: file });
    const silentSession = { id: 'session-silent', title: '静默会话', header: { cwd: WORKSPACE } };
    await runTurn(notifier, silentSession);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /首条提示词：—/u);
    await notifier.close();
    assert.equal(existsSync(file), false);
  });
});

test('a notifier without firstPromptFile keeps the legacy in-memory behavior', async () => {
  const delivered = [];
  const { notifier } = firstPromptHarness({ delivered });
  // goal 回合照旧出兜底文案。
  const goalSession = { id: 'session-goal', title: 'Goal 会话', header: { cwd: WORKSPACE } };
  await runTurn(notifier, goalSession, { userEvent: goalMessage() });
  assert.match(delivered[0].text, /首条提示词：无用户输入：goal 自动续跑/u);
  // user 回合照旧出提示词原文。
  await runTurn(notifier, SESSION, { userEvent: userMessage('纯内存的提示词', 'rpc-1') });
  assert.match(delivered[1].text, /首条提示词：纯内存的提示词/u);
  // 没有存档：close() 保持历史同步收尾（返回 undefined），零文件副作用。
  assert.equal(notifier.close(), undefined);
});

test('question notices take the archived first prompt after a restart', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'notification-first-prompts.json');
    const { notifier: first } = firstPromptHarness({ delivered: [], firstPromptFile: file });
    await runTurn(first, SESSION, { userEvent: userMessage('提问会话的首条提示词', 'rpc-1') });
    await first.close();

    const boot2 = [];
    const { notifier: second } = firstPromptHarness({ delivered: boot2, firstPromptFile: file });
    await second.presentQuestion(SESSION.id, WORKSPACE, { id: 'q1', questions: [] }, {});
    assert.equal(presentedQuestions(boot2).at(-1).args[2].questionNotice.firstPrompt, '提问会话的首条提示词');
    // 全新会话且本回合没有任何输入：firstPrompt 为 null，展示层落「—」。
    await second.presentQuestion('session-question-fresh', WORKSPACE, { id: 'q2', questions: [] }, {});
    assert.equal(presentedQuestions(boot2).at(-1).args[2].questionNotice.firstPrompt, null);
    await second.close();
  });
});
