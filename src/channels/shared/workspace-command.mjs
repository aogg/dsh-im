import { isSessionNotFound } from './session-error.mjs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { t } from './i18n.mjs';
import { resolveNextMessageModel } from './next-message-model.mjs';
import { defaultImWorkspace } from './default-workspace.mjs';
import { prepareDirectoryPath } from './conversation-directory-ensure.mjs';
import { WORKSPACE_SESSION_STALE } from './workspace-session.mjs';
import { filterExcludedWorkspacePaths } from './workspace-switch-options.mjs';

const WORKSPACE_COMMAND = /^\/(?:workspace|ws)(?:\s+([\s\S]+))?$/i;
const NEW_WORKSPACE_COMMAND = /^\/(?:wsnew)(?:[ \t]+([\s\S]+))?$/i;
const WORKSPACE_LIST_COMMAND = /^\/(?:workspacelist|workspaces|wsl)(?:\s+([\s\S]+))?$/i;
const THREAD_WORKSPACE_COMMAND = /^\/(?:conv|conversation|thread)(?:\s+([\s\S]+))?$/i;
const SESSION_LIST_COMMAND = /^\/(?:sessionlist|sessions)(?:\s+([\s\S]+))?$/i;
const SESSION_BIND_PREFIX = /^\/session(?=$|\s)/i;
const SESSION_BIND_COMMAND = /^\/session[ \t]+([^\s]+)$/i;
const MAX_WORKSPACE_PATH_LENGTH = 4_096;
const MAX_COMMAND_MESSAGE_LENGTH = 1_800;
const MAX_SESSION_ID_LENGTH = 256;
const UNSAFE_DISPLAY_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const UNSAFE_DISPLAY_TEXT_GLOBAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const SESSION_BIND_USAGE = '用法：/session Session ID 或当前工作区序号（/session N）';
const SESSION_LIST_USAGE = [
  '用法：',
  '/sessionlist  列出当前工作区会话',
  '/sessionlist --limit N  列出当前工作区前 N 个会话（N 为正整数）',
  '/sessionlist 工作区序号  按 /workspacelist 序号列出会话',
  '/sessionlist 工作区绝对路径  列出指定工作区会话',
  '不带工作区参数时，默认列出当前对话的有效工作区（未设置对话专属工作区时即 bot 默认工作区）。',
].join('\n');

function commandResult(message, messages = [message], extra = {}) {
  return { handled: true, message, messages, ...extra };
}

/**
 * 「切换成功」的通知文案：切到哪、影响范围只有发起处、其他话题不受影响、
 * 发起处下一条消息的去向（新建会话 / 继续用刚绑定的会话），再补一行
 * 「下一条消息使用的模型」——四要素 + 模型，缺一不可。
 *
 * 只在「只影响发起处」的新语义下返回文案；回滚开关置回旧行为（清空全部绑定）
 * 或这次切换没有清任何绑定时返回 null，由调用方沿用原来的回执，保证旧行为
 * 下的输出逐字节不变。
 */
export function workspaceSwitchNotice(summary, {
  privateChat = false,
  model = null,
  adopted = false,
} = {}) {
  if (!summary || summary.switchScope !== 'topic') return null;
  const cleared = Array.isArray(summary.clearedKeys) ? summary.clearedKeys : [];
  if (cleared.length === 0) return null;
  const scope = privateChat ? t('本私聊') : t('本话题');
  const head = summary.fromWorkspace
    ? t('已切换工作区：{from} → {to}', { from: summary.fromWorkspace, to: summary.toWorkspace })
    : t('已切换工作区：{to}', { to: summary.toWorkspace });
  return [
    head,
    t('影响范围：仅{scope}。其他话题的对话不受影响，继续在各自目录里进行。', { scope }),
    // 采纳已有会话（/session、飞书「使用该会话」）时下一条消息仍挂在刚绑定的
    // 会话上，说「新建会话」会与上一行「已绑定会话」自相矛盾。
    adopted
      ? t('{scope}下一条消息继续使用刚绑定的会话。', { scope })
      : t('{scope}下一条消息将新建会话（使用新目录）。', { scope }),
    nextMessageModelLine(model),
  ].join('\n');
}

/**
 * 「下一条消息使用的模型」这一行：模型名拼成 provider/model（与 /model、/models
 * 一致），有思考强度时补上强度，工作区记忆命中时说明模型来自该工作区的记忆。
 * 读不到也照写一行「暂时无法读取」——用户要的是这句话，不是省略。
 */
function nextMessageModelLine(model) {
  if (!model?.provider || !model?.model) {
    return t('下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）');
  }
  const id = `${model.provider}/${model.model}`;
  const effort = model.reasoningEffort
    ? t('（思考强度：{effort}）', { effort: model.reasoningEffort })
    : '';
  const note = model.source === 'workspace' ? t('（该工作区保存的模型）') : '';
  return t('下一条消息使用的模型：{model}', { model: `${id}${effort}${note}` });
}

/** `/ws`、`/wsnew`、`/session` 共用的发起者信息（事件日志用）。 */
function switchRequestOptions(conversationKey, source, options = {}) {
  if (typeof conversationKey !== 'string' || !conversationKey) return { source };
  return {
    conversationKey,
    source,
    // 桥可以显式指定要清的会话键（例如主界面消息合成出来的 managed 话题键：
    // 除了话题键，还要清它的 chat 级 scope key），缺省由 scope 用
    // [conversationKey]。
    ...(Array.isArray(options.clearScopes) ? { clearScopes: options.clearScopes } : {}),
    ...(typeof options.actorChatId === 'string' && options.actorChatId
      ? { actorChatId: options.actorChatId } : {}),
    ...(typeof options.actorMessageId === 'string' && options.actorMessageId
      ? { actorMessageId: options.actorMessageId } : {}),
  };
}

function normalizedWorkspacePath(value) {
  if (typeof value !== 'string' || value.length > MAX_WORKSPACE_PATH_LENGTH
    || !isAbsolute(value) || UNSAFE_DISPLAY_TEXT.test(value)) return null;
  return resolve(value);
}

function safeDisplayText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_DISPLAY_TEXT_GLOBAL, ' ').replace(/\s+/gu, ' ').trim();
}

function validSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_ID_LENGTH
    && !/\p{White_Space}/u.test(value)
    && !UNSAFE_DISPLAY_TEXT.test(value);
}

export function parseSessionListArgument(value) {
  const argument = typeof value === 'string' ? value.trim() : '';
  if (!argument) return { selector: '', limit: null };
  if (!argument.toLowerCase().startsWith('--limit')) {
    return { selector: argument, limit: null };
  }
  const match = /^--limit[ \t]+(\d+)$/iu.exec(argument);
  const limit = match ? Number(match[1]) : null;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return { error: t(SESSION_LIST_USAGE) };
  }
  return { selector: '', limit };
}

async function existingWorkspacePath(value) {
  const workspace = normalizedWorkspacePath(value);
  if (!workspace) return null;
  try {
    if (!(await stat(workspace)).isDirectory()) return null;
    return normalizedWorkspacePath(await realpath(workspace));
  } catch {
    return null;
  }
}

async function existingWorkspacePaths(values) {
  const checked = await Promise.all(values.map(existingWorkspacePath));
  return [...new Set(checked.filter(Boolean))];
}

async function selectedWorkspacePath(value) {
  if (typeof value !== 'string' || !isAbsolute(value.trim())) {
    return { error: t(`工作区必须是绝对路径。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  }
  const workspace = normalizedWorkspacePath(value.trim());
  if (!workspace) {
    return { error: t(`工作区路径包含不支持的字符或长度超过限制。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  }
  let info;
  try {
    info = await stat(workspace);
  } catch {
    return { error: t(`工作区路径不存在。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  }
  if (!info.isDirectory()) {
    return { error: t(`工作区路径必须指向一个目录。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  }
  try {
    const canonical = normalizedWorkspacePath(await realpath(workspace));
    return canonical
      ? { workspace: canonical }
      : { error: t(`工作区路径包含不支持的字符或长度超过限制。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  } catch {
    return { error: t(`工作区路径不存在。
{usage}`, { usage: t(SESSION_LIST_USAGE) }) };
  }
}

/**
 * Apply a caller-supplied exclusion source to one workspace path list.
 *
 * `excludeWorkspacePaths` is a function (the IM bridges pass their
 * workspace-switch provider lookup) that returns the paths to hide — an array,
 * or `{ excludePaths }` for symmetry with `collect()`. Absent / not-a-function
 * keeps the list untouched, which is why the pre-5.8.39 behavior is unchanged
 * for every caller that does not opt in.
 *
 * A throwing lookup **fails open** (documented in §9.9): hiding a workspace is
 * a convenience, never a reason to lose the list, so the unfiltered paths are
 * returned. The lookup's owner logs its own failure; this layer has no logger.
 */
async function visibleWorkspacePaths(paths, current, excludeWorkspacePaths) {
  if (typeof excludeWorkspacePaths !== 'function') return paths;
  let excluded;
  try {
    // Frozen copy: the lookup adds nothing, it only reports what to hide.
    const reported = await excludeWorkspacePaths({
      paths: Object.freeze([...paths]),
      current: current ?? null,
    });
    excluded = Array.isArray(reported)
      ? reported
      : (Array.isArray(reported?.excludePaths) ? reported.excludePaths : []);
  } catch {
    return paths;
  }
  return filterExcludedWorkspacePaths({ paths, current, excludePaths: excluded });
}

export async function workspacePathSnapshot(harness, { includeTitles = false, includeConversationDirectories = false, conversationKey, excludeWorkspacePaths = null, ...options } = {}) {
  const withEntries = includeTitles && typeof harness.listWorkspaceEntries === 'function';
  const listed = await (withEntries ? harness.listWorkspaceEntries(options) : harness.listWorkspaces(options));
  const currentValue = await conversationSessionWorkspace(harness, conversationKey, options);
  const current = await existingWorkspacePath(currentValue);
  const entries = await Promise.all((Array.isArray(listed) ? listed : []).map(async (item) => ({
    path: await existingWorkspacePath(withEntries ? item?.path : item),
    title: withEntries ? safeDisplayText(item?.title) : '',
  })));
  const directoryPaths = new Set(harness.conversationDirectoryPaths?.() ?? []);
  const paths = [...new Set([...(current ? [current] : []), ...entries.map((item) => item.path).filter(Boolean)])]
    .filter((path) => includeConversationDirectories || path === current || !directoryPaths.has(path));
  // Workspaces a provider asked to hide (the current one stays visible); a
  // missing / failing lookup leaves the list exactly as it was.
  const visiblePaths = await visibleWorkspacePaths(paths, current, excludeWorkspacePaths);
  const titles = {};
  if (includeTitles) {
    for (const item of entries) {
      if (item.path && item.title && !titles[item.path]) titles[item.path] = item.title;
    }
  }
  harness.assertWorkspaceScope?.();
  return { current: current ?? null, paths: visiblePaths, ...(includeTitles ? { titles } : {}) };
}

export function splitWorkspaceCommandMessage(message) {
  const messages = [];
  let offset = 0;
  while (offset < message.length) {
    let end = Math.min(offset + MAX_COMMAND_MESSAGE_LENGTH, message.length);
    if (end < message.length) {
      const lineBreak = message.lastIndexOf('\n', end - 1);
      if (lineBreak >= offset) {
        end = lineBreak + 1;
      } else {
        const trailing = message.charCodeAt(end - 1);
        const leading = message.charCodeAt(end);
        if (trailing >= 0xd800 && trailing <= 0xdbff
          && leading >= 0xdc00 && leading <= 0xdfff) end -= 1;
      }
    }
    messages.push(message.slice(offset, end));
    offset = end;
  }
  return messages;
}

/**
 * The shared listing behind /ws, /workspace, /wsl, /workspaces and
 * /workspacelist. Text stays byte-compatible with the pre-merge list so a
 * channel without an interactive picker keeps exactly what it always showed;
 * `listing` is the machine-readable half a channel may render as a picker.
 */
async function workspaceListingCommand(harness, { includeConversationDirectories = false, excludeWorkspacePaths = null } = {}) {
  if (typeof harness?.listWorkspaces !== 'function') {
    return commandResult(t('当前机器人暂不支持列出工作区。'));
  }
  try {
    const { current, paths, titles } = await workspacePathSnapshot(harness, {
      includeTitles: true, includeConversationDirectories, excludeWorkspacePaths,
    });
    if (paths.length === 0) {
      return commandResult(t('当前 Harness Host 上没有仍然存在的已登记工作区。'));
    }
    const lines = [
      t('当前 Harness Host 上存在的工作区（{count}）：', { count: paths.length }),
      ...paths.map((workspace, index) => (
        `${index + 1}. ${workspace}${workspace === current ? t('（当前）') : ''}`
      )),
      '',
      t('切换用法：/workspace 工作区序号或绝对路径'),
      t('对话专属：/conv 工作区序号或绝对路径（仅影响当前对话）'),
      t('查看会话：/sessionlist 工作区序号或绝对路径'),
      t('不带工作区参数时，/sessionlist 默认列出当前对话的有效工作区。'),
      t('新建：/wsnew 名称（在 IM 默认工作区根 {base} 下创建并切换）', { base: defaultImWorkspace() }),
    ];
    const message = lines.join('\n');
    return commandResult(message, splitWorkspaceCommandMessage(message), {
      listing: { current: current ?? null, paths, titles: titles ?? {} },
    });
  } catch (error) {
    if (error?.code === 'workspace-bot-not-found') {
      return commandResult(t('机器人正在移除或已重新接入，无法列出原会话的工作区。'));
    }
    return commandResult(t('暂时无法获取工作区列表，请稍后重试。'));
  }
}

async function runWorkspaceListCommand(match, harness, excludeWorkspacePaths = null) {
  const includeConversationDirectories = match[1]?.trim().toLowerCase() === 'all';
  if (match[1]?.trim() && !includeConversationDirectories) return commandResult(t('用法：/workspacelist'));
  return workspaceListingCommand(harness, { includeConversationDirectories, excludeWorkspacePaths });
}

export async function conversationSessionWorkspace(harness, conversationKey, options = {}) {
  if (typeof conversationKey === 'string' && conversationKey) {
    if (typeof harness?.resolveConversationWorkspace === 'function') {
      return harness.resolveConversationWorkspace(conversationKey, options);
    }
    if (typeof harness?.currentConversationWorkspace === 'function') {
      return harness.currentConversationWorkspace(conversationKey);
    }
  }
  return harness?.currentWorkspace?.() ?? null;
}

async function conversationEffectiveWorkspace(harness, conversationKey, options) {
  if (typeof conversationKey !== 'string' || !conversationKey) return null;
  const [current] = await existingWorkspacePaths([await conversationSessionWorkspace(harness, conversationKey, options)]);
  harness.assertWorkspaceScope?.();
  return current ?? null;
}

export async function resolveSessionListWorkspace(selector, harness, options = {}) {
  if (!selector) {
    // With no explicit selector the listing follows the conversation's effective
    // workspace, so /conv B makes /sessionlist list B instead of the bot default.
    if (options.conversationKey) {
      const effective = await conversationEffectiveWorkspace(harness, options.conversationKey, options);
      if (effective) return { workspace: effective };
    }
    if (typeof harness?.currentWorkspace !== 'function') {
      return { error: t('当前机器人没有可用的工作区。') };
    }
    const selected = await selectedWorkspacePath(harness.currentWorkspace());
    harness.assertWorkspaceScope?.();
    return selected;
  }

  if (/^\d+$/u.test(selector)) {
    if (typeof harness?.listWorkspaces !== 'function') {
      return { error: t('当前机器人暂不支持按序号选择工作区。') };
    }
    // Explicit workspace numbers must keep the bot-wide /workspacelist order;
    // only a missing selector follows the bound conversation's actual group.
    const { paths } = await workspacePathSnapshot(harness, { ...options, conversationKey: undefined });
    const position = Number(selector);
    if (!Number.isSafeInteger(position) || position < 1 || position > paths.length) {
      return { error: t('工作区序号不存在，请先执行 /workspacelist。') };
    }
    return { workspace: paths[position - 1] };
  }

  const selected = await selectedWorkspacePath(selector);
  harness.assertWorkspaceScope?.();
  return selected;
}

function formatSessionRelativeTime(value) {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : null;
  if (ms === null) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const now = new Date();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (dayDiff === 0) return t('今天 {time}', { time: hm });
  if (dayDiff === 1) return t('昨天 {time}', { time: hm });
  if (dayDiff === 2) return t('前天 {time}', { time: hm });
  if (date.getFullYear() === now.getFullYear()) {
    return t('{month}月{day}日 {time}', { month: date.getMonth() + 1, day: date.getDate(), time: hm });
  }
  return t('{year}年{month}月{day}日', { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() });
}

function sessionListMessage(workspace, sessions, { currentWorkspace = false } = {}) {
  const rows = sessions.map((session) => {
    const sessionId = safeDisplayText(session?.sessionId);
    if (!sessionId) throw new TypeError('Harness returned an invalid session id');
    const title = session?.summaryAvailable === false
      ? t('标题暂不可用')
      : safeDisplayText(session?.title) || t('暂无标题');
    const timeText = formatSessionRelativeTime(session?.time);
    const annotation = `${timeText ? ` · ${timeText}` : ''}${session?.archived === true ? t('（已归档）') : ''}`;
    return `${title}${annotation}\n   ID: ${sessionId}`;
  });
  if (rows.length === 0) return t(`工作区：{workspace}
该工作区暂无会话。`, { workspace });
  return [
    t('工作区：{workspace}', { workspace }),
    t('会话（{count}）：', { count: rows.length }),
    '',
    ...rows.map((row, index) => `${index + 1}. ${row}`),
    '',
    currentWorkspace
      ? t('绑定用法：/session Session ID 或当前工作区序号（/session N）')
      : t(`绑定用法：/session Session ID
提示：/session N 只按机器人当前工作区的序号绑定。`),
  ].join('\n');
}

async function currentSessionListWorkspace(harness, conversationKey) {
  const effective = await conversationEffectiveWorkspace(harness, conversationKey);
  if (effective) return effective;
  if (typeof harness?.currentWorkspace !== 'function') return null;
  const [current] = await existingWorkspacePaths([harness.currentWorkspace()]);
  harness.assertWorkspaceScope?.();
  return current ?? null;
}

async function runSessionListCommand(match, harness, conversationKey, excludeWorkspacePaths = null) {
  const request = parseSessionListArgument(match[1]);
  if (request.error) return commandResult(request.error);
  if (typeof harness?.listWorkspaceSessions !== 'function') {
    return commandResult(t('当前机器人暂不支持列出工作区会话。'));
  }
  try {
    const resolved = await resolveSessionListWorkspace(request.selector, harness, {
      conversationKey, excludeWorkspacePaths,
    });
    if (resolved.error) return commandResult(resolved.error);
    const listed = await harness.listWorkspaceSessions(resolved.workspace);
    if (!listed || !Array.isArray(listed.sessions)) {
      throw new TypeError('Harness returned an invalid workspace session list');
    }
    harness.assertWorkspaceScope?.();
    const workspace = normalizedWorkspacePath(listed.workspace) ?? resolved.workspace;
    const currentWorkspace = await currentSessionListWorkspace(harness, conversationKey);
    const sessions = request.limit === null
      ? listed.sessions
      : listed.sessions.slice(0, request.limit);
    const message = sessionListMessage(workspace, sessions, {
      currentWorkspace: workspace === currentWorkspace,
    });
    return commandResult(message, splitWorkspaceCommandMessage(message));
  } catch (error) {
    if (error?.code === 'workspace-bot-not-found') {
      return commandResult(t('机器人正在移除或已重新接入，无法列出原会话的工作区会话。'));
    }
    return commandResult(t('暂时无法获取工作区会话列表，请稍后重试。'));
  }
}

function sessionBindErrorMessage(error) {
  if (error?.code === 'session-id-invalid') {
    return t(`Session ID 格式无效。
{usage}`, { usage: t(SESSION_BIND_USAGE) });
  }
  if (error?.code === 'session-not-registered' || isSessionNotFound(error?.code)) {
    return t('未找到该会话，请先执行 /sessionlist 确认 Session ID。');
  }
  if (error?.code === 'session-subagent-unsupported') {
    return t('子代理会话不能绑定到机器人对话，请选择普通会话。');
  }
  if (error?.code === 'session-workspace-ambiguous') {
    return t('该会话的工作区归属不明确，暂时无法绑定。');
  }
  if (error?.code === 'session-summary-unavailable') {
    return t('暂时无法读取该会话的信息，请稍后重试。');
  }
  if (error?.code === 'workspace-bot-not-found') {
    return t('机器人正在移除或已重新接入，无法绑定原对话的会话。');
  }
  if ([WORKSPACE_SESSION_STALE, 'agent-busy', 'session-conflict', 'workspace-conflict']
    .includes(error?.code)) {
    return t('工作区或会话状态已发生变化，请重试。');
  }
  return t('暂时无法绑定会话，请稍后重试。');
}

async function runSessionBindCommand(command, harness, conversationKey, options = {}) {
  const match = SESSION_BIND_COMMAND.exec(command);
  let sessionId = match?.[1];
  if (typeof sessionId === 'string' && /^\d+$/u.test(sessionId)) {
    // Use the same effective-workspace resolver as /sessionlist, so its indexes
    // cannot select a session from the bot default after /conv sets an override.
    if (typeof harness?.listWorkspaceSessions !== 'function'
      || (typeof harness?.currentWorkspace !== 'function'
        && typeof harness?.currentConversationWorkspace !== 'function')) {
      return commandResult(t('当前机器人暂不支持按序号绑定，请使用 /session Session ID。'));
    }
    try {
      const selected = await resolveSessionListWorkspace('', harness, { conversationKey });
      if (selected.error) return commandResult(selected.error);
      const listed = await harness.listWorkspaceSessions(selected.workspace);
      if (!listed || !Array.isArray(listed.sessions)) {
        throw new TypeError('Harness returned an invalid workspace session list');
      }
      harness.assertWorkspaceScope?.();
      const position = Number(sessionId);
      if (!Number.isSafeInteger(position) || position < 1
        || position > listed.sessions.length) {
        return commandResult(t('会话序号不存在，请先执行 /sessionlist 查看序号。'));
      }
      const selectedSessionId = listed.sessions[position - 1]?.sessionId;
      if (!validSessionId(selectedSessionId)) {
        throw new TypeError('Harness returned an invalid session id');
      }
      sessionId = selectedSessionId;
    } catch (error) {
      if (error?.code === 'workspace-bot-not-found') {
        return commandResult(sessionBindErrorMessage(error));
      }
      return commandResult(t('暂时无法获取会话列表，请稍后重试。'));
    }
  }
  if (!validSessionId(sessionId)) return commandResult(t(SESSION_BIND_USAGE));
  if (typeof harness?.bindWorkspaceSession !== 'function') {
    return commandResult(t('当前机器人暂不支持绑定已有会话。'));
  }
  if (typeof conversationKey !== 'string' || !conversationKey) {
    return commandResult(t('当前消息缺少可绑定的会话上下文。'));
  }
  try {
    const bound = await harness.bindWorkspaceSession(conversationKey, sessionId, {
      source: 'command:/session',
      // 跨目录采纳属于「切换工作区」的一种，同样只清发起处；桥可以显式指定
      // 要清的会话键（私聊主界面的 managed 话题键还要带上 chat 级 scope key），
      // 缺省由 scope 用 [conversationKey]。
      ...(Array.isArray(options.clearScopes) ? { clearScopes: options.clearScopes } : {}),
      ...(typeof options.actorChatId === 'string' && options.actorChatId
        ? { actorChatId: options.actorChatId } : {}),
      ...(typeof options.actorMessageId === 'string' && options.actorMessageId
        ? { actorMessageId: options.actorMessageId } : {}),
    });
    harness.assertWorkspaceScope?.();
    const workspace = normalizedWorkspacePath(bound?.workspace);
    const boundSessionId = safeDisplayText(bound?.sessionId);
    if (!workspace || !boundSessionId) {
      throw new TypeError('Harness returned an invalid bound session');
    }
    const title = safeDisplayText(bound?.title) || t('暂无标题');
    // 跨目录采纳 Session 会连带改变机器人默认目录：按新语义只影响本话题，
    // 回执里补上「其他话题不受影响 / 下一条消息继续用刚绑定的会话」的说明。
    // 下一条消息挂在刚绑定的会话上，所以模型直接读该会话的当前模型。
    const noticeModel = bound?.botWorkspaceChanged === true
      ? await resolveNextMessageModel(harness, { sessionId: boundSessionId })
      : null;
    const switched = bound?.botWorkspaceChanged === true ? workspaceSwitchNotice({
      switchScope: bound?.switchScope,
      clearedKeys: bound?.clearedKeys,
      fromWorkspace: bound?.previousWorkspace ?? null,
      toWorkspace: workspace,
    }, {
      privateChat: options.privateChat === true,
      model: noticeModel,
      adopted: true,
    }) : null;
    const message = [
      t('当前聊天已绑定会话：'),
      t('工作区：{workspace}', { workspace }),
      t('标题：{title}', { title }),
      `ID：${boundSessionId}`,
      t('归档：{archived}', { archived: bound?.archived === true ? t('是') : t('否') }),
      t('发送 /history 查看最近对话。'),
      ...(switched ? ['', switched] : []),
    ].join('\n');
    return commandResult(message, splitWorkspaceCommandMessage(message));
  } catch (error) {
    return commandResult(sessionBindErrorMessage(error));
  }
}

async function runConversationWorkspaceCommand(command, harness, conversationKey) {
  if (typeof harness?.currentConversationWorkspace !== 'function') {
    return commandResult(t('当前机器人暂不支持按对话设置专属工作区。'));
  }
  if (typeof conversationKey !== 'string' || !conversationKey) {
    return commandResult(t('当前消息缺少可设置的对话上下文。'));
  }
  const argument = THREAD_WORKSPACE_COMMAND.exec(command)?.[1]?.trim() ?? '';
  if (!argument) {
    try {
      const current = harness.currentConversationWorkspace(conversationKey);
      harness.assertWorkspaceScope?.();
      const lines = [t('当前对话工作区：{workspace}', { workspace: current })];
      // 明确区分「显式绑定」与「回落 bot 默认」，否则用户无法判断之后改默认值会不会影响本对话。
      const bound = typeof harness?.hasConversationWorkspaceOverride === 'function'
        && harness.hasConversationWorkspaceOverride(conversationKey) === true;
      lines.push(bound
        ? t('状态：已为该对话显式绑定，之后修改 bot 默认工作区不会影响本对话。')
        : t('状态：未显式绑定，当前跟随 bot 默认工作区。'));
      // 顺带列出可切换的工作区，省得先跑一次 /workspacelist 再回来切。
      try {
        const { paths } = await workspacePathSnapshot(harness);
        if (paths.length > 0) {
          lines.push('', t('可切换的工作区（{count}）：', { count: paths.length }));
          for (const [index, workspace] of paths.entries()) {
            lines.push(`${index + 1}. ${workspace}${workspace === current ? t('（当前）') : ''}`);
          }
        }
      } catch { /* 列表拿不到不影响主信息 */ }
      lines.push('', t('用法：/conv 工作区序号或绝对路径'), t('清除：/conv clear'));
      const message = lines.join('\n');
      return commandResult(message, splitWorkspaceCommandMessage(message));
    } catch (error) {
      if (error?.code === 'workspace-bot-not-found') {
        return commandResult(t('机器人正在移除或已重新接入，无法读取对话工作区。'));
      }
      return commandResult(t('暂时无法读取当前对话工作区，请稍后重试。'));
    }
  }
  if (/^(?:--default|clear)$/iu.test(argument)) {
    try {
      const current = await harness.clearConversationWorkspace(conversationKey);
      harness.assertWorkspaceScope?.();
      return commandResult(t('已清除对话专属工作区，当前使用 bot 默认工作区：{workspace}（之后默认工作区的变化会同步到本对话）', { workspace: current }));
    } catch (error) {
      if (error?.code === 'workspace-bot-not-found') {
        return commandResult(t('机器人正在移除或已重新接入，无法清除对话工作区。'));
      }
      return commandResult(t('暂时无法清除对话工作区，请稍后重试。'));
    }
  }
  if (typeof harness?.switchConversationWorkspace !== 'function') {
    return commandResult(t('当前机器人暂不支持设置对话工作区。'));
  }
  try {
    let selected = argument;
    if (/^\d+$/u.test(argument)) {
      // Match the ordering shown by /workspacelist, /ws and bare /conv.
      const { paths } = await workspacePathSnapshot(harness);
      const position = Number(argument);
      if (!Number.isSafeInteger(position) || position < 1 || position > paths.length) {
        return commandResult(t('工作区序号不存在，请先执行 /workspacelist。'));
      }
      selected = paths[position - 1];
    }
    const current = await harness.switchConversationWorkspace(conversationKey, selected);
    return commandResult(t('当前对话工作区已切换为：{workspace}', { workspace: current }));
  } catch (error) {
    if (['workspace-not-absolute', 'workspace-not-found', 'workspace-not-directory'].includes(error?.code)) {
      return commandResult(t(`{message}
用法：/conv 工作区绝对路径`, { message: error.message }));
    }
    if (error?.code === 'workspace-locked-ungrouped') {
      return commandResult(t('当前机器人未绑定工作区，暂不能切换。'));
    }
    if (error?.code === 'workspace-bot-not-found') {
      return commandResult(t('机器人正在移除或已重新接入，无法切换对话工作区。'));
    }
    throw error;
  }
}

/**
 * One failure mapping for every workspace-switch surface. The text command and
 * the Telegram picker card call the same switch, so their receipts must not
 * drift; returns null for errors this layer deliberately does not classify
 * (the caller decides whether to rethrow or degrade).
 */
export function workspaceSwitchFailureText(error) {
  if (['workspace-not-absolute', 'workspace-not-found', 'workspace-not-directory']
    .includes(error?.code)) {
    return t(`{message}
用法：/workspace 工作区序号或绝对路径`, { message: error.message });
  }
  // 未绑定通知工作区的机器人固定在默认 IM 工作区：/workspace、/wsnew 与
  // 助手中心入口同一句提示。
  if (error?.code === 'workspace-locked-ungrouped') {
    return t('当前机器人未绑定工作区，暂不能切换。');
  }
  if (error?.code === 'workspace-bot-not-found') {
    return t('机器人正在移除或已重新接入，无法切换原会话的工作区。');
  }
  return null;
}

// One directory name under the default IM workspace root: letters, digits and
// CJK characters plus `_`, `-` and an inner dot only — no path separators,
// Windows-reserved characters, whitespace, control characters, a leading or
// a trailing dot.
const WORKSPACE_NAME_PATTERN = /^[\p{L}\p{N}_.-]+$/u;
const WORKSPACE_NAME_MAX_LENGTH = 64;

function isValidWorkspaceDirectoryName(name) {
  return typeof name === 'string'
    && name.length > 0
    && [...name].length <= WORKSPACE_NAME_MAX_LENGTH
    && !name.startsWith('.')
    && !name.endsWith('.')
    && WORKSPACE_NAME_PATTERN.test(name);
}

async function runWorkspaceNewCommand(match, harness, conversationKey, options = {}) {
  if (typeof harness?.switchWorkspace !== 'function') {
    return commandResult(t('当前机器人暂不支持新建工作区。'));
  }
  const base = defaultImWorkspace();
  const usage = t('用法：/wsnew 名称（在 IM 默认工作区根 {base} 下创建并切换）', { base });
  const name = match[1]?.trim();
  if (!name) return commandResult(usage);
  if (!isValidWorkspaceDirectoryName(name)) {
    return commandResult(t('工作区名称不合法：{name}\n{usage}', { name, usage }));
  }
  const target = resolve(base, name);
  let existed = false;
  try {
    await mkdir(base, { recursive: true });
    try {
      existed = (await stat(target)).isDirectory();
    } catch {
      existed = false;
    }
    // Must stay a direct child of the base directory with 0o700 and no
    // symlink hop; an existing directory is validated and reused.
    await prepareDirectoryPath(base, target);
  } catch (error) {
    return commandResult(t('创建目录失败：{message}', { message: error?.message ?? String(error) }));
  }
  try {
    let summary = null;
    const current = await harness.switchWorkspace(target, {
      ...switchRequestOptions(conversationKey, 'command:/wsnew', options),
      onCommitted: (value) => { summary = value; },
    });
    // 取模型放在切换成功之后：新会话的工作区记忆要看切换后的有效工作区。
    // 读不到只会让模型那一行降级，绝不影响切换回执的其余内容。
    const noticeModel = summary
      ? await resolveNextMessageModel(harness, { conversationKey })
      : null;
    const notice = workspaceSwitchNotice(summary, {
      privateChat: options.privateChat === true,
      model: noticeModel,
    });
    const receipt = existed
      ? t('目录已存在，已切换工作区：{workspace}', { workspace: current })
      : t('已创建并切换工作区：{workspace}', { workspace: current });
    const message = notice ? `${receipt}\n\n${notice}` : receipt;
    return commandResult(message, splitWorkspaceCommandMessage(message));
  } catch (error) {
    const failure = workspaceSwitchFailureText(error);
    return commandResult(failure ?? t('暂时无法切换工作区，请稍后重试。'));
  }
}

/**
 * Run one workspace command.
 *
 * `options.excludeWorkspacePaths` (5.8.39, optional) is the workspace-switch
 * provider lookup the IM bridges pass: hidden workspaces disappear from the
 * `/wsl` listing, from `/workspace <index>` numbering, and from
 * `/sessionlist <index>` numbering / its workspace enumeration, so typed
 * numbers and card buttons can never point at different workspaces. Every
 * other command keeps its exact pre-5.8.39 behavior.
 */
export async function runWorkspaceCommand(text, harness, conversationKey, options = {}) {
  if (!isWorkspaceCommand(text)) return null;
  const excludeWorkspacePaths = typeof options?.excludeWorkspacePaths === 'function'
    ? options.excludeWorkspacePaths
    : null;
  const config = harness.conversationDirectoryConfig?.();
  if (config?.enabled === true && /^(?:\/(?:workspace|ws|wsnew|conv|conversation|thread))(?:\s|$)/iu.test(text.trim())) {
    return { message: '', messages: [] };
  }
  const command = text.trim();
  const threadMatch = THREAD_WORKSPACE_COMMAND.exec(command);
  if (threadMatch) {
    return runConversationWorkspaceCommand(command, harness, conversationKey);
  }
  if (SESSION_BIND_PREFIX.test(command)) {
    return runSessionBindCommand(command, harness, conversationKey, options);
  }
  const sessionListMatch = SESSION_LIST_COMMAND.exec(command);
  if (sessionListMatch) {
    return runSessionListCommand(sessionListMatch, harness, conversationKey, excludeWorkspacePaths);
  }
  const listMatch = WORKSPACE_LIST_COMMAND.exec(command);
  if (listMatch) return runWorkspaceListCommand(listMatch, harness, excludeWorkspacePaths);
  const match = WORKSPACE_COMMAND.exec(command);
  if (!match) {
    const newMatch = NEW_WORKSPACE_COMMAND.exec(command);
    if (newMatch) return runWorkspaceNewCommand(newMatch, harness, conversationKey, options);
    return null;
  }
  const workspace = match[1]?.trim();
  // Merged command: no argument opens the same listing as /wsl, so a channel
  // with an inline keyboard can make the list itself the switcher.
  if (!workspace) return workspaceListingCommand(harness, { excludeWorkspacePaths });
  if (typeof harness?.switchWorkspace !== 'function') {
    return commandResult(t('当前机器人暂不支持切换工作区。'));
  }
  try {
    let selected = workspace;
    if (/^\d+$/u.test(workspace)) {
      if (typeof harness?.listWorkspaces !== 'function') {
        return commandResult(t('当前机器人暂不支持按序号选择工作区。'));
      }
      const { paths } = await workspacePathSnapshot(harness, { excludeWorkspacePaths });
      const position = Number(workspace);
      if (!Number.isSafeInteger(position) || position < 1 || position > paths.length) {
        return commandResult(t('工作区序号不存在，请先执行 /workspacelist。'));
      }
      selected = paths[position - 1];
    }
    let summary = null;
    const current = await harness.switchWorkspace(selected, {
      ...switchRequestOptions(conversationKey, 'command:/ws', options),
      onCommitted: (value) => { summary = value; },
    });
    // 新语义下回执换成四要素通知（切到哪 / 只影响发起处 / 其他话题不受影响 /
    // 本话题下一条消息新建会话 / 下一条消息使用的模型）；旧行为（回滚开关
    // 'all'）保持原来的文案。模型同样在切换成功之后才取。
    const noticeModel = summary
      ? await resolveNextMessageModel(harness, { conversationKey })
      : null;
    const notice = workspaceSwitchNotice(summary, {
      privateChat: options.privateChat === true,
      model: noticeModel,
    });
    return commandResult(notice ?? t('工作区已切换为：{workspace}', { workspace: current }));
  } catch (error) {
    const failure = workspaceSwitchFailureText(error);
    if (failure) return commandResult(failure);
    throw error;
  }
}

export function isWorkspaceCommand(text) {
  if (typeof text !== 'string') return false;
  const command = text.trim();
  return SESSION_BIND_PREFIX.test(command)
    || SESSION_LIST_COMMAND.test(command)
    || WORKSPACE_LIST_COMMAND.test(command)
    || WORKSPACE_COMMAND.test(command)
    || NEW_WORKSPACE_COMMAND.test(command)
    || THREAD_WORKSPACE_COMMAND.test(command);
}
