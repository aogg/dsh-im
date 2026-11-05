import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import { en } from '../plugin-src/client/i18n.js';
import { RU } from '../plugin-src/client/i18n-ru.js';
import {
  NotificationSettingsPage,
  WorkspaceBindingSettingsPage,
  notificationEventsEnabled,
} from '../plugin-src/client/notification-settings.js';

const { act, create } = TestRenderer;

const STARTUP_LABEL = 'DSH 启动';
const STARTUP_HINT = 'DSH 宿主启动完成后通知（与工作区无关，按机器人勾选生效）';
const SHUTDOWN_LABEL = 'DSH 停止';
const SHUTDOWN_HINT = 'DSH 宿主收到停止信号（SIGTERM/SIGINT）时尽力补发通知';
const CRASH_LABEL = '异常退出';
const CRASH_HINT = '上次宿主未干净退出（疑似 kill/崩溃）时在下次启动补发通知';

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
      return { ok: true, value: { config: { events: { completed: true, failed: false, question: false, startup: true, shutdown: true, crash: true } }, targets: [] } };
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
    '任务完成', '异常结束', '交互提问', '会话超时', 'DSH 启动', 'DSH 停止', '异常退出',
  ]);
  const states = Object.fromEntries(checkboxes.map((entry) => [
    entry.props['aria-label'], entry.props.checked,
  ]));
  assert.equal(states['任务完成'], true, '已保存的 completed 勾选被回显');
  assert.equal(states['DSH 启动'], true, '已保存的 startup 勾选被回显');
  assert.equal(states['DSH 停止'], true, '宿主级 shutdown 勾选被回显');
  assert.equal(states['异常退出'], true, '宿主级 crash 勾选被回显');
  const hints = renderer.root.findAllByType('small').map((entry) => textOf(entry));
  assert.ok(
    hints.includes(STARTUP_HINT),
    'DSH 启动勾选旁渲染工作区无关的说明文案',
  );
  assert.ok(
    hints.includes(SHUTDOWN_HINT),
    'DSH 停止勾选旁渲染停止信号说明文案',
  );
  assert.ok(
    hints.includes(CRASH_HINT),
    '异常退出勾选旁渲染崩溃对账说明文案',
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
        events: {
          completed: true, failed: false, question: false, timeout: false,
          startup: true, shutdown: true, crash: true,
        },
        workspaces: [],
        directories: [],
        targets: [],
        timeoutNotice: { main: 40, sub: 40 },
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

test('a backend config missing the shutdown and crash keys renders them unchecked until the store normalizes', async (t) => {
  // 存量配置缺键时宿主端 store 会补齐 true；这里验证 UI 对缺键的直读行为是
  // 「缺即未勾选」，不会替后端猜一个值。
  const rpcCall = async (endpoint) => {
    if (endpoint === 'notification.get') {
      return { ok: true, value: { config: { events: { completed: true } }, targets: [] } };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_legacy_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });
  const states = Object.fromEntries(eventCheckboxes(renderer.root).map((entry) => [
    entry.props['aria-label'], entry.props.checked,
  ]));
  assert.equal(states['DSH 停止'], false);
  assert.equal(states['异常退出'], false);
});

test('the workspace binding tab accepts ssh:// folder entries', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { completed: true }, workspaces: [], directories: ['/code/www'], targets: [] },
          targets: [],
        },
      };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(WorkspaceBindingSettingsPage, {
      account: { botId: 'bot_ssh_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });
  const input = renderer.root.findByProps({ spellCheck: false });
  await act(async () => {
    input.props.onChange({ target: { value: 'ssh://win/D:/code/www' } });
    await flush();
  });
  await act(async () => {
    renderer.root.findByProps({ children: '添加文件夹' }).props.onClick();
    await flush();
  });
  const saved = calls.find((call) => call.endpoint === 'notification.set');
  assert.deepEqual(saved.payload.config.directories, ['/code/www', 'ssh://win/D:/code/www']);
  // 相对路径依旧被 UI 拦下，不发保存请求。
  const before = calls.filter((call) => call.endpoint === 'notification.set').length;
  await act(async () => {
    input.props.onChange({ target: { value: 'relative/path' } });
    await flush();
  });
  await act(async () => {
    renderer.root.findByProps({ children: '添加文件夹' }).props.onClick();
    await flush();
  });
  assert.equal(calls.filter((call) => call.endpoint === 'notification.set').length, before,
    '相对路径不触发保存');
});

test('startup option strings exist in both the English and Russian dictionaries', () => {
  // i18n.js（英文）与 i18n-ru.js（俄文）键集一致性已由 client-i18n-ru.test.mjs
  // 全量兜底；这里钉住本次新增的键在两份字典中都已存在且译文就位。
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
  assert.equal(en[SHUTDOWN_LABEL], 'DSH shutdown');
  assert.equal(RU[SHUTDOWN_LABEL], 'Остановка DSH');
  assert.equal(
    en[SHUTDOWN_HINT],
    'Best-effort notice when the DSH host receives a stop signal (SIGTERM/SIGINT)',
  );
  assert.equal(
    RU[SHUTDOWN_HINT],
    'Уведомление по мере возможности, когда хост DSH получает сигнал остановки (SIGTERM/SIGINT)',
  );
  assert.equal(en[CRASH_LABEL], 'Abnormal exit');
  assert.equal(RU[CRASH_LABEL], 'Аварийное завершение');
  assert.equal(
    en[CRASH_HINT],
    'Sent at the next startup when the previous host exited without a clean stop (suspected kill or crash)',
  );
  assert.equal(
    RU[CRASH_HINT],
    'Отправляется при следующем запуске, если прошлый хост завершился без чистой остановки (похоже на kill или сбой)',
  );
  assert.equal(notificationEventsEnabled({ startup: true }), true);
  assert.equal(notificationEventsEnabled({ startup: false }), false);
  assert.equal(notificationEventsEnabled({ shutdown: true }), true);
  assert.equal(notificationEventsEnabled({ crash: true }), true);
});
