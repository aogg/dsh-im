import * as React from 'react';

import {
  IM_DEFAULT_PROMPT_MAX_LENGTH,
  IM_DEFAULT_PROMPT_TEXT,
} from '../../src/channels/shared/im-default-prompt.mjs';
import { h, localizeTemplate, localizeText } from './i18n.js';

export const PROMPTS_RPC_CHANNEL = '/dsh-im-prompts';
export const PROMPTS_ENDPOINTS = Object.freeze({
  get: 'prompts.get',
  setDefaultPrompt: 'prompts.setDefaultPrompt',
});

/** 子页签：「默认系统提示词」可编辑，「技能与工具」只读。顺序即页签顺序。 */
const PROMPT_TABS = Object.freeze([
  Object.freeze({ id: 'default', label: '默认系统提示词' }),
  Object.freeze({ id: 'skills', label: '技能与工具' }),
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 数据文本（技能与工具的定义原文）不经过 h()：h() 会把字符串孩子交给词典与
 * 动态短语表改写，而定义原文里的中文片段（如「机器人」）会被误替换成翻译，
 * 模型看到的定义必须原样展示，所以这类节点直接用 React.createElement。
 */
function raw(type, props, ...children) {
  return React.createElement(type, props, ...children);
}

/** One row per property in a tool's JSON-schema parameters, required derived. */
function parameterRows(parameters) {
  const properties = parameters?.properties;
  if (!isRecord(properties)) return [];
  const required = Array.isArray(parameters?.required) ? parameters.required : [];
  return Object.entries(properties).map(([name, schema]) => ({
    name,
    type: typeof schema?.type === 'string' ? schema.type : '',
    required: required.includes(name),
    description: typeof schema?.description === 'string' ? schema.description : '',
    enum: Array.isArray(schema?.enum) ? schema.enum : null,
  }));
}

function ParameterTable({ parameters }) {
  const rows = parameterRows(parameters);
  if (rows.length === 0) {
    return h('div', { className: 'dim-botPromptsEmpty' }, '无参数');
  }
  return h('table', { className: 'dim-botPromptsTable' },
    h('thead', null, h('tr', null,
      h('th', { scope: 'col' }, '参数'),
      h('th', { scope: 'col' }, '类型'),
      h('th', { scope: 'col' }, '必填'),
      h('th', { scope: 'col' }, '说明'))),
    h('tbody', null, rows.map((row) => h('tr', { key: row.name },
      h('td', null, raw('code', null, row.name)),
      h('td', null, raw('span', null, row.type || '—')),
      h('td', null, row.required
        ? h('span', { className: 'dim-botPromptsRequired' }, '是')
        : h('span', { className: 'dim-botPromptsOptional' }, '否')),
      h('td', null,
        row.description ? raw('span', null, row.description) : null,
        row.enum
          ? h('span', { className: 'dim-botPromptsEnum' },
              localizeTemplate('可选值：{values}', { values: row.enum.join(' | ') }))
          : null)))));
}

function SkillCard({ skill }) {
  return h('section', { className: 'dim-botSessionGroup dim-botPromptsSkill', 'aria-label': skill?.name ?? '' },
    h('header', { className: 'dim-botPromptsCardHead' },
      h('div', { className: 'dim-botSessionGroupCopy' },
        raw('strong', { className: 'dim-botPromptsSkillName' }, raw('code', null, skill?.name ?? '')),
        h('div', { className: 'dim-botPromptsBadges' },
          skill?.invocation?.modelInvocable
            ? h('span', { className: 'dim-botPromptsBadge' }, '模型可调用')
            : null,
          skill?.invocation?.userInvocable === false
            ? h('span', { className: 'dim-botPromptsBadge', 'data-tone': 'quiet' }, '界面隐藏')
            : null,
          skill?.source
            ? h('span', { className: 'dim-botPromptsBadge', 'data-tone': 'quiet' },
                h('span', null, '来源'),
                raw('code', null, skill.source))
            : null))),
    h('div', { className: 'dim-botPromptsBody' },
      h('div', { className: 'dim-botPromptsRow' },
        h('span', { className: 'dim-botPromptsLabel' }, '描述'),
        raw('div', { className: 'dim-botPromptsText' }, skill?.description ?? '')),
      h('div', { className: 'dim-botPromptsRow' },
        h('span', { className: 'dim-botPromptsLabel' }, '何时使用'),
        raw('div', { className: 'dim-botPromptsText' }, skill?.whenToUse ?? '')),
      h('div', { className: 'dim-botPromptsRow' },
        h('span', { className: 'dim-botPromptsLabel' }, '正文'),
        raw('pre', { className: 'dim-botPromptsContent' }, skill?.content ?? ''))));
}

function ToolCard({ tool }) {
  return h('section', { className: 'dim-botSessionGroup dim-botPromptsTool', 'aria-label': tool?.name ?? '' },
    h('header', { className: 'dim-botPromptsCardHead' },
      h('div', { className: 'dim-botSessionGroupCopy' },
        raw('strong', { className: 'dim-botPromptsSkillName' }, raw('code', null, tool?.name ?? '')))),
    h('div', { className: 'dim-botPromptsBody' },
      tool?.description ? raw('p', { className: 'dim-botPromptsText' }, tool.description) : null,
      h(ParameterTable, { parameters: tool?.parameters })));
}

function ToolsSection({ tools }) {
  return h('section', { className: 'dim-botPromptsToolsSection' },
    h('h3', { className: 'dim-botPromptsSectionTitle' }, '模型可调用工具'),
    h('div', { className: 'dim-botPromptsTools' },
      tools.map((tool, index) => h(ToolCard, {
        key: typeof tool?.name === 'string' && tool.name ? tool.name : `tool-${index}`,
        tool,
      }))));
}

/**
 * One initial read, then the page stays still — the definitions only change with
 * a plugin update, so unlike the session pages there is no polling. The failure
 * keeps the panel on its error state with a manual retry.
 */
function usePrompts(rpcCall) {
  const [phase, setPhase] = React.useState('loading');
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState(null);
  const mounted = React.useRef(true);

  const load = React.useCallback(async ({ signal } = {}) => {
    setPhase('loading');
    setError(null);
    try {
      if (typeof rpcCall !== 'function') throw new Error('提示词设置暂不可用。');
      const result = await rpcCall(PROMPTS_ENDPOINTS.get, {}, signal);
      if (signal?.aborted || !mounted.current) return;
      // The Host answers with a stable code, not a sentence: the reader's
      // language belongs to this side of the RPC.
      if (result?.ok === false) throw new Error('无法读取提示词设置，请稍后重试。');
      const value = result?.ok === true ? result.value : result;
      setData(isRecord(value) ? value : null);
      setPhase('ready');
    } catch (caught) {
      if (signal?.aborted || caught?.name === 'AbortError' || !mounted.current) return;
      setError(caught?.message || '无法读取提示词设置，请稍后重试。');
      setPhase('error');
    }
  }, [rpcCall]);

  React.useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load({ signal: controller.signal });
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load]);

  return { phase, data, error, load };
}

/**
 * The saved text plus the product defaults, read from `prompts.get`. A Host that
 * predates the field (or a fixture without it) still renders an editable field
 * seeded with the built-in default rather than an empty panel; saving then fails
 * visibly on this side, which is the honest outcome.
 */
function defaultPromptOf(data) {
  const value = isRecord(data?.defaultPrompt) ? data.defaultPrompt : null;
  return {
    text: typeof value?.text === 'string' ? value.text : IM_DEFAULT_PROMPT_TEXT,
    defaultText: typeof value?.defaultText === 'string' ? value.defaultText : IM_DEFAULT_PROMPT_TEXT,
    maxLength: Number.isInteger(value?.maxLength) && value.maxLength > 0
      ? value.maxLength : IM_DEFAULT_PROMPT_MAX_LENGTH,
  };
}

/**
 * The 默认系统提示词 sub-tab: one textarea plus Save / Restore-default.
 *
 * The text is data, so it never goes through h(): the value the model receives
 * has to be exactly what its author typed. Only the chrome of this page (labels,
 * counters, status) is localized. Restore-default only fills the field back in —
 * saving stays an explicit act, so an accidental press costs nothing.
 */
function DefaultPromptTab({ rpcCall, defaultPrompt }) {
  const { text: savedText, defaultText, maxLength } = defaultPrompt;
  const [draft, setDraft] = React.useState(savedText);
  const [phase, setPhase] = React.useState('idle');
  const [failure, setFailure] = React.useState(null);
  const mounted = React.useRef(true);
  // State lags a click, so the in-flight guard is a ref: two presses of Save on a
  // slow RPC must not post the same text twice.
  const inFlight = React.useRef(false);
  const idPrefix = React.useId();
  const fieldId = `${idPrefix}-field`;
  const helpId = `${idPrefix}-help`;
  const statusId = `${idPrefix}-status`;

  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const edit = (value) => {
    setDraft(value);
    setPhase('idle');
    setFailure(null);
  };

  const save = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPhase('saving');
    setFailure(null);
    try {
      if (typeof rpcCall !== 'function') throw new Error('提示词设置暂不可用。');
      const result = await rpcCall(PROMPTS_ENDPOINTS.setDefaultPrompt, { text: draft });
      if (result?.ok === false) throw new Error('保存失败，请重试。');
      const value = result?.ok === true ? result.value : result;
      const nextText = isRecord(value) && typeof value.text === 'string' ? value.text : draft;
      if (mounted.current) {
        setDraft(nextText);
        setPhase('saved');
      }
    } catch (caught) {
      if (mounted.current) {
        setFailure(caught?.message || '保存失败，请重试。');
        setPhase('error');
      }
    } finally {
      inFlight.current = false;
    }
  };

  const status = phase === 'saving' ? '保存中…'
    : phase === 'saved' ? '已保存，后续回合生效。'
      : phase === 'error' ? failure : '';

  return h('div', { className: 'dim-botPromptsEditor' },
    h('p', { id: helpId, className: 'dim-botPromptsHelp' },
      '这段文字作为动态系统提示词交给模型，只对由 dsh-im 渠道创建的会话生效；清空并保存后不再注入，保存后对该会话后续回合生效。'),
    raw('p', { className: 'dim-botPromptsDefault' },
      localizeTemplate('默认值：{text}', { text: defaultText })),
    h('label', { className: 'dim-botPromptsFieldLabel', htmlFor: fieldId }, '默认系统提示词内容'),
    raw('textarea', {
      id: fieldId,
      className: 'dim-botPromptsTextarea',
      value: draft,
      rows: 8,
      maxLength,
      placeholder: localizeText('留空则不注入'),
      'aria-describedby': helpId,
      onChange: (event) => edit(event.target.value),
    }),
    h('div', { className: 'dim-botPromptsMeta' },
      h('span', { className: 'dim-botPromptsCounter' },
        localizeTemplate('{count} / {max} 字符', { count: draft.length, max: maxLength })),
      h('span', {
        id: statusId,
        className: 'dim-botPromptsStatus',
        role: 'status',
        'aria-live': 'polite',
        'data-tone': phase === 'error' ? 'error' : phase === 'saved' ? 'success' : 'quiet',
      }, status)),
    h('div', { className: 'dim-botPromptsActions' },
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        'data-kind': 'primary',
        disabled: phase === 'saving',
        onClick: () => { void save(); },
      }, '保存'),
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        disabled: phase === 'saving' || draft === defaultText,
        onClick: () => edit(defaultText),
      }, '恢复默认')),
    h('p', { className: 'dim-botPromptsNote' },
      '「恢复默认」只把默认文字填回输入框，点「保存」后才生效。'));
}

/**
 * The Prompts view: two sub-tabs sharing one `prompts.get` read.
 *
 * 「默认系统提示词」edits the global text the Host injects as dynamic system
 * prompt context; 「技能与工具」is the read-only completion-summary skill plus
 * every model-callable tool. Both panels stay mounted and the inactive one is
 * marked `hidden`, the same ARIA tab panel shape the context-enhancement dialog
 * uses, so switching keeps an unsaved draft and never refetches.
 */
export function BotPromptsPanel({ rpcCall }) {
  const { phase, data, error, load } = usePrompts(rpcCall);
  const [activeTab, setActiveTab] = React.useState(PROMPT_TABS[0].id);
  const tabRefs = React.useRef({});
  const idPrefix = React.useId();
  const skill = isRecord(data?.skill) ? data.skill : null;
  const tools = Array.isArray(data?.tools) ? data.tools : [];
  const defaultPrompt = defaultPromptOf(data);

  const handleKeyDown = (event, index) => {
    let next;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = PROMPT_TABS.length - 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      next = (index + (event.key === 'ArrowRight' ? 1 : -1) + PROMPT_TABS.length) % PROMPT_TABS.length;
    }
    if (next === undefined) return;
    event.preventDefault();
    const target = PROMPT_TABS[next];
    setActiveTab(target.id);
    tabRefs.current[target.id]?.focus?.({ preventScroll: true });
  };

  const tabButton = (tab, index) => h('button', {
    key: tab.id,
    id: `${idPrefix}-${tab.id}-tab`,
    ref: (node) => { tabRefs.current[tab.id] = node; },
    type: 'button',
    role: 'tab',
    className: 'dim-botPromptsTab',
    'aria-selected': activeTab === tab.id,
    'aria-controls': `${idPrefix}-${tab.id}-panel`,
    tabIndex: activeTab === tab.id ? 0 : -1,
    onClick: () => setActiveTab(tab.id),
    onKeyDown: (event) => handleKeyDown(event, index),
  }, tab.label);

  const panelProps = (tab) => ({
    id: `${idPrefix}-${tab.id}-panel`,
    className: 'dim-botPromptsTabPanel',
    role: 'tabpanel',
    'aria-labelledby': `${idPrefix}-${tab.id}-tab`,
  });

  return h('section', { className: 'dim-botSessionsPage', 'aria-label': '提示词' },
    h('div', { className: 'dim-botSessionsHeading' },
      h('p', null, '配置 dsh-im 会话的默认系统提示词，并查看会话完成总结技能与模型可调用工具。'),
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        onClick: () => void load(),
        disabled: phase === 'loading',
      }, phase === 'loading' ? '正在读取…' : '刷新')),
    phase === 'error'
      ? h('div', { className: 'dim-botSessionsState', role: 'alert' },
          h('p', null, error),
          h('button', {
            type: 'button',
            className: 'dim-deliveryButton',
            onClick: () => void load(),
          }, '重新读取'))
      : phase === 'loading'
        ? h('div', { className: 'dim-botSessionsState', 'aria-busy': 'true' }, '正在读取提示词设置…')
        : h('div', { className: 'dim-botPromptsTabsPage' },
            h('div', { className: 'dim-botPromptsTabs', role: 'tablist', 'aria-label': '提示词页签' },
              PROMPT_TABS.map(tabButton)),
            h('div', { ...panelProps(PROMPT_TABS[0]), hidden: activeTab !== PROMPT_TABS[0].id },
              h(DefaultPromptTab, { rpcCall, defaultPrompt })),
            h('div', { ...panelProps(PROMPT_TABS[1]), hidden: activeTab !== PROMPT_TABS[1].id },
              skill
                ? h('div', { className: 'dim-botPromptsPage' },
                    h(SkillCard, { skill }),
                    tools.length > 0 ? h(ToolsSection, { tools }) : null)
                : h('div', { className: 'dim-botSessionsState dim-botSessionsEmpty' },
                    h('strong', null, '技能定义暂不可用。')))));
}
