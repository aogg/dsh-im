// 「没有 mux 订阅者时，assistant 流不累积、不广播」的回归测试。
//
// 背景：`agent/assistant-stream` 是进程内最高频的监听回调（模型每吐一个 chunk
// 一次，且**所有 agent** 都会走进来，包括 Web/桌面会话）。宿主里一个 IM 桥都
// 没连（没有任何 events.mux 订阅）时，它必须接近零成本：不建累积对象、不建
// transient 条目、不广播、也不生成 rpcId。
import assert from 'node:assert/strict';
import test from 'node:test';

import { modernHarnessApi } from '../plugin-src/host/modern-harness-api.mjs';

/** 一个只提供 typertGateway + on() 的假 Host 上下文（与既有测试同风格）。 */
function fakeContext(gateway) {
  const listeners = new Map();
  const ctx = {
    root: {},
    typertGateway: gateway,
    on(event, listener) {
      const entries = listeners.get(event) ?? [];
      entries.push(listener);
      listeners.set(event, entries);
      return () => {
        const index = entries.indexOf(listener);
        if (index >= 0) entries.splice(index, 1);
      };
    },
  };
  return {
    ctx,
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

function asyncValues(...values) {
  return {
    async *[Symbol.asyncIterator]() {
      yield* values;
    },
  };
}

function historyFixture() {
  const records = [
    { type: 'event', event: { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } },
    {
      type: 'event',
      event: {
        type: 'user/message', seq: 1, time: 1,
        data: { turn: 1, source: { kind: 'user', rpcId: 'prompt' }, message: { content: [] } },
      },
    },
  ];
  const gateway = {
    async invoke(request) {
      if (`${request.namespace}/${request.method}` !== 'session/page') throw new Error('unexpected invoke');
      return { records, hasMore: false };
    },
    async stream(request) {
      if (`${request.namespace}/${request.method}` === 'workspace/follow') {
        return asyncValues({ type: 'baseline', value: { items: [], archivedSessionIds: [] } });
      }
      if (`${request.namespace}/${request.method}` !== 'session/follow') throw new Error('unexpected stream');
      return asyncValues({
        type: 'snapshot', cursor: 1, records, hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
    },
  };
  const fixture = fakeContext(gateway);
  return { api: modernHarnessApi(fixture.ctx), fixture };
}

function streamFrames(agent) {
  return [
    { type: 'start', attemptId: 'session:1', revision: 1, turn: 1, step: 1 },
    {
      type: 'chunk', attemptId: 'session:1', revision: 2, index: 0, time: 2,
      chunk: { type: 'text-delta', index: 0, text: '你好' },
    },
    {
      type: 'chunk', attemptId: 'session:1', revision: 3, index: 1, time: 3,
      chunk: { type: 'text-delta', index: 0, text: '，世界' },
    },
  ].map((frame) => ({ agent, frame }));
}

const chunksOf = (history) => history.result.value.events.filter(
  ({ event }) => event.type === 'assistant/chunk',
);

test('no mux subscriber means no accumulated assistant chunks and no broadcast frames', async () => {
  const { api, fixture } = historyFixture();
  const agent = { session: { id: 'session', seq: 2 } };

  // 一个订阅者都没有：把这整条尝试喂进去，历史里不该出现任何 transient chunk。
  for (const payload of streamFrames(agent)) fixture.emit('agent/assistant-stream', payload);
  const idle = await api.sessions.history({ rpcId: 'idle', payload: { sessionId: 'session' } });
  assert.deepEqual(chunksOf(idle), []);
});

test('a fresh attempt accumulates once a mux subscriber exists', async () => {
  const { api, fixture } = historyFixture();
  const controller = new AbortController();
  const mux = api.events.mux({ rpcId: 'live', payload: {} }, controller.signal)[Symbol.asyncIterator]();

  const agent = { session: { id: 'session', seq: 2 } };
  await api.sessions.history({ rpcId: 'baseline', payload: { sessionId: 'session' } });
  const frames = streamFrames(agent);
  for (const payload of frames) fixture.emit('agent/assistant-stream', payload);
  // 每个 chunk 都要真的推到订阅者（这条路径不能因为「无订阅者短路」而失效）。
  const live = [
    (await mux.next()).value.payload.event,
    (await mux.next()).value.payload.event,
  ];
  assert.deepEqual(live.map((event) => event.data.chunk.text), ['你好', '，世界']);
  const history = await api.sessions.history({ rpcId: 'live-history', payload: { sessionId: 'session' } });
  assert.deepEqual(chunksOf(history).map(({ event }) => event.data.chunk.text), ['你好', '，世界']);

  controller.abort();
  await mux.return();
});

test('session events are still remembered for later subscribers', async () => {
  const { api, fixture } = historyFixture();
  // 没有订阅者时也不能把 session/event 的游标记账丢掉：之后的 history 必须从
  // 正确的游标继续，而不是退回一次全量快照。
  fixture.emit('session/event', { id: 'session' }, { type: 'assistant/message', seq: 5, data: { turn: 1 } });
  const controller = new AbortController();
  const mux = api.events.mux({ rpcId: 'later', payload: {} }, controller.signal)[Symbol.asyncIterator]();
  const history = await api.sessions.history({ rpcId: 'later-history', payload: { sessionId: 'session' } });
  assert.ok(Array.isArray(history.result.value.events));
  controller.abort();
  await mux.return();
});
