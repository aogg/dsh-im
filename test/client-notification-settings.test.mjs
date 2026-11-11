import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import { en } from '../plugin-src/client/i18n.js';
import { RU } from '../plugin-src/client/i18n-ru.js';
import {
  HOST_REQUEST_REJECTED,
  NotificationSettingsPage,
  WorkspaceBindingSettingsPage,
  notificationErrorMessage,
  notificationEventsEnabled,
} from '../plugin-src/client/notification-settings.js';

const { act, create } = TestRenderer;

const STARTUP_LABEL = 'DSH 启动';
const STARTUP_HINT = 'DSH 宿主启动完成后通知（与工作区无关，按机器人勾选生效）';
const SHUTDOWN_LABEL = 'DSH 停止';
const SHUTDOWN_HINT = 'DSH 宿主收到停止信号（SIGTERM/SIGINT）时尽力补发通知';
const CRASH_LABEL = '异常退出';
const CRASH_HINT = '上次宿主未干净退出（疑似 kill/崩溃）时在下次启动补发通知';
// 超时阈值区块的说明与就地报错文案（多阈值 + 0/留空关闭的口径）。
const TIMEOUT_HINT = '回合运行超过设定阈值仍未结束时提醒（默认40分钟，可配置多个阈值，填 0 关闭；主/子会话可分别设置）';
const TIMEOUT_SECTION_HINT = '会话超时通知的阈值（分钟）；留空或填 0 表示不通知，多个阈值用逗号分隔（如 40,120,240）。';
const TIMEOUT_ERROR = '超时阈值需为 0–10080 的整数，最多 16 个；留空或填 0 表示不通知，多个阈值用逗号分隔（如 40,120,240）。';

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
    // 「通知事件」标题行的一键全选，随后是 7 个事件勾选。
    '全选通知事件',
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
        // 事件保存携带当前 all（这里缺省 false），防重置。
        all: false,
        targets: [],
        timeoutNotice: { main: [40], sub: [40] },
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

// ── 「全部工作区」开关（纯增量布尔字段 all）──────────────────────────────────

function allWorkspacesCheckbox(root) {
  return root.findAllByType('input')
    .find((entry) => entry.props.type === 'checkbox' && entry.props['aria-label'] === '全部工作区');
}

test('the all-workspaces checkbox saves all:true once, unchecking saves all:false', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: { config: { events: {}, workspaces: [], directories: [], targets: [] }, targets: [] },
      };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(WorkspaceBindingSettingsPage, {
      account: { botId: 'bot_all_workspaces_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 勾选行在「绑定工作区」区块内：标签 + 说明文案 + 未勾选。
  assert.ok(renderer.root.findAllByType('strong').some((entry) => textOf(entry) === '全部工作区'),
    '渲染「全部工作区」标签');
  assert.ok(renderer.root.findAllByType('small').map(textOf).some((hint) => hint.includes('ssh:// 远端')),
    '说明文案覆盖 ssh:// 远端与以后新建的工作区');
  let checkbox = allWorkspacesCheckbox(renderer.root);
  assert.ok(checkbox, '渲染「全部工作区」勾选');
  assert.equal(checkbox.props.checked, false);
  assert.equal(checkbox.props.disabled, false);

  // 勾选 → 一次 notification.set，payload 带 all:true。
  await act(async () => {
    checkbox.props.onChange({ target: { checked: true } });
    await flush();
  });
  const savedOn = calls.filter((call) => call.endpoint === 'notification.set');
  assert.equal(savedOn.length, 1, '勾选只发一次保存请求');
  assert.equal(savedOn[0].payload.config.all, true);
  checkbox = allWorkspacesCheckbox(renderer.root);
  assert.equal(checkbox.props.checked, true, '保存成功后勾选状态回写');
  assert.equal(checkbox.props.disabled, false);

  // all:true 时两个列表为空也不算「尚未绑定」：空态提示不再渲染。
  assert.deepEqual(
    renderer.root.findAllByType('p').map(textOf).filter((text) => text.includes('尚未绑定任何工作区')),
    [],
  );

  // all:true 时精确/文件夹列表仍可管理：加一个文件夹，保存继续携带 all:true。
  const input = renderer.root.findByProps({ spellCheck: false });
  await act(async () => {
    input.props.onChange({ target: { value: '/code/www/my' } });
    await flush();
  });
  await act(async () => {
    renderer.root.findByProps({ children: '添加文件夹' }).props.onClick();
    await flush();
  });
  const folderSave = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.deepEqual(folderSave.payload.config.directories, ['/code/www/my']);
  assert.equal(folderSave.payload.config.all, true, '加文件夹的保存不重置 all');

  // 取消勾选 → 一次 notification.set，payload 带 all:false。
  await act(async () => {
    allWorkspacesCheckbox(renderer.root).props.onChange({ target: { checked: false } });
    await flush();
  });
  const savedOff = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.equal(savedOff.payload.config.all, false);
  assert.equal(allWorkspacesCheckbox(renderer.root).props.checked, false);
  // all 关闭且列表还有一条文件夹：空态依旧不出现。
  assert.deepEqual(
    renderer.root.findAllByType('p').map(textOf).filter((text) => text.includes('尚未绑定任何工作区')),
    [],
  );

  // 移除文件夹后列表全空且 all 关闭：空态提示恢复。
  await act(async () => {
    renderer.root.findByProps({ children: '移除' }).props.onClick();
    await flush();
  });
  assert.deepEqual(
    renderer.root.findAllByType('p').map(textOf).filter((text) => text.includes('尚未绑定任何工作区')),
    ['尚未绑定任何工作区；未绑定时不会发送通知。'],
  );
});

test('an event save keeps the configured all switch instead of resetting it', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return { ok: true, value: { config: { events: {}, all: true, targets: [] }, targets: [] } };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_keep_all_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 勾事件触发的保存：all 随文档提交且保持 true，不被重置。
  await act(async () => {
    eventCheckboxes(renderer.root).find((entry) => entry.props['aria-label'] === '任务完成')
      .props.onChange({ target: { checked: true } });
    await flush();
  });
  const saved = calls.find((call) => call.endpoint === 'notification.set');
  assert.equal(saved.payload.config.events.completed, true);
  assert.equal(saved.payload.config.all, true, '勾事件的保存携带当前 all');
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

// ── 超时时长区块（timeoutNotice 主/子会话多条阈值输入）──────────────────────

function timeoutInputs(root) {
  return root.findAllByType('input').filter((entry) => entry.props.type !== 'checkbox');
}

function saveTimeoutButton(root) {
  return root.findByProps({ children: '保存超时时长' });
}

test('the timeout minutes block echoes stored values and saves timeoutNotice in the payload', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: { config: { events: { timeout: true }, workspaces: ['/code/www/demo'], directories: [], targets: [] }, targets: [] },
      };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_timeout_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 事件勾选里有「会话超时」；区块标题与说明文案（可多条阈值 + 0 关闭）就位。
  assert.ok(eventCheckboxes(renderer.root).some((entry) => entry.props['aria-label'] === '会话超时'),
    'EVENT_OPTIONS 里有 timeout 勾选项');
  assert.ok(renderer.root.findAllByType('strong').some((entry) => textOf(entry) === '超时时长'),
    '渲染「超时时长」区块');
  assert.ok(renderer.root.findAllByType('small').map(textOf).includes(TIMEOUT_HINT),
    'EVENT_OPTIONS 的超时提示说明可配置多个阈值、填 0 关闭');
  assert.ok(renderer.root.findAllByType('p').map(textOf).includes(TIMEOUT_SECTION_HINT),
    '区块说明写明多条阈值用逗号分隔、留空或 0 不通知');
  assert.ok(renderer.root.findAllByType('span').map(textOf).includes('主会话超时分钟'));
  assert.ok(renderer.root.findAllByType('span').map(textOf).includes('子会话超时分钟'));

  // 配置没有 timeoutNotice 字段：两个输入回显默认 40/40。
  const inputs = timeoutInputs(renderer.root);
  assert.deepEqual(inputs.map((entry) => entry.props.value), ['40', '40']);

  // 合法输入随保存 payload 提交；单值也提交成数组。
  await act(async () => {
    inputs[0].props.onChange({ target: { value: '55' } });
    inputs[1].props.onChange({ target: { value: '10080' } });
    await flush();
  });
  await act(async () => {
    saveTimeoutButton(renderer.root).props.onClick();
    await flush();
  });
  const saved = calls.find((call) => call.endpoint === 'notification.set');
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [55], sub: [10_080] });
  assert.equal(saved.payload.config.events.timeout, true);
  assert.deepEqual(saved.payload.config.workspaces, ['/code/www/demo']);
  const feedback = renderer.root.findByProps({ role: 'status' });
  assert.equal(textOf(feedback), '已保存');
  assert.equal(feedback.props['data-tone'], 'success');

  // 保存成功后草稿跟随已生效值。
  const after = timeoutInputs(renderer.root);
  assert.deepEqual(after.map((entry) => entry.props.value), ['55', '10080']);

  // 两侧都清空 = 该类型不通知：提交空数组，而不是回落到默认 40。
  await act(async () => {
    after[0].props.onChange({ target: { value: '   ' } });
    after[1].props.onChange({ target: { value: '' } });
    await flush();
  });
  await act(async () => {
    saveTimeoutButton(renderer.root).props.onClick();
    await flush();
  });
  const blankSave = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.deepEqual(blankSave.payload.config.timeoutNotice, { main: [], sub: [] },
    '留空 = 不通知：提交空数组');
  // 空数组回显空串。
  assert.deepEqual(timeoutInputs(renderer.root).map((entry) => entry.props.value), ['', '']);
});

test('the timeout inputs accept several separators, drop zeros, and echo an array as a comma list', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { timeout: true }, timeoutNotice: { main: [40, 120, 240], sub: [] } },
          targets: [],
        },
      };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_timeout_multi_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 数组回显成逗号列表；空数组回显空串（= 该类型已关闭）。
  assert.deepEqual(timeoutInputs(renderer.root).map((entry) => entry.props.value),
    ['40,120,240', '']);

  // 中文逗号 / 顿号 / 英文逗号混用，0 丢弃，结果去重升序。
  await act(async () => {
    timeoutInputs(renderer.root)[0].props.onChange({ target: { value: '240， 40、0,120' } });
    await flush();
  });
  await act(async () => {
    saveTimeoutButton(renderer.root).props.onClick();
    await flush();
  });
  let saved = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [40, 120, 240], sub: [] },
    '多分隔符解析 + 0 丢弃 + 去重升序');
  // 保存后草稿跟随归一化结果回显，而不是原始输入。
  assert.deepEqual(timeoutInputs(renderer.root).map((entry) => entry.props.value),
    ['40,120,240', '']);

  // 空白作分隔符 + 重复项：'30 30' → [30]。
  await act(async () => {
    timeoutInputs(renderer.root)[1].props.onChange({ target: { value: '30 30' } });
    await flush();
  });
  await act(async () => {
    saveTimeoutButton(renderer.root).props.onClick();
    await flush();
  });
  saved = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [40, 120, 240], sub: [30] },
    '空格分隔 + 重复项去重');
  assert.deepEqual(timeoutInputs(renderer.root).map((entry) => entry.props.value),
    ['40,120,240', '30']);
});

test('invalid timeout minutes report inline and never submit', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return { ok: true, value: { config: { events: {} }, targets: [] } };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_bad_timeout_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });
  // 0 与 '4 0'（= 4 + 0）现在是合法的「不通知 / 丢弃」，只剩真正非法的输入。
  const tooMany = Array.from({ length: 17 }, (_, index) => String(index + 1)).join(',');
  const inputs = timeoutInputs(renderer.root);
  for (const bad of ['abc', '-5', '10081', '1.5', '１００', tooMany]) {
    await act(async () => {
      inputs[0].props.onChange({ target: { value: bad } });
      await flush();
    });
    await act(async () => {
      saveTimeoutButton(renderer.root).props.onClick();
      await flush();
    });
    const error = renderer.root.findByProps({ role: 'alert' });
    assert.equal(textOf(error), TIMEOUT_ERROR, `非法输入 ${bad} 就地报错`);
    assert.equal(error.props['data-tone'], 'error');
    assert.equal(calls.filter((call) => call.endpoint === 'notification.set').length, 0,
      `非法输入 ${bad} 不触发保存`);
  }

  // 「0 / 空格 / 空串」不是非法输入：它们合法地落到空数组（不通知）。
  await act(async () => {
    inputs[0].props.onChange({ target: { value: '0' } });
    await flush();
  });
  await act(async () => {
    saveTimeoutButton(renderer.root).props.onClick();
    await flush();
  });
  const saved = calls.filter((call) => call.endpoint === 'notification.set');
  assert.equal(saved.length, 1, '填 0 合法并提交');
  assert.deepEqual(saved[0].payload.config.timeoutNotice, { main: [], sub: [40] });
});

test('event and target saves carry the current timeoutNotice instead of resetting it', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: {
            events: { completed: true },
            workspaces: [],
            directories: [],
            targets: ['tgt_one'],
            timeoutNotice: { main: [70], sub: [35] },
          },
          targets: [{ targetId: 'tgt_one', name: '值班群', kind: 'group' }],
        },
      };
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_keep_timeout_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 勾选事件触发的保存：携带当前 timeoutNotice（防重置）。
  await act(async () => {
    eventCheckboxes(renderer.root).find((entry) => entry.props['aria-label'] === '任务完成')
      .props.onChange({ target: { checked: false } });
    await flush();
  });
  let saved = calls.find((call) => call.endpoint === 'notification.set');
  assert.equal(saved.payload.config.events.completed, false);
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [70], sub: [35] }, '勾选保存携带当前阈值');

  // 接收目标触发的保存：同样携带当前 timeoutNotice。
  await act(async () => {
    renderer.root.findAllByType('input')
      .find((entry) => entry.props['aria-label'] === 'tgt_one')
      .props.onChange({ target: { checked: false } });
    await flush();
  });
  saved = calls.filter((call) => call.endpoint === 'notification.set').at(-1);
  assert.deepEqual(saved.payload.config.targets, []);
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [70], sub: [35] }, '目标保存携带当前阈值');
});

test('the workspace binding tab also carries timeoutNotice in its saves', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: {
            events: {},
            workspaces: [],
            directories: ['/code/www'],
            targets: [],
            // 旧 number 形状的存量文档：读回成数组，并随绑定保存按数组写回。
            timeoutNotice: { main: 70, sub: 35 },
          },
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
      account: { botId: 'bot_binding_timeout_ui' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });
  const input = renderer.root.findByProps({ spellCheck: false });
  await act(async () => {
    input.props.onChange({ target: { value: '/code/www/my' } });
    await flush();
  });
  await act(async () => {
    renderer.root.findByProps({ children: '添加文件夹' }).props.onClick();
    await flush();
  });
  const saved = calls.find((call) => call.endpoint === 'notification.set');
  assert.deepEqual(saved.payload.config.directories, ['/code/www', '/code/www/my']);
  // 旧的 number 阈值随文档提交时转身为数组，而不是丢字段让存储层重置。
  assert.deepEqual(saved.payload.config.timeoutNotice, { main: [70], sub: [35] });
});

// 宿主没有事件通知接口时（例如装上的宿主是不含该功能的上游版本，或设置页与宿主
// 版本不一致），宿主只回一句英文 bad-request；页面必须换成能照着做的中文提示，
// 不能把英文原文摊给用户，并且「重新读取」按钮保留。
test('missing host endpoint shows an actionable Chinese message instead of the raw English one', async (t) => {
  const rpcCall = async (endpoint) => {
    if (endpoint === 'notification.get') {
      return { ok: false, error: { code: 'bad-request', message: 'Invalid delivery request.', details: {} } };
    }
    return { ok: true, value: [] };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_e6587e698c9a42839407ec7fdcb55dd7' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  const alert = renderer.root.findByProps({ role: 'alert' });
  const message = textOf(alert.findByType('p'));
  assert.equal(message, HOST_REQUEST_REJECTED);
  assert.doesNotMatch(message, /Invalid delivery request/u, '不把宿主英文原文透传给用户');
  assert.match(message, /重启 DSH/u, '告诉用户更新/重启后再试');
  const labels = renderer.root.findAllByType('button').map((entry) => textOf(entry));
  assert.ok(labels.includes('重新读取'), '仍保留重新读取入口');
});

test('a host that explains the rejection in Chinese is shown verbatim', async (t) => {
  const hostMessage = '当前运行的 DSH-IM 宿主没有提供「notification.get」接口：设置页与宿主版本可能不一致。';
  const rpcCall = async (endpoint) => (endpoint === 'notification.get'
    ? { ok: false, error: { code: 'bad-request', message: hostMessage, details: {} } }
    : { ok: true, value: [] });
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_one' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });
  assert.equal(textOf(renderer.root.findByProps({ role: 'alert' }).findByType('p')), hostMessage);
  assert.equal(notificationErrorMessage({ code: 'bad-request', message: hostMessage }, '兜底'), hostMessage);
});

test('a save rejected with the raw English bad-request also lands as Chinese feedback', async (t) => {
  const rpcCall = async (endpoint) => {
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { completed: true, failed: false, question: false, startup: false, shutdown: false, crash: false, timeout: false } },
          targets: [],
        },
      };
    }
    if (endpoint === 'notification.set') {
      return { ok: false, error: { code: 'bad-request', message: 'Invalid delivery request.', details: {} } };
    }
    return { ok: true, value: [] };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_one' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  const checkbox = eventCheckboxes(renderer.root)
    .find((entry) => entry.props['aria-label'] === '异常结束');
  await act(async () => {
    checkbox.props.onChange({ target: { checked: true } });
    await flush();
  });
  const feedback = renderer.root.findByProps({ className: 'dim-targetFeedback' });
  assert.equal(textOf(feedback), HOST_REQUEST_REJECTED);
  assert.equal(feedback.props['data-tone'], 'error');
});

// ── 一键全选（通知事件 / 接收目标两排）────────────────────────────────────────

function selectAll(root, label) {
  return root.findAllByType('input')
    .find((entry) => entry.props.type === 'checkbox' && entry.props['aria-label'] === label);
}

test('one click checks every notification event through a single save, a second click clears them', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { completed: true }, targets: [] },
          targets: [],
        },
      };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_select_all_events' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 只开了一个事件：全选控件是 indeterminate（部分选中），本身不算勾上。
  let all = selectAll(renderer.root, '全选通知事件');
  assert.equal(all.props.checked, false);
  assert.equal(all.props['data-mixed'], 'true');
  assert.ok(textOf(renderer.root.findByProps({ className: 'dim-targetSelectAll' })).includes('全选'));

  const setsBefore = calls.filter((call) => call.endpoint === 'notification.set').length;
  await act(async () => {
    all.props.onChange({ target: { checked: true } });
    await flush();
  });
  // 一次 notification.set，不是 7 次。
  const saved = calls.filter((call) => call.endpoint === 'notification.set');
  assert.equal(saved.length - setsBefore, 1, '一键全选只发一次保存请求');
  assert.deepEqual(saved.at(-1).payload.config.events, {
    completed: true, failed: true, question: true, timeout: true,
    startup: true, shutdown: true, crash: true,
  });
  // 保存后的回显：全选控件勾上、不再 indeterminate，7 个事件也全部勾上。
  all = selectAll(renderer.root, '全选通知事件');
  assert.equal(all.props.checked, true);
  assert.equal(all.props['data-mixed'], 'false');
  assert.deepEqual(
    eventCheckboxes(renderer.root)
      .filter((entry) => entry.props['aria-label'] !== '全选通知事件')
      .map((entry) => entry.props.checked),
    [true, true, true, true, true, true, true],
  );

  // 再点一次 = 取消全选（全清）。
  await act(async () => {
    all.props.onChange({ target: { checked: false } });
    await flush();
  });
  assert.deepEqual(calls.filter((call) => call.endpoint === 'notification.set').at(-1)
    .payload.config.events, {
    completed: false, failed: false, question: false, timeout: false,
    startup: false, shutdown: false, crash: false,
  });
  assert.equal(selectAll(renderer.root, '全选通知事件').props.checked, false);
  assert.equal(
    eventCheckboxes(renderer.root)
      .filter((entry) => entry.props['aria-label'] !== '全选通知事件')
      .every((entry) => entry.props.checked === false),
    true,
  );
});

test('the recipients row checks and clears every delivery target with one save', async (t) => {
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { completed: true }, targets: ['tgt_one'] },
          targets: [
            { targetId: 'tgt_one', name: '值班群', kind: 'group' },
            { targetId: 'tgt_two', name: '机器人本体', kind: 'user' },
          ],
        },
      };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_select_all_targets' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  let all = selectAll(renderer.root, '全选接收目标');
  assert.equal(all.props.checked, false);
  assert.equal(all.props['data-mixed'], 'true', '只勾了一个目标时是部分选中');

  await act(async () => {
    all.props.onChange({ target: { checked: true } });
    await flush();
  });
  const savedOn = calls.filter((call) => call.endpoint === 'notification.set');
  assert.equal(savedOn.length, 1, '一键全选只发一次保存请求');
  assert.deepEqual(savedOn[0].payload.config.targets, ['tgt_one', 'tgt_two']);
  // 勾选保存不变：事件与超时阈值一起提交，不被全选顺手改掉。
  assert.deepEqual(savedOn[0].payload.config.events, {
    completed: true, failed: false, question: false, timeout: false,
    startup: false, shutdown: false, crash: false,
  });
  assert.deepEqual(savedOn[0].payload.config.timeoutNotice, { main: [40], sub: [40] });
  all = selectAll(renderer.root, '全选接收目标');
  assert.equal(all.props.checked, true);
  assert.equal(all.props['data-mixed'], 'false');

  // 再点一次 = 全清，一次请求。
  await act(async () => {
    all.props.onChange({ target: { checked: false } });
    await flush();
  });
  const savedOff = calls.filter((call) => call.endpoint === 'notification.set');
  assert.equal(savedOff.length, 2);
  assert.deepEqual(savedOff[1].payload.config.targets, []);
  assert.equal(selectAll(renderer.root, '全选接收目标').props.checked, false);
});

test('the recipients select-all is absent when the bot has no delivery target', async (t) => {
  const rpcCall = async (endpoint) => {
    if (endpoint === 'notification.get') {
      return { ok: true, value: { config: { events: {} }, targets: [] } };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_no_targets' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  // 事件那一排永远有 7 项，全选照常渲染；接收目标是空的，不渲染无意义的全选。
  assert.ok(selectAll(renderer.root, '全选通知事件'));
  assert.equal(selectAll(renderer.root, '全选接收目标'), undefined);
  assert.deepEqual(
    renderer.root.findAllByType('p').map(textOf).filter((text) => text.includes('还没有投递目标')),
    ['还没有投递目标；通知会自动发给「机器人本体」（该机器人的第一个私聊会话），也可以在「投递设置」里新建目标。'],
  );
});

test('both select-all switches are disabled while a save is still in flight', async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let firstSet = true;
  const calls = [];
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === 'notification.get') {
      return {
        ok: true,
        value: {
          config: { events: { completed: true }, targets: ['tgt_one'] },
          targets: [
            { targetId: 'tgt_one', name: '值班群', kind: 'group' },
            { targetId: 'tgt_two', name: '机器人本体', kind: 'user' },
          ],
        },
      };
    }
    if (endpoint === 'workspace.list') return { ok: true, value: [] };
    if (endpoint === 'notification.set' && firstSet) {
      firstSet = false;
      await pending;
    }
    return { ok: true, value: {} };
  };
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(NotificationSettingsPage, {
      account: { botId: 'bot_saving_disabled' },
      rpcCall,
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
  });

  await act(async () => {
    selectAll(renderer.root, '全选通知事件').props.onChange({ target: { checked: true } });
    await flush();
  });
  // 保存未落地：两排全选开关和所有单勾都禁用，避免重复提交。
  assert.equal(selectAll(renderer.root, '全选通知事件').props.disabled, true);
  assert.equal(selectAll(renderer.root, '全选接收目标').props.disabled, true);
  assert.ok(eventCheckboxes(renderer.root).every((entry) => entry.props.disabled === true));

  await act(async () => {
    release();
    await flush();
  });
  assert.equal(selectAll(renderer.root, '全选通知事件').props.disabled, false);
  assert.equal(selectAll(renderer.root, '全选接收目标').props.disabled, false);
});

test('the select-all and bot-self strings exist in the English and Russian dictionaries', () => {
  assert.equal(en['全选通知事件'], 'Select all notification events');
  assert.equal(RU['全选通知事件'], 'Выбрать все события уведомлений');
  assert.equal(en['全选接收目标'], 'Select all recipients');
  assert.equal(RU['全选接收目标'], 'Выбрать всех получателей');
  assert.equal(en['机器人本体'], 'Bot itself');
  assert.equal(RU['机器人本体'], 'Сам бот');
  assert.equal(en['发给第一个和你私聊的用户'], 'Sent to the first user who messaged this bot privately');
  assert.equal(
    RU['发给第一个和你私聊的用户'],
    'Отправляется первому пользователю, который написал боту в личные сообщения',
  );
  // 全选按钮本身的文字复用既有词条。
  assert.equal(en['全选'], 'Select all');
  // 「全部工作区」开关的两个新增词条。
  assert.equal(en['全部工作区'], 'All workspaces');
  assert.equal(RU['全部工作区'], 'Все рабочие области');
  assert.equal(
    en['绑定全部工作区：所有工作区（含以后新建的与 ssh:// 远端）都发通知，IM 里也可切换到任意工作区。'],
    'Bind every workspace: notifications cover all workspaces (including ssh:// remotes and ones created later), and the bot can switch to any workspace in IM.',
  );
  assert.equal(
    RU['绑定全部工作区：所有工作区（含以后新建的与 ssh:// 远端）都发通知，IM 里也可切换到任意工作区。'],
    'Привязать все рабочие области: уведомления охватывают все области (включая ssh://-удалённые и созданные позже), и в IM бот может переключаться на любую из них.',
  );
});
