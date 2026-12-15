# TK-Money 经营型 Manager Agent 专项规格 V1.0

> 历史存档（V1.2 注）：本文件是 V1.0 评审初稿，已被 [V1.1](./TK_MONEY_BUSINESS_MANAGER_AGENT_SPEC_V1.1.md) 修订并由 [V1.2](./TK_MONEY_BUSINESS_MANAGER_AGENT_SPEC_V1.2.md) 更新实现现状；保留原文作为评审轨迹。

> 状态：**评审稿（未实施）**。本文只定义契约、范围、工作包与验收，**不含任何已完成的实现声明**。
> 代码基线：分支 `fix/ade-harness-v0.2`，提交 `8a99143`（工作区另有未提交的 Browser Harness 改动，与本文无关）。
> 上游提案：PM《Manager 自主经营规划专项优化方案》（提出于 `8a99143` 源码检查之后）。
> 相关文档：[架构原则 V0.2](./TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md) · [缺陷修复规格 V0.2](./TK_MONEY_ADE_HARNESS_V0.2_FIX_SPEC.md) · [验收进展 V0.2](./TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md) · [Accountable Bot Manager Harness V1.3.1](./TK_MONEY_ACCOUNTABLE_BOT_MANAGER_HARNESS_V1.3.1.md) · [经营闭环 MVP V0.2](./TK_MONEY_GENERALIZED_BUSINESS_LOOP_MVP_V0.2.md)

---

## 0. 本版摘要与对上游提案的事实修正

### 0.1 结论

上游提案的方向成立：Manager 的差距不在「任务如何执行」，而在「为什么做这个任务、当前应该做什么、怎样管理经营结果」。本规格接受该方向，并把它落成九个可独立验收的工作包。

但提案有五处事实前提与 `8a99143` 的实际代码不符，其中两处会直接导致实现走偏（Skill 目录结构、管理工具复用面）。本版按代码事实修正，并保留提案的领域中立约束与证据分档纪律。

另有一处必须强调：**提案的 §14「Manager MVP Gate 0/6」与 §15 的验收清单，都不是当前代码的完成状态**。本规格沿用同一纪律：目标能力 ≠ 已实现；夹具结论 ≠ 业务验收。

### 0.2 五处事实修正（含 provenance）

| 编号 | 提案原文主张 | `8a99143` 实际代码 | 本规格处置 |
| --- | --- | --- | --- |
| C-01 | 可用 `skills/management/<name>/SKILL.md` 目录结构装载管理技能 | `src/utility/skills/skill-loader.ts:160-183` 的 `loadSkillsFromDir()` 只扫描**单层目录下的 `*.md`**（`entry.isFile()` 过滤），子目录会被**静默忽略**；技能源为 `ADE_SKILLS_DIR` 或 `<cwd>/skills`（`src/utility/index.ts:169`） | 首版按现有格式**扁平化**为 `skills/<skill-id>.md`；目录结构支持列为 D-MGR-03（可选，改造 loader） |
| C-02 | 只读管理工具与管理工作工具「可以直接复用现有 SQLite Store 和 Tool Registry」 | Store 可复用属实；**Tool Registry 不可复用为工具面**：`src/utility/tools/tool-registry.ts` 是 Worker 侧授权/风控查表（`BUILTIN_TOOLS` + `WORKSPACE_HOST_TOOLS`，只有 `riskLevel / allowedRoles / requiredCapability / status`），**没有执行入口** | 新建 Manager 侧工具面（§6.5）；`tool-registry.ts` 降级为 **MGR-05 能力目录的数据源**，而非执行器 |
| C-03 | 「当前 Objective 主要提供 ID、标题、状态，仍没有完整的 KR 进度、经营指标、任务积压与剩余预算分析」 | 该判断对 **planner 提示词**成立（`planner.ts` 上下文装配中 objective 仅 `{id,title,status}`、sprint 仅 `{id,status}`）；但**对话侧已有相当基础**：`src/utility/bot/context.ts` 的 `ConversationContext` 已含 KR 目标/实际/评分、needs_you+running 任务、待审批、项目记忆、最近对话 | MGR-02 改为「抽出**对话与规划共用**的 Management Context 层 + 补 6 类缺口」，不新建平行上下文（避免两套事实源） |
| C-04 | 任务「只能通过 `dependsOnKey` 表达一个前置任务」，建议改 `dependsOnKeys` | 属实：`CoordinatorPlanCliSchema`（`planner.ts:725`）只有 `dependsOnKey: string|null`；`Task` 只有单父 `parentTaskId`；图校验在 `src/utility/coordinator/plan-graph.ts` | 多前置依赖是**图算法变更**，不按字段增量做。首版沿用单前置；`dependsOnKeys` 列为 D-MGR-05（不阻塞首版） |
| C-05 | Growth Context 可提供曝光、点击、流量、转化、收入 | 存储层存在（`db/metrics.ts` `insertMetricSnapshot/listMetricSnapshots`），但**全仓写入方只有 `okr/service.ts:153` `recordMetric`（`source:'manual'`）与测试**，未发现平台自动回填 | `query_metrics` 首版只承诺「**已登记发布内容的人工指标快照**」口径；自动回填列为 MGR-09 的试点前置条件（§14.3） |

### 0.3 与已有 AH / FIX 工作包的重叠裁定

原则 V0.2 §4 明确「修复范围和对应 FIX 编号」需与工作包对齐。本规格与提案一致：**不重复建设已覆盖项**。

| 提案条目 | 已有覆盖 | 裁定 |
| --- | --- | --- |
| MGR-03 的执行契约部分 | AH-02 / FIX-04.4（Planner 能力表改由真实 ToolSpec + 执行器注册表生成） | **不重复**，MGR-03 只做 Objective/KR 与计划的联合规划 |
| `learning`（`evidenceRefs / hypotheses / verificationPlan`） | AH-06 / FIX-04.2-04.3 / FIX-05 | **不重复**，MGR-03 只在计划提案层加目标维度 |
| 资金门禁（预算预占、实际费用、扣费阻断） | FIX-02（`reserved/settled/released/expired` 状态机、`productionCharge` 窗口校验） | **不重复**，MGR-08 只**读取**预算与费用状态做决策 |
| 发布审批与版本绑定 | `db/approvals.ts` + `bot/actions.ts` 的 `approve_publish / reject_publish` | **不重复** |
| 任务状态机与取消/重跑 | `db/task-lifecycle.ts` `transitionTask` / `reviewTask`；`bot/actions.ts` `cancel_task / rerun_task` | **不重复**，MGR-07 复用 |
| Sprint 处置语义 | `SprintDisposition = 'move_to_backlog' \| 'carry_over' \| 'cancel'`（`src/shared/contracts.ts:650` 附近）、`db/sprints.ts` `closeSprint/listSprintSnapshots` | **复用**，MGR-07 不新造 sprint 语义 |
| MGR-01 管理对话 | 无覆盖 | **新增** |
| MGR-02 管理上下文 | `bot/context.ts` 部分覆盖 | **扩展** |
| MGR-04 任务契约 | `Task.acceptanceCriteria / priority / execution` 已存在（`src/shared/contracts.ts:550`） | **扩展**，复用既有字段 |
| MGR-05 能力委派 | `planner.ts:186` `plannerExecutionCapabilities()` + `tool-registry.ts` | **扩展**（角色→能力映射） |
| MGR-06 管理技能 | `skill-loader.ts` + `executor/skill-prompt.ts` | **扩展**（管理域技能） |
| MGR-07 Plan Patch | 部分（Sprint 处置、任务取消） | **新增（轻量）** |
| MGR-08 事件驱动 | `bot/workflow.ts` 的失败/待验收分支、`MAX_NEEDS_HUMAN_PER_RUN = 3`、`MAX_CONSECUTIVE_FAILURES = 2` | **新增（Manager 判断层）**，确定性护栏保留 |

---

## 1. 问题清单

| 编号 | 问题 | 现状证据 | 优先级 | 归属工作包 |
| --- | --- | --- | --- | --- |
| P-01 | Manager 只能四选一意图，复合需求无法在一回合内完成 | `bot/conversation.ts:23`、`bot/turns.ts` `handleInterpreted()` | P0 | MGR-01 |
| P-02 | 对话与规划各有一套上下文，且都缺经营口径 | `bot/context.ts` vs `planner.ts` 上下文装配 | P0 | MGR-02 |
| P-03 | OKR 是任务的附属品（先任务后目标） | `bot/runtime.ts:110` `withOkrDraft()`；`okr/draft.ts` | P0 | MGR-03 |
| P-04 | 任务契约缺少「为什么做」与「对哪个 KR 有贡献」 | `PlanPreviewItem`（`contracts.ts:930`）无 `objective/contributesTo/priority`；`Task` 已有 `priority`、`acceptanceCriteria` | P0 | MGR-04 |
| P-05 | 委派仍以角色为中心，能力与执行者解耦不足 | `planner.ts:186` 能力表 + `planner.ts` 角色→执行器索引 | P1 | MGR-05 |
| P-06 | Manager 缺少管理方法类技能 | `skills/` 仅通用技能；`skill-loader.ts:160` 单层目录 | P0 | MGR-06 |
| P-07 | Manager 只能出计划，没有可调用的管理动作 | `bot/actions.ts` 只有确认/发布/复盘等既有动作 | P1 | MGR-07 / MGR-08 |
| P-08 | 执行中拒新目标，与敏捷变更诉求冲突 | `bot/runtime.ts:258` `busyReason` | P1 | MGR-07 |
| P-09 | 关键经营事件不会触发 Manager 判断 | `bot/workflow.ts` 失败/待验收只发「需要你处理」卡片 | P1 | MGR-08 |
| P-10 | 交付验收全靠人工，无分级 | `bot/workflow.ts` 待验收卡片 + `acceptance/*` 既有验收件 | P0 | MGR-09 |
| P-11 | 经营指标无自动回填，Manager 无真实反馈 | `okr/service.ts:153` `recordMetric`（`source:'manual'`） | P0 | MGR-09 |
| P-12 | 缺少管理回合的成本与频率边界 | 无 | P1 | MGR-08 |

---

## 2. 总目标与非目标

### 2.1 总目标

1. **Manager 能用自然语言接住复合经营需求**，并在一次回合内给出「回答 + 提案 + 待澄清问题」，而不是被迫四选一。
2. **Manager 能读到完整且有界的经营状态**：目标、KR 进度、任务积压与阻塞、可用产物、能力清单、实际费用与剩余预算、已登记指标、已批准经验。
3. **目标、KR、策略与任务在同一份提案里联合产生**，并由宿主校验 KR 的数据来源与统计口径。
4. **任务带经营语义**：每项任务说明为什么存在、对哪个 KR 有贡献、优先级、验收标准、输入来源。
5. **委派以能力为准**，首版即可在真实已授权能力中做出有效选择。
6. **Manager 真正读取管理技能**，而不是由代码模拟管理行为。
7. **执行中支持轻量计划变更**（只动未启动任务），并对四类关键事件主动判断。
8. **用真实经营任务验收管理质量**，而非用模拟测试自证。

### 2.2 非目标（明确不做）

| 功能 | 状态 | 原因 |
| --- | --- | --- |
| 多层 Manager 组织架构 | 暂不需要 | 原则 V0.2 §5：首轮不做通用组织框架 |
| LangGraph / 通用 Workflow 引擎 | 暂不需要 | 原则 V0.2 §5 明确暂缓；本规格只做**轻量 Plan Patch** |
| 多 Agent 会议机制 | 暂不需要 | 会话编排能力不足以支撑真实结论 |
| 完整 Workflow 编辑器 | 暂不需要 | 与 §2.2 上条同源 |
| 独立 Manager Memory Engine | 暂不需要 | 复用 `src/utility/memory/`（`prompt-memory.ts` / `memory-file.ts`）、既有 project memory 存储（`store.createProjectMemory` / `listProjectMemory`）与 `okr/retro.ts` |
| 全自动经营决策 | 暂不需要 | 目标变更、预算、对外发布必须 CEO 确认（§8） |
| 复杂 Sprint 自动调度引擎 | 暂需要求 | 复用既有 Sprint 语义，仅加轻量变更 |
| 自动修改 Skills | 暂不需要 | 技能变更走人工评审 |
| **新增数据仓库 / 向量数据库 / 独立管理服务** | 不做 | 提案已排除，本规格确认 |
| **新增 Agent Marketplace** | 不做 | 能力目录由现有 ToolSpec + Runtime 绑定生成 |
| **把平台/渠道写进 Manager 核心** | 不做 | 领域中立红线（§3.2） |
| **绕开宿主门禁的 Manager 直连通道** | 不做 | 违反原则 V0.2「机制在代码里，宿主验证契约」 |

---

## 3. 架构原则与约束

### 3.1 对齐 ADE Harness 架构原则 V0.2

| 原则 | 本规格的落地方式 |
| --- | --- |
| Agent-first | 经营判断、任务拆解粒度、能力选择、假设与验证方案由模型表达；宿主只做约束与校验 |
| Capability-driven | MGR-05 能力目录由真实 ToolSpec / 执行器注册表 / Runtime 绑定生成；模型声明所需能力，宿主返回可用执行者 |
| Contract-based | 新增契约一律 zod schema + 明确错误码（§6）；提案可省略非相关字段，执行字段严格校验 |
| Evidence-based | KR 必须绑定真实数据源；指标只报已登记数据；交付引用具体产物 ID 与版本；无证据即无结论 |
| Secure by design | 所有写操作都是**提案**，落地须经既有门禁与 CEO 确认（§8） |
| Business-driven evolution | MGR-09 用真实经营任务验收；每个工作包按「先夹具、后真实」两档记录证据强度 |

### 3.2 领域中立红线（新增约束）

原则 V0.2 §2 要求「任务状态机、Bot Manager 和通用 Planner 保持领域中立」。因此：

- Manager 的上下文、工具、契约**不得出现平台 ID、渠道名或平台特化分支**；平台差异继续由 `getPlatformProfile()`、Account Stage、Skill 作用域承担。
- MGR-03 的 KR 提案不得硬编码「粉丝 / 播放 / GMV」等具体指标名；指标口径由 `okr/kr-templates.ts` 与项目配置决定，模型只能引用**已存在的口径**。
- MGR-06 的管理技能只写通用管理方法（目标管理、任务拆解、委派、交付、复盘），平台运营知识留在既有领域技能里。

### 3.3 管理回合模型（不是六个固定节点）

Observe / Analyze / Plan / Delegate / Evaluate / Adapt 是**能力**，不是必须按序执行的六个节点。宿主只提供：

1. 一次回合的输入装配（§7）；
2. 一组受控工具调用（§6.5）；
3. 一次结果校验与落库（提案卡片、任务变更、记忆建议）。

模型可以只回答、只提问、只提提案、只请求数据，也可以连续多轮（受 §12 的轮次与费用上限约束）。**回合的推进权在模型，边界在宿主。**

---

## 4. 代码基线现状（逐条 provenance）

### 4.1 对话与理解

| 事实 | 位置 |
| --- | --- |
| 意图枚举四种：`'goal' \| 'status_question' \| 'chat' \| 'control'` | `src/utility/bot/conversation.ts:23` |
| 结构化输出仅 4 字段：`intent / reply / goalText / control` | `conversation.ts` `ConversationCliSchema`、`CONVERSATION_JSON_SCHEMA` |
| 只有 `chat` 使用模型回复；`status_question` 出确定性报告 | `bot/turns.ts` `handleInterpreted()` → `bot/report.ts` `buildStatusReport()` |
| `goal` 走 `startGoalPlan`；`control` 只接受 pause / resume | `bot/runtime.ts` `startGoalPlan()`、`bot/turns.ts` |
| 「记住：」前缀命令不调模型 | `bot/runtime.ts` `handleRememberCommand()` |
| 会话驱动回合能力已存在 | `bot/turn.ts` `runBotTurn()`、`agent-session/service.ts`、`agent-session/driver-factory.ts` `isSessionDriverRuntime()` |

### 4.2 上下文装配

| 事实 | 位置 |
| --- | --- |
| 对话上下文已含项目、账号、SKU、目标、KR、KR 评估与得分、待处理任务、运行中任务、待审批、项目记忆、最近对话 | `src/utility/bot/context.ts` `buildConversationContext()` / `renderContextAsText()` |
| 一次性调用带最近 20 条对话；会话首回合走摘录（≥20 条 / ≤8000 字） | `bot/context.ts` `RECENT_MESSAGE_COUNT = 20`、`EXCERPT_MIN_COUNT = 20`、`EXCERPT_TOTAL_CHARS = 8000` |
| planner 提示词里的目标只有 `{id,title,status}`、Sprint 只有 `{id,status}` | `src/utility/coordinator/planner.ts` 上下文装配段 |
| planner 已带：领域知识索引、技能索引、平台能力、执行能力表、角色→执行器索引、已登记执行器 ID、Runtime 绑定、可引用产物、不可选产物、已批准经验、基线样例 | 同上 |
| planner 产物来自 `store.listAssets(projectId)` 全量遍历，并区分 `isAccepted` | 同上 + `acceptance/accepted-artifact.ts` |

### 4.3 规划与契约

| 事实 | 位置 |
| --- | --- |
| 计划提案 schema：`summary / learning / items[]` | `planner.ts:725` `CoordinatorPlanCliSchema` |
| 任务项已有：`taskType / agentRole / accountTrackId / skuId / skills / estimatedCostUsd / requiresHumanConfirm / dependsOnKey / execution` | 同上 |
| `execution` 已有 `mode / executorId / runtimeId / runtimeMode / 工具预算 / inputArtifactIds / expectedOutputs / browserResearch` | 同上；类型见 `contracts.ts:127` `TaskExecution` |
| 预期产物已含 `key / kind / required / acceptanceCriteria` | `contracts.ts:127` `OutputSpec` |
| 任务图校验独立成文件 | `src/utility/coordinator/plan-graph.ts` |
| `Task` 已有 `priority: TaskPriority`、`acceptanceCriteria: string[]`、`sprintId`、`addedInSprint`、`parentTaskId` | `src/shared/contracts.ts:550` |
| `PlanPreviewItem` **没有** `objective / contributesTo / priority / inputRefs` | `contracts.ts:930` |

### 4.4 OKR

| 事实 | 位置 |
| --- | --- |
| OKR 草案在计划产出**之后**由 Bot 层附加，且仅当无活跃目标 | `bot/runtime.ts:110` `withOkrDraft()` |
| 草案由账号阶段决定口径（养号 / 可挂车 / 混合），KR 模板封顶 5 条、权重固定 | `src/utility/okr/draft.ts`、`okr/kr-templates.ts`、`okr/goal-draft.ts` |
| KR 评估已有实现（评分、归一化、护栏 KR） | `src/utility/okr/scoring.ts`、`okr/service.ts` |
| 指标快照写入只有人工路径，且必须关联**已登记的发布内容** | `okr/service.ts:153` `recordMetric()`（`source:'manual'`） |
| 平台观测读取已存在 | `okr/platform-observations.ts:97` |
| 复盘与已批准经验闭环已存在（含内容哈希、重新确认） | `okr/retro.ts`、`memory/prompt-memory.ts`、FIX-05 |

### 4.5 调度与执行

| 事实 | 位置 |
| --- | --- |
| 调度是确定性循环：ready task → 执行 → 评审/失败分支 | `src/utility/bot/workflow.ts` `runWorkflowLoop()` |
| 人工介入上限 `MAX_NEEDS_HUMAN_PER_RUN = 3`、连续失败上限 `MAX_CONSECUTIVE_FAILURES = 2` | 同上 |
| 执行中拒新目标 | `bot/runtime.ts:258` `busyReason()` |
| 可取消任务、可重跑任务、可打开任务 | `bot/actions.ts` `cancel_task / rerun_task / open_task` |
| 任务状态迁移有统一入口（`actor / reason / summary / bypassReason`） | `db/task-lifecycle.ts:159` `transitionTask()`、`:387` `reviewTask()` |
| 发布走审批卡片，绑定产物版本 | `bot/actions.ts` `approve_publish / reject_publish`；`db/publish-binding.ts` |

### 4.6 技能与知识

| 事实 | 位置 |
| --- | --- |
| 技能 = 单层目录下的 `*.md` + YAML frontmatter（id/description/scope/platforms/stages/version） | `src/utility/skills/skill-loader.ts:119,160` |
| 技能源：`ADE_SKILLS_DIR` 或 `<cwd>/skills` | `src/utility/index.ts:169` |
| 技能正文按任务挂载进入 Worker 提示词 | `src/utility/executor/skill-prompt.ts` |
| 领域知识目录按项目域选择，正文由 Worker 按任务加载 | `src/utility/knowledge/domain-catalog.ts` |

### 4.7 工具与能力

| 事实 | 位置 |
| --- | --- |
| 工具注册表是**授权/风控查表**，非执行面；含 `status: 'planned' \| 'implemented'` | `src/utility/tools/tool-registry.ts` |
| 能力表由真实 ToolSpec + 执行器注册表生成，含 `allowedRoles / entryToolStatus / deliverableOutputs / runtimeConstraints` | `planner.ts:186` `plannerExecutionCapabilities()` |
| 受控工具调用的现成参考实现（预算、动作次数、隔离） | `src/utility/executor/workspace-tools.ts`、`executor/generic-agent.ts` |
| 角色枚举已含 `growth_analyst`、`channel_xiaohongshu` 等 | `contracts.ts` `AgentRole` |

### 4.8 数据与资金

| 事实 | 位置 |
| --- | --- |
| 日/月花费可读 | `db/analytics.ts` `getDailySpend() / getMonthlySpend()` |
| 实际费用、预占、结算、释放、对账缺口 | `db/actual-costs.ts` `listActualCosts / pendingProductionUsd / hasUnreconciledProductionCost / releaseReservation / settleReservation / expireStaleReservations / setProductionBudget` |
| 指标快照读写 | `db/metrics.ts` `insertMetricSnapshot / listMetricSnapshots` |
| 产物读写与验收判定 | `db/assets.ts`、`acceptance/accepted-artifact.ts` |
| Sprint 读写与处置 | `db/sprints.ts` |
| 审计日志 | `db/analytics.ts` `recordAudit() / listAuditLogs()` |

### 4.9 可直接复用的资产（不新建）

SQLite Store 与上述全部只读 API、`AgentSession` 会话驱动、`TaskExecution` / `OutputSpec` 契约、`SkillMeta` 与技能装载、`PlanLearning` 结构化学习、OKR 模板与评分、审批与发布绑定、审计日志、资金预占状态机、`bot/actions.ts` 卡片动作模型。

---

## 5. 需求（按工作包）

> 每个工作包统一给出：现状 / 需求 / 验收 / 依赖 / 复用与新建。

### MGR-01 管理对话与复杂需求理解（P0，新增）

**现状**：四种意图互斥；模型一次只能选一种；复合需求（先查数据、再分析、再提建议、最后改计划）会被拆成多次人工往返。

**需求**

1. 引入 `ManagerTurn`（§6.1）：模型可返回 `reply`（自然语言回答）、`actions`（0..n 个管理动作提案）、`questions`（0..n 个需 CEO 澄清的问题）。**不新增意图枚举。**
2. 保留 `control`（pause/resume）与「记住：」前缀命令的现有确定性语义，不进入模型提案通道。
3. `status_question` 改为：模型可先要数据（走 §6.5 只读工具），再基于**工具返回值**作答；若 CEO 问的是确定性口径（进度、花费、待办），仍优先返回 `buildStatusReport()` 的确定性数字。
4. 宿主要求每条动作提案声明 `kind` 与 `payload`，并按 §8 权限矩阵校验；不合法提案整条拒绝并回一条明确原因，不做静默丢弃。
5. 多轮：同一项目同一时刻只允许一个 Manager 回合在跑（§12）。

**验收**：见 M-S01、M-S09。

**依赖**：无（可与 MGR-02、MGR-06 并行）。

**复用与新建**：复用 `bot/turn.ts` 会话回合、`bot/turns.ts` 分派骨架、`bot/actions.ts` 卡片模型；新建 `ManagerTurn` schema 与提案卡片渲染。

### MGR-02 Management Context 与只读工具（P0，扩展）

**现状**：对话与规划各有一套上下文实现；经营口径分散在 `db/*` 与 `okr/*`，无人以「管理视图」聚合。

**需求**

1. 新增 `src/utility/bot/management-context.ts`，产出统一的 `ManagementContext`（§7），供**对话回合与规划回合共用**，消除两套事实源。
2. 上下文按「项目摘要 + 按需查询」装配，不把全量数据塞进提示词：固定摘要（项目、目标、KR 进度、Sprint、待办数、预算余量、能力数量）+ 受预算约束的索引（产物、指标、经验）。
3. 产出**有界**：产物索引、指标索引、经验索引各有明确上限与「已截断」标注，模型不得声称看到未列出的条目。
4. 新增只读管理工具（§6.5）：`get_project_state / get_objectives / list_tasks / search_artifacts / list_capabilities / query_metrics / get_budget / read_knowledge`。
5. **不新建数据仓库**：全部工具直接读现有 Store API（§4.8）。

**验收**：见 M-S02、M-S11。

**依赖**：MGR-01 依赖本项；本项无前置。

**复用与新建**：复用 `bot/context.ts`（对话侧）、`planner.ts` 上下文装配（规划侧）、`db/*` 只读 API；新建 `management-context.ts` 与 `management-tools.ts`。

### MGR-03 Objective、KR 与策略联合规划（P0，新增）

**现状**：`withOkrDraft()` 先出任务再补目标；KR 由代码按账号阶段套模板生成。

**需求**

1. 扩展计划提案（§6.2），允许模型在同一份提案中给出 `objectiveProposal`、`keyResultProposals[]`、`strategy`、`hypotheses`、`assumptions`、`items[]`、`learning?`。
2. **KR 必须声明数据来源与口径**：`dataSource` 取值限定为既有可算口径（已登记发布内容的人工指标快照、发布计数、任务完成率、已登记实际费用等），`evaluator` 必须能映射到 `okr/kr-templates.ts` / `okr/scoring.ts` 的既有评估器。宿主校验：不满足则**拒绝该 KR 并给出可修原因**，不降级为「无 KR 的目标」。
3. **目标变更须 CEO 确认**：模型只能提出目标提案；目标生效仍走既有 `createObjectiveFromDraft` 与审批链路。
4. **不是所有任务都要建 OKR**：探索性/支持性任务（调研新市场、排查指标下降原因、修复 Agent 行为、比较策略）允许只声明「服务于既有目标的哪条 KR」而不新建 Objective。宿主按 `objectiveProposal` 是否存在决定是否附加草案，不强制。
5. 目标编号与预算数字一律来自上下文，模型不得臆造。

**验收**：见 M-S03。

**依赖**：MGR-02（需要目标/KR 口径数据）。

**复用与新建**：复用 `okr/draft.ts`、`okr/goal-draft.ts`、`okr/kr-templates.ts`、`okr/scoring.ts`、`okr/service.ts` 的目标创建链路；**不重复** AH-06 的 `learning` 结构。

### MGR-04 目标驱动的任务拆解（P0，扩展）

**现状**：任务项没有「为什么存在」与「对哪个 KR 有贡献」；拆解粒度由代码模板与提示词共同决定。

**需求**

1. 在 `PlanPreviewItem` 上渐进补充：`objective`（为什么存在）、`contributesTo`（贡献的 KR / 目标 ID 列表）、`priority`、`inputRefs`（已有资料与上游交付）、`requiredCapabilities`；`expectedOutputs` 与 `acceptanceCriteria` **复用既有字段，不重复定义**。
2. `Task` 表新增可空列：`objectiveId`、`contributesTo`（JSON）、`inputRefs`（JSON）；`priority` 已存在，直接复用。
3. 拆解原则写进提示词而非代码：围绕经营结果拆解；优先复用现有资产；尽量可独立验收；按真实依赖决定串并行；**不为凑角色而拆分**；避免把 Agent 自己能完成的工作拆成大量微任务。
4. 任务粒度由模型决定，宿主不强制任务数量；只做合法性与一致性校验。
5. 贡献关系必须可核对：`contributesTo` 引用的 KR 必须属于当前活跃目标，否则拒绝该引用并要求改写。

**验收**：见 M-S04。

**依赖**：MGR-03。

**复用与新建**：复用 `Task.priority / acceptanceCriteria / sprintId / parentTaskId`、`TaskExecution`、`plan-graph.ts` 的图校验；新增 3 个可空列 + schema 迁移。

### MGR-05 Capability-driven Agent 委派（P1，扩展）

**现状**：Planner 已能选执行器与 Runtime，但仍以 `agentRole` 为中心；角色绑定限制了实际可用执行者。

**需求**

1. 引入 `CapabilitySpec`（§6.4），由宿主从真实注册表生成：可用工具、输入输出类型、当前运行状态、权限与预算要求、是否需人工介入。
2. 首版支持两种声明：`requiredCapabilities[]`（按能力选）与显式 `agentRole + execution`（现状），两者都通过既有宿主校验落为 `TaskExecution`。
3. 能力目录只包含**真实注册、已连接、已授权**的能力；不得由模型品牌或角色名推断工具可用性。
4. 未注册能力、未授权能力、预算不足 → 明确拒绝并说明原因（复用 AH-02 的错误码风格）。

**验收**：见 M-S05。

**依赖**：MGR-04。

**复用与新建**：复用 `plannerExecutionCapabilities()`、`tool-registry.ts`、Runtime 绑定查询；**不新建** Marketplace，不新增执行器。

### MGR-06 最小 Management Skills（P0，新增）

**现状**：技能库只有通用/领域技能；Manager 没有管理方法论输入。

**需求**

1. 首版四个管理技能：`goal-management`（目标与 KR 对齐）、`task-decomposition`（拆解粒度、优先级、验收标准）、`agent-delegation`（能力评估与资源分配）、`delivery-review`（验收、返工、风险判断）。
2. **按现有装载格式落地**：单层 `skills/<skill-id>.md` + YAML frontmatter（C-01）；不新建嵌套目录机制。
3. 技能必须**被真正读取**：管理技能进入 Manager 回合与规划回合的提示词，并记录加载范围（来源、版本、哈希），与 Worker 技能同一套 trace 语义。
4. 技能内容只写通用管理方法（§3.2 领域中立）。

**验收**：见 M-S06。

**依赖**：无（与 MGR-01 并行）。

**复用与新建**：复用 `skill-loader.ts`、`executor/skill-prompt.ts` 的装配与 trace；新增 4 个技能文件。

### MGR-07 Agile Plan Patch（P1，新增）

**现状**：`bot/runtime.ts:258` 在执行中直接拒新目标。

**需求**

1. 引入轻量契约 `PlanPatch`（§6.3）：`planId / expectedVersion / reason / changes[] / expectedImpact?`。
2. 首版支持 6 种变更：`add_task / update_priority / update_pending_task / cancel_pending_task / request_rerun / change_dependency`。
3. 变更边界（硬约束）：
   - 只影响**尚未启动**的任务（`status === 'todo'` 且未产生 AgentRun）；
   - 运行中的任务**必须**走既有取消/重跑机制，Patch 不覆盖执行契约；
   - 已验收产物与已批准发布对象**不可**被 Patch 静默修改（沿用 E12 语义：审批绑定版本，变更即失效）；
   - `expectedVersion` 不匹配 → 拒绝并要求重新读取当前计划。
   - **版本来源需新增**：`8a99143` 的代码里**没有计划版本概念**（全仓只有数据库 `SCHEMA_VERSION`），因此 `expectedVersion` 目前无真值来源。首版必须定义其一：建议派生自该计划内任务的版本摘要（任务 `updatedAt` + 状态 + 数量），或为已确认计划新增单调递增的版本计数；否则该字段无法校验，MGR-07 的并发保护形同虚设。
4. Sprint 级处置复用既有 `SprintDisposition`（`move_to_backlog / carry_over / cancel`），不新造语义。
5. 变更须留痕：写入审计（`recordAudit()`）与 Bot 消息，注明原因与影响面。

**验收**：见 M-S07。

**依赖**：MGR-04。

**复用与新建**：复用 `transitionTask()`、`bot/actions.ts` `cancel_task / rerun_task`、`db/sprints.ts`、审批版本绑定；新建 `PlanPatch` schema 与应用器。

### MGR-08 事件驱动的主动管理（P1，新增）

**现状**：任务失败、待验收只发「需要你处理」卡片；关键指标更新、预算临界、目标变更不会唤醒 Manager。

**需求**

1. 首版支持 4 类触发（**不引入事件总线**，复用现有查询点）：
   - `ceo_request`：CEO 新消息；
   - `task_failed`：任务失败/需处理；
   - `task_review_ready`：交付待验收；
   - `metric_updated`：已登记指标发生更新。
2. 每个触发 → 一次 Manager 回合，职责：读状态 → 分析 → 选择处置（继续推进 / 调整计划 / 请求确认 / 重新执行 / 总结经验 / 等待观察）。
3. **频控**：同一项目同类事件去重（窗口内合并）；单回合模型调用与工具轮次有上限（§12）；自动恢复的重试次数有上限（沿用 `MAX_CONSECUTIVE_FAILURES = 2`）。
4. **并发闸**：同一项目同时只允许一个 Manager 回合 + 一个执行循环；冲突时排队而非并发。
5. 保留既有确定性护栏：`MAX_NEEDS_HUMAN_PER_RUN = 3`、发布审批、预算预占与扣费门禁**不得**被 Manager 回合绕过。

**验收**：见 M-S08、M-S09、M-S11。

**依赖**：MGR-01、MGR-02、MGR-07。

**复用与新建**：复用 `bot/workflow.ts` 的分支触发点、`okr/due-checks.ts` 的周期检查、`agent-session` 会话、审计；新建事件去重与并发闸。

### MGR-09 真实经营任务验收（P0，新增）

**现状**：全部 E01–E15 证据均为工程夹具、guardrail-only、mock 路由或纯函数拼装（见《验收进展 V0.2》）；真实 Runtime 与真实试点均未开始。

**需求**

1. 定义管理质量的可观测指标：目标推进正确性、KR 口径正确性、任务可独立验收比例、一次交付的人工干预次数、无效计划返工率、单次有效交付成本。
2. 真实试点前置条件（缺一不可）：真实 Runtime 认证可用（当前 Codex 记录仍为 HTTP 401）、平台发布回执路径可登记、指标回填路径可用（C-05：目前只有人工录入）、真实成本或可核验零成本。
3. 试点记录格式：授权、版本化产物、人工验收、发布回执、观察窗口、平台数据、实际成本、复盘与失败证据（沿用《验收进展 V0.2》§4 口径）。
4. 分级验收：自动可判定（契约、门禁、编号一致性）→ 夹具级；需人工判断（交付质量、策略合理性）→ 人工级；需真实业务数据 → 试点级。**三者不得混写为同一结论。**

**验收**：见 M-S10。

**依赖**：MGR-03、MGR-04、MGR-06；MGR-05 首版能力选择为其输入。

**复用与新建**：复用 `acceptance/*`、`scripts/ah07-acceptance-fixture.ts`、`db/actual-costs.ts` 的成本口径；新建试点记录模板与管理质量度量表。

---

## 6. 新增契约（拟议，评审通过后实现）

> 所有契约为**提案层**结构，由宿主校验后落为既有实体（Task / Objective / KeyResult / Sprint / BotMessage / AuditLog）。

### 6.1 `ManagerTurn`

```ts
interface ManagerTurn {
  reply: string | null
  actions?: ManagerActionProposal[]
  questions?: string[]
}

interface ManagerActionProposal {
  kind:
    | 'propose_objective'
    | 'propose_plan'
    | 'propose_plan_patch'
    | 'dispatch_task'
    | 'review_delivery'
    | 'resolve_blocker'
    | 'request_approval'
    | 'propose_memory'
  payload: Record<string, unknown>
  reason: string
}
```

约束：`reply` 长度沿用现有 `REPLY_MAX_LENGTH = 500` 截断规则；`actions` 与 `questions` 可为空；宿主逐条校验 `kind` 合法性，未知 `kind` 整条拒绝。

### 6.2 `ManagerPlanProposal`

```ts
interface ManagerPlanProposal {
  summary: string
  objectiveProposal?: ObjectiveProposal
  keyResultProposals?: KeyResultProposal[]
  strategy?: string
  hypotheses?: string[]
  assumptions?: string[]
  items: PlanPreviewItem[]
  learning?: PlanLearning
}

interface KeyResultProposal {
  title: string
  target: number
  unit?: string
  dataSource: 'metric_snapshot' | 'publish_count' | 'task_completion' | 'actual_cost' | 'manual_evaluation'
  evaluator: string
  weight?: number
}
```

约束：`dataSource` 与 `evaluator` 必须是宿主已注册口径（由 `okr/kr-templates.ts` / `okr/scoring.ts` 导出）；否则拒绝并返回可修原因。`items` 沿用 `PlanPreviewItem` 并按 MGR-04 增补字段。

### 6.3 `PlanPatch`

```ts
interface PlanPatch {
  planId: string
  expectedVersion: number
  reason: string
  changes: PlanChange[]
  expectedImpact?: string
}

type PlanChange =
  | { type: 'add_task'; item: PlanPreviewItem }
  | { type: 'update_priority'; taskKey: string; priority: TaskPriority }
  | { type: 'update_pending_task'; taskKey: string; patch: Partial<PlanPreviewItem> }
  | { type: 'cancel_pending_task'; taskKey: string; reason: string }
  | { type: 'request_rerun'; taskKey: string; reason: string }
  | { type: 'change_dependency'; taskKey: string; dependsOnKey: string | null }
```

约束见 MGR-07 需求 3。`expectedVersion` 的真值来源见 MGR-07 需求 3 的版本说明（当前代码无计划版本概念，需新增）。宿主拒绝时返回结构化错误（错误码 + 字段 + 原因 + 可行修复），沿用 AH-01 的错误格式。

### 6.4 `CapabilitySpec`

```ts
interface CapabilitySpec {
  capabilityId: string
  label: string
  tools: string[]
  inputKinds: string[]
  outputKinds: string[]
  runtimeIds: string[]
  requiresHuman: boolean
  riskLevel: 'read' | 'write' | 'publish' | 'spend'
  requiresApproval: boolean
  status: 'available' | 'planned' | 'unavailable'
  estCostUsd: number
}
```

约束：只由 `plannerExecutionCapabilities()`、`tool-registry.ts` 与 Runtime 绑定生成；`status: 'planned'` 的工具不得被当作可执行能力返回给模型。

### 6.5 管理工具面（新建 `src/utility/bot/management-tools.ts`）

只读工具（模型可调用，宿主执行）：

| 工具 | 作用 | 数据来源 |
| --- | --- | --- |
| `get_project_state` | 项目、账号、SKU、Sprint、待办与阻塞概览 | `db/projects.ts`、`db/sprints.ts`、`db/tasks.ts` |
| `get_objectives` | 目标、KR、目标与实际差距、得分 | `db/okr.ts`、`okr/scoring.ts` |
| `list_tasks` | 任务清单、状态、优先级、依赖、阻塞原因 | `db/tasks.ts`、`db/task-lifecycle.ts` |
| `search_artifacts` | 可复用产物检索（已验收优先） | `db/assets.ts`、`acceptance/accepted-artifact.ts` |
| `list_capabilities` | 可用能力与执行者 | §6.4 |
| `query_metrics` | 已登记指标快照（**仅人工录入口径**，C-05） | `db/metrics.ts`、`okr/platform-observations.ts` |
| `get_budget` | 实际费用、预占、剩余额度、对账缺口 | `db/actual-costs.ts`、`db/analytics.ts` |
| `read_knowledge` | 领域知识与管理方法正文 | `knowledge/domain-catalog.ts`、技能文件 |

提案工具（不直接改状态，只产出卡片/提案记录）：

`propose_objective` · `propose_plan` · `propose_plan_patch` · `dispatch_task` · `review_delivery` · `resolve_blocker` · `request_approval` · `propose_memory`

工具调用协议（受限两阶段）：阶段一模型返回 `toolCalls[]`（**只读白名单内**）→ 阶段二宿主执行并回喂结果 → 阶段三模型给出最终 `ManagerTurn`。单回合最多 2 轮工具调用，避免无意义循环。

---

## 7. 上下文装配规范

| 层 | 内容 | 装配方式 | 边界 |
| --- | --- | --- | --- |
| Business | 项目、账号、SKU、业务画像、目标用户、渠道 | 固定摘要 | 常驻 |
| Objective | 目标、KR、目标与实际差距、得分、周期 | 固定摘要 | 常驻，KR ≤5 |
| Delivery | 任务积压、进度、阻塞、待验收、已有交付 | 固定摘要 + `list_tasks` 按需 | 摘要只给计数与前 N 条 |
| Resource | 能力、执行者、Runtime 绑定、技能与知识索引 | 固定摘要（计数）+ `list_capabilities` | 摘要只给计数 |
| Finance | 实际费用、预占、剩余额度、未对账缺口 | 固定摘要（金额） | 金额口径以 Store 为准 |
| Growth | 已登记指标快照 | 按需 `query_metrics` | **仅人工录入口径** |
| Learning | 已批准经验、实验与复盘 | 固定摘要（条数）+ `read_knowledge` | 沿用 `PLANNER_LESSON_PROMPT_LIMITS`（`src/utility/coordinator/planner.ts:98`） |
| Constraint | 用户授权、平台限制、风险与资金门禁 | 固定摘要 | 常驻，**优先级最高** |

规则：

1. 数字只能来自上下文，模型不得估算或编造（延续现有平台规则第 1 条）。
2. 索引类上下文必须有上限与「已截断」标注；模型不得声称看到未列出的条目（延续现有经验截断提示的写法）。
3. 对话回合与规划回合共用同一装配函数，避免两套事实源（C-03）。
4. 上下文膨胀以「摘要 + 按需查询」解决，不以提高上限解决。

---

## 8. 权限与门禁矩阵

| 操作 | 权限 | 落地路径 |
| --- | --- | --- |
| 查询项目数据 | 自动 | §6.5 只读工具 |
| 分析经营情况 | 自动 | Manager 回合内 |
| 提出任务计划 | 自动 | 提案卡片 |
| 执行已授权任务 | 授权范围内 | 既有 `TaskExecution` + 门禁 |
| 调整未开始任务优先级 | 项目授权内可自动 | Plan Patch + 审计 |
| 改变主要经营目标 | **CEO 确认** | 既有目标创建/审批链路 |
| 增加预算 | **CEO 确认** | `setProductionBudget` 等既有入口 |
| 对外发布 | **平台与用户授权** | `approve_publish` + 人工发布登记 |
| 实际广告花费 | **强制资金门禁** | FIX-02 预占与扣费链路，Manager 无例外 |
| 删除重要产物 | **风险确认** | 既有审批 + 审计 |
| 修改已批准内容 | **原审批失效** | E12 语义（审批绑定版本） |
| 变更已验收产物 | **禁止静默修改** | MGR-07 硬约束 |

---

## 9. 事件驱动与异常恢复

| 事件 | 触发点 | Manager 职责 | 处置选项 |
| --- | --- | --- | --- |
| `ceo_request` | CEO 新消息 | 理解需求、澄清、提案 | 回答 / 提问 / 提计划 |
| `task_failed` | `bot/workflow.ts` 失败分支 | 分析阻塞与恢复方式 | 重试 / 改计划 / 请求确认 / 升级 |
| `task_review_ready` | 待验收分支 | 判断交付质量与下一步 | 建议通过 / 返工 / 继续 |
| `metric_updated` | `okr/service.ts` 指标写入后 | 判断是否调整策略 | 继续 / 调计划 / 记录假设 |

约束：

- 事件**去重**：同一项目同类事件在窗口内合并为一次回合。
- **上限**：单回合 ≤2 轮工具调用、≤1 次重规划；自动恢复重试沿用 `MAX_CONSECUTIVE_FAILURES = 2`。
- **并发**：同项目同时只允许一个 Manager 回合与一个执行循环。
- **不做**：持续运行 Heartbeat、完整事件总线、心跳式轮询（原则 V0.2 §5 首轮不做通用框架）。

---

## 10. 验收场景与证据分档

| 编号 | 场景 | 通过依据 | 证据档位 |
| --- | --- | --- | --- |
| M-S01 | 复合需求（「推广效果不好，分析原因，要不要停小红书」） | 一次回合内返回 `reply` + 多个提案 + 待澄清问题；提案按白名单校验；无编造数字 | 夹具 |
| M-S02 | 管理上下文完整且有界 | 8 类上下文齐备；产物/指标/经验索引超限时有截断标注；对话与规划共用同一装配 | 夹具 |
| M-S03 | 目标与计划联合 | 同一次规划产出目标/KR 提案与任务；KR 绑定真实口径；无活跃目标且属探索性任务时不强建 OKR；目标变更需 CEO 确认 | 夹具 |
| M-S04 | 目标驱动任务契约 | 每项任务带 `objective/contributesTo/priority/acceptanceCriteria/inputRefs`；`contributesTo` 越界被拒；探索性任务不被强拆成多角色 | 夹具 |
| M-S05 | 能力驱动委派 | 首版至少能按真实已授权能力选出执行者；未注册/未授权能力被明确拒绝 | 夹具 → 真实 Runtime |
| M-S06 | 管理技能生效 | 四个管理技能被真实加载并影响规划/评审输出；加载范围可追溯（来源、版本、哈希） | 夹具 |
| M-S07 | Plan Patch | 未启动任务的增删改生效；运行中任务被拒并指向取消机制；已验收产物与已批准发布不被静默修改；版本不匹配被拒 | 夹具 |
| M-S08 | 事件驱动 | 四类触发各产生一次回合；重复事件去重；同项目不并发；频控生效 | 夹具 |
| M-S09 | 门禁不被绕过 | Manager 提案无法绕过发布审批、资金门禁与审批版本绑定；未授权发布/扣费被宿主拦截 | 夹具（**需补端到端**，沿用 E10/E11 未验证结论） |
| M-S10 | 真实经营任务闭环 | 真实 Runtime + 真实发布回执 + 真实指标 + 真实成本记录 + 人工验收 | **真实试点（当前未验证）** |
| M-S11 | 成本与频率边界 | 单回合模型调用次数、工具轮次、耗时与费用可计量且在上限内 | 夹具 |
| M-S12 | 领域中立 | 新增 Manager 上下文/工具/契约中无平台 ID 与渠道特化分支；换域只改配置、知识与技能 | 夹具 |

**分档纪律**（沿用《验收进展 V0.2》口径）：夹具结论不得写成「已验收」；guardrail 单测不得写成端到端「无发布/无扣费」；纯函数引用拼装不得写成「技能实际加载」；真实 Runtime 与真实试点在未取得证据前一律标注「未验证」。

---

## 11. 与既有工作包的映射

| 本规格工作包 | 对应 AH 工作包 | 对应 FIX | 关系 |
| --- | --- | --- | --- |
| MGR-01 | AH-01（结构化错误与一次重规划） | FIX-04.1 | 复用错误格式与一次修复机制 |
| MGR-02 | AH-07（真实 Agent 与经营闭环验收） | FIX-07（迁移兼容） | 上下文装配需带迁移兼容 |
| MGR-03 | AH-02、AH-06 | FIX-04.2-04.3 | **不重复** learning 与执行契约 |
| MGR-04 | AH-02 | FIX-04.4 | 复用能力表校验，新增目标维度 |
| MGR-05 | AH-02 | FIX-04.4 | 扩展角色→能力 |
| MGR-06 | AH-07 | FIX-07 | 复用技能装载与 trace |
| MGR-07 | AH-06 | — | 新增，Sprint 语义复用 |
| MGR-08 | AH-03（受控 Runtime）、AH-07 | — | 复用受控调用与预算；新增判断层 |
| MGR-09 | AH-05、AH-07 | FIX-06（验收文档真实性） | 复用验收分档纪律 |

---

## 12. 实施顺序与依赖

```
MGR-02 经营上下文 ──┐
                   ├─→ MGR-01 管理对话 ─→ MGR-03 目标与策略 ─→ MGR-04 任务拆解 ─┐
MGR-06 管理技能 ───┘                                                          ├─→ MGR-09 真实业务验收
                                                        MGR-05 能力委派 ──────┘            │
                                                                                          ▼
                                                              MGR-07 动态计划 ─→ MGR-08 主动管理
```

实施批次建议（每批一个可评审 PR）：

| 批次 | 内容 | 出口条件 |
| --- | --- | --- |
| B1 | MGR-02 上下文层 + MGR-06 四个管理技能 | M-S02、M-S06 通过 |
| B2 | MGR-01 管理对话 | M-S01 通过 |
| B3 | MGR-03 目标联合 + MGR-04 任务契约 | M-S03、M-S04 通过 |
| B4 | MGR-05 能力委派（首版） | M-S05 通过（真实 Runtime 待验） |
| B5 | MGR-07 Plan Patch + MGR-08 事件驱动 | M-S07、M-S08、M-S09、M-S11 通过 |
| B6 | MGR-09 真实试点 | M-S10 取得真实证据 |

MGR-05 的完整泛化可推迟，但 B4 首版必须能让试点选出**真实可用的执行者**。

---

## 13. 完成定义（DoD）与测试矩阵

### 13.1 DoD

1. 本文 §5 的每条需求都有对应实现与测试，或有明确的「人工/试点」标注。
2. 新增契约均有 zod schema、结构化错误码与错误信息模板。
3. M-S01～M-S12 全部有对应自动化测试或试点记录；夹具与真实证据分档标注。
4. 领域中立检查通过：新增 Manager 文件中不出现平台 ID 与渠道特化分支。
5. 成本边界可测：单回合模型调用与工具轮次上限有测试覆盖。
6. 门禁不被绕过：Manager 路径不新增绕过发布审批、资金门禁与审批版本绑定的通道。
7. 文档同步：本文与《架构原则 V0.2》《验收进展 V0.2》口径一致，不出现「目标能力写成已实现」。

### 13.2 测试矩阵（新增）

| 测试文件 | 覆盖 |
| --- | --- |
| `bot-management-context.test.ts` | 8 类上下文装配、索引截断标注、对话与规划同源 |
| `bot-management-turn.test.ts` | `ManagerTurn` 解析、提案白名单拒绝、复合需求分派 |
| `bot-management-tools.test.ts` | 只读工具返回真实数据、无编造、越权拒绝、工具轮次上限 |
| `planner-objective-proposal.test.ts` | KR 数据源与评估器校验、目标需 CEO 确认、探索性任务不强建 OKR |
| `planner-task-contract.test.ts` | `contributesTo` 越界拒绝、`priority/inputRefs` 落库、复用既有验收字段 |
| `bot-plan-patch.test.ts` | 6 种变更、运行中任务拒绝、版本不匹配拒绝、审计留痕 |
| `bot-manager-events.test.ts` | 四类触发、去重、并发闸、频控 |
| `management-skills.test.ts` | 四技能加载、加载范围 trace、影响规划输出 |
| `manager-domain-neutrality.test.ts` | 新增 Manager 文件无平台 ID/渠道特化 |

---

## 14. 未验证项、风险与前置条件

### 14.1 当前未验证项（沿用《验收进展 V0.2》）

- 真实 Runtime：Codex 最近记录仍为 HTTP 401；Claude 未取得真实调用证据。
- 真实付费：可信上限缺失，`maxUsd: null` 继续阻断。
- 真实试点：SaaS 推广试点与电商试点均未开始；无真实发布回执、平台观测与实际成本。
- E10 / E11：仍为 guardrail 单测，未走端到端发布/扣费入口。

### 14.2 本规格引入的新风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Manager 回合增加模型调用与成本 | 单回合成本上升、响应变慢 | 工具调用上限、事件去重、频控、单回合只读优先 |
| 提案自由度过大导致越权 | 发布/扣费被绕过 | §8 权限矩阵 + 提案不直接改状态 + 宿主终审 |
| 上下文膨胀 | 提示词成本与噪声上升 | 摘要 + 按需查询 + 索引上限 |
| 目标层扩张导致 OKR 与任务双轨 | 口径分裂 | 目标提案必须绑定既有评估器；草案仍由 `okr/draft.ts` 生成 |
| 技能与现有 Worker 技能混淆 | Manager 误用领域技能 | 技能 scope 标注 + 装配时区分管理域与执行域 |
| 依赖新增 schema 列 | 迁移风险 | 可空列 + 迁移备份（沿用 `openDatabase` 升级前备份策略） |

### 14.3 真实试点前置条件

1. 真实 Runtime 认证可用（至少一个 CLI Runtime 能稳定出结果）。
2. 平台发布回执登记路径可走通（人工发布 + 回执登记）。
3. 指标回填路径可用：当前只有人工录入（C-05），试点需明确「谁在什么时候录入哪个口径」。
4. 真实成本或可核验零成本（不得用系统估价充当花费）。
5. CEO 在场确认目标、预算与对外发布授权。

---

## 15. 待裁定决策点

| 编号 | 决策 | 建议 | 影响 |
| --- | --- | --- | --- |
| D-MGR-01 | Manager 回合的模型调用上限 | 2 轮（工具 + 终答），可选第 3 次重规划 | MGR-01 / MGR-08 成本 |
| D-MGR-02 | 只读工具是否允许模型直接调用宿主 API | **不允许**，一律经 §6.5 白名单 | 安全边界 |
| D-MGR-03 | 是否改造 skill-loader 支持嵌套目录 | 首版**不改**，扁平化 | MGR-06 |
| D-MGR-04 | 目标提案是否允许模型直接指定 KR 权重 | **不允许**，权重由既有模板规则决定 | MGR-03 一致性 |
| D-MGR-05 | 是否支持多前置依赖 `dependsOnKeys` | 首版**不做**（图算法变更），用 `parentTaskId` + `change_dependency` | MGR-04 / MGR-07 |
| D-MGR-06 | Plan Patch 是否允许修改已验收任务 | 首版**只允许未启动任务** | MGR-07 |
| D-MGR-07 | 事件去重窗口 | 建议同项目同类事件 10 分钟内合并 | MGR-08 |
| D-MGR-08 | 试点选题 | SaaS 推广 + 电商各 1 个（沿用原则 V0.2 §4） | MGR-09 |

---

## 16. 与上游提案的逐条差异对照

| 提案条目 | 本规格处置 | 差异原因 |
| --- | --- | --- |
| §三 MGR-01 意图升级 | 采纳，改为 `ManagerTurn` + 提案 + 问题 | 同意「不新增意图枚举」 |
| §四 MGR-02 管理上下文 | **改写**：抽出对话与规划共用层 + 补 6 类缺口 | 原方案把对话上下文当作空白（C-03） |
| §四 工具「直接复用 Tool Registry」 | **修正**：Tool Registry 只是查表，需新建工具面 | C-02 |
| §五 MGR-03 目标联合规划 | 采纳，追加 KR 数据源与评估器校验 | 需要与既有 KR 模板对齐 |
| §六 MGR-04 任务契约 | 采纳，`priority/acceptanceCriteria/execution` **复用不新建** | 既有 `Task` 已有这些字段 |
| §七 MGR-05 能力委派 | 采纳（P1），首版只开放已授权能力 | 原则 V0.2 §5 |
| §八 MGR-06 管理技能 | 采纳，**改为单层 md 格式** | C-01 |
| §九 MGR-07 管理工具 | 采纳，工具面改为新建文件 | C-02 |
| §十 MGR-08 Plan Patch | 采纳，加版本与边界硬约束 | 需与审批版本绑定一致 |
| §十一 MGR-09 事件驱动 | 采纳，**四类触发**、去重、并发闸、频控 | 提案已明确不做 Heartbeat |
| §十二 14 天推广案例 | 作为**验收场景模板**保留，非完成状态 | 与提案一致 |
| §十三 九个工作包 | 保留编号与优先级，调整依赖与批次 | 与既有 AH/FIX 的映射需要落进文档 |
| §十四 MVP Gate 6 项 | 改写为 M-S01～M-S12 并分档 | 「0/6」不是验收依据 |
| §十五 架构原则 | **采纳并追加领域中立红线** | 原则 V0.2 §2「Bot Manager 保持领域中立」 |

---

## 17. 变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| V1.0 | 2026-12-15 | 初稿。基于 `fix/ade-harness-v0.2@8a99143` 源码核查，将 PM 提案落成九个工作包、契约、验收场景与工作包映射；记录五处事实修正。**本文不含任何已实现声明。** |
