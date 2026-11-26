import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { getImHostLanguage, setImHostLanguage } from '../src/channels/shared/i18n.mjs';
import {
  HOST_LANGUAGE_SOURCES,
  normalizeInterfaceLanguageTag,
  resolveHostLanguageTag,
} from '../src/channels/shared/interface-language.mjs';
import { InterfaceLanguageStore } from '../src/channels/shared/interface-language-store.mjs';
import {
  DSH_LOCALE_NAMESPACE,
  DSH_LOCALE_PREFERENCE_FIELD,
  createHostLanguageController,
  installHostLanguage,
  interfaceLanguageSettingsPath,
} from '../plugin-src/host/host-language.mjs';
import {
  HOST_LANGUAGE_ENDPOINTS,
  HOST_LANGUAGE_RPC_CHANNEL,
  createHostLanguageRpcHandler,
  validHostLanguagePayload,
} from '../plugin-src/host/host-language-rpc.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-im-language-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function restoreLanguage(t) {
  const previous = getImHostLanguage();
  t.after(() => setImHostLanguage(previous));
}

test('normalizeInterfaceLanguageTag keeps BCP 47-style tags and rejects everything else', () => {
  for (const [input, expected] of [
    ['en', 'en'], [' en-US ', 'en-US'], ['zh-CN', 'zh-CN'], ['english', 'english'],
  ]) {
    assert.equal(normalizeInterfaceLanguageTag(input), expected);
  }
  for (const value of [undefined, null, '', '   ', 'e', 'en_US', 'en US', 'toolongtag', 42, {}, ['en']]) {
    assert.equal(normalizeInterfaceLanguageTag(value), null, `expected ${String(value)} to be rejected`);
  }
});

test('resolveHostLanguageTag prefers the plugin config, then DSH settings, then the mirror', () => {
  assert.deepEqual(HOST_LANGUAGE_SOURCES, ['config', 'settings', 'mirror']);
  assert.deepEqual(
    resolveHostLanguageTag({ config: 'zh-CN', settings: 'en', mirror: 'en' }),
    { tag: 'zh-CN', source: 'config' },
  );
  assert.deepEqual(
    resolveHostLanguageTag({ settings: 'en', mirror: 'zh' }),
    { tag: 'en', source: 'settings' },
  );
  assert.deepEqual(
    resolveHostLanguageTag({ mirror: 'en-GB' }),
    { tag: 'en-GB', source: 'mirror' },
  );
  // Blank and malformed layers are skipped rather than winning as an override.
  assert.deepEqual(
    resolveHostLanguageTag({ config: '  ', settings: 'en_US', mirror: 'en' }),
    { tag: 'en', source: 'mirror' },
  );
  assert.deepEqual(resolveHostLanguageTag(), { tag: null, source: 'default' });
  assert.deepEqual(resolveHostLanguageTag({}), { tag: null, source: 'default' });
});

test('InterfaceLanguageStore persists the mirrored tag and survives a damaged document', async (t) => {
  const home = await directory(t);
  const path = interfaceLanguageSettingsPath({ dshHome: home });
  assert.equal(path, join(home, 'integrations', 'dsh-im', 'interface-language.json'));

  const store = await new InterfaceLanguageStore(path).load();
  assert.equal(store.getLanguageTag(), null, 'a first run has nothing mirrored yet');

  assert.equal(await store.setLanguageTag(' en-US '), 'en-US');
  assert.equal(store.getLanguageTag(), 'en-US');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    version: 1,
    interfaceLanguage: 'en-US',
  });
  assert.equal((await new InterfaceLanguageStore(path).load()).getLanguageTag(), 'en-US');

  // The settings page reports its locale on every mount, so an unchanged
  // value must not rewrite the document.
  const stamp = (await stat(path)).mtimeMs;
  assert.equal(await store.setLanguageTag('en-US'), 'en-US');
  assert.equal((await stat(path)).mtimeMs, stamp, 'an unchanged mirror is not rewritten');

  assert.equal(await store.setLanguageTag(null), null, 'a cleared mirror returns to the lower layers');
  assert.equal((await new InterfaceLanguageStore(path).load()).getLanguageTag(), null);
  const cleared = (await stat(path)).mtimeMs;
  assert.equal(await store.setLanguageTag(null), null);
  assert.equal((await stat(path)).mtimeMs, cleared, 'clearing an empty mirror is not rewritten');
  await assert.rejects(() => store.setLanguageTag('en_US'), (error) => {
    assert.equal(error.code, 'interface-language-invalid');
    return true;
  });

  // A damaged or future document must never be guessed at: an unreadable
  // mirror falls back to the layers below it instead of pinning a language.
  for (const contents of ['{not json', '[]', '{"version":999,"interfaceLanguage":"en"}', '{"version":1,"interfaceLanguage":"en_US"}']) {
    await writeFile(path, contents);
    assert.equal((await new InterfaceLanguageStore(path).load()).getLanguageTag(), null, contents);
  }
  assert.throws(() => new InterfaceLanguageStore(''), TypeError);
});

test('the controller applies the winning layer and never lets the mirror beat an explicit selection', async (t) => {
  restoreLanguage(t);
  const home = await directory(t);
  const store = await new InterfaceLanguageStore(interfaceLanguageSettingsPath({ dshHome: home })).load();
  let preference;
  const controller = createHostLanguageController({
    store,
    readSettingsPreference: () => preference,
  });

  setImHostLanguage('zh');
  // No layer names a language at all, so the resolution must not overwrite the
  // language in effect: Chinese is the shipped default, and the snapshot
  // reports that same language instead of claiming English.
  assert.deepEqual(controller.apply(), { language: 'zh', tag: null, source: 'default', pinned: false });
  assert.equal(getImHostLanguage(), 'zh');

  // A browser-derived interface locale reaches the Host only through the mirror.
  await controller.mirror('en');
  assert.equal(getImHostLanguage(), 'en');
  assert.deepEqual(controller.snapshot(), { language: 'en', tag: 'en', source: 'mirror', pinned: false });

  // An explicit DSH Language selection outranks the mirrored browser locale.
  preference = 'zh';
  assert.deepEqual(controller.apply(), { language: 'zh', tag: 'zh', source: 'settings', pinned: false });
  assert.equal(store.getLanguageTag(), 'en', 'the mirror is kept for when the selection is cleared');
  preference = undefined;
  // Clearing the selection returns to the mirrored browser locale, so the
  // language in effect really does change here.
  assert.equal(controller.apply().language, 'en');

  // A subscriber sees exactly the committed switches, not every apply().
  const seen = [];
  const stop = controller.observe((next) => seen.push(next));
  preference = 'zh-CN';
  controller.apply();
  controller.apply();
  preference = 'en-GB';
  controller.apply();
  stop();
  preference = 'zh';
  controller.apply();
  assert.deepEqual(seen, ['zh', 'en']);
});

test('the controller keeps the operator pin authoritative and contains a failing preference read', async (t) => {
  restoreLanguage(t);
  const home = await directory(t);
  const store = await new InterfaceLanguageStore(interfaceLanguageSettingsPath({ dshHome: home })).load();
  const warnings = [];
  const controller = createHostLanguageController({
    store,
    config: 'en',
    readSettingsPreference: () => { throw new Error('settings service detached'); },
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.deepEqual(controller.apply(), { language: 'en', tag: 'en', source: 'config', pinned: true });
  await controller.mirror('zh');
  assert.equal(getImHostLanguage(), 'en', 'a pinned language ignores the lower layers');
  assert.deepEqual(controller.snapshot(), { language: 'en', tag: 'en', source: 'config', pinned: true });
  assert.equal(warnings.length, 0, 'a pinned language never consults the settings service');

  const unpinned = createHostLanguageController({
    store,
    readSettingsPreference: () => { throw new Error('settings service detached'); },
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(unpinned.apply().source, 'mirror');
  assert.equal(getImHostLanguage(), 'zh');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /interface language/i);
});

test('a missing layer never overwrites the active language, and a named tag still selects its dictionary', async (t) => {
  restoreLanguage(t);
  const home = await directory(t);
  const path = interfaceLanguageSettingsPath({ dshHome: home });
  const store = await new InterfaceLanguageStore(path).load();
  const controller = createHostLanguageController({ store });

  // No config, no settings selection, no mirror: Chinese is the shipped default
  // and must survive an apply() that resolves no tag at all.
  setImHostLanguage('zh');
  assert.deepEqual(controller.apply(), { language: 'zh', tag: null, source: 'default', pinned: false });
  assert.equal(getImHostLanguage(), 'zh', 'a missing layer keeps Chinese');
  assert.deepEqual(controller.snapshot(), { language: 'zh', tag: null, source: 'default', pinned: false });

  // A tag one layer explicitly names is still collapsed to its dictionary: an
  // unknown non-Chinese tag selects English, exactly as before this change.
  const explicit = createHostLanguageController({ store, config: 'de' });
  assert.deepEqual(explicit.apply(), { language: 'en', tag: 'de', source: 'config', pinned: true });
  assert.equal(getImHostLanguage(), 'en', 'an explicitly named unknown tag selects English');

  // The mirrored browser locale is a real layer, so English stays English.
  setImHostLanguage('zh');
  await controller.mirror('en');
  assert.equal(getImHostLanguage(), 'en', 'a mirrored English locale selects English');
  assert.deepEqual(controller.snapshot(), { language: 'en', tag: 'en', source: 'mirror', pinned: false });

  // Deleting the mirror document leaves no layer; the next apply() must leave
  // the language alone instead of reverting to the English default.
  await rm(path, { force: true });
  const reloaded = await new InterfaceLanguageStore(path).load();
  assert.equal(reloaded.getLanguageTag(), null, 'a deleted mirror resolves to no layer');
  const afterDelete = createHostLanguageController({ store: reloaded });
  assert.deepEqual(
    afterDelete.apply(),
    { language: 'en', tag: null, source: 'default', pinned: false },
    'a deleted mirror does not undo the language already in effect',
  );
  assert.equal(getImHostLanguage(), 'en');

  // Back to Chinese, then apply with no layer at all: Chinese survives.
  setImHostLanguage('zh');
  assert.equal(afterDelete.apply().language, 'zh');
  assert.equal(getImHostLanguage(), 'zh', 'a deleted mirror keeps Chinese when Chinese is in effect');

  // Subscribers see committed switches only, never a no-op re-apply.
  const seen = [];
  const stop = afterDelete.observe((next) => seen.push(next));
  afterDelete.apply();
  afterDelete.apply();
  assert.deepEqual(seen, [], 'a no-layer re-apply notifies nobody');
  await afterDelete.mirror('en');
  await afterDelete.mirror('en-GB');
  await afterDelete.mirror('zh-CN');
  await afterDelete.mirror('zh');
  stop();
  await afterDelete.mirror('en');
  assert.deepEqual(seen, ['en', 'zh'], 'one notification per real switch, and none after unsubscribing');
});

test('installHostLanguage follows the DSH locale preference live and tolerates an absent settings service', async (t) => {
  restoreLanguage(t);
  const home = await directory(t);
  setImHostLanguage('zh');

  const bare = new Context();
  const withoutSettings = installHostLanguage(bare, { dshHome: home });
  await withoutSettings.ready;
  // Nothing is configured and nothing is mirrored: with no layer naming a
  // language the host keeps Chinese instead of switching to English.
  assert.equal(getImHostLanguage(), 'zh');
  await withoutSettings.mirror('zh');
  assert.equal(getImHostLanguage(), 'zh', 'the mirror still works without a settings provider');
  await withoutSettings.mirror('en');

  const ctx = new Context();
  let section = { [DSH_LOCALE_PREFERENCE_FIELD]: 'zh' };
  ctx.provide('settings', {
    get: (namespace) => (namespace === DSH_LOCALE_NAMESPACE ? section : undefined),
  });
  let language;
  let atInstall;
  const fiber = ctx.plugin({
    apply: (pluginCtx) => {
      language = installHostLanguage(pluginCtx, { dshHome: home });
      // Channel activation awaits ready; an available preference must win
      // before the first channel starts, without an un-injected read.
      atInstall = language.ready.then(() => language.snapshot());
    },
  });
  await fiber.await();
  assert.deepEqual(await atInstall, { language: 'zh', tag: 'zh', source: 'settings', pinned: false });
  await language.ready;
  assert.equal(getImHostLanguage(), 'zh', 'an explicit Chinese selection outranks the English mirror');

  section = { [DSH_LOCALE_PREFERENCE_FIELD]: 'en' };
  ctx.emit('settings/updated', DSH_LOCALE_NAMESPACE, section, {}, 'update');
  await new Promise(setImmediate);
  assert.equal(getImHostLanguage(), 'en', 'switching the DSH interface language switches the bot language');

  section = { [DSH_LOCALE_PREFERENCE_FIELD]: 'zh' };
  ctx.emit('settings/updated', 'llm-deepseek', {}, {}, 'update');
  await new Promise(setImmediate);
  assert.equal(getImHostLanguage(), 'en', 'an unrelated namespace must not re-resolve the language');

  ctx.emit('settings/updated', DSH_LOCALE_NAMESPACE, section, {}, 'update');
  await new Promise(setImmediate);
  assert.equal(getImHostLanguage(), 'zh');

  // Clearing the explicit selection returns to the mirrored interface locale.
  section = {};
  ctx.emit('settings/updated', DSH_LOCALE_NAMESPACE, section, {}, 'update');
  await new Promise(setImmediate);
  assert.equal(getImHostLanguage(), 'en');

  // Unloading the plugin releases the watcher instead of leaking it.
  await fiber.dispose();
  section = { [DSH_LOCALE_PREFERENCE_FIELD]: 'zh' };
  ctx.emit('settings/updated', DSH_LOCALE_NAMESPACE, section, {}, 'update');
  await new Promise(setImmediate);
  assert.equal(getImHostLanguage(), 'en');
});

test('the language RPC reports the resolved snapshot and mirrors the interface locale', async (t) => {
  restoreLanguage(t);
  const home = await directory(t);
  setImHostLanguage('zh');
  const store = await new InterfaceLanguageStore(interfaceLanguageSettingsPath({ dshHome: home })).load();
  const controller = createHostLanguageController({ store });
  const handler = createHostLanguageRpcHandler({ controller });

  assert.equal(HOST_LANGUAGE_RPC_CHANNEL, '/dsh-im-language');
  assert.deepEqual(HOST_LANGUAGE_ENDPOINTS, {
    get: 'settings.language.get',
    mirror: 'settings.language.mirror',
  });

  // Nothing is resolved yet, so the snapshot reports the language actually in
  // effect (Chinese) rather than an English default that is not in use.
  assert.deepEqual(await handler(HOST_LANGUAGE_ENDPOINTS.get, {}), {
    ok: true,
    value: { language: 'zh', tag: null, source: 'default', pinned: false },
  });
  assert.deepEqual(await handler(HOST_LANGUAGE_ENDPOINTS.mirror, { locale: 'en-US' }), {
    ok: true,
    value: { language: 'en', tag: 'en-US', source: 'mirror', pinned: false },
  });
  assert.equal(getImHostLanguage(), 'en');
  assert.equal(store.getLanguageTag(), 'en-US');
  // Clearing the mirror removes the only layer: the language already in effect
  // stays English instead of being re-decided.
  assert.deepEqual(await handler(HOST_LANGUAGE_ENDPOINTS.mirror, { locale: null }), {
    ok: true,
    value: { language: 'en', tag: null, source: 'default', pinned: false },
  });

  for (const [endpoint, payload] of [
    ['settings.language.unknown', {}],
    [HOST_LANGUAGE_ENDPOINTS.get, { locale: 'en' }],
    [HOST_LANGUAGE_ENDPOINTS.mirror, {}],
    [HOST_LANGUAGE_ENDPOINTS.mirror, { locale: 'en_US' }],
    [HOST_LANGUAGE_ENDPOINTS.mirror, { locale: 'en', extra: 1 }],
    [HOST_LANGUAGE_ENDPOINTS.mirror, null],
    [HOST_LANGUAGE_ENDPOINTS.mirror, []],
  ]) {
    assert.equal(validHostLanguagePayload(endpoint, payload), false, `${endpoint} ${JSON.stringify(payload)}`);
    assert.equal((await handler(endpoint, payload)).error.code, 'bad-request');
  }
  assert.equal((await handler(HOST_LANGUAGE_ENDPOINTS.get, {}, AbortSignal.abort())).error.code, 'cancelled');

  const failing = createHostLanguageRpcHandler({
    controller: {
      apply: () => controller.apply(),
      snapshot: () => controller.snapshot(),
      mirror: async () => { throw new Error('private-disk-failure'); },
    },
  });
  const failure = await failing(HOST_LANGUAGE_ENDPOINTS.mirror, { locale: 'en' });
  assert.equal(failure.error.code, 'interface-language-unavailable');
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  assert.throws(() => createHostLanguageRpcHandler({}), TypeError);
});

test('settings access stays injected across late arrival, withdrawal and replacement', async (t) => {
  restoreLanguage(t);
  const root = new Context();
  const warnings = [];
  let language;
  const store = { load: async () => {}, getLanguageTag: () => 'en' };
  const consumer = root.plugin({ apply(ctx) {
    const guarded = Object.create(ctx);
    Object.defineProperty(guarded, 'inject', { value: ctx.inject.bind(ctx) });
    Object.defineProperty(guarded, 'settings', { get() {
      throw new Error('settings accessed outside injection');
    } });
    Object.defineProperty(guarded, 'logger', { value: () => ({ warn: (...args) => warnings.push(args) }) });
    language = installHostLanguage(guarded, {}, { store });
  } });
  t.after(() => consumer.dispose());
  await consumer.await();
  await language.ready;
  assert.equal(language.snapshot().source, 'mirror');
  let preference = 'zh';
  const provide = () => root.plugin({ apply(ctx) {
    ctx.provide('settings', { describe: () => [{ ns: 'locale', value: { preference } }] });
  } });
  const first = provide();
  await first.await();
  await new Promise(setImmediate);
  assert.equal(language.snapshot().language, 'zh');
  preference = 'en';
  root.emit('settings/document-updated', 'locale');
  assert.equal(getImHostLanguage(), 'en');
  assert.equal(language.snapshot().language, 'en');
  await first.dispose();
  assert.equal(language.snapshot().source, 'mirror');
  preference = 'zh';
  const second = provide();
  await second.await();
  await new Promise(setImmediate);
  assert.equal(language.snapshot().language, 'zh');
  await second.dispose();
  assert.equal(language.snapshot().source, 'mirror');
  assert.deepEqual(warnings, []);
});
