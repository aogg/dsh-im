import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * 渠道启动探测：在创建 production（会连带加载渠道 SDK、连接平台、起定时器）之前，
 * 先判断「这个渠道是否配置过至少一个可用机器人」。
 *
 * 为什么集中在这里：14 个渠道的配置路径与文档形状不同（微信个人号用 accounts、
 * Office 是设备授权而不是机器人），但「读文件 → 判断 → 记录日志」的语义一致，
 * 每个渠道各抄一份必然走样，所以只在这里维护一张表。
 *
 * 配置路径口径与各渠道 production.mjs 完全一致：
 *   <dshHome>/integrations/dsh-<channel>/config.json
 * 并允许 config.dataDir / config.configPath 覆盖（测试与自定义部署在用）。
 */

/** 机器人数组字段名：默认 bots；微信个人号是 accounts。 */
const BOT_LIST_FIELDS = Object.freeze({
  weixin: 'accounts',
});

/** 启动探测日志标签（便于在日志里按场景过滤）。 */
const LOG_TAG = '[dsh-im][channel-startup]';

/**
 * 解析某个渠道的配置根目录。
 * @param {object} config 渠道配置（宿主下发的 channel config）
 * @param {string} channel 渠道名（feishu/telegram/wecom-app/...）
 * @returns {string} 绝对路径
 */
export function resolveChannelDataDirectory(config, channel) {
  const dshHome = resolve(config?.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'));
  return resolve(config?.dataDir ?? join(dshHome, 'integrations', `dsh-${channel}`));
}

/**
 * 解析某个渠道的 config.json 路径。
 * @param {object} config 渠道配置
 * @param {string} channel 渠道名
 * @returns {string} 绝对路径
 */
export function resolveChannelConfigPath(config, channel) {
  return resolve(config?.configPath ?? join(resolveChannelDataDirectory(config, channel), 'config.json'));
}

/**
 * 判断一条机器人记录是否可建连：显式删除中/停用的记录都不建连。
 *
 * 注意口径：这里只回答「能不能建连」，不再回答「配置里有没有机器人」。
 * 两者必须分开——全部停用时如果仍按「没有可用机器人」判成未配置，宿主会跳过
 * 创建 production，界面要靠懒加载、启动日志还会误写成「机器人数量 0」。
 * @param {unknown} bot 配置里的单条机器人记录
 * @returns {boolean} true=可建连
 */
function isUsableBot(bot) {
  if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return false;
  if (bot.deletionPending === true) return false;
  if (bot.disabled === true) return false;
  if (bot.enabled === false) return false;
  return true;
}

/** 一条机器人记录是否计入「配置里存在机器人」（停用仍算已配置）。 */
function isConfiguredBotRecord(bot) {
  if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return false;
  // 删除中的记录正在被移除，不算已配置（否则全删除中的渠道会被反复拉起）。
  return bot.deletionPending !== true;
}

/**
 * 探测一个渠道是否配置了机器人。
 *
 * 返回 { configured, botCount, disabledCount, configPath, reason }：
 * - configured：配置文件里是否存在机器人记录（停用仍算已配置）；
 * - botCount：其中可建连（启用中）的数量；
 * - disabledCount：显式停用的数量。
 * 任何读取/解析失败都视为未配置（并记录日志，禁止静默吞掉）。
 * @param {object} config 渠道配置
 * @param {string} channel 渠道名
 * @param {{ logger?: object }} [options] 日志器（缺省时只返回结果）
 * @returns {Promise<{configured: boolean, botCount: number, disabledCount: number, configPath: string, reason: string}>}
 */
export async function probeChannelStartup(config, channel, { logger } = {}) {
  const configPath = resolveChannelConfigPath(config, channel);
  // ////////////////  读取配置  start  ////////////////////////////////////////////////
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // 没配过这个渠道是最常见情况，按未配置处理（不刷 warn）。
      return { configured: false, botCount: 0, configPath, reason: 'config-missing' };
    }
    // 权限/IO 失败：不能当成「没配」，但也不能因此中断整个渠道启动，
    // 记录下来后按未配置处理——RPC 仍可用，用户可修好文件后重新触发初始化。
    logger?.warn?.(
      `${LOG_TAG} channel=${channel} configured=false botCount=0 configPath=${configPath} `
      + `reason=config-unreadable errorCode=${error?.code ?? '-'} (渠道 / 未配置 / 配置文件不可读 / 错误码)`,
      error,
    );
    return { configured: false, botCount: 0, configPath, reason: 'config-unreadable' };
  }
  // ////////////////  读取配置  end ////////////////////////////////////////////////
  // ////////////////  解析配置  start  ////////////////////////////////////////////////
  let document;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    logger?.warn?.(
      `${LOG_TAG} channel=${channel} configured=false botCount=0 configPath=${configPath} `
      + `reason=config-invalid (渠道 / 未配置 / 配置文件 JSON 解析失败)`,
      error,
    );
    return { configured: false, botCount: 0, configPath, reason: 'config-invalid' };
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    logger?.warn?.(
      `${LOG_TAG} channel=${channel} configured=false botCount=0 configPath=${configPath} `
      + `reason=config-invalid documentType=${Array.isArray(document) ? 'array' : typeof document} `
      + '(渠道 / 未配置 / 配置文档不是对象 / 文档类型)',
    );
    return { configured: false, botCount: 0, configPath, reason: 'config-invalid' };
  }
  // ////////////////  解析配置  end ////////////////////////////////////////////////
  // ////////////////  判断机器人  start  ////////////////////////////////////////////////
  // Office 没有机器人概念：设备授权（deviceId + deviceTokenRef）齐全才算配置过。
  if (channel === 'office') {
    const deviceConfigured = typeof document.deviceId === 'string' && document.deviceId.trim() !== ''
      && typeof document.deviceTokenRef === 'string' && document.deviceTokenRef.trim() !== '';
    const result = {
      configured: deviceConfigured,
      botCount: deviceConfigured ? 1 : 0,
      disabledCount: 0,
      configPath,
      reason: deviceConfigured ? 'office-device-configured' : 'office-device-missing',
    };
    return result;
  }
  const field = BOT_LIST_FIELDS[channel] ?? 'bots';
  const list = Array.isArray(document[field]) ? document[field] : [];
  // 「配置里有没有机器人」与「能不能建连」是两个口径：停用仍算已配置。
  const recordCount = list.filter(isConfiguredBotRecord).length;
  const botCount = list.filter(isUsableBot).length;
  const disabledCount = recordCount - botCount;
  // 飞书的 v1 单机器人配置（根级 appId + secretRef）由渠道 store 在 load() 时迁移成
  // version 2，文件在迁移前没有 bots 数组。这里必须同样认它，否则老配置的用户重启
  // 后机器人不会被拉起（要等设置页打开才懒初始化）。
  if (botCount === 0 && channel === 'feishu'
    && typeof document.appId === 'string' && document.appId.trim() !== ''
    && typeof document.secretRef === 'string' && document.secretRef.trim() !== '') {
    return {
      configured: true,
      botCount: 1,
      disabledCount: 0,
      configPath,
      reason: 'legacy-single-bot',
    };
  }
  const result = {
    configured: recordCount > 0,
    botCount,
    disabledCount,
    configPath,
    reason: recordCount > 0
      ? (botCount > 0 ? 'bots-configured' : `${field}-all-disabled`)
      : `no-usable-${field}`,
  };
  // ////////////////  判断机器人  end ////////////////////////////////////////////////
  return result;
}
