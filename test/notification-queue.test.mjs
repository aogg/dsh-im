import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_QUEUE_MAX_PER_TARGET,
  DEFAULT_QUEUE_MIN_INTERVAL_MS,
  createNotificationQueue,
  notificationQueueOptions,
} from '../plugin-src/host/notification-queue.mjs';

// ── 通知投递队列：顺序、上限、节流、关闭 ────────────────────────────────────
// 这里只测队列本身的语义（不经过 notifier、不认通知正文）：每个用例都注入假时钟，
// 让「最小间隔」「关闭预算」这类时间边界可确定地推进。

const SILENT = Object.freeze({ debug() {}, info() {}, warn() {} });

function recorder() {
  const delivered = [];
  const warnings = [];
  const infos = [];
  const debugs = [];
  return {
    delivered,
    warnings,
    infos,
    debugs,
    logger: {
      debug: (line) => debugs.push(line),
      info: (line) => infos.push(line),
      warn: (line) => warnings.push(line),
    },
  };
}

/** 假时钟：setTimer / clearTimer / now 全套注入，用 advance() 推进。 */
function fakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = [];
  const flush = async () => {
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const setTimer = (fn, ms) => {
    const timer = {
      id: nextId,
      at: time + ms,
      fn,
      unrefCalls: 0,
      unref() { timer.unrefCalls += 1; },
    };
    nextId += 1;
    timers.push(timer);
    return timer;
  };
  const clearTimer = (timer) => {
    const index = timers.indexOf(timer);
    if (index >= 0) timers.splice(index, 1);
  };
  const advance = async (ms) => {
    const target = time + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const due = timers[0];
      if (due === undefined || due.at > target) break;
      timers.shift();
      time = due.at;
      due.fn();
      await flush();
    }
    time = target;
    await flush();
  };
  return {
    timers, setTimer, clearTimer, advance, flush, now: () => time,
  };
}

/** 建一条队列：默认用假时钟 + 静默 logger，用例只覆盖自己关心的参数。 */
function queueWith(clock, options = {}) {
  const log = recorder();
  const queue = createNotificationQueue({
    logger: log.logger,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...options,
  });
  return { queue, log };
}

test('every session keeps its own FIFO while the newest session is served first', async () => {
  // 需求里的例子：A 入队 a1、B 入队 b1、C 入队 c1、A 再入队 a2。
  // 口径是「取最近入队会话的队头」，所以 A（最近入队序号 4）先出，A 内部 FIFO
  // 保证 a1 在 a2 之前；a2 跟着出，因为出队时 A 仍是最新会话；然后 C（3）＞B（2）。
  const clock = fakeClock();
  const { queue } = queueWith(clock, { minIntervalMs: 0 });
  const delivered = [];
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const deliverWith = (label) => async () => {
    delivered.push(label);
    // 第一条卡住，保证四条通知在同一个排队窗口里入队（顺序判定的输入）。
    if (label === 'a1') await gate;
  };

  const settled = [
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: deliverWith('a1') }),
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'B', deliver: deliverWith('b1') }),
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'C', deliver: deliverWith('c1') }),
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: deliverWith('a2') }),
  ];
  assert.deepEqual(delivered, ['a1'], '第一条立即出队，其余三条在同一窗口里排队');
  openGate();
  assert.deepEqual(await Promise.all(settled), [true, true, true, true], '四条全部发出，一条都不丢');
  assert.deepEqual(delivered, ['a1', 'a2', 'c1', 'b1'],
    'A 最新 → 先 a1 再 a2（会话内 FIFO）；然后按会话最近入队倒序 C、B');
  await queue.close();
});

test('a burst of one-notification sessions is delivered newest first', async () => {
  const clock = fakeClock();
  const { queue } = queueWith(clock, { minIntervalMs: 0 });
  const delivered = [];
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const sessions = ['s1', 's2', 's3', 's4'];
  const settled = sessions.map((sessionId) => queue.enqueue({
    botId: 'bot',
    targetId: 'tgt',
    sessionId,
    deliver: async () => {
      delivered.push(sessionId);
      if (sessionId === 's1') await gate;
    },
  }));
  openGate();
  await Promise.all(settled);
  assert.deepEqual(delivered, ['s1', 's4', 's3', 's2'],
    '先进后出：最后一个入队的会话先出，其余按最近入队倒序');
  await queue.close();
});

test('two targets drain independently and the floor only applies inside one target', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { minIntervalMs: 1000 });
  const delivered = [];
  const push = (label) => async () => { delivered.push(label); };

  queue.enqueue({ botId: 'bot', targetId: 'tgt_one', sessionId: 'A', deliver: push('one-1') });
  queue.enqueue({ botId: 'bot', targetId: 'tgt_two', sessionId: 'A', deliver: push('two-1') });
  queue.enqueue({ botId: 'bot', targetId: 'tgt_one', sessionId: 'A', deliver: push('one-2') });
  await clock.flush();
  assert.deepEqual(delivered, ['one-1', 'two-1'],
    '不同 target 各有自己的节奏：tgt_two 的第一条不等 tgt_one 的间隔');

  await clock.advance(999);
  assert.deepEqual(delivered, ['one-1', 'two-1'], '间隔未到，同 target 的第二条仍在队列里');
  await clock.advance(1);
  assert.deepEqual(delivered, ['one-1', 'two-1', 'one-2'], '满 1000ms 后同 target 才发下一条');
  assert.deepEqual(log.warnings, [], '节流是节奏，不是丢弃：不该有告警');
  await queue.close();
});

test('the pacing timer is unref\'d so it never keeps the host alive', async () => {
  const clock = fakeClock();
  const { queue } = queueWith(clock, { minIntervalMs: 1000 });
  queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: async () => {} });
  queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: async () => {} });
  await clock.flush();
  const pacingTimers = clock.timers.filter((timer) => timer.at <= 1000);
  assert.equal(pacingTimers.length, 1, '第二条在等最小间隔');
  assert.equal(pacingTimers[0].unrefCalls, 1, '间隔定时器必须 unref（否则会阻止宿主退出）');
  await clock.advance(1000);
  await queue.close();
});

test('overflow drops the globally oldest item and warns once per overflow window', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { maxPerTarget: 2, minIntervalMs: 1000 });
  const delivered = [];
  const push = (label) => async () => { delivered.push(label); };

  const settled = [];
  // 第 1 条立刻出队（占住 in-flight），后面几条排队 → 用上限 2 逼出溢出。
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's1', deliver: push('i1') }));
  await clock.flush();
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's2', deliver: push('i2') }));
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's3', deliver: push('i3') }));
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's4', deliver: push('i4') }));
  await clock.flush();
  assert.equal(await settled[1], false, '溢出时丢的是最旧的那条（s2/i2）');
  assert.equal(log.warnings.length, 1, '同一溢出窗口只告警一次');
  assert.match(log.warnings[0], /\[事件通知\]\[投递队列\]\[溢出\]/u);
  assert.match(log.warnings[0], /limit=2/u);
  assert.match(log.warnings[0], /dropped_session=s2/u);
  assert.match(log.warnings[0], /queue over limit/u);

  // 继续溢出：仍在同一个窗口里，不再刷第二条 warn，但 debug 每条都有。
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's5', deliver: push('i5') }));
  await clock.flush();
  assert.equal(log.warnings.length, 1, '告警未恢复前不重复刷日志');
  assert.equal(await settled[2], false, '第二个被丢的是 i3（此时最旧）');
  assert.equal(queue.stats().dropped, 2);
  assert.equal(log.debugs.filter((line) => line.includes('[溢出]')).length, 2, '每条丢弃一条 debug');

  // 真正发出去一条 = 用户可见地恢复：告警标记复位，之后再溢出重新告警一次。
  await clock.advance(1000);
  assert.ok(delivered.length >= 2, '间隔到点后队列继续发（积压不回退、不丢弃）');
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's6', deliver: push('i6') }));
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's7', deliver: push('i7') }));
  settled.push(queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's8', deliver: push('i8') }));
  await clock.flush();
  assert.equal(log.warnings.length, 2, '恢复后的新溢出重新告警一次');
  // 收尾：关闭预算也是定时器，必须由假时钟推进（否则 close 的 Promise 永挂）。
  const closing = queue.close({ timeoutMs: 1 });
  await clock.advance(1);
  await closing;
});

test('a throwing delivery resolves false and never rejects the caller', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { minIntervalMs: 0 });
  const boom = new Error('platform exploded');
  boom.code = 'E429';
  assert.equal(await queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: async () => { throw boom; },
  }), false);
  assert.ok(log.debugs.some((line) => line.includes('[发送失败]') && line.includes('E429')),
    '失败留一条带错误码的 debug（调用方另行汇总 warn）');
  await queue.close();
});

test('error merging is off by default and only drops duplicates when configured', async () => {
  // 默认（errorMergeMs = 0）：同样的错误也一条不丢。
  const clock = fakeClock();
  const first = queueWith(clock, { minIntervalMs: 0 });
  const error = { kind: 'error', message: 'boom' };
  const deliver = async () => {};
  assert.equal(await first.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver, error,
  }), true);
  assert.equal(await first.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'B', deliver, error,
  }), true);
  await first.queue.close();

  // 显式打开合并窗口：同指纹在窗口内被并掉（返回 false），出窗后重新发。
  const second = queueWith(clock, { minIntervalMs: 0, errorMergeMs: 60_000 });
  assert.equal(await second.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver, error,
  }), true);
  assert.equal(await second.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'B', deliver, error,
  }), false, '同 kind + 同 message 头在窗口内合并');
  assert.equal(await second.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'C', deliver,
    error: { kind: 'error', message: 'another failure' },
  }), true, '不同指纹不合并');
  await clock.advance(60_000);
  assert.equal(await second.queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'D', deliver, error,
  }), true, '出窗后同指纹重新发送');
  await second.queue.close();
});

test('close drains the backlog and reports success without warnings', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { minIntervalMs: 0 });
  const delivered = [];
  const settled = ['A', 'B', 'A'].map((sessionId, index) => queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId, deliver: async () => { delivered.push(`${sessionId}${index}`); },
  }));
  const summary = await queue.close();
  assert.deepEqual(await Promise.all(settled), [true, true, true], '排空：三条全部发出');
  assert.equal(delivered.length, 3);
  assert.equal(summary.drained, true);
  assert.equal(log.warnings.length, 0, '排空成功不该有告警');
});

test('close warns with the remaining count and the per-session summary when it times out', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { minIntervalMs: 1000 });
  const deliverOk = async () => {};
  const never = () => new Promise(() => {});
  const settled = [
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's1', deliver: deliverOk }),
    // 第二条卡住：drain 停在这一次发送上，排空必然超时。
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's2', deliver: never }),
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's2', deliver: deliverOk }),
    queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 's3', deliver: deliverOk }),
  ];
  await clock.flush();
  const closing = queue.close({ timeoutMs: 3000 });
  await clock.advance(3000);
  const summary = await closing;
  assert.equal(summary.drained, false);
  assert.equal(log.warnings.length, 1, '超时未发完必须有一条 warn（不允许静默丢弃）');
  assert.match(log.warnings[0], /\[事件通知\]\[投递队列\]\[关闭\]\[未发完\]/u);
  assert.match(log.warnings[0], /remaining=\d+/u);
  assert.match(log.warnings[0], /sessions=s2:2 /u, '摘要带每会话条数（含正在发送的那条）');
  assert.match(log.warnings[0], /remaining=2/u);
  assert.match(log.warnings[0], /budget=3000ms/u);
  // s3 那条在卡住之前就已按「最新会话优先」发掉了；s2 的队头卡死后，同一个
  // 会话后面那条（FIFO 不允许插队）只能落在排队里被超时收尾。
  assert.equal(await settled[3], true, '卡住之前 s3 已经发出');
  assert.equal(await settled[2], false, '未发出的排队项结算为「未投递」');
  assert.ok(log.infos.some((line) => line.includes('[关闭] draining')), '开始排空有 info');
});

test('notifications enqueued after close are sent directly instead of being lost', async () => {
  const clock = fakeClock();
  const { queue } = queueWith(clock, { minIntervalMs: 1000 });
  await queue.close();
  const delivered = [];
  assert.equal(await queue.enqueue({
    botId: 'bot', targetId: 'tgt', sessionId: 'late', deliver: async () => { delivered.push('late'); },
  }), true, '关闭后仍要发出去，不能变成静默丢弃');
  assert.deepEqual(delivered, ['late']);
});

test('notificationQueueOptions maps config keys, defaults and the deprecated perMinute', () => {
  const log = recorder();
  assert.deepEqual(notificationQueueOptions(null), {
    maxPerTarget: DEFAULT_QUEUE_MAX_PER_TARGET,
    minIntervalMs: DEFAULT_QUEUE_MIN_INTERVAL_MS,
    errorMergeMs: 0,
    drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT_MS,
  });
  assert.equal(DEFAULT_QUEUE_MAX_PER_TARGET, 1000);
  assert.equal(DEFAULT_QUEUE_MIN_INTERVAL_MS, 1000);
  assert.equal(DEFAULT_DRAIN_TIMEOUT_MS, 3000);

  assert.deepEqual(notificationQueueOptions({
    queueMaxPerTarget: 5, queueMinIntervalMs: 20, errorMergeMs: 1000, drainTimeoutMs: 100,
  }), {
    maxPerTarget: 5, minIntervalMs: 20, errorMergeMs: 1000, drainTimeoutMs: 100,
  });

  // 非法值一律回默认，绝不让一个坏配置把上限变成 0 / 间隔变成 NaN。
  assert.deepEqual(notificationQueueOptions({
    queueMaxPerTarget: -1, queueMinIntervalMs: 'x', errorMergeMs: Number.NaN, drainTimeoutMs: 0,
  }), {
    maxPerTarget: DEFAULT_QUEUE_MAX_PER_TARGET,
    minIntervalMs: DEFAULT_QUEUE_MIN_INTERVAL_MS,
    errorMergeMs: 0,
    drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT_MS,
  });

  // 旧键 perMinute：仍然解析、不再用于丢弃，并且必须留一条 deprecation debug。
  const deprecated = notificationQueueOptions({ perMinute: 5 }, { logger: log.logger });
  assert.equal(deprecated.maxPerTarget, DEFAULT_QUEUE_MAX_PER_TARGET);
  assert.equal(deprecated.minIntervalMs, DEFAULT_QUEUE_MIN_INTERVAL_MS);
  assert.equal(log.debugs.length, 1);
  assert.match(log.debugs[0], /ignored deprecated notificationLimits\.perMinute/u);
  assert.match(log.debugs[0], /perMinute=5/u);
  // 没有 perMinute 时不刷这条日志。
  notificationQueueOptions({ queueMaxPerTarget: 7 }, { logger: log.logger });
  assert.equal(log.debugs.length, 1);
});

test('closing twice returns the same result and never drains twice', async () => {
  const clock = fakeClock();
  const { queue, log } = queueWith(clock, { minIntervalMs: 0 });
  let sends = 0;
  queue.enqueue({ botId: 'bot', targetId: 'tgt', sessionId: 'A', deliver: async () => { sends += 1; } });
  const first = queue.close();
  const second = queue.close();
  assert.equal(first, second, '宿主 effect 清理与显式 close 同时到达时共用同一次排空');
  await Promise.all([first, second]);
  assert.equal(sends, 1, '一条通知只发一次');
  assert.equal(log.warnings.length, 0);
});
