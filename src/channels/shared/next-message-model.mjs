// 「下一条消息实际会用哪个模型」的唯一判定入口。
//
// 三级取值，先可信后回退：
//   1. 会话还在（会话采纳后仍绑定着）→ 会话自己的模型就是下一条消息的模型；
//   2. 会话没了（切换工作区清掉了绑定）→ 新会话判定链：该工作区记忆 > 机器人
//      记忆（由作用域只读属性 nextSessionModel 提供，与 createSession 共用同一份
//      判定，所以回执写的模型和真正建会话时选的模型一致）；
//   3. 两级记忆都没有 → Harness 部署默认模型（模型目录的 current / default）。
//
// 这个函数的唯一职责是「说得准，而且绝不耽误切换」：任何一级读失败都记一条
// 诊断后往下一级走，全部失败返回 null（调用方据此把回执那一行写成「暂时无法
// 读取」），并且整条链只有 3 秒预算——切换回执不能被模型目录读取拖住。

/**
 * 整条取值链的时间预算（毫秒）。超时按「读不到」处理，不让切换回执等下去。
 */
export const NEXT_MESSAGE_MODEL_TIMEOUT_MS = 3_000;

/** 模型选择的最小形状；provider 或 model 缺失、类型不对一律当读不到。 */
function normalizeSelection(value) {
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider : '';
  const model = typeof value.model === 'string' ? value.model : '';
  if (!provider || !model) return null;
  const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort
    ? value.reasoningEffort
    : null;
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/**
 * 解析下一条消息使用的模型。
 *
 * @param {object} harness 作用域 harness（`nextSessionModel` 由它提供）
 * @param {object} [options]
 * @param {string|null} [options.conversationKey] 会话键：解析新会话时的有效工作区
 * @param {string|null} [options.sessionId] 仍绑定的会话 ID：优先读会话自己的模型
 * @param {AbortSignal|null} [options.signal] 调用方的取消信号（与 3 秒预算合并）
 * @param {object|null} [options.logger] 诊断记录器（桥传入；纯命令模块没有）
 * @param {string} [options.logLabel] 诊断用的场景标签
 * @returns {Promise<{provider: string, model: string, reasoningEffort?: string,
 *   source: 'session'|'workspace'|'bot'|'default'}|null>}
 */
export async function resolveNextMessageModel(harness, {
  conversationKey = null,
  sessionId = null,
  signal = null,
  logger = null,
  logLabel = 'next message model',
} = {}) {
  // 调用方已经放弃了（切换方取消）：不再花任何一次读取。
  if (signal?.aborted) return null;
  const deadline = AbortSignal.timeout(NEXT_MESSAGE_MODEL_TIMEOUT_MS);
  const budget = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // 读不到模型只影响回执里那一行：记一条带场景与层级的诊断，然后继续往下一级
  // 退，绝不向上抛——切换成功不能被「模型名读不出来」说成切换失败。
  const warn = (stage, error) => {
    if (typeof logger?.warn !== 'function') return;
    logger.warn(`[dsh-im] ${logLabel}: could not read the model (${stage}):`,
      error?.message ?? error);
  };

  // ① 会话还在：会话自己的模型就是下一条消息的模型。
  if (sessionId && typeof harness?.getSessionModels === 'function') {
    try {
      const catalog = await harness.getSessionModels(sessionId, { signal: budget });
      const selection = normalizeSelection(catalog?.current);
      if (selection) return { ...selection, source: 'session' };
      warn('session', new Error('session.models returned no current model'));
    } catch (error) {
      // 会话刚被别处关掉/归档也会走到这里：按「没有会话」继续退，不是切换失败。
      warn('session', error);
    }
  }

  // ② 会话没了：新会话会怎么选（工作区记忆 > 机器人记忆）。
  if (typeof harness?.nextSessionModel === 'function') {
    try {
      const resolved = await harness.nextSessionModel({
        ...(conversationKey ? { conversationKey } : {}),
        signal: budget,
      });
      const selection = normalizeSelection(resolved?.selection);
      if (selection) {
        return {
          ...selection,
          source: resolved?.source === 'workspace' ? 'workspace' : 'bot',
        };
      }
    } catch (error) {
      warn('workspace memory', error);
    }
  }

  // ③ 两级记忆都没有：Harness 部署默认模型。llm.models 的部署默认在 `default`
  // （会话级目录里同一个位置叫 `current`），两个都认，取第一份能解析的。
  if (typeof harness?.listModels === 'function') {
    try {
      const catalog = await harness.listModels({ signal: budget });
      const selection = normalizeSelection(catalog?.current ?? catalog?.default);
      if (selection) return { ...selection, source: 'default' };
      warn('deployment default', new Error('llm.models returned no default model'));
    } catch (error) {
      warn('deployment default', error);
    }
  }
  return null;
}
