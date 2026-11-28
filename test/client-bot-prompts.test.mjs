import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import {
  PROMPTS_ENDPOINTS,
  PROMPTS_RPC_CHANNEL,
  BotPromptsPanel,
} from '../plugin-src/client/bot-prompts-panel.js';
import { IMSettingsTab } from '../plugin-src/client/index.js';
import { IM_DEFAULT_PROMPT_MAX_LENGTH, IM_DEFAULT_PROMPT_TEXT } from '../src/channels/shared/im-default-prompt.mjs';

const { act, create } = TestRenderer;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node?.children ?? node?.props?.children ?? '');
}

/**
 * 与 prompts.get 的返回同形：技能定义 + 三张工具卡（name/description/parameters）。
 * 故意不带 defaultPrompt：页面必须按产品默认值播种可编辑输入框，而不是留空
 * （见第一个用例的最后两条断言）。
 */
function promptsValue() {
  return {
    skill: {
      name: 'im-completion-summary',
      description: '会话完成写总结时，把一份 IM 专用显示的总结说明写成文件并调用 dsh_im_return_file 登记。',
      whenToUse: '当前会话由 dsh-im 机器人接入且本轮处于任务完成或收尾写总结时使用。',
      content: '# IM 完成总结投递（dsh-im 会话专用）\n\n## 执行步骤\n- 把总结说明写入 .md 文件。\n',
      source: 'runtime',
      invocation: { modelInvocable: true, userInvocable: false },
    },
    tools: [
      {
        name: 'dsh_im_return_file',
        description: 'Register a readable file for delivery through the current IM conversation.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: 'Absolute path, or a path relative to the current workspace.' },
          },
          required: ['path'],
        },
      },
      {
        name: 'dsh_im_group_history',
        description: 'Read the current IM group’s locally archived messages or list its files.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['messages', 'files'] },
            from: { type: 'string', description: 'Inclusive ISO 8601 timestamp with timezone.' },
            to: { type: 'string', description: 'Inclusive ISO 8601 timestamp with timezone.' },
            keyword: { type: 'string' },
            cursor: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: 'dsh_im_group_file',
        description: 'Obtain a session copy of one saved file from the current group.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { attachmentId: { type: 'string' } },
          required: ['attachmentId'],
        },
      },
    ],
  };
}

function stubWindow() {
  return {
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
  };
}

function toolCardOf(renderer, label) {
  return renderer.root.find((node) => node.type === 'section'
    && typeof node.props.className === 'string'
    && node.props.className.includes('dim-botPromptsTool')
    && node.props['aria-label'] === label);
}

function bodyRowsOf(card) {
  const tbody = card.find((node) => node.type === 'tbody');
  return tbody.findAll((node) => node.type === 'tr');
}

function requiredMarks(row) {
  return row.findAll((node) => node.type === 'span'
    && node.props.className === 'dim-botPromptsRequired');
}

function optionalMarks(row) {
  return row.findAll((node) => node.type === 'span'
    && node.props.className === 'dim-botPromptsOptional');
}

test('the ready panel renders the skill card, badges and all three tool cards', async (t) => {
  const calls = [];
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotPromptsPanel, {
      rpcCall: async (endpoint, payload, signal) => {
        calls.push({ endpoint, payload, aborted: signal?.aborted });
        return { ok: true, value: promptsValue() };
      },
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  assert.deepEqual(calls, [{ endpoint: PROMPTS_ENDPOINTS.get, payload: {}, aborted: false }]);

  const text = textOf(renderer.toJSON());
  // 技能卡：名称、徽标、描述、何时使用。
  assert.match(text, /im-completion-summary/);
  assert.match(text, /模型可调用/);
  assert.match(text, /界面隐藏/);
  assert.match(text, /来源/);
  assert.match(text, /runtime/);
  assert.match(text, /描述/);
  assert.match(text, /会话完成写总结时/);
  assert.match(text, /何时使用/);
  assert.match(text, /收尾写总结/);
  const badges = renderer.root.findAll((node) => node.type === 'span'
    && node.props.className === 'dim-botPromptsBadge');
  assert.equal(badges.length, 3, 'model-invocable, hidden-from-UI and source badges');

  // 正文用 pre 原样展示，不参与界面本地化改写。
  const pre = renderer.root.find((node) => node.type === 'pre'
    && node.props.className === 'dim-botPromptsContent');
  assert.equal(textOf(pre), promptsValue().skill.content);

  // 工具卡三张，顺序与 prompts.get 一致（用 aria-label 区别于无 aria-label 的
  // dim-botPromptsToolsSection 容器）。
  const toolCards = renderer.root.findAll((node) => node.type === 'section'
    && typeof node.props.className === 'string'
    && node.props.className.includes('dim-botPromptsTool')
    && typeof node.props['aria-label'] === 'string');
  assert.deepEqual(toolCards.map((node) => node.props['aria-label']),
    ['dsh_im_return_file', 'dsh_im_group_history', 'dsh_im_group_file']);
  assert.match(text, /模型可调用工具/);

  // 参数表：行数与必填标注。
  const returnRows = bodyRowsOf(toolCardOf(renderer, 'dsh_im_return_file'));
  assert.equal(returnRows.length, 1);
  assert.match(textOf(returnRows[0]), /path/);
  assert.equal(requiredMarks(returnRows[0]).length, 1, 'path is required');
  assert.match(textOf(requiredMarks(returnRows[0])[0]), /是/);

  const historyRows = bodyRowsOf(toolCardOf(renderer, 'dsh_im_group_history'));
  assert.equal(historyRows.length, 6, 'kind, from, to, keyword, cursor, limit');
  for (const row of historyRows) {
    assert.equal(requiredMarks(row).length, 0, 'no group-history parameter is required');
    assert.equal(optionalMarks(row).length, 1);
    assert.match(textOf(optionalMarks(row)[0]), /否/);
  }

  const fileRows = bodyRowsOf(toolCardOf(renderer, 'dsh_im_group_file'));
  assert.equal(fileRows.length, 1);
  assert.match(textOf(fileRows[0]), /attachmentId/);
  assert.equal(requiredMarks(fileRows[0]).length, 1, 'attachmentId is required');

  // 枚举参数显示可选值。
  assert.match(textOf(historyRows[0]), /messages \| files/);
  assert.match(text, /可选值/);

  // 新口径：技能卡与工具表住在第二个子页签「技能与工具」里，默认打开的是可编辑的
  // 「默认系统提示词」；两个面板都挂着，只把不活跃的那个标 hidden。
  const subTabs = renderer.root.findAll((node) => node.type === 'button'
    && node.props.role === 'tab');
  assert.deepEqual(subTabs.map((node) => textOf(node)), ['默认系统提示词', '技能与工具'],
    'the prompts view now has two sub-tabs in this order');
  const tabPanels = renderer.root.findAll((node) => node.props.role === 'tabpanel');
  assert.equal(tabPanels.length, 2, 'one panel per sub-tab');
  assert.equal(tabPanels[0].props.hidden, false, '默认系统提示词 is the sub-tab that opens first');
  assert.equal(tabPanels[1].props.hidden, true, '技能与工具 is the inactive second sub-tab');
  assert.equal(tabPanels[1].findAll((node) => node.type === 'section'
      && typeof node.props.className === 'string'
      && node.props.className.includes('dim-botPromptsSkill')).length, 1,
    'the skill card renders inside the skills-and-tools sub-tab');
  // 夹具不带 defaultPrompt：输入框按产品默认值播种，长度上限也用产品上限。
  const textarea = renderer.root.find((node) => node.type === 'textarea');
  assert.equal(textarea.props.value, IM_DEFAULT_PROMPT_TEXT,
    'a payload without defaultPrompt seeds the product default');
  assert.equal(textarea.props.maxLength, IM_DEFAULT_PROMPT_MAX_LENGTH,
    'a payload without defaultPrompt keeps the product bound');
});

test('a thrown read shows the error state and the retry recovers', async (t) => {
  let attempts = 0;
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotPromptsPanel, {
      rpcCall: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('boom');
        return { ok: true, value: promptsValue() };
      },
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  const alert = renderer.root.find((node) => node.props.role === 'alert');
  // 抛错时原始错误如实展示；固定的读者文案留给宿主的 ok:false 答案。
  assert.match(textOf(alert), /boom/);
  assert.doesNotMatch(textOf(alert), /bad-request/);
  const retry = renderer.root.find((node) => node.type === 'button' && textOf(node) === '重新读取');
  await act(async () => {
    retry.props.onClick();
    await flush();
  });
  assert.equal(attempts, 2);
  assert.match(textOf(renderer.toJSON()), /im-completion-summary/);
});

test('an ok:false answer shows the error state and the retry can recover', async (t) => {
  let attempts = 0;
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotPromptsPanel, {
      rpcCall: async () => {
        attempts += 1;
        return attempts === 1
          ? { ok: false, error: { code: 'bad-request', message: 'Invalid prompts request.' } }
          : { ok: true, value: promptsValue() };
      },
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  // 宿主错误码不直接外露，读者语言留在这一侧。
  assert.doesNotMatch(textOf(renderer.toJSON()), /bad-request/);
  assert.match(textOf(renderer.toJSON()), /无法读取提示词设置，请稍后重试。/);
  const retry = renderer.root.find((node) => node.type === 'button' && textOf(node) === '重新读取');
  await act(async () => {
    retry.props.onClick();
    await flush();
  });
  assert.equal(attempts, 2);
  assert.match(textOf(renderer.toJSON()), /dsh_im_return_file/);
});

test('the initial read keeps the loading state until the answer lands', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotPromptsPanel, {
      rpcCall: async () => gate.then(() => ({ ok: true, value: promptsValue() })),
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  assert.match(textOf(renderer.toJSON()), /正在读取提示词设置…/);
  const refresh = renderer.root.find((node) => node.type === 'button'
    && textOf(node) === '正在读取…');
  assert.equal(refresh.props.disabled, true, 'the refresh button is disabled while loading');

  await act(async () => {
    release();
    await flush();
  });
  assert.match(textOf(renderer.toJSON()), /im-completion-summary/);
  assert.doesNotMatch(textOf(renderer.toJSON()), /正在读取提示词设置…/);
});

test('an empty or malformed payload keeps the quiet unavailable state', async (t) => {
  for (const value of [{}, null]) {
    let renderer;
    await act(async () => {
      renderer = create(React.createElement(BotPromptsPanel, {
        rpcCall: async () => ({ ok: true, value }),
      }));
      await flush();
    });
    t.after(() => renderer.unmount());

    assert.match(textOf(renderer.toJSON()), /技能定义暂不可用。/);
    assert.equal(renderer.root.findAll((node) => node.type === 'section'
      && typeof node.props.className === 'string'
      && node.props.className.includes('dim-botPromptsTool')).length, 0,
    'no tool cards without data');
  }
});

test('the settings page wires the prompts tab to promptsRpcCall', async (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = stubWindow();
  const calls = [];
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(IMSettingsTab, {
      browserLocation: { href: 'http://localhost:9527/settings' },
      weixinRpcCall: async () => ({ ok: true, value: { revision: 1, bots: [] } }),
      botSessionsRpcCall: async () => ({ ok: true, value: { groups: [], sessionCount: 0 } }),
      updateRpcCall: async () => ({ ok: true, value: { runningVersion: '5.8.0', canInstall: false } }),
      promptsRpcCall: async (endpoint, payload) => {
        calls.push({ endpoint, payload });
        return { ok: true, value: promptsValue() };
      },
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const tabOf = (label) => renderer.root.findAll((node) => node.type === 'button'
    && textOf(node) === label)[0];
  const promptsTab = tabOf('提示词');
  assert.ok(promptsTab, 'the prompts tab is rendered as the fourth peer');
  assert.equal(promptsTab.props['aria-selected'], false);
  assert.deepEqual(calls, [], 'the prompts tab reads only when it becomes visible');

  await act(async () => {
    promptsTab.props.onClick();
    await flush();
  });
  assert.equal(tabOf('提示词').props['aria-selected'], true);
  assert.deepEqual(calls, [{ endpoint: PROMPTS_ENDPOINTS.get, payload: {} }]);
  const panel = renderer.root.find((node) => node.props.id === 'dim-im-view-panel-prompts');
  assert.equal(panel.props.role, 'tabpanel');
  assert.match(textOf(renderer.toJSON()), /im-completion-summary/);
  assert.match(textOf(renderer.toJSON()), /dsh_im_return_file/);
});

test('an unwired promptsRpcCall degrades to the error state instead of crashing', async (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = stubWindow();
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(IMSettingsTab, {
      browserLocation: { href: 'http://localhost:9527/settings' },
      weixinRpcCall: async () => ({ ok: true, value: { revision: 1, bots: [] } }),
      botSessionsRpcCall: async () => ({ ok: true, value: { groups: [], sessionCount: 0 } }),
      updateRpcCall: async () => ({ ok: true, value: { runningVersion: '5.8.0', canInstall: false } }),
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const tabOf = (label) => renderer.root.findAll((node) => node.type === 'button'
    && textOf(node) === label)[0];
  await act(async () => {
    tabOf('提示词').props.onClick();
    await flush();
  });
  const alert = renderer.root.find((node) => node.props.role === 'alert');
  assert.match(textOf(alert), /提示词设置暂不可用。/);
  const retry = renderer.root.find((node) => node.type === 'button' && textOf(node) === '重新读取');
  await act(async () => {
    retry.props.onClick();
    await flush();
  });
  assert.match(textOf(renderer.toJSON()), /提示词设置暂不可用。/, 'retrying without a wiring stays calm');
});

test('both sides declare the same prompts RPC channel', () => {
  assert.equal(PROMPTS_RPC_CHANNEL, '/dsh-im-prompts');
});
