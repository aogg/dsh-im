import * as React from 'react';

import {
  MAX_MODEL_OPTIONS,
  normalizeModelCatalog,
  normalizeModelOptions,
} from '../../src/channels/shared/model-setting.mjs';
import { h, localizeText, localizeTemplate } from './i18n.js';

export const MODEL_OPTIONS_GET_ENDPOINT = 'bot.model-options.get';
export const MODEL_OPTIONS_SET_ENDPOINT = 'bot.model-options.set';

function unwrapRpcResult(result) {
  if (result?.ok === true) return result.value;
  if (result?.ok === false) {
    const error = new Error(result.error?.message || '请求失败，请稍后重试。');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}

/**
 * 机器人设置「通用」页签的「可选模型」区块：按 Provider 分组勾选该机器人
 * 允许使用的模型。未勾选任何模型 = 未配置 = 全部模型可见；保存经 delivery
 * RPC（bot.model-options.set）落到 bot workspace store，由服务端在所有模型
 * 入口强制生效。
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

  const dirty = React.useMemo(() => {
    if (!selected || !savedModels) return false;
    if (selected.size !== savedModels.length) return true;
    return savedModels.some((id) => !selected.has(id));
  }, [savedModels, selected]);

  const toggle = (id, checked) => {
    setSelected((current) => {
      if (!current) return current;
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
    setFeedback(null);
  };

  const toggleGroup = (group, checked) => {
    setSelected((current) => {
      if (!current) return current;
      const next = new Set(current);
      for (const model of group.models) {
        if (checked) next.add(model.id);
        else next.delete(model.id);
      }
      return next;
    });
    setFeedback(null);
  };

  const save = async () => {
    if (!selected || saving || inFlight.current) return;
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const value = unwrapRpcResult(await rpcCall(MODEL_OPTIONS_SET_ENDPOINT, {
        botId: account.botId,
        models: [...selected],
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
  const groupsSelected = (group) => group.models.filter((model) => selected.has(model.id)).length;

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
        dirty ? ` ${localizeText('有未保存的更改。')}` : '')),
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
    : sections.map((group) => {
      const groupCount = groupsSelected(group);
      return h('div', { key: group.id, className: 'dim-botGeneralList' },
        h('div', { className: 'dim-modelGroupTitle' }, group.name),
        h('div', { className: 'dim-botGeneralRow' },
          h('label', { className: 'dim-botGeneralTitle' },
            h('input', {
              type: 'checkbox',
              className: 'dim-contextSwitch',
              checked: groupCount === group.models.length && group.models.length > 0,
              disabled: saving,
              onChange: (event) => toggleGroup(group, event.target.checked),
              'aria-label': localizeTemplate('全选{name}下的模型', { name: group.name }),
            }),
            ` ${localizeText('全选')}`),
          h('span', { className: 'dim-targetFeedback' }, `${groupCount}/${group.models.length}`)),
        group.models.map((model) => h('div', { key: model.id, className: 'dim-botGeneralRow' },
          h('label', { className: 'dim-botGeneralTitle' },
            h('input', {
              type: 'checkbox',
              className: 'dim-contextSwitch',
              checked: selected.has(model.id),
              disabled: saving,
              onChange: (event) => toggle(model.id, event.target.checked),
              'aria-label': localizeTemplate('选择模型{model}', { model: model.id }),
            }),
            ` ${model.name}`),
          h('span', { className: 'dim-targetFeedback' }, model.description))));
    }),
  selectedCount > MAX_MODEL_OPTIONS ? h('p', {
    className: 'dim-targetFeedback', 'data-tone': 'error', role: 'alert',
  }, localizeTemplate('最多可选择 {max} 个模型，请取消部分勾选后再保存。', { max: String(MAX_MODEL_OPTIONS) })) : null,
  feedback ? h('p', { className: 'dim-targetFeedback', 'data-tone': 'success', role: 'status' }, feedback) : null,
  error ? h('p', { className: 'dim-targetFeedback', 'data-tone': 'error', role: 'alert' }, error) : null);
}
