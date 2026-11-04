import { t } from './i18n.mjs';
import { cleanSessionTitleText, truncateSessionTitle } from './session-title.mjs';
import { withSessionBindingLock } from './session-binding-lock.mjs';

/**
 * "/new" with an optional title. The command word and the content must be
 * separated by whitespace, so "/newxxx" never matches; content that is only
 * whitespace is the bare command. Case-insensitive on the command word.
 */
const NEW_COMMAND_PATTERN = /^\/new(?:[ \t]+([\s\S]+))?$/iu;

/**
 * The one parser behind every channel's `/new` recognition: permission checks
 * and bridges all share it, so `/new <标题>` is a command everywhere and
 * `/newxxx` stays an ordinary prompt everywhere.
 *
 * Returns `{ matched: true, title }` — `title` is null for the bare command
 * and for a title that cleans down to nothing. The title never becomes a
 * prompt: it is cleaned with the session-title rules (control characters,
 * escape sequences, whitespace folding, the 60-byte cap) and only names the
 * session the next message creates.
 */
export function parseNewCommand(text) {
  if (typeof text !== 'string') return { matched: false, title: null };
  const match = NEW_COMMAND_PATTERN.exec(text.trim());
  if (!match) return { matched: false, title: null };
  const title = truncateSessionTitle(cleanSessionTitleText(match[1] ?? ''));
  return { matched: true, ...(title ? { title } : { title: null }) };
}

/** The shared hint naming the session the next message will create. */
export function newSessionTitleNotice(title) {
  return t('下一条消息创建的新会话将使用标题「{title}」。', { title });
}

/**
 * Why a `/new` was refused: a question or an approval is still waiting for its
 * answer, and unbinding now would risk where that answer lands.
 */
export function newConversationPendingInteractionMessage() {
  return t('当前有等待回答的问题或待审批的请求，请先作答或审批；要放弃请发送 /stop 后再发 /new。');
}

/**
 * The busy-time `/new` receipt note: the old task keeps running into the old
 * session, and only the messages sent after the command start the new one.
 */
export function newConversationWhileBusyNotice() {
  return t('旧会话的任务仍在继续运行，结果会回到旧会话；本聊天的新消息将从新会话开始。');
}

/**
 * Store the pending title on the conversation's state. Fires only on stores
 * that implement it, so channel fixtures and older stores keep working.
 */
async function storePendingSessionTitle(state, key, title) {
  if (!title || typeof state?.setPendingSessionTitle !== 'function') return;
  await state.setPendingSessionTitle(key, title);
}

/**
 * The inline `/new` flows (dingtalk, qq, wecom, wecom-app and weixin keep
 * their own receipts): clear the session binding, store the optional pending
 * title, and return the receipt — the channel's own text plus the title
 * notice when a title was given.
 */
export async function resetSessionForNewCommand({ state, key, receipt, title }) {
  await state.clearSession(key);
  await storePendingSessionTitle(state, key, title);
  return title ? `${receipt}\n${newSessionTitleNotice(title)}` : receipt;
}

export async function startNewConversation({ state, harness, key, title } = {}) {
  const result = await harness.prepareConversationDirectory?.(key, { explicitNew: true });
  // The unbind is a binding mutation: holding the session binding lock keeps it
  // atomic against a creation that a queued message is already running, so a
  // mid-transaction /new can neither be lost by the rebind nor corrupt it.
  await withSessionBindingLock(state, key, async () => {
    await state.clearSession(key);
    await storePendingSessionTitle(state, key, title);
  });
  if (title) {
    return [
      t('已开启全新 Harness 会话；下一条消息创建的新会话将使用标题「{title}」。', { title }),
      result?.warning ? t(result.warning) : null,
    ].filter(Boolean).join('\n');
  }
  return [t('已开启全新 Harness 会话。'), result?.warning ? t(result.warning) : null].filter(Boolean).join('\n');
}

/**
 * The busy-time `/new` runner for the channel command chains that share the
 * `run<Command>(text, harness, state, key, options)` shape. Returns null when
 * the text is not a `/new` command (never with images or files), so the
 * caller's chain keeps falling through. A pending question or approval still
 * refuses; a running turn or queued messages do not: the binding clears inside
 * the session binding lock immediately and the receipt explains that the old
 * task keeps running in the old session.
 */
export async function runNewCommand(text, harness, state, key, options = {}) {
  const { pendingInteraction = false, busy = false, hasImages = false, hasFiles = false } = options;
  if (hasImages || hasFiles) return null;
  const newCommand = parseNewCommand(text);
  if (!newCommand.matched) return null;
  if (pendingInteraction) return { message: newConversationPendingInteractionMessage() };
  const receipt = await withSessionBindingLock(state, key, () => resetSessionForNewCommand({
    state, key, title: newCommand.title,
    receipt: t('已开启新会话。请发送你的问题。'),
  }));
  return { message: busy ? `${newConversationWhileBusyNotice()}\n${receipt}` : receipt };
}
