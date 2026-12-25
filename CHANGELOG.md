# Changelog / 更新日志

本文件记录 dsh-im 各正式版本的重要变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

This file records the notable changes in each dsh-im release. Its format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and its versions follow [Semantic Versioning](https://semver.org/lang/zh-CN/).

## [5.8.56] - 2026-12-25

### Changed / 变更（dsh-rs 宿主兼容）

- **dsh-rs（deepseek-harness-rs `0.1.3-alpha.38`）宿主兼容**：`engines.dsh` 由
  `">=0.2.0-rc.2"` 扩为 `">=0.1.3-alpha.38 <0.1.4 || >=0.2.0-rc.2"`。dsh-rs 是 Rust 宿主的
  独立版本线（`0.1.3-alpha.N`），其预检同样由 `engines.dsh` 单独决定；新范围的下界
  `>=0.1.3-alpha.38 <0.1.4` 只放行 dsh-rs `0.1.3-alpha.38` 及其后续补丁构建，不会把 JS 宿主
  的旧 `0.1.3-alpha.x`（v4.x 时代基线）与 `0.2.0-rc.1` 重新放行。JS 宿主 `0.2.0-rc.2`、
  `0.2.1-rc.2`、`0.2.2-rc.5`、`0.3.0-rc.1` 的判定结果与旧范围完全一致（并集只增不减）。
  新增 `test/host-manifest-compat.test.mjs`：在 includePrerelease（JS 宿主实测语义）与默认
  SemVer 规则（Rust 宿主 semver crate 语义）下分别断言上述收放行为。
- **`dsh.compatibility.dshReleases` 补记 `"0.1.3-alpha.38": "compatible"`**（该字段仅作声明，
  两代宿主预检都不读取）。
- **安装形态说明**：dsh-rs 官方安装器（`dsh plugin --profile <name> add
  github:owner/repo#<commit>`）当前仅安装纯 Web 插件——要求 `dsh.client.platform=web` 且
  `exports["./client"]` 存在；声明了 Node Host bundle 的插件只安装其 Web client，
  Host 侧服务不在 Rust 宿主内执行。dsh-im 满足纯 Web client 要求（`lib/client.js`
  自包含单文件 ≈1.93MiB，低于 2MiB 上限），可安装进 dsh-rs web profile 作为客户端面板；
  渠道机器人等 Host 侧服务仍需 JS 宿主（`@deepseek-ai/dsh` 0.2.x / 0.3.x）承载。
  `dsh.client.inject` 无需调整：未知注入包名在两代宿主上都会被静默跳过。

## [5.8.55] - 2026-12-13

### Changed / 变更（DSH 0.3 兼容）

- **DSH 0.3.0-rc.1 兼容**（对应升级指南 `v0.2.2-rc.2/cordis-root-and-intercept-metadata`）：
  Cordis 4.2（DSH 0.3）把根上下文从 `ctx.root` 挪到 `Symbol.for('cordis.root')`，直接读
  `ctx.root` 会抛 `cannot get property "root" without inject`，插件在 0.3 下激活即失败。
  新增 `plugin-src/host/root-scope.mjs` 的 `rootScope(ctx)`（移植上游
  @xmanrui/dsh-im 5.14.0 的同名适配），并把全部根上下文读取改为它：
  `index.mjs`（通知器/会话同步 inputScope、完成总结技能注册表）、`harness-connection.mjs`、
  `harness-peer.mjs`、`modern-harness-api.mjs`、`workspace-notifier.mjs`、
  `session-sync-coordinator.mjs`。DSH 0.2.2 行为不变（符号缺失时仍回退 `ctx.root`/自身）。
- **模型目录远端双命名空间**（对应 `v0.2.3-alpha.3/models-remote`）：DSH 0.3 把模型目录从
  `session.modelCatalog` 挪到 `models.catalog`。首次调用先试新命名空间，失败回退旧拼法；
  回退成功才固定旧命名空间（此后每宿主只探测一次），回退也失败则不固定、抛**首次探测**的
  错误（0.3 宿主上那才是真实原因），下次调用重走探测，设置页模型列表与机器人模型选择在
  0.2.2 与 0.3.0 上都能读取。
- **元数据与预检**（对应 0.2.2-rc.5 / 0.3.0-rc.1 的 `@deepseek-ai/dsh-app-boot`
  `evaluatePluginCompatibility`）：新增 `engines.dsh: ">=0.2.0-rc.2"`（0.3 起预检由
  `engines.dsh` 单独决定，缺失时回退 peers，两代运行时规则一致）；`dsh.compatibility`
  补记 `0.2.2-rc.5` 与 `0.3.0-rc.1`（该字段两代预检都不读，仅作声明）。
- **client 依赖声明对齐**（对应 `v0.2.3-alpha.2/client-packages-dynamic-plugins`）：
  `dsh.client.inject` 移除不存在的 `@deepseek-ai/dsh-client-runtime` 与已改为
  `immediately` 动态包的 `@deepseek-ai/dsh-client-ui-slots`，补上
  `@deepseek-ai/dsh-client-ui-renderer` 与 `@deepseek-ai/dsh-client-ui-workspace`
  （与上游 5.14.0 一致；未知包名在新旧宿主上都会被静默跳过，此处只影响加载顺序声明）。

## [5.8.54] - 2026-12-11

### Added / 新增

- **插话状态回执**：插话（busy 模式自动插话与显式 `/steer`）不再「提交即完成」。提交被服务端接受后
  立刻回复原消息「已收到插话，已加入当前任务，将在下一步执行。」，表情保持排队态（飞书 OnIt / 其余渠道 👀）；
  只有观察到 `user/message` 事件里 `data.source.rpcId` 等于本次提交的 inputRpcId（说明运行中的回合真的
  读走了这条补充指令）才切成完成态（飞书 DONE、👀 渠道换 ✅/✔），完成不再发第二条文字。
- **终止/失败说明**：回合以 aborted / cancelled / stopped 或 error / failed 结束、而插话尚未被消费时，
  回一条说明（停止：「本轮任务已停止，插话已保留，将在新一轮继续执行。」；失败：「本轮任务失败，插话已
  保留，将在新一轮继续执行。」），表情**继续排队**，等新一轮真正取走它再切完成。同一 session + turn
  只发一条，多条插话共用一条说明。
- **超时清理**：30 分钟既没有消费事件也没有后续回合时清掉表情（不发消息）并记
  `steer-receipt-expired` 日志，避免永久挂着一个「排队中」的表情。
- 新增 `src/channels/shared/steer-receipts.mjs`（登记表 + 事件判定 + 定时清理 + 重连补扫），中/英/俄三套文案。

### Changed / 变更（三段时序与排队卡插话回执）

- **插话回执改为严格三段时序**：① 发起 steer RPC **之前**先回复原消息「已收到插话请求，正在加入
  当前任务队列。」（此时不再宣称「已加入」）；② RPC 返回接受、确认进入 inbox next-step **之后**
  才给原消息挂 👀（飞书 OnIt / 其它渠道 👀）；③ 观察到 rpcId 匹配的 `user/message` 才把 👀 换成
  完成态。接受本身不再发第二条文字（原「已收到插话，已加入当前任务，将在下一步执行。」文案移除）。
- **失败分支补发说明**：RPC 未接受 → 保留既有排队回执并补一条「插话未能加入当前任务队列，已改为
  排队。」，消息进入排队态（👀）；RPC 抛错 / 会话已归档或不存在 → 补一条「插话加入任务队列失败：
  <可读原因>。」并置失败表情（不留 👀、不重新入队）；用户 /stop 打断提交本身仍只清表情不追发文案。
  回合停止/失败且未消费时的「插话已保留」说明、30 分钟清理、同回合去重均不变。
- **排队卡「插入当前任务」也登记回执**：飞书 `#handleQueueCardPress` 与共用桥 `#handleQueuedMessagePress`
  的 `steer:` 都传 `onSteerAccepted`，用排队消息自己的 id 登记，消费时才切完成（用户此前看到的
  「回合完成才有表情」正是队列链在前一回合结束时顺带 DONE）。用户可见反馈沿用排队卡：接受后卡片
  变「已插话发送」，未接受时保持既有「任务已结束，本条会按排队顺序开始执行。」。
- **一条消息只有一个表情结算者**：队列链（飞书 `#enqueueMessage` 的 DONE、共用桥 `#enqueueMessage`
  skip 分支的 `clear()`）与共用桥 `accept()` 的收尾都先查 `SteerReceiptTracker.isTracked(messageId)`，
  被回执表接管时跳过；回执表先结算时句柄已终态，晚到的结算为 no-op。
- **表情延迟启动**：`status-reaction.mjs` 新增 `deferStart` + `start()`（幂等、终态后 no-op）。只有
  「模式 = 插话」的消息使用延迟句柄；排队模式、命令、审批、提问作答、批量输入、附件、引用消息以及
  Matrix 同发送者 lane、合并窗口、卡片按钮路径都在各自入口 `start()`，保持「到达即 👀」不变。

### Fixed / 修复

- **插话回执的结算竞态**：接受成功的 RPC 响应与「被消费」的 `user/message` mux 事件走两条通道、
  顺序无保证；事件早于登记到达时会被丢掉，表情要等 30 分钟超时才清理（表现为「表情永远不动」）。
  现在登记成功后立刻补扫一次有界会话历史（`session.history`，最多 100 条，只回放 `user/message`）：
  同一会话同一时刻只有一次读取，读取在途时的新登记只合并成一次「读完再补一遍」（每会话最多 3 遍），
  连续插话不会各读一次；读取失败只记 warn、不影响已成功的提交；与 mux 结算幂等（迟到事件不会
  二次结算，也不会误发「回合已停止」说明）。重连 `resume()` 与登记后补扫共用同一实现。

### Changed / 变更

- `HarnessClient.steerActiveTurn()` 返回值保持 boolean，新增可选 `options.onAccepted(info)`，在接受成功的
  那一刻回传 `{ accepted, sessionId, turn, promptRpcId, rpcId }`；`steerMessage()` 改为返回提交身份对象或
  `null`（调用点仍只判断真假）。`BusyMessageDispatcher.dispatch()` 在插话被接受时解析为 `{ steered: true }`，
  渠道据此跳过「提交即完成」的表情结算。
- 飞书复用已有全局 mux 订阅喂入登记表（不再新增订阅）；复用 `TextHarnessBridge` 的 7 个渠道仅在有待结算
  插话时按需订阅 mux、结清即退订，重连用 `session.history` 补扫 rpcId。
- 自动插话的接收文案由「已提交补充指令，Agent 会在下一步读取。」改为「已收到插话，已加入当前任务，将在
  下一步执行。」；显式 `/steer` 保持原有回复文本不变（不重复发第二条通知）。
- 钉钉、QQ、企业微信、企业微信应用、微信个人号等独立桥接渠道本次不改：仍为「提交即完成」的表情语义。

### Tests / 测试

- 新增 `test/channels/shared/steer-receipts.test.mjs`（25 条）与 `test/channels/feishu/steer-receipts.test.mjs`
  （7 条）：提交前文字早于 RPC 且接受前无表情、接受后才有 👀、未接受回落说明仍排队、抛错补发原因并置
  失败表情；接收文案、提交瞬间不完成、rpcId 匹配转完成、abort/error 说明与表情保持、后续消费转完成、
  同回合去重、30 分钟清理、重连补扫、队列回落路径不变、无事件流/无 rpcId 时退回旧行为、显式 `/steer`
  一致、中英俄文案；**结算竞态**（消费事件早于登记 → 登记后补扫立即切完成、迟到事件不重复结算、
  不误发停止说明）、同会话连续插话只合并成最多两次历史读取、历史读取失败只 warn。
- 扩展 `test/channels/feishu/queue-card.test.mjs` 与 `test/channels/telegram/queue-card.test.mjs` 各 2 条：
  排队卡「插入当前任务」登记回执后表情只由消费结算，队列链跳过该消息时不清/不结算；两种到达顺序
  （回执表先、队列链先）都只结算一次。
- 更新 `test/channels/shared/busy-message-bridges.test.mjs` 中自动插话接收文案断言（13 渠道共用路径）。
- 全量 `npm run check`（build + test + verify-package）通过，见本次交付说明。

### Docs / 文档

- 新增 `docs/方案/插话状态回执方案.md`：状态机、事件来源、失败分类、去重与超时、各渠道能力差异、与建议
  实现的差异（`onAccepted` 代替改返回值）。
- `package.json` 版本 5.8.53 → 5.8.54；`lib/` 产物由本次构建重新生成。

### English

- **Steer status receipts**: an accepted steer (busy-mode auto steer and explicit `/steer`) replies once to the
  original message ("Instruction received; it has joined the current task and will run at the next step.") and
  keeps its queued reaction (Feishu OnIt, 👀 elsewhere). The reaction only turns into the done state once the
  running turn consumes the submission (`user/message` whose `data.source.rpcId` matches the submitted input
  rpcId). Settling sends no second text.
- When a turn ends as aborted/cancelled/stopped or error/failed before the steer is consumed, one explanation is
  sent per session+turn ("This task was stopped/failed. Your instruction is kept and will run in the next turn.")
  and the queued reaction is kept until the next turn really consumes it.
- A receipt without any consumption event expires after 30 minutes: the reaction is cleared (no text) and
  `steer-receipt-expired` is logged.
- Feishu reuses its existing global event-mux watcher; the channels built on `TextHarnessBridge` subscribe only
  while a receipt is pending and reconnect-resync from `session.history`.
- **Settlement race fixed**: the accept response and the `user/message` consumption event travel different
  paths with no ordering guarantee. Registration now immediately rescans a bounded `session.history` (100
  messages, `user/message` only); reads are merged per session (one in flight plus at most one follow-up pass),
  a failed read only warns, and settlement stays idempotent (a late duplicate event never settles twice and
  never sends a stopped-turn notice). Reconnect `resume()` shares the same implementation.
- **Strict three-stage timing**: the original message is answered with "Instruction request received; it is
  being added to the current task." *before* the steer RPC, the 👀 (OnIt on Feishu) is attached only after the
  submission is accepted, and it becomes the done mark only when the running turn consumes it. Acceptance sends
  no second text. A rejected submission replies "The instruction could not join the current task; it has been
  queued instead." and stays queued; a thrown submission replies "The instruction could not be added to the task
  queue: <reason>." with an error mark and is never re-queued.
- The queued-message card's "steer into the current task" button now registers a receipt too: its mark settles on
  consumption instead of at the previous turn's end. One message has exactly one reaction settler — the queue
  chain and `accept()` check `SteerReceiptTracker.isTracked(messageId)` and stand down.
- `status-reaction.mjs` gained `deferStart` + `start()`; only steer-mode candidates defer, every other path
  (queue mode, commands, approvals, question answers, batch input, attachments, quotes, Matrix same-sender lane,
  coalescing window, card presses) keeps the arrival mark.
  DingTalk, QQ, WeCom, WeCom App and Weixin keep their previous "accepted means done" reaction behavior.

## [5.8.53] - 2026-12-04

### Added / 新增

- **单机器人启用/停用开关**：13 个能收发消息的渠道（飞书、微信个人号、钉钉、企业微信、企业微信应用、QQ、Slack、Telegram、Discord、WhatsApp、iMessage、邮箱、Matrix）的机器人卡片都带一个开关，默认启用；AI Office 没有机器人概念，不适用。停用只停本机连接，不删除凭据、配置、会话和平台侧机器人，同渠道其他机器人不受影响。
  - 字段落在各渠道 `config.json` 的机器人记录上（`bots[].enabled`，微信个人号为 `accounts[].enabled`，见下面的「English」段）；只有显式停用才落盘 `enabled: false`，缺字段等于启用，旧配置升级后形状不变、无需迁移。
  - 停用需二次确认（卡片内就地 `alertdialog`，文案说明「收不到新消息 + 进行中的回答会中断 + 凭据和会话保留」）；启用不需要确认。停用态状态点变灰、卡片降低饱和度、文案「已停用」，「检查连接 / 重试连接」「补全权限」置灰，「移除接入」保持可用。
  - 切换顺序固定为「先落盘、再停连接」：停连接失败时配置已是停用，下一轮建连会跳过它，最终一致；保存失败则文件没变，界面按返回值回滚并显示原因。
  - 新增管理端点 `bot.enabled.set`（`{ botId, enabled }`），由宿主 `plugin-src/host/channels/shared/startup.mjs` 统一拦截并返回渠道自己的 `connection.status`，界面用返回值立即渲染，不新增轮询。

### Behaviour change / 行为变更

- **建连与重连只针对启用的机器人**：各渠道控制器的 `initialize` 跳过停用机器人，并把「配置已停用但运行期仍有连接」的漂移主动停掉；`totals.configured` 改为只统计启用中的机器人，新增可选 `totals.disabled`；连接看护因此不会因为「停用一台」而永远认为少连一台、进入无限重试。
- **启动探测口径拆分**：`configured` 改为「配置文件里有没有机器人记录」，`botCount` 只算可建连数量，新增 `disabledCount`。全部停用的渠道照常创建 production，控制器不建任何连接，界面即时可读，重新启用不依赖懒加载；启动日志不再把停用写成「机器人数量 0」。
- **客户端计数同步**：共享卡片的 6 个渠道（Telegram、Discord、Slack、iMessage、邮箱、Matrix）与 7 个自建卡片渠道的「已连接 / 已配置」都只算启用的机器人，全部停用时显示「0 / 0 在线」，不出现告警色。「停用的机器人仍出现在投递目标选择里；实际发送时按 `bot-not-connected` 失败」，与方案文档一致。
- **运行期残留与设置保存**：停用期间改机器人设置（含别名、工作区、模型等）不会把它重新连起来；`reconnectBot` 对停用机器人返回 `bot-disabled`。Telegram 与邮箱的配置存储会与已存记录合并，启用时显式写 `enabled: true`，避免旧的 `enabled: false` 被合并复活。

### Tests / 测试

- 新增 `test/channels/shared/bot-enabled.test.mjs`：配置归一化保留显式停用且缺省不补键（Telegram + 飞书）、控制器只给启用的机器人建连且 `totals` 不误报、停用机器人不能经 `reconnectBot` 绕过开关、全部停用的渠道仍判为已配置（`botCount=0 / disabledCount=N`）、客户端快照保留停用态且不计入在线/已配置。
- 更新既有断言：钉钉客户端端点表新增 `setEnabled`；WhatsApp 连接检查失败文案改为按操作区分；卡片折叠按钮测试改为按 `aria-label` 精确定位（卡片头部新增了开关按钮）。
- 全量回归：`npm run build` 通过；`npm test` 5779 条，5777 通过、0 失败、2 跳过。**未做 e2e**（不启渠道、不连真实 IM、不下载浏览器），验收按方案文档第 7 节人工核对。

### Docs / 文档

- `README.md` / `README.en.md`：删除「不使用启用/停用开关」，拆成「渠道本身没有总开关」与「每台机器人各有开关、停用不影响同渠道其他机器人」两句。
- `docs/client-integration.md`：补充「停用的机器人仍算已保存的渠道，停用不会让侧边栏入口重新出现」。
- `docs/方案/机器人启停开关方案.md`：状态改为「已实现（v5.8.53）」，新增 §10 实现记录、与原判断的差异（别名实际存在 `workspaces.json`，真实风险是 Telegram/邮箱 store 的合并语义）和验证记录。
- `package.json` 版本 5.8.52 → 5.8.53；`lib/` 产物由本次构建重新生成。

### English

- **Per-bot enable/disable switch** for the 13 message channels that own bots (Feishu, Weixin, DingTalk, WeCom, WeCom App, QQ, Slack, Telegram, Discord, WhatsApp, iMessage, email, Matrix). Every bot card has a switch next to its status dot, enabled by default; AI Office has device authorization rather than bots, so it is not applicable.
- Disabling keeps credentials, configuration, sessions, and the platform-side bot intact and affects only the local connection; other bots in the same channel keep working. Disabling asks for an in-card confirmation (alertdialog); enabling does not. The disabled visual is a grey status dot, a desaturated card, and the label "已停用"; reconnect and permission-repair actions are disabled while remove stays available.
- The persisted field is `config.json` → `bots[].enabled` (`accounts[].enabled` for Weixin). Only an explicit `false` is written, so old configs need no migration and keep their shape. The new `bot.enabled.set` RPC is intercepted once by the host startup dispatch, returns the channel's own `connection.status`, and drives the UI from the returned snapshot without polling.
- Connection counting now covers enabled bots only (`totals.configured`, optional `totals.disabled`), the startup probe separates "has bot records" from "can connect", and every client card count excludes disabled bots. Reconnect refuses a disabled bot, and saving settings on a disabled bot never reconnects it.
- Tests: new `test/channels/shared/bot-enabled.test.mjs`; `npm run build` passes and `npm test` reports 5779 tests, 5777 passing, 0 failing, 2 skipped. No e2e was run.

## [5.8.52] - 2026-11-28

### Behaviour change / 行为变更（**显式反向变更，请先读这段**）

- **回合级事件通知恢复覆盖「所有会话」**——这是对 5.8.45「非机器人会话不再产生工作区事件通知」的**反向变更**。问题现象：Web / 桌面 / 命令行会话跑完一个回合，IM 侧**一条完成通知都没有**；超时、异常结束同样静默；只有机器人自己创建的会话才发。根因是 `plugin-src/host/workspace-notifier.mjs` 的 `session/event` 入口门有第二、三道判据：②「存在 session-sync 目标就放行」，③「`isDefinitelyNotBotSession(sessionId)` 为真就 return」。这道门把**回合级事件通知**（完成 / 异常结束 / 交互提问 / 超时）和「会话是不是机器人创建的」绑在了一起，而用户口径从来不是这样：**事件通知要覆盖所有会话，只有「命令执行过程通知」才限定机器人创建的会话**。本版本：
  - 删除门②与门③，只保留门①（**纯配置门**：没有任何机器人勾选任何回合级事件时整条链路短路，读的是带代际缓存的布尔，O(1)）。`shouldHandleSession()` 不再接收 `sessionId`，不再参考会话身份。
  - 删除 `workspace-notifier.mjs` 对 `isDefinitelyNotBotSession` 的 import。`plugin-src/host/bot-session-gate.mjs` **模块本身保留**：`session-title-prefix.mjs` 的 IM 专属标题前缀与启动回扫仍在用它。
  - 门注释重写为新语义：为什么事件通知对所有会话生效、为什么过程通知不在这道门后面、为什么 session-sync 与事件通知解耦（三个功能各自单一门：事件通知 = 门① + 工作区绑定；会话双向同步 = `hasAnySessionSyncTarget()`；DS Bot 提问卡 = `hasAnyDsBotBinding()`）。
  - `targetsFor()` 里「已镜像目标让位」的判定**保留**：它解决的是「同一条消息不在同一聊天出现两次」，与放行判定无关。
- **执行过程通知一律不变**：`modern-harness-api.mjs` 的 mux 广播与 `agent/assistant-stream` 累积（仍按「有没有订阅者」短路）、`session-sync-coordinator.mjs`、`ds-bot-question-sync.mjs`、`session-title-prefix.mjs`、`injected-context.mjs`、飞书 `bridge.mjs` 过程卡阶梯与 `live-cot.mjs` —— **一行没改**。`workspace-notifier` 从不产出任何过程消息：`tool/call`、`tool/result`、`assistant/message` 只在本回合的内存 state 里计数/累加，随 `turn/end` 一起丢弃。因此非机器人会话放开后仍然**没有任何过程卡、没有流式推送**，只有回合末那一条终态通知。
- **性能开销不会回升**：5.8.45 省下的两笔一个都没回来——配置代际缓存仍让每回合的适配器扫描约 0 次；`assistant-stream` 在没有订阅者时仍一步返回，不为 Web/桌面会话的每个 chunk 建累积对象。本次新增的成本只有「一次 Map 命中 + 字符串比较」的事件分发，加每回合一次发送（本来就是要发的）。
- 客户端文案同步：设置页「事件通知」区块说明改为「这些事件对工作区里的**所有会话**（网页、桌面、命令行、子代理）生效；聊天窗口里的**过程卡片**（工具执行、思考过程、动手后汇总）只属于机器人自己创建的会话」；「绑定工作区」处补一句「过程卡片仍只出现在机器人自己创建的会话里」；`i18n.js` / `i18n-ru.js` 两条词条同步（占位符逐字一致）。

### Tests / 测试

- 改写 `test/bot-session-gate.test.mjs`：文件头口径从「只有机器人会话才进重量级监听」改为「回合级事件对所有会话生效、过程类监听仍只认机器人会话」；`closed switches and non-bot sessions reach no adapter scan` 用例的 ② 段（原 `:186-190`）由「非机器人会话 notifier 扫描为 0」**翻转**为「非机器人会话回合级事件必发 1 条通知」，同时保留「过程类监听（session-sync 无目标时、title-prefix、assistant-stream/mux）对非机器人会话零扫描」的断言。
- 新增正向用例（同文件）：非机器人会话 `turn/end` → 恰好 1 条完成通知且**真的发出**（经注入的投递队列）；`turn/start` + `tool/call`/`tool/result`/`assistant/message` + `turn/end` → 全程零过程消息、只有回合末 1 条终态通知；非机器人会话派生子代理并全部结束 → 只发 1 条合并通知（族级压发首次在 Web 会话上生效）；四类事件勾选全关 → 零通知、零队列条目；`sessionSync` 全关 / 全开两种情况下通知都正常发出且不在同一聊天重复。
- 全量回归：IM 会话完成/异常/提问/超时/话题回投/来源回投与新投递队列的既有用例全部保持绿色；定向 `node --test` 单元测试，**未做 e2e**（不启渠道、不连真实 IM、不下载浏览器）。

### Docs / 文档

- `docs/方案/非IM会话通知话题聚合方案.md`：新增「版本沿革」（5.8.45 暂时关闭 → 5.8.52 重新放开）与 §1.1「边界：子代理会话不建话题」。
- `docs/方案/事件通知会话超时通知方案.md` §4.3：补同一口径（含「子代理不建话题」，并明确该判定随后续 P1 落地）。
- `package.json` 版本 5.8.51 → 5.8.52；`lib/` 产物由本次构建重新生成。

## [5.8.51] - 2026-11-28

### Changed / 变更

- **事件通知不再「防刷屏式丢弃」，改为一律进投递队列（有界、最新优先、按节奏发）**。问题现象：同一台宿主上连续完成多个会话时，IM 侧只收到前几条，其余**没有任何提示**地消失——日志里只有一行 debug。根因：`plugin-src/host/notification-guards.mjs` 的令牌桶按 `botId+targetId` 限速（默认每 60 秒 5 条，每 12 秒回填 1 个令牌），配额不足就由 `workspace-notifier.mjs` 的 `guard.admit()` **直接丢掉**这条通知；再加一层「同错误 5 分钟合并窗口」，重复的错误正文同样被丢。用户明确要求：不要防刷屏，要队列。本版本：
  - 新增 `plugin-src/host/notification-queue.mjs`（不依赖任何渠道实现、不碰文件、不认识正文，交付物只是「一条 `deliver()` 回调 + 最终是否发出」，因此可独立单测）：
    - **每个 `(botId, targetId)` 各自一条队列**，不同聊天互不阻塞；
    - **顺序**：会话键 = `sessionId`，同一会话内严格 FIFO；跨会话取「该会话最近一次入队序号」（进程内单调递增计数器，不用时间戳比时间，避免同毫秒并列）最大的那个会话的**队头**。即「每会话 FIFO + 跨会话最新优先（先进后出）」。文件头注释里写明了 A(a1,a2)/B(b1)/C(c1) 的完整推演（出队 a1、a2、c1、b1），避免以后被改错；
    - **有界**：每目标排队上限默认 1000 条（`queueMaxPerTarget`），溢出丢**全局入队序号最旧**的那条（不丢新来的），并对该目标**每溢出窗口只告警一次**（该目标下一次真实发送成功后复位，窗口内继续溢出只记 debug）；
    - **节奏**（技术底线，不是防刷屏）：同一 `(bot,target)` 两条之间最小间隔默认 1000ms（`queueMinIntervalMs`），目的是避免平台 429；间隔期间积压、不回退、不丢弃；间隔定时器一律 `unref()`，绝不阻止宿主退出；
    - **关闭**：`close()` 尽力在 3 秒（`drainTimeoutMs`）内排空，超时未发完的排队项结算为「未投递」并记一条带**剩余条数 + 每会话条数摘要 + 累计溢出丢弃数**的 warn，不允许静默丢弃；关闭中/关闭后的新入队直接发送（排队等于丢）。
  - **删除丢弃式限流**：`plugin-src/host/notification-guards.mjs` 整体删除（令牌桶不再存在），`workspace-notifier.mjs` 的 `notify()` 改为「每个目标一条队列条目，等它真的发出去再返回」；`installWorkspaceNotifier` 的 `guard` 选项换成 `queue`（不注入队列时直接发送，行为与改造前一致，只是不再有任何限流丢弃）；`plugin-src/host/index.mjs` 用 `config.notificationLimits` 建队列并注入。
  - **同错误合并窗口默认关闭**：`errorMergeMs` 默认改为 `0`（配置项保留，一键恢复），它同样会丢内容；仍然保留的是**幂等去重**（`sent` 集合的 `会话:回合:事件`、超时通知的族内阈值记账），那是防重复不是限流。
  - **宿主级通知（启动 / 停止 / 异常退出）刻意不入队**，走原直接发送路径，并在代码里注明原因（进程即将退出，排队会丢）；`sendHostEventNotice` / `scheduleStartupNotice` / `host-lifecycle.mjs` 不再接收限流守卫。
  - 配置：`notificationLimits` 新键 `queueMaxPerTarget`（1000）、`queueMinIntervalMs`（1000）、`errorMergeMs`（0）、`drainTimeoutMs`（3000）；旧键 `perMinute` 仍解析但**不再用于丢弃**，读到就记一条 deprecation debug，避免老配置静默无效。客户端没有任何「每分钟 N 条」的防刷屏控件（`grep perMinute plugin-src/client` 为空），因此无需调整设置页。
  - **不变**：族级压发（父/子会话合并）仍在**入队之前**生效；非 IM 会话话题聚合仍在发送时触发，同一会话 FIFO 保证「首条先发 → 建话题 → 后续进话题」；通知正文、字段块、按钮、话题回投、来源回投、IM 会话行为逐字不变；`session-sync`、`ds-bot-question-sync`、`session-title-prefix`、`modern-harness-api` 的 mux/assistant-stream 一律未动。
  - 文档：`docs/方案/dsh-im通知兼容远程工作区实施与实测记录.md` 的「防轰炸」一节重写为新口径（配置键同步）；`docs/方案/机器人通知操作按钮插件注入方案.md` 里指向旧守卫的三处表述同步。

### Tests / 测试

- 新增 `test/notification-queue.test.mjs`（11 个用例，假时钟注入）：每会话 FIFO + 跨会话最新优先（含 A/B/C 例子）、10 会话单条入队的先进后出、多目标互不阻塞、最小间隔节流、`unref` 断言、溢出丢最旧且每窗口只告警一次（成功发送后重新告警）、发送失败返回 false 不上抛、`errorMergeMs` 默认关 / 显式开、关闭排空成功、关闭超时 warn（剩余条数 + 每会话摘要）、关闭后入队直接发、配置键映射与 `perMinute` deprecation。
- `test/workspace-notification.test.mjs`：删除「令牌桶 + 合并窗口」两个用例（机制已不存在），改为「每个目标各一条队列条目 + 会话键 / 错误指纹进队列 + 默认不合并」「队列路径与直接路径的正文/交付选项逐字一致」「连续 10 个会话完成 → 10 条全部发出且顺序符合规则」；`sendHostEventNotice` 用例改为「宿主级通知不过任何限流、全量发送」。
- `test/notification-injection.test.mjs`：取消用例从「不消耗限流额度」改为「不产生任何队列条目」；「守卫放行时照常发送」改为「无 provider 取消时照常发送」。
- `test/host-startup-notice.test.mjs`：共享守卫断言改为「注入一条队列（1000 / 1000 / errorMerge 0），宿主级安装器不再拿守卫」；`test/host-notification-decouple.test.mjs` 同步。
- 全部为定向 `node --test` 单元测试，**未做 e2e**（不启渠道、不连真实 IM、不下载浏览器）。

## [5.8.50] - 2026-11-28

### Added / 新增

- **IM 会话的全局默认系统提示词（可在设置里编辑、可清空关闭）**。问题现象：机器人把用户消息原样交给 Harness，模型完全不知道这条消息是从飞书/微信/Telegram 等即时通信渠道进来的，回答常常写成网页里那种长篇 Markdown（大标题、多层列表、宽表格），在 IM 气泡里很难读；想让它「短一点、适合手机读」只能每次自己在消息里补一句。根因：插件侧只有「上下文增强」那套**来源字段 + 增强提示词**，两者都只描述「这条消息是谁发的、在哪个群」，没有一层「当前对话来自 IM」的通道级事实，也没有任何地方能持久化一段全局提示词；把它塞进用户消息正文又会污染会话历史，还会被上下文增强的拆解逻辑当成用户原话。本版本：
  - 新增 `src/channels/shared/im-default-prompt.mjs`（共享常量 + 纯函数）：上下文名 `dsh-im:default-prompt`、顺序 `126`（排在来源指引 `125` 之后）、默认文本逐字 `当前消息由 im 发送，回答时要考虑在 im 中查看。`、长度上限 `4000` 字符，以及 `imDefaultPromptInjection()`（空白文本一律视为「不注入」）。
  - 注入走 DSH 的**系统提示词动态上下文**（`systemPrompt.context({ name, order, text })`），不是往用户消息里拼字符串：`plugin-src/host/injected-context.mjs` 的 `installInjectedContext()` 与来源指引同一次 `ctx.inject(['systemPrompt'], …)` 注册，`text()` 返回**保存的原文本身**（不加标签、不加前缀），因此轨迹页看到的就是读者写的那句话。注入范围只限**由 dsh-im 渠道创建的会话**：判定来自机器人会话档案的 `channelOf(sessionId)`（`bot-session-registry.mjs`），非 IM 会话（Web / 桌面 / 子代理）一律返回空字符串。
  - 新增 `plugin-src/host/im-default-prompt-store.mjs`：`$DSH_HOME/integrations/dsh-im/im-default-prompt.json`（`{ version: 1, text }`），dshHome 解析口径与 `bot-sessions.json` 完全一致（`config.dshHome` → env `DSH_HOME` → `~/.dsh`），测试用独立 dshHome 启动时这份设置天然隔离。写法照抄 `first-prompt-store` / `session-notice-topic-store`：启动同步读一次（系统提示词上下文是同步求值，不能有「还没读进来」的窗口）、原子 `tmp + rename`、文件 0600 / 目录 0700、debounce 合并写、串行化；文件缺失或内容损坏都降级为**默认值**（不是空），只 warn 一条，绝不拖垮插件启动。在 `index.mjs` 的 `apply` 里创建，`ctx.effect` 里 `close()` 做最后一次落盘。
  - 设置页「提示词」视图改为**子页签**：`默认系统提示词`（可编辑：多行文本框 + 字数计数 + 保存 + 恢复默认 + `aria-live` 的保存中/已保存/保存失败反馈 + 默认值提示）与 `技能与工具`（原来的完成总结技能卡与工具表原样搬入，行为不变）；页签用仓库既有的 `role="tablist"/"tab"/"tabpanel"` + ←→/Home/End 写法，两个面板都保持挂载、非活动面板 `hidden`（与上下文增强弹窗同一形状）。整页说明改为覆盖两个页签，不再有「只读」的整页表述。
  - 管理 RPC（沿用 `/dsh-im-prompts`）：`prompts.get` 返回体新增 `defaultPrompt: { text, defaultText, maxLength }`（`skill` / `tools` 形状不变）；新增 `prompts.setDefaultPrompt`，载荷严格为 `{ text: string }`（多余键 / 非字符串 / 超长一律 `bad-request`，Host 只回稳定 code），成功后立即落盘并返回 `{ ok: true, value: { text, defaultText, maxLength } }`；没有存档的装配下读取仍回默认值、写入回 `prompts-unavailable`。
  - 文案：默认提示词文本与用户输入是**数据**，不经过 `t()` / `h()` 本地化改写（模型看到的必须逐字一致）；新增的用户可见文案按仓库规则进 `plugin-src/client/i18n.js`（英文）与 `plugin-src/client/i18n-ru.js`（俄文，占位符逐字一致）。
  - 未改动「上下文增强」的任何行为与数据结构；未改动用户消息正文、文件写入与投递链路。

### Docs / 文档

- 新增 `docs/default-im-prompt.md`：这段默认提示词注入在哪一层、什么时候生效、怎么编辑、怎么关闭，以及它和「上下文增强」的区别。
- `package.json` 版本 5.8.49 → 5.8.50；`lib/` 产物由本次构建重新生成。

### Tests / 测试

- 本次仅交付实现；下列用例仍按改动前的口径断言，**由测试角色同步更新**（实现不迁就旧断言）：
  - `test/client-bot-prompts.test.mjs`：读取失败的提示句已从「技能定义…」改为「提示词设置…」（3 个用例：`an ok:false answer …`、`the initial read keeps the loading state …`、`an unwired promptsRpcCall …`），并需要补两个子页签的用例。
  - `test/injected-context.test.mjs`：`installInjectedContext` 现在注册 2 个上下文（来源指引 + 默认提示词），`contexts.length === 1` 的断言需要改为 2（2 个用例）。
  - 需要新增：存储读写与降级、`prompts.get`/`prompts.setDefaultPrompt` 的形状与拒绝口径、注入只对 IM 会话生效且原文逐字。

## [5.8.49] - 2026-11-26

### Fixed / 修复

- **恢复「中文始终是兜底语言」：三层都取不到语言信息时，宿主不再把 IM 文案切成英文**。问题现象：DSH 重启后（如 dsh-resume-on-restart 的自动重启），新建飞书会话标题前缀从「飞书 ·」变成「Feishu ·」，机器人之后一律用英文回复；只有重新装一次插件、让设置页把中文回传进 `interface-language.json` 之后才会变回中文，与 README / CHANGELOG 4.19.2 承诺的「中文始终是兜底语言」矛盾。根因：`resolveHostLanguageTag()` 在 config → settings → mirror 三层全空时返回 `{ tag: null, source: 'default' }`，而 `host-language.mjs` 的 `apply()` 无条件执行 `setImHostLanguage(resolved.tag ?? undefined)`；`normalizeImHostLanguage(undefined)` 会归一到 `'en'`（5.5.0 起把「无语言信息」口径化为英文），于是模块初值 `'zh'` 每次开机都被这一次 `apply()` 覆盖。本版本：
  - `plugin-src/host/host-language.mjs`：`apply()` 只在某一层**确实给出 tag** 时才调用 `setImHostLanguage(tag)`；`tag === null` 时不再覆写当前语言，于是保持进程初值中文，回到 README 的承诺。显式合法但未知/非中文的 tag（`en`、`de`、`ru-RU`…）仍照旧走 `normalizeImHostLanguage`：`en` 与未知 tag → 英文、`ru` → 俄文，5.5.0 的俄语字典口径不变；`normalizeImHostLanguage()` 的纯函数契约（`undefined` → `en`）未改动，改的是「没有层时不覆写」这一层。
  - `describe()` 的 `language` 改为报告**实际生效**的语言（`normalizeImHostLanguage(resolved.tag ?? getImHostLanguage())`），不再出现 snapshot 说 `en`、实际是 `zh` 的不一致；RPC `settings.language.get` / `settings.language.mirror` 的返回值随之准确。
  - `apply()` 完成处新增一条带场景标签的诊断日志 `[dsh-im] interface language resolved`（字段 `source` / `tag` / `language` / `pinned` / `mirrorPath`），用于核对「本次生效的语言来自哪一层」；日志不是用户可见文案，未新增任何 i18n 词条。
  - 未改动 `lib/` 产物（构建入库由后续步骤完成）。
- 文档：README.md / README.en.md 的「聊天消息语言」段落同步为准确口径（三层都没有语言信息时保持中文兜底；显式未知语言仍英文）。

### Tests / 测试

- `test/host-language.test.mjs`：把「三层全无 → `{language:'en',tag:null,source:'default'}`」的断言改为实际生效语言（`zh`）；新增 `a missing layer never overwrites the active language, and a named tag still selects its dictionary` 用例，覆盖：无层时 `apply()` 不会把语言从 `zh` 改成 `en`、镜像写 `en` 时仍为 `en`、显式 tag `de` 仍为 `en`、镜像文件删除后再 `apply()` 不改语言（中文仍是中文）、subscribe 只在真正变化时通知且退订后不再通知；`installHostLanguage` 无设置服务时的 ready 断言、RPC 快照断言同步为新口径。
- `test/host-language-bundle.test.mjs`：发布产物用例不再断言「无层时英文」（该行为已改），改为先写入镜像再断言「跟随镜像语言 + 未知 tag 落英文」；无层规则由源码级用例守住。
- 全部为定向 `node --test` 单元测试，**未做 e2e**（不启渠道、不连真实 IM、不下载浏览器）。

## [5.8.48] - 2026-11-26

### Changed / 变更

- **切换工作区的 IM 回执多一行「下一条消息使用的模型」，并保证这一行与真正发消息时用的模型一致**。问题现象：用户切换工作区后，回执只说「已切换 / 只影响本话题 / 下一条消息新建会话」，完全不提模型；而新会话的模型其实是由「该工作区记忆 > 机器人记忆 > Harness 部署默认」这条链决定的，切个目录模型可能就跟着变了，用户却无从得知。根因：回执生成函数 `workspaceSwitchNotice()` 只有三行、没有任何取模型的调用；「新会话选哪个模型」的判定又只写在 `createSession` 里，外面想说得准只能把这套判定再抄一遍（迟早跑偏）。本版本：
  - `bot-workspace-store.mjs`：把 `createSession` 里的选模判定抽成闭包内的 `resolveNewSessionModel(workspace)`（语义逐字不变），新增只读属性 `nextSessionModel`，返回 `{ selection, source: 'workspace' | 'bot' }` 或 `null`（两级记忆都没有时由调用方再退部署默认）。两处共用同一份判定。
  - 新增 `src/channels/shared/next-message-model.mjs`：`resolveNextMessageModel(harness, { conversationKey, sessionId, signal, logger })` 三级取值——仍绑定的会话读它自己的模型（`session.models` 的 `current`）→ `nextSessionModel`（工作区记忆 > 机器人记忆）→ 模型目录的部署默认（`current`，并兼容宿主实际返回的 `default`）。每一级失败都记一条带场景标签的 `warn` 后往下一级退，全部失败返回 `null`；整条链 3 秒预算，切换回执不会被模型读取拖住。
  - `workspace-command.mjs`：`workspaceSwitchNotice()` 增加模型行（`provider/model`，有思考强度时补「（思考强度：high）」，命中工作区记忆时补「（该工作区保存的模型）」），读不到则写「下一条消息使用的模型：暂时无法读取（沿用 Harness 默认）」，不留空也不隐藏；`/ws`、`/wsnew`、`/session` 跨目录采纳三个出口在切换成功后取值接线。
  - `feishu/bridge.mjs`：会话列表「使用该会话」与卡片「切到该目录」两条入口同样接线；模型读取失败只让那一行降级，绝不会被 `#sendFailure` 说成「切换失败」。
  - **行为变更**：`/session 会话ID` 跨目录采纳的回执第三行不再说「下一条消息将新建会话」（与上一行「已绑定会话」自相矛盾），改成「{本话题/本私聊}下一条消息继续使用刚绑定的会话。」。
  - **行为变更**：文本渠道（Telegram 等）的工作区卡片按压对齐成 `/ws` 的语义——现在带本话题键、只清发起处的绑定（`source: 'card:workspace'`），回执换成同一份四要素通知 + 模型行，不再是「工作区已切换为：目录」；因此按压之后该话题下一条消息会新建会话（此前不清绑定、继续复用旧会话）。
  - i18n：新增 5 条字面量逐字补进 `i18n-en/workspace-switch.mjs` 与 `i18n-ru/workspace-switch.mjs`（占位符逐字节一致，产品名 Harness 不翻译）。

### Tests / 测试

- 新增 `test/next-message-model.test.mjs`：会话命中即短路、新会话记忆（工作区 / 机器人 / 全空）、部署默认的两种目录形状、三级全挂返回 `null` 且每级一条诊断、畸形返回值当读不到、已取消的信号零读取、新增 5 条字面量在中英俄三语齐备。
- `test/workspace-switch-scope.test.mjs`：四要素文案断言改为四行 + 模型行；新增「回执模型与 `createSession` 实际选模逐字段一致」「模型整体读不到时前三行逐字不变、第四行降级」「切换失败不含模型行、失败文案不变」「`nextSessionModel` 与 `createSession` 一致（含可选模型列表排除后回退机器人记忆）」。
- `test/channels/telegram/workspace-card.test.mjs`：新增「卡片按压与 `/ws` 同语义」用例（带本话题键、`source: 'card:workspace'`、四要素通知 + 模型行）。
- `test/channels/feishu/bridge.test.mjs`：新增「卡片切换回执带模型行」「模型读取失败不会把成功说成失败」两个用例。
- 全部为 `node --test` 单元测试，**未做 e2e**（不启渠道、不连真实 IM）。

## [5.8.47] - 2026-11-24

### Changed / 变更

- **飞书助手中心「⏱ 运行中会话」改为事件驱动刷新，并覆盖同一聊天的全部菜单卡**。原来菜单卡发出后按 **chatId** 登记一个 5 秒 `setInterval`（`RUNNING_REFRESH_MS`），同一聊天只留一个定时器、新菜单卡直接改写 `entry.messageId`——于是老卡片从此永不刷新，用户看到的就是「这个会话数永远只给最后一个刷新」。本版本删掉 5 秒轮询，改成：
  - **事件触发**：`bridge.mjs` 的 `#onHarnessEvent` 在 session-sync 早退**之前**只认 `turn/start`（会话开跑，含新建会话的第一个回合）与 `turn/end`（跑完）两类事件，各投递一次刷新调度；`tool/call`、`assistant/message` 等过程事件一律不取数。mux `onReconnect` 也投递一次（补偿断线期间丢掉的回合边界）。
  - **去抖合并**：新增 `RUNNING_REFRESH_DEBOUNCE_MS = 300` 的一次性窗口（`unref`，bridge abort 时清除），窗口内多次 turn 事件合并成一轮「取数 + patch」；刷新进行中又来的事件只标 pending，本轮结束后补跑一轮（不丢事件）。全程没有周期定时器。
  - **单飞取数**：一轮只调用一次 `runningSessionsFor`、只算一次 `[unavailable, count]` 签名，结果由当轮所有待刷卡片共享。
  - **按 messageId 登记**：`#runningRefresh` 的键从 chatId 改成 messageId，同一聊天可以并存多张菜单卡，事件到来时每一张都跟着更新数字。每聊最多 3 张（`RUNNING_REFRESH_MAX_PER_CHAT`：飞书每聊 5 QPS，一次事件在同一聊最多 3 次 patch，留余量给即时消息），超出淘汰该聊最久未活动的那张；全局最多 200 张（`RUNNING_REFRESH_MAX_TOTAL`），超出淘汰全局最久未活动的一张。
  - **惰性注销**：10 分钟无交互、该 messageId 已不在 `#cardKeys`、或 `route.menuContext` 已被别的卡原地替换、连续 3 次 patch 失败，都在刷新轮次里直接注销该卡（不为它再加任何定时器）。`#stopRunningRefresh` / `#clearRunningRefresh` / `#touchRunningRefresh` 相应改成按 messageId。
  - **不变的部分**：签名 `[unavailable, count]` 不变就不 patch，变了才 `message.patch` 同一张卡、不新发消息；就地修改 `route.menuContext.runningSessions`（保持对象引用相等，`#handleNewSessionMenu` 靠它判断卡片归属）。未新增任何用户可见文案，三语词条无需变动。
  - 事件丢失（mux 掉帧、宿主重启等极端情况）时的人工恢复方式：点菜单卡上的「🔄 刷新」，或等 mux 重连自动补偿；不再保留「长间隔兜底轮询」。
  - `src/channels/shared/session-runtime-state.mjs` 里引用该常量的注释同步改为「刷新登记按 10 分钟无交互注销」。
  - 浏览器侧边栏「机器人会话」面板的 5 秒轮询（`plugin-src/client/bot-sessions-panel.js` 自己的 `RUNNING_REFRESH_MS`）不在本次范围，保持原样。

### Behaviour change / 行为变更

- 菜单卡在**没有新回合事件**时不会自己刷新：运行中数量由 `turn/start`、`turn/end`、mux 重连或本卡交互（含「🔄 刷新」）驱动，而不是每 5 秒回读一次。同一聊天的多张菜单卡会同时更新同一个全局数量，不再只剩最后一张在动。

- **The Feishu assistant-center 「⏱ running sessions」 block is now event-driven and updates every menu card of a chat.** The 5-second `setInterval` registered per chatId is gone (it also made older cards stop refreshing forever). `turn/start`, `turn/end` and a mux reconnect each schedule one refresh; a 300 ms one-shot window coalesces a burst into a single provider read, and every card registered in that round shares that read and its `[unavailable, count]` signature. The registry is keyed by `messageId` (at most 3 cards per chat — Feishu allows 5 QPS per chat, leaving headroom for normal messages — and 200 globally, evicting the least recently active card), and entries are lazily dropped after 10 idle minutes, on a lost card route, or after 3 consecutive patch failures. Patch semantics are unchanged: same signature means no patch, otherwise the same card is rewritten in place. Manual recovery for a lost event is the card's 「🔄 刷新」 button or the next mux reconnect; there is no fallback polling. No user-visible text was added.

### Tests / 测试

- `test/channels/feishu/bridge.test.mjs`：`the silent running-session refresh patches only on count or failure changes` 改写为 `the running-session refresh patches only on count or failure changes`——不再用 5 秒 `setInterval` + `tick(5000)`，改为经 `watchHarness` 式 `_listeners` 直接推 `turn/start` / `turn/end` 事件、用假 `setTimeout` 推进 300ms 去抖窗口；断言「一次事件取数一次、数量不变不 patch、数量变化 patch 同一张卡、unavailable 降级 patch、恢复空态 patch」，并补「推进 30 秒也不会自己再取数」。
- 新增 6 个用例：同一聊天两张菜单卡在同一次 `turn/end` 后都被 patch（旧实现只刷最后一张）、`tool/call` / `assistant/message` 等非 turn 事件不取数、300ms 窗口内四条 turn 事件只取数一次、mux 重连（`onReconnect`）触发一次补偿取数、每聊第 4 张菜单卡挤掉最久未活动的那张而其余仍刷新、bridge abort 后去抖窗口被清掉且不再取数。

## [5.8.46] - 2026-11-23

### Changed / 变更

- **停用侧边栏入口可见性的 30 秒轮询**。`plugin-src/client/sidebar-settings.js` 的 `installSidebarVisibilitySync` 原来每次读取后都会再排一个 30 秒定时器，即使在没有任何管理操作的空闲页面上，也会每 30 秒向 Host 发一次 `settings.sidebar-entry.get`。本版本删掉 `pollMs` 与周期重排：启动时读一次（保留，否则左侧「IM机器人」入口永远不出现），之后只在管理操作成功或 `refresh()` 被调用时按需再读一次。`revision` / `pending` 合并逻辑与「读取失败保留上次确认可见性」的行为不变——期间有人请求过刷新（`pending`）时仍在读取结束后立即补跑一次，只是不再有定时唤醒。
  - `test/sidebar-settings-ui.test.mjs`：改为断言「启动只读一次且不排定时器」「`refresh()` 立刻读一次、读完后不再排定时器」「启动读取失败 / 错误响应都保留上次可见性且不排重试定时器」「in-flight 读取不能覆盖已保存偏好」，并保留 mid-read 请求合并成一次立即补跑的用例。
  - `docs/client-integration.md`：同步说明改为「其他客户端在刷新页面或下一次管理操作后同步」。

### Behaviour change / 行为变更

- **别的浏览器／电脑改了「侧边栏入口」设置后，需要刷新页面（或在那一侧做一次管理操作）才同步**：当前客户端不再靠 30 秒轮询自行发现远端改动。本客户端的保存仍会立即生效；启动时那次读取、以及每次管理操作后的按需读取都不受影响。

- **Disabled the 30-second poll for sidebar-entry visibility.** `installSidebarVisibilitySync` used to re-arm a 30 s timer after every read, so an idle page still asked the Host for `settings.sidebar-entry.get` every 30 seconds. The `pollMs` option and the periodic reschedule are gone: one read at startup (kept — otherwise the left sidebar entry would never appear) and one on demand after management calls or an explicit `refresh()`. The `revision`/`pending` coalescing and the "retain the last confirmed visibility on a failed read" behaviour are unchanged; a refresh requested while a read is in flight still runs once immediately afterwards, there is just no timed wake-up.
- **A mode saved in another browser/computer now shows up only after that client reloads the page or performs its next management operation** instead of within about 30 seconds. Saving in the current client still applies immediately.

## [5.8.45] - 2026-11-20

### Changed / 变更

- **会话事件入口门：只监听机器人创建的会话**。宿主内**所有**会话（Web / 桌面 / 子代理）的每个 `session/event` 原来都会进入重量级监听器，`turn/start` 要做「14 个适配器 × 全部机器人」的扫描并深拷贝配置，`turn/end` 再来一轮——一个 Web 会话跑一回合就付两遍这份成本，而绝大多数事件跟 IM 通知毫无关系。本版本在监听器**第一行**加 O(1) 入口门，短路掉与 IM 无关的会话和「一个事件都没勾」的宿主：
  - `plugin-src/host/bot-session-gate.mjs`（新增）：进程级「机器人会话门」单例。`registerBotSessionGate()` 由档案安装方登记，`isDefinitelyNotBotSession(sessionId)` 给所有监听器做 O(1) 判定，`whenBotSessionGateReady()` 给启动期批量扫描等档案预加载。**未安装 / 预加载未完成一律放行**（判不了就不优化，绝不误杀）。
  - `plugin-src/host/bot-session-registry.mjs`：档案改「双视图」——`sessions: Map`（完整档案，列目录/反查来源）与 `botSessions: Set`（只装 sessionId，专供门做 O(1) 命中），两者由同一批写入点（IM rpcId 的 `user/message` 事件 / `delivery-service.rememberConversationSession` / 载入 / 淘汰）维护；载入从「首次访问同步 `readFileSync`」改为**安装即 `readFile` 异步预加载**（首条 IM 消息回调上不再有同步读盘），同步读取保留为一次性兜底（只在异步未就绪且被同步访问器问到才走，并记一条带 `[sync-fallback]` 与 `fs=readFileSync` 字段的 debug）；写盘快照前先 `await` 预加载，避免「还没读进来就先写」覆盖磁盘上的历史条目；`bot-sessions.json` 的 `version: 1` 格式、≤5000 上限、原子 tmp+rename、读失败降级为空全部不变。新增 `isBotSession` / `hasBotSessions` / `isReady` / `whenLoaded`。
  - `plugin-src/host/workspace-notifier.mjs`：`session/event` 入口门三道判据——① 没有任何机器人勾选**回合级**事件（`completed`/`failed`/`question`/`timeout`）→ 立即 return；② 存在 session-sync 目标 → 放行（该会话可能有镜像通知）；③ `isDefinitelyNotBotSession(id)` → 立即 return。不再构造 Promise、不再 enqueue。
  - `plugin-src/host/session-sync-coordinator.mjs`：入口门用**进程级 `hasAnySessionSyncTarget()`**（一个目标都没有时后端恒返回空数组），刻意**不用**机器人会话门——session-sync 的语义就是镜像 Web/桌面会话。
  - `plugin-src/host/ds-bot-question-sync.mjs`：事件类型前置；`user/message` 只在「该会话真有 pending 卡」时才刷新；`turn/end` 在「没有任何 ds-bot 绑定」时直接 return；安装时那张「重启后恢复未答卡片」的首次扫描也加了同一门。
  - `plugin-src/host/session-title-prefix.mjs`：`isImSession()` = 渠道命名形态（`feishu-…` 等历史 id，导出 `LEGACY_SESSION_ID`）或档案命中；非 IM 会话连 microtask 都不排（原来每个历史会话都要 `snapshotEvents()` 全量拷贝 + 逐事件找 rpcId）。启动期历史回扫分两档：渠道形态会话安装当场排（不能因为等档案把装饰推迟），其余等档案预加载落定再按命中过滤；`whenIdle()` 把这次异步回扫也算进去。
  - `plugin-src/host/modern-harness-api.mjs`：`#mux.size === 0` 时 `#broadcast` 直接返回（**不生成 rpcId**、不构造帧，rpcId 改惰性 `?? randomUUID()`）；`agent/assistant-stream` 在无订阅者时一步返回，不再为**所有 agent**（含 Web/桌面会话）的每个 chunk 建累积对象与 transient 条目。
  - `plugin-src/host/injected-context.mjs`：`agent/pre-step` 仍先 `await next()` 并原样透传，拿到决策后先用一次 `includes('<dsh_im')` 判断「这一步有没有注入块可拆」，没有就跳过完整解析（形状不认识的消息保守走原路径）。
  - `src/channels/shared/group-history-access.mjs` / `semantic/artifact.mjs`：全局 `session/event` 监听加便宜前置——只认回合边界与用户输入事件类型；没有已授权请求 / 没有交付消费者时不做 `activeTurn` 事件数组回扫。
- **通知判定按「配置代际」缓存，去掉每次深拷贝**。事件通知的判定是 per-(适配器, 机器人, 事件) 的，每个回合要重跑 14 个适配器 × 全部机器人，且每次都要从 store 深拷贝一份配置。本版本改成按配置代际缓存：
  - `src/channels/shared/bot-workspace-store.mjs`：新增 `revision()`（任何写操作落定后自增，覆盖通知配置/投递目标/工作区绑定/ds-bot 绑定的全部写入口）；`notificationFor()` 不再 `structuredClone`，改为返回**深冻结的同一份视图**（写入时即冻结，要改只能 `setNotification` 整体替换）。
  - `plugin-src/host/delivery-adapter.mjs`：新增三个只读门 `configRevision()` / `hasSessionSyncTargets()` / `hasDsBotBindings()`。
  - `plugin-src/host/delivery-service.mjs`：数值化配置代际签名（零分配，混入适配器数量、每台 `revision`、能力位）+ 代际缓存，缓存纯配置输入（机器人列表、配置快照）与整份超时阈值结果；新增 `hasAnyNotificationEvent` / `hasAnySessionSyncTarget` / `hasAnyDsBotBinding` 三个便宜门（同样进缓存）。**只缓存纯配置判定**，依赖活会话状态的 `listTargets` 与「机器人本体兜底」照旧每次现算；适配器不提供代际时整份缓存停用（宁可不缓存也不返回过期判定）。每回合约 27 次适配器扫描降到约 0 次。
- **deferred 交付的 mux 订阅改为「按需保活」**：`src/channels/shared/deferred-delivery-coordinator.mjs` 原来每个 bot 常开一份事件流订阅，而待交付项只在「前台等待停滞超时被放弃」后才产生。现在启动仍订一次（保持既有启动语义与可观测性），启动后 60 秒复查「一条待交付项都没有就退订」，`trackTimeout` 注册新条目时立刻重订，最后一条处理完（`remove`）当次退订，`close`/abort 退订——空闲宿主最终是零订阅。保留每个 bot 独立信号量、`onReconnect` 重放与 abort 生命周期；飞书后台代理自己的 `watch: false` 特殊路径保持不动。
- **状态写盘与去重**：`src/channels/shared/conversation-state-store.mjs` 与 `src/channels/feishu/state-store.mjs` 的 `hasSeen()` 由 `Array.includes`（最长 1000 条线性扫）改为 Set 索引（`seenMessageIds` 数组身份变化时重建，淘汰与数组同步删除），**落盘格式一字不变**；`#persist` 增加「同一轮事件循环内合并」（无在途写时立即写、有在途写时排一次尾写被多个等待者共享、`flush()` 立即写），一条入站消息连改 4 处状态的 4 次全量重写降低为 1~2 次。合并点用 `setImmediate` 而**不是 `setTimeout`**：仓库里多个渠道用例用 `t.mock.timers.enable({ apis: ['setTimeout'] })` 把 `setTimeout` 换成需手动 tick 的假定时器，写盘一旦依赖它，被 `await` 的写入在那些用例里永远不会落定（已实测挂死）。
- **群历史入库移出入站关键路径**：`src/channels/shared/group-history-store.mjs` 的 `capture()` 不再在入站 await 链上做同步 SQLite 事务——群身份从载入时一次 `SELECT` 建好的内存缓存取（写盘时 `INSERT … ON CONFLICT DO NOTHING` 后回读真实 id，兼容外部写入过同一群身份的库），消息/附件/群计时进内存队列，由 `setImmediate` 微批合并成**一次事务**；`query` / `listGroups` / `materialize` / `sweep` / `idle` / `close` 等所有读取与关闭路径先 `flushPendingWrites()`，保证「读到自己刚写的」；写入失败重排最多 3 次，仍失败则丢弃该批并记一条带批次大小与错误码的 error（不静默吞）。新增只读 `writeStats()` 供观测与测试。
- **定时器治理**：`src/channels/dingtalk/dingtalk-runtime.mjs` 的连接监视从硬编码 1 秒改为 `connectionMonitorMs`（默认 5 秒，可配）——它只维护 status/诊断，重连由 15s 的 TokenConnectionSupervisor 与 SDK 自身负责；`src/channels/imessage/runtime.mjs` 的入站轮询从 2 秒改为 5 秒（`pollIntervalMs` 仍可覆盖）。两者都保持 `unref()`，周期依据写在代码注释里。
- **Entry gate for session events: only bot-created Sessions are watched.** Every `session/event` of every Session (Web, desktop, subagent) used to enter the heavyweight listeners. A new O(1) gate short-circuits Sessions unrelated to IM and hosts where no bot selected any turn-level event: the bot-session archive now keeps a `Set` view next to its `Map` and preloads asynchronously at install time (no synchronous read on the first inbound message), the workspace notifier / session-sync coordinator / DS Bot question sync / title decorator all return from the first line, the harness event mux no longer accumulates assistant chunks without a subscriber, and `agent/pre-step` skips the injected-block parse when no block marker is present.
- **Notification decisions cached by a configuration generation**, instead of re-scanning every adapter and bot per turn and deep-cloning their configuration: `notificationFor()` now hands out one frozen view, adapters expose a `configRevision()`, and the delivery service caches pure-configuration decisions (bot lists, config snapshots, timeout thresholds, the three cheap gates) while live-state lookups stay uncached. About 27 adapter scans per turn drop to about 0.
- **Deferred delivery subscribes to the event mux on demand**: one subscription per bot is dropped after 60 idle seconds with no pending entry and re-created when a background delivery is registered, so an idle host ends up with zero subscriptions. **State-file writes coalesce within one event-loop turn** (`setImmediate`; `setTimeout` would hang any awaited write under the suites that fake timers), `hasSeen()` uses a `Set`, and the group-history archive records inbound messages through an in-memory queue flushed as one transaction (every read path flushes first). DingTalk's connection monitor moves from 1s to 5s (configurable) and iMessage's poll from 2s to 5s, both still `unref()`-ed.

### Behaviour change / 行为变更

- **非机器人会话不再产生工作区事件通知**（含不再为 Web/桌面会话新建「通知聚合话题」）。入口门只放行「机器人会话」或「该会话有 session-sync 目标」，这是「不是机器人创建的会话就不要监听它的执行过程、后续事件也不管」的直接实现。需要恢复某类会话的通知时，给它开一个会话同步目标即可（门会放行）。副作用：`ensureSessionNoticeTopic` 的非 IM 会话话题合成路径在「没有任何 session-sync 目标」的宿主上不再被触发，该能力本身保留。
- **Workspace event notifications are no longer produced for non-bot Sessions** (including creating a notification aggregation topic for a Web/desktop Session): the entry gate admits a Session only when it is a bot-created Session or it has a session-sync target. Enabling a session-sync target restores notifications for that kind of Session.

### Tests / 测试

- 新增 `test/bot-session-gate.test.mjs`：门与档案一致（命中/未命中双向）、`bot-sessions.json` 落盘格式与 `origin` 不变、异步预加载后不再走同步兜底、三个开关全关时零适配器扫描、非机器人会话零扫描（并用机器人会话做正向对照）、session-sync 有目标时非机器人会话放行、`session/event` 回调同步返回 `undefined`、title-prefix 不对非 IM 会话 `snapshotEvents`、未安装门时保守放行。
- 新增 `test/host-mux-lazy-stream.test.mjs`：无 mux 订阅时不累积 assistant chunk（历史里不出现 transient 条目）、有订阅时累积并逐个广播、session/event 游标照常记账。
- 新增 `test/group-history-write-queue.test.mjs`：`capture()` 返回时写入尚未落盘（确实没阻塞调用方）、同一轮 12 条 capture 合并成一次写、不 `await` 也能读到、`close()` 前 flush。
- 新增 `test/notification-config-cache.test.mjs`：缓存命中不再读 store、配置代际变化立刻生效（含「全部事件关掉后便宜门翻转」）、`notificationFor()` 返回同一份冻结视图。
- 修改 `test/bot-session-registry.test.mjs`（损坏档案用例把「写坏内容」放到构造之前，因为档案现在构造时就异步预读）、`test/channels/dingtalk/dingtalk-runtime.test.mjs`（连接监视的 mock tick 由 1s 改为 5s）、`test/host-notification-decouple.test.mjs`（用例会话登记进机器人会话档案，保留「渠道挂死不能阻塞通知生命周期」的原意）。
- 全量 `node --test test/*.test.mjs test/channels/*/*.test.mjs`：5731 项、5729 通过、0 失败、2 跳过（15m01s）。已知环境敏感用例（Telegram 私有传输、飞书 SDK deadline、lark 握手超时、harness 回翻预算）在 base 上同样失败，与本次改动无关。

## [5.8.44] - 2026-11-20

### Changed / 变更

- **启动性能：渠道按需加载 + 代码分割**。此前宿主入口静态 import 14 个渠道，每个渠道又静态 import 自己的 `production.mjs`，`production.mjs` 再静态 import 重型平台 SDK（飞书 `@larksuiteoapi/node-sdk`、WhatsApp `@whiskeysockets/baileys`、Matrix、邮件 `imapflow`/`mailparser`/`nodemailer`…），并且 `apply()` 无条件为 14 个渠道创建 production —— 一个机器人都没配置的渠道也要解析 SDK、建 controller、起连接与定时器。本版本改成「按名字惰性加载 + 按配置决定是否初始化」：
  - `plugin-src/host/build.mjs`：改为 esbuild 代码分割（`outdir: lib`、`format: esm`、`splitting: true`、`chunkNames: 'chunks/[name]-[hash]'`、`entryNames: '[name]'`），保留原有 externals / banner / minify / 飞书 SDK 握手补丁；构建前先清空 `lib/chunks`，构建后打印入口与每个 chunk 的体积。`lib/index.js` 仍是 `package.json` 的 `main`，产物结构变为 `lib/index.js` + `lib/chunks/*.js`。
  - `plugin-src/host/channel-lazy-load.mjs`（新增）：渠道名 → `() => import('./channels/<渠道>/index.mjs')` 的惰性加载表，`lazyChannelApply(channel, override)` 保留「注入 `internals.applyXxx` 覆盖」这一既有扩展点（单测与嵌入式装配仍可注入）。
  - `plugin-src/host/index.mjs`：去掉 14 个渠道的静态 import，改为惰性加载表；`channelConfig()` 为每个渠道默认下发 `onDemandStartup: true`（渠道级配置可显式关掉，回到旧的「无条件创建 production」语义）。
  - 14 个 `plugin-src/host/channels/<渠道>/index.mjs`：不再在模块顶层 import `production.mjs`，`createProduction` 改为 `lazyProduction(() => import('./production.mjs'), …)`（新增于 `shared/startup.mjs`）；原来静态再导出 `createProductionController` 的地方改成惰性转发函数，对外 API 形状不变。
  - `plugin-src/host/channels/shared/startup.mjs`：`installProductionChannel()` 新增按需启动能力——先挂管理 RPC，再探测配置；已配置机器人的渠道照旧启动时创建 production，未配置的渠道只挂 RPC 并跳过创建（不加载渠道 SDK、不连平台、不起定时器）；之后任意一次管理 RPC 调用（设置页读状态、添加机器人等）会在**同一次调用内**惰性 `ensureProduction()`，因此设置界面照常可用；初始化失败只记录一次启动错误、不反复重试，上下文已开始清理时不再创建。
  - `plugin-src/host/channels/shared/channel-startup-probe.mjs`（新增）：「这个渠道是否配置了机器人」的唯一判定入口——读 `<dshHome>/integrations/dsh-<渠道>/config.json`（支持 `dataDir` / `configPath` 覆盖），`bots` 数组（微信个人号是 `accounts`）里至少一条未被标记 `deletionPending` / `disabled` / `enabled: false` 的记录即算已配置；Office 没有机器人概念，按 `deviceId` + `deviceTokenRef` 判定。配置文件不存在视为未配置；JSON 解析失败、文档形状非法、读取失败（权限/IO）同样按未配置处理，但都会记一条带 `[dsh-im][channel-startup]` 标签与字段名（含中文意义）的日志，禁止静默吞掉。
  - `plugin-src/host/channels/imessage/index.mjs`：改走 `installProductionChannel`（与其它渠道同一条安装/清理路径），顺带获得按需启动与加载态 RPC 能力。
  - **渠道入口不再静态再导出重型 runtime/controller**：此前每个渠道入口文件末尾都有 `export { XxxRuntime } from '../../../../src/channels/<渠道>/<渠道>-runtime.mjs'` 之类的再导出，而入口本身是启动期就要 import 的——WhatsApp 的 `WhatsappRuntime` 顶层静态 import `@whiskeysockets/baileys`，于是「WhatsApp 一个机器人都没配」也会把 4.47MB 的 baileys chunk 拉回启动路径（实测该渠道 chunk 的静态闭包 5.80MB）。本版本删除 14 个渠道入口对 `src/channels/*/{*-controller,*-runtime,multi-bot-controller}.mjs` 与 `./connection-supervisor.mjs` 的静态再导出（仓库内没有任何调用方；需要这些类的调用方直接 import src 路径，或走 `createProductionController` 的惰性转发），并在文件末尾注释说明原因。修复后各渠道 chunk 静态闭包降到 0.90~1.63MB（共享 i18n chunk 0.91MB 本来就在启动路径上）。
  - **未配置渠道不再被 import**：`activateChannels` 原来会为 14 个渠道都调用 apply（只是不建 production），渠道代码、rpc 与 i18n 仍会被解析。现在宿主先 `probeChannelStartup()` 读配置，未配置的渠道**不 import 渠道模块**，只在 `plugin-src/host/channel-lazy-load.mjs` 的静态路由表（14 条 `*_RPC_CHANNEL` 常量，注释说明重复来源，单测与真实常量逐条比对）上挂一条**占位管理路由**：权限/请求体校验与真实安装走同一条 `registerManagementRpc` 路径，首次请求才 `import()` 渠道模块、安装真实 handler，并在**同一次调用内**转发（单飞、可并发首调用只装一次、`ctx.effect` 清理、安装失败记日志并返回可读启动错误）。真实安装通过 `config.rpcRouteBridge.setHandler()` 接管占位路由槽，不重复注册第二条路由（Connection 的 exact Fetch 路由重名会抛错）；不识桥接的渠道（如被注入 controller 的嵌入式装配）会释放占位路由后重试一次。已配置渠道仍走原路径（探测结果随参数传下去，避免二次读盘）。
  - 度量口径修正：之前只测「`import('lib/index.js')`」，不含真正的 `applyChannels`（会 import 14 个渠道模块与它们的 production 模块）。修正后同机交替 5 次取中位（CPU user+sys / 峰值 RSS）：①只要入口 **0.58s / 91MB**；②入口 + 14 个渠道模块 + 14 个 production 模块（≈旧启动会 import 的模块集合）**3.18s / 203MB**；③修完后「已配置渠道 import、未配置不 import」（本机只配置飞书）**1.63s / 125MB**。与旧单文件产物直接交替对比：**3.35s / 214MB → 1.49s / 126MB**（中位，CPU 省约 1.86s、RSS 省约 88MB；机器上同时有其它全套测试在跑，wall 时间噪声大，故用 CPU 与峰值 RSS）。
  - 实测（同机、连跑交替 5 次取中位，仅统计 `import('lib/index.js')` 这一层）：顶层导入 CPU 时间约 **966ms → 332ms**、RSS 约 **219MB → 91MB**；入口体积 **10.5MB → 178KB**，重型依赖落到按需 chunk（最大的 4.47MB baileys/WhatsApp chunk 与 2.04MB 飞书 SDK chunk 都不在入口的静态闭包里）。完整启动口径见下方「度量口径修正」。
  - **Startup performance: lazy, per-channel loading plus code splitting.** The host entry used to import all 14 channels, each of which imported its `production.mjs`, which in turn imported the heavy platform SDKs; `apply()` also created a production for every channel even with zero bots configured. The entry is now a lazy name→loader table, each channel's `production.mjs` is only `await import(...)`-ed inside `createProduction`, and channels without a configured bot mount only their management RPC (no SDK, no connection, no timer). The first management request on such a channel initializes it inside that same call, so the settings page keeps working.

### Tests / 测试

- 新增 `test/host-channel-lazy-startup.test.mjs`：守护「宿主入口不静态 import 渠道模块」「每个渠道入口只在 `createProduction` 内动态 import `production.mjs`」「注入覆盖仍优先」「配置探测（缺失 / 空数组 / 删除中 / accounts / Office 设备 / JSON 损坏并记日志）」「未配置渠道只挂 RPC、首次请求才创建 production、删机器人后不重建」「已配置渠道启动即创建 production」「懒初始化失败只报一次错」「构建产物启动路径不静态引用重型 chunk 与渠道 RPC 提供者」。
- `test/channels/shared/startup.test.mjs`：fixture 显式使用 `onDemandStartup: false`（该文件验证的是旧的「启动即创建 production」语义），组合宿主用例补上 `/imessage` 路由（未配置渠道只挂 RPC），并补注释说明按需启动由新用例覆盖。
- `scripts/verify-package.mjs`：内容校验改为「入口 + 全部 `lib/chunks/*.js`」；新增启动路径校验——渠道 RPC 路由字面量与重型 chunk 不得出现在入口、每个渠道必须有专属惰性 chunk、入口静态引用的 chunk 合计不超过 4MB 且单个不超过 1MB、最大的 chunk 不得被入口静态引用。

## [5.8.43] - 2026-11-19

### Added / 新增

- **飞书「实时过程卡」正文顶部新增「会话：<会话id>」行**，便于和 dsh 侧的会话对照：运行中 / 已完成 / 已停止 / sealed 溢出块（历史溢出卡）四种状态都渲染这一行，且始终位于所有过程块与折叠面板之前；会话 id 尚未解析（undefined）或解析不到（null）时不渲染，下次渲染重试。
  - `src/channels/feishu/feishu-cards.mjs`：`stepStreamCard(rawBlocks, options)` 新增可选 `sessionId`，为非空字符串时在 `body.elements` 最顶部插入 `{ tag: 'markdown', content: t('会话：{sessionId}', { sessionId }) }`（JSDoc 同步更新）；`splitStepStreamCardBlocks(blocks, limit, maxTables, stepCardPanels, controls, sessionId)` 追加第 6 个位置参数并透传给内部的 stepStreamCard 字节预算估算调用，保证预算估算与真实渲染字节一致。
  - `src/channels/feishu/bridge.mjs`：`#ensureStepCard` 卡片状态新增 `sessionId: undefined` 字段（口径同 `workspaceTitle`：undefined=未解析，null=解析不到）；`#renderStepCardNow` 在 workspaceTitle 快照处一并解析——会话同步卡直接用 `card.sessionSyncSessionId`，普通 IM 卡用会话绑定表 `sessionFor(card.key)`，解析不到保持 null 下次渲染重试——并把解析结果穿进 `splitStepStreamCardBlocks` / `#syncStepCardChunks` / `#persistMirrorState` 三处，镜像 `lastContent` 与实际渲染内容逐字节一致（Issue-326 同口径教训）；封存路径 `#finishStepCard`（完成/停止/中止）与溢出封存 `#rotateStepCard` 同样兜底解析并穿透，保证所有状态的卡片（含字节预算）都带会话行。
  - i18n：新增中文键 `'会话：{sessionId}'`（en=`Session: {sessionId}`、ru=`Сессия: {sessionId}`，入 `src/channels/shared/i18n-en/feishu.mjs` 与 `src/channels/shared/i18n-ru/feishu.mjs`，占位符逐字节保留）；`test/channels/shared/i18n-coverage.test.mjs` 全绿。
  - **The Feishu live task-progress card now shows a top 「Session: <id>」 line in its body for correlation with the dsh session**: rendered on every status (running / completed / stopped / sealed spill chunks), always placed above every process block and panel. The id resolves from the session-sync card's target session, or from the conversation's session binding for plain IM cards, staying null (and retrying on the next render) when unresolvable.

## [5.8.42] - 2026-11-18

### Changed / 变更

- **切换工作区只影响发起切换的那一个话题 / 私聊；其他话题的会话绑定原地保留，各自继续在原目录里对话**（旧行为是把该机器人所有话题的会话绑定一起清空，于是「切一个地方、别的全变新会话」）。`src/channels/shared/bot-workspace-store.mjs`：
  - `setWorkspace(botId, value, opts)` 新增 `clearScopes` / `clearSession` / `carryRetainedBindings` / `switchScope` / `source` / `actorChatId` / `actorMessageId` / `onCommitted` 等可选参数，把「会话绑定处置」抽成 `#transitionSessionBindings()`：有键要清时**先推进代际**（切换前解析出的会话句柄自动失效，排队中的旧写入写不回新目录），再让 `carryRetainedBindings`（`createBotWorkspaceScope` 内新增）把「不受本次切换影响」的绑定原地重戳到新代际（只动 `generation` / `conversationGeneration` / `conversationKey` 三个记账字段，持久形态 `state.sessions` 一个字都不改），最后只清发起处的 key。`switchScope: 'all'` 走旧的「清空该机器人全部绑定」；两个新参数都不传 = 老调用方，行为与改动前逐字节一致。
  - **没有发起话题的切换（管理页改目录 / 启动归位）不清任何绑定、也不推进代际**：`gui:bot-workspace`（管理页改机器人工作目录）与 `startup:constrain`（`constrainBotWorkspace` / `constrainConfiguredBotWorkspaces`）传 `clearScopes: []`，`#transitionSessionBindings()` 直接走 A 分支早返回（`generationBefore === generationAfter`，`retainedCount: null`）——所有已有会话句柄继续有效、老话题的下一条消息仍然复用原会话，只有新建会话才用新目录；不再需要 `stateFor` / `carryRetainedBindings`。
  - `bindWorkspaceSession(conversationKey, sessionId, opts)`：跨目录采纳 Session（`/session`、会话列表卡的「使用该会话」）同样按「只影响发起处」（`clearScopes` 缺省 `[conversationKey]`），返回值新增 `botWorkspaceChanged` / `previousWorkspace` / `switchScope` / `clearedKeys` 供回执使用。
  - `invalidateSessions()` / `beginRemoval()` 保持「清空全部绑定」的语义（那是作废本身、机器人被删除本身），只补事件日志，便于把「显式作废」与「切换误伤」区分开。
  - `createBotWorkspaceScope(harness, { …, workspaceSwitchScope })`、`createWorkspaceAwareController({ …, workspaceSwitchScope })`、`constrainConfiguredBotWorkspaces({ …, switchScope })` 接收开关；十个渠道的 `plugin-src/host/channels/*/production.mjs`（feishu / qq / shared 文本桥族 / dingtalk / matrix / slack / wecom / wecom-app / weixin / whatsapp）按「机器人级 `botConfig.workspaceSwitchScope` > 渠道/全局 `config.workspaceSwitchScope`」下发到 scope、管理页 controller 与启动归位。

### Added / 新增

- **回滚开关 `workspaceSwitchScope`**（新增模块 `src/channels/shared/workspace-switch-scope.mjs`）：`'topic'`（默认，新行为：只清发起处）/ `'all'`（旧行为：清空该机器人全部会话绑定）。只认这两个值——缺省、拼写错误、大小写以外的一切值都按 `topic` 处理，避免一个手改坏的配置把「清空全部绑定」这个破坏性行为打开。导出 `DEFAULT_WORKSPACE_SWITCH_SCOPE` / `normalizeWorkspaceSwitchScope()` / `resolveWorkspaceSwitchScope()`（按优先级取第一个有值的配置：机器人级 > 渠道/全局 > 默认）。机器人级配置在 `src/channels/feishu/plugin-config-store.mjs` 归一化，且**只在显式配置时落盘**（既有配置文档的持久化形状不变）；全局配置在 `plugin-src/host/index.mjs` 的 `channelConfig()` 里下发到每个渠道（未配置时不写这个键）。
- **新增工作区切换事件日志 `workspace-events.jsonl`**（新增模块 `src/channels/shared/workspace-event-log.mjs`）：一行一条 JSON append，用来回答「这次切换到底清了谁的绑定、保留了谁、切前切后是哪个目录」。为什么不走 logger：切换是本插件最容易「把别人的对话弄丢」的操作，事后追责需要按 `botId` / 事件 id 精确 grep，而 logger 会按渠道/机器人前缀各写一遍、还可能被 pretty-print 折成多行。默认落 `<DSH_HOME>/integrations/dsh-im/workspace-events.jsonl`（一份日志看懂所有渠道；测试临时目录/自定义 dataDir 就近写在文档旁边，绝不往真实 DSH_HOME 里写，也可用 `path` / `dshHome` 显式覆盖）。事件 `workspace.switch.begin` / `workspace.switch.commit` / `workspace.switch.rollback`，`stage` 区分 `clear` / `constrain` / `adopt` / `conversation` / `invalidate` / `remove`；字段固定、顺序固定、缺失写 `null`（`event` / `stage` / `source` / `botId` / `fromWorkspace` / `toWorkspace` / `generationBefore` / `generationAfter` / `clearedKeys` / `retainedCount` / `actorChatId` / `actorMessageId` / `eventId` / `time`），事件 id 形如 `WS-XXXXXXXX`；未传 `source` 的调用方额外补一条 `switch.missing-source`（共用同一 `eventId` 与时间戳）把「谁干的」从日志里暴露出来，而不是被静默当成正常切换。写日志永远不影响切换本身：任何写入失败只 warn、绝不向上抛。目录 `0700`、文件 `0600`。
- **切换成功通知改成四要素文案**：`src/channels/shared/workspace-command.mjs` 新增并导出 `workspaceSwitchNotice(summary, { privateChat })`——①切到哪个目录（`from → to`，无 `from` 时只写 `to`）、②影响范围只有发起处（私聊写「本私聊」，话题写「本话题」）、③其他话题的对话不受影响、继续在各自目录里进行、④发起处下一条消息将新建会话（使用新目录）。只在「只影响发起处」的新语义且本次确实清了绑定（`switchScope === 'topic'` 且 `clearedKeys` 非空）时返回文案；回滚到旧行为（`'all'`）或本次一个绑定都没清时返回 `null`，调用方沿用原回执，保证旧行为下输出逐字节不变。已接入 `/ws`、`/wsnew`、`/session` 三个命令与飞书卡片/菜单入口。
- i18n：新增 `src/channels/shared/i18n-en/workspace-switch.mjs` 与 `src/channels/shared/i18n-ru/workspace-switch.mjs`（6 个键：本话题 / 本私聊 / 切换头两式 / 影响范围 / 下一条消息新建会话，占位符逐字节保留），并入 `i18n-en.mjs` / `i18n-ru.mjs`。

### Fixed / 修复

- **飞书：私聊主界面切换工作区后「切了没生效」**（`src/channels/feishu/bridge.mjs`）：新增 `#workspaceSwitchClearScopes(key, { threadId, messageId })` 与 `#isPrivateChatKey()`，`/ws`、`/wsnew`、`/session` 的文本命令入口、菜单卡按钮、编号回复、会话列表卡「使用该会话」共用同一份「该清哪些会话键」判定——主界面消息被合成成一个 managed 话题键时，连它的 chat 级 scope key（私聊 `p2p:<openId>`）一起清，否则下一条不 @ 机器人的消息仍在旧目录复用旧会话；话题 thread 里的切换只清本话题；群里的 managed 话题键只清本键（群主界面的共享会话不是这次切换的发起处，清它才是误伤）。卡片按压拿不到原始事件，因此 `originThreadId` / `originMessageId` 只由手里还有原始事件的入口（编号回复）传入，绝不拿卡片自身的消息 id 冒充发起消息。

### Tests / 测试

- 新增 `test/workspace-switch-scope.test.mjs`（15 例）：话题 A 内的切换只清 A、B 继续复用原会话；`clearScopes` 精确清理；切换只动发起机器人的绑定；管理页改目录一个绑定都不清且全部保持可用；启动归位返回 `{from,to}` 但不清绑定、不推进代际；`constrainConfiguredBotWorkspaces` 在回滚开关关闭时保留全部绑定；`'all'` 回滚开关恢复「清空全部」；无新参数的旧 `setWorkspace` 调用形状仍然清空全部映射；只有精确的 `'all'` 才打开破坏性回滚；`workspaceSwitchNotice` 的四要素文案；`/ws` 回执用四要素并在旧行为下回落原文案；一次切换的 begin/commit 两行共用同一个事件 id；没有发起对话的切换记录前后相等的代际与空的 `clearedKeys`；缺 `source` 时额外补 `switch.missing-source`；私聊主界面同时清 scope key 与 managed 话题键。
- 既有用例按新语义更新：`test/channels/feishu/bridge.test.mjs`、`test/channels/shared/default-workspace-production.test.mjs`、`test/conversation-workspace-bind-recovery.test.mjs`、`test/conversation-workspace-commands.test.mjs`、`test/conversation-workspace-races.test.mjs`、`test/default-workspace.test.mjs`、`test/host-notice-severity.test.mjs`、`test/session-bind-store.test.mjs`、`test/workspace-lock.test.mjs`、`test/workspace.test.mjs`。

## [5.8.41] - 2026-11-18

### Added / 新增

- **所有 IM 的「📊 状态」呈现面新增「🖥 当前会话状态」字段**：展示当前绑定 Harness 会话的真实运行态（共享 `sessionRuntimeState()` 四态口径——`asking` 等回答 / `running` 运行中 / `stale` 异常·疑似超时（附「（已静默 X）」，X 复用 `formatQueueElapsed`，`updatedAt` 缺失时天然不判 stale）/ `idle` 空闲）；**仅在会话已绑定时出现，未绑定时完全不出现该行**。asking 信号 = 该会话 pendingInteractions/approvals 计数 > 0。
  - `src/channels/shared/im-status.mjs`：`buildImPlanningStatus()` 在归一化 counts 之后新增 `sessionState = sessionRuntimeState({ running, asking: waitingCount > 0, updatedAt, now })`，冻结快照新增 `sessionId`（非空字符串归一，否则 null）、`sessionState`、`sessionSilentText`（仅 stale 时为已静默时长）三个字段；`tasks[].state` 保持现状口径（不含 asking 的 sessionRuntimeState 结果，任务行不出现「asking」）。抽出可导出纯 helper `imSessionStateText(state, { silentText })`（等回答/运行中/异常·疑似超时（含已静默时长）/空闲 唯一文案源）；`imPlanningStatusRows()` 在 `status.sessionId` 为非空字符串时于 phase 行之后、queued 行之前插入 `{ id: 'session-state', text: t('🖥 当前会话状态：{state}', { state }) }` 行。
  - `src/channels/shared/text-harness-bridge.mjs` / `src/channels/feishu/bridge.mjs`：两处 `#imPlanningStatus` 均已传 `questions`/`approvals`（asking 由 `buildImPlanningStatus` 内部推导），调用链确认无需改参数；飞书状态卡 `statusCard()`（`src/channels/feishu/feishu-cards.mjs`）渲染共享 `imPlanningStatusRows`，新行自动出现（doc 注释补一句新行说明）。
  - `src/channels/shared/status-command.mjs`：不改代码——无 planning 快照时的既有三行 fallback 保持逐字节不变；planning 存在时新行走共享 rows 自然出现。
  - QQ 助手中心（`src/channels/qq/qq-menu.mjs`）：`qqMenuView()` main/status 两视图在「任务状态」行之后新增同字段行；取数全部 best-effort（`workspaceSession(sessionId, key)?.isRunning(options)` / `sessionUpdatedAt(sessionId, options)` / 新增可选参数 `asking`，由 `src/channels/qq/qq-bridge.mjs` 调用处传 `#pendingInteractions.has(key) || #approvals.hasPending(key)`），以文件内一致的 `Promise.allSettled` 非抛错风格包读取——任一读取被拒整行不显示，`sessionUpdatedAt`/`isRunning` 能力缺失按 /status 同口径降级（二态判定 / 视为未运行），绝不猜；仅当 sessionId 已绑定时才尝试取数与显示。
  - i18n：新增中文键 `'🖥 当前会话状态：{state}'`、`'异常·疑似超时（已静默 {silent}）'`、`'异常·疑似超时'`（en/ru 均入 `src/channels/shared/i18n-{en,ru}/shared-c.mjs`，占位符逐字节保留）；`'等回答'`/`'运行中'`/`'空闲'` 复用既有字典键。
  - **Every IM 「📊 状态」 presentation gains a 「🖥 当前会话状态」 field showing the bound Harness session's real runtime state** (the shared `sessionRuntimeState()` four states — `asking` 等回答, `running` 运行中, `stale` 异常·疑似超时 with a 「（已静默 X）」 duration from `formatQueueElapsed`, `idle` 空闲); **the row appears only while a session is bound and is omitted entirely otherwise**. `buildImPlanningStatus()` carries `sessionId` / `sessionState` / `sessionSilentText` in the frozen snapshot and exposes the shared `imSessionStateText()` wording helper; `imPlanningStatusRows()` inserts the `session-state` row between the phase and queued rows. The Feishu status card and text fallbacks render it through the shared rows, every text channel's `/status` inherits it, the QQ assistant center main/status views show the same field on best-effort reads (any rejected read hides the row; missing capabilities degrade exactly like /status), and the legacy three-line /status fallback without a planning snapshot stays byte-identical.
  - 测试：`test/channels/shared/i18n-coverage.test.mjs` 全绿；既有用例中断言绑定会话精确行序/行集的两处（`test/im-status.test.mjs` 的「已运行」行集、QQ 菜单精确 detail 断言）预期由测试角色随后按新行更新，本轮未改动任何 test/ 文件。

## [5.8.40] - 2026-11-17

### Added / 新增

- **任务完成通知新增主会话性能字段**：完成通知（✅[完成]）的字段块在「耗时」之后追加四行——`模型`（provider/model/推理 effort）、`步数·工具调用`、`Token`（入/出/缓存读/缓存写/推理累计）、`上下文`（prompt 侧已用 token / 上下文窗口，四舍五入百分比）。任一缺值落「—」，与超时通知字段约定一致；失败通知不变。
  - `plugin-src/host/workspace-notifier.mjs`：`turn/start` state 新增 `contextWindow`（来自 agent-loop 的 `request/context` 事件 `data.contextWindow`，只接受正安全整数）与 `pressureTokens`（`assistant/message` 里按 `inputTokens + cacheReadTokens + cacheWriteTokens` 采样最近一次模型调用的 prompt 侧占用，与 harness `dsh-token-meter` 的 `pressureFrom` 同口径；被中断消息也计入）。抽出共享 `tokenUsageLine(usage)` 供超时/完成通知复用；新增 `completionMetricsLines(...)`；`completedNotice` 接受 `metrics` 并在耗时行后展开，`composeTurnNotice` 用回合 state 生成，族级压发的冻结快照因此一并带上这些字段。Token 缩写 `formatTokens` 的万位统一为 2 位小数。
  - **Task-completion notices now carry four main-session performance fields** appended after the elapsed-time line: `模型` (provider/model/effort), `步数·工具调用`, `Token` (input/output/cache-read/cache-write/reasoning totals) and `上下文` (prompt-side used tokens / context window, rounded percentage). Missing values render as 「—」, matching the timeout-notice convention; failure notices are unchanged. `request/context` supplies the window and `assistant/message` samples prompt-side occupancy; the frozen family-suppression snapshot carries the fields too.
  - 测试：`test/workspace-notification.test.mjs` 新增 3 例（四行数值正确 / 缺数据落「—」/ 既有 timeout 断言保持），全量测试通过。

## [5.8.39] - 2026-11-17

### Added / 新增

- **「工作区切换插件扩展点」新增「隐藏（排除）工作区」能力：provider 的 `resolve()` 可返回 `exclude` 路径，dsh-im 把这些路径从工作区选择面隐藏；新增能力标记 `ctx.dshIm.workspaceSwitchExcludeVersion === 1`**。方向铁律不变——dsh-im 仍是扩展宿主，只暴露通用 API，绝不反向依赖/引用任何具体插件。
  1. **注册表**（`src/channels/shared/workspace-switch-options.mjs`）：`resolve()` 返回值在原有「选项数组 / `{ options }`」之外接受可选 `exclude`（数组），即 `{ options?, exclude? }`。规范化：trim、非空、≤1024 字符、必须是绝对路径或 `ssh://<host>/<绝对路径>`、拒绝控制字符；去重（尾部斜杠归一，单提供者内与跨提供者都去重）；**单提供者最多 64 条**（`WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS`，超出静默截断）；非法条目**逐条丢弃**并记一条 debug `[dsh-im] dropped <n> invalid workspace switch exclude path(s) from <providerId>`；`exclude` 不是数组整体忽略（不报错）。`collect()` 返回值改为 `Object.freeze({ options, excludePaths })`（两个都是冻结数组），无提供者时 `{ options: [], excludePaths: [] }`。新增导出常量 `WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS`(64) / `WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS`(256) 与纯函数 `filterExcludedWorkspacePaths({ paths, current, excludePaths })`：输入去重、非法条目忽略、**current 永不隐藏**、最多采纳 256 条隐藏路径、永不抛错。
  2. **宿主服务面**（`plugin-src/host/index.mjs`）：`ctx.dshIm` 新增 `workspaceSwitchExcludeVersion: 1`（注释写明：provider 的 `resolve` 可返回 `exclude` 路径，dsh-im 把这些路径从工作区选择面隐藏；旧版没有该成员，消费者据此跳过）。
  3. **共享列表/命令**（`src/channels/shared/workspace-command.mjs`，可选参数，缺省行为逐字节不变）：`workspacePathSnapshot(harness, { …, excludeWorkspacePaths })` 在算完 `paths`/`current` 后调用该回调（`try/catch` fail-open，抛错即返回未过滤列表），再用 `filterExcludedWorkspacePaths` 过滤；`workspaceListingCommand` / `runWorkspaceListCommand` 透传；`runWorkspaceCommand(text, harness, conversationKey, options = {})` 把 `options.excludeWorkspacePaths` 透传给 `/wsl` 列表、`/workspace <数字>` 序号解析、`/sessionlist <数字>` 序号解析与「默认遍历全部工作区」的路径集合；其它命令（含 `/conv` 序号）不变。
  4. **飞书**（`src/channels/feishu/bridge.mjs`）：`#collectWorkspaceSwitchOptions` 现在同时返回 `{ options, excludePaths }`（保留 `#workspaceSwitchAllowed()` 门禁与 fail-open：注册表异常/抛错 → `options=null`、`excludePaths=[]`）；`#showWorkspaces` **只收集一次**（同一 context）后 `filterExcludedWorkspacePaths` 过滤，`#rememberMenu` / `#rememberWorkspacePicker` 记**过滤后**的 paths，卡片渲染过滤后 paths（分页/`（当前）`/按钮行为不变）；`/ws`、`/wsl` 数字回复与 `/workspace N`、`/m` 菜单卡工作区下拉、`/sessionlist N` 序号解析全部走同一份过滤列表；桥内两处 `runWorkspaceCommand(...)` 调用传第 4 参 `{ excludeWorkspacePaths }`。无 provider 时卡片与 5.8.38 逐字节一致（新增断言）。
  5. **Telegram / 共享文本桥**（`src/channels/shared/text-harness-bridge.mjs`、`src/channels/telegram/telegram-bridge.mjs`）：`runWorkspaceCommand` 两处调用传 `excludeWorkspacePaths`，工作区键盘卡「列表先过滤再 render」，按压刷新沿用过滤后的 `paths`；`>20 个工作区回落文本列表」的逻辑不变（隐藏后可见数回到 20 以内会重新出现键盘卡），回落文本列表同样过滤。Telegram 卡片路径允许触发**两次** provider 收集（一次过滤列表、一次收集注入按钮），已在文档写明。
  6. **文档**：`docs/被扩展说明.md` §1 能力表加 `workspaceSwitchExcludeVersion`、§2 扩展点 ⑤ 补「可隐藏工作区」、§9 新增 **9.9 隐藏（排除）工作区**（返回形状、路径规则、64/256 上限、共享 300ms deadline、fail-open、current 永不隐藏、影响面、未接入面、失败日志与排障）、§9.7/§9.8 补齐 5.8.39 代码位置、测试与部署事实。
  **The workspace-switch extension point gains a "hide (exclude) workspaces" capability: a provider's `resolve()` may return `exclude` paths, which dsh-im hides from the workspace switcher; new capability marker `ctx.dshIm.workspaceSwitchExcludeVersion === 1`**. The direction rule is unchanged — dsh-im stays the extension host and only exposes a generic API, never depending on or naming a concrete plugin.
  1. **Registry** (`src/channels/shared/workspace-switch-options.mjs`): besides the existing "option array / `{ options }`", `resolve()` accepts an optional `exclude` array — i.e. `{ options?, exclude? }`. Normalization: trimmed, non-empty, ≤1024 chars, an absolute path or `ssh://<host>/<absolute path>`, control characters rejected; deduped (trailing slash normalized, both inside one provider and across providers); **at most 64 per provider** (`WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS`, silently truncated); invalid entries are **dropped one by one** with one debug line `[dsh-im] dropped <n> invalid workspace switch exclude path(s) from <providerId>`; a non-array `exclude` is ignored entirely (no error). `collect()` now returns `Object.freeze({ options, excludePaths })` (both frozen arrays), or `{ options: [], excludePaths: [] }` with no provider. New exported constants `WORKSPACE_SWITCH_EXCLUDE_MAX_PATHS` (64) / `WORKSPACE_SWITCH_EXCLUDE_TOTAL_MAX_PATHS` (256) and the pure function `filterExcludedWorkspacePaths({ paths, current, excludePaths })`: dedupes input, ignores invalid entries, **never hides `current`**, honours at most 256 hidden paths, and never throws.
  2. **Host service surface** (`plugin-src/host/index.mjs`): `ctx.dshIm` gains `workspaceSwitchExcludeVersion: 1` (the comment states that a provider's `resolve` may return `exclude` paths which dsh-im hides from the workspace switcher, and that an older build has no such member so consumers check it).
  3. **Shared listing/commands** (`src/channels/shared/workspace-command.mjs`; optional argument, byte-identical when omitted): `workspacePathSnapshot(harness, { …, excludeWorkspacePaths })` calls the lookup after computing `paths`/`current` (fail-open `try/catch`; a throw returns the unfiltered list) and filters via `filterExcludedWorkspacePaths`; `workspaceListingCommand` / `runWorkspaceListCommand` pass it through; `runWorkspaceCommand(text, harness, conversationKey, options = {})` forwards `options.excludeWorkspacePaths` to the `/wsl` listing, the `/workspace <index>` numbering, the `/sessionlist <index>` numbering and its workspace enumeration; every other command (including `/conv <index>`) is unchanged.
  4. **Feishu** (`src/channels/feishu/bridge.mjs`): `#collectWorkspaceSwitchOptions` now returns `{ options, excludePaths }` (keeping the `#workspaceSwitchAllowed()` gate and fail-open: a broken/throwing registry yields `options=null`, `excludePaths=[]`); `#showWorkspaces` **collects once** (one context) and then filters with `filterExcludedWorkspacePaths`, so `#rememberMenu` / `#rememberWorkspacePicker` store the **filtered** paths and the card renders them (pagination / `（当前）` / button behaviour unchanged); `/ws`/`/wsl` numeric replies, `/workspace N`, the `/m` menu card's workspace dropdown, and the `/sessionlist N` numbering all use that same filtered list; both in-bridge `runWorkspaceCommand(...)` call sites pass the 4th argument `{ excludeWorkspacePaths }`. With no provider the card is byte-identical to 5.8.38 (new assertion).
  5. **Telegram / shared text bridge** (`src/channels/shared/text-harness-bridge.mjs`, `src/channels/telegram/telegram-bridge.mjs`): both `runWorkspaceCommand` call sites pass `excludeWorkspacePaths`; the workspace keyboard card filters the list before rendering and a press refresh reuses the filtered `paths`; the "more than 20 workspaces falls back to the text list" rule is unchanged (hiding workspaces below the threshold brings the keyboard card back) and the fallback text list is filtered too. Telegram's card path may collect providers **twice** (once to filter the listing, once for the injected buttons) — documented.
  6. **Docs**: `docs/被扩展说明.md` gains `workspaceSwitchExcludeVersion` in the §1 capability table, a "can hide workspaces" note on extension point ⑤ in §2, a new **9.9 hide (exclude) workspaces** section (return shapes, path rules, the 64/256 caps, the shared 300 ms deadline, fail-open, `current` never hidden, affected surfaces, non-goals, logs and troubleshooting), and §9.7/§9.8 updated for the 5.8.39 code locations, tests and deployment facts.

### Fixed / 修正

- **文本桥不再套用飞书助手中心的「未绑定工作区」门禁（5.8.38 的用户可见缺陷）**：`src/channels/shared/text-harness-bridge.mjs` 的 `#collectWorkspaceSwitchOptions` 与 `#handleWorkspaceOptionPress` 不再调用 `#workspaceSwitchAllowed()`。理由：文本桥（Telegram 等）的 `/ws` 工作区按钮从来不受该门禁约束（共享 scope 把它实现成 `hasNotificationBinding(botId)`，属于飞书助手中心），插件注入行必须与同一张卡上的其它按钮同一口径；这道面上真正生效的是命令权限门禁（`evaluateInboundAccess(..., { isCommand: true })`）与卡片条目的 slot 归属。私有的 `#workspaceSwitchAllowed()` 保留给 5.8.39 的排除工作区（`#workspaceExcludePaths`）使用，注释里写明它不再用于注入行。飞书侧 `FeishuHarnessBridge.#collectWorkspaceSwitchOptions` / `#handleWorkspaceSwitchOptionPress` 的门禁**保持不变**。
- **工作区卡的 20 条上限判断前移到收集之前**：`TELEGRAM_WORKSPACE_CARD` 新增 `maxWorkspacePaths`（= `MAX_WORKSPACE_BUTTONS`），`#presentWorkspaceCommand` 在 `collect()` 之前用它判断；超过上限时直接回落文本列表，不再白等 300ms 预算、也不再调 provider 的 `resolve()`（可观察结果不变：仍然回落文本、仍然没有注入行）。
- **预算耗尽的日志不再冒充超时**：`src/channels/shared/workspace-switch-options.mjs` 里因剩余预算 ≤0 被**跳过**的提供者改为记 `[dsh-im] workspace switch option provider budget-exhausted: <id>`，与真正跑过并超时的 `timeout` 区分开；收集结果不变。
- **飞书 `snapshot.page` 死代码清除**：`#handleWorkspaceSwitchOptionPress` 里「取不到页号就用卡片快照页号」的分支实际不可达（调用方总给一个非负整数），已删除，页号一律取卡片路由 `route.workspacePage`（缺省 0）；`#rememberWorkspacePicker` 不再保存这个从未被读取的 `page` 字段。已知限制写进文档 §9.3：卡片路由被 `#cardKeys` 的 **200** 条容量淘汰后，旧卡再按压会**回到第 1 页**（仍能刷新、仍能拿到该卡当初的 `paths`/`current`）。
- **文档口径校正**（只改文档/注释，不改功能）：飞书的防重复是 `#queueCardAction` 的 in-flight **静默合并**（没有 `submitting`，也不回「正在切换工作区，请稍候。」），Telegram 才是 `submitting` + 该文案；过期文案按渠道分开（Telegram「这个列表已过期，请重新发送 /ws。」/ 飞书「这个插件选项已不可用，请重新发送 /ws。」，飞书没有 nonce/TTL）；「读不到门禁 → 按不允许 + 警告日志」只在共享文本桥成立（飞书 `#workspaceSwitchAllowed` 不 catch、不记日志、探针缺失时按允许）；写明整卡共享 300ms deadline 的真实含义（一家超时/耗尽预算会让**后面各家被跳过**，「各自只丢自己的选项」只适用于抛错与非法返回值）；`test/channels/telegram/workspace-option-card.test.mjs` 的用例数 16 → **17**（实为 17 个 `test(`）。
  **The text bridge no longer applies Feishu's assistant-center "unbound workspace" gate (the user-visible 5.8.38 defect)**: `#collectWorkspaceSwitchOptions` and `#handleWorkspaceOptionPress` in `src/channels/shared/text-harness-bridge.mjs` stop consulting `#workspaceSwitchAllowed()`. The `/ws` workspace buttons on a text channel never were gated by it (the shared scope implements that probe as `hasNotificationBinding(botId)`, a Feishu assistant-center concept), so an injected row must sit under the same rules as the rows around it; what actually protects this surface is the command-permission gate (`evaluateInboundAccess(..., { isCommand: true })`) plus the card entry's slot ownership. The private `#workspaceSwitchAllowed()` stays for 5.8.39's excluded workspaces (`#workspaceExcludePaths`), with a comment saying it is no longer used for injected rows. The Feishu gate in `FeishuHarnessBridge.#collectWorkspaceSwitchOptions` / `#handleWorkspaceSwitchOptionPress` is **unchanged**. The workspace card's 20-row cap is now decided **before** collecting (`TELEGRAM_WORKSPACE_CARD.maxWorkspacePaths`), so an over-cap listing neither spends the 300 ms budget nor calls `resolve()`; a provider skipped because the card's budget was already exhausted logs `budget-exhausted` instead of pretending to be a `timeout`; Feishu's dead `snapshot.page` fallback is gone (the page always comes from the card route, and a route evicted past the 200-entry cap refreshes on page 1 — now documented in §9.3), and `#rememberWorkspacePicker` no longer stores the never-read `page` field. Doc wording is corrected per channel (Feishu deduplicates silently through `#queueCardAction`, Telegram claims `submitting` and answers "正在切换工作区，请稍候。"; Feishu has no nonce/TTL and answers "这个插件选项已不可用，请重新发送 /ws。"; the "unreadable gate means not allowed" warning exists only on the shared text bridge; one shared deadline means a timeout/exhausted budget **skips the providers behind it**), and the Telegram card test count is corrected from 16 to **17**.

### Tests / 测试

- 新增 `test/workspace-switch-exclude.test.mjs`（9 例：`workspacePathSnapshot` 过滤与冻结 context、current 保留、回调抛错 fail-open、`{ excludePaths }` 形状、`/wsl` 过滤与稠密序号、无参行为逐字节不变、`/workspace N` 与 `/sessionlist N` 按可见列表解析、`/conv N` 保持全量序号）。
- `test/workspace-switch-options.test.mjs` 扩到 43 例（新增：collect 形状/冻结/跨提供者去重、exclude 规范化与逐条丢弃、非数组忽略、只隐藏不注入、单提供者 64 上限、合并 256 上限、抛错隔离、`filterExcludedWorkspacePaths` 的 current 保留/去重/上限/总函数性、飞书卡片隐藏与当前项保留、数字回复与列表一致、菜单卡下拉过滤、无 provider 逐字节一致、宿主 `workspaceSwitchExcludeVersion`；5.8.39 修正轮再 +1：预算耗尽被跳过的提供者记 `budget-exhausted` 而不是 `timeout`）。
- `test/channels/telegram/workspace-option-card.test.mjs` 扩到 22 例（新增：键盘卡隐藏被排除项、按压刷新沿用过滤后 paths、无 provider 逐字节一致、隐藏后 21→20 回到键盘卡、>20 时卡片不再收集（provider 的 `resolve()` 不被调用）、绑定门禁为 `false` 时注入行仍渲染且按压仍分派（命令权限门禁仍拦截）；既有的「注入选项 context」用例改为断言**两次收集**并写明原因，「未绑定工作区门禁」用例按 5.8.39 的口径反转）。
- `test/session-bind-command.test.mjs` 的源码扫描断言放宽为「`runWorkspaceCommand` 第 3 参仍是 conversationKey」（现在允许可选的 4 个参数）。
- **全量回归**：`node --test test/*.test.mjs test/channels/*/*.test.mjs` → **5660 例，通过 5658，失败 0，跳过 2**（不跑 build / vite / e2e）。其中 `test/host.test.mjs`、`test/channels/shared/i18n-coverage.test.mjs`、`test/assistant-options.test.mjs`、`test/channels/feishu/*.test.mjs`、`test/channels/telegram/*.test.mjs`、`test/workspace.test.mjs`、`test/conversation-workspace-commands.test.mjs`、`test/channel-conversation-workspace.test.mjs`、`test/conversation-workspace-switch-order.test.mjs`、`test/session-bind-command.test.mjs` 全绿。**未新增任何中文文案**（新增日志均为 debug/warn 英文前缀），i18n-coverage 保持全绿。
- New `test/workspace-switch-exclude.test.mjs` (9 cases: snapshot filtering with a frozen context, `current` kept, throwing lookup fail-open, the `{ excludePaths }` shape, `/wsl` filtering with dense numbering, byte-identical output without the option, `/workspace N` and `/sessionlist N` resolving against the visible list, `/conv N` keeping the full-list numbering).
- `test/workspace-switch-options.test.mjs` grows to 43 cases (new: collect shape/frozen/cross-provider dedupe, exclude normalization with per-item drops, non-array ignored, hide-only providers, the 64-per-provider cap, the 256 merged cap, throw isolation, `filterExcludedWorkspacePaths` keeping `current` / dedupe / cap / totality, the Feishu card hiding workspaces while keeping the current one, numeric replies matching the filtered list, the menu-card dropdown filtered, byte-identical card with no provider, and the host's `workspaceSwitchExcludeVersion`; the 5.8.39 correction round adds one more: a provider skipped for an exhausted budget logs `budget-exhausted`, not `timeout`).
- `test/channels/telegram/workspace-option-card.test.mjs` grows to 22 cases (new: the keyboard card hiding excluded workspaces, a press refresh reusing the filtered paths, byte-identical card with no provider, a 21→20 list coming back to the keyboard card, an over-cap listing collecting nothing, and a `false` binding gate that neither hides nor blocks the injected row while the command-permission gate still refuses); the existing "injected option context" case asserts **two collections** and says why, and the old "unbound workspace gate" case is inverted per the 5.8.39 rule).
- `test/session-bind-command.test.mjs`'s source scan now asserts "the 3rd argument is still the conversation key" (an optional 4th argument is allowed).
- **Full regression**: `node --test test/*.test.mjs test/channels/*/*.test.mjs` → **5660 tests, 5658 passing, 0 failing, 2 skipped** (no build / vite / e2e). It includes `test/host.test.mjs`, `test/channels/shared/i18n-coverage.test.mjs`, `test/assistant-options.test.mjs`, `test/channels/feishu/*.test.mjs`, `test/channels/telegram/*.test.mjs`, `test/workspace.test.mjs`, `test/conversation-workspace-commands.test.mjs`, `test/channel-conversation-workspace.test.mjs`, `test/conversation-workspace-switch-order.test.mjs`, and `test/session-bind-command.test.mjs`, all green. **No new Chinese literal was introduced** (every new log line is an English debug/warn prefix), so i18n-coverage stays green.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.38 → 5.8.39。源码改动：`src/channels/shared/workspace-switch-options.mjs`、`src/channels/shared/workspace-command.mjs`、`src/channels/feishu/bridge.mjs`、`src/channels/shared/text-harness-bridge.mjs`、`plugin-src/host/index.mjs`；测试：新增 `test/workspace-switch-exclude.test.mjs`，更新 `test/workspace-switch-options.test.mjs` / `test/channels/telegram/workspace-option-card.test.mjs`；文档：`docs/被扩展说明.md` §1/§2/§9（含 9.9）、`CHANGELOG.md`（本段）。**本轮主体只改源码/测试/文档；随后在构建副本 `/app/cache/dsh-im-build` 执行 `npm run build` 重建 `lib/index.js` / `lib/client.js` 并单独入库**（产物内 `workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` / `w2|` / `budget-exhausted` / `maxWorkspacePaths` 逐个验证存在；`lib/client.js` 仅版本号变化）。**仍未 `npm pack`、未 `pnpm install`、未重启 dsh、未 push**——版本已是 5.8.39，发布动作按 manage 的统一口径处理；运行中的进程仍是旧的 5.8.38 产物，要具备 5.8.39（含本轮门禁修正）需先打包安装再重启。
  `package.json` / `package-lock.json` move 5.8.38 → 5.8.39. Source: `src/channels/shared/workspace-switch-options.mjs`, `src/channels/shared/workspace-command.mjs`, `src/channels/feishu/bridge.mjs`, `src/channels/shared/text-harness-bridge.mjs`, `plugin-src/host/index.mjs`; tests: new `test/workspace-switch-exclude.test.mjs`, updated `test/workspace-switch-options.test.mjs` / `test/channels/telegram/workspace-option-card.test.mjs`; docs: `docs/被扩展说明.md` §1/§2/§9 (including 9.9) and `CHANGELOG.md` (this section). **The feature round itself touches source/tests/docs only; `lib/` was then rebuilt in the build copy `/app/cache/dsh-im-build` (`npm run build`) and committed separately** (`workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` / `w2|` / `budget-exhausted` / `maxWorkspacePaths` each verified present in the artifact; `lib/client.js` changes only in its version string). **No `npm pack`, no `pnpm install`, no dsh restart, no push** — the version is already 5.8.39, so the release step is managed centrally; the running process still serves the old 5.8.38 artifact and needs a packed/installed 5.8.39 plus a restart to gain it (including this round's gate fix).

## [5.8.38] - 2026-11-17

### Added / 新增

- **「工作区切换插件扩展点」从只有飞书补齐到 Telegram 工作区键盘卡 + 共享文本桥，覆盖范围与发展方向不变（dsh-im 是扩展宿主，其它插件注册进来，绝不反向注册到别的插件）**：参考实现（通知操作按钮 `registerActionProvider`，飞书 + Telegram 都支持）本来就跨两个渠道，本轮补上这个缺口。
  1. **通道透传**：`plugin-src/host/index.mjs` 的 `channelConfig` 除飞书外再给 **telegram** 附加 `workspaceSwitchOptions`（其它渠道 config 形状不变，助手中心 `assistantOptions` 仍然只给飞书）；`plugin-src/host/channels/telegram/production.mjs` 经 `runtimeOptions` → `TelegramRuntime` 新可选构造参数 → `TelegramHarnessBridge` → `TextHarnessBridge` 新可选构造参数 `workspaceSwitchOptions`（缺省 `null`）一路透传。
  2. **共享文本桥接入**（`src/channels/shared/text-harness-bridge.mjs`）：`#presentWorkspaceCommand` 发工作区卡前先 `collect()`（冻结 context：`channel`/`botId`/`botName`/`conversationKey`/`workspace`/`sessionId`/`signal`/`paths`/`current`），把选项交给 `render(listing, { nonce, options })`，并把 **slot → `{providerId, optionKey}` 映射 + 本次 `options`/`paths`/`current`** 存进该 nonce 的卡片条目（沿用既有 `#workspaceCards`：TTL 1 小时、最多 50 张、超容量淘汰最旧，绝不无界增长）。按压走独立的插件选项命名空间：非 nonce/归属/TTL 不合格回「这个列表已过期，请重新发送 /ws。」→ 与工作区按压同一条命令权限门禁（`evaluateInboundAccess(..., { isCommand: true })`，拒绝回 `COMMAND_PERMISSION_DENIED_MESSAGE` 且不分派）→ **（此处口径已由 5.8.39 修正）** 当时误把飞书助手中心的「未绑定工作区」门禁（`workspaceSwitchAllowed === false` 回「当前机器人未绑定工作区，暂不能切换。」）也套到了共享文本桥上，导致没配通知工作区绑定的 Telegram 机器人上工作区按钮照常可点、插件注入行却永远不渲染；5.8.39 已把这道门禁限定回飞书，文本桥只保留命令权限门禁 → `entry.submitting` 同步防重复（第二次回「正在切换工作区，请稍候。」，这一条是 Telegram 口径；飞书并发按压靠 `#queueCardAction` 的 in-flight 去重静默合并，没有该文案）→ `dispatch()`，有 `text` 用既有 `#answerInteractionCallback` 回一句（无则完全静默），失败回「插件选项执行失败，请稍后重试。」；成功后复用 `updateInteractionCard` 原地刷新同一张键盘（失败只记 warn，不假装成功）。工作区按压的重新标记也会带上注入行，不会把插件按钮刷掉。
  3. **Telegram 卡**（`src/channels/telegram/telegram-bridge.mjs`）：工作区行之后追加注入行（label 带可识别前缀 `🧩 `，最多 8 条）；按压编码用**第二个版本化命名空间 `w2|<nonce>|<slot>`**（不是飞书那种 `workspace_switch_opt:<providerId>:<key>`），最长 17 字节，远低于 Telegram 的 64 字节 `callback_data` 上限；新增 `parseTelegramWorkspaceOptionCallback`，并把卡片 `parse` 改成返回 `{ kind: 'workspace' | 'option', … }`，两族按压在共享桥分流到不同处理函数（旧 `w1|` 卡永远不会被误读成插件按压）。既有边界保留：`paths.length > 20` 时工作区卡返回 null 走文本列表，**这种情况下插件选项也不出现**（键盘卡不存在，没有地方画）。
  4. **契约与文档**：`docs/被扩展说明.md` §9 按代码重写覆盖范围（飞书 `/ws` 列表卡 + Telegram 工作区键盘卡 + 共享文本桥路径）、`w2|` 紧凑编码与 slot 语义、Telegram 20 个工作区上限、按压后的刷新方式（Telegram 用卡片快照重渲染，不重新收集）、无提供者逐字节一致、**未绑定工作区门禁（仅飞书；文本桥那份是误加，5.8.39 已移除）**、5.8.38 版本标记；§9.6 安全边界同步（仍是同进程注册、不反向注册、插件不能自己发消息、slot 映射只由 dsh-im 写读）。
  **The workspace-switch extension point now covers the Telegram workspace keyboard card and the shared text bridge, not just Feishu — same direction of growth (dsh-im is the extension host, other plugins register into it, never the reverse)**: the reference implementation (notification action buttons via `registerActionProvider`, supported on Feishu *and* Telegram) already spanned two channels; this round closes that gap.
  1. **Channel pass-through**: besides Feishu, `channelConfig` in `plugin-src/host/index.mjs` now also attaches `workspaceSwitchOptions` for **telegram** (every other channel's config shape is unchanged, and the assistant-hub `assistantOptions` stays Feishu-only); `plugin-src/host/channels/telegram/production.mjs` forwards it through `runtimeOptions` → the new optional `TelegramRuntime` constructor argument → `TelegramHarnessBridge` → the new optional `TextHarnessBridge` constructor argument `workspaceSwitchOptions` (default `null`).
  2. **Shared text bridge** (`src/channels/shared/text-harness-bridge.mjs`): `#presentWorkspaceCommand` runs `collect()` before sending the card (frozen context: `channel` / `botId` / `botName` / `conversationKey` / `workspace` / `sessionId` / `signal` / `paths` / `current`), hands the options to `render(listing, { nonce, options })`, and stores the **slot → `{providerId, optionKey}` mapping plus this render's `options`/`paths`/`current`** on that nonce's card entry (reusing `#workspaceCards`: 1 h TTL, 50-card cap, oldest evicted, never unbounded). A press takes its own plugin-option namespace: a bad nonce/ownership/TTL answers "这个列表已过期，请重新发送 /ws。" → the same command-permission gate as a workspace press (`evaluateInboundAccess(..., { isCommand: true })`, denial answers `COMMAND_PERMISSION_DENIED_MESSAGE` and never dispatches) → *(this wording was corrected in 5.8.39)* the Feishu assistant-center unbound-workspace gate (`workspaceSwitchAllowed === false` answers "当前机器人未绑定工作区，暂不能切换。") — which 5.8.38 also applied to the shared text bridge, so a Telegram bot without a notification binding still had working workspace buttons but never saw an injected row; 5.8.39 limits that gate back to Feishu and leaves only the command-permission gate on text bridges → a synchronous `entry.submitting` claim (a second press gets "正在切换工作区，请稍候。" — the Telegram wording; concurrent Feishu presses are silently merged by `#queueCardAction`'s in-flight dedupe and get no such text) → `dispatch()`; a `text` answer is delivered through the existing `#answerInteractionCallback` (a silent provider stays silent), a failure answers "插件选项执行失败，请稍后重试。", and a success refreshes the same keyboard in place through `updateInteractionCard` (failures log one warn; success is never faked). A workspace press's re-mark now also re-renders the injected rows instead of dropping them.
  3. **Telegram card** (`src/channels/telegram/telegram-bridge.mjs`): injected rows are appended after the workspace rows (label prefixed with the recognizable `🧩 `, at most 8); the press is encoded in a **second versioned namespace `w2|<nonce>|<slot>`** (not Feishu's `workspace_switch_opt:<providerId>:<key>`), at most 17 bytes — far below Telegram's 64-byte `callback_data` budget; new `parseTelegramWorkspaceOptionCallback`, and the card `parse` now returns `{ kind: 'workspace' | 'option', … }` so the shared bridge routes the two families separately (an old `w1|` card can never be mis-read as a plugin press). The existing boundary is preserved: with `paths.length > 20` the workspace card returns null and the text list takes over, **and the injected options do not appear there either** (no keyboard card exists to draw them on).
  4. **Contract and docs**: `docs/被扩展说明.md` §9 is rewritten to match the code — coverage (Feishu `/ws` list card + Telegram workspace keyboard card + the shared text bridge path), the compact `w2|` encoding and slot semantics, the 20-workspace Telegram cap, how a press refreshes the card (Telegram re-renders from the card snapshot, no re-collect), byte-identical behaviour with no provider, the **unbound-workspace gate (Feishu only; the text-bridge copy was a mistake, removed in 5.8.39)**, and the 5.8.38 version marker; §9.6's security boundaries are synced (still same-process registration, never reversed, a plugin cannot send messages itself, the slot mapping is only written and read by dsh-im).

### Changed / 变更

- **飞书侧上一轮（`ee3bfbd4`）的六项加固随本轮一并入库与发布**（源码已在那次提交，但当时的 `lib/` 产物未包含）：① 整卡**共享单一 300ms deadline**（不是每提供者 300ms）；② 冻结 context 与 `paths` 的**冻结拷贝**（写不进伪工作区按钮）；③ 每次点击有自己的 **`AbortSignal`**（超时 abort，`handle()` 可观察并收工）；④ 失败开放与逐条丢弃；⑤ `style` **生效**（落到飞书按钮 `type`）；⑥ 按 **message id** 记住被点那张卡的快照（翻页保持、旧卡按压仍取它当初那份 `paths`/`current`）+ **未绑定工作区门禁**（`workspaceSwitchAllowed === false` 时不渲染注入项、拿到旧动作值也不分派；**飞书口径**——同轮的文本桥接入误把它一起套到 Telegram 上，5.8.39 已修正）。
  **契约口径（与 5.8.37 相比的形状描述变化，不是破坏性变更）**：`workspaceSwitchVersion` 仍为 `1`；`collect(context).paths` 是**冻结拷贝**（不是只读引用）；`collect` 的 `signal` 是发卡取数信号（没有就 `null`），而 `dispatch` 的 `signal` 一定是**这一次点击自己的** `AbortSignal`；`channel` 取值从「恒为 feishu」扩展为 `'feishu' | 'telegram'`；`handle()` 返回 `true`/`null`/`undefined` 时**完全没有回话**（Telegram 不弹 toast）。
  **The six Feishu hardening items from the previous round (`ee3bfbd4`) ship with this release** (the source landed in that commit, but the `lib/` artifact of that time did not include it): ① one **shared 300 ms deadline** for the whole card (not 300 ms per provider); ② a frozen context and a **frozen copy** of `paths` (a provider cannot push a fake workspace button in); ③ every press gets its own **`AbortSignal`** (aborted on timeout so `handle()` can stop); ④ fail-open with per-item drops; ⑤ `style` now **takes effect** (mapped onto the Feishu button `type`); ⑥ per-**message id** snapshots of the pressed card (page preserved; an old card press still sees the `paths`/`current` it rendered with) plus the **unbound-workspace gate** (with `workspaceSwitchAllowed === false` no injected option renders and an old action value is not dispatched — **Feishu semantics**; the same round's text-bridge wiring wrongly applied it to Telegram too, corrected in 5.8.39).
  **Contract wording changes (descriptive, not breaking, versus 5.8.37)**: `workspaceSwitchVersion` stays `1`; `collect(context).paths` is a **frozen copy** (not just a read-only reference); `collect`'s `signal` is the card's data/send signal (`null` when there is none) while `dispatch`'s `signal` is always **that press's own** `AbortSignal`; `channel` widens from "always feishu" to `'feishu' | 'telegram'`; and when `handle()` returns `true`/`null`/`undefined` there is **no answer at all** (Telegram shows no toast).

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.37 → 5.8.38。源码改动：`plugin-src/host/index.mjs`（`channelConfig` 给 telegram 加键）、`plugin-src/host/channels/telegram/production.mjs`（`runtimeOptions` 透传）、`src/channels/telegram/telegram-runtime.mjs`（可选构造参数 + 传给桥，含 `botId`）、`src/channels/telegram/telegram-bridge.mjs`（注入行渲染、`w2|` 编码/解析、`parse` 分族）、`src/channels/shared/text-harness-bridge.mjs`（收集/卡片条目 slot 映射/按压门禁与分派/刷新、`botId` 字段）、`docs/被扩展说明.md` §2/§9 重写、`CHANGELOG.md`（本段）。新增 `test/channels/telegram/workspace-option-card.test.mjs`（17 例）；更新 `test/host.test.mjs`（telegram 现在带 `workspaceSwitchOptions`、助手中心仍只给飞书）与 `test/workspace-switch-options.test.mjs`（旧断言「telegram 没有该键」改为「与飞书共享同一注册表」，其它渠道仍没有）。
- 定向 `node --test` 全绿：`test/workspace-switch-options.test.mjs`（25）、`test/channels/telegram/*.test.mjs`（365，含新增 17 例）、`test/channels/shared/*.test.mjs`（901，含 i18n-coverage 15）、`test/host.test.mjs`（11）。**未新增任何中文文案**（复用既有 `这个列表已过期，请重新发送 /ws。`、`正在切换工作区，请稍候。`、`插件选项执行失败，请稍后重试。`、`当前机器人未绑定工作区，暂不能切换。`、`COMMAND_PERMISSION_DENIED_MESSAGE`），i18n-coverage 因此保持全绿。未引入 e2e、未联网。
- **构建与部署事实**：本轮先在仓库提交源码/测试/文档，再在构建副本 `/app/cache/dsh-im-build`（rsync 当前源码，复用已有 `node_modules`，不重装）`npm run build` 重建 `lib/index.js` / `lib/client.js` 并拷回仓库**单独入库**（产物里逐个验证 `workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` / 新的 Telegram 编码标记 `w2|` 存在）；随后 `npm pack` 出 `xmanrui-dsh-im-5.8.38.tgz` 到 `/app/cache/my/github/` 并跑 `scripts/verify-package.mjs`，包内 `package/lib/index.js` 与仓库 `lib/index.js` sha 一致；再把 `/root/.dsh/profiles/web/package.json` 的 `@xmanrui/dsh-im` spec 改成 `file:/app/cache/my/github/xmanrui-dsh-im-5.8.38.tgz` 并 `pnpm install`，核对 `node_modules/@xmanrui/dsh-im/package.json` 版本 5.8.38 与 `lib/index.js` sha 一致。**本轮不重启 dsh、不 push**：重启由 manage 统一登记，重启后新能力才在运行中的进程里生效。
  `package.json` / `package-lock.json` move 5.8.37 → 5.8.38. Source changes: `plugin-src/host/index.mjs` (`channelConfig` adds the telegram key), `plugin-src/host/channels/telegram/production.mjs` (`runtimeOptions` pass-through), `src/channels/telegram/telegram-runtime.mjs` (optional constructor argument forwarded to the bridge, plus `botId`), `src/channels/telegram/telegram-bridge.mjs` (injected-row rendering, `w2|` encode/parse, family-aware `parse`), `src/channels/shared/text-harness-bridge.mjs` (collection, per-card slot mapping, press gates/dispatch/refresh, the `botId` field), `docs/被扩展说明.md` §2/§9 rewrite, and `CHANGELOG.md` (this section). New `test/channels/telegram/workspace-option-card.test.mjs` (16 cases); updated `test/host.test.mjs` (telegram now receives `workspaceSwitchOptions`, the assistant hub stays Feishu-only) and `test/workspace-switch-options.test.mjs` (the old "telegram has no such key" assertion now asserts it shares one registry with Feishu, while other channels still have none).
- Targeted `node --test` runs are all green: `test/workspace-switch-options.test.mjs` (25), `test/channels/telegram/*.test.mjs` (365, including the 17 new cases), `test/channels/shared/*.test.mjs` (901, including 15 i18n-coverage cases), and `test/host.test.mjs` (11). **No new Chinese literal was introduced** (the existing `这个列表已过期，请重新发送 /ws。`, `正在切换工作区，请稍候。`, `插件选项执行失败，请稍后重试。`, `当前机器人未绑定工作区，暂不能切换。`, and `COMMAND_PERMISSION_DENIED_MESSAGE` are reused), so i18n-coverage stays green. No e2e, no network.
- **Build and deployment facts**: this round first commits source/tests/docs in the repository, then runs `npm run build` in the build copy `/app/cache/dsh-im-build` (rsync of the current sources, reusing the existing `node_modules`, no reinstall) to regenerate `lib/index.js` / `lib/client.js`, copies them back and **commits the artifacts separately** (each of `workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` / the new Telegram encoding marker `w2|` is verified present in the artifact); then `npm pack` produces `xmanrui-dsh-im-5.8.38.tgz` under `/app/cache/my/github/`, `scripts/verify-package.mjs` runs against it, and the packaged `package/lib/index.js` sha matches the repository `lib/index.js`; finally the `@xmanrui/dsh-im` spec in `/root/.dsh/profiles/web/package.json` is pointed at `file:/app/cache/my/github/xmanrui-dsh-im-5.8.38.tgz` and `pnpm install` runs there, with `node_modules/@xmanrui/dsh-im/package.json` verified at 5.8.38 and its `lib/index.js` sha matching the repository. **This round does not restart dsh and does not push**: the restart is registered by manage, and the new capability only takes effect in the running process after it.

## [5.8.37] - 2026-11-17

### Added / 新增

- **工作区切换列表开放给同进程其它插件扩展（dsh-im 作扩展宿主，方向不反）：新增 `workspaceSwitchVersion === 1` 能力标记与 `ctx.dshIm.registerWorkspaceSwitchProvider(provider)` / `listWorkspaceSwitchProviders()`，其它插件可向飞书 `/ws` 工作区列表卡注入自己的按钮并接收点击**：新建一个进程内单例注册表 `src/channels/shared/workspace-switch-options.mjs`，完全对齐助手中心选项扩展点（§8）的校验/失败开放/预算语义——id `/^[a-z][a-z0-9-]{1,31}$/` 全进程唯一（重复注册抛 `workspace-switch-option-provider-exists`）、key `/^[a-z][a-z0-9_-]{0,31}$/`、`kind` 仅 `button`、label ≤ 24 字符、最多 8 条、收集 300ms / 点击 8s 预算、抛错/超时/非法项逐条 fail-open、幂等 disposer、按 priority 升序同值按注册顺序、list() 只给元数据不泄露 resolve/handle。`collect(context)` 的冻结上下文在助手中心字段之外额外携带 `paths`（这张卡实际列出的工作区）与 `current`（卡上的当前工作区）；`dispatch()` 把发卡时记住的同一份快照连同 `providerId` / `optionKey` / `actor` 交给提供者的 `handle()`，可回一句话确认，点击后原地重发工作区卡。飞书 `workspaceListCard` 在分页/当前工作区按钮之后渲染注入按钮（动作前缀 `workspace_switch_opt`），无提供者时整块不渲染、卡片与 5.8.36 **逐字节一致**（单测守护）。契约见 `docs/被扩展说明.md` §9。
  **The workspace picker is now extensible by other plugins in the same Host process (dsh-im is the extension host — the direction is never reversed): adds the `workspaceSwitchVersion === 1` capability marker plus `ctx.dshIm.registerWorkspaceSwitchProvider(provider)` / `listWorkspaceSwitchProviders()`, letting other plugins add their own buttons to the Feishu `/ws` picker and receive presses.** A new process-wide singleton registry `src/channels/shared/workspace-switch-options.mjs` mirrors the assistant-hub extension point (§8) exactly in validation / fail-open / budget semantics — a globally unique id `/^[a-z][a-z0-9-]{1,31}$/` (duplicate registration throws `workspace-switch-option-provider-exists`), key `/^[a-z][a-z0-9_-]{0,31}$/`, `kind` limited to `button`, label ≤ 24 chars, at most 8 options, 300 ms collect / 8 s press budgets, per-item fail-open on throw/timeout/malformed items, an idempotent disposer, priority-ascending order with registration order for ties, and list() exposing metadata only (never resolve/handle). The frozen `collect(context)` adds `paths` (the workspaces this picker actually lists) and `current` (the card's current-workspace marker) on top of the assistant-hub fields; `dispatch()` hands the provider's `handle()` the same snapshot remembered at render time plus `providerId` / `optionKey` / `actor`, allows one confirmation line, and re-sends the picker after the press. The Feishu `workspaceListCard` renders injected buttons after the pagination/current-workspace buttons (action prefix `workspace_switch_opt`); with no provider the block is not rendered and the card is **byte-identical** to 5.8.36 (guarded by a test). Contract: `docs/被扩展说明.md` §9.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.36 → 5.8.37；新增 `src/channels/shared/workspace-switch-options.mjs`；`plugin-src/host/index.mjs` 创建单例并把注册表挂到 `ctx.dshIm`、经 `channelConfig` 透传给飞书；`plugin-src/host/channels/feishu/production.mjs`、`src/channels/feishu/feishu-runtime.mjs`、`src/channels/feishu/bridge.mjs`、`src/channels/feishu/feishu-cards.mjs` 完成渲染与点击接线；两个新中文文案进 `i18n-en` / `i18n-ru` 的 `shared-c.mjs`。新增 `test/workspace-switch-options.test.mjs`（17 例，后续加固后 25 例）并更新 `test/host.test.mjs` 的飞书 config 断言以容纳新键；定向 `node --test` 全绿（含 assistant-options / host / feishu-cards / i18n 回归）。未引入 e2e。Telegram / text 桥的 `/ws` 选择器本次未接入（同类助手中心选项亦仅飞书支持），行为逐字节不变。
  **部署事实（校正）**：本段最初写作时 `lib/` 尚未重建，也还没打包/安装/重启 dsh；后续 `afcff5d7` 已完成——源码在构建副本 `/app/cache/dsh-im-build` 执行 `npm run build` 重建 `lib/index.js` / `lib/client.js` 并入库（产物里 `workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` 均已逐个验证存在），14:49 已 `npm pack` 并安装进 `/root/.dsh/profiles/web`（`node_modules/@xmanrui/dsh-im`，package.json 时间 14:49:53），DSH 进程于 14:50:56 重启。此后另有一轮**只动源码/文档/测试**的加固（整卡单一 deadline、`paths` 冻结拷贝、点击 AbortSignal、翻页保持与按 message id 的快照、`style` 生效、未绑定工作区门禁）：该轮**未**重建 `lib/`、未重新打包、未安装、未重启，所以 14:50:56 起运行中的那份产物**不包含**这一轮加固（仓库源码 = 已部署产物 + 该轮加固）。
  `package.json` / `package-lock.json` move 5.8.36 → 5.8.37; new `src/channels/shared/workspace-switch-options.mjs`; `plugin-src/host/index.mjs` creates the singleton, mounts it on `ctx.dshIm`, and passes it to Feishu via `channelConfig`; `plugin-src/host/channels/feishu/production.mjs`, `src/channels/feishu/feishu-runtime.mjs`, `src/channels/feishu/bridge.mjs`, and `src/channels/feishu/feishu-cards.mjs` complete the render/press wiring; two new Chinese literals added to `i18n-en` / `i18n-ru` `shared-c.mjs`. New `test/workspace-switch-options.test.mjs` (17 cases, 25 after the later hardening) and `test/host.test.mjs` updated to accommodate the new Feishu config key; targeted `node --test` runs are all green (including assistant-options / host / feishu-cards / i18n regressions). No e2e introduced. Telegram / text-bridge `/ws` picker is not wired this round (assistant-hub options are Feishu-only too), so its behaviour is byte-identical.
  **Deployment facts (corrected)**: when this section was first written, `lib/` had not been rebuilt and dsh had not been packed/installed/restarted. That was completed by `afcff5d7` afterwards — `npm run build` in the build copy `/app/cache/dsh-im-build` regenerated `lib/index.js` / `lib/client.js` and committed them (each of `workspaceSwitchVersion` / `registerWorkspaceSwitchProvider` / `workspace_switch_opt` verified present in the artifact), at 14:49 the package was `npm pack`ed and installed into `/root/.dsh/profiles/web` (`node_modules/@xmanrui/dsh-im`, package.json mtime 14:49:53), and the dsh process restarted at 14:50:56. A later hardening round (source/docs/tests only: one shared deadline per card, frozen `paths` copy, press `AbortSignal`, page preservation plus per-message-id snapshots, `style` taking effect, unbound-workspace gate) did **not** rebuild `lib/`, re-pack, reinstall or restart, so the artifact running since 14:50:56 does **not** include that round (repo source = deployed artifact + that hardening round).

## [5.8.36] - 2026-11-17

### Added / 新增

- **非 IM 会话的通知改用「通知聚合话题」：超时/完成/失败/提问时在飞书群合成一条话题根消息，此后该会话的所有事件通知与提问卡都以 `reply_in_thread` 回投这个话题，不再散落在主 feed**：判定口径是 `deliveryService.resolveSessionOriginTarget(sessionId)` 未命中（活绑定与来源档案都没有 → Web/CLI/Desktop 发起的会话），有 IM 来源的会话行为完全不变。触发事件为 `timeout` / `completed` / `failed`（`TOPIC_SYNTH_EVENTS`）与 `question`（提问单独在 `presentQuestion` 触发，另有上游「来源回投」步骤接住已存在的话题）。根消息标题 `🧵[话题] 会话通知聚合`，字段块与完成任务通知同款（工作区 / 会话 / Session ID / 首条提示词 / 本条提示词 / 时间 / 耗时，缺值落「—」），末行写明「本话题聚合该会话的后续通知（完成、失败、超时、提问）」；它是话题定位锚，不带样式卡与按钮，事件本体照原样作为话题内回复发出。托管话题键为 `managedTopicKey('group:<chatId>', 根消息id)`（`:managed:` 维度由飞书既有 `topicDimensionOfKey` / `originConversationTarget` / `#armOriginTopicReply` 一路还原成 `reply_in_thread` 锚点，不猜消息 id）；写两份来源档案——既有会话来源档案（`rememberConversationSession`，让后续事件直接走 IM 会话那条 `originTopic` 回投链路）与新增磁盘存档 `$DSH_HOME/integrations/dsh-im/session-notice-topics.json`（`version: 1`、上限 2000 条、超限淘汰最久未写入的一条（写入置尾、读不移动）、脏标记 + 500ms debounce 合并的全量原子写（临时文件 `wx`/0600 + `rename`，目录 0700）、并发写串行化、读损伤/per-entry 非法一律降级为空档案、`notifier.close()` 落盘）。去重四层：同会话并发只发一条根消息（inflight Map）、存档复用并顺手重记来源档案（防档案淘汰）、`sameRoute`（话题与主 feed 同机器人同聊天时主 feed 那份让位，通知不重复）、既有 `sessionId:turn:event` 通知键。降级矩阵全部 fail-open 回原主 feed 扇出：未配置存档 / 入参缺失 / 有 IM 来源 / 无飞书群目标（其它渠道、单聊）/ 适配器不是飞书或无 `sendText` / 发根消息抛错 / 回执缺失或 `messageId` 为空 → 返回 `null`，调用方保持原样；提问卡呈现失败回落 `presentWorkspaceQuestion`，飞书 `message.reply` 失败回落聊天级新消息（保投递优先于保话题）。已知边界（只有飞书群能合成、只开一个群、话题内纯文字作答依赖 thread 持久登记、存档淘汰后可能重开话题、不迁移历史）见方案文档。
  **Notifications of non-IM sessions are aggregated into a synthesized Feishu topic: on timeout/completed/failed/question the host creates one topic root message in the Feishu group notification target, and every later event notice plus question card for that session is threaded back into that topic instead of scattering across the chat main feed**: the gate is `deliveryService.resolveSessionOriginTarget(sessionId)` missing (neither a live binding nor an archived origin → a Web/CLI/Desktop-created session); sessions with an IM origin are untouched. Triggering events are `timeout` / `completed` / `failed` (`TOPIC_SYNTH_EVENTS`) and `question` (asked from `presentQuestion`, with the upstream origin-return step catching an already existing topic). The root message carries the title `🧵[话题] 会话通知聚合` and the completion notice's field block byte-for-byte in shape (workspace / session / Session ID / first prompt / this prompt / time / duration, `—` when missing) plus a closing line saying the topic collects this session's later notices; it is a positioning anchor only — no styled card, no buttons — while the event itself is delivered unchanged as a reply inside the topic. The managed topic key is `managedTopicKey('group:<chatId>', rootMessageId)` (the `:managed:` dimension is resolved back into a `reply_in_thread` anchor by the existing Feishu `topicDimensionOfKey` / `originConversationTarget` / `#armOriginTopicReply` chain — the message id is never guessed), and it is recorded in two archives: the existing session origin archive (`rememberConversationSession`, so later events take the same `originTopic` return path as IM-bot sessions) and a new on-disk store `$DSH_HOME/integrations/dsh-im/session-notice-topics.json` (`version: 1`, 2000-entry cap, evicting the least recently written entry (writes move an entry to the tail, reads do not), dirty flag plus a 500 ms debounced full-snapshot atomic write (temp file `wx`/0600 then `rename`, directory 0700), serialized concurrent writes, and read damage or an illegal entry degrading to an empty archive; `notifier.close()` flushes). Four dedupe layers: one root message per session even for concurrent events (inflight Map), archive reuse that also re-records the origin archive (against archive eviction), `sameRoute` (when the topic and the main feed are the same bot and chat, the main-feed copy yields so a notice never appears twice), and the existing `sessionId:turn:event` notice key. Every degradation is fail-open to the previous main-feed fan-out: no store configured / missing inputs / an existing IM origin / no Feishu group target (other channels, DMs) / a non-Feishu adapter or no `sendText` / the root send throwing / a missing receipt or `messageId` all return `null` and the caller proceeds exactly as before; a failed question-card presentation falls back to `presentWorkspaceQuestion`, and a failed Feishu `message.reply` falls back to a chat-level message (delivery first, topic second). Known boundaries (Feishu groups only, one group per workspace, plain-text answers in the topic depending on the persisted thread registration, a re-opened topic after archive eviction, no history migration) are documented in the plan.
- **本功能的方案文档与自动化用例补齐（只动文档与测试，不改源码、不升版本）**：新增 `docs/方案/非IM会话通知话题聚合方案.md`（触发事件与判定条件、话题根消息字段表与样例文本、托管话题键与两条来源档案记录形状、后续通知路由链路含提问卡与话题内作答、四层去重、磁盘存档与 LRU 淘汰、fail-open 降级矩阵、与 IM 来源会话的逐项区别、已知边界、验收口径与不做的事）；`docs/方案/事件通知会话超时通知方案.md` 新增 §4.3 指路，`docs/方案/话题会话完成回投话题方案.md` 边界 #1 补「非 IM 会话是另一条路」的补充说明。用例三份共 32 例：`test/session-notice-topic-store.test.mjs`（14：路径/入参守卫、缺失/损坏/版本不符/非法条目 fail-open、回填与 FIFO 淘汰、深拷贝隔离、原子写 0600 无残留、`close`/`flush` 幂等、debounce 合并、并发写串行）、`test/delivery-service-notice-topic.test.mjs`（10：入参守卫与未装配降级、attach 生效、IM 来源不建、存档复用 + 重记来源档案、并发只建一次、飞书群目标 → 托管键 + 写档、自带/自行查询 targets、无群目标/非飞书/发送失败/无回执全 `null`）、`test/workspace-notifier-notice-topic.test.mjs`（8：三事件合成 + `sameRoute` 去重 + 根消息形状、IM 来源复用、能力缺失/抛错保持原扇出、提问优先 `presentConversationQuestion` 与两级降级）。`package.json` 仍为 5.8.36，`lib/` 产物未改动（无源码变更）。
  **The plan document and automated cases for this feature are completed (docs and tests only — no source change, no version bump)**: `docs/方案/非IM会话通知话题聚合方案.md` is new (triggering events and gates, the root message's field table plus a sample text, the managed topic key and both archive record shapes, the later routing chain including question cards and in-topic answering, the four dedupe layers, the on-disk store with LRU eviction, the fail-open matrix, a field-by-field comparison with IM-origin sessions, known boundaries, acceptance, and non-goals); `docs/方案/事件通知会话超时通知方案.md` gains a §4.3 pointer and `docs/方案/话题会话完成回投话题方案.md`'s boundary #1 gains a note that non-IM sessions take a different path. Three test files, 32 cases total: `test/session-notice-topic-store.test.mjs` (14 — path/argument guards, missing/corrupt/foreign-version/illegal-entry fail-open, reload with FIFO trimming, deep-copy isolation, atomic 0600 writes with no residue, `close`/`flush` idempotence, debounce coalescing, serialized concurrent writes), `test/delivery-service-notice-topic.test.mjs` (10 — argument guards and unwired degradation, attach-after-construction, an IM origin never creating a topic, archive reuse with the origin archive re-recorded, one creation for concurrent calls, a Feishu group target yielding the managed key and the archive write, explicit versus queried targets, and `null` for no group target / non-Feishu / send failure / missing receipt), and `test/workspace-notifier-notice-topic.test.mjs` (8 — synthesis on all three turn events with `sameRoute` dedupe and the root shape, IM-origin reuse, the missing/throwing capability keeping the original fan-out, and question presentation preferring `presentConversationQuestion` with both fallback levels). `package.json` stays at 5.8.36 and the `lib/` artifacts are untouched (no source change).

### Fixed / 修复

- **完成通知族级压发的两个哑点加固：父会话「派生了活但子会话还没起来」不再立刻发假的完成，丢了 `turn/end` 的族也不会永久静默**：上一版（5.8.34）已把超时通知的血缘键 `familyKey` 沿用到完成/失败通知，族里还有活动回合就压住、整族空闲时补发一条。复验发现两个时序边界：
  1. **派生工具短延时复查（A）**：父会话在自己回合里调用了派生工具（`subagent`/`subagent_fork`/`workflow`/`spawn_teammate`），但子会话的 `turn/start` 事件还没被处理时，`turns` 里没有活动族回合 → 立刻发出一条假的「完成」，之后子代理结束又静默。`tool/call` 现在把本回合调用过的工具名记进回合 state 的 `state.tools`；非子代理 `turn/end` 且族看起来空闲时，**本回合没调用过派生工具就照旧立刻发**（绝大多数通知不增加任何延迟，既有用例逐字不变），**调用过就把快照压住并 arm 一个 2 秒（`SPAWNED_RECHECK_MS`）的一次性复查**：到点族已活动就继续压着（交给子代理 `turn/end` 补发），仍然空闲（子代理根本没起来）就补发。
  2. **陈旧回合时限 + 周期性复查（B）**：子会话丢了 `turn/end`（进程被杀/事件缺口）时 `turns` 里那条 state 永远在 → 族永远「活动」→ 父会话后续回合的完成通知全部压到宿主重启（永久静默）。`hasActiveFamilyTurns` 新增活动时限口径（`STALE_FAMILY_TURN_MS` = 3 小时：某会话只在「最近一次模型/工具活动，没有就退回 `turn/start` 时刻」距今 ≤ 3 小时时才算族活动，超时按不活动处理并记一条 debug，带 `familyKey`/`sessionId`/静默分钟数、不含用户内容）；pending 压住期间再 arm 一个 30 分钟（`HOLD_RECHECK_MS`）的循环复查：族已空闲就补发、仍活动就重新计时。兜底效果是「丢 `turn/end`」的族最多约 3 小时余量后仍能收到父会话那条通知，且 pending 不存在时不空转。两种计时器都与 pending 同生命周期（`unref`，覆盖/补发/淘汰/`close()` 时清掉，回调异常只记一条 warn，不产生 unhandledRejection）。
  3. 顺带三处小修：**无工作区早退不再留旧 pending**（非子代理 `turn/end` 在 `!state.workspace` 早退时删掉该族残留快照与计时器——否则之后子代理结束会把旧回合那条补发出去，实测多发一条本该被取代的通知）；**子代理会话缺 `header.parentSession` 时补一条 warn**（DSH 里该字段 optional，族关系退化会让父会话漏压；warn 只带 sessionId，不含用户内容）；**`stats()` 只读统计入口**（返回 `{ pendingFamilyNotices, deferTimers, holdTimers }` 三个 size，纯内存取值、不抛错、不进任何发送路径）让 `close()` 与计时器清理可被证伪——`close()` 用例改成「先造出 pending（size=1）→ `close()` → 全 0」，删掉 `pendingFamilyNotices.clear()` 或任一侧计时器清理行，用例立即变红（7 处变异逐一实测，见产物段）。
  **Two blind spots of the family-level held completion notice are hardened: a parent turn that spawned work but whose child has not started yet no longer sends a fake "done", and a family that lost a `turn/end` no longer stays silent forever**: the previous release (5.8.34) already reused the timeout notice's lineage key `familyKey` for completed/failed notices — hold while the family still has active turns, flush exactly one when the whole family idles. Verification found two timing edges:
  1. **Spawned-tool short recheck (A)**: when the parent turn called a spawning tool (`subagent` / `subagent_fork` / `workflow` / `spawn_teammate`) but the child's `turn/start` event has not been processed yet, `turns` holds no active family turn → the notice goes out immediately as a fake "done", and the child's real completion stays silent. `tool/call` now records the turn's tool names into `state.tools`; on a non-subagent `turn/end` whose family looks idle, **a turn that spawned nothing still notifies immediately** (no added latency for the vast majority of notices, existing cases byte-identical), while **a turn that did spawn holds its snapshot and arms a 2 s (`SPAWNED_RECHECK_MS`) one-shot recheck**: if the family is active again by then the notice stays held (the child's `turn/end` flushes it), and if it is still idle (the child never started) it is flushed.
  2. **Stale-turn window plus periodic recheck (B)**: when a child loses its `turn/end` (killed process / event gap) its `turns` state never disappears → the family is "active" forever → every later parent notice is held until the host restarts (permanent silence). `hasActiveFamilyTurns` gains an activity window (`STALE_FAMILY_TURN_MS` = 3 h: a member counts as active only while its last model/tool activity — or its `turn/start` time when there is none — is at most 3 h old; older members are treated as inactive with one debug line carrying `familyKey`/`sessionId`/silent minutes and no user content), and a held pending arms a looping 30 min (`HOLD_RECHECK_MS`) recheck that flushes when the family is idle and re-arms otherwise. The net effect is that a family which lost a `turn/end` still receives the parent's notice after at most ~3 h, and no recheck spins when no pending exists. Both timer families share the pending's lifetime (`unref`; cleared on overwrite/flush/eviction/`close()`; callback errors are a single warn and never an unhandledRejection).
  3. Three small fixes ride along: **a workspace-less early exit no longer leaves a stale pending** (the non-subagent `turn/end` now drops the family's leftover snapshot and timers in the `!state.workspace` early return — otherwise a later child `turn/end` flushes that superseded turn, an extra notice measured in practice); **a subagent session without `header.parentSession` now logs one warn** (the field is optional in DSH and the degraded lineage makes the parent hold nothing; the warn carries only the session id and no user content); and a **read-only `stats()` entry** (returns `{ pendingFamilyNotices, deferTimers, holdTimers }` sizes — pure in-memory reads, never throwing, never on a send path) makes `close()` and timer cleanup falsifiable — the `close()` case now builds a pending (size=1), closes, and asserts all zeros, so deleting `pendingFamilyNotices.clear()` or either timer-clearing loop turns it red at once (7 mutations verified individually, see the packaging section).

### Changed / 变更

- **`pendingFamilyNotices` 的淘汰措辞改正**：写入用的是 delete+set，所以淘汰顺序是「最久未更新的族优先」（LRU 语义），不是纯插入序的先入先出；5.8.34 段里的「先入先出淘汰」措辞按此理解（`firstPrompts`/`sessionParents` 仍是纯插入序 FIFO，未变），代码注释同步改正。
  **Eviction wording for `pendingFamilyNotices` corrected**: writes are delete+set, so eviction is "least recently updated family first" (LRU semantics) rather than pure insertion-order FIFO; the "FIFO eviction" wording in the 5.8.34 section should be read that way (`firstPrompts` / `sessionParents` remain pure insertion-order FIFO and are unchanged), and the code comments now say it accurately.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.35 → 5.8.36；`plugin-src/host/workspace-notifier.mjs` 新增 `SPAWN_TOOLS` / `SPAWNED_RECHECK_MS` / `STALE_FAMILY_TURN_MS` / `HOLD_RECHECK_MS` 四个常量、`state.tools`、`deferTimers`/`holdTimers` 两个计时器 Map 与 `armSpawnedRecheck`/`armHoldRecheck`/`clearFamilyTimers`/`turnSpawnedAgents` 以及只读 `stats()`；`docs/方案/事件通知会话超时通知方案.md` 新增 §4.2「完成/失败通知的族级压发」并在 §3 加指路。`npm run build` 在构建目录 `/app/cache/dsh-im-build/`（rsync 源码 + 用 `cp -al` 硬链接 node_modules，不再用软链，**产物里不再出现 `../../../code/www/.../node_modules/...` 的路径抖动**）产出 `lib/index.js`、`lib/client.js` 后拷回仓库入库。定向 `node --test test/workspace-notification.test.mjs test/workspace-notifier-first-prompt.test.mjs test/host-notice-severity.test.mjs` 119 例全绿（新增 7 例：派生工具短延时压住/子会话到点前起来继续压/根本起来时到点补发、没派生工具照旧立刻发、陈旧族回合不再挡、周期复查到点补发且仍活动时重新计时、`stats()`+`close()` 全清、无工作区早退清 pending）；变异自查（删 `close()` 的 `pendingFamilyNotices.clear()`、删 `close()` 的两侧计时器清理、删 flush 的计时器清理、去掉派生工具分支、去掉陈旧时限、不 arm 周期复查、去掉无工作区清理）7 处均能使对应用例变红，随后复原（源码 md5 校验一致）。未引入 e2e。全量 `npm test` 结果见提交说明。`npm pack` 出 `xmanrui-dsh-im-5.8.36.tgz` 并升配到 profile=web，`pnpm install` 后 installed 版本 5.8.36，生效需重启 dsh。
  `package.json` / `package-lock.json` move from 5.8.35 to 5.8.36; `plugin-src/host/workspace-notifier.mjs` gains the four constants `SPAWN_TOOLS` / `SPAWNED_RECHECK_MS` / `STALE_FAMILY_TURN_MS` / `HOLD_RECHECK_MS`, the per-turn `state.tools`, the `deferTimers` / `holdTimers` timer maps with `armSpawnedRecheck` / `armHoldRecheck` / `clearFamilyTimers` / `turnSpawnedAgents`, and the read-only `stats()`; `docs/方案/事件通知会话超时通知方案.md` gains §4.2 "完成/失败通知的族级压发" plus a pointer from §3. `npm run build` runs in `/app/cache/dsh-im-build/` (rsync'd sources plus a `cp -al` hardlink copy of `node_modules` instead of a symlink, so **the artifacts no longer carry the `../../../code/www/.../node_modules/...` path churn**) and its `lib/index.js` / `lib/client.js` are copied back into the repository. The targeted `node --test test/workspace-notification.test.mjs test/workspace-notifier-first-prompt.test.mjs test/host-notice-severity.test.mjs` run is green with 119 cases (7 new: spawned turn held with the child starting before the recheck and flushing on its `turn/end`, flushing after the recheck when no child ever starts, a turn with no spawning tool still notifying immediately, a stale family turn no longer blocking, the periodic recheck flushing once the family goes stale and re-arming while it stays fresh, `stats()`/`close()` clearing everything, and a workspace-less turn dropping the stale pending); the mutation self-check (removing `pendingFamilyNotices.clear()` from `close()`, either timer-clearing loop in `close()`, the timer cleanup in flush, the spawning-tool branch, the stale window, the hold-recheck arming, and the workspace-less cleanup) turns the matching case red in all 7 mutations, then the source is restored (md5 verified identical). No e2e was introduced. The full `npm test` result is noted in the commit message. `npm pack` produced `xmanrui-dsh-im-5.8.36.tgz`, which is installed into profile=web; after `pnpm install` the installed version reports 5.8.36 and it takes effect after a dsh restart.

## [5.8.35] - 2026-11-17

### Fixed / 修复

- **提问卡作答按钮不再因「判不出私聊还是群聊」被当成没权限：发卡时把投递目标的方向随卡片路由持久化，按压时按机器人当前访问策略判定**：此前按压 `answer:`/`answerCustom:` 时，桥只看对话键前缀（`p2p:`/`group:`）猜方向。会话没绑定 IM、提问走事件通知目标的那条通道时，键是合成键 `notify:<botId>:<targetId>`，前缀不含方向 → `conversationType = null` → `evaluateAccessPolicy` 一律返回 `invalid-context`，正常作答者被回「你没有权限回答这个问题。」（`src/channels/feishu/bridge.mjs:3829-3830` 旧判定）。现在方向在**发卡时**就已知（`feishu-runtime.presentSessionSyncQuestion` 按投递目标 `target.kind`：`user`→`direct`、`group`→`group`，回合提问按消息 `chat_type`），随卡片路由一起记住：`#handleInteraction` 的 pending 与 `#rememberCardRoute` 的路由条目都带 `conversationType`，per-bot StateStore 的 `cardRoutes` 白名单同样保留该字段（重启水合后仍生效）。按压侧新增 `Bridge#cardConversationType(route)`，按「路由记录的类型 → 该键仍在等待的 pending 类型 → 键前缀 → 未知」四级取值，**合成键绝不再靠前缀猜**。
  **Question-answer buttons are no longer treated as unauthorized just because the chat direction cannot be guessed: the delivery target's direction is persisted with the card route at send time and the current access policy decides on press**: pressing `answer:`/`answerCustom:` used to guess the direction from the conversation key prefix only (`p2p:`/`group:`). When a session is not bound to IM and the question is delivered through the event notification target, the key is the synthetic `notify:<botId>:<targetId>` — no prefix, so `conversationType = null` and `evaluateAccessPolicy` returned `invalid-context` for every press, answering a legitimate operator with 「你没有权限回答这个问题。」 (the old check at `src/channels/feishu/bridge.mjs:3829-3830`). The direction is known **at send time** (`feishu-runtime.presentSessionSyncQuestion` derives it from the delivery target `target.kind` — `user`→`direct`, `group`→`group`; turn questions use the message `chat_type`), so it is now remembered alongside the card route: both the pending record in `#handleInteraction` and the `#rememberCardRoute` entry carry `conversationType`, and the per-bot StateStore `cardRoutes` whitelist keeps the field (so a restart's hydration keeps it working). A new `Bridge#cardConversationType(route)` resolves it in four steps — route record → the pending still waiting on that key → key prefix → unknown — so a synthetic key is never guessed from its prefix again.

- **方向仍然未知时按配置判定，取私聊/群聊两个场景的交集（永不宽于任一方向），而不是 fail-closed 的 `invalid-context`**：`src/channels/shared/inbound-access.mjs` 的 `evaluateInboundAccess` 在 `conversationType` 不是 `direct`/`group` 时，分别按两个方向各判一次，**两个方向都不拒绝才放行**，任一方向拒绝就返回该方向的拒绝原因（`sender-not-allowed`/`command-not-allowed`/`policy-unavailable`）。这样旧卡（升级前发出、路由里没有方向字段）也不会再被误判：两个方向都开放即放行；只有私聊开放、群聊不开放的部署，未知方向仍然拒绝——不会把「只在某一个方向被允许」的人放进另一个方向。`evaluateAccessPolicy` 本身的语义（含 `invalid-context`）未改，其他渠道都从传输层拿到明确方向，行为不变。
  **When the direction is still unknown the decision comes from configuration as the intersection of the direct and group scopes (never wider than either one) instead of a fail-closed `invalid-context`**: in `src/channels/shared/inbound-access.mjs`, `evaluateInboundAccess` now evaluates both directions when `conversationType` is not `direct`/`group` and allows only when **neither direction denies**, returning the denying direction's reason (`sender-not-allowed` / `command-not-allowed` / `policy-unavailable`) otherwise. Legacy cards (sent before the upgrade, with no direction on their route) stop being misjudged too: both scopes open → allowed; a deployment with only direct open still denies an unknown direction — a sender allowed in one direction is never let into the other. `evaluateAccessPolicy` itself (including `invalid-context`) is unchanged, and every other channel passes an explicit transport-level direction, so their behaviour is untouched.

### Notes / 说明

- `privilegedSenderIdsFor('feishu', config)` 继续过滤 `ownerOpenIds: ['*']`（`plugin-src/host/channels/shared/access-policy-production.mjs:117`），本次**不改**：`'*'` 的语义是「所有人可以对话」，它在 `initialAccessPolicyFor` 里会被种子成 `open` 场景，问答按钮本来就按该场景放行；而 `evaluateInboundAccess` 的特权旁路会一起放宽**命令权限**，把 `'*'` 变成特权身份等于让所有人可执行命令，因此必须保持过滤。另：私聊形态的通知提问卡在呈现时就会校验收件人（私聊场景拒绝时发不出卡），所以本 bug 的实际现场是群形态的通知目标；群形态呈现不校验收件人，只按该群访问策略在按压时判定。
  `privilegedSenderIdsFor('feishu', config)` keeps filtering `ownerOpenIds: ['*']` (`plugin-src/host/channels/shared/access-policy-production.mjs:117`) and is intentionally **not** changed: `'*'` means "anyone may talk", it seeds an `open` scope in `initialAccessPolicyFor` (which already admits question answers), while the privileged bypass in `evaluateInboundAccess` also relaxes **command permission** — turning `'*'` into a privileged identity would let everyone execute commands. Note also that a direct-shaped notification question card validates its recipient at presentation time (a direct-denied recipient never receives one), so the real-world report is a group notification target, which validates only at press time through the group access policy.

### Packaging / 产物

- `package.json` → 5.8.35，`lib/index.js` / `lib/client.js` 在副本 `/app/cache/my/github/dsh-im-cjs`（git clone 自本仓库，不在项目目录编译）`npm run build` 后入库；定向 `node --test`（新增 `inbound-access-unknown-direction` 4 例 + `notify-question-access` 7 例，加 `bridge`/`feishu-runtime`/`state-store`/`completion-card-route`/`harness-question`/`harness-approval`/`access-policy*`/`command-permission`/`i18n-coverage` 共 512 例）全绿，未引入 e2e。全量 `npm test`（5549 例）在同一时间还有并行会话改这棵树的条件下跑出 3 个失败：2 例是本次给 StateStore 卡片路由加 `conversationType` 后需要同步的断言基线（本轮已随之修正，单跑 `state-store.test.mjs` 16 例全绿），1 例 `notification-injection.test.mjs` 的「时间：HH:MM:SS」断言跨秒抖动（单跑 19 例全绿）。`npm pack` 出 `xmanrui-dsh-im-5.8.35.tgz` 并升配到 profile=web（`file:/app/cache/my/github/xmanrui-dsh-im-5.8.35.tgz`），`pnpm install` 后 `node_modules/@xmanrui/dsh-im/package.json` 版本为 5.8.35，生效需重启 dsh。
  `package.json` moves to 5.8.35 and `lib/index.js` / `lib/client.js` are rebuilt by `npm run build` in the copy `/app/cache/my/github/dsh-im-cjs` (a git clone of this repository — nothing is compiled inside the project directory) and committed; the targeted `node --test` set (4 new `inbound-access-unknown-direction` cases, 7 new `notify-question-access` cases, plus `bridge` / `feishu-runtime` / `state-store` / `completion-card-route` / `harness-question` / `harness-approval` / `access-policy*` / `command-permission` / `i18n-coverage` — 512 cases in total) is fully green and no e2e was introduced. The full `npm test` suite (5549 cases) reported 3 failures while other sessions were also changing this tree: 2 are the assertion baselines that had to follow this change's new `conversationType` card-route field (they are corrected here and `state-store.test.mjs` runs green alone, 16 cases), and 1 is `notification-injection.test.mjs`'s time-line assertion racing across a second boundary (green alone, 19 cases). `npm pack` produced `xmanrui-dsh-im-5.8.35.tgz`, installed into profile=web (`file:/app/cache/my/github/xmanrui-dsh-im-5.8.35.tgz`); after `pnpm install`, `node_modules/@xmanrui/dsh-im/package.json` reports 5.8.35, taking effect after a dsh restart.

## [5.8.34] - 2026-11-16

### Added / 新增

- **完成通知按「族」压发：父会话先跑完、子代理还在干活时不再发假的「完成」，整族空闲时只发一条，正文取父会话的最终回复**：`turn/end` 一到就给非子代理会话发 completed/failed，而那个回合常常只是「把活派给了子代理」——子代理（乃至孙代理）还在跑时 IM 侧先收到一条假的完成，子代理真正干完那一刻反而完全静默（`header.origin === 'subagent'` 的会话在 turn/end 末尾无条件 return，从来不产通知）。现在把超时通知已有的血缘键 `familyKey` 口径沿用到完成通知上：本会话 `turn/end` 要发通知时先看族里（`turns` 里任何同 `familyKey` 的其他会话）还有没有活动回合——没有就照旧立刻发（并清掉该族可能残留的快照，与历史行为逐字一致）；有就**压住不发**，把本回合的完整发送快照写进新增的内存态 `pendingFamilyNotices`，等族里最后一个活动回合结束（子代理会话的 `turn/end` 分支，既有清理顺序不变）时补发**恰好一条**并删掉 pending。快照只存「父会话那一回合」的发送口径：父会话 `state`（session/sessionId/turn/workspace/startedAt/prompt/triggerKind 与 assistant 正文或失败 reason）加上已渲染好的 `text`/结构化 `notice`/`noticeId`/severity/title/label——时间与耗时都停在父会话 `turn/end` 那一刻，补发时逐字复用，不按补发时刻重算。同族只留最新一份快照（父会话中途又跑一回合再结束时覆盖旧的，仍只发一条），族数上限 1000 先入先出淘汰（与 `firstPrompts`/`sessionParents` 同风格，族永远不空闲也不会无限增长），`close()` 一并清空，全部只活在内存里（宿主重启即丢，与超时通知记账同口径）。失败通知同样压/发，severity 与 `kind`/error detail 与被压回合一致；用户主动取消（`turnOutcome` 返回 null）依旧静默且不留 pending；子代理会话在没有 pending 时保持完全静默（既有语义不变）。发送路径不新增分支：补发仍走既有 `notify()`——跨工作区/跨渠道回投（`resolveSessionOriginTarget`）、限流 guard、按钮收集、`injection` 管线原样，去重键仍是父会话的 `sessionId:turn:event`；超时通知的 `familyFired`/`familyInflight` 分支条件未动，只是共用了 `hasActiveFamilyTurns` 这一族内窗口判定。
  **Completion notices are now held per family: when the parent turn ends while a subagent is still running there is no more fake "done", and the whole family sends exactly one notice — with the parent's final answer — once it goes idle**: a `turn/end` used to notify a non-subagent session immediately, but that turn often just "handed the work to a subagent" — with a child (or grandchild) still running, the user saw a fake completion first, while the moment the subagent actually finished was completely silent (a session with `header.origin === 'subagent'` returns unconditionally at the end of its `turn/end` and never notifies). The lineage key `familyKey` already used by timeout notices now also gates completion notices: on `turn/end` the notifier first checks whether the family (`turns` entries of any other session sharing the `familyKey`) still has an active turn — if not, it sends immediately exactly as before (and drops any stale snapshot of that family, byte-identical to the historical behaviour); if so, the notice is **held**, its complete send snapshot goes into the new in-memory `pendingFamilyNotices`, and it is flushed exactly once when the family's last active turn ends (the subagent `turn/end` branch, with the existing cleanup order unchanged), after which the pending entry is deleted. The snapshot captures the parent turn's send口径 only: the parent's `state` (session/sessionId/turn/workspace/startedAt/prompt/triggerKind plus the assistant text or the failure reason) together with the already-rendered `text`, structured `notice`, `noticeId`, severity, title and label — so the 时间/耗时 lines stay at the parent `turn/end` moment instead of being recomputed at flush time. Each family keeps at most the newest snapshot (a second parent turn ending while the child still runs overwrites the old one and still yields a single notice), the map is capped at 1000 families with FIFO eviction (same style as `firstPrompts`/`sessionParents`, so a family that never goes idle cannot grow it without bound), `close()` clears it, and everything is memory-only (a host restart drops it, the same contract as the timeout ledger). Failures are held and flushed the same way, keeping the held turn's severity plus `kind`/error detail; a user cancellation (`turnOutcome` returns null) stays silent and leaves no pending; a subagent turn with no pending notice stays completely silent (the existing semantics are unchanged). No new send path is introduced: the flush reuses the existing `notify()` — origin-topic routing (`resolveSessionOriginTarget`), rate guard, button collection and the `injection` pipeline are untouched, and the dedupe key is still the parent's `sessionId:turn:event`; the timeout notice's `familyFired`/`familyInflight` branch conditions are unchanged, only the shared `hasActiveFamilyTurns` window check is reused.

### Changed / 变更

- **完成通知去掉「继续」按钮，新增「复制会话ID」**：completed 事件通知卡的按钮从「继续 / 打开会话 / 状态」改为「复制会话ID / 打开会话 / 状态」——「继续」（`/steer 继续`）从完成通知移除（failed 的「重试任务」、timeout/startup/crash 的按钮全部不动；`continue` 命令白名单键保留，历史卡片与其他插话入口不受影响）。新增按钮 id `copy-session-id`、secondary 样式、置于原「继续」的位置；sessionId 非法/缺失时与「打开会话」同样整个省略（通知本体不受影响）。IM 机器人无法写用户剪贴板，因此「复制」的形态是按压后回复一条**单行裸会话 ID**——整行只有 id 本身，不带反引号/前缀/解释等任何标记（飞书 `#send` 发的是 `msg_type=text` 纯文本、不渲染 Markdown，包反引号会让用户把标记一起抄进复制结果；Telegram 也会把反引号渲染成格式），长按复制即得干净 id；toast 提示「已发送会话ID」；实现落在共享按压管线 `notification-actions.mjs`：命令白名单新增 reply 型 `copy-session-id` 键（`notificationCommandText` 对其返回 null，故文字降级行不出现该按钮）、`handleNotificationPress` 新增 `reply(text)` 原语与 `dispatchSessionIdReplyPress` 分支（会话 ID 一律取自 nonce 注册表的卡片 payload，与 `open-session` 同源；无 reply 原语或回复失败时诚实回「操作处理失败」并告警，不假装已发送）。飞书桥 `#handleNotificationCardPress` 与 Telegram `TelegramNotificationCard.handlePress` 都接入同一共享分支（分别经 `#send` / `sendInteractionCard` 补发文本），跨渠道行为一致；该按钮保持可重复按压，不消耗卡片一次性状态。
  **The completed-turn notice drops its 「继续」 (continue) button and gains 「复制会话ID」 (copy session ID)**: the completed notice's buttons move from continue / open session / status to copy-session-id / open session / status — the `/steer 继续` shortcut is removed from completed notices (failed keeps 重试任务, and timeout/startup/crash are untouched; the `continue` whitelist key stays for older cards and other entry points). The new button carries id `copy-session-id`, secondary style, in the old continue slot, and is omitted entirely when the session id is missing or malformed, exactly like 打开会话. Since an IM bot cannot write the user's clipboard, "copy" is delivered as a press-answered **single bare session ID line** — the id alone, with no marker of any kind: no inline-code backticks, no prefix and no prose (Feishu's `#send` posts `msg_type=text` plain text and renders no Markdown, so backticks would be copied verbatim; Telegram would render them as formatting), so a long-press copies a clean id — plus the 「已发送会话ID」 toast; the implementation lives in the shared press pipeline `notification-actions.mjs`: the command whitelist gains the reply-type `copy-session-id` key (`notificationCommandText` returns null for it, so the text-degradation line never shows the button), and `handleNotificationPress` gains a `reply(text)` primitive plus the `dispatchSessionIdReplyPress` branch (the id always comes from the nonce registry's card payload, the same source as `open-session`; a missing reply primitive or a failed send honestly answers the failure text and warns instead of pretending success). Both the Feishu bridge (`#handleNotificationCardPress`) and Telegram (`TelegramNotificationCard.handlePress`) wire the same shared branch (via `#send` / `sendInteractionCard`), so behaviour is consistent across channels; the button stays re-pressable and never consumes the card's one-shot state.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.28 → 5.8.34：5.8.29 发布包已被并行的首条提示词存档变更占用，5.8.31–5.8.33 是「完成总结技能」那条线的中间部署号（只在部署侧递增、未单独入库记录），本版在其之后继续递增；`npm run build` 重建 `lib/` 入库；新增/更新用例随 `node --test` 定向通过，i18n-coverage 通过，未引入 e2e。另修复四处 c4dadb2b 提示词页签落地时漏更的既有测试基线（纯测试修复，全量门禁恢复全绿）：`test/host-language-bundle.test.mjs` 与 `test/update-rpc.test.mjs` 两个宿主启动夹具补上 `installPromptsRpc` 空桩（与既有六个桩同一模式，startPrompts 在裸夹具里因缺 connection fetch registry 报错污染 console 断言）；`test/channels/shared/startup.test.mjs` 组合宿主路由数 channels+1→+2 并钉住 `/dsh-im-prompts` 路由；`test/client-ui.test.mjs` 设置页 `role="tab"` 计数 16→17（新增提示词页签）。
  `package.json` / `package-lock.json` move from 5.8.28 to 5.8.34: the 5.8.29 release package is taken by the parallel first-prompt archive change, and 5.8.31–5.8.33 are intermediate deployment numbers of the completion-summary line (incremented on the deployment side only, never recorded in the repository), so this release continues after them; `npm run build` rebuilds the committed `lib/`; the new and updated cases pass targeted `node --test` runs and i18n-coverage passes, with no e2e. Four stale test baselines left behind by c4dadb2b's prompts tab are also repaired (test-only, restoring a fully green gate): the `test/host-language-bundle.test.mjs` and `test/update-rpc.test.mjs` host-startup fixtures gain the missing `installPromptsRpc` no-op stub (same pattern as the six existing stubs; `startPrompts` otherwise errors on the bare fixture's missing connection fetch registry and pollutes their console assertions); `test/channels/shared/startup.test.mjs` counts the composed host's routes as channels+2 and pins the `/dsh-im-prompts` route; `test/client-ui.test.mjs` counts the settings `role="tab"` set as 17 (the new prompts tab).

- 「完成通知族级压发」随同一 5.8.34 包发布（版本号已由本段上面的 5.8.30→5.8.34 变更占用，本次未再递增）：`plugin-src/host/workspace-notifier.mjs` 新增 `pendingFamilyNotices` 内存态与族内窗口判定；`npm run build` 在构建目录 `/app/cache/dsh-im-build/`（rsync 源码 + 软链 node_modules，不在项目目录编译）产出 `lib/index.js`、`lib/client.js` 后拷回仓库入库；`node --test test/workspace-notification.test.mjs test/workspace-notifier-first-prompt.test.mjs test/host-notice-severity.test.mjs` 定向通过（113 例全绿，含本次新增 7 例），未引入 e2e。全量 `npm test`（5538 例）在本机与其它会话改动并发时跑出 6 个失败，均不属于本次功能：2 例 `completion-summary-skill` 的 `usedRoot` 陈旧基线（52b5a9d0 给返回值加 `usedRoot` 时未同步夹具，本次按实现口径补齐断言后恢复全绿）、2 例 Feishu `StateStore` card route 断言撞上并行会话未提交的 `state-store` 新增字段、2 例 Feishu 真 SDK 握手场景在两条全量用例并发跑时被子进程超时 SIGTERM（单独跑 2/3 通过）。本次顺带修复宿主 apply 的 timer 探测：`plugin-src/host/index.mjs` 的 3s/10s 技能注册兜底重试改为经 `ctx.reflect.get('timer')` 取 timer 服务——原来的 `ctx.timer.timeout` 直读在没声明 inject 的上下文里会被 Context 代理抛错、打断整个 apply，「没有 timer 服务就退化裸 setTimeout」的兜底也永远走不到（`test/assistant-options.test.mjs` 因此长期红）。已 `npm pack` 出 `xmanrui-dsh-im-5.8.34.tgz` 并升配到 profile=web（`file:/app/cache/my/github/xmanrui-dsh-im-5.8.34.tgz`），生效需重启 dsh。
  The family-level held completion notice ships in the same 5.8.34 package (the version number was already taken by the 5.8.30→5.8.34 bump described above, so it is not incremented again): `plugin-src/host/workspace-notifier.mjs` gains the `pendingFamilyNotices` in-memory state and the family window check; `npm run build` runs in the build directory `/app/cache/dsh-im-build/` (rsync'd sources plus a symlinked `node_modules`, never compiled inside the project directory) and its `lib/index.js` / `lib/client.js` are copied back into the repository; `node --test test/workspace-notification.test.mjs test/workspace-notifier-first-prompt.test.mjs test/host-notice-severity.test.mjs` passes (113 cases green, including 7 new ones) and no e2e was introduced. The full `npm test` suite (5538 cases) reported 6 failures while other sessions were changing this tree, none of them belonging to this feature: 2 stale `completion-summary-skill` baselines for `usedRoot` (52b5a9d0 added the field to the return value without updating the fixture — the assertions are corrected to the implemented shape here and go green), 2 Feishu `StateStore` card-route assertions hit by a parallel session's uncommitted `state-store` field addition, and 2 real-SDK Feishu handshake scenarios whose spawned child was SIGTERM'd by their own deadline while two full suites ran concurrently (2/3 pass when the file runs alone). The host apply path also gets a timer probe fix: the 3 s / 10 s skill-registration retry in `plugin-src/host/index.mjs` now reads the timer service through `ctx.reflect.get('timer')` — the old direct `ctx.timer.timeout` access is thrown on by the Context proxy in a context that never declared the inject, aborting the whole apply and making the "degrade to a bare setTimeout when there is no timer service" fallback unreachable (`test/assistant-options.test.mjs` had been red because of it). `npm pack` produced `xmanrui-dsh-im-5.8.34.tgz`, now installed into profile=web (`file:/app/cache/my/github/xmanrui-dsh-im-5.8.34.tgz`), taking effect after a dsh restart.

## [5.8.29] - 2026-11-14

### Added / 新增

- **通知卡里的「你问的是…」从此跨宿主重启存活：会话首条提示词磁盘存档，取不到存档时按触发来源给自解释兜底文案**：completed/failed/timeout 通知与提问卡回显的会话首条提示词此前只存在内存 Map 里，宿主进程重启后全部丢失、只能显示「—」。现在新增 `plugin-src/host/first-prompt-store.mjs`：首条提示词按会话存档到 `$DSH_HOME/integrations/dsh-im/notification-first-prompts.json`（`version:1`，脏标记 + 500ms debounce 合并原子写，上限 2000 条先入先出淘汰，文件缺失/损坏/版本不符一律降级为空档案、只各 warn 一条，绝不阻断通知主链路）；`workspace-notifier.mjs` 启动时把存档回填进内存 Map（首条采集的 has 守卫语义保留，存档只承载展示信息），completed/failed/timeout 通知与提问卡取不到存档时按本回合触发来源给自解释兜底文案（goal → 无用户输入：goal 自动续跑；schedule → 无用户输入：定时触发；user-question-reply → 无用户输入：提问回答；agent-message → 无用户输入：会话消息唤醒；user 无文本 → 首条输入无文本内容；未知 → 保持「—」）；`index.mjs` 的 notifier 存档路径与 `installBotSessionRegistry` 的 `bot-sessions.json` 同口径（`config.dshHome` 优先，其次 `env DSH_HOME`，最后 `~/.dsh`）。
  **The "you asked…" echo in notice cards now survives host restarts: conversation first prompts get an on-disk archive, with self-explanatory fallback copy when no archive exists**: the first prompt echoed by completed/failed/timeout notices and question cards used to live only in an in-memory Map, so every host restart lost them and the cards fell back to 「—」. A new `plugin-src/host/first-prompt-store.mjs` archives first prompts per conversation under `$DSH_HOME/integrations/dsh-im/notification-first-prompts.json` (`version:1`, dirty-flag + 500 ms debounce merged atomic writes, 2000-entry FIFO cap; a missing/corrupt/version-mismatched file degrades to an empty archive with a single warn each, never blocking the notification path); `workspace-notifier.mjs` hydrates the archive back into the in-memory Map at startup (the first-capture has-guard semantics are kept — the archive only carries display info), and completed/failed/timeout notices and question cards that find no archive fall back to self-explanatory copy based on the turn's trigger origin (goal → no user input: continued automatically by a goal; schedule → no user input: triggered on schedule; user-question-reply → no user input: a question answer; agent-message → no user input: woken by a conversation message; user with no text → the first input had no text content; unknown → keep 「—」); `index.mjs` now passes the notifier archive path with the same convention as `installBotSessionRegistry`'s `bot-sessions.json` (`config.dshHome` first, then `env DSH_HOME`, then `~/.dsh`).

### Packaging / 产物

- 发布包 5.8.29（5.8.27/5.8.28 已被并行发布线占用后顺延）；仓库 `package.json` 版本文件由并行发布线统一管理，本段功能随 5.8.29 tgz 发布。
  Release package 5.8.29 (5.8.27/5.8.28 were taken by parallel release lines); the repository `package.json` version file is managed by the parallel release line, and this feature ships in the 5.8.29 tgz.

## [5.8.28] - 2026-11-14

### Changed / 变更

- **活动过程卡按钮「✍️ 强制提交提示词」更名「✍️ 插话输入」**：按钮名里的「强制提交」让用户以为会把输入强行打断当前任务，实际行为等价 `/steer` 插话（运行回合的补充指令），与排队卡的「插话发送」同属一个概念，统一改用「插话」口径。`feishu-cards.mjs` 的按钮文案与输入框占位（「输入要强制提交的提示词」→「输入要插话的内容」）同步更名，en/ru 字典按既有 guidance 术语定稿（en 按钮 '✍️ Send as guidance'、占位 'Enter the guidance to inject'；ru 按钮 '✍️ Отправить как уточнение'、占位 'Введите уточнение для отправки'），旧两条键删除；卡片与桥接用例的断言同步更新。
  **The live process-card button "✍️ 强制提交提示词" (force-submit a prompt) is renamed "✍️ 插话输入" (send as guidance)**: "force-submit" suggested the input would interrupt the running task, but the action is exactly a `/steer` guidance injection — the same concept as the queue card's 「插话发送」, so the button now uses the guidance wording. `feishu-cards.mjs` renames the button and the input placeholder (「输入要强制提交的提示词」→「输入要插话的内容」); the en/ru dictionaries settle on the existing guidance terminology (en button '✍️ Send as guidance', placeholder 'Enter the guidance to inject'; ru button '✍️ Отправить как уточнение', placeholder 'Введите уточнение для отправки') and drop the two old keys; the card and bridge test assertions follow.

### Fixed / 修复

- **重启后按压旧排队卡不再误导：诚实告知「排队内容已因重启丢失，请重新发送」**：nonce→路由映射（`#queueCardRoutes`）与排队条目（queue-registry）都是纯内存状态，机器人重启后全部清空；此前按压重启前的排队卡只回「这条排队消息已不存在。」——暗示消息还在别处，实际排队内容已经丢了。现在飞书桥层 `#handleQueueCardPress` 的 route=null 早退分支、共享按压管线 `handleQueueCardPress`（queue-notice.mjs，七渠道共用）的 entry=null missing 分支、以及共享 `TextHarnessBridge` 同形态的 route=null 早退分支，统一改为诚实文案「机器人重启后这条排队消息已丢失，请重新发送。」并说明重启即丢的事实；旧文案键从 en/ru 字典删除、新文案进全部字典。排队条目跨重启持久化+恢复执行明确不做（隔夜排队自动执行有风险，产品决策未定），仅在两处改动留注释标注该方向。
  **Pressing a pre-restart queue card no longer misleads: the receipt honestly says the queued content was lost by the restart and must be sent again**: the nonce→route map (`#queueCardRoutes`) and the queue entries (queue-registry) are memory-only, so a bot restart wipes both; pressing a pre-restart queue card used to answer 「这条排队消息已不存在。」 ("this queued message no longer exists") — implying the message lives elsewhere while the queued content is actually gone. The Feishu bridge's route=null early exit in `#handleQueueCardPress`, the shared press pipeline's entry=null missing branch in `handleQueueCardPress` (queue-notice.mjs, shared by seven channels), and the same-shaped route=null early exit in the shared `TextHarnessBridge` now all answer honestly: 「机器人重启后这条排队消息已丢失，请重新发送。」 ("The bot restarted and this queued message was lost; please send it again."); the old key is removed from the en/ru dictionaries and the new copy enters every dictionary. Persisting queue entries across restarts plus resumed execution stays explicitly out of scope (overnight auto-execution is risky; product decision pending) — a short comment at both call sites marks that direction.

- **重启后活动过程卡的「插话输入」提交链路核验并固定（B1）**：123915bd 已把 `#reconstructCardRoute` 的 accessPolicy 前提去掉并反查 watches；核验确认 form 提交（`step_prompt_submit`）与按钮（`step_prompt`）都走通用卡动作路径——路由重建成功时完整到达 `#sendSteer→steerMessage`，重建失败时被允许的操作者得到「这个菜单已过期，请回复 /m 重新打开。」的明确回执，路由重建成功但过程卡注册表已被重启清空时如实回复「任务已结束，没有正在运行的任务…」，无绕过重建/绕过回执的缺口。补三条固定行为的回归用例：路由丢失（重启/淘汰形态）的提交经会话绑定反查重建后照常插话；重启后（注册表已空）提交如实回复且绝不执行插话；无任何绑定可证明归属时提交得明确回执且不插话。
  **The post-restart "插话输入" submit path on live process cards is verified and pinned (B1)**: 123915bd already dropped the accessPolicy precondition from `#reconstructCardRoute` and added the watches reverse lookup; verification confirms the form submit (`step_prompt_submit`) and the button (`step_prompt`) both ride the generic card-action path — a reconstructed route reaches `#sendSteer→steerMessage` fully, a failed reconstruction answers allowed operators with the explicit "这个菜单已过期…" receipt, and a reconstructed route whose process-card registry the restart wiped answers honestly that the task has ended, with no path bypassing reconstruction or the receipt. Three regression tests pin the behaviour: a submit on a routed-lost card steers via the binding reverse lookup; a post-restart submit (registry empty) answers honestly and never steers; a submit with no provable attribution gets the explicit receipt and never steers.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.26 → 5.8.28（5.8.27 已被并行的首条提示词存档变更占用）；`npm run build` 重建 `lib/` 入库；新增与更名用例随 `node --test` 定向通过，i18n-coverage 通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.26 to 5.8.28 (5.8.27 is taken by the parallel first-prompt archive change); `npm run build` rebuilds the committed `lib/`; the new and renamed cases pass in targeted `node --test` runs, i18n-coverage passes, with no e2e.

## [5.8.26] - 2026-11-14

### Fixed / 修复

- **话题里的「✅ 任务完成」卡按钮点不动：watch-only 会话的路由重建缺口补上，不可路由卡片统一明确回执**：watch 条目落在飞书话题键（`group:<chatId>:thread:<tid>`）时，`/watch` 是只读关注、不产生会话绑定，话题键只存在于 `state.watches`；旧卡路由重建（86185336→21c5f155 体系）只反查 `state.sessions` 的绑定键，且重建尝试以「配置了 accessPolicy」为前提——完成卡路由被 #cardKeys 200 容量淘汰（淘汰同步删持久化路由）或跨进程重启水合缺失后，按压「📋 会话列表 / 🔙 返回菜单」无法重建路由：accessPolicy 部署下落入 fail-closed 完全静默（用户看到的「点了没反应」），无策略部署也只剩一条「菜单已过期」提示而按钮不工作。现在：`#reconstructCardRoute` 在会话绑定之外一并反查 watch 条目（同键形 `group:<chatId>[:…]` / `p2p:<openId>[:…]`，watch-only 话题由此可证明归属、恢复完整按压）；重建不再要求 accessPolicy 存在（无策略部署的旧卡按钮同样恢复工作，重建后仍与已登记卡同过统一策略）；无法证明归属的陌生卡维持不执行任何动作的 fail-closed 边界，但统一口径改为「被策略允许的操作者必得明确回执」——按群场景 best-effort 评估操作者，放行者得到「这个菜单已过期，请回复 /m 重新打开。」指引，命令无权限者得到命令权限提示，其余（未授权者）维持静默；无策略部署的既有过期指引保持不变。新增复现链路用例：话题完成卡投递→真实事件形态按压两按钮；重启后经持久化水合按压；持久化路由被剥离（模拟容量淘汰）后经 watch 重建按压；不可路由卡对放行/拒绝/无策略三类操作者的回执口径。
  **Completion cards inside a Feishu topic had dead buttons: the route-reconstruction gap for watch-only conversations is closed, and unroutable cards now answer allowed operators explicitly**: when a watch entry lives on a Feishu topic key (`group:<chatId>:thread:<tid>`), `/watch` is a read-only follow that creates no session binding, so the topic key exists only in `state.watches`; the old-card route reconstruction only searched `state.sessions` bindings and was attempted only when an accessPolicy was configured. Once the completion card's route was evicted from the 200-cap `#cardKeys` LRU (eviction also drops the persisted route) or lost across a restart without hydration, pressing 「📋 会话列表 / 🔙 返回菜单」 could not reconstruct a route: deployments with an accessPolicy fell into the fully silent fail-closed branch (the reported "press does nothing"), and deployments without one only got the stale-menu notice while the buttons stayed dead. Now `#reconstructCardRoute` also searches watch entries (same key shapes `group:<chatId>[:…]` / `p2p:<openId>[:…]`), so a watch-only topic proves its attribution and regains full press behaviour; reconstruction no longer requires an accessPolicy (legacy deployments get working buttons too, still passing the same unified policy afterwards); cards whose conversation cannot be proven keep the fail-closed no-action boundary, but the unified口径 now guarantees an explicit receipt for policy-allowed operators — the operator is evaluated best-effort against the group scope, allowed ones receive the "这个菜单已过期，请回复 /m 重新打开。" guidance, command-denied ones the command-permission notice, and other (unauthorized) operators stay silent; the existing legacy no-policy guidance is unchanged. New reproduction tests cover: topic completion delivery → real-event-shape presses on both buttons; press after a restart via persisted hydration; press after the persisted route is stripped (eviction simulation) via watch reconstruction; and the receipt matrix for allowed/denied/policy-less operators on unroutable cards.

### Added / 新增

- **超时会话的状态必须说真话：全表面共享的三态运行态判定（提问中 / 运行中 / 异常·疑似超时）**：一个 `running=true` 但早已没有任何活动的会话（卡死/超时）此前在所有表面永远显示「运行中」——飞书菜单「⏱ 运行中会话」区块与列表卡只有 `asking ? '提问中' : '运行中'` 二态，/status 笼统报「运行中任务」，Web 面板同样只有二态。现在新增共享 helper `sessionRuntimeState({ running, asking, updatedAt, now })`（`src/channels/shared/session-runtime-state.mjs`）：asking 优先；running 且最近活动静默超过 `SESSION_RUNTIME_STALE_AFTER_MS`（10 分钟，与飞书运行中区块静默刷新的 `RUNNING_REFRESH_IDLE_MS` 同量纲——活跃回合的事件流会持续推进活动时间，静默超阈值即疑似卡死）→ `stale`；updatedAt 缺失/非法/来自未来（时钟偏移）一律降级为原二态行为，绝不误报异常。接入四面：飞书运行中行与列表卡行标改为 ❓提问中 / 🟢运行中 / ⚠️异常·疑似超时（异常行的归属/停止等既有按钮行为不变）；`/status` 绑定会话按 helper 判定——`HarnessClient.sessionUpdatedAt(sessionId)`（session.list 摘要时间投影，读不到返回 null）供活动时间，规划块任务行变为「⚠️ 运行中任务：{task}（异常·疑似超时，已静默 {silent}）」，无规划块的裸回退行变为「⚠️ 绑定会话运行异常（疑似超时）：已静默 {silent}（发送 /stop 可停止）」，无 sessionUpdatedAt 的旧客户端输出逐字节不变；飞书状态卡的规划快照直接复用运行中 overview 的 updatedAt，不发额外 RPC；Web 面板 `botSessionOf`/`entryOf` 每行新增 `state` 字段（同一 helper），客户端对 stale 显示「异常·疑似超时」标签与警告点（复用 asking 的 warning StateDot），旧载荷无 state 时按二态降级。新增中文文案进全部 i18n 字典（en+ru 主机侧 feishu/shared-a/shared-c 区块 + 客户端 i18n 表），i18n-coverage 通过。
  **Timed-out sessions must tell the truth: one shared three-state runtime judgment (asking / running / stale) across every surface**: a `running=true` session with no activity for a long time (wedged or timed out) used to show 「运行中/Running」 forever — the Feishu running-session menu block and list card only had the two-state `asking ? '提问中' : '运行中'`, /status plainly reported a running task, and the Web panel had the same two states. A new shared helper `sessionRuntimeState({ running, asking, updatedAt, now })` (`src/channels/shared/session-runtime-state.mjs`) now decides: asking wins; running with the latest activity silent beyond `SESSION_RUNTIME_STALE_AFTER_MS` (10 minutes — the same order of magnitude as the Feishu block's silent-refresh idle cutoff `RUNNING_REFRESH_IDLE_MS`, since an active turn continuously advances its activity time) → `stale`; missing/invalid/future `updatedAt` (clock skew) degrades to the legacy two-state behaviour, never misreporting. All four surfaces adopt it: Feishu running rows and list-card rows show ❓提问中 / 🟢运行中 / ⚠️异常·疑似超时 (stale rows keep their existing bind/stop actions); /status judges the bound session through the helper — `HarnessClient.sessionUpdatedAt(sessionId)` (the session.list summary time projection, null when unreadable) supplies the activity time, the planning block's task row becomes 「⚠️ 运行中任务：{task}（异常·疑似超时，已静默 {silent}）」, the bare fallback line becomes 「⚠️ 绑定会话运行异常（疑似超时）：已静默 {silent}（发送 /stop 可停止）」, and clients without `sessionUpdatedAt` keep byte-identical output; the Feishu status card's planning snapshot reuses the running overview's updatedAt without an extra RPC; the Web panel's `botSessionOf`/`entryOf` carry a `state` field per row (same helper) and the client renders stale as the 「异常·疑似超时」 label with the warning StateDot (legacy payloads without `state` degrade to two states). New Chinese copy went into every i18n dictionary (en+ru host-side feishu/shared-a/shared-c areas plus the client tables); i18n-coverage passes.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.25 → 5.8.26；`npm run build` 重建 `lib/` 入库；新增用例随 `node --test` 定向与全量 `npm test` 通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.25 to 5.8.26; `npm run build` rebuilds the committed `lib/`; the new cases pass in targeted `node --test` runs and the full `npm test` suite, with no e2e.

## [5.8.25] - 2026-11-14

### Added / 新增

- **飞书实时过程卡底部新增「⏹ 停止任务」与「✍️ 强制提交提示词」：卡片即控制台，等价 /stop 与 /steer**：实时过程卡（`stepStreamCard` 产物）此前是纯只读流，中途停止要回主聊天发 `/stop`、补充指令要先开菜单再进补充指令卡。现在仅 `running` 状态的活动卡在状态行之下渲染一行两个按钮——「⏹ 停止任务」复用 `/stop` 全链路（`runControlCommand` → `stopActiveTurn` → `markStepStopRequested`，成功后取消提问/审批路由，封存为「已停止」，反馈文案与命令一致）；「✍️ 强制提交提示词」把按钮对原地换成输入框形态（Card 2.0 form：input + 提交 + 取消），形态记录在会话的过程卡状态对象 `promptInputOpen` 上，后续每次过程内容刷新都保持输入框不被覆盖，提交（等价 `/steer`，复用 `#sendSteer` 的上下文增强与 pendingInteraction 拦截）或取消后立即 patch 回按钮形态；回合结束（completed/stopped/aborted）封存为无控件终态。停止按钮带一次性语义：首个被接受的按压置 `stopRequested`，重复按压明确回复「停止请求已提交，请等待任务停止。」而不重复执行，停止未生效时自动解除以便重试；按压者按卡片命令同一口径过统一访问策略，无命令权限时明确回执不执行。回调路由仅在活动卡发送时把会话 key 注册进卡片路由（sealed 历史分片不带路由）；新参数 `controls` 在实际渲染、`splitStepStreamCardBlocks` 体积分片预算与会话同步镜像 `lastContent` 三处一致传入（渲染开始时快照，延续 Issue-326「同一参数用于渲染/分片/镜像」约束），输入框字节计入分片预算；会话同步镜像卡（web 会话镜像 DM）不渲染控件——其键为镜像作用域而非会话键，`/stop` 式控制无从定位会话。卡片路由-定位失败/卡已结束时所有按压都有明确文案，不静默。
  **The Feishu live process card gains "⏹ Stop task" and "✍️ Force-submit a prompt" at the bottom: the card becomes a console equivalent to /stop and /steer**: the live process card (the `stepStreamCard` output) was a read-only stream — stopping mid-turn meant going back to the chat and typing `/stop`, and steering required opening the menu first. Now only a `running` active card renders a two-button row under the status line — "⏹ Stop task" reuses the whole `/stop` chain (`runControlCommand` → `stopActiveTurn` → `markStepStopRequested`; a successful stop cancels the pending question/approval routes, seals the card as "已停止/stopped" and answers with the command's own copy), and "✍️ Force-submit a prompt" swaps the button pair in place for an input form (Card 2.0 form: input + submit + cancel). The shape lives on the conversation's process-card state (`promptInputOpen`), so every later process-content refresh keeps the form open; submit (equivalent to `/steer`, reusing `#sendSteer` with context enhancement and the pending-interaction guard) or cancel patches the button pair right back, and a turn ending seals a control-free terminal card. The stop button is one-shot: the first accepted press latches `stopRequested`, repeat presses answer explicitly with "停止请求已提交，请等待任务停止。" instead of running a second `/stop`, and an ineffective stop releases the latch so the button stays retryable. Presses pass the same unified access policy as card commands — without command permission the press is answered with an explicit notice and nothing executes. The callback route registers the conversation key only for the live card (sealed spill chunks carry no route); the new `controls` parameter is passed consistently to the actual render, the `splitStepStreamCardBlocks` byte-budget split and the session-sync mirror `lastContent` (snapshotted at render start, continuing the Issue-326 "one parameter for render/split/mirror" rule), with the form bytes counted into the split budget. Session-sync mirror cards (the web-session mirror DM) render no controls — their keys are mirror-scoped rather than conversation keys, so a `/stop`-style control has no session to bind. Every press resolves to an explicit copy (task already ended, repeat press, permission denied) instead of silence.

- `package.json` / `package-lock.json` 版本 5.8.24 → 5.8.25；`npm run build` 重建 `lib/` 入库；新增卡片与桥接行为用例随 `node --test` 定向与全量 `npm test` 通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.24 to 5.8.25; `npm run build` rebuilds the committed `lib/`; the new card and bridge behaviour cases pass in targeted `node --test` runs and the full `npm test` suite, with no e2e.

## [5.8.24] - 2026-11-13

### Fixed / 修复

- **IM 消息失败不再误报 INTERNAL_UNKNOWN：停止/排队取消有了专属失败码与如实文案**：用户主动停止后没有生成回复的消息（`turn-stopped`）此前在失败分类里没有映射，最终落进 INTERNAL_UNKNOWN「任务未完成，暂时无法确定原因」；绑定会话的回合忙时排队提交的消息，若前序回合以用户停止收尾且本条从未被消费，宿主会静默丢弃排队消息，用户既等不到结果也看不到任何失败提示（2026-11-13 飞书话题事故形态：过程卡「已注入上下文」后秒级失败并封存为「已停止」，错误码 INTERNAL_UNKNOWN，且 `/stop` 谎报「当前聊天没有正在运行的任务」）。现在：`turn-stopped` 映射为专属码 `TURN_STOPPED`，文案如实说明「任务已停止，本条消息没有生成回复。如需继续请重新发送。」（判定来源是肯定的停止证据 `ownership.stopRequested`，无停止证据的 AbortError 仍走保守口径，不把未知错误美化成停止）；回复等待期（提交已接受、本条尚未被认领）观测到别的回合以停止类原因收尾（aborted/stopped/cancelled，绝不含 `interrupted` 以免误伤插话/续转）时，先宽限 2 秒等待宿主消费队列，宽限后仍未认领、停止之后没有任何新 user/message 或 turn/start、且会话经 fail-open 探测明确已停，才以专属码 `QUEUED_CANCELLED` 快速失败并如实告知「任务被停止，排队中的本条消息已随之取消，请重新发送。」，任一证据不足就维持既有等待/超时行为；`/stop` 返回 false 时先用既有 hasActiveTurn/isRunning 保守探测，探测到任务仍在运行而停止未生效时如实回复「检测到任务仍在运行，本次停止请求未生效，请稍后重试或到 DSH 手动停止。」并记宿主日志；飞书过程卡失败封存改按用户停止证据判定，仅主动停止封存「已停止」，其余失败封存「已中止」（词汇对齐完成卡 completed=已完成/stopped=已停止/aborted=已中止），不再把失败伪装成用户停止；workspace-session 不再把 alternate adapter 的提交状态预置成「已尝试提交」，「消息已尝试提交，但任务结果尚未确认…」文案只在提交请求确实发出过后出现，拿不到更细诊断时保持「提交前处理失败」的保守口径；失败回执新增单行结构化宿主日志（conversationKey/sessionId/promptRpcId/stage/submissionState/code/reason/referenceId/time，对齐 delivery-failure-log 的可 grep 风格，不拷贝异常原文），七个渠道与 token 类渠道共享 production 向 HarnessClient 注入宿主 logger。
  **IM message failures no longer misreport INTERNAL_UNKNOWN: stop and queued-cancellation get dedicated failure codes and truthful copy**: a message whose turn was stopped by the user before producing a reply (`turn-stopped`) had no mapping in the failure classifier and fell through to INTERNAL_UNKNOWN "reason unknown"; a message submitted with `mode:'queue'` while the bound Session was busy, whose preceding turn ended by a user stop and which was never consumed, was silently dropped by the host with neither a result nor a failure notice (the 2026-11-13 Feishu incident shape: the process card failed seconds after "context injected", sealed as "stopped", with error code INTERNAL_UNKNOWN, while `/stop` wrongly claimed "no running task in this chat"). Now `turn-stopped` maps to the dedicated `TURN_STOPPED` code with truthful copy ("the task was stopped; this message produced no reply; send it again to continue"), decided only on positive stop evidence (`ownership.stopRequested`); AbortErrors without stop evidence keep the conservative classification. While the reply wait has an accepted-but-unclaimed prompt and observes another turn ending with a stop-class reason (aborted/stopped/cancelled — never `interrupted`, so steer/resume flows are untouched), it first grants a 2-second grace for the host to consume the queue; only when the prompt is still unclaimed, no new user/message or turn/start appeared after the stop, and a fail-open probe confirms the Session is idle, does it fail fast with the dedicated `QUEUED_CANCELLED` code and the truthful queued-cancellation copy — any missing evidence keeps the existing wait/timeout behaviour. `/stop` returning false now probes with the existing hasActiveTurn/isRunning first and, when the task still looks running, answers truthfully that the stop did not take effect (plus a host log) instead of claiming nothing is running. The Feishu process card seals as "stopped" only on positive user-stop evidence and as "aborted" otherwise (vocabulary aligned with the completion card), never disguising a failure as a user stop. workspace-session no longer presets an alternate adapter's submission state as "submitted-unknown": the "message was submitted but the result is unconfirmed" copy appears only after a submit request was really sent, and adapters without finer diagnostics keep the conservative "failed before submission" wording. Failure receipts now write a single-line structured host log (conversationKey/sessionId/promptRpcId/stage/submissionState/code/reason/referenceId/time, in the greppable delivery-failure-log style, never copying exception text), and seven channel productions plus the token-channel shared production inject the host logger into HarnessClient.

- **一条坏消息不再卡死整个会话投递：附件暂存三级降级、提交链路硬超时、死绑定保守清理**：带附件的消息在 session.list 因一条坏账本文件整体抛错（如 SESSION_QUERY_PERSISTENCE_FAILED）时整条 ask 直接失败；附件下载、图片转换、提交或入库确认挂死时没有任何硬超时，队列头一条消息挂死则同会话后续消息全部无限排队；新建绑定后首条 ask 就失败的死绑定会滞留旧值。现在：`#stageWorkspaceFiles` 对 session.list 失败降级为 workspace.list 按 sessionIds 反查工作区路径，再不行以未列出的 workspace 继续投递——热会话走宿主执行器的活会话 header.cwd 完全不受影响，彻底拿不到 workspace 才按既有 inbound-file-workspace-unavailable 明确失败；ask 进入到提交确认全程受「无进展窗口」硬超时看门狗约束（复用既有 timeoutMs/replyTimeoutMs 管道，无新增配置项），触发抛 harness-timeout/session.prompt 并按当时阶段如实定性，附件下载/流式路径优先透出复合信号的 abort reason；提交确认（confirm）流程本身每步有界，看门狗不抢占其「先回查账本再定性」语义；提交确认完成后仅在「首轮响应未认领且无任何持久进展且回复轮询循环自身失能」时补刀，首轮响应后完全维持既有静默窗+探测（方案D/方案②/harness-reply-timeout）语义，绝不误杀正在流式输出的长回答；死绑定清理只清「本次新写入 + 提交前失败（有 harness-client 冒泡的真实未提交证据）+ 非回复超时」的绑定，回复超时意味着提交已接受、deferred 兜底可能稍后按绑定投递结果，清了会让后台结果无人认领，既有会话仅本次失败保留绑定只记日志。
  **One bad message can no longer stall a whole conversation's delivery: three-level attachment staging fallback, a hard submit-path watchdog, and conservative dead-binding cleanup**: when session.list throws wholesale because one corrupt ledger file poisons the listing (e.g. SESSION_QUERY_PERSISTENCE_FAILED), an ask with attachments failed outright; attachment downloads, image conversion, submission and submit-confirmation had no hard timeout, so a wedged queue head held every later message of the same conversation hostage; and a binding written for a brand-new Session whose first ask failed lingered as a dead value. Now `#stageWorkspaceFiles` degrades a failed session.list to a workspace.list lookup by session membership, then to staging without a listed workspace — warm sessions are untouched (the host executor prefers the live session header cwd), and only a session with no resolvable workspace fails with the existing inbound-file-workspace-unavailable. The whole ask-to-confirm path is bounded by a no-progress watchdog (reusing the existing timeoutMs/replyTimeoutMs pipeline, no new settings) that throws harness-timeout/session.prompt classified truthfully by the stage it fired in, with download/stream abort paths surfacing the composite signal's abort reason first. The submit-confirmation flow is step-bounded and keeps its "check the ledger before judging" semantics — the watchdog does not preempt it; after acceptance the watchdog only fires when the first response is unclaimed, no durable event arrived, and the reply-poll loop itself is incapacitated, so streaming long answers keep the existing silence-window+probe semantics untouched. Dead-binding cleanup clears only bindings that are new in this call, failed before submission (with real not-submitted evidence bubbled from harness-client), and are not reply timeouts — a reply timeout means the submission was accepted and the deferred fallback may still deliver by that binding; existing bindings survive a one-off failure with a log line.

## [5.8.22] - 2026-11-12

### Fixed / 修复

- **重启前发出的旧助手中心卡可继续切换工作区/模型，未登记卡动作不再无痕静默**：86185336 的卡片路由持久化只覆盖部署之后发出的卡；部署前发出的旧菜单卡在 `state.json` 里没有任何可水合的路由（现场 `cardRoutes` 只有 `notif:` 通知卡路由正是这个形态），重启/重连后按压旧卡落入 `onCardAction` 的 fail-closed 静默分支，且该分支连日志都没有——用户手里的旧助手中心卡从此「点了没反应」，这是「部署了还是不行」的真病根（不是持久化没写入/读不回/key 不对：通知卡路由一直在写，StateStore 与水合代码在生产产物中均在）。现在无路由的动作先用事件自带的会话身份（operator open_id / open_chat_id）在本机器人已登记的会话绑定里反查对话键（私聊键 `p2p:<openId>[:…]`、群键 `group:<chatId>[:…]`），能证明卡属于本机器人哪个对话才合成最小路由（key + chatId），随后走与已登记卡完全相同的统一访问策略与分发路径——旧卡的「切换工作区/切换模型」完整执行并回执，重建的路由同时记入内存 LRU 供后续按压复用；重建成功但策略拒绝时按已登记卡同一口径明确回执（命令无权限提示/作答拒绝）；无法证明对话归属的陌生卡维持既有 fail-closed 无回复边界（统一策略的受信会话范围是路由本身，不得无范围咨询策略产生副作用），但丢弃动作必留 warn 日志（含 messageId、action、操作者、chatId）。重建路由上被防伪校验挡下的「新会话」按压也给出明确指引而不是静默。
  **Pre-deploy assistant-hub cards keep switching workspace/model, and unknown-card presses are no longer silently dropped**: the card-route persistence from 86185336 only covers cards sent after it deploys; older menu cards have no hydratable route in `state.json` (a live `cardRoutes` holding only `notif:` entries is exactly that shape), so after a restart/reconnect their presses hit the fail-closed silent branch in `onCardAction`, which did not even log — the user's pre-restart card did nothing forever, which is the real root cause behind "deployed but still broken" (not a write/read-back/key mismatch: notification-card routes were always persisted and both the StateStore and hydration code are present in the deployed bundle). A route-less press now reconstructs a minimal route (key + chatId) by looking the conversation up in this bot's registered session bindings using the event's own identity (operator open_id / open_chat_id; direct keys `p2p:<openId>[:…]`, group keys `group:<chatId>[:…]`), only when the binding proves which conversation the card belongs to; the reconstructed route then flows through the exact same unified access policy and dispatch as a registered card — workspace/model switching on the old card executes fully with receipts, and the reconstructed route joins the in-memory LRU for later presses. When the reconstructed route is policy-denied the reply matches the registered-card copy (command-permission notice / answer denial); cards whose conversation cannot be proven keep the existing fail-closed no-reply boundary (the route is the trusted conversation scope for the policy, so the policy must not be consulted scope-less to produce side effects), but every silent drop now leaves a warn log (messageId, action, operator, chatId). A "new session" press blocked by the anti-forgery guard on a reconstructed route also answers with explicit guidance instead of silence.

- **模型目录共享缓存对宿主事件立即失效，IM 模型列表与 web 输入框同源同鲜**：web 输入框的模型下拉读宿主 `session.modelCatalog`（`buildModelCatalog`：逐注册 provider 的可路由模型 + reasoning 元数据，空组丢弃、故障隔离），IM 各入口（`/models`、`/model`、助手中心模型下拉与模型列表卡、`workspaceSession().models()`）经 `llm.models`/`session.models` RPC 取的已是同一宿主目录（机器人级 modelOptions 强制过滤保留不变），取数源不存在偏差；残留的「看不到新模型」窗口来自 30 秒共享缓存只靠 TTL 自然过期——web 客户端在宿主广播 `llm/adapters-updated`、`settings/document-updated`、`credentials/record-updated`、`credentials/reference-updated` 四个事件时立即刷新，IM 则最多再看 30 秒旧表。现在 `ModernHarnessApi` 订阅同源进程内事件立即失效共享缓存（`invalidateModelCatalogCache`，只清已缓存值并禁止旧 pending 回填，不中断在途请求），TTL 保留为兜底；宿主侧新增/启用模型或凭据后，IM 下一次查询立即反映，不再依赖下一次查询恰好落在 TTL 之后。
  **The shared model-catalog cache now invalidates on host events, keeping the IM model list as fresh and same-sourced as the web input dropdown**: the web input dropdown reads the host `session.modelCatalog` RPC (`buildModelCatalog`: routable models per registered provider plus reasoning metadata, empty groups dropped, provider failures isolated); every IM entry (`/models`, `/model`, the assistant-hub model dropdown and model list card, `workspaceSession().models()`) already fetches that same host catalog through the `llm.models`/`session.models` RPCs (the bot-level modelOptions forced filter is unchanged), so the data source never diverged. The remaining "new model not visible" window came from the 30-second shared cache expiring only by TTL — the web client refreshes immediately on the host-broadcast `llm/adapters-updated`, `settings/document-updated`, `credentials/record-updated` and `credentials/reference-updated` events, while IM could keep showing a table up to 30 seconds stale. `ModernHarnessApi` now subscribes to the same in-process events and invalidates the shared cache immediately (`invalidateModelCatalogCache` clears the cached value and prevents a late pending repopulation without aborting in-flight readers); the TTL stays as the fallback, so after the host gains or enables a model or credential the next IM query reflects it right away.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.21 → 5.8.22；`npm run build` 重建 `lib/` 入库；新增用例随 `node --test` 定向与全量 `npm test`（5413 项）通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.21 to 5.8.22; `npm run build` rebuilds the committed `lib/`; the new cases pass in targeted `node --test` runs and the full `npm test` suite (5413 tests), with no e2e.

## [Unreleased]

## [5.8.23] - 2026-11-12

### Fixed / 修复

- **父子子孙会话的超时通知按血缘去重：同一阈值在一次连续活动窗口内只发一条，不再各发一条**：超时通知此前按「会话」各自计时——主会话跑 40 分钟发一条，它派生的子会话、孙会话（subagent 链）各自到点又各发一条，一次工作因此收到多条重复通知。现在 notifier 维护有界血缘记忆（每处理一次会话事件就从 Session header 的 `parentSession` 记下直接父会话，上限 1000，先入先出淘汰），`turn/start` 时解析出血缘键 `familyKey`：沿已记录的父链向上走到尽头（最长 64 层、带环保护），根会话 id 即 `familyKey`；无父的会话 `familyKey` 是自身，父从未见过的会话取直接父 id，因此同父的兄弟会话也能共享同一个键。计时器到点时先查 `familyFired`（`familyKey → 已发阈值集合`）：该族该阈值已发过就只记一条 debug 日志（带 sessionId 与分钟数，不带用户可见内容）并跳过；**只有 `notify()` 真的扇出到 ≥1 个准入目标（返回 true）才记账**，无接收者/被限流 guard 全部拦下/接收者查询失败都不记账，族内工作区绑定不同、其中一个会话没有接收者的族不会把整族通知吞掉；同族同阈值两条同时到点时后到者等前一条的结果再决定跳过或补发。窗口定义为「族内任一会话的回合还在跑」：`turn/end` 后若族内再没有活动回合才删除记账（父会话先结束、子会话还在跑时保留），`close()` 清空；记账与血缘都只在内存里，宿主重启后清空，不会补发陈旧通知。不同阈值仍各自独立（主 `[40]` + 子 `[120]` 各发一条 40 与 120，不算重复），主/子阈值列表与每会话每回合的去重键（`sessionId:turn:timeout:minutes`）均未改变，`notify()` 对 completed/failed 的返回值不产生任何行为变化。方案文档 `docs/方案/事件通知会话超时通知方案.md` 新增 §4.1「血缘去重」。
  **Session-timeout notices are now deduplicated by lineage: one notice per threshold per continuous activity window instead of one per Session**: timeout notices used to be timered per Session — the main Session fired one after 40 minutes and each subagent/grandchild Session it spawned fired its own when its own timer expired, so a single piece of work produced several duplicate notices. The notifier now keeps bounded lineage memory (every session event records the direct parent from the Session header's `parentSession`, capped at 1000 with FIFO eviction) and resolves a lineage key `familyKey` on `turn/start`: walk the recorded parent chain upwards to its end (at most 64 levels, cycle-safe) and the root Session id is the `familyKey`; a Session without a parent keys itself, and a Session whose parent was never seen uses that direct parent id — so siblings of the same parent share one key too. When a timer expires the notifier first checks `familyFired` (`familyKey → already-fired thresholds`): an already-fired threshold for that family only writes one debug line (naming the sessionId and minutes, never user-visible content) and skips; **only a `notify()` that really fanned out to at least one admitted target (returning true) is recorded**, while no recipients, all targets blocked by the rate guard, or a failed recipient lookup are not recorded, so a family whose Sessions bind different workspaces (one of them with no recipients) cannot swallow the whole family's notice. When two notices for the same family and threshold expire together, the later one waits for the earlier one's result and then either skips or sends. The window is "any Session of the family still has a running turn": after `turn/end` the record is kept while another family turn is still active (e.g. the parent finished but a child is still running) and is deleted only once the family has no active turn, and `close()` clears everything; the record and the lineage memory live only in memory, so a host restart clears them and no stale notice is ever replayed. Different thresholds stay independent (main `[40]` plus sub `[120]` still sends one 40 and one 120, which is not a duplicate), the main/sub threshold lists and the per-Session/per-turn dedup key (`sessionId:turn:timeout:minutes`) are unchanged, and `notify()`'s return value changes no completed/failed behaviour. The plan document `docs/方案/事件通知会话超时通知方案.md` gains a new §4.1 "血缘去重".

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.22 → 5.8.23；`npm run build` 重建 `lib/` 入库；测试用例由 test 角色同步（本次未改动测试文件）。
  `package.json` / `package-lock.json` move from 5.8.22 to 5.8.23; `npm run build` rebuilds the committed `lib/`; tests are added by the test role (no test file is touched here).

### Added / 新增

- **排队回执卡片化与操作按钮**：消息因任务运行进入排队时，不再只回一行「已排队，等待前序消息处理。」。飞书与 Telegram 改为发送一张「消息已排队」卡片，字段包含本话题排队位置（第 N 条 / 共 M 条）、当前运行任务（会话标题或 Session ID 缩略 + 已运行时长，取不到则省略该行）、消息预览、机器人名、工作区路径与排队时间；其余渠道发送包含相同字段的文字通知，并附「发送 /steer 内容 可插话；发送 /stop 可停止当前任务。」提示。卡片带两个按钮：「插话发送」复用 `steerMessage`/`steerActiveTurn` 把这条排队消息注入当前运行回合，成功后原地改为「已插话发送」并移除按钮；「停止当前并立即运行」复用 `/stop` 的 `stopActiveTurn` 链路停止当前回合并让这条消息作为新回合立即执行，成功后改为「已停止当前任务，本条已开始执行」。队列新增可查询的条目注册表（`queue-registry.mjs`，按现有 queue key 分组，含 messageId、位置、状态、入队时间、文本预览），只观察不改写 FIFO；仅当消息确实进入等待时登记，立即执行与失败重试不会残留状态。点击安全复用 `ActionCardRegistry` 的 nonce + 同步首次 claim，并处理过期/被取代/已开始/处理中/等待回答或审批/权限不足等明确文案；插话与队列启动通过 `beginSteer/endSteer + prepareRun` 同步握手，避免既插话又执行；卡片更新失败降级为一条文字状态消息并记日志，不静默。非队首消息无法安全越过前序消息，方案文档记录为明确降级：不停止当前任务，只提示前面还有 N 条排队消息。新增中/英/俄文案与方案文档 `docs/方案/全渠道排队回执卡片与操作按钮方案.md`；不修改现有测试，`npm run build` 通过。
  **Queued-message receipts become cards with action buttons**: when a message has to wait behind a running task, dsh-im no longer answers with the single line "已排队，等待前序消息处理。". Feishu and Telegram now send a "Message queued" card carrying this topic's queue position (number N of M), the currently running task (session title or a shortened Session ID plus elapsed time, omitted when unavailable), a message preview, the bot name, the workspace path and the enqueue time; every other channel receives a text notice with the same fields plus the hint "send /steer <guidance> to inject it; send /stop to stop the current task." The card carries two buttons: "Send as guidance" reuses `steerMessage`/`steerActiveTurn` to inject this queued message into the running turn and, on success, rewrites the card in place to "Sent as guidance" with the keyboard removed; "Stop current and run now" reuses the `/stop` `stopActiveTurn` path and lets this message start as a new turn immediately, then rewrites the card to "Current task stopped; this message has started". A new observable queue registry (`queue-registry.mjs`) groups entries by the existing queue keys and records message id, position, status, enqueue time and a text preview without changing FIFO order; it only registers a message that really waits, so immediate messages and failed retries leave no stale state. Press safety reuses `ActionCardRegistry`'s nonce plus synchronous first-press claim, with explicit texts for expired/superseded/already-started/processing/waiting-for-answer-or-approval/denied cases; steer-versus-run is handed off synchronously through `beginSteer/endSteer + prepareRun`, so a message is never both injected and executed. A failed card update degrades to a plain status message and is logged, never silent. A non-head message cannot safely jump ahead of earlier queued messages; the plan document records the explicit degradation (the current task is not stopped and the user is told N queued messages are ahead). Chinese/English/Russian copy and `docs/方案/全渠道排队回执卡片与操作按钮方案.md` are added; existing tests are not modified and `npm run build` passes.

## [5.8.21] - 2026-11-12

### Fixed / 修复

- **`/model` 无绑定会话改为先绑定后创建，杜绝并发工作区切换窗口的孤儿空会话，并在文案中说明已新建会话**：聊天还没有绑定会话时执行 `/model <选择>`（含飞书/各渠道助手中心的模型下拉），原实现先在宿主侧创建真实会话、选中模型之后才写 IM 绑定；若中途撞上并发的工作区切换（`setWorkspace` 推进代际并清空绑定），scoped 围栏会拒绝这次绑定（`setSession` 返回 false → `workspace-session-stale`），而**已创建的宿主会话既未绑定也未回收**，留下一个无任何消息的空会话（2026-11-12 飞书机器人「切换工作区/切换模型」故障中用户发现的空会话即此形态）。现在与消息路径（`workspace-session.mjs` 的 `plannedSessionId`）同一模式：宿主支持调用方命名会话（`canChooseSessionId`，标准 Harness 恒为真）时先以计划 id 占位绑定，再带着该 id 创建会话，创建/选模/改绑任一步失败都回滚占位绑定；宿主不支持命名会话时保持旧的创建顺序，行为逐字节不变。同时新建路径的成功文案改为「本聊天此前没有会话：已创建新会话并绑定，上下文从空白开始。……」，明确告知用户模型切换落在了一个全新空会话上，不再让一句「模型已切换」掩盖上下文变空的事实；既有绑定会话的切换文案不变。新增中/英/俄文案与 3 个单测（先绑定后创建、创建失败回滚占位绑定、占位绑定被围栏拒绝时不创建会话）。
  **`/model` on a chat without a bound Session now binds before it creates, closing the orphan blank-Session window under a concurrent workspace switch, and says so in the reply**: when `/model <choice>` (including the assistant-hub model dropdowns) runs in a chat with no bound Session, the previous implementation first created a real Session on the Host and only wrote the IM binding after model selection; if a concurrent workspace switch (`setWorkspace` advancing the generation and clearing bindings) interleaved, the scoped fence rejected the bind (`setSession` returning false → `workspace-session-stale`) and the **already-created Host Session was neither bound nor reclaimed** — an empty Session without any message (exactly the orphan the user found in the 2026-11-12 Feishu "switch workspace / switch model" incident). It now follows the message path's `plannedSessionId` pattern: when the Host accepts caller-chosen ids (`canChooseSessionId`, always true on the standard Harness), the planned id is bound first, the Session is created with that id, and any failure across creation/selection/re-binding rolls the placeholder binding back; hosts without caller-chosen ids keep the old order byte for byte. The created-Session success copy now reads "This chat had no Session yet: a new blank Session was created and bound", so the user is told the switch landed on a brand-new empty Session instead of hiding the context reset behind "model switched"; the copy for switching on an already-bound Session is unchanged. New zh/en/ru copy and three unit tests (bind-before-create, rollback on failed creation, fence-rejected binding never creates a Session).

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.20 → 5.8.21；`npm run build` 重建 `lib/` 入库；新增用例随 `node --test` 定向与全量 `npm test` 通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.20 to 5.8.21; `npm run build` rebuilds the committed `lib/`; the new cases pass in targeted `node --test` runs and the full `npm test` suite, with no e2e.

## [5.8.20] - 2026-11-12

### Fixed / 修复

- **助手中心卡片路由持久化，重启后旧卡可继续切换**：飞书助手中心（菜单卡）的「切换工作区 / 切换模型」此前依赖 Bridge 内存路由表 `#cardKeys`（200 条 LRU），DSH 重启、supervisor 重启或飞书长连接重连都会重建 Bridge 清空路由；配置了访问策略的机器人此时点击旧卡落入 fail-closed 静默分支（`onCardAction` 无路由时直接 return），用户点了毫无反应，必须先发一条消息出新卡才能切换。现在卡片路由随发卡路径 best-effort 写入飞书 per-bot 的 StateStore（`state.json` 新增 `cardRoutes`，白名单字段 + 类型校验 + 插入序最多 200 条，无效条目整条丢弃；`menuContext` 是内存活动对象不持久化，重启后旧卡仍可切换/翻页，仅「新会话」双击防抖等内存态不恢复），容量淘汰同步删除持久化条目；Bridge 构造时（production 在 `createRuntime` 中已 `await state.load()`）从 StateStore 同步水合回 `#cardKeys`。未登记的陌生卡仍维持 fail-closed 静默，安全边界不变；持久化失败只降级回「重启后旧卡失忆」并记 warn，不阻塞发卡。新增 `StateStore` cardRoutes 归一化/cap/落盘/删除用例与「Bridge 重启后旧卡 workspace_pick 仍执行、陌生卡仍静默」的链路用例；未新增任何用户文案。
  **Assistant-center card routes persist across restarts, so old cards keep switching**: the Feishu assistant hub's "switch workspace / switch model" dropdowns relied on the Bridge's in-memory route table `#cardKeys` (a 200-entry LRU); every DSH restart, supervisor restart or Feishu long-connection reconnect rebuilt the Bridge and wiped it, so bots with an access policy hit the fail-closed silent branch in `onCardAction` (no route → silent return) and presses on pre-restart cards did nothing until a new message produced a fresh card. Card routes are now persisted best-effort along the card-send path into the Feishu per-bot StateStore (`state.json` gains `cardRoutes`: whitelist fields, type validation, at most the last 200 entries in insertion order, invalid entries dropped whole; `menuContext` is a live in-memory object and is not persisted, so restored cards keep switching and paging while in-memory-only state such as the new-session double-click guard does not revive). Capacity eviction removes the persisted entry too, and the Bridge hydrates `#cardKeys` synchronously at construction (production already `await`s `state.load()` inside `createRuntime`). Cards the restarted process never sent still fail closed silently — the security boundary is unchanged — and a failed persistence only degrades to the old restart amnesia with a warning, never blocking the card send. New StateStore cardRoutes tests (normalization / cap / persistence / drop) plus an end-to-end unit test that a restarted Bridge still executes `workspace_pick` on an old card while a stranger card stays silent; no user-facing copy was added.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.19 → 5.8.20；`npm run build` 重建 `lib/` 入库；测试以 `node --test` 定向运行后全量 `npm test` 通过，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.19 to 5.8.20; `npm run build` rebuilds the committed `lib/`; targeted `node --test` runs pass and the full `npm test` suite is green, with no e2e.

## [5.8.19] - 2026-11-12

### Added / 新增

- **助手中心「📊 状态」补充「当前 IM 规划状态」**：飞书助手中心的状态卡在原有的连接/工作区/预设/模型/会话数之上，新增一块「IM 规划状态」，回答「这个聊天现在在干什么」——总体判定（**空闲 / 排队中 / 运行中 / 等回答**，优先级：等回答 > 运行中 > 排队中 > 空闲）、排队消息条数（附最早一条排队消息的预览）、正在运行的任务（会话标题优先，其次首条提示词摘要，都没有则显示 Session ID 缩略 + 已运行时长）、等待回答的提问与审批个数、待延迟推送的结果条数，以及其它运行中会话个数（>0 才显示）。取数口径参考参考插件「活跃会话」的分状态呈现：一个总体态 + 每条信号独立一行，卡片里每个信号是独立块而不是一坨文字；数据源全部复用既有事实（`BusyMessageDispatcher.queueSnapshot()` 新增只读观察、`#pendingInteractions`/审批队列、deferred-delivery coordinator 的只读 `pendingFor()`、跨机器人运行中会话 provider），任一信号读不到只少那一行，绝不让状态卡变成失败回执。文本渠道（Telegram/Slack/Discord/Matrix/WhatsApp/iMessage/邮件/QQ/企微/钉钉/微信…）的 `/status` 走同一份 `buildImPlanningStatus()` 归一化与 `imPlanningStatusLines()` 文案，得到等价 fallback；`runStatusCommand({ planning })` 在拿到规划快照时用规划块替换原来那句「运行中任务：有（发送 /stop 可停止）」，不传则输出与之前逐字节一致。新增 `src/channels/shared/im-status.mjs`（归一化/阶段判定/文案）、`test/im-status.test.mjs`（阶段优先级、时长、计数归一化、非法输入降级、队列快照、/status 集成与失败降级），并补飞书状态卡分块用例；中英俄三语词条齐备。
  **The assistant hub's 「📊 状态」 now reports the current IM planning state**: on top of connection/workspace/preset/model/session count, the Feishu status card adds an "IM planning" block that answers "what is this chat doing right now" — the overall phase (**idle / queued / running / waiting for you**, priority: waiting > running > queued > idle), the number of queued messages (with a preview of the earliest one), the task actually running (session title first, then the first prompt summary, else a shortened Session ID, plus its elapsed time), how many questions and approvals wait for the user, how many background results are still to be pushed, and how many other sessions are running (>0 only). The presentation follows the reference plugin's "active sessions" layering: one overall state plus one row per signal, and every signal is its own card block instead of one wall of text. All inputs reuse existing facts (a new read-only `BusyMessageDispatcher.queueSnapshot()`, the pending interaction/approval queues, the deferred-delivery coordinator's read-only `pendingFor()`, the cross-bot running-session provider); a signal that cannot be read only drops its own row and never turns the status card into a failure receipt. Text channels (Telegram/Slack/Discord/Matrix/WhatsApp/iMessage/email/QQ/WeCom/DingTalk/WeChat and the rest) render the same normalized `buildImPlanningStatus()` through `imPlanningStatusLines()` in `/status`, so the fallback is equivalent; `runStatusCommand({ planning })` replaces the old single "running task: yes" line with the planning block when a snapshot is supplied, and omitting it keeps the previous output byte-identical. New `src/channels/shared/im-status.mjs` (normalization / phase judgment / copy) and `test/im-status.test.mjs` (phase priority, durations, count normalization, malformed-input degradation, queue snapshot, `/status` integration and failure degradation) plus Feishu per-block card tests; zh/en/ru copy is complete.

- **助手中心新增给其它插件的加法式扩展点（选项注入 + 点击回调）**：`ctx.dshIm` 新增 `assistantOptionsVersion: 1`、`registerAssistantOptionProvider(provider)`（返回幂等 disposer）与 `listAssistantOptionProviders()`（只返回 `{id, priority, optionKinds}`，绝不暴露 `resolve`/`handle`）。同进程的其它插件可注册 `{ id, resolve, handle, priority? }`：`resolve(context)` 拿到冻结的 `{channel, botId, botName, conversationKey, workspace, sessionId, signal}`，返回选项数组（`{key, label, kind?, description?, style?}`，`kind` 为 `button` 或 `select`）；飞书 `/m` 菜单卡在「补充指令/归档」之后、「状态/帮助」之前渲染一块「🧩 插件选项」——`button` 一行按钮，`select` 合并成一个下拉，点击动作 `assistant_opt:<providerId>:<optionKey>`（下拉回调 `assistant_pick` 展开成同一动作）回到提供者的 `handle(context)`（`context` 额外带 `providerId`/`optionKey`/`actor`），返回 `{text}` 即回话，点击后原地刷新菜单卡。默认值是「**没有任何提供者时菜单卡与 5.8.18 逐字节一致**」（有单测守护）。fail-open 是硬规则：`resolve` 抛错/超时（整卡收集共享 300ms，可配 `assistantOptions.resolveTimeoutMs`）只丢掉该提供者自己的选项；选项字段违规逐条丢弃；单次 `handle` 上限 8s（可配 `assistantOptions.handleTimeoutMs`），失败只回一句「插件选项执行失败」；一次渲染最多 8 条注入选项；重复 id 抛 `assistant-option-provider-exists`（不静默顶替），disposer 幂等且不会误删同 id 的新注册。新增 `src/channels/shared/assistant-options.mjs`（注册表/校验/收集/分派）、飞书卡片与 bridge 接线（`#collectAssistantOptions` / `#handleAssistantOptionPress`）、host `channelConfig` 只把注册表交给飞书渠道（其它渠道 config 形状不变）以及 `test/assistant-options.test.mjs`（无提供者一致、多提供者优先级、抛错/超时隔离、非法选项逐条丢弃、上限、幂等注销、重复 id、宿主服务面与真实 cordis 接线、按钮点击到提供者、提供者消失时的明确回复）。公开契约写进 `docs/被扩展说明.md` 新增第 8 节与「扩展点一览」第 ④ 行。
  **The assistant hub gains an additive extension point for other plugins (option injection + press callback)**: `ctx.dshIm` adds `assistantOptionsVersion: 1`, `registerAssistantOptionProvider(provider)` (returns an idempotent disposer) and `listAssistantOptionProviders()` (public `{id, priority, optionKinds}` only, never `resolve`/`handle`). A plugin in the same process registers `{ id, resolve, handle, priority? }`: `resolve(context)` receives a frozen `{channel, botId, botName, conversationKey, workspace, sessionId, signal}` and returns option items (`{key, label, kind?, description?, style?}`, `kind` being `button` or `select`); the Feishu `/m` menu card renders a "🧩 plugin options" block after supplementary-instruction/archive and before status/help — `button` items become a row of buttons, `select` items merge into one dropdown, and a press (action `assistant_opt:<providerId>:<optionKey>`; the dropdown callback `assistant_pick` expands to the same action) reaches the owning provider's `handle(context)` (with `providerId`/`optionKey`/`actor` added). Returning `{text}` answers in the chat, and the menu card is refreshed in place afterwards. The default is that **with no provider registered the menu card is byte-identical to 5.8.18** (unit-tested). Fail-open is a hard rule: a `resolve` that throws or times out (one 300ms budget for the whole card, overridable via `assistantOptions.resolveTimeoutMs`) loses only that provider's options; malformed items are dropped one by one; one `handle` call is bounded to 8s (overridable via `assistantOptions.handleTimeoutMs`) and a failure answers a single "could not be executed" line; at most 8 injected options render per card; a duplicate id throws `assistant-option-provider-exists` (never silently replaced), and the disposer is idempotent without removing a same-id re-registration. New `src/channels/shared/assistant-options.mjs` (registry/validation/collection/dispatch), Feishu card and bridge wiring (`#collectAssistantOptions` / `#handleAssistantOptionPress`), a host `channelConfig` that hands the registry only to the Feishu channel (other channels keep their config shape) and `test/assistant-options.test.mjs` (no-provider parity, multi-provider priority, throw/timeout isolation, malformed items, the cap, idempotent disposal, duplicate id, the host service surface over real cordis, a button press reaching its provider, and the explicit answer when a provider is gone). The public contract lives in the new section 8 of `docs/被扩展说明.md` plus row ④ of its extension overview.

- **事件通知「机器人本体」兜底**：`notifications[bot].targets` 为空时，解析结果原先恒为空集（`listTargets` 只含「投递设置」里显式新建的目标，私聊用户往往一个都没建），completed/failed/timeout/question/startup 全部静默丢弃。现在投递适配器新增 `notificationFallbackTargets(botId)`（只读该机器人已持久化会话状态，取第一个已绑定的私聊键推导 kind+route，无网络无写入；状态不可读只 warn 并返回空，绝不伪造收件人），投递服务在「显式 targets 为空」或「勾选目标已全部失效」时回落到机器人本体并标记 `implicit: true`；通知器把「无接收者」从 debug 提升为带 `event/workspace/session/recipient/fallback` 字段的 warn，设置页说明与空态文案改成「一个都没有时自动发给机器人本体（第一个私聊会话）」。新增 5 组用例覆盖隐式兜底、显式目标优先、勾选目标被删后的回落、无私聊时不伪造、真实投递与告警字段。
  **"Bot itself" fallback for event notifications**: when `notifications[bot].targets` is empty the resolver used to return an empty set (`listTargets` only holds targets explicitly created under delivery settings, and private-chat users usually have none), so completed/failed/timeout/question/startup notices were silently dropped. The delivery adapter now exposes `notificationFallbackTargets(botId)` (a read-only lookup of the bot's persisted session state that derives kind+route from the first bound private-chat key — no network, no writes; an unreadable state only logs a warning and returns empty, never inventing a recipient), the delivery service falls back to the bot itself and marks the target `implicit: true` when the explicit list is empty or every checked target went stale, and the notifier promotes "no recipients" from debug to a warning carrying `event/workspace/session/recipient/fallback`. The settings page copy now says "when there is none, send to the bot itself (first private chat)". Five new test groups cover the implicit fallback, explicit-target priority, the fallback after a checked target was deleted, no invented recipient without a private chat, and the real delivery plus the warning fields.

- **可操作失败回执改为卡片（重发 / 任务过程 / 查看状态 / 停止）**：MODEL_REPLY_TIMEOUT、HARNESS_RESULT_UNCERTAIN、HARNESS_TIMEOUT、REQUEST_TIMEOUT、NETWORK_ERROR、MODEL_TIMEOUT、MODEL_TRANSPORT、MODEL_SERVICE、MODEL_STREAM 这几类「结果未确认/可能仍在运行」失败，飞书不再只发一段纯文本，而是发一张带四个按钮的卡片：**重发**（走普通入站同一条管线，当前任务仍在跑时自动排队出排队回执，绝不并发第二份；同一次呈现的首按由共享 `ActionCardRegistry` 同步领取，第二次点击得到「该操作已处理」）、**任务过程**（读延迟交付 coordinator 的待推送结果，回答还有几条、监视多久、重试几次）、**查看状态**（复用 `/status` 文案）、**停止**（复用 `runControlCommand('/stop')`，含后台任务回落）。凭据/额度/权限/限流/内容/内部未知等失败保持原纯文本回执；原消息带图片/文件时不出「重发」并在正文说明原因；卡片发不出去时逐字回落到原纯文本。新增 `src/channels/shared/failure-card.mjs` 与 `test/failure-card.test.mjs`、`test/channels/feishu/failure-card.test.mjs`。
  **Actionable failure receipts become cards (resend / task progress / status / stop)**: for MODEL_REPLY_TIMEOUT, HARNESS_RESULT_UNCERTAIN, HARNESS_TIMEOUT, REQUEST_TIMEOUT, NETWORK_ERROR, MODEL_TIMEOUT, MODEL_TRANSPORT, MODEL_SERVICE and MODEL_STREAM — the "result unconfirmed / may still be running" family — Feishu now sends a card with four buttons instead of a bare text line: **resend** (rides the ordinary inbound pipeline, so it queues behind a still-running task and never runs a second copy concurrently; the first press of one presentation is claimed synchronously by the shared `ActionCardRegistry`, and a second press answers "already handled"), **task progress** (reads the deferred-delivery coordinator's pending results to say how many, for how long, how many retries), **view status** (reuses the `/status` copy) and **stop** (reuses `runControlCommand('/stop')` including the background-task fallback). Credential/quota/permission/rate-limit/content/internal failures keep the plain-text receipt; when the original message carried images or files the resend button is omitted with the reason in the body, and a card that cannot be sent falls back verbatim to the text receipt. New `src/channels/shared/failure-card.mjs` plus `test/failure-card.test.mjs` and `test/channels/feishu/failure-card.test.mjs`.

### Changed / 变更

- **助手中心模型下拉与 `/models` 同序同号，`/model <序号>` 切换更宽容**：下拉原先把当前/记忆模型「置顶」到选项第一位，导致下拉第 N 项与 `/models` 第 N 个不是同一个模型；现在选项文本为「<绝对序号>. [✓]组名 - 模型名」，顺序完全取自目录，窗口以当前模型为中心平移（不再置顶重排，`initial_index` 仍命中、序号不会错位），模型列表卡同步抹平成「<序号>. provider/model ✓」，与 `/models`、下拉三处一致。`/model` 的序号解析新增全角数字→ASCII、去前导 `#`、去尾部 `.、,：:` 的归一化（整行复制如「2. provider/model」仍按 id 处理），越界提示改为「当前可用模型共 {count} 个，请按 /models 里的序号重新输入。」；切换确认改由新的 `confirmsSelection(current, selection)` 判定，只要求「我要的那个选择确实生效」，修掉模型省略 `reasoningEffort` 导致成功切换被误报成失败的假失败，真的切错模型仍报失败。新增「/models 打印的每个序号都能被 /model 切到同一个模型」等用例；`flattenCatalogModels(catalog)` 成为唯一扁平列表来源。
  **The assistant hub's model dropdown now shares `/models` ordering and numbering, and `/model <number>` is more forgiving**: the dropdown used to pin the current/remembered model to the first slot, so item N in the dropdown and the Nth model of `/models` were different models; options now read "<absolute number>. [✓] group - model", the order comes straight from the catalog, and the window slides around the current model (no pinning/reordering, so `initial_index` still matches and numbers never shift). The model-list card is flattened to "<number>. provider/model ✓", matching `/models` and the dropdown. `/model` numbering now normalizes full-width digits to ASCII, strips a leading `#` and trailing `.、,：:`, keeps whole-line copies like "2. provider/model" treated as ids, and the out-of-range message becomes "there are currently {count} available models; re-enter a number from /models". The switch confirmation now goes through the new `confirmsSelection(current, selection)`, requiring only that the requested selection actually took effect — fixing the false failure where a model that omits `reasoningEffort` made a successful switch report an error — while a genuinely wrong model still fails. New tests cover "every number printed by /models switches to the same model via /model", and `flattenCatalogModels(catalog)` is now the single flat-list source.

### Packaging / 产物

- `package.json` / `package-lock.json` 版本 5.8.18 → 5.8.19；`lib/index.js`、`lib/client.js` 在构建副本 `/app/cache/...` 内 `npm run build` 后拷回入库；`node scripts/verify-package.mjs` 通过；新增/改动均以 `node --test` 指定文件运行，未引入 e2e。
  `package.json` / `package-lock.json` move from 5.8.18 to 5.8.19; `lib/index.js` and `lib/client.js` are rebuilt in the `/app/cache/...` build copy and copied back; `node scripts/verify-package.mjs` passes; every new or changed test runs through `node --test <file>` with no e2e.

## [5.8.18] - 2026-11-07

### Changed / 变更

- 飞书「助手中心」卡片里直接用「切换模型」/「切换推理等级」下拉切换时，切换成功后**原地刷新助手中心卡片**（当前页直接切换、✓ 落在新的当前项上），不再把这张卡换成「🧠 模型列表」（即「切换模型·更多」）视图。判定依据是卡片路由里是否带模型窗口偏移：`modelOffset === null` = 助手中心菜单卡，`modelOffset` 为数字 = 模型列表卡；只有后者仍走原有的 `#showModelCard` 刷新并沿用窗口（「刷新不跳窗」语义不变）。从菜单下拉末尾的「▼ 更多…」哨兵点击进模型列表卡的路径完全不变。`#handleModelSelect` / `#handleReasoningSelect` 新增 `refreshMenu` 入参，由 `#handleCardAction` 按 `modelOffset` 传入。新增用例覆盖两种卡各自的刷新行为。
  In the Feishu "assistant center" card, switching a model or reasoning effort directly from its dropdown now **refreshes the assistant-center card in place** (the current page switches directly and ✓ lands on the new current item) instead of replacing the card with the "🧠 model list" (the "switch model · more") view. The decision uses the card route's model-window offset: `modelOffset === null` means the assistant-center menu card, a numeric `modelOffset` means the model-list card; only the latter still refreshes through the existing `#showModelCard` and keeps its window (the "refresh without jumping the window" behavior is unchanged). Clicking the trailing "▼ more…" sentinel to open the model-list card is unchanged. `#handleModelSelect` / `#handleReasoningSelect` gain a `refreshMenu` argument, supplied by `#handleCardAction` from `modelOffset`. New unit tests cover the refresh behavior of both card kinds.

### Added / 新增

- **事件通知回投 IM 创建的会话/话题**：`completed` / `failed` / `timeout` 等自动事件通知，对于由 IM 创建、能反查到来源会话的会话，额外把通知投递到创建该会话的那个 IM 独立聊天；飞书带话题维度的来源键（`:managed:` / `:thread:`）会以 `reply_in_thread` 回投到 `/new` 创建的话题内，而不是落在发送 `/new` 的聊天主 feed。`DeliveryService.resolveSessionOriginTarget()` 先按活绑定 `describeConversation()`、再按 `bot-session-registry` 归档来源反查会话键，经适配器 `originTarget()` 还原带 `topic` 的投递目标；编排层把同一聊天的显式工作区通知目标让位（避免主 feed 与话题重复），其它聊天的通知目标照常并列投递。话题维度以 `originTopic` 选项透传到渠道层：飞书 runtime 的主动文本/样式卡/分页卡与桥的通知卡均经 `armOriginTopicAnchor()` 解析可回复根消息（`:managed:` 直接用根消息 id，`:thread:` 按持久登记与内存锚点表解析），以 `message.reply + reply_in_thread: true` 落话题；引用消息被删或回复失败自动回退聊天级 `message.create`（保投递优先于保话题）。无来源、解析失败、外部消费者模式（无桥）或话题锚点解析不出时一律保持既有扇出/聊天级投递，零回归；不新增配置字段、不 bump 存储文档版本、不改 strict target 校验。新增用例覆盖来源解析（活绑定/归档/话题键/无来源）、编排层让位与并列、飞书 runtime 话题回复与降级、桥通知卡 `reply_in_thread`。
  **Event notices return to the IM conversation that created the session**: automatic event notices (`completed` / `failed` / `timeout`, …) for sessions created from IM whose origin conversation can be resolved are additionally delivered into that IM's own conversation; a Feishu origin key carrying a topic dimension (`:managed:` / `:thread:`) is threaded back into the topic created by `/new` via `reply_in_thread`, instead of landing in the chat main feed where `/new` was sent. `DeliveryService.resolveSessionOriginTarget()` reverse-looks-up the conversation key from the live binding (`describeConversation()`) and then the archived origin in `bot-session-registry`, and the adapter's `originTarget()` rebuilds a topic-aware delivery target. The orchestrator suppresses an explicit workspace notification target in the same chat (so the main feed and the topic do not receive duplicates) while targets in other chats are still delivered alongside. The topic dimension travels as an `originTopic` option to the channel layer: Feishu runtime proactive text / styled cards / paginated cards and the bridge's notification cards resolve a replyable root message through `armOriginTopicAnchor()` (`:managed:` uses its embedded root message id; `:thread:` resolves via the durable registration and the in-memory anchor table) and post with `message.reply + reply_in_thread: true`; a recalled root or a failed reply falls back to a chat-level `message.create` (delivery wins over topic placement). No origin, a lookup failure, external-consumer mode (no bridge) or an unresolvable topic anchor all keep the historical fan-out / chat-level delivery with zero regression; no new config fields, no stored-document version bump, no change to strict target validation. New tests cover origin resolution (live binding / archive / topic key / none), orchestrator suppression and parallelism, Feishu runtime topic reply and degradation, and the bridge notification card's `reply_in_thread`.

- **可选模型列表新增提供商「全部」选项**：机器人设置「通用 → 可选模型」每个 Provider 分组展开后，顶部多一行「全部（含以后新增的模型）」复选框。勾选后保存的是 `<provider>/*` 哨兵（沿用普通 `provider/model` 条目形状，读写两侧校验、旧文档读取、RPC 与存储文档版本全部不变），服务端把哨兵按**谓词**展开而不是在保存时展开成当时目录里的具体模型：该提供商以后新增的模型自动出现在所有模型入口（`/models`、`/model`、Web `ModelEditor`、飞书助手中心菜单卡/模型列表卡、QQ/企微/钉钉菜单）并允许被选中，无需回来逐个补勾。展开点是 `modelOptionsAllowed(options, provider, model)`（未配置/空 = 全部；精确命中；或命中该 provider 的哨兵），统一替换 `restrictModelCatalog`、scoped `updateModel` / `rememberedModel` / `createSession` 继承、`assertSelectionAllowed`、Web `updateModel` 等所有 `allowed.includes(...)` 消费点；当前模型被哨兵覆盖时不再误报「当前模型不在可选列表」。UI 上「全部」开启时组内模型行显示已勾选且不可单独改动，取消时把当前目录里的模型全部显式勾选以便继续调整；「只看已选」不再过滤掉只有哨兵的组；组头计数显示全选。中/英/俄新增三条词条；`scripts/verify-package.mjs` 的模板计数不变（模型行与「全部」行复用同一处 checkbox 模板）。新增用例覆盖哨兵校验/谓词、保存后新增模型自动生效、其它提供商仍拒绝、UI 勾选/保存/取消与已配置哨兵回显。
  **Provider "All" option for the allowed-model list**: each provider group in bot settings (General → Allowed models) now shows an extra "All (including models added later)" checkbox at the top when expanded. Checking it saves a `<provider>/*` sentinel (it reuses the ordinary `provider/model` id shape, so read/write validation, old-document reads, the RPC surface and the stored-document version are all unchanged). The server expands the sentinel as a **predicate** rather than materializing the catalog at save time: models added to that provider later automatically appear in every model entry (`/models`, `/model`, the Web `ModelEditor`, the Feishu assistant-center menu/model cards, QQ/WeCom/DingTalk menus) and can be selected, with no need to come back and check them one by one. The expansion point is `modelOptionsAllowed(options, provider, model)` (unconfigured/empty = all; exact match; or the provider sentinel), which uniformly replaces every `allowed.includes(...)` consumption site — `restrictModelCatalog`, scoped `updateModel` / `rememberedModel` / `createSession` inheritance, `assertSelectionAllowed`, the Web `updateModel`; a current model covered by the sentinel no longer produces a false "current model is not in the allowed list" warning. In the UI, with "All" on the group's model rows appear checked and cannot be changed individually, and turning it off explicitly checks every current model so the user can keep adjusting; "selected only" no longer drops a group that only holds the sentinel, and the header count shows a full selection. Three new zh/en/ru locale entries are added; `scripts/verify-package.mjs` template counts stay unchanged (model rows and the "All" row share one checkbox template). New tests cover sentinel validation / predicate, models added after save taking effect automatically, other providers still rejected, and the UI checked/saved/unchecked flow plus rendering a saved sentinel.

## [5.8.17] - 2026-11-07

### Added / 新增

- 自动事件通知新增「发送前扩展」：同一 Host 进程内的其它插件可经 `ctx.dshIm.registerNotificationProvider()` 注册通知提供者，在 dsh-im 把一条自动通知（`completed` / `failed` / `timeout` / `startup` / `shutdown` / `crash`）真正发出去之前**新增要追加的通知、改写正文或结构化内容、或取消本次发送**。提供者描述符为 `{ id, resolve, events?, workspaces?, priority? }`：`id` 全进程唯一（重复注册抛 `notification-provider-exists`，不静默顶替）；`events` 缺省即全部六事件；`workspaces` 是绝对路径前缀（也接受 `ssh://host/path` 远端前缀，宿主级通知的 `workspace` 为 `null`，带 `workspaces` 的提供者不会命中）；`priority` 缺省 `100`、小者先执行、同值按注册顺序；描述符不合法在注册期直接 `TypeError`。`resolve(context)` 拿到每次新建的冻结上下文（`event` / `notificationId` / `sessionId` / `workspace` / `workspaceLabel` / `title` / `severity` / `text` / `notice` / `channels`，**不含** `botId` / `targetId` / 凭据），返回 `null` 表示没意见，或返回 Decision：`{ cancel: true }` 或 `{ send: false }` 取消整次扇出（后续提供者不再执行、不写入去重键、不消耗限流令牌、不再收集按钮）；`text` 改写投递正文（同时成为按钮提供者看到的 `context.text`，上限 100000 字符）；`notice` 改写结构化通知内容；`add` 追加通知（每条 `{ text, notice? }`，在主通知之后按同一批已准入目标 best-effort 补发，不带按钮、不再过一次限流，单次通知跨提供者累计最多 3 条，超出丢弃并记 debug）。提供者按 `priority` 串行执行，后序能看到前序的改写；整条链共享 400ms 预算，可用插件配置 `notificationProviders.resolveTimeoutMs` 覆盖，每个提供者只拿到「剩余预算」。**fail-open 是硬规则**：提供者抛错、超时或返回非法 Decision 都只影响它自己（记一条日志，非法 Decision 另带字段级原因），原通知（或已被前序改写的版本）照常发出；没有任何匹配的提供者时管线立即返回、不产生日志与额外延迟。`ctx.dshIm` 服务面按加法式演进新增 `notificationVersion: 1`、`registerNotificationProvider(provider)`（返回幂等 disposer，且不会误删同 id 的新注册）与 `listNotificationProviders()`（只返回 `{id, events, workspaces, priority}` 元数据，绝不暴露 `resolve`），`contractVersion` 不变；没有任何提供者注册时通知链路与 5.8.16 逐字节一致（有单测守护）。**无新 HTTP 接口**（注册只对进程内插件开放，外部进程无法注入通知），无新依赖，不 bump 存储文档版本；`question` 交互提问卡与 `ctx.dshIm.send` / `sendChecked` 主动投递不在范围内。契约、字段表、示例与排障见 `docs/被扩展说明.md`（随包发布，已登记到 `package.json` 的 `files`）。新增 `test/notification-providers.test.mjs` 与 `test/notification-injection.test.mjs` 覆盖注册/过滤/排序、改写/取消/追加、fail-open、宿主事件透传与真实 cordis 服务面接线。
  Automatic event notifications gain a "pre-send extension": other plugins in the same Host process can register a notification provider through `ctx.dshIm.registerNotificationProvider()` and, before dsh-im actually fans out an automatic notification (`completed` / `failed` / `timeout` / `startup` / `shutdown` / `crash`), **append extra notices to it, rewrite its body or structured content, or cancel the send**. A provider descriptor is `{ id, resolve, events?, workspaces?, priority? }`: `id` is unique process-wide (a duplicate registration throws `notification-provider-exists` instead of silently replacing the owner); `events` defaults to all six events; `workspaces` holds absolute path prefixes (an `ssh://host/path` remote prefix is accepted too, and because host-level notices carry `workspace: null`, a provider with `workspaces` never matches them); `priority` defaults to `100`, smaller runs first, ties keep registration order; an invalid descriptor is rejected with a `TypeError` at registration time. `resolve(context)` receives a freshly built frozen context (`event` / `notificationId` / `sessionId` / `workspace` / `workspaceLabel` / `title` / `severity` / `text` / `notice` / `channels`, with **no** `botId` / `targetId` / credentials) and returns `null` for "no opinion" or a Decision: `{ cancel: true }` or `{ send: false }` cancels the whole fan-out (later providers never run, no dedup key is written, no rate-guard token is spent, buttons are never collected); `text` rewrites the delivered body (it also becomes the `context.text` button providers see, capped at 100000 characters); `notice` rewrites the structured notification content; `add` appends notices (`{ text, notice? }` each, sent after the main one to the same admitted target batch, best-effort, without buttons and without a second rate-guard pass, at most 3 per notification across all providers with the excess dropped and debug-logged). Providers run serially in `priority` order so a later one sees the earlier rewrites, and the chain shares one 400ms budget that the plugin config `notificationProviders.resolveTimeoutMs` can override — each provider only gets the remaining budget. **Fail-open is a hard rule**: a provider that throws, times out or returns an invalid Decision only affects itself (one log line, plus a field-level reason for invalid Decisions) and the notification (or the already-rewritten version) still goes out; with no matching provider the pipeline returns immediately with no log line and no extra latency. The `ctx.dshIm` service evolves additively with `notificationVersion: 1`, `registerNotificationProvider(provider)` (an idempotent disposer that cannot remove a same-id re-registration) and `listNotificationProviders()` (public `{id, events, workspaces, priority}` metadata only, never `resolve`), while `contractVersion` stays unchanged; with no provider registered the notification path is byte-for-byte identical to 5.8.16 (guarded by unit tests). **No new HTTP endpoint** (registration is open only to in-process plugins, so an external process cannot inject notifications), no new dependency, no stored-document version bump; the `question` interactive card and `ctx.dshIm.send` / `sendChecked` proactive delivery stay out of scope. The contract, field tables, examples and troubleshooting live in `docs/被扩展说明.md` (shipped with the package and registered in `package.json`'s `files`). New `test/notification-providers.test.mjs` and `test/notification-injection.test.mjs` cover registration/filtering/ordering, rewriting/cancelling/appending, fail-open, host-event passthrough and the real cordis service wiring.

## [5.8.16] - 2026-11-07

### Changed / 变更

- 机器人工作区恢复「默认 IM 目录 + 未绑定即锁定」的门禁口径：默认工作区回归 `$DSH_HOME/im`（`$DSH_HOME/im` 即 `~/.dsh/im`，渠道配置显式给出 `workspace` 时以配置为准），此前个别机器人被误漂移到别的目录（如开发仓库）导致新建会话跟着跑偏。新口径分三层：其一，**未绑定通知工作区的机器人固定使用默认 IM 工作区**——与 5.8.8 起助手中心工作区入口门控同一判据（`hasNotificationBinding`），这类机器人的 `/workspace`、`/conv`、`/wsnew` 文本命令与管理页 `bot.workspace.set` 一并拒绝（错误码 `workspace-locked-ungrouped`，文案复用「当前机器人未绑定工作区，暂不能切换。」），显式指回默认目录仍允许；其二，**渠道启动自愈归位**：`BotWorkspaceStore.constrainBotWorkspace` 在渠道启动时把「无绑定但记录漂移到其他目录」的机器人拉回默认 IM 工作区并清空旧工作区的会话绑定（防止重启后旧绑定把新回合带回旧目录），逐台容错、单台失败只记日志不阻断渠道启动，管理页工作区编辑器随状态新增的 `workspaceSwitchAllowed` 同步锁定并提示「未绑定通知工作区，固定使用默认 IM 工作区。」；其三，**新增机器人默认落位**：`ensure` 仍以默认工作区（未配置即 `$DSH_HOME/im`）作为新机器人的初始工作区。切换入口继续按机器人互相隔离（`setWorkspace` 按机器人串行、代际推进只影响该机器人）。新增 `test/workspace-lock.test.mjs` 6 条用例覆盖锁定/解锁往返、会话级覆盖门禁、启动归位与清会话、状态字段暴露、命令文案映射与批量归位容错；既有工作区/会话绑定用例的夹具按新门禁补惰性通知绑定（`test/workspace.test.mjs` 等 12 个文件）。注意：升级重启后，无通知绑定且工作区漂移的机器人会被自动归位一次，其旧工作区的会话绑定会被清空（新消息在新目录开新会话）；需要保留原目录的机器人请在「事件通知 → 绑定工作区」给该机器人配置绑定后再切换。
  Bot workspaces return to a "default IM directory + lock unless bound" discipline: the default workspace is `$DSH_HOME/im` again (`~/.dsh/im`; an explicit channel-level `workspace` configuration still wins), after some bots had drifted into other directories (such as a development repository) and dragged newly created sessions along. The new discipline has three layers. First, **a bot without a notification workspace binding is locked to the default IM workspace** — the same predicate as the assistant-center workspace gating introduced in 5.8.8 (`hasNotificationBinding`); for such bots the `/workspace`, `/conv` and `/wsnew` text commands and the admin page `bot.workspace.set` are all refused (error code `workspace-locked-ungrouped`, reusing the existing copy "当前机器人未绑定工作区，暂不能切换。"), while explicitly targeting the default directory stays allowed. Second, **startup self-healing**: `BotWorkspaceStore.constrainBotWorkspace` moves a bot that has no binding but a drifted record back to the default IM workspace at channel startup and clears the session bindings of the old workspace (so a restart cannot drag new turns back into the old directory through stale bindings); failures are isolated per bot and only logged, never blocking the channel. The admin-page workspace editor now locks via the new `workspaceSwitchAllowed` status field with the hint "未绑定通知工作区，固定使用默认 IM 工作区。". Third, **new bots keep landing in the default**: `ensure` still seeds a new bot's workspace with the configured default (unconfigured = `$DSH_HOME/im`). Switching remains per-bot isolated (`setWorkspace` serializes per bot and generation bumps affect only that bot). A new `test/workspace-lock.test.mjs` adds 6 cases covering lock/unlock round trips, conversation-override gating, startup constraint with session clearing, the status field, the command copy mapping, and batch-constraint failure tolerance; existing workspace/session fixtures gain inert notification bindings to satisfy the new gate (`test/workspace.test.mjs` and 11 more files). Note: after upgrading and restarting, a bot with no notification binding and a drifted workspace is re-homed once automatically and its old-workspace session bindings are cleared (the next message starts a fresh session in the default directory); to keep a bot in another directory, configure a binding for it under "事件通知 → 绑定工作区" first and then switch.

## [5.8.15] - 2026-11-06

### Changed / 变更

- 机器人设置「通用」页签的「可选模型」区块按反馈重建 UI：每个 Provider 变成一张分组卡片，组头左侧是**提供商级开关**（`role="switch"`，勾选 = 该提供商全部模型放行、取消 = 全部移除；组内只选了部分时原生 checkbox 置 `indeterminate` 呈「部分选中」，此时点开关补齐全部、全选后再点清空）。视觉层级拉开：提供商名 14px/620、`已选 n/m` 计数徽标 11px 三态配色（全选/部分/未选）、模型名 13px、模型说明 11px 单行省略，模型行比组头更紧凑；原来「组级全选」复选框由提供商开关取代。模型很多时不再拉成长列表：Provider 组**默认收起**，首屏只渲染组头与计数，点组头才渲染该组模型，单组首屏最多 40 行、其余用「显示更多（还有 N 个）」分页；工具栏新增「搜索模型或提供商」（命中提供商名展示整组、只命中模型时只展示命中项，搜索时平铺且自动展开）与「只看已选」（只保留已选模型，便于复核），以及「展开全部/收起全部」（尊重当前筛选结果）。搜索或「只看已选」变化时重置分页。保存时提交顺序固定为「目录顺序 + 目录里不存在的已存 id 追加在末尾」，与「数组顺序即展示顺序」的约定一致；服务端过滤、RPC、默认模型并入等行为不变。新增/删除词条：新增「搜索模型或提供商、只看已选、查看全部、展开全部、收起全部、允许 {name} 的全部模型、展开 {name} 的模型、收起 {name} 的模型、已选 {selected}/{total} 个模型、没有匹配的模型、显示更多（还有 {rest} 个）」中英俄三语，删除随旧组级复选框退场的「全选{name}下的模型」。`scripts/verify-package.mjs` 白名单同步登记新模板（`model-options-settings.js` 仍为 2 个 checkbox 模板、新增 1 个 switch 模板，client 产物 switch 期望 3 → 4、checkbox 保持 11）；新增 `test/model-options-settings.test.mjs` 10 条用例覆盖收起计数、提供商开关补齐/清空、保存顺序与未知 id、默认模型并入提示、搜索与只看已选、展开收起、分页与保存按钮门禁、英文渲染。（方案见 `docs/方案/机器人可选模型列表方案.md`）
  The "allowed models" block on the bot settings General tab is rebuilt from user feedback: every provider becomes a grouped card whose header leads with a **provider-level switch** (`role="switch"`; checked = every model of that provider is allowed, unchecked = all of them are removed; when only some models are checked the native checkbox goes `indeterminate` to show a partial state, clicking it then completes the group and clicking again clears it). The visual hierarchy is explicit: provider name 14px/620, an 11px `checked n/m` count badge with all/partial/none tones, model name 13px, model description 11px in one truncated line, and model rows are tighter than group headers; the old per-group "select all" checkbox is replaced by the provider switch. Large catalogs no longer produce an endless list: provider groups **start collapsed**, so the first paint renders only headers and counts, a group's models render only after the header is opened, each expanded group renders at most 40 rows up front and pages the rest behind "show more (N remaining)". The toolbar gains "search models or providers" (a provider-name hit shows the whole group, a model-only hit shows just the matching models, search unfolds and flattens results) and "selected only" (keep just the checked models, handy for reviewing a configuration), plus "expand all / collapse all" that respects the current filter; changing the search or the selected-only filter resets paging. Saving submits a stable order — catalog order, with stored ids missing from the catalog appended at the end — matching the "array order is display order" contract; server-side filtering, the RPC surface, default-model merging and every other behavior are unchanged. Locale entries: the new strings (search models or providers, selected only, show all, expand all, collapse all, allow every model from {name}, show/hide {name} models, {selected}/{total} models selected, no matching models, show more ({rest} remaining)) are added in zh/en/ru, and the retired "select all models under {name}" entry is removed. `scripts/verify-package.mjs` registers the new template (still 2 checkbox templates in `model-options-settings.js`, plus 1 new switch template; the client-bundle expectation moves from 3 to 4 switches while checkboxes stay at 11). A new `test/model-options-settings.test.mjs` adds 10 cases covering collapsed counts, provider-switch completion/clearing, save order and unknown ids, the default-model merge warning, search and selected-only, expand/collapse, paging, the save-button gate, and the English rendering. (See `docs/方案/机器人可选模型列表方案.md`)

## [5.8.14] - 2026-11-06

### Added / 新增

- 事件通知「会话超时」支持多阈值与「0 = 不通知」：`timeoutNotice` 从单值 `{ main, sub }`（number）改为每侧一组阈值 `{ main: number[], sub: number[] }`——每侧最多 16 条、条目为 0–10080 的整数，`0` 表示不通知并在归一化时丢弃，数组去重升序；字段缺失仍读回默认 `[40]`，空数组（含只填 0）表示该类型关闭；旧 number 形状（线上存量 `{"main":40,"sub":40}`）兼容读取为 `{ main: [40], sub: [40] }`，新写入一律数组。生效阈值从「最小单值」改为「勾选 timeout 且绑定命中工作区的机器人该侧阈值的升序去重并集」（`deliveryService.timeoutNoticeThresholdsFor` 取代 `timeoutNoticeMinutesFor`，无命中返回空数组、不安排计时器）。notifier 对并集里每个阈值各安排一个 unref 一次性计时器，到点各发一条「⏰[超时] 会话运行超时」（正文的 N 为触发那条阈值），去重键追加阈值后缀（如 `sessionId:turn:timeout:40`），completed/failed/question 的既有键不变；turn/end、close 清该会话全部计时器，提问挂起清全部、同回合新消息按当前阈值集重新安排全部。RPC 校验接受 number 或 number 数组（兼容缓存了旧管理页的客户端），条目整数 0–10080、长度 ≤16。管理页「超时时长」两个输入改为单行多值文本（逗号/中文逗号/顿号/空格分隔，placeholder 40）：留空或填 0 = 不通知（提交空数组），多个阈值如 `40,120,240`，非法或超过 16 条就地报错不提交，回显数组为 `"40,120,240"`、空数组回显空串；阈值继续随每份 `notification.set` 文档提交以防被其他保存重置。中/英/俄管理页词条同步更新。（方案见 `docs/方案/事件通知会话超时通知方案.md`）
  Session-timeout event notifications now support several thresholds plus "0 = do not notify": `timeoutNotice` moves from the single-value `{ main, sub }` (number) shape to one threshold list per audience, `{ main: number[], sub: number[] }` — at most 16 entries per audience, each entry a whole number from 0 to 10080, where `0` means "do not notify" and is dropped during normalization, and the array is deduplicated and sorted ascending; a missing field still reads back as the default `[40]`, an empty array (including "only 0" input) disables that audience, and the old number shape (the live `{"main":40,"sub":40}`) reads back as `{ main: [40], sub: [40] }` while every new write is an array. The effective thresholds change from "the smallest single value" to "the ascending, deduplicated union of that audience's thresholds across the bots that checked `timeout` with a binding matching the workspace" (`deliveryService.timeoutNoticeThresholdsFor` replaces `timeoutNoticeMinutesFor`; no match returns an empty array and no timer is armed). The notifier arms one unref'd one-shot timer per threshold in that union and sends one "⏰[超时] 会话运行超时" notice per threshold when it fires (the N in the body is the threshold that fired); the dedup key gains a threshold suffix (e.g. `sessionId:turn:timeout:40`) while the existing completed/failed/question keys are untouched; turn/end and close clear every timer of that session, a pending question clears all of them and a same-turn new message re-arms the whole current threshold set. RPC validation accepts a number or an array of numbers (tolerating clients still caching the old admin page), entries whole numbers from 0 to 10080, at most 16 long. The admin page's two "timeout threshold" inputs become single-line multi-value text (comma, Chinese comma, enumeration comma or whitespace separated, placeholder 40): empty or 0 means "do not notify" (an empty array is submitted), several thresholds look like `40,120,240`, invalid input or more than 16 entries errors in place without submitting, an array echoes as `"40,120,240"` and an empty array as an empty string; the thresholds still ride along in every `notification.set` document so unrelated saves cannot reset them. zh/en/ru admin-page copy updated in step. (See `docs/方案/事件通知会话超时通知方案.md`)

## [5.8.13] - 2026-11-05

### Added / 新增

- 事件通知「交互提问」（`question`）的提问卡补齐两类与完成通知同口径的信息：工作区与该会话第一条用户提示词。呈现链路上由 `workspace-notifier.presentQuestion()` 在向工作区通知目标投递前给 interaction 挂只读上下文 `questionNotice { workspaceLabel, firstPrompt }`——工作区与 completed 用同一个 `workspaceLabel(workspace, entries)`（「标题（路径）」）；首条提示词取 notifier 既有 `firstPrompts` 记忆里该会话的第一条用户提示词，新会话场景即当前这条，多轮会话是开场那条而不是当前这条，宿主重启后记忆为空、与 completed 一样回落「—」；取值全程纯内存读值，任何一步取不到都不影响提问构建与投递。展示经共享助手 `harness-question.questionNoticeFieldsText()` 统一口径：`工作区：…`、`首条提示词：…` 两行，纯常量不过 `t()`（与 completed/failed/timeout 字段行同策略，不新增双语词条）。三种提问形态都带上字段块：飞书交互提问卡（`questionCard` 置顶字段块+分隔线，卡被回答后的已答回执卡与图片打断收尾卡原样保留字段块）、飞书文本兜底路径，以及 delivery-service 纯文本兜底 `questionNoticeText()`（非飞书卡渠道的提问通知形态，字段块前置为「字段块+空行+问题正文」）。来源聊天回投、会话同步私聊、回合内提问等其余呈现路径的 interaction 不带 `questionNotice`，渲染逐字不变；additive 改动，不 bump 存储文档版本，无新增配置字段与 RPC 白名单键，不触碰事件通知卡 24KB 分页预算链路。
  The `question` event-notification card now carries the two pieces of information the completed card already shows, in the same style: the workspace and the session's first user prompt. On the presentation path, `workspace-notifier.presentQuestion()` attaches a read-only `questionNotice { workspaceLabel, firstPrompt }` context to the interaction before delivering to the workspace notification targets — the workspace goes through the same `workspaceLabel(workspace, entries)` the completed notice uses ("title (path)"); the first prompt comes from the notifier's existing `firstPrompts` memory and is the FIRST user prompt of that session — the current one for a brand-new session, the opening one (not the current prompt) in a multi-turn session — and after a host restart the memory is empty, falling back to "—" exactly like completed; every step is a pure in-memory read, and no miss can fail the question build or delivery. The display goes through one shared helper, `harness-question.questionNoticeFieldsText()`: the two lines `工作区：…` and `首条提示词：…` as plain constants without `t()` (the same policy as the completed/failed/timeout field lines, no new locale entries). All three question shapes carry the block: the Feishu interactive question card (`questionCard` leads with the field block plus a divider, and the answered replacement card and the image-interrupt wrap-up card keep it), the Feishu plain-text fallback path, and the delivery-service flat-text fallback `questionNoticeText()` (the question-notification shape on channels without Feishu cards, where the block precedes the question body separated by a blank line). The other presentation paths — origin-chat returns, session-sync DMs, in-turn questions — carry no `questionNotice` on their interactions and render byte for byte as before; the change is purely additive: no document-version bump, no new config fields or RPC whitelist keys, and the 24KB notice-card pagination budget path is untouched.

### Fixed / 修复

- 恢复样式卡被飞书业务码拒绝时的裸 markdown 卡降级契约：样式卡被飞书拒绝（HTTP 报错、业务 code 非 0 或抛错）时本应 warn 一条「styled notice card rejected, retrying a plain markdown card」后降级用历史裸 markdown 卡重试一次、保证通知不丢（ae043d28 引入的原契约）。2d7652b6（事件通知截断分页）重构 `#sendProactiveMarkdown` 时丢掉了 code 非 0 的降级分支且未声明，17ab55ac 合并解决冲突时又把业务 code 非 0 检查挪到了 try 之外——此后 HTTP 不报错、code 非 0 的拒绝直接在 try 外以 target-rejected 抛出，既无降级警告也不重试裸卡，整条事件通知丢失（5.8.9–5.8.11 线上中招，用例 `a rejected styled card falls back to one bare markdown card and warns` 失败）。修法只动一处：把业务 code 非 0 检查放回 try 内，`styledResponse` 拿到后 code 存在且非 0 即构造 `target-rejected` 错误（message 带 `styledResponse.msg || code`）原地抛出，与请求抛错同路落入既有 catch（catch 语义不变：aborted 上抛；其余 warn 后落到下方裸卡降级发送），函数签名、裸卡路径、文件发送路径与其它分支零变化。
  Restores the bare-markdown-card fallback contract for styled cards rejected by a Feishu business code: when a styled card is rejected by Feishu (an HTTP error, a non-zero business code, or a thrown error), the runtime is supposed to log one "styled notice card rejected, retrying a plain markdown card" warning and retry once with the historical bare markdown card so the notice is never lost (the original contract introduced in ae043d28). Commit 2d7652b6 (notification truncation/paging) rewrote `#sendProactiveMarkdown` and dropped the non-zero-code fallback branch without declaring it, and commit 17ab55ac moved the business-code check outside the try while resolving a merge conflict — from then on a rejection that surfaced as a non-zero code without an HTTP error was thrown as target-rejected outside the try: no fallback warning, no bare-card retry, the whole event notification lost (5.8.9–5.8.11 shipped with the regression; the `a rejected styled card falls back to one bare markdown card and warns` test failed). The fix changes exactly one place: the non-zero business-code check goes back inside the try — once `styledResponse` arrives, a present non-zero code constructs a target-rejected error (message carries `styledResponse.msg || code`) thrown in place, joining request errors on the same path into the existing catch (catch semantics unchanged: aborted rethrows; otherwise the runtime warns and falls through to the bare-card fallback send below). Function signatures, the bare-card path, the file-send path and every other branch are untouched.
- verify-package 打包自检脚本补登记机器人可选模型列表（`model-options-settings.js`，cdcdfceb 引入）的两个 checkbox 模板并更新产物总数期望：cdcdfceb 给 client 侧新增两个 `type: "checkbox"` 模板但未登记到校验白名单，`otherClientSources` 正则命中未知 checkbox 直接报错「checkable inputs must be limited to …」，且 client 产物 checkbox 总数期望仍为 9（实际 11），全量测试唯一红灯就是这一步。修法照既有模式：新增 `modelOptionsSettingsSource` 读取源码并加入 `otherClientSources` 剥离链，补 `(modelOptionsSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2` 与 `role: "switch"` 禁用两条守卫，产物 checkbox 总数期望 9 → 11，编号注释同步补一句 model options settings 说明；其余期望与脚本逻辑零变化（脚本自身不参与打包构建，无 lib 产物影响）。
  The verify-package self-check script now registers the two checkbox templates of the bot selectable-model list (`model-options-settings.js`, introduced by cdcdfceb) and updates the artifact total expectation: cdcdfceb added two `type: "checkbox"` templates on the client side without registering them in the whitelist, so the `otherClientSources` regex matched an unknown checkbox and threw "checkable inputs must be limited to …", while the client-bundle checkbox total expectation still said 9 (actual 11) — that step was the only red light in the full test run. The fix follows the existing pattern: a new `modelOptionsSettingsSource` read joins the `otherClientSources` strip chain, two guards are added (`(modelOptionsSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2` and the `role: "switch"` ban), the bundle checkbox total moves 9 → 11, and the numbering comment gains a model-options line; every other expectation and the script logic are untouched (the script itself takes no part in bundling, so there is no lib artifact impact).

## [5.8.12] - 2026-11-05

### Added / 新增

- 事件通知新增「会话超时」（`timeout`）事件：回合开始时按生效时长安排一次性内存计时器（unref），到点回合仍未结束就发一条「⏰[超时] 会话运行超时」（severity info），每回合至多一条；接收者 = 勾选 `timeout` 且工作区绑定命中该会话 cwd 的机器人（复用 `notify()` 的去重与 rate guard），按钮为「状态 + 打开会话」，字段块与 completed 同款式、子会话（`header.origin === 'subagent'`）在字段块最前多一行「类型：子会话」且只发超时通知（completed/failed 的子会话排除逻辑原样保留）。阈值默认 40 分钟，主/子会话分开配置：通知配置新增纯增量顶层字段 `timeoutNotice: { main, sub }`（整数分钟，1–10080，缺字段读回 40/40，非法值被 normalize 拒绝）与 `events.timeout` 勾选（缺键读回 false，一个计时器都不安排），两者都不 bump 文档版本；生效时长 = 绑定命中且勾选了该事件的机器人里对应阈值的最小值（`deliveryService.timeoutNoticeMinutesFor`，无命中返回 null 不安排）。提问挂起顺延：`presentQuestion` 被调用即清计时器并标记挂起，同回合再收到 `user/message`（append）按当前时长重新安排——等用户回答几小时不会被误报。计时器只活在进程内存：宿主重启即消失且无补发路径。管理页事件通知 tab 新增「会话超时」勾选与「主/子会话超时分钟」两个数字输入（空=默认 40，非法就地报错），阈值随每份 `notification.set` 文档提交以免被其他保存重置；RPC 校验同步放行新字段，并顺带补齐此前遗漏的 `shutdown`/`crash` 事件键白名单（此前事件通知 tab 的任何保存都会被 RPC 整单拒绝）。中/英/俄管理页词条同步登记。（方案见 `docs/方案/事件通知会话超时通知方案.md`）
  Event notifications gain a "session timeout" (`timeout`) event: at turn start the notifier arms a one-shot in-memory timer (unref'd) for the effective threshold and sends a "⏰[超时] 会话运行超时" notice (severity info) when the turn is still running when it fires, at most one per turn; recipients are the bots that checked `timeout` with a workspace binding matching the session cwd (reusing `notify()`'s dedup and rate guard), the buttons are "status + open session", and the field block matches the completed style, with subagent sessions (`header.origin === 'subagent'`) leading it with a "类型：子会话" line and receiving timeout notices only (the existing subagent exclusion for completed/failed is untouched). The threshold defaults to 40 minutes and is configured separately for primary and subagent sessions: the notification config gains two purely additive fields — the `events.timeout` checkbox (absent reads back false, so no timer is armed at all) and a top-level `timeoutNotice: { main, sub }` (whole minutes, 1–10080, absent reads back 40/40, invalid values rejected by normalize) — neither bumps the document version; the effective duration is the smallest matching value among the bound bots that opted in (`deliveryService.timeoutNoticeMinutesFor`, null when nobody listens, which means no timer). Questions defer the clock: `presentQuestion` clears the timer and marks the session question-pending, and the next in-turn `user/message` (append) re-arms at the current threshold, so hours spent waiting for an answer never misreport as timeouts. Timers live only in process memory: a host restart loses them and has no stale-notice path. The admin events tab gains the "会话超时" checkbox plus two number inputs for primary/subagent minutes (empty = default 40, invalid input errors in place), and the threshold rides along in every `notification.set` document so unrelated saves cannot reset it; the RPC validation accepts the new fields and also backfills the previously missing `shutdown`/`crash` event keys in its whitelist (every save from the events tab used to be rejected wholesale). zh/en/ru admin-page copy registered. (See `docs/方案/事件通知会话超时通知方案.md`)

### Fixed / 修复

- 修复异常结束类事件通知从不投递的回归：2d7652b6（事件通知截断分页）删除了 `MAX_SUMMARY_LENGTH` 常量，但 `workspace-notifier.mjs` 的 `failureNotice()` 留了一处对它的引用，每次调用都在进投递队列前抛 `ReferenceError`、被入队 catch 吞掉——error/blocked/max-tokens/interrupted/aborted 全部 failed 族通知自该提交起一条都没有投出去过（5.8.11 线上已中招）。修法遵循同一提交自己声明的策略「通知正文不再为装得下而截断，只留 100k 防失控上限」：错误详情改走与 completed 正文同款的 `ceiling()` 防失控上限（空值回落「—」，`detail === '—'` 的缺省判断与横幅首行 160 字符截断原样保留），completed 正文路径零变化。
  Fixes the regression that made every abnormal-exit event notification silently vanish: commit 2d7652b6 (notification truncation/paging) deleted the `MAX_SUMMARY_LENGTH` constant but left one reference to it in `failureNotice()` of `workspace-notifier.mjs`, so every call threw a `ReferenceError` before reaching the delivery queue and was swallowed by the enqueue catch — none of the failed-family notices (error/blocked/max-tokens/interrupted/aborted) has been delivered since that commit (5.8.11 shipped with the bug). The fix follows the same commit's own declared policy ("notice bodies are no longer truncated to fit; only the 100k runaway ceiling remains"): the error detail now goes through the same `ceiling()` runaway guard the completed body uses (empty values fall back to "—"; the `detail === '—'` omission check and the banner's first-line 160-character clip are untouched), and the completed-body path is unchanged.

## [5.8.11] - 2026-11-05

### Fixed / 修复

- 助手中心「切换预设」选项显示名跟随 dsh 界面：此前飞书菜单卡预设下拉、预设卡与 `/status` 预设行显示的都是英文 id（`standard` / `ptc` / `minimal` / `cordis`）。实证结论：harness `agentPresets` 服务（dsh-agent-preset-registry）的 `list()` 只发布 `{ id, order }`——线上组合树 4 个出厂预设行全部没有 `name` 字段，名字从来不在服务端数据里；dsh 网页端的中文名来自客户端本地化表（dsh-client-ui-agent-preset 的 `presetDisplayText`/`BUILT_IN_PRESET_KEYS`，zh 文案「标准模式 / PTC 模式 / 极简模式 / 创造模式」）。dsh-im 现在在 `agent-preset.mjs` 的 `catalogItem` 兜底层镜像同一解析：id 为四个内置值且 name/label 都缺失时经 `t()` 取 dsh 同款显示名（中文键与 dsh zh 表逐字节一致，英文键值取自 dsh en 表，俄文为自备翻译，coverage 测试强制登记）；声明了 name/label 的条目与 broken 剔除逻辑不变，id、排序、切换行为零变化。未硬编码自造名字。（方案见 `docs/方案/助手中心预设显示名跟随方案.md`）
  The assistant center's "switch preset" options now follow the dsh UI display names: the Feishu menu preset dropdown, preset card and `/status` preset line previously showed bare English ids (`standard` / `ptc` / `minimal` / `cordis`). Empirical finding: the harness `agentPresets` service (dsh-agent-preset-registry) publishes only `{ id, order }` — all four shipped preset rows in the live composition carry no `name` field, so the display copy never existed on the server side; the dsh web UI's Chinese names come from its client locale table (dsh-client-ui-agent-preset's `presetDisplayText`/`BUILT_IN_PRESET_KEYS`, zh copy "标准模式 / PTC 模式 / 极简模式 / 创造模式"). dsh-im now mirrors the same resolution in `agent-preset.mjs`'s `catalogItem` fallback tier: when the id is one of the four built-ins and neither name nor label is present, the label resolves through `t()` to the same display names dsh shows (the zh keys are byte-identical to dsh's zh table, the en values come from dsh's en table, ru carries a self-provided translation, enforced by the coverage test); entries declaring name/label and the broken-entry skip are unchanged, and ids, ordering and switching behavior are untouched. No invented names. (See `docs/方案/助手中心预设显示名跟随方案.md`)

- 助手中心「切换模型」下拉补上默认选中效果：5.8.9 的工作区级模型记忆已生效，但飞书菜单卡 `model_pick` 收起态只显示「切换模型」占位文本，而「切换会话」同机制正常。实证结论：目录 id 组成为 `${group.id}/${model.id}` 且 dsh core 的 `group.id` 就是 provider id，记忆值 `cli-proxy-api-goods/gs/glm-5.3-flash` 与选项 id 无 mismatch——落空只有「窗口裁剪」一种原因：线上目录仅 `cli-proxy-api-all` 一个 provider 就挂 45 个模型（共 53+），当前模型排在 flat 列表第 46 位起，而 `selectWindow` 只保留前 29 项+哨兵，`initial_index` 永远落 0；会话/工作区下拉都有「当前项置顶」而模型下拉没有，这就是全部差异。`initial_index` 真机语义经会话下拉正面参照复核为生效，无需等效方案。修法：当前（记忆）模型在目录里但不在窗口内时，置顶后重新取窗（其余保持原序）；已在窗口内（含压线最后一项）时保持原序零变化。✓ 前缀、initial_index 匹配、「更多」哨兵计数、模型卡窗口居中与 ✓、机器人可选模型列表约束、5.8.9 记忆语义全部不变；推理等级下拉仍按全量列表解析。（方案见 `docs/方案/助手中心选项上限分页方案.md` 第 5 节）
  The assistant center's "switch model" dropdown now shows a default selection: the 5.8.9 workspace-level model memory already worked, but the Feishu menu `model_pick` collapsed state only showed the "切换模型" placeholder while the sibling "switch session" dropdown preselected correctly under the same mechanism. Empirical finding: option ids are `${group.id}/${model.id}` and dsh core's `group.id` IS the provider id, so the remembered `cli-proxy-api-goods/gs/glm-5.3-flash` never mismatches an option id — the only way `initialIndex` misses is window clipping: the live catalog's first provider alone carries 45 models (53+ total), putting the current model at flat position 46+, while `selectWindow` keeps only the first 29 entries plus the "more" sentinel, so `initial_index` always landed on 0; the session and workspace dropdowns pin their current entry and the model dropdown did not — the entire difference. The on-device semantics of `initial_index` were re-verified via the session dropdown as the positive reference, so no placeholder-based workaround is needed. Fix: when the current (remembered) model exists in the catalog but falls outside the visible window, pin it to the top and re-take the window (everything else keeps its order); when it is already inside the window (including the exact last slot), the order is untouched. The ✓ prefix, initial_index matching, the "more" sentinel count, model-card window centering and ✓, the bot allowed-models constraint and the 5.8.9 memory semantics are all unchanged; the reasoning-effort dropdown still resolves against the full list. (See section 5 of `docs/方案/助手中心选项上限分页方案.md`)

## [5.8.10] - 2026-11-05

### Fixed / 修复

- 修复 5.8.9 上线后 dsh-im 宿主插件整体激活失败的根因：`apply()` 里新增的 bot session 档案安装块引用了 `logger`，而该标识符只声明在同文件 `activateChannels()` 的作用域里。真实宿主存在 `ctx.on`，于是 `installBotSessionRegistry()` 的入参求值先抛 `ReferenceError: logger is not defined`，`catch` 里 `logger.error?.` 又抛一次，`apply()` 直接 reject——插件不激活，所有 dsh-im 管理 RPC 路由（含 `/api/dsh-im/feishu`）都不注册，Web 设置页表现为「无法读取飞书机器人 / management-unreachable」。现在按 `activateChannels()` 的既有写法在 `apply()` 内先行声明 `const logger = typeof ctx?.logger === 'function' ? ctx.logger(name) : (ctx?.logger ?? console);`；档案安装失败只记一条日志并降级为无档案，激活阶段仍按既有守卫重试安装，其余流程不受影响。新增两条回归用例：带 `ctx.on` + `logger` 的最小 Host 桩下 `apply()` 不再抛错且档案对象抵达投递服务；首次总线订阅失败时只记一条降级日志、渠道照常全部启动（5.8.9 的既有 host 用例在修复前本可复现同一 ReferenceError）。
  Fixes the root cause of the whole dsh-im host plugin failing to activate after 5.8.9 shipped: the bot-session-archive block added to `apply()` referenced `logger`, which was only declared in the scope of `activateChannels()` in the same file. A real Host has `ctx.on`, so evaluating `installBotSessionRegistry()`'s arguments threw `ReferenceError: logger is not defined` first and the `catch` branch's `logger.error?.` threw it a second time, rejecting `apply()` outright — the plugin never activated and none of the dsh-im management RPC routes (including `/api/dsh-im/feishu`) were registered, which the Web settings page surfaced as "cannot read the Feishu bot / management-unreachable". `apply()` now declares `const logger = typeof ctx?.logger === 'function' ? ctx.logger(name) : (ctx?.logger ?? console);` up front, exactly like `activateChannels()`; a failed archive install now only logs one line and degrades to "no archive", activation still retries the install behind its existing guard, and the rest of the flow is untouched. Two regression tests were added: with a minimal Host stub carrying `ctx.on` + `logger`, `apply()` no longer throws and the archive object reaches the delivery service; when the first bus subscription fails, exactly one degrade log line is written and every channel still starts. (The pre-existing host tests already reproduced the same ReferenceError before the fix.)

## [5.8.9] - 2026-11-04

### Added / 新增

- 助手中心「⏱ 运行中会话」区块改版为总入口形态：飞书 `/m` 菜单卡外层不再逐会话列按钮行（旧的最多 10 行 🟢/❓/🔒 会话行移除），只保留标题行「**⏱ 运行中会话**（N）」、一个「查看全部（共 N 个）」总入口按钮（打开既有独立列表卡）与「🔄 刷新」；无运行中会话时只显示空态一行、不渲染总入口按钮，取数失败仍只显示「暂时读不到运行中会话」且不影响菜单其它区块。独立列表卡行为完全不变（每页 10 条、`running:N` 翻页、本机器人 `use:` 切换、跨机器人只读提示、🔄 刷新、🔙 返回菜单）。5 秒静默刷新保留，内容签名简化为 `[unavailable, count]`——只有数量或失败状态变化才原地 patch 菜单卡，标题/归属等逐行变化不再触发外层重写；停止条件（10 分钟无活动 / Host 关停 / 连续 3 次 patch 失败）不变。本次改版未新增文案，中/英/俄既有词条全部复用。（方案见 `docs/方案/助手中心运行中会话方案.md` 第 6 节）
  The assistant center's "⏱ Running sessions" block now collapses to a single entry point: the Feishu `/m` menu card no longer renders per-session button rows (the old cap of 10 🟢/❓/🔒 session rows is gone), keeping only the "**⏱ Running sessions** (N)" title line, one "View all (N total)" button that opens the existing dedicated list card, and the 🔄 refresh button; an empty list shows just the quiet empty-state line with no entry button, and a failed read still only shows "Running sessions are temporarily unavailable" without affecting the rest of the menu. The dedicated list card keeps its exact previous behavior (10 rows per page, `running:N` paging, `use:` switching for this bot's sessions, read-only notices for other bots' sessions, 🔄 refresh, 🔙 back to menu). The 5-second silent refresh remains, with the content signature simplified to `[unavailable, count]` — only a count or failure-state change patches the menu card in place; per-row title/ownership changes no longer rewrite the outer block, while the stop conditions (10 idle minutes, Host shutdown, three consecutive patch failures) stay the same. This revision adds no new copy: existing zh/en/ru entries are reused. (See section 6 of `docs/方案/助手中心运行中会话方案.md`)

（其余条目由后续功能提交补齐。）

### Changed / 变更

- IM 内切换模型的持久记忆升级为「机器人 + 工作区」两级：飞书卡片选型与 `/model` 命令在当前会话立即生效之外，把选型写入「当前机器人 + 当前会话所在工作区」的工作区级持久记忆（store 文档新增顶层 `workspaceModels`，纯增量键、旧文档缺字段读为空）；新会话默认模型按「该工作区记忆 > bot 级记忆 > 默认」逐级回退，bot 级既有记忆原样保留作回退、不再被 IM 切换改写（Web 面板的机器人默认模型语义不变），真正做到分机器人、分工作区互不影响；`groupByAgentPreset` 开启时记忆钥匙与新会话实际落点（`presets/<id>` 分组目录）保持同一把钥匙。「机器人可选模型列表」约束全线继续生效：写入校验不变，继承候选与助手中心定位都会先过滤列表外模型再逐级回退。助手中心每次发出的切换模型入口（模型卡窗口居中、菜单卡 model_pick 下拉的 ✓ 与预选）默认定位「之前选中的模型」= 当前 (bot, workspace) 记忆值，无工作区记忆（或记忆已被列表排除/目录里不存在）时回退会话当前模型；飞书 `select_static` 以既有「✓ 前缀 + initial_index」标记，会话实际模型不受影响。持久化失败仅降级为会话级生效并记 warn，不阻塞确认文案。本次未新增文案。（方案见 `docs/方案/模型切换话题内反馈与机器人级记忆方案.md` 第 6 节）
  In-IM model switching now persists per bot AND per workspace: the Feishu card picker and the `/model` command still take effect for the current session immediately, and additionally record the choice under the (bot, current-session-workspace) key of a new top-level `workspaceModels` store section (purely additive; older documents without it load as empty). New sessions resolve their default model as workspace memory > bot-level memory > harness default; existing bot-level memory is kept untouched as the fallback and is no longer rewritten by IM switches (the web panel's bot default model keeps its meaning), so switches in one workspace never leak into another. With `groupByAgentPreset` enabled the memory key resolves to the same `presets/<id>` group directory new sessions actually land in. The allowed-models list keeps enforcing everywhere: writes validate as before, and inheritance candidates plus assistant-center positioning filter out excluded models before falling down a tier. Every model entry the assistant center emits (model-card window centering, menu `model_pick` dropdown ✓ and pre-selection) now defaults to "the previously chosen model" = the current (bot, workspace) memory, falling back to the session's current model when no workspace memory exists (or it was excluded / vanished from the catalog); Feishu `select_static` marks it with the established "✓ prefix + initial_index", and the session's actual model is untouched. Persistence failures degrade to session-level effect with a warn line and never block the confirmation message. No new copy this time. (See section 6 of `docs/方案/模型切换话题内反馈与机器人级记忆方案.md`)

- 话题来源的会话回投精确落话题：机器人创建/归属在飞书话题里的会话，其提问卡等宿主回投不再退化为「回来源聊天」的新消息，而是以 `reply_in_thread` 精确回到该话题（锚点 = 话题根消息）。`delivery-adapter` 的来源目标推导经 `topicDimensionOfKey` 保留 `:thread:`/`:managed:` 话题维度（target 携带 `topic` 维度信息，完整 origin 键兼任桥内 pending key——话题内普通文字作答与回合提问同一语义直接命中待答）；飞书 runtime 把维度透传给桥，桥在呈现前按 origin 键还原话题锚点（`:managed:` 键自带根消息 id；`:thread:` 键按持久托管登记 → 桥内话题锚点解析，解析不出则降级聊天级新消息，不猜锚点），并补齐单聊 open_id 卡片分支的 replyTo 承载（p2p 托管话题同样落话题）。按钮作答、引用回复作答路径不变；回合最终回复、watch 完成卡等既有话题内路径零改动；显式配置的事件通知目标仍按用户意图投递，不走话题回投（边界详见方案文档）。（方案见 `docs/方案/话题会话完成回投话题方案.md`）
  Origin returns for Feishu topic sessions now land in the exact topic: a question card (and later host returns) for a Session created inside — or bound to — a Feishu topic no longer degrades to a fresh message in the origin chat, but is delivered into the topic with `reply_in_thread` (anchor = the topic root message). The delivery adapter's origin-target derivation keeps the `:thread:`/`:managed:` topic dimension via `topicDimensionOfKey` (the target carries the `topic` dimension, and the full origin key doubles as the bridge pending key, so plain text answers typed inside the topic hit the pending exactly like in-turn questions do); the Feishu runtime passes the dimension through to the bridge, which re-arms the topic anchor from the origin key before presenting (`:managed:` keys carry their root message id; `:thread:` keys resolve through the persisted managed-topic registry, then the bridge's in-memory topic anchors — with no resolvable anchor the card degrades to the chat feed instead of guessing), and the DM `open_id` card branch now honors replyTo so p2p managed topics thread too. Button and quoted-reply answering are unchanged; in-topic final answers, watch completion cards and the other existing topic paths are untouched; explicitly configured notification targets keep their user-intended delivery and are not re-routed into topics (boundaries documented in the design doc). (See `docs/方案/话题会话完成回投话题方案.md`)

## [5.8.8] - 2026-11-04

### Changed / 变更

- `/new`（带或不带标题）在任务运行中也可立即执行，不再被「当前任务仍在运行…」拒绝，也不再排队等待：忙时收到 `/new` 立即解绑并暂存待用标题，回执追加一行「旧会话的任务仍在继续运行，结果会回到旧会话；本聊天的新消息将从新会话开始。」旧任务不被停止、不被打断，其流式与最终结果照常回到本聊天并归旧会话；本聊天在命令之后的新消息（含已排队消息）从新会话开始，待用标题由该次新会话创建消费。有待回答问题或待审批时维持拒绝，文案改为更准确的「当前有等待回答的问题或待审批的请求，请先作答或审批；要放弃请发送 /stop 后再发 /new。」（作答路由完整性优先）。实施范围：共享文字桥各渠道（Telegram/Slack/Discord/WhatsApp/iMessage/Email/Matrix 等）、飞书（文本命令、菜单「新会话」按钮、`/m` 卡新会话流程）、QQ（文本命令与菜单：needsIdle 不再含 `/new`，其余命令维持忙时拦截）、企业微信、企业微信应用、微信、钉钉。`/new` 的解绑改在会话绑定锁内完成，与排队消息的会话创建事务互斥，避免并发下解绑丢失；调查确认提问与审批的作答提交本就使用登记时钉住的 sessionId（respond 携带登记时的 sessionId，不读当前绑定），解绑不影响作答回投旧会话（已补单测证明）；延迟交付绑定闸门（deferred delivery binding gate）保持现状。文档同步 docs/机器人命令.md、docs/bot-commands.md、README.md、README.en.md。
  `/new` (with or without a title) now executes immediately while a task is running instead of being refused with "a task is still running" or queued behind it: on a busy chat the binding clears at once, the optional title is staged, and the receipt adds a line explaining that the old session's task keeps running with its results returning to the old session while messages sent after the command start from the new session. The old task is neither stopped nor interrupted; its streamed and final answers keep arriving in this chat and belong to the old session. A pending question or approval still refuses, now with a precise message ("answer or approve first; send /stop to abandon it, then /new"). Implemented across the shared text bridge channels (Telegram/Slack/Discord/WhatsApp/iMessage/Email/Matrix and the channels sharing it), Feishu (text command, menu new-session button and the /m card flow), QQ (text command and menu: needsIdle no longer includes `/new` while the other idle-gated commands stay gated), WeCom, WeCom App, Weixin and DingTalk. The unbind now runs inside the session binding lock, mutually exclusive with a queued message's session-creation transaction, so a concurrent /new can neither be lost by a rebind nor corrupt one; the investigation confirmed that question and approval answers were already submitted with the sessionId pinned at registration (respond carries the registered sessionId and never reads the current binding), so an unbind cannot misroute an answer — covered by new tests — and the deferred delivery binding gate stays unchanged. Docs updated in docs/机器人命令.md, docs/bot-commands.md, README.md and README.en.md.

## [5.8.7] - 2026-11-04

### Added / 新增

- 事件通知提问「来源路由」与飞书群交互提问卡：机器人创建的会话（非 owner）提问在会话同步目标没接住时，先把同一张交互提问卡送回「当初创建该会话的聊天」——活绑定反查（`describeConversation`）优先，反查不到再按绑定/采纳成功时记入 `bot-sessions.json` 的来源档案（`{botId, conversationKey}`，飞书 `production.mjs` 包装 `stateFor` 的 `setSession` 落库成功即记档，向后兼容读回）兜底；来源目标由会话 key 推导（带 `:thread:`/`:managed:` 话题维度的回聊天 scope），来源成功即不再投工作区事件通知目标，反查全空行为同现状（通知目标纯文本降级与 withdraw 原样）。飞书 `presentSessionSyncQuestion` 放开群/话题目标：chat_id 收件发交互提问卡（此前 `kind !== 'user'` 一刀切只发纯文本），pending 挂 `group:<chatId>` 聊天 scope key，来源/同步卡的 pending key 统一取聊天 scope key——消息管线按同一 key 命中待答，成员文字作答与按钮作答都能路由回原题（话题内对活提问卡的引用回复经卡锚点路由）；谁能作答由该群既有访问策略判定（legacy allowlist、access policy、@提及模式不变），未授权者点按钮得到明确拒绝提示，DM 收件人校验保持原样；群目标 `validate()` 按「会话仍可达」判定，已答换卡/撤回/重复作答语义不变，群成员发图片按普通消息排队不中断提问。分发严格串行（同步 → 来源 → 通知目标 → withdraw）加桥内每聊天单 pending，同一聊天任何路径下都不会同时出现两张提问卡；owner（IM 自有）会话提问不再向工作区通知目标重复投递。5.8.5 的 severity 通知样式卡与 format/notice 直通零改动。（方案见 `docs/方案/事件通知提问来源路由与交互方案.md`）
  Event-notice questions now route back to their origin conversation, and Feishu groups get interactive question cards: when the session-sync step does not catch a bot-created (non-owner) Session's question, the same interactive card is first presented back in the chat that created the Session — a live-binding reverse lookup (`describeConversation`) first, then the archived origin (`{botId, conversationKey}` recorded into `bot-sessions.json` when the Feishu `production.mjs` `stateFor` wrapper sees a successful `setSession`, read back compatibly) as the fallback; the origin target is derived from the conversation key (topic-dimensioned keys fall back to their chat scope), a successful origin presentation suppresses the workspace notification targets, and when nothing is found the behavior is exactly as before (plain-text notice degrade and withdraw unchanged). Feishu's `presentSessionSyncQuestion` now accepts group/topic targets: the interactive question card is sent by chat_id (previously `kind !== 'user'` reduced groups to plain text), the pending hangs on the `group:<chatId>` chat-scope key, and origin/sync cards key their pending on the chat scope — the message pipeline derives the same key for every message in the chat, so both text and button answers route back to the question (in-topic replies to a live question card route through the card anchor); who may answer is decided by the group's existing access policy (legacy allowlist, access policy and @-mention mode unchanged), unauthorized members get an explicit rejection when tapping buttons, and the DM recipient validation stays as-is; the group target's `validate()` checks "the conversation is still reachable", while answered-card swap, withdrawal and duplicate-answer semantics are untouched, and images sent by group members queue as ordinary messages instead of interrupting the question. Delivery runs as one strictly serial chain (sync → origin → notification targets → withdraw) plus one pending per chat in the bridge, so the same chat never shows two question cards from any routes; owner (IM-owned) Sessions no longer duplicate their questions into workspace notification targets. The 5.8.5 severity notice styling and the format/notice passthrough are unchanged. (See `docs/方案/事件通知提问来源路由与交互方案.md`)

- 本版同时并入 5.8.5 的「异常通知视觉区分」：飞书在结构化 `notice` 存在时用 severity 样式卡承载同一份通知操作按钮（`noticeCard` 支持 `buttons`，异常组仍是整宽红色横幅），只有按钮、没有 `notice` 时仍走纯正文通知卡，两者都没有则与 5.8.5 逐字节一致；样式卡发送失败仍按「样式卡 → 裸 markdown 卡 → 纯文本」降级，非飞书渠道收到的纯文本逐字不变。
  This release also absorbs the 5.8.5 severity visual split: when a structured `notice` is present Feishu renders the severity style card and carries the same notification action buttons on it (`noticeCard` now accepts `buttons`, and the exception group keeps its full-width red banner); a card with buttons but no `notice` still uses the plain-body notification card, and neither still sends the identical bytes 5.8.5 did. A failed style card keeps the existing fallback chain (style card → bare Markdown card → plain text), and every non-Feishu channel keeps its flat text byte for byte.
- 工作区事件通知可以携带可点击的操作按钮：`completed` 通知带「继续 / 打开会话 / 状态」，`failed` 通知带「重试任务 / 打开会话 / 状态」，Telegram 与飞书（卡片）两条链路闭环打通，按压走 `nx1|<nonce>|<actionId>` 回调回到宿主；其余不支持卡片的九个渠道在同一通知末尾统一追加一行文字操作提示（通知正文其余字节不变）。内置按钮只走命令白名单（`status` / `menu` / `help` / `open-session` / `continue` / `retry`），第三方插件按钮经 `ctx.dshIm.registerActionProvider()` 注册 `resolve` / `handle`（`resolve` 超时 400ms、`handle` 超时 8s）；`command` 走既有命令权限，`callback` 默认 `requireOwner: true`；首次点击在 `claim()` 处同步领取（幂等），TTL 默认 1 小时（上限 7 天），重复点击、过期与提供者已卸载都回既有统一终态文案。`ctx.dshIm` 新增 `actionVersion: 1`、`registerActionProvider()`、`listActionProviders()`；`send` / `sendChecked` 的 options 新增可选 `actions`（按钮描述符：`command` 白名单 key 或 `https` URL，最多 4 个、总 label 96 字符、payload ≤512 字节且禁控制字符）。未传 `actions` 时行为与输出字节完全不变，`contractVersion` 仍为 `1`。阶段 4（企业微信模板卡、HTTP/RPC 外部入口 actions）未做；飞书平台侧 `action.value` 长度上限、`open_url` 按钮行为、卡片正文 20k 字符阈值与超时 toast 空响应仍待真机确认。（方案与实施记录见 `docs/方案/机器人通知操作按钮插件注入方案.md`）
  Workspace event notifications can now carry clickable action buttons: `completed` notices offer "continue / open session / status" and `failed` notices offer "retry / open session / status", closing the loop end to end on Telegram and Feishu (cards), with presses routed back to the host as `nx1|<nonce>|<actionId>` callbacks; the nine channels that cannot render cards get one uniform text action line appended after the same notice (the rest of the body stays byte-identical). Built-in buttons are limited to a command whitelist (`status` / `menu` / `help` / `open-session` / `continue` / `retry`); third-party plugin buttons register `resolve` / `handle` through `ctx.dshIm.registerActionProvider()` (`resolve` times out at 400ms, `handle` at 8s). `command` presses use the existing command permissions and `callback` presses default to `requireOwner: true`; the first press is claimed synchronously and idempotently in `claim()`, the TTL defaults to one hour (capped at seven days), and repeat presses, expired actions, and unloaded providers all fall back to the existing unified terminal wording. `ctx.dshIm` gains `actionVersion: 1`, `registerActionProvider()`, and `listActionProviders()`; the `send` / `sendChecked` options gain an optional `actions` field (button descriptors are either a whitelisted `command` key or an `https` URL, at most four per card, 96 label characters in total, and a payload of at most 512 bytes without control characters). Without `actions` the behaviour and output bytes are unchanged and `contractVersion` stays `1`. Stage 4 (WeCom template cards and HTTP/RPC external-entry actions) is not implemented, and the Feishu platform details — the `action.value` length limit, `open_url` button behaviour, the self-imposed 20k-character card body threshold, and the empty response of a timed-out toast — still need on-device confirmation. (Design document and implementation record: `docs/方案/机器人通知操作按钮插件注入方案.md`)

### Notes / 使用说明

- 升级后重启 Host 生效；既有 `send` / `sendChecked` 调用不需要改动，未启用通知按钮的部署行为与 5.8.4 相同。依赖声明、Node.js 要求及 DSH 兼容声明保持不变。
  Restart the Host after upgrading; existing `send` / `sendChecked` callers need no changes, and deployments that do not use notification buttons behave exactly as in 5.8.4. Dependency declarations, Node.js requirements, and DSH compatibility declarations are unchanged.

## [5.8.5] - 2026-11-04

### Fixed / 修复

- 修复宿主心跳在真实宿主里永不落盘的根因：cordis 的 `ctx.effect(setup)` 语义是「setup 立即执行，setup 返回的函数才是 fiber dispose 时执行的 teardown」，而 `installHostLifecycle` 把 teardown 逻辑直接写进了 setup 回调——插件一装好 `disposed` 就被置为 `true`，心跳定时器永久空转，`host-heartbeat.json` 从未出现（5.8.2/5.8.3 皆如此；单测用的 mock ctx 没有 effect 语义所以全绿，真实宿主才暴露）。现在心跳 effect 改为 setup 返回 teardown 的正确形态；同文件里退出通知的 `ctx.effect(dispose, …)` 也是同一坑（dispose 在安装时被立即调用，SIGTERM/SIGINT 监听器装上即被摘除、退出通知实际从未挂上），一并修复；逐一核对本轮通知改造动过的全部 `ctx.effect(` 用法（workspace-notifier、bot-session-registry、delivery-http、update-rpc、inbound-ttl、session-title、session-sync、modern-harness-api、channels/shared、client 侧），其余均为 `() => teardown` 正确形态（delivery-http 与宿主自身 `dsh-client-connection` 同款约定：`webServer.register` 返回卸载函数）。心跳首写提前：`startHostHeartbeat` 现在先立即 `tick()` 一次再进 interval（崩溃对账在心跳启动前已 settle 完毕，读旧心跳与首写不再有竞争），新 boot 首个心跳秒级落盘便于验证；新增真实 cordis 回归用例（`@deepseek-ai/cordis` devDependency 对齐宿主 4.0.4）断言 interval 到期后心跳文件真实落盘、安装后信号监听器存活、cordis teardown 后心跳停止且监听器摘除——该用例对旧代码实测变红。
  Fixes the root cause of the host heartbeat never landing under the real host: cordis `ctx.effect(setup)` runs the setup immediately and the function the setup returns is the teardown executed at fiber dispose, but `installHostLifecycle` wrote the teardown body directly into the setup callback — so `disposed` was set `true` the moment the plugin installed and the heartbeat timer spun forever without ever writing `host-heartbeat.json` (both 5.8.2 and 5.8.3; unit tests stayed green because their mock contexts carry no effect semantics). The heartbeat effect now uses the correct setup-returns-teardown shape; the exit notice in the same file had the identical pitfall (`ctx.effect(dispose, …)` invoked dispose at install time, removing the just-installed SIGTERM/SIGINT handlers, so the stop notice was never actually armed) and is fixed too; every other `ctx.effect(` usage touched by the notification work was audited (workspace-notifier, bot-session-registry, delivery-http, update-rpc, inbound-ttl, session-title, session-sync, modern-harness-api, channels/shared, and the client side) and all follow the correct `() => teardown` shape (delivery-http matches the host's own `dsh-client-connection` convention where `webServer.register` returns its disposer). The first heartbeat write is moved earlier: `startHostHeartbeat` now ticks once immediately before entering the interval (crash reconciliation has already settled before the heartbeat starts, so reading the previous boot's beat can no longer race the first write), giving a seconds-level first beat that is easy to verify; a new regression test runs against the real cordis (`@deepseek-ai/cordis` devDependency aligned to the host's 4.0.4) and asserts the heartbeat file truly lands after an interval, the signal handlers survive installation, and the cordis teardown stops the beat and removes the handlers — verified to fail against the old code.

- 通知生命周期与渠道启动解耦：工作区通知器、通知限速守卫、宿主心跳/崩溃对账/退出标记与启动问候原本安装在「等待全部 14 个渠道启动完成」之后，任何一个渠道的 `start()` 永不返回（或 join 前的失败抛出）都会让整条通知生命周期被静默吞掉——真实宿主里心跳文件、干净退出标记与 🚀 启动通知从未出现过，且全程零日志。现在这些设施全部提前到 `apply()` 内投递服务创建之后立刻安装（`ctx.on` 守卫与失败兜底保留）：心跳与退出标记是纯本地文件，不依赖任何渠道；notifier 订阅的宿主会话事件独立于渠道就绪；`workspaceQuestions` 也在渠道启动前挂到投递服务上；启动通知保留 uptime 门控，并在首次目标查找为空（渠道适配器尚未挂载）时做一次同延迟静默重查，渠道就绪后 🚀 通知照常送达。渠道启动 join 与 Session sync 协调器的位置与语义保持不变，新增回归测试模拟永不返回的渠道并断言心跳落盘、notifier 触达、启动通知尝试且失败被吞、SIGTERM 干净退出标记写入。
  The notification lifecycle is decoupled from channel startup: the workspace notifier, the shared rate guard, the host heartbeat/crash reconciliation/clean-exit marker, and the startup greeting were installed only after awaiting all 14 channel startups, so a single channel whose `start()` never settles — or any failure raised at that join — silently swallowed the entire notification lifecycle with zero log output (in the real host neither the heartbeat file, the clean-exit marker, nor the 🚀 startup notice ever appeared). All of it now installs in `apply()` right after the delivery service is created (the `ctx.on` guard and a failure catch stay): the heartbeat and exit marker are plain local files that need no channel, the notifier subscribes to Host session events that fire regardless of channel readiness, `workspaceQuestions` is attached to the delivery service before the channels mount, and the startup notice keeps its uptime gate plus one same-delay silent re-lookup when the first target lookup comes back empty (adapters not mounted yet), so the 🚀 notice still lands once the channels are up. The channel join and the Session sync coordinator keep their position and semantics, and a new regression test simulates a never-settling channel while asserting the heartbeat lands, the notifier reaches the delivery service, the startup notice is attempted with its failure swallowed, and SIGTERM still writes the clean-exit marker.

### Added / 新增

- 飞书事件通知「大片视觉区分」：工作区通知器为每条通知额外产出结构化 `notice = { title, severity, header, body, banner? }`（全字符串，severity ∈ success/warning/info/stop/fatal），纯文本 `text` 逐字保持旧样、非飞书渠道零变化；`sendWorkspaceNotice` 校验形状后随投递选项下发（形状不合法按无 notice 处理，绝不让样式问题打失败投递）。飞书 `sendProactiveText` 在 markdown + 合法 notice 时改发 `noticeCard`：header 按 severity 取模板色（完成 green、异常 red、致命 carmine、信息 blue、停止 grey），异常组（⚠️[异常]/❌[致命]）在标题下方先渲染整宽红色横幅（`column_set` + `background_style: red`，内容为粗体标题 + `原因：<kind>` + 错误详情首行，过长截断），再接 hr、字段块与正文，异常卡因此呈现「整片红」；样式卡发送失败（飞书返回错误或抛错）会自动降级重试一次历史裸 markdown 卡并记 warn，保证通知不丢。宿主级 🚀 启动 / 🛑[停止] / ❌[致命] 通知同样携带对应 severity；question 交互卡、限速/合并与其它渠道行为不变。`column_set.background_style` 取自飞书《分栏》JSON 2.0 文档，颜色 `red` 取自《颜色枚举值》，`header.template` 取值取自《卡片 JSON 2.0 结构》。
  Feishu event notices now get a large visual split by severity: the workspace notifier additionally produces a structured `notice = { title, severity, header, body, banner? }` (all strings, severity ∈ success/warning/info/stop/fatal) while the flat `text` stays byte-for-byte identical, so every non-Feishu channel is unchanged; `sendWorkspaceNotice` validates the shape and forwards it in the delivery options (an invalid shape is treated as "no notice" and never fails an otherwise valid delivery). With Markdown plus a valid notice, Feishu's `sendProactiveText` now sends `noticeCard`: the header template color follows the severity (success green, warning red, fatal carmine, info blue, stop grey) and the exception group (⚠️[异常]/❌[致命]) renders a full-width red banner right below the title (`column_set` with `background_style: red`, holding the bold title + `原因：<kind>` + the first line of the error detail, truncated when long), followed by an hr, the field block and the body — hence the "wall of red" exception card. If the styled card fails (Feishu error or thrown error) it falls back once to the historical plain Markdown card and logs a warning, so a notice is never lost. Host-level 🚀 startup / 🛑[停止] / ❌[致命] notices carry their severity too; question cards, rate/merge guards and every other channel are unchanged. `column_set.background_style` comes from the Feishu column-set JSON 2.0 doc, the `red` color from the color-enumeration doc, and `header.template` values from the card JSON 2.0 structure doc.
- 飞书助手中心（`/m` 卡片）新增「⏱ 运行中会话」实时区块：复用管理面板同一个会话聚合，跨所有机器人、所有工作区列出机器人创建的运行中会话，每行显示机器人别名（缺失时回退渠道名）、工作区名、会话标题与「运行中 / 提问中」状态，按最近活动降序，区块头带数量；无运行中会话时显示空态文案，取数失败只显示「暂时读不到运行中会话」而不影响菜单其余部分。区块最多 10 行，超出时「查看全部」打开独立列表卡（每页 10 条、`running:N` 翻页、页码行「第 x/y 页 · 共 n 个」，不用下拉以免撞上飞书 select 选项上限）。点本机器人的行复用既有 `use:`/绑定语义切到该会话并刷新菜单卡，其他机器人的行只读并提示「该会话属于 <机器人>，无法在此切换」。卡片打开期间每 5 秒静默刷新一次运行中区块：内容签名不变不 patch，变化才原地重写同一张卡片；同一聊天 10 分钟无菜单卡刷新/交互、Host 关停、或连续 3 次 patch 失败即停止并清理定时器（`unref`）。会话归属优先用宿主同步反查（飞书 delivery adapter 补 `stateForSync`，只读已加载状态，不触发联网账号校验），取不到时回退各机器人本地状态，因此 5 秒刷新不会持续请求飞书。（方案见 `docs/方案/助手中心运行中会话方案.md`）
  The Feishu assistant center (`/m` card) gains a live "⏱ Running sessions" block: it reuses the same session aggregation as the management panel to list bot-created running sessions across every bot and workspace, one row per session with the bot alias (falling back to the channel name), the workspace name, the session title, and a `Running` / `Awaiting answer` state, newest activity first and with a count in the block header. An empty list shows a quiet line, and a failed read only shows "Running sessions are temporarily unavailable" without affecting the rest of the menu. The block caps at 10 rows; beyond that a "View all" button opens a dedicated list card (10 rows per page, `running:N` paging, a "page x/y · total n" line, and no dropdown so the Feishu select option limit is never hit). Tapping one of this bot's rows reuses the existing `use:`/binding path to switch the chat to that session and refresh the menu card, while rows owned by other bots are read-only and explain "This session belongs to {bot} and cannot be switched to from here." While the card is open the block refreshes silently every 5 seconds: an unchanged content signature skips the patch, a change rewrites the same card in place, and the timer stops and is cleared (`unref`) after 10 minutes without a menu-card refresh/interaction in that chat, on Host shutdown, or after three consecutive patch failures. Session ownership prefers the host's synchronous reverse lookup (the Feishu delivery adapter now gets `stateForSync`, so only already-loaded state is read and no network account verification runs), falling back to each bot's local state, so the 5-second refresh never keeps calling Feishu. (See `docs/方案/助手中心运行中会话方案.md`)
- 工作区事件通知补齐正常/异常区分、宿主退出路径与远程工作区覆盖：通知按 severity 分级，回合完成首行 `✅[完成] 任务完成`，error/blocked/max-tokens 发 `⚠️[异常]` 警告级，interrupted 与非用户原因的 aborted 降级为 `ℹ️[信息] 任务已中断`（用户主动打断保持静默）；新增宿主级 `shutdown`/`crash` 事件——SIGTERM/SIGINT 时先写干净退出标记再尽力补发 `🛑[停止]`（合计 3 秒硬上限后自行退出，不拖住容器 stop），宿主每 30 秒写心跳，下次启动对账发现「有心跳、无干净退出标记」即补发 `❌[致命] 上次宿主异常退出（疑似 kill/崩溃）`；`notification.workspaces`/`notification.directories` 支持 `ssh://<别名>/<远端绝对路径>` 绑定，远程工作区会话从此可收到通知。两个新事件键是纯增量键（文档版本保持 6），存量配置缺键时读回为 `true`，显式 `false` 才关闭；守卫新增按 bot+target 令牌桶限速（默认 5 条/分钟）与同错误 5 分钟合并（指纹=kind+消息前 80 字，阈值经 `notificationLimits` 配置），targets 为空或被拦截时记 debug 日志；设置页新增「DSH 停止」「异常退出」开关与 ssh:// 文件夹输入。（方案见 `docs/方案/dsh-im通知兼容远程工作区实施与实测记录.md`）
  Workspace event notifications now distinguish outcomes and cover the host lifecycle plus remote workspaces: notices carry a severity — completed turns lead with `✅[完成]`, error/blocked/max-tokens send a `⚠️[异常]` warning, interrupted turns and non-user aborts downgrade to `ℹ️[信息] 任务已中断` (user-initiated aborts stay silent); new host-level `shutdown`/`crash` events write a clean-exit marker on SIGTERM/SIGINT before best-effort sending `🛑[停止]` under a combined 3-second ceiling that exits by itself so container stops never hang, the host writes a 30-second heartbeat, and the next startup reconciliation sends `❌[致命] 上次宿主异常退出（疑似 kill/崩溃）` when a heartbeat exists without a clean-exit marker; `notification.workspaces`/`notification.directories` accept `ssh://<alias>/<remote-absolute-path>` bindings so remote-workspace sessions finally receive notices. Both new event keys are purely additive (document version stays 6): persisted configs missing them read back as `true`, and only an explicit `false` turns them off. A shared guard adds a per-bot+target token bucket (5/minute by default) and same-error merging for 5 minutes (fingerprint = kind + first 80 message characters, thresholds configurable via `notificationLimits`); empty or suppressed recipient lists now log debug lines; the settings page gains "DSH shutdown" and "Abnormal exit" toggles plus ssh:// folder input. (See `docs/方案/dsh-im通知兼容远程工作区实施与实测记录.md`)
- 飞书助手中心适配飞书 select 选项数量上限：菜单卡四个下拉（会话/工作区/预设/模型）与关注列表两个多选统一按线上实测安全值 30（新增 `FEISHU_SELECT_MAX_OPTIONS` 常量）裁剪，超出时下拉末尾追加「▼ 更多…（共 N 项）」项，点击直接打开对应的完整列表卡，不再静默丢掉选不到的会话/工作区/预设/模型；当前绑定会话与当前工作区保证置顶以命中下拉默认选中。预设卡改为每页 20 条分页（`presets:N` 动作，页码行 + ◀ 上一页 / 下一页 ▶，当前预设不在本页时保持可见），工作区列表卡改为每页 10 条分页（`workspaces:N` 动作，按钮保持全量序号，数字兜底回复与 `/workspace 序号` 语义不变）。修复预设或工作区数量很多时整卡写入可能被飞书 230099 拒绝、卡片卡在旧内容的问题；上限常量注释注明实测依据，真机遇到更大上限时只需校准一处。（方案见 `docs/方案/助手中心选项上限分页方案.md`）
  The Feishu assistant center now respects the Feishu select option limit: the four menu dropdowns (sessions/workspaces/presets/models) and the two watch multi-selects clamp to the field-verified safe value of 30 (a new `FEISHU_SELECT_MAX_OPTIONS` constant), appending a "▼ More… ({count} more)" entry that opens the corresponding full list card instead of silently hiding sessions/workspaces/presets/models; the bound session and the current workspace stay pinned to the top so the dropdown default selection resolves. The preset card paginates by 20 entries per page (`presets:N` actions with a page indicator and ◀ Previous / Next ▶, keeping the current preset visible when it falls off-page), and the workspace list card paginates by 10 entries per page (`workspaces:N` actions with global numbering, so number-fallback replies and `/workspace <index>` keep their semantics). This fixes cards being rejected with Feishu 230099 or stuck on stale content when many presets or workspaces exist; the constant documents the field evidence and needs a single-point recalibration if a larger real limit is measured. (See `docs/方案/助手中心选项上限分页方案.md`)
- `/new` 支持附带新会话标题（如 `/new 修复登录页`）：命令词与标题之间必须有空白，大小写不敏感，仅空白按裸命令处理，`/newxxx` 不命中；标题只用于命名下一条普通消息创建的那次新会话（按会话标题规则清洗、60 字节截断），绝不作为提示词发送给模型，被一次新会话创建消费后即失效。裸 `/new` 行为完全不变；受限用户的命令权限同样认得带参形式。
  `/new` accepts an optional new-session title (`/new fix the login page`): the command word and the title must be separated by whitespace, the command word is case-insensitive, whitespace-only content stays the bare command, and `/newxxx` never matches. The title only names the Session created by the next ordinary message (cleaned with the session-title rules, capped at 60 bytes) and is never sent to the model as a prompt; it is consumed by one session creation. The bare `/new` behaves exactly as before, and restricted users' command permission recognizes the titled form too.
- 新增默认关闭的 `groupByAgentPreset` 选项，按明确选择的 Agent Preset 为后续新会话创建工作区分组；已有聊天、手动工作区和飞书会话隔离目录保持原路径。
  Added opt-in `groupByAgentPreset` workspace grouping for new sessions with an explicitly selected Agent Preset. Existing chats, manual workspaces and Feishu conversation directories keep their paths.
- 飞书 IM 内切换模型现在同步写入机器人级持久默认（卡片选型与 `/model` 命令两条路径）：当前会话立即生效之外，同一选择经实时模型目录校验后写入 bot workspace store，后续新会话按 `inheritBotModel` 继承；store 不可用或写入失败时仅记录警告并降级为会话级生效，不阻塞确认文案。Web 管理面板行为不变。
  Switching models inside Feishu chats now also updates the bot-level persistent default (both the card picker and the `/model` command): on top of taking effect for the current session, the same selection is validated against the live model catalog and written to the bot workspace store, so future sessions inherit it via `inheritBotModel`; an unavailable store or failed write only logs a warning and degrades to session-level effect without blocking the confirmation message. The web management panel behaves as before.

### Changed / 变更

- 飞书模型卡翻页改为「窗口起点」（offset）语义：`models:N` 的 N 表示本窗口第一个模型的全量序号，◀/▶ 移动 ±20，页码行显示「第 x–y / 共 total 个模型」；不带 N 打开模型卡、菜单下拉直接选型与推理等级切换后的刷新，都会把当前模型定位到窗口中部（clamp 规则见方案文档），不再每次从第一页翻起。当前模型不在本窗口时卡片补「当前模型不在本页」提示行；卡片路由 `modelPage` 更名 `modelOffset` 并在选中/刷新时沿用当前窗口。
  The Feishu model card now pages by window start (offset): `models:N` carries the ordinal of the first model in the window, ◀/▶ move by ±20, and the page line reads "第 x–y / 共 total 个模型" (models x–y of total). Opening the card without N, picking straight from the menu dropdown, and the refresh after a reasoning-effort change all center the current model in the window (clamp rules in the design doc) instead of always starting from page one. A "current model not on this page" hint appears when the current model falls outside the window; the card route field `modelPage` is renamed `modelOffset` and reused across selection refreshes.

### Fixed / 修复

- 飞书卡片操作的确认文案现在与卡片同话题：预设/模型/推理选择、「跟随默认」等分支此前漏传 `replyTo`，「已切换模型」类确认会落到主 feed（托管话题模式下还会新开话题）；现统一回复卡片消息并按会话形态附带 `reply_in_thread`，与 `use:`/`workspace:` 等既有分支一致。补充指令卡的两处原地刷新降级路径同样补齐话题锚定。
  Feishu card-action confirmations now stay in the card's topic: the preset/model/reasoning selection and "follow default" branches missed `replyTo`, so "model switched" notices landed in the main feed (opening a new topic under managed topic mode); they now reply to the card message with `reply_in_thread` following the conversation shape, matching the existing `use:`/`workspace:` branches. Two steer-card in-place refresh fallbacks gained the same topic anchoring.

## [5.8.0] - 2026-10-30

### Added / 新增

- 飞书新增会话目录隔离，支持每个对话固定目录或每次新会话创建新目录，可设置渠道默认、单机器人覆盖及目录前缀。目录直接创建在基工作区下，默认关闭；开启后禁止手动切换工作区，工作区列表默认隐藏隔离目录，使用 `/wsl all` 可查看全部。（[#422](https://github.com/xmanrui/dsh-im/pull/422)、[#481](https://github.com/xmanrui/dsh-im/pull/481)）
  Added opt-in Feishu conversation directories, with a fixed directory per conversation or a new directory per session, channel defaults, per-bot overrides, and configurable prefixes. Directories are created directly under the base workspace. Manual workspace switching is disabled while enabled; workspace lists hide these directories by default, with `/wsl all` showing all entries. ([#422](https://github.com/xmanrui/dsh-im/pull/422), [#481](https://github.com/xmanrui/dsh-im/pull/481))

### Fixed / 修复

- 飞书引用消息中的文件现在通过正常附件流程下载并交给会话处理；话题根消息与工作区重试保留附件引用，避免重复附加或重复下载文件。（[#353](https://github.com/xmanrui/dsh-im/issues/353)）
  Files quoted in Feishu messages now pass through the normal inbound attachment pipeline. Topic-root handling and workspace retries preserve attachment references without adding or downloading the same quoted files repeatedly. ([#353](https://github.com/xmanrui/dsh-im/issues/353))

- `session.prompt` 提交超时（30 秒窗口到期）不再直接判定消息失败：客户端会按本次请求的 RPC ID 回查 `session.history` 持久账本，确认消息已入库（含已入队、尚未开始执行的状态）则继续等待回复，取消请求也优先于超时定性；仅当确认不到时才上报失败，并把「提交请求超时、是否送达未知」与「已提交、结果未知」的提示文案区分开。修复 Host 繁忙时每条消息先收到「已尝试提交，但任务结果尚未确认」误报、正常回复随后照达的问题。
  A `session.prompt` submission timeout no longer fails the message outright: the client re-checks the durable `session.history` ledger by this request's RPC ID and keeps waiting for the reply once the message is confirmed as recorded (including the queued-but-not-yet-executing state), with cancellation taking precedence over the timeout; a failure is reported only when the message cannot be confirmed, with distinct wording for "submission request timed out, delivery unknown" versus "submitted, outcome unconfirmed". This fixes the false "submission attempted but unconfirmed" notice that appeared before every normal reply while the Host was busy.

### Notes / 使用说明

- 会话目录设置对新会话生效；发送 `/new` 使用新设置，已有会话和旧目录中的文件保留。依赖声明、Node.js 要求及 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面。
  Conversation directory settings apply to new sessions. Send `/new` to use updated settings; existing sessions and files in old directories are retained. Dependency declarations, Node.js requirements, and DSH compatibility declarations are unchanged. Restart the Host and refresh management pages after upgrading.

## [5.7.0] - 2026-10-28

### Added / 新增

- 投递目标设置支持邮箱渠道，可显式填写收件人地址；不会把邮箱会话的 Message-ID 或 Session ID 当作地址自动生成目标。（[#451](https://github.com/xmanrui/dsh-im/pull/451)）
  Delivery target settings now support email with an explicit recipient address. Email Message-IDs and Session IDs are not treated as recipient addresses for automatic target suggestions. ([#451](https://github.com/xmanrui/dsh-im/pull/451))

### Fixed / 修复

- 飞书停止运行时，为桥接层空闲等待设置 2 秒上限，避免未结束任务无限阻塞后续清理。（[#465](https://github.com/xmanrui/dsh-im/pull/465)）
  Feishu shutdown now limits the bridge idle wait to 2 seconds so unfinished tasks cannot block subsequent cleanup indefinitely. ([#465](https://github.com/xmanrui/dsh-im/pull/465))
- 修复带渠道图标的会话标题在滚动展示时仍被预先截断的问题，使长标题能够完整展示。（[#455](https://github.com/xmanrui/dsh-im/pull/455)）
  Fixed channel-marked session titles remaining pre-clipped during marquee scrolling, allowing the full title to become visible. ([#455](https://github.com/xmanrui/dsh-im/pull/455))
- 串行处理同路径更新状态文件的读写，Windows 原子替换遇到临时 EPERM 时有限重试并保留旧文件，避免并发状态查询损坏更新记录；同步修正跨平台测试基线。（[#456](https://github.com/xmanrui/dsh-im/pull/456)）
  Serialized update-state reads and writes per path, with bounded retries for transient Windows EPERM during atomic replacement while preserving the old file. Concurrent status reads no longer disrupt update journals; cross-platform test baselines were also corrected. ([#456](https://github.com/xmanrui/dsh-im/pull/456))

- 企业微信机器人被服务端断开后，若「正在连接」连续超过 2 分钟无状态更新，则自动重启连接；存活不足 5 分钟即再次掉线的连接与启动失败按 bot 共享 1–10 分钟指数退避，连接持续稳定 5 分钟后清零。正常 SDK 重连不受影响，手动重连始终立即执行。（[#420](https://github.com/xmanrui/dsh-im/pull/420)）
  WeCom bots recover automatically when a server-side disconnect leaves them in "connecting" without a state update for over 2 minutes. Connections that drop again within 5 minutes and failed starts share per-bot exponential backoff from 1 to 10 minutes, cleared after 5 minutes of stable connectivity. Active SDK retries are unchanged, and manual reconnects remain immediate. ([#420](https://github.com/xmanrui/dsh-im/pull/420))

- QQ 回复超时后迟到的结果改为在 QQ 被动回复窗口内（私聊 60 分钟、群 5 分钟，各留 30 秒余量）带原消息 `msg_id` 被动回复，不再一律走常被平台拒绝的主动消息；超时提示已占用的一次被动额度会计入。窗口外或平台明确拒绝被动回复时，回退为一次主动发送。
  A late QQ result after a reply timeout is now sent as a passive reply to the original `msg_id` while QQ's window is open (C2C 60 min, group 5 min, each minus a 30 s margin), instead of always going out as a proactive message that QQ often refuses. The passive slot used by the timeout notice is counted. Outside the window, or when QQ definitely refuses the passive reply, it falls back to one proactive send.

- Slack 流式定稿在追加失败或最终文本被重写时，改用 `chat.update` 的 `markdown_text`，不再以 `parse: none` 发送原始 GFM。Markdown block 被拒绝时先重试 `markdown_text`；只有 Markdown 本身被拒绝时才按字面文本发送，避免把 `**` 和表格当成 mrkdwn。（[#466](https://github.com/xmanrui/dsh-im/issues/466)）
  Slack stream finalization now updates with `markdown_text` when appending fails or the final text is rewritten, instead of sending raw GFM with `parse: none`. A rejected Markdown block retries `markdown_text`; literal text is used only when the Markdown itself is rejected, so `**` and tables are not parsed as mrkdwn. ([#466](https://github.com/xmanrui/dsh-im/issues/466))

### Security / 安全

- 更新构建锁中的 qs 从 6.16.0 至 6.17.0 并重新构建 Host，纳入逗号数组序列化触发未捕获异常的修复（[GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw)）。
  Updated build-lock qs from 6.16.0 to 6.17.0 and rebuilt the Host to include the fix for uncaught exceptions during comma-array serialization ([GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw)).

### Notes / 使用说明

- 中英文 README 新增赞助展示。依赖声明、Node.js 要求及 DSH 兼容声明保持不变；升级后重启 Host 并刷新管理页面。
  Added sponsor information to the Chinese and English READMEs. Dependency declarations, Node.js requirements, and DSH compatibility declarations remain unchanged. Restart the Host and refresh management pages after upgrading.

## [5.6.0] - 2026-10-24

### Added / 新增

- Telegram 的 `/ws`（`/workspace`）无参数时显示工作区切换卡片，点击按钮即可切换并更新当前项；保留带序号或绝对路径的直接切换，以及 `/wsl`、`/workspaces`、`/workspacelist` 文本别名。过期卡片与重复点击安全处理，工作区列表变更时不会按旧序号误切，卡片不可用时回退文字列表。（[#432](https://github.com/xmanrui/dsh-im/pull/432)）
  Telegram `/ws` (`/workspace`) without arguments now shows an inline workspace picker. Buttons switch workspaces and update the current selection; direct index/path switching and the `/wsl`, `/workspaces`, and `/workspacelist` aliases remain supported. Stale cards and duplicate clicks are handled safely, changed lists cannot redirect old indices, and unavailable cards fall back to text. ([#432](https://github.com/xmanrui/dsh-im/pull/432))
- Telegram 投递失败或结果不确定时，将用户提示中的 `MF-…` 编号与发送尝试、分片回执、失败正文写入同一条本地日志，保留富文本回退及过程消息的投递证据，便于定位未送达内容。（[#442](https://github.com/xmanrui/dsh-im/pull/442)）
  Telegram failed or unconfirmed deliveries now log the user-visible `MF-…` reference alongside send attempts, part acknowledgments, and undelivered text, retaining rich-text fallback and thinking-stream evidence for diagnosis. ([#442](https://github.com/xmanrui/dsh-im/pull/442))

### Fixed / 修复

- 确认普通绑定会话的日志损坏且消息尚未提交时，自动切换到新会话并提示后继续本条消息，最多恢复一次；保留原会话，不自动迁移历史上下文，不将归档、权限、临时故障或提交状态不确定的情况误判为损坏，也不替换 DS Bot 会话。（[#445](https://github.com/xmanrui/dsh-im/pull/445)）
  Confirmed corrupt logs in ordinary bound sessions can recover once into a new session before prompt submission, with a notice before continuing. Original sessions remain intact and history is not migrated. Archived, inaccessible, transient, uncertain-submission, and DS Bot session failures do not trigger this replacement. ([#445](https://github.com/xmanrui/dsh-im/pull/445))
- 修复运行时拼接文案仅显示英文或翻译不完整的问题，完善渠道状态、凭据绑定及管理设置中的动态英文、俄语翻译，并补充回归覆盖。（[#443](https://github.com/xmanrui/dsh-im/pull/443)）
  Fixed incomplete or English-only runtime-composed messages, improving dynamic English and Russian localization across channel status, credential binding, and management settings with regression coverage. ([#443](https://github.com/xmanrui/dsh-im/pull/443))
- 管理界面统一使用“绑定 DS Bot”等明确标签，避免与 IM 渠道机器人混淆。
  Clarified DS Bot binding labels in management settings to distinguish DS Bot from IM channel bots.
- 修复飞书私聊发起 DS Bot 提问后，回合收尾误取消新问题卡、点击提示“已在其他客户端处理”的问题；同步问题按自身生命周期结束，撤回时同步释放投递状态，保留普通 Harness 问答及发送失败时的取消清理。（[#447](https://github.com/xmanrui/dsh-im/issues/447)）
  Fixed Feishu-initiated DS Bot questions being cancelled by turn cleanup immediately after delivery. Synced questions now retain their own lifetime and release upstream delivery state on withdrawal, while ordinary Harness questions and failed-delivery cancellation retain their existing cleanup. ([#447](https://github.com/xmanrui/dsh-im/issues/447))

### Security / 安全

- Undici 更新到 7.30.1，Nodemailer 最低版本提高至 10.1.4，Mailparser 最低版本提高至 3.9.43，纳入上游 HTTP 响应处理及邮件地址解析安全修复。（[Undici 公告](https://github.com/advisories/GHSA-xjj6-f33q-929c)、[Nodemailer 公告](https://github.com/advisories/GHSA-8c8m-p3m8-cjg8)）
  Updated Undici to 7.30.1 and raised minimum versions to Nodemailer 10.1.4 and Mailparser 3.9.43, incorporating upstream HTTP response handling and email address parsing security fixes. ([Undici advisory](https://github.com/advisories/GHSA-xjj6-f33q-929c), [Nodemailer advisory](https://github.com/advisories/GHSA-8c8m-p3m8-cjg8))

### Notes / 使用说明

- Telegram 失败投递日志可能包含未送达的消息正文、聊天和话题标识；分享日志前请检查并脱敏。日志中的平台错误说明会过滤匹配的 Bot Token URL，但消息正文按原样记录。
  Telegram delivery-failure logs can contain undelivered message text and chat/topic identifiers. Review and redact logs before sharing. Matching bot-token URLs are scrubbed from provider error descriptions, while message text is retained verbatim.
- Node.js 要求及 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面。感谢 [@wings1848](https://github.com/wings1848) 的工作区卡片贡献和 [@unera](https://github.com/unera) 的翻译及投递诊断改进。
  Node.js requirements and DSH compatibility declarations are unchanged. Restart the Host and refresh management pages after upgrading. Thanks to [@wings1848](https://github.com/wings1848) for workspace cards and [@unera](https://github.com/unera) for localization and delivery diagnostics.

## [5.5.0] - 2026-10-24

### Added / 新增

- Telegram 支持通过 Host 的 `speechToText` 服务转写语音及音频附件，再将转写文本交给会话处理；规范 WAV 可直接使用，其他格式通过本机 ffmpeg 转换。未配置服务、未选择提供方或转写失败时保留无文本语音提示，不虚构转写内容。（[#405](https://github.com/xmanrui/dsh-im/pull/405)）
  Telegram can transcribe voice and audio attachments through the Host's `speechToText` service and pass the transcript to the conversation. Canonical WAV is used directly; other formats are converted with local ffmpeg. Missing services, unselected providers, and transcription failures retain a textless-voice notice without inventing a transcript. ([#405](https://github.com/xmanrui/dsh-im/pull/405))

- Telegram 新增逐聊天发送预算，默认每分钟 15 条，可配置为 1–30 条；新消息等待可用额度，编辑、草稿、输入状态及表情不占用该队列。发送遇到 429 时按 `retry_after` 有限重试，最终无法投递时明确报告失败。（[#423](https://github.com/xmanrui/dsh-im/pull/423)）
  Added a per-chat Telegram send budget, defaulting to 15 new messages per minute and configurable from 1 to 30. New sends wait for capacity; edits, drafts, typing actions, and reactions bypass that queue. Sends receiving 429 use bounded `retry_after` retries and report failure if delivery cannot complete. ([#423](https://github.com/xmanrui/dsh-im/pull/423))

- Telegram 过程消息支持 0–60 秒发送间隔和可选编号，窗口内合并为最新进度，结束时先处理待发进度再发送答案；进度占位消息也显示编号，取消后清理待发帧与定时器。默认不节流、不编号。（[#425](https://github.com/xmanrui/dsh-im/pull/425)、[#426](https://github.com/xmanrui/dsh-im/pull/426)）
  Telegram thinking traces support a 0–60-second cadence and optional numbering. Bursts coalesce to the latest progress, pending progress settles before the final answer, and placeholder progress is numbered too. Cancellation clears pending frames and timers. Pacing and numbering are off by default. ([#425](https://github.com/xmanrui/dsh-im/pull/425), [#426](https://github.com/xmanrui/dsh-im/pull/426))

- 新增 Host 消息与设置界面的俄语翻译、客户端俄语语言包及翻译覆盖检查；中文语言标签继续使用中文，俄语使用俄语，其余语言回退到英文，俄语缺失条目先回退英文。（[#438](https://github.com/xmanrui/dsh-im/pull/438)、[#439](https://github.com/xmanrui/dsh-im/pull/439)、[#440](https://github.com/xmanrui/dsh-im/pull/440)）
  Added Russian Host messages, settings translations, a client language pack, and dictionary coverage checks. Chinese locale tags retain Chinese, Russian selects Russian, and other locales fall back to English; missing Russian entries fall back to English first. ([#438](https://github.com/xmanrui/dsh-im/pull/438), [#439](https://github.com/xmanrui/dsh-im/pull/439), [#440](https://github.com/xmanrui/dsh-im/pull/440))

- 同 Host 插件服务 `dshIm` 新增 `createTarget(botId, target)`，消费插件可把已知的会话路由注册成投递目标，注册后即可用 `targetId` 投递并出现在设置页目标列表；已存在的 `targetId` 以 `target-conflict` 拒绝。
  The same-Host `dshIm` service now exposes `createTarget(botId, target)`, so a consumer plugin can register a known conversation route as a delivery target; the target is then addressable by `targetId` and listed in the settings panel. An existing `targetId` is rejected with `target-conflict`.

### Fixed / 修复

- 修复绑定 DS Bot 的飞书私聊提问与回答续跑同步，支持 Host 提问及 DS Bot 的待回答卡片，重启后恢复未答问题；桌面端和 IM 端先答者生效，绑定不明确时提示回到桌面回答。（[#428](https://github.com/xmanrui/dsh-im/pull/428)）
  Fixed question delivery and answer continuation for Feishu private chats bound to DS Bot, including Host questions and pending DS Bot cards recovered after restart. The first desktop or IM answer wins; ambiguous bindings ask the user to answer on the desktop. ([#428](https://github.com/xmanrui/dsh-im/pull/428))
- Telegram 最终答案独立发送，不再只编辑进度占位消息，并在回合结束后清理状态表情；避免最终答案缺少新消息通知及遗留处理中标记。（[#412](https://github.com/xmanrui/dsh-im/pull/412)、[#414](https://github.com/xmanrui/dsh-im/pull/414)）
  Telegram sends final answers as separate messages instead of only editing progress placeholders, and clears status reactions after a turn finishes, avoiding missing new-message notifications and stale processing indicators. ([#412](https://github.com/xmanrui/dsh-im/pull/412), [#414](https://github.com/xmanrui/dsh-im/pull/414))
- 统一识别不同 Host 的缺失会话错误码，恢复失效会话绑定并改进相关命令的错误提示；不将权限错误误判为会话缺失。（[#444](https://github.com/xmanrui/dsh-im/pull/444)）
  Recognize missing-session errors across Host error codes, recover stale session bindings, and improve related command guidance without treating permission failures as missing sessions. ([#444](https://github.com/xmanrui/dsh-im/pull/444))

### Security / 安全

- 将构建锁中的 ip-address 从 10.7.2 更新到 10.7.4，并重新生成 Host 产物，纳入 IPv6 地址解析可能阻塞进程的修复（[GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5)）。保留旧间接依赖锁的已有安装仍需刷新依赖解析。
  Updated build-lock ip-address from 10.7.2 to 10.7.4 and rebuilt the Host artifact with the IPv6 parsing denial-of-service fix ([GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5)). Existing installations retaining old transitive dependency locks must refresh their resolution.

### Notes / 使用说明

- Telegram 语音转写需安装并配置 Host 的语音识别服务，非规范 WAV 转换需本机可用的 ffmpeg；本包不会自动安装 ffmpeg。发送预算是本地节流，不保证完全避免 Telegram 服务端限流。
  Telegram transcription requires a configured Host speech-to-text service; noncanonical WAV conversion requires locally available ffmpeg, which this package does not install. The send budget is local pacing, not a guarantee against Telegram server-side limits.
- 完善完整包名与 Desktop/Web 安装说明。依赖声明、Node.js 要求和 DSH 兼容声明保持不变；升级后重启 Host 并刷新管理页面。
  Clarified the full package name and Desktop/Web installation instructions. Dependency declarations, Node.js requirements, and DSH compatibility declarations are unchanged. Restart the Host and refresh the management page after upgrading.
- 感谢 [@unera](https://github.com/unera) 的 Telegram、俄语及测试贡献，以及 [@wanchun](https://github.com/wanchun) 的 `createTarget` 服务扩展。
  Thanks to [@unera](https://github.com/unera) for Telegram, Russian localization, and test contributions, and [@wanchun](https://github.com/wanchun) for the `createTarget` service extension.

## [5.4.0] - 2026-10-21

### Added / 新增

- 新增独立于投递目标设置的 DS Bot 私聊绑定：已有 IM 私聊可绑定到当前 Host 的 DS Bot，会话随 Bot 切换并同步到桌面；解绑后释放双方占用，保留原有普通会话同步设置。绑定选择器过滤已占用的 Bot 和私聊，并处理并发冲突、会话切换及旧数据迁移。（[#410](https://github.com/xmanrui/dsh-im/pull/410)、[#411](https://github.com/xmanrui/dsh-im/pull/411)）
  Added DS Bot private-chat bindings independent of delivery targets. Existing IM private chats can follow a DS Bot session on the current Host and sync to the desktop. Unbinding releases both sides while preserving ordinary session-sync preferences. Selectors exclude occupied bots and chats, with conflict handling, session rollover, and migration support. ([#410](https://github.com/xmanrui/dsh-im/pull/410), [#411](https://github.com/xmanrui/dsh-im/pull/411))

- Telegram 新增默认及逐群回复规则：关闭、提及或回复、名单内成员提及或回复、所有消息、名单内成员所有消息。可管理已发现的群，或通过群 ID、用户名及支持的公开链接添加群；未配置群维持原有提及或回复行为，私聊不受影响。（[#404](https://github.com/xmanrui/dsh-im/pull/404)）
  Added default and per-group Telegram reply triggers: Off, Mention/reply, Mention/reply from listed senders, All messages, and All messages from listed senders. Manage discovered groups or add groups by ID, username, or supported public links. Unconfigured groups retain mention/reply behavior; private chats are unaffected. ([#404](https://github.com/xmanrui/dsh-im/pull/404))

- 企业微信长任务在流式卡片接近十分钟窗口前自动续接新卡片，静默期间发送进度探测，连续回执拒绝时尝试更换卡片；最终结果发送到最新卡片，续接失败时回退到主动消息。（[#388](https://github.com/xmanrui/dsh-im/pull/388)）
  WeCom long-running tasks rotate streaming cards before their ten-minute window expires, probe progress during quiet periods, and attempt replacement after consecutive rejected acknowledgments. Final results target the newest card, falling back to an active message if rotation fails. ([#388](https://github.com/xmanrui/dsh-im/pull/388))

### Fixed / 修复

- 绑定 DS Bot 的会话优先显示 Bot 头像而非渠道图标，支持形状、颜色及安全的图片头像；设置面板在打开或手动刷新时更新名称和头像，侧边栏在返回窗口时刷新，避免逐行请求及定时轮询，并丢弃过期请求结果。（[#415](https://github.com/xmanrui/dsh-im/pull/415)、[#416](https://github.com/xmanrui/dsh-im/pull/416)、[#417](https://github.com/xmanrui/dsh-im/pull/417)、[#418](https://github.com/xmanrui/dsh-im/pull/418)）
  Bound sessions prioritize DS Bot avatars over channel logos, including shape, color, and safe image avatars. Settings refresh names and avatars on open or manual refresh; the sidebar refreshes on window return without per-row requests or periodic polling. Stale responses are discarded. ([#415](https://github.com/xmanrui/dsh-im/pull/415), [#416](https://github.com/xmanrui/dsh-im/pull/416), [#417](https://github.com/xmanrui/dsh-im/pull/417), [#418](https://github.com/xmanrui/dsh-im/pull/418))

- 飞书提问卡片将选项说明放在选择按钮外并允许换行，改善长选项的显示。（[#407](https://github.com/xmanrui/dsh-im/pull/407)）
  Feishu question cards place option text outside selection buttons and allow wrapping, improving readability for long options. ([#407](https://github.com/xmanrui/dsh-im/pull/407))

- 移除 IM 管理面板的「返回插件详情」按钮及相关导航依赖、样式和翻译，从侧边栏或插件详情进入时统一通过宿主侧边栏切换面板。（[#395](https://github.com/xmanrui/dsh-im/issues/395)）
  Removed the IM management panel's **Back to plugin details** button and its navigation dependency, styles, and translation. Both sidebar and plugin-detail entry points now use the host sidebar to switch panels. ([#395](https://github.com/xmanrui/dsh-im/issues/395))

### Security / 安全

- 将构建锁中的 follow-redirects 从 1.16.0 更新到 1.16.1，并重新生成 Host 产物，纳入跨源重定向凭据头过滤修复（[GHSA-q3jh-wrc6-jgq8](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8)、[GHSA-8r9p-f939-6h3c](https://github.com/advisories/GHSA-8r9p-f939-6h3c)）。已有安装若保留旧的间接依赖锁，仍需刷新依赖解析。
  Updated build-lock follow-redirects from 1.16.0 to 1.16.1 and rebuilt the Host artifact with cross-origin redirect credential-header filtering fixes ([GHSA-q3jh-wrc6-jgq8](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8), [GHSA-8r9p-f939-6h3c](https://github.com/advisories/GHSA-8r9p-f939-6h3c)). Existing installations retaining older transitive dependency locks must refresh their resolution.

### Notes / 使用说明

- DS Bot 绑定要求当前 Host 已安装并启用 DS Bot，且 IM 已存在私聊；不支持群聊或远程 Harness 绑定。Bot 缺失时不会将消息误送到其他会话。Telegram 群规则只能处理机器人实际收到的消息，不支持通过邀请链接解析群；从管理列表移除群不会删除聊天历史。
  DS Bot bindings require DS Bot installed and enabled on the current Host and an existing IM private chat; group chats and remote Harness bindings are unsupported. Missing bots do not redirect messages to unrelated sessions. Telegram rules apply only to messages delivered to the bot; invite links cannot resolve groups, and removing a group from the management list does not delete chat history.
- 依赖声明、Node.js 要求与 DSH 兼容声明保持不变。新增头像素材的第三方许可说明；升级后重启 Host 并刷新管理页面。
  Dependency declarations, Node.js requirements, and DSH compatibility declarations are unchanged. Added third-party notices for avatar assets. Restart the Host and refresh the management page after upgrading.

## [5.3.0] - 2026-10-20

### Added / 新增

- 通用设置新增侧边栏入口「自动／始终显示／始终隐藏」模式。默认未配置渠道时显示，保存至少一个渠道后自动隐藏，删除最后一个渠道后恢复；设置保存后即时生效并在 Host 重启后保留。隐藏入口不会停止机器人，仍可从设置或插件详情打开管理面板。
  Added Automatic / Always show / Always hide sidebar entry modes in General settings. Automatic shows the entry before setup, hides it after at least one channel is saved, and restores it after the last channel is removed. Preferences apply immediately and persist across Host restarts. Bots keep running, and Settings and plugin details still open the management panel.

### Fixed / 修复

- 微信、飞书、钉钉、企业微信、QQ、WhatsApp 的二维码生成失败现在保留脱敏的错误类型、错误码、生成阶段及依赖版本，区分本机图片生成故障与网络故障；失败后可在当前登录流程重试，迟到的失败不会清除新缓存。诊断不包含二维码内容、原始异常文本或堆栈。（[#393](https://github.com/xmanrui/dsh-im/pull/393)）
  QR generation failures for Weixin, Feishu, DingTalk, WeCom, QQ, and WhatsApp now retain sanitized error types, codes, encoding stage, and dependency versions, distinguishing local image generation failures from network errors. Failed renders can retry within the current login attempt, and late failures cannot evict newer cached results. Diagnostics exclude QR contents, raw exception messages, and stack traces. ([#393](https://github.com/xmanrui/dsh-im/pull/393))

- 侧边栏入口改为选择后自动保存并立即生效，移除独立保存按钮；保存失败恢复原选项并提供重试。
  Sidebar entry preferences now save and apply on selection without a separate Save button. Failed saves restore the previous selection and offer Retry.

- 侧边栏入口设置使用独立管理接口并遵循 `rpcAuthority`，修复通过已认证的局域网或域名访问时入口一直隐藏、无法强制显示的问题；TTL 等通用设置接口继续仅限本机。读取设置或渠道配置失败时，仍可选择并保存「始终显示／始终隐藏」，保存失败后保留重试入口。
  Sidebar visibility uses a dedicated management route that follows `rpcAuthority`, restoring the entry and forced visibility settings for authenticated LAN and domain access. General settings such as TTL remain loopback-only. Failed settings or channel configuration reads still allow saving Always show / Always hide, and failed recovery saves retain Retry.

- 启动时默认隐藏侧边栏入口，收到渠道配置及显示设置后才按需显示，避免已配置用户重启时入口先显示再隐藏造成侧栏闪动。读取失败时保持当前状态，设置与插件详情入口仍可访问。
  Keep the sidebar entry hidden during startup until channel configuration and visibility preferences arrive, preventing a temporary entry from shifting the sidebar for configured users. Failed reads retain the current state; Settings and plugin details remain accessible.
- iMessage 渠道在 macOS 26（Tahoe）上会静默跳过收到的消息：系统不再写入 `message.text`，正文只存在于 `message.attributedBody`。消息查询改为同时接受两列，并在 `text` 为空时解码 typedstream 正文；纯附件占位（U+FFFC）仍视为无文本。
  iMessage messages were silently skipped on macOS 26 (Tahoe), where Messages no longer writes `message.text` and stores the body only in `message.attributedBody`. The query now accepts either column and decodes the typedstream body when `text` is empty; attachment-only runs (U+FFFC) still count as no text.

### Security / 安全

- 将构建锁中的 Axios 从 1.19.0 更新到 1.20.0、music-metadata 从 11.14.0 更新到 11.16.0，并重新生成 Host 发布产物，以纳入上游安全修复。更新均在现有依赖声明范围内；已有安装若保留旧的间接依赖锁，仍需更新依赖解析。
  Updated build-lock Axios from 1.19.0 to 1.20.0 and music-metadata from 11.14.0 to 11.16.0, and rebuilt the Host artifact with upstream security fixes. Both updates satisfy existing dependency ranges; existing installations retaining older transitive dependency locks must refresh their resolution.

### Notes / 使用说明

- 感谢 [@zhiqiangme](https://github.com/zhiqiangme) 的侧边栏显示模式贡献（[#398](https://github.com/xmanrui/dsh-im/pull/398)）与 [@hxu129](https://github.com/hxu129) 的 iMessage 修复（[#401](https://github.com/xmanrui/dsh-im/pull/401)）。
  Thanks to [@zhiqiangme](https://github.com/zhiqiangme) for sidebar visibility modes ([#398](https://github.com/xmanrui/dsh-im/pull/398)) and [@hxu129](https://github.com/hxu129) for the iMessage fix ([#401](https://github.com/xmanrui/dsh-im/pull/401)).
- 直接依赖声明、Node.js 要求与 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  Direct dependency declarations, Node.js requirements, and DSH compatibility declarations are unchanged. Restart the Host and refresh the management page after upgrading to load matching Host and client code.

## [5.2.0] - 2026-10-20

### Added / 新增

- 支持 `sidebar.panellist` 的 DSH 宿主新增左侧「IM机器人」入口，与插件详情操作共用主区域管理面板；保留原设置入口和返回插件详情操作，无需安装独立桌面接入。侧栏使用跟随主题颜色及尺寸的单色双对话框图标，顺序设为 10，并在槽位或依赖服务退出时清理对应注册；旧宿主继续使用原设置入口。
  Added an IM bots sidebar entry on DSH hosts supporting `sidebar.panellist`, opening the same main-area management panel as the plugin detail action. Settings and Back to plugin details remain available without installing the separate desktop integration. The sidebar uses a theme-colored, size-aware monochrome speech-bubble icon with order 10 and cleans up registrations when slots or required services disappear; older hosts retain Settings access.

### Fixed / 修复

- 微信文本回复遇到连接级 `network-error` 时，分别等待 400 ms、1,200 ms 后重试，最多尝试三次，同一文本块复用 `client_id`；超时、HTTP 错误和业务拒绝不自动重试，取消后停止后续尝试。感谢 [@chentianhai4](https://github.com/chentianhai4) 的贡献（[#392](https://github.com/xmanrui/dsh-im/pull/392)）。
  Weixin text replies retry connection-level `network-error` failures after 400 ms and 1,200 ms, for up to three attempts with the same `client_id` per chunk. Timeouts, HTTP errors, and provider rejections are not retried, and cancellation stops further attempts. Thanks to [@chentianhai4](https://github.com/chentianhai4) for [#392](https://github.com/xmanrui/dsh-im/pull/392).
- 企业微信 SDK 的警告与错误现写入渠道日志；共享进度更新失败日志可识别原始回执中的 `errcode` / `errmsg`，不再仅输出 `undefined`。感谢 [@lysgithub0302](https://github.com/lysgithub0302) 的贡献（[#387](https://github.com/xmanrui/dsh-im/pull/387)）。
  WeCom SDK warnings and errors are now surfaced in channel logs. Shared progress-update failure logging extracts `errcode` / `errmsg` from raw acknowledgment frames instead of only printing `undefined`. Thanks to [@lysgithub0302](https://github.com/lysgithub0302) for [#387](https://github.com/xmanrui/dsh-im/pull/387).
- 邮件投递重试回归测试改为等待实际重试完成，减少慢速 CI 下短轮询期限导致的误失败，并核对成功投递只执行一次且写入已处理状态。
  The email delivery-retry regression now waits for the retry to complete instead of racing a short polling deadline on slow CI, and verifies single execution and persisted handled state.

### Notes / 使用说明

- 微信服务不保证按 `client_id` 去重：若请求已到达服务端但连接在响应前中断，重试仍可能产生重复消息。本次仅重试连接级错误，不承诺恰好一次投递。
  Weixin does not guarantee deduplication by `client_id`: if a request reaches the service before the connection breaks, a retry may still duplicate the message. This change retries only connection-level failures and does not promise exactly-once delivery.
- npm 依赖、Node.js 要求与 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  npm dependencies, Node.js requirements, and DSH compatibility declarations are unchanged. Restart the Host and refresh the management page after upgrading to load matching Host and client code.

## [5.1.0] - 2026-10-18

### Added / 新增

- 新增 WhatsApp、飞书、Telegram、Discord、Slack、QQ 群消息与附件本地归档，保存实际收到的普通群消息，无需先 @ 机器人；采集本身不调用模型或创建 AI 会话，回复仍遵守原有触发规则与访问设置。群记录独立于机器人、会话和工作区，同一数据目录内按群身份共享；QQ 按应用来源隔离，Discord 线程与父频道分开。
  Added local group-message and attachment archives for WhatsApp, Feishu, Telegram, Discord, Slack, and QQ, including ordinary received messages without a bot mention. Capture does not invoke the model or create AI Sessions, and replies retain existing trigger and access rules. Archives are independent of bots, Sessions, and workspaces and are shared by group identity within one data directory; QQ is application-scoped, while Discord threads are separate from parent channels.
- 新增 `dsh_im_group_history` 与 `dsh_im_group_file` 工具，支持按时间、关键词分页查询当前群消息或文件列表，并读取文件的会话副本。读取权限绑定当前群的实际请求；私聊、Web/CLI、跨群及已结束的请求不能继承群记录权限。
  Added `dsh_im_group_history` and `dsh_im_group_file` tools for paginated time/keyword searches and session copies of archived files. Access is bound to a live request originating from the current group; direct chats, Web/CLI inputs, other groups, and ended requests cannot inherit archive access.
- 通用设置新增全局群聊天记录保留天数，默认 14 天，支持正整数并即时生效；按消息时间滚动保留，查询排除过期数据，启动、每小时及修改设置后清理过期消息与文件。新增中英文群记录设置和使用指南。
  Added a global group-history retention setting, defaulting to 14 days and accepting positive integers with immediate effect. Retention rolls from message timestamps, queries exclude expired data, and startup, hourly, and settings-change sweeps clean up expired messages and files. Added Chinese and English setup and usage guides.

### Changed / 变更

- 飞书扫码新增与补全权限流程申请群普通消息和消息附件读取权限；Slack 应用模板补充普通频道消息订阅。已有应用仍需按平台要求补齐权限或重新授权，详见 [群记录指南](docs/group-history.md)。
  Feishu onboarding and permission repair request ordinary group-message and message-resource access; the Slack app manifest adds ordinary channel-message subscriptions. Existing apps still require platform-side permissions or reauthorization as described in the [group-history guide](docs/group-history.en.md).

### Notes / 使用说明

- 群记录默认自动采集，无逐群开关；仅保存平台实际投递的消息与可下载附件，不回填接入前完整历史，也不保证补齐离线消息、编辑或撤回。归档单文件上限 100 MiB，仍受平台更低限制约束。请在升级前确认群成员知情及所需平台权限。
  Group recording is automatic by default, without per-group switches. Only actually delivered messages and downloadable attachments are saved; full pre-connection history, offline gaps, edits, and deletions are not guaranteed. The archive limit is 100 MiB per file, subject to lower platform limits. Ensure group members are informed and required platform permissions are configured before upgrading.
- 缩短保留期限会清理过期原始记录；延长期限不能恢复已删除内容。AI 会话中的文字、总结和文件副本按各自规则保留，不随群记录期限同步清除。Telegram 文件及 Discord、Slack 真实群验收尚未完成，不将已实现采集路径等同于全平台实测通过。
  Shortening retention removes expired archive originals; extending it cannot restore deleted data. Text, summaries, and file copies already in AI Sessions follow their own retention rules. Live validation of Telegram files and Discord/Slack groups remains outstanding; implemented capture paths do not imply all platforms have passed live acceptance tests.
- npm 依赖、Node.js 要求与 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  npm dependencies, Node.js requirements, and DSH compatibility declarations are unchanged. Restart the Host and refresh the management page after upgrading to load matching Host and client code.

## [5.0.3] - 2026-10-18

### Fixed / 修复

- WhatsApp 群聊仅在被 @ 或回复机器人实际发出的消息时触发，绑定账号本人的普通发言及对其手动消息的回复不再唤醒机器人；自聊保持正常。机器人群消息 ID 随现有状态保存，重启后仍可识别。
  WhatsApp groups now respond only to mentions or replies to messages actually sent by the bot. Ordinary messages from the linked account and replies to its manual messages no longer trigger the bot; self-chat is unchanged. Bot group-message IDs are persisted across restarts.
- 修复临时文件快照目录被系统清理后，后续结果文件发送持续失败的问题：自动重建私有目录并重试一次；初次目录创建失败不再永久缓存失败结果，错误保留底层原因，取消请求不会继续重试。
  Fixed subsequent result-file sends failing after system cleanup removes the temporary snapshot directory. The private directory is recreated and copying is retried once; an initial directory-creation failure no longer stays cached permanently, underlying error causes are preserved, and cancelled requests are not retried.

### Notes / 使用说明

- WhatsApp 保存最近 2,000 条机器人群消息标识，按群区分并跨重启保留。升级前未记录或超出保留范围的旧消息不能用于回复唤醒，请 @ 机器人或回复其新消息；私聊和自聊保持原有行为。中英文说明已同步更新。
  WhatsApp retains the latest 2,000 bot group-message identifiers, scoped to their groups and persisted across restarts. Replies to unrecorded pre-upgrade messages or older messages outside this history do not trigger the bot; mention it or reply to a new bot message instead. Direct and self-chat behavior is unchanged, and both READMEs are updated.
- 依赖与 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  Dependency and DSH compatibility declarations remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client code use the same version.

## [5.0.2] - 2026-10-18

### Fixed / 修复

- 修复 DSH `0.2.1-rc.2` 下 `/session` 绑定已有会话失败并额外创建空白会话的问题。现代 Host 的绑定路径改为读取指定会话并核对工作区，不再通过 `session.create` 恢复；保留原 Session ID、历史、权限、模型和 Agent Preset，以及归档状态。
  Fixed `/session` failing to bind existing Sessions and creating unwanted blank Sessions on DSH `0.2.1-rc.2`. Modern Host adoption now reads the specified Session and validates its workspace instead of using `session.create`, preserving its identity, history, permissions, model, Agent Preset, and archive state.
- 修复企业微信将 `/permission` 和 `/permissionlist` 当作普通消息提交给模型的问题；现接入共享权限命令处理，遵守机器人命令访问限制，并补齐帮助说明。
  Fixed Enterprise WeChat submitting `/permission` and `/permissionlist` as model prompts. They now use the shared permission command handler, enforce bot command access rules, and appear in help.
- 补齐 DSH `0.2.1-rc.2` 下 `/compact`、`/clear`、`/permission` 命令请求的调用方 `peer`，与会话请求共用一个 Host 身份，参数适配重试也保留该身份，并在插件卸载时统一释放。感谢 [@2220545672](https://github.com/2220545672) 在 [#364](https://github.com/xmanrui/dsh-im/pull/364) 中的定位与验证，以及 [@spdw666](https://github.com/spdw666) 指出的命令路径遗漏。
  Added the missing caller `peer` to `/compact`, `/clear`, and `/permission` requests on DSH `0.2.1-rc.2`. Commands and session requests share one Host identity, preserve it during argument adaptation, and release it on plugin unload. Thanks to [@2220545672](https://github.com/2220545672) for the diagnosis and validation in [#364](https://github.com/xmanrui/dsh-im/pull/364), and [@spdw666](https://github.com/spdw666) for identifying the missing command path.

### Notes / 使用说明

- DSH `0.2.1-rc.2` 未注册 `/clear`。本次补齐其请求身份后，会明确提示 Host 不支持并保留当前会话；不会清空上下文或改为新建会话。飞书和企业微信已实测 `/compact`、`/permission workspace-write` 成功，以及 `/clear` 的未支持提示。
  DSH `0.2.1-rc.2` does not register `/clear`. With its caller identity supplied, the bot explicitly reports the unsupported command and preserves the Session; it does not clear context or create a replacement Session. Live Feishu and Enterprise WeChat tests verified successful `/compact` and `/permission workspace-write` execution, plus the unsupported `/clear` response.
- 依赖声明与包内 DSH 兼容声明保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  Dependency and DSH compatibility declarations remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client code use the same version.

## [5.0.1] - 2026-10-18

### Fixed / 修复

- 更新管理页面的 DSH 版本兼容说明：明确 dsh-im `4.39.0` 对应 DSH `0.2.0-rc.2`、dsh-im `5.0.0` 对应 DSH `0.2.1-rc.2`，保留 `4.25.0` 的旧版提示，移除过时的 `4.26.0` / `4.27.0` 提示；同步英文翻译与客户端构建产物。
  Updated the management page's DSH compatibility notes to identify dsh-im `4.39.0` with DSH `0.2.0-rc.2` and dsh-im `5.0.0` with DSH `0.2.1-rc.2`. The legacy `4.25.0` note is retained, obsolete `4.26.0` / `4.27.0` guidance is removed, and English translations and the client bundle are synchronized.

### Notes / 使用说明

- 本次为兼容提示文案修正版，不改变渠道运行逻辑、依赖或包内兼容声明。升级后重启 Host 并刷新管理页面，以加载新版客户端提示。
  This patch updates compatibility guidance only; channel runtime behavior, dependencies, and package compatibility declarations remain unchanged. Restart the Host and refresh the management page after upgrading to load the updated client guidance.

## [5.0.0] - 2026-10-18

### Added / 新增

- Telegram、Slack、Discord、Matrix、WhatsApp、Email、iMessage 和 QQ 的排队消息新增持久化恢复：进入队列时保存文本与路由信息，重启后重新处理尚未进入提交阶段的消息；已标记提交的消息不自动重放，而是发送中断提示，避免重复执行。感谢 [@ferocknew](https://github.com/ferocknew) 的贡献（[#370](https://github.com/xmanrui/dsh-im/pull/370)）。
  Queued messages in Telegram, Slack, Discord, Matrix, WhatsApp, Email, iMessage, and QQ gain durable recovery. Text and routing data are saved on enqueue; after a restart, entries that have not entered submission are replayed, while entries marked submitted are reported as interrupted instead of being replayed automatically. Thanks to [@ferocknew](https://github.com/ferocknew) for the contribution ([#370](https://github.com/xmanrui/dsh-im/pull/370)).

### Fixed / 修复

- 修复旧会话引用已移除模型时，WhatsApp、Discord 等渠道停在「正在处理」并让后续消息等待超时的问题。共享回复追踪从持久化消息队列的取出记录确认早期失败归属，及时提示模型不可用并释放聊天队列；已留下的超时补发记录也能识别这类失败并结束等待。
  Fixed WhatsApp, Discord, and other channels waiting for a timeout when an existing session references a removed model. Shared reply tracking now correlates early failures through durable inbox claims, reports the model error promptly, and releases the conversation queue. Deferred deliveries can also resolve these failures without waiting indefinitely.
- 修复 DSH `0.2.1-rc.2` 下所有渠道因网关请求缺少 `peer` 而在提交消息前失败的问题。共享适配层复用 Host Connection 创建的调用方身份，用于普通调用和流式调用，并在插件卸载时释放；补充全部渠道的回归测试，微信和 QQ 新会话、已有会话已完成真机收发验证。
  Fixed pre-submission failures across all channels on DSH `0.2.1-rc.2` caused by Gateway requests missing `peer`. The shared adapter reuses a Host Connection peer for unary and streaming calls and disposes it on unload. Regression coverage includes every channel; live WeChat and QQ tests verified replies in new and existing sessions.

### Changed / 变更

- 兼容声明更新至 DSH `0.2.1-rc.2`，保留 DSH `0.2.0-rc.2` 的兼容声明；同步更新中英文说明、Trendshift 徽章和企业微信截图。
  The declared DSH target is now `0.2.1-rc.2`, retaining the `0.2.0-rc.2` compatibility declaration. Chinese and English documentation, Trendshift badges, and the WeCom screenshot are refreshed.

### Notes / 使用说明

- 排队恢复仅覆盖上述八个渠道；微信、钉钉、企业微信、企业微信应用和飞书仍使用各自原有队列路径。持久化记录保存在渠道状态文件中，最多保留 200 条，内容包括消息文本和路由元数据，不是附件或富媒体的完整备份。已进入提交阶段的记录不代表已确认执行，收到重启中断提示后请先检查原会话再决定是否重发。
  Queue recovery covers only the eight channels listed above. Weixin, DingTalk, WeCom, WeCom App, and Feishu retain their existing queue paths. Channel state files retain up to 200 entries containing message text and routing metadata, not complete attachment or rich-media backups. A submission marker does not prove execution; check the original session before resending after an interruption notice.
- npm 依赖声明与 Node.js `>=22.19` 要求保持不变。升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  npm dependency declarations and the Node.js `>=22.19` requirement remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client code use the same version.

## [4.39.0] - 2026-10-13

本版本的 Matrix 会话上下文与群聊追问能力来自 [@Dong09](https://github.com/Dong09) 的贡献（[#350](https://github.com/xmanrui/dsh-im/pull/350)），感谢！
Thanks to [@Dong09](https://github.com/Dong09) for the Matrix conversation-context and group follow-up improvements in this release ([#350](https://github.com/xmanrui/dsh-im/pull/350)).

### Added / 新增

- Matrix 渠道接入渠道无关的会话上下文引擎：共享层 `src/channels/shared/conversation/` 新增语义消息、会话路由键编解码、触发规则表、话题根一次注入、回复链解析、环库（burst/recent）环境上下文与上下文装配七个模块；Matrix 运行时按配置启用回复链与话题根注入、同发送者连珠消息与近期窗口作为上下文随触发消息一并送达。上下文条目按共享注入协议 `<dsh_im_context>` 块随提示词前置，Host 在 `agent/pre-step` 将每块拆回独立的插件归因上下文消息：真人的直接提问在会话中保持原样，条目按 event 去重，同一消息被多角色命中只呈现一次（如 `thread-root+reply`）。显式关系优先于环库推断，环库条目仅在被成功使用的一轮消费一次。
  Added a channel-neutral conversation context engine for Matrix: the shared layer gained semantic message, conversation route key codec, trigger rule table, once-per-conversation thread-root injection, reply-chain resolution, ambient burst/recent providers, and context assembly modules. Collected entries ride ahead of the triggering prompt as `<dsh_im_context>` blocks of the shared injected-context grammar, and the Host's `agent/pre-step` splits every block back into its own plugin-sourced context message, so the human's direct question stays verbatim in the Session; entries merge by event id, presenting one message hit by several roles once (e.g. `thread-root+reply`). Explicit relations always win over ambient inference, and ambient entries are consumed only by a successful turn.
- Matrix 机器人新增配置：`threadsMode`（会话分叉策略，默认 `inherit`，可选 `isolate`/`auto`）、`triggerOnReply`（回复触发策略，默认 `never`，可选 `any`/`bot-only`）、`rootContextOnceEnabled`、`replyContextEnabled`、`ambientContextEnabled`、`contextMaxChars`、`replyMaxDepth`、`ambientBurstGapMs`、`ambientRecentWindowMs`、`ambientRecentCount`；话题根、回复链和 burst/recent 环境上下文三个可选采集开关默认关闭。
  Added Matrix bot settings `threadsMode` (thread conversation splitting: default `inherit`, plus `isolate`/`auto`), `triggerOnReply` (reply triggering: default `never`, plus `any`/`bot-only`), `rootContextOnceEnabled`, `replyContextEnabled`, `ambientContextEnabled`, `contextMaxChars`, `replyMaxDepth`, `ambientBurstGapMs`, `ambientRecentWindowMs`, and `ambientRecentCount`; these three optional thread-root, reply-chain, and burst/recent ambient collectors default to off.
- Matrix 群聊提示词现以发送者显示名前缀（`显示名: 内容`）：房间会话按房间共享，前缀让持久化的每轮指明其提问者；名字取房间成员状态的显示名，取不到回退 MXID localpart，私聊、命令与注入块不添加前缀。
  Group prompts now carry the speaker's display name as a prefix (`Name: message`): a room shares one conversation, and the label names whose turn each persisted turn is; the name resolves from the room member state with an MXID localpart fallback, while direct chats, commands, and injected blocks stay unlabelled.
- Matrix 新增房间可见上下文窗口（`visibleContextEnabled`，默认开启）：群聊触发轮最先采集"当前消息列里成员可读的最近内容"——主聊问答、机器人自己的回答、以及未被提及而落下的消息一并可回填给模型，窗口按触发消息所在的消息列过滤（主聊窗口不混入 thread 消息，反之亦然），并以每会话台账防重放；机器人回答从发送出口记录（含流式回答的编辑终帧），不依赖服务器回声 bot 事件；占位回执"正在处理…"不入记录；以占位回执开起的 thread，其话题根不贡献独立条目，占位回答的编辑终态经同列窗口送达。新增配置 `visibleContextWindowMs`（缺省 600000）、`visibleContextLimit`（缺省 8）、`visibleContextChars`（缺省 4000）。
  Added the Matrix room-visible context window (setting `visibleContextEnabled`, on by default): a group turn first collects what members can read in the current message list — earlier questions, the bot's own answers, and dropped unaddressed chatter — so elliptical follow-ups lean on the same readback the client shows; the window filters to the triggering message's own list (the mainline never borrows thread posts, nor a thread from the mainline) with a per-conversation ledger against re-serving. Bot answers are recorded at the send exits, streamed answers included via their final edit frames, without relying on the homeserver echoing bot events back; the pending placeholder is never stored, and a thread opened by such a placeholder contributes no thread-root entry of its own — the edited final body of that answer reaches the model through the same-list room-visible window. New settings `visibleContextWindowMs` (default 600000), `visibleContextLimit` (default 8), and `visibleContextChars` (default 4000).
- Matrix 群聊追问三档语义：同一发送者连续发送的触发消息在发射前经短暂折窗（`coalesceWindowMs`，缺省 450 毫秒）合并为一次发起，连发数条气泡合成一个回合；回合在飞时，该发送者的后续触发消息不再排队等待整条回答、而是 steer 注入在飞回合于模型下一步即读（`autoSteerSameSender` 缺省开启，每回合注入上限 `autoSteerLimit` 缺省 5，超限回落排队，注入文带发言者署名）；不同发送者的消息仍依序排队执行，媒材与合成消息不合并、不注入。
  Added the Matrix three-lane follow-up policy for group chats: consecutive addressed posts from one sender fold into a single dispatch inside a short pre-dispatch window (`coalesceWindowMs`, default 450ms), so a burst split across bubbles becomes one turn; while a turn is in flight, that sender's further posts steer the running turn at its next model step instead of queueing behind the pending answer (`autoSteerSameSender`, on by default; per-turn steer budget `autoSteerLimit`, default 5, over-budget posts fall back to the queue, and steered text carries its speaker label); other senders still queue one voice at a time, and media or composed payloads neither fold nor steer.

### Changed / 变更

- Matrix 群聊触发改为缺省仅提及：`triggerOnReply` 缺省现为 `never`，群聊（消息列与 thread）只有 @ 提及或命令才开口回复；带回复关系但未 @ 的消息一律只记为事实（供后续环境上下文使用）。旧「任何回复即唤醒」形态可经 `triggerOnReply:'any'` 显式恢复；`bot-only` 形态（仅可证实回复 bot 自身消息才唤醒，依赖 bot 事件绑定表）显式开启。私聊不受影响，仍每条消息即答。
  Changed the Matrix room trigger policy to mention-only by default: `triggerOnReply` now defaults to `never`, so rooms and threads wake the bot only through an @-mention or a command, and an unaddressed reply records as a fact for later ambient use. The previous any-reply shape returns through `triggerOnReply:'any'`, and `bot-only` wakes the bot for replies that the bot-event binding table proves address one of its own messages. Direct chats are untouched and still answer every message.
- Matrix 话题会话分叉策略修正：客户端在线程内发送时自动附着的成员声明关系（回退的 `m.in_reply_to`）不再参与会话选择——线程内消息一律分叉该话题的独立会话；真人回复主聊消息开起的话题仍继承被回复消息所在会话；回复 bot 自己回答气泡（话题根为 bot 所发）的线程式消息同样分叉独立会话——回答气泡之下的面板自成一个可读的消息列。另修复占位回执泄漏进上下文的两条路径：回复链上溯遇占位回执即截断（占位背后的主聊问题不再进入线程面板的上下文），占位事件在记录面以空文 bot 回执存形（供作者判定与编辑终态归一），同列窗口并将话题根气泡纳入线程式窗口（回答以回复开起线程时其编辑终态虽存于主聊列仍进该线程序列；根气泡是面板之头而非近期消息，不受新鲜度窗口约束，线程再久也恒列窗首）。
  Changed the Matrix thread fork policy: the thread-membership declaration clients attach automatically (the falling-back `m.in_reply_to`) no longer selects a conversation, so posts made inside a thread always fork the thread's own conversation; a genuine reply that opens a thread at a human mainline message still inherits that message's conversation, while a reply to a bot-authored answer bubble (a bot-authored root) likewise forks — the panel under an answer reads as its own message list. Also fixed two leaks of the pending placeholder into context: the reply-chain walk truncates at a placeholder receipt (the mainline question behind a placeholder no longer crosses into the panel above it), the placeholder event keeps a content-free bot receipt in the record (authorship proof and the anchor the final edit frame revises into), and a thread window now includes its root bubble — an answer sent as the reply that opened the thread is stored on the mainline where it was sent yet reads inside the thread's list too, leading the window exempt from the freshness floor as the panel's permanent head.

### Fixed / 修复

- 企业微信命令菜单恢复为六个按钮，移除菜单中的「清空上下文」按钮，避免超过平台卡片按钮数量限制；手动输入 `/clear` 仍可使用。
  The WeCom command menu returns to six buttons by removing the Clear context button, avoiding the platform's card-button limit. The `/clear` text command remains available.
- 修复 Matrix 把线程内的消息路由进房间主会话的问题：插件此前只识别自身发送端使用的嵌套关系格式；按 Matrix 协议，回复目标位于顶层的 `m.in_reply_to` 或新格式 `m.relates_to`（`rel_type` 为 `m.reply`），`is_falling_back` 标记在 `m.relates_to` 与 `m.in_reply_to` 两处任一出现即表示线程成员声明。按协议标准格式发送、回退目标指向人类话题根的事件因此没有被排除，默认的 `inherit` 策略把消息路由到了主会话。回复目标的提取与回复链的遍历现在同时读取两种格式和两处的标记；测试按协议规定的消息结构新增用例，既有夹具中位置错误的标记移到协议规定的位置。
  Fixed Matrix thread posts routing into the room's mainline conversation: the reader only understood the nested relation form this plugin's own writer emits, while the Matrix spec carries the reply target in the top-level `m.in_reply_to` or the new-form `m.relates_to` (`rel_type: "m.reply"`) and defines `is_falling_back` on both `m.relates_to` and `m.in_reply_to`. A standards-shaped event whose fallback relation points at a human thread root therefore was not excluded as a thread-membership declaration, and the default `inherit` fork routed the post into the mainline. Reply-target extraction and the reply-chain walk now read both relation forms and the marker at either position; tests add the protocol-defined event structures and move misplaced markers in existing fixtures to the specified levels.
- 修复 Matrix 配置存储丢失七个设置字段的问题：`visibleContextEnabled`、`visibleContextWindowMs`、`visibleContextLimit`、`visibleContextChars`、`coalesceWindowMs`、`autoSteerSameSender`、`autoSteerLimit` 保存时未校验也未保留，保存后再加载全部变为未定义，运行时重新采用默认值，关闭房间可见窗口、连发合并和自动插话的设置无法生效。存储现在按各字段的取值范围校验并持久化；测试覆盖关闭值和自定义值的保存与重新加载。
  Fixed the Matrix config store dropping seven settings fields: `visibleContextEnabled`, `visibleContextWindowMs`, `visibleContextLimit`, `visibleContextChars`, `coalesceWindowMs`, `autoSteerSameSender`, and `autoSteerLimit` were neither validated nor preserved on save, so they came back undefined after a reload and the runtime silently fell back to their enabled defaults — turning the room-visible window, burst folding, or auto-steering off could not take effect. The store now validates each field against its bounds and persists it; tests cover saving, reloading, and rejecting invalid values.
- 修复 Matrix 普通文字发送路径把机器人回答记录成空文本的问题：发送出口传给记录函数的是分块后的对象（含 `markdown` 与 `plain` 两个属性），而记录函数只接受字符串；流式回复初始化失败、回退为普通发送时，回答已成功发出，近史簿中的正文却是空字符串，后续窗口无法读回。发送出口现在传入实际发送的正文；测试覆盖普通发送、流式回退和分块余量的记录。
  Fixed the plain-text send path recording bot answers with an empty body: the send exit passed the prepared chunk object (`{ markdown, plain }`) to the recorder, which accepts strings only, so when a streamed reply failed to initialize and the turn fell back to plain delivery, the answer left the room while the room-visible store held an empty string no later window could read back. The send exit now passes the actually delivered body string; tests cover plain delivery, the streamed-delivery fallback, and multi-chunk remainders.
- 修复 Matrix 连发合并时第一条消息重复注入为房间可见上下文的问题：合并以最后一条消息为触发消息，附带用于去重的标识却取 `open.members.slice(1)`，漏掉第一条、反而包含最后一条；两条同发送者的消息在合并窗口内到达时，输入中同时包含第一条消息的房间可见上下文和合并后的正文。去重标识现在包含除最后一条以外的全部成员；测试断言合并成员不会再次出现在注入的上下文块中。
  Fixed the first message of a coalesced same-sender burst resurfacing as room-visible context: the fold dispatches the last member as the trigger but built the extra deduplication ids with `open.members.slice(1)`, dropping the first member and keeping the last, so a two-message burst reached the model with the first message's room-visible context alongside the merged body. The deduplication set now carries every member id except the trigger, and a test asserts no folded member reappears inside the injected context blocks.
- 修复 Matrix 群聊进程重启后已注入过的上下文再次注入的问题：「每事件每会话只注入一次」的台账与会话世代此前只存于进程内存、不落实盘，重启即勾消账失、世代清零——列根招呼之类的条目会随重启后的首问再次进入上下文，模型记录里同一段文字出现两遍；非首世代的老回答于重启后也会被再读一次。注入台账与世代计数现与近史簿同存，重启后的进程不再把该会话已经见过的料重发；`/new` 仍清账并递进世代，新会话照旧把前代气泡读回一次。归属钉机制上线之前所记的 bot 老气泡，于装载时按其本列路由补钉，自我答案守卫于重启后重新认得 bot 自己的旧话并保持退休。
  Fixed the Matrix room re-serving already-delivered context after a process restart: the per-conversation injection ledger and the session generation counter lived only in process memory, so a restart wiped both — the column's greeting and other head bubbles entered the first post-restart prompt once more, duplicating text the model's transcript already carried, and older-generation answers could be read back once as well. The ledger and the generation counter now persist beside the room record, a restarted process re-offers nothing its conversation has already been shown, and `/new` still clears the ledger and bumps the generation so a successor session reads the predecessor's bubbles back once. Bot bubbles recorded before the provenance stamp existed are stamped at store load from their own room and thread route, so the self-answer guard recognizes the bot's old own words across a restart and keeps them retired.
- 修复 Matrix 群聊中一场会话把自己产出的回答再次注入其下一轮提示词的问题：回答文本本已在该会话的记录之中，再作为房间可见上下文块注入即成重复，既耗提示额度，亦偏离窗口"只补会话所不知"的初衷。发送出口发出的气泡现记录产出它的会话键与当时的会话世代：该会话的窗口不再注入当前会话产出的回答；其他会话读取这些气泡不受影响，回复开起的话题面板仍显示其根回答气泡；在飞注入的补充消息亦随其回合收账，此后不再注入；`/new` 清除台账后会话世代递进，新会话可以重新读到旧会话的回答。
  Fixed a Matrix conversation re-reading its own answers into its next prompt: the delivered text already sits in that session's transcript, so serving it again as room-visible context duplicated content and spent the prompt budget beyond the window's intent to supply only what a session cannot know. Bubbles leaving the send exits now record the conversation and the session generation that produced them, and that conversation's window no longer injects what its current session delivered. Other conversations keep reading these bubbles unchanged — the answer bubble a thread was opened under still leads that panel's window — a steered in-flight follow-up retires with its turn, and after `/new` clears the ledger the generation bump lets the fresh session read the previous session's answers once more.
- 修复 Matrix 群聊中会话经消息引用再次读入自己回答的缺口：同列窗口的自我答案守卫此前只护住近史回填一路，触发消息以引用关系指向本会话当前世代产出的回答气泡时（服务器能解析出正文的整发气泡），该气泡仍会沿回复链注入为上下文条目，同一段话第二次进入提示词。回复链节点现按发送出口记录的归属会话与会话世代判定，本会话当前世代之所出者不再随引用链注入，与窗口同判据；`/new` 后新会话引用旧会话的回答，仍可将其读回一次。
  Fixed the last road through which a Matrix conversation could read back its own answer: the self-answer guard stood only on the room-visible backfill lane, so a trigger quoting one of the conversation's own freshly sent bubbles — the whole-send shape whose body the homeserver resolves — carried that text in once more as a reply-chain entry. Reply-chain nodes now consult the owning conversation and session generation recorded at the send exits, the same proof the window applies, while a successor session under the bumped generation still reads a quoted previous answer once.
- 修复群聊中机器人等待「精准批准/拒绝」决定时，消息发送人改提新需求会被无限卡住的问题：群聊中 @ 提及的消息在房间仅等待审批决定、且文本不是审批决定词（批准/同意/拒绝/不同意/yes/no）时，不再被审批队列吞没并只重发决定指引，而是安全拒绝该待审批并立即作为新回合处理该消息，房间随即收到拒绝回执与「先回应新请求」通知；待决的是提问时行为如常——提问人本人的 @ 文本仍按答案提交（自由文本原样送达模型），其他成员的消息仍依序排队，私聊的决定与回答路径、提问自身的安全取消以及命令出口（如 `/stop`、`/new`）均不受影响。
  Fixed a pending approval freezing the room when its sender changes their mind instead of deciding: in group chats, an @-addressed message that is no exact approve/reject token (批准/同意/拒绝/不同意/yes/no) while the room waits on an approval alone is no longer swallowed by the approval queue with only a re-sent decision prompt; the waiting tool call is safely rejected and the message runs at once as its own turn, announced by the rejection receipt plus a moved-on notice. A pending question keeps its established flow — the asking actor's @ text still submits as the answer (free-form text reaches the model verbatim), other members still queue one voice at a time, and direct chats, the question's own safe cancellation, and command exits such as `/stop` and `/new` are untouched.
- 修复 Matrix 主时间线人类消息的真实回复开起话题时另起会话的问题：客户端以“回复消息即在该消息上开话题”的形式发出的回复（话题根即被回复消息）现按配置默认继承被回复消息所属的房间主会话；机器人回答下的话题和回退关系声明的话题内继续消息仍使用话题独立会话。始终隔离的旧行为可经 `threadsMode:'isolate'` 保留。
  Fixed a genuine Matrix reply opening a new conversation at a human-authored mainline message: a client's reply-to-message event whose thread root is the replied-to message now inherits that message's conversation under the default thread mode while threads under bot answers and in-thread posts carrying fallback membership relations keep separate thread conversations. The previous fork-always behavior remains available through `threadsMode:'isolate'`.
- 修复话题内的普通继续发言被当作真实回复处理的问题：客户端在线程内发送消息时自动附上的回退关系（`m.in_reply_to.is_falling_back`）按 Matrix 规范是“线程成员声明”而非真人回复，此前被计入回复目标，导致线程内每条消息都把话题根及其回复链作为上下文重复前置（同一条旧消息每轮都出现）。回复链采集、回复触发分类与回复记录现只认真实回复关系；回退关系不再参与 `inherit` 会话选择，线程内继续发言使用话题独立会话。另外，同一会话内已作为上下文注入过的事件（回复链或话题根条目）此后不再重复注入（台账与近史簿同存，`/new` 即清除；重启亦不重发已呈现之料）。
  Fixed ordinary posts inside a thread being treated as genuine replies: the falling-back relation (`m.in_reply_to.is_falling_back`) that clients attach when sending inside a thread is a thread-membership declaration per the Matrix spec, not a human reply, yet it was taken as a reply target so every post in the thread re-attached the thread root and its reply chain as context, surfacing the same old message on every turn. Reply-chain collection, reply-based triggering and recorded reply targets now honour genuine reply relations only, while the `inherit` policy no longer uses fallback membership relations to select a conversation, and in-thread continuation stays in the thread's own conversation. Additionally, an event already injected as collected context (reply-chain or thread-root entry) into a conversation is not injected again (the ledger persists beside the room record and is cleared by `/new`; a restart re-serves nothing already shown).

### Notes / 使用说明

- Matrix 默认仅由群聊提及或命令触发；房间可见上下文窗口和同发送者自动插话默认开启，连发合并窗口为 450 毫秒。话题根、回复链和 burst/recent 环境上下文三个可选采集开关默认关闭。升级前可按需检查这些配置。
  Matrix group chats trigger on mentions or commands by default. The room-visible context window and same-sender automatic steering default to on, with a 450 ms coalescing window. The optional thread-root, reply-chain, and burst/recent ambient collectors default to off. Review these settings as needed when upgrading.
- 依赖声明与 DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  Dependency declarations and declared DSH `0.2.0-rc.2` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client code use the same version.

## [4.38.2] - 2026-10-13

### Fixed / 修复

- 飞书双向同步不再无限重试已过期的镜像卡片：识别平台的过期拒绝，清理超过 14 天的恢复快照，并为恢复失败设置可跨重启保留的 20 次上限。每条记录独立调度，执行前重新读取状态，避免旧定时任务恢复已删除记录或覆盖较新的快照；现有卡片与纯文本兜底保持不变。（[#352](https://github.com/xmanrui/dsh-im/issues/352)）
  Feishu bidirectional sync stops endlessly retrying expired mirror cards. It recognizes provider expiry rejections, retires recovery snapshots older than 14 days, and persists a 20-failure recovery limit across restarts. Each record retries independently and rereads current state before running, preventing stale timers from resurrecting deleted records or overwriting newer snapshots. Existing card and plain-text fallbacks remain unchanged. ([#352](https://github.com/xmanrui/dsh-im/issues/352))
- Harness 消息失败明确区分准备会话、准备消息、建立交互通道、提交消息和等待结果等阶段，并标明「未提交／已确认接收／提交结果未知」。交互通道 30 秒未就绪时明确提示消息尚未提交；已尝试提交但结果不确定时提示先到 DSH 查看，避免立即重复发送。
  Harness message failures distinguish session preparation, prompt preparation, interaction setup, submission, and result waiting, with explicit not-submitted, accepted, or unknown submission states. A 30-second interaction-setup timeout clearly reports that no prompt was submitted; uncertain post-submission failures advise checking DSH before resending.
- 管理页面、中英文提示、复制诊断和日志补齐失败阶段、提交状态、连接尝试次数、最近连接失败原因及运行环境信息。诊断字段使用白名单，关联标识仅进入本地日志；为每次请求保留独立上下文，不污染共享错误，也不改变取消与既有重试行为。
  Management UI, bilingual messages, copied diagnostics, and logs now include failure stage, submission state, connection-attempt count, last connection failure, and runtime information. Fields are allowlisted, correlation identifiers stay in local logs, and request-specific context does not mutate shared errors or alter cancellation and existing retry behavior.

### Performance / 性能优化

- 同一 Host 的本地 IM 客户端共享经过校验的模型目录缓存（30 秒），合并并发读取并为调用者返回独立副本；单个调用取消不影响其他调用。保存模型设置时强制重新校验目录，Host 释放时清理缓存；远程 HTTP 客户端不共享此缓存。（[#349](https://github.com/xmanrui/dsh-im/issues/349)）
  Local IM clients on the same Host share a validated model catalog for 30 seconds, coalesce concurrent reads, and receive independent copies. Cancelling one reader does not cancel peers. Saving model settings forces fresh validation, Host disposal clears the cache, and remote HTTP clients do not share it. ([#349](https://github.com/xmanrui/dsh-im/issues/349))

### Notes / 使用说明

- 依赖声明与 DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端诊断逻辑。
  Dependency declarations and declared DSH `0.2.0-rc.2` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client diagnostics use the same version.

## [4.38.1] - 2026-10-12

### Fixed / 修复

- 修复双向 Session 同步中助手最终答复的 Markdown 丢失问题，按各 IM 渠道能力发送富文本、原生 Markdown 或保留完整正文的纯文本；用户消息回显仍为纯文本。长消息按渠道限制分片并补齐代码围栏，新增格式降级仅针对明确被拒绝的分片，不重发成功分片或为不确定结果新增重试；飞书保留原有镜像卡与纯文本兜底。（[#339](https://github.com/xmanrui/dsh-im/issues/339)）
  Bidirectional Session sync preserves Markdown in final assistant answers using each IM channel's rich text, native Markdown, or full-text fallback, while user echoes remain plain text. Long messages respect channel limits and repair code fences. New format fallbacks target only explicitly rejected chunks, without replaying successful chunks or adding retries for uncertain outcomes. Feishu retains its existing mirror cards and plain-text fallback. ([#339](https://github.com/xmanrui/dsh-im/issues/339))
- 企业微信机器人将引用消息中的图片与当前消息图片一同送入模型，保留图片来源和序号提示；引用图片缺失时明确说明并提示重新发送。本地命令仍不下载引用图片，现有权限、预取队列及图片输入限制保持不变。（[#345](https://github.com/xmanrui/dsh-im/issues/345)）
  WeCom bots pass quoted images alongside directly attached images to the model, identifying their source and position. Missing quoted images are explicitly reported with a resend request. Local commands do not download quoted images, and existing permissions, prefetch queues, and image-input limits remain unchanged. ([#345](https://github.com/xmanrui/dsh-im/issues/345))
- 客户端时区无法解析、为空或读取异常时省略可选时区字段，避免普通排队与插话请求被网关拒绝；网关输入校验错误归入协议错误，便于诊断。
  Queue and steer requests omit the optional client time zone when it is unresolved, empty, or throws, preventing gateway input rejection. Gateway input-validation failures are classified as protocol errors for clearer diagnostics.
- 主动投递不再将明确未发送、失败或结果未知的返回值误判为成功；微信长消息分片投递在失败时停止后续分片，并保留安全的分片诊断信息。
  Proactive delivery no longer treats explicit non-delivery, failure, or unknown outcomes as success. Weixin long-message delivery stops remaining chunks on failure and retains safe chunk diagnostics.

### Changed / 变更

- 中英文插件名称统一附加 `(dsh-im)`，同步更新说明文档与截图。
  Localized plugin names consistently include the `(dsh-im)` suffix, with refreshed documentation and screenshots.

### Notes / 使用说明

- 双向同步范围仍为当前 Host 的已绑定私聊，不扩展到群、话题或远程 Host；WhatsApp 仅转换常见格式，复杂结构保留原文。
  Bidirectional sync remains limited to bound private chats on the current Host, without adding groups, topics, or remote Hosts. WhatsApp converts common formatting conservatively and preserves unsupported complex structures literally.
- 依赖声明与 DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端代码。
  Dependency declarations and declared DSH `0.2.0-rc.2` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client code use the same version.

## [4.38.0] - 2026-10-09

### Added / 新增

- 飞书机器人「更多设置 → 通用」新增独立的「展开思考过程」和「展开工具摘要」开关。设置按机器人持久化，更新时无需重连，普通回复与双向同步的实时过程卡使用同一偏好；默认思考过程收起、工具摘要展开。（[#326](https://github.com/xmanrui/dsh-im/issues/326)）
  Feishu bots add independent “Expand thinking process” and “Expand tool summaries” switches under More settings → General. Preferences persist per bot and update without reconnecting, applying to live process cards for both ordinary replies and bidirectional Session sync. Thinking stays collapsed and tools expanded by default. ([#326](https://github.com/xmanrui/dsh-im/issues/326))

### Fixed / 修复

- 待处理审批默认在一小时后自动拒绝，不再无限占用队列或留下 Web 端审批。拒绝提交失败时保留审批状态并退避重试、明确提示尚未确认；已在提交的人工决定优先，过期后不再接受新的批准。感谢 [@luochen211](https://github.com/luochen211) 的贡献（[#319](https://github.com/xmanrui/dsh-im/pull/319)）。
  Pending approvals now default to automatic rejection after one hour instead of indefinitely occupying the queue or leaving shared Web approvals pending. Failed rejection submissions retain state, retry with backoff, and clearly report the unconfirmed outcome. An already-submitting human decision takes precedence, and expired approvals accept no new allow decision. Thanks to [@luochen211](https://github.com/luochen211) ([#319](https://github.com/xmanrui/dsh-im/pull/319)).
- Matrix 加密引擎停止时先等待房间密钥请求及其持久化任务完成，再释放加密会话；后台密钥请求失败被捕获并记录，避免关闭阶段的异步任务竞争。（[#337](https://github.com/xmanrui/dsh-im/pull/337)）
  Matrix crypto shutdown drains room-key requests and their persistence tasks before freeing crypto sessions. Background key-request failures are caught and logged, preventing shutdown races. ([#337](https://github.com/xmanrui/dsh-im/pull/337))

### Changed / 变更

- 简化机器人通用设置，消息处理模式和飞书面板开关改为修改后自动保存；保存期间避免重复提交，失败时恢复已保存值并显示错误。飞书两个过程卡开关以统一布局展示。
  Bot General settings are streamlined: message mode and Feishu panel switches save automatically on change, block duplicate submissions while saving, and restore the saved value with an error on failure. Both Feishu process-card controls share a consistent layout.
- 插件图标调整为更粗的蓝绿圆环，并更新文档截图。
  The plugin icon now uses thicker blue and green rings, with refreshed documentation screenshots.

### Notes / 使用说明

- 面板展开偏好仅影响飞书实时过程卡；已完成、已停止和分片封存的卡片仍自动收起过程详情，不会改变原生 CoT 或分步消息的展示模式。
  Panel expansion preferences apply only to Feishu live process cards. Completed, stopped, and sealed overflow cards still collapse process details; native CoT and discrete step-post modes remain unchanged.
- 依赖声明与 DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端设置。
  Dependency declarations and declared DSH `0.2.0-rc.2` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client settings use the same version.



## [4.37.0] - 2026-10-07

### Added / 新增

- 全部 13 个聊天渠道新增每个机器人独立的「排队／插话」设置，入口为「更多设置 → 通用」，默认排队。插话模式复用现有 `/steer` 权限、任务归属与补充指令机制；普通纯文字可在当前任务的下一步读取，并提供排队或提交回执。（[#314](https://github.com/xmanrui/dsh-im/issues/314)、[#115](https://github.com/xmanrui/dsh-im/issues/115)）
  All 13 chat channels add a per-bot Queue/Steer setting under More settings → General, defaulting to Queue. Automatic steering reuses `/steer` permissions, task ownership, and instruction submission for ordinary plain text, with queue or submission receipts. ([#314](https://github.com/xmanrui/dsh-im/issues/314), [#115](https://github.com/xmanrui/dsh-im/issues/115))

- 新增跨渠道 `/clear` 命令，清空当前会话的模型上下文，同时保留 Session 绑定和历史记录；同步更新帮助、菜单与中英文提示。感谢 [@luochen211](https://github.com/luochen211) 的贡献（[#320](https://github.com/xmanrui/dsh-im/pull/320)，解决 [#318](https://github.com/xmanrui/dsh-im/issues/318)）。
  The cross-channel `/clear` command clears model context while retaining the current Session binding and history, with updated help, menus, and bilingual messages. Thanks to [@luochen211](https://github.com/luochen211) ([#320](https://github.com/xmanrui/dsh-im/pull/320), addressing [#318](https://github.com/xmanrui/dsh-im/issues/318)).

### Fixed / 修复

- 修复飞书数字菜单的新会话操作在消息队列中被自身队列误判为忙碌的问题；等待前序消息处理完成后正常切换，仍保留未完成交互保护。
  Feishu numeric new-Session menu actions no longer mistake their own queue entry for a busy task. They run after earlier messages while preserving pending-interaction protection.

### Security / 安全

- 可选图片处理依赖 `sharp` 从 `0.35.4` 升级至 `0.35.5`，更新预编译原生依赖，修复上游 librsvg 内存安全漏洞 [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w)。其他直接依赖声明保持不变。
  Optional image processing dependency `sharp` is upgraded from `0.35.4` to `0.35.5`, updating prebuilt native dependencies to fix the upstream librsvg memory-safety vulnerability [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w). Other direct dependency declarations remain unchanged.

### Notes / 使用说明

- 设置保存后对新消息生效，已排队消息保持原顺序；没有运行任务时正常开始新任务，附件、语音、引用、命令、审批和菜单保持原有处理方式。手动 `/steer` 在两种模式下均可用；AI Office 的任务协议不适用此设置。
  Settings apply to new messages without reinterpreting queued inputs. Idle messages start normally; attachments, voice, quotes, commands, approvals, and menus retain their existing handling. Manual `/steer` works in either mode. AI Office's task protocol is outside this setting's scope.
- `/clear` 不接受参数、图片或文件，运行任务或等待交互时须先处理完毕；Host 不支持时明确提示，不会回退到 `/new` 或解除会话绑定。
  `/clear` accepts no arguments, images, or files and requires active tasks or pending interactions to finish first. Unsupported Hosts receive an explicit notice without falling back to `/new` or clearing the Session binding.
- DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端设置。
  Declared DSH `0.2.0-rc.2` compatibility remains unchanged. Restart the Host and refresh the management page after upgrading so Host and client settings use the same version.

## [4.36.1] - 2026-10-06

### Fixed / 修复

- Harness RPC 失败时保留实际调用方法、进程内 Host API 或 HTTP 调用方式、请求耗时及超时阈值；诊断信息经过健康检查包装、消息错误分类和公开错误转换后仍可用于定位问题。
  Failed Harness RPCs retain the actual method, in-process Host API or HTTP transport, elapsed request time, and timeout threshold. This evidence survives health-check wrapping, message-failure classification, and public error projection for troubleshooting.
- 管理页面的连接错误与消息错误详情补齐 RPC 方法和调用方式，中英文标签、复制诊断内容及日志同步保留这些信息；方法与调用方式使用白名单校验，不透出请求正文、认证信息或未经允许的底层字段。
  Management-page connection and message error details now show RPC method and transport, with Chinese and English labels and matching copied diagnostics and logs. Method and transport values are allowlisted without exposing request payloads, credentials, or unapproved underlying fields.
- 保持现有错误码及调用方取消行为；调用方主动取消时不改写原始错误，也不会因新增诊断而重试请求或切换传输方式。
  Existing error codes and caller cancellation behavior are preserved. Explicit cancellation leaves the original error untouched, and the added diagnostics do not retry requests or switch transports.

### Notes / 使用说明

- 依赖声明与 DSH `0.2.0-rc.2` 兼容声明保持不变；升级后重启 Host 并刷新管理页面，以加载同版 Host 和客户端诊断逻辑。
  Dependency declarations and declared DSH `0.2.0-rc.2` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading so Host and client diagnostics use the same version.

## [4.36.0] - 2026-10-05

### Added / 新增

- Web 与 11 类 IM 渠道共享同一次审批，最先提交的「批准一次」或「拒绝」生效，另一端随即失效；机器人发起的审批沿用原聊天，Web/Host 发起的审批可投递到该 Session 唯一绑定且开启双向同步的私聊。发送和提交时重新校验绑定与访问权限，同一私聊的目标别名合并计算；多个私聊仅发送 Web 处理提醒，不提供永久批准。
  Web and 11 IM channel types can handle the same approval: the first allow-once or reject decision wins and retires the other presentation. IM-originated approvals stay in their original chat; Web/Host approvals may reach the Session's single bound private chat with bidirectional sync enabled. Binding and access checks run before presentation and submission, aliases for the same private chat are deduplicated, multiple private chats receive only a Web reminder, and permanent approval is not offered.
- 同 Host 的 `dshIm` Service 新增 `inboundVersion: 1`、`consumeInbound`、`replyChecked` 和 `historyChecked`。已注册的飞书/Lark 独占消费者可按已认证原消息读取群、附近或原生话题中的有限文本历史；每次重新核验作者、会话及话题路由，显式分页，单次最多检查 20 条平台记录，不支持的记录计入 `omitted`。
  The same-Host `dshIm` Service adds `inboundVersion: 1`, `consumeInbound`, `replyChecked`, and `historyChecked`. Registered exclusive Feishu/Lark consumers can read bounded group, nearby, or native-thread text history anchored to an authenticated source. Every call revalidates author, conversation, and topic routing, explicitly paginates at most 20 provider records, and counts unsupported records as `omitted`.
- 经过校验的 Lark 附近上下文先遍历原消息前后各五分钟内可见、受支持的用户文本，再按可配置的前后消息保底条数补齐稀疏侧（默认前 10／后 5）。新消息不会查询未来区间；每次调用仍有界并重新校验原消息身份。
  Checked Lark nearby context traverses all supported visible human text within five minutes before and after the source, then fills sparse sides to configurable message minima (default 10 before / 5 after). Fresh sources terminate without querying a future range; every call remains bounded and rechecks the authenticated anchor.

- 飞书/Lark 可由同 Host 应用独占接收文本消息，等待应用确认持久化后返回，并按校验过的原消息/话题回复；外部消费模式在释放或重启后不回退到独立 Session。
  Same-Host applications can opt into exclusive Feishu/Lark text intake, acknowledge after durable acceptance, and reply through a checked original-message/topic route. Releasing or restarting an external consumer never falls back to a standalone Session.

### Fixed / 修复

- 群与话题历史读取现在同时识别 SDK 成功响应和 HTTP 拒绝中的权限错误；取消优先于错误映射，不向应用暴露带认证信息的底层 HTTP 错误。
  Checked history reads recognize permission errors in both resolved responses and rejected SDK HTTP responses; cancellation takes precedence and raw authenticated HTTP errors never escape to application callers.

- 独占收件接管与凭据重绑共用配置事务队列；展示设置更新不再被误判为账号变更。应用回调不占用机器人操作队列，断开可取消待处理回调，回调也可读取或回复原消息。
  Exclusive takeover shares configuration serialization with credential rebinding; presentation changes no longer look like account changes. Application callbacks release the bot operation queue so disconnect can cancel them and callbacks can await checked reads or replies.

### Changed / 变更

- DSH 支持基线调整为 `0.2.0-rc.2`，同 Host 连接统一使用现代 Typert Gateway、Session 与 Workspace Controller，不再依赖旧 `apiProxy` 注入入口。
  The declared DSH baseline is now `0.2.0-rc.2`. Same-Host connections use the modern Typert Gateway, Session Controller, and Workspace Controller instead of the legacy injected `apiProxy` entry point.

### Notes / 使用说明

- 共享审批支持微信、飞书、钉钉、企业微信机器人／应用、QQ、Telegram、Slack、Discord、WhatsApp、Matrix；iMessage、邮箱与 AI Office 暂不参与。Slack 接收 Web 审批需 `im:read` 权限，缺少权限时保留 Web 入口；本次发布不会自动修改应用权限。
  Shared approvals support WeChat, Feishu, DingTalk, WeCom bot/app, QQ, Telegram, Slack, Discord, WhatsApp, and Matrix; iMessage, email, and AI Office do not participate. Slack needs `im:read` for Web-originated approvals and retains Web fallback when unavailable; this release does not automatically change application permissions.
- 独占收件由应用显式启用，应用负责授权、去重及持久化；释放或重启不会自动恢复独立 Session。历史读取仅覆盖平台可见的用户文本，群历史可能不包含话题回复，应单独使用 `thread`；读历史不会自动收件、唤醒 Agent 或回复。回复结果未知时应核对外部会话，不要盲目重试。
  Exclusive intake is application opt-in, with authorization, deduplication, and persistence owned by the application; release or restart never silently restores standalone Sessions. History covers provider-visible human text only; chat history may omit topic replies, so use `thread` separately. Reads do not automatically ingest messages, wake an agent, or reply. Reconcile unknown reply outcomes externally rather than blindly retrying.
- 依赖声明保持不变。旧版 DSH 请使用对应历史插件版本；升级后重启 Host 并刷新管理页面。感谢 [@DoodleBears](https://github.com/DoodleBears) 的飞书/Lark 接口贡献（[#313](https://github.com/xmanrui/dsh-im/pull/313)、[#315](https://github.com/xmanrui/dsh-im/pull/315)、[#317](https://github.com/xmanrui/dsh-im/pull/317)）。
  Dependency declarations remain unchanged. Use a corresponding historical plugin release with older DSH versions; restart the Host and refresh the management page after upgrading. Thanks to [@DoodleBears](https://github.com/DoodleBears) for the Feishu/Lark contracts ([#313](https://github.com/xmanrui/dsh-im/pull/313), [#315](https://github.com/xmanrui/dsh-im/pull/315), [#317](https://github.com/xmanrui/dsh-im/pull/317)).

## [4.35.1] - 2026-10-05

### Fixed / 修复

- QQ 正常回复和超时补发只包含最后一次工具调用后的答复正文，避免把“正在查询”等过程文字混入最终答案；保留正文分段、工具错误提示及停止后的部分回复。（[#310](https://github.com/xmanrui/dsh-im/issues/310)）
  QQ replies and deferred deliveries now retain answer text after the last tool call, excluding intermediate progress text while preserving answer paragraphs, tool error notices, and partial replies after stopping. ([#310](https://github.com/xmanrui/dsh-im/issues/310))

- 各渠道统一识别已归档会话，发送前明确提示到 DSH 取消归档或使用 `/new`，不再因归档日志不可读取而误判会话不存在、静默切换绑定。发送期间发生归档、相关内部错误或被阻止的轮次时重新核实归档状态；已被接受的消息会提示可能仍在队列中，避免重复提交。（[#316](https://github.com/xmanrui/dsh-im/issues/316)）
  All channels now recognize archived Sessions and explain how to unarchive in DSH or use `/new` before submitting. Unreadable archived logs no longer cause missing-Session misclassification or silent rebinding. Archive races, related internal errors, and blocked turns trigger a fresh archive check; already-accepted messages warn that they may still be queued to prevent duplicate submissions. ([#316](https://github.com/xmanrui/dsh-im/issues/316))
- 普通被阻止的轮次改为中性状态提示，不再直接断言为当前渠道无法处理的操作；归档诊断保留原请求归属、取消行为和其他网络、模型及附件错误，中英文错误提示同步更新。
  Ordinary blocked turns now use a neutral status notice instead of assuming an action unsupported by the channel. Archive diagnostics preserve request ownership, cancellation, and unrelated network, model, and attachment errors, with updated Chinese and English notices.

### Notes / 使用说明

- QQ 最终正文筛选仅用于正常完成及超时后的补发，不改变工具错误提示、停止后的部分回复或其他渠道的正文行为；本次不会自动取消归档或自动重发已接受的消息。
  QQ final-answer filtering applies to normal completion and deferred delivery, without changing tool-error notices, partial replies after stopping, or other channels' answer behavior. This release does not automatically unarchive Sessions or resubmit accepted messages.
- 依赖声明和 DSH `0.1.7-alpha.1` 兼容性声明保持不变；升级后重启 Host 并刷新管理页面。
  Dependency declarations and declared DSH `0.1.7-alpha.1` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading.

## [4.35.0] - 2026-10-04

### Added / 新增

- 同 Host 的公开 `dshIm` Service 新增可选的飞书 / Lark 群消息投递回执：通过 `receiptVersion: 1` 和 `proactive-receipt-checked` 能力声明识别，调用 `sendChecked(..., { receipt: true })` 可获得经过目标校验的最小消息 ID 和会话 ID。未启用回执时继续返回 `{ sent: true }`，沿用账号指纹、目标摘要及发送前注册状态校验。感谢 [@DoodleBears](https://github.com/DoodleBears) 的贡献（[#308](https://github.com/xmanrui/dsh-im/pull/308)）。
  The same-Host public `dshIm` Service adds opt-in Feishu/Lark group delivery receipts, advertised through `receiptVersion: 1` and `proactive-receipt-checked`. Calling `sendChecked(..., { receipt: true })` returns minimal message and conversation IDs validated against the target. Existing sends retain `{ sent: true }` and account-fingerprint, target-digest, and pre-send registration checks. Thanks to [@DoodleBears](https://github.com/DoodleBears) ([#308](https://github.com/xmanrui/dsh-im/pull/308)).

### Fixed / 修复

- QQ 开启平台「接收所有群消息」后，识别 `GROUP_MESSAGE_CREATE` 中指向当前机器人的 @，不再仅依赖专用 @ 事件。识别信息在 SDK 清理文字前保留，并用于消息、命令、交互回复和输入状态；未 @ 当前机器人的消息不会触发回复，访问策略保持不变。（[#311](https://github.com/xmanrui/dsh-im/issues/311)）
  QQ now recognizes self mentions in `GROUP_MESSAGE_CREATE` when the platform delivers all group messages, rather than relying solely on dedicated mention events. The decision survives SDK text sanitization and applies to messages, commands, interaction replies, and typing status. Messages not addressing this bot do not trigger replies, and access policies remain unchanged. ([#311](https://github.com/xmanrui/dsh-im/issues/311))
- 飞书菜单和工作区选择卡片优先显示 Host 工作区名称，缺少名称时回退目录名；同名工作区增加路径片段区分，长名称缩略，仍冲突时补充序号。路径、回调值和数字选择的快照顺序不变，并兼容旧 Host 的路径列表接口。（[#300](https://github.com/xmanrui/dsh-im/issues/300)）
  Feishu menus and workspace cards prefer Host workspace titles, falling back to directory names. Duplicate labels gain path context, long labels are shortened, and remaining collisions receive numbers. Paths, callback values, and numeric-selection snapshot order remain unchanged, with compatibility for older path-only Host APIs. ([#300](https://github.com/xmanrui/dsh-im/issues/300))
- 插件元数据补齐中英文显示名称「IM 机器人」和「IM bots」。
  Plugin metadata now supplies the localized display names “IM 机器人” and “IM bots”.

### Changed / 变更

- README 更新 Token 赞助说明，并明确项目由社区开发者独立开发与维护。
  README sponsorship information is updated and clarifies independent community development and maintenance.

### Notes / 使用说明

- 回执仅证明平台接受请求，不代表消息已送达或被阅读。发送后的回执缺失或与目标不符时返回 `send-result-unknown`，调用方应保留结果未知状态，不要自动重试；本次未新增入站消费、调度或重试机制。详见[回执接口说明](https://github.com/xmanrui/dsh-im/blob/v4.35.0/docs/checked-proactive-receipts.md)。
  Receipts prove platform acceptance, not delivery or human read status. Missing or mismatched receipts after dispatch raise `send-result-unknown`; callers must retain an unknown outcome and must not automatically retry. This release adds no inbound consumer, scheduler, or retry mechanism. See the [receipt contract](https://github.com/xmanrui/dsh-im/blob/v4.35.0/docs/checked-proactive-receipts.md).
- 依赖声明和 DSH `0.1.7-alpha.1` 兼容性声明保持不变；升级后重启 Host 并刷新管理页面。
  Dependency declarations and declared DSH `0.1.7-alpha.1` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading.

## [4.34.2] - 2026-10-03

### Fixed / 修复

- 飞书会话同步复用现有请求期限，为卡片创建、更新、封存和主动文字投递设置有限等待；SDK 请求持续挂起时进入原有失败与文字兜底路径，后续轮次可以继续，停止运行时也会释放当前等待。（[#294](https://github.com/xmanrui/dsh-im/issues/294)）
  Feishu session sync now reuses the existing request deadline to bound card creation, updates, sealing, and proactive text delivery. Hanging SDK requests enter the existing failure and text fallback paths so later turns can continue, and stopping the runtime releases pending waits. ([#294](https://github.com/xmanrui/dsh-im/issues/294))
- 机器人「更多设置」页签在空间不足时显示左右滚动按钮，切换页签及调整容器宽度时自动保持选中项可见，并支持方向键与 Home / End 导航。（[#303](https://github.com/xmanrui/dsh-im/issues/303)）
  Bot settings tabs now show scroll buttons when space is limited, keep the selected tab visible when switching tabs or resizing the container, and support arrow-key and Home / End navigation. ([#303](https://github.com/xmanrui/dsh-im/issues/303))

- 消息失败诊断区分请求超时与网络连接错误，跨 Host RPC 保留经过筛选的连接诊断信息；已知业务错误、主动取消和投递结果未知仍保留各自语义。错误提示提醒先检查会话记录，避免在结果不确定时立即重复发送。
  Message failure diagnostics distinguish request timeouts from network errors and preserve allowlisted connection evidence across Host RPC. Known business errors, deliberate cancellation, and uncertain delivery retain their own semantics. Hints recommend checking conversation history before resubmitting when the outcome is uncertain.

### Changed / 变更

- 新建飞书和 QQ 机器人默认允许所有用户在私聊和群聊中对话及执行内置命令；可在访问设置中改为白名单或关闭普通用户命令权限。已有机器人的已保存策略和旧配置迁移逻辑保持不变。
  New Feishu and QQ bots default to allowing all users to chat and run built-in commands in direct and group conversations. Access settings can restrict them to allowlists or disable ordinary-user commands. Existing saved policies and legacy configuration migration remain unchanged.

### Notes / 使用说明

- 新建机器人默认权限更开放，请按实际使用范围检查访问设置。飞书 SDK 请求超时只保证本地等待结束，不保证平台侧操作已取消；遇到超时或网络错误，请先核对聊天记录再决定是否重试。
  New bots have more permissive defaults; review access settings for the intended audience. A Feishu SDK timeout bounds local waiting but does not guarantee cancellation on the provider side. Check chat history before retrying after a timeout or network error.
- 依赖声明和 DSH `0.1.7-alpha.1` 兼容性声明保持不变；升级后重启 Host 并刷新管理页面。
  Dependency declarations and declared DSH `0.1.7-alpha.1` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading.

## [4.34.1] - 2026-10-02

### Fixed / 修复

- Discord 通过已认证的应用信息确认个人应用所有者或团队所有者，并接入现有所有者访问豁免：已确认的所有者可在私聊和群聊中访问机器人、执行命令，不受普通用户白名单和命令开关限制。身份仅在正常启动、重连或凭据绑定时查询，成功保存后才用于运行时策略；查询失败保留已保存身份，不阻止机器人启动，也不会把团队其他成员或机器人自身视为所有者。（[#296](https://github.com/xmanrui/dsh-im/issues/296)）
  Discord now resolves the personal application owner or team owner from authenticated application metadata and applies the existing owner exemption. Confirmed owners can access the bot and run commands in direct and group chats regardless of ordinary-user allowlists or command switches. Identity is queried only during normal startup, reconnect, or credential binding and applied only after persistence succeeds. Lookup failures retain the saved identity without blocking startup; other team members and the bot itself are not treated as owners. ([#296](https://github.com/xmanrui/dsh-im/issues/296))
- 飞书保存访问策略时校验当前启用的私聊和群聊白名单，拒绝填入当前机器人自身的 Open ID，并返回中英文错误提示；校验失败不会写入或替换已有策略。开放模式下未启用的历史白名单保留，方便恢复访问。
  Feishu rejects its own bot Open ID in active direct-message or group allowlists, with localized save errors. Validation failures leave the existing policy untouched. Inactive historical allowlists remain available when switching back to open mode to recover access.
- 飞书被访问策略拒绝的消息、语音识别结果和卡片操作记录统一的拒绝原因日志，仅包含机器人标识、会话类型和原因，不记录用户身份或消息正文。
  Feishu consistently logs access-policy refusals for messages, transcribed voice input, and card actions using only the bot identifier, conversation type, and reason, without user identities or message content.

### Changed / 变更

- 访问设置补充已确认所有者的权限说明、飞书用户 Open ID 填写提示及 QQ 私聊／群聊身份边界说明，并同步英文文案；新增跨渠道所有者与普通用户隔离回归，修复 Matrix 测试清理临时目录前未等待历史写入的问题。
  Access settings clarify confirmed-owner privileges, Feishu user Open IDs, and QQ direct/group identity boundaries in Chinese and English. Added cross-channel owner/isolation regressions and fixed Matrix test cleanup to wait for pending room-history writes.

### Notes / 使用说明

- 所有者豁免仅适用于接入流程或平台认证确认的身份；飞书仅配置通配符时不会推断所有者，QQ 群聊必须匹配已确认身份，其他用户继续遵守原访问策略。Discord 升级后重启或重连即可尝试补齐身份，无需修改已有白名单；可选身份查询最长等待 5 秒，失败时不会自动放开访问。
  Owner exemptions require identities confirmed during connection setup or by the platform. Wildcard-only Feishu configurations do not identify an owner, QQ groups require a matching confirmed identity, and other users remain subject to their existing access policy. Restart or reconnect Discord after upgrading to attempt owner discovery without changing allowlists. The optional lookup has a five-second timeout and does not open access on failure.
- 依赖声明和 DSH `0.1.7-alpha.1` 兼容性声明保持不变；升级后重启 Host 并刷新管理页面。
  Dependency declarations and declared DSH `0.1.7-alpha.1` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading.

## [4.34.0] - 2026-10-01

### Added / 新增

- 飞书和 QQ 新增 `/permission`、`/permissionlist`，可查看并通过序号或完整 ID 一步切换当前会话权限。序号绑定最近一次列表及会话，沿用 15 分钟快照；沙箱与审批联动由 Host 处理，运行中的任务也能响应。（[#280](https://github.com/xmanrui/dsh-im/issues/280)）
  Feishu and QQ add `/permission` and `/permissionlist` to view and switch current-session permissions by number or full ID in one step. Numbers retain the displayed list and session for 15 minutes; the Host applies sandbox and approval changes, including during a running turn. ([#280](https://github.com/xmanrui/dsh-im/issues/280))

### Fixed / 修复

- Telegram 关闭思考过程留痕时，私聊复用群聊的占位消息编辑流程，避免 Rich Draft 在 Android 上占用发送入口；`/stop`、`/steer` 和普通追加消息沿用原有处理。最终答案保留在占位消息位置，富文本、长答案拆分和附件保持现有投递机制；最终编辑返回明确的“内容未变化”时视为已送达，避免重复发送或降级格式。（[#276](https://github.com/xmanrui/dsh-im/issues/276)）
  With thinking traces off, Telegram private chats now reuse the group's editable placeholder flow, avoiding Rich Drafts that block the Android composer. `/stop`, `/steer`, and ordinary follow-ups retain their existing handling. Final answers stay at the placeholder's position, with existing Rich formatting, long-answer splitting, and attachment delivery. Explicit unchanged-content responses during final edits count as delivered, preventing duplicate messages or unnecessary format fallback. ([#276](https://github.com/xmanrui/dsh-im/issues/276))

### Notes / 使用说明

- 权限命令仅支持纯文字且要求当前聊天已绑定会话，不会为查询自动创建会话，沿用现有命令访问控制。切换直接调用 Host 的权限命令；包括完全访问在内的档位可能改变审批要求，请仅在可信聊天中按需选择。列表序号过期或会话改变后需重新执行 `/permissionlist`，纯数字档位 ID 使用 `/permission id:<ID>`。Host 缺少相关接口或命令时会明确提示不支持。
  Permission commands accept text only, require an already-bound Session, and retain existing command access controls; queries do not create Sessions. Switching invokes the Host's permission command directly. Presets, including full access, may change approval requirements, so select them deliberately in trusted chats. Refresh `/permissionlist` after its number mapping expires or the Session changes; use `/permission id:<ID>` for numeric IDs. Missing Host APIs or commands produce an explicit unsupported message.
- Telegram 本次只调整关闭思考过程留痕时的展示方式，不改变 `/stop`、`/steer`、普通追加消息或附件的既有处理规则。依赖声明和 DSH `0.1.7-alpha.1` 兼容性声明保持不变；升级后重启 Host 并刷新管理页面。
  The Telegram change affects presentation with thinking traces disabled, without changing existing handling of `/stop`, `/steer`, ordinary follow-ups, or attachments. Dependency declarations and declared DSH `0.1.7-alpha.1` compatibility remain unchanged. Restart the Host and refresh the management page after upgrading.

## [4.33.0] - 2026-10-01

### Added / 新增

- 同 Host 的公开 `dshIm` Service 新增版本化账号描述和条件纯文本发送：Feishu/Lark 账号由平台认证身份确定，目标以固定内容摘要校验，旧 `send` 行为保持兼容；未支持的渠道返回明确错误。感谢 [@DoodleBears](https://github.com/DoodleBears) 的代码、文档和测试贡献（[#293](https://github.com/xmanrui/dsh-im/pull/293)）。
  The same-Host public `dshIm` Service adds versioned account descriptions and checked plain-text sends. Feishu/Lark account identity is authenticated against the platform, destinations are checked against a frozen content digest, legacy `send` remains compatible, and unsupported channels return an explicit error. Thanks to [@DoodleBears](https://github.com/DoodleBears) for code, documentation and tests ([#293](https://github.com/xmanrui/dsh-im/pull/293)).

### Fixed / 修复

- IM 文件回传现在要求当前回合存在实际接收文件的活跃 IM 消费者；提示词只在对应回合提供回传指引，Web、Desktop、CLI 等非 IM 回合误用工具时明确拒绝入队。回合结束、消费者释放或文件快照期间失去归属时清理文件，避免显示已排队却无人接收。感谢 [@luochen211](https://github.com/luochen211)（[#290](https://github.com/xmanrui/dsh-im/pull/290)，修复 [#286](https://github.com/xmanrui/dsh-im/issues/286)）。
  IM file returns now require an active consumer that can receive files for the current turn. Prompt guidance is scoped to that turn, and tool calls from non-IM turns such as Web, Desktop, or CLI are explicitly refused rather than queued without a receiver. Files are cleaned up when ownership is lost, including during snapshot creation or turn completion. Thanks to [@luochen211](https://github.com/luochen211) ([#290](https://github.com/xmanrui/dsh-im/pull/290), fixes [#286](https://github.com/xmanrui/dsh-im/issues/286)).
- 飞书菜单的「新会话」按钮显示处理中、已执行和失败状态，并阻止重复或过期回调再次清空后续会话；失败可重试，成功后按钮禁用，卡片更新失败时提示重新打开菜单。感谢 [@luochen211](https://github.com/luochen211)（[#291](https://github.com/xmanrui/dsh-im/pull/291)）。
  Feishu's New session menu action shows processing, completed, and failed states, and prevents duplicate or stale callbacks from clearing a later session. Failures can be retried; successful actions disable the button, and failed card updates prompt the user to reopen the menu. Thanks to [@luochen211](https://github.com/luochen211) ([#291](https://github.com/xmanrui/dsh-im/pull/291)).
- 已启用会话同步的 IM 私聊可接收绑定 Session 中 Host 定时任务成功完成后的最终助手文字，不再漏发结果；内部提醒提示不会作为用户消息回显。
  IM direct chats with Session sync enabled now receive the final assistant text from successful Host-delivered scheduled turns in their bound Session. Internal reminder prompts are not echoed as user messages.

- 飞书图片或文件资源整文件下载返回 `234037` 时，自动改用每次最多 8 MiB 的顺序 Range 请求，并校验响应范围、总大小和实际字节数。普通附件直接流式落盘；图片继续遵守现有大小限制，取消或失败时清理未完成的附件。（[#266](https://github.com/xmanrui/dsh-im/issues/266)） 感谢 [@luochen211](https://github.com/luochen211)（[#289](https://github.com/xmanrui/dsh-im/pull/289)）。
  Feishu image and file downloads now fall back to sequential Range requests of at most 8 MiB when the full download returns `234037`, validating ranges, total size, and actual byte counts. Ordinary attachments stream directly to disk; images retain their existing size limits, and cancelled or failed downloads clean up incomplete attachments. ([#266](https://github.com/xmanrui/dsh-im/issues/266)) Thanks to [@luochen211](https://github.com/luochen211) ([#289](https://github.com/xmanrui/dsh-im/pull/289)).

- 条件投递在最后一次异步账号核验后、SDK 请求开始前再次检查渠道注册、控制器关闭状态和取消信号；凭据读取与平台认证失败返回 `account-unverified`，避免将尚未发送的请求误判为结果未知。
  Checked delivery revalidates the channel Registration, controller lifecycle and cancellation after its final asynchronous account verification, before the SDK request starts. Credential lookup and platform authentication failures return `account-unverified` instead of reporting an uncertain message outcome before any send.

- 修复 Host 语言设置在未注入的 Context 中读取时报错，以及新版 DSH 切换界面语言后 IM 回复和命令菜单未同步的问题。兼容新旧 settings API，渠道启动前等待语言初始化，settings 服务撤销时清理监听并回退到镜像语言。感谢 [@resetsix](https://github.com/resetsix)（[#288](https://github.com/xmanrui/dsh-im/pull/288)，修复 [#287](https://github.com/xmanrui/dsh-im/issues/287)）。
  Fixed Host language settings being read from a Context without injection, and IM replies and command menus not following interface-language changes in newer DSH versions. Supports both settings APIs, waits for language initialization before channels start, and cleans up observers and falls back to the mirrored language when the settings service is withdrawn. Thanks to [@resetsix](https://github.com/resetsix) ([#288](https://github.com/xmanrui/dsh-im/pull/288), fixes [#287](https://github.com/xmanrui/dsh-im/issues/287)).

### Changed / 变更

- npm 包元数据仅保留 `author`，贡献者致谢继续保留在 README 和更新日志中。
  npm package metadata retains only `author`; contributor acknowledgements remain in the READMEs and changelog.

### Notes / 使用说明

- 新条件投递接口为可选的同 Host 插件能力，首版支持飞书/Lark，不改变已有 `send`、HTTP 或管理 RPC。调用方仍需持有用户授权；平台接受不代表送达，结果不确定时不要盲目重试。
  Checked delivery is an optional same-Host plugin capability, initially supported by Feishu/Lark, without changes to existing `send`, HTTP, or management RPC. Callers still need user authorization; platform acceptance does not prove delivery, and uncertain outcomes must not be blindly retried.
- 非 IM 会话应使用 Host 的展示能力返回文件（若提供）；定时任务文字同步需事先启用对应私聊的会话同步。升级后请重新打开飞书菜单，旧卡片的「新会话」回调不再执行。DSH 兼容性声明仍为 `0.1.7-alpha.1`。
  Non-IM conversations should use the Host's presentation capability for file returns, when available. Scheduled text synchronization requires Session sync to be enabled for the direct chat. Reopen the Feishu menu after upgrading; New session callbacks from old cards no longer run. Declared DSH compatibility remains `0.1.7-alpha.1`.

## [4.32.0] - 2026-09-29

### Added / 新增

- 支持插件详情操作按钮的 DSH 中，dsh-im 插件详情页新增「打开 IM机器人」按钮，可在主区域打开已有 IM 管理面板，并通过「返回插件详情」返回当前插件。按钮及返回入口支持中英文。
  On DSH versions that support plugin detail actions, the dsh-im details page adds **Open IM bots** to open the existing IM management panel in the main area, with **Back to plugin details** returning to this plugin. Both actions support Chinese and English.
- 新增中英文插件描述资源，并随 npm 包发布、导出 `locale/*.json`，供 Host 根据界面语言显示插件说明。
  Added Chinese and English plugin-description resources, published and exported as `locale/*.json` so the Host can display the description in the interface language.

### Notes / 使用说明

- 新入口按需接入可选的 `layout`、`pluginNavigation` 服务和 `plugins.detail.actions` 槽位；缺少相关能力的旧版 DSH 仍可通过「设置 → IM机器人」访问，无需迁移配置。入口注册不会提前加载管理面板，相关服务或槽位撤销时会清理注册。
  The new entry uses the optional `layout` and `pluginNavigation` services and the `plugins.detail.actions` slot. Older DSH versions without these capabilities retain **Settings → IM bots**, with no configuration migration. Registration does not mount the panel early, and registrations are cleaned up when the relevant services or slots are withdrawn.
- 本次不改变渠道配置及消息处理行为；DSH 兼容性声明仍为 `0.1.7-alpha.1`，插件详情入口仅在 Host 提供上述能力时可用。
  This release does not change channel configuration or message processing. The declared DSH compatibility remains `0.1.7-alpha.1`; the plugin-details entry is available only when the Host provides the capabilities above.

## [4.31.0] - 2026-09-29

### Added / 新增

- 上下文增强新增可选来源字段「发送时间」`sentAt`，目前由微信渠道提供：优先使用平台发送时间，平台未提供时从消息 ID 解析，按 Host 本机时区输出 `YYYY-MM-DD HH:mm:ss`。无法取得有效时间时省略该字段，不用当前时间代替。感谢 [@Pegasus02](https://github.com/Pegasus02)（[#279](https://github.com/xmanrui/dsh-im/pull/279)）。
  Context enhancement adds an optional Sent at source field, `sentAt`, currently supplied by WeChat. It uses the platform send time, or decodes the message ID when that time is absent, and renders `YYYY-MM-DD HH:mm:ss` in the Host's local time zone. An unavailable or invalid time is omitted rather than replaced with the current time. Thanks to [@Pegasus02](https://github.com/Pegasus02) ([#279](https://github.com/xmanrui/dsh-im/pull/279)).

### Fixed / 修复

- 飞书等待用户回答时，提问发起人发送图片或图文消息会结束本轮追问，并在原会话按顺序处理图片，避免图片被丢弃且流程持续等待文字；原提问卡同步移除按钮。连续发图、图片消息去重和普通文字回答沿用既有机制。（[#208](https://github.com/xmanrui/dsh-im/issues/208)）
  When a Feishu question is pending, images and image posts from its initiating user end the question turn and are processed in order in the same Session. Images are no longer discarded while the flow waits for text, and the question card removes its buttons. Existing queueing, deduplication, and text-answer behavior are preserved. ([#208](https://github.com/xmanrui/dsh-im/issues/208))
- 发送时间仅在已启用的上下文增强实际选中并输出该字段时读取；关闭增强、未选择字段或执行本地命令时不读取，时间读取失败不阻断消息处理。
  Send time is read only when an enabled context-enhancement block actually selects and renders the field. Disabled enhancement, unselected fields, and local commands do not read it; an unreadable time does not block message processing.

### Security / 安全

- 将生产依赖 `undici` 从 7.29.0 更新到官方安全修复版 7.29.1，修复本次安装审计报告的 [GHSA-3wwx-pv8p-q78v](https://github.com/advisories/GHSA-3wwx-pv8p-q78v)。这只更新插件依赖，不替代 Node.js 自带网络组件的安全升级。
  Updated the production dependency `undici` from 7.29.0 to the upstream security release 7.29.1, addressing [GHSA-3wwx-pv8p-q78v](https://github.com/advisories/GHSA-3wwx-pv8p-q78v) reported by the release install audit. This updates the plugin dependency, not Node.js's bundled networking components.

### Notes / 使用说明

- 不自动开启上下文增强，也不自动给已有配置添加 `sentAt`。启用并勾选后，发送时间会作为消息上下文提供给模型；时间文本不带时区偏移，可在增强提示词中注明 Host 时区。其他渠道暂不提供该字段。
  Context enhancement is not enabled automatically, and existing field selections do not gain `sentAt` automatically. When enabled and selected, send time is supplied to the model as message context. The text contains no time-zone offset; name the Host time zone in the guidance if needed. Other channels do not currently supply this field.
- 飞书图片接续只由当前提问的发起人触发；若停止提问失败，图片保留在队列中并提示先回答问题或发送 `/stop`，不会伪造文字答案。DSH 0.1.7-alpha.1 兼容性声明保持不变；升级后重启 Host 并刷新设置页。
  Only the initiating user's image interrupts a pending Feishu question. If stopping fails, the image remains queued and the bot asks the user to answer or send `/stop`; no text answer is fabricated. The DSH 0.1.7-alpha.1 compatibility declaration remains unchanged. Restart the Host and refresh settings after upgrading.

## [4.30.0] - 2026-09-28

### Upgrade notes / 升级注意事项

- 飞书「被 @ 时以话题方式回复」现在默认开启，群聊和私聊都会在主时间线中被 @ 提问的消息下创建独立话题；这也会改变已有机器人的默认行为。需要保留平铺回复时，请在机器人卡片「更多设置 → 群聊」中关闭该开关（`mentionTopicReply: false`）。
  Feishu's Reply as a topic when mentioned setting is now on by default in both groups and direct chats, including existing bots. A question mentioning the bot in the main timeline starts a dedicated topic. To retain flat replies, disable the setting under the bot card's More Settings → Group (`mentionTopicReply: false`).
- 旧字段 `groupTopicReply` 不会迁移为新开关的取值，下次保存时会被忽略。相关设置端点由 `bot.group-topic-reply.set` 更名为 `bot.mention-topic-reply.set`；自行接入该端点的客户端需同步调整。升级后请重启 Host 并刷新设置页。
  The old `groupTopicReply` value is not migrated to the new setting and is ignored on the next save. The setting endpoint changes from `bot.group-topic-reply.set` to `bot.mention-topic-reply.set`; custom clients using it must update accordingly. Restart the Host and refresh settings after upgrading.

### Added / 新增

- 飞书由机器人开启的话题对应独立的 DSH 会话，话题内后续消息继续使用同一会话；仅发送 @机器人 不创建话题，没有 @ 的普通消息沿用原有会话及回复规则。感谢 [@yangzhe1991](https://github.com/yangzhe1991)（[#275](https://github.com/xmanrui/dsh-im/pull/275)）。
  Bot-created Feishu topics map to independent DSH Sessions, with follow-up messages staying in the same Session. A bare bot mention does not create a topic, and ordinary messages without a mention retain existing conversation and reply rules. Thanks to [@yangzhe1991](https://github.com/yangzhe1991) ([#275](https://github.com/xmanrui/dsh-im/pull/275)).
- 飞书机器人「更多设置 → 指令面板」可选择跟随插件默认清单，或自定义输入框“/”面板中的内置指令及顺序；支持增删、上下移动，以及确认后将当前配置保存并复制到同渠道其他机器人。离线机器人在下次启动时同步。感谢 [@yangzhe1991](https://github.com/yangzhe1991)（[#274](https://github.com/xmanrui/dsh-im/pull/274)）。
  Feishu More Settings → Command Panel now supports following the shipped defaults or selecting and ordering built-in commands in the input box's slash panel. Commands can be added, removed, and moved up or down; after confirmation, the current configuration can be saved and copied to other bots on the channel. Offline bots synchronize on their next start. Thanks to [@yangzhe1991](https://github.com/yangzhe1991) ([#274](https://github.com/xmanrui/dsh-im/pull/274)).

### Fixed / 修复

- 飞书回复未返回 `thread_id` 时回读根消息并登记话题，包含逐步消息模式，避免话题内追问错误回到主会话。
  Feishu topic registration reads back the root message when a reply omits `thread_id`, including step-by-step message mode, preventing topic follow-ups from falling back to the main conversation.
- 同一机器人的指令面板同步串行执行，新配置使旧同步在后续检查点停止，避免新旧计划交错写入；保存后设置页和后续复制操作使用已保存的新列表，不再回显旧配置。
  Command-panel synchronization runs serially per bot. New settings stop superseded work at subsequent checkpoints to prevent interleaved writes. The settings page and later copy actions retain the newly saved list instead of reverting to stale configuration.

### Notes / 使用说明

- 隐藏面板指令不等于禁用该命令，手动输入仍遵循现有处理及权限规则。默认模式仅补齐缺少项，不删除、不重排已有项；自定义模式按需重建插件清单内的指令，不删除清单外的指令。后台同步可能需要数十秒，保存配置成功不代表飞书面板已经更新完成。
  Hiding a panel entry does not disable the command; typed commands retain existing handling and permission rules. Default mode only adds missing entries without deleting or reordering existing ones. Custom mode rebuilds commands from the plugin manifest when needed and leaves commands outside that manifest untouched. Background synchronization may take tens of seconds; saving settings does not mean the Feishu panel has finished updating.
- 宿主兼容性声明保持 DSH 0.1.7-alpha.1，依赖声明未变。
  Host compatibility remains declared for DSH 0.1.7-alpha.1, and dependency declarations are unchanged.

## [4.29.1] - 2026-09-28

### Changed / 变更

- 新增渐变消息连接图标，并通过 `package.json` 的 `icon` 字段声明；图标资源随 npm 包发布，供支持该元数据的插件界面展示。
  Added a gradient message-link icon declared through the `icon` field in `package.json`. The asset is included in the npm package for plugin interfaces that support this metadata.

### Compatibility / 兼容性

- 本次仅更新插件图标与包元数据，不改变渠道行为、配置、依赖声明或宿主兼容性范围；DSH 兼容性声明保持 0.1.7-alpha.1。
  This release only updates the plugin icon and package metadata. Channel behavior, configuration, dependency declarations, and the Host compatibility range are unchanged; DSH compatibility remains declared for 0.1.7-alpha.1.

## [4.29.0] - 2026-09-28

### Added / 新增

- 飞书新增默认关闭、按机器人启用的语音交互：语音提问经 ASR 转写后进入现有文字处理流程，同回合答案在保留文字回复的同时可合成为语音，包含分步流式卡片完成后的语音回复。转写后继续执行命令权限检查，语音回合按会话隔离，避免同群不同话题之间串音。感谢 [@rosalynthompson32-a11y](https://github.com/rosalynthompson32-a11y)（[#271](https://github.com/xmanrui/dsh-im/pull/271)）。
  Added optional, per-bot Feishu voice interaction, disabled by default. ASR transcripts enter the existing text pipeline, and the same turn's answer can be spoken alongside its text reply, including after step-streaming cards finish. Transcribed commands retain permission checks, while voice turns are isolated per Session to prevent cross-topic replies. Thanks to [@rosalynthompson32-a11y](https://github.com/rosalynthompson32-a11y) ([#271](https://github.com/xmanrui/dsh-im/pull/271)).
- 飞书机器人「更多设置」新增「语音交互」页，可配置凭据引用、ASR/TTS 模型和音色；刷新后恢复已保存配置，关闭开关立即保存。密钥由宿主凭据库解析，配置只保存引用名称。
  Added a Voice Interaction tab in Feishu bot More Settings for the credential reference, ASR/TTS models, and voice. Saved settings survive refresh, disabling is persisted immediately, and configuration stores only a reference to the credential resolved by the Host.

### Fixed / 修复

- 飞书审批在批准、拒绝或已处理后更新原卡片，用结果文字替换操作按钮并保留工具、参数和原因；按钮与文字审批均生效，继续保留原有文字回执。卡片更新失败不会重新提交审批，也不阻断后续审批（[#273](https://github.com/xmanrui/dsh-im/issues/273)）。
  Feishu approvals now update the original card after approval, rejection, or resolution, replacing action buttons with the outcome while retaining tool details, arguments, and reason. Both button and text decisions retain the existing text receipt. Card-update failures neither resubmit the decision nor block later approvals ([#273](https://github.com/xmanrui/dsh-im/issues/273)).
- 邮件审批等待场景的回归测试改为等待实际轮询条件，减少繁忙环境下固定延时造成的偶发失败（[#272](https://github.com/xmanrui/dsh-im/pull/272)）。
  The email pending-approval regression now waits for the actual polling condition, reducing timing-related failures caused by a fixed delay under load ([#272](https://github.com/xmanrui/dsh-im/pull/272)).

### Notes / 使用说明

- 语音交互需要自行准备可用的 ffmpeg 和 DashScope 凭据；默认使用 `qwen3-asr-flash`、`qwen3-tts-flash` 与 `Momo` 音色。启用后，音频会发往所配置的 ASR 服务，回复文本会发往 DashScope TTS；TTS 仅取空白归一化后的前 600 个字符。转写失败时保留不支持类型提示，语音合成失败不影响已发送的文字回复；缺失 ffmpeg 不会导致宿主进程崩溃。npm 安装不会自动安装 ffmpeg。
  Voice interaction requires an available ffmpeg installation and DashScope credential. Defaults are `qwen3-asr-flash`, `qwen3-tts-flash`, and the `Momo` voice. When enabled, audio is sent to the configured ASR service and reply text to DashScope TTS; speech uses only the first 600 characters after whitespace normalization. Transcription failures retain the unsupported-type notice, speech failures leave delivered text intact, and missing ffmpeg does not crash the Host. npm installation does not install ffmpeg.
- 审批卡修复不批量更新旧版本或进程重启前已发出的历史卡片。宿主兼容性声明仍为 DSH 0.1.7-alpha.1；升级后请重启 Host 并刷新设置页。
  The approval fix does not retroactively update cards from older versions or before a process restart. Host compatibility remains declared for DSH 0.1.7-alpha.1; restart the Host and refresh settings after upgrading.

## [4.28.1] - 2026-09-25

### Fixed / 修复

- 默认 IM 工作区改为按实际选择创建：仅加载渠道或使用自定义工作区时，不再生成未使用的 `$DSH_HOME/im` 空目录；机器人或会话选用默认目录、切回默认目录，以及恢复相关 Session 时按需准备目录。已有工作区选择与未分组 Session 行为不变，不自动删除历史目录，也不自动创建任意自定义路径（[#259](https://github.com/xmanrui/dsh-im/issues/259)、[#260](https://github.com/xmanrui/dsh-im/pull/260)）。
  The default IM workspace is now created when selected, rather than generating an unused `$DSH_HOME/im` directory while loading channels or using a custom workspace. Bot/conversation selection, switching back, and relevant Session recovery prepare the directory as needed. Existing workspace choices and ungrouped Session behavior are preserved; old directories are not deleted and arbitrary custom paths are not created automatically ([#259](https://github.com/xmanrui/dsh-im/issues/259), [#260](https://github.com/xmanrui/dsh-im/pull/260)).
- 飞书「实时直播」在需要话题内回复的回合自动使用实时过程卡，让过程和最终答案留在同一话题，避免原生思考过程出现在群聊主时间线。私聊和非话题群聊继续使用原生思考过程，不修改机器人的已保存展示模式。感谢 [@TonyWu2333](https://github.com/TonyWu2333)（[#244](https://github.com/xmanrui/dsh-im/issues/244)、[#265](https://github.com/xmanrui/dsh-im/pull/265)）。
  Feishu Live process mode now uses a streaming process card for turns that must reply inside a topic, keeping progress and the final answer in that topic instead of posting native thinking progress to the main group timeline. Private and non-topic chats retain native thinking messages, and saved bot presentation settings are unchanged. Thanks to [@TonyWu2333](https://github.com/TonyWu2333) ([#244](https://github.com/xmanrui/dsh-im/issues/244), [#265](https://github.com/xmanrui/dsh-im/pull/265)).
- 微信图片与文件的 CDN 上传使用延迟创建、独立管理的网络分发器，避免宿主全局分发器导致成功响应缺少 `x-encrypted-param` 而上传失败；继续遵循环境代理配置，控制器关闭时释放资源，保留现有 JSON 请求和上传重试行为（[#270](https://github.com/xmanrui/dsh-im/issues/270)）。
  Weixin image/file CDN uploads now use a lazy, privately managed dispatcher, avoiding failures when the Host's global dispatcher loses `x-encrypted-param` from otherwise successful responses. Environment proxy settings remain honored, resources are released on controller close, and existing JSON requests and upload retry behavior are preserved ([#270](https://github.com/xmanrui/dsh-im/issues/270)).

### Changed / 变更

- CI 增加 Windows 工作区回归检查，覆盖默认目录创建、工作区切换、绑定恢复及相关并发场景；同步中英文 README 的官方 Token 赞助说明。
  Added Windows CI regression coverage for workspace creation, switching, binding recovery, and related concurrency cases, and clarified official token sponsorship wording in both READMEs.

### Compatibility / 兼容性

- 插件宿主兼容性元数据保持 DSH 0.1.7-alpha.1，不扩大为未经验证的版本范围。升级插件后请重启 Host 并刷新设置页。
  Host compatibility metadata remains declared for DSH 0.1.7-alpha.1 without expanding to unverified versions. Restart the Host and refresh settings after upgrading.

## [4.28.0] - 2026-09-24

### Fixed / 修复

- 飞书分步流式卡片按实际表格数量拆分正文与折叠面板，保留完整表格；重新分片时同步已有卡片，并隔离审批前后的卡片，避免超限、内容缺失或覆盖历史过程。感谢 [@C3H3-AI](https://github.com/C3H3-AI)（[#255](https://github.com/xmanrui/dsh-im/pull/255)）。
  Feishu step-streaming cards split answers and folded panels by their actual table count while preserving complete tables. Existing chunks are synchronized after redistribution, and cards before an interaction remain isolated from later updates. Thanks to [@C3H3-AI](https://github.com/C3H3-AI) ([#255](https://github.com/xmanrui/dsh-im/pull/255)).
- 飞书支持读取转发卡片中的可见文字，私聊仅提及机器人时可打开菜单，并沿用命令权限检查；语音、视频、表情和无可读文字的卡片保留不支持类型提示。感谢 [@C3H3-AI](https://github.com/C3H3-AI)（[#254](https://github.com/xmanrui/dsh-im/pull/254)）。
  Feishu now reads visible text from forwarded cards and opens the menu for a bare private mention with command permissions enforced. Unsupported audio, video, stickers, and unreadable cards retain their existing notice. Thanks to [@C3H3-AI](https://github.com/C3H3-AI) ([#254](https://github.com/xmanrui/dsh-im/pull/254)).
- 修复私聊引用消息后仅提及机器人时，被误判为菜单命令的问题；允许聊天但禁止命令的用户仍可正常提交引用内容。
  Fixed quoted private mentions being classified as menu commands, so users who may chat but cannot run commands can still submit quoted content.

### Notes / 使用说明

- 多表格修复覆盖分步流式卡片及复用该流程的会话镜像。表格数量拆分保持表头、分隔行和数据完整；原有过程摘要和字节预算仍生效，不新增单个超大表格的分页能力，也不将该路径的表格上限推广到所有飞书接口。
  The multi-table fixes cover step-streaming cards and Session mirrors using the same rendering path. Table-count splitting preserves headers, separators, and rows; existing process summaries and byte budgets still apply. This does not add pagination for a single oversized table or generalize this path's table limit to every Feishu API.
- 宿主兼容性声明保持 DSH 0.1.7-alpha.1，未扩展未经验证的版本范围。升级后请重启 Host 并刷新设置页；旧版 DSH 请继续使用对应的历史插件版本。
  Host compatibility remains declared for DSH 0.1.7-alpha.1 without expanding to unverified versions. Restart the Host and refresh settings after upgrading; older DSH installations should use the corresponding historical plugin version.

## [4.27.0] - 2026-09-23

### Added / 新增

- Matrix 新增按机器人、房间隔离的本机群聊记录。在需要提及的群聊中，未点名机器人的发言不会单独触发回复，但后续提及或引用提问可附带当天尚未注入的背景；背景带时间、发言者和明确边界，机器人自己的发言不作为其他成员的背景。感谢 [@Dong09](https://github.com/Dong09)（[#256](https://github.com/xmanrui/dsh-im/pull/256)）。
  Added local Matrix room records isolated by bot and room. In mention-gated groups, unaddressed chatter does not trigger replies by itself, but a later mention or quoted question can include pending same-day background with timestamps, speakers, and explicit delimiters. The bot's own messages are excluded from other-member background. Thanks to [@Dong09](https://github.com/Dong09) ([#256](https://github.com/xmanrui/dsh-im/pull/256)).
- 记录按事件 ID 去重并保存已注入标记，重启后可继续使用；默认每房间保留最近 2000 条，每次背景选择默认最多 50 条、目标字符预算 8000，优先保留较新的发言。新增 `roomContextEnabled`、`roomContextLimit`、`roomContextMaxChars` 和 `roomContextTzOffsetMinutes` 配置字段，并提供记录层的文本、发言者及时间范围查询能力。
  Room records deduplicate event IDs and persist consumed markers across restarts. Defaults retain the latest 2000 entries per room and select up to 50 background entries with a target 8000-character budget, preferring newer messages. Added `roomContextEnabled`, `roomContextLimit`, `roomContextMaxChars`, and `roomContextTzOffsetMinutes` configuration fields, plus record-layer queries by text, speaker, and time range.

### Fixed / 修复

- 修复飞书状态文件一次写入失败后，后续消息持续失败的问题；本次写入仍正常报错，文件恢复可写后，后续消息无需重启机器人即可继续处理（[#250](https://github.com/xmanrui/dsh-im/issues/250)）。
  Fixed a Feishu state-file write failure permanently blocking subsequent messages. The failed write still reports its error, while later messages recover once the file becomes writable, without restarting the bot ([#250](https://github.com/xmanrui/dsh-im/issues/250)).
- Matrix 不再仅凭房间只有两名成员就将其视为私聊，避免普通小群绕过提及要求；启动时清理缺少账号直接会话信息或路由依据的旧分类，邀请处理区分直接会话标记。
  Matrix no longer treats a two-member room as a direct chat solely by member count, preserving mention requirements for ordinary small groups. Startup discards stale classifications without account direct-chat data or routing evidence, and invitation handling distinguishes direct-chat flags.

### Compatibility / 兼容性

- 更新面板补充 4.27.0 的宿主版本提示：最低基线为 DSH 0.1.7-alpha.1；当前实际验证并在插件元数据中声明的版本仍为 0.1.7-alpha.1，更新宿主版本需另行验证。旧版 DSH 请继续使用 dsh-im 4.25.0；升级后重启 Host 并刷新设置页。
  Added the 4.27.0 Host-version notice to the update panel. The minimum baseline is DSH 0.1.7-alpha.1; this remains the version actually verified and declared in plugin metadata, while newer Host releases require separate validation. Older DSH users should stay on dsh-im 4.25.0. Restart the Host and refresh settings after upgrading.

### Notes / 使用说明

- Matrix 群聊背景记录默认开启，会在机器人目录的 `matrix-history.json` 中保存本机明文记录，并可能随后发送给模型；请按群成员的隐私预期使用。可通过 `roomContextEnabled: false` 停止新增记录与背景注入，但不会自动删除已有记录。背景按房间共享，不按发言者或 Session 单独分隔，也不是群聊全量历史归档。
  Matrix room context is enabled by default. Plaintext records are stored locally in the bot's `matrix-history.json` and may later be sent to the model; use according to participants' privacy expectations. `roomContextEnabled: false` stops new recording and background injection without deleting existing records. Background is shared per room rather than isolated by speaker or Session, and is not a complete room-history archive.
- Matrix 仍为实验性渠道，本次未进行真实 homeserver／Element 互通测试；4.25.0 所述设备验证、密钥备份、SSSS 和附件加密限制仍然适用。
  Matrix remains experimental, with no live homeserver/Element interoperability test in this release. The device-verification, key-backup, SSSS, and attachment-encryption limitations documented for 4.25.0 still apply.

## [4.26.0] - 2026-09-23

### Compatibility / 兼容性与升级提示

- 本版仅面向 **DSH 0.1.7-alpha.1** 的 Session V4 契约，并更新插件兼容性声明。请先升级 DSH，再升级 dsh-im，随后重启 Host 并刷新设置页；使用旧版 DSH 的用户请保留 dsh-im 4.25.0。本版不新增旧宿主兼容分支，也不承诺未经验证的后续版本。
  This release targets the Session V4 contract in **DSH 0.1.7-alpha.1** and updates the compatibility manifest. Upgrade DSH first, then dsh-im, restart the Host, and refresh settings. Users on older DSH versions should stay on dsh-im 4.25.0. No new legacy-Host compatibility branches or unverified future-version guarantees are added.

### Added / 新增

- 主动投递服务、`message.send` RPC 及 HTTP 接口新增可选 `format: "markdown"`。飞书私聊和群聊可发送 Markdown 卡片，保留原始文本与换行；默认仍为纯文本，其他渠道沿用原有行为，不保证 Markdown 渲染。感谢 [@alpacachen](https://github.com/alpacachen)（[#246](https://github.com/xmanrui/dsh-im/pull/246)）。
  Added optional `format: "markdown"` to proactive delivery, the `message.send` RPC, and HTTP endpoint. Feishu DMs and groups can receive Markdown cards with original text and line breaks preserved. Plain text remains the default; other channels retain their existing behavior without a Markdown-rendering guarantee. Thanks to [@alpacachen](https://github.com/alpacachen) ([#246](https://github.com/xmanrui/dsh-im/pull/246)).
- 新增基于真实 DSH JSONL 持久化的上下文验证脚本，覆盖普通消息、来源、指导语、引用和结构化内容，以及关闭重开后的后续回合；脚本随 npm 包发布。
  Added a real-DSH JSONL persistence verification script covering plain, source, guidance, quoted, and structured messages, including reopening and subsequent turns. The script is included in the npm package.

### Fixed / 修复

- 注入的来源信息、会话指导语及引用上下文改用 `source.kind: "plugin:dsh-im"`，适配 DSH 0.1.7-alpha.1 对消息来源的要求，修复 `SessionFormatError: format v4 message requires a producer-owned source kind`。保留用户正文、消息顺序及指导语去重行为；历史 Session 迁移仍由宿主负责。
  Injected source, guidance, and quoted context now use `source.kind: "plugin:dsh-im"`, fixing `SessionFormatError: format v4 message requires a producer-owned source kind` on DSH 0.1.7-alpha.1. User content, message ordering, and guidance deduplication are preserved; historical Session migration remains the Host's responsibility.

### Changed / 变更

- 优化图片输入设置的字段对齐、保存与重试区域，将说明收纳至带无障碍描述的帮助提示；原有限制值和默认行为不变。
  Aligned image-input settings and save/retry controls, moving explanatory text into an accessible help tooltip without changing limits or defaults.
- 完善中英文主动投递文档与回归测试：Markdown 卡片不静默截断或自动拆分；发送失败或结果不确定时不自动改发纯文本，避免重复投递。
  Expanded bilingual proactive-delivery documentation and regression coverage. Markdown cards are not silently truncated or automatically split, and failures or uncertain outcomes do not trigger automatic plain-text retries that could duplicate delivery.

## [4.25.0] - 2026-09-22

### Added / 新增

- 新增 Matrix 实验性渠道，可使用 homeserver 与访问令牌，或用户 ID 与密码接入；支持私聊、群聊提及、线程回复、HTML 白名单富文本、编辑式流式输出、输入状态及图片和结果文件回传。纳入现有机器人设置、工作区与会话绑定、访问策略和主动投递体系。感谢 [@Dong09](https://github.com/Dong09)（[#245](https://github.com/xmanrui/dsh-im/pull/245)）。
  Added an experimental Matrix channel using a homeserver with an access token or a user ID/password. It supports DMs, room mentions, thread replies, allowlisted HTML, edit-based streaming, typing indicators, and image/result-file delivery, integrated with bot settings, workspaces, Session bindings, access policies, and proactive delivery. Thanks to [@Dong09](https://github.com/Dong09) ([#245](https://github.com/xmanrui/dsh-im/pull/245)).
- Matrix 加入本机加密状态存储、设备密钥注册、Megolm 房间消息加解密及设备间密钥共享的实验性实现，依赖固定版本 `@matrix-org/olm@3.2.15`。配置支持 `off`、默认 `optional` 和 `required`；引擎启动失败时，optional 模式跳过收到的加密消息，required 模式拒绝启动连接。
  Added experimental Matrix local crypto state, device-key registration, Megolm room-message encryption/decryption, and to-device key sharing using pinned `@matrix-org/olm@3.2.15`. Configuration supports `off`, default `optional`, and `required`: failed crypto startup skips incoming encrypted traffic in optional mode and prevents connection startup in required mode.

### Changed / 变更

- 「检查更新」改为图标按钮，通过悬停提示与无障碍标签展示检查中、可更新版本、安装中或待手动重启状态，保留原有更新对话框和确认流程。
  Replaced the update-check text button with an icon whose tooltip and accessible label reflect checking, the available version, installation, or a required manual restart, preserving the update dialog and confirmation flow.
- Matrix 导航明确标注「实验功能」，补充渠道标识、中英文文案、集成说明及自动化测试，并纠正 README 中「始终跳过加密房间」的旧描述。
  Marked Matrix as experimental in navigation, added channel branding, Chinese/English copy, integration notes, and automated tests, and corrected the outdated README statement that encrypted rooms are always skipped.

### Known limitations / 已知限制

- Matrix 加密仍为实验性能力，本次发布验证不包含真实 homeserver／Element 互通测试；未实现交互式设备验证、密钥备份及 SSSS，媒体附件内容也未做附件级加密。请仅在非敏感测试场景试用，不要将其视为完整的端到端保密保障。
  Matrix encryption remains experimental; release validation does not include live homeserver/Element interoperability testing. Interactive device verification, key backup, SSSS, and attachment-content encryption are not implemented. Use only for non-sensitive testing, not as a complete end-to-end confidentiality guarantee.

## [4.24.1] - 2026-09-22

### Fixed / 修复

- 飞书话题首文在同一 AI 会话成功使用后不再重复注入；命令、拒绝消息及读取或请求失败不提前消耗首文，`/new`、会话切换或失效重建后重新附带。普通群聊和私聊的主动引用保持原有行为。感谢 [@yangzhe1991](https://github.com/yangzhe1991) 提出并实现首文去重（[#222](https://github.com/xmanrui/dsh-im/pull/222)）。
  Feishu topic roots are no longer injected repeatedly after a successful turn in the same AI session. Commands, rejected messages, and failed lookups or requests do not consume the root; new, switched, or rebuilt sessions receive it again. Explicit quotes in ordinary groups and direct chats retain their existing behavior. Thanks to [@yangzhe1991](https://github.com/yangzhe1991) for proposing and implementing topic-root deduplication ([#222](https://github.com/xmanrui/dsh-im/pull/222)).

- 修复通过终端或插件市场升级、回退后，历史更新记录持续阻止后续安装的问题。重启 Host 后，在无安装锁、当前安装校验通过且运行版本与已安装版本一致时重新判定可恢复状态；不删除历史记录，也不绕过安装锁、版本兼容性、确认有效期或手动重启要求。
  Fixed historical update jobs blocking later installs after an external upgrade or rollback. After restarting the Host, recovery is derived from a valid current installation with no install lock and matching running/installed versions. History remains intact, and install locks, compatibility checks, confirmation expiry, and manual-restart requirements remain enforced.
- 更新面板优先展示本次检查结果，区分「最新版本」「上次更新目标」与正在安装的「目标版本」，避免旧任务遮盖新版本或错误状态；打开符合条件的面板时重新检查更新，手动命令不再沿用可恢复历史任务的旧目标。已被旧版更新器阻塞的用户，需先通过手动命令或插件市场安装含修复的版本，再手动重启 Host。
  The update panel now prioritizes fresh checks and distinguishes Latest version, Previous update target, and an active Target version, so old jobs cannot hide available updates or errors. Eligible panel openings check again, and manual commands ignore recoverable historical targets. Users already blocked by the old updater must first install a fixed version through the manual command or plugin market, then restart the Host manually.

### Changed / 变更

- 统一机器人卡片设置入口：卡片顶部使用齿轮与箭头展开或收起常用配置，「更多设置」移入展开区域；调整图标间距，保留键盘操作、展开状态提示及收起后隐藏控件的无障碍行为。
  Unified bot-card settings entry points: a gear-and-chevron control expands or collapses common settings, with More settings inside the expanded area. Balanced icon spacing while preserving keyboard interaction, expanded-state announcements, and accessibility hiding for collapsed controls.
- 补充飞书话题首文去重贡献者信息，并完善飞书实时直播功能对 [@ShawnKung](https://github.com/ShawnKung) 的文档致谢（[#243](https://github.com/xmanrui/dsh-im/pull/243)）。
  Added contributor credits for Feishu topic-root deduplication and completed the documentation attribution to [@ShawnKung](https://github.com/ShawnKung) for Feishu Live process mode ([#243](https://github.com/xmanrui/dsh-im/pull/243)).

## [4.24.0] - 2026-09-21

### Added / 新增

- 飞书任务过程展示新增「实时直播」，使用原生思考过程消息展示当前任务的推理片段、工具调用、参数及结果，最终答案仍以普通富文本消息单独发送。推理通过实时连接补充，工具进度和最终结果沿用历史轮询；过程写入采用非阻塞批处理，原生过程不可用时不影响最终答案。已有机器人不自动切换展示模式。感谢 [@ShawnKung](https://github.com/ShawnKung)（[#224](https://github.com/xmanrui/dsh-im/pull/224)）。
  Added Feishu Live process mode, using native thinking-process messages for the current task's reasoning snippets, tool calls, arguments, and results while delivering the final answer separately as rich text. Live connections supplement reasoning; history polling remains authoritative for tool progress and final results. Process writes use non-blocking batches, and process failures do not suppress the answer. Existing bots keep their selected presentation mode. Thanks to [@ShawnKung](https://github.com/ShawnKung) ([#224](https://github.com/xmanrui/dsh-im/pull/224)).
- Telegram 新增每机器人独立的「会话行为 → 思考过程留痕」开关，将推理摘要和工具调用摘要作为独立的 💭／🔧 消息保留，最终答案另发。默认开启（含未设置该字段的已有机器人），显式关闭后恢复原有回复方式；中间留痕发送失败不阻止最终答案，长任务继续显示输入状态。留痕可能包含工具参数摘要，请按聊天受众选择是否开启。感谢 [@gin-melodic](https://github.com/gin-melodic)（[#203](https://github.com/xmanrui/dsh-im/pull/203)、[#235](https://github.com/xmanrui/dsh-im/pull/235)）。
  Added a per-bot Telegram Thinking traces toggle under Conversation behavior. Reasoning and tool-call summaries remain as separate 💭/🔧 messages, followed by the final answer. It defaults on, including existing bots without the field; explicitly disabling it restores the previous reply presentation. Trace-send failures do not prevent the final answer, and long-running tasks keep the typing indicator. Traces can include tool-argument summaries, so choose the setting for the chat's audience. Thanks to [@gin-melodic](https://github.com/gin-melodic) ([#203](https://github.com/xmanrui/dsh-im/pull/203), [#235](https://github.com/xmanrui/dsh-im/pull/235)).

### Fixed / 修复

- 飞书直播以历史记录恢复最终答案和任务结束，避免断线重连后的较新实时事件跳过尚未补回的回复。提前到达的推理采用有界暂存，确认请求与回合归属后才展示；同时处理排序、去重及结束后的迟到片段，避免排队请求混入上一轮推理。最终答复使用最后一步定稿内容，长工具参数和结果按协议限制截断。
  Feishu live replies recover final answers and completion from history so newer events after a reconnect cannot skip missing replies. Early reasoning is buffered within fixed limits and displayed only after request/turn correlation, with ordering, deduplication, and late-frame handling that keep queued requests separate. Final replies use the last step's canonical text, and long tool arguments/results are bounded for the protocol.
- Telegram 留痕模式的最终答案保留 Markdown、代码块及原有空行，不再按空段落预先拆分；纯文本重试保留原文，只重发明确失败的未发送部分，投递结果不确定时不自动重发。
  Telegram thinking-mode final answers preserve Markdown, fenced code, and original blank lines without pre-splitting on empty paragraphs. Plain-text retries preserve content and resend only the definitively failed unsent tail; uncertain delivery is not automatically retried.
- 修复邮件模型输入丢失主题等邮件头、腾讯 Agent 邮箱附件下载返回加载函数而非内容的问题；初始化收信游标只读取邮件列表摘要，不提前下载可能不在白名单内的正文。保留纯正文命令解析和现有延迟图片处理。感谢 [@C3H3-AI](https://github.com/C3H3-AI)（[#233](https://github.com/xmanrui/dsh-im/pull/233)）。
  Fixed email model input losing subject/header context and Agent Mail attachment loaders returning functions instead of bytes. Initial receive cursors now use list summaries without fetching potentially disallowed message bodies. Plain-body command parsing and deferred image handling are preserved. Thanks to [@C3H3-AI](https://github.com/C3H3-AI) ([#233](https://github.com/xmanrui/dsh-im/pull/233)).
- 补齐飞书原生斜杠命令面板中的工作区、会话绑定、模型、推理等级、预设、停止、补充指令、批量输入、版本及修复等现有命令入口，同步命令文档与测试。
  Completed Feishu's native slash-command panel entries for existing workspace, Session binding, model, reasoning effort, preset, stop, steer, batch-input, version, and repair commands, with updated documentation and tests.

### Changed / 变更

- 设置页 GitHub 入口改用 Logo，保留链接及无障碍标签；补充飞书直播、Telegram 留痕及邮件回归测试和验证记录。移除带固定本机路径和聊天目标的 Telegram 实测脚本，并将 npm 包内的脚本收紧为明确的验证脚本清单。
  Replaced the settings-page GitHub text button with a logo while preserving its link and accessible label, and expanded Feishu live-process, Telegram trace, and email regression coverage and verification records. Removed the machine-specific Telegram live-test script and restricted packaged scripts to an explicit verification-script allowlist.

## [4.23.0] - 2026-09-20

### Added / 新增

- 新增邮件渠道，支持标准 IMAP/SMTP 邮箱及通过官方 `@tencent-qqmail/agently-cli` 接入腾讯 Agent 邮箱；可在设置页管理多邮箱、发件人白名单、工作区、模型和 Session 绑定，并收发邮件正文及附件（[#223](https://github.com/xmanrui/dsh-im/pull/223)，感谢 [@C3H3-AI](https://github.com/C3H3-AI)）。邮件线程与绑定持久化，补齐分页收信、失败重试、限流退避和自动回复防循环。渠道默认可用，但需自行绑定邮箱；可用 `EMAIL_CHANNEL_ENABLED=0` 或 `emailChannelEnabled: false` 关闭，保留已有配置。空白名单不接收任何发件人的请求；邮件发件人地址可被伪造，白名单不能替代身份认证，应仅接入可信来源。
  Added an email channel for standard IMAP/SMTP mailboxes and Tencent Agent Mail through the official `@tencent-qqmail/agently-cli`, with multiple mailboxes, sender allowlists, workspace/model selection, Session bindings, and text/attachment delivery ([#223](https://github.com/xmanrui/dsh-im/pull/223), thanks to [@C3H3-AI](https://github.com/C3H3-AI)). Threads and bindings persist across restarts, with paginated polling, bounded retries, rate-limit backoff, and automatic-reply loop prevention. The channel is available by default but requires mailbox setup; `EMAIL_CHANNEL_ENABLED=0` or `emailChannelEnabled: false` disables it without deleting configuration. Empty allowlists admit nobody. Sender addresses can be spoofed, so allowlists are not identity authentication; connect only trusted sources.
- 新增「通用设置 → 附件 → 图片输入」四项限制：原图单张大小、单条消息图片数、模型单张图片预算和模型总图片预算。默认分别为 30 MB、20 张、5 MB 和 20 MB，设置对后续消息生效，仍受平台及 Host 限制。
  Added four Image input limits under General settings → Attachments: original image size, images per message, per-image model budget, and total model budget. Defaults are 30 MB, 20 images, 5 MB, and 20 MB respectively. Changes apply to subsequent messages and remain subject to platform and Host limits.

### Changed / 变更

- 图片原文件先保存到 Session 工作区并遵循附件保留设置；使用可选 `sharp` 为模型生成预算内的缩放或压缩副本。无法压缩、超出预算、缺少可选编解码器或 Host 拒绝图片输入时，按适用条件回退为工作区文件，并明确提示未直接提供给模型的图片，不丢弃已保存的原图。
  Original images are saved to the Session workspace under attachment-retention rules before optional `sharp` resizing/compression produces model copies within budget. Images fall back to workspace files where applicable when compression is unavailable or fails, budgets are exceeded, or the Host rejects image input, with explicit notices identifying images not directly provided to the model; saved originals are retained.
- 将连接诊断扩展到全部渠道，保留失败阶段、可识别的底层原因、HTTP 状态、时间和回滚结果，设置页可展开并复制诊断信息。诊断引用可关联 Host 日志；对外仅输出允许的诊断字段，并保留删除成功但清理失败的警告。
  Extended connection diagnostics across all channels, preserving failure stages, recognized underlying causes, HTTP status, timing, and rollback results, with expandable/copyable details in settings. References correlate with Host logs; public diagnostics use admitted fields and retain warnings when removal succeeds but cleanup fails.

### Fixed / 修复

- 修复 WhatsApp 群聊中其他成员通过 LID 提及或引用回复机器人时没有响应的问题（[#221](https://github.com/xmanrui/dsh-im/issues/221)）。恢复 3.0.3 的账号别名识别，使用当前连接提供的手机号 ID 和 LID 识别提及、回复及自聊；继续遵守现有群聊访问权限。
  Fixed WhatsApp group mentions and quoted replies from other members being ignored when they address the bot by LID ([#221](https://github.com/xmanrui/dsh-im/issues/221)). Restored the account-alias matching from 3.0.3, using the current connection's phone-number ID and LID for mentions, replies, and self-chat while preserving existing group access policies.
- 工具已完成处理但没有文本或文件回复时，返回明确的完成提示，不再误报模型空回复；文件交付失败仍报告原错误，并为回合失败补充关联信息。
  Completed tool-only turns without text or file replies now return an explicit completion notice instead of being misreported as empty model responses. Artifact handoff failures retain their original errors, and turn failures include correlation details.
- 邮件渠道可用性查询补齐请求载荷，修复设置页查询失败；同步生成的客户端与 Host 产物，并补充邮件、图片输入、连接诊断和 WhatsApp 的回归测试。
  Added the request payload to email availability queries to fix settings-page checks, synchronized generated client/Host artifacts, and expanded email, image-input, connection-diagnostic, and WhatsApp regression coverage.

## [4.22.0] - 2026-09-19

### Added / 新增

- 新增可选客户端服务 `dshImClient` v1，宿主可通过 `render({ preferredSectionId })` 嵌入完整 IM 管理面板，并用 `setSettingsVisible(boolean)` 隐藏或恢复本客户端的设置入口；`settingsVisible()` 返回入口是否已注册（[#231](https://github.com/xmanrui/dsh-im/issues/231)）。默认仍保留「设置 → IM机器人」，不需要迁移数据或新增配置，Host 侧主动投递服务 `dshIm` 不变。
  Added the optional `dshImClient` v1 client service so shells can embed the complete IM management panel with `render({ preferredSectionId })`, hide or restore this client's settings entry with `setSettingsVisible(boolean)`, and check its registration with `settingsVisible()` ([#231](https://github.com/xmanrui/dsh-im/issues/231)). Settings → IM bots remains the default without migration or new configuration; the Host-side `dshIm` delivery service is unchanged.
- 嵌入面板复用现有 RPC、权限、目录选择和语言服务，保持组件身份稳定，避免重复渲染重置未保存表单；支持首次栏目选择、语言刷新及局部错误重试。入口开关只作用于当前客户端内存，不影响其他浏览器或机器人运行；不支持新服务的旧宿主继续使用原设置页。接口 v1 面向单个活跃管理面板，不提供多面板状态同步。
  Embedded panels reuse existing RPC, permissions, directory selection, and locale services, with stable component identity to preserve unsaved forms across re-renders. Initial-section selection, locale updates, and local error recovery are supported. Visibility is in-memory and client-local, without affecting other browsers or running bots; older Hosts retain the original settings page. V1 targets one active management panel and does not synchronize multiple panels.

### Changed / 变更

- 新机器人默认工作目录由 Host 当前目录改为 `$DSH_HOME/im`，未设置时使用 `~/.dsh/im`，默认目录自动创建；显式 `workspace` 优先，`dshHome` 可覆盖环境变量。默认目录中的新 Session 保持「未分组」，切换到其他目录时继续使用原工作区分组机制，切回默认目录后新 Session 恢复未分组。已有机器人的目录和历史 Session 不自动迁移；各机器人仍独立保存聊天与 Session 的绑定。
  New bots default to `$DSH_HOME/im` instead of the Host's current directory, falling back to `~/.dsh/im`; the default directory is created automatically. Explicit `workspace` takes precedence, and `dshHome` overrides the environment variable. New Sessions in the default directory remain ungrouped, while other directories retain workspace grouping. Existing bot directories and historical Sessions are not migrated, and each bot retains independent chat-to-Session bindings.

### Fixed / 修复

- 默认 IM 目录的 `/sessionlist`／`/sessions` 识别工作目录匹配的未分组 Session，排除已归属其他工作区分组的会话；普通未分组 Session 可按 ID 或当前列表序号绑定，重启后也能重新识别已有绑定。路径比较兼容符号链接，默认目录创建失败时直接报告错误，不退回 Host 当前目录。
  `/sessionlist` and `/sessions` include ungrouped Sessions whose working directory matches the default IM directory, without including Sessions assigned to other workspace groups. Ordinary ungrouped Sessions can be bound by ID or current-list index, and existing bindings remain recognizable after restart. Path matching supports symbolic links; default-directory creation errors are reported instead of falling back to the Host's current directory.

### Documentation / 文档

- 新增中英文客户端接入文档并随 npm 包发布，记录服务契约、生命周期、权限及兼容边界；同步默认目录与会话命令说明。仓库提供独立的 `integrations/desktop-panel` 可选桌面接入示例，它不随 dsh-im npm 包发布，也不代表桌面端已内置入口。
  Added a bilingual client integration guide to the npm package covering the service contract, lifecycle, permissions, and compatibility, and updated default-directory and Session-command guidance. The repository includes an optional standalone `integrations/desktop-panel` integration; it is excluded from the dsh-im npm package and does not imply a built-in desktop entry.

## [4.21.2] - 2026-09-17

### Fixed / 修复

- 修复 Lark（飞书国际版）应用无法通过手动凭据入口接入的问题（[#212](https://github.com/xmanrui/dsh-im/issues/212)）。飞书设置页的「手动接入」可选择飞书或 Lark，绑定请求将所选平台传给 Host，并沿用该平台进行凭据验证、配置保存及 HTTP／WebSocket 连接；未指定平台的旧请求仍默认使用飞书。感谢 [@alpacachen](https://github.com/alpacachen) 的代码与测试贡献（[#219](https://github.com/xmanrui/dsh-im/pull/219)）。
  Fixed Lark (international Feishu) applications being unable to connect through manual credential binding ([#212](https://github.com/xmanrui/dsh-im/issues/212)). The Feishu settings page now offers a Feishu/Lark platform selector for manual setup. The selected platform is passed to the Host and used for credential verification, persisted configuration, and HTTP/WebSocket connections; existing requests without a platform still default to Feishu. Thanks to [@alpacachen](https://github.com/alpacachen) for code and tests in [#219](https://github.com/xmanrui/dsh-im/pull/219).
- 切换应用平台时清空已填写的 App ID、App Secret 和旧错误，避免跨平台复用凭据；提交期间锁定表单及平台选择，防止重复提交。补齐 Lark 绑定表单和成功提示的中英文文案，Host 仅接受 `feishu`、`lark` 或省略的平台值。
  Changing platforms clears the entered App ID, App Secret, and previous error to avoid reusing credentials across platforms. The form and platform selector are locked during submission to prevent duplicate requests. Added bilingual Lark form and success messages; the Host accepts only `feishu`, `lark`, or an omitted platform value.

### Documentation / 文档

- 补充自定义域名访问 IM 管理接口时的 HTTP 403 排查说明：通过 DSH 的 `--trusted-host` 配置域名及可选端口，反向代理需保留匹配的 Host／Origin，浏览器认证仍然必需；该文档更新不放宽访问控制。
  Documented HTTP 403 troubleshooting for IM management through custom domains: configure the domain and optional port with DSH's `--trusted-host`, preserve matching Host/Origin values through reverse proxies, and retain browser authentication. This documentation update does not relax access controls.
- 扩展局域网管理验证脚本，覆盖回环地址、局域网地址、自定义域名、未认证访问及 Host／Origin 不匹配，并等待渠道初始化完成后检查业务状态；新增 Lark 界面、RPC、配置持久化和运行时域名选择的回归测试。
  Expanded the LAN management verification script to cover loopback, LAN addresses, custom domains, unauthenticated access, and Host/Origin mismatches, waiting for channel initialization before checking business status. Added Lark regression tests for the UI, RPC validation, persisted configuration, and runtime domain selection.

## [4.21.1] - 2026-09-16

### Fixed / 修复

- 修复钉钉群聊和私聊中引用图片、文件、富文本图片及音视频附件时，模型只收到引用说明而无法读取实际内容的问题（[#211](https://github.com/xmanrui/dsh-im/issues/211)）。仅解析直接引用的一层附件，保留当前消息附件并按下载引用去重；命令、权限校验与交互路由完成后才下载。缺少下载信息或下载失败时明确提示，不再把仅有元数据的请求送入模型。
  Fixed quoted images, files, rich-text images, and audio/video attachments in DingTalk group and direct chats reaching the model as descriptions without their actual content ([#211](https://github.com/xmanrui/dsh-im/issues/211)). Only the immediate quote is resolved, current attachments are preserved, and matching download references are deduplicated. Downloads happen after command, access, and interaction routing; missing references or failed downloads report an error instead of submitting metadata alone.
- 微信文件上传改为分块流式加密，由网络背压控制读取，减少整份密文复制。将固定 60 秒上传截止时间改为 60 秒无进展超时，持续传输的大文件不再因总耗时超过一分钟被中断；重试重新创建加密流，用户取消立即停止，失败不发送文件消息，并提供明确的上传超时提示。
  Weixin file uploads now encrypt in chunks with network backpressure, reducing whole-file ciphertext copies. A 60-second idle timeout replaces the fixed upload deadline, allowing transfers that continue making progress to exceed one minute. Retries recreate the encrypted stream, caller cancellation stops immediately, and failed uploads never send a file message and report an explicit timeout when stalled.
- IM 来源块与引用块按实际消息身份配对，在支持的 Host 中拆成独立、可折叠的 `dsh-im` 上下文行；用户消息保留自己的正文，引用材料排在提问之前，并发或在途消息不会串用来源。只选择 `botId`、`chatId` 或 `threadId` 时仍正确拆分，无法生成摘要时使用「来源」标题；不支持拆分或连接外部 Harness 时保留内联回退。
  IM source and quoted-reply blocks are paired by message identity and split into separate, collapsible `dsh-im` context rows on supported Hosts. User messages retain their own text, quotations precede the question, and concurrent or in-flight prompts cannot exchange sources. ID-only field selections still split correctly and use a Source label when no readable summary exists; unsupported Hosts and external Harness connections retain the inline fallback.
- `/补充指令`（`/steer`）按执行时的增强配置记录实际下达指令者的来源，卡片使用操作者身份，菜单和消息使用发送者身份，不再借用开启该回合的消息来源。感谢 [@Librazy](https://github.com/Librazy) 的实现、测试与文档贡献（[#204](https://github.com/xmanrui/dsh-im/pull/204)）。
  `/steer` captures enhancement settings when the correction is issued and records its actual author: the card operator or the menu/message sender, rather than the author of the turn's opening message. Thanks to [@Librazy](https://github.com/Librazy) for implementation, tests, and documentation in [#204](https://github.com/xmanrui/dsh-im/pull/204).

### Changed / 变更

- 上下文增强提示词登记为会话级动态提示词上下文，不再逐条消息重复，配置变化时重新渲染。提示词中的 `{{变量}}` 按部署注册的变量解析，未知或格式错误的变量会使当前步骤失败；是否保留动态上下文由 Host 部署策略决定。
  Context-enhancement guidance is registered as Session-level dynamic prompt context instead of repeating in each message, and re-rendered when its configuration changes. `{{variable}}` references use the deployment's registered template variables; unknown or malformed references fail the current step. Host deployment policy controls whether dynamic context is retained.

### Security / 安全

- 会话增强提示词仅来自渠道捕获的配置，不从用户消息中的仿造标签回读；关闭增强时清除登记。来源块采用受限字段识别，避免将形状不符的用户 JSON 误当成插件上下文。
  Session guidance comes only from configuration captured by the channel, never from lookalike tags in user text, and is cleared when enhancement is disabled. Source blocks use restricted-field recognition so unrelated user JSON is not mistaken for plugin context.

### Documentation / 文档

- 更新上下文增强说明和钉钉引用附件修复记录，补充消息配对、纠偏来源、实际附件内容、微信流式上传、超时重试及取消的回归测试。
  Updated context-enhancement guidance and DingTalk quoted-attachment repair notes, with regression tests for message pairing, correction provenance, actual attachment content, Weixin streaming uploads, timeout retries, and cancellation.

## [4.21.0] - 2026-09-16

### Added / 新增

- Telegram 单选型 Harness 提问支持 Inline Keyboard，点击按钮即可提交，编号文字回复仍然有效。多选、超过八个选项、按钮标签不可用或平台拒绝键盘时回退到文本流程；回调数据使用短编码并校验 Telegram 的 64 字节限制（[#199](https://github.com/xmanrui/dsh-im/issues/199)）。感谢 [@wings1848](https://github.com/wings1848) 的代码、文档与测试贡献（[#206](https://github.com/xmanrui/dsh-im/pull/206)）。
  Telegram single-choice Harness questions now support inline keyboards: press a button to answer, or keep replying with numbered text. Multi-select questions, more than eight options, unusable button labels, or keyboard rejection fall back to text. Compact callback data is validated against Telegram's 64-byte limit ([#199](https://github.com/xmanrui/dsh-im/issues/199)). Thanks to [@wings1848](https://github.com/wings1848) for code, documentation, and tests in [#206](https://github.com/xmanrui/dsh-im/pull/206).

### Fixed / 修复

- Harness 提问允许 IM 与 Web／CLI 同时呈现，先作答者生效；另一端及时收回待答项和卡片。取消范围限定到当前问题，避免 IM 正常作答误取消外层 `run_code`／PTC 执行，真正的上游取消仍会传递。
  Harness questions can be presented on IM and Web/CLI together, with the first answer winning and the other side's pending question and card retired. Cancellation is scoped to the current question, so an IM answer does not cancel an enclosing `run_code`/PTC execution, while genuine upstream cancellation still propagates.
- Telegram 卡片提交前等待展示完成，拒绝提交期间的重复点击；文字回答也会回收旧键盘，旧卡片不能回答后续问题。数字标签按钮直接提交所选选项，不再把标签误解析为位置序号；手动输入数字仍按位置选择。宿主应答链仅对 `NO_PROVIDER` 静默降级，其他错误保留日志。
  Telegram card answers wait for presentation to finish, reject duplicate presses during submission, and retire keyboards after text answers so stale cards cannot answer later questions. Numeric button labels submit the exact selected option instead of being reinterpreted as positions; typed numbers still select by position. Only `NO_PROVIDER` is silently handled in the host answerer chain; other failures are logged.
- 批量输入收集期间，带引用的 `/send`、`/cancel` 和重复 `/batch` 正常提交、取消或报告进度；空闲时的 `/send`、`/cancel` 返回准确状态。命令携带的引用或附件不混入批量内容，会话标题取第一条已收录内容，而非插件框架句。首次开启批次仍需要纯文字 `/batch`。感谢 [@Librazy](https://github.com/Librazy) 的代码、文档与测试贡献（[#205](https://github.com/xmanrui/dsh-im/pull/205)）。
  During batch collection, quoted `/send`, `/cancel`, and repeated `/batch` commands submit, cancel, or report progress normally; idle `/send` and `/cancel` return accurate state messages. Command-carried quotes and attachments stay out of submissions, and Session titles use the first collected message rather than plugin framing. Starting a batch still requires plain-text `/batch`. Thanks to [@Librazy](https://github.com/Librazy) for code, documentation, and tests in [#205](https://github.com/xmanrui/dsh-im/pull/205).
- QQ 本地状态 JSON 损坏时，先以独占文件保存原始字节备份，再重建状态，避免机器人因解析失败无法启动（[#215](https://github.com/xmanrui/dsh-im/issues/215)）。恢复会重置该机器人的会话映射、消息去重和延迟投递记录，并在 Host 日志中提示；备份失败时保留原文件，读取、备份和写入失败分别通过管理接口报告。
  Corrupt QQ state JSON is backed up byte-for-byte to an exclusive file before state is rebuilt, allowing startup to recover from parse errors ([#215](https://github.com/xmanrui/dsh-im/issues/215)). Recovery resets that bot's Session mappings, message deduplication, and deferred-delivery records and reports this in Host logs. A failed backup preserves the original file; read, backup, and write failures retain distinct management-interface errors.
- 微信启动配置错误标明配置文件、从零开始的字段位置和校验原因，区分 JSON 语法、账号标识、重复账号、工作区及模型配置等问题；页面、复制诊断和参考号对应日志保持一致，不包含账号、配置值、凭据或本机绝对路径，并明确修复配置后需要重启 DSH。
  Weixin startup configuration errors identify the file, zero-based field position, and validation issue, distinguishing JSON syntax, account identity, duplicates, workspace, and model settings. The page, copied diagnostics, and correlated logs retain matching details without account identities, configuration values, credentials, or absolute local paths, and explain that DSH must restart after configuration repair.
- `dsh_im_return_file` 优先采用 Session 事件流观察到的活动回合，修复实际宿主不公开事件快照时误报 `artifact-context-required`、文件无法进入投递流程的问题；回合已结束或缺少活动证据时仍拒绝暂存。感谢 [@Dong09](https://github.com/Dong09) 的贡献（[#210](https://github.com/xmanrui/dsh-im/pull/210)）。
  `dsh_im_return_file` now prefers the active turn observed on the Session event stream, fixing `artifact-context-required` errors that blocked delivery when the host exposed no event snapshot. Staging still rejects closed turns or Sessions without activity evidence. Thanks to [@Dong09](https://github.com/Dong09) for [#210](https://github.com/xmanrui/dsh-im/pull/210).
- Telegram 移除机器人提及时使用原文偏移，避免 Unicode 大小写转换改变长度后残留提及或误删其他用户名，同时覆盖文字与媒体说明。
  Telegram mention removal uses original text offsets, avoiding retained mentions or damaged usernames when Unicode case conversion changes string length, for both text and media captions.

### Changed / 变更

- 将正常的模型思考强度说明移入帮助提示，失效配置仍在设置区显式提醒；统一 Slack、iMessage 的渠道图标与应用图标。
  Moved normal reasoning-effort guidance into the help tooltip while keeping unavailable-setting warnings visible, and aligned Slack and iMessage channel icons with their app icons.

### Security / 安全

- 减少动态正则与动态日志格式字符串，强化标识校验和配置目录错误处理；更新锁文件中的 `qs`、`sharp`／libvips 间接依赖，并将 CI Actions 固定到提交 SHA。感谢 [@johnslee1207-commits](https://github.com/johnslee1207-commits) 的代码、测试与基础设施贡献（[#214](https://github.com/xmanrui/dsh-im/pull/214)）。
  Reduced dynamic regular expressions and log format strings, strengthened identity validation and configuration-directory error handling, updated locked `qs` and `sharp`/libvips transitive dependencies, and pinned CI Actions to commit SHAs. Thanks to [@johnslee1207-commits](https://github.com/johnslee1207-commits) for code, tests, and infrastructure in [#214](https://github.com/xmanrui/dsh-im/pull/214).

### Documentation / 文档

- 同步中英文交互与批量命令说明、贡献者名单、渠道徽章和截图，并完善跨平台测试及 Windows 包校验兼容性。
  Updated bilingual interaction and batch-command guidance, contributor lists, channel badges, and screenshots, and improved cross-platform tests and Windows package verification.

## [4.20.2] - 2026-09-13

### Fixed / 修复

- 修复 Telegram 私聊在 `ask_user_question` 等待回答时，流式草稿心跳持续占用输入框、导致答案无法正常发送的问题（[#199](https://github.com/xmanrui/dsh-im/issues/199)）。需要提问或审批时，先停止本轮草稿预览与心跳，等待已在发送的草稿结束，再发送普通交互消息，避免迟到草稿覆盖问题并再次阻塞作答。
  Fixed Telegram private-chat live-draft heartbeats keeping the composer busy while `ask_user_question` waits for an answer, preventing replies from being sent normally ([#199](https://github.com/xmanrui/dsh-im/issues/199)). Questions and approvals now stop the current turn's draft preview and heartbeat and drain in-flight draft writes before sending the regular interaction message, so a late draft cannot replace the question and block replies again.
- 交互开始后，本轮后续进度不再重新激活草稿，最终回复仍正常发送；下一轮恢复正常流式预览，群聊的普通占位消息不受影响。提问仍通过编号或文字回答，本次未增加按钮协议、配置项或外部依赖。
  Later progress cannot restart the draft once interaction begins, while the final reply is still delivered normally. The next turn starts a fresh stream, and regular group-chat placeholders are unchanged. Questions still accept numbered or text replies; no button protocol, configuration option, or external dependency was added.

### Documentation / 文档

- 补充 #199 的复现、根因与修复验证记录；新增回归用例覆盖在途草稿、迟到进度、后续心跳、答案提交和最终消息投递。
  Recorded the reproduction, root cause, and validation for #199, and added regression coverage for in-flight drafts, late progress, subsequent heartbeats, answer submission, and final-message delivery.


## [4.20.1] - 2026-09-12

### Fixed / 修复

- 企业微信不再因进入单聊而自动发送菜单，重复进入、断线重连和运行时重启也保持静默；交互菜单通过 `/m` 或 `/menu` 手动打开，普通消息及其他文字命令不会额外触发菜单卡片。
  Enterprise WeChat no longer sends menus automatically on direct-chat entry, including repeated entries, reconnects, and runtime restarts. Open the interactive menu explicitly with `/m` or `/menu`; ordinary messages and other text commands do not trigger extra menu cards.
- 企业微信菜单按钮执行后仅确认操作并反馈结果，不再自动补发整组菜单；覆盖新会话、停止、压缩、状态、帮助、工作区切换及会话／模型／预设设置。保留卡片上的「重新打开菜单」入口；工作区已变化的旧卡片会提示发送 `/m` 重新选择，避免误操作。
  Enterprise WeChat menu actions now acknowledge the operation and return its result without automatically appending another set of menus. This covers new Session, stop, compact, status, help, workspace switching, and Session/model/preset settings. The card's Reopen menu action remains available; stale workspace cards prompt users to send `/m` and select again to avoid unintended actions.

### Documentation / 文档

- 同步中英文 README 与机器人命令指南，说明企业微信菜单的手动打开及操作后反馈行为。
  Updated the bilingual READMEs and bot-command guide to describe explicit Enterprise WeChat menu opening and post-action feedback.

## [4.20.0] - 2026-09-12

### Added / 新增

- 新增会话级工作区覆盖：每个会话（群线程 / 私聊）可绑定专属 DSH 工作区，未设置时回落到 bot 默认工作区。新增 `/conv` 命令（别名 `/conversation`、`/thread`）用于查看、设置、清除当前会话专属工作区，无参数时会显示当前是「显式绑定」还是「跟随 bot 默认」，并顺带列出现有工作区及序号，可直接用 `/conv <序号>` 切换；`/workspace` 保持 bot 默认级不变。主命令取 `/conv` 而非 `/thread`，是因为 Discord 客户端注册了同名原生斜杠命令，会抢占输入框。覆盖以可选增量字段 `conversationWorkspaces` 持久化到 `workspaces.json`，读取时逐条做破坏隔离，损坏时安全降级为 bot 默认。
  Added per-conversation workspace overrides: each conversation (group thread / DM) can pin its own DSH workspace, falling back to the bot default when unset. A new `/conv` command (aliases `/conversation`, `/thread`) shows, sets, or clears the current conversation's workspace; with no argument it reports whether the conversation is explicitly bound or following the bot default, and also lists the existing workspaces with their indexes so `/conv <index>` can switch directly. `/workspace` remains bot-default. The primary name is `/conv` rather than `/thread` because Discord registers a native slash command of that name and would capture the input box. Overrides persist as the optional additive `conversationWorkspaces` field in `workspaces.json`, with per-entry damage isolation and safe fallback to the bot default.

  感谢 [@baijian](https://github.com/baijian) 的实现、测试与文档，以及 [@lyzhu86](https://github.com/lyzhu86) 的方案与文档贡献（[#195](https://github.com/xmanrui/dsh-im/pull/195)）。Thanks to [@baijian](https://github.com/baijian) for implementation, tests, and documentation, and [@lyzhu86](https://github.com/lyzhu86) for ideas and documentation in [#195](https://github.com/xmanrui/dsh-im/pull/195).

### Fixed / 修复

- 微信连接与绑定失败保留具体分类和可执行的中英文恢复提示，覆盖启动、扫码、凭据读取、重连及账号移除；区分网络、超时、HTTP 状态、失效登录与文件访问问题，不再只显示笼统的离线或失败提示（[#198](https://github.com/xmanrui/dsh-im/issues/198)）。设置页支持展开和复制经过筛选的诊断详情，通过 `WX-CONN-XXXXXXXX` 参考编号关联 Host 日志，避免直接展示原始 Token、二维码链接、本地路径或消息内容。
  Weixin connection and provisioning failures retain classified, actionable bilingual recovery guidance across startup, QR login, credential reads, reconnects, and account removal. Network, timeout, HTTP, stale-login, and file-access failures are distinguished instead of collapsing into generic offline or failure messages ([#198](https://github.com/xmanrui/dsh-im/issues/198)). The settings UI can expand and copy filtered diagnostic details and correlate them with Host logs through a `WX-CONN-XXXXXXXX` reference ID, without directly exposing raw tokens, QR URLs, local paths, or message content.
- 微信账号移除后的清理失败明确报告为警告，不再恢复已删除的账号；回滚结果与主要失败分别保留，状态读取不确定时也不再误报为删除失败。自动重试的重复诊断日志会在短时间窗口内合并。
  Cleanup failures after Weixin account removal are reported as warnings without resurrecting deleted accounts. Rollback outcomes remain distinct from the primary failure, and uncertain status reads are no longer misreported as failed deletion. Repeated automatic-retry diagnostics are deduplicated within a short window.

- `/session ID` 绑定时在同一事务内清除与目标 Session 工作区冲突的对话覆盖，保留匹配的显式覆盖和原有 bot 默认工作区语义；重复 `/conv` 会核验遗留 Session 的目录归属，避免提示切换成功却在其他项目执行。补齐持久化失败、并发切换和符号链接路径的回归测试。
  `/session ID` now clears a conflicting conversation override in the binding transaction, preserving matching explicit pins and existing bot-default behavior. Repeated `/conv` verifies legacy Session ownership instead of reporting success while retaining a Session from another project. Regression tests cover persistence failures, concurrent switches, and symbolic-link paths.
- 飞书 `/sessionlist` 卡片及主菜单、钉钉会话选择器和 QQ 会话列表改用当前对话的有效工作区；工作区设置菜单仍管理 bot 默认工作区。切换后旧会话选择菜单失效，避免旧选项把新工作区切回，并新增实际渠道入口回归测试。
  Feishu `/sessionlist` cards and main-menu sessions, the DingTalk session selector, and QQ session lists now use the conversation's effective workspace. Workspace settings remain bot-default. Stale session-selection menus are rejected after a conversation workspace change, with regression tests covering channel entry points.
- 补齐会话工作区切换的提交校验：显式绑定统一记录会话代际，读取已有 Session 前捕获代际，`/model` 的既有会话与新会话路径都保留对话上下文，防止异步选模或绑定把旧工作区 Session 写回。`/session N` 与 `/sessionlist` 共用对话有效工作区，`/conv` 正确区分显式绑定与跟随默认；共享 Session 的其他对话不受单个对话切换影响。
  Completed conversation-workspace commit fencing: explicit bindings retain structured generation records, adoption captures the conversation generation before asynchronous lookups, and both `/model` paths preserve the conversation context. Delayed model selection or binding cannot restore a Session from the old workspace. `/session N` and `/sessionlist` resolve the same effective workspace, `/conv` reports explicit overrides correctly, and switching one conversation preserves other conversations sharing the Session.
- 修复对话工作区切换与消息处理并发时可能把后续消息发进旧工作区的问题：`/conv` 在开始提交时就发布代际栅栏，已在途的会话绑定会被拒绝并重新解析，消息也不会再经由切换前的会话发送；`/session` 显式绑定同样受该栅栏保护。
  Fixed messages sometimes running in the previous workspace when a conversation workspace switch overlapped message processing. `/conv` now publishes its generation fence as soon as it starts committing, so an in-flight Session binding is rejected and re-resolved and the prompt is never sent through the Session of the workspace being left behind. Explicit `/session` bindings are fenced the same way.
- 修复把对话绑定到当前 bot 默认工作区时未落盘的问题：`/conv <当前默认路径>` 现在会写入显式覆盖，之后修改 bot 默认工作区不再连带改变该对话；`/conv clear` 才回到跟随默认。
  Fixed binding a conversation to the bot's current default workspace not being persisted: `/conv <current default path>` now records an explicit override, so a later bot-default change no longer moves that conversation; only `/conv clear` goes back to following the default.
- `/sessionlist` 不带工作区参数时改为列出当前对话的有效工作区（显式传入工作区序号或绝对路径时仍以参数为准），避免在对话专属工作区里选到 bot 默认工作区的会话。
  `/sessionlist` without a workspace argument now lists the workspace the conversation effectively uses (an explicit index or absolute path still wins), so sessions from the bot default are no longer offered inside a conversation-specific workspace.
- 补齐 `/conv` 与相关提示的英文翻译，并让 Telegram 命令菜单、`/help` 与对应测试跟随命令目录自动更新。
  Added the missing English translations for `/conv` and its messages, and let the Telegram command menu, `/help`, and their tests follow the command catalog automatically.

### Documentation / 文档

- 中英文 README 补充会话专属工作区命令与微信诊断说明，统一贡献者致谢及贡献类型图例，并同步 npm 包的贡献者元数据。
  Updated bilingual READMEs with conversation-workspace commands and Weixin diagnostics, standardized contributor acknowledgements and contribution legends, and synchronized npm contributor metadata.

### Known limitations / 已知限制

- 本次微信更新改善错误诊断，不代表已复现或修复 #198 最初报告的掉线根因；再次发生时仍需结合页面诊断及对应参考编号的 Host 日志排查。
  The Weixin update improves diagnostics; it does not establish that the original disconnection reported in #198 has been reproduced or resolved. Further occurrences still require the page diagnostics and matching Host-log reference ID for investigation.

## [4.19.2] - 2026-09-11

### Fixed / 修复

- 机器人消息语言改为跟随 DeepSeek Harness 的界面语言，不再需要在 Host 配置中手动设置 `language`（[#185](https://github.com/xmanrui/dsh-im/issues/185)）。语言按「插件 `language` 配置 → DSH 语言设置项 → 设置页实际生效的界面语言」顺序解析，并把最后一项持久化到 `~/.dsh/integrations/dsh-im/interface-language.json`，因此界面语言来自浏览器语言列表、以及 Host 重启后尚无浏览器连接时，机器人仍以该语言回复。切换语言即时生效：无需重启 Host，Telegram 命令菜单也会重新下发，无需重连机器人。中文仍是兜底语言，已显式配置 `language` 的用户行为不变。
  Bot message language now follows the DeepSeek Harness interface language instead of requiring a manual `language` entry in the Host config ([#185](https://github.com/xmanrui/dsh-im/issues/185)). It resolves from the plugin's `language` option, then DSH's Language setting, then the interface language the settings page is actually rendered in, and it persists that last layer to `~/.dsh/integrations/dsh-im/interface-language.json` — so a browser-derived interface language, and a Host restart before any browser connects, both keep answering in the reader's language. Switching applies live: no Host restart, and the Telegram command menu is re-sent without reconnecting the bot. Chinese remains the fallback, and an explicitly configured `language` behaves exactly as before.

  感谢 [@grloper](https://github.com/grloper) 的贡献（[#189](https://github.com/xmanrui/dsh-im/pull/189)）。Thanks to [@grloper](https://github.com/grloper) for [#189](https://github.com/xmanrui/dsh-im/pull/189).

- 界面语言回传在连接尚未就绪或 Host 持久化失败时自动重试，渠道启动前先完成语言解析；Telegram 连接期间发生的语言切换会在就绪后补发命令菜单。补齐 Telegram 思考占位、降级投递状态和 Discord 新线程提示的英文翻译。
  Interface-language reporting retries when the Connection is not ready or Host persistence fails, and language resolution completes before channels start. Telegram catches up on command-menu changes made while connecting. Added English translations for Telegram thinking placeholders and fallback-delivery status, plus Discord's new-thread notice.

### Known limitations / 已知限制

- Telegram 客户端可能缓存旧的 `/` 命令菜单；重新打开客户端可刷新。输入框旁的 Menu 按钮由 Telegram 客户端自身语言决定，不随 DSH 语言设置改变。
  Telegram clients may cache the previous `/` command menu; reopen the client to refresh it. The Menu button beside the input follows Telegram's own client language, not the DSH language setting.

### Documentation / 文档

- 新增 `scripts/verify-interface-language.mjs`：使用原版 DSH CLI 与独立临时 home，通过真实 `/api` 通道端到端验证界面语言解析顺序、即时切换、重启后行为与运维固定值；提供机器人 Token 时还会断言 Telegram 侧实际存储的命令菜单，并在结束后恢复原菜单。
  Added `scripts/verify-interface-language.mjs`, an end-to-end check running the unmodified DSH CLI with an isolated temporary home. It asserts each interface-language resolution layer over the real `/api` carrier, live switching, restart behavior, and the operator pin. Given a bot token it also asserts the command menu Telegram itself stores, and restores the original menu afterwards.
- 验证脚本在 HTTP 启动后有界等待语言接口就绪，避免插件异步加载期间的临时 `404` 导致重启检查误报失败。
  The verification script waits for language-route readiness with a bounded timeout after HTTP startup, avoiding false restart failures from temporary `404` responses during asynchronous plugin activation.

## [4.19.1] - 2026-09-11

### Fixed / 修复

- 飞书 Web／CLI 会话同步按真实 Session 和回合区分过程卡，修复连续提问共用卡片或答案被覆盖的问题；长时间思考或工具执行不再因静默 90 秒被误判完成，改为通过真实结束事件或历史记录确认收尾。
  Feishu Web/CLI Session sync now separates process cards by Session and turn, preserving answers across consecutive prompts. Long reasoning or tool calls are no longer treated as completed after 90 seconds of silence; completion requires a real terminal event or a matching history record.
- 同步协调器等待完整答案实际写入卡片后才跳过该目标的最终文字；卡片创建或最后更新失败时保留文字兜底，并按渠道、机器人和目标隔离，避免同名目标相互影响。普通 IM 回合在事件入队前记录归属，避免额外生成同步卡片。
  The sync coordinator suppresses final text for a target only after its complete answer is successfully delivered to the card. Card creation or final-update failures retain text fallback, with channel, bot, and target isolation preventing same-named targets from interfering. IM-origin ownership is captured before event queuing to avoid unwanted mirror cards.
- 飞书同步卡片每次成功更新后保存最新快照与内容块，插件重载后沿用原卡片，并从历史读取最终答案，保留已封存的长答案分片；恢复投递失败保留记录重试，成功后才清理。缺少回合信息的旧记录保留原样，不以空卡片覆盖已有内容。
  Feishu sync cards persist their latest successful snapshot and content blocks. After plugin reload, recovery reuses the original card and reads the final answer from history while retaining sealed continuation chunks. Failed recovery keeps records for retry; cleanup follows successful delivery. Legacy records without turn information are left untouched instead of overwriting existing content with empty cards.

### Changed / 变更

- 优化机器人卡片的名称区域：截断的长名称支持悬停或键盘聚焦查看完整提示，提示避开视口边缘并可用 Escape 关闭；收紧横向间距，窄屏下名称与状态保持同一行。别名编辑图标默认更淡，悬停或聚焦时突出显示。
  Improved bot-card name presentation: truncated names expose a full tooltip on hover or keyboard focus, kept within the viewport and dismissible with Escape. Tighter horizontal spacing keeps names and status on one row on narrow screens. Alias-edit icons are subtler at rest and highlighted on hover or focus.

## [4.19.0] - 2026-09-10

### Added / 新增

- 十一个 IM 渠道的机器人卡片均支持自定义别名，点击名称旁的铅笔即可编辑；保存后立即显示，无需重启或重连，也不会清除会话绑定。原平台名称始终保留，清空别名或点击恢复即可还原；别名仅影响本机设置页，不会修改平台上的机器人名称（[#188](https://github.com/xmanrui/dsh-im/issues/188)）。
  Bot cards across all eleven IM channels support custom aliases through the pencil beside the name. Changes appear immediately without restarting, reconnecting, or clearing Session bindings. The original platform name is retained and can be restored by clearing or resetting the alias; aliases affect only the local settings UI, not the bot's platform identity ([#188](https://github.com/xmanrui/dsh-im/issues/188)).
- 已开启「会话双向同步」的飞书私聊可用实时过程卡展示当前 Session 中的 Web／CLI 回合，包含用户提问引用、思考与工具过程、长答案续卡和最终收尾；按投递目标避免重复发送最终文字，其他同步目标保留原有投递。感谢 [@C3H3-AI](https://github.com/C3H3-AI) 的贡献（[#186](https://github.com/xmanrui/dsh-im/pull/186)）。
  Feishu DMs with two-way Session sync enabled can mirror Web/CLI turns in the current Session as live process cards, including the quoted question, reasoning and tool progress, continuation cards for long answers, and final sealing. Final-text deduplication is scoped to the mirrored delivery target, preserving delivery to other synced targets. Thanks to [@C3H3-AI](https://github.com/C3H3-AI) for [#186](https://github.com/xmanrui/dsh-im/pull/186).

### Fixed / 修复

- 修复机器人保存的模型已失效且聊天尚未绑定 Session 时，连 `/model` 也无法切换的问题：显式选模创建 Session 时不再继承旧模型与思考强度，仍在核验所选模型后绑定会话；普通消息和已有 Session 的行为保持不变（[#192](https://github.com/xmanrui/dsh-im/issues/192)）。
  Fixed `/model` being blocked by an unavailable saved bot model when the chat has no bound Session. Explicit model selection creates the Session without inheriting the old model or reasoning level, then verifies the selection before binding. Normal messages and existing-Session behavior remain unchanged ([#192](https://github.com/xmanrui/dsh-im/issues/192)).
- 同时识别旧版 `model-unavailable` 和新版 `session/model-unavailable` 错误，并补全中英文恢复指引：先用 `/models` 查询，再用 `/model <序号>` 修复当前聊天。此操作不会改写机器人的默认模型；若要修复之后新建的 Session，仍需在机器人卡片中更新默认模型。
  Recognized both legacy `model-unavailable` and current `session/model-unavailable` errors with bilingual recovery guidance: list available models using `/models`, then recover the current chat with `/model <index>`. This does not rewrite the bot's default model; update the bot card to fix future Sessions as well.

## [4.18.1] - 2026-09-10

### Changed / 变更

- IM 管理接口的默认 `rpcAuthority` 从 `loopback` 改为 `trusted-host`，沿用 Harness 的浏览器认证与 Host／Origin 信任检查，修复已认证的受信任局域网访问仍被插件拒绝的问题（[#187](https://github.com/xmanrui/dsh-im/issues/187)）。显式配置的 `loopback` 继续生效；插件更新和入站 TTL 管理仍始终仅限本机。需要保持原默认限制的用户可设置 `rpcAuthority: loopback`。
  Changed the default IM management `rpcAuthority` from `loopback` to `trusted-host`, relying on Harness browser authentication and Host/Origin trust checks so authenticated, trusted LAN access is no longer rejected by the plugin ([#187](https://github.com/xmanrui/dsh-im/issues/187)). Explicit `loopback` settings remain effective, and plugin updates and inbound-TTL management stay local-only. Set `rpcAuthority: loopback` to retain the previous default restriction.

### Fixed / 修复

- Telegram 私聊 Rich Draft 在长时间思考或工具执行期间定时刷新，避免临时预览过期；慢网络下跳过尚未完成的心跳，发送最终答案或错误提示前停止调度，避免重复刷新积压拖延收尾。感谢 [@geekyfoxlab](https://github.com/geekyfoxlab) 的贡献（[#175](https://github.com/xmanrui/dsh-im/pull/175)）。
  Telegram private-chat Rich Drafts stay refreshed during long reasoning or tool calls. Pending heartbeats skip redundant ticks on slow networks, and scheduling stops before final or error delivery so repeated refreshes cannot delay completion. Thanks to [@geekyfoxlab](https://github.com/geekyfoxlab) for [#175](https://github.com/xmanrui/dsh-im/pull/175).

### Documentation / 文档

- 更新中英文管理访问说明，并新增使用原版 DSH、独立临时 profile 和空机器人配置的 HTTP 集成验证脚本，覆盖登录、Host／Origin 检查、默认访问和显式回环限制。该测试经回环 TCP 模拟局域网 Host／Origin，不替代跨设备浏览器验收。
  Updated bilingual management-access guidance and added an HTTP integration check using unmodified DSH, an isolated temporary profile, and no bot credentials. It covers login, Host/Origin checks, default access, and explicit loopback restrictions. LAN Host/Origin values are exercised over loopback TCP; this does not replace a browser check from another device.

## [4.18.0] - 2026-09-09

### Added / 新增

- 新增 macOS 原生 iMessage 渠道，通过本机 Messages.app 收发文本私聊，无需 BlueBubbles 或第三方网关；支持权限检查、连接管理、独立联系人会话和主动文字投递。每个 macOS 用户仅提供一个本机身份，需手动授予完全磁盘访问和 Messages 自动化权限；首版不支持群聊、图片或附件。接入说明见 [iMessage 指南](docs/imessage.md)。感谢 [@cherryFloris](https://github.com/cherryFloris) 的贡献（[#183](https://github.com/xmanrui/dsh-im/pull/183)）。
  Added a native macOS iMessage channel for text DMs through the local Messages.app, without BlueBubbles or a third-party gateway. It includes permission checks, connection management, separate contact Sessions, and proactive text delivery. Each macOS user has one local identity and must manually grant Full Disk Access and Messages automation permissions; the MVP does not support groups, images, or attachments. See the [iMessage guide](docs/imessage.md). Thanks to [@cherryFloris](https://github.com/cherryFloris) for [#183](https://github.com/xmanrui/dsh-im/pull/183).

### Fixed / 修复

- iMessage 支持同一 Apple ID 自聊指令，只处理已投递回本机的接收副本；回复统一携带持久化的 `🤖 DSH` 标记并跳过机器人回声，避免重复处理和重启后的回复循环。首次启用从最新消息游标开始，避免回放旧消息。
  iMessage supports self-chat commands under the same Apple ID by processing only incoming copies delivered to the Mac. Replies carry a persistent `🤖 DSH` marker, and bot echoes are ignored to prevent duplicate processing and reply loops after restarts. First-time activation starts at the latest message cursor instead of replaying old messages.
- 正确识别斜杠分隔的 Agent Preset 错误码，保留安全诊断原因，并在现代 Harness 适配层透传直接返回的 DSH RemoteError；中英文提示明确说明通过 `/presetlist`、`/preset` 和 `/new` 重选并新建会话，或恢复原 Preset 后继续旧会话。
  Recognized slash-separated Agent Preset error codes, retained safe diagnostic reasons, and preserved direct DSH RemoteErrors through the modern Harness adapter. Bilingual guidance explains how to select an available preset with `/presetlist` and `/preset`, then start a new Session with `/new`, or restore the original preset to continue an existing Session.

### Known limitations / 已知限制

- 原版 DSH `0.1.5-alpha.1` 恢复旧会话时仍可能将 Preset 错误包装为 `gateway/internal`，导致插件无法按结构化错误码分类；企业微信相关日志的附加诊断仍有缺口。本版不宣称完整解决 [#184](https://github.com/xmanrui/dsh-im/issues/184)。
  Unmodified DSH `0.1.5-alpha.1` can still wrap preset failures during existing-Session recovery as `gateway/internal`, preventing classification from structured error codes. Related WeCom logs still lack some diagnostic details. This release does not fully resolve [#184](https://github.com/xmanrui/dsh-im/issues/184).

## [4.17.1] - 2026-09-09

### Fixed / 修复

- 修复原版 DSH `0.1.5-alpha.1` 的 IM 管理接口兼容性，统一通过 Connection 的公开 `/api` Fetch 接口承载十个 IM 渠道、Office、更新、入站 TTL 和主动投递管理，无需修改或重新编译 DSH；继续兼容已支持的四个原版 DSH 版本。
  Fixed IM management compatibility with unmodified DSH `0.1.5-alpha.1`. Ten IM channels, Office, updates, inbound TTL, and proactive-delivery management now share Connection's public `/api` Fetch interface without modifying or rebuilding DSH, while retaining compatibility with the four previously supported DSH releases.
- 保留原生请求关联、取消信号和业务错误，并补全旧处理器缺少的错误详情。管理接口继续执行默认回环访问限制；`trusted-host` 复用 DSH 的浏览器认证与 Host／Origin 检查，更新和入站 TTL 管理始终仅允许回环访问。
  Preserved native request correlation, cancellation, and business errors, filling in error details omitted by older handlers. Management access remains loopback-only by default; `trusted-host` relies on DSH browser authentication and Host/Origin checks, while update and inbound-TTL management always remain loopback-only.

### Documentation / 文档

- 更新中英文兼容说明和元数据，记录五个原版 DSH Web profile 的兼容矩阵，以及飞书、钉钉、企业微信和 Telegram 的真实收发验证。升级插件后需重启 Host 并刷新设置页，使两端加载同一版插件。
  Updated bilingual compatibility guidance and metadata, documenting the five-version compatibility matrix for unmodified DSH Web profiles and real-message checks for Feishu, DingTalk, WeCom, and Telegram. Restart the Host and refresh settings after upgrading so both sides load the same plugin version.

## [4.17.0] - 2026-09-09

### Added / 新增

- 飞书新增实时过程卡，将任务步骤和最终答案在卡片内更新，工具摘要与过程说明可折叠；支持长答案续卡、交互前换卡和停止状态。任务过程展示可选不显示过程、实时过程卡或逐步直播；新接入机器人默认实时过程卡。
  Feishu gains process cards with in-place progress and answers, collapsible tool summaries and notes, long-answer continuation cards, interaction rotation, and stopped status. Users can choose no process, a live process card, or per-step messages; new bots default to the process card.

### Fixed / 修复

- 修复已有过程卡收尾时末块覆盖首块，长答案按顺序完整投递；卡片封存或续卡发送失败时沿用完整 post 答案兜底。
  Preserve every answer chunk in order when completing an existing process card. Failed sealing or continuation creation falls back to the complete post answer.

- 旧机器人缺少呈现模式时保留逐条消息行为，明确保存的模式及关闭状态不变；扫码和手动凭据新接入采用一致默认值。
  Existing bots without a stored mode retain per-step posts, preserving explicit modes and disabled settings. QR and manual-credential onboarding use the same new-bot defaults.

## [4.16.1] - 2026-09-09

### Fixed / 修复

- 钉钉 AI Card 改为在创建并投放时同时写入可见的思考提示，避免先出现空白卡片；首次流式更新失败时保留已显示的卡片，后续仍可原位完成。
  DingTalk AI Cards now include visible thinking text in the combined create-and-deliver request, avoiding an initially blank card. A failed initial streaming update keeps the visible card available for later in-place completion.

- 修复钉钉 AI Card 完成后正文消失或继续显示处理中：先结束流式组件，再将完整回答和完成状态持久化到模板实际使用的 `msgContent` 字段，保持正文可见。
  Fix DingTalk AI Cards losing their answer or remaining in the processing state after completion. The stream is finalized first, then the full answer and completed state are persisted in the template's visible `msgContent` field.

- 钉钉卡片创建、流式更新或最终状态写入失败时，恢复完整文字回答和安全错误提示的兜底投递，避免卡片失败被误记为已成功送达而丢失结果。
  Restore full-text answers and safe error-message fallback when DingTalk card creation, streaming updates, or final-state persistence fail, preventing failed cards from being treated as successful delivery and losing the result.

## [4.16.0] - 2026-09-09

### Added / 新增

- 新增实验性企业微信自建应用渠道（`wecom-app`），成为第十个 IM 渠道：通过加密 HTTP 回调接收消息，支持多应用独立配置、私聊流式回复、图片输入、结果文件回传与主动投递目标。成员关注企业的微信插件后可在微信中对话，微信端自动降级为分段文字；接入需要公网回调与企业可信 IP 配置。回调监听按需启动，移除最后一个应用后关闭。接入步骤见[中文指南](docs/企业微信自建应用接入.md)和[英文指南](docs/企业微信自建应用接入.en.md)。
  Adds the experimental WeCom self-built app channel (`wecom-app`) as the tenth IM channel, with encrypted HTTP callbacks, independent multi-app configuration, private-chat streaming, image input, result files, and proactive delivery targets. Members can chat from WeChat through the enterprise's WeChat plugin, with segmented-text fallback there. Setup requires a public callback route and trusted IP configuration. The callback listener starts on demand and stops when the last app is removed. See the linked Chinese and English setup guides.

- 机器人设置新增显式的「思考强度」选择，档位、说明和默认值来自 DSH 当前模型；每个机器人独立保存，切换模型时恢复新模型默认强度，仅影响之后新建的会话，不改变已有会话或进行中的回答。
  Bot settings now expose reasoning-effort choices using the current model's levels, descriptions, and defaults from DSH. Each bot saves its own override; changing models restores the new model's default effort. Changes apply only to future Sessions, leaving existing Sessions and in-progress replies unchanged.

- 飞书分步直推在静默 20 秒后显示「正在思考中」及运行时长，并原位定时更新。出现实际进度、问题或审批，以及回合结束时会尝试撤回；撤回失败最多重试三次，迟到的状态消息也会清理，避免重复状态和残留提示。
  Feishu Step Push shows a thinking-status message with elapsed time after 20 seconds of silence and periodically updates it in place. Real progress, questions, approvals, and turn completion trigger cleanup. Failed recalls allow up to three attempts, and late-arriving status messages are also cleaned up to prevent duplicates and stale notices.

- 飞书提问卡片新增自定义答案入口，提交后将原卡片更新为已回答状态并展示选择结果；重复或过期点击会提示已回答，避免重复提交。
  Feishu question cards add a custom-answer entry and update the original card with its answered state and selected result after submission. Repeated or stale clicks report that the question was already answered instead of submitting again.

### Changed / 变更

- Telegram 原生命令菜单与文字帮助改为共用命令目录，启动和重连时生成本地化完整菜单，自动纳入历史、推理等级等命令及别名；删除的命令不再残留，空目录会清空旧菜单。菜单同步失败不会阻止机器人连接。
  Telegram's native command menu and text help now share one command catalog. Startup and reconnection generate the complete localized menu, including history, reasoning commands, and aliases. Removed commands no longer linger, an empty catalog clears the previous menu, and synchronization failures do not block connection.

### Fixed / 修复

- 修复飞书提问或审批前后的流式消息顺序：卡片写入串行化，交互卡片展示后才继续后续回复，并按已展示正文去重；临时工具状态不再混入固定正文，最终卡片使用最新正文快照，避免旧过程重播、重复回答和正文丢失。
  Feishu serializes streaming-card writes and resumes subsequent replies only after a question or approval is presented, deduplicating already displayed text. Transient tool statuses stay out of the frozen answer prefix, and final cards use the latest text snapshot, preventing replayed progress, duplicate answers, and lost text.

- 各渠道与 AI Office 在初始化期间或启动失败后仍保留管理 RPC，返回可读、脱敏的初始化或失败信息，并清理部分启动的资源，避免设置页因处理器未注册而只显示 404。
  All channels and AI Office retain their management RPC during initialization and after startup failure, returning readable, sanitized status or error information and cleaning up partially initialized resources instead of leaving settings requests with an unregistered-handler 404.

- 企业微信菜单发送错误现在区分权限、限流、断连与结果不确定等情况；仅在明确且可降级的卡片拒绝后回退文字，结果不确定时保留卡片操作状态并避免重复发送。菜单恢复成功后清除对应旧错误，不覆盖模型错误或并发请求的新错误。
  WeCom menu delivery now distinguishes permission, rate-limit, disconnection, and uncertain-outcome errors. Only definite, eligible card rejections fall back to text; uncertain delivery retains card interaction state without duplicate sends. Successful menu recovery clears its own previous error without overwriting model failures or newer concurrent errors.

- 设置页恢复显示完整渠道导航列表，并将飞书分步直推说明移入帮助提示，减少设置项拥挤。
  Settings show the complete channel navigation list again, and Feishu Step Push guidance moves into its help tooltip to reduce clutter.

## [4.15.0] - 2026-09-08

### Added / 新增

- 本机 Host 的九个 IM 渠道与 AI Office 会话自动追加渠道前缀（如「微信 · 标题」），保留自动标题的来源与后续生成能力；不会调用手动重命名接口锁定标题，重复生成和重启不会叠加前缀。已有会话在加载时补齐；显式连接远程 `harnessBaseUrl` 时需在目标 Host 上安装插件。
  Sessions from all nine IM channels and AI Office on the local Host automatically receive channel prefixes such as “WeChat · Title”, preserving automatic title provenance and later generation. Prefixes do not use manual rename or pin titles, and do not stack across regeneration or restarts. Existing Sessions are decorated when loaded; explicit remote `harnessBaseUrl` connections require the plugin on the destination Host.

- Web 会话列表和搜索结果将渠道文字前缀显示为现有渠道 Logo，无需修改 DSH。浏览器适配保留原始文字节点、读屏信息和行操作；不兼容的页面结构或图标加载失败时保留文字前缀，插件卸载后恢复原始显示。
  Web Session lists and search results show existing channel logos in place of textual prefixes, without modifying DSH. The browser adapter preserves original text nodes, accessible names, and row actions, keeps text on incompatible page structures or image-load failures, and restores the original display on unload.

- 飞书群聊默认接收其他机器人明确 @ 当前机器人的消息，无需新增开关；仍遵守群聊白名单、命令权限与消息去重规则，未 @、自发和机器人私聊消息继续忽略。扫码新建应用与“补全权限”/`/repair` 流程同时申请接收机器人 @ 消息所需的飞书权限。
  Feishu group chats accept explicit mentions from other bots by default, while preserving group allowlists, command permissions, and deduplication. Unaddressed messages, self-sent messages, and bot DMs remain ignored. New-app QR onboarding and Complete permissions / `/repair` request the required Feishu bot-mention scope.

### Fixed / 修复

- 修正渠道标题监听器的 Host 启动回调返回值，避免 DSH 将其判为无效 effect 并卸载监听器，导致真实飞书等会话不显示渠道标识；回归验证覆盖完整插件启动流程及先命名、后接收 IM 消息的会话。
  Correct the channel-title observer's Host startup return value so DSH does not reject it as an invalid effect and unload the observer. Regression checks cover full plugin activation and Sessions titled before their first IM message.

## [4.14.0] - 2026-09-08

### Added / 新增

- 飞书机器人新增默认关闭的「分步直推」设置，支持按机器人独立开启并即时应用，无需重连。开启后，以独立富文本消息逐步推送工具调用及参数摘要、过程说明和已完成的助手消息，最终回答以支持 Markdown 的富文本投递；包含发送节流与单轮过程消息上限，达到上限仍会投递最终回答，关闭时保留原有流式卡片体验。
  Feishu bots gain an opt-in Step Push setting that applies per bot without reconnecting. It delivers tool calls with argument excerpts, progress notes, and completed assistant messages as separate rich-text posts, followed by a Markdown-capable final answer. Throttling and a per-turn progress-message cap limit traffic without suppressing the final answer; disabling the setting preserves the existing streaming-card experience.

### Fixed / 修复

- 飞书分步直推的长回答按富文本 JSON 编码后的字节数分段，兼顾中文、转义字符与 emoji 边界；中途投递失败时仅从失败分段恢复，避免重复已成功发送的内容。补齐限流重试、富文本到文字的降级和失败状态记录，防止最终回答未送达却被标记为成功。
  Feishu Step Push splits long answers by encoded rich-text JSON bytes, accounting for CJK text, escaped characters, and emoji boundaries. Delivery resumes at a failed chunk without repeating the successful prefix. Rate-limit retries, rich-text-to-text fallbacks, and failure reporting prevent undelivered final answers from being marked successful.

- 飞书已有话题内的回复现在按实际会话结构留在原话题，不再受「群聊以话题方式回复」开关影响；该开关仅控制是否为普通群聊消息自动创建话题。
  Replies in existing Feishu topics now stay in their original thread based on the conversation structure, regardless of the group-topic reply switch. That switch only controls automatic topic creation for ordinary group messages.

- `dsh_im_return_file` 在新版 DSH Session 使用 `snapshotEvents()` 时，现在可以再次识别当前 Turn 并回传文件；同时保留旧 `session.events` 路径。
  `dsh_im_return_file` once again recognizes the current turn and returns files when running against modern DSH Sessions that expose `snapshotEvents()`, while retaining the legacy `session.events` path.

- 兼容旧版持久化投递目标中重复保存的 `targetId`，修复微信等渠道旧配置的加载；仅在该字段与目标映射键一致时归一化，标识不一致的损坏记录仍会被拒绝。
  Legacy delivery targets with a redundantly stored `targetId` now load correctly for WeChat and other channels. Normalization is limited to IDs matching the target map key; inconsistent or corrupted records remain rejected.

## [4.13.0] - 2026-09-06

### Added / 新增

- 九个 IM 渠道新增统一的超时任务结果补发：前台等待超时后继续跟踪原 Harness 回合，完成后向原聊天或线程补发最终文字或终态通知，支持 Host 重启和连接恢复后继续检查。`/stop` 可精确停止当前聊天的待完成回合，换绑会话后不再补发旧结果；明确发送失败最多尝试三次，结果不确定时停止自动重试。此机制不重放文件产物、问题或审批，仍受平台发送权限与配额限制。
  All nine IM channels now share deferred task delivery: after the foreground reply wait times out, the original Harness turn remains tracked and its final text or terminal notification is delivered to the original chat or thread, including after Host restarts or reconnection. `/stop` can precisely cancel the chat's pending turn, and rebinding the Session prevents delivery of old results. Definite send failures allow up to three attempts; uncertain outcomes stop automatic retries. Files, questions, and approvals are not replayed, and platform permissions and quotas still apply.

- 钉钉新增 `/m`、`/menu` 原生下拉菜单，支持会话、工作区、Agent 预设和模型选择，以及新会话、历史、停止、压缩、状态与帮助按钮；选择后立即生效并更新原卡片。使用插件内置共享模板，无需为每个机器人配置模板；菜单 30 分钟或 Host 重启后失效。
  DingTalk adds native `/m` and `/menu` dropdown menus for Sessions, workspaces, Agent Presets, and models, with New, History, Stop, Compact, Status, and Help buttons. Selections apply immediately and update the original card. The bundled shared template requires no per-bot template configuration; menus expire after 30 minutes or a Host restart.

- QQ 新增 `/m`、`/menu` 按钮与数字菜单，覆盖会话、工作区、模式／预设、模型、新会话、停止、压缩、补充指令、归档显示切换、状态与帮助。长列表按快照分页，菜单按聊天和操作者隔离并沿用命令权限；按钮被平台明确拒绝时回退数字选择。旧菜单、重复点击和已变化的会话／工作区不会执行操作，审批、提问和批量输入保留原有优先级。
  QQ adds `/m` and `/menu` button and numbered menus for sessions, workspaces, modes/presets, models, new sessions, stop, compact, steering, archived-session visibility, status and help. Lists paginate over stable snapshots; menus are scoped to the chat and actor and use existing command permissions. Definite platform rejections fall back to numbered text. Stale menus, repeated clicks and changed session/workspace contexts cannot execute actions; questions, approvals and batch input retain priority.

### Fixed / 修复

- 兼容新版 Harness 命令接口的 `submittedAttachments` 参数，修复 QQ 菜单实测中发现的压缩失败；保留旧版无附件参数及 `images` 接口，仅在明确的调用前参数校验失败时适配重试。
  Support the newer Harness command descriptor's `submittedAttachments` argument, fixing compaction discovered during QQ menu testing. Older argument-free and `images` descriptors remain supported; adaptation retries only exact argument validation failures before command dispatch.

- 微信主动投递、连接测试和延迟任务结果现在复用对应用户最近的 `context_token`，并在 Host 重启后恢复；上下文按机器人登录与用户隔离，更换登录凭据后清理，补齐原先遗漏的会话上下文。主动发送失败会在账号状态中保留脱敏诊断与恢复建议，健康轮询不会覆盖发送错误。升级后需收到一次用户消息建立缓存，此修复不能解除 iLink 的发送额度和会话时效限制。
  WeChat proactive delivery, connection tests, and deferred task results now reuse the recipient's latest `context_token` and restore it after Host restarts. Context is isolated by bot login and recipient and cleared when login credentials change, supplying conversation context that was previously omitted. Proactive failures retain sanitized diagnostics and recovery guidance in account status, even while polling remains healthy. An inbound user message is needed to populate the cache after upgrading; this does not remove iLink sending quotas or conversation lifetime limits.

- 企业微信流式回复在完成、停止或失败后会清除临时思考与工具进度文字，保留最终回答或结果提示。
  Enterprise WeChat clears transient thinking and tool-progress text when a streamed reply completes, stops, or fails, preserving the final answer or outcome message.

- 机器人账号卡片收起时，标题栏的帮助提示不再被卡片边缘裁切。
  Help tooltips in collapsed bot-card headers are no longer clipped by the card edges.

## [4.12.0] - 2026-09-06

### Added / 新增

- 企业微信新增 `/menu`、`/m` 原生交互菜单，可通过下拉框选择会话、模型、Agent 预设和工作区，并使用新会话、停止、压缩、状态与帮助按钮；长列表支持分页，收到平台每日进入单聊事件时也会展示菜单。菜单操作沿用文字命令权限，30 分钟或插件重启后过期，卡片无法投递时提供文字命令降级。
  Enterprise WeChat adds native `/menu` and `/m` menus with dropdowns for Sessions, models, Agent Presets, and workspaces, plus New, Stop, Compact, Status, and Help buttons. Long lists support pagination, and the platform's daily direct-chat entry event also opens the menu. Actions use existing text-command permissions; menus expire after 30 minutes or a plugin restart, with text-command fallback when cards cannot be delivered.

- 九个 IM 渠道的账号卡片现在默认收起详细设置，点击账号标题或使用 Enter／空格即可展开与收起，便于管理多个机器人；折叠区域的控件不会继续占用键盘焦点，并尊重系统的减少动画设置。
  Account cards across all nine IM channels now collapse their detailed settings by default. Click the account header or press Enter/Space to toggle them for easier multi-bot management. Collapsed controls are excluded from keyboard focus, and animations respect reduced-motion preferences.

### Changed / 变更

- WhatsApp 回复改为每秒编辑同一条消息，逐步显示工具进度和生成中的回答；最终回复原位定稿，长回复自动分段。创建或完成流式消息失败时回退为完整文字回复，断开机器人时会取消待发送的预览。
  WhatsApp now edits the same message at one-second intervals to show tool progress and generated text, finalizes the answer in place, and splits long replies. Failed stream creation or finalization falls back to a complete text reply, and disconnecting the bot cancels queued previews.

### Fixed / 修复

- 删除首个账号后，其余账号的折叠样式与展开／收起操作现在会正常保留。
  Removing the first account no longer removes the shared collapse styles or disrupts toggling for the remaining accounts.

## [4.11.0] - 2026-09-05

### Added / 新增

- 已保存的私聊投递目标新增默认关闭的「会话双向同步」开关。开启后，DSH Web／CLI 在该私聊当前 Session 中提交的用户文字和完成后的助手文字会通过原机器人同步回私聊；IM 自身输入不会重复投递。九个 IM 渠道共用同一实现，自动跟随 `/session`、`/new` 和工作区切换后的当前会话；首版仅支持当前 Host 的私聊文字，不支持显式远程 `harnessBaseUrl`、群聊、Topic 或 Thread。
  Saved direct-message delivery targets now have an opt-in **Two-way Session sync** switch. When enabled, user text submitted from DSH Web/CLI and the completed assistant text in that DM's current Session are mirrored through the original bot, while IM-originated input is never duplicated. One shared implementation covers all nine IM channels and follows the current Session across `/session`, `/new`, and workspace changes. The first version supports text DMs on the current Host only, excluding explicit remote `harnessBaseUrl` connections, groups, Topics, and Threads.

- 九个 IM 渠道的每个机器人新增独立模型设置，可从 Host 当前可用模型中选择或跟随默认；设置只影响之后新建的 Session，已有 Session 与正在生成的回复不变。
  Every bot across all nine IM channels now has an independent model setting, selectable from the Host's current model catalog or left to follow the default. The setting applies only to newly created Sessions and does not alter existing Sessions or in-progress replies.

### Changed / 变更

- npm 包元数据新增已验证兼容 DSH `0.1.3-alpha.1`；兼容测试使用官方发布提交 `d347e70`，并完成九渠道各一台机器人的真实主动投递与双向同步冒烟。
  npm package metadata now declares verified compatibility with DSH `0.1.3-alpha.1`. Compatibility testing used official release commit `d347e70` and completed real proactive-delivery and two-way-sync smoke tests with one bot on each of the nine channels.

- 飞书的「群聊响应方式」与「群聊以话题方式回复」已从机器人卡片主页移入该机器人的设置页，使卡片布局与其他渠道保持一致。
  Feishu's “Group response mode” and “Reply to group chats as topics” controls have moved from the bot-card overview into that bot's settings page, aligning the card layout with the other channels.

### Fixed / 修复

- 九个 IM 渠道现在会按 step 顺序保留同一 Turn 的全部助手正文，并用定稿消息替换同 step 的流式草稿；多 step 回答不再在最终投递或进入新 step 时只剩最后一段。
  All nine IM channels now retain every assistant text step in turn order and replace each step's streamed draft with its canonical message, preventing multi-step replies from collapsing to the final fragment during streaming or final delivery.

## [4.10.0] - 2026-09-05

### Added / 新增

- 入站附件改为按时间戳目录持久落盘，并新增全局保留时长（TTL）设置：`-1` 永久保留、`0` 每轮对话结束后立即删除、`1-8760` 整数小时后自动清理，默认 `168` 小时（7 天）；清理在进程启动、每 30 分钟及设置页手动触发时执行，进行中对话的目录会被跳过。通用设置通过顶部 GitHub 按钮右侧的齿轮进入，附件保留功能位于首个「附件」Tab；取值说明收纳在标题右侧的问号中，修改后通过「保存」按钮明确提交。清扫会拒绝位于工作区外的符号链接附件目录。历史 `turn-` 目录及无法解析的目录不参与清理，需要手动删除。清扫仅覆盖各渠道当前配置的工作区；Bot 通过 `/workspace` 切换工作区后，旧工作区中已持久化的附件目录不再参与自动清理，需手动删除。
  Inbound attachments now persist under timestamped directories with a global retention (TTL) setting: `-1` keeps them forever, `0` deletes each directory right after its turn ends, and whole hours `1-8760` clean them automatically, defaulting to `168` hours (7 days). Sweeps run at process startup, every 30 minutes, and on demand from the settings page, always skipping directories owned by in-flight turns. General settings open from the gear beside the top GitHub button, with attachment retention under the first “Attachments” tab. Sweeps refuse symlinked attachment roots outside the workspace. Legacy `turn-` directories and unparseable names are never touched and must be removed manually. Sweeping only covers each channel's currently configured workspaces; after a bot switches its workspace via `/workspace`, persisted attachment directories left in the previous workspace are no longer swept and must be removed manually.

- 飞书机器人设置新增「群聊以话题方式回复」开关：开启后，群聊中向机器人提问会自动开启一条独立的飞书话题，回答落在话题内；每个话题是 dsh 会话列表里的一条独立会话，上下文互不串。私聊不受影响。可分别对每个机器人开启或关闭。
  Feishu bots gain a “Reply to group chats as Feishu topics” switch. When enabled, a question addressed to the bot in a group auto-opens a dedicated Feishu topic and replies stay inside it; each topic is an independent conversation in dsh with its own context. Private chats are unaffected. The switch is configured per bot.

- 同 Host 插件的 `ctx.dshIm` 服务新增 `listBots()`，可发现已配置机器人的公开 `botId` 与渠道类型，再配合现有 `listTargets()` 和 `send()` 完成主动投递；返回值不包含凭据、平台路由或目标内容。
  The same-Host `ctx.dshIm` service now exposes `listBots()`, allowing plugins to discover each configured bot's public `botId` and channel before using the existing `listTargets()` and `send()` APIs for proactive delivery. Results contain no credentials, provider routes, or target content.

### Changed / 变更

- npm 包元数据现在声明已验证兼容 DSH `0.1.2-alpha.4`、`0.1.2-alpha.5` 与 `0.1.2-rc.1` 的 Web profile。
  npm package metadata now declares verified Web-profile compatibility with DSH `0.1.2-alpha.4`, `0.1.2-alpha.5`, and `0.1.2-rc.1`.

### Fixed / 修复

- 新版 DSH Session 使用 `snapshotEvents()` 时，IM 的 `/stop` 现在可以再次识别并停止当前所属 Turn。
  IM `/stop` once again recognizes and cancels the currently owned turn when running against modern DSH Sessions that expose `snapshotEvents()`.

- 飞书在 DSH v2 生成回复期间会重新接收并转发实时 assistant chunk，流式卡片不再等到最终消息落盘后才显示整段回答。
  Feishu now receives and forwards live assistant chunks while DSH v2 is generating, so streaming cards no longer wait for the final durable message before displaying the full reply.

## [4.9.1] - 2026-09-04

### Fixed / 修复

- 九个 IM 渠道的 Harness 结构化问题与审批现在兼容新 DSH Session 的 `snapshotEvents()` 接口，同时保留旧 `session.events` 与旧 Host `apiProxy` 路径；交互不再只停留在 DSH Web，IM 用户回答或审批后原 Turn 可继续完成。
  Harness structured questions and approvals across all nine IM channels now support the new DSH Session `snapshotEvents()` API while retaining the legacy `session.events` and Host `apiProxy` paths. Interactions no longer remain visible only in DSH Web, and the originating turn can continue after the IM user answers or decides.

- 钉钉机器人连接失败时现在会按 Harness、凭据、超时、DNS、TLS、代理、SDK 与依赖兼容性等原因提供脱敏且可操作的诊断，并用参考号关联设置页提示与 Host 日志；已保存但尚未连通的机器人也会保留在设置页供排查。
  DingTalk connection failures now provide redacted, actionable diagnostics for Harness, credential, timeout, DNS, TLS, proxy, SDK, and dependency-compatibility causes, with a reference ID linking settings feedback to Host logs. Saved bots that are not yet connected also remain available in settings for troubleshooting.

## [4.9.0] - 2026-09-03

### Added / 新增

- 飞书的 Harness 审批与单选问题默认使用带按钮的交互卡片；审批人和答题人会绑定到发起者，多题场景会拒绝过期卡片，并在卡片不可用时保留纯文本降级流程。可通过 `DSH_IM_INTERACTION_CARDS=0` 或 `interactionCards=false` 继续使用纯文本交互。
  Harness approvals and single-choice questions in Feishu now use interactive cards with buttons by default. Decisions are bound to the initiating actor, stale cards are rejected in multi-question flows, and plain-text fallback remains available when cards cannot be used. Set `DSH_IM_INTERACTION_CARDS=0` or `interactionCards=false` to keep the plain-text interaction flow.

- 九个渠道的工作区命令新增快捷别名：`/ws` 等价于 `/workspace`，`/workspaces` 与 `/wsl` 等价于 `/workspacelist`。
  Workspace commands across all nine channels now have shortcuts: `/ws` aliases `/workspace`, while `/workspaces` and `/wsl` alias `/workspacelist`.

### Fixed / 修复

- Harness 回复等待改为按活动续期：持续产生事件或 Harness 明确报告 Session 仍在运行的长任务不再被固定 10 分钟上限误报超时；已开始但停止推进且不再运行的任务仍会按停滞窗口超时。
  Harness reply waits now renew from activity: long-running turns that keep producing events or are still reported as running no longer hit a fixed ten-minute timeout, while started turns that stop progressing and are no longer running still time out after the stall window.

- 引用消息注入 Harness 时不再携带内部消息 ID、作者 ID、空附件数组及默认 `truncated: false`，减少与回答无关的元数据，同时保留作者名称、正文、有效附件及不可用原因。
  Quoted-message context sent to Harness no longer includes internal message IDs, author IDs, empty attachment arrays, or the default `truncated: false`, reducing irrelevant metadata while preserving the author name, content, useful attachments, and unavailable reason.

- 飞书交互卡片现在保持引用回复语义，避免问题或审批卡片脱离触发它的消息上下文。
  Feishu interaction cards now preserve reply semantics so question and approval cards stay attached to the message context that triggered them.

- 上下文增强设置中的字段帮助提示会按左右栏定位，不再被设置面板边缘裁切。
  Field-help tooltips in Context enhancement settings now align to their column instead of being clipped by the settings-panel edge.

### Documentation / 文档

- 中英文 README 的详细安装、命令、访问模式与上下文增强说明已拆分到独立指南，并补充主动投递 Webhook 方案等文档。
  Detailed installation, command, access-mode, and Context enhancement material has moved from the Chinese and English READMEs into focused guides, with additional documentation for proactive-delivery webhooks and related workflows.

## [4.8.0] - 2026-09-02

### Added / 新增

- 上下文增强新增两个来源字段：`chatId`（会话标识，用于区分群组或私聊）与 `threadId`（话题标识，飞书话题群会带上 `thread_id`，用于区分同一群组内的不同话题）。九个渠道均可勾选；飞书群聊直接提供群 ID，Slack/Telegram 话题、Discord 频道等渠道也按各自事件补齐。仍只发送当前消息中已有的值，不查询平台 API。
  Context enhancement adds two source fields: `chatId` (the chat ID that distinguishes groups or direct chats) and `threadId` (the topic ID; Feishu topic chats carry `thread_id`, telling different topics inside the same group apart). All nine channels can select them; Feishu group chats provide the group ID directly, and Slack/Telegram topics, Discord channels, and other channels are wired per their own events. Only values already present in the current message are sent; no platform APIs are queried.

### Fixed / 修复

- 机器人工作区目录选择器现在同时识别新版 DSH 的 `directory-picker/*` 错误码与旧版连字符错误码；native 后端会正确回退到系统目录选择器，已失效的保存路径也会回退到 Host 主目录。
  The bot workspace directory picker now recognizes both current DSH `directory-picker/*` error codes and legacy hyphenated codes, restoring the native system-picker fallback and the Host-home fallback for stale saved paths.

## [4.7.0] - 2026-09-02

### Added / 新增

- `/sessionlist --limit N` 与等价命令 `/sessions --limit N` 现在可按现有顺序仅返回当前工作区的前 N 个会话；`N` 必须是正整数，该参数仅影响本次响应，不改变机器人或全局配置。飞书的分页会话卡片会在后续翻页与选择操作中保持同一限制。
  `/sessionlist --limit N` and its `/sessions --limit N` alias now return only the first N sessions in the current workspace's existing order. `N` must be a positive integer, and the option affects only that response without changing bot or global settings. Feishu's paginated session card preserves the same limit across subsequent page and selection actions.

## [4.6.0] - 2026-09-02

### Added / 新增

- 非视觉模型收到图片时不再直接报错丢图：宿主以 `MODEL_DOES_NOT_SUPPORT_IMAGES` 拒绝带图片的 prompt 后，自动把同一批图片字节按入站文件管线落盘到 Session 工作区，并以"原文本 + 工具分析指引 + `<dsh_im_files>` 清单"的纯文本 prompt 复用同一 rpcId 重试一次，使非视觉模型仍可通过 run_code/pwsh 等工具识图；视觉模型与文件消息行为不变，其余图片错误仍按原样提示。
  Sending an image to a non-vision model no longer fails outright: when the Host rejects an image-bearing prompt with `MODEL_DOES_NOT_SUPPORT_IMAGES`, the same image bytes are automatically staged into the Session workspace through the inbound-file pipeline and retried once as a text-only prompt (original text plus tool-analysis guidance and the `<dsh_im_files>` manifest) under the same rpcId, so non-vision models can still inspect images via tools such as run_code/pwsh. Vision models and file messages are unchanged, and other image errors keep their existing messages.

- 九个 IM 渠道统一支持引用或回复消息上下文：Harness 会在当前问题之前收到安全序列化的 `<dsh_im_reply_to>`，包含平台可提供的原消息文字、作者及附件类型/名称；缺少正文快照的渠道仅在访问控制和本地交互完成后进行同会话、有界的延迟查询或 Session 历史恢复，失败时不阻断当前问题，也不会把引用内容误当作命令、审批或问题回答。
  All nine IM channels now preserve quoted or replied-to message context. Harness receives a safely serialized `<dsh_im_reply_to>` before the current question with the original text, author, and attachment type/name when available. Channels without a content snapshot perform only bounded, same-conversation lazy lookup or Session-history recovery after access control and local interactions; lookup failure does not block the current question, and quoted content cannot be interpreted as a command, approval, or question answer.

### Fixed / 修复

- 非视觉模型图片回退在文件落盘阶段收到取消信号时，现在会保留调用方的取消原因并停止处理，不再误报模型不支持图片。
  When image fallback for a non-vision model is cancelled while staging files, it now preserves the caller's cancellation reason and stops instead of reporting that the model does not support images.

## [4.5.0] - 2026-09-01

### Added / 新增

- `/workspace` 现在支持使用 `/workspacelist` 中的工作区序号切换，并在执行命令时按最新列表解析；原有绝对路径用法保持不变。
  `/workspace` now accepts a workspace number from `/workspacelist`, resolved against the latest list when the command runs; the existing absolute-path form remains supported.

- 上下文增强新增可选的 `conversationTitle` 来源字段；渠道入站事件提供会话标题时可将其写入 `<dsh_im_source>`，无需额外的平台 API 请求。
  Context enhancement now offers an optional `conversationTitle` source field. When an inbound channel event provides a conversation title, it can be included in `<dsh_im_source>` without an additional platform API request.

### Fixed / 修复

- 新建 Harness Session 的标题现在始终基于未经上下文增强的首条用户消息：启用增强时会移除注入块后安全设置标题，未启用增强时继续保留 Harness 的原生自动标题；标题会清理控制字符并按 UTF-8 字节安全截断。
  New Harness Session titles now consistently reflect the unenhanced first user message. With enhancement enabled, dsh-im safely sets a title without injected context blocks; without enhancement, the Harness-native automatic title is preserved. Titles are sanitized and truncated safely by UTF-8 byte length.

- 飞书流式回复在同一轮出现 Harness 问题或审批交互时，会先结束当前卡片并在交互完成后创建新卡片，使最终回答显示在交互卡片之后；卡片轮换失败时保持可用的降级投递。
  When a Feishu streaming turn presents an in-turn Harness question or approval, dsh-im now finalizes the current card and starts a new one after the interaction so the final answer appears below the interaction card, with usable fallback delivery if card rotation fails.

## [4.4.0] - 2026-09-01

### Added / 新增

- 九个 IM 渠道新增统一的机器人级“访问设置”：私聊与群聊可分别选择允许所有用户或仅白名单用户，并独立配置默认命令权限、命令权限例外及白名单用户权限。策略按 `botId` 原子保存，保存后对新入站消息立即生效；原 owner、扫码接入者等既有特权身份继续保留访问与完整命令权限，Telegram 与 WhatsApp 旧访问配置会自动迁移。
  All nine IM channels now provide unified per-bot Access settings. Direct and group chats can independently allow everyone or only allowlisted users, with separate default command permissions, command-permission overrides, and per-user allowlist permissions. Policies are atomically stored by `botId` and apply to new inbound messages immediately; existing privileged identities such as owners and QR provisioners retain full access and command permissions, while legacy Telegram and WhatsApp access settings migrate automatically.

### Changed / 变更

- 机器人卡片的设置页改为可扩展的横向 Tab 布局，现有 Bot ID、投递目标管理与专属使用文档统一归入“投递设置”页签。
  Bot-card settings now use an extensible horizontal tab layout, with the existing Bot ID, delivery-target management, and dedicated guide grouped under the Delivery settings tab.

### Fixed / 修复

- 飞书长连接现在会先按常见 `NO_PROXY` / `no_proxy` 语义排除 `open.feishu.cn` 与 `open.larksuite.com`，仅在未命中排除规则时使用代理环境变量，避免本地代理导致长连接持续失败重试。
  Feishu long connections now honor standard `NO_PROXY` / `no_proxy` matching for `open.feishu.cn` and `open.larksuite.com` before using proxy environment variables, preventing local proxies from forcing the connection into a retry loop.

- 飞书话题群中的卡片操作确认、watch 完成通知、命令及子流程失败提示现在都会回复到对应卡片或触发消息所在话题；没有可用话题锚点的历史数据继续沿用原有投递方式。
  Feishu card-action confirmations, watch completion notices, and command or sub-flow failures in topic groups now reply inside the topic containing the relevant card or triggering message; legacy entries without an anchor keep their previous delivery behavior.

## [4.3.0] - 2026-09-01

### Added / 新增

- 飞书话题群现在按 `thread_id` 为每个话题隔离 Harness Session、上下文、批量输入与待处理交互；普通群聊和私聊的会话键保持不变。回答流、命令结果、菜单卡片、Harness 问题及审批提示也会回复到触发消息所在话题，引用消息失效时安全回退为普通消息。
  Feishu topic groups now isolate Harness Sessions, context, batch input, and pending interactions by `thread_id`, while regular group and direct-chat keys remain unchanged. Answer streams, command results, menu cards, Harness questions, and approval prompts reply inside the triggering topic, with a safe plain-message fallback when the referenced message is unavailable.

- QQ 入站消息现在启用 SDK 表情标签解析，把不透明的 `<faceType=...>` 片段转换为 `【表情: 名称】` 等可读文本后再交给 Harness。
  QQ inbound messages now enable the SDK face-tag parser, converting opaque `<faceType=...>` fragments into readable text such as `【表情: name】` before delivery to Harness.

### Changed / 变更

- 上下文增强现在为群聊和私聊分别保存启用开关、来源字段与增强提示词，接收消息时只使用当前会话类型对应的配置。旧版共用字段与提示词会在升级后自动映射到两个场景，并在下一次成功写入机器人设置时无损保存为新结构，无需手工迁移。
  Context enhancement now stores independent enable switches, source fields, and guidance for group and direct chats, and inbound messages use only the matching conversation configuration. Existing shared fields and guidance are automatically mapped to both scopes after upgrade and are losslessly persisted in the new structure on the next successful bot-settings write, with no manual migration required.

## [4.2.1] - 2026-08-31

### Fixed / 修复

- Telegram 机器人现在为长轮询和发送请求使用同一 Runtime 私有、代理感知的有限连接池，避免全局 HTTP 连接受限时 `getUpdates` 阻塞消息发送；停止或启动失败时会显式释放连接池。
  Telegram bots now use a private, proxy-aware bounded connection pool per Runtime for both long polling and sends, preventing `getUpdates` from blocking delivery when global HTTP connections are constrained; the pool is explicitly released on stop and failed startup.

## [4.2.0] - 2026-08-31

### Added / 新增

- 飞书机器人启动时调用 `app_slash_commands` OpenAPI，把常用命令注册为原生 Slash Command，使飞书单聊输入框输入 `/` 弹出命令面板；命令清单由 dsh-im 持有并推送注册，不依赖 dsh/Harness 后端。扫码新建的应用默认申请所需权限，已有应用可通过“补全权限”或 `/repair` 增量补全；注册失败不影响消息收发。
  On startup the Feishu bot registers its common commands as native Slash Commands via the `app_slash_commands` OpenAPI, so the `/` panel appears in Feishu direct-message input. The command list is owned and pushed by dsh-im and does not depend on the dsh/Harness backend. New QR-provisioned apps request the required scopes by default, while existing apps can add them through Complete permissions or `/repair`; registration failure does not affect messaging.

## [4.1.1] - 2026-08-31

### Fixed / 修复

- QQ 扫码绑定的机器人现在会响应群内任意成员对机器人的 @ 消息，同时继续只接受扫码者的私聊；群聊仍不会响应未 @ 机器人的普通消息。
  QQ bots connected by QR code now respond when any group member mentions the bot, while private chats remain restricted to the scanner. Ordinary group messages without a mention remain ignored.

### Documentation / 文档

- 中英文 README 新增上下文增强界面截图和企业微信群入口，方便查看设置效果并加入用户社区。
  Added context-enhancement screenshots and the WeCom community-group entry to the Chinese and English READMEs, making the settings easier to preview and the user community easier to join.

## [4.1.0] - 2026-08-30

### Added / 新增

- 九个 IM 渠道统一支持基于稳定 `botId + targetId` 的主动投递：普通外部程序可调用 `POST /api/dsh-im/delivery/messages`，同 Host Cordis 插件可调用 `ctx.dshIm`，已有 Connection 客户端可调用 `/dsh-im-delivery` RPC；三个入口共用同一投递核心。机器人卡片新增设置页，可复制 Bot ID、管理多个目标并逐个真实测试。新建目标时优先从九渠道已持久化的 conversation keys 选择已聊会话并自动预填稳定路由及随机 `targetId`，手动填写保留为高级兜底并同样预填随机 `targetId`。候选不包含 Harness Session ID、聊天正文、会话名称或活跃时间，也不代表平台全量聊天。
  Added stable `botId + targetId` proactive delivery across all nine IM channels. Ordinary external programs can call `POST /api/dsh-im/delivery/messages`, same-Host Cordis plugins can call `ctx.dshIm`, and existing Connection clients can call `/dsh-im-delivery` RPC; all three entry points share one delivery core. Bot cards now open a settings page for copying Bot IDs, managing multiple targets, and testing each target with a real send. Creating a target now starts with conversations derived from persisted conversation keys across all nine channels and pre-fills both the stable native route and a random `targetId`; advanced manual entry also starts with a random `targetId`. Suggestions contain no Harness Session ID, message text, conversation name, or activity timestamp and are not a complete platform chat directory.

- 新增中英文主动投递使用指南，覆盖设置流程、九渠道字段、HTTP POST、同 Host 插件与 Connection RPC 示例、错误处理和排错；机器人投递设置页可按当前界面语言直接打开对应指南。
  Added Chinese and English proactive-delivery guides covering setup, native fields for all nine channels, HTTP POST, same-Host plugin and Connection RPC examples, errors, and troubleshooting. Bot delivery settings link directly to the guide matching the current UI language.

- 九个 IM 渠道新增 `/presets` 与 `/sessions` 快捷命令，分别作为 `/presetlist` 与 `/sessionlist` 的等价别名，不改变原有会话、工作区或 Agent Preset 行为。
  Added `/presets` and `/sessions` shortcuts across all nine IM channels as equivalent aliases for `/presetlist` and `/sessionlist`, without changing existing Session, workspace, or Agent Preset behavior.

## [4.0.1] - 2026-08-30

### Fixed / 修复

- 新版 DSH 中，机器人卡片的工作区目录选择器现在使用 `uiWorkspace` 目录服务，不再调用已从 Workspace Controller 移除的 `workspaces.listDirectory` / `pickDirectory`；旧版 Host 仍保留原接口回退。
  On current DSH releases, the bot-card workspace picker now uses the `uiWorkspace` directory service instead of the removed Workspace Controller `workspaces.listDirectory` / `pickDirectory` methods, while retaining the legacy Host fallback.

## [4.0.0] - 2026-08-29

### Fixed / 修复

- 本机 `dsh web` 与 DSH Desktop 现在同时兼容旧版和当前版 Host：旧版继续复用内部 `apiProxy`，当前版自动适配 Typert Gateway、Session Controller 与 Workspace Controller；两者都无需回环 HTTP 地址，并继续隔离不同 Host 的会话、审批与问题交互。显式 `harnessBaseUrl` 仅保留给旧版远程 HTTP/WebSocket Harness。
  Local `dsh web` and DSH Desktop now support both legacy and current Hosts. Legacy releases continue to reuse the internal `apiProxy`, while current releases automatically adapt the Typert Gateway plus Session and Workspace controllers. Neither requires a loopback HTTP address, and Sessions, approvals, and questions remain isolated between Hosts. Explicit `harnessBaseUrl` is retained only for legacy remote HTTP/WebSocket Harness endpoints.

## [3.2.0] - 2026-08-29

### Added / 新增

- 九个 IM 渠道的机器人设置新增可选“上下文增强”，可分别控制群聊与私聊，把勾选的渠道、会话类型、发送者和机器人来源字段连同自定义引导附加到普通用户消息；默认关闭、不额外查询平台资料，微信当前仅支持私聊。
  Added optional context enhancement to bot settings across all nine IM channels. It can independently target group and direct chats and attach selected channel, conversation, sender, and bot source fields plus custom guidance to ordinary user messages. It is off by default, performs no extra profile queries, and currently supports direct chats only on Weixin.

- 更新窗口新增手工更新命令及一键复制，页面更新失败时可在相同 Harness / Desktop 环境中通过 npm 更新；复制受限时可选中文本手动复制，安装完成后仍需手动重启。
  Added a manual npm update command and copy button to the update dialog for use in the same Harness / Desktop environment when the in-page update fails. The command remains selectable if clipboard access fails, and installation still requires a manual restart.

### Fixed / 修复

- 钉钉群聊的流式回复现在会在进度、完成和清理阶段保留对发送者的原生提及，无需额外发送提醒消息；私聊与批量回复失败处理保持原有行为。
  DingTalk streamed group replies now preserve the native mention of the sender across progress, completion, and cleanup without sending a separate reminder; direct chats and batch-reply failure handling retain their existing behavior.

## [3.1.1] - 2026-08-28

### Fixed / 修复

- 飞书流式回复超过单卡长度限制时保留预览，生成结束后分段发送完整回答，不再因超限抛错而撤回卡片；分段保留 Unicode 字符、空白和所有消息 ID，解决 Issue #78。
  Feishu streaming replies now keep a bounded preview and deliver the complete final answer across multiple cards instead of throwing and recalling the card when its length limit is exceeded. Splitting preserves Unicode characters, whitespace, and every message ID, resolving Issue #78.

## [3.1.0] - 2026-08-28

### Added / 新增

- 「设置 → IM机器人」新增 npm 更新检查和确认安装按钮，复用当前 Desktop / Harness 的包管理机制；保护源码链接、校验精确版本与目标 profile，不拉取 GitHub，安装后提示手动重启。手动重启后可「刷新状态」核验生效，无需重载原页面。更新功能不会主动重启或刷新；宿主自带的界面刷新不代表后台版本已生效。
  Added npm update checking and confirmed installation to Settings → IM Bot using the current Desktop / Harness package-management mechanism. It protects source links, verifies the exact version and target profile, uses no GitHub downloads, and requires a manual restart. Refresh status verifies the restarted Host without reloading the existing page. The updater does not request a restart or refresh; the host's own interface refresh does not mean the new backend version is running.

- 九个聊天渠道统一新增私聊命令 `/history [数量]`，只读预览当前绑定会话的最近对话：默认 3 条、最多 5 条，超出上限自动按 5 条处理；过滤工具、推理和未完成回复，长正文截断，并复用各渠道现有文字回复机制。命令不创建会话或调用模型，绑定成功提示和中英文帮助同步提供入口。
  Added `/history [count]` to direct chats on all nine channels to preview the bound Session's recent conversation without creating a Session or prompting the model. It defaults to 3 messages and caps larger counts at 5, omits tools, reasoning, and unfinished replies, truncates long text, and reuses each channel's existing text-reply mechanism. Binding confirmations and bilingual help now point to the command.

### Fixed / 修复

- 调整设置页渠道栏顶部间距，使渠道页签与扫码操作对齐。
  Adjusted the channel rail's top spacing to align channel tabs with the scan action in settings.

## [3.0.8] - 2026-08-28

### Fixed / 修复

- 本机 `dsh web` 与 DSH Desktop 的 IM 渠道和 AI Office 现在默认直接使用当前 Host 的内部 `apiProxy`，不再依赖回环 HTTP 端口或 Desktop 的浏览器/局域网访问开关；显式配置 `harnessBaseUrl` 时仍使用 HTTP/WebSocket，内部调用失败不会静默切换 Host。
  IM channels and AI Office in local `dsh web` and DSH Desktop now use the current Host's internal `apiProxy` by default, removing the dependency on loopback HTTP ports or Desktop's browser/LAN access settings. Explicit `harnessBaseUrl` configurations still use HTTP/WebSocket, and failed internal calls never silently switch Hosts.

## [3.0.7] - 2026-08-27

### Fixed / 修复

- `/compact` 同时兼容要求 `images` 字段的新 Harness 与不接受该字段的旧 Harness；仅在网关明确拒绝多余字段、命令尚未执行时回退，避免重复压缩。
  `/compact` now supports both newer Harness endpoints that require `images` and older endpoints that reject it, falling back only after an explicit pre-execution field rejection to avoid duplicate compaction.

### Documentation / 文档

- 中英文 README 的联系方式新增 WhatsApp 二维码。
  Added a WhatsApp contact QR code to the Chinese and English READMEs.

## [3.0.6] - 2026-08-26

### Fixed / 修复

- 工作区目录选择器现在可以直接输入 Windows 盘符、UNC 共享或 POSIX 绝对路径并跳转；输入的目录无法读取时不会误选先前浏览的目录，解决 Issue #69。
  The workspace directory picker now accepts direct Windows drive, UNC share, and POSIX absolute paths; an unreadable typed path can no longer accidentally select the previously browsed directory, resolving Issue #69.
- 微信回复发送失败时会记录并展示脱敏的接口、域名、分段大小、上下文状态、HTTP 状态和平台错误码诊断，便于定位长回复部分投递等问题，同时不会泄露令牌或平台原始错误详情。
  Failed WeChat reply delivery now records and presents sanitized endpoint, host, chunk-size, context, HTTP-status, and provider-code diagnostics for troubleshooting issues such as partially delivered long replies, without exposing tokens or raw provider error details.

## [3.0.5] - 2026-08-26

### Fixed / 修复

- 微信扫码绑定和消息接口现在同时信任腾讯的 `wechat.com` 国际域名及其子域名，国际环境下的二维码验证、登录重定向和消息连接不再被错误拒绝，同时继续拦截伪装后缀域名。
  WeChat QR provisioning and messaging APIs now also trust Tencent's international `wechat.com` domain and its subdomains, preventing valid QR verification, login redirects, and message connections from being rejected in international environments while still blocking lookalike suffix domains.

## [3.0.4] - 2026-08-26

### Changed / 变更

- 回退 3.0.3 中未计划进入 `main` 的 WhatsApp 群聊提及、回复识别与群成员调用白名单改动；WhatsApp 行为恢复到 3.0.2。
  Reverted the WhatsApp group mention/reply detection and group-caller allowlist changes from 3.0.3 that were not intended for `main`; WhatsApp behavior returns to 3.0.2.

## [3.0.3] - 2026-08-26

### Fixed / 修复

- WhatsApp 开放响应模式现在会正确识别群聊中的提及和回复，并使用与私聊联系人分开保存的群成员号码列表控制调用者；群成员列表为空时允许所有群成员。
  WhatsApp Open responses now correctly recognize group mentions and replies and use a separately stored group-member number list to control callers; an empty group list allows every group member.
- 机器人卡片在窄屏布局下仍会把连接状态保持在卡片右上角，不再移动到机器人信息下方。
  Bot cards now keep connection status in the top-right corner on narrow layouts instead of moving it below the bot identity.
- 企业微信流式回复现在会把思考过程与最终答案分开呈现，工具进度只更新思考区域，避免覆盖或混入答案正文。
  WeCom streaming replies now present thinking separately from the final answer, with tool progress updating only the thinking area instead of overwriting or mixing into the answer body.

## [3.0.2] - 2026-08-26

### Fixed / 修复

- 设置页现在会在 `DSH-IM` 品牌标题旁常驻显示当前插件版本，不再需要悬停或键盘聚焦才能查看。
  The settings page now displays the current plugin version persistently beside the `DSH-IM` brand heading instead of requiring hover or keyboard focus.

## [3.0.1] - 2026-08-26

### Fixed / 修复

- QQ 私聊最终回答现在使用标准 Markdown 消息投递，避免部分客户端确认流式最终帧却不显示内容；长回答会安全拆分代码块和 GFM 表格，遵守被动回复配额，并仅在平台明确拒绝 Markdown 时逐段回退纯文本，避免不确定结果造成重复回复。
  QQ direct-message final answers now use standard Markdown delivery to avoid clients that acknowledge but do not render final streaming frames. Long answers safely split fenced code and GFM tables, respect passive-reply quotas, and fall back to plain text per chunk only after a definite Markdown rejection, preventing duplicate replies after uncertain outcomes.
- 优化英文设置界面的文案与间距，限制 Telegram 机器人卡片在窄面板内自适应显示，并把版本提示移到品牌标题下方，避免内容溢出或提示被裁切。
  Polished English settings copy and spacing, constrained Telegram bot cards within narrow panels, and moved the version tooltip below the brand heading to prevent overflow or clipping.

### Documentation / 文档

- 英文 README 新增设置界面预览图。
  Added a settings interface preview to the English README.

## [3.0.0] - 2026-08-25

### Changed / 变更

- 「IM机器人」设置页已从插件页签迁移到一级设置菜单，并以 `order: 21` 尽量排在「Agent 预设」之后；新版不再注册旧二级入口。升级后重启 `dsh web` 并刷新浏览器即可使用，已有机器人配置和页面内的渠道专属 Logo 保持不变。
  The **IM Bot** settings page has moved from a Plugins tab to the top-level settings menu and uses `order: 21` to follow **Agent Presets**. The new release no longer registers the legacy nested entry. Restart `dsh web` and refresh the browser after upgrading; existing bot configuration and channel-specific logos inside the page are preserved.

### Fixed / 修复

- 飞书中不含附件且仅有一个文本段落的富文本消息，如果内容是插件命令，现在会按普通文本命令处理，不再转发给 Harness。
  In Feishu, attachment-free rich-text messages containing a single text paragraph are now handled as ordinary plugin commands instead of being forwarded to Harness.

## [2.6.0] - 2026-08-25

### Added / 新增

- 飞书、钉钉、Slack、Telegram、Discord 和 WhatsApp 现在会通过消息 Reaction 显示任务正在处理、成功或失败；Reaction 调用采用限时的尽力而为机制，不会阻塞正常回复。Slack App Manifest 同步加入 `reactions:write`，已有 App 需要重新授权或安装后再连接机器人。
  Feishu, DingTalk, Slack, Telegram, Discord, and WhatsApp now use message reactions to show processing, success, or failure. Reaction calls are time-bounded and best-effort, so they never block normal replies. The Slack App Manifest now includes `reactions:write`; existing Apps must be re-authorized or reinstalled before reconnecting the bot.

### Fixed / 修复

- 当交互答案提交或后续交互问题发送失败时，消息会保留失败 Reaction，不再被外层处理流程覆盖为成功状态。
  When submitting an interaction answer or presenting a follow-up interaction question fails, the message now retains its failure reaction instead of being overwritten as successful by the outer processing flow.

## [2.5.0] - 2026-08-25

### Added / 新增

- 插件设置页的 DSH-IM 品牌标题现在支持悬停或键盘聚焦显示当前插件版本。
  The DSH-IM brand heading in plugin settings now displays the current plugin version on hover or keyboard focus.
- 九种内置聊天渠道新增结构化消息失败报告：会针对 Harness 连接、模型、会话、输入和渠道投递等故障给出可执行的中英文提示，并附带错误码与参考号；机器人设置卡片也会显示最近一次消息处理失败。
  Added structured message failure reporting across all nine built-in chat channels, with actionable bilingual guidance for Harness connectivity, model, Session, input, and channel-delivery failures, plus an error code and reference ID; bot cards also show the latest message-processing failure.
- 微信机器人现在会在 Harness 处理消息期间显示“正在输入”，并在最终回复、交互问题、错误或任务停止前自动取消；输入状态接口不可用时仍会正常发送最终回答。
  WeChat bots now show a typing indicator while Harness processes a message and automatically cancel it before final replies, interaction questions, errors, or stopped turns; final answers still work when the typing API is unavailable.

## [2.4.0] - 2026-08-25

### Added / 新增

- 九种内置聊天渠道新增 `/version` 命令，可直接查看当前运行的 dsh-im 插件版本；该命令不会连接 Harness、创建 Session 或调用模型。
  Added a `/version` command across all nine built-in chat channels for displaying the running dsh-im plugin version without contacting Harness, creating a Session, or invoking the model.

### Changed / 变更

- 飞书原“修复卡片按钮”操作已更名为“补全权限”，并会同时增量申请读取用户消息内图片或文件所需的 `im:message:readonly`、上传机器人图片或文件所需的 `im:resource`，以及卡片回调；缺权提示会引导用户私聊执行 `/repair`，或在插件页面点击“补全权限”。界面会说明各自用途，并明确确认页只展示应用当前缺少的配置。
  The former Feishu **Repair card buttons** action is now **Complete permissions**. It incrementally requests `im:message:readonly` for reading images or files in user messages, `im:resource` for uploading bot-sent images or files, and the card callback. The UI explains each purpose and that the confirmation page shows only the app's currently missing items.
- 飞书 `/repair` 不再额外区分管理员和普通用户；所有通过当前机器人渠道访问策略的私聊用户都能发起修复，包括使用 `*` 开放访问的手动绑定机器人。
  Feishu `/repair` no longer defines a separate administrator role. Any direct-message user admitted by the current bot's channel access policy can start repair, including manually bound bots configured with `*` access.
- 飞书私聊重复发送普通 `/repair` 时会作废仍在等待授权的旧一次性链接并生成新链接，避免错误账号打开链接后继续复用已消耗的授权码；查询、二维码、验证和取消命令不会意外重启流程，已提交的平台更新也不会并发执行。
  Repeating bare `/repair` in a Feishu direct chat now invalidates a still-pending one-time authorization link and generates a fresh one, avoiding reuse after the link was opened under the wrong account. Status, QR, verify, and cancel commands do not restart the flow, and a platform update that has already been submitted is never duplicated concurrently.

## [2.3.0] - 2026-08-25

### Added / 新增

- 九种内置聊天渠道新增私聊批量输入命令：使用 `/batch` 暂存最多 10 条纯文字消息，使用 `/send` 按原顺序合并为一次 Harness 输入，或使用 `/cancel` 放弃当前批次；提交失败时会保留内容以便重试。
  Added private-chat batch input commands to all nine built-in chat channels: `/batch` collects up to 10 text-only messages, `/send` submits them in order as one Harness input, and `/cancel` discards the batch; failed submissions retain their content for retry.

## [2.2.1] - 2026-08-25

### Fixed / 修复

- WhatsApp 开放响应模式现在会处理已绑定账号自己在群聊中发出的消息，包括只有自己的群；出站文本消息会在发送前预留消息 ID，避免机器人回复的本地回显再次触发 Harness。
  WhatsApp Open responses now handles group messages sent by the linked account, including owner-only groups; outbound text message IDs are reserved before sending so local reply echoes cannot trigger Harness again.

## [2.2.0] - 2026-08-25

### Added / 新增

- 所有聊天渠道新增 `/reasoninglist`、`/reasonings` 和 `/reasoning` 命令，可查看当前模型支持的推理等级、切换指定等级或恢复模型默认值；`/model` 也支持在切换模型时同时指定推理等级。
  Added `/reasoninglist`, `/reasonings`, and `/reasoning` commands across all chat channels for listing the current model's reasoning efforts, selecting an effort, or restoring the model default; `/model` can also select a reasoning effort while switching models.

### Fixed / 修复

- 当浏览器使用不兼容的回环地址访问 Web 设置页并触发 RPC 403 时，插件现在会提供保留当前端口的 `localhost` 恢复入口，避免各 IM 渠道配置页面持续请求失败。
  When an incompatible loopback address causes RPC 403 responses in the Web settings UI, the plugin now offers a `localhost` recovery link that preserves the current port, preventing persistent request failures across IM channel settings.
- 微信长回复现在在桥接层和运行时统一按腾讯 iLink 的 1,800 字符限制分段发送，避免超长回复被平台拒绝或截断。
  Long WeChat replies are now split consistently at Tencent iLink's 1,800-character limit across the bridge and runtime, preventing oversized replies from being rejected or truncated.
- Telegram Bot API 无法连接时会给出明确的代理诊断提示，并补充 Node 环境代理、`HTTPS_PROXY` 和 `NO_PROXY` 的中英文配置说明。
  Telegram Bot API connection failures now provide actionable proxy diagnostics, with bilingual setup guidance for Node environment proxy support, `HTTPS_PROXY`, and `NO_PROXY`.

## [2.1.0] - 2026-08-24

### Added / 新增

- 飞书 `/m` 菜单升级为交互式助手中心，集中提供会话、工作区、Agent Preset 和模型下拉切换，以及新会话、任务停止、上下文压缩、补充指令、关注管理和归档显示控制。
  The Feishu `/m` menu is now an interactive assistant center with dropdowns for sessions, workspaces, Agent Presets, and models, plus controls for new sessions, task stopping, context compaction, steering, watch management, and archived-session visibility.

### Changed / 变更

- 飞书菜单按设置、会话和任务控制重新组织；`/m` 会发送一张新菜单卡片，卡片内的导航和配置操作会尽量原位刷新，减少聊天中的重复卡片。
  The Feishu menu is reorganized around settings, sessions, and task controls; `/m` sends a new menu card, while navigation and configuration actions refresh it in place whenever possible to reduce duplicate cards in chat.

### Fixed / 修复

- 加固飞书卡片回调的字段兼容、串行执行、重试去重、并发上限和超时降级，避免快速或重复点击造成重复操作、状态错乱或 Host 请求堆积。
  Hardened Feishu card callbacks with payload compatibility, serialized execution, retry deduplication, concurrency limits, and timeout fallbacks, preventing rapid or repeated clicks from duplicating actions, corrupting state, or exhausting Host requests.
- 改进飞书 Session 关注完成事件的基线、重连补偿和并发处理，避免错过完成通知、重复推送或阻塞无关 Session。
  Improved baselining, reconnect compensation, and concurrent handling for Feishu Session-watch completion events, preventing missed notifications, duplicate deliveries, and blocking between unrelated Sessions.
- 修复飞书 WebSocket 在握手阶段关闭时的清理竞态，并阻止任务或交互尚未结束时误建新 Session。
  Fixed the Feishu WebSocket cleanup race when closing during the handshake, and prevented new Sessions from being created while a task or interaction is still pending.

## [2.0.1] - 2026-08-24

### Fixed / 修复

- 机器人卡片的操作区域现在会在空间不足时自动换行，避免英文或其他较长本地化文案把操作按钮挤出可视区域。
  Bot-card actions now wrap when space is limited, preventing English or other longer localized labels from pushing actions out of view.
- 一个 IM 渠道激活失败时，Host 现在会记录错误并继续依次激活其他渠道，避免单个渠道的本地配置或初始化故障阻断其余渠道。
  When one IM channel fails to activate, the Host now logs the error and continues activating the remaining channels in order, so a channel-local configuration or initialization failure cannot block the others.

## [2.0.0] - 2026-08-24

### Added / 新增

- Discord 服务器文字和公告频道首次 @ 机器人后会创建原生 Thread；后续消息、流式回答和结果文件都留在该 Thread，并在重启、事件重放和并发创建时保持同一会话。
  The first bot mention in a Discord server text or announcement channel now creates a native Thread; follow-up messages, streamed replies, and result files stay in that Thread, with stable routing across restarts, event replays, and concurrent creation attempts.
- Telegram 新增原生 Rich Message：私聊使用可更新 Draft 并持久化唯一最终消息，群聊和 Topic 原位完成占位消息，同时保留 Markdown 结构、长内容拆分和确定性纯文本降级。
  Added native Telegram Rich Messages: private chats update a Draft and persist one final message, while groups and Topics finalize their placeholder in place, preserving Markdown structure, long-content splitting, and deterministic plain-text fallback.
- 新增机器人聊天消息的英文支持：Host 配置 `language: en`（或环境变量 `DSH_IM_LANGUAGE=en`）后，各渠道发送给用户的提示、命令帮助和交互消息会切换为英文；未设置或未收录的文案仍以中文原样输出，不影响现有中文用户。
  Added English support for bot chat messages: with `language: en` in the Host config (or the `DSH_IM_LANGUAGE=en` environment variable), prompts, command help, and interaction messages sent by every channel switch to English; unset or untranslated text is still sent verbatim in Chinese, so existing Chinese users are unaffected.

### Changed / 变更

- **重大变更：** Discord 服务器父频道中的任务现在默认迁移到机器人创建的 Public Thread。部署方需要启用 **Message Content Intent**，并授予 **Create Public Threads**、**Send Messages in Threads**、**Send Messages** 和 **Read Message History**；文件交付还需要 **Attach Files**。
  **Breaking:** Discord tasks started in server parent channels now move into bot-created Public Threads by default. Deployments must enable **Message Content Intent** and grant **Create Public Threads**, **Send Messages in Threads**, **Send Messages**, and **Read Message History**; file delivery also requires **Attach Files**.
- Harness 助手增量和最终回答现在保留 Markdown 呈现意图，Telegram 交付回执会记录 Rich、纯文本降级、失败或不确定终态，并避免重复最终消息。
  Harness assistant updates and final replies now preserve Markdown presentation intent; Telegram delivery receipts record Rich delivery, plain-text fallback, failure, or uncertain terminal outcomes without duplicating final messages.
- 统一各渠道共用的英文文案到共享词典，消除同名键在不同渠道词典中的重复定义。
  Consolidated English copy shared across channels into the shared dictionaries, removing duplicate keys that were defined in multiple channel dictionaries.

### Fixed / 修复

- 最终文本交付明确失败时会向渠道上层报告安全错误，同时仍然完成已登记结果文件的交付，不会重复运行 Prompt。
  Definite final-text delivery failures now surface a safe channel-level error while registered result files still settle, without rerunning the Prompt.
- 收紧 Host 语言值识别并修复 Discord、Slack、Telegram 等渠道的英文消息边界，未知语言继续可靠回退为中文。
  Hardened Host language-value recognition and English-message handling in Discord, Slack, Telegram, and other channels, while unknown languages continue to fall back reliably to Chinese.

## [1.5.0] - 2026-08-24

### Added / 新增

- Harness 返回的图片现在会在九个内置 IM 渠道中优先使用原生图片消息呈现；渠道不支持或明确拒绝图片发送时自动回退为文件附件。
  Images returned by Harness now prefer native image messages across all nine built-in IM channels, with automatic file-attachment fallback when a channel does not support or definitively rejects image delivery.

### Changed / 变更

- 统一结果文件与图片的发送、交付回执、失败提示和资源释放，并在发送结果不确定时避免补发文件造成重复消息。
  Unified result-file and image sending, delivery receipts, failure notices, and resource cleanup, while avoiding duplicate file fallback when an image delivery result is uncertain.

## [1.4.0] - 2026-08-24

### Added / 新增

- QQ 最终回答现在支持 Markdown；长回答会尽量按代码块和 GFM 表格边界切分，平台拒绝 Markdown 时自动回退为纯文本。
  QQ final answers now support Markdown; long answers are split around code blocks and GFM tables where possible, with automatic plain-text fallback when QQ rejects Markdown.

### Changed / 变更

- QQ 私聊把进度和最终答案收束在一个回复气泡中，群聊只发送最终答案；工具失败会附在最终回答中，避免成功工具和状态消息刷屏。
  QQ private chats keep progress and the final answer in one reply bubble, while group chats send only the final answer; tool failures are appended to the final response without spamming successful tool or status messages.
- 长 QQ 回答使用唯一消息序号并避开被动回复额度，降低重复去重和超额发送失败。
  Long QQ answers use unique message sequence numbers and avoid passive-reply quotas, reducing duplicate suppression and over-quota delivery failures.

## [1.3.0] - 2026-08-23

### Added / 新增

- 九个内置 IM 渠道现在都能接收普通文件，并把文件随同用户消息安全地交给当前 Harness Session。
  All nine built-in IM channels can now receive ordinary files and safely pass them with the user message to the active Harness Session.

### Changed / 变更

- 统一入站文件的提前下载、工作区暂存、路径保护、失败提示和 Turn 结束清理，并继续由各消息平台决定文件类型、数量和大小限制。
  Unified inbound-file prefetching, workspace staging, path protection, failure messages, and end-of-Turn cleanup, while leaving file type, count, and size limits to each messaging platform.

## [1.2.0] - 2026-08-23

### Added / 新增

- WhatsApp 新增仅自己、指定联系人和开放响应三种访问模式；旧机器人和新接入机器人均默认仅响应账号自聊。
  Added Only me, Selected contacts, and Open responses access modes for WhatsApp; existing and newly linked bots now default to self-chat only.

## [1.1.0] - 2026-08-23

### Added / 新增

- 新增 Harness 结果文件的原生交付能力，支持通过钉钉、Discord、飞书、QQ、Slack、Telegram、企业微信、微信和 WhatsApp 返回文件。
  Added native delivery of Harness result files through DingTalk, Discord, Feishu, QQ, Slack, Telegram, WeCom, Weixin, and WhatsApp.
- 新增统一的结果文件快照、交付回执、失败分类与消息 ID 追踪。
  Added unified result-file snapshots, delivery receipts, failure classifications, and message ID tracking.

### Changed / 变更

- 压缩机器人连接元数据布局，并统一各频道卡片的反馈样式。
  Compacted bot connection metadata and unified feedback styling across channel cards.
- 将 Agent Preset 使用说明移入可访问的帮助提示。
  Moved Agent Preset guidance into an accessible help tooltip.

### Fixed / 修复

- 改进微信对 Harness 访问失败、回环地址拒绝和健康检查错误的提示。
  Improved Weixin messages for Harness access failures, loopback denials, and health-check errors.

## [1.0.2] - 2026-08-22

### Fixed / 修复

- 飞书 REST 请求和 WebSocket 连接现在都会遵循系统代理设置。
  Feishu REST requests and WebSocket connections now honor system proxy settings.

## [1.0.1] - 2026-08-22

### Fixed / 修复

- 改进微信对 Harness 健康检查失败的分类和安全提示。
  Improved the classification and safe messaging of Harness health-check failures in Weixin.

## [1.0.0] - 2026-08-22

### Added / 新增

- 新增 `/presetlist` 与 `/preset` 聊天命令，可查看和切换 Agent Preset，并支持恢复跟随 Host 默认值。
  Added `/presetlist` and `/preset` chat commands for viewing and switching Agent Presets, including returning to the Host default.

## [0.19.0] - 2026-08-22

### Added / 新增

- Telegram 启动时注册命令菜单和菜单按钮。
  Telegram now registers its command menu and menu button when the bot starts.
- 飞书新增群聊响应模式配置和群消息权限授权流程。
  Added configurable group response modes and group-message permission authorization for Feishu.

## [0.18.0] - 2026-08-22

### Added / 新增

- 支持为每个机器人独立选择 Agent Preset，并完成创建、持久化和会话启动生命周期。
  Added per-bot Agent Preset selection across bot creation, persistence, and session startup.

## [0.17.1] - 2026-08-21

### Fixed / 修复

- 当模型不支持图片输入时，各频道会返回更明确的提示。
  Channels now provide clearer feedback when a model does not support image input.

## [0.17.0] - 2026-08-21

### Added / 新增

- 飞书新增持久化 Session 关注、完成推送和菜单入口。
  Added persistent Session watches, completion notifications, and a watch menu entry for Feishu.
- 飞书 Session 列表支持关注按钮、归档标记和 `/archived on|off` 切换。
  Feishu Session lists now include watch buttons, archived badges, and the `/archived on|off` toggle.

### Fixed / 修复

- 改进飞书关注完成消息的可靠交付和重连补偿。
  Improved reliable delivery and reconnect compensation for Feishu watch completions.

## [0.16.0] - 2026-08-21

### Added / 新增

- 飞书新增交互式菜单卡片、Session/工作区列表卡片和一键回调修复。
  Added interactive menu cards, Session and workspace list cards, and one-click callback repair for Feishu.

### Fixed / 修复

- 改进飞书交互卡片回调的可靠性。
  Improved the reliability of Feishu interactive-card callbacks.

## [0.15.0] - 2026-08-21

### Changed / 变更

- 将 AI Office 连接器标记为实验性功能。
  Marked the AI Office connector as experimental.

### Fixed / 修复

- 改进微信机器人激活失败的分类和提示。
  Improved classification and messaging for Weixin bot activation failures.

## [0.14.0] - 2026-08-21

### Added / 新增

- 新增 AI Office 连接器，并支持在 Harness 中执行 Office 任务。
  Added the AI Office connector and support for executing Office jobs in Harness.
- 加强 Telegram 私聊访问控制。
  Strengthened access control for Telegram private chats.

### Changed / 变更

- 更新插件品牌、README 视觉和 AI Office 配置示例。
  Updated plugin branding, README visuals, and the AI Office configuration example.

## [0.13.0] - 2026-08-20

### Added / 新增

- 支持通过编号选择模型。
  Added model selection by list number.

### Changed / 变更

- 完善机器人交互、多机器人能力和频道配置文档。
  Expanded documentation for bot interactions, multi-bot support, and channel setup.
- 加强发布包检查，避免捆绑 DSH 运行时包。
  Strengthened package verification to prevent bundling DSH runtime packages.

## [0.12.0] - 2026-08-20

### Added / 新增

- 新增模型查看、模型切换、停止和引导当前 Turn 的聊天命令。
  Added chat commands for listing and switching models, stopping work, and steering the active Turn.

### Changed / 变更

- 改进 npm 安装文档、包元数据和项目徽章。
  Improved npm installation documentation, package metadata, and project badges.

## [0.11.0] - 2026-08-19

### Added / 新增

- 建立统一 IM 插件的首个保留标签版本，集中管理飞书、微信、钉钉、企业微信、QQ、Slack、Telegram、Discord 和 WhatsApp。
  Established the first retained tag of the unified IM plugin, covering Feishu, Weixin, DingTalk, WeCom, QQ, Slack, Telegram, Discord, and WhatsApp.
- 支持多机器人、工作区切换、Session 列表与绑定、Harness 交互和审批、图片输入及连接测试。
  Added multi-bot support, workspace switching, Session listing and binding, Harness interactions and approvals, image input, and connection tests.
- 支持按 Harness 默认 Agent Preset 创建 IM Session。
  Added IM Session creation using the Harness default Agent Preset.

### Changed / 变更

- 完成双语 README、插件品牌、深色主题和紧凑机器人卡片。
  Added a bilingual README, plugin branding, dark-theme support, and compact bot cards.
- 改进 npm 发布包结构，保留 CLI 入口并避免安装脚本拦截。
  Improved npm package contents to preserve the CLI entry point and avoid install-script blocking.

[Unreleased]: https://github.com/xmanrui/dsh-im/compare/v5.8.5...HEAD
[5.8.5]: https://github.com/xmanrui/dsh-im/compare/v5.8.4...v5.8.5
[5.8.0]: https://github.com/xmanrui/dsh-im/compare/v5.7.0...v5.8.0
[5.7.0]: https://github.com/xmanrui/dsh-im/compare/v5.6.0...v5.7.0
[5.6.0]: https://github.com/xmanrui/dsh-im/compare/v5.5.0...v5.6.0
[5.5.0]: https://github.com/xmanrui/dsh-im/compare/v5.4.0...v5.5.0
[5.4.0]: https://github.com/xmanrui/dsh-im/compare/v5.3.0...v5.4.0
[5.3.0]: https://github.com/xmanrui/dsh-im/compare/v5.2.0...v5.3.0
[5.2.0]: https://github.com/xmanrui/dsh-im/compare/v5.1.0...v5.2.0
[5.1.0]: https://github.com/xmanrui/dsh-im/compare/v5.0.3...v5.1.0
[5.0.3]: https://github.com/xmanrui/dsh-im/compare/v5.0.2...v5.0.3
[5.0.2]: https://github.com/xmanrui/dsh-im/compare/v5.0.1...v5.0.2
[5.0.1]: https://github.com/xmanrui/dsh-im/compare/v5.0.0...v5.0.1
[5.0.0]: https://github.com/xmanrui/dsh-im/compare/v4.39.0...v5.0.0
[4.39.0]: https://github.com/xmanrui/dsh-im/compare/v4.38.2...v4.39.0
[4.38.2]: https://github.com/xmanrui/dsh-im/compare/v4.38.1...v4.38.2
[4.38.1]: https://github.com/xmanrui/dsh-im/compare/v4.38.0...v4.38.1
[4.38.0]: https://github.com/xmanrui/dsh-im/compare/v4.37.0...v4.38.0
[4.37.0]: https://github.com/xmanrui/dsh-im/compare/v4.36.1...v4.37.0
[4.36.1]: https://github.com/xmanrui/dsh-im/compare/v4.36.0...v4.36.1
[4.36.0]: https://github.com/xmanrui/dsh-im/compare/v4.35.1...v4.36.0
[4.35.1]: https://github.com/xmanrui/dsh-im/compare/v4.35.0...v4.35.1
[4.35.0]: https://github.com/xmanrui/dsh-im/compare/v4.34.2...v4.35.0
[4.34.2]: https://github.com/xmanrui/dsh-im/compare/v4.34.1...v4.34.2
[4.34.1]: https://github.com/xmanrui/dsh-im/compare/v4.34.0...v4.34.1
[4.34.0]: https://github.com/xmanrui/dsh-im/compare/v4.33.0...v4.34.0
[4.33.0]: https://github.com/xmanrui/dsh-im/compare/v4.32.0...v4.33.0
[4.32.0]: https://github.com/xmanrui/dsh-im/compare/v4.31.0...v4.32.0
[4.31.0]: https://github.com/xmanrui/dsh-im/compare/v4.30.0...v4.31.0
[4.30.0]: https://github.com/xmanrui/dsh-im/compare/v4.29.1...v4.30.0
[4.29.1]: https://github.com/xmanrui/dsh-im/compare/v4.29.0...v4.29.1
[4.29.0]: https://github.com/xmanrui/dsh-im/compare/v4.28.1...v4.29.0
[4.28.1]: https://github.com/xmanrui/dsh-im/compare/v4.28.0...v4.28.1
[4.28.0]: https://github.com/xmanrui/dsh-im/compare/v4.27.0...v4.28.0
[4.27.0]: https://github.com/xmanrui/dsh-im/compare/v4.26.0...v4.27.0
[4.26.0]: https://github.com/xmanrui/dsh-im/compare/v4.25.0...v4.26.0
[4.25.0]: https://github.com/xmanrui/dsh-im/compare/v4.24.1...v4.25.0
[4.24.1]: https://github.com/xmanrui/dsh-im/compare/v4.24.0...v4.24.1
[4.24.0]: https://github.com/xmanrui/dsh-im/compare/v4.23.0...v4.24.0
[4.23.0]: https://github.com/xmanrui/dsh-im/compare/v4.22.0...v4.23.0
[4.22.0]: https://github.com/xmanrui/dsh-im/compare/v4.21.2...v4.22.0
[4.21.2]: https://github.com/xmanrui/dsh-im/compare/v4.21.1...v4.21.2
[4.21.1]: https://github.com/xmanrui/dsh-im/compare/v4.21.0...v4.21.1
[4.21.0]: https://github.com/xmanrui/dsh-im/compare/v4.20.2...v4.21.0
[4.20.2]: https://github.com/xmanrui/dsh-im/compare/v4.20.1...v4.20.2
[4.20.1]: https://github.com/xmanrui/dsh-im/compare/v4.20.0...v4.20.1
[4.20.0]: https://github.com/xmanrui/dsh-im/compare/v4.19.2...v4.20.0
[4.19.2]: https://github.com/xmanrui/dsh-im/compare/v4.19.1...v4.19.2
[4.19.1]: https://github.com/xmanrui/dsh-im/compare/v4.19.0...v4.19.1
[4.19.0]: https://github.com/xmanrui/dsh-im/compare/v4.18.1...v4.19.0
[4.18.1]: https://github.com/xmanrui/dsh-im/compare/v4.18.0...v4.18.1
[4.18.0]: https://github.com/xmanrui/dsh-im/compare/v4.17.1...v4.18.0
[4.17.1]: https://github.com/xmanrui/dsh-im/compare/v4.17.0...v4.17.1
[4.17.0]: https://github.com/xmanrui/dsh-im/compare/v4.16.1...v4.17.0
[4.16.1]: https://github.com/xmanrui/dsh-im/compare/v4.16.0...v4.16.1
[4.16.0]: https://github.com/xmanrui/dsh-im/compare/v4.15.0...v4.16.0
[4.15.0]: https://github.com/xmanrui/dsh-im/compare/v4.14.0...v4.15.0
[4.14.0]: https://github.com/xmanrui/dsh-im/compare/v4.13.0...v4.14.0
[4.13.0]: https://github.com/xmanrui/dsh-im/compare/v4.12.0...v4.13.0
[4.12.0]: https://github.com/xmanrui/dsh-im/compare/v4.11.0...v4.12.0
[4.11.0]: https://github.com/xmanrui/dsh-im/compare/v4.10.0...v4.11.0
[4.10.0]: https://github.com/xmanrui/dsh-im/compare/v4.9.1...v4.10.0
[4.9.1]: https://github.com/xmanrui/dsh-im/compare/v4.9.0...v4.9.1
[4.9.0]: https://github.com/xmanrui/dsh-im/compare/v4.8.0...v4.9.0
[4.8.0]: https://github.com/xmanrui/dsh-im/compare/v4.7.0...v4.8.0
[4.7.0]: https://github.com/xmanrui/dsh-im/compare/v4.6.0...v4.7.0
[4.6.0]: https://github.com/xmanrui/dsh-im/compare/v4.5.0...v4.6.0
[4.5.0]: https://github.com/xmanrui/dsh-im/compare/v4.4.0...v4.5.0
[4.4.0]: https://github.com/xmanrui/dsh-im/compare/v4.3.0...v4.4.0
[4.3.0]: https://github.com/xmanrui/dsh-im/compare/v4.2.1...v4.3.0
[4.2.1]: https://github.com/xmanrui/dsh-im/compare/v4.2.0...v4.2.1
[4.2.0]: https://github.com/xmanrui/dsh-im/compare/v4.1.1...v4.2.0
[4.1.1]: https://github.com/xmanrui/dsh-im/compare/v4.1.0...v4.1.1
[4.1.0]: https://github.com/xmanrui/dsh-im/compare/v4.0.1...v4.1.0
[4.0.1]: https://github.com/xmanrui/dsh-im/compare/v4.0.0...v4.0.1
[4.0.0]: https://github.com/xmanrui/dsh-im/compare/v3.2.0...v4.0.0
[3.2.0]: https://github.com/xmanrui/dsh-im/compare/v3.1.1...v3.2.0
[3.1.1]: https://github.com/xmanrui/dsh-im/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/xmanrui/dsh-im/compare/v3.0.8...v3.1.0
[3.0.8]: https://github.com/xmanrui/dsh-im/compare/v3.0.7...v3.0.8
[3.0.7]: https://github.com/xmanrui/dsh-im/compare/v3.0.6...v3.0.7
[3.0.6]: https://github.com/xmanrui/dsh-im/compare/v3.0.5...v3.0.6
[3.0.5]: https://github.com/xmanrui/dsh-im/compare/v3.0.4...v3.0.5
[3.0.4]: https://github.com/xmanrui/dsh-im/compare/v3.0.3...v3.0.4
[3.0.3]: https://github.com/xmanrui/dsh-im/compare/v3.0.2...v3.0.3
[3.0.2]: https://github.com/xmanrui/dsh-im/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/xmanrui/dsh-im/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/xmanrui/dsh-im/compare/v2.6.0...v3.0.0
[2.6.0]: https://github.com/xmanrui/dsh-im/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/xmanrui/dsh-im/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/xmanrui/dsh-im/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/xmanrui/dsh-im/compare/v2.2.1...v2.3.0
[2.2.1]: https://github.com/xmanrui/dsh-im/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/xmanrui/dsh-im/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/xmanrui/dsh-im/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/xmanrui/dsh-im/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/xmanrui/dsh-im/compare/v1.5.0...v2.0.0
[1.5.0]: https://github.com/xmanrui/dsh-im/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/xmanrui/dsh-im/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/xmanrui/dsh-im/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/xmanrui/dsh-im/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/xmanrui/dsh-im/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/xmanrui/dsh-im/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/xmanrui/dsh-im/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/xmanrui/dsh-im/compare/v0.19.0...v1.0.0
[0.19.0]: https://github.com/xmanrui/dsh-im/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/xmanrui/dsh-im/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/xmanrui/dsh-im/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/xmanrui/dsh-im/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/xmanrui/dsh-im/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/xmanrui/dsh-im/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/xmanrui/dsh-im/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/xmanrui/dsh-im/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/xmanrui/dsh-im/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/xmanrui/dsh-im/releases/tag/v0.11.0

