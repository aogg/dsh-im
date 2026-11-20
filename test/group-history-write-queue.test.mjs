// 群记录入站写入不再堵在关键路径上的回归测试。
//
// 改造前：每条群消息都在入站 await 链上做一次同步 SQLite 事务（node:sqlite 的
// DatabaseSync 是同步 API），群消息一密集就整段堵住事件循环。改造后 capture 只
// 入内存队列 + 排一次 setImmediate 微批，读取路径先 flush 再查。
//
// 这里守住三件事：
//   ① capture 返回时写入还没落盘（真的没阻塞调用方）；
//   ② 同一轮的多次 capture 合并成一次事务写；
//   ③ 任何读取都读得到刚刚 capture 的记录（含未 await 的场景）。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { GroupHistoryStore } from '../src/channels/shared/group-history-store.mjs';

const base = Date.parse('2026-10-18T12:00:00Z');
const entry = (messageId, extra = {}) => ({
  channel: 'whatsapp',
  groupId: 'test@g.us',
  groupName: 'test',
  messageId,
  senderId: 'person',
  sentAt: base,
  text: `message ${messageId}`,
  ...extra,
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-group-history-queue-'));
  const store = new GroupHistoryStore(root, { now: () => base, logger: { warn() {}, error() {} } });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { store, root };
}

test('capture returns before the write lands, and a read still sees it', async (t) => {
  const { store } = await fixture(t);
  const group = await store.capture(entry('first'));
  // 关键断言：capture 已经把消息交出去，但队列还没写盘——证明调用方没有被
  // 同步 SQLite 挡住（改造前这里 flushes 必然是 1）。
  const stats = store.writeStats();
  assert.equal(stats.written, 0);
  assert.equal(stats.flushes, 0);
  assert.ok(stats.pendingWrites >= 1);

  // 读取路径先 flush：立刻就能读到自己刚写的那条。
  const page = await store.query(group.groupId);
  assert.deepEqual(page.items.map((item) => item.text), ['message first']);
  const after = store.writeStats();
  assert.ok(after.written >= 1);
  assert.equal(after.pendingWrites, 0);
});

test('many captures in one turn collapse into a single batched transaction', async (t) => {
  const { store } = await fixture(t);
  const group = await store.capture(entry('seed'));
  await store.query(group.groupId);
  const baseline = store.writeStats();

  // 同一个事件循环轮次里连发 12 条：全部入队，写盘只有一次。
  const pending = [];
  for (let index = 0; index < 12; index += 1) pending.push(store.capture(entry(`m${index}`)));
  await Promise.all(pending);
  const queued = store.writeStats();
  assert.equal(queued.written, baseline.written, 'nothing beyond the seed was written yet');
  assert.equal(queued.pendingWrites, 12);

  const page = await store.query(group.groupId, { limit: 100 });
  assert.equal(page.items.length, 13);
  const flushed = store.writeStats();
  assert.equal(flushed.flushes - baseline.flushes, 1, 'the 12 captures share one write');
  assert.ok(flushed.written > baseline.written);
});

test('a read racing un-awaited captures still returns them (flush before query)', async (t) => {
  const { store } = await fixture(t);
  const group = await store.capture(entry('seed'));
  // 故意不 await：调用方 fire-and-forget 也不能丢记录。
  void store.capture(entry('fire-and-forget'));
  const page = await store.query(group.groupId);
  assert.deepEqual(page.items.map((item) => item.text).sort(),
    ['message fire-and-forget', 'message seed']);
});

test('closing the store flushes the queue before the database closes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-group-history-queue-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new GroupHistoryStore(root, { now: () => base, logger: { warn() {}, error() {} } });
  const group = await first.capture(entry('before-close'));
  assert.ok(first.writeStats().pendingWrites >= 1);
  await first.close();

  // 重开：最后一批队列必须已经在盘上。
  const second = new GroupHistoryStore(root, { now: () => base, logger: { warn() {}, error() {} } });
  t.after(() => second.close());
  const page = await second.query(group.groupId);
  assert.deepEqual(page.items.map((item) => item.text), ['message before-close']);
});
