import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isExceptionSeverity,
  noticeCard,
  noticeHeaderTemplate,
} from '../../../src/channels/feishu/feishu-cards.mjs';

const BANNER = '**⚠️[异常] 任务异常结束**\n原因：error\n横幅专属标记';
const BASE = Object.freeze({
  title: '⚠️[异常] 任务异常结束',
  severity: 'warning',
  header: '工作区：demo（/code/www/demo）',
  body: '原因：error\nboom',
  banner: BANNER,
});

/** 深度遍历卡片元素，收集所有带 background_style 的节点。 */
function backgroundStyles(elements) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.background_style === 'string') found.push(node.background_style);
    for (const value of Object.values(node)) walk(value);
  };
  walk(elements);
  return found;
}

test('noticeHeaderTemplate maps every severity and falls back to blue', () => {
  assert.equal(noticeHeaderTemplate('success'), 'green');
  assert.equal(noticeHeaderTemplate('warning'), 'red');
  assert.equal(noticeHeaderTemplate('fatal'), 'carmine');
  assert.equal(noticeHeaderTemplate('info'), 'blue');
  assert.equal(noticeHeaderTemplate('stop'), 'grey');
  // 未知/缺失/大小写不符一律回落 blue，绝不产出非法模板色。
  assert.equal(noticeHeaderTemplate('urgent'), 'blue');
  assert.equal(noticeHeaderTemplate('SUCCESS'), 'blue');
  assert.equal(noticeHeaderTemplate(''), 'blue');
  assert.equal(noticeHeaderTemplate(undefined), 'blue');
  assert.equal(noticeHeaderTemplate(null), 'blue');
});

test('isExceptionSeverity flags only warning and fatal', () => {
  assert.equal(isExceptionSeverity('warning'), true);
  assert.equal(isExceptionSeverity('fatal'), true);
  assert.equal(isExceptionSeverity('success'), false);
  assert.equal(isExceptionSeverity('info'), false);
  assert.equal(isExceptionSeverity('stop'), false);
  assert.equal(isExceptionSeverity('urgent'), false);
  assert.equal(isExceptionSeverity(undefined), false);
});

test('noticeCard emits a parseable schema 2.0 card with the severity template', () => {
  const expected = [
    ['success', 'green'],
    ['warning', 'red'],
    ['fatal', 'carmine'],
    ['info', 'blue'],
    ['stop', 'grey'],
    ['urgent', 'blue'],
  ];
  for (const [severity, template] of expected) {
    const raw = noticeCard({
      title: ' 任务通知 ', severity, header: '工作区：demo', body: '正文',
    });
    assert.equal(typeof raw, 'string', 'noticeCard 返回 JSON 字符串');
    const card = JSON.parse(raw);
    assert.equal(card.schema, '2.0');
    assert.equal(card.header.template, template, `${severity} → ${template}`);
    // 标题走 plain_text，内容按 trim 后的 title 渲染。
    assert.deepEqual(card.header.title, { tag: 'plain_text', content: '任务通知' });
    // 非异常组以 hr 起分隔，随后字段块与正文各一个 markdown。
    assert.deepEqual(card.body.elements.map((element) => element.tag), ['hr', 'markdown', 'markdown']);
    assert.equal(card.body.elements[1].content, '工作区：demo');
    assert.equal(card.body.elements[2].content, '正文');
  }
});

test('exception severities lead with a full-width red banner containing the copy', () => {
  for (const severity of ['warning', 'fatal']) {
    const card = JSON.parse(noticeCard({ ...BASE, severity }));
    const [first] = card.body.elements;
    assert.equal(first.tag, 'column_set', '异常组第一块必须是分栏横幅');
    assert.equal(first.background_style, 'red');
    assert.equal(first.flex_mode, 'none');
    assert.equal(first.columns.length, 1, '整宽单列');
    assert.equal(first.columns[0].weight, 1);
    assert.equal(first.columns[0].width, 'weighted');
    assert.deepEqual(first.columns[0].elements, [{ tag: 'markdown', content: BANNER }]);
    // 横幅之后才是 hr + 字段块 + 正文，顺序固定。
    assert.deepEqual(card.body.elements.map((element) => element.tag), [
      'column_set', 'hr', 'markdown', 'markdown',
    ]);
    assert.equal(card.body.elements[2].content, BASE.header);
    assert.equal(card.body.elements[3].content, BASE.body);
    // 横幅文案原样进入卡片 JSON（含粗体标题与原因行）。
    assert.match(JSON.stringify(card), /\\n原因：error/u);
  }
});

test('non-exception severities never render the red banner', () => {
  for (const severity of ['success', 'info', 'stop', 'urgent']) {
    // 即使上游误带了 banner，非异常组也不得把红色元素或横幅文案放进卡片。
    const card = JSON.parse(noticeCard({ ...BASE, severity }));
    assert.deepEqual(backgroundStyles(card.body.elements), [], `${severity} 不含红色背景`);
    assert.equal(
      card.body.elements.some((element) => element.tag === 'column_set'),
      false,
      `${severity} 不含分栏横幅元素`,
    );
    assert.doesNotMatch(JSON.stringify(card), /横幅专属标记/u, `${severity} 不渲染横幅文案`);
  }
});

test('a warning notice without a banner yields the field block but no red block', () => {
  const card = JSON.parse(noticeCard({ title: '⚠️[异常] x', severity: 'warning', header: 'h', body: 'b' }));
  assert.equal(card.header.template, 'red');
  assert.deepEqual(card.body.elements.map((element) => element.tag), ['hr', 'markdown', 'markdown']);
  assert.deepEqual(backgroundStyles(card.body.elements), []);
});

test('noticeCard tolerates missing or malformed input without throwing', () => {
  const blank = JSON.parse(noticeCard(null));
  assert.equal(blank.schema, '2.0');
  assert.deepEqual(blank.header.title, { tag: 'plain_text', content: '任务通知' });
  assert.equal(blank.header.template, 'blue');
  assert.deepEqual(blank.body.elements, []);

  // 只有 severity：无字段块/正文/横幅 → 空 elements，但仍是一张合法卡片。
  const severityOnly = JSON.parse(noticeCard({ severity: 'fatal' }));
  assert.equal(severityOnly.header.template, 'carmine');
  assert.deepEqual(severityOnly.body.elements, []);

  // 非字符串字段按空串处理，不会把 undefined 渲染进卡片 JSON。
  const malformed = JSON.parse(noticeCard({ title: 42, severity: 'info', header: null, body: {} }));
  assert.equal(malformed.header.title.content, '任务通知');
  assert.equal(malformed.header.template, 'blue');
  assert.deepEqual(malformed.body.elements, []);
});
