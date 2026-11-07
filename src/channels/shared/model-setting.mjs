const MAX_PROVIDER_ID_LENGTH = 256;
const MAX_MODEL_ID_LENGTH = 1_024;
const MAX_EFFORT_ID_LENGTH = 256;
const MAX_LABEL_LENGTH = 256;
const UNSAFE_DISPLAY_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const UNSAFE_ID_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function cleanId(value, maxLength) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > maxLength || UNSAFE_ID_TEXT.test(id)) return '';
  return id;
}

function cleanLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const label = value.replace(UNSAFE_DISPLAY_TEXT, ' ').replace(/\s+/gu, ' ').trim();
  return label ? label.slice(0, MAX_LABEL_LENGTH) : fallback;
}

export const EMPTY_MODEL_CATALOG = Object.freeze({
  groups: Object.freeze([]),
  failures: Object.freeze([]),
});

export function normalizeModelSelection(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const provider = cleanId(value.provider, MAX_PROVIDER_ID_LENGTH);
  const model = cleanId(value.model, MAX_MODEL_ID_LENGTH);
  const reasoningEffort = value.reasoningEffort === undefined
    ? undefined : cleanId(value.reasoningEffort, MAX_EFFORT_ID_LENGTH);
  if (!provider || !model || reasoningEffort === '') return null;
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

export function validateModelSelection(value) {
  if (value == null || value === '') return null;
  const selection = normalizeModelSelection(value);
  if (!selection) {
    const error = new Error('模型无效。');
    error.code = 'model-selection-invalid';
    throw error;
  }
  return selection;
}

export function sameModelSelection(left, right) {
  return left?.provider === right?.provider && left?.model === right?.model
    && left?.reasoningEffort === right?.reasoningEffort;
}

// Harness may resolve an omitted effort to the model's default.
export function confirmsModelSelection(actual, requested) {
  return actual?.provider === requested?.provider && actual?.model === requested?.model
    && (requested?.reasoningEffort === undefined
      || actual?.reasoningEffort === requested.reasoningEffort);
}

function normalizeReasoning(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.efforts)) return undefined;
  const efforts = [];
  const seen = new Set();
  for (const entry of value.efforts) {
    const id = cleanId(entry?.id, MAX_EFFORT_ID_LENGTH);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const description = cleanLabel(entry.description, '');
    efforts.push({ id, name: cleanLabel(entry.name, id), ...(description ? { description } : {}) });
  }
  if (!efforts.length) return undefined;
  const defaultEffort = cleanId(value.defaultEffort, MAX_EFFORT_ID_LENGTH);
  return { efforts, ...(seen.has(defaultEffort) ? { defaultEffort } : {}) };
}

export function modelSelectionId(value) {
  const selection = normalizeModelSelection(value);
  return selection ? `${selection.provider}/${selection.model}` : '';
}

// 「可选模型列表」条目上限：元素是稳定的 `provider/model` id，顺序即展示顺序。
// 上限只约束配置条数，不校验目录里是否真的存在该模型（目录是运行时数据）。
export const MAX_MODEL_OPTIONS = 200;

const MAX_MODEL_OPTION_LENGTH = MAX_PROVIDER_ID_LENGTH + 1 + MAX_MODEL_ID_LENGTH;

/**
 * One stable `provider/model` option id. The provider and model parts reuse the
 * same cleaning rules as a model selection, so an option stored today keeps
 * matching a catalog entry with the identical id later.
 */
export function normalizeModelOption(value) {
  if (typeof value !== 'string') return null;
  const option = value.trim();
  if (!option || option.length > MAX_MODEL_OPTION_LENGTH) return null;
  const separator = option.indexOf('/');
  if (separator <= 0 || separator === option.length - 1) return null;
  const provider = cleanId(option.slice(0, separator), MAX_PROVIDER_ID_LENGTH);
  const model = cleanId(option.slice(separator + 1), MAX_MODEL_ID_LENGTH);
  if (!provider || !model) return null;
  return `${provider}/${model}`;
}

/**
 * Lenient read-side normalization: keep valid options in order, drop invalid
 * ones, deduplicate, cap at MAX_MODEL_OPTIONS. Absent or unusable input reads
 * back as `[]` — an empty list means "no restriction, all models".
 */
export function normalizeModelOptions(value) {
  const options = [];
  if (!Array.isArray(value)) return options;
  const seen = new Set();
  for (const candidate of value) {
    if (options.length >= MAX_MODEL_OPTIONS) break;
    const option = normalizeModelOption(candidate);
    if (!option || seen.has(option)) continue;
    seen.add(option);
    options.push(option);
  }
  return options;
}

/**
 * Strict write-side validation for a stored/persisted options payload: the
 * value must be an array whose every element is a valid option id, without
 * duplicates and within MAX_MODEL_OPTIONS. Duplicates are collapsed (the list
 * is a set of selections, not a multiset); anything structural fails closed.
 */
export function validateModelOptions(value) {
  if (!Array.isArray(value)) {
    const error = new Error('可选模型列表无效。');
    error.code = 'model-options-invalid';
    throw error;
  }
  const options = [];
  const seen = new Set();
  for (const candidate of value) {
    const option = normalizeModelOption(candidate);
    if (!option) {
      const error = new Error('可选模型列表包含无效的模型标识。');
      error.code = 'model-options-invalid';
      throw error;
    }
    if (!seen.has(option)) {
      seen.add(option);
      options.push(option);
    }
  }
  if (options.length > MAX_MODEL_OPTIONS) {
    const error = new Error(`可选模型列表最多包含 ${MAX_MODEL_OPTIONS} 个模型。`);
    error.code = 'model-options-invalid';
    throw error;
  }
  return options;
}

/**
 * 「全部」哨兵：`<provider>/*` 表示该提供商下的全部模型，包括保存配置之后
 * 目录里新增的模型。它沿用普通条目的 `provider/model` 形状，读写两侧的
 * normalize/validate 无需改动；消费侧用 modelOptionsAllowed 谓词展开，而不是
 * 在保存时展开成当时的具体模型 id —— 这正是「新增模型自动补充」的关键。
 */
export const MODEL_OPTION_ALL = '*';

/** 构造一个提供商的「全部」条目 id；provider 非法时返回 null。 */
export function allModelsOptionId(provider) {
  const id = cleanId(provider, MAX_PROVIDER_ID_LENGTH);
  return id ? `${id}/${MODEL_OPTION_ALL}` : null;
}

/** 条目是「全部」哨兵时返回其 provider，否则 null。 */
export function allModelsProviderOf(option) {
  const normalized = normalizeModelOption(option);
  if (!normalized || !normalized.endsWith(`/${MODEL_OPTION_ALL}`)) return null;
  return normalized.slice(0, -(MODEL_OPTION_ALL.length + 1));
}

/**
 * 一条 `provider/model` 是否被「可选模型列表」允许。未配置（null/空数组）=
 * 全部模型；精确命中；或命中该 provider 的「全部」哨兵。`options` 既可以是
 * 原始列表，也可以是已经构造好的 Set（目录裁剪的热路径避免重复归一化）。
 */
export function modelOptionsAllowed(options, provider, model) {
  let allowed;
  if (options instanceof Set) allowed = options;
  else if (Array.isArray(options)) allowed = new Set(normalizeModelOptions(options));
  else return true;
  if (allowed.size === 0) return true;
  const p = cleanId(provider, MAX_PROVIDER_ID_LENGTH);
  const m = cleanId(model, MAX_MODEL_ID_LENGTH);
  if (!p || !m) return false;
  return allowed.has(`${p}/${m}`) || allowed.has(`${p}/${MODEL_OPTION_ALL}`);
}

export function normalizeModelCatalog(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { groups: [], failures: [] };
  }
  const groups = [];
  const seen = new Set();
  for (const candidate of Array.isArray(value.groups) ? value.groups : []) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const provider = cleanId(candidate.id, MAX_PROVIDER_ID_LENGTH);
    if (!provider) continue;
    const models = [];
    for (const entry of Array.isArray(candidate.models) ? candidate.models : []) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const model = cleanId(entry.id, MAX_MODEL_ID_LENGTH);
      if (!model) continue;
      const key = `${provider}\u0000${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const description = cleanLabel(entry.description, '');
      const reasoning = normalizeReasoning(entry.reasoning);
      models.push({
        id: model,
        name: cleanLabel(entry.name, model),
        ...(description ? { description } : {}),
        ...(reasoning ? { reasoning } : {}),
      });
    }
    if (models.length > 0) {
      groups.push({
        id: provider,
        name: cleanLabel(candidate.name, provider),
        models,
      });
    }
  }
  const failures = [];
  for (const candidate of Array.isArray(value.failures) ? value.failures : []) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const id = cleanId(candidate.id, MAX_PROVIDER_ID_LENGTH);
    if (!id) continue;
    failures.push({ id, name: cleanLabel(candidate.name, id) });
  }
  return { groups, failures };
}

export function modelCatalogEntry(catalog, selection) {
  const normalized = normalizeModelSelection(selection);
  if (!normalized) return undefined;
  return normalizeModelCatalog(catalog).groups
    .filter((group) => group.id === normalized.provider)
    .flatMap((group) => group.models).find((model) => model.id === normalized.model);
}

export function modelCatalogHas(catalog, selection) {
  return modelCatalogEntry(catalog, selection) !== undefined;
}

export async function listModelCatalog(harness, options = {}) {
  try {
    if (typeof harness?.listModels !== 'function') return normalizeModelCatalog(null);
    return normalizeModelCatalog(await harness.listModels(options));
  } catch {
    return normalizeModelCatalog(null);
  }
}
