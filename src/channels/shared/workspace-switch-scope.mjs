/**
 * 工作区切换的「会话绑定影响范围」开关（回滚开关）。
 *
 * - `topic`（默认，新行为）：切换只影响发起切换的那一个话题 / 私聊，其余
 *   会话绑定原地保留（各自继续在原目录里聊）；发起处的绑定被清掉，下一条
 *   消息新建会话。
 * - `all`（旧行为）：切换把该机器人所有话题的会话绑定一起清空。
 *
 * 只认这两个值：任何缺省、拼写错误或未来新增的值都按默认的 `topic` 处理，
 * 避免一个手改坏的配置把「清空全部绑定」这个破坏性行为打开。
 */
export const DEFAULT_WORKSPACE_SWITCH_SCOPE = 'topic';

export function normalizeWorkspaceSwitchScope(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'all' ? 'all' : 'topic';
}

/**
 * 按优先级取第一个有值的配置：机器人级（bot 配置文档）> 渠道/全局配置。
 * 都没有时返回默认的新行为。
 */
export function resolveWorkspaceSwitchScope(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return normalizeWorkspaceSwitchScope(value);
  }
  return DEFAULT_WORKSPACE_SWITCH_SCOPE;
}
