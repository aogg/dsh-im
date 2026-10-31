import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import {
  BOT_SESSIONS_ENDPOINTS,
  BotSessionsPanel,
} from '../plugin-src/client/bot-sessions-panel.js';
import { IMSettingsTab } from '../plugin-src/client/index.js';

const { act, create } = TestRenderer;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node?.children ?? node?.props?.children ?? '');
}

function groupsValue() {
  return {
    groups: [
      {
        workspaceId: 'w1',
        title: '报表',
        path: '/code/reports',
        sessions: [
          {
            sessionId: 's1', channel: 'weixin', title: '整理周报', updatedAt: 1_700_000_000_000, running: true,
          },
        ],
      },
      {
        workspaceId: null,
        title: null,
        path: null,
        sessions: [
          {
            sessionId: 's2', channel: 'telegram', title: null, updatedAt: 1_600_000_000_000, running: false,
          },
        ],
      },
    ],
    sessionCount: 2,
  };
}

test('bot Sessions render as one block per Workspace', async (t) => {
  const calls = [];
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async (endpoint, payload) => {
        calls.push({ endpoint, payload });
        return { ok: true, value: groupsValue() };
      },
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  assert.deepEqual(calls, [{ endpoint: BOT_SESSIONS_ENDPOINTS.list, payload: {} }]);
  const blocks = renderer.root.findAll((node) => node.type === 'section'
    && node.props.className === 'dim-botSessionGroup');
  assert.equal(blocks.length, 2);

  const text = textOf(renderer.toJSON());
  assert.match(text, /报表/);
  assert.match(text, /\/code\/reports/);
  assert.match(text, /整理周报/);
  assert.match(text, /1 个会话/);
  assert.match(text, /未归入工作区/);
  assert.match(text, /未命名会话/);
  assert.match(text, /运行中/);
});

test('an empty history explains how a Session appears', async (t) => {
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async () => ({ ok: true, value: { groups: [], sessionCount: 0 } }),
    }));
    await flush();
  });
  t.after(() => renderer.unmount());
  const text = textOf(renderer.toJSON());
  assert.match(text, /还没有机器人创建的会话/);
  assert.match(text, /在 IM 里给机器人发一条消息/);
});

test('a failed read can be retried', async (t) => {
  let attempts = 0;
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async () => {
        attempts += 1;
        return attempts === 1
          ? { ok: false, error: { code: 'sessions-unavailable', message: '会话读取失败' } }
          : { ok: true, value: groupsValue() };
      },
    }));
    await flush();
  });
  t.after(() => renderer.unmount());
  assert.match(textOf(renderer.toJSON()), /无法读取会话列表，请稍后重试。/);

  const retry = renderer.root.findAll((node) => node.type === 'button'
    && textOf(node) === '重新读取')[0];
  await act(async () => {
    retry.props.onClick();
    await flush();
  });
  assert.equal(attempts, 2);
  assert.match(textOf(renderer.toJSON()), /整理周报/);
});

test('the settings page switches to the Session list tab', async (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = {
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
  };
  const calls = [];
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(IMSettingsTab, {
      browserLocation: { href: 'http://localhost:9527/settings' },
      weixinRpcCall: async () => ({ ok: true, value: { revision: 1, bots: [] } }),
      botSessionsRpcCall: async (endpoint, payload) => {
        calls.push({ endpoint, payload });
        return { ok: true, value: groupsValue() };
      },
      updateRpcCall: async () => ({ ok: true, value: { runningVersion: '5.8.0', canInstall: false } }),
    }));
    await flush();
  });
  t.after(async () => {
    await act(async () => { renderer.unmount(); await flush(); });
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const tab = renderer.root.findAll((node) => node.type === 'button'
    && textOf(node) === '会话列表')[0];
  assert.ok(tab, 'the Session list tab is rendered next to the bot settings');
  assert.equal(tab.props['aria-selected'], false);

  await act(async () => {
    tab.props.onClick();
    await flush();
  });
  assert.deepEqual(calls, [{ endpoint: BOT_SESSIONS_ENDPOINTS.list, payload: {} }]);
  assert.equal(
    renderer.root.findAll((node) => node.type === 'button' && textOf(node) === '会话列表')[0]
      .props['aria-selected'],
    true,
  );
  assert.match(textOf(renderer.toJSON()), /整理周报/);
});
