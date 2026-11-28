import * as React from 'react';

import { h } from './i18n.js';

const EVENT_OPTIONS = Object.freeze([
  Object.freeze({ key: 'completed', label: '任务完成', hint: '回合正常结束时发送最终回复' }),
  Object.freeze({ key: 'failed', label: '异常结束', hint: '出错、被阻断或中断时发送原因' }),
  Object.freeze({ key: 'question', label: '交互提问', hint: '需要补充信息时发到聊天，可直接回复作答' }),
  Object.freeze({ key: 'timeout', label: '会话超时', hint: '回合运行超过设定阈值仍未结束时提醒（默认40分钟，可配置多个阈值，填 0 关闭；主/子会话可分别设置）' }),
  Object.freeze({ key: 'startup', label: 'DSH 启动', hint: 'DSH 宿主启动完成后通知（与工作区无关，按机器人勾选生效）' }),
  Object.freeze({ key: 'shutdown', label: 'DSH 停止', hint: 'DSH 宿主收到停止信号（SIGTERM/SIGINT）时尽力补发通知' }),
  Object.freeze({ key: 'crash', label: '异常退出', hint: '上次宿主未干净退出（疑似 kill/崩溃）时在下次启动补发通知' }),
]);

/** 超时阈值的默认值与单个阈值上限；与存储层 DEFAULT_TIMEOUT_NOTICE_MINUTES 一致。 */
const DEFAULT_TIMEOUT_MINUTES = 40;
const TIMEOUT_MINUTES_MAX = 10_080;
/** 每个会话类型最多可配置的阈值条数；与存储层 TIMEOUT_NOTICE_THRESHOLDS_MAX 一致。 */
const TIMEOUT_THRESHOLDS_MAX = 16;
const TIMEOUT_INPUT_ERROR = '超时阈值需为 0–10080 的整数，最多 16 个；留空或填 0 表示不通知，多个阈值用逗号分隔（如 40,120,240）。';
/** 阈值输入的分隔符：逗号 / 中文逗号 / 顿号 / 空白。 */
const TIMEOUT_SEPARATOR = /[,，、\s]+/u;

/**
 * 解析一侧的多值阈值输入：按分隔符拆分 → 每项必须是 0–10080 的整数
 * （0 表示不通知、丢弃）→ 去重升序 → 上限 16 条。空结果 = 该类型禁用（[]）；
 * 任何一项不合法或超长返回 null（就地报错，不提交）。
 */
function parseTimeoutThresholds(text) {
  const parts = String(text ?? '').split(TIMEOUT_SEPARATOR).filter(Boolean);
  const thresholds = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return null;
    const minutes = Number(part);
    if (minutes > TIMEOUT_MINUTES_MAX) return null;
    if (minutes === 0) continue;
    if (!thresholds.includes(minutes)) thresholds.push(minutes);
  }
  if (thresholds.length > TIMEOUT_THRESHOLDS_MAX) return null;
  return thresholds.sort((left, right) => left - right);
}

function parseTimeoutNoticeDraft(draft) {
  const main = parseTimeoutThresholds(draft?.main);
  const sub = parseTimeoutThresholds(draft?.sub);
  return main === null || sub === null ? null : { main, sub };
}

/** 阈值列表的读回：数组/旧 number 形状 → 合法阈值升序去重；字段缺失回默认 [40]。 */
function readTimeoutThresholds(configured) {
  if (!Array.isArray(configured) && typeof configured !== 'number') return [DEFAULT_TIMEOUT_MINUTES];
  const entries = Array.isArray(configured) ? configured : [configured];
  const thresholds = [];
  for (const minutes of entries) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > TIMEOUT_MINUTES_MAX) continue;
    if (!thresholds.includes(minutes)) thresholds.push(minutes);
  }
  // 空数组（含旧 number 0 / 全为 0）就是该类型关闭：回显空串，保持禁用语义。
  return thresholds.sort((left, right) => left - right);
}

function timeoutNoticeOf(config) {
  return {
    main: readTimeoutThresholds(config?.timeoutNotice?.main),
    sub: readTimeoutThresholds(config?.timeoutNotice?.sub),
  };
}

/** 回显：数组 → "40,120,240"；空数组（该类型禁用）→ 空串。 */
function timeoutThresholdsText(thresholds) {
  return Array.isArray(thresholds) ? thresholds.join(',') : '';
}

/** Directory bindings accept local absolute paths or ssh:// remote keys. */
const SSH_DIRECTORY = /^ssh:\/\/[^/\s]+\/\S*$/i;

function isBindableDirectory(value) {
  return typeof value === 'string' && (value.startsWith('/') || SSH_DIRECTORY.test(value));
}

export function notificationEventsEnabled(events) {
  return EVENT_OPTIONS.some((option) => events?.[option.key] === true);
}

async function invoke(rpcCall, endpoint, payload) {
  if (typeof rpcCall !== 'function') throw new Error('通知设置暂不可用。');
  const result = await rpcCall(endpoint, payload);
  if (result?.ok === true) return result.value;
  if (result?.ok === false) {
    const error = new Error(result.error?.message || '请求失败，请稍后重试。');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}

/**
 * 宿主没有提供事件通知接口时给用户能照着做的说明。最常见的原因不是参数脏，
 * 而是设置页（本地/开发版）与宿主（例如被换成了不含该功能的上游版本）版本
 * 不一致——那时宿主只会回一句 ``Invalid delivery request.``，直接摊在页面上
 * 既看不出原因也没法处理。
 */
export const HOST_REQUEST_REJECTED = '宿主拒绝了通知设置请求：当前运行的 DSH-IM 宿主可能没有提供事件通知接口（设置页与宿主版本不一致），或请求内容与该宿主版本不兼容。请更新或重新安装 DSH-IM，重启 DSH 后刷新本页再试。';

/**
 * 展示给用户的错误文案：宿主自己给了中文说明就照用（新宿主会说明缺哪个接口），
 * 只把英文/无信息量的 `bad-request` 换成可操作的中文提示。
 */
export function notificationErrorMessage(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  if (message && /[\u3400-\u9fff]/u.test(message)) return message;
  if (error?.code === 'bad-request') return HOST_REQUEST_REJECTED;
  return message || fallback;
}

function Button({ children, kind = 'secondary', ...props }) {
  return h('button', {
    ...props,
    type: props.type ?? 'button',
    className: 'dim-deliveryButton',
    'data-kind': kind,
  }, children);
}

/** 一行勾选：通知事件的一行和接收目标的一行共用这一处 input 模板。 */
function RowCheckbox({ checked, disabled, label, onChange }) {
  return h('input', {
    type: 'checkbox',
    checked,
    disabled,
    onChange,
    'aria-label': label,
  });
}

/**
 * 一整排的「全选」开关。部分勾选时置为 indeterminate（视觉上「部分选中」），
 * 此时点一次补齐成全选，再点一次全清；原生 checkbox 的 indeterminate 只能经
 * ref 设置，另外挂一个 data-mixed 让状态可读（测试与样式都按它判断）。
 */
function SelectAllCheckbox({ checked, mixed, disabled, label, onChange }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(mixed);
  }, [mixed]);
  return h('label', { className: 'dim-targetSelectAll' },
    h('input', {
      ref,
      type: 'checkbox',
      checked,
      disabled,
      'data-mixed': mixed ? 'true' : 'false',
      'aria-label': label,
      onChange: (event) => onChange(event.target.checked),
    }),
    h('span', null, '全选'));
}

/** 事件勾选全集：只认 EVENT_OPTIONS 里的 7 个键，配置里的其他键原样保留。 */
function allEventsSelected(events) {
  return EVENT_OPTIONS.every((option) => events?.[option.key] === true);
}

/**
 * Shared loader/saver for the one notification config both settings pages edit.
 * The data model stays a single notification.get/set document; only the UI is
 * split (事件通知 tab: events + recipients, 绑定工作区 tab: workspaces + folders).
 */
function useNotificationConfig({ account, rpcCall }) {
  const [phase, setPhase] = React.useState('loading');
  const [error, setError] = React.useState(null);
  const [events, setEvents] = React.useState({
    completed: false, failed: false, question: false, timeout: false, startup: false, shutdown: false, crash: false,
  });
  const [timeoutNotice, setTimeoutNotice] = React.useState({
    main: [DEFAULT_TIMEOUT_MINUTES], sub: [DEFAULT_TIMEOUT_MINUTES],
  });
  const [workspaces, setWorkspaces] = React.useState([]);
  const [directories, setDirectories] = React.useState([]);
  // 「全部工作区」开关：纯增量布尔字段 all。每个保存都带上当前值，防止
  // 另一个设置页的保存把它重置回 false（与 timeoutNotice 的防重置同一思路）。
  const [allWorkspaces, setAllWorkspaces] = React.useState(false);
  const [selectedTargets, setSelectedTargets] = React.useState([]);
  const [targets, setTargets] = React.useState([]);
  const [catalog, setCatalog] = React.useState([]);
  const [saving, setSaving] = React.useState(false);
  const [feedback, setFeedback] = React.useState(null);
  const mounted = React.useRef(true);

  const load = React.useCallback(async () => {
    setPhase('loading');
    setError(null);
    try {
      const [settings, listed] = await Promise.all([
        invoke(rpcCall, 'notification.get', { botId: account.botId }),
        invoke(rpcCall, 'workspace.list', {}).catch(() => []),
      ]);
      if (!mounted.current) return;
      const config = settings?.config ?? {};
      setEvents({
        completed: false, failed: false, question: false, timeout: false, startup: false, shutdown: false, crash: false,
        ...(config.events ?? {}),
      });
      setTimeoutNotice(timeoutNoticeOf(config));
      setWorkspaces(Array.isArray(config.workspaces) ? config.workspaces : []);
      setDirectories(Array.isArray(config.directories) ? config.directories : []);
      setAllWorkspaces(config.all === true);
      setSelectedTargets(Array.isArray(config.targets) ? config.targets : []);
      setTargets(Array.isArray(settings?.targets) ? settings.targets : []);
      setCatalog(Array.isArray(listed) ? listed : []);
      setPhase('ready');
    } catch (caught) {
      if (!mounted.current) return;
      setError(notificationErrorMessage(caught, '无法读取通知设置，请稍后重试。'));
      setPhase('error');
    }
  }, [account.botId, rpcCall]);

  React.useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const save = async (next = {}) => {
    setSaving(true);
    setFeedback(null);
    try {
      await invoke(rpcCall, 'notification.set', {
        botId: account.botId,
        config: {
          events: next.events ?? events,
          workspaces: next.workspaces ?? workspaces,
          directories: next.directories ?? directories,
          // all 随每一份 notification.set 文档提交：两个设置页共用这一条保存
          // 链路，缺了它一次改事件/绑定就会把「全部工作区」重置回 false。
          all: next.all ?? allWorkspaces,
          targets: next.targets ?? selectedTargets,
          // 超时阈值随每一份 notification.set 文档提交：两个设置页共用这一条
          // 保存链路，缺了它一次改绑定/勾选就会把自定义阈值重置回默认。
          timeoutNotice: next.timeoutNotice ?? timeoutNotice,
        },
      });
      if (next.events) setEvents(next.events);
      if (next.workspaces) setWorkspaces(next.workspaces);
      if (next.directories) setDirectories(next.directories);
      if (next.all !== undefined) setAllWorkspaces(next.all);
      if (next.targets) setSelectedTargets(next.targets);
      if (next.timeoutNotice) setTimeoutNotice(next.timeoutNotice);
      setFeedback('已保存');
    } catch (caught) {
      setFeedback(notificationErrorMessage(caught, '保存失败，请稍后重试。'));
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const states = { phase, error, load, events, timeoutNotice, workspaces, directories, allWorkspaces, selectedTargets, targets, catalog, saving, feedback, save };
  // Each page re-renders on every state slot it reads.
  return states;
}

export function NotificationSettingsPage({ account, rpcCall }) {
  const { phase, error, load, events, timeoutNotice, selectedTargets, targets, saving, feedback, save } = useNotificationConfig({ account, rpcCall });
  const [timeoutDraft, setTimeoutDraft] = React.useState({
    main: String(DEFAULT_TIMEOUT_MINUTES),
    sub: String(DEFAULT_TIMEOUT_MINUTES),
  });
  const [timeoutError, setTimeoutError] = React.useState(null);

  // 载入完成或保存成功后，草稿跟随已生效的阈值（数组回显为 "40,120,240"，
  // 空数组回显空串）；其他勾选触发的保存不改变 timeoutNotice 状态，不会打断
  // 正在编辑的草稿。
  React.useEffect(() => {
    setTimeoutDraft({
      main: timeoutThresholdsText(timeoutNotice.main),
      sub: timeoutThresholdsText(timeoutNotice.sub),
    });
    setTimeoutError(null);
  }, [timeoutNotice]);

  const toggleEvent = (key, enabled) => {
    const next = { ...events, [key]: enabled };
    void save({ events: next });
  };

  /** 一键勾选/取消全部通知事件：一次 notification.set，不是 7 次。 */
  const toggleAllEvents = (enabled) => {
    const next = { ...events };
    for (const option of EVENT_OPTIONS) next[option.key] = enabled;
    void save({ events: next });
  };

  const toggleTarget = (targetId, checked) => {
    const next = checked
      ? [...new Set([...selectedTargets, targetId])]
      : selectedTargets.filter((entry) => entry !== targetId);
    void save({ targets: next });
  };

  /** 一键勾选/取消全部接收目标；全选只增不减，已配置的其他 id 不会被顺手删掉。 */
  const toggleAllTargets = (checked) => {
    const next = checked
      ? [...new Set([...selectedTargets, ...targets.map((target) => target.targetId)])]
      : [];
    void save({ targets: next });
  };

  const editTimeoutDraft = (field, value) => {
    setTimeoutDraft((draft) => ({ ...draft, [field]: value }));
  };

  const saveTimeoutNotice = () => {
    const parsed = parseTimeoutNoticeDraft(timeoutDraft);
    if (!parsed) {
      setTimeoutError(TIMEOUT_INPUT_ERROR);
      return;
    }
    setTimeoutError(null);
    void save({ timeoutNotice: parsed });
  };

  const timeoutField = (field, label) => h('label', { className: 'dim-targetField' },
    h('span', null, label),
    h('input', {
      value: timeoutDraft[field],
      disabled: saving,
      // 多值输入：不能用数字键盘（逗号/顿号要能打出来），placeholder 提示默认 40。
      placeholder: String(DEFAULT_TIMEOUT_MINUTES),
      spellCheck: false,
      onChange: (event) => editTimeoutDraft(field, event.target.value),
    }));

  if (phase === 'loading') {
    return h('div', { className: 'dim-deliveryState', 'aria-busy': 'true' }, '正在读取通知设置…');
  }
  if (phase === 'error') {
    return h('div', { className: 'dim-deliveryState', role: 'alert' },
      h('p', null, error),
      h(Button, { onClick: () => void load() }, '重新读取'));
  }

  const eventsAll = allEventsSelected(events);
  const eventsSome = !eventsAll && EVENT_OPTIONS.some((option) => events?.[option.key] === true);
  const selectedCount = targets.filter((target) => selectedTargets.includes(target.targetId)).length;
  const targetsAll = targets.length > 0 && selectedCount === targets.length;

  return h('section', { className: 'dim-deliveryTargets' },
    h('div', { className: 'dim-deliverySectionHeading' },
      h('div', null,
        h('h3', null, '事件通知'),
        // 范围口径（5.8.52 起）：事件通知对工作区里的**所有会话**生效；聊天窗口里
        // 的过程卡片只属于机器人自己创建的会话。两句话必须一起出现，否则用户会把
        // 「我网页里那个会话为什么没有过程卡」当成 bug（它本来就没有）。
        h('p', null, '这个机器人除了聊天，也会把绑定工作区里的任务进展发到这里：这些事件对工作区里的所有会话（网页、桌面、命令行、子代理）生效；聊天窗口里的过程卡片（工具执行、思考过程、动手后汇总）只属于机器人自己创建的会话。可多选，也可只开其中一种。'))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '通知事件'))),
      h(SelectAllCheckbox, {
        checked: eventsAll,
        mixed: eventsSome,
        disabled: saving,
        label: '全选通知事件',
        onChange: toggleAllEvents,
      }),
      EVENT_OPTIONS.map((option) => h('label', { key: option.key, className: 'dim-targetSessionSync' },
        h('span', { className: 'dim-targetSessionSyncCopy' },
          h('strong', null, option.label),
          h('small', null, option.hint)),
        h(RowCheckbox, {
          checked: events[option.key] === true,
          disabled: saving,
          label: option.label,
          onChange: (event) => toggleEvent(option.key, event.target.checked),
        })))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '超时时长')),
        h('p', null, '会话超时通知的阈值（分钟）；留空或填 0 表示不通知，多个阈值用逗号分隔（如 40,120,240）。')),
      h('div', { className: 'dim-targetFormGrid' },
        timeoutField('main', '主会话超时分钟'),
        timeoutField('sub', '子会话超时分钟')),
      timeoutError ? h('p', {
        className: 'dim-targetFeedback',
        role: 'alert',
        'data-tone': 'error',
      }, timeoutError) : null,
      h('div', { className: 'dim-targetFormActions' },
        h(Button, { onClick: saveTimeoutNotice, disabled: saving }, '保存超时时长'))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '接收目标')),
        h('p', null, '不勾选时发送给该机器人的全部投递目标；一个都没有时自动发给「机器人本体」（该机器人的第一个私聊会话）。')),
      // 没有投递目标时整排都是空的，全选开关没有意义，不渲染。
      targets.length > 0
        ? h(SelectAllCheckbox, {
            checked: targetsAll,
            mixed: selectedCount > 0 && !targetsAll,
            disabled: saving,
            label: '全选接收目标',
            onChange: toggleAllTargets,
          })
        : null),
    targets.length === 0
      ? h('p', { className: 'dim-deliveryState' }, '还没有投递目标；通知会自动发给「机器人本体」（该机器人的第一个私聊会话），也可以在「投递设置」里新建目标。')
      : h('div', { className: 'dim-targetList' }, targets.map((target) => h('label', {
          key: target.targetId,
          className: 'dim-targetSessionSync',
        },
        h('span', { className: 'dim-targetSessionSyncCopy' },
          h('strong', null, target.name || target.targetId),
          h('small', null, target.kind)),
        h(RowCheckbox, {
          checked: selectedTargets.includes(target.targetId),
          disabled: saving,
          label: target.targetId,
          onChange: (event) => toggleTarget(target.targetId, event.target.checked),
        })))),
    feedback ? h('p', {
      className: 'dim-targetFeedback',
      role: 'status',
      'data-tone': feedback === '已保存' ? 'success' : 'error',
    }, feedback) : null);
}

export function WorkspaceBindingSettingsPage({ account, rpcCall }) {
  const { phase, error, load, workspaces, directories, allWorkspaces, catalog, saving, feedback, save } = useNotificationConfig({ account, rpcCall });
  const [directoryDraft, setDirectoryDraft] = React.useState('');
  const [workspaceDraft, setWorkspaceDraft] = React.useState('');

  const toggleAllWorkspaces = (checked) => {
    void save({ all: checked });
  };

  const addWorkspace = () => {
    const path = workspaceDraft.trim();
    if (!path || workspaces.includes(path)) return;
    void save({ workspaces: [...workspaces, path] });
    setWorkspaceDraft('');
  };

  const removeWorkspace = (path) => {
    void save({ workspaces: workspaces.filter((entry) => entry !== path) });
  };

  const addDirectory = () => {
    const path = directoryDraft.trim();
    if (!path || !isBindableDirectory(path) || directories.includes(path)) return;
    void save({ directories: [...directories, path] });
    setDirectoryDraft('');
  };

  const removeDirectory = (path) => {
    void save({ directories: directories.filter((entry) => entry !== path) });
  };

  if (phase === 'loading') {
    return h('div', { className: 'dim-deliveryState', 'aria-busy': 'true' }, '正在读取通知设置…');
  }
  if (phase === 'error') {
    return h('div', { className: 'dim-deliveryState', role: 'alert' },
      h('p', null, error),
      h(Button, { onClick: () => void load() }, '重新读取'));
  }

  const boundSet = new Set(workspaces);
  const available = catalog.filter((entry) => entry?.path && !boundSet.has(entry.path));

  return h('section', { className: 'dim-deliveryTargets' },
    h('div', { className: 'dim-deliverySectionHeading' },
      h('div', null,
        h('h3', null, '绑定工作区'),
        h('p', null, '从工作区列表或文件夹路径绑定；文件夹会自动覆盖其下后续新建的工作区。'))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '绑定工作区')),
        h('p', null, '绑定后，这些工作区里新开的会话（网页、桌面、命令行、子代理）也会自动通知，不必再次配置；过程卡片仍只出现在机器人自己创建的会话里。')),
      // 「全部工作区」开关：勾上后无需逐条绑定——所有工作区（含 ssh:// 远端
      // 与以后新建的）都发通知，IM 里也能切换到任意工作区。精确/文件夹列表
      // 仍然可用，便于之后关掉开关时直接接管。
      h('label', { className: 'dim-targetSessionSync' },
        h('span', { className: 'dim-targetSessionSyncCopy' },
          h('strong', null, '全部工作区'),
          h('small', null, '绑定全部工作区：所有工作区（含以后新建的与 ssh:// 远端）都发通知，IM 里也可切换到任意工作区。')),
        h(RowCheckbox, {
          checked: allWorkspaces,
          disabled: saving,
          label: '全部工作区',
          onChange: (event) => toggleAllWorkspaces(event.target.checked),
        })),
      available.length > 0
        ? h('div', { className: 'dim-targetFormGrid' },
            h('label', { className: 'dim-targetField' },
              h('span', null, '从工作区列表添加'),
              h('select', {
                value: workspaceDraft,
                disabled: saving,
                onChange: (event) => setWorkspaceDraft(event.target.value),
              },
              h('option', { value: '' }, '选择工作区'),
              available.map((entry) => h('option', { key: entry.path, value: entry.path },
                `${entry.title || entry.path} · ${entry.path}`)))))
        : null,
      h('div', { className: 'dim-targetFormGrid' },
        h('label', { className: 'dim-targetField' },
          h('span', null, '文件夹路径（自动覆盖其下工作区，支持 /本地/绝对路径 或 ssh://别名/远端/绝对/路径）'),
          h('input', {
            value: directoryDraft,
            disabled: saving,
            placeholder: '文件夹路径示例：/code/www/my/github 或 ssh://win/D:/code/www',
            spellCheck: false,
            onChange: (event) => setDirectoryDraft(event.target.value),
          }))),
      h('div', { className: 'dim-targetFormActions' },
        available.length > 0
          ? h(Button, { onClick: addWorkspace, disabled: saving || !workspaceDraft }, '添加选中工作区')
          : null,
        h(Button, { onClick: addDirectory, disabled: saving || !directoryDraft.trim() }, '添加文件夹')),
      workspaces.length > 0
        ? h('ul', { className: 'dim-targetList' }, workspaces.map((path) => h('li', {
            key: path,
            className: 'dim-targetRow',
          },
          h('div', { className: 'dim-targetSummary' },
            h('div', { className: 'dim-targetTitle' }, h('strong', null, path)),
            h('small', null, '精确绑定')),
          h('div', { className: 'dim-targetActions' },
            h(Button, { kind: 'danger', onClick: () => removeWorkspace(path), disabled: saving }, '移除')))))
        : null,
      directories.length > 0
        ? h('ul', { className: 'dim-targetList' }, directories.map((path) => h('li', {
            key: path,
            className: 'dim-targetRow',
          },
          h('div', { className: 'dim-targetSummary' },
            h('div', { className: 'dim-targetTitle' }, h('strong', null, path)),
            h('small', null, '文件夹绑定：其下所有工作区')),
          h('div', { className: 'dim-targetActions' },
            h(Button, { kind: 'danger', onClick: () => removeDirectory(path), disabled: saving }, '移除')))))
        : null,
      // 「全部工作区」关闭且两个列表都为空时才提示空态：勾上 all 已经是
      // 一种有效绑定，不算「尚未绑定」。
      !allWorkspaces && workspaces.length === 0 && directories.length === 0
        ? h('p', { className: 'dim-deliveryState' }, '尚未绑定任何工作区；未绑定时不会发送通知。')
        : null),
    feedback ? h('p', {
      className: 'dim-targetFeedback',
      role: 'status',
      'data-tone': feedback === '已保存' ? 'success' : 'error',
    }, feedback) : null);
}
