import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { larkSdkHandshakePatch } from './lark-sdk-handshake-patch.mjs';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(sourceDirectory, '../..');
// 代码分割：改为 outdir + splitting，入口仍是 lib/index.js（package.json 的 main），
// 按需加载的渠道与重型 SDK 落到 lib/chunks/*.js，进程启动只解析入口与首屏依赖。
const outputDirectory = resolve(packageRoot, 'lib');
const outputPath = join(outputDirectory, 'index.js');
const chunksDirectory = join(outputDirectory, 'chunks');
const externalRuntimePackages = [
  '@tencent-connect/qqbot-connector',
  '@tencent-connect/qqbot-nodejs',
  '@wecom/aibot-node-sdk',
  'dingtalk-stream',
  'imapflow',
  'mailparser',
  'nodemailer',
  'qrcode',
  'sharp',
  'undici',
];
const external = externalRuntimePackages.flatMap((name) => [name, `${name}/*`]);

await mkdir(outputDirectory, { recursive: true });
// 旧 chunk 必须先清掉：带 hash 的文件名会累积，残留文件会让「打包产物只有本次
// 构建结果」这条校验（scripts/verify-package.mjs）无法判断。
await rm(chunksDirectory, { recursive: true, force: true });

await build({
  entryPoints: [resolve(sourceDirectory, 'index.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  mainFields: ['module', 'main'],
  external,
  plugins: [larkSdkHandshakePatch],
  outdir: outputDirectory,
  // 代码分割：动态 import 的渠道/重型 SDK 各自成 chunk，入口不再静态引用它们。
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  entryNames: '[name]',
  banner: {
    js: [
      "import { createRequire as __dshCreateRequire } from 'node:module';",
      "import { dirname as __dshDirname } from 'node:path';",
      "import { fileURLToPath as __dshFileURLToPath } from 'node:url';",
      'const require = __dshCreateRequire(import.meta.url);',
      'const __filename = __dshFileURLToPath(import.meta.url);',
      'const __dirname = __dshDirname(__filename);',
    ].join('\n'),
  },
  sourcemap: false,
  minify: true,
  legalComments: 'eof',
});

// 构建结果清单：入口 + 每个 chunk 的体积，便于核对重型 SDK 是否真的被分割出去。
const entries = await readdir(chunksDirectory);
const chunks = [];
for (const name of entries.sort()) {
  const info = await stat(join(chunksDirectory, name));
  chunks.push({ name, bytes: info.size });
}
const entryInfo = await stat(outputPath);
console.log(`Wrote ${outputPath} (${entryInfo.size} bytes)`);
console.log(`Wrote ${chunks.length} chunk(s) into ${chunksDirectory}`);
for (const chunk of chunks) {
  console.log(`  chunks/${chunk.name} ${(chunk.bytes / 1048576).toFixed(2)} MB`);
}
