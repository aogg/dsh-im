import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPLETION_SUMMARY_SKILL,
  COMPLETION_SUMMARY_SKILL_NAME,
  installCompletionSummarySkill,
} from '../plugin-src/host/completion-summary-skill.mjs';

function fakeLogger() {
  const entries = [];
  return {
    entries,
    warn: (...args) => entries.push({ level: 'warn', args }),
    info: (...args) => entries.push({ level: 'info', args }),
  };
}

test('the completion-summary skill definition targets the model directory only', () => {
  assert.equal(COMPLETION_SUMMARY_SKILL_NAME, 'im-completion-summary');
  assert.equal(COMPLETION_SUMMARY_SKILL.name, COMPLETION_SUMMARY_SKILL_NAME);
  // source='runtime' 是 dsh-skill validateDefinition 对 runtime provider 的硬性要求。
  assert.equal(COMPLETION_SUMMARY_SKILL.source, 'runtime');
  assert.deepEqual(COMPLETION_SUMMARY_SKILL.invocation, { modelInvocable: true, userInvocable: false });
  for (const field of ['description', 'whenToUse', 'content']) {
    assert.equal(typeof COMPLETION_SUMMARY_SKILL[field], 'string');
    assert.ok(COMPLETION_SUMMARY_SKILL[field].length > 0, `${field} is a non-empty string`);
  }
  // 关键约束文案必须留在正文里：触发时机、登记工具、入队语义（「已准备/已排队」）、
  // 工作区落盘位置与 IM 不支持的排版禁令。
  for (const fragment of [
    '会话完成',
    'dsh_im_return_file',
    '已准备/已排队',
    '.dsh/tmp/',
    'Markdown 表格',
  ]) {
    assert.ok(COMPLETION_SUMMARY_SKILL.content.includes(fragment), `content mentions "${fragment}"`);
  }
});

test('installCompletionSummarySkill registers the built-in definition via the skills service', () => {
  const logger = fakeLogger();
  const captured = [];
  const skills = { register: (definition) => { captured.push(definition); return () => {}; } };
  const ctx = { reflect: { get: (key) => (key === 'skills' ? skills : undefined) } };
  const result = installCompletionSummarySkill(ctx, { logger });

  assert.equal(result.ok, true);
  assert.equal(result.registered, true);
  assert.equal(typeof result.dispose, 'function');
  // 注册的就是模块常量本身：模型目录与提示词页看到的约束永远同源。
  assert.deepEqual(captured, [COMPLETION_SUMMARY_SKILL]);
  const registered = captured[0];
  assert.equal(registered.name, 'im-completion-summary');
  assert.equal(registered.source, 'runtime');
  assert.deepEqual(registered.invocation, { modelInvocable: true, userInvocable: false });
  assert.equal(typeof registered.description, 'string');
  assert.ok(registered.description.length > 0);
  assert.equal(typeof registered.whenToUse, 'string');
  assert.ok(registered.whenToUse.length > 0);
  assert.equal(typeof registered.content, 'string');
  assert.ok(registered.content.length > 0);
  assert.ok(registered.content.includes('dsh_im_return_file'));
  assert.ok(logger.entries.some((entry) => entry.level === 'info'), 'the success is logged');
});

test('a missing skills service degrades to ok:false without throwing', () => {
  for (const ctx of [
    undefined,
    {},
    { reflect: {} },
    { reflect: { get: () => undefined } },
    { reflect: { get: () => ({}) } },
    { reflect: { get: () => ({ register: 'not-a-function' }) } },
  ]) {
    const logger = fakeLogger();
    let result;
    assert.doesNotThrow(() => { result = installCompletionSummarySkill(ctx, { logger }); });
    assert.deepEqual(result, { ok: false, registered: false, dispose: null, usedRoot: false });
    assert.ok(logger.entries.some((entry) => entry.level === 'warn'), 'the skip is logged');
  }
});

test('a throwing register degrades to ok:false and logs the original cause', () => {
  const logger = fakeLogger();
  const failure = new Error('skill already registered');
  const ctx = { reflect: { get: () => ({ register: () => { throw failure; } }) } };
  let result;
  assert.doesNotThrow(() => { result = installCompletionSummarySkill(ctx, { logger }); });
  assert.deepEqual(result, { ok: false, registered: false, dispose: null, usedRoot: false });
  const warn = logger.entries.find((entry) => entry.level === 'warn');
  assert.ok(warn, 'the failure is logged, not swallowed silently');
  assert.ok(warn.args.includes(failure), 'the logged cause is the original error');
});

test('dispose forwards to the host disposer and survives a throwing disposer', () => {
  let disposed = 0;
  const skills = { register: () => () => { disposed += 1; } };
  const result = installCompletionSummarySkill({ reflect: { get: () => skills } }, { logger: fakeLogger() });
  result.dispose();
  assert.equal(disposed, 1, 'dispose calls the host disposer exactly');

  const throwing = installCompletionSummarySkill({
    reflect: { get: () => ({ register: () => () => { throw new Error('already removed'); } }) },
  }, { logger: fakeLogger() });
  assert.doesNotThrow(() => throwing.dispose(), 'teardown failures stay contained');

  // 宿主 first-wins 时空 disposer：dispose 仍是安全的空操作。
  const nullDisposer = installCompletionSummarySkill({
    reflect: { get: () => ({ register: () => null }) },
  }, { logger: fakeLogger() });
  assert.doesNotThrow(() => nullDisposer.dispose());
});
