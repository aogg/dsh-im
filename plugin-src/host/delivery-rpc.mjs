import { isAbsolute } from 'node:path';

import { validateModelOptions } from '../../src/channels/shared/model-setting.mjs';
import { isSshBindingEntry, normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';
import { registerManagementRpc } from '../management-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';

export const DELIVERY_RPC_CHANNEL = '/dsh-im-delivery';
export const DELIVERY_TEST_MESSAGE = 'DSH-IM 主动投递测试成功。';
export const DELIVERY_ENDPOINTS = Object.freeze({
  listDsBotSessions: 'ds-bot.sessions.list',
  dsBotStatus: 'ds-bot.status',
  bindDsBot: 'ds-bot.bind',
  unbindDsBot: 'ds-bot.unbind',
  send: 'message.send',
  listTargets: 'target.list',
  listSuggestions: 'target.suggestion.list',
  createTarget: 'target.create',
  updateTarget: 'target.update',
  deleteTarget: 'target.delete',
  setSessionSync: 'target.session-sync.set',
  testTarget: 'target.test',
  notificationGet: 'notification.get',
  notificationSet: 'notification.set',
  modelOptionsGet: 'bot.model-options.get',
  modelOptionsSet: 'bot.model-options.set',
  workspaceList: 'workspace.list',
});

const ENDPOINTS = new Set(Object.values(DELIVERY_ENDPOINTS));
const PUBLIC_ERRORS = new Set([
  'ds-bot-unavailable',
  'ds-bot-not-found',
  'ds-bot-bound',
  'ds-bot-private-required',
  'ds-bot-binding-conflict',
  'bad-request',
  'unknown-bot',
  'unknown-target',
  'target-conflict',
  'invalid-target',
  'invalid-model-options',
  'bot-not-connected',
  'target-rejected',
  'delivery-failed',
  'session-sync-unavailable',
  'cancelled',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  return isRecord(value)
    && Object.keys(value).length === keys.length
    && Object.keys(value).every((key) => keys.includes(key));
}

function validBotId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validTargetId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(value);
}

function validConversationKey(value) {
  return typeof value === 'string' && Boolean(value) && value.length <= 1_024
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validTarget(value, { targetId }) {
  const keys = targetId ? ['targetId', 'name', 'kind', 'route'] : ['name', 'kind', 'route'];
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key))) return false;
  if (targetId && !validTargetId(value.targetId)) return false;
  if (value.name !== undefined
    && (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80)) return false;
  return typeof value.kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value.kind)
    && isRecord(value.route);
}

function validDraftTarget(value) {
  return exactKeys(value, ['kind', 'route'])
    && typeof value.kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value.kind)
    && isRecord(value.route);
}

/** 一侧阈值列表：number（旧形状，兼容缓存页面）或 number 数组，条目整数 0–10080，长度 ≤16。 */
function validTimeoutThresholds(value) {
  if (!Array.isArray(value) && typeof value !== 'number') return false;
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length > 16) return false;
  return entries.every((minutes) => typeof minutes === 'number'
    && Number.isInteger(minutes) && minutes >= 0 && minutes <= 10_080);
}

function validTimeoutNotice(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'main' && key !== 'sub')) return false;
  return Object.values(value).every(validTimeoutThresholds);
}

/**
 * 一个通知绑定条目：本地绝对路径，或 `ssh://<别名>/<远端绝对路径>` 远程键。
 * 与存储层 `normalizeNotificationPaths` 完全同一口径（远程键必须带主机名与
 * 路径，本地条目必须绝对路径）——否则远程工作区绑定会出现「存储层接受、
 * RPC 以一句英文 bad-request 拒绝」的错位。
 */
function validNotificationBinding(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const entry = value.trim();
  // ssh:// 远程键交给共享的绑定解析器判定（host 无关，不碰本地文件系统）。
  if (isSshBindingEntry(entry)) return normalizeBindingPath(entry) !== null;
  return isAbsolute(entry);
}

function validNotificationConfig(value) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  // 事件键、all 与 timeoutNotice 与存储层 normalizeNotificationConfig 的
  // allowed set 保持同一份口径（shutdown/crash/timeout/all 为纯增量键）。
  if (keys.some((key) => !['events', 'workspaces', 'directories', 'targets', 'timeoutNotice', 'all'].includes(key))) return false;
  // 全部工作区开关只接受布尔；缺省键由存储层补 false。
  if (value.all !== undefined && typeof value.all !== 'boolean') return false;
  const events = value.events;
  if (!isRecord(events) || Object.keys(events).some((key) => ![
    'completed', 'failed', 'question', 'startup', 'shutdown', 'crash', 'timeout',
  ].includes(key))) return false;
  if (Object.values(events).some((enabled) => typeof enabled !== 'boolean')) return false;
  if (value.timeoutNotice !== undefined && !validTimeoutNotice(value.timeoutNotice)) return false;
  for (const field of ['workspaces', 'directories']) {
    const list = value[field];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 64
      || list.some((item) => !validNotificationBinding(item))) return false;
  }
  const targets = value.targets;
  if (targets !== undefined
    && (!Array.isArray(targets) || targets.length > 64 || targets.some((id) => !validTargetId(id)))) return false;
  return true;
}

function validModelOptionsPayload(value) {
  if (!Array.isArray(value)) return false;
  try {
    // 与存储层同一套规则：元素必须是合法 provider/model id、去重后不超上限。
    // 重复条目由校验归一化合并，交给存储层处理。
    validateModelOptions(value);
    return true;
  } catch {
    return false;
  }
}

function validPayload(endpoint, payload) {
  if (!ENDPOINTS.has(endpoint) || !isRecord(payload)) return false;
  if (endpoint === DELIVERY_ENDPOINTS.workspaceList) return exactKeys(payload, []);
  if (endpoint === DELIVERY_ENDPOINTS.notificationGet) {
    return exactKeys(payload, ['botId']) && validBotId(payload.botId);
  }
  if (endpoint === DELIVERY_ENDPOINTS.notificationSet) {
    return exactKeys(payload, ['botId', 'config'])
      && validBotId(payload.botId) && validNotificationConfig(payload.config);
  }
  if (endpoint === DELIVERY_ENDPOINTS.modelOptionsGet) {
    return exactKeys(payload, ['botId']) && validBotId(payload.botId);
  }
  if (endpoint === DELIVERY_ENDPOINTS.modelOptionsSet) {
    return exactKeys(payload, ['botId', 'models'])
      && validBotId(payload.botId) && validModelOptionsPayload(payload.models);
  }
  if (endpoint === DELIVERY_ENDPOINTS.listDsBotSessions) return exactKeys(payload, []);
  if (endpoint === DELIVERY_ENDPOINTS.send) {
    return (exactKeys(payload, ['botId', 'targetId', 'text'])
        || (exactKeys(payload, ['botId', 'targetId', 'text', 'format'])
          && ['plain', 'markdown'].includes(payload.format)))
      && validBotId(payload.botId) && validTargetId(payload.targetId)
      && typeof payload.text === 'string' && Boolean(payload.text.trim());
  }
  if (endpoint === DELIVERY_ENDPOINTS.listTargets
    || endpoint === DELIVERY_ENDPOINTS.dsBotStatus
    || endpoint === DELIVERY_ENDPOINTS.listSuggestions) {
    return exactKeys(payload, ['botId']) && validBotId(payload.botId);
  }
  if (endpoint === DELIVERY_ENDPOINTS.bindDsBot) {
    return exactKeys(payload, ['botId', 'conversationKey', 'dsBotId'])
      && validBotId(payload.botId) && validConversationKey(payload.conversationKey) && validBotId(payload.dsBotId);
  }
  if (endpoint === DELIVERY_ENDPOINTS.unbindDsBot) {
    return exactKeys(payload, ['botId', 'conversationKey'])
      && validBotId(payload.botId) && validConversationKey(payload.conversationKey);
  }
  if (endpoint === DELIVERY_ENDPOINTS.createTarget) {
    return exactKeys(payload, ['botId', 'target'])
      && validBotId(payload.botId) && validTarget(payload.target, { targetId: true });
  }
  if (endpoint === DELIVERY_ENDPOINTS.updateTarget) {
    return exactKeys(payload, ['botId', 'targetId', 'target'])
      && validBotId(payload.botId) && validTargetId(payload.targetId)
      && validTarget(payload.target, { targetId: false });
  }
  if (endpoint === DELIVERY_ENDPOINTS.testTarget) {
    return (exactKeys(payload, ['botId', 'targetId'])
        && validBotId(payload.botId) && validTargetId(payload.targetId))
      || (exactKeys(payload, ['botId', 'target'])
        && validBotId(payload.botId) && validDraftTarget(payload.target));
  }
  if (endpoint === DELIVERY_ENDPOINTS.setSessionSync) {
    return exactKeys(payload, ['botId', 'targetId', 'enabled'])
      && validBotId(payload.botId) && validTargetId(payload.targetId)
      && typeof payload.enabled === 'boolean';
  }
  return exactKeys(payload, ['botId', 'targetId'])
    && validBotId(payload.botId) && validTargetId(payload.targetId);
}

/**
 * 校验失败的对外错误：错误码保持 `bad-request`（客户端与既有测试按码分派），
 * 但 message 换成人能看懂、能照着操作的中文。未知接口与已知接口参数不合法分开说，
 * 因为前者几乎总是「设置页与宿主版本不一致」，后者是请求内容问题。
 */
function invalidRequestMessage(endpoint) {
  if (!ENDPOINTS.has(endpoint)) {
    return `当前运行的 DSH-IM 宿主没有提供「${String(endpoint)}」接口：设置页与宿主版本可能不一致。`
      + '请更新或重新安装 DSH-IM，重启 DSH 后刷新本页再试。';
  }
  return '宿主拒绝了这个设置请求：请求内容不合法，或与当前宿主版本不兼容。'
    + '请刷新设置页后重试；若持续失败，请更新或重新安装 DSH-IM 并重启 DSH。';
}

function publicError(error) {
  const code = PUBLIC_ERRORS.has(error?.code) ? error.code : 'delivery-failed';
  return { code, message: code, details: {} };
}

export function createDeliveryRpcHandler(service, { listWorkspaces } = {}) {
  for (const method of [
    'send',
    'listTargets',
    'listSuggestions',
    'createTarget',
    'updateTarget',
    'deleteTarget',
  ]) {
    if (typeof service?.[method] !== 'function') {
      throw new TypeError(`A complete delivery service is required (${method})`);
    }
  }
  return async (endpoint, payload, signal) => {
    if (!validPayload(endpoint, payload)) {
      return {
        ok: false,
        error: { code: 'bad-request', message: invalidRequestMessage(endpoint), details: {} },
      };
    }
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'cancelled', details: {} } };
    }
    try {
      let value;
      if (endpoint === DELIVERY_ENDPOINTS.workspaceList) {
        value = typeof listWorkspaces === 'function' ? await listWorkspaces() : [];
      } else if (endpoint === DELIVERY_ENDPOINTS.notificationGet) {
        if (typeof service.getNotification !== 'function') throw new TypeError('Notification settings are unavailable');
        value = await service.getNotification(payload.botId);
      } else if (endpoint === DELIVERY_ENDPOINTS.notificationSet) {
        if (typeof service.setNotification !== 'function') throw new TypeError('Notification settings are unavailable');
        value = await service.setNotification(payload.botId, payload.config);
      } else if (endpoint === DELIVERY_ENDPOINTS.modelOptionsGet) {
        if (typeof service.getModelOptions !== 'function') throw new TypeError('Model options are unavailable');
        value = await service.getModelOptions(payload.botId);
      } else if (endpoint === DELIVERY_ENDPOINTS.modelOptionsSet) {
        if (typeof service.setModelOptions !== 'function') throw new TypeError('Model options are unavailable');
        value = await service.setModelOptions(payload.botId, payload.models);
      } else if (endpoint === DELIVERY_ENDPOINTS.listDsBotSessions) {
        value = await service.listDsBotSessions();
      } else if (endpoint === DELIVERY_ENDPOINTS.dsBotStatus) {
        value = await service.dsBotStatus(payload.botId);
      } else if (endpoint === DELIVERY_ENDPOINTS.bindDsBot) {
        value = await service.bindDsBot(payload.botId, payload.conversationKey, payload.dsBotId);
      } else if (endpoint === DELIVERY_ENDPOINTS.unbindDsBot) {
        value = await service.unbindDsBot(payload.botId, payload.conversationKey);
      } else if (endpoint === DELIVERY_ENDPOINTS.send) {
        value = await service.send(payload.botId, payload.targetId, payload.text, {
          signal,
          ...(payload.format === undefined ? {} : { format: payload.format }),
        });
      } else if (endpoint === DELIVERY_ENDPOINTS.listTargets) {
        value = await service.listTargets(payload.botId);
      } else if (endpoint === DELIVERY_ENDPOINTS.listSuggestions) {
        value = await service.listSuggestions(payload.botId);
      } else if (endpoint === DELIVERY_ENDPOINTS.createTarget) {
        value = await service.createTarget(payload.botId, payload.target);
      } else if (endpoint === DELIVERY_ENDPOINTS.updateTarget) {
        value = await service.updateTarget(payload.botId, payload.targetId, payload.target);
      } else if (endpoint === DELIVERY_ENDPOINTS.deleteTarget) {
        value = await service.deleteTarget(payload.botId, payload.targetId);
      } else if (endpoint === DELIVERY_ENDPOINTS.setSessionSync) {
        if (typeof service.setSessionSync !== 'function') {
          throw new TypeError('Session sync is unavailable');
        }
        value = await service.setSessionSync(payload.botId, payload.targetId, payload.enabled);
      } else {
        value = await service.send(
          payload.botId,
          Object.hasOwn(payload, 'target') ? payload.target : payload.targetId,
          DELIVERY_TEST_MESSAGE,
          { signal },
        );
      }
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: publicError(error) };
    }
  };
}

export function installDeliveryRpc(ctx, service, { authority, listWorkspaces } = {}) {
  return registerManagementRpc(ctx,
    DELIVERY_RPC_CHANNEL,
    createDeliveryRpcHandler(service, { listWorkspaces }),
    { authority: resolveRpcAuthority(authority) },
  );
}
