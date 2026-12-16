# TK-Money V1.4 R4｜M5-A 需求工单主链实施记录（PM-01–PM-05）

**实施基线：** `b896a00`（分支 `r4/m5-workorder-core`）　｜　**范围：** R4 §3 需求确认与工单生命周期、§4 任务如何保持对原始需求的贡献、§6 归因口径边界、§8 工程契约与迁移、§15 工单任务包 A、§16 验收矩阵　｜　**日期：** 2026-12-17

本记录只声明本轮确定性实现与本地自动化验证。没有做 UI、没有接入执行提示词，也没有做真实模型验证；相关边界见 §11。

## 01　交付范围

| 任务 | 本轮交付 |
|---|---|
| PM-01 工单 | `WorkOrder` 共享类型 + `work_orders` 表；稳定 id、projectId、ownerId、生命周期状态、revision、baselineVersion、planId、时间戳。 |
| PM-02 基线 | `WorkOrderBaseline` + `WorkOrderCriterion`；不可变、按 version 追加的 `work_order_baselines` / `work_order_criteria` 表与 DB 级防篡改触发器。 |
| PM-03 关联 | `WorkOrderTaskLink`（R4 §8 逻辑名 TaskLink）；direct / support / exploration 三类声明与宿主校验；任务可反查工单、基线与条件。 |
| PM-04 确认恢复 | draft / pending_confirmation 提案跨重启保存；`confirmOrder` 在同一事务写基线 v1（条件、状态与幂等回执）；同 requestId 重放与冲突。 |
| PM-05 Worker 上下文 | `getWorkerWorkOrderContext(store, taskId)` 最小上下文：意图摘要、约束、相关条件与未知差距、任务贡献、下游与上游证据版本。 |

**本轮没有做**：PM-06 之后的覆盖检查、影响分析、级联、阻塞、Manager 复查、验收判定与界面（见 §11）。

## 02　数据库迁移 v32

- 迁移号 **v32**，名称 `work_order_core_v32`；`SCHEMA_VERSION` 31 → 32。
- `openDatabase` 的升级前备份清单新增 `*.before-work-orders-v32.sqlite`。
- 纯新增 7 张表，不改既有表；新入口不修改旧任务、不自动生成确认承诺。
- 同步更新了既有 `SCHEMA_VERSION` 断言、迁移清单和「最新迁移」期望（`db-migration-v23/v29/v30/v31`、`contract-v12-v14`、`manager-task-contract`、`runtime-executor-integration` 等）。

| 表 | 作用与关键列 |
|---|---|
| `work_orders` | 工单身份与当前状态：state CHECK 八种生命周期、revision >= 1、baseline_version >= 0、plan_id、confirmed_at / last_transition_at / paused_at / closed_at / cancelled_at。 |
| `work_order_proposals` | 跨重启的提案：status（draft / pending_confirmation / confirmed / superseded / cancelled）、target_baseline_version、content_json、content_hash、submitted_at / confirmed_at / confirmed_by。 |
| `work_order_baselines` | (order_id, version) 主键的基线快照：original_ref_json、intent_json、constraints_json、approved_by/at、source_proposal_id。 |
| `work_order_criteria` | (order_id, baseline_version, id) 主键：required、statement、method、scope、source、target_json、window_json、verifier、ordinal。 |
| `work_order_task_links` | 任务贡献：task_id（**唯一索引**：每个任务只引用一个工单/基线）、baseline_version、purpose、criterion_ids_json、supports_json、purpose_note、question、stop_condition、review_at、resource_limit。 |
| `work_order_transitions` | 生命周期事件历史：seq、(from_state,to_state)、(from_revision,to_revision)、action、actor、reason、metadata_json。reopen 的 metadata 保存 previousSnapshot。 |
| `work_order_requests` | 确认请求幂等账本：request_id 主键、fingerprint、response_json、request_kind、order_id / proposal_id。 |

- **不可覆写**：`trg_work_order_baselines_no_update/no_delete` 与 `trg_work_order_criteria_no_update/no_delete` 在 SQLite 层 ABORT 对基线/条件的 UPDATE 与 DELETE，只能以新 version 追加。`confirmOrder` 与 `createBaselineRevisionProposal` 是已有写入路径。
- 关键索引：`idx_work_orders_project_state`、`idx_work_order_proposals_order`、`idx_work_order_criteria_order`、`idx_work_order_task_links_order`、唯一 `idx_work_order_task_links_task`、`idx_work_order_transitions_order`、`idx_work_order_requests_order`。
- 外键（CASCADE）连到 projects / work_orders / tasks / 基线（复合外键 `(order_id, baseline_version)`）。
- 迁移测试 `src/utility/__tests__/db-migration-v32.test.ts`：v31 升级、备份内容、列/索引/外键/触发器检查、CHECK 约束、重跑幂等、失败回滚后可继续升级。迁移中断时新表与 schema_migrations 记录一起回滚。

**回退说明**：新表是 additive 的；回退本提交后旧代码不读取它们，已有行与审计保留，不要 DROP 表。关闭新入口即可停止新的工单写入。升级前备份保留在 `*.before-work-orders-v32.sqlite`。

## 03　共享契约（`src/shared/work-order-contracts.ts`）

无 Node 依赖、可 JSON 序列化；node / web 两个 tsconfig 都会编译。

- `WorkOrderState`：`draft | clarifying | pending_confirmation | active | paused | in_review | closed | cancelled`。`WORK_ORDER_TRANSITIONS` 表达完整可达表；`WORK_ORDER_ACTION_TRANSITIONS` 把动作（clarify / submit / confirm / pause / resume / start_review / close / cancel / reopen）映射到允许的来源状态。
- `WorkOrder`、`WorkOrderBaseline`、`WorkOrderCriterion`、`WorkOrderCriterionWindow`、`WorkOrderCriterionTarget`（number / boolean / artifact / manual 四类判别联合）、`WorkOrderOriginalRef`、`WorkOrderIntent`、`WorkOrderConstraint`。
- `WorkOrderProposal` + `WorkOrderProposalContent`；`WorkOrderTaskLink`（别名 `TaskLink`）；`WorkOrderTransitionRecord`；`WorkOrderSummary` + counts / timestamps；`WorkerWorkOrderContext`。
- `WorkOrderConfirmationReceipt`：requestId、orderId、proposalId、projectId、state、revision、baselineVersion、confirmedBy、confirmedAt、criterionIds、planId。
- `WORK_ORDER_ERROR_CODES` / `WorkOrderError`：`VERSION_CONFLICT`、`REQUEST_CONFLICT`、`CROSS_PROJECT_REFERENCE`、`WORK_ORDER_CRITERION_INVALID`、`WORK_ORDER_TASK_LINK_INVALID`、`WORK_ORDER_TASK_ALREADY_LINKED`、`WORK_ORDER_TASK_LINK_CYCLE`、`WORK_ORDER_BASELINE_VERSION_CONFLICT`、`WORK_ORDER_PROPOSAL_NOT_PENDING` 等；带 `details` 与字段级 `issues`。
- 纯校验函数：`validateWorkOrderCriterion` / `validateWorkOrderCriteria` / `validateWorkOrderCriterionTarget` / `validateWorkOrderCriterionWindow` / `validateWorkOrderProposalContent` / `validateWorkOrderTaskLinkShape`。
  - 必需（required）条件必须 method 与 verifier 非空；非必需条件可留空。
  - number 目标须为有限 value、有效操作符（gte/gt/lte/lt/eq/between）、非空 unit；between 要 max > value 且只有 between 可用 max。boolean 要 expected；artifact 要 deliverable；manual 要 description。
  - 窗口是半开区间 [start,end)：需可解析 ISO 时间、end > start、非空 timezone；可为 null。
  - 条件 id 在基线内唯一；至少一条必需条件；约束 id 唯一；标题/负责人/原话引用/意图摘要/预期结果必填。

## 04　宿主服务接口（`src/utility/db/work-orders.ts`）

全部以 `AdeStore` 为第一个参数（与 run-checkpoints 等新模块一致），读写同一 `store.db`，所有写操作包在 `withTransaction`（SAVEPOINT）里。

**提案与确认**

| 接口 | 说明 |
|---|---|
| `createWorkOrderProposal(store, {projectId, content, state?})` | 创建 draft（或 clarifying）+ 初始提案（targetBaselineVersion=1，status=draft）。校验项目与内容。 |
| `updateWorkOrderProposal(store, {proposalId, expectedRevision, content})` | 编辑 draft / pending_confirmation 提案；不合法内容拒绝；revision+1。 |
| `submitWorkOrderProposal(store, {proposalId, expectedRevision, actor?})` | 校验内容并把 draft 提案与工单一起转为 pending_confirmation；写 submit 事件。 |
| `confirmOrder(store, {proposalId, expectedRevision, requestId, actor?})` | 确认当前提案，原子写基线/条件/状态/回执；见 §05。 |
| `createBaselineRevisionProposal(store, {orderId, expectedRevision, content, actor?})` | 仅 active 工单：生成 target=当前+1 的 pending_confirmation 基线改版提案；原基线保持有效，确认前不改 baselineVersion。 |

**生命周期**：`transitionWorkOrder(store, {orderId, expectedRevision, action, actor?, reason?, resumeOwner?})` 及便捷包装 `clarifyOrder` / `pauseOrder` / `resumeOrder` / `startOrderReview` / `closeOrder` / `cancelOrder` / `reopenOrder`。

- 每次转换 revision+1，写一条 `work_order_transitions`；旧 expectedRevision → `VERSION_CONFLICT`；来源状态不在动作允许集 → `WORK_ORDER_INVALID_TRANSITION`，不改任何行。
- pause 必须给 reason，并把 `resumeOwner`（缺省为 ownerId）写入 event metadata；cancel / reopen 必须给 reason；reopen 记录 previousSnapshot（state/revision/baselineVersion）并清除 closed_at / cancelled_at。pause 记 paused_at，resume 清空 paused_at。close 只从 in_review；confirm 只从 pending_confirmation（基线改版是 active 上的特例）。

**读取**

`getWorkOrder`、`getWorkOrderProposal`、`listWorkOrderProposals`、`getWorkOrderBaseline(store, orderId, version?)`、`listWorkOrderBaselines`、`listWorkOrderCriteria(store, orderId, version?)`、`listWorkOrderTaskLinks(store, orderId, baselineVersion?)`、`getWorkOrderTaskLink`（别名 `getTaskLink`）、`listWorkOrderTransitions`、`getOrderSummary`（别名 `getWorkOrderSummary`）、`getTaskWorkOrderView`、`getWorkerWorkOrderContext`。

**TaskLink**：`linkTask(store, {taskId, orderId, baselineVersion?, purpose, criterionIds?, supports?, purposeNote?, question?, stopCondition?, reviewAt?, resourceLimit?})`（别名 `createTaskLink`）。

## 05　confirmOrder：原子确认与幂等

1. 先按 requestId 查 `work_order_requests`：存在且 fingerprint 相同 → 原样返回 `response_json` 的原回执（不写任何新行，不再校验当前状态/版本），所以成功后的重放仍得到原 receipt。fingerprint = sha256(`{kind:'confirm', proposalId, expectedRevision}`)。存在但 fingerprint 不同 → `REQUEST_CONFLICT`。
2. 无账本记录时依次校验：提案存在、工单存在 → **expectedRevision 必须等于工单当前 revision，否则 `VERSION_CONFLICT`**（即使提案已确认也先到此错误）→ 提案 status=pending_confirmation（否则 `WORK_ORDER_PROPOSAL_NOT_PENDING`）→ targetBaselineVersion 必须 = baselineVersion+1（否则 `WORK_ORDER_BASELINE_VERSION_CONFLICT`）→ 初始确认需 pending_confirmation 状态，基线改版确认需 active 状态 → 内容校验 + content_hash 一致。
3. 同一个 SAVEPOINT 事务内写：`work_order_baselines`（version=target）、逐条 `work_order_criteria`、`work_orders`（state=active、revision+1、baseline_version、title/owner/planId、时间戳，WHERE revision 兜底）、`work_order_proposals` 改 confirmed 且将其余 pending 提案 superseded、`work_order_transitions` 追加 confirm 事件、最后插入 `work_order_requests` 账本。
4. 任一步抛错 → 整个 SAVEPOINT 回滚：状态仍是原样、revision 不变、无基线/条件残留、没有 request 账本、没有 confirm 事件；调用方异常而不是显示成功。测试用触发器在 baseline INSERT 与 request INSERT 两个位置注入失败，再验证同一 requestId 修复后可成功重试。
5. 回执字段即 `WorkOrderConfirmationReceipt`。同 requestId 同参数重放 `toEqual` 原回执（包括 confirmedBy/confirmedAt）；重复调用不会新增基线或 revision。

## 06　基线不可覆写与追加

- `confirmOrder`（初始）写 v1；`createBaselineRevisionProposal` + `confirmOrder` 追加 v2。旧 version 行与条件原样保留；`listWorkOrderBaselines` 返回 [1,2]。
- 对基线/条件的 UPDATE/DELETE 由触发器拒绝（测试验证 /append-only/）。
- 新 baseline 确认后，`getOrderSummary` 只取当前 baselineVersion 的 criteria 与 taskLinks，不把旧版任务关联混入摘要（旧版本行仍在，`listWorkOrderTaskLinks(store, orderId, 1)` 可查）；跨版本重挂任务属于 PM-06 覆盖/影响工作，本轮只返回 `WORK_ORDER_BASELINE_VERSION_CONFLICT` 拒绝旧版本新关联。

## 07　TaskLink 校验

- 任务与工单必须存在，且 task.projectId === order.projectId，否则 `CROSS_PROJECT_REFERENCE`。
- 工单必须有已确认基线；link 的 baselineVersion（缺省=当前）必须等于当前 baselineVersion，否则 `WORK_ORDER_BASELINE_VERSION_CONFLICT` / `WORK_ORDER_NO_BASELINE`。
- 仅 active / paused / in_review 工单可新增关联，其他状态 `WORK_ORDER_ORDER_NOT_LINKABLE`。
- 每个 task 只能有一个 link（唯一索引 + 预检 `WORK_ORDER_TASK_ALREADY_LINKED`）。
- 纯形态（共享 `validateWorkOrderTaskLinkShape`）：**direct 必须 criterionIds 非空**；**support 必须 supports 非空且 purposeNote 非空**；**exploration 必须 question 与 stopCondition 非空**（可附 reviewAt / resourceLimit）。purpose 只能是三者之一。
- 交叉引用：criterionIds 必须存在于该基线（`WORK_ORDER_CRITERION_NOT_FOUND`）；supports 中任务必须存在且同项目（`CROSS_PROJECT_REFERENCE`），不能指向自己，不能成环（`WORK_ORDER_TASK_LINK_CYCLE`，沿 supports 图 DFS）。
- 反向查询：`getTaskWorkOrderView(store, taskId)` 返回 link、同版本 `WorkOrderSummary`、相关 criteria 与 unknown gaps；`getWorkerWorkOrderContext` 用同一图遍历把 support 下游的 criterionIds 也纳入相关条件。

## 08　getOrderSummary

单次 `withTransaction` 读取并返回同一 baselineVersion 的：state、revision、baselineVersion、title/ownerId/planId、order、baseline、criteria、taskLinks、counts（criteriaTotal/Required/Optional、taskLinks、directLinks/supportLinks/explorationLinks、linkedTasks、pendingProposals）、timestamps（createdAt/updatedAt/confirmedAt/lastTransitionAt/pausedAt/closedAt/cancelledAt）、pendingProposal（最新 pending_confirmation 提案；没有为 null）。

- 未确认（baselineVersion=0）：baseline=null、criteria=[]、taskLinks=[]、counts 为零。
- 所有 criteria / taskLinks 的 baseline 都与 summary.baselineVersion 相同；不拼接多个异步响应。
- 摘要不含验收结论、覆盖率或预测（PM-06+ / C 组未做）。

## 09　Worker 上下文（最小版）

`getWorkerWorkOrderContext(store, taskId)` 返回 `WorkerWorkOrderContext`，未关联任务/不存在任务返回 null：

- 原始意图摘要 `intentSummary`、`expectedOutcome`，`constraints`（整张基线的适用约束清单）。
- 相关 `criteria`（link 的 criterionIds 沿 support 下游可达条件）与 `gaps`：每条 gap 为 `{status:'unknown', currentValue:null, target, note}`。**未接入度量/验收，因此永远是 unknown，不是 0 也不是通过。**
- `contribution`：purpose、criterionIds、supports、purposeNote、question、stopCondition、reviewAt、resourceLimit；`downstream` 解析 supports 任务的 title/status。
- `upstream`：baselineVersion、baselineApprovedAt、task.inputRefs、最近一次 agent_run 的 inputVersion / artifactIds / lastRunId / lastRunStatus，以及 task 的 assets（id/versionNo/sha256）。
- `authorizationNotice`：文档、网页与模型建议不授予权限；执行前仍按已确认基线与当次授权校验。
- `assembledAt` + 每次调用实时读库：切换 Runtime/重试调用方重新取得上下文即可反映新的 inputRefs 与最新 run（测试覆盖）。**未改 generic-agent / workspace-agent / task-executor 的提示词装配；没有真实模型使用它的验证。**

## 10　自动化证据

新增测试（15 项）：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/shared/__tests__/work-order-contracts.test.ts` | 6 | 状态转换表、必需条件核验方法、目标类型/窗口校验、重复 id/必需条件、TaskLink 三类形态。 |
| `src/utility/__tests__/r4-m5-workorder-core.test.ts` | 7 | draft/pending 提案跨重启、confirm 幂等/冲突/旧 revision、事务回滚注入、完整生命周期与 revision 并发、TaskLink 同项目/环路/三类约束、基线不可变与 v2 追加、摘要同版本一致、Worker 上下文与重新装配。 |
| `src/utility/__tests__/db-migration-v32.test.ts` | 2 | v31→v32 升级、备份、列/索引/外键/约束/触发器、重跑幂等、失败回滚与修复。 |

**本轮验证命令与结果**（在 `C:/Users/gold3/Code/tk-money/.worktrees/r4-m5-workorder`）：

- `pnpm run typecheck`：通过（node + web）。
- `pnpm exec vitest run src/shared/__tests__/work-order-contracts.test.ts src/utility/__tests__/r4-m5-workorder-core.test.ts src/utility/__tests__/db-migration-v32.test.ts`：3 文件 15 项通过。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **113 个测试文件通过，1081 项通过，1 项跳过（共 1082 项），0 失败**（耗时 332.53s）。

## 11　未做、未验证与已知边界

- **未做 PM-06+**：覆盖差异（verified/covered/partial/uncovered）、previewPatch/applyPatch、缺口拒绝、级联影响、阻塞、Manager 复查、evaluate/close 的验收规则、Acceptance 表、归因/进度/预测/验收快照等 C 组工作。本包的 `closeOrder` 仅是生命周期转换，**不检查验收结果**。
- **未做 UI / IPC / preload / renderer**：无确认卡、工单详情、审批按钮或路由；仅共享契约与 utility/db 服务。
- **未接入 Worker 提示词**：`getWorkerWorkOrderContext` 只提供可调用函数和测试；`generic-agent` 等执行路径未改，没有真实 Runtime / 模型消费该上下文的证据，不构成 PM-05 的运行验证。
- **未做权限/输入版本/剩余资源重验**：resumeOrder 只做状态机与乐观并发；pause→active 前的权限、输入版本、剩余资源校验留给后续。
- **未生成/修改任务行**：confirm 不创建任务、不改 tasks 表；TaskLink 是独立表；历史任务未自动标记或迁移（无项目开关/迁移批处理）。任务唯一关联为当前实现的简化（同任务升级到新 baseline 需要后续 PM-06 的显式重挂）。
- **未做真实模型/真实经营验收**；未做 72 小时演练；未验证迁移回退演练（仅自动化验证备份与迁移回滚）。
- 涉及未知：Worker 上下文的 gaps 永远 unknown（而不是 0 / 通过）；没有 measurement/evaluate 来源。`createBaselineRevisionProposal` 只允许 active 工单，没有差异预览覆盖/预算/权限变化展示（PM-06/07）。
- 台账用新建 `work_order_requests`（没有复用 plan_previews / manager_state；这样确认不与既有计划确认生命周期耦合）。
- 未删改任何规范文档。

## 12　回退入口

回退本提交即可撤掉 `work-orders.ts` / 共享契约 / v32 迁移 / 对应测试；新表为 additive，旧库已有 `schema_migrations` v32 记录和行保留可查，旧代码忽略它们。若需再次升级，迁移是幂等的（IF NOT EXISTS）；不要 DROP 新表，保留审计。
