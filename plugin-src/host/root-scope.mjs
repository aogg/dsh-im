/**
 * The application's root Cordis context.
 *
 * `root` used to be an ordinary property of every context. Cordis 4.2 moved it
 * onto the symbol key `Symbol.for('cordis.root')` and made a plain `ctx.root`
 * read throw `cannot get property "root" without inject`, so every caller that
 * treated it as a property now dies at activation time.
 * （对应 DSH 升级指南 v0.2.2-rc.2/cordis-root-and-intercept-metadata：
 *   `ctx[Context.root]` 取代 `ctx.root`；本插件以全局符号读取，避免 import。）
 *
 * The symbol read is legal on both versions: both cordis builds treat symbol
 * properties as special (`isSpecialProperty`) so the proxy never throws on
 * them. Cordis 4.1 (DSH 0.2.2) still answers the plain property and leaves the
 * symbol unset; cordis 4.2 (DSH 0.3) answers the symbol and hides the
 * property. Reading the property stays as a fallback for hosts that predate
 * the symbol.
 *
 * 参考实现：上游 @xmanrui/dsh-im 5.14.0 的 plugin-src/host/root-scope.mjs
 * （按任务书 §1.4 移植其 0.3 适配点，未整包替换）。
 */
const ROOT_SYMBOL = Symbol.for('cordis.root');

/**
 * Resolve the root context of `ctx`, falling back to `ctx` itself.
 * @param ctx - any Cordis context, possibly undefined.
 * @returns the root context, or `ctx` when no root can be read.
 */
export function rootScope(ctx) {
  try {
    const root = ctx?.[ROOT_SYMBOL];
    if (root) return root;
  } catch {
    // A context that refuses symbol reads still accepts the property below.
  }
  try {
    return ctx?.root ?? ctx;
  } catch {
    return ctx;
  }
}
