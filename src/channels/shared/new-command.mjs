import { t } from './i18n.mjs';
import { cleanSessionTitleText, truncateSessionTitle } from './session-title.mjs';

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
  await state.clearSession(key);
  await storePendingSessionTitle(state, key, title);
  if (title) {
    return [
      t('已开启全新 Harness 会话；下一条消息创建的新会话将使用标题「{title}」。', { title }),
      result?.warning ? t(result.warning) : null,
    ].filter(Boolean).join('\n');
  }
  return [t('已开启全新 Harness 会话。'), result?.warning ? t(result.warning) : null].filter(Boolean).join('\n');
}
