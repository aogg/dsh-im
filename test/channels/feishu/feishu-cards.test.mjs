import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answeredQuestionCard,
  approvalCard,
  countMarkdownTables,
  FEISHU_SELECT_MAX_OPTIONS,
  MENU_MORE_SENTINELS,
  PRESET_FOLLOW_DEFAULT_SENTINEL,
  splitStepStreamCardBlocks,
  stepStreamCard,
  STEP_STREAM_CARD_MAX_TABLES,
  cardActionProbeCard,
  completionCard,
  customSteerCard,
  helpCard,
  menuCard,
  menuHelpText,
  modelCard,
  notificationCard,
  noticeCard,
  presetCard,
  questionCard,
  resolveModelWindowOffset,
  RUNNING_SESSION_ROWS,
  runningSessionsCard,
  sessionListCard,
  statusCard,
  steerCard,
  watchListCard,
  workspaceListCard,
} from '../../../src/channels/feishu/feishu-cards.mjs';
import { setImHostLanguage } from '../../../src/channels/shared/i18n.mjs';
import { buildImPlanningStatus } from '../../../src/channels/shared/im-status.mjs';

test('streaming card expansion keeps legacy defaults and respects all four panel combinations', () => {
  const blocks = [{ kind: 'notes', lines: ['过程说明'] }, { kind: 'tools', lines: ['工具摘要'] }, { kind: 'message', text: '最终答案' }];
  const panels = (card) => card.body.elements.filter((element) => element.tag === 'collapsible_panel');
  assert.deepEqual(panels(JSON.parse(stepStreamCard(blocks))).map((panel) => panel.expanded), [false, true]);
  for (const thinkingExpanded of [false, true]) {
    for (const toolsExpanded of [false, true]) {
      const stepCardPanels = { thinkingExpanded, toolsExpanded };
      const running = JSON.parse(stepStreamCard(blocks, { stepCardPanels }));
      assert.deepEqual(panels(running).map((panel) => panel.expanded), [thinkingExpanded, toolsExpanded]);
      for (const status of ['completed', 'stopped', 'sealed']) {
        const card = JSON.parse(stepStreamCard(blocks, { status, stepCardPanels }));
        const [details] = panels(card);
        assert.equal(details.expanded, false);
        assert.deepEqual(details.elements.map((panel) => panel.expanded), [false, false]);
        assert.equal(card.body.elements[0].content, '最终答案');
        assert.match(JSON.stringify(details), /过程说明/);
        assert.match(JSON.stringify(details), /工具摘要/);
      }
    }
  }
  assert.equal(panels(JSON.parse(stepStreamCard([{ kind: 'notes', lines: [] }], { stepCardPanels: { thinkingExpanded: true } }))).length, 0);
});

test('streaming card splitting measures the selected panel expansion at the byte boundary', () => {
  const blocks = [{ kind: 'tools', lines: ['first'] }, { kind: 'tools', lines: ['second'] }];
  const limit = Buffer.byteLength(stepStreamCard(blocks));
  const stepCardPanels = { thinkingExpanded: false, toolsExpanded: false };
  assert.equal(splitStepStreamCardBlocks(blocks, limit).length, 1);
  const chunks = splitStepStreamCardBlocks(blocks, limit, undefined, stepCardPanels);
  assert.equal(chunks.length, 2, 'false uses more serialized bytes than true');
  assert.deepEqual(chunks.flat(), blocks);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(stepStreamCard(chunk, { stepCardPanels })) <= limit));
});

test('running step card renders stop/prompt controls below the status line only while running', () => {
  const blocks = [{ kind: 'message', text: '过程内容' }];
  const card = JSON.parse(stepStreamCard(blocks, { controls: { kind: 'actions' } }));
  const elements = card.body.elements;
  assert.deepEqual(
    buttons(card).map((button) => button.behaviors[0].value.action),
    ['step_stop', 'step_prompt'],
    'the running card ends with the stop / force-prompt pair',
  );
  assert.equal(elements.at(-2).tag, 'hr', 'a separator sits between the status line and the pair');
  assert.deepEqual(
    elements.at(-1).columns.map((column) => column.elements[0].text.content),
    ['⏹ 停止任务', '✍️ 插话输入'],
  );
  assert.match(JSON.stringify(elements.at(-3)), /_运行中_/, 'the status line stays above the controls');
  for (const status of ['completed', 'stopped', 'aborted', 'sealed']) {
    const finished = JSON.parse(stepStreamCard(blocks, { status, controls: { kind: 'actions' } }));
    assert.deepEqual(buttons(finished), [], `${status} never renders controls`);
    assert.equal(JSON.stringify(finished).includes('step_prompt'), false);
  }
});

test('running step card prompt form swaps the pair for an input, a submit and a cancel button', () => {
  const blocks = [{ kind: 'message', text: '过程内容' }];
  const card = JSON.parse(stepStreamCard(blocks, { controls: { kind: 'prompt' } }));
  const forms = card.body.elements.filter((element) => element.tag === 'form');
  assert.equal(forms.length, 1, 'the prompt form is rendered');
  const [input] = forms[0].elements.filter((element) => element.tag === 'input');
  assert.equal(input.name, 'step_prompt_text');
  const [submit] = forms[0].elements.filter((element) => element.tag === 'button');
  assert.equal(submit.name, 'step_prompt_submit');
  assert.equal(submit.form_action_type, 'submit');
  assert.deepEqual(submit.behaviors[0].value, { action: 'step_prompt_submit', source: 'form' });
  assert.deepEqual(
    buttons(card).map((button) => button.behaviors[0].value.action),
    ['step_prompt_submit', 'step_prompt_cancel'],
    'the form submit button plus the cancel callback button, no stop button',
  );
  for (const status of ['completed', 'stopped', 'aborted', 'sealed']) {
    const finished = JSON.parse(stepStreamCard(blocks, { status, controls: { kind: 'prompt' } }));
    assert.equal(
      finished.body.elements.some((element) => element.tag === 'form'),
      false,
      `${status} never renders the prompt form`,
    );
  }
});

test('splitting budgets the interactive footer so chunk math matches the live render', () => {
  const blocks = [{ kind: 'tools', lines: ['first'] }, { kind: 'tools', lines: ['second'] }];
  const rendered = (chunk) => stepStreamCard(chunk, { controls: { kind: 'prompt' } });
  const limit = Buffer.byteLength(rendered(blocks)) - 1;
  assert.equal(splitStepStreamCardBlocks(blocks, limit).length, 1, 'without controls one chunk fits');
  const chunks = splitStepStreamCardBlocks(blocks, limit, undefined, undefined, { kind: 'prompt' });
  assert.equal(chunks.length, 2, 'the form bytes push the second block over the limit');
  assert.deepEqual(chunks.flat(), blocks);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(rendered(chunk)) <= limit));
});

test('step card renders the session id line as the first element on every status', () => {
  const blocks = [{ kind: 'notes', lines: ['过程说明'] }, { kind: 'tools', lines: ['工具摘要'] }, { kind: 'message', text: '最终答案' }];
  const sessionId = 'session-live-1';
  for (const status of ['running', 'completed', 'stopped', 'sealed']) {
    const card = JSON.parse(stepStreamCard(blocks, { status, sessionId }));
    assert.deepEqual(
      card.body.elements[0],
      { tag: 'markdown', content: `会话：${sessionId}` },
      `elements[0] is the session line: status=${status} elements=${JSON.stringify(card.body.elements[0])}`,
    );
    const panelIndex = card.body.elements.findIndex((element) => element.tag === 'collapsible_panel');
    const answerIndex = card.body.elements.findIndex((element) => element.tag === 'markdown' && element.content === '最终答案');
    assert.ok(panelIndex >= 1, `the session line precedes every tool/thinking panel: status=${status} panelIndex=${panelIndex}`);
    assert.ok(answerIndex >= 1, `the session line precedes every process block: status=${status} answerIndex=${answerIndex}`);
  }
});

test('step card omits the session line without a non-empty session id', () => {
  const blocks = [{ kind: 'message', text: '过程内容' }];
  const baseline = stepStreamCard(blocks);
  for (const sessionId of [undefined, '']) {
    const card = JSON.parse(stepStreamCard(blocks, { sessionId }));
    assert.equal(
      card.body.elements[0].content,
      '过程内容',
      `the first element stays the process block: sessionId=${String(sessionId)} elements=${JSON.stringify(card.body.elements[0])}`,
    );
    assert.equal(
      JSON.stringify(card).includes('会话：'),
      false,
      `no session line renders: sessionId=${String(sessionId)} card=${JSON.stringify(card).slice(0, 200)}`,
    );
    assert.equal(
      stepStreamCard(blocks, { sessionId }),
      baseline,
      `byte-identical to the legacy render: sessionId=${String(sessionId)}`,
    );
  }
  const absentCard = JSON.parse(stepStreamCard(blocks));
  assert.equal(
    JSON.stringify(absentCard).includes('会话：'),
    false,
    `no session line renders when the option is absent: card=${JSON.stringify(absentCard).slice(0, 200)}`,
  );
});

test('splitting includes the session line in the byte budget and renders it on every chunk', () => {
  const blocks = [{ kind: 'tools', lines: ['first'] }, { kind: 'tools', lines: ['second'] }];
  const sessionId = 'session-split-1';
  const limit = Buffer.byteLength(stepStreamCard(blocks, { sessionId }), 'utf8') - 1;
  const chunks = splitStepStreamCardBlocks(blocks, limit, undefined, undefined, undefined, sessionId);
  assert.equal(chunks.length, 2, `the session line bytes push the second block over the limit: chunks=${chunks.length}`);
  assert.deepEqual(chunks.flat(), blocks, `no block is dropped across chunks: flat=${JSON.stringify(chunks.flat())}`);
  for (const chunk of chunks) {
    const running = JSON.parse(stepStreamCard(chunk, { sessionId }));
    const sealed = JSON.parse(stepStreamCard(chunk, { status: 'sealed', sessionId }));
    assert.deepEqual(
      running.body.elements[0],
      { tag: 'markdown', content: `会话：${sessionId}` },
      `the live render opens with the session line: chunk=${JSON.stringify(chunk)} elements=${JSON.stringify(running.body.elements[0])}`,
    );
    assert.deepEqual(
      sealed.body.elements[0],
      { tag: 'markdown', content: `会话：${sessionId}` },
      `the sealed render opens with the session line: chunk=${JSON.stringify(chunk)} elements=${JSON.stringify(sealed.body.elements[0])}`,
    );
    assert.ok(
      Buffer.byteLength(stepStreamCard(chunk, { sessionId }), 'utf8') <= limit,
      `the running render fits the budget: bytes=${Buffer.byteLength(stepStreamCard(chunk, { sessionId }), 'utf8')} limit=${limit}`,
    );
  }
  // 5 参旧调用（无 sessionId）：切分与 2 参默认调用一致，渲染不带会话行。
  const legacyTwoArgs = splitStepStreamCardBlocks(blocks, limit);
  const legacyFiveArgs = splitStepStreamCardBlocks(blocks, limit, undefined, undefined, undefined);
  assert.deepEqual(legacyFiveArgs, legacyTwoArgs, `the five-argument call keeps the legacy chunking: twoArgs=${JSON.stringify(legacyTwoArgs)} fiveArgs=${JSON.stringify(legacyFiveArgs)}`);
  assert.equal(legacyTwoArgs.length, 1, `without the session line one chunk fits: chunks=${legacyTwoArgs.length}`);
  assert.equal(
    JSON.stringify(stepStreamCard(legacyTwoArgs[0])).includes('会话：'),
    false,
    `the legacy render carries no session line: card=${stepStreamCard(legacyTwoArgs[0]).slice(0, 200)}`,
  );
});

test('approval cards replace actions with the resolved text and preserve operation details', () => {
  const details = {
    toolName: 'write',
    operation: '{"file_path":"/tmp/approval-test.txt","content":"hello"}',
    reason: 'outside the workspace',
    approvalId: 'private-approval-id',
  };
  const pending = JSON.parse(approvalCard(details));
  assert.deepEqual(buttons(pending).map((button) => button.behaviors[0].value.action), [
    'approve:private-approval-id', 'reject:private-approval-id',
  ]);
  for (const resolvedText of [
    '已批准，仅对本次操作有效。',
    '已拒绝此次操作。',
    '该审批已处理，无需再次回复。',
    'Approved — valid for this operation only.',
  ]) {
    const resolved = JSON.parse(approvalCard({ ...details, resolvedText }));
    assert.deepEqual(buttons(resolved), []);
    assert.equal(JSON.stringify(resolved).includes(details.approvalId), false);
    assert.deepEqual(resolved.body.elements.slice(0, -1), pending.body.elements.slice(0, -1));
    assert.ok(JSON.stringify(resolved).includes(resolvedText));
  }
});

function buttons(value, result = []) {
  if (Array.isArray(value)) {
    for (const item of value) buttons(item, result);
    return result;
  }
  if (!value || typeof value !== 'object') return result;
  if (value.tag === 'button') result.push(value);
  for (const child of Object.values(value)) buttons(child, result);
  return result;
}

function selects(value, result = []) {
  if (Array.isArray(value)) {
    for (const item of value) selects(item, result);
    return result;
  }
  if (!value || typeof value !== 'object') return result;
  if (value.tag === 'select_static') result.push(value);
  for (const child of Object.values(value)) selects(child, result);
  return result;
}

function forms(value, result = []) {
  if (Array.isArray(value)) {
    for (const item of value) forms(item, result);
    return result;
  }
  if (!value || typeof value !== 'object') return result;
  if (value.tag === 'form') result.push(value);
  for (const child of Object.values(value)) forms(child, result);
  return result;
}

test('menu exposes the increased command set and keeps permission completion number-only', () => {
  const card = JSON.parse(menuCard());
  assert.match(JSON.stringify(card), /\*\*5\*\*\S*补全权限/);
  const actions = buttons(card).flatMap((button) => (
    button.behaviors?.map((behavior) => behavior?.value?.action) ?? []
  ));
  assert.deepEqual(actions, [
    'presets', 'models', 'new', 'sessions', 'workspaces', '/wsnew',
    'stop', 'compact', 'clear', 'archive_toggle', 'status', 'help',
  ]);
  // 补全权限不占位按钮：仅通过数字兜底「5🔧」触发（见 bridge）
  assert.equal(actions.includes('repair'), false);
});

test('workspace cards share title labels while preserving full paths and selection', () => {
  const paths = [
    'E:\\very-long-common-prefix\\DS.HarnessWorkspace\\research',
    'E:\\very-long-common-prefix\\DS.HarnessWorkspace\\交流区',
    '/data/customer-a/project', '/data/customer-b/project',
    '/data/a', '/data/b', '/', 'C:\\', '\\\\server\\share\\notes',
  ];
  const titles = { [paths[0]]: '  策略\n研究\u202e  ', [paths[1]]: '\n',
    '/data/a': '研究', '/data/b': '研究', '/': 123 };
  const expected = ['策略 研究', '交流区', 'project · customer-a', 'project · customer-b',
    '研究 · data/a', '研究 · data/b', '/', 'C:\\', 'notes'];
  const menu = JSON.parse(menuCard({ workspaces: paths, workspaceTitles: titles, currentWorkspace: paths[0] }));
  const picker = selects(menu).find((item) => item.name === 'workspace_pick');
  assert.equal(picker.initial_index, 1);
  assert.deepEqual(picker.options.map((item) => item.value), paths);
  assert.deepEqual(picker.options.map((item) => item.text.content), expected.map((label, i) => `${i ? '' : '✓ '}${label}`));
  const list = buttons(JSON.parse(workspaceListCard(paths, paths[0], titles))).slice(0, paths.length);
  assert.deepEqual(list.map((item) => item.text.content), expected.map((label, i) => `${i + 1}. ${label}${i ? '' : '（当前）'}`));
  assert.deepEqual(list.map((item) => item.behaviors[0].value.action), paths.map((path) => `workspace:${path}`));
});

test('workspace labels distinguish nested parents and truncation collisions without splitting emoji', () => {
  const paths = ['/a/same/project', '/b/same/project', '/data/a', '/data/b', '/data/emoji'];
  const titles = { '/data/a': '前'.repeat(11) + 'A'.repeat(20) + '后'.repeat(10),
    '/data/b': '前'.repeat(11) + 'B'.repeat(20) + '后'.repeat(10), '/data/emoji': '😀'.repeat(30) };
  const menu = JSON.parse(menuCard({ workspaces: paths, workspaceTitles: titles }));
  const picker = selects(menu).find((item) => item.name === 'workspace_pick');
  const labels = picker.options.map((item) => item.text.content);
  assert.deepEqual(labels.slice(0, 2), ['project · a/same', 'project · b/same']);
  assert.equal(labels[2], `3. ${'前'.repeat(11)}…${'后'.repeat(10)}`);
  assert.equal(labels[3], `4. ${'前'.repeat(11)}…${'后'.repeat(10)}`);
  assert.equal(labels[4], '😀'.repeat(11) + '…' + '😀'.repeat(10));
  assert.equal(new Set(labels).size, paths.length);
  const list = buttons(JSON.parse(workspaceListCard(paths, null, titles)));
  assert.equal(list[2].text.content, labels[2], 'list numbering is not duplicated');
});

test('workspace label disambiguation uses the full snapshot before the menu limit', () => {
  const paths = Array.from({ length: 35 }, (_, i) => `/group${i}/item`);
  const titles = Object.fromEntries(paths.map((path, i) => [path, i % 20 === 0 ? '重复' : `名称${i}`]));
  const picker = selects(JSON.parse(menuCard({ workspaces: paths, workspaceTitles: titles })))
    .find((item) => item.name === 'workspace_pick');
  // 菜单下拉按 FEISHU_SELECT_MAX_OPTIONS 开窗，被隐藏的条目留在哨兵指向的完整列表里。
  assert.equal(picker.options.length, FEISHU_SELECT_MAX_OPTIONS);
  assert.equal(picker.options.at(-1).value, MENU_MORE_SENTINELS.workspaces);
  assert.equal(picker.options[0].text.content, '重复 · group0/item');
  const list = buttons(JSON.parse(workspaceListCard(paths, null, titles)))
    .filter((item) => item.behaviors[0].value.action.startsWith('workspace:'));
  assert.equal(list[0].text.content, `1. ${picker.options[0].text.content}`);
  // 全量序号：哨兵窗口外的第 21 个工作区在完整列表第 3 页仍按全局序号渲染。
  const page3 = buttons(JSON.parse(workspaceListCard(paths, null, titles, { page: 2 })))
    .filter((item) => item.behaviors[0].value.action.startsWith('workspace:'));
  assert.equal(page3[0].text.content, '21. 重复 · group20/item');
});

test('menu new-session states remain visible while only that action is disabled', () => {
  const context = {
    workspaces: ['/work'],
    currentWorkspace: '/work',
    sessions: [{ id: 'session-one', title: 'Session One' }],
    presetCatalog: { items: [{ id: 'preset-one', label: 'Preset One' }] },
    modelCatalog: {
      groups: [{ id: 'provider', name: 'Provider', models: [
        { id: 'model-one', name: 'Model One' },
        { id: 'model-two', name: 'Model Two' },
      ] }],
    },
  };
  const baseline = JSON.parse(menuCard(context));
  const otherButtons = (card) => buttons(card).filter((button) => button.behaviors[0].value.action !== 'new');
  for (const [status, label, notice, disabled] of [
    ['idle', '🆕 新会话', null, false],
    ['processing', '正在开启…', '正在开启新会话…', true],
    ['success', '已执行：新会话', '已执行：新会话。发送消息即可开始。', true],
    ['failed', '🆕 新会话', '新会话操作失败：**failure** <error>', false],
  ]) {
    const id = `new-session-${status}`;
    const card = JSON.parse(menuCard({
      ...context,
      newSessionAction: { id, status, message: '**failure** <error>' },
    }));
    const newButton = buttons(card).find((button) => button.behaviors[0].value.action === 'new');
    assert.deepEqual(newButton.text, { tag: 'plain_text', content: label });
    assert.deepEqual(newButton.behaviors, [{ type: 'callback', value: { action: 'new', newSessionActionId: id } }]);
    assert.equal(newButton.disabled === true, disabled, `${status} button availability`);
    if (notice) {
      assert.deepEqual(card.body.elements[0], { tag: 'div', text: { tag: 'plain_text', content: notice } });
    } else {
      assert.deepEqual(card.body.elements[0], baseline.body.elements[0]);
    }
    assert.deepEqual(otherButtons(card), otherButtons(baseline), `${status} must preserve other menu buttons`);
    assert.deepEqual(selects(card), selects(baseline), `${status} must preserve all menu dropdowns`);
    assert.equal(card.config, undefined, 'action feedback must not change card-wide interaction settings');
  }
});

test('menu new-session feedback is localized in English, including a failure without details', () => {
  setImHostLanguage('en');
  try {
    for (const [status, label, notice] of [
      ['processing', 'Starting…', 'Starting a new session…'],
      ['success', 'Done: new session', 'Done: new session. Send a message to start.'],
      ['failed', '🆕 New session', 'New session action failed: The card action failed. Please try again later.'],
    ]) {
      const card = JSON.parse(menuCard({ newSessionAction: { id: 'action-one', status } }));
      const newButton = buttons(card).find((button) => button.behaviors[0].value.action === 'new');
      assert.equal(newButton.text.content, label);
      assert.equal(card.body.elements[0].text.content, notice);
      assert.doesNotMatch(JSON.stringify(card), /[\u3400-\u9fff]/u);
    }
  } finally {
    setImHostLanguage('zh');
  }
});

test('menu and card help advertise Agent Preset, reasoning, and batch commands', () => {
  const help = menuHelpText();
  assert.match(help, /\/presetlist/);
  assert.match(help, /\/presets/);
  assert.match(help, /\/sessions/);
  assert.match(help, /\/workspace 工作区序号或绝对路径/);
  assert.match(help, /\/ws、\/wsl、\/workspaces/);
  assert.match(help, /\/preset \[序号或完整ID\]/);
  assert.match(help, /\/preset id:<ID>/);
  assert.match(help, /\/preset --default/);
  assert.match(help, /\/reasoninglist 或 \/reasonings/);
  assert.match(help, /\/reasoning \[序号、等级ID或 --default\]/);
  assert.match(help, /\/model \[序号或完整模型ID\] \[推理等级ID\]/);
  assert.match(help, /\/batch/);
  assert.match(help, /\/send/);
  assert.match(help, /\/cancel/);
  assert.match(help, /\/version/);

  const card = helpCard();
  assert.match(card, /\/presets/);
  assert.match(card, /\/sessions/);
  assert.match(card, /\/workspace 工作区序号或绝对路径/);
  assert.match(card, /\/ws、\/wsl、\/workspaces/);
  assert.match(card, /\/reasoninglist/);
  assert.match(card, /\/reasonings/);
  assert.match(card, /\/reasoning \[序号、等级ID或 --default\]/);
  assert.match(card, /\/model \[序号或完整模型ID\] \[推理等级ID\]/);
  assert.match(card, /\/batch/);
  assert.match(card, /\/send/);
  assert.match(card, /\/cancel/);
});

test('card-action probe carries only its action and opaque nonce', () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const card = JSON.parse(cardActionProbeCard(nonce));
  const probe = buttons(card)[0];
  assert.deepEqual(probe.behaviors, [{
    type: 'callback',
    value: { action: 'repair_verify', nonce },
  }]);
  assert.throws(() => cardActionProbeCard('{{client_id}}'), /safe card-action probe nonce/);
});

test('custom steer card wraps input and submit in a form container', () => {
  const card = JSON.parse(customSteerCard());
  const form = forms(card)[0];
  assert.ok(form, 'custom steer card must contain a form container');
  assert.equal(form.name, 'steer_form');
  const inputs = buttons(form).filter((element) => element.tag === 'input');
  // inputs are not buttons; scan form.elements directly
  const input = form.elements.find((element) => element.tag === 'input');
  assert.equal(input?.name, 'steer_text');
  const submit = form.elements.find((element) => element.tag === 'button');
  assert.equal(submit?.name, 'steer_submit');
  assert.equal(submit?.form_action_type, 'submit');
  assert.equal(submit?.action_type, undefined, 'Card 2.0 must not rely on the legacy action_type field');
  const controlNames = [form.name, ...form.elements.map((element) => element.name).filter(Boolean)];
  assert.equal(new Set(controlNames).size, controlNames.length, 'form control names must be card-global unique');
  assert.deepEqual(submit?.behaviors, [{
    type: 'callback',
    value: { action: 'steer', source: 'form' },
  }]);
  // 表单外的返回菜单按钮仍保留
  const back = buttons(card).find((b) => b.behaviors?.[0]?.value?.action === 'back_to_menu');
  assert.ok(back);
});

test('menu session dropdown pins and highlights the currently bound session via initial_index', () => {
  const sessions = [
    { id: 'session-1', title: 'First' },
    { id: 'session-2', title: 'Second' },
    { id: 'session-3', title: 'Third' },
  ];
  const card = JSON.parse(menuCard({
    currentSession: { id: 'session-2', title: 'Second' },
    sessions,
  }));
  const pick = selects(card).find((s) => s.name === 'session_pick');
  assert.ok(pick, 'menu must render a session dropdown');
  // menuCard 防御性把当前会话置顶（调用方可能没置顶），initial_index 恒命中第 1 项。
  assert.deepEqual(pick.options.map((option) => option.value), ['session-2', 'session-1', 'session-3']);
  assert.equal(pick.options[0].text.content, '✓ Second');
  assert.equal(pick.initial_index, 1);
  // 调用方已置顶时保持原顺序，不重复移动。
  const pinned = JSON.parse(menuCard({
    currentSession: { id: 'session-1', title: 'First' },
    sessions,
  }));
  const pinnedPick = selects(pinned).find((s) => s.name === 'session_pick');
  assert.deepEqual(pinnedPick.options.map((option) => option.value), ['session-1', 'session-2', 'session-3']);
  assert.equal(pinnedPick.options[0].text.content, '✓ First');
  assert.equal(pinnedPick.initial_index, 1);
});

test('model cards expose reasoning levels for the selected model', () => {
  const card = JSON.parse(modelCard({
    groups: [{ id: 'provider', name: 'Provider', models: [{
      id: 'model', name: 'Model', reasoning: {
        defaultEffort: 'balanced', efforts: [
          { id: 'fast', name: 'Fast' }, { id: 'balanced', name: 'Balanced' },
        ],
      },
    }] }],
    current: { provider: 'provider', model: 'model', reasoningEffort: 'balanced' },
  }));
  const pick = selects(card).find((s) => s.name === 'reasoning_pick');
  assert.deepEqual(pick?.options.map((option) => option.value), ['__reasoning_default__', 'fast', 'balanced']);
  assert.equal(pick?.initial_index, 3);
});

test('menu model picker remains capped at the compact-menu limit', () => {
  const models = Array.from({ length: 35 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` }));
  const card = JSON.parse(menuCard({
    currentSession: { id: 'session-one', title: 'Session one' },
    sessions: [{ id: 'session-one', title: 'Session one' }],
    modelCatalog: { groups: [{ id: 'provider', name: 'Provider', models }], current: null },
  }));
  const pick = selects(card).find((select) => select.name === 'model_pick');
  assert.equal(pick?.options.length, 30);
});

// 45 个模型的目录：models:N 的 N = 窗口起点（全量序号），末窗允许不足一页。
function largeModelCatalog(current = null, length = 45) {
  const models = Array.from({ length }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` }));
  return { groups: [{ id: 'provider', name: 'Provider', models }], current };
}

function pageLine(card) {
  return card.body.elements.find((element) => /共 \d+ 个模型/.test(element.text?.content ?? ''))?.text.content;
}

function modelButtons(card) {
  return buttons(card).filter((button) => /^models:\d+$/.test(button.behaviors?.[0]?.value?.action ?? ''));
}

test('model cards render explicit offset windows and clamp navigation to the window-start semantics', () => {
  const catalog = largeModelCatalog();
  const tail = JSON.parse(modelCard(catalog, { offset: 30 }));
  const pick = selects(tail).find((s) => s.name === 'model_pick');
  // 第 31~45 个模型（15 条，末窗不足一页）。
  assert.equal(pick?.options.length, 15);
  assert.deepEqual(pick?.options.map((option) => option.value).at(0), 'provider/model-30');
  assert.deepEqual(pick?.options.map((option) => option.value).at(-1), 'provider/model-44');
  assert.equal(pageLine(tail), '第 31–45 / 共 45 个模型');
  const nav = modelButtons(tail);
  assert.deepEqual(nav.map((button) => button.text.content), ['◀ 上一页', '最后一页']);
  // ◀ 回退一整页到窗口起点 10；▶ 已是末窗，钳制到最后一个整窗起点 40。
  assert.deepEqual(nav.map((button) => button.behaviors[0].value.action), ['models:10', 'models:40']);

  // 越界 offset 钳制到 total-1：单条窗口。
  const clamped = JSON.parse(modelCard(catalog, { offset: 999 }));
  const clampedPick = selects(clamped).find((s) => s.name === 'model_pick');
  assert.equal(clampedPick?.options.length, 1);
  assert.equal(clampedPick?.options.at(-1)?.value, 'provider/model-44');
  assert.equal(pageLine(clamped), '第 45–45 / 共 45 个模型');
  const clampedNav = modelButtons(clamped);
  assert.deepEqual(clampedNav.map((button) => button.behaviors[0].value.action), ['models:24', 'models:40']);
});

test('model cards keep the full model catalog available across offset windows', () => {
  const catalog = largeModelCatalog();
  const card = JSON.parse(modelCard(catalog));
  const pick = selects(card).find((s) => s.name === 'model_pick');
  assert.equal(pick?.options.length, 20);
  assert.equal(pick?.options.at(-1)?.value, 'provider/model-19');
  const later = JSON.parse(modelCard(catalog, { offset: 20 }));
  assert.equal(pageLine(later), '第 21–40 / 共 45 个模型');
  assert.equal(selects(later).find((s) => s.name === 'model_pick')?.options.at(-1)?.value, 'provider/model-39');
});

test('model cards center the current model when opened without an offset', () => {
  // 全量序号 35：窗口起点 = clamp(35-10, 0, 45-20) = 25，选中项在窗口中部。
  const centered = JSON.parse(modelCard(largeModelCatalog({ provider: 'provider', model: 'model-35' })));
  assert.equal(pageLine(centered), '第 26–45 / 共 45 个模型');
  const centeredPick = selects(centered).find((s) => s.name === 'model_pick');
  assert.equal(centeredPick?.options.length, 20);
  // 0-based 第 10 项（1-based initial_index 11），即窗口中部。
  assert.equal(centeredPick?.initial_index, 11);
  assert.match(centeredPick?.options[centeredPick.initial_index - 1].text.content, /Model 35 ✓/);
  assert.match(JSON.stringify(centered), /provider\/model-35 ✓/);

  // 当前模型是第 0 个：窗口起点 0。
  const first = JSON.parse(modelCard(largeModelCatalog({ provider: 'provider', model: 'model-0' })));
  assert.equal(pageLine(first), '第 1–20 / 共 45 个模型');
  assert.equal(selects(first).find((s) => s.name === 'model_pick')?.options[0].text.content, 'Provider - Model 0 ✓');

  // 目录不足一页：无翻页按钮。
  const small = JSON.parse(modelCard(largeModelCatalog(null, 12)));
  assert.equal(modelButtons(small).length, 0);
});

test('model card flags the current model only when it is outside the visible window', () => {
  const current = { provider: 'provider', model: 'model-35' };
  const offPage = JSON.parse(modelCard(largeModelCatalog(current), { offset: 0 }));
  assert.match(JSON.stringify(offPage), /当前模型不在本页：provider\/model-35/);

  const onPage = JSON.parse(modelCard(largeModelCatalog(current), { offset: 30 }));
  assert.equal(JSON.stringify(onPage).includes('当前模型不在本页'), false);
  const centered = JSON.parse(modelCard(largeModelCatalog(current)));
  assert.equal(JSON.stringify(centered).includes('当前模型不在本页'), false);

  // 当前模型不在目录里时走「不可用」分支，不再叠加「不在本页」。
  const unavailable = JSON.parse(modelCard(largeModelCatalog({ provider: 'provider', model: 'ghost' })));
  assert.match(JSON.stringify(unavailable), /当前模型不可用：provider\/ghost/);
  assert.equal(JSON.stringify(unavailable).includes('当前模型不在本页'), false);
});

test('resolveModelWindowOffset clamps explicit offsets and centers the current model', () => {
  const catalog = largeModelCatalog({ provider: 'provider', model: 'model-35' });
  // 显式翻页：合法值原样保留，越界钳制到 total-1（末窗可不足一页）。
  assert.equal(resolveModelWindowOffset(catalog, 0), 0);
  assert.equal(resolveModelWindowOffset(catalog, 30), 30);
  assert.equal(resolveModelWindowOffset(catalog, 999), 44);
  // 未给 offset（undefined/null）= 打开定位，让当前模型居中。
  assert.equal(resolveModelWindowOffset(catalog, undefined), 25);
  assert.equal(resolveModelWindowOffset(catalog, null), 25);
  // 无当前模型：固定从第 0 个开始。
  assert.equal(resolveModelWindowOffset(largeModelCatalog(), 25), 25);
  assert.equal(resolveModelWindowOffset(largeModelCatalog(), undefined), 0);
  // 空目录恒为 0。
  assert.equal(resolveModelWindowOffset({ groups: [], current: null }, undefined), 0);

  // 居中公式：clamp(idx-10, 0, max(0, total-20))。
  const cases = [
    [{ provider: 'provider', model: 'model-0' }, 0],   // 第 0 个 → 起点 0
    [{ provider: 'provider', model: 'model-44' }, 25], // 末窗边界：保持整页 25–44
    [{ provider: 'provider', model: 'model-10' }, 0],  // idx-10 = 0
    [{ provider: 'provider', model: 'model-11' }, 1],
  ];
  for (const [current, expected] of cases) {
    assert.equal(resolveModelWindowOffset(largeModelCatalog(current), undefined), expected);
  }
  // 目录不足一页：clamp 上限为 0。
  const small = largeModelCatalog({ provider: 'provider', model: 'model-11' }, 15);
  assert.equal(resolveModelWindowOffset(small, undefined), 0);
  const full = largeModelCatalog({ provider: 'provider', model: 'model-19' }, 20);
  assert.equal(resolveModelWindowOffset(full, undefined), 0);
});

test('model card dropdown highlights the current model via initial_index', () => {
  const catalog = {
    groups: [
      { id: 'openrouter', name: 'OpenRouter', models: [
        { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
        { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' },
      ] },
    ],
    current: { provider: 'openrouter', model: 'deepseek/deepseek-chat' },
  };
  const card = JSON.parse(modelCard(catalog));
  const pick = selects(card).find((s) => s.name === 'model_pick');
  assert.ok(pick, 'model card must render a dropdown');
  // deepseek/deepseek-chat is the second option (1-based index 2), even
  // though the id itself contains a `/`.
  assert.equal(pick.initial_index, 2);
});

test('a single preset remains selectable alongside follow-default', () => {
  const card = JSON.parse(presetCard({
    defaultId: 'preset-one',
    _currentId: null,
    items: [{ id: 'preset-one', label: 'Preset One' }],
  }));
  const pick = selects(card).find((select) => select.name === 'preset_pick');
  assert.deepEqual(pick?.options.map((option) => option.value), ['preset-one']);
  const reset = buttons(card).find((button) => (
    button.behaviors?.[0]?.value?.action === 'preset_default'
  ));
  assert.ok(reset, 'follow-default must remain available beside the sole preset');
});

test('menu without sessions does not emit an empty session dropdown', () => {
  const card = JSON.parse(menuCard({ sessions: [] }));
  const pick = selects(card).find((select) => select.name === 'session_pick');
  assert.equal(pick, undefined, 'Feishu must not receive select_static with options: []');
});

test('quick steer dropdowns start without a preselected command', () => {
  const menuPick = selects(JSON.parse(menuCard()))
    .find((select) => select.name === 'steer_pick');
  const cardPick = selects(JSON.parse(steerCard({ hasSession: true })))
    .find((select) => select.name === 'steer_quick');
  assert.equal(menuPick?.initial_index ?? 0, 0);
  assert.equal(cardPick?.initial_index ?? 0, 0);
});

test('reachable Feishu cards contain no Chinese literals in English mode', () => {
  const presetCatalog = {
    defaultId: 'preset-one',
    _currentId: 'preset-two',
    items: [
      { id: 'preset-one', label: 'Preset One' },
      { id: 'preset-two', label: 'Preset Two' },
    ],
  };
  const modelCatalog = {
    groups: [{
      id: 'provider',
      name: 'Provider',
      models: [
        { id: 'model-one', name: 'Model One' },
        { id: 'model-two', name: 'Model Two' },
      ],
    }],
    current: { provider: 'provider', model: 'model-two' },
  };
  const sessions = [{ sessionId: 'session-one', title: 'Session One' }];
  const rendered = [];

  setImHostLanguage('en');
  try {
    const englishMenuHelp = menuHelpText();
    const englishCardHelp = helpCard(['Additional help']);
    assert.match(englishMenuHelp, /\/workspace <workspace index or absolute path>/);
    assert.match(englishMenuHelp, /\/ws, \/wsl, \/workspaces/);
    assert.match(englishCardHelp, /\/workspace <workspace index or absolute path>/);
    assert.match(englishCardHelp, /\/ws, \/wsl, \/workspaces/);
    rendered.push(
      menuCard({
        workspaces: ['/work'],
        currentWorkspace: '/work',
        currentSession: { id: 'session-one', title: 'Session One' },
        sessions: [{ id: 'session-one', title: 'Session One' }],
        archiveVisible: false,
        presetCatalog,
        modelCatalog,
      }),
      presetCard(presetCatalog),
      modelCard(modelCatalog),
      statusCard({
        connected: true,
        workspace: '/work',
        preset: 'Preset Two',
        model: 'provider/model-two',
        sessionCount: 1,
      }),
      englishCardHelp,
      sessionListCard('/work', sessions, 0, 1),
      workspaceListCard(['/work'], '/work'),
      watchListCard(
        [{ sessionId: 'session-one', title: 'Session One' }],
        [{ sessionId: 'session-two', title: 'Session Two' }],
      ),
      completionCard('session-one', 'Session One', 'completed'),
      steerCard({ hasSession: true }),
      customSteerCard(),
      cardActionProbeCard('0123456789abcdef0123456789abcdef'),
      englishMenuHelp,
    );
  } finally {
    setImHostLanguage('zh');
  }

  for (const output of rendered) {
    assert.doesNotMatch(output, /[\u3400-\u9fff]/u);
  }
});

test('issue #162: questionCard 渲染「✏️ 其他答案…」自定义入口按钮', () => {
  const card = questionCard({
    interactionId: 'i-1', header: 'H', question: 'Q?',
    options: [{ label: 'A', description: 'a' }, { label: 'B' }], index: 0, total: 1,
  });
  const actions = String(card);
  assert.ok(actions.includes('answerCustom:i-1:0'), '必须包含自定义入口 action');
  assert.ok(actions.includes('其他答案'));
});

test('issue #162: answeredQuestionCard 无任何按钮且标注已选项', () => {
  const card = answeredQuestionCard({
    interactionId: 'i-1', header: 'H', question: 'Q?',
    options: [{ label: 'A' }, { label: 'B' }], chosen: 'B', index: 0, total: 2,
  });
  const json = String(card);
  assert.ok(!json.includes('"tag":"button"'), '已答状态卡不得含可点按钮');
  assert.ok(json.includes('已回答') && json.includes('✅ 已选择：B'));
  assert.ok(json.includes('A') && json.includes('B'), '选项列表保留');
});

test('a card is split once it would carry more tables than Feishu accepts', () => {
  // Feishu rejects the whole card write with `230099 / ErrCode 11310 card table
  // number over limit` when one card holds too many tables, and the card then
  // stays on its previous content — so the reply never appears. Splitting was
  // budgeted by encoded bytes only, which a card full of short tables passes
  // easily.
  const table = (n) => ({ text: `| T${n} |\n| --- |\n| v |` });
  const chunks = splitStepStreamCardBlocks(Array.from({ length: 6 }, (_, i) => table(i)));
  assert.ok(chunks.length > 1, 'six tables must not stay on one card');
  for (const chunk of chunks) {
    const tables = chunk.reduce((sum, block) => sum + countMarkdownTables(block.text), 0);
    assert.ok(
      tables <= STEP_STREAM_CARD_MAX_TABLES,
      `a card carried ${tables} tables, above the limit`,
    );
  }
  // Nothing is dropped while splitting.
  const total = chunks.flat().length;
  assert.equal(total, 6, 'every block survives the split');
});

test('tables inside a folded process panel count toward the limit', () => {
  // The maintainer's boundary test: 3 folded + 2 in the body succeeded, while
  // 3 folded + 3 failed — the panel's tables are part of the same card.
  const table = (n) => `| T${n} |\n| --- |\n| v |\n`;
  const blocks = [
    { kind: 'notes', lines: [table(1), table(2), table(3)] },
    { text: table(4) },
    { text: table(5) },
    { text: table(6) },
  ];
  const chunks = splitStepStreamCardBlocks(blocks);
  assert.ok(chunks.length > 1, 'folded tables must count, so this cannot fit on one card');
  const countIn = (chunk) => chunk.reduce((sum, block) => (
    sum
    + (typeof block.text === 'string' ? countMarkdownTables(block.text) : 0)
    + (Array.isArray(block.lines)
      ? block.lines.reduce((n, line) => n + countMarkdownTables(line), 0) : 0)
  ), 0);
  for (const chunk of chunks) {
    assert.ok(countIn(chunk) <= STEP_STREAM_CARD_MAX_TABLES, 'no chunk exceeds the table limit');
  }
});

test('countMarkdownTables reads GFM tables and ignores pipe-shaped prose', () => {
  assert.equal(countMarkdownTables(''), 0);
  assert.equal(countMarkdownTables('普通文本，没有表格'), 0);
  assert.equal(countMarkdownTables('a | b 只是文字\n下一行'), 0);
  assert.equal(countMarkdownTables('| A | B |\n| --- | --- |\n| 1 | 2 |'), 1);
  assert.equal(countMarkdownTables('| A |\n| --- |\n| 1 |'), 1, 'a single-column table still counts');
  assert.equal(countMarkdownTables('| A | B |\n|:---|---:|\n| 1 | 2 |'), 1, 'alignment markers are fine');
  assert.equal(
    countMarkdownTables('| A |\n| --- |\n| 1 |\n\n| B |\n| --- |\n| 2 |'),
    2,
    'two tables separated by a blank line',
  );
});

test('a single block holding too many tables is split from the inside', () => {
  // Splitting only between blocks left a short answer with six small tables on
  // one card: it is a single block, so there was no boundary to cut at.
  const table = (n) => `| T${n} |\n| --- |\n| v |\n`;
  const one = { text: Array.from({ length: 6 }, (_, i) => table(i)).join('\n\n') };
  assert.ok(countMarkdownTables(one.text) > STEP_STREAM_CARD_MAX_TABLES);

  const chunks = splitStepStreamCardBlocks([one]);
  assert.ok(chunks.length > 1, 'one over-full block must still become several cards');
  for (const chunk of chunks) {
    const tables = chunk.reduce((n, b) => n + countMarkdownTables(b.text), 0);
    assert.ok(tables <= STEP_STREAM_CARD_MAX_TABLES, `a card carried ${tables} tables`);
  }
  // No table is severed or dropped.
  const rebuilt = chunks.flat().map((b) => b.text).join('\n');
  for (let i = 0; i < 6; i += 1) assert.match(rebuilt, new RegExp(`T${i}`));
});

test('a folded panel with too many tables is split too', () => {
  // A panel's lines render into the same card, so its tables count as well.
  const table = (n) => `| T${n} |\n| --- |\n| v |\n`;
  const panel = { kind: 'notes', lines: Array.from({ length: 6 }, (_, i) => table(i)) };
  const chunks = splitStepStreamCardBlocks([panel]);
  assert.ok(chunks.length > 1, 'an over-full panel must be split');
  const countIn = (chunk) => chunk.reduce((n, b) => n
    + (typeof b.text === 'string' ? countMarkdownTables(b.text) : 0)
    + (Array.isArray(b.lines) ? b.lines.reduce((m, l) => m + countMarkdownTables(l), 0) : 0), 0);
  for (const chunk of chunks) {
    assert.ok(countIn(chunk) <= STEP_STREAM_CARD_MAX_TABLES, 'no chunk exceeds the table limit');
  }
  const total = chunks.flat().reduce((n, b) => n + (b.lines?.length ?? 0), 0);
  assert.equal(total, 6, 'every panel line survives the split');
});

test('table headers and delimiter rows stay in the same markdown element', t => {
  const tables = Array.from({length:6}, (_,i)=>`| H${i} |\n| --- |\n| V${i} |`);
  const chunks = splitStepStreamCardBlocks([{kind:'message',text:tables.join('\n\n')}]);
  const fragments = chunks.flat().map(b=>b.text);
  const broken = tables.filter(table=>!fragments.some(fragment=>fragment.includes(table)));
  t.diagnostic(JSON.stringify({cardCount:chunks.length, brokenTables:broken, fragments}));
  assert.deepEqual(broken, [], 'A complete table must stay in one markdown element');
});
test('tables with optional outer pipes omitted still respect the table budget', t => {
  const source = Array.from({length:6}, (_,i)=>`H${i} | B\n--- | ---\nV${i} | 1`).join('\n\n');
  const chunks = splitStepStreamCardBlocks([{kind:'message',text:source}]);
  const counts = chunks.map(chunk=>chunk.reduce((n,b)=>n+countMarkdownTables(b.text),0));
  t.diagnostic(JSON.stringify({counts}));
  assert.ok(counts.every(n=>n<=5));
});

function renderedMarkdown(card) {
  if (!card || typeof card !== 'object') return [];
  return [
    ...(card.tag === 'markdown' ? [card.content] : []),
    ...Object.values(card).flatMap(value => Array.isArray(value)
      ? value.flatMap(renderedMarkdown)
      : renderedMarkdown(value)),
  ];
}
const completeTable = n => `| Item${n} | Value |\n| --- | --- |\n| row${n} | ok |`;
for (const size of [5, 6, 11]) {
  test(`table budget preserves all ${size} complete tables in order`, () => {
    const tables = Array.from({ length: size }, (_, index) => completeTable(index));
    const source = tables.join('\n\n');
    const chunks = splitStepStreamCardBlocks([{ kind: 'message', text: source }]);
    assert.equal(chunks.length, Math.ceil(size / 5));
    const markdown = chunks.flatMap(chunk => renderedMarkdown(JSON.parse(stepStreamCard(chunk))));
    for (const table of tables) assert.equal(markdown.filter(text => text.includes(table)).length, 1);
    const ordered = markdown.join('\n').match(/row\d+/g);
    assert.deepEqual(ordered, tables.map((_, index) => `row${index}`));
    for (const chunk of chunks) {
      const rows = renderedMarkdown(JSON.parse(stepStreamCard(chunk))).join('\n').match(/row\d+/g) ?? [];
      assert.ok(rows.length <= 5);
    }
  });
}

test('Markdown table recognition skips code and keeps GFM variants', () => {
  const base = completeTable(0);
  for (const code of [
    `\x60\x60\x60markdown\n${base}\n\x60\x60\x60`,
    `~~~~\n${base}\n~~~~`,
    base.split('\n').map(line => `    ${line}`).join('\n'),
    base.split('\n').map(line => `\t${line}`).join('\n'),
    '| --- | --- |',
  ]) assert.equal(countMarkdownTables(code), 0, code);
  for (const source of [
    '| A |\n| --- |\n| 1 |',
    'A | B\r\n:--- | ---:\r\n1 | 2',
    '| A\\|B | C |\n| --- | --- |\n| 1 | 2 |',
    '| `A|B` | C |\n| --- | --- |\n| 1 | 2 |',
    '| A | B |\n| --- | --- |\n| --- | --- |\n| 1 | 2 |',
  ]) assert.equal(countMarkdownTables(source), 1, source);
});

for (const sizes of [[6], [3, 3], [1, 1, 1, 1, 1, 1]]) {
  test(`notes with table groups ${sizes.join('+')} split without mutating the source`, () => {
    let index = 0;
    const lines = sizes.map(size => Array.from({ length: size }, () => completeTable(index++)).join('\n\n') + '\n');
    const block = { kind: 'notes', lines: ['opening text', ...lines, 'closing text'], omitted: 4 };
    const snapshot = structuredClone(block);
    const chunks = splitStepStreamCardBlocks([block]);
    assert.ok(chunks.length > 1);
    const markdown = chunks.flatMap(chunk => renderedMarkdown(JSON.parse(stepStreamCard(chunk))));
    for (let n = 0; n < index; n++) assert.equal(markdown.filter(text => text.includes(completeTable(n))).length, 1);
    for (const chunk of chunks) {
      const rows = renderedMarkdown(JSON.parse(stepStreamCard(chunk))).join('\n').match(/row\d+/g) ?? [];
      assert.ok(rows.length <= 5);
    }
    assert.deepEqual(block, snapshot);
    assert.equal(chunks.flat().reduce((sum, b) => sum + (b.omitted ?? 0), 0), 4);
    assert.ok(markdown.join('\n').indexOf('opening text') < markdown.join('\n').indexOf('closing text'));
  });
}

test('table and encoded-byte budgets both constrain cards', () => {
  const blocks = Array.from({ length: 11 }, (_, index) => ({ text: completeTable(index) }));
  const chunks = splitStepStreamCardBlocks(blocks, 450);
  assert.ok(chunks.length > 3);
  assert.equal(chunks.flat().length, 11);
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(stepStreamCard(chunk)) <= 450);
    assert.ok(chunk.length <= 5);
  }
});

test('menu hides the workspace dropdown and list shortcut while switching is not allowed', () => {
  const actionsOf = (card) => buttons(card).flatMap((button) => (
    button.behaviors?.map((behavior) => behavior?.value?.action) ?? []
  ));
  for (const workspaceSwitchAllowed of [undefined, true]) {
    const extra = workspaceSwitchAllowed === undefined ? {} : { workspaceSwitchAllowed };
    const withWorkspaces = JSON.parse(menuCard({
      workspaces: ['/work'], currentWorkspace: '/work', sessions: [], ...extra,
    }));
    assert.ok(selects(withWorkspaces).find((select) => select.name === 'workspace_pick'),
      'the workspace dropdown stays selectable');
    const bare = JSON.parse(menuCard({ sessions: [], ...extra }));
    assert.ok(actionsOf(bare).includes('workspaces'), 'the workspace list shortcut stays');
  }
  const gatedDropdown = JSON.parse(menuCard({
    workspaces: ['/work'], currentWorkspace: '/work', sessions: [], workspaceSwitchAllowed: false,
  }));
  assert.equal(selects(gatedDropdown).find((select) => select.name === 'workspace_pick'), undefined,
    'no workspace dropdown while gated');
  const gatedBare = JSON.parse(menuCard({ sessions: [], workspaceSwitchAllowed: false }));
  assert.equal(actionsOf(gatedBare).includes('workspaces'), false,
    'no workspace list shortcut while gated, even as the no-session fallback');
});

test('step stream header carries the resolved workspace title only when provided', () => {
  const blocks = [{ kind: 'notes', lines: ['过程说明'] }];
  assert.equal(JSON.parse(stepStreamCard(blocks)).header.title.content, '⚙️ 任务过程');
  assert.equal(JSON.parse(stepStreamCard(blocks, { workspaceTitle: '演示工作区' })).header.title.content,
    '⚙️ 演示工作区 · 任务过程');
});

test('menu keeps the create-workspace button and /wsnew help only while switching is allowed', () => {
  const actionsOf = (card) => buttons(card).flatMap((element) => (
    element.behaviors?.map((behavior) => behavior?.value?.action) ?? []
  ));
  const open = JSON.parse(menuCard({ workspaces: ['/work'], currentWorkspace: '/work', sessions: [] }));
  const create = buttons(open).find((element) => element.behaviors?.[0]?.value?.action === '/wsnew');
  assert.ok(create, 'the create-workspace button stays on the menu');
  assert.equal(create.text.content, '🆕 新建工作区');

  const gated = JSON.parse(menuCard({
    workspaces: ['/work'], currentWorkspace: '/work', sessions: [], workspaceSwitchAllowed: false,
  }));
  assert.equal(actionsOf(gated).includes('/wsnew'), false, 'no create button while gated');

  assert.match(helpCard(), /`\/wsnew 名称` — 新建并切换工作区/u);
  setImHostLanguage('en');
  try {
    assert.match(helpCard(), /`\/wsnew <name>`/u);
  } finally {
    setImHostLanguage('zh');
  }
});

// ── 助手中心下拉选项上限分页（FEISHU_SELECT_MAX_OPTIONS / MENU_MORE_SENTINELS）──

test('menu dropdowns cap options at the Feishu limit and end with the matching more sentinel', () => {
  const sessions = Array.from({ length: 35 }, (_, index) => ({ id: `session-${index + 1}`, title: `Session ${index + 1}` }));
  const workspaces = Array.from({ length: 35 }, (_, index) => `/group-${index}/ws`);
  const presets = Array.from({ length: 35 }, (_, index) => ({ id: `preset-${index}`, label: `Preset ${index}` }));
  const models = Array.from({ length: 35 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` }));
  const card = JSON.parse(menuCard({
    sessions,
    currentSession: { id: 'session-1', title: 'Session 1' },
    workspaces,
    currentWorkspace: workspaces[0],
    presetCatalog: { items: presets, defaultId: 'preset-0', _currentId: 'preset-0' },
    modelCatalog: { groups: [{ id: 'provider', name: 'Provider', models }], current: { provider: 'provider', model: 'model-0' } },
  }));
  const sentinelOption = (name, sentinel, hidden) => {
    const pick = selects(card).find((select) => select.name === name);
    assert.ok(pick.options.length <= FEISHU_SELECT_MAX_OPTIONS, `${name} exceeds the Feishu option cap`);
    assert.equal(pick.options.length, FEISHU_SELECT_MAX_OPTIONS);
    assert.equal(pick.options.at(-1).value, sentinel);
    assert.match(pick.options.at(-1).text.content, new RegExp(`共 ${hidden} 项`));
    return pick;
  };
  sentinelOption('session_pick', MENU_MORE_SENTINELS.sessions, 6); // 35 − 29 个窗口位
  sentinelOption('workspace_pick', MENU_MORE_SENTINELS.workspaces, 6);
  // 预设下拉「跟随默认」固定占 1 位：窗口 28 + 跟随默认 + 哨兵 = 30。
  const presetPick = sentinelOption('preset_pick', MENU_MORE_SENTINELS.presets, 7);
  assert.equal(presetPick.options[0].value, PRESET_FOLLOW_DEFAULT_SENTINEL);
  sentinelOption('model_pick', MENU_MORE_SENTINELS.models, 6);
});

test('menu dropdowns stay sentinel-free while every list fits the option cap exactly', () => {
  const sessions = Array.from({ length: 30 }, (_, index) => ({ id: `session-${index + 1}`, title: `Session ${index + 1}` }));
  const workspaces = Array.from({ length: 30 }, (_, index) => `/ws-${index}`);
  const presets = Array.from({ length: 29 }, (_, index) => ({ id: `preset-${index}`, label: `Preset ${index}` }));
  const models = Array.from({ length: 30 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` }));
  const card = JSON.parse(menuCard({
    sessions,
    currentSession: { id: 'session-1', title: 'Session 1' },
    workspaces,
    currentWorkspace: workspaces[0],
    presetCatalog: { items: presets, defaultId: 'preset-0', _currentId: null },
    modelCatalog: { groups: [{ id: 'provider', name: 'Provider', models }], current: { provider: 'provider', model: 'model-0' } },
  }));
  const sentinels = new Set(Object.values(MENU_MORE_SENTINELS));
  const expect = (name, length) => {
    const pick = selects(card).find((select) => select.name === name);
    assert.ok(pick.options.length <= FEISHU_SELECT_MAX_OPTIONS, `${name} exceeds the Feishu option cap`);
    assert.equal(pick.options.length, length);
    assert.equal(pick.options.some((option) => sentinels.has(option.value)), false, `${name} must not render a sentinel`);
  };
  expect('session_pick', 30);
  expect('workspace_pick', 30);
  expect('preset_pick', 30); // 「跟随默认」1 + 预设 29，恰好贴上限
  expect('model_pick', 30);
});

test('current session and workspace are pinned to the top while outside the option window', () => {
  const sessions = Array.from({ length: 40 }, (_, index) => ({ id: `session-${index + 1}`, title: `Session ${index + 1}` }));
  const workspaces = Array.from({ length: 40 }, (_, index) => `/ws-${index}`);
  const card = JSON.parse(menuCard({
    sessions,
    currentSession: { id: 'session-40', title: 'Session 40' },
    workspaces,
    currentWorkspace: workspaces[39],
  }));
  const sessionPick = selects(card).find((select) => select.name === 'session_pick');
  assert.equal(sessionPick.options[0].value, 'session-40');
  assert.equal(sessionPick.options[0].text.content, '✓ Session 40');
  assert.equal(sessionPick.initial_index, 1, 'initial_index must hit the pinned current session');
  assert.equal(sessionPick.options.at(-1).value, MENU_MORE_SENTINELS.sessions);
  const workspacePick = selects(card).find((select) => select.name === 'workspace_pick');
  assert.equal(workspacePick.options[0].value, workspaces[39]);
  assert.equal(workspacePick.options[0].text.content, '✓ ws-39');
  assert.equal(workspacePick.initial_index, 1, 'initial_index must hit the pinned current workspace');
  assert.equal(workspacePick.options.at(-1).value, MENU_MORE_SENTINELS.workspaces);
});

// ── 模型下拉的窗口外置顶（5.8.11 追加；目录形状取自线上实测）─────────────────
//
// 线上目录 id 组成是 `${group.id}/${model.id}`，group.id 就是 provider id，
// 记忆值（{provider, model}）与选项 id 不存在 mismatch——initial_index 命中
// 失败只有「窗口裁剪」一种原因。这里的夹具复刻同一组成（模型 id 自带 `/`）。

function productionLikeModelCatalog(current) {
  const all = Array.from({ length: 45 }, (_, index) => ({ id: `all-${index}`, name: `All ${index}` }));
  const goods = [
    {
      id: 'gs/glm-5.3-flash', name: 'GLM 5.3 Flash',
      reasoning: { defaultEffort: 'balanced', efforts: [{ id: 'fast', name: 'Fast' }, { id: 'balanced', name: 'Balanced' }] },
    },
    { id: 'gs/glm-5.3', name: 'GLM 5.3' },
  ];
  const sensenova = Array.from({ length: 4 }, (_, index) => ({ id: `sense-${index}`, name: `Sense ${index}` }));
  return {
    groups: [
      { id: 'cli-proxy-api-all', name: 'All Models', models: all },
      { id: 'cli-proxy-api-goods', name: 'Goods', models: goods },
      { id: 'cli-proxy-api-sensenova', name: 'Sensenova', models: sensenova },
    ],
    current,
  };
}

const modelPick = (ctx) => selects(JSON.parse(menuCard({ modelCatalog: ctx })))
  .find((select) => select.name === 'model_pick');

test('model picker keeps the /models order and numbering while the window follows the current model', () => {
  // 线上形状：记忆模型 gs/glm-5.3-flash 是全量第 46 个（0-based 45）。窗口不再把
  // 它置顶（置顶会让「下拉第 N 项」和「/models 第 N 个」不是同一个模型），
  // 改为以它为中心平移窗口，顺序与绝对序号都保持 /models 的口径。
  const pick = modelPick(productionLikeModelCatalog({
    provider: 'cli-proxy-api-goods', model: 'gs/glm-5.3-flash',
  }));
  assert.equal(pick.options.length, FEISHU_SELECT_MAX_OPTIONS, '29 models + 1 sentinel');
  // 窗口居中后 clamp 到末窗：起点 = 51 − 29 = 22（0-based），即全量第 23 个起。
  assert.equal(pick.options[0].value, 'cli-proxy-api-all/all-22');
  assert.equal(pick.options[0].text.content, '23. All Models - All 22');
  // 当前模型落在窗口内它自己的位置（第 24 项），序号与 /models 一致，带 ✓。
  const currentSlot = pick.options.findIndex((option) => option.value === 'cli-proxy-api-goods/gs/glm-5.3-flash');
  assert.equal(currentSlot, 23, '当前模型停在自己的序号位置，顺序未被改写');
  assert.equal(pick.options[currentSlot].text.content, '46. ✓ Goods - GLM 5.3 Flash');
  assert.equal(pick.initial_index, currentSlot + 1, 'initial_index must hit the current model');
  // 序号严格递增且与全量位置对应：不会出现「下拉第 1 项却是第 31 个模型」的错觉。
  const numbers = pick.options.slice(0, -1).map((option) => Number.parseInt(option.text.content, 10));
  assert.deepEqual(numbers, Array.from({ length: 29 }, (_, index) => index + 23));
  // 尾部哨兵只负责把剩下的 22 个模型交给完整列表卡。
  assert.equal(pick.options.at(-1).value, MENU_MORE_SENTINELS.models);
  assert.match(pick.options.at(-1).text.content, /共 22 项/u);
  // 推理等级下拉仍按全量 flat 解析当前模型，不受置顶影响。
  const reasoning = selects(JSON.parse(menuCard({
    modelCatalog: productionLikeModelCatalog({
      provider: 'cli-proxy-api-goods', model: 'gs/glm-5.3-flash',
    }),
  }))).find((select) => select.name === 'reasoning_pick');
  assert.equal(reasoning.initial_index, 3, 'Balanced stays the preselected effort');
  assert.equal(reasoning.options[2].text.content, '✓ Balanced');
});

test('model picker keeps the original order while the current model is inside the window', () => {
  // 窗口内第 2 位：窗口起点仍是第 1 个，✓ 与 initial_index 都落在第 2 项。
  const second = modelPick(productionLikeModelCatalog({
    provider: 'cli-proxy-api-all', model: 'all-1',
  }));
  assert.equal(second.options.length, FEISHU_SELECT_MAX_OPTIONS);
  assert.equal(second.options[0].text.content, '1. All Models - All 0');
  assert.equal(second.options[1].value, 'cli-proxy-api-all/all-1');
  assert.equal(second.options[1].text.content, '2. ✓ All Models - All 1');
  assert.equal(second.initial_index, 2);
  assert.deepEqual(second.options.slice(0, 29).map((option) => option.value),
    Array.from({ length: 29 }, (_, index) => `cli-proxy-api-all/all-${index}`),
    'no reorder while the current model survives the window');

  // 恰好压线窗口最后一项（第 29 位）：同样保持原序零变化。
  const lastSlot = modelPick(productionLikeModelCatalog({
    provider: 'cli-proxy-api-all', model: 'all-28',
  }));
  assert.equal(lastSlot.options.length, FEISHU_SELECT_MAX_OPTIONS);
  assert.equal(lastSlot.options[28].value, 'cli-proxy-api-all/all-28');
  assert.equal(lastSlot.options[28].text.content, '29. ✓ All Models - All 28');
  assert.equal(lastSlot.initial_index, 29, 'the boundary item is the last window slot');
  assert.deepEqual(lastSlot.options.slice(0, 29).map((option) => option.value),
    Array.from({ length: 29 }, (_, index) => `cli-proxy-api-all/all-${index}`),
    'a boundary-hit current model must not reshuffle the window');
  assert.equal(lastSlot.options.at(-1).text.content.includes('共 22 项'), true);
});

test('model picker stays placeholder-only without a current model', () => {
  const pick = modelPick(productionLikeModelCatalog(null));
  assert.equal(pick.options.length, FEISHU_SELECT_MAX_OPTIONS);
  assert.equal(pick.initial_index, 0, 'no current model means no preselection');
  assert.equal(pick.options.some((option) => option.text.content.startsWith('✓')), false);
  assert.deepEqual(pick.options.slice(0, 29).map((option) => option.value),
    Array.from({ length: 29 }, (_, index) => `cli-proxy-api-all/all-${index}`));
  assert.equal(pick.options.at(-1).value, MENU_MORE_SENTINELS.models);
});

test('preset dropdown keeps follow-default plus window plus sentinel within the cap', () => {
  const sentinels = new Set(Object.values(MENU_MORE_SENTINELS));
  for (const count of [0, 1, 28, 29, 30, 31, 60, 120]) {
    const items = Array.from({ length: count }, (_, index) => ({ id: `preset-${index}`, label: `Preset ${index}` }));
    const card = JSON.parse(menuCard({ presetCatalog: { items, defaultId: 'preset-0', _currentId: null } }));
    const pick = selects(card).find((select) => select.name === 'preset_pick');
    if (count === 0) {
      assert.equal(pick, undefined);
      continue;
    }
    assert.ok(pick.options.length <= FEISHU_SELECT_MAX_OPTIONS, `count=${count} exceeds the cap`);
    assert.equal(pick.options[0].value, PRESET_FOLLOW_DEFAULT_SENTINEL, `count=${count}`);
    const dataOptions = pick.options.filter((option) => (
      option.value !== PRESET_FOLLOW_DEFAULT_SENTINEL && !sentinels.has(option.value)
    ));
    assert.equal(dataOptions.length, count > 29 ? 28 : Math.min(count, 29), `count=${count}`);
    if (count > 29) {
      assert.equal(pick.options.at(-1).value, MENU_MORE_SENTINELS.presets, `count=${count}`);
    } else {
      assert.equal(pick.options.at(-1).value, `preset-${count - 1}`, `count=${count}`);
    }
  }
});

test('preset cards paginate by 20 and navigate with presets:N actions', () => {
  const items = Array.from({ length: 45 }, (_, index) => ({ id: `preset-${String(index).padStart(2, '0')}`, label: `Preset ${index}` }));
  const catalog = { defaultId: 'preset-00', _currentId: 'preset-00', items };
  const page2 = JSON.parse(presetCard(catalog, { page: 1 }));
  const pick = selects(page2).find((select) => select.name === 'preset_pick');
  assert.deepEqual(pick.options.map((option) => option.value), items.slice(20, 40).map((item) => item.id),
    'page 2 must list presets 21-40');
  assert.match(JSON.stringify(page2), /第 2\/3 页 · 共 45 个预设/);
  assert.equal(buttons(page2).find((element) => element.behaviors[0].value.action === 'presets:0')?.text.content, '◀ 上一页');
  assert.equal(buttons(page2).find((element) => element.behaviors[0].value.action === 'presets:2')?.text.content, '下一页 ▶');
  const lastPage = JSON.parse(presetCard(catalog, { page: 2 }));
  assert.equal(selects(lastPage).find((select) => select.name === 'preset_pick').options.length, 5);
  assert.match(JSON.stringify(lastPage), /第 3\/3 页 · 共 45 个预设/);
  assert.equal(buttons(lastPage).find((element) => element.behaviors[0].value.action === 'presets:2')?.text.content, '最后一页');
});

test('preset cards surface the current preset while browsing another page', () => {
  const items = Array.from({ length: 45 }, (_, index) => ({ id: `preset-${String(index).padStart(2, '0')}`, label: `Preset ${index}` }));
  const catalog = { defaultId: 'preset-00', _currentId: 'preset-05', items };
  const page2 = JSON.parse(presetCard(catalog, { page: 1 }));
  assert.match(JSON.stringify(page2), /当前预设：Preset 5（preset-05）/);
  const page1 = JSON.parse(presetCard(catalog, { page: 0 }));
  assert.equal(JSON.stringify(page1).includes('当前预设：'), false, 'an on-page current preset must not add the hint');
  assert.equal(selects(page1).find((select) => select.name === 'preset_pick').initial_index, 6);
});

test('preset cards keep the legacy single-page layout while the catalog fits one page', () => {
  const items = Array.from({ length: 20 }, (_, index) => ({ id: `preset-${String(index).padStart(2, '0')}`, label: `Preset ${index}` }));
  const card = JSON.parse(presetCard({ defaultId: 'preset-00', _currentId: 'preset-03', items }));
  assert.doesNotMatch(JSON.stringify(card), /第 \d+\/\d+ 页/);
  assert.equal(JSON.stringify(card).includes('当前预设：'), false);
  assert.deepEqual(buttons(card).map((element) => element.behaviors[0].value.action), ['preset_default', 'back_to_menu']);
  const pick = selects(card).find((select) => select.name === 'preset_pick');
  assert.deepEqual(pick.options.map((option) => option.value), items.map((item) => item.id));
  assert.equal(pick.initial_index, 4);
});

test('workspace list cards paginate by 10 with global numbering and workspaces:N actions', () => {
  const paths = Array.from({ length: 25 }, (_, index) => `/ws-${String(index + 1).padStart(2, '0')}`);
  const page2 = JSON.parse(workspaceListCard(paths, paths[0], {}, { page: 1 }));
  const workspaceButtons = buttons(page2).filter((element) => element.behaviors[0].value.action.startsWith('workspace:'));
  assert.deepEqual(workspaceButtons.map((element) => element.behaviors[0].value.action),
    paths.slice(10, 20).map((path) => `workspace:${path}`));
  assert.deepEqual(workspaceButtons.map((element) => element.text.content.slice(0, 3)),
    ['11.', '12.', '13.', '14.', '15.', '16.', '17.', '18.', '19.', '20.'],
    'numbering stays global across pages');
  assert.match(JSON.stringify(page2), /第 2\/3 页 · 共 25 个工作区/);
  assert.match(JSON.stringify(page2), /当前工作区：ws-01/);
  assert.equal(buttons(page2).find((element) => element.behaviors[0].value.action === 'workspaces:0')?.text.content, '◀ 上一页');
  assert.equal(buttons(page2).find((element) => element.behaviors[0].value.action === 'workspaces:2')?.text.content, '下一页 ▶');
  const lastPage = JSON.parse(workspaceListCard(paths, null, {}, { page: 2 }));
  const lastButtons = buttons(lastPage).filter((element) => element.behaviors[0].value.action.startsWith('workspace:'));
  assert.deepEqual(lastButtons.map((element) => element.text.content), [
    '21. ws-21', '22. ws-22', '23. ws-23', '24. ws-24', '25. ws-25',
  ]);
  assert.equal(buttons(lastPage).find((element) => element.behaviors[0].value.action === 'workspaces:2')?.text.content, '最后一页');
});

test('workspace list cards skip pagination while all workspaces fit one page', () => {
  const paths = Array.from({ length: 10 }, (_, index) => `/ws-${index + 1}`);
  const card = JSON.parse(workspaceListCard(paths, paths[2], {}));
  assert.doesNotMatch(JSON.stringify(card), /第 \d+\/\d+ 页/);
  assert.equal(JSON.stringify(card).includes('当前工作区：'), false);
  assert.equal(buttons(card).some((element) => /^workspaces:\d+$/.test(element.behaviors[0].value.action)), false);
  const workspaceButtons = buttons(card).filter((element) => element.behaviors[0].value.action.startsWith('workspace:'));
  assert.deepEqual(workspaceButtons.map((element) => element.text.content),
    paths.map((path, index) => `${index + 1}. ws-${index + 1}${index === 2 ? '（当前）' : ''}`));
});

test('injected workspace option styles render into the Feishu button type', () => {
  const paths = ['/ws-a', '/ws-b'];
  const options = [
    { providerId: 'demo-plugin', key: 'primary', label: '主操作', kind: 'button', style: 'primary' },
    { providerId: 'demo-plugin', key: 'danger', label: '危险操作', kind: 'button', style: 'danger' },
    { providerId: 'demo-plugin', key: 'plain', label: '普通操作', kind: 'button', style: 'default' },
    { providerId: 'demo-plugin', key: 'weird', label: '未知样式', kind: 'button', style: 'shadow' },
  ];
  const card = JSON.parse(workspaceListCard(paths, paths[0], {}, { workspaceSwitchOptions: options }));
  const injected = buttons(card)
    .filter((element) => element.behaviors[0].value.action.startsWith('workspace_switch_opt:'));
  assert.deepEqual(injected.map((element) => [element.text.content, element.type]), [
    ['主操作', 'primary'],
    ['危险操作', 'danger'],
    ['普通操作', 'default'],
    ['未知样式', 'default'],
  ], 'style reaches the button type; the unknown style degrades to default');
  const others = buttons(card)
    .filter((element) => !element.behaviors[0].value.action.startsWith('workspace_switch_opt:'));
  assert.ok(others.length > 0);
  assert.ok(others.every((element) => element.type === 'default'),
    'everything else on the card keeps the pre-extension default type');
});

test('notification cards lay buttons out two per row and degrade to a body-only card', () => {
  const buttons = [
    { label: '继续', style: 'primary', kind: 'command', data: 'nx1|n1|continue' },
    { label: '状态', style: 'secondary', kind: 'command', data: 'nx1|n1|status' },
    { label: '查看日志', style: 'secondary', kind: 'url', url: 'https://ci.example.com/j/42' },
    { label: '重跑构建', style: 'danger', kind: 'callback', data: 'nx1|n1|rerun' },
  ];
  const card = JSON.parse(notificationCard({ text: '✅ 任务完成', buttons }));
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.body.elements[0], { tag: 'markdown', content: '✅ 任务完成' });
  const rows = card.body.elements.filter((element) => element.tag === 'column_set');
  assert.equal(rows.length, 2, 'four buttons become two rows');
  assert.deepEqual(rows.map((row) => row.columns.length), [2, 2]);
  const rendered = rows.flatMap((row) => row.columns.map((column) => column.elements[0]));
  assert.deepEqual(rendered.map((button) => button.text.content), ['继续', '状态', '查看日志', '重跑构建']);
  assert.deepEqual(rendered.map((button) => button.type), ['primary', 'default', 'default', 'danger']);
  assert.deepEqual(rendered[0].behaviors, [{ type: 'callback', value: { action: 'nx1|n1|continue' } }]);
  assert.deepEqual(rendered[2].behaviors, [{
    type: 'open_url', default_url: 'https://ci.example.com/j/42',
  }]);
  // Empty buttons is exactly the body-only card a retired keyboard reuses.
  const retired = JSON.parse(notificationCard({ text: '✅ 任务完成', buttons: [] }));
  assert.deepEqual(retired.body.elements, [{ tag: 'markdown', content: '✅ 任务完成' }]);
  assert.deepEqual(JSON.parse(notificationCard({ text: '✅ 任务完成' })).body.elements.length, 1);
});

test('a severity notice card can carry notification buttons while keeping its style', () => {
  const notice = {
    title: '⚠️[异常] 任务异常结束',
    severity: 'warning',
    header: '工作区：dsh-im',
    body: '原因：error',
    banner: '**⚠️[异常] 任务异常结束**\n原因：error',
  };
  const plain = JSON.parse(noticeCard(notice));
  assert.equal(plain.header.template, 'red');
  assert.equal(plain.body.elements[0].tag, 'column_set');
  assert.equal(plain.body.elements[0].background_style, 'red', 'the exception banner stays first');

  const withButtons = JSON.parse(noticeCard(notice, { buttons: [
    { label: '重试任务', style: 'primary', kind: 'command', data: 'nx1|n1|retry' },
    { label: '状态', style: 'secondary', kind: 'command', data: 'nx1|n1|status' },
  ] }));
  assert.equal(withButtons.header.template, 'red', 'severity styling is not lost');
  assert.deepEqual(withButtons.body.elements[0], plain.body.elements[0], 'the red banner is unchanged');
  // Everything before the button area is exactly the plain style card.
  assert.deepEqual(
    withButtons.body.elements.slice(0, plain.body.elements.length + 1),
    [...plain.body.elements, { tag: 'hr' }],
  );
  const buttonRows = withButtons.body.elements
    .filter((element) => element.tag === 'column_set' && element.background_style === undefined);
  assert.equal(buttonRows.length, 1);
  assert.deepEqual(
    buttonRows[0].columns.map((column) => column.elements[0].text.content),
    ['重试任务', '状态'],
  );

  // A non-exception notice keeps its template colour and gains the same button area.
  const success = JSON.parse(noticeCard({
    title: '✅[完成] 任务完成', severity: 'success', header: '工作区：dsh-im', body: '最终回复：做完了',
  }, { buttons: [{ label: '继续', style: 'primary', kind: 'command', data: 'nx1|n2|continue' }] }));
  assert.equal(success.header.template, 'green');
  assert.equal(success.body.elements.some((element) => element.background_style), false);
  assert.equal(success.body.elements.at(-1).tag, 'column_set');

  // No buttons: the output is byte-identical to the pre-actions style card.
  assert.equal(noticeCard(notice, { buttons: [] }), noticeCard(notice));
});

// ── 运行中会话：菜单卡总入口形态（5.8.9 改版）───────────────────────────────
//
// 菜单卡外层不再逐会话列按钮行：只留标题行（带数量）+ 恰好一个「查看全部
// （共 N 个）」总入口（running 动作）+ 🔄 刷新；逐会话切换/翻页/跨机器人提示
// 全部收敛在独立列表卡 runningSessionsCard 内。

function runningSession(id, overrides = {}) {
  return {
    sessionId: id,
    title: `任务 ${id}`,
    botId: 'bot-self',
    botName: '本机助手',
    channel: 'feishu',
    workspacePath: '/work/alpha',
    mine: true,
    ...overrides,
  };
}

test('the menu running block shows a title row plus exactly one view-all entry', () => {
  const card = JSON.parse(menuCard({
    sessions: [],
    runningSessions: { sessions: [
      runningSession('s-1'),
      runningSession('s-2', { mine: false, botName: '隔壁机器人', asking: true }),
      runningSession('s-3'),
    ] },
  }));
  const rows = card.body.elements.filter((element) => element.tag === 'div');
  assert.deepEqual(
    rows.map((element) => element.text.content).filter((content) => content.includes('⏱ 运行中会话')),
    ['**⏱ 运行中会话**（3）'],
    'the block carries exactly one title row with the live count',
  );
  const actions = buttons(card).map((button) => button.behaviors[0].value.action);
  assert.equal(actions.filter((action) => action === 'running').length, 1,
    'the block carries exactly one view-all entry button');
  assert.equal(actions.includes('running_refresh'), true, 'the refresh button stays');
  assert.equal(actions.some((action) => typeof action === 'string' && action.startsWith('use:')), false,
    'per-session switch buttons must not leak back into the menu card');
  assert.equal(actions.some((action) => typeof action === 'string' && action.startsWith('running_foreign:')), false,
    'cross-bot read-only buttons must not leak back into the menu card');
  const entry = buttons(card).find((button) => button.behaviors[0].value.action === 'running');
  assert.equal(entry.text.content, '查看全部（共 3 个）');
  // 逐行会话的 🟢/❓/🔒 图标也只属于列表卡，菜单卡保持短小。
  assert.equal(JSON.stringify(card).includes('🟢'), false);
  assert.equal(JSON.stringify(card).includes('🔒'), false);
  assert.equal(JSON.stringify(card).includes('❓'), false);
});

test('the menu running block renders an empty state without an entry button', () => {
  const card = JSON.parse(menuCard({ sessions: [], runningSessions: { sessions: [] } }));
  const actions = buttons(card).map((button) => button.behaviors[0].value.action);
  assert.equal(actions.includes('running'), false,
    'an empty block must not render the view-all entry');
  assert.equal(actions.includes('running_refresh'), true, 'the refresh button stays');
  assert.match(JSON.stringify(card), /\*\*⏱ 运行中会话\*\*（0）/u);
  assert.match(JSON.stringify(card), /暂无运行中的会话/u);
});

test('the menu running block degrades to a notice line while the overview is unavailable', () => {
  for (const overview of [{ sessions: [], unavailable: true }, null]) {
    const card = JSON.parse(menuCard({ sessions: [], runningSessions: overview }));
    const actions = buttons(card).map((button) => button.behaviors[0].value.action);
    assert.equal(actions.includes('running'), false, 'no entry while data cannot be read');
    assert.equal(actions.includes('running_refresh'), true, 'the refresh button stays for a retry');
    assert.match(JSON.stringify(card), /暂时读不到运行中会话/u);
  }
});

test('the menu omits the running block entirely when no provider is wired', () => {
  for (const ctx of [undefined, { sessions: [] }]) {
    const card = JSON.parse(menuCard(ctx));
    assert.equal(JSON.stringify(card).includes('⏱ 运行中会话'), false);
    assert.equal(buttons(card).some((button) => button.behaviors[0].value.action === 'running_refresh'), false);
  }
});

test('the menu running block counts only rows that carry a session id', () => {
  const card = JSON.parse(menuCard({
    sessions: [],
    runningSessions: { sessions: [runningSession('s-1'), { title: '没有 id 的行' }, null] },
  }));
  assert.match(JSON.stringify(card), /\*\*⏱ 运行中会话\*\*（1）/u);
  assert.match(JSON.stringify(card), /查看全部（共 1 个）/u);
});

// ── 运行中会话列表卡（总入口打开的独立卡片）────────────────────────────────

test('the running sessions card keeps per-page rows with use and foreign actions', () => {
  const sessions = [
    ...Array.from({ length: 8 }, (_, index) => runningSession(`s-${index + 1}`)),
    runningSession('s-9', { asking: true }),
    runningSession('s-10', { mine: false, botName: '别家机器人' }),
    runningSession('s-11', { mine: false, botName: null, channel: 'wecom' }),
    runningSession('s-12', { mine: false, botName: null, channel: null }),
  ];
  const first = JSON.parse(runningSessionsCard({ sessions }, { page: 0 }));
  assert.match(JSON.stringify(first), /第 1\/2 页 · 共 12 个/u);
  const firstRows = buttons(first)
    .filter((button) => /^use:|running_foreign:/.test(button.behaviors[0].value.action ?? ''));
  assert.equal(firstRows.length, RUNNING_SESSION_ROWS);
  assert.deepEqual(firstRows.map((button) => button.behaviors[0].value.action), [
    'use:s-1', 'use:s-2', 'use:s-3', 'use:s-4', 'use:s-5',
    'use:s-6', 'use:s-7', 'use:s-8', 'use:s-9',
    'running_foreign:别家机器人',
  ]);
  // 行内图标：本机器人运行 🟢 / 提问 ❓ / 跨机器人 🔒。
  assert.equal(firstRows[0].text.content.startsWith('🟢 '), true);
  assert.equal(firstRows[8].text.content.startsWith('❓ '), true);
  assert.equal(firstRows[9].text.content.startsWith('🔒 '), true);
  const firstNav = buttons(first)
    .filter((button) => /^running(:|$)/.test(button.behaviors[0].value.action ?? ''));
  assert.deepEqual(firstNav.map((button) => [button.text.content, button.behaviors[0].value.action]), [
    ['第一页', 'running:0'],
    ['下一页 ▶', 'running:1'],
  ]);

  const second = JSON.parse(runningSessionsCard({ sessions }, { page: 1 }));
  assert.match(JSON.stringify(second), /第 2\/2 页 · 共 12 个/u);
  const secondRows = buttons(second)
    .filter((button) => /^use:|running_foreign:/.test(button.behaviors[0].value.action ?? ''));
  assert.deepEqual(secondRows.map((button) => button.behaviors[0].value.action), [
    'running_foreign:企业微信', 'running_foreign:未知机器人',
  ]);
  // 机器人名取不到时回退渠道名，渠道名也取不到才显示「未知机器人」。
  assert.match(secondRows[0].text.content, /🔒 .*｜.*｜.*｜运行中/u);
  assert.match(secondRows[0].text.content, /企业微信/u);
  assert.match(secondRows[1].text.content, /未知机器人/u);
  const secondNav = buttons(second)
    .filter((button) => /^running(:|$)/.test(button.behaviors[0].value.action ?? ''));
  assert.deepEqual(secondNav.map((button) => [button.text.content, button.behaviors[0].value.action]), [
    ['◀ 上一页', 'running:0'],
    ['最后一页', 'running:1'],
  ]);
  // 越界页码钳制到最后一页，不渲染空页。
  const clamped = JSON.parse(runningSessionsCard({ sessions }, { page: 9 }));
  assert.match(JSON.stringify(clamped), /第 2\/2 页 · 共 12 个/u);
});

// 三态行标：提问 ❓提问中 / 正常 🟢运行中 / 异常 ⚠️异常·疑似超时。stale 判定
// 依据共享 helper（running 且 updatedAt 静默超过 10 分钟），归属/停止等既有
// 按钮行为不变。
test('running rows show the stale suspected-timeout state without losing their actions', () => {
  const longAgo = Date.now() - 30 * 60_000;
  const fresh = Date.now() - 60_000;
  // 真实数据源（runningSessionsFor）只产出 running=true 的行。
  const sessions = [
    runningSession('s-run', { running: true, updatedAt: fresh }),
    runningSession('s-stale', { running: true, updatedAt: longAgo }),
    runningSession('s-ask', { running: true, asking: true, updatedAt: longAgo }),
    runningSession('s-old-source', { running: true, updatedAt: null }),
  ];
  const card = JSON.parse(runningSessionsCard({ sessions }, { page: 0 }));
  const rows = buttons(card)
    .filter((button) => /^use:/.test(button.behaviors[0].value.action ?? ''));
  assert.equal(rows.length, 4);
  assert.equal(rows[0].text.content.startsWith('🟢 '), true, 'fresh activity keeps the running state');
  assert.match(rows[0].text.content, /运行中/u);
  assert.equal(rows[1].text.content.startsWith('⚠️ '), true, 'silent beyond the threshold turns stale');
  assert.match(rows[1].text.content, /⚠️ 异常·疑似超时/u);
  assert.equal(rows[2].text.content.startsWith('❓ '), true, 'asking wins even with an old updatedAt');
  assert.match(rows[2].text.content, /提问中/u);
  assert.equal(rows[3].text.content.startsWith('🟢 '), true, 'a missing updatedAt degrades to running');
  // 异常行的动作不变：仍是本机器人的 use: 绑定动作。
  assert.deepEqual(rows.map((button) => button.behaviors[0].value.action), [
    'use:s-run', 'use:s-stale', 'use:s-ask', 'use:s-old-source',
  ]);
});

test('the running sessions card degrades and stays empty without rows', () => {
  const unavailable = JSON.parse(runningSessionsCard({ sessions: [], unavailable: true }));
  assert.match(JSON.stringify(unavailable), /暂时读不到运行中会话/u);
  assert.equal(buttons(unavailable).some((button) => /^use:|running_foreign:/.test(button.behaviors[0].value.action ?? '')), false);

  const empty = JSON.parse(runningSessionsCard({ sessions: [] }));
  assert.match(JSON.stringify(empty), /暂无运行中的会话/u);
  // 头部与底部固定操作不随数据变化。
  assert.equal(JSON.parse(runningSessionsCard({ sessions: [runningSession('s-1')] })).header.title.content, '⏱ 运行中会话');
  for (const card of [unavailable, empty]) {
    const actions = buttons(card).map((button) => button.behaviors[0].value.action);
    assert.deepEqual(actions.slice(-2), ['running_refresh', 'back_to_menu']);
    assert.equal(buttons(card).some((button) => button.behaviors[0].value.action === 'running'), false);
  }
});

// ── 事件通知提问卡补字段（noticeFields）──────────────────────────────────
// 字段块与完成通知字段行同口径（harness-question.questionNoticeFieldsText 的
// 输出）：`工作区：…\n首条提示词：…` 两行置顶，后跟分隔线。

const NOTICE_FIELDS = '工作区：演示工作区（/code/www/demo）\n首条提示词：部署前先跑测试吗？';

test('事件通知提问卡：noticeFields 字段块与分隔线置顶', () => {
  const card = JSON.parse(questionCard({
    interactionId: 'i-notice', header: '部署确认', question: '继续部署吗？',
    options: [{ label: '继续' }, { label: '取消' }], index: 0, total: 1, noticeFields: NOTICE_FIELDS,
  }));
  const elements = card.body.elements;
  assert.match(elements[0].text.content, /^工作区：演示工作区（\/code\/www\/demo）\n首条提示词：部署前先跑测试吗？$/u);
  assert.equal(elements[0].text.tag, 'lark_md');
  assert.equal(elements[1].tag, 'hr', '字段块后必须紧跟分隔线');
  // 置顶：header、问题、选项按钮都排在字段块之后。
  assert.equal(elements[2].text.content, '部署确认');
  assert.equal(card.header.title.content, '❓ 请补充信息');
  // 既有元素一个不少：逐项按钮与自定义答案入口保持原样。
  assert.deepEqual(buttons(card).map((entry) => entry.behaviors[0].value.action), [
    'answer:i-notice:0:继续', 'answer:i-notice:0:取消', 'answerCustom:i-notice:0',
  ]);
});

test('事件通知回归对照：不带 noticeFields 的提问卡与改动前一致（仅前置两元素）', () => {
  const args = {
    interactionId: 'i-regression', header: '部署确认', question: '继续部署吗？',
    options: [{ label: '继续' }, { label: '取消' }], index: 0, total: 1,
  };
  const without = JSON.parse(questionCard(args));
  const withNotice = JSON.parse(questionCard({ ...args, noticeFields: NOTICE_FIELDS }));

  // 无上下文的卡一个元素都不多，也不出现任何字段行。
  assert.equal(JSON.stringify(without).includes('工作区：'), false, '不得出现工作区字段行');
  assert.equal(JSON.stringify(without).includes('首条提示词：'), false, '不得出现首条提示词字段行');
  // 字段块与分隔线是仅有的差异：其余元素逐个保持原样、顺序不变。
  assert.deepEqual(withNotice.body.elements.slice(2), without.body.elements);
  assert.equal(withNotice.body.elements[1].tag, 'hr');
  assert.deepEqual(withNotice.header, without.header);
});

test('已答回执卡：noticeFields 字段块仍在且置顶；无上下文时保持原样', () => {
  const withNotice = JSON.parse(answeredQuestionCard({
    interactionId: 'i-notice', header: '部署确认', question: '继续部署吗？',
    options: [{ label: '继续' }, { label: '取消' }], chosen: '继续', index: 0, total: 1,
    noticeFields: NOTICE_FIELDS,
  }));
  const elements = withNotice.body.elements;
  // 回答后整卡替换，字段块不得从卡上消失。
  assert.match(elements[0].text.content, /^工作区：演示工作区（\/code\/www\/demo）\n首条提示词：部署前先跑测试吗？$/u);
  assert.equal(elements[1].tag, 'hr');
  assert.equal(elements[2].text.content, '部署确认');
  assert.match(JSON.stringify(withNotice), /✅ 已选择：继续/u);
  assert.equal(withNotice.header.title.content, '✅ 已回答');

  const without = JSON.parse(answeredQuestionCard({
    interactionId: 'i-notice', header: '部署确认', question: '继续部署吗？',
    options: [{ label: '继续' }, { label: '取消' }], chosen: '继续', index: 0, total: 1,
  }));
  assert.equal(JSON.stringify(without).includes('工作区：'), false);
  assert.equal(JSON.stringify(without).includes('首条提示词：'), false);
});

test('the status card keeps its historical shape when no planning snapshot is passed', () => {
  const card = JSON.parse(statusCard({
    connected: true,
    workspace: '/work',
    preset: 'Preset Two',
    model: 'provider/model-two',
    sessionCount: 1,
  }));
  const contents = card.body.elements
    .map((element) => element.text?.content)
    .filter((value) => typeof value === 'string');
  assert.equal(contents.some((value) => value.includes('IM 规划状态')), false);
  assert.equal(card.body.elements.length, 7, 'five detail rows + separator + back button');
});

test('the status card renders the planning state as separate blocks, not one blob', () => {
  const card = JSON.parse(statusCard({
    connected: true,
    workspace: '/work',
    preset: 'Preset Two',
    model: 'provider/model-two',
    sessionCount: 1,
    planning: buildImPlanningStatus({
      now: 1_000_000,
      queued: 2,
      queuedPreview: '把首页也改成深色',
      running: true,
      runningSince: 940_000,
      runningTitle: '修复飞书卡片',
      questions: 1,
      deferred: 3,
    }),
  }));
  const contents = card.body.elements
    .map((element) => element.text?.content)
    .filter((value) => typeof value === 'string');
  assert.ok(contents.includes('**🧭 IM 规划状态：等回答**'), 'the phase row is emphasized');
  assert.ok(contents.includes('📥 排队消息：2 条'));
  assert.ok(contents.includes('下一条：把首页也改成深色'));
  assert.ok(contents.includes('▶️ 运行中任务：修复飞书卡片（已运行 1 分 0 秒）'));
  assert.ok(contents.includes('❓ 等待回答：1 个（提问 1 · 审批 0）'));
  assert.ok(contents.includes('📤 待推送结果：3 条'));
  // Every signal is its own element: a reader can scan them instead of parsing
  // one paragraph.
  assert.equal(contents.filter((value) => value.includes('IM 规划状态')).length, 1);
});

test('the status card renders the bound session state block only while a session is bound', () => {
  const bound = JSON.parse(statusCard({
    connected: true,
    workspace: '/work',
    preset: 'Preset Two',
    model: 'provider/model-two',
    sessionCount: 2,
    planning: buildImPlanningStatus({
      now: 1_000_000,
      running: true,
      runningSince: 940_000,
      // 静默 600_001ms > 阈值 600_000ms：真实走到 stale 分支并带已静默时长。
      runningUpdatedAt: 399_999,
      sessionId: 'session-card-bound',
    }),
  }));
  const boundContents = bound.body.elements
    .map((element) => element.text?.content)
    .filter((value) => typeof value === 'string');
  const stateIndex = boundContents.findIndex((value) => value.includes('当前会话状态'));
  assert.ok(stateIndex > 0, 'the bound session state block is rendered');
  assert.match(boundContents[stateIndex], /🖥 当前会话状态：异常·疑似超时（已静默 10 分 0 秒）/u);
  assert.ok(
    boundContents.findIndex((value) => value.includes('IM 规划状态')) < stateIndex
    && stateIndex < boundContents.findIndex((value) => value.includes('排队消息')),
    'the session state block sits between the phase block and the queued block',
  );

  const unbound = JSON.parse(statusCard({
    connected: true,
    workspace: '/work',
    preset: 'Preset Two',
    model: 'provider/model-two',
    sessionCount: 2,
    planning: buildImPlanningStatus({
      now: 1_000_000,
      running: true,
      runningSince: 940_000,
    }),
  }));
  const unboundContents = unbound.body.elements
    .map((element) => element.text?.content)
    .filter((value) => typeof value === 'string');
  assert.equal(unboundContents.some((value) => value.includes('当前会话状态')), false,
    'no bound session means no session state block');
});
