import { getImHostLanguage } from '../../src/channels/shared/i18n.mjs';
import { rewriteInjectedContextMessages } from '../../src/channels/shared/injected-context.mjs';
import {
  IM_SOURCE_GUIDANCE_CONTEXT,
  IM_SOURCE_GUIDANCE_ORDER,
  imSourceGuidance,
} from '../../src/channels/shared/im-source-guidance.mjs';
import {
  IM_DEFAULT_PROMPT_CONTEXT,
  IM_DEFAULT_PROMPT_ORDER,
  IM_DEFAULT_PROMPT_TEXT,
  imDefaultPromptInjection,
} from '../../src/channels/shared/im-default-prompt.mjs';

/** Row label for a quoted reply, in the mirrored Host interface language. */
const REPLY_LABELS = Object.freeze({ zh: '\u5f15\u7528', en: 'Quoted' });

/** Row label for a source block that names no readable field of its own. */
const SOURCE_LABELS = Object.freeze({ zh: '\u6765\u6e90', en: 'Source' });

/** Row label prefix for one collected conversation-context block. */
const CONTEXT_LABELS = Object.freeze({ zh: '\u4e0a\u4e0b\u4e0b', en: 'Context' });

/**
 * 渠道把注入块写进 prompt 开头时用的标签前缀（`<dsh_im_source>` /
 * `<dsh_im_reply_to>` / `<dsh_im_context>` / `<dsh_im_source_guidance>` 都以它开头）。
 * 它是「这一步有没有东西可拆」的**准确**前置判据：拆解器只认这些标签。
 */
const INJECTED_MARKER = '<dsh_im';

/**
 * 这一步提交的消息里是否存在注入块标记。只看文本、不做解析、不分配：没有标记
 * 时 `rewriteInjectedContextMessages` 必然返回 null（它对每条消息都要求命中
 * 标签才认领），所以这个前置判断不会改变任何行为，只是把「每条消息都跑一遍
 * 完整解析」降成「一次字符串 includes」。
 *
 * 形状不认识的消息（既没有 text 也没有数组 content）一律返回 true：判不了就走
 * 原来的完整路径，绝不用一个便宜的猜测把真实工作跳掉。
 */
function hasInjectedMarker(messages) {
  if (!Array.isArray(messages)) return true;
  for (const message of messages) {
    if (message === null || typeof message !== 'object') return true;
    if (typeof message.text === 'string') {
      if (message.text.includes(INJECTED_MARKER)) return true;
      continue;
    }
    const content = message.content;
    if (!Array.isArray(content)) return true;
    for (const part of content) {
      if (typeof part?.text === 'string' && part.text.includes(INJECTED_MARKER)) return true;
    }
  }
  return false;
}

/** Read the current reply-row label; an unknown language falls back to English. */
function replyLabel() {
  try {
    return getImHostLanguage() === 'en' ? REPLY_LABELS.en : REPLY_LABELS.zh;
  } catch {
    return REPLY_LABELS.en;
  }
}

/** Read the current nameless-source-row label; unknown languages fall back. */
function sourceLabel() {
  try {
    return getImHostLanguage() === 'en' ? SOURCE_LABELS.en : SOURCE_LABELS.zh;
  } catch {
    return SOURCE_LABELS.en;
  }
}

/** Read the current context-row label; unknown languages fall back. */
function contextLabel() {
  try {
    return getImHostLanguage() === 'en' ? CONTEXT_LABELS.en : CONTEXT_LABELS.zh;
  } catch {
    return CONTEXT_LABELS.en;
  }
}

/**
 * Pair every injected context block with the user message that carried it, and
 * materialize the source guidance and the global default system prompt as
 * session-level prompt context.
 *
 * The prompt RPC cannot carry a message source, so a channel writes its source
 * block, guidance and quoted reply into the prompt text. `agent/pre-step` is
 * the one point where the claimed messages are already known and nothing is
 * committed yet: splitting the blocks there records each as its own
 * plugin-sourced message next to exactly the user message it belongs to,
 * whatever the inbox interleaved meanwhile. A Host without the Agent loop never
 * dispatches the event, and the prompt then keeps its inline blocks.
 *
 * Guidance is not per message but per conversation, so it is registered as
 * dynamic prompt context instead: the Host appends one durable snapshot per
 * Session and only re-renders it when a channel publishes different guidance.
 * Deployment policy still decides whether such snapshots exist at all, which is
 * why the message-side copy is kept until a channel has published a matching
 * value for that Session.
 *
 * The default prompt is the same mechanism with a different source: one global
 * document the settings page edits, injected verbatim (no tags, no prefix) and
 * only for Sessions a dsh-im channel created. `channelOf` answers that
 * attribution from the bot session archive, so a Web/desktop/subagent Session
 * never sees it; its value is read on each assembly, and an empty text means the
 * operator turned the injection off.
 *
 * @param ctx - owning Host context.
 * @param options.logger - Host logger for a rewrite that could not be trusted.
 * @param options.registry - guidance registry; tests inject their own.
 * @param options.readDefaultPrompt - reads the saved default prompt text.
 * @param options.channelOf - `sessionId -> channel name | null`; null means the
 *   Session was not created by a dsh-im channel and gets no default prompt.
 * @returns the Cordis disposer, or null when the context cannot listen.
 */
export function installInjectedContext(ctx, {
  logger,
  registry = imSourceGuidance,
  readDefaultPrompt = () => IM_DEFAULT_PROMPT_TEXT,
  channelOf = () => null,
} = {}) {
  if (typeof ctx?.on !== 'function') return null;

  /** The saved text, or '' when the store cannot answer (never throws inward). */
  const defaultPromptValue = () => {
    try {
      const value = typeof readDefaultPrompt === 'function' ? readDefaultPrompt() : '';
      return typeof value === 'string' ? value : '';
    } catch (error) {
      logger?.warn?.('[dsh-im] unable to read the default prompt; injecting nothing:',
        error?.message ?? error);
      return '';
    }
  };

  /**
   * The text injected for one assembly. Deliberately the saved text itself — the
   * Host keeps it in the runtime-context snapshot, so a reader of the trajectory
   * sees exactly what the model was told, with no wrapper around it.
   */
  const defaultPromptFor = (assembly) => {
    const sessionId = assembly?.agent?.session?.id;
    try {
      if (!channelOf(sessionId)) return '';
      return imDefaultPromptInjection(defaultPromptValue());
    } catch (error) {
      logger?.warn?.(
        `[dsh-im][默认系统提示词] channel lookup failed sessionId=${String(sessionId)}; injecting nothing:`,
        error?.message ?? error,
      );
      return '';
    }
  };

  const startPromptContexts = (promptCtx) => {
    if (typeof promptCtx?.systemPrompt?.context !== 'function') return null;
    const disposers = [
      promptCtx.systemPrompt.context({
        name: IM_SOURCE_GUIDANCE_CONTEXT,
        order: IM_SOURCE_GUIDANCE_ORDER,
        text: (assembly) => registry.get(assembly?.agent?.session?.id) ?? '',
      }),
      promptCtx.systemPrompt.context({
        name: IM_DEFAULT_PROMPT_CONTEXT,
        order: IM_DEFAULT_PROMPT_ORDER,
        text: (assembly) => defaultPromptFor(assembly),
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose?.();
    };
  };
  if (typeof ctx.inject === 'function') {
    // Same gating the outbound artifact tool uses: register once the service
    // exists instead of requiring it at load time.
    ctx.inject(['systemPrompt'], startPromptContexts);
  } else {
    startPromptContexts(ctx);
  }

  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.session?.id;
    if (typeof sessionId === 'string') registry.forget(sessionId);
  }, { global: true });

  const listener = async ({ agent }, next) => {
    // 仍必须先 await next()：Host 的 pre-step 语义要求下游先给出决策，这里只是
    // 在拿到决策后再决定「要不要真的去拆」。异常照旧原样上抛。
    const decision = await next();
    if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') {
      return decision;
    }
    // 便宜前置：这一步没有任何注入块标记时，拆分必然什么也不做（见
    // hasInjectedMarker）。Web/桌面/子代理会话的绝大多数步骤都走这条路，
    // 不再为每条消息跑一遍完整解析。
    if (!hasInjectedMarker(decision.messages)) return decision;
    try {
      const rewritten = rewriteInjectedContextMessages(decision.messages, {
        labels: { reply: replyLabel(), source: sourceLabel(), context: contextLabel() },
        ownedGuidance: registry.get(agent?.session?.id),
      });
      return rewritten === null ? decision : { ...decision, messages: rewritten };
    } catch (error) {
      // A failed split must never cost the user their message: the blocks then
      // stay inline, which is the same fallback a Host without Agents uses.
      logger?.warn?.('[dsh-im] unable to split the injected context blocks:', error?.message ?? error);
      return decision;
    }
  };
  const disposePreStep = ctx.on('agent/pre-step', listener, { global: true });
  return () => {
    disposePreStep?.();
    disposeDisposed?.();
  };
}
