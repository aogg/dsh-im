# 非 IM 会话通知话题聚合方案

日期：2026-11-17。基线：`925473d1`（5.8.36，功能已入库）。状态：已实施；本方案文档与
自动化用例为同批补齐（只动文档与测试，不改源码、不升版本）。

> **版本沿革（先读这段，避免按 5.8.45 的印象理解本文）**
> - 5.8.36：本能力上线（5.8.36 行为即本文 §0~§3 描述的行为）。
> - 5.8.45：`session/event` 加了一道「只放行机器人会话」的入口门，**非 IM 会话不再产生
>   事件通知，话题合成随之被挡住**——本能力只是「暂时关闭」，代码与用例都保留。
> - 5.8.52：该门收敛为**纯配置门**（没有任何机器人勾选回合级事件才短路），回合级事件
>   通知对所有会话重新生效，**本能力因此重新放开**：非 IM 会话第一次要发
>   completed / failed / timeout 通知时仍会合成话题、此后按托管话题键回投。
> - 这条放开**只涉及回合级事件**：执行过程通知（过程卡片、直播 COT、`modern-harness-api`
>   的 mux / assistant-stream）仍只属于机器人自己创建的会话，本文与它无关。

## 0. 一页结论

Web / CLI / Desktop 发起的会话没有来源聊天，事件通知只能散落在工作区通知目标的主 feed
里，用户看到一串「⏰[超时]」「✅[完成]」「⚠️[异常]」却分不清哪个属于哪个会话。现在：

1. **非 IM 会话第一次要发事件通知时**（completed / failed / timeout / question），宿主
   在飞书群通知目标里合成一条**话题根消息**，标题 `🧵[话题] 会话通知聚合`，字段块与
   「任务完成通知」同款（工作区 / 会话 / Session ID / 首条提示词 / 本条提示词 / 时间 /
   耗时），一眼能分辨话题归属；
2. 用这条根消息的 `message_id` 合成**托管话题键** `group:<chatId>:managed:<rootMessageId>`，
   写进「会话 → 来源档案」，此后该会话的**每一条**通知（含提问卡）都以 `reply_in_thread`
   回投这个话题；
3. 同一会话只建一个话题（进程内 inflight 去重 + 磁盘存档复用 + 来源档案复用）；合成话题
   与主 feed 是同一个群，按 `sameRoute` 让主 feed 的那份投递让位，通知不重复出现；
4. 任何一步不成立（非飞书 / 单聊目标 / 无回执 / 发送失败 / 未配置存档）都 **fail-open**
   回既有的主 feed 扇出，行为与升级前逐字一致。

## 1. 「非 IM 会话」的定义与判定

判定唯一口径：`deliveryService.resolveSessionOriginTarget(sessionId)` 返回 `null`
（`plugin-src/host/workspace-notifier.mjs:1492-1499`、`plugin-src/host/delivery-service.mjs:1110-1165`）。

该方法依次看两处：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | 活绑定 `describeConversation(sessionId)` | 会话此刻仍挂在某个 IM 聊天上（`/new` 等绑定） |
| 2 | 来源档案 `sessionOriginArchive.originOf(sessionId)` | 活绑定已消失时回退「曾经绑定在这里」的记忆 |

两处都没有 → 判为**非 IM 会话**。命中任意一处 → 它是 IM 会话，事件通知按来源回投，本功能
完全不介入（`delivery-service.mjs:1191-1197`）。

> 注意：判定用的是「有没有来源聊天」，不是「渠道是不是飞书」。渠道是飞书却只有单聊来源
> 的会话仍算 IM 会话；反过来，飞书群里没人 `@机器人` 而是从 Web 发起的会话，才算非 IM
> 会话。

### 1.1 边界：子代理会话不建话题

子代理（`session.header.origin === 'subagent'`）不是「需要聚合的非 IM 会话」：它没有自己的
用户入口，一次跑 40 分钟以上很常见，而 `timeout` 在 `TOPIC_SYNTH_EVENTS` 里——照这个口径，
每个长跑子代理的每条阈值都会尝试建一个话题根消息，直接变成话题爆炸；它的事件正文本来也应
被族级压发收进父会话那一条（见 [事件通知会话超时通知方案](./事件通知会话超时通知方案.md) §4.2）。

**口径**：子代理会话**不建话题**。它的完成/异常/超时要么被族级压发合进父会话那一条，要么
按既有主 feed 扇出，绝不为它单开一个话题。

**本次落地情况**（5.8.52）：P0 只做「回合级事件通知对所有会话重新放开」，子代理边界属 P1
（判定 `header.origin === 'subagent'` 时跳过 `ensureSessionNoticeTopic`），本次未改代码。
在该判定上线前，若宿主配了**飞书群**通知目标、且子代理会话自己有工作区，仍可能走到合成
路径；单聊目标（`kind: 'user'`）天然不建话题（§8 前置条件③），当前默认配置不受影响。

## 2. 触发事件与判定条件

| 事件 | 触发点 | 是否合成话题 | 备注 |
| --- | --- | --- | --- |
| `timeout` | `notify()`（`workspace-notifier.mjs:1396`） | 是 | 每个生效阈值各触发一次，只有第一个真正建成话题 |
| `completed` | `notify()`（`composed.event`，`workspace-notifier.mjs:1839`） | 是 | 含族级压发后补发的那条 |
| `failed` | 同上（`composed.event`） | 是 | severity 不影响判定 |
| `question` | `presentQuestion()`（`workspace-notifier.mjs:2093-2114`） | 是 | 提问链路另有上游「来源回投」步骤，见 §5.2 |

事件集合常量：`TOPIC_SYNTH_EVENTS = new Set(['completed', 'failed', 'timeout'])`
（`workspace-notifier.mjs:384`），提问单独在 `presentQuestion` 里触发。

触发判定（`workspace-notifier.mjs:1503-1520`）：

```
if (!origin && TOPIC_SYNTH_EVENTS.has(event) && typeof deliveryService.ensureSessionNoticeTopic === 'function')
   → 组装根消息文本 → ensureSessionNoticeTopic(sessionId, workspace, rootNotice, { event, targets })
```

前置条件（任一不满足就保持原扇出，不建话题）：

- 有工作区（`state.workspace` 非空，`notify()` 开头早退）；
- 工作区通知目标查询成功且非空（`targetsFor()`，会话同步已覆盖的目标照常让位）；
- 飞书群目标存在（见 §8）。

## 3. 话题根消息（用户要的「参考任务完成通知」）

构造函数：`sessionNoticeTopicRoot()`（`workspace-notifier.mjs:509-522`），首行常量
`SESSION_NOTICE_TOPIC_HEADER = '🧵[话题] 会话通知聚合'`（`:382`）。字段取值与
`completedNotice()` / `timeoutNotice()` 同一套来源（同一 `workspaceLabel()`、同一
`firstPromptOf()`、同一 `formatLocalTime()` / `formatDuration()`），所以字段名、顺序、
缺值渲染「—」都与完成通知一致。

| 行 | 内容 | 缺值 |
| --- | --- | --- |
| 1 | `🧵[话题] 会话通知聚合` | — |
| 2 | `工作区：<标题>（<绝对路径>）` | 路径的 basename |
| 3 | `会话：<会话标题>` | `—` |
| 4 | `Session ID：<id>` | `—` |
| 5 | `首条提示词：<该会话第一条用户输入>` | `—`（goal 回合给自解释兜底文案） |
| 6 | `本条提示词：<本回合触发通知的用户输入>` | `—` |
| 7 | `时间：<本地 YYYY-MM-DD HH:mm:ss>` | `—`（时间戳非法时） |
| 8 | `耗时：<X时Y分Z秒 / X分Y秒 / Z秒>` | `—`（回合没开始/`startedAt` 缺失） |
| 9 | 空行 | — |
| 10 | `本话题聚合该会话的后续通知（完成、失败、超时、提问）。` | — |

样例（纯文本渠道收到的就是这段）：

```
🧵[话题] 会话通知聚合
工作区：dsh-im（/code/www/my/github/dsh-im）
会话：修复登录跳转
Session ID：sess_7f3c...
首条提示词：帮我把登录后的跳转改回原页面
本条提示词：继续
时间：2026-11-17 14:32:07
耗时：12分41秒

本话题聚合该会话的后续通知（完成、失败、超时、提问）。
```

根消息**不做样式卡**（不带 `notice` / `severity` / 按钮）：它是话题的定位锚，不是事件本身。
事件本身照原样作为话题内的回复发出（含原本的样式卡与按钮）。

## 4. 托管话题键与两条来源档案

### 4.1 键格式

```
group:<chatId>:managed:<rootMessageId>
```

由飞书既有的 `managedTopicKey(scope, rootMessageId)` 生成
（`src/channels/feishu/message-utils.mjs:26-30`；调用点
`plugin-src/host/delivery-service.mjs:1259`）。`managedTopicKey` 的 `:managed:` 维度就是
「这条消息是话题根」的标记：

- `topicDimensionOfKey(key)` 能还原 `{ kind: 'managed', scope, rootMessageId }`；
- `delivery-adapter.originConversationTarget()` 据它还原投递目标并把话题维度留在
  `conversationKey` 里（`delivery-adapter.mjs:391-414`）；
- 飞书桥 `#armOriginTopicReply()` 拿到 `rootMessageId` 直接当回复锚点
  （`src/channels/feishu/bridge.mjs:8507-8521`）。

`group:<chatId>` 的 suggestion 表命中（`feishuSuggestion`，`delivery-suggestions.mjs:45-51`）
保证群键总能换算成 `{ kind: 'group', route: { chatId } }`；带 `:managed:` 的完整键因为
`opaqueId()` 拒绝冒号而不会误命中 suggestion 表，正好落到「保留话题维度」分支。

### 4.2 来源档案 1：会话来源档案（既有，重启持久）

目的是让**下一次事件**用 `resolveSessionOriginTarget()` 就能直接命中，从而走与 IM 会话完全
相同的回投链路（`delivery-service.mjs:1261`）：

```js
this.rememberConversationSession(match.botId, 'feishu', conversationKey, sessionId)
// → sessionOriginArchive.record(sessionId, 'feishu', { botId, conversationKey })
```

即「这个会话曾经绑定在 `group:<chatId>:managed:<root>` 上」——对下游所有读取方来说，合成
话题与真的 `/new` 在话题里创建的会话**没有区别**。

> 该档案有容量上限，可能淘汰本会话这条。淘汰后事件通知仍能回到话题：`ensureSessionNoticeTopic`
> 的第 2 步会从 §4.3 的存档复用话题并**顺手重记一次来源档案**（`delivery-service.mjs:1200-1207`），
> 所以两条存档互为兜底。

### 4.3 来源档案 2：通知话题存档（本功能新增，重启持久）

- 文件：`$DSH_HOME/integrations/dsh-im/session-notice-topics.json`
  （`plugin-src/host/index.mjs:377-380`，与 `notification-first-prompts.json`、`bot-sessions.json`
  同目录同 `dshHome` 口径）；
- 结构（`version: 1`，`plugin-src/host/session-notice-topic-store.mjs:9`）：

```json
{
  "version": 1,
  "topics": {
    "sess_7f3c...": {
      "channel": "feishu",
      "botId": "bot-a",
      "targetId": "__origin_notice__",
      "target": { "targetId": "__origin_notice__", "kind": "group", "route": { "chatId": "oc_xxx" } },
      "route": { "chatId": "oc_xxx" },
      "originTopic": {
        "conversationKey": "group:oc_xxx:managed:om_root",
        "rootMessageId": "om_root"
      },
      "createdAt": 1763300000000
    }
  }
}
```

- 每条的合法形状由 `validEntry()` 校验（`session-notice-topic-store.mjs:47-59`）：必须有
  `botId`、`channel`、`originTopic.conversationKey`（可选 `rootMessageId` / `threadId` 必须是非空
  字符串）。**形状不完整的条目一律丢弃，不猜路由**。
- 装配：`createWorkspaceNotifier()` 建店 → `load()` → `deliveryService.attachSessionNoticeTopicStore()`
  （`workspace-notifier.mjs:1158-1163`）。没配 `sessionNoticeTopicFile` 时完全不存在本功能
  （`#sessionNoticeTopics === null` → `ensureSessionNoticeTopic` 直接返回 `null`）。

## 5. 后续通知路由链路

### 5.1 事件通知（timeout / completed / failed）

```
turn/end、超时到点
  → notify(session, state, event, text, {...})                       workspace-notifier.mjs:1469
    → resolveSessionOriginTarget(sessionId)                          :1493   // 命中内存/档案
       ├─ 命中 → origin = { channel, botId, target, originTopic, route }
       └─ 未命中 → ensureSessionNoticeTopic(...)                     :1503
            ├─ 存档里有 → 重记来源档案 + 返回同形 origin match        delivery-service.mjs:1200-1207
            └─ 都没有   → 发根消息、写两条档案、返回 origin match     :1239-1272
    → sameRoute 去重：同群的既有通知目标让位，origin 补到队尾         :1521-1527
    → sendWorkspaceNotice(botId, target, text, { originTopic, ... })  :1610-1613
      → adapter.sendText(..., { originTopic })                       delivery-service.mjs:927-975
        → FeishuRuntime.sendProactiveText(target, text, { originTopic })
            → #originNoticeAnchor(originTopic)  解析锚点              feishu-runtime.mjs:833-844
            → message.reply({ message_id: 锚点, reply_in_thread: true })  :894-912
```

关键点：

- **锚点不靠登记表猜**：`originTopic.rootMessageId` 就是根消息 id，`#armOriginTopicReply`
  用它作锚点并顺手 `#rememberTopicReply(anchor, topicKey)`（bridge.mjs:8519），于是同一进程内
  后续回复无需再次解析；重启后靠存档里同一份 `rootMessageId` 重新武装。
- **回复失败自动降级聊天级**：`message.reply` 抛错时 `#createProactiveMessage()` 回落到
  `message.create`（`feishu-runtime.mjs:905-911`），保投递优先于保话题。
- 通知的样式卡、按钮、分页、注入管线全部原样：`originTopic` 只是多带一个投递维度
  （卡片路径同样支持，`delivery-service.mjs:953-960`）。

### 5.2 提问卡

宿主提问的投递是一条「决策串行、卡片竞争」的瀑布（`plugin-src/host/modern-harness-api.mjs:686-729`）：

```
① presentSessionSyncQuestion（会话同步目标）              ┐ 结果按顺序判定
② presentConversationQuestion（来源聊天/来源话题回投）      ← 合成话题就绪后由这里接住
③ notifier.presentQuestion（工作区事件通知目标，即本功能入口）
④ withdraw()
```

- ① 命中就不再往下走；① 返回 `false` 才轮到 ②，② 也 `false` 才采用 ③ 的结果（③ 的 promise
  由宿主**提前创建**，卡片可能已在 ①② 期间渲染——既有语义，见 `:671-694` 注释）。
- **话题已存在**时：② 的 `resolveSessionOriginTarget` 命中合成话题 → 提问卡以
  `reply_in_thread` 落进话题（pending key = 完整托管话题键），② 返回 `true` 结束决策。
- **话题还不存在**时（该会话第一条通知就是提问）：② 返回 `false`，③ 的
  `presentQuestion()` 先 `ensureSessionNoticeTopic()` 建成话题，再自己调
  `presentConversationQuestion()` 呈现（`workspace-notifier.mjs:2093-2114`），保证第一张提问卡
  也落在话题里；呈现失败则回落到既有的 `presentWorkspaceQuestion()`（主 feed），不丢问题。
- 提问通知带 `questionNotice` 补充字段（工作区 + 首条提示词），与完成通知同口径
  （`workspace-notifier.mjs:2078-2088`）。
- ⚠️ 因为 ③ 的卡片是竞争渲染的，「话题已存在」时同一个问题可能同时出现「话题里一张 + 主 feed
  一张」：见 §10 第 8 条（已知边界；两张卡按 `interactionId` 联动，答任一张都生效，不会错答）。

### 5.3 话题内作答

| 作答方式 | 是否路由回原 pending | 机制 |
| --- | --- | --- |
| 点按钮（`answer:` / `answerCustom:`） | 是 | 按 `interactionId` 关联，与键无关 |
| 引用回复提问卡 | 是 | `#pendingQuestionCards` 按卡消息 id 反查（登记 bridge.mjs:8812、命中 8853-8870、受理 1668） |
| 话题里直接打字 | 视情况 | 需要消息键能还原成托管话题键，见 §10 第 3 条 |

## 6. 去重

四层，各管一件事：

| 层 | 位置 | 作用 |
| --- | --- | --- |
| inflight Map | `delivery-service.mjs:1209-1214` | 同一 `sessionId` 的并发事件共享**一次**根消息创建 |
| 磁盘存档 + 来源档案 | `:1191-1207` | 同一会话跨回合、跨重启都只认一个话题（不重复开根） |
| `sameRoute()` | `workspace-notifier.mjs:1521-1527` | 话题与主 feed 是同一个群时，主 feed 那份让位，通知不出现两次 |
| 通知去重键 / 桥内单 pending | `${sessionId}:${turn}:${event}`（`:1477-1480`）、桥内每 key 单 pending | 同一回合同一事件只发一条；同一话题一次只有一张提问卡 |

`sameRoute` 的比较口径：`botId` 相同、`target.kind` 相同、`route.chatId` 相同、`route.openId`
相同——只有「同一个机器人 + 同一个聊天」才算重复，群里其它订阅目标照常收到通知。

族级压发（5.8.34/5.8.36）与本功能正交：压住的是**发不发**，本功能决定**发到哪**。补发的
那条通知走的还是同一个 `notify()`，因此同样回投话题。

## 7. 磁盘存档与淘汰

| 项 | 值 | 位置 |
| --- | --- | --- |
| 上限 | 2000 条（内存 Map 与档案同限） | `session-notice-topic-store.mjs:7` |
| 淘汰 | 超限时先淘汰「最久未写入」的一条：写入用 delete+set 把该条移到队尾，读不移动（纯插入场景等价 FIFO） | `:146-157`、`:95-99` |
| 写盘 | 脏标记 + 500ms debounce 合并写，临时文件 `wx`/0600 → `rename` 原子替换，目录 0700 | `:103-133` |
| 串行化 | 两次落盘永不交错各自的临时文件；单次失败只 warn 一条，下次重写全量快照 | `:38-44`、`:120-123` |
| 立即落盘 | `flush()`；`close()` 关闭前写掉 debounce 窗口内的改动 | `:159-176` |
| 关闭钩子 | `notifier.close()` 里 `sessionNoticeTopicStore.close()` | `workspace-notifier.mjs:2152-2158` |
| 读损伤 | 文件缺失 / JSON 损坏 / version 不符 / 条目非法 → 各自 warn，降级为空档案 | `:76-101` |

存档只承载**路由信息**（机器人、聊天 id、根消息 id），不含对话内容、不含密钥；损坏的代价
是「这一轮话题归属丢了」，下次事件重新合成一个，不会拖垮插件启动或通知链路。

## 8. fail-open 降级矩阵

`ensureSessionNoticeTopic()` 与它的内部步骤每一步失败都只返回 `null`，调用方 `notify()` /
`presentQuestion()` 保持原扇出（`workspace-notifier.mjs:1517-1519`、`:2111-2115`）。

| 场景 | 结果 | 触发位置 |
| --- | --- | --- |
| 未配置 `sessionNoticeTopicFile` / 存档未装配 | 不建话题，主 feed 不变 | `delivery-service.mjs:1186-1189` |
| `sessionId` / `workspace` / 根消息文本缺失 | 不建话题 | 同上 |
| 该会话有 IM 来源（真实绑定或历史档案） | 不建话题，按来源回投（IM 会话行为） | `:1191-1197` |
| 通知目标里没有**飞书群**（其它渠道 / 只有单聊目标） | 不建话题，主 feed 不变 | `:1244-1250` |
| 适配器不是飞书 / 没有 `sendText` | 不建话题 | `:1251-1252` |
| 发根消息抛错 | 不建话题（异常被 `catch` 转 `null`，由调用方 debug 日志留痕） | `:1210-1214` |
| 回执缺失 / `messageId` 为空 | 不建话题（**不猜消息 id**） | `:1254-1255` |
| 提问卡呈现失败 | 回落 `presentWorkspaceQuestion()`，问题不丢 | `workspace-notifier.mjs:2115` |
| 飞书回复锚点发送失败 | 该条通知降级为聊天级新消息，不丢 | `feishu-runtime.mjs:905-911` |
| 存档文件损坏 | 空档案启动，后续事件重新合成话题 | `session-notice-topic-store.mjs:76-101` |

注意「发根消息抛错」与「飞书回复锚点发送失败」两行的区别：**降级的是「保话题」而不是「保投递」**。话题建不出来 → 通知照原路发；
话题建出来了但某一条回复失败 → 这一条掉回主 feed，下一条仍会进话题。

## 9. 与「IM 来源会话」的区别

| 维度 | IM 来源会话（`/new`、话题里创建等） | 非 IM 会话（本功能） |
| --- | --- | --- |
| 来源聊天 | 用户指定，真实存在 | 没有；由宿主在飞书群通知目标里**合成** |
| 话题根消息 | 用户/机器人对话时自然产生 | 宿主发一条 `🧵[话题] 会话通知聚合` |
| 托管话题键来源 | 绑定/采纳时记录的完整会话键 | `managedTopicKey('group:<chatId>', 根消息id)` |
| 建档时机 | 绑定/采纳成功时（`rememberConversationSession`） | 首次事件通知时（本功能），并在复用路径上重记 |
| 主 feed 是否让位 | 是（`sameRoute`） | 是（同一个 `sameRoute`） |
| 开关 | 无（会话在哪里创建就回投哪里） | 隐式：有飞书群通知目标 + 有存档文件才生效 |
| 失败降级 | 回工作区通知目标 | 回工作区通知目标（同一条降级路径） |

## 10. 已知边界

1. **只有飞书群目标能合成话题**。飞书单聊（`p2p:`）没有「话题」形态，其它渠道（Telegram
   forum topic、Slack thread 等）各有各的话题实现但回执/根消息语义不同，本轮都不接：这些
   会话的非 IM 通知仍走主 feed。要扩渠道，需要在渠道层补「发一条消息并拿回可作为回复根的
   回执」这条能力，再在 `#createSessionNoticeTopic()` 的目标筛选里放行。
2. **合成话题用「工作区通知目标」里第一个符合条件的飞书群**。同一工作区配了多个飞书群时
   不会每个群都开话题（那是 N 份根消息）；后续通知仍会按 `sameRoute` 让位给话题，其它群照常
   收到。
3. **话题内「直接打字」作答受限于消息键能否还原话题维度**。引用回复提问卡、点按钮都不受
   影响；纯文字消息要靠飞书桥 `#resolveKey()` 从 `thread_id` 反查托管登记
   （bridge.mjs:1230-1245）。通知卡路径（带按钮的样式卡）发送后会经 `#registerTopicFromReply()`
   持久登记 `threads[threadId] = root`（bridge.mjs:5068），此后该话题内打字即可路由；
   纯文本通知不含 thread 登记，因此在「只有纯文本通知过」的话题里直接打字，会按聊天级键
   处理（与既有群提问语义一致，不额外做双键 pending）。
4. **存档被淘汰后**：话题归属靠来源档案仍然有效；两者都被淘汰（2000 条之外的极老会话）
   时，下一次事件会**新开一个话题**，旧话题留在群历史里不再被使用。
5. **不迁移历史**：功能上线前已经发到主 feed 的通知不会补进任何话题。
6. **根消息会出现在群主 feed**：飞书话题的根消息本身就是主 feed 里的一条消息（这是平台
   形态，不是缺陷）；事件通知本体在话题内，不重复。
7. **同一群既是通知目标又是来源群时只保留话题那份**（§6 `sameRoute`），因此主 feed 里看不到
   该事件通知——这是设计意图，不是丢消息。
8. **提问卡可能同时出现「话题里一张 + 主 feed 一张」（已知，本轮不改）**：宿主提问的投递在
   `plugin-src/host/modern-harness-api.mjs:686-702` 是**竞争投递**——工作区通知目标那一步的
   promise 被提前创建（既有语义，用例注释明确写着 "pre-existing competitive delivery"），
   它的结果只在 `②` 返回 false 之后才被采用，但卡片呈现已经发生。对非 IM 会话来说「来源话题」
   与「工作区通知目标」恰好是同一个群，于是同一个问题会在话题里（来源回投）和主 feed（通知
   目标，key = `notify:<botId>:<targetId>`）各渲染一张卡；两张都按 `interactionId` 关联同一
   个 pending，答任一张都生效，不产生错答，只是多一张冗余卡。同一机序对 IM 会话也存在（来源
   聊天与通知群不是同一个聊天时不明显）。要收敛需要把「已由来源步骤承接」这一结果回传给
   notify 步骤（或给桥加按 `interactionId` 的跨 key 单 pending 守卫），属投递编排层改动，
   本轮不动。

## 11. 验收与用例

自动化（`node --test`，共 32 例）：

| 文件 | 覆盖 |
| --- | --- |
| `test/session-notice-topic-store.test.mjs`（14 例） | 路径/入参守卫、文件缺失 / JSON 损坏 / version 不符 / 非法条目逐条跳过（fail-open）、回填与超限淘汰、深拷贝隔离、原子写 + 0600 + 无残留、`close`/`flush` 幂等、debounce 合并、并发写串行 |
| `test/delivery-service-notice-topic.test.mjs`（10 例） | 入参守卫与未装配降级、构造后 attach 生效、IM 来源不建、存档复用 + 重记来源档案、并发只建一次、飞书群目标 → 托管键 + 写档、自带 targets / 自行查询、无群目标 / 非飞书 / 发送失败 / 无回执全部 `null` |
| `test/workspace-notifier-notice-topic.test.mjs`（8 例） | completed/failed/timeout 三事件合成 + `sameRoute` 去重 + 根消息形状、IM 来源复用、能力缺失 / 抛错保持原扇出、提问优先 `presentConversationQuestion` 与两级降级 |

实测（本轮）：三份新用例 32/32 通过；相关既有用例
`test/workspace-notification.test.mjs`、`test/delivery-service.test.mjs`、
`test/delivery-notice-passthrough.test.mjs`、`test/workspace-notifier-first-prompt.test.mjs`、
`test/host-notice-severity.test.mjs` 共 196/196 通过。未做 e2e。

## 12. 不做的事

- 不做「一个会话开多个话题」（每个群一份）。多群场景由「只给一个群开话题 + 其它群照常收
  通知」解决。
- 不给根消息加按钮/分页/状态卡：它是定位锚，事件本体才带样式与按钮。
- 不迁移历史通知、不做重启后补发（话题归属是路由状态，不是待办队列）。
- 不把托管话题键写进飞书桥的持久 `topics` 表：根消息 id 由存档携带，避免与「群话题回复」
  开关的语义纠缠。
