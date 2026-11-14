import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BOT_SESSIONS_ENDPOINTS,
  botSessionOf,
  createBotSessionsHandler,
  groupBotSessions,
} from '../plugin-src/host/bot-sessions-rpc.mjs';

function summary(sessionId, title, extra = {}) {
  return {
    sessionId,
    updatedAt: 1_700_000_000_000,
    ...(title === undefined ? {} : { projections: { values: { title } } }),
    ...extra,
  };
}

test('a bot Session is recognised by the title prefix dsh-im writes', () => {
  assert.deepEqual(
    botSessionOf(summary('s1', '微信 · 整理周报')),
    { sessionId: 's1', channel: 'weixin', title: '整理周报', updatedAt: 1_700_000_000_000, running: false, asking: false, state: 'idle' },
  );
  assert.deepEqual(
    botSessionOf(summary('s2', 'Feishu · weekly report')),
    { sessionId: 's2', channel: 'feishu', title: 'weekly report', updatedAt: 1_700_000_000_000, running: false, asking: false, state: 'idle' },
  );
});

test('Sessions without a bot title fall back to the legacy channel id', () => {
  assert.deepEqual(
    botSessionOf(summary('telegram-1234', undefined)),
    { sessionId: 'telegram-1234', channel: 'telegram', title: null, updatedAt: 1_700_000_000_000, running: false, asking: false, state: 'idle' },
  );
  assert.equal(botSessionOf(summary('plain-session', 'Plan the release')), null);
  assert.equal(botSessionOf(summary('plain-session', undefined)), null);
});

test('running work is reported so the list can mark it', () => {
  assert.equal(botSessionOf(summary('s3', '微信 · 任务', { running: true })).running, true);
});

// 三态判定：running 且静默超过阈值 → stale（异常·疑似超时）；asking 优先；
// updatedAt 缺失降级为 running，不误报异常。
test('a running session silent beyond the threshold is marked stale', () => {
  // 判定的时钟是真实 Date.now()（botSessionOf 不注入 now），fixture 取相对时间。
  const now = Date.now();
  const stale = botSessionOf(summary('s6', '微信 · 卡住了', {
    running: true,
    updatedAt: now - 30 * 60_000,
  }));
  assert.equal(stale.state, 'stale');
  const fresh = botSessionOf(summary('s7', '微信 · 正常', {
    running: true,
    updatedAt: now - 60_000,
  }));
  assert.equal(fresh.state, 'running');
  const askingWins = botSessionOf(summary('s8', '微信 · 提问中', {
    running: true,
    updatedAt: now - 30 * 60_000,
  }), new Set(['s8']));
  assert.equal(askingWins.state, 'asking');
  const degraded = botSessionOf(summary('s9', '微信 · 无活动时间', {
    running: true,
    updatedAt: null,
  }));
  assert.equal(degraded.state, 'running');
  assert.equal(botSessionOf(summary('s10', '微信 · 空闲', { updatedAt: now })).state, 'idle');
});

test('a Session suspended on an unanswered question is marked asking', () => {
  const asking = new Set(['s4']);
  assert.equal(botSessionOf(summary('s4', '微信 · 提问中', { running: true }), asking).asking, true);
  assert.equal(botSessionOf(summary('s5', '微信 · 运行中', { running: true }), asking).asking, false);
  assert.equal(botSessionOf(summary('s4', '微信 · 提问中', { running: true }), ['s4']).asking, true);
  assert.equal(botSessionOf(summary('s4', '微信 · 提问中', { running: true })).asking, false);
  assert.equal(botSessionOf(summary('s4', '微信 · 提问中', { running: true }), []).asking, false);
  assert.equal(botSessionOf(summary('s4', '微信 · 提问中'), asking).running, false);
});

test('grouping carries the asking mark into the Workspace blocks', () => {
  const baseline = {
    items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['s1', 's2'] }],
  };
  const groups = groupBotSessions(baseline, [
    summary('s1', '微信 · 整理周报', { running: true }),
    summary('s2', '飞书 · 周会纪要', { running: true }),
  ], ['s2']);
  assert.deepEqual(
    groups[0].sessions.map((session) => [session.sessionId, session.asking]),
    [['s1', false], ['s2', true]],
  );
});

test('grouping keeps Workspace order and hides archived Sessions', () => {
  const baseline = {
    archivedSessionIds: ['archived'],
    items: [
      {
        workspaceId: 'w1',
        title: '报表',
        path: '/code/reports',
        sessionIds: ['s1', 'archived', 's2', 'web-only'],
      },
      {
        workspaceId: 'w2',
        title: '空工作区',
        path: '/code/empty',
        sessionIds: ['web-2'],
      },
    ],
  };
  const groups = groupBotSessions(baseline, [
    summary('s1', '微信 · 整理周报'),
    summary('s2', '飞书 · 周会纪要'),
    summary('archived', '微信 · 已归档'),
    summary('web-only', 'Web 会话'),
    summary('web-2', 'Web 会话二'),
  ]);
  assert.deepEqual(groups.map((group) => group.workspaceId), ['w1']);
  assert.deepEqual(groups[0].sessions.map((session) => session.sessionId), ['s1', 's2']);
  assert.equal(groups[0].path, '/code/reports');
});

test('Sessions outside every Workspace keep a last, newest-first block', () => {
  const groups = groupBotSessions(
    { items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['s1'] }] },
    [
      summary('s1', '微信 · 整理周报'),
      summary('loose-old', '钉钉 · 旧会话', { updatedAt: 1_600_000_000_000 }),
      summary('loose-new', 'QQ · 新会话', { updatedAt: 1_800_000_000_000 }),
    ],
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[1].workspaceId, null);
  assert.deepEqual(
    groups[1].sessions.map((session) => session.sessionId),
    ['loose-new', 'loose-old'],
  );
});

test('a fork without the title prefix is recovered through the registry archive', () => {
  // A Web re-run fork keeps neither the prefixed title nor the channel id.
  const forked = summary('session-1', '重新运行的任务', { parentSessionId: 'gone' });
  const registry = { channelOf: (id) => (id === 'session-1' ? 'feishu' : null) };
  const groups = groupBotSessions({ items: [] }, [forked], [], registry);
  assert.deepEqual(groups[0].sessions.map((session) => session.sessionId), ['session-1']);
  assert.deepEqual(
    groups[0].sessions[0],
    {
      sessionId: 'session-1',
      channel: 'feishu',
      title: '重新运行的任务',
      updatedAt: 1_700_000_000_000,
      running: false,
      state: 'idle',
      asking: false,
    },
  );

  // A prefixed title is still stripped for display, and running/asking survive.
  const running = summary('session-2', '飞书 · 续跑', { running: true });
  const groupsWithPrefix = groupBotSessions({ items: [] }, [running], ['session-2'], {
    channelOf: (id) => (id === 'session-2' ? 'feishu' : null),
  });
  assert.deepEqual(
    groupsWithPrefix[0].sessions[0],
    {
      sessionId: 'session-2',
      channel: 'feishu',
      title: '续跑',
      updatedAt: 1_700_000_000_000,
      running: true,
      asking: true,
      state: 'asking',
    },
  );
});

test('the parentSessionId chain attributes a fork through two levels', () => {
  const registry = { channelOf: () => null };
  const origin = summary('origin', '微信 · 原始会话');
  const midFork = summary('mid', '一次编辑重发', { parentSessionId: 'origin' });
  const deepFork = summary('deep', '再跑一次', { parentSessionId: 'mid' });
  const groups = groupBotSessions({ items: [] }, [deepFork, midFork, origin], [], registry);
  assert.deepEqual(
    groups[0].sessions
      .map((session) => [session.sessionId, session.channel])
      .sort(([left], [right]) => left.localeCompare(right)),
    [['deep', 'weixin'], ['mid', 'weixin'], ['origin', 'weixin']],
  );

  // A cycle in the parent links must not hang or misattribute.
  const loopA = summary('loop-a', '环 A', { parentSessionId: 'loop-b' });
  const loopB = summary('loop-b', '环 B', { parentSessionId: 'loop-a' });
  const looped = groupBotSessions({ items: [] }, [loopA, loopB], [], registry);
  assert.deepEqual(looped, []);
});

test('subagents and blank Sessions never fall through to the panel', () => {
  const registry = { channelOf: (id) => (id === 'sub' || id === 'blank' ? 'feishu' : null) };
  const groups = groupBotSessions({ items: [] }, [
    summary('sub', '内部子任务', { origin: 'subagent' }),
    summary('blank', undefined, { blank: true }),
  ], [], registry);
  assert.deepEqual(groups, []);
});

test('a registry hit cannot resurrect an archived Session', () => {
  const registry = { channelOf: (id) => (id === 'archived-fork' ? 'qq' : null) };
  const groups = groupBotSessions(
    {
      archivedSessionIds: ['archived-fork'],
      items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['archived-fork'] }],
    },
    [summary('archived-fork', '已归档的重跑')],
    [],
    registry,
  );
  assert.deepEqual(groups, []);
});

test('the handler receives the registry so forks land in the Workspace groups', async () => {
  const api = {
    workspace: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['fork'] }],
            archivedSessionIds: [],
          },
        },
      }),
    },
    sessions: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [summary('fork', '重新运行的任务', { running: true })],
          },
        },
      }),
    },
  };
  const registry = { channelOf: (id) => (id === 'fork' ? 'dingtalk' : null) };
  const handler = createBotSessionsHandler({}, { api, registry });
  const result = await handler(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.value.groups[0].sessions.map((session) => [session.sessionId, session.channel, session.running]),
    [['fork', 'dingtalk', true]],
  );

  // No registry stays tolerated: the list simply loses the forked entry.
  const bare = await createBotSessionsHandler({}, { api })(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.value.groups, []);
});

test('the handler reads the DSH Workspace and Session projections', async () => {
  const calls = [];
  const api = {
    workspace: {
      list: async (request, signal) => {
        calls.push({ method: 'workspace.list', request, signal });
        return {
          result: {
            ok: true,
            value: {
              items: [{
                workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['s1'],
              }],
              archivedSessionIds: [],
            },
          },
        };
      },
    },
    sessions: {
      list: async (request) => {
        calls.push({ method: 'session.list', request });
        return { result: { ok: true, value: { items: [summary('s1', '微信 · 整理周报')] } } };
      },
    },
  };
  const handler = createBotSessionsHandler({}, { api });
  const result = await handler(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.equal(result.value.sessionCount, 1);
  assert.equal(result.value.groups[0].title, '报表');
  assert.deepEqual(result.value.groups[0].sessions.map((session) => session.asking), [false]);
  assert.deepEqual(calls.map((call) => call.method), ['workspace.list', 'session.list']);
  for (const call of calls) assert.equal(call.request.payload !== undefined, true);
});

test('the handler merges the asking projection into the entries', async () => {
  const api = {
    askingSessionIds: () => ['s2'],
    workspace: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['s1', 's2'] }],
            archivedSessionIds: [],
          },
        },
      }),
    },
    sessions: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [
              summary('s1', '微信 · 整理周报', { running: true }),
              summary('s2', '飞书 · 周会纪要', { running: true }),
            ],
          },
        },
      }),
    },
  };
  const handler = createBotSessionsHandler({}, { api });
  const result = await handler(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.value.groups[0].sessions.map((session) => [session.sessionId, session.running, session.asking]),
    [['s1', true, false], ['s2', true, true]],
  );
});

test('a handler api without the asking projection stays tolerated', async () => {
  const api = {
    workspace: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [{ workspaceId: 'w1', title: '报表', path: '/code/reports', sessionIds: ['s1'] }],
            archivedSessionIds: [],
          },
        },
      }),
    },
    sessions: {
      list: async () => ({
        result: { ok: true, value: { items: [summary('s1', '微信 · 整理周报', { running: true })] } },
      }),
    },
  };
  const handler = createBotSessionsHandler({}, { api });
  const result = await handler(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.value.groups[0].sessions.map((session) => session.asking),
    [false],
  );
});

test('the handler refuses unknown endpoints and payloads', async () => {
  const handler = createBotSessionsHandler({}, { api: {} });
  const unknown = await handler('session.other', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'bad-request');
  const extra = await handler(BOT_SESSIONS_ENDPOINTS.list, { botId: 'bot' });
  assert.equal(extra.ok, false);
  assert.equal(extra.error.code, 'bad-request');
});

test('an unavailable Harness becomes a stable error instead of a crash', async () => {
  const handler = createBotSessionsHandler({}, {
    api: {
      workspace: { list: async () => ({ result: { ok: false, error: { code: 'internal', message: 'boom' } } }) },
      sessions: { list: async () => ({ result: { ok: true, value: { items: [] } } }) },
    },
  });
  const result = await handler(BOT_SESSIONS_ENDPOINTS.list, {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'sessions-unavailable');
});
