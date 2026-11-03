import * as React from 'react';

import { h } from './i18n.js';

const EVENT_OPTIONS = Object.freeze([
  Object.freeze({ key: 'completed', label: '任务完成', hint: '回合正常结束时发送最终回复' }),
  Object.freeze({ key: 'failed', label: '异常结束', hint: '出错、被阻断或中断时发送原因' }),
  Object.freeze({ key: 'question', label: '交互提问', hint: '需要补充信息时发到聊天，可直接回复作答' }),
  Object.freeze({ key: 'startup', label: 'DSH 启动', hint: 'DSH 宿主启动完成后通知（与工作区无关，按机器人勾选生效）' }),
  Object.freeze({ key: 'shutdown', label: 'DSH 停止', hint: 'DSH 宿主收到停止信号（SIGTERM/SIGINT）时尽力补发通知' }),
  Object.freeze({ key: 'crash', label: '异常退出', hint: '上次宿主未干净退出（疑似 kill/崩溃）时在下次启动补发通知' }),
]);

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

function Button({ children, kind = 'secondary', ...props }) {
  return h('button', {
    ...props,
    type: props.type ?? 'button',
    className: 'dim-deliveryButton',
    'data-kind': kind,
  }, children);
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
    completed: false, failed: false, question: false, startup: false, shutdown: false, crash: false,
  });
  const [workspaces, setWorkspaces] = React.useState([]);
  const [directories, setDirectories] = React.useState([]);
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
        completed: false, failed: false, question: false, startup: false, shutdown: false, crash: false,
        ...(config.events ?? {}),
      });
      setWorkspaces(Array.isArray(config.workspaces) ? config.workspaces : []);
      setDirectories(Array.isArray(config.directories) ? config.directories : []);
      setSelectedTargets(Array.isArray(config.targets) ? config.targets : []);
      setTargets(Array.isArray(settings?.targets) ? settings.targets : []);
      setCatalog(Array.isArray(listed) ? listed : []);
      setPhase('ready');
    } catch (caught) {
      if (!mounted.current) return;
      setError(caught?.message || '无法读取通知设置，请稍后重试。');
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
          targets: next.targets ?? selectedTargets,
        },
      });
      if (next.events) setEvents(next.events);
      if (next.workspaces) setWorkspaces(next.workspaces);
      if (next.directories) setDirectories(next.directories);
      if (next.targets) setSelectedTargets(next.targets);
      setFeedback('已保存');
    } catch (caught) {
      setFeedback(caught?.message || '保存失败，请稍后重试。');
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const states = { phase, error, load, events, workspaces, directories, selectedTargets, targets, catalog, saving, feedback, save };
  // Each page re-renders on every state slot it reads.
  return states;
}

export function NotificationSettingsPage({ account, rpcCall }) {
  const { phase, error, load, events, selectedTargets, targets, saving, feedback, save } = useNotificationConfig({ account, rpcCall });

  const toggleEvent = (key, enabled) => {
    const next = { ...events, [key]: enabled };
    void save({ events: next });
  };

  const toggleTarget = (targetId, checked) => {
    const next = checked
      ? [...new Set([...selectedTargets, targetId])]
      : selectedTargets.filter((entry) => entry !== targetId);
    void save({ targets: next });
  };

  if (phase === 'loading') {
    return h('div', { className: 'dim-deliveryState', 'aria-busy': 'true' }, '正在读取通知设置…');
  }
  if (phase === 'error') {
    return h('div', { className: 'dim-deliveryState', role: 'alert' },
      h('p', null, error),
      h(Button, { onClick: () => void load() }, '重新读取'));
  }

  return h('section', { className: 'dim-deliveryTargets' },
    h('div', { className: 'dim-deliverySectionHeading' },
      h('div', null,
        h('h3', null, '事件通知'),
        h('p', null, '这个机器人除了聊天，也可以把绑定工作区里的任务进展发到这里。可多选，也可只开其中一种。'))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '通知事件'))),
      EVENT_OPTIONS.map((option) => h('label', { key: option.key, className: 'dim-targetSessionSync' },
        h('span', { className: 'dim-targetSessionSyncCopy' },
          h('strong', null, option.label),
          h('small', null, option.hint)),
        h('input', {
          type: 'checkbox',
          checked: events[option.key] === true,
          disabled: saving,
          onChange: (event) => toggleEvent(option.key, event.target.checked),
          'aria-label': option.label,
        })))),
    h('section', { className: 'dim-targetRow' },
      h('div', { className: 'dim-targetSummary' },
        h('div', { className: 'dim-targetTitle' }, h('strong', null, '接收目标')),
        h('p', null, '不勾选时发送给该机器人的全部投递目标。'))),
    targets.length === 0
      ? h('p', { className: 'dim-deliveryState' }, '还没有投递目标；先在「投递设置」里新建一个。')
      : h('div', { className: 'dim-targetList' }, targets.map((target) => h('label', {
          key: target.targetId,
          className: 'dim-targetSessionSync',
        },
        h('span', { className: 'dim-targetSessionSyncCopy' },
          h('strong', null, target.name || target.targetId),
          h('small', null, target.kind)),
        h('input', {
          type: 'checkbox',
          checked: selectedTargets.includes(target.targetId),
          disabled: saving,
          onChange: (event) => toggleTarget(target.targetId, event.target.checked),
          'aria-label': target.targetId,
        })))),
    feedback ? h('p', {
      className: 'dim-targetFeedback',
      role: 'status',
      'data-tone': feedback === '已保存' ? 'success' : 'error',
    }, feedback) : null);
}

export function WorkspaceBindingSettingsPage({ account, rpcCall }) {
  const { phase, error, load, workspaces, directories, catalog, saving, feedback, save } = useNotificationConfig({ account, rpcCall });
  const [directoryDraft, setDirectoryDraft] = React.useState('');
  const [workspaceDraft, setWorkspaceDraft] = React.useState('');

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
        h('p', null, '绑定后，这些工作区里新开的会话也会自动通知，不必再次配置。')),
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
      workspaces.length === 0 && directories.length === 0
        ? h('p', { className: 'dim-deliveryState' }, '尚未绑定任何工作区；未绑定时不会发送通知。')
        : null),
    feedback ? h('p', {
      className: 'dim-targetFeedback',
      role: 'status',
      'data-tone': feedback === '已保存' ? 'success' : 'error',
    }, feedback) : null);
}
