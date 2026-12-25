import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// semver 是 devDependencies，仅在仓库内测试使用，不进入发布依赖。
import { valid, satisfies } from 'semver';

const RS_RUNTIME = '0.1.3-alpha.38';
const JS_LEGACY = '0.1.3-alpha.1';
const JS_BASELINE = '0.2.2-rc.5';
const JS_NEXT = '0.3.0-rc.1';
const JS_TOO_OLD = '0.2.0-rc.1';
const RS_TOO_OLD = '0.1.3-alpha.37';

let manifest;
async function readManifest() {
  if (!manifest) {
    manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  }
  return manifest;
}

test('engines.dsh 声明为合法 SemVer 范围且覆盖 dsh-rs 0.1.3-alpha.38', async () => {
  const { engines } = await readManifest();
  assert.equal(typeof engines.dsh, 'string', 'engines.dsh 必须是字符串（两代宿主预检均按它单独判定）');
  assert.ok(valid(RS_RUNTIME), 'dsh-rs 运行时版本本身是合法 SemVer');
  assert.ok(engines.dsh.includes('0.1.3-alpha.38'), 'engines.dsh 必须显式包含 dsh-rs 0.1.3-alpha.38 下界');
});

test('dsh-rs 运行时版本满足 engines.dsh（宿主 includePrerelease 与默认规则都要放行）', async () => {
  const { engines } = await readManifest();
  assert.equal(satisfies(RS_RUNTIME, engines.dsh, { includePrerelease: true }), true,
    'includePrerelease 规则（JS 宿主实测语义）必须放行 dsh-rs');
  assert.equal(satisfies(RS_RUNTIME, engines.dsh), true,
    '默认 SemVer 规则（Rust 宿主 semver crate 语义）也必须放行 dsh-rs');
});

test('旧的 JS 0.1.x 宿主仍被 engines.dsh 排除', async () => {
  const { engines } = await readManifest();
  assert.equal(satisfies(JS_LEGACY, engines.dsh, { includePrerelease: true }), false,
    'JS 0.1.3-alpha.1（v4.x 时代基线）不得被重新放行');
  assert.equal(satisfies(RS_TOO_OLD, engines.dsh, { includePrerelease: true }), false,
    'dsh-rs alpha.38 之前的构建未经验证，不得放行');
});

test('既有 JS 兼容面保持不变', async () => {
  const { engines } = await readManifest();
  assert.equal(satisfies(JS_BASELINE, engines.dsh, { includePrerelease: true }), true,
    '0.2.2-rc.5 必须继续满足（既有兼容声明）');
  assert.equal(satisfies(JS_NEXT, engines.dsh, { includePrerelease: true }), true,
    '0.3.0-rc.1 必须继续满足（既有兼容声明）');
  assert.equal(satisfies(JS_TOO_OLD, engines.dsh, { includePrerelease: true }), false,
    '0.2.0-rc.1 在旧范围下就被排除，不得因本次扩展被放行');
});

test('dsh.compatibility.dshReleases 补记 dsh-rs 运行时（该字段仅作声明）', async () => {
  const { dsh } = await readManifest();
  assert.equal(dsh.compatibility.dshReleases[RS_RUNTIME], 'compatible',
    'dshReleases 必须把 dsh-rs 0.1.3-alpha.38 记为 compatible');
  assert.equal(dsh.compatibility.dshReleases[JS_BASELINE], 'compatible');
  assert.equal(dsh.compatibility.dshReleases[JS_NEXT], 'compatible');
});

test('client 侧纯 Web 插件形态满足 dsh-rs 安装器要求', async () => {
  const manifest_ = await readManifest();
  assert.equal(manifest_.dsh.client.platform, 'web',
    'dsh-rs 仅安装纯 Web 插件：dsh.client.platform 必须是 web');
  assert.ok(manifest_.exports && manifest_.exports['./client'],
    'dsh-rs 安装器要求 exports["./client"]');
});
