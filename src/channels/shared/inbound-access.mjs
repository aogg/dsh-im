import { ACCESS_POLICY_CONVERSATION_TYPES, evaluateAccessPolicy } from './access-policy.mjs';
import { isSharedLocalCommand } from './command-permission.mjs';

export const COMMAND_PERMISSION_DENIED_MESSAGE = '你可以发送普通消息，但没有执行命令的权限。请联系管理员在 DSH 设置 → IM机器人 → 对应机器人 → 访问设置中，为你开启当前私聊或群聊场景的命令权限后重试。';

const POLICY_NOT_CONFIGURED = Object.freeze({ allowed: true, reason: 'policy-not-configured' });
const PRIVILEGED_SENDER = Object.freeze({ allowed: true, reason: 'privileged-sender' });
const ALLOWED = Object.freeze({ allowed: true, reason: 'allowed' });

/** One privileged bypass + one committed policy snapshot for one direction. */
function decideForConversationType(accessPolicy, { conversationType, senderIds, isCommand }) {
  try {
    if (typeof accessPolicy.isPrivileged === 'function'
      && accessPolicy.isPrivileged(senderIds, conversationType) === true) {
      return PRIVILEGED_SENDER;
    }
  } catch {
    // A broken privilege lookup must not bypass the persisted policy.
  }
  let policy = null;
  try {
    policy = accessPolicy.getSettings();
  } catch {
    // Provider failures are equivalent to an unavailable persisted policy.
  }
  return evaluateAccessPolicy(policy, {
    conversationType,
    senderIds,
    isCommand,
    ...(typeof accessPolicy.equals === 'function' ? { equals: accessPolicy.equals } : {}),
  });
}

/**
 * Read one committed policy snapshot and decide a single inbound event.
 * A missing provider is kept backward-compatible for direct bridge fixtures;
 * production always injects a provider, whose missing/damaged value fails closed.
 *
 * `conversationType` is normally known from the transport (message chat type or
 * delivery target kind). When it is NOT (`null`, or anything that is not
 * `direct`/`group`), the event still arrives from a real press/message, so the
 * decision is made by the configured policy in both directions and allowed only
 * when BOTH would allow it (see below) — never by returning "invalid context",
 * which used to reject a legitimate question answer on a card that had no
 * direction-prefixed conversation key (`notify:<botId>:<targetId>`).
 */
export function evaluateInboundAccess(accessPolicy, {
  conversationType,
  senderIds,
  text = '',
  hasImages = false,
  hasFiles = false,
  isCommand = isSharedLocalCommand(text, { hasImages, hasFiles }),
} = {}) {
  if (!accessPolicy) return POLICY_NOT_CONFIGURED;
  if (ACCESS_POLICY_CONVERSATION_TYPES.includes(conversationType)) {
    return decideForConversationType(accessPolicy, { conversationType, senderIds, isCommand });
  }
  // 方向未知（旧卡片路由缺字段、合成键、异常数据）时不能二选一放行：私聊与
  // 群聊是两套独立设置，只按其中一套放行就会把「只在一个方向被允许」的人
  // 放进另一个方向。这里取交集——两个方向都不拒绝才放行，因此判定结果
  // 永不宽于任一已配置方向，安全边界不变；它只把过去一律 fail-closed 的
  // 「上下文非法」变成为「按配置判定」，并保留拒绝原因便于日志定位。
  for (const candidate of ACCESS_POLICY_CONVERSATION_TYPES) {
    const result = decideForConversationType(accessPolicy, {
      conversationType: candidate,
      senderIds,
      isCommand,
    });
    if (!result.allowed) return result;
  }
  return ALLOWED;
}
