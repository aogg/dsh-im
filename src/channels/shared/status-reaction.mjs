const DEFAULT_TIMEOUT_MS = 2_000;

const NOOP_REACTION = Object.freeze({
  start() {},
  success() {},
  error() {},
  clear() {},
  started: () => false,
  settled: () => Promise.resolve(),
});

function increment(status, key) {
  if (!status || typeof status !== 'object') return;
  status[key] = (status[key] ?? 0) + 1;
}

async function runWithTimeout(operation, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('Timed out', 'TimeoutError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(signal), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Starts a best-effort status reaction lifecycle which is deliberately not
 * part of the caller's message queue. Calls are serialized only for this one
 * source message; every provider operation is bounded and absorbs failures.
 *
 * `deferStart` creates the lifecycle without sending the processing reaction:
 * the caller decides later whether the message really became work (`start()`
 * attaches the processing mark then) or failed before that, in which case the
 * terminal transition is the only mark the reader ever sees. Channels use it for
 * a message that is still being submitted as a mid-turn steer — claiming
 * "queued" before the submission is accepted would be a lie. `start()` is a
 * no-op once the reaction has started or finished, so every non-deferred
 * caller can keep calling it unconditionally.
 */
export function beginStatusReaction({
  adapter,
  target,
  reactions,
  status,
  logger = console,
  label = 'channel',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deferStart = false,
} = {}) {
  if (!target
    || typeof adapter?.addReaction !== 'function'
    || typeof adapter?.removeReaction !== 'function'
    || typeof reactions?.processing !== 'string'
    || !reactions.processing
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0) return NOOP_REACTION;

  let currentReaction = null;
  let terminal = false;

  const safely = async (kind, operation) => {
    try {
      const value = await runWithTimeout(operation, timeoutMs);
      increment(status, kind === 'add' ? 'reactionsAdded' : 'reactionsRemoved');
      return { ok: true, value };
    } catch (cause) {
      increment(status, 'reactionErrors');
      logger.warn?.(
        `[dsh-im:${label}] status reaction ${kind} failed:`,
        cause?.message ?? cause?.name ?? String(cause),
      );
      return { ok: false, value: null };
    }
  };

  // `emoji` may be null: the transition then only removes the previous
  // reaction, which is how a channel asks for a clean message at the end.
  const transition = async (emoji) => {
    if (currentReaction !== null) {
      const previous = currentReaction;
      currentReaction = null;
      await safely('remove', (signal) => adapter.removeReaction(
        target,
        previous,
        { signal },
      ));
    }
    if (typeof emoji !== 'string' || !emoji) return;
    const added = await safely('add', (signal) => adapter.addReaction(
      target,
      emoji,
      { signal },
    ));
    if (added.ok && added.value !== undefined && added.value !== null) {
      currentReaction = added.value;
    }
  };

  // The processing mark is attached from `start()`. Without `deferStart` it is
  // attached synchronously here — calling an async function starts the provider
  // request up to its first await — while the returned tail stays completely
  // detached from normal message processing.
  let started = false;
  let tail = Promise.resolve();
  const start = () => {
    if (started || terminal) return;
    started = true;
    tail = tail.then(() => transition(reactions.processing), () => transition(reactions.processing));
  };
  const finish = (emoji) => {
    if (terminal) return;
    terminal = true;
    tail = tail.then(() => transition(emoji), () => transition(emoji));
    void tail.catch(() => undefined);
  };
  if (deferStart !== true) start();

  return Object.freeze({
    start,
    started: () => started,
    success: () => finish(reactions.success),
    error: () => finish(reactions.error),
    clear: () => finish(null),
    settled: () => tail,
  });
}
