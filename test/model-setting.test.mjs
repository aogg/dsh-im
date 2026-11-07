import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HarnessClient } from '../src/channels/shared/harness-client.mjs';

import {
  EMPTY_MODEL_CATALOG,
  allModelsOptionId,
  allModelsProviderOf,
  confirmsModelSelection,
  listModelCatalog,
  modelCatalogHas,
  modelOptionsAllowed,
  modelSelectionId,
  normalizeModelCatalog,
  normalizeModelOptions,
  normalizeModelSelection,
  sameModelSelection,
  validateModelOptions,
  validateModelSelection,
} from '../src/channels/shared/model-setting.mjs';
import {
  BotWorkspaceStore,
  createBotWorkspaceScope,
  createWorkspaceAwareController,
} from '../src/channels/shared/bot-workspace-store.mjs';
import {
  SET_MODEL_ENDPOINT,
  validModelPayload,
} from '../plugin-src/host/channels/shared/model-setting-rpc.mjs';
import { createWeixinRpcHandler, WEIXIN_ENDPOINTS } from '../plugin-src/host/channels/weixin/rpc.mjs';
import { createFeishuRpcHandler, FEISHU_ENDPOINTS } from '../plugin-src/host/channels/feishu/rpc.mjs';
import { createDingtalkRpcHandler, DINGTALK_ENDPOINTS } from '../plugin-src/host/channels/dingtalk/rpc.mjs';
import { createWecomRpcHandler, WECOM_ENDPOINTS } from '../plugin-src/host/channels/wecom/rpc.mjs';
import { createQqRpcHandler, QQ_ENDPOINTS } from '../plugin-src/host/channels/qq/rpc.mjs';
import { createSlackRpcHandler, SLACK_ENDPOINTS } from '../plugin-src/host/channels/slack/rpc.mjs';
import { createTelegramRpcHandler, TELEGRAM_ENDPOINTS } from '../plugin-src/host/channels/telegram/rpc.mjs';
import { createDiscordRpcHandler, DISCORD_ENDPOINTS } from '../plugin-src/host/channels/discord/rpc.mjs';
import { createWhatsappRpcHandler, WHATSAPP_ENDPOINTS } from '../plugin-src/host/channels/whatsapp/rpc.mjs';

const MODEL = Object.freeze({ provider: 'openai', model: 'gpt-5' });
const REASONING_MODEL = Object.freeze({ ...MODEL, reasoningEffort: 'custom-max' });
const REASONING = Object.freeze({ efforts: [
  { id: 'off', name: 'Off', description: 'Fast responses' },
  { id: 'high', name: 'High' },
  { id: 'custom-max', name: 'Maximum' },
], defaultEffort: 'high' });
const CATALOG = Object.freeze({
  groups: Object.freeze([
    Object.freeze({
      id: 'openai',
      name: 'OpenAI',
      models: Object.freeze([
        Object.freeze({ id: 'gpt-5', name: 'GPT-5', reasoning: REASONING }),
        Object.freeze({ id: 'gpt-5-mini', name: 'GPT-5 mini' }),
      ]),
    }),
  ]),
  failures: Object.freeze([]),
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-model-setting-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  return { root, workspace, path: join(root, 'workspaces.json') };
}

test('model setting normalization exposes only valid public catalog fields', async () => {
  assert.equal(normalizeModelSelection(null), null);
  assert.deepEqual(normalizeModelSelection({ provider: ' openai ', model: ' gpt-5 ' }), MODEL);
  assert.equal(normalizeModelSelection({ provider: 'openai', model: 'bad\nmodel' }), null);
  assert.equal(modelSelectionId(MODEL), 'openai/gpt-5');
  assert.equal(modelCatalogHas(CATALOG, MODEL), true);
  assert.equal(modelCatalogHas(CATALOG, { provider: 'openai', model: 'missing' }), false);
  assert.throws(() => validateModelSelection({ provider: '', model: 'gpt-5' }), {
    code: 'model-selection-invalid',
  });

  const normalized = normalizeModelCatalog({
    groups: [
      {
        id: 'openai', name: ' OpenAI\n ', secret: 'do-not-copy',
        models: [
          { id: 'gpt-5', name: ' GPT-5 ', price: 99 },
          { id: 'gpt-5', name: 'duplicate' },
          { id: 'bad\nmodel', name: 'bad' },
        ],
      },
      { id: '', models: [{ id: 'ignored' }] },
    ],
    failures: [{ id: 'offline', name: ' Offline ', error: 'private stack' }],
  });
  assert.deepEqual(normalized, {
    groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] }],
    failures: [{ id: 'offline', name: 'Offline' }],
  });
  assert.equal(JSON.stringify(normalized).includes('do-not-copy'), false);
  assert.equal(JSON.stringify(normalized).includes('private stack'), false);

  assert.deepEqual(await listModelCatalog({ async listModels() { return CATALOG; } }), CATALOG);
  assert.deepEqual(await listModelCatalog({ async listModels() { throw new Error('offline'); } }),
    EMPTY_MODEL_CATALOG);
});

test('BotWorkspaceStore persists isolated per-bot models without clearing sessions', async (t) => {
  const { path, workspace } = await fixture(t);
  const store = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await Promise.all([store.ensure('bot_one'), store.ensure('bot_two')]);
  const generation = store.generationFor('bot_one');
  let clears = 0;

  await store.setModel('bot_one', MODEL, {
    clearSessions: async () => { clears += 1; },
  });
  assert.deepEqual(store.modelFor('bot_one'), MODEL);
  assert.equal(store.modelFor('bot_two'), null);
  assert.equal(store.generationFor('bot_one'), generation);
  assert.equal(clears, 0);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    version: 1,
    workspaces: { bot_one: workspace, bot_two: workspace },
    models: { bot_one: MODEL },
  });

  const reloaded = await new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load();
  assert.deepEqual(reloaded.modelFor('bot_one'), MODEL);
  assert.equal(reloaded.modelFor('bot_two'), null);
  await reloaded.setModel('bot_one', REASONING_MODEL);
  const effortReloaded = await new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load();
  assert.deepEqual(effortReloaded.modelFor('bot_one'), REASONING_MODEL);
  assert.equal(effortReloaded.modelFor('bot_two'), null);
  await reloaded.setModel('bot_one', MODEL);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).models.bot_one, MODEL);
  await reloaded.setModel('bot_one', null);
  assert.equal(reloaded.modelFor('bot_one'), null);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(path, 'utf8')), 'models'), false);
  await assert.rejects(reloaded.setModel('bot_one', { provider: '', model: 'gpt-5' }), {
    code: 'model-selection-invalid',
  });
  await assert.rejects(reloaded.setModel('missing', MODEL), {
    code: 'workspace-bot-not-found',
  });
});

test('workspace-aware model setting refreshes the catalog and rejects unavailable choices', async (t) => {
  const { path, workspace } = await fixture(t);
  const workspaces = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await workspaces.ensure('bot_one');
  let catalog = CATALOG;
  const base = {
    status() { return { bots: [{ botId: 'bot_one', connected: true }] }; },
  };
  const controller = createWorkspaceAwareController(base, {
    workspaces,
    stateFor: async () => ({ async clearSessions() {} }),
    modelCatalog: async () => catalog,
  });

  const initial = await controller.status();
  assert.deepEqual(initial.modelCatalog, CATALOG);
  assert.equal(initial.bots[0].model, null);
  const selected = await controller.updateModel('bot_one', MODEL);
  assert.deepEqual(selected.bots[0].model, MODEL);
  assert.deepEqual(selected.modelCatalog, CATALOG);

  const withEffort = await controller.updateModel('bot_one', REASONING_MODEL);
  assert.deepEqual(withEffort.bots[0].model, REASONING_MODEL);
  for (const model of [{ ...MODEL, reasoningEffort: 'unsupported' },
    { provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'high' }]) {
    await assert.rejects(controller.updateModel('bot_one', model), { code: 'model-reasoning-unavailable' });
    assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);
  }
  // The catalog can drop all effort metadata while the saved override remains.
  catalog = { groups: [{ id: 'openai', models: [{ id: 'gpt-5' }] }], failures: [] };
  await assert.rejects(controller.updateModel('bot_one', REASONING_MODEL), {
    code: 'model-reasoning-unavailable',
  });
  const restored = await controller.updateModel('bot_one', MODEL);
  assert.deepEqual(restored.bots[0].model, MODEL);

  catalog = { groups: [], failures: [] };
  await assert.rejects(controller.updateModel('bot_one', MODEL), {
    code: 'model-selection-unavailable',
  });
  assert.deepEqual(workspaces.modelFor('bot_one'), MODEL);
  const cleared = await controller.updateModel('bot_one', null);
  assert.equal(cleared.bots[0].model, null);
  assert.deepEqual(cleared.modelCatalog, catalog);
});

test('scoped harness updateModel persists a validated bot-level model default', async (t) => {
  const { path, workspace } = await fixture(t);
  const workspaces = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await workspaces.ensure('bot_one');
  const state = { sessionFor: () => null, setSession: async () => true };
  const scope = createBotWorkspaceScope({
    async listModels() { return CATALOG; },
  }, { botId: 'bot_one', workspaces, state });

  // 合法选择：写入成功且 modelFor 读回一致（含推理等级）。
  assert.deepEqual(await scope.harness.updateModel(MODEL), MODEL);
  assert.deepEqual(workspaces.modelFor('bot_one'), MODEL);
  assert.deepEqual(await scope.harness.updateModel(REASONING_MODEL), REASONING_MODEL);
  assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);

  // 实时目录里没有的模型 → model-selection-unavailable，已保存默认保持不变。
  await assert.rejects(scope.harness.updateModel({ provider: 'openai', model: 'missing' }), {
    code: 'model-selection-unavailable',
  });
  assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);

  // reasoningEffort 不被该模型支持 → model-reasoning-unavailable。
  await assert.rejects(scope.harness.updateModel({ ...MODEL, reasoningEffort: 'unsupported' }), {
    code: 'model-reasoning-unavailable',
  });
  assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);

  // incarnation 不匹配（机器人被移除后重绑）→ workspace-bot-not-found。
  const incarnation = workspaces.incarnationFor('bot_one');
  await workspaces.remove('bot_one');
  await workspaces.ensure('bot_one');
  assert.notEqual(workspaces.incarnationFor('bot_one'), incarnation);
  await assert.rejects(scope.harness.updateModel(MODEL), { code: 'workspace-bot-not-found' });
  assert.equal(workspaces.modelFor('bot_one'), null);
});

test('saving model settings bypasses the shared catalog cache and reuses the fresh response', async (t) => {
  const { path, workspace } = await fixture(t);
  const workspaces = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await workspaces.ensure('bot_one');
  let catalog = structuredClone(CATALOG);
  let reads = 0;
  const success = (rpcId, value) => ({ rpcId, result: { ok: true, value } });
  const harness = new HarnessClient({ workspace, apiProxy: {
    host: { describe: ({ rpcId }) => success(rpcId, {}) },
    llm: { models: ({ rpcId, payload }) => {
      assert.deepEqual(payload, {});
      reads += 1;
      return success(rpcId, structuredClone(catalog));
    } },
  } });
  const controller = createWorkspaceAwareController({
    status() { return { bots: [{ botId: 'bot_one' }] }; },
  }, {
    workspaces, stateFor: async () => ({}),
    modelCatalog: (options) => listModelCatalog(harness, options),
  });
  await controller.status();
  await controller.status();
  assert.equal(reads, 1);
  catalog.groups[0].models[0].reasoning.efforts = [{ id: 'off', name: 'Off' }];
  await assert.rejects(controller.updateModel('bot_one', REASONING_MODEL), { code: 'model-reasoning-unavailable' });
  assert.equal(workspaces.modelFor('bot_one'), null);
  assert.equal(reads, 2);
  catalog.groups[0].models = [];
  await assert.rejects(controller.updateModel('bot_one', MODEL), { code: 'model-selection-unavailable' });
  assert.equal(workspaces.modelFor('bot_one'), null);
  catalog.groups[0].models = [{ id: 'new-model', name: 'New model' }];
  const newModel = { provider: 'openai', model: 'new-model' };
  const before = reads;
  const saved = await controller.updateModel('bot_one', newModel);
  assert.deepEqual(workspaces.modelFor('bot_one'), newModel);
  assert.deepEqual(saved.modelCatalog, catalog);
  assert.equal(reads, before + 1, 'the save response reuses the validation read');
});

test('shared model RPC payload accepts only the exact bot.model.set contract', () => {
  assert.equal(SET_MODEL_ENDPOINT, 'bot.model.set');
  assert.equal(validModelPayload({ botId: 'bot_one', model: MODEL }), true);
  assert.equal(validModelPayload({ botId: 'bot_one', model: REASONING_MODEL }), true);
  assert.equal(validModelPayload({ botId: 'bot_one', model: null }), true);
  assert.equal(validModelPayload({ botId: 'bot_one', model: MODEL, extra: true }), false);
  assert.equal(validModelPayload({ botId: '../bad', model: MODEL }), false);
  assert.equal(validModelPayload({ botId: 'bot_one', model: { ...MODEL, extra: true } }), false);
  assert.equal(validModelPayload({ botId: 'bot_one', provider: 'openai', model: 'gpt-5' }), false);
  for (const reasoningEffort of ['', ' ', null, 1, [], {}, 'bad\neffort', 'a'.repeat(257)]) {
    assert.equal(validModelPayload({ botId: 'bot_one', model: { ...MODEL, reasoningEffort } }), false);
  }
});

function controllerFixture() {
  const calls = [];
  const snapshot = (model = null) => ({
    schemaVersion: 2,
    revision: 1,
    modelCatalog: CATALOG,
    bots: [{
      botId: 'bot_one',
      configured: true,
      connected: true,
      state: 'connected',
      model,
    }],
  });
  const controller = {
    status: async () => snapshot(),
    bindCredentials: async () => snapshot(),
    reconnectBot: async () => snapshot(),
    deleteBot: async () => ({ ...snapshot(), bots: [] }),
    startProvisioning: async () => ({}),
    registrationStatus: async () => ({}),
    cancelProvisioning: async () => ({}),
    submitVerification: async () => ({}),
    approveSender: async () => snapshot(),
    revokeSender: async () => snapshot(),
    startRegistration: async () => ({}),
    cancelRegistration: async () => ({}),
    disconnect: async () => snapshot(),
    async updateModel(botId, model, projectStatus) {
      calls.push({ botId, model });
      const value = snapshot(model);
      return projectStatus ? projectStatus(value) : value;
    },
  };
  return { controller, calls };
}

test('all nine Host RPCs expose and execute the unified model-setting contract', async () => {
  const factories = [
    ['weixin', createWeixinRpcHandler, WEIXIN_ENDPOINTS],
    ['feishu', createFeishuRpcHandler, FEISHU_ENDPOINTS],
    ['dingtalk', createDingtalkRpcHandler, DINGTALK_ENDPOINTS],
    ['wecom', createWecomRpcHandler, WECOM_ENDPOINTS],
    ['qq', createQqRpcHandler, QQ_ENDPOINTS],
    ['slack', createSlackRpcHandler, SLACK_ENDPOINTS],
    ['telegram', createTelegramRpcHandler, TELEGRAM_ENDPOINTS],
    ['discord', createDiscordRpcHandler, DISCORD_ENDPOINTS],
    ['whatsapp', createWhatsappRpcHandler, WHATSAPP_ENDPOINTS],
  ];
  for (const [channel, createHandler, endpoints] of factories) {
    const { controller, calls } = controllerFixture();
    const handler = createHandler(controller);
    assert.equal(endpoints.setModel, SET_MODEL_ENDPOINT, channel);
    const result = await handler(endpoints.setModel, { botId: 'bot_one', model: REASONING_MODEL });
    assert.equal(result.ok, true, `${channel}: ${JSON.stringify(result)}`);
    assert.deepEqual(calls, [{ botId: 'bot_one', model: REASONING_MODEL }], channel);
    assert.deepEqual(result.value?.bots?.[0]?.model, REASONING_MODEL, `${channel} model projection`);
    assert.deepEqual(result.value?.modelCatalog, CATALOG, `${channel} catalog projection`);
    const invalid = await handler(endpoints.setModel, {
      botId: 'bot_one', model: { ...MODEL, extra: true },
    });
    assert.equal(invalid.ok, false, channel);
    assert.equal(invalid.error.code, 'bad-request', channel);
    assert.equal(calls.length, 1, channel);
    controller.updateModel = async () => {
      const error = new Error('当前模型不支持所选思考强度，请重新选择。');
      error.code = 'model-reasoning-unavailable';
      throw error;
    };
    const unavailable = await handler(endpoints.setModel, { botId: 'bot_one', model: REASONING_MODEL });
    assert.equal(unavailable.ok, false, channel);
    assert.equal(unavailable.error.code, 'model-reasoning-unavailable', channel);
    assert.equal(unavailable.error.message, '当前模型不支持所选思考强度，请重新选择。', channel);
  }
});

test('reasoning catalog exposes sanitized public metadata and preserves opaque effort IDs', () => {
  const normalized = normalizeModelCatalog({ groups: [{ id: 'provider', models: [{
    id: 'model', description: ' A model\n description ',
    reasoning: { secret: 'private', defaultEffort: 'custom-max', efforts: [
      { id: 'custom-max', name: ' Maximum\n ', description: ' More\n thinking ', secret: 'private' },
      { id: 'custom-max', name: 'duplicate' },
      { id: '3', name: 'Third' }, { id: 'off' },
      { id: 'bad\neffort' }, null, { id: '' },
    ] },
  }] }], failures: [] });
  assert.deepEqual(normalized.groups[0].models[0], {
    id: 'model', name: 'model', description: 'A model description',
    reasoning: { defaultEffort: 'custom-max', efforts: [
      { id: 'custom-max', name: 'Maximum', description: 'More thinking' },
      { id: '3', name: 'Third' }, { id: 'off', name: 'off' },
    ] },
  });
  assert.deepEqual(normalizeModelCatalog(normalized), normalized);
  assert.deepEqual(normalizeModelSelection(REASONING_MODEL), REASONING_MODEL);
  assert.equal(sameModelSelection(MODEL, REASONING_MODEL), false);
  assert.equal(confirmsModelSelection(REASONING_MODEL, MODEL), true);
  assert.equal(confirmsModelSelection(MODEL, REASONING_MODEL), false);
  assert.equal(confirmsModelSelection({ ...MODEL, reasoningEffort: 'high' }, REASONING_MODEL), false);
});

// ── 工作区级模型记忆（5.8.9）：workspaceModels 存取 / normalize / 守卫 ─────────

test('BotWorkspaceStore persists per-workspace model memories and reads them back', async (t) => {
  const { path, workspace } = await fixture(t);
  const workspace2 = join(await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-ws2-'))), 'ws2');
  await mkdir(workspace2);
  const store = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await store.ensure('bot_one');
  await store.ensure('bot_two');
  assert.equal(store.workspaceModelFor('bot_one', workspace), null, 'an empty store has no memories');

  // 非规范路径写入与读取走同一把 resolve 钥匙。
  await store.setWorkspaceModel('bot_one', join(workspace, 'nested', '..'), MODEL);
  assert.deepEqual(store.workspaceModelFor('bot_one', workspace), MODEL);
  assert.equal(store.workspaceModelFor('bot_two', workspace), null, 'memories are per bot');
  await store.setWorkspaceModel('bot_one', workspace2, REASONING_MODEL);
  assert.deepEqual(store.workspaceModelFor('bot_one', workspace2), REASONING_MODEL);
  assert.equal(store.modelFor('bot_one'), null, 'workspace memories never touch the bot-level default');

  // 持久化形状：顶层 workspaceModels = botId → 规范化工作区路径 → 选择。
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(stored, {
    version: 1,
    workspaces: { bot_one: workspace, bot_two: workspace },
    workspaceModels: {
      bot_one: { [workspace]: MODEL, [workspace2]: REASONING_MODEL },
    },
  });

  const reloaded = await new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load();
  assert.deepEqual(reloaded.workspaceModelFor('bot_one', workspace), MODEL);
  assert.deepEqual(reloaded.workspaceModelFor('bot_one', workspace2), REASONING_MODEL);

  // null 删除：只删该工作区键，其余记忆原样保留。
  await reloaded.setWorkspaceModel('bot_one', workspace2, null);
  assert.equal(reloaded.workspaceModelFor('bot_one', workspace2), null);
  const partial = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(partial.workspaceModels, { bot_one: { [workspace]: MODEL } });

  // 删除最后一条：bot 条目与顶层键一起消失，文档回到无记忆形状。
  await reloaded.setWorkspaceModel('bot_one', workspace, null);
  const cleared = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.hasOwn(cleared, 'workspaceModels'), false);
  assert.equal((await new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load())
    .workspaceModelFor('bot_one', workspace), null);
});

test('workspace model memories load as empty from old documents and fail closed when damaged', async (t) => {
  const { path, workspace } = await fixture(t);
  await writeFile(path, JSON.stringify({
    version: 1,
    workspaces: { bot_one: workspace },
    models: { bot_one: MODEL },
  }));
  const reloaded = await new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load();
  assert.equal(reloaded.workspaceModelFor('bot_one', workspace), null, 'a missing field reads as no memories');
  assert.deepEqual(reloaded.modelFor('bot_one'), MODEL, 'the bot-level default survives untouched');

  await writeFile(path, JSON.stringify({
    version: 1,
    workspaces: { bot_one: workspace },
    workspaceModels: [],
  }));
  await assert.rejects(new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load(), /workspace config is invalid/u);

  await writeFile(path, JSON.stringify({
    version: 1,
    workspaces: { bot_one: workspace },
    workspaceModels: { bot_one: { 'not-absolute': MODEL } },
  }));
  await assert.rejects(new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load(), /workspace config is invalid/u);

  await writeFile(path, JSON.stringify({
    version: 1,
    workspaces: { bot_one: workspace },
    workspaceModels: { bot_one: { [workspace]: { provider: 'openai', model: 'bad\nmodel' } } },
  }));
  await assert.rejects(new BotWorkspaceStore(path, { defaultWorkspace: tmpdir() }).load(), /workspace config is invalid/u);
});

test('setWorkspaceModel guards bots, incarnations, paths, and rolls back failed writes', async (t) => {
  const { path, workspace } = await fixture(t);
  const store = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await store.ensure('bot_one');

  await assert.rejects(store.setWorkspaceModel('missing', workspace, MODEL), { code: 'workspace-bot-not-found' });
  await assert.rejects(store.setWorkspaceModel('bot_one', 'relative/path', MODEL), { code: 'workspace-not-absolute' });
  await assert.rejects(store.setWorkspaceModel('bot_one', workspace, { provider: '', model: 'gpt-5' }), {
    code: 'model-selection-invalid',
  });

  // 持久化失败：内存回滚到写前值，恢复文件后同一写入可重试成功。
  await store.setWorkspaceModel('bot_one', workspace, MODEL);
  const before = await readFile(path, 'utf8');
  await rm(path);
  await mkdir(path);
  await assert.rejects(store.setWorkspaceModel('bot_one', workspace, REASONING_MODEL));
  assert.deepEqual(store.workspaceModelFor('bot_one', workspace), MODEL, 'a failed write keeps the old memory');
  await rm(path, { recursive: true });
  await writeFile(path, before);
  await store.setWorkspaceModel('bot_one', workspace, REASONING_MODEL);
  assert.deepEqual(store.workspaceModelFor('bot_one', workspace), REASONING_MODEL);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).workspaceModels, {
    bot_one: { [workspace]: REASONING_MODEL },
  });

  // incarnation 不匹配（机器人被移除后重绑）：守卫拒绝，且旧记忆随移除一并清掉。
  const incarnation = store.incarnationFor('bot_one');
  await store.remove('bot_one');
  await store.ensure('bot_one');
  assert.notEqual(store.incarnationFor('bot_one'), incarnation);
  assert.equal(store.workspaceModelFor('bot_one', workspace), null, 'removal clears the bot memories');
  await assert.rejects(store.setWorkspaceModel('bot_one', workspace, MODEL, { incarnation }), {
    code: 'workspace-bot-not-found',
  });
});

// ── scoped harness：updateModel 写入目标 / createSession 继承链 / rememberedModel ──

async function scopeFixture(t) {
  const { root, path, workspace } = await fixture(t);
  const workspace2 = join(root, 'ws2');
  await mkdir(workspace2);
  const workspaces = await new BotWorkspaceStore(path, { defaultWorkspace: workspace }).load();
  await workspaces.ensure('bot_one');
  await workspaces.setNotification('bot_one', { events: { completed: true }, workspaces: [], directories: ['/'] });
  return { path, workspace, workspace2, workspaces };
}

test('scoped updateModel writes the workspace memory only with a conversationKey', async (t) => {
  const { workspace, workspace2, workspaces } = await scopeFixture(t);
  const state = { sessionFor: () => null, setSession: async () => true };
  const scope = createBotWorkspaceScope({
    async listModels() { return CATALOG; },
  }, { botId: 'bot_one', workspaces, state });

  // 带 conversationKey：写「当前机器人 + 会话所在工作区」的记忆，bot 级保持原样。
  assert.deepEqual(
    await scope.harness.updateModel(MODEL, { conversationKey: 'direct:ou_user' }), MODEL);
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace), MODEL);
  assert.equal(workspaces.modelFor('bot_one'), null);

  // 会话被 /conv 切到另一个工作区后，记忆跟着那把工作区钥匙走。
  await workspaces.setConversationWorkspace('bot_one', 'direct:ou_chat', workspace2);
  assert.deepEqual(
    await scope.harness.updateModel({ provider: 'openai', model: 'gpt-5-mini' },
      { conversationKey: 'direct:ou_chat' }),
    { provider: 'openai', model: 'gpt-5-mini' });
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace2), { provider: 'openai', model: 'gpt-5-mini' });
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace), MODEL, 'the first memory stays');

  // 不带 conversationKey：维持 bot 级默认（Web 面板语义），工作区记忆不被改写。
  assert.deepEqual(await scope.harness.updateModel(REASONING_MODEL), REASONING_MODEL);
  assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace), MODEL);
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace2), { provider: 'openai', model: 'gpt-5-mini' });

  // 校验失败不动任何记忆。
  await assert.rejects(
    scope.harness.updateModel({ provider: 'openai', model: 'missing' }, { conversationKey: 'direct:ou_user' }),
    { code: 'model-selection-unavailable' },
  );
  assert.deepEqual(workspaces.workspaceModelFor('bot_one', workspace), MODEL);
  assert.deepEqual(workspaces.modelFor('bot_one'), REASONING_MODEL);

  // 过期 scope（机器人重绑）：读记忆返回 null、写记忆拒绝，绝不串台。
  const incarnation = workspaces.incarnationFor('bot_one');
  await workspaces.remove('bot_one');
  await workspaces.ensure('bot_one');
  assert.notEqual(workspaces.incarnationFor('bot_one'), incarnation);
  assert.equal(await scope.harness.rememberedModel({ conversationKey: 'direct:ou_user' }), null);
  await assert.rejects(
    scope.harness.updateModel(MODEL, { conversationKey: 'direct:ou_user' }),
    { code: 'workspace-bot-not-found' },
  );
});

test('createSession inherits the remembered model: workspace memory over bot-level over default', async (t) => {
  const { workspace, workspace2, workspaces } = await scopeFixture(t);
  const state = { sessionFor: () => null, setSession: async () => true };
  const creations = [];
  const selections = [];
  const scope = createBotWorkspaceScope({
    async listModels() { return CATALOG; },
    async createSession(options) {
      creations.push(options);
      return `session-${creations.length}`;
    },
    async selectSessionModel(sessionId, model) {
      selections.push([sessionId, model]);
      return { selected: model };
    },
  }, { botId: 'bot_one', workspaces, state });

  // 无任何记忆：不选模型，只落在默认工作区。
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-1');
  assert.deepEqual(creations.at(-1), { workspace });
  assert.equal(selections.length, 0);

  // 只有 bot 级记忆：新会话继承它。
  await workspaces.setModel('bot_one', MODEL);
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-2');
  assert.deepEqual(selections.at(-1), ['session-2', MODEL]);

  // 工作区记忆优先于 bot 级记忆。
  await workspaces.setWorkspaceModel('bot_one', workspace, { provider: 'openai', model: 'gpt-5-mini' });
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-3');
  assert.deepEqual(selections.at(-1), ['session-3', { provider: 'openai', model: 'gpt-5-mini' }]);

  // 会话被切到另一工作区：继承那把工作区自己的记忆。
  await workspaces.setConversationWorkspace('bot_one', 'direct:u2', workspace2);
  await workspaces.setWorkspaceModel('bot_one', workspace2, REASONING_MODEL);
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u2' }), 'session-4');
  assert.deepEqual(creations.at(-1), { workspace: workspace2 });
  assert.deepEqual(selections.at(-1), ['session-4', REASONING_MODEL]);

  // 显式 inheritBotModel:false（/model 新建路径）不做任何继承。
  assert.equal(await scope.harness.createSession({
    conversationKey: 'direct:u', inheritBotModel: false,
  }), 'session-5');
  assert.equal(selections.length, 3, 'no inherited selection happened');

  // 读回确认与请求不一致 → model-selection-mismatch，绝不静默错配。
  // （工作区记忆是 gpt-5-mini，读回假装选成 gpt-5 → 不匹配即拒绝。）
  const mismatching = createBotWorkspaceScope({
    async listModels() { return CATALOG; },
    async createSession() { return 'session-6'; },
    async selectSessionModel() { return { selected: MODEL }; },
  }, { botId: 'bot_one', workspaces, state });
  await assert.rejects(mismatching.harness.createSession({ conversationKey: 'direct:u' }), {
    code: 'model-selection-mismatch',
  });
});

test('a restricted model list filters the inheritance candidates level by level', async (t) => {
  const { workspace, workspaces } = await scopeFixture(t);
  const state = { sessionFor: () => null, setSession: async () => true };
  const selections = [];
  let created = 0;
  const scope = createBotWorkspaceScope({
    async listModels() { return CATALOG; },
    async createSession() { created += 1; return `session-${created}`; },
    async selectSessionModel(sessionId, model) {
      selections.push([sessionId, model]);
      return { selected: model };
    },
  }, { botId: 'bot_one', workspaces, state });
  await workspaces.setWorkspaceModel('bot_one', workspace, MODEL);
  // 列表先于 bot 级默认写入：当前默认不再被并进可选列表，两级记忆都被排除。
  await workspaces.setModelOptions('bot_one', ['openai/gpt-5-mini']);
  await workspaces.setModel('bot_one', REASONING_MODEL);

  // 可选列表把两级记忆都排除：不继承任何模型，也不给出记忆读数。
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-1');
  assert.equal(selections.length, 0);
  assert.equal(await scope.harness.rememberedModel({ conversationKey: 'direct:u' }), null);

  // 列表放开后工作区记忆第一个命中。
  await workspaces.setModelOptions('bot_one', ['openai/gpt-5']);
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-2');
  assert.deepEqual(selections.at(-1), ['session-2', MODEL]);
  assert.deepEqual(await scope.harness.rememberedModel({ conversationKey: 'direct:u' }), MODEL);

  // 清掉工作区记忆 → 逐级回退到 bot 级记忆（同样过列表）。
  await workspaces.setWorkspaceModel('bot_one', workspace, null);
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-3');
  assert.deepEqual(selections.at(-1), ['session-3', REASONING_MODEL]);
  assert.deepEqual(await scope.harness.rememberedModel({ conversationKey: 'direct:u' }), REASONING_MODEL);

  // 两级都没有 → 默认，无选择。
  await workspaces.setModel('bot_one', null);
  assert.equal(await scope.harness.createSession({ conversationKey: 'direct:u' }), 'session-4');
  assert.equal(selections.length, 2);
  assert.equal(await scope.harness.rememberedModel({ conversationKey: 'direct:u' }), null);

  // 列表放开到 mini 后工作区记忆优先于 bot 级记忆（过滤不改变优先级），
  // 无 conversationKey 的读数落在默认工作区记忆上。
  await workspaces.setWorkspaceModel('bot_one', workspace, { provider: 'openai', model: 'gpt-5-mini' });
  await workspaces.setModelOptions('bot_one', ['openai/gpt-5-mini']);
  assert.deepEqual(await scope.harness.rememberedModel({ conversationKey: 'direct:u' }),
    { provider: 'openai', model: 'gpt-5-mini' });
  assert.deepEqual(await scope.harness.rememberedModel(), { provider: 'openai', model: 'gpt-5-mini' });
});

test('provider "全部" sentinel reuses the existing option validation and expands as a predicate', () => {
  const all = allModelsOptionId('openai');
  assert.equal(all, 'openai/*');
  assert.equal(allModelsOptionId(''), null);
  assert.equal(allModelsProviderOf(all), 'openai');
  assert.equal(allModelsProviderOf('openai/gpt-5'), null);
  assert.equal(allModelsProviderOf('bad'), null);
  // 沿用普通 provider/model 形状：读写两侧的校验无需改动，旧文档缺该字段照常读入。
  assert.deepEqual(
    normalizeModelOptions(['openai/*', 'openai/gpt-5', 'openai/*', 'nope']),
    ['openai/*', 'openai/gpt-5'],
  );
  assert.deepEqual(validateModelOptions([all]), [all]);
  // 未配置 = 全部；精确命中；provider 通配命中；其它 provider 不命中。
  assert.equal(modelOptionsAllowed(null, 'openai', 'gpt-5'), true);
  assert.equal(modelOptionsAllowed([], 'openai', 'gpt-5'), true);
  assert.equal(modelOptionsAllowed(['openai/gpt-5'], 'openai', 'gpt-5'), true);
  assert.equal(modelOptionsAllowed(['openai/gpt-5'], 'openai', 'brand-new'), false);
  assert.equal(modelOptionsAllowed([all], 'openai', 'brand-new'), true);
  assert.equal(modelOptionsAllowed([all], 'deepseek', 'v3'), false);
  assert.equal(modelOptionsAllowed(new Set([all]), 'openai', 'brand-new'), true);
});

test('a provider "全部" option automatically covers models added after the config was saved', async (t) => {
  const { workspaces } = await scopeFixture(t);
  const state = { sessionFor: () => null, setSession: async () => true };
  // 保存时目录里只有 gpt-5 / gpt-5-mini；这里用哨兵，不展开成当时的具体 id。
  await workspaces.setModelOptions('bot_one', ['openai/*']);
  const extended = {
    groups: [
      {
        id: 'openai', name: 'OpenAI', models: [
          { id: 'gpt-5', name: 'GPT-5' },
          { id: 'gpt-5-mini', name: 'GPT-5 mini' },
          { id: 'gpt-6-new', name: 'GPT-6 (added later)' },
        ],
      },
      { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v3', name: 'V3' }] },
    ],
    current: { provider: 'openai', model: 'gpt-5' },
    failures: [],
  };
  const scope = createBotWorkspaceScope({
    async listModels() { return extended; },
    async createSession() { return 'session-1'; },
    async selectSessionModel(_id, model) { return { selected: model }; },
  }, { botId: 'bot_one', workspaces, state });
  // 目录出口：该 provider 的全部模型（含保存后新增的）保留，其它 provider 裁掉；
  // 当前模型仍被允许，不误报 modelOptionsRestricted。
  const catalog = await scope.harness.listModels();
  assert.deepEqual(catalog.groups.map((g) => [g.id, g.models.map((m) => m.id)]), [
    ['openai', ['gpt-5', 'gpt-5-mini', 'gpt-6-new']],
  ]);
  assert.equal(catalog.modelOptionsRestricted, undefined);
  // 写入口：保存配置时还不存在的模型也能选（服务端强制，不依赖前端过滤）。
  await scope.harness.updateModel({ provider: 'openai', model: 'gpt-6-new' });
  // 其它 provider 依旧拒绝；哨兵不越权。
  await assert.rejects(
    scope.harness.updateModel({ provider: 'deepseek', model: 'v3' }),
    { code: 'model-not-allowed' },
  );
});
