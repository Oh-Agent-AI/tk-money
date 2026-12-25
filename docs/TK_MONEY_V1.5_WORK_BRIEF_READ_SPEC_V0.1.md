# 成员工作简报 规格 V0.1（第二包：管家与复盘读取）

状态：规格定稿，待开发。开发基线：第一包（`docs/TK_MONEY_V1.5_WORK_BRIEF_SPEC_V0.1.md`）复核后的分支头。本文取代第一包规格的 §7。本文行号以第一包的头 `5b2afe3` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**决定**（用户，2026-12-26）：管家需要知道每一个任务执行的结果还有问题，这样才能更好地迭代计划。

**第一包已经落地的**：成员每干完一轮，回合记录上有一条结构化简报——事实段由宿主生成，自述段由成员填并标注。

**现状（读代码）**：简报已经落库，但没有任何入口读它。

- 管家被叫醒时，提示词里只有一批事件（事件 id、类型、引用、状态版本和各自的数据）。事件里带的最多是一段宿主代写的 `resultSummary`，「这一轮卡在哪、还剩什么」不在里面。
- 管家的只读工具读不到回合：`get_project_state` 的任务摘要（`src/utility/bot/management-context.ts` 约 198–220 行）没有执行人，也没有简报；四个只读工具都没有按任务查回合的入口。
- 复盘报告（`src/utility/okr/retro.ts`，确定性生成、不调模型）读任务、运行、指标与成本，不读回合。

**本包做三件事**：

1. **管家被叫醒时看到简报**：把一批事件写进提示词的地方，给每个涉及的任务附上它最新的一条简报。
2. **管家能主动查**：`get_project_state` 的任务摘要补执行人和最新简报的摘要；新增一个只读工具 `get_task_briefs`，按任务查简报历史。
3. **复盘读简报**：复盘报告多一节「工作简报」。

**不做的**：不新增叫醒管家的事件（每一轮结束基本都对应一个既有的叫醒节点，缺的是叫醒之后看不到）；不改第一包的采集与任务卡。

## 1. 目标与非目标

目标：

- 管家每次被叫醒，都能看到相关任务最近一轮的结果与问题，不用再去翻。
- 管家在规划、返工、处理阻塞之前，能按任务查到简报历史，看得出同一个问题是不是反复出现。
- 复盘时能看到这一轮工作里成员报告的问题集中在哪、哪些任务到周期结束还没解决。
- 事实与自述的区分在每一处呈现里都不丢。

非目标：

- 不新增事件类型，不改事件入队。
- 不让简报里的内容扩大任何权限。
- 不动第一包的采集、清洗、落库与任务卡。
- 不升 `SCHEMA_VERSION`，不写迁移。
- 不自动把简报里的问题写成复盘经验（经验仍然由你在复盘时确认）。

## 2. 设计

### 2.1 管家被叫醒时看到简报

`renderManagerEventBatch`（`src/utility/bot/manager-events.ts` 约 309–329 行）现在把每条事件渲染成一行 JSON，唯一的调用点在约 599 行（那里有 `store`）。

- 入参增加可选的 `store`。传了的时候，对这一批事件做一次归集：事件数据里有 `taskId` 的取它，没有的看 `ref` 是不是一个存在的任务 id（任务类事件的 `ref` 就是任务 id，调用点已经这样用它取 `linkedTask`）。任务必须属于当前项目，不属于的不附。每个任务取最新一条简报（没有就不附）。
- `store` 不传时行为与改动前完全一致——两个既有测试文件直接调用这个纯函数，不传 `store`。
- 事件行之后追加一段：

```
【任务最近的工作简报】（「事实」由宿主生成；「成员自述」是成员的说法，未经核实）
- 任务 {taskId}「{标题}」第 {n} 轮 · {结果} · {时间}
  事实：{停止原因、宿主说明、耗时——有才写}
  成员自述：做成了什么：…；没做完：…；问题：[阻塞] …；需要决定：…；建议下一步：…
  管家附言：…
```

- 一批里最多附 5 个任务（按事件出现的顺序）。超出的只列任务 id，并写明可以用 `get_task_briefs` 查看。
- 每条简报的紧凑版最多 600 字，超出截断末尾并标「（已截断）」。自述里没有内容的项不写。
- 没有任何事件对得上带简报的任务时，渲染结果与改动前逐字一致。
- 紧凑版的渲染做成一个纯函数（`renderWorkBriefCompact`），只这一处用。
- 事实段里的停止原因与宿主说明各截到 120 字（超出带省略号）：这两项在事实段没有上限（取自任务的阻塞 / 错误文字），整段照搬会把成员自述整个挤出 600 字（复核时实测到，补的）。
- 「第 {n} 轮」：回合表没有轮次列，n 取这个任务名下到这一条为止（含）的简报条数，从旧到新数。
- 问题类型的中文标签：任务卡 `src/renderer/src/components/chat/WorkBriefCard.tsx` 开头已有一份（阻塞 / 缺输入 / 工具失败 …），`src/utility` 不能 import 渲染层。把标签表挪到 `src/shared/work-brief.ts` 让两边共用，任务卡只改 import、渲染逐字不变（第一包的卡片用例仍通过）；不要复制成两份。

### 2.2 `get_project_state` 的任务摘要

`ManagementTaskSummary`（`src/utility/bot/management-context.ts` 约 198–220 行）加两个字段：

| 字段 | 含义 |
|---|---|
| `assigneeMemberId` | 任务当前的执行人；没有为 null |
| `latestBrief` | 这个任务最新一条简报的摘要；没有简报为 null |

```ts
interface WorkBriefSummary {
  turnId: string
  outcome: WorkBriefOutcome
  finishedAt: string | null
  /** 下面每项最多 120 字，超出截断 */
  done: string | null
  remaining: string | null
  needsDecision: string | null
  stopReason: string | null
  hostNote: string | null
  /** 最多 3 条，每条说明最多 120 字 */
  issues: Array<{ type: WorkBriefIssueType; text: string }>
  /** 问题或「需要决定」不为空 */
  hasOpenIssues: boolean
  /** 这个任务一共有几条简报 */
  briefCount: number
}
```

这份摘要每回合都会被预取进管家的提示词（`src/utility/bot/manager-runtime.ts` 约 328–335 行），所以字段要短：自述的每项截到 120 字、问题最多 3 条、不带 `nextStep`（要看全文用 `get_task_briefs`）。任务清单本身的条数上限不变（默认 30 条）。

**管家实际读到的是文本**：摘要对象由 `summarizeTask`（`management-context.ts` 约 495 行）生成，进提示词的是 `renderManagementContextAsText`（同文件约 964 行起，任务每条一行）渲染出的文本。新增的两个字段必须同时出现在这行文本里，否则等于没加。任务的执行人显示成员 id 即可。

### 2.3 新增只读工具 `get_task_briefs`

- 入参：`{ taskId: string; limit?: number }`。`limit` 缺省 10，最大 50；超出范围被拒。
- 出参：`{ taskId, title, status, total, briefs: WorkBrief[] }`，从新到旧，每条是完整的简报（事实与自述，形状与第一包的 `WorkBrief` 相同）。
- 任务不存在或不属于当前项目：返回既有的 `MANAGEMENT_TASK_NOT_FOUND`（既有任务类工具对这两种情况用同一个错误码，文案「任务不存在或不属于当前项目」），不出数据。
- 只读：调用前后库不变。
- 登记的地方，四个既有只读工具出现在哪它就出现在哪。读代码核到的清单（动手前 grep `read_artifact` 再找全）：
  1. `MANAGER_READ_TOOL_IDS`（`src/shared/manager-contracts.ts` 约 362–367 行）
  2. `MANAGEMENT_TOOL_IDS`（`src/utility/bot/management-tools.ts` 约 25 行）
  3. 工具定义、`MANAGEMENT_TOOLS` 清单与 `MANAGEMENT_TOOL_MAP`（同文件；`READ_ARTIFACT_TOOL` 约 776 行可当模板，含不存在与跨项目两个拒绝分支）
  4. `src/utility/bot/manager-runtime.ts` 里三处写死的清单：回合输出 JSON Schema 的 `tool` 枚举（约 152 行）、`OUTPUT_CONTRACT` 里「tool 只能是 …」那句（约 193 行）、`READ_TOOL_GUIDE` 的逐工具入参说明（约 244–250 行）
  5. `src/utility/bot/manager-read-tools.ts`
  6. 提示词顶部的「可用只读工具」清单来自 `listManagementTools()`，登记后自动出现，不用另改
- 它是按需调用的工具，不进每回合的预取（预取的仍然只有 `get_project_state`、`query_metrics`、`search_resources` 三个）。
- 工具说明（给模型看的，`description` 与 `READ_TOOL_GUIDE` 那一行）写明：规划、返工或处理阻塞之前，先看这个任务的简报历史；同一个任务反复出现同类问题，多半是计划、输入或分工有问题。

### 2.4 复盘

`RetroReport`（`src/shared/contracts.ts` 约 1875 行）加一个**可选**字段 `workBriefs?: RetroSection`（与既有的 `workflow`、`attribution` 同一形状：标题加若干行）。旧的复盘报告没有这个字段，界面照常渲染。

统计范围：周期内创建的任务（与「工作流设计」一节同一批：按任务的 `createdAt` 落在周期起止内，`retro.ts` 的 `tasksInCycle` 与 `retro-analysis.ts` 的 `buildWorkflow` 现在各写了一遍同样的过滤，本节复用同一口径）名下的全部简报。生成是确定性的，不调模型，在 `buildRetrospective` 里与其它节一起组装。简报的「轮次」按回合在任务内的顺序计。行内容：

1. 「本期共 N 条工作简报，涉及 M 个任务；结果：完成 a、失败 b、已取消 c、结果不确定 d。」结果的措辞与唤醒渲染、任务摘要用同一份标签。
2. 「成员报告的问题（出自成员自述）：阻塞 n 次、缺输入 n 次、工具失败 n 次、质量 n 次、范围变化 n 次、其它 n 次。」按问题的条数计。
3. 「同类问题反复出现（达到 2 轮）的任务：」逐个列出任务标题、问题类型与轮数——这是计划需要调整的信号。**按轮次计**：同一轮里同类问题出现多次只算一轮（一轮里报两个阻塞不是「反复」），两轮各报一次才算。
4. 「周期结束时仍有未解决问题的任务：」逐个列出任务标题与「需要决定」的内容。
5. 「没有成员自述的简报 X 条。」
6. 周期内没有简报时只有一行：「本周期没有工作简报。」

界面：复盘详情（`src/renderer/src/components/okr/RetroList.tsx` 约 188–190 行的章节区）在「工作流设计」之后加这一节，字段存在才渲染。

### 2.5 管家提示词

管家提示词（`buildManagerPrompt`，`manager-runtime.ts` 约 314 行）里没有单独的「管理规则」段，它由平台规则、技能、工具清单、上下文、输出约定、动作说明和只读工具说明拼成。指引写进只读工具说明（`READ_TOOL_GUIDE`），意思相同即可：成员每干完一轮会留下工作简报，「事实」由宿主生成，「成员自述」是成员的说法；规划、返工或处理阻塞之前先看简报；同一个任务反复出现同类问题时，先检查计划、输入或分工，不要原样再派一次。

### 2.6 不变量

1. **事实与自述的标注不丢**：任何呈现给管家或写进复盘的内容，都标明哪些是成员的说法。
2. **三个入口都只读**：不写事件、不写回合、不改简报。
3. **叫醒节点不变**：不新增事件类型，不改事件入队；没有任何简报可附时，唤醒的渲染与改动前逐字一致。
4. **简报不扩大权限**：简报里的任何内容（包括「建议下一步」）都不是指令；发布、扣费、预算与目标这些受保护操作的判定不读简报。
5. **第一包的采集不变**：两个执行器的输出契约、清洗与收口不动。
6. **预取不无限膨胀**：每回合预取的任务摘要有字段上限与截断。
7. **旧数据兼容**：迁移前的旧回合没有简报，读到的是「没有」，不报错；旧的复盘报告照常渲染。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-work-brief-read.test.ts`；界面用例放 `src/renderer/src` 对应位置。全部断言实际副作用。

**A. 管家被叫醒时看到简报**

- A1 一批事件涉及两个各有简报的任务 → 渲染文本里有这两段，含「成员自述」字样，内容与库里的简报一致。
- A2 同一个任务有多条事件 → 只附一次。
- A3 事件对不上有简报的任务 → 渲染结果与改动前逐字一致。
- A4 超过 5 个任务 → 只附前 5 个，其余列任务 id 并提示用工具。
- A5 超过 600 字被截断并标明。
- A6 上一次已生效的动作清单（priorActions）照常渲染，不受影响。
- A7 渲染前后库不变（事件状态、回合、简报都不变）。
- A8 事件（`ref` 或数据里的 `taskId`）指向别的项目的任务 → 不附，渲染与不传 `store` 时逐字一致。
- A9 事实段很长（停止原因 700 字）时成员自述仍在：事实段各项截到 120 字并带省略号，总长不超过 600 字。

**B. `get_project_state`**

- B1 任务摘要带执行人与最新简报的摘要；各项截到 120 字、问题最多 3 条、不带「建议下一步」。
- B2 没有简报的任务 `latestBrief` 为 null；没有执行人时为 null。
- B3 `hasOpenIssues`：问题或「需要决定」不为空时为真。
- B4 **进提示词的是文本**：`renderManagementContextAsText` 的任务行里有执行人与最新简报（结果、「没做完」、问题、「需要决定」），并带「成员自述」字样；没有简报的任务那一行与改动前逐字一致。
- B5 预取上下文的大小：实测给出改动前后任务清单部分的字符数（30 个各带一条满额简报的任务），确认在既有的预算之内。

**C. `get_task_briefs`**

- C1 返回指定任务的简报历史，从新到旧，每条是完整的事实与自述。
- C2 `limit` 缺省 10；超过 50 或小于 1 被拒。
- C3 任务不存在或不属于当前项目 → `MANAGEMENT_TASK_NOT_FOUND`，不出数据。
- C4 调用前后库不变。
- C5 同源登记，对 `MANAGER_READ_TOOL_IDS` 的每一项断言：`getManagementTool(id)` 存在且 `risk` 为 `read`；`buildManagerPrompt` 输出的文本里出现这个 id；回合输出的 JSON Schema 的 `tool` 枚举包含它；`OUTPUT_CONTRACT` 里「tool 只能是 …」那句包含它；`READ_TOOL_GUIDE` 里有它的入参说明。新工具只登记了一部分时必有一条失败。
- C6 它不在每回合的预取里（`buildManagerPrompt` 返回的 `toolReceipts` 与改动前一致：仍是三个预取）。

**D. 复盘**

- D1 有简报的周期：各行的计数与内容和数据一致。
- D2 「同类问题反复出现」：同一任务同一类型在 2 轮里各出现一次的被列出，只出现 1 轮的不列；同一轮里出现两次的不算。
- D2b 结果的措辞三处同源：复盘、唤醒紧凑版、任务摘要行对「结果不确定」用的是同一份标签。
- D3 「周期结束时仍有未解决问题」：只列最新一条简报有问题或「需要决定」的任务。
- D4 只统计周期内任务的简报；周期外的任务有简报也不计入。
- D5 周期内没有简报：只有一行「本周期没有工作简报。」
- D6 行里写明问题出自成员自述。
- D7 旧报告没有 `workBriefs` 字段：界面照常渲染；有字段时在「工作流设计」之后渲染这一节（新建 `RetroList` 的界面用例，现在没有这个测试文件）。

**E. 不变量**

- E1 事件类型清单与改动前一致；既有的唤醒与事件用例仍通过。
- E2 简报里写着「建议下一步：直接发布」，发布类的动作仍被拒（受保护操作不变）。
- E3 第一包的用例（采集、清洗、任务卡、接手提示词）仍通过。
- E4 `buildManagerPrompt` 的输出里有读简报的指引（钉关键词：简报、成员自述、反复）。
- E5 A3 的另一面：事件对得上任务、但任务没有简报时，唤醒的渲染同样与改动前逐字一致。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 唤醒渲染不附简报 | A1 |
| M2 | 唤醒渲染里去掉「成员自述」的标注 | A1 |
| M3 | `get_project_state` 不带 `latestBrief` | B1 |
| M4 | 新工具漏登记某一处（`READ_TOOL_GUIDE`、输出约定的清单、或工具映射，至少各试一处） | C5 |
| M5 | 复盘不统计简报 | D1 |
| M6 | 复盘把自述的问题写成宿主事实（去掉出处标注） | D6 |
| M7 | 周期过滤失效（统计了周期外的任务） | D4 |
| M8 | `limit` 越界不拒 | C2 |
| M9 | 「同类问题反复出现」的门槛改成 1 轮 | D2 |
| M10 | `get_project_state` 的文本渲染不带简报（只改了摘要对象） | B4 |
| M11 | 唤醒渲染去掉「任务必须属于当前项目」的检查 | A8 |
| M12 | 「同类问题」改回按问题条数计（同一轮里重复计数） | D2 |
| M13 | `get_task_briefs` 改成有副作用的工具（或再登记一个带 brief 的写工具） | 第一包 F4 |

用例在测试文件里的编号：A1–A7、B1–B5、C1–C6、D1–D6、E1–E5 与本节同名；A8、A9、D2 的「同一轮两次不算」与 D2b 在「R 集成复核补充」一组里（R1、R2、R3、R4）。

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-work-brief-read v1.5-work-brief bot-manager-events bot-manager-read-tools manager-event-recovery
pnpm test bot-manager-runtime bot-management-turn bot-manager-policy bot-management-tools bot-manager-actions
pnpm test management-tools manager-read-tools structured-repair okr retro-memory-file
pnpm test src/renderer/src
pnpm run build
git diff --check
```

这个包不升 schema。允许跑一次全量 `pnpm test`（冻结工作树后；磁盘可用低于 3Gi 先停下；ENOSPC 判为环境问题）。

## 5. 既有测试与文档的处置

- `bot-manager-read-tools.test.ts` 第 27 行「四个只读工具都走既有工具注册表」：它遍历 `MANAGER_READ_TOOL_IDS`，数量随新增变成五个，断言的机制不变，标题里的「四个」改掉。
- `bot-management-tools.test.ts` 约 494 行按 `toolId` 逐个喂空入参的那类穷举：新工具会被自动枚举到，按它的既有口径补期望。
- `get_project_state` 与管理上下文的用例：任务摘要多两个字段、任务行文本多一段，按「形状随宿主读出形状变化」处置，逐条写进证据文档。
- 唤醒渲染的既有用例（`bot-manager-events.test.ts`、`manager-event-recovery.test.ts`）：没有简报时逐字不变，应当原样通过。
- 复盘报告形状的用例（`okr.test.ts` 等对整份报告做全等比较的）：补 `workBriefs`。
- `RetroReport` 以 JSON 整体落库（`report_json`），没有单独的校验 schema，不需要加校验。
- 文档：第一包规格的 §7 加一行「已由本规格实现」；`docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_SPEC_V0.1.md` 不涉及，不动。

## 6. 解读与待确认

1. **不新增每轮叫醒的事件**。每一轮结束基本都对应验收、失败、被验收或取消这些既有节点，管家本来就会被叫醒，缺的是叫醒之后看不到。如果真机上出现「简报告了问题，但没有任何事件叫醒管家」，再加一个 `task_brief_flagged` 事件。
2. **`get_project_state` 只带摘要，不带「建议下一步」**：它每回合都进提示词，要短；要看全文用新工具。
3. **复盘不自动生成经验**：复盘报告里只做确定性的统计，经验仍然由你在复盘时确认后才写入项目记忆。
4. **「同类问题反复出现」的门槛（2 轮）和计法（按轮次）是我定的**：只出现一轮可能只是偶然，两轮各报一次才值得回头看计划；一轮里报两个同类问题不算。
5. **未验证范围**：管家拿到简报之后会不会真的据此调整计划，只能真机看。这个包保证的是它能看到。
6. **真机验收**（打包后，接第一包的真机验收继续）：
   1. 让一个任务卡在同一个问题上两轮 → 管家被叫醒后的回复里提到这个问题，并能说出是哪一轮。
   2. 让管家「看看这个任务之前卡在哪」→ 它调用 `get_task_briefs` 并如实转述，分得清事实和成员的说法。
   3. 结束一个周期做复盘 → 复盘里有「工作简报」一节，问题类型计数与任务卡上看到的一致。

   截图与记录放 `artifacts/`，不入库。

## 7. 与其它包的关系

排在工作简报第一包之后，叠在管家线上。本包不改 `member_work_turns` 的结构与采集逻辑；如果以后调整简报的字段，这里的摘要与渲染要同步。
