import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  createSessionNoticeTopicStore,
  SESSION_NOTICE_TOPIC_STORE_LIMIT,
} from '../plugin-src/host/session-notice-topic-store.mjs';

// ── 非 IM 会话「通知聚合话题」磁盘存档 ─────────────────────────────────────
// 与 first-prompt-store 同一套「脏标记 + debounce 合并写 + 临时文件 wx/0600 +
// rename」写法，但本存档自己持有 Map，记录的是「会话 → 托管话题来源档案」。
// 数据只是路由信息，任何读损伤都 fail-open 成空档案，绝不拖垮通知链路。

/** 每个用例独立临时目录（store 会自建 dirname）。 */
async function withTempDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notice-topic-store-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** warn 收集器：断言「读损伤降级 + warn 条数」用。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, logger: { debug() {}, warn: (message) => warnings.push(message) } };
}

function writeArchive(file, document) {
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

/** 一条完整、可被 validEntry 接受的档案记录（含嵌套对象）。 */
function validEntry(sessionId = 'session-1') {
  const root = `om_root_${sessionId}`;
  return {
    channel: 'feishu',
    botId: 'bot-a',
    targetId: '__origin_notice__',
    target: { targetId: '__origin_notice__', kind: 'group', route: { chatId: 'oc_chat' } },
    route: { chatId: 'oc_chat' },
    originTopic: { conversationKey: `group:oc_chat:managed:${root}`, rootMessageId: root },
    createdAt: 1_700_000_000_000,
  };
}

test('createSessionNoticeTopicStore rejects a missing or empty file path', () => {
  assert.throws(() => createSessionNoticeTopicStore(), TypeError);
  assert.throws(() => createSessionNoticeTopicStore({ file: '' }), TypeError);
  assert.throws(() => createSessionNoticeTopicStore({ file: 42 }), TypeError);
});

test('a missing archive loads as an empty map without warning', async () => {
  await withTempDirectory(async (directory) => {
    const { warnings, logger } = recordingLogger();
    const store = createSessionNoticeTopicStore({ file: join(directory, 'absent.json'), logger });
    const entries = store.load();
    assert.ok(entries instanceof Map);
    assert.equal(entries.size, 0);
    assert.equal(warnings.length, 0, 'ENOENT 是首次运行的空档案，不 warn');
    assert.equal(store.get('session-1'), null);
    assert.equal(store.has('session-1'), false);
    await store.close();
  });
});

test('a corrupted archive loads empty and warns once', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'broken.json');
    writeFileSync(file, '{not json at all', 'utf8');
    const { warnings, logger } = recordingLogger();
    const store = createSessionNoticeTopicStore({ file, logger });
    assert.equal(store.load().size, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /store io failed/u);
    assert.ok(warnings[0].includes(file), 'warn 带 file 定位字段');
    await store.close();
  });
});

test('a foreign version or a non-record topics body loads empty and warns', async () => {
  await withTempDirectory(async (directory) => {
    const stale = join(directory, 'stale.json');
    writeArchive(stale, { version: 99, topics: { 'session-1': validEntry() } });
    const staleLogger = recordingLogger();
    const staleStore = createSessionNoticeTopicStore({ file: stale, logger: staleLogger.logger });
    assert.equal(staleStore.load().size, 0);
    assert.equal(staleLogger.warnings.length, 1);
    assert.match(staleLogger.warnings[0], /version=99 expected=1/u);
    await staleStore.close();

    const shapeless = join(directory, 'shapeless.json');
    writeArchive(shapeless, { version: 1, topics: [] });
    const shapelessLogger = recordingLogger();
    const shapelessStore = createSessionNoticeTopicStore({ file: shapeless, logger: shapelessLogger.logger });
    assert.equal(shapelessStore.load().size, 0);
    assert.equal(shapelessLogger.warnings.length, 1);
    await shapelessStore.close();
  });
});

test('illegal entries are skipped while valid ones survive (fail-open per entry)', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'mixed.json');
    const badBot = validEntry('bad-bot');
    badBot.botId = '';
    const badChannel = validEntry('bad-channel');
    delete badChannel.channel;
    const badTopic = validEntry('bad-topic');
    badTopic.originTopic = { conversationKey: '' };
    const badRootType = validEntry('bad-root');
    badRootType.originTopic = { conversationKey: 'group:x:managed:r', rootMessageId: 123 };
    writeArchive(file, {
      version: 1,
      topics: {
        '': validEntry('empty-id'),
        'session-array': [],
        'session-bot': badBot,
        'session-channel': badChannel,
        'session-topic': badTopic,
        'session-root': badRootType,
        'session-ok': validEntry('ok'),
      },
    });
    const store = createSessionNoticeTopicStore({ file });
    const entries = store.load();
    assert.equal(entries.size, 1);
    assert.deepEqual(entries.get('session-ok'), validEntry('ok'));
    assert.equal(store.has('session-ok'), true);
    assert.equal(store.has('session-bot'), false);
    await store.close();
  });
});

test('a valid archive loads back in insertion order and trims FIFO to the limit', async () => {
  await withTempDirectory(async (directory) => {
    assert.equal(SESSION_NOTICE_TOPIC_STORE_LIMIT, 2_000, '与通知侧共用同一上限常量');
    const file = join(directory, 'overflow.json');
    const topics = {};
    for (let index = 1; index <= 5; index += 1) topics[`session-0${index}`] = validEntry(`session-0${index}`);
    writeArchive(file, { version: 1, topics });
    const store = createSessionNoticeTopicStore({ file, limit: 3 });
    assert.deepEqual([...store.load().keys()], ['session-03', 'session-04', 'session-05']);
    await store.close();
  });
});

test('set/get/has validate inputs and trim the in-memory map FIFO to the limit', () => {
  const store = createSessionNoticeTopicStore({ file: '/tmp/never-written.json', limit: 3 });
  assert.equal(store.set('', validEntry()), false, '空 sessionId 拒绝');
  assert.equal(store.set(42, validEntry()), false, '非字符串 sessionId 拒绝');
  assert.equal(store.set('session-bad', {}), false, '非法记录拒绝');
  assert.equal(store.has('session-bad'), false);

  for (let index = 1; index <= 4; index += 1) {
    assert.equal(store.set(`s${index}`, validEntry(`s${index}`)), true);
  }
  assert.equal(store.has('s1'), false, '超出上限先入先出淘汰');
  assert.equal(store.has('s2'), true);
  assert.equal(store.has('s4'), true);
  assert.deepEqual(store.get('s4'), validEntry('s4'));
});

test('get returns a deep copy that cannot pollute the store (and set copies its input)', () => {
  const store = createSessionNoticeTopicStore({ file: '/tmp/never-written.json' });
  const record = validEntry('copy');
  store.set('copy', record);
  // 外部改原始输入，不影响存档。
  record.originTopic.conversationKey = 'polluted';
  record.target.route.chatId = 'polluted';
  assert.equal(store.get('copy').originTopic.conversationKey, 'group:oc_chat:managed:om_root_copy');

  // 外部改 get 返回的副本（含嵌套对象），同样不影响存档。
  const first = store.get('copy');
  first.originTopic.rootMessageId = 'polluted';
  first.target.route.chatId = 'polluted';
  first.route.chatId = 'polluted';
  const second = store.get('copy');
  assert.equal(second.originTopic.rootMessageId, 'om_root_copy');
  assert.equal(second.target.route.chatId, 'oc_chat');
  assert.equal(second.route.chatId, 'oc_chat');
  assert.notEqual(first, second);
  assert.notEqual(first.originTopic, second.originTopic);
});

test('markDirty + close persists {version,topics} atomically with 0600 and no tmp residue', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'integrations', 'dsh-im', 'session-notice-topics.json');
    const store = createSessionNoticeTopicStore({ file });
    store.set('session-a', validEntry('a'));
    store.set('session-b', validEntry('b'));
    await store.close();

    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.endsWith('\n'), '档案以换行收尾');
    const document = JSON.parse(raw);
    assert.equal(document.version, 1);
    assert.deepEqual(Object.keys(document.topics).sort(), ['session-a', 'session-b']);
    assert.deepEqual(document.topics['session-a'], validEntry('a'));
    assert.equal(statSync(file).mode & 0o777, 0o600, '档案文件权限 0600');
    assert.deepEqual(readdirSync(join(directory, 'integrations', 'dsh-im')),
      ['session-notice-topics.json'], '临时文件已 rename，无 .tmp 残留');
  });
});

test('close without a dirty mark touches no file', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'untouched.json');
    const store = createSessionNoticeTopicStore({ file });
    await store.close();
    assert.equal(store.has('x'), false);
    try {
      readFileSync(file);
      assert.fail('没有标脏就不产生任何写盘');
    } catch (error) {
      assert.equal(error.code, 'ENOENT');
    }
  });
});

test('repeated close is idempotent and ignores post-close mutations', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'idempotent.json');
    const store = createSessionNoticeTopicStore({ file });
    store.set('session-1', validEntry('1'));
    const firstClose = store.close();
    assert.equal(store.close(), firstClose, '重复关闭返回同一个 Promise');
    assert.equal(store.close(), firstClose);
    await firstClose;

    // close 之后再 set：closed 挡住排程，档案保持 close 时刻内容。
    store.set('session-2', validEntry('2'));
    await store.whenIdle();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).topics), ['session-1']);
  });
});

test('flush writes immediately and clears the pending debounce timer', async (t) => {
  await withTempDirectory(async (directory) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const file = join(directory, 'flushed.json');
    const store = createSessionNoticeTopicStore({ file });
    store.set('session-1', validEntry('1'));
    await store.flush();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).topics), ['session-1']);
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
    const store = createSessionNoticeTopicStore({ file });
    store.set('s1', validEntry('s1'));
    store.set('s2', validEntry('s2'));
    store.set('s3', validEntry('s3'));
    // 三次 set 在同一个 debounce 窗口内：只有落盘时刻的全量快照被写入一次。
    t.mock.timers.tick(500);
    await store.whenIdle();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).topics).sort(), ['s1', 's2', 's3']);
    assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith('.tmp')), [], '无 .tmp 残留');

    // 第二个窗口再写一次。
    store.set('s4', validEntry('s4'));
    t.mock.timers.tick(500);
    await store.whenIdle();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).topics).sort(),
      ['s1', 's2', 's3', 's4']);
    await store.close();
  });
});

test('concurrent flushes serialize writes and leave a consistent file', async () => {
  await withTempDirectory(async (directory) => {
    const file = join(directory, 'serial.json');
    const store = createSessionNoticeTopicStore({ file });
    for (let index = 1; index <= 10; index += 1) store.set(`s${index}`, validEntry(`s${index}`));
    // 并发 flush 走同一条 writing 串行链：不会交错各自的临时文件。
    await Promise.all([store.flush(), store.flush(), store.flush()]);
    await store.whenIdle();
    const document = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(document.version, 1);
    assert.equal(Object.keys(document.topics).length, 10);
    assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith('.tmp')), [], '无 .tmp 残留');
    await store.close();
  });
});
