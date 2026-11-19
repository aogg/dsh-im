/**
 * Feishu interactive-card builders for the dsh-im menu / session-list /
 * workspace-list UX. All builders return the JSON string the
 * `im.message.create` API expects as `content` for `msg_type: interactive`
 * (card schema 2.0; callback buttons live inside a column_set/column layout).
 *
 * The session list lays each row out as a `column_set` (fixed-width ⭐
 * watch-toggle column + weighted session-button column), which is how V2
 * expresses a row of buttons.
 *
 * Buttons carry a small `{ action }` value object that `card.action.trigger`
 * events echo back (when the app subscribes that event); every numbered
 * button also has a numeric label so the number-reply fallback stays usable
 * without button callbacks.
 */

import { t } from '../shared/i18n.mjs';
import {
  ASSISTANT_OPTION_ACTION_PREFIX,
  ASSISTANT_OPTION_MAX_OPTIONS,
  ASSISTANT_OPTION_PICK_ACTION,
} from '../shared/assistant-options.mjs';
import {
  WORKSPACE_SWITCH_OPTION_ACTION_PREFIX,
  WORKSPACE_SWITCH_OPTION_MAX_OPTIONS,
} from '../shared/workspace-switch-options.mjs';
import { imPlanningStatusRows } from '../shared/im-status.mjs';
import { sessionRuntimeState } from '../shared/session-runtime-state.mjs';
import { SESSION_CHANNEL_LABELS } from '../shared/session-channel-labels.mjs';
import { workspaceLabels } from '../shared/workspace-labels.mjs';
import { chunkMarkdownParts } from '../shared/markdown-chunks.mjs';
import { normalizeFeishuStepCardPanels } from './step-push-mode.mjs';

export const MENU_PAGE_SIZE = 10;
export const MODEL_PAGE_SIZE = 20;
/**
 * 助手中心「运行中会话」区块的行数上限：菜单卡最多 10 行，完整列表卡同样每页
 * 10 条。实时区块每 5 秒可能整卡重写一次，短区块也避免把菜单卡的元素总量推高。
 */
export const RUNNING_SESSION_ROWS = 10;
const MODEL_CARD_TEXT_LIMIT = 200;

/**
 * 飞书 select_static / multi_select_static 单个下拉的选项数量上限。
 * 官方文档页为 JS 渲染，抓不到精确数字；仓库惯例以线上实测校准（参照
 * 卡片 Markdown 表格数上限=5 的注释写法）：30 为已验证安全值 —— 5.8.0 起
 * 预设/模型下拉 `slice(0, 30)` 已在线上跑通。后续真机遇到 >30 选项触发
 * 230099 时再校准此常量，不要在此静默放行更大的值。
 */
export const FEISHU_SELECT_MAX_OPTIONS = 30;

/**
 * 助手中心菜单下拉的「更多」哨兵值：源数据超出 FEISHU_SELECT_MAX_OPTIONS
 * 时，下拉末尾追加一个「▼ 更多…」项，回调侧把它映射为已有的列表卡动作
 * （sessions / workspaces / presets / models），不新增卡片动作语义。
 */
export const MENU_MORE_SENTINELS = {
  sessions: '__more_sessions__',
  workspaces: '__more_workspaces__',
  presets: '__more_presets__',
  models: '__more_models__',
};

/** 预设下拉中「跟随默认」(null) 的哨兵值，供 initial_index 命中与回调识别。 */
export const PRESET_FOLLOW_DEFAULT_SENTINEL = '__preset_follow_default__';
export const REASONING_DEFAULT_SENTINEL = '__reasoning_default__';

function plainText(content) {
  return { tag: 'plain_text', content: String(content) };
}

function markdown(content) {
  return { tag: 'lark_md', content: String(content) };
}

/**
 * Feishu button `type` values (the only styles a card may ask for). Anything
 * else degrades to `default` instead of shipping an arbitrary string to Feishu.
 */
const BUTTON_TYPES = Object.freeze(['default', 'primary', 'danger']);

function buttonType(value) {
  return typeof value === 'string' && BUTTON_TYPES.includes(value) ? value : 'default';
}

/** Full-width button wrapped in a column_set. `type` is the Feishu button style. */
function button(content, actionValue, type = 'default') {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [{
        tag: 'button',
        text: plainText(content),
        type: buttonType(type),
        width: 'fill',
        behaviors: [{ type: 'callback', value: { action: actionValue } }],
      }],
    }],
  };
}

/** The raw button element (without the full-width column_set wrapper). */
function buttonElement(content, actionValue) {
  return {
    tag: 'button',
    text: plainText(content),
    type: 'default',
    width: 'fill',
    behaviors: [{ type: 'callback', value: { action: actionValue } }],
  };
}

/**
 * Two buttons side by side in a `column_set`.
 * `leftContent` / `leftAction` and `rightContent` / `rightAction` define
 * each button's label and callback action value.
 */
function buttonPair(leftContent, leftAction, rightContent, rightAction) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [buttonElement(leftContent, leftAction)] },
      { tag: 'column', width: 'weighted', weight: 1, elements: [buttonElement(rightContent, rightAction)] },
    ],
  };
}

/**
 * Feishu schema 2.0 single-select (`select_static`) does NOT support a
 * `selected` field on options (that triggers 230099 parse json err). The
 * supported way to show a default value is `initial_index` (1-based option
 * order; 0 = show none). Build it from the option array + current value.
 */
function initialIndex(options, currentValue) {
  const idx = options.findIndex((o) => o.value === currentValue);
  return idx >= 0 ? idx + 1 : 0;
}

/**
 * 把一批候选裁剪进飞书 select 的选项上限内。`reservedBefore` 是选项里固定
 * 占位的非数据项数量（如预设下拉的「跟随默认」）。仍有数据被隐藏时，给
 * 「更多」哨兵预留最后一个槽位，并返回被隐藏的数量供哨兵文案展示。
 */
function selectWindow(items, reservedBefore = 0) {
  const capacity = Math.max(1, FEISHU_SELECT_MAX_OPTIONS - reservedBefore);
  const hasMore = items.length > capacity;
  const windowSize = hasMore ? capacity - 1 : capacity;
  return {
    options: items.slice(0, windowSize),
    hidden: hasMore ? items.length - windowSize : 0,
  };
}

/**
 * 模型下拉的窗口：把「当前（记忆）模型」所在位置放进窗口，但保持目录原序与
 * 绝对序号不变。`selectWindow` 的默认窗口始终从第 1 项开始，当前模型在窗口外
 * 时收起态只能显示占位文案；这里改成以当前模型为中心平移窗口（与模型列表卡
 * 的居中口径一致），序号仍是 /models 里的序号。
 */
function selectModelWindow(items, currentId) {
  const capacity = FEISHU_SELECT_MAX_OPTIONS;
  const total = items.length;
  const hasMore = total > capacity;
  const windowSize = hasMore ? capacity - 1 : capacity;
  if (windowSize <= 0 || total <= windowSize) {
    return { options: items, hidden: 0 };
  }
  const anchor = typeof currentId === 'string'
    ? items.findIndex((item) => item.id === currentId)
    : -1;
  let start = 0;
  if (anchor >= windowSize) {
    start = Math.min(Math.max(0, anchor - Math.floor(windowSize / 2)), total - windowSize);
  }
  return { options: items.slice(start, start + windowSize), hidden: total - windowSize };
}

/** 「更多」哨兵选项：点击后由 bridge 转成对应列表卡动作，value 见 MENU_MORE_SENTINELS。 */
function moreOption(sentinel, hidden) {
  return {
    text: { tag: 'plain_text', content: t('▼ 更多…（共 {count} 项）', { count: hidden }) },
    value: sentinel,
  };
}

function cleanTitle(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function safeTitle(value) {
  return cleanTitle(value) || t('暂无标题');
}

function cardWith(headerText, elements) {
  return JSON.stringify({
    schema: '2.0',
    header: { title: plainText(headerText), template: 'blue' },
    body: { elements },
  });
}

// ── Shared helper: a "back to menu" button ────────────────────────────────

function backButton() {
  return button(t('🔙 返回菜单'), 'back_to_menu');
}

// ── Running-session block (cross-bot) ─────────────────────────────────────

/**
 * 机器人标识：优先机器人别名，取不到时回退到渠道名（「飞书」等）。渠道名经
 * t() 处理，和菜单其它文案同一语言；未知渠道直接显示原始 id，不编造名称。
 */
function runningBotLabel(session) {
  const name = cleanTitle(session?.botName);
  if (name) return name;
  const channel = cleanTitle(session?.channel);
  if (!channel) return t('未知机器人');
  return t(SESSION_CHANNEL_LABELS[channel]?.[0] ?? channel);
}

/** 工作区名：优先名称，其次路径最后一段（Windows/Unix 分隔符都认）。 */
function runningWorkspaceLabel(session) {
  const title = cleanTitle(session?.workspaceTitle);
  if (title) return title;
  const path = cleanTitle(session?.workspacePath);
  const segments = path ? path.split(/[\\/]+/u).filter(Boolean) : [];
  return segments.length > 0 ? segments[segments.length - 1] : t('未归入工作区');
}

/**
 * 行内运行态标签：三态判定走共享 helper（提问中 / 运行中 / 异常·疑似超时）。
 * updatedAt 缺失时 helper 降级为原二态行为，老数据源不会误报异常。
 */
function runningStateLabel(session) {
  const state = sessionRuntimeState(session);
  if (state === 'asking') return t('提问中');
  if (state === 'stale') return t('⚠️ 异常·疑似超时');
  return t('运行中');
}

/** 运行态图标：提问 ❓ / 正常 🟢 / 异常 ⚠️，与状态标签同一 helper 口径。 */
function runningStateIcon(session) {
  const state = sessionRuntimeState(session);
  if (state === 'asking') return '❓';
  if (state === 'stale') return '⚠️';
  return '🟢';
}

/**
 * 一行运行中会话：机器人 · 工作区 · 标题 · 状态。本机器人创建的会话用
 * ❓/🟢/⚠️ 按真实运行态提示可切换；其他机器人的会话加 🔒 只读标记，点击只
 * 解释归属、不执行绑定。
 */
function runningRowLabel(session) {
  const icon = session?.mine === true ? runningStateIcon(session) : '🔒';
  return `${icon} ${[
    runningBotLabel(session),
    runningWorkspaceLabel(session),
    safeTitle(session?.title),
    runningStateLabel(session),
  ].join('｜')}`;
}

/**
 * 本机器人的会话复用 `use:<id>`（等同于会话列表里点会话，最终走 #bindSession）；
 * 其他机器人的会话发只读动作，由 bridge 回复明确的归属提示。
 */
function runningRowAction(session) {
  return session?.mine === true
    ? `use:${session.sessionId}`
    : `running_foreign:${runningBotLabel(session)}`;
}

function runningRowButtons(sessions) {
  return sessions.map((session) => button(runningRowLabel(session), runningRowAction(session)));
}

function runningSessionRows(overview) {
  const sessions = Array.isArray(overview?.sessions) ? overview.sessions : [];
  return sessions.filter((session) => typeof session?.sessionId === 'string' && session.sessionId !== '');
}

/**
 * 菜单卡里的实时区块。`overview` 为 undefined 表示调用方没有接数据源
 * （旧调用 / 未注入 provider），整块不渲染；`unavailable` 表示本次取数失败，
 * 显示一行降级提示而不影响菜单卡其它部分。
 * 改版（5.8.9）：外层不再逐会话列按钮行（最多 10 行的旧形态移除），只保留
 * 标题行「⏱ 运行中会话（N）」+ 一个总入口按钮打开独立列表卡 runningSessionsCard；
 * 无运行中会话时空态一行、不渲染总入口按钮。逐会话切换/翻页/跨机器人提示
 * 全部收敛在列表卡内，菜单卡保持短小。
 */
function runningSessionsSection(overview) {
  if (overview === undefined) return [];
  const sessions = runningSessionRows(overview);
  const unavailable = overview === null || overview?.unavailable === true;
  const elements = [];
  if (unavailable) {
    elements.push({ tag: 'div', text: markdown(t('**⏱ 运行中会话**')) });
    elements.push({ tag: 'div', text: markdown(t('暂时读不到运行中会话')) });
    elements.push(button(t('🔄 刷新'), 'running_refresh'));
    return elements;
  }
  elements.push({
    tag: 'div',
    text: markdown(t('**⏱ 运行中会话**（{count}）', { count: sessions.length })),
  });
  if (sessions.length === 0) {
    elements.push({ tag: 'div', text: markdown(t('暂无运行中的会话')) });
  } else {
    elements.push(button(
      t('查看全部（共 {count} 个）', { count: sessions.length }),
      'running',
    ));
  }
  elements.push(button(t('🔄 刷新'), 'running_refresh'));
  return elements;
}

/**
 * 其它插件注入的助手中心选项（`ctx.dshIm.registerAssistantOptionProvider`）。
 *
 * 两种形态：`kind: 'button'` 直接渲染成一行按钮（动作
 * `assistant_opt:<providerId>:<optionKey>`）；`kind: 'select'` 合并成一个下拉
 * （动作 `assistant_pick`，值同为 `<providerId>:<optionKey>`），因为卡片元素总量
 * 随选项数线性增长，超过上限的选项一律丢弃（provider 侧已按同一上限截断）。
 * 没有选项时返回空数组，调用方整块不渲染 —— 卡片与扩展前逐字节一致。
 */
function assistantOptionElements(options) {
  const items = Array.isArray(options) ? options.slice(0, ASSISTANT_OPTION_MAX_OPTIONS) : [];
  if (items.length === 0) return [];
  const elements = [];
  for (const item of items) {
    if (item?.kind !== 'button') continue;
    elements.push(button(item.label, `${ASSISTANT_OPTION_ACTION_PREFIX}:${item.providerId}:${item.key}`));
  }
  const selectable = items.filter((item) => item?.kind === 'select');
  if (selectable.length > 0) {
    elements.push({
      tag: 'select_static',
      name: 'assistant_pick',
      placeholder: { tag: 'plain_text', content: t('插件功能') },
      initial_index: 0,
      options: selectable.map((item) => ({
        text: {
          tag: 'plain_text',
          content: item.description ? `${item.label}（${item.description}）` : item.label,
        },
        value: `${item.providerId}:${item.key}`,
      })),
      behaviors: [{ type: 'callback', value: { action: ASSISTANT_OPTION_PICK_ACTION } }],
    });
  }
  return elements;
}

/**
 * 其它插件注入的工作区切换选项（`ctx.dshIm.registerWorkspaceSwitchProvider`）。
 *
 * 形态只有一种：`kind: 'button'` 渲染成一行按钮（动作
 * `workspace_switch_opt:<providerId>:<optionKey>`）。卡片元素总量随选项数线性
 * 增长，超过上限的选项一律丢弃（provider 侧已按同一上限截断）。没有选项时返回
 * 空数组，调用方整块不渲染 —— 工作区列表卡与扩展前逐字节一致。
 * `style` 落到飞书按钮的 `type`（只认 `default`/`primary`/`danger`，其它值按
 * `default` 渲染，见 buttonType）。
 */
function workspaceSwitchOptionElements(options) {
  const items = Array.isArray(options) ? options.slice(0, WORKSPACE_SWITCH_OPTION_MAX_OPTIONS) : [];
  const elements = [];
  for (const item of items) {
    if (item?.kind !== 'button') continue;
    elements.push(button(
      item.label,
      `${WORKSPACE_SWITCH_OPTION_ACTION_PREFIX}:${item.providerId}:${item.key}`,
      item.style,
    ));
  }
  return elements;
}

// ── Main menu card ────────────────────────────────────────────────────────

/**
 * The hub menu card — a single entry point covering every command, organized
 * by operating flow:
 *   1. 会话 · 工作区（高频率）→ 会话下拉 · 工作区下拉 · 新会话 · 全部会话
 *   2. 任务控制 → 停止 · 压缩 · 补充指令下拉
 *   3. 配置 → 预设下拉 · 模型下拉 · 归档切换
 *   4. 系统 → 状态 · 帮助
 * `ctx` bundle:
 *   - workspaces: string[]          (工作区下拉选项)
 *   - workspaceTitles: object      (可选，按绝对路径索引的工作区名称)
 *   - currentWorkspace: string|null (当前工作区,下拉高亮)
 *   - workspaceSwitchAllowed: boolean (false 时隐藏工作区下拉与工作区列表入口)
 *   - currentSession: {id,title}|null (当前绑定会话,续写目标)
 *   - sessions: {id,title}[]        (最近会话,供会话下拉切换)
 *   - archiveVisible: boolean       (归档显隐开关当前值)
 *   - presetCatalog: object|null    (预设目录, {items,defaultId,_currentId})
 *   - modelCatalog: object|null     (模型目录, {groups,current})
 *   - newSessionAction: {id,status,message?}|null (新会话按钮的执行状态)
 *   - runningSessions: {sessions:Array, unavailable?:boolean}|undefined
 *                                   (跨机器人运行中会话；undefined 表示未接数据源，
 *                                    整块不渲染，取数失败用 unavailable 降级)
 *   - assistantOptions: object[]|undefined
 *                                   (其它插件注入的助手中心选项；undefined/空数组
 *                                    时整块不渲染，卡片与此前逐字节一致)
 * Number fallback: 1=续写 2=新会话 3=会话列表 4=状态
 * 5=补全权限 6=帮助.
 */
export function menuCard(ctx) {
  const {
    workspaces = [],
    workspaceTitles = {},
    currentWorkspace = null,
    workspaceSwitchAllowed = true,
    currentSession = null,
    sessions = [],
    archiveVisible = false,
    presetCatalog = null,
    modelCatalog = null,
    newSessionAction = null,
    runningSessions = undefined,
    assistantOptions = undefined,
  } = ctx || {};

  // currentSession 提供 id/title；为兼容旧调用，也接受 currentSessionTitle
  const currentSessionId = currentSession?.id ?? null;
  const currentSessionTitle = currentSession?.title ?? ctx?.currentSessionTitle ?? null;

  // 防御性置顶：生产路径 #sendMenuCard 已把当前会话置顶；这里再兜底一次，
  // 避免调用方未置顶时当前会话被窗口裁掉、initial_index 落空显示占位文本。
  const rawSessions = Array.isArray(sessions) ? sessions : [];
  const currentPinned = currentSessionId != null && rawSessions[0]?.id === currentSessionId;
  const allSessions = !currentPinned && currentSessionId != null && rawSessions.some((s) => s.id === currentSessionId)
    ? [rawSessions.find((s) => s.id === currentSessionId), ...rawSessions.filter((s) => s.id !== currentSessionId)]
    : rawSessions;
  const hasSessions = allSessions.length > 0;
  // 未绑定工作区的机器人不出现工作区下拉，也不出现工作区列表兜底按钮。
  const hasWorkspaces = workspaceSwitchAllowed !== false
    && Array.isArray(workspaces) && workspaces.length > 0;
  const elements = [];

  let newSessionLabel = t('🆕 新会话');
  if (newSessionAction?.status === 'processing') {
    newSessionLabel = t('正在开启…');
    elements.push({ tag: 'div', text: plainText(t('正在开启新会话…')) });
  } else if (newSessionAction?.status === 'success') {
    newSessionLabel = t('已执行：新会话');
    elements.push({ tag: 'div', text: plainText(t('已执行：新会话。发送消息即可开始。')) });
  } else if (newSessionAction?.status === 'failed') {
    elements.push({ tag: 'div', text: plainText(t('新会话操作失败：{message}', {
      message: newSessionAction.message || t('卡片操作失败，请稍后重试。'),
    })) });
  }

  // ── 设置区 ──────────────────────────────────────────────────
  elements.push({ tag: 'div', text: markdown(t('**设置**')) });

  // ── 四个下拉菜单 2×2 网格 ────────────────────────────────────

  // 第 1 行：会话 + 工作区
  let sessionDropdown = null;
  if (hasSessions) {
    const { options: windowSessions, hidden: hiddenSessions } = selectWindow(allSessions);
    const sessionPickOptions = windowSessions.map((s) => ({
      text: { tag: 'plain_text', content: `${s.id === currentSessionId ? '✓ ' : ''}${safeTitle(s.title)}` },
      value: s.id,
    }));
    // 当前会话已置顶，这里只补「更多」哨兵：点击打开完整会话列表卡。
    if (hiddenSessions > 0) {
      sessionPickOptions.push(moreOption(MENU_MORE_SENTINELS.sessions, hiddenSessions));
    }
    sessionDropdown = {
      tag: 'select_static',
      name: 'session_pick',
      placeholder: {
        tag: 'plain_text',
        content: currentSessionId ? t('切换会话') : t('选择会话（当前未绑定）'),
      },
      initial_index: initialIndex(sessionPickOptions, currentSessionId),
      options: sessionPickOptions,
      behaviors: [{ type: 'callback', value: { action: 'session_pick' } }],
    };
  }

  let workspaceDropdown = null;
  if (hasWorkspaces) {
    // 与会话下拉同理：当前工作区若不在窗口内，initial_index 命中不了，
    // 下拉只会显示占位文本。把当前工作区置顶，其余保持 snapshot 顺序。
    const pinnedWorkspaces = currentWorkspace
      && workspaces.includes(currentWorkspace)
      && workspaces[0] !== currentWorkspace
      ? [currentWorkspace, ...workspaces.filter((path) => path !== currentWorkspace)]
      : workspaces;
    const labels = workspaceLabels(pinnedWorkspaces, workspaceTitles);
    const { options: windowWorkspaces, hidden: hiddenWorkspaces } = selectWindow(pinnedWorkspaces);
    const wsOptions = windowWorkspaces.map((path, index) => ({
      text: { tag: 'plain_text', content: `${path === currentWorkspace ? '✓ ' : ''}${labels[index].numbered ? `${index + 1}. ` : ''}${labels[index].label}` },
      value: path,
    }));
    if (hiddenWorkspaces > 0) {
      wsOptions.push(moreOption(MENU_MORE_SENTINELS.workspaces, hiddenWorkspaces));
    }
    workspaceDropdown = {
      tag: 'select_static',
      name: 'workspace_pick',
      placeholder: { tag: 'plain_text', content: t('切换工作区') },
      initial_index: initialIndex(wsOptions, currentWorkspace),
      options: wsOptions,
      behaviors: [{ type: 'callback', value: { action: 'workspace_pick' } }],
    };
  }

  // 第 2 行：预设 + 模型
  const presetItems = Array.isArray(presetCatalog?.items) ? presetCatalog.items : [];
  const curPresetId = presetCatalog?._currentId ?? null;
  const presetFollowDefault = curPresetId === null;
  let presetDropdown = null;
  if (presetItems.length >= 1) {
    // 「跟随默认」固定占 1 个选项位，给 selectWindow 预留出来。
    const { options: windowPresets, hidden: hiddenPresets } = selectWindow(presetItems, 1);
    const setPresetOptions = windowPresets.map((item) => ({
      text: { tag: 'plain_text', content: `${item.id === curPresetId ? '✓ ' : ''}${item.label}` },
      value: item.id,
    }));
    const presetSelected = presetFollowDefault ? PRESET_FOLLOW_DEFAULT_SENTINEL : curPresetId;
    setPresetOptions.unshift({
      text: { tag: 'plain_text', content: `${presetFollowDefault ? '✓ ' : ''}${t('跟随默认')}` },
      value: PRESET_FOLLOW_DEFAULT_SENTINEL,
    });
    if (hiddenPresets > 0) {
      setPresetOptions.push(moreOption(MENU_MORE_SENTINELS.presets, hiddenPresets));
    }
    presetDropdown = {
      tag: 'select_static',
      name: 'preset_pick',
      placeholder: { tag: 'plain_text', content: t('切换预设') },
      initial_index: initialIndex(setPresetOptions, presetSelected),
      options: setPresetOptions,
      behaviors: [{ type: 'callback', value: { action: 'preset_pick' } }],
    };
  }

  const groups = Array.isArray(modelCatalog?.groups) ? modelCatalog.groups : [];
  const curModel = modelCatalog?.current;
  const curModelId = curModel ? `${curModel.provider}/${curModel.model}` : null;
  // 顺序与序号完全来自 modelCatalogEntries（= /models 的打印顺序）：下拉里
  // 第 N 项就是 /models 里的第 N 个模型，`/model N` 也切到同一个。
  const flat = modelCatalogEntries({ groups }).map((entry, index) => ({
    id: entry.id,
    number: index + 1,
    name: `${entry.group.name} - ${entry.model.name}`,
    reasoning: entry.model.reasoning,
  }));
  let modelDropdown = null;
  let reasoningDropdown = null;
  if (flat.length > 1) {
    // 飞书 select 有选项上限：窗口按当前（记忆）模型所在位置平移，绝不打乱
    // 顺序——一旦把当前模型置顶，下拉的第 N 项就与 /models 的第 N 个不再是同一
    // 个模型，用户按 /models 的序号切换就会切错。隐藏项仍由尾部「更多」哨兵
    // 打开完整模型列表卡。
    const { options: windowModels, hidden: hiddenModels } = selectModelWindow(flat, curModelId);
    const setModelOptions = windowModels.map((opt) => ({
      text: {
        tag: 'plain_text',
        content: `${opt.number}. ${opt.id === curModelId ? '✓ ' : ''}${opt.name}`,
      },
      value: opt.id,
    }));
    if (hiddenModels > 0) {
      setModelOptions.push(moreOption(MENU_MORE_SENTINELS.models, hiddenModels));
    }
    modelDropdown = {
      tag: 'select_static',
      name: 'model_pick',
      placeholder: { tag: 'plain_text', content: t('切换模型') },
      initial_index: initialIndex(setModelOptions, curModelId),
      options: setModelOptions,
      behaviors: [{ type: 'callback', value: { action: 'model_pick' } }],
    };
  }
  const selectedModel = flat.find((opt) => opt.id === curModelId);
  const efforts = Array.isArray(selectedModel?.reasoning?.efforts)
    ? selectedModel.reasoning.efforts.filter((effort) => typeof effort?.id === 'string' && effort.id)
    : [];
  if (efforts.length > 0) {
    const currentEffort = curModel?.reasoningEffort ?? selectedModel.reasoning.defaultEffort;
    const effortOptions = [
      { id: REASONING_DEFAULT_SENTINEL, name: t('默认等级') },
      ...efforts.map((effort) => ({ id: effort.id, name: effort.name || effort.id })),
    ].map((effort) => ({
      text: { tag: 'plain_text', content: `${effort.id === (currentEffort ?? REASONING_DEFAULT_SENTINEL) ? '✓ ' : ''}${effort.name}` },
      value: effort.id,
    }));
    reasoningDropdown = {
      tag: 'select_static',
      name: 'reasoning_pick',
      placeholder: { tag: 'plain_text', content: t('切换推理等级') },
      initial_index: initialIndex(effortOptions, currentEffort ?? REASONING_DEFAULT_SENTINEL),
      options: effortOptions,
      behaviors: [{ type: 'callback', value: { action: 'reasoning_pick' } }],
    };
  }

  // 渲染 2×2 网格：图标 + 下拉并列
  // 每一行用 4 列 column_set：图标 | 下拉 | 图标 | 下拉
  function iconCol(icon) {
    return { tag: 'column', width: 'weighted', weight: 0.1, vertical_align: 'center', elements: [{ tag: 'div', text: { tag: 'plain_text', content: icon } }] };
  }
  function dropdownCol(el) {
    return { tag: 'column', width: 'weighted', weight: 1, elements: [el] };
  }

  const row1 = [];
  if (sessionDropdown) row1.push(sessionDropdown);
  if (workspaceDropdown) row1.push(workspaceDropdown);
  if (row1.length === 2) {
    elements.push({
      tag: 'column_set', flex_mode: 'none',
      columns: [iconCol('💬'), dropdownCol(row1[0]), iconCol('📂'), dropdownCol(row1[1])],
    });
  } else if (row1[0]) {
    elements.push(row1[0]);
  }
  if (!hasSessions) {
    elements.push({ tag: 'div', text: markdown(t('当前工作区暂无可用会话。')) });
  }

  const row2 = [];
  const presetBtn = button(t('🤖 切换预设'), 'presets');
  const modelBtn = button(t('🧠 切换模型'), 'models');
  if (presetDropdown) row2.push(presetDropdown); else row2.push(presetBtn);
  if (modelDropdown) row2.push(modelDropdown); else row2.push(modelBtn);
  elements.push({
    tag: 'column_set', flex_mode: 'none',
    columns: [iconCol('🤖'), dropdownCol(row2[0]), iconCol('🧠'), dropdownCol(row2[1])],
  });
  if (reasoningDropdown) {
    elements.push({
      tag: 'column_set', flex_mode: 'none',
      columns: [iconCol('🧠'), dropdownCol(reasoningDropdown)],
    });
  }

  // 新会话 + 全部会话按钮
  const sessionButtons = buttonPair(newSessionLabel, 'new', t('📋 会话/关注'), 'sessions');
  const newSessionButton = sessionButtons.columns[0].elements[0];
  if (newSessionAction?.id) {
    newSessionButton.behaviors[0].value.newSessionActionId = newSessionAction.id;
  }
  if (newSessionAction?.status === 'processing' || newSessionAction?.status === 'success') {
    newSessionButton.disabled = true;
  }
  elements.push(sessionButtons);
  if (!hasSessions && !hasWorkspaces && workspaceSwitchAllowed !== false) {
    elements.push(button(t('🗂 工作区列表'), 'workspaces'));
  }
  // Same assistant-center gate as the workspace dropdown and the workspace
  // list entry: without a notification binding there is no create entry either.
  if (workspaceSwitchAllowed !== false) {
    elements.push(button(t('🆕 新建工作区'), '/wsnew'));
  }
  elements.push({ tag: 'hr' });

  // ── 运行中会话（跨机器人的实时区块）──────────────────────
  const runningElements = runningSessionsSection(runningSessions);
  if (runningElements.length > 0) {
    elements.push(...runningElements);
    elements.push({ tag: 'hr' });
  }

  // ── 任务控制（对运行中任务的操作）────────────────────────
  elements.push({ tag: 'div', text: markdown(t('**任务控制**')) });
  elements.push(buttonPair(t('⏹ 停止'), 'stop', t('📐 压缩'), 'compact'));
  elements.push(button(t('🧹 清空上下文'), 'clear'));
  elements.push({ tag: 'hr' });

  // ── 补充指令 + 归档切换（并列）────────────────────────────
  elements.push({
    tag: 'column_set', flex_mode: 'none',
    columns: [
      {
        tag: 'column', width: 'weighted', weight: 1,
        elements: [
          { tag: 'div', text: markdown(t('**补充指令**')) },
          {
            tag: 'select_static',
            name: 'steer_pick',
            placeholder: { tag: 'plain_text', content: t('选择补充指令') },
            initial_index: 0,
            options: [
              ...QUICK_STEER_OPTIONS.map((source) => ({
                text: { tag: 'plain_text', content: t(source) },
                value: t(source),
              })),
              { text: { tag: 'plain_text', content: t('✏️ 更多 / 自定义…') }, value: 'custom' },
            ],
            behaviors: [{ type: 'callback', value: { action: 'steer_pick' } }],
          },
        ],
      },
      {
        tag: 'column', width: 'weighted', weight: 1,
        elements: [
          { tag: 'div', text: markdown(t('🗄 归档：{state}', {
            state: archiveVisible ? t('已显示') : t('已隐藏'),
          })) },
          button(t('切换归档显示'), 'archive_toggle'),
        ],
      },
    ],
  });
  elements.push({ tag: 'hr' });

  // ── 插件注入选项（其它插件经 ctx.dshIm 加法式扩展）─────────────
  const injected = assistantOptionElements(assistantOptions);
  if (injected.length > 0) {
    elements.push({ tag: 'div', text: markdown(t('**🧩 插件选项**')) });
    elements.push(...injected);
    elements.push({ tag: 'hr' });
  }

  // ── 底部操作（系统功能）────────────────────────────────────
  elements.push(buttonPair(t('📊 状态'), 'status', t('📖 帮助'), 'help'));

  // 命令与数字兜底说明
  elements.push({ tag: 'div', text: markdown(t(
    '**数字兜底**\n**1**工作区列表 · **2**新会话 · **3**会话列表 · **4**状态\n**5**🔧补全权限 · **6**帮助',
  )) });
  return cardWith(t('🤖 助手中心'), elements);
}

// ── Preset management card ────────────────────────────────────────────────

/**
 * Preset selection card with a dropdown of available presets.
 * The catalog comes from `harness.agentPresetSettings()`. Presets paginate by
 * MODEL_PAGE_SIZE per page (like the model card) so a large catalog cannot
 * blow past the Feishu select option limit (230099) on this card either.
 */
export function presetCard(catalog, { page = 0 } = {}) {
  const { items, defaultId } = catalog;
  const current = catalog._currentId; // injected by the caller
  const currentItem = items.find((i) => i.id === current);
  const defaultItem = items.find((i) => i.id === defaultId);

  const currentText = current === null
    ? t('跟随 Host 默认{default}', { default: defaultItem ? `（${defaultItem.label}）` : '' })
    : currentItem
      ? `${currentItem.label}（${currentItem.id}）`
      : t('{id}（已不可用）', { id: current });

  const pages = Math.max(1, Math.ceil(items.length / MODEL_PAGE_SIZE));
  const selectedPage = Number.isSafeInteger(page) && page >= 0 ? Math.min(page, pages - 1) : 0;
  const pageStart = selectedPage * MODEL_PAGE_SIZE;
  const visibleItems = items.slice(pageStart, pageStart + MODEL_PAGE_SIZE);
  // 当前选中项不在本页时补一行提示，翻页后当前预设依旧可见。
  const currentOffPage = current !== null && !visibleItems.some((item) => item.id === current);

  const elements = [
    { tag: 'div', text: markdown(t('**当前**：{value}', { value: currentText })) },
    { tag: 'div', text: markdown(t('**Host 默认**：{value}', {
      value: defaultItem ? `${defaultItem.label}（${defaultItem.id}）` : t('未设置'),
    })) },
    { tag: 'hr' },
  ];

  if (items.length >= 1) {
    if (pages > 1) {
      elements.push({ tag: 'div', text: markdown(t('第 {page}/{pages} 页 · 共 {total} 个预设', {
        page: selectedPage + 1, pages, total: items.length,
      })) });
    }
    if (currentOffPage) {
      elements.push({ tag: 'div', text: markdown(t('当前预设：{preset}', {
        preset: currentItem ? `${currentItem.label}（${currentItem.id}）` : current,
      })) });
    }
    const presetCardOptions = visibleItems.map((item) => ({
      text: { tag: 'plain_text', content: `${item.label}（${item.id}）${item.id === current ? ' ✓' : ''}` },
      value: item.id,
    }));
    elements.push(
      {
        tag: 'select_static',
        name: 'preset_pick',
        placeholder: { tag: 'plain_text', content: t('选择预设') },
        initial_index: current === null ? 0 : initialIndex(presetCardOptions, current),
        options: presetCardOptions,
        behaviors: [{ type: 'callback', value: { action: 'preset_pick' } }],
      },
      { tag: 'hr' },
      buttonPair(t('🔄 跟随默认'), 'preset_default', t('🔙 返回菜单'), 'back_to_menu'),
    );
    if (pages > 1) {
      elements.push(buttonPair(
        selectedPage > 0 ? t('◀ 上一页') : t('第一页'),
        selectedPage > 0 ? `presets:${selectedPage - 1}` : 'presets:0',
        selectedPage + 1 < pages ? t('下一页 ▶') : t('最后一页'),
        selectedPage + 1 < pages ? `presets:${selectedPage + 1}` : `presets:${pages - 1}`,
      ));
    }
  } else {
    elements.push(
      { tag: 'div', text: markdown(t('当前没有可选择的预设。')) },
      backButton(),
    );
  }
  return cardWith(t('🤖 预设列表'), elements);
}

// ── Model management card ─────────────────────────────────────────────────

/**
 * 模型目录的全量扁平列表：数组下标即「窗口起点」语义里的模型序号。
 */
export function modelCatalogEntries(catalog) {
  return (catalog?.groups ?? []).flatMap((group) => (group?.models ?? []).map((model) => ({
    group, model, id: `${group?.id}/${model?.id}`,
  })));
}

/**
 * 解析模型卡的窗口起点（offset = 本窗口第一个模型在全量列表中的序号）。
 * 显式传入非负整数（◀/▶ 翻页按钮携带 offset ± MODEL_PAGE_SIZE，旧卡片上的
 * models:N 在新语义下同样按 offset 解释）时 clamp 到合法范围；未显式给定时
 * 让当前模型尽量落在窗口中部（idx - MODEL_PAGE_SIZE/2），打开模型卡免翻页。
 */
export function resolveModelWindowOffset(catalog, requestedOffset) {
  const entries = modelCatalogEntries(catalog);
  const total = entries.length;
  if (total === 0) return 0;
  // 显式翻页：clamp 到非空窗口（末窗允许不足一页，◀/▶ 才能走完最后几个模型）。
  if (Number.isSafeInteger(requestedOffset) && requestedOffset >= 0) {
    return Math.min(requestedOffset, total - 1);
  }
  const currentId = catalog?.current
    ? `${catalog.current.provider}/${catalog.current.model}`
    : null;
  const index = currentId ? entries.findIndex((entry) => entry.id === currentId) : -1;
  if (index < 0) return 0;
  // 打开定位：当前模型尽量居中，末窗保持整页（与任务公式一致）。
  return Math.min(
    Math.max(index - Math.floor(MODEL_PAGE_SIZE / 2), 0),
    Math.max(0, total - MODEL_PAGE_SIZE),
  );
}

/**
 * Model selection card with a dropdown of available models.
 * The catalog comes from `harness.listModels()` or `session.models()`.
 * Groups are shown as text, then a flat dropdown for selection.
 * `offset` is the ordinal of the first model in the visible window
 * (undefined/null opens a window centered on the current model).
 */
export function modelCard(catalog, { offset } = {}) {
  const { groups, current } = catalog;
  const currentId = current ? `${current.provider}/${current.model}` : null;
  const allModels = modelCatalogEntries(catalog);
  const total = allModels.length;
  const windowStart = resolveModelWindowOffset(catalog, offset);
  const visibleModels = allModels.slice(windowStart, windowStart + MODEL_PAGE_SIZE);
  const lastWindowStart = Math.max(0, Math.floor((total - 1) / MODEL_PAGE_SIZE) * MODEL_PAGE_SIZE);
  const currentOffPage = currentId !== null && !visibleModels.some((entry) => entry.id === currentId);

  const elements = [
    { tag: 'div', text: markdown(t('**当前模型**：{model}', { model: currentId || t('未设置') })) },
    { tag: 'hr' },
  ];

  if (total === 0) {
    elements.push(
      { tag: 'div', text: markdown(t('当前没有可用模型。')) },
      backButton(),
    );
  } else {
    const currentUnavailable = currentId && !allModels.some((entry) => entry.id === currentId);
    elements.push({ tag: 'div', text: markdown(t('第 {from}–{to} / 共 {total} 个模型', {
      from: windowStart + 1,
      to: windowStart + visibleModels.length,
      total,
    })) });
    if (currentUnavailable && catalog.modelOptionsRestricted === true) {
      // 当前模型被机器人的「可选模型列表」排除：只标注状态，不误报成
      // 「模型不可用」——已存在的会话仍按当前模型继续运行。
      elements.push({ tag: 'div', text: markdown(t('当前模型不在可选列表：{model}', { model: currentId })) });
    } else if (currentUnavailable) {
      elements.push({ tag: 'div', text: markdown(t('当前模型不可用：{model}', { model: currentId })) });
    } else if (currentOffPage) {
      // 当前模型不在本窗口时补一行提示，翻页后当前模型依旧可见。
      elements.push({ tag: 'div', text: markdown(t('当前模型不在本页：{model}', { model: currentId })) });
    }
    // Bound the Markdown and the picker together, so a large catalog does not
    // produce an oversized card or silently hide selectable entries. 每行带
    // /models 的绝对序号：菜单下拉、模型卡与 /models 三处序号一致，用户按
    // 看到的序号发 /model <序号> 就能切到同一个模型。
    for (const group of groups) {
      const modelLines = visibleModels.filter((entry) => entry.group === group).map(({ id }) => {
        const number = allModels.findIndex((candidate) => candidate.id === id) + 1;
        return `${number}. ${id}${id === currentId ? ' ✓' : ''}`;
      });
      if (modelLines.length) elements.push(
        { tag: 'div', text: markdown(`**${group.name}**\n${modelLines.join('\n')}`) },
      );
    }

    const allOptions = visibleModels.map(({ group, model, id }) => ({
      value: id,
      text: { tag: 'plain_text', content: `${group.name} - ${model.name}`.slice(0, MODEL_CARD_TEXT_LIMIT) },
    }));
    const currentOption = allModels.find((entry) => entry.id === currentId)?.model;
    const efforts = Array.isArray(currentOption?.reasoning?.efforts)
      ? currentOption.reasoning.efforts.filter((effort) => typeof effort?.id === 'string' && effort.id)
      : [];

    elements.push(
      { tag: 'hr' },
      {
        tag: 'select_static',
        name: 'model_pick',
        placeholder: { tag: 'plain_text', content: t('选择模型') },
        initial_index: currentId === null ? 0 : initialIndex(allOptions, currentId),
        options: allOptions.map((opt) => ({
          text: { tag: 'plain_text', content: `${opt.text.content}${opt.value === currentId ? ' ✓' : ''}` },
          value: opt.value,
        })),
        behaviors: [{ type: 'callback', value: { action: 'model_pick' } }],
      },
    );
    if (efforts.length > 0) {
      const currentEffort = current?.reasoningEffort ?? currentOption.reasoning.defaultEffort;
      const effortOptions = [
        { id: REASONING_DEFAULT_SENTINEL, name: t('默认等级') },
        ...efforts.map((effort) => ({ id: effort.id, name: effort.name || effort.id })),
      ].map((effort) => ({
        text: { tag: 'plain_text', content: `${effort.id === (currentEffort ?? REASONING_DEFAULT_SENTINEL) ? '✓ ' : ''}${effort.name}` },
        value: effort.id,
      }));
      elements.push({
        tag: 'select_static',
        name: 'reasoning_pick',
        placeholder: { tag: 'plain_text', content: t('切换推理等级') },
        initial_index: initialIndex(effortOptions, currentEffort ?? REASONING_DEFAULT_SENTINEL),
        options: effortOptions,
        behaviors: [{ type: 'callback', value: { action: 'reasoning_pick' } }],
      });
    }
    if (windowStart > 0 || windowStart + MODEL_PAGE_SIZE < total) {
      // ◀/▶ 按 ±MODEL_PAGE_SIZE 移动窗口起点；首页/末页占位按钮保持原样式。
      elements.push(buttonPair(
        windowStart > 0 ? t('◀ 上一页') : t('第一页'),
        windowStart > 0 ? `models:${Math.max(0, windowStart - MODEL_PAGE_SIZE)}` : 'models:0',
        windowStart + MODEL_PAGE_SIZE < total ? t('下一页 ▶') : t('最后一页'),
        windowStart + MODEL_PAGE_SIZE < total
          ? `models:${windowStart + MODEL_PAGE_SIZE}`
          : `models:${lastWindowStart}`,
      ));
    }
    elements.push({ tag: 'hr' }, backButton());
  }
  return cardWith(t('🧠 模型列表'), elements);
}

// ── Status card ───────────────────────────────────────────────────────────

/**
 * System status card showing connection, workspace, preset, model and session
 * count. `info` is an object with keys:
 *   - connected: boolean
 *   - workspace: string | null
 *   - preset: string | null
 *   - model: string | null
 *   - sessionCount: number
 *   - planning: object | null   (buildImPlanningStatus() snapshot)
 *
 * The planning block answers what the IM is doing right now (queue, running
 * task with its elapsed time, waiting question/approval, background results
 * still to push). It also reports the bound session's own runtime state as a
 * 「🖥 当前会话状态」 block (等回答/运行中/异常·疑似超时（含已静默时长）/空闲),
 * which appears only while a session is bound. Each signal keeps its own card
 * block so the state is scanned rather than read as one blob; the
 * workspace/model the snapshot refers to are already the two lines above it.
 */
export function statusCard(info) {
  const elements = [
    { tag: 'div', text: markdown(t('{icon} 飞书机器人{state}', {
      icon: info.connected ? '✅' : '❌',
      state: info.connected ? t('已连接') : t('未连接'),
    })) },
    { tag: 'div', text: markdown(t('📂 工作区：`{workspace}`', { workspace: info.workspace || t('未设置') })) },
    { tag: 'div', text: markdown(t('🤖 预设：{preset}', { preset: info.preset || t('未设置') })) },
    { tag: 'div', text: markdown(t('🧠 模型：{model}', { model: info.model || t('未设置') })) },
    { tag: 'div', text: markdown(t('💬 会话：{count} 个', { count: info.sessionCount })) },
  ];
  const planningRows = info.planning ? imPlanningStatusRows(info.planning) : [];
  if (planningRows.length > 0) {
    elements.push({ tag: 'hr' });
    for (const row of planningRows) {
      // The phase row is the summary; strong emphasis keeps it scannable
      // without giving the per-signal rows competing headings.
      elements.push(row.id === 'phase'
        ? { tag: 'div', text: markdown(`**${row.text}**`) }
        : { tag: 'div', text: markdown(row.text) });
    }
  }
  elements.push({ tag: 'hr' }, backButton());
  return cardWith(t('📊 系统状态'), elements);
}

// ── Help card ─────────────────────────────────────────────────────────────

/**
 * Plain-text command reference advertised when no interactive card is
 * available (e.g. non-interactive clients), so every command stays
 * discoverable without card callbacks.
 */
export function menuHelpText() {
  return [
    '🤖 助手菜单（回复数字即可，无需记命令）',
    '',
    '📋 会话 / 工作区',
    '/sessionlist 或 /sessions  列出工作区会话',
    '/sessionlist --limit N  仅列出当前工作区前 N 个会话',
    '/session ID  绑定已有会话',
    '/workspacelist  列出工作区',
    '/workspace 工作区序号或绝对路径  切换工作区',
    '/ws、/wsl、/workspaces  工作区命令别名',
    '/new  开启全新会话',
    '',
    '📊 状态 / 压缩',
    '/status  连接状态',
    '/version  查看插件版本',
    '/compact  压缩当前会话上下文',
    '/clear  清空当前会话上下文（保留 Session 绑定和历史记录）',
    '/history [数量]  查看最近历史消息（默认 3 条，最多 5 条）',
    '/archived on/off  会话列表显示/隐藏归档',
    '',
    '👁 关注',
    '/watch ID  关注会话（完成后推送）',
    '/watchlist  关注列表',
    '/unwatch ID  取消关注',
    '',
    '🤖 预设 / 模型',
    '/presetlist 或 /presets  列出可用 Agent Preset',
    '/preset [序号或完整ID]  查看或设置当前机器人 Agent Preset',
    '纯数字 ID：/preset id:<ID>',
    '/preset --default  跟随 Host 默认',
    '/permissionlist  按序号列出权限档位',
    '/permission [序号或完整ID]  查看或切换当前会话权限',
    '纯数字 ID：/permission id:<ID>',
    '/models  列出模型',
    '/reasoninglist 或 /reasonings  按序号列出当前模型可用推理等级',
    '/reasoning [序号、等级ID或 --default]  查看或切换当前推理等级',
    '/model [序号或完整模型ID] [推理等级ID]  查看或切换当前会话模型',
    '',
    '📦 批量输入（仅私聊）',
    '/batch  开始批量输入（仅私聊，最多 10 条文字）',
    '/send  提交当前批次',
    '/cancel  取消当前批次',
    '',
    '🎮 任务控制',
    '/stop  停止当前任务',
    '/steer 指令  给 Agent 补充指令',
    '/repair  补全飞书权限与卡片回调',
  ].map((line) => t(line)).join('\n');
}

/**
 * Help card with all available commands and their descriptions.
 */
const HELP_CARD_FEATURES = [
  '**📋 卡片功能**',
  '',
  '1. 会话下拉 — 切换当前绑定会话',
  '2. 工作区下拉 — 切换工作区',
  '3. 🤖 预设下拉 — 切换 Agent 预设',
  '4. 🧠 模型下拉 — 切换模型',
  '5. 🆕 新会话 — 开启全新会话',
  '6. 📋 会话/关注 — 查看/绑定会话，管理关注',
  '7. ⏹ 停止 — 停止当前任务',
  '8. 📐 压缩 — 压缩当前会话上下文',
  '9. 🧹 清空上下文 — 清空上下文并保留绑定和历史记录',
  '10. 补充指令 — 给 Agent 发送指令',
  '11. 🗄 归档切换 — 显示/隐藏归档会话',
  '12. 📊 状态 — 查看系统连接状态',
  '13. 📖 帮助 — 查看本帮助',
].join('\n');

const HELP_TEXT_COMMANDS = [
  '**⌨️ 文本命令**',
  '',
  '`/m` — 打开菜单卡片',
  '`/new [标题]` — 开启全新会话（标题仅用于命名，不作为提示词）',
  '`/session ID` — 绑定已有会话',
  '`/sessionlist [工作区]` 或 `/sessions [工作区]` — 列出会话',
  '`/sessionlist --limit N` 或 `/sessions --limit N` — 仅列出当前工作区前 N 个会话',
  '`/workspace 工作区序号或绝对路径` — 切换工作区',
  '`/wsnew 名称` — 新建并切换工作区',
  '`/workspacelist` — 列出工作区',
  '`/status` — 查看连接状态',
  '`/compact` — 压缩上下文',
  '`/clear` — 清空上下文并保留 Session 绑定和历史记录',
  '`/stop` — 停止当前任务',
  '`/steer 指令` — 补充指令',
  '`/watch ID` — 关注会话',
  '`/watchlist` — 关注列表',
  '`/unwatch ID` — 取消关注',
  '`/archived on/off` — 归档显隐',
  '`/presetlist` 或 `/presets` — 列出预设',
  '`/preset [序号/ID]` — 切换预设',
  '`/preset --default` — 跟随默认',
  '`/models` — 列出模型',
  '`/reasoninglist` 或 `/reasonings` — 按序号列出当前模型可用推理等级',
  '`/reasoning [序号、等级ID或 --default]` — 查看或切换当前推理等级',
  '`/model [序号或完整模型ID] [推理等级ID]` — 查看或切换当前会话模型',
  '`/batch` — 开启批量输入（仅私聊，最多 10 条文字）',
  '`/send` — 提交当前批次',
  '`/cancel` — 取消当前批次',
  '`/repair` — 补全飞书权限与卡片回调',
].join('\n');

const HELP_NUMBER_FALLBACK = [
  '**💡 数字兜底**',
  '回复数字快速操作：',
  '**1**工作区列表 · **2**新会话 · **3**会话/关注',
    '**4**状态 · **5**补全权限 · **6**帮助',
].join('\n');

export function helpCard(extraTextLines = []) {
  const extraText = Array.isArray(extraTextLines) && extraTextLines.length > 0
    ? ('\n' + extraTextLines.join('\n'))
    : '';
  const elements = [
    { tag: 'div', text: markdown(t(HELP_CARD_FEATURES)) },
    { tag: 'hr' },
    { tag: 'div', text: markdown([
      t(HELP_TEXT_COMMANDS),
      t('`/permissionlist` — 按序号列出权限档位'),
      t('`/permission [序号/ID]` — 查看或切换当前会话权限'),
      t('/ws、/wsl、/workspaces  工作区命令别名'),
      t('`/version` — 查看插件版本'),
      t('/history [数量]  查看最近历史消息（默认 3 条，最多 5 条）'),
    ].join('\n') + extraText) },
    { tag: 'hr' },
    { tag: 'div', text: markdown(t(HELP_NUMBER_FALLBACK)) },
    { tag: 'hr' },
    backButton(),
  ];
  return cardWith(t('📖 帮助'), elements);
}

// ── One-shot callback probe (repair verification) ─────────────────────────

/** One-shot callback probe used only after an existing app was re-authorized. */
export function cardActionProbeCard(nonce) {
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    throw new TypeError('A safe card-action probe nonce is required');
  }
  return cardWith(t('🧪 验证卡片按钮'), [
    {
      tag: 'div',
      text: markdown(t('授权已提交。请点击下方按钮；机器人真实收到回调后才会判定修复成功。')),
    },
    {
      tag: 'column_set',
      flex_mode: 'none',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          text: plainText(t('完成验证')),
          type: 'primary',
          width: 'fill',
          behaviors: [{
            type: 'callback',
            value: { action: 'repair_verify', nonce },
          }],
        }],
      }],
    },
  ]);
}

// ── Session list card (preserved, with back button) ───────────────────────

/**
 * One page of the workspace's sessions. Each row is a `column_set` pair:
 * the fixed-width ⭐ watch toggle (`⭐关注` / `⭐取关` for already-watched
 * sessions) followed by the session button that carries the page-local
 * number label (reply-number fallback = bind). Archived sessions are marked
 * in the label. `watchedSessionIds` is a Set-like of ids this conversation
 * already watches.
 */
export function sessionListCard(workspace, sessions, page, total, watchedSessionIds = new Set()) {
  const start = page * MENU_PAGE_SIZE;
  const slice = sessions.slice(start, start + MENU_PAGE_SIZE);
  const pageCount = Math.max(1, Math.ceil(total / MENU_PAGE_SIZE));
  const watched = (id) => typeof watchedSessionIds?.has === 'function' && watchedSessionIds.has(id);
  /** One row: fixed 90px watch toggle + the session button filling the rest. */
  const row = (watchButton, sessionButton) => ({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'default',
    columns: [
      { tag: 'column', width: '90px', vertical_align: 'center', elements: [watchButton] },
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [sessionButton] },
    ],
  });
  const elements = [
    { tag: 'div', text: markdown(t('**工作区**：{workspace}\n共 **{total}** 个会话{paging}', {
      workspace: `\`${workspace}\``,
      total,
      paging: total > MENU_PAGE_SIZE
        ? t('（第 {page}/{pageCount} 页）', { page: page + 1, pageCount })
        : '',
    })) },
    ...slice.map((session, offset) => {
      // Page-local numbering: number replies resolve against this page.
      const label = `${offset + 1}. ${safeTitle(session.title)}${session.archived === true ? t('（已归档）') : ''}`;
      const watching = watched(session.sessionId);
      return row(
        buttonElement(watching ? t('⭐ 取消关注') : t('☆ 关注'), watching ? `unwatch:${session.sessionId}` : `watch:${session.sessionId}`),
        buttonElement(label, `use:${session.sessionId}`),
      );
    }),
  ];
  if (page > 0) elements.push(button(t('◀ 上一页'), `sessions:${page - 1}`));
  if (page + 1 < pageCount) elements.push(button(t('下一页 ▶'), `sessions:${page + 1}`));
  elements.push(
    { tag: 'hr' },
    buttonPair(t('🔙 返回菜单'), 'back_to_menu', t('🔍 关注列表'), 'watchlist'),
    { tag: 'div', text: markdown(t('回复数字（1~N）绑定本页会话。')) },
  );
  return cardWith(t('📂 会话列表'), elements);
}

// ── Workspace list card (preserved, with back button) ─────────────────────

/**
 * The workspace list card (switch-workspace buttons + reply fallback).
 * Buttons paginate by MENU_PAGE_SIZE per page; numbering stays global
 * (page 2 starts at "11."), so the number-reply fallback and the
 * `/workspace 序号` text command keep resolving against the full list.
 */
export function workspaceListCard(paths, current, titles = {}, { page = 0, workspaceSwitchOptions = undefined } = {}) {
  const labels = workspaceLabels(paths, titles);
  const pages = Math.max(1, Math.ceil(paths.length / MENU_PAGE_SIZE));
  const selectedPage = Number.isSafeInteger(page) && page >= 0 ? Math.min(page, pages - 1) : 0;
  const pageStart = selectedPage * MENU_PAGE_SIZE;
  const visiblePaths = paths.slice(pageStart, pageStart + MENU_PAGE_SIZE);
  const currentLabel = current != null
    ? (labels[paths.indexOf(current)]?.label ?? current)
    : null;
  // 插件注入选项：没有选项时整块不渲染，卡片与此前逐字节一致。
  const injected = workspaceSwitchOptionElements(workspaceSwitchOptions);
  const injectedElements = injected.length > 0
    ? [{ tag: 'div', text: markdown(t('**🧩 插件工作区选项**')) }, ...injected]
    : [];
  const elements = paths.length === 0
    ? [
        { tag: 'div', text: markdown(t('当前 Host 上没有已登记的工作区。')) },
        ...injectedElements,
        backButton(),
      ]
    : [
        { tag: 'div', text: markdown(t('回复数字切换工作区，或点击按钮：')) },
        ...(pages > 1
          ? [{ tag: 'div', text: markdown(t('第 {page}/{pages} 页 · 共 {total} 个工作区', {
              page: selectedPage + 1, pages, total: paths.length,
            })) }]
          : []),
        // 当前工作区不在本页时补一行提示，翻页后当前项依旧可见。
        ...(current != null && !visiblePaths.includes(current)
          ? [{ tag: 'div', text: markdown(t('当前工作区：{workspace}', { workspace: currentLabel })) }]
          : []),
        ...visiblePaths.map((path, offset) => {
          const index = pageStart + offset;
          return button(
            `${index + 1}. ${labels[index].label}${path === current ? t('（当前）') : ''}`,
            `workspace:${path}`,
          );
        }),
        ...(pages > 1
          ? [buttonPair(
              selectedPage > 0 ? t('◀ 上一页') : t('第一页'),
              selectedPage > 0 ? `workspaces:${selectedPage - 1}` : 'workspaces:0',
              selectedPage + 1 < pages ? t('下一页 ▶') : t('最后一页'),
              selectedPage + 1 < pages ? `workspaces:${selectedPage + 1}` : `workspaces:${pages - 1}`,
            )]
          : []),
        ...injectedElements,
        { tag: 'hr' },
        backButton(),
      ];
  return cardWith(t('🗂 工作区'), elements);
}

// ── Running-session list card (the menu block's "查看全部") ────────────────

/**
 * The complete cross-bot running-session list, MENU-style paginated:
 * RUNNING_SESSION_ROWS rows per page, `running:N` for ◀/▶, and a page line
 * 「第 x/y 页 · 共 n 个」. No dropdown on purpose — the running list can be
 * longer than the Feishu select option limit, so it must not live in a select.
 */
export function runningSessionsCard(overview, { page = 0 } = {}) {
  const sessions = runningSessionRows(overview);
  const unavailable = overview === null || overview?.unavailable === true;
  const pages = Math.max(1, Math.ceil(sessions.length / RUNNING_SESSION_ROWS));
  const selectedPage = Number.isSafeInteger(page) && page >= 0 ? Math.min(page, pages - 1) : 0;
  const pageStart = selectedPage * RUNNING_SESSION_ROWS;
  const visible = sessions.slice(pageStart, pageStart + RUNNING_SESSION_ROWS);
  const elements = [];
  if (unavailable) {
    elements.push({ tag: 'div', text: markdown(t('暂时读不到运行中会话')) });
  } else if (sessions.length === 0) {
    elements.push({ tag: 'div', text: markdown(t('暂无运行中的会话')) });
  } else {
    elements.push({
      tag: 'div',
      text: markdown(t('第 {page}/{pages} 页 · 共 {total} 个', {
        page: selectedPage + 1, pages, total: sessions.length,
      })),
    });
    elements.push(...runningRowButtons(visible));
    if (pages > 1) {
      elements.push(buttonPair(
        selectedPage > 0 ? t('◀ 上一页') : t('第一页'),
        selectedPage > 0 ? `running:${selectedPage - 1}` : 'running:0',
        selectedPage + 1 < pages ? t('下一页 ▶') : t('最后一页'),
        selectedPage + 1 < pages ? `running:${selectedPage + 1}` : `running:${pages - 1}`,
      ));
    }
  }
  elements.push(
    { tag: 'hr' },
    buttonPair(t('🔄 刷新'), 'running_refresh', t('🔙 返回菜单'), 'back_to_menu'),
  );
  return cardWith(t('⏱ 运行中会话'), elements);
}

// ── Watch list card (multi-select add/remove + back button) ──────────────

/** Dropdown (multi-select) of sessions not yet watched, to add them in bulk. */
function watchAddSelect(entries, availableSessions) {
  const watched = new Set(entries.map((e) => e.sessionId));
  const options = (Array.isArray(availableSessions) ? availableSessions : [])
    .filter((s) => s?.sessionId && !watched.has(s.sessionId))
    .slice(0, FEISHU_SELECT_MAX_OPTIONS)
    .map((s) => ({
      text: { tag: 'plain_text', content: safeTitle(s.title ?? s.sessionId) },
      value: s.sessionId,
    }));
  if (options.length === 0) return null;
  return {
    tag: 'multi_select_static',
    name: 'watch_add',
    placeholder: { tag: 'plain_text', content: t('勾选要关注的会话') },
    options,
    behaviors: [{ type: 'callback', value: { action: 'watch_add', kind: 'multi' } }],
  };
}

/** Dropdown (multi-select) of currently watched sessions, to remove in bulk. */
function watchRemoveSelect(entries) {
  const options = entries.slice(0, FEISHU_SELECT_MAX_OPTIONS).map((entry) => ({
    text: { tag: 'plain_text', content: safeTitle(entry.title) },
    value: entry.sessionId,
  }));
  if (options.length === 0) return null;
  return {
    tag: 'multi_select_static',
    name: 'watch_remove',
    placeholder: { tag: 'plain_text', content: t('勾选要取消关注的会话') },
    options,
    behaviors: [{ type: 'callback', value: { action: 'watch_remove', kind: 'multi' } }],
  };
}

/** The watch list for one conversation (multi-select add/remove + buttons). */
export function watchListCard(entries, availableSessions) {
  const watching = Array.isArray(entries) ? entries : [];
  const addSelect = watchAddSelect(watching, availableSessions);
  const removeSelect = watchRemoveSelect(watching);

  const elements = [];
  if (watching.length === 0) {
    elements.push({ tag: 'div', text: markdown(t('当前没有关注的会话。任务完成会自动推送结果。')) });
  } else {
    elements.push({ tag: 'div', text: markdown(t('当前关注 **{count}** 个会话：', { count: watching.length })) });
  }

  if (addSelect) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: markdown(t('**➕ 添加关注**（多选下拉勾选）')) }, addSelect);
  }
  if (removeSelect) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: markdown(t('**➖ 取消关注**（多选下拉勾选）')) }, removeSelect);
  }
  elements.push({ tag: 'hr' }, buttonPair(t('📋 会话列表'), 'sessions', t('🔙 返回菜单'), 'back_to_menu'));
  return cardWith(t('👁 关注列表'), elements);
}

// ── Completion push card ──────────────────────────────────────────────────

/**
 * The completion push card. `title` is the session title, `reason` the
 * turn-end kind (completed / stopped / aborted).
 */
export function completionCard(sessionId, title, reason) {
  const reasonText = reason === 'completed'
    ? t('已完成')
    : reason === 'stopped'
      ? t('已停止')
      : reason === 'aborted'
        ? t('已中止')
        : reason === 'cancelled'
          ? t('已取消')
          : t('已结束');
  return cardWith(t('✅ 任务完成'), [
    { tag: 'div', text: markdown(`**${safeTitle(title)}**\n\`${sessionId}\``) },
    { tag: 'div', text: markdown(t('**状态**：{reason}', { reason: reasonText })) },
    { tag: 'hr' },
    buttonPair(t('📋 会话列表'), 'sessions', t('🔙 返回菜单'), 'back_to_menu'),
    { tag: 'div', text: markdown(t('绑定该会话后可继续追问，输入文字即可。')) },
  ]);
}

// ── Steer card (补充指令) ─────────────────────────────────────────────────

/** 常用补充指令的快捷选项，供下拉秒选。 */
const QUICK_STEER_OPTIONS = ['继续', '加速运行', '总结当前进展', '更简洁些', '更详细些'];

/** 快捷下拉的最后一项：切换到自定义输入卡片。 */
export const STEER_CUSTOM_SENTINEL = '__steer_custom__';

/** 补充指令卡片：单个下拉，快捷指令 + 「更多/自定义」。 */
export function steerCard({ hasSession }) {
  const hint = hasSession
    ? t('从下方下拉选择补充指令；最后一项可自定义输入。')
    : t('当前没有绑定会话，请先绑定会话再补充指令。');
  const options = QUICK_STEER_OPTIONS.map((source) => ({
    text: { tag: 'plain_text', content: t(source) },
    value: t(source),
  }));
  options.push({ text: { tag: 'plain_text', content: t('✏️ 更多 / 自定义…') }, value: STEER_CUSTOM_SENTINEL });
  const elements = [
    { tag: 'div', text: markdown(hint) },
    { tag: 'hr' },
    {
      tag: 'select_static',
      name: 'steer_quick',
      placeholder: { tag: 'plain_text', content: t('选择补充指令') },
      initial_index: 0,
      options,
      behaviors: [{ type: 'callback', value: { action: 'steer', source: 'quick' } }],
    },
    { tag: 'hr' },
    button(t('🔙 返回菜单'), 'back_to_menu'),
  ];
  return cardWith(t('➕ 补充指令'), elements);
}

/** 自定义输入卡：输入框 + 提交（从下拉「更多/自定义」切过来）。 */
export function customSteerCard() {
  const elements = [
    { tag: 'div', text: markdown(t('输入补充指令后点「提交」，发送给当前运行的任务。')) },
    { tag: 'hr' },
    {
      tag: 'form',
      name: 'steer_form',
      elements: [
        {
          tag: 'input',
          name: 'steer_text',
          placeholder: { tag: 'plain_text', content: t('输入你的补充指令') },
        },
        {
          tag: 'button',
          // Card 2.0 form controls need stable names so the client can
          // construct a submit action (and expose action.name) reliably.
          name: 'steer_submit',
          text: { tag: 'plain_text', content: t('提交') },
          type: 'primary',
          width: 'fill',
          form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: { action: 'steer', source: 'form' } }],
        },
      ],
    },
    { tag: 'hr' },
    button(t('🔙 返回菜单'), 'back_to_menu'),
  ];
  return cardWith(t('➕ 自定义指令'), elements);
}

/**
 * Interactive approval card with approve / reject buttons. Action values carry
 * the approvalId so the card callback can submit the decision:
 *   approve:<approvalId>  /  reject:<approvalId>
 * `requiresMention` is advisory; a button click is itself the operator's
 * explicit intent, so it does not need an @ mention in groups.
 */
export function approvalCard({ toolName, operation, reason, approvalId, resolvedText }) {
  const elements = [];
  if (toolName) {
    elements.push({ tag: 'div', text: markdown(t('工具：{tool}', { tool: String(toolName) })) });
  }
  if (operation) {
    // Cap the operation text so an oversized argument list cannot overflow the
    // card (the plain-text path rejects >6000 chars; here we truncate so the
    // approve/reject buttons still render).
    const MAX_OPERATION_CHARS = 6_000;
    const op = String(operation);
    const shown = op.length > MAX_OPERATION_CHARS
      ? `${op.slice(0, MAX_OPERATION_CHARS)}\n…（操作参数过长，已截断）`
      : op;
    elements.push({ tag: 'div', text: markdown(t('操作参数：\n{operation}', { operation: shown })) });
  }
  if (reason) {
    elements.push({ tag: 'div', text: markdown(t('原因：{reason}', { reason: String(reason) })) });
  }
  elements.push(
    { tag: 'hr' },
    resolvedText
      ? { tag: 'div', text: markdown(resolvedText) }
      : buttonPair(t('✅ 批准'), `approve:${approvalId}`, t('❌ 拒绝'), `reject:${approvalId}`),
  );
  return cardWith(t('🔐 工具审批'), elements);
}

// ── Streaming step card (流式过程卡片) ────────────────────────────────────

/** One streaming step card carries at most this many JSON bytes after the
 *  card has been serialized (Feishu caps card content near 30KB; stay lower
 *  so headers and JSON escaping always fit). */
export const STEP_STREAM_CARD_MAX_BYTES = 24_000;

/**
 * Build one streaming step card from the accumulated process blocks:
 *   { kind: 'message', text }         — interim note / warning / context line
 *   { kind: 'tools', lines: string[] } — tool-call summary panel
 * `status`: 'running' uses the configured panel expansion and ends with an italic status
 * line; 'completed' / 'stopped' collapse the panels and swap the status text;
 * 'sealed' is an overflow spill chunk with no status line at all. Finished
 * turns (and sealed spill chunks) merge every tool/thinking panel into one
 * collapsed "process details" panel so the sealed card stays compact.
 * `workspaceTitle` prefixes the card header with the conversation's effective
 * workspace name when the caller can resolve one.
 * `controls` renders the interactive footer below the status line on a running
 * card only: `{ kind: 'actions' }` shows the stop / force-prompt button pair,
 * `{ kind: 'prompt' }` swaps the pair for the prompt input form. Terminal and
 * sealed cards never render controls regardless of this option.
 * `sessionId` renders a top `会话：<id>` markdown line at the very top of the
 * body (before every process block / panel) whenever a non-empty string is
 * given; it renders on every status — running, completed, stopped and sealed
 * spill chunks alike — so overflow history cards stay attributable to their
 * dsh session.
 */

export function stepStreamCard(rawBlocks, { status = 'running', stepCardPanels, workspaceTitle, controls, sessionId } = {}) {
  const running = status === 'running';
  const panels = normalizeFeishuStepCardPanels(stepCardPanels);
  const elements = [];
  const panelElements = [];
  if (typeof sessionId === 'string' && sessionId !== '') {
    // 会话归属行置顶（所有过程块/面板之前）：运行/完成/停止/sealed 溢出块都带，
    // 便于与 dsh 侧会话对照。
    elements.push({ tag: 'markdown', content: t('会话：{sessionId}', { sessionId }) });
  }
  for (const block of Array.isArray(rawBlocks) ? rawBlocks : []) {
    if (block?.kind === 'tools' || block?.kind === 'notes') {
      const lines = (Array.isArray(block.lines) ? block.lines : [])
        .filter((line) => typeof line === 'string' && line.trim());
      if (lines.length === 0) continue;
      const count = lines.length + (Number(block.omitted) || 0);
      const panel = stepPanel(lines, {
        title: block.kind === 'tools'
          ? t('🛠️ 工具摘要（{count}）', { count })
          : t('💭 思考过程（{count}）', { count }),
        // Finished turns keep both panels inside the collapsed details wrapper.
        expanded: running && (block.kind === 'tools' ? panels.toolsExpanded : panels.thinkingExpanded),
      });
      if (running) elements.push(panel);
      else panelElements.push(panel);
      continue;
    }
    const text = typeof block?.text === 'string' ? block.text.trim() : '';
    if (text) elements.push({ tag: 'markdown', content: text });
  }
  if (!running && panelElements.length > 0) {
    // Finished turns: the tool/thinking panels nest inside one collapsed
    // "process details" wrapper, so the sealed card shows a single line.
    elements.push(processDetailsPanel(panelElements));
  }
  if (elements.length === 0) elements.push({ tag: 'markdown', content: ' ' });
  if (status !== 'sealed') {
    elements.push({ tag: 'markdown', content: `_${stepStatusText(status)}_` });
  }
  if (running && controls?.kind === 'actions') {
    // 活动过程卡的交互区：状态行之下并排「停止」与「插话输入」。
    elements.push(
      { tag: 'hr' },
      buttonPair(t('⏹ 停止任务'), 'step_stop', t('✍️ 插话输入'), 'step_prompt'),
    );
  } else if (running && controls?.kind === 'prompt') {
    // 输入框形态：form（输入 + 提交）与取消按钮；提交/取消都走卡片回调。
    elements.push({ tag: 'hr' }, stepPromptFormElement(), button(t('取消'), 'step_prompt_cancel'));
  }
  return JSON.stringify({
    schema: '2.0',
    header: { title: plainText(workspaceTitle
      ? t('⚙️ {name} · 任务过程', { name: workspaceTitle })
      : t('⚙️ 任务过程')), template: 'blue' },
    body: { elements },
  });
}

/** The collapsed wrapper that holds the per-kind panels on finished turns. */
function processDetailsPanel(children) {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '8px' },
    padding: '8px 8px 8px 8px',
    header: {
      title: { tag: 'plain_text', content: t('📋 过程详情') },
      vertical_align: 'center',
      padding: '8px 8px 8px 8px',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: children,
  };
}

/** The collapsible grey panel used for tool summaries and thinking notes. */
function stepPanel(lines, { title, expanded }) {
  return {
    tag: 'collapsible_panel',
    expanded: expanded === true,
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '8px' },
    padding: '8px 8px 8px 8px',
    header: {
      title: { tag: 'plain_text', content: title },
      vertical_align: 'center',
      padding: '8px 8px 8px 8px',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: [{ tag: 'markdown', content: lines.join('\n') }],
  };
}

/** The prompt-input form of a running step card (input + submit, Card 2.0 form). */
function stepPromptFormElement() {
  return {
    tag: 'form',
    name: 'step_prompt_form',
    elements: [
      {
        tag: 'input',
        name: 'step_prompt_text',
        placeholder: { tag: 'plain_text', content: t('输入要插话的内容') },
      },
      {
        tag: 'button',
        // Card 2.0 form controls need stable names so the client can construct
        // a submit action (and expose action.form_value) reliably.
        name: 'step_prompt_submit',
        text: { tag: 'plain_text', content: t('提交') },
        type: 'primary',
        width: 'fill',
        form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: { action: 'step_prompt_submit', source: 'form' } }],
      },
    ],
  };
}

export function stepStatusText(status) {
  if (status === 'completed') return t('已完成');
  if (status === 'stopped') return t('已停止');
  // A3：失败封存为「已中止」，词汇对齐 completionCard，不伪装成用户停止。
  if (status === 'aborted') return t('已中止');
  return t('运行中');
}

/**
 * A single card accepts only this many `table` elements. Feishu rejects the
 * whole write with `230099 / ErrCode 11310 card table number over limit`, which
 * leaves the card stuck on its previous content, so the reply never appears.
 *
 * The boundary was established by the maintainer against a live bot: five
 * tables in one card succeeded, six failed, and a folded process panel's tables
 * counted toward the total (3 folded + 2 in the body succeeded, 3 + 3 failed).
 */
export const STEP_STREAM_CARD_MAX_TABLES = 5;

function hasClosingBacktickRun(text, start, length) {
  for (let index = start; index < text.length;) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (text[end] === '`') end += 1;
    if (end - index === length) return true;
    index = end;
  }
  return false;
}

function gfmTableCells(line) {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (normalized.startsWith('    ') || normalized.startsWith('\t')) return null;
  const text = normalized.trim();
  if (!text) return null;

  const cells = [];
  let cell = '';
  let separators = 0;
  let codeRun = 0;
  for (let index = 0; index < text.length;) {
    const character = text[index];
    if (character === '\\' && index + 1 < text.length) {
      cell += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (character === '`') {
      let end = index + 1;
      while (text[end] === '`') end += 1;
      const length = end - index;
      if (codeRun === length) {
        codeRun = 0;
      } else if (codeRun === 0 && hasClosingBacktickRun(text, end, length)) {
        codeRun = length;
      }
      cell += text.slice(index, end);
      index = end;
      continue;
    }
    if (character === '|' && codeRun === 0) {
      cells.push(cell);
      cell = '';
      separators += 1;
      index += 1;
      continue;
    }
    cell += character;
    index += 1;
  }
  if (separators === 0) return null;
  cells.push(cell);
  if (cells[0].trim() === '') cells.shift();
  if (cells.at(-1)?.trim() === '') cells.pop();
  return cells.length > 0 ? cells : null;
}

/** Locate table headers once for both counting and splitting. */
function markdownTableStarts(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split('\n');
  const offsets = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const starts = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, '');
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      fence = opening[1];
      continue;
    }
    const header = gfmTableCells(line);
    const delimiter = gfmTableCells(lines[index + 1] ?? '');
    if (!header || !delimiter || header.length !== delimiter.length
      || !delimiter.every((cell) => /^\s*:?-+:?\s*$/.test(cell))) continue;
    starts.push(offsets[index]);
    index += 1;
    // A delimiter-looking data row is part of this table, not another header.
    while (index + 1 < lines.length && gfmTableCells(lines[index + 1])) index += 1;
  }
  return starts;
}

export function countMarkdownTables(text) {
  return markdownTableStarts(text).length;
}

function splitMarkdownByTableLimit(text, maxTables) {
  const starts = markdownTableStarts(text);
  const parts = [];
  let from = 0;
  for (let index = maxTables; index < starts.length; index += maxTables) {
    parts.push(text.slice(from, starts[index]));
    from = starts[index];
  }
  parts.push(text.slice(from));
  return parts;
}

/** Count the Markdown that stepStreamCard actually renders. */
function stepStreamCardTableCount(blocks) {
  return blocks.reduce((sum, block) => {
    const text = block?.kind === 'notes' || block?.kind === 'tools'
      ? (block.lines ?? []).filter((line) => typeof line === 'string' && line.trim()).join('\n')
      : block?.text;
    return sum + countMarkdownTables(text);
  }, 0);
}

/** Split display copies; the bridge's logical blocks and answer indices stay intact. */
export function splitBlockByTableLimit(block, maxTables = STEP_STREAM_CARD_MAX_TABLES) {
  if (!block || typeof block !== 'object' || !Number.isInteger(maxTables) || maxTables < 1) return [block];
  if (block.kind === 'notes' || block.kind === 'tools') {
    const lines = (block.lines ?? []).filter((line) => typeof line === 'string' && line.trim());
    if (countMarkdownTables(lines.join('\n')) <= maxTables) return [block];
    const groups = [];
    let current = [];
    for (const line of lines) {
      for (const part of splitMarkdownByTableLimit(line, maxTables)) {
        if (current.length && countMarkdownTables([...current, part].join('\n')) > maxTables) {
          groups.push(current);
          current = [];
        }
        current.push(part);
      }
    }
    if (current.length) groups.push(current);
    return groups.map((lines, index) => ({ ...block, lines, omitted: index === 0 ? block.omitted : 0 }));
  }
  if (typeof block.text !== 'string' || countMarkdownTables(block.text) <= maxTables) return [block];
  return splitMarkdownByTableLimit(block.text, maxTables).map((text) => ({ ...block, text }));
}

/**
 * Split accumulated blocks into card-sized chunks at block boundaries,
 * budgeted by the encoded running-status card (the largest render) **and** by
 * the table count, because a card accepts only a handful of tables no matter
 * how small it is. Every chunk keeps at least one block so progress is never
 * dropped. The caller renders all but the last chunk as `sealed` and the last
 * one live. `sessionId` participates in the byte budget the same way the real
 * render does (the top session line costs bytes too).
 */
export function splitStepStreamCardBlocks(
  blocks,
  limit = STEP_STREAM_CARD_MAX_BYTES,
  maxTables = STEP_STREAM_CARD_MAX_TABLES,
  stepCardPanels,
  controls,
  sessionId,
) {
  // A single block can carry more tables than a card accepts — one short answer
  // with six small tables — and splitting only between blocks cannot help. Each
  // block is broken at table boundaries first, so the walk below sees pieces it
  // can actually distribute.
  const list = (Array.isArray(blocks) ? blocks : [])
    .filter(Boolean)
    .flatMap((block) => splitBlockByTableLimit(block, maxTables));
  if (list.length === 0) return [];
  const chunks = [];
  let current = [];
  for (const block of list) {
    // The byte budget renders the running-status card WITH the same interactive
    // footer the live render will carry (and the same top session line), so the
    // size math matches delivery.
    const tooLarge = Buffer.byteLength(
      stepStreamCard([...current, block], { stepCardPanels, controls, sessionId }),
      'utf8',
    ) > limit;
    const tooManyTables = stepStreamCardTableCount([...current, block]) > maxTables;
    if (current.length > 0 && (tooLarge || tooManyTables)) {
      chunks.push(current);
      current = [block];
    } else {
      current.push(block);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Interactive question card. Each option is shown in wrapping body text with
 * a short numbered button; the selected option label is submitted via a
 * card callback. Multi-select questions fall back to the plain-text flow (the
 * caller decides), because a multi-select needs a confirm step.
 * A resolvedText replaces the buttons when an image ends the question flow.
 * Action: answer:<interactionId>:<optionLabel>
 */
export function questionCard({ interactionId, header, question, detail, options, index, total, resolvedText, noticeFields }) {
  const elements = [];
  const progress = total > 1 ? `（${index + 1}/${total}）` : '';
  // 事件通知的提问卡：工作区与首条提示词字段块置顶（与完成通知字段块同
  // 口径，见 harness-question.questionNoticeFieldsText）；来源聊天等其余
  // 呈现路径不带 noticeFields，卡片保持原样，一个元素都不多。
  if (noticeFields) elements.push({ tag: 'div', text: markdown(String(noticeFields)) }, { tag: 'hr' });
  if (header) elements.push({ tag: 'div', text: markdown(String(header)) });
  const qText = typeof question === 'string' && question.trim() ? question : t('请输入你的回答。');
  elements.push({ tag: 'div', text: markdown(String(qText)) });
  if (detail) elements.push({ tag: 'div', text: markdown(String(detail)) });

  if (resolvedText) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: markdown(resolvedText) });
    return cardWith(t('⏹ 提问已结束{progress}', { progress }), elements);
  }

  if (Array.isArray(options) && options.length > 0) {
    elements.push({ tag: 'hr' });
    for (const [optionIndex, option] of options.entries()) {
      const label = typeof option?.label === 'string' ? option.label : '';
      if (!label) continue;
      const description = typeof option?.description === 'string' && option.description.trim()
        ? option.description.trim()
        : '';
      // Long button labels are clipped by Feishu. Keep the complete option in
      // non-interactive body text, numbered like the text-reply fallback.
      const number = optionIndex + 1;
      elements.push({
        tag: 'div',
        text: plainText(`${number}. ${label}${description ? `\n${description}` : ''}`),
      });
      // Action carries the question index so a stale card from a previous
      // question cannot be applied to the current one: answer:<interactionId>:<index>:<label>
      elements.push(button(t('选择 {number}', { number }), `answer:${interactionId}:${index}:${label}`));
    }
    // issue #162：自定义答案入口与 menuCard/steerCard 的「✏️ 更多 / 自定义…」
    // 对齐——文字流本就支持 custom 答案，卡片补上引导入口。
    elements.push(button(t('✏️ 其他答案…'), `answerCustom:${interactionId}:${index}`));
  }
  return cardWith(t('❓ 请补充信息{progress}', { progress }), elements);
}

/**
 * issue #162：提问卡被回答后的已答状态卡——原卡整卡替换为该回执样式：
 * 保留问题与选项文本、标注已选项、不渲染任何按钮（重复点击从根源消失）。
 * 与 questionCard 一样返回 JSON 字符串，调用方直接作为卡 content 使用。
 */
export function answeredQuestionCard({ interactionId, header, question, detail, options, chosen, index, total, noticeFields }) {
  const elements = [];
  const progress = total > 1 ? `（${index + 1}/${total}）` : '';
  // 已答回执整卡替换原提问卡：事件通知呈现的字段块原样保留，不让工作区
  // 与首条提示词在回答后从卡上消失。
  if (noticeFields) elements.push({ tag: 'div', text: markdown(String(noticeFields)) }, { tag: 'hr' });
  if (header) elements.push({ tag: 'div', text: markdown(String(header)) });
  const qText = typeof question === 'string' && question.trim() ? question : t('请输入你的回答。');
  elements.push({ tag: 'div', text: markdown(String(qText)) });
  if (detail) elements.push({ tag: 'div', text: markdown(String(detail)) });
  if (Array.isArray(options) && options.length > 0) {
    elements.push({ tag: 'hr' });
    let chosenShown = false;
    for (const option of options) {
      const label = typeof option?.label === 'string' ? option.label : '';
      if (!label) continue;
      if (label === chosen) chosenShown = true;
      elements.push({ tag: 'div', text: markdown(label === chosen
        ? t('✅ 已选择：{label}', { label })
        : label) });
    }
    // 自定义文本答案不在预设选项里——单独一行展示所选内容。
    if (!chosenShown && typeof chosen === 'string' && chosen.trim()) {
      elements.push({ tag: 'div', text: markdown(t('✅ 已选择：{label}', { label: chosen })) });
    }
  } else if (typeof chosen === 'string' && chosen.trim()) {
    elements.push({ tag: 'div', text: markdown(t('✅ 已选择：{label}', { label: chosen })) });
  }
  elements.push({ tag: 'hr' });
  elements.push({ tag: 'div', text: markdown(t('回答已提交，对话将继续。')) });
  return cardWith(t('✅ 已回答{progress}', { progress }), elements);
}

// ── Event-notice card：severity 视觉区分 × 字节分页 × 通知操作按钮 ────────

/**
 * 一张事件通知卡携带的 JSON 字节上限。飞书卡片内容约 30KB 上限，这里沿用
 * 流式过程卡 `STEP_STREAM_CARD_MAX_BYTES` 的安全预算（24KB）：头部、页码行与
 * JSON 转义膨胀都留有余量。判定基准是「序列化后的 UTF-8 字节」，不是字符数，
 * 因此恰好不超限的通知绝不会误分页。
 */
export const NOTICE_CARD_MAX_BYTES = STEP_STREAM_CARD_MAX_BYTES;

/** 预算扣除时的安全余量：页码行位数变化、模板差异等零散字节都算在这里。 */
export const NOTICE_CARD_BUDGET_SAFETY_BYTES = 256;

/**
 * severity → 卡片 header 的模板色。取值来自官方「卡片 JSON 2.0 结构」文档：
 * blue|wathet|turquoise|green|yellow|orange|red|carmine|violet|purple|indigo|grey|default。
 * 完成绿、异常红、致命 carmine（更重的红）、信息蓝、停止灰；未知 severity 回落 blue。
 */
const NOTICE_HEADER_TEMPLATES = Object.freeze({
  success: 'green', // 任务完成
  warning: 'red', // 任务异常结束
  fatal: 'carmine', // 宿主异常退出
  info: 'blue', // 信息 / 非用户中断
  stop: 'grey', // 宿主停止
});

/** 异常组 severity：warning=任务异常、fatal=宿主异常退出；其余都算非异常组。 */
const NOTICE_EXCEPTION_SEVERITIES = new Set(['warning', 'fatal']);

/** 结构化通知允许的 severity；与上面的模板色映射保持一致。 */
const NOTICE_VALID_SEVERITIES = new Set(['success', 'warning', 'info', 'stop', 'fatal']);

/** 事件通知卡整卡 JSON（不含正文分块）的字节数。`totalForButtons` 只用于让
 *  页码行与 ◀/▶ 按钮参与预算估算（pages 传入占位数组时同样生效）。 */
export function noticeCardOverheadBytes(state) {
  const placeholder = { ...state, pages: ['', '', ''] };
  return Math.max(
    Buffer.byteLength(noticeCard(placeholder, { page: 0 }), 'utf8'),
    Buffer.byteLength(noticeCard(placeholder, { page: 1 }), 'utf8'),
  );
}

/**
 * 把通知正文按「嵌入卡片 JSON 后的实际 UTF-8 字节」切成若干页：
 * 1. 先用 chunkMarkdownParts 做结构安全粗切（代码块、表格保持完整或按结构重排）；
 * 2. 对仍然超预算的粗块按编码字节二分硬切（沿用 splitStepPostMarkdown 的
 *    段落优先 + 代理对安全策略）；
 * 3. 最后按精确字节贪心装箱，保证每一页嵌入整卡后都不超过 `bodyBudget`。
 * 切分是纯函数：同一正文与预算永远得到同一组分页，翻页重渲染因此无需缓存。
 */
export function splitNoticeBodyMarkdown(body, bodyBudget) {
  const source = typeof body === 'string' ? body : '';
  if (!source) return [''];
  const budget = Number.isSafeInteger(bodyBudget) && bodyBudget > 0 ? bodyBudget : 0;
  // 预算异常（整卡其他元素吃光了预算）时返回原文单块，让发送失败响亮地
  // 暴露出来，而不是悄悄把内容切碎或丢掉。
  if (budget < 1_024) return [source];
  const encodedBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (encodedBytes(source) <= budget) return [source];

  // 1) 结构安全粗切：6 字节/UTF-16 单位是 JSON 转义的最坏膨胀（\u00XX），
  //    正常中文/ASCII 远低于该值，粗块最终在第 2、3 步按精确字节归位。
  const roughLimit = Math.max(1, Math.floor(budget / 6));
  const segments = chunkMarkdownParts(source, roughLimit).map((chunk) => chunk.markdown);

  // 2) 精确字节硬切仍然超预算的粗块。
  const pieces = [];
  for (const segment of segments) {
    if (encodedBytes(segment) <= budget) {
      pieces.push(segment);
      continue;
    }
    let remaining = segment;
    while (encodedBytes(remaining) > budget) {
      let low = 0;
      let high = remaining.length;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (encodedBytes(remaining.slice(0, mid)) <= budget) low = mid;
        else high = mid - 1;
      }
      let cut = low;
      // 优先落在段落/行边界（60% 位置之后才算有效软切），保持可读性。
      const preferFrom = Math.floor(cut * 0.6);
      const paragraphCut = remaining.lastIndexOf('\n\n', cut);
      if (paragraphCut >= preferFrom) cut = paragraphCut;
      else {
        const lineCut = remaining.lastIndexOf('\n', cut);
        if (lineCut >= preferFrom) cut = lineCut;
      }
      if (cut <= 0) cut = low;
      // 不在代理对中间下刀，避免一个 emoji 被切成两个替换字符。
      const before = remaining.charCodeAt(cut - 1);
      const after = remaining.charCodeAt(cut);
      if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) cut -= 1;
      if (cut <= 0) throw new RangeError('Feishu notice card body budget is too small');
      pieces.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut);
    }
    if (remaining) pieces.push(remaining);
  }

  // 3) 精确字节贪心装箱：相邻小块合并进同一页，减少页数。
  const pages = [];
  let current = null;
  let currentBytes = 0;
  for (const piece of pieces) {
    const pieceBytes = encodedBytes(piece);
    const joinerBytes = current === null ? 0 : encodedBytes('\n');
    if (current !== null && currentBytes + joinerBytes + pieceBytes > budget) {
      pages.push(current);
      current = null;
    }
    if (current === null) {
      current = piece;
      currentBytes = pieceBytes;
    } else {
      current = `${current}\n${piece}`;
      currentBytes += joinerBytes + pieceBytes;
    }
  }
  if (current !== null || pages.length === 0) pages.push(current ?? '');
  return pages;
}

/**
 * 一条事件通知的卡片 JSON（schema 2.0），纯函数。合线后统一承载三个能力：
 * 1. severity 视觉区分：warning/fatal 渲染整宽红色横幅，header 按模板取色；
 * 2. 字节分页：`notice.pages`（数组）存在时按页渲染，页码行 + ◀/▶ 翻页，
 *    动作值 `notice:<storeKey>:<page>` 由飞书 bridge 路由（presentNoticeCard）；
 *    `page` 越界时 clamp 到合法页（末页允许不足一页，◀/▶ 才能走完）；
 * 3. 通知操作按钮：可选 `{ buttons }` 让卡片携带动作按钮（按钮区与正文之间补
 *    hr）；不传按钮时与纯样式卡完全一致。
 * 只传 `{ title, severity, header, body, banner }`（无 pages）时等价单页卡，
 * 与 5.8.6/5.8.8 线的调用方保持兼容；传 pages 时即 main 线的字节分页卡。
 */
export function noticeCard(notice, { page = 0, buttons = [] } = {}) {
  const pages = Array.isArray(notice?.pages) && notice.pages.length > 0
    ? notice.pages
    : [typeof notice?.body === 'string' ? notice.body : ''];
  const total = pages.length;
  const index = Math.min(Math.max(Number.isSafeInteger(page) ? page : 0, 0), total - 1);
  const storeKey = typeof notice?.storeKey === 'string' ? notice.storeKey : '';
  // 防御性兜底：宿主侧已做形状校验，这里只保证不会把 undefined 渲染进卡片
  const title = typeof notice?.title === 'string' && notice.title.trim()
    ? notice.title.trim()
    : t('任务通知');
  const header = typeof notice?.header === 'string' ? notice.header : '';
  const banner = typeof notice?.banner === 'string' ? notice.banner : '';
  const elements = [];
  if (index === 0) {
    // 异常组：整宽红色横幅紧贴 header 下方，先红后字段，视觉上一片红
    if (isExceptionSeverity(notice?.severity) && banner) elements.push(exceptionBanner(banner));
    if (header || banner) elements.push({ tag: 'hr' });
    if (header) elements.push({ tag: 'markdown', content: header });
  }
  const bodyChunk = pages[index];
  if (bodyChunk) elements.push({ tag: 'markdown', content: bodyChunk });
  if (total > 1 && storeKey) {
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: t('第 {page}/{pages} 页 · 共 {total} 字', {
        page: index + 1,
        pages: total,
        total: Number(notice?.totalChars) || 0,
      }) },
      buttonPair(
        index > 0 ? t('◀ 上一页') : t('第一页'),
        `notice:${storeKey}:${Math.max(0, index - 1)}`,
        index + 1 < total ? t('下一页 ▶') : t('最后一页'),
        `notice:${storeKey}:${Math.min(total - 1, index + 1)}`,
      ),
    );
  }
  // 通知操作按钮：与正文之间补一条 hr 分隔；无按钮时与纯样式卡逐字节一致。
  const actionable = (Array.isArray(buttons) ? buttons : [])
    .filter((button) => button && typeof button.label === 'string' && button.label);
  if (actionable.length > 0) {
    if (elements.length > 0) elements.push({ tag: 'hr' });
    for (let row = 0; row < actionable.length; row += 2) {
      elements.push(notificationButtonRow(actionable.slice(row, row + 2)));
    }
  }
  return JSON.stringify({
    schema: '2.0',
    header: {
      title: plainText(title),
      template: noticeHeaderTemplate(notice?.severity),
    },
    body: { elements },
  });
}

/**
 * 判断一条结构化通知是否可用于渲染样式卡：必须是对象，title 为非空字符串、
 * severity 命中枚举、header/body 为字符串、banner 缺省或字符串。任何一项
 * 不满足都当「没有 notice」处理，调用方继续走历史裸 markdown 卡。
 * 渠道层（发送样式卡）与卡片层（发送带按钮的样式卡）共用同一判据。
 */
export function validNotice(notice) {
  if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return false;
  if (typeof notice.title !== 'string' || !notice.title.trim()) return false;
  if (!NOTICE_VALID_SEVERITIES.has(notice.severity)) return false;
  if (typeof notice.header !== 'string' || typeof notice.body !== 'string') return false;
  return notice.banner === undefined || notice.banner === null || typeof notice.banner === 'string';
}

/** severity 对应的 header 模板色；未知/缺失回落 blue。 */
export function noticeHeaderTemplate(severity) {
  return NOTICE_HEADER_TEMPLATES[severity] ?? 'blue';
}

/** 该 severity 是否属于异常组（决定是否渲染整宽红色横幅）。 */
export function isExceptionSeverity(severity) {
  return NOTICE_EXCEPTION_SEVERITIES.has(severity);
}

/**
 * 异常组横幅：整宽单列 column_set + `background_style: red`（官方 JSON 2.0
 * 分栏属性，颜色枚举含 red），列内只放一条 markdown，内容就是宿主侧拼好的
 * banner（粗体标题 + 原因 + 错误详情首行）。这是异常通知「大片红」的主体。
 */
function exceptionBanner(banner) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    // 官方颜色枚举值：红底，随客户端浅/深色主题自适应
    background_style: 'red',
    horizontal_spacing: 'default',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [{ tag: 'markdown', content: banner }],
    }],
  };
}

// ── Notification action cards ─────────────────────────────────────────────

/**
 * 主动通知卡的最大正文字符数。超过它就不发带按钮的卡，交回既有 markdown
 * 主动投递路径（按钮丢失、正文照发），与本仓库流式卡 28 000 字符的上限
 * 保持同一量级并留出余量。飞书对卡片 JSON 的体积上限属平台侧参数〔待确认〕，
 * 这里取的是保守值：短通知不受影响，超长正文宁可丢掉按钮也不能抛错。
 */
export const FEISHU_NOTIFICATION_CARD_MAX_CHARS = 20_000;

/**
 * 通知卡按钮的样式映射：通知动作描述符只表达语义
 * （primary / secondary / danger），飞书按钮类型在这里翻译。
 */
const NOTIFICATION_BUTTON_TYPES = Object.freeze({
  primary: 'primary',
  secondary: 'default',
  danger: 'danger',
});

/**
 * 一个通知动作按钮。`data` 是已经编码好的 `nx1|<nonce>|<actionId>`
 * 回调值（编码与校验在渠道层完成，本构件不接触 nonce）；`kind: 'url'`
 * 的按钮用 open_url 行为直接打开外部链接。
 */
function notificationButton(button) {
  const behavior = button.kind === 'url'
    ? { type: 'open_url', default_url: String(button.url) }
    : { type: 'callback', value: { action: String(button.data) } };
  return {
    tag: 'button',
    text: plainText(String(button.label)),
    type: NOTIFICATION_BUTTON_TYPES[button.style] ?? 'default',
    width: 'fill',
    behaviors: [behavior],
  };
}

/**
 * One row of notification buttons inside a `column_set`. Two per row keeps the
 * labels readable on a phone while the shared budget still allows four.
 */
function notificationButtonRow(buttons) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [notificationButton(button)],
    })),
  };
}

/**
 * 通知动作卡：正文 markdown 元素 + 按钮区（column_set 包 button）。返回
 * `im.message.create` 在 `msg_type: 'interactive'` 下需要的 JSON 字符串，
 * 与既有主动 markdown 卡同一 schema 2.0 / 无 header 形态，只多了按钮区。
 * `buttons` 为空时就是一张纯正文卡——通知卡退役键盘时复用它。
 */
export function notificationCard({ text, buttons = [] } = {}) {
  const elements = [{ tag: 'markdown', content: String(text ?? '') }];
  const actionable = (Array.isArray(buttons) ? buttons : [])
    .filter((button) => button && typeof button.label === 'string' && button.label);
  for (let index = 0; index < actionable.length; index += 2) {
    elements.push(notificationButtonRow(actionable.slice(index, index + 2)));
  }
  return JSON.stringify({ schema: '2.0', body: { elements } });
}
