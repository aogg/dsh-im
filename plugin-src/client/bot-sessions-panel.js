import * as React from 'react';

import {
  DingtalkLogoGlyph,
  DiscordLogoGlyph,
  FeishuLogoGlyph,
  IMessageLogoGlyph,
  MatrixLogoGlyph,
  OfficeLogoGlyph,
  QqLogoGlyph,
  SlackLogoGlyph,
  TelegramLogoGlyph,
  WecomLogoGlyph,
  WeixinLogoGlyph,
  WhatsappLogoGlyph,
} from './channel-logos.js';
import { h, imLocale, localizeTemplate, localizeText } from './i18n.js';

export const BOT_SESSIONS_RPC_CHANNEL = '/dsh-im-bot-sessions';
export const BOT_SESSIONS_ENDPOINTS = Object.freeze({ list: 'session.list' });

const CHANNEL_META = Object.freeze({
  weixin: [WeixinLogoGlyph, '#07c160', '微信'],
  feishu: [FeishuLogoGlyph, '#3370ff', '飞书'],
  dingtalk: [DingtalkLogoGlyph, '#1677ff', '钉钉'],
  wecom: [WecomLogoGlyph, '#3370ff', '企业微信'],
  qq: [QqLogoGlyph, '#12b7f5', 'QQ'],
  slack: [SlackLogoGlyph, '#e01e5a', 'Slack'],
  telegram: [TelegramLogoGlyph, '#229ed9', 'Telegram'],
  discord: [DiscordLogoGlyph, '#5865f2', 'Discord'],
  whatsapp: [WhatsappLogoGlyph, '#25d366', 'WhatsApp'],
  imessage: [IMessageLogoGlyph, '#3478f6', 'iMessage'],
  matrix: [MatrixLogoGlyph, '#1a8f6f', 'Matrix'],
  office: [OfficeLogoGlyph, '#f97316', 'AI Office'],
});

const DATE_FORMAT_LOCALE = Object.freeze({ zh: 'zh-CN', en: 'en-US', ru: 'ru-RU' });

function formatTime(value) {
  if (!Number.isFinite(value)) return null;
  try {
    return new Intl.DateTimeFormat(DATE_FORMAT_LOCALE[imLocale()] ?? 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(value));
  } catch {
    return null;
  }
}

function groupKey(group, index) {
  return group?.workspaceId ?? group?.path ?? `ungrouped:${index}`;
}

function SessionLogo({ channel }) {
  const [Glyph, color] = CHANNEL_META[channel] ?? [];
  if (!Glyph) return null;
  return h('span', {
    className: 'dim-botSessionLogo',
    style: { '--dim-bot-session-color': color },
    'aria-hidden': 'true',
  }, h(Glyph, { size: 13 }));
}

function channelLabel(channel) {
  const label = CHANNEL_META[channel]?.[2];
  return label ? localizeText(label) : (channel ?? '');
}

function SessionRow({ session, openSession }) {
  const time = formatTime(session.updatedAt);
  // Archived Sessions never reach this panel — the Host filters them like the
  // DSH sidebar does — so a row is inert only when the client cannot reach the
  // workspace service or the summary carries no id. Inert rows keep the
  // aria-disabled marker and stay outside the click path, mirroring how the
  // DSH context sidebar leaves cards it cannot open untouched.
  const openable = typeof openSession === 'function'
    && typeof session.sessionId === 'string'
    && session.sessionId !== '';
  return h('li', {
    className: openable ? 'dim-botSessionRow dim-botSessionRowOpen' : 'dim-botSessionRow',
    'data-channel': session.channel,
    title: openable ? localizeText('点击打开会话') : undefined,
    'aria-disabled': openable ? undefined : 'true',
    onClick: openable ? () => openSession(session.sessionId) : undefined,
  },
    h(SessionLogo, { channel: session.channel }),
    h('div', { className: 'dim-botSessionCopy' },
      h('strong', { title: session.title ?? undefined },
        session.title || localizeText('未命名会话')),
      h('span', { className: 'dim-botSessionMeta' },
        channelLabel(session.channel),
        time ? h('span', { className: 'dim-botSessionTime' }, time) : null)),
    session.running
      ? h('span', { className: 'dim-botSessionRunning' }, localizeText('运行中'))
      : null);
}

function GroupBlock({ group, openSession }) {
  const title = group.path
    ? (group.title || group.path)
    : localizeText('未归入工作区');
  return h('section', { className: 'dim-botSessionGroup', 'aria-label': title },
    h('header', { className: 'dim-botSessionGroupHead' },
      h('span', { className: 'dim-botSessionGroupIcon', 'aria-hidden': 'true' },
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none' },
          h('path', {
            d: 'M1.75 4.25c0-.55.45-1 1-1h3.2c.27 0 .53.11.72.3l.9.9h5.68c.55 0 1 .45 1 1v6.3c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1v-7.5Z',
            fill: 'currentColor',
            opacity: .18,
          }),
          h('path', {
            d: 'M1.75 5.2h12.5M4.6 3.25l1.55 1.55',
            stroke: 'currentColor',
            'stroke-width': 1.2,
            'stroke-linecap': 'round',
          }))),
      h('div', { className: 'dim-botSessionGroupCopy' },
        h('strong', { title }, title),
        group.path && group.title ? h('code', { title: group.path }, group.path) : null),
      h('span', { className: 'dim-botSessionGroupCount' },
        localizeTemplate('{count} 个会话', { count: group.sessions.length }))),
    h('ul', { className: 'dim-botSessionList' },
      group.sessions.map((session) => h(SessionRow, {
        key: session.sessionId,
        session,
        openSession,
      }))));
}

export function BotSessionsPanel({ rpcCall, openSession }) {
  const [phase, setPhase] = React.useState('loading');
  const [groups, setGroups] = React.useState([]);
  const [error, setError] = React.useState(null);
  const mounted = React.useRef(true);

  const load = React.useCallback(async ({ signal } = {}) => {
    setPhase('loading');
    setError(null);
    try {
      if (typeof rpcCall !== 'function') throw new Error('会话列表暂不可用。');
      const result = await rpcCall(BOT_SESSIONS_ENDPOINTS.list, {}, signal);
      if (signal?.aborted || !mounted.current) return;
      // The Host answers with a stable code, not a sentence: the reader's
      // language belongs to this side of the RPC.
      if (result?.ok === false) throw new Error('无法读取会话列表，请稍后重试。');
      const value = result?.ok === true ? result.value : result;
      setGroups(Array.isArray(value?.groups) ? value.groups : []);
      setPhase('ready');
    } catch (caught) {
      if (signal?.aborted || caught?.name === 'AbortError' || !mounted.current) return;
      setError(caught?.message || '无法读取会话列表，请稍后重试。');
      setPhase('error');
    }
  }, [rpcCall]);

  React.useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load({ signal: controller.signal });
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load]);

  return h('section', { className: 'dim-botSessionsPage', 'aria-label': '会话列表' },
    h('div', { className: 'dim-botSessionsHeading' },
      h('p', null, '机器人创建的会话按工作区分组，最近活动的排在前面。'),
      h('button', {
        type: 'button',
        className: 'dim-deliveryButton',
        onClick: () => void load(),
        disabled: phase === 'loading',
      }, phase === 'loading' ? '正在读取…' : '刷新')),
    phase === 'error'
      ? h('div', { className: 'dim-botSessionsState', role: 'alert' },
          h('p', null, error),
          h('button', {
            type: 'button',
            className: 'dim-deliveryButton',
            onClick: () => void load(),
          }, '重新读取'))
      : phase === 'loading'
        ? h('div', { className: 'dim-botSessionsState', 'aria-busy': 'true' }, '正在读取会话…')
        : groups.length === 0
          ? h('div', { className: 'dim-botSessionsState dim-botSessionsEmpty' },
              h('strong', null, '还没有机器人创建的会话'),
              h('p', null, '在 IM 里给机器人发一条消息，会话就会出现在这里。'))
          : h('div', { className: 'dim-botSessionGroups' },
              groups.map((group, index) => h(GroupBlock, {
                key: groupKey(group, index),
                group,
                openSession,
              }))));
}
