import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFirstPromptStore, FIRST_PROMPT_STORE_LIMIT } from '../plugin-src/host/first-prompt-store.mjs';

/** 每个用例独立临时目录，测试后清理（store 会 mkdir dirname，nested 路径也能建）。 */
async function withTempDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-first-prompt-store-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** warn 收集器：断言「读损伤降级 + 只 warn 一条」用。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, logger: { debug() {}, warn: (message) => warnings.push(message) } };
}

/** 写一份档案 JSON 到磁盘（load 类用例的输入）。 */
function writeArchive(file, document) {
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

test('createFirstPromptStore rejects a missing file path or snapshot provider', () => {
  assert.throws(() => createFirstPromptStore(), TypeError);
  assert.throws(() => createFirstPromptStore({ file: '', snapshot: () => new Map() }), TypeError);
  assert.throws(() => createFirstPromptStore({ file: '/tmp/whatever.json' }), TypeError);
});

test('a missing archive loads as an empty map without warning', async () => {
  await withTempDirectory(async (directory) => {
    const { warnings, logger } = recordingLogger();
    const store = createFirstPromptStore({ file: join(directory, 'absent.json'), logger, snapshot: () => new Map() });
    const prompts = store.load();
    assert.ok(prompts instanceof Map);
    assert.equal(prompts.size, 0);
    assert.equal(warnings.length, 0, 'ENOENT 是首次运行的空档案，不 warn');
    await store.close();
  });
});

test('a corrupted archive loads empty and warns once', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'broken.json');
    writeFileSync(file, '{not json at all', 'utf8');
    const { warnings, logger } = recordingLogger();
    const store = createFirstPromptStore({ file, logger, snapshot: () => new Map() });
    const prompts = store.load();
    assert.equal(prompts.size, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /store io failed/u);
    assert.ok(warnings[0].includes(file), 'warn 带 file 定位字段');
    await store.close();
  });
});

test('a foreign version or a non-record prompts body loads empty and warns', async () => {
  await withTempDirectory(async (directory) => {
    // version 不符：整体当空档案，warn 带 version/expected 字段。
    const stale = join(directory, 'stale.json');
    writeArchive(stale, { version: 99, prompts: { 'session-1': '旧档案' } });
    const staleLogger = recordingLogger();
    const staleStore = createFirstPromptStore({ file: stale, logger: staleLogger.logger, snapshot: () => new Map() });
    assert.equal(staleStore.load().size, 0);
    assert.equal(staleLogger.warnings.length, 1);
    assert.match(staleLogger.warnings[0], /version=99 expected=1/u);
    await staleStore.close();

    // prompts 不是对象（数组）：同一降级分支，同样 warn 一条。
    const shapeless = join(directory, 'shapeless.json');
    writeArchive(shapeless, { version: 1, prompts: [] });
    const shapelessLogger = recordingLogger();
    const shapelessStore = createFirstPromptStore({ file: shapeless, logger: shapelessLogger.logger, snapshot: () => new Map() });
    assert.equal(shapelessStore.load().size, 0);
    assert.equal(shapelessLogger.warnings.length, 1);
    await shapelessStore.close();
  });
});

test('a valid archive loads back into the map in insertion order', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'archive.json');
    writeArchive(file, {
      version: 1,
      prompts: { 'session-1': '第一条', 'session-2': '第二条' },
    });
    const store = createFirstPromptStore({ file, snapshot: () => new Map() });
    const prompts = store.load();
    assert.deepEqual([...prompts.entries()], [
      ['session-1', '第一条'],
      ['session-2', '第二条'],
    ]);
    await store.close();
  });
});

test('illegal entries are skipped while valid ones survive', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'mixed.json');
    writeArchive(file, {
      version: 1,
      prompts: {
        '': '空 session id 应跳过',
        'session-number': 42,
        'session-empty-text': '',
        'session-null': null,
        'session-ok': '合法首条提示词',
      },
    });
    const store = createFirstPromptStore({ file, snapshot: () => new Map() });
    const prompts = store.load();
    assert.equal(prompts.size, 1);
    assert.equal(prompts.get('session-ok'), '合法首条提示词');
    await store.close();
  });
});

test('entries beyond the limit are trimmed FIFO keeping the newest', async () => {
  await withTempDirectory(async (directory) => {
    assert.equal(FIRST_PROMPT_STORE_LIMIT, 2_000, '通知侧与存档共用同一上限常量');
    const file = join(directory, 'overflow.json');
    const prompts = {};
    for (let index = 1; index <= 5; index += 1) {
      prompts[`session-0${index}`] = `第 ${index} 条`;
    }
    writeArchive(file, { version: 1, prompts });
    const store = createFirstPromptStore({ file, limit: 3, snapshot: () => new Map() });
    const loaded = store.load();
    assert.deepEqual([...loaded.keys()], ['session-03', 'session-04', 'session-05'], '按插入序先入先出裁掉最旧两条');
    await store.close();
  });
});

test('markDirty then close persists {version,prompts} atomically with 0600 and no tmp residue', async () => {
  await withTempDirectory(async (directory) => {
    // 嵌套路径不存在：persist 需要自建目录（recursive, 0700）。
    const file = join(directory, 'integrations', 'dsh-im', 'notification-first-prompts.json');
    const snapshot = new Map([
      ['session-a', '第一条提示词'],
      ['session-b', '第二条提示词'],
    ]);
    const store = createFirstPromptStore({ file, snapshot: () => snapshot });
    store.markDirty();
    await store.close();

    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.endsWith('\n'), '档案以换行收尾');
    const document = JSON.parse(raw);
    assert.deepEqual(document, {
      version: 1,
      prompts: { 'session-a': '第一条提示词', 'session-b': '第二条提示词' },
    });
    assert.equal(statSync(file).mode & 0o777, 0o600, '档案文件权限 0600');
    assert.deepEqual(readdirSync(join(directory, 'integrations', 'dsh-im')),
      ['notification-first-prompts.json'], '临时文件已 rename，无 .tmp 残留');
  });
});

test('close without dirty touches no file', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'untouched.json');
    const store = createFirstPromptStore({ file, snapshot: () => new Map() });
    await store.close();
    assert.equal(existsSync(file), false, '没有标脏就不产生任何写盘');
  });
});

test('repeated close is idempotent and ignores post-close dirty marks', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'idempotent.json');
    const snapshot = new Map([['session-1', '关闭前的最后一条']]);
    const store = createFirstPromptStore({ file, snapshot: () => snapshot });
    store.markDirty();
    const firstClose = store.close();
    assert.equal(store.close(), firstClose, '重复关闭返回同一个 Promise');
    assert.equal(store.close(), firstClose);
    await firstClose;
    // close 之后再标脏：closed 挡住排程，档案保持 close 时刻内容。
    snapshot.set('session-2', '关闭之后才来的');
    store.markDirty();
    await store.whenIdle();
    const document = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(document.prompts, { 'session-1': '关闭前的最后一条' });
  });
});

test('flush writes immediately without closing and clears the pending debounce timer', async (t) => {
  await withTempDirectory(async (directory) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const file = join(directory, 'flushed.json');
    const snapshot = new Map([['session-1', '立即落盘']]);
    const store = createFirstPromptStore({ file, snapshot: () => snapshot });
    store.markDirty();
    await store.flush();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).prompts, { 'session-1': '立即落盘' });
    // flush 清掉了挂起的 debounce 计时器：快进后不再多写一次。
    const mtimeBefore = statSync(file).mtimeMs;
    t.mock.timers.tick(1_000);
    await store.whenIdle();
    assert.equal(statSync(file).mtimeMs, mtimeBefore, '挂起的计时器已被 flush 清掉，没有第二次写盘');
    await store.close();
  });
});

test('markDirty coalesces one debounce window into a single full-snapshot write', async (t) => {
  await withTempDirectory(async (directory) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const file = join(directory, 'coalesced.json');
    const snapshot = new Map();
    let snapshotReads = 0;
    const store = createFirstPromptStore({
      file,
      snapshot: () => {
        snapshotReads += 1;
        return snapshot;
      },
    });
    snapshot.set('s1', '一');
    store.markDirty();
    snapshot.set('s2', '二');
    store.markDirty();
    snapshot.set('s3', '三');
    t.mock.timers.tick(500);
    await store.whenIdle();
    assert.equal(snapshotReads, 1, 'debounce 窗口内的多次标脏合并为一次写');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).prompts).sort(),
      ['s1', 's2', 's3'], '写入的是写盘时刻的全量快照');
    // 第二个窗口再写一次。
    snapshot.set('s4', '四');
    store.markDirty();
    t.mock.timers.tick(500);
    await store.whenIdle();
    assert.equal(snapshotReads, 2);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).prompts).sort(),
      ['s1', 's2', 's3', 's4']);
    await store.close();
  });
});

test('a snapshot that is not a Map persists an empty prompts body', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'non-map.json');
    const store = createFirstPromptStore({ file, snapshot: () => ({ not: 'a map' }) });
    store.markDirty();
    await store.flush();
    const document = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(document.version, 1);
    assert.deepEqual(document.prompts, {}, '非 Map 快照按空档案落盘，不抛错');
    await store.close();
  });
});
