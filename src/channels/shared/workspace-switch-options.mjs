// workspace-switch-options.mjs — the workspace picker's extension point for
// other plugins.
//
// The workspace list card (Feishu `/ws` / "切换工作区") is dsh-im's own surface:
// it is built from the Host's workspace snapshot. Another plugin on the same
// Host may want to add one entry of its own ("在我的面板里打开", "连接我的环境", …)
// to that picker and answer its press, without dsh-im knowing what the plugin
// does.
//
// This module is that seam, and it follows the same additive-versioned pattern
// as the assistant-options and notification-provider registries:
//
//   · `ctx.dshIm.workspaceSwitchVersion === 1` marks the capability;
//   · `registerWorkspaceSwitchProvider(descriptor)` returns an idempotent
//     disposer, registration validates eagerly (a typo fails at register time,
//     not silently on some later picker open);
//   · `listWorkspaceSwitchProviders()` exposes public metadata only — never the
//     `resolve`/`handle` functions;
//   · `collect()` runs every provider's `resolve()` under one shared deadline
//     (the whole card's budget, not one budget per provider) with fail-open
//     semantics: a slow, throwing or malformed provider loses only its own
//     options, never the picker; the frozen context's `paths` is a frozen copy;
//   · a provider may also return `exclude` — workspace paths it wants hidden
//     from the workspace switcher. `collect()` normalizes them (absolute or
//     `ssh://` paths only, deduped, 64 per provider, 256 merged) and returns
//     them as `excludePaths`; `filterExcludedWorkspacePaths()` applies them to
//     one snapshot (the current workspace is never hidden);
//   · `dispatch()` runs one provider's `handle()` for a press, also bounded and
//     fail-open, with a per-press `AbortSignal` (aborted when the budget runs
//     out) so a provider can stop working.
//
// With no provider registered `collect()` returns an empty option list and an
// empty exclude list, so the workspace list card is byte-identical to the
// pre-extension build (guarded by a test).
//
// The registry is a plain process-local object, not a Cordis event: registration
// needs a disposer + validation, and a press needs the provider's return value.

/** Provider ids share the dsh-im plugin-registry shape. */
export const WORKSPACE_SWITCH_OPTION_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;
/** Option keys stay short and address-safe (they travel inside a card value). */
export const WORKSPACE_SWITCH_OPTION_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
/** The picker renders injected options as one-line buttons. */
export const WORKSPACE_SWITCH_OPTION_KINDS = Object.freeze(['button']);
export const WORKSPACE_SWITCH_OPTION_STYLES = Object.freeze(['default', 'primary', 'danger']);
/** Total injected options on one picker (card element budget). */
export const WORKSPACE_SWITCH_OPTION_MAX_OPTIONS = 8;
/** A rendered label is one short line and never a paragraph. */
export const WORKSPACE_SWITCH_OPTION_LABEL_MAX_CHARS = 24;
/**
 * One deadline for the whole card: every provider's `resolve()` shares it and
 * only gets what is left of it, so eight slow providers cost 300ms in total
 * (not 8 × 300ms). A provider that finds the budget already spent loses only
 * its own options.
 */
export const WORKSPACE_SWITCH_OPTION_RESOLVE_TIMEOUT_MS = 300;
/**
 * One press gets more time (providers may do real work), but not unbounded.
 * The press runs with its own `AbortSignal` (handed to `handle()` as
 * `context.signal`), which is aborted when the budget runs out.
 */
export const WORKSPACE_SWITCH_OPTION_HANDLE_TIMEOUT_MS = 8_000;
/** Card callback value prefix: `<prefix>:<providerId>:<optionKey>`. */
export const WORKSPACE_SWITCH_OPTION_ACTION_PREFIX = 'workspace_switch_opt';
/**
 * Hidden workspace paths one provider may contribute to one picker. Providers
 * that want to hide more than a handful of workspaces should hide the small
 * ones they own instead of blanket-hiding a whole host.
 */
export const WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS = 64;
/**
 * Hidden paths kept after merging every provider. A single picker lists what
 * the Host has registered, so this only matters with several providers
 * (64 × 4 already exceeds it) — it bounds the merge, not one provider.
 */
export const WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS = 256;
/** One hidden path is a workspace path, never a paragraph or a command. */
const EXCLUDE_PATH_MAX_CHARS = 1_024;
/** Remote workspaces are addressed as `ssh://<host>/<absolute path>`. */
const EXCLUDE_SSH_PREFIX = 'ssh://';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

function invalid(message) {
  return new TypeError(message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The per-call context handed to a provider.
 *
 * The object itself and `paths` are both frozen: `paths` is copied first, so a
 * provider that writes to the array (`context.paths.push(...)`) changes neither
 * the caller's array nor what the card renders — it throws in strict mode
 * instead of smuggling a fake workspace button past the 8-option cap.
 */
function freezeContext(context) {
  const source = isRecord(context) ? context : {};
  return Object.freeze({
    ...source,
    paths: Object.freeze(Array.isArray(source.paths) ? [...source.paths] : []),
  });
}

function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (!normalized || CONTROL_CHARACTERS.test(normalized)) return null;
  const characters = [...normalized];
  if (characters.length > WORKSPACE_SWITCH_OPTION_LABEL_MAX_CHARS) return null;
  return normalized;
}

function normalizeDescription(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (!normalized || CONTROL_CHARACTERS.test(normalized)) return null;
  return [...normalized].slice(0, 120).join('');
}

/**
 * One workspace path a provider wants hidden.
 *
 * Accepted shapes are exactly the two the Host itself uses as a workspace id:
 * an absolute path (`/...`) and a remote workspace (`ssh://<host>/<abs path>`).
 * Anything else (relative path, a command, a URL, a blank string, a control
 * character, longer than 1024 characters) is rejected and counted as dropped
 * by the caller — the rest of the provider's list still applies.
 */
function normalizeExcludePath(value) {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  if (!path || path.length > EXCLUDE_PATH_MAX_CHARS) return null;
  if (CONTROL_CHARACTERS.test(path)) return null;
  if (path.startsWith(EXCLUDE_SSH_PREFIX)) {
    // `ssh://` needs a non-empty host and then an absolute path on that host.
    const rest = path.slice(EXCLUDE_SSH_PREFIX.length);
    return rest.indexOf('/') > 0 ? path : null;
  }
  return path.startsWith('/') ? path : null;
}

/**
 * Comparison key for one path: the trailing slash of a non-root path is
 * ignored (`/work/a/` and `/work/a` are the same workspace), everything else
 * is compared byte for byte.
 */
function excludeKey(path) {
  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/u, '') : path;
}

/**
 * Apply a set of hidden paths to one workspace snapshot.
 *
 * Pure and total: it never throws, invalid entries on either side are ignored
 * (a path that cannot be a workspace path simply cannot hide or be hidden),
 * input order is preserved, duplicates collapse to their first occurrence,
 * and at most `WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS` hidden paths are
 * honoured (a merged cross-provider list is bounded by `collect()`; this is
 * the defensive second gate for callers that assemble the list themselves).
 *
 * `current` is **never** hidden: the workspace the conversation is actually in
 * stays on the list even when a provider excluded it (a switcher that cannot
 * show where you are is worse than one extra entry).
 */
export function filterExcludedWorkspacePaths({ paths, current = null, excludePaths } = {}) {
  const hidden = new Set();
  if (Array.isArray(excludePaths)) {
    for (const entry of excludePaths) {
      if (hidden.size >= WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS) break;
      const path = normalizeExcludePath(entry);
      if (!path) continue;
      hidden.add(excludeKey(path));
    }
  }
  const currentKey = typeof current === 'string' && current ? excludeKey(current) : null;
  const kept = [];
  const seen = new Set();
  for (const entry of Array.isArray(paths) ? paths : []) {
    if (typeof entry !== 'string' || !entry) continue;
    const key = excludeKey(normalizeExcludePath(entry) ?? entry);
    if (seen.has(key)) continue;
    seen.add(key);
    if (hidden.has(key) && key !== currentKey) continue;
    // The caller's exact string is returned, never a re-serialized path: it is
    // the value a switch writes back into the Host.
    kept.push(entry);
  }
  return kept;
}

/**
 * Normalize one provider's `exclude` value.
 *
 * Only `{ exclude: [...] }` carries one (a plain option array has no place for
 * it); a non-array `exclude` is ignored silently, as documented — a provider
 * that is mid-migration must not lose its buttons over this. Duplicates and
 * the per-provider cap are dropped without being reported as *invalid*: the
 * debug line below stays about genuinely malformed entries.
 */
function normalizeExcludePaths(value) {
  const raw = isRecord(value) ? value.exclude : null;
  if (!Array.isArray(raw)) return { paths: [], dropped: 0 };
  const paths = [];
  const seen = new Set();
  let dropped = 0;
  for (const entry of raw) {
    const path = normalizeExcludePath(entry);
    if (!path) { dropped += 1; continue; }
    const key = excludeKey(path);
    if (seen.has(key)) continue;
    if (paths.length >= WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS) continue;
    seen.add(key);
    paths.push(path);
  }
  return { paths, dropped };
}

/**
 * Bound one operation and swallow its rejection into a typed failure.
 *
 * `cancel` is an optional `AbortController` aborted when the budget runs out, so
 * a provider that is still working can stop instead of being left running.
 */
async function settledWithin(operation, timeoutMs, label, cancel = null) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout', value: null }), timeoutMs);
    timer.unref?.();
  });
  const work = Promise.resolve()
    .then(() => operation())
    .then((value) => ({ status: 'ok', value }), (error) => ({ status: 'error', error }));
  try {
    const outcome = await Promise.race([work, deadline]);
    if (outcome.status === 'timeout') {
      // The race is settled for us, but the provider's promise is not: tell it
      // to give up. A throwing abort listener is the provider's own bug and
      // surfaces as an uncaught listener error, never as a failure here.
      cancel?.abort();
      return { ok: false, reason: 'timeout', label };
    }
    if (outcome.status === 'error') return { ok: false, reason: 'error', error: outcome.error, label };
    return { ok: true, value: outcome.value };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize one provider's `resolve()` return value into option items plus the
 * workspace paths it wants hidden.
 *
 * Accepted shapes: an array of items, or `{ options?: [...], exclude?: [...] }`
 * (`exclude` added in 5.8.39; both members are optional, so a provider that
 * only hides workspaces returns `{ exclude: [...] }`). A malformed item is
 * dropped (the rest of the provider's items still count); a duplicate key
 * inside one provider keeps the first. `dropped` counts every discarded item
 * so the caller can log one debug line instead of losing the fact silently;
 * `droppedExcludePaths` counts malformed exclusion entries the same way.
 */
function normalizeResolveValue(value, providerId) {
  if (Array.isArray(value)) {
    return { ...normalizeItems(value, providerId), excludePaths: [], droppedExcludePaths: 0 };
  }
  if (!isRecord(value)) return { items: [], excludePaths: [], dropped: 1, droppedExcludePaths: 0 };
  const options = value.options === undefined ? [] : value.options;
  const normalizedOptions = Array.isArray(options)
    ? normalizeItems(options, providerId)
    : { items: [], dropped: 1 };
  const normalizedExcludes = normalizeExcludePaths(value);
  return {
    items: normalizedOptions.items,
    dropped: normalizedOptions.dropped,
    excludePaths: normalizedExcludes.paths,
    droppedExcludePaths: normalizedExcludes.dropped,
  };
}

function normalizeItems(raw, providerId) {
  const items = [];
  const seen = new Set();
  let dropped = 0;
  for (const entry of raw) {
    if (!isRecord(entry)) { dropped += 1; continue; }
    const key = typeof entry.key === 'string' ? entry.key : null;
    if (!key || !WORKSPACE_SWITCH_OPTION_KEY_PATTERN.test(key)) { dropped += 1; continue; }
    const label = normalizeLabel(entry.label);
    if (!label) { dropped += 1; continue; }
    if (seen.has(key)) { dropped += 1; continue; }
    const kind = entry.kind === undefined ? 'button' : entry.kind;
    if (!WORKSPACE_SWITCH_OPTION_KINDS.includes(kind)) { dropped += 1; continue; }
    const style = entry.style === undefined ? 'default' : entry.style;
    if (!WORKSPACE_SWITCH_OPTION_STYLES.includes(style)) { dropped += 1; continue; }
    seen.add(key);
    items.push(Object.freeze({
      providerId,
      key,
      label,
      kind,
      style,
      description: normalizeDescription(entry.description),
    }));
  }
  return { items, dropped };
}

/**
 * Create the process-wide workspace-switch option registry.
 *
 * @param {{ logger?: object, resolveTimeoutMs?: number, handleTimeoutMs?: number }} [options]
 */
export function createWorkspaceSwitchProviders({
  logger = console,
  resolveTimeoutMs = WORKSPACE_SWITCH_OPTION_RESOLVE_TIMEOUT_MS,
  handleTimeoutMs = WORKSPACE_SWITCH_OPTION_HANDLE_TIMEOUT_MS,
} = {}) {
  const providers = new Map();
  const resolveBudget = typeof resolveTimeoutMs === 'number'
    && Number.isFinite(resolveTimeoutMs) && resolveTimeoutMs > 0
    ? resolveTimeoutMs
    : WORKSPACE_SWITCH_OPTION_RESOLVE_TIMEOUT_MS;
  const handleBudget = typeof handleTimeoutMs === 'number'
    && Number.isFinite(handleTimeoutMs) && handleTimeoutMs > 0
    ? handleTimeoutMs
    : WORKSPACE_SWITCH_OPTION_HANDLE_TIMEOUT_MS;

  /**
   * Register one provider and return its idempotent disposer.
   *
   * A duplicate id raises `workspace-switch-option-provider-exists` instead of
   * silently replacing the previous provider: a reloading plugin must not take
   * over a picker entry (and its presses) it no longer owns. The disposer returns
   * false when this exact descriptor is already gone, and never removes a newer
   * registration that reused the id in the meantime.
   */
  function register(provider) {
    if (!isRecord(provider)) throw invalid('A workspace switch option provider must be an object');
    if (typeof provider.id !== 'string' || !WORKSPACE_SWITCH_OPTION_PROVIDER_ID_PATTERN.test(provider.id)) {
      throw invalid('A workspace switch option provider id must match ^[a-z][a-z0-9-]{1,31}$');
    }
    if (typeof provider.resolve !== 'function') {
      throw invalid(`A workspace switch option provider requires a resolve() function (${provider.id})`);
    }
    if (typeof provider.handle !== 'function') {
      throw invalid(`A workspace switch option provider requires a handle() function (${provider.id})`);
    }
    let priority = 100;
    if (provider.priority !== undefined) {
      if (typeof provider.priority !== 'number' || !Number.isFinite(provider.priority)) {
        throw invalid(`A workspace switch option provider priority must be a finite number (${provider.id})`);
      }
      priority = provider.priority;
    }
    if (providers.has(provider.id)) {
      const error = new Error(`A workspace switch option provider with id ${provider.id} is already registered`);
      error.code = 'workspace-switch-option-provider-exists';
      throw error;
    }
    const descriptor = Object.freeze({
      id: provider.id,
      resolve: provider.resolve,
      handle: provider.handle,
      priority,
    });
    providers.set(provider.id, descriptor);
    return () => {
      if (providers.get(provider.id) !== descriptor) return false;
      providers.delete(provider.id);
      return true;
    };
  }

  /** Public metadata only — never `resolve`/`handle`. */
  function list() {
    return [...providers.values()].map((provider) => ({
      id: provider.id,
      priority: provider.priority,
      optionKinds: [...WORKSPACE_SWITCH_OPTION_KINDS],
    }));
  }

  function has(id) {
    return providers.has(id);
  }

  function get(id) {
    return typeof id === 'string' ? providers.get(id) ?? null : null;
  }

  /** Execution order: smaller priority first, equal priorities by registration. */
  function ordered() {
    return [...providers.values()].sort((left, right) => left.priority - right.priority);
  }

  /**
   * Collect every provider's options and hidden workspace paths for one picker
   * render.
   *
   * Fail-open in both directions: a provider that throws, times out or returns
   * garbage loses only its own entries, and the result always carries two
   * well-formed, frozen lists. `context` is a frozen, per-call object whose
   * `paths` is a frozen copy (a provider cannot inject a workspace button).
   *
   * The budget is one deadline for the whole card: each provider gets whatever
   * is left of `resolveBudget`, so three 200ms providers cannot hold the picker
   * for 600ms — the ones that no longer fit simply lose their options.
   *
   * The collection keeps running after the option list is full: `excludePaths`
   * still needs every provider's answer (they are capped independently).
   */
  async function collect(context = {}) {
    const orderedProviders = ordered();
    if (orderedProviders.length === 0) {
      return Object.freeze({
        options: Object.freeze([]),
        excludePaths: Object.freeze([]),
      });
    }
    const frozen = freezeContext(context);
    const deadlineAt = Date.now() + resolveBudget;
    const options = [];
    const excludePaths = [];
    const excludeSeen = new Set();
    for (const provider of orderedProviders) {
      if (options.length >= WORKSPACE_SWITCH_OPTION_MAX_OPTIONS
        && excludePaths.length >= WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS) break;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        // Skipped, not timed out: the card's single deadline ran out while the
        // earlier providers were resolving, so this provider was never called.
        // Logging that as `timeout` made it indistinguishable from one that ran
        // and hung, which is exactly the case an operator needs to tell apart.
        logger?.debug?.(
          `[dsh-im] workspace switch option provider budget-exhausted: ${provider.id}`,
        );
        continue;
      }
      const outcome = await settledWithin(
        () => provider.resolve(frozen),
        remaining,
        provider.id,
      );
      if (!outcome.ok) {
        logger?.debug?.(
          `[dsh-im] workspace switch option provider ${outcome.reason}: ${provider.id}`,
        );
        continue;
      }
      let normalized;
      try {
        normalized = normalizeResolveValue(outcome.value, provider.id);
      } catch (error) {
        logger?.warn?.(`[dsh-im] ignored workspace switch options from ${provider.id}:`, error?.message ?? error);
        continue;
      }
      if (normalized.dropped > 0) {
        logger?.debug?.(
          `[dsh-im] dropped ${normalized.dropped} invalid workspace switch option(s) from ${provider.id}`,
        );
      }
      if (normalized.droppedExcludePaths > 0) {
        logger?.debug?.(
          `[dsh-im] dropped ${normalized.droppedExcludePaths} invalid workspace switch exclude path(s) from ${provider.id}`,
        );
      }
      for (const item of normalized.items) {
        if (options.length >= WORKSPACE_SWITCH_OPTION_MAX_OPTIONS) break;
        options.push(item);
      }
      for (const path of normalized.excludePaths) {
        if (excludePaths.length >= WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS) break;
        const key = excludeKey(path);
        if (excludeSeen.has(key)) continue;
        excludeSeen.add(key);
        excludePaths.push(path);
      }
    }
    return Object.freeze({
      options: Object.freeze(options),
      excludePaths: Object.freeze(excludePaths),
    });
  }

  /**
   * Run one provider's `handle()` for a press.
   *
   * Returns `{ ok: true, text }` on success and a typed failure otherwise; it
   * never throws, so a broken plugin can only fail its own button. The press
   * gets its own `AbortController`: its signal is the frozen context's
   * `signal`, and it is aborted when the press budget runs out so a provider
   * doing real work can stop instead of running on after dsh-im gave up.
   */
  async function dispatch(providerId, optionKey, context = {}) {
    const provider = get(providerId);
    if (!provider) return { ok: false, reason: 'unknown-provider' };
    if (typeof optionKey !== 'string' || !WORKSPACE_SWITCH_OPTION_KEY_PATTERN.test(optionKey)) {
      return { ok: false, reason: 'unknown-option' };
    }
    const controller = new AbortController();
    const frozen = freezeContext({
      ...(isRecord(context) ? context : {}),
      providerId: provider.id,
      optionKey,
      // This press's cancel token, not the caller's card-data signal.
      signal: controller.signal,
    });
    const outcome = await settledWithin(
      () => provider.handle(frozen),
      handleBudget,
      provider.id,
      controller,
    );
    if (!outcome.ok) {
      logger?.warn?.(
        `[dsh-im] workspace switch option press failed (${outcome.reason}) for ${provider.id}:${optionKey}`,
      );
      return { ok: false, reason: outcome.reason };
    }
    const value = outcome.value;
    if (value === true || value === undefined || value === null) return { ok: true, text: null };
    if (typeof value === 'string') {
      const text = value.replace(/\s+/gu, ' ').trim();
      return text ? { ok: true, text } : { ok: true, text: null };
    }
    if (isRecord(value) && typeof value.text === 'string') {
      const text = value.text.trim();
      return { ok: true, text: text || null };
    }
    return { ok: true, text: null };
  }

  return Object.freeze({
    register,
    list,
    has,
    get,
    collect,
    dispatch,
  });
}
