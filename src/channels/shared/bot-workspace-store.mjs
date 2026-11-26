import { ensurePresetWorkspace } from './preset-workspaces.mjs';
import { t } from './i18n.mjs';
import { normalizeBusyMessageMode, validateBusyMessageMode } from './message-mode.mjs';
import { atConnectionStage, connectionStageError, extractConnectionEvidence } from './connection-error.mjs';
import { validateBotAlias, withBotAlias } from './bot-alias.mjs';
import { defaultImWorkspace, ensureImWorkspaceDirectory, sameWorkspacePath } from './default-workspace.mjs';
import {
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  normalizeAgentPresetCatalog,
  normalizeAgentPresetId,
  validateAgentPresetId,
} from './agent-preset.mjs';
import {
  normalizeAccessPolicy,
  validateAccessPolicy,
} from './access-policy.mjs';
import { CONNECTION_TEST_STATE_IDENTITY } from './connection-test.mjs';
import { SESSION_BINDING_STATE_IDENTITY } from './session-binding-lock.mjs';
import {
  DEFAULT_CONTEXT_ENHANCEMENT_CONFIG,
  normalizeContextEnhancementConfig,
  validateContextEnhancementConfig,
} from './context-enhancement.mjs';
import {
  confirmsModelSelection,
  modelCatalogEntry,
  modelOptionsAllowed,
  modelSelectionId,
  normalizeModelCatalog,
  sameModelSelection,
  validateModelOptions,
  validateModelSelection,
} from './model-setting.mjs';
import { WORKSPACE_SESSION_STALE } from './workspace-session.mjs';
import { appendWorkspaceEvent, createWorkspaceEventId, workspaceEventLogPath } from './workspace-event-log.mjs';
import {
  DEFAULT_WORKSPACE_SWITCH_SCOPE,
  normalizeWorkspaceSwitchScope,
} from './workspace-switch-scope.mjs';
import { configValidationError, withConfigResource } from './config-read-error.mjs';
import {
  DEFAULT_CONVERSATION_DIRECTORY,
  normalizeConversationDirectory,
  validateConversationDirectory,
  workspaceManualEditDisabled,
} from './conversation-directory.mjs';
import { conversationDirectoryName, prepareDirectoryPath } from './conversation-directory-ensure.mjs';
// Notification binding entries accept local absolute paths or remote
// `ssh://<别名>/<远端绝对路径>` keys; the shared normalizer keeps both forms
// comparable with session workspaces.
import { isSshBindingEntry, normalizeBindingPath } from './workspace-binding.mjs';

const DELIVERY_DOCUMENT_VERSION = 2;
const SESSION_SYNC_DOCUMENT_VERSION = 3;
const DS_BOT_DOCUMENT_VERSION = 4;
const NOTIFICATION_DOCUMENT_VERSION = 6;
export const CURRENT_DOCUMENT_VERSION = NOTIFICATION_DOCUMENT_VERSION;
const EMPTY_DOCUMENT = Object.freeze({ version: 1, workspaces: Object.freeze({}) });

function invalidWorkspaceConfig(field, issue) {
  throw configValidationError('dsh-im workspace config is invalid', field, issue);
}

function workspaceSessionStale(message) {
  const error = new Error(message);
  error.code = WORKSPACE_SESSION_STALE;
  return error;
}

// 「未绑定通知工作区」的机器人固定在默认 IM 工作区：这类机器人在 IM 助手
// 中心本就隐藏工作区入口（workspaceSwitchAllowed=false），文本命令与管理页
// 也一并拒绝，避免从未显式配置过的机器人把会话带去别的工作区目录。复用助手
// 中心的既有文案，管理页与命令路径拿到的是同一句可读提示。
function workspaceLockedError() {
  const error = new Error(t('当前机器人未绑定工作区，暂不能切换。'));
  error.code = 'workspace-locked-ungrouped';
  return error;
}

async function canonicalWorkspacePath(value) {
  return resolve(await realpath(value));
}

function botIdOf(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new TypeError('Invalid bot id');
  }
  return value;
}

function deliveryTargetError(code, message, options) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function targetIdOf(value) {
  if (typeof value !== 'string'
    || !/^[A-Za-z0-9._:@-]{1,128}$/.test(value)) {
    throw deliveryTargetError('invalid-target', 'Invalid target id');
  }
  return value;
}

function jsonRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw deliveryTargetError('invalid-target', 'Invalid target route');
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('route is not JSON');
    const route = JSON.parse(serialized);
    if (!route || typeof route !== 'object' || Array.isArray(route)) {
      throw new TypeError('route is not an object');
    }
    return route;
  } catch (cause) {
    throw deliveryTargetError('invalid-target', 'Invalid target route', { cause });
  }
}

function conversationKeyOf(value) {
  if (typeof value !== 'string' || !value || value.length > 1_024
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw deliveryTargetError('invalid-target', 'Invalid private conversation key');
  }
  return value;
}

function conversationWorkspaceGenerationKey(botId, conversationKey) {
  // Conversation keys validated by conversationKeyOf never contain the null
  // separator, so the compound key stays unambiguous.
  return `${botIdOf(botId)}\u0000${conversationKeyOf(conversationKey)}`;
}

function normalizeConversationWorkspaces(value) {
  const conversationWorkspaces = Object.create(null);
  if (value === undefined) return conversationWorkspaces;
  // Override damage is isolated: an invalid entry is dropped rather than
  // failing the whole document, because a missing/invalid override falls back
  // to the bot workspace safely.
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return conversationWorkspaces;
  }
  for (const [botId, overrides] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) continue;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) continue;
    const normalized = Object.create(null);
    for (const [conversationKey, workspace] of Object.entries(overrides)) {
      if (typeof conversationKey !== 'string' || !conversationKey
        || typeof workspace !== 'string' || !isAbsolute(workspace)) continue;
      normalized[conversationKey] = resolve(workspace);
    }
    if (Object.keys(normalized).length > 0) conversationWorkspaces[botId] = normalized;
  }
  return conversationWorkspaces;
}

function normalizeConversationDirectoryOverrides(value) {
  const result = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [botId, config] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) continue;
    const normalized = normalizeConversationDirectory(config);
    if (normalized) result[botId] = normalized;
  }
  return result;
}

function normalizeSessionDirectories(value) {
  const result = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [botId, entries] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId) || !entries || typeof entries !== 'object') continue;
    const normalized = Object.create(null);
    for (const [key, record] of Object.entries(entries)) {
      if (!record || typeof record !== 'object' || typeof record.base !== 'string'
        || typeof record.workspace !== 'string' || !isAbsolute(record.base) || !isAbsolute(record.workspace)) continue;
      const config = normalizeConversationDirectory({ enabled: true, strategy: record.strategy, prefix: record.prefix });
      if (config) normalized[key] = {
        base: resolve(record.base), workspace: resolve(record.workspace), ...config,
        timestamp: Number.isSafeInteger(record.timestamp) && record.timestamp > 0
          ? record.timestamp : undefined,
        pending: record.pending === true,
        history: Array.isArray(record.history)
          ? [...new Set(record.history.filter((path) => typeof path === 'string' && isAbsolute(path)).map((path) => resolve(path)))]
          : [],
      };
    }
    if (Object.keys(normalized).length) result[botId] = normalized;
  }
  return result;
}

function normalizeDeliveryTarget(value, { targetId, allowSessionSync = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw deliveryTargetError('invalid-target', 'Invalid delivery target');
  }
  const allowed = targetId === undefined
    ? new Set(['targetId', 'name', 'kind', 'route', ...(allowSessionSync ? ['sessionSync'] : [])])
    : new Set(['name', 'kind', 'route', ...(allowSessionSync ? ['sessionSync'] : [])]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw deliveryTargetError('invalid-target', 'Invalid delivery target');
  }
  const id = targetIdOf(targetId ?? value.targetId);
  if (typeof value.kind !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(value.kind)) {
    throw deliveryTargetError('invalid-target', 'Invalid target kind');
  }
  let name;
  if (value.name !== undefined) {
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) {
      throw deliveryTargetError('invalid-target', 'Invalid target name');
    }
    name = value.name.trim();
  }
  let sessionSync;
  if (value.sessionSync !== undefined) {
    if (!allowSessionSync || !value.sessionSync || typeof value.sessionSync !== 'object'
      || Array.isArray(value.sessionSync)
      || Object.keys(value.sessionSync).length !== 1
      || !Object.hasOwn(value.sessionSync, 'conversationKey')) {
      throw deliveryTargetError('invalid-target', 'Invalid delivery target session sync');
    }
    sessionSync = { conversationKey: conversationKeyOf(value.sessionSync.conversationKey) };
  }
  return {
    targetId: id,
    ...(name === undefined ? {} : { name }),
    kind: value.kind,
    route: jsonRecord(value.route),
    ...(sessionSync === undefined ? {} : { sessionSync }),
  };
}

function publicDeliveryTarget(value, { targetId } = {}) {
  const normalized = normalizeDeliveryTarget(value, { targetId, allowSessionSync: true });
  const { sessionSync: _sessionSync, ...target } = normalized;
  return target;
}

function sameDeliveryRoute(left, right) {
  return left?.kind === right?.kind
    && JSON.stringify(left?.route) === JSON.stringify(right?.route);
}

function normalizeDeliveryTargets(value, { version } = {}) {
  const deliveryTargets = Object.create(null);
  if (value === undefined) return deliveryTargets;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidWorkspaceConfig('deliveryTargets', 'expected-object');
  let field = 'deliveryTargets';
  try {
    for (const [botIndex, [botId, targets]] of Object.entries(value).entries()) {
      field = `deliveryTargets[${botIndex}].key`;
      botIdOf(botId);
      field = `deliveryTargets[${botIndex}].targets`;
      if (!targets || typeof targets !== 'object' || Array.isArray(targets)) throw new TypeError('Invalid targets');
      const normalizedTargets = Object.create(null);
      for (const [targetIndex, [targetId, target]] of Object.entries(targets).entries()) {
        field = `deliveryTargets[${botIndex}].targets[${targetIndex}]`;
        // Backward compatibility: some released builds persisted the target id
        // inside the stored object as well. Accept a redundant targetId that
        // matches the map key when loading a stored document; a mismatch stays
        // invalid so a corrupted file still fails closed.
        let candidate = target;
        if (target && typeof target === 'object' && !Array.isArray(target)
          && target.targetId !== undefined) {
          if (target.targetId !== targetId) {
            throw deliveryTargetError('invalid-target', 'Invalid target id');
          }
          const { targetId: _legacyTargetId, ...withoutLegacyId } = target;
          candidate = withoutLegacyId;
        }
        const normalized = normalizeDeliveryTarget(candidate, {
          targetId,
          allowSessionSync: version >= SESSION_SYNC_DOCUMENT_VERSION,
        });
        const { targetId: _targetId, ...stored } = normalized;
        normalizedTargets[targetId] = stored;
      }
      deliveryTargets[botId] = normalizedTargets;
    }
  } catch {
    return invalidWorkspaceConfig(field, 'invalid-delivery-target');
  }
  return deliveryTargets;
}

function normalizeNotificationPaths(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) {
    throw invalidWorkspaceConfig(field, 'invalid-notification');
  }
  const paths = [];
  for (const item of value) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (!trimmed) throw invalidWorkspaceConfig(field, 'invalid-notification');
    const path = normalizeBindingPath(trimmed);
    // Local entries stay absolute filesystem paths; ssh:// keys must carry a
    // host and a path (hostless `ssh:///x` is rejected, never read as local).
    if (path === null || (!isSshBindingEntry(trimmed) && !isAbsolute(trimmed))) {
      throw invalidWorkspaceConfig(field, 'invalid-notification');
    }
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

// 'startup' is workspace-independent: it keys off the bot's checkbox only, so
// it is a pure additive key and never bumps the document version. 'shutdown'
// and 'crash' are host-level too and follow the same additive policy — they
// never bump the document version. A persisted document missing either key
// reads back as opted-in (`true`): a host that never had the choice must still
// be covered by the stop/crash notices. Only an explicit `false` turns off.
// 'timeout' is additive the same way and defaults to `false`: a bot that never
// asked for session-timeout notices must not have timers armed (or notices
// sent) for it. Its per-bot thresholds live in the additive top-level
// `timeoutNotice` object ({ main, sub }), each an ascending deduplicated array
// of whole minutes — a document without the field reads back as the 40-minute
// default on both sides, `0` entries are dropped (0 means "do not notify") and
// an empty array disables that audience; an old number-shaped value reads back
// as a one-entry array. Neither key bumps the document version.
const NOTIFICATION_EVENTS = Object.freeze(['completed', 'failed', 'question', 'startup', 'shutdown', 'crash', 'timeout']);
/** Event keys that read back as `true` while absent from the persisted events. */
const HOST_EVENTS_DEFAULT_TRUE = Object.freeze(new Set(['shutdown', 'crash']));

/** 回合超时阈值的缺省分钟数（timeoutNotice 字段缺失或值为缺省时两侧都用它）。 */
export const DEFAULT_TIMEOUT_NOTICE_MINUTES = 40;
/** timeoutNotice 单个阈值的上限：一周（10080 分钟）。 */
const TIMEOUT_NOTICE_MINUTES_MAX = 10_080;
/** 每个会话类型最多可配置的阈值条数。 */
const TIMEOUT_NOTICE_THRESHOLDS_MAX = 16;

/**
 * 一侧（main/sub）的阈值列表归一化：接受旧版本的 number 形状（包成单元素
 * 数组）或数组；条目必须是 0–10080 的整数，0 = 不通知、直接丢弃；去重升序；
 * 数组长度上限 16。空数组（含「全为 0」的输入）即该类型关闭。
 */
function normalizeTimeoutNoticeThresholds(value, field) {
  if (value === undefined) return [DEFAULT_TIMEOUT_NOTICE_MINUTES];
  if (!Array.isArray(value) && typeof value !== 'number') {
    throw invalidWorkspaceConfig(field, 'invalid-notification');
  }
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length > TIMEOUT_NOTICE_THRESHOLDS_MAX) {
    throw invalidWorkspaceConfig(field, 'invalid-notification');
  }
  const thresholds = [];
  for (const minutes of entries) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > TIMEOUT_NOTICE_MINUTES_MAX) {
      throw invalidWorkspaceConfig(field, 'invalid-notification');
    }
    if (minutes === 0) continue;
    if (!thresholds.includes(minutes)) thresholds.push(minutes);
  }
  return thresholds.sort((left, right) => left - right);
}

function normalizeTimeoutNotice(value) {
  if (value === undefined) {
    return {
      main: [DEFAULT_TIMEOUT_NOTICE_MINUTES],
      sub: [DEFAULT_TIMEOUT_NOTICE_MINUTES],
    };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => key !== 'main' && key !== 'sub')) {
    throw invalidWorkspaceConfig('notification.timeoutNotice', 'invalid-notification');
  }
  return {
    main: normalizeTimeoutNoticeThresholds(value.main, 'notification.timeoutNotice.main'),
    sub: normalizeTimeoutNoticeThresholds(value.sub, 'notification.timeoutNotice.sub'),
  };
}

function normalizeNotificationConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidWorkspaceConfig('notification', 'invalid-notification');
  }
  // `all` 是纯增量布尔键（与 shutdown/crash 先例一致，不 bump 文档版本）：
  // 勾上后该机器人通知覆盖所有工作区（含 ssh:// 远端与以后新建的），
  // 且 IM 工作区切换解锁——见 hasNotificationBinding。
  const allowed = new Set(['events', 'workspaces', 'directories', 'targets', 'timeoutNotice', 'all']);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw invalidWorkspaceConfig('notification', 'invalid-notification');
  }
  if (value.all !== undefined && typeof value.all !== 'boolean') {
    throw invalidWorkspaceConfig('notification.all', 'invalid-notification');
  }
  const events = value.events ?? {};
  if (!events || typeof events !== 'object' || Array.isArray(events)) {
    throw invalidWorkspaceConfig('notification.events', 'invalid-notification');
  }
  if (Object.keys(events).some((key) => !NOTIFICATION_EVENTS.includes(key))) {
    throw invalidWorkspaceConfig('notification.events', 'invalid-notification');
  }
  const normalizedEvents = Object.fromEntries(NOTIFICATION_EVENTS.map((key) => [
    key,
    events[key] === true || (events[key] === undefined && HOST_EVENTS_DEFAULT_TRUE.has(key)),
  ]));
  let targets = [];
  if (value.targets !== undefined) {
    if (!Array.isArray(value.targets) || value.targets.length > 64) {
      throw invalidWorkspaceConfig('notification.targets', 'invalid-notification');
    }
    targets = [...new Set(value.targets.map((targetId) => targetIdOf(targetId)))];
  }
  // 通知配置是**只读视图**：存进去就冻结。事件通知的判定每个 turn 都要问一次
  // 「这台机器人勾了什么」，原来每次都要 structuredClone 一份深拷贝，改成冻结
  // 后直接返回同一份对象即可——谁想改都只能自己先拷（本进程内没有任何写入方
  // 会去改读出来的配置，全部通过 setNotification 整体替换）。
  return freezeNotificationConfig({
    events: normalizedEvents,
    workspaces: normalizeNotificationPaths(value.workspaces, 'notification.workspaces'),
    directories: normalizeNotificationPaths(value.directories, 'notification.directories'),
    targets,
    timeoutNotice: normalizeTimeoutNotice(value.timeoutNotice),
    // 只接受布尔，缺省读回 false：存量文档不含该键也不受影响。
    all: value.all === true,
  });
}

/**
 * 深冻结一份归一化后的通知配置（含两个阈值数组与两个路径数组）。
 * 只服务一个目的：让 `notificationFor` 能零成本返回同一份视图。
 */
function freezeNotificationConfig(config) {
  const timeoutNotice = Object.freeze({
    main: Object.freeze(config.timeoutNotice.main),
    sub: Object.freeze(config.timeoutNotice.sub),
  });
  return Object.freeze({
    ...config,
    events: Object.freeze({ ...config.events }),
    workspaces: Object.freeze(config.workspaces),
    directories: Object.freeze(config.directories),
    targets: Object.freeze(config.targets),
    timeoutNotice,
  });
}

function normalizeNotifications(value) {
  const notifications = Object.create(null);
  if (value === undefined) return notifications;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalidWorkspaceConfig('notifications', 'expected-object');
  }
  for (const [botId, config] of Object.entries(value)) {
    try {
      botIdOf(botId);
      notifications[botId] = normalizeNotificationConfig(config);
    } catch {
      // A damaged entry must not disable notifications for every other bot.
      continue;
    }
  }
  return notifications;
}

function normalizeAccessPolicies(value, workspaces) {
  const accessPolicies = Object.create(null);
  if (value === undefined) return accessPolicies;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    // Preserve the distinction between a missing policy (eligible for startup
    // initialization) and damaged persisted data (fail closed).
    for (const botId of Object.keys(workspaces)) accessPolicies[botId] = null;
    return accessPolicies;
  }
  for (const [botId, policy] of Object.entries(value)) {
    try {
      botIdOf(botId);
      accessPolicies[botId] = normalizeAccessPolicy(policy);
    } catch {
      // An invalid key cannot identify a bot, so it is isolated and ignored.
    }
  }
  return accessPolicies;
}

function normalizeDsBotBindings(value) {
  const bindings = Object.create(null);
  if (value === undefined) return bindings;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalidWorkspaceConfig('dsBotBindings', 'expected-object');
  }
  try {
    for (const [botId, conversations] of Object.entries(value)) {
      botIdOf(botId);
      if (!conversations || typeof conversations !== 'object' || Array.isArray(conversations)) throw new TypeError();
      bindings[botId] = Object.fromEntries(Object.entries(conversations).map(([key, dsBotId]) => (
        [conversationKeyOf(key), dsBotId === null ? null : botIdOf(dsBotId)]
      )));
    }
  } catch {
    return invalidWorkspaceConfig('dsBotBindings', 'invalid-binding');
  }
  return bindings;
}

function normalizeDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidWorkspaceConfig('$', 'expected-object');
  if (![1, DELIVERY_DOCUMENT_VERSION, SESSION_SYNC_DOCUMENT_VERSION, DS_BOT_DOCUMENT_VERSION, 5, NOTIFICATION_DOCUMENT_VERSION].includes(value.version)) return invalidWorkspaceConfig('version', 'unsupported-version');
  if (!value.workspaces || typeof value.workspaces !== 'object' || Array.isArray(value.workspaces)) return invalidWorkspaceConfig('workspaces', 'expected-object');
  const workspaces = {};
  for (const [index, [botId, workspace]] of Object.entries(value.workspaces).entries()) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return invalidWorkspaceConfig(`workspaces[${index}].key`, 'invalid-identifier');
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) return invalidWorkspaceConfig(`workspaces[${index}].value`, 'invalid-workspace-path');
    workspaces[botId] = resolve(workspace);
  }
  const conversationWorkspaces = normalizeConversationWorkspaces(value.conversationWorkspaces);
  let agentPresets = {};
  if (value.agentPresets !== undefined) {
    if (!value.agentPresets || typeof value.agentPresets !== 'object'
      || Array.isArray(value.agentPresets)) return invalidWorkspaceConfig('agentPresets', 'expected-object');
    for (const [index, [botId, agentPreset]] of Object.entries(value.agentPresets).entries()) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return invalidWorkspaceConfig(`agentPresets[${index}].key`, 'invalid-identifier');
      try {
        const normalized = validateAgentPresetId(agentPreset);
        if (!normalized) return invalidWorkspaceConfig(`agentPresets[${index}].value`, 'invalid-agent-preset');
        agentPresets[botId] = normalized;
      } catch {
        return invalidWorkspaceConfig(`agentPresets[${index}].value`, 'invalid-agent-preset');
      }
    }
  }
  const models = {};
  if (value.models !== undefined) {
    if (!value.models || typeof value.models !== 'object' || Array.isArray(value.models)) {
      return invalidWorkspaceConfig('models', 'expected-object');
    }
    for (const [index, [botId, model]] of Object.entries(value.models).entries()) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return invalidWorkspaceConfig(`models[${index}].key`, 'invalid-identifier');
      try {
        const normalized = validateModelSelection(model);
        if (!normalized) return invalidWorkspaceConfig(`models[${index}].value`, 'invalid-model-selection');
        models[botId] = normalized;
      } catch {
        return invalidWorkspaceConfig(`models[${index}].value`, 'invalid-model-selection');
      }
    }
  }
  const contextEnhancement = Object.create(null);
  // Enhancement damage is isolated from the existing workspace/preset document.
  if (value.contextEnhancement && typeof value.contextEnhancement === 'object'
    && !Array.isArray(value.contextEnhancement)) {
    for (const [botId, config] of Object.entries(value.contextEnhancement)) {
      if (/^[A-Za-z0-9_-]{1,128}$/.test(botId)) {
        contextEnhancement[botId] = normalizeContextEnhancementConfig(config);
      }
    }
  }
  // 「可选模型列表」是纯增量键：文档缺失该字段（旧版本）原样加载为空，元素
  // 为稳定的 provider/model id。校验失败与 models 一样整体 fail closed，不让
  // 一份被改坏的列表静默放宽或收紧模型入口。
  const modelOptions = Object.create(null);
  if (value.modelOptions !== undefined) {
    if (!value.modelOptions || typeof value.modelOptions !== 'object'
      || Array.isArray(value.modelOptions)) {
      return invalidWorkspaceConfig('modelOptions', 'expected-object');
    }
    for (const [index, [botId, entries]] of Object.entries(value.modelOptions).entries()) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) {
        return invalidWorkspaceConfig(`modelOptions[${index}].key`, 'invalid-identifier');
      }
      try {
        const normalized = validateModelOptions(entries);
        if (normalized.length === 0) {
          return invalidWorkspaceConfig(`modelOptions[${index}].value`, 'invalid-model-option');
        }
        modelOptions[botId] = normalized;
      } catch {
        return invalidWorkspaceConfig(`modelOptions[${index}].value`, 'invalid-model-option');
      }
    }
  }
  // 工作区级模型记忆是纯增量键：文档缺失该字段（旧版本）原样加载为空。
  // botId → { 绝对工作区路径 → 模型选择 }；单个机器人下的损坏条目与 models
  // 一样整体 fail closed，绝不静默丢一半或放宽校验。
  const workspaceModels = Object.create(null);
  if (value.workspaceModels !== undefined) {
    if (!value.workspaceModels || typeof value.workspaceModels !== 'object'
      || Array.isArray(value.workspaceModels)) {
      return invalidWorkspaceConfig('workspaceModels', 'expected-object');
    }
    for (const [index, [botId, entries]] of Object.entries(value.workspaceModels).entries()) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(botId)) {
        return invalidWorkspaceConfig(`workspaceModels[${index}].key`, 'invalid-identifier');
      }
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        return invalidWorkspaceConfig(`workspaceModels[${index}].value`, 'expected-object');
      }
      const perWorkspace = Object.create(null);
      for (const [pathIndex, [workspace, model]] of Object.entries(entries).entries()) {
        if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
          return invalidWorkspaceConfig(
            `workspaceModels[${index}].value[${pathIndex}].key`, 'invalid-workspace-path',
          );
        }
        try {
          const normalized = validateModelSelection(model);
          if (!normalized) {
            return invalidWorkspaceConfig(
              `workspaceModels[${index}].value[${pathIndex}].value`, 'invalid-model-selection',
            );
          }
          perWorkspace[resolve(workspace)] = normalized;
        } catch {
          return invalidWorkspaceConfig(
            `workspaceModels[${index}].value[${pathIndex}].value`, 'invalid-model-selection',
          );
        }
      }
      if (Object.keys(perWorkspace).length > 0) workspaceModels[botId] = perWorkspace;
    }
  }
  if (value.version === 1 && value.deliveryTargets !== undefined) return invalidWorkspaceConfig('deliveryTargets', 'unexpected-field');
  const deliveryTargets = normalizeDeliveryTargets(value.deliveryTargets, { version: value.version });
  const dsBotBindings = normalizeDsBotBindings(value.dsBotBindings);
  const aliases = Object.create(null);
  if (value.aliases && typeof value.aliases === 'object' && !Array.isArray(value.aliases)) {
    for (const [botId, alias] of Object.entries(value.aliases)) {
      try {
        botIdOf(botId);
        const normalized = validateBotAlias(alias);
        if (normalized) aliases[botId] = normalized;
      } catch { /* A damaged display name must not disable the bot. */ }
    }
  }
  const busyMessageModes = Object.create(null);
  if (value.busyMessageModes && typeof value.busyMessageModes === 'object'
    && !Array.isArray(value.busyMessageModes)) {
    for (const [id, mode] of Object.entries(value.busyMessageModes)) {
      if (Object.hasOwn(workspaces, id) && mode === 'steer') busyMessageModes[id] = mode;
    }
  }
  const accessPolicies = normalizeAccessPolicies(value.accessPolicies, workspaces);
  const notifications = normalizeNotifications(value.notifications);
  const conversationDirectory = normalizeConversationDirectory(value.conversationDirectory);
  const conversationDirectories = normalizeConversationDirectoryOverrides(value.conversationDirectories);
  const sessionDirectories = normalizeSessionDirectories(value.sessionDirectories);
  const version = Math.max(
    value.version,
    value.accessPolicies === undefined ? 1 : DELIVERY_DOCUMENT_VERSION,
    Object.keys(notifications).length > 0 ? NOTIFICATION_DOCUMENT_VERSION : 0,
  );
  return {
    // A v1 file cannot be emitted with this optional v2 section. If one is
    // recovered from an interrupted/manual edit, retain it on the next write.
    version,
    workspaces,
    conversationWorkspaces,
    conversationDirectory,
    conversationDirectories,
    sessionDirectories,
    agentPresets,
    models,
    workspaceModels,
    modelOptions,
    contextEnhancement,
    deliveryTargets,
    dsBotBindings,
    accessPolicies,
    notifications,
    aliases,
    busyMessageModes,
  };
}

function storedDocument({
  version,
  workspaces,
  conversationWorkspaces,
  conversationDirectory,
  conversationDirectories,
  sessionDirectories,
  agentPresets,
  models,
  workspaceModels,
  modelOptions,
  contextEnhancement,
  deliveryTargets,
  dsBotBindings,
  accessPolicies,
  notifications,
  aliases,
  busyMessageModes,
}) {
  const document = { version, workspaces };
  if (conversationDirectory) document.conversationDirectory = conversationDirectory;
  if (Object.keys(conversationDirectories).length) document.conversationDirectories = conversationDirectories;
  if (Object.keys(sessionDirectories).length) document.sessionDirectories = sessionDirectories;
  if (Object.keys(dsBotBindings).length > 0) document.dsBotBindings = dsBotBindings;
  if (Object.keys(busyMessageModes).length > 0) document.busyMessageModes = busyMessageModes;
  if (Object.keys(aliases).length > 0) document.aliases = aliases;
  if (Object.keys(conversationWorkspaces).length > 0) {
    document.conversationWorkspaces = conversationWorkspaces;
  }
  if (Object.keys(agentPresets).length > 0) document.agentPresets = agentPresets;
  if (Object.keys(models).length > 0) document.models = models;
  if (Object.keys(workspaceModels).length > 0) document.workspaceModels = workspaceModels;
  if (Object.keys(modelOptions).length > 0) document.modelOptions = modelOptions;
  if (Object.keys(contextEnhancement).length > 0) {
    document.contextEnhancement = contextEnhancement;
  }
  if (version >= DELIVERY_DOCUMENT_VERSION && Object.keys(deliveryTargets).length > 0) {
    document.deliveryTargets = deliveryTargets;
  }
  if (version >= DELIVERY_DOCUMENT_VERSION && Object.keys(accessPolicies).length > 0) {
    document.accessPolicies = accessPolicies;
  }
  if (version >= NOTIFICATION_DOCUMENT_VERSION && Object.keys(notifications).length > 0) {
    document.notifications = notifications;
  }
  return document;
}

async function writeStoredDocument(path, document) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(temporary, path);
}

export async function validateWorkspacePath(value, { ungroupedWorkspace } = {}) {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value.trim())) {
    const error = new Error('工作区必须是绝对路径。');
    error.code = 'workspace-not-absolute';
    throw error;
  }
  const workspace = resolve(value.trim());
  await ensureImWorkspaceDirectory(workspace, ungroupedWorkspace);
  let info;
  try {
    info = await stat(workspace);
  } catch (cause) {
    const error = new Error('工作区路径不存在。', { cause });
    error.code = 'workspace-not-found';
    throw error;
  }
  if (!info.isDirectory()) {
    const error = new Error('工作区路径必须指向一个目录。');
    error.code = 'workspace-not-directory';
    throw error;
  }
  return workspace;
}

export class BotWorkspaceStore {
  #path;
  #defaultWorkspace;
  #ungroupedWorkspace;
  #groupByAgentPreset;
  #version = 1;
  #workspaces = {};
  #agentPresets = {};
  #models = {};
  // (botId, workspacePath) → 模型记忆：IM 内切换模型的工作区级持久默认。
  // 纯增量键（文档缺失读为空），工作区级记忆一旦存在优先于 bot 级 models。
  #workspaceModels = Object.create(null);
  #modelOptions = Object.create(null);
  #aliases = Object.create(null);
  #busyMessageModes = Object.create(null);
  #contextEnhancement = {};
  #deliveryTargets = Object.create(null);
  #dsBotBindings = Object.create(null);
  #accessPolicies = Object.create(null);
  #notifications = Object.create(null);
  #conversationWorkspaces = Object.create(null);
  #conversationDirectory = null;
  #conversationDirectories = Object.create(null);
  #sessionDirectories = Object.create(null);
  #generations = new Map();
  #nextGeneration = 1;
  #conversationGenerations = new Map();
  #nextConversationGeneration = 1;
  #incarnations = new Map();
  #nextIncarnation = 1;
  #removals = new Map();
  #removalDetails = new WeakMap();
  #dirtyRemovals = new Set();
  #writeQueue = Promise.resolve();
  #botQueues = new Map();
  /**
   * 配置代际：任何一次写操作落定（成功或失败，失败时内存状态同样变了）就自增。
   * 事件通知的判定（勾没勾事件、绑没绑工作区、超时阈值）按它做进程级缓存：
   * 代际一变，缓存整批作废，所以人工改配置后下一次通知立刻用新值，不可能读到
   * 上一代的旧判定。单调整数、只增不减、纯同步读取。
   */
  #revision = 0;
  // 工作区切换事件日志（一行一条 JSON，见 workspace-event-log.mjs）。路径在
  // 构造时定死：日志位置不受切换过程中 CWD / 环境变量变化影响。
  #workspaceEventsPath;
  #logger;

  constructor(path, {
    defaultWorkspace = defaultImWorkspace(),
    ungroupedWorkspace,
    groupByAgentPreset = false,
    workspaceEventsPath = null,
    logger = null,
  } = {}) {
    if (typeof path !== 'string' || !path) throw new TypeError('workspace store path is required');
    this.#path = path;
    this.#defaultWorkspace = resolve(defaultWorkspace);
    this.#ungroupedWorkspace = ungroupedWorkspace;
    this.#groupByAgentPreset = groupByAgentPreset === true;
    this.#workspaceEventsPath = workspaceEventLogPath({
      path: workspaceEventsPath ?? undefined,
      storePath: this.#path,
    });
    this.#logger = logger;
  }

  async load() {
    try {
      const normalized = normalizeDocument(JSON.parse(await readFile(this.#path, 'utf8')));
      this.#version = normalized.version;
      this.#workspaces = normalized.workspaces;
      this.#agentPresets = normalized.agentPresets;
      this.#models = normalized.models;
      this.#workspaceModels = normalized.workspaceModels;
      this.#modelOptions = normalized.modelOptions;
      this.#aliases = normalized.aliases;
      this.#busyMessageModes = normalized.busyMessageModes;
      this.#contextEnhancement = normalized.contextEnhancement;
      this.#deliveryTargets = normalized.deliveryTargets;
      this.#dsBotBindings = normalized.dsBotBindings;
      this.#accessPolicies = normalized.accessPolicies;
      this.#notifications = normalized.notifications;
      this.#conversationWorkspaces = normalized.conversationWorkspaces;
      this.#conversationDirectory = normalized.conversationDirectory;
      this.#conversationDirectories = normalized.conversationDirectories;
      this.#sessionDirectories = normalized.sessionDirectories;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw withConfigResource(error, 'workspace-config');
      this.#version = 1;
      this.#workspaces = {};
      this.#agentPresets = {};
      this.#models = {};
      this.#workspaceModels = Object.create(null);
      this.#modelOptions = Object.create(null);
      this.#aliases = Object.create(null);
      this.#busyMessageModes = Object.create(null);
      this.#contextEnhancement = {};
      this.#deliveryTargets = Object.create(null);
      this.#dsBotBindings = Object.create(null);
      this.#accessPolicies = Object.create(null);
      this.#notifications = Object.create(null);
      this.#conversationWorkspaces = Object.create(null);
      this.#conversationDirectory = null;
      this.#conversationDirectories = Object.create(null);
      this.#sessionDirectories = Object.create(null);
    }
    this.#generations.clear();
    this.#nextGeneration = 1;
    this.#conversationGenerations.clear();
    this.#nextConversationGeneration = 1;
    this.#incarnations.clear();
    this.#nextIncarnation = 1;
    this.#removals.clear();
    this.#dirtyRemovals.clear();
    for (const botId of Object.keys(this.#workspaces)) {
      this.#generations.set(botId, this.#freshGeneration());
      this.#incarnations.set(botId, this.#freshIncarnation());
    }
    return this;
  }

  has(botId) {
    const id = botIdOf(botId);
    return Object.hasOwn(this.#workspaces, id) && !this.#removals.has(id);
  }

  listBotIds() {
    return Object.keys(this.#workspaces)
      .filter((botId) => !this.#removals.has(botId))
      .sort();
  }

  incarnationFor(botId) {
    return this.#incarnations.get(botIdOf(botId)) ?? null;
  }

  workspaceFor(botId) {
    return this.#workspaces[botIdOf(botId)] ?? this.#defaultWorkspace;
  }

  conversationDirectoryFor(botId) {
    const id = botIdOf(botId);
    return { ...(Object.hasOwn(this.#conversationDirectories, id)
      ? this.#conversationDirectories[id]
      : this.#conversationDirectory ?? DEFAULT_CONVERSATION_DIRECTORY) };
  }

  conversationDirectoryOverrideFor(botId) {
    const id = botIdOf(botId);
    return Object.hasOwn(this.#conversationDirectories, id)
      ? { ...this.#conversationDirectories[id] } : null;
  }

  async setConversationDirectory(botId, config, { incarnation } = {}) {
    const id = botId === null ? null : botIdOf(botId);
    const normalized = config === null ? null : validateConversationDirectory(config);
    return this.#enqueue(id ?? '__channel__', async () => {
      if (id !== null && (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id)))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const previousDefault = this.#conversationDirectory;
      const previousOverrides = { ...this.#conversationDirectories };
      if (id === null) this.#conversationDirectory = normalized;
      else if (normalized === null) delete this.#conversationDirectories[id];
      else this.#conversationDirectories[id] = normalized;
      try { await this.#persist(); }
      catch (error) {
        this.#conversationDirectory = previousDefault;
        this.#conversationDirectories = previousOverrides;
        throw error;
      }
    });
  }

  conversationDirectoryPathsFor(botId) {
    return [...new Set(Object.values(this.#sessionDirectories[botIdOf(botId)] ?? {})
      .flatMap((entry) => [entry.workspace, ...(entry.history ?? [])]))];
  }

  async prepareConversationDirectory(botId, conversationKey, {
    explicitNew = false, incarnation, clearSession, onConversationGeneration,
  } = {}) {
    const id = botIdOf(botId);
    if (!this.has(id) || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const config = this.conversationDirectoryFor(id);
    if (!config.enabled) return null;
    return this.#enqueue(id, async () => {
      const existing = this.#sessionDirectories[id]?.[conversationKey];
      const current = this.conversationWorkspaceFor(id, conversationKey);
      const records = Object.values(this.#sessionDirectories[id] ?? {});
      let base = existing?.base ?? current;
      const visited = new Set();
      while (!visited.has(base)) {
        visited.add(base);
        const parent = records.find((record) => record.workspace === base
          || record.history?.includes(base))?.base;
        if (!parent || parent === base) break;
        base = parent;
      }
      const sameConfig = existing?.workspace === current && existing?.base === base
        && existing?.strategy === config.strategy && existing?.prefix === config.prefix;
      const reuse = sameConfig && (config.strategy === 'per-conversation'
        || (!explicitNew && existing?.pending));
      const timestamp = reuse ? existing.timestamp : Date.now();
      const workspace = reuse ? existing.workspace : resolve(base, conversationDirectoryName(conversationKey, config, timestamp, `${this.#path}:${id}`));
      try { await prepareDirectoryPath(base, workspace); }
      catch (error) {
        console.warn('[dsh-im] conversation directory preparation failed:', error?.message ?? error);
        return { warning: '会话目录未生效：无法创建目录（权限或磁盘空间不足）；本次仍在原工作区运行。' };
      }
      const entries = { ...(this.#sessionDirectories[id] ?? {}), [conversationKey]: {
        base, workspace, ...config, timestamp, pending: explicitNew,
        history: existing && existing.workspace !== workspace
          ? [...new Set([...(existing.history ?? []), existing.workspace])]
          : existing?.history ?? [],
      } };
      const previousRecords = this.#sessionDirectories[id];
      const previousOverrides = this.#conversationWorkspaces[id];
      if (workspace !== current) {
        const generation = this.publishConversationWorkspaceSwitch(id, conversationKey);
        onConversationGeneration?.(generation);
        await clearSession?.(conversationKey);
      }
      this.#sessionDirectories[id] = entries;
      const overrides = { ...(this.#conversationWorkspaces[id] ?? {}), [conversationKey]: workspace };
      this.#conversationWorkspaces[id] = overrides;
      try { await this.#persist(); }
      catch (error) {
        if (previousRecords) this.#sessionDirectories[id] = previousRecords;
        else delete this.#sessionDirectories[id];
        if (previousOverrides) this.#conversationWorkspaces[id] = previousOverrides;
        else delete this.#conversationWorkspaces[id];
        console.warn('[dsh-im] conversation directory switch failed:', error?.message ?? error);
        return { warning: '会话目录未生效：无法切换目录；本次仍在原工作区运行。' };
      }
      return { workspace };
    });
  }

  /**
   * An explicit override is stored even when it equals the current bot default,
   * so a later default change must never move a conversation that pinned its
   * own workspace.
   */
  hasConversationWorkspaceOverride(botId, conversationKey) {
    const id = botIdOf(botId);
    return Boolean(conversationKey) && Boolean(this.#conversationWorkspaces[id]?.[conversationKey]);
  }

  conversationWorkspaceFor(botId, conversationKey) {
    const id = botIdOf(botId);
    const override = this.#conversationWorkspaces[id]?.[conversationKey];
    if (override) return override;
    return this.workspaceFor(id);
  }

  conversationGenerationFor(botId, conversationKey) {
    if (typeof conversationKey !== 'string' || !conversationKey) return null;
    return this.#conversationGenerations.get(
      conversationWorkspaceGenerationKey(botId, conversationKey),
    ) ?? null;
  }

  groupsByAgentPreset(botId) {
    return this.#groupByAgentPreset && !this.conversationDirectoryFor(botId).enabled;
  }

  agentPresetFor(botId) {
    return this.#agentPresets[botIdOf(botId)] ?? null;
  }

  modelFor(botId) {
    const selection = this.#models[botIdOf(botId)];
    return selection ? { ...selection } : null;
  }

  /**
   * 工作区级模型记忆读取：(botId, workspace) → 选择，无记忆返回 null。
   * 路径统一 resolve 归一（读写同一把钥匙）；返回副本，调用方不能改内部态。
   * 语义：某工作区的新会话默认模型 = 工作区记忆 > bot 级记忆(modelFor) > 默认。
   */
  workspaceModelFor(botId, workspace) {
    const id = botIdOf(botId);
    const perWorkspace = this.#workspaceModels[id];
    if (!perWorkspace || typeof workspace !== 'string' || !isAbsolute(workspace)) return null;
    const selection = perWorkspace[resolve(workspace)];
    return selection ? { ...selection } : null;
  }

  /**
   * 写入工作区级模型记忆（IM 内切换模型）。`value` 传 null 删除该工作区的
   * 记忆（该工作区回退 bot 级记忆）。与 setModel 同一套守卫：机器人必须在、
   * incarnation 必须新鲜、选择经 validateModelSelection；写队列串行 + 失败
   * 回滚，持久化失败抛错由调用方降级（绝不阻塞会话级生效）。
   */
  async setWorkspaceModel(botId, workspace, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
      const error = new Error('工作区必须是绝对路径。');
      error.code = 'workspace-not-absolute';
      throw error;
    }
    const path = resolve(workspace);
    const model = validateModelSelection(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      let perWorkspace = this.#workspaceModels[id];
      const hadBotEntry = Object.hasOwn(this.#workspaceModels, id);
      const previous = hadBotEntry ? perWorkspace[path] ?? null : null;
      if (!perWorkspace) {
        perWorkspace = Object.create(null);
        this.#workspaceModels[id] = perWorkspace;
      }
      if (model) perWorkspace[path] = model;
      else delete perWorkspace[path];
      if (Object.keys(perWorkspace).length === 0) delete this.#workspaceModels[id];
      try {
        await this.#persist();
      } catch (error) {
        // 回滚到写前的精确形状：bot 条目原本不存在就不该因回滚而出现。
        if (hadBotEntry) {
          if (previous) perWorkspace[path] = previous;
          else delete perWorkspace[path];
          if (Object.keys(perWorkspace).length > 0) this.#workspaceModels[id] = perWorkspace;
          else delete this.#workspaceModels[id];
        } else {
          delete this.#workspaceModels[id];
        }
        throw error;
      }
      return model ? { ...model } : null;
    });
  }

  /**
   * 「可选模型列表」读取：返回副本；未配置（或被清空）返回 null，语义为
   * 「不限制，全部模型可见」。元素顺序即各入口的展示顺序。
   */
  modelOptionsFor(botId) {
    const entries = this.#modelOptions[botIdOf(botId)];
    return Array.isArray(entries) ? [...entries] : null;
  }

  aliasFor(botId) {
    const id = botIdOf(botId);
    return this.has(id) && Object.hasOwn(this.#aliases, id) ? this.#aliases[id] : '';
  }

  busyMessageModeFor(botId) {
    const id = botIdOf(botId);
    return normalizeBusyMessageMode(this.has(id) ? this.#busyMessageModes[id] : undefined);
  }

  contextEnhancementFor(botId) {
    const id = botIdOf(botId);
    return this.has(id) && Object.hasOwn(this.#contextEnhancement, id)
      ? this.#contextEnhancement[id]
      : DEFAULT_CONTEXT_ENHANCEMENT_CONFIG;
  }

  accessPolicyFor(botId) {
    const id = botIdOf(botId);
    return this.has(id) && Object.hasOwn(this.#accessPolicies, id)
      ? this.#accessPolicies[id]
      : null;
  }

  listDeliveryTargets(botId) {
    const id = botIdOf(botId);
    if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
    return Object.entries(this.#deliveryTargets[id] ?? {})
      .map(([targetId, target]) => publicDeliveryTarget(target, { targetId }))
      .sort((left, right) => left.targetId.localeCompare(right.targetId));
  }

  deliveryTargetFor(botId, targetId) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
    const target = this.#deliveryTargets[id]?.[targetKey];
    return target ? publicDeliveryTarget(target, { targetId: targetKey }) : null;
  }

  listSessionSyncTargets() {
    const targets = [];
    for (const [botId, botTargets] of Object.entries(this.#deliveryTargets)) {
      if (!this.has(botId)) continue;
      for (const [targetId, target] of Object.entries(botTargets)) {
        const normalized = normalizeDeliveryTarget(target, {
          targetId,
          allowSessionSync: true,
        });
        if (!normalized.sessionSync) continue;
        targets.push({
          botId,
          targetId,
          conversationKey: normalized.sessionSync.conversationKey,
        });
      }
    }
    return targets.sort((left, right) => (
      left.botId.localeCompare(right.botId) || left.targetId.localeCompare(right.targetId)
    ));
  }

  async createDeliveryTarget(botId, value) {
    const id = botIdOf(botId);
    const target = normalizeDeliveryTarget(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      if (Object.hasOwn(this.#deliveryTargets[id] ?? {}, target.targetId)) {
        throw deliveryTargetError('target-conflict', 'Target already exists');
      }
      const { targetId, ...stored } = target;
      const next = {
        ...this.#deliveryTargets,
        [id]: { ...(this.#deliveryTargets[id] ?? {}), [targetId]: stored },
      };
      const nextVersion = Math.max(this.#version, DELIVERY_DOCUMENT_VERSION);
      await this.#persist(this.#contextEnhancement, next, nextVersion);
      this.#deliveryTargets = next;
      this.#version = nextVersion;
      return publicDeliveryTarget(stored, { targetId });
    });
  }

  async updateDeliveryTarget(botId, targetId, value) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    const replacement = normalizeDeliveryTarget(value, { targetId: targetKey });
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      if (!Object.hasOwn(this.#deliveryTargets[id] ?? {}, targetKey)) {
        throw deliveryTargetError('unknown-target', 'Unknown target');
      }
      const { targetId: _targetId, ...stored } = replacement;
      const previous = this.#deliveryTargets[id][targetKey];
      const nextStored = previous.sessionSync && sameDeliveryRoute(previous, stored)
        ? { ...stored, sessionSync: previous.sessionSync }
        : stored;
      const next = {
        ...this.#deliveryTargets,
        [id]: { ...this.#deliveryTargets[id], [targetKey]: nextStored },
      };
      const nextVersion = Math.max(this.#version, DELIVERY_DOCUMENT_VERSION);
      await this.#persist(this.#contextEnhancement, next, nextVersion);
      this.#deliveryTargets = next;
      this.#version = nextVersion;
      return publicDeliveryTarget(nextStored, { targetId: targetKey });
    });
  }

  async deleteDeliveryTarget(botId, targetId) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      if (!Object.hasOwn(this.#deliveryTargets[id] ?? {}, targetKey)) {
        throw deliveryTargetError('unknown-target', 'Unknown target');
      }
      const botTargets = { ...this.#deliveryTargets[id] };
      delete botTargets[targetKey];
      const next = { ...this.#deliveryTargets };
      if (Object.keys(botTargets).length > 0) next[id] = botTargets;
      else delete next[id];
      const nextVersion = Math.max(this.#version, DELIVERY_DOCUMENT_VERSION);
      await this.#persist(this.#contextEnhancement, next, nextVersion);
      this.#deliveryTargets = next;
      this.#version = nextVersion;
      return true;
    });
  }

  async setDeliveryTargetSessionSync(botId, targetId, conversationKeyOrNull) {
    const id = botIdOf(botId);
    const targetKey = targetIdOf(targetId);
    const conversationKey = conversationKeyOrNull === null
      ? null
      : conversationKeyOf(conversationKeyOrNull);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      const previous = this.#deliveryTargets[id]?.[targetKey];
      if (!previous) throw deliveryTargetError('unknown-target', 'Unknown target');
      const previousKey = previous.sessionSync?.conversationKey ?? null;
      if (previousKey === conversationKey) return conversationKey !== null;
      const nextStored = { ...previous };
      if (conversationKey === null) delete nextStored.sessionSync;
      else nextStored.sessionSync = { conversationKey };
      const next = {
        ...this.#deliveryTargets,
        [id]: { ...this.#deliveryTargets[id], [targetKey]: nextStored },
      };
      await this.#persist(this.#contextEnhancement, next, CURRENT_DOCUMENT_VERSION);
      this.#deliveryTargets = next;
      this.#version = CURRENT_DOCUMENT_VERSION;
      return conversationKey !== null;
    });
  }

  /**
   * 一台机器人的通知配置（**冻结的只读视图**，不是深拷贝）。
   *
   * 每次事件通知的判定都要读它，原来每次 structuredClone 一份深拷贝；配置在
   * 存盘时就已经深冻结（见 freezeNotificationConfig），这里直接返回同一份对象
   * ——零分配、零拷贝。要改配置请走 setNotification（整体替换并 bump 代际）。
   */
  notificationFor(botId) {
    const id = botIdOf(botId);
    if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
    return this.#notifications[id] ?? null;
  }

  listNotificationBots() {
    return Object.keys(this.#notifications).filter((botId) => this.has(botId)).sort();
  }

  /**
   * Whether `botId` binds at least one workspace (exact or folder), or flipped
   * the all-workspaces switch. Only a bot with a binding may offer the
   * workspace switcher in its IM assistant center.
   */
  hasNotificationBinding(botId) {
    const id = botIdOf(botId);
    const config = this.#notifications[id];
    return Boolean(config)
      && (config.all === true || config.workspaces.length > 0 || config.directories.length > 0);
  }

  async setNotification(botId, config) {
    const id = botIdOf(botId);
    const normalized = config === null ? null : normalizeNotificationConfig(config);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      const next = { ...this.#notifications };
      if (normalized === null) delete next[id];
      else next[id] = normalized;
      const nextVersion = normalized === null
        ? this.#version
        : Math.max(this.#version, NOTIFICATION_DOCUMENT_VERSION);
      await this.#persist(
        this.#contextEnhancement,
        this.#deliveryTargets,
        nextVersion,
        this.#accessPolicies,
        this.#aliases,
        this.#conversationWorkspaces,
        this.#busyMessageModes,
        this.#dsBotBindings,
        this.#conversationDirectory,
        this.#conversationDirectories,
        this.#sessionDirectories,
        next,
      );
      this.#notifications = next;
      this.#version = nextVersion;
      return normalized ? structuredClone(normalized) : null;
    });
  }

  generationFor(botId) {
    return this.#generations.get(botIdOf(botId)) ?? null;
  }

  dsBotBindingFor(botId, conversationKey) {
    const dsBotId = this.#dsBotBindings[botId]?.[conversationKey];
    return this.has(botId) && dsBotId ? { botId, conversationKey, dsBotId } : null;
  }

  listDsBotBindings(botId) {
    return Object.entries(this.#dsBotBindings).flatMap(([id, conversations]) => (
      this.has(id) && (botId === undefined || botId === id)
        ? Object.entries(conversations).filter(([, dsBotId]) => dsBotId !== null)
          .map(([conversationKey, dsBotId]) => ({ botId: id, conversationKey, dsBotId }))
        : []
    ));
  }

  dsBotConversationKeys(botId) {
    return this.has(botId) ? Object.keys(this.#dsBotBindings[botId] ?? {}) : [];
  }

  async setDsBotBinding(botId, conversationKey, dsBotId) {
    const id = botIdOf(botId);
    const key = conversationKeyOf(conversationKey);
    const selected = dsBotId === null ? null : botIdOf(dsBotId);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) throw deliveryTargetError('unknown-bot', 'Unknown bot');
      const conversations = { ...this.#dsBotBindings[id] };
      if (selected !== null && (conversations[key] || Object.values(conversations).includes(selected))) {
        throw deliveryTargetError('ds-bot-binding-conflict', 'DS Bot or private chat is already bound');
      }
      // Keep a confirmed private-chat key after unbinding so it can be selected
      // again without keeping its old DS Bot session mapping alive.
      conversations[key] = selected;
      const next = { ...this.#dsBotBindings, [id]: conversations };
      if (!Object.keys(conversations).length) delete next[id];
      await this.#persist(
        this.#contextEnhancement, this.#deliveryTargets, CURRENT_DOCUMENT_VERSION,
        this.#accessPolicies, this.#aliases, this.#conversationWorkspaces, this.#busyMessageModes, next,
      );
      this.#dsBotBindings = next;
      this.#version = CURRENT_DOCUMENT_VERSION;
      return this.dsBotBindingFor(id, key);
    });
  }

  async whenIdle() {
    await this.#writeQueue;
  }

  async whenBotIdle(botId) {
    const id = botIdOf(botId);
    while (true) {
      const pending = this.#botQueues.get(id);
      if (!pending) return;
      await pending;
      if (this.#botQueues.get(id) === pending) return;
    }
  }

  async ensure(botId, {
    workspace = this.#defaultWorkspace,
    defaultAgentPreset,
    initialAccessPolicy,
  } = {}) {
    const id = botIdOf(botId);
    const initialWorkspace = resolve(workspace);
    return this.#enqueue(id, async () => {
      const createsBot = !this.#workspaces[id];
      const initializesAccessPolicy = initialAccessPolicy !== undefined
        && !Object.hasOwn(this.#accessPolicies, id);
      const accessPolicy = initializesAccessPolicy
        ? validateAccessPolicy(initialAccessPolicy)
        : undefined;
      const agentPreset = createsBot ? validateAgentPresetId(defaultAgentPreset) : null;
      // Resolve saved bot/conversation choices before preparing the shared IM
      // directory. Merely loading a channel must not create an unused fallback.
      const selectedWorkspaces = new Set([
        this.#workspaces[id] ?? initialWorkspace,
        ...Object.values(this.#conversationWorkspaces[id] ?? {}),
      ]);
      for (const selected of selectedWorkspaces) {
        await ensureImWorkspaceDirectory(selected, this.#ungroupedWorkspace);
      }
      if (createsBot || initializesAccessPolicy) {
        const hadAgentPreset = Object.hasOwn(this.#agentPresets, id);
        const previousAgentPreset = this.#agentPresets[id];
        const nextAccessPolicies = initializesAccessPolicy
          ? { ...this.#accessPolicies, [id]: accessPolicy }
          : this.#accessPolicies;
        if (createsBot) {
          this.#workspaces[id] = initialWorkspace;
          if (agentPreset) this.#agentPresets[id] = agentPreset;
          this.#generations.set(id, this.#freshGeneration());
          this.#incarnations.set(id, this.#freshIncarnation());
        }
        const nextVersion = initializesAccessPolicy
          ? Math.max(this.#version, DELIVERY_DOCUMENT_VERSION)
          : this.#version;
        try {
          await this.#persist(
            this.#contextEnhancement,
            this.#deliveryTargets,
            nextVersion,
            nextAccessPolicies,
          );
        } catch (error) {
          if (createsBot) {
            delete this.#workspaces[id];
            if (hadAgentPreset) this.#agentPresets[id] = previousAgentPreset;
            else delete this.#agentPresets[id];
            this.#generations.delete(id);
            this.#incarnations.delete(id);
          }
          throw error;
        }
        this.#accessPolicies = nextAccessPolicies;
        this.#version = nextVersion;
      } else if (!this.#generations.has(id)) {
        this.#generations.set(id, this.#freshGeneration());
      }
      return this.#workspaces[id];
    });
  }

  /**
   * 切换机器人工作目录。
   *
   * 会话绑定处置由 `switchScope` / `clearScopes` 决定（见 #transitionSessionBindings）：
   * - 传了 `switchScope: 'topic'`（默认新行为）时，只有 `clearScopes` 里的会话键
   *   被清掉；`clearScopes` 为空 = 一个都不清（GUI 改目录、启动归位），此时连
   *   代际都不推进——所有已有绑定保持有效，各自继续在原目录里聊；
   * - 传了键时，代际推进，其余绑定通过 `carryRetainedBindings` 原地保留；
   * - `switchScope: 'all'` = 旧行为（清空该机器人全部会话绑定）；
   * - 两个新参数都不传 = 老调用方，也走旧行为，行为与改动前逐字节一致。
   */
  async setWorkspace(botId, value, {
    clearSessions,
    clearSession,
    clearScopes,
    carryRetainedBindings,
    switchScope,
    source,
    actorChatId,
    actorMessageId,
    onCommitted,
    incarnation,
  } = {}) {
    const id = botIdOf(botId);
    if (this.conversationDirectoryFor(id).enabled) throw workspaceManualEditDisabled();
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const workspace = await validateWorkspacePath(value, { ungroupedWorkspace: this.#ungroupedWorkspace });
    // 未绑定通知工作区的机器人只能停留在默认 IM 工作区：显式指回默认目录是
    // 允许的（等价于一次归位），切到其他目录一律拒绝。
    if (!this.hasNotificationBinding(id)
      && !(await sameWorkspacePath(workspace, this.#defaultWorkspace))) {
      throw workspaceLockedError();
    }
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      if (workspace === this.workspaceFor(id)) return workspace;
      const previous = this.#workspaces[id];
      const eventId = createWorkspaceEventId();
      // fromWorkspace / toWorkspace 必须在推进代际之前取值（日志与通知都靠它）。
      const event = {
        source,
        botId: id,
        fromWorkspace: previous ?? null,
        toWorkspace: workspace,
        actorChatId,
        actorMessageId,
        eventId,
      };
      const mode = this.#switchModeOf({ switchScope, clearScopes });
      let transition;
      try {
        transition = await this.#transitionSessionBindings({
          id,
          mode,
          clearKeys: clearScopes,
          clearSessions,
          clearSession,
          carryRetainedBindings,
          onTransitionStarted: ({ generationBefore, generationAfter, clearKeys }) => (
            this.#logSwitchEvent('workspace.switch.begin', {
              ...event,
              stage: 'clear',
              generationBefore,
              generationAfter,
              clearedKeys: clearKeys,
              // 保留数量只有 carry 之后才知道，begin 行留空不臆造。
              retainedCount: null,
            })
          ),
        });
        this.#workspaces[id] = workspace;
        await this.#persist();
      } catch (error) {
        this.#workspaces[id] = previous;
        await this.#logSwitchEvent('workspace.switch.rollback', {
          ...event,
          stage: 'persist',
          generationBefore: transition?.generationBefore ?? null,
          generationAfter: transition?.generationAfter ?? null,
          clearedKeys: transition?.clearedKeys,
          retainedCount: transition?.retainedCount,
        });
        throw error;
      }
      await this.#logSwitchEvent('workspace.switch.commit', {
        ...event,
        stage: 'persist',
        generationBefore: transition.generationBefore,
        generationAfter: transition.generationAfter,
        clearedKeys: transition.clearedKeys,
        retainedCount: transition.retainedCount,
      });
      this.#notifyCommitted(onCommitted, {
        botId: id,
        fromWorkspace: previous ?? null,
        toWorkspace: workspace,
        switchScope: transition.mode,
        clearedKeys: transition.clearedKeys,
        retainedCount: transition.retainedCount,
        eventId,
      });
      return workspace;
    });
  }

  /**
   * 启动时的工作区归位（门禁自愈）：未绑定通知工作区的机器人固定使用默认
   * IM 工作区（默认即 $DSH_HOME/im；渠道显式配置 workspace 时以配置为准）。
   * 历史记录漂移到其他目录时，这里把记录拉回默认目录。
   *
   * 归位没有「发起话题」，因此按新语义**不清任何已有绑定、也不推进代际**：
   * 代际原地不动 → scope 里所有会话句柄照旧有效（不会做废会话、不会让老话题
   * 的下一条消息新建会话），绑定原地保留，只有「下次新建会话」才落到归位后的
   * 目录（每次归位都写事件日志，代际前后相等即表示没有绑定被作废）。想把旧
   * 行为整回来时用 `switchScope: 'all'`（回滚开关），行为与改动前一致。已绑定
   * 通知工作区的机器人不受影响；已在默认目录时是 no-op。返回 { from, to } 表示
   * 发生了归位，null 表示无需调整。
   */
  async constrainBotWorkspace(botId, {
    clearSessions,
    clearSession,
    carryRetainedBindings,
    switchScope,
    source = 'startup:constrain',
  } = {}) {
    const id = botIdOf(botId);
    const locked = resolve(this.#defaultWorkspace);
    return this.#enqueue(id, async () => {
      if (!this.has(id)) return null;
      if (this.hasNotificationBinding(id)) return null;
      if (await sameWorkspacePath(this.workspaceFor(id), locked)) return null;
      const previous = this.#workspaces[id];
      const eventId = createWorkspaceEventId();
      const event = {
        source,
        botId: id,
        fromWorkspace: previous ?? null,
        toWorkspace: locked,
        eventId,
      };
      const mode = this.#switchModeOf({ switchScope, clearScopes: [] });
      let transition;
      try {
        transition = await this.#transitionSessionBindings({
          id,
          mode,
          clearKeys: [],
          clearSessions,
          clearSession,
          carryRetainedBindings,
          onTransitionStarted: ({ generationBefore, generationAfter, clearKeys }) => (
            this.#logSwitchEvent('workspace.switch.begin', {
              ...event,
              stage: 'constrain',
              generationBefore,
              generationAfter,
              clearedKeys: clearKeys,
              retainedCount: null,
            })
          ),
        });
        this.#workspaces[id] = locked;
        await this.#persist();
      } catch (error) {
        this.#workspaces[id] = previous;
        await this.#logSwitchEvent('workspace.switch.rollback', {
          ...event,
          stage: 'constrain',
          generationBefore: transition?.generationBefore ?? null,
          generationAfter: transition?.generationAfter ?? null,
          clearedKeys: transition?.clearedKeys,
          retainedCount: transition?.retainedCount,
        });
        throw error;
      }
      await this.#logSwitchEvent('workspace.switch.commit', {
        ...event,
        stage: 'constrain',
        generationBefore: transition.generationBefore,
        generationAfter: transition.generationAfter,
        clearedKeys: transition.clearedKeys,
        retainedCount: transition.retainedCount,
      });
      return { from: previous, to: locked };
    });
  }

  async setConversationWorkspace(botId, conversationKey, value, {
    clearSession,
    incarnation,
  } = {}) {
    const id = botIdOf(botId);
    if (this.conversationDirectoryFor(id).enabled) throw workspaceManualEditDisabled();
    if (typeof conversationKey !== 'string' || !conversationKey
      || conversationKey.length > 1_024 || conversationKey.trim() !== conversationKey
      || /[\u0000-\u001f\u007f]/u.test(conversationKey)) {
      throw new TypeError('conversationKey is required');
    }
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const token = this.publishConversationWorkspaceSwitch(id, conversationKey);
    return this.applyConversationWorkspaceSwitch(id, conversationKey, value, {
      token,
      clearSession,
      incarnation,
    });
  }

  async setAgentPreset(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const agentPreset = validateAgentPresetId(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const previous = this.#agentPresets[id] ?? null;
      if (previous === agentPreset) return agentPreset;
      if (agentPreset) this.#agentPresets[id] = agentPreset;
      else delete this.#agentPresets[id];
      try {
        await this.#persist();
      } catch (error) {
        if (previous) this.#agentPresets[id] = previous;
        else delete this.#agentPresets[id];
        throw error;
      }
      return agentPreset;
    });
  }

  async setModel(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const model = validateModelSelection(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const previous = this.#models[id] ?? null;
      if (sameModelSelection(previous, model)) return model ? { ...model } : null;
      if (model) this.#models[id] = model;
      else delete this.#models[id];
      try {
        await this.#persist();
      } catch (error) {
        if (previous) this.#models[id] = previous;
        else delete this.#models[id];
        throw error;
      }
      return model ? { ...model } : null;
    });
  }

  /**
   * 保存「可选模型列表」。空数组 = 清除配置（全部模型）。默认模型一致性策略：
   * 若机器人当前默认模型不在勾选列表内，自动把它并入列表末尾并在返回值里
   * 标记 defaultModelMerged，让调用方提示「当前默认模型已自动保留」——绝不
   * 静默改写或清除默认模型本身。
   */
  async setModelOptions(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    const models = validateModelOptions(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const current = this.#models[id] ?? null;
      const currentId = modelSelectionId(current);
      let stored = models;
      let defaultModelMerged = false;
      if (currentId && !modelOptionsAllowed(stored, current?.provider, current?.model)) {
        stored = [...stored, currentId];
        defaultModelMerged = true;
      }
      const previous = this.#modelOptions[id];
      const hadPrevious = Object.hasOwn(this.#modelOptions, id);
      if (stored.length > 0) this.#modelOptions[id] = stored;
      else delete this.#modelOptions[id];
      try {
        await this.#persist();
      } catch (error) {
        if (hadPrevious) this.#modelOptions[id] = previous;
        else delete this.#modelOptions[id];
        throw error;
      }
      return { models: [...stored], defaultModelMerged };
    });
  }

  async setAlias(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    const expectedIncarnation = incarnation === undefined ? this.incarnationFor(id) : incarnation;
    const alias = validateBotAlias(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id) || expectedIncarnation !== this.incarnationFor(id)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const next = { ...this.#aliases };
      if (alias) next[id] = alias;
      else delete next[id];
      await this.#persist(this.#contextEnhancement, this.#deliveryTargets,
        this.#version, this.#accessPolicies, next);
      this.#aliases = next;
      return alias;
    });
  }

  async setBusyMessageMode(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    const expectedIncarnation = incarnation === undefined ? this.incarnationFor(id) : incarnation;
    const mode = validateBusyMessageMode(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id) || expectedIncarnation !== this.incarnationFor(id)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const next = { ...this.#busyMessageModes };
      if (mode === 'steer') next[id] = mode;
      else delete next[id];
      // Publish only after the same atomic write used by the other bot settings.
      await this.#persist(this.#contextEnhancement, this.#deliveryTargets,
        this.#version, this.#accessPolicies, this.#aliases, this.#conversationWorkspaces, next);
      this.#busyMessageModes = next;
      return mode;
    });
  }

  async setContextEnhancement(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    const expectedIncarnation = incarnation === undefined ? this.incarnationFor(id) : incarnation;
    const config = validateContextEnhancementConfig(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id) || expectedIncarnation !== this.incarnationFor(id)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const next = { ...this.#contextEnhancement, [id]: config };
      // Messages keep the previous committed snapshot until rename succeeds.
      await this.#persist(next);
      this.#contextEnhancement = next;
      return config;
    });
  }

  async setAccessPolicy(botId, value, { incarnation } = {}) {
    const id = botIdOf(botId);
    const expectedIncarnation = incarnation === undefined ? this.incarnationFor(id) : incarnation;
    const policy = validateAccessPolicy(value);
    return this.#enqueue(id, async () => {
      if (!this.has(id) || expectedIncarnation !== this.incarnationFor(id)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const next = { ...this.#accessPolicies, [id]: policy };
      // Inbound messages keep the previous committed snapshot until rename succeeds.
      await this.#persist(
        this.#contextEnhancement,
        this.#deliveryTargets,
        Math.max(this.#version, DELIVERY_DOCUMENT_VERSION),
        next,
      );
      this.#accessPolicies = next;
      this.#version = Math.max(this.#version, DELIVERY_DOCUMENT_VERSION);
      return policy;
    });
  }

  /**
   * Publish the fence for a conversation-level switch before its asynchronous
   * work starts. Every session that was resolved for this conversation is
   * invalidated from this moment on: a bind or prompt already in flight must
   * not keep running (or be written back) in the workspace being left behind.
   * Returns the opaque token that applyConversationWorkspaceSwitch requires, so
   * two overlapping switches cannot adopt each other's fence.
   */
  publishConversationWorkspaceSwitch(botId, conversationKey) {
    const id = botIdOf(botId);
    conversationKeyOf(conversationKey);
    const token = this.#freshConversationGeneration();
    this.#conversationGenerations.set(
      conversationWorkspaceGenerationKey(id, conversationKey),
      token,
    );
    return token;
  }

  /** True while this token is still the current fence for the conversation. */
  isConversationWorkspaceSwitchCurrent(botId, conversationKey, token) {
    const id = botIdOf(botId);
    conversationKeyOf(conversationKey);
    return this.#conversationGenerations.get(
      conversationWorkspaceGenerationKey(id, conversationKey),
    ) === token;
  }

  async applyConversationWorkspaceSwitch(botId, conversationKey, value, {
    token,
    clearSession,
    sessionMatchesWorkspace,
    source = 'command:/conv',
    actorChatId,
    actorMessageId,
    incarnation,
  } = {}) {
    const id = botIdOf(botId);
    const key = conversationKeyOf(conversationKey);
    if (typeof token !== 'number') throw new TypeError('token is required');
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    // Validate before queueing so an invalid path fails without disturbing the
    // conversation's current workspace or its session.
    const workspace = value === null ? null : await validateWorkspacePath(value, {
      ungroupedWorkspace: this.#ungroupedWorkspace,
    });
    // 会话级（/conv）覆盖同样受门禁约束：未绑定通知工作区的机器人只能把对话
    // 指回默认 IM 工作区（含清除覆盖），切到其他目录一律拒绝。
    if (workspace !== null && !this.hasNotificationBinding(id)
      && !(await sameWorkspacePath(workspace, this.#defaultWorkspace))) {
      throw workspaceLockedError();
    }
    return this.#enqueue(id, async () => {
      const assertCurrentSwitch = () => {
        if (!this.has(id)
          || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
          const error = new Error('找不到要修改的机器人。');
          error.code = 'workspace-bot-not-found';
          throw error;
        }
        if (!this.isConversationWorkspaceSwitchCurrent(id, key, token)) {
          throw workspaceSessionStale(
            'The conversation workspace changed before this switch could be committed.',
          );
        }
      };
      assertCurrentSwitch();
      if (workspace === null) {
        await ensureImWorkspaceDirectory(this.workspaceFor(id), this.#ungroupedWorkspace);
        assertCurrentSwitch();
      }
      const previousOverrides = this.#conversationWorkspaces[id];
      const previous = previousOverrides?.[key];
      const hadOverride = Boolean(previousOverrides)
        && Object.hasOwn(previousOverrides, key);
      if (workspace === null ? !hadOverride : (hadOverride && previous === workspace)) {
        // The override may be unchanged while a binding persisted by an older
        // version still points elsewhere. Only preserve a verified matching
        // Session; never acknowledge /conv while keeping a foreign cwd.
        const matches = await sessionMatchesWorkspace?.(this.conversationWorkspaceFor(id, key));
        assertCurrentSwitch();
        if (matches === false) {
          await clearSession?.();
          assertCurrentSwitch();
        }
        return this.conversationWorkspaceFor(id, key);
      }
      const next = workspace === null
        ? (() => {
          const overrides = { ...previousOverrides };
          delete overrides[key];
          return overrides;
        })()
        : { ...previousOverrides, [key]: workspace };
      // /conv 有意只影响当前对话：它只清这一个话题/私聊的会话键
      // （clearSession 自带 key），从不碰其它话题的绑定——因此这里不需要
      // setWorkspace 那套 carry/保留机制，也不会推进机器人级代际。
      const eventId = createWorkspaceEventId();
      const event = {
        source,
        botId: id,
        fromWorkspace: this.conversationWorkspaceFor(id, key),
        toWorkspace: workspace ?? this.workspaceFor(id),
        actorChatId,
        actorMessageId,
        eventId,
        generationBefore: this.generationFor(id),
        generationAfter: this.generationFor(id),
        clearedKeys: [key],
        // /conv 不动机器人级绑定，保留数量对它无意义，留空而不是造数。
        retainedCount: null,
      };
      await this.#logSwitchEvent('workspace.switch.begin', { ...event, stage: 'conversation' });
      await clearSession?.();
      assertCurrentSwitch();
      if (Object.keys(next).length > 0) this.#conversationWorkspaces[id] = next;
      else delete this.#conversationWorkspaces[id];
      try {
        // Binding a conversation to its own current default is still persisted:
        // a later bot-default change must not move a conversation that pinned
        // the workspace it was using.
        await this.#persist();
      } catch (error) {
        if (Object.keys(next).length > 0 || hadOverride) {
          this.#conversationWorkspaces[id] = {
            ...(previousOverrides ?? {}),
            ...(hadOverride ? { [key]: previous } : {}),
          };
        } else {
          delete this.#conversationWorkspaces[id];
        }
        await this.#logSwitchEvent('workspace.switch.rollback', { ...event, stage: 'conversation' });
        throw error;
      }
      await this.#logSwitchEvent('workspace.switch.commit', { ...event, stage: 'conversation' });
      return this.conversationWorkspaceFor(id, key);
    });
  }

  async bindWorkspaceSession(botId, value, {
    conversationKey,
    sessionId,
    clearSessions,
    clearSession,
    clearScopes,
    carryRetainedBindings,
    switchScope,
    source = 'command:/session',
    actorChatId,
    actorMessageId,
    setSession,
    onConversationGeneration,
    incarnation,
    expectedGeneration,
    expectedConversationGeneration,
    preserveBotWorkspace = false,
  } = {}) {
    const id = botIdOf(botId);
    if (typeof conversationKey !== 'string' || !conversationKey
      || typeof sessionId !== 'string' || !sessionId) {
      throw new TypeError('conversationKey and sessionId are required');
    }
    if (typeof clearSessions !== 'function' || typeof setSession !== 'function') {
      throw new TypeError('session state callbacks are required');
    }
    if (!this.has(id)
      || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
      const error = new Error('找不到要修改的机器人。');
      error.code = 'workspace-bot-not-found';
      throw error;
    }
    // Capture before any asynchronous lookup, unless the caller already captured
    // the fence before adopting the Session.
    let conversationGeneration = expectedConversationGeneration === undefined
      ? this.conversationGenerationFor(id, conversationKey)
      : expectedConversationGeneration;
    const assertConversationCurrent = () => {
      if (conversationGeneration !== this.conversationGenerationFor(id, conversationKey)) {
        throw workspaceSessionStale(
          'The conversation workspace changed before the session binding could be committed.',
        );
      }
    };
    const workspace = await canonicalWorkspacePath(await validateWorkspacePath(value, {
      ungroupedWorkspace: this.#ungroupedWorkspace,
    }));
    if (this.conversationDirectoryFor(id).enabled
      && !(await sameWorkspacePath(workspace, this.conversationWorkspaceFor(id, conversationKey)))) {
      throw workspaceManualEditDisabled();
    }
    return this.#enqueue(id, async () => {
      if (!this.has(id)
        || (incarnation !== undefined && incarnation !== this.incarnationFor(id))) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      if (expectedGeneration !== undefined
        && expectedGeneration !== this.generationFor(id)) {
        throw workspaceSessionStale(
          'The bot workspace changed before the session binding could be committed.',
        );
      }
      // An explicit session binding is also a conversation-level statement: a
      // workspace switch queued while the session was being adopted must not be
      // silently overwritten by the binding that started before it.
      assertConversationCurrent();
      if (this.conversationDirectoryFor(id).enabled || preserveBotWorkspace) {
        if (!preserveBotWorkspace
          && !(await sameWorkspacePath(workspace, this.conversationWorkspaceFor(id, conversationKey)))) {
          throw workspaceManualEditDisabled();
        }
        assertConversationCurrent();
        await setSession(conversationKey, sessionId);
        assertConversationCurrent();
        return {
          workspace, sessionId,
          generation: this.#generations.get(id),
          conversationGeneration,
        };
      }
      const sameWorkspace = await sameWorkspacePath(workspace, this.workspaceFor(id));
      const botWorkspaceBefore = this.#workspaces[id];
      // 跨目录采纳（!sameWorkspace）时的绑定处置结果；返回值要带出去给回执用。
      let transition = null;
      const previousOverrides = this.#conversationWorkspaces[id];
      const override = previousOverrides?.[conversationKey];
      const clearsOverride = override !== undefined && !(await sameWorkspacePath(workspace, override));
      assertConversationCurrent();
      if (!sameWorkspace || clearsOverride) {
        if (sameWorkspace && typeof clearSession !== 'function') {
          throw new TypeError('clearSession is required to reconcile a conversation workspace');
        }
        const previous = botWorkspaceBefore;
        const eventId = createWorkspaceEventId();
        const event = {
          source,
          botId: id,
          fromWorkspace: previous ?? null,
          toWorkspace: workspace,
          actorChatId,
          actorMessageId,
          eventId,
        };
        if (clearsOverride) {
          // /session keeps its bot-default semantics, but cannot leave this
          // conversation pinned to a different cwd from the adopted Session.
          // Publish the new fence to the scope before any asynchronous work.
          conversationGeneration = this.publishConversationWorkspaceSwitch(id, conversationKey);
          onConversationGeneration?.(conversationGeneration);
        }
        assertConversationCurrent();
        if (!sameWorkspace) {
          // 跨目录采纳 /session：采纳会话本身要换 bot 默认目录，但会话绑定
          // 仍按「只影响发起处」处理——只清本话题，其余绑定原地保留。
          transition = await this.#transitionSessionBindings({
            id,
            mode: this.#switchModeOf({ switchScope, clearScopes: [conversationKey] }),
            clearKeys: clearScopes ?? [conversationKey],
            clearSessions,
            clearSession,
            carryRetainedBindings,
            onTransitionStarted: ({ generationBefore, generationAfter, clearKeys }) => (
              this.#logSwitchEvent('workspace.switch.begin', {
                ...event,
                stage: 'adopt',
                generationBefore,
                generationAfter,
                clearedKeys: clearKeys,
                retainedCount: null,
              })
            ),
          });
        } else {
          await clearSession(conversationKey);
        }
        assertConversationCurrent();
        if (!sameWorkspace) this.#workspaces[id] = workspace;
        if (clearsOverride) {
          const next = { ...previousOverrides };
          delete next[conversationKey];
          if (Object.keys(next).length) this.#conversationWorkspaces[id] = next;
          else delete this.#conversationWorkspaces[id];
        }
        try {
          await this.#persist();
        } catch (error) {
          // Session mappings stay cleared and the advanced generation stays
          // fenced. Restoring either could pair an old session with a state
          // transition whose durable outcome is unknown.
          this.#workspaces[id] = previous;
          if (clearsOverride) this.#conversationWorkspaces[id] = previousOverrides;
          if (transition) {
            await this.#logSwitchEvent('workspace.switch.rollback', {
              ...event,
              stage: 'adopt',
              generationBefore: transition.generationBefore,
              generationAfter: transition.generationAfter,
              clearedKeys: transition.clearedKeys,
              retainedCount: transition.retainedCount,
            });
          }
          throw error;
        }
        if (transition) {
          await this.#logSwitchEvent('workspace.switch.commit', {
            ...event,
            stage: 'adopt',
            generationBefore: transition.generationBefore,
            generationAfter: transition.generationAfter,
            clearedKeys: transition.clearedKeys,
            retainedCount: transition.retainedCount,
          });
        }
      }

      // This write remains inside the same bot transition as the workspace
      // mutation, so another switch or bind cannot interleave between them.
      assertConversationCurrent();
      await setSession(conversationKey, sessionId);
      assertConversationCurrent();
      return {
        workspace,
        sessionId,
        generation: this.#generations.get(id),
        conversationGeneration,
        // 采纳的会话落在另一个目录时 bot 默认目录也跟着换了：回执据此补上
        // 「影响范围仅本话题 / 下一条消息新建会话」的说明。
        botWorkspaceChanged: !sameWorkspace,
        previousWorkspace: botWorkspaceBefore ?? null,
        switchScope: transition?.mode ?? null,
        clearedKeys: transition?.clearedKeys ?? null,
      };
    });
  }

  /**
   * 显式作废该机器人的全部会话绑定（不是工作区切换）：这里清空是语义本身，
   * 因此保留旧行为，只补一条事件日志说明「不是切换清掉的」。
   */
  async invalidateSessions(botId, { clearSessions, source = 'invalidate:sessions' } = {}) {
    const id = botIdOf(botId);
    return this.#enqueue(id, async () => {
      const generationBefore = this.generationFor(id);
      this.#generations.set(id, this.#freshGeneration());
      await clearSessions?.();
      await this.#logSwitchEvent('workspace.switch.commit', {
        source,
        stage: 'invalidate',
        botId: id,
        fromWorkspace: this.#workspaces[id] ?? null,
        toWorkspace: this.#workspaces[id] ?? null,
        generationBefore,
        generationAfter: this.generationFor(id),
        clearedKeys: ['*'],
        retainedCount: 0,
        eventId: createWorkspaceEventId(),
      });
    });
  }

  /**
   * Fence one lifecycle and return the opaque token required to abort/finish it.
   *
   * 删除机器人时清空它的全部会话绑定是语义本身（机器人已不存在），所以这里
   * 保持旧行为，只记录一条事件日志：事后排查「某话题为什么变新会话」时，
   * 必须能把「机器人被删除 → 绑定被清」和「切换把别人的绑定清了」区分开。
   */
  async beginRemoval(botId, { clearSessions, source = 'bot:remove' } = {}) {
    const id = botIdOf(botId);
    return this.#enqueue(id, async () => {
      const existing = this.#removals.get(id);
      if (existing) return existing;
      const transaction = Object.freeze({});
      this.#removals.set(id, transaction);
      this.#removalDetails.set(transaction, {
        botId: id,
        incarnation: this.incarnationFor(id),
      });
      const generationBefore = this.generationFor(id);
      this.#generations.set(id, this.#freshGeneration());
      try {
        await clearSessions?.();
      } catch (error) {
        if (this.#removals.get(id) === transaction) this.#removals.delete(id);
        throw error;
      }
      await this.#logSwitchEvent('workspace.switch.commit', {
        source,
        stage: 'remove',
        botId: id,
        fromWorkspace: this.#workspaces[id] ?? null,
        toWorkspace: null,
        generationBefore,
        generationAfter: this.generationFor(id),
        clearedKeys: ['*'],
        retainedCount: 0,
        eventId: createWorkspaceEventId(),
      });
      return transaction;
    });
  }

  /** Re-open only the lifecycle represented by transaction; stale tokens are no-ops. */
  async abortRemoval(transaction) {
    const { botId: id } = this.#removalDetailsFor(transaction);
    return this.#enqueue(id, async () => {
      if (this.#removals.get(id) !== transaction) return false;
      this.#removals.delete(id);
      if (Object.hasOwn(this.#workspaces, id)) {
        this.#generations.set(id, this.#freshGeneration());
        if (!this.#incarnations.has(id)) {
          this.#incarnations.set(id, this.#freshIncarnation());
        }
      }
      return true;
    });
  }

  /** Retire only the lifecycle represented by transaction; stale tokens are no-ops. */
  async finishRemoval(transaction) {
    const { botId: id, incarnation } = this.#removalDetailsFor(transaction);
    return this.#enqueue(id, async () => {
      if (this.#removals.get(id) !== transaction) {
        return { removed: false, persisted: true, error: null, stale: true };
      }
      if (this.incarnationFor(id) !== incarnation) {
        this.#removals.delete(id);
        return { removed: false, persisted: true, error: null, stale: true };
      }
      this.#removals.delete(id);
      return this.#retireCurrentIncarnation(id);
    });
  }

  /** Commit the workspace lifecycle after the config store durably removed a bot. */
  async retireAfterConfigCommit(botId) {
    const id = botIdOf(botId);
    return this.#enqueue(id, async () => {
      this.#removals.delete(id);
      return this.#retireCurrentIncarnation(id);
    });
  }

  /** A failed retirement must reach disk before the same config ID can be rebound. */
  flushPendingRemoval(botId) {
    if (!this.#dirtyRemovals.has(botId)) return undefined;
    return this.#enqueue(botId, async () => {
      if (this.#dirtyRemovals.has(botId)) await this.#persistCurrentDocument();
    });
  }

  async remove(botId) {
    const result = await this.retireAfterConfigCommit(botId);
    if (result.error) throw result.error;
    return result.removed;
  }

  async reconcile(activeBotIds) {
    const active = new Set([...activeBotIds].map(botIdOf));
    const candidates = new Set([
      ...Object.keys(this.#workspaces),
      ...Object.keys(this.#agentPresets),
      ...Object.keys(this.#models),
      ...Object.keys(this.#workspaceModels),
      ...Object.keys(this.#modelOptions),
      ...Object.keys(this.#aliases),
      ...Object.keys(this.#busyMessageModes),
      ...Object.keys(this.#contextEnhancement),
      ...Object.keys(this.#deliveryTargets),
      ...Object.keys(this.#accessPolicies),
      ...Object.keys(this.#conversationWorkspaces),
      ...Object.keys(this.#conversationDirectories),
      ...Object.keys(this.#sessionDirectories),
      ...this.#dirtyRemovals,
    ]);
    for (const botId of candidates) {
      if (!active.has(botId)) await this.remove(botId);
    }
  }

  decorateStatus(status) {
    if (!status || typeof status !== 'object' || !Array.isArray(status.bots)) return status;
    return {
      ...status,
      conversationDirectory: this.#conversationDirectory ? { ...this.#conversationDirectory } : null,
      bots: status.bots.map((bot) => bot?.botId
        ? {
          ...bot,
          ...(this.aliasFor(bot.botId) ? { bot: withBotAlias(bot.bot, this.aliasFor(bot.botId)) } : {}),
          workspace: this.workspaceFor(bot.botId),
          // 与 IM 助手中心工作区入口同一门禁：未绑定通知工作区 → false，设置页
          // 据此锁定工作区编辑器，与命令/管理页的服务端守卫口径一致。
          workspaceSwitchAllowed: this.hasNotificationBinding(bot.botId),
          conversationDirectory: this.conversationDirectoryFor(bot.botId),
          conversationDirectoryOverride: this.conversationDirectoryOverrideFor(bot.botId),
          agentPreset: this.agentPresetFor(bot.botId),
          model: this.modelFor(bot.botId),
          modelOptions: this.modelOptionsFor(bot.botId),
          contextEnhancement: this.contextEnhancementFor(bot.botId),
          busyMessageMode: this.busyMessageModeFor(bot.botId),
          accessPolicy: this.accessPolicyFor(bot.botId),
        }
        : bot),
    };
  }

  #freshGeneration() {
    const generation = this.#nextGeneration;
    this.#nextGeneration += 1;
    return generation;
  }

  #freshIncarnation() {
    const incarnation = this.#nextIncarnation;
    this.#nextIncarnation += 1;
    return incarnation;
  }

  #freshConversationGeneration() {
    const generation = this.#nextConversationGeneration;
    this.#nextConversationGeneration += 1;
    return generation;
  }

  /**
   * 切换工作区时对「已登记会话绑定」的处置，是「切换只影响发起处」这条语义的
   * 核心动作，必须在 #persist 之前完成。按「本次有没有键要清」分两条路：
   *
   * A. 一个键都不用清（mode='topic' 且 clearKeys 为空——GUI 改目录、启动归位
   *    这类没有「发起话题」的切换）：**完全不动代际**，不推进、不 carry，直接
   *    返回 generationBefore === generationAfter 的结果。理由：没有要失效的键
   *    = 没有任何会话需要作废；代际只用来让「切换前解析出来的句柄」失效
   *    （见 scope 里 sessionExists 的 isCurrentSession 代理），而这里一个绑定
   *    都不该失效。推进代际只会让该机器人所有已有绑定「无故失效」——scope 的
   *    sessionExists / sessionFor 一律按 entry.generation !== 当前代际 判过期，
   *    于是每条老话题的下一条消息都新建会话，换个机制重演「切一个地方、别的
   *    全变新会话」的 bug，与「只影响发起处」冲突。begin/commit 事件照写，
   *    两个代际字段相等，日志消费方据此区分「无绑定受影响」与「没发生切换」。
   *
   * B. 有键要清：走原来的三步——
   *   1. 先推进代际——代际一变，任何在本次切换之前解析出来的会话句柄都自动失效，
   *      排队中的旧写入无法把旧目录的会话写回新目录；
   *   2. 再把「不受影响」的绑定原地重戳到新代际（carryRetainedBindings）：否则
   *      代际一变它们的绑定就等同被清掉——这正是旧实现「切一个话题、别的全变
   *      新会话」的根因；
   *   3. 最后只清掉发起处的那几个 key（mode='topic'），或清空全部绑定
   *      （mode='all'，旧行为，由回滚开关打开）。
   *
   * 回滚语义（与调用方的 workspace 回滚配套）：只有 #workspaces 记录会回滚；
   * 代际不回退、已重戳的保留绑定不回退——「代际已推进」是防止旧会话写回的
   * 唯一保证，而保留绑定本来就应该继续有效。发起处被清掉的绑定同样不回滚
   * （旧行为也是如此：清理完成但落盘失败时只回滚 workspace）。
   *
   * `onTransitionStarted` 只在「切换真的开始了」这一刻通知一次（无论代际变没变），
   * 名字是中性的：A 分支里代际并没有推进，叫 onGenerationAdvanced 会误导。
   */
  async #transitionSessionBindings({
    id,
    mode,
    clearKeys,
    clearSessions,
    clearSession,
    carryRetainedBindings,
    onTransitionStarted,
  }) {
    const generationBefore = this.generationFor(id);
    const keys = [...new Set((clearKeys ?? []).filter((key) => typeof key === 'string' && key))];
    if (mode !== 'all' && keys.length === 0) {
      // 无键要清：代际原地不动（generationAfter === generationBefore），绑定全部
      // 继续有效，下一条消息仍然复用原会话。保留数量填 null 而不是 0：0 会被
      // 读成「全都清掉了」，而这里实际是「本次切换没触碰任何绑定」；代际未变
      // 也就不需要统计谁被保留（人人都是原样保留），故不再回调 carry。
      await onTransitionStarted?.({
        generationBefore, generationAfter: generationBefore, mode, clearKeys: [],
      });
      return {
        mode,
        generationBefore,
        generationAfter: generationBefore,
        clearedKeys: [],
        retainedCount: null,
      };
    }
    // 有键要清：先推进代际，和旧实现同一顺序与理由（见 setWorkspace 的原注释）。
    this.#generations.set(id, this.#freshGeneration());
    const generationAfter = this.generationFor(id);
    // begin 事件在「代际已推进、绑定尚未动」这一刻写：既拿到切换前后两个代际，
    // 又能证明切换真的开始了（而不是只在落盘阶段失败）。
    await onTransitionStarted?.({
      generationBefore, generationAfter, mode,
      clearKeys: mode === 'all' ? ['*'] : keys,
    });
    if (mode === 'all') {
      await clearSessions?.();
      return {
        mode, generationBefore, generationAfter, clearedKeys: ['*'], retainedCount: 0,
      };
    }
    const carried = await carryRetainedBindings?.({ generation: generationAfter, clearedKeys: keys });
    for (const key of keys) {
      await clearSession?.(key);
    }
    return {
      mode,
      generationBefore,
      generationAfter,
      clearedKeys: keys,
      retainedCount: Number.isSafeInteger(carried?.retainedCount) ? carried.retainedCount : null,
    };
  }

  /**
   * 解析这次切换的处置模式。两个新参数都没传 = 老调用方，保持旧行为（清空
   * 全部绑定），这样仓库外的调用方与既有测试不受影响。
   */
  #switchModeOf({ switchScope, clearScopes } = {}) {
    if (switchScope === undefined && clearScopes === undefined) return 'all';
    return normalizeWorkspaceSwitchScope(switchScope ?? DEFAULT_WORKSPACE_SWITCH_SCOPE);
  }

  /** 一行一条的工作区切换事件日志（写失败只 warn，见 workspace-event-log.mjs）。 */
  async #logSwitchEvent(event, entry) {
    await appendWorkspaceEvent({ event, ...entry }, {
      path: this.#workspaceEventsPath,
      logger: this.#logger,
    });
  }

  /** 事件回调属于旁路通知：失败只记录，绝不影响已经提交的切换。 */
  #notifyCommitted(onCommitted, summary) {
    if (typeof onCommitted !== 'function') return;
    try {
      onCommitted(summary);
    } catch (error) {
      const warn = typeof this.#logger?.warn === 'function'
        ? this.#logger.warn.bind(this.#logger)
        : console.warn;
      warn(`[dsh-im] workspace switch listener failed for bot ${summary?.botId ?? 'unknown'}: ${error?.message ?? error}`);
    }
  }

  #removalDetailsFor(transaction) {
    if (!transaction || typeof transaction !== 'object') {
      throw new TypeError('Invalid workspace removal transaction');
    }
    const details = this.#removalDetails.get(transaction);
    if (!details) throw new TypeError('Invalid workspace removal transaction');
    return details;
  }

  async #retireCurrentIncarnation(id) {
    const hadWorkspace = Object.hasOwn(this.#workspaces, id);
    const hadPreset = Object.hasOwn(this.#agentPresets, id);
    const hadModel = Object.hasOwn(this.#models, id);
    const hadWorkspaceModels = Object.hasOwn(this.#workspaceModels, id);
    const hadModelOptions = Object.hasOwn(this.#modelOptions, id);
    const hadAlias = Object.hasOwn(this.#aliases, id);
    const hadMessageMode = Object.hasOwn(this.#busyMessageModes, id);
    const hadContextEnhancement = Object.hasOwn(this.#contextEnhancement, id);
    const hadDeliveryTargets = Object.hasOwn(this.#deliveryTargets, id);
    const hadDsBotBindings = Object.hasOwn(this.#dsBotBindings, id);
    const hadAccessPolicy = Object.hasOwn(this.#accessPolicies, id);
    const hadConversationWorkspaces = Object.hasOwn(this.#conversationWorkspaces, id);
    const hadDirectoryRecords = Object.hasOwn(this.#conversationDirectories, id) || Object.hasOwn(this.#sessionDirectories, id);
    const needsCleanup = hadWorkspace || hadPreset || hadModel || hadWorkspaceModels || hadModelOptions || hadAlias || hadContextEnhancement
      || hadDeliveryTargets || hadDsBotBindings || hadAccessPolicy || hadConversationWorkspaces || hadMessageMode
      || hadDirectoryRecords
      || this.#dirtyRemovals.has(id);
    delete this.#workspaces[id];
    delete this.#agentPresets[id];
    delete this.#models[id];
    delete this.#workspaceModels[id];
    delete this.#modelOptions[id];
    delete this.#aliases[id];
    delete this.#busyMessageModes[id];
    delete this.#contextEnhancement[id];
    delete this.#deliveryTargets[id];
    delete this.#dsBotBindings[id];
    delete this.#accessPolicies[id];
    delete this.#conversationWorkspaces[id];
    delete this.#conversationDirectories[id];
    delete this.#sessionDirectories[id];
    this.#generations.delete(id);
    this.#incarnations.delete(id);
    if (!needsCleanup) return {
      removed: false, persisted: true, error: null, stale: false,
    };
    try {
      await this.#persistCurrentDocument();
      return {
        removed: hadWorkspace, persisted: true, error: null, stale: false,
      };
    } catch (error) {
      this.#dirtyRemovals.add(id);
      return {
        removed: hadWorkspace, persisted: false, error, stale: false,
      };
    }
  }

  async #enqueue(botId, operation) {
    const queued = this.#writeQueue.then(operation, operation);
    // 写操作落定即 bump 配置代际：内存状态在这条 Promise 落定前已经换好，所以
    // 之后任何一次读都会看到新状态，这时再作废缓存绝不会把旧值当新值缓存下来。
    // 失败也 bump（内存状态可能已经变了），一致性优先于「少一次缓存失效」。
    const settle = () => { this.#revision += 1; };
    const settled = queued.then(settle, settle);
    this.#writeQueue = settled;
    this.#botQueues.set(botId, settled);
    void settled.finally(() => {
      if (this.#botQueues.get(botId) === settled) this.#botQueues.delete(botId);
    });
    return queued;
  }

  /**
   * 配置代际（只读、纯同步）：任何写操作落定后自增。事件通知的进程级缓存用它
   * 判断「上一轮算出来的判定还能不能用」，见 delivery-service 的
   * #notificationConfigInputs。
   */
  revision() {
    return this.#revision;
  }

  async #persist(
    contextEnhancement = this.#contextEnhancement,
    deliveryTargets = this.#deliveryTargets,
    version = this.#version,
    accessPolicies = this.#accessPolicies,
    aliases = this.#aliases,
    conversationWorkspaces = this.#conversationWorkspaces,
    busyMessageModes = this.#busyMessageModes,
    dsBotBindings = this.#dsBotBindings,
    conversationDirectory = this.#conversationDirectory,
    conversationDirectories = this.#conversationDirectories,
    sessionDirectories = this.#sessionDirectories,
    notifications = this.#notifications,
  ) {
    await writeStoredDocument(this.#path, storedDocument({
      version,
      workspaces: this.#workspaces,
      conversationWorkspaces,
      agentPresets: this.#agentPresets,
      models: this.#models,
      workspaceModels: this.#workspaceModels,
      modelOptions: this.#modelOptions,
      contextEnhancement,
      deliveryTargets,
      dsBotBindings,
      accessPolicies,
      notifications,
      aliases,
      busyMessageModes,
      conversationDirectory,
      conversationDirectories,
      sessionDirectories,
    }));
    this.#dirtyRemovals.clear();
  }

  async #persistCurrentDocument() {
    if (Object.keys(this.#workspaces).length > 0
      || Object.keys(this.#agentPresets).length > 0
      || Object.keys(this.#models).length > 0
      || Object.keys(this.#workspaceModels).length > 0
      || Object.keys(this.#modelOptions).length > 0
      || Object.keys(this.#aliases).length > 0
      || Object.keys(this.#busyMessageModes).length > 0
      || Object.keys(this.#contextEnhancement).length > 0
      || Object.keys(this.#deliveryTargets).length > 0
      || Object.keys(this.#dsBotBindings).length > 0
      || Object.keys(this.#accessPolicies).length > 0
      || Object.keys(this.#notifications).length > 0
      || Object.keys(this.#conversationWorkspaces).length > 0) {
      await this.#persist();
      return;
    }
    try {
      const parent = await stat(dirname(this.#path));
      if (!parent.isDirectory()) {
        const error = new Error('workspace config parent is not a directory');
        error.code = 'ENOTDIR';
        throw error;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.#dirtyRemovals.clear();
      return;
    }
    try {
      await unlink(this.#path);
      this.#dirtyRemovals.clear();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.#dirtyRemovals.clear();
    }
  }
}

function resolveAgentPresetCatalog(catalog) {
  if (!catalog) return null;
  const value = typeof catalog === 'function' ? catalog() : catalog;
  return value && typeof value.then === 'function'
    ? value.then(normalizeAgentPresetCatalog)
    : normalizeAgentPresetCatalog(value);
}

function resolveModelCatalog(catalog, options) {
  if (!catalog) return null;
  const value = typeof catalog === 'function' ? catalog(options) : catalog;
  return value && typeof value.then === 'function'
    ? value.then(normalizeModelCatalog)
    : normalizeModelCatalog(value);
}

function unavailableAgentPreset() {
  const error = new Error('Agent Preset 不存在或不可用。');
  error.code = 'agent-preset-unavailable';
  return error;
}

function unavailableModel() {
  const error = new Error('模型不存在或不可用。');
  error.code = 'model-selection-unavailable';
  return error;
}

function notAllowedModel() {
  const error = new Error('该模型不在机器人的可选模型列表内，请选择列表内的模型。');
  error.code = 'model-not-allowed';
  return error;
}

/**
 * 把原始模型目录裁剪到机器人的「可选模型列表」内。options 为空（未配置）时
 * 原样返回；目录损坏时也原样返回（目录查询失败保持现状，不因该配置把模型
 * 判成不可用）。当前会话模型不在列表内时，目录上附带 modelOptionsRestricted
 * 标记，供 /models 与模型列表卡标注「当前模型不在可选列表」，避免误报成
 * 「模型不可用」。
 */
function restrictModelCatalog(catalog, options) {
  if (!options || options.length === 0) return catalog;
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) return catalog;
  const allowed = new Set(options);
  const currentProvider = catalog.current && typeof catalog.current.provider === 'string'
    ? catalog.current.provider : null;
  const currentModel = catalog.current && typeof catalog.current.model === 'string'
    ? catalog.current.model : null;
  const currentId = currentProvider && currentModel ? `${currentProvider}/${currentModel}` : null;
  const groups = [];
  let currentListed = false;
  for (const group of catalog.groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.models)) return catalog;
    const models = group.models.filter((model) => {
      // 「全部」哨兵按 provider 展开：目录里现在以及保存配置后新增的模型都算
      // 允许，不依赖保存时的目录快照。
      const matches = model && typeof model === 'object'
        && typeof model.id === 'string'
        && modelOptionsAllowed(allowed, group.id, model.id);
      if (matches && currentId !== null && `${group.id}/${model.id}` === currentId) {
        currentListed = true;
      }
      return matches;
    });
    // 保留仍可选到模型的分组；分组名只在目录渲染时使用，空分组只会制造噪音。
    if (models.length > 0) groups.push({ ...group, models });
  }
  return {
    ...catalog,
    groups,
    // 当前模型不在目录里但被「全部」哨兵覆盖时，不算被排除（避免误报
    // 「当前模型不在可选列表」）；目录查询失败/无 current 维持原语义。
    ...(currentId !== null && !currentListed
      && !modelOptionsAllowed(allowed, currentProvider, currentModel)
      ? { modelOptionsRestricted: true } : {}),
  };
}

function assertCurrentBotScope(isCurrentScope) {
  if (isCurrentScope()) return;
  const error = new Error('找不到要修改的机器人。');
  error.code = 'workspace-bot-not-found';
  throw error;
}

function decorateResult(workspaces, result, agentPresetCatalogSource, modelCatalogSource) {
  const decorate = (value) => {
    const decorated = workspaces.decorateStatus(value);
    if ((!agentPresetCatalogSource && !modelCatalogSource)
      || !decorated || typeof decorated !== 'object') return decorated;
    const attachCatalogs = ([agentPresetCatalog, modelCatalog]) => ({
      ...decorated,
      ...(agentPresetCatalog ? { agentPresetCatalog } : {}),
      ...(modelCatalog ? { modelCatalog } : {}),
    });
    const catalogs = [
      resolveAgentPresetCatalog(agentPresetCatalogSource),
      resolveModelCatalog(modelCatalogSource),
    ];
    return catalogs.some((catalog) => catalog && typeof catalog.then === 'function')
      ? Promise.all(catalogs).then(attachCatalogs)
      : attachCatalogs(catalogs);
  };
  return result && typeof result.then === 'function'
    ? result.then(decorate)
    : decorate(result);
}

function targetStatus(controller) {
  return Promise.resolve(controller.status());
}

/** Observe durable removals and finish failed cleanup before a same-ID config save. */
export function observeBotWorkspaceRemovals(
  configStore,
  {
    workspaces,
    method = 'remove',
    botIdFromRemoved = (removed) => removed?.botId,
    saveMethod = 'save',
    botIdFromSave = (config) => config?.botId,
  },
) {
  if (!configStore || !workspaces || typeof configStore[method] !== 'function') {
    throw new TypeError('configStore removal observer dependencies are required');
  }
  return new Proxy(configStore, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === method) {
        return async (...args) => {
          const removed = await value.apply(target, args);
          const botId = removed ? botIdFromRemoved(removed, args) : null;
          if (botId) {
            const cleanup = await atConnectionStage('workspace.cleanup', () => workspaces.retireAfterConfigCommit(botId), 'workspace-config');
            if (cleanup?.error) throw connectionStageError(cleanup.error, 'workspace.cleanup', 'workspace-config');
          }
          return removed;
        };
      }
      if (property === saveMethod && typeof value === 'function') {
        return (...args) => {
          const cleanup = workspaces.flushPendingRemoval(botIdFromSave(args[0], args));
          return cleanup ? cleanup.then(() => value.apply(target, args)) : value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function createBotWorkspaceScope(
  harness,
  { botId, workspaces, state, agentPresetCatalog, dsBot, workspaceSwitchScope } = {},
) {
  if (!harness || !workspaces || !state) throw new TypeError('harness, workspaces, and state are required');
  const incarnation = workspaces.incarnationFor(botId);
  // 切换工作区时「只影响发起处」还是「清空全部」（回滚开关）。默认新行为；
  // 值由调用方按「bot 配置 > 渠道/全局配置 > 默认」解析后传进来。
  const switchScope = normalizeWorkspaceSwitchScope(workspaceSwitchScope);
  const isCurrentScope = () => workspaces.has(botId)
    && workspaces.incarnationFor(botId) === incarnation;
  // 该机器人的「可选模型列表」；未配置为 null。过期的 scope 一律视为未配置：
  // 读写路径各自还有 isCurrentScope 断言兜底。
  const allowedModels = () => (isCurrentScope()
    ? workspaces.modelOptionsFor?.(botId) ?? null
    : null);
  // 工作区模型记忆的钥匙解析：会话所在工作区（conversationWorkspaceFor 含
  // 默认工作区回退）；开启 groupByAgentPreset 且选了预设、又没有会话级目录
  // 覆盖时，新会话实际落在 presets/<id> 分组目录——记忆钥匙必须与之一致，
  // 否则分组模式下写入的记忆永远读不回来。只算路径，不建目录、不发 RPC。
  const memoryWorkspaceFor = async (conversationKey) => {
    const base = workspaces.conversationWorkspaceFor(botId, conversationKey);
    const agentPreset = workspaces.agentPresetFor(botId);
    if (workspaces.groupsByAgentPreset?.(botId) && agentPreset
      && !workspaces.hasConversationWorkspaceOverride(botId, conversationKey)
      && typeof target.isUngroupedWorkspace === 'function'
      && await target.isUngroupedWorkspace(base)) {
      return join(base, 'presets', agentPreset);
    }
    return base;
  };
  // 新会话默认模型：该 (bot, workspace) 的工作区记忆 > bot 级记忆 > 默认。
  // 候选都必须落在「可选模型列表」内（列表可能在其记忆写入后被收紧）：
  // 工作区记忆被排除时逐级回退，绝不把列表外模型塞给新会话。
  // createSession 与只读属性 nextSessionModel 共用这一份判定，回执里写的模型
  // 才不会和真正建会话时选的模型各算一套。
  const resolveNewSessionModel = (workspace) => {
    const allowed = allowedModels();
    const fits = (candidate) => candidate && (!allowed
      || modelOptionsAllowed(allowed, candidate.provider, candidate.model));
    const workspaceMemory = workspaces.workspaceModelFor(botId, workspace);
    if (fits(workspaceMemory)) return { selection: { ...workspaceMemory }, source: 'workspace' };
    const botMemory = workspaces.modelFor(botId);
    if (fits(botMemory)) return { selection: { ...botMemory }, source: 'bot' };
    return null;
  };
  const dsBinding = (key) => workspaces.dsBotBindingFor?.(botId, key);
  const assertNoDsBinding = (key) => {
    if (dsBinding(key)) {
      throw deliveryTargetError('ds-bot-bound', t('请先在“绑定 DS Bot”中解除绑定，再切换会话或工作目录。'));
    }
  };
  const presetSettings = async (catalog = agentPresetCatalog) => {
    let normalizedCatalog;
    try {
      normalizedCatalog = await resolveAgentPresetCatalog(catalog)
        ?? normalizeAgentPresetCatalog(null);
    } catch (error) {
      assertCurrentBotScope(isCurrentScope);
      throw error;
    }
    assertCurrentBotScope(isCurrentScope);
    return {
      agentPreset: workspaces.agentPresetFor(botId),
      agentPresetCatalog: normalizedCatalog,
    };
  };
  const sessionGenerations = new Map();
  // A conversation-level switch/clear publishes an opaque mask token before it
  // starts its asynchronous work, so a bind or prompt that was already resolved
  // for that conversation is rejected instead of running in the old workspace.
  // The store keeps the same token as the conversation's generation, so the
  // scope marker and the durable generation never disagree.
  const conversationSwitchMasks = new Map();
  // The in-flight switch of each conversation, so a message that starts while
  // /conv is still committing waits for the new workspace instead of resolving
  // a session in the old one.
  const pendingConversationSwitches = new Map();

  function trackConversationSwitch(conversationKey, promise) {
    pendingConversationSwitches.set(conversationKey, promise);
    return promise.finally(() => {
      if (pendingConversationSwitches.get(conversationKey) === promise) {
        pendingConversationSwitches.delete(conversationKey);
        if (isCurrentScope()) refreshRetainedSession(conversationKey);
      }
    });
  }

  function currentConversationGeneration(conversationKey) {
    // The store reports "no override recorded yet" as null; map it to an opaque
    // token so "before the first switch" is still a comparable state.
    const generation = workspaces.conversationGenerationFor(botId, conversationKey);
    return generation ?? 0;
  }

  function maskConversationSwitch(conversationKey, token) {
    if (!conversationKey) return;
    conversationSwitchMasks.set(
      conversationKey,
      token === undefined ? currentConversationGeneration(conversationKey) : token,
    );
  }

  function conversationGenerationIsStale(conversationKey, expected) {
    if (typeof conversationKey !== 'string' || !conversationKey) return false;
    const mask = conversationSwitchMasks.get(conversationKey);
    if (mask !== undefined && mask !== currentConversationGeneration(conversationKey)) {
      return true;
    }
    if (expected === undefined) return false;
    return expected !== currentConversationGeneration(conversationKey);
  }

  function generationIsStale(entry, conversationKey = entry?.conversationKey) {
    return Boolean(entry)
      && ((entry.generation !== undefined && entry.generation !== workspaces.generationFor(botId))
        || (entry.conversationKey === conversationKey
          && conversationGenerationIsStale(conversationKey, entry.conversationGeneration)));
  }

  /**
   * 把「不受本次切换影响」的会话绑定原地重戳到新代际——这是「其他话题保留
   * 原目录」真正落地的动作（store 侧的 #transitionSessionBindings 在推进代际
   * 之后、清掉发起处之前调用它）。
   *
   * 为什么必须重戳：scope 的会话句柄按 (sessionId → {generation, ...}) 记账，
   * `sessionExists` / `sessionFor` 只要发现 entry.generation 和机器人当前代际
   * 不一致就判定为过期——不重戳的话，代际一推进，所有绑定都等同被清掉，
   * 「保留」就只是一句空话。
   *
   * 判定为保留的绑定只重戳 generation / conversationGeneration / conversationKey
   * 这三个记账字段：保留的是「这个会话句柄对这条对话仍然有效」，而不是复制一份
   * 目录归属——store 里根本没有 per-binding 的 workspace 字段可写，绑定的目录
   * 由它指向的会话自己决定。
   *
   * 只动内存：绑定的持久形态（state.sessions: key → sessionId）一个字都不改，
   * 因此不需要新增 state 白名单字段，也就没有「下次 persist 丢字段」的风险。
   */
  function carryRetainedBindings({ generation, clearedKeys = [] } = {}) {
    if (!isCurrentScope() || !Number.isSafeInteger(generation)) return { retainedCount: 0 };
    const snapshot = typeof state.snapshot === 'function' ? state.snapshot() : null;
    const sessions = snapshot?.sessions;
    if (!sessions || typeof sessions !== 'object') return { retainedCount: 0 };
    const cleared = new Set(Array.isArray(clearedKeys) ? clearedKeys : []);
    let retainedCount = 0;
    for (const [key, sessionId] of Object.entries(sessions)) {
      if (cleared.has(key) || typeof sessionId !== 'string' || !sessionId) continue;
      const entry = sessionGenerations.get(sessionId);
      sessionGenerations.set(sessionId, {
        ...(entry ?? {}),
        generation,
        conversationKey: entry?.conversationKey ?? key,
        conversationGeneration: currentConversationGeneration(key),
      });
      retainedCount += 1;
    }
    return { retainedCount };
  }

  /**
   * Refresh provenance only for a mapping that survived an unchanged/failed
   * switch. Removed mappings and pending creates retain their old fence, so a
   * delayed setSession cannot resurrect them after the switch finishes.
   */
  function refreshRetainedSession(conversationKey) {
    const sessionId = state.sessionFor?.(conversationKey);
    const entry = sessionGenerations.get(sessionId);
    if (entry?.conversationKey === conversationKey
      && entry.generation === workspaces.generationFor(botId)) {
      sessionGenerations.set(sessionId, {
        ...entry,
        conversationGeneration: currentConversationGeneration(conversationKey),
      });
    }
  }

  async function conversationSessionMatchesWorkspace(conversationKey, workspace) {
    const sessionId = state.sessionFor?.(conversationKey);
    if (!sessionId) return true;
    let sessionWorkspace = sessionGenerations.get(sessionId)?.workspace;
    let matches = false;
    let unregistered = true;
    if (!sessionWorkspace && typeof harness.rpc === 'function') {
      // Read registration metadata only: adopting a Session is not a lookup.
      // Resolve by id before comparing real paths so symlink pins remain valid.
      const listed = await harness.rpc('workspace.list', {}, 30_000);
      if (!Array.isArray(listed?.items)) {
        throw new TypeError('Harness returned an invalid workspace list');
      }
      const owners = listed.items.filter((item) => Array.isArray(item?.sessionIds)
        && item.sessionIds.includes(sessionId));
      if (owners.length === 1 && typeof owners[0].path === 'string' && isAbsolute(owners[0].path)) {
        sessionWorkspace = owners[0].path;
      }
      unregistered = owners.length === 0;
    }
    if (!sessionWorkspace && unregistered && typeof harness.listWorkspaceSessions === 'function') {
      // After a restart, default IM sessions have no registry owner. Reuse
      // the read-only list, which also recognizes ungrouped default sessions.
      const listed = await harness.listWorkspaceSessions(await canonicalWorkspacePath(workspace));
      if (!Array.isArray(listed?.sessions)) {
        throw new TypeError('Harness returned an invalid workspace session list');
      }
      matches = listed.sessions.some((session) => session?.sessionId === sessionId);
    }
    if (sessionWorkspace) matches = await sameWorkspacePath(sessionWorkspace, workspace);
    if (state.sessionFor(conversationKey) !== sessionId) {
      throw workspaceSessionStale('The session binding changed while its workspace was being checked.');
    }
    return matches;
  }

  const scopedHarness = new Proxy(harness, {
    get(target, property) {
      if (property === 'resolveDsBotSession') {
        return async (key) => {
          assertCurrentBotScope(isCurrentScope);
          const binding = dsBinding(key);
          if (!binding) return null;
          if (!dsBot) throw deliveryTargetError('ds-bot-unavailable', 'DS Bot 当前不可用，请检查插件状态。');
          const bot = await dsBot.resolve(binding.dsBotId);
          if (!(await target.sessionExists(bot.sessionId))) {
            throw deliveryTargetError('ds-bot-not-found', 'DS Bot 的当前会话不可用。');
          }
          assertCurrentBotScope(isCurrentScope);
          if (dsBinding(key)?.dsBotId !== binding.dsBotId) throw workspaceSessionStale('DS Bot binding changed');
          if (state.sessionFor(key) !== bot.sessionId) await state.setSession(key, bot.sessionId);
          sessionGenerations.set(bot.sessionId, {
            generation: workspaces.generationFor(botId),
            conversationKey: key,
            conversationGeneration: currentConversationGeneration(key),
          });
          return bot.sessionId;
        };
      }
      if (property === 'agentPresetSettings') {
        return async (options = {}) => {
          options?.signal?.throwIfAborted();
          assertCurrentBotScope(isCurrentScope);
          const settings = await presetSettings();
          options?.signal?.throwIfAborted();
          return settings;
        };
      }
      if (property === 'updateAgentPreset') {
        return async (value, options = {}) => {
          options?.signal?.throwIfAborted();
          assertCurrentBotScope(isCurrentScope);
          const agentPreset = value === '--default' ? null : validateAgentPresetId(value);
          let catalog = null;
          if (agentPreset) {
            ({ agentPresetCatalog: catalog } = await presetSettings());
            options?.signal?.throwIfAborted();
            if (!catalog.items.some((item) => item.id === agentPreset)) {
              throw unavailableAgentPreset();
            }
          }
          if (workspaces.groupsByAgentPreset?.(botId)) {
            await ensurePresetWorkspace(target, workspaces.workspaceFor(botId), agentPreset, catalog, options);
            assertCurrentBotScope(isCurrentScope);
          }
          await workspaces.setAgentPreset(botId, agentPreset, { incarnation });
          assertCurrentBotScope(isCurrentScope);
          if (catalog) {
            return {
              agentPreset: workspaces.agentPresetFor(botId),
              agentPresetCatalog: catalog,
            };
          }
          try {
            return await presetSettings();
          } catch (error) {
            if (error?.code === 'workspace-bot-not-found') throw error;
            assertCurrentBotScope(isCurrentScope);
            return {
              agentPreset: workspaces.agentPresetFor(botId),
              agentPresetCatalog: normalizeAgentPresetCatalog(null),
            };
          }
        };
      }
      if (property === 'updateModel') {
        // 机器人级持久默认的 IM 写入口（scoped harness 已绑定 botId，多机器人
        // 场景不会写错对象）。与 Web 管理面板的 updateModel 同一套校验：模型
        // 必须落在实时目录里，reasoningEffort 必须被该模型支持；配置了「可选
        // 模型列表」的机器人还必须落在列表内（服务端强制，不只靠前端过滤）。
        // 5.8.9 起默认写入「工作区级记忆」：options.conversationKey 存在时按
        // 「当前机器人 + 该会话所在工作区」记账（conversationWorkspaceFor 已
        // 内置默认工作区回退），bot 级记忆原样保留作回退、不再被 IM 切换改写；
        // 不传 conversationKey 的调用（Web 面板共享路径走不到这里）维持 bot 级。
        return async (value, options = {}) => {
          options?.signal?.throwIfAborted();
          assertCurrentBotScope(isCurrentScope);
          const model = validateModelSelection(value);
          if (model) {
            const allowed = allowedModels();
            if (allowed && !modelOptionsAllowed(allowed, model.provider, model.model)) {
              throw notAllowedModel();
            }
            if (typeof target.listModels !== 'function') throw unavailableModel();
            const catalog = await resolveModelCatalog(
              target.listModels(options.signal ? { signal: options.signal } : {}),
            );
            options?.signal?.throwIfAborted();
            const entry = modelCatalogEntry(catalog, model);
            if (!entry) throw unavailableModel();
            if (model.reasoningEffort !== undefined
              && !entry.reasoning?.efforts?.some((effort) => effort.id === model.reasoningEffort)) {
              const error = new Error('当前模型不支持所选思考强度，请重新选择。');
              error.code = 'model-reasoning-unavailable';
              throw error;
            }
          }
          if (typeof options.conversationKey === 'string' && options.conversationKey) {
            const workspace = await memoryWorkspaceFor(options.conversationKey);
            await workspaces.setWorkspaceModel(botId, workspace, model, { incarnation });
            assertCurrentBotScope(isCurrentScope);
            return workspaces.workspaceModelFor(botId, workspace);
          }
          await workspaces.setModel(botId, model, { incarnation });
          assertCurrentBotScope(isCurrentScope);
          return workspaces.modelFor(botId);
        };
      }
      if (property === 'rememberedModel') {
        // 助手中心模型入口的「之前选中的模型」读取：当前会话所在工作区的记忆，
        // 被可选列表排除时回退 bot 级记忆（同样过滤），再退 null（调用方用
        // 目录 current 兜底）。只读、绝不抛出——卡片渲染不能被记忆读取打断。
        return async (options = {}) => {
          options?.signal?.throwIfAborted();
          if (!isCurrentScope()) return null;
          const allowed = allowedModels();
          const fitsAllowed = (candidate) => candidate && (!allowed
            || modelOptionsAllowed(allowed, candidate.provider, candidate.model));
          const workspace = await memoryWorkspaceFor(
            typeof options.conversationKey === 'string' && options.conversationKey
              ? options.conversationKey
              : null,
          );
          const candidates = [
            workspaces.workspaceModelFor(botId, workspace),
            workspaces.modelFor(botId),
          ];
          return candidates.find(fitsAllowed) ?? null;
        };
      }
      if (property === 'nextSessionModel') {
        // 只读：下一条消息新建会话时会选哪个模型（工作区记忆 > 机器人记忆）。
        // 与 createSession 共用 resolveNewSessionModel()，切换工作区的回执据此
        // 写明「下一条消息使用的模型」，与实际建会话的结果保持一致。
        // 两级记忆都没有时返回 null，调用方再退「部署默认模型」。
        return async (options = {}) => {
          options?.signal?.throwIfAborted();
          assertCurrentBotScope(isCurrentScope);
          const workspace = await memoryWorkspaceFor(
            typeof options?.conversationKey === 'string' && options.conversationKey
              ? options.conversationKey
              : null,
          );
          options?.signal?.throwIfAborted();
          return resolveNewSessionModel(workspace);
        };
      }
      if (property === 'currentBusyMessageMode') {
        return () => isCurrentScope() ? workspaces.busyMessageModeFor(botId) : 'queue';
      }
      if (property === 'currentWorkspace') {
        return () => {
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          return workspaces.workspaceFor(botId);
        };
      }
      if (property === 'workspaceSwitchAllowed') {
        // Read-only menu gate: a bot without a notification binding keeps the
        // workspace entry out of its assistant center. Never throws — a stale
        // scope simply reports "not allowed" like a bot without bindings.
        return () => isCurrentScope() && workspaces.hasNotificationBinding(botId);
      }
      if (property === 'assertWorkspaceScope') {
        return () => {
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
        };
      }
      if ((property === 'listWorkspaces'
        || property === 'listWorkspaceEntries'
        || property === 'listWorkspaceSessions'
        || property === 'listModels')
        && typeof target[property] === 'function') {
        return async (...args) => {
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          const result = await target[property](...args);
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          // 「可选模型列表」在统一出口裁剪：/models、/model 与各渠道助手中心
          // 的模型目录都从这里取数，一处过滤即全部生效。
          return property === 'listModels'
            ? restrictModelCatalog(result, allowedModels())
            : result;
        };
      }
      if (property === 'switchWorkspace') {
        // `options` 是本次语义的唯一入口（全部可选，不传 = 旧行为）：
        //   conversationKey —— 发起切换的话题/私聊；只有它的绑定会被清掉，
        //                      其余绑定被 carryRetainedBindings 保留；
        //   clearScopes     —— 显式指定要清的会话键（桥可以在
        //                      「主界面合成话题键」场景补上 chat 级 scope key），
        //                      缺省为 [conversationKey]；
        //   onCommitted     —— 提交成功后的摘要回调（回执文案/事件用）；
        //   source / actorChatId / actorMessageId —— 事件日志的来源与发起者。
        // clearScopes 为空数组 = 一个键都不清：这时连代际都不推进（见
        // #transitionSessionBindings 的 A 分支），所有绑定保持有效。
        return (workspace, options = {}) => {
          if (workspaces.conversationDirectoryFor(botId).enabled) {
            return Promise.reject(workspaceManualEditDisabled());
          }
          if (workspaces.listDsBotBindings(botId).length > 0) {
            throw deliveryTargetError('ds-bot-bound', '请先解除 DS Bot 绑定，再切换机器人工作目录。');
          }
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            return Promise.reject(error);
          }
          const conversationKey = typeof options?.conversationKey === 'string'
            && options.conversationKey
            ? options.conversationKey
            : null;
          const clearScopes = Array.isArray(options?.clearScopes)
            ? options.clearScopes
            : (conversationKey ? [conversationKey] : []);
          return workspaces.setWorkspace(botId, workspace, {
            clearSessions: () => state.clearSessions(),
            clearSession: (key) => state.clearSession(key),
            // 没有发起话题的入口（GUI 改目录、启动归位走别的 API）到这里也是
            // 空数组：不清任何绑定、也不动代际，已有绑定原样保留。
            clearScopes,
            carryRetainedBindings,
            switchScope,
            source: options?.source,
            actorChatId: options?.actorChatId,
            actorMessageId: options?.actorMessageId,
            onCommitted: options?.onCommitted,
            incarnation,
          });
        };
      }
      if (property === 'currentConversationWorkspace') {
        return (conversationKey) => {
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          return workspaces.conversationWorkspaceFor(botId, conversationKey);
        };
      }
      if (property === 'resolveConversationWorkspace') {
        return async (conversationKey, options = {}) => {
          options.signal?.throwIfAborted();
          assertCurrentBotScope(isCurrentScope);
          const pending = pendingConversationSwitches.get(conversationKey);
          if (pending) await pending;
          await workspaces.whenBotIdle(botId);
          assertCurrentBotScope(isCurrentScope);
          const generation = workspaces.generationFor(botId);
          const conversationGeneration = currentConversationGeneration(conversationKey);
          const sessionId = scopedState.sessionFor(conversationKey);
          const configured = workspaces.conversationWorkspaceFor(botId, conversationKey);
          const preset = workspaces.agentPresetFor(botId);
          const assertUnchanged = () => {
            options.signal?.throwIfAborted();
            assertCurrentBotScope(isCurrentScope);
            if (generation !== workspaces.generationFor(botId)
              || conversationGenerationIsStale(conversationKey, conversationGeneration)
              || sessionId !== scopedState.sessionFor(conversationKey)
              || (!sessionId && preset !== workspaces.agentPresetFor(botId))) {
              throw workspaceSessionStale('The conversation changed while its workspace was being resolved.');
            }
          };
          if (sessionId) {
            const known = sessionGenerations.get(sessionId)?.workspace;
            if (known) {
              assertUnchanged();
              return known;
            }
            // The configured bot directory stays unchanged when a preset groups
            // a new session. Recover its actual owner after a restart, without
            // adopting the session or moving an older chat to the new preset.
            if (typeof target.rpc === 'function') {
              const listed = await target.rpc('workspace.list', {}, 30_000, options);
              assertUnchanged();
              if (!Array.isArray(listed?.items)) throw new TypeError('Harness returned an invalid workspace list');
              const owners = listed.items.filter((item) => Array.isArray(item?.sessionIds)
                && item.sessionIds.includes(sessionId));
              if (owners.length > 1) throw new TypeError('Harness returned multiple session workspaces');
              const workspace = owners[0]?.path ?? configured;
              if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
                throw new TypeError('Harness returned an invalid session workspace');
              }
              sessionGenerations.set(sessionId, { ...sessionGenerations.get(sessionId), workspace });
              return workspace;
            }
            return configured;
          }
          // With no binding (including after /new), list the next preset's
          // existing group. A read never creates a directory or registers it.
          if (preset && workspaces.groupsByAgentPreset?.(botId)
            && !workspaces.hasConversationWorkspaceOverride(botId, conversationKey)
            && await target.isUngroupedWorkspace?.(configured)) {
            const directory = join(configured, 'presets', preset);
            const exists = await stat(directory).then((entry) => entry.isDirectory(), (error) => {
              if (error?.code === 'ENOENT') return false;
              throw error;
            });
            assertUnchanged();
            if (exists) return directory;
          }
          assertUnchanged();
          return configured;
        };
      }
      if (property === 'hasConversationWorkspaceOverride') {
        return (conversationKey) => {
          assertCurrentBotScope(isCurrentScope);
          return workspaces.hasConversationWorkspaceOverride(botId, conversationKey);
        };
      }
      if (property === 'pendingConversationWorkspaceSwitch') {
        // Read-only: callers in the message path wait for a switch that is
        // still committing before they resolve a session for this conversation.
        return (conversationKey) => pendingConversationSwitches.get(conversationKey) ?? null;
      }
      if (property === 'conversationWorkspaceGeneration') {
        // Read-only fence token for the conversation's effective workspace.
        // Callers outside this scope (message bridging) compare it across the
        // bind and the send so a late switch cannot be outrun.
        return (conversationKey) => currentConversationGeneration(conversationKey);
      }
      if (property === 'conversationDirectoryConfig') {
        return () => workspaces.conversationDirectoryFor(botId);
      }
      if (property === 'conversationDirectoryPaths') {
        return () => workspaces.conversationDirectoryPathsFor(botId);
      }
      if (property === 'prepareConversationDirectory') {
        return async (conversationKey, options = {}) => {
          assertCurrentBotScope(isCurrentScope);
          assertNoDsBinding(conversationKey);
          const pending = pendingConversationSwitches.get(conversationKey);
          if (pending) await pending;
          assertCurrentBotScope(isCurrentScope);
          return trackConversationSwitch(conversationKey, workspaces.prepareConversationDirectory(botId, conversationKey, {
            ...options,
            incarnation,
            clearSession: (key) => state.clearSession(key),
            onConversationGeneration: (generation) => maskConversationSwitch(conversationKey, generation),
          }));
        };
      }
      if (property === 'switchConversationWorkspace') {
        return (conversationKey, workspace) => {
          if (workspaces.conversationDirectoryFor(botId).enabled) {
            return Promise.reject(workspaceManualEditDisabled());
          }
          assertNoDsBinding(conversationKey);
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            return Promise.reject(error);
          }
          const token = workspaces.publishConversationWorkspaceSwitch(botId, conversationKey);
          maskConversationSwitch(conversationKey, token);
          return trackConversationSwitch(conversationKey, workspaces.applyConversationWorkspaceSwitch(botId, conversationKey, workspace, {
            token,
            sessionMatchesWorkspace: (selected) => conversationSessionMatchesWorkspace(conversationKey, selected),
            clearSession: async () => {
              await state.clearSession(conversationKey);
              // A handle resolved before this switch must not stay usable: the
              // conversation now belongs to another workspace.
            },
            incarnation,
          }));
        };
      }
      if (property === 'clearConversationWorkspace') {
        return (conversationKey) => {
          if (workspaces.conversationDirectoryFor(botId).enabled) {
            return Promise.reject(workspaceManualEditDisabled());
          }
          assertNoDsBinding(conversationKey);
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            return Promise.reject(error);
          }
          const token = workspaces.publishConversationWorkspaceSwitch(botId, conversationKey);
          maskConversationSwitch(conversationKey, token);
          return trackConversationSwitch(conversationKey, workspaces.applyConversationWorkspaceSwitch(botId, conversationKey, null, {
            token,
            sessionMatchesWorkspace: (selected) => conversationSessionMatchesWorkspace(conversationKey, selected),
            clearSession: async () => {
              await state.clearSession(conversationKey);
            },
            incarnation,
          }));
        };
      }
      if (property === 'bindWorkspaceSession') {
        return async (conversationKey, sessionId, options = {}) => {
          assertNoDsBinding(conversationKey);
          if (typeof conversationKey !== 'string' || !conversationKey
            || typeof sessionId !== 'string' || !sessionId) {
            throw new TypeError('conversationKey and sessionId are required');
          }
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          if (typeof target.adoptWorkspaceSession !== 'function') {
            throw new TypeError('Harness does not support adopting workspace sessions');
          }
          const expectedGeneration = workspaces.generationFor(botId);
          const expectedConversationGeneration = workspaces.conversationGenerationFor(botId, conversationKey);
          const adopted = await target.adoptWorkspaceSession(sessionId);
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          if (expectedGeneration !== workspaces.generationFor(botId)) {
            throw workspaceSessionStale(
              'The bot workspace changed while the session was being adopted.',
            );
          }
          if (expectedConversationGeneration
            !== workspaces.conversationGenerationFor(botId, conversationKey)) {
            throw workspaceSessionStale(
              'The conversation workspace changed while the session was being adopted.',
            );
          }
          if (!adopted || typeof adopted !== 'object'
            || adopted.sessionId !== sessionId || typeof adopted.workspace !== 'string') {
            throw new TypeError('Harness returned an invalid adopted workspace session');
          }
          // Selecting another session in the current automatic group must not
          // turn that group into the bot's manual directory and clear every
          // other conversation. Explicit cross-workspace selection keeps its
          // existing bot-wide semantics.
          const baseWorkspace = workspaces.workspaceFor(botId);
          const preserveBotWorkspace = !workspaces.hasConversationWorkspaceOverride(botId, conversationKey)
            && normalizeAgentPresetId(basename(adopted.workspace)) !== null
            && await target.isUngroupedWorkspace?.(baseWorkspace)
            && await sameWorkspacePath(dirname(adopted.workspace), join(baseWorkspace, 'presets'))
            && await sameWorkspacePath(adopted.workspace,
              await scopedHarness.resolveConversationWorkspace(conversationKey));
          const bound = await workspaces.bindWorkspaceSession(botId, adopted.workspace, {
            conversationKey,
            sessionId,
            clearSessions: () => state.clearSessions(),
            clearSession: (key) => state.clearSession(key),
            // 跨目录采纳 /session：同样只清发起处的绑定，其余保留；桥可以把
            // 「私聊主界面合成出来的 managed 话题键 + chat 级 scope key」一起
            // 传进来，缺省只清本话题。
            clearScopes: Array.isArray(options?.clearScopes)
              ? options.clearScopes
              : [conversationKey],
            carryRetainedBindings,
            switchScope,
            source: options?.source,
            actorChatId: options?.actorChatId,
            actorMessageId: options?.actorMessageId,
            setSession: (key, selectedSessionId) => state.setSession(key, selectedSessionId),
            onConversationGeneration: (generation) => maskConversationSwitch(conversationKey, generation),
            incarnation,
            expectedGeneration,
            expectedConversationGeneration,
            preserveBotWorkspace,
          });
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          if (bound.generation !== workspaces.generationFor(botId)
            || bound.conversationGeneration
              !== workspaces.conversationGenerationFor(botId, conversationKey)) {
            throw workspaceSessionStale(
              'The bot workspace changed before the session binding completed.',
            );
          }
          sessionGenerations.set(sessionId, {
            generation: bound.generation,
            workspace: bound.workspace,
            conversationKey,
            conversationGeneration: bound.conversationGeneration ?? 0,
          });
          return {
            ...adopted,
            workspace: bound.workspace,
            sessionId: bound.sessionId,
            botWorkspaceChanged: bound.botWorkspaceChanged === true,
            previousWorkspace: bound.previousWorkspace ?? null,
            switchScope: bound.switchScope ?? null,
            clearedKeys: bound.clearedKeys ?? null,
          };
        };
      }
      if (property === 'createSession') {
        return async (options = {}) => {
          const { inheritBotModel = true, conversationKey, ...createOptions } = options;
          assertNoDsBinding(conversationKey);
          if (conversationKey) {
            const prepared = await scopedHarness.prepareConversationDirectory(conversationKey);
            if (prepared?.workspace) createOptions.workspace = prepared.workspace;
          }
          // /conv publishes its generation before path validation enters the
          // bot queue. Wait for both phases before pairing a workspace with its
          // generation; otherwise a new session can carry a new fence but old cwd.
          while (true) {
            const pendingSwitch = pendingConversationSwitches.get(conversationKey);
            if (pendingSwitch) await pendingSwitch;
            await workspaces.whenBotIdle(botId);
            if (!pendingConversationSwitches.has(conversationKey)) break;
          }
          if (!isCurrentScope()) {
            const error = new Error('找不到要修改的机器人。');
            error.code = 'workspace-bot-not-found';
            throw error;
          }
          const generation = workspaces.generationFor(botId);
          const conversationGeneration = conversationKey
            ? currentConversationGeneration(conversationKey)
            : null;
          const agentPreset = workspaces.agentPresetFor(botId);
          let workspace = workspaces.conversationWorkspaceFor(botId, conversationKey);
          if (agentPreset && workspaces.groupsByAgentPreset?.(botId)
            && !workspaces.hasConversationWorkspaceOverride(botId, conversationKey)) {
            const settings = await presetSettings();
            workspace = await ensurePresetWorkspace(target, workspace, agentPreset, settings.agentPresetCatalog, options);
            assertCurrentBotScope(isCurrentScope);
          }
          // 新会话默认模型：该 (bot, workspace) 的工作区记忆 > bot 级记忆 > 默认。
          // 判定本身见 resolveNewSessionModel()（nextSessionModel 复用同一份）。
          const resolved = inheritBotModel === false ? null : resolveNewSessionModel(workspace);
          const model = resolved?.selection ?? null;
          const sessionId = await target.createSession({
            ...createOptions,
            workspace,
            ...(agentPreset == null ? {} : { agentPreset }),
          });
          // A conversation-level workspace switch can commit while the session is
          // being created; never bind a session created in the stale workspace to
          // a conversation whose override already moved on.
          if (conversationGenerationIsStale(conversationKey, conversationGeneration)) {
            throw workspaceSessionStale(
              'The conversation workspace changed while the session was being created.',
            );
          }
          if (model) {
            if (typeof target.selectSessionModel !== 'function') {
              throw new TypeError('Harness does not support model selection');
            }
            const selected = await target.selectSessionModel(
              sessionId,
              model,
              options.signal ? { signal: options.signal } : {},
            );
            if (!confirmsModelSelection(selected?.selected, model)) {
              const error = new Error('Harness did not confirm the selected model');
              error.code = 'model-selection-mismatch';
              throw error;
            }
          }
          sessionGenerations.set(sessionId, {
            generation,
            workspace,
            conversationKey,
            conversationGeneration,
          });
          return sessionId;
        };
      }
      if (property === 'workspaceSession') {
        return (sessionId, sessionConversationKey) => {
          if (typeof sessionId !== 'string' || !sessionId) {
            // A caller whose mapping was cleared under it must retry the
            // resolution instead of crashing on a handle it cannot use.
            return null;
          }
          const entry = sessionGenerations.get(sessionId);
          const generation = entry?.generation
            ?? workspaces.generationFor(botId);
          // A session handle that names its conversation also fences the
          // conversation's effective workspace: a switch that starts after the
          // bind but before the prompt is sent must not run in the old workspace.
          const conversationKey = typeof sessionConversationKey === 'string'
            && sessionConversationKey
            ? sessionConversationKey
            : entry?.conversationKey ?? null;
          const conversationGeneration = conversationKey
            ? (entry?.conversationKey === conversationKey
              ? entry.conversationGeneration
              : currentConversationGeneration(conversationKey))
            : null;
          // Copy provenance into the immutable handle, but retain it for a later
          // setSession (notably /model, which binds after asynchronous selection).
          const dsBotId = dsBinding(conversationKey)?.dsBotId;
          const isCurrentSession = () => isCurrentScope()
            && dsBinding(conversationKey)?.dsBotId === dsBotId
            && generation === workspaces.generationFor(botId)
            && !conversationGenerationIsStale(conversationKey, conversationGeneration);
          const invokeCurrentSession = async (method, args, action) => {
            if (!isCurrentSession()) {
              throw workspaceSessionStale(
                `The bot workspace changed before this ${action} started.`,
              );
            }
            const result = await target[method](sessionId, ...args);
            if (!isCurrentSession()) {
              throw workspaceSessionStale(
                `The bot workspace changed while this ${action} was running.`,
              );
            }
            return result;
          };
          const invokeStartedSessionMutation = async (method, args, action) => {
            if (!isCurrentSession()) {
              throw workspaceSessionStale(
                `The bot workspace changed before this ${action} started.`,
              );
            }
            // Once an irreversible control mutation has started, preserve its
            // actual outcome even if a workspace switch commits concurrently.
            return target[method](sessionId, ...args);
          };
          // 「可选模型列表」的写入口强制：列表外模型拒绝切换。与当前模型完全
          // 一致的选择（例如 /reasoning 只调思考等级）放行，保证已存在会话仍
          // 可继续运行；当前模型读取失败时放行（目录查询失败保持现状，不因
          // 该配置把模型判成不可用）。
          const assertSelectionAllowed = async (selection, options) => {
            const allowed = allowedModels();
            if (!allowed || allowed.length === 0) return;
            const provider = typeof selection?.provider === 'string' ? selection.provider : '';
            const model = typeof selection?.model === 'string' ? selection.model : '';
            if (!provider || !model) return;
            if (modelOptionsAllowed(allowed, provider, model)) return;
            let current = null;
            try {
              const catalog = await invokeCurrentSession('getSessionModels', [], 'model listing');
              current = catalog?.current ?? null;
            } catch {
              return;
            }
            if (current?.provider === provider && current?.model === model) return;
            throw notAllowedModel();
          };
          return Object.freeze({
            sessionId,
            async sessionExists(...args) {
              if (!isCurrentSession()) return false;
              const exists = await target.sessionExists(sessionId, ...args);
              return isCurrentSession() && exists;
            },
            async models(...args) {
              // 会话级模型目录同样按「可选模型列表」裁剪，返回后仍复核 scope。
              const catalog = await invokeCurrentSession('getSessionModels', args, 'model listing');
              return restrictModelCatalog(catalog, allowedModels());
            },
            ...(typeof target.getSessionPermissions === 'function' ? {
              permissions(...args) {
                return invokeCurrentSession('getSessionPermissions', args, 'permission listing');
              },
            } : {}),
            readHistory(...args) {
              return invokeCurrentSession('readSessionHistory', args, 'history read');
            },
            ...(typeof target.renameSession === 'function' ? {
              renameTitle(...args) {
                return invokeStartedSessionMutation('renameSession', args, 'title rename');
              },
            } : {}),
            async selectModel(selection, options = {}) {
              if (!dsBotId) {
                await assertSelectionAllowed(selection, options);
                return invokeCurrentSession('selectSessionModel', [selection, options], 'model selection');
              }
              options.signal?.throwIfAborted();
              if (!isCurrentSession()) throw workspaceSessionStale('DS Bot binding changed before model selection.');
              await assertSelectionAllowed(selection, options);
              const bot = await dsBot?.resolve(dsBotId);
              options.signal?.throwIfAborted();
              if (!bot || bot.sessionId !== sessionId || !isCurrentSession()) {
                throw workspaceSessionStale('DS Bot changed before model selection.');
              }
              if (typeof dsBot.updateBotModel !== 'function') {
                throw deliveryTargetError('ds-bot-unavailable', 'DS Bot model selection is unavailable.');
              }
              // This is a Bot-wide setting. Never mutate only the IM session: DS
              // Bot applies the choice to its own and group sessions as well.
              return dsBot.updateBotModel(dsBotId, selection, options);
            },
            isRunning(...args) {
              return invokeCurrentSession('isSessionRunning', args, 'run-state check');
            },
            hasActiveTurn(...args) {
              return invokeCurrentSession('hasActiveTurn', args, 'turn ownership check');
            },
            stopActiveTurn(...args) {
              return invokeStartedSessionMutation('stopActiveTurn', args, 'turn stop');
            },
            stopDeferredTurn(...args) {
              return invokeStartedSessionMutation('stopDeferredTurn', args, 'deferred turn stop');
            },
            steerActiveTurn(...args) {
              return invokeStartedSessionMutation('steerActiveTurn', args, 'turn steering');
            },
            ...(typeof target.executeCommand === 'function' ? {
              executeCommand(...args) {
                return invokeStartedSessionMutation('executeCommand', args, 'command execution');
              },
            } : {}),
            async ask(...args) {
              if (!isCurrentSession()) {
                throw workspaceSessionStale(
                  'The bot workspace changed before this prompt started.',
                );
              }
              if (dsBotId) {
                const bot = await dsBot?.resolve(dsBotId);
                if (!bot) throw deliveryTargetError('ds-bot-unavailable', 'DS Bot 当前不可用。');
                if (bot.sessionId !== sessionId || !isCurrentSession()) {
                  throw workspaceSessionStale('DS Bot changed before this prompt started.');
                }
              }
              return target.ask(sessionId, ...args);
            },
          });
        };
      }
      if (property === 'sessionExists') {
        return (sessionId, ...args) => {
          if (!isCurrentScope()) return false;
          const entry = sessionGenerations.get(sessionId);
          if (generationIsStale(entry)) {
            return false;
          }
          return target.sessionExists(sessionId, ...args);
        };
      }
      if (property === 'ask') {
        return (sessionId, ...args) => {
          const entry = sessionGenerations.get(sessionId);
          if (!isCurrentScope() || generationIsStale(entry)) {
            const error = new Error('The bot workspace changed before this prompt started.');
            error.code = WORKSPACE_SESSION_STALE;
            throw error;
          }
          return target.ask(sessionId, ...args);
        };
      }
      if (property === 'executeCommand' && typeof target.executeCommand === 'function') {
        return (sessionId, ...args) => {
          const entry = sessionGenerations.get(sessionId);
          if (!isCurrentScope() || generationIsStale(entry)) {
            const error = new Error('The bot workspace changed before this command started.');
            error.code = WORKSPACE_SESSION_STALE;
            throw error;
          }
          return target.executeCommand(sessionId, ...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const scopedState = new Proxy(state, {
    get(target, property) {
      if (property === CONNECTION_TEST_STATE_IDENTITY || property === SESSION_BINDING_STATE_IDENTITY) return target;
      if (property === 'sessionFor') {
        return (key, ...args) => {
          if (!isCurrentScope()) return null;
          const sessionId = target.sessionFor(key, ...args);
          if (sessionId) {
            const entry = sessionGenerations.get(sessionId);
            if (generationIsStale(entry, key)) {
              // The conversation's effective workspace already moved on, so the
              // stored mapping must not be treated as a usable session. The
              // caller re-resolves one in the current workspace instead.
              return null;
            }
            if (!entry) {
              sessionGenerations.set(sessionId, {
                generation: workspaces.generationFor(botId),
                conversationKey: key,
                conversationGeneration: currentConversationGeneration(key),
              });
            }
          }
          return sessionId;
        };
      }
      if (property === 'setSession') {
        return (key, sessionId, ...args) => {
          if (dsBinding(key) && target.sessionFor(key) !== sessionId) assertNoDsBinding(key);
          const entry = sessionGenerations.get(sessionId);
          if (!isCurrentScope() || generationIsStale(entry, key)) {
            return false;
          }
          return target.setSession(key, sessionId, ...args);
        };
      }
      if (property === 'clearSession') {
        return (key, ...args) => {
          assertNoDsBinding(key);
          return target.clearSession(key, ...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return Object.freeze({ harness: scopedHarness, state: scopedState });
}

export function createBotScopedHarness(harness, options) {
  return createBotWorkspaceScope(harness, options).harness;
}

export function createWorkspaceAwareController(controller, {
  workspaces,
  harness,
  stateFor,
  agentPresetCatalog,
  modelCatalog,
  workspaceSwitchScope,
  validateAccessPolicyForBot,
} = {}) {
  if (!controller || !workspaces || typeof stateFor !== 'function') {
    throw new TypeError('controller, workspaces, and stateFor are required');
  }
  // 管理页的「改工作目录」与命令同一个回滚开关：默认新行为（只影响后续新建
  // 会话），置 'all' 时退回旧行为（清空该机器人全部会话绑定）。
  const switchScopeValue = normalizeWorkspaceSwitchScope(workspaceSwitchScope);
  const transitions = new Map();
  const withBotTransition = (botId, operation) => {
    const previous = transitions.get(botId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    transitions.set(botId, current);
    return current.finally(() => {
      if (transitions.get(botId) === current) transitions.delete(botId);
    });
  };
  const decorate = (value) => decorateResult(
    workspaces,
    value,
    agentPresetCatalog,
    modelCatalog,
  );
  const updateWorkspace = (botId, workspace) => {
    // Capture at API invocation, before even waiting for an older outer
    // transition. A queued request still belongs to the incarnation that the
    // caller observed, not a deterministic same-id rebind that appears later.
    const incarnation = workspaces.incarnationFor(botId);
    return withBotTransition(botId, async () => {
      const snapshot = await controller.status();
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      // 管理页改机器人工作目录没有「发起话题」：按新语义**不清任何已有绑定、
      // 也不推进代际**（clearScopes 为空时 #transitionSessionBindings 直接
      // 早返回，代际前后相等）。因此该机器人所有已有会话句柄继续有效，每条
      // 老话题的下一条消息仍然复用原会话（在原目录里聊），只有新建会话才用
      // 新目录。不再需要 stateFor / carryRetainedBindings —— 代际没变，没有
      // 绑定需要重戳，也就没有「保留数量」要统计。
      await workspaces.setWorkspace(botId, workspace, {
        switchScope: switchScopeValue,
        clearScopes: [],
        source: 'gui:bot-workspace',
        incarnation,
      });
      return decorate(await controller.status());
    });
  };
  const updateAgentPreset = (botId, agentPreset) => {
    const incarnation = workspaces.incarnationFor(botId);
    const normalizedAgentPreset = validateAgentPresetId(agentPreset);
    return withBotTransition(botId, async () => {
      const snapshot = await controller.status();
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const catalog = normalizedAgentPreset && agentPresetCatalog
        ? await resolveAgentPresetCatalog(agentPresetCatalog)
        : null;
      if (normalizedAgentPreset && agentPresetCatalog
        && !catalog?.items.some((item) => item.id === normalizedAgentPreset)) {
        throw unavailableAgentPreset();
      }
      if (workspaces.groupsByAgentPreset?.(botId)) {
        await ensurePresetWorkspace(harness, workspaces.workspaceFor(botId), normalizedAgentPreset, catalog);
      }
      await workspaces.setAgentPreset(botId, normalizedAgentPreset, { incarnation });
      return decorateResult(
        workspaces,
        await controller.status(),
        catalog ?? agentPresetCatalog,
        modelCatalog,
      );
    });
  };
  const updateModel = (botId, value) => {
    const incarnation = workspaces.incarnationFor(botId);
    const model = validateModelSelection(value);
    return withBotTransition(botId, async () => {
      const snapshot = await controller.status();
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      // 「可选模型列表」同样约束 Web 管理面板的机器人默认模型写入：列表外
      // 模型拒绝保存（服务端强制，错误码 model-not-allowed 由 RPC 层翻译成
      // 明确文案）。
      const allowed = workspaces.modelOptionsFor?.(botId) ?? null;
      if (model && allowed && !modelOptionsAllowed(allowed, model.provider, model.model)) {
        throw notAllowedModel();
      }
      const catalog = model && modelCatalog
        ? await resolveModelCatalog(modelCatalog, { fresh: true })
        : null;
      const entry = modelCatalogEntry(catalog, model);
      if (model && (!modelCatalog || !entry)) {
        throw unavailableModel();
      }
      if (model?.reasoningEffort !== undefined
        && !entry.reasoning?.efforts.some((effort) => effort.id === model.reasoningEffort)) {
        const error = new Error('当前模型不支持所选思考强度，请重新选择。');
        error.code = 'model-reasoning-unavailable';
        throw error;
      }
      await workspaces.setModel(botId, model, { incarnation });
      return decorateResult(
        workspaces,
        await controller.status(),
        agentPresetCatalog,
        catalog ?? modelCatalog,
      );
    });
  };
  const updateAlias = (botId, value, projectStatus) => {
    const incarnation = workspaces.incarnationFor(botId);
    const alias = validateBotAlias(value);
    return withBotTransition(botId, async () => {
      const snapshot = await decorate(await controller.status());
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const updated = { ...snapshot, bots: snapshot.bots.map((bot) => bot.botId === botId
        ? { ...bot, bot: withBotAlias(bot.bot, alias) } : bot) };
      const result = projectStatus ? await projectStatus(updated) : updated;
      await workspaces.setAlias(botId, alias, { incarnation });
      return result;
    });
  };
  const updateBusyMessageMode = (botId, value, projectStatus) => {
    const incarnation = workspaces.incarnationFor(botId);
    const busyMessageMode = validateBusyMessageMode(value);
    return withBotTransition(botId, async () => {
      const snapshot = await decorate(await controller.status());
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const updated = { ...snapshot, bots: snapshot.bots.map((bot) => bot.botId === botId
        ? { ...bot, busyMessageMode } : bot) };
      const result = projectStatus ? await projectStatus(updated) : updated;
      await workspaces.setBusyMessageMode(botId, busyMessageMode, { incarnation });
      return result;
    });
  };
  const updateContextEnhancement = (botId, value, projectStatus) => {
    const incarnation = workspaces.incarnationFor(botId);
    const config = validateContextEnhancementConfig(value);
    return withBotTransition(botId, async () => {
      const snapshot = await controller.status();
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      const [catalog, models] = await Promise.all([
        resolveAgentPresetCatalog(agentPresetCatalog),
        resolveModelCatalog(modelCatalog),
      ]);
      const decorated = workspaces.decorateStatus(snapshot);
      const updated = {
        ...decorated,
        bots: decorated.bots.map((bot) => bot?.botId === botId
          ? { ...bot, contextEnhancement: config } : bot),
        ...(catalog ? { agentPresetCatalog: catalog } : {}),
        ...(models ? { modelCatalog: models } : {}),
      };
      // QR/status projection can fail too. Prepare the complete response before
      // commit so a failed save never publishes new running settings.
      const result = projectStatus ? await projectStatus(updated) : updated;
      await workspaces.setContextEnhancement(botId, config, { incarnation });
      return result;
    });
  };
  const updateAccessPolicy = (botId, value, projectStatus) => {
    const incarnation = workspaces.incarnationFor(botId);
    const policy = validateAccessPolicy(value);
    return withBotTransition(botId, async () => {
      const snapshot = await controller.status();
      if (!snapshot?.bots?.some((bot) => bot?.botId === botId)) {
        const error = new Error('找不到要修改的机器人。');
        error.code = 'workspace-bot-not-found';
        throw error;
      }
      // Channel-specific identity checks must finish before projecting or
      // committing the new policy. Existing channels need no extra validation.
      await validateAccessPolicyForBot?.(botId, policy);
      const [catalog, models] = await Promise.all([
        resolveAgentPresetCatalog(agentPresetCatalog),
        resolveModelCatalog(modelCatalog),
      ]);
      const decorated = workspaces.decorateStatus(snapshot);
      const updated = {
        ...decorated,
        bots: decorated.bots.map((bot) => bot?.botId === botId
          ? { ...bot, accessPolicy: policy } : bot),
        ...(catalog ? { agentPresetCatalog: catalog } : {}),
        ...(models ? { modelCatalog: models } : {}),
      };
      // Prepare the complete channel-specific response before commit. Failed
      // projections and disk writes must leave the live policy unchanged.
      const result = projectStatus ? await projectStatus(updated) : updated;
      await workspaces.setAccessPolicy(botId, policy, { incarnation });
      return result;
    });
  };
  const deleteWithWorkspace = (botId, invokeDelete) => withBotTransition(botId, async () => {
    const warnings = [];
    const cleanupWarning = (error, stage = 'workspace.cleanup') => {
      if (!controller.diagnostics) return;
      warnings.push(controller.diagnostics.report(error, { operation: 'bot.delete', stage, botId, warning: true,
        publicError: { code: 'workspace-cleanup-failed', message: stage === 'state.cleanup'
          ? t('本地会话状态清理失败，请查看诊断详情。') : t('账号已移除，但本地状态清理失败。') } }).publicError);
    };
    const finishRemoval = async () => {
      const outcome = await workspaces.finishRemoval(removal);
      if (outcome?.error) cleanupWarning(outcome.error);
    };
    // Fence the old runtime without changing the durable mapping. A crash
    // before the controller removes its config therefore keeps the bot's
    // workspace, while a crash after that commit is healed by startup
    // reconciliation.
    const removal = await workspaces.beginRemoval(botId, {
      clearSessions: async () => {
        try {
          const state = await stateFor(botId);
          if (!state || typeof state.clearSessions !== 'function') {
            throw new TypeError('bot state does not support session cleanup');
          }
          await state.clearSessions();
        } catch (error) {
          if (controller.diagnostics) cleanupWarning(error, 'state.cleanup');
          else console.warn('[dsh-im] ignored session cleanup failure while deleting bot:', extractConnectionEvidence(error).details);
        }
      },
    });
    try {
      const result = await invokeDelete();
      await finishRemoval();
      return decorate({ ...result, ...(warnings.length ? { warnings: [...(result?.warnings ?? []), ...warnings] } : {}) });
    } catch (error) {
      const after = await targetStatus(controller).catch(() => null);
      const knownAbsent = Array.isArray(after?.bots)
        && !after.bots.some((bot) => bot?.botId === botId);
      if (knownAbsent) {
        if (controller.diagnostics) {
          cleanupWarning(error);
          try { await finishRemoval(); } catch (cleanupError) { cleanupWarning(cleanupError); }
          return decorate({ ...after, warnings });
        }
        await workspaces.finishRemoval(removal);
      } else await workspaces.abortRemoval(removal);
      throw error;
    }
  });

  return new Proxy(controller, {
    get(target, property) {
      if (property === 'updateConversationDirectory') {
        return async (botId, config) => {
          await workspaces.setConversationDirectory(
            botId,
            config,
            botId === null ? {} : { incarnation: workspaces.incarnationFor(botId) },
          );
          return decorate(await controller.status());
        };
      }
      if (property === 'updateWorkspace') return updateWorkspace;
      if (property === 'updateAgentPreset') return updateAgentPreset;
      if (property === 'updateModel') return updateModel;
      if (property === 'updateAlias') return updateAlias;
      if (property === 'updateBusyMessageMode') return updateBusyMessageMode;
      if (property === 'updateContextEnhancement') return updateContextEnhancement;
      if (property === 'updateAccessPolicy') return updateAccessPolicy;
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'deleteBot') {
        return (botId, ...args) => deleteWithWorkspace(
          botId,
          () => value.call(target, botId, ...args),
        );
      }
      if (property === 'disconnect') {
        return async (...args) => {
          const before = await target.status();
          const botId = before?.bots?.[0]?.botId;
          if (!botId) return decorate(value.apply(target, args));
          return deleteWithWorkspace(botId, () => value.apply(target, args));
        };
      }
      return (...args) => decorate(value.apply(target, args));
    },
  });
}

/**
 * 渠道启动时的批量工作区归位：对每个已配置机器人调用 constrainBotWorkspace，
 * 未绑定通知工作区的机器人被拉回默认 IM 工作区；默认（topic）不清任何会话
 * 绑定、也不推进代际，已有会话原样保留，只有新建会话才用归位后的目录。
 * 逐台容错：单台失败（磁盘/状态损坏等）只记录日志，不阻断渠道启动，下次启动
 * 重试。返回实际发生归位的 [{ botId, from, to }] 列表。
 */
export async function constrainConfiguredBotWorkspaces({
  workspaces,
  botIds,
  clearSessionsFor,
  switchScope,
  logger,
} = {}) {
  if (!workspaces || typeof workspaces.constrainBotWorkspace !== 'function') return [];
  const moved = [];
  for (const botId of botIds ?? []) {
    try {
      // 归位没有「发起话题」：默认一个绑定都不清（只影响后续新建会话），
      // 只有回滚开关置 'all' 时才沿用旧的「清空全部绑定」。
      const result = await workspaces.constrainBotWorkspace(botId, {
        switchScope,
        source: 'startup:constrain',
        clearSessions: () => clearSessionsFor?.(botId),
      });
      if (result) {
        moved.push({ botId, ...result });
        logger?.warn?.(`[dsh-im] bot ${botId} workspace moved back to the default IM directory: ${result.from} -> ${result.to}`);
      }
    } catch (error) {
      logger?.warn?.(`[dsh-im] bot ${botId} workspace constraint failed: ${error?.message ?? error}`);
    }
  }
  return moved;
}
