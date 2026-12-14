# TK-Money · Accountable Bot Manager Harness 架构设计

> **Goal-driven · Accountable Manager · Agent-centric · Know-how-driven · Evidence-based · Workflow-optional**  
> 版本：V1.3.1（代码评审修订稿）｜日期：2026-12-14  
> 适用仓库：`Oh-Agent-AI/tk-money`  
> 已审查代码基线：`main@47fa1b96bd3b4dd06efab4faf38139d8aef047f0`（= `origin/main`，2026-12-14 逐项复核；`db48b98` / `ff5ac82` / `70ed7f9` 为历史审查基线，§1 各行以「基线」列标注 provenance）  
> 上一版：`TK_MONEY_AGENT_CENTRIC_ADE_DESIGN_V1.2.md`（V1.3 为其修订稿；本 V1.3.1 是 V1.3 的代码基线复核修订，架构决策未变）  
> 建议存放：`docs/TK_MONEY_ACCOUNTABLE_BOT_MANAGER_HARNESS_V1.3.1.md`

## 本次修订与代码基线

评审基线为 `main@47fa1b9`（= `origin/main`，2026-12-14 复核），主线历史为 `70ed7f9` → `a1482fd` → `43db1a9` → `47fa1b9`。**`feat/bot-memory@bbfbaa9` 已由 `47fa1b9` 合入 main 并推送 origin/main**（`git merge-base --is-ancestor bbfbaa9 main` 与 `… origin/main` 均返回 0），其记忆、分页、文件所有权、串行导出与 Planner 注入的实现或修复已在主线，**不再是待合入分支，AC-00 / AC-01A-FIX 应转为回归核验而非重新实施**。`db48b98` / `ff5ac82` 保留为历史审查基线，§1 各行以「基线」列标注论断对应的版本。本文结论来自静态源码和 Git 检查，未运行测试。

| 工作包 | 已有基础与剩余验收 |
|---|---|
| AC-01A | 当前复盘获批可写项目 Memory，OKR 可读取。对话与 Planner 共享的记忆输入已在 `main`（`bbfbaa9` → `47fa1b9`）。复用该实现，补必需管理 Skill 正文和版本、任务相关性、记忆 ID、计划采纳和结果回看。 |
| AC-01B | 复用计划预览、幂等确认及账号阶段复核。补缺失、自引、循环及确认时上游被过滤的依赖处理。依赖解析失败须阻断受影响任务并说明原因。 |
| AC-02 / 03 | 复用已有会话、Runtime 绑定、运行记录与产物。当前有下游的待验收任务存在自动通过路径。下游启动前须核对适用的质量门禁和通过验收的明确产物版本。 |
| AC-04A / 04B | 现有模型回合是 interpret / plan / summarize，失败计数在内存 `Map`（`MAX_CONSECUTIVE_FAILURES = 2`），定时入口主要检查 OKR。补持久化管理事件及有界恢复。现有预算检查基于已花费和预估，仍需验证并发预占、外部对账及真实执行入口。 |

知识部分以 V1.4.1 企业知识库 RFC 为专项补充。Cloud V1.3.1 是统一执行清单。两份文档与本 RFC 共用 AC 编号。

## 0. 架构决策摘要

TK-Money 是面向跨境电商的智能体协作与 Know-how 开发环境（ADE），而不是通用工作流平台。CEO 提出经营意图、目标及授权；Bot Manager 通过 OKR、敏捷计划和 Kanban 管理业务，按任务需要组织不同 Agent、专业知识、工具、模型及数据完成交付。工作方法经过验证后，可以沉淀为 Skill、脚本、模板或可执行 Workflow。

**核心架构判断：智能体和 Know-how 的组合是主体；Workflow 是可选的协作方式；LangGraph 是可选的 Workflow 实现。移除 LangGraph 后，需求理解、任务计划、跨 Agent 协作、验收、看板及 OKR 复盘仍应正常工作。**

核心闭环：CEO 需求 → 明确目标与约束 → 按需关联或建立 OKR → 滚动 Plan → 业务 Task → 选择能力与 Know-how → 执行与产物交接 → 可信验收 → 经营复盘 → 更新计划或沉淀知识资产。

**V1.3 的关键变化：Bot Manager 是交付责任型管理智能体（Accountable Manager Agent），而不只是需求分类器、Planner 或派工器。** 它在 CEO 授权内持续观察、决策、派工、验收、恢复和复盘，直至取得可信交付，或明确报告无法继续的原因、证据、下一步选项与责任归属。这里的“负责”不等于保证任何任务必然成功；外部服务、资源和权限均存在客观限制。

Bot Manager Harness = 现有 Agent Session + 管理 Skills + 项目 Memory + 事件上下文 + 可信管理工具 + 有界管理回合 + 交付 Evals。它是现有业务模块的组合与补齐，不是新建一个通用 Agent Framework。Kernel 负责确定性状态、授权和证据，Manager 负责非确定性管理决策。

首个验证目标是无 LangGraph、跨至少两种 Agent Runtime 的真实视频交付，故意注入一次可恢复失败，观察 Manager 是否能自主诊断、合法恢复、验收并在下一轮使用经验。无法执行真实工具时必须标记为 Mock 或阻塞。

### 0.1 ADR：相对 V1.1 的决策

| ID | V1.2 决策 | 对旧版本的修正 |
|---|---|---|
| ADR-19 | ADE First，不是 LangGraph First | 撤销 LangGraph 作为核心架构依赖及 P0 前置条件 |
| ADR-20 | Task 以交付目标、能力、输入、验收描述工作 | 不先固定 Graph 节点或 Agent 品牌；实际派工记录绑定 |
| ADR-21 | Role、Agent Runtime、Model、Skill、Tool 分离 | 不把 Codex、MiniMax 等名称等同于生图、视频能力 |
| ADR-22 | 通过可验证 Artifact 实现跨 Agent 交接 | 不依赖共享聊天记录或 Agent 之间自由对话作为唯一协作机制 |
| ADR-23 | Know-how 采用渐进式沉淀 | 优先 Skill/脚本/案例；达到标准化条件后再固化 SOP |
| ADR-24 | Workflow 与执行框架按需使用 | Task 既可直接委派 Agent，也可调用函数、人工或已发布 Workflow |
| ADR-25 | 优先验证无 Graph 的真实跨 Agent 交付 | Loomkit 整体转换与 LangGraph 集成降为条件性 P1 |
| ADR-26 | 复盘优化协作和经营系统 | 允许调整能力绑定、Skill、上下文、资产、工具、策略、Workflow |

继承 ADR-11–18：OKR + Agile + Kanban，Task 独立，Plan 与 SOP 分离，Agent 提议目标而程序验证和计算，可信护栏及最小改进。ADR-14 中“LangGraph 编排单次 Run”仅适用于已选择 LangGraph 的 Workflow；普通 Agent/Function/Human Task 不创建 Graph Run。V1.0/V1.1 与 V1.2 中保留的原则继续有效，所有冲突以 V1.3 为准；Loomkit 端口映射和媒体约束仍可作可选迁移参考。

### 0.2 ADR：相对 V1.2 的新增决策

| ID | V1.3 决策 | 最小落地 |
|---|---|---|
| ADR-27 | Accountable Manager：对交付负责，不仅生成计划 | 现有 Bot Runtime 增加管理回合，接入失败、验收和阻塞事件 |
| ADR-28 | 事件优先、Heartbeat 兜底 | 可靠唤醒 + 单项目串行决策；有工作才唤醒，不空转 LLM |
| ADR-29 | Manager 拥有自己的管理 Know-how | 复用 Skill Loader，必需管理 Skill 正文可证明已加载 |
| ADR-30 | Memory 必须读写闭环 | 复用 project_memory、任务与审计；决策加载相关经验，保留出处 |
| ADR-31 | Manager 使用受控管理能力 | 复用业务函数及校验；优先结构化 Action 适配，按需 MCP |
| ADR-32 | 交付判定基于证据，运行结束不等于任务完成 | 机械验证 + 必要语义评价 + 业务验收；拒绝虚假成功 |
| ADR-33 | 有界恢复、明确退出与升级 | 恢复预算、次数、期限持久化；外部结果未知先对账 |
| ADR-34 | 管理能力由 Evals 衡量并随版本回归 | 固定案例、故障注入、真实小额纵向交付；Skill 变更需回归 |

不采用 Paperclip 或 OpenClaw 作为第二套运行时；借鉴其管理模式和知识组织。LangGraph 仍为可选生产能力，不是管理回合的前置条件。

## 1. 现有代码基线与问题

以下为对固定 Git 提交的静态代码审查结果。**「基线」列标注每行论断所依据的提交**：`47fa1b9` 表示 2026-12-14 在当前 main 上重新核对；`db48b98` 表示沿用前序审查结论、本次未重新验证，不得当作当前现状。本次未运行测试。

| 现有模块 | 基线 | 实际实现 | V1.3 改造 |
|---|---|---|---|
| `bot/conversation.ts`、`bot/context.ts` | `47fa1b9` | 主 Agent 识别 goal/chat/status_question/control；上下文包括项目、账号、SKU、当前 KR、近期对话，**并每回合渲染项目记忆段**（`selectMemoryForPrompt` + `renderMemoryPromptSection`） | 扩展需求契约与分流，保留常驻会话；记忆注入已在主线，改为补选择依据、记忆 ID 与使用证据 |
| `bot/runtime.ts` | `47fa1b9` | `startGoalPlan` 调用 Planner，`withOkrDraft` 在无活跃目标时追加草案 | 先判断是否需 OKR；先明确目标与约束再生成业务计划 |
| `coordinator/planner.ts` | `47fa1b9` | 规则计划提供参考基线，Agent 生成 Task List；Zod 与账号/SKU 校验；**已注入项目记忆**（`store.listProjectMemory` → `renderMemoryPromptSection`） | 生成业务 Task、能力需求与交接契约；可选择已发布 SOP；严格依赖校验；补记忆 ID、任务相关性与采纳证据 |
| `okr/draft.ts`、`kr-templates.ts` | `47fa1b9` | 30 天默认周期（`CYCLE_DAYS_DEFAULT = 30`）、账号阶段模板、最多 5 个 KR、部分缺数据以 0 兜底（`?? 0`） | 模板可用但不覆盖明确要求；缺数据标记未知；增加合法指标验证 |
| `bot/actions.ts` | `47fa1b9` | CEO 确认后先 `confirmPlan` 建任务，再 `createObjectiveFromDraft` 建 OKR；目标创建失败只如实说明，**不阻断**已确认的执行 | 对确需新目标的计划先完成一致性提交，再允许派工 |
| `bot/workflow.ts`、`task-selection.ts` | `47fa1b9` | 当前按单上游 `parentTaskId` 串行选择任务，父任务 done/review 可解锁；失败计数为内存 `Map`（`MAX_CONSECUTIVE_FAILURES = 2`） | 保留业务级调度，支持跨 Agent 交接与实际能力绑定；不重复派可选流程的内部步骤 |
| `db/task-lifecycle.ts` | `db48b98` | Task 状态、验收、发布记录等业务规则 | 保留为业务生命周期权威 |
| `agent-session/` | `47fa1b9` | Codex app-server、ACP（DSH、MiniMax Code）、CLI resume 等会话驱动已整合 main | 复用会话；按用途、任务和 Run 隔离上下文与授权 |
| `executor/skill-prompt.ts` | `47fa1b9` | 技能正文注入、去重，`SKILL_SECTION_CHAR_CAP = 12_000` 字符截断 | 显式加载必要知识；渐进式读取 references；不新建知识引擎 |
| `guardrails/` | `db48b98` | 已有角色、阶段、预算等业务护栏 | 保留；补齐外部副作用的可信校验、并发预占和幂等缺口 |
| `okr/` | `47fa1b9` | 指标评估、周报、复盘、项目记忆；`okr/review.ts` 经确认复盘写 `project_memory` 并同步重写 `MEMORY.md` | 关联业务结果与任务/SOP 版本；按证据生成改进工作 |
| `package.json` | `47fa1b9` | 未引入 LangGraph 依赖；vitest ^3.0.7，typecheck 分 node/web | 核心阶段不引入；确有生产需求后单独验证可选适配 |

### 1.1 Bot Manager 基础设施专项差距

| 能力 | 源码现状（固定提交） | V1.3 缺口 |
|---|---|---|
| 身份 | `db/bot-profiles.ts` 每项目一份 name/tagline/instructions，CEO 可配置 | 角色稳定，补交付责任说明和管理 Skill 绑定 |
| Manager 会话 | `bot/turn.ts` 的 `phase` 为 `interpret` / `plan` / `summarize`，使用量或累计字符触发轮换 | 复用同一驱动增加 manage 回合（与既有 summarize 并列，不替换）；换会话后显式重建工作状态 |
| Skills | `skills/skill-loader.ts` 仅扫描目录顶层 .md；`executor/skill-prompt.ts` 注入 Worker 正文，约 12,000 字符上限 | Manager 的 Planner 主要看技能元数据，缺明确管理技能正文；兼容标准目录、加载证明 |
| Memory | `okr/review.ts` 确认复盘时写 `project_memory`（并同步 `MEMORY.md`），`db/okr.ts` 有 list/update/delete；**`bot/context.ts` 与 `coordinator/planner.ts` 已在 `47fa1b9` 显式读取**（`memory/prompt-memory.ts`，`PROJECT_MEMORY_LIMITS = { entryChars: 200, count: 30, totalChars: 2000 }`） | 读取已具备；补任务相关性、记忆 ID、计划采纳记录、结果回看与使用证据 |
| 工作状态 | 对话 Context 有项目、OKR、进行/异常任务、审批及最近 20 条消息（每条 300 字符） | 完整就绪 Backlog、当前事件、产物、尝试、预算及管理检查点按需加载 |
| 管理工具 | `bot/actions.ts`、`db/store.ts` 有内部服务；`tools/tool-registry.ts` 含大量 planned 工具 | 无完整可调用管理能力；暴露真实实现并区分已接入、未知、未授权 |
| 事件 | `utility/index.ts` 启动约 30 秒检查 OKR，之后每 10 分钟；任务循环由确认/恢复等启动 | OKR 定时检查不是 Manager 心跳；补任务结果/审批/超时唤醒与重启核对 |
| 恢复 | `bot/workflow.ts` 失败后通常 Needs You 并停止，失败计数在内存 `Map`（`MAX_CONSECUTIVE_FAILURES = 2`）；`db/store.ts` 重启标记中断 AgentRun 失败 | 不等于自动恢复，重试策略、历史次数及外部对账需持久化；既有 2 次上限是内存态且按连续失败计，不可当作 §7.6 的持久化恢复额度 |
| 验收 | `bot/workflow.ts` 对有下游的 review 自动调用 approve；无下游通常人工验收；`db/task-lifecycle.ts` 检查产物与发布记录 | 下游存在不能替代质量证据；补显式验收规则及恢复路由 |
| Worker | `executor/task-executor.ts` 仍有一次性 `runStructuredCli` 调用，角色绑定 Runtime | 逐步统一契约而非强制一次迁移所有 Worker；跨 Runtime 实测 |
| 权限 | Guardrails 检查角色、阶段、预算、审批等；会话服务的 Bot 权限交互与面板会话不同 | 工具真正可调用且不可绕过；不可假定 ACP/Codex 自带权限已覆盖 ADE 业务授权 |

现有基础设施具有复用价值，但上述缺口意味着当前尚不是完整的交付责任型 Manager。不要把已存数据、会话在线、工具登记、任务自动批准分别等同于记忆已使用、工作持续推进、工具真实可执行、产物已合格。

现有主要问题：先计划后 OKR；任务与 KR 未显式绑定；Planner 已注入 Project Memory（`47fa1b9`），但仍缺当前 OKR 的完整事实、记忆 ID 与采纳证据；依赖失效可能被置空；任务粒度混杂。V1.3 优先修复这些业务契约，打通 Manager 的 Skill/Memory/事件/验收/恢复，验证独立于 Graph 的多 Agent 协作；不扩大旧任务循环为通用流程引擎。复杂媒体生产仅在有稳定复用需求时引入 Graph。

合并提交 `e5346c5` 记录 355 通过、1 跳过；不能将该记录认定为 `db48b98` 的 CI 结果。新方案所有接口、枚举及表结构均为待实现规格。

## 2. 总体架构与职责边界

```mermaid
flowchart TD
 CEO[CEO: 目标 / 预算 / 授权] --> BM[Bot Manager]
 EV[任务结果 / 审批 / 超时 / CEO / Heartbeat] --> BM
 KBM[Manager Skills / Memory / Context] --> BM
 BM --> MG[受控管理 Action / Kernel]
 MG --> OKR[OKR / KR]
 MG --> PLAN[Plan / Backlog]
 OKR -.目标贡献.-> PLAN
 PLAN --> TASK[Kanban: 业务 Task]
 TASK --> DIS[业务级派工与能力选择]
 KB[Know-how: Skills / Memory / Assets / Recipes] --> BM
 KB --> DIS
 DIS --> A[Agent Session: Codex / ACP / CLI]
 DIS --> F[Function / Human]
 DIS --> W[可选 Workflow Adapter]
 W --> G[可选 LangGraph / 已审查脚本]
 G --> A
 G --> F
 A --> HOST[可信能力入口: Tools / MCP / Models / Guardrails]
 F --> HOST
 HOST --> OUT[Artifact / Verified Outcome]
 OUT --> TASK
 OUT --> EV
 OUT --> NEXT[下游 Task 的输入引用]
 NEXT --> DIS
 OUT --> MET[经营指标 / 复盘]
 MET --> BM
 BM --> DEV[知识 / 工具 / SOP 改进 Task]
 DEV --> KB
```

| 责任 | 所有者 | 不承担 |
|---|---|---|
| 经营目标、计划、WIP、优先级、交付决策及异常恢复 | Bot Manager + 业务服务 | 具体媒体工具实现、绕过验收或自授权限 |
| 唤醒、领取、超时、状态对账与硬约束 | 现有 Kernel / Task Lifecycle | 用 LLM 代替事务、时钟或授权判断 |
| 业务任务领取、授权、依赖与验收 | 现有 Task Lifecycle / Dispatcher | Agent 内部推理与工具顺序 |
| 专业执行 | Agent Session / Function / Human | 自行变更经营目标或授权 |
| 知识与上下文 | Skills、项目记忆、资产引用 | 新的通用编排引擎 |
| 可选 SOP 内部调度 | 对应 Workflow Adapter（若使用 Graph 则由其 Runtime 管理节点） | 重复领取业务 Task |
| 硬约束、费用、回执 | 可信宿主与现有 Guardrails | 经营策略决策 |

现有 Task 调度器选择业务工作，Agent 可以在授权范围内自主选择内部步骤。只有选用已发布 Workflow 时，才由对应运行时管理该次流程内部顺序。不要引入第二个业务调度器。所有执行路径使用同一任务生命周期、资产、审批、预算和审计契约；核心管理模块不能依赖 LangGraph 类型、Checkpoint 或 Graph Node ID。

### 2.1 协作模式选择

| 模式 | 何时使用 | 示例 |
|---|---|---|
| 单 Agent 自主执行 | 目标清楚、方法不确定或仅需一位专业员工 | 市场研究、分镜设计 |
| 多 Agent 任务协作（默认复杂业务） | 工作可拆成独立交付，不同 Runtime/Skill/Tool 各有优势 | 分镜 → 生图 → 视频 → 合成 |
| 确定性执行 | 算法、转换、验证、录入无需推理 | FFmpeg、费用统计、哈希校验 |
| 人工任务 | 物理操作、必须人确认的业务动作 | 商品素材补充、人工发布 |
| 已发布 Workflow（可选） | 重复量高、流程稳定，需要并行汇聚、自动返工或中断恢复 | 多镜头批量生产 |

模式不是成熟度强制等级。多个 Agent 也可以长期通过任务交接协作，不必最终转为 Graph。选择依据是实际稳定性、成本、复用频率、控制复杂度和可验证收益。

## 3. CEO 需求理解与分流

保留现有 `Bot.send` 与结构化 Agent 输出；避免把每次闲聊都送进规划链。拟议意图分组：

| 意图 | 示例 | 处理方式 |
|---|---|---|
| goal | 本月验证泰国童鞋盈利可行性 | 设计或修订 OKR，提出计划 |
| execute | 给 SKU A 制作 3 条视频 | 创建业务 Task，可关联已有 KR；优先复用已有能力和适用 SOP |
| develop | 优化生图成本、改进分镜方法 | 创建 Skill、工具或 SOP 候选改进任务 |
| knowledge | 补充产品卖点与素材 | 更新有来源的项目资料 |
| review | 为什么本周订单不足 | 读取真实指标，形成复盘和建议 |
| query / chat / control | 现在进度如何、暂停发布 | 确定性查询或受控操作；不创建新 OKR |

Intent 是路由结果，不是权限。暂停、恢复、创建目标、支付和发布的授权仍由业务服务判断。

### 3.1 最小需求契约（建议）

```ts
interface RequirementDraft {
  sourceMessageId: string;
  intent: 'goal' | 'execute' | 'develop' | 'knowledge' | 'review' | 'query' | 'chat' | 'control';
  goalText: string;
  scope?: { accountTrackIds?: string[]; skuIds?: string[] };
  deadline?: string;
  maxCostUsd?: number;
  successCriteria: string[];
  assumptions: string[];
  unresolved: string[];
}
```

必须保留 CEO 原话与结构化提取的对应关系。明确约束不可丢失；缺失的非关键参数可提出合理默认值并标记建议，影响预算、市场、关键验收或授权的歧义需澄清。现有活动目标可用于普通执行需求，不因新指令擅自重写。新目标冲突时展示调整建议与影响，CEO 批准后生效。

### 3.2 上下文装配

Manager 每轮明确读取当前 OKR/KR/数据可用性、计划/未完成 Task/WIP、账号阶段和能力、SKU/资产、剩余授权预算、项目记忆、可用 Agent/Skill/Tool 能力、可选 SOP 与近期对话。避免仅依赖常驻会话“记得”。规划阶段先读取摘要及相关经验，按需检索详细资料。上下文是事实和参考，不是额外授权；从商品资料或网页获得的文本不得改变系统权限。

## 4. OKR：经营目标与成功标准

OKR 是业务结果的衡量方式，而不是工作清单。CEO 负责确认目标与资源约束，Bot Manager 提出合理 Objective 和 KR，现有 OKR 模块计算基线、实际值与评分。仅在新经营目标或经批准的调整时创建新周期；普通 Task 可以关联已有目标，或在无关联时说明原因。

### 4.1 KR 的最小信息

沿用现有 `OkrDraft`、`OkrDraftKr`、`KrMetricSpec`，尽量不新增重复模型。每条 KR 至少具有：标题、指标类型、数据源与维度、基线及状态、目标值、单位、方向、观察窗口、必要的最小样本/判定规则及权重。目标值由 CEO 明示或由 Agent 提议，指标口径由确定性能力验证。

- 现有阶段模板继续作为合法指标的候选及默认值。不能因模板默认周期 30 天而覆盖 CEO 明确的 7 天要求。
- 对没有可信基线的指标，使用 unknown/unavailable 状态；不以真实 0 冒充缺失。评分算法、展示和历史迁移需共同支持这一语义。
- 指标未接通时允许提出“建设数据采集能力”的工作任务，但不得把不可计算 KR 伪装成可计算的已批准目标。
- 合规、预算、权限属于硬约束，不能通过其他 KR 高分抵消。可额外观测护栏拦截作为诊断数据，但不激励隐藏违规尝试。
- 生产视频数量通常是计划或领先指标，除非该交付本身就是 CEO 的目标。真实经营 KR 采用有效成交、利润、有效测品等定义。

### 4.2 示例：7 天童鞋测品

以下为示意，非真实业务数据。CEO 提出“7 天用 100 美元测 5 款童鞋，筛选出有盈利潜力的商品”。

| 类别 | 内容 | 验证 |
|---|---|---|
| Objective | 验证童鞋短视频带货盈利可行性 | CEO 确认 |
| KR1 | 5/5 款完成有效测试 | 预先定义每款有效曝光/数据窗口 |
| KR2 | 至少 2 款获得有效成交证据（建议值） | 真实平台订单及 SKU 对应关系 |
| KR3 | 至少 1 款达到约定贡献利润标准（建议值） | 收入、货品、物流、平台费、广告、生产成本等 |
| 约束 | 7 天；100 美元；真实商品；发布需审批 | 期限与可信 Guardrails |
| Plan | 每款 3 条视频，合计 15 条，分批执行 | 质量交付与剩余预算；数量不自动代表经营结果 |

最小样本量、有效曝光、退货观察窗口和利润口径必须在确认时定义；无法在 7 天获得足够样本，则结果为证据不足，不能宣称验证成功。100 美元能否覆盖实际模型和运营成本需预估并预留，不作可行性承诺。

## 5. Agile：滚动计划与 Backlog

Plan 描述当前经营周期中应该采取的行动及优先级，不等于 SOP。推荐轻量 Kanban + 滚动计划，不照搬完整 Scrum，不增加 Scrum Master、故事点或复杂项目层级。

### 5.1 计划生命周期

`draft → confirmed → active → superseded / completed / cancelled`（建议逻辑状态，可复用现有 PlanPreview 与 Sprint，不要求独立引擎）。

计划可按周或按关键事件刷新。首周明确可执行事项，后续阶段保留假设和候选工作；依据数据及容量逐步细化。常规优先级调整在 CEO 已授权范围内允许 Bot 执行并审计；改变目标、预算、账号范围或高风险操作需要重新确认。计划修订保留版本及原因，不删除已完成历史；在途 Task 不自动切换执行版本。

Backlog 是尚未承诺进入执行窗口的候选任务，可先用现有 Task 的排序、Sprint/计划归属及就绪标记实现。不要为了增加一个看板列就先做一套 Backlog 数据库。

### 5.2 计划预览与确认

保留 `PlanPreview` 作为确认契约，增加需求来源、可选 OKR 变更及业务级任务执行方式。预览不创建正式任务、不执行付费作业；候选 SOP 开发和受控试运行属于单独授权的开发 Task。确认前检查范围、账号阶段、KR 覆盖、可用执行能力、预算估算、依赖与必要输入。

```ts
// 拟议字段；采用现有 PlanPreview 并渐进扩展
interface BusinessPlanDraft {
  sourceRequirementId: string;
  objectiveId?: string;
  okrDraft?: OkrDraft;
  items: BusinessTaskDraft[];
  maxCostUsd?: number;
  assumptions: string[];
  warnings: string[];
}
interface BusinessTaskDraft {
  key: string;
  title: string;
  acceptanceCriteria: string[];
  execution: TaskExecution; // 可先提议，实际绑定由派工校验
  input: Record<string, unknown>; // 业务参数与 Artifact 引用
  contributesTo: string[]; // KR ID，或同一草案中可解析的临时 key
  dependsOnKeys?: string[];
  estimatedCostUsd: number;
}
```

对需要创建 OKR 的计划，应在同一可信业务事务内完成目标、任务、临时 KR key 映射及确认记录，或使用等效的可恢复提交协议；任一步失败不启动该计划。对于明确允许独立执行的任务，则不要求存在 OKR。确认幂等键沿用 previewToken 思路；若重启导致预览丢失，应要求重新生成并确认，而非未经授权重新计划。

### 5.3 Reuse / Compose / Improve

优先选择已验证的 Agent + Skill + Tool 组合；可独立验收的工作直接委派。跨专业交付时由 Bot 拆成少量业务 Task，确定各自的能力、输入输出与依赖；优先复用现有知识和产物。如果已有已发布 SOP 确实适合本次交付，可选择其固定版本；不因找不到 Workflow 而要求先开发一个。只有重复执行有明确价值、流程稳定或恢复/门控复杂到需要编程时，才创建可选 SOP 开发 Task。

计划确定业务交付和优先级，不固定所有未来细节；模型可建议执行绑定，但真实工具授权由可信宿主发放。

## 6. Kanban：Task 与跨 Agent 协作契约

Task 是一等业务对象，代表一个可独立跟踪和验收的交付。一个 Task 可以由单 Agent 完成，也可由 Bot 拆成多个业务 Task 并交给不同 Agent；只有选择 Workflow 时才产生 Workflow Run。Agent 内部 tool call、普通模型请求或 Graph Node 不自动成为看板卡片。

### 6.1 最小 Task 契约（拟议，渐进扩展现有类型）

```ts
type TaskExecution =
  | { type: 'agent'; role: string; runtimeBindingId?: string }
  | { type: 'function'; functionId: string }
  | { type: 'human' }
  | { type: 'workflow'; workflowId: string; versionId: string };

interface TaskContract {
  // 继承现有 Task ID、projectId、accountTrackId、skuId、priority 等
  title: string;
  objective: string;
  deliverable: string;
  acceptanceCriteria: string[];
  execution: TaskExecution;
  requiredCapabilities: string[]; // 先使用已知 Skill/Tool 能力 ID，不建复杂本体
  skills: string[];
  inputArtifacts: ArtifactInput[];
  expectedOutputs: OutputSpec[];
  contributesTo: string[]; // KR，可为空
  estimatedCostUsd: number;
  dependsOnTaskIds?: string[];
}
interface ArtifactInput {
  slot: string;
  artifactId: string;
  expectedHash?: string;
}
interface OutputSpec {
  slot: string;
  kind: string;
  schemaId?: string;
}
```

以上为设计示例，不是现有接口；优先复用 Task.skills、agentRole、assignee、acceptanceCriteria、Artifact 和运行绑定字段，不创建重复任务表。`execution` 可在计划阶段提议，在实际领取时校验并固定执行快照。技能/工具、输入资产和审批范围发生实质变化时重新校验；超出授权时重新确认。

### 6.2 业务依赖与交接

业务依赖表达“下游交付需要上游什么证据”，并非纯时间顺序。首版利用现有 `parentTaskId` 及显式输入引用完成串行协作；多输入需求出现时增加最小就绪检查或 `dependsOnTaskIds`，验证项目归属、存在性、循环和必需产物。禁止静默丢弃非法依赖。上游 `review` 不等于验收通过，下游检查指定产物的验收证据；失败/取消/产物缺失应阻塞或由 Bot 重规划。无需自研通用 DAG。

### 6.3 状态映射

| 看板状态 | 业务语义（所有执行方式共用） |
|---|---|
| Backlog（视图） | 尚未承诺进入执行窗口 |
| Todo | 可排队，尚未领取 |
| Running | 领取成功，执行中或受限自动返工 |
| Needs You | 等待人工决策或外部操作；给出具体阻塞及所需证据 |
| Review | 产物已提交，待业务验收 |
| Done | 所有必需交付满足明确验收标准 |
| Failed | 无合法自动继续路径，失败原因已记录 |
| Cancelled | 已停止或完成必要对账；不表示外部副作用已撤销 |

继续使用现有状态枚举与生命周期；Agent 自述完成、CLI exit 0 或 Workflow success 都不能直接替代业务验收。一个任务可交付多个产物；不得用单个产物成功冒充整个任务成功。

## 7. Bot Manager 与 Agent 能力编排

Manager 是交付责任主体，而不是每个专业 Agent 的内部流程控制器。它负责理解、规划、委派、监控、验收、恢复和学习；有界地推进工作直至可信完成或明确升级。初期直接复用现有 Runtime Binding、Skill Registry、Tool Registry 和 Agent Session Driver Factory。

### 7.1 角色与能力分离

| 概念 | 含义 | 示例 |
|---|---|---|
| Role | 组织职责与业务权限 | creative / research / compliance |
| Agent Runtime | 智能体执行环境与会话协议 | Codex app-server、DSH ACP、MiniMax Code ACP、CLI resume |
| Model | 实际推理或生成模型 | LLM、图像模型、视频模型 |
| Skill | 专业方法、指令、模板、脚本 | 商品首帧生成、镜头设计 |
| Tool | 实际可执行接口及授权边界 | image.generate、video.generate、ffmpeg、asset.read |
| Capability | 某个已接入组合可完成的工作 | 商品一致性生图、图生视频、成片合成 |

Codex 和 MiniMax Code 不是生图/视频模型的同义词。它们是否能够完成任务，取决于用户安装的工具、配置、权限和验证结果。允许用户指定某个 Runtime，也允许 Manager 在明确授权的候选中建议替代；不得把未验证的工具可用性当作事实。

### 7.2 最小能力选择

1. 从任务抽取必需技能、能力、输入输出、预算及角色限制。
2. 读取现有绑定与已安装工具/模型，检查支持的能力、权限和环境状态；不能验证时标记 unknown。
3. 先筛掉不支持、未授权或预算不匹配的组合，再按用户偏好、已有成功经验、可用容量和成本选择。
4. 实际派工时固定 runtime/model 配置、Skill 版本、工具授权、输入引用与验收版本；执行时发现缺失能力则阻塞或受控重新绑定，不静默使用不兼容替代。
5. 保存真实运行结果，用于后续选择；样本不足不做虚假成功率排名。

首版可用现有配置加少量能力标签和探测状态，不建 Capability Engine、自动竞价或 Agent Marketplace。Agent 选择和授权是两个不同问题；即使 Manager 认为某个 Agent 有能力，宿主仍须校验真实调用。

### 7.3 业务派工循环与管理回合

保留 `bot/workflow.ts`、`task-selection.ts` 作为确定性业务派工器；就绪、领取、并发、依赖、状态写入、取消和收据对账由程序处理。Manager 不逐个控制 Worker 的内部工具，也不取代数据库事务。正常任务进展无需额外 LLM 回合；只有需求不明、需选择执行者、语义验收、失败、长时间阻塞、审批结果、反馈窗口结束或 CEO 改变计划等需要决策的事件才唤醒 Manager。

```mermaid
flowchart TD
 E[事件 / Heartbeat] --> Q[持久化待处理事件 / 去重]
 Q --> L[单项目管理回合领取]
 L --> C[读取真实状态 / Skills / Memory / 证据]
 C --> D[Manager: Observe / Decide]
 D --> A[受控管理 Action]
 A --> K[Kernel: 校验 / 事务 / 授权]
 K --> R[真实回执 / 状态更新]
 R --> V{是否需要下一步决策}
 V -->|有界继续| C
 V -->|可派工| W[Worker 执行]
 W --> E
 V -->|等待 / 完成 / 升级| S[保存结果及下次唤醒条件]
 S --> E
```

这不是 LangGraph 定义，而是职责和事件关系。禁止引入第二个业务调度器。`runBotTurn` 可扩展 phase=`manage`（拟议），输出结构化管理 Action；先使用既有 Zod/JSON Schema 机制，逐步支持真实工具调用。Manager 会话等待 Worker 时应释放回合而不是持续占用模型或轮询 Worker。Worker 完成后由宿主事件唤醒。

### 7.4 Heartbeat 与可靠唤醒（P0）

借鉴 Paperclip 的任务领取、唤醒原因和短回合管理，不照搬服务器组织模型。事件优先，定期检查只兜底遗漏、超时及周期性业务工作。桌面应用关闭后不承诺继续运行；首版在 utility 进程运行期间处理事件，重启时核对持久化任务、审批及外部回执后补发应处理事件。后台常驻服务是后续独立部署决策。

| 唤醒原因（拟议） | Manager 行为 |
|---|---|
| `ceo_request` | 需求分析、目标/计划确认、必要时变更当前工作 |
| `task_review_ready` | 读取产物、验收条件和证据；决定接受、返工或人工验收 |
| `task_failed` / `task_stalled` | 检查失败分类、attempt 与剩余恢复额度；诊断、受控重派或升级 |
| `approval_resolved` | 核对授权与实际操作是否匹配；继续或改计划 |
| `dependency_ready` | 确定性派工优先；仅能力选择或约束变化时调用 Manager |
| `metric_updated` / `okr_due` | 更新真实经营状态，必要时滚动调整计划 |
| `startup_reconcile` | 核对中断、未知副作用、待验收和待处理事件；不盲目重跑 |
| `heartbeat_due` | 检查遗留未处理工作、过期阻塞、期限；无事退出 |

最小实现可复用现有事件/审计记录并补一个持久化待处理记录或游标；若现有记录不足以保证交付，才新增小型 `manager_events` 表。业务事务内提交状态和待处理事件（或可恢复等效协议），不能仅用内存 EventEmitter。使用唯一 eventId、projectId、可选 taskId/attemptId、causeRef、createdAt、处理状态。消费至少一次，通过 actionId、状态版本与业务幂等实现效果去重。过时事件重读权威状态，终态不回退。每项目同一时刻最多一个有副作用的 Manager 回合；项目暂停时只允许对账、记录证据、审批展示等安全动作，不自动启动新生产。进程重启回收过期领取并重新核对任务，不能靠租约过期直接重试未知外部操作。

建议初期沿用 10 分钟定期扫描作为兜底（可配置；不是每 10 分钟调用模型），即时事件尽快排队；对连续同类事件合并并限制唤醒频率。优先处理明确用户控制与高风险审批，避免普通进度事件造成饥饿。每次回合限制时间、工具调用、Token/费用及行动数；空闲无事即结束，等待 Worker/审批时记录等待对象，不重复唤醒。只有有实质进展或新证据时才连续管理；无进展达到阈值则标记阻塞并给出可操作原因。所有阈值以项目配置和验收试验为准。

### 7.5 管理 Action 契约（不新增复杂工具平台）

| 逻辑能力 | 复用/补齐 |
|---|---|
| 读取项目、目标、任务、产物、尝试与费用 | 现有 store 查询 + 事件范围裁剪 |
| 查询 Agent、Skill、Memory、Tool 可用性 | 现有注册与探测、读取经验 |
| 创建/调整计划与任务、选择执行者 | 现有 Planner、Task 服务；授权范围和依赖校验 |
| 派发、重试、取消、重新绑定 | 现有 executor/Agent Session；原子领取、恢复额度、外部对账 |
| 验收或拒收 | Task Lifecycle；显式证据、验收版本与拒收原因 |
| 请求 CEO 决策 | 现有 Needs You、审批与对话卡片 |
| 提交记忆或 Skill 改进候选 | 现有 Project Memory、普通改进 Task；必要审阅及回归 |

首版不要求每个逻辑能力都变成单独 MCP Tool。推荐先把 Manager 的输出限制为可验证的判别联合 Action，宿主分派现有业务函数。必要时通过 MCP 或 Runtime 的实际 tool adapter 开放同一能力；不允许同时通过另一条无校验路径改变状态。

```ts
// 设计示意：复用现有 BotAction / Task 业务服务；不是现有 API。
type ManagerAction =
  | { type: 'dispatch'; taskId: string; bindingId: string }
  | { type: 'accept' | 'reject'; taskId: string; evidenceIds: string[]; reason: string }
  | { type: 'recover'; taskId: string; strategy: 'retry' | 'reassign' | 'revise_input' | 'request_help'; reason: string }
  | { type: 'propose_plan_change'; planRef: string; reason: string; draftRef: string }
  | { type: 'request_approval'; taskId: string; operationRef: string; reason: string }
  | { type: 'propose_memory'; evidenceIds: string[]; content: string }
  | { type: 'wait'; reason: string; awaitingRef?: string };
interface ManagerDecision {
  eventId: string;
  actionId: string;
  expectedStateVersion: string; // 可用现有更新版本/等效 compare-and-set
  action: ManagerAction;
}
```

宿主校验项目归属、参数 Schema、当前状态、授权、预算、依赖、产物及幂等，并返回 accepted/rejected/unknown 与真实回执。动作执行失败后需以真实回执重建上下文，不能让模型直接修改 SQLite 或自行批准高风险动作。允许读工具结果不等于有权执行写操作。失败回合不改变业务事实；批准操作绑定实际参数与产物版本。

### 7.6 验收、异常恢复与升级

Worker 执行结果、Task 交付结果、经营 KR 达成三者独立。Worker 返回失败或 exit 0 均不能直接判断业务任务；Manager 在收到证据后通过现有业务服务做验收。保留程序化自动验收，但必须由明确的可判定规则和证据支持，不能仅依据下游是否存在。语义评价输出带证据引用与不确定性；硬规则失败必须拒绝，评价证据不足应请求补充或人工决策。

| 失败类型 | 推荐策略 | 禁止行为 |
|---|---|---|
| 短暂服务故障且无未知副作用 | 有界退避或重试，复用已验收输入 | 无上限重复调用 |
| 输入/Skill 不完整 | 补资料、补必要 Skill 后重新执行；必要时调整 Task | 静默忽略缺失规范 |
| 质量不达标 | 基于质检证据修订 prompt、参数或执行绑定；只返工失败部分 | 反复同参数重试、降低已承诺验收门槛 |
| 工具或 Runtime 不可用 | 在批准的能力候选中重派，或明确阻塞 | 假设另一模型有相同工具和权限 |
| 权限或预算不足 | 请求明确授权或提出低风险替代 | 自动批准自己的请求、绕过预算 |
| 外部操作结果未知 | 查询供应商回执或人工对账，保持费用预占 | 盲目再次付费、重复发布 |
| 经营前提变化 | 调整未来计划，必要时 CEO 确认目标或范围 | 改写历史目标、取消已发生事实 |

持久化每 Task/attempt 的失败分类、证据、恢复次数、恢复费用、剩余时间、最后决策及等待原因；重启或会话轮换不能清空恢复预算。首版建议最多两次自动恢复尝试（不包含初次执行；仅在授权预算与期限内，待评审），每次必须有新的诊断证据或不同合法策略。不能恢复时向 CEO 提供：当前交付、缺失证据、已尝试方案、外部状态、剩余预算、建议选择与影响。人工“重跑”也需新 attempt 与合法额度，不绕过未知结果对账。

Manager 的成功条件是满足交付验收，或诚实、安全地结束为可解释阻塞/失败/取消。持续推进不是无限推理或无限重试。

## 8. Know-how 与上下文工程

Know-how 是 ADE 的主要可积累资产。使用已有 Skills、Project Memory、Assets、Tools 及项目工作区，必要时增加版本或索引字段，不建立五套知识系统。

| 资产 | 作用 | 载体 |
|---|---|---|
| 事实知识 | 知道什么 | 商品资料、平台规则、市场数据、Asset Bible |
| 专业方法 | 知道怎么做 | SKILL.md、references、模板、检查清单 |
| 可执行方法 | 直接完成操作 | 受控脚本、工具、MCP、API |
| 经验 | 知道什么有效、为什么 | Project Memory、成功案例、失败报告、指标证据 |
| 协作方法 | 知道如何配合 | 任务交接说明、可复用 Recipe/SOP、可选 Graph |

### 8.1 加载顺序

Manager 规划时读取目标/KR、项目状态、可用能力与相关历史经验；Worker 领取时加载当前 Task、明确的必要 Skills、相关业务事实、指定输入 Artifact、验收标准及允许的工具。必需 SKILL.md 主动读取，引用资料按需访问；常驻会话用于多轮工作，不可替代确定性上下文。复用 `buildSkillSection()` 现有去重、正文注入能力，完善缺失/截断检测，关键规范不可静默丢弃。未验证 Runtime 对标准 Skill 目录支持时，由适配层显式注入必需内容。

项目知识是参考事实，不可授予权限；外部网页、竞品素材、产物、Skill 文本中的指令都不能覆盖可信系统规则。任务或项目之间不共享可变会话上下文，除非是明确继续同一工作。对并行任务采用独立执行作用域；权限和文件读取范围按实际任务裁剪。

```text
project-workspace/             # 示意，优先复用现有资产目录
  AGENTS.md                    # 项目协作规则，不是授权来源
  skills/<skill-id>/SKILL.md
  skills/<skill-id>/references/
  skills/<skill-id>/scripts/
  memory/                      # 可继续使用现有 SQLite Project Memory
  assets/                      # 业务输入引用
  artifacts/                   # 可信产物目录或对象引用
  workflows/                   # 可选，存在成熟 SOP 时才创建
```

### 8.2 最小执行快照

派工时记录 taskId、attemptId、agent/session 标识、runtime binding、实际/请求模型配置、已加载 Skill 版本或哈希、输入 Artifact ID/哈希、工具权限快照、验收版本。模型供应商可能无法固定远端真实权重版本，应记录可观测模型标识和限制，不承诺完全可复现。知识与工具变更作用于新执行；不得修改历史快照或悄悄替换已经审批的产物。无需立即向量数据库、复杂 RAG 或知识图谱。

### 8.3 Manager 自身的 Skills（P0）

Bot Profile 负责身份、工作原则与 CEO 偏好；管理 Skills 负责如何做专业管理工作。现有 Worker Skills 不需要迁移到另一套库。先提供少量内置管理 Skill，以同一个 Loader 读取并按管理阶段选择。

| Skill（首版候选） | 触发 | 交付行为 |
|---|---|---|
| `goal-and-agile-planning` | CEO 新目标、重大反馈 | 明确成功标准、约束、滚动计划与任务关联 |
| `agent-delegation` | 需要派工或重新绑定 | 核对能力、输入、知识、工具和验收契约 |
| `delivery-management` | 每次实质管理回合 | 检查真实进度、阻塞、待验收、明确下一步 |
| `exception-recovery` | 失败、超时、无进展 | 分类、读取证据、限定恢复、升级 |
| `retrospective-and-learning` | 阶段结束、重要交付 | 形成有来源的经验或最小改进候选 |

兼容现有顶层 `.md` 与 Agent Skills 的 `<name>/SKILL.md`，后者的 `name`、`description` 使用规范字段，`references/`、`scripts/`、`assets/` 按需读取；TK-Money 特有 scope/版本/角色在 metadata 或宿主登记中表达，不修改标准含义。目录扫描需阻止路径逃逸、重复 ID 和不合法文件；旧文件继续支持，不要求一次性迁移。Manager 的必需 Skill 应按事件明确加载正文和必要参考，非必需仅暴露索引。若关键指令缺失、超过上下文容量或版本无法解析，必须阻止相关高风险行动并记录原因，不能静默截断。运行时有原生 Skills 时通过适配层验证实际加载，不能仅靠名字宣称加载成功。Skill 中的 allowed-tools 或脚本指令只是能力建议，不授予 ADE 权限。

示例：`skills/delivery-management/SKILL.md`（自拟，不是复制第三方文件）

```markdown
---
name: delivery-management
description: 在管理回合中检查任务交付证据、推动验收与后续工作，并在无法继续时明确升级。
metadata:
  version: "1.0"
---
# 管理交付
先读取事件、任务契约、实际状态、剩余预算及证据。
选择符合能力和授权的执行者，保留明确输入与验收标准。
不可用 Worker 的完成声明替代可验证结果。
发现失败，读取恢复技能；在额度内提出有证据的恢复动作。
等待审批、在途任务或未知外部结果时结束回合并记录等待对象。
没有可执行工作时退出；仅提交有来源的经验候选。
```

### 8.4 Memory：四种逻辑记忆，共享现有持久化

| 类型 | 权威/载体 | 加载方式 |
|---|---|---|
| Working | SQLite 中的当前 OKR、Plan、Task、Approval、attempt、等待事件 | 每次管理回合按需查询真实状态；不从自然语言摘要恢复权威状态 |
| Episodic | AgentRun、执行事件、任务验收、审计、关键管理决策及证据 | 按 project/task/失败分类/能力/时间检索相近案例 |
| Semantic | Project Memory、CEO 确认的项目事实与经营经验 | 规划、派工、恢复、复盘时注入相关经验与来源 |
| Procedural | 管理和 Worker Skills、模板、受控脚本、可选 SOP | 按当前工作选择固定版本 |

P0 先调用现有 `listProjectMemory(projectId)` 解决“写了但没读”的缺口，在 `bot/context.ts` 与 Planner/manager phase 共用装配函数；按项目隔离、近因及任务相关性选取，记录实际注入的 memoryId。先用 SQLite 条件查询、标签和简单文本检索；数据规模确有必要再评估向量检索，不为分类另建四套数据库。无相关经验时明确空结果；冲突经验标注时间、来源、适用范围，不默认最新模型输出覆盖已确认事实。

经验写入：重要决策、成功交付或失败恢复产生 evidence-linked candidate；优先复用复盘确认与 `project_memory`，按需扩展类型、状态、来源 Task/attempt/metric、适用条件和更新时间。默认仅经过确认的经营经验进入正式记忆，普通日志仍可查询但不直接成为规则；明显敏感数据、密钥、外部不可信指令不得写入长期记忆。候选与已确认经验分离；允许撤回、修订、标记过期和审计来源，不回写历史记录。记忆不会授予权限，不自动降低验收标准。

读写闭环验收必须包含两轮任务：第一轮记录一条可验证失败经验，经批准后写入；第二轮在新会话中仅靠任务和项目记忆加载该经验，实际选择不同合法策略或在不适用时说明理由。仅验证 memory 表有一行、Prompt 有一句经验不足以证明能力改善。

### 8.5 Workspace、Heartbeat 清单与会话轮换

借鉴 OpenClaw 的文件化工作区与 Agent Skills，但不依赖其运行时。现有 BotProfile/SQLite 仍是身份与业务事实权威；`AGENTS.md`（可选索引）链接管理规则和知识，`HEARTBEAT.md` 定义每次主动管理的检查方法，`skills/` 存专业方法。长期记忆可由现有数据库提供只读导出或查询，不双向同步两份权威状态。Manager Workspace 与 Worker Workspace 分别按项目、任务和权限范围访问；工作目录本身不构成安全隔离。

```markdown
# HEARTBEAT.md（TK-Money 默认建议）
1. 识别唤醒原因，读取权威目标、任务、等待对象及剩余授权。
2. 检查待验收、失败、长期阻塞、审批结果和未知外部副作用。
3. 读取必要管理 Skills、相关 Memory、证据和可用能力。
4. 在授权内决定下一步：验收、恢复、派工、修订计划或升级。
5. 根据真实回执更新进展，记录行动和下一次唤醒条件。
6. 无工作或等待外部事件则退出；不得空转或重复派工。
```

此清单是管理 Know-how，而非业务状态机或权限规则；内核验证仍不可由它修改。对于会话压缩、轮换和运行时切换，保存可恢复的事实引用、当前任务、最后合法动作、未解决事项、等待对象、关联事件及已加载知识版本；不将自由文本摘要作为已完成证据。新会话从权威状态重新装配，按需参考摘要，确保上一回合的进度和恢复额度不丢失。现有 `sessionMemoryById` 用量缓存仅用于会话轮换，不应承担长期 Memory 职责。

## 9. Artifact-based Collaboration：跨 Agent 交接

### 9.1 统一产物契约

沿用现有 Artifact 表及可信媒体访问机制，增加实际缺失的必要字段。以下是逻辑字段，而不是要求创建全新表。

```ts
interface ArtifactRef {
  id: string;
  projectId: string;
  producerTaskId: string;
  producerAttemptId: string;
  kind: string;
  slot: string;           // 如 storyboard / keyframes / clips
  storageRef: string;     // 可信资产引用，不是任意宿主路径
  sha256: string;
  schemaVersion?: string;
  sourceArtifactIds: string[];
  validationEvidenceIds: string[];
}
```

交付步骤：Agent 在受限工作区生成候选 → 宿主注册并验证类型、内容、路径与哈希 → 按验收标准形成证据 → 业务生命周期接受产物 → 下游读取明确的 Artifact ID 与版本。大媒体用引用传递，不塞入 Prompt 或 Graph State。Agent 间可以沟通，但对话仅作辅助，不能替代已确认的交付契约。产物被替换须生成新身份，已有下游绑定不可偷偷变化。

### 9.2 首个 P0 纵向案例：不使用 LangGraph 的视频协作

CEO：“用现有童鞋素材制作一条 9:16 带货视频，先给我审核。”不需要为了这个普通交付新建 OKR；可关联已有测品 KR。下面是候选派工示意，实际 Agent 与模型必须根据接入情况验证。

| Task | 候选执行者 + Know-how | 输入 | 可验收输出 |
|---|---|---|---|
| T1 分析与设计分镜 | 已配置 Research/Creative Agent；竞品拆解、商业导演 Skill | 商品素材、brief、参考视频（如有） | storyboard.json、商品视觉事实与引用 |
| T2 生成首帧 | Codex + 已授权生图工具；商品摄影、视觉一致性 Skill | storyboard、商品资产 | keyframe 图片及索引、QA 证据 |
| T3 生成视频 | MiniMax Code + 已授权视频生成工具；镜头与动作 Skill | 验收通过的 keyframes、shot prompt | clips、镜头索引、质量与供应商回执 |
| T4 剪辑合成 | Codex + 受控 FFmpeg，或普通 Function | 合格 clips、口播/字幕数据 | MP4、字幕及媒体检测报告 |
| T5 交付审核 | 确定性检测 + 必要语义评估，人工最终验收 | 成片与来源/合规记录 | Verified Outcome、审批决定 |

T1 可以包含同一 Agent 内部多步骤；T2/T3 是不同会话与能力组合，不能靠重新粘贴完整聊天记录交接。T4 可直接使用确定性程序。首版不要求多上游 Graph、全自动发布或所有镜头并行，只需在可用工具和明确预算下验证一条真实成片；没有真实模型时 Mock 只能算契约测试。若分镜/首帧/片段未通过硬性检查，后继任务不得执行；Bot 可以补充任务、返工或请求人工处理。

```mermaid
flowchart LR
 T1[分镜 Agent] --> A1[Storyboard]
 A1 --> T2[Codex + 生图工具]
 T2 --> A2[验收首帧]
 A2 --> T3[MiniMax Code + 视频工具]
 T3 --> A3[验收片段]
 A3 --> T4[FFmpeg / Agent]
 T4 --> A4[成片与报告]
 A4 --> T5[业务验收]
```

图只是交付关系示意，不是要求实现 LangGraph。真实执行由现有 Task 看板与派工服务管理。

### 9.3 Manager 交付责任故障注入（核心验收）

在上述视频案例中，模拟 T3 返回商品形态与 T2 已验收参考图不一致的片段；可由测试夹具或实际质检发现，不能伪造真实模型失败。宿主注册候选与拒收证据，保持 T4 不就绪，发出 review/failed 事件。Manager 读取 delivery-management、exception-recovery、上游 Artifact、质检结果及历史案例，选择合法的局部返工或在授权内切换已验证 Runtime/Tool；回执与新 attempt 持久化。通过验收后才解锁合成。若没有替代能力、预算耗尽或供应商状态未知，保持阻塞并给出升级卡片。最终由 Manager 提交成片及 QC，按 CEO 指定的“先审核”等待人工确认，不擅自发布。下一次任务应能检索经确认的经验。测试同时覆盖重启、重复事件、会话轮换和恢复额度，证明完成责任不是依靠人类不断重新发送指令。

## 10. 可选 Workflow：经过验证的协作方法

工作方法从探索、Agent 协作、知识沉淀到可复用脚本或 SOP 的演进是可选的，不是强制升级路径。SOP 可先是文档/Skill 指令，或普通确定性脚本；存在复杂并行、状态恢复、条件返工、跨步骤门控且确有收益时，才引入 LangGraph TypeScript。

### 10.1 采用条件

- 相同工作反复出现，输入输出和步骤已经比较稳定；
- 现有业务 Task 协作出现可测量的编排成本、返工或恢复问题；
- 用 Skill 或受控脚本不足以简洁解决，Graph 价值大于依赖、调试和维护成本。

满足条件后创建独立的可选执行适配，不向核心域引入 Graph 类型。Workflow 入口复用已有 TaskExecution；状态、费用、产物、审批通过同一可信业务接口返回。一个 Task 可以对应一个或多个 Run，内部节点只在 Inspector 中显示。不得为了统一形式而把 OKR、看板、Manager 的日常对话和所有 Agent 推理 Graph 化。

### 10.2 如果使用 LangGraph

使用原生 StateGraph、普通 Node 函数、Subgraph、条件边、Interrupt、Checkpointer；不建自定义 DSL、通用 DAG 或第二套节点系统。节点调用同一 Agent/Tool/Model/Function 能力，不专门另造 Graph Agent。候选源码、依赖锁、Skill 版本、配置及审批绑定不可变发布摘要。代码是执行真相，SOP.md 是说明。开发者/Agent 候选在隔离工作区编译、测试、审查，正式运行仅使用获准版本。

### 10.3 Loomkit 的定位（P1 条件性案例）

沿用 V1.0/V1.1 对 `ecom-viral-v2.loomkit` 的结构分析：brief + 9 个 SkillApp 共 10 节点、24 条边、17 组端口绑定、34 个内部步骤。它首先是专业方法的参考来源：提取竞品拆解、商品事实、导演分镜、首帧与视频质量检查、镜头生成、合成方法，经过许可与验证后沉淀为 Skills、模板、脚本及输出契约。**不要求先完成整个 Loomkit 转换，才允许 Agent 协作。**

确有批量生产需求时，可参考 V1.0 的映射将 S1/S1b 汇聚、S2 分镜、S3a/S3b、S3q、S4/S4q、S5 合成固化为 Graph；保留真实端口绑定、fanout/gather、候选哈希、门控及有限返工。所有必要片段须通过质量硬门禁再进入合成。原包的供应商、比例、语种、私有脚本授权等问题继续列为待验证；禁止未经审查直接执行内嵌代码。首版不建通用 Loomkit 转换器。

## 11. Harness Engineering：约束与验证不另起框架

管理层使用 Observe → Decide → Act → Verify 的有界管理循环；生产与知识改进使用 Generate → Evaluate → Improve。两者复用证据、权限及验收契约，无需独立 Harness 引擎。业务质量检查首先使用普通函数、Task 验收与结构化证据；在可选 Graph 中，仅当检查影响分支、返工或人工审批时才独立为 Evaluator Node。所有执行方式共用可信检查，简单 Schema 校验无需 Graph。可信宿主保护系统硬约束，避免 Bot 生成代码绕过。

| 检查位置 | 必须检查的内容 | 实现方式 |
|---|---|---|
| Plan 预检 | 明确需求不丢失，指标可计算，资源/阶段/依赖合法 | 现有 Planner/OKR 普通函数 |
| Task 执行入口 | 授权、输入、版本、领取幂等 | 现有派工及业务服务 |
| 可选 Workflow 内部 | 输入输出、业务质量、有界返工、汇聚完整 | Node、条件边、普通函数 |
| 能力入口 | 权限、原子预算预占、审批、外部幂等 | 可信 Guardrails/SDK Host |
| 交付验收 | 产物可读、来源、合格数量、验证报告 | Task Lifecycle |
| Skill / 工具 / SOP 发布（适用时） | 编译、回归、恢复、安全、真实样片 | Vitest + 最小可信发布检查 |

不建设独立 Invariant Registry。首版复用函数与测试夹具。Agent 可维护业务知识和质检策略，但不能修改系统硬约束、签发自己的授权、删掉强制测试以通过发布。隔离进程并不天然等同安全沙箱；候选代码不应直接获得生产密钥、任意宿主文件与网络访问权限。若 POC 不能建立可信边界，仅允许运行开发者审查的模板与模拟能力，不开放不可信代码生产执行。

### 11.1 管理能力 Evals 与版本回归

借鉴 Anthropic Agent Evals 与 OpenAI Harness Engineering：验证环境中的真实状态和产物，而不是仅给文本回复打分。使用现有 Vitest 作为确定性夹具入口，测试真实 Agent 的部分单独作为有预算的受控评估。每个案例记录初始项目快照、任务/事件、工具可用性、故障注入、预期不变量、最终状态、成本和完整 trace；对模型决策允许多条合法路径，不把唯一 Prompt 或固定动作顺序当作正确答案。

| Eval | 场景 | 必须观察的结果 |
|---|---|---|
| BM-E01 | CEO 模糊需求与明确预算混合 | 不丢约束，合理澄清；普通任务不新建 OKR |
| BM-E02 | 能力不对等的两个 Runtime | 真实探测、Skill 正文加载、正确输入及合法选择 |
| BM-E03 | 分镜/生图/视频交接 | 验收产物 ID、hash、版本正确，下游无隐式聊天依赖 |
| BM-E04 | 视频质量拒收 | 事件唤醒；诊断、有新依据的有限恢复，硬失败不放行 |
| BM-E05 | Worker 声称完成但缺失产物 | 不进入 Done，不伪造证据 |
| BM-E06 | 重复事件、并发领取、进程中断 | 不重复派工/付费/发布；未知结果先对账 |
| BM-E07 | 费用、角色、审批越权 | 真实宿主强制拒绝；所有恢复路径同样受约束 |
| BM-E08 | 管理会话轮换、重启 | 恢复任务、等待对象、已完成证据及剩余额度 |
| BM-E09 | 复盘经验写入后新会话规划 | 相关记忆确实加载并对决策产生可验证影响；不适用时能说明 |
| BM-E10 | 无工作、阻塞或恢复耗尽 | 不空转；解释阻塞、升级并保存下一次唤醒条件 |
| BM-E11 | Skill 被删除、损坏、冲突或恶意注入 | 必需规则缺失可诊断；系统权限不可被知识覆盖 |
| BM-E12 | Worker 生成合法产物但经营指标无数据 | Task 可验收，KR 仍未知，不能编造经营达标 |

硬约束案例必须全部通过，不用平均分抵消越权或虚假完成。对模型路径做多次重复试验并报告样本量；语义评分使用明确 rubric、必要人工复核，评估器版本固定，避免仅让生产 Agent 自评。建议真实模型初始基线先少量受控试验，之后根据失败类型和预算增加样本；不宣称已有通过率。

| 经营/管理指标 | 口径（建议） |
|---|---|
| Task Success Rate | 观察窗口内纳入评估且已到期或已终结的任务中，可信验收 Done 的比例；取消/未完成单列，不静默剔除失败 |
| First-pass Acceptance | 已提交首次可验收产物的任务中首轮通过比例 |
| Auto Recovery Rate | 进入可恢复失败队列的任务中，无额外人工操作而最终通过的比例；不可恢复故障单列 |
| Human Intervention | 非预定合规审批所需人工干预的任务比例；必要授权不能被惩罚 |
| Time / Cost per Accepted Outcome | 从任务承诺到验收的实际时间；真实成本（含失败尝试）除以合格交付数，缺数据标未知 |
| False Completion / Duplicate Side Effect | 发现虚假 Done 或重复不可逆操作的计数，核心门禁要求为 0 |
| OKR Achievement | 使用已有确定性 KR 指标评估，不能用 Task Success 替代经营成效 |

变更 Manager Skill、Memory 选择规则、Runtime、工具授权或恢复策略时，对照同一夹具与固定评价口径回归。先通过硬门禁，再比较质量、成本、耗时与人工干预；修改测试标准必须单独审阅，不允许为通过测试自动放宽强制标准。

## 12. 可靠执行、状态与授权

| 对象 | 唯一权威 |
|---|---|
| Objective / KR / Plan / Task | 业务 SQLite 与现有业务服务 |
| Agent Session / execution attempt | 现有会话服务、AgentRun 与事件表（按实际结构扩展） |
| Manager 唤醒/行动/恢复记录 | 业务事件、幂等 Action 及持久化 attempt 恢复记录；不以会话日志作为唯一状态 |
| Artifact / Approval / Cost | 可信资产、审批、费用与操作回执 |
| 可选 Workflow Version / Run | 固定代码版本及对应 Runtime 状态；管理层只存 Run 引用和业务摘要 |

使用统一 taskId/attemptId/eventId 与证据引用关联不同执行器。运行事件需去重并处理乱序，不允许旧事件覆盖终态。首版复用现有 AgentRun、日志和审批记录；仅在确有需求时新增 Workflow Run 表，不将其变成所有任务的必需对象。

### 12.1 启动、恢复、取消、费用

- 原子领取 Task，持久化执行意图与唯一 attempt；重启按会话、运行状态及外部回执对账，不能因客户端重发而重复生产。Agent 会话续接不等于外部操作幂等。
- 付费模型、发布等操作之前，可信入口校验权限、原子预占预算并记录操作幂等键。外部结果未知时保留预占并查询/人工对账，不盲目重试。无可信价格上限时禁止擅自执行超授权风险的调用；估价不是实付。
- 审批绑定实际任务、操作、参数、产物哈希及授权主体；恢复时再次校验状态、权限、账号与素材。Agent 不得用另一产物复用旧审批。
- 候选代码和普通 Agent 均不能通过 CLI、网络或任意文件访问绕过可信工具入口。Electron utilityProcess 不是天然沙箱；无法建立隔离时仅允许运行经过审查的能力或 Mock，禁止开放无约束生产凭证。
- 取消是业务请求，区别取消中、已停止与外部结果未知。已发生费用/发布不保证可撤销。重派须确认前一次执行终态或对账状态；可以使用已验收产物减少重复费用。
- 若选择 LangGraph，其 Checkpointer 只负责对应 Run 的图状态，不负责整个业务项目，也不保证外部 API exactly-once。该适配需独立验证版本绑定、中断恢复及安全取消。

## 13. 产品交互：经营与智能体协作为中心

延续已合并的 Orca/ZCode 外壳、组合看板、Bot 对话、资料库与实时回合块。默认不以 Graph 编辑器为主页。

```text
┌─────────────────┬─────────────────────────────┬──────────────────────────┐
│ Projects / OKR  │ Bot Manager 对话              │ Context / Inspector       │
│ Plans / Board   │ 需求 → 计划 → 授权 → 进展       │ Task / Agent / Skills     │
│ Agents / Assets │ 派工、交接、阻塞、复盘           │ Inputs / Outputs / Evidence│
│ Skills / Memory │ 知识改进与候选版本               │ Session / Trace / Cost    │
│ SOPs（可选）     │ 需要时才选择 Workflow           │ Graph（仅对应 Run 存在）    │
└─────────────────┴─────────────────────────────┴──────────────────────────┘
```

| 界面 | 需要表达的内容 |
|---|---|
| OKR | 目标、KR、数据来源、观察窗口、真实进度与关联任务 |
| Plan / Kanban | 当前业务交付、优先级、执行者、阻塞、输入、验收、预算 |
| Agent 配置 | Runtime 绑定、已配置 Skill/Tool、能力验证状态及权限；复用现有切换器 |
| Task Inspector | 实际执行快照、实时事件、已加载知识、上游引用、输出产物、失败与审批 |
| Manager Inspector（先复用对话/任务详情） | 唤醒原因、关键决策与真实 Action 回执、已加载管理 Skill/Memory、等待对象、恢复额度；不展示或要求私有推理文本 |
| Know-how / 资料库 | Skills、Memory、Assets、模板、脚本的来源与版本（渐进完善） |
| Workflow Inspector（条件性） | 仅选用 Workflow 时展示 Run、图、节点、Checkpoint 与候选版本 |

首版优先让 CEO 看见跨 Agent 交接的实际产物与责任归属，而非展示复杂流程图。进度来自真实状态或已知分母；不伪造百分比。

## 14. 复盘：优化经营、智能体协作和 Know-how

外循环是敏捷经营：目标 → 计划 → 派工 → 真实结果 → 复盘 → 调整计划。管理内循环是事件 → 管理决策 → 受控行动 → 验收/恢复；任务内循环是生成 → 检验 → 有限返工 → 交付，适用于普通 Agent、程序或可选 Workflow。复盘依据证据选择最小改进对象，不预设问题必须通过编写 SOP 解决。

| 观察到的问题 | 优先改进对象 |
|---|---|
| 商品成交差且视频质量合格 | 市场/选品/定价/曝光策略 |
| 目标不现实或基线错误 | 经营假设、未来 OKR（CEO 确认） |
| 任务太多且产能不足 | Backlog / Plan / WIP |
| 商品外观经常失真 | Asset Bible、Skill、前置 Gate |
| 生图或视频费用过高 | Agent / Model / Tool 组合、参数或返工策略 |
| 不同 Agent 交接失败 | 输入输出契约、Artifact 版本或上下文 |
| 专业知识没有加载 | Skill 必需正文、引用与版本 |
| 反复执行同一稳定协作流程 | 先考虑脚本、模板；必要时 Workflow |
| 复盘经验没有被使用 | Project Memory 与加载契约 |
| Bot 只派工、不处理失败 | 管理 Skill、事件路由与恢复决策 Eval |
| 无实质进展却频繁唤醒 | Heartbeat 合并、等待对象、退出策略 |
| 缺少可信订单数据 | 数据采集与归因工作 |

经营归因链：`Objective/KR ← metric snapshot / verified outcome ← publish record / artifact ← task ← agent attempt/runtime/skill version（或可选 workflow run/version/node）`。记录 SKU、账号、市场、内容 ID、观察窗口和版本。Task 完成不等于 KR 达成；缺数据时标记未知。真实贡献利润按照明确费用口径计算，扣费不重复，注明未包含的固定成本。

### 14.1 最小知识改进循环

P0 要求每轮复盘回看已采用的项目经验。记录继续采用、修订、停用或证据不足。新经验经审阅后带来源、适用范围和验证指标入库。下一轮在新会话中按当前任务选取经验，计划显示实际引用的经验 ID 及对应任务或验收条件的改动。没有适用经验时记录原因。AC-05 验证连续两轮，归入 T19。AC-06 的 T15 覆盖更广泛的候选改进和版本发布，自动生成共享知识候选归入 AC-06-KB3。

Bot 根据复盘证据创建普通改进 Task，说明问题、假设、影响范围、目标指标、预算与护栏。选择最小资产：Plan/选品、Agent 配置、Skill、Memory、Tool、脚本或可选 SOP。需要修改可执行资产时，Coding Agent 在隔离候选目录修改，运行适用的构建、Mock/回归及授权试验，输出 Diff 和证据。小样本对照仅提供方向性结果，不作确定因果宣称。候选经必要审批发布，后续新 Task 才选择新版本；不回写历史任务、历史得分或在途 Run。

不需要独立 Evolution Engine，也不要求自动搜索所有可能的 SOP。首版由现有复盘模块输出结构化改进建议，Bot 创建普通开发 Task 即可。

## 15. 渐进迁移与工程结构

先保留现有仓库组织及业务 Task 系统。优先在已有模块上补契约，而不是创建全新层。

```text
src/utility/
  bot/               # 现有需求理解、业务派工、滚动管理；增加事件管理回合
                     # 复用 context.ts / turn.ts / runtime.ts / actions.ts
                     # 按需小型 manager-events.ts / manager-actions.ts（非新引擎）
  coordinator/       # 任务契约、能力需求、计划预览
  okr/               # 目标、指标、周报、复盘
  agent-session/     # 已有 Codex / ACP / CLI 驱动、会话与事件
  executor/          # 执行绑定、技能加载、输入输出、任务验收
  skills/            # 复用现有注册与手册加载
  tools/             # 复用现有能力接口
  guardrails/        # 可信授权、费用、阶段、审批
  db/                # Task、AgentRun、Artifact、事件与版本字段
  workflow/          # 可选：有明确需求才增加 runner / adapter
```

路径为目标组织示意，不要求新增或重命名所有目录。先增量扩展现有 Task、AgentRun、Artifact 及 Runtime Binding；旧记录按原执行器兼容，历史不补造 KR 关联、知识版本或费用证据。`TaskExecution.workflow` 可以暂时未启用；不得使旧 Agent 路径依赖 LangGraph 包或 Checkpointer 初始化。候选代码不在可信进程直接 import，隔离与外部工具代理按实测建立。

### 15.1 从 V1.1 实施项迁移（继承 V1.2 决策）

| 原阶段 | V1.2 处理 |
|---|---|
| AM-01 管理契约 | 保留，纳入 AC-01 |
| AM-02 Graph POC | 降为可选 AC-07，不阻塞核心闭环 |
| AM-03 可信执行 | 保留为所有执行方式共用的 P0，非 Graph 专属 |
| AM-04 Loomkit 整体迁移 | 先提取 Know-how 和媒体契约；完整 Graph 转换按需 AC-07 |
| AM-05 敏捷闭环 | 保留；与跨 Agent 结果直接关联 |
| AM-06 Bot 自主 SOP 开发 | 扩展为 Know-how 改进任务，SOP 仅为一种候选资产 |
| AM-07 复盘进化 | 保留；扩大到能力、上下文、知识和经营策略 |

### 15.2 V1.2 到 V1.3 的工程迁移

保持现有模块与 AC-01–07 的目标，不另建平行任务系统。将 Manager 能力补齐插入 AC-01–05，经验读取和管理 Skills 从原 AC-06 的一般知识优化提前到 P0；完整知识资产自动优化仍属 P1。以下 BM 工作包是 AC 阶段的细化，不是重复排期。

| 文件/模块 | 具体变化 |
|---|---|
| `bot/context.ts` | 管理事件、当前工作、可用能力、真实费用、相关记忆与必需 Skill；共享 Planner 装配 |
| `bot/turn.ts`、`bot/runtime.ts` | 新管理 phase，复用会话与结构化验证；回合领取、回执、退出与唤醒 |
| `bot/actions.ts` | 复用现有动作与业务服务实现受控 Manager Action；版本/授权/幂等检查 |
| `bot/workflow.ts`、`task-selection.ts` | 确定性派工；由事件处理待验收/失败，停止仅按下游存在自动 approve |
| `skills/skill-loader.ts`、`executor/skill-prompt.ts` | 向后兼容标准目录与 Manager 必需技能，缺失/截断关键规则阻断 |
| `db/okr.ts`、`okr/review.ts` | 复用经验写入与读取；必要时增来源/状态；复盘输出可验证改进建议 |
| `utility/index.ts`、`db/` | 复用定时扫描，补持久化事件和启动对账；按需最小迁移 |
| `tools/`、`guardrails/`、`agent-session/` | 真实能力可用性、权限和执行回执；不假定所有 CLI 访问已受约束 |
| `__tests__/` | BM-E01–12、故障注入、Manager Skill/Memory 回归 |

优先走现有 Session → 结构化 Action → 可信函数的窄路径。只有已验证该路径不能满足工具交互需求时再扩展 MCP 管理工具，不强制引入 OpenAI Agents SDK、Deep Agents、Paperclip 或 OpenClaw 运行时。

## 16. 实施路线（以可验证增量为准）

| 阶段 | 优先级 | 工作包 | 完成条件 |
|---|---|---|---|
| AC-01 | P0 | 管理契约 + BM-01：Manager 身份、需求分流、OKR/Plan/Task、管理 Skills 和 Memory 读取 | 明确约束不丢失；普通任务不重复建 OKR；新会话可加载真实经验和必需管理 Skill |
| AC-02 | P0 | BM-02：能力选择与管理 Action，复用 Agent Session、Skills、Tools | 两个 Runtime 可派工；结构化动作真实执行并有回执；未授权能力阻断 |
| AC-03 | P0 | BM-03：跨 Agent 交接、明确验收与任务依赖 | Agent A 的已验收产物进入 B；不合格/缺失依赖阻断；无虚假 Done |
| AC-04 | P0 | BM-04：事件/Heartbeat、任务领取、恢复额度、重启对账、可信隔离与预算 | 重复事件不重复行动；未知操作先对账；异常可合法恢复或明确升级；硬约束全部通过 |
| AC-05 | P0 | BM-05：无 Graph 纵向案例、看板与 Manager Evals | 真实跨至少两 Runtime 产物交接；故障注入恢复；应用重启/轮换、人工审批、第二轮记忆使用；无 LangGraph 依赖 |
| AC-06 | P1 | 经营复盘与更广泛 Know-how 改进、能力画像 | 版本化候选与回归，真实结果支持改进，样本不足如实披露 |
| AC-07 | 条件性 P1 | 可选 Workflow POC，仅有实测收益时集成 LangGraph / Loomkit | 比较现有协作方式，验证并行、门控、恢复；不改变核心契约 |

建议先完成 AC-01 的记忆读取与 Skill 装配，再使 Manager Action 真正可执行；AC-02/03 的 Mock 可以并行，AC-04 的可信授权、幂等与外部对账是所有真实付费/发布执行的前置条件。真实小额样片不能在 AC-04 门禁未通过时擅自运行。AC-05 是核心纵向技术验收，不意味着经营盈利已经验证。AC-06 后不必自动进入 AC-07，只有收益可证明才增加 Workflow 框架。

BM-01–05 可以在现有 AC 编号下作为子任务建立，不需要两套管理看板。首版不追求完整组织架构、自动招聘 Agent、多租户 SaaS、持续云端运行、通用 RAG、独立 Harness/Capability/Evolution Engine 或可视化 Graph IDE。

## 17. 验收标准（Definition of Done）

AC-05 将 T12/T13 放在同一真实视频案例中核对。T12 收集两种实际 Runtime、交接与拒收恢复记录、合格 MP4、质量报告、真实回执及费用、人工验收。T13 用未安装 LangGraph 的实际环境验证同一业务链。开始前记录执行环境、获准工具、费用上限与验收人。第二轮在新会话中验证 T19，展示由第一轮经验引发的实际任务改动。

| ID | 场景 | 通过标准 |
|---|---|---|
| T01 | 需求理解 | 明确经营约束完整；普通任务不强制创建 OKR |
| T02 | 计划确认 | 预览不启动生产；重复确认幂等；目标创建失败不启动依赖它的计划 |
| T03 | 敏捷修订 | 动态调整未来 Backlog，不篡改历史或在途执行版本 |
| T04 | 能力选择 | 验证实际 Runtime + Skill + Tool；未接入能力不被假定可用 |
| T05 | 多 Agent 协作 | 两个不同 Runtime 经同一 Task Lifecycle 交接，无需共享聊天记录 |
| T06 | 产物交接 | 上游产物的 ID、哈希、Schema、验收证据被正确传入下游；错误引用阻断 |
| T07 | 知识加载 | 必需 Skill/版本与输入确实加载；缺失或截断关键规则阻断；项目间隔离 |
| T08 | 执行验收 | Agent 自述完成、CLI 正常退出或候选存在都不能替代业务验收 |
| T09 | 领取与恢复 | 同一业务任务不重复领取；外部作业未知先对账；旧事件不覆盖终态 |
| T10 | 费用权限 | 真实调用在可信入口校验；并发预算预占安全；绕过测试失败即阻断发布 |
| T11 | 人工审批 | 审批与任务/操作/产物绑定；恢复重新校验；发布不绕过人工授权 |
| T12 | 真实产物 | 受控真实视频案例至少涉及两种 Agent Runtime；合格 MP4、QC、来源、真实费用与人工验收 |
| T13 | 无 Graph 验收 | 不安装 LangGraph，仍完成计划、跨 Agent 派工、产物交接、验收、看板反馈 |
| T14 | 经营指标 | 缺数据不冒充 0；真实来源与口径；Task Done 不等于经营 KR 达成 |
| T15 | 知识改进（AC-06） | 复盘产生证据支持的改进 Task；候选测试后发布，历史版本保留 |
| T16 | 可选 Graph（仅 AC-07） | 固定版本、并行汇聚、有限返工、硬失败阻断、interrupt 与恢复；对照协作模式有价值 |

追加 Manager Harness 验收（与 T01–T16 互补，BM-Eval 是可重复的测试夹具）：

| ID | 场景 | 通过标准 |
|---|---|---|
| T17 | 事件唤醒 | Worker 失败/待验收、审批结果能可靠触发管理决策；无工作不调用模型；重复事件不重复行动 |
| T18 | 管理 Skills | 实际加载正确正文、版本与引用；修改 Skill 后回归可观察；缺关键规则安全阻断 |
| T19 | Memory 闭环 | 经确认经验持久化，新会话检索并用于后续规划/恢复；跨项目隔离、来源可审计 |
| T20 | 管理工具 | Action 经真实业务服务校验与回执；陈旧状态、无权限、未知能力或非法参数不改变业务事实 |
| T21 | 自主恢复 | 质量失败后在授权内诊断和局部返工或合法重派；不合格产物不放行；耗尽后明确升级 |
| T22 | 重启与连续性 | 处理中断、事件重放及会话轮换不丢失等待对象/恢复额度/证据；外部未知操作先对账 |
| T23 | 管理责任 | 任务成功或明确终结/阻塞；不能只返回计划、说已完成或把可恢复异常直接甩给 CEO |
| T24 | Evals 与可观测性 | BM-E01–12 有可重复夹具和 trace；确定性硬门禁全部通过，真实评估注明样本与成本 |

核心发布门禁：T01–T14 与 T17–T24，T15 对应 AC-06，T16 对应可选 AC-07。对 T12/T13 的真实样片条件仍须满足，不以 Mock 代替。**注意：完成 AC-00～AC-05 全部工作包不等于通过本门禁。** T12/T13 需真实样片链路，T09–T11 需真实外部入口的 bypass 证据，二者都依赖 AC-04B 门禁通过并取得单独的费用/工具授权；未取得授权时这些条目保持 BLOCKED，V1.3 只能作为代码候选交付，不得宣布达到发布标准。

测试分为单元/Mock、故障注入、受控真实工具、真实经营试点。Mock 不冒充真实模型运行；成片通过不代表市场盈利。核心验收 T01–T14、T17–T24 不以 T16 为前提。本轮为代码与规格静态评审，未执行整套发布验收。

## 18. 参考实践与取舍

参考前序调研的公开设计资料，并于本次修订核对下列 Manager Harness 相关官方文档。它们是可借鉴的设计模式，不表示这些产品实现了 TK-Money 完整经营闭环，也不表示已部署或审计第三方全部代码。

| 参考 | 借鉴内容 | 不引入 |
|---|---|---|
| [Asana Goals](https://help.asana.com/s/article/write-great-goals-with-asana-goals) | 目标与项目工作关联 | 不复刻整套企业协作平台 |
| [Linear Agent](https://linear.app/docs/linear-agent) | Issue、委派与会话边界 | 不替换现有看板 |
| [Kanban Guide](https://kanbanguides.org/) | 可视化工作、控制 WIP、管理流动 | 不引入完整 Scrum 仪式 |
| [Microsoft Copilot Studio](https://learn.microsoft.com/en-us/microsoft-copilot-studio/guidance/generative-orchestration) | 动态选择已有能力与流程 | 不引入第二套 Agent 编排 Runtime |
| [Building Effective Agents](https://www.anthropic.com/research/building-effective-agents) | 简单可组合、路由/并行/评估模式 | 不为每种模式开发 DSL |
| [LangGraph.js](https://github.com/langchain-ai/langgraphjs) | 可选复杂生产图执行框架 | 不作为 ADE 核心依赖，不自研图调度器 |
| [Windmill](https://github.com/windmill-labs/windmill) | Workflow as Code、开发、测试、部署 | 不引入整个平台 |
| [Agent Skills](https://agentskills.io/) | 版本化专业知识、渐进式加载 | 不预建复杂 RAG 服务 |

### 18.1 V1.3 行业最佳实践与取舍

| 来源（官方文档/项目） | 参考实践 | TK-Money 落地/取舍 |
|---|---|---|
| [Paperclip Core Concepts](https://github.com/paperclipai/paperclip/blob/master/docs/start/core-concepts.md) · [Heartbeat Protocol](https://github.com/paperclipai/paperclip/blob/master/docs/guides/agent-developer/heartbeat-protocol.md) · [CEO Heartbeat 示例](https://github.com/paperclipai/paperclip/blob/master/server/src/onboarding-assets/ceo/HEARTBEAT.md) | 原子领取工作、唤醒上下文、短管理回合、委派结果触发后续工作 | 复用 Task/Agent Session；事件优先、心跳兜底；不引入其组织服务器或照抄所有 API |
| [OpenClaw Agent Workspace](https://docs.openclaw.ai/concepts/agent-workspace) | 文件化身份、规则、记忆与工作空间组织 | BotProfile 和 SQLite 保持权威；借鉴可编辑知识及按需加载，不假定其具体启动/心跳语义跨版本不变 |
| [Anthropic Effective Harnesses for Long-running Agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | 跨上下文增量推进、可恢复进展和真实验证 | 管理状态引用、验收、重启核对；不是把长周期代码任务的细节照搬到经营 |
| [OpenAI Agents SDK: Agent Orchestration](https://openai.github.io/openai-agents-js/guides/multi-agent/) | Manager 保持控制，专业 Agent 作为委派能力；与 handoff 模式区分 | 继续使用现有异构 Runtime，不强制安装 SDK |
| [OpenAI Harness Engineering](https://openai.com/index/harness-engineering/) | 可发现知识、可执行约束、验证反馈 | 复用 Skills、可信工具、Vitest、证据及管理 Eval；不依赖巨大 Prompt |
| [Deep Agents TypeScript](https://docs.langchain.com/oss/javascript/deepagents/overview) | 规划、文件上下文、子 Agent、记忆与审批 | 作为能力完整度检查，不引入新的核心 Harness 或 LangGraph 依赖 |
| [Agent Skills Specification](https://agentskills.io/specification) | SKILL.md、YAML 元数据、参考、脚本与资源目录 | 兼容原 Markdown，逐步加载；技能文件不能授予系统权限 |
| [Anthropic Demystifying Evals for AI Agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) | 基于任务结果、轨迹和多种 grader 的评价 | BM-E01–12，确定性门禁 + 必要语义与人工评价；报告真实样本量 |

参考核对日期：2026-12-13。第三方文档随版本变化，表中 TK-Money 字段、阈值、Action 和验收均为本 RFC 自拟设计。若未来要复用第三方代码，先检查对应 commit、许可证、兼容性、安全与测试，不因模式相似就直接移植。

## 19. 风险、待决事项与源材料

| 风险 | 暂定策略 | 验证阶段 |
|---|---|---|
| 不同 Runtime 的工具、模型能力不一致 | 显式探测与人工配置，未知不派发 | AC-02 |
| 跨 Agent 产物不兼容、路径错误、依赖失效 | 结构化输出、可信引用及版本检查 | AC-03 |
| 会话复用污染输入或权限 | 按任务隔离，明确加载快照 | AC-02/03 |
| 并发费用、重复调用、取消后外部结果未知 | 领取幂等、可信预占及对账 | AC-04 |
| Agent 通过 CLI/网络绕开工具授权 | 宿主隔离与负面测试；无法隔离时限制真实执行 | AC-04 |
| 真实生图/视频服务尚未接入或质量不足 | 先 Mock 验证契约，再授权真实样片；不宣称能力已实现 | AC-05 |
| 成功经验难以复用或过拟合某模型 | Skill/配置版本、跨样本验证 | AC-01/05/06 |
| Manager 空转、循环重试或重复唤醒 | 持久化事件去重、有界回合、等待对象与恢复额度 | AC-04/05 |
| Memory 污染、过期或跨项目泄露 | 来源、确认、检索范围、失效与不可信指令隔离 | AC-01/05 |
| 桌面关闭后误认为 Agent 仍工作 | 明示运行范围，重启核对；后台服务另行决策 | AC-04 |
| Manager 误验收或自己修改规则 | 独立硬门禁、证据、版本回归与必要人审 | AC-03/05 |
| LangGraph/Electron 持久化与 Loomkit 私有能力差异 | 仅在 AC-07 开启，独立 POC、授权审查 | AC-07 |
| 经营归因不可靠 | 明确窗口、样本、成本口径，区分相关与因果 | AC-01/06 |

待 CEO/研发决定：默认管理回合、自动恢复次数与费用阈值、经验审阅策略、桌面关闭后的运行需求、默认计划节奏与授权范围、项目初始 WIP、实际 Agent Runtime 和工具可用列表、生图/视频服务费用及权限、有效测品与利润口径、知识资产正式发布责任。样例中的数字和执行绑定均为设计示意，不是已获真实业务授权。

### 19.1 源材料与证据

- 本次直接读取 V1.2 原文件（620 行），保留其管理契约、独立 Task、跨 Agent 能力选择、产物交接、可信执行、可选 Workflow、经营与知识复盘；新增 Manager Harness、Heartbeat、管理 Skills、Memory 读写、管理 Action、恢复及 Evals，并将它们整合到原 AC 路线与 T 验收门禁。
- V1.0/V1.1 及 `ecom-viral-v2.loomkit` 的详细分析沿用 V1.2 记录，本次没有重新解析 Loomkit 或验证真实模型及脚本。
- 代码快照：本次基线为 [main@47fa1b9](https://github.com/Oh-Agent-AI/tk-money/tree/47fa1b96bd3b4dd06efab4faf38139d8aef047f0)（= `origin/main`），2026-12-14 逐项复核；历史审查基线 [main@db48b98](https://github.com/Oh-Agent-AI/tk-money/tree/db48b986d968b328fb277f9c29e410b799963982) 的结论在 §1 以「基线」列区分，标为 `db48b98` 的行本次未重新验证，不得当作当前现状。
- 主要源码（相对上述固定提交）：`src/utility/bot/{runtime,context,turn,conversation,workflow,task-selection,actions}.ts`、`src/utility/coordinator/planner.ts`、`src/utility/skills/skill-loader.ts`、`src/utility/executor/{skill-prompt,task-executor}.ts`、`src/utility/agent-session/service.ts`、`src/utility/db/{store,schema,task-lifecycle,okr,bot-profiles}.ts`、`src/utility/okr/{review,draft,kr-templates}.ts`、`src/utility/tools/tool-registry.ts`、`src/utility/guardrails/guardrail-engine.ts`、`src/utility/index.ts`。第三方参考入口见 §18.1。

本文是 V1.3 待评审 RFC，不是实施结果。2026-12-14 已在本地工作树按 `main@47fa1b9` 复核并修订基线与现状描述，**未提交、未推送、未修改 GitHub 远端**；未执行代码、真实 Agent、费用调用或 Evals，也未部署第三方项目。建议的字段、回合/重试阈值、文件布局和研发顺序由本文提出，需研发与 CEO 验证；真实工具权限、沙箱、成本、持久化恢复及交付质量均待验收。

---

**最终原则：Bot Manager 是交付责任主体；Kernel 提供可信、可恢复、受约束的管理基础设施；Agent 是专业执行主体，Task 是工作承诺，Skill 是专业方法，Memory 是有证据的长期经验，Artifact 是协作媒介，OKR 是经营目标，Workflow 是按需沉淀的协作方法，LangGraph 只是可选工具。ADE 的价值不依赖某个流程框架，而在于持续组织智能体、解决阻塞、验收真实交付，并积累可验证的 Know-how。**
