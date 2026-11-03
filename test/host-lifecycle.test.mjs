import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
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

async function crashFixture(t, { heartbeat, marker } = {}) {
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
  const service = noticeService({ sends });
  const reported = await reconcileHostCrashNotice(service, {
    logger: quietLogger,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId: BOOT_ID,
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
  return { reported, sends, heartbeatLeft, markerLeft };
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
