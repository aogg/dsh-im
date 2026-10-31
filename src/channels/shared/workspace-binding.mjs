import { resolve, sep } from 'node:path';

/** One path spelling for comparisons: resolved, without a trailing separator. */
export function normalizeBindingPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const resolved = resolve(value.trim());
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

function withinDirectory(path, directory) {
  return path === directory || path.startsWith(`${directory}${sep}`);
}

/**
 * Whether a session workspace belongs to a notification binding.
 * Exact entries match one workspace; directory entries also cover workspaces
 * created under that folder later, without a second round of configuration.
 */
export function workspaceMatchesBinding(workspace, { workspaces = [], directories = [] } = {}) {
  const path = normalizeBindingPath(workspace);
  if (!path) return false;
  const exact = workspaces.map(normalizeBindingPath).filter(Boolean);
  if (exact.includes(path)) return true;
  return directories.map(normalizeBindingPath).filter(Boolean).some((directory) => (
    withinDirectory(path, directory)
  ));
}
