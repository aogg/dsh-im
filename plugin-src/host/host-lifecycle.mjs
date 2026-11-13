/*! dsh-im host lifecycle: heartbeat + exit-notice effects use cordis setup-returns-teardown semantics (fixed in 5.8.4) */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';

import {
  crashNotice,
  sendHostEventNotice,
  shutdownNotice,
} from './workspace-notifier.mjs';

export const HEARTBEAT_INTERVAL_MS = 30_000;
/** Total ceiling for the SIGTERM/SIGINT stop path so container stop never hangs. */
export const EXIT_NOTICE_DEADLINE_MS = 3_000;

/**
 * File layout for the host lifecycle evidence, mirroring the bot-session
 * registry convention: everything lives under `<dshHome>/integrations/dsh-im/`.
 */
export function hostLifecyclePaths(config = {}) {
  const root = join(
    resolve(config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')),
    'integrations', 'dsh-im',
  );
  return {
    root,
    heartbeatFile: join(root, 'host-heartbeat.json'),
    cleanExitFile: join(root, 'host-clean-exit.json'),
  };
}

/**
 * Periodically prove this boot is alive: one JSON document with the boot id,
 * rewritten every `intervalMs`. The timer is unref'd — the heartbeat never
 * keeps the event loop alive — and `dispose()` stops it. The FIRST write is
 * immediate (`tick()` before the interval starts), so a fresh boot leaves its
 * first beat on disk within seconds; callers that must preserve a previous
 * boot's beat (crash reconciliation) are ordered before this function, which
 * `installHostLifecycle` guarantees by awaiting `reconcileHostCrashNotice`
 * before starting the heartbeat.
 */
export function startHostHeartbeat({
  file,
  bootId,
  intervalMs = HEARTBEAT_INTERVAL_MS,
  logger = console,
  pid = process.pid,
  startedAt = Date.now(),
  setTimer = setInterval,
  clearTimer = clearInterval,
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  now = Date.now,
} = {}) {
  if (!file || !bootId) throw new TypeError('Host heartbeat requires a file and a boot id');
  let disposed = false;
  /** Writes run serialized; a tick never overlaps the previous write. */
  let pending = Promise.resolve();
  const write = async () => {
    await mkdirImpl(dirname(file), { recursive: true, mode: 0o700 });
    await writeFileImpl(file, `${JSON.stringify({
      version: 1,
      bootId,
      pid,
      startedAt,
      updatedAt: now(),
    }, null, 2)}\n`, 'utf8');
  };
  const tick = () => {
    if (disposed) return;
    pending = pending.then(() => {
      // dispose() may have landed while the previous write was in flight.
      if (disposed) return undefined;
      return write();
    }).catch((error) => {
      logger.warn?.(`[dsh-im] host heartbeat write failed [${error?.code ?? error?.name}]`);
    });
  };
  // The first beat lands immediately (seconds, verifiable), then the unref'd
  // interval keeps rewriting it.
  tick();
  const timer = setTimer(tick, intervalMs);
  timer?.unref?.();
  return Object.freeze({
    /**
     * Stop the beat and wait for any in-flight write to settle, so a caller
     * that reads the file right after dispose observes the final state.
     */
    dispose() {
      disposed = true;
      clearTimer(timer);
      return pending;
    },
  });
}

/** Read a heartbeat file; returns `{state, value}` without throwing. */
async function readHeartbeat(file, { readFileImpl = readFile, logger = console }) {
  let raw;
  try {
    raw = await readFileImpl(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn?.(`[dsh-im] host heartbeat read failed [${error?.code ?? error?.name}]`);
    }
    return { state: 'absent', value: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.bootId === 'string' && parsed.bootId) {
      return { state: 'valid', value: parsed };
    }
    logger.warn?.('[dsh-im] host heartbeat content is malformed; treated as absent');
  } catch {
    // An unparsable beat is an unknown previous state: explicitly not a
    // claimable crash, and the degradation is logged right above.
    logger.warn?.('[dsh-im] host heartbeat content is malformed; treated as absent');
  }
  return { state: 'damaged', value: null };
}

/**
 * Consume the clean-exit marker once: read it and delete the file, so a
 * marker from an older run can never mask a later crash.
 */
async function consumeCleanExitMarker(file, { readFileImpl = readFile, unlinkImpl = unlink, logger = console }) {
  let raw;
  try {
    raw = await readFileImpl(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn?.(`[dsh-im] clean-exit marker read failed [${error?.code ?? error?.name}]`);
    }
    return null;
  }
  try {
    await unlinkImpl(file);
  } catch (error) {
    logger.warn?.(`[dsh-im] clean-exit marker removal failed [${error?.code ?? error?.name}]`);
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && typeof parsed.bootId === 'string' && parsed.bootId
      ? parsed
      : null;
  } catch {
    logger.warn?.('[dsh-im] clean-exit marker content is malformed; treated as absent');
    return null;
  }
}

/**
 * Startup reconciliation: a valid heartbeat from a DIFFERENT boot without a
 * matching clean-exit marker proves the previous host died without a clean
 * stop (kill/crash) — send one ❌[致命] notice to the bots that checked the
 * crash event, then drop the stale beat so this boot cannot re-report it.
 * No heartbeat, a malformed one, or a marker whose boot id matches the beat
 * all mean "no crash to claim": explicitly silent, no guessing.
 *
 * 崩溃通知与启动通知撞同一个竞态（插件 apply 早于渠道适配器挂载，订阅查表
 * 在极早期必是空表），因此发送前先有界等渠道挂载（waitChannels）。等待可能
 * 长达 HOST_EVENT_CHANNEL_WAIT_BUDGET_MS：旧心跳一旦认领（删除）就先经
 * `onCrashClaimed` 钩子把本机心跳跑起来，绝不让这段等待拖住「本机已活着」
 * 的第一拍落盘——否则本机若在等待窗口内退出，下一次启动就丢掉这次崩溃的
 * 证据。发送成功/放弃的既有语义不变（best-effort，空表仍按订阅诊断收尾）。
 */
export async function reconcileHostCrashNotice(deliveryService, {
  logger = console,
  heartbeatFile,
  cleanExitFile,
  bootId,
  guard = null,
  actionProviders = null,
  notificationProviders = null,
  notificationProviderConfig = null,
  onCrashClaimed = null,
  setTimer = setTimeout,
  readFileImpl = readFile,
  unlinkImpl = unlink,
  now = Date.now,
} = {}) {
  const [marker, heartbeat] = await Promise.all([
    consumeCleanExitMarker(cleanExitFile, { readFileImpl, unlinkImpl, logger }),
    readHeartbeat(heartbeatFile, { readFileImpl, logger }),
  ]);
  const crashed = heartbeat.state === 'valid'
    && heartbeat.value.bootId !== bootId
    && marker?.bootId !== heartbeat.value.bootId;
  if (!crashed) return false;
  try {
    await unlinkImpl(heartbeatFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn?.(`[dsh-im] stale heartbeat removal failed [${error?.code ?? error?.name}]`);
    }
  }
  // 旧心跳已认领：先起本机心跳（幂等），再进入崩溃通知的渠道挂载等待。
  onCrashClaimed?.();
  // 崩溃通知：纯文本按历史文案发送，同时带上结构化 notice（fatal，飞书渲染
  // ❌[致命] 红色卡片；其它渠道只读 text，内容逐字不变），并把动作提供者注册表
  // 交给收集器（宿主事件跳过 provider resolve，仅用于按钮校验）；通知提供者
  // 注册表照常透传——宿主事件的提供者可以改写/追加/取消这条崩溃通知。
  // waitChannels：渠道可能还没挂载，目标为空且 0 渠道注册时先有界等渠道，
  // 同启动通知的竞态修复。
  const crash = crashNotice(now());
  await sendHostEventNotice(deliveryService, 'crash', crash.text, {
    logger,
    guard,
    notice: crash.notice,
    actionProviders,
    notificationProviders,
    notificationProviderConfig,
    waitChannels: true,
    setTimer,
  });
  return true;
}

/**
 * Best-effort stop path for SIGTERM/SIGINT: write the clean-exit marker, then
 * send the 🛑[停止] notice, all under a hard ~3s ceiling. Adding signal
 * listeners stops Node's default termination, so once the notice finished or
 * the ceiling fired the handler exits the process itself — a container
 * stop/restart must never wait on IM delivery.
 */
export function installHostExitNotice(ctx, deliveryService, {
  logger = console,
  cleanExitFile,
  bootId,
  guard = null,
  deadlineMs = EXIT_NOTICE_DEADLINE_MS,
  processLike = process,
  signals = ['SIGTERM', 'SIGINT'],
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  setTimer = setTimeout,
  notificationProviders = null,
  notificationProviderConfig = null,
} = {}) {
  if (!cleanExitFile || !bootId) throw new TypeError('Host exit notice requires a marker file and a boot id');
  if (typeof processLike?.on !== 'function' || typeof processLike?.removeListener !== 'function') {
    return Object.freeze({ dispose() {} });
  }
  let handling = false;
  const writeMarker = async (signal) => {
    await mkdirImpl(dirname(cleanExitFile), { recursive: true, mode: 0o700 });
    await writeFileImpl(cleanExitFile, `${JSON.stringify({
      version: 1,
      bootId,
      pid: processLike.pid,
      signal,
      at: Date.now(),
    }, null, 2)}\n`, 'utf8');
  };
  const handler = (signal) => {
    if (handling) return;
    handling = true;
    for (const name of signals) processLike.removeListener(name, handler);
    const work = (async () => {
      // The marker goes first: it is cheap, local, and even a failed send
      // still proves this boot stopped cleanly to the next reconciliation.
      try {
        await writeMarker(signal);
      } catch (error) {
        logger.warn?.(`[dsh-im] clean-exit marker write failed [${error?.code ?? error?.name}]`);
      }
      try {
        // 停止通知：text 保持历史文案，notice（stop）让飞书渲染灰色停止卡；
        // 通知提供者同样可以在发送前改写/追加/取消这条通知（管线时限有上界，
        // 仍受下面 ~3 秒的退出天花板约束）。
        const shutdown = shutdownNotice();
        await sendHostEventNotice(deliveryService, 'shutdown', shutdown.text, {
          logger,
          guard,
          notice: shutdown.notice,
          notificationProviders,
          notificationProviderConfig,
        });
      } catch (error) {
        logger.warn?.(`[dsh-im] shutdown notification failed [${error?.code ?? error?.name}]`);
      }
    })();
    const ceiling = new Promise((resolveCap) => {
      const timer = setTimer(resolveCap, deadlineMs);
      timer?.unref?.();
    });
    void Promise.race([work, ceiling]).then(() => {
      // Our listeners suppressed the default signal termination; leave
      // explicitly so the host process dies as the signal intends.
      processLike.exit(0);
    });
  };
  for (const name of signals) processLike.on(name, handler);
  const dispose = () => {
    for (const name of signals) processLike.removeListener(name, handler);
  };
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => {
      // cordis effect (fiber.effect) semantics: the callback is the SETUP and
      // runs immediately; the function it returns is the teardown that runs
      // when the fiber disposes. Returning `dispose` here (instead of passing
      // it directly as the callback) is what keeps the signal handlers alive —
      // `ctx.effect(dispose)` would call dispose() right here and silently
      // remove the listeners we just installed.
      return dispose;
    }, 'dsh-im: Host exit notice');
  }
  return Object.freeze({ dispose, handler });
}

/**
 * One installer wiring the whole host lifecycle: crash reconciliation reads
 * the previous boot's evidence first, then the heartbeat keeps proving this
 * boot is alive, and the signal handlers cover the clean-stop path. Every
 * step is best-effort — a failing filesystem or delivery degrades to a logged
 * warning, never to a broken channel activation.
 */
export function installHostLifecycle(ctx, deliveryService, {
  logger = console,
  config = {},
  guard = null,
  actionProviders = null,
  notificationProviders = null,
  notificationProviderConfig = null,
  bootId = randomUUID(),
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  deadlineMs = EXIT_NOTICE_DEADLINE_MS,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  unlinkImpl = unlink,
  mkdirImpl = mkdir,
  setTimer,
  clearTimer,
  processLike = process,
} = {}) {
  const paths = hostLifecyclePaths(config);
  let disposed = false;
  let heartbeat = null;
  const startHeartbeat = () => {
    if (disposed || heartbeat) return;
    heartbeat = startHostHeartbeat({
      file: paths.heartbeatFile,
      bootId,
      intervalMs: heartbeatIntervalMs,
      logger,
      setTimer,
      clearTimer,
      writeFileImpl,
      mkdirImpl,
    });
  };
  // Order matters: reconciliation reads the previous boot's beat BEFORE this
  // boot writes its own (the heartbeat only starts after reconciliation has
  // settled, so the heartbeat's immediate first write cannot race that read).
  const reconciliation = reconcileHostCrashNotice(deliveryService, {
    logger,
    heartbeatFile: paths.heartbeatFile,
    cleanExitFile: paths.cleanExitFile,
    bootId,
    guard,
    // The crash notice goes through the same collector as turn notices; host
    // events still skip the action-provider resolve (§4.3), so this only
    // supplies the collector's registry argument. The notification-provider
    // registry does run there: a plugin may rewrite/append to/cancel the crash
    // notice right before it is fanned out.
    actionProviders,
    notificationProviders,
    notificationProviderConfig,
    // 崩溃通知进入渠道挂载等待之前先跑本机心跳（见 reconcileHostCrashNotice
    // 上方说明）：等待的 90s 预算不能延迟「本机活着」的第一拍。下面的
    // .then(startHeartbeat) 仍是 no-crash 路径的启动点；startHeartbeat 内部
    // 有 disposed/heartbeat 双重幂等保护，重复调用安全。
    onCrashClaimed: startHeartbeat,
    setTimer,
    readFileImpl,
    unlinkImpl,
  }).then(
    (reported) => {
      startHeartbeat();
      return reported;
    },
    (error) => {
      logger.warn?.(`[dsh-im] host crash reconciliation failed [${error?.code ?? error?.name}]`);
      startHeartbeat();
      return false;
    },
  );
  const exitNotice = installHostExitNotice(ctx, deliveryService, {
    logger,
    cleanExitFile: paths.cleanExitFile,
    bootId,
    guard,
    deadlineMs,
    processLike,
    writeFileImpl,
    mkdirImpl,
    setTimer,
    notificationProviders,
    notificationProviderConfig,
  });
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => {
      // cordis effect semantics: this callback is the SETUP and runs
      // immediately at install time — the function it returns is the teardown
      // that runs when the fiber disposes. Writing the teardown logic inline
      // in the setup body (the 5.8.2/5.8.3 shape) set `disposed = true` the
      // moment the plugin installed, so the heartbeat timer spun forever
      // without ever writing host-heartbeat.json.
      return () => {           // cordis: 返回值才是 dispose 回调
        disposed = true;
        heartbeat?.dispose();
      };
    }, 'dsh-im: Host heartbeat');
  }
  return Object.freeze({ bootId, paths, reconciliation, heartbeatRef: () => heartbeat, exitNotice });
}
