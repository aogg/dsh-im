import { access, readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');

async function readSourceTree(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const chunks = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      chunks.push(await readSourceTree(path));
    } else if (entry.isFile() && /\.m?js$/u.test(entry.name)) {
      chunks.push(await readFile(path, 'utf8'));
    }
  }
  return chunks.join('\n');
}

const required = [
  'lib/index.js',
  'lib/client.js',
  'bin/dsh-im.mjs',
  'cordis.patch.yml',
  'scripts/verify-injected-context.mjs',
  'README.md',
  'README.en.md',
  'PROACTIVE_DELIVERY.md',
  'PROACTIVE_DELIVERY.en.md',
  'THIRD_PARTY_NOTICES.md',
  'plugin-src/client/channels/dingtalk/index.js',
  'plugin-src/client/channels/slack/index.js',
  'plugin-src/client/i18n.js',
  'plugin-src/client/update-panel.js',
  'plugin-src/client/context-enhancement.js',
  'plugin-src/host/channel-lazy-load.mjs',
  'plugin-src/host/channels/shared/channel-startup-probe.mjs',
  'plugin-src/host/update-service.mjs',
  'plugin-src/host/update-runtime.mjs',
  'plugin-src/host/update-rpc.mjs',
  'plugin-src/host/channels/feishu/index.mjs',
  'plugin-src/host/channels/weixin/index.mjs',
  'plugin-src/host/channels/dingtalk/index.mjs',
  'plugin-src/host/channels/qq/index.mjs',
  'plugin-src/host/channels/slack/index.mjs',
  'plugin-src/host/channels/wecom/index.mjs',
  'plugin-src/host/channels/telegram/index.mjs',
  'plugin-src/host/channels/discord/index.mjs',
  'plugin-src/host/channels/whatsapp/index.mjs',
  'plugin-src/host/channels/matrix/index.mjs',
  'plugin-src/client/channels/matrix/index.js',
  'src/channels/feishu/feishu-runtime.mjs',
  'src/channels/weixin/weixin-runtime.mjs',
  'src/channels/dingtalk/dingtalk-runtime.mjs',
  'src/channels/qq/qq-runtime.mjs',
  'src/channels/slack/slack-runtime.mjs',
  'src/channels/wecom/wecom-runtime.mjs',
  'src/channels/telegram/telegram-runtime.mjs',
  'src/channels/telegram/telegram-http.mjs',
  'src/channels/discord/discord-runtime.mjs',
  'src/channels/whatsapp/whatsapp-runtime.mjs',
  'src/channels/whatsapp/whatsapp-web-session.mjs',
  'src/channels/matrix/matrix-runtime.mjs',
  'src/channels/matrix/matrix-api.mjs',
  'src/channels/shared/context-enhancement.mjs',
];
await Promise.all(required.map((path) => access(resolve(root, path))));

const fetchText = async (path) => readFile(resolve(root, path), 'utf8');
// 代码分割后入口只引用一部分 chunk，内容校验（渠道 RPC 路由等）要看「入口 + 全部
// chunk」；而「启动路径」校验只看入口本身——这是本次启动性能改造的验收点。
const hostEntry = await fetchText('lib/index.js');
const chunkDirectory = resolve(root, 'lib/chunks');
const chunkEntries = (await readdir(chunkDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
  .map((entry) => entry.name)
  .sort();
if (chunkEntries.length === 0) {
  throw new Error('lib/chunks is missing: rebuild the host bundle with code splitting');
}
const chunkSizes = new Map();
for (const name of chunkEntries) {
  chunkSizes.set(name, (await stat(resolve(chunkDirectory, name))).size);
}
const chunkTexts = await Promise.all(chunkEntries.map((name) => fetchText(`lib/chunks/${name}`)));
const host = [hostEntry, ...chunkTexts].join('\n');

const [
  client,
  patch,
  manifestText,
  lockText,
  hostSource,
  clientEntrySource,
  clientSources,
  executable,
] = await Promise.all([
  readFile(resolve(root, 'lib/client.js'), 'utf8'),
  readFile(resolve(root, 'cordis.patch.yml'), 'utf8'),
  readFile(resolve(root, 'package.json'), 'utf8'),
  readFile(resolve(root, 'package-lock.json'), 'utf8'),
  readFile(resolve(root, 'plugin-src/host/index.mjs'), 'utf8'),
  readFile(resolve(root, 'plugin-src/client/index.js'), 'utf8'),
  readSourceTree(resolve(root, 'plugin-src/client')),
  stat(resolve(root, 'bin/dsh-im.mjs')),
]);
const manifest = JSON.parse(manifestText);
const lock = JSON.parse(lockText);

// DSH runtime packages use module-local Symbol keys, so a second physical copy breaks Host lookup.
const forbiddenDshDependency = /^@deepseek-ai\/dsh-/;
const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
for (const section of dependencySections) {
  for (const name of Object.keys(manifest[section] ?? {})) {
    if (forbiddenDshDependency.test(name)) {
      throw new Error(
        `${name} must not be declared in ${section}; DSH runtime packages must come from the host`,
      );
    }
  }
}
const bundledDependencies = manifest.bundleDependencies ?? manifest.bundledDependencies ?? [];
if (Array.isArray(bundledDependencies)) {
  for (const name of bundledDependencies) {
    if (forbiddenDshDependency.test(name)) {
      throw new Error(`${name} must not be bundled; DSH runtime packages must come from the host`);
    }
  }
}
const forbiddenDshLockPaths = Object.keys(lock.packages ?? {}).filter((path) => (
  /(?:^|\/)node_modules\/@deepseek-ai\/dsh-[^/]+(?:\/|$)/.test(path)
));
if (forbiddenDshLockPaths.length > 0) {
  throw new Error(
    `package lock must not install DSH runtime packages: ${forbiddenDshLockPaths.join(', ')}`,
  );
}

if (!/\bid\s*:\s*["']@xmanrui\/dsh-im["']/u.test(client)) {
  throw new Error('client bundle does not register the dsh-im loader id');
}
const sourceSectionMarkers = [
  /ctx\.slots\.inject\(\s*["']settings\.section["']/u,
  /name\s*:\s*["']settings\.section["']/u,
  /id\s*:\s*["']xmanrui-dsh-im["']/u,
  /order\s*:\s*21\b/u,
  /label\s*:\s*\(\)\s*=>\s*t\(\s*["']IM机器人["']\s*\)/u,
  /locale\s*:\s*IM_LOCALE_NAMESPACE\b/u,
];
const bundleSectionPattern = /name\s*:\s*["']settings\.section["']\s*,\s*id\s*:\s*["']xmanrui-dsh-im["']\s*,\s*order\s*:\s*21\s*,\s*label\s*:\s*\(\)\s*=>\s*[$A-Z_a-z][$\w]*\(\s*["']IM(?:机器人|\\u673A\\u5668\\u4EBA)["']\s*\)\s*,\s*locale\s*:\s*(?:[$A-Z_a-z][$\w]*|["']dsh-im["'])/u;
if (sourceSectionMarkers.some((pattern) => !pattern.test(clientEntrySource))
  || !/IM_LOCALE_NAMESPACE\s*=\s*["']dsh-im["']/u.test(clientSources)
  || !bundleSectionPattern.test(client)) {
  throw new Error('client bundle does not register the localized top-level IM settings section');
}
if ((client.match(/\.slots\.inject\(\s*["']settings\.section["']/gu) ?? []).length !== 1) {
  throw new Error('client bundle must register exactly one top-level settings section');
}
if (client.includes('settings.plugins.tab') || clientSources.includes('settings.plugins.tab')) {
  throw new Error('client source or bundle still contains the legacy Plugins-tab settings entry');
}
// Connections still have no channel-enable toggle. Checkable inputs are owned
// only by the shared context editor, the saved-target Session sync row, the
// email settings, the Telegram thinking-traces block, Feishu panel settings,
// the conversation-directory settings form, and the notification settings
// (events plus recipients, split across the 事件通知 and 绑定工作区 tabs).
// The context editor contains one switch template and one mapped field-input
// template; the delivery target adds one ordinary checkbox template; the
// Telegram thinking-traces block adds two ordinary checkbox templates (traces
// and frame numbering). General settings adds one mapped switch template for
// the two Feishu panel preferences. Conversation-directory settings adds one
// switch template reused for the bot override and channel default. The
// notification settings add two ordinary checkbox templates (one per rendered
// row shape: notification events and delivery-target recipients). Model
// options settings adds two checkbox-input templates — one provider switch that
// also carries role="switch" for the provider-level toggle, one per-model row —
// so it contributes two checkboxes and the only extra switch. The channel card's
// per-bot enable/disable toggle adds one more role="switch" template (a
// switch-shaped button, not a checkbox): it is the fifth switch and leaves the
// checkbox count unchanged.
const contextEditorSource = await readFile(resolve(root, 'plugin-src/client/context-enhancement.js'), 'utf8');
const deliverySettingsSource = await readFile(resolve(root, 'plugin-src/client/delivery-settings.js'), 'utf8');
const emailSettingsSource = await readFile(resolve(root, 'plugin-src/client/channels/email/index.js'), 'utf8');
const thinkingTracesSource = await readFile(resolve(root, 'plugin-src/client/channels/telegram/thinking-traces.js'), 'utf8');
const botGeneralSettingsSource = await readFile(resolve(root, 'plugin-src/client/bot-general-settings.js'), 'utf8');
const conversationDirectorySettingsSource = await readFile(resolve(root, 'plugin-src/client/channels/feishu/conversation-directory-settings.js'), 'utf8');
const notificationSettingsSource = await readFile(resolve(root, 'plugin-src/client/notification-settings.js'), 'utf8');
const modelOptionsSettingsSource = await readFile(resolve(root, 'plugin-src/client/model-options-settings.js'), 'utf8');
// 渠道机器人卡片上的启用/停用开关（role="switch" 的按钮，不是 checkbox）。
const channelCardMetaSource = await readFile(resolve(root, 'plugin-src/client/channel-card-meta.js'), 'utf8');
const otherClientSources = clientSources
  .replace(contextEditorSource, '')
  .replace(deliverySettingsSource, '')
  .replace(emailSettingsSource, '')
  .replace(thinkingTracesSource, '')
  .replace(botGeneralSettingsSource, '')
  .replace(conversationDirectorySettingsSource, '')
  .replace(notificationSettingsSource, '')
  .replace(modelOptionsSettingsSource, '')
  .replace(channelCardMetaSource, '');
if (/role:\s*["']switch|type:\s*["']checkbox/.test(otherClientSources)
  || (deliverySettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || /role:\s*["']switch["']/u.test(deliverySettingsSource)
  || (thinkingTracesSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2
  || /role:\s*["']switch["']/u.test(thinkingTracesSource)
  || (botGeneralSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || (botGeneralSettingsSource.match(/role:\s*["']switch["']/g) ?? []).length !== 1
  || (conversationDirectorySettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || (conversationDirectorySettingsSource.match(/role:\s*["']switch["']/g) ?? []).length !== 1
  || (notificationSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2
  || /role:\s*["']switch["']/u.test(notificationSettingsSource)
  || (modelOptionsSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2
  || (modelOptionsSettingsSource.match(/role:\s*["']switch["']/g) ?? []).length !== 1
  || (channelCardMetaSource.match(/role:\s*["']switch["']/g) ?? []).length !== 1
  || /type:\s*["']checkbox["']/u.test(channelCardMetaSource)
  || (client.match(/role:\s*["']switch["']/g) ?? []).length !== 5
  || (client.match(/type:\s*["']checkbox["']/g) ?? []).length !== 11) {
  throw new Error('checkable inputs must be limited to context enhancement, Session sync, email settings, Telegram thinking traces, Feishu panel settings, conversation-directory settings, and notification settings');
}
for (const marker of ['bot.conversation-directory.set', 'bot.conversation-directory.default.set']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`conversation-directory RPC endpoint missing from Host or Client bundle: ${marker}`);
  }
}
for (const marker of ['bot.context-enhancement.set', '<dsh_im_source>', '<dsh_im_source_guidance>']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`context-enhancement marker missing from Host or Client bundle: ${marker}`);
  }
}
if (!client.includes('container-type: inline-size')
  || !client.includes('@container (max-width: 680px)')) {
  throw new Error('client bundle does not contain the narrow-panel DingTalk QR layout');
}
// 渠道 RPC 提供者必须存在于产物中，但**不能**出现在入口里：入口若静态引用渠道，
// 启动就会解析渠道代码与重型 SDK（本次启动性能改造禁止的回退）。
const channelRouteMarkers = [
  ['/feishu', 'feishu'], ['/weixin', 'weixin'], ['/dingtalk', 'dingtalk'],
  ['/wecom', 'wecom'], ['/qq', 'qq'], ['/slack', 'slack'], ['/telegram', 'telegram'],
  ['/discord', 'discord'], ['/whatsapp', 'whatsapp'], ['/matrix', 'matrix'],
];
const channelChunkNamePattern = /^(?:feishu|weixin|dingtalk|wecom|wecom-app|qq|slack|telegram|discord|whatsapp|imessage|email|matrix|office)-/u;
const staticChannelChunkReferences = [...hostEntry.matchAll(/(?:from|import)\s*["']\.\/chunks\/([^"']+)["']/gu)]
  .map((match) => match[1])
  .filter((name) => channelChunkNamePattern.test(name));
if (staticChannelChunkReferences.length > 0) {
  throw new Error(
    `host entry statically imports channel chunks (${staticChannelChunkReferences.join(', ')}); `
    + 'channels must load lazily',
  );
}
for (const [marker, channel] of channelRouteMarkers) {
  if (!host.includes(marker)) {
    throw new Error(`host artifacts do not contain the internal ${marker} RPC provider`);
  }
  // 入口必须持有静态路由表：未配置的渠道要在「导入渠道模块之前」就能挂占位管理路由。
  if (!hostEntry.includes(`"${marker}"`)) {
    throw new Error(`host entry is missing the static lazy route-table entry for ${marker}`);
  }
  // 但入口只能动态引用渠道 chunk（惰性加载），不能静态 import。
  if (!hostEntry.includes(`import("./chunks/${channel}-`)) {
    throw new Error(`host entry does not lazily import a dedicated ${channel} chunk`);
  }
}
// 重型 SDK 必须落在**非静态**引用的 chunk 里：入口静态 import 的 chunk 体积合计
// 受控，且单个静态 chunk 不能超过 1MB（超过就意味着某个大依赖又回到启动路径）。
const staticChunkImports = new Set([
  ...[...hostEntry.matchAll(/(?:from|import)\s*["']\.\/chunks\/([^"']+)["']/gu)]
    .map((match) => match[1]),
]);
let staticChunkBytes = 0;
for (const name of staticChunkImports) {
  const bytes = chunkSizes.get(name) ?? (await stat(resolve(chunkDirectory, name))).size;
  staticChunkBytes += bytes;
  if (bytes > 1024 * 1024) {
    throw new Error(`startup path statically imports a heavy chunk (${name}, ${bytes} bytes)`);
  }
}
const largestChunk = [...chunkSizes.entries()].sort((left, right) => right[1] - left[1])[0];
if (largestChunk && staticChunkImports.has(largestChunk[0])) {
  throw new Error(`the largest chunk ${largestChunk[0]} is statically imported at startup`);
}
// ////////////////  渠道 chunk 的静态闭包  start  ////////////////////////////////////
// 只看入口不够：宿主启动时只要把某个渠道模块 import 进来，那个渠道 chunk 的整条
// 静态 import 链都会解析（历史事故：whatsapp 渠道入口静态再导出 WhatsappRuntime，
// 把 4.47MB 的 baileys chunk 拉回启动路径）。所以这里逐个算渠道 chunk 的静态闭包：
// - 闭包里不得出现单个 >1MB 的 chunk（重型 SDK 的 chunk 都在 2MB 以上）；
// - 相对「入口静态闭包」的增量不得 >0.8MB（共享 chunk 本来就在启动路径上）；
// - 闭包总体积不得 >1.7MB（含共享 0.9MB；飞书另有既有 rpc→客户端 i18n 耦合 0.65MB）。
const chunkTextByName = new Map(chunkEntries.map((name, index) => [name, chunkTexts[index]]));
const chunkDependencies = (text) => new Set(
  [...text.matchAll(/(?:from|import)\s*["']\.\/([^"'/]+\.js)["']/gu)].map((match) => match[1]),
);
const staticClosure = (names) => {
  const seen = new Set();
  const stack = [...names];
  while (stack.length > 0) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const dependency of chunkDependencies(chunkTextByName.get(name) ?? '')) {
      if (chunkSizes.has(dependency)) stack.push(dependency);
    }
  }
  return seen;
};
// 入口静态闭包（这些 chunk 启动时必然解析，算作共享成本）
const entryStaticClosure = new Set();
{
  const stack = [...staticChunkImports];
  while (stack.length > 0) {
    const name = stack.pop();
    if (entryStaticClosure.has(name)) continue;
    entryStaticClosure.add(name);
    for (const dependency of chunkDependencies(chunkTextByName.get(name) ?? '')) {
      if (chunkSizes.has(dependency)) stack.push(dependency);
    }
  }
}
const channelChunkNames = chunkEntries.filter(
  (name) => /^(?:feishu|weixin|dingtalk|wecom|wecom-app|qq|slack|telegram|discord|whatsapp|imessage|email|matrix|office)-/u.test(name),
);
if (channelChunkNames.length < 14) {
  throw new Error(`expected one dedicated chunk per channel, found ${channelChunkNames.length}`);
}
const channelClosureReport = [];
for (const name of channelChunkNames) {
  const closure = staticClosure([name]);
  let totalBytes = 0;
  let extraBytes = 0;
  for (const member of closure) {
    const bytes = chunkSizes.get(member);
    totalBytes += bytes;
    if (!entryStaticClosure.has(member)) extraBytes += bytes;
    if (bytes > 1024 * 1024) {
      throw new Error(
        `channel chunk ${name} statically depends on a heavy chunk (${member}, ${bytes} bytes); `
        + 'channel entries must not re-export heavy runtime modules',
      );
    }
  }
  if (extraBytes > 800 * 1024) {
    throw new Error(
      `channel chunk ${name} adds ${extraBytes} bytes outside the startup closure; expected under 0.8MB`,
    );
  }
  if (totalBytes > 1.7 * 1024 * 1024) {
    throw new Error(`channel chunk ${name} static closure is ${totalBytes} bytes; expected under 1.7MB`);
  }
  channelClosureReport.push(`${name}:${Math.round(totalBytes / 1024)}KB`);
}
// ////////////////  渠道 chunk 的静态闭包  end //////////////////////////////////////
if (staticChunkBytes > 4 * 1024 * 1024) {
  throw new Error(`startup path parses ${staticChunkBytes} bytes of chunks; expected under 4MB`);
}
for (const marker of ['update.status', 'update.check', 'update.install']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`update RPC endpoint missing from Host or Client bundle: ${marker}`);
  }
}
if (!host.includes('https://registry.npmjs.org/') || !host.includes('desktopPnpm')) {
  throw new Error('host bundle is missing the npm updater or Desktop package-management adapter');
}
for (const marker of ['/session Session ID', 'bindWorkspaceSession', 'session-subagent-unsupported']) {
  if (!host.includes(marker)) {
    throw new Error(`host bundle does not contain the Session binding marker: ${marker}`);
  }
}
if (/@xmanrui\/dsh-(?:feishu|weixin|dingtalk)/.test(host)) {
  throw new Error('host bundle still imports an external channel plugin');
}
if (/@xmanrui\/dsh-(?:feishu|weixin|dingtalk)/.test(
  manifestText + lockText + hostSource + clientSources,
)) {
  throw new Error('source or package metadata still depends on an external channel plugin');
}
if (!patch.includes("name: '@xmanrui/dsh-im'") || /dsh-(?:feishu|weixin|dingtalk)/.test(patch)) {
  throw new Error('bundle patch must activate only dsh-im');
}
for (const name of ['@xmanrui/dsh-feishu', '@xmanrui/dsh-weixin', '@xmanrui/dsh-dingtalk']) {
  if (manifest.dependencies?.[name]) {
    throw new Error(`${name} must not remain an external dependency`);
  }
}
const directDependencies = {
  'dingtalk-stream': '2.1.4',
  '@tencent-connect/qqbot-connector': '1.2.0',
  '@tencent-connect/qqbot-nodejs': '1.0.4',
  '@wecom/aibot-node-sdk': '1.0.7',
  qrcode: '1.5.4',
  undici: '7.30.1',
};
for (const [name, version] of Object.entries(directDependencies)) {
  if (manifest.dependencies?.[name] !== version) {
    throw new Error(`${name} must be a pinned direct dependency at ${version}`);
  }
}
const bundledBuildDependencies = {
  '@larksuiteoapi/node-sdk': '1.73.0',
  '@whiskeysockets/baileys': '7.0.0-rc14',
  'https-proxy-agent': '5.0.1',
};
for (const [name, version] of Object.entries(bundledBuildDependencies)) {
  if (manifest.dependencies?.[name] !== undefined) {
    throw new Error(`${name} must not remain a runtime dependency`);
  }
  if (manifest.devDependencies?.[name] !== version) {
    throw new Error(`${name} must be a pinned build dependency at ${version}`);
  }
}
if (lock.packages?.['node_modules/protobufjs']?.dev !== true) {
  throw new Error('protobufjs must remain build-only in the package lock');
}
if (manifest.bin?.['dsh-im'] !== 'bin/dsh-im.mjs') {
  throw new Error('package manifest must publish the dsh-im executable');
}
if (/(?:from\s*|import\s*\(|require\s*\()\s*["'](?:@larksuiteoapi\/node-sdk|@whiskeysockets\/baileys|https-proxy-agent|protobufjs)(?:\/[^"']*)?["']/.test(host)) {
  throw new Error('host bundle must not import a bundled SDK, proxy agent, or protobufjs at runtime');
}
if (!/(?:from\s*|import\s*\()\s*["']undici["']/.test(host)) {
  throw new Error('host bundle must retain undici as an external runtime dependency');
}
if (process.platform !== 'win32' && (executable.mode & 0o111) === 0) {
  throw new Error('dsh-im CLI is not executable');
}
if (/private-bot-token|must-be-rolled-back|DEEPSEEK_API_KEY=/.test(client + host)) {
  throw new Error('built artifacts contain a test or environment secret marker');
}
const { createImHostPlugin } = await import(pathToFileURL(resolve(root, 'lib/index.js')).href);
let deliveryApi;
await createImHostPlugin().apply({
  provide(name, service) {
    if (name === 'dshIm') deliveryApi = service;
  },
  // Inspect the published service without starting channels or opening connections.
  inject() {},
});
if (typeof deliveryApi?.createTarget !== 'function') {
  throw new Error('host bundle must expose dshIm.createTarget; rebuild before publishing');
}

console.log('Verified dsh-im package artifacts.');
