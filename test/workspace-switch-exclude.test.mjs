// Hidden workspaces in the shared workspace commands (5.8.39).
//
// A workspace-switch provider may return `exclude` paths; the IM bridges hand
// that lookup to `workspacePathSnapshot()` / `runWorkspaceCommand()` as
// `excludeWorkspacePaths`. These tests pin the shared half of that contract:
// the listing, the `/workspace N` numbering, the `/sessionlist N` numbering and
// the fail-open behavior, plus the exact pre-5.8.39 shape when no lookup is
// passed (every other channel still calls these helpers with three arguments).

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  runWorkspaceCommand,
  workspacePathSnapshot,
} from '../src/channels/shared/workspace-command.mjs';

async function workspaceFixture(t, count = 3) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-ws-exclude-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = [];
  for (let index = 1; index <= count; index += 1) {
    const directory = join(root, `ws-${String(index).padStart(2, '0')}`);
    await mkdir(directory);
    paths.push(await realpath(directory));
  }
  return paths;
}

function harnessFixture(paths, { current = paths[0], conversationWorkspace = current } = {}) {
  const switched = [];
  const switchedConversation = [];
  const listed = [];
  const sessions = new Map(paths.map((path, index) => [
    path,
    [{ sessionId: `session-${index + 1}`, title: `会话 ${index + 1}` }],
  ]));
  return {
    switched,
    switchedConversation,
    listed,
    listWorkspaces: async () => [...paths],
    listWorkspaceSessions: async (workspace) => {
      listed.push(workspace);
      return { workspace, sessions: sessions.get(workspace) ?? [] };
    },
    currentWorkspace: () => current,
    currentConversationWorkspace: () => conversationWorkspace,
    switchWorkspace: async (path) => {
      switched.push(path);
      return path;
    },
    switchConversationWorkspace: async (_key, path) => {
      switchedConversation.push(path);
      return path;
    },
    assertWorkspaceScope() {},
  };
}

test('workspacePathSnapshot filters the paths a lookup reports, current included in the context', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const seen = [];
  const snapshot = await workspacePathSnapshot(harness, {
    excludeWorkspacePaths: async (context) => {
      seen.push(context);
      return [paths[1]];
    },
  });
  assert.deepEqual(snapshot.paths, [paths[0], paths[2]]);
  assert.equal(snapshot.current, paths[0]);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].paths, paths);
  assert.equal(seen[0].current, paths[0]);
  assert.equal(Object.isFrozen(seen[0].paths), true, 'the lookup gets a frozen copy, it cannot add workspaces');
});

test('the current workspace is never hidden, even when the lookup excludes it', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const snapshot = await workspacePathSnapshot(harness, {
    excludeWorkspacePaths: async () => [paths[0], paths[1]],
  });
  assert.deepEqual(snapshot.paths, [paths[0], paths[2]]);
});

test('a throwing lookup fails open: the unfiltered list survives', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const snapshot = await workspacePathSnapshot(harness, {
    excludeWorkspacePaths: async () => { throw new Error('lookup blew up'); },
  });
  assert.deepEqual(snapshot.paths, paths);
});

test('a lookup may report { excludePaths } for symmetry with collect()', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const snapshot = await workspacePathSnapshot(harness, {
    excludeWorkspacePaths: async () => ({ excludePaths: [paths[2]] }),
  });
  assert.deepEqual(snapshot.paths, [paths[0], paths[1]]);
});

test('/wsl lists only the visible workspaces and keeps a dense numbering', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const result = await runWorkspaceCommand('/wsl', harness, 'p2p:x', {
    excludeWorkspacePaths: async () => [paths[1]],
  });
  assert.ok(result);
  assert.match(result.message, /存在的工作区（2）/u);
  assert.ok(result.message.includes(paths[0]));
  assert.ok(result.message.includes(paths[2]));
  assert.equal(result.message.includes(paths[1]), false, 'the hidden workspace is not listed');
  assert.match(result.message, /2\. .*ws-03/u, 'numbering is dense (1, 2)');
  assert.equal(result.message.includes('3. '), false);
  assert.deepEqual(result.listing.paths, [paths[0], paths[2]]);
});

test('without the lookup /wsl is byte-identical to the pre-5.8.39 output', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const legacy = await runWorkspaceCommand('/wsl', harness, 'p2p:x');
  const emptyOptions = await runWorkspaceCommand('/wsl', harness, 'p2p:x', {});
  assert.equal(emptyOptions.message, legacy.message);
  assert.deepEqual(emptyOptions.listing.paths, paths);
  assert.match(legacy.message, /存在的工作区（3）/u);
});

test('/workspace N resolves against the visible list', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  const result = await runWorkspaceCommand('/workspace 2', harness, 'p2p:x', {
    excludeWorkspacePaths: async () => [paths[1]],
  });
  assert.ok(result);
  assert.deepEqual(harness.switched, [paths[2]], 'index 2 of the hidden list [1, 3] is workspace 3');
  assert.match(result.message, /ws-03/u);
});

test('/sessionlist N resolves against the same visible list', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  await runWorkspaceCommand('/sessionlist 2', harness, 'p2p:x', {
    excludeWorkspacePaths: async () => [paths[1]],
  });
  assert.deepEqual(harness.listed, [paths[2]], 'the same numbering /workspace 2 uses');
});

test('/conv N keeps the full-list numbering: not a workspace-switch surface', async (t) => {
  const paths = await workspaceFixture(t, 3);
  const harness = harnessFixture(paths);
  // Documented boundary (§9.9): the conversation command was not in the
  // contract's list of filtered surfaces, so it keeps the unfiltered order.
  // Hidden list [1, 3] would make /workspace 2 mean ws-03; /conv 2 still ws-02.
  await runWorkspaceCommand('/conv 2', harness, 'p2p:x', {
    excludeWorkspacePaths: async () => [paths[1]],
  });
  assert.deepEqual(harness.switchedConversation, [paths[1]]);
  await runWorkspaceCommand('/workspace 2', harness, 'p2p:x', {
    excludeWorkspacePaths: async () => [paths[1]],
  });
  assert.deepEqual(harness.switched, [paths[2]]);
});
