import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import {
  EMPTY_AGENT_PRESET_CATALOG,
  listAgentPresetCatalog,
  normalizeAgentPresetCatalog,
  normalizeAgentPresetId,
} from '../../../src/channels/shared/agent-preset.mjs';
import { EN } from '../../../src/channels/shared/i18n-en.mjs';
import { RU } from '../../../src/channels/shared/i18n-ru.mjs';
import { setImHostLanguage } from '../../../src/channels/shared/i18n.mjs';

// 线上 harness agentPresets.list() 原始形状：恰 4 条内置预设、全部无 name
// （出厂声明刻意不发名字，dsh 网页端的显示名来自客户端本地化表）。
const PRODUCTION_LIST = [
  { id: 'standard', order: 1 },
  { id: 'ptc', order: 2 },
  { id: 'minimal', order: 3 },
  { id: 'cordis', order: 4 },
];

// dsh 网页端（dsh-client-ui-agent-preset）的逐字节基准：中文是 t() 的
// identity 键本身；en 逐字节拷贝自 dsh en 表；ru 为 dsh-im 自备翻译。
// 「PTC 模式」中间是普通空格 U+0020，不是全角或不可断行空格。
const BUILT_IN_LABELS = {
  zh: { standard: '标准模式', ptc: 'PTC 模式', minimal: '极简模式', cordis: '创造模式' },
  en: { standard: 'Standard mode', ptc: 'PTC mode', minimal: 'Minimal mode', cordis: 'Creator mode' },
  ru: { standard: 'Стандартный режим', ptc: 'PTC-режим', minimal: 'Минимальный режим', cordis: 'Творческий режим' },
};

after(() => {
  setImHostLanguage('zh');
});

test('内置预设 id 的中文显示名与 dsh 界面逐字节一致（含 PTC 的 U+0020 空格）', () => {
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({ items: PRODUCTION_LIST });
  assert.deepEqual(items.map((item) => item.label), [
    '标准模式', 'PTC 模式', '极简模式', '创造模式',
  ]);
  assert.deepEqual(items.map((item) => item.id), ['standard', 'ptc', 'minimal', 'cordis']);
  // 逐字节：PTC 标签第 4 个码位必须是普通空格 U+0020（BUILT_IN_LABELS 里
  // 的字面量也是普通空格，这里直接钉死码位，防止被排版空格悄悄替换）。
  const ptcLabel = items.find((item) => item.id === 'ptc').label;
  assert.equal(ptcLabel.codePointAt(3), 0x20);
  assert.equal(ptcLabel.includes('\u00a0'), false);
  assert.equal(ptcLabel.includes('　'), false);
  // 中文是 identity 语言：t() 的键就是这些字面量本身，en/ru 字典必须以
  // 完全相同的字节序列登记（否则内置名在 en/ru 下查不到键）。
  for (const label of Object.values(BUILT_IN_LABELS.zh)) {
    assert.ok(Object.hasOwn(EN, label), `EN dictionary must carry the zh key: ${label}`);
    assert.ok(Object.hasOwn(RU, label), `RU dictionary must carry the zh key: ${label}`);
  }
});

test('内置预设显示名跟随 en / ru 界面语言，逐字节等于字典登记值', () => {
  for (const language of ['en', 'ru']) {
    setImHostLanguage(language);
    const dictionary = language === 'en' ? EN : RU;
    const { items } = normalizeAgentPresetCatalog({ items: PRODUCTION_LIST });
    for (const item of items) {
      const expected = BUILT_IN_LABELS[language][item.id];
      assert.equal(item.label, expected, `${language} label for ${item.id}`);
      // 双保险：期望值必须正是该语言字典里这个中文键的登记译文。
      assert.equal(expected, dictionary[BUILT_IN_LABELS.zh[item.id]]);
      assert.notEqual(item.label, item.id, `${language} must not leak the bare id`);
    }
    // 字符串条目与对象条目走同一条内置表兜底。
    const fromStrings = normalizeAgentPresetCatalog({
      items: ['standard', 'ptc', 'minimal', 'cordis'],
    });
    assert.deepEqual(fromStrings.items.map((item) => item.label), [
      BUILT_IN_LABELS[language].standard,
      BUILT_IN_LABELS[language].ptc,
      BUILT_IN_LABELS[language].minimal,
      BUILT_IN_LABELS[language].cordis,
    ]);
  }
});

test('声明 name 的条目归声明所有：优先于内置表，也优先于 label，且不随语言变化', () => {
  setImHostLanguage('zh');
  const named = { id: 'custom', name: '自定义名' };
  for (const language of ['zh', 'en', 'ru']) {
    setImHostLanguage(language);
    const { items } = normalizeAgentPresetCatalog({
      items: [named, { id: 'standard', name: 'My Standard' }, { id: 'ptc', name: ' ', label: 'PTC 备名' }],
    });
    assert.deepEqual(items, [
      { id: 'custom', label: '自定义名' },
      // 内置 id 一旦声明 name 同样归声明所有（与 dsh 的 isBuiltInPreset 一致）。
      { id: 'standard', label: 'My Standard' },
      // 纯空白的 name 视同未声明：落回 label。
      { id: 'ptc', label: 'PTC 备名' },
    ]);
  }
  setImHostLanguage('zh');
  // name 先裁剪两侧空白，再按 128 字符截断。
  const longName = '长'.repeat(130);
  const { items } = normalizeAgentPresetCatalog({
    items: [{ id: 'custom', name: `  ${longName}  ` }],
  });
  assert.equal(items[0].label, longName.slice(0, 128));
});

test('label 兜底次序：name 缺失时用 label，label 也缺失才落到内置表或裸 id', () => {
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({
    items: [
      { id: 'standard', label: '自带 Label' },
      { id: 'ptc', label: '  ' },
      { id: 'marketing-jeep' },
      { id: 'another-jeep', label: '  ' },
    ],
  });
  assert.deepEqual(items, [
    { id: 'standard', label: '自带 Label' },
    // 纯空白 label 视同缺失：内置 id 落到 dsh 显示名。
    { id: 'ptc', label: 'PTC 模式' },
    // 非内置 id 才把裸 id 当标签（声明 label 与否都一样）。
    { id: 'marketing-jeep', label: 'marketing-jeep' },
    { id: 'another-jeep', label: 'another-jeep' },
  ]);
});

test('broken 条目剔除，其余条目保持原序', () => {
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({
    items: [
      { id: 'standard', order: 1 },
      { id: 'broken-one', name: 'Broken', broken: 'missing file', path: '/secret/broken' },
      { id: 'ptc', order: 2, broken: null },
      { id: 'cordis', order: 4 },
    ],
  });
  // broken: null 也算声明了 broken（!== undefined 即剔除），不留空壳。
  assert.deepEqual(items, [
    { id: 'standard', label: '标准模式' },
    { id: 'cordis', label: '创造模式' },
  ]);
});

test('纯字符串条目：内置 id 取 dsh 显示名，其余取裸 id，非法字符串剔除', () => {
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({
    items: ['standard', 'marketing-jeep', 'Not Valid', '', '  cordis  '],
  });
  assert.deepEqual(items, [
    { id: 'standard', label: '标准模式' },
    { id: 'marketing-jeep', label: 'marketing-jeep' },
    // id 先 trim 再校验，合法即保留。
    { id: 'cordis', label: '创造模式' },
  ]);
});

test('非法 id 条目剔除：大小写不合法、非字符串、缺 id 的对象都不要', () => {
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({
    items: [
      'Standard',
      42,
      null,
      {},
      { id: 42, name: 'numeric id' },
      { id: 'Not Valid', name: 'space id' },
      { id: '  standard  ', name: 'trimmable' },
      { id: 'ptc' },
    ],
  });
  // AGENT_PRESET_ID 要求小写开头；trim 后合法的 id 保留。
  assert.deepEqual(items, [
    { id: 'standard', label: 'trimmable' },
    { id: 'ptc', label: 'PTC 模式' },
  ]);
});

test('defaultId 归一：trim 后合法才保留，非法或缺失归空串', () => {
  setImHostLanguage('zh');
  assert.equal(
    normalizeAgentPresetCatalog({ defaultId: '  standard  ', items: [] }).defaultId,
    'standard',
  );
  assert.equal(normalizeAgentPresetCatalog({ defaultId: 'Not Valid', items: [] }).defaultId, '');
  assert.equal(normalizeAgentPresetCatalog({ defaultId: 42, items: [] }).defaultId, '');
  assert.equal(normalizeAgentPresetCatalog({ items: [] }).defaultId, '');
  assert.equal(normalizeAgentPresetCatalog({ defaultId: 'PTC', items: [] }).defaultId, '');
  assert.deepEqual(normalizeAgentPresetId(null), null);
  assert.deepEqual(normalizeAgentPresetId(undefined), null);
  assert.equal(normalizeAgentPresetId(' ptc '), 'ptc');
});

test('目录输入防御：非对象或数组形态一律空目录，items 非数组也空', () => {
  for (const value of [null, undefined, 42, 'catalog', PRODUCTION_LIST]) {
    assert.deepEqual(normalizeAgentPresetCatalog(value), EMPTY_AGENT_PRESET_CATALOG);
  }
  assert.deepEqual(normalizeAgentPresetCatalog({ items: 'nope' }), { defaultId: '', items: [] });
  // 重复 id 只保留第一个（先到先得），不被后面的同名条目覆盖。
  setImHostLanguage('zh');
  const { items } = normalizeAgentPresetCatalog({
    items: [{ id: 'standard', name: 'First' }, { id: 'standard', name: 'Second' }],
  });
  assert.deepEqual(items, [{ id: 'standard', label: 'First' }]);
});

test('listAgentPresetCatalog 按线上 harness 形状产出当前语言的目录', async () => {
  setImHostLanguage('zh');
  const catalog = await listAgentPresetCatalog({
    get(name) {
      assert.equal(name, 'agentPresets');
      return {
        defaultId: 'standard',
        list: async () => PRODUCTION_LIST.map((entry) => ({ ...entry })),
      };
    },
  });
  assert.deepEqual(catalog, {
    defaultId: 'standard',
    items: [
      { id: 'standard', label: '标准模式' },
      { id: 'ptc', label: 'PTC 模式' },
      { id: 'minimal', label: '极简模式' },
      { id: 'cordis', label: '创造模式' },
    ],
  });

  // service.defaultId 同样走归一：非法值不进目录。
  setImHostLanguage('en');
  const english = await listAgentPresetCatalog({
    get: () => ({ defaultId: 'Not Valid', list: async () => PRODUCTION_LIST }),
  });
  assert.deepEqual(english, {
    defaultId: '',
    items: PRODUCTION_LIST.map(({ id }) => ({ id, label: BUILT_IN_LABELS.en[id] })),
  });
});
