import assert from 'node:assert/strict';
import test from 'node:test';

import { FeishuRuntime } from '../../../src/channels/feishu/feishu-runtime.mjs';

const TARGET = Object.freeze({ targetId: 'dm', kind: 'user', route: { openId: 'ou_fixture_user' } });
const TEXT = '⚠️[异常] 任务异常结束\n工作区：demo（/code/www/demo）\n\n原因：error\nboom';
const NOTICE = Object.freeze({
  title: '⚠️[异常] 任务异常结束',
  severity: 'warning',
  header: '工作区：demo（/code/www/demo）',
  body: '原因：error\nboom',
  banner: '**⚠️[异常] 任务异常结束**\n原因：error\nboom',
});
/** 历史裸 markdown 卡的精确字节：无 notice 时唯一允许发出的内容。 */
const LEGACY_MARKDOWN = JSON.stringify({
  schema: '2.0', body: { elements: [{ tag: 'markdown', content: TEXT }] },
});

/**
 * 飞书运行时夹具：假 SDK 客户端记录每次 message.create 的入参，返回值可逐次
 * 切换；logger.warn 收集降级重试日志。全程不触网、不落真实 DSH_HOME。
 */
async function fixture(t) {
  const sends = [];
  const warnings = [];
  let respond = () => ({ code: 0, data: { message_id: 'fixture-message' } });
  class Client {
    constructor() {
      this.im = {
        v1: {
          message: {
            create: async (payload) => {
              sends.push(payload);
              return respond();
            },
          },
        },
      };
    }
  }
  class EventDispatcher { register() { return this; } }
  class WSClient {
    constructor(options) { this.options = options; this.state = 'idle'; }
    async start() { this.state = 'connected'; queueMicrotask(() => this.options.onReady()); }
    getConnectionStatus() { return { state: this.state }; }
    close() { this.state = 'closed'; }
  }
  const runtime = new FeishuRuntime({
    lark: {
      Client,
      EventDispatcher,
      WSClient,
      Domain: { Feishu: 'fixture-feishu', Lark: 'fixture-lark' },
      LoggerLevel: { info: 'info' },
    },
    appId: 'fixture-app',
    appSecret: 'fixture-secret',
    ownerOpenIds: ['ou_fixture_owner'],
    slashCommands: false,
    logger: { info() {}, error() {}, warn: (message) => warnings.push(message) },
    harness: { async ensureRunning() {} },
    state: { hasSeen: () => false },
  });
  t.after(() => runtime.stop());
  await runtime.start();
  return { runtime, sends, warnings, respondWith: (fn) => { respond = fn; } };
}

test('a markdown send with a valid notice renders the severity card in one call', async (t) => {
  const { runtime, sends, warnings } = await fixture(t);

  assert.deepEqual(
    await runtime.sendProactiveText(TARGET, TEXT, { format: 'markdown', notice: NOTICE }),
    { sent: true },
  );

  assert.equal(sends.length, 1, '样式卡一次发出，不重试');
  assert.equal(sends[0].params.receive_id_type, 'open_id');
  assert.equal(sends[0].data.receive_id, 'ou_fixture_user');
  assert.equal(sends[0].data.msg_type, 'interactive');
  const card = JSON.parse(sends[0].data.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'red', 'warning → 红头');
  assert.equal(card.header.title.content, NOTICE.title);
  // 异常组第一块是整宽红色横幅，内容就是宿主侧拼好的 banner。
  const [banner] = card.body.elements;
  assert.equal(banner.tag, 'column_set');
  assert.equal(banner.background_style, 'red');
  assert.equal(banner.columns[0].elements[0].content, NOTICE.banner);
  assert.equal(warnings.length, 0);
});

test('success and fatal notices pick green / carmine headers through the runtime', async (t) => {
  const { runtime, sends } = await fixture(t);
  for (const [severity, template] of [['success', 'green'], ['fatal', 'carmine']]) {
    await runtime.sendProactiveText(TARGET, TEXT, {
      format: 'markdown',
      notice: { ...NOTICE, severity, banner: severity === 'fatal' ? NOTICE.banner : undefined },
    });
    assert.equal(JSON.parse(sends.at(-1).data.content).header.template, template);
  }
  assert.equal(sends.length, 2);
});

test('a rejected styled card falls back to one bare markdown card and warns', async (t) => {
  const { runtime, sends, warnings, respondWith } = await fixture(t);
  let calls = 0;
  // 第一次拒绝样式卡（非 0 code），第二次接受裸卡。
  respondWith(() => (++calls === 1
    ? { code: 230001, msg: 'styled card rejected' }
    : { code: 0, data: { message_id: 'retried-message' } }));

  assert.deepEqual(
    await runtime.sendProactiveText(TARGET, TEXT, { format: 'markdown', notice: NOTICE }),
    { sent: true },
  );

  assert.equal(sends.length, 2, '只降级重试一次');
  assert.equal(JSON.parse(sends[0].data.content).header.template, 'red', '第一次是样式卡');
  assert.equal(sends[1].data.content, LEGACY_MARKDOWN, '第二次是历史裸 markdown 卡');
  assert.equal(sends[1].data.msg_type, 'interactive');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /styled notice card rejected, retrying a plain markdown card \[target-rejected\]/u);
});

test('without a notice the send stays the single legacy card byte for byte', async (t) => {
  const { runtime, sends, warnings } = await fixture(t);

  assert.deepEqual(await runtime.sendProactiveText(TARGET, TEXT, { format: 'markdown' }), { sent: true });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].data.msg_type, 'interactive');
  assert.equal(sends[0].data.content, LEGACY_MARKDOWN);
  assert.equal(Object.hasOwn(JSON.parse(sends[0].data.content), 'header'), false, '裸卡没有 header');

  // plain 格式同样保持历史字节（{ text } 单元素）。
  assert.deepEqual(await runtime.sendProactiveText(TARGET, TEXT), { sent: true });
  assert.equal(sends.length, 2);
  assert.equal(sends[1].data.msg_type, 'text');
  assert.equal(sends[1].data.content, JSON.stringify({ text: TEXT }));
  assert.equal(warnings.length, 0, '无 notice 路径绝不触发降级日志');
});

test('an invalid notice cannot break the legacy markdown path', async (t) => {
  const { runtime, sends, warnings } = await fixture(t);
  for (const notice of [
    { title: '   ', severity: 'warning' },
    { title: 'x', severity: 'bold' },
    { title: 'x', severity: 'warning', header: 5 },
  ]) {
    assert.deepEqual(
      await runtime.sendProactiveText(TARGET, TEXT, { format: 'markdown', notice }),
      { sent: true },
    );
  }
  assert.equal(sends.length, 3, '每条都只发一次裸卡，不重试');
  for (const sent of sends) assert.equal(sent.data.content, LEGACY_MARKDOWN);
  assert.equal(warnings.length, 0);
});

test('a styled card failure after the caller aborted is not retried', async (t) => {
  const { runtime, sends, warnings, respondWith } = await fixture(t);
  const controller = new AbortController();
  // 首次发送内部已判定中止：错误上抛，不能因为「发过一次」再补发裸卡。
  respondWith(() => {
    controller.abort();
    throw Object.assign(new Error('aborted mid-send'), { name: 'AbortError' });
  });

  await assert.rejects(runtime.sendProactiveText(TARGET, TEXT, {
    format: 'markdown', notice: NOTICE, signal: controller.signal,
  }), { name: 'AbortError' });

  assert.equal(sends.length, 1, '信号已中止时不重试');
  assert.equal(warnings.length, 0, '中止不是样式卡被拒，不落降级日志');
});
