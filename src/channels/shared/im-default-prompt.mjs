// Global default system prompt for conversations a dsh-im channel created.
//
// The text is a setting, not per-bot data: every bot shares the one document the
// settings page edits. The Host injects it as dynamic prompt context
// (`systemPrompt.context`), so the model learns it is answering through an
// instant-messaging channel without the plugin prepending anything to the user's
// own message. Sessions that no dsh-im channel created (Web, desktop, subagents)
// must never see it, which is why the attribution comes from the bot session
// archive instead of from the prompt text itself.
//
// The three product defaults live here — not in the store, the RPC and the
// settings page separately — so the Host and the client can never disagree about
// the default text or the bound they enforce.

/** Prompt-context name the Host materializes this text under. */
export const IM_DEFAULT_PROMPT_CONTEXT = 'dsh-im:default-prompt';

/** Contexts are joined in ascending order; this one follows the source guidance. */
export const IM_DEFAULT_PROMPT_ORDER = 126;

/** The text in force until someone edits it, verbatim (it is data, never a key). */
export const IM_DEFAULT_PROMPT_TEXT = '当前消息由 im 发送，回答时要考虑在 im 中查看。';

/** Longest text accepted; the settings counter and the store share this bound. */
export const IM_DEFAULT_PROMPT_MAX_LENGTH = 4_000;

/**
 * The value to inject for one assembly: empty when the Session was not created
 * by a dsh-im channel, and empty when the saved text is blank (an operator who
 * clears the field turns the injection off, and a whitespace-only value would
 * otherwise become a context row with no meaning).
 *
 * @param text - the saved text (the store's current value).
 * @returns the exact saved text, or '' when nothing should be injected.
 */
export function imDefaultPromptInjection(text) {
  return typeof text === 'string' && text.trim() ? text : '';
}
