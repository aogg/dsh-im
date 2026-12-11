import { captureGroupHistory } from '../shared/group-history.mjs';
import { BusyMessageDispatcher, canAutomaticallySteer } from '../shared/busy-message-dispatcher.mjs';
import { isPermissionCommand, runPermissionCommand } from '../shared/permission-command.mjs';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { chunkMarkdownText } from '../shared/markdown-chunks.mjs';
import QRCode from 'qrcode';
import { waitForFeishuOperation } from './feishu-channel.mjs';
import { parseNewCommand, startNewConversation, newConversationPendingInteractionMessage, newConversationWhileBusyNotice } from '../shared/new-command.mjs';
import {
  botNamesFor,
  conversationKey,
  conversationScope,
  conversationScopeOfKey,
  extractInboundMessage,
  extractText,
  isAllowedSender,
  isBotSender,
  isTopicKey,
  managedTopicKey,
  managedTopicRoot,
  splitText,
} from './message-utils.mjs';
import {
  hasInboundImages,
  imagePromptDiagnostic,
  imagePromptUserMessage,
} from '../shared/image-prompt.mjs';
import {
  hasReplyReference,
  promptContentForInboundMessage,
} from '../shared/semantic/reply-reference.mjs';
import {
  hasInboundFiles,
  inboundFileUserMessage,
} from '../shared/inbound-file.mjs';
import {
  harnessAnswerForQuestion,
  harnessQuestionText,
  questionNoticeFieldsText,
  validHarnessQuestion,
} from '../shared/harness-question.mjs';
import { HarnessApprovalQueue } from '../shared/harness-approval.mjs';
import { AssistantTextAccumulator, textFromHarnessContent } from '../shared/harness-client.mjs';
import { registerSessionSyncMirror } from '../shared/session-sync-registry.mjs';
import { extractCompletedTurnAnswer } from '../shared/deferred-delivery.mjs';
import {
  BatchInputManager,
  batchInputBusyMessage,
  batchInputGroupUnsupportedMessage,
  isBatchInputCommand,
} from '../shared/batch-input.mjs';
import { runCompactCommand } from '../shared/compact-command.mjs';
import { isClearCommand, runClearCommand } from '../shared/clear-command.mjs';
import { isHistoryCommand, runHistoryCommand } from '../shared/history-command.mjs';
import {
  isControlCommand,
  runControlCommand,
  steerMessage,
  stopActiveTurnFor,
} from '../shared/control-command.mjs';
import {
  QUEUE_CARD_ACTIONS,
  QUEUE_NOTICE_STATUS,
  encodeQueueCardAction,
  handleQueueCardPress,
  parseQueueCardPress,
  queueCardButtonSpecs,
  queueCardText,
  queueNoticeStatusText,
  updateQueueCard,
} from '../shared/queue-notice.mjs';
import { queueContextFor } from '../shared/queue-registry.mjs';
import {
  FAILURE_CARD_ACTIONS,
  encodeFailureCardAction,
  failureCardActionText,
  failureCardButtonSpecs,
  failureCardClaimNotice,
  failureCardText,
  failureProgressText,
  isActionableFailure,
  parseFailureCardPress,
} from '../shared/failure-card.mjs';
import { rememberConnectionTestTarget } from '../shared/connection-test.mjs';
import {
  isModelCommand,
  runModelCommand,
} from '../shared/model-command.mjs';
import {
  isPresetCommand,
  runPresetCommand,
} from '../shared/preset-command.mjs';
import {
  parseSessionListArgument,
  resolveSessionListWorkspace,
  runWorkspaceCommand,
  workspacePathSnapshot,
  workspaceSwitchNotice,
} from '../shared/workspace-command.mjs';
import { resolveNextMessageModel } from '../shared/next-message-model.mjs';
import { askInWorkspaceSession } from '../shared/workspace-session.mjs';
import { createDeferredDeliveryCoordinator, deferredOutcomeText } from '../shared/deferred-delivery-coordinator.mjs';
import {
  captureContextEnhancement,
  captureContextEnhancementSource,
  enhanceContextContent,
} from '../shared/context-enhancement.mjs';
import { deliverOutboundArtifacts } from '../shared/semantic/artifact-delivery.mjs';
import {
  createDeliveryReceipt,
  providerMessageIdsFor,
} from '../shared/semantic/delivery.mjs';
import {
  channelDeliveryFailure,
  clearLastMessageFailure,
  messageFailureDiagnostic,
  messageFailureText,
  setLastMessageFailure,
} from '../shared/message-failure.mjs';
import { extractConnectionEvidence } from '../shared/connection-error.mjs';
import { beginStatusReaction } from '../shared/status-reaction.mjs';
import { normalizeBusyMessageMode } from '../shared/message-mode.mjs';
import { SteerReceiptTracker } from '../shared/steer-receipts.mjs';
import {
  COMMAND_PERMISSION_DENIED_MESSAGE,
  evaluateInboundAccess,
} from '../shared/inbound-access.mjs';
import {
  ACTION_CARD_STATUS,
  ActionCardRegistry,
} from '../shared/action-card.mjs';
import {
  NOTIFICATION_ACTION_CALLBACK_NAMESPACE,
  evaluateNotificationPressAccess,
  handleNotificationPress,
  parseNotificationActionPress,
} from '../shared/notification-actions.mjs';
import { isSharedLocalCommand } from '../shared/command-permission.mjs';
import {
  MENU_MORE_SENTINELS,
  MENU_PAGE_SIZE,
  NOTICE_CARD_BUDGET_SAFETY_BYTES,
  NOTICE_CARD_MAX_BYTES,
  PRESET_FOLLOW_DEFAULT_SENTINEL,
  REASONING_DEFAULT_SENTINEL,
  RUNNING_SESSION_ROWS,
  STEER_CUSTOM_SENTINEL,
  approvalCard,
  completionCard,
  customSteerCard,
  FEISHU_NOTIFICATION_CARD_MAX_CHARS,
  helpCard,
  menuCard,
  menuHelpText,
  modelCard,
  modelCatalogEntries,
  notificationCard,
  noticeCard,
  noticeCardOverheadBytes,
  presetCard,
  resolveModelWindowOffset,
  answeredQuestionCard,
  questionCard,
  runningSessionsCard,
  sessionListCard,
  splitNoticeBodyMarkdown,
  splitStepStreamCardBlocks,
  statusCard,
  stepStreamCard,
  steerCard,
  watchListCard,
  workspaceListCard,
  stepStatusText,
  validNotice,
} from './feishu-cards.mjs';
import { t } from '../shared/i18n.mjs';
import {
  ASSISTANT_OPTION_ACTION_PREFIX,
  ASSISTANT_OPTION_PICK_ACTION,
} from '../shared/assistant-options.mjs';
import {
  WORKSPACE_SWITCH_OPTION_ACTION_PREFIX,
  filterExcludedWorkspacePaths,
} from '../shared/workspace-switch-options.mjs';
import { buildImPlanningStatus, imPlanningStatusLines } from '../shared/im-status.mjs';
import { MAX_WATCHES_PER_KEY } from './state-store.mjs';
import {
  FEISHU_GROUP_RESPONSE_MODES,
  normalizeFeishuGroupResponseMode,
} from './group-response-mode.mjs';
import {
  FEISHU_STEP_PUSH_MODES,
  normalizeFeishuStepPushMode,
  normalizeFeishuStepCardPanels,
} from './step-push-mode.mjs';
import { FeishuLiveCot } from './live-cot.mjs';

// Lazily evaluated: t() must run after setImHostLanguage, not at import time.
const INTERACTION_RESOLVED_TEXT = () => t('这个问题已在其他客户端处理，无需再次回答。');
const RESOLVED_REPLY_TTL_MS = 30 * 60_000;
/** Managed-topic root candidates expire without a returned thread_id. */
const ROOT_CANDIDATE_TTL_MS = 30 * 60_000;
/** Bound main-feed roots awaiting a topic so silent drops cannot grow them. */
const MAX_ROOT_CANDIDATES = 512;
const MAX_TOPIC_ANCHORS = 4_000;

const MENU_COMMAND = /^\/m(?:enu)?$/i;
const REPAIR_COMMAND_PREFIX = /^\/repair(?:\s|$)/i;
const REPAIR_COMMAND = /^\/repair(?:\s+(qr|status|cancel|verify))?\s*$/i;
const WATCH_COMMAND = /^\/watch(?:\s+([^\s]+))?$/i;
const UNWATCH_COMMAND = /^\/unwatch(?:\s+([^\s]+))?$/i;
const WATCHLIST_COMMAND = /^\/watchlist$/i;
const SESSION_LIST_PREFIX = /^\/(?:sessionlist|sessions)(?:\s|$)/i;
const WORKSPACE_LIST_COMMAND = /^\/(?:workspacelist|workspaces|wsl)(?:\s+all)?$/i;
// After the merge a bare /workspace or /ws opens the same picker card.
const BARE_WORKSPACE_COMMAND = /^\/(?:workspace|ws)$/i;
const NUMBER_REPLY = /^\d{1,2}$/;
/** A displayed menu stays number-tappable for this long. */
const MENU_TTL_MS = 10 * 60_000;
const MAX_TRACKED_MENUS = 50;
/**
 * Workspace-picker snapshots kept per card message id (injected-option presses).
 * Bounded like the menus map; each entry also expires with MENU_TTL_MS.
 */
const MAX_TRACKED_WORKSPACE_PICKERS = 50;
/** Bound callback work per conversation so retries cannot exhaust Host RPCs. */
const MAX_PENDING_CARD_ACTIONS_PER_KEY = 8;
/** Bound actual stop/steer submissions independently from ordinary card UI work. */
const MAX_PENDING_CARD_CONTROLS_PER_KEY = 8;
/** Provider retries may arrive after the original callback has already settled. */
const CARD_ACTION_DEDUPE_TTL_MS = 10 * 60_000;
const MAX_COMPLETED_CARD_ACTIONS = 400;
/** Keep pre-persistence completion arrivals long enough for a new watch to baseline. */
const COMPLETION_OBSERVATION_TTL_MS = 10 * 60_000;
const MAX_OBSERVED_COMPLETION_SESSIONS = 100;
const MAX_OBSERVED_COMPLETIONS_PER_SESSION = 50;
const MAX_OBSERVED_COMPLETIONS = 500;
/** A failure receipt stays actionable for as long as its commands make sense. */
const FAILURE_CARD_ROUTE_TTL_MS = 12 * 60 * 60_000;
const MAX_FAILURE_CARD_ROUTES = 200;
/** A reaction handle for a replayed message: the original already finished. */
const NOOP_REACTION = Object.freeze({
  start() {}, clear() {}, error() {}, success() {}, started: () => false,
});
/** Collapse callback-flood notices instead of amplifying overload into more API calls. */
const CARD_OVERLOAD_NOTICE_COOLDOWN_MS = 5_000;
/** Cards should degrade promptly when one optional Host data source is slow. */
const CARD_DATA_TIMEOUT_MS = 5_000;
/**
 * 助手中心「运行中会话」区块的刷新节奏（事件驱动，没有任何周期定时器）：
 * 会话 turn/start、turn/end 与 mux 重连各投递一次「刷新调度」，由
 * RUNNING_REFRESH_DEBOUNCE_MS 收集窗口把同一批事件合并成一次取数，内容签名
 * 不变就不 patch；卡片 10 分钟没有新的菜单卡刷新/交互、bridge 关停（signal
 * abort）、或连续 3 次 patch 失败时注销该卡，避免长期占着飞书接口。
 */
/**
 * 收集窗口：一个回合会连续冒 turn/start → 多次 tool/call → turn/end，而飞书
 * 同一聊天只有 5 QPS。300ms 足够把同批事件合并成一轮「取数 + patch」，又短到
 * 用户感知不到延迟（远低于一次人工操作的可察觉阈值）。
 */
const RUNNING_REFRESH_DEBOUNCE_MS = 300;
const RUNNING_REFRESH_IDLE_MS = 10 * 60_000;
const RUNNING_REFRESH_MAX_FAILURES = 3;
/**
 * 每聊最多登记 3 张菜单卡：飞书单聊限 5 QPS，一次事件在同一聊最多 3 次 patch，
 * 余量留给正在发送的即时消息；超出时淘汰该聊最久未活动的那张。
 */
const RUNNING_REFRESH_MAX_PER_CHAT = 3;
/** 全局最多登记 200 张菜单卡（与 #cardKeys 同量级），超出淘汰全局最久未活动的。 */
const RUNNING_REFRESH_MAX_TOTAL = 200;
const REPAIR_LINK_WAIT_MS = 15_000;
const REPAIR_POLL_INTERVAL_MS = 1_000;
const REPAIR_AUTHORIZATION_STATES = new Set([
  'starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched',
]);
const REPAIR_ACTIVE_STATES = new Set([...REPAIR_AUTHORIZATION_STATES, 'saving']);
const REPAIR_TERMINAL_STATES = new Set([
  'succeeded', 'expired', 'cancelled', 'error',
]);
const REPAIR_URL_HOSTS = new Set([
  'accounts.feishu.cn',
  'open.feishu.cn',
  'accounts.larksuite.com',
  'open.larksuite.com',
]);

const ARCHIVED_COMMAND = /^\/archived(?:\s+(on|off))?$/i;
/** Matches fast card commands that should not be queued behind a running task. */
const CARD_COMMAND = /^\/(?:m(?:enu)?|new(?:\s+[\s\S]+)?|help|status|compact|clear|(?:sessionlist|sessions)(?:\s|$)|workspacelist|workspaces|wsl|watchlist|archived(?:\s+(on|off))?)$/i;

// ── Step push (分步直推) limits ──────────────────────────────────────────────
/** Feishu allows 5 msg/s per chat; step push stays well below that. */
const STEP_PUSH_MIN_INTERVAL_MS = 250;
/** One turn never pushes more step messages than this (熔断阈值). */
const STEP_PUSH_MAX_MESSAGES_PER_TURN = 200;
/** Excerpt bounds for step push message rendering. */
const STEP_PUSH_SUMMARY_MAX_CHARS = 120;
const STEP_PUSH_ARGUMENTS_MAX_CHARS = 400;
const STEP_PUSH_ERROR_MAX_CHARS = 200;
/** Silence threshold before the thinking status heartbeat appears. */
const STEP_PUSH_HEARTBEAT_AFTER_MS = 20_000;
/** The thinking heartbeat refreshes its elapsed time at this cadence. */
const STEP_PUSH_HEARTBEAT_REFRESH_MS = 30_000;
/** One turn never refreshes the thinking heartbeat more than this. */
const STEP_PUSH_HEARTBEAT_MAX_UPDATES = 30;
/** One pending heartbeat id is retried at most this many times across
 *  recall boundaries before it is abandoned (with a warning). */
const STEP_PUSH_HEARTBEAT_RECALL_ATTEMPTS = 3;
/** One post message carries at most this many UTF-8 bytes after its rich-text
 *  content has been JSON encoded (Feishu caps rich-text requests at 30KB). */
const STEP_PUSH_POST_CHUNK_MAX_BYTES = 24_000;
/** Streaming-card mode coalesces card renders behind one PATCH per interval —
 *  patching the same message is far more rate sensitive than posting. */
const STEP_STREAM_PATCH_MIN_INTERVAL_MS = 1_000;
/** Confirm missed boundaries from history; elapsed time is never completion. */
const MIRROR_CHECK_MS = 30_000;
/** Retire orphan snapshots outside Feishu's message update window. */
const MIRROR_STALE_MS = 14 * 24 * 60 * 60_000;
const MIRROR_RECOVERY_MAX_FAILURES = 20;
/**
 * 事件通知分页卡进程内状态的容量上限与 TTL。条数上限防止超长通知无限堆积，
 * TTL 到期后的翻页点击会得到「已过期」提示而不是静默失败；进程重启后状态
 * 整体消失（内存态），旧卡上的按钮同样按「已过期」处理。
 */
const MAX_NOTICE_CARDS = 64;
const NOTICE_CARD_TTL_MS = 24 * 60 * 60_000;

function mirrorErrorText(error) {
  return [error?.response?.data?.msg, error?.msg, error?.message]
    .filter((value) => typeof value === 'string' && value.trim()).join('; ') || String(error);
}

function isExpiredMirrorError(error) {
  return /Message has expired when updating message|Message can only be updated within fourteen days/i
    .test(mirrorErrorText(error));
}
/** One answer chunk inside the streaming card: small enough that the block
 *  splitter can always distribute blocks across sealed/live cards. */
const STEP_STREAM_ANSWER_CHUNK_MAX_BYTES = 18_000;
/** Panels (tool summary / thinking) shed their oldest lines past this budget
 *  so a single panel can never outgrow the card on its own. */
const STEP_STREAM_PANEL_MAX_BYTES = 12_000;
/** One thinking note is excerpted to this many characters inside its panel. */
const STEP_STREAM_NOTE_MAX_CHARS = 500;

/** Split one markdown answer into post-sized chunks at paragraph bounds,
 *  budgeted by the encoded rich-text content rather than the source string.
 *  This accounts for both CJK bytes and JSON escape expansion. */
function splitStepPostMarkdown(text, limit = STEP_PUSH_POST_CHUNK_MAX_BYTES) {
  const source = String(text ?? '');
  const encodedBytes = (markdown) => Buffer.byteLength(JSON.stringify({
    zh_cn: { content: [[{ tag: 'md', text: markdown }]] },
  }), 'utf8');
  if (encodedBytes(source) <= limit) return [source];
  const chunks = [];
  let remaining = source;
  while (encodedBytes(remaining) > limit) {
    let lo = 0;
    let hi = remaining.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (encodedBytes(remaining.slice(0, mid)) <= limit) lo = mid;
      else hi = mid - 1;
    }
    let cut = lo;
    const preferFrom = Math.floor(cut * 0.6);
    const softCut = remaining.lastIndexOf('\n\n', cut);
    if (softCut >= preferFrom) {
      cut = softCut;
    } else {
      const lineCut = remaining.lastIndexOf('\n', cut);
      if (lineCut >= preferFrom) cut = lineCut;
    }
    if (cut <= 0) cut = lo;
    // JavaScript indexes strings by UTF-16 code unit. Never split between a
    // high and low surrogate, which would turn one emoji into two replacement
    // characters across adjacent messages.
    const before = remaining.charCodeAt(cut - 1);
    const after = remaining.charCodeAt(cut);
    if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) {
      cut -= 1;
    }
    if (cut <= 0) {
      throw new RangeError('Feishu step push post byte limit is too small');
    }
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
/** Salient tool-argument fields for the intent summary, in priority order. */
const STEP_PUSH_INTENT_FIELDS = [
  'command', 'file_path', 'path', 'query', 'url', 'pattern', 'prompt', 'cmd',
];
/** Bounds the per-conversation step push send-state cache. */
const MAX_STEP_PUSH_SEND_STATES = 512;
/** Real clock used by step push throttling; tests inject a fake one. */
const DEFAULT_STEP_PUSH_CLOCK = Object.freeze({
  now: () => Date.now(),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/** Pretty-print a tool call's arguments for an approval card. */
function operationArguments(toolCall) {
  const source = toolCall?.arguments;
  if (source !== null && typeof source === 'object') {
    try {
      return JSON.stringify(source, null, 2);
    } catch {
      return null;
    }
  }
  if (typeof source !== 'string') return null;
  const raw = printableText(source);
  // Harness treats an empty tool argument string as an empty object.
  if (!raw) return source === '' ? '{}' : null;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Strip control characters so the approval card text stays clean. */
function printableText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function isFeishuLocalCommand(text, { hasImages = false, hasFiles = false } = {}) {
  if (isPermissionCommand(text)) return true;
  if (hasImages || hasFiles || typeof text !== 'string') return false;
  const command = text.trim();
  return MENU_COMMAND.test(command)
    || REPAIR_COMMAND_PREFIX.test(command)
    || WATCH_COMMAND.test(command)
    || UNWATCH_COMMAND.test(command)
    || WATCHLIST_COMMAND.test(command)
    || ARCHIVED_COMMAND.test(command);
}

/**
 * A p2p text message that is nothing but a mention of the bot.
 *
 * The mention is stripped before we see the text, so `@bot` arrives as an empty
 * body — indistinguishable from an empty message unless the message type is
 * checked. Deliberately narrow:
 *
 *   - only `p2p`, where the reader is talking to the bot directly;
 *   - only `text`, so a voice note, video, sticker or forwarded card keeps its
 *     own "not supported" notice instead of silently opening a menu;
 *   - only when nothing else came with it, so `@bot 你好` stays a prompt.
 *
 * The caller also treats this as a command for access control, because opening
 * the menu is `/m` by another route and carries the same information.
 */
function isBareMentionMenuRequest(event, text, {
  hasImages = false,
  hasFiles = false,
  hasReply = false,
} = {}) {
  if (event?.message?.chat_type !== 'p2p') return false;
  if (event?.message?.message_type !== 'text') return false;
  if (hasImages || hasFiles || hasReply) return false;
  return !String(text ?? '').trim();
}

/**
 * A message that is nothing but a mention of the bot, with no body of its own.
 * There is no question to answer — a direct chat opens the menu card for it and
 * a group gets the "text, image and file only" notice — so it must not open a
 * topic either: an empty topic would leave an empty session behind, and every
 * look at the menu would create another one.
 *
 * Mirrors the reply-reference test (`feishuReplyTargetId`): an explicit quote
 * keeps the message a real question even when the mention is all the text it
 * carries.
 */
function isBareMentionMessage(event) {
  if (event?.message?.message_type !== 'text') return false;
  const messageId = nonEmptyString(event?.message?.message_id);
  const parentId = nonEmptyString(event?.message?.parent_id);
  const rootId = nonEmptyString(event?.message?.root_id);
  if (parentId || (rootId && rootId !== messageId)) return false;
  return !String(extractText(event) ?? '').trim();
}

/** Canonical workspace/session help advertised by every bridge family. */
const WORKSPACE_HELP_LINES = [
  '/workspace 工作区序号或绝对路径  切换工作区',
  '/session Session ID 或当前工作区序号  将当前聊天绑定到指定会话',
  '/workspacelist  列出工作区绝对路径',
  '/sessionlist 或 /sessions [工作区序号或绝对路径]  列出会话 ID 和标题',
  '/sessionlist --limit N  仅列出当前工作区前 N 个会话',
];

/** Safe user-facing text for bind/workspace failures (no raw messages). */
function safeErrorText(error) {
  switch (error?.code) {
    case 'workspace-not-absolute':
      return t('工作区必须是绝对路径。');
    case 'workspace-not-found':
      return t('工作区路径不存在。');
    case 'workspace-not-directory':
      return t('工作区路径必须指向一个目录。');
    case 'workspace-bot-not-found':
      return t('机器人正在移除或已重新接入，无法操作原会话的工作区。');
    default:
      return t('操作失败，请稍后重试。');
  }
}

function artifactFailureText(fileName, error) {
  const name = String(fileName ?? t('结果文件')).replace(/[\r\n]+/g, ' ').trim() || t('结果文件');
  switch (error?.code) {
    case 'artifact-permission-required':
      return t('结果文件「{name}」已生成，但机器人缺少飞书文件上传权限 im:resource。请私聊机器人执行 /repair 命令，或者在「IM机器人」设置页点击“补全权限”按钮并扫码。完成飞书要求的发布审批后重试。', { name });
    case 'artifact-too-large':
      return t('结果文件「{name}」超过飞书 30 MB 上限，未发送。', { name });
    case 'artifact-empty':
      return t('结果文件「{name}」为空，飞书不允许发送空文件。', { name });
    case 'artifact-changed':
    case 'artifact-invalid':
    case 'artifact-unavailable':
      return t('结果文件「{name}」暂时无法读取或准备发送，请确认文件仍可访问后重试。', { name });
    case 'artifact-rate-limited':
      return t('结果文件「{name}」暂时被飞书限流，未能发送，请稍后重试。', { name });
    case 'artifact-delivery-uncertain':
      return t('结果文件「{name}」发送结果未能确认，请先检查聊天内是否已收到，不要立即重试。', { name });
    default:
      return t('结果文件「{name}」已生成，但暂时未能发送，请稍后重试。', { name });
  }
}

function answerTextForDelivery(answer, artifacts) {
  if (typeof answer === 'string' && answer.trim()) return answer;
  return artifacts.length > 0 ? t('结果文件已生成。') : answer;
}

/** Collapse a step push excerpt into one tidy line. */
function stepPushLine(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The receive-id pair one proactive notification target resolves to, or null
 * when the target shape is not deliverable. Notifications only ever address a
 * user (open_id) or a group (chat_id), exactly like `sendProactiveText`.
 */
function notificationTargetOf(target) {
  if (target?.kind === 'user') {
    const openId = nonEmptyString(target?.route?.openId);
    return openId ? { receiveIdType: 'open_id', receiveId: openId } : null;
  }
  if (target?.kind === 'group') {
    const chatId = nonEmptyString(target?.route?.chatId);
    return chatId ? { receiveIdType: 'chat_id', receiveId: chatId } : null;
  }
  return null;
}

/** Accept SDK payload fields that may already be objects or JSON strings. */
function callbackObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Normalize a single-select value without corrupting valid commas in an id/path. */
function callbackSingleOption(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const selected = callbackSingleOption(entry);
      if (selected !== null) return selected;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    if ('value' in value) return callbackSingleOption(value.value);
    if ('option' in value) return callbackSingleOption(value.option);
    return null;
  }
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source) return null;
  if (source.startsWith('[') || source.startsWith('{') || source.startsWith('"')) {
    try {
      const parsed = JSON.parse(source);
      if (parsed !== value) return callbackSingleOption(parsed);
    } catch { /* plain value below */ }
  }
  return source;
}

/** Normalize multi-select values across current and legacy SDK shapes. */
function callbackMultiOptionValues(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => callbackMultiOptionValues(entry));
  if (value && typeof value === 'object') {
    if ('value' in value) return callbackMultiOptionValues(value.value);
    if ('option' in value) return callbackMultiOptionValues(value.option);
    return [];
  }
  if (typeof value !== 'string') return [];
  const source = value.trim();
  if (!source) return [];
  if (source.startsWith('[') || source.startsWith('{') || source.startsWith('"')) {
    try {
      const parsed = JSON.parse(source);
      if (parsed !== value) return callbackMultiOptionValues(parsed);
    } catch { /* plain value below */ }
  }
  return source.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function validLastSeq(value) {
  return Number.isSafeInteger(value) && value >= -1;
}

function validEventSeq(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function watchBoundary(entry) {
  return Number.isSafeInteger(entry?.watchStartedAt) && entry.watchStartedAt >= 0
    ? entry.watchStartedAt
    : null;
}

function watchNeedsBaseline(entry) {
  return entry && (watchBoundary(entry) !== null || !validLastSeq(entry.lastSeq));
}

function orderedHistoryEvents(history) {
  return (Array.isArray(history?.events) ? history.events : [])
    .map((entry) => entry?.event ?? entry)
    .filter((entry) => entry && typeof entry === 'object' && validEventSeq(entry.seq))
    .sort((left, right) => left.seq - right.seq);
}

function senderOpenId(event) {
  return nonEmptyString(event?.sender?.sender_id?.open_id)
    ?? nonEmptyString(event?.sender?.sender_id?.user_id);
}

function strictSenderOpenId(event) {
  return nonEmptyString(event?.sender?.sender_id?.open_id);
}

/**
 * 访问策略的会话方向维度只认 direct/group；其余历史或残缺数据一律视为
 * 「未知」，交给判定方按未知方向的规则处理，而不是当成某个方向去猜。
 */
function normalizeConversationType(value) {
  return value === 'direct' || value === 'group' ? value : null;
}

/**
 * 按会话键前缀推断会话方向：只有 `p2p:`/`group:` 两类真实对话键带方向，
 * 合成键（`notify:<botId>:<targetId>`、`sync:` 等）与旧数据返回 null。
 */
function conversationTypeOfKey(key) {
  const text = nonEmptyString(key);
  if (!text) return null;
  if (text.startsWith('p2p:')) return 'direct';
  if (text.startsWith('group:')) return 'group';
  return null;
}

function abortableDelay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(done, milliseconds);
    timer.unref?.();
    function done() {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

function repairSnapshot(value, { botId } = {}) {
  const source = value && typeof value === 'object' ? value : {};
  const registration = source.registration && typeof source.registration === 'object'
    ? source.registration
    : source;
  const operation = nonEmptyString(registration.operation) ?? nonEmptyString(source.operation);
  if (operation && operation !== 'callback_repair') {
    throw new Error('The active Feishu operation is not a callback repair');
  }
  const selectedBotId = nonEmptyString(registration.botId) ?? nonEmptyString(source.botId);
  if (botId && selectedBotId && selectedBotId !== botId) {
    throw new Error('The Feishu repair belongs to another bot');
  }
  const state = nonEmptyString(registration.state);
  const attempt = registration.attemptId ?? registration.attempt;
  const attemptId = typeof attempt === 'string' || Number.isFinite(attempt)
    ? String(attempt)
    : null;
  if (!state || !attemptId) throw new Error('Feishu returned an invalid repair status');
  const verificationUrl = nonEmptyString(registration.verificationUrl)
    ?? nonEmptyString(registration.qrCodeUrl);
  const expiresAt = Number(registration.expiresAt);
  const remainingSeconds = Number(registration.remainingSeconds);
  const pollIntervalMs = Number(registration.pollIntervalMs)
    || (Number(registration.pollIntervalSeconds) * 1000);
  return {
    state,
    attemptId,
    botId: selectedBotId,
    verificationUrl,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    remainingSeconds: Number.isFinite(remainingSeconds) ? remainingSeconds : null,
    pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : null,
    error: registration.error && typeof registration.error === 'object'
      ? { code: nonEmptyString(registration.error.code), message: nonEmptyString(registration.error.message) }
      : null,
  };
}

function safeRepairUrl(rawUrl, expectedAppId) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || !REPAIR_URL_HOSTS.has(url.hostname)) {
    throw new Error('Feishu returned an untrusted repair URL');
  }
  if (url.searchParams.get('tp') !== 'sdk'
    || url.searchParams.get('clientID') !== expectedAppId
    || url.searchParams.has('createOnly')) {
    throw new Error('Feishu returned an invalid existing-app repair URL');
  }
  if (url.toString().includes('{{client_id}}') || url.toString().includes('%7B%7Bclient_id%7D%7D')) {
    throw new Error('Feishu returned an unresolved client id placeholder');
  }
  return url.toString();
}

function canClaimInteractionReply(event, pending) {
  return pending.needsPresentation !== true
    && pending.questions[pending.index]
    // 群目标的交互提问：消息能走到管线这里，发送者已通过该群既有的访问
    // 策略（allowed senders / access policy），其文字即可作答；单聊仍只有
    // 发起者本人可答。
    && (pending.groupAnswer === true || senderOpenId(event) === pending.actor)
    && event?.message?.message_type === 'text'
    && nonEmptyString(extractText(event));
}

function ensureStatus(status) {
  for (const key of ['messagesReceived', 'messagesReplied', 'messagesRejected']) {
    status[key] ??= 0;
  }
  status.lastMessageAt ??= null;
  status.lastReplyAt ??= null;
  status.lastRejectedAt ??= null;
  status.lastError ??= null;
  status.lastMessageError ??= null;
}

export class FeishuHarnessBridge {
  #client;
  #channel;
  #harness;
  #state;
  #contextEnhancement;
  #groupHistory;
  #groupHistoryScope;
  #accessPolicy;
  #queues = new Map();
  #busyMessages = new BusyMessageDispatcher();
  #batchInputs = new BatchInputManager();
  #pendingInteractions = new Map();
  #interactionKeys = new Map();
  #resolvedQuestionReplies = new Map();
  /**
   * 群/话题交互提问的卡锚点：提问卡消息 id → { key, interactionId }。话题内
   * 对提问卡的引用回复，其消息 key 带 :thread:/:managed: 话题维度，直接查
   * #pendingInteractions 命不中挂在该群 scope key 上的待答；管线据此把作答
   * 路由回原 pending。条目随 pending 清除一并删除（#takePendingInteraction），
   * 无独立 TTL，进程重启即消失（与 #pendingInteractions 一致的内存态）。
   */
  #pendingQuestionCards = new Map();
  // issue #162：已提交答案的 interactionId → 过期时间（TTL-only，惰性清理，
  // 与 #resolvedQuestionReplies 同风格）。陈旧点击据此给出「已回答」提示。
  #answeredInteractionIds = new Map();
  // Keep the accepted configuration through the existing queue/reply lifecycle.
  #acceptedMessageIds = new Map();
  #interactionTasks = new Set();
  #commandTasks = new Set();
  /** All accepted card work, including tasks waiting behind an earlier click. */
  #cardActionTasks = new Set();
  /** Per-conversation navigation/configuration serialization tails. */
  #cardActionTails = new Map();
  /** Per-conversation serialization for actual stop/steer side effects. */
  #cardControlTails = new Map();
  /** Pending callback count per conversation, used for bounded backpressure. */
  #cardActionCounts = new Map();
  /** Pending control count per conversation, isolated from ordinary UI work. */
  #cardControlCounts = new Map();
  /** Same callback retry joins the original task instead of repeating side effects. */
  #cardActionInFlight = new Map();
  /** Stop is idempotent per conversation; coalesce floods while one stop is pending. */
  #cardStopInFlight = new Map();
  /** Stable ids coalesced into a stop move to the completed cache when it settles. */
  #cardStopFollowers = new Map();
  /** Settled provider event ids stay deduplicated for a bounded retry window. */
  #completedCardActions = new Map();
  /** Last overload notice time per conversation. */
  #cardOverloadNoticeAt = new Map();
  #approvals;
  #status;
  #allowedSenderOpenIds;
  #replyTimeoutMs;
  #logger;
  #signal;
  #botId;
  /** Optional voice capability (语音输入/语音回复); null disables all voice paths. */
  #voice = null;
  /**
   * Pending voice turns: session key → { replyTo }, consumed when the full
   * answer lands. Keyed by the same session key as the message queue so
   * concurrent topics of one group chat never share a voice slot.
   */
  #voiceTurns = new Map();
  #appId;
  #botOpenId;
  #groupResponseMode;
  /**
   * When true (the default), a question addressed to the bot opens a Feishu
   * topic of its own — in groups and in direct chats alike — and the answer
   * stays inside it. Turning it off keeps every question in the chat's main
   * session and answers it in the main feed.
   */
  #mentionTopicReply = true;
  /** When true, streaming turns push tool calls and interim notes as discrete messages. */
  #stepPush = false;
  /** Step push presentation: discrete posts, a CardKit card, or native live CoT. */
  #stepPushMode = FEISHU_STEP_PUSH_MODES.POST;
  #stepCardPanels;
  /** Per-conversation step push state: key → { lastSentAt, count, breakerLogged }. */
  #stepPushSendState = new Map();
  /** Live streaming step cards: key → per-turn card state (streaming_card mode). */
  #stepCards = new Map();
  /** In-flight turn stop markers: key → { requested } for 已停止 sealing. */
  #stepStopFlags = new Map();
  /** Injectable clock for step push throttling (tests pass a fake one). */
  #stepPushClock;
  /** Group chats this bot has seen; only these may use topic replies. */
  #groupChatIds = new Set();
  /** Anchor message id → whether its replies should stay in a Feishu topic. */
  #anchorTopicReply = new Map();
  /** Main-feed roots this bot intends to auto-open as topics, awaiting thread_id. */
  #rootCandidates = new Map();
  /** Last successfully injected topic root per conversation and AI session. */
  #topicAnchors = new Map();
  #repair;
  #repairAttempt = null;
  #repairMonitorVersion = 0;
  #repairPollIntervalMs;
  #repairLinkWaitMs;
  /** Number-tappable menus: conversation key → menu state. */
  #menus = new Map();
  /**
   * 工作区列表卡的注入选项快照：卡片 message id → { paths, current, page }。
   * 同一会话开过别的菜单卡后（#menus 只有单槽），点旧工作区卡上的插件按钮
   * 仍能拿到它当初渲染的那份快照；容量 MAX_TRACKED_WORKSPACE_PICKERS、
   * 单项 MENU_TTL_MS 过期，绝不无界增长。
   */
  #workspacePickers = new Map();
  /** Interactive-card message id → route context for button callbacks. */
  #cardKeys = new Map();
  // 卡片路由 fire-and-forget 持久化的在途 promise：waitForIdle 等它们落盘。
  #routePersists = new Set();
  /**
   * 事件通知分页卡进程内状态：storeKey（noticeId:chatId）→ { title, header,
   * pages, totalChars, severity, chatId, key, createdAt }。容量与 TTL 见
   * MAX_NOTICE_CARDS / NOTICE_CARD_TTL_MS；进程重启即消失。
   */
  #noticeCards = new Map();
  /**
   * Notification action cards keep their own nonce registry: a notification
   * card must never supersede a pending approval/question card or vice versa.
   * The shared press pipeline owns claim/settle; this map only remembers the
   * delivery route a nonce was rendered for.
   */
  #notificationCards = new ActionCardRegistry();
  /** nonce → { nonce, notificationId, key, chatId, targetKind, messageId, … } */
  #notificationCardRoutes = new Map();
  /**
   * Queued-message receipts keep their own nonce registry and route table:
   * one card per queued message, independent of notification/approval cards.
   */
  #queueCards = new ActionCardRegistry({ ttlMs: 12 * 60 * 60 * 1000 });
  /** nonce → { nonce, key, chatId, messageId, entry } */
  #queueCardRoutes = new Map();
  /**
   * Failure receipts (回复超时/未确认提交…): their own nonce registry and route
   * table, so 重发/停止 stay attributable to exactly one failed message.
   */
  #failureCards = new ActionCardRegistry({ ttlMs: 12 * 60 * 60 * 1000 });
  /** nonce → { nonce, key, chatId, messageId, failure, resendable, event, … } */
  #failureCardRoutes = new Map();
  /** The bot's configured display name, when the runtime knows it. */
  #botName = null;
  /** notificationId → Set<nonce>, for the sibling-keyboard retirement (§4.6). */
  #notificationCardsByNotice = new Map();
  /**
   * In-process notification action provider lookup, injected by the Host
   * plugin. A press without it answers "unknown provider" instead of guessing.
   */
  #resolveNotificationProvider = null;
  /** The global event-mux watcher (one per bridge). */
  #eventWatcher = null;
  /** 待结算插话：提交已接受、等运行中的回合真正读走再切完成表情。 */
  #steerReceipts;
  #deferred;
  /** Serializes completion work per session without blocking unrelated sessions. */
  #eventTails = new Map();
  /** Coalesces baseline compensation and records whether a trailing pass is needed. */
  #pendingCompensations = new Map();
  /** Bounded live arrivals bridge target-list, persistence, and history-projection races. */
  #observedCompletionEvents = new Map();
  /** Earliest completion that still needs delivery for each watch. */
  #failedWatchSeqs = new Map();
  /** Host resolver: sessionId -> synced DM targets [{ openId, botId }]. */
  #sessionSyncTargetsFor = null;
  /** Per-turn mirrors and recent delivery receipts, scoped to this bot. */
  #sessionSyncTurns = new Map();
  #sessionSyncCurrentTurns = new Map();
  #sessionSyncIdleTimers = new Map();
  /** Conversation keys with an IM ask in flight (set BEFORE the turn starts). */
  #imTurnKeys = new Set();
  /**
   * Host resolver: bot-created running sessions across every bot
   * (`{ sessions, unavailable? }`), injected by the channel production layer.
   */
  #runningSessionsFor = null;
  /**
   * messageId → 运行中区块刷新登记项。键是**卡片消息 id**而不是 chatId：同一
   * 聊天可以并存多张助手中心菜单卡，事件到来时每一张都要跟着更新数字。
   * 结构：{
   *   messageId: string,       卡片消息 id（也是注册表的键）
   *   chatId: string,          卡片所在聊天 id（patch 目标需要）
   *   signature: string,       该卡上次成功渲染时的内容签名 [unavailable, count]
   *   lastActivityAt: number,  最近一次发卡/卡片交互的时间（10 分钟惰性注销）
   *   failures: number,        连续 patch 失败次数（满 3 次注销该卡）
   * }
   * 在途状态不放在登记项里：一轮刷新是单飞的（见 #runningRefreshInFlight），
   * 同一张卡不可能有两次并行 patch，entry 级的 inFlight 只会是死状态。
   */
  #runningRefresh = new Map();
  /** 去抖收集窗口的一次性 setTimeout（null 表示窗口未开）。 */
  #runningRefreshTimer = null;
  /** 一轮刷新是否还在跑：进行中再来的事件只标 pending，本轮结束后补跑。 */
  #runningRefreshInFlight = false;
  /** 本轮刷新期间又来了事件 → 本轮结束后再排一轮，保证事件不丢。 */
  #runningRefreshPending = false;
  /**
   * Host-owned assistant-hub option registry
   * (`ctx.dshIm.registerAssistantOptionProvider`). Injected by the channel
   * production layer; null means the extension point is unavailable and the
   * menu card renders exactly as before it existed.
   */
  #assistantOptions = null;
  /**
   * Host-owned workspace-switch option registry
   * (`ctx.dshIm.registerWorkspaceSwitchProvider`). Injected by the channel
   * production layer; null means the extension point is unavailable and the
   * workspace list card renders exactly as before it existed.
   */
  #workspaceSwitchOptions = null;
  #cardDataTimeoutMs;
  #requestTimeoutMs;
  /** When true, approval/question interactions render as Feishu cards (buttons). */
  #interactionCards = true;

  constructor({
    client,
    channel,
    harness,
    state,
    contextEnhancement,
    groupHistory,
    groupHistoryScope = 'feishu',
    accessPolicy,
    status,
    allowedSenderOpenIds = new Set(),
    botId,
    botName = null,
    appId,
    botOpenId,
    groupResponseMode = FEISHU_GROUP_RESPONSE_MODES.ALL,
    mentionTopicReply = true,
    stepPush = false,
    stepPushMode = FEISHU_STEP_PUSH_MODES.POST,
    stepCardPanels,
    stepPushClock = null,
    repair,
    repairPollIntervalMs = REPAIR_POLL_INTERVAL_MS,
    repairLinkWaitMs = REPAIR_LINK_WAIT_MS,
    cardDataTimeoutMs = CARD_DATA_TIMEOUT_MS,
    requestTimeoutMs = 15_000,
    replyTimeoutMs = 600_000,
    interactionCards = true,
    sessionSyncTargetsFor = null,
    runningSessionsFor = null,
    resolveNotificationProvider = null,
    assistantOptions = null,
    workspaceSwitchOptions = null,
    logger = console,
    voice = null,
    signal,
  }) {
    if (!client || !harness || !state || !status) {
      throw new TypeError('Feishu bridge dependencies are required');
    }
    if (repair !== undefined && repair !== null) {
      if (!repair || typeof repair.start !== 'function'
        || typeof repair.status !== 'function'
        || typeof repair.cancel !== 'function') {
        throw new TypeError('Feishu repair capability requires start/status/cancel');
      }
      if (!nonEmptyString(botId) || !nonEmptyString(appId)) {
        throw new TypeError('Feishu repair capability requires botId and appId');
      }
    }
    if (!Number.isFinite(repairPollIntervalMs) || repairPollIntervalMs <= 0
      || !Number.isFinite(repairLinkWaitMs) || repairLinkWaitMs <= 0
      || !Number.isFinite(cardDataTimeoutMs) || cardDataTimeoutMs <= 0
      || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new TypeError('Feishu timing values must be positive numbers');
    }
    if (stepPushClock !== null
      && (typeof stepPushClock !== 'object' || Array.isArray(stepPushClock)
        || typeof stepPushClock.now !== 'function'
        || typeof stepPushClock.delay !== 'function')) {
      throw new TypeError('Feishu step push clock requires now and delay functions');
    }
    if (voice !== null && voice !== undefined
      && (typeof voice !== 'object' || Array.isArray(voice)
        || (voice.enabled !== false
          && (typeof voice.transcribeIncoming !== 'function'
            || typeof voice.synthesize !== 'function')))) {
      throw new TypeError('Feishu voice capability requires transcribeIncoming and synthesize functions');
    }
    this.#client = client;
    this.#channel = channel;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#groupHistory = groupHistory;
    this.#groupHistoryScope = groupHistoryScope;
    this.#accessPolicy = accessPolicy;
    this.#status = status;
    this.#allowedSenderOpenIds = allowedSenderOpenIds;
    this.#botId = nonEmptyString(botId);
    this.#botName = typeof botName === 'string' && botName.trim() ? botName.trim() : null;
    this.#appId = nonEmptyString(appId);
    this.#botOpenId = nonEmptyString(botOpenId);
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(groupResponseMode);
    this.#mentionTopicReply = mentionTopicReply !== false;
    this.#stepPush = stepPush === true;
    this.#stepPushMode = normalizeFeishuStepPushMode(stepPushMode);
    this.#stepCardPanels = normalizeFeishuStepCardPanels(stepCardPanels);
    this.#stepPushClock = stepPushClock ?? DEFAULT_STEP_PUSH_CLOCK;
    this.#voice = voice ?? null;
    this.#repair = repair ?? null;
    this.#repairPollIntervalMs = repairPollIntervalMs;
    this.#repairLinkWaitMs = repairLinkWaitMs;
    this.#cardDataTimeoutMs = cardDataTimeoutMs;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#interactionCards = interactionCards === true;
    this.#sessionSyncTargetsFor = typeof sessionSyncTargetsFor === 'function'
      ? sessionSyncTargetsFor
      : null;
    this.#runningSessionsFor = typeof runningSessionsFor === 'function'
      ? runningSessionsFor
      : null;
    this.#resolveNotificationProvider = typeof resolveNotificationProvider === 'function'
      ? resolveNotificationProvider
      : null;
    this.#assistantOptions = assistantOptions && typeof assistantOptions.collect === 'function'
      ? assistantOptions
      : null;
    this.#workspaceSwitchOptions = workspaceSwitchOptions && typeof workspaceSwitchOptions.collect === 'function'
      ? workspaceSwitchOptions
      : null;
    this.#logger = logger;
    this.#approvals = new HarnessApprovalQueue({ label: 'Feishu', logger });
    this.#signal = signal;
    ensureStatus(this.#status);
    this.#deferred = createDeferredDeliveryCoordinator({
      harness, state, signal, logger, watch: false,
      deliver: (entry, outcome) => this.#deliverDeferredOutcome(entry, outcome),
    });
    // 插话回执结算表：飞书本来就订阅了全局 mux（#eventWatcher），事件直接喂给
    // 它，不需要第二份订阅；没有 mux 时退回「提交即完成」的旧行为。
    this.#steerReceipts = new SteerReceiptTracker({
      label: 'feishu',
      logger,
      readHistory: (sessionId) => this.#readSteerHistory(sessionId),
    });
    this.#signal?.addEventListener('abort', () => this.#steerReceipts.close(), { once: true });
    // 运行中区块的去抖窗口与全部登记项必须在 bridge 关停时一起清掉，否则关停后
    // 还会再取数、再打飞书接口。
    if (this.#runningSessionsFor) {
      this.#signal?.addEventListener('abort', () => this.#clearRunningRefresh(), { once: true });
    }
    if (this.#sessionSyncTargetsFor && this.#botId && !this.#signal?.aborted) {
      const unregister = registerSessionSyncMirror({ channel: 'feishu', botId: this.#botId },
        (request) => this.#deliverSessionSyncMirror(request));
      this.#signal?.addEventListener('abort', () => {
        unregister();
        for (const timer of this.#sessionSyncIdleTimers.values()) clearTimeout(timer);
        this.#sessionSyncIdleTimers.clear();
      }, { once: true });
    }
    // Persisted watches and mirrors resume without waiting for an IM message.
    if (typeof this.#harness?.watchHarnessEvents === 'function') {
      queueMicrotask(() => {
        this.#ensureEventWatcher();
        void this.#sealOrphanMirrors();
      });
    }
    // 重启/长连接重连后从 StateStore 水合卡片路由（production 在 createRuntime
    // 里已 await state.load() 才传入，这里可同步读取）：助手中心旧卡的按压不再
    // 因内存路由清空而落入 accessPolicy 的 fail-closed 静默分支——修复重启后
    // 点「切换工作区/切换模型」毫无反应、必须先发一条消息出新卡的问题。
    if (typeof this.#state?.cardRouteEntries === 'function') {
      for (const [messageId, route] of this.#state.cardRouteEntries()) {
        if (!this.#cardKeys.has(messageId)) this.#cardKeys.set(messageId, route);
      }
    }
  }

  /** Recover only a known finished turn, using its last successful card JSON. */
  async #sealOrphanMirrors(onlyKey = null) {
    for (const [key, queuedEntry] of this.#state.mirrorEntries?.() ?? []) {
      if (onlyKey !== null && key !== onlyKey) continue;
      if (!queuedEntry?.sessionId) continue;
      await this.#queueEventTask(queuedEntry.sessionId, async () => {
        if (this.#signal?.aborted) return;
        // An adopted turn now owns this record and will finish through its queue.
        if (this.#sessionSyncTurns.has(key)) return;
        // A queued timer must not resurrect a deleted record or overwrite a
        // newer snapshot/failure count with the entry captured before queuing.
        let entry = this.#state.mirrorEntries?.().find(([entryKey]) => entryKey === key)?.[1];
        if (!entry?.chatId || !entry.sessionId || !Number.isSafeInteger(entry.turn)
          || !Array.isArray(entry.cardIds) || !entry.cardIds.length) return;
        const now = Date.now();
        if (!Number.isFinite(entry.claimedAt) || entry.claimedAt <= 0 || entry.claimedAt > now) {
          entry = { ...entry, claimedAt: now };
          await this.#state.setMirror?.(key, entry);
        }
        if (now - entry.claimedAt >= MIRROR_STALE_MS) {
          await this.#clearMirrorRecovery(key, 'snapshot expired');
          return;
        }
        const failures = Number.isSafeInteger(entry.recoveryFailures) && entry.recoveryFailures > 0
          ? entry.recoveryFailures : 0;
        if (failures >= MIRROR_RECOVERY_MAX_FAILURES) {
          await this.#clearMirrorRecovery(key, 'recovery failure limit reached');
          return;
        }
        try {
          const events = await this.#mirrorHistory(entry.sessionId, entry.turn);
          if (this.#signal?.aborted) return;
          const outcome = extractCompletedTurnAnswer(events, { turn: entry.turn });
          if (outcome.endSeq < 0) {
            this.#scheduleMirrorCheck(`recovery\0${key}`, () => this.#sealOrphanMirrors(key));
            return;
          }
          if (this.#restoreMirrorCard(key, entry)) {
            const result = await this.#finishStepCard(key, {
              answerText: outcome.text, stopped: outcome.reason !== 'completed',
            });
            if (!result?.ok) throw result?.error ?? new Error('Recovered mirror could not deliver its final answer');
            await this.#clearMirrorRecovery(key);
            return;
          }
          const content = JSON.parse(entry.lastContent);
          const elements = content?.body?.elements;
          if (!Array.isArray(elements)) return;
          const last = elements.at(-1);
          const status = `_${stepStatusText(outcome.reason === 'completed' ? 'completed' : 'stopped')}_`;
          if (last?.tag === 'markdown' && /^_.*_$/s.test(last.content ?? '')) last.content = status;
          else elements.push({ tag: 'markdown', content: status });
          // Earlier chunks are sealed history; update only the live card.
          await this.#patchStepCard(entry.cardIds.at(-1), JSON.stringify(content));
          await this.#clearMirrorRecovery(key);
        } catch (error) {
          if (this.#signal?.aborted) return;
          const current = this.#state.mirrorEntries?.().find(([entryKey]) => entryKey === key)?.[1];
          if (!current) return;
          if (isExpiredMirrorError(error)) {
            await this.#clearMirrorRecovery(key, 'message expired');
            return;
          }
          await this.#state.setMirror?.(key, { ...current, recoveryFailures: failures + 1 });
          if (failures + 1 >= MIRROR_RECOVERY_MAX_FAILURES) {
            await this.#clearMirrorRecovery(key, 'recovery failure limit reached');
            return;
          }
          this.#logger.warn?.('[dsh-feishu] mirror recovery failed:', mirrorErrorText(error),
            { sessionId: entry.sessionId, turn: entry.turn, recoveryFailures: failures + 1 });
          this.#scheduleMirrorCheck(`recovery\0${key}`, () => this.#sealOrphanMirrors(key));
        }
      });
    }
  }

  async #clearMirrorRecovery(key, reason = null) {
    const timerKey = `recovery\0${key}`;
    clearTimeout(this.#sessionSyncIdleTimers.get(timerKey));
    this.#sessionSyncIdleTimers.delete(timerKey);
    const entry = this.#state.mirrorEntries?.().find(([entryKey]) => entryKey === key)?.[1];
    await this.#state.clearMirror?.(key);
    if (reason && entry) {
      this.#logger.warn?.('[dsh-feishu] mirror recovery stopped:', reason,
        { sessionId: entry.sessionId, turn: entry.turn, recoveryFailures: entry.recoveryFailures ?? 0 });
    }
  }

  setGroupResponseMode(value) {
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(value);
  }

  setMentionTopicReply(value) {
    this.#mentionTopicReply = value !== false;
  }

  setStepPush(value) {
    this.#stepPush = value === true;
  }

  setStepPushMode(value) {
    this.#stepPushMode = normalizeFeishuStepPushMode(value);
  }

  setStepCardPanels(value) {
    this.#stepCardPanels = normalizeFeishuStepCardPanels(value);
  }

  setVoice(voice) {
    this.#voice = voice ?? null;
  }

  get stepPushMode() {
    return this.#stepPushMode;
  }

  #isAddressed(event) {
    if (event?.message?.chat_type === 'p2p') return true;
    return this.#isMentioned(event);
  }

  /**
   * Whether this message mentions the bot. Unlike #isAddressed — which answers
   * "does this chat expect a reply at all" and is therefore always true in a
   * direct chat — this asks the literal question, so a topic is only opened for
   * a message the reader actually addressed to the bot.
   */
  #isMentioned(event) {
    const mentions = Array.isArray(event?.message?.mentions) ? event.message.mentions : [];
    if (!this.#botOpenId) return mentions.length > 0;
    return mentions.some((mention) => mention?.id?.open_id === this.#botOpenId
      || mention?.open_id === this.#botOpenId);
  }

  /**
   * Conversation key for one inbound event, for groups and direct chats alike.
   *
   * - A message inside a topic resolves back to the managed key when the bot
   *   rooted that topic, so the whole topic keeps one session; every other
   *   thread keeps the key the channel would have used without managed topics.
   * - A main-feed message that mentions the bot opens a fresh managed topic
   *   session instead of joining the chat's shared session. A bare "@bot" is
   *   excluded: it is a menu request, not a question.
   * - Everything else stays in the chat's shared session.
   */
  #resolveKey(event) {
    const messageId = nonEmptyString(event?.message?.message_id);
    const threadId = nonEmptyString(event?.message?.thread_id);
    if (threadId) {
      const root = this.#state?.topicRootFor?.(threadId) ?? null;
      if (root) return managedTopicKey(conversationScope(event), root.rootMessageId);
      return conversationKey(event);
    }
    if (this.#mentionTopicReply
      && messageId
      && this.#isMentioned(event)
      && !isBareMentionMessage(event)) {
      return managedTopicKey(conversationScope(event), messageId);
    }
    return conversationKey(event);
  }

  /**
   * Also reset the chat's own conversation when `/new` arrives on a main-feed
   * mention.
   *
   * Such a message is keyed to a managed topic rooted at itself (see
   * #resolveKey), a conversation that cannot own a Session yet, so clearing
   * only that key would leave the chat-level conversation untouched. The next
   * message may land in either one — the topic the bot opens, or the chat
   * itself when a message does not start a new topic — and `/new` means "my
   * next message starts a new Session" in both. Per-topic Sessions are never
   * touched, so 群话题回复 keeps one Session per topic.
   */
  async #clearChatScopeForNewCommand(event, key) {
    if (nonEmptyString(event?.message?.thread_id)) return;
    const messageId = nonEmptyString(event?.message?.message_id);
    if (!messageId || managedTopicRoot(key) !== messageId) return;
    const scopeKey = conversationScopeOfKey(key);
    if (!scopeKey || scopeKey === key) return;
    await this.#state.clearSession(scopeKey);
  }

  /**
   * Record whether replies anchored on `messageId` should stay in a topic.
   * `asRoot` marks a main-feed question this bot will auto-open as a topic.
   * The flag is keyed on the conversation shape alone: once a conversation is
   * happening inside a topic, its replies belong to that topic whether the
   * bot auto-opens topics (群话题回复) or the user maintains them manually.
   */
  #rememberTopicReply(messageId, key) {
    if (!nonEmptyString(messageId)) return;
    this.#anchorTopicReply.set(messageId, isTopicKey(key));
    if (this.#anchorTopicReply.size > 2048) {
      const oldest = this.#anchorTopicReply.keys().next().value;
      if (oldest !== undefined) this.#anchorTopicReply.delete(oldest);
    }
    if (typeof key === 'string' && key.startsWith('group:')) {
      const chatId = key.split(':')[1];
      if (chatId) this.#groupChatIds.add(chatId);
    }
  }

  /** Whether a reply anchored on `replyTo` must ask Feishu to keep it in a topic. */
  #replyInThreadFor(replyTo) {
    // Topic membership is decided by the conversation shape alone (see
    // #rememberTopicReply): a manual-topic chat threads its replies even
    // when the 群话题回复 switch is off.
    return nonEmptyString(replyTo)
      && this.#anchorTopicReply.get(replyTo) === true;
  }

  /** Drop expired root candidates so a silently dropped reply cannot leak memory. */
  #pruneRootCandidates(now = Date.now()) {
    for (const [messageId, expiresAt] of this.#rootCandidates) {
      if (expiresAt <= now) this.#rootCandidates.delete(messageId);
    }
  }

  /** Track a main-feed root this bot will auto-open as a topic, bounded + TTL'd. */
  #rememberTopicRoot(messageId) {
    if (!nonEmptyString(messageId)) return;
    const now = Date.now();
    this.#pruneRootCandidates(now);
    this.#rootCandidates.delete(messageId);
    this.#rootCandidates.set(messageId, now + ROOT_CANDIDATE_TTL_MS);
    while (this.#rootCandidates.size > MAX_ROOT_CANDIDATES) {
      const oldest = this.#rootCandidates.keys().next().value;
      if (oldest === undefined) break;
      this.#rootCandidates.delete(oldest);
    }
  }

  /** Forget a root candidate once its topic opened or the reply degraded. */
  #forgetTopicRoot(messageId) {
    if (!nonEmptyString(messageId)) return;
    this.#rootCandidates.delete(messageId);
  }

  /** Persist thread_id once Feishu auto-opened a topic from a managed root. */
  async #registerTopicFromReply(replyTo, chatId, response) {
    await this.#registerTopicReply(replyTo, chatId, response?.data?.thread_id);
  }

  /**
   * Record the topic for a root this bot asked Feishu to open. The reply
   * response carries the thread_id in most cases; when it does not — we have
   * seen a topic come back without one — read it back from the message we
   * replied to. Feishu opened the topic either way, and a topic left
   * unrecorded would answer its follow-ups from the chat's own session instead
   * of the topic's.
   */
  async #registerTopicReply(rootMessageId, chatId, threadId) {
    const known = nonEmptyString(threadId);
    if (known) {
      await this.#registerTopicThreadId(known, rootMessageId, chatId);
      return;
    }
    await this.#ensureTopicRegistered(rootMessageId, chatId);
  }

  /**
   * Fallback for a threaded reply that reported no thread_id: ask Feishu which
   * topic the replied-to message now belongs to. Only runs while that message
   * is still a pending root candidate, so a topic already recorded — or a
   * conversation that has no topics at all — costs no extra API call.
   */
  async #ensureTopicRegistered(rootMessageId, chatId) {
    this.#pruneRootCandidates();
    if (!nonEmptyString(rootMessageId) || !this.#rootCandidates.has(rootMessageId)) return;
    const threadId = await this.#readTopicThreadId(rootMessageId);
    if (threadId) {
      await this.#registerTopicThreadId(threadId, rootMessageId, chatId);
      return;
    }
    // Still no topic: drop the candidate so a later addressed question opens a
    // fresh session rather than reusing a stale slot.
    this.#forgetTopicRoot(rootMessageId);
  }

  /** The topic a message belongs to, or null when it is not in one. */
  async #readTopicThreadId(messageId) {
    const read = this.#client?.im?.v1?.message?.get;
    if (typeof read !== 'function') return null;
    try {
      const response = await read({ path: { message_id: messageId } });
      if (response?.code && response.code !== 0) return null;
      const items = Array.isArray(response?.data?.items) ? response.data.items : [];
      const item = items.find((candidate) => nonEmptyString(candidate?.message_id) === messageId)
        ?? items[0];
      return nonEmptyString(item?.thread_id);
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] could not read the topic of a replied-to message:',
        error?.message ?? String(error),
      );
      return null;
    }
  }

  /** Persist thread_id when the reply anchor is a root this bot auto-opened. */
  async #registerTopicThreadId(threadId, rootMessageId, chatId) {
    this.#pruneRootCandidates();
    if (!threadId || !this.#rootCandidates.has(rootMessageId)) return;
    this.#rootCandidates.delete(rootMessageId);
    if (!chatId || typeof this.#state?.setTopic !== 'function') return;
    try {
      await this.#state.setTopic(threadId, { rootMessageId, chatId });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] failed to record managed topic:', error?.message ?? String(error));
    }
  }

  accept(event) {
    if (!this.#groupHistory || event?.message?.chat_type !== 'group') return this.#accept(event);
    const content = extractInboundMessage({ ...event, message: { ...event.message, mentions: [] } }, this.#client);
    const message = { ...content, kind: 'group', senderId: senderOpenId(event),
      senderIsBot: isBotSender(event) };
    return captureGroupHistory(this.#groupHistory, message, {
      channel: 'feishu', scope: this.#groupHistoryScope, groupId: event.message.chat_id,
      messageId: event.message.message_id, sentAt: Number(event.message.create_time),
      type: event.message.message_type, text: content.content,
      threadId: event.message.thread_id, replyToMessageId: event.message.parent_id,
      capability: '需授权 im:message.group_msg；授权采集不改变群回复模式。',
    }, { logger: this.#logger }).then(() => { event.groupHistory = message.groupHistory; return this.#accept(event); });
  }

  #accept(event) {
    if (this.#signal?.aborted) return Promise.resolve();
    const messageId = nonEmptyString(event?.message?.message_id);
    if (!messageId) return Promise.resolve();
    const addressed = this.#isAddressed(event);
    // Bot messages require a known, explicit group mention even in all-message mode.
    if (isBotSender(event) && (
      event?.message?.chat_type !== 'group'
      || !this.#botOpenId
      || !addressed
      || senderOpenId(event) === this.#botOpenId
    )) return Promise.resolve();
    if (!this.#accessPolicy && !isAllowedSender(event, this.#allowedSenderOpenIds)) {
      this.#status.messagesRejected += 1;
      this.#status.lastRejectedAt = new Date().toISOString();
      this.#logger.warn?.('[dsh-feishu] ignored a message from a sender outside the legacy allowlist');
      return Promise.resolve();
    }
    if (event?.message?.chat_type !== 'p2p'
      && this.#groupResponseMode === FEISHU_GROUP_RESPONSE_MODES.MENTION
      && !addressed) {
      return Promise.resolve();
    }
    if (this.#state.hasSeen(messageId) || this.#acceptedMessageIds.has(messageId)) {
      return Promise.resolve();
    }

    let key;
    try {
      key = this.#resolveKey(event);
    } catch {
      this.#status.messagesRejected += 1;
      this.#status.lastRejectedAt = new Date().toISOString();
      return Promise.resolve();
    }
    this.#rememberTopicReply(messageId, key);

    // One extraction for this message's text: a plain-text copy of this bot's
    // name in front of the body is removed here, so command recognition, the
    // permission gate and the prompt all see the same text.
    const commandMessage = extractInboundMessage(event, this.#client, {
      botNames: botNamesFor(event, this.#botOpenId),
    });
    const commandText = nonEmptyString(commandMessage.content) ?? '';
    const hasImages = hasInboundImages(commandMessage);
    const hasFiles = hasInboundFiles(commandMessage);
    const conversationType = event.message.chat_type === 'p2p' ? 'direct'
      : event.message.chat_type === 'group' ? 'group' : null;
    const access = evaluateInboundAccess(this.#accessPolicy, {
      conversationType,
      senderIds: senderOpenId(event),
      text: commandText,
      hasImages,
      hasFiles,
      isCommand: isSharedLocalCommand(commandText, {
        hasImages,
        hasFiles,
      }) || isFeishuLocalCommand(commandText, { hasImages, hasFiles })
        || (!hasImages && !hasFiles && NUMBER_REPLY.test(commandText) && this.#menus.has(key))
        // Opening the menu on a bare mention is the `/m` command by another
        // route, so it must clear the same command gate. Treating it as plain
        // chat let a sender without `canExecuteCommands` receive a menu that
        // carries workspace paths and other session titles.
        || isBareMentionMenuRequest(event, commandText, {
          hasImages,
          hasFiles,
          hasReply: hasReplyReference(commandMessage),
        }),
    });
    if (!access.allowed) {
      this.#acceptedMessageIds.set(messageId, null);
      return this.#finishAccessDecision(event, messageId, access);
    }
    // Register a managed-topic root only after access is allowed, so a
    // rejected or ignored question never reserves a candidate slot.
    if (this.#mentionTopicReply
      && !nonEmptyString(event?.message?.thread_id)
      && isTopicKey(key)
      && key.includes(':managed:')) {
      this.#rememberTopicRoot(messageId);
    }
    if (event.message.chat_type === 'p2p') {
      const chatId = nonEmptyString(event.message.chat_id);
      if (chatId) rememberConnectionTestTarget(this.#state, { chatId });
    }

    this.#acceptedMessageIds.set(messageId, captureContextEnhancement(
      this.#contextEnhancement,
      conversationType,
    ));
    const batchText = event.message.message_type === 'text'
      ? nonEmptyString(extractText(event)) ?? ''
      : '';
    const batchCommand = event.message.message_type === 'text'
      && isBatchInputCommand(batchText);
    const pending = this.#pendingInteractions.get(key);
    const batchStatus = this.#batchInputs.status(key);
    // 只有「可能被当作插话提交」的消息才把 OnIt 推迟到入队确认之后：其它消息
    // （排队模式、命令、审批、批量输入、附件等）仍在到达时立刻挂 OnIt，见下面
    // 各个会接走消息的分支里的 start() 兜底。
    const processingReaction = this.#beginReaction(messageId, {
      deferStart: normalizeBusyMessageMode(this.#harness?.currentBusyMessageMode?.()) === 'steer',
    });
    if (batchCommand && event.message.chat_type !== 'p2p') {
      return this.#finishBatchResult(
        event,
        messageId,
        processingReaction,
        { message: batchInputGroupUnsupportedMessage() },
      );
    }
    if (event.message.chat_type === 'p2p'
      && (batchCommand || batchStatus.phase === 'collecting')) {
      const exactBatchStart = /^\/batch$/iu.test(batchText);
      const result = exactBatchStart
        && batchStatus.phase === 'idle'
        && (this.#queues.has(key) || pending || this.#approvals.hasPending(key))
        ? { handled: true, kind: 'busy', message: batchInputBusyMessage() }
        : this.#batchInputs.handle(key, batchText, {
            plainText: event.message.message_type === 'text'
              && Boolean(batchText)
              && !hasReplyReference(commandMessage),
          });
      if (result.handled) {
        if (result.kind === 'submit') {
          const submissionEvent = {
            ...event,
            batchSubmission: { token: result.token, title: result.title },
            message: {
              ...event.message,
              message_type: 'text',
              content: JSON.stringify({ text: result.prompt }),
              mentions: [],
              // The submission is exactly the collected text, so quoting the
              // message that carried /send must not attach it to the batch.
              parent_id: undefined,
              root_id: undefined,
            },
          };
          return this.#enqueueMessage(
            submissionEvent,
            messageId,
            key,
            processingReaction,
          );
        }
        return this.#finishBatchResult(
          event,
          messageId,
          processingReaction,
          result,
        );
      }
    }
    // Card commands (/m, /help, /status, etc.) bypass the queue so they
    // respond immediately even when a harness task is still streaming.
    if (CARD_COMMAND.test(commandText)) {
      processingReaction?.start?.();
      const processing = Promise.resolve()
        .then(() => this.#handle(event, key, { alreadyRecorded: false }))
        .then(() => this.#finishReaction(messageId, processingReaction, 'DONE'))
        .catch((error) => this.#handleMessageFailure(
          event,
          messageId,
          processingReaction,
          error,
          key,
        ))
        .finally(() => this.#acceptedMessageIds.delete(messageId));
      return processing;
    }
    const commandRunner = isHistoryCommand(commandText) ? runHistoryCommand
      : isPermissionCommand(commandText) ? runPermissionCommand
      : hasInboundFiles(commandMessage) ? null : isControlCommand(commandText)
      ? runControlCommand
      : (isModelCommand(commandText)
          ? runModelCommand
          : (isPresetCommand(commandText) ? runPresetCommand : null));
    // In all-message group mode, history must still be refused locally rather
    // than becoming a normal prompt when no mention is present.
    if (commandRunner && (addressed || commandRunner === runHistoryCommand)) {
      const processing = this.#processFastCommand(
        event,
        messageId,
        key,
        commandMessage,
        commandRunner,
        { reaction: processingReaction },
      );
      let current;
      current = processing
        // 被接受的 `/steer`：提交身份已登记，表情等运行中的回合读走它再切完成。
        .then((result) => (result?.steered === true
          ? undefined
          : this.#finishReaction(messageId, processingReaction, 'DONE')))
        .catch((error) => this.#handleMessageFailure(
          event,
          messageId,
          processingReaction,
          error,
          key,
        ))
        .finally(() => {
          this.#acceptedMessageIds.delete(messageId);
          this.#commandTasks.delete(current);
        });
      this.#commandTasks.add(current);
      return current;
    }
    if (!hasImages && this.#isResolvedQuestionReply(event, key)) {
      processingReaction?.start?.();
      const current = Promise.resolve()
        .then(() => this.#discardResolvedInteractionReply(event, messageId))
        .then(() => this.#finishReaction(messageId, processingReaction, 'DONE'))
        .catch((error) => this.#handleMessageFailure(
          event,
          messageId,
          processingReaction,
          error,
          key,
        ))
        .finally(() => this.#acceptedMessageIds.delete(messageId));
      return current;
    }
    const approvalReply = this.#approvals.claimReply({
      key,
      actor: senderOpenId(event),
      messageId,
      text: extractText(event) ?? '',
      addressed,
      hasPendingQuestion: Boolean(pending),
      questionCompletion: pending?.submitting || pending?.claimedReplyMessageId
        ? pending.queue
        : null,
      isQuestionPending: () => this.#pendingInteractions.has(key),
      send: (text) => this.#send(event.message.chat_id, text, { replyTo: event.message.message_id }),
    });
    if (approvalReply) {
      processingReaction?.start?.();
      const processing = approvalReply.process(async () => {
        if (this.#state.hasSeen(messageId)) return false;
        await this.#state.markSeen(messageId);
        this.#status.lastMessageAt = new Date().toISOString();
        this.#status.messagesReceived += 1;
        return true;
      });
      let current;
      current = processing
        .then(() => this.#finishReaction(messageId, processingReaction, 'DONE'))
        .catch((error) => this.#handleMessageFailure(
          event,
          messageId,
          processingReaction,
          error,
          key,
        ))
        .finally(() => {
          this.#acceptedMessageIds.delete(messageId);
          this.#interactionTasks.delete(current);
        });
      this.#interactionTasks.add(current);
      return current;
    }
    // 群/话题里对提问卡的引用回复带话题维度（:thread:/:managed:），直接查
    // #pendingInteractions 命不中挂在该群 scope key 的待答；引用锚点是活提问卡
    // 时把作答路由回原 pending。answerKey 保持原 pending 的 key：#send/#sendCard
    // 与已答回写都以 pending 自己的会话为准，而普通的队外消息仍按消息自己的
    // key 入队（本分支的提前 return 都用 key）。
    const questionReply = pending ? null : this.#pendingQuestionReply(event);
    const answerPending = pending ?? questionReply?.pending ?? null;
    const answerKey = pending ? key : (questionReply?.key ?? key);
    if (answerPending && senderOpenId(event) !== answerPending.actor && !answerPending.groupAnswer) {
      return this.#enqueueMessage(event, messageId, key, processingReaction);
    }
    if (answerPending && hasImages) {
      processingReaction?.start?.();
      // 群目标的交互提问只收按钮/文字作答：成员发来的图片按普通消息排队，
      // 不得像单聊发起者那样中断提问去 /stop（会停掉别人会话的问题）。
      if (answerPending.groupAnswer) {
        return this.#enqueueMessage(event, messageId, key, processingReaction);
      }
      const previous = answerPending.queue ?? Promise.resolve();
      const interruption = previous.catch(() => undefined)
        .then(() => this.#interruptQuestionForImage(event, answerKey, answerPending))
        .finally(() => {
          if (answerPending.queue === interruption) answerPending.queue = null;
          this.#interactionTasks.delete(interruption);
        });
      answerPending.queue = interruption;
      this.#interactionTasks.add(interruption);
      // Reserve the image's FIFO position before stopping releases the original turn.
      return this.#enqueueMessage(event, messageId, key, processingReaction);
    }
    if (answerPending?.submitting || answerPending?.claimedReplyMessageId) {
      return this.#enqueueMessage(event, messageId, key, processingReaction);
    }
    if (answerPending) {
      processingReaction?.start?.();
      if (canClaimInteractionReply(event, answerPending)) answerPending.claimedReplyMessageId = messageId;
      const previous = answerPending.queue ?? Promise.resolve();
      const processing = previous
        .catch(() => undefined)
        .then(() => this.#processInteractionReply(
          event,
          messageId,
          answerKey,
          answerPending,
          processingReaction,
        ));
      answerPending.queue = processing;

      const releaseInteraction = () => {
        if (answerPending.claimedReplyMessageId === messageId) {
          answerPending.claimedReplyMessageId = null;
        }
        if (answerPending.queue === processing) answerPending.queue = null;
      };
      let current;
      current = processing
        .then(
          () => {
            releaseInteraction();
            return this.#finishReaction(messageId, processingReaction, 'DONE');
          },
          (error) => {
            releaseInteraction();
            return this.#handleMessageFailure(
              event,
              messageId,
              processingReaction,
              error,
              key,
            );
          },
        )
        .finally(() => {
          releaseInteraction();
          this.#acceptedMessageIds.delete(messageId);
          this.#interactionTasks.delete(current);
        });
      this.#interactionTasks.add(current);
      return current;
    }
    return this.#busyMessages.dispatch({
      key, messageId, text: commandText,
      eligible: () => event.message.message_type === 'text' && !hasImages && !hasFiles
        && !hasReplyReference(commandMessage) && !isFeishuLocalCommand(commandText)
        && !(NUMBER_REPLY.test(commandText) && this.#menus.has(key))
        && canAutomaticallySteer(this.#accessPolicy, conversationType, senderOpenId(event)),
      harness: this.#harness, state: this.#state, status: this.#status,
      signal: this.#signal, control: { owner: this, key }, logger: this.#logger,
      acceptedMessageIds: this.#acceptedMessageIds,
      pendingInteraction: () => this.#pendingInteractions.has(key) || this.#approvals.hasPending(key),
      enhancement: {
        snapshot: this.#acceptedMessageIds.get(messageId),
        source: () => ({ channel: 'feishu', senderId: senderOpenId(event),
          chatId: event.message.chat_id, threadId: event.message.thread_id }),
      },
      isQueued: () => this.#queues.has(key),
      enqueue: (options) => this.#enqueueMessage(event, messageId, key, processingReaction, options),
      send: (reply) => this.#send(event.message.chat_id, reply, { replyTo: messageId }),
      queueContext: () => queueContextFor(this.#harness, key, {
        botName: this.#botName ?? t('{label}机器人', { label: t('飞书') }),
      }),
      presentQueueNotice: ({ entry, fields }) => this.#presentQueueNotice({
        entry, fields, chatId: event.message.chat_id, replyTo: messageId,
        reaction: processingReaction,
      }),
      reaction: processingReaction,
      onSteered: (info) => this.#trackSteerReceipt({
        ...info,
        key,
        messageId,
        chatId: event.message.chat_id,
        reaction: processingReaction,
      }),
      onError: (error) => this.#handleMessageFailure(event, messageId, processingReaction, error, key),
    });
  }

  #finishBatchResult(event, messageId, processingReaction, result) {
    processingReaction?.start?.();
    let current;
    current = Promise.resolve()
      .then(async () => {
        if (this.#state.hasSeen(messageId)) return;
        await this.#state.markSeen(messageId);
        this.#status.lastMessageAt = new Date().toISOString();
        this.#status.messagesReceived += 1;
        if (result?.message) await this.#send(event.message.chat_id, result.message, { replyTo: event.message.message_id });
        this.#status.lastError = null;
      })
      .then(() => this.#finishReaction(messageId, processingReaction, 'DONE'))
      .catch((error) => this.#handleMessageFailure(
        event,
        messageId,
        processingReaction,
        error,
        key,
      ))
      .finally(() => {
        this.#acceptedMessageIds.delete(messageId);
        this.#commandTasks.delete(current);
      });
    this.#commandTasks.add(current);
    return current;
  }

  #logAccessDenied(conversationType, reason) {
    this.#logger.info?.('[dsh-feishu] inbound access denied', {
      botId: this.#accessPolicy?.botId,
      conversationType,
      reason,
    });
  }

  #finishAccessDecision(event, messageId, access) {
    let current;
    current = Promise.resolve().then(async () => {
      if (this.#state.hasSeen(messageId)) return;
      await this.#state.markSeen(messageId);
      this.#logAccessDenied(event.message.chat_type === 'p2p' ? 'direct' : 'group', access.reason);
      if (access.reason === 'command-not-allowed') {
        this.#status.lastMessageAt = new Date().toISOString();
        this.#status.messagesReceived += 1;
        await this.#send(
          event.message.chat_id,
          t(COMMAND_PERMISSION_DENIED_MESSAGE),
          { replyTo: event.message.message_id },
        );
        this.#status.messagesReplied += 1;
        this.#status.lastReplyAt = new Date().toISOString();
      } else {
        this.#status.messagesRejected += 1;
        this.#status.lastRejectedAt = new Date().toISOString();
      }
      this.#status.lastError = null;
    }).catch((error) => {
      if (this.#signal?.aborted) return;
      this.#status.lastError = error?.message ?? String(error);
      this.#logger.warn?.('[dsh-feishu] failed to apply inbound access policy');
    }).finally(() => {
      this.#acceptedMessageIds.delete(messageId);
      this.#commandTasks.delete(current);
    });
    this.#commandTasks.add(current);
    return current;
  }

  #enqueueMessage(event, messageId, key, processingReaction, {
    releaseMessageId = true,
    alreadyRecorded = false,
    finalize = true,
    queueEntry = null,
  } = {}) {
    processingReaction?.start?.();
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const work = previous
      .catch(() => undefined)
      .then(async () => {
        // A queued message may have been injected as guidance or cancelled
        // while it waited: decide synchronously (or wait for an in-flight
        // steer attempt) before starting a turn for it.
        if (queueEntry) {
          const decision = await queueEntry.prepareRun();
          if (decision === 'skip') return null;
        }
        return this.#handle(event, key, { alreadyRecorded });
      });
    const settled = finalize
      ? work
        .then(async (receipt) => {
          // 一条消息只能有一个表情结算者：排队消息的「插入当前任务」被接受后，
          // 它的表情由回执表在被消费时结算；队列链在这里（通常是前一个回合结束
          // 时）必须让位，否则就是用户看到的「回合完成才有表情」。
          if (!this.#steerReceipts.isTracked(messageId)) {
            await this.#finishReaction(messageId, processingReaction, 'DONE');
          }
          return receipt;
        })
        .catch((error) => this.#handleMessageFailure(
          event,
          messageId,
          processingReaction,
          error,
          key,
        ))
      : work;
    let current;
    current = settled.finally(() => {
      if (releaseMessageId) this.#acceptedMessageIds.delete(messageId);
      if (this.#queues.get(key) === current) this.#queues.delete(key);
    });
    this.#queues.set(key, current);
    return current;
  }

  #recordFailure(error, {
    logLabel = 'operation',
    logLevel = 'warn',
    userMessage,
    reason,
    conversationKey = null,
  } = {}) {
    this.#status.lastError = error?.message ?? String(error);
    const failure = setLastMessageFailure(this.#status, error, { userMessage, reason });
    const diagnostic = messageFailureDiagnostic(error, failure);
    this.#logger?.[logLevel]?.(
      `[dsh-feishu] ${logLabel} failed [${failure.referenceId}]:`,
      diagnostic,
    );
    // F5：单行结构化宿主日志（对齐 delivery-failure-log 的做法），保证用户
    // 报回的 MF- 参考号可以按行 grep 追溯：会话、阶段、提交状态、错误码与
    // 原因一应俱全，不再只有 IM 侧文案。按仓库安全准则不拷贝异常原文。
    const evidence = extractConnectionEvidence(error);
    this.#logger?.[logLevel]?.(`[dsh-im:feishu] ${logLabel} failed [${failure.referenceId}] ${JSON.stringify({
      conversationKey,
      sessionId: evidence.correlation.sessionId
        ?? (typeof diagnostic?.details?.sessionId === 'string' ? diagnostic.details.sessionId : null),
      promptRpcId: evidence.correlation.promptRpcId ?? null,
      stage: evidence.details.stage ?? null,
      submissionState: evidence.details.submissionState ?? null,
      code: failure.code,
      reason: failure.reason,
      referenceId: failure.referenceId,
      signalAborted: Boolean(this.#signal?.aborted),
      time: new Date().toISOString(),
    })}`);
    return failure;
  }

  async #sendFailure(chatId, error, options = {}) {
    const failure = this.#recordFailure(error, options);
    const text = options.appendMessage
      ? `${messageFailureText(failure)}\n\n${options.appendMessage}`
      : messageFailureText(failure);
    await this.#send(chatId, text, { replyTo: options.replyTo }).catch(() => undefined);
    return failure;
  }

  async #handleMessageFailure(event, messageId, processingReaction, error, key = null) {
    if (error?.code === 'turn-stopped') {
      await this.#removeProcessingReaction(messageId, processingReaction);
      if (error?.batchInputMessage) {
        await this.#send(event.message.chat_id, error.batchInputMessage, { replyTo: event.message.message_id }).catch(() => undefined);
      }
      return;
    }
    if (this.#signal?.aborted) {
      await this.#removeProcessingReaction(messageId, processingReaction);
      return;
    }
    const userMessage = inboundFileUserMessage(error)
      ?? imagePromptUserMessage(error);
    const failure = this.#recordFailure(error, {
      logLabel: 'message handling',
      logLevel: 'error',
      userMessage,
      reason: imagePromptDiagnostic(error)?.reason,
      conversationKey: key,
    });
    await this.#finishReaction(messageId, processingReaction, 'ERROR');
    const failureText = error?.batchInputMessage
      ? `${messageFailureText(failure)}\n\n${error.batchInputMessage}`
      : messageFailureText(failure);
    // 可操作类失败（回复超时/未确认提交/瞬时故障）改成带按钮的卡片，用户不必
    // 自己记命令；卡片发不出去时逐字回落到原来的纯文本回执，语义不变。
    const presented = await this.#presentFailureCard({
      event,
      messageId,
      key,
      failure,
      text: failureText,
    });
    if (presented) return;
    await this.#send(
      event.message.chat_id,
      failureText,
      { replyTo: event.message.message_id },
    ).catch(() => undefined);
  }

  /**
   * Present one actionable failure as a card carrying 重发/任务过程/查看状态/停止.
   *
   * Returns false — never throws — whenever the card cannot be presented
   * (ineligible failure code, no chat, no original message, a send failure), so
   * the caller keeps sending the plain text receipt it always sent. The original
   * inbound event is kept on the route: 重发 replays exactly that message through
   * the normal pipeline, which is what makes a resend queue behind a running
   * turn instead of starting a duplicate one.
   */
  async #presentFailureCard({ event, messageId, key, failure, text }) {
    if (!isActionableFailure(failure)) return false;
    const chatId = nonEmptyString(event?.message?.chat_id);
    const inboundMessageId = nonEmptyString(event?.message?.message_id);
    const conversationKey = nonEmptyString(key);
    if (!chatId || !inboundMessageId || !conversationKey) return false;
    // 原消息带图片/文件时不给「重发」：附件有自己的 TTL，重放会静默丢附件。
    const resendable = !hasInboundImages(extractInboundMessage(event, this.#client, {
      botNames: botNamesFor(event, this.#botOpenId),
    })) && !hasInboundFiles(extractInboundMessage(event, this.#client, {
      botNames: botNamesFor(event, this.#botOpenId),
    }));
    // 「可能仍在运行」= 这个会话还有后台延迟交付任务在等结果（MODEL_REPLY_TIMEOUT
    // 在失败上抛前就已登记）。据此预告「重发会先排队」，而不是让人以为会并发
    // 跑两份；查不到就不猜，按「立即重发」写。
    let running = false;
    try {
      const pending = typeof this.#deferred.pendingFor === 'function'
        ? await this.#deferred.pendingFor(conversationKey)
        : [];
      running = Array.isArray(pending) && pending.length > 0;
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] could not read pending background tasks for a failure receipt:',
        error?.message ?? String(error));
    }
    let nonce;
    try {
      nonce = this.#failureCards.issue({
        conversationKey: `failure:${conversationKey}:${inboundMessageId}`,
        kind: 'failure',
        supersede: false,
        payload: {},
      }).nonce;
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] could not issue a failure receipt card:',
        error?.message ?? String(error));
      return false;
    }
    const buttons = failureCardButtonSpecs(failure, { resendable }).map((button) => ({
      label: button.label,
      style: button.style,
      kind: 'callback',
      data: encodeFailureCardAction(nonce, button.action),
    }));
    let cardMessageId;
    try {
      cardMessageId = await this.#sendCard(chatId, notificationCard({
        text: failureCardText(failure, { resendable, running }),
        buttons,
      }), { replyTo: inboundMessageId });
    } catch (error) {
      this.#failureCards.settle(nonce, ACTION_CARD_STATUS.REVOKED);
      this.#logger.warn?.('[dsh-feishu] could not send a failure receipt card; sending text instead:',
        error?.message ?? String(error));
      return false;
    }
    const cardId = nonEmptyString(cardMessageId);
    if (!cardId) {
      this.#failureCards.settle(nonce, ACTION_CARD_STATUS.REVOKED);
      return false;
    }
    this.#failureCardRoutes.set(nonce, {
      nonce,
      chatId,
      messageId: cardId,
      key: conversationKey,
      failure,
      resendable,
      text,
      event,
      inboundMessageId,
      // 重发用的是「这条消息还是原来那条」：记下原始入站 id，重复点按由
      // registry 的首按领取挡住，不会重复提交。
      createdAt: Date.now(),
    });
    this.#pruneFailureCards();
    return true;
  }

  #pruneFailureCards() {
    for (const [nonce, route] of this.#failureCardRoutes) {
      if (route.createdAt + FAILURE_CARD_ROUTE_TTL_MS > Date.now()) continue;
      this.#failureCards.settle(nonce, ACTION_CARD_STATUS.EXPIRED);
      this.#failureCardRoutes.delete(nonce);
    }
    while (this.#failureCardRoutes.size > MAX_FAILURE_CARD_ROUTES) {
      const oldest = this.#failureCardRoutes.keys().next().value;
      if (oldest === undefined) break;
      this.#failureCardRoutes.delete(oldest);
    }
  }

  /**
   * One failure-receipt press. The shared registry claims the first tap before
   * the first `await`; every branch then re-checks live state and answers with
   * an explicit text instead of failing silently.
   */
  async #handleFailureCardPress(event, { parsed, messageId, operatorOpenId }) {
    const route = this.#failureCardRoutes.get(parsed.nonce) ?? null;
    const chatId = route?.chatId
      ?? nonEmptyString(event?.context?.open_chat_id)
      ?? nonEmptyString(event?.open_chat_id)
      ?? nonEmptyString(event?.chat_id);
    const conversationType = route?.key?.startsWith('p2p:') ? 'direct'
      : route?.key?.startsWith('group:') ? 'group' : null;
    // 与排队回执同一口径：重发等价于「再发一条消息」，状态/停止等价于命令。
    const isCommand = parsed.action === FAILURE_CARD_ACTIONS.STATUS
      || parsed.action === FAILURE_CARD_ACTIONS.STOP;
    const access = this.#accessPolicy
      ? evaluateInboundAccess(this.#accessPolicy, {
        conversationType,
        senderIds: [operatorOpenId],
        text: parsed.action === FAILURE_CARD_ACTIONS.STOP ? '/stop' : '/status',
        isCommand,
      })
      : { allowed: true };
    const notify = async (text) => {
      if (!chatId || !text) return;
      try {
        await this.#send(chatId, text, { replyTo: messageId ?? route?.messageId ?? null });
      } catch (error) {
        this.#logger.error?.('[dsh-feishu] could not deliver a failure receipt notice:',
          error?.message ?? String(error));
      }
    };
    const claim = this.#failureCards.claim(parsed.nonce);
    if (claim.status !== ACTION_CARD_STATUS.ACTIVE) {
      await notify(failureCardClaimNotice(claim.status));
      return {};
    }
    if (access.allowed === false) {
      this.#failureCards.releaseClaim(parsed.nonce);
      await notify(failureCardActionText(parsed.action, 'denied'));
      return {};
    }
    if (!route) {
      this.#failureCards.settle(parsed.nonce, ACTION_CARD_STATUS.STALE);
      await notify(failureCardActionText(parsed.action, 'missing'));
      return {};
    }
    try {
      const action = parsed.action;
      if (action === FAILURE_CARD_ACTIONS.RESEND) {
        this.#failureCards.settle(parsed.nonce, ACTION_CARD_STATUS.RESOLVED);
        if (!route.resendable) {
          await notify(failureCardActionText(action, 'not-resendable', { resendable: false }));
          return {};
        }
        const queued = this.#queues.has(route.key);
        // 与普通入站完全同一条管线：忙就排队（并出排队回执），空闲就直接开始。
        void this.#enqueueMessage(route.event, route.inboundMessageId, route.key, NOOP_REACTION, {
          alreadyRecorded: true,
        }).catch((error) => {
          this.#logger.error?.('[dsh-feishu] failure receipt resend failed:',
            error?.message ?? String(error));
        });
        await notify(failureCardActionText(action, queued ? 'queued' : 'started'));
        return {};
      }
      if (action === FAILURE_CARD_ACTIONS.PROGRESS) {
        this.#failureCards.settle(parsed.nonce, ACTION_CARD_STATUS.RESOLVED);
        const pending = typeof this.#deferred.pendingFor === 'function'
          ? (await this.#deferred.pendingFor(route.key)) ?? []
          : [];
        const attempts = pending.reduce((total, entry) => total
          + (Number.isFinite(entry?.attempts) ? entry.attempts : 0), 0);
        await notify(failureProgressText({
          pending: pending.length,
          since: Number.isFinite(pending[0]?.createdAt) ? pending[0].createdAt : null,
          attempts,
        }));
        return {};
      }
      if (action === FAILURE_CARD_ACTIONS.STATUS) {
        this.#failureCards.settle(parsed.nonce, ACTION_CARD_STATUS.RESOLVED);
        await this.#showStatusText(route.key, chatId, messageId ?? route.messageId);
        return {};
      }
      if (action === FAILURE_CARD_ACTIONS.STOP) {
        this.#failureCards.settle(parsed.nonce, ACTION_CARD_STATUS.RESOLVED);
        // 复用 /stop：先停前台回合，再回落到后台延迟交付任务，文案与命令一致。
        const result = await runControlCommand('/stop', this.#harness, this.#state, route.key, {
          signal: this.#signal,
          control: { owner: this, key: route.key },
          deferredDelivery: this.#deferred,
        });
        for (const reply of result?.messages ?? [result?.message]) {
          if (reply) await notify(reply);
        }
        return {};
      }
      this.#failureCards.releaseClaim(parsed.nonce);
      await notify(failureCardActionText(action, 'unknown-action'));
      return {};
    } catch (error) {
      this.#failureCards.releaseClaim(parsed.nonce);
      this.#logger.error?.('[dsh-feishu] failure receipt action failed:',
        `action=${parsed.action}`, `key=${route.key}`,
        `error=${error?.code ?? error?.message ?? String(error)}`);
      await notify(failureCardActionText(parsed.action, 'error'));
      return {};
    }
  }

  async waitForIdle() {
    await this.#busyMessages.whenIdle();
    // Drain to a fixed point: awaited work can register compensation or
    // another serialized tail before it settles.
    for (;;) {
      await this.#deferred.whenIdle();
      const tasks = [
        ...this.#queues.values(),
        ...[...this.#pendingInteractions.values()].flatMap((pending) => (
          pending.queue ? [pending.queue] : []
        )),
        ...this.#interactionTasks,
        ...this.#commandTasks,
        ...this.#cardActionTasks,
        ...this.#eventTails.values(),
        ...[...this.#pendingCompensations.values()].map((pending) => pending.promise),
        ...this.#routePersists,
      ];
      if (tasks.length === 0) return;
      await Promise.allSettled(tasks);
      await this.#deferred.whenIdle();
      if (this.#queues.size === 0
        && this.#interactionTasks.size === 0
        && this.#commandTasks.size === 0
        && this.#cardActionTasks.size === 0
        && this.#eventTails.size === 0
        && this.#pendingCompensations.size === 0
        && this.#routePersists.size === 0
        && ![...this.#pendingInteractions.values()].some((pending) => pending.queue)) return;
    }
  }


  // ── Notification action cards (phase 2) ──────────────────────────────────

  /**
   * Render and send one notification as a Feishu interactive card carrying the
   * notification's action buttons. `payload.actions` arrives already normalized
   * by the Host delivery service; this method only handles presentation,
   * nonce registration and the messageId → route bookkeeping.
   *
   * Returns null — never throws — when the card cannot be presented (no
   * buttons, no target, oversized body, no message id): the delivery layer then
   * falls back to the existing markdown send, buttons dropped, body unchanged.
   * Only an actual send failure throws, after retiring the nonce, so the
   * caller's fallback can never leave a pressable keyboard behind.
   */
  async sendProactiveCard(target, payload = {}, options = {}) {
    options.signal?.throwIfAborted();
    // IM 来源通知：按宿主给的话题维度还原锚点，把通知卡 reply_in_thread 送回
    // /new 创建的话题；解析不出时 replyTo 为 null，保持聊天级新消息（原行为）。
    const originTopic = options?.originTopic;
    const replyTo = originTopic
      ? nonEmptyString(this.#armOriginTopicReply({
        topicKey: originTopic.conversationKey,
        ...(typeof originTopic.rootMessageId === 'string' && originTopic.rootMessageId
          ? { topicRootMessageId: originTopic.rootMessageId } : {}),
        ...(typeof originTopic.threadId === 'string' && originTopic.threadId
          ? { topicThreadId: originTopic.threadId } : {}),
      }))
      : null;
    const actions = payload?.actions;
    const buttons = Array.isArray(actions?.buttons) ? actions.buttons : [];
    const text = typeof payload?.text === 'string' ? payload.text : '';
    const notificationId = typeof actions?.notificationId === 'string' && actions.notificationId
      ? actions.notificationId
      : (typeof payload?.notificationId === 'string' && payload.notificationId
        ? payload.notificationId : null);
    const route = notificationTargetOf(target);
    if (!notificationId || !route || !text || buttons.length === 0) return null;
    // notice 与按钮同卡：有结构化通知时用 severity 样式卡承载按钮，否则保持
    // 既有的纯正文通知卡（两条线各自的历史形态都不变）。
    const notice = validNotice(payload?.notice) ? payload.notice : null;
    // A body this large keeps the existing markdown path: the buttons are lost,
    // but a card that might exceed Feishu's payload budget never throws.
    if (text.length > FEISHU_NOTIFICATION_CARD_MAX_CHARS) return null;
    const ttlMs = Number.isFinite(actions?.ttlMs) && actions.ttlMs > 0 ? actions.ttlMs : undefined;
    const sessionId = typeof actions?.sessionId === 'string' ? actions.sessionId : null;
    // Stable per target: a repeated notification never shares a nonce, while the
    // route key stays greppable as `notif:<notificationId>:<botId>:<targetId>`.
    const key = nonEmptyString(options.key)
      ?? `notif:${notificationId}:${this.#botId ?? 'bot'}:${nonEmptyString(target?.targetId) ?? route.receiveId}`;
    const entry = this.#notificationCards.issue({
      conversationKey: key,
      kind: 'notification',
      // Notifications stack: two finished turns must both stay pressable.
      supersede: false,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      payload: {
        notificationId, buttons, sessionId, text, messageId: null, ...(notice ? { notice } : {}),
      },
    });
    let messageId;
    const cardButtons = this.#notificationCardButtons({ nonce: entry.nonce, buttons });
    try {
      messageId = await this.#sendCard(route.receiveId, notice
        ? noticeCard(notice, { buttons: cardButtons })
        : notificationCard({ text, buttons: cardButtons }),
      { key, receiveIdType: route.receiveIdType, ...(replyTo ? { replyTo } : {}) });
    } catch (error) {
      // The keyboard never became visible: retire the nonce so a replayed press
      // gets the shared "unknown" notice instead of a ghost dispatch.
      this.#notificationCards.settle(entry.nonce, ACTION_CARD_STATUS.REVOKED);
      throw error;
    }
    const cardMessageId = nonEmptyString(messageId);
    if (!cardMessageId) {
      // Without a message id the card can never be edited or retired later.
      this.#notificationCards.settle(entry.nonce, ACTION_CARD_STATUS.REVOKED);
      return null;
    }
    entry.payload.messageId = cardMessageId;
    this.#rememberNotificationCard(entry.nonce, {
      nonce: entry.nonce,
      notificationId,
      key,
      chatId: route.receiveId,
      targetKind: target?.kind ?? null,
      messageId: cardMessageId,
      buttons,
      text,
      ...(notice ? { notice } : {}),
      retired: false,
    });
    return {
      sent: true,
      messageId: cardMessageId,
      cardRef: { nonce: entry.nonce, notificationId, messageId: cardMessageId },
    };
  }

  /**
   * Rewrite or retire one previously delivered notification card. `text`
   * replaces the body (receipt append), `retireKeyboard: true` drops the
   * button area without touching the body — the sibling retirement of a
   * multi-target fan-out uses exactly that. An unknown card answers
   * `updated: false` instead of guessing a target.
   */
  async editProactiveCard(cardRef, payload = {}, options = {}) {
    options.signal?.throwIfAborted();
    const nonce = nonEmptyString(cardRef?.nonce);
    const record = nonce ? this.#notificationCardRoutes.get(nonce) : null;
    if (!record) return { updated: false };
    const messageId = nonEmptyString(cardRef?.messageId) ?? record.messageId;
    return {
      updated: await this.#editNotificationCard(record, messageId, {
        text: typeof payload?.text === 'string' ? payload.text : undefined,
        retireKeyboard: payload?.retireKeyboard === true,
      }),
    };
  }

  /** Encode one record's buttons into `nx1|<nonce>|<actionId>` callback values. */
  #notificationCardButtons(record) {
    return (Array.isArray(record?.buttons) ? record.buttons : []).map((button) => ({
      label: button.label,
      style: button.style,
      kind: button.kind,
      ...(typeof button.url === 'string' ? { url: button.url } : {}),
      data: NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({
        nonce: record.nonce,
        action: button.id,
      }),
    }));
  }

  /**
   * Rebuild one notification card and patch it in place. `text` empty keeps the
   * stored body; `retireKeyboard` renders the card without any button row.
   */
  async #editNotificationCard(record, messageId, { text, retireKeyboard = false } = {}) {
    const targetMessageId = nonEmptyString(messageId) ?? record?.messageId;
    if (!record || !targetMessageId) return false;
    const nextText = typeof text === 'string' && text ? text : record.text;
    let cardJson;
    try {
      const buttons = retireKeyboard ? [] : this.#notificationCardButtons(record);
      // 带样式卡的通知在改写/退役按钮时沿用同一张样式卡，只换正文与按钮区，
      // 不让卡片在改写后退化成灰底裸卡。
      cardJson = validNotice(record.notice)
        ? noticeCard({ ...record.notice, body: nextText }, { buttons })
        : notificationCard({ text: nextText, buttons });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] could not rebuild a notification card:', error?.message ?? error);
      return false;
    }
    const patched = await this.#patchCardMessage(record.chatId, targetMessageId, cardJson);
    if (!patched) return false;
    if (typeof text === 'string' && text) record.text = text;
    if (retireKeyboard) record.retired = true;
    return true;
  }

  async #editNotificationCardByNonce(nonce, messageId, { text, retireKeyboard } = {}) {
    const record = this.#notificationCardRoutes.get(nonce);
    if (!record) return false;
    return this.#editNotificationCard(record, messageId, { text, retireKeyboard });
  }

  /** Retire the keyboards of the sibling cards fanned out for one notification. */
  async #retireNotificationCards(notificationId, exceptNonce = null) {
    if (typeof notificationId !== 'string' || !notificationId) return;
    for (const nonce of this.#notificationCardsByNotice.get(notificationId) ?? []) {
      if (nonce === exceptNonce) continue;
      const record = this.#notificationCardRoutes.get(nonce);
      if (!record || record.retired) continue;
      try {
        await this.#editNotificationCard(record, record.messageId, { retireKeyboard: true });
      } catch (error) {
        // One failed sibling must not break the pressed card's receipt.
        this.#logger.warn?.(
          '[dsh-feishu] could not retire a sibling notification card:',
          error?.message ?? error,
        );
      }
    }
  }

  #rememberNotificationCard(nonce, record) {
    this.#notificationCardRoutes.set(nonce, record);
    const siblings = this.#notificationCardsByNotice.get(record.notificationId) ?? new Set();
    siblings.add(nonce);
    this.#notificationCardsByNotice.set(record.notificationId, siblings);
    // Drop bookkeeping whose registry entry is already gone (TTL/capacity).
    for (const [key, value] of this.#notificationCardRoutes) {
      if (this.#notificationCards.get(key)) continue;
      this.#notificationCardRoutes.delete(key);
      this.#notificationCardsByNotice.get(value.notificationId)?.delete(key);
    }
    for (const [id, nonces] of this.#notificationCardsByNotice) {
      if (nonces.size === 0) this.#notificationCardsByNotice.delete(id);
    }
  }

  /** The live provider for one press, if the Host registry is wired. */
  #notificationProviderFor(owner) {
    const lookup = this.#resolveNotificationProvider;
    if (typeof lookup !== 'function') return null;
    try {
      return lookup(owner) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Replay one whitelisted notification command exactly like the typed
   * command: the shared command table is the only source of texts, so a button
   * can never express anything a user could not type. Unknown texts are
   * ignored (the pipeline already proved they came from our table).
   */
  async #replayNotificationCommand(commandText, { chatId, key, messageId, actor = null } = {}) {
    if (typeof commandText !== 'string' || !commandText) return;
    if (!chatId || !key) return;
    if (commandText === '/status') {
      await this.#showStatusText(key, chatId, messageId);
      return;
    }
    if (commandText === '/menu') {
      await this.#sendMenuCard(key, chatId, { replyTo: messageId });
      return;
    }
    if (commandText === '/help') {
      await this.#send(chatId, menuHelpText(), { replyTo: messageId });
      return;
    }
    if (/^\/session(?:\s|$)/iu.test(commandText)) {
      const result = await runWorkspaceCommand(
        commandText, this.#harness, key, {
          ...this.#workspaceCommandOptions(key),
          privateChat: this.#isPrivateChatKey(key),
          // 通知卡按钮复放的 /session 也是「采纳会话 = 切换工作区」：
          // 与其它卡片入口共用同一份判定（私聊主界面的 managed 话题键连
          // chat 级 scope key 一起清），这里同样拿不到原始事件。
          clearScopes: this.#workspaceSwitchClearScopes(key),
          ...(chatId ? { actorChatId: String(chatId) } : {}),
          ...(messageId ? { actorMessageId: String(messageId) } : {}),
        },
      );
      for (const reply of result?.messages ?? [result?.message]) {
        if (reply) await this.#send(chatId, reply, { replyTo: messageId });
      }
      return;
    }
    if (/^\/steer(?:\s|$)/iu.test(commandText)) {
      await this.#sendSteer({ key, chatId, messageId, actor }, commandText.replace(/^\/steer\s*/iu, ''));
      return;
    }
    this.#logger.warn?.('[dsh-feishu] ignored a notification command outside the whitelist');
  }

  /**
   * Send one queue receipt as a Feishu card with the two action buttons.
   * Returns false — never throws — when the card cannot be sent, so the
   * dispatcher's plain-text notice takes over unchanged.
   */
  async #presentQueueNotice({ entry, fields, chatId, replyTo, reaction = null }) {
    if (!chatId) return false;
    const issued = this.#queueCards.issue({
      conversationKey: `queue:${entry.key}:${entry.messageId}`,
      kind: 'queue',
      supersede: false,
      payload: {},
    });
    const nonce = issued.nonce;
    const buttons = queueCardButtonSpecs().map((button) => ({
      label: button.label,
      style: button.style,
      kind: 'callback',
      data: encodeQueueCardAction(nonce, button.action),
    }));
    let messageId;
    try {
      messageId = await this.#sendCard(chatId, notificationCard({
        text: queueCardText(fields),
        buttons,
      }), { replyTo });
    } catch (error) {
      this.#queueCards.settle(nonce, ACTION_CARD_STATUS.REVOKED);
      this.#logger.warn?.(
        '[dsh-feishu] could not send a queue receipt card; sending text instead:',
        error?.message ?? error,
      );
      return false;
    }
    const cardMessageId = nonEmptyString(messageId);
    if (!cardMessageId) {
      this.#queueCards.settle(nonce, ACTION_CARD_STATUS.REVOKED);
      return false;
    }
    const route = { nonce, key: entry.key, chatId, messageId: cardMessageId, entry, reaction };
    this.#queueCardRoutes.set(nonce, route);
    entry.onChange((_changed, status) => { void this.#queueEntryChanged(route, status); });
    this.#pruneQueueCards();
    // The message may have started (or been steered) while the card was being
    // sent: render the current state instead of leaving a pressable stale card.
    if (entry.status !== 'queued') void this.#queueEntryChanged(route, entry.status);
    return true;
  }

  #pruneQueueCards() {
    for (const [nonce] of this.#queueCardRoutes) {
      if (!this.#queueCards.get(nonce)) this.#queueCardRoutes.delete(nonce);
    }
  }

  /** One entry transition (started / steered / cancelled / expired) → card edit. */
  async #queueEntryChanged(route, status) {
    const noticeStatus = status === 'steered' ? QUEUE_NOTICE_STATUS.STEERED
      : status === 'running' ? QUEUE_NOTICE_STATUS.RUNNING
        : status === 'cancelled' ? QUEUE_NOTICE_STATUS.CANCELLED
          : status === 'expired' ? QUEUE_NOTICE_STATUS.EXPIRED : null;
    if (!noticeStatus) return;
    this.#queueCards.settle(route.nonce, ACTION_CARD_STATUS.RESOLVED);
    // The stop-and-run press already rendered "已停止当前任务，本条已开始执行".
    if (noticeStatus === QUEUE_NOTICE_STATUS.RUNNING && route.entry.runRequested) return;
    await updateQueueCard({
      text: queueNoticeStatusText(noticeStatus),
      editCard: ({ text, retireKeyboard }) => this.#editQueueCard(route, text, retireKeyboard),
      notify: (message) => this.#notifyQueueRoute(route, message),
      logger: this.#logger,
      retireKeyboard: true,
    });
  }

  async #editQueueCard(route, text, _retireKeyboard = true) {
    if (!route?.messageId) return false;
    try {
      const cardJson = notificationCard({
        text: typeof text === 'string' ? text : '',
        buttons: [],
      });
      const patched = await this.#patchCardMessage(route.chatId, route.messageId, cardJson);
      return Boolean(patched);
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] could not update a queue receipt card:',
        error?.message ?? error,
      );
      return false;
    }
  }

  async #notifyQueueRoute(route, text) {
    try {
      await this.#send(route.chatId, text, { replyTo: route.messageId ?? null });
    } catch (error) {
      this.#logger.error?.(
        '[dsh-feishu] could not deliver a queue status message:',
        error?.message ?? error,
      );
    }
  }

  /** One qm1 button press: steer this queued message, or stop and run it. */
  async #handleQueueCardPress(event, { parsed, messageId, operatorOpenId }) {
    const route = this.#queueCardRoutes.get(parsed.nonce) ?? null;
    const chatId = route?.chatId
      ?? nonEmptyString(event?.context?.open_chat_id)
      ?? nonEmptyString(event?.open_chat_id)
      ?? nonEmptyString(event?.chat_id);
    const conversationType = route?.key?.startsWith('p2p:') ? 'direct'
      : route?.key?.startsWith('group:') ? 'group' : null;
    const access = this.#accessPolicy
      ? evaluateInboundAccess(this.#accessPolicy, {
        conversationType,
        senderIds: [operatorOpenId],
        text: parsed.action === QUEUE_CARD_ACTIONS.STEER ? '/steer' : '/stop',
        isCommand: true,
      })
      : { allowed: true };
    const notify = async (text) => {
      if (!chatId) return;
      try {
        await this.#send(chatId, text, { replyTo: messageId ?? route?.messageId ?? null });
      } catch (error) {
        this.#logger.error?.(
          '[dsh-feishu] could not deliver a queue press notice:',
          error?.message ?? error,
        );
      }
    };
    if (!route) {
      // nonce→路由映射在内存（#queueCardRoutes），排队条目也在内存
      // （queue-registry）：机器人重启后两者都清空。诚实告知「内容已丢、
      // 需重新发送」，不假装消息还在别处（排队条目跨重启持久化+恢复执行
      // 暂不做：隔夜排队自动执行有风险，产品决策未定）。
      await notify(t('机器人重启后这条排队消息已丢失，请重新发送。'));
      return {};
    }
    await handleQueueCardPress({
      registry: this.#queueCards,
      routes: this.#queueCardRoutes,
      press: parsed,
      access,
      pendingInteraction: this.#pendingInteractions.has(route.key)
        || this.#approvals.hasPending(route.key),
      isQueueHead: () => route.entry.position === 1,
      steer: () => steerMessage(route.entry.text, this.#harness, this.#state, route.key, {
        signal: this.#signal,
        control: { owner: this, key: route.key },
        ...(route.entry.meta?.enhancement
          ? { enhancement: route.entry.meta.enhancement }
          : {}),
        // 排队卡「插入当前任务」也是一次真实的插话提交：登记回执表，让这条消息
        // 的表情在「被回合消费」时结算，而不是等队列链在前一个回合结束时顺带
        // DONE（那正是用户看到的「回合完成才有表情」）。卡片随 entry 变成
        // 「已插话发送」就是这条路径的用户可见反馈。
        ...(this.#canTrackSteerReceipts()
          ? {
            onAccepted: (info) => this.#trackSteerReceipt({
              ...info,
              key: route.key,
              messageId: route.entry.messageId,
              chatId: route.chatId,
              reaction: route.reaction,
            }),
          }
          : {}),
      }),
      stop: () => stopActiveTurnFor(
        this.#harness, this.#state, route.key, { owner: this, key: route.key }, this.#signal,
      ),
      editCard: ({ text, retireKeyboard }) => this.#editQueueCard(route, text, retireKeyboard),
      notify,
      logger: this.#logger,
    });
    return {};
  }

  /**
   * Handle one notification-card press (the `nx1|<nonce>|<actionId>` button
   * value). The shared pipeline owns ack → access check → synchronous claim →
   * dispatch; this method supplies the Feishu primitives and returns the
   * callback response (`{ toast }`) the long-connection dispatcher sends back.
   */
  async #handleNotificationCardPress(event, { parsed, messageId, operatorOpenId }) {
    const record = this.#notificationCardRoutes.get(parsed.nonce) ?? null;
    const chatId = record?.chatId
      ?? nonEmptyString(event?.context?.open_chat_id)
      ?? nonEmptyString(event?.open_chat_id)
      ?? nonEmptyString(event?.chat_id);
    const conversationType = record?.targetKind === 'user' ? 'direct'
      : record?.targetKind === 'group' ? 'group'
        : record?.key?.startsWith('p2p:') ? 'direct'
          : record?.key?.startsWith('group:') ? 'group' : null;
    const access = evaluateNotificationPressAccess(this.#accessPolicy, {
      conversationType,
      senderIds: [operatorOpenId],
    });
    // Without a unified policy this bridge still has its legacy allowlist: it
    // is the same "recognized owner" set, so callback buttons keep working on
    // a fixture bridge while a stranger still gets the owner-only notice.
    if (!this.#accessPolicy) {
      access.callbackAllowed = this.#allowedSenderOpenIds?.has('*') === true
        || this.#allowedSenderOpenIds?.has(operatorOpenId) === true;
    }
    let toastText = null;
    let result;
    try {
      result = await handleNotificationPress({
        press: {
          data: parsed.data,
          nonce: parsed.nonce,
          actionId: parsed.action,
          senderId: operatorOpenId,
          providerMessageId: messageId,
        },
        registry: this.#notificationCards,
        access,
        // Feishu acknowledges a press with the callback response's toast; a
        // toast outside the shared 800ms window is simply omitted and the
        // outcome travels through the card edit instead.
        answer: (text) => {
          if (typeof text === 'string' && text.trim()) toastText = text;
        },
        runCommand: (commandText) => this.#replayNotificationCommand(commandText, {
          chatId,
          key: record?.key ?? null,
          messageId,
          actor: operatorOpenId,
        }),
        // 「复制会话ID」不是命令：飞书机器人无法写用户剪贴板，按压后由桥向
        // 同一会话补发一条裸会话 ID 单行文本。飞书 #send 发的是 msg_type=text
        // 纯文本、不渲染 Markdown，所以不能包反引号（否则长按复制会把反引号
        // 一起抄走），toast 只提示已发送。
        reply: (text) => this.#send(chatId, text, { replyTo: messageId ?? record?.messageId ?? null }),
        editCard: ({ nonce, messageId: cardMessageId, text, retireKeyboard }) => (
          this.#editNotificationCardByNonce(nonce, cardMessageId, { text, retireKeyboard })
        ),
        retireRelatedCards: ({ notificationId, exceptNonce }) => (
          this.#retireNotificationCards(notificationId, exceptNonce)
        ),
        resolveProvider: (owner) => this.#notificationProviderFor(owner),
        logger: this.#logger,
      });
    } catch (error) {
      this.#logger.error?.(
        '[dsh-feishu] failed to handle a notification action press:',
        error?.message ?? error,
      );
      return {};
    }
    if (!result?.handled) return undefined;
    return toastText ? { toast: { type: 'info', content: toastText } } : {};
  }

  #cardDataSignal() {
    const timeout = AbortSignal.timeout(this.#cardDataTimeoutMs);
    return this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
  }

  // ── 运行中会话区块（跨机器人 + 事件驱动刷新）────────────────────────────

  /**
   * 取一次运行中会话列表。provider 未注入（旧调用 / 测试）返回 null，菜单卡
   * 整块不渲染；取数失败降级为 unavailable，由卡片显示一行提示，不影响菜单卡
   * 其它部分。单条机器人归属失败只影响该条（provider 侧已按条兜底）。
   */
  async #fetchRunningSessions(signal) {
    if (typeof this.#runningSessionsFor !== 'function') return null;
    let value;
    try {
      value = await this.#runningSessionsFor({ signal, botId: this.#botId });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] running sessions unavailable:', error?.message ?? error);
      return { sessions: [], unavailable: true };
    }
    const sessions = Array.isArray(value?.sessions) ? value.sessions : [];
    return {
      // 只保留带 sessionId 的行：没有 id 的行既不能绑定也不能安全展示归属。
      sessions: sessions.filter((session) => (
        session && typeof session === 'object'
          && typeof session.sessionId === 'string' && session.sessionId !== ''
      )).map((session) => ({
        ...session,
        mine: typeof this.#botId === 'string' && this.#botId !== ''
          && session.botId === this.#botId,
      })),
      unavailable: value?.unavailable === true,
    };
  }

  /**
   * 内容签名：只签卡片上真正看得见的字段。菜单卡改版（总入口）后外层不再
   * 逐会话展示，看得见的只有「是否取数失败」与数量，签名随之简化为
   * [unavailable, count]——标题/归属等逐行字段的变化只影响点开总入口后的
   * 独立列表卡（列表卡每次打开都重新取数），不该再触发菜单卡 patch。
   */
  #runningSignature(overview) {
    const sessions = Array.isArray(overview?.sessions) ? overview.sessions : [];
    return JSON.stringify([
      overview?.unavailable === true,
      sessions.length,
    ]);
  }

  /** 注销一张菜单卡的刷新登记（按 messageId，不影响同聊其它菜单卡）。 */
  #stopRunningRefresh(messageId) {
    if (!messageId) return;
    this.#runningRefresh.delete(messageId);
  }

  /**
   * 清空全部刷新登记与去抖窗口：bridge 关停（signal abort）时调用，保证关停后
   * 既没有定时器残留，也不会再取数。
   */
  #clearRunningRefresh() {
    if (this.#runningRefreshTimer) {
      clearTimeout(this.#runningRefreshTimer);
      this.#runningRefreshTimer = null;
    }
    this.#runningRefreshPending = false;
    this.#runningRefresh.clear();
  }

  /** 卡片交互也算活动：连续 10 分钟没人碰的卡片在下一轮刷新里惰性注销。 */
  #touchRunningRefresh(messageId) {
    const entry = this.#runningRefresh.get(messageId);
    if (entry) entry.lastActivityAt = Date.now();
  }

  /**
   * 菜单卡发出后登记刷新。键是 messageId：同一聊天先后发出多张菜单卡时每张都
   * 单独登记，事件到来时一起更新（旧实现按 chatId 只留一个，只有最后一张会刷新）。
   * 同一张卡重新登记（原地重渲染）只刷新签名与活动时间，不重复占容量。
   */
  #startRunningRefresh(chatId, { messageId, signature }) {
    if (typeof this.#runningSessionsFor !== 'function' || !messageId) return;
    if (this.#signal?.aborted) return;
    this.#runningRefresh.delete(messageId);
    this.#runningRefresh.set(messageId, {
      messageId,
      chatId,
      signature,
      lastActivityAt: Date.now(),
      failures: 0,
    });
    this.#enforceRunningRefreshLimits(chatId);
  }

  /**
   * 登记容量收敛（只在登记时做，不引入任何定时器）：
   * 1. 每聊最多 RUNNING_REFRESH_MAX_PER_CHAT 张，超出淘汰该聊最久未活动的那张；
   * 2. 全局最多 RUNNING_REFRESH_MAX_TOTAL 张，超出淘汰全局最久未活动的一张。
   */
  #enforceRunningRefreshLimits(chatId) {
    // ////////////////  每聊上限  start  //////////////////////////////////////
    for (;;) {
      const sameChat = [...this.#runningRefresh.values()]
        .filter((entry) => entry.chatId === chatId);
      if (sameChat.length <= RUNNING_REFRESH_MAX_PER_CHAT) break;
      sameChat.sort((left, right) => left.lastActivityAt - right.lastActivityAt);
      this.#stopRunningRefresh(sameChat[0].messageId);
    }
    // ////////////////  每聊上限  end /////////////////////////////////////////
    // ////////////////  全局上限  start  /////////////////////////////////////
    if (this.#runningRefresh.size <= RUNNING_REFRESH_MAX_TOTAL) return;
    const oldestFirst = [...this.#runningRefresh.values()]
      .sort((left, right) => left.lastActivityAt - right.lastActivityAt);
    for (const entry of oldestFirst) {
      if (this.#runningRefresh.size <= RUNNING_REFRESH_MAX_TOTAL) break;
      this.#stopRunningRefresh(entry.messageId);
    }
    // ////////////////  全局上限  end ////////////////////////////////////////
  }

  /**
   * 刷新调度入口：事件只负责「投递一次调度」，RUNNING_REFRESH_DEBOUNCE_MS 的
   * 一次性窗口把同一批事件合并成一轮刷新；窗口已开时不再新排定时器。
   */
  #scheduleRunningRefresh() {
    if (typeof this.#runningSessionsFor !== 'function') return;
    if (this.#signal?.aborted) return;
    if (this.#runningRefreshTimer) return;
    this.#runningRefreshTimer = setTimeout(() => {
      this.#runningRefreshTimer = null;
      void this.#runRunningRefresh().catch((error) => {
        this.#logger.warn?.('[dsh-feishu] running session refresh failed:', error?.message ?? error);
      });
    }, RUNNING_REFRESH_DEBOUNCE_MS);
    // unref：进程退出/测试结束时不应被这个一次性定时器吊住。
    this.#runningRefreshTimer.unref?.();
  }

  /**
   * 一轮刷新（单飞）：只取数一次、只算一次签名，结果与签名由当轮所有待刷新
   * 卡片共享；签名没变的卡不 patch，变了的原地重写同一张卡（不新发消息）。
   *
   * 惰性注销（不需要任何额外定时器）：10 分钟无交互、卡片已不是菜单卡
   * （messageId 不在 #cardKeys 或 menuContext 已被别的卡原地替换）、连续 3 次
   * patch 失败、bridge 已关停。
   */
  async #runRunningRefresh() {
    if (this.#signal?.aborted) {
      this.#clearRunningRefresh();
      return;
    }
    // 没有登记卡片就不取数：调度可能早于新卡落地，而新卡自己的取数已是最新。
    if (this.#runningRefresh.size === 0) {
      this.#runningRefreshPending = false;
      return;
    }
    // ////////////////  单飞  start  /////////////////////////////////////////
    if (this.#runningRefreshInFlight) {
      // 本轮还在取数/打接口：标 pending，本轮结束后补排一轮，事件不丢。
      this.#runningRefreshPending = true;
      return;
    }
    this.#runningRefreshInFlight = true;
    // ////////////////  单飞  end ////////////////////////////////////////////
    try {
      // ////////////////  取数一次  start  ////////////////////////////////
      const overview = await this.#fetchRunningSessions(this.#cardDataSignal());
      if (this.#signal?.aborted) return;
      if (!overview) {
        // provider 在等待期间被撤销：登记项已无意义，连窗口一起清掉。
        this.#clearRunningRefresh();
        return;
      }
      const signature = this.#runningSignature(overview);
      // ////////////////  取数一次  end ////////////////////////////////////
      // ////////////////  逐卡 patch  start  ////////////////////////////////
      const now = Date.now();
      for (const entry of [...this.#runningRefresh.values()]) {
        if (this.#signal?.aborted) return;
        // 等上一个 patch 期间这张卡可能被注销或重新登记（同一 messageId 新对象）。
        if (this.#runningRefresh.get(entry.messageId) !== entry) continue;
        // 惰性注销一：10 分钟无交互。
        if (now - entry.lastActivityAt > RUNNING_REFRESH_IDLE_MS) {
          this.#stopRunningRefresh(entry.messageId);
          continue;
        }
        const menuContext = this.#cardKeys.get(entry.messageId)?.menuContext;
        if (!menuContext) {
          // 惰性注销二：这张消息已不是菜单卡（被会话列表/状态卡原地替换）或路由过期。
          this.#stopRunningRefresh(entry.messageId);
          continue;
        }
        if (signature === entry.signature) {
          entry.failures = 0;
          continue;
        }
        // 就地改上一个渲染用的上下文：新会话按钮用引用相等判断卡片归属，
        // 换成新对象会让它判成过期卡片。
        menuContext.runningSessions = overview;
        const patched = await this.#patchCardMessage(
          entry.chatId, entry.messageId, menuCard(menuContext),
        );
        if (this.#runningRefresh.get(entry.messageId) !== entry) continue;
        if (!patched) {
          entry.failures += 1;
          if (entry.failures >= RUNNING_REFRESH_MAX_FAILURES) {
            this.#logger.warn?.(
              '[dsh-feishu] running session refresh stopped after repeated card update failures:',
              `messageId=${entry.messageId}`, `chatId=${entry.chatId}`,
              `failures=${entry.failures}`,
            );
            this.#stopRunningRefresh(entry.messageId);
          }
          continue;
        }
        entry.failures = 0;
        entry.signature = signature;
      }
      // ////////////////  逐卡 patch  end ////////////////////////////////////
    } finally {
      this.#runningRefreshInFlight = false;
      // 本轮期间又来了事件：补排一轮（仍走 300ms 窗口，避免事件洪峰连环打接口）。
      if (this.#runningRefreshPending) {
        this.#runningRefreshPending = false;
        this.#scheduleRunningRefresh();
      }
    }
  }

  #hasPendingInteraction(key) {
    return this.#pendingInteractions.has(key) || this.#approvals.hasPending(key);
  }

  async #processFastCommand(event, messageId, key, message, runner, {
    reaction = null,
  } = {}) {
    reaction?.start?.();
    this.#signal?.throwIfAborted();
    if (this.#state.hasSeen(messageId)) return;
    await this.#state.markSeen(messageId);
    this.#status.lastMessageAt = new Date().toISOString();
    this.#status.messagesReceived += 1;
    let result = await runner(
      nonEmptyString(message.content) ?? '',
      this.#harness,
      this.#state,
      key,
      {
        signal: this.#signal,
        isDirect: event.message.chat_type === 'p2p',
        hasImages: hasInboundImages(message),
        deferredDelivery: this.#deferred,
        hasFiles: hasInboundFiles(message),
        pendingInteraction: this.#hasPendingInteraction(key),
        busy: this.#queues.has(key),
        control: { owner: this, key },
        persistBotModel: (selection, context) => this.#persistBotModel(selection, context),
        enhancement: captureContextEnhancementSource(
          this.#contextEnhancement,
          event.message.chat_type === 'p2p' ? 'direct' : 'group',
          () => ({
            channel: 'feishu',
            senderId: senderOpenId(event),
            chatId: event.message.chat_id,
            threadId: event.message.thread_id,
          }),
        ),
        // 显式 `/steer` 已回一条文本；这里只接管提交身份，让表情等回合真正
        // 读走这条输入再切完成。没有 mux 时保持旧行为（命令返回不置 steered）。
        ...(this.#canTrackSteerReceipts()
          ? {
            onSteerAccepted: (info) => this.#trackSteerReceipt({
              ...info,
              key,
              messageId,
              chatId: event.message.chat_id,
              reaction,
            }),
          }
          : {}),
      },
    );
    if (result?.stopped) {
      await Promise.allSettled([
        this.#cancelPendingInteraction(key),
        this.#approvals.closeRoute(key),
      ]);
    }
    for (const reply of result?.messages ?? [result?.message]) {
      if (reply) await this.#send(event.message.chat_id, reply, { replyTo: event.message.message_id });
    }
    this.#status.lastError = null;
    return result?.steered === true ? { steered: true } : undefined;
  }

  async #handle(event, key, { alreadyRecorded = false } = {}) {
    this.#signal?.throwIfAborted();
    const messageId = event.message.message_id;
    if (!alreadyRecorded) {
      if (this.#state.hasSeen(messageId)) return;
      await this.#state.markSeen(messageId);
      this.#status.lastMessageAt = new Date().toISOString();
      this.#status.messagesReceived += 1;
    }

    const message = extractInboundMessage(event, this.#client, {
      botNames: botNamesFor(event, this.#botOpenId),
    });
    let text = message.content;
    let voiceTurnReplyTo = null;
    // 语音输入(渠道能力):音频消息先转写成文字并写回 message.content——
    // 下方命令识别与 #answerWithStream 都从 content 取文本。转写失败(或返回
    // 空文本)时保持原语义,走"仅支持文字、图片和文件"的明确降级提示。
    if (event.message.message_type === 'audio' && this.#voice?.enabled) {
      try {
        const transcript = await this.#voice.transcribeIncoming(event, this.#client);
        if (transcript) {
          text = transcript;
          message.content = transcript;
          voiceTurnReplyTo = event.message.message_id;
        }
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu-voice] 语音转写失败:', error?.message ?? String(error));
      }
    }
    const hasImages = hasInboundImages(message);
    const hasFiles = hasInboundFiles(message);
    const hasReply = hasReplyReference(message);
    // 语音转写后的命令权限复检:accept() 的访问判定发生在转写前,音频消息
    // 没有命令文本,按普通消息放行;转写得到的文本可能包含命令,须用与
    // accept() 相同的命令识别与权限规则再校验一次,防止"允许聊天、禁止命令"
    // 的用户经语音入口绕过 canExecuteCommands——文字与语音入口行为一致。
    // 仅"命令不允许"给用户提示(与文字路径同文案),其余拒绝原因静默丢弃。
    if (voiceTurnReplyTo) {
      const transcribedAccess = evaluateInboundAccess(this.#accessPolicy, {
        conversationType: event.message.chat_type === 'p2p' ? 'direct'
          : event.message.chat_type === 'group' ? 'group' : null,
        senderIds: senderOpenId(event),
        text,
        hasImages,
        hasFiles,
        isCommand: isSharedLocalCommand(text, { hasImages, hasFiles })
          || isFeishuLocalCommand(text, { hasImages, hasFiles })
          || (!hasImages && !hasFiles && NUMBER_REPLY.test(text) && this.#menus.has(key)),
      });
      if (!transcribedAccess.allowed) {
        this.#logAccessDenied(event.message.chat_type === 'p2p' ? 'direct' : 'group', transcribedAccess.reason);
        if (transcribedAccess.reason === 'command-not-allowed') {
          await this.#send(
            event.message.chat_id,
            t(COMMAND_PERMISSION_DENIED_MESSAGE),
            { replyTo: event.message.message_id },
          );
          this.#status.messagesReplied += 1;
          this.#status.lastReplyAt = new Date().toISOString();
        }
        this.#status.lastError = null;
        return;
      }
    }
    // 命令识别对 text 与纯文本 post 一视同仁：post 富文本若仅含单个
    // 文本段落（如复制粘贴的 /new），同样按命令处理；带图片/文件不认。
    // accept() 侧已用 nonEmptyString(content) 判定，两侧保持一致。
    const rawCommandText = text ? text.trim() : '';
    const commandText = !hasImages && !hasFiles && text ? rawCommandText : null;
    if (!text && !hasImages && !hasFiles && !hasReply) {
      // An "@bot" with nothing else carries no instruction to parse, and the
      // menu card is what the reader is reaching for — answer it the way `/m`
      // does rather than with a "text only" notice. Kept to plain p2p text so a
      // voice note, video or forwarded card still gets its own notice.
      if (isBareMentionMenuRequest(event, text, { hasImages, hasFiles, hasReply })) {
        await this.#sendMenuCard(key, event.message.chat_id, { replyTo: event.message.message_id });
        return;
      }
      await this.#send(event.message.chat_id, t('目前支持文字、图片和文件消息。'), { replyTo: event.message.message_id });
      return;
    }

    if (commandText !== null && REPAIR_COMMAND_PREFIX.test(commandText)) {
      await this.#handleRepairCommand(event, commandText);
      return;
    }
    if (isPermissionCommand(text)) {
      const result = await runPermissionCommand(text, this.#harness, this.#state, key, {
        signal: this.#signal, hasImages, hasFiles,
      });
      for (const reply of result.messages) {
        await this.#send(event.message.chat_id, reply, { replyTo: event.message.message_id });
      }
      return;
    }
    if (commandText === '/help') {
      await this.#send(event.message.chat_id, menuHelpText(), { replyTo: event.message.message_id });
      return;
    }
    if (MENU_COMMAND.test(commandText)) {
      await this.#sendMenuCard(key, event.message.chat_id, { replyTo: event.message.message_id });
      return;
    }
    const newCommand = commandText === null ? { matched: false, title: null } : parseNewCommand(commandText);
    if (newCommand.matched) {
      // 忙时不再拦截：解绑立即生效，旧任务继续在旧会话运行，结果归旧会话；
      // 只有待回答问题或待审批仍拒绝，作答路由完整性优先。
      if (this.#hasPendingInteraction(key)) {
        await this.#send(
          event.message.chat_id,
          newConversationPendingInteractionMessage(),
          { replyTo: event.message.message_id },
        );
        return;
      }
      const busy = this.#queues.has(key);
      await this.#clearChatScopeForNewCommand(event, key);
      const receipt = await startNewConversation({
        state: this.#state, harness: this.#harness, key, title: newCommand.title,
      });
      await this.#send(event.message.chat_id, busy
        ? `${newConversationWhileBusyNotice()}\n${receipt}`
        : receipt, { replyTo: event.message.message_id });
      await this.#sendMenuCard(key, event.message.chat_id, { replyTo: event.message.message_id });
      return;
    }
    if (commandText === '/status') {
      await this.#showStatusText(key, event.message.chat_id, event.message.message_id);
      return;
    }
    if (commandText === '/compact') {
      const compactCommand = await runCompactCommand(commandText, this.#harness, this.#state, key, { signal: this.#signal });
      if (compactCommand) {
        await this.#send(event.message.chat_id, compactCommand.message, { replyTo: event.message.message_id });
      }
      return;
    }
    if (isClearCommand(rawCommandText)) {
      const clearCommand = await runClearCommand(rawCommandText, this.#harness, this.#state, key, {
        signal: this.#signal,
        hasImages,
        hasFiles,
        pendingInteraction: this.#hasPendingInteraction(key),
        busy: this.#queues.has(key),
      });
      if (clearCommand) {
        await this.#send(event.message.chat_id, clearCommand.message, { replyTo: event.message.message_id });
      }
      return;
    }
    if (SESSION_LIST_PREFIX.test(commandText)) {
      const argument = commandText.replace(/^\/(?:sessionlist|sessions)/i, '').trim();
      const request = parseSessionListArgument(argument);
      if (request.error) {
        await this.#send(event.message.chat_id, request.error, { replyTo: event.message.message_id });
        return;
      }
      await this.#showSessions(
        { chatId: event.message.chat_id, key, replyTo: event.message.message_id },
        request.selector || null,
        0,
        { limit: request.limit },
      );
      return;
    }
    if (BARE_WORKSPACE_COMMAND.test(commandText)
      && this.#harness.conversationDirectoryConfig?.()?.enabled === true) return;
    if (BARE_WORKSPACE_COMMAND.test(commandText) || WORKSPACE_LIST_COMMAND.test(commandText)) {
      await this.#showWorkspaces({ chatId: event.message.chat_id, key, replyTo: event.message.message_id }, {
        includeConversationDirectories: /\s+all$/iu.test(commandText),
      });
      return;
    }
    if (WATCH_COMMAND.test(commandText)) {
      const target = (WATCH_COMMAND.exec(commandText)?.[1] ?? '').trim() || null;
      await this.#runWatch(key, event.message.chat_id, target, { replyTo: event.message.message_id });
      return;
    }
    if (UNWATCH_COMMAND.test(commandText)) {
      const target = (UNWATCH_COMMAND.exec(commandText)?.[1] ?? '').trim() || null;
      await this.#runUnwatch(key, event.message.chat_id, target, { replyTo: event.message.message_id });
      return;
    }
    if (WATCHLIST_COMMAND.test(commandText)) {
      await this.#showWatchList(key, event.message.chat_id, { replyTo: event.message.message_id });
      return;
    }
    if (ARCHIVED_COMMAND.test(commandText)) {
      const match = ARCHIVED_COMMAND.exec(commandText);
      const value = match[1]?.toLowerCase();
      if (value !== 'on' && value !== 'off') {
        await this.#send(event.message.chat_id, t('用法：/archived on（包含归档会话）或 /archived off（隐藏归档会话）'), { replyTo: event.message.message_id });
        return;
      }
      if (typeof this.#state?.setIncludeArchivedSessions === 'function') {
        await this.#state.setIncludeArchivedSessions(value === 'on');
      }
      await this.#send(
        event.message.chat_id,
        value === 'on' ? t('已开启：会话列表包含归档会话。') : t('已关闭：会话列表隐藏归档会话。'),
        { replyTo: event.message.message_id },
      );
      return;
    }
    if (NUMBER_REPLY.test(commandText)) {
      const menu = this.#takeMenu(key);
      if (menu) {
        await this.#handleMenuPick(menu, Number(commandText), {
          chatId: event.message.chat_id,
          key,
          event,
        });
        return;
      }
    }
    const workspaceCommand = commandText === null
      ? null
      : await runWorkspaceCommand(
        text, this.#harness, key, {
          ...this.#workspaceCommandOptions(key),
          privateChat: this.#isPrivateChatKey(key),
          clearScopes: this.#workspaceSwitchClearScopes(key, {
            threadId: event?.message?.thread_id,
            messageId: event?.message?.message_id,
          }),
          ...(event.message.chat_id ? { actorChatId: String(event.message.chat_id) } : {}),
          ...(event.message.message_id ? { actorMessageId: String(event.message.message_id) } : {}),
        },
      );
    if (workspaceCommand) {
      for (const reply of workspaceCommand.messages ?? [workspaceCommand.message]) {
        await this.#send(event.message.chat_id, reply, { replyTo: event.message.message_id });
      }
      return;
    }
    const compactCommand = commandText === null
      ? null
      : await runCompactCommand(
          commandText,
          this.#harness,
          this.#state,
          key,
          { signal: this.#signal },
        );
    if (compactCommand) {
      await this.#send(event.message.chat_id, compactCommand.message, { replyTo: event.message.message_id });
      return;
    }

    this.#logger.info?.(`[dsh-feishu] processing ${event.message.chat_type} message ${messageId}`);
    // 语音回合状态在进入正常问答路径前才登记:上方命令分支(/help、菜单、
    // 会话列表等)与空内容分支均提前返回,提前登记会让状态遗留到下一回合,
    // 导致后续普通文字消息的答案被合成为音频并回复到旧的语音消息。
    // 本路径的 finally 统一清理回合状态。状态以会话 key 登记——与消息队列
    // 同粒度:同群不同话题的 key 不同、可并行处理,共用 chat_id 槽位会让
    // 后登记的回合覆盖先登记的,先完成的回合合成到后一条语音消息上。
    if (voiceTurnReplyTo) {
      this.#voiceTurns.set(key, { replyTo: voiceTurnReplyTo });
    }
    const batchSubmission = event.batchSubmission ?? null;
    let batchAskCompleted = false;
    try {
      const {
        receipt,
        artifactSendErrors,
        textDeliveryErrors = 0,
      } = await this.#answerWithStream(event, key, message, {
        onAskComplete: batchSubmission
          ? () => {
              batchAskCompleted = this.#batchInputs.complete(
                key,
                batchSubmission.token,
              ).completed;
            }
          : undefined,
      });
      this.#status.messagesReplied += 1;
      this.#status.lastReplyAt = new Date().toISOString();
      this.#status.lastError = null;
      if (textDeliveryErrors === 0 && artifactSendErrors === 0) {
        clearLastMessageFailure(this.#status);
      }
      return receipt;
    } catch (error) {
      if (batchSubmission && !batchAskCompleted) {
        if (error?.code === 'turn-stopped') {
          this.#batchInputs.complete(key, batchSubmission.token);
          throw error;
        }
        const failed = this.#batchInputs.fail(key, batchSubmission.token);
        if (failed.retained) {
          const batchError = new Error(error?.message ?? String(error), { cause: error });
          batchError.code = error?.code;
          batchError.providerCode = error?.providerCode;
          batchError.method = error?.method;
          if (Number.isInteger(error?.status)) batchError.status = error.status;
          batchError.batchInputMessage = failed.message;
          throw batchError;
        }
      }
      throw error;
    } finally {
      // Synced questions (including DS Bot's ask_user) outlive the turn that
      // presented them. Only turn-owned questions belong to this cleanup;
      // their failed-delivery/error paths must still resolve by cancellation.
      if (this.#pendingInteractions.get(key)?.lifecycle !== 'session-sync') {
        await this.#cancelPendingInteraction(key);
      }
      await this.#approvals.closeRoute(key);
      this.#voiceTurns.delete(key);
    }
  }

  // ── Interactive cards: menus and session/workspace lists ────────────────

  // Existing-app callback repair. This path deliberately uses ordinary text
  // and number replies because callback buttons are the capability being fixed.
  async #handleRepairCommand(event, commandText) {
    if (event?.message?.chat_type !== 'p2p') {
      await this.#send(event.message.chat_id, t('为避免授权链接暴露，请私聊机器人发送 /repair。'));
      return;
    }
    const actorOpenId = strictSenderOpenId(event);
    if (!actorOpenId) {
      await this.#send(event.message.chat_id, t('无法识别当前发送者，未发起修复。'));
      return;
    }
    if (!this.#repair) {
      await this.#send(event.message.chat_id, t('当前 Host 版本暂不支持聊天内修复，请先更新插件。'));
      return;
    }

    const parsed = REPAIR_COMMAND.exec(commandText);
    if (!parsed) {
      await this.#send(event.message.chat_id, t('用法：/repair、/repair qr、/repair status、/repair cancel 或 /repair verify'));
      return;
    }
    const operation = parsed[1]?.toLowerCase() ?? 'start';
    const chatId = event.message.chat_id;
    if (operation === 'start') {
      await this.#startRepair({ actorOpenId, chatId });
      return;
    }

    const attempt = this.#repairAttempt;
    if (!attempt) {
      await this.#send(
        chatId,
        t('当前 Runtime 没有可恢复的修复任务记录（机器人可能刚完成密钥更新并重启）。本命令不会启动新的授权；请查看机器人发送的验证结果，确认上一次任务已结束后再发送 /repair。'),
      );
      return;
    }
    if (attempt.actorOpenId !== actorOpenId) {
      await this.#send(chatId, t('另一位用户正在修复该机器人，本次不会显示其授权信息。'));
      return;
    }
    if (operation === 'cancel') {
      let snapshot;
      try {
        const result = await this.#repair.cancel(this.#repairArgs(attempt));
        snapshot = repairSnapshot(result, { botId: this.#botId });
        attempt.snapshot = snapshot;
      } catch {
        await this.#send(chatId, t('暂时无法取消修复任务，请稍后重试。'));
        return;
      }
      if (snapshot.state === 'cancelled') {
        attempt.stopped = true;
        this.#repairMonitorVersion += 1;
      }
      await this.#send(chatId, this.#repairStatusText(snapshot));
      return;
    }

    let snapshot;
    try {
      snapshot = await this.#refreshRepairAttempt(attempt);
    } catch {
      await this.#send(chatId, t('暂时无法查询修复状态，请稍后重试。'));
      return;
    }
    if (operation === 'qr') {
      if (!REPAIR_ACTIVE_STATES.has(snapshot.state) || !attempt.verificationUrl) {
        await this.#send(chatId, this.#repairStatusText(snapshot, { verificationFocused: true }));
        return;
      }
      await this.#sendRepairQr(chatId, attempt.verificationUrl, snapshot);
      return;
    }
    await this.#send(chatId, this.#repairStatusText(snapshot, {
      verificationFocused: operation === 'verify',
    }));
  }

  #repairArgs(attempt) {
    return {
      botId: this.#botId,
      attemptId: attempt.attemptId,
      actorOpenId: attempt.actorOpenId,
      chatId: attempt.chatId,
    };
  }

  async #startRepair({ actorOpenId, chatId }) {
    const previous = this.#repairAttempt;
    let restarted = false;
    if (previous && REPAIR_ACTIVE_STATES.has(previous.snapshot.state)) {
      if (previous.actorOpenId !== actorOpenId) {
        await this.#send(chatId, t('另一位用户正在修复该机器人，本次不会显示其授权信息。'));
        return;
      }
      let current;
      try {
        current = await this.#refreshRepairAttempt(previous);
      } catch {
        await this.#send(chatId, t('暂时无法查询修复状态，请稍后重试。'));
        return;
      }
      // Once Feishu has accepted the update, starting another attempt could
      // race the credential swap and callback probe. Status commands remain
      // available while that non-cancellable convergence is in progress.
      if (current.state === 'saving') {
        await this.#send(chatId, this.#repairStatusText(current));
        return;
      }
      // Feishu launcher links carry one-time user codes. Opening one with the
      // wrong Open Platform account can consume it even though authorization
      // did not succeed, so a fresh bare /repair must replace a still-waiting
      // attempt instead of redisplaying the same unusable URL.
      if (REPAIR_AUTHORIZATION_STATES.has(current.state)) {
        let cancelled;
        try {
          cancelled = repairSnapshot(
            await this.#repair.cancel(this.#repairArgs(previous)),
            { botId: this.#botId },
          );
          previous.snapshot = cancelled;
        } catch {
          await this.#send(chatId, t('暂时无法取消旧修复任务，未生成新链接；请稍后重试。'));
          return;
        }
        if (!REPAIR_TERMINAL_STATES.has(cancelled.state)) {
          await this.#send(chatId, this.#repairStatusText(cancelled));
          return;
        }
        previous.stopped = true;
        this.#repairMonitorVersion += 1;
        restarted = cancelled.state === 'cancelled';
      } else if (REPAIR_TERMINAL_STATES.has(current.state)) {
        previous.stopped = true;
        this.#repairMonitorVersion += 1;
      }
    }

    let snapshot;
    try {
      snapshot = repairSnapshot(await this.#repair.start({
        botId: this.#botId,
        actorOpenId,
        chatId,
      }), { botId: this.#botId });
      snapshot = await this.#waitForRepairLink(snapshot, { actorOpenId, chatId });
    } catch {
      await this.#send(chatId, t('修复流程暂时失败，现有机器人连接不受影响；请稍后发送 /repair 重试。'));
      return;
    }
    const attempt = {
      attemptId: snapshot.attemptId,
      actorOpenId,
      chatId,
      snapshot,
      verificationUrl: null,
      stopped: false,
      announcedSaving: false,
      announcedTerminal: false,
    };
    this.#repairAttempt = attempt;

    if (snapshot.verificationUrl) {
      try {
        attempt.verificationUrl = safeRepairUrl(snapshot.verificationUrl, this.#appId);
      } catch {
        attempt.stopped = true;
        await this.#repair.cancel(this.#repairArgs(attempt)).catch(() => undefined);
        await this.#send(chatId, t('飞书返回了无法安全验证的授权链接，已中止本次修复。'));
        return;
      }
    }
    if (REPAIR_TERMINAL_STATES.has(snapshot.state)) {
      attempt.announcedTerminal = true;
      if (snapshot.state !== 'succeeded') {
        await this.#send(chatId, this.#repairStatusText(snapshot));
      }
      return;
    }
    if (!attempt.verificationUrl) {
      attempt.stopped = true;
      await this.#send(chatId, t('飞书未返回授权链接，已中止本次修复。'));
      return;
    }
    await this.#sendRepairLink(chatId, attempt.verificationUrl, snapshot, { restarted });
    this.#monitorRepair(attempt);
  }

  async #waitForRepairLink(initial, context) {
    let current = initial;
    const deadline = Date.now() + this.#repairLinkWaitMs;
    while (!current.verificationUrl && REPAIR_ACTIVE_STATES.has(current.state)) {
      if (Date.now() >= deadline) throw new Error('Feishu repair link timed out');
      await abortableDelay(Math.min(100, this.#repairPollIntervalMs), this.#signal);
      current = repairSnapshot(await this.#repair.status({
        botId: this.#botId,
        attemptId: current.attemptId,
        actorOpenId: context.actorOpenId,
        chatId: context.chatId,
      }), { botId: this.#botId });
    }
    return current;
  }

  async #refreshRepairAttempt(attempt) {
    const snapshot = repairSnapshot(
      await this.#repair.status(this.#repairArgs(attempt)),
      { botId: this.#botId },
    );
    if (snapshot.attemptId !== attempt.attemptId) {
      throw new Error('Feishu repair attempt changed unexpectedly');
    }
    attempt.snapshot = snapshot;
    if (snapshot.verificationUrl) {
      attempt.verificationUrl = safeRepairUrl(snapshot.verificationUrl, this.#appId);
    }
    return snapshot;
  }

  #monitorRepair(attempt) {
    const version = ++this.#repairMonitorVersion;
    void (async () => {
      while (!attempt.stopped && this.#repairAttempt === attempt
        && this.#repairMonitorVersion === version
        && !this.#signal?.aborted) {
        const delayMs = Math.max(
          250,
          Math.min(10_000, attempt.snapshot.pollIntervalMs ?? this.#repairPollIntervalMs),
        );
        await abortableDelay(delayMs, this.#signal);
        if (attempt.stopped || this.#repairAttempt !== attempt || this.#repairMonitorVersion !== version) return;
        const snapshot = await this.#refreshRepairAttempt(attempt);
        if (snapshot.state === 'saving' && !attempt.announcedSaving) {
          attempt.announcedSaving = true;
          await this.#send(
            attempt.chatId,
            t('授权已确认，正在发送并等待测试按钮回调；收到真实回调后才会完成。'),
          );
        }
        if (REPAIR_TERMINAL_STATES.has(snapshot.state)) {
          attempt.stopped = true;
          // Runtime sends the verified-success notice before resolving the
          // controller probe. Avoid duplicating it here; failure terminals
          // still need an explicit chat-side explanation.
          if (snapshot.state !== 'succeeded' && !attempt.announcedTerminal) {
            attempt.announcedTerminal = true;
            await this.#send(attempt.chatId, this.#repairStatusText(snapshot));
          }
          return;
        }
      }
    })().catch(async () => {
      if (this.#signal?.aborted || attempt.stopped || this.#repairAttempt !== attempt) return;
      attempt.stopped = true;
      this.#logger.warn?.('[dsh-feishu] callback repair status monitoring failed');
      await this.#send(
        attempt.chatId,
        t('修复状态查询中断，现有机器人连接不受影响；发送 /repair status 重试查询。'),
      ).catch(() => undefined);
    });
  }

  async #sendRepairLink(chatId, url, snapshot, { restarted = false } = {}) {
    const remaining = snapshot.remainingSeconds
      ?? (snapshot.expiresAt ? Math.max(0, Math.ceil((snapshot.expiresAt - Date.now()) / 1000)) : null);
    const expiry = remaining === null
      ? t('链接为短期有效')
      : t('链接约 {minutes} 分钟后过期', { minutes: Math.max(1, Math.ceil(remaining / 60)) });
    await this.#send(chatId, [
      restarted ? t('旧授权链接已作废，已生成新的修复链接。') : t('🔧 准备补全权限与回调。'),
      t('本次会增量添加当前缺少项：卡片回调 card.action.trigger；im:message.group_msg（用于接收未 @ 的群消息）；飞书显示为“获取单聊、群组消息”的租户权限 im:message:readonly（用于读取用户消息中的图片或文件）；im:resource（用于上传机器人发送的图片或文件）；im:message.group_at_msg.include_bot:readonly（用于接收群内其他机器人 @ 当前机器人的消息）；以及原生命令面板所需的 application:app_slash_command:read / write。群回复方式保持不变，实际收到的群消息和文件会自动保存。确认页只会显示当前缺少的项；若出现上述范围之外的配置，请取消。'),
      '',
      t('当前设备直接打开：'),
      url,
      '',
      t('若要用另一台设备扫码，发送 /repair qr。{expiry}。', { expiry }),
    ].join('\n'));
  }

  async #sendRepairQr(chatId, url, snapshot) {
    try {
      const image = await QRCode.toBuffer(url, {
        errorCorrectionLevel: 'M', margin: 1, width: 480, type: 'png',
      });
      const uploaded = await this.#client.im.v1.image.create({
        data: { image_type: 'message', image },
      });
      const imageKey = nonEmptyString(uploaded?.image_key) ?? nonEmptyString(uploaded?.data?.image_key);
      if (!imageKey) throw new Error('Feishu QR upload returned no image key');
      const remaining = snapshot.remainingSeconds
        ?? (snapshot.expiresAt ? Math.max(0, Math.ceil((snapshot.expiresAt - Date.now()) / 1000)) : null);
      const remainingText = remaining === null
        ? ''
        : t('（剩余约 {minutes} 分钟）', { minutes: Math.max(1, Math.ceil(remaining / 60)) });
      await this.#send(
        chatId,
        t('请用另一台设备扫码完成授权{remaining}。', { remaining: remainingText }),
      );
      const response = await this.#client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
        },
      });
      if (response?.code && response.code !== 0) throw new Error('Feishu QR message send failed');
    } catch {
      await this.#send(chatId, t('二维码暂时无法发送，请直接打开授权链接：\n{url}', { url }));
    }
  }

  #repairStatusText(snapshot, { verificationFocused = false } = {}) {
    if (snapshot.state === 'succeeded') {
      return t('✅ 修复完成：已实测收到 card.action.trigger，菜单按钮现在可用。');
    }
    if (snapshot.state === 'expired' || snapshot.error?.code === 'expired_token') {
      return t('授权链接已过期；平台未返回成功结果，无法确认已修复。发送 /repair 生成新链接。');
    }
    if (snapshot.state === 'cancelled' || snapshot.error?.code === 'abort') {
      return t('已取消本次修复授权，未确认完成修复。');
    }
    if (snapshot.error?.code === 'access_denied') {
      return t('你已取消或拒绝授权，没有确认修复；发送 /repair 可重试。');
    }
    if (snapshot.error?.code === 'card_action_probe_timeout'
      || snapshot.error?.code === 'card-action-probe-timeout') {
      return t('授权已提交，但未收到测试按钮回调。可能尚未点击或配置仍在传播；稍后发送 /repair verify 查询，不要盲目重复授权。');
    }
    if (snapshot.state === 'error') {
      return t('修复流程暂时失败，现有机器人连接不受影响；发送 /repair 可重试。');
    }
    if (snapshot.state === 'saving') {
      return t('授权已确认，正在等待专用测试按钮的真实回调；回调到达前不会宣告成功。');
    }
    if (verificationFocused) {
      return t('授权尚未完成，暂时不能验证卡片按钮。请先打开授权链接并确认。');
    }
    const remaining = snapshot.remainingSeconds === null
      ? ''
      : t('，剩余约 {minutes} 分钟', { minutes: Math.max(1, Math.ceil(snapshot.remainingSeconds / 60)) });
    return t('修复任务正在等待授权{remaining}。发送 /repair qr 可获取二维码，/repair cancel 可取消。', { remaining });
  }

  /**
   * Card button callback (card.action.trigger). The operator must be an
   * allowed sender: group members outside the allowlist must never drive
   * session binding, workspace switches or other card actions.
   */
  onCardAction(event) {
    const operatorOpenId = nonEmptyString(event?.operator?.open_id)
      ?? nonEmptyString(event?.operator?.user_id)
      // Keep accepting the legacy nested shape while preferring the current
      // card.action.trigger v2 payload used by the official SDK.
      ?? nonEmptyString(event?.operator?.operator_id?.open_id)
      ?? nonEmptyString(event?.operator?.operator_id?.user_id)
      ?? nonEmptyString(event?.open_id)
      ?? nonEmptyString(event?.user_id);
    if (!operatorOpenId) return Promise.resolve();
    if (!this.#accessPolicy
      && !this.#allowedSenderOpenIds.has('*')
      && !this.#allowedSenderOpenIds.has(operatorOpenId)) {
      // 群里提问卡的作答按钮：未授权者得到明确拒绝（不影响已授权成员作答）；
      // 其余卡片动作维持静默忽略，不向无关人员泄露菜单/会话信息。
      const deniedAction = nonEmptyString(callbackObject(event?.action?.value)?.action)
        ?? nonEmptyString(event?.action?.action);
      if (deniedAction?.startsWith('answer:') || deniedAction?.startsWith('answerCustom:')) {
        const deniedChatId = nonEmptyString(event?.context?.open_chat_id)
          ?? nonEmptyString(event?.open_chat_id)
          ?? nonEmptyString(event?.chat_id);
        if (deniedChatId) {
          const deniedMessageId = nonEmptyString(event?.context?.open_message_id)
            ?? nonEmptyString(event?.open_message_id)
            ?? nonEmptyString(event?.message_id);
          return this.#send(deniedChatId, t('你没有权限回答这个问题。'), { replyTo: deniedMessageId })
            .catch(() => undefined);
        }
      }
      this.#logger.warn?.('[dsh-feishu] ignoring card action from an unallowed legacy sender');
      return Promise.resolve();
    }
    const actionValue = callbackObject(event?.action?.value);
    const formValue = callbackObject(event?.action?.form_value);
    const action = nonEmptyString(actionValue.action)
      ?? nonEmptyString(event?.action?.action);
    if (!action) return Promise.resolve();
    // select_static dropdown: resolve pickers to their target actions
    const option = callbackSingleOption(event?.action?.option)
      ?? (action.endsWith('_pick') ? callbackMultiOptionValues(event?.action?.options)[0] : null);
    // The official Card 2.0 callback currently uses a comma-separated string
    // for multi-select values; older SDKs emitted arrays or value objects.
    const multiValues = [...new Set([
      ...callbackMultiOptionValues(actionValue.options),
      ...callbackMultiOptionValues(event?.action?.options),
      ...callbackMultiOptionValues(formValue[action]),
      ...(action === 'watch_add' || action === 'watch_remove'
        ? callbackMultiOptionValues(event?.action?.option)
        : []),
    ])];
    // 菜单下拉的「更多」哨兵：转成已有的列表卡动作（sessions / workspaces /
    // presets / models），不新增卡片动作语义。必须在 _pick 映射之前拦截，
    // 否则哨兵会被拼成 workspace:<哨兵> 之类的无效路径。
    const moreListAction = typeof option === 'string'
      ? (option === MENU_MORE_SENTINELS.sessions ? 'sessions'
        : option === MENU_MORE_SENTINELS.workspaces ? 'workspaces'
        : option === MENU_MORE_SENTINELS.presets ? 'presets'
        : option === MENU_MORE_SENTINELS.models ? 'models'
        : null)
      : null;
    const resolvedAction = moreListAction
      ?? (action === 'workspace_pick' && typeof option === 'string'
      ? `workspace:${option}`
      : action === 'session_pick' && typeof option === 'string'
        ? `use:${option}`
        : action === 'preset_pick' && typeof option === 'string'
          ? `preset:select:${option}`
          : action === 'model_pick' && typeof option === 'string'
            ? `model:select:${option}`
            : action === 'reasoning_pick' && typeof option === 'string'
              ? `reasoning:select:${option}`
              : action === 'archive_pick' && typeof option === 'string'
              ? `archive:${option}`
              : action === 'steer_pick' && typeof option === 'string'
                ? `steer:${option}`
                // 插件注入的下拉：值就是 `<providerId>:<optionKey>`，展开成
                // 与按钮相同的 `assistant_opt:` 动作再统一分派。
                : action === ASSISTANT_OPTION_PICK_ACTION && typeof option === 'string'
                  ? `assistant_opt:${option}`
                  : action);
    const messageId = nonEmptyString(event?.context?.open_message_id)
      ?? nonEmptyString(event?.open_message_id)
      ?? nonEmptyString(event?.message_id);
    // 通知动作卡把按下编码成 `nx1|<nonce>|<actionId>`：它自带 nonce 注册表，
    // 访问校验/首按领取/分派都在共享按压管线里完成，这里先认领再落到既有分支。
    // 认领在查 #cardKeys 之前，通知卡因此不依赖菜单卡路由容量（>200 淘汰）。
    const notificationPress = parseNotificationActionPress(event?.action?.value);
    if (notificationPress) {
      return this.#handleNotificationCardPress(event, {
        parsed: notificationPress,
        messageId,
        operatorOpenId,
      });
    }
    const queuePress = parseQueueCardPress(event?.action?.value);
    if (queuePress) {
      return this.#handleQueueCardPress(event, {
        parsed: queuePress,
        messageId,
        operatorOpenId,
      });
    }
    // 失败回执卡（fc1|<nonce>|<action>）：自带 nonce 注册表，与排队/通知卡同一
    // 套「先领取再分派」的按压管线，不占用菜单卡路由容量。
    const failurePress = parseFailureCardPress(event?.action?.value);
    if (failurePress) {
      return this.#handleFailureCardPress(event, {
        parsed: failurePress,
        messageId,
        operatorOpenId,
      });
    }
    let route = messageId ? this.#cardKeys.get(messageId) : null;
    // 卡片交互算一次活动：这张菜单卡的刷新登记按「10 分钟无刷新/交互」惰性注销。
    if (route && messageId) this.#touchRunningRefresh(messageId);
    // 模型卡窗口起点：null 表示「未定位」（打开时让当前模型居中），
    // 数字表示沿用该窗口（model:select:/reasoning:select: 刷新不跳窗）。
    const modelOffset = route?.modelOffset ?? null;
    const presetPage = route?.presetPage ?? 0;
    const workspacePage = route?.workspacePage ?? 0;
    // 事件通知分页卡的动作值 notice:<storeKey>:<page>（解析见 #parseNoticeAction）。
    // 交互响应类动作（审批/提问作答/通知翻页）不走命令权限：先于路由判定求值，
    // 「已登记卡」与「旧卡路由重建」两条路径共用同一口径。
    const isInteractionResponse = resolvedAction.startsWith('approve:')
      || resolvedAction.startsWith('reject:')
      || resolvedAction.startsWith('answer:')
      // 通知翻页是只读导航：凡能看到通知的人都可以翻页，不走命令权限。
      || resolvedAction.startsWith('notice:');
    const noticeAction = action.startsWith('notice:') ? this.#parseNoticeAction(action) : null;
    let routeWasReconstructed = false;
    if (!route) {
      // 通知分页卡先于路由兜底：#cardKeys 容量淘汰可能先于通知状态发生，
      // 此时分页状态仍在，按通知自带的会话类型评估同一套访问策略后照常翻页；
      // 状态也没了（重启/TTL 过期）时，无统一策略明确回复「已过期」，有策略
      // 则维持 fail-closed 静默——无法证明这张卡来自本机器人，不能回应它。
      if (noticeAction) {
        const noticeState = this.#liveNoticeCard(noticeAction.storeKey);
        if (noticeState) {
          const noticeType = noticeState.key.startsWith('p2p:') ? 'direct' : 'group';
          let noticeAllowed = true;
          if (this.#accessPolicy) {
            const noticeAccess = evaluateInboundAccess(this.#accessPolicy, {
              conversationType: noticeType,
              senderIds: operatorOpenId,
              // 翻页是只读导航，与审批/提问按钮同类，不走命令权限。
              isCommand: false,
            });
            noticeAllowed = noticeAccess.allowed;
            if (!noticeAllowed) this.#logAccessDenied(noticeType, noticeAccess.reason);
          }
          if (noticeAllowed) {
            return this.#flipNoticeCard({
              storeKey: noticeAction.storeKey,
              page: noticeAction.page,
              chatId: noticeState.chatId,
              reply: (text) => this.#send(noticeState.chatId, text, { replyTo: messageId }),
            }).catch(() => undefined);
          }
          return Promise.resolve();
        }
        if (!this.#accessPolicy) {
          const chatId = nonEmptyString(event?.context?.open_chat_id)
            ?? nonEmptyString(event?.open_chat_id)
            ?? nonEmptyString(event?.chat_id);
          if (chatId) {
            this.#send(chatId, t('这条通知已过期或不存在，无法翻页。'), { replyTo: messageId })
              .catch(() => undefined);
          }
        }
        return Promise.resolve();
      }
      // 卡片路由持久化（86185336）只覆盖部署后发出的卡；部署前发出的旧菜单卡
      // 在 state.json 里没有可水合的路由，重启后按压会落到这里。旧处理是
      // accessPolicy 存在时整体静默——用户手里的旧助手中心卡从此毫无反馈，
      // 「重启后切换工作区/模型没反应」的现场即由此而来。现在先尝试用事件自带
      // 的会话身份反查对话键重建路由（能证明卡属于本机器人的哪个对话才合成），
      // 重建成功且按同一套统一策略放行时，让动作继续走与已登记卡完全相同的
      // 分发路径；重建失败时给被策略允许的操作者明确回执，未授权者维持静默。
      // 重建不再以配置了 accessPolicy 为前提：无策略的部署同样用会话绑定/watch
      // 反查（例如话题里 watch-only 会话的完成卡被路由淘汰后），按钮要能恢复
      // 工作，而不是只剩一条「菜单已过期」提示。
      const chatId = nonEmptyString(event?.context?.open_chat_id)
        ?? nonEmptyString(event?.open_chat_id)
        ?? nonEmptyString(event?.chat_id);
      const reconstructed = this.#reconstructCardRoute(messageId, operatorOpenId, chatId);
      if (reconstructed) {
        const reconstructedType = reconstructed.key.startsWith('p2p:') ? 'direct' : 'group';
        const reconstructedAccess = evaluateInboundAccess(this.#accessPolicy, {
          conversationType: reconstructedType,
          senderIds: operatorOpenId,
          isCommand: !isInteractionResponse,
        });
        if (reconstructedAccess.allowed) {
          this.#logger.info?.('[dsh-feishu] 旧卡路由重建 [card route reconstructed]', {
            event: 'card_action_route_reconstructed',
            messageId,
            action,
            operatorOpenId,
            chatId,
            conversationKey: reconstructed.key,
            conversationType: reconstructedType,
          });
          route = reconstructed;
          routeWasReconstructed = true;
        } else {
          this.#logAccessDenied(reconstructedType, reconstructedAccess.reason);
          if (reconstructedAccess.reason === 'command-not-allowed') {
            return this.#send(reconstructed.chatId, t(COMMAND_PERMISSION_DENIED_MESSAGE))
              .catch(() => undefined);
          }
          // 与已登记卡的拒绝口径一致：交互类动作（审批/作答）明确拒绝，
          // 其余静默。
          if (resolvedAction.startsWith('answer:') || resolvedAction.startsWith('answerCustom:')) {
            return this.#send(reconstructed.chatId, t('你没有权限回答这个问题。'))
              .catch(() => undefined);
          }
          return Promise.resolve();
        }
      } else {
        // 无法证明这张卡属于本机器人的哪个对话：维持 fail-closed 边界的其余
        // 部分（不执行任何动作、不泄露菜单/会话信息），但统一口径不再对被
        // 策略允许的操作者静默——「点了没反应」至少要换来一条明确指引。
        // 会话类型按群聊天记忆 best-effort 判定：未知的聊天 id 在 allowlist
        // 部署下多半不在群名单里，保持静默（陌生卡不回应的安全边界不变）。
        this.#logger.warn?.('[dsh-feishu] 卡片动作丢弃：本进程未登记该卡 [unknown card action dropped]', {
          event: 'card_action_unknown_card',
          messageId,
          action,
          operatorOpenId,
          chatId,
          hasAccessPolicy: this.#accessPolicy != null,
        });
        if (!this.#accessPolicy) {
          // Legacy callers without a unified policy still receive the current
          // expired-card guidance introduced by the upstream thread-reply fix.
          // The card predates this process (the in-memory mapping resets on
          // restart) or never came from us: nudge instead of staying silent.
          if (chatId) {
            this.#send(chatId, t('这个菜单已过期，请回复 /m 重新打开。'), { replyTo: messageId }).catch(() => undefined);
          }
          return Promise.resolve();
        }
        if (!chatId) return Promise.resolve();
        // 未知归属的卡统一按群场景 best-effort 评估：allowlist 部署下不在群
        // 名单里的操作者依旧静默；被允许的操作者至少得到明确指引。
        const strayAccess = evaluateInboundAccess(this.#accessPolicy, {
          conversationType: 'group',
          senderIds: operatorOpenId,
          isCommand: !isInteractionResponse,
        });
        if (strayAccess.allowed) {
          this.#send(chatId, t('这个菜单已过期，请回复 /m 重新打开。'), { replyTo: messageId })
            .catch(() => undefined);
        } else if (strayAccess.reason === 'command-not-allowed') {
          this.#send(chatId, t(COMMAND_PERMISSION_DENIED_MESSAGE), { replyTo: messageId })
            .catch(() => undefined);
        }
        return Promise.resolve();
      }
    }
    const conversationType = this.#cardConversationType(route);
    const access = evaluateInboundAccess(this.#accessPolicy, {
      conversationType,
      senderIds: operatorOpenId,
      // These buttons are the card equivalent of an ordinary approval or
      // question reply. Every other card action remains command-gated.
      isCommand: !isInteractionResponse,
    });
    if (!access.allowed) {
      this.#logAccessDenied(conversationType, access.reason);
      if (access.reason === 'command-not-allowed') {
        return this.#send(route.chatId, t(COMMAND_PERMISSION_DENIED_MESSAGE))
          .catch(() => undefined);
      }
      // 提问作答按钮：未授权者得到明确拒绝（不影响已授权成员作答）；
      // 其余交互动作（审批等）保持静默。
      if (resolvedAction.startsWith('answer:') || resolvedAction.startsWith('answerCustom:')) {
        return this.#send(route.chatId, t('你没有权限回答这个问题。'))
          .catch(() => undefined);
      }
      return Promise.resolve();
    }
    // A used card is recent even if it was first created long ago.
    this.#cardKeys.delete(messageId);
    this.#cardKeys.set(messageId, route);
    const newSessionActionId = nonEmptyString(actionValue.newSessionActionId);
    if (resolvedAction === 'new' && (!route.menuContext || !newSessionActionId)) {
      // 路由重建的旧卡没有可校验的 newSessionActionId（内存上下文不持久化）：
      // 新会话按钮不能直接执行，但必须给明确指引而不是静默。
      if (routeWasReconstructed && !route.menuContext) {
        return this.#send(route.chatId, t('这张卡片来自服务重启之前，请回复 /m 重新打开菜单后再新建会话。'), { replyTo: messageId })
          .catch(() => undefined);
      }
      return Promise.resolve();
    }
    const entry = { ...route, messageId, selections: multiValues, operatorOpenId, newSessionActionId, modelOffset, presetPage, workspacePage };
    const source = nonEmptyString(actionValue.source);
    const formText = nonEmptyString(formValue.steer_text);
    // 过程卡输入框形态的 form_value：输入框 name=step_prompt_text。
    const stepPromptText = nonEmptyString(formValue.step_prompt_text);
    const eventId = nonEmptyString(event?.event_id)
      ?? nonEmptyString(event?.header?.event_id)
      ?? nonEmptyString(event?.uuid)
      ?? nonEmptyString(event?.header?.uuid);
    const identity = JSON.stringify({
      messageId,
      newSessionActionId,
      resolvedAction,
      option,
      multiValues,
      source,
      formText,
      stepPromptText,
    });
    const isStepStop = resolvedAction === 'step_stop';
    const isStop = resolvedAction === 'stop' || isStepStop;
    const rawSteer = resolvedAction.startsWith('steer:')
      ? resolvedAction.slice('steer:'.length)
      : null;
    const isCustomSteer = rawSteer === 'custom' || rawSteer === STEER_CUSTOM_SENTINEL;
    const isRealSteer = (action === 'steer'
      && source === 'quick'
      && option !== null
      && option !== STEER_CUSTOM_SENTINEL)
      || (action === 'steer' && source === 'form' && formText !== null)
      || (rawSteer !== null && rawSteer !== '' && !isCustomSteer)
      || (action === 'step_prompt_submit' && source === 'form' && stepPromptText !== null);

    return this.#queueCardAction(entry, identity, async () => {
      // 过程卡交互区：停止 / 展开输入框 / 取消输入 / 表单提交提示词。
      if (action === 'step_stop') {
        await this.#handleStepCardStop(entry);
        return;
      }
      if (action === 'step_prompt') {
        await this.#handleStepCardPromptToggle(entry, true);
        return;
      }
      if (action === 'step_prompt_cancel') {
        await this.#handleStepCardPromptToggle(entry, false);
        return;
      }
      if (action === 'step_prompt_submit') {
        await this.#handleStepCardPromptSubmit(entry, stepPromptText ?? '');
        return;
      }
      // 补充指令卡片：快捷下拉(source=quick, option=指令) / 表单提交(source=form)
      if (action === 'steer') {
        if (source === 'quick' && option) {
          if (option === STEER_CUSTOM_SENTINEL) {
            await this.#sendCard(entry.chatId, customSteerCard(), {
              key: entry.key,
              updateMessageId: entry.messageId,
              replyTo: entry.messageId,
            });
            return;
          }
          await this.#sendSteer(entry, option);
          return;
        }
        if (source === 'form') {
          if (formText) {
            await this.#sendSteer(entry, formText);
            return;
          }
          await this.#send(entry.chatId, t('请输入补充指令后再提交。'), { replyTo: entry.messageId ?? null });
          return;
        }
      }
      await this.#handleCardAction(resolvedAction, { ...entry, actor: entry.operatorOpenId });
    }, {
      lane: isStop || isRealSteer ? 'control' : 'regular',
      coalesceStop: isStop,
      eventId,
      operatorOpenId,
    });
  }

  #pruneCompletedCardActions(now = Date.now()) {
    for (const [key, expiresAt] of this.#completedCardActions) {
      if (expiresAt <= now) this.#completedCardActions.delete(key);
    }
    while (this.#completedCardActions.size > MAX_COMPLETED_CARD_ACTIONS) {
      const oldest = this.#completedCardActions.keys().next().value;
      if (oldest === undefined) break;
      this.#completedCardActions.delete(oldest);
    }
  }

  #rememberCompletedCardAction(key, now = Date.now()) {
    if (!key) return;
    this.#completedCardActions.delete(key);
    this.#completedCardActions.set(key, now + CARD_ACTION_DEDUPE_TTL_MS);
    this.#pruneCompletedCardActions(now);
  }

  #notifyCardOverflow(entry) {
    const conversation = entry.key;
    const now = Date.now();
    const existing = this.#cardOverloadNoticeAt.get(conversation);
    if (existing?.task || (existing && now - existing.at < CARD_OVERLOAD_NOTICE_COOLDOWN_MS)) {
      return existing?.task ?? Promise.resolve();
    }
    this.#logger.warn?.('[dsh-feishu] card action queue is full; dropping callbacks');
    let tracked;
    tracked = this.#send(entry.chatId, t('操作过于频繁，请稍后再试。'), { replyTo: entry.messageId ?? null })
      .catch(() => undefined)
      .finally(() => {
        this.#cardActionTasks.delete(tracked);
        const current = this.#cardOverloadNoticeAt.get(conversation);
        if (current?.task === tracked) this.#cardOverloadNoticeAt.set(conversation, { at: current.at, task: null });
      });
    this.#cardOverloadNoticeAt.delete(conversation);
    this.#cardOverloadNoticeAt.set(conversation, { at: now, task: tracked });
    this.#cardActionTasks.add(tracked);
    while (this.#cardOverloadNoticeAt.size > 200) {
      const oldest = this.#cardOverloadNoticeAt.keys().next().value;
      if (oldest === undefined) break;
      this.#cardOverloadNoticeAt.delete(oldest);
    }
    return tracked;
  }

  #queueCardAction(entry, identity, task, {
    lane = 'regular',
    coalesceStop = false,
    eventId = null,
    operatorOpenId = null,
  } = {}) {
    const conversation = entry.key;
    const completedKey = eventId
      ? `${conversation}\0${operatorOpenId ?? ''}\0event:${eventId}`
      : null;
    const dedupeKey = completedKey
      ?? `${conversation}\0${operatorOpenId ?? ''}\0action:${identity}`;
    const now = Date.now();
    this.#pruneCompletedCardActions(now);
    if (completedKey && (this.#completedCardActions.get(completedKey) ?? 0) > now) {
      return Promise.resolve();
    }
    const duplicate = this.#cardActionInFlight.get(dedupeKey);
    if (duplicate) return duplicate;
    if (coalesceStop) {
      const pendingStop = this.#cardStopInFlight.get(conversation);
      if (pendingStop) {
        if (completedKey) {
          // Remember only a bounded LRU of provider ids while the shared stop
          // is unresolved. They become completed only after that stop settles.
          this.#cardStopFollowers.delete(completedKey);
          this.#cardStopFollowers.set(completedKey, pendingStop);
          while (this.#cardStopFollowers.size > MAX_COMPLETED_CARD_ACTIONS) {
            const oldest = this.#cardStopFollowers.keys().next().value;
            if (oldest === undefined) break;
            this.#cardStopFollowers.delete(oldest);
          }
        }
        return pendingStop;
      }
    }

    const control = lane === 'control';
    const tails = control ? this.#cardControlTails : this.#cardActionTails;
    const counts = control ? this.#cardControlCounts : this.#cardActionCounts;
    const limit = control ? MAX_PENDING_CARD_CONTROLS_PER_KEY : MAX_PENDING_CARD_ACTIONS_PER_KEY;
    const pending = counts.get(conversation) ?? 0;
    // Reserve one bounded control slot for stop. All further stop clicks join
    // that task, so a flood cannot grow the queue beyond limit + 1.
    const pendingLimit = coalesceStop ? limit + 1 : limit;
    if (pending >= pendingLimit) {
      return this.#notifyCardOverflow(entry);
    }

    const previous = tails.get(conversation) ?? Promise.resolve();
    counts.set(conversation, pending + 1);

    let tracked;
    let started = false;
    tracked = previous
      .catch(() => undefined)
      .then(async () => {
        this.#signal?.throwIfAborted();
        started = true;
        await task();
      })
      .catch(async (error) => {
        if (this.#signal?.aborted) return;
        await this.#sendFailure(entry.chatId, error, { logLabel: 'card action', replyTo: entry.messageId });
      })
      .finally(() => {
        if (this.#cardActionInFlight.get(dedupeKey) === tracked) {
          this.#cardActionInFlight.delete(dedupeKey);
        }
        if (started && completedKey) {
          this.#rememberCompletedCardAction(completedKey);
        }
        if (coalesceStop && this.#cardStopInFlight.get(conversation) === tracked) {
          this.#cardStopInFlight.delete(conversation);
        }
        if (coalesceStop) {
          const settledAt = Date.now();
          for (const [followerKey, pendingStop] of this.#cardStopFollowers) {
            if (pendingStop !== tracked) continue;
            this.#cardStopFollowers.delete(followerKey);
            this.#rememberCompletedCardAction(followerKey, settledAt);
          }
        }
        if (tails.get(conversation) === tracked) tails.delete(conversation);
        const remaining = (counts.get(conversation) ?? 1) - 1;
        if (remaining > 0) counts.set(conversation, remaining);
        else counts.delete(conversation);
        this.#cardActionTasks.delete(tracked);
      });
    this.#cardActionInFlight.set(dedupeKey, tracked);
    if (coalesceStop) this.#cardStopInFlight.set(conversation, tracked);
    this.#cardActionTasks.add(tracked);
    tails.set(conversation, tracked);
    return tracked;
  }

  async #handleCardAction(action, {
    chatId,
    key,
    messageId = null,
    conversationWorkspace,
    sessionWorkspace = null,
    sessionPage = 0,
    sessionLimit = null,
    modelOffset = null,
    runningPage = null,
    workspacePage = 0,
    selections = [],
    actor = null,
    menuContext = null,
    newSessionActionId = null,
    fromMessageQueue = false,
    // 原始发起消息（只有「编号回复」这类手里还有事件的入口才传）：切换工作区
    // / 采纳会话时据此判断发起处是不是私聊主界面，见
    // #workspaceSwitchClearScopes。真正的卡片按压不传——卡片自身的 messageId
    // 不是发起消息，拿它判定会把话题内的切换误判成主界面切换。
    originThreadId = null,
    originMessageId = null,
  }) {
    // Confirmations triggered by a card interaction stay anchored to the
    // card's message so they land inside the same Feishu topic.
    this.#rememberTopicReply(messageId, key);
    const reply = (text) => this.#send(chatId, text, { replyTo: messageId });
    // 事件通知分页卡翻页：notice:<storeKey>:<page>。storeKey 在通知发出时
    // 登记进 #noticeCards（bridge 进程内，有界 + TTL）；翻页 = patch 原卡。
    // 过期/缺失/patch 失败都由 #flipNoticeCard 给出明确提示，不静默。
    if (action.startsWith('notice:')) {
      const parsed = this.#parseNoticeAction(action);
      await this.#flipNoticeCard({
        storeKey: parsed?.storeKey ?? '',
        page: parsed?.page ?? 0,
        chatId,
        reply,
      });
      return;
    }
    // Approval card buttons: approve:<approvalId> / reject:<approvalId>
    if (action.startsWith('approve:') || action.startsWith('reject:')) {
      const sep = action.indexOf(':');
      const approvalId = action.slice(sep + 1);
      const outcome = action.startsWith('approve:') ? 'allowed-once' : 'rejected';
      // Bind the decision to the operator so another allowed group member
      // cannot decide someone else's approval.
      const submitted = await this.#approvals.submitByApprovalId(approvalId, outcome, { actor });
      if (!submitted) {
        await reply(t('该审批已处理或不存在，无需重复操作。')).catch(() => undefined);
      }
      return;
    }
    // Question option buttons: answer:<interactionId>:<index>:<optionLabel>
    if (action.startsWith('answer:')) {
      const rest = action.slice('answer:'.length);
      const firstSep = rest.indexOf(':');
      if (firstSep !== -1) {
        const interactionId = rest.slice(0, firstSep);
        const afterId = rest.slice(firstSep + 1);
        const indexSep = afterId.indexOf(':');
        const indexText = indexSep === -1 ? afterId : afterId.slice(0, indexSep);
        const optionLabel = indexSep === -1 ? '' : afterId.slice(indexSep + 1);
        const qKey = this.#interactionKeys.get(interactionId);
        const pending = qKey ? this.#pendingInteractions.get(qKey) : null;
        // Only the actor who started the interaction may answer it, and the
        // card must still target the current question (a stale card from an
        // earlier question in a multi-question interaction must not submit).
        // 群目标的交互提问（groupAnswer）放宽为「通过该群访问策略的成员」：
        // onCardAction 已在上游按该群策略放行/明确拒绝，这里不再限定发起者。
        if (pending && pending.kind === 'question' && !pending.submitting
          && (pending.groupAnswer === true || pending.actor === actor)
          && Number(indexText) === pending.index) {
          await this.#submitQuestionAnswer(pending, optionLabel, { chatId, questionMessageId: messageId });
        } else {
          // issue #162：pending 已清除时区分「已答过」与「其他客户端处理」，
          // 避免对同一张提问卡的重复点击弹出误导提示。
          const staleNotice = pending
            ? INTERACTION_RESOLVED_TEXT()
            : this.#isAnsweredInteraction(interactionId)
              ? t('这个问题已经回答过了。')
              : INTERACTION_RESOLVED_TEXT();
          await reply(staleNotice).catch(() => undefined);
        }
      }
      return;
    }
    // issue #162：自定义答案入口——与 answer: 同构校验；通过后引导用户直接
    // 发送文字消息（canClaimInteractionReply 语义：同 actor 的文本即答案）。
    if (action.startsWith('answerCustom:')) {
      const rest = action.slice('answerCustom:'.length);
      const sep = rest.indexOf(':');
      if (sep !== -1) {
        const interactionId = rest.slice(0, sep);
        const indexText = rest.slice(sep + 1);
        const qKey = this.#interactionKeys.get(interactionId);
        const pending = qKey ? this.#pendingInteractions.get(qKey) : null;
        if (pending && pending.kind === 'question' && !pending.submitting
          && (pending.groupAnswer === true || pending.actor === actor)
          && Number(indexText) === pending.index) {
          await reply(t('想自定义答案？直接发送文字消息即可，将作为本题答案提交。')).catch(() => undefined);
        } else if (!pending && this.#isAnsweredInteraction(interactionId)) {
          await reply(t('这个问题已经回答过了。')).catch(() => undefined);
        } else {
          await reply(INTERACTION_RESOLVED_TEXT()).catch(() => undefined);
        }
      }
      return;
    }
    // 跨机器人运行中会话：菜单区块的「查看全部」与独立列表卡翻页。
    if (action === 'running' || /^running:\d+$/.test(action)) {
      const page = action === 'running' ? 0 : Number(action.slice('running:'.length));
      await this.#showRunningSessions(
        { chatId, key, replyTo: messageId },
        { updateMessageId: messageId, page: Math.max(0, page) },
      );
      return;
    }
    // 手动刷新：菜单卡重开一次（重新取全部区块），运行中列表卡重渲染当前页。
    if (action === 'running_refresh') {
      if (Number.isSafeInteger(runningPage)) {
        await this.#showRunningSessions(
          { chatId, key, replyTo: messageId },
          { updateMessageId: messageId, page: runningPage },
        );
      } else {
        await this.#sendMenuCard(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      }
      return;
    }
    // 其他机器人创建的会话：只读，明确解释归属，绝不跨机器人绑定。
    if (action.startsWith('running_foreign:')) {
      const bot = action.slice('running_foreign:'.length) || t('其他机器人');
      await reply(t('该会话属于 {bot}，无法在此切换', { bot }));
      return;
    }
    if (action === 'sessions' || /^sessions:\d+$/.test(action)) {
      const page = action === 'sessions' ? 0 : Number(action.slice('sessions:'.length));
      await this.#showSessions(
        { chatId, key, replyTo: messageId },
        sessionWorkspace,
        page,
        { updateMessageId: messageId, limit: sessionLimit },
      );
      return;
    }
    if (action === 'workspaces' || /^workspaces:\d+$/.test(action)) {
      const page = action === 'workspaces' ? 0 : Number(action.slice('workspaces:'.length));
      // Assistant-center gate: no notification binding, no workspace list.
      if (!this.#workspaceSwitchAllowed()) {
        await this.#send(chatId, t('当前机器人未绑定工作区，暂不能切换。'), { replyTo: messageId });
        return;
      }
      await this.#showWorkspaces({ chatId, key, replyTo: messageId }, { updateMessageId: messageId, page: Math.max(0, page) });
      return;
    }
    // The menu's create-workspace button carries the text command itself, so
    // the reply stays identical to typing /wsnew (including the usage prompt).
    if (action === '/wsnew') {
      // Same assistant-center gate as the workspace list entry.
      if (!this.#workspaceSwitchAllowed()) {
        await this.#send(chatId, t('当前机器人未绑定工作区，暂不能切换。'), { replyTo: messageId });
        return;
      }
      const workspaceCommand = await runWorkspaceCommand('/wsnew', this.#harness, key, {
        ...this.#workspaceCommandOptions(key),
        privateChat: this.#isPrivateChatKey(key),
        // 菜单按钮同样是一次切换：私聊主界面的 managed 话题键要把 chat 级
        // scope 键一起清，否则主界面下一条消息仍在旧目录复用旧会话。
        clearScopes: this.#workspaceSwitchClearScopes(key, {
          threadId: originThreadId,
          messageId: originMessageId,
        }),
        ...(chatId ? { actorChatId: String(chatId) } : {}),
        ...(messageId ? { actorMessageId: String(messageId) } : {}),
      });
      for (const reply of workspaceCommand?.messages ?? (workspaceCommand?.message ? [workspaceCommand.message] : [])) {
        await this.#send(chatId, reply, { replyTo: messageId });
      }
      return;
    }
    if (action === 'watchlist') {
      await this.#showWatchList(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    // 多选关注下拉：action=watch_add / watch_remove，选中项在 selections 数组
    if (action === 'watch_add' || action === 'watch_remove') {
      if (selections.length === 0) {
        await reply(t('请先选择至少一个会话。'));
        return;
      }
      let changed = 0;
      let failed = 0;
      if (action === 'watch_add') {
        let freshTargets = new Map();
        try {
          freshTargets = await this.#freshWatchTargets(sessionWorkspace);
        } catch (error) {
          this.#logger.warn?.('[dsh-feishu] batch watch validation failed:', error.message);
        }
        for (const sessionId of selections) {
          const validatedTarget = freshTargets.get(sessionId);
          if (!validatedTarget) {
            failed += 1;
            continue;
          }
          const result = await this.#runWatch(key, chatId, sessionId, {
            notify: false,
            validatedTarget,
            replyTo: messageId,
          });
          if (result.changed) changed += 1;
          else if (!result.ok) failed += 1;
        }
      } else {
        for (const sessionId of selections) {
          const result = await this.#runUnwatch(key, chatId, sessionId, { notify: false });
          if (result.changed) changed += 1;
          else if (!result.ok) failed += 1;
        }
      }
      const summary = changed > 0 && failed > 0
        ? action === 'watch_add'
          ? t('已批量关注 {count} 个会话，另有 {failed} 个未成功。', { count: changed, failed })
          : t('已取消关注 {count} 个会话，另有 {failed} 个未成功。', { count: changed, failed })
        : changed > 0
          ? action === 'watch_add'
            ? t('已批量关注 {count} 个会话。', { count: changed })
            : t('已取消关注 {count} 个会话。', { count: changed })
          : failed > 0
            ? t('所选会话均未处理成功，请稍后重试。')
            : action === 'watch_add'
              ? t('所选会话已在关注列表中。')
              : t('所选会话已不在关注列表中。');
      try {
        await this.#showWatchList(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu] watch list refresh failed:', error.message);
      }
      await reply(summary).catch((error) => {
        this.#logger.warn?.('[dsh-feishu] watch batch summary failed:', error.message);
      });
      return;
    }
    if (action === 'new') {
      if (menuContext || newSessionActionId) {
        await this.#handleNewSessionMenu({ key, chatId, messageId, menuContext, newSessionActionId });
        return;
      }
      // A queued menu pick runs after earlier messages; busy no longer blocks:
      // the reset lands immediately and the old task keeps running into the old
      // session. Only a pending question or approval still refuses.
      if (this.#hasPendingInteraction(key)) {
        await reply(newConversationPendingInteractionMessage());
        return;
      }
      // A queued menu pick runs after earlier messages; busy no longer blocks:
      // the reset lands immediately and the old task keeps running into the old
      // session. Only a pending question or approval still refuses. The busy
      // note reads only a queue entry that is not this pick's own: a queued
      // pick runs inside #handle while its own entry still sits in #queues.
      const busy = !fromMessageQueue && this.#queues.has(key);
      const receipt = await startNewConversation({ state: this.#state, harness: this.#harness, key });
      await reply(busy ? `${newConversationWhileBusyNotice()}\n${receipt}` : receipt);
      await this.#sendMenuCard(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    if (action === 'use:current') {
      const sessionId = this.#state.sessionFor(key);
      if (typeof sessionId !== 'string' || !sessionId) {
        await reply(t('当前没有绑定的会话，请先从会话列表选择。'));
        return;
      }
      await reply(t('已就绪，直接发消息即可继续当前会话。'));
      return;
    }
    if (action === 'archive_toggle' || action === 'archive:on' || action === 'archive:off') {
      const next = action === 'archive:on' ? true : action === 'archive:off' ? false : !(this.#state?.includesArchivedSessions?.() ?? false);
      await this.#state?.setIncludeArchivedSessions?.(next);
      await reply(
        next ? t('已开启：会话列表包含归档会话。') : t('已关闭：会话列表隐藏归档会话。'),
      );
      await this.#sendMenuCard(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    if (action === 'repair') {
      await reply(t('修复需在私聊中验证接入者身份，请直接发送 /repair 开始。'));
      return;
    }
    if (action === 'compact') {
      await this.#handleCompact(key, chatId, messageId);
      return;
    }
    if (action === 'clear') {
      await this.#handleClear(key, chatId, messageId);
      return;
    }
    if (action === 'stop') {
      await this.#handleStop(key, chatId, messageId);
      return;
    }
    if (action === 'steer') {
      await this.#showSteerCard(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    // 主菜单「补充指令」下拉：option = steer:<指令> / steer:custom
    if (action.startsWith('steer:')) {
      const raw = action.slice('steer:'.length);
      if (raw === 'custom') {
        await this.#sendCard(chatId, customSteerCard(), { key, updateMessageId: messageId, replyTo: messageId });
        return;
      }
      await this.#sendSteer({ key, chatId, messageId, actor }, raw);
      return;
    }
    if (action === 'presets' || /^presets:\d+$/.test(action)) {
      const page = action === 'presets' ? 0 : Number(action.slice('presets:'.length));
      await this.#showPresetCard(key, chatId, { updateMessageId: messageId, page: Math.max(0, page) });
      return;
    }
    if (action === 'models' || /^models:\d+$/.test(action)) {
      // models:N 的 N = 窗口起点 offset（◀/▶ 移动 ±MODEL_PAGE_SIZE）；
      // 不带 N 时打开「当前模型居中」的窗口。范围 clamp 在 #showModelCard。
      const requestedOffset = action === 'models'
        ? undefined
        : Number(action.slice('models:'.length));
      await this.#showModelCard(key, chatId, { updateMessageId: messageId, offset: requestedOffset });
      return;
    }
    if (action === 'status') {
      await this.#showStatusCard(key, chatId, { updateMessageId: messageId });
      return;
    }
    // 其它插件注入的助手中心选项：按钮 `assistant_opt:<providerId>:<key>`。
    // 提供者在注册表里找不到 / 抛错 / 超时都只影响这一次点击，绝不影响卡片。
    if (action.startsWith(`${ASSISTANT_OPTION_ACTION_PREFIX}:`)) {
      await this.#handleAssistantOptionPress(action, {
        chatId, key, messageId, actor,
      });
      return;
    }
    // 其它插件注入的工作区切换选项：按钮 `workspace_switch_opt:<providerId>:<key>`。
    // 找不到提供者 / 抛错 / 超时都只影响这一次点击，绝不影响列表卡。
    if (action.startsWith(`${WORKSPACE_SWITCH_OPTION_ACTION_PREFIX}:`)) {
      await this.#handleWorkspaceSwitchOptionPress(action, {
        chatId, key, messageId, actor, workspacePage,
      });
      return;
    }
    if (action === 'help') {
      await this.#showHelpCard(key, chatId, { updateMessageId: messageId });
      return;
    }
    if (action === 'back_to_menu') {
      await this.#sendMenuCard(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    if (action === 'preset_default') {
      await this.#handlePresetDefault(key, chatId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    if (action.startsWith('preset:select:')) {
      const presetId = action.slice('preset:select:'.length);
      // 哨兵值 = 用户在预设下拉里选了「跟随默认」
      if (presetId === PRESET_FOLLOW_DEFAULT_SENTINEL) {
        await this.#handlePresetDefault(key, chatId, { updateMessageId: messageId, replyTo: messageId });
        return;
      }
      await this.#handlePresetSelect(key, chatId, presetId, { updateMessageId: messageId, replyTo: messageId });
      return;
    }
    if (action.startsWith('model:select:')) {
      const modelId = action.slice('model:select:'.length);
      await this.#handleModelSelect(key, chatId, modelId, {
        updateMessageId: messageId, replyTo: messageId, offset: modelOffset,
        // modelOffset 为 null = 这张卡是助手中心菜单卡（不是模型列表卡）。
        // 从菜单卡下拉直接切换时不要换成「切换模型·更多」列表卡。
        refreshMenu: modelOffset === null,
      });
      return;
    }
    if (action.startsWith('reasoning:select:')) {
      const effort = action.slice('reasoning:select:'.length);
      await this.#handleReasoningSelect(key, chatId, effort, {
        updateMessageId: messageId, replyTo: messageId, offset: modelOffset,
        refreshMenu: modelOffset === null,
      });
      return;
    }
    if (action.startsWith('use:')) {
      if (conversationWorkspace !== undefined && conversationWorkspace !== this.#conversationWorkspace(key)) {
        await reply(t('这个菜单已过期，请回复 /m 重新打开。'));
        return;
      }
      await this.#bindSession(key, chatId, action.slice('use:'.length), {
        updateMessageId: messageId,
        replyTo: messageId,
        originThreadId,
        originMessageId,
      });
      return;
    }
    if (action.startsWith('workspace:')) {
      await this.#switchWorkspace(key, chatId, action.slice('workspace:'.length), {
        updateMessageId: messageId,
        replyTo: messageId,
        originThreadId,
        originMessageId,
      });
      return;
    }
    if (action.startsWith('unwatch:')) {
      const result = await this.#runUnwatch(key, chatId, action.slice('unwatch:'.length), { replyTo: messageId });
      if (result.ok && messageId) {
        await this.#showSessions(
          { chatId, key, replyTo: messageId },
          sessionWorkspace,
          sessionPage,
          { updateMessageId: messageId, limit: sessionLimit },
        );
      }
      return;
    }
    if (action.startsWith('watch:')) {
      const sessionId = action.slice('watch:'.length);
      const result = await this.#runWatch(key, chatId, sessionId, {
        workspaceHint: sessionWorkspace,
        replyTo: messageId,
      });
      if (result.ok && messageId) {
        await this.#showSessions(
          { chatId, key, replyTo: messageId },
          sessionWorkspace,
          sessionPage,
          { updateMessageId: messageId, limit: sessionLimit },
        );
      }
    }
  }

  /**
   * One injected assistant-hub option press.
   *
   * The provider gets a frozen context (where the press happened + who pressed)
   * plus `providerId`/`optionKey`, and may answer with one line of text for the
   * chat. Every failure mode — unknown provider (plugin unloaded), malformed
   * action, provider throw, timeout — answers one explicit line instead of
   * silently swallowing the press. The menu card is then refreshed so a
   * provider whose option list changed is shown as it now is.
   */
  async #handleAssistantOptionPress(action, { chatId, key, messageId = null, actor = null } = {}) {
    const rest = action.slice(ASSISTANT_OPTION_ACTION_PREFIX.length + 1);
    const separator = rest.indexOf(':');
    const providerId = separator > 0 ? rest.slice(0, separator) : '';
    const optionKey = separator > 0 ? rest.slice(separator + 1) : '';
    const reply = (text) => this.#send(chatId, text, { replyTo: messageId });
    const unavailable = t('这个插件选项已不可用，请回复 /m 重新打开菜单。');
    if (!this.#assistantOptions || !providerId || !optionKey) {
      await reply(unavailable);
      return;
    }
    const outcome = await this.#assistantOptions.dispatch(providerId, optionKey, {
      channel: 'feishu',
      botId: this.#botId,
      botName: this.#botName,
      conversationKey: key,
      workspace: this.#conversationWorkspace(key) ?? null,
      sessionId: typeof this.#state?.sessionFor === 'function' ? this.#state.sessionFor(key) : null,
      actor: typeof actor === 'string' && actor ? actor : null,
    });
    if (!outcome?.ok) {
      await reply(outcome?.reason === 'unknown-provider' || outcome?.reason === 'unknown-option'
        ? unavailable
        : t('插件选项执行失败，请稍后重试。'));
      return;
    }
    if (outcome.text) await reply(outcome.text);
    await this.#sendMenuCard(key, chatId, { updateMessageId: messageId, replyTo: messageId })
      .catch((error) => this.#logger.warn?.(
        '[dsh-feishu] could not refresh the menu after a plugin option press:',
        error?.message ?? error,
      ));
  }

  /**
   * One injected workspace-switch option press.
   *
   * Mirrors the assistant-hub option press: the provider gets a frozen context
   * (where the press happened, the picker's `paths`/`current`, and who pressed)
   * plus `providerId`/`optionKey`, and may answer with one line of text. Every
   * failure mode — unknown provider, malformed action, throw, timeout — answers
   * one explicit line instead of silently swallowing the press. The workspace
   * list card is then refreshed (same page) so a provider whose option list
   * changed is shown as it now is.
   *
   * `paths`/`current` come from the snapshot remembered for the pressed card's
   * message id, so pressing an old picker after opening another menu card still
   * shows that card's own workspace set; without one the conversation's live
   * workspace is used. The assistant-center gate applies here too: a bot
   * without a notification binding does not dispatch plugin options.
   */
  async #handleWorkspaceSwitchOptionPress(action, {
    chatId, key, messageId = null, actor = null, workspacePage = 0,
  } = {}) {
    const rest = action.slice(WORKSPACE_SWITCH_OPTION_ACTION_PREFIX.length + 1);
    const separator = rest.indexOf(':');
    const providerId = separator > 0 ? rest.slice(0, separator) : '';
    const optionKey = separator > 0 ? rest.slice(separator + 1) : '';
    const reply = (text) => this.#send(chatId, text, { replyTo: messageId });
    const unavailable = t('这个插件选项已不可用，请重新发送 /ws。');
    if (!this.#workspaceSwitchOptions || !providerId || !optionKey) {
      await reply(unavailable);
      return;
    }
    // Same assistant-center gate as the workspace entry itself: no gate, no press.
    if (!this.#workspaceSwitchAllowed()) {
      await this.#send(chatId, t('当前机器人未绑定工作区，暂不能切换。'), { replyTo: messageId });
      return;
    }
    // The picker remembered the exact snapshot it rendered (by message id), so
    // the provider sees the same paths/current the user did. A stale/unknown
    // picker degrades to the conversation's single-slot menu snapshot, then to
    // the live conversation workspace rather than blocking the press.
    const snapshot = this.#workspacePickerFor(messageId);
    const menu = snapshot ? null : this.#menus.get(key);
    const fromPicker = menu?.kind === 'workspaces';
    const paths = snapshot?.paths ?? (fromPicker && Array.isArray(menu.paths) ? menu.paths : []);
    const current = snapshot
      ? (snapshot.current ?? null)
      : (fromPicker ? (menu.current ?? null) : (this.#conversationWorkspace(key) ?? null));
    // The refresh re-renders the page this press belongs to. That page comes
    // from the card *route* (`route.workspacePage`, 0 when the message has no
    // route left), never from the picker snapshot: `#cardKeys` is capped at 200
    // entries, so an old card whose route was evicted refreshes on page 1 —
    // documented as a known limitation in docs/被扩展说明.md §9.3. `snapshot`
    // still supplies paths/current; only the page is not remembered there.
    const page = Number.isSafeInteger(workspacePage) && workspacePage >= 0 ? workspacePage : 0;
    const outcome = await this.#workspaceSwitchOptions.dispatch(providerId, optionKey, {
      channel: 'feishu',
      botId: this.#botId,
      botName: this.#botName,
      conversationKey: key,
      workspace: this.#conversationWorkspace(key) ?? null,
      sessionId: typeof this.#state?.sessionFor === 'function' ? this.#state.sessionFor(key) : null,
      actor: typeof actor === 'string' && actor ? actor : null,
      signal: null,
      paths,
      current,
    });
    if (!outcome?.ok) {
      await reply(outcome?.reason === 'unknown-provider' || outcome?.reason === 'unknown-option'
        ? unavailable
        : t('插件选项执行失败，请稍后重试。'));
      return;
    }
    if (outcome.text) await reply(outcome.text);
    await this.#showWorkspaces({ chatId, key, replyTo: messageId }, { updateMessageId: messageId, page })
      .catch((error) => this.#logger.warn?.(
        '[dsh-feishu] could not refresh the workspace list after a plugin option press:',
        error?.message ?? error,
      ));
  }

  async #handleNewSessionMenu({ key, chatId, messageId, menuContext, newSessionActionId }) {
    // The generation belongs to this rendered menu, not the whole conversation.
    // Check inside the queue as well as consuming the action before any await:
    // distinct provider events and late callbacks must not clear a later session.
    const action = menuContext?.newSessionAction;
    if (!action || this.#cardKeys.get(messageId)?.menuContext !== menuContext
      || action.id !== newSessionActionId
      || !['idle', 'failed'].includes(action.status)) return;

    action.status = 'processing';
    delete action.message;
    await this.#patchCardMessage(chatId, messageId, menuCard(menuContext));

    const finish = async (status, message = null) => {
      if (menuContext.currentSession && !this.#state.sessionFor(key)) {
        menuContext.currentSession = null;
        // The old menu may show a session-specific model. After unbinding,
        // refresh the bot default just as opening a fresh menu would, still
        // letting the workspace memory position the dropdown first.
        try {
          menuContext.modelCatalog = await this.#catalogWithRememberedModel(
            key, await this.#harness.listModels({ signal: this.#cardDataSignal() }),
          );
        } catch {
          menuContext.modelCatalog = null;
        }
      }
      menuContext.newSessionAction = {
        id: status === 'failed' ? randomUUID() : action.id,
        status,
        message,
      };
      const patched = await this.#patchCardMessage(chatId, messageId, menuCard(menuContext));
      if (!patched) {
        await this.#send(chatId, t('新会话操作的卡片状态未能更新，请发送 /m 重新打开菜单。'), { replyTo: messageId })
          .catch((error) => this.#logger.warn?.('[dsh-feishu] menu state notice failed:', error?.message));
      }
    };
    // A task can start while Feishu is updating the processing card; busy no
    // longer blocks: the reset lands immediately and the old task keeps
    // running into the old session. Only a pending question or approval still
    // refuses.
    if (this.#hasPendingInteraction(key)) {
      const message = newConversationPendingInteractionMessage();
      await finish('failed', message);
      await this.#send(chatId, message, { replyTo: messageId });
      return;
    }
    let receipt;
    try {
      receipt = await startNewConversation({ state: this.#state, harness: this.#harness, key });
    } catch (error) {
      // A persistence error can still leave the in-memory binding cleared.
      await finish('failed', safeErrorText(error));
      throw error;
    }
    await finish('success');
    // A receipt delivery failure must not turn a completed reset into a retry.
    await this.#send(chatId, this.#queues.has(key)
      ? `${newConversationWhileBusyNotice()}\n${receipt}`
      : receipt, { replyTo: messageId })
      .catch((error) => this.#logger.warn?.('[dsh-feishu] new session receipt failed:', error?.message));
  }

  #rememberMenu(key, menu) {
    if (this.#menus.size >= MAX_TRACKED_MENUS) {
      const oldest = this.#menus.keys().next().value;
      if (oldest !== undefined) this.#menus.delete(oldest);
    }
    this.#menus.delete(key);
    this.#menus.set(key, { ...menu, expiresAt: Date.now() + MENU_TTL_MS });
  }

  /**
   * 记下发出去的那张工作区卡的快照，供它上面的插件按钮按压时取用。
   *
   * 按 message id（而不是会话键）定位：同一会话开过菜单卡、会话卡之后，
   * 旧工作区卡上的插件按钮仍然拿到它当初渲染的 paths/current。
   * `paths` 拷贝成冻结数组，之后 Host 快照变化也不会改写已发出的那张卡。
   * 页号**不**记在这里：刷新用的页号来自卡片路由（`route.workspacePage`），
   * 路由被 200 条容量淘汰后旧卡按压会回到第 1 页（见 docs §9.3 已知限制）。
   */
  #rememberWorkspacePicker(messageId, { paths = [], current = null } = {}) {
    if (!nonEmptyString(messageId)) return;
    if (this.#workspacePickers.size >= MAX_TRACKED_WORKSPACE_PICKERS) {
      const oldest = this.#workspacePickers.keys().next().value;
      if (oldest !== undefined) this.#workspacePickers.delete(oldest);
    }
    this.#workspacePickers.delete(messageId);
    this.#workspacePickers.set(messageId, {
      paths: Object.freeze(Array.isArray(paths) ? [...paths] : []),
      current: typeof current === 'string' && current ? current : null,
      expiresAt: Date.now() + MENU_TTL_MS,
    });
  }

  /** 取某张卡的工作区快照；过期即删，取不到返回 null（调用方降级）。 */
  #workspacePickerFor(messageId) {
    if (!nonEmptyString(messageId)) return null;
    const snapshot = this.#workspacePickers.get(messageId);
    if (!snapshot) return null;
    if (snapshot.expiresAt < Date.now()) {
      this.#workspacePickers.delete(messageId);
      return null;
    }
    return snapshot;
  }

  /**
   * 助手中心的工作区切换门禁：机器人没绑定工作区（`workspaceSwitchAllowed`
   * 为 false）时不切换。工作区下拉/列表/新建入口、插件注入选项的渲染与按压
   * 都走这一处判定，避免各入口口径不一致。
   */
  #workspaceSwitchAllowed() {
    return typeof this.#harness.workspaceSwitchAllowed !== 'function'
      || this.#harness.workspaceSwitchAllowed() !== false;
  }

  #takeMenu(key) {
    const menu = this.#menus.get(key);
    if (!menu) return null;
    if (menu.expiresAt < Date.now()) {
      this.#menus.delete(key);
      return null;
    }
    return menu;
  }

  async #handleMenuPick(menu, number, { chatId, key, event }) {
    const replyTo = event?.message?.message_id ?? null;
    const reply = (text) => this.#send(chatId, text, { replyTo });
    // 编号回复手里还有原始事件：把发起消息的 thread/消息 id 一起交给卡片入口，
    // 「该清哪些会话键」就能用回文本命令那份判定（私聊主界面 = managed 话题键
    // + chat 级 scope 键），而不是把编号回复当成一次普通卡片按压。
    const origin = {
      originThreadId: nonEmptyString(event?.message?.thread_id) ?? null,
      originMessageId: nonEmptyString(event?.message?.message_id) ?? null,
    };
    if (menu.kind === 'menu') {
      // Number fallback for the total menu:
      // 1=工作区列表 2=新会话 3=会话列表 4=状态 5=修复 6=帮助
      const actions = ['workspaces', 'new', 'sessions', 'status', 'repair', 'help'];
      const action = actions[number - 1];
      if (!action) {
        await reply(t('菜单没有这个编号，回复 /m 重新打开。'));
        return;
      }
      if (action === 'repair') {
        await this.#handleRepairCommand(event, '/repair');
        return;
      }
      await this.#handleCardAction(action, {
        chatId, key, messageId: replyTo, fromMessageQueue: action === 'new',
      });
      return;
    }
    if (menu.kind === 'sessions') {
      const session = menu.sessions[number - 1];
      if (!session?.sessionId) {
        await reply(t('本页只有 {count} 个会话，回复 /sessionlist 重新查看。', { count: menu.sessions.length }));
        return;
      }
      // The number label sits on the session (bind) button of the row.
      await this.#handleCardAction(`use:${session.sessionId}`, {
        chatId, key, messageId: replyTo, conversationWorkspace: menu.conversationWorkspace, ...origin,
      });
      return;
    }
    if (menu.kind === 'workspaces') {
      const workspace = menu.paths[number - 1];
      if (!workspace) {
        await reply(t('只有 {count} 个工作区，回复 /workspacelist 重新查看。', { count: menu.paths.length }));
        return;
      }
      await this.#handleCardAction(`workspace:${workspace}`, { chatId, key, messageId: replyTo, ...origin });
      return;
    }
    if (menu.kind === 'watches') {
      const entry = menu.entries[number - 1];
      if (!entry?.sessionId) {
        await reply(t('关注列表只有 {count} 个会话。', { count: menu.entries.length }));
        return;
      }
      await this.#handleCardAction(`unwatch:${entry.sessionId}`, { chatId, key, messageId: replyTo });
    }
  }

  /** The sessions visible under the bot's archived policy. */
  #visibleSessions(sessions) {
    if (this.#state?.includesArchivedSessions?.() === false) {
      return sessions.filter((session) => session.archived !== true);
    }
    return sessions;
  }

  #conversationWorkspace(key) {
    return typeof this.#harness.currentConversationWorkspace === 'function'
      ? this.#harness.currentConversationWorkspace(key)
      : this.#harness.currentWorkspace?.();
  }

  async #showSessions(
    { chatId, key, replyTo = null },
    selector,
    page = 0,
    { updateMessageId = null, limit = null } = {},
  ) {
    try {
      const conversationWorkspace = this.#conversationWorkspace(key);
      const signal = this.#cardDataSignal();
      const resolved = await resolveSessionListWorkspace(selector ?? '', this.#harness, {
        signal, conversationKey: key, excludeWorkspacePaths: this.#workspaceExcludePaths(key, signal),
      });
      if (resolved.error) {
        await this.#send(chatId, resolved.error, { replyTo });
        return;
      }
      const listed = await this.#harness.listWorkspaceSessions(resolved.workspace, { signal });
      if (conversationWorkspace !== undefined && conversationWorkspace !== this.#conversationWorkspace(key)) {
        await this.#send(chatId, t('这个菜单已过期，请回复 /m 重新打开。'), { replyTo });
        return;
      }
      const visibleSessions = this.#visibleSessions(Array.isArray(listed?.sessions) ? listed.sessions : []);
      const sessionLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : null;
      const sessions = sessionLimit === null
        ? visibleSessions
        : visibleSessions.slice(0, sessionLimit);
      const workspace = listed?.workspace ?? resolved.workspace;
      if (sessions.length === 0) {
        await this.#send(chatId, t('工作区：{workspace}\n该工作区暂无会话。', { workspace }), { replyTo });
        return;
      }
      const pageCount = Math.ceil(sessions.length / MENU_PAGE_SIZE);
      const safePage = Number.isSafeInteger(page) && page > 0 ? Math.min(page, pageCount - 1) : 0;
      const watchedSet = new Set(
        (this.#state.watchEntries?.(key) ?? []).map((entry) => entry.sessionId),
      );
      const pageSlice = sessions.slice(safePage * MENU_PAGE_SIZE, (safePage + 1) * MENU_PAGE_SIZE);
      this.#rememberMenu(key, {
        kind: 'sessions',
        conversationWorkspace,
        sessions: pageSlice.map((session) => ({ ...session, watched: watchedSet.has(session.sessionId) })),
      });
      await this.#sendCard(
        chatId,
        sessionListCard(workspace, sessions, safePage, sessions.length, watchedSet),
        {
          key,
          updateMessageId,
          replyTo,
          // The effective conversation workspace is separate from an explicit
          // list selector, which may intentionally point at another workspace.
          conversationWorkspace,
          // Keep the canonical selector result for later page callbacks. The
          // list response's workspace is display data and is not authoritative.
          sessionWorkspace: resolved.workspace,
          sessionPage: safePage,
          sessionLimit,
        },
      );
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'session list', replyTo });
    }
  }

  async #showWorkspaces({ chatId, key, replyTo = null }, { updateMessageId = null, includeConversationDirectories = false, page = 0 } = {}) {
    try {
      const dataSignal = this.#cardDataSignal();
      const snapshot = await workspacePathSnapshot(
        this.#harness,
        { signal: dataSignal, includeTitles: true, includeConversationDirectories },
      );
      const current = snapshot.current;
      const titles = snapshot.titles;
      // Exactly one provider collection per card, and it feeds both surfaces at
      // once: the injected buttons and the workspace paths this picker hides.
      // The provider sees the unfiltered snapshot (it is the one doing the
      // hiding); everything the card remembers below uses the filtered paths.
      const { options: workspaceSwitchOptions, excludePaths } = await this.#collectWorkspaceSwitchOptions(
        key, { paths: snapshot.paths, current, signal: dataSignal },
      );
      const paths = filterExcludedWorkspacePaths({
        paths: snapshot.paths, current, excludePaths,
      });
      // Remember the snapshot so a later injected-option press or a numeric
      // reply indexes the same filtered list the user actually saw on this card.
      this.#rememberMenu(key, { kind: 'workspaces', paths, current });
      const messageId = await this.#sendCard(
        chatId,
        workspaceListCard(paths, current, titles, { page, workspaceSwitchOptions }),
        { key, updateMessageId, replyTo, workspacePage: page },
      );
      // Per-card snapshot (keyed by message id): the single #menus slot above
      // is overwritten by any other menu card, but this card's own injected
      // buttons must keep answering with what it rendered. The page is not part
      // of it — the card route carries that.
      this.#rememberWorkspacePicker(messageId, { paths, current });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'workspace list', replyTo });
    }
  }

  /**
   * 完整的跨机器人运行中会话列表卡（菜单区块的「查看全部」）。每页
   * RUNNING_SESSION_ROWS 条，`running:N` 翻页；本机器人的行仍走 `use:<id>`
   * 绑定，其他机器人的行只解释归属。
   */
  async #showRunningSessions({ chatId, key, replyTo = null }, { updateMessageId = null, page = 0 } = {}) {
    try {
      const overview = await this.#fetchRunningSessions(this.#cardDataSignal());
      const sessions = Array.isArray(overview?.sessions) ? overview.sessions : [];
      const pageCount = Math.max(1, Math.ceil(sessions.length / RUNNING_SESSION_ROWS));
      const safePage = Number.isSafeInteger(page) && page > 0 ? Math.min(page, pageCount - 1) : 0;
      await this.#sendCard(
        chatId,
        runningSessionsCard(overview ?? { sessions: [], unavailable: true }, { page: safePage }),
        { key, updateMessageId, replyTo, runningPage: safePage },
      );
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'running sessions card', replyTo });
    }
  }

  /**
   * `/session` 的卡片入口（会话列表卡上的「使用该会话」）。
   *
   * 跨目录采纳属于「切换工作区」的一种，所以和文本命令共用同一份「该清哪些
   * 会话键」判定（#workspaceSwitchClearScopes）：私聊主界面的 managed 话题键
   * 连 `p2p:<openId>` 一起清，话题内只清本键。卡片按压拿不到原始事件，
   * `originThreadId` / `originMessageId` 只有编号回复这类入口才传（发起消息
   * 的 id，绝不是卡片自身的 id）。
   */
  async #bindSession(key, chatId, sessionId, {
    updateMessageId = null,
    replyTo = null,
    originThreadId = null,
    originMessageId = null,
  } = {}) {
    try {
      const bound = await this.#harness.bindWorkspaceSession(key, sessionId, {
        // 卡片上的「使用该会话」= /session 的卡片入口，来源沿用命令名，
        // 事件日志里按同一类切换统计。
        source: 'command:/session',
        clearScopes: this.#workspaceSwitchClearScopes(key, {
          threadId: originThreadId,
          messageId: originMessageId,
        }),
        ...(chatId ? { actorChatId: String(chatId) } : {}),
        ...(replyTo ? { actorMessageId: String(replyTo) } : {}),
      });
      const title = String(bound?.title ?? '').replace(/\s+/gu, ' ').trim() || t('暂无标题');
      const boundSessionId = typeof bound?.sessionId === 'string' && bound.sessionId
        ? bound.sessionId
        : sessionId;
      // 跨目录采纳 Session 会连带改变机器人默认目录：补上只影响本话题的说明，
      // 并写明下一条消息用的模型（会话已绑定，读会话自己的模型）。
      const switched = bound?.botWorkspaceChanged === true ? workspaceSwitchNotice({
        switchScope: bound?.switchScope,
        clearedKeys: bound?.clearedKeys,
        fromWorkspace: bound?.previousWorkspace ?? null,
        toWorkspace: bound?.workspace,
      }, {
        privateChat: this.#isPrivateChatKey(key),
        // 模型读不到只让那一行降级：共享判定自己吞掉失败，绝不走进 #sendFailure。
        model: await resolveNextMessageModel(this.#harness, {
          sessionId: boundSessionId,
          logger: this.#logger,
          logLabel: 'session binding',
        }),
        adopted: true,
      }) : null;
      await this.#send(chatId, [
        t('已绑定会话「{title}」\nID：{id}', { title, id: bound?.sessionId ?? sessionId }),
        t('发送 /history 查看最近对话。'),
        ...(switched ? ['', switched] : []),
      ].join('\n'), { replyTo });
      await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, {
        logLabel: 'session binding',
        replyTo,
        userMessage: t('绑定失败：{message}', { message: safeErrorText(error) }),
      });
    }
  }

  /**
   * 卡片/菜单的「切到该目录」入口。
   *
   * `clearScopes` 与文本命令共用 #workspaceSwitchClearScopes：私聊主界面的
   * managed 话题键必须连 `p2p:<openId>` 一起清，否则下一条主界面消息（不 @
   * 机器人）仍复用旧目录的旧会话——用户看到的就是「切了没生效」。同上，
   * `originThreadId` / `originMessageId` 只由手里还有原始事件的入口传。
   */
  async #switchWorkspace(key, chatId, workspace, {
    updateMessageId = null,
    replyTo = null,
    originThreadId = null,
    originMessageId = null,
  } = {}) {
    try {
      let summary = null;
      const current = await this.#harness.switchWorkspace(workspace, {
        conversationKey: key,
        clearScopes: this.#workspaceSwitchClearScopes(key, {
          threadId: originThreadId,
          messageId: originMessageId,
        }),
        source: 'card:workspace',
        privateChat: this.#isPrivateChatKey(key),
        ...(chatId ? { actorChatId: String(chatId) } : {}),
        ...(replyTo ? { actorMessageId: String(replyTo) } : {}),
        onCommitted: (value) => { summary = value; },
      });
      // 只在发起处发通知，其他话题完全静默（新语义）；旧行为下沿用原文案。
      // 模型在切换成功之后才取；读不到只会让模型那一行降级，不会走进 #sendFailure。
      const noticeModel = summary
        ? await resolveNextMessageModel(this.#harness, {
          conversationKey: key,
          logger: this.#logger,
          logLabel: 'workspace switch',
        })
        : null;
      const notice = workspaceSwitchNotice(summary, {
        privateChat: this.#isPrivateChatKey(key),
        model: noticeModel,
      });
      await this.#send(chatId, notice ?? t('工作区已切换为：{workspace}', { workspace: current }), { replyTo });
      await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, {
        logLabel: 'workspace switch',
        replyTo,
        userMessage: t('切换失败：{message}', { message: safeErrorText(error) }),
      });
    }
  }

  /**
   * 按压某张卡时确定它的会话方向（访问策略的 direct/group 维度）。
   * 三级来源，先可信后推断：
   * 1. 发卡时随路由持久化的真实类型（提问卡来自投递目标的 kind，见
   *    feishu-runtime.presentSessionSyncQuestion）——合成键 `notify:` 只有
   *    这条记录才知道方向，因此它优先，绝不能只靠键前缀猜；
   * 2. 该键上仍在等待作答的交互（pending）记录——路由可能因容量淘汰或
   *    版本升级丢掉该字段，pending 与提问卡同生同灭，仍是权威来源；
   * 3. 键前缀（`p2p:`/`group:`）——只覆盖真实对话键的历史卡。
   * 全部取不到时返回 null，由统一访问策略按「方向未知」规则判定
   * （既不放行也不静默，见 evaluateInboundAccess）。
   */
  #cardConversationType(route) {
    const recorded = normalizeConversationType(route?.conversationType);
    if (recorded) return recorded;
    const key = nonEmptyString(route?.key);
    const pending = key ? this.#pendingInteractions.get(key) : null;
    const fromPending = normalizeConversationType(pending?.conversationType);
    if (fromPending) return fromPending;
    return conversationTypeOfKey(key);
  }

  #rememberCardRoute(messageId, chatId, options) {
    if (!options.key || !messageId) return;
    this.#cardKeys.delete(messageId);
    this.#cardKeys.set(messageId, {
      key: options.key,
      chatId,
      // 发卡时已知的会话方向（direct/group）。提问卡可以落在合成键上
      // （notify:<botId>:<targetId>），此时键前缀不含方向，按压必须靠这条
      // 记录按真实投递目标（私聊/群）去套访问策略；取不到才回退到键前缀与
      // 审批策略的未知方向规则。
      conversationType: normalizeConversationType(options.conversationType),
      conversationWorkspace: options.conversationWorkspace,
      menuContext: options.menuContext ?? null,
      sessionWorkspace: typeof options.sessionWorkspace === 'string' && options.sessionWorkspace
        ? options.sessionWorkspace
        : null,
      sessionPage: Number.isSafeInteger(options.sessionPage) && options.sessionPage >= 0
        ? options.sessionPage
        : 0,
      modelOffset: Number.isSafeInteger(options.modelOffset) && options.modelOffset >= 0
        ? options.modelOffset
        : null,
      presetPage: Number.isSafeInteger(options.presetPage) && options.presetPage >= 0
        ? options.presetPage
        : 0,
      workspacePage: Number.isSafeInteger(options.workspacePage) && options.workspacePage >= 0
        ? options.workspacePage
        : 0,
      // 运行中列表卡的页码：null 表示这张卡不是运行中列表（菜单卡），
      // `running_refresh` 据此决定重开菜单还是重渲染列表页。
      runningPage: Number.isSafeInteger(options.runningPage) && options.runningPage >= 0
        ? options.runningPage
        : null,
      sessionLimit: Number.isSafeInteger(options.sessionLimit) && options.sessionLimit > 0
        ? options.sessionLimit
        : null,
    });
    // 路由同步写入 per-bot StateStore（fire-and-forget，不阻塞发卡路径）：
    // state 可能是测试传入的 stub（没有该方法），持久化失败只降级回
    // 「重启后旧卡失忆」的旧行为，记 warn 继续，不影响本次发卡。
    if (typeof this.#state?.rememberCardRoute === 'function') {
      this.#trackRoutePersist(this.#state.rememberCardRoute(messageId, this.#cardKeys.get(messageId))
        .catch((error) => this.#logger.warn?.(
          '[dsh-feishu] card route persist failed:',
          error?.message ?? String(error),
        )));
    }
    if (this.#cardKeys.size > 200) {
      const oldest = this.#cardKeys.keys().next().value;
      if (oldest !== undefined) {
        this.#cardKeys.delete(oldest);
        // 容量淘汰同步删持久化路由，避免重启后水合已淘汰的旧卡（best-effort）。
        if (typeof this.#state?.dropCardRoute === 'function') {
          this.#trackRoutePersist(this.#state.dropCardRoute(oldest)
            .catch((error) => this.#logger.warn?.(
              '[dsh-feishu] card route drop failed:',
              error?.message ?? String(error),
            )));
        }
      }
    }
  }

  /**
   * 旧菜单卡的路由重建兜底：卡片路由持久化只覆盖部署后发出的卡，部署前发出
   * 的旧卡在 state.json 里没有可水合的路由，重启/重连后按压会查不到路由。
   * 这里用事件自带的会话身份（operator open_id / open_chat_id）在本机器人
   * 已登记的会话绑定与 watch 关注里反查对话键——私聊键 `p2p:<openId>[:…]`、
   * 群键 `group:<chatId>[:…]`——只有能证明「这张卡属于本机器人的哪个对话」才
   * 合成最小路由（key + chatId）；后续仍要与已登记卡一样经过统一访问策略，
   * 不能因为路由是合成的就跳过任何校验。watch 一并纳入是因为话题里的完成卡
   * 常来自 watch-only 的会话（/watch 只读关注、不产生会话绑定），路由淘汰或
   * 重启后只有 watch 条目能证明这张卡属于哪个话题。会话绑定按 chatId 清理
   * （`/new`、换绑）后查不到键，返回 null，让调用方走明确指引分支。
   * @returns {{key: string, chatId: string} | null}
   */
  #reconstructCardRoute(messageId, operatorOpenId, chatId) {
    if (!messageId || !operatorOpenId || !chatId) return null;
    const snapshot = this.#state?.snapshot?.();
    const keySets = [snapshot?.sessions, snapshot?.watches];
    const groupPattern = `group:${chatId}`;
    const directPattern = `p2p:${operatorOpenId}`;
    for (const keys of keySets) {
      if (!keys || typeof keys !== 'object' || Array.isArray(keys)) continue;
      // 群对话按卡所在聊天反查（事件里的 open_chat_id 可靠）。
      const groupKey = Object.keys(keys).find((candidate) => (
        candidate === groupPattern || candidate.startsWith(`${groupPattern}:`)
      ));
      if (groupKey) return { key: groupKey, chatId };
      // 私聊按操作者反查：按旧卡的人就是私聊对端本人。
      const directKey = Object.keys(keys).find((candidate) => (
        candidate === directPattern || candidate.startsWith(`${directPattern}:`)
      ));
      if (directKey) return { key: directKey, chatId };
    }
    return null;
  }

  /**
   * 卡片路由的持久化刻意不阻塞发卡路径，但 promise 要登记进 #routePersists：
   * waitForIdle 会等它们落盘，否则测试清理（rm 状态目录）/关停可能与
   * state.json 的尾部写入竞态。
   */
  #trackRoutePersist(promise) {
    this.#routePersists.add(promise);
    promise.then(
      () => this.#routePersists.delete(promise),
      () => this.#routePersists.delete(promise),
    );
  }

  /**
   * 已处理交互卡的原地替换。patch 失败仅记录警告并明确降级——
   * 回执缺失不应影响答案提交，也不得像 #sendCard 那样回退成发送新卡。
   */
  async #patchCardMessage(chatId, messageId, cardJson) {
    if (!messageId) return null;
    try {
      const response = await this.#client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: cardJson },
      });
      if (response?.code && response.code !== 0) {
        throw new Error(`Feishu card update failed: ${response.msg || response.code}`);
      }
      return messageId;
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] resolved interaction card patch failed:', error?.message ?? error);
      return null;
    }
  }

  #cardRequest(stage, operation) {
    return waitForFeishuOperation(operation, {
      signal: this.#signal,
      timeoutMs: this.#requestTimeoutMs,
      stage: `${stage} (${this.#requestTimeoutMs}ms)`,
    });
  }

  async #sendCard(chatId, cardJson, options = {}) {
    const updateMessageId = nonEmptyString(options.updateMessageId);
    const replyTo = nonEmptyString(options.replyTo);

    // Session-sync cards target the user's openId (the synced DM is a user,
    // not a chat), delivered fresh without topic/thread handling. An origin
    // return into a p2p managed topic (p2p:ou:managed:<root>) is the one caller
    // that hands this branch a replyTo: `message.reply` needs no receive id and
    // works in direct chats, so with a topic-armed anchor the card threads into
    // the topic instead of opening a new main-feed message. A failed reply
    // (root recalled/gone) falls back to the fresh open_id send below.
    if (options.receiveIdType === 'open_id') {
      if (replyTo) {
        try {
          const response = await this.#cardRequest('card reply', () => this.#client.im.v1.message.reply({
            path: { message_id: replyTo },
            data: {
              msg_type: 'interactive',
              content: cardJson,
              ...(this.#replyInThreadFor(replyTo) ? { reply_in_thread: true } : {}),
            },
          }));
          if (response?.code && response.code !== 0) {
            throw new Error(`Feishu card reply failed: ${response.msg || response.code}`);
          }
          const repliedMessageId = nonEmptyString(response?.data?.message_id);
          if (repliedMessageId) {
            this.#rememberCardRoute(repliedMessageId, response?.data?.chat_id ?? chatId, options);
            return repliedMessageId;
          }
        } catch (error) {
          this.#logger.warn?.('[dsh-feishu] threaded DM card reply failed; sending a plain card:', error?.message ?? String(error));
        }
      }
      const response = await this.#cardRequest('card create', () => this.#client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: cardJson,
        },
      }));
      if (response?.code && response.code !== 0) {
        throw new Error(`Feishu card send failed: ${response.msg || response.code}`);
      }
      const sentId = nonEmptyString(response?.data?.message_id);
      if (!sentId) throw new Error('Feishu card send returned no message_id');
      this.#rememberCardRoute(sentId, response?.data?.chat_id ?? chatId, options);
      return sentId;
    }

    if (updateMessageId) {
      try {
        const response = await this.#cardRequest('card patch', () => this.#client.im.v1.message.patch({
          path: { message_id: updateMessageId },
          data: { content: cardJson },
        }));
        if (response?.code && response.code !== 0) {
          throw new Error(`Feishu card update failed: ${response.msg || response.code}`);
        }
        this.#rememberCardRoute(updateMessageId, chatId, options);
        return updateMessageId;
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu] card update failed:', error?.code ?? error?.message ?? error, 'sending new');
      }
    }

    // A brand-new card triggered by an inbound message is delivered as a
    // threaded reply so it lands inside the same Feishu topic. Falls back to
    // a plain chat message when the referenced message is gone.
    const content = cardJson;
    if (replyTo) {
      try {
        const response = await this.#cardRequest('card reply', () => this.#client.im.v1.message.reply({
          path: { message_id: replyTo },
          data: {
            msg_type: 'interactive',
            content,
            ...(this.#replyInThreadFor(replyTo) ? { reply_in_thread: true } : {}),
          },
        }));
        if (response?.code && response.code !== 0) {
          throw new Error(`Feishu card reply failed: ${response.msg || response.code}`);
        }
        const repliedMessageId = nonEmptyString(response?.data?.message_id);
        await this.#registerTopicFromReply(replyTo, chatId, response);
        if (repliedMessageId) {
          this.#rememberCardRoute(repliedMessageId, chatId, options);
          return repliedMessageId;
        }
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu] threaded card reply failed; sending a plain card:', error?.message ?? String(error));
        // The topic never opened; a managed root candidate must not linger.
        this.#forgetTopicRoot(replyTo);
      }
    }
    const response = await this.#cardRequest('card create', () => this.#client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive', content: cardJson },
    }));
    if (response?.code && response.code !== 0) {
      throw new Error(`Feishu card send failed: ${response.msg || response.code}`);
    }
    const messageId = nonEmptyString(response?.data?.message_id);
    this.#rememberCardRoute(messageId, chatId, options);
    return messageId;
  }

  /**
   * 解析 notice 分页动作值 `notice:<storeKey>:<page>`。storeKey = `<noticeId>:<chatId>`
   * （noticeId 由宿主生成、不含冒号），返回 null 表示动作值本身不合法。
   */
  #parseNoticeAction(action) {
    const rest = action.slice('notice:'.length);
    const pageSeparator = rest.lastIndexOf(':');
    if (pageSeparator <= 0) return null;
    const storeKey = rest.slice(0, pageSeparator);
    const pageText = rest.slice(pageSeparator + 1);
    if (!storeKey || !/^\d+$/u.test(pageText)) return null;
    return { storeKey, page: Number(pageText) };
  }

  /** 未超期且合法的通知分页状态；过期条目在此顺带清除。 */
  #liveNoticeCard(storeKey) {
    const state = this.#noticeCards.get(storeKey);
    if (!state) return null;
    if (Date.now() - state.createdAt > NOTICE_CARD_TTL_MS) {
      this.#noticeCards.delete(storeKey);
      return null;
    }
    return state;
  }

  /**
   * ◀/▶ 原地翻页（im.message.patch 整卡替换）。成功返回 true；状态缺失/过期
   * 或 patch 失败时回复明确提示，绝不静默。
   */
  async #flipNoticeCard({ storeKey, page, chatId, reply }) {
    const state = this.#liveNoticeCard(storeKey);
    if (!state) {
      await reply(t('这条通知已过期或不存在，无法翻页。')).catch(() => undefined);
      return false;
    }
    const target = Math.min(Math.max(page, 0), state.pages.length - 1);
    const patched = await this.#patchCardMessage(chatId, state.messageId, noticeCard(state, { page: target }));
    if (!patched) {
      await reply(t('翻页失败：通知卡片可能已过期，无法原地更新。')).catch(() => undefined);
      return false;
    }
    // patch 成功后把卡片路由挪到最新访问位置，延迟 #cardKeys 的容量淘汰。
    if (this.#cardKeys.has(state.messageId)) {
      const route = this.#cardKeys.get(state.messageId);
      this.#cardKeys.delete(state.messageId);
      this.#cardKeys.set(state.messageId, route);
    }
    return true;
  }

  /**
   * 发送一页式超长事件通知卡（host 通知 completed/failed 正文超过单卡字节
   * 预算时由 FeishuRuntime 调用）。正文按编码字节预算切页，首页保留通知头部
   * 字段，页码行 + ◀/▶ 按钮与模型列表卡同范式；分页状态保存在本 bridge 进程
   * 内（有界 + TTL，重启后视为过期）。返回卡片 messageId 供回执使用。
   * 失败时抛错——调用方按投递失败告警，不做静默降级。
   */
  async presentNoticeCard(notice, { chatId, receiveIdType = 'chat_id', replyTo = null } = {}) {
    if (typeof chatId !== 'string' || !chatId) {
      throw new Error('Feishu notice card requires a chat id');
    }
    const noticeId = typeof notice?.noticeId === 'string' ? notice.noticeId : '';
    // storeKey 直接拼进动作值，noticeId 不允许出现冒号。
    if (!noticeId || noticeId.includes(':')) {
      throw new Error('Feishu notice card requires a colon-free noticeId');
    }
    const storeKey = `${noticeId}:${chatId}`;
    const title = typeof notice.title === 'string' && notice.title ? notice.title : t('任务通知');
    const header = typeof notice.header === 'string' ? notice.header : '';
    const body = typeof notice.body === 'string' ? notice.body : '';
    const severity = typeof notice.severity === 'string' ? notice.severity : null;
    const banner = typeof notice.banner === 'string' ? notice.banner : '';
    const key = receiveIdType === 'open_id' ? `p2p:${chatId}` : `group:${chatId}`;
    const base = {
      storeKey, title, header, severity, banner, chatId, key,
      totalChars: [...body].length,
    };
    // 正文预算 = 整卡上限 − 页码行/按钮等固定元素的最大开销 − 安全余量。
    const budget = NOTICE_CARD_MAX_BYTES
      - noticeCardOverheadBytes(base)
      - NOTICE_CARD_BUDGET_SAFETY_BYTES;
    const pages = splitNoticeBodyMarkdown(body, budget);
    const state = { ...base, pages, createdAt: Date.now() };
    // 卡片路由由 #sendCard 内部登记进 #cardKeys，回调侧据此走统一访问策略；
    // messageId 回填进状态，翻页 patch 用它定位原卡。
    const messageId = await this.#sendCard(chatId, noticeCard(state, { page: 0 }), {
      key,
      ...(nonEmptyString(replyTo) ? { replyTo: nonEmptyString(replyTo) } : {}),
    });
    state.messageId = messageId;
    this.#noticeCards.delete(storeKey);
    this.#noticeCards.set(storeKey, state);
    while (this.#noticeCards.size > MAX_NOTICE_CARDS) {
      const oldest = this.#noticeCards.keys().next().value;
      if (oldest === undefined) break;
      this.#noticeCards.delete(oldest);
    }
    return messageId;
  }

  /**
   * Injected workspace-switch options + hidden workspace paths for this
   * conversation's picker card.
   *
   * Returns `{ options, excludePaths }`: `options` is null when the extension
   * point is not wired (old build / tests), when the gate is closed, or when
   * nobody contributed an option — so the card stays byte-identical to the
   * pre-extension build. `collect()` already applies the per-provider
   * fail-open budget; the outer catch only covers a registry that is not a
   * registry.
   *
   * `excludePaths` (5.8.39) travels with the same call: one provider pass per
   * card tells dsh-im both what to inject and what to hide. Any failure here
   * returns the empty shape (`options: null`, `excludePaths: []`), which means
   * "hide nothing" — a broken registry must never hide workspaces.
   */
  async #collectWorkspaceSwitchOptions(key, { paths = [], current = null, signal = null } = {}) {
    const empty = { options: null, excludePaths: [] };
    if (!this.#workspaceSwitchOptions) return empty;
    // Same assistant-center gate as the workspace entry itself: a bot without a
    // notification binding cannot switch workspaces, so plugin buttons must not
    // render there either (the card itself keeps its pre-extension shape).
    if (!this.#workspaceSwitchAllowed()) return empty;
    try {
      const collected = await this.#workspaceSwitchOptions.collect({
        channel: 'feishu',
        botId: this.#botId,
        botName: this.#botName,
        conversationKey: key,
        workspace: this.#conversationWorkspace(key) ?? null,
        sessionId: typeof this.#state?.sessionFor === 'function' ? this.#state.sessionFor(key) : null,
        signal: signal ?? null,
        paths,
        current,
      });
      const options = Array.isArray(collected?.options) ? collected.options : [];
      return {
        options: options.length > 0 ? options : null,
        excludePaths: Array.isArray(collected?.excludePaths) ? collected.excludePaths : [],
      };
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] could not collect plugin workspace switch options:',
        error?.message ?? error,
      );
      return empty;
    }
  }

  /**
   * The exclusion lookup that `workspacePathSnapshot()` and
   * `runWorkspaceCommand()` call for Feishu.
   *
   * Returns null when the extension point is not wired or the workspace-switch
   * gate is closed, so those shared helpers keep their pre-5.8.39 behavior
   * byte for byte. A wired lookup collects once per call and is fail-open: a
   * throwing registry hides nothing (its own `#collectWorkspaceSwitchOptions`
   * logs the failure).
   */
  #workspaceExcludePaths(key, signal = null) {
    if (!this.#workspaceSwitchOptions || !this.#workspaceSwitchAllowed()) return null;
    return async ({ paths = [], current = null } = {}) => {
      const { excludePaths } = await this.#collectWorkspaceSwitchOptions(key, {
        paths, current, signal,
      });
      return excludePaths;
    };
  }

  /** Optional 4th argument for `runWorkspaceCommand()`. */
  #workspaceCommandOptions(key, signal = null) {
    const excludeWorkspacePaths = this.#workspaceExcludePaths(key, signal);
    return excludeWorkspacePaths ? { excludeWorkspacePaths } : {};
  }

  /**
   * 私聊会话键（`p2p:`）与群话题的区别：只影响「切换通知」里写「本私聊」还是
   * 「本话题」，不参与任何访问判定。
   */
  #isPrivateChatKey(key) {
    return typeof key === 'string' && key.startsWith('p2p:');
  }

  /**
   * 这条切换（`/ws`、`/wsnew`、`/session` 的文本与卡片/菜单入口）该清哪些会话
   * 键：默认只有发起处这一个 key；与 `/new` 同一口径
   * （见 #clearChatScopeForNewCommand）——主界面消息被合成成一个 managed 话题
   * 键时，chat 级 scope key 也一起清，否则「私聊主界面」看起来没受这次切换
   * 影响（下一条不 @ 机器人的消息仍在旧目录复用旧会话），而别的话题又被误伤。
   * 话题 thread 里的切换只清本话题。
   *
   * 两个调用形态共用这一份判定，只是能提供的证据不同：
   * - 文本命令（以及编号回复这类手里还有原始事件的入口）传 `threadId` /
   *   `messageId`（本条消息的 id）：thread 里的切换只清本话题；只有「本条消息
   *   就是 managed 话题的根」（主界面消息）才把 chat 级 scope key 一起清。
   * - 卡片/菜单按钮拿不到原始事件（`messageId` 是卡片自身的消息 id，不能用它
   *   判定发起处），两个参数都不传：私聊的 managed 话题键把它的
   *   `p2p:<openId>` 也一起清——私聊里主界面与机器人开的话题共用同一个 chat
   *   级会话，不一起清就是「切了没生效」。群里的 managed 话题键只清本键：群
   *   主界面的共享会话不是这次切换的发起处，清它才是误伤。
   *
   * `messageId` 缺省即「拿不到发起消息」，因此卡片路径绝不能把卡片 id 传进来。
   */
  #workspaceSwitchClearScopes(key, { threadId = null, messageId = null } = {}) {
    const scopes = [key];
    // 话题 thread 内：只清本话题这一个键。
    if (nonEmptyString(threadId)) return scopes;
    const scopeKey = conversationScopeOfKey(key);
    // 普通键（scopeKey === key）与 thread 键（没有 managed 根）都只有本键。
    if (!scopeKey || scopeKey === key || !managedTopicRoot(key)) return scopes;
    const originMessageId = nonEmptyString(messageId);
    if (originMessageId) {
      // 文本命令：发起处必须正是这个 managed 话题的根消息。
      return managedTopicRoot(key) === originMessageId ? [...scopes, scopeKey] : scopes;
    }
    // 卡片/菜单按钮：只有私聊能把 chat 级 scope key 视为同一个发起处。
    return scopeKey.startsWith('p2p:') ? [...scopes, scopeKey] : scopes;
  }

  /**
   * Injected assistant-hub options for this conversation's menu card.
   *
   * Returns the normalized option list, or null when the extension point is
   * not wired (old build / tests) — an empty list also becomes null so the card
   * stays byte-identical when nobody registered a provider. `collect()` already
   * applies the per-provider fail-open budget; the outer catch only covers a
   * registry that is not a registry.
   */
  async #collectAssistantOptions(key, { signal = null } = {}) {
    if (!this.#assistantOptions) return null;
    try {
      const collected = await this.#assistantOptions.collect({
        channel: 'feishu',
        botId: this.#botId,
        botName: this.#botName,
        conversationKey: key,
        workspace: this.#conversationWorkspace(key) ?? null,
        sessionId: typeof this.#state?.sessionFor === 'function' ? this.#state.sessionFor(key) : null,
        signal: signal ?? null,
      });
      const options = Array.isArray(collected?.options) ? collected.options : [];
      return options.length > 0 ? options : null;
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] could not collect plugin menu options:',
        error?.message ?? error,
      );
      return null;
    }
  }

  async #sendMenuCard(key, chatId, { updateMessageId = null, replyTo = null } = {}) {
    const conversationWorkspace = this.#conversationWorkspace(key);
    let currentSessionId = null;
    let directSessionTitle = null;
    try {
      const sessionId = this.#state.sessionFor(key);
      if (typeof sessionId === 'string' && sessionId) {
        currentSessionId = sessionId;
        const session = this.#harness.workspaceSession?.(sessionId, key);
        directSessionTitle = nonEmptyString(session?.title)
          ?? nonEmptyString(session?.name)
          ?? nonEmptyString(session?.displayName);
      }
    } catch { /* render without a selected session */ }

    const dataSignal = this.#cardDataSignal();
    // Independent sections start together. Each one degrades on its own so a
    // slow preset/model RPC cannot force redundant session-list scans.
    const workspaceTask = workspacePathSnapshot(this.#harness, {
      signal: dataSignal,
      includeTitles: true,
      // Same hidden workspaces as the /ws picker: the card's dropdown must not
      // offer a workspace a provider excluded.
      excludeWorkspacePaths: this.#workspaceExcludePaths(key, dataSignal),
    })
      .catch(() => {
        const current = typeof this.#harness.currentWorkspace === 'function'
          ? this.#harness.currentWorkspace()
          : null;
        return { current, paths: current ? [current] : [] };
      });
    const sessionTask = (async () => {
      if (typeof this.#harness.listWorkspaceSessions !== 'function') return [];
      try {
        const resolved = await resolveSessionListWorkspace('', this.#harness, {
          signal: dataSignal, conversationKey: key,
        });
        if (resolved.error) return [];
        const listed = await this.#harness.listWorkspaceSessions(resolved.workspace, { signal: dataSignal });
        return this.#visibleSessions(Array.isArray(listed?.sessions) ? listed.sessions : []);
      } catch {
        return [];
      }
    })();
    const presetTask = (async () => {
      try {
        const settings = await this.#harness.agentPresetSettings({ signal: dataSignal });
        return { ...settings.agentPresetCatalog, _currentId: settings.agentPreset };
      } catch {
        return null;
      }
    })();
    const modelTask = (async () => {
      try {
        if (currentSessionId) {
          const session = this.#harness.workspaceSession?.(currentSessionId, key);
          if (typeof session?.models === 'function') {
            return await session.models({ signal: dataSignal });
          }
        }
        return await this.#harness.listModels({ signal: dataSignal });
      } catch {
        return null;
      }
    })();
    // 运行中区块独立取数：失败只降级成一行提示，不拖垮整张菜单卡。
    const runningTask = this.#fetchRunningSessions(dataSignal);
    // 插件注入的助手中心选项独立取数：注册表未接 / 没有提供者 / 失败都返回
    // null，卡片整块不渲染（与扩展前逐字节一致）。
    const assistantTask = this.#collectAssistantOptions(key, { signal: dataSignal });

    const [
      snapshot, listedSessions, presetCatalog, modelCatalog, runningSessions, assistantOptions,
    ] = await Promise.all([
      workspaceTask,
      sessionTask,
      presetTask,
      modelTask,
      runningTask,
      assistantTask,
    ]);
    if (conversationWorkspace !== undefined && conversationWorkspace !== this.#conversationWorkspace(key)) {
      await this.#send(chatId, t('这个菜单已过期，请回复 /m 重新打开。'), { replyTo });
      return;
    }
    // 菜单卡模型下拉的「之前选中的模型」：工作区记忆优先，仅覆盖展示定位。
    const menuModelCatalog = modelCatalog
      ? await this.#catalogWithRememberedModel(key, modelCatalog)
      : null;
    const workspaces = Array.isArray(snapshot.paths) ? snapshot.paths : [];
    const currentWorkspace = snapshot.current ?? null;
    const currentMatch = listedSessions.find((session) => session.sessionId === currentSessionId);
    const currentSessionTitle = currentSessionId
      ? nonEmptyString(currentMatch?.title)
        ?? nonEmptyString(currentMatch?.name)
        ?? directSessionTitle
        ?? currentSessionId
      : null;
    // 会话全量传给 menuCard，由卡片内的 FEISHU_SELECT_MAX_OPTIONS 统一裁剪；
    // 这里只负责把当前绑定会话置顶，保证 initial_index 命中。
    let sessions = listedSessions
      .map((session) => ({
        id: session.sessionId,
        title: session.title ?? session.name ?? session.sessionId,
      }));
    // 确保当前绑定会话始终出现在下拉最前（它可能不在最近列表里），
    // 否则 initial_index 找不到默认展示项，下拉会显示占位文本。
    if (currentSessionId) {
      sessions = sessions.filter((s) => s.id !== currentSessionId);
      sessions.unshift({ id: currentSessionId, title: currentSessionTitle ?? currentSessionId });
    }
    const archiveVisible = this.#state?.includesArchivedSessions?.() ?? false;
    this.#rememberMenu(key, { kind: 'menu', chatId });
    const menuContext = {
      workspaces, currentWorkspace, workspaceTitles: snapshot.titles,
      workspaceSwitchAllowed: typeof this.#harness.workspaceSwitchAllowed === 'function'
        ? this.#harness.workspaceSwitchAllowed() !== false
        : true,
      currentSession: currentSessionId ? { id: currentSessionId, title: currentSessionTitle } : null,
      sessions, archiveVisible, presetCatalog,
      modelCatalog: menuModelCatalog,
      newSessionAction: { id: randomUUID(), status: 'idle' },
      // provider 未注入时为 undefined：卡片整块不渲染（渲染期即知道有没有数据源）。
      ...(runningSessions === null ? {} : { runningSessions }),
      // 没有提供者时同样为 undefined：注入区块不出现，卡片与扩展前一致。
      ...(assistantOptions ? { assistantOptions } : {}),
    };
    const messageId = await this.#sendCard(
      chatId,
      menuCard(menuContext),
      { key, updateMessageId, replyTo, conversationWorkspace, menuContext },
    );
    // 菜单卡发出后才登记刷新（按这张卡的 messageId 登记）：同一聊天先后发出的
    // 多张菜单卡各自登记，事件到来时每一张都跟着更新数字。
    this.#startRunningRefresh(chatId, {
      messageId,
      signature: this.#runningSignature(runningSessions),
    });
  }

  /**
   * Resolve a human-readable title for a bound session when available.
   * Attempts the workspace-session object first, then falls back to the
   * current workspace's session list. Returns null on any failure.
   */
  async #resolveSessionTitle(key, sessionId) {
    try {
      if (typeof this.#harness.workspaceSession === 'function') {
        const session = this.#harness.workspaceSession(sessionId, key);
        if (session && typeof session === 'object') {
          const direct = nonEmptyString(session.title)
            ?? nonEmptyString(session.name)
            ?? nonEmptyString(session.displayName);
          if (direct) return direct;
        }
      }
      // Fallback: scan the current workspace session list for this id
      const current = typeof this.#harness.currentWorkspace === 'function'
        ? this.#harness.currentWorkspace()
        : null;
      if (current && typeof this.#harness.listWorkspaceSessions === 'function') {
        const listed = await this.#harness.listWorkspaceSessions(current);
        const match = (Array.isArray(listed?.sessions) ? listed.sessions : [])
          .find((s) => s.sessionId === sessionId);
        if (match) {
          const title = nonEmptyString(match.title) ?? nonEmptyString(match.name);
          if (title) return title;
        }
      }
    } catch { /* best-effort */ }
    return null;
  }

  // ── Sub-card handlers: preset, model, status, help, compact ──────────────

  /**
   * Fetch the preset catalog and show the preset selection card.
   * `page` is the preset-card page (0-based), kept across callbacks so the
   * ◀/▶ pagination on the card stays where the operator left it.
   */
  async #showPresetCard(key, chatId, { updateMessageId = null, page = 0 } = {}) {
    try {
      const settings = await this.#harness.agentPresetSettings({ signal: this.#cardDataSignal() });
      const catalog = settings.agentPresetCatalog;
      // Inject the current preset id so the card can render the selection
      catalog._currentId = settings.agentPreset;
      await this.#sendCard(chatId, presetCard(catalog, { page }), { key, updateMessageId, presetPage: page });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'preset card', replyTo: updateMessageId });
    }
  }

  /**
   * Fetch the model catalog and show the model selection card.
   * `offset` is the window start (models:N pagination); when absent the card
   * opens a window centered on the current model, and the concrete start is
   * remembered on the card route so a selection refresh keeps the window.
   */
  async #showModelCard(key, chatId, { updateMessageId = null, offset } = {}) {
    try {
      const signal = this.#cardDataSignal();
      await this.#harness.ensureRunning({ signal });
      // Try to get the session-bound catalog first, fall back to harness-level
      const sessionId = this.#state?.sessionFor?.(key);
      let catalog;
      if (typeof sessionId === 'string' && sessionId) {
        const session = this.#harness.workspaceSession(sessionId, key);
        if (session?.models) {
          catalog = await session.models({ signal });
        }
      }
      if (!catalog) {
        catalog = await this.#harness.listModels({ signal });
      }
      // 定位基准 = 工作区记忆优先（无记忆回退会话当前模型）；窗口居中与 ✓ 标记
      // 都按覆盖后的 current 走。
      catalog = await this.#catalogWithRememberedModel(key, catalog);
      const windowStart = resolveModelWindowOffset(catalog, offset);
      await this.#sendCard(
        chatId,
        modelCard(catalog, { offset: windowStart }),
        { key, updateMessageId, modelOffset: windowStart },
      );
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'model card', replyTo: updateMessageId });
    }
  }

  /**
   * This conversation's IM planning snapshot for 「📊 状态」.
   *
   * Four independent signals, each best-effort: the queued-message observer on
   * the busy dispatcher (count + preview of the earliest waiting message), this
   * chat's pending question/approval flags, the deferred-delivery coordinator
   * (results still to push back), and the cross-bot running-session provider
   * (session title + other running sessions). `running` comes from the
   * conversation's own queue chain, which is what /status reports: a command
   * bypasses the queue, so it never sees itself as busy.
   *
   * Never throws: a signal that cannot be read is omitted (the phase simply
   * falls back to what the remaining signals say).
   */
  async #imPlanningStatus(key, { signal = null } = {}) {
    const queue = typeof this.#busyMessages.queueSnapshot === 'function'
      ? this.#busyMessages.queueSnapshot(key)
      : null;
    const sessionId = typeof this.#state?.sessionFor === 'function'
      ? this.#state.sessionFor(key)
      : null;
    const running = this.#queues.has(key);
    let deferred = 0;
    try {
      const pending = await this.#deferred.pendingFor(key);
      deferred = Array.isArray(pending) ? pending.length : 0;
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] could not read pending background results for status:',
        error?.message ?? error,
      );
    }
    let runningTitle = null;
    let runningUpdatedAt = null;
    let otherRunning = 0;
    if (typeof this.#runningSessionsFor === 'function') {
      const overview = await this.#fetchRunningSessions(signal ?? this.#cardDataSignal());
      const sessions = Array.isArray(overview?.sessions) ? overview.sessions : [];
      const mine = sessions.filter((session) => session.mine === true);
      if (typeof sessionId === 'string' && sessionId) {
        const bound = mine.find((session) => session.sessionId === sessionId) ?? null;
        runningTitle = nonEmptyString(bound?.title);
        // 绑定会话的最近活动时间：运行中区块已带 updatedAt（跨机器人 overview），
        // 这里直接复用，stale 判定不额外发 RPC；缺失时降级为原运行中文案。
        runningUpdatedAt = Number.isFinite(bound?.updatedAt) ? bound.updatedAt : null;
        otherRunning = mine.filter((session) => session.sessionId !== sessionId).length;
      } else {
        otherRunning = mine.length;
      }
    }
    return buildImPlanningStatus({
      queued: queue?.queued ?? 0,
      queuedPreview: queue?.preview ?? null,
      running,
      runningSince: queue?.runningSince ?? null,
      runningUpdatedAt,
      runningPreview: queue?.runningPreview ?? null,
      runningTitle,
      sessionId,
      questions: this.#pendingInteractions.has(key) ? 1 : 0,
      approvals: this.#approvals.hasPending(key) ? 1 : 0,
      deferred,
      otherRunning,
    });
  }

  /**
   * Gather system status and show the status card.
   */
  async #showStatusText(key, chatId, replyTo = null) {
    try {
      await this.#harness.ensureRunning({ signal: this.#signal });
      const lines = [t('连接正常')];
      const ws = typeof this.#harness.currentWorkspace === 'function'
        ? this.#harness.currentWorkspace()
        : null;
      if (ws) lines.push(t('工作区：{workspace}', { workspace: ws }));
      const settings = typeof this.#harness.agentPresetSettings === 'function'
        ? await this.#harness.agentPresetSettings({ signal: this.#signal }).catch(() => null)
        : null;
      if (settings) {
        const item = settings.agentPresetCatalog?.items?.find((i) => i.id === settings.agentPreset);
        lines.push(t('预设：{preset}', {
          preset: item
            ? `${item.label}（${item.id}）`
            : (settings.agentPreset || t('跟随默认')),
        }));
      }
      // 文本降级同样给出规划状态：卡片不可用时用户仍能看到队列/等待/运行中。
      lines.push(...imPlanningStatusLines(await this.#imPlanningStatus(key)));
      await this.#send(chatId, lines.join('\n'), { replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'status text', replyTo });
    }
  }

  async #showStatusCard(key, chatId, { updateMessageId = null } = {}) {
    try {
      const signal = this.#cardDataSignal();
      await this.#harness.ensureRunning({ signal });
      const info = { connected: true, workspace: null, preset: null, model: null, sessionCount: 0 };

      // Current workspace
      try {
        const ws = typeof this.#harness.currentWorkspace === 'function'
          ? this.#harness.currentWorkspace()
          : null;
        info.workspace = ws || t('未知');
      } catch { /* ignore */ }

      // Preset
      try {
        const settings = await this.#harness.agentPresetSettings({ signal });
        const item = settings.agentPresetCatalog.items.find((i) => i.id === settings.agentPreset);
        info.preset = item
          ? `${item.label}（${item.id}）`
          : (settings.agentPreset || t('跟随默认'));
      } catch { /* ignore */ }

      // Model (from bound session or harness)
      try {
        const sessionId = this.#state?.sessionFor?.(key);
        if (typeof sessionId === 'string' && sessionId) {
          const session = this.#harness.workspaceSession(sessionId, key);
          if (session?.models) {
            const cat = await session.models({ signal });
            if (cat.current) info.model = `${cat.current.provider}/${cat.current.model}`;
          }
        }
      } catch { /* ignore */ }

      // Session count
      try {
        const ws = typeof this.#harness.currentWorkspace === 'function'
          ? this.#harness.currentWorkspace()
          : null;
        if (ws) {
          const listed = await this.#harness.listWorkspaceSessions(ws, { signal });
          if (Array.isArray(listed?.sessions)) info.sessionCount = listed.sessions.length;
        }
      } catch { /* ignore */ }

      // 当前 IM 规划状态：队列/运行中任务/等待回答/待推送结果。取数失败由
      // 各信号自行降级，绝不因此让整张状态卡变成失败回执。
      info.planning = await this.#imPlanningStatus(key, { signal });

      await this.#sendCard(chatId, statusCard(info), { key, updateMessageId });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'status card', replyTo: updateMessageId });
    }
  }

  /**
   * Show the help card with all command descriptions.
   */
  async #showHelpCard(key, chatId, { updateMessageId = null } = {}) {
    await this.#sendCard(
      chatId,
      helpCard(WORKSPACE_HELP_LINES.map((line) => t(line))),
      { key, updateMessageId },
    );
  }

  /**
   * Run the /compact command and show the result.
   */
  async #handleCompact(key, chatId, replyTo = null) {
    try {
      const result = await runCompactCommand(
        '/compact', this.#harness, this.#state, key, { signal: this.#signal },
      );
      await this.#send(chatId, result?.message || t('上下文压缩失败。'), { replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'compact', replyTo });
    }
  }

  /** Run /clear while retaining the current Session binding. */
  async #handleClear(key, chatId, replyTo = null) {
    try {
      const result = await runClearCommand(
        '/clear', this.#harness, this.#state, key, {
          signal: this.#signal,
          pendingInteraction: this.#hasPendingInteraction(key),
          busy: this.#queues.has(key),
        },
      );
      await this.#send(chatId, result?.message || t('清空当前会话上下文失败，当前会话未修改，请稍后重试。'), { replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'clear', replyTo });
    }
  }

  /**
   * Stop the running task in the bound session (mirrors `/stop`).
   * Returns the runControlCommand result (null when it threw) so the step
   * card's stop button can distinguish an accepted stop from a no-op.
   */
  async #handleStop(key, chatId, replyTo = null) {
    let result = null;
    try {
      result = await runControlCommand(
        '/stop', this.#harness, this.#state, key, {
          signal: this.#signal,
          control: { owner: this, key },
        },
      );
      if (result?.stopped) {
        this.#markStepStopRequested(key);
        await Promise.allSettled([
          this.#cancelPendingInteraction(key),
          this.#approvals.closeRoute(key),
        ]);
      }
      await this.#send(chatId, result?.message || t('/stop 执行完成。'), { replyTo });
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'stop', replyTo });
      return null;
    }
    return result ?? null;
  }

  /**
   * The running card's ⏹ stop press: the same chain as `/stop` (runControlCommand
   * → markStepStopRequested → cancel pending question/approval), feedback via
   * the command's own copy. The press is one-shot per card: the first accepted
   * press latches `stopRequested` so repeated presses answer with an explicit
   * notice instead of a second /stop round; a stop that did not take effect
   * releases the latch so the button stays retryable.
   */
  async #handleStepCardStop(entry) {
    const card = this.#stepCards.get(entry.key);
    if (!card || card.broken) {
      await this.#send(entry.chatId, t('当前聊天没有正在运行的任务。'), { replyTo: entry.messageId ?? null });
      return;
    }
    if (card.stopRequested === true) {
      await this.#send(entry.chatId, t('停止请求已提交，请等待任务停止。'), { replyTo: entry.messageId ?? null });
      return;
    }
    card.stopRequested = true;
    const result = await this.#handleStop(entry.key, entry.chatId, entry.messageId ?? null);
    if (result?.stopped !== true) card.stopRequested = false;
  }

  /**
   * Swap the running card between the button pair and the prompt input form.
   * The shape lives in the card state (`promptInputOpen`), so every later
   * content re-render keeps the form open until submit/cancel/seal. Toggle
   * renders skip the coalescing wait so the form appears immediately.
   */
  async #handleStepCardPromptToggle(entry, open) {
    const card = this.#stepCards.get(entry.key);
    if (!card || card.broken) {
      await this.#send(entry.chatId, t('任务已结束，没有正在运行的任务，无法补充指令。请直接发送消息开始新任务。'), { replyTo: entry.messageId ?? null });
      return;
    }
    if (Boolean(card.promptInputOpen) === open) return;
    card.promptInputOpen = open;
    this.#renderStepCardImmediately(entry.key, card.chatId);
  }

  /**
   * The prompt form's submit: restore the button shape first (the card stops
   * being an input), then inject the text through the same `/steer` chain as
   * the custom steer card (#sendSteer keeps enhancement + pending-interaction
   * guard); its result arrives as a separate reply message.
   */
  async #handleStepCardPromptSubmit(entry, text) {
    const card = this.#stepCards.get(entry.key);
    const body = typeof text === 'string' ? text.trim() : '';
    if (!card || card.broken) {
      await this.#send(entry.chatId, t('任务已结束，没有正在运行的任务，无法补充指令。请直接发送消息开始新任务。'), { replyTo: entry.messageId ?? null });
      return;
    }
    if (!body) {
      await this.#send(entry.chatId, t('请输入提示词后再提交。'), { replyTo: entry.messageId ?? null });
      return;
    }
    card.promptInputOpen = false;
    this.#renderStepCardImmediately(entry.key, card.chatId);
    await this.#sendSteer(entry, body);
  }

  /** Queue a step-card render without the coalescing wait (explicit UI toggles). */
  #renderStepCardImmediately(key, chatId) {
    const card = this.#stepCards.get(key);
    if (!card || card.broken) return;
    card.lastRenderAt = 0;
    this.#queueStepCardRender(key, chatId);
  }

  /**
   * Show the steer card (quick-select dropdown + free-text input).
   */
  async #showSteerCard(key, chatId, { updateMessageId = null, replyTo = null } = {}) {
    const hasSession = Boolean(this.#state.sessionFor?.(key));
    this.#rememberMenu(key, { kind: 'steer' });
    await this.#sendCard(chatId, steerCard({ hasSession }), { key, updateMessageId, replyTo });
  }

  /**
   * Send a steer instruction to the bound session (mirrors `/steer <text>`).
   */
  async #sendSteer(entry, text) {
    const { key, chatId } = entry;
    // Card routes carry the conversation key, not the raw event, so the topic
    // id is recovered from the key the channel itself minted.
    const threadId = typeof key === 'string'
      ? /(?:^|:)thread:(.+)$/u.exec(key)?.[1]
      : undefined;
    const result = await runControlCommand(
      `/steer ${text}`, this.#harness, this.#state, key, {
        signal: this.#signal,
        pendingInteraction: this.#hasPendingInteraction(key),
        control: { owner: this, key },
        enhancement: captureContextEnhancementSource(
          this.#contextEnhancement,
          typeof key === 'string' && key.startsWith('p2p:') ? 'direct' : 'group',
          () => ({
            channel: 'feishu',
            senderId: entry.actor ?? entry.operatorOpenId,
            chatId,
            threadId,
          }),
        ),
      },
    );
    await this.#send(chatId, result?.message || t('已提交补充指令。'), { replyTo: entry.messageId ?? null });
  }

  /**
   * Reset the preset to follow the Host default.
   */
  async #handlePresetDefault(key, chatId, { updateMessageId = null, replyTo = null } = {}) {
    try {
      const result = await runPresetCommand(
        '/preset --default', this.#harness, this.#state, key, { signal: this.#signal },
      );
      for (const reply of result?.messages ?? [result?.message]) {
        if (reply) await this.#send(chatId, reply, { replyTo });
      }
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'preset reset', replyTo: updateMessageId });
      return;
    }
    try {
      await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] menu refresh failed after preset reset:', error.message);
    }
  }

  /**
   * Handle preset selection from the preset dropdown.
   */
  async #handlePresetSelect(key, chatId, presetId, { updateMessageId = null, replyTo = null } = {}) {
    try {
      const selector = /^\d+$/u.test(presetId) ? `id:${presetId}` : presetId;
      const result = await runPresetCommand(
        `/preset ${selector}`, this.#harness, this.#state, key, { signal: this.#signal },
      );
      for (const reply of result?.messages ?? [result?.message]) {
        if (reply) await this.#send(chatId, reply, { replyTo });
      }
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'preset selection', replyTo: updateMessageId });
      return;
    }
    try {
      await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] menu refresh failed after preset select:', error.message);
    }
  }

  /**
   * Handle model selection from the model dropdown.
   *
   * Reuses `runModelCommand` (the same path as the `/model <id>` text
   * command) so model IDs containing `/` (e.g.
   * `openrouter/anthropic/claude-sonnet-4`) keep working, and all the
   * catalog validation, busy checks, pending-interaction checks and the
   * session binding lock stay in one place.
   */
  async #handleReasoningSelect(key, chatId, effort, {
    updateMessageId = null, replyTo = null, offset = null, refreshMenu = false,
  } = {}) {
    try {
      const command = effort === REASONING_DEFAULT_SENTINEL ? '/reasoning --default' : `/reasoning ${effort}`;
      const result = await runModelCommand(command, this.#harness, this.#state, key, {
        signal: this.#signal,
        pendingInteraction: this.#hasPendingInteraction(key),
        control: { owner: this, key },
      });
      for (const reply of result?.messages ?? [result?.message]) {
        if (reply) await this.#send(chatId, reply, { replyTo });
      }
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'reasoning selection', replyTo: updateMessageId });
      return;
    }
    try {
      // 从助手中心菜单卡下拉直接切换推理等级时原地刷新菜单卡，不跳到
      // 「切换模型·更多」列表卡；从模型列表卡操作时沿用列表卡窗口。
      if (refreshMenu) await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
      else await this.#showModelCard(key, chatId, { updateMessageId, offset });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] card refresh failed after reasoning select:', error.message);
    }
  }

  /**
   * 持久默认写入：IM 内切换模型成功后，把同一选择写入 bot workspace store。
   * 5.8.9 起写入「工作区级记忆」：context.conversationKey 定位当前会话所在
   * 工作区（scoped updateModel 经 conversationWorkspaceFor 解析，含默认工作区
   * 回退），bot 级记忆保留作回退、不再被 IM 切换改写。写入失败（store 不可用、
   * 机器人被重绑、模型目录变化等）只降级为会话级生效并 log warn，绝不抛出——
   * 确认文案不能被持久化失败阻塞。
   */
  async #persistBotModel(selection, context = {}) {
    try {
      if (typeof this.#harness?.updateModel !== 'function') {
        this.#logger.warn?.('[dsh-feishu] bot model default unavailable: scoped harness exposes no bot model store');
        return;
      }
      await this.#harness.updateModel(selection, {
        conversationKey: typeof context?.conversationKey === 'string' ? context.conversationKey : undefined,
      });
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] bot model default update failed; keeping the session-level model:',
        error?.message ?? error,
      );
    }
  }

  /**
   * 助手中心模型入口的「之前选中的模型」：当前 (bot, 工作区) 的记忆值优先，
   * 无工作区记忆（或记忆被可选列表排除、已不在目录里）时保持 catalog 现状
   * （会话当前模型 / 机器人默认）。目录 current 被记忆覆盖后，模型卡与菜单
   * 下拉都据此定位窗口中部并打 ✓——记忆是「下次默认」，会话实际模型不变。
   * 只读；任何失败都静默回退，绝不影响卡片渲染。
   */
  async #catalogWithRememberedModel(key, catalog) {
    if (!catalog || typeof this.#harness?.rememberedModel !== 'function') return catalog;
    try {
      const remembered = await this.#harness.rememberedModel({ conversationKey: key });
      if (!remembered?.provider || !remembered?.model) return catalog;
      const id = `${remembered.provider}/${remembered.model}`;
      const exists = modelCatalogEntries(catalog).some((entry) => entry.id === id);
      if (!exists) return catalog;
      return { ...catalog, current: { ...remembered } };
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] remembered model lookup failed; keeping catalog current:', error?.message ?? error);
      return catalog;
    }
  }

  async #handleModelSelect(key, chatId, modelId, {
    updateMessageId = null, replyTo = null, offset = null, refreshMenu = false,
  } = {}) {
    try {
      const result = await runModelCommand(
        `/model ${modelId}`, this.#harness, this.#state, key, {
          signal: this.#signal,
          pendingInteraction: this.#hasPendingInteraction(key),
          control: { owner: this, key },
          persistBotModel: (selection, context) => this.#persistBotModel(selection, context),
        },
      );
      for (const reply of result?.messages ?? [result?.message]) {
        if (reply) await this.#send(chatId, reply, { replyTo });
      }
    } catch (error) {
      await this.#sendFailure(chatId, error, { logLabel: 'model selection', replyTo: updateMessageId });
      return;
    }
    try {
      // 从助手中心菜单卡下拉直接切换模型时原地刷新菜单卡（当前页直接切换），
      // 不把这张卡换成「切换模型·更多」列表卡；从模型列表卡操作时仍沿用
      // 列表卡窗口，保持原有「刷新不跳窗」语义。
      if (refreshMenu) await this.#sendMenuCard(key, chatId, { updateMessageId, replyTo });
      else await this.#showModelCard(key, chatId, { updateMessageId, offset });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] card refresh failed after model select:', error.message);
    }
  }

  // ── Watches: read-only session tracking + completion pushes ─────────────

  // ── Deferred delivery (MODEL_REPLY_TIMEOUT → late result push) ──────────

  async #deliverDeferredOutcome(entry, outcome) {
    this.#rememberTopicReply(entry.replyToMessageId, entry.key);
    // A late answer still has to open the topic it was rooted at, so re-arm the
    // root candidate: the key alone says whether this route was a managed topic.
    if (managedTopicRoot(entry.key) === nonEmptyString(entry.replyToMessageId)) {
      this.#rememberTopicRoot(entry.replyToMessageId);
    }
    const text = deferredOutcomeText(outcome);
    if (outcome.found) {
      return this.#deliverDeferredText(entry.chatId, answerTextForDelivery(text, []), entry.replyToMessageId);
    }
    await this.#send(entry.chatId, text, { replyTo: entry.replyToMessageId });
    return true;
  }

  async #deliverDeferredText(chatId, markdownText, replyToMessageId) {
    if (this.#channel?.stream) {
      try {
        await this.#channel.stream(chatId, {
          markdown: async (controller) => {
            await controller.setContent(markdownText);
          },
        }, {
          ...(replyToMessageId ? { replyTo: replyToMessageId } : {}),
          ...(this.#replyInThreadFor(replyToMessageId) ? {
            replyInThread: true,
            onReplyThreadId: async (threadId) => this.#registerTopicReply(
              replyToMessageId,
              chatId,
              threadId,
            ),
          } : {}),
        });
        return true;
      } catch (error) {
        if (error?.deliveryOutcome === 'unknown') throw error;
        this.#logger.warn?.(
          '[dsh-feishu] deferred stream delivery failed; falling back to text:',
          error.message,
        );
      }
    }
    try {
      await this.#sendAnswerText(chatId, markdownText, {
        deliveryId: `deferred-${Date.now()}`,
        presentation: 'feishu-deferred-text',
        ...(replyToMessageId ? { replyTo: replyToMessageId } : {}),
      });
      return true;
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] deferred text delivery failed:', error.message);
      throw error;
    }
  }

  #ensureEventWatcher() {
    if (this.#eventWatcher) return;
    if (typeof this.#harness?.watchHarnessEvents !== 'function') {
      this.#logger.warn?.('[dsh-feishu] harness lacks watchHarnessEvents; session-sync mirror disabled');
      return;
    }
    if (this.#signal?.aborted) return;
    const signal = this.#signal ?? new AbortController().signal;
    try {
      this.#eventWatcher = this.#harness.watchHarnessEvents({
        signal,
        onSessionEvent: (payload) => {
          this.#onHarnessEvent(payload);
        },
        onReconnect: () => {
          void this.#compensateMissedEvents();
          void this.#deferred.resume();
          // 断线期间丢掉的 user/message 不会重放：用会话历史补扫插话的 rpcId。
          void Promise.resolve(this.#steerReceipts.resume()).catch((error) => {
            this.#logger.warn?.('[dsh-feishu] steer receipt resync failed:', error?.message ?? String(error));
          });
          for (const mirror of this.#sessionSyncTurns.values()) {
            if (!mirror.finishedAt) void this.#checkMirror(mirror);
          }
          // 重连补偿：断线期间丢掉的 turn/start、turn/end 不会重放，这里直接
          // 排一轮刷新，把运行中数量拉回真实值（走同一个去抖窗口）。
          this.#scheduleRunningRefresh();
        },
      });
      Promise.resolve(this.#eventWatcher).catch((error) => {
        if (!signal.aborted) {
          this.#logger.warn?.('[dsh-feishu] event watcher stopped:', error.message);
        }
      });
    } catch (error) {
      this.#eventWatcher = null;
      this.#logger.warn?.('[dsh-feishu] event watcher failed to start:', error.message);
    }
  }

  #queueEventTask(sessionId, task) {
    const previous = this.#eventTails.get(sessionId) ?? Promise.resolve();
    let next;
    next = previous.then(task, task).catch((error) => {
      if (!this.#signal?.aborted) {
        this.#logger.warn?.('[dsh-feishu] completion event failed:', error.message);
      }
    }).finally(() => {
      if (this.#eventTails.get(sessionId) === next) this.#eventTails.delete(sessionId);
    });
    this.#eventTails.set(sessionId, next);
    return next;
  }

  #pruneObservedCompletionEvents(now = Date.now()) {
    let total = 0;
    for (const [sessionId, observed] of this.#observedCompletionEvents) {
      for (const [seq, record] of observed) {
        if (!Number.isSafeInteger(record?.arrivalAt)
          || record.arrivalAt < 0
          || record.arrivalAt + COMPLETION_OBSERVATION_TTL_MS <= now) {
          observed.delete(seq);
        }
      }
      while (observed.size > MAX_OBSERVED_COMPLETIONS_PER_SESSION) {
        const oldest = observed.keys().next().value;
        if (oldest === undefined) break;
        observed.delete(oldest);
      }
      if (observed.size === 0) this.#observedCompletionEvents.delete(sessionId);
      else total += observed.size;
    }
    while (this.#observedCompletionEvents.size > MAX_OBSERVED_COMPLETION_SESSIONS) {
      const oldestSessionId = this.#observedCompletionEvents.keys().next().value;
      if (oldestSessionId === undefined) break;
      total -= this.#observedCompletionEvents.get(oldestSessionId)?.size ?? 0;
      this.#observedCompletionEvents.delete(oldestSessionId);
    }
    while (total > MAX_OBSERVED_COMPLETIONS) {
      const oldestSessionId = this.#observedCompletionEvents.keys().next().value;
      if (oldestSessionId === undefined) break;
      const observed = this.#observedCompletionEvents.get(oldestSessionId);
      const oldestSeq = observed?.keys().next().value;
      if (oldestSeq === undefined) {
        this.#observedCompletionEvents.delete(oldestSessionId);
        continue;
      }
      observed.delete(oldestSeq);
      total -= 1;
      if (observed.size === 0) this.#observedCompletionEvents.delete(oldestSessionId);
    }
  }

  #recordObservedCompletion(sessionId, event, now = Date.now()) {
    this.#pruneObservedCompletionEvents(now);
    let observed = this.#observedCompletionEvents.get(sessionId);
    if (!observed) observed = new Map();
    const rawReason = event?.data?.reason;
    const reason = typeof rawReason === 'string'
      ? rawReason
      : typeof rawReason?.kind === 'string'
        ? { kind: rawReason.kind }
        : null;
    observed.delete(event.seq);
    observed.set(event.seq, {
      arrivalAt: now,
      event: {
        type: 'turn/end',
        seq: event.seq,
        ...(Number.isSafeInteger(event.time) && event.time >= 0 ? { time: event.time } : {}),
        data: { reason },
      },
    });
    // Refresh the session as a unit so both session and entry eviction are LRU.
    this.#observedCompletionEvents.delete(sessionId);
    this.#observedCompletionEvents.set(sessionId, observed);
    this.#pruneObservedCompletionEvents(now);
  }

  /**
   * Resolve a /watch target READ-ONLY: a session id is validated against
   * the registered workspaces' listings, an index against the current
   * workspace. Nothing is bound and no workspace is switched.
   */
  async #resolveWatchTarget(target, { workspaceHint = null, signal = this.#signal } = {}) {
    if (typeof target !== 'string' || target === '') {
      return { error: t('用法：/watch <Session ID 或当前工作区序号>') };
    }
    const numeric = /^\d{1,4}$/.test(target) ? Number(target) : null;
    const currentPath = typeof this.#harness?.currentWorkspace === 'function'
      ? this.#harness.currentWorkspace()
      : null;
    const listSessions = async (workspace) => {
      const listed = await this.#harness.listWorkspaceSessions(workspace, { signal });
      return Array.isArray(listed?.sessions) ? listed.sessions : [];
    };
    if (numeric !== null) {
      if (!currentPath) return { error: t('当前机器人没有可用的工作区，无法按序号解析会话。') };
      const sessions = this.#visibleSessions(await listSessions(currentPath));
      const session = sessions[numeric - 1];
      if (!session?.sessionId) {
        return { error: t('当前工作区只有 {count} 个会话。', { count: sessions.length }) };
      }
      return {
        sessionId: session.sessionId,
        title: session.title ?? t('暂无标题'),
        workspace: currentPath,
        ...(validLastSeq(session.lastSeq) ? { lastSeq: session.lastSeq } : {}),
      };
    }
    let paths;
    if (nonEmptyString(workspaceHint)) {
      paths = [workspaceHint];
    } else {
      const extraPaths = typeof this.#harness?.listWorkspaces === 'function'
        ? (await this.#harness.listWorkspaces({ signal })).filter((path) => path !== currentPath)
        : [];
      paths = [currentPath, ...extraPaths].filter(Boolean);
    }
    for (const workspace of paths) {
      const sessions = await listSessions(workspace);
      const session = sessions.find((candidate) => candidate.sessionId === target);
      if (session) {
        return {
          sessionId: target,
          title: session.title ?? t('暂无标题'),
          workspace,
          ...(validLastSeq(session.lastSeq) ? { lastSeq: session.lastSeq } : {}),
        };
      }
    }
    return { error: t('没有找到这个会话，请用 /sessionlist 查看可用会话。') };
  }

  async #freshWatchTargets(workspace) {
    const selectedWorkspace = nonEmptyString(workspace)
      ?? (typeof this.#harness?.currentWorkspace === 'function'
        ? nonEmptyString(this.#harness.currentWorkspace())
        : null);
    if (!selectedWorkspace || typeof this.#harness?.listWorkspaceSessions !== 'function') {
      return new Map();
    }
    const listed = await this.#harness.listWorkspaceSessions(
      selectedWorkspace,
      { signal: this.#cardDataSignal() },
    );
    return new Map(this.#visibleSessions(Array.isArray(listed?.sessions) ? listed.sessions : [])
      .filter((session) => nonEmptyString(session?.sessionId))
      .map((session) => [session.sessionId, {
        sessionId: session.sessionId,
        title: session.title ?? session.name ?? t('暂无标题'),
        workspace: selectedWorkspace,
        ...(validLastSeq(session.lastSeq) ? { lastSeq: session.lastSeq } : {}),
      }]));
  }

  #scheduleCompensation(sessionId) {
    const pending = this.#pendingCompensations.get(sessionId);
    if (pending) {
      pending.requested = true;
      return pending.promise;
    }
    const state = { requested: true, promise: null };
    this.#pendingCompensations.set(sessionId, state);
    state.promise = Promise.resolve().then(async () => {
      try {
        // A watch can be persisted after an in-progress compensation already
        // snapshotted its keys. Remember that request and run one trailing pass.
        do {
          state.requested = false;
          await this.#queueEventTask(sessionId, () => this.#compensateSession(sessionId));
        } while (state.requested && !this.#signal?.aborted);
      } finally {
        if (this.#pendingCompensations.get(sessionId) === state) {
          this.#pendingCompensations.delete(sessionId);
        }
      }
    });
    return state.promise;
  }

  async #runWatch(key, chatId, target, {
    notify = true,
    validatedTarget = null,
    workspaceHint = null,
    replyTo = null,
  } = {}) {
    const watchRequestedAt = Date.now();
    const reply = async (message) => {
      if (!notify) return;
      await this.#send(chatId, message, { replyTo }).catch((error) => {
        this.#logger.warn?.('[dsh-feishu] watch notification failed:', error.message);
      });
    };
    this.#ensureEventWatcher();
    if (typeof this.#state?.setWatch !== 'function') {
      await reply(t('当前状态存储不支持关注。'));
      return { ok: false, changed: false, reason: 'unsupported' };
    }
    let resolved;
    try {
      resolved = validatedTarget?.sessionId === target
        ? validatedTarget
        : await this.#resolveWatchTarget(target, {
          workspaceHint,
          signal: workspaceHint ? this.#cardDataSignal() : this.#signal,
        });
    } catch (error) {
      await reply(t('无法解析会话：{message}', { message: safeErrorText(error) }));
      return { ok: false, changed: false, reason: 'resolve' };
    }
    if (resolved.error) {
      await reply(resolved.error);
      return { ok: false, changed: false, reason: 'not-found' };
    }
    const existing = this.#state.watchEntries?.(key) ?? [];
    const existingEntry = existing.find((entry) => entry.sessionId === resolved.sessionId);
    if (!existingEntry && existing.length >= MAX_WATCHES_PER_KEY) {
      await reply(t('每个聊天最多关注 {count} 个会话。', { count: MAX_WATCHES_PER_KEY }));
      return { ok: false, changed: false, reason: 'limit' };
    }
    const lastSeq = validLastSeq(existingEntry?.lastSeq)
      ? existingEntry.lastSeq
      : validLastSeq(resolved.lastSeq)
        ? resolved.lastSeq
        : null;
    // session.list's projection asOfSeq can be stale for a cold session. Every
    // new watch therefore keeps a durable wall-clock boundary; lastSeq is only
    // a lower bound for the history scan. Existing settled and legacy entries
    // keep their prior semantics when /watch is repeated.
    const existingBoundary = watchBoundary(existingEntry);
    const watchStartedAt = existingBoundary ?? (existingEntry ? null : watchRequestedAt);
    try {
      await this.#state.setWatch(key, {
        sessionId: resolved.sessionId,
        title: resolved.title,
        chatId,
        lastSeq,
        ...(watchStartedAt !== null ? { watchStartedAt } : {}),
        // Remember where the watch was created so completion pushes can be
        // delivered as replies inside the same Feishu topic.
        ...(replyTo
          ? { replyToMessageId: replyTo }
          : existingEntry?.replyToMessageId
            ? { replyToMessageId: existingEntry.replyToMessageId }
            : {}),
      });
    } catch (error) {
      await reply(t('关注失败：{message}', { message: safeErrorText(error) }));
      return { ok: false, changed: false, reason: 'persist' };
    }
    // Always compensate a newly created or still-unsettled watch. This closes
    // both target-list and durable-persistence windows.
    if (!existingEntry || watchStartedAt !== null || !validLastSeq(lastSeq)) {
      void this.#scheduleCompensation(resolved.sessionId);
    }
    await reply(t('已关注会话「{title}」，任务完成会推送结果。', { title: String(resolved.title).replace(/\s+/gu, ' ') }));
    return { ok: true, changed: !existingEntry, entry: this.#state.watchEntry?.(key, resolved.sessionId) };
  }

  async #runUnwatch(key, chatId, target, { notify = true, replyTo = null } = {}) {
    const reply = async (message) => {
      if (!notify) return;
      await this.#send(chatId, message, { replyTo }).catch((error) => {
        this.#logger.warn?.('[dsh-feishu] unwatch notification failed:', error.message);
      });
    };
    if (typeof this.#state?.removeWatch !== 'function') {
      return { ok: false, changed: false, reason: 'unsupported' };
    }
    const entries = this.#state.watchEntries?.(key) ?? [];
    const entry = typeof target === 'string' && /^\d{1,4}$/.test(target)
      ? entries[Number(target) - 1]
      : entries.find((candidate) => candidate.sessionId === target);
    if (!entry) {
      await reply(t('关注列表里没有这个会话，回复 /watchlist 查看。'));
      return { ok: true, changed: false, reason: 'absent' };
    }
    try {
      await this.#state.removeWatch(key, entry.sessionId);
      this.#failedWatchSeqs.delete(`${key}\0${entry.sessionId}`);
    } catch (error) {
      await reply(t('取消失败：{message}', { message: safeErrorText(error) }));
      return { ok: false, changed: false, reason: 'persist' };
    }
    await reply(t('已取消关注「{title}」。', { title: String(entry.title ?? '').replace(/\s+/gu, ' ') }));
    return { ok: true, changed: true, entry };
  }

  async #showWatchList(key, chatId, { updateMessageId = null, replyTo = null } = {}) {
    const entries = this.#state.watchEntries?.(key) ?? [];
    // 收集可选会话（用于「添加关注」多选下拉）；失败则传空数组 → 只渲染移除/列表。
    let availableSessions = [];
    let currentWorkspace = null;
    try {
      currentWorkspace = typeof this.#harness?.currentWorkspace === 'function'
        ? this.#harness.currentWorkspace()
        : null;
      if (currentWorkspace && typeof this.#harness?.listWorkspaceSessions === 'function') {
        const listed = await this.#harness.listWorkspaceSessions(
          currentWorkspace,
          { signal: this.#cardDataSignal() },
        );
        availableSessions = this.#visibleSessions(
          Array.isArray(listed?.sessions) ? listed.sessions : [],
        )
          .map((session) => ({
            sessionId: session.sessionId,
            title: session.title ?? session.name ?? session.sessionId,
          }));
      }
    } catch { /* add-select section degrades to remove-only */ }
    this.#rememberMenu(key, { kind: 'watches', entries });
    await this.#sendCard(
      chatId,
      watchListCard(entries, availableSessions),
      {
        key,
        updateMessageId,
        replyTo,
        sessionWorkspace: currentWorkspace,
      },
    );
  }

  /** True while this bridge owns the IM ask; capture before queuing events. */
  #isImTurn(sessionId) {
    for (const key of this.#imTurnKeys) {
      if (this.#state.sessionFor?.(key) === sessionId) return true;
    }
    return false;
  }

  #beginImTurn(key) { this.#imTurnKeys.add(key); }
  #endImTurn(key) { this.#imTurnKeys.delete(key); }

  #mirrorKey(sessionId, turn) { return `session-sync\0${sessionId}\0${turn}`; }

  #restoreMirrorCard(key, entry) {
    if (!Array.isArray(entry?.blocks) || !entry.cardIds?.length) return false;
    const card = this.#ensureStepCard(key, entry.chatId, null);
    Object.assign(card, {
      blocks: structuredClone(entry.blocks), cardIds: [...entry.cardIds],
      messageId: entry.cardIds.at(-1), chunkCount: entry.cardIds.length,
      activeCardStart: 0, renderedCardContents: new Map(),
      answerStart: entry.answerStart ?? null, answerEnd: entry.answerEnd ?? null,
      deliveryViaOpenId: true,
    });
    return true;
  }

  #scheduleMirrorCheck(key, task) {
    if (this.#signal?.aborted || this.#sessionSyncIdleTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.#sessionSyncIdleTimers.delete(key);
      if (!this.#signal?.aborted) void task();
    }, MIRROR_CHECK_MS);
    timer.unref?.();
    this.#sessionSyncIdleTimers.set(key, timer);
  }

  async #mirrorHistory(sessionId, turn) {
    if (typeof this.#harness.rpc !== 'function') return null;
    const events = [];
    let beforeSeq;
    for (let page = 0; page < 10; page += 1) {
      const history = await this.#harness.rpc('session.history', {
        sessionId, maxMessages: 100,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      }, 10_000, { signal: this.#signal });
      const batch = orderedHistoryEvents(history);
      events.unshift(...batch);
      if (!history?.hasMore || batch.some((event) => event.type === 'turn/start' && event.data?.turn === turn)) {
        return events;
      }
      const oldest = batch[0]?.seq;
      if (!validEventSeq(oldest) || oldest === beforeSeq) break;
      beforeSeq = oldest;
    }
    return null; // A truncated history cannot prove the final answer is complete.
  }

  #checkMirror(mirror) {
    return this.#queueEventTask(mirror.sessionId, async () => {
      if (mirror.finishedAt || this.#signal?.aborted) return;
      try {
        const events = await this.#mirrorHistory(mirror.sessionId, mirror.turn);
        const outcome = extractCompletedTurnAnswer(events, { turn: mirror.turn });
        if (outcome.endSeq >= 0) {
          await this.#finishSessionSyncMirror(mirror, outcome.text ?? mirror.assistant.text, outcome.reason);
        }
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu] mirror history check failed:', error?.message ?? error);
      }
      if (!mirror.finishedAt) this.#scheduleMirrorCheck(mirror.key, () => this.#checkMirror(mirror));
    });
  }

  async #finishSessionSyncMirror(mirror, text, reason = 'completed') {
    if (mirror.finishedAt) return mirror.result?.ok === true && mirror.result.text === text;
    const recovering = mirror.recovered;
    if (mirror.recovered) {
      const events = await this.#mirrorHistory(mirror.sessionId, mirror.turn);
      const outcome = extractCompletedTurnAnswer(events, { turn: mirror.turn });
      if (outcome.endSeq < 0) return false;
      text = outcome.text ?? text;
      reason = outcome.reason;
      mirror.recovered = false;
    }
    clearTimeout(this.#sessionSyncIdleTimers.get(mirror.key));
    this.#sessionSyncIdleTimers.delete(mirror.key);
    const result = await this.#finishStepCard(mirror.key, {
      stopped: reason !== 'completed', answerText: text,
    });
    mirror.result = { ok: result?.ok === true, text };
    mirror.finishedAt = Date.now();
    // Keep the last successful snapshot on failure so recovery can preserve it.
    if (result?.ok) await this.#clearMirrorRecovery(mirror.key);
    else if (isExpiredMirrorError(result?.error)) {
      await this.#clearMirrorRecovery(mirror.key, 'message expired');
    } else if (recovering) {
      this.#sessionSyncTurns.delete(mirror.key);
      this.#scheduleMirrorCheck(`recovery\0${mirror.key}`, () => this.#sealOrphanMirrors(mirror.key));
    }
    return result?.ok === true;
  }

  async #deliverSessionSyncMirror({ target, sessionId, turn, text }) {
    if (this.#signal?.aborted) return false;
    return await this.#queueEventTask(sessionId, async () => {
      const mirror = this.#sessionSyncTurns.get(this.#mirrorKey(sessionId, turn));
      if (!mirror || mirror.target.targetId !== target.targetId) return false;
      return this.#finishSessionSyncMirror(mirror, text);
    }) === true;
  }

  async #feedSessionSyncTurn(sessionId, event, imOwned = false) {
    if (this.#signal?.aborted || imOwned) return;
    const type = event.type;
    // Retain recent receipts for coordinator callbacks that lag the event mux.
    for (const [key, prior] of this.#sessionSyncTurns) {
      if (prior.finishedAt && Date.now() - prior.finishedAt > 300_000) this.#sessionSyncTurns.delete(key);
    }
    let turn = event.data?.turn;
    if (!Number.isSafeInteger(turn)) turn = this.#sessionSyncCurrentTurns.get(sessionId);
    if (!Number.isSafeInteger(turn)) return;
    const key = this.#mirrorKey(sessionId, turn);
    let mirror = this.#sessionSyncTurns.get(key);
    if (!mirror) {
      if (!['turn/start', 'user/message', 'assistant/message', 'tool/call'].includes(type)) return;
      const targets = await this.#sessionSyncTargetsFor(sessionId);
      const target = (Array.isArray(targets) ? targets : []).find((item) => item.botId === this.#botId);
      if (!target?.openId || !target?.targetId || this.#signal?.aborted) return;
      mirror = { key, sessionId, turn, target, assistant: new AssistantTextAccumulator(), pendingStep: null, lastSeq: -1 };
      this.#sessionSyncTurns.set(key, mirror);
      this.#sessionSyncCurrentTurns.set(sessionId, turn);
      const saved = this.#state.mirrorEntries?.().find(([entryKey]) => entryKey === key)?.[1];
      if (saved?.targetId === target.targetId && saved.chatId === target.openId
        && this.#restoreMirrorCard(key, saved)) {
        mirror.recovered = true;
        mirror.lastSeq = saved.lastSeq ?? -1;
        mirror.pendingStep = saved.pendingStep ?? null;
      }
      const card = this.#ensureStepCard(key, target.openId, null);
      Object.assign(card, {
        deliveryViaOpenId: true, sessionSyncSessionId: sessionId,
        sessionSyncTargetId: target.targetId, sessionSyncTurn: turn, sessionSyncKey: key,
      });
    }
    if (mirror.finishedAt || event.seq <= mirror.lastSeq) return;
    mirror.lastSeq = event.seq;
    this.#scheduleMirrorCheck(key, () => this.#checkMirror(mirror));
    const openId = mirror.target.openId;
    if (type === 'user/message' && event.surfaceOp === 'append') {
      const text = textFromHarnessContent(event.data?.content);
      if (text.trim()) {
        const excerpt = text.length > 400 ? `${text.slice(0, 399)}…` : text;
        await this.#appendStepCardUpdate(key, openId, null,
          { kind: 'message', text: `> 👤 **我问：**${excerpt.replaceAll('\n', '\n> ')}` }, { billable: false });
      }
    } else if (type === 'tool/call') {
      if (mirror.pendingStep) {
        this.#morphStepCardAnswerToNote(key, mirror.pendingStep);
        mirror.pendingStep = null;
      }
      await this.#appendStepCardUpdate(key, openId, null, this.#stepCardToolBlock({
        name: event.data?.name ?? '',
        arguments: typeof event.data?.arguments === 'string' ? event.data.arguments : '',
      }), { billable: false });
    } else if (type === 'assistant/message' && event.surfaceOp === 'append' && event.data?.interrupted !== true) {
      const text = textFromHarnessContent(event.data?.message?.content);
      if (text.trim()) {
        mirror.assistant.setCanonical(event.data?.step, text);
        mirror.pendingStep = text;
        this.#streamStepCardAnswer(key, openId, null, text);
      }
    } else if (type === 'turn/end') {
      const reason = typeof event.data?.reason === 'string' ? event.data.reason : event.data?.reason?.kind;
      await this.#finishSessionSyncMirror(mirror, mirror.assistant.text, reason);
    }
  }

  #onHarnessEvent({ sessionId, event }) {
    if (this.#signal?.aborted
      || !sessionId
      || !event
      || typeof event !== 'object'
      || !validEventSeq(event.seq)) return;

    // 插话回执结算：必须在下面 session-sync 的早退之前——`user/message` 与
    // `turn/end` 都是结算依据，而那段早退只把 turn/end 放行。
    try {
      this.#steerReceipts.onSessionEvent(sessionId, event);
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] steer receipt event failed:', error?.message ?? String(error));
    }

    // 运行中会话区块：只有回合边界改变「运行中」数量——turn/start（开跑，含新建
    // 会话的第一个回合）与 turn/end（跑完）各投递一次刷新调度，tool/call、
    // assistant/message 等过程事件一律不取数。必须放在下面 session-sync 的早退
    // 之前：那段早退会把非 turn/end 事件直接丢掉，钩子放在后面就收不到开跑。
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      this.#scheduleRunningRefresh();
    }

    // Session-sync mirror: turns opened OUTSIDE the IM (DSH Web / CLI) are
    // rendered into the synced DM with the same #stepCards ladder as IM
    // turns. The mirror consumes EVERY event type (turn/start opens the
    // card, tool/call and assistant/message feed it, turn/end seals it);
    // IM-opened turns are skipped — they already own their card via the ask
    // callbacks. turn/end ALSO continues below for watch completions.
    if (this.#sessionSyncTargetsFor) {
      const imOwned = this.#isImTurn(sessionId);
      void this.#queueEventTask(sessionId, () => this.#feedSessionSyncTurn(sessionId, event, imOwned));
      if (event.type !== 'turn/end') return;
    }
    if (event.type !== 'turn/end') return;
    // Record before consulting state: /watch may still be resolving its target
    // or waiting for setWatch persistence and therefore have no visible entry.
    this.#recordObservedCompletion(sessionId, event);
    void this.#queueEventTask(sessionId, async () => {
      const keys = this.#state.keysWatching?.(sessionId) ?? [];
      const needsBaseline = keys.some((key) => (
        watchNeedsBaseline(this.#state.watchEntry?.(key, sessionId))
      ));
      const hasFailedDelivery = keys
        .some((key) => this.#failedWatchSeqs.has(`${key}\0${sessionId}`));
      if (needsBaseline || hasFailedDelivery) await this.#compensateSession(sessionId);
      await this.#deliverCompletion(sessionId, event);
      await this.#deferred.onEvent({ sessionId, event });
    });
  }

  async #deliverCompletion(sessionId, event, { keys: targetKeys = null } = {}) {
    if (this.#signal?.aborted || typeof this.#state?.keysWatching !== 'function') return;
    const reason = event?.data?.reason?.kind ?? event?.data?.reason ?? null;
    const keys = targetKeys ?? this.#state.keysWatching(sessionId);
    for (const key of keys) {
      if (this.#signal?.aborted) return;
      const entry = this.#state.watchEntry?.(key, sessionId);
      const deliveryKey = `${key}\0${sessionId}`;
      let failedSeq = this.#failedWatchSeqs.get(deliveryKey);
      if (validEventSeq(failedSeq)
        && validLastSeq(entry?.lastSeq)
        && entry.lastSeq >= failedSeq) {
        this.#failedWatchSeqs.delete(deliveryKey);
        failedSeq = undefined;
      }
      if (!entry?.chatId
        || watchNeedsBaseline(entry)
        || (validLastSeq(entry.lastSeq) && entry.lastSeq >= event.seq)
        || (validEventSeq(failedSeq) && event.seq > failedSeq)) continue;
      try {
        // Re-derive topic intent at delivery time: the push may outlive the
        // bounded in-memory anchor cache, but the conversation key still tells
        // us whether the completion belongs to a Feishu topic.
        this.#rememberTopicReply(entry.replyToMessageId ?? null, key);
        await this.#sendCard(
          entry.chatId,
          completionCard(sessionId, entry.title, reason),
          { key, replyTo: entry.replyToMessageId ?? null },
        );
        const current = this.#state.watchEntry?.(key, sessionId);
        if (!current
          || current.chatId !== entry.chatId
          || watchNeedsBaseline(current)
          || (validLastSeq(current.lastSeq) && current.lastSeq >= event.seq)) continue;
        await this.#state.setWatch(key, { ...current, lastSeq: event.seq });
        if (failedSeq === event.seq) this.#failedWatchSeqs.delete(deliveryKey);
      } catch (error) {
        this.#failedWatchSeqs.set(
          deliveryKey,
          validEventSeq(failedSeq) ? Math.min(failedSeq, event.seq) : event.seq,
        );
        this.#logger.warn?.('[dsh-feishu] completion push failed:', error.message);
      }
    }
  }

  async #compensateSession(sessionId) {
    if (this.#signal?.aborted || typeof this.#harness?.rpc !== 'function') return;
    try {
      const history = await this.#harness.rpc(
        'session.history',
        { sessionId, maxMessages: 20 },
        30_000,
        { signal: this.#signal },
      );
      const historicalEvents = orderedHistoryEvents(history);
      this.#pruneObservedCompletionEvents();
      const observed = this.#observedCompletionEvents.get(sessionId) ?? new Map();
      const eventsBySeq = new Map(historicalEvents.map((event) => [event.seq, event]));
      // The event mux can be ahead of the history projection. Retain a bounded,
      // minimal completion payload so a pre-persistence live frame is not lost.
      for (const [seq, record] of observed) {
        if (!eventsBySeq.has(seq)) eventsBySeq.set(seq, record.event);
      }
      const events = [...eventsBySeq.values()].sort((left, right) => left.seq - right.seq);
      const latestSeq = events.at(-1)?.seq ?? -1;
      const keys = typeof this.#state?.keysWatching === 'function'
        ? this.#state.keysWatching(sessionId)
        : [];

      // Establish independent baselines for every chat watching this Session.
      // New watches carry a durable wall-clock boundary; old persisted null
      // watches retain the legacy "baseline latest without replay" behavior.
      for (const key of keys) {
        const entry = this.#state.watchEntry?.(key, sessionId);
        if (!watchNeedsBaseline(entry)) continue;
        const watchStartedAt = watchBoundary(entry);
        const lowerBound = validLastSeq(entry.lastSeq) ? entry.lastSeq : -1;
        const firstKnownNew = watchStartedAt === null
          ? null
          : events.find((event) => {
            if (event.seq <= lowerBound) return false;
            const eventTime = Number.isSafeInteger(event.time) && event.time >= 0
              ? event.time
              : observed.get(event.seq)?.arrivalAt;
            return Number.isSafeInteger(eventTime) && eventTime >= watchStartedAt;
          });
        // Unknown events before the first event proven post-boundary are
        // conservatively part of the baseline. Sequence order proves all later
        // events are post-boundary. With no proof, replay nothing.
        const baselineSeq = firstKnownNew
          ? Math.max(lowerBound, firstKnownNew.seq - 1)
          : Math.max(lowerBound, latestSeq);
        const current = this.#state.watchEntry?.(key, sessionId);
        if (!current
          || current.chatId !== entry.chatId
          || current.lastSeq !== entry.lastSeq
          || watchBoundary(current) !== watchStartedAt) continue;
        const { watchStartedAt: _watchStartedAt, ...settled } = current;
        await this.#state.setWatch(key, { ...settled, lastSeq: baselineSeq });
      }

      for (const event of events) {
        if (event.type === 'turn/end') await this.#deliverCompletion(sessionId, event, { keys });
      }
    } catch (error) {
      if (!this.#signal?.aborted) {
        this.#logger.warn?.(`[dsh-feishu] watch compensation failed for ${sessionId}:`, error.message);
      }
    }
  }

  /** Replay recent turn completions missed while the mux was disconnected. */
  async #compensateMissedEvents() {
    const sessionIds = typeof this.#state?.watchedSessionIds === 'function'
      ? this.#state.watchedSessionIds()
      : [];
    if (this.#signal?.aborted) return;
    await Promise.allSettled(sessionIds.map((sessionId) => this.#scheduleCompensation(sessionId)));
  }

  #interactionAskOptions(event, key, files, images) {
    return {
      groupHistory: event.groupHistory,
      timeoutMs: this.#replyTimeoutMs,
      signal: this.#signal,
      control: { owner: this, key },
      onInteraction: (interaction) => this.#handleInteraction(interaction, {
        key,
        actor: senderOpenId(event),
        chatId: event.message.chat_id,
        requiresMention: event.message.chat_type !== 'p2p',
        replyToMessageId: event.message.message_id,
        // 回合提问的方向就是这条消息的会话类型（p2p/group），随提问卡路由
        // 持久化，按压时不必再从对话键前缀反推。
        conversationType: event.message.chat_type === 'p2p' ? 'direct' : 'group',
      }),
      onInteractionResolved: (resolution) => this.#handleInteractionResolved(resolution),
      files,
      images,
    };
  }

  async #sendAnswerText(chatId, answer, { deliveryId, presentation, replyTo = null }) {
    const providerMessageIds = [];
    for (const chunk of splitText(answer)) {
      this.#signal?.throwIfAborted();
      const messageId = await this.#send(chatId, chunk, { replyTo });
      if (messageId) providerMessageIds.push(messageId);
    }
    return createDeliveryReceipt({
      deliveryId,
      presentation,
      providerMessageIds,
    });
  }

  // 语音回复(渠道能力):同回合转写过语音消息的会话,在完整答案投递后追加
  // 音频回复。回合按会话 key 登记并消费——同群不同话题各自只消费自己的
  // 回合;登记随消息处理结束(finally)清除,命令类回复(菜单、会话列表等)
  // 与延迟交付不触发语音;此处失败只告警,不影响文字投递。
  async #maybeSendVoiceReply(key, chatId, answer, replyTo = null) {
    const voiceTurn = this.#voiceTurns.get(key);
    if (!voiceTurn) return;
    this.#voiceTurns.delete(key);
    try {
      await this.#sendVoiceAnswer(chatId, answer, voiceTurn.replyTo ?? replyTo);
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu-voice] 语音回复失败:', error?.message ?? String(error));
    }
  }

  // 文本 → qwen TTS → opus 上传 → 音频消息;优先回复原语音消息,
  // reply 不可用时明确降级为普通音频消息。
  async #sendVoiceAnswer(chatId, text, replyTo = null) {
    const opus = await this.#voice.synthesize(text);
    if (!opus) return null;
    const upload = await this.#client.im.v1.file.create({
      data: { file_type: 'opus', file_name: 'dsh-im-voice-reply.opus', file: opus },
    });
    const fileKey = upload?.file_key ?? upload?.data?.file_key;
    if (!fileKey) throw new Error('音频上传无 file_key');
    const content = JSON.stringify({ file_key: fileKey });
    if (replyTo) {
      try {
        const response = await this.#client.im.v1.message.reply({
          path: { message_id: replyTo },
          data: { msg_type: 'audio', content },
        });
        if (!response?.code || response.code === 0) return response?.data?.message_id ?? null;
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu-voice] 音频回复失败,改发普通消息:', error?.message ?? String(error));
      }
    }
    const response = await this.#client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'audio', content },
    });
    if (response?.code && response.code !== 0) {
      throw new Error(`Feishu audio send failed: ${response.msg || response.code}`);
    }
    return nonEmptyString(response?.data?.message_id);
  }

  async #deliverArtifacts(chatId, replyTo, artifacts = [], baseReceipt) {
    const delivery = await deliverOutboundArtifacts({
      artifacts,
      baseReceipt,
      deliveryId: baseReceipt?.deliveryId ?? artifacts[0]?.deliveryKey ?? replyTo,
      aggregatePresentation: baseReceipt ? 'feishu-text-and-files' : 'feishu-files',
      channelKey: 'feishu',
      signal: this.#signal,
      sendImage: typeof this.#channel?.sendImage === 'function'
        ? (file) => this.#channel.sendImage(chatId, file, {
            replyTo,
            signal: this.#signal,
            ...(this.#replyInThreadFor(replyTo)
              ? { replyInThread: true, onReplyThreadId: async (threadId) => this.#registerTopicReply(replyTo, chatId, threadId) }
              : {}),
          })
        : undefined,
      sendFile: typeof this.#channel?.sendFile === 'function'
        ? (file) => this.#channel.sendFile(chatId, file, {
            replyTo,
            signal: this.#signal,
            ...(this.#replyInThreadFor(replyTo)
              ? { replyInThread: true, onReplyThreadId: async (threadId) => this.#registerTopicReply(replyTo, chatId, threadId) }
              : {}),
          })
        : undefined,
      onFailure: (artifact, error) => setLastMessageFailure(this.#status, error, {
        userMessage: artifactFailureText(artifact?.fileName, error),
        reason: error?.code,
      }),
      sendFailureNotice: async (_artifact, _error, failure) => ({
        messageId: await this.#send(
          chatId,
          messageFailureText(failure),
        ),
      }),
      logger: this.#logger,
    });
    this.#status.artifactsSent = (this.#status.artifactsSent ?? 0)
      + delivery.artifactsSent;
    this.#status.artifactSendErrors = (this.#status.artifactSendErrors ?? 0)
      + delivery.artifactSendErrors;
    if (!delivery.receipt) {
      return {
        receipt: createDeliveryReceipt({
          deliveryId: replyTo,
          presentation: 'feishu-files',
        }),
        failureNoticeVisible: delivery.failureNoticeVisible,
        artifactSendErrors: delivery.artifactSendErrors,
      };
    }
    return {
      receipt: delivery.receipt,
      failureNoticeVisible: delivery.failureNoticeVisible,
      artifactSendErrors: delivery.artifactSendErrors,
    };
  }

  // ── Step push (分步直推) ──────────────────────────────────────────────────

  /** One-line intent summary built from a tool call's JSON arguments. */
  #stepIntentSummary(argumentsText) {
    if (typeof argumentsText !== 'string' || !argumentsText.trim()) return null;
    let source = null;
    try {
      const parsed = JSON.parse(argumentsText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const field of STEP_PUSH_INTENT_FIELDS) {
          const value = parsed[field];
          if (typeof value === 'string' && value.trim()) {
            source = value;
            break;
          }
          if (typeof value === 'number' && Number.isFinite(value)) {
            source = String(value);
            break;
          }
        }
      }
    } catch {
      source = argumentsText;
    }
    if (source === null) return null;
    return stepPushLine(source).slice(0, STEP_PUSH_SUMMARY_MAX_CHARS) || null;
  }

  /** Render one tool call as a rich-text post: headline + folded code block. */
  #formatStepToolPost(update) {
    const summary = this.#stepIntentSummary(update.arguments);
    const name = stepPushLine(update.name) || t('工具');
    const headline = `✅ ${name}${summary ? ` — ${summary}` : ''}`;
    const detail = typeof update.arguments === 'string' && update.arguments
      ? update.arguments.slice(0, STEP_PUSH_ARGUMENTS_MAX_CHARS)
      : '';
    const paragraphs = [[{ tag: 'text', text: headline }]];
    if (detail) {
      const language = /^\s*[[{]/.test(detail) ? 'JSON' : undefined;
      paragraphs.push(language
        ? [{ tag: 'code_block', language, text: detail }]
        : [{ tag: 'code_block', text: detail }]);
    }
    return {
      paragraphs,
      fallbackText: detail ? `${headline}\n▸ ${detail}` : headline,
    };
  }

  /**
   * Push one step message through the conversation's serial step queue: the
   * 250ms minimum interval guards Feishu's 5 QPS per-chat limit, and a turn
   * past the message cap stays silent (circuit breaker) while the final
   * answer still follows. Send failures are logged, never thrown — a flaky
   * step message must never break the turn.
   */
  async #sendStepMessage(chatId, key, paragraphs, fallbackText, replyToMessageId = null, { billable = true } = {}) {
    const state = this.#stepPushSendState.get(key)
      ?? { lastSentAt: 0, count: 0, breakerLogged: false };
    this.#stepPushSendState.set(key, state);
    // 真实事件到达：先撤回思考中心跳再推真实消息。
    // pendingRecallIds 是唯一撤回清单（live 心跳创建时即入队），避免同一 id 双撤回；
    // 撤回失败的 id 留在队列里待下个边界重试，不能在这里无条件清空。
    await this.#recallPendingHeartbeats(state);
    if (billable && state.count >= STEP_PUSH_MAX_MESSAGES_PER_TURN) {
      if (!state.breakerLogged) {
        state.breakerLogged = true;
        this.#logger.warn?.(
          `[dsh-feishu] step push hit ${STEP_PUSH_MAX_MESSAGES_PER_TURN} messages for this turn; staying silent until it ends`,
        );
      }
      // 熔断静默期内同样刷新 silenceSince：用户仍在活动，静默窗口重新计时，
      // 避免看门狗在每个被拦截的事件后重建/撤回心跳。activitySeq 单调递增，
      // 供心跳创建返回后识别「创建在途期间出现了真实活动」（同毫秒事件也能识别）。
      state.silenceSince = this.#stepPushClock.now();
      state.activitySeq = (state.activitySeq ?? 0) + 1;
      return;
    }
    this.#signal?.throwIfAborted();
    const wait = state.lastSentAt + STEP_PUSH_MIN_INTERVAL_MS - this.#stepPushClock.now();
    if (wait > 0) await this.#stepPushClock.delay(wait);
    // /stop or shutdown during the wait window must not let the queued
    // message land after the teardown has begun.
    this.#signal?.throwIfAborted();
    state.lastSentAt = this.#stepPushClock.now();
    state.silenceSince = state.lastSentAt;
    state.activitySeq = (state.activitySeq ?? 0) + 1;
    if (billable) state.count += 1;
    this.#status.streamUpdates = (this.#status.streamUpdates ?? 0) + 1;
    await this.#sendStepPost(chatId, replyToMessageId, paragraphs, fallbackText);
  }

  // ── Streaming step card (流式过程卡片) ─────────────────────────────────────

  /** Ensure the per-turn card state exists without scheduling a render. */
  #ensureStepCard(key, chatId, replyToMessageId) {
    let card = this.#stepCards.get(key);
    if (!card) {
      card = {
        key,
        blocks: [],
        messageId: null,
        chatId,
        replyToMessageId,
        broken: false,
        lastRenderAt: 0,
        renderQueued: false,
        renderChain: null,
        chunkCount: 1,
        cardIds: [],
        activeCardStart: 0,
        renderedCardContents: new Map(),
        answerStart: null,
        answerEnd: null,
        // Resolved once per turn: the effective workspace name the card header
        // prefixes (undefined = not resolved yet, null = unresolvable).
        workspaceTitle: undefined,
        // Resolved once per turn: the dsh session id rendered as the top body
        // line of the card. Same caliber as workspaceTitle above:
        // undefined = not resolved yet, null = resolution attempted and failed
        // (a later render retries).
        sessionId: undefined,
        // Answer-integrity tracking: the version bumps every time the draft
        // is rewritten in memory; `renderedAnswerVersion` records the version
        // covered by the last SUCCESSFUL render. The seal may only skip the
        // post fallback when both match (the final answer is provably
        // visible on a delivered card).
        answerVersion: 0,
        renderedAnswerVersion: 0,
        // Interactive footer of the running card, owned by card presses:
        // promptInputOpen swaps the stop/prompt button pair for the prompt
        // input form and survives every content re-render until submit,
        // cancel or the turn's seal; stopRequested gives the stop button its
        // one-press semantics (repeat presses answer with an explicit notice).
        promptInputOpen: false,
        stopRequested: false,
      };
      this.#stepCards.set(key, card);
    }
    return card;
  }

  /**
   * Append one process block to the turn's live streaming card: the first
   * block of a turn opens a card in the request topic, later blocks re-render
   * the same message via im.v1.message.patch. Consecutive tool lines merge
   * into one collapsible panel. Renders are coalesced behind
   * STEP_STREAM_PATCH_MIN_INTERVAL_MS; failures permanently downgrade the
   * turn (card.broken) — the final answer still delivers through the normal
   * ladder, and a flaky card never breaks the ask.
   */
  async #appendStepCardUpdate(key, chatId, replyToMessageId, block, { billable = true } = {}) {
    const card = this.#ensureStepCard(key, chatId, replyToMessageId);
    if (card.broken) return;
    const last = card.blocks[card.blocks.length - 1];
    if ((block.kind === 'tools' || block.kind === 'notes') && last?.kind === block.kind) {
      for (const line of block.lines) this.#pushPanelLine(last, line);
    } else {
      card.blocks.push(block);
    }
    if (billable) {
      this.#status.streamUpdates = (this.#status.streamUpdates ?? 0) + 1;
    }
    this.#queueStepCardRender(key, chatId);
  }

  /** Append one line to a foldable panel, shedding oldest lines past budget. */
  #pushPanelLine(block, line) {
    if (!Array.isArray(block.lines)) block.lines = [];
    block.omitted = Number(block.omitted) || 0;
    let size = Buffer.byteLength(block.lines.join('\n'), 'utf8');
    const incoming = Buffer.byteLength(line, 'utf8');
    while (block.lines.length > 0 && size + incoming > STEP_STREAM_PANEL_MAX_BYTES) {
      const removed = block.lines.shift();
      block.omitted += 1;
      size -= Buffer.byteLength(`${removed}\n`, 'utf8');
    }
    block.lines.push(line);
  }

  /**
   * Stream one finalized assistant step into the card as the live answer
   * draft: the newest step rewrites the draft blocks, so the answer grows in
   * place like ZCode's streaming card. Long answers are pre-chunked at
   * paragraph bounds so the block splitter can always spill them across
   * sealed cards. When a later tool call proves the draft interim,
   * #morphStepCardAnswerToNote folds it into the thinking panel.
   */
  #streamStepCardAnswer(key, chatId, replyToMessageId, text) {
    const card = this.#ensureStepCard(key, chatId, replyToMessageId);
    if (card.broken) return;
    const body = String(text ?? '');
    if (!body.trim()) return;
    this.#writeStepCardAnswer(card, body);
    this.#queueStepCardRender(key, chatId);
  }

  /** Replace the draft interval with `text` chunked into splitter-safe blocks. */
  #writeStepCardAnswer(card, text) {
    // JSON can expand one UTF-16 unit to six bytes (for example a control
    // character). Leave room for the element wrapper, and let the existing
    // Markdown splitter reopen fences in each independently rendered block.
    const chunks = Buffer.byteLength(JSON.stringify(text), 'utf8') + 128 <= STEP_STREAM_ANSWER_CHUNK_MAX_BYTES
      ? [text]
      : chunkMarkdownText(text, Math.floor((STEP_STREAM_ANSWER_CHUNK_MAX_BYTES - 128) / 6));
    const blocks = chunks
      .map((chunk) => ({ kind: 'message', text: chunk }));
    if (card.answerStart !== null) {
      card.blocks.splice(card.answerStart, card.answerEnd - card.answerStart + 1, ...blocks);
    } else {
      card.blocks.push(...blocks);
    }
    card.answerStart = card.blocks.length - blocks.length;
    card.answerEnd = card.blocks.length - 1;
    // The in-memory draft changed; nothing rendered so far can prove the new
    // answer is visible. The next successful render re-aligns the versions.
    card.answerVersion = (card.answerVersion ?? 0) + 1;
  }

  /** Convert the live answer draft into a folded thinking note in place. */
  #morphStepCardAnswerToNote(key, text) {
    const card = this.#stepCards.get(key);
    if (!card || card.broken) return;
    const body = String(text ?? '');
    if (!body.trim()) return;
    if (card.answerStart !== null) {
      card.blocks.splice(card.answerStart, card.answerEnd - card.answerStart + 1);
      card.answerStart = null;
      card.answerEnd = null;
    }
    const excerpt = body.length > STEP_STREAM_NOTE_MAX_CHARS
      ? `${body.slice(0, STEP_STREAM_NOTE_MAX_CHARS)}…`
      : body;
    const last = card.blocks[card.blocks.length - 1];
    if (last?.kind === 'notes') {
      this.#pushPanelLine(last, excerpt);
    } else {
      card.blocks.push({ kind: 'notes', lines: [excerpt], omitted: 0 });
    }
    this.#queueStepCardRender(key, card.chatId);
  }

  #queueStepCardRender(key, chatId) {
    const card = this.#stepCards.get(key);
    if (!card || card.broken || card.renderQueued) return;
    card.renderQueued = true;
    // The coalescing delay lives inside the serial chain, so a finish that
    // awaits the chain can never race a pending first render.
    const wait = Math.max(
      0,
      card.lastRenderAt + STEP_STREAM_PATCH_MIN_INTERVAL_MS - this.#stepPushClock.now(),
    );
    const previous = card.renderChain ?? Promise.resolve();
    card.renderChain = previous
      .catch(() => {})
      .then(() => this.#stepPushClock.delay(wait))
      .then(() => this.#renderStepCardNow(chatId, card))
      .finally(() => {
        card.renderQueued = false;
      });
  }

  /**
   * Persist the mirror state for a session-sync card after a successful
   * render. Plain IM cards (no sessionSyncSessionId) are never recorded —
   * their lifecycle is owned by the ask path, not the mirror recovery.
   * lastContent keeps stepStreamCard's raw JSON string (single-encoded).
   */
  async #persistMirrorState(card, liveBlocks, status, stepCardPanels, controls = null, sessionId) {
    const mirrorSessionId = card.sessionSyncSessionId;
    if (!mirrorSessionId || typeof this.#state.setMirror !== 'function') return;
    await this.#state.setMirror(card.sessionSyncKey, {
      sessionId: mirrorSessionId, turn: card.sessionSyncTurn, targetId: card.sessionSyncTargetId,
      chatId: card.chatId,
      cardIds: [...card.cardIds],
      claimedAt: Date.now(),
      // lastContent must stay byte-identical to what #syncStepCardChunks actually
      // rendered for the live chunk (same sessionId included), or mirror recovery
      // would patch a stale shape (Issue-326 lesson).
      lastContent: stepStreamCard(liveBlocks, { status, stepCardPanels, workspaceTitle: card.workspaceTitle ?? undefined, controls, sessionId }),
      blocks: structuredClone(card.blocks), answerStart: card.answerStart, answerEnd: card.answerEnd,
      lastSeq: this.#sessionSyncTurns.get(card.sessionSyncKey)?.lastSeq ?? -1,
      pendingStep: this.#sessionSyncTurns.get(card.sessionSyncKey)?.pendingStep ?? null,
    });
  }

  /** Sync only this interaction's cards; earlier interactions remain sealed. */
  async #syncStepCardChunks(card, chunks, status, stepCardPanels, controls = null, sessionId) {
    const answerVersion = card.answerVersion ?? 0;
    const activeIds = card.cardIds.slice(card.activeCardStart);
    const groups = chunks.length ? [...chunks] : [[]];
    // Retain the last message as the live card when a rewritten answer shrinks.
    // Clear stale prefixes without introducing a separate deletion/retry path.
    while (groups.length < activeIds.length) {
      groups.unshift([{ kind: 'message', text: t('内容已合并至后续消息。') }]);
    }
    // Serialize before the first await: a concurrent draft must not change the
    // payload halfway through this render or be marked as already delivered.
    // Only the live (last) chunk carries the interactive footer; sealed spill
    // chunks stay inert so their history never grows buttons.
    const contents = groups.map((blocks, index) => stepStreamCard(blocks, {
      status: index === groups.length - 1 ? status : 'sealed',
      stepCardPanels,
      workspaceTitle: card.workspaceTitle ?? undefined,
      controls: index === groups.length - 1 ? controls : null,
      sessionId,
    }));
    for (let index = 0; index < contents.length; index += 1) {
      let id = activeIds[index];
      const content = contents[index];
      if (id) {
        if (card.renderedCardContents.get(id) !== content) {
          await this.#patchStepCard(id, content);
        }
      } else {
        // Register the conversation key for the live card only, so the button
        // callbacks can locate the session; sealed spill chunks get no route.
        const isLiveChunk = index === contents.length - 1;
        const routed = isLiveChunk && status === 'running' && !card.deliveryViaOpenId
          ? { key: card.key }
          : {};
        id = await this.#sendCard(card.chatId, content, card.deliveryViaOpenId
          ? { receiveIdType: 'open_id', ...routed }
          : { replyTo: card.replyToMessageId, ...routed });
        card.cardIds.push(id);
        activeIds.push(id);
      }
      card.renderedCardContents.set(id, content);
    }
    card.messageId = activeIds.at(-1);
    card.chunkCount = activeIds.length;
    card.renderedAnswerVersion = answerVersion;
  }

  /**
   * The conversation's effective workspace name for a step card header: the
   * registered workspace title when the entry has one, otherwise the path's
   * last segment. Null when neither the workspace nor its name resolves.
   */
  async #stepCardWorkspaceTitle(key) {
    const { current, titles } = await workspacePathSnapshot(this.#harness, {
      signal: this.#cardDataSignal(), includeTitles: true, conversationKey: key,
    });
    if (!current) return null;
    const title = titles?.[current];
    return typeof title === 'string' && title.trim() ? title.trim() : basename(current);
  }

  /**
   * The interactive footer of the live running card, snapshotted once per
   * render: the actual render, the byte-budget split and the session-sync
   * mirror must all see the same shape even if a press flips the form while
   * this render's sends are still in flight (Issue-326 lesson).
   * Session-sync mirror cards are omitted: their keys are mirror-scoped, not
   * conversation keys, so /stop-style control has no session to bind to.
   */
  #stepCardControls(card) {
    if (card.deliveryViaOpenId) return null;
    return { kind: card.promptInputOpen === true ? 'prompt' : 'actions' };
  }

  async #renderStepCardNow(chatId, card) {
    if (card.broken) return;
    if (card.workspaceTitle === undefined) {
      // One workspace lookup per turn, inside the render chain: a failure only
      // drops the name prefix, never the card itself.
      card.workspaceTitle = await this.#stepCardWorkspaceTitle(card.key).catch(() => null);
    }
    if (card.sessionId === undefined || card.sessionId === null) card.sessionId = card.sessionSyncSessionId ?? this.#state.sessionFor?.(card.key) ?? null;
    // 会话同步卡直接用 sessionSyncSessionId；普通 IM 卡用会话绑定表 sessionFor(card.key)；
    // 解析不到保持 null，下次渲染重试（口径同 workspaceTitle：undefined=未解析，null=解析不到）。
    const stepCardPanels = this.#stepCardPanels;
    const controls = this.#stepCardControls(card);
    const chunks = splitStepStreamCardBlocks(card.blocks, undefined, undefined, stepCardPanels, controls, card.sessionId ?? undefined);
    if (!chunks.length && card.messageId === null) return;
    const live = chunks[chunks.length - 1] ?? [];
    try {
      await this.#syncStepCardChunks(card, chunks, 'running', stepCardPanels, controls, card.sessionId ?? undefined);
      await this.#persistMirrorState(card, live, 'running', stepCardPanels, controls, card.sessionId ?? undefined);
      card.lastRenderAt = this.#stepPushClock.now();
    } catch (error) {
      card.broken = true;
      card.lastError = error;
      this.#logger.warn?.(
        '[dsh-feishu] step streaming card render failed; the turn continues without it:',
        mirrorErrorText(error),
      );
      if (card.deliveryViaOpenId) {
        this.#logger.warn?.('[dsh-feishu] session-sync mirror card render failed:',
          mirrorErrorText(error),
          { sessionId: card.sessionSyncSessionId, turn: card.sessionSyncTurn });
      }
    }
  }

  /**
   * Seal the turn's card with a terminal status and the final answer. The
   * streamed answer draft is rewritten in place with the delivery text; when
   * no draft exists the answer is appended. Returns `{ ok, cardIds }` when
   * the answer is visible, `{ ok: false, error }` on failure, or null when
   * no card exists. Callers fall back unless ok is true. Safe to call twice.
   */
  async #finishStepCard(key, { stopped = false, aborted = false, answerText = null } = {}) {
    const card = this.#stepCards.get(key);
    this.#stepCards.delete(key);
    if (!card) return null;
    try {
      await card.renderChain?.catch?.(() => {});
    } catch { /* the seal below decides what the user sees */ }
    if (card.broken) return { ok: false, error: card.lastError };
    // A3：三态封存——stopped=已停止（用户主动）、aborted=已中止（失败）、
    // completed=已完成；词汇与 completionCard 一致。
    const status = stopped ? 'stopped' : aborted ? 'aborted' : 'completed';
    const body = typeof answerText === 'string' ? answerText : '';
    // Whether the answer was already visible from a streamed draft render —
    // decided BEFORE the seal writes the final text.
    const streamedDraft = card.answerStart !== null;
    if (body.trim()) {
      this.#writeStepCardAnswer(card, body);
    }
    const stepCardPanels = this.#stepCardPanels;
    // 封存卡（完成/停止/中止）也要带会话行：渲染链已等完，通常早已解析；
    // 从未成功渲染过的卡在这里兜底解析一次（口径同 #renderStepCardNow）。
    if (card.sessionId === undefined || card.sessionId === null) card.sessionId = card.sessionSyncSessionId ?? this.#state.sessionFor?.(card.key) ?? null;
    const chunks = splitStepStreamCardBlocks(card.blocks, undefined, undefined, stepCardPanels, undefined, card.sessionId ?? undefined);
    try {
      if (card.workspaceTitle === undefined) {
        card.workspaceTitle = await this.#stepCardWorkspaceTitle(key).catch(() => null);
      }
      await this.#syncStepCardChunks(card, chunks, status, stepCardPanels, undefined, card.sessionId ?? undefined);
      return { ok: true, cardIds: card.cardIds };
    } catch (error) {
      // Only trust the streamed draft when the LAST SUCCESSFUL render actually
      // covered the current answer version. A draft sitting in memory while
      // its render failed (or never ran) does not prove the answer is visible.
      const answerVisible = card.messageId !== null
        && body.trim()
        && (card.renderedAnswerVersion ?? 0) === (card.answerVersion ?? 0)
        && streamedDraft;
      if (answerVisible) {
        this.#logger.warn?.(
          '[dsh-feishu] step streaming card seal failed; the delivered answer stays visible:',
          error?.message ?? String(error),
        );
        return { ok: true, cardIds: card.cardIds };
      }
      this.#logger.warn?.(
        '[dsh-feishu] step streaming card finish failed:',
        mirrorErrorText(error),
        { sessionId: card.sessionSyncSessionId, turn: card.sessionSyncTurn },
      );
      return { ok: false, error };
    }
  }

  #stepCardToolBlock(update) {
    const summary = this.#stepIntentSummary(update.arguments);
    const name = stepPushLine(update.name) || t('工具');
    return { kind: 'tools', lines: [`✅ ${name}${summary ? ` — ${summary}` : ''}`], omitted: 0 };
  }

  /** Flag the in-flight streaming-card turn as user-stopped (seals 已停止). */
  #markStepStopRequested(key) {
    const flag = this.#stepStopFlags.get(key);
    if (flag) flag.requested = true;
  }

  /**
   * Freeze the live process card before an approval/question card renders;
   * later steps stream into a fresh card below the interaction (mirrors the
   * main streaming path's rotate). A failed seal never blocks the
   * interaction — the old card keeps its last rendered state.
   */
  async #rotateStepCard(key) {
    const card = this.#stepCards.get(key);
    if (!card || card.broken) return;
    await card.renderChain?.catch?.(() => {});
    if (card.broken) return;
    if (card.messageId === null) return;
    try {
      const stepCardPanels = this.#stepCardPanels;
      // 溢出封存卡同样要能识别归属：解析口径同 #renderStepCardNow。
      if (card.sessionId === undefined || card.sessionId === null) card.sessionId = card.sessionSyncSessionId ?? this.#state.sessionFor?.(card.key) ?? null;
      const chunks = splitStepStreamCardBlocks(card.blocks, undefined, undefined, stepCardPanels, undefined, card.sessionId ?? undefined);
      await this.#syncStepCardChunks(card, chunks, 'sealed', stepCardPanels, undefined, card.sessionId ?? undefined);
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-feishu] step streaming card rotate seal failed:',
        error?.message ?? String(error),
      );
    }
    // Restart the stream on a fresh card below the interaction message.
    card.activeCardStart = card.cardIds.length;
    card.renderedCardContents.clear();
    card.blocks = [];
    card.messageId = null;
    card.chunkCount = 1;
    card.answerStart = null;
    card.answerEnd = null;
    // The prompt form belonged to the sealed card; the fresh card opens with
    // the button pair again.
    card.promptInputOpen = false;
    card.lastRenderAt = 0;
  }

  async #patchStepCard(messageId, cardJson) {
    const response = await this.#cardRequest('step card patch', () => this.#client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: cardJson },
    }));
    if (response?.code && response.code !== 0) {
      const error = new Error(`Feishu step card patch failed: ${response.msg || response.code}`);
      error.code = response.code;
      error.feishuCode = response.code;
      throw error;
    }
  }

  /**
   * Rich-text (post) delivery for step messages. Degradation ladder:
   * post（限流重试 ×2）→ 同话题纯文本回复 → 主界面纯文本。Returns
   * `{ ok, messageId?, error? }` — callers decide whether a failure is
   * tolerable (process notes: log and continue) or fatal (final answer:
   * surface it).
   */
  async #sendStepPost(chatId, replyToMessageId, paragraphs, fallbackText) {
    const content = JSON.stringify({ zh_cn: { content: paragraphs } });
    if (!replyToMessageId) {
      const sentId = await this.#send(chatId, fallbackText);
      return { ok: true, messageId: typeof sentId === 'string' ? sentId : null };
    }
    const replyInThread = this.#replyInThreadFor(replyToMessageId);
    let lastError = null;
    // 1) 富文本 post；限流/瞬时失败重试两次（结构化 code 感知）。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await this.#replyStepMessage(
          chatId, replyToMessageId, 'post', content, replyInThread,
        );
        return {
          ok: true,
          messageId: nonEmptyString(response?.data?.message_id) ?? null,
        };
      } catch (error) {
        lastError = error;
        if (attempt < 2 && this.#isRetriableSendError(error)) {
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
          continue;
        }
        break;
      }
    }
    // 2) 明确降级：仅富文本格式被拒时，话题内纯文本回复仍然可用——
    //    优先留在话题内，而不是直接漏到主界面。
    try {
      const response = await this.#replyStepMessage(
        chatId, replyToMessageId, 'text', JSON.stringify({ text: fallbackText }), replyInThread,
      );
      return {
        ok: true,
        messageId: nonEmptyString(response?.data?.message_id) ?? null,
      };
    } catch (error) {
      lastError = lastError ?? error;
    }
    // 3) 最后兜底：主界面纯文本。
    this.#logger.warn?.(
      '[dsh-feishu] step push post failed; falling back to main chat text:',
      lastError?.message ?? String(lastError),
    );
    try {
      const sentId = await this.#send(chatId, fallbackText);
      return { ok: true, messageId: typeof sentId === 'string' ? sentId : null };
    } catch (fallbackError) {
      this.#logger.warn?.(
        '[dsh-feishu] step push send failed:',
        fallbackError?.message ?? String(fallbackError),
      );
      return { ok: false, error: lastError ?? fallbackError };
    }
  }

  /** Reply with one msg_type; throws errors carrying the structured Feishu code. */
  async #replyStepMessage(chatId, messageId, msgType, contentString, replyInThread) {
    const response = await this.#client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: msgType,
        content: contentString,
        ...(replyInThread ? { reply_in_thread: true } : {}),
      },
    });
    if (response?.code && response.code !== 0) {
      const error = new Error(`Feishu reply failed: ${response.msg || response.code}`);
      // Preserve the structured code: rate-limit detection must not depend on
      // the human-readable message surviving.
      error.code = response.code;
      error.feishuCode = response.code;
      throw error;
    }
    // 与其他回复路径同一条登记逻辑：响应通常带 thread_id，没带就回读被回复的消息
    // （#registerTopicReply → #ensureTopicRegistered）。逐步消息以前只认响应，
    // 于是话题开出来了却没登记，话题内的追问会从托管键掉回聊天自己的会话。
    // 两个分支都以「该消息仍是待开话题的候选根」为前提，不是候选就是空操作。
    await this.#registerTopicReply(messageId, chatId, response?.data?.thread_id);
    return response;
  }

  /** Rate-limit / transient send errors are worth one more attempt. */
  #isRetriableSendError(error) {
    const structured = [error?.code, error?.feishuCode, error?.response?.data?.code]
      .map((value) => String(value ?? ''));
    return structured.some((code) => code === '230020' || code === '230006')
      || /230020|230006/.test(error?.message ?? '');
  }

  #formatElapsed(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
  }

  /**
   * 撤回待撤回心跳清单：撤回成功（recallMessage 返回 true）的 id 移出队列；
   * 失败的保留，待下个真实事件/回合结束边界重试，单条最多尝试
   * STEP_PUSH_HEARTBEAT_RECALL_ATTEMPTS 次后放弃并告警（消息可能已被手动
   * 删除或接口持续受限，避免队列无限增长）。live 心跳撤回失败且仍在队列时
   * 保留 heartbeatMessageId：消息仍在会话里，看门狗继续原地刷新同一条，
   * 而不是另建一条造成重复。
   */
  async #recallPendingHeartbeats(state) {
    const remaining = [];
    for (const entry of state.pendingRecallIds ?? []) {
      let recalled = false;
      try {
        recalled = (await this.#channel?.recallMessage?.(entry.id)) === true;
      } catch (error) {
        this.#logger.warn?.('[dsh-feishu] heartbeat recall failed:', error?.message ?? String(error));
      }
      if (recalled) continue;
      const attempts = (entry.attempts ?? 0) + 1;
      if (attempts >= STEP_PUSH_HEARTBEAT_RECALL_ATTEMPTS) {
        this.#logger.warn?.(`[dsh-feishu] heartbeat recall gave up after ${attempts} attempts: ${entry.id}`);
        continue;
      }
      remaining.push({ id: entry.id, attempts });
    }
    state.pendingRecallIds = remaining;
    const liveId = state.heartbeatMessageId;
    if (liveId && !remaining.some((entry) => entry.id === liveId)) state.heartbeatMessageId = null;
  }

  /**
   * 撤回一条刚创建、但创建返回时已过时（回合已结束或创建在途期间出现了
   * 真实活动）的心跳：成功即丢弃；失败则按失败保留策略入队，待下个边界重试。
   */
  async #recallLateHeartbeat(state, messageId) {
    let recalled = false;
    try {
      recalled = (await this.#channel?.recallMessage?.(messageId)) === true;
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] late heartbeat recall failed:', error?.message ?? String(error));
    }
    if (recalled) return;
    state.pendingRecallIds = [...(state.pendingRecallIds ?? []), { id: messageId, attempts: 1 }];
  }

  /**
   * 思考中状态看门狗：直推回合内静默满阈值时推送/原地刷新一条「⏳ 正在思考中…」
   * 心跳 post；真实事件或回合结束时撤回。轮询检查可注入 stepPushClock（测试
   * 手动推进时钟），生命周期归属当前回合（stop 后循环退出）。
   */
  #startThinkingStatusWatchdog(key, chatId, replyToMessageId) {
    const state = this.#stepPushSendState.get(key);
    if (!state) return { stop: async () => {} };
    state.heartbeatStopped = false;
    state.heartbeatMessageId = null;
    state.heartbeatNextAttemptAt = 0;
    const watchdog = { stopped: false };
    void (async () => {
      try {
        // 轮询式看门狗：每 10ms 检查一次（真实时间），静默判定读取可注入
        // 时钟——生产随真实时间自然触发；测试手动推进时钟即可确定性验证。
        while (!watchdog.stopped && !this.#signal?.aborted && !state.heartbeatStopped) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (watchdog.stopped || this.#signal?.aborted || state.heartbeatStopped) return;
          const now = this.#stepPushClock.now();
          // 静默基线 = silenceSince（回合开始播种，每次真实推送刷新）。
          const silentFor = now - (state.silenceSince ?? state.turnStartedAt ?? now);
          if (state.heartbeatMessageId) {
            if (now - (state.heartbeatUpdatedAt ?? 0) < STEP_PUSH_HEARTBEAT_REFRESH_MS) continue;
            const elapsed = this.#formatElapsed(now - (state.heartbeatShownAt ?? state.heartbeatUpdatedAt));
            state.heartbeatUpdatedAt = this.#stepPushClock.now();
            state.heartbeatUpdates = (state.heartbeatUpdates ?? 0) + 1;
            if (state.heartbeatUpdates > STEP_PUSH_HEARTBEAT_MAX_UPDATES) {
              state.heartbeatStopped = true;
              continue;
            }
            try {
              const response = await this.#client.im.v1.message.update({
                path: { message_id: state.heartbeatMessageId },
                data: {
                  msg_type: 'post',
                  content: JSON.stringify({
                    zh_cn: { content: [[{ tag: 'text', text: t('⏳ 正在思考中…（已运行 {elapsed}）', { elapsed }) }]] },
                  }),
                },
              });
              if (response?.code && response.code !== 0) {
                this.#logger.warn?.('[dsh-feishu] heartbeat update failed:', response.msg || response.code);
              }
            } catch (error) {
              // 更新失败：保留心跳（消息仍在会话中），留待真实事件/回合结束撤回。
              this.#logger.warn?.('[dsh-feishu] heartbeat update failed:', error.message);
            }
            continue;
          }
          if (now < (state.heartbeatNextAttemptAt ?? 0)) continue;
          if (silentFor < STEP_PUSH_HEARTBEAT_AFTER_MS) continue;
          // 记录发起创建时的活动序号：创建请求在途期间若出现真实活动
          // （真实推送或熔断分支都会推进 activitySeq），这条心跳返回时
          // 已过时，必须立即撤回而不是登记为当前状态。
          const activitySeqAtDispatch = state.activitySeq ?? 0;
          const shownAt = now;
          const result = await this.#sendStepPost(
            chatId, replyToMessageId,
            [[{ tag: 'text', text: t('⏳ 正在思考中…（已运行 {elapsed}）', { elapsed: this.#formatElapsed(0) }) }]],
            t('⏳ 正在思考中…'),
          );
          if (watchdog.stopped || this.#signal?.aborted) {
            // 创建期间回合已结束：立即撤回刚发出的心跳，避免残留。
            if (result.ok && result.messageId) await this.#recallLateHeartbeat(state, result.messageId);
            return;
          }
          if ((state.activitySeq ?? 0) !== activitySeqAtDispatch) {
            // 创建期间出现真实活动：这条「正在思考中」会排在真实步骤之后，
            // 立即撤回且不登记（不进入原地刷新，也不作为 live 心跳）。
            if (result.ok && result.messageId) await this.#recallLateHeartbeat(state, result.messageId);
            continue;
          }
          if (result.ok) {
            state.heartbeatMessageId = result.messageId ?? null;
            state.pendingRecallIds = [...(state.pendingRecallIds ?? []), { id: result.messageId, attempts: 0 }];
            state.heartbeatShownAt = shownAt;
            state.heartbeatUpdatedAt = shownAt;
          } else {
            // 发送失败：退避后再试，避免每个轮询都重试造成堆积。
            state.heartbeatNextAttemptAt = now + 5_000;
          }
        }
      } catch (error) {
        if (!this.#signal?.aborted) {
          this.#logger.warn?.('[dsh-feishu] thinking status watchdog failed:', error.message);
        }
      }
    })();
    return {
      stop: async () => {
        watchdog.stopped = true;
        // 回合结束撤回：失败项保留在队列里（跨回合携带），待下个边界重试。
        await this.#recallPendingHeartbeats(state);
      },
    };
  }

  async #preparePrompt(event, key, message) {
    const snapshot = this.#acceptedMessageIds.get(event.message.message_id);
    const originalFiles = Array.isArray(message.files) ? [...message.files] : [];
    const build = async (input) => {
      const rich = hasInboundImages(input) || hasReplyReference(input);
      const original = rich
        ? await promptContentForInboundMessage(input, {
          signal: this.#signal,
          deferImages: true,
          originalFiles,
        })
        : input.content;
      const enhanced = enhanceContextContent(original, snapshot, () => ({
        channel: 'feishu',
        senderId: senderOpenId(event),
        chatId: event.message.chat_id,
        threadId: event.message.thread_id,
      }));
      return {
        content: rich || enhanced !== original ? enhanced : undefined,
        contextEnhanced: enhanced !== original,
        sourceGuidance: snapshot?.config?.guidance,
      };
    };
    const rootId = nonEmptyString(event.message.root_id);
    const topicAnchor = event.message.chat_type === 'group'
      && nonEmptyString(event.message.thread_id)
      && rootId && message.replyTo?.messageId === rootId
      // A reference-only message must not become an empty prompt.
      && (nonEmptyString(message.content) || hasInboundImages(message) || hasInboundFiles(message));
    if (!topicAnchor) return build(message);

    // Keep the temporary topic-root copy connected to the final request's
    // attachment array. Reply resolution may append lazy files to it.
    const withoutAnchor = {
      ...message,
      files: Array.isArray(message.files) ? message.files : (message.files = []),
    };
    delete withoutAnchor.replyTo;
    const base = await build(withoutAnchor);
    let preparedSessionId;
    let anchorLoaded = false;
    return {
      ...base,
      prepareContent: async ({ sessionId }) => {
        preparedSessionId = sessionId;
        anchorLoaded = false;
        const previous = this.#topicAnchors.get(key);
        if (previous?.sessionId === sessionId && previous.rootMessageId === rootId) {
          return base.content ?? message.content;
        }
        const prepared = await build({
          ...message,
          files: message.files,
          replyTo: {
            ...message.replyTo,
            load: async (options) => {
              const reference = await message.replyTo.load(options);
              anchorLoaded = !reference?.unavailableReason && Boolean(
                nonEmptyString(reference?.content) || reference?.attachments?.length,
              );
              return reference;
            },
          },
        });
        return prepared.content;
      },
      onAskComplete: (sessionId) => {
        if (!anchorLoaded || sessionId !== preparedSessionId) return;
        if (!this.#topicAnchors.has(key) && this.#topicAnchors.size >= MAX_TOPIC_ANCHORS) {
          this.#topicAnchors.delete(this.#topicAnchors.keys().next().value);
        }
        this.#topicAnchors.set(key, { sessionId, rootMessageId: rootId });
      },
    };
  }

  /**
   * 分步直推：`#answerWithStream` 流式分支在开关开启时的完整替代路径。
   * 过程（工具调用、助手中间说明）与最终答案均以富文本 post 逐条直推
   * （工具参数折叠为代码块）；post 失败走既有纯文本降级。
   */
  async #answerWithStepPush(event, key, message, { onAskComplete } = {}) {
    this.#beginImTurn(key);
    const chatId = event.message.chat_id;
    const messageId = event.message.message_id;
    const text = message.content;
    let askCompleted = false;
    const markAskComplete = (sessionId) => {
      if (askCompleted) return;
      askCompleted = true;
      prompt.onAskComplete?.(sessionId);
      this.#endImTurn(key);
      onAskComplete?.();
    };
    // 与流式分支一致的提示内容构造：图片与回复引用展开为富提示内容，已接受
    // 的上下文增强按原样重放。直推分流发生在 `#answerWithStream` 构造之前，
    // 这里就是本回合唯一一次构造（无重复的 prompt 往返）。
    const prompt = await this.#preparePrompt(event, key, message);
    const { content, contextEnhanced } = prompt;
    // Every turn reopens the per-conversation circuit breaker.
    const priorState = this.#stepPushSendState.get(key);
    if (this.#stepPushSendState.size >= MAX_STEP_PUSH_SEND_STATES && !priorState) {
      const oldest = this.#stepPushSendState.keys().next().value;
      if (oldest !== undefined) this.#stepPushSendState.delete(oldest);
    }
    this.#stepPushSendState.set(key, {
      // 思考中状态的静默基线 = 回合开始时刻；lastSentAt 仅供真实推送刷新，
      // 不参与心跳判定（否则首个真实步骤的节流等待会被误判/误伤）。
      silenceSince: this.#stepPushClock.now(),
      turnStartedAt: this.#stepPushClock.now(),
      lastSentAt: priorState?.lastSentAt ?? 0,
      // 撤回失败的心跳跨回合携带：回合边界没撤掉的「正在思考中」在下个
      // 回合的真实事件/结束时继续重试，而不是被 reopen 静默丢弃。
      pendingRecallIds: priorState?.pendingRecallIds ?? [],
      activitySeq: 0,
      count: 0,
      breakerLogged: false,
    });
    // 流式卡片模式：每轮一张过程卡（原地 patch），过程与最终答案都进卡；
    // post 模式维持逐条直推。先预建卡片状态，纯问答回合也能在收尾时开卡。
    // 飞书原生思考过程按 chat_id 创建，不会落进话题（#244）；话题内的回合改用
    // 实时过程卡（以 reply_in_thread 回复留在话题内），避免过程出现在话题外。
    const liveCotInTopic = this.#stepPushMode === FEISHU_STEP_PUSH_MODES.LIVE_COT
      && this.#replyInThreadFor(messageId);
    const streamingCard = this.#stepPushMode === FEISHU_STEP_PUSH_MODES.STREAMING_CARD
      || liveCotInTopic;
    const liveCot = this.#stepPushMode === FEISHU_STEP_PUSH_MODES.LIVE_COT
      && !liveCotInTopic
      && typeof this.#channel?.createCot === 'function'
      && typeof this.#channel?.writeCotEvents === 'function';
    const cot = liveCot
      ? new FeishuLiveCot(this.#channel, chatId, {
          replyTo: messageId,
          hidden: false,
          onFailure: (error) => this.#logger.warn?.(
            '[dsh-feishu] native live process failed; final answer will continue:',
            error?.message ?? String(error),
          ),
        })
      : null;
    if (streamingCard) {
      if (this.#stepCards.has(key)) {
        // 上一轮异常退出留下的「运行中」卡片先收尾，避免与本轮混淆。
        await this.#finishStepCard(key);
      }
      this.#ensureStepCard(key, chatId, messageId);
    }
    // /stop 打标：回合进行中收到停止请求时，封存为「已停止」而非「已完成」。
    const stepStopFlag = streamingCard ? { requested: false } : null;
    if (streamingCard) this.#stepStopFlags.set(key, stepStopFlag);
    const baseAskOptions = this.#interactionAskOptions(event, key, message.files, message.images);

    // 上下文注入动作在详细级别下也体现为一条步骤（注入细节可忽略）。
    // 不计入工具/助手消息的熔断计数（规格口径：熔断只管「工具 + 助手」）。
    if (contextEnhanced || content) {
      if (streamingCard) {
        await this.#appendStepCardUpdate(
          key, chatId, messageId,
          { kind: 'message', text: t('📎 已注入会话上下文') },
          { billable: false },
        );
      } else {
        await this.#sendStepMessage(
          chatId, key,
          [[{ tag: 'text', text: t('📎 已注入会话上下文') }]],
          t('📎 已注入会话上下文'),
          messageId,
          { billable: false },
        );
      }
    }

    // 缓冲-确认策略：每步定稿的助手文本先进缓冲；工具调用或更大 step 的定稿
    // 证明它是过程说明时才 flush 为 💬 消息。turn 结束时缓冲内剩余的即最终步
    // ——不直推，改为最终答案的富文本 post 内容，避免同一句话重复出现。
    let pendingStep = null;
    const flushPendingStep = async () => {
      if (!pendingStep) return;
      const note = pendingStep;
      pendingStep = null;
      if (streamingCard) {
        // 答案草稿被后续工具证实为过程说明：原位收进折叠的思考面板。
        this.#morphStepCardAnswerToNote(key, note.text);
        return;
      }
      await this.#sendStepMessage(
        chatId, key,
        [[{ tag: 'md', text: `💬 ${note.text}` }]],
        `💬 ${note.text}`,
        messageId,
      );
    };
    const watchdog = streamingCard || liveCot
      ? null
      : this.#startThinkingStatusWatchdog(key, chatId, messageId);
    let completed;
    try {
      completed = await askInWorkspaceSession({
        onNotice: (notice) => this.#send(chatId, notice, { replyTo: messageId }),
      deferredDelivery: () => ({ coordinator: this.#deferred, chatId, replyToMessageId: messageId }),
      harness: this.#harness,
      state: this.#state,
      key,
      text,
      content,
      titleText: event.batchSubmission?.title,
      sourceGuidance: prompt.sourceGuidance,
      prepareContent: prompt.prepareContent,
      contextEnhanced,
      createOptions: { signal: this.#signal },
      existsOptions: { signal: this.#signal },
      askOptions: {
        ...baseAskOptions,
        progressMode: liveCot ? 'live' : 'all',
        // 提问/审批卡弹出前先定格当前过程卡，答案随之流到交互消息之后
        // 的新卡上（与主流式路径的 rotate 语义一致）。
        ...(streamingCard ? {
          onInteraction: async (interaction) => {
            if (interaction?.kind === 'question' || interaction?.kind === 'approval') {
              await this.#rotateStepCard(key);
            }
            await baseAskOptions.onInteraction?.(interaction);
          },
        } : {}),
        onUpdate: async (update) => {
          if (liveCot) {
            await cot.handle(update);
            if (update.type === 'assistant-message') {
              pendingStep = update;
            } else if (update.type === 'tool') {
              pendingStep = null;
            }
            return;
          }
          if (update.type === 'assistant-message') {
            if (pendingStep && Number(update.step) > Number(pendingStep.step)) {
              await flushPendingStep();
            }
            pendingStep = update;
            if (streamingCard) {
              this.#streamStepCardAnswer(key, chatId, messageId, update.text);
            }
            return;
          }
          if (update.type === 'tool') {
            await flushPendingStep();
            if (streamingCard) {
              await this.#appendStepCardUpdate(key, chatId, messageId, this.#stepCardToolBlock(update));
              return;
            }
            const { paragraphs, fallbackText } = this.#formatStepToolPost(update);
            await this.#sendStepMessage(chatId, key, paragraphs, fallbackText, messageId);
            return;
          }
          if (update.type === 'status' && update.error) {
            const name = stepPushLine(update.toolName) || t('工具');
            const excerpt = stepPushLine(update.error).slice(0, STEP_PUSH_ERROR_MAX_CHARS);
            if (streamingCard) {
              await this.#appendStepCardUpdate(
                key, chatId, messageId,
                { kind: 'message', text: `⚠️ **${name}** — ${excerpt}` },
              );
              return;
            }
            await this.#sendStepMessage(
              chatId, key,
              [[{ tag: 'md', text: `⚠️ **${name}** — ${excerpt}` }]],
              `⚠️ ${name} — ${excerpt}`,
              messageId,
            );
          }
          // text / status（无错误）保持静默：详细级直推完全取代简略级进度行。
        },
      },
      });
    } catch (error) {
      await cot?.finish(error);
      if (streamingCard) {
        // A3：仅用户主动停止（stepStopFlag 打标）才封存「已停止」；其余失败
        // 封存「已中止」，词汇对齐 completionCard（completed=已完成/
        // stopped=已停止/aborted=已中止），不把失败伪装成用户停止。
        const userStopped = stepStopFlag?.requested === true;
        this.#stepStopFlags.delete(key);
        await this.#finishStepCard(key, { stopped: userStopped, aborted: !userStopped });
      }
      throw error;
    } finally {
      // 回合结束（成功/失败/中断）：停看门狗并撤回残留思考中心跳。
      await watchdog?.stop();
    }
    markAskComplete(completed.sessionId);
    await cot?.finish();
    const finalStepText = pendingStep ? pendingStep.text : null;
    pendingStep = null;
    const finalText = (typeof finalStepText === 'string' && finalStepText.trim())
      ? finalStepText
      : completed.answer;
    const deliveryText = answerTextForDelivery(finalText, completed.artifacts ?? []);
    // 流式卡模式：答案已随步骤流进过程卡，封存后直接以卡片作回执；
    // 无卡/坏卡/封存失败时才回退到下方 post 阶梯。
    if (streamingCard) {
      const seal = await this.#finishStepCard(key, {
        answerText: deliveryText,
        stopped: stepStopFlag?.requested === true,
      });
      this.#stepStopFlags.delete(key);
      if (seal?.ok) {
        const cardReceipt = createDeliveryReceipt({
          deliveryId: messageId,
          presentation: 'feishu-step-push-card',
          providerMessageIds: seal.cardIds,
        });
        this.#status.streamResponses = (this.#status.streamResponses ?? 0) + 1;
        // 流式卡封存成功也是完整答案投递:文本进了卡片,语音回合同样要
        // 在此消费并合成音频回复——否则语音消息只得到卡片、没有声音。
        await this.#maybeSendVoiceReply(key, chatId, deliveryText, messageId);
        const delivery = await this.#deliverArtifacts(
          chatId,
          messageId,
          completed.artifacts ?? [],
          cardReceipt,
        );
        return { ...delivery, textDeliveryErrors: 0 };
      }
    }
    let textReceipt;
    let postDeliveryError = null;
    try {
      // 分步直推模式下最终答案以富文本 post（md 标签，GFM 全语法）推送；
      // 超长答案按段落边界切分为多条 post（单条 content 上限 30KB）。
      // 任一分段失败都视为最终答案失败——进入 catch 阶梯上抛，
      // 决不允许「用户没收到答案、状态却记为已回复」。
      const providerMessageIds = [];
      const chunks = splitStepPostMarkdown(deliveryText);
      let failedChunkIndex = -1;
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        const result = await this.#sendStepPost(
          chatId,
          messageId,
          [[{ tag: 'md', text: chunk }]],
          chunk,
        );
        if (!result.ok) {
          postDeliveryError ??= new Error(
            result.error?.message ?? 'step push post delivery failed',
            { cause: result.error },
          );
          failedChunkIndex = index;
          break;
        }
        if (result.messageId) providerMessageIds.push(result.messageId);
      }
      if (postDeliveryError) {
        postDeliveryError.failedChunkIndex = failedChunkIndex;
        postDeliveryError.providerMessageIds = providerMessageIds;
        postDeliveryError.remainingChunks = chunks.slice(failedChunkIndex);
        throw postDeliveryError;
      }
      textReceipt = createDeliveryReceipt({
        deliveryId: messageId,
        presentation: liveCot ? 'feishu-live-cot-answer' : 'feishu-step-push-post',
        providerMessageIds,
      });
      this.#status.streamResponses = (this.#status.streamResponses ?? 0) + 1;
      await this.#maybeSendVoiceReply(key, chatId, deliveryText, messageId);
    } catch (error) {
      this.#status.streamErrors = (this.#status.streamErrors ?? 0) + 1;
      this.#logger.warn?.('[dsh-feishu] step push post failed; sending final text:', error.message);
      let textSendError = null;
      const providerMessageIds = Array.isArray(error?.providerMessageIds)
        ? [...error.providerMessageIds]
        : [];
      const remainingChunks = Array.isArray(error?.remainingChunks)
        ? error.remainingChunks
        : [deliveryText];
      for (const chunk of remainingChunks) {
        try {
          const receipt = await this.#sendAnswerText(chatId, chunk, {
            deliveryId: messageId,
            presentation: 'feishu-step-push-text',
            replyTo: messageId,
          });
          providerMessageIds.push(...receipt.providerMessageIds);
        } catch (fallbackError) {
          textSendError = channelDeliveryFailure(fallbackError);
          this.#logger.warn?.(
            '[dsh-feishu] fallback text delivery failed; continuing with result files:',
            fallbackError,
          );
          break;
        }
      }
      textReceipt = providerMessageIds.length > 0
        ? createDeliveryReceipt({
            deliveryId: messageId,
            presentation: 'feishu-step-push-post-and-text',
            providerMessageIds,
          })
        : undefined;
      const delivery = await this.#deliverArtifacts(
        chatId,
        messageId,
        completed.artifacts ?? [],
        textReceipt,
      );
      const artifactDispatched = delivery.receipt.artifacts.some(
        ({ outcome }) => outcome === 'sent' || outcome === 'unknown',
      );
      if (textSendError && !artifactDispatched && !delivery.failureNoticeVisible) {
        throw textSendError;
      }
      if (textSendError && delivery.artifactSendErrors === 0) {
        setLastMessageFailure(this.#status, textSendError);
      }
      this.#status.streamFallbacks = (this.#status.streamFallbacks ?? 0) + 1;
      await this.#maybeSendVoiceReply(key, chatId, deliveryText, messageId);
      return { ...delivery, textDeliveryErrors: textSendError ? 1 : 0 };
    }
    await this.#maybeSendVoiceReply(key, chatId, deliveryText, messageId);
    const delivery = await this.#deliverArtifacts(
      chatId,
      messageId,
      completed.artifacts ?? [],
      textReceipt,
    );
    return { ...delivery, textDeliveryErrors: 0 };
  }

  async #answerWithStream(event, key, message, { onAskComplete } = {}) {
    this.#beginImTurn(key);
    const chatId = event.message.chat_id;
    const messageId = event.message.message_id;
    const text = message.content;
    let askCompleted = false;
    const markAskComplete = (sessionId) => {
      if (askCompleted) return;
      askCompleted = true;
      prompt.onAskComplete?.(sessionId);
      this.#endImTurn(key);
      onAskComplete?.();
    };
    // 分步直推：开关开启且通道支持流式卡时，在构造提示内容之前分流到完整替
    // 代路径（`#answerWithStepPush` 自行构造一次，回复引用回合不做第二次
    // promptContentForInboundMessage 往返）；关闭或无流式卡通道时与 main
    // 零差异（含下方 `!this.#channel?.stream` 纯文本路径）。
    if (this.#stepPush && this.#channel?.stream) {
      return this.#answerWithStepPush(event, key, message, { onAskComplete });
    }
    const prompt = await this.#preparePrompt(event, key, message);
    const { content, contextEnhanced } = prompt;
    if (!this.#channel?.stream) {
      const { sessionId, answer, artifacts = [] } = await askInWorkspaceSession({
        onNotice: (notice) => this.#send(chatId, notice, { replyTo: messageId }),
        deferredDelivery: () => ({ coordinator: this.#deferred, chatId, replyToMessageId: messageId }),
        harness: this.#harness,
        state: this.#state,
        key,
        text,
        content,
        titleText: event.batchSubmission?.title,
        sourceGuidance: prompt.sourceGuidance,
        prepareContent: prompt.prepareContent,
        contextEnhanced,
        createOptions: { signal: this.#signal },
        existsOptions: { signal: this.#signal },
        askOptions: this.#interactionAskOptions(event, key, message.files, message.images),
      });
      markAskComplete(sessionId);
      let textReceipt;
      let textSendError = null;
      try {
        textReceipt = await this.#sendAnswerText(
          chatId,
          answerTextForDelivery(answer, artifacts),
          {
            deliveryId: messageId,
            presentation: 'feishu-text',
            replyTo: messageId,
          },
        );
      } catch (error) {
        textSendError = channelDeliveryFailure(error);
        this.#logger.warn?.(
          '[dsh-feishu] final text delivery failed; continuing with result files:',
          error,
        );
      }
      await this.#maybeSendVoiceReply(key, chatId, answerTextForDelivery(answer, artifacts), messageId);
      const delivery = await this.#deliverArtifacts(chatId, messageId, artifacts, textReceipt);
      const artifactDispatched = delivery.receipt.artifacts.some(
        ({ outcome }) => outcome === 'sent' || outcome === 'unknown',
      );
      if (textSendError && !artifactDispatched && !delivery.failureNoticeVisible) {
        throw textSendError;
      }
      if (textSendError && delivery.artifactSendErrors === 0) {
        setLastMessageFailure(this.#status, textSendError);
      }
      this.#status.streamFallbacks = (this.#status.streamFallbacks ?? 0) + 1;
      return { ...delivery, textDeliveryErrors: textSendError ? 1 : 0 };
    }

    let promptStarted = false;
    let completedAnswer = '';
    let completedArtifacts = [];
    let stream;
    try {
      stream = await this.#channel.stream(chatId, {
        markdown: async (controller) => {
          promptStarted = true;
          const baseAskOptions = this.#interactionAskOptions(event, key, message.files, message.images);
          const askOptions = {
            ...baseAskOptions,
            // issue #86：独立交互消息（提问/审批）会落在占位卡下方，呈现前
            // 先换卡，让最终答案落在交互消息之后的新流式卡上。
            onInteraction: async (interaction) => {
              try {
                if ((interaction?.kind === 'question' || interaction?.kind === 'approval')
                  && typeof controller?.rotate === 'function') {
                  await controller.rotate();
                }
                await baseAskOptions.onInteraction(interaction);
              } finally {
                // issue #163：呈现完成（或失败）即解除换卡挂起，此后建的新卡
                // 必然位于交互消息下方；interactionPresented 不存在时静默跳过。
                controller?.interactionPresented?.();
              }
            },
            onUpdate: async (update) => {
              await controller.setContent(this.#progressText(update), {
                transient: update.type !== 'text',
              });
              this.#status.streamUpdates = (this.#status.streamUpdates ?? 0) + 1;
            },
          };
          const completed = await askInWorkspaceSession({
            onNotice: (notice) => this.#send(chatId, notice, { replyTo: messageId }),
            deferredDelivery: () => ({ coordinator: this.#deferred, chatId, replyToMessageId: messageId }),
            harness: this.#harness,
            state: this.#state,
            key,
            text,
            content,
            titleText: event.batchSubmission?.title,
            sourceGuidance: prompt.sourceGuidance,
            prepareContent: prompt.prepareContent,
            contextEnhanced,
            createOptions: { signal: this.#signal },
            existsOptions: { signal: this.#signal },
            askOptions,
          });
          markAskComplete(completed.sessionId);
          completedAnswer = completed.answer;
          completedArtifacts = completed.artifacts ?? [];
          await controller.setContent(answerTextForDelivery(completedAnswer, completedArtifacts));
          await this.#maybeSendVoiceReply(key, chatId, answerTextForDelivery(completedAnswer, completedArtifacts), messageId);
        },
      }, {
        replyTo: messageId,
        ...(this.#replyInThreadFor(messageId)
          ? { replyInThread: true, onReplyThreadId: async (threadId) => this.#registerTopicReply(messageId, chatId, threadId) }
          : {}),
      });
    } catch (error) {
      this.#status.streamErrors = (this.#status.streamErrors ?? 0) + 1;
      if (completedAnswer || completedArtifacts.length > 0) {
        this.#logger.warn?.(
          '[dsh-feishu] native stream failed after generation; sending final text:',
          error.message,
        );
        let textReceipt;
        let textSendError = null;
        try {
          textReceipt = await this.#sendAnswerText(
            chatId,
            answerTextForDelivery(completedAnswer, completedArtifacts),
            {
              deliveryId: messageId,
              presentation: 'feishu-text-fallback',
              replyTo: messageId,
            },
          );
        } catch (fallbackError) {
          textSendError = channelDeliveryFailure(fallbackError);
          this.#logger.warn?.(
            '[dsh-feishu] fallback text delivery failed; continuing with result files:',
            fallbackError,
          );
        }
        await this.#maybeSendVoiceReply(key, chatId, answerTextForDelivery(completedAnswer, completedArtifacts), messageId);
        const delivery = await this.#deliverArtifacts(
          chatId,
          messageId,
          completedArtifacts,
          textReceipt,
        );
        const artifactDispatched = delivery.receipt.artifacts.some(
          ({ outcome }) => outcome === 'sent' || outcome === 'unknown',
        );
        if (textSendError && !artifactDispatched && !delivery.failureNoticeVisible) {
          throw textSendError;
        }
        if (textSendError && delivery.artifactSendErrors === 0) {
          setLastMessageFailure(this.#status, textSendError);
        }
        this.#status.streamFallbacks = (this.#status.streamFallbacks ?? 0) + 1;
        return { ...delivery, textDeliveryErrors: textSendError ? 1 : 0 };
      }
      if (promptStarted) throw error;

      this.#logger.warn?.('[dsh-feishu] native stream unavailable; using text fallback:', error.message);
      const { sessionId, answer, artifacts = [] } = await askInWorkspaceSession({
        onNotice: (notice) => this.#send(chatId, notice, { replyTo: messageId }),
        deferredDelivery: () => ({ coordinator: this.#deferred, chatId, replyToMessageId: messageId }),
        harness: this.#harness,
        state: this.#state,
        key,
        text,
        content,
        titleText: event.batchSubmission?.title,
        sourceGuidance: prompt.sourceGuidance,
        prepareContent: prompt.prepareContent,
        contextEnhanced,
        createOptions: { signal: this.#signal },
        existsOptions: { signal: this.#signal },
        askOptions: this.#interactionAskOptions(event, key, message.files, message.images),
      });
      markAskComplete(sessionId);
      let textReceipt;
      let textSendError = null;
      try {
        textReceipt = await this.#sendAnswerText(
          chatId,
          answerTextForDelivery(answer, artifacts),
          {
            deliveryId: messageId,
            presentation: 'feishu-text-fallback',
            replyTo: messageId,
          },
        );
      } catch (fallbackError) {
        textSendError = channelDeliveryFailure(fallbackError);
        this.#logger.warn?.(
          '[dsh-feishu] fallback text delivery failed; continuing with result files:',
          fallbackError,
        );
      }
      await this.#maybeSendVoiceReply(key, chatId, answerTextForDelivery(answer, artifacts), messageId);
      const delivery = await this.#deliverArtifacts(chatId, messageId, artifacts, textReceipt);
      const artifactDispatched = delivery.receipt.artifacts.some(
        ({ outcome }) => outcome === 'sent' || outcome === 'unknown',
      );
      if (textSendError && !artifactDispatched && !delivery.failureNoticeVisible) {
        throw textSendError;
      }
      if (textSendError && delivery.artifactSendErrors === 0) {
        setLastMessageFailure(this.#status, textSendError);
      }
      this.#status.streamFallbacks = (this.#status.streamFallbacks ?? 0) + 1;
      return { ...delivery, textDeliveryErrors: textSendError ? 1 : 0 };
    }
    const delivery = await this.#deliverArtifacts(
      chatId,
      messageId,
      completedArtifacts,
      createDeliveryReceipt({
        deliveryId: messageId,
        presentation: 'feishu-cardkit',
        providerMessageIds: providerMessageIdsFor(stream),
      }),
    );
    this.#status.streamResponses = (this.#status.streamResponses ?? 0) + 1;
    return delivery;
  }

  async #processInteractionReply(event, messageId, key, expected, processingReaction) {
    processingReaction?.start?.();
    this.#signal?.throwIfAborted();
    const current = this.#pendingInteractions.get(key);
    const claimed = expected.claimedReplyMessageId === messageId;
    if (!current || current !== expected || current.submitting) {
      if (this.#isResolvedQuestionReply(event, key)) {
        return this.#discardResolvedInteractionReply(event, messageId);
      }
      if (claimed && (!current || current !== expected)) {
        return this.#discardResolvedInteractionReply(event, messageId);
      }
      return this.#enqueueMessage(event, messageId, key, processingReaction, {
        releaseMessageId: false,
        finalize: false,
      });
    }
    if (this.#state.hasSeen(messageId)) return;
    await this.#state.markSeen(messageId);
    this.#status.lastMessageAt = new Date().toISOString();
    this.#status.messagesReceived += 1;

    const text = extractText(event);
    if (!text) {
      await this.#send(event.message.chat_id, t('请用文字回答当前问题。'));
      return;
    }

    const pending = this.#pendingInteractions.get(key);
    if (!pending || pending !== expected || pending.submitting) {
      if (this.#isResolvedQuestionReply(event, key)) {
        await this.#send(event.message.chat_id, INTERACTION_RESOLVED_TEXT(), { replyTo: event.message.message_id }).catch(() => undefined);
        return;
      }
      if (claimed && (!pending || pending !== expected)) {
        await this.#send(event.message.chat_id, INTERACTION_RESOLVED_TEXT(), { replyTo: event.message.message_id });
        return;
      }
      return this.#enqueueMessage(event, messageId, key, processingReaction, {
        releaseMessageId: false,
        alreadyRecorded: true,
        finalize: false,
      });
    }
    pending.chatId = event.message.chat_id;
    pending.receiveIdType = 'chat_id';
    if (pending.needsPresentation) {
      try {
        await this.#presentInteraction(pending);
      } catch {
        this.#status.lastError = '飞书交互问题发送失败。';
        this.#logger.error?.('[dsh-feishu] failed to retry an interaction question');
        pending.interaction.reconnect?.();
      }
      return;
    }
    const question = pending.questions[pending.index];
    if (!question) return;

    await this.#submitQuestionAnswer(pending, text, {
      chatId: event.message.chat_id,
      messageId,
      questionMessageId: pending.questionCardMessageId,
    });
  }

  async #interruptQuestionForImage(event, key, pending) {
    if (this.#signal?.aborted || this.#pendingInteractions.get(key) !== pending) return;
    const question = pending.questions[pending.index];
    const questionMessageId = pending.questionCardMessageId;
    const index = pending.index;
    const wasSubmitting = pending.submitting;
    pending.submitting = true;
    try {
      await runControlCommand('/stop', this.#harness, this.#state, key, {
        signal: this.#signal,
        control: { owner: this, key },
      });
    } catch (error) {
      if (this.#pendingInteractions.get(key) === pending) pending.submitting = wasSubmitting;
      this.#logger.warn?.('[dsh-feishu] could not stop the question turn for an image:', error.message);
      await this.#send(event.message.chat_id,
        t('图片已排队，但暂时无法结束当前提问。请先回答问题或发送 /stop，结束后会继续处理图片。'),
        { replyTo: event.message.message_id }).catch(() => undefined);
      return;
    }
    await this.#cancelPendingInteraction(key, pending.interactionId);
    const resolvedText = t('已结束本轮提问，将在当前会话中继续处理图片。');
    if (questionMessageId) {
      await this.#patchCardMessage(event.message.chat_id, questionMessageId, questionCard({
        ...question,
        interactionId: pending.interactionId,
        index,
        total: pending.questions.length,
        resolvedText,
        // 事件通知呈现的字段块原样保留（无上下文时为 null，卡不变）。
        noticeFields: questionNoticeFieldsText(pending.interaction),
      }));
    }
    await this.#send(event.message.chat_id, resolvedText, { replyTo: event.message.message_id }).catch(() => undefined);
  }

  async #submitQuestionAnswer(pending, answerText, { chatId, messageId, questionMessageId } = {}) {
    const expectedIndex = pending.index;
    try { if (pending.validate) await pending.validate(); }
    catch {
      if (chatId) await this.#send(chatId, INTERACTION_RESOLVED_TEXT(), { replyTo: messageId }).catch(() => undefined);
      return;
    }
    if (pending.inactive || pending.submitting || pending.index !== expectedIndex) return;
    const question = pending.questions[pending.index];
    if (!question) return;
    pending.chatId = chatId ?? pending.chatId;
    if (chatId) pending.receiveIdType = 'chat_id';

    // issue #162：已答状态卡以推进前的题号渲染，并整卡替换原提问卡。
    const answeredIndex = pending.index;
    const answeredCardJson = answeredQuestionCard({
      interactionId: pending.interactionId,
      // 评审补充（#162）：与呈现提问卡保持一致，传入原题的文本/标题/说明，
      // 否则回执会退化为「请输入你的回答。」。
      question: question.question,
      header: question.header,
      detail: question.detail,
      options: Array.isArray(question?.options) ? question.options : [],
      chosen: answerText,
      index: answeredIndex,
      total: pending.questions.length,
      // 事件通知呈现的字段块在已答回执上原样保留（无上下文时为 null）。
      noticeFields: questionNoticeFieldsText(pending.interaction),
    });
    const patchAnsweredCard = () => this.#patchCardMessage(
      pending.chatId,
      questionMessageId ?? pending.questionCardMessageId,
      answeredCardJson,
    );

    pending.answers.push(harnessAnswerForQuestion(question, answerText));
    pending.index += 1;
    if (pending.index < pending.questions.length) {
      if (pending.claimedReplyMessageId === messageId) {
        pending.claimedReplyMessageId = null;
      }
      pending.needsPresentation = true;
      await patchAnsweredCard();
      try {
        await this.#presentInteraction(pending);
      } catch {
        this.#status.lastError = '飞书交互问题发送失败。';
        this.#logger.error?.('[dsh-feishu] failed to send the next interaction question');
        pending.interaction.reconnect?.();
      }
      return;
    }

    pending.submitting = true;
    const key = pending.key;
    try {
      await pending.interaction.respond({
        ok: true,
        value: {
          sessionId: pending.sessionId,
          answer: { answers: pending.answers },
        },
      });
      await patchAnsweredCard();
      this.#answeredInteractionIds.set(pending.interactionId, Date.now() + RESOLVED_REPLY_TTL_MS);
      this.#rememberResolvedInteraction(key, pending);
      this.#clearPendingInteraction(key, pending.interactionId);
      this.#status.lastError = null;
    } catch (error) {
      if (this.#signal?.aborted) return;
      if (this.#pendingInteractions.get(key) !== pending) return;
      if (error?.code === 'interaction-not-pending') {
        this.#rememberResolvedInteraction(key, pending);
        this.#clearPendingInteraction(key, pending.interactionId);
        if (chatId && messageId) {
          await this.#send(chatId, INTERACTION_RESOLVED_TEXT(), { replyTo: messageId }).catch(() => undefined);
        }
        return;
      }
      pending.submitting = false;
      pending.answers.pop();
      pending.index -= 1;
      this.#status.lastError = '回答提交失败。';
      this.#logger.error?.('[dsh-feishu] failed to answer a Harness interaction');
      if (chatId) {
        await this.#send(chatId, t('回答提交失败，请重新发送当前问题的答案。'))
          .catch(() => undefined);
      }
    }
  }

  #approvalContext({ key, actor, chatId, requiresMention, replyToMessageId, receiveIdType,
    validate, send = (text) => this.#send(chatId, text, { replyTo: replyToMessageId }) }) {
    let approvalCardMessageId = null;
    let approvalCardData = null;
    return {
      key,
      actor,
      requiresMention,
      send,
      validate,
      // Approvals render as interactive cards with approve/reject buttons by
      // default. Set the bridge `interactionCards` option (or
      // DSH_IM_INTERACTION_CARDS=0) to keep the plain-text reply flow.
      ...(this.#interactionCards
        ? {
            render: async (pending) => {
              // Keep the original card details and id with this approval's callbacks.
              approvalCardData = {
                toolName: pending.toolCall?.name ?? pending.interaction.payload.toolName,
                operation: operationArguments(pending.toolCall),
                reason: pending.interaction.payload.reason,
                approvalId: pending.approvalId,
              };
              approvalCardMessageId = await this.#sendCard(
                chatId,
                approvalCard(approvalCardData),
                { key, replyTo: replyToMessageId, receiveIdType },
              ).catch(async () => {
                // Fall back to the plain-text approval if the card cannot be
                // sent. If the text send also fails, let the error propagate so
                // the pending approval is not marked as presented and the
                // existing retry/reconnect logic can run.
                await send(pending.text);
                return null;
              });
            },
            onResolved: async (resolvedText) => {
              if (!approvalCardMessageId) return;
              const patched = await this.#patchCardMessage(
                chatId,
                approvalCardMessageId,
                approvalCard({ ...approvalCardData, resolvedText }),
              );
              if (!patched) throw new Error('Approval card update failed');
            },
          }
        : {}),
    };

  }

  /**
   * 话题来源的宿主回投（提问卡等回投路径落话题）：呈现前按 origin 会话键还原
   * 话题意图，返回可回复的锚点消息 id（无锚点时 null，呈现退化为聊天级新
   * 消息，即历史行为）。
   *
   * - `:managed:` 键自带根消息 id，直接作锚点；
   * - `:thread:` 键只有线程 id，按「持久托管登记（state.topicRootFor）→
   *   桥内话题锚点（#topicAnchors，内存）」解析；
   * - 两条路都解析不出（平台话题群进程重启后无登记）就不锚定——宁可落主
   *   界面也不猜一个可能把消息送进错误会话的消息 id。
   *
   * #anchorTopicReply 是内存表（进程重启/淘汰即失），所以无论哪条路拿到
   * 锚点，都先重新登记「回复须留在话题」（与 #deliverCompletion 的投递时
   * 重推导同一模式），#replyInThreadFor 才会在发送时补 reply_in_thread。
   */
  #armOriginTopicReply(context) {
    const topicKey = nonEmptyString(context?.topicKey);
    if (!isTopicKey(topicKey)) return null;
    let anchor = nonEmptyString(context?.topicRootMessageId);
    if (!anchor) {
      const threadId = nonEmptyString(context?.topicThreadId);
      anchor = threadId
        ? nonEmptyString(this.#state?.topicRootFor?.(threadId)?.rootMessageId)
          ?? nonEmptyString(this.#topicAnchors.get(topicKey)?.rootMessageId)
        : null;
    }
    if (!anchor) return null;
    this.#rememberTopicReply(anchor, topicKey);
    return anchor;
  }

  /**
   * 供宿主侧主动通知（非提问卡）解析话题锚点：`context` 是
   * `{ topicKey, topicRootMessageId?, topicThreadId? }`，返回可回复的根消息 id，
   * 解析不出返回 null（投递退化为聊天级）。与提问卡的 #armOriginTopicReply
   * 同一套持久/内存锚点查找，不猜消息 id。
   */
  armOriginTopicAnchor(context) {
    return this.#armOriginTopicReply(context ?? {});
  }

  async presentSessionSyncApproval(interaction, context, options = {}) {
    return this.#approvals.handleSessionSyncRequested(interaction, this.#approvalContext(context), {
      ...options, runtimeSignal: this.#signal, accessPolicy: this.#accessPolicy,
    });
  }

  /** Use the normal question/reply state machine without submitting a new IM prompt. */
  async presentSessionSyncQuestion(interaction, context, { signal, completion } = {}) {
    if (signal?.aborted || this.#signal?.aborted || this.#hasPendingInteraction(context.key)) return false;
    let finished = false;
    const cleanup = () => {
      finished = true;
      signal?.removeEventListener('abort', finish);
      this.#signal?.removeEventListener('abort', onStop);
    };
    const finish = () => {
      const pending = this.#pendingInteractions.get(context.key);
      if (pending?.interactionId === interaction.interactionId) {
        this.#rememberResolvedInteraction(context.key, pending);
        this.#clearPendingInteraction(context.key, pending.interactionId);
      }
      cleanup();
    };
    const withdraw = async () => {
      finish();
      await interaction.withdraw?.();
    };
    const onStop = () => {
      void withdraw().catch((error) => this.#logger.warn?.('[dsh-feishu] question withdrawal failed:', error?.code));
    };
    const validate = async () => {
      try {
        await context.validate?.();
        if (finished || signal?.aborted || this.#signal?.aborted) {
          throw new Error('Question recipient is no longer available');
        }
        if (context.group === true) {
          // 群/话题目标：按「会话仍可达」判定——桥接就绪且目标聊天有效即可
          // 作答，不做 DM 收件人校验；谁能作答由卡片回调与消息管线里该群
          // 既有的访问策略（allowed senders / access policy）判定。
          if (!context.chatId) throw new Error('Question group target is unavailable');
        } else if ((!this.#accessPolicy && !this.#allowedSenderOpenIds.has('*')
          && !this.#allowedSenderOpenIds.has(context.actor))
          || !context.actor || !evaluateInboundAccess(this.#accessPolicy, {
            conversationType: 'direct', senderIds: [context.actor], text: 'yes',
          }).allowed) {
          throw new Error('Question recipient is no longer available');
        }
      } catch (cause) {
        await withdraw();
        throw Object.assign(new Error('Question is no longer answerable', { cause }), { code: 'interaction-not-pending' });
      }
    };
    signal?.addEventListener('abort', finish, { once: true });
    this.#signal?.addEventListener('abort', onStop, { once: true });
    Promise.resolve(completion).then(finish, finish);
    try {
      await validate();
      // 话题来源的宿主回投：呈现前按 origin 会话键还原话题锚点（见
      // #armOriginTopicReply）。回合提问自带 replyToMessageId，不受影响。
      const topicReplyTo = this.#armOriginTopicReply(context);
      await this.#handleInteraction(interaction, {
        ...context,
        ...(topicReplyTo && !nonEmptyString(context.replyToMessageId)
          ? { replyToMessageId: topicReplyTo }
          : {}),
        validate, onClear: cleanup, lifecycle: 'session-sync',
      });
      if (finished) finish(); // A completion during delivery must not leave a pending behind.
      const available = !finished && this.#pendingInteractions.get(context.key)?.interactionId === interaction.interactionId;
      if (!available) cleanup();
      return available;
    } catch (error) {
      await withdraw();
      throw error;
    }
  }

  async #handleInteraction(interaction, {
    key,
    actor,
    // 群/话题目标的交互提问（来源回投/事件通知的群呈现）：放宽作答者限定，
    // 由该群既有访问策略判定谁能作答。普通回合提问与 DM 同步不带此标记。
    group = false,
    // 呈现方已知的会话方向（direct/group）：回合提问来自消息的 chat_type，
    // 会话同步/事件通知/来源回投来自投递目标的 kind。它随提问卡路由一起
    // 持久化，按压作答时按它套访问策略——合成键没有方向前缀可用。
    conversationType = null,
    chatId,
    requiresMention,
    replyToMessageId,
    receiveIdType,
    validate,
    onClear,
    lifecycle = 'turn',
  }) {
    if (await this.#approvals.handleRequested(interaction, this.#approvalContext({
      key, actor, chatId, requiresMention, replyToMessageId,
    }))) return;

    // Approval requests return above; the existing question state machine stays unchanged.
    if (interaction?.kind !== 'question') return;
    const questions = interaction?.payload?.questions;
    const interactionId = typeof interaction?.interactionId === 'string'
      ? interaction.interactionId
      : interaction?.rpcId;
    if (typeof interaction.rpcId !== 'string'
      || typeof interactionId !== 'string'
      || typeof interaction.sessionId !== 'string'
      || !Array.isArray(questions)
      || questions.length === 0
      || questions.some((question) => !validHarnessQuestion(question))) {
      this.#logger.warn?.('[dsh-feishu] ignored an invalid Harness question interaction');
      return;
    }

    if (interaction.recovered === true) {
      await interaction.respond({
        ok: false,
        error: {
          code: 'cancelled',
          message: 'Feishu safely cancelled an interaction left by an earlier client.',
          details: {},
        },
      });
      await this.#send(
        chatId,
        t('检测到这个 Session 中遗留的待回答问题，已安全取消并继续处理你刚才的消息。'),
        { replyTo: replyToMessageId },
      ).catch(() => undefined);
      return;
    }

    const existing = this.#pendingInteractions.get(key);
    if (existing?.interactionId === interactionId) {
      existing.interaction = interaction;
      if (existing.needsPresentation) await this.#presentInteraction(existing);
      return;
    }
    if (this.#interactionKeys.has(interactionId)) return;
    if (existing) {
      if (interaction.withdraw) {
        await interaction.withdraw();
        return;
      }
      await interaction.respond({
        ok: false,
        error: {
          code: 'cancelled',
          message: 'Feishu is already handling another user interaction.',
          details: {},
        },
      });
      return;
    }

    const pending = {
      kind: 'question',
      interactionId,
      sessionId: interaction.sessionId,
      interaction,
      key,
      actor,
      // 群/话题目标的交互提问（session-sync 会话同步只发 DM，groupAnswer 只会
      // 来自来源回投/事件通知的群呈现）：凡通过该群既有访问策略的成员都可
      // 点击或文字作答，单聊仍只有发起者本人可答。
      groupAnswer: group === true,
      // 这张提问卡所属的会话方向：发卡时写入卡片路由（持久化），按压作答
      // 时若路由记录缺字段则回退到这里的 pending 记录。
      conversationType: normalizeConversationType(conversationType),
      requiresMention,
      questions,
      answers: [],
      index: 0,
      chatId,
      replyToMessageId,
      receiveIdType,
      validate,
      onClear,
      lifecycle,
      queue: null,
      claimedReplyMessageId: null,
      submitting: false,
      needsPresentation: true,
      questionMessageIds: new Set(),
      questionCardMessageId: null,
      inactive: false,
    };
    this.#pendingInteractions.set(key, pending);
    this.#interactionKeys.set(pending.interactionId, key);
    await this.#presentInteraction(pending);
  }

  async #handleInteractionResolved(resolution) {
    if (await this.#approvals.handleResolved(resolution)) return;
    const interactionId = resolution?.interactionId;
    if (resolution?.kind !== 'question' || typeof interactionId !== 'string') return;
    const key = this.#interactionKeys.get(interactionId);
    if (!key) return;
    const pending = this.#pendingInteractions.get(key);
    if (pending) this.#rememberResolvedInteraction(key, pending);
    this.#clearPendingInteraction(key, interactionId);
  }

  async #presentInteraction(pending) {
    if (pending.validate) await pending.validate();
    if (pending.inactive) return;
    const question = pending.questions[pending.index];
    if (!question) return;
    const options = Array.isArray(question?.options) ? question.options : [];
    // Single-choice questions with options render as interactive cards by
    // default. Multi-select or free-text questions and the text reply flow
    // remain when `interactionCards` is disabled (or DSH_IM_INTERACTION_CARDS=0).
    const interactive = this.#interactionCards
      && options.length > 0
      && question.multiSelect !== true;
    let messageId;
    let presentedAsCard = false;
    // 评审补充（#162）：每次呈现先重置——本题走文本路径（或卡片回退到文本）
    // 时不得沿用上一题的卡消息 id，否则后一题的回执会覆盖前一张已答卡。
    pending.questionCardMessageId = null;
    // 事件通知的提问呈现（workspace-notifier 挂了 questionNotice 的
    // interaction）：卡片置顶字段块、文本兜底前置同一段字段块；来源聊天等
    // 其余呈现路径取不到 noticeFields，文案保持逐字不变。
    const noticeFields = questionNoticeFieldsText(pending.interaction);
    const plainQuestionText = () => {
      const body = harnessQuestionText(question, pending.index, pending.questions.length, {
        requiresMention: pending.requiresMention,
      });
      return noticeFields ? `${noticeFields}\n\n${body}` : body;
    };
    if (interactive) {
      // Single-choice question with options: render each option as a button.
      messageId = await this.#sendCard(
        pending.chatId,
        questionCard({
          interactionId: pending.interactionId,
          header: question.header,
          question: question.question,
          detail: question.detail,
          options,
          index: pending.index,
          total: pending.questions.length,
          ...(noticeFields ? { noticeFields } : {}),
        }),
        { key: pending.key, replyTo: pending.replyToMessageId, receiveIdType: pending.receiveIdType,
          conversationType: pending.conversationType },
      ).then((sent) => {
        presentedAsCard = true;
        return sent;
      }).catch(async () => {
        // Fall back to the plain-text question if the card cannot be sent.
        // If the text send also fails, let the error propagate so the pending
        // question is not marked as presented and the existing retry logic runs.
        if (pending.inactive) return null;
        if (pending.validate) await pending.validate();
        return this.#send(
          pending.chatId,
          plainQuestionText(),
          { replyTo: pending.replyToMessageId, receiveIdType: pending.receiveIdType },
        );
      });
    } else {
      // Multi-select or free-text questions keep the plain-text reply flow.
      messageId = await this.#send(
        pending.chatId,
        plainQuestionText(),
        { replyTo: pending.replyToMessageId, receiveIdType: pending.receiveIdType },
      );
    }
    if (messageId) {
      pending.questionMessageIds.add(messageId);
      // issue #162：仅卡片路径成功时记录——文本回退产生的消息 id 不参与已答回写。
      if (presentedAsCard) pending.questionCardMessageId = messageId;
      // 群/话题目标：登记提问卡锚点，让话题内对这张卡的引用回复能路由回
      // 原 pending（话题回复的消息 key 带 :thread:/:managed: 维度，直接查
      // #pendingInteractions 命不中）。pending 清除时同步删除（见
      // #takePendingInteraction），无独立 TTL。
      if (pending.groupAnswer === true && presentedAsCard) {
        this.#pendingQuestionCards.set(messageId, {
          key: pending.key,
          interactionId: pending.interactionId,
        });
      }
      if (pending.inactive) this.#rememberResolvedInteraction(pending.key, pending);
    }
    pending.needsPresentation = false;
  }

  #isAnsweredInteraction(interactionId) {
    const now = Date.now();
    for (const [id, expiresAt] of this.#answeredInteractionIds) {
      if (expiresAt <= now) this.#answeredInteractionIds.delete(id);
    }
    return this.#answeredInteractionIds.has(interactionId);
  }

  #rememberResolvedInteraction(key, pending) {
    const expiresAt = Date.now() + RESOLVED_REPLY_TTL_MS;
    for (const messageId of pending.questionMessageIds ?? []) {
      this.#resolvedQuestionReplies.set(messageId, { key, expiresAt });
    }
  }

  #isResolvedQuestionReply(event, key) {
    const now = Date.now();
    for (const [messageId, resolution] of this.#resolvedQuestionReplies) {
      if (resolution.expiresAt <= now) this.#resolvedQuestionReplies.delete(messageId);
    }
    for (const reference of [event?.message?.parent_id, event?.message?.root_id]) {
      const resolution = this.#resolvedQuestionReplies.get(reference);
      if (resolution?.key === key && resolution.expiresAt > now) return true;
    }
    return false;
  }

  /**
   * 群/话题内对活提问卡的引用回复：锚点命中仍存活（interactionId 一致）的
   * pending 时返回 { pending, key }，否则 null。过期锚点在此顺带清除。
   */
  #pendingQuestionReply(event) {
    for (const reference of [event?.message?.parent_id, event?.message?.root_id]) {
      const anchor = this.#pendingQuestionCards.get(reference);
      if (!anchor) continue;
      const pending = this.#pendingInteractions.get(anchor.key);
      if (pending?.interactionId === anchor.interactionId
        && pending.groupAnswer === true) {
        return { pending, key: anchor.key };
      }
      this.#pendingQuestionCards.delete(reference);
    }
    return null;
  }

  async #discardResolvedInteractionReply(event, messageId) {
    if (this.#state.hasSeen(messageId)) return;
    await this.#state.markSeen(messageId);
    this.#status.lastMessageAt = new Date().toISOString();
    this.#status.messagesReceived += 1;
    await this.#send(event.message.chat_id, INTERACTION_RESOLVED_TEXT(), { replyTo: event.message.message_id }).catch(() => undefined);
  }

  #takePendingInteraction(key, interactionId) {
    const pending = this.#pendingInteractions.get(key);
    if (!pending
      || (interactionId !== undefined && pending.interactionId !== interactionId)) return null;
    this.#pendingInteractions.delete(key);
    this.#interactionKeys.delete(pending.interactionId);
    // 问题已结束：同步拆掉它的卡锚点，迟到的引用回复不再被路由回已清掉的 pending。
    for (const messageId of pending.questionMessageIds ?? []) {
      this.#pendingQuestionCards.delete(messageId);
    }
    pending.inactive = true;
    pending.onClear?.();
    return pending;
  }

  #clearPendingInteraction(key, interactionId) {
    return this.#takePendingInteraction(key, interactionId) !== null;
  }

  async #cancelPendingInteraction(key, interactionId) {
    const pending = this.#takePendingInteraction(key, interactionId);
    if (!pending || pending.kind !== 'question') return;
    this.#rememberResolvedInteraction(key, pending);
    try {
      // A synced question is owned by its upstream provider, not this IM turn.
      // Withdraw the IM route so the provider also releases its delivery state;
      // DS Bot's answer endpoint does not accept a Harness cancellation answer.
      if (pending.lifecycle === 'session-sync' && pending.interaction.withdraw) {
        await pending.interaction.withdraw();
        return;
      }
      await pending.interaction.respond({
        ok: false,
        error: {
          code: 'cancelled',
          message: 'The Feishu interaction ended before the user answered.',
          details: {},
        },
      }, { signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      if (error?.code !== 'interaction-not-pending') {
        this.#logger.warn?.('[dsh-feishu] failed to cancel a pending Harness interaction');
      }
    }
  }

  #progressText(update) {
    if (update.type === 'text' && update.text) return update.text;
    if (update.type === 'tool') {
      if (update.name === 'web_search') return t('_正在搜索网络并整理信息…_');
      return t('_正在使用 {name}…_', { name: update.name || t('工具') });
    }
    return t('_{text}_', { text: update.text || t('正在处理…') });
  }

  /** 飞书只有在拿到全局事件流时才能观察「插话被取走」，否则保持旧行为。 */
  #canTrackSteerReceipts() {
    return typeof this.#harness?.watchHarnessEvents === 'function' && !this.#signal?.aborted;
  }

  /**
   * 一条已接受的插话（busy 模式自动插话或显式 `/steer`）：表情保持 OnIt，
   * 直到 mux 里出现 source.rpcId 匹配的 user/message，或回合以停止/失败结束
   * 给出一次说明（表情继续排队，等下一轮真正消费）。
   */
  #trackSteerReceipt({ sessionId, turn, rpcId, messageId, chatId, reaction } = {}) {
    const settleNow = () => {
      if (!reaction) return;
      this.#finishReaction(messageId, reaction, 'DONE');
    };
    if (!this.#canTrackSteerReceipts() || typeof rpcId !== 'string' || !rpcId) {
      settleNow();
      return false;
    }
    let tracked = false;
    try {
      tracked = this.#steerReceipts.register({
        sessionId,
        turn,
        rpcId,
        messageId,
        settle: settleNow,
        expire: () => {
          try {
            reaction?.clear?.();
          } catch {
            // 清理过期表情是尽力而为，不影响任何消息处理。
          }
        },
        notify: chatId
          ? (text) => this.#send(chatId, text, { replyTo: messageId })
          : null,
      });
    } catch (error) {
      this.#logger.warn?.('[dsh-feishu] could not track a steer receipt:', error?.message ?? String(error));
    }
    if (!tracked) {
      settleNow();
      return false;
    }
    // 理论上 watcher 已随桥启动；这里只兜底「首个消息早于 construction 的微任务」。
    this.#ensureEventWatcher();
    // 接受成功的 RPC 响应和「被消费」的 user/message 事件没有顺序保证：事件可能
    // 早于本登记到达而被丢掉。立刻补扫一次有界历史（按会话合并，失败只 warn），
    // 否则表情会一直停在 OnIt 直到 30 分钟超时。
    void Promise.resolve(this.#steerReceipts.requestRescan(sessionId)).catch((error) => {
      this.#logger.warn?.('[dsh-feishu] steer receipt rescan failed:', error?.message ?? String(error));
    });
    return true;
  }

  /** 重连补扫用的有界历史读取。 */
  async #readSteerHistory(sessionId) {
    if (typeof this.#harness?.rpc !== 'function') return [];
    const history = await this.#harness.rpc('session.history', { sessionId, maxMessages: 100 }, 30_000);
    return Array.isArray(history?.events) ? history.events : [];
  }

  #beginReaction(messageId, { deferStart = false } = {}) {
    return beginStatusReaction({
      adapter: this.#channel,
      target: messageId,
      reactions: { processing: 'OnIt', success: 'DONE', error: 'ERROR' },
      status: this.#status,
      logger: this.#logger,
      label: 'feishu',
      deferStart,
    });
  }

  #removeProcessingReaction(_messageId, processingReaction) {
    processingReaction.clear();
  }

  #finishReaction(_messageId, processingReaction, finalEmojiType) {
    if (finalEmojiType === 'ERROR') processingReaction.error();
    else processingReaction.success();
  }

  async #send(chatId, text, { replyTo, receiveIdType = 'chat_id' } = {}) {
    const content = JSON.stringify({ text });
    if (replyTo) {
      try {
        const response = await this.#client.im.v1.message.reply({
          path: { message_id: replyTo },
          data: {
            msg_type: 'text',
            content,
            ...(this.#replyInThreadFor(replyTo) ? { reply_in_thread: true } : {}),
          },
        });
        if (response?.code && response.code !== 0) {
          throw new Error(`Feishu reply failed: ${response.msg || response.code}`);
        }
        await this.#registerTopicFromReply(replyTo, chatId, response);
        return nonEmptyString(response?.data?.message_id);
      } catch (error) {
        // The referenced message may be gone (recalled/deleted); keep the
        // delivery promise by falling back to a plain chat message.
        this.#logger.warn?.(
          '[dsh-feishu] threaded reply failed; falling back to a plain message:',
          error?.message ?? String(error),
        );
        // The topic never opened; a managed root candidate must not linger.
        this.#forgetTopicRoot(replyTo);
      }
    }
    const response = await this.#client.im.v1.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content,
      },
    });
    if (response?.code && response.code !== 0) {
      throw new Error(`Feishu send failed: ${response.msg || response.code}`);
    }
    return nonEmptyString(response?.data?.message_id);
  }
}
