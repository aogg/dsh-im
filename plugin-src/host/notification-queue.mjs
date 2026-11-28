/**
 * 通知投递队列：每个 (botId, targetId) 一条，替换原「令牌桶 + 同错误合并」的
 * **丢弃式**限流（旧实现配额不足就直接丢掉通知，用户层面表现为「通知莫名少了
 * 几条，日志里只有一行 debug」）。
 *
 * 队列只做一件事：把「已经决定要发的每一条通知」按可解释的顺序、以平台能承受的
 * 节奏送出去，**绝不因为量大而丢内容**。四个语义互相独立：
 *
 * ── 1. 出队顺序（每会话 FIFO + 跨会话最新优先）────────────────────────────
 * 会话键 = sessionId。
 *   - 同一会话内严格 FIFO：先入队的先发，后来者永远不插到同会话前一条前面；
 *   - 跨会话：取「该会话最近一次入队」序号最大的那个会话，发它队列的**第一条**。
 *     （序号是进程内单调递增计数器，不用时间戳比时间，避免同毫秒并列。）
 *
 * 例子（A 入队 a1 → B 入队 b1 → C 入队 c1 → A 再入队 a2，入队序号 1..4）：
 *   会话最近入队序号 A=4 > C=3 > B=2。
 *   ① A 最新 → 取 A 的队头 a1（不是 a2：会话内部 FIFO）；
 *   ② A 出队后仍有 a2，且 A 的「最近入队序号」仍是 4（最大）→ 再取 a2；
 *   ③ 然后 C 的 c1；④ 最后 B 的 b1。
 *   → 出队顺序 a1、a2、c1、b1。
 * 这就是「先进后出」的口径：会话优先级由它最近一次入队决定，会话内部不插队。
 * 注意：某个会话一次性堆了很多条时它会一直排在最前（它就是最新的那个会话），
 * 直到别的会话又入队把它顶下去——这是「最新优先」的必然结果，不是 bug；真正
 * 防止无限堆积的是下面的上限。
 *
 * ── 2. 有界（默认每目标 1000 条）───────────────────────────────────────────
 * 排队中的条数超过 maxPerTarget 时，丢掉**全局入队序号最小**（最旧）的那一条
 * （不丢新来的：新来的才是用户正在等的那条）。丢的同时对同一 (bot,target) 只
 * 告警一次：告警标记在该目标下一次**真实发送成功**时复位（用户可见地恢复了），
 * 在此之前继续溢出也不再刷日志——每个溢出窗口一条 warn，外加每条丢弃一条 debug。
 *
 * ── 3. 节奏（技术底线，不是防刷屏）─────────────────────────────────────────
 * 同一 (bot,target) 两条之间至少间隔 minIntervalMs（默认 1000ms），避免平台 429。
 * 间隔期间队列积压、不回退、不丢弃。间隔计时器一律 unref()，绝不阻止宿主退出。
 *
 * ── 4. 关闭 ───────────────────────────────────────────────────────────────
 * close() 尽力在 drainTimeoutMs（默认 3 秒）内排空；超时仍未发出去的排队项统一
 * 结算为「未投递」（对应的 Promise 得到 false），并记一条带**剩余条数 + 每会话
 * 条数摘要 + 累计溢出丢弃数**的 warn——不允许静默丢弃。关闭中/关闭后的新入队
 * 不再排队（队列已停排程，排队等于静默丢弃），直接发送。
 *
 * 设计约束：本模块不依赖任何渠道实现、不碰文件、不认识通知正文，交付物只是
 * 「一个 deliver() 回调 + 一个最终是否发出的布尔」，因此可以独立单测。
 */

export const DEFAULT_QUEUE_MAX_PER_TARGET = 1000;
export const DEFAULT_QUEUE_MIN_INTERVAL_MS = 1000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 3000;

/** 同错误指纹只取 kind + message 前 80 字（与改造前的合并判据一致）。 */
const ERROR_FINGERPRINT_MESSAGE_LENGTH = 80;
/** botId 与 targetId 之间不会出现的分隔符。 */
const KEY_SEPARATOR = '\u0000';

function positiveInteger(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeNumber(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * 把插件配置 `config.notificationLimits` 翻译成队列参数。
 *
 * 新键：`queueMaxPerTarget`（1000）、`queueMinIntervalMs`（1000）、
 * `errorMergeMs`（0 = 关闭）、`drainTimeoutMs`（3000）。
 * 旧键 `perMinute` 仍然解析但**不再用于丢弃**：读到就记一条 debug 说明它已失效，
 * 避免老配置静默无效。
 */
export function notificationQueueOptions(limits, { logger = null } = {}) {
  const configured = limits !== null && typeof limits === 'object' ? limits : {};
  if (Object.hasOwn(configured, 'perMinute')) {
    logger?.debug?.(
      '[dsh-im][事件通知][投递队列][配置] ignored deprecated notificationLimits.perMinute'
        + ' (notices are queued now, never dropped over a quota)'
        + ` perMinute=${String(configured.perMinute)}`
        + ' replacedBy=notificationLimits.queueMaxPerTarget/notificationLimits.queueMinIntervalMs',
    );
  }
  return {
    maxPerTarget: positiveInteger(configured.queueMaxPerTarget, DEFAULT_QUEUE_MAX_PER_TARGET),
    minIntervalMs: nonNegativeNumber(configured.queueMinIntervalMs, DEFAULT_QUEUE_MIN_INTERVAL_MS),
    errorMergeMs: nonNegativeNumber(configured.errorMergeMs, 0),
    drainTimeoutMs: positiveInteger(configured.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS),
  };
}

/**
 * 建一条队列集合（内部每个 (bot,target) 一条独立队列）。
 *
 * `now` / `setTimer` / `clearTimer` / `unrefTimer` 可注入：单测用假时钟推进节流
 * 间隔；生产一律真实定时器且 unref。
 */
export function createNotificationQueue({
  logger = console,
  maxPerTarget = DEFAULT_QUEUE_MAX_PER_TARGET,
  minIntervalMs = DEFAULT_QUEUE_MIN_INTERVAL_MS,
  errorMergeMs = 0,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  unrefTimer = true,
  now = Date.now,
} = {}) {
  const limit = positiveInteger(maxPerTarget, DEFAULT_QUEUE_MAX_PER_TARGET);
  const intervalMs = nonNegativeNumber(minIntervalMs, DEFAULT_QUEUE_MIN_INTERVAL_MS);
  // 同错误合并默认关闭（0 = 关）：它同样会丢内容，需要显式配置才恢复。
  const mergeWindowMs = nonNegativeNumber(errorMergeMs, 0);
  const drainBudgetMs = positiveInteger(drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS);

  /** `${botId}\0${targetId}` → 该目标的队列状态 */
  const targets = new Map();
  /** 正在跑的 drain Promise 集合（close() 用它判断是否已排空） */
  const drains = new Set();
  /** 单调递增入队序号：判定「谁最新」「谁最旧」都只认它，不认时间戳。 */
  let seq = 0;
  let closing = false;
  let closed = false;
  /** 累计溢出丢弃条数（跨目标，仅用于关闭摘要与 stats）。 */
  let droppedTotal = 0;

  const stateFor = (botId, targetId) => {
    const key = `${botId}${KEY_SEPARATOR}${targetId}`;
    let state = targets.get(key);
    if (state === undefined) {
      state = {
        key,
        botId,
        targetId,
        /** sessionKey → { items: [], lastSeq }；items 是会话内的 FIFO 队列 */
        sessions: new Map(),
        /** 排队中（尚未取出发送）的条数，上限判据用它 */
        queued: 0,
        /** 正在发送的那一条（关闭摘要要把它算进所属会话） */
        inFlight: null,
        /**
         * 上一次发送完成时刻；null = 该目标还没发过，第一条不等间隔。
         * 用 null 而不是 0 当哨兵：注入的假时钟完全可能从 0 开始。
         */
        lastSentAt: null,
        /** 该目标的 drain 循环是否在跑（每目标串行发送） */
        running: false,
        /** 溢出告警标记：真实发送成功后复位 */
        overflowWarned: false,
        /** 同错误合并的指纹与时刻（仅 errorMergeMs > 0 时维护） */
        mergeFingerprint: '',
        mergeAt: 0,
      };
      targets.set(key, state);
    }
    return state;
  };

  const pendingTotal = () => {
    let total = 0;
    for (const state of targets.values()) total += state.queued + (state.inFlight === null ? 0 : 1);
    return total;
  };

  /**
   * 一次性等待。`unref: true`（节流间隔）用 unref 定时器，绝不阻止宿主退出；
   * `unref: false`（close 的排空预算）用普通定时器，最多占用这么久。
   */
  const sleep = (ms, { unref = true } = {}) => new Promise((resolveSleep) => {
    const timer = setTimer(resolveSleep, ms);
    if (unref && unrefTimer && typeof timer?.unref === 'function') timer.unref();
  });

  const errorFingerprint = (error) => {
    const kind = typeof error?.kind === 'string' && error.kind ? error.kind : 'unknown';
    const message = typeof error?.message === 'string' ? error.message : '';
    return `${kind}:${message.slice(0, ERROR_FINGERPRINT_MESSAGE_LENGTH)}`;
  };

  /** 取出「最近入队序号最大」的会话的队头（同一会话内永远按 FIFO）。 */
  const takeNext = (state) => {
    let bestSessionKey = null;
    let bestSession = null;
    for (const [sessionKey, session] of state.sessions) {
      if (session.items.length === 0) continue;
      if (bestSession === null || session.lastSeq > bestSession.lastSeq) {
        bestSessionKey = sessionKey;
        bestSession = session;
      }
    }
    if (bestSession === null) return null;
    const item = bestSession.items.shift();
    if (bestSession.items.length === 0) state.sessions.delete(bestSessionKey);
    state.queued -= 1;
    return item;
  };

  /**
   * 溢出：丢掉**全局入队序号最小**的那一条（跨会话取最旧），告警每个溢出窗口一次。
   */
  const dropOldest = (state) => {
    let oldest = null;
    for (const [sessionKey, session] of state.sessions) {
      const head = session.items[0];
      if (head === undefined) continue;
      if (oldest === null || head.seq < oldest.item.seq) oldest = { sessionKey, session, item: head };
    }
    if (oldest === null) return null;
    oldest.session.items.shift();
    if (oldest.session.items.length === 0) state.sessions.delete(oldest.sessionKey);
    state.queued -= 1;
    droppedTotal += 1;
    oldest.item.settle(false);
    logger.debug?.(
      '[dsh-im][事件通知][投递队列][溢出] dropped oldest queued notification'
        + ` bot=${state.botId} target=${state.targetId} limit=${limit}`
        + ` dropped_session=${oldest.item.sessionId} dropped_seq=${oldest.item.seq}`
        + ` queued=${state.queued}`,
    );
    if (!state.overflowWarned) {
      state.overflowWarned = true;
      logger.warn?.(
        '[dsh-im][事件通知][投递队列][溢出] queue over limit, the oldest notifications are dropped'
          + ` bot=${state.botId} target=${state.targetId} limit=${limit}`
          + ` dropped_session=${oldest.item.sessionId} dropped_seq=${oldest.item.seq}`
          + ` queued=${state.queued}`
          + ' note=one-warn-per-overflow-window-until-next-successful-send',
      );
    }
    return oldest.item;
  };

  /** 发一条：失败只记 debug（调用方按既有文案汇总 warn），绝不让 Promise 抛出去。 */
  const deliverItem = async (state, item) => {
    state.inFlight = item;
    let delivered = false;
    try {
      await item.deliver();
      delivered = true;
      state.lastSentAt = now();
      // 真的发出去了 = 溢出的后果已经对用户可见地恢复：复位告警标记，
      // 之后再溢出才重新告警一次。
      state.overflowWarned = false;
    } catch (error) {
      logger.debug?.(
        '[dsh-im][事件通知][投递队列][发送失败] item failed'
          + ` bot=${state.botId} target=${state.targetId} session=${item.sessionId}`
          + ` seq=${item.seq} [${error?.code ?? error?.name ?? 'error'}]`,
      );
    } finally {
      state.inFlight = null;
      item.settle(delivered);
    }
  };

  /**
   * 每个目标一个串行 drain：先等够最小间隔，再取「最新活跃会话的队头」发送。
   * 循环不因 close() 提前退出（close 自己等结果），也从不向外抛错。
   */
  const startDrain = (state) => {
    if (state.running || state.queued === 0) return;
    state.running = true;
    const drain = (async () => {
      try {
        for (;;) {
          if (state.queued === 0) break;
          const waitMs = state.lastSentAt === null
            ? 0
            : Math.max(0, state.lastSentAt + intervalMs - now());
          if (waitMs > 0) await sleep(waitMs);
          const item = takeNext(state);
          if (item === null) break;
          await deliverItem(state, item);
        }
      } finally {
        state.running = false;
        drains.delete(drain);
      }
    })();
    drains.add(drain);
  };

  /**
   * 入队一条通知，返回 `Promise<boolean>`：true = 真的发出去了；
   * false = 溢出被丢 / 发送失败 / 被同错误合并窗口并掉 / 关闭超时未发。
   * 该 Promise 永不 reject。
   */
  const enqueue = ({ botId, targetId, sessionId = null, deliver, error = null } = {}) => {
    if (typeof deliver !== 'function') {
      throw new TypeError('a queued notification requires a deliver() function');
    }
    const bot = botId === undefined || botId === null ? '' : String(botId);
    const target = targetId === undefined || targetId === null ? '' : String(targetId);
    // 会话键：正常路径一定带 sessionId；缺失时退回 bot，保证仍然有序。
    const session = sessionId === undefined || sessionId === null || sessionId === ''
      ? `bot:${bot}`
      : String(sessionId);
    // 关闭中 / 已关闭：队列已停止排程，再排队就是静默丢弃——直接发（不再节流）。
    if (closing || closed) {
      return Promise.resolve()
        .then(() => deliver())
        .then(() => true, (directError) => {
          logger.debug?.(
            '[dsh-im][事件通知][投递队列][关闭后直达] direct send failed'
              + ` bot=${bot} target=${target} session=${session}`
              + ` [${directError?.code ?? directError?.name ?? 'error'}]`,
          );
          return false;
        });
    }
    const state = stateFor(bot, target);
    // 同错误合并窗口（默认 0 = 关闭）：只有显式配置后才可能丢重复的错误正文。
    const hasError = error !== null && error !== undefined;
    if (hasError && mergeWindowMs > 0) {
      const fingerprint = errorFingerprint(error);
      const at = now();
      if (state.mergeFingerprint === fingerprint && at - state.mergeAt < mergeWindowMs) {
        logger.debug?.(
          '[dsh-im][事件通知][投递队列][同错误合并] duplicate error notice merged'
            + ` bot=${bot} target=${target} session=${session}`
            + ` window=${mergeWindowMs}ms fingerprint="${fingerprint}"`,
        );
        return Promise.resolve(false);
      }
      state.mergeFingerprint = fingerprint;
      state.mergeAt = at;
    }
    const item = { seq: ++seq, sessionId: session, deliver, settled: false };
    const settled = new Promise((resolveItem) => {
      item.settle = (delivered) => {
        if (item.settled) return;
        item.settled = true;
        resolveItem(delivered === true);
      };
    });
    let sessionState = state.sessions.get(session);
    if (sessionState === undefined) {
      sessionState = { items: [], lastSeq: 0 };
      state.sessions.set(session, sessionState);
    }
    sessionState.items.push(item);
    // 「该会话最近一次入队」——跨会话出队优先级的唯一判据。
    sessionState.lastSeq = item.seq;
    state.queued += 1;
    if (state.queued > limit) dropOldest(state);
    startDrain(state);
    return settled;
  };

  /** 关闭摘要：剩余条数 + 每会话条数（含正在发送的那条）。 */
  const remainingSummary = () => {
    const perSession = new Map();
    let remaining = 0;
    for (const state of targets.values()) {
      for (const [sessionKey, session] of state.sessions) {
        if (session.items.length === 0) continue;
        perSession.set(sessionKey, (perSession.get(sessionKey) ?? 0) + session.items.length);
        remaining += session.items.length;
      }
      if (state.inFlight !== null) {
        const key = state.inFlight.sessionId;
        perSession.set(key, (perSession.get(key) ?? 0) + 1);
        remaining += 1;
      }
    }
    return {
      remaining,
      perSession: [...perSession].map(([sessionId, count]) => ({ sessionId, count })),
    };
  };

  /**
   * 停止排程并尽力排空。真实定时器的节流间隔在关闭期间照常生效（429 风险不因
   * 退出而消失），因此排空上限就是 drainTimeoutMs。重复调用返回同一个 Promise
   * （宿主 effect 清理与显式 close 可能同时到达，不能各排一次空）。
   */
  const closeOnce = async ({ timeoutMs = drainBudgetMs } = {}) => {
    closing = true;
    const budgetMs = positiveInteger(timeoutMs, drainBudgetMs);
    const before = remainingSummary();
    if (before.remaining > 0) {
      logger.info?.(
        '[dsh-im][事件通知][投递队列][关闭] draining pending notifications'
          + ` remaining=${before.remaining} budget=${budgetMs}ms`
          + ` sessions=${before.perSession.map((entry) => `${entry.sessionId}:${entry.count}`).join(',')}`,
      );
    }
    let budgetTimer = null;
    const budget = new Promise((resolveBudget) => {
      // 关闭预算用 ref 的定时器：允许最多等这么久再收尾（有界）。
      budgetTimer = setTimer(() => resolveBudget(false), budgetMs);
    });
    const drained = await Promise.race([
      (async () => {
        while (drains.size > 0) await Promise.allSettled([...drains]);
        return true;
      })(),
      budget,
    ]);
    // 排空成功要立刻撤掉预算定时器，否则它会把进程多留 budgetMs。
    if (drained && budgetTimer !== null) clearTimer(budgetTimer);
    let result = { drained: true, remaining: 0, perSession: [] };
    if (!drained) {
      const summary = remainingSummary();
      // 超时未发完：把排队项统一结算为「未投递」，并记一条带剩余条数 + 每会话
      // 条数摘要的 warn（不允许静默丢弃）。
      for (const state of targets.values()) {
        for (const session of state.sessions.values()) {
          for (const item of session.items.splice(0)) item.settle(false);
        }
        state.sessions.clear();
        state.queued = 0;
      }
      if (summary.remaining > 0) {
        logger.warn?.(
          '[dsh-im][事件通知][投递队列][关闭][未发完] queue drain timed out, notifications were not delivered'
            + ` remaining=${summary.remaining}`
            + ` sessions=${summary.perSession.map((entry) => `${entry.sessionId}:${entry.count}`).join(',')}`
            + ` droppedByOverflow=${droppedTotal}`
            + ` budget=${budgetMs}ms`,
        );
      }
      result = { drained: false, ...summary };
    }
    closed = true;
    return result;
  };

  let closingPromise = null;
  const close = (options = {}) => {
    if (closingPromise === null) closingPromise = closeOnce(options);
    return closingPromise;
  };

  return Object.freeze({
    maxPerTarget: limit,
    minIntervalMs: intervalMs,
    errorMergeMs: mergeWindowMs,
    drainTimeoutMs: drainBudgetMs,
    enqueue,
    close,
    /** 只读观察面（单测/诊断）：排队条数、累计溢出丢弃数、每目标明细。 */
    stats() {
      const perTarget = [];
      for (const state of targets.values()) {
        perTarget.push({
          botId: state.botId,
          targetId: state.targetId,
          queued: state.queued,
          inFlight: state.inFlight !== null ? state.inFlight.sessionId : null,
          sessions: state.sessions.size,
        });
      }
      return { pending: pendingTotal(), dropped: droppedTotal, targets: perTarget };
    },
  });
}
