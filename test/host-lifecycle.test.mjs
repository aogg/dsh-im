import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  EXIT_NOTICE_DEADLINE_MS,
  hostLifecyclePaths,
  installHostExitNotice,
  installHostLifecycle,
  reconcileHostCrashNotice,
  startHostHeartbeat,
} from '../plugin-src/host/host-lifecycle.mjs';
import { crashNoticeText, shutdownNoticeText } from '../plugin-src/host/workspace-notifier.mjs';

const BOOT_ID = 'boot-current';
const OLD_BOOT_ID = 'boot-previous';

function noticeService({ sends = [], listing = null } = {}) {
  return {
    listStartupNotificationTargets: async (event) => (
      listing ? listing(event) : [{
        channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one',
        target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      }]
    ),
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ event: 'send', botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
}

const quietLogger = { warn() {}, debug() {}, info() {} };

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-im-host-lifecycle-'));
}

test('hostLifecyclePaths follows the dshHome convention', () => {
  const paths = hostLifecyclePaths({ dshHome: '/root/.dsh' });
  assert.equal(paths.heartbeatFile, join('/root/.dsh', 'integrations', 'dsh-im', 'host-heartbeat.json'));
  assert.equal(paths.cleanExitFile, join('/root/.dsh', 'integrations', 'dsh-im', 'host-clean-exit.json'));
});

test('heartbeat writes its boot id periodically and dispose stops it', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'host-heartbeat.json');
  const heartbeat = startHostHeartbeat({
    file, bootId: BOOT_ID, intervalMs: 20, logger: quietLogger, pid: 4321,
  });
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 70));
  // dispose 等待在途写入结束后才返回，此后文件不再变化。
  await heartbeat.dispose();
  const beat = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(beat.version, 1);
  assert.equal(beat.bootId, BOOT_ID);
  assert.equal(beat.pid, 4321);
  assert.ok(Number.isFinite(beat.startedAt) && Number.isFinite(beat.updatedAt));
  const writes = beat.updatedAt;
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
  const stopped = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stopped.updatedAt, writes, 'dispose 之后心跳不再写入');
});

async function crashFixture(t, { heartbeat, marker, service: serviceOverride = null, reconcileOptions = {} } = {}) {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  if (heartbeat !== undefined) {
    await writeFile(paths.heartbeatFile, `${JSON.stringify(heartbeat, null, 2)}\n`);
  }
  if (marker !== undefined) {
    await writeFile(paths.cleanExitFile, `${JSON.stringify(marker, null, 2)}\n`);
  }
  const sends = [];
  const service = serviceOverride ?? noticeService({ sends });
  const reported = await reconcileHostCrashNotice(service, {
    logger: quietLogger,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
    ...reconcileOptions,
  });
  let heartbeatLeft = null;
  try {
    heartbeatLeft = JSON.parse(await readFile(paths.heartbeatFile, 'utf8'));
  } catch {
    heartbeatLeft = null;
  }
  let markerLeft = null;
  try {
    markerLeft = JSON.parse(await readFile(paths.cleanExitFile, 'utf8'));
  } catch {
    markerLeft = null;
  }
  return { reported, sends, heartbeatLeft, markerLeft, paths };
}

test('crash reconciliation reports a stale heartbeat without a clean marker', async (t) => {
  const { reported, sends, heartbeatLeft } = await crashFixture(t, {
    heartbeat: { version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2 },
  });
  assert.equal(reported, true, '旧心跳 + 无干净退出标记 → 判定异常退出');
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^❌\[致命\] 上次宿主异常退出（疑似 kill\/崩溃）/u);
  assert.equal(heartbeatLeft, null, '过期心跳被消费，同一次启动不重复上报');
});

test('crash reconciliation stays silent when the previous boot stopped cleanly', async (t) => {
  const { reported, sends, markerLeft } = await crashFixture(t, {
    heartbeat: { version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2 },
    marker: { version: 1, bootId: OLD_BOOT_ID, pid: 111, signal: 'SIGTERM', at: 3 },
  });
  assert.equal(reported, false, '标记与心跳同 boot → 干净退出，不发');
  assert.equal(sends.length, 0);
  assert.equal(markerLeft, null, '干净退出标记消费即删，不掩盖下一次崩溃');
});

test('crash reconciliation stays silent without a heartbeat or with a broken one', async (t) => {
  const absent = await crashFixture(t, {});
  assert.equal(absent.reported, false, '没有心跳就没有可认领的崩溃');
  assert.equal(absent.sends.length, 0);

  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  await writeFile(paths.heartbeatFile, 'not-json-at-all');
  const sends = [];
  const reported = await reconcileHostCrashNotice(noticeService({ sends }), {
    logger: quietLogger,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
  });
  assert.equal(reported, false, '损坏的心跳按未知处理，明确不发');
  assert.equal(sends.length, 0);
});

test('crash reconciliation ignores the current boot heartbeat and a foreign marker', async (t) => {
  const own = await crashFixture(t, {
    heartbeat: { version: 1, bootId: BOOT_ID, pid: 1, startedAt: 1, updatedAt: 2 },
  });
  assert.equal(own.reported, false, '本次启动自己的心跳不算崩溃');
  const foreign = await crashFixture(t, {
    heartbeat: { version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2 },
    marker: { version: 1, bootId: 'boot-unrelated', pid: 5, signal: 'SIGINT', at: 9 },
  });
  assert.equal(foreign.reported, true, '标记与心跳不同 boot 时不能掩盖崩溃');
  assert.equal(foreign.sends.length, 1);
});

function fakeProcess() {
  const listeners = new Map();
  const recorded = { exits: [], registered: [], removed: [] };
  return {
    recorded,
    pid: 777,
    on(signal, handler) {
      recorded.registered.push(signal);
      const list = listeners.get(signal) ?? [];
      list.push(handler);
      listeners.set(signal, list);
    },
    removeListener(signal, handler) {
      recorded.removed.push(signal);
      listeners.set(signal, (listeners.get(signal) ?? []).filter((entry) => entry !== handler));
    },
    emit(signal) {
      for (const handler of [...(listeners.get(signal) ?? [])]) handler(signal);
    },
    listenerCount(signal) {
      return (listeners.get(signal) ?? []).length;
    },
    exit(code) {
      recorded.exits.push({ code, at: Date.now() });
    },
  };
}

test('exit notice writes the marker, sends once, and exits under the ceiling', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const sends = [];
  const service = noticeService({ sends });
  const processLike = fakeProcess();
  const exitNotice = installHostExitNotice(null, service, {
    logger: quietLogger,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
    deadlineMs: 5_000,
    processLike,
  });
  assert.deepEqual(processLike.recorded.registered, ['SIGTERM', 'SIGINT']);
  processLike.emit('SIGTERM');
  // 等待 best-effort 链路完成（标记 + 通知 + 显式退出）。
  for (let i = 0; i < 100 && processLike.recorded.exits.length === 0; i += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  assert.equal(processLike.recorded.exits.length, 1, '处理器自行退出（默认终止已被监听器接管）');
  assert.equal(processLike.recorded.exits[0].code, 0);
  const marker = JSON.parse(await readFile(paths.cleanExitFile, 'utf8'));
  assert.equal(marker.bootId, BOOT_ID);
  assert.equal(marker.signal, 'SIGTERM');
  assert.equal(marker.pid, 777);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^🛑\[停止\] DSH 宿主已停止/u);
  // 处理器已自摘除；再次收到信号不再进入本处理器。
  processLike.emit('SIGTERM');
  assert.equal(sends.length, 1, '信号处理器只处理一次');
  exitNotice.dispose();
});

test('exit notice still exits when the shutdown send hangs past the ceiling', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const processLike = fakeProcess();
  const hangingService = {
    listStartupNotificationTargets: () => new Promise(() => {}),
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  installHostExitNotice(null, hangingService, {
    logger: quietLogger,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
    deadlineMs: 40,
    processLike,
  });
  processLike.emit('SIGINT');
  const startedAt = Date.now();
  for (let i = 0; i < 200 && processLike.recorded.exits.length === 0; i += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  assert.equal(processLike.recorded.exits.length, 1, '投递挂死也必须在硬上限内退出');
  assert.ok(Date.now() - startedAt < 2_000, '容器 stop 不会被拖住');
  // 挂死的发送没写标记，这里只验证上限退出路径本身。
  assert.equal(processLike.recorded.exits[0].code, 0);
});

test('installHostLifecycle reconciles first, then starts the heartbeat', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  await writeFile(paths.heartbeatFile, `${JSON.stringify({
    version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2,
  }, null, 2)}\n`);
  const sends = [];
  const service = noticeService({ sends });
  const processLike = fakeProcess();
  const effects = [];
  const ctx = { effect: (dispose, label) => effects.push(label) };
  const lifecycle = installHostLifecycle(ctx, service, {
    logger: quietLogger,
    config: { dshHome: directory },
    bootId: BOOT_ID,
    heartbeatIntervalMs: 3_600_000,
    processLike,
  });
  assert.deepEqual(effects, ['dsh-im: Host exit notice', 'dsh-im: Host heartbeat']);
  const reported = await lifecycle.reconciliation;
  assert.equal(reported, true, '安装即对账：旧心跳直接上报 crash');
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^❌\[致命\]/u);
  assert.ok(lifecycle.heartbeatRef(), '对账完成后心跳已启动');
  // 心跳文件已在首个周期前被本次启动接管（过期心跳被删）。
  let beat = null;
  try {
    beat = JSON.parse(await readFile(paths.heartbeatFile, 'utf8'));
  } catch { /* 3.6s 间隔未到时文件尚不存在，同样正确 */ }
  assert.ok(beat === null || beat.bootId === BOOT_ID, '心跳文件要么等待首写，要么已是本次 boot');
  lifecycle.exitNotice.dispose();
  lifecycle.heartbeatRef()?.dispose();
  assert.equal(typeof shutdownNoticeText(), 'string');
  assert.match(crashNoticeText(), /^❌\[致命\]/u);
});

const sleep = (ms) => new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
async function waitForFile(file, timeoutMs = 2_000) {
  for (let deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await sleep(10);
    }
  }
  throw new Error(`heartbeat file never appeared: ${file}`);
}

/**
 * Regression for the 5.8.2/5.8.3 root cause, this time against the REAL
 * cordis the Host runs: `ctx.effect(setup)` executes the setup immediately
 * and the function the setup returns is the teardown at fiber dispose. The
 * 5.8.3 shape passed the teardown body as the setup, so the heartbeat was
 * disposed the instant the plugin installed and host-heartbeat.json never
 * appeared. Mock contexts without real effect semantics cannot catch this —
 * this test fails against the old code because the file never lands.
 */
test('real cordis: installHostLifecycle lands the heartbeat on disk and the teardown stops it', async (t) => {
  let cordis = null;
  try {
    cordis = await import('@deepseek-ai/cordis');
  } catch (error) {
    // 依赖缺失时显式跳过并说明原因（选择：devDependency @deepseek-ai/cordis，
    // 版本对齐宿主 node_modules 里那份 4.0.4），不留静默空转。
    t.skip(`@deepseek-ai/cordis unavailable (${error?.code ?? error?.name ?? error})`);
    return;
  }
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const sends = [];
  const service = noticeService({ sends });
  const processLike = fakeProcess();

  // 真实 cordis Context：effect(setup) 立即执行 setup，setup 的返回值才是
  // fiber dispose 时执行的 teardown。这里只包一层记录 teardown 句柄，便于
  // 用例末尾走真实的 cordis dispose 路径（wrapper()）验证清理形态。
  const root = new cordis.Context();
  const teardowns = [];
  const ctx = {
    effect: (setup, label) => {
      const wrapper = root.effect(setup, label);
      teardowns.push(wrapper);
      return wrapper;
    },
  };

  const lifecycle = installHostLifecycle(ctx, service, {
    logger: quietLogger,
    config: { dshHome: directory },
    bootId: BOOT_ID,
    heartbeatIntervalMs: 20,
    processLike,
  });
  assert.equal(teardowns.length, 2, 'exit notice 与心跳各注册一个 effect');
  // 退出通知的处理器必须在安装后存活（旧形态 ctx.effect(dispose) 会在安装
  // 时立即把监听器摘掉，这里计数归零）。
  assert.equal(processLike.listenerCount('SIGTERM'), 1, 'SIGTERM 处理器安装后仍在');
  assert.equal(processLike.listenerCount('SIGINT'), 1, 'SIGINT 处理器安装后仍在');
  await lifecycle.reconciliation;
  // 旧形态下 disposed 在安装时即为 true，startHeartbeat 永远不会执行，
  // 心跳引用为 null 且文件永不出现——本断言就是防回归核心。
  assert.ok(lifecycle.heartbeatRef(), '对账 settle 后心跳必须在真实 cordis 下真正启动');
  const beat = await waitForFile(paths.heartbeatFile);
  assert.equal(beat.bootId, BOOT_ID, '落盘心跳属于本次 boot');
  assert.equal(beat.version, 1);
  assert.ok(Number.isFinite(beat.updatedAt));

  // 走真实 cordis teardown：effect wrapper() 触发 setup 返回的清理函数。
  for (const wrapper of teardowns) wrapper();
  const frozen = JSON.parse(await readFile(paths.heartbeatFile, 'utf8'));
  await sleep(60);
  const after = JSON.parse(await readFile(paths.heartbeatFile, 'utf8'));
  assert.equal(after.updatedAt, frozen.updatedAt, 'cordis teardown 之后心跳不再写入');
  assert.equal(processLike.listenerCount('SIGTERM'), 0, 'teardown 摘除 SIGTERM 处理器');
  assert.equal(processLike.listenerCount('SIGINT'), 0, 'teardown 摘除 SIGINT 处理器');
  assert.equal(typeof shutdownNoticeText(), 'string');
  assert.match(crashNoticeText(), /^❌\[致命\]/u);
});

// ── 崩溃通知的渠道挂载等待（启动查表竞态回归，见 6b2b2014） ──────────────────

test('旧心跳认领后、崩溃通知查表前调用 onCrashClaimed', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  await writeFile(paths.heartbeatFile, `${JSON.stringify({
    version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2,
  }, null, 2)}\n`);
  const order = [];
  const sends = [];
  const service = {
    listStartupNotificationTargets: async (event) => {
      order.push(`lookup:${event}`);
      return [{
        channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one',
        target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
      }];
    },
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const reported = await reconcileHostCrashNotice(service, {
    logger: quietLogger,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
    onCrashClaimed: () => order.push('claimed'),
    // 替身没有 registeredChannelCount：等待逻辑按「渠道已在位」处理；
    // 任何计时器注册都说明行为回退，直接让用例失败。
    setTimer: (fn, ms) => { throw new Error(`崩溃通知路径不应注册计时器（ms=${ms}）`); },
  });
  assert.equal(reported, true, `旧心跳无干净标记应上报崩溃，reported=${reported}`);
  assert.deepEqual(order, ['claimed', 'lookup:crash'],
    `onCrashClaimed 必须先于崩溃通知查表，order=${JSON.stringify(order)}`);
  assert.equal(sends.length, 1, `崩溃通知应照常发送 1 条，sends.length=${sends.length}`);
  assert.match(sends[0].text, /^❌\[致命\]/u);
});

test('no-crash 对账（干净标记/无心跳）不触发 onCrashClaimed 也不发送', async (t) => {
  let claimedCalls = 0;
  const clean = await crashFixture(t, {
    heartbeat: { version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2 },
    marker: { version: 1, bootId: OLD_BOOT_ID, pid: 111, signal: 'SIGTERM', at: 3 },
    reconcileOptions: { onCrashClaimed: () => { claimedCalls += 1; } },
  });
  assert.equal(clean.reported, false, `干净退出不算崩溃，reported=${clean.reported}`);
  assert.equal(claimedCalls, 0, `no-crash 路径不应认领，claimedCalls=${claimedCalls}`);
  assert.equal(clean.sends.length, 0, `no-crash 不发通知，sends.length=${clean.sends.length}`);

  const absent = await crashFixture(t, {
    reconcileOptions: { onCrashClaimed: () => { claimedCalls += 1; } },
  });
  assert.equal(absent.reported, false, `没有心跳就没有可认领的崩溃，reported=${absent.reported}`);
  assert.equal(claimedCalls, 0, `无心跳路径同样不认领，claimedCalls=${claimedCalls}`);
  assert.equal(absent.sends.length, 0, `无心跳不发通知，sends.length=${absent.sends.length}`);
});

test('shutdown 退出通知不走渠道等待：无轮询，计时器只有退出天花板', async (t) => {
  const target = {
    channel: 'telegram', botId: 'bot_one', targetId: 'tgt_one',
    target: { targetId: 'tgt_one', kind: 'chat', route: { chatId: '100' } },
  };

  // 场景一：有订阅者 → 照常发送；计时器记录里只允许 deadlineMs 的退出天花板，
  // 出现任何 5s 轮询都说明 shutdown 被误接进 waitChannels。
  const directoryOne = await tempDir();
  t.after(() => rm(directoryOne, { recursive: true, force: true }));
  const pathsOne = hostLifecyclePaths({ dshHome: directoryOne });
  const sends = [];
  const subscribedService = {
    registeredChannelCount: () => 0, // 渠道未挂载：误入等待路径会开始轮询
    listStartupNotificationTargets: async () => [target],
    sendWorkspaceNotice: async (botId, subscribedTarget, text) => {
      sends.push({ botId, targetId: subscribedTarget.targetId, text });
      return { sent: true };
    },
  };
  const subscribedDelays = [];
  const processLike = fakeProcess();
  const exitNotice = installHostExitNotice(null, subscribedService, {
    logger: quietLogger,
    cleanExitFile: pathsOne.cleanExitFile,
    bootId: BOOT_ID,
    deadlineMs: EXIT_NOTICE_DEADLINE_MS,
    processLike,
    setTimer: (fn, ms) => { subscribedDelays.push(ms); return { unref() {} }; },
  });
  processLike.emit('SIGTERM');
  for (let i = 0; i < 200 && processLike.recorded.exits.length === 0; i += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  exitNotice.dispose();
  assert.equal(processLike.recorded.exits.length, 1,
    `发送完成后处理器自行退出，exits=${JSON.stringify(processLike.recorded.exits)}`);
  assert.equal(sends.length, 1, `shutdown 通知应发送 1 条，sends.length=${sends.length}`);
  assert.match(sends[0].text, /^🛑\[停止\]/u);
  assert.deepEqual(subscribedDelays, [EXIT_NOTICE_DEADLINE_MS],
    `shutdown 只允许退出天花板计时器，delays=${JSON.stringify(subscribedDelays)}`);

  // 场景二：无订阅者（且渠道未挂载）→ 不轮询，直接落订阅诊断后照常退出。
  const directoryTwo = await tempDir();
  t.after(() => rm(directoryTwo, { recursive: true, force: true }));
  const pathsTwo = hostLifecyclePaths({ dshHome: directoryTwo });
  const debugs = [];
  const idleService = {
    registeredChannelCount: () => 0,
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
    sendWorkspaceNotice: async () => ({ sent: true }),
  };
  const idleDelays = [];
  const idleProcess = fakeProcess();
  const idleNotice = installHostExitNotice(null, idleService, {
    logger: { warn() {}, info() {}, debug: (line) => debugs.push(line) },
    cleanExitFile: pathsTwo.cleanExitFile,
    bootId: BOOT_ID,
    deadlineMs: EXIT_NOTICE_DEADLINE_MS,
    processLike: idleProcess,
    setTimer: (fn, ms) => { idleDelays.push(ms); return { unref() {} }; },
  });
  idleProcess.emit('SIGINT');
  for (let i = 0; i < 200 && idleProcess.recorded.exits.length === 0; i += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  idleNotice.dispose();
  assert.equal(idleProcess.recorded.exits.length, 1,
    `无订阅者也要照常退出，exits=${JSON.stringify(idleProcess.recorded.exits)}`);
  assert.deepEqual(idleDelays, [EXIT_NOTICE_DEADLINE_MS],
    `无订阅者路径同样不得轮询，delays=${JSON.stringify(idleDelays)}`);
  assert.match(debugs.join('\n'), /event=shutdown .*subscribed=0 reason=no-subscriber channels=0/u,
    `subscribed=0 诊断要带渠道数，debug=${JSON.stringify(debugs)}`);
});

test('崩溃通知等待渠道期间本机心跳已先行落盘（onCrashClaimed=startHeartbeat）', async (t) => {
  const directory = await tempDir();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dirname(paths.heartbeatFile), { recursive: true });
  await writeFile(paths.heartbeatFile, `${JSON.stringify({
    version: 1, bootId: OLD_BOOT_ID, pid: 111, startedAt: 1, updatedAt: 2,
  }, null, 2)}\n`);
  const sends = [];
  // 渠道一直不挂载：0 渠道 + 空表 → 崩溃通知进入轮询等待，reconciliation 长时间不落定。
  const service = {
    registeredChannelCount: () => 0,
    listStartupNotificationTargets: async () => [],
    listNotificationSubscribers: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target.targetId, text });
      return { sent: true };
    },
  };
  const lifecycle = installHostLifecycle({ effect: () => () => {} }, service, {
    logger: quietLogger,
    config: { dshHome: directory },
    bootId: BOOT_ID,
    heartbeatIntervalMs: 3_600_000,
    processLike: fakeProcess(),
  });
  // 旧心跳认领（unlink）后 startHeartbeat 立即经 onCrashClaimed 跑起来，
  // 不等 90s 预算：bounded 等心跳引用出现。
  for (let i = 0; i < 200 && !lifecycle.heartbeatRef(); i += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  assert.ok(lifecycle.heartbeatRef(), '等待窗口内心跳必须已启动（不等对账落定）');
  assert.equal(sends.length, 0, `崩溃通知仍在等待渠道，不应已发送，sends.length=${sends.length}`);
  const beat = await waitForFile(paths.heartbeatFile);
  assert.equal(beat.bootId, BOOT_ID, `首拍必须属于本次 boot，beat=${JSON.stringify(beat)}`);
  lifecycle.exitNotice.dispose();
  lifecycle.heartbeatRef()?.dispose();
});
