import {
  createIMessageRpcHandler,
  installIMessageRpc,
  IMESSAGE_RPC_CHANNEL,
} from './rpc.mjs';
import { installProductionChannel, lazyProduction } from '../shared/startup.mjs';

export const name = 'dsh-im-imessage-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

/**
 * Cordis/DSH Host plugin entry. 与其它渠道走同一条安装路径：先挂管理 RPC，
 * 再按配置决定是否创建 production，因此未配置机器人时不加载渠道模块与 SDK。
 */
export async function apply(ctx, config = {}) {
  if (config?.controller) return installIMessageRpc(ctx, config.controller, config.rpcAuthority);
  return installProductionChannel(ctx, config, {
    channel: 'imessage',
    rpcChannel: IMESSAGE_RPC_CHANNEL,
    createProduction: () => lazyProduction(() => import('./production.mjs'), ctx, config, config.internals ?? {}),
    createHandler: controller => createIMessageRpcHandler(controller),
  });
}

/**
 * 惰性转发 createProductionController：production 模块（含渠道 SDK）只在真正
 * 需要创建 production 时才加载，不在渠道模块被解析时加载。
 */
export function createProductionController(...args) {
  return lazyProduction(() => import('./production.mjs'), ...args);
}
export { IMESSAGE_ENDPOINTS, IMESSAGE_RPC_CHANNEL, IMESSAGE_RPC_ENDPOINTS,
  createIMessageRpcHandler, installIMessageRpc } from './rpc.mjs';
