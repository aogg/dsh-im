// queue-notice.mjs — the shared receipt for a message that had to queue.
//
// One queued message is presented the same way everywhere:
//   · card-capable channels (Feishu, Telegram) send a card with two buttons;
//   · every other channel sends the same fields as text plus the command hint.
//
// The card's two buttons are the only actions:
//   · steer      — inject this message into the running turn (steerMessage)
//   · run        — stop the running turn, then let this message run (only when
//                  it is at the head of the FIFO; see docs/方案/...).
//
// Concurrency safety is shared, not re-implemented per channel:
//   1. `ActionCardRegistry.claim()` synchronously claims the first press;
//   2. the entry's beginSteer/endSteer handshake makes the queued chain wait;
//   3. every refusal (expired, superseded, already running, waiting for an
//      answer/approval) has an explicit text; nothing silently degrades.

import {
  ACTION_CARD_STATUS,
  actionCardStateText,
  createCallbackNamespace,
} from './action-card.mjs';
import { t } from './i18n.mjs';

/** Versioned, 64-byte-safe callback namespace for queue receipts. */
export const QUEUE_CARD_CALLBACK_NAMESPACE = createCallbackNamespace('qm1');

export const QUEUE_CARD_ACTIONS = Object.freeze({
  STEER: 'steer',
  RUN: 'run',
});

/** The rendered state names, beyond the button identities. */
export const QUEUE_NOTICE_STATUS = Object.freeze({
  STEERED: 'steered',
  RUNNING: 'running',
  STOPPED_RUN: 'stopped-run',
  QUEUED_SOON: 'queued-soon',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
});

/** Encode one button value: `qm1|<nonce>|<action>`. */
export function encodeQueueCardAction(nonce, action) {
  return QUEUE_CARD_CALLBACK_NAMESPACE.encode({ nonce, action });
}

/** Parse a press from either a raw string or a `{ action }` callback value. */
export function parseQueueCardPress(value) {
  const data = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && typeof value.action === 'string' ? value.action : null);
  if (!data) return null;
  const parsed = QUEUE_CARD_CALLBACK_NAMESPACE.parse(data);
  return parsed ? { ...parsed, data } : null;
}

/** The two buttons, in render order, with their platform-neutral semantics. */
export function queueCardButtonSpecs() {
  return [
    { action: QUEUE_CARD_ACTIONS.STEER, label: t('插话发送'), style: 'primary' },
    { action: QUEUE_CARD_ACTIONS.RUN, label: t('停止当前并立即运行'), style: 'danger' },
  ];
}

function shortenedSessionId(sessionId) {
  const value = typeof sessionId === 'string' ? sessionId : '';
  if (!value) return '';
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** Local wall-clock time of the moment the message had to wait. */
export function formatQueueTime(timestamp) {
  if (!Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Human-elapsed duration for the task that is currently running. */
export function formatQueueElapsed(since, now = Date.now()) {
  if (!Number.isFinite(since)) return '';
  const totalSeconds = Math.max(0, Math.floor((now - since) / 1000));
  if (totalSeconds < 60) return t('{seconds} 秒', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return t('{minutes} 分 {seconds} 秒', { minutes, seconds });
  return t('{hours} 小时 {minutes} 分', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/**
 * The receipt fields. Everything except position/total/preview is optional: a
 * field the channel cannot read is simply omitted, never guessed.
 */
export function queueNoticeFields({
  position, total, preview, botName = null, workspace = null, queuedAt = null,
  sessionId = null, taskLabel = null, runningSince = null,
}) {
  const label = typeof taskLabel === 'string' && taskLabel
    ? taskLabel
    : shortenedSessionId(sessionId);
  return {
    position: Number.isFinite(position) && position > 0 ? position : 1,
    total: Number.isFinite(total) && total > 0 ? total : 1,
    preview: typeof preview === 'string' ? preview : '',
    botName: typeof botName === 'string' && botName ? botName : null,
    workspace: typeof workspace === 'string' && workspace ? workspace : null,
    queuedAt: Number.isFinite(queuedAt) ? queuedAt : null,
    task: label
      ? { label, since: Number.isFinite(runningSince) ? runningSince : null }
      : null,
  };
}

function queueNoticeLines(fields) {
  const lines = [t('消息已排队')];
  lines.push(t('本话题排队：第 {position} 条 / 共 {total} 条', {
    position: fields.position,
    total: fields.total,
  }));
  if (fields.task) {
    lines.push(fields.task.since === null
      ? t('当前任务：{task}', { task: fields.task.label })
      : t('当前任务：{task}（已运行 {elapsed}）', {
        task: fields.task.label,
        elapsed: formatQueueElapsed(fields.task.since),
      }));
  }
  if (fields.preview) lines.push(t('消息预览：{preview}', { preview: fields.preview }));
  if (fields.botName) lines.push(t('机器人：{name}', { name: fields.botName }));
  if (fields.workspace) lines.push(t('工作区：{path}', { path: fields.workspace }));
  if (fields.queuedAt !== null) {
    lines.push(t('排队时间：{time}', { time: formatQueueTime(fields.queuedAt) }));
  }
  return lines;
}

/** Card body: the same fields, no command hint (the card carries buttons). */
export function queueCardText(fields) {
  return queueNoticeLines(fields).join('\n');
}

/** Text-only fallback: the same fields plus how to steer/stop by command. */
export function queueTextNotice(fields) {
  return [
    ...queueNoticeLines(fields),
    '',
    t('发送 /steer 内容 可插话；发送 /stop 可停止当前任务。'),
  ].join('\n');
}

/** The state text of one status transition, used for the edited card body. */
export function queueNoticeStatusText(status, fields = null) {
  switch (status) {
    case QUEUE_NOTICE_STATUS.STEERED:
      return [t('已插话发送'), '', t('这条排队消息已作为补充指令注入当前运行回合。')].join('\n');
    case QUEUE_NOTICE_STATUS.RUNNING:
      return [t('排队消息已开始执行'), '', t('这条排队消息已开始执行，本轮回复会出现在当前对话中。')].join('\n');
    case QUEUE_NOTICE_STATUS.STOPPED_RUN:
      return t('已停止当前任务，本条已开始执行');
    case QUEUE_NOTICE_STATUS.QUEUED_SOON:
      return [t('任务已结束，本条会按排队顺序开始执行。'), '',
        t('这条排队消息仍在队列中，轮到它时会自动开始。')].join('\n');
    case QUEUE_NOTICE_STATUS.CANCELLED:
      return t('排队消息已取消');
    case QUEUE_NOTICE_STATUS.EXPIRED:
      return t('排队消息已过期');
    default:
      if (fields) return queueCardText(fields);
      return t('排队消息状态已变化。');
  }
}

/** The notice for a card press whose claim was refused by the shared registry. */
export function queueCardClaimNotice(status) {
  return actionCardStateText(status);
}

// Plain status strings (the values of queue-registry's QUEUE_ENTRY_STATUS);
// spelled locally so this module stays free of a runtime import cycle.
const QUEUE_ENTRY_STATUS_STEERED = 'steered';
const QUEUE_ENTRY_STATUS_CANCELLED = 'cancelled';
const QUEUE_ENTRY_STATUS_EXPIRED = 'expired';
const QUEUE_ENTRY_STATUS_RUNNING = 'running';
const QUEUE_ENTRY_STATUS_STEERING = 'steering';

function isTerminalStatus(status) {
  return status === QUEUE_ENTRY_STATUS_STEERED
    || status === QUEUE_ENTRY_STATUS_CANCELLED
    || status === QUEUE_ENTRY_STATUS_EXPIRED;
}

/**
 * Apply one card edit; on failure fall back to a plain status message so an
 * update is never silently lost. Returns whether the card itself was updated.
 */
export async function updateQueueCard({
  text, editCard, notify, logger = console, retireKeyboard = true,
}) {
  try {
    const updated = await editCard({ text, retireKeyboard });
    if (updated) return true;
    logger.warn?.('[dsh-im] queue card update was refused; falling back to a text status message');
  } catch (error) {
    logger.warn?.('[dsh-im] queue card update failed; falling back to a text status message:', error?.message ?? error);
  }
  try {
    await notify(text);
  } catch (error) {
    logger.error?.('[dsh-im] queue status text fallback could not be delivered:', error?.message ?? error);
  }
  return false;
}

/**
 * The channel-agnostic press pipeline.
 *
 * The caller supplies platform primitives and synchronous state readers; this
 * function owns the claim-first ordering, the refusal texts and the
 * steer/run handshakes. It is `async`, but the registry claim happens before
 * the first `await`, so two taps can never both win.
 */
export async function handleQueueCardPress({
  registry,
  routes,
  press,
  access = null,
  pendingInteraction = false,
  isQueueHead = () => true,
  steer,
  stop,
  editCard,
  notify,
  logger = console,
}) {
  const nonce = press?.nonce;
  const route = nonce ? routes.get(nonce) ?? null : null;
  const entry = route?.entry ?? null;
  const claim = registry.claim(nonce);
  if (claim.status !== ACTION_CARD_STATUS.ACTIVE) {
    await notify(queueCardClaimNotice(claim.status));
    return { handled: true, outcome: 'claimed', status: claim.status };
  }
  const releaseClaim = () => registry.releaseClaim(nonce);
  const settleClaim = (status) => registry.settle(nonce, status);

  if (access && access.allowed === false) {
    releaseClaim();
    await notify(t('你没有权限操作这条排队消息。'));
    return { handled: true, outcome: 'denied' };
  }
  if (!entry) {
    settleClaim(ACTION_CARD_STATUS.STALE);
    // 排队条目在内存（queue-registry）：机器人重启即丢失。诚实告知「内容已丢、
    // 需重新发送」，不假装消息还在别处（排队条目跨重启持久化+恢复执行暂不做：
    // 隔夜排队自动执行有风险，产品决策未定）。
    await notify(t('机器人重启后这条排队消息已丢失，请重新发送。'));
    return { handled: true, outcome: 'missing' };
  }
  if (isTerminalStatus(entry.status)) {
    settleClaim(ACTION_CARD_STATUS.RESOLVED);
    await updateQueueCard({
      text: queueNoticeStatusText(entry.status),
      editCard,
      notify,
      logger,
    });
    return { handled: true, outcome: 'terminal', status: entry.status };
  }
  if (entry.status === QUEUE_ENTRY_STATUS_RUNNING) {
    settleClaim(ACTION_CARD_STATUS.RESOLVED);
    await updateQueueCard({
      text: t('这条排队消息已开始执行，无法再插话。'),
      editCard,
      notify,
      logger,
    });
    return { handled: true, outcome: 'running' };
  }
  if (entry.status === QUEUE_ENTRY_STATUS_STEERING) {
    releaseClaim();
    await notify(t('这条排队消息已在处理中，请稍候。'));
    return { handled: true, outcome: 'busy' };
  }
  if (pendingInteraction) {
    releaseClaim();
    await notify(t('当前任务正在等待你的回答或审批，请先处理后再操作。'));
    return { handled: true, outcome: 'interaction-pending' };
  }

  if (press.action === QUEUE_CARD_ACTIONS.STEER) {
    if (!entry.beginSteer()) {
      releaseClaim();
      await notify(t('这条排队消息已在处理中，请稍候。'));
      return { handled: true, outcome: 'busy' };
    }
    let steered = false;
    try {
      steered = await steer({ entry });
    } catch (error) {
      entry.endSteer(false);
      releaseClaim();
      logger.error?.('[dsh-im] failed to steer a queued message:', error?.message ?? error);
      await notify(t('插话失败，本条会继续排队；请稍后重试。'));
      return { handled: true, outcome: 'error', error };
    }
    if (steered) {
      entry.endSteer(true);
      settleClaim(ACTION_CARD_STATUS.RESOLVED);
      // entry.endSteer(true) emits the 'steered' transition; the presenter
      // edits the card (or sends the fallback text) from that listener.
      return { handled: true, outcome: 'steered' };
    }
    entry.endSteer(false);
    settleClaim(ACTION_CARD_STATUS.RESOLVED);
    await updateQueueCard({
      text: queueNoticeStatusText(QUEUE_NOTICE_STATUS.QUEUED_SOON),
      editCard,
      notify,
      logger,
    });
    return { handled: true, outcome: 'steer-declined' };
  }

  if (press.action === QUEUE_CARD_ACTIONS.RUN) {
    if (!isQueueHead()) {
      releaseClaim();
      await notify(t('本条前面还有 {count} 条排队消息，暂时无法直接运行；请先处理前序消息。', {
        count: Math.max(0, entry.position - 1),
      }));
      return { handled: true, outcome: 'not-head' };
    }
    // Mark before stopping: the turn may end and this message start before
    // the stop() promise resolves, and the card must keep the receipt that
    // the button promised rather than being overwritten by "started".
    entry.markRunRequested();
    let stopped = false;
    try {
      stopped = await stop({ entry });
    } catch (error) {
      releaseClaim();
      logger.error?.('[dsh-im] failed to stop the running turn for a queued message:', error?.message ?? error);
      await notify(t('无法停止当前任务，本条仍在排队；请稍后重试。'));
      return { handled: true, outcome: 'error', error };
    }
    if (!stopped) {
      settleClaim(ACTION_CARD_STATUS.RESOLVED);
      await updateQueueCard({
        text: t('当前没有正在运行的任务，本条会按排队顺序开始执行。'),
        editCard,
        notify,
        logger,
      });
      return { handled: true, outcome: 'no-active-turn' };
    }
    settleClaim(ACTION_CARD_STATUS.RESOLVED);
    await updateQueueCard({
      text: queueNoticeStatusText(QUEUE_NOTICE_STATUS.STOPPED_RUN),
      editCard,
      notify,
      logger,
    });
    return { handled: true, outcome: 'stopped-and-running' };
  }

  releaseClaim();
  await notify(t('这条排队消息的操作无法识别，未执行任何操作。'));
  return { handled: true, outcome: 'unknown-action' };
}
