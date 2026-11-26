// English translations (workspace switch area).
// Keys are the exact Chinese literals passed to t() by workspace-command.mjs.
export default {
  '本话题': 'this topic',
  '本私聊': 'this private chat',
  '已切换工作区：{from} → {to}': 'Workspace switched: {from} → {to}',
  '已切换工作区：{to}': 'Workspace switched: {to}',
  '影响范围：仅{scope}。其他话题的对话不受影响，继续在各自目录里进行。':
    'Scope: {scope} only. Other topics are unaffected and keep running in their own directories.',
  '{scope}下一条消息将新建会话（使用新目录）。':
    'Your next message in {scope} starts a new Session in the new directory.',
  '{scope}下一条消息继续使用刚绑定的会话。':
    'Your next message in {scope} keeps using the Session just bound.',
  '下一条消息使用的模型：{model}': 'Model for your next message: {model}',
  '（该工作区保存的模型）': ' (saved for this workspace)',
  '（思考强度：{effort}）': ' (reasoning effort: {effort})',
  '下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）':
    'Model for your next message: unavailable (the Harness default is used)',
};
