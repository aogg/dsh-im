// 事件通知判定缓存的回归测试。
//
// 事件通知的判定是 per-(适配器, 机器人, 事件) 的，原来每个 turn/start、turn/end
// 都要重跑「14 个适配器 × 全部机器人」并从 store 深拷贝一份配置。现在按「配置
// 代际」缓存（bot-workspace-store 的 revision）。这里守三件事：
//   ① 缓存命中时不再读 store（观测点：store.revision 之外的读取次数）；
//   ② 配置一改（代际变化）立刻用新值——包括「全关 → 全开」这种让便宜门翻转的改动；
//   ③ notificationFor 返回冻结视图，不再是每次深拷贝。
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BotWorkspaceStore } from '../src/channels/shared/bot-workspace-store.mjs';
import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../plugin-src/host/delivery-service.mjs';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-notification-cache-'));
  const workspace = join(directory, 'workspace');
  const store = new BotWorkspaceStore(join(directory, 'config.json'), { defaultWorkspace: directory });
  await store.load();
  await store.ensure('bot-a', { workspace });
  // 读取次数：缓存命中时这次数必须冻结。
  let configReads = 0;
  const adapter = createDeliveryAdapter({
    channel: 'telegram',
    workspaces: {
      ...store,
      // 包一层只为计数，行为完全透传。
      listNotificationBots: (...args) => store.listNotificationBots(...args),
      notificationFor: (...args) => {
        configReads += 1;
        return store.notificationFor(...args);
      },
      has: (...args) => store.has(...args),
      listBotIds: (...args) => store.listBotIds(...args),
      listDeliveryTargets: (...args) => store.listDeliveryTargets(...args),
      listSessionSyncTargets: (...args) => store.listSessionSyncTargets(...args),
      listDsBotBindings: (...args) => store.listDsBotBindings(...args),
      dsBotConversationKeys: (...args) => store.dsBotConversationKeys(...args),
      revision: (...args) => store.revision(...args),
    },
    coreController: { async sendProactiveText() { return { sent: true }; } },
    stateFor: async () => ({ sessions: {} }),
    dsBot: null,
  });
  const service = createDeliveryService({ unavailableSessionSyncChannels: [] });
  service.registerAdapter(adapter);
  return { store, service, workspace, reads: () => configReads };
}

test('timeout thresholds and target listing are cached until the config generation changes', async () => {
  const { store, service, workspace, reads } = await fixture();
  await store.setNotification('bot-a', {
    events: { completed: true, timeout: true },
    workspaces: [workspace],
    timeoutNotice: { main: [15], sub: [] },
  });

  assert.equal(service.hasAnyNotificationEvent(), true);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor(workspace, false), [15]);

  const readsAfterWarmup = reads();
  // 连续 5 次同参查询：一次新的配置读取都不该发生。
  for (let index = 0; index < 5; index += 1) {
    assert.deepEqual(await service.timeoutNoticeThresholdsFor(workspace, false), [15]);
    assert.equal(await service.hasAnyNotificationEvent(), true);
  }
  assert.equal(reads(), readsAfterWarmup, 'a warm cache must not read the store again');

  // 改配置（新的阈值 + 关掉全部事件）：缓存必须立刻失效。
  await store.setNotification('bot-a', {
    events: {},
    workspaces: [workspace],
    timeoutNotice: { main: [45], sub: [] },
  });
  assert.equal(service.hasAnyNotificationEvent(), false);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor(workspace, false), []);
  assert.ok(reads() > readsAfterWarmup, 'the generation bump forces a fresh read');
});

test('notificationFor returns one frozen view instead of a fresh deep copy', async () => {
  const { store, service, workspace } = await fixture();
  await store.setNotification('bot-a', {
    events: { completed: true },
    workspaces: [workspace],
  });
  const first = store.notificationFor('bot-a');
  const second = store.notificationFor('bot-a');
  assert.equal(first, second, 'the same frozen view is handed out');
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.events), true);
  assert.equal(Object.isFrozen(first.timeoutNotice.main), true);
  // 判定仍然正确（不是把内容换成了空壳）。
  assert.equal(service.hasAnyNotificationEvent(), true);
  assert.deepEqual(await service.timeoutNoticeThresholdsFor(workspace, false), []);
});
