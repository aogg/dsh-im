// 插话（steer）状态结算表。
//
// 一次插话被服务端接受只说明「已进入下一步读取队列」，并不等于它真的被执行过：
//   · 提交成功后，渠道原消息上的 👀（processing）表示「已接收 / 排队中」；
//   · 只有观察到 `user/message` 事件、且它的 `data.source.rpcId` 等于本次提交的
//     inputRpcId，才能判定这条插话被这一轮真正取走 —— 此时把表情切成完成态；
//   · 回合以 aborted / error 结束时插话仍在 inbox 里（DSH 的 next-step 不因
//     cancel 清空），所以只发一条文字说明「插话已保留，将在新一轮继续执行」，
//     表情继续排队，等真正被消费再切完成；
//   · 30 分钟既没有消费事件也没有后续回合，清理表情（不发消息）并记日志，避免
//     永久挂着一个「排队中」的表情。
//
// 事件来源由渠道提供：飞书把它已有的全局 mux 事件直接喂进来；复用
// TextHarnessBridge 的渠道在没有待结算登记时退订 mux（见 text-harness-bridge）。
// 断线重连后用 `session.history` 补扫 rpcId，避免漏结算。

import { t } from './i18n.mjs';

/** 一条插话在没有消费事件时最多挂多久的表情。 */
export const STEER_RECEIPT_TIMEOUT_MS = 30 * 60 * 1000;

// 已结束回合的 reason.kind 分类。DSH 只会给出 completed / max-tokens /
// aborted / error；`stopped`、`cancelled` 等是历史/兼容写法，一律按停止处理。
const STOPPED_REASONS = new Set(['aborted', 'cancelled', 'canceled', 'stopped', 'interrupted']);
const FAILED_REASONS = new Set(['error', 'failed', 'failure']);

// 一个 session+turn 只发一条文字；表本身只做去重，不做长期记账。
const MAX_NOTIFIED_TURNS = 500;

// 同会话补扫最多连续跑几遍（每遍只为覆盖「读取期间新登记」的条目），防止病态
// 情况下无限自激。
const MAX_RESCAN_PASSES = 3;

/** 回合结束原因 → 'stopped' | 'failed' | null（completed 等不通知）。 */
export function steerTurnEndKind(reason) {
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  if (typeof kind !== 'string' || !kind) return null;
  const normalized = kind.trim().toLowerCase();
  if (STOPPED_REASONS.has(normalized)) return 'stopped';
  if (FAILED_REASONS.has(normalized)) return 'failed';
  return null;
}

/**
 * 回合被停止/失败、而插话还没被消费时的说明。插话本身没有失败——它仍在
 * inbox 里等下一轮，所以这里只解释「为什么还没执行」。
 */
export function steerTurnNoticeText(kind) {
  return kind === 'stopped'
    ? t('本轮任务已停止，插话已保留，将在新一轮继续执行。')
    : t('本轮任务失败，插话已保留，将在新一轮继续执行。');
}

const NOOP = () => {};

/**
 * 待结算插话登记表。一个渠道一份，纯内存（进程重启后旧登记自然消失，
 * 用户侧只剩一条已经无法追踪的表情，与重启前排队消息的处理口径一致）。
 */
export class SteerReceiptTracker {
  #entries = new Map();
  #bySession = new Map();
  #byRpcId = new Map();
  #byMessageId = new Map();
  #notifiedTurns = new Map();
  #timers = new Map();
  #logger;
  #label;
  #timeoutMs;
  #readHistory;
  #onEmpty;
  #closed = false;
  // 按会话合并补扫：sessionId → 在途的读取 Promise，以及「读完再补一遍」标记。
  #rescanning = new Map();
  #rescanQueued = new Set();

  constructor({
    logger = console,
    label = 'channel',
    timeoutMs = STEER_RECEIPT_TIMEOUT_MS,
    readHistory = null,
    onEmpty = null,
  } = {}) {
    this.#logger = logger;
    this.#label = label;
    this.#timeoutMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : STEER_RECEIPT_TIMEOUT_MS;
    this.#readHistory = typeof readHistory === 'function' ? readHistory : null;
    this.#onEmpty = typeof onEmpty === 'function' ? onEmpty : null;
  }

  get size() {
    return this.#entries.size;
  }

  /**
   * Whether this message already has a receipt waiting for consumption. The
   * queue chain asks before clearing or finishing a queued message's reaction:
   * a message whose "插入当前任务" press was accepted settles through its
   * receipt (on consumption), never through the queue lane that now skips it.
   */
  isTracked(messageId) {
    if (typeof messageId !== 'string' || !messageId) return false;
    return this.#byMessageId.has(messageId);
  }

  #warn(message, error) {
    if (error === undefined) this.#logger.warn?.(`[dsh-im:${this.#label}] ${message}`);
    else this.#logger.warn?.(`[dsh-im:${this.#label}] ${message}`, error?.message ?? error);
  }

  /**
   * 登记一条「已接受、待结算」的插话。返回 false 表示无法追踪（缺少会话或
   * rpcId、已关闭），调用方应退回「提交即完成」的旧行为。
   */
  register({
    key = null, sessionId, turn = null, rpcId, messageId = null, text = null,
    settle = null, expire = null, notify = null,
  } = {}) {
    if (this.#closed) return false;
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (typeof rpcId !== 'string' || !rpcId) return false;
    const id = `${sessionId}\u0000${rpcId}`;
    // 同一次提交重复登记只保留一份；同一条消息重复登记时后来的覆盖前面的，
    // 避免一条消息挂着两个待结算项、表情互相踩。
    if (this.#entries.has(id)) return true;
    if (typeof messageId === 'string' && messageId) {
      const previous = this.#byMessageId.get(messageId);
      if (previous !== undefined) this.#drop(previous);
    }
    const entry = {
      id,
      key: typeof key === 'string' ? key : null,
      sessionId,
      turn: Number.isSafeInteger(turn) ? turn : null,
      rpcId,
      messageId: typeof messageId === 'string' && messageId ? messageId : null,
      text: typeof text === 'string' ? text : null,
      settle: typeof settle === 'function' ? settle : NOOP,
      expire: typeof expire === 'function' ? expire : NOOP,
      notify: typeof notify === 'function' ? notify : null,
      registeredAt: Date.now(),
    };
    this.#entries.set(id, entry);
    this.#byRpcId.set(rpcId, id);
    if (entry.messageId) this.#byMessageId.set(entry.messageId, id);
    let session = this.#bySession.get(sessionId);
    if (!session) {
      session = new Set();
      this.#bySession.set(sessionId, session);
    }
    session.add(id);
    this.#arm(entry);
    return true;
  }

  /**
   * 喂一个 mux 事件。返回 true 表示这条事件结掉了一条待结算登记。
   *
   * `user/message` + `data.source.rpcId` 匹配 = 插话被这一轮取走；
   * `turn/end` = 回合边界，未消费的插话按停止/失败给出说明。
   */
  onSessionEvent(sessionId, event) {
    if (this.#closed) return false;
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (!event || typeof event !== 'object') return false;
    if (event.type === 'turn/end') return this.#onTurnEnd(sessionId, event);
    if (event.type !== 'user/message') return false;
    const rpcId = event.data?.source?.rpcId;
    if (typeof rpcId !== 'string' || !rpcId) return false;
    const id = this.#byRpcId.get(rpcId);
    if (id === undefined) return false;
    const entry = this.#entries.get(id);
    if (!entry || entry.sessionId !== sessionId) return false;
    this.#drop(id);
    try {
      entry.settle();
    } catch (error) {
      this.#warn('settling a consumed steer receipt failed:', error);
    }
    return true;
  }

  #onTurnEnd(sessionId, event) {
    const kind = steerTurnEndKind(event.data?.reason);
    if (kind === null) return false;
    const ids = this.#bySession.get(sessionId);
    if (!ids || ids.size === 0) return false;
    const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : null;
    const candidates = [...ids]
      .map((id) => this.#entries.get(id))
      .filter((entry) => entry
        && (turn === null || entry.turn === null || entry.turn === turn));
    if (candidates.length === 0) return false;
    // 同一回合同一 session 只发一条说明：多条插话共用这一轮，逐条发等于刷屏。
    const noticeKey = `${sessionId}\u0000${turn ?? '-'}`;
    if (this.#notifiedTurns.has(noticeKey)) return false;
    this.#markNotified(noticeKey);
    const text = steerTurnNoticeText(kind);
    const target = candidates.find((entry) => typeof entry.notify === 'function');
    if (!target) return true;
    void Promise.resolve()
      .then(() => target.notify(text))
      .catch((error) => this.#warn('could not send the steer turn-end notice:', error));
    return true;
  }

  #markNotified(noticeKey) {
    this.#notifiedTurns.set(noticeKey, Date.now());
    while (this.#notifiedTurns.size > MAX_NOTIFIED_TURNS) {
      const oldest = this.#notifiedTurns.keys().next().value;
      if (oldest === undefined) break;
      this.#notifiedTurns.delete(oldest);
    }
  }

  /**
   * 登记后的立即补扫。提交接受的 RPC 响应与被消费的 `user/message` 事件走两条
   * 不同的通道，**它们之间没有顺序保证**：事件完全可能在 `register()` 之前就到
   * 达并被丢掉，此时只靠 mux 会一直等到 30 分钟超时——用户看到的是「表情永远
   * 不动」。所以登记成功后立刻读一次有界的会话历史，把这条提交的 rpcId 补结算
   * 回来。
   *
   * 去重/合并：同一个会话同一时刻最多一次历史读取；读取在途时又登记了新插话，
   * 只排一次「跑完再补一遍」（覆盖读取快照之后才登记、或因合并被跳过的条目），
   * 不会因为连续插话而排队 N 次读取。会话一旦没有待结算项就不再读取。
   *
   * 失败降级：历史读取失败只记 warn，不影响已经成功的提交，也不重试；这条登记
   * 继续等 mux 事件（或超时清理）。
   */
  requestRescan(sessionId = null) {
    if (this.#closed || !this.#readHistory) return Promise.resolve(0);
    const sessionIds = typeof sessionId === 'string' && sessionId
      ? [sessionId]
      : [...this.#bySession.keys()];
    const tasks = [];
    for (const id of sessionIds) {
      if (!this.#bySession.has(id)) continue;
      tasks.push(this.#rescanSession(id));
    }
    if (tasks.length === 0) return Promise.resolve(0);
    return Promise.all(tasks).then((counts) => counts.reduce((sum, count) => sum + count, 0));
  }

  /** 重连补扫：与登记后的补扫同一实现，覆盖全部有待结算项的会话。 */
  async resume() {
    return this.requestRescan(null);
  }

  #rescanSession(sessionId) {
    const inFlight = this.#rescanning.get(sessionId);
    if (inFlight) {
      // 同会话连续插话：合并成「本次读完后补跑一遍」，而不是各起一次读取。
      this.#rescanQueued.add(sessionId);
      return inFlight;
    }
    let task;
    task = (async () => {
      let settled = 0;
      for (let pass = 0; pass < MAX_RESCAN_PASSES; pass += 1) {
        if (this.#closed || !this.#bySession.has(sessionId)) break;
        settled += await this.#scanSessionOnce(sessionId);
        // 只有「读取期间又来了登记」才补第二遍；没有就不再多读。
        if (!this.#rescanQueued.delete(sessionId)) break;
      }
      this.#rescanQueued.delete(sessionId);
      return settled;
    })().finally(() => {
      if (this.#rescanning.get(sessionId) === task) this.#rescanning.delete(sessionId);
    });
    this.#rescanning.set(sessionId, task);
    return task;
  }

  /**
   * 一次有界历史扫描：只回放 `user/message`（历史里的 turn/end 早已发生过，
   * 重放会补发过时的「回合已停止」说明）。
   */
  async #scanSessionOnce(sessionId) {
    let events;
    try {
      events = await this.#readHistory(sessionId);
    } catch (error) {
      this.#warn('could not read the Session history for steer receipts:', error);
      return 0;
    }
    if (this.#closed || !Array.isArray(events)) return 0;
    let settled = 0;
    for (const row of events) {
      if (this.#closed) break;
      const event = row?.event ?? row;
      if (event?.type !== 'user/message') continue;
      if (this.onSessionEvent(sessionId, event)) settled += 1;
    }
    return settled;
  }

  #arm(entry) {
    const timer = setTimeout(() => {
      this.#timers.delete(entry.id);
      if (!this.#entries.has(entry.id)) return;
      this.#drop(entry.id);
      this.#warn(
        `a steer receipt expired without a consumption event [${JSON.stringify({
          event: 'steer-receipt-expired',
          conversationKey: entry.key,
          sessionId: entry.sessionId,
          rpcId: entry.rpcId,
          messageId: entry.messageId,
          turn: entry.turn,
          timeoutMs: this.#timeoutMs,
          time: new Date().toISOString(),
        })}]`,
      );
      try {
        entry.expire();
      } catch (error) {
        this.#warn('clearing an expired steer receipt reaction failed:', error);
      }
    }, this.#timeoutMs);
    timer.unref?.();
    this.#timers.set(entry.id, timer);
  }

  #drop(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    if (this.#byRpcId.get(entry.rpcId) === id) this.#byRpcId.delete(entry.rpcId);
    if (entry.messageId && this.#byMessageId.get(entry.messageId) === id) {
      this.#byMessageId.delete(entry.messageId);
    }
    const session = this.#bySession.get(entry.sessionId);
    if (session) {
      session.delete(id);
      if (session.size === 0) this.#bySession.delete(entry.sessionId);
    }
    if (this.#entries.size === 0) this.#onEmpty?.();
  }

  /** 停掉所有计时器并丢弃全部登记（进程/桥关停时调用）。 */
  close() {
    this.#closed = true;
    this.#rescanQueued.clear();
    this.#rescanning.clear();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#entries.clear();
    this.#bySession.clear();
    this.#byRpcId.clear();
    this.#byMessageId.clear();
    this.#notifiedTurns.clear();
  }
}
