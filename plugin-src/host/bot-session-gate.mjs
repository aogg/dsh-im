/**
 * 进程级「机器人会话门」单例。
 *
 * 为什么是独立模块：bot-session-registry 已经是这套判据的唯一权威档案，但
 * 需要用它做 O(1) 前置门的监听器分散在 workspace-notifier / session-sync-
 * coordinator / ds-bot-question-sync / session-title-prefix 里；如果它们直接
 * import 档案模块，就会形成循环依赖（档案要复用 session-title-prefix 的渠道
 * 前缀判据）。所以门只依赖「档案装进来的一份只读视图」，方向永远是
 * 「监听器 → 门 → (安装方写入档案)」，谁也不反过来依赖监听器。
 *
 * 语义（三条都必须成立才算「可判定为无关」）：
 *   1. 有档案被安装（没有安装 = 无法判定，一律放行，保持历史行为）；
 *   2. 档案已完成预加载（异步预加载没结束前，内存里还没有磁盘上的历史会话，
 *      此时按「没有命中」过滤会把真正的机器人会话漏掉——宁可不优化也不漏）；
 *   3. 该 sessionId 不在档案里。
 */

/** 当前生效的档案视图；同一进程只会有一份 Host 安装它。 */
let activeGate = null;

/**
 * 安装一份机器人会话档案视图。
 * @param gate - 至少实现 isBotSession(sessionId) / isReady() / hasBotSessions()
 *   的三个只读方法；本模块只调用这三个，不持有任何写入口。
 * @returns 幂等 disposer：只有当前登记的仍是这一份时才清除。
 */
export function registerBotSessionGate(gate) {
  if (!gate || typeof gate.isBotSession !== 'function') {
    throw new TypeError('Bot session gate requires isBotSession()');
  }
  activeGate = gate;
  return () => {
    if (activeGate === gate) activeGate = null;
  };
}

/**
 * 当前登记的档案视图，没有则 null（给需要更多判据的调用方，例如需要
 * `hasBotSessions()` 来决定是否连 session-sync 目标都不查）。
 */
export function currentBotSessionGate() {
  return activeGate;
}

/**
 * 这个 sessionId 是否「确定不是机器人会话」——所有重量级 session/event 监听器
 * 的入口短路都问它。
 *
 * 恒为 O(1)（一次 Map/Set 命中）：绝不做扫描、不构造 Promise、不读盘。
 * 返回 false 时调用方必须继续走原逻辑，保证「档案缺失/未就绪/未安装」与改造前
 * 逐字节一致。
 * @param sessionId - Host 的 Session id。
 */
export function isDefinitelyNotBotSession(sessionId) {
  const gate = activeGate;
  if (!gate) return false;
  if (typeof sessionId !== 'string' || !sessionId) return false;
  if (gate.isReady() !== true) return false;
  return gate.isBotSession(sessionId) !== true;
}

/**
 * 进程内是否存在任何机器人会话（档案已就绪且非空）。用来让「连档案都不需要
 * 查」的极端情况（一个 IM 渠道都没启用过）更早短路；未安装/未就绪同样返回
 * true（保守放行）。
 */
export function mayHaveBotSessions() {
  const gate = activeGate;
  if (!gate) return true;
  if (gate.isReady() !== true) return true;
  return gate.hasBotSessions() !== false;
}

/**
 * 等到门视图「可判定」为止（档案预加载结束）。给启动期一次性批量扫描用：
 * 预加载还没结束时谁都判不了，与其把全部历史会话都排一遍，不如等这几毫秒。
 * 没有安装档案时立即解决（保持「不做任何过滤」的历史行为）。
 */
export function whenBotSessionGateReady() {
  const gate = activeGate;
  if (!gate || typeof gate.whenLoaded !== 'function') return Promise.resolve();
  return Promise.resolve(gate.whenLoaded());
}
