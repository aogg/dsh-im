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
    { sessionId: 's1', channel: 'weixin', title: '整理周报', updatedAt: 1_700_000_000_000, running: false },
  );
  assert.deepEqual(
    botSessionOf(summary('s2', 'Feishu · weekly report')),
    { sessionId: 's2', channel: 'feishu', title: 'weekly report', updatedAt: 1_700_000_000_000, running: false },
  );
});

test('Sessions without a bot title fall back to the legacy channel id', () => {
  assert.deepEqual(
    botSessionOf(summary('telegram-1234', undefined)),
    { sessionId: 'telegram-1234', channel: 'telegram', title: null, updatedAt: 1_700_000_000_000, running: false },
  );
  assert.equal(botSessionOf(summary('plain-session', 'Plan the release')), null);
  assert.equal(botSessionOf(summary('plain-session', undefined)), null);
});

test('running work is reported so the list can mark it', () => {
  assert.equal(botSessionOf(summary('s3', '微信 · 任务', { running: true })).running, true);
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
  assert.deepEqual(calls.map((call) => call.method), ['workspace.list', 'session.list']);
  for (const call of calls) assert.equal(call.request.payload !== undefined, true);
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
