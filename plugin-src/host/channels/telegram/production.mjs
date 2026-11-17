import { TelegramConfigStore } from '../../../../src/channels/telegram/config-store.mjs';
import { TelegramHarnessClient } from '../../../../src/channels/telegram/harness-client.mjs';
import { TelegramController } from '../../../../src/channels/telegram/telegram-controller.mjs';
import { TelegramRuntime } from '../../../../src/channels/telegram/telegram-runtime.mjs';
import { TelegramStateStore } from '../../../../src/channels/telegram/state-store.mjs';
import { createTelegramVoiceTranscriber } from '../../../../src/channels/telegram/voice.mjs';
import { createTokenProductionController } from '../shared/production.mjs';

export { normalizeTelegramAllowedUsers } from '../../../../src/channels/telegram/config-store.mjs';

export function createProductionController(ctx, config = {}, internals = {}) {
  return createTokenProductionController(ctx, config, internals, {
    channel: 'telegram',
    ConfigStore: TelegramConfigStore,
    StateStore: TelegramStateStore,
    HarnessClient: TelegramHarnessClient,
    Controller: TelegramController,
    Runtime: TelegramRuntime,
    // 工作区切换扩展点：Telegram 的工作区键盘卡由共享文本桥渲染，所以它的
    // runtime 也要拿到宿主进程内的选项注册表（助手中心选项仍然只有飞书）。
    // 没有注册表时不加这个键，runtime 的缺省值就是 null。
    runtimeOptions: (channelConfig) => (channelConfig.workspaceSwitchOptions
      ? { workspaceSwitchOptions: channelConfig.workspaceSwitchOptions }
      : {}),
    // The per-group reply rules list chats from the shared group archive.
    controllerGroupHistory: true,
    // Speech recognition is a Host service (@deepseek-ai/dsh-experimental-speech-to-text);
    // the channel only converts the attachment and forwards the transcript.
    createVoiceTranscriber: (ctx) => createTelegramVoiceTranscriber({
      speechToText: typeof ctx?.get === 'function' ? ctx.get('speechToText') : ctx?.speechToText,
      logger: typeof ctx?.logger === 'function' ? ctx.logger('dsh-im:telegram-voice') : ctx?.logger,
    }),
  });
}
