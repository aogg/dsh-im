import assert from 'node:assert/strict';
import test from 'node:test';

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createImHostPlugin } from '../plugin-src/host/index.mjs';
import { hostLifecyclePaths } from '../plugin-src/host/host-lifecycle.mjs';
import { installHostLifecycle } from '../plugin-src/host/host-lifecycle.mjs';

const CHANNELS = [
  ['feishu', 'applyFeishu'],
  ['weixin', 'applyWeixin'],
  ['dingtalk', 'applyDingtalk'],
  ['wecom', 'applyWecom'],
  ['wecomApp', 'applyWecomApp'],
  ['qq', 'applyQq'],
  ['slack', 'applySlack'],
  ['telegram', 'applyTelegram'],
  ['discord', 'applyDiscord'],
  ['whatsapp', 'applyWhatsapp'],
  ['imessage', 'applyIMessage'],
  ['email', 'applyEmail'],
  ['matrix', 'applyMatrix'],
  ['office', 'applyOffice'],
];

/**
 * 回归：通知基建（workspace notifier / 宿主生命周期 / 启动通知）排在渠道
 * Promise.all 之后时，一个永不 settle 的渠道会把整条通知生命周期静默吞掉
 * （真实宿主里心跳/退出标记/启动问候从未出现）。解耦后这些设施必须在渠道
 * 挂起期间照常工作：心跳按 interval 落盘、notifier 订阅 session/event 并
 * 触达投递服务、启动通知被尝试且失败被吞、SIGTERM 写入干净退出标记。
 */
test('a never-settling channel cannot block the notification lifecycle', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notify-decouple-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = hostLifecyclePaths({ dshHome: directory });
  // 事件通知的入口门只放行「机器人会话」（或该会话有 session-sync 目标）：
  // 这不是机器人创建的会话，宿主不再监听它的执行过程。本用例要验的是「渠道
  // 挂起不阻塞通知生命周期」，所以先把 session-hang 登记进机器人会话档案，
  // 让它是货真价实的机器人会话。
  const archive = join(directory, 'integrations', 'dsh-im', 'bot-sessions.json');
  await mkdir(join(directory, 'integrations', 'dsh-im'), { recursive: true });
  await writeFile(archive, `${JSON.stringify({
    version: 1,
    sessions: { 'session-hang': { channel: 'feishu', lastSeen: 1 } },
  }, null, 2)}\n`, 'utf8');

  const started = [];
  const sessionEventHandlers = [];
  const effects = [];
  const errors = [];
  const warnings = [];
  const startupAttempts = [];
  const workspaceLookups = [];
  const sends = [];

  const deliveryService = {
    // 渠道都还没挂上适配器：启动通知目标为空，工作区通知目标给一个收件人。
    listStartupNotificationTargets: async () => [],
    listWorkspaceNotificationTargets: async (workspace, event) => {
      workspaceLookups.push([workspace, event ?? null]);
      return [{ botId: 'bot_one', targetId: 'tgt_one', target: { targetId: 'tgt_one', kind: 'chat' } }];
    },
    listSessionSyncTargets: async () => [],
    sendWorkspaceNotice: async (botId, target, text) => {
      sends.push({ botId, targetId: target?.targetId, text });
      return { sent: true };
    },
  };

  const logger = {
    info() {},
    debug() {},
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    error: (...args) => errors.push(args.map(String).join(' ')),
  };
  const ctx = {
    logger,
    root: undefined,
    on(kind, handler) {
      if (kind === 'session/event') sessionEventHandlers.push(handler);
      return () => {};
    },
    // 对齐真实 cordis：setup 立即执行、返回值才是 fiber dispose 时的 teardown。
    // 旧桩把 setup 本身当 teardown 存着（收尾时调用它只会再次返回函数），
    // 心跳定时器因此没被停掉，会在 t.after 删目录时继续往 integrations/ 写文件
    // → 偶发 ENOTEMPTY。改成正确语义后收尾能真正停心跳。
    effect(setup, label) {
      effects.push({ dispose: typeof setup === 'function' ? setup() : setup, label });
    },
  };
  const processLike = fakeProcess();

  const plugin = createImHostPlugin({
    // telegram 的 start() 永不 settle：模拟真实宿主里挂死的渠道。
    applyTelegram: () => new Promise(() => {}),
    ...Object.fromEntries(CHANNELS
      .filter(([channel]) => channel !== 'telegram')
      .map(([, applyName]) => [applyName, async () => { started.push(applyName); }])),
    // 通知设施走真实实现；宿主生命周期只注入测试时钟与假进程。
    installHostLifecycle: (lifecycleCtx, service, options) => installHostLifecycle(lifecycleCtx, service, {
      ...options,
      config: { ...options.config, dshHome: directory },
      heartbeatIntervalMs: 10,
      processLike,
    }),
    // 真实 scheduleStartupNotice 会等 20s；这里用记录型替身并让 promise
    // REJECT，验证「尝试过且失败被吞」两个断言点。
    scheduleStartupNotice: (service, options) => {
      startupAttempts.push({ service, guard: options?.guard ?? null });
      return Promise.reject(new Error('simulated delivery outage'));
    },
    createDeliveryService: () => deliveryService,
    installHostLanguage: () => ({ ready: Promise.resolve() }),
    installHostLanguageRpc: () => {},
    installUpdateRpc: () => {},
    installInboundTtlRpc: () => {},
    installSidebarSettingsRpc: () => {},
    installInjectedContext: () => {},
    installDeliveryRpc: () => {},
    installDeliveryHttp: () => {},
    installBotSessionsRpc: () => {},
  });

  // 不 await：挂死的渠道让 activateChannels 永远停在 join 上。
  const applied = plugin.apply(ctx, { dshHome: directory });
  let applyRejected = false;
  applied.catch(() => { applyRejected = true; });

  // ① 心跳按 interval 落盘（渠道 join 仍未 settle）。
  await waitFor(() => existsViaRead(paths.heartbeatFile), 2_000);
  const beat = JSON.parse(await readFile(paths.heartbeatFile, 'utf8'));
  assert.equal(beat.version, 1);
  assert.ok(beat.bootId, '心跳文件带本次启动的 bootId');

  // ② notifier 已订阅：session/event 触达投递服务并完成一次发送。
  // （botSessionRegistry 等真实安装器也订阅同一事件，所以只断言 notifier 在场。）
  assert.ok(sessionEventHandlers.length >= 1, 'notifier 在渠道启动前就完成订阅');
  assert.ok('workspaceQuestions' in deliveryService, 'notifier 已挂到投递服务的 workspaceQuestions');
  const session = { id: 'session-hang', header: { cwd: '/code/www/demo-hang' } };
  const emit = (event) => sessionEventHandlers.forEach((handler) => handler(session, event));
  emit({ type: 'turn/start', data: { turn: 1 } });
  emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await waitFor(() => sends.length > 0, 2_000);
  assert.equal(workspaceLookups.length, 1);
  assert.deepEqual(workspaceLookups[0], ['/code/www/demo-hang', 'completed']);
  assert.equal(sends[0].botId, 'bot_one');

  // ③ 启动通知被尝试过（渠道挂起不阻止它），且它的失败被吞掉。
  assert.equal(startupAttempts.length, 1, '渠道挂起时启动通知仍被排定');
  assert.equal(startupAttempts[0].service, deliveryService);
  // 宿主级启动通知刻意不入投递队列（进程刚起来/正在退出，排队等于丢），
  // 因此它现在也不带任何限流守卫。
  assert.equal(startupAttempts[0].guard, null, '启动通知不带限流守卫（宿主级通知不入队）');
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
  assert.match(warnings.find((line) => line.includes('startup notice failed unexpectedly')) ?? '',
    /simulated delivery outage|startup notice/u, '启动通知失败只落一条 warn，不上抛');

  // ④ SIGTERM：干净退出标记仍写入（本地文件，不依赖渠道）。
  const exitNotice = effects.find((entry) => entry.label === 'dsh-im: Host exit notice');
  assert.ok(exitNotice, '退出通知已注册 effect');
  processLike.emit('SIGTERM');
  await waitFor(() => existsViaRead(paths.cleanExitFile), 2_000);
  const marker = JSON.parse(await readFile(paths.cleanExitFile, 'utf8'));
  assert.equal(marker.signal, 'SIGTERM');
  assert.equal(marker.bootId, beat.bootId, '退出标记与心跳同一个 bootId');

  // ⑤ 整体不变式：渠道 join 没回来，apply 不报错、通知设施零错误日志。
  assert.equal(applyRejected, false, '挂死的渠道不让插件激活失败');
  assert.deepEqual(errors, [], '渠道挂起期间通知设施不产生错误日志');

  // 收尾：释放 effect（停心跳/退监听），断言 join 仍 pending。
  for (const { dispose } of effects.reverse()) await dispose?.();
  const settled = await Promise.race([
    applied.then(() => 'resolved', () => 'rejected'),
    new Promise((resolveTimer) => setTimeout(() => resolveTimer('still-pending'), 100)),
  ]);
  assert.equal(settled, 'still-pending', '渠道 join 仍未 settle（与修复前一致的渠道行为）');
});

test('a hanging channel still cannot break the channel activation contract', async (t) => {
  // 渠道 join 语义保持不变：其余渠道照常被调用（本用例只验证启动顺序约束）。
  const started = [];
  const plugin = createImHostPlugin({
    applyTelegram: () => new Promise(() => {}),
    ...Object.fromEntries(CHANNELS
      .filter(([channel]) => channel !== 'telegram')
      .map(([, applyName]) => [applyName, async () => { started.push(applyName); }])),
    createDeliveryService: () => ({}),
    installHostLanguage: () => ({ ready: Promise.resolve() }),
    installBotSessionRegistry: () => null,
    // 本用例只验证渠道启动顺序契约：ctx 有 on 且 apply config 未覆写
    // dshHome，真实 installHostLifecycle 会往真实 DSH_HOME 写/删心跳与退出
    // 标记（心跳修复后确实落盘，测试残留会让下次真实重启误发 ❌[致命]）。
    // 通知设施一并桩掉；首个用例已用 tmpdir dshHome 覆盖真实通知行为。
    installWorkspaceNotifier: () => ({ close() {} }),
    installHostLifecycle: () => ({}),
    scheduleStartupNotice: () => Promise.resolve(null),
  });
  const ctx = {
    logger: { error() {}, warn() {}, info() {} },
    on: () => () => {},
  };
  const applied = plugin.apply(ctx, {});
  await waitFor(() => started.length === CHANNELS.length - 1, 2_000);
  assert.equal(started.length, CHANNELS.length - 1, '其余 13 个渠道全部照常启动');
  const settled = await Promise.race([
    applied.then(() => 'resolved', () => 'rejected'),
    new Promise((resolveTimer) => setTimeout(() => resolveTimer('still-pending'), 100)),
  ]);
  assert.equal(settled, 'still-pending', '一个挂死渠道仍会让 join 不返回（渠道语义未改）');
});

/** Minimal observable helpers. */

async function existsViaRead(file) {
  try {
    await readFile(file, 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs) {
  const startedAt = Date.now();
  while (!(await predicate())) {
    if (Date.now() - startedAt > timeoutMs) return false;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  return true;
}

function fakeProcess() {
  const listeners = new Map();
  const recorded = { exits: [], registered: [], removed: [] };
  return {
    recorded,
    pid: 4321,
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
    exit(code) {
      recorded.exits.push({ code, at: Date.now() });
    },
  };
}
