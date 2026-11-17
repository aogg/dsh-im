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
//   · `collect()` runs every provider's `resolve()` with a small budget and
//     fail-open semantics: a slow, throwing or malformed provider loses only
//     its own options, never the picker;
//   · `dispatch()` runs one provider's `handle()` for a press, also bounded and
//     fail-open.
//
// With no provider registered `collect()` returns an empty option list and the
// workspace list card is byte-identical to the pre-extension build (guarded by
// a test).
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
/** Whole-card budget for collecting every provider's options. */
export const WORKSPACE_SWITCH_OPTION_RESOLVE_TIMEOUT_MS = 300;
/** One press gets more time (providers may do real work), but not unbounded. */
export const WORKSPACE_SWITCH_OPTION_HANDLE_TIMEOUT_MS = 8_000;
/** Card callback value prefix: `<prefix>:<providerId>:<optionKey>`. */
export const WORKSPACE_SWITCH_OPTION_ACTION_PREFIX = 'workspace_switch_opt';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

function invalid(message) {
  return new TypeError(message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

/** Bound one operation and swallow its rejection into a typed failure. */
async function settledWithin(operation, timeoutMs, label) {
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
    if (outcome.status === 'timeout') return { ok: false, reason: 'timeout', label };
    if (outcome.status === 'error') return { ok: false, reason: 'error', error: outcome.error, label };
    return { ok: true, value: outcome.value };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize one `resolve()` return value into option items.
 *
 * Accepted shapes: an array of items, or `{ options: [...] }`. A malformed item
 * is dropped (the rest of the provider's items still count); a duplicate key
 * inside one provider keeps the first.
 */
function normalizeItems(value, providerId) {
  const raw = Array.isArray(value) ? value : (isRecord(value) && Array.isArray(value.options) ? value.options : []);
  const items = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const key = typeof entry.key === 'string' ? entry.key : null;
    if (!key || !WORKSPACE_SWITCH_OPTION_KEY_PATTERN.test(key)) continue;
    const label = normalizeLabel(entry.label);
    if (!label) continue;
    if (seen.has(key)) continue;
    const kind = entry.kind === undefined ? 'button' : entry.kind;
    if (!WORKSPACE_SWITCH_OPTION_KINDS.includes(kind)) continue;
    const style = entry.style === undefined ? 'default' : entry.style;
    if (!WORKSPACE_SWITCH_OPTION_STYLES.includes(style)) continue;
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
  return items;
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
   * Collect every provider's options for one picker render.
   *
   * Fail-open in both directions: a provider that throws, times out or returns
   * garbage loses only its own entries, and the result always carries a
   * well-formed list. `context` is a frozen, per-call object.
   */
  async function collect(context = {}) {
    const orderedProviders = ordered();
    if (orderedProviders.length === 0) return Object.freeze({ options: Object.freeze([]) });
    const frozen = Object.freeze({ ...context });
    const options = [];
    for (const provider of orderedProviders) {
      if (options.length >= WORKSPACE_SWITCH_OPTION_MAX_OPTIONS) break;
      const outcome = await settledWithin(
        () => provider.resolve(frozen),
        resolveBudget,
        provider.id,
      );
      if (!outcome.ok) {
        logger?.debug?.(
          `[dsh-im] workspace switch option provider ${outcome.reason}: ${provider.id}`,
        );
        continue;
      }
      let items;
      try {
        items = normalizeItems(outcome.value, provider.id);
      } catch (error) {
        logger?.warn?.(`[dsh-im] ignored workspace switch options from ${provider.id}:`, error?.message ?? error);
        continue;
      }
      for (const item of items) {
        if (options.length >= WORKSPACE_SWITCH_OPTION_MAX_OPTIONS) break;
        options.push(item);
      }
    }
    return Object.freeze({ options: Object.freeze(options) });
  }

  /**
   * Run one provider's `handle()` for a press.
   *
   * Returns `{ ok: true, text }` on success and a typed failure otherwise; it
   * never throws, so a broken plugin can only fail its own button.
   */
  async function dispatch(providerId, optionKey, context = {}) {
    const provider = get(providerId);
    if (!provider) return { ok: false, reason: 'unknown-provider' };
    if (typeof optionKey !== 'string' || !WORKSPACE_SWITCH_OPTION_KEY_PATTERN.test(optionKey)) {
      return { ok: false, reason: 'unknown-option' };
    }
    const frozen = Object.freeze({ ...context, providerId: provider.id, optionKey });
    const outcome = await settledWithin(
      () => provider.handle(frozen),
      handleBudget,
      provider.id,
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
