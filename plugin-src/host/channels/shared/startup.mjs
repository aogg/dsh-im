import { registerManagementRpc } from '../../../management-rpc.mjs';
import { onImHostLanguageChange } from '../../../../src/channels/shared/i18n.mjs';
import { resolveRpcAuthority } from '../../rpc-authority.mjs';
import { publicChannelInitializing, publicChannelStartupError } from './startup-error.mjs';
import { createConnectionDiagnostics, diagnosticRpcResult } from '../../../../src/channels/shared/connection-error.mjs';
import { probeChannelStartup } from './channel-startup-probe.mjs';
import { BOT_ENABLED_ENDPOINT, validBotEnabledPayload } from '../../../../src/channels/shared/bot-enabled.mjs';

/**
 * 惰性创建 production：先动态 import 渠道的 production 模块，再调用它的
 * createProductionController。渠道模块被解析时不加载任何渠道 SDK。
 * @param {() => Promise<{createProductionController: Function}>} loader 动态 import
 * @param {...unknown} args 透传给渠道 createProductionController 的参数
 * @returns {Promise<object>} production
 */
export async function lazyProduction(loader, ...args) {
  const module = await loader();
  return module.createProductionController(...args);
}

/** 启动探测日志标签（按需启动路径用）。 */
const LOG_TAG = '[dsh-im][channel-startup]';

/**
 * Keep a channel's platform-side command menu in the current host message
 * language. Menus are registered with the platform when a bot connects, so a
 * later language change has to re-send them; channels that publish no menu
 * expose no refresh hook and are left alone.
 */
function followHostLanguage(ctx, channel, controller, logger) {
  if (typeof controller?.refreshCommandMenus !== 'function') return;
  const unsubscribe = onImHostLanguageChange(() => {
    // Never run a slow or failing platform call inside the language switch:
    // subscribers are synchronous and must not delay or break one another.
    void Promise.resolve()
      .then(() => controller.refreshCommandMenus())
      .catch((error) => logger.warn?.(
        `[dsh-im] failed to re-send the ${channel} command menu after a language change`,
        error,
      ));
  });
  ctx.effect(() => unsubscribe, `dsh-im: follow the host language for ${channel} command menus`);
}

/**
 * Mount the native management RPC before any fallible production initialization.
 *
 * 按需启动（config.onDemandStartup === true，宿主装配时默认开启）：
 * - 先探测配置：配置过机器人的渠道照旧在启动时创建 production；
 * - 没配置过的渠道只挂管理 RPC，不加载渠道 SDK、不连平台、不起定时器；
 * - 之后任意一次管理 RPC 调用（设置页读状态、加机器人等）会在同一次调用内
 *   惰性 ensureProduction，因此设置界面仍然可用。
 * 非按需模式（旧语义，测试与嵌入式装配在用）：无条件创建 production。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} config 渠道配置
 * @param {object} options 渠道定义
 * @param {string} options.channel 渠道名（日志/错误码用）
 * @param {string} options.rpcChannel 管理 RPC 路由
 * @param {() => Promise<object>} options.createProduction 创建 production（内部惰性 import 重型模块）
 * @param {(controller: object) => Function} options.createHandler 用 controller 造 RPC handler
 * @param {(error: Error, warning: boolean) => object} [options.reportStartupError] 渠道自定义启动错误上报
 * @param {() => Promise<{configured: boolean}>} [options.shouldStart] 自定义「是否启动」判断（缺省读配置探测）
 * @returns {Promise<Function>} 卸载管理 RPC 的函数
 */
export async function installProductionChannel(ctx, config, {
  channel, rpcChannel, createProduction, createHandler, reportStartupError, shouldStart,
}) {
  let startupError = publicChannelInitializing(channel);
  let handler = async () => ({ ok: false, error: startupError });
  const logger = typeof ctx.logger === 'function' ? ctx.logger(`dsh-im:${channel}`) : (ctx.logger ?? console);
  const diagnostics = createConnectionDiagnostics({ channel, logger });
  // 是否启用按需启动：只在宿主装配显式开启时生效，渠道单测保持旧语义。
  const onDemand = config?.onDemandStartup === true;
  let production;
  let unregisterDelivery;
  let closing;
  /** production 与 handler 是否已就绪 */
  let started = false;
  /** 是否已尝试过初始化（失败后不反复重试，与旧启动语义一致） */
  let startAttempted = false;
  /** 进行中的初始化（并发 RPC 复用同一次） */
  let starting;
  const closeProduction = () => (closing ??= (async () => {
    try {
      await unregisterDelivery?.();
    } finally {
      await production?.close();
    }
  })());
  /** 首次需要时创建 production 并切到真实 handler；失败记录启动错误，不再重试 */
  const ensureProduction = async () => {
    // 已就绪、已尝试过、或上下文已经在清理：都不再创建（避免关闭后复活连接）。
    if (started || startAttempted || closing) return;
    if (!starting) {
      startAttempted = true;
      starting = (async () => {
        try {
          production = await createProduction();
          // 上下文在创建期间开始清理：迟到的 production 必须立刻关掉，不留僵尸连接。
          if (closing) {
            try {
              await production.close();
            } catch (error) {
              diagnostics.report(error, { operation: 'startup', stage: 'connection.stop', warning: true });
            }
            return;
          }
          unregisterDelivery = config.deliveryService && production.deliveryAdapter
            ? config.deliveryService.registerAdapter(production.deliveryAdapter) : undefined;
          // createHandler 允许返回 Promise（await 非 Promise 也安全）：给「渠道在
          // handler 工厂里懒 import 自己的 rpc 模块」留出口子，当前 14 个渠道都不需要。
          const readyHandler = await createHandler(production.controller);
          followHostLanguage(ctx, channel, production.controller, logger);
          handler = readyHandler;
          started = true;
        } catch (error) {
          startupError = reportStartupError
            ? reportStartupError(error, false)
            : diagnostics.report(error, { operation: 'startup', stage: 'startup.load', publicError: publicChannelStartupError(channel, error) }).publicError;
          try {
            await closeProduction();
          } catch (cleanupError) {
            if (reportStartupError) reportStartupError(cleanupError, true);
            else diagnostics.report(cleanupError, { operation: 'startup', stage: 'connection.stop', warning: true });
          }
        }
      })();
    }
    await starting;
  };
  const dispatch = async (endpoint, payload, signal) => {
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.', details: {} } };
    }
    try {
      // 按需启动：未配置渠道的第一个管理请求（设置页读状态、加机器人等）在同一次
      // 调用内完成初始化，因此 RPC 始终可用，只是不提前加载渠道 SDK。
      if (!started && !startAttempted) await ensureProduction();
      // 单机器人启停走统一入口：13 个渠道共用一份实现，避免每个渠道的 RPC
      // handler 各写一遍校验与状态投影。返回渠道自己的 connection.status 投影，
      // 界面拿到返回值即可立即渲染，不需要轮询确认。
      if (endpoint === BOT_ENABLED_ENDPOINT) {
        if (!validBotEnabledPayload(payload)) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'bot.enabled.set requires a botId and a boolean enabled.' },
          };
        }
        if (typeof production?.controller?.setBotEnabled !== 'function') {
          return {
            ok: false,
            error: { code: 'unsupported', message: `${channel} does not support per-bot enable/disable.` },
          };
        }
        await production.controller.setBotEnabled(payload.botId, payload.enabled);
        if (signal?.aborted) {
          return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } };
        }
        return await handler('connection.status', {}, signal);
      }
      return await handler(endpoint, payload, signal);
    }
    catch (error) {
      // Preserve a final Host diagnostic if an endpoint misses its own catch.
      return diagnosticRpcResult(diagnostics, error, { ok: false, error: { code: `${channel}-operation-failed` } }, { operation: endpoint });
    }
  };
  // 宿主给「未配置渠道」挂过占位管理路由时，这里接管那条路由槽而**不再**注册第二条
  // （Connection 的 exact Fetch 路由重名会直接抛错）。没有桥接时保持旧行为自行注册。
  const routeBridge = config?.rpcRouteBridge;
  let disposeRpc;
  if (typeof routeBridge?.setHandler === 'function') {
    routeBridge.setHandler(dispatch);
    disposeRpc = () => {};
  } else {
    disposeRpc = registerManagementRpc(ctx, rpcChannel, dispatch, {
      authority: resolveRpcAuthority(config.rpcAuthority),
    });
  }
  ctx.effect(() => closeProduction, `dsh-im: close ${channel} connections`);
  if (onDemand) {
    // ////////////////  启动探测  start  ////////////////////////////////////////////////
    // 探测自身失败（例如自定义 shouldStart 抛错）按「未配置」处理并记录：一个渠道的
    // 探测问题不能拦住其它渠道启动；RPC 仍可用，首次请求会再尝试初始化。
    let probe;
    try {
      probe = config?.startupProbe
        ?? (shouldStart ? await shouldStart() : await probeChannelStartup(config, channel, { logger }));
    } catch (error) {
      logger.warn?.(
        `${LOG_TAG} channel=${channel} configured=false botCount=0 disabledCount=0 configPath=- reason=probe-failed `
        + `(渠道 / 未配置 / 启动探测抛错，按未配置处理)`,
        error,
      );
      probe = { configured: false, botCount: 0, disabledCount: 0, reason: 'probe-failed' };
    }
    logger.info?.(
      `${LOG_TAG} channel=${channel} mode=on-demand configured=${probe?.configured === true} `
      + `botCount=${probe?.botCount ?? 0} disabledCount=${probe?.disabledCount ?? 0} `
      + `configPath=${probe?.configPath ?? '-'} reason=${probe?.reason ?? '-'} `
      + '(渠道 / 启动模式 / 是否已配置机器人 / 可建连机器人数 / 已停用机器人数 / 配置文件 / 判定原因)',
    );
    // 全部停用不是「没配置」：照旧创建 production，控制器不建任何连接，
    // 界面即时可读，重新启用不依赖懒加载。
    if (probe?.configured === true && (probe?.botCount ?? 0) === 0) {
      logger.info?.(
        `${LOG_TAG} channel=${channel} action=start-production-all-disabled `
        + `disabledCount=${probe?.disabledCount ?? 0} (渠道 / 全部机器人已停用 / 仍创建 production)`,
      );
    }
    if (probe?.configured !== true) {
      logger.info?.(
        `${LOG_TAG} channel=${channel} action=skip-production `
        + '(跳过创建渠道 production：管理 RPC 可用，首次请求时再懒初始化)',
      );
      return disposeRpc;
    }
    // ////////////////  启动探测  end ////////////////////////////////////////////////
  }
  await ensureProduction();
  return disposeRpc;
}
