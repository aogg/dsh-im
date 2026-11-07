// queue-registry.mjs — an observable registry of per-conversation queued messages.
//
// The FIFO itself stays where it always was: each bridge's `#queues` promise
// chain. This module only observes it. Every message that the busy dispatcher
// reserves a queue position for becomes a QueueEntry here, carrying the fields
// a receipt needs (position, total, enqueue time, a text preview, status) and
// the transitions a card needs (queued → running / steered / cancelled /
// expired). It never reorders, removes or delays a queued message.
//
// The entry is also the cancellation gate for "steer this queued message":
// `beginSteer()` synchronously leaves the queue state, `prepareRun()` makes the
// queued chain wait for that decision, and `endSteer(false)` hands the message
// back so it still runs. That is what prevents a message from being both
// injected as a supplement and executed as its own turn.

const PREVIEW_MAX_CHARS = 80;
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_PER_KEY = 50;
const RUNNING_KEYS_MAX = 500;

export const QUEUE_ENTRY_STATUS = Object.freeze({
  /** Reserved a FIFO position; not executing yet. */
  QUEUED: 'queued',
  /** A button press is trying to inject this message into the running turn. */
  STEERING: 'steering',
  /** This message is the turn that is executing now. */
  RUNNING: 'running',
  /** Injected as a supplement; it must not run again. */
  STEERED: 'steered',
  /** The user abandoned it (route closed / turn cancelled). */
  CANCELLED: 'cancelled',
  /** TTL elapsed before it ever ran. */
  EXPIRED: 'expired',
});

const ACTIVE_STATUSES = new Set([
  QUEUE_ENTRY_STATUS.QUEUED,
  QUEUE_ENTRY_STATUS.STEERING,
]);

/** One normalized text preview; whitespace folds so the line stays one line. */
export function queueTextPreview(text, maxChars = PREVIEW_MAX_CHARS) {
  const normalized = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';
  if (!normalized) return '';
  const characters = [...normalized];
  if (characters.length <= maxChars) return normalized;
  return `${characters.slice(0, maxChars).join('')}…`;
}

/**
 * One queued message. Status transitions are synchronous, so the queued chain
 * can decide "run or skip" in the same tick a button press starts steering it.
 */
export class QueueEntry {
  #key;
  #messageId;
  #text;
  #preview;
  #enqueuedAt;
  #registeredBy;
  #meta;
  #listeners = new Set();
  #decision = null;

  constructor({ key, messageId, text, enqueuedAt, registry, meta = {} }) {
    this.#key = key;
    this.#messageId = messageId;
    this.#text = typeof text === 'string' ? text : '';
    this.#preview = queueTextPreview(this.#text);
    this.#enqueuedAt = enqueuedAt;
    this.#registeredBy = registry;
    this.#meta = meta && typeof meta === 'object' ? meta : {};
    this.status = QUEUE_ENTRY_STATUS.QUEUED;
    this.startedAt = null;
    this.settledAt = null;
    // A press of "stop current and run now" already told the user this message
    // started; its later running transition must not overwrite that receipt.
    this.runRequested = false;
  }

  get key() {
    return this.#key;
  }

  get messageId() {
    return this.#messageId;
  }

  get text() {
    return this.#text;
  }

  get preview() {
    return this.#preview;
  }

  get enqueuedAt() {
    return this.#enqueuedAt;
  }

  get meta() {
    return this.#meta;
  }

  get isActive() {
    return ACTIVE_STATUSES.has(this.status);
  }

  markRunRequested() {
    this.runRequested = true;
  }

  /** 1-based position among messages still waiting in this conversation. */
  get position() {
    return this.#registeredBy.position(this.#key, this.#messageId);
  }

  /** How many messages of this conversation are still waiting (including this one). */
  get total() {
    return this.#registeredBy.total(this.#key);
  }

  /**
   * Observe status changes. The listener receives `(entry, status)`; a
   * listener's own failure is logged by the registry, never thrown into the
   * queue or the button handler.
   */
  onChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('A queue entry listener must be a function');
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Called by the channel right before it starts processing this message.
   * Returns `'run'` when the message must execute, or `'skip'` when it was
   * injected/cancelled while waiting. A synchronous start is deliberate: no
   * await may sit between reading the status and claiming the run.
   */
  prepareRun() {
    if (this.status === QUEUE_ENTRY_STATUS.STEERING) {
      const decision = this.#decision;
      if (!decision) return 'skip';
      return decision.promise.then(() => this.#startIfQueued());
    }
    return this.#startIfQueued();
  }

  #startIfQueued() {
    if (this.status !== QUEUE_ENTRY_STATUS.QUEUED) return 'skip';
    this.status = QUEUE_ENTRY_STATUS.RUNNING;
    this.startedAt = this.#registeredBy.now();
    this.#registeredBy.noteRunning(this.#key, this.startedAt);
    this.#emit();
    return 'run';
  }

  /**
   * Claim this message for a steer attempt. Returns false when it is already
   * running/settled, so the caller must not inject the text a second time.
   */
  beginSteer() {
    if (this.status !== QUEUE_ENTRY_STATUS.QUEUED) return false;
    this.status = QUEUE_ENTRY_STATUS.STEERING;
    let resolve;
    const promise = new Promise((settle) => { resolve = settle; });
    this.#decision = { promise, resolve };
    return true;
  }

  /**
   * Finish a steer attempt. Success retires the message permanently; failure
   * puts it back in the queue and lets the waiting chain run it.
   */
  endSteer(succeeded) {
    if (this.status !== QUEUE_ENTRY_STATUS.STEERING) return false;
    if (succeeded) {
      this.status = QUEUE_ENTRY_STATUS.STEERED;
      this.settledAt = this.#registeredBy.now();
    } else {
      this.status = QUEUE_ENTRY_STATUS.QUEUED;
    }
    const decision = this.#decision;
    this.#decision = null;
    decision?.resolve(this.status);
    if (succeeded) this.#emit();
    return true;
  }

  /** Retire a message that will never execute. */
  cancel(status = QUEUE_ENTRY_STATUS.CANCELLED) {
    if (!this.isActive) return false;
    this.status = status;
    this.settledAt = this.#registeredBy.now();
    const decision = this.#decision;
    this.#decision = null;
    decision?.resolve(this.status);
    this.#emit();
    return true;
  }

  /** Lazily expire a message whose TTL elapsed before it ever ran. */
  expire() {
    return this.cancel(QUEUE_ENTRY_STATUS.EXPIRED);
  }

  #emit() {
    for (const listener of [...this.#listeners]) {
      try {
        listener(this, this.status);
      } catch (error) {
        this.#registeredBy.logListenerFailure(error);
      }
    }
  }
}

/**
 * Per-conversation observation table. Keys are the existing queue keys, so the
 * scope is exactly the current chat/topic/thread: a receipt never counts
 * messages from another conversation.
 */
export class QueueEntryRegistry {
  #entries = new Map();
  #runningSince = new Map();
  #ttlMs;
  #maxPerKey;
  #now;
  #logger;

  constructor({
    ttlMs = DEFAULT_TTL_MS,
    maxPerKey = DEFAULT_MAX_PER_KEY,
    now = Date.now,
    logger = console,
  } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('A queue entry TTL must be positive');
    if (!Number.isInteger(maxPerKey) || maxPerKey < 1) throw new TypeError('A queue entry capacity must be a positive integer');
    if (typeof now !== 'function') throw new TypeError('A queue entry clock must be a function');
    this.#ttlMs = ttlMs;
    this.#maxPerKey = maxPerKey;
    this.#now = now;
    this.#logger = logger ?? console;
  }

  now() {
    return this.#now();
  }

  get size() {
    let size = 0;
    for (const entries of this.#entries.values()) size += entries.size;
    return size;
  }

  /**
   * Reserve the observation record for one message. Registering an already
   * known message id returns the existing entry (a duplicate delivery must not
   * appear twice in the count).
   */
  register({
    key, messageId, text, meta = {},
  }) {
    if (typeof key !== 'string' || !key) throw new TypeError('A queue entry requires a conversation key');
    if (typeof messageId !== 'string' || !messageId) throw new TypeError('A queue entry requires a message id');
    const now = this.#now();
    this.purge(now);
    let entries = this.#entries.get(key);
    if (!entries) {
      entries = new Map();
      this.#entries.set(key, entries);
    }
    const existing = entries.get(messageId);
    // A duplicate delivery of a message that is still waiting shares its
    // position. A settled/cancelled record is stale: the same id arriving
    // again is a retry and needs a fresh entry.
    if (existing?.isActive) return existing;
    if (existing) entries.delete(messageId);
    const entry = new QueueEntry({
      key, messageId, text, enqueuedAt: now, registry: this, meta,
    });
    entries.set(messageId, entry);
    this.#purgeKey(key, now);
    return entry;
  }

  get(key, messageId) {
    return this.#entries.get(key)?.get(messageId) ?? null;
  }

  entriesFor(key) {
    return [...(this.#entries.get(key)?.values() ?? [])];
  }

  /** 1-based position among messages still waiting; 0 when not waiting. */
  position(key, messageId) {
    let index = 0;
    for (const entry of this.#entries.get(key)?.values() ?? []) {
      if (!entry.isActive) continue;
      index += 1;
      if (entry.messageId === messageId) return index;
    }
    return 0;
  }

  total(key) {
    let count = 0;
    for (const entry of this.#entries.get(key)?.values() ?? []) {
      if (entry.isActive) count += 1;
    }
    return count;
  }

  /** The moment the current turn of this conversation started, when known. */
  noteRunning(key, at) {
    if (typeof key !== 'string' || !key) return;
    this.#runningSince.delete(key);
    this.#runningSince.set(key, at);
    while (this.#runningSince.size > RUNNING_KEYS_MAX) {
      this.#runningSince.delete(this.#runningSince.keys().next().value);
    }
  }

  runningSince(key) {
    return this.#runningSince.get(key) ?? null;
  }

  /**
   * Drop settled entries past their TTL. A message that is still waiting is
   * never expired or dropped: it must eventually run, so only bookkeeping of
   * finished entries is reclaimed.
   */
  purge(now = this.#now()) {
    for (const [key, entries] of this.#entries) {
      for (const [messageId, entry] of entries) {
        if (entry.isActive) continue;
        if (now - (entry.settledAt ?? entry.enqueuedAt) >= this.#ttlMs) entries.delete(messageId);
      }
      if (entries.size === 0) this.#entries.delete(key);
    }
  }

  logListenerFailure(error) {
    this.#logger.warn?.('[dsh-im] a queue entry listener failed:', error?.message ?? error);
  }

  #purgeKey(key, now) {
    const entries = this.#entries.get(key);
    if (!entries) return;
    for (const [messageId, entry] of entries) {
      if (!entry.isActive && now - (entry.settledAt ?? entry.enqueuedAt) >= this.#ttlMs) {
        entries.delete(messageId);
      }
    }
    while (entries.size > this.#maxPerKey) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    if (entries.size === 0) this.#entries.delete(key);
  }
}

/**
 * The channel-side context of a queue receipt: bot name and effective
 * workspace. Both are best-effort; a missing value only omits its line.
 */
export function queueContextFor(harness, key, { botName = null, taskLabel = null } = {}) {
  let workspace = null;
  if (typeof harness?.currentConversationWorkspace === 'function' && typeof key === 'string' && key) {
    const value = harness.currentConversationWorkspace(key);
    if (typeof value === 'string' && value) workspace = value;
  }
  if (!workspace && typeof harness?.currentWorkspace === 'function') {
    const value = harness.currentWorkspace();
    if (typeof value === 'string' && value) workspace = value;
  }
  return {
    botName: typeof botName === 'string' && botName ? botName : null,
    workspace,
    taskLabel: typeof taskLabel === 'string' && taskLabel ? taskLabel : null,
  };
}
