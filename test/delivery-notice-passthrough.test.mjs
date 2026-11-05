import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';

const BOT_ID = 'bot_one';
const TARGET = Object.freeze({ targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } });
const TEXT = '⚠️[异常] 任务异常结束\n工作区：demo（/code/www/demo）\n\n原因：error\nboom';

/**
 * 最小完整 adapter（DeliveryService.validateAdapter 要求 8 个方法）：只负责
 * ownsBot 认领与记录 sendText 的完整入参，不触碰任何真实渠道。
 */
function recordingAdapter({ channel = 'telegram', botId = BOT_ID } = {}) {
  const sends = [];
  const adapter = {
    channel,
    sends,
    // ////////////////  核心逻辑  start  ////////////////////////////////////////////////
    ownsBot: (candidate) => candidate === botId,
    listBots: () => [botId],
    listTargets: () => [structuredClone(TARGET)],
    listSuggestions: () => [],
    createTarget: async (_botId, target) => structuredClone(target),
    updateTarget: async (_botId, targetId, replacement) => ({ targetId, ...structuredClone(replacement) }),
    deleteTarget: async () => {},
    /** 记录一次投递：文本原样、options 原样，便于断言 notice 透传/丢弃。 */
    async sendText(...args) {
      const [sentBotId, sentTarget, sentText, options = {}] = args;
      sends.push({ botId: sentBotId, target: sentTarget, text: sentText, options });
      return { sent: true };
    },
    // ////////////////  核心逻辑  end  //////////////////////////////////////////////////
  };
  return adapter;
}

/** 组装一个已注册 adapter 的 DeliveryService，并把记录器一并返回。 */
function fixture(options) {
  const adapter = recordingAdapter(options);
  const service = createDeliveryService();
  service.registerAdapter(adapter);
  return { service, sends: adapter.sends };
}

test('a valid structured notice reaches adapter.sendText options unchanged', async () => {
  const { service, sends } = fixture();
  const notice = {
    title: '⚠️[异常] 任务异常结束',
    severity: 'warning',
    header: '工作区：demo（/code/www/demo）',
    body: '原因：error\nboom',
    banner: '**⚠️[异常] 任务异常结束**\n原因：error\nboom',
  };

  assert.deepEqual(await service.sendWorkspaceNotice(BOT_ID, TARGET, TEXT, {
    format: 'markdown', notice,
  }), { sent: true });

  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, TEXT, '纯文本必须原样下发（非飞书渠道只读 text）');
  assert.equal(sends[0].options.format, 'markdown');
  assert.deepEqual(sends[0].options.notice, notice);
});

test('invalid notice shapes are ignored while the flat text still delivers', async () => {
  const { service, sends } = fixture();
  const invalidShapes = [
    ['null', null],
    ['非对象字符串', 'notice-as-string'],
    ['数组', ['notice']],
    ['缺 title/severity', {}],
    ['title 只有空白', { title: '   ', severity: 'warning' }],
    ['severity 不在枚举', { title: 'x', severity: 'urgent' }],
    ['severity 大小写不匹配', { title: 'x', severity: 'WARNING' }],
    ['header 非字符串', { title: 'x', severity: 'warning', header: 5 }],
    ['body 非字符串', { title: 'x', severity: 'warning', body: null }],
    ['banner 非字符串', { title: 'x', severity: 'warning', banner: 7 }],
    ['banner 是对象', { title: 'x', severity: 'warning', banner: {} }],
  ];

  for (const [label, notice] of invalidShapes) {
    const result = await service.sendWorkspaceNotice(BOT_ID, TARGET, TEXT, {
      format: 'markdown', notice,
    });
    const sent = sends.at(-1);
    assert.deepEqual(result, { sent: true }, `${label}：形状问题不能打断投递`);
    assert.equal(sent.text, TEXT, `${label}：纯文本仍然原样送达`);
    assert.equal(sent.options.format, 'markdown', `${label}：format 不受影响`);
    assert.equal(Object.hasOwn(sent.options, 'notice'), false, `${label}：非法 notice 被整条丢弃`);
  }
  assert.equal(sends.length, invalidShapes.length);
});

test('an invalid notice with plain format also keeps the legacy delivery', async () => {
  const { service, sends } = fixture();
  await service.sendWorkspaceNotice(BOT_ID, TARGET, TEXT, {
    notice: { title: 'x', severity: 'nope' },
  });

  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, TEXT);
  // plain 格式不会带 format 键，也不带 notice 键——与历史调用完全一致。
  assert.equal(Object.hasOwn(sends[0].options, 'format'), false);
  assert.equal(Object.hasOwn(sends[0].options, 'notice'), false);
});

test('a valid notice is normalized: unknown keys dropped and an empty banner omitted', async () => {
  const { service, sends } = fixture();
  const notice = {
    title: 'ℹ️[信息] 任务已中断',
    severity: 'info',
    header: '工作区：demo（/code/www/demo）',
    body: '原因：interrupted',
    banner: '',
    noticeId: 'notice-1',
    unexpected: true,
  };

  await service.sendWorkspaceNotice(BOT_ID, TARGET, TEXT, { format: 'markdown', notice });

  // noticeId 自 2d7652b6 起是合法透传字段；unexpected 这类 unknown 键仍被丢弃。
  assert.deepEqual(sends[0].options.notice, {
    title: 'ℹ️[信息] 任务已中断',
    severity: 'info',
    header: '工作区：demo（/code/www/demo）',
    body: '原因：interrupted',
    noticeId: 'notice-1',
  });
  assert.equal(Object.hasOwn(sends[0].options.notice, 'banner'), false);
});

test('a notice with a non-empty banner keeps it verbatim', async () => {
  const { service, sends } = fixture();
  const banner = '**❌[致命] 上次宿主异常退出（疑似 kill/崩溃）**\n原因：crash';
  await service.sendWorkspaceNotice(BOT_ID, TARGET, TEXT, {
    format: 'markdown',
    notice: { title: '❌[致命] x', severity: 'fatal', header: '时间：—', body: '', banner },
  });
  assert.equal(sends[0].options.notice.banner, banner);
  assert.equal(sends[0].options.notice.severity, 'fatal');
});
