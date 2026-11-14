import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROMPTS_ENDPOINTS,
  PROMPTS_RPC_CHANNEL,
  createPromptsHandler,
  installPromptsRpc,
} from '../plugin-src/host/prompts-rpc.mjs';
import {
  COMPLETION_SUMMARY_SKILL,
  COMPLETION_SUMMARY_SKILL_NAME,
} from '../plugin-src/host/completion-summary-skill.mjs';
import {
  createOutboundArtifactTool,
  outboundArtifactToolMeta,
} from '../src/channels/shared/semantic/artifact.mjs';
import {
  createGroupHistoryTools,
  groupHistoryToolsMeta,
} from '../src/channels/shared/group-history-access.mjs';

const TOOL_NAMES = ['dsh_im_return_file', 'dsh_im_group_history', 'dsh_im_group_file'];

function ctxWithSkills(get) {
  return { reflect: { get: (key) => (key === 'skills' ? { get } : undefined) } };
}

test('the prompts channel and endpoint names are stable', () => {
  assert.equal(PROMPTS_RPC_CHANNEL, '/dsh-im-prompts');
  assert.equal(PROMPTS_ENDPOINTS.get, 'prompts.get');
});

test('bad requests answer a stable bad-request code', async () => {
  const handler = createPromptsHandler({});
  for (const [endpoint, payload] of [
    ['prompts.other', {}],
    ['prompts.get', null],
    ['prompts.get', 'x'],
    ['prompts.get', []],
    ['prompts.get', { extra: true }],
  ]) {
    const result = await handler(endpoint, payload);
    assert.equal(result.ok, false, `${endpoint} with ${JSON.stringify(payload)} is refused`);
    assert.equal(result.error.code, 'bad-request');
  }
});

test('the happy path returns the built-in skill and metadata-only tools', async () => {
  const handler = createPromptsHandler({});
  const result = await handler(PROMPTS_ENDPOINTS.get, {});
  assert.equal(result.ok, true);
  const { skill, tools } = result.value;
  assert.deepEqual(Object.keys(skill).sort(),
    ['content', 'description', 'invocation', 'name', 'source', 'whenToUse']);
  assert.equal(skill.name, COMPLETION_SUMMARY_SKILL_NAME);
  assert.equal(skill.invocation.modelInvocable, true);
  assert.equal(skill.invocation.userInvocable, false, 'the skill stays out of the Web skill menu');
  assert.equal(skill.content, COMPLETION_SUMMARY_SKILL.content);
  assert.equal(skill.description, COMPLETION_SUMMARY_SKILL.description);
  assert.equal(skill.whenToUse, COMPLETION_SUMMARY_SKILL.whenToUse);
  assert.equal(skill.source, 'runtime');

  assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
  for (const tool of tools) {
    assert.deepEqual(Object.keys(tool), ['name', 'description', 'parameters'],
      'only model-facing metadata crosses the RPC');
    assert.equal('execute' in tool, false, 'execute never crosses the RPC');
    assert.equal('output' in tool, false, 'output never crosses the RPC');
  }
  const returnTool = tools[0];
  assert.ok(Array.isArray(returnTool.parameters.required)
    && returnTool.parameters.required.includes('path'),
  'dsh_im_return_file requires path');
});

test('a live async skill registration wins over the built-in definition', async () => {
  const live = {
    name: 'live-skill',
    description: 'live description',
    whenToUse: 'live when-to-use',
    content: 'live body',
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: false },
  };
  const handler = createPromptsHandler(ctxWithSkills(async () => live));
  const result = await handler(PROMPTS_ENDPOINTS.get, {});
  assert.equal(result.ok, true);
  assert.equal(result.value.skill.name, 'live-skill');
  assert.equal(result.value.skill.description, 'live description');
  assert.equal(result.value.skill.whenToUse, 'live when-to-use');
  assert.equal(result.value.skill.content, 'live body');
  assert.equal(result.value.skill.invocation.userInvocable, false);
});

test('a synchronous skill lookup is honored too', async () => {
  // 老宿主只暴露同步 get：返回值照样被归一化，缺省字段落回内置常量。
  const live = { name: 'sync-skill', content: 'sync body' };
  const handler = createPromptsHandler(ctxWithSkills(() => live));
  const result = await handler(PROMPTS_ENDPOINTS.get, {});
  assert.equal(result.value.skill.name, 'sync-skill');
  assert.equal(result.value.skill.content, 'sync body');
  assert.equal(result.value.skill.description, COMPLETION_SUMMARY_SKILL.description);
  assert.equal(result.value.skill.whenToUse, COMPLETION_SUMMARY_SKILL.whenToUse);
});

test('read failures fall back to the built-in skill instead of an empty panel', async () => {
  const throwing = createPromptsHandler(ctxWithSkills(() => { throw new Error('registry gone'); }));
  const rejected = createPromptsHandler(ctxWithSkills(async () => { throw new Error('async registry gone'); }));
  const nullAnswer = createPromptsHandler(ctxWithSkills(() => null));
  const stringAnswer = createPromptsHandler(ctxWithSkills(() => 'not-a-record'));
  const noGet = createPromptsHandler({ reflect: { get: () => ({}) } });
  const noService = createPromptsHandler(undefined);
  for (const handler of [throwing, rejected, nullAnswer, stringAnswer, noGet, noService]) {
    const result = await handler(PROMPTS_ENDPOINTS.get, {});
    assert.equal(result.ok, true);
    assert.equal(result.value.skill.name, COMPLETION_SUMMARY_SKILL_NAME);
    assert.equal(result.value.skill.content, COMPLETION_SUMMARY_SKILL.content);
    assert.deepEqual(result.value.skill.invocation, { modelInvocable: true, userInvocable: false });
    assert.deepEqual(result.value.tools.map((tool) => tool.name), TOOL_NAMES);
  }
});

test('tool metadata matches the executable definitions exactly', () => {
  // outboundArtifactToolMeta 被 createOutboundArtifactTool 原样展开：
  // 除 output/execute 外的键必须与 meta 完全一致，页面展示与线上工具不漂移。
  const { definition } = createOutboundArtifactTool({ registry: {} });
  const { output: artifactOutput, execute: artifactExecute, ...artifactMeta } = definition;
  assert.equal(typeof artifactExecute, 'function');
  assert.ok(artifactOutput, 'the executable tool carries an output schema');
  assert.deepEqual(artifactMeta, outboundArtifactToolMeta());

  const historyTools = createGroupHistoryTools({});
  assert.deepEqual(
    historyTools.map((tool) => tool.name),
    ['dsh_im_group_history', 'dsh_im_group_file'],
  );
  const metas = groupHistoryToolsMeta();
  for (const [index, tool] of historyTools.entries()) {
    const { output: toolOutput, execute: toolExecute, ...meta } = tool;
    assert.equal(typeof toolExecute, 'function');
    assert.ok(toolOutput);
    assert.deepEqual(meta, metas[index]);
  }
});

test('installPromptsRpc registers the channel on the connection fetch registry', async () => {
  const registered = [];
  const ctx = { connection: { fetch: { register: (entry) => { registered.push(entry); return entry; } } } };
  installPromptsRpc(ctx);
  assert.equal(registered.length, 1);
  const entry = registered[0];
  assert.equal(entry.path, '/api/dsh-im/dsh-im-prompts');
  assert.deepEqual(entry.methods, ['POST']);

  // 一条端到端请求：management-rpc 信封进来，prompts.get 的完整结果出去。
  const request = {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({
      type: 'client-request',
      rpcId: 'rpc-1',
      method: 'dsh-im/dsh-im-prompts',
      payload: { method: PROMPTS_ENDPOINTS.get, payload: {} },
    }),
  };
  const response = await entry.fetch(request);
  const body = await response.json();
  assert.equal(body.type, 'server-response');
  assert.equal(body.rpcId, 'rpc-1');
  assert.equal(body.result.ok, true);
  assert.equal(body.result.value.skill.name, COMPLETION_SUMMARY_SKILL_NAME);
  assert.deepEqual(body.result.value.tools.map((tool) => tool.name), TOOL_NAMES);
});
