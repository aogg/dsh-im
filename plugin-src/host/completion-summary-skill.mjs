/**
 * 会话完成总结投递技能（runtime、仅模型可见）。
 *
 * 大模型在「会话完成」的收尾回合把一份 IM 专用显示的总结说明写成文件，调用
 * dsh_im_return_file 登记投递；渠道在本回合结束时把文件送到当前 IM 会话。
 * userInvocable=false：不出现在 Web 技能菜单、也不接受用户点名注入，只在模型
 * 技能目录里可见。注册走宿主 SkillRegistry 的 runtime provider（dsh-skill），
 * source 必须是 'runtime'，否则技能正文在 get() 加载时的 validateDefinition
 * 会直接报错。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const COMPLETION_SUMMARY_SKILL_NAME = 'im-completion-summary';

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

// ---- 注册面包屑（纯观测通道）----
// 进程 stdout 是容器管道、不可读，注册成败必须落成文件才能事后排查。每次注册
// 尝试都把下面这个单对象 JSON 覆盖写到 breadcrumbPath：
//   { at, phase, ok, registered, error, usedRoot, listContainsSelf, listNames }
// phase 区分注册路径：'apply-direct'（apply 顶层直连）、'inject-deferred'
// （inject 回调兜底）、'timer-retry'（定时兜底重试）。注册成功后异步补查
// skills.list()，把 listContainsSelf 与 listNames（前 30 个技能名）回写进同一
// 文件（保留其余字段，仅更新 at 与这两个观测字段）。usedRoot 标记本次注册用的
// 注册表是否取自 ctx.root（由调用方判定并传入）。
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
 * 创建面包屑写入器：write 覆盖写整条记录；update 在保留原字段的前提下只更新
 * 给定键（合并基准优先用本进程刚写过的内存副本，其次读盘上现有内容）。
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
      writeFileSync(breadcrumbPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      last = record;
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
 *   ctx.root 的注册表）；不传则沿用 ctx.reflect.get('skills')。
 * @param options.usedRoot - 面包屑字段：registry 是否取自 ctx.root 的注册表。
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
  // 注册表来源：调用方显式传 registry 时用它（调用方可能取的是 ctx.root 的
  // 注册表，见 index.mjs 的 usedRoot 判定），否则退回 ctx 自己的反射层。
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
