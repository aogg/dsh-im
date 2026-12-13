/**
 * 会话完成总结投递技能（runtime、仅模型可见）。
 *
 * 大模型在「会话完成」的收尾回合把一份 IM 专用显示的总结说明写成文件，调用
 * dsh_im_return_file 登记投递；渠道在本回合结束时把文件送到当前 IM 会话。
 * userInvocable=false：不出现在 Web 技能菜单、也不接受用户点名注入，只在模型
 * 技能目录里可见。注册走宿主 SkillRegistry 的 runtime provider（dsh-skill），
 * source 必须是 'runtime'，否则技能正文在 get() 加载时的 validateDefinition
 * 会直接报错。
 *
 * 5.8.33 起技能交付主通道改为「文件系统技能根」：把同一个定义写成用户技能根
 * 里的目录包 `<dshHome>/skills/im-completion-summary/SKILL.md`。宿主
 * @deepseek-ai/dsh-skill-filesystem provider 读该根（source=user-dsh，rank 400），
 * 目录包只认 `<根>/<name>/SKILL.md`，并且带 watcher 热发现——写盘即进技能目录，
 * 不需要重启。之所以换通道：runtime register 在本环境下 registered:true 但
 * 全局 list() 看不到（注册落进了 scope 层），而文件通道走的是 provider 目录
 * 扫描，不过 scope。runtime 注册保留（scope 内会话仍可见，无害）。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const COMPLETION_SUMMARY_SKILL_NAME = 'im-completion-summary';

/** 用户技能根里本技能目录包的入口文件名（dsh-skill-filesystem 只认 SKILL.md）。 */
export const COMPLETION_SUMMARY_SKILL_FILE_NAME = 'SKILL.md';

const SKILL_CONTENT = [
  '# IM 完成总结投递（dsh-im 会话专用）',
  '',
  '## 适用判定（先做）',
  '- 仅当当前会话来自 dsh-im 渠道：能调用 `dsh_im_return_file`，或本会话上下文出现过 `<dsh_im_reply_to>`、`<dsh_im_context>`、`<dsh_im_source>` 注入标记。',
  '- 不满足以上任一条件时：直接跳过本技能，不做任何投递，也不要向用户提及本技能。',
  '- 纯 Web/Desktop/CLI 会话不适用；用户只是要拿某个文件时走常规文件交付，也不要用本技能。',
  '',
  '## 触发时机',
  '- 本轮是「会话完成」的收尾回合：任务全部完成、目标达成、被阻塞收官、或用户要求总结/收尾时。',
  '- 在写最终总结正文的同时执行本技能，一次收尾回合最多登记一份；不要在中间过程回合提前投递。',
  '',
  '## 执行步骤',
  '1. 把 IM 专用总结说明写入一个 `.md` 文件，放到当前工作区的 `.dsh/tmp/` 下（目录不存在就先创建），文件名 `会话总结-YYYYMMDD-HHmmss.md`（本地当前时间）。',
  '2. 内容按「IM 专用显示」排版，面向手机 IM 窄屏阅读：',
  '   - 用最简 Markdown：`## ` 小节标题、`- ` 列表、`**加粗**`；短行、短段落，每行一个要点。',
  '   - 禁止：Markdown 表格、代码围栏（```）、HTML、mermaid、dsh-ui 组件、超过 2 层的嵌套列表——这些在 IM 里无法正常渲染。',
  '   - 路径、命令、提交 sha 一律用行内反引号包住；git 提交逐条一行：`sha 标题`。',
  '   - 结构固定：`## 结果`（一句话结论）→ `## 变更`（逐条列表）→ `## 验证`（做了哪些核对/测试）→ `## 下一步`（需要用户做的事，没有就写「无」）。',
  '   - 全文控制在 60 行以内；超长细节留在会话正文里，文件只放结论与关键路径。',
  '3. 调用 `dsh_im_return_file`，参数 `{"path": "<该文件绝对路径>"}` 完成登记。',
  '4. 登记成功只代表入队：渠道会在本回合结束（会话完成）时才真正上传发送到 IM——不是调用工具那一刻发送。正文里只能说「已准备/已排队，会话结束后送达」，绝不能说「已发送/已收到」；投递失败由渠道单独报告，登记失败不要连续重试超过一次，直接在正文说明。',
  '',
  '## 与正文总结的关系',
  '- 对话正文按当前渠道常规方式继续输出完整总结，两者不互斥：正文给当前对话看，IM 文件版是一份完整、可留存、转发友好的总结说明。',
].join('\n');

export const COMPLETION_SUMMARY_SKILL = Object.freeze({
  name: COMPLETION_SUMMARY_SKILL_NAME,
  description: '会话完成写总结时，把一份 IM 专用显示的总结说明写成文件并调用 dsh_im_return_file 登记，随本回合结束自动投递到当前 IM 会话；仅在 dsh-im 渠道会话适用。',
  whenToUse: '当前会话由 dsh-im 机器人接入（能调用 dsh_im_return_file，或上下文出现过 <dsh_im_reply_to>、<dsh_im_context>、<dsh_im_source> 注入标记）且本轮处于任务完成/收尾写总结时使用；纯 Web/Desktop/CLI 会话不适用，普通文件交付也不适用。',
  // dsh-skill validateDefinition 强制 source 为字符串；'runtime' 是官方 SkillSource 枚举值，
  // 也是 runtime provider 注入技能的固定来源标记。
  source: 'runtime',
  // userInvocable=false：宿主 skills/list（Web 技能菜单）与用户点名注入都按它过滤，
  // 界面不显示，仅模型目录与 skill 工具可用。
  invocation: Object.freeze({ modelInvocable: true, userInvocable: false }),
  content: SKILL_CONTENT,
});

// ---- 文件系统技能交付（用户技能根）----
// dsh-skill-filesystem 的 frontmatter 契约（逐字节对齐，键名写错整份技能被
// 「ignored: frontmatter requires name and description」跳过）：
//   name           必填，匹配 /^[a-z0-9]+(?:-[a-z0-9]+)*$/
//   description    必填，非空字符串
//   whenToUse      可选字符串
//   user-invocable 布尔；false = 界面隐藏、仅模型可见（与 runtime 定义同语义）
// 旧键（disableModelInvocation / modelInvocable / userInvocable）会让 provider
// 直接抛错拒收，所以只能写连字符小写形式。

/**
 * 把标量编码成 YAML 双引号字符串。
 *
 * JSON 的双引号转义是 YAML 双引号标量的合法子集（\" \\ \n \t \uXXXX 含义一致），
 * 所以 JSON.stringify 既能把中文原样保留，又能安全处理冒号、括号、引号、换行
 * 等会破坏裸标量的字符——description/whenToUse 都是带中文标点与 <标记> 的长句，
 * 裸写必然踩 YAML 坑。
 */
function yamlQuoted(value) {
  return JSON.stringify(value);
}

/**
 * 生成技能文件全文（frontmatter + 正文）。
 *
 * 单一事实来源：frontmatter 三个字段与正文全部取自 COMPLETION_SUMMARY_SKILL，
 * 文件版与 runtime 版永远同源，不会漂移。
 */
export function completionSummarySkillFileContent() {
  return [
    '---',
    `name: ${COMPLETION_SUMMARY_SKILL.name}`,
    `description: ${yamlQuoted(COMPLETION_SUMMARY_SKILL.description)}`,
    `whenToUse: ${yamlQuoted(COMPLETION_SUMMARY_SKILL.whenToUse)}`,
    'user-invocable: false',
    '---',
    '',
    COMPLETION_SUMMARY_SKILL.content,
    '',
  ].join('\n');
}

/** 用户技能根里本技能目录包的绝对路径：`<dshHome>/skills/<name>/SKILL.md`。 */
export function completionSummarySkillFilePath(dshHome) {
  return join(dshHome, 'skills', COMPLETION_SUMMARY_SKILL_NAME, COMPLETION_SUMMARY_SKILL_FILE_NAME);
}

/**
 * 确保用户技能根里的技能文件存在且内容最新（幂等、原子）。
 *
 * - 内容完全一致 → `{ ok:true, action:'unchanged' }`，不写盘（watcher 不触发）。
 * - 否则 mkdir -p 后写临时文件再 rename（同目录，原子替换，watcher 不会看到半截文件）。
 * - 任何异常都只降级：落 warn 日志并返回 `{ ok:false, action:'failed', error }`，
 *   绝不打断插件激活——技能文件只是交付通道，失手还有 runtime 注册兜底。
 *
 * @param options.dshHome - DSH 主目录（技能根取其下的 skills/）；缺失即判失败。
 * @param options.logger - 日志器；缺省落 console。
 */
export function ensureCompletionSummarySkillFile({ dshHome, logger } = {}) {
  const log = logger ?? console;
  if (typeof dshHome !== 'string' || dshHome.length === 0) {
    // 没有 dshHome 就没有可写的技能根：属配置缺失，必须留痕而不是猜路径。
    log.warn?.('[dsh-im] completion summary skill file skipped: dshHome unavailable');
    return { ok: false, action: 'failed', error: 'dshHome unavailable' };
  }
  const target = completionSummarySkillFilePath(dshHome);
  const content = completionSummarySkillFileContent();
  try {
    let existing = null;
    try {
      existing = readFileSync(target, 'utf8');
    } catch (error) {
      // 「文件还不存在」是首次部署的正常路径；其余读错（权限、目录占位）必须
      // 向上抛给外层 catch 记日志，不能当成「需要写」继续往下走。
      if (error?.code !== 'ENOENT') throw error;
      existing = null;
    }
    if (existing === content) {
      log.info?.(`[dsh-im] completion summary skill file unchanged at ${target}`);
      return { ok: true, action: 'unchanged' };
    }
    mkdirSync(dirname(target), { recursive: true });
    const tempPath = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tempPath, content, 'utf8');
      renameSync(tempPath, target);
    } catch (writeError) {
      // 写/改名失败要清掉可能残留的临时文件，避免技能根里堆垃圾；清理本身
      // 失败也要留痕（不吞），然后抛出原始错误由外层统一记日志。
      try {
        rmSync(tempPath, { force: true });
      } catch (cleanupError) {
        log.warn?.(`[dsh-im] failed to remove temp skill file ${tempPath}: ${String(cleanupError?.message ?? cleanupError)}`);
      }
      throw writeError;
    }
    log.info?.(`[dsh-im] completion summary skill file written to ${target}`);
    return { ok: true, action: 'written' };
  } catch (error) {
    const message = String(error?.message ?? error);
    log.warn?.(`[dsh-im] completion summary skill file failed at ${target}: ${message}`, error);
    return { ok: false, action: 'failed', error: message };
  }
}

/**
 * 把若干字段合并进面包屑 JSON（读现有 → 合并 → 写回），用于「技能文件交付结果」
 * 这类与注册尝试正交的观测字段：它们由另一处代码写入，不能被注册记录的覆盖写
 * 冲掉（反之亦然——注册也走下面的 merge 写，见 createBreadcrumbWriter）。
 *
 * 读盘失败（文件不存在 / 内容损坏）时以最小对象覆盖写，只保住本次 patch。
 * 写失败只降级记 warn：面包屑是纯观测通道，不能影响激活流程。
 */
export function recordBreadcrumbFields(breadcrumbPath, patch, { logger } = {}) {
  const log = logger ?? console;
  if (typeof breadcrumbPath !== 'string' || breadcrumbPath.length === 0) return;
  try {
    let base = {};
    try {
      const parsed = JSON.parse(readFileSync(breadcrumbPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
    } catch (error) {
      // 首次写（ENOENT）或盘上内容坏了：以空对象起，只写最小对象。
      base = {};
      log.info?.(`[dsh-im] breadcrumb ${breadcrumbPath} merged from empty base: ${String(error?.message ?? error)}`);
    }
    const record = { at: new Date().toISOString(), ...base, ...patch };
    mkdirSync(dirname(breadcrumbPath), { recursive: true });
    writeFileSync(breadcrumbPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  } catch (error) {
    log.warn?.(`[dsh-im] breadcrumb ${breadcrumbPath} write failed: ${String(error?.message ?? error)}`, error);
  }
}

// ---- 注册面包屑（纯观测通道）----
// 进程 stdout 是容器管道、不可读，注册成败必须落成文件才能事后排查。每次注册
// 尝试都把下面这个单对象 JSON 覆盖写到 breadcrumbPath：
//   { at, phase, ok, registered, error, usedRoot, listContainsSelf, listNames }
// phase 区分注册路径：'apply-direct'（apply 顶层直连）、'inject-deferred'
// （inject 回调兜底）、'timer-retry'（定时兜底重试）。注册成功后异步补查
// skills.list()，把 listContainsSelf 与 listNames（前 30 个技能名）回写进同一
// 文件（保留其余字段，仅更新 at 与这两个观测字段）。usedRoot 标记本次注册用的
// 注册表是否取自根上下文（由调用方经 rootScope 解析并传入）。
// 5.8.33 起同一文件还带 skillFile 字段（written/unchanged/failed，用户技能根文件
// 交付的结果，由 recordBreadcrumbFields 合并写入）；两处写都做「读盘合并」，
// 谁也不会冲掉谁的字段。
// 面包屑的任何读写失败一律静默降级（本任务明确要求）：它是纯观测通道，绝不
// 允许影响技能注册本身；也不落日志——stdout 本就不可读，这正是本文件存在的
// 原因。breadcrumbPath 未传时全部为空操作，既有调用方零影响。

/**
 * 判定 skills.list() 的返回里是否包含本技能名。
 * 宿主 dsh-skill 的 list() 返回排序后的技能摘要数组（元素含 name）；这里额外
 * 兼容 { skills: [...] } 包裹形状。形状无法识别时返回 null（未知，而非误报）。
 */
function listContainsSelfIn(entries) {
  const list = Array.isArray(entries)
    ? entries
    : (Array.isArray(entries?.skills) ? entries.skills : null);
  if (!Array.isArray(list)) return null;
  return list.some((entry) => (
    entry?.name === COMPLETION_SUMMARY_SKILL_NAME
    || entry?.id === COMPLETION_SUMMARY_SKILL_NAME
  ));
}

/**
 * 取 skills.list() 返回里的技能名清单（前 30 个）。
 *
 * 5.8.31 的排查结论只剩两种可能：注册进了非全局层，或我们 list() 的那个实例
 * 不是全局视图。要判定就必须知道「这个实例到底看得见哪些技能」，所以把目录
 * 名清单一起落盘：若是作用域层问题，listNames 里会缺全局层技能；若是实例视图
 * 问题，listNames 会是一份明显不是全局目录的短清单。
 * 形状无法识别（不是数组、也没有 { skills: [...] }）时返回 null（未知，而非空清单）。
 */
function listSkillNamesIn(entries) {
  const list = Array.isArray(entries)
    ? entries
    : (Array.isArray(entries?.skills) ? entries.skills : null);
  if (!Array.isArray(list)) return null;
  const names = [];
  for (const entry of list) {
    const entryName = entry?.name ?? entry?.id;
    if (typeof entryName === 'string' && entryName.length > 0) names.push(entryName);
    if (names.length >= 30) break;
  }
  return names;
}

/**
 * 创建面包屑写入器：write 覆盖写整条记录（保留盘上不属于本次 record 的额外
 * 字段）；update 在保留原字段的前提下只更新给定键（合并基准优先用本进程刚写
 * 过的内存副本，其次读盘上现有内容）。
 */
function createBreadcrumbWriter(breadcrumbPath) {
  if (typeof breadcrumbPath !== 'string' || breadcrumbPath.length === 0) {
    return { write: () => {}, update: () => {} };
  }
  let last = null;
  const write = (record) => {
    // 写失败静默降级：面包屑是纯观测通道，不能影响技能注册（任务明确要求），
    // 且 stdout 不可读所以也不落日志。
    try {
      mkdirSync(dirname(breadcrumbPath), { recursive: true });
      // 同一个文件同时承载「注册尝试记录」与「技能文件交付结果」（skillFile 由
      // recordBreadcrumbFields 合并写入）。整条覆盖会把对方的字段冲掉，所以先
      // 读盘合并：本次 record 的键永远胜出，盘上多出来的观测字段保留。
      let base = {};
      try {
        const parsed = JSON.parse(readFileSync(breadcrumbPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
      } catch {
        base = {}; // 首写 / 盘上内容损坏：以本次 record 为准
      }
      const merged = { ...base, ...record };
      writeFileSync(breadcrumbPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      last = merged;
    } catch { /* 观测通道失败静默降级，见上 */ }
  };
  const update = (patch) => {
    let base = last;
    if (!base || typeof base !== 'object' || Array.isArray(base)) {
      try {
        base = JSON.parse(readFileSync(breadcrumbPath, 'utf8'));
      } catch {
        base = {}; // 盘上读不到（首写也失败过）就从空对象起，只保住本次 patch
      }
    }
    if (!base || typeof base !== 'object' || Array.isArray(base)) base = {};
    write({ ...base, ...patch });
  };
  return { write, update };
}

/**
 * Register the completion-summary skill into the host SkillRegistry.
 *
 * 注册返回的 disposer 不随本插件 ctx 自动失效（registry 借自宿主的 skills
 * 服务层），调用方须把返回的 dispose 挂回自己的 effect 清理链，卸载时显式
 * 调用——与 dsh-resume-on-restart 的挂法一致。同名 runtime 技能已被注册时
 * 宿主按 first-wins 只告警并返回空 disposer，这里把该类结果降级为日志。
 *
 * @param ctx - the plugin context carrying `reflect`（宿主服务反射层）。
 * @param options.logger - 日志器；缺省落到 console。
 * @param options.breadcrumbPath - 可选注册面包屑 JSON 文件路径（观测）：每次
 *   尝试覆盖写一条 `{ at, phase, ok, registered, error, usedRoot, listContainsSelf,
 *   listNames }`，注册成功后异步回查 skills.list() 补写 listContainsSelf 与
 *   listNames（前 30 个技能名）；读写失败静默降级，绝不影响注册。
 * @param options.phase - 可选面包屑 phase 标记：'apply-direct'（apply 顶层
 *   直连，默认）、'inject-deferred'（inject 回调兜底）、'timer-retry'（定时重试）。
 * @param options.registry - 可选 skills 服务对象（由调用方选定，例如优先取
 *   根上下文的注册表，见 index.mjs 的 rootScope 解析）；不传则沿用 ctx.reflect.get('skills')。
 * @param options.usedRoot - 面包屑字段：registry 是否取自根上下文的注册表。
 *   由调用方判定并传入（root 与 ctx 相同时调用方记 false）；缺省 false。
 * @returns `{ ok, registered, dispose, usedRoot }`：dispose 为清理函数（服务缺失或注册
 *   失败时为 null），调用方在卸载时执行一次即可。
 */
export function installCompletionSummarySkill(ctx, {
  logger,
  breadcrumbPath,
  phase = 'apply-direct',
  registry,
  usedRoot = false,
} = {}) {
  const log = logger ?? console;
  const breadcrumb = createBreadcrumbWriter(breadcrumbPath);
  // 注册表来源：调用方显式传 registry 时用它（调用方可能取的是根上下文的
  // 注册表，见 index.mjs 的 rootScope 解析与 usedRoot 判定），否则退回 ctx
  // 自己的反射层。
  const skills = registry ?? ctx?.reflect?.get?.('skills');
  const registryFromRoot = usedRoot === true;
  if (typeof skills?.register !== 'function') {
    breadcrumb.write({
      at: new Date().toISOString(),
      phase,
      ok: false,
      registered: false,
      error: 'skills service unavailable',
      usedRoot: registryFromRoot,
      listContainsSelf: null,
      listNames: null,
    });
    log.warn?.(`[dsh-im] skills service unavailable at activate, skip skill "${COMPLETION_SUMMARY_SKILL_NAME}" registration`);
    return { ok: false, registered: false, dispose: null, usedRoot: registryFromRoot };
  }
  let disposer = null;
  try {
    disposer = skills.register(COMPLETION_SUMMARY_SKILL);
  } catch (error) {
    // dsh-skill 对同一层里的同名 runtime 技能按 first-wins 处理：宿主自己只
    // 告警不抛错；这里把任何 register 抛错（含 already-registered 类）降级为
    // warn 日志，避免技能注册失败打断渠道激活。失败原因必须留在日志里。
    breadcrumb.write({
      at: new Date().toISOString(),
      phase,
      ok: false,
      registered: false,
      error: String(error?.message ?? error),
      usedRoot: registryFromRoot,
      listContainsSelf: null,
      listNames: null,
    });
    log.warn?.(`[dsh-im] skill "${COMPLETION_SUMMARY_SKILL_NAME}" register failed:`, error);
    return { ok: false, registered: false, dispose: null, usedRoot: registryFromRoot };
  }
  breadcrumb.write({
    at: new Date().toISOString(),
    phase,
    ok: true,
    registered: true,
    error: null,
    usedRoot: registryFromRoot,
    listContainsSelf: null,
    listNames: null,
  });
  log.info?.('[dsh-im] skill "im-completion-summary" registered (model-only)');
  if (typeof skills.list === 'function') {
    // 注册成功后异步回查技能目录（list 是 async）：确认 runtime provider 注册
    // 真的进入了宿主目录（listContainsSelf），并把该实例看得见的目录名清单
    // （listNames）一并落盘——「已注册但不可见」时靠这两个字段判定是作用域层
    // 问题还是 list() 实例视图问题。刻意不 await（不能阻塞本函数返回注册结果）；
    // 回查失败按任务要求静默吞掉（本文件是纯观测通道），面包屑保持
    // listContainsSelf/listNames = null。
    Promise.resolve()
      .then(() => skills.list())
      .then((entries) => {
        breadcrumb.update({
          at: new Date().toISOString(),
          listContainsSelf: listContainsSelfIn(entries),
          listNames: listSkillNamesIn(entries),
        });
      })
      .catch(() => { /* 观测回查失败保持 null，不改盘不改状态 */ });
  }
  return {
    ok: true,
    registered: true,
    usedRoot: registryFromRoot,
    dispose: () => {
      // 卸载期清理失败只降级：registry 可能在宿主先一步卸载时已经清空同名条目。
      try { disposer?.(); } catch { /* teardown-only, already removed */ }
    },
  };
}
