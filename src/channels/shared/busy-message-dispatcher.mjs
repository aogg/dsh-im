import { steerMessage } from './control-command.mjs';
import { isSharedLocalCommand } from './command-permission.mjs';
import { QueueEntryRegistry, QUEUE_ENTRY_STATUS } from './queue-registry.mjs';
import { queueNoticeFields, queueTextNotice } from './queue-notice.mjs';
import { evaluateInboundAccess } from './inbound-access.mjs';
import { normalizeBusyMessageMode } from './message-mode.mjs';
import { t } from './i18n.mjs';
import {
  messageFailureDiagnostic, messageFailureText, setLastMessageFailure,
} from './message-failure.mjs';

export function canAutomaticallySteer(policy, conversationType, senderIds) {
  // Legacy bridges have already checked their owner/allowlist at acceptance.
  return !policy || evaluateInboundAccess(policy, {
    conversationType, senderIds, text: '/steer', isCommand: true,
  }).allowed;
}

/** Serialize only routing/submission, leaving the existing task queues intact. */
export class BusyMessageDispatcher {
  #tails = new Map();
  #tasks = new Set();
  #queue = new QueueEntryRegistry();

  dispatch({
    key, messageId, text, commandText = text, eligible, harness, state, status,
    control, signal, enhancement, pendingInteraction, acceptedMessageIds,
    mode = harness.currentBusyMessageMode?.(), onFailure,
    enqueue, isQueued, send, logger = console, onSteered, onError,
    queueContext = null, presentQueueNotice = null,
  }) {
    // Read once, before any await: a settings change cannot reinterpret this input.
    const steer = normalizeBusyMessageMode(mode) === 'steer'
      && (typeof eligible === 'function' ? eligible() : eligible) && Boolean(text?.trim()) && !isSharedLocalCommand(commandText);
    const report = async (error) => {
      onFailure?.(error);
      if (signal?.aborted || error?.code === 'turn-stopped') return;
      if (onError) return onError(error);
      status.lastError = error?.message ?? String(error);
      const failure = setLastMessageFailure(status, error);
      logger.error?.('[dsh-im] failed to route a message:', messageFailureDiagnostic(error, failure));
      await Promise.resolve().then(() => send(messageFailureText(failure))).catch(() => undefined);
    };
    const queue = (alreadyRecorded = false) => {
      const waiting = isQueued();
      // Only a message that really waits becomes a registry entry: the
      // receipt reports this message's own position, and a button press can
      // only act on a message the registry already knows. An immediately
      // dispatched one has no card and must not leave state behind that would
      // make a later poll of the same id look already running.
      let entry = null;
      if (waiting) {
        entry = this.#queue.register({
          key,
          messageId,
          text: typeof text === 'string' ? text : (commandText ?? ''),
          meta: { enhancement, control },
        });
      } else {
        this.#queue.noteRunning(key, Date.now());
      }
      // Reserve FIFO position before sending the optional receipt.
      const completion = entry
        ? enqueue({ alreadyRecorded, queueEntry: entry })
        : enqueue({ alreadyRecorded });
      const receipt = waiting
        ? Promise.resolve()
          .then(() => this.#sendQueueReceipt({
            key, entry, queueContext, presentQueueNotice, state, send, logger,
          }))
          .catch((error) => {
            logger.warn?.('[dsh-im] failed to send a queue receipt:', error?.message ?? error);
          })
        : Promise.resolve();
      return { completion: Promise.all([completion, receipt]).then(([result]) => result) };
    };
    const route = async () => {
      signal?.throwIfAborted();
      if (!steer || pendingInteraction()) return queue();
      if (state.hasSeen(messageId)) return {};
      await state.markSeen(messageId);
      status.messagesReceived = (status.messagesReceived ?? 0) + 1;
      status.lastMessageAt = new Date().toISOString();
      signal?.throwIfAborted();
      let accepted = null;
      const submitted = await steerMessage(text, harness, state, key, {
        signal,
        control,
        enhancement,
        pendingInteraction: pendingInteraction(),
        onAccepted: (info) => { if (info && typeof info === 'object') accepted = info; },
      });
      if (!submitted) return queue(true);
      // Submission is final even if its receipt fails.
      await send(t('已收到插话，已加入当前任务，将在下一步执行。'));
      // The receipt is only fully settled once the running turn consumes this
      // submission, so hand its identity (rpcId) to the channel. A channel that
      // cannot observe events (or a Harness that never reports rpcId) keeps the
      // old behavior and settles immediately.
      await onSteered?.({
        key,
        messageId,
        text,
        sessionId: submitted.sessionId ?? accepted?.sessionId ?? null,
        turn: submitted.turn ?? null,
        rpcId: submitted.rpcId ?? null,
      });
      status.lastError = null;
      return { steered: true };
    };

    const previous = this.#tails.get(key);
    // Preserve synchronous queue reservation for the default/attachment path.
    const routed = !previous && !steer
      ? Promise.resolve(queue())
      : (previous ?? Promise.resolve()).catch(() => undefined).then(route);
    const tail = routed.then(() => undefined, () => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    const task = routed.catch(async (error) => {
      await report(error);
      return {};
    }).then((result) => (result?.steered === true ? { steered: true } : result?.completion))
      .finally(() => {
        acceptedMessageIds.delete(messageId);
        this.#tasks.delete(task);
      });
    this.#tasks.add(task);
    return task;
  }

  /**
   * One receipt per message that actually had to wait: a card on channels with
   * a keyboard, the same fields plus the command hint as text everywhere else.
   * A card that cannot be presented falls back to the text notice, so the user
   * always learns the queue position.
   */
  async #sendQueueReceipt({
    key, entry, queueContext, presentQueueNotice, state, send, logger,
  }) {
    const context = typeof queueContext === 'function' ? queueContext({ key, entry }) : null;
    const sessionId = typeof state?.sessionFor === 'function' ? state.sessionFor(key) : null;
    const runningSince = Number.isFinite(context?.runningSince)
      ? context.runningSince
      : this.#queue.runningSince(key);
    const fields = queueNoticeFields({
      position: this.#queue.position(key, entry.messageId),
      total: this.#queue.total(key),
      preview: entry.preview,
      botName: context?.botName ?? null,
      workspace: context?.workspace ?? null,
      queuedAt: entry.enqueuedAt,
      sessionId,
      taskLabel: context?.taskLabel ?? null,
      runningSince,
    });
    if (typeof presentQueueNotice === 'function') {
      let presented = false;
      try {
        presented = await presentQueueNotice({ entry, fields });
      } catch (error) {
        logger.warn?.(
          '[dsh-im] queue card presentation failed; falling back to the text receipt:',
          error?.message ?? error,
        );
      }
      if (presented) return;
    }
    await send(queueTextNotice(fields));
  }

  async whenIdle() {
    await Promise.allSettled([...this.#tasks]);
  }

  /**
   * Read-only snapshot of the queued-message registry for one conversation,
   * used by /status and the assistant hub's 「📊 状态」. It observes only: no
   * entry is created, reordered or expired, and a conversation nobody queued
   * for returns zero counts (an immediately dispatched message never becomes
   * an entry — see dispatch()).
   */
  queueSnapshot(key) {
    const entries = this.#queue.entriesFor(key);
    const waiting = entries.filter((entry) => entry.isActive);
    const running = entries.find((entry) => entry.status === QUEUE_ENTRY_STATUS.RUNNING) ?? null;
    return {
      queued: waiting.length,
      preview: waiting[0]?.preview ?? null,
      runningPreview: running?.preview ?? null,
      runningSince: this.#queue.runningSince(key),
    };
  }
}
