import { createProvisioningBackedController } from './controller.mjs';
import { createFeishuRpcHandler, installFeishuRpc, FEISHU_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel, lazyProduction } from '../shared/startup.mjs';

export const name = 'dsh-feishu-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

function controllerFrom(ctx, config) {
  if (config?.controller) return config.controller;
  if (typeof config?.createController === 'function') return config.createController();
  if (typeof config?.createProvisioningManager === 'function') {
    return createProvisioningBackedController(config);
  }
  // Cordis deliberately throws when a plugin reads an undeclared service,
  // even through optional chaining. Production uses the explicit services in
  // `inject`; test/programmatic controllers must therefore come from config.
  return undefined;
}

/**
 * Cordis/DSH Host plugin entry.  Production composition may supply an owned
 * controller service; tests and embedded distributions may inject one through
 * config without changing the Connection RPC boundary.
 */
export async function apply(ctx, config = {}) {
  const controller = controllerFrom(ctx, config);
  if (controller) {
    return installFeishuRpc(ctx, controller, config.rpcOptions, config.rpcAuthority);
  }

  return installProductionChannel(ctx, config, {
    channel: 'feishu',
    rpcChannel: FEISHU_RPC_CHANNEL,
    createProduction: () => lazyProduction(() => import('./production.mjs'), ctx, config, config.internals),
    createHandler: controller => createFeishuRpcHandler(controller, config.rpcOptions),
  });
}

/** Create a programmatic plugin module with dependencies closed over. */
export function createFeishuHostPlugin(config) {
  return Object.freeze({
    name,
    inject,
    apply: (ctx) => apply(ctx, config),
  });
}

export {
  ProvisioningBackedController,
  createProvisioningBackedController,
} from './controller.mjs';
/**
 * 惰性转发 createProductionController：production 模块（含渠道 SDK）只在真正
 * 需要创建 production 时才加载，不在渠道模块被解析时加载。
 */
export function createProductionController(...args) {
  return lazyProduction(() => import('./production.mjs'), ...args);
}
export {
  FEISHU_APP_ID_REF,
  FEISHU_APP_SECRET_REF,
  createDshCredentialStore,
} from './credential-store.mjs';
export {
  FEISHU_ENDPOINTS,
  FEISHU_MULTI_ENDPOINTS,
  FEISHU_RPC_CHANNEL,
  FEISHU_RPC_ENDPOINTS,
  createFeishuRpcHandler,
  installFeishuRpc,
  toPublicFeishuStatus,
} from './rpc.mjs';

// 重型模块的类/工厂**不再从渠道入口再导出**：入口在启动期就会被 import，
// 一句 `export { X } from '../../../../src/...-runtime.mjs'` 会把该 runtime 的整条
// 依赖链（WhatsApp 的 baileys、邮件 imapflow、qqbot/wecom/dingtalk SDK、Matrix olm…）
// 静态拉进启动路径。需要这些类的调用方直接从 src 路径 import（本仓库的测试就是
// 这么做的），或走本文件里 createProductionController 的惰性转发。
