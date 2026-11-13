import { randomUUID } from 'node:crypto';
import { withSessionBindingLock } from './session-binding-lock.mjs';
import { initialSessionTitle } from './session-title.mjs';
import { extractConnectionEvidence, messageDiagnosticError } from './connection-error.mjs';
import { t } from './i18n.mjs';

export const WORKSPACE_SESSION_STALE = 'workspace-session-stale';

function workspaceSessionStaleError() {
  const error = new Error('The conversation workspace changed before the prompt was sent.');
  error.code = WORKSPACE_SESSION_STALE;
  return error;
}

/**
 * Read the conversation's effective-workspace generation. A bot-scoped Harness
 * exposes it; anything else (plain fixtures, older Harnesses) yields null and
 * disables the conversation-level fence without changing existing behavior.
 */
function readConversationGeneration(harness, conversationKey) {
  return typeof harness?.conversationWorkspaceGeneration === 'function'
    ? harness.conversationWorkspaceGeneration(conversationKey) ?? null
    : null;
}

function conversationGenerationMoved(harness, conversationKey, generation) {
  if (generation === null) return false;
  return readConversationGeneration(harness, conversationKey) !== generation;
}

/**
 * Wait for a conversation-level workspace switch that is still committing.
 * An explicit /conv publishes its fence before it persists, so a message that
 * is already in flight must settle on the new workspace instead of resolving a
 * session in the one being left behind.
 */
async function awaitPendingConversationSwitch(harness, conversationKey) {
  if (typeof harness?.pendingConversationWorkspaceSwitch !== 'function') return;
  const pending = harness.pendingConversationWorkspaceSwitch(conversationKey);
  if (pending && typeof pending.then === 'function') await pending.catch(() => undefined);
}

function workspaceSession(harness, sessionId, conversationKey) {
  if (typeof harness.workspaceSession === 'function') {
    return conversationKey
      ? harness.workspaceSession(sessionId, conversationKey)
      : harness.workspaceSession(sessionId);
  }
  const session = {
    sessionId,
    sessionExists: (...args) => harness.sessionExists(sessionId, ...args),
    models: (...args) => harness.getSessionModels(sessionId, ...args),
    selectModel: (...args) => harness.selectSessionModel(sessionId, ...args),
    isRunning: (...args) => harness.isSessionRunning(sessionId, ...args),
    hasActiveTurn: (...args) => harness.hasActiveTurn(sessionId, ...args),
    stopActiveTurn: (...args) => harness.stopActiveTurn(sessionId, ...args),
    stopDeferredTurn: (...args) => harness.stopDeferredTurn?.(sessionId, ...args) ?? false,
    steerActiveTurn: (...args) => harness.steerActiveTurn(sessionId, ...args),
    ask: (...args) => harness.ask(sessionId, ...args),
  };
  if (typeof harness.renameSession === 'function') {
    session.renameTitle = (...args) => harness.renameSession(sessionId, ...args);
  }
  return Object.freeze(session);
}

async function sessionExists(session, options) {
  return options === undefined
    ? session.sessionExists()
    : session.sessionExists(options);
}

async function createSession(harness, options) {
  return options === undefined
    ? harness.createSession()
    : harness.createSession(options);
}

/**
 * Resolve, persist, and ask through a session that belongs to the bot's
 * current workspace. A concurrent workspace switch invalidates the scoped
 * session and retries before any prompt is sent to the stale session.
 *
 * `titleText` names the conversation title when the prompt itself is not the
 * user's own words -- a batch submission composes dsh-im's framing sentence and
 * message labels into one prompt, and only the collected text may name the
 * conversation.
 *
 * `sourceGuidance` is the guidance the channel's captured enhancement settings
 * applied, carried to the Host out of band so it can materialize it as session
 * prompt context. It is never re-derived from the prompt, which also carries
 * whatever the user typed.
 *
 * A title staged by `/new <标题>` (state.pendingSessionTitle) names the next
 * new Session this conversation creates. It outranks `initialTitle`, works
 * without contextEnhanced, is consumed by exactly one committed creation, and
 * a stale-workspace retry keeps it so the retry applies it again.
 */
export async function askInWorkspaceSession({
  harness,
  state,
  key,
  text,
  content,
  prepareContent,
  titleText,
  sourceGuidance,
  contextEnhanced = false,
  createOptions,
  existsOptions,
  askOptions,
  deferredDelivery,
  onNotice,
}) {
  const initialTitle = contextEnhanced
    ? initialSessionTitle({
        text: titleText ?? text,
        content,
        files: typeof askOptions === 'object' ? askOptions?.files : undefined,
      })
    : null;
  const pendingSessionTitle = typeof state?.pendingSessionTitle === 'function'
    ? state.pendingSessionTitle(key) : null;
  const renameSignal = createOptions?.signal
    ?? (typeof askOptions === 'object' ? askOptions?.signal : undefined);
  const renameOptions = renameSignal ? { signal: renameSignal } : undefined;
  let unreadableSessionId;
  while (true) {
    // F3：本轮是否新写入了绑定（新建会话并 setSession 成功）。新建绑定后
    // 首条 ask 就失败时，绑定是死的——最终失败路径上清除它让下条消息重建；
    // 既有会话仅本次失败则保留绑定，只记日志。每轮重置：stale 重试复用
    // 既有绑定（或切换方刚写入的新绑定）时绝不能误清。
    let bindingWrittenHere = false;
    const diagnostic = { stage: 'session.prepare', submissionState: 'not-submitted' };
    let dsBotSession = false;
    try {
      const binding = await withSessionBindingLock(state, key, async () => {
        await awaitPendingConversationSwitch(harness, key);
        const dsBotSessionId = await harness.resolveDsBotSession?.(key);
        dsBotSession = Boolean(dsBotSessionId);
        let sessionId = dsBotSessionId || state.sessionFor(key);
        diagnostic.sessionId = sessionId;
        let session = sessionId ? workspaceSession(harness, sessionId, key) : null;
        const replacingUnreadable = sessionId && sessionId === unreadableSessionId;
        if (!session || replacingUnreadable || !(await sessionExists(session, existsOptions))) {
          if (dsBotSessionId) {
            throw Object.assign(new Error('DS Bot 的当前会话不可用。'), { code: 'ds-bot-unavailable' });
          }
          // Name the Session here and bind it *before* creating it. Prompt
          // assembly runs inside creation, and a subscriber that resolves the
          // conversation by session id can only answer if the conversation owns
          // the id by then.
          // A Harness that accepts a caller-chosen id lets the binding exist
          // before the Session does; anything else keeps the old order.
          const plannedSessionId = harness?.canChooseSessionId === true ? `session-${randomUUID()}` : null;
          const previousSessionId = plannedSessionId === null ? null : state.sessionFor(key) ?? null;
          if (plannedSessionId !== null && await state.setSession(key, plannedSessionId) === false) return null;
          try {
            sessionId = await createSession(harness, {
              conversationKey: key,
              ...(plannedSessionId === null ? {} : { sessionId: plannedSessionId }),
              ...(createOptions ?? {}),
            });
          } catch (error) {
            // The binding must not outlive a Session that was never created, and a
            // failed replacement must leave the previous binding in place.
            if (plannedSessionId !== null) {
              if (previousSessionId === null) await state.clearSession?.(key);
              else await state.setSession(key, previousSessionId);
            }
            throw error;
          }
          diagnostic.sessionId = sessionId;
          if (plannedSessionId === null) {
            if (await state.setSession(key, sessionId) === false) return null;
          } else if (sessionId !== plannedSessionId && await state.setSession(key, sessionId) === false) {
            return null;
          }
          // F3：plannedSessionId === null 分支同样可能是「本次新写入」——
          // 旧值绑定在上一次调用中留下，本次覆盖成功即视为新写入，失败时
          // 一并清理，避免死绑定滞留旧值。plannedSessionId !== null 且命中
          // 预定 id 时绑定也在本次写入（152 行），同样算新写入。
          bindingWrittenHere = true;
          // Binding committed: capture the conversation's effective-workspace
          // generation together with the session, so the prompt below is fenced
          // against a conversation switch that only commits after the bind.
          const conversationGeneration = readConversationGeneration(harness, key);
          session = workspaceSession(harness, sessionId, key);
          const title = pendingSessionTitle ?? initialTitle;
          if (title && typeof session.renameTitle === 'function') {
            try {
              await session.renameTitle(title, renameOptions);
            } catch (error) {
              if (error?.code === WORKSPACE_SESSION_STALE || renameOptions?.signal?.aborted) {
                throw error;
              }
              console.warn('[dsh-im] unable to set the initial Session title:', error?.message ?? error);
            }
          }
          // A switch that committed while the title was being set has already
          // cleared the mapping and must not receive this prompt.
          if (conversationGenerationMoved(harness, key, conversationGeneration)) {
            throw workspaceSessionStaleError();
          }
          // The staged title is spent by exactly one committed creation; the
          // stale paths above leave it staged for the retry.
          if (pendingSessionTitle) await state.clearPendingSessionTitle?.(key);
          return { sessionId, session, recovered: replacingUnreadable };
        }
        return { sessionId, session };
      });
      if (!binding) continue;
      diagnostic.sessionId = binding.sessionId;
      if (binding.recovered) {
        await onNotice?.(t('绑定会话的日志已损坏，已切换到新会话并继续处理本条消息。原会话记录已保留，历史上下文不会自动带入。'));
      }
      diagnostic.stage = 'prompt.prepare';
      const artifacts = [];
      const originalOnArtifact = typeof askOptions === 'object'
        && typeof askOptions?.onArtifact === 'function'
        ? askOptions.onArtifact
        : null;
      const artifactOptions = typeof askOptions === 'number'
        ? { timeoutMs: askOptions }
        : { ...askOptions };
      // The guidance the channel's captured settings applied, carried out of
      // band so the Host never has to read configuration out of the prompt.
      artifactOptions.sourceGuidance = sourceGuidance;
      artifactOptions.onArtifact = async (artifact) => {
        artifacts.push(artifact);
        await originalOnArtifact?.(artifact);
      };
      let answer;
      // Prepare session-dependent context after binding, outside the binding
      // lock. A stale-workspace retry must prepare it for the new session too.
      const prompt = prepareContent
        ? await prepareContent({ sessionId: binding.sessionId, content, text })
        : content ?? text;
      try {
        // An alternate Harness adapter may not supply finer ask() diagnostics.
        // A2：提交状态不由这里预置——真实 stage/submissionState 以
        // harness-client #ask 冒泡的诊断为准（prompt.submit/reply.wait、
        // accepted/unknown）；alternate adapter 未提供更细诊断时保持
        // not-submitted 的保守口径，「消息已尝试提交…」文案只在提交请求
        // 确实发出过后才可能出现。
        diagnostic.stage = 'operation';
        answer = await binding.session.ask(prompt, artifactOptions);
      } catch (error) {
        if (error?.code === 'harness-reply-timeout' && deferredDelivery) {
          try {
            const { coordinator, ...destination } = deferredDelivery();
            await coordinator.trackTimeout(error, { ...destination, key, sessionId: binding.sessionId });
          } catch (registrationError) {
            console.warn('[dsh-im] unable to persist deferred delivery:', registrationError.message);
          }
        }
        throw error;
      }
      return {
        sessionId: binding.sessionId,
        answer,
        ...(artifacts.length > 0 ? { artifacts } : {}),
      };
    } catch (error) {
      const failure = messageDiagnosticError(error, diagnostic);
      // Retry once, only with positive evidence that no prompt was submitted.
      // The binding lock rechecks identity so a concurrent /new or workspace
      // switch cannot be overwritten by recovery of the previous Session.
      // A2 之后 stage='operation' 是本层 ask 包装的标记：alternate adapter
      // 的提交状态真的未知（没有更细诊断），not-submitted 只是默认假设，
      // 绝不据此重发；只有 harness-client 冒泡的真实阶段（prompt.prepare 等）
      // 携带的 not-submitted 才构成「确认未提交」的正面证据。
      const evidence = extractConnectionEvidence(failure).details;
      if (!unreadableSessionId && !dsBotSession && diagnostic.sessionId
        && error?.code === 'session-unreadable'
        && !renameSignal?.aborted && !existsOptions?.signal?.aborted
        && evidence.submissionState === 'not-submitted'
        && evidence.stage !== 'operation') {
        unreadableSessionId = diagnostic.sessionId;
        continue;
      }
      if (error?.code !== WORKSPACE_SESSION_STALE) {
        // F3 死绑定清理：只清「本次新写入 且 提交前就失败（not-submitted，
        // 会话没有任何提交痕迹）且非回复超时」的绑定，让下一条消息重建；
        // harness-reply-timeout 意味着提交已接受、deferred 兜底可能稍后按
        // 绑定投递结果（deferred coordinator 的 bound 检查按绑定放行），清了
        // 绑定会让后台结果无人认领；已提交（accepted/unknown）同样保留。
        // 宁保守勿误清：清错了会让超时后的恢复投递永远找不到会话。既有
        // 会话仅本次失败同样保留绑定，只记宿主日志。stale 的 continue 不进
        // 这里——切换方可能刚写入新绑定，绝不能误清。alternate adapter 的
        // not-submitted 是默认假设（未提交证据不足），同样不清理。
        if (bindingWrittenHere
          && evidence.submissionState === 'not-submitted'
          && evidence.stage !== 'operation'
          && error?.code !== 'harness-reply-timeout'
          && typeof state?.clearSession === 'function') {
          try {
            await state.clearSession(key);
            console.warn(`[dsh-im] session-binding cleared [${JSON.stringify({
              event: 'binding-clear', scene: 'workspace-session', stage: 'ask-failed',
              conversationKey: key, sessionId: diagnostic.sessionId,
              code: error?.code ?? 'unknown', time: new Date().toISOString(),
            })}]`);
          } catch (clearError) {
            console.warn('[dsh-im] unable to clear the just-created session binding:',
              clearError?.message ?? String(clearError));
          }
        } else if (diagnostic.sessionId) {
          console.warn(`[dsh-im] ask failed on an existing bound session; binding kept [${JSON.stringify({
            event: 'binding-kept', scene: 'workspace-session', stage: 'ask-failed',
            conversationKey: key, sessionId: diagnostic.sessionId,
            code: error?.code ?? 'unknown', time: new Date().toISOString(),
          })}]`);
        }
        throw failure;
      }
    }
  }
}
