# TK-Money V1.4 R4｜M5-B 工单覆盖、影响与级联实施记录（PM-06–PM-08）

**实施基线：** `b4d8c59`（分支 `r4/m5-coverage`，worktree `.worktrees/r4-m5-coverage`）
**范围：** R4 §4 覆盖检查、§5 阻塞/决策的确定性前置、§16 AT-02 / AT-07 / AT-08、联合验收 AT-45 的确定性部分
**日期：** 2026-12-17

本包只交付可测试的**覆盖检查 + 影响摘要 + 级联模拟 + 安全 apply 门槛**（纯函数 + 现有 store 包装）。
没有接 UI / IPC / Worker 提示词，没有做验收快照、归因、预测，也没有新增表或迁移。

## 01　交付范围

| 任务 | 本轮交付 |
|---|---|
| PM-06 覆盖检查 | `computeWorkOrderCoverage`：逐条件 `verified` / `covered` / `partial` / `uncovered`；缺口条件 ID、相关任务、可行替代路径、工期/成本不确定项、输入完整性问题。 |
| PM-07 影响摘要 | 模拟结果的 `before` / `after` 覆盖差、`newGapCriterionIds` / `closedGapCriterionIds` / `affectedCriterionIds` / `affectedTaskIds`、成本估算变化、复查时间前后与不确定项。 |
| PM-08 级联模拟 | `simulateWorkOrderPatch` / `previewWorkOrderPatch` / `applyWorkOrderPatch`：`cancel_task` / `skip_task` / `replace_task` / `set_dependency` / `link_task` 整批模拟，含 `todo` 后代隐式取消、替代路径保留、同批补救。 |

**新增文件**

- `src/shared/work-order-coverage-contracts.ts`：共享契约（覆盖报告、可注入证据、补丁操作、影响、错误类）。web/node 两个 tsconfig 都编译，无 node 依赖。
- `src/utility/work-order-coverage.ts`：纯函数引擎（不碰 DB、不读时钟；`now` 可注入）。
- `src/utility/db/work-order-coverage.ts`：`getWorkOrderCoverage`（别名 `evaluateWorkOrderCoverage`）、`previewWorkOrderPatch`（别名 `previewPatch`）、`applyWorkOrderPatch`（别名 `applyPatch`）。
- `src/utility/__tests__/r4-m5-workorder-coverage.test.ts`：9 项测试。
- 本文件。

既有 `work-order-contracts.ts` / `work-orders.ts` / `schema.ts` **未改**。

## 02　覆盖状态（PM-06）

输入是当前 `baselineVersion` 的 `criteria` / `taskLinks`、项目全部 tasks（`id / projectId / title / status / parentTaskId / assignee / estimatedCostUsd / actualCostUsd`）、
`ownerId`、`deadline` 以及**调用方注入**的 `WorkOrderCoverageEvidence[]`。

`WorkOrderCoverageEvidence` 是本包设计的最小可注入结构：`id, orderId?, baselineVersion, criterionId, verdict ('passed' | 'failed' | 'pending' | 'inconclusive'), taskId?, recordedAt?, expiresAt?, revoked?, sourceRef?, note?`。
**引擎不验证证据真实性、不落库、不生成证据。** 只有同一工单、同一当前基线、同一条件、未撤销、未过期（`expiresAt <= now` 为过期）的记录才是有效记录；
其它进入该条件的 `rejectedEvidence`（并给出 `EVIDENCE_BASELINE_MISMATCH` / `EVIDENCE_REVOKED` / `EVIDENCE_EXPIRED` 等 code）。

| 状态 | 判定（按优先级） |
|---|---|
| `verified` | 有效证据里有 `passed` 且没有 `failed` 冲突。 |
| `covered` | 无 `passed` 时：有有效 `failed` 证据（“有依据但失败也计入覆盖”，单独记 `failedEvidenceIds`）；或有可行直接任务路径（`todo` / `running` / `review` / `needs_you` 且依赖链无 cancelled/failed/缺失/环路）；或存在有效观测安排（任务有责任人且 `reviewAt` 在未来、任务未取消/失败）。 |
| `partial` | 以上都不成立，但仍有不充分依据：`pending`/`inconclusive` 证据；或直接任务为 `done` 但无合格证据（`TASK_DONE_WITHOUT_EVIDENCE`）；或直接任务 failed / blocked；或只剩 live 的 support-only 路径；或观测安排不完整（过期 / 无责任人）。 |
| `uncovered` | 没有任何剩余依据。取消唯一直接覆盖任务后属于这一档（`NO_COVERAGE_PATH` + `TASK_CANCELLED`）。 |

`gap = criterion.required && (status === 'partial' || status === 'uncovered')`，`gapCriterionIds` 只列必需条件。
`passed` 与 `failed` 同时存在记 `partial`（`EVIDENCE_CONFLICT`，不宣称达成）。
**`task.status === 'done'` 永远不单独等于 `verified`：本包没有任何从任务状态推导证据的分支。**

### 图与可用性

- 覆盖沿 `TaskLink.supports` 的 supports 边传播（与 M5-A `relevantCriterionIds` 相同）；`exploration` link 只作上下文中介，**不**计入覆盖。
  direct/support link 的 `criterionIds` 是终端贡献；`supportTaskIds` 是沿 supports 能到达某条件、但自身不直接列该条件的任务。
- `taskAvailability` 逐任务给出 `ready / active / waiting / blocked / done / failed / cancelled`；`readyTaskIds` 是依赖已满足的 todo，`activeTaskIds` 是 running/review/needs_you，`blockedTaskIds` / `waitingTaskIds` 分开。
- 可用性只看 `tasks.parentTaskId` 的结构与状态。既有 `evaluateDependency` 的产物版本、asset 可读性、benchmark 等执行期门槛不在纯函数里重算（仍由原调度/执行路径强制）。
- 缺口报告的 `affectedTaskIds` = 缺口条件的 direct / support 相关任务，并沿 parentTaskId 展开全部依赖后代。
- `alternativePaths` 是所有当前 viable 的路径（`paths` 每条含 `taskIds / linkIds / via / state / viable / reason / owner / reviewAt / estimatedCostUsd`）。

### 不确定项

`uncertainties` 是结构化列表（`code, kind: 'schedule' | 'cost', message, criterionId?, taskId?, blocking`）；本轮 `blocking` 均为 false。

- 缺正的成本估算：`WORK_ORDER_COVERAGE_COST_UNKNOWN`（0 / 缺省不当作免费）；实际成本超估算：`WORK_ORDER_COVERAGE_COST_OVER_ESTIMATE`。
- link 未约定 reviewAt：`WORK_ORDER_COVERAGE_REVIEW_TIME_UNKNOWN`；reviewAt 已过：`WORK_ORDER_COVERAGE_REVIEW_OVERDUE`。
- 活跃观测安排未约定 resourceLimit：`WORK_ORDER_COVERAGE_RESOURCE_LIMIT_UNKNOWN`；基线无 deadline：`WORK_ORDER_COVERAGE_DEADLINE_UNKNOWN`。

### 完整性报告（问题不编造为覆盖）

`issues` 可为 `error` 或 `warning`。错误级问题会使该 link 不参与覆盖（宁缺勿假），并让补丁模拟直接 `WORK_ORDER_COVERAGE_INTEGRITY`：
重复 task link / 重复 link id / 同 link 重复 criterion 引用 / 未知 criterion / link 任务缺失或跨项目 / link 基线或订单不一致 / direct-support-exploration 形态非法 / supports 目标缺失或跨项目 / supports 环路；
warning：support 目标未关联当前基线、support 链到不了任何条件。证据重复 id 与证据引用未知条件也是 error。
这不让已由 M5-A `linkTask` 拒绝的重复/未知 link 流入正常数据：正常写入路径仍先拒绝，这里对损坏或手工注入的输入兜底报告。

## 03　补丁与级联（PM-08）

`WorkOrderPatch = { orderId, expectedRevision, reason, actor?, operations: WorkOrderPatchOperation[] }`，操作按数组顺序模拟并回放。

| 操作 | 语义 / 约束 |
|---|---|
| `cancel_task { taskId, reason? }` | 目标不能已是 `done` 或 `cancelled`；目标置 `cancelled`；沿 `parentTaskId` 把**状态为 todo** 的后代置 `cancelled`（`cascadedTaskIds`，`causedByTaskId` 记直接上游）。running/review/needs_you/done 的后代不静默改状态，但会因依赖 cancelled 而被 `blockedTaskIds` 捕获。 |
| `skip_task { taskId, reason? }` | 与 cancel 同一级联/缺口门槛，change.kind 记 `skipped`。 |
| `replace_task { taskId, replacementTaskId, reason? }` | 替代任务须同项目、`todo`、尚未关联、且不是原任务后代。原任务按取消级联；原 link 的 `taskId` 改为替代任务（保留 link 内容与 id），所有 `supports` 中对原任务的引用同批改为替代任务。替代任务无 link 时只取消原任务。 |
| `set_dependency { taskId, parentTaskId: string | null, reason? }` | 只允许未结束任务（todo/running/review/needs_you）；parent 须存在且同项目，不能是自己，沿 parent 链不能回到自己（`WORK_ORDER_PATCH_DEPENDENCY_CYCLE`）。把依赖改到 cancelled/failed 上游会让路径 blocked，从而进入缺口门槛。 |
| `link_task { taskId, criterionIds, reviewAt?, resourceLimit?, purposeNote? }` | 同批补救：给尚未关联、未结束的任务补一条 `purpose: 'direct'` link，criterion 必须当前基线已知且非空；reviewAt 必须可解析。等价于调用受校验的 `linkTask`。 |

### preview / apply 的安全门槛

`previewWorkOrderPatch(store, patch, options?)` 读取当前状态，**只在内存**模拟（不改 DB / revision），返回 `WorkOrderPatchSimulation`：
`allowed`、`blockers`、`rejectionCodes`、`taskChanges`、`linkChanges`、`cascadedTaskIds`、`affectedTaskIds`、`newGapCriterionIds`、`closedGapCriterionIds`、`before`、`after`、`impact`。

blocker 依次包括：

1. `VERSION_CONFLICT`：`patch.expectedRevision !== order.revision`（details: expectedRevision / currentRevision）。preview 不抛错，只置 `allowed=false`。
2. `WORK_ORDER_PATCH_STATE_INVALID`：工单状态不是 `active` / `paused` / `in_review`。
3. `WORK_ORDER_COVERAGE_INTEGRITY`：模拟后仍有 error 级覆盖输入问题。
4. `COVERAGE_GAP`：出现**新的**必需缺口（before 非 gap → after 为 gap）。details 含 `criterionIds` / `newGapCriterionIds` / `affectedTaskIds` / `cascadedTaskIds` / `remedies`（修复提示）与每题 `statement/status/reasons/remediation`。

`applyWorkOrderPatch(store, patch, options?)`：

- 整个过程在一个 `withTransaction` 内；先按当前状态重算 simulation，再取第一个 blocker 抛 `WorkOrderCoverageError`（`VERSION_CONFLICT` / `COVERAGE_GAP` / …）。失败时 SAVEPOINT 回滚，任务、link、revision 都不变，也不留审计事件。
- 操作非法（未知任务 / 非法状态 / 环路 / 已关联 / 未知条件等）直接抛 `WorkOrderCoverageError`（`WORK_ORDER_PATCH_INVALID`、`WORK_ORDER_PATCH_TASK_NOT_FOUND`、`WORK_ORDER_PATCH_TASK_STATE_INVALID`、`WORK_ORDER_PATCH_TASK_ALREADY_LINKED`、`WORK_ORDER_PATCH_DEPENDENCY_CYCLE`、`WORK_ORDER_PATCH_REPLACEMENT_INVALID`）。
- 成功时按操作顺序：任务级联取消用 `store.transitionTask`；`set_dependency` 用带 `WHERE id` 的 tasks 更新；replace 先改其他 link 的 supports，再改原 link 的 task_id；link_task 走 `linkTask`。收尾 `UPDATE work_orders SET revision = revision + 1 ... AND revision = ?` 再次兜底版本（影响 0 行 → `VERSION_CONFLICT` 回滚）。
- 同一事务写一条 `audit_logs`：`action='work_order.coverage_patch_applied'`、`eventType='work_order_coverage_patch'`，metadata 带 operations / taskChanges / linkChanges / cascadedTaskIds / affectedTaskIds / new/closed gap IDs；返回 `{orderId, previousRevision, revision, baselineVersion, simulation, auditLogId}`。
- apply 不修改 baseline（criteria / baselineVersion 不变），不消费或伪造证据，不改权限/预算授权；`costChange` 只是现有 `estimatedCostUsd` 汇总（`complete=false` 表示有任务缺估算，不能当完整成本）。

**缺口口径：** `newGapCriterionIds` 只比较缺口集合（before 是否 gap）；原先已存在的缺口不会被重复阻断（允许在缺口状态下继续补路径），`closedGapCriterionIds` 表示同批修复。`affectedCriterionIds` 记录任何 status 变化（含 verified→covered 等）。
**实际失败** 不走 apply（执行器把任务置 failed）；此时 `getWorkOrderCoverage` 会把该分支路径记 `failed`，若还有另一条可行路径则 `covered`，没有才成缺口；无关任务仍在 `readyTaskIds`。

## 04　测试与验证

`src/utility/__tests__/r4-m5-workorder-coverage.test.ts`（9 项）：

| 测试 | 覆盖 |
|---|---|
| 四档状态：live task = covered；done 无证据 = partial 不是 verified；只有有效 passed 证据才 verified | 覆盖四档、缺口 ID、summary、不确定项、failed 证据计入覆盖但不 verified、旧基线/撤销/过期证据被拒、pending = partial。 |
| 有效观测安排（责任人和未来 reviewAt）可算 covered，但永远不是 verified | 观测安排算 covered；过期后回到 partial。 |
| 取消唯一覆盖任务：隐式取消后代、报缺口并拒绝；无关任务仍 ready；同批 link_task 补救后成功 | AT-02：preview 不改库；cascadedTaskIds；`COVERAGE_GAP` details；同批 link_task 后 apply 成功、revision+1、审计事件；无关 todo 仍 todo。 |
| skip_task 与 cancel_task 共用同一级联模拟与缺口门槛 | skip 级联 + 缺口。 |
| 非关键分支失败：另一分支仍 covered，无关 todo 任务仍 ready；清理失败分支不产生新缺口 | AT-08 / AT-07 确定性部分：失败分支不连坐无关任务。 |
| replace_task 转移直接 link 与 support 引用；替换同批生效后覆盖仍在 | 替换 link + supports 引用转移；apply 后 DB 验证。 |
| set_dependency：解除上游等待使路径可行；指向 cancelled 上游会新增缺口被拒；成环抛错 | 依赖修改模拟、缺口、`WORK_ORDER_PATCH_DEPENDENCY_CYCLE`。 |
| preview 对过期 revision 报 blocker；apply 抛 VERSION_CONFLICT 且不写任务/不改版本；预览后版本变化同样被拒 | 版本冲突 + preview→pause→apply 的竞态窗口；失败无写入。 |
| 纯函数报告重复 TaskLink / 重复 link id / 未知 criterion / 任务缺失 / 跨项目 / 不可达 support | 输入完整性问题报告；坏 link 不计覆盖。 |

**已运行命令与结果**（worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m5-coverage`）：

- `pnpm run typecheck`：通过（node + web，各 0 错误）。
- `pnpm exec vitest run src/utility/__tests__/r4-m5-workorder-coverage.test.ts src/utility/__tests__/r4-m5-workorder-core.test.ts src/shared/__tests__/work-order-contracts.test.ts src/utility/__tests__/db-migration-v32.test.ts` → 4 文件 24 项通过（其中本包 9 项）。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **115 个测试文件通过，1100 项通过，1 项跳过（共 1101 项），0 失败**（358.97s）。

## 05　迁移号

- **新增迁移：无。** 没有新表，不需要从 v33 起的新号；`SCHEMA_VERSION` 仍为 **32**（M5-A 的 `work_order_core_v32`），v33 未占用。
- 只读既有 `work_orders` / `work_order_criteria` / `work_order_task_links` 与 `tasks`；写入只改 `tasks.status/parent_task_id`、`work_order_task_links` 的 `task_id/supports_json/updated_at`、`work_orders.revision/updated_at`，并新增既有的 `audit_logs` 行。没有改表结构、没有新列/索引/触发器。
- 回退：回退本提交即可撤掉纯函数与 store 包装；已产生的任务状态 / link 转移 / revision / 审计行留在原表里按原语义可查，不需要回滚 schema。

## 06　未验证边界与未做事项

- **没有 UI / IPC / preload / renderer**：没有确认卡、覆盖面板、变更对比界面；AT-02 / AT-07 / AT-45 的桌面取证未做。
- **没有验收快照 / 证据存储 / evaluate / close**：`WorkOrderCoverageEvidence` 完全是调用方注入的纯数据；没有表、没有签名/哈希校验、没有真实数据来源、没有自动从 asset 或指标生成证据；本包不验证证据真实性。
- **没有接 Worker / scheduler / generic-agent 提示词**；`getWorkOrderCoverage` 只供宿主调用，没有进入自动派工链。
- **可执行性为结构判定**：只看 `parentTaskId` 与任务状态；不重算 `evaluateDependency` 的产物版本、可读性、benchmark、执行契约门槛；`readyTaskIds` 不是调度放行的替代。无真实 Runtime 运行验证。
- **取消不停止正在运行的外部动作**：`applyWorkOrderPatch` 只改库内状态（级联 todo 后代）；对已提交的外部执行、费用、迟到回执不撤回、不处理（留给后续阻塞/恢复机制）。
- **权限 / 预算 / 授权变化** 不在本包补丁类型内，`costChange` 仅为估算汇总；没有真实经营数据或 72 小时演练。
- **边界语义**：`exploration` link 不计覆盖（它的 criterionIds 也不计）；support 链到不了任何条件只作 warning 报告；重复 link 全部不参与覆盖；`done` 的 done-without-evidence 只到 partial；冲突的 passed+failed 证据取 partial 不取 verified。
- 旧版本运行结果的隔离仅做到 `baselineVersion` 维度（不同基线的证据进 rejectedEvidence）；按 revision / 计划变更的显式采纳与重新验收属于后续验收快照，本包不做。
- 没有改动任何既有规格文档。
