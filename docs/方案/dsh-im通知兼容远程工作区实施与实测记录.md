# dsh-im 通知兼容远程工作区（ssh://）与宿主退出通知：实施与实测记录

日期：2026-11-03，Asia/Taipei（UTC+8）。

本次改动全部位于 dsh-im，版本 `5.8.1 → 5.8.2`。目标是补齐工作区事件通知的四个缺口：正常/异常消息无区分、非用户中断也发警告级、宿主被 kill/崩溃无通知路径、`directories` 只认本地路径导致 ssh:// 远程工作区会话永不通知。本文声明的范围即实现范围，两者一致；未声明的行为一律不变（IM 同步会话与 `header.origin === 'subagent'` 会话的排除原样保留）。

## 支持矩阵

通知绑定（`notification.workspaces` 精确条目与 `notification.directories` 前缀条目）按下表解释。规则是「配置里写什么就匹配什么」：未配置的形态不通知，这是明确降级，不做静默兜底。

| 工作区形态 | 是否通知 | 说明 |
| --- | --- | --- |
| `/code/www` 及其子目录下的本地工作区 | 通知 | 本地绝对路径前缀匹配，行为与旧版一致 |
| `ssh://<别名>/<远端绝对路径>` 工作区（如 `ssh://win/D:/code/www/my/proj`） | 通知 | 本次新增：目录绑定 `ssh://win/D:/code/www` 覆盖其下全部远端工作区 |
| `/app/cache`、`/root`、`/data` 等未配置前缀 | 不通知 | 未绑定不投递；需要通知请显式加入绑定，不会自动放开 |
| 其他 scheme（`file://`、`sftp://` 等） | 不通知 | 只有 `ssh://` 被识别为远程键；其他 scheme 按本地路径解释，永远匹配不到远程会话 |
| `ssh://` 无主机名（如 `ssh:///code/www`） | 配置被拒绝 | 保存时校验失败（`invalid-notification`），不允许静默收下 |
| 相对路径 | 配置被拒绝 | 与旧版一致 |
| IM 同步目标会话、`header.origin === 'subagent'` 会话 | 不通知 | 本次不动，维持既有排除 |

## 匹配规则（`normalizeBindingPath` 的准确机制）

`src/channels/shared/workspace-binding.mjs` 的 `normalizeBindingPath()` 是唯一比较口径：

1. 条目先 `trim()`；若匹配 `^ssh://<主机名>/<路径>$`（scheme 大小写不敏感），按远程键处理：反斜杠折叠为 `/`、去掉末尾 `/`、主机名与路径大小写原样保留，得到形如 `ssh://win/D:/code/www` 的比较键。
2. 其余条目仍走本地 `resolve()` 并去掉末尾平台分隔符，与旧版行为一致。
3. `workspaces` 精确条目按比较键全等命中；`directories` 前缀条目命中规则为「键相等，或键以 `目录 + 分隔符` 开头」——本地目录用平台分隔符 `sep`，`ssh://` 目录固定用 `/`（Linux 宿主匹配 Windows 远端的 `D:/...` 也用 `/`，与宿主平台无关）。
4. 远程键不做大小写折叠：别名与远端路径按配置原样比较，`ssh://Win/...` 与 `ssh://win/...` 是两个键。
5. `bot-workspace-store.mjs` 的 `normalizeNotificationPaths()` 保存时校验：本地条目必须 `isAbsolute`；`ssh://` 条目必须带主机名与非空路径；两者共用同一比较键归一化，保存值即比较键。

## severity 分级与消息首行

通知正文首行统一为「图标 + 标签 + 一句话摘要」，详情字段保持既有骨架（`completedText`/`failureText` 只改首行前缀与标签，`工作区/会话/Session ID/首条提示词/本条提示词/时间/耗时/原因` 等字段不变）：

| 事件 | severity | 消息首行 |
| --- | --- | --- |
| `turn/end` reason=completed | success | `✅[完成] 任务完成` |
| reason=error / blocked / max-tokens | warning | `⚠️[异常] 任务异常结束` |
| reason=interrupted / aborted（非用户原因） | info | `ℹ️[信息] 任务已中断` |
| aborted 且 reason.kind=user | — | 保持静默，不发送 |
| shutdown | info | `🛑[停止] DSH 宿主已停止` |
| crash | error | `❌[致命] 上次宿主异常退出（疑似 kill/崩溃）` |
| startup | — | `🚀 DSH 已启动`（维持原语义） |
| question | — | 交互提问卡（维持原语义） |

本期不做「按 severity 静音」的配置项（见文末后续项）。

## 宿主退出与崩溃路径

- **SIGTERM/SIGINT 处理**（`plugin-src/host/host-lifecycle.mjs` 的 `installHostExitNotice`）：先写干净退出标记文件，再尽力发送 `🛑[停止]` 通知；两步合计受约 3 秒硬上限（`EXIT_NOTICE_DEADLINE_MS = 3000`）约束，发完或超时即 `process.exit(0)`。因为新增信号监听后 Node 不再按默认行为终止进程，处理器必须自行退出，容器 stop/restart 不会被 IM 投递拖住。
- **心跳**（`startHostHeartbeat`）：每 30 秒把 `{version, bootId, pid, startedAt, updatedAt}` 写入 `<dshHome>/integrations/dsh-im/host-heartbeat.json`；定时器 unref，插件卸载即清理。首次写入延迟一个周期（30 秒），保证启动对账先读到上一次启动的心跳。
- **启动对账**（`reconcileHostCrashNotice`）：激活时先读干净退出标记（读后即删，防旧标记掩盖新崩溃）与心跳。判定「上次宿主异常退出」的充要条件是：心跳存在且可解析、其 `bootId` ≠ 本次 `bootId`、且没有 `bootId` 与该心跳匹配的干净退出标记。命中后发送 `❌[致命]` 通知给勾选 crash 事件的机器人，随后删除过期心跳，同一启动内不重复发。心跳缺失、内容损坏、标记匹配任一情况都明确判为「无可认领的崩溃」，不猜测、不发通知（损坏时记 warning 日志）。
- **事件键**：`NOTIFICATION_EVENTS` 增加 `shutdown` 与 `crash`。两者与 `startup` 同为宿主级事件（与工作区无关，按机器人勾选生效），遵循同一「纯增量键不 bump 文档版本」策略：`NOTIFICATION_DOCUMENT_VERSION` 保持 `6`；存量文档缺这两个键时读回为 `true`（缺省补齐），只有显式写 `false` 才关闭。这个缺省决定同时记录在 CHANGELOG。

## 防轰炸

> 5.8.51 起本节实现已被替换：原来的「令牌桶 + 同错误合并」是**丢弃式**限流（配额不足就丢掉通知，只有一行 debug），与「通知不能丢」直接冲突。现在改为**投递队列**，详见 CHANGELOG `[5.8.51]` 与 `plugin-src/host/notification-queue.mjs` 的文件头注释。

保留既有 `${sessionId}:${turn}:${event}` 幂等去重（LRU 2000 条，防重复投递，不是限流）之外：

- **投递队列**：每个 `(botId, targetId)` 一条队列；同一会话内严格 FIFO，跨会话按「该会话最近一次入队」倒序（最新优先）；
- **有界**：每目标排队上限默认 1000 条，溢出丢**全局入队序号最旧**的那条，并对该目标每个溢出窗口只告警一次；
- **节奏（技术底线）**：同一 `(bot,target)` 两条之间最小间隔默认 1000ms，定时器 unref；间隔期间积压不回退、不丢弃；
- **关闭**：宿主停止时尽力 3 秒排空，超时未发完的记一条带剩余条数与每会话条数摘要的 warn，不静默丢弃；
- **宿主级通知**（启动/停止/异常退出）不入队，直接发送（进程即将退出，排队等于丢）；
- **配置**：插件配置 `notificationLimits`（如 `{ "notificationLimits": { "queueMaxPerTarget": 1000, "queueMinIntervalMs": 1000, "errorMergeMs": 0 } }`），未配置走默认值；旧键 `perMinute` 仍解析但已不生效（读到记一条 debug）；`errorMergeMs` 默认 0（关闭），显式配置 >0 才恢复同错误合并；
- **观测**：`targets` 为空时记录 debug 日志（含工作区与事件名）；溢出丢弃、关闭超时、发送失败都有明确日志，不再静默。

## 配置示例

`/root/.dsh/integrations/dsh-feishu/workspaces.json`（各渠道同名文件，路径模式一致）中给机器人的通知绑定增加 ssh:// 目录：

```json
{
  "version": 6,
  "notifications": {
    "feishu_bot_1": {
      "events": {
        "completed": true,
        "failed": true,
        "question": true,
        "startup": true,
        "shutdown": true,
        "crash": true
      },
      "workspaces": [],
      "directories": [
        "/code/www",
        "ssh://win/D:/code/www"
      ],
      "targets": ["ou_target_1"]
    }
  }
}
```

- `ssh://win/D:/code/www` 覆盖远端 `D:/code/www` 下所有（含后续新建的）工作区；Windows 远端路径用 `/` 或 `\` 均可，保存时统一折叠为 `/`。
- 存量配置没有 `shutdown`/`crash` 键时不用手工补：读回按 `true` 生效；Web 设置页保存一次后才会显式落盘。
- Web 界面「绑定工作区」页签的文件夹输入框同样接受 ssh:// 形式；接口仍是既有 `/api/dsh-im` 管理入口，无新增后端路由。

## 改动文件清单

- `src/channels/shared/workspace-binding.mjs`：ssh:// 比较键与远程目录 `/` 前缀匹配。
- `src/channels/shared/bot-workspace-store.mjs`：`NOTIFICATION_EVENTS` 增加 `shutdown`/`crash`（缺省 true 的读回语义，文档版本保持 6）；绑定条目接受 ssh:// 形式。
- `plugin-src/host/notification-queue.mjs`（5.8.51 替换掉最初的 `notification-guards.mjs` 令牌桶）：投递队列（顺序 / 上限 / 节流 / 排空）。
- `plugin-src/host/workspace-notifier.mjs`：severity 分级、消息首行标签、`shutdownNoticeText`/`crashNoticeText`/`sendHostEventNotice`、守卫接线、空 targets/被拦截 debug 日志。
- `plugin-src/host/host-lifecycle.mjs`（新增）：心跳、干净退出标记、启动对账、SIGTERM/SIGINT 处理。
- `plugin-src/host/delivery-service.mjs`：`listStartupNotificationTargets(event)` 支持宿主级事件参数（默认 `startup`，行为不变）。
- `plugin-src/host/index.mjs`：接线守卫与宿主生命周期安装器（可注入、沿用 ctx.effect 清理模式）。
- `plugin-src/client/notification-settings.js`：`shutdown`/`crash` 开关、ssh:// 目录输入校验。
- `plugin-src/client/i18n.js`、`plugin-src/client/i18n-ru.js`：新增文案的英文与俄文条目（仓库客户端语言 = 英文默认词典 + 俄文，无其他语言文件）。
- `test/workspace-notification.test.mjs`、`test/host-lifecycle.test.mjs`（新增）、`test/host-startup-notice.test.mjs`、`test/client-notification-settings.test.mjs`：用例更新与新增。
- `package.json`（5.8.2）、`CHANGELOG.md`。

## 测试与验证证据

- `node --test test/workspace-notification.test.mjs test/host-lifecycle.test.mjs test/host-startup-notice.test.mjs test/client-notification-settings.test.mjs test/client-i18n-ru.test.mjs`：全部通过（通过/失败数见交付报告；覆盖 severity 全表、shutdown/crash 事件键与缺省补 true、心跳对账四象限、令牌桶与同错误合并、ssh:// 目录匹配、存量配置缺键补齐）。
- 导出树 `npm test` 冒烟 + `npm run build` + `npm pack` + `node scripts/verify-package.mjs` 全部通过（见交付报告）。
- 真机通知发送未验证：本会话禁止重启 dsh，新通知路径要等 lead 重启宿主后才会生效；因此「实际收到 🛑/❌ 通知」不在本次实测范围内，属重启后观察项。

## 是否需要重启 / 刷新

- **需要手动重启 dsh**：本次改动全部在宿主端与客户端构建产物中，安装新版本后必须重启 dsh 才能加载新的通知逻辑（按规范本次不重启，由 lead 审核后统一执行）。
- **需要刷新 Web 界面**：客户端设置页（事件通知两个新开关、文件夹输入提示）打包在 `lib/client.js`，重启后刷新（必要时强制刷新）管理页面即可看到。
