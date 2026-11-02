import { registerManagementRpc } from '../management-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';
import { modernHarnessApi } from './modern-harness-api.mjs';
import {
  SESSION_CHANNEL_LABELS,
  parseSessionChannelTitle,
} from '../../src/channels/shared/session-channel-labels.mjs';

export const BOT_SESSIONS_RPC_CHANNEL = '/dsh-im-bot-sessions';
export const BOT_SESSIONS_ENDPOINTS = Object.freeze({ list: 'session.list' });

const CHANNEL_IDS = Object.keys(SESSION_CHANNEL_LABELS);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One gateway response carries the same `{ ok, value }` envelope as the IM RPC. */
function unwrap(response) {
  const result = response?.result;
  if (result?.ok === true) return result.value;
  const error = new Error(result?.error?.message ?? 'Harness request failed');
  error.code = result?.error?.code ?? 'harness-error';
  throw error;
}

function channelOfLegacyId(sessionId) {
  return CHANNEL_IDS.find((channel) => sessionId.startsWith(`${channel}-`)) ?? null;
}

/**
 * A bot Session is one the IM Host created: its accepted title carries the
 * channel prefix dsh-im writes (session-title-prefix), and Sessions created
 * before titles existed still carry the channel in their legacy id. `askingIds`
 * marks the Sessions whose agent is suspended on an unanswered
 * `ask_user_question`; entries for those carry `asking: true`.
 */
export function botSessionOf(summary, askingIds = []) {
  const sessionId = summary?.sessionId ?? summary?.id;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const rawTitle = summary?.projections?.values?.title;
  const parsed = parseSessionChannelTitle(rawTitle);
  const channel = parsed?.channel ?? channelOfLegacyId(sessionId);
  if (!channel) return null;
  const title = parsed?.title
    ?? (typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : null);
  return {
    sessionId,
    channel,
    title,
    updatedAt: Number.isFinite(summary?.updatedAt) ? summary.updatedAt : null,
    running: summary?.running === true,
    asking: typeof askingIds?.has === 'function'
      ? askingIds.has(sessionId)
      : Array.isArray(askingIds) && askingIds.includes(sessionId),
  };
}

function newestFirst(left, right) {
  return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
}

function askingIdSet(askingIds) {
  return askingIds instanceof Set ? askingIds : new Set(Array.isArray(askingIds) ? askingIds : []);
}

/**
 * Split bot Sessions by Workspace in registry order. Archived Sessions stay
 * hidden the way the DSH sidebar hides them, and a Workspace with no bot
 * Session is left out instead of rendering an empty block. Sessions whose
 * directory was never registered keep their own last block.
 */
export function groupBotSessions(baseline, summaries, askingIds = []) {
  const asking = askingIdSet(askingIds);
  const archived = new Set(Array.isArray(baseline?.archivedSessionIds) ? baseline.archivedSessionIds : []);
  const bySession = new Map();
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    const entry = botSessionOf(summary, asking);
    if (entry) bySession.set(entry.sessionId, entry);
  }
  const claimed = new Set();
  const groups = [];
  for (const workspace of Array.isArray(baseline?.items) ? baseline.items : []) {
    const sessionIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [];
    const sessions = [];
    for (const sessionId of sessionIds) {
      claimed.add(sessionId);
      if (archived.has(sessionId)) continue;
      const entry = bySession.get(sessionId);
      if (entry) sessions.push(entry);
    }
    if (sessions.length === 0) continue;
    groups.push({
      workspaceId: workspace.workspaceId ?? null,
      title: typeof workspace.title === 'string' ? workspace.title : null,
      path: typeof workspace.path === 'string' ? workspace.path : null,
      sessions,
    });
  }
  const ungrouped = [...bySession.values()]
    .filter((entry) => !claimed.has(entry.sessionId))
    .sort(newestFirst);
  if (ungrouped.length > 0) {
    groups.push({ workspaceId: null, title: null, path: null, sessions: ungrouped });
  }
  return groups;
}

export function createBotSessionsHandler(ctx, { api } = {}) {
  return async (endpoint, payload, signal) => {
    if (endpoint !== BOT_SESSIONS_ENDPOINTS.list || !isRecord(payload) || Object.keys(payload).length > 0) {
      return {
        ok: false,
        error: { code: 'bad-request', message: 'Invalid session list request.', details: {} },
      };
    }
    try {
      const rpc = api ?? modernHarnessApi(ctx);
      const [baseline, sessionList] = await Promise.all([
        rpc.workspace.list({ rpcId: 'dsh-im-bot-sessions-workspaces', payload: {} }, signal).then(unwrap),
        rpc.sessions.list({ rpcId: 'dsh-im-bot-sessions', payload: {} }, signal).then(unwrap),
      ]);
      // Test doubles may not carry the asking projection; a missing method is an
      // empty set, never a crash.
      const askingIds = typeof rpc.askingSessionIds === 'function' ? rpc.askingSessionIds() : [];
      const groups = groupBotSessions(baseline, sessionList?.items, askingIds);
      return {
        ok: true,
        value: {
          groups,
          sessionCount: groups.reduce((total, group) => total + group.sessions.length, 0),
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'sessions-unavailable',
          message: error?.message || 'Session history is unavailable.',
          details: {},
        },
      };
    }
  };
}

export function installBotSessionsRpc(ctx, { authority, api } = {}) {
  return registerManagementRpc(
    ctx,
    BOT_SESSIONS_RPC_CHANNEL,
    createBotSessionsHandler(ctx, { api }),
    { authority: resolveRpcAuthority(authority) },
  );
}
