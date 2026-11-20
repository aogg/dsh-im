import { createEmailRpcHandler, installEmailRpc, EMAIL_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel, lazyProduction } from '../shared/startup.mjs';
import { emailChannelGate } from './availability.mjs';

export const name = 'dsh-im-email-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

/**
 * Cordis/DSH Host plugin entry. The management RPC is mounted before the
 * fallible production initialization so the channel's settings page stays
 * reachable (and can report why the mailbox failed) even when startup throws.
 * Tests and embedded distributions may inject a controller through config.
 *
 * While `EMAIL_CHANNEL_ENABLED` is off this mounts the management RPC only and
 * returns: no mailbox runtime is started and no configured mailbox is restored,
 * so a machine that already holds mailboxes sends no network request for them.
 * Nothing is deleted — reopening the switch restores every mailbox untouched.
 */
export async function apply(ctx, config = {}) {
  if (config?.controller) {
    return installEmailRpc(ctx, config.controller, config.rpcAuthority);
  }
  const closed = emailChannelGate(config);
  if (closed) return installEmailRpc(ctx, { disabled: () => closed }, config.rpcAuthority);
  return installProductionChannel(ctx, config, {
    channel: 'email',
    rpcChannel: EMAIL_RPC_CHANNEL,
    createProduction: () => lazyProduction(() => import('./production.mjs'), ctx, config, config.internals ?? {}),
    createHandler: controller => createEmailRpcHandler(controller),
  });
}

/**
 * 惰性转发 createProductionController：production 模块（含渠道 SDK）只在真正
 * 需要创建 production 时才加载，不在渠道模块被解析时加载。
 */
export function createProductionController(...args) {
  return lazyProduction(() => import('./production.mjs'), ...args);
}
export { EMAIL_ENDPOINTS, EMAIL_RPC_CHANNEL, EMAIL_RPC_ENDPOINTS,
  createEmailRpcHandler, installEmailRpc } from './rpc.mjs';
