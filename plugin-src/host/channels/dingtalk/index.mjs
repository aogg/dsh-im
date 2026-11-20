import { createDingtalkRpcHandler, installDingtalkRpc, DINGTALK_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel, lazyProduction } from '../shared/startup.mjs';

export const name = 'dsh-dingtalk-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

export async function apply(ctx, config = {}) {
  if (config?.controller) {
    return installDingtalkRpc(ctx, config.controller, config.rpcOptions, config.rpcAuthority);
  }

  return installProductionChannel(ctx, config, {
    channel: 'dingtalk',
    rpcChannel: DINGTALK_RPC_CHANNEL,
    createProduction: () => lazyProduction(() => import('./production.mjs'), ctx, config, config.internals),
    createHandler: controller => createDingtalkRpcHandler(controller, config.rpcOptions),
  });
}

export function createDingtalkHostPlugin(config) {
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
  DINGTALK_ENDPOINTS,
  DINGTALK_RPC_CHANNEL,
  DINGTALK_RPC_ENDPOINTS,
  createDingtalkRpcHandler,
  installDingtalkRpc,
} from './rpc.mjs';

// 重型模块的类/工厂**不再从渠道入口再导出**：入口在启动期就会被 import，
// 一句 `export { X } from '../../../../src/...-runtime.mjs'` 会把该 runtime 的整条
// 依赖链（WhatsApp 的 baileys、邮件 imapflow、qqbot/wecom/dingtalk SDK、Matrix olm…）
// 静态拉进启动路径。需要这些类的调用方直接从 src 路径 import（本仓库的测试就是
// 这么做的），或走本文件里 createProductionController 的惰性转发。
