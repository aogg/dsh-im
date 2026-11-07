import * as React from 'react';

import {
  MAX_MODEL_OPTIONS,
  allModelsOptionId,
  normalizeModelCatalog,
  normalizeModelOptions,
} from '../../src/channels/shared/model-setting.mjs';
import { h, localizeText, localizeTemplate } from './i18n.js';

export const MODEL_OPTIONS_GET_ENDPOINT = 'bot.model-options.get';
export const MODEL_OPTIONS_SET_ENDPOINT = 'bot.model-options.set';

// 单个提供商展开后先渲染这么多模型，其余按需「显示更多」。目录可能有几百个
// 模型，全部展开时也保持首屏节点数可控。
const MODEL_ROWS_PAGE = 40;

function unwrapRpcResult(result) {
  if (result?.ok === true) return result.value;
  if (result?.ok === false) {
    const error = new Error(result.error?.message || '请求失败，请稍后重试。');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}

function chevron(open) {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true,
    className: 'dim-modelProviderChevron',
    style: open ? { transform: 'rotate(90deg)' } : undefined,
  }, h('path', { d: 'm6 4 4 4-4 4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 }));
}

/**
 * 提供商级开关：勾选 = 该提供商全部模型都可选，取消 = 该提供商全部不可选。
 * 只选中了部分模型时置为 indeterminate，视觉上是「部分选中」；此时点击开关
 * 会补齐成全部选中。原生 checkbox 的 indeterminate 只能经 ref 设置。
 */
function ProviderSwitch({ checked, mixed, disabled, label, onToggle }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(mixed);
  }, [mixed]);
  return h('input', {
    ref,
    type: 'checkbox',
    role: 'switch',
    className: 'dim-contextSwitch',
    checked,
    disabled,
    'aria-label': label,
    onChange: () => onToggle(),
  });
}

/**
 * 组内复选框（模型行与「全部」行共用）。verify-package 对本文件里的
 * 可勾选输入模板数量有严格自检，两种行必须复用同一处模板。
 */
function ModelOptionCheckbox({ checked, disabled, label, onChange, className = 'dim-modelOptionCheck' }) {
  return h('input', {
    type: 'checkbox',
    className,
    checked,
    disabled,
    onChange,
    'aria-label': label,
  });
}

/**
 * 机器人设置「通用」页签的「可选模型」区块：按 Provider 分组，提供商级开关
 * 一键放行/排除整个提供商，组内仍可逐个勾选。每组额外提供「全部」选项
 * （`<provider>/*` 哨兵），勾选后该提供商以后新增的模型自动可选，无需回来
 * 补勾。未勾选任何模型 = 未配置 = 全部模型可见；保存经 delivery RPC
 * （bot.model-options.set）落到 bot workspace store，由服务端在所有模型入口
 * 强制生效（含保存后新增的模型）。
 *
 * 提供商组默认收起（只渲染组头和计数），需要时展开；搜索、只看已选会自动
 * 平铺匹配结果，避免模型很多时把设置页拉成一条长列表。
 */
export function ModelOptionsSettingsPage({ account, catalog, rpcCall, onSaved }) {
  const sections = React.useMemo(() => {
    const normalized = normalizeModelCatalog(catalog);
    return normalized.groups.map((group) => ({
      id: group.id,
      name: group.name,
      models: group.models.map((model) => ({
        id: `${group.id}/${model.id}`,
        name: model.name,
        description: model.description ?? `${group.id}/${model.id}`,
      })),
    }));
  }, [catalog]);
  const allIds = React.useMemo(
    () => sections.flatMap((group) => group.models.map((model) => model.id)),
    [sections],
  );
  const mounted = React.useRef(true);
  const inFlight = React.useRef(false);
  const [selected, setSelected] = React.useState(null);
  const [savedModels, setSavedModels] = React.useState(null);
  const [phase, setPhase] = React.useState('loading');
  const [error, setError] = React.useState(null);
  const [feedback, setFeedback] = React.useState(null);
  const [saving, setSaving] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [expanded, setExpanded] = React.useState(() => new Set());
  const [revealed, setRevealed] = React.useState(() => new Set());
  const [selectedOnly, setSelectedOnly] = React.useState(false);

  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = React.useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPhase('loading');
    setError(null);
    setFeedback(null);
    try {
      // 以服务端当前配置为基线；卡片快照里的 account.modelOptions 只作兜底，
      // 避免打开设置页前别人刚改过配置导致勾选框展示旧值。
      let models = null;
      try {
        const value = unwrapRpcResult(await rpcCall(MODEL_OPTIONS_GET_ENDPOINT, {
          botId: account.botId,
        }));
        models = Array.isArray(value?.models) ? value.models : null;
      } catch (loadError) {
        if (loadError?.code === 'capability-unavailable') throw loadError;
        models = null;
      }
      if (!Array.isArray(models) && Array.isArray(account.modelOptions)) {
        models = account.modelOptions;
      }
      if (!mounted.current) return;
      const normalized = normalizeModelOptions(models);
      setSelected(new Set(normalized));
      setSavedModels(normalized);
      setPhase('ready');
    } catch (caught) {
      if (!mounted.current) return;
      setError(caught?.message ?? localizeText('无法读取可选模型，请稍后重试。'));
      setPhase('error');
    } finally {
      inFlight.current = false;
    }
  }, [account.botId, account.modelOptions, rpcCall]);

  React.useEffect(() => {
    if (typeof rpcCall !== 'function') {
      setPhase('error');
      setError(localizeText('机器人设置暂不可用，请稍后重试。'));
      return;
    }
    void load();
  }, [load, rpcCall]);

  // 搜索或「只看已选」会改变可见集合，之前「显示更多」的展开量不再适用。
  React.useEffect(() => {
    setRevealed(new Set());
  }, [query, selectedOnly]);

  const dirty = React.useMemo(() => {
    if (!selected || !savedModels) return false;
    if (selected.size !== savedModels.length) return true;
    return savedModels.some((id) => !selected.has(id));
  }, [savedModels, selected]);

  const allIdFor = (group) => allModelsOptionId(group.id);
  const isAllOn = (group) => Boolean(selected?.has(allIdFor(group)));
  const modelChecked = (group, model) => isAllOn(group) || Boolean(selected?.has(model.id));

  const toggle = (id, checked, group) => {
    // 「全部」开启时组内模型行不可改动：先取消「全部」再逐个选择。
    if (group && isAllOn(group)) return;
    setSelected((current) => {
      if (!current) return current;
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
    setFeedback(null);
  };

  /**
   * 「全部」行：勾选后只保留 `<provider>/*` 哨兵（清掉该组冗余的显式 id），
   * 服务端据此把以后新增的模型也自动纳入；取消时把当前目录里的模型全部显式
   * 勾选，保留原有可见范围，便于继续逐个调整。
   */
  const toggleAll = (group, checked) => {
    setSelected((current) => {
      if (!current) return current;
      const next = new Set(current);
      const allId = allIdFor(group);
      if (checked) {
        for (const model of group.models) next.delete(model.id);
        next.add(allId);
      } else {
        next.delete(allId);
        for (const model of group.models) next.add(model.id);
      }
      return next;
    });
    setFeedback(null);
  };

  const groupSelection = (group) => {
    if (isAllOn(group)) return { count: group.models.length, all: true };
    const count = group.models.reduce((total, model) => (
      selected?.has(model.id) ? total + 1 : total), 0);
    return { count, all: group.models.length > 0 && count === group.models.length };
  };

  const toggleGroup = (group) => {
    setSelected((current) => {
      if (!current) return current;
      const next = new Set(current);
      const allId = allIdFor(group);
      const allOn = current.has(allId);
      const count = group.models.reduce((total, model) => (
        current.has(model.id) ? total + 1 : total), 0);
      const fullySelected = allOn || (group.models.length > 0 && count === group.models.length);
      if (fullySelected) {
        next.delete(allId);
        for (const model of group.models) next.delete(model.id);
      } else {
        // 提供商开关保持「显式勾选当前全部模型」的历史语义；「全部」哨兵由
        // 组内额外的「全部」行单独提供。
        next.delete(allId);
        for (const model of group.models) next.add(model.id);
      }
      return next;
    });
    setFeedback(null);
  };

  const toggleExpanded = (id) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const save = async () => {
    if (!selected || saving || inFlight.current) return;
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      // 目录顺序即各模型入口的展示顺序：先按目录顺序，目录里没有的（配置时
      // 目录缺失）保持在末尾，避免全选/开关切换后顺序随机。
      const known = allIds.filter((id) => selected.has(id));
      const knownSet = new Set(known);
      const models = [...known, ...[...selected].filter((id) => !knownSet.has(id))];
      const value = unwrapRpcResult(await rpcCall(MODEL_OPTIONS_SET_ENDPOINT, {
        botId: account.botId,
        models,
      }));
      if (!mounted.current) return;
      const saved = normalizeModelOptions(value?.models);
      setSelected(new Set(saved));
      setSavedModels(saved);
      setFeedback(value?.defaultModelMerged === true
        ? localizeText('可选模型已保存；当前默认模型不在列表内，已自动保留。')
        : localizeText('可选模型已保存。'));
      onSaved?.(saved);
    } catch (caught) {
      if (mounted.current) {
        setError(caught?.message ?? localizeText('可选模型保存失败，请稍后重试。'));
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const filtering = normalizedQuery !== '' || selectedOnly;

  // 可见提供商/模型：搜索命中提供商名时展示整组，只命中模型时展示命中的模型；
  // 「只看已选」只保留有勾选的提供商与勾选中的模型。
  const visibleGroups = React.useMemo(() => {
    const matched = [];
    for (const group of sections) {
      const nameHit = normalizedQuery !== ''
        && (group.name.toLowerCase().includes(normalizedQuery)
          || group.id.toLowerCase().includes(normalizedQuery));
      let models = group.models;
      if (normalizedQuery !== '' && !nameHit) {
        models = models.filter((model) => model.id.toLowerCase().includes(normalizedQuery)
          || model.name.toLowerCase().includes(normalizedQuery)
          || model.description.toLowerCase().includes(normalizedQuery));
      }
      // 「全部」哨兵覆盖整组：只看已选时整组都算已选，不把组过滤掉。
      const allOn = Boolean(selected?.has(allModelsOptionId(group.id)));
      if (selectedOnly && !allOn) models = models.filter((model) => selected?.has(model.id));
      if (normalizedQuery !== '' && !nameHit && models.length === 0) continue;
      if (selectedOnly && models.length === 0 && !allOn) continue;
      matched.push({ id: group.id, name: group.name, models, nameHit });
    }
    return matched;
  }, [sections, normalizedQuery, selectedOnly, selected]);

  if (phase === 'loading') {
    return h('section', { className: 'dim-botGeneralSettings', 'aria-busy': 'true' },
      h('p', { className: 'dim-targetFeedback' }, localizeText('正在读取可选模型…')));
  }
  if (phase === 'error') {
    return h('section', { className: 'dim-botGeneralSettings' },
      h('div', { className: 'dim-deliverySectionHeading' },
        h('div', null,
          h('h3', null, localizeText('可选模型')),
          h('p', null, localizeText('未配置时该机器人所有模型入口显示全部模型。')))),
      h('p', { className: 'dim-targetFeedback', 'data-tone': 'error', role: 'alert' }, error),
      h('div', { className: 'dim-accessActions' },
        h('button', {
          type: 'button', className: 'dim-deliveryButton', onClick: () => void load(),
        }, localizeText('重新读取'))));
  }

  const selectedCount = selected ? selected.size : 0;
  const configured = savedModels !== null && savedModels.length > 0;
  const allExpanded = visibleGroups.length > 0
    && visibleGroups.every((group) => expanded.has(group.id));
  const toggleAllExpanded = () => {
    setExpanded(allExpanded
      ? new Set()
      : new Set(visibleGroups.map((group) => group.id)));
  };
  const isOpen = (group) => filtering || expanded.has(group.id);
  const visibleModels = (group) => {
    if (!isOpen(group)) return [];
    return revealed.has(group.id) ? group.models : group.models.slice(0, MODEL_ROWS_PAGE);
  };

  return h('section', {
    className: 'dim-botGeneralSettings',
    'aria-label': localizeText('可选模型'),
    'aria-busy': saving,
  },
  h('div', { className: 'dim-deliverySectionHeading' },
    h('div', null,
      h('h3', null, localizeText('可选模型')),
      h('p', null, localizeText('勾选后，该机器人的所有模型选择入口只显示列表内的模型；未配置或全部取消时显示全部模型。')),
      h('p', { className: 'dim-targetFeedback', role: 'status' }, configured
        ? localizeTemplate('已配置 {count} 个可选模型。', { count: String(savedModels.length) })
        : localizeText('未配置：全部模型可见。'),
        dirty ? ' ' + localizeText('有未保存的更改。') : '')),
    h('div', { className: 'dim-accessActions' },
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        disabled: saving || allIds.length === 0
          || Boolean(selected && selected.size === allIds.length),
        onClick: () => { setSelected(new Set(allIds)); setFeedback(null); },
        'aria-label': localizeText('全选可选模型'),
      }, localizeText('全选')),
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        disabled: saving || selectedCount === 0,
        onClick: () => { setSelected(new Set()); setFeedback(null); },
        'aria-label': localizeText('清空可选模型'),
      }, localizeText('清空')),
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        'data-kind': 'primary',
        disabled: saving || !dirty,
        onClick: () => void save(),
        'aria-label': localizeText('保存可选模型'),
      }, saving ? localizeText('正在保存…') : localizeText('保存')))),
  allIds.length === 0
    ? h('p', { className: 'dim-targetFeedback' }, localizeText('暂未获取到模型目录；仍可清空配置恢复全部模型。'))
    : [
      h('div', { className: 'dim-modelOptionsTools', key: 'tools' },
        h('input', {
          type: 'search',
          className: 'dim-modelOptionsSearch',
          value: query,
          disabled: saving,
          placeholder: localizeText('搜索模型或提供商'),
          'aria-label': localizeText('搜索模型或提供商'),
          onChange: (event) => setQuery(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'dim-deliveryButton',
          'aria-pressed': selectedOnly,
          disabled: saving || selectedCount === 0,
          onClick: () => setSelectedOnly((current) => !current),
        }, localizeText(selectedOnly ? '查看全部' : '只看已选')),
        h('button', {
          type: 'button',
          className: 'dim-deliveryButton',
          disabled: saving || visibleGroups.length === 0,
          onClick: toggleAllExpanded,
          'aria-label': localizeText(allExpanded ? '收起全部' : '展开全部'),
        }, localizeText(allExpanded ? '收起全部' : '展开全部'))),
      h('div', { className: 'dim-modelProviderList', key: 'groups' },
        visibleGroups.map((group) => {
          const { count, all } = groupSelection(group);
          const open = isOpen(group);
          const countId = `dim-model-count-${group.id}`;
          const bodyId = `dim-model-body-${group.id}`;
          const models = visibleModels(group);
          const rest = group.models.length - models.length;
          return h('div', {
            key: group.id,
            className: 'dim-modelProviderItem',
            'data-open': open ? 'true' : 'false',
          },
          h('div', { className: 'dim-modelProviderHeader' },
            h(ProviderSwitch, {
              checked: all,
              mixed: count > 0 && !all,
              disabled: saving,
              label: localizeTemplate('允许 {name} 的全部模型', { name: group.name }),
              onToggle: () => toggleGroup(group),
            }),
            h('button', {
              type: 'button',
              className: 'dim-modelProviderToggle',
              'aria-expanded': open,
              'aria-controls': bodyId,
              'aria-describedby': countId,
              'aria-label': open
                ? localizeTemplate('收起 {name} 的模型', { name: group.name })
                : localizeTemplate('展开 {name} 的模型', { name: group.name }),
              disabled: saving || filtering,
              onClick: () => toggleExpanded(group.id),
            },
            h('span', { className: 'dim-modelProviderName' }, group.name),
            h('span', {
              id: countId,
              className: 'dim-modelProviderCount',
              'data-state': all ? 'all' : count > 0 ? 'partial' : 'none',
              'aria-label': localizeTemplate('已选 {selected}/{total} 个模型', {
                selected: String(count), total: String(group.models.length),
              }),
            }, `${count}/${group.models.length}`),
            chevron(open))),
          open ? h('div', { id: bodyId, className: 'dim-modelProviderBody' },
            // 「全部」行：勾选后该提供商以后新增的模型自动纳入，无需回来补勾。
            h('label', { key: 'all', className: 'dim-modelOptionRow dim-modelOptionRowAll' },
              h(ModelOptionCheckbox, {
                checked: isAllOn(group),
                disabled: saving,
                label: localizeTemplate('选择 {name} 的全部模型（含以后新增）', { name: group.name }),
                onChange: (event) => toggleAll(group, event.target.checked),
                className: 'dim-modelOptionCheck dim-modelOptionCheckAll',
              }),
              h('span', { className: 'dim-modelOptionText' },
                h('span', { className: 'dim-modelOptionName' }, localizeText('全部（含以后新增的模型）')),
                h('span', { className: 'dim-modelOptionMeta' },
                  localizeText('该提供商新增的模型将自动出现在可选模型中，无需再逐个勾选。')))),
            models.length === 0
              ? h('p', { className: 'dim-modelProviderEmpty' }, localizeText('没有匹配的模型'))
              : models.map((model) => h('label', { key: model.id, className: 'dim-modelOptionRow' },
                h(ModelOptionCheckbox, {
                  checked: modelChecked(group, model),
                  disabled: saving || isAllOn(group),
                  label: localizeTemplate('选择模型{model}', { model: model.id }),
                  onChange: (event) => toggle(model.id, event.target.checked, group),
                }),
                h('span', { className: 'dim-modelOptionText' },
                  h('span', { className: 'dim-modelOptionName' }, model.name),
                  h('span', {
                    className: 'dim-modelOptionMeta', title: model.description,
                  }, model.description)))),
            rest > 0 ? h('button', {
              type: 'button',
              className: 'dim-modelMore',
              disabled: saving,
              onClick: () => setRevealed((current) => new Set(current).add(group.id)),
            }, localizeTemplate('显示更多（还有 {rest} 个）', { rest: String(rest) })) : null) : null);
        }),
        visibleGroups.length === 0
          ? h('p', { className: 'dim-modelProviderEmpty' }, localizeText('没有匹配的模型'))
          : null),
    ],
  selectedCount > MAX_MODEL_OPTIONS ? h('p', {
    className: 'dim-targetFeedback', 'data-tone': 'error', role: 'alert',
  }, localizeTemplate('最多可选择 {max} 个模型，请取消部分勾选后再保存。', { max: String(MAX_MODEL_OPTIONS) })) : null,
  feedback ? h('p', { className: 'dim-targetFeedback', 'data-tone': 'success', role: 'status' }, feedback) : null,
  error ? h('p', { className: 'dim-targetFeedback', 'data-tone': 'error', role: 'alert' }, error) : null);
}
