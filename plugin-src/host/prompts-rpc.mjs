import { registerManagementRpc } from '../management-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';
import {
  COMPLETION_SUMMARY_SKILL,
  COMPLETION_SUMMARY_SKILL_NAME,
} from './completion-summary-skill.mjs';
import { outboundArtifactToolMeta } from '../../src/channels/shared/semantic/artifact.mjs';
import { groupHistoryToolsMeta } from '../../src/channels/shared/group-history-access.mjs';

export const PROMPTS_RPC_CHANNEL = '/dsh-im-prompts';
export const PROMPTS_ENDPOINTS = Object.freeze({ get: 'prompts.get' });

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
 * preferred, built-in constant as the floor) plus the tool list with only
 * name/description/parameters — never execute.
 */
export function createPromptsHandler(ctx, { skillName = COMPLETION_SUMMARY_SKILL_NAME, logger } = {}) {
  return async (endpoint, payload, signal) => {
    if (endpoint !== PROMPTS_ENDPOINTS.get || !isRecord(payload) || Object.keys(payload).length > 0) {
      return {
        ok: false,
        error: { code: 'bad-request', message: 'Invalid prompts request.', details: {} },
      };
    }
    try {
      const skill = await liveSkill(ctx, skillName, logger);
      return {
        ok: true,
        value: {
          skill: skillPayload(skill ?? COMPLETION_SUMMARY_SKILL),
          tools: toolsMeta(),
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

export function installPromptsRpc(ctx, { authority, skillName = COMPLETION_SUMMARY_SKILL_NAME, logger } = {}) {
  return registerManagementRpc(
    ctx,
    PROMPTS_RPC_CHANNEL,
    createPromptsHandler(ctx, { skillName, logger }),
    { authority: resolveRpcAuthority(authority) },
  );
}
