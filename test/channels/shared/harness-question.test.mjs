import assert from 'node:assert/strict';
import { test } from 'node:test';

import { questionNoticeFieldsText } from '../../../src/channels/shared/harness-question.mjs';

// ── questionNoticeFieldsText：事件通知提问卡的字段块（工作区 + 首条提示词）──
// 口径与完成通知字段行一致：`工作区：…` 在前、`首条提示词：…` 随后，取不到
// 的值显示「—」；interaction 不携带 questionNotice 或形状不对时返回 null。

test('questionNoticeFieldsText renders both fields in completed-notice order', () => {
  assert.equal(
    questionNoticeFieldsText({
      questionNotice: { workspaceLabel: '演示工作区（/code/www/demo）', firstPrompt: '部署前先跑测试吗？' },
    }),
    '工作区：演示工作区（/code/www/demo）\n首条提示词：部署前先跑测试吗？',
  );
});

test('questionNoticeFieldsText falls back to — for each missing value', () => {
  // firstPrompt 缺失：模拟宿主重启后内存表为空的呈现。
  assert.equal(
    questionNoticeFieldsText({
      questionNotice: { workspaceLabel: '演示工作区（/code/www/demo）', firstPrompt: null },
    }),
    '工作区：演示工作区（/code/www/demo）\n首条提示词：—',
  );
  // workspaceLabel 缺失：字段块仍在，只回落工作区一行。
  assert.equal(
    questionNoticeFieldsText({ questionNotice: { firstPrompt: '开场那条' } }),
    '工作区：—\n首条提示词：开场那条',
  );
  // 空白字符串与缺失等价：不渲染空白值。
  assert.equal(
    questionNoticeFieldsText({ questionNotice: { workspaceLabel: '   ', firstPrompt: '开场那条' } }),
    '工作区：—\n首条提示词：开场那条',
  );
});

test('questionNoticeFieldsText returns null without the questionNotice context', () => {
  // 来源聊天/会话同步等其余呈现路径的 interaction 不带 questionNotice。
  assert.equal(questionNoticeFieldsText({ id: 'q', questions: [] }), null);
  assert.equal(questionNoticeFieldsText({}), null);
});

test('questionNoticeFieldsText returns null for malformed shapes without throwing', () => {
  const malformed = [
    null,
    undefined,
    42,
    'question',
    [],
    { questionNotice: null },
    { questionNotice: 'notice' },
    { questionNotice: [] },
    { questionNotice: 7 },
    { questionNotice: {} },
    { questionNotice: { workspaceLabel: null, firstPrompt: null } },
    { questionNotice: { workspaceLabel: '', firstPrompt: '   ' } },
  ];
  for (const interaction of malformed) {
    assert.doesNotThrow(() => questionNoticeFieldsText(interaction));
    assert.equal(questionNoticeFieldsText(interaction), null, JSON.stringify(interaction) ?? String(interaction));
  }
});

test('questionNoticeFieldsText trims present values like the completed field lines', () => {
  assert.equal(
    questionNoticeFieldsText({
      questionNotice: { workspaceLabel: '  演示工作区  ', firstPrompt: '\n\t开场那条 ' },
    }),
    '工作区：演示工作区\n首条提示词：开场那条',
  );
});
