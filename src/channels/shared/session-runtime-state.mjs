// session-runtime-state.mjs — one honest runtime state for a Session.
//
// 「运行中」从来不是会话的全部真相：一个 running=true 但早已没有任何活动的
// 会话（Host 卡死、轮询断链、会话被外部杀掉）在所有表面（飞书运行中区块、
// 列表卡、/status、Web 面板）上会永远显示「运行中」，用户点停止也没有人响应。
// 这个模块给出唯一的判定口径，所有表面共享：
//   asking  — 会话挂在未回答的提问/审批上（最该被用户看见）；
//   stale   — running=true 但最近活动已静默超过阈值，疑似卡死/超时（异常）；
//   running — running=true 且活动时间新鲜（正常运行）；
//   idle    — 没有在运行。
//
// 判定只依赖调用方已有的字段（running/asking/updatedAt），绝不发起新的读数；
// updatedAt 缺失（旧数据源、RPC 降级）时降级为原二态行为，绝不误报异常。
// 静默时长的格式化复用 queue-notice 的 formatQueueElapsed（既有字典键），
// 本模块只做判定，不造第二种时长文案。

/**
 * 静默多久算「疑似卡死」。10 分钟的依据：活跃回合会产生持续的事件流与活动
 * 时间推进（工具调用、流式输出都会刷新 updatedAt），而飞书运行中区块的刷新
 * 登记也是按「10 分钟无刷新/交互」注销的（bridge 的 RUNNING_REFRESH_IDLE_MS），
 * 两者用同一个量纲：一个真正活跃的会话不可能 10 分钟连活动时间都不动一次，
 * 静默超过该阈值即视为异常（疑似超时）。
 */
export const SESSION_RUNTIME_STALE_AFTER_MS = 10 * 60_000;

function isEpochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Judge one session's runtime state.
 *
 * @param {object} input
 * @param {boolean} [input.running] Whether the Session reports a running turn.
 * @param {boolean} [input.asking] Whether the Session is suspended on an
 *   unanswered question/approval. Wins over every other state.
 * @param {number|null} [input.updatedAt] Epoch ms of the Session's latest
 *   activity. Missing/invalid values degrade to the legacy two-state behavior.
 * @param {number} [input.now] Clock used for the staleness comparison
 *   (tests inject it; defaults to Date.now()).
 * @returns {'asking'|'stale'|'running'|'idle'}
 */
export function sessionRuntimeState({
  running = false,
  asking = false,
  updatedAt = null,
  now = Date.now(),
} = {}) {
  if (asking === true) return 'asking';
  if (running === true) {
    // Future timestamps (clock skew) and missing timestamps both keep the
    // optimistic running label: staleness must be provable, never guessed.
    if (isEpochMs(updatedAt) && isEpochMs(now) && now - updatedAt > SESSION_RUNTIME_STALE_AFTER_MS) {
      return 'stale';
    }
    return 'running';
  }
  return 'idle';
}
