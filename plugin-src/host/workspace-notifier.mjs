import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';

import {
  AssistantTextAccumulator,
  peekDshImInputOrigin,
  textFromHarnessContent,
} from '../../src/channels/shared/harness-client.mjs';
import { t } from '../../src/channels/shared/i18n.mjs';
import {
  NOTIFICATION_ACTION_SESSION_ID_PATTERN,
  mergeActionButtons,
  normalizeNotificationActions,
} from '../../src/channels/shared/notification-actions.mjs';
import { normalizeBindingPath } from '../../src/channels/shared/workspace-binding.mjs';
import { createNotificationGuard } from './notification-guards.mjs';

const MAX_PROMPT_LENGTH = 120;
/**
 * 通知正文（最终回复 / 错误详情）不再为「单条消息装得下」而截断：内容是否
 * 会被截断由渠道发送层按编码字节判定，超限时飞书转分页卡、其余渠道分段
 * 发送。这里只保留一个防失控的硬上限（异常巨大的回复也受界），触顶时用
 * 显式标记行声明截断，不做静默丢弃。
 */
const MAX_NOTICE_BODY_CHARS = 100_000;
const NOTICE_BODY_CEILING_MARKER = `……（正文超过 ${MAX_NOTICE_BODY_CHARS} 字上限，其余部分未收录）`;
/** Session id → first prompt, process-local; a restart simply shows 「—」. */
const MAX_FIRST_PROMPTS = 500;
/** A host boot counts only while the process is younger than this. */
const STARTUP_UPTIME_LIMIT_SECONDS = 120;
/** Grace delay so the IM channels are connected before the notice goes out. */
const STARTUP_NOTICE_DELAY_MS = 20_000;
/**
 * Hard ceiling for collecting provider buttons for one notice (§4.2). The
 * value is a design number, overridable through
 * `config.notificationActions.resolveTimeoutMs`; collection never blocks the
 * notification itself for longer than this.
 */
const NOTIFICATION_RESOLVE_TIMEOUT_MS = 400;
/** Marker returned by the bounded probe below when a provider ran out of time. */
const TIMED_OUT = Symbol('notification-action-resolve-timeout');

function sessionIdOf(session) {
  const value = session?.id ?? session?.sessionId;
  return typeof value === 'string' && value ? value : null;
}

function sessionWorkspace(session) {
  const cwd = session?.header?.cwd ?? session?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : null;
}

function sessionTitle(session) {
  const title = session?.title ?? session?.header?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

/** Question answers and reminders are internal input, never IM-originated prompts. */
function inputOrigin(scope, event) {
  const source = event?.data?.source;
  if (source?.kind === 'schedule' || source?.kind === 'user-question-reply') return 'dsh';
  if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId) return 'other';
  return peekDshImInputOrigin(scope, source.rpcId) ? 'im' : 'dsh';
}

/** One field of the notification body; missing values render as 「—」. */
function clip(value, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '—';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/**
 * 通知正文的防失控上限：超过硬上限时保留前段并追加显式标记行。与旧的
 * 3000/600 字符截断不同，这只在异常巨大的正文下才会触发，正常长回复
 * 完整进入分页链路。
 */
function ceiling(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= MAX_NOTICE_BODY_CHARS) return text;
  return `${text.slice(0, MAX_NOTICE_BODY_CHARS)}\n${NOTICE_BODY_CEILING_MARKER}`;
}

/** User prompt text carried by a user/message append event, pre-clipped. */
function promptTextOf(event) {
  if (event?.data?.source?.kind !== 'user') return null;
  const text = textFromHarnessContent(event?.data?.content)?.trim();
  return text ? text : null;
}

/** Shared local-time renderer for every notification body (`时间：` lines). */
export function formatLocalTime(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}时${minutes}分${seconds}秒`;
  if (minutes > 0) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}

function failureLabel(reason) {
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  if (kind === 'error') return 'error';
  if (kind === 'blocked') return 'blocked';
  if (kind === 'max-tokens') return 'max-tokens';
  if (kind === 'interrupted') return 'interrupted';
  if (kind === 'aborted') return 'aborted';
  return typeof kind === 'string' && kind ? kind : 'unknown';
}

function completedTurn(reason) {
  return (typeof reason === 'string' ? reason : reason?.kind) === 'completed';
}

function userCancelled(reason) {
  if (typeof reason !== 'object' || reason?.kind !== 'aborted') return false;
  return reason?.reason?.kind === 'user';
}

/**
 * Severity of one turn end: `success` for a completed turn, `warning` for
 * error/blocked/max-tokens, `info` for an interruption nobody asked for
 * (interrupted, or aborted for a non-user reason). A user's own abort stays
 * silent. `family` selects the event key ('completed'/'failed') the turn
 * reports under; the severity rides along as the message header tag.
 */
function turnOutcome(reason) {
  if (completedTurn(reason)) return { family: 'completed', severity: 'success' };
  if (userCancelled(reason)) return null;
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  const informational = kind === 'interrupted' || kind === 'aborted';
  return { family: 'failed', severity: informational ? 'info' : 'warning' };
}

/** First line of a turn-end notice: icon + tag + one-line summary, per severity. */
const COMPLETED_HEADER = '✅[完成] 任务完成';
const FAILURE_HEADERS = Object.freeze({
  warning: '⚠️[异常] 任务异常结束',
  info: 'ℹ️[信息] 任务已中断',
});
/** 会话超时通知的首行；通知标题是纯常量（与 completed/failed 同策略，不过 t()）。 */
const TIMEOUT_HEADER = '⏰[超时] 会话运行超时';

function workspaceLabel(workspace, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const target = normalizeBindingPath(workspace);
  const match = list.find((entry) => normalizeBindingPath(entry?.path) === target);
  const title = typeof match?.title === 'string' && match.title.trim()
    ? match.title.trim()
    : basename(workspace);
  return `${title}（${workspace}）`;
}

/** 异常组 severity：warning=任务异常、fatal=宿主异常退出；其余都算非异常组。 */
const NOTICE_EXCEPTION_SEVERITIES = new Set(['warning', 'fatal']);
/** 异常横幅里「错误详情首行」的字符上限；超出截断并补省略号，避免横幅吃掉整屏。 */
const MAX_BANNER_DETAIL_CHARS = 160;

/**
 * 异常组横幅文案：粗体标题 + `原因：<kind>` + 错误详情首行（无详情则省略该行）。
 * 过长的详情按字符截断，横幅永远只有三行以内，保证「大片红」但不撑爆卡片。
 */
function exceptionBanner({ title, kind, detail }) {
  const reason = typeof kind === 'string' && kind ? kind : 'unknown';
  const firstLine = typeof detail === 'string' ? detail.trim().split('\n', 1)[0].trim() : '';
  const clipped = firstLine.length <= MAX_BANNER_DETAIL_CHARS
    ? firstLine
    : `${firstLine.slice(0, MAX_BANNER_DETAIL_CHARS)}…`;
  return [`**${title}**`, `原因：${reason}`, ...(clipped ? [clipped] : [])].join('\n');
}

/**
 * 组装一条结构化通知与其扁平全文：
 * - notice：{ title, severity, header, body, banner? }（全字符串；severity ∈
 *   success|warning|info|stop|fatal，异常组额外带 banner，交给渠道渲染原生卡片）
 * - text：标题 + 字段块 + 空行 + 正文，逐字与历史纯文本通知一致
 * `kind`/`detail` 只用于拼异常横幅，不写进 notice 字段本身。
 */
function composeNotice({ title, severity, header = '', body = '', kind = null, detail = null }) {
  const notice = { title, severity, header, body };
  if (NOTICE_EXCEPTION_SEVERITIES.has(severity)) {
    notice.banner = exceptionBanner({ title, kind, detail });
  }
  // 历史通知的扁平全文：标题与字段块之间、字段块与正文之间各一个换行
  const text = body ? `${title}\n${header}\n\n${body}` : `${title}\n${header}`;
  return { notice, text };
}

/** 完成通知（success，✅[完成]）：七行字段块 + `最终回复：…`。 */
function completedNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, body }) {
  return composeNotice({
    title: COMPLETED_HEADER,
    severity: 'success',
    header: [
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    ].join('\n'),
    body: `最终回复：${body ?? '—'}`,
  });
}

/**
 * 失败通知：severity 决定标题（⚠️[异常] / ℹ️[信息]），正文为 `原因：<kind>`
 * 加错误详情；异常组额外产出横幅（同一个 kind 与详情首行）。
 */
function failureNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, reason, severity = 'warning' }) {
  const kind = failureLabel(reason);
  // 与 completed 正文同用防失控上限（ceiling），不再按 600 字符截断；
  // 空值回落为「—」，保持与 clip 时代一致的缺省渲染。
  const detail = ceiling(reason?.error?.message) || '—';
  return composeNotice({
    title: FAILURE_HEADERS[severity] ?? FAILURE_HEADERS.warning,
    severity,
    header: [
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    ].join('\n'),
    body: [`原因：${kind}`, ...(detail === '—' ? [] : [detail])].join('\n'),
    kind,
    detail: detail === '—' ? null : detail,
  });
}

/**
 * 会话超时通知（info，⏰[超时]）：字段块与 completed 同款式；子会话在字段块
 * 最前面多一行「类型：子会话」。`minutes` 是触发本条通知的那条阈值（分钟）；
 * 一个回合里每条生效阈值各发一条。
 */
function timeoutNotice({ label, title, sessionId, firstPrompt, prompt, startedAt, minutes, isSub }) {
  return composeNotice({
    title: TIMEOUT_HEADER,
    severity: 'info',
    header: [
      ...(isSub ? ['类型：子会话'] : []),
      `工作区：${label}`,
      `会话：${title ?? '—'}`,
      `Session ID：${sessionId ?? '—'}`,
      `首条提示词：${firstPrompt ?? '—'}`,
      `本条提示词：${prompt ?? '—'}`,
      `时间：${formatLocalTime(Date.now())}`,
      `耗时：${startedAt == null ? '—' : formatDuration(Date.now() - startedAt)}`,
    ].join('\n'),
    body: `已超过设定阈值（${minutes} 分钟）仍未结束，请留意任务进度。`,
  });
}

/** 启动通知（info，🚀）：字段块只有时间。 */
export function startupNotice(now = Date.now()) {
  return composeNotice({
    title: '🚀 DSH 已启动',
    severity: 'info',
    header: `时间：${formatLocalTime(now)}`,
  });
}

/** 干净停止通知（stop，🛑[停止]）：SIGTERM/SIGINT 处理中尽力发送。 */
export function shutdownNotice(now = Date.now()) {
  return composeNotice({
    title: '🛑[停止] DSH 宿主已停止',
    severity: 'stop',
    header: `时间：${formatLocalTime(now)}`,
  });
}

/** 崩溃通知（fatal，❌[致命]）：上次启动留下的心跳无人认领。 */
export function crashNotice(now = Date.now()) {
  return composeNotice({
    title: '❌[致命] 上次宿主异常退出（疑似 kill/崩溃）',
    severity: 'fatal',
    header: `时间：${formatLocalTime(now)}`,
    kind: 'crash',
  });
}

/** 启动通知的扁平文本（历史导出；纯文本渠道与既有测试沿用）。 */
export function startupNoticeText(now = Date.now()) {
  return startupNotice(now).text;
}

/** 停止通知的扁平文本（历史导出）。 */
export function shutdownNoticeText(now = Date.now()) {
  return shutdownNotice(now).text;
}

/** 崩溃通知的扁平文本（历史导出）。 */
export function crashNoticeText(now = Date.now()) {
  return crashNotice(now).text;
}

/**
 * 通知投递选项：只有拿到结构化 notice 时才随 markdown 一起下发；没有 notice
 * 时保持历史的 `{ format: 'markdown' }`，非飞书渠道收到的 text 逐字不变。
 */
function noticeDeliveryOptions(notice) {
  return notice ? { format: 'markdown', notice } : { format: 'markdown' };
}

function validSessionId(value) {
  return typeof value === 'string' && NOTIFICATION_ACTION_SESSION_ID_PATTERN.test(value);
}

function openSessionButton(sessionId) {
  // Without a well-formed Harness id the button could only produce an invalid
  // command, so it is simply left out — the notice itself stays untouched.
  if (!validSessionId(sessionId)) return [];
  return [{ id: 'open-session', label: t('打开会话'), kind: 'command', command: 'open-session' }];
}

/**
 * dsh-im's own buttons (§4.3). Turn notices carry the primary action first;
 * host events carry navigation only, because the plugins that could offer
 * richer actions are not reliably injected at boot/crash time and a shutdown
 * nonce dies with the process. `null` means the event must not carry any
 * button at all.
 */
function builtInNoticeButtons(event, { sessionId = null } = {}) {
  if (event === 'completed') {
    return [
      { id: 'continue', label: t('继续'), style: 'primary', kind: 'command', command: 'continue' },
      ...openSessionButton(sessionId),
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
    ];
  }
  if (event === 'failed') {
    return [
      { id: 'retry', label: t('重试任务'), style: 'primary', kind: 'command', command: 'retry' },
      ...openSessionButton(sessionId),
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
    ];
  }
  if (event === 'timeout') {
    // 超时通知没有可续跑的主操作（回合仍在运行）：状态 + 打开会话。
    return [
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
      ...openSessionButton(sessionId),
    ];
  }
  if (event === 'startup' || event === 'crash') {
    return [
      { id: 'status', label: t('状态'), kind: 'command', command: 'status' },
      { id: 'menu', label: t('菜单'), kind: 'command', command: 'menu' },
    ];
  }
  return null;
}

/**
 * Resolve one promise against a wall-clock budget. The timer is unref'd so a
 * pending provider can never keep the Host alive; a rejection is returned as
 * `{ error }` instead of propagating, because one bad provider must not fail
 * the notice.
 */
function probeProvider(promise, timeoutMs) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe(value);
    };
    const timer = setTimeout(() => finish(TIMED_OUT), timeoutMs);
    timer?.unref?.();
    Promise.resolve(promise).then(
      (value) => finish({ value }),
      (error) => finish({ error }),
    );
  });
}

/** Validate one provider descriptor, with dsh-im filling in its `owner`. */
function normalizeProviderButton(candidate, provider, { sessionId, hasProvider }) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('a provider button must be an object');
  }
  if (Object.hasOwn(candidate, 'owner')) {
    // The owner is the provider's identity; letting it name another provider
    // would turn one plugin's resolution into another plugin's action.
    throw new TypeError('a provider button must not set owner');
  }
  const actions = normalizeNotificationActions({
    // `owner` is a callback-only field: filling it into a command/url button
    // would make the validator (correctly) reject the button.
    buttons: [candidate.kind === 'callback' ? { ...candidate, owner: provider.id } : { ...candidate }],
    ...(validSessionId(sessionId) ? { sessionId } : {}),
  }, { hasProvider });
  return actions.buttons[0];
}

/**
 * Turn a provider's `resolve()` result into validated buttons. A provider
 * whose call throws, times out or returns a non-array is dropped with one
 * debug line that names only the provider id (§4.2); individual invalid
 * descriptors are dropped with a warn, so a broken button cannot silence the
 * rest of the notice.
 */
async function resolveProviderButtons(providers, context, {
  deadline,
  sessionId = null,
  hasProvider = null,
  logger = console,
} = {}) {
  if (providers.length === 0) return [];
  const groups = await Promise.all(providers.map(async (provider) => {
    const remaining = Math.max(1, deadline - Date.now());
    const probe = await probeProvider(
      Promise.resolve().then(() => provider.resolve(context)),
      remaining,
    );
    if (probe === TIMED_OUT) {
      logger.debug?.(`[dsh-im] notification action provider timed out: ${provider.id}`);
      return [];
    }
    if (probe?.error) {
      logger.debug?.(`[dsh-im] notification action provider failed: ${provider.id}`);
      return [];
    }
    const raw = probe?.value;
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) {
      logger.warn?.(`[dsh-im] ignored notification buttons from ${provider.id}: resolve must return an array or null`);
      return [];
    }
    const buttons = [];
    for (const candidate of raw) {
      try {
        buttons.push(normalizeProviderButton(candidate, provider, { sessionId, hasProvider }));
      } catch (error) {
        // The validator's messages name fields, never payload values.
        logger.warn?.(`[dsh-im] ignored notification button from ${provider.id} [${error?.code ?? 'action-invalid'}] ${error?.message ?? ''}`.trim());
      }
    }
    return buttons;
  }));
  return groups;
}

/**
 * The one button collector behind every automatic notice (§4.2/§4.3): dsh-im
 * built-ins first, then provider buttons in priority order, merged by id with
 * a hard cap of four. Host events short-circuit before any provider call;
 * `null` means "no buttons at all" (shutdown), `[]` means "merge produced
 * nothing" and the caller keeps the pre-actions plain-text send.
 */
async function collectNoticeButtons({
  event,
  context = null,
  actionProviders = null,
  sessionId = null,
  logger = console,
  resolveTimeoutMs = NOTIFICATION_RESOLVE_TIMEOUT_MS,
} = {}) {
  const builtIns = builtInNoticeButtons(event, { sessionId });
  if (builtIns === null) return null;
  const registry = actionProviders && typeof actionProviders.resolveProviders === 'function'
    ? actionProviders
    : null;
  // Boot/crash notices deliberately skip providers (§4.3): at boot the other
  // plugins may not be injected yet, and a crash must not depend on them.
  const collect = context !== null && registry !== null
    && event !== 'startup' && event !== 'crash';
  const providerGroups = collect
    ? await resolveProviderButtons(
      registry.resolveProviders({
        event, workspace: context.workspace, channels: context.channels,
      }).filter((provider) => typeof provider.resolve === 'function'),
      context,
      {
        deadline: Date.now() + resolveTimeoutMs,
        sessionId,
        hasProvider: (owner) => registry.has(owner) === true,
        logger,
      },
    )
    : [];
  return mergeActionButtons([builtIns, ...providerGroups], {
    onDebug: (id, reason) => logger.debug?.(`[dsh-im] dropped notification button ${id} (${reason})`),
  });
}

/** One shared action bag for every target of a host-event fan-out. */
async function hostEventSendOptions(event, {
  actionProviders = null,
  logger = console,
  notice = null,
} = {}) {
  // 结构化 notice（severity 样式卡）与操作按钮（actions）在同一份投递选项里
  // 共存；任一侧缺失都退回该侧历史的形状。
  const base = noticeDeliveryOptions(notice);
  const buttons = await collectNoticeButtons({ event, actionProviders, logger });
  if (!buttons || buttons.length === 0) return base;
  return {
    ...base,
    actions: { notificationId: randomUUID(), buttons },
  };
}

/**
 * Send one host-level notice (startup/shutdown/crash) to every bot that
 * checked `event`. Host events are workspace-independent, so the recipient
 * lookup is the same listing the startup notice uses. `text` is always the
 * historical flat text (non-Feishu channels receive it byte for byte); the
 * optional structured `notice` only rides along for channels that can render
 * severity styling. Best-effort: lookup and send failures are warned about,
 * never thrown; with a guard, targets the bucket blocks are skipped with a
 * debug line. Returns the delivered count.
 */
export async function sendHostEventNotice(deliveryService, event, text, {
  logger = console,
  guard = null,
  notice = null,
  actionProviders = null,

} = {}) {
  let targets;
  try {
    targets = await deliveryService.listStartupNotificationTargets(event);
  } catch (error) {
    logger.warn?.(`[dsh-im] ignored ${event} notification lookup failure [${error?.code ?? error?.name}]`);
    return 0;
  }
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] ${event} notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const options = await hostEventSendOptions(event, { actionProviders, logger, notice });

  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, options,
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] ${event} notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
    );
  }
  return admitted.length;
}

/**
 * Announce one DSH host boot to every bot that checked the startup event. A
 * plugin re-mounted into a long-running host is not a boot, and with no
 * subscriber nothing is scheduled at all — no timer, no send. The notice is
 * workspace-independent (delivered even to unbound bots) and best-effort: a
 * failed target is warned about, never thrown. The timer is unref'd so a
 * host shutdown is never delayed by the pending notice. Resolves once the
 * send pass finished; resolves null when nothing was scheduled.
 */
export async function scheduleStartupNotice(deliveryService, {
  logger = console,
  uptime = () => process.uptime(),
  delayMs = STARTUP_NOTICE_DELAY_MS,
  setTimer = setTimeout,
  unrefTimer = true,
  guard = null,
  actionProviders = null,
} = {}) {
  // A startup belongs to a freshly booted host; a later plugin reload must
  // stay silent, so the uptime gate comes before any lookup.
  if (!(uptime() < STARTUP_UPTIME_LIMIT_SECONDS)) return null;
  const waitOnce = () => new Promise((resolve) => {
    const timer = setTimer(resolve, delayMs);
    if (unrefTimer && typeof timer?.unref === 'function') timer.unref();
  });
  let targets;
  try {
    targets = await deliveryService.listStartupNotificationTargets();
  } catch (error) {
    logger.warn?.(`[dsh-im] ignored startup notification lookup failure [${error?.code ?? error?.name}]`);
    return null;
  }
  // The notification block starts BEFORE the channels mount their adapters, so
  // an empty first lookup usually means "channels still connecting", not
  // "nobody subscribed". Wait once — the same unref'd delay the send pass
  // already uses — and look again; still empty means nobody checked the
  // startup event and the notice stays silent. One retry, no error paths.
  let waited = false;
  if (targets.length === 0) {
    await waitOnce();
    waited = true;
    try {
      targets = await deliveryService.listStartupNotificationTargets();
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored startup notification lookup failure [${error?.code ?? error?.name}]`);
      return null;
    }
    if (targets.length === 0) return null;
  }
  const startup = startupNotice();
  const text = startup.text;
  if (!waited) await waitOnce();
  const admitted = guard
    ? targets.filter((match) => guard.admit(match.botId, match.targetId))
    : targets;
  if (admitted.length < targets.length) {
    logger.debug?.(`[dsh-im] startup notification suppressed for ${targets.length - admitted.length} target(s) by rate guards`);
  }
  if (admitted.length === 0) return 0;
  const options = await hostEventSendOptions('startup', { actionProviders, logger, notice: startup.notice });

  const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
    match.botId, match.target, text, options,
  )));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn?.(
      `[dsh-im] startup notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
    );
  }
  return admitted.length;
}

export function createWorkspaceNotifier({
  deliveryService, logger = console, inputScope, workspaceEntries = null, guard = null,
  actionProviders = null, notificationActions = null,
}) {
  const turns = new Map();
  const sent = new Set();
  const firstPrompts = new Map();
  let closed = false;
  // The registry lives on the delivery service (one per process); the option
  // exists so a caller can inject one explicitly. Without a registry the
  // collector still emits dsh-im's own buttons and never calls a provider.
  const providerRegistry = actionProviders ?? deliveryService?.actionProviders ?? null;
  const configuredResolveTimeoutMs = notificationActions?.resolveTimeoutMs;
  const resolveTimeoutMs = typeof configuredResolveTimeoutMs === 'number'
    && Number.isFinite(configuredResolveTimeoutMs) && configuredResolveTimeoutMs > 0
    ? configuredResolveTimeoutMs
    : NOTIFICATION_RESOLVE_TIMEOUT_MS;

  const remember = (key) => {
    sent.add(key);
    if (sent.size > 2_000) {
      const oldest = sent.values().next().value;
      if (oldest !== undefined) sent.delete(oldest);
    }
  };

  const rememberFirstPrompt = (sessionId, event) => {
    const text = promptTextOf(event);
    if (!text || firstPrompts.has(sessionId)) return;
    firstPrompts.set(sessionId, clip(text, MAX_PROMPT_LENGTH));
    while (firstPrompts.size > MAX_FIRST_PROMPTS) {
      const oldest = firstPrompts.keys().next().value;
      if (oldest === undefined) break;
      firstPrompts.delete(oldest);
    }
  };

  // ---- 会话超时通知（timeout 事件）----
  // 每个会话每回合为「勾选 timeout 且绑定命中该会话 cwd 的机器人」该类型阈值
  // 的并集里每个阈值各安排一个一次性计时器（unref），到点回合仍未结束才发：
  // 每条阈值各发一条，同一阈值在同一回合至多一条。计时器只活在内存里：宿主
  // 重启即消失，且重启后不再有旧回合的 state，天然不会补发陈旧通知。
  const timeoutTimers = new Map();
  // 提问挂起顺延：问题挂到聊天上等待用户回答的整段时间不计超时；同回合再
  // 收到 user/message（append，回答或排队消息都算）时重新安排全部阈值。
  const pendingQuestions = new Set();

  const clearTimeoutTimers = (sessionId) => {
    const timers = timeoutTimers.get(sessionId);
    if (timers === undefined) return;
    for (const timer of timers.values()) clearTimeout(timer);
    timeoutTimers.delete(sessionId);
  };

  const workspaceEntriesNow = () => {
    if (typeof workspaceEntries !== 'function') return [];
    try {
      return workspaceEntries() ?? [];
    } catch {
      return [];
    }
  };

  const fireTimeoutNotice = async (state, minutes) => {
    const sessionId = state.sessionId;
    if (closed || pendingQuestions.has(sessionId)) return;
    // 到点时校验登记仍属同一回合：turn/end 已清 state、新回合已换 state、
    // 提问挂起顺延中——都不发。state 是逐回合重建的对象，身份比较足够。
    if (turns.get(sessionId) !== state) return;
    const label = workspaceLabel(state.workspace, workspaceEntriesNow());
    const title = sessionTitle(state.session);
    const isSub = state.session?.header?.origin === 'subagent';
    const notice = timeoutNotice({
      label,
      title,
      sessionId: state.sessionId,
      firstPrompt: firstPrompts.get(sessionId) ?? null,
      prompt: state.prompt,
      startedAt: state.startedAt,
      minutes,
      isSub,
    });
    await notify(state.session, state, 'timeout', notice.text, {
      severity: 'info',
      notice: { ...notice.notice, noticeId: randomUUID() },
      title,
      label,
      // 去重键含阈值：同一回合的每条阈值各发一条，重排后同阈值不重复发。
      dedupeSuffix: minutes,
    });
  };

  const armTimeoutTimers = async (state) => {
    const sessionId = state.sessionId;
    clearTimeoutTimers(sessionId);
    const workspace = state.workspace;
    if (!workspace || typeof deliveryService?.timeoutNoticeThresholdsFor !== 'function') return;
    const isSub = state.session?.header?.origin === 'subagent';
    let thresholds;
    try {
      thresholds = await deliveryService.timeoutNoticeThresholdsFor(workspace, isSub);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored session-timeout lookup failure [${error?.code ?? error?.name}]`);
      return;
    }
    if (closed || pendingQuestions.has(sessionId)) return;
    if (turns.get(sessionId) !== state) return;
    if (!Array.isArray(thresholds)) return;
    const timers = new Map();
    for (const minutes of thresholds) {
      if (!Number.isInteger(minutes) || minutes <= 0 || timers.has(minutes)) continue;
      const timer = setTimeout(() => {
        // 只处理仍然登记在册的那一次安排：被清理/替换过的计时器是陈旧的。
        const registered = timeoutTimers.get(sessionId);
        if (registered?.get(minutes) !== timer) return;
        registered.delete(minutes);
        if (registered.size === 0) timeoutTimers.delete(sessionId);
        void fireTimeoutNotice(state, minutes).catch((error) => {
          logger.warn?.(`[dsh-im] session-timeout notice failed [${error?.code ?? error?.name}]`);
        });
      }, minutes * 60_000);
      timer?.unref?.();
      timers.set(minutes, timer);
    }
    if (timers.size > 0) timeoutTimers.set(sessionId, timers);
  };

  const targetsFor = async (sessionId, workspace, event) => {
    const matches = await deliveryService.listWorkspaceNotificationTargets(workspace, event);
    if (matches.length === 0) return [];
    let synced = [];
    try {
      synced = await deliveryService.listSessionSyncTargets(sessionId);
    } catch {
      synced = [];
    }
    return matches.filter((match) => !synced.some((target) => (
      target.botId === match.botId && target.targetId === match.targetId
    )));
  };

  const notify = async (session, state, event, text, {
    severity = 'success', error = null, notice = null, title = null, label = null,
    dedupeSuffix = null,
  } = {}) => {
    const workspace = state.workspace;
    if (!workspace) return;
    // 去重键默认是「会话:回合:事件」；超时通知按阈值各发一条，用可选的
    // dedupeSuffix 把阈值拼进去（completed/failed/question 的键保持不变）。
    const key = dedupeSuffix === null
      ? `${state.sessionId}:${state.turn}:${event}`
      : `${state.sessionId}:${state.turn}:${event}:${dedupeSuffix}`;
    if (sent.has(key)) return;
    let targets;
    try {
      targets = await targetsFor(state.sessionId, workspace, event);
    } catch (error) {
      logger.warn?.(`[dsh-im] ignored workspace notification lookup failure [${error?.code ?? error?.name}]`);
      return;
    }
    if (targets.length === 0) {
      // No recipient: previously a silent return, now one debug line so the
      // "why did nothing arrive" question has an answer in the host log.
      logger.debug?.(`[dsh-im] workspace notification (${event}) has no recipient for ${workspace}`);
      return;
    }
    remember(key);
    const admitted = guard
      ? targets.filter((match) => guard.admit(match.botId, match.targetId, error))
      : targets;
    if (admitted.length === 0) {
      logger.debug?.(
        `[dsh-im] workspace notification (${event}) suppressed for ${targets.length} target(s)`
          + ' by rate/merge guards',
      );
      return;
    }
    const entries = workspaceEntriesNow();
    const workspaceLabelText = label ?? workspaceLabel(workspace, entries);
    // Provider buttons are collected once per notification, not once per
    // target: one fan-out is one user-visible notification (§4.6).
    const notificationId = randomUUID();
    const buttons = await collectNoticeButtons({
      event,
      context: {
        event,
        notificationId,
        sessionId: state.sessionId,
        workspace,
        workspaceLabel: workspaceLabelText,
        title: title ?? sessionTitle(state.session),
        severity,
        text,
        channels: [...new Set(admitted
          .map((match) => match?.channel)
          .filter((channel) => typeof channel === 'string' && channel))],
      },
      actionProviders: providerRegistry,
      sessionId: state.sessionId,
      logger,
      resolveTimeoutMs,
    });
    // notice 与 actions 共存：notice 决定飞书样式卡（severity/横幅），actions
    // 决定按钮区。没有按钮时保持 severity 线的原形状，没有 notice 时保持
    // 操作按钮线的原形状——两条线各自的无回归路径都不变。
    const base = noticeDeliveryOptions(notice);
    const options = buttons && buttons.length > 0
      ? {
        ...base,
        actions: {
          notificationId,
          ...(validSessionId(state.sessionId) ? { sessionId: state.sessionId } : {}),
          buttons,
        },
      }
      : base;

    const results = await Promise.allSettled(admitted.map((match) => deliveryService.sendWorkspaceNotice(
      match.botId, match.target, text, options,
    )));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      logger.warn?.(
        `[dsh-im] workspace notification delivery failed for ${failed.length}/${admitted.length} target(s)`,
      );
    }
  };

  const processEvent = async (sessionId, session, event, origin) => {
    if (closed || !event || typeof event !== 'object') return;
    if (event.type === 'turn/start') {
      const turn = event.data?.turn;
      if (!Number.isSafeInteger(turn)) return;
      const state = {
        sessionId,
        session,
        turn,
        step: null,
        origin: 'unknown',
        workspace: sessionWorkspace(session),
        startedAt: Date.now(),
        prompt: null,
        assistant: new AssistantTextAccumulator(),
      };
      turns.set(sessionId, state);
      // 会话超时通知：本回合每个生效阈值各一个一次性计时器。无工作区、无
      // 勾选 timeout 的绑定机器人（或该类型阈值为空）或查询失败时不安排
      // （查询失败只 warn 一条）。await 让同一会话的事件链保持有序：turn/end
      // 一定在安排落定之后才清理计时器。
      await armTimeoutTimers(state);
      return;
    }
    const state = turns.get(sessionId);
    if (!state) return;
    if (event.type === 'step/start') {
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      state.step = Number.isSafeInteger(event.data?.step) ? event.data.step : null;
      return;
    }
    if (event.type === 'user/message') {
      if (event.surfaceOp !== 'append') return;
      if (state.origin === 'unknown') state.origin = origin;
      rememberFirstPrompt(sessionId, event);
      const prompt = promptTextOf(event);
      if (prompt) state.prompt = clip(prompt, MAX_PROMPT_LENGTH);
      // 提问挂起顺延的另一半：挂起期间问题被回答（或排队消息进来）后，同
      // 回合又有了新输入，超时计数从当前生效阈值集重新起算。
      if (pendingQuestions.delete(sessionId)) await armTimeoutTimers(state);
      return;
    }
    if (event.type === 'assistant/message') {
      if (event.surfaceOp !== 'append' || event.data?.interrupted === true
        || (event.data?.turn !== undefined && event.data.turn !== state.turn)) return;
      const step = Number.isSafeInteger(event.data?.step) ? event.data.step : state.step;
      state.assistant.setCanonical(step, textFromHarnessContent(event.data?.message?.content));
      return;
    }
    if (event.type !== 'turn/end' || event.data?.turn !== state.turn) return;
    turns.delete(sessionId);
    clearTimeoutTimers(sessionId);
    pendingQuestions.delete(sessionId);
    if (!state.workspace) return;
    if (state.session?.header?.origin === 'subagent') return;
    const title = sessionTitle(state.session);
    const reason = event.data?.reason;
    const entries = workspaceEntriesNow();
    const label = workspaceLabel(state.workspace, entries);
    const context = {
      label,
      title,
      sessionId: state.sessionId,
      firstPrompt: firstPrompts.get(state.sessionId) ?? null,
      prompt: state.prompt,
      startedAt: state.startedAt,
    };
    const outcome = turnOutcome(reason);
    if (!outcome) return;
    // 通知实例 id：同一事件的多个投递目标共用一个 noticeId，飞书 bridge 侧
    // 再按 chatId 派生各自的状态键（见 presentNoticeCard）。
    const noticeId = randomUUID();
    if (outcome.family === 'completed') {
      const completed = completedNotice({
        ...context,
        body: ceiling(state.assistant.text) || null,
      });
      await notify(state.session, state, 'completed', completed.text, {
        severity: outcome.severity,
        notice: { ...completed.notice, noticeId },
        title,
        label,
      });
      return;
    }
    const failed = failureNotice({ ...context, reason, severity: outcome.severity });
    await notify(state.session, state, 'failed', failed.text, {
      severity: outcome.severity,
      notice: { ...failed.notice, noticeId },
      title,
      label,
      // Warning and info notices merge on kind + message head; the guard
      // decides whether this exact failure was already reported recently.
      error: {
        kind: failureLabel(reason),
        message: reason?.error?.message ?? reason?.message ?? '',
      },
    });
  };

  const tails = new Map();
  const enqueue = (sessionId, session, event, origin) => {
    if (closed || !sessionId) return Promise.resolve();
    const previous = tails.get(sessionId) ?? Promise.resolve();
    const task = previous.then(
      () => processEvent(sessionId, session, event, origin),
      () => processEvent(sessionId, session, event, origin),
    );
    const tail = task.catch((error) => {
      logger.warn?.(`[dsh-im] workspace notification handler failed [${error?.code ?? error?.name}]`);
    }).finally(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    tails.set(sessionId, tail);
    return tail;
  };

  return Object.freeze({
    enqueue,
    async presentQuestion(sessionId, workspace, interaction, options = {}) {
      if (closed || !workspace) return false;
      // 提问挂起顺延：问题挂出去等用户回答的整段时间不计超时，先清掉本回合
      // 的计时器；用户作答或新消息进来时（processEvent 的 user/message 分支）
      // 再按当前生效的阈值集重新安排。
      if (sessionId) {
        pendingQuestions.add(sessionId);
        clearTimeoutTimers(sessionId);
      }
      // 提问通知补齐与完成通知同口径的两类信息：工作区（与 completed 的
      // workspaceLabel 同一个函数、同一份 entries）与该会话第一条用户提示词
      // （firstPrompts，本进程内存；重启后为空，由展示层兜底显示「—」）。
      // 全部是只读内存取值，不抛错；interaction 为非对象时原样透传，投递
      // 链路任何一步都不因这里的取值而失败。
      const enriched = interaction && typeof interaction === 'object'
        ? {
          ...interaction,
          questionNotice: {
            workspaceLabel: workspaceLabel(workspace, workspaceEntriesNow()),
            firstPrompt: typeof sessionId === 'string' && sessionId
              ? firstPrompts.get(sessionId) ?? null
              : null,
          },
        }
        : interaction;
      return deliveryService.presentWorkspaceQuestion(sessionId, workspace, enriched, options);
    },
    async whenIdle() {
      while (tails.size > 0) await Promise.allSettled([...tails.values()]);
    },
    close() {
      closed = true;
      turns.clear();
      for (const timers of timeoutTimers.values()) {
        for (const timer of timers.values()) clearTimeout(timer);
      }
      timeoutTimers.clear();
      pendingQuestions.clear();
    },
    inputOrigin,
  });
}

export function installWorkspaceNotifier(ctx, deliveryService, {
  logger = console,
  inputScope = ctx?.root ?? ctx,
  workspaceEntries = null,
  guard = null,
  notificationLimits = null,
  actionProviders = null,
  notificationActions = null,
} = {}) {
  if (typeof ctx?.on !== 'function') throw new TypeError('Workspace notifications require Host session events');
  // The rate/merge guard is shared with the host lifecycle (startup, shutdown,
  // crash notices) when the wiring passes one in; otherwise the notifier owns
  // a default-configured guard (5 notices per bot+target per minute).
  const ownedGuard = guard ?? (notificationLimits !== null
    ? createNotificationGuard(notificationLimits)
    : createNotificationGuard());
  const notifier = createWorkspaceNotifier({
    deliveryService, logger, inputScope,
    guard: ownedGuard,
    // Session cwd → workspace title for the notification body; a registry
    // without a list simply degrades every label to the path's last segment.
    workspaceEntries: workspaceEntries ?? (() => {
      const registry = ctx?.workspaceRegistry;
      if (!registry || typeof registry.list !== 'function') return [];
      return registry.list();
    }),
    // The delivery service already owns the process-wide provider registry;
    // the explicit option exists so tests and future hosts can inject one.
    actionProviders: actionProviders ?? deliveryService?.actionProviders ?? null,
    notificationActions,
  });
  const disposeEvent = ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const origin = event?.type === 'user/message' ? notifier.inputOrigin(inputScope, event) : 'other';
    void notifier.enqueue(sessionId, session, event, origin);
  }, { global: true });
  let disposed = false;
  const close = () => {
    if (disposed) return;
    disposed = true;
    disposeEvent?.();
    notifier.close();
    if (guard === null) ownedGuard.dispose();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Workspace notifier');
  }
  return Object.freeze({ ...notifier, close, guard: ownedGuard });
}
