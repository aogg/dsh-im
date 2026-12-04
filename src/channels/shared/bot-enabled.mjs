/**
 * 单机器人启用/停用（`enabled`）的共享判定。
 *
 * 语义（与 docs/方案/机器人启停开关方案.md 一致）：
 * - 缺字段等于启用：只有显式 `enabled === false` 才算停用；
 * - 归一化只保留显式停用，缺省不补写这个键，升级后旧配置形状不变；
 * - 停用只停本机连接，不删除凭据、配置和会话。
 *
 * 为什么集中在这里：13 个渠道都各有一份白名单式归一化函数，判定写法一旦
 * 分散就会出现「有的渠道 `!value.enabled`、有的 `value.enabled !== true`」，
 * 升级时把没有该字段的老配置整批判成停用。所有渠道只认这两个函数。
 */

/** 管理页切换单机器人启停的 RPC 端点（宿主在 startup.mjs 统一拦截）。 */
export const BOT_ENABLED_ENDPOINT = 'bot.enabled.set';

/** @param {unknown} record 配置里的一条机器人记录 @returns {boolean} 是否启用 */
export function isBotEnabled(record) {
  return !isBotDisabled(record);
}

/** @param {unknown} record 配置里的一条机器人记录 @returns {boolean} 是否显式停用 */
export function isBotDisabled(record) {
  return Boolean(record) && typeof record === 'object' && record.enabled === false;
}

/**
 * 归一化时是否落盘 `enabled`。
 * 只回显显式停用，缺省不写键：老配置文件在用户切换开关前保持原形状。
 * @param {unknown} value 待归一化的机器人记录
 * @returns {{ enabled?: false }} 需要并入归一化结果的字段
 */
export function enabledConfigFields(value) {
  return isBotDisabled(value) ? { enabled: false } : {};
}

/** @param {unknown[]} bots 机器人记录列表 @returns {number} 可建连（启用中）的数量 */
export function enabledBotCount(bots) {
  return Array.isArray(bots) ? bots.filter((bot) => isBotEnabled(bot)).length : 0;
}

/** @param {unknown[]} bots 机器人记录列表 @returns {number} 显式停用的数量 */
export function disabledBotCount(bots) {
  return Array.isArray(bots) ? bots.filter((bot) => isBotDisabled(bot)).length : 0;
}

/**
 * 校验 `bot.enabled.set` 的请求体：只接受 botId + 布尔 enabled。
 * @param {unknown} payload RPC 请求体
 * @returns {boolean} 是否合法
 */
export function validBotEnabledPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  if (keys.length === 0 || keys.some((key) => key !== 'botId' && key !== 'enabled')) return false;
  return typeof payload.botId === 'string'
    && /^[A-Za-z0-9_-]{1,128}$/.test(payload.botId)
    && typeof payload.enabled === 'boolean';
}
