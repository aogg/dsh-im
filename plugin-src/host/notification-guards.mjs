/**
 * In-memory send guards for workspace/host notifications: a per-bot+target
 * token bucket and a same-error merge window. Both exist to stop a burst of
 * turn notices from bombing one chat; thresholds carry defaults and stay
 * configurable through the plugin config (`notifications.perMinute`,
 * `notifications.errorMergeMs`).
 */

const DEFAULT_PER_MINUTE = 5;
const DEFAULT_ERROR_MERGE_MS = 5 * 60_000;
/** The error fingerprint keeps `kind` plus the first 80 characters of the message. */
const ERROR_FINGERPRINT_MESSAGE_LENGTH = 80;
const MINUTE_MS = 60_000;

/**
 * Create one guard. `perMinute` is the bucket capacity and refill rate per
 * bot+target; `errorMergeMs` suppresses repeated notifications with the same
 * error fingerprint (kind + message head) inside the window. `now` is
 * injectable for tests.
 */
export function createNotificationGuard({
  perMinute = DEFAULT_PER_MINUTE,
  errorMergeMs = DEFAULT_ERROR_MERGE_MS,
  now = Date.now,
} = {}) {
  const capacity = Number.isFinite(perMinute) && perMinute > 0 ? Math.floor(perMinute) : DEFAULT_PER_MINUTE;
  const mergeWindow = Number.isFinite(errorMergeMs) && errorMergeMs >= 0 ? errorMergeMs : DEFAULT_ERROR_MERGE_MS;
  /** botId␀targetId → { tokens, updatedAt } */
  const buckets = new Map();
  /** botId␀targetId → { fingerprint, at } */
  const lastErrors = new Map();

  const errorFingerprint = (error) => {
    const kind = typeof error?.kind === 'string' && error.kind ? error.kind : 'unknown';
    const message = typeof error?.message === 'string' ? error.message : '';
    return `${kind}:${message.slice(0, ERROR_FINGERPRINT_MESSAGE_LENGTH)}`;
  };

  return Object.freeze({
    capacity,
    mergeWindow,
    /**
     * Whether one notification to `botId`+`targetId` may go out now.
     * `error` (`{ kind, message }`) enables the same-error merge; passing null
     * skips the merge check (success/info notices merge on the token bucket only).
     */
    admit(botId, targetId, error = null) {
      const at = now();
      const key = `${botId}\u0000${targetId}`;
      if (error !== null && mergeWindow > 0) {
        const fingerprint = errorFingerprint(error);
        const previous = lastErrors.get(key);
        if (previous && previous.fingerprint === fingerprint && at - previous.at < mergeWindow) {
          return false;
        }
      }
      // Refill continuously, capped at the capacity.
      const bucket = buckets.get(key) ?? { tokens: capacity, updatedAt: at };
      const refilled = Math.min(capacity, bucket.tokens + ((at - bucket.updatedAt) / MINUTE_MS) * capacity);
      if (refilled < 1) {
        buckets.set(key, { tokens: refilled, updatedAt: at });
        return false;
      }
      buckets.set(key, { tokens: refilled - 1, updatedAt: at });
      if (error !== null && mergeWindow > 0) {
        lastErrors.set(key, { fingerprint: errorFingerprint(error), at });
      }
      return true;
    },
    /** Whether the same error fingerprint is still inside the merge window. */
    errorMerged(botId, targetId, error) {
      const previous = lastErrors.get(`${botId}\u0000${targetId}`);
      if (!previous || mergeWindow <= 0) return false;
      return previous.fingerprint === errorFingerprint(error) && now() - previous.at < mergeWindow;
    },
    dispose() {
      buckets.clear();
      lastErrors.clear();
    },
  });
}
