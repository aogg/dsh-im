import { isAbsolute } from 'node:path';

/** Every automatic notification event dsh-im fans out (see workspace-notifier). */
export const NOTIFICATION_PROVIDER_EVENTS = Object.freeze([
  'completed',
  'failed',
  'timeout',
  'startup',
  'shutdown',
  'crash',
]);

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;
/** `ssh://host/path` remote-workspace prefixes are absolute in the same sense. */
const SCHEME_PREFIX_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
/** dsh-im's `workspaces` filter uses absolute path prefixes, local or remote. */
function isAbsoluteWorkspacePrefix(value) {
  return typeof value === 'string'
    && value.trim().length > 0
    && (isAbsolute(value) || SCHEME_PREFIX_PATTERN.test(value));
}

/**
 * In-process registry of notification providers.
 *
 * A provider is another plugin on the same Host that wants to see a
 * notification *before* it is fanned out, and may append to it, rewrite its
 * body/structured notice, or cancel the whole fan-out. It is deliberately a
 * plain service object instead of a Cordis event: registration needs a
 * disposer, registration-time validation and per-provider filtering, and a
 * pre-send hook needs the provider's return value — none of which `emit()`
 * can express.
 *
 * One instance lives for the process (created by the host plugin), so provider
 * ids are unique across every channel and every delivery path. The registry
 * holds `resolve()` internally only; `list()` never exposes it.
 */

/**
 * Create the registry.
 */
export function createNotificationProviders() {
  /** provider id → frozen descriptor (includes the live `resolve`). */
  const providers = new Map();

  function invalidProvider(message) {
    return new TypeError(message);
  }

  /**
   * Register one provider and return its disposer.
   *
   * The disposer is idempotent and returns false when this provider was
   * already removed — the same contract as the action-provider registry, so a
   * plugin can wire it into its own cleanup unconditionally. A duplicate id
   * raises `notification-provider-exists`: silently replacing one provider
   * with another would let a reloading plugin take over a notification chain
   * it no longer owns.
   */
  function register(provider) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw invalidProvider('A notification provider must be an object');
    }
    if (typeof provider.id !== 'string' || !PROVIDER_ID_PATTERN.test(provider.id)) {
      throw invalidProvider('A notification provider id must match ^[a-z][a-z0-9-]{1,31}$');
    }
    if (typeof provider.resolve !== 'function') {
      throw invalidProvider(`A notification provider requires a resolve() function (${provider.id})`);
    }
    let events = null;
    if (provider.events !== undefined) {
      if (!Array.isArray(provider.events) || provider.events.length === 0) {
        throw invalidProvider(`A notification provider events must be a non-empty array (${provider.id})`);
      }
      const unknown = provider.events.find((event) => !NOTIFICATION_PROVIDER_EVENTS.includes(event));
      if (unknown !== undefined) {
        throw invalidProvider(`A notification provider subscribes to an unknown event: ${String(unknown)}`);
      }
      events = Object.freeze([...new Set(provider.events)]);
    }
    let workspaces = null;
    if (provider.workspaces !== undefined) {
      if (!Array.isArray(provider.workspaces) || provider.workspaces.length === 0) {
        throw invalidProvider(`A notification provider workspaces must be a non-empty array (${provider.id})`);
      }
      if (provider.workspaces.some((workspace) => !isAbsoluteWorkspacePrefix(workspace))) {
        throw invalidProvider(`A notification provider workspaces must contain absolute paths (${provider.id})`);
      }
      workspaces = Object.freeze([...provider.workspaces]);
    }
    let priority = 100;
    if (provider.priority !== undefined) {
      if (typeof provider.priority !== 'number' || !Number.isFinite(provider.priority)) {
        throw invalidProvider(`A notification provider priority must be a finite number (${provider.id})`);
      }
      priority = provider.priority;
    }
    if (providers.has(provider.id)) {
      const error = new Error(`A notification provider with id ${provider.id} is already registered`);
      error.code = 'notification-provider-exists';
      throw error;
    }
    const descriptor = Object.freeze({
      id: provider.id,
      resolve: provider.resolve,
      events,
      workspaces,
      priority,
    });
    providers.set(provider.id, descriptor);
    return () => {
      if (providers.get(provider.id) !== descriptor) return false;
      providers.delete(provider.id);
      return true;
    };
  }

  /** Public metadata only — never `resolve`. */
  function list() {
    return [...providers.values()].map((provider) => ({
      id: provider.id,
      events: provider.events ? [...provider.events] : null,
      workspaces: provider.workspaces ? [...provider.workspaces] : null,
      priority: provider.priority,
    }));
  }

  function has(id) {
    return providers.has(id);
  }

  /**
   * The providers whose filters match one notification, in execution order:
   * smaller `priority` first, equal priorities in registration order
   * (`Array#sort` is stable). A provider that declared `workspaces` never
   * matches a host-level notification (`workspace` null) or a workspace
   * outside those prefixes.
   */
  function resolveProviders({ event, workspace = null } = {}) {
    const matches = [...providers.values()].filter((provider) => {
      if (provider.events && !provider.events.includes(event)) return false;
      if (provider.workspaces && !matchesWorkspace(provider.workspaces, workspace)) return false;
      return true;
    });
    // Array#sort is stable, so equal priorities keep registration order.
    return matches.sort((a, b) => a.priority - b.priority);
  }

  function matchesWorkspace(bindings, workspace) {
    if (typeof workspace !== 'string' || !workspace) return false;
    return bindings.some((binding) => workspace === binding
      || workspace.startsWith(binding.endsWith('/') ? binding : `${binding}/`));
  }

  return Object.freeze({
    register,
    list,
    has,
    resolveProviders,
  });
}
