import { registerManagementRpc } from '../management-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';
import {
  COMPLETION_SUMMARY_SKILL,
  COMPLETION_SUMMARY_SKILL_NAME,
} from './completion-summary-skill.mjs';
import { outboundArtifactToolMeta } from '../../src/channels/shared/semantic/artifact.mjs';
import { groupHistoryToolsMeta } from '../../src/channels/shared/group-history-access.mjs';
import {
  IM_DEFAULT_PROMPT_MAX_LENGTH,
  IM_DEFAULT_PROMPT_TEXT,
} from '../../src/channels/shared/im-default-prompt.mjs';

export const PROMPTS_RPC_CHANNEL = '/dsh-im-prompts';
export const PROMPTS_ENDPOINTS = Object.freeze({
  get: 'prompts.get',
  setDefaultPrompt: 'prompts.setDefaultPrompt',
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 稳定错误形状：Host 只回 code（+ 英文定位串），用户可见句子留在客户端。 */
function refusal(code, message) {
  return { ok: false, error: { code, message, details: {} } };
}

/**
 * 「IM 默认系统提示词」的管理视图形状：当前值、默认值、长度上限。存档缺失
 * （老版本、嵌入式宿主、单测夹具）时按产品默认值回答，页面永远有东西可编辑。
 */
function defaultPromptPayload(store) {
  const text = typeof store?.text === 'function' ? store.text() : IM_DEFAULT_PROMPT_TEXT;
  return {
    text: typeof text === 'string' ? text : IM_DEFAULT_PROMPT_TEXT,
    defaultText: IM_DEFAULT_PROMPT_TEXT,
    maxLength: IM_DEFAULT_PROMPT_MAX_LENGTH,
  };
}

/**
 * `prompts.setDefaultPrompt` 的严格载荷：恰好一个 `text` 字符串键。多余键、
 * 非字符串、超长都是 bad-request——静默忽略多余键会让客户端以为自己保存了
 * 别的东西，超长则必须让读者知道没保存成功。
 */
function defaultPromptTextPayload(payload) {
  if (!isRecord(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== 'text') return null;
  const text = payload.text;
  if (typeof text !== 'string' || text.length > IM_DEFAULT_PROMPT_MAX_LENGTH) return null;
  return text;
}

/** Only the model-facing metadata crosses the RPC; execute stays server-side. */
function toolMeta(tool) {
  return {
    name: typeof tool?.name === 'string' ? tool.name : null,
    description: typeof tool?.description === 'string' ? tool.description : null,
    parameters: isRecord(tool?.parameters) ? tool.parameters : null,
  };
}

/** The three tools a dsh-im session may call, read live from their definitions. */
function toolsMeta() {
  return [outboundArtifactToolMeta(), ...groupHistoryToolsMeta()].map(toolMeta);
}

/**
 * Normalize whichever skill definition answered into the exact shape the
 * settings page renders, so a host that carries extra fields cannot leak them.
 */
function skillPayload(skill) {
  const invocation = isRecord(skill?.invocation) ? skill.invocation : {};
  return {
    name: typeof skill?.name === 'string' ? skill.name : COMPLETION_SUMMARY_SKILL_NAME,
    description: typeof skill?.description === 'string' ? skill.description : COMPLETION_SUMMARY_SKILL.description,
    whenToUse: typeof skill?.whenToUse === 'string' ? skill.whenToUse : COMPLETION_SUMMARY_SKILL.whenToUse,
    content: typeof skill?.content === 'string' ? skill.content : COMPLETION_SUMMARY_SKILL.content,
    source: typeof skill?.source === 'string' ? skill.source : COMPLETION_SUMMARY_SKILL.source,
    invocation: {
      modelInvocable: invocation.modelInvocable ?? COMPLETION_SUMMARY_SKILL.invocation.modelInvocable,
      userInvocable: invocation.userInvocable ?? COMPLETION_SUMMARY_SKILL.invocation.userInvocable,
    },
  };
}

/**
 * Read the skill the way it is registered right now. dsh-skill's `get()` is
 * async; a host that instead exposes a synchronous lookup is honored too, so
 * both shapes are awaited/accepted here. Anything missing, unregistered or
 * throwing falls back to the built-in definition with a logged warning — the
 * page must always render something truthful, never an empty panel.
 */
async function liveSkill(ctx, skillName, logger) {
  const skills = ctx?.reflect?.get?.('skills');
  if (typeof skills?.get !== 'function') return null;
  try {
    const candidate = skills.get(skillName);
    const resolved = candidate && typeof candidate.then === 'function' ? await candidate : candidate;
    return isRecord(resolved) ? resolved : null;
  } catch (error) {
    logger?.warn?.(`[dsh-im] prompts.get fell back to the built-in skill definition for "${skillName}" [${error?.code ?? error?.name}]`, error);
    return null;
  }
}

/**
 * Answer the prompts page: the completion-summary skill (live registration
 * preferred, built-in constant as the floor), the tool list with only
 * name/description/parameters — never execute — and the global default system
 * prompt (`prompts.setDefaultPrompt` edits it).
 */
export function createPromptsHandler(
  ctx,
  { skillName = COMPLETION_SUMMARY_SKILL_NAME, logger, defaultPrompt = null } = {},
) {
  return async (endpoint, payload, signal) => {
    if (endpoint === PROMPTS_ENDPOINTS.setDefaultPrompt) {
      const text = defaultPromptTextPayload(payload);
      if (text === null) return refusal('bad-request', 'Invalid prompts request.');
      if (typeof defaultPrompt?.set !== 'function') {
        // 没有存档（嵌入式宿主/老装配）：明确说不支持，而不是假装保存成功。
        return refusal('prompts-unavailable', 'The default prompt store is unavailable.');
      }
      try {
        defaultPrompt.set(text);
        // 保存即落盘：用户点「保存」之后就该经得住重启，不等 debounce 窗口。
        await defaultPrompt.flush?.();
        return { ok: true, value: defaultPromptPayload(defaultPrompt) };
      } catch (error) {
        logger?.warn?.(`[dsh-im] prompts.setDefaultPrompt failed [${error?.code ?? error?.name}]`, error);
        return refusal('prompts-unavailable', error?.message || 'The default prompt could not be saved.');
      }
    }
    if (endpoint !== PROMPTS_ENDPOINTS.get || !isRecord(payload) || Object.keys(payload).length > 0) {
      return refusal('bad-request', 'Invalid prompts request.');
    }
    try {
      const skill = await liveSkill(ctx, skillName, logger);
      return {
        ok: true,
        value: {
          skill: skillPayload(skill ?? COMPLETION_SUMMARY_SKILL),
          tools: toolsMeta(),
          defaultPrompt: defaultPromptPayload(defaultPrompt),
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'prompts-unavailable',
          message: error?.message || 'Skill definitions are unavailable.',
          details: {},
        },
      };
    }
  };
}

export function installPromptsRpc(
  ctx,
  { authority, skillName = COMPLETION_SUMMARY_SKILL_NAME, logger, defaultPrompt = null } = {},
) {
  return registerManagementRpc(
    ctx,
    PROMPTS_RPC_CHANNEL,
    createPromptsHandler(ctx, { skillName, logger, defaultPrompt }),
    { authority: resolveRpcAuthority(authority) },
  );
}
