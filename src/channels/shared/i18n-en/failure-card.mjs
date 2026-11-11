// English translations (failure receipt area). Keys are exact Chinese literals passed to t().
export default {
  '重发': 'Resend',
  '任务过程': 'Task progress',
  '查看状态': 'View status',
  '停止': 'Stop',
  '⚠️ 这条消息没有顺利完成': '⚠️ This message did not finish cleanly',
  '点「重发」会把这条消息重新提交；当前任务仍在运行，重发会先排队（不会同时跑两份）。':
    'Resend submits this message again; while the current task is still running it queues first (it never runs twice at once).',
  '点「重发」会立即重新提交这条消息。': 'Resend submits this message again right away.',
  '原消息包含图片或文件，无法一键重发；请重新发送这条消息。':
    'The original message carried images or files, so it cannot be resent in one tap; please send it again.',
  '任务可能仍在后台运行：结果出来会自动推送到这里，也可点「任务过程」查看。':
    'The task may still be running in the background: its result will be pushed here, and 「Task progress」 shows what is pending.',
  '你没有权限操作这条消息。': 'You do not have permission to operate on this message.',
  '这条消息已失效，请重新发送。': 'This message is no longer valid; please send it again.',
  '已重新排队：当前任务结束后会接着执行。':
    'Queued again: it will run right after the current task ends.',
  '已重新提交，本轮结果会出现在当前对话中。':
    'Submitted again; the result will appear in this conversation.',
  '重发没有完成，请稍后重新发送这条消息。':
    'Resending did not complete; please send this message again later.',
  '任务仍在后台运行；结果出来会自动推送到这里。':
    'The task is still running in the background; its result will be pushed here.',
  '这条任务已经没有后台待推送的结果，可以点「查看状态」确认会话状态。':
    'This task has no result left to push; use 「View status」 to check the session.',
  '已发送当前状态。': 'Current status sent.',
  '已发送停止指令，任务正在停止。': 'Stop requested; the task is stopping.',
  '当前没有正在运行的任务，无需停止。': 'No task is running, so there is nothing to stop.',
  '暂时无法停止任务，请稍后重试或发送 /stop。':
    'The task could not be stopped; try again later or send /stop.',
  '这条消息的操作无法识别，未执行任何操作。':
    'That action on this message is not supported; nothing was changed.',
  '任务仍在后台运行：共 {count} 条待推送结果。':
    'The task is still running in the background: {count} pending result(s).',
  '后台监视已持续 {elapsed}。': 'Background watching has been running for {elapsed}.',
  '结果推送已尝试 {attempts} 次，仍在重试。':
    'The result push has been attempted {attempts} time(s) and is still retrying.',
  '结果出来会自动推送到这里，也可以发送 /stop 停止任务。':
    'The result will be pushed here automatically; send /stop to stop the task.',
};
