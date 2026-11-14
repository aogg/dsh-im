// English translations (queue receipt area). Keys are exact Chinese literals passed to t().
export default {
  '插话发送': 'Send as guidance',
  '停止当前并立即运行': 'Stop current and run now',
  '{seconds} 秒': '{seconds}s',
  '{minutes} 分 {seconds} 秒': '{minutes}m {seconds}s',
  '{hours} 小时 {minutes} 分': '{hours}h {minutes}m',
  '消息已排队': 'Message queued',
  '本话题排队：第 {position} 条 / 共 {total} 条': 'Queued in this topic: #{position} of {total}',
  '当前任务：{task}': 'Current task: {task}',
  '当前任务：{task}（已运行 {elapsed}）': 'Current task: {task} (running for {elapsed})',
  '消息预览：{preview}': 'Message preview: {preview}',
  '机器人：{name}': 'Bot: {name}',
  '工作区：{path}': 'Workspace: {path}',
  '排队时间：{time}': 'Queued at: {time}',
  '发送 /steer 内容 可插话；发送 /stop 可停止当前任务。':
    'Send /steer <guidance> to inject it; send /stop to stop the current task.',
  '已插话发送': 'Sent as guidance',
  '这条排队消息已作为补充指令注入当前运行回合。':
    'This queued message was injected into the running turn as additional guidance.',
  '排队消息已开始执行': 'Queued message started',
  '这条排队消息已开始执行，本轮回复会出现在当前对话中。':
    'This queued message has started; its reply will appear in this conversation.',
  '已停止当前任务，本条已开始执行': 'Current task stopped; this message has started',
  '任务已结束，本条会按排队顺序开始执行。':
    'The current task has ended; this message will start in queue order.',
  '这条排队消息仍在队列中，轮到它时会自动开始。':
    'This queued message is still waiting; it will start automatically when its turn comes.',
  '排队消息已取消': 'Queued message cancelled',
  '排队消息已过期': 'Queued message expired',
  '排队消息状态已变化。': 'The queued message state has changed.',
  '你没有权限操作这条排队消息。': 'You do not have permission to operate this queued message.',
  '机器人重启后这条排队消息已丢失，请重新发送。':
    'The bot restarted and this queued message was lost; please send it again.',
  '这条排队消息已开始执行，无法再插话。':
    'This queued message has already started and can no longer be injected.',
  '这条排队消息已在处理中，请稍候。':
    'This queued message is already being processed; please wait.',
  '当前任务正在等待你的回答或审批，请先处理后再操作。':
    'The current task is waiting for your answer or approval; handle it first.',
  '插话失败，本条会继续排队；请稍后重试。':
    'Injection failed; this message stays queued. Please try again later.',
  '本条前面还有 {count} 条排队消息，暂时无法直接运行；请先处理前序消息。':
    '{count} queued message(s) are ahead of this one, so it cannot run directly yet; handle the earlier messages first.',
  '无法停止当前任务，本条仍在排队；请稍后重试。':
    'Could not stop the current task; this message is still queued. Please try again later.',
  '当前没有正在运行的任务，本条会按排队顺序开始执行。':
    'No task is running now; this message will start in queue order.',
  '这条排队消息的操作无法识别，未执行任何操作。':
    'The operation for this queued message was not recognized; nothing was done.',
};
