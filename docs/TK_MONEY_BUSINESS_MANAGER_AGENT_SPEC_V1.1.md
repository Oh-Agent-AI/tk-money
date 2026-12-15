# TK-Money 经营型 Manager Agent 专项规格 V1.1

> 历史存档（V1.2 注）：本文件是 V1.1 评审修订稿，保留当时的契约、措辞与评审轨迹。当前实现状态、已被实现超越的条目与验证边界见 [V1.2](./TK_MONEY_BUSINESS_MANAGER_AGENT_SPEC_V1.2.md)。

> 状态：**评审修订稿（未实施）**。本文只定义契约、范围、授权与验收，**不含任何已完成的实现声明**。
> 代码基线：分支 `fix/ade-harness-v0.2`，提交 `8a99143`。
> 上游：PM《Manager 自主经营规划专项优化方案》→ 本规格 V1.0 → PM《V1.0 评审》（14 项问题 R-01…R-14 / 12 项修订 REV-01…REV-12 / 2 处源码事实修正）。
> V1.0 评审裁定：总体架构通过；Management Context 与 Management Skills 保留；`ManagerTurn`、Objective/KR 联合规划契约、管理工具与授权**必须修订**；Plan Patch 缩减首版范围；事件驱动暂缓完整实现；真实经营试点提前。
> 相关文档：[V1.0（被本文取代）](./TK_MONEY_BUSINESS_MANAGER_AGENT_SPEC_V1.0.md) · [架构原则 V0.2](./TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md) · [缺陷修复规格 V0.2](./TK_MONEY_ADE_HARNESS_V0.2_FIX_SPEC.md) · [验收进展 V0.2](./TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md)

---

## 0. V1.1 摘要

### 0.1 本版做了什么

V1.0 的架构方向被评审判定为通过，本版**不推翻架构**，只做四类修改：

1. **给 Manager 真正的管理权**：引入项目级 `ManagerPolicy` 预授权，区分「自动 / 预授权 / CEO 确认」三档，取代 V1.0「所有写操作都是提案」的一刀切（REV-01）。
2. **把 Manager 拉回共享 Harness**：明确共享工具协议、参数校验、预算、回执、取消与审计语义，禁止第二套模型调用与工具分发实现（REV-02）。
3. **修好三个契约硬伤**：目标/KR/任务的临时引用与事务确认（REV-03）、KR 决策权与字段（REV-04）、管理动作强类型契约与回执（REV-06）。
4. **改顺序**：真实经营试点从 B6 提前到 Phase 3，Plan Patch 与事件驱动推迟到 Phase 4（REV-09）。

同时修正 V1.0 的两处源码描述错误（§0.3），并新增一条 V1.0 与评审都未发现的实现冲突（§0.4）。

### 0.2 评审响应表

| 修订 | 评审要求 | 处置 | 章节 |
| --- | --- | --- | --- |
| REV-01 | 统一授权模型，区分提案、自动管理与关键审批 | **采纳**，新增 `ManagerPolicy` 三档授权 | §5 |
| REV-02 | 明确 Manager 与 Worker 共享的 Harness 边界 | **采纳**，新增共享清单与禁止清单 | §6 |
| REV-03 | 补齐新建 Objective/KR/任务的临时引用及事务确认 | **采纳**，新增 `GoalRef` 与确认事务顺序 | §7.3 |
| REV-04 | 允许 Manager 提出 KR 权重、目标值及预测假设 | **采纳并改进**：字段落在既有 `OkrDraftKr` 上，不新造契约 | §7.3 |
| REV-05 | 固定两阶段改为有预算的 Agent Loop | **采纳**，区分工具轮次与模型调用次数 | §3.3 |
| REV-06 | 定义管理工具参数、授权校验与执行回执 | **采纳**，按 kind 区分的强类型契约 + 回执 | §7.2 |
| REV-07 | 补充产物实际读取和分级业务验收 | **采纳**，新增两个工具与 L1/L2/L3 验收 | §7.6 §7.7 |
| REV-08 | 补齐真实 Runtime 与管理回合成本控制 | **采纳**，五类预算 + 未知费用不得记零 | §9 |
| REV-09 | 调整研发顺序，提前真实经营试点 | **采纳**，四阶段，试点前置 | §12 |
| REV-10 | 修正 Plan Patch 版本和重跑语义 | **采纳**，版本计数 + 首版 4 种变更 + 事务 | §7.4 |
| REV-11 | 修正事件去重与领域中立验收规则 | **采纳**，去重/批处理/频控三层 + M-S12 重写 | §10 §13 |
| REV-12 | 修正指标粒度与管理 Skill scope 的源码描述 | **采纳**，两处均已在 §0.3 修正 | §0.3 §4 |
| R-05 | 数字五分类 | **采纳**，并标注需改现有提示词平台规则 | §7.1 |
| R-14 | 验收改为结果导向 | **采纳**，重写 M-S01/M-S04/M-S06/M-S08/M-S12 | §13 |

### 0.3 对 V1.0 的源码事实修正（本轮已复核）

| 编号 | V1.0 原文 | 实际代码 | 修正 |
| --- | --- | --- | --- |
| **F-01** | C-05 / §4.4：指标「必须关联已登记的发布内容」 | **只有内容级指标才要求**。`src/utility/okr/service.ts` `recordMetric()` 中，`platformVideoId` 为空时不做发布校验；只有提供 `platformVideoId` 时才要求存在对应发布记录。**账号级指标必须继续保留** | `query_metrics` 口径改为「账号级 + 内容级人工指标快照」；内容级指标才要求关联已登记发布内容 |
| **F-02** | §6.6 / MGR-06：用 scope 区分管理技能与 Worker 技能 | `src/utility/skills/skill-loader.ts:6-14` 的 `VALID_SCOPES` 只有 `platform / category / research / replication / stage / export / custom`，**没有 `management`**；非法 scope 会直接抛错 | **已落地（WP-C）**：沿用 `custom` + 显式管理技能注册表，读取 `skills/management/*.md`；Worker 的 `loadSkillsFromDir` 不改（仍只扫顶层），也不扩展 scope |
| **F-03** | V1.0 沿用「单回合最多 2 轮工具调用 / 2 次模型调用」 | 二者不是同一概念：2 轮工具查询至少需要 3 次模型调用 | 改为有界 Agent Loop（§3.3） |

### 0.4 本轮新发现的实现冲突（V1.0 与评审均未提）

**`src/utility/db/agent-runs.ts:66` 在未提供成本时写入 `input.costUsd ?? 0`。** 这与 REV-08「不能因为模型未提供具体 Token 价格，就把调用费用自动登记为零」直接冲突，且影响面不限于 Manager 回合（Worker run 同样受影响）。V1.1 把它列为必修项：必须区分 `unknown` 与 `0`，未知费用不得参与「已花完」的判断（§9.3）。

### 0.5 评审建议中我做了调整的三处

1. **REV-04 的 KR 契约不新建**。评审提出的 `KeyResultProposal` 字段（metric / direction / baseline / target / weight）与既有 `OkrDraftKr`（`src/shared/contracts.ts`）几乎完全重合，且 `createObjectiveFromDraft()` 已按 `OkrDraftKr` 校验并落库。新建第二套 KR 契约会立刻产生映射层与口径漂移。**改为扩展既有契约**：只补 `key`（局部引用）、`measurementWindow`、粒度声明。
2. **REV-01 的预授权必须加三条约束**：预授权不覆盖发布/扣费/预算/目标变更；预授权动作必须留痕、可撤销、有上限；预授权配置本身由 CEO 设置，不由 Manager 自授。
3. **§20 的六个最小工具补一个**。`get_budget` 应留在首轮：预算与实际费用是经营决策的核心输入，且 `db/actual-costs.ts` / `db/analytics.ts` 已有只读 API，不增加成本。

---

## 1. 问题清单（V1.1）

| 编号 | 问题 | 来源 | 优先级 | 归属 |
| --- | --- | --- | --- | --- |
| P-01 | 四种意图互斥，复合需求无法在一回合完成 | V1.0 | P0 | MGR-01 |
| P-02 | 对话与规划两套上下文，且都缺经营口径 | V1.0 | P0 | MGR-02 |
| P-03 | OKR 是任务附属品（先任务后目标） | V1.0 | P0 | MGR-03 |
| P-04 | 任务契约缺「为什么做」「对哪个 KR 有贡献」 | V1.0 | P0 | MGR-04 |
| P-05 | 委派以角色为中心 | V1.0 | P1 | MGR-05 |
| P-06 | Manager 缺管理方法类技能 | V1.0 | P0 | MGR-06 |
| P-07 | Manager 只能出计划，没有可调用的管理动作 | V1.0 | P1 | MGR-07/08 |
| P-08 | 执行中拒新目标 | V1.0 | P1 | MGR-07 |
| P-09 | 关键经营事件不触发 Manager 判断 | V1.0 | P1 | MGR-08 |
| P-10 | 交付验收全靠人工 | V1.0 | P0 | MGR-09 |
| P-11 | 经营指标无自动回填 | V1.0 | P0 | MGR-09 |
| P-12 | 缺管理回合的成本与频率边界 | V1.0 | P1 | MGR-08 |
| **P-13** | **Manager 只有建议权，没有管理权；CEO 仍要当项目经理** | R-01 | **P0** | §5 |
| **P-14** | **Manager 可能与 Worker 形成两套工具执行框架** | R-02 | **P0** | §6 |
| **P-15** | **新建目标时任务无法合法引用尚未落库的 KR** | R-03 | **P0** | §7.3 |
| **P-16** | **KR 仍受固定模板限制，权重与指标选择权错位** | R-04 | **P0** | §7.3 |
| **P-17** | **「数字只能来自上下文」禁止了必要的经营推理** | R-05 | **P0** | §7.1 |
| **P-18** | **固定两阶段调用无法满足真实经营分析** | R-06 | **P0** | §3.3 |
| **P-19** | **管理动作是 `Record<string, unknown>`，不可靠** | R-07 | **P0** | §7.2 |
| **P-20** | **Manager 无法读取交付物正文，无法真正验收** | R-08 | **P0** | §7.6/7.7 |
| **P-21** | **Plan Patch 版本与变更语义不完整** | R-09 | P1 | §7.4 |
| **P-22** | **事件去重可能丢事件** | R-10 | P1 | §10 |
| **P-23** | **管理回合成本护栏未定义；未知费用被记为 0** | R-11 / §0.4 | **P0** | §9 |
| **P-24** | **领域中立规则过绝对，验收退化为关键词测试** | R-12 / R-14 | P1 | §3.2 §13 |
| **P-25** | **真实试点排得太晚** | R-13 | **P0** | §12 |
| **P-26** | **验收标准诱导新的过拟合** | R-14 | P1 | §13 |

---

## 2. 总目标与非目标

### 2.1 总目标

1. Manager 用自然语言接住复合经营需求，并在一回合内完成「查询 → 分析 → 提案 → 澄清」。
2. Manager 读到完整且有界的经营状态（目标、KR、任务、产物、能力、费用、指标、经验、约束）。
3. 目标、KR、策略与任务在同一份提案中联合产生，临时引用在确认事务内落为真实 ID。
4. 任务带经营语义：为什么存在、贡献哪条 KR、优先级、验收标准、输入来源。
5. 委派以能力为准，首版即可在真实已授权能力中选择。
6. Manager 真正读取管理技能，且加载范围可追溯。
7. **Manager 在已授权范围内真正管理**（派工、优先级、有界重试、内部交付验收），而不是只提建议。
8. **Manager 与 Worker 共享同一套 Agent Harness 机制**，不重复建设执行框架。
9. 用真实经营任务验证管理质量，且真实试点早于自动化扩张。

### 2.2 非目标

多层 Manager 组织架构 · LangGraph / 通用 Workflow 引擎 · 多 Agent 会议 · 完整 Workflow 编辑器 · 独立 Manager Memory Engine · 全自动经营决策 · 复杂 Sprint 自动调度引擎 · 自动修改 Skills · 新数据仓库/向量库/独立管理服务 · Agent Marketplace · 独立权限引擎 · **Manager 绕过宿主门禁的直连通道** · **在 Phase 3 真实试点完成前大规模建设 Plan Patch 与自动唤醒**。

---

## 3. 架构原则

### 3.1 对齐 ADE Harness 架构原则 V0.2

| 原则 | 落地方式 |
| --- | --- |
| Agent-first | 经营判断、拆解粒度、能力选择、假设与目标值由模型表达；宿主只做约束与校验 |
| Capability-driven | 能力目录由真实 ToolSpec / 执行器注册表 / Runtime 绑定生成 |
| Contract-based | 契约按 kind 强类型化；提案可省略非相关字段，执行字段严格校验 |
| Evidence-based | Observed 数字不得编造；Derived 必须可复算；估算与假设必须标注依据 |
| Secure by design | 三档授权 + 既有门禁；预授权有上限、可撤销、留痕 |
| Business-driven evolution | **Phase 3 真实试点先于自动化扩张**；每阶段先夹具后真实 |

### 3.2 领域中立（修订版）

V1.0 的「不得出现平台 ID、渠道名」过于绝对，已按评审修订：

| 情况 | 是否允许 |
| --- | --- |
| 上下文中包含平台 ID 与账号信息 | **允许**（Manager 必须知道账号属于哪个平台） |
| Manager 使用平台配置与平台能力 | **允许** |
| Manager 选择平台 Skill | **允许** |
| 工具参数引用平台账号 | **允许** |
| Manager 核心按平台强制业务流程 | **不允许** |
| 按领域固定执行器 | **不允许** |
| 因特定业务关键词拒绝合理任务 | **不允许** |

判定标准（取代 V1.0 的关键词检查）：**新增一个平台或领域能力时，Manager 核心逻辑是否需要新增业务分支**。M-S12 据此重写（§13）。

### 3.3 管理回合：有界 Agent Loop（REV-05）

**取消 V1.0 的固定两阶段。** 回合是一个有预算的循环：

```
CEO 需求 / 经营事件
   ↓
Manager 决策回合（模型）
   ├─ 需要数据 → 调用只读工具（宿主执行）→ 回到模型
   ├─ 信息足够 → 输出决策（reply / actions / questions）
   └─ 预算耗尽 → 返回「已得结论 + 未完成问题 + 继续建议」
```

约束：

1. **区分两个计数**：模型调用次数与工具动作次数分别计量，不能互相替代。
2. 预算维度：`maxModelCalls`、`maxToolActions`、`maxWallClockMs`、`maxCostUsd`（§9）。
3. 默认预算取小值，允许按任务复杂度上调；**不得把某个固定轮次当作所有管理任务的统一工作方式**。
4. **达到上限不得丢弃回合**：必须返回已得结论、未完成问题与继续建议，让 CEO 决定是否追加预算。
5. 单次自动重规划沿用 AH-01 的一次上限。

---

## 4. 代码基线现状（provenance）

> 本节只列本轮复核过、对 V1.1 决策有影响的事实；完整清单见 V1.0 §4。

| 事实 | 位置 | 对 V1.1 的影响 |
| --- | --- | --- |
| `VALID_SCOPES` 无 `management` | `src/utility/skills/skill-loader.ts:6-14` | 管理技能装载机制必须显式设计（F-02） |
| Worker 技能源 `ADE_SKILLS_DIR` / `<cwd>/skills` 只扫顶层 `*.md`；另有管理技能子目录 `skills/management/` | `skill-loader.ts:160-183`、`src/utility/index.ts:169`、`src/utility/skills/management-skill-registry.ts` | Worker 技能保持单层；管理技能不走 Worker loader，由显式白名单注册表读取 `skills/management/*.md`（不扁平化到顶层） |
| `WorkspaceToolDefinition / WorkspaceToolBudget / WorkspaceToolContext / WorkspaceToolResult` | `src/utility/executor/workspace-tools.ts:74-123` | **共享 Harness 的现成协议**（REV-02） |
| `getWorkspaceToolDefinition / resolveWorkspaceTools / executeWorkspaceTool / workspaceToolInputFromAction` | `workspace-tools.ts:564-613` | Manager 工具应接入同一协议，而非另建 |
| `confirm_plan` 已在 `withTransaction` 内提交任务与目标 | `src/utility/bot/actions.ts` `confirm_plan` | REV-03 的事务骨架已存在 |
| `draft.needsConfirmation` 为真时**仍会建任务并启动 Workflow**，不建 OKR | 同上 | 必须修正：明确目标的经营计划不得在目标未确认时派工 |
| `createObjectiveFromDraft` 在已有活跃目标时**直接抛错** | `src/utility/okr/objective-setup.ts` | 目标变更语义必须显式设计，不能当作通用入口 |
| `OkrDraftKr` 已含 `title/metric/direction/baseline/target/unit/dataSource/weight` | `src/shared/contracts.ts` | REV-04 改为扩展既有契约 |
| `OkrDraft` 已含 `needsConfirmation / confirmationPrompt` | 同上 | 目标确认语义复用 |
| `MetricSnapshot` 已有 `scope / source / valueType / timezone / periodStart / periodEnd / currency / evidenceRef / observedDate` | `src/utility/db/metrics.ts` | 指标粒度与窗口已有模型，无需新造 |
| 指标键固定为 `SnapshotMetricKey`（followers/views/completionRate/clicks/organicGmvUsd/paidGmvUsd/adSpendUsd/completedViews/completionViews） | `db/metrics.ts` `SNAPSHOT_METRICS` | Manager 只能在已注册指标集合内选择；新指标需宿主扩展 |
| 只有提供 `platformVideoId` 时才要求关联已登记发布记录 | `src/utility/okr/service.ts` `recordMetric()` | 账号级指标必须保留（F-01） |
| 指标写入方只有人工路径 | 全仓 `insertMetricSnapshot` 调用方仅 `okr/service.ts` 与测试 | 自动回填不是首轮前置条件（§12） |
| `withTransaction` 可用 | `src/utility/db/store-shared.ts:194` | REV-03 事务方案可行 |
| 未提供成本时写入 `input.costUsd ?? 0` | `src/utility/db/agent-runs.ts:66` | **与 REV-08 冲突，必修**（§0.4） |
| `Task` 已有 `priority / acceptanceCriteria / sprintId / parentTaskId / addedInSprint` | `src/shared/contracts.ts:550` | MGR-04 复用，不重复定义 |

---

## 5. 授权模型（REV-01）

### 5.1 三档授权

| 档位 | 含义 | 典型动作 |
| --- | --- | --- |
| **自动** | 无需额外确认 | 查询数据、分析经营问题、生成计划草案、读交付物 |
| **预授权** | 在项目级 `ManagerPolicy` 授权范围内自动执行 | 派发已确认计划的任务、调整未启动任务优先级、有界重试失败任务、验收低风险内部交付、要求 Worker 返工、在上限内新增低风险任务 |
| **CEO 确认** | 必须人工 | 修改主要经营目标、增加总预算、删除重要产物、改变已批准内容 |
| **独立门禁** | 永远在 Manager 之外 | 对外发布、实际广告花费、资金预占与扣费、审批版本绑定 |

### 5.2 `ManagerPolicy`（项目级配置，不新建权限引擎）

```ts
interface ManagerPolicy {
  autoDispatchApprovedTasks: boolean
  autoReprioritizePendingTasks: boolean
  autoReviewInternalDeliveries: boolean
  autoRecoverFailedTasks: boolean
  maxRecoveryAttempts: number
  maxAdditionalTasks: number
}
```

约束：

1. 预授权**不覆盖**独立门禁与 CEO 确认项；任何情况下发布、扣费、预算、目标变更都不进入预授权。
2. 预授权动作必须**留痕**（`recordAudit()`）、**可撤销**（CEO 随时收回）、**有上限**（次数、任务数、成本）。
3. `ManagerPolicy` 由 CEO 设置，**Manager 不得自授或修改**。
4. 未配置时默认全部关闭（最小权限），Manager 退回「只提案」模式。
5. 存储位置：复用项目配置或 `db/settings.ts`，实施时确定（不新增权限服务）。

---

## 6. 共享 Harness 边界（REV-02）

### 6.1 必须共享

工具协议（`WorkspaceToolDefinition` 形态）、参数校验、预算（`WorkspaceToolBudget`）、执行入口与回执、取消语义、审计记录、错误码风格。

Manager 的管理工具应通过与 `resolveWorkspaceTools / executeWorkspaceTool` 同构的注册与执行路径接入，**不得另起一套模型调用循环、工具分发或恢复机制**。

### 6.2 不必共享

Worker 的文本交付循环、隔离工作目录与输出键契约、草稿分块读写——这些是生产交付专用，Manager 不需要。

### 6.3 禁止清单

| 禁止 | 原因 |
| --- | --- |
| 在 Manager 侧新建独立的模型调用封装 | 会形成第二套 Agent 框架 |
| 在 Manager 侧新建独立的工具分发与重试实现 | 同上 |
| 为复用而提前重构全量框架 | Phase 1 不具备条件，先共享协议、后统一实现 |
| 让 Manager 工具绕过既有审计与成本记录 | 破坏证据链 |

---

## 7. 契约（V1.1）

### 7.1 `ManagerTurn` 与数字分类（R-05）

```ts
interface ManagerTurn {
  reply: string | null
  actions?: ManagerActionProposal[]
  questions?: string[]
}
```

**数字五分类**（取代 V1.0「数字只能来自上下文」）：

| 类型 | 含义 | 是否允许模型生成 | 约束 |
| --- | --- | --- | --- |
| Observed | 实际观测值 | **不允许编造** | 必须来自工具返回或上下文 |
| Derived | 由数据计算 | 允许 | 必须可复算（给出计算口径） |
| Estimated | 预测值 | 允许 | 必须注明依据 |
| Assumption | 经营假设 | 允许 | 必须标注为假设 |
| Target | 建议目标值 | 允许 | 必须待 CEO 确认 |

实现影响：现有对话提示词的平台规则第 1 条（「数字只能使用下方上下文里给出的数字，不估算、不编造」）**需要改写**，并补回归测试——这是明确变更项，不是措辞调整。

### 7.2 管理动作强类型契约与回执（REV-06）

```ts
type ManagerActionProposal =
  | { kind: 'propose_plan'; payload: ManagerPlanProposal }
  | { kind: 'propose_plan_patch'; payload: PlanPatch }
  | { kind: 'dispatch_task'; payload: { taskId: string } }
  | { kind: 'review_delivery'; payload: { taskId: string; decision: 'accept' | 'rework'; feedback: string } }
  | { kind: 'resolve_blocker'; payload: { taskId: string; strategy: 'retry' | 'replan' | 'escalate' } }
  | { kind: 'request_approval'; payload: { subject: string; detail: string } }
  | { kind: 'propose_memory'; payload: { content: string; rationale: string } }

interface ManagerActionEnvelope {
  actionId: string            // 幂等与去重
  projectId: string           // 由可信宿主绑定，不由模型提供
  targetRef: string           // 实际操作对象
  expectedVersion: number     // 防过期操作
  reason: string
  dependencies?: string[]     // 依赖的其他 actionId
  action: ManagerActionProposal
}

interface ManagerActionReceipt {
  actionId: string
  status: 'applied' | 'approval_required' | 'rejected' | 'conflict'
  reason?: string
}
```

宿主校验项：任务是否属于当前项目、是否已确认且具备执行条件、是否已派发、计划版本是否变化、动作是否获得授权、依赖动作是否已完成。**Manager 必须收到回执才知道决策是否生效**，不能「生成卡片即结束」。

### 7.3 目标 / KR / 任务联合提案（REV-03 / REV-04）

**临时引用**：

```ts
type GoalRef =
  | { kind: 'existing_kr'; id: string }
  | { kind: 'proposed_kr'; key: string }
```

**KR 提案扩展既有 `OkrDraftKr`**（不新建契约）：

```ts
interface OkrDraftKr {
  key: string                  // 新增：提案内局部引用
  title: string
  metric: KrMetricSpec         // 既有
  direction: KrDirection       // 既有
  baseline: number             // 既有
  target: number               // 既有
  unit: string                 // 既有
  dataSource: string           // 既有
  weight: number               // 既有；Manager 可提议
  measurementWindow?: string   // 新增：统计窗口
  granularity?: 'account' | 'content' | 'project'  // 新增：粒度
}
```

**决策权划分**：

| 内容 | 决定方 |
| --- | --- |
| 指标计算公式、评估器 | 宿主 |
| 数据来源真实性、统计窗口与单位合法性 | 宿主 |
| 权重是否有效、是否归一化 | 宿主 |
| **选择哪个经营指标** | **Manager**（限已注册 `SnapshotMetricKey`） |
| **指标重要程度（权重）** | **Manager 提议** |
| **目标值** | **Manager 提议、CEO 确认** |
| 新增未注册指标 | 宿主扩展（Manager 不能自造） |

**确认事务顺序**（在 `withTransaction` 内）：

```
Manager 联合提案（局部 key）
   → 校验局部 KR 引用与任务契约
   → CEO 确认完整计划
   → 创建 Objective
   → 创建 KR，映射 key → 真实 ID
   → 创建 Task，写入 objectiveId / contributesTo
   → 事务成功后派工
```

**必须修正的现有行为**：

1. `draft.needsConfirmation` 为真时，当前代码仍会创建任务并启动 Workflow。V1.1 要求：**已明确目标的经营计划，目标未确认不得派工**；探索性任务（无 `objectiveProposal`）允许不绑定 OKR 直接执行。
2. `createObjectiveFromDraft` 在已有活跃目标时直接抛错，因此**目标变更语义必须显式设计**：首版只支持「引用既有 KR」与「在无活跃目标时提案新目标」；修改既有 KR 目标值需 CEO 确认并留痕；开启新周期须先结束旧周期（周期结束入口需在实施前确认，见 §15 待核项）。

### 7.4 `PlanPatch`（REV-10）

```ts
interface PlanPatch {
  planId: string
  expectedVersion: number      // 计划版本计数，非任务摘要
  reason: string
  changes: PlanChange[]
  expectedImpact?: string
}

type PlanChange =
  | { type: 'add_task'; item: PlanPreviewItem }
  | { type: 'update_pending_task'; taskKey: string; patch: PendingTaskPatch }
  | { type: 'update_priority'; taskKey: string; priority: TaskPriority }
  | { type: 'cancel_pending_task'; taskKey: string; reason: string }
```

首版规则：

1. **版本用计划版本计数**（单调递增，持久化在计划维度），不用「任务 updatedAt 摘要」——否则任务正常推进就会让不冲突的变更失效。
2. **首版只做 4 种变更**；`request_rerun` 移出 Patch，作为独立受控动作（它作用于已开始任务，与「只动未启动任务」冲突）；`change_dependency` 延后。
3. `PendingTaskPatch` 必须有**字段白名单**（标题、描述、交付物、验收标准、优先级、输入引用），不允许任意字段覆盖。
4. **整体事务应用**：要么全部成功，要么全部回滚；变更后重新跑 `plan-graph` 图校验，防止新增任务与依赖形成环。
5. 边界不变：只影响未启动任务；运行中任务走既有取消机制；已验收产物与已批准发布对象不可静默修改。

### 7.5 `CapabilitySpec`

沿用 V1.0 定义：`capabilityId / label / tools / inputKinds / outputKinds / runtimeIds / requiresHuman / riskLevel / requiresApproval / status / estCostUsd`。只由 `plannerExecutionCapabilities()`、`tool-registry.ts` 与 Runtime 绑定生成；`status: 'planned'` 不得作为可执行能力返回。

### 7.6 工具面（首轮六个逻辑能力）

| 工具 | 职责 | 数据来源 |
| --- | --- | --- |
| `get_project_state` | 真实经营状态（项目、账号、SKU、目标、KR、Sprint、待办、**预算与费用**） | `db/projects.ts`、`db/sprints.ts`、`db/tasks.ts`、`db/actual-costs.ts`、`db/analytics.ts` |
| `query_metrics` | 经营指标（账号级 + 内容级） | `db/metrics.ts`、`okr/platform-observations.ts` |
| `search_resources` | 任务、产物、知识、能力检索 | `db/tasks.ts`、`db/assets.ts`、`knowledge/domain-catalog.ts`、能力目录 |
| `read_artifact` | **按授权读取指定产物内容与版本** | `db/assets.ts`、`acceptance/accepted-artifact.ts` |
| `propose_plan` | 提出目标、策略与任务 | 提案层 |
| `review_delivery` | 提出验收或返工建议 | 提案层 + `acceptance/*` |

补充工具（Phase 2 起按需）：`get_task_delivery`（任务契约 + 实际产物 + 运行结果 + 验收证据）、`propose_plan_patch`、`resolve_blocker`、`request_approval`、`propose_memory`。

实现要求：全部经 §6 的共享 Harness 协议接入；只读工具由宿主执行并回喂结果；提案工具只产出提案记录与卡片，不直接改状态。

### 7.7 分级验收（REV-07）

| 层 | 责任方 | 内容 |
| --- | --- | --- |
| **L1 技术验收** | Harness | 文件存在、格式正确、哈希一致、必需产物齐全 |
| **L2 业务质量验收** | Manager / Reviewer Agent | 内容是否符合目标、要求与专业标准 |
| **L3 关键经营授权** | CEO | 对外发布、重要品牌决策、资金支出 |

L2 需要 `read_artifact` 与 `get_task_delivery`：仅凭产物 ID、类型与文件名无法判断质量。媒体产物使用宿主核验后的截图、关键帧、音频等可供模型理解的证据。

L2 的自动执行受 `ManagerPolicy.autoReviewInternalDeliveries` 控制；对外发布与资金相关永远走 L3。

---

## 8. 上下文装配

沿用 V1.0 的八层结构（Business / Objective / Delivery / Resource / Finance / Growth / Learning / Constraint），修订三点：

1. **Growth 层口径修正**：账号级与内容级指标都可读；内容级指标才要求关联已登记发布内容（F-01）。指标窗口、粒度、来源（`scope / valueType / period / evidenceRef`）随数据返回，模型不得臆造窗口。
2. **数字规则改写**：Observed 不得编造；Derived 必须可复算；Estimated / Assumption 必须标注依据；Target 待确认（§7.1）。
3. 索引类上下文保持有界与「已截断」标注；对话与规划共用同一装配函数。

---

## 9. 成本治理（REV-08）

### 9.1 五类预算

| 预算 | 用途 |
| --- | --- |
| Manager Turn Budget | 单次管理回合（模型调用数、工具动作数、墙钟时间、费用） |
| Manager Daily Budget | 单项目每日管理调用上限 |
| Recovery Budget | 单个异常的恢复成本上限 |
| Task Expansion Budget | 自动新增任务数量上限（`maxAdditionalTasks`） |
| Tool Budget | 工具调用次数与时间 |

### 9.2 复用既有成本语义

预算与费用一律走 FIX-02 的成本语义（`estimatedCost / maxCost / reservedCost / actualCost / reconciliationStatus`），**不新建成本系统**。

### 9.3 必须区分的三种调用

| 类型 | 处理 |
| --- | --- |
| 有可信费用上限的付费操作 | 按上限预占与校验 |
| 订阅额度内调用 | 记录额度消耗，不登记美元花费 |
| **实际成本未知** | **保持未知，不得登记为 0** |

**必修项**：`src/utility/db/agent-runs.ts:66` 的 `input.costUsd ?? 0` 会把未知费用写成零，必须改为显式区分 `unknown` 与 `0`；未知费用不得参与「预算已用完」的判断，也不得让「零成本」掩盖真实支出。

### 9.4 管理循环的成本风险

「任务失败 → Manager 分析 → Worker 重试 → 再次失败 → Manager 再分析」会同时放大成本与任务数量。必须由 Recovery Budget + `maxRecoveryAttempts` + 事件频控共同约束（§10）。

---

## 10. 事件驱动（REV-11）

### 10.1 触发类型（首版四类）

`ceo_request` · `task_failed` · `task_review_ready` · `metric_updated`。不引入事件总线，复用现有查询点与审计/待处理记录。

### 10.2 事件最小字段

```ts
interface ManagerEvent {
  eventId: string
  type: 'ceo_request' | 'task_failed' | 'task_review_ready' | 'metric_updated'
  ref: string           // 任务 / 目标 / 指标引用
  occurredAt: string
  stateVersion: number
}
```

### 10.3 三层语义（不得混用）

| 语义 | 规则 |
| --- | --- |
| **去重** | 同一 `eventId` 重复投递只处理一次 |
| **批处理** | 不同事件可合并进同一个 Manager 回合，但**必须保留全部事件对象**，不得丢弃 |
| **频控** | 限制唤醒频率，不得以频控为名丢事件 |

V1.0 的「同项目同类事件 10 分钟合并」按 `projectId + type` 去重，会把不同任务的失败合并掉，**已废弃**。

### 10.4 并发与上限

同一项目同时只允许一个 Manager 回合与一个执行循环；冲突排队不并发。自动恢复受 `maxRecoveryAttempts` 与 Recovery Budget 约束。保留既有确定性护栏（`MAX_NEEDS_HUMAN_PER_RUN = 3`、`MAX_CONSECUTIVE_FAILURES = 2`）。

---

## 11. 权限与门禁矩阵

| 操作 | 档位 |
| --- | --- |
| 查询项目数据、读交付物 | 自动 |
| 分析经营情况 | 自动 |
| 生成计划草案 | 自动 |
| 执行已确认计划的任务 | 预授权（`autoDispatchApprovedTasks`） |
| 调整未启动任务优先级 | 预授权（`autoReprioritizePendingTasks`） |
| 有界重试失败任务 | 预授权（`autoRecoverFailedTasks` + `maxRecoveryAttempts`） |
| 验收低风险内部交付 / 要求返工 | 预授权（`autoReviewInternalDeliveries`） |
| 上限内新增低风险任务 | 预授权（`maxAdditionalTasks`） |
| 修改主要经营目标 | CEO 确认 |
| 修改既有 KR 目标值 | CEO 确认 + 留痕 |
| 增加总预算 | CEO 确认 |
| 删除重要产物 | CEO 确认 |
| 对外发布 | 独立门禁（平台与用户授权 + 审批版本绑定） |
| 实际广告花费 | 独立门禁（强制资金门禁） |
| 修改已批准内容 | 原审批失效（E12 语义） |

---

## 12. 实施阶段（REV-09）

| 阶段 | 内容 | 出口条件 |
| --- | --- | --- |
| **Phase 1 · Manager 能看懂业务** | MGR-01 / 02 / 06：统一上下文、六个只读与提案工具、管理技能、真实经营对话 | 真实 Runtime 上完成一次真实经营对话；技能加载可追溯 |
| **Phase 2 · Manager 能正确制定计划** | MGR-03 / 04 / 05 最小部分：目标与任务联合规划、临时引用与事务确认、能力选择、真实执行契约、确认后派工 | 真实 Runtime 上完成一次「提案 → 确认 → 派工」闭环 |
| **Phase 3 · 真实经营试点** | MGR-09：真实 Runtime 推广一个产品，人工发布并回收真实数据，完成两轮经营计划 | 两轮计划 + 真实发布回执 + 真实指标 + 真实成本或可核验零成本 + 人工复盘 |
| **Phase 4 · Manager 能自主调整经营** | MGR-07 / 08：按真实阻塞逐步开放 Plan Patch、自动验收、异常恢复、事件驱动 | 每项开放都有真实试点中的具体阻塞作为依据 |

**硬约束**：

1. **Phase 3 完成前，不大规模建设 Plan Patch 与自动唤醒机制。** 先验证 Manager 能不能做出正确决策，再让它更频繁、更自主地决策。
2. Phase 3 **不得**因为「再多做一个功能」而推迟；试点失败允许回退修订 Phase 1/2。
3. 人工指标录入足以验证首轮闭环；**自动指标回填不是首轮前置条件**（与 §0.3 F-01 口径统一）。

---

## 13. 验收（结果导向，R-14）

| 编号 | 场景 | 通过依据（结果导向） | 证据档位 |
| --- | --- | --- | --- |
| M-S01 | 复合经营需求 | Manager 能完成必要的数据查询、经营分析与行动建议；**需要澄清时提出问题，不强制所有请求都产生计划或管理动作** | 夹具 → 真实 Runtime |
| M-S02 | 管理上下文完整且有界 | 八类上下文齐备；索引超限有截断标注；对话与规划同源；Observed 数字无编造 | 夹具 |
| M-S03 | 目标与计划联合 | 同一次规划产出目标/KR 与任务；临时引用在确认事务内落为真实 ID；探索性任务不被强建 OKR；目标未确认不派工 | 夹具 |
| M-S04 | 目标驱动任务契约 | 任务带经营语义且**字段与任务复杂度相称**（简单探索任务不被迫填冗余字段）；`contributesTo` 越界被拒 | 夹具 |
| M-S05 | 能力驱动委派 | 能在真实已授权能力中选出执行者；未注册/未授权能力被明确拒绝 | 夹具 → 真实 Runtime |
| M-S06 | 管理技能生效 | **三层**：工程层（正文确实加载、版本可追溯）· 模型层（真实 Runtime 在留出任务上规划更合理）· 业务层（人工判断无效任务与干预是否减少）。**不用固定 Mock 输出证明专业能力** | 三层分别标注 |
| M-S07 | Plan Patch | 四种变更生效；运行中任务被拒；版本不匹配被拒；事务失败整体回滚；图校验防环 | 夹具 |
| M-S08 | 事件驱动 | 四类触发各能唤醒；重复投递去重；**不同事件批处理后全部保留**；频控不丢事件；同项目不并发 | 夹具 |
| M-S09 | 门禁不被绕过 | 预授权不覆盖发布/扣费/预算/目标；未授权发布与扣费被宿主拦截 | 夹具（**需补端到端**） |
| M-S10 | 真实经营闭环 | Phase 3 两轮计划 + 真实发布回执 + 真实指标 + 真实成本 + 人工复盘 | **真实试点（当前未验证）** |
| M-S11 | 成本与频率边界 | 五类预算可计量且生效；未知费用不被记为 0；管理循环不失控 | 夹具 |
| M-S12 | 领域中立 | **注入一个新平台/领域能力时，Manager 核心文件零改动**（结构化检查，不做关键词搜索） | 夹具 |
| M-S13 | 数字纪律 | Observed 无编造；Derived 可复算；Estimated/Assumption 标注依据；Target 待确认 | 夹具 |

分档纪律沿用《验收进展 V0.2》：夹具 ≠ 验收；guardrail 单测 ≠ 端到端；纯函数拼装 ≠ 实际加载。

---

## 14. DoD 与测试矩阵

### 14.1 DoD

1. §5–§11 的每条规则都有实现与测试，或有明确的「人工/试点」标注。
2. 新增契约均有 zod schema、错误码与错误信息模板；管理动作有回执。
3. `ManagerPolicy` 默认全关；预授权动作全部留痕、可撤销、有上限。
4. Manager 工具经共享 Harness 协议接入，无第二套模型调用/工具分发实现。
5. 未知费用不再被登记为 0（`agent-runs.ts` 必修）。
6. 门禁不被绕过；M-S09 端到端缺口明确标注。
7. 文档口径与《架构原则 V0.2》《验收进展 V0.2》一致，不把目标能力写成已实现。

### 14.2 测试矩阵

| 测试文件 | 覆盖 |
| --- | --- |
| `bot-management-context.test.ts` | 八类上下文、索引截断、指标粒度、同源 |
| `bot-management-turn.test.ts` | `ManagerTurn`、数字五分类、复合需求分派 |
| `bot-manager-policy.test.ts` | 三档授权、默认全关、上限、撤销、留痕 |
| `bot-management-tools.test.ts` | 六个工具、只读执行、越权拒绝、预算生效 |
| `bot-manager-actions.test.ts` | 强类型动作、幂等、版本冲突、回执状态 |
| `planner-objective-proposal.test.ts` | 局部 KR 引用、确认事务顺序、目标未确认不派工、探索性任务 |
| `planner-task-contract.test.ts` | `contributesTo` 校验、字段与复杂度相称 |
| `bot-plan-patch.test.ts` | 四种变更、版本计数、事务回滚、图校验防环 |
| `bot-manager-events.test.ts` | 去重/批处理/频控、并发闸 |
| `bot-manager-cost.test.ts` | 五类预算、unknown vs zero |
| `management-skills.test.ts` | 装载机制（`custom` 或新 scope）、加载 trace |
| `manager-domain-neutrality.test.ts` | 注入新平台后 Manager 核心零改动 |

---

## 15. 未验证项、风险与待核项

### 15.1 沿用《验收进展 V0.2》的未验证项

真实 Runtime（Codex 仍 HTTP 401）· 真实付费（可信上限缺失）· 真实试点未开始 · E10/E11 仍为 guardrail 单测。

### 15.2 V1.1 新增风险

| 风险 | 缓解 |
| --- | --- |
| 预授权扩大 Manager 权限 | 默认全关、上限、留痕、可撤销、门禁不覆盖 |
| 有界 Loop 带来成本不确定性 | 五类预算 + 达上限必须返回部分结论 |
| 目标变更语义不清导致周期冲突 | 首版只支持引用既有 KR 或无活跃目标时新建；其余显式拒绝 |
| 共享 Harness 引发过早重构 | 先共享协议与语义，不统一实现；重构延后 |
| 事务确认失败留下半截状态 | 全部在 `withTransaction` 内，失败整体回滚 |

### 15.3 待核项（实施前必须确认）

1. **目标周期结束/更替的既有入口**（结束旧周期、开启新周期的 API 与 UI 路径）——V1.1 首版不引入新语义，但必须先确认既有能力边界。
2. `ManagerPolicy` 的存储位置（项目列 vs `db/settings.ts`）。
3. 计划版本计数的持久化位置（计划维度）。
4. ~~管理技能装载机制二选一（F-02 / D-MGR-11）。~~ 已确定：沿用 `custom` + 显式管理技能注册表读取 `skills/management/` 子目录，不改 Worker loader。

---

## 16. 待裁定决策点

| 编号 | 决策 | 建议 | 影响 |
| --- | --- | --- | --- |
| D-MGR-01 | 管理回合默认预算 | 模型调用 4 / 工具动作 6 / 墙钟 120s，可按复杂度上调 | Phase 1 成本 |
| D-MGR-02 | 只读工具是否允许模型直接调用宿主 API | **不允许**，一律经工具面 | 安全边界 |
| D-MGR-03 | 是否改造 Worker 技能 loader 支持嵌套目录 | **不改**；管理技能另走 `skills/management/` 显式白名单加载器 | MGR-06 |
| D-MGR-04 | Manager 是否可提议 KR 权重 | **可提议**，宿主校验归一化，CEO 确认 | REV-04 |
| D-MGR-05 | 是否支持多前置依赖 | 首版**不做**（图算法变更） | MGR-04/07 |
| D-MGR-06 | Plan Patch 首版范围 | **4 种变更**，重跑独立，依赖编辑延后 | REV-10 |
| D-MGR-07 | 事件批处理窗口 | 同项目 10 分钟内合并为一次回合，**保留全部事件对象** | MGR-08 |
| D-MGR-08 | 试点选题 | SaaS 推广 + 电商各一个 | MGR-09 |
| D-MGR-09 | `ManagerPolicy` 默认值 | **全部关闭**（最小权限） | REV-01 |
| D-MGR-10 | 计划版本来源 | **计划版本计数**（非任务摘要） | REV-10 |
| D-MGR-11 | 管理技能 scope | **已定**：沿用 `custom` + 显式管理技能注册表（`skills/management/`），不扩展 scope | F-02 |
| D-MGR-12 | 未知费用处理 | **保持 unknown**，禁止记 0 | REV-08 |

---

## 17. 变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| V1.0 | 2026-12-15 | 初稿。基于 `8a99143` 源码核查，将 PM 提案落成九个工作包与契约；记录五处事实修正。 |
| V1.1 | 2026-12-15 | 按 V1.0 评审修订：新增授权模型（REV-01）与共享 Harness 边界（REV-02）；修正目标/KR/任务联合契约（REV-03/04，改为扩展 `OkrDraftKr`）；管理动作强类型化与回执（REV-06）；新增产物读取与分级验收（REV-07）；成本治理与 unknown/zero 区分（REV-08，含 `agent-runs.ts:66` 必修项）；实施顺序改为四阶段、真实试点提前（REV-09）；Plan Patch 缩减并采用版本计数（REV-10）；事件去重/批处理/频控三层（REV-11）；修正两处源码描述（F-01 指标粒度、F-02 skill scope）与固定两阶段（F-03）；验收改为结果导向并新增 M-S13（R-14）。**本文仍不含任何已实现声明。** |
