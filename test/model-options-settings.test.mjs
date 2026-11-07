import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import {
  MODEL_OPTIONS_GET_ENDPOINT,
  MODEL_OPTIONS_SET_ENDPOINT,
  ModelOptionsSettingsPage,
} from '../plugin-src/client/model-options-settings.js';
import { en, setImTranslator } from '../plugin-src/client/i18n.js';

const { act, create } = TestRenderer;

const CATALOG = {
  groups: [
    {
      id: 'openai',
      name: 'OpenAI',
      models: [
        { id: 'gpt-4o', name: 'GPT-4o', description: 'OpenAI flagship' },
        { id: 'gpt-4o-mini', name: 'GPT-4o mini', description: 'OpenAI small' },
      ],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek V3', description: 'DeepSeek chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek R1', description: 'DeepSeek reasoning' },
        { id: 'deepseek-coder', name: 'DeepSeek Coder', description: 'DeepSeek code' },
      ],
    },
  ],
};

function text(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node?.children ?? []).map(text).join('');
}

function button(root, name) {
  const found = root.findAllByType('button').find((node) => text(node) === name);
  assert.ok(found, `missing button: ${name}`);
  return found;
}

async function mount(t, options = {}) {
  const calls = [];
  const saved = [];
  const models = options.models ?? [];
  const catalog = options.catalog ?? CATALOG;
  const rpcCall = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === MODEL_OPTIONS_GET_ENDPOINT) {
      return { ok: true, value: { botId: 'bot-1', models } };
    }
    if (endpoint === MODEL_OPTIONS_SET_ENDPOINT) {
      return options.setResult ?? { ok: true, value: { models: payload.models } };
    }
    throw new Error(`unexpected endpoint: ${endpoint}`);
  };
  let view;
  await act(async () => {
    view = create(React.createElement(ModelOptionsSettingsPage, {
      account: { botId: 'bot-1', modelOptions: models },
      catalog,
      rpcCall,
      onSaved: (value) => saved.push(value),
    }));
  });
  t.after(async () => { await act(async () => view.unmount()); });
  return { view, calls, saved };
}

const providerItems = (root) => root.findAllByProps({ className: 'dim-modelProviderItem' });
const providerSwitches = (root) => root.findAllByProps({ role: 'switch' });
const modelRows = (root) => root.findAllByProps({ className: 'dim-modelOptionRow' });
const providerToggle = (root, name) => root.findAllByType('button')
  .find((node) => node.props['aria-label'] === name);

test('provider groups start collapsed and show their selected counts', async (t) => {
  const { view, calls } = await mount(t);
  assert.deepEqual(calls.map(({ endpoint }) => endpoint), [MODEL_OPTIONS_GET_ENDPOINT]);
  const items = providerItems(view.root);
  assert.equal(items.length, 2);
  // 组头只有提供商名 + 计数，模型行按需渲染，模型很多时也不会一次拉成长列表。
  assert.match(text(items[0]), /OpenAI/);
  assert.match(text(items[0]), /0\/2/);
  assert.match(text(items[1]), /DeepSeek/);
  assert.match(text(items[1]), /0\/3/);
  assert.equal(modelRows(view.root).length, 0);
  assert.deepEqual(providerSwitches(view.root).map((node) => node.props.checked), [false, false]);
  assert.match(text(view.root), /未配置：全部模型可见。/);
});

test('the provider switch toggles every model of that provider and completes partial groups', async (t) => {
  const { view, calls } = await mount(t);
  const item = () => providerItems(view.root)[1];
  await act(async () => item().findByProps({ role: 'switch' }).props
    .onChange({ target: { checked: true } }));
  assert.match(text(item()), /3\/3/);
  // 展开该组：三行模型，全部已勾选。
  await act(async () => providerToggle(view.root, '展开 DeepSeek 的模型').props.onClick());
  const rows = () => item().findAllByProps({ className: 'dim-modelOptionRow' });
  assert.equal(rows().length, 3);
  assert.deepEqual(rows().map((row) => row.findByType('input').props.checked), [true, true, true]);
  // 取消一个 → 部分选中；再点提供商开关 → 补齐全部（不是清空）。
  await act(async () => rows()[0].findByType('input').props
    .onChange({ target: { checked: false } }));
  assert.match(text(item()), /2\/3/);
  await act(async () => item().findByProps({ role: 'switch' }).props
    .onChange({ target: { checked: false } }));
  assert.match(text(item()), /3\/3/);
  // 全部选中时再点开关 → 清空该提供商，其他提供商不受影响。
  await act(async () => item().findByProps({ role: 'switch' }).props
    .onChange({ target: { checked: false } }));
  assert.match(text(item()), /0\/3/);
  assert.match(text(providerItems(view.root)[0]), /0\/2/);
  assert.deepEqual(calls.map(({ endpoint }) => endpoint), [MODEL_OPTIONS_GET_ENDPOINT]);
});

test('saving writes the catalog order and keeps unknown saved ids at the end', async (t) => {
  const { view, calls, saved } = await mount(t, {
    models: ['legacy/model-x', 'openai/gpt-4o'],
  });
  const items = providerItems(view.root);
  assert.match(text(items[0]), /1\/2/);
  await act(async () => providerSwitches(view.root)[1].props
    .onChange({ target: { checked: true } }));
  await act(async () => button(view.root, '保存').props.onClick());
  assert.deepEqual(calls.at(-1), {
    endpoint: MODEL_OPTIONS_SET_ENDPOINT,
    payload: {
      botId: 'bot-1',
      models: [
        'openai/gpt-4o',
        'deepseek/deepseek-chat',
        'deepseek/deepseek-reasoner',
        'deepseek/deepseek-coder',
        'legacy/model-x',
      ],
    },
  });
  assert.deepEqual(saved.at(-1), calls.at(-1).payload.models);
  assert.match(text(view.root), /可选模型已保存。/);
});

test('a default model outside the list reports the merge warning', async (t) => {
  const { view } = await mount(t, {
    setResult: { ok: true, value: { models: ['openai/gpt-4o', 'openai/gpt-4o-mini'], defaultModelMerged: true } },
  });
  await act(async () => button(view.root, '全选').props.onClick());
  await act(async () => button(view.root, '保存').props.onClick());
  assert.match(text(view.root), /当前默认模型不在列表内，已自动保留/);
});

test('search filters providers and models and unfolds the matches', async (t) => {
  const { view } = await mount(t);
  const search = view.root.findByProps({ type: 'search' });
  await act(async () => search.props.onChange({ target: { value: 'r1' } }));
  assert.equal(providerItems(view.root).length, 1);
  assert.equal(modelRows(view.root).length, 1);
  assert.match(text(modelRows(view.root)[0]), /DeepSeek R1/);
  // 命中提供商名时展示整组。
  await act(async () => search.props.onChange({ target: { value: 'openai' } }));
  assert.equal(providerItems(view.root).length, 1);
  assert.equal(modelRows(view.root).length, 2);
  // 无命中时给出明确空态，而不是空列表。
  await act(async () => search.props.onChange({ target: { value: 'no-such-model' } }));
  assert.equal(providerItems(view.root).length, 0);
  assert.match(text(view.root), /没有匹配的模型/);
});

test('“只看已选” narrows the list to selected models and can be turned off', async (t) => {
  const { view } = await mount(t, { models: ['openai/gpt-4o'] });
  await act(async () => button(view.root, '只看已选').props.onClick());
  assert.equal(providerItems(view.root).length, 1);
  assert.match(text(providerItems(view.root)[0]), /OpenAI/);
  assert.deepEqual(modelRows(view.root).map(text), ['GPT-4oOpenAI flagship']);
  await act(async () => button(view.root, '查看全部').props.onClick());
  assert.equal(providerItems(view.root).length, 2);
  assert.equal(modelRows(view.root).length, 0);
});

test('expand all and collapse all cover the whole provider list', async (t) => {
  const { view } = await mount(t);
  await act(async () => button(view.root, '展开全部').props.onClick());
  assert.equal(modelRows(view.root).length, 5);
  assert.equal(view.root.findAllByProps({ className: 'dim-modelProviderItem' })[0].props['data-open'], 'true');
  await act(async () => button(view.root, '收起全部').props.onClick());
  assert.equal(modelRows(view.root).length, 0);
});

test('a large provider renders in pages instead of every model at once', async (t) => {
  const models = Array.from({ length: 45 }, (_, index) => ({
    id: `model-${index}`, name: `Model ${index}`, description: `Model ${index} description`,
  }));
  const { view } = await mount(t, {
    catalog: { groups: [{ id: 'huge', name: 'Huge', models }] },
  });
  await act(async () => providerToggle(view.root, '展开 Huge 的模型').props.onClick());
  assert.equal(modelRows(view.root).length, 40);
  await act(async () => button(view.root, '显示更多（还有 5 个）').props.onClick());
  assert.equal(modelRows(view.root).length, 45);
});

test('the save button stays disabled until the selection differs from the saved list', async (t) => {
  const { view } = await mount(t, { models: ['openai/gpt-4o'] });
  assert.equal(button(view.root, '保存').props.disabled, true);
  await act(async () => providerSwitches(view.root)[0].props
    .onChange({ target: { checked: true } }));
  assert.equal(button(view.root, '保存').props.disabled, false);
});

test('an English interface renders the provider controls in English', async (t) => {
  setImTranslator((source) => en[source] ?? source);
  t.after(() => setImTranslator(null));
  const { view } = await mount(t);
  assert.deepEqual(
    providerSwitches(view.root).map((node) => node.props['aria-label']),
    ['Allow every model from OpenAI', 'Allow every model from DeepSeek'],
  );
  assert.equal(
    view.root.findAllByType('button').some((node) => node.props['aria-label'] === 'Show OpenAI models'),
    true,
  );
  assert.equal(view.root.findByProps({ type: 'search' }).props.placeholder, 'Search models or providers');
});

test('the provider "全部" row saves a wildcard covering models added later', async (t) => {
  const { view, calls, saved } = await mount(t);
  const item = () => providerItems(view.root)[0];
  await act(async () => providerToggle(view.root, '展开 OpenAI 的模型').props.onClick());
  const allRows = () => view.root.findAllByProps({ className: 'dim-modelOptionRow dim-modelOptionRowAll' });
  assert.equal(allRows().length, 1, 'only the expanded group renders its 全部 row');
  assert.match(text(allRows()[0]), /全部（含以后新增的模型）/);
  assert.equal(modelRows(view.root).length, 2, 'the 全部 row is not counted as a normal model row');
  // 勾选「全部」：组内模型全部显示已勾选且不可再单独改动；计数变 2/2。
  await act(async () => allRows()[0].findByType('input').props
    .onChange({ target: { checked: true } }));
  assert.equal(allRows()[0].findByType('input').props.checked, true);
  assert.match(text(item()), /2\/2/);
  const rows = () => item().findAllByProps({ className: 'dim-modelOptionRow' });
  assert.deepEqual(rows().map((row) => row.findByType('input').props.checked), [true, true]);
  assert.deepEqual(rows().map((row) => row.findByType('input').props.disabled), [true, true]);
  // 保存：目录里不存在的哨兵按「未知 id」追加在末尾，服务端据此自动纳入新增模型。
  await act(async () => button(view.root, '保存').props.onClick());
  assert.deepEqual(calls.at(-1).payload.models, ['openai/*']);
  assert.deepEqual(saved.at(-1), ['openai/*']);
  // 取消「全部」→ 当前模型全部显式勾选，便于继续逐个调整。
  await act(async () => allRows()[0].findByType('input').props
    .onChange({ target: { checked: false } }));
  assert.equal(allRows()[0].findByType('input').props.checked, false);
  assert.match(text(item()), /2\/2/);
});

test('a saved "全部" wildcard renders as an all-covering group and survives 只看已选', async (t) => {
  const { view } = await mount(t, { models: ['openai/*'] });
  const items = () => providerItems(view.root);
  assert.match(text(items()[0]), /2\/2/);
  await act(async () => providerToggle(view.root, '展开 OpenAI 的模型').props.onClick());
  const allRow = view.root.findAllByProps({ className: 'dim-modelOptionRow dim-modelOptionRowAll' })[0];
  assert.equal(allRow.findByType('input').props.checked, true);
  // 只看已选：整组都算已选，不把组过滤掉。
  await act(async () => button(view.root, '只看已选').props.onClick());
  assert.ok(items().length >= 1);
  assert.match(text(items()[0]), /OpenAI/);
});
