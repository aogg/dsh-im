import { modernHarnessApi } from './modern-harness-api.mjs';
import { rootScope } from './root-scope.mjs';

/** Connect to this Host directly unless an external Harness URL was configured. */
export function harnessConnection(ctx, config = {}, { competitiveApprovals = false } = {}) {
  if (config.harnessBaseUrl !== undefined) {
    return { baseUrl: new URL(config.harnessBaseUrl) };
  }
  const apiProxy = modernHarnessApi(ctx, { deliveryService: config.deliveryService });
  return {
    apiProxy,
    competitiveApprovals,
    // Cordis child contexts share one root; different Hosts must not share
    // ownership of pending questions and approvals.
    // rootScope：cordis 4.2（DSH 0.3）起根挂在 Symbol.for('cordis.root')，
    // 直接读 ctx.root 会抛 without-inject。
    interactionScope: rootScope(ctx),
  };
}
