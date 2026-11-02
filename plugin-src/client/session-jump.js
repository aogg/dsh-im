/**
 * One guarded hop from a bot-session row to the official main view.
 *
 * The DSH client exposes the workspace UI as a service on the plugin context;
 * revealing a Session is the Host's own flow (retain the session, persist the
 * selection, close the side panel) — never a URL rewrite, a custom event or a
 * synthetic click. A missing service or a refused call degrades to an inert
 * row: the panel keeps working, the click is simply dropped.
 */
export function createSessionOpener(ctx) {
  return (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    try {
      const uiWorkspace = typeof ctx?.get === 'function' ? ctx.get('uiWorkspace') : undefined;
      const openSession = uiWorkspace?.openSession;
      if (typeof openSession === 'function') openSession.call(uiWorkspace, sessionId);
    } catch {
      // The Host rejected the reveal or the service shape moved on this DSH
      // build. A failed jump must never surface as a panel error.
    }
  };
}
