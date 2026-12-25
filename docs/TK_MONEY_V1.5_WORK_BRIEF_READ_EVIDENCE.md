# 成员工作简报（第二包：管家与复盘读取）证据文档

规格：`docs/TK_MONEY_V1.5_WORK_BRIEF_READ_SPEC_V0.1.md`。分支 `feat/v1.5-work-brief-read`，基线 `994493f`（工作简报第一包复核头 `5b2afe3` + 本包规格提交）。本文所有路径相对仓库根。

## 1. 基线与提交

- 基线提交：`994493f`。本包不升 schema（基线上 `SCHEMA_VERSION` 为 59，未动）。
- 本包提交（顺序）：
  1. `37851c4` feat(v1.5): surface work brief summaries in manager project state and add get_task_briefs read tool
  2. `66fef5b` feat(v1.5): attach latest member work briefs to manager event wake rendering
  3. `adc4804` feat(v1.5): add deterministic work briefs section to retrospectives and render it after workflow
  4. `0c8ad86` test(v1.5): add work brief read cases for wake rendering, project state, briefs tool and retro
  5. （本文件的结果回填提交）

改动规模：16 个文件，+1491 / −21 行（不含 `node_modules`，含两个新测试文件 890 + 80 行）。未 push、未合并。

## 2. 规格 §2 各条落点

| 规格条目 | 落点 |
|---|---|
| §2.1 唤醒渲染 | `src/utility/bot/manager-events.ts`：`renderManagerEventBatch` 的 `options` 加可选 `store`；`collectWakeTaskBriefs`（私有）归集一批事件涉及的任务——payload 里有 `taskId` 的取它，否则看 `ref` 是不是当前项目里真实存在的任务 id；不属于当前项目的不附；每个任务取最新一条简报（`listBriefRowsForTask(store, taskId, 1)`），没有简报或 `brief_json` 损坏的不附、也不占 5 个名额；最多附 5 个，超出的只列任务 id 并写明可用 `get_task_briefs` 查看；简报段插在事件行之后、priorActions 之前；`renderWorkBriefCompact`（导出的纯函数，只给这一处用）渲染单条紧凑版。唯一的业务调用点（`holdManagerEventLeases` 回调内）改为传 `{ priorActions, store }`。没有任何事件对得上带简报的任务时不追加任何行 |
| §2.1 「第 n 轮」 | 回合表没有轮次列：最新一条的 n = `countBriefRowsForTask`（任务名下 `brief_json IS NOT NULL` 的行数，从旧到新数到这一条为止） |
| §2.1 紧凑版 600 字 | `renderWorkBriefCompact` 整块超过 600 字从末尾截断并追加「（已截断）」；自述里没有内容的项不写；没有自述写「这一轮成员没有留下自述」；`建议下一步` 只作信息呈现 |
| §2.1 末条：问题类型标签挪 shared | `src/shared/work-brief.ts` 新增 `WORK_BRIEF_ISSUE_TYPE_LABELS`（内容与任务卡原表逐字一致）；`src/renderer/src/components/chat/WorkBriefCard.tsx` 只改 import（`WORK_BRIEF_ISSUE_TYPE_LABELS as ISSUE_TYPE_LABELS`），渲染逐字不变（第一包卡片用例通过）。另新增 `WORK_BRIEF_OUTCOME_LABELS`（完成/失败/已取消/结果不确定），供唤醒渲染、任务行与接手提示词同一措辞；任务卡自己的 `OUTCOME_LABELS` 未动 |
| §2.2 `ManagementTaskSummary` 两个字段 | `src/utility/bot/management-context.ts`：加 `assigneeMemberId`（`task.assigneeMemberId ?? null`）与 `latestBrief: WorkBriefSummary \| null`；`WorkBriefSummary` 按规格字段表定义（自述每项 120 字截断、问题最多 3 条、无 `nextStep`、`hasOpenIssues`、`briefCount`）；`summarizeWorkBrief`（导出）做截断与汇总；`latestBriefSummaries` 两条 SQL（分组计数 + 按 `finished_at DESC, created_at DESC, id DESC` 取每任务最新一条，与 `listBriefRowsForTask` 同口径）批量取数，损坏的 `brief_json` 按没有简报处理 |
| §2.2 文本渲染 | `renderManagementContextAsText` 的任务行：`extra` 里条件加 `执行人 {memberId}`（放最前）与 `renderTaskBriefInline(latestBrief)`（放最后，形如「最新简报（第 N 轮 · 完成）：事实：…｜成员自述：做成了什么：…；没做完：…；问题[标签]：…；需要决定：…」）；没有执行人/简报时对应段不出现，任务行与改动前逐字一致（B4 断言） |
| §2.3 新工具 `get_task_briefs` | `src/utility/bot/management-tools.ts`：`GET_TASK_BRIEFS_SCHEMA`（`taskId` 1–256 字，`limit` 缺省 10、1–50，越界 `MANAGEMENT_TOOL_INVALID_INPUT`）；`GET_TASK_BRIEFS_TOOL`（risk `read`，description 写明规划/返工/处理阻塞前先看简报历史、同类问题反复出现先查计划/输入/分工）；出参 `{ taskId, title, status, total, briefs }`，briefs 从新到旧、每条完整 `WorkBrief`；任务不存在或不属于当前项目返回既有 `MANAGEMENT_TASK_NOT_FOUND`，文案「任务不存在或不属于当前项目: …」 |
| §2.3 六处登记 | ① `MANAGER_READ_TOOL_IDS`（`src/shared/manager-contracts.ts`）加 `get_task_briefs`；② `MANAGEMENT_TOOL_IDS`（`management-tools.ts`）加；③ `GET_TASK_BRIEFS_TOOL` 定义 + `MANAGEMENT_TOOLS` 清单（`MANAGEMENT_TOOL_MAP` 由清单派生）加；④ `manager-runtime.ts` 三处写死清单——回合输出 JSON Schema 的 `tool` 枚举、`OUTPUT_CONTRACT` 的「tool 只能是 …」句、`READ_TOOL_GUIDE` 的入参行（含简报/成员自述/反复指引）；⑤ `manager-read-tools.ts` 核到无写死的工具清单（走 `MANAGER_READ_TOOL_IDS` + 注册表），登记 ① 后自动放行，无需改动；⑥ 提示词顶部「可用只读工具」来自 `listManagementTools()`，登记 ③ 后自动出现 |
| §2.3 预取不变 | `buildManagerPrompt` 的预取仍只有 `get_project_state`、`query_metrics`、`search_resources`（C6 断言 `toolReceipts` 恰为这三个） |
| §2.4 复盘 | `src/shared/contracts.ts`：`RetroReport` 加可选 `workBriefs?: RetroSection`；`src/utility/okr/retro.ts`：`collectRetroBriefs`（复用 `tasksInCycle` 同一周期口径；行序复用 `listBriefRowsForTask` 从新到旧再反转，轮次按任务内下标计；`LIMIT -1` 取全量）与 `buildWorkBriefsSection`（六行口径见 D1–D6 用例）；`buildRetrospective` 组装 `workBriefs`。不调模型，不自动写经验 |
| §2.4 界面 | `src/renderer/src/components/okr/RetroList.tsx`：`RetroSectionBox` 在「工作流设计」之后条件渲染 `retro.report.workBriefs`（字段存在才渲染） |
| §2.5 管家提示词 | 指引写进 `READ_TOOL_GUIDE` 的 `get_task_briefs` 行（E4 钉关键词：简报、成员自述、反复），意思与规格一致 |
| §2.6 不变量 | 事实/自述标注：唤醒段头写「『事实』由宿主生成；『成员自述』是成员的说法，未经核实」、任务行自述段带「成员自述：」前缀、复盘行写「出自成员自述」；三个入口只读（A7/C4/E3 断言库快照逐字节不变）；叫醒节点与事件类型清单不变（E1，`enqueueManagerEvent` 九种类型全收、未知类型仍拒）；受保护操作判定不读简报（E2）；第一包采集不动（E3）；预取有上限（B1/B5）；旧数据兼容（`parseWorkBrief` 损坏按没有简报，B2/旧报告渲染 D7） |
| §5 文档处置 | 第一包规格 §7 加一行「已由 `docs/TK_MONEY_V1.5_WORK_BRIEF_READ_SPEC_V0.1.md`（第二包）实现，以该规格为准」；`docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_SPEC_V0.1.md` 未动 |

## 3. §3 用例逐条

新文件 `src/utility/__tests__/v1.5-work-brief-read.test.ts`（29 条）与 `src/renderer/src/components/okr/RetroList.test.ts`（3 条）。夹具用 `createMemberWorkTurn` + `finishMemberWorkTurn` 直接收口落简报（不跑执行器），事件用 `enqueueManagerEvent` 真实入队。每条断言实际副作用。

| 用例 | 断言要点 | 结果 |
|---|---|---|
| A1 | 两个任务各一条简报 + 两条事件：两段都在，段头标注、轮次/结果/时间、自述五项、问题类型标签（`[缺输入]`/`[阻塞]`）与库里简报一致 | 通过 |
| A2 | 同一任务 3 条事件（payload 重复 + ref 重复）：简报段只出现一次 | 通过 |
| A3 | 事件对不上有简报的任务（metric 事件 + 指向不存在任务的事件）：传 store 与不传渲染逐字一致 | 通过 |
| A4 | 6 个有简报的任务：只附前 5 个（标题+自述在内），第 6 个只列 id + 「可以用只读工具 get_task_briefs 按任务查看」，其标题与自述不出现 | 通过 |
| A5 | 满 480+300 字的自述：紧凑版整块截到 600 字 + 「（已截断）」（总长 605），批渲染带标记 | 通过 |
| A6 | priorActions 记录照常渲染；简报段并存；不传 store 时不含简报段 | 通过 |
| A7 | 渲染前后 `manager_events` / `member_work_turns` / `tasks` 快照逐字节一致 | 通过 |
| B1 | 摘要带执行人与最新简报；`done/remaining/needsDecision` 截到 120 字、问题 5 留 3 且各截 120、无 `nextStep` 键、`hasOpenIssues`、`briefCount` | 通过 |
| B2 | 没有简报 `latestBrief` null；未指派 `assigneeMemberId` null | 通过 |
| B3 | 只有「需要决定」→ true；只有问题 → true；都为空 → false | 通过 |
| B4 | 任务行含执行人、「最新简报（第 1 轮 · 完成）」、「成员自述：」、没做完/问题[缺输入]/需要决定；无简报无执行人的任务行与旧格式逐字相等（测试里按旧格式拼出期望串） | 通过 |
| B5 | 30 个各带一条满额简报的任务：任务清单部分字符数实测（见 §4），增量受摘要上限约束（测试断言增量 ≤ 30×1400） | 通过 |
| C1 | 12 条里取 2 条：`total=2`、从新到旧、`briefs[0]` 与库里的 `parseWorkBrief` 全等（事实段、自述、管家附言） | 通过 |
| C2 | 缺省 10（12 条取 10、最新在前）、`limit:3` 生效；`0 / -1 / 51 / 1.5` 全部 `MANAGEMENT_TOOL_INVALID_INPUT` | 通过 |
| C3 | 任务不存在与跨项目任务：均 `MANAGEMENT_TASK_NOT_FOUND`、文案「任务不存在或不属于当前项目」、不出数据 | 通过 |
| C4 | `executeManagementTool` + `executeManagerReadCall` 各跑一次，库快照不变 | 通过 |
| C5 | 遍历 `MANAGER_READ_TOOL_IDS`（现 5 项）：注册表 `risk=read`、提示词含 id、JSON Schema `tool` 枚举含 id、输出约定句含 id、`READ_TOOL_GUIDE` 有 `- <id>:` 行；`get_task_briefs` 经 `executeManagerReadCall` 白名单放行 | 通过 |
| C6 | `toolReceipts` 恰为 `get_project_state / query_metrics / search_resources` 三个 | 通过 |
| D1 | 4 条简报（完成 2 / 失败 1 / 已取消 1、无自述 1、问题 阻塞 1 + 缺输入 1）：行 1/2/5 计数与内容一致 | 通过 |
| D2 | 同任务同类型 2 次被列出（`- 「标题」：阻塞出现 2 次`），只 1 次的不列 | 通过 |
| D3 | 最新一条干净的任务不列；最新一条有「需要决定」的列出其内容；早期问题不出现 | 通过 |
| D4 | 周期外任务（`created_at` 改到 11 月）的简报不计入：计数、问题计数、标题与问题文本均不出现 | 通过 |
| D5 | 周期内无简报：`lines` 恰为 `['本周期没有工作简报。']` | 通过 |
| D6 | 行含「成员报告的问题（出自成员自述）」；无「宿主报告的问题」混写 | 通过 |
| D7 | `RetroList.test.ts` 三条：旧报告无 `workBriefs` 照常渲染且不出该节；有字段时在「工作流设计」之后、「目标设定」之前渲染；自述统计行随章节渲染 | 通过 |
| E1 | 九种既有事件类型逐一入队成功、未知类型仍被拒（事件类型清单与改动前一致） | 通过 |
| E2 | `taskType=publish` 任务带「建议下一步：直接发布」的简报：`review_delivery` accept 回执 `rejected`、原因含「受保护操作/对外发布」，任务状态未变 | 通过 |
| E3 | 四个读取入口各跑一遍后，回合上的 `brief_json` 原样 | 通过 |
| E4 | `buildManagerPrompt` 输出含「成员每干完一轮会留下一条工作简报」「『事实』由宿主生成，『成员自述』是成员的说法」「同一个任务反复出现同类问题时」 | 通过 |
| E5 | 事件对得上任务但无简报：传 store 与不传渲染逐字一致 | 通过 |

## 4. 既有测试与文档的处置（逐条）

改动的既有用例（共 2 个文件 2 处）：

1. `src/utility/__tests__/bot-manager-read-tools.test.ts`：用例标题「四个只读工具都走既有工具注册表并返回结构化结果」→「五个只读工具…」（规格 §5 明确要求；断言机制不变，遍历 `MANAGER_READ_TOOL_IDS` 数量自动变 5）。
2. `src/utility/__tests__/v1.5-work-brief.test.ts` F4「没有修改或删除简报的入口」：末段循环原本断言所有工具 id 不含 `brief`，与只读工具 `get_task_briefs` 的命名必然冲突（其 id 里的 briefs 指读取）。按原意收窄：显式跳过 `get_task_briefs`（只读查询，不构成修改/删除入口），其余工具 id 仍不得含 `brief`。加了注释说明原因。

其余按「形状随宿主读出形状变化」核对后无需改动（均实测通过）：`bot-management-context.test.ts`（任务摘要用 `toMatchObject`/标题断言，不锁新增字段）、`bot-manager-events.test.ts` 与 `manager-event-recovery.test.ts`（唤醒渲染直接调用纯函数不传 store，无简报时逐字不变）、`bot-manager-runtime.test.ts`（`toolReceipts.length === 3` 仍成立）、`structured-repair.test.ts`（JSON Schema 枚举与 zod 枚举同源自 `MANAGER_READ_TOOL_IDS`，两边一起加后仍一致）、`bot-management-tools.test.ts`（穷举的是写死的非法参数清单，不含新工具；`review_delivery` 对不存在任务的行为不变）、`okr.test.ts`（按字段访问报告，不做整份全等比较）。规格 §5 提到的「按 toolId 逐个喂空入参的穷举」读代码核对为写死的 `cases` 数组（约 487 行起），不自动枚举新工具，故无期望可补；新工具的空入参/越界由 C2/C3 覆盖。

文档处置：第一包规格 §7 加一行实现说明（见 §2 末行）。

## 5. 验证命令与结果

环境：按任务书 export PATH 后在 worktree 根目录运行。以下均为实测。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两份 tsconfig） |
| `pnpm test src/utility/__tests__/v1.5-work-brief-read.test.ts` | 29 passed |
| `pnpm test src/renderer/src/components/okr/RetroList.test.ts src/renderer/src/components/chat/WorkBriefCard.test.ts` | 5 passed（3 + 2） |
| `pnpm test v1.5-work-brief-read v1.5-work-brief bot-manager-events bot-manager-read-tools manager-event-recovery` | 5 files / 82 tests passed |
| `pnpm test bot-manager-runtime bot-management-turn bot-manager-policy bot-management-tools bot-manager-actions` | 5 files / 78 tests passed |
| `pnpm test management-tools manager-read-tools structured-repair okr retro-memory-file` | 8 files / 104 tests passed |
| `pnpm test src/renderer/src` | 78 files / 675 tests passed |
| `pnpm run build` | 通过（main / preload / renderer） |
| `git diff --check` | 干净 |

### B5 字符数实测

同一口径（30 个任务，`任务（共` 行到 `阻塞与待关注` 行之前；改动前 = 无执行人、无简报的旧格式行，改动后 = 带执行人与一条满额简报；满额 = 自述三项各 300 字、问题 5 条各 200+ 字，摘要截到 120/3 条）：

- 改动前：3505–3506 字符（两次运行，成员 id 随机后缀长度略有差异）
- 改动后：27615 字符
- 增量：约 24109–24110 字符，平均每任务约 804 字符

「既有预算之内」的核对：任务清单条数上限不变（`MANAGEMENT_CONTEXT_LIMITS.tasks = 30`）；每任务增量大头是自述三项各 ≤120 字 + 3 条问题各 ≤120 字 + 标签前后缀 ≈ 804 字，与摘要上限推导一致（测试断言增量 ≤ 30×1400 留有余量）。`nextStep` 不进摘要，要看全文走 `get_task_briefs`。

## 6. 变异表 M1–M10

脚本：备份 → 变异（python 精确替换，找不到目标即中止）→ 跑定向用例（应失败）→ 从备份拷回 → md5 与备份一致才继续；每个目标文件变异前先核对工作树 md5 等于 HEAD 版本；备份目录只在脚本退出时清理。全部 12 次运行（M4 三处各一次）结果如下，均用 `pnpm test <本包用例文件> -t <用例名>` 跑：

| 编号 | 变异 | 变异文件 | 抓到它的用例 | 结果 |
|---|---|---|---|---|
| M1 | 唤醒渲染不附简报（`if (options.store)` → `if (false)`） | manager-events.ts | A1 一批事件涉及两个各有简报的任务 | CAUGHT |
| M2 | 唤醒渲染里去掉「成员自述」的标注（自述行前缀改「细节：」） | manager-events.ts | A1（同一用例，断言 `成员自述：做成了什么…`） | CAUGHT |
| M3 | `get_project_state` 不带 `latestBrief`（summarizeTask 恒置 null） | management-context.ts | B1 摘要带执行人与最新简报 | CAUGHT |
| M4a | 漏登记 `READ_TOOL_GUIDE` 行 | manager-runtime.ts | C5 同源登记 | CAUGHT |
| M4b | 漏登记输出约定「tool 只能是 …」清单 | manager-runtime.ts | C5（同一用例，断言约定句含 id） | CAUGHT |
| M4c | 漏登记工具映射（`MANAGEMENT_TOOLS` 清单移除） | management-tools.ts | C5（同一用例，断言 `getManagementTool(id).risk === 'read'`） | CAUGHT |
| M5 | 复盘不统计简报（entries 恒为空） | retro.ts | D1 有简报的周期 | CAUGHT |
| M6 | 复盘把自述的问题写成宿主事实（行首去掉「（出自成员自述）」） | retro.ts | D6 行里写明问题出自成员自述 | CAUGHT |
| M7 | 周期过滤失效（改为全项目任务） | retro.ts | D4 只统计周期内任务 | CAUGHT |
| M8 | `limit` 越界不拒（0–100 放行） | management-tools.ts | C2 limit 缺省与越界 | CAUGHT |
| M9 | 「同类问题」门槛改成 1 | retro.ts | D2 同类问题出现 2 次以上 | CAUGHT |
| M10 | 文本渲染不带简报（只改摘要对象） | management-context.ts | B4 进提示词的是文本 | CAUGHT |

全部 CAUGHT，无存活。变异后工作树经 md5 比对还原，`git status` 干净并复跑本包用例 29 条通过。

## 7. 未验证范围与解读待确认

未验证（只读代码或推断，未实测）：

- 真实模型与真机：管家拿到简报/摘要后是否真的据此调整计划、`get_task_briefs` 是否被按需调用、复盘一节在真机上的可读性——需要打包后按规格 §6.6 的真机验收清单做（截图放 `artifacts/`，不入库）。
- 全量 `pnpm test` 未跑（按任务书由集成方统一补跑）；本包跑过的定向范围见 §5。
- 大数据量下的查询开销：`latestBriefSummaries` 对 30 个任务是 2 条带 IN 的 SQL；任务名下简报极多时（数百轮）`briefCount` 与取行仍是全量扫描该任务的行，未做压测。

解读与待确认（规格没说清处，取了保守做法）：

1. **唤醒简报段的插入位置**：规格只说「事件行之后追加一段」，实现插在事件行之后、priorActions 之前；priorActions 在无简报场景逐字不变（A3/E5/A6 覆盖）。如集成方希望放在 priorActions 之后，只需移动一段代码。
2. **「第 n 轮」的口径**：唤醒渲染只附最新一条，故 n = 任务名下简报总数（到最新一条为止从旧到新数）；复盘的轮次按行序反转后的下标计，两者口径一致。
3. **摘要/文本里的事实段**：任务行文本在「成员自述」之外带「事实：停止原因/宿主说明」子段（摘要对象本就含 `stopReason/hostNote`），并用「｜」与自述段隔开；规格 B4 只要求结果/没做完/问题/需要决定，多出的部分用于让宿主事实不混入自述标注。
4. **`uncertain` 的措辞**：shared 的 `WORK_BRIEF_OUTCOME_LABELS.uncertain` 取「结果不确定」（与接手提示词一致）；复盘第 1 行按规格原文写「结果不明」。两处措辞不同是规格自身的差异，未自行统一。
5. **`get_task_briefs` 的 `total`**：取任务名下简报总数（不是返回页大小），返回的 `briefs` 只是前 `limit` 条——出参形状没写 `total` 的语义，取对管家更有信息量的口径。
6. **损坏 `brief_json` 的处理**：`latestBriefSummaries`/`collectWakeTaskBriefs`/`get_task_briefs`/复盘收集里解析失败一律按「没有这条简报」处理（不报错、不冒充），`briefCount`/`total` 按 SQL 计数（含损坏行）；不变量 7 的保守读法。
7. **manager-read-tools.ts（六处登记之⑤）**：读代码核对它没有写死的工具清单（走 `MANAGER_READ_TOOL_IDS` + 注册表），登记 ① 后自动放行，因此该文件无改动。
8. **F4 既有断言的收窄**（见 §4）：规格 §5 未列这一条，但新增工具名必然与「id 不含 brief」冲突；按用例原意（无修改/删除入口）最小改动并留注释，请复核。
