import { registerManagementRpc } from '../management-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';
import { publicChannelStartupError } from './channels/shared/startup-error.mjs';

/**
 * 渠道惰性加载表：渠道名 → 懒加载所需的全部静态信息。
 *
 * 为什么需要这张表：宿主在启动期要决定「这个渠道要不要现在加载」，以及「未配置时
 * 先挂哪条管理路由」。这两件事都发生在 import 渠道模块**之前**，所以渠道目录名与
 * 管理 RPC 路由名必须在这里以常量形式存在，不能运行时从渠道模块里取（那又要把
 * 渠道模块 import 回来）。
 *
 * `rpc` 与各渠道 rpc.mjs 里的 `*_RPC_CHANNEL` 重复声明是刻意的：那条常量藏在渠道
 * 模块里（飞书还在 plugin-src/client/channels/feishu/api.js，顺带把客户端 i18n
 * 拉进来），启动期读不到。table 与真实常量的一致性由单测
 * test/host-channel-lazy-startup.test.mjs 守护（逐个 import 渠道 rpc 比对）。
 */
const channels = Object.freeze({
  feishu: { directory: 'feishu', rpc: '/feishu', load: () => import('./channels/feishu/index.mjs') },
  weixin: { directory: 'weixin', rpc: '/weixin', load: () => import('./channels/weixin/index.mjs') },
  dingtalk: { directory: 'dingtalk', rpc: '/dingtalk', load: () => import('./channels/dingtalk/index.mjs') },
  wecom: { directory: 'wecom', rpc: '/wecom', load: () => import('./channels/wecom/index.mjs') },
  wecomApp: { directory: 'wecom-app', rpc: '/wecom-app', load: () => import('./channels/wecom-app/index.mjs') },
  qq: { directory: 'qq', rpc: '/qq', load: () => import('./channels/qq/index.mjs') },
  slack: { directory: 'slack', rpc: '/slack', load: () => import('./channels/slack/index.mjs') },
  telegram: { directory: 'telegram', rpc: '/telegram', load: () => import('./channels/telegram/index.mjs') },
  discord: { directory: 'discord', rpc: '/discord', load: () => import('./channels/discord/index.mjs') },
  whatsapp: { directory: 'whatsapp', rpc: '/whatsapp', load: () => import('./channels/whatsapp/index.mjs') },
  imessage: { directory: 'imessage', rpc: '/imessage', load: () => import('./channels/imessage/index.mjs') },
  email: { directory: 'email', rpc: '/email', load: () => import('./channels/email/index.mjs') },
  matrix: { directory: 'matrix', rpc: '/matrix', load: () => import('./channels/matrix/index.mjs') },
  office: { directory: 'office', rpc: '/office', load: () => import('./channels/office/index.mjs') },
});

/** 启动/按需安装日志标签（便于按场景过滤）。 */
const LOG_TAG = '[dsh-im][channel-startup]';

/**
 * 返回某个渠道的 apply 函数。
 * - 注入覆盖（单测/嵌入式装配传 internals.applyXxx）优先，保持既有扩展点；
 * - 否则返回一个「首次调用才 import 渠道模块」的异步 apply。
 * @param {string} channel 渠道名（与表键一致）
 * @param {Function} [override] 注入的 apply 覆盖实现
 * @returns {Function} (ctx, channelConfig) => Promise<unknown>
 */
export function lazyChannelApply(channel, override) {
  if (typeof override === 'function') return override;
  const entry = channels[channel];
  if (!entry) throw new TypeError(`dsh-im has no lazy loader for channel "${channel}"`);
  return async (ctx, config, startupProbe) => {
    const module = await entry.load();
    // 宿主已经探测过配置时随参数传下来，渠道安装路径直接复用，避免二次读盘。
    return module.apply(ctx, startupProbe ? { ...config, startupProbe } : config);
  };
}

/** 渠道目录名（配置目录是 dsh-<directory>，与各渠道 production.mjs 同口径）。 */
export function lazyChannelDirectory(channel) {
  return channels[channel]?.directory ?? channel;
}

/** 渠道管理 RPC 路由（启动期在 import 渠道模块之前就要用）。 */
export function lazyChannelRpcRoute(channel) {
  const entry = channels[channel];
  if (!entry) throw new TypeError(`dsh-im has no RPC route for channel "${channel}"`);
  return entry.rpc;
}

/** 已登记惰性加载器的渠道名列表（校验用）。 */
export function lazyChannelNames() {
  return Object.keys(channels);
}

/**
 * 为「未配置机器人」的渠道挂一条**占位管理路由**，首次收到请求时才 import 渠道模块。
 *
 * 语义：
 * - 启动期不加载渠道代码（渠道模块里的类/工厂、rpc、i18n 都不进内存）；
 * - 设置页仍然能打开：路由在启动时就存在（权限与请求体校验走的是与真实安装完全
 *   相同的 registerManagementRpc 路径），第一次调用触发真实安装，并在**同一次调用
 *   内**把请求交给真实 handler；
 * - 真实安装通过 config.rpcRouteBridge 接管本路由槽，不会重复注册第二条路由；
 * - 安装失败记录带标签的日志并返回可读启动错误，不裸吞。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} options 占位参数
 * @param {string} options.channel 渠道名（表键）
 * @param {object} options.config 渠道配置（权限来源 + 透传给真实安装）
 * @param {object} options.logger 日志器
 * @param {() => Promise<{apply: Function}>} [options.load] 自定义加载器（单测注入）
 * @returns {{ dispose: Function, installed: () => boolean }}
 */
export function installLazyChannelRoute(ctx, {
  channel, config, logger, load,
}) {
  const entry = channels[channel];
  if (!entry) throw new TypeError(`dsh-im has no lazy loader for channel "${channel}"`);
  const loadChannel = load ?? entry.load;
  /** 真实安装设置进来的 handler（占位路由的转发目标） */
  let handler = null;
  /** 进行中的安装（并发首调用只装一次） */
  let installing = null;
  /** 占位路由的 disposer；渠道若自行注册路由则先让位 */
  let disposeRoute = null;
  /** 是否已经尝试过真实安装（成功与否都算，供观测） */
  let installAttempted = false;
  const bridge = {
    /** 渠道安装期调用：接管本路由的请求分发，不再注册第二条路由 */
    setHandler(next) {
      handler = next;
    },
    /** 渠道安装期调用：渠道要自己注册路由，占位路由让位 */
    releaseRoute() {
      if (!disposeRoute) return;
      const disposer = disposeRoute;
      disposeRoute = null;
      disposer();
    },
  };
  const install = () => {
    if (installing) return installing;
    installAttempted = true;
    installing = (async () => {
      const module = await loadChannel();
      try {
        await module.apply(ctx, { ...config, rpcRouteBridge: bridge });
      } catch (error) {
        // 渠道不认桥接（例如被注入 controller 的嵌入式装配）时会自己去注册同一路由，
        // 与占位路由冲突。释放占位路由后重试一次真实安装：本次请求返回可读错误，
        // 后续请求交给渠道自己挂的路由。
        bridge.releaseRoute();
        try {
          await module.apply(ctx, config);
        } catch (retryError) {
          logger.error?.(
            `${LOG_TAG} channel=${channel} action=lazy-install-failed stage=apply `
            + '(按需安装渠道失败，设置页暂时不可用)',
            retryError,
          );
          throw retryError;
        }
        logger.warn?.(
          `${LOG_TAG} channel=${channel} action=lazy-install-fallback reason=channel-owns-route `
          + '(渠道自己注册了管理路由，占位路由已让位；本次请求返回初始化中)',
          error,
        );
      }
    })().finally(() => {
      installing = null;
    });
    return installing;
  };
  const dispatch = async (endpoint, payload, signal) => {
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.', details: {} } };
    }
    if (!handler) {
      try {
        await install();
      } catch (error) {
        return {
          ok: false,
          // 渠道名用目录名（wecom-app 等）喂给公共错误文案，与真实安装路径同口径
          error: publicChannelStartupError(entry.directory, error),
        };
      }
    }
    if (!handler) {
      // 渠道自己接管了路由（或安装没走桥接）：本次请求明确报「初始化中」，
      // 让设置页重试，而不是伪装成功或抛裸错误。
      return {
        ok: false,
        error: {
          code: `${entry.directory}-initializing`,
          message: '该渠道正在初始化，请稍后重试。',
          details: { operation: endpoint },
        },
      };
    }
    return handler(endpoint, payload, signal);
  };
  disposeRoute = registerManagementRpc(ctx, entry.rpc, dispatch, {
    authority: resolveRpcAuthority(config?.rpcAuthority),
  });
  const dispose = () => {
    if (!disposeRoute) return;
    const disposer = disposeRoute;
    disposeRoute = null;
    disposer();
  };
  // 路由的上下文清理由 registerManagementRpc 内部按 ctx 生命周期注册（这里不再重复
  // 注册一次，避免同一个 disposer 被清理两次）；dispose() 只用于「渠道要自己注册
  // 路由」时提前让位。
  return {
    dispose,
    installed: () => installAttempted,
  };
}
