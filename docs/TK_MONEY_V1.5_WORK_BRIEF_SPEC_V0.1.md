# 成员工作简报 规格 V0.1（第一包：采集、落库、任务卡、交接）

状态：规格定稿，待开发。开发基线：「管家写记忆」包（`docs/TK_MONEY_V1.5_MANAGER_MEMORY_WRITE_SPEC_V0.1.md`）复核后的分支头。本文行号以管家线 `a4cff94` 为参照（它叠在 dev `dd05cf0` 之上），动手前以实际代码为准。

## 0. 一页看懂

**决定**（用户，2026-12-26）：我们的优势是项目管理的看板和结构化的任务看板数据；每一个 worker 及时 brief 工作，便于复盘迭代；管家需要知道每一个任务执行的结果和问题，才能更好地迭代计划。

**现状（读代码）**：

- 成员每干一轮活，库里有一行「成员工作回合」。收口时宿主写一段 `resultSummary`（任务的输出摘要、阻塞原因、错误信息或状态，取第一个非空的），是一段没有结构的文字。
- 这一轮「还剩什么没做、卡在哪、建议下一步」只有做这件事的成员知道，没有任何地方记录。
- 任务卡上，成员回合结束只是一行灰色系统提示。
- 接手的成员提示词里只有任务字段和派工指令，没有上一轮的进展。管家改派时写的 `handoffNote`，改派函数从头到尾没有读它；成员被停用时，旧的回合不收口。
- 管家的只读工具读不到回合记录：任务视图里没有执行人、输出摘要、返工意见。管家看结果的唯一途径是事件里的 `resultSummary`，而任务类回合默认不发事件。

**工作简报是什么**：成员每干完一轮，宿主落一条结构化简报，挂在这一轮的回合记录上，一轮一条。一条简报分两段：

- **事实**：宿主从库里的运行、任务、产物记录生成，模型改不了。不知道的保持不知道。
- **自述**：成员在这一轮的输出里顺带填的几项（做成了什么、还剩什么、问题、建议下一步），明确标着是成员的说法，经宿主清洗。

**分两个包**：

| 包 | 做什么 | 状态 |
|---|---|---|
| 第一包（本规格） | 采集、落库、任务卡与看板呈现、接手成员读到简报、改派附言、停用时收口 | 待开发 |
| 第二包 | 管家被叫醒时看到简报、管家按任务查简报历史、复盘报告读简报 | 第一包落地后紧接着做，范围见 §7 |

## 1. 目标与非目标

目标：

- 每一轮成员工作收口时都有一条结构化简报，事实可信、自述有标注。
- 简报是看板数据的一部分：任务卡上能看到，看板卡片上能数出来。
- 接手的成员一上来就知道这个任务之前做到哪、卡在哪。改派时管家的附言能传到新成员。
- 成员被停用时，它手上的回合被收口并留下记录。
- 简报永远不影响交付：成员没填、填错、填了无效内容，交付照常。

非目标：

- 不让管家在这个包里读简报（第二个包）。
- 不改复盘（第二个包）。
- 不新增叫醒管家的事件。
- 不让成员或管家修改、删除简报。简报是事实记录。
- 成员停用时不等执行器收尾（那是独立的后续包，复用共享停止件）。
- 不给问询回合和群聊回复采集自述。
- 不回填迁移前的旧回合。

## 2. 设计

### 2.1 数据

表 `member_work_turns`（`src/utility/db/schema.ts` 约 3228–3258 行）加一列 `brief_json TEXT NULL`，可空，默认 NULL。新迁移用主线下一个未用编号（写这份规格时 `SCHEMA_VERSION` 是 58）：`ALTER TABLE member_work_turns ADD COLUMN brief_json TEXT`。迁移前已收口的行保持 NULL，界面上不显示简报卡。

简报的类型定义放在新文件 `src/shared/work-brief.ts`（界面要用，不能放在 utility 里）：

```ts
type WorkBriefOutcome = 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
type WorkBriefIssueType = 'blocked' | 'missing_input' | 'tool_failure' | 'quality' | 'scope_change' | 'other'

interface WorkBrief {
  schemaVersion: 1
  turnId: string
  taskId: string
  projectId: string
  memberId: string
  outcome: WorkBriefOutcome
  facts: WorkBriefFacts
  selfReport: WorkBriefSelfReport | null
  selfReportStatus: 'provided' | 'missing' | 'invalid' | 'not_applicable'
  /** 改派时管家写的附言；其它情况为 null */
  managerNote: string | null
  createdAt: string
}

/** 事实段：只由宿主生成 */
interface WorkBriefFacts {
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  runIds: string[]
  stopReason: string | null
  artifacts: Array<{ artifactId: string; versionNo: number; sha256: string | null }>
  outputSummary: string | null
  costUsd: number | null
  modelCalls: number | null
  toolActions: number | null
  /** 宿主对这一轮的说明，例如「成员被停用，未收尾」 */
  hostNote: string | null
}

/** 自述段：成员填，宿主清洗 */
interface WorkBriefSelfReport {
  done: string
  remaining: string | null
  issues: Array<{ type: WorkBriefIssueType; text: string }>
  needsDecision: string | null
  nextStep: string | null
  outputs: Array<{ artifactId: string; versionNo: number }>
  truncated: boolean
  outputsDropped: number
}
```

**事实段怎么取**（新增 `buildWorkBriefFacts`，纯读库、不调模型）：

| 字段 | 来源 |
|---|---|
| `startedAt` / `finishedAt` / `durationMs` | 回合的 `created_at`、`finished_at`；缺一个则时长为 null |
| `runIds` | 这个任务的 `agent_runs` 里，开始时间落在回合创建到收口之间的运行；对不上就是空数组 |
| `stopReason` | 任务的 `blockedReason` 或 `errorMessage` 原文（取第一个非空的），再没有就是运行的 `stop_blocked_reason`；都没有为 null |
| `artifacts` | 这个任务名下、创建时间不早于回合创建时间的产物版本，最多 20 条，从新到旧；引用格式与交接快照相同（产物 id + 版本号 + sha256） |
| `outputSummary` | 任务上的 `outputSummary` 原文，最多 500 字 |
| `costUsd` / `modelCalls` / `toolActions` | `runIds` 对应运行的检查点用量（`run_checkpoints.usage_json`）合计；没有记录就是 null，**不记成 0** |
| `hostNote` | 由收口路径传进来的一句话，见 §2.3 |

### 2.2 自述怎么采集

成员的输出有三种形态（读代码）：

| 形态 | 输出 | 本包的做法 |
|---|---|---|
| 通用任务·推理模式（一次性 JSON） | 单交付 `GenericDeliverySchema` 与手写的 `GENERIC_DELIVERY_JSON_SCHEMA`（`src/utility/executor/generic-agent.ts` 约 87–124 行）；多交付两份同名的多项版本（约 126–147 行） | 结果对象加一个**可选**的 `brief` |
| 工作区模式（逐轮动作 JSON） | `actionSchema` 与 `actionJsonSchema`（`src/utility/executor/workspace-agent.ts` 约 125–149 行）；`finish` 动作现在只允许带 `summary`（约 1028–1044 行） | `finish` 动作加一个**可选**的 `brief`，校验同步放行这个字段 |
| 问询与群定向回复（自由文本） | 没有结构化输出 | 不采集，`selfReportStatus` 记 `not_applicable` |

`brief` 里成员填的字段：

| 字段 | 含义 | 上限 |
|---|---|---|
| `done` | 做成了什么 | 300 字 |
| `remaining` | 还剩什么没做 | 300 字 |
| `issues[]` | 遇到的问题，每条选一个类型（阻塞 / 缺输入 / 工具失败 / 质量 / 范围变化 / 其它）并写一句说明 | 最多 5 条，每条 200 字 |
| `needsDecision` | 需要管家或 CEO 决定的事 | 300 字 |
| `nextStep` | 建议下一步 | 300 字 |
| `outputs[]` | 这一轮产出的产物（产物 id + 版本号） | 最多 10 个 |

**铁律：简报永远不能让交付失败。**

- JSON Schema 给 `brief` 一个字段齐全的对象结构，所有字段都不必填。zod 那一侧对 `brief` 只用 `z.unknown().optional()` 放行，不在那里做形状校验。
- 清洗由一个纯函数做（`sanitizeWorkBriefSelfReport`，放在新文件 `src/utility/executor/work-brief.ts`，两个执行器共用）：
  - `brief` 不是对象 → 自述为 null，状态 `invalid`。
  - 文本字段不是字符串 → 丢掉这个字段；是空串或纯空白 → 视为没填。
  - 超过上限 → 截断，并把 `truncated` 标为真；`issues` 超过 5 条 → 只留前 5 条，同样标 `truncated`。
  - `issues[].type` 不在清单里 → 记为 `other`。
  - `outputs[]` 逐个核对：是这个任务名下真实存在的产物版本才保留，其余剔除并计数到 `outputsDropped`。
  - 清洗后所有字段都是空的 → 自述为 null，状态 `missing`。
- 成员没填 `brief` → 状态 `missing`，交付照常。

**提示词**：两个执行器的「输出方式」那一段（推理模式约 203–207 行；工作区协议约 860–862 行）各补一句，意思相同：结束时在 `brief` 里如实写做成了什么、还剩什么、遇到的问题、需要谁决定、建议下一步；没有就留空；只写和这次交付有关的事。

**通道**：自述跟着输出摘要走同一条路，不另开持久化通道——执行器解析交付时得到自述，放进运行结果（与 `summary` 并列）；执行器在任务流转时经 `transitionTask` 的入参带进去（`TransitionTaskInput`，`src/shared/contracts.ts` 约 636 行，加一个可选的 `memberBrief`，与既有的 `summary` 并列）；`noteTaskMemberWork`（`src/utility/db/member-work-turns.ts` 约 326–371 行）把它传给收口函数。这样简报和输出摘要同生同灭：摘要能落库的时候简报就能。

### 2.3 什么时候落、各写什么

`finishMemberWorkTurn`（同文件约 259–324 行）是唯一的收口函数，所有调用点都经它。每次收口都生成简报并写入 `brief_json`：

| 收口路径 | 事实段 | 自述 | `managerNote` |
|---|---|---|---|
| 成员正常跑完，任务进验收或完成 | 按 §2.1 取 | 成员填的（清洗后） | null |
| 失败、进「需要你处理」、结果不明 | `stopReason` 写原因原文，`hostNote` 留空 | 一般没有（运行在提交交付前就失败了），状态 `missing` | null |
| 管家改派，收口旧回合 | `hostNote` 写「任务已改派给「X」：<原因>」 | 没有新填的，沿用旧回合已有的 | **管家的 `handoffNote`** |
| 成员被停用 | `hostNote` 写「成员被停用：<原因>」，运行状态如实记录 | 没有新填的 | null |
| 任务还没开始跑就被挡下（运行时不可用、能力缺口等直接进「需要你处理」） | `hostNote` 写被挡下的原因 | 没有新填的 | null |
| 问询回合 | 时长与运行照取 | 状态 `not_applicable` | null |

两处要改的既有代码：

- **改派**：`performTaskReassign`（`src/utility/bot/manager-executor.ts` 约 934–1057 行）现在不读 `payload.handoffNote`。改成把它传给旧回合的收口。改派的顺序不变：先登记、再停止、等待之后重新读库再写回执。
- **成员停用**：`deactivateTeamMember`（`src/utility/db/team-member-lifecycle.ts` 约 1279–1310 行）在把运行记录改成已取消之后，收口该成员在这些任务上的未结束回合。它现在完全不碰回合记录。停用路径的其它行为不变：不转移 scope 与租约，交接策略照旧。

**兜底**：生成简报时出任何错都不能让收口失败。出错时写一条只有 `hostNote`（「简报生成失败」）和 `outcome` 的最小简报，记审计 `work_brief.build_failed`（带回合 id 与错误信息）。

### 2.4 任务卡与看板

- **时间线多一种条目**「简报」。任务讨论的读取（`readTaskDiscussion`，`src/utility/chat/conversation-message-reader.ts` 约 1346–1447 行）现在合并评论、审计记录与交接快照，再加上 `member_work_turns` 里 `brief_json` 非空的行，按时间与其它条目一起排序。`TaskTimelineItemView.kind`（`src/shared/team-contracts.ts` 约 215–235 行）加 `brief`；筛选加「简报」一档。`getTaskTimeline`（`src/utility/db/task-timeline.ts`）与投影（`chat-message-projector.ts`、`MessageRow.tsx` 的种类白名单）、`TaskDiscussionPanel` 的筛选同步。
- **简报卡**分三块，事实与自述在视觉上分开：
  - 头：成员、时间、结果（完成 / 失败 / 已取消 / 不确定）。
  - 「事实」：耗时、产物版本、停止原因、宿主说明；成本只在已知时显示，未知不显示数字。
  - 「成员自述」：做成了什么 / 没做完 / 问题（带类型标签）/ 需要决定 / 建议下一步。没有自述时写「这一轮成员没有留下自述」。
  - 管家附言单独一行，标「管家附言」。
- **看板**：任务摘要（`buildSummary`，`src/utility/db/task-board-views.ts` 约 394–437 行）加 `briefCount` 与 `hasOpenIssues`（最新一条简报的问题或「需要决定」不为空）。卡片文案（`board-work-copy.ts`）加「简报 N」，有问题时加「有未解决问题」。
- 成员回合结束那一行灰色系统提示不动。
- 迁移前的旧回合没有简报，不显示简报卡，不计入 `briefCount`。

### 2.5 接手的成员

成员任务提示词的后缀（`assignedTaskPromptSuffix`，`member-work-turns.ts` 约 490–502 行）在派工指令之后追加一段「这个任务最近的工作简报」：

- 最多 3 条，从新到旧。
- 每条带：结果、事实里的停止原因与宿主说明、自述全文、管家附言。
- 总长不超过 2000 字，超了从最旧的开始丢。
- 只带本任务的简报。不带成员姓名，只标「上一轮成员自述」。不带任何聊天内容，不带旧回合的指令原文。
- 任务没有简报时，提示词与改动前逐字一致。

### 2.6 不变量

1. **简报永远不影响交付**：成员没填、填错、填了无效内容，交付照常。
2. **事实段只由宿主生成**；自述段明确标注并经宿主清洗；自述里引用的产物必须真实属于本任务。
3. **未知的保持未知**：成本、调用次数没有记录就是 null，不记成 0。
4. **成员提示词不因简报带入聊天内容、私密正文或旧回合的指令原文**。
5. **收口函数只有一个，每种收口路径都留简报**。
6. **既有交付校验原样**：空正文、缺交付、非 JSON 仍不能伪造成功；`finish` 的规则只多放行 `brief`。
7. **改派的顺序不变**（登记先于停止）；停止只经共享停止件；停用不转移 scope 与租约。
8. **迁移保留数据**：旧行的 `brief_json` 为 NULL，其它列不变。
9. **简报没有修改或删除的入口**：MCP 工具与管家动作清单里都没有。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-work-brief.test.ts`；界面用例放 `src/renderer/src` 对应位置。全部断言实际副作用。

**A. 采集与清洗**

- A1 推理模式单交付带合法的 `brief` → 运行结果带自述；任务进验收后，回合的 `brief_json.selfReport` 与成员填的逐字段一致，`selfReportStatus` 是 `provided`。
- A2 多交付同理。
- A3 工作区模式的 `finish` 带 `brief` → 不被判为非法的 `finish`；自述落到回合上。
- A4 `brief` 类型不对（字符串、数组、字段乱写）→ 交付照常成功；自述为 null，状态 `invalid`。
- A5 没填 `brief` → 状态 `missing`，交付成功。
- A6 超长被截断并标 `truncated`；`issues` 超过 5 条只留 5 条。
- A7 `outputs` 引用了不属于本任务的产物 → 被剔除、`outputsDropped` 计数正确；属于本任务的保留。
- A8 问询回合 → 状态 `not_applicable`，简报仍然落库（事实段）。
- A9 既有的交付拒绝不变：空正文、缺交付、非 JSON，带不带 `brief` 都一样被拒。
- A10 同源：推理模式的 zod 与 JSON Schema 两份都含可选的 `brief`；工作区模式两份同样。

**B. 事实段**

- B1 正常完成：`runIds`、起止时间、本轮产物版本、`outputSummary` 与库里一致；成本没有记录时为 null。
- B2 失败：`outcome` 是 `failed`，`stopReason` 是任务的错误或阻塞原因原文。
- B3 改派收口：旧回合简报的 `managerNote` 等于 `handoffNote`，`hostNote` 含改派原因与新成员，`outcome` 是 `cancelled`。
- B4 成员被停用：它的未结束回合被收口，简报的 `hostNote` 写明停用，事实如实（运行已取消）。
- B5 任务还没开始跑就被挡下：补建的回合有简报，`hostNote` 是被挡下的原因。
- B6 生成简报时抛错 → 收口不受影响，落下最小简报，审计 `work_brief.build_failed` 一条。
- B7 有检查点用量时，成本与调用次数照填；没有时为 null（不记 0）。

**C. 迁移**

- C1 用 58 版的旧库升级：新列存在、旧行为 NULL、其它数据保留；版本号与迁移清单的用例同步（见 §5）。

**D. 任务卡与看板**

- D1 时间线里有简报条目，与评论、系统行按时间混排；筛选「简报」只留简报。
- D2 简报卡的分区与文案：事实、成员自述、管家附言；没有自述时的提示语。
- D3 看板摘要的 `briefCount` 与 `hasOpenIssues`，卡片文案。
- D4 迁移前的旧回合不产生简报条目，也不计入 `briefCount`。

**E. 接手的成员**

- E1 有历史简报的任务：新成员的提示词含最近 3 条简报，从新到旧，标「上一轮成员自述」。
- E2 不含聊天内容、私密正文、旧回合的指令原文、旧成员的姓名。
- E3 超过 2000 字时从最旧的开始丢。
- E4 没有简报的任务：提示词与改动前逐字一致。

**F. 既有边界不变**

- F1 改派：登记先于停止；新成员提示词里没有旧指令（既有用例仍通过）。
- F2 成员停用的交接不转移 scope 与租约（既有用例仍通过）。
- F3 成员提示词不含群聊窗口（既有用例仍通过）。
- F4 没有修改或删除简报的入口。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | `finish` 带 `brief` 被判非法 | A3 |
| M2 | `brief` 类型不对导致交付失败 | A4 |
| M3 | 不截断超长内容 | A6 |
| M4 | `outputs` 不核对归属 | A7 |
| M5 | 收口函数不写 `brief_json` | A1、B1 |
| M6 | 改派不读 `handoffNote` | B3 |
| M7 | 停用时不收口回合 | B4 |
| M8 | 未知的成本记成 0 | B1、B7 |
| M9 | 接手提示词不带简报 | E1 |
| M10 | 接手提示词带上旧回合的指令原文 | E2 |
| M11 | 界面把自述显示成事实（分区对调或去掉标注） | D2 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-work-brief generic-agent-delivery-parity workspace-agent
pnpm test v1.5-task-control v15-05d-d5-e03 v16-manager-member-loop quote-reply-manager-control v1.5-manager-defaults
pnpm test chat-conversation-reader v15-05d-d5-d-team-handoff v15-05d-d5-d-board-views chat-message-projector
pnpm test db-migration ade-db-maintenance agent-session-store bot-manager-cost contract-v12-v14 core-02-profile-planner manager-task-contract runtime-executor-integration cost-authorization
pnpm test src/renderer/src
pnpm run build
git diff --check
```

这个包升 `SCHEMA_VERSION`，**全量回归是必交项，不是可选项**。冻结工作树后跑一次；磁盘可用低于 3Gi 先停下；ENOSPC 判为环境问题。

## 5. 既有测试与文档的处置

- **钉着版本号或迁移清单的用例**：除了 `db-migration-v*.test.ts`，还有一批文件逐个列着迁移名（已知的有 `ade-db-maintenance`、`agent-session-store`、`bot-manager-cost`、`contract-v12-v14`、`core-02-profile-planner`、`manager-task-contract`、`runtime-executor-integration`、`cost-authorization`）。动手前 grep 上一版的迁移名（`member-execution-pause-action-v58`），把列到它的用例都补上新版；新增 `db-migration-v<新编号>.test.ts`。
- **交付解析的同源用例**（`generic-agent-delivery-parity.test.ts`、`workspace-agent.test.ts`）：保留，A9 确认仍通过。
- **成员提示词的既有用例**（`v16-manager-member-loop.test.ts` 的「只含本条定向消息，不含群聊窗口和私密正文」；`v1.5-task-control-reassign.test.ts` 的 C3）：保留，E2、F3 在它们之上加强。
- **交接与看板的既有用例**（`v15-05d-d5-d-team-handoff.test.ts` 的 BD14、BD20、BD22、BD23）：保留。
- 文档：`docs/TK_MONEY_V1.5_D5D_DYNAMIC_BOARD_COLLABORATION_SPEC_V1.1.md` 的任务讨论范围、`docs/TK_MONEY_V1.5_MANAGER_TASK_CONTROL_SPEC_V0.1.md` 里「`handoffNote` 只进动作与审计」那条缺口，各加一行注明已由本规格补上（原句保留）。

## 6. 解读与待确认

1. **一轮一条**。一个任务跑十轮就有十条，任务卡默认全部按时间显示在看板摘要上只计数。另一种是每个任务只留一条滚动更新的，省地方，但看不出问题是怎么演变的，对复盘不利。
2. **自述作为回合输出的一个可选字段**，不额外多调一次模型。代价是两个执行器的输出格式各加一个字段。另一种是事后让管家替成员写——管家没做过这个活，写不准。
3. **问询回合不采集自述**：它们是问答，不是干活。
4. **迁移前的旧回合不回填**：没有可靠的事实来源可以重建。
5. **成员停用时不等执行器收尾**：停用路径现在直接把运行记录改成已取消，不等进程退出。本包只补上「收口回合并留简报」；「先停、确认后再交接」复用共享停止件，是独立的后续包。
6. **长时间的工作只有结束时才有简报**。在检查点上也落进度简报可以后续按需加。
7. **未验证范围**：真实模型会不会好好填 `brief`、填得准不准，只能真机看。最坏情况是它不填或乱填，清洗之后等于没有自述，事实段不受影响。
8. **真机验收**（打包后）：
   1. 让管家派一个成员做一份文档 → 任务卡的时间线里出现一张简报卡，事实段有耗时与产物版本，自述段是成员写的内容。
   2. 看板卡片上显示「简报 1」。
   3. 让这个任务返工一次 → 再出现一张简报；接手的成员提示词里（运行记录的提示词日志）能看到上一轮的自述。
   4. 让管家改派这个任务并写附言 → 新成员的提示词里有附言；旧回合的简报卡上有「管家附言」。
   5. 手动停用这个成员 → 它的回合被收口，简报卡上写明「成员被停用」。

   截图与记录放 `artifacts/`，不入库。

## 7. 第二个包的范围（管家与复盘读取，第一包落地后紧接着做）

> 本节已由 `docs/TK_MONEY_V1.5_WORK_BRIEF_READ_SPEC_V0.1.md`（第二包）实现，以该规格为准。

- **管家被叫醒时看到简报**：管家回合把一批事件写进提示词的地方（`src/utility/bot/manager-events.ts` 约 309–329 行），给每个涉及的任务附上它最新的一条简报（紧凑版：结果、做成了什么、没做完、问题、需要决定、建议下一步、事实里的停止原因）。
- **管家的只读工具**：`get_project_state` 的任务摘要（`src/utility/bot/management-context.ts` 约 198–220 行）补执行人和最新简报；新增一个只读工具按任务查简报历史。新增只读工具要同步登记的地方：`MANAGER_READ_TOOL_IDS`、`MANAGEMENT_TOOL_IDS`、工具定义与映射、管家提示词里的工具清单与说明、`manager-read-tools.ts`。
- **复盘**：复盘报告（`src/utility/okr/retro.ts`，确定性生成、不调模型）加一节「工作简报」：本轮简报数、按类型统计的问题、周期结束时仍有未解决问题的任务，引用简报 id。
- **先观察再加的东西**：如果真机上出现「简报告了问题，但没有任何事件叫醒管家」，再加一个 `task_brief_flagged` 事件。现在不加，因为每一轮结束基本都对应一个既有的叫醒节点。

## 8. 与其它包的关系

本包排在「管家写记忆」包之后，叠在管家线上。它依赖改派 + 取消包的共享停止件与改派函数。第二包排在本包之后。
