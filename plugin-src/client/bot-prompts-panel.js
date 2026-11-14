import * as React from 'react';

import { h, localizeTemplate } from './i18n.js';

export const PROMPTS_RPC_CHANNEL = '/dsh-im-prompts';
export const PROMPTS_ENDPOINTS = Object.freeze({ get: 'prompts.get' });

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
 * One initial read, then the page stays still — the definitions only change
 * with a plugin update, so unlike the session pages there is no polling. The
 * failure keeps the panel on its error state with a manual retry.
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
      if (typeof rpcCall !== 'function') throw new Error('技能定义暂不可用。');
      const result = await rpcCall(PROMPTS_ENDPOINTS.get, {}, signal);
      if (signal?.aborted || !mounted.current) return;
      // The Host answers with a stable code, not a sentence: the reader's
      // language belongs to this side of the RPC.
      if (result?.ok === false) throw new Error('无法读取技能定义，请稍后重试。');
      const value = result?.ok === true ? result.value : result;
      setData(isRecord(value) ? value : null);
      setPhase('ready');
    } catch (caught) {
      if (signal?.aborted || caught?.name === 'AbortError' || !mounted.current) return;
      setError(caught?.message || '无法读取技能定义，请稍后重试。');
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
 * The Prompts tab: the completion-summary skill the Host registered for
 * finished-session summaries (name, invocation badges, description,
 * when-to-use and the full body) plus every model-callable tool with its
 * parameter table. Pure read-only display.
 */
export function BotPromptsPanel({ rpcCall }) {
  const { phase, data, error, load } = usePrompts(rpcCall);
  const skill = isRecord(data?.skill) ? data.skill : null;
  const tools = Array.isArray(data?.tools) ? data.tools : [];

  return h('section', { className: 'dim-botSessionsPage', 'aria-label': '提示词' },
    h('div', { className: 'dim-botSessionsHeading' },
      h('p', null, '会话完成总结技能与模型工具的定义（只读）。'),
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
        ? h('div', { className: 'dim-botSessionsState', 'aria-busy': 'true' }, '正在读取技能定义…')
        : skill
          ? h('div', { className: 'dim-botPromptsPage' },
              h(SkillCard, { skill }),
              tools.length > 0 ? h(ToolsSection, { tools }) : null)
          : h('div', { className: 'dim-botSessionsState dim-botSessionsEmpty' },
              h('strong', null, '技能定义暂不可用。')));
}
