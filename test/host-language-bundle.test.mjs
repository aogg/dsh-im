import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise the published entry, since source-only tests cannot catch a stale bundle.
import { createImHostPlugin } from '../lib/index.js';

async function startHost(t, language, { mirror = null } = {}) {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-im-bundled-language-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  if (mirror !== null) {
    // Seed the durable mirror the settings UI would have written, so the
    // resolved language comes from a layer instead of the "no layer" default.
    const dir = join(dshHome, 'integrations', 'dsh-im');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'interface-language.json'),
      JSON.stringify({ version: 1, interfaceLanguage: mirror }));
  }
  const channels = [
    'Feishu', 'Weixin', 'Dingtalk', 'Wecom', 'WecomApp', 'Qq', 'Slack',
    'Telegram', 'Discord', 'Whatsapp', 'IMessage', 'Email', 'Matrix', 'Office',
  ];
  const internals = Object.fromEntries(channels.map((channel) => [
    `apply${channel}`, async () => {},
  ]));
  for (const installer of [
    'installUpdateRpc', 'installDeliveryRpc', 'installInboundTtlRpc',
    'installSidebarSettingsRpc', 'installInjectedContext', 'installBotSessionsRpc',
    // The prompts panel RPC needs the connection fetch registry, which this
    // bare fixture does not provide; stub it like the other installers.
    'installPromptsRpc',
  ]) internals[installer] = () => {};
  internals.createDeliveryService = () => ({});
  let controller;
  let languageAtChannelStart;
  internals.installHostLanguageRpc = (_ctx, value) => { controller = value; };
  internals.applyTelegram = async () => { languageAtChannelStart = controller.language(); };
  const errors = [];
  await createImHostPlugin(internals).apply({
    connection: { fetch: {} },
    logger: { error: (...args) => errors.push(args) },
  }, { dshHome, language });
  assert.deepEqual(errors, []);
  assert.ok(controller, 'the published Host installs its language controller');
  return { controller, languageAtChannelStart };
}

test('the published Host selects Russian before starting channels and preserves the operator pin', async (t) => {
  const { controller, languageAtChannelStart } = await startHost(t, 'ru-RU');
  assert.equal(languageAtChannelStart, 'ru');
  assert.deepEqual(controller.snapshot(), {
    language: 'ru', tag: 'ru-RU', source: 'config', pinned: true,
  });
  assert.equal((await controller.mirror('zh')).language, 'ru');
});

test('the published Host follows the mirrored locale and selects English for an unknown tag', async (t) => {
  // The mirrored locale is the layer that decides the language, so this case
  // holds regardless of what the bundle does when no layer names one at all
  // (that rule is asserted on the source in host-language.test.mjs).
  const { controller, languageAtChannelStart } = await startHost(t, undefined, { mirror: 'en' });
  assert.equal(languageAtChannelStart, 'en');
  for (const [locale, expected] of [['ru', 'ru'], ['zh-CN', 'zh'], ['de', 'en'], [null, 'en']]) {
    assert.equal((await controller.mirror(locale)).language, expected);
    assert.equal(controller.language(), expected);
  }
});
