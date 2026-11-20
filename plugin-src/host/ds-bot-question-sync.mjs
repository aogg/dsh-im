/** DS Bot's ask_user ends its turn and stores a card, bypassing user-questions/request.
 * Read that card through DS Bot's route and reuse normal bound-chat question delivery.
 * DS Bot's answer route atomically claims it and queues the follow-up itself. */
export function installDsBotQuestionSync(ctx, deliveryService, { logger = console } = {}) {
  const pending = new Map();
  let closed = false;
  let queue = Promise.resolve();

  const refresh = (sessionId) => {
    queue = queue.then(async () => {
      if (closed) return;
      const sessions = await deliveryService.listDsBotSessions();
      const bound = new Set(sessions.map((entry) => entry.sessionId));
      for (const [id, entry] of pending) if (!bound.has(id)) entry.finish();
      for (const id of bound) {
        if (sessionId && id !== sessionId) continue;
        const question = await deliveryService.dsBot.question(id);
        if (closed) return;
        const previous = pending.get(id);
        if (previous?.id === question?.id) continue;
        previous?.finish();
        if (!question) continue;
        const controller = new AbortController();
        let complete;
        const completion = new Promise((resolve) => { complete = resolve; });
        const entry = { id: question.id, responding: false, finish() {
          if (pending.get(id) === entry) pending.delete(id);
          controller.abort();
          complete();
        } };
        pending.set(id, entry);
        const interaction = {
          kind: 'question', interactionId: `ds-bot-${question.id}`, rpcId: `ds-bot-${question.id}`, sessionId: id,
          payload: { sessionId: id, questions: [question] },
          withdraw: () => entry.finish(),
          respond: async (response) => {
            if (controller.signal.aborted || entry.responding) {
              throw Object.assign(new Error('Question is no longer open'), { code: 'interaction-not-pending' });
            }
            const answer = response?.value?.answer?.answers?.[0];
            if (response?.ok !== true || response.value.sessionId !== id || answer?.id !== question.id) {
              throw new Error('Invalid DS Bot question answer');
            }
            entry.responding = true;
            try {
              await deliveryService.dsBot.answerQuestion(id, question.id, answer);
              entry.finish();
            } catch (error) {
              entry.responding = false;
              if (error?.code === 'interaction-not-pending') entry.finish();
              throw error;
            }
          },
        };
        if (!await deliveryService.presentSessionSyncQuestion(id, interaction, {
          signal: controller.signal, completion,
        })) entry.finish();
      }
    }).catch((error) => logger.warn?.('[dsh-im] DS Bot question sync failed:', error?.code ?? error?.name));
    return queue;
  };
  /**
   * 入口门（O(1)）：进程里一个 ds-bot 绑定都没有时，DS Bot 提问卡不可能存在，
   * `refresh()` 的「13 个适配器 listDsBotBindings + dsBot.status()」整轮扫描
   * 结果必然为空——每个 turn/end 都白跑一次。没有绑定就直接 return。
   *
   * 服务不提供判定（旧接线/测试里的假服务）时放行，保持原有行为。
   */
  const hasBindings = () => {
    if (typeof deliveryService?.hasAnyDsBotBinding !== 'function') return true;
    return deliveryService.hasAnyDsBotBinding() !== false;
  };
  const dispose = ctx.on('session/event', (session, event) => {
    // Turn completion covers desktop, IM, scheduled and automatic Bot turns.
    // A desktop answer also publishes a user message; retire the old IM pending.
    const type = event?.type;
    // 便宜前置（同步、无分配）：只有这两种事件与本功能有关。
    if (type !== 'turn/end' && type !== 'user/message') return;
    const sessionId = session?.id;
    // user/message 只有在「这个会话真有 pending 卡」时才可能让旧卡作废；
    // turn/end 也只在确有 ds-bot 绑定时才值得刷新（没绑定刷新必然什么都不做）。
    if (type === 'user/message') {
      if (!pending.has(sessionId)) return;
    } else if (!hasBindings()) {
      return;
    }
    void refresh(sessionId);
  }, { global: true });
  const close = () => {
    closed = true;
    dispose?.();
    for (const entry of pending.values()) entry.finish();
  };
  ctx.effect?.(() => close, 'dsh-im: DS Bot question sync');
  // Recover an unanswered card after the Host/plugin restarts. 没有 ds-bot 绑定时
  // 不可能有卡片可恢复，这一轮适配器扫描同样跳过。
  const ready = hasBindings() ? refresh() : Promise.resolve();
  return { ready, refresh, close };
}
