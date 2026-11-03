import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import TestRenderer from 'react-test-renderer';

import {
  BOT_SESSIONS_ENDPOINTS,
  BotSessionsPanel,
  RUNNING_REFRESH_MS,
  collectRunningSessions,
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

function fakeWindow() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setInterval(callback, interval) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { callback, interval });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    fire() {
      for (const timer of [...timers.values()]) timer.callback();
    },
  };
}

function runningBlockOf(renderer) {
  return renderer.root.find((node) => node.type === 'section'
    && node.props.className === 'dim-botSessionGroup dim-botSessionGroupRunning');
}

test('running sessions are collected across workspaces, newest first', () => {
  const running = collectRunningSessions([
    {
      workspaceId: 'w1', title: '报表', path: '/code/reports',
      sessions: [
        { sessionId: 's-old', channel: 'weixin', title: '旧会话', updatedAt: 1_000, running: true },
        { sessionId: 's-idle', channel: 'weixin', title: '闲置', updatedAt: 9_000, running: false },
      ],
    },
    {
      workspaceId: null, title: null, path: null,
      sessions: [
        { sessionId: 's-new', channel: 'qq', title: '新会话', updatedAt: 2_000, running: true },
        { sessionId: 's-never', channel: 'qq', title: '从不', running: true, asking: true, updatedAt: undefined },
      ],
    },
  ]);
  assert.deepEqual(running.map((session) => session.sessionId), ['s-new', 's-old', 's-never']);
  assert.deepEqual(
    running.map((session) => [session.workspaceTitle, session.workspacePath]),
    [[null, null], ['报表', '/code/reports'], [null, null]],
  );
  assert.equal(running[2].asking, true);
});

test('bot Sessions render as one block per Workspace below the running block', async (t) => {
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
  const ordered = renderer.root.findAll((node) => node.type === 'section'
    && typeof node.props.className === 'string'
    && node.props.className.includes('dim-botSessionGroup'));
  assert.deepEqual(ordered.map((node) => node.props.className), [
    'dim-botSessionGroup dim-botSessionGroupRunning',
    'dim-botSessionGroup',
    'dim-botSessionGroup',
  ]);

  const runningBlock = runningBlockOf(renderer);
  assert.match(textOf(runningBlock), /运行中/);
  assert.match(textOf(runningBlock), /1 个会话/);
  // The running block header carries the same official spinner as its rows.
  assert.equal(runningBlock.findAll((node) => node.type === 'svg'
    && node.props.className === 'dim-stateSpinner').length >= 1, true);
  // The running row shows the workspace it belongs to next to the channel.
  assert.equal(
    runningBlock.findAll((node) => node.type === 'span'
      && node.props.className === 'dim-botSessionWorkspace').length,
    1,
  );
  assert.match(textOf(runningBlock), /报表/);
  assert.match(textOf(runningBlock), /运行中/);
  assert.doesNotMatch(textOf(runningBlock), /提问中/);

  const text = textOf(renderer.toJSON());
  assert.match(text, /\/code\/reports/);
  assert.match(text, /整理周报/);
  assert.match(text, /未归入工作区/);
  assert.match(text, /未命名会话/);
});

test('a session waiting for an answer carries the asking badge in the running block', async (t) => {
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async () => ({
        ok: true,
        value: {
          groups: [
            {
              workspaceId: 'w1',
              title: '报表',
              path: '/code/reports',
              sessions: [
                {
                  sessionId: 's1', channel: 'weixin', title: '整理周报', updatedAt: 1_700_000_000_000,
                  running: true,
                },
                {
                  sessionId: 's2', channel: 'qq', title: '待回答', updatedAt: 1_750_000_000_000,
                  running: true, asking: true,
                },
              ],
            },
          ],
          sessionCount: 2,
        },
      }),
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  const runningBlock = runningBlockOf(renderer);
  const states = runningBlock.findAll((node) => node.type === 'span'
    && node.props.className === 'dim-botSessionState');
  assert.deepEqual(states.map((node) => [node.props.className, node.props['data-asking'] ?? null]), [
    ['dim-botSessionState', 'true'],
    ['dim-botSessionState', null],
  ]);

  const runningState = states.find((node) => node.props['data-asking'] !== 'true');
  const askingState = states.find((node) => node.props['data-asking'] === 'true');
  // The running row shows the official DSH spinner: one rotating group with a
  // 25%-opacity track circle and a dash-animated arc circle.
  const spinner = runningState.find((node) => node.type === 'svg'
    && node.props.className === 'dim-stateSpinner');
  assert.equal(spinner.props.width, 14);
  assert.equal(spinner.props.viewBox, '0 0 24 24');
  const group = spinner.find((node) => node.type === 'g'
    && node.props.className === 'dim-stateSpinnerMotion');
  const circles = group.findAll((node) => node.type === 'circle');
  assert.deepEqual(circles.map((node) => node.props.className), [
    'dim-stateSpinnerTrack',
    'dim-stateSpinnerArc',
  ]);
  for (const circle of circles) {
    assert.equal(circle.props.r, 9.5);
    assert.equal(circle.props.stroke, 'currentColor');
    assert.equal(circle.props['stroke-width'], 2);
  }
  assert.match(textOf(runningState), /运行中/);

  // The asking row shows the official warning StateDot: a 10px container whose
  // ::after core carries the warn color.
  const askingDot = askingState.find((node) => node.type === 'span'
    && node.props.className === 'dim-botSessionStateDot');
  assert.equal(askingDot.props['data-state'], 'warning');
  assert.match(textOf(askingState), /提问中/);
  assert.equal(
    askingState.findAll((node) => node.type === 'svg').length,
    0,
    'an asking session shows the warning dot, never the spinner',
  );
});

test('zero running sessions keeps the block with a quiet line', async (t) => {
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async () => ({
        ok: true,
        value: {
          groups: [
            {
              workspaceId: 'w1',
              title: '报表',
              path: '/code/reports',
              sessions: [
                {
                  sessionId: 's1', channel: 'weixin', title: '整理周报', updatedAt: 1_700_000_000_000,
                  running: false,
                },
              ],
            },
          ],
          sessionCount: 1,
        },
      }),
    }));
    await flush();
  });
  t.after(() => renderer.unmount());

  const runningBlock = runningBlockOf(renderer);
  assert.ok(runningBlock, 'the running block still renders with zero running sessions');
  assert.match(textOf(runningBlock), /0 个会话/);
  assert.match(textOf(runningBlock), /暂无运行中的会话/);
  assert.match(textOf(renderer.toJSON()), /整理周报/);
});

test('the mounted panel silently re-reads the list every interval tick', async (t) => {
  const previousWindow = globalThis.window;
  const fake = fakeWindow();
  globalThis.window = fake;
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  let responder = async () => ({ ok: true, value: groupsValue() });
  const calls = [];
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(BotSessionsPanel, {
      rpcCall: async (endpoint, payload) => {
        calls.push({ endpoint, payload });
        return responder();
      },
    }));
    await flush();
  });
  assert.deepEqual(calls, [{ endpoint: BOT_SESSIONS_ENDPOINTS.list, payload: {} }]);
  const timers = [...fake.timers.values()];
  assert.equal(timers.length, 1);
  assert.equal(timers[0].interval, RUNNING_REFRESH_MS);

  // A tick re-reads silently: new data lands without the loading state.
  responder = async () => ({
    ok: true,
    value: {
      groups: [{
        workspaceId: 'w2', title: '新工作区', path: '/code/new',
        sessions: [{ sessionId: 's9', channel: 'qq', title: '新会话', updatedAt: 1, running: false }],
      }],
      sessionCount: 1,
    },
  });
  await act(async () => {
    fake.fire();
    await flush();
  });
  assert.equal(calls.length, 2);
  assert.match(textOf(renderer.toJSON()), /新会话/);
  assert.doesNotMatch(textOf(renderer.toJSON()), /正在读取会话…/);

  // A failing tick keeps the previous groups and never surfaces the error state.
  responder = async () => {
    throw new Error('boom');
  };
  await act(async () => {
    fake.fire();
    await flush();
  });
  assert.equal(calls.length, 3);
  assert.match(textOf(renderer.toJSON()), /新会话/);
  assert.doesNotMatch(textOf(renderer.toJSON()), /无法读取会话列表/);

  await act(async () => {
    renderer.unmount();
    await flush();
  });
  assert.equal(fake.timers.size, 0, 'unmounting clears the refresh interval');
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
  assert.ok(runningBlockOf(renderer), 'the running block renders above the empty state');
  assert.match(text, /暂无运行中的会话/);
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
