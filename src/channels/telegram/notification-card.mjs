import {
  ACTION_CARD_STATUS,
  ActionCardRegistry,
} from '../shared/action-card.mjs';
import {
  NOTIFICATION_ACTION_CALLBACK_NAMESPACE,
  evaluateNotificationPressAccess,
  handleNotificationPress,
} from '../shared/notification-actions.mjs';
import { TELEGRAM_APPROVAL_CARD_MAX_CHARS } from './approval-card.mjs';

/**
 * Telegram notification buttons on top of the shared action-card foundation
 * and the shared press pipeline — the same layer `TelegramApprovalCard` sits
 * on, with its own registry so notifications and approvals never supersede
 * each other.
 *
 * One proactive notification may fan out to several targets; every card of
 * one notification shares its `notificationId`, and the first successful
 * callback press retires the keyboards of its siblings (best-effort, in this
 * channel). Unlike approvals, a new notification in the same conversation is
 * issued with `supersede: false`: two completed-turn notices in a row must
 * both stay pressable, and the registry's TTL plus capacity bound the memory.
 *
 * Bodies too long for one Telegram message keep the plain-text send (the card
 * is skipped entirely), exactly like the approval card's degradation.
 */

const EMPTY_KEYBOARD = Object.freeze({ inline_keyboard: [] });

/** The conversation key of one proactive route, stable across re-sends. */
function notificationConversationKey(target) {
  const chatId = typeof target?.chatId === 'string' || typeof target?.chatId === 'number'
    ? String(target.chatId) : '';
  const threadId = target?.messageThreadId === undefined ? '' : `:${target.messageThreadId}`;
  return `notification:${chatId}${threadId}`;
}

/** Telegram renders url buttons as links; the other kinds answer callbacks. */
function keyboardButton(button, nonce) {
  if (button.kind === 'url') {
    return { text: button.label, url: button.url };
  }
  return {
    text: button.label,
    callback_data: NOTIFICATION_ACTION_CALLBACK_NAMESPACE.encode({ nonce, action: button.id }),
  };
}

export class TelegramNotificationCard {
  #registry;
  #logger;
  // nonce → { nonce, notificationId, target, messageId }
  #cards = new Map();
  // notificationId → Set<nonce>, for the sibling-keyboard retirement.
  #byNotification = new Map();

  constructor({
    logger = console,
    registry,
    ttlMs = 3_600_000,
  } = {}) {
    this.#registry = registry instanceof ActionCardRegistry
      ? registry
      : new ActionCardRegistry({ ttlMs });
    this.#logger = logger;
  }

  get registry() {
    return this.#registry;
  }

  /** Telegram rejects a single message body over this many characters. */
  get maxCardChars() {
    return TELEGRAM_APPROVAL_CARD_MAX_CHARS;
  }

  /** Whether this channel can present (and later edit) notification cards. */
  supportsCard(bot) {
    return typeof bot?.sendInteractionCard === 'function'
      && typeof bot?.editInteractionCard === 'function';
  }

  /**
   * Send one notification as a Telegram card.
   * Returns null when there is nothing to present (no buttons, no card
   * capability, oversized body) — the caller falls back to plain text. Throws
   * after revoking the nonce when Telegram refuses the card, so the caller's
   * fallback cannot leave a pressable keyboard without a server-side entry.
   *
   * `actions` arrives already normalized by the delivery service; only the
   * correlation id is re-checked here, because the registry and the sibling
   * retirement are keyed on it.
   */
  async present({ bot, target, text, actions, signal } = {}) {
    signal?.throwIfAborted?.();
    if (!this.supportsCard(bot)) return null;
    if (typeof text !== 'string' || !text
      || text.length > TELEGRAM_APPROVAL_CARD_MAX_CHARS) return null;
    const notificationId = typeof actions?.notificationId === 'string' && actions.notificationId
      ? actions.notificationId : null;
    const buttons = Array.isArray(actions?.buttons) ? actions.buttons : [];
    if (!notificationId || buttons.length === 0) return null;
    const ttlMs = Number.isFinite(actions.ttlMs) && actions.ttlMs > 0 ? actions.ttlMs : undefined;
    const sessionId = typeof actions.sessionId === 'string' ? actions.sessionId : null;
    const entry = this.#registry.issue({
      conversationKey: notificationConversationKey(target),
      kind: 'notification',
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      // Notifications stack instead of superseding: see the class comment.
      supersede: false,
      payload: {
        notificationId,
        buttons,
        sessionId,
        text,
      },
    });
    this.#sweep();
    try {
      const sent = await bot.sendInteractionCard(target, {
        text,
        markup: {
          inline_keyboard: [buttons.map(
            (button) => keyboardButton(button, entry.nonce),
          )],
        },
      });
      const messageId = Array.isArray(sent?.providerMessageIds) && sent.providerMessageIds.length > 0
        ? String(sent.providerMessageIds.at(-1))
        : null;
      // The press reads the card text and message id back from the entry.
      entry.payload.messageId = messageId;
      this.#remember(entry.nonce, {
        nonce: entry.nonce,
        notificationId,
        target,
        messageId,
      });
      return {
        sent: true,
        ...(messageId ? { messageId } : {}),
        cardRef: {
          nonce: entry.nonce,
          notificationId,
          ...(messageId ? { messageId } : {}),
        },
      };
    } catch (error) {
      // The keyboard never became visible: retire the nonce so a replayed
      // press gets the "unknown" notice instead of a ghost dispatch.
      this.#registry.settle(entry.nonce, ACTION_CARD_STATUS.REVOKED);
      throw error;
    }
  }

  /**
   * Handle one inline-keyboard press. Returns false for payloads this card
   * did not produce, so the other callback namespaces keep their own paths.
   */
  async handlePress(callback, {
    bot,
    accessPolicy,
    resolveProvider = null,
    runCommand = null,
    answer = null,
    logger = this.#logger,
  } = {}) {
    const parsed = NOTIFICATION_ACTION_CALLBACK_NAMESPACE.parse(callback?.data);
    if (!parsed) return false;
    const access = evaluateNotificationPressAccess(accessPolicy, {
      conversationType: callback.kind === 'group' ? 'group' : 'direct',
      senderIds: [callback.senderId],
    });
    const record = this.#cards.get(parsed.nonce) ?? null;
    return handleNotificationPress({
      press: {
        data: callback.data,
        nonce: parsed.nonce,
        actionId: parsed.action,
        senderId: callback.senderId,
        providerMessageId: callback.providerMessageId,
      },
      registry: this.#registry,
      access,
      resolveProvider,
      answer: (text) => answer?.(text),
      runCommand: (commandText, options) => runCommand?.(commandText, options),
      // 「复制会话ID」是共享管线的 reply 型按钮：Telegram 同样无法写用户
      // 剪贴板，按压后补发一条裸会话 ID 单行文本（无键盘的普通消息，整行
      // 只有 id，长按复制即得干净 id；与飞书同口径，不依赖 Markdown 渲染）。
      reply: (text) => bot.sendInteractionCard(record?.target ?? callback.replyTarget, { text }),
      editCard: ({ nonce, messageId, text, retireKeyboard }) => this.#editCard(
        bot,
        record?.target ?? callback.replyTarget,
        messageId ?? record?.messageId ?? nonce,
        { text, retireKeyboard },
      ),
      retireRelatedCards: async ({ notificationId, exceptNonce } = {}) => {
        if (!notificationId || !bot) return;
        for (const sibling of this.#byNotification.get(notificationId) ?? []) {
          if (sibling === exceptNonce) continue;
          const siblingRecord = this.#cards.get(sibling);
          if (!siblingRecord?.messageId) continue;
          try {
            await this.#editCard(bot, siblingRecord.target, siblingRecord.messageId, {
              retireKeyboard: true,
            });
          } catch (error) {
            // One failed sibling must not break the pressed card's receipt.
            this.#logger.warn?.(
              '[dsh-im:telegram] could not retire a sibling notification card:',
              error?.message ?? error,
            );
          }
        }
      },
      logger,
    });
  }

  /**
   * Rewrite or retire one card by its reference. The stored record supplies
   * the delivery route; an unknown nonce answers `updated: false` instead of
   * guessing a target.
   */
  async editByRef(cardRef, { text, retireKeyboard = false } = {}, { bot } = {}) {
    const nonce = typeof cardRef?.nonce === 'string' ? cardRef.nonce : null;
    const record = nonce ? this.#cards.get(nonce) : null;
    if (!record || !bot) return { updated: false };
    const messageId = cardRef.messageId ?? record.messageId;
    return {
      updated: await this.#editCard(bot, record.target, messageId, { text, retireKeyboard }),
    };
  }

  async #editCard(bot, target, messageId, { text, retireKeyboard }) {
    const id = Number(messageId);
    if (!bot || !target || !Number.isSafeInteger(id)) return false;
    try {
      if (typeof text === 'string' && text && typeof bot.editInteractionCard === 'function') {
        await bot.editInteractionCard(target, id, {
          text,
          ...(retireKeyboard ? { markup: EMPTY_KEYBOARD } : {}),
        });
        return true;
      }
      if (retireKeyboard && typeof bot.updateInteractionCard === 'function') {
        await bot.updateInteractionCard(target, id, { markup: EMPTY_KEYBOARD });
        return true;
      }
      return false;
    } catch (error) {
      this.#logger.warn?.(
        '[dsh-im:telegram] could not update a notification card:',
        error?.message ?? error,
      );
      return false;
    }
  }

  #remember(nonce, record) {
    this.#cards.set(nonce, record);
    const siblings = this.#byNotification.get(record.notificationId) ?? new Set();
    siblings.add(nonce);
    this.#byNotification.set(record.notificationId, siblings);
  }

  /** Drop bookkeeping whose registry entry is already gone (TTL/purge). */
  #sweep() {
    for (const [nonce, record] of this.#cards) {
      if (this.#registry.get(nonce)) continue;
      this.#cards.delete(nonce);
      this.#byNotification.get(record.notificationId)?.delete(nonce);
    }
  }
}
