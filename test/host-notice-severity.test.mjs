import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  hostLifecyclePaths,
  installHostExitNotice,
  reconcileHostCrashNotice,
} from '../plugin-src/host/host-lifecycle.mjs';
import {
  createWorkspaceNotifier,
  crashNotice,
  crashNoticeText,
  formatLocalTime,
  sendHostEventNotice,
  shutdownNotice,
  shutdownNoticeText,
  startupNotice,
  startupNoticeText,
} from '../plugin-src/host/workspace-notifier.mjs';

/** 冻结时钟：通知里的 时间/耗时 都由 Date.now() 生成，注入后文案可逐字断言。 */
const FIXED = Date.UTC(2024, 0, 2, 3, 4, 5);
const STAMP = `时间：${formatLocalTime(FIXED)}`;
const QUIET = { warn() {}, debug() {}, info() {} };
const HOST_TARGET = Object.freeze({
  channel: 'feishu',
  botId: 'bot_one',
  targetId: 'tgt_one',
  target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
});

const SESSION = Object.freeze({ id: 'session-1', title: '修复登录', header: { cwd: '/code/www/demo' } });

/**
 * 极简通知夹具：一个投递目标、无 session-sync，记录 sendWorkspaceNotice 的
 * 完整入参（尤其第四个 options，用来观察 notice 是否随投递下发）。
 */
function harness({ delivered } = {}) {
  const service = {
    listWorkspaceNotificationTargets: async () => ([{
      channel: 'feishu',
      botId: 'bot-a',
      targetId: 'tgt_one',
      target: { targetId: 'tgt_one', kind: 'user', route: { openId: 'ou_one' } },
    }]),
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text, options = {}) => {
      delivered.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
    presentWorkspaceQuestion: async () => false,
  };
  return createWorkspaceNotifier({ deliveryService: service, logger: QUIET });
}

/** 跑完一轮 turn：start → user/message → assistant/message → turn/end。 */
async function runTurn(notifier, session, {
  prompt = '修复登录', text = '做完了', reason = { kind: 'completed' },
} = {}) {
  await notifier.enqueue(session.id, session, { type: 'turn/start', data: { turn: 1 } }, 'other');
  await notifier.enqueue(session.id, session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: prompt }] },
  }, 'im');
  await notifier.enqueue(session.id, session, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text }] } },
  }, 'other');
  await notifier.enqueue(session.id, session, {
    type: 'turn/end', data: { turn: 1, reason },
  }, 'other');
  await notifier.whenIdle();
}

/**
 * 工作区/会话字段块（历史顺序），与通知正文逐字对应。
 * 默认七行（失败/中断通知）；完成通知额外带四行性能字段，传 withCompletionMetrics=true。
 */
function expectedHeader({ firstPrompt, prompt }, withCompletionMetrics = false) {
  return [
    '工作区：demo（/code/www/demo）',
    '会话：修复登录',
    'Session ID：session-1',
    `首条提示词：${firstPrompt}`,
    `本条提示词：${prompt}`,
    STAMP,
    '耗时：0秒',
    ...(withCompletionMetrics ? [
      '模型：—',
      '步数：— · 工具调用 —',
      'Token：—',
      '上下文：—',
    ] : []),
  ].join('\n');
}

/** 假 process：只实现退出通知用到的 on/removeListener/exit 与 pid。 */
function fakeProcess() {
  const listeners = new Map();
  const recorded = { exits: [], registered: [] };
  return {
    recorded,
    pid: 777,
    on(signal, handler) {
      recorded.registered.push(signal);
      listeners.set(signal, [...(listeners.get(signal) ?? []), handler]);
    },
    removeListener(signal, handler) {
      listeners.set(signal, (listeners.get(signal) ?? []).filter((entry) => entry !== handler));
    },
    emit(signal) {
      for (const handler of [...(listeners.get(signal) ?? [])]) handler(signal);
    },
    exit(code) {
      recorded.exits.push({ code });
    },
  };
}

/** 只提供启动目标列举与发送记录的主机级投递服务桩。 */
function hostService({ sends } = {}) {
  return {
    listStartupNotificationTargets: async () => [HOST_TARGET],
    sendWorkspaceNotice: async (botId, target, text, options = {}) => {
      sends.push({ botId, targetId: target.targetId, text, options });
      return { sent: true };
    },
  };
}

test('host event notices keep the historical flat text and expose info/stop/fatal', () => {
  // ////////////////  准备数据  start  ////////////////////////////////////////////////
  const startup = startupNotice(FIXED);
  const shutdown = shutdownNotice(FIXED);
  const crash = crashNotice(FIXED);
  // ////////////////  准备数据  end  //////////////////////////////////////////////////
  // ////////////////  核心逻辑  start  ////////////////////////////////////////////////
  // 扁平 text 与历史 join('\n') 的产物逐字一致（标题行 + `时间：` 行）。
  assert.equal(startup.text, `🚀 DSH 已启动\n${STAMP}`);
  assert.equal(shutdown.text, `🛑[停止] DSH 宿主已停止\n${STAMP}`);
  assert.equal(crash.text, `❌[致命] 上次宿主异常退出（疑似 kill/崩溃）\n${STAMP}`);
  // 历史文本导出继续可用，且与新结构里的 text 完全同源。
  assert.equal(startupNoticeText(FIXED), startup.text);
  assert.equal(shutdownNoticeText(FIXED), shutdown.text);
  assert.equal(crashNoticeText(FIXED), crash.text);
  // ////////////////  核心逻辑  end  //////////////////////////////////////////////////
  // ////////////////  返回  start  ////////////////////////////////////////////////////
  assert.deepEqual(startup.notice, {
    title: '🚀 DSH 已启动', severity: 'info', header: STAMP, body: '',
  });
  assert.deepEqual(shutdown.notice, {
    title: '🛑[停止] DSH 宿主已停止', severity: 'stop', header: STAMP, body: '',
  });
  assert.deepEqual(crash.notice, {
    title: '❌[致命] 上次宿主异常退出（疑似 kill/崩溃）',
    severity: 'fatal',
    header: STAMP,
    body: '',
    banner: '**❌[致命] 上次宿主异常退出（疑似 kill/崩溃）**\n原因：crash',
  });
  // 非异常组（info/stop）绝不能带 banner 键，飞书侧只按 severity 决定横幅。
  assert.equal(Object.hasOwn(startup.notice, 'banner'), false);
  assert.equal(Object.hasOwn(shutdown.notice, 'banner'), false);
});

test('completed turn: success notice, no banner, flat text keeps the legacy layout', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FIXED });
  const delivered = [];
  const notifier = harness({ delivered });
  await runTurn(notifier, SESSION, { prompt: '实现登录' });

  assert.equal(delivered.length, 1);
  const { text, options } = delivered[0];
  assert.equal(options.format, 'markdown');
  // noticeId（通知实例 id，randomUUID 生成、同事件多目标共用）只断言形状；
  // 其余字段保持逐字 deepEqual（完成通知字段块比旧版多四行性能字段，缺值落「—」）。
  const { noticeId, ...notice } = options.notice;
  assert.equal(typeof noticeId, 'string');
  assert.deepEqual(notice, {
    title: '✅[完成] 任务完成',
    severity: 'success',
    header: expectedHeader({ firstPrompt: '实现登录', prompt: '实现登录' }, true),
    body: '最终回复：做完了',
  });
  assert.equal(Object.hasOwn(options.notice, 'banner'), false, 'success 不属于异常组');
  // 扁平全文：标题、字段块（含四行性能字段）、空行、正文——逐字一致。
  assert.equal(text, [
    '✅[完成] 任务完成',
    expectedHeader({ firstPrompt: '实现登录', prompt: '实现登录' }, true),
    '',
    '最终回复：做完了',
  ].join('\n'));
});

test('failed turn keeps ⚠️[异常] and adds a warning banner with the error head', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FIXED });
  const delivered = [];
  const notifier = harness({ delivered });
  await runTurn(notifier, SESSION, {
    prompt: '出错的提示', reason: { kind: 'error', error: { message: 'boom' } },
  });

  assert.equal(delivered.length, 1);
  const { text, options } = delivered[0];
  const { noticeId, ...notice } = options.notice;
  assert.equal(typeof noticeId, 'string');
  assert.deepEqual(notice, {
    title: '⚠️[异常] 任务异常结束',
    severity: 'warning',
    header: expectedHeader({ firstPrompt: '出错的提示', prompt: '出错的提示' }),
    body: '原因：error\nboom',
    banner: '**⚠️[异常] 任务异常结束**\n原因：error\nboom',
  });
  assert.equal(text, [
    '⚠️[异常] 任务异常结束',
    expectedHeader({ firstPrompt: '出错的提示', prompt: '出错的提示' }),
    '',
    '原因：error',
    'boom',
  ].join('\n'));
});

test('interrupted turn keeps ℹ️[信息] and stays outside the exception group', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FIXED });
  const delivered = [];
  const notifier = harness({ delivered });
  await runTurn(notifier, SESSION, { prompt: '会被中断', reason: { kind: 'interrupted' } });

  assert.equal(delivered.length, 1);
  const { text, options } = delivered[0];
  const { noticeId, ...notice } = options.notice;
  assert.equal(typeof noticeId, 'string');
  assert.deepEqual(notice, {
    title: 'ℹ️[信息] 任务已中断',
    severity: 'info',
    header: expectedHeader({ firstPrompt: '会被中断', prompt: '会被中断' }),
    body: '原因：interrupted',
  });
  assert.equal(Object.hasOwn(options.notice, 'banner'), false, 'info 不属于异常组');
  // 无错误详情时不追加空行/占位符，正文只有 `原因：` 一行。
  assert.equal(text, [
    'ℹ️[信息] 任务已中断',
    expectedHeader({ firstPrompt: '会被中断', prompt: '会被中断' }),
    '',
    '原因：interrupted',
  ].join('\n'));
});

test('warning without an error message still gets a two-line banner', async () => {
  const delivered = [];
  const notifier = harness({ delivered });
  await runTurn(notifier, SESSION, { reason: { kind: 'blocked' } });

  assert.equal(delivered.length, 1);
  const notice = delivered[0].options.notice;
  assert.equal(notice.severity, 'warning');
  assert.equal(notice.banner, '**⚠️[异常] 任务异常结束**\n原因：blocked');
  assert.doesNotMatch(delivered[0].text, /\bboom\b/u);
});

test('the banner shows only the first error line and clips it to 160 characters', async () => {
  // 多行错误：横幅只取首行，纯文本正文保留完整多行详情。
  const multiLine = [];
  const multiNotifier = harness({ delivered: multiLine });
  await runTurn(multiNotifier, SESSION, {
    reason: { kind: 'error', error: { message: '第一行详情\n第二行详情' } },
  });
  assert.equal(multiLine.length, 1);
  assert.equal(
    multiLine[0].options.notice.banner,
    '**⚠️[异常] 任务异常结束**\n原因：error\n第一行详情',
  );
  assert.match(multiLine[0].text, /原因：error\n第一行详情\n第二行详情$/u);

  // 超长错误：横幅首行截断为 160 字 + 省略号，正文仍是完整的 200 字。
  const long = '长'.repeat(200);
  const longOverflow = [];
  const longNotifier = harness({ delivered: longOverflow });
  await runTurn(longNotifier, SESSION, { reason: { kind: 'error', error: { message: long } } });
  const lines = longOverflow[0].options.notice.banner.split('\n');
  assert.deepEqual(lines.slice(0, 2), ['**⚠️[异常] 任务异常结束**', '原因：error']);
  assert.equal(lines[2], `${'长'.repeat(160)}…`);
  assert.equal(lines[2].length, 161);
  assert.match(longOverflow[0].text, new RegExp(`原因：error\\n${long}$`, 'u'));
});

test('host event delivery carries the structured notice beside the flat text', async () => {
  const sends = [];
  const service = hostService({ sends });
  const crash = crashNotice(FIXED);

  await sendHostEventNotice(service, 'crash', crash.text, { logger: QUIET, notice: crash.notice });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].botId, 'bot_one');
  assert.equal(sends[0].targetId, 'tgt_one');
  assert.equal(sends[0].text, crash.text);
  // 5.8.6 合并：notice（severity 样式卡）与 actions（通知操作按钮）在同一份
  // 投递选项里并存；崩溃通知按 §4.3 只带 status/menu 导航按钮。
  const options = sends[0].options;
  assert.equal(options.format, 'markdown');
  assert.deepEqual(options.notice, crash.notice);
  assert.deepEqual(
    options.actions.buttons.map((button) => button.id),
    ['status', 'menu'],
  );
  assert.equal(typeof options.actions.notificationId, 'string');

  // 没有 notice 时保持历史选项：不额外注入 notice 键（启动通知仍带内置按钮）。
  sends.length = 0;
  await sendHostEventNotice(service, 'startup', startupNoticeText(FIXED), { logger: QUIET });
  assert.equal(sends[0].options.format, 'markdown');
  assert.equal(Object.hasOwn(sends[0].options, 'notice'), false);

  // 既没有 notice 也没有按钮的宿主事件（shutdown）保持最小历史形状。
  sends.length = 0;
  await sendHostEventNotice(service, 'shutdown', shutdownNoticeText(FIXED), {
    logger: QUIET, notice: null,
  });
  assert.deepEqual(sends[0].options, { format: 'markdown' });
});

test('crash reconciliation sends the fatal notice with its banner through the lifecycle', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notice-severity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  await writeFile(paths.heartbeatFile, `${JSON.stringify({
    version: 1, bootId: 'boot-previous', pid: 111, startedAt: 1, updatedAt: 2,
  }, null, 2)}\n`);

  const sends = [];
  const reported = await reconcileHostCrashNotice(hostService({ sends }), {
    logger: QUIET,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: 'boot-current',
    now: () => FIXED,
  });

  assert.equal(reported, true);
  const crash = crashNotice(FIXED);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, crash.text);
  assert.equal(sends[0].options.notice.severity, 'fatal');
  assert.match(sends[0].options.notice.banner, /^\*\*❌\[致命\]/u);
  assert.deepEqual(sends[0].options.notice, crash.notice);
});

test('the exit notice keeps the stop text and adds a stop notice without banner', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notice-severity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const sends = [];
  const processLike = fakeProcess();

  installHostExitNotice(null, hostService({ sends }), {
    logger: QUIET,
    cleanExitFile: paths.cleanExitFile,
    bootId: 'boot-current',
    deadlineMs: 1_000,
    processLike,
  });
  processLike.emit('SIGTERM');
  // 等待 best-effort 链路走完（标记 + 停止通知 + 显式退出）。
  for (let i = 0; i < 100 && processLike.recorded.exits.length === 0; i += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }

  assert.equal(processLike.recorded.exits.length, 1);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^🛑\[停止\] DSH 宿主已停止\n时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  assert.equal(sends[0].options.notice.title, '🛑[停止] DSH 宿主已停止');
  assert.equal(sends[0].options.notice.severity, 'stop');
  assert.equal(Object.hasOwn(sends[0].options.notice, 'banner'), false);
});
