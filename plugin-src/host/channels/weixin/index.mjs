import { createWeixinRpcHandler, installWeixinRpc, WEIXIN_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel, lazyProduction } from '../shared/startup.mjs';
import { publicChannelStartupError } from '../shared/startup-error.mjs';
import { createWeixinDiagnostics } from '../../../../src/channels/weixin/connection-error.mjs';

export const name = 'dsh-weixin-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

export async function apply(ctx, config = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-weixin') : (ctx.logger ?? console);
  const diagnostics = createWeixinDiagnostics({ logger });
  const rpcOptions = { ...config.rpcOptions, logger, diagnostics };
  if (config?.controller) {
    return installWeixinRpc(ctx, config.controller, rpcOptions, config.rpcAuthority);
  }

  return installProductionChannel(ctx, config, {
    channel: 'weixin',
    rpcChannel: WEIXIN_RPC_CHANNEL,
    createProduction: () => lazyProduction(() => import('./production.mjs'), ctx, config, { ...config.internals, diagnostics }),
    createHandler: controller => createWeixinRpcHandler(controller, rpcOptions),
    reportStartupError: (error, warning) => diagnostics.report(error, {
      operation: 'startup', stage: warning ? 'connection.stop' : 'startup.load', warning,
      code: publicChannelStartupError('weixin', error).code,
    }).publicError,
  });
}

export function createWeixinHostPlugin(config) {
  return Object.freeze({ name, inject, apply: (ctx) => apply(ctx, config) });
}

/**
 * 惰性转发 createProductionController：production 模块（含渠道 SDK）只在真正
 * 需要创建 production 时才加载，不在渠道模块被解析时加载。
 */
export function createProductionController(...args) {
  return lazyProduction(() => import('./production.mjs'), ...args);
}
export {
  WEIXIN_ENDPOINTS,
  WEIXIN_RPC_CHANNEL,
  WEIXIN_RPC_ENDPOINTS,
  createWeixinRpcHandler,
  installWeixinRpc,
} from './rpc.mjs';

// 重型模块的类/工厂**不再从渠道入口再导出**：入口在启动期就会被 import，
// 一句 `export { X } from '../../../../src/...-runtime.mjs'` 会把该 runtime 的整条
// 依赖链（WhatsApp 的 baileys、邮件 imapflow、qqbot/wecom/dingtalk SDK、Matrix olm…）
// 静态拉进启动路径。需要这些类的调用方直接从 src 路径 import（本仓库的测试就是
// 这么做的），或走本文件里 createProductionController 的惰性转发。
