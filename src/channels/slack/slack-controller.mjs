import { extractConnectionEvidence, atConnectionStage, createConnectionDiagnostics } from '../shared/connection-error.mjs';
import { isBotDisabled } from '../shared/bot-enabled.mjs';
import { connectionTestMessage } from '../shared/connection-test.mjs';
import { publicMessageFailure } from '../shared/message-failure.mjs';
import { t } from '../shared/i18n.mjs';
import { deriveSlackBotIdentity, maskSlackBotId } from './config-store.mjs';
import { inspectSlackCredentials } from './slack-api.mjs';
import { SLACK_DESCRIPTOR } from './slack-bridge.mjs';

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function safeError(code, message) {
  return Object.freeze({ code, message });
}

export class SlackController {
  #credentials;
  #configStore;
  #inspectCredentials;
  #createRuntime;
  #deleteState;
  #logger;
  #diagnostics;
  #runtimes = new Map();
  #errors = new Map();
  #transitions = new Map();
  #revision = 0;
  #closed = false;

  constructor({
    credentials,
    configStore,
    inspectCredentials = inspectSlackCredentials,
    createRuntime,
    deleteState = async () => {},
    logger = console,
  }) {
    if (!credentials || typeof credentials.resolve !== 'function'
      || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
      throw new TypeError('Slack requires the DSH credential provider');
    }
    if (!configStore || typeof configStore.list !== 'function'
      || typeof configStore.save !== 'function' || typeof configStore.remove !== 'function') {
      throw new TypeError('Slack requires a config store');
    }
    if (typeof inspectCredentials !== 'function' || typeof createRuntime !== 'function') {
      throw new TypeError('Slack controller dependencies are incomplete');
    }
    this.#credentials = credentials;
    this.#configStore = configStore;
    this.#inspectCredentials = inspectCredentials;
    this.#createRuntime = createRuntime;
    this.#deleteState = deleteState;
    this.#logger = logger;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'slack', logger });
  }

  get diagnostics() { return this.#diagnostics; }

  #failure(error, code, message) {
    const stage = code.startsWith('qr-') ? 'qr.begin' : code === 'activation-failed' ? 'activation' : 'connection.start';
    return this.#diagnostics.report(error, { reuse: true, stage, publicError: { code, message } }).publicError;
  }

  async initialize() {
    if (this.#closed) return this.status();
    for (const config of this.#configStore.list()) {
      await this.#withBotTransition(config.botId, async () => {
        if (this.#closed) return;
        // 停用的机器人不建连；运行期残留的连接主动停掉（状态漂移兜底）。
        if (isBotDisabled(config)) {
          if (this.#runtimes.has(config.botId)) await this.#stopRuntime(config.botId);
          return;
        }
        if (this.#runtimes.get(config.botId)?.status?.ready) return;
        try {
          const resolved = await this.#resolveCredentials(config);
          if (!resolved) {
            this.#errors.set(config.botId, safeError(
              'missing-token',
              t('Slack机器人凭据缺失，请移除后重新接入。'),
            ));
            return;
          }
          await this.#startRuntime(config, resolved);
          this.#errors.delete(config.botId);
        } catch (error) {
          this.#errors.set(config.botId, this.#failure(error,
            'connection-failed',
            t('Slack Socket Mode 连接未就绪，插件会自动重试。'),
          ));

        } finally {
          this.#touch();
        }
      });
    }
    return this.status();
  }

  async bindCredentials({ botToken, appToken } = {}) {
    if (this.#closed) throw new Error('Slack controller is closed');
    const normalizedBotToken = cleanString(botToken);
    const normalizedAppToken = cleanString(appToken);
    if (!normalizedBotToken || !normalizedAppToken) {
      throw new TypeError('Slack Bot Token and App Token are required');
    }
    const inspected = await this.#inspectCredentials({
      botToken: normalizedBotToken,
      appToken: normalizedAppToken,
    });
    const platformId = cleanString(inspected?.platformId);
    const name = cleanString(inspected?.name);
    if (!platformId || !name) throw new Error('Slack returned an invalid bot identity');
    const identity = deriveSlackBotIdentity(platformId);

    await this.#withBotTransition(identity.botId, async () => {
      if (this.#closed) throw new Error('Slack controller is closed');
      const previousConfig = this.#configStore.getByPlatformId(platformId);
      const previousBotToken = await atConnectionStage('credential.read', () => this.#credentials.resolve(identity.botTokenRef), 'credential-store');
      const previousAppToken = await atConnectionStage('credential.read', () => this.#credentials.resolve(identity.appTokenRef), 'credential-store');
      const config = {
        ...identity,
        platformId,
        name,
        username: cleanString(inspected.username),
        teamId: cleanString(inspected.teamId),
        teamName: cleanString(inspected.teamName),
        createdAt: previousConfig?.createdAt ?? new Date().toISOString(),
        connectedAt: new Date().toISOString(),
      };
      try {
        await atConnectionStage('credential.save', () => this.#credentials.set(identity.botTokenRef, normalizedBotToken), 'credential-store');
        await atConnectionStage('credential.save', () => this.#credentials.set(identity.appTokenRef, normalizedAppToken), 'credential-store');
        await atConnectionStage('account.save', () => this.#configStore.save(config), 'account-config');
      } catch (error) {
        await Promise.all([
          this.#restoreCredential(identity.botTokenRef, previousBotToken),
          this.#restoreCredential(identity.appTokenRef, previousAppToken),
        ]);
        throw error;
      }
      try {
        await this.#startRuntime(config, {
          botToken: normalizedBotToken,
          appToken: normalizedAppToken,
        });
        this.#errors.delete(identity.botId);
      } catch (error) {
        this.#errors.set(identity.botId, this.#failure(error,
          'connection-failed',
          t('Slack机器人已接入，Socket Mode 连接暂未就绪。'),
        ));

      }
      this.#touch();
    });
    return this.status();
  }

  async reconnectBot(botId) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    // 停用中的机器人不允许被重连接口绕过开关拉起来。
    if (isBotDisabled(config)) {
      const error = new Error(t('机器人已停用，请先启用。'));
      error.code = 'bot-disabled';
      throw error;
    }
    await this.#withBotTransition(botId, async () => {
      const resolved = await this.#resolveCredentials(config);
      if (!resolved) throw new Error('Slack bot credentials are missing');
      try {
        await this.#startRuntime(config, resolved);
        this.#errors.delete(botId);
      } catch (error) {
        this.#errors.set(botId, this.#failure(error,
          'connection-failed',
          t('Slack Socket Mode 连接仍未就绪，请检查两个 Token。'),
        ));
        throw error;
      } finally {
        this.#touch();
      }
    });
    return this.status();
  }

  async sendConnectionTest(botId) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || typeof runtime.sendConnectionTest !== 'function') {
        const error = new Error(t('Slack机器人尚未连接'));
        error.code = 'test-target-unavailable';
        throw error;
      }
      await runtime.sendConnectionTest(connectionTestMessage(
        `${config.name}（${maskSlackBotId(config.platformId)}）`,
        t('Slack机器人'),
      ));
      return { sent: true };
    });
  }

  async sendProactiveText(botId, target, text, options = {}) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || typeof runtime.sendProactiveText !== 'function') {
        const error = new Error(t('Slack机器人尚未连接'));
        error.code = 'bot-not-connected';
        throw error;
      }
      return runtime.sendProactiveText(target, text, options);
    });
  }

  async presentSessionSyncApproval(botId, target, interaction, options = {}) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || typeof runtime.presentSessionSyncApproval !== 'function') {
        const error = new Error(t('Slack机器人尚未连接'));
        error.code = 'bot-not-connected';
        throw error;
      }
      return runtime.presentSessionSyncApproval(target, interaction, options);
    });
  }

  async deleteBot(botId) {
    const warnings = [];
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    await this.#withBotTransition(botId, async () => {
      const previousBotToken = await atConnectionStage('credential.read', () => this.#credentials.resolve(config.botTokenRef), 'credential-store');
      const previousAppToken = await atConnectionStage('credential.read', () => this.#credentials.resolve(config.appTokenRef), 'credential-store');
      await this.#stopRuntime(botId);
      try {
        await atConnectionStage('credential.remove', () => this.#credentials.unset(config.botTokenRef), 'credential-store');
        await atConnectionStage('credential.remove', () => this.#credentials.unset(config.appTokenRef), 'credential-store');
        await atConnectionStage('account.remove', () => this.#configStore.remove(botId), 'account-config');
      } catch (error) {
        if (!this.#configStore.get(botId)) {
          warnings.push(this.#diagnostics.report(error, { operation: 'bot.delete', stage: 'workspace.cleanup', warning: true,
            publicError: { code: 'workspace-cleanup-failed', message: '账号已移除，但本地状态清理失败。' } }).publicError);
        } else {
          await Promise.all([
            this.#restoreCredential(config.botTokenRef, previousBotToken),
            this.#restoreCredential(config.appTokenRef, previousAppToken),
          ]);
          if (previousBotToken?.value && previousAppToken?.value) {
            await this.#startRuntime(config, {
              botToken: previousBotToken.value,
              appToken: previousAppToken.value,
            }).catch(() => undefined);
          }
          throw new Error('Unable to remove the Slack bot safely.', { cause: error });
        }
      }
      await this.#deleteState({ botId, config }).catch(error => { warnings.push(this.#diagnostics.report(error, { reuse: true, operation: 'bot.delete', stage: 'state.cleanup', resource: 'account-state', warning: true, publicError: { code: 'cleanup-failed', message: '账号已移除，但本地状态清理失败。' } }).publicError); });
      this.#errors.delete(botId);
      this.#touch();
    });
    return { ...this.status(), ...(warnings.length ? { warnings } : {}) };
  }

  status() {
    const bots = this.#configStore.list().map((config) => {
      const runtimeStatus = this.#runtimes.get(config.botId)?.status ?? null;
      const enabled = !isBotDisabled(config);
      const connected = enabled && runtimeStatus?.ready === true
        && runtimeStatus.connectionState === 'connected'
        && runtimeStatus.harnessReachable === true;
      const state = !enabled ? 'disabled' : connected ? 'connected'
        : runtimeStatus?.connectionState === 'connecting' ? 'connecting'
          : this.#errors.has(config.botId) || runtimeStatus?.connectionState === 'failed'
            ? 'error' : 'offline';
      return {
        botId: config.botId,
        enabled,
        state,
        connected,
        configured: true,
        bot: {
          name: config.name,
          username: config.username,
          teamName: config.teamName,
          idMasked: maskSlackBotId(config.platformId),
        },
        health: {
          status: !enabled ? 'offline' : connected ? 'healthy' : state === 'error' ? 'error' : 'offline',
          summary: !enabled ? t('已停用') : connected ? t(`Slack${SLACK_DESCRIPTOR.connectionLabel}运行正常`)
            : state === 'error' ? t('Slack连接未就绪，插件会自动重试')
              : t('Slack连接当前离线'),
          lastCheckedAt: runtimeStatus?.lastCheckedAt ?? null,
          lastConnectedAt: runtimeStatus?.lastConnectedAt ?? null,
        },
        stats: {
          messagesReceived: runtimeStatus?.messagesReceived ?? 0,
          messagesReplied: runtimeStatus?.messagesReplied ?? 0,
        },
        lastMessageError: publicMessageFailure(runtimeStatus?.lastMessageError),
        error: structuredClone(runtimeStatus?.error ?? this.#errors.get(config.botId) ?? null),
      };
    });
    // 看护按「已连接数 < 已配置数」重试，所以 configured 只统计启用中的机器人。
    const enabledBots = bots.filter((bot) => bot.enabled);
    const connected = enabledBots.filter((bot) => bot.connected).length;
    return {
      schemaVersion: 1,
      revision: this.#revision,
      state: bots.length === 0 ? 'disconnected'
        : enabledBots.length === 0 ? 'offline'
          : connected === enabledBots.length ? 'connected'
            : connected > 0 ? 'degraded' : 'offline',
      bots,
      totals: {
        configured: enabledBots.length,
        connected,
        // 只有真的存在停用机器人才下发这个字段，保持全启用时旧的 totals 形状。
        ...(bots.length > enabledBots.length ? { disabled: bots.length - enabledBots.length } : {}),
      },
    };
  }

  /**
   * 启用或停用一台机器人。
   *
   * 顺序固定为「先落盘、再停连接」：即使停连接失败，配置已是停用，下一轮
   * initialize 会跳过它，最终一致；反过来会留下「连接已断但配置仍启用」的
   * 中间态，用户看到开关自己跳回去。
   * @param {string} botId 机器人 ID
   * @param {boolean} enabled true=启用 false=停用
   * @returns {Promise<object>} 新的状态快照
   */
  async setBotEnabled(botId, enabled) {
    if (this.#closed) throw new Error('Slack controller is closed');
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown Slack bot');
    await this.#withBotTransition(botId, async () => {
      if (this.#closed) throw new Error('Slack controller is closed');
      const nextConfig = { ...config };
      // 显式写 true/false：部分渠道的 store 会与已存记录合并，删键会被旧的
      // enabled:false 复活；归一化只把 false 落盘，true 不会写进老配置形状。
      nextConfig.enabled = enabled;
      const savedConfig = await atConnectionStage(
        'account.save',
        () => this.#configStore.save(nextConfig),
        'account-config',
      );
      if (!enabled) {
        await this.#stopRuntime(botId);
        this.#errors.delete(botId);
      } else {
        const resolved = await this.#resolveCredentials(savedConfig);
        if (!resolved) {
          this.#errors.set(botId, safeError('missing-token', t('Slack机器人凭据缺失，请移除后重新接入。')));
        } else {
          try {
            await this.#startRuntime(savedConfig, resolved);
            this.#errors.delete(botId);
          } catch (error) {
            this.#errors.set(botId, this.#failure(error,
              'connection-failed',
              t('Slack Socket Mode 连接未就绪，插件会自动重试。'),
            ));
          }
        }
      }
      this.#touch();
    });
    return this.status();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([...this.#transitions.values()]);
    await Promise.allSettled([...this.#runtimes.keys()].map((botId) => this.#stopRuntime(botId)));
  }

  async #startRuntime(config, { botToken, appToken }) {
    if (this.#closed) throw new Error('Slack controller is closed');
    await this.#stopRuntime(config.botId);
    if (this.#closed) throw new Error('Slack controller is closed');
    const runtime = await atConnectionStage('runtime.prepare', () => this.#createRuntime({
      botId: config.botId,
      config,
      botToken,
      appToken,
    }));
    if (!runtime || typeof runtime.start !== 'function' || typeof runtime.stop !== 'function') {
      throw new TypeError('createRuntime returned an invalid Slack runtime');
    }
    this.#runtimes.set(config.botId, runtime);
    try {
      await runtime.start();
    } catch (error) {
      await runtime.stop().catch(() => undefined);
      this.#runtimes.delete(config.botId);
      throw error;
    }
  }

  async #stopRuntime(botId) {
    const runtime = this.#runtimes.get(botId);
    this.#runtimes.delete(botId);
    await runtime?.stop().catch((error) => {
      this.#logger.warn?.(`[dsh-im:slack] bot ${botId} failed to stop cleanly:`, extractConnectionEvidence(error).details);
    });
  }

  async #resolveCredentials(config) {
    const [bot, app] = await Promise.all([
      atConnectionStage('credential.read', () => this.#credentials.resolve(config.botTokenRef), 'credential-store'),
      atConnectionStage('credential.read', () => this.#credentials.resolve(config.appTokenRef), 'credential-store'),
    ]);
    const botToken = cleanString(bot?.value);
    const appToken = cleanString(app?.value);
    return botToken && appToken ? { botToken, appToken } : null;
  }

  async #restoreCredential(ref, previous) {
    if (previous?.value) await atConnectionStage('credential.save', () => this.#credentials.set(ref, previous.value), 'credential-store').catch(() => undefined);
    else await atConnectionStage('credential.remove', () => this.#credentials.unset(ref), 'credential-store').catch(() => undefined);
  }

  #withBotTransition(botId, operation) {
    const previous = this.#transitions.get(botId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const settled = current.finally(() => {
      if (this.#transitions.get(botId) === settled) this.#transitions.delete(botId);
    });
    this.#transitions.set(botId, settled);
    return settled;
  }

  #touch() {
    this.#revision += 1;
  }
}
