import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  installLazyChannelRoute,
  lazyChannelApply,
  lazyChannelDirectory,
  lazyChannelNames,
  lazyChannelRpcRoute,
} from '../plugin-src/host/channel-lazy-load.mjs';
import { probeChannelStartup } from '../plugin-src/host/channels/shared/channel-startup-probe.mjs';
import { installProductionChannel } from '../plugin-src/host/channels/shared/startup.mjs';
import { managementFetch } from './fixtures/management-rpc.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 惰性加载表的键（宿主 channelConfig 使用的名字）。 */
const LAZY_CHANNEL_KEYS = [
  'feishu', 'weixin', 'dingtalk', 'wecom', 'wecomApp', 'qq', 'slack', 'telegram',
  'discord', 'whatsapp', 'imessage', 'email', 'matrix', 'office',
];

/** 渠道源码目录名（wecomApp 的目录是 wecom-app）。 */
const CHANNEL_DIRECTORIES = LAZY_CHANNEL_KEYS.map((key) => (key === 'wecomApp' ? 'wecom-app' : key));

/** 最小 ctx：管理 RPC 走真实 registerManagementRpc，effect 只收集不执行。
 *  strictRoutes=true 时模拟真实 Connection：同一条 exact Fetch 路由重复注册会直接抛错。 */
function ctxFixture({ strictRoutes = false } = {}) {
  const routes = new Map();
  const warnings = [];
  const effects = [];
  const logger = () => ({
    info: () => {},
    warn: (...args) => warnings.push(args),
    error: (...args) => warnings.push(args),
  });
  return {
    routes,
    warnings,
    effects,
    connection: {
      fetch: managementFetch((channel, handler, options) => {
        if (strictRoutes && routes.has(channel)) {
          throw new Error(`connection: exact Fetch route "${channel}" is already registered`);
        }
        routes.set(channel, { handler, options });
        return () => routes.delete(channel);
      }),
    },
    effect(effect) {
      effects.push(effect);
      return () => {};
    },
    logger,
    call(channel, method = 'connection.status', payload = {}) {
      return routes.get(channel).handler(method, payload);
    },
  };
}

/** 临时 dshHome，并在用完后清理。 */
async function home(t, name = 'dsh-im-lazy-startup-') {
  const directory = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** 写入某个渠道的 config.json（目录自动创建）。 */
async function writeChannelConfig(dshHome, channel, document) {
  const directory = join(dshHome, 'integrations', `dsh-${channel}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.json'), JSON.stringify(document, null, 2));
}

test('宿主入口不再静态 import 渠道模块，改为按名字惰性加载', async () => {
  const source = await readFile(join(root, 'plugin-src/host/index.mjs'), 'utf8');
  assert.doesNotMatch(
    source,
    /from '\.\/channels\/[a-z-]+\/index\.mjs'/,
    'host entry must not statically import a channel entry',
  );
  assert.match(source, /lazyChannelApply\('feishu'/);
  assert.deepEqual([...lazyChannelNames()].sort(), [...LAZY_CHANNEL_KEYS].sort());
  // 激活顺序：先探测配置，未配置走占位路由；只有已配置（或有注入覆盖）才 apply。
  const probeIndex = source.indexOf('probeChannelStartup(channelSettings');
  const lazyRouteIndex = source.indexOf('installLazyChannelRoute(ctx, { channel, config: channelSettings, logger })');
  const startIndex = source.indexOf('await start(ctx, channelSettings, probe)');
  assert.ok(probeIndex !== -1, 'host probes the channel config before loading it');
  assert.ok(lazyRouteIndex > probeIndex, 'unconfigured channels get a placeholder route');
  assert.ok(startIndex > probeIndex, 'channels are applied only after the probe');
});

test('每个渠道入口都只在 createProduction 内动态 import production.mjs', async () => {
  for (const directory of CHANNEL_DIRECTORIES) {
    const source = await readFile(join(root, `plugin-src/host/channels/${directory}/index.mjs`), 'utf8');
    assert.doesNotMatch(
      source,
      /from '\.\/production\.mjs'/,
      `${directory} must not statically import production.mjs`,
    );
    assert.match(
      source,
      /import\('\.\/production\.mjs'\)/,
      `${directory} must dynamically import production.mjs`,
    );
  }
});

test('拒绝不存在的渠道名，注入覆盖仍优先于惰性加载', () => {
  assert.throws(() => lazyChannelApply('nope'), /no lazy loader/);
  const override = async () => 'custom';
  assert.equal(lazyChannelApply('feishu', override), override);
  assert.equal(typeof lazyChannelApply('wecomApp'), 'function');
});

test('未配置配置文件的渠道判定为未配置', async (t) => {
  const dshHome = await home(t);
  const probe = await probeChannelStartup({ dshHome }, 'telegram');
  assert.equal(probe.configured, false);
  assert.equal(probe.reason, 'config-missing');
  assert.equal(probe.botCount, 0);
});

test('空机器人数组与「删除中」机器人都不算已配置', async (t) => {
  const dshHome = await home(t);
  await writeChannelConfig(dshHome, 'telegram', { version: 1, bots: [] });
  assert.equal((await probeChannelStartup({ dshHome }, 'telegram')).configured, false);
  await writeChannelConfig(dshHome, 'feishu', {
    version: 2, bots: [{ id: 'bot_1', appId: 'cli_x', deletionPending: true }],
  });
  const feishu = await probeChannelStartup({ dshHome }, 'feishu');
  assert.equal(feishu.configured, false);
  assert.match(feishu.reason, /no-usable-bots/);
});

test('至少一个可用机器人即判定为已配置', async (t) => {
  const dshHome = await home(t);
  await writeChannelConfig(dshHome, 'feishu', {
    version: 2, bots: [{ id: 'bot_1', appId: 'cli_x', secretRef: 'DSH_FEISHU_APP_SECRET' }],
  });
  const probe = await probeChannelStartup({ dshHome }, 'feishu');
  assert.equal(probe.configured, true);
  assert.equal(probe.botCount, 1);
  assert.equal(probe.configPath, join(dshHome, 'integrations', 'dsh-feishu', 'config.json'));
});

test('飞书 v1 单机器人配置（根级 appId + secretRef）也算已配置', async (t) => {
  const dshHome = await home(t);
  // v1 形态：没有 bots 数组，渠道 store 会在 load() 时迁移成 version 2。
  await writeChannelConfig(dshHome, 'feishu', {
    appId: 'cli_legacy', secretRef: 'DSH_FEISHU_APP_SECRET', ownerOpenIds: ['*'],
  });
  const probe = await probeChannelStartup({ dshHome }, 'feishu');
  assert.equal(probe.configured, true);
  assert.equal(probe.reason, 'legacy-single-bot');
});

test('微信个人号按 accounts 字段判定，Office 按设备授权判定', async (t) => {
  const dshHome = await home(t);
  await writeChannelConfig(dshHome, 'weixin', { version: 1, accounts: [{ botId: 'weixin_1' }] });
  assert.equal((await probeChannelStartup({ dshHome }, 'weixin')).configured, true);
  await writeChannelConfig(dshHome, 'office', { version: 1, deviceId: 'dev-1' });
  assert.equal((await probeChannelStartup({ dshHome }, 'office')).configured, false);
  await writeChannelConfig(dshHome, 'office', {
    version: 1, deviceId: 'dev-1', deviceTokenRef: 'DSH_OFFICE_DEVICE_TOKEN_ABCDEF1234567890ABCDEF12',
  });
  assert.equal((await probeChannelStartup({ dshHome }, 'office')).configured, true);
});

test('配置 JSON 解析失败按未配置处理并记录带标签的日志', async (t) => {
  const dshHome = await home(t);
  const directory = join(dshHome, 'integrations', 'dsh-telegram');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.json'), '{private-broken');
  const lines = [];
  const logger = { info() {}, warn: (...args) => lines.push(args), error() {} };
  const probe = await probeChannelStartup({ dshHome }, 'telegram', { logger });
  assert.equal(probe.configured, false);
  assert.equal(probe.reason, 'config-invalid');
  assert.equal(lines.length, 1);
  assert.match(String(lines[0][0]), /\[dsh-im\]\[channel-startup\] channel=telegram/);
  assert.match(String(lines[0][0]), /reason=config-invalid/);
});

test('未配置渠道只挂管理 RPC：不创建 production，首次请求才懒初始化', async (t) => {
  const dshHome = await home(t);
  const ctx = ctxFixture();
  let created = 0;
  const dispose = await installProductionChannel(ctx, { dshHome, onDemandStartup: true }, {
    channel: 'telegram',
    rpcChannel: '/telegram',
    createProduction: async () => {
      created += 1;
      return { controller: { status: async () => ({ bots: [] }) }, close: async () => {} };
    },
    createHandler: () => async () => ({ ok: true, value: { bots: [] } }),
  });
  // 启动阶段：路由在、production 不在。
  assert.equal(typeof dispose, 'function');
  assert.equal(ctx.routes.has('/telegram'), true);
  assert.equal(created, 0);
  assert.deepEqual(ctx.routes.get('/telegram').options.methods, ['POST']);
  // 首次管理 RPC 调用：同一次调用内完成初始化。
  const first = await ctx.call('/telegram');
  assert.equal(first.ok, true);
  assert.equal(created, 1);
  // 机器人被删除（配置文件消失）后不重建、不重连。
  const second = await ctx.call('/telegram');
  assert.equal(second.ok, true);
  assert.equal(created, 1);
});

test('已配置机器人的渠道在启动时就创建 production（旧语义保持不变）', async (t) => {
  const dshHome = await home(t);
  await writeChannelConfig(dshHome, 'telegram', { version: 1, bots: [{ botId: 'telegram_abc' }] });
  const ctx = ctxFixture();
  let created = 0;
  await installProductionChannel(ctx, { dshHome, onDemandStartup: true }, {
    channel: 'telegram',
    rpcChannel: '/telegram',
    createProduction: async () => {
      created += 1;
      return { controller: {}, close: async () => {} };
    },
    createHandler: () => async () => ({ ok: true, value: { bots: [1] } }),
  });
  assert.equal(created, 1);
  assert.equal((await ctx.call('/telegram')).ok, true);
});

test('未按需启动（旧配置）时仍无条件创建 production', async (t) => {
  const dshHome = await home(t);
  const ctx = ctxFixture();
  let created = 0;
  await installProductionChannel(ctx, { dshHome }, {
    channel: 'telegram',
    rpcChannel: '/telegram',
    createProduction: async () => {
      created += 1;
      return { controller: {}, close: async () => {} };
    },
    createHandler: () => async () => ({ ok: true, value: {} }),
  });
  assert.equal(created, 1);
  assert.equal((await ctx.call('/telegram')).ok, true);
});

test('懒初始化失败时 RPC 返回该渠道的启动错误且不重复尝试', async (t) => {
  const dshHome = await home(t);
  const ctx = ctxFixture();
  let created = 0;
  await installProductionChannel(ctx, { dshHome, onDemandStartup: true }, {
    channel: 'telegram',
    rpcChannel: '/telegram',
    createProduction: async () => {
      created += 1;
      throw new Error('private-startup-failure');
    },
    createHandler: () => async () => ({ ok: true, value: {} }),
  });
  const first = await ctx.call('/telegram');
  assert.equal(first.ok, false);
  assert.match(first.error.code, /^telegram-/);
  assert.doesNotMatch(JSON.stringify(first), /private-startup-failure/);
  await ctx.call('/telegram');
  assert.equal(created, 1);
});

test('构建产物的启动路径不静态引用重型 chunk 与渠道 RPC 提供者', async (t) => {
  const entry = await readFile(join(root, 'lib/index.js'), 'utf8');
  const chunkDirectory = join(root, 'lib/chunks');
  const names = (await readdir(chunkDirectory, { withFileTypes: true }))
    .filter((entryFile) => entryFile.isFile() && entryFile.name.endsWith('.js'))
    .map((entryFile) => entryFile.name);
  assert.ok(names.length > 0, 'lib/chunks must contain the split channel chunks');
  const staticImports = new Set([
    ...[...entry.matchAll(/(?:from|import)\s*["']\.\/chunks\/([^"']+)["']/gu)]
      .map((match) => match[1]),
  ]);
  assert.ok(staticImports.size > 0, 'the entry must at least load its shared chunks');
  // 飞书 / WhatsApp / Matrix / 邮件等重型依赖的 chunk 不能落在启动路径上。
  const sizes = new Map();
  for (const name of names) {
    const info = await readFile(join(chunkDirectory, name));
    sizes.set(name, info.byteLength);
  }
  const heaviest = [...sizes.entries()].sort((left, right) => right[1] - left[1])[0];
  assert.ok(heaviest[1] > 1024 * 1024, 'expected at least one heavy (SDK) chunk');
  assert.equal(staticImports.has(heaviest[0]), false, 'the heaviest SDK chunk must load lazily');
  for (const name of staticImports) {
    assert.ok(sizes.get(name) <= 1024 * 1024, `startup chunk ${name} is too heavy`);
  }
  // 入口必须持有静态路由表（未配置渠道要在 import 渠道模块之前挂占位路由），
  // 但只能**动态**引用渠道 chunk，不能静态 import。
  const staticChannelChunks = [...entry.matchAll(/(?:from|import)\s*["']\.\/chunks\/([^"']+)["']/gu)]
    .map((match) => match[1])
    .filter((name) => /^(?:feishu|weixin|dingtalk|wecom|wecom-app|qq|slack|telegram|discord|whatsapp|imessage|email|matrix|office)-/.test(name));
  assert.deepEqual(staticChannelChunks, [], 'entry must not statically import channel chunks');
  for (const marker of ['/feishu', '/telegram', '/whatsapp', '/weixin']) {
    assert.equal(entry.includes(`"${marker}"`), true, `entry must carry the lazy route table entry ${marker}`);
    assert.equal(entry.includes(`import("./chunks/`), true, 'channels must be imported lazily');
  }

  // 只看入口不够：某个渠道被 import 时它的整条静态闭包都会解析（历史事故：
  // whatsapp 渠道入口再导出 WhatsappRuntime，把 4.47MB 的 baileys 拉回启动路径）。
  const texts = new Map();
  for (const name of names) texts.set(name, await readFile(join(chunkDirectory, name), 'utf8'));
  const dependencies = (text) => new Set(
    [...text.matchAll(/(?:from|import)\s*["']\.\/([^"'/]+\.js)["']/gu)].map((match) => match[1]),
  );
  const closure = (startNames) => {
    const seen = new Set();
    const stack = [...startNames];
    while (stack.length > 0) {
      const name = stack.pop();
      if (seen.has(name) || !texts.has(name)) continue;
      seen.add(name);
      for (const dependency of dependencies(texts.get(name))) stack.push(dependency);
    }
    return seen;
  };
  const entryClosure = closure(staticImports);
  const channelChunks = names.filter((name) => /^(?:feishu|weixin|dingtalk|wecom|wecom-app|qq|slack|telegram|discord|whatsapp|imessage|email|matrix|office)-/.test(name));
  assert.ok(channelChunks.length >= 14, 'every channel needs its own chunk');
  for (const name of channelChunks) {
    const members = closure([name]);
    let total = 0;
    let extra = 0;
    for (const member of members) {
      const bytes = sizes.get(member);
      total += bytes;
      if (!entryClosure.has(member)) extra += bytes;
      assert.ok(bytes <= 1024 * 1024, `${name} statically pulls a heavy chunk ${member} (${bytes} bytes)`);
    }
    assert.ok(extra <= 800 * 1024, `${name} adds ${extra} bytes outside the startup closure`);
    assert.ok(total <= 1.7 * 1024 * 1024, `${name} static closure is ${total} bytes`);
  }
});

test('渠道入口不再静态再导出重型 runtime/controller（那会把渠道 SDK 拉回启动路径）', async () => {
  for (const directory of CHANNEL_DIRECTORIES) {
    const source = await readFile(join(root, `plugin-src/host/channels/${directory}/index.mjs`), 'utf8');
    assert.doesNotMatch(
      source,
      /^export\s*\{[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/\.\.\/src\/channels\//mu,
      `${directory} index must not re-export a src/channels runtime or controller`,
    );
  }
});

test('惰性路由表与各渠道真实的 *_RPC_CHANNEL 常量一致', async () => {
  // 路由名在启动期必须能拿到（那时渠道模块还没 import），只能静态重复声明；
  // 这条用例防止表与真实常量漂移。
  const expected = {
    feishu: (await import('../plugin-src/host/channels/feishu/rpc.mjs')).FEISHU_RPC_CHANNEL,
    weixin: (await import('../plugin-src/host/channels/weixin/rpc.mjs')).WEIXIN_RPC_CHANNEL,
    dingtalk: (await import('../plugin-src/host/channels/dingtalk/rpc.mjs')).DINGTALK_RPC_CHANNEL,
    wecom: (await import('../plugin-src/host/channels/wecom/rpc.mjs')).WECOM_RPC_CHANNEL,
    wecomApp: (await import('../plugin-src/host/channels/wecom-app/rpc.mjs')).WECOM_APP_RPC_CHANNEL,
    qq: (await import('../plugin-src/host/channels/qq/rpc.mjs')).QQ_RPC_CHANNEL,
    slack: (await import('../plugin-src/host/channels/slack/rpc.mjs')).SLACK_RPC_CHANNEL,
    telegram: (await import('../plugin-src/host/channels/telegram/rpc.mjs')).TELEGRAM_RPC_CHANNEL,
    discord: (await import('../plugin-src/host/channels/discord/rpc.mjs')).DISCORD_RPC_CHANNEL,
    whatsapp: (await import('../plugin-src/host/channels/whatsapp/rpc.mjs')).WHATSAPP_RPC_CHANNEL,
    imessage: (await import('../plugin-src/host/channels/imessage/rpc.mjs')).IMESSAGE_RPC_CHANNEL,
    email: (await import('../plugin-src/host/channels/email/rpc.mjs')).EMAIL_RPC_CHANNEL,
    matrix: (await import('../plugin-src/host/channels/matrix/rpc.mjs')).MATRIX_RPC_CHANNEL,
    office: (await import('../src/channels/office/protocol.mjs')).OFFICE_RPC_CHANNEL,
  };
  for (const [channel, rpc] of Object.entries(expected)) {
    assert.equal(lazyChannelRpcRoute(channel), rpc, channel);
    assert.equal(lazyChannelDirectory(channel), channel === 'wecomApp' ? 'wecom-app' : channel);
  }
});

test('未配置渠道只挂占位路由：首次请求才 import 渠道模块并在同一次调用内转发', async () => {
  const ctx = ctxFixture();
  let loaded = 0;
  let applied = 0;
  const seenConfigs = [];
  const route = installLazyChannelRoute(ctx, {
    channel: 'telegram',
    config: { dshHome: '/tmp/unused', rpcAuthority: 'trusted-host' },
    logger: ctx.logger('dsh-im-host'),
    load: async () => {
      loaded += 1;
      return {
        apply: async (applyCtx, config) => {
          applied += 1;
          seenConfigs.push(config);
          // 渠道安装期通过桥接接管路由槽（真实 installProductionChannel 的写法）
          config.rpcRouteBridge.setHandler(async () => ({ ok: true, value: { via: 'real-handler' } }));
        },
      };
    },
  });
  // 启动期：路由在、渠道模块没加载
  assert.equal(ctx.routes.has('/telegram'), true);
  assert.equal(loaded, 0);
  assert.equal(route.installed(), false);
  // 首次请求：加载 + 安装 + 转发，一次调用内完成
  const first = await ctx.call('/telegram');
  assert.deepEqual(first, { ok: true, value: { via: 'real-handler' } });
  assert.equal(loaded, 1);
  assert.equal(applied, 1);
  assert.equal(seenConfigs[0].rpcRouteBridge !== undefined, true);
  assert.equal(seenConfigs[0].dshHome, '/tmp/unused');
  // 后续请求复用真实 handler，不重复加载
  const second = await ctx.call('/telegram');
  assert.deepEqual(second, { ok: true, value: { via: 'real-handler' } });
  assert.equal(loaded, 1);
});

test('占位路由：并发首调用只安装一次，aborted 请求直接返回 cancelled', async () => {
  const ctx = ctxFixture();
  let loaded = 0;
  installLazyChannelRoute(ctx, {
    channel: 'slack',
    config: {},
    logger: ctx.logger('dsh-im-host'),
    load: async () => {
      loaded += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        apply: async (applyCtx, config) => {
          config.rpcRouteBridge.setHandler(async () => ({ ok: true, value: { loaded } }));
        },
      };
    },
  });
  const results = await Promise.all([ctx.call('/slack'), ctx.call('/slack'), ctx.call('/slack')]);
  assert.equal(loaded, 1);
  for (const result of results) assert.equal(result.ok, true);
  const cancelled = await ctx.routes.get('/slack').handler('connection.status', {}, AbortSignal.abort());
  assert.equal(cancelled.error.code, 'cancelled');
});

test('占位路由：安装失败返回可读启动错误并记录带标签日志', async () => {
  const ctx = ctxFixture();
  const logged = [];
  const logger = {
    info: () => {},
    warn: (...args) => logged.push(args),
    error: (...args) => logged.push(args),
  };
  installLazyChannelRoute(ctx, {
    channel: 'dingtalk',
    config: {},
    logger,
    load: async () => ({ apply: async () => { throw new TypeError('private-install-failure'); } }),
  });
  const result = await ctx.call('/dingtalk');
  assert.equal(result.ok, false);
  assert.match(result.error.code, /^dingtalk-startup-/);
  assert.doesNotMatch(JSON.stringify(result), /private-install-failure/);
  assert.ok(logged.length > 0, 'install failure must be logged');
  assert.match(String(logged[0][0]), /\[dsh-im\]\[channel-startup\] channel=dingtalk/);
});

test('占位路由：不认桥接的渠道会释放占位路由并重试一次（本次请求报初始化中）', async () => {
  const ctx = ctxFixture({ strictRoutes: true });
  // 模拟「被注入 controller / 邮件开关关闭」这类自己注册路由的渠道
  const load = async () => ({
    apply: async (applyCtx, config) => {
      if (config.rpcRouteBridge) {
        // 走桥接分支时渠道仍然自己注册路由 -> 与占位路由冲突
      }
      applyCtx.connection.fetch.register({
        path: '/api/dsh-im/email',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => Response.json({ type: 'server-response', rpcId: 'x', result: { ok: true, value: { via: 'own-route' } } }),
      });
    },
  });
  installLazyChannelRoute(ctx, {
    channel: 'email',
    config: {},
    logger: Object.assign(() => ({
      info: () => {},
      warn: () => {},
      error: () => {},
    }), {}),
    load,
  });
  assert.equal(ctx.routes.has('/email'), true);
  const first = await ctx.call('/email');
  assert.equal(first.ok, false, 'the in-flight request reports initializing');
  assert.match(first.error.code, /^email-initializing$/);
  // 渠道自己的路由接管后，后续请求直接命中它
  assert.equal(ctx.routes.has('/email'), true);
  const second = await ctx.call('/email');
  assert.deepEqual(second, { ok: true, value: { via: 'own-route' } });
});
