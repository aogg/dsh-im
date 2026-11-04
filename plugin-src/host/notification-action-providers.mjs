import { NOTIFICATION_ACTION_EVENTS } from '../../src/channels/shared/notification-actions.mjs';

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;

/**
 * In-process registry of notification action providers.
 *
 * A provider is another plugin on the same Host that wants to attach buttons
 * to dsh-im notifications (phase 2) and answer their presses. The registry is
 * deliberately a plain service object, not a Cordis event: registration needs
 * a disposer, registration-time validation and per-provider filtering, and a
 * press needs the provider's `handle()` return value — none of which events
 * can express.
 *
 * One instance lives for the process (created by the host plugin), so provider
 * ids are unique across every channel and every delivery path.
 */

/**
 * Create the registry.
 */
export function createNotificationActionProviders() {
  const providers = new Map();

  function invalidProvider(message) {
    return new TypeError(message);
  }

  /**
   * Register one provider and return its disposer.
   *
   * The disposer is idempotent and returns false when this provider was
   * already replaced or removed — the same contract as the delivery adapter
   * registration, so a plugin can wire it into its own cleanup unconditionally.
   * A duplicate id raises `action-provider-exists`: silently replacing one
   * provider with another would let a reloading plugin orphan the presses of
   * cards it no longer owns.
   */
  function register(provider) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw invalidProvider('An action provider must be an object');
    }
    if (typeof provider.id !== 'string' || !PROVIDER_ID_PATTERN.test(provider.id)) {
      throw invalidProvider('An action provider id must match ^[a-z][a-z0-9-]{1,31}$');
    }
    if (typeof provider.handle !== 'function') {
      throw invalidProvider(`An action provider requires a handle() function (${provider.id})`);
    }
    if (provider.resolve !== undefined && typeof provider.resolve !== 'function') {
      throw invalidProvider(`An action provider resolve must be a function (${provider.id})`);
    }
    let events = null;
    if (provider.events !== undefined) {
      if (!Array.isArray(provider.events) || provider.events.length === 0) {
        throw invalidProvider(`An action provider events must be a non-empty array (${provider.id})`);
      }
      const unknown = provider.events.find((event) => !NOTIFICATION_ACTION_EVENTS.includes(event));
      if (unknown !== undefined) {
        throw invalidProvider(`An action provider subscribes to an unknown event: ${unknown}`);
      }
      events = Object.freeze([...new Set(provider.events)]);
    }
    let workspaces = null;
    if (provider.workspaces !== undefined) {
      if (!Array.isArray(provider.workspaces)) {
        throw invalidProvider(`An action provider workspaces must be an array (${provider.id})`);
      }
      if (provider.workspaces.some((workspace) => typeof workspace !== 'string' || !workspace.trim())) {
        throw invalidProvider(`An action provider workspaces must contain non-empty paths (${provider.id})`);
      }
      workspaces = Object.freeze([...provider.workspaces]);
    }
    let priority = 100;
    if (provider.priority !== undefined) {
      if (typeof provider.priority !== 'number' || !Number.isFinite(provider.priority)) {
        throw invalidProvider(`An action provider priority must be a finite number (${provider.id})`);
      }
      priority = provider.priority;
    }
    if (providers.has(provider.id)) {
      const error = new Error(`An action provider with id ${provider.id} is already registered`);
      error.code = 'action-provider-exists';
      throw error;
    }
    const descriptor = {
      id: provider.id,
      resolve: typeof provider.resolve === 'function' ? provider.resolve : null,
      handle: provider.handle,
      events,
      workspaces,
      priority,
    };
    providers.set(provider.id, descriptor);
    return () => {
      if (providers.get(provider.id) !== descriptor) return false;
      providers.delete(provider.id);
      return true;
    };
  }

  /** Public metadata only — never `handle`/`resolve`. */
  function list() {
    return [...providers.values()].map((provider) => ({
      id: provider.id,
      events: provider.events ? [...provider.events] : null,
      workspaces: provider.workspaces ? [...provider.workspaces] : null,
      priority: provider.priority,
    }));
  }

  /** The live provider for one press dispatch, or null when it is gone. */
  function get(id) {
    return typeof id === 'string' ? providers.get(id) ?? null : null;
  }

  function has(id) {
    return providers.has(id);
  }

  /**
   * The providers whose filters match one notification. `event` and
   * `workspace` narrow the fan-out; `channels` is accepted for signature
   * parity with the resolve context but providers filter on it themselves, so
   * it does not remove anyone here. Smaller priority numbers come first.
   */
  function resolveProviders({ event, workspace, channels } = {}) {
    void channels;
    const matches = [...providers.values()].filter((provider) => {
      if (provider.events && event !== undefined && !provider.events.includes(event)) return false;
      if (provider.workspaces && workspace !== undefined && !matchesWorkspace(provider.workspaces, workspace)) {
        return false;
      }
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

  return {
    register,
    list,
    get,
    has,
    resolveProviders,
  };
}
