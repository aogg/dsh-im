import { t } from './i18n.mjs';

/** Matches DeepSeek Harness agent-preset directory ids. */
export const AGENT_PRESET_ID = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 内置预设（dsh 出厂四件套）的显示名不在宿主名录里：registry 的 list() 对这
 * 四行只发布 id（无 name 字段），dsh 网页端的名字来自客户端本地化表
 * （dsh-client-ui-agent-preset 的 presetDisplayText/BUILT_IN_PRESET_KEYS，
 * 中文文案为「标准模式 / PTC 模式 / 极简模式 / 创造模式」，与该表逐字节
 * 一致）。这里经 t() 镜像同一解析：各语言显示 dsh 界面同款名字，而不是把
 * 英文 id 当标签漏进 IM 菜单。声明了 name 的条目不经过此表（与 dsh 的
 * 「声明自带名字时归声明所有」一致）；name/label 都缺失时才回退到这里。
 */
function builtInPresetLabel(id) {
  switch (id) {
    case 'standard': return t('标准模式');
    case 'ptc': return t('PTC 模式');
    case 'minimal': return t('极简模式');
    case 'cordis': return t('创造模式');
    default: return null;
  }
}

export const EMPTY_AGENT_PRESET_CATALOG = Object.freeze({
  defaultId: '',
  items: Object.freeze([]),
});

export function normalizeAgentPresetId(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return AGENT_PRESET_ID.test(id) ? id : null;
}

export function validateAgentPresetId(value) {
  if (value == null || value === '') return null;
  const id = normalizeAgentPresetId(value);
  if (!id) {
    const error = new Error(t('Agent Preset 无效。'));
    error.code = 'agent-preset-invalid';
    throw error;
  }
  return id;
}

function catalogItem(value) {
  if (typeof value === 'string') {
    const id = normalizeAgentPresetId(value);
    return id ? { id, label: builtInPresetLabel(id) ?? id } : null;
  }
  if (!value || typeof value !== 'object') return null;
  if (value.broken !== undefined) return null;
  const id = normalizeAgentPresetId(value.id);
  if (!id) return null;
  const label = typeof value.name === 'string' && value.name.trim()
    ? value.name.trim().slice(0, 128)
    : typeof value.label === 'string' && value.label.trim()
      ? value.label.trim().slice(0, 128)
      : builtInPresetLabel(id) ?? id;
  return { id, label };
}

export function normalizeAgentPresetCatalog(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { defaultId: '', items: [] };
  }
  const items = [];
  const seen = new Set();
  for (const entry of Array.isArray(value.items) ? value.items : []) {
    const item = catalogItem(entry);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return {
    defaultId: normalizeAgentPresetId(value.defaultId) ?? '',
    items,
  };
}

export async function listAgentPresetCatalog(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
    if (!service || typeof service.list !== 'function') return { defaultId: '', items: [] };
    const listed = await service.list();
    return normalizeAgentPresetCatalog({
      defaultId: typeof service.defaultId === 'string' ? service.defaultId : '',
      items: Array.isArray(listed) ? listed : [],
    });
  } catch {
    return { defaultId: '', items: [] };
  }
}
