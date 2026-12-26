# dsh-im 兼容 dsh-rs 宿主：实施与实测记录

日期：2026-12-25，Asia/Taipei。

目标宿主：本机正在运行的 Rust 版 Harness —— `/opt/dsh/deepseek-harness-rs`，`--version`
输出 `0.1.3-alpha.38`，web 子命令监听 `127.0.0.1:23080`，`DSH_HOME=/root/.dsh`，profile `web`。
目标：让 `@xmanrui/dsh-im` 通过该宿主的官方安装器装入当前 web profile。

## 一、dsh-rs 宿主插件模型（逆向自二进制与实测）

从二进制字符串与实际操作确认的事实，全部为后续决策依据：

1. **只安装纯 Web 插件**：安装器明文要求 `dsh.client.platform=web` 且
   `exports["./client"]` 存在（`dsh: this Rust runtime currently installs pure Web plugins
   only; … are required`）。dsh-im 两者均满足。
2. **Node Host bundle 只装不执行**：安装输出原文
   `dsh: @xmanrui/dsh-im also declares a Node Host bundle; only its Web client was installed`；
   组合侧对应文案 `has no Rust-compatible web client entry; host-side Node plugins are not
   executed`。即 dsh-im 的渠道服务（JS）不在 Rust 宿主内运行，安装的只有客户端面板。
3. **安装命令形态**：`dsh plugin --profile <name> add github:owner/repo#<40位commit>`，
   仅接受 GitHub 源 + 完整 commit SHA；`remove` / `list` / `recover` 可用。`add` 会把依赖以
   `github:owner/repo#<sha>` 形态钉入 profile `package.json`，登记进 `plugins.json`
   （enabled），并更新 `.dsh-plugins-last-good.json`。
   （2026-12-26 起二进制升级，`add` 另接受本地绝对目录与 `file:` 形态，见五。）
4. **版本预检在 add 阶段未生效（实测）**：5.8.55（`engines.dsh: ">=0.2.0-rc.2"`）与
   5.8.56（`">=0.1.3-alpha.38 <0.1.4 || >=0.2.0-rc.2"`）在 dsh-rs 上 add 均 native 通过，
   未出现二进制中存在的 `Cannot approve DSH X: this application runs DSH Y. Use --dsh-version`
   拒绝，也无需 `--accept-risk` / compatibility.json 豁免。二进制确实携带
   `compatibility.json must map exact package@version keys to DSH version lists` 等豁免机制
   （`crates/boot/app-boot/src/profile_compatibility.rs`），本次未触发。
5. **客户端交付通道**：`/plugins/manifest.json` 只含基础 bundle 的 47 个
   `@deepseek-ai/*` 条目（rev `rust-v0.1.3-alpha.38`）；bundled 插件（如
   dsh-better-sidebar）同样不在其中，外部插件静态路由均为 SPA 回退。插件 client bundle
   与 bundled 插件一样经网关 RPC（`pluginInventory`、`external.registry.get`、
   `/api/remote.mux`）投递给已连接的 Web 客户端，因此静态探测不到是预期形态。
6. **单文件体积上限 2 MiB**（`dsh: plugin client bundle exceeds 2 MiB`）：dsh-im
   `lib/client.js` 自包含单文件（无 chunk 引用），2,022,552 字节 < 2,097,152，通过。
7. **`dsh.client.inject` 无需改动**：两代宿主对未知注入包名都静默跳过
   （5.8.55 提交已验证该语义；dsh-im inject 中的 `dsh-client-ui-renderer` 在 dsh-rs
   基础包中不存在，但属可容忍缺失）。
8. **`runtime-js/runner.cjs` 是单发技能运行时**（prepare→run→complete→exit，带
   compute/wall 预算与绑定沙箱），不是常驻插件宿主，不能承载渠道长连接——这是
   "Host 侧仍需 JS 宿主"结论的又一层依据。
9. **数据目录锁**：同 `DSH_HOME` 并发启动第二个实例会被拒绝
   （`该数据目录正在使用，请先关闭其它 Harness 实例`），本次在隔离 HOME 上复核确认。

## 二、兼容改动（5.8.56）

1. **`engines.dsh` 扩为 `">=0.1.3-alpha.38 <0.1.4 || >=0.2.0-rc.2"`**。dsh-rs 是独立版本线
   （`0.1.3-alpha.N`），与 JS 宿主的 `0.1.3-alpha.x`（v4.x 时代基线，5.x 不支持）同序数但
   语义不同，因此下界用双比较器夹出 `0.1.3-alpha.38..0.1.4` 这一段：
   - JS 宿主按 includePrerelease 语义（5.8.55 实测 `">=0.2.0-rc.2"` 放行
     `0.2.2-rc.5`/`0.3.0-rc.1` 即此语义）：并集只增不减，四个既有版本判定不变，
     `0.2.0-rc.1` 与旧 `0.1.3-alpha.x` 仍被排除。
   - Rust semver 默认语义：`satisfies('0.1.3-alpha.38', 新范围)` 为真（比较器
     `>=0.1.3-alpha.38` 同序数带预发布、`<0.1.4` 满足），未来 dsh-rs 补丁构建放行。
   - 新增 `test/host-manifest-compat.test.mjs` 六个用例，在两套语义下分别断言收放；
     `npm test` 语义依赖 devDependencies 的 semver 7.8.5。
2. **`dsh.compatibility.dshReleases` 补记 `"0.1.3-alpha.38": "compatible"`**（该字段仅声明，
   两代宿主预检都不读取）。
3. 客户端、Host 代码零改动：本次兼容是元数据级；`lib/` 产物仅版本串变化（重建入库）。

验证：`npm run check` 全绿（构建 + 5822 通过 / 0 失败 / 2 跳过 + 产物校验通过）。

## 三、实测记录

### 3.1 隔离 HOME 全流程（test-home2 / test-home4）

- `dsh plugin --profile web add github:aogg/dsh-im#1b615a66…`（5.8.56）：
  `installed @xmanrui/dsh-im (pure Web client)` + Node Host bundle 提示，exit 0。
- 阴性对照同一命令装 5.8.55（`#7c12c01f…`，旧范围）：同样通过——证明 dsh-rs
  0.1.3-alpha.38 的 add 不做版本拒绝（见一.4），新范围属于正确声明而非解锁安装。
- 安装落盘核验：依赖钉扎 `github:aogg/dsh-im#<sha>`、`plugins.json` enabled 条目、
  `node_modules/@xmanrui/dsh-im`（安装版本 5.8.56、engines 新范围、client.js 2,022,552
  字节）、`.dsh-plugins-last-good.json` 更新、未产生 `compatibility.json`。
- `--dump-config` exit 0、无 stderr；`plugin list` 出现
  `@xmanrui/dsh-im  github:aogg/dsh-im#1b615a66…`。
- 隔离实例启动（`web --host 127.0.0.1 --port 23190/23191`）：5.8.56 与 5.8.55 两个
  HOME 都正常起服务（HTTP 200），无组合报错；同 HOME 二次启动被数据目录锁正确拒绝。

### 3.2 安装进当前 dsh-rs 实例

`DSH_HOME=/root/.dsh /opt/dsh/deepseek-harness-rs plugin --profile web add
github:aogg/dsh-im#1b615a66ba3aeb3f24e7b54e31b253d9336354e0` → exit 0，输出与隔离
HOME 一致。装后核验：

- `plugin --profile web list`：
  `@xmanrui/dsh-im  github:aogg/dsh-im#1b615a66ba3aeb3f24e7b54e31b253d9336354e0`。
- profile `package.json` / `plugins.json` / `node_modules/@xmanrui/dsh-im` 与 3.1 相同。
- `--dump-config`（对真实 `/root/.dsh`）exit 0、无 stderr，组合无错误行。

传输说明：本容器对 github.com 直连极不稳定（TLS `GnuTLS -110`、connect timeout、
packfile 中断均复现；325MB 仓库经 HTTPS/SSH 镜像代理均无法完成全量克隆），而 push
与 npm registry 正常。故 add 的 git 克隆经 **env 级**（进程内，未改全局/仓库 git 配置）
`url.<本地裸镜像>.insteadOf = https://github.com/aogg/dsh-im.git` 指向本地裸镜像完成；
镜像由已推送的本地仓库镜像而来，commit 与 GitHub 上的 `aogg/dsh-im#1b615a66…` 完全
一致（git SHA 即内容校验）。安装命令、依赖钉扎与来源声明仍是官方 GitHub 形态。

### 3.3 生效方式与边界

- 运行中的 dsh-rs（PID 于容器内启动）在**下次重启后**把 dsh-im client 面板并入
  网关投递的插件清单；本次实测两个隔离实例均即装即起，未观察到需要额外迁移的
  状态。重启由容器/入口脚本生命周期管理，本次未触碰在线服务。
- dsh-rs 上只有 Web client 生效；**渠道机器人、消息收发等 Host 侧服务仍由 JS 宿主
  （`@deepseek-ai/dsh` 0.2.x / 0.3.x）承载**，这是 dsh-rs 宿主形态决定的，不是本插件
  缺陷。两代宿主并存时的推荐用法：dsh-rs 做 Web 面板/会话宿主，JS 宿主 profile 承载
  dsh-im 渠道进程。
- 并行环境变更备注：实测期间本机插件清单同时出现第三方改动
  （`/opt/dsh/plugins` 新增 `dsh-resume-on-restart`，profile 出现 `dsh-fake-probe`
  测试包与若干启用位翻转），非本次安装产物；未做处理，仅记录。

## 四、提交与安装来源

- 兼容提交：`1b615a66ba3aeb3f24e7b54e31b253d9336354e0`
  `[auto] feat(dsh-im): [[dsh-rs 宿主兼容]] [[engines.dsh 双线范围]] 5.8.56 兼容
  deepseek-harness-rs 0.1.3-alpha.38`，已推送 `aogg/dsh-im` 的 `main` 与 `main-dsh`。
- 本记录所在提交随后追加，仅文档，不影响已安装产物。

## 五、2026-12-26 dsh-rs 升级：支持本地安装插件

dsh-rs 二进制于 2026-12-26 19:15 更新（`--version` 输出仍为 `0.1.3-alpha.38`，版本线未动，
属同版本号重构建）。`dsh plugin` 由「仅接受 GitHub 源 + 完整 commit SHA」升级为支持本地
安装。以下结论全部来自新二进制的字符串核验与隔离 HOME 实测（dsh-im 5.8.56）。

### 5.1 新安装命令形态（取自新二进制用法串与 `--help`）

```
usage: dsh plugin --profile <name> add github:owner/repo#<commit> | <absolute-dir> | file:<absolute-dir> | remove <package> | list | recover
dsh plugin --profile <name> <pnpm-args...>
```

1. **`add <绝对目录>` 与 `add file:<绝对目录>` 为新增的本地安装形态**；相对路径被明确拒绝：
   `dsh: 本地路径必须是绝对路径（如 /abs/path/to/plugin 或 file:/abs/path/to/plugin）`，exit 1。
2. 帮助文案同步改为「把剩余参数原样转发给 profile 目录中的 pnpm」，与 JS 宿主的 pnpm
   转发模型（见 `docs/方案/Issue-61-npm更新检查与手动更新方案.md`）对齐。

### 5.2 实测记录（隔离 HOME，干净 `git archive` 导出副本作源）

1. `dsh plugin --profile web add <绝对目录>` 与 `add file:<绝对目录>` 均 exit 0，输出与
   GitHub 安装一致：`installed @xmanrui/dsh-im (pure Web client)` + Node Host bundle 提示。
2. **落盘钉扎形态**：裸绝对目录钉为 `"@xmanrui/dsh-im": "<绝对路径>"`；`file:` 形态保留
   前缀钉为 `"file:<绝对路径>"`。`plugins.json` enabled 条目与 `.dsh-plugins-last-good.json`
   的更新方式不变；`plugin --profile web list` 以本地路径（而非 GitHub spec）显示插件源。
3. **安装语义是复制快照**：`node_modules/@xmanrui/dsh-im` 为独立目录（与源文件 inode 不同），
   源目录后续修改不会自动生效，需重新 `add`。
4. **「只装纯 Web client」不变**：安装输出仍是 `only its Web client was installed`；
   dsh-im 的运行依赖（如 `undici`）不进 profile `node_modules`；纯 Web 门槛负例
   （缺 `dsh.client.platform=web` 与 `exports["./client"]`）复现原文案拒绝（exit 1）：
   `dsh: this Rust runtime currently installs pure Web plugins only; … are required`。
5. 组合核验：`--dump-config` 无错误行；隔离实例（`web --host 127.0.0.1 --port 23190`）
   HTTP 200、启动日志零错误；`plugin --profile web remove <本地安装包>` exit 0
   （pnpm 会在 `node_modules` 留下空的 scope 父目录，属 pnpm 常态）。
6. **边界与失败形态**：源目录含**符号链接**时硬失败——
   `dsh: 复制本地插件失败：profile path is not a regular file: <源目录内符号链接>`，exit 1
   （本工作区首测失败即因 `.dsh/tmp/dsh-im-mybuild/node_modules` 这一历史符号链接，非
   dsh-im 元数据问题）；源目录内普通 `node_modules` 会被**整树复制**进安装副本（膨胀但
   可用）。故本地安装应使用干净源目录：fresh checkout、`git archive` 导出或无符号链接目录。

### 5.3 对 dsh-im 的影响

- 元数据与代码零改动：`engines.dsh` 双线范围、`dsh.compatibility` 声明、纯 Web client
  形态在本地安装下全部原样适配。本节为宿主能力记录，不伴随 dsh-im 版本变更。
- 实际价值：GitHub 直连不稳的环境（见三.2 传输说明）不再依赖 env 级
  `url.<镜像>.insteadOf` 中转，本地 checkout 可直接
  `dsh plugin --profile web add <绝对目录>`；本地迭代 dsh-im client 面板时也可用
  本地目录安装快速验证（每次改动后重装）。Host 侧渠道服务仍由 JS 宿主承载的结论不变。
