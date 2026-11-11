import { resolve, sep } from 'node:path';

/**
 * Remote workspace entries use an explicit `ssh://<别名>/<远端绝对路径>` form.
 * They are compared as opaque, scheme-prefixed keys — the local filesystem is
 * never consulted for them, and only `ssh://` is recognized (any other scheme
 * stays an unknown local path and simply never matches; that is an explicit
 * degradation, not a silent fallback).
 */
const REMOTE_BINDING = /^ssh:\/\/([^/\s]+)\/(.*)$/i;

/** Whether a normalized binding entry is a remote key rather than a local path. */
function isRemoteBinding(value) {
  return REMOTE_BINDING.test(value);
}

/**
 * Whether a raw entry is a well-formed `ssh://<主机名>/<路径>` remote key.
 * Used by the store to reject hostless or pathless ssh entries at save time
 * instead of silently treating them as local paths.
 */
export function isSshBindingEntry(value) {
  return typeof value === 'string' && REMOTE_BINDING.test(value.trim());
}

/** Canonical spelling of an ssh:// entry: backslashes fold to `/`, trailing separators drop. */
function remoteBindingKey(raw) {
  const match = REMOTE_BINDING.exec(raw);
  if (!match) return null;
  const [, host, path] = match;
  return `ssh://${host}/${path.replaceAll('\\', '/').replace(/\/+$/, '')}`;
}

/** One path spelling for comparisons: resolved, without a trailing separator. */
export function normalizeBindingPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const remote = remoteBindingKey(raw);
  if (remote) return remote;
  const resolved = resolve(raw);
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

function withinDirectory(path, directory) {
  if (isRemoteBinding(directory)) {
    // Remote keys compare with the URL path separator `/`, not the host `sep`:
    // a Linux host matching `ssh://win/D:/...` entries still uses `/`.
    return path === directory || path.startsWith(`${directory}/`);
  }
  return path === directory || path.startsWith(`${directory}${sep}`);
}

/**
 * Whether a session workspace belongs to a notification binding.
 * Exact entries match one workspace; directory entries also cover workspaces
 * created under that folder later, without a second round of configuration.
 * Local directories match by filesystem path; `ssh://` directories match by
 * scheme-prefixed remote path prefix.
 * `all` is the all-workspaces switch: when true, every well-formed workspace
 * path matches — local and `ssh://` remote keys alike — including ones created
 * later; an unnormalizable (empty) path still matches nothing.
 */
export function workspaceMatchesBinding(workspace, { all = false, workspaces = [], directories = [] } = {}) {
  const path = normalizeBindingPath(workspace);
  if (!path) return false;
  if (all === true) return true;
  const exact = workspaces.map(normalizeBindingPath).filter(Boolean);
  if (exact.includes(path)) return true;
  return directories.map(normalizeBindingPath).filter(Boolean).some((directory) => (
    withinDirectory(path, directory)
  ));
}
