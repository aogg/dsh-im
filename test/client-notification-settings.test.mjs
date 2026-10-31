import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import { en } from '../plugin-src/client/i18n.js';
import { RU } from '../plugin-src/client/i18n-ru.js';
import {
  NotificationSettingsPage,
  notificationEventsEnabled,
} from '../plugin-src/client/notification-settings.js';

const { act, create } = TestRenderer;

const STARTUP_LABEL = 'DSH 启动';
const STARTUP_HINT = 'DSH 宿主启动完成后通知（与工作区无关，按机器人勾选生效）';

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node?.props?.children ?? '');
}

function eventCheckboxes(root) {
  return root.findAllByType('input').filter((entry) => entry.props.type === 'checkbox'
    && typeof entry.props['aria-label'] === 'string');
}

test('event notification tab renders the DSH startup checkbox and saves it additively', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return { ok: true, value: { config: { events: { completed: true } }, targets: [] } };
    }
    // workspace.list 失败只影响「绑定工作区」页签的数据，不影响事件勾选。
    if (endpoint === 'workspace.list') throw new Error('workspace.list unavailable');
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_startup_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  const checkboxes = eventCheckboxes(renderer.root);
  assert.deepEqual(checkboxes.map((entry) => entry.props['aria-label']), [
    '任务完成', '异常结束', '交互提问', 'DSH 启动',
  ]);
  const states = Object.fromEntries(checkboxes.map((entry) => [
    entry.props['aria-label'], entry.props.checked,
  ]));
  assert.equal(states['任务完成'], true, '已保存的 completed 勾选被回显');
  assert.equal(states['DSH 启动'], false, '默认未勾选 DSH 启动');
  const hints = renderer.root.findAllByType('small').map((entry) => textOf(entry));
  assert.ok(
    hints.includes(STARTUP_HINT),
    'DSH 启动勾选旁渲染工作区无关的说明文案',
  );

  await act(async () => {
    checkboxes.find((entry) => entry.props['aria-label'] === STARTUP_LABEL)
      .props.onChange({ target: { checked: true } });
    await flush();
  });
  assert.deepEqual(calls.find((call) => call.endpoint === 'notification.set'), {
    endpoint: 'notification.set',
    payload: {
      botId: 'bot_startup_ui',
      config: {
        events: { completed: true, failed: false, question: false, startup: true },
        workspaces: [],
        directories: [],
        targets: [],
      },
    },
  });
  const saved = eventCheckboxes(renderer.root)
    .find((entry) => entry.props['aria-label'] === STARTUP_LABEL);
  assert.equal(saved.props.checked, true);
  assert.equal(saved.props.disabled, false, '保存完成后勾选恢复可点');
  const feedback = renderer.root.findByProps({ className: 'dim-targetFeedback' });
  assert.equal(textOf(feedback), '已保存');
  assert.equal(feedback.props['data-tone'], 'success');
});

test('startup option strings exist in both the English and Russian dictionaries', () => {
  // i18n.js（英文）与 i18n-ru.js（俄文）键集一致性已由 client-i18n-ru.test.mjs
  // 全量兜底；这里钉住本次新增的两个键在两份字典中都已存在且译文就位。
  assert.equal(en[STARTUP_LABEL], 'DSH startup');
  assert.equal(RU[STARTUP_LABEL], 'Запуск DSH');
  assert.equal(
    en[STARTUP_HINT],
    'Notify after the DSH host finishes starting (workspace-independent; applies per bot)',
  );
  assert.equal(
    RU[STARTUP_HINT],
    'Уведомлять после запуска хоста DSH (не зависит от рабочих областей; действует по отметке бота)',
  );
  assert.equal(notificationEventsEnabled({ startup: true }), true);
  assert.equal(notificationEventsEnabled({ startup: false }), false);
});
