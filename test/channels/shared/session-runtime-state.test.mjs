import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_RUNTIME_STALE_AFTER_MS,
  sessionRuntimeState,
} from '../../../src/channels/shared/session-runtime-state.mjs';

const NOW = 1_000_000_000_000;

test('asking wins over every other state', () => {
  assert.equal(sessionRuntimeState({ asking: true, running: true }), 'asking');
  assert.equal(sessionRuntimeState({ asking: true, running: true, updatedAt: NOW - 10 * 60_000, now: NOW }), 'asking');
  assert.equal(sessionRuntimeState({ asking: true, running: false }), 'asking');
  assert.equal(sessionRuntimeState({ asking: true }), 'asking');
});

test('running but silent beyond the threshold is stale', () => {
  assert.equal(
    sessionRuntimeState({ running: true, updatedAt: NOW - SESSION_RUNTIME_STALE_AFTER_MS - 1, now: NOW }),
    'stale',
    'one ms past the threshold must be stale',
  );
  assert.equal(
    sessionRuntimeState({ running: true, updatedAt: NOW - 3 * 60 * 60_000, now: NOW }),
    'stale',
    'hours of silence must be stale',
  );
});

test('running with fresh activity stays running', () => {
  assert.equal(sessionRuntimeState({ running: true }), 'running');
  assert.equal(
    sessionRuntimeState({ running: true, updatedAt: NOW - SESSION_RUNTIME_STALE_AFTER_MS, now: NOW }),
    'running',
    'exactly at the threshold is not yet stale',
  );
  assert.equal(
    sessionRuntimeState({ running: true, updatedAt: NOW - 60_000, now: NOW }),
    'running',
  );
});

test('a future updatedAt never reports stale (clock skew stays optimistic)', () => {
  assert.equal(sessionRuntimeState({ running: true, updatedAt: NOW + 60_000, now: NOW }), 'running');
});

test('missing or invalid updatedAt degrades to the legacy running label', () => {
  assert.equal(sessionRuntimeState({ running: true, updatedAt: null, now: NOW }), 'running');
  assert.equal(sessionRuntimeState({ running: true, updatedAt: undefined, now: NOW }), 'running');
  assert.equal(sessionRuntimeState({ running: true, updatedAt: 0, now: NOW }), 'running');
  assert.equal(sessionRuntimeState({ running: true, updatedAt: Number.NaN, now: NOW }), 'running');
  assert.equal(sessionRuntimeState({ running: true, updatedAt: 'soon', now: NOW }), 'running');
  assert.equal(sessionRuntimeState({ running: true, now: Number.NaN, updatedAt: NOW - 99 * 60_000 }), 'running');
});

test('not running is idle', () => {
  assert.equal(sessionRuntimeState({ running: false }), 'idle');
  assert.equal(sessionRuntimeState({}), 'idle');
  assert.equal(sessionRuntimeState(), 'idle');
  assert.equal(sessionRuntimeState({ running: false, updatedAt: NOW - 99 * 60_000, now: NOW }), 'idle');
});

test('the threshold constant is the documented ten minutes', () => {
  assert.equal(SESSION_RUNTIME_STALE_AFTER_MS, 10 * 60_000);
});
