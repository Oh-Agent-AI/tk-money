# TK-Money V1.4 R4｜M5-D 阻塞、Manager 复查与关键路径实施记录（PM-09–PM-11）

**实施基线：** `0f19b54`（`main` = schema v33；PM-01–08、PM-12–15 已完成）
**分支 / worktree：** `r4/m5-blockers-recheck` · `.worktrees/r4-m5-blockers`
**范围：** R4 §4 执行中与覆盖检查、§5 阻塞与 CEO 决策、§8 Blocker 字段、§16 AT-07 / AT-08、PM-09–PM-11
**日期：** 2026-12-17

本记录只声明本轮确定性实现与本地自动化验证。没有做 UI，没有把复查入口接到调度器 / 定时器，
也没有做真实模型或真实经营验证；边界见 §08。

## 01　交付范围

| 任务 | 本轮交付 |
|---|---|
| PM-09 阻塞 | `work_order_blockers` / `work_order_blocker_events` 持久化 + `createWorkOrderBlocker` / `updateWorkOrderBlocker` / `closeWorkOrderBlocker`；同 sourceEventId 幂等，同条件 open blocker 合并；关闭验证处理证据并重算受影响条件。 |
| PM-10 Manager 复查 | 纯函数 `planWorkOrderRecheck`；store 入口 `collectWorkOrderRecheckState` / `runWorkOrderRecheck`；沿用 `manager_events` 的租约 / 重试 / needs_manual，新增事件类型 `work_order_recheck`。 |
| PM-11 多上游与关键路径 | 纯函数 `analyzeWorkOrderCriticalPath`：每个条件最长贡献链、共享上游、多可行上游条件；不含日历时长（无时长字段）。 |

新增文件：

- `src/shared/work-order-blockers-contracts.ts`：Blocker、复查计划、关键路径的共享契约（无 node 依赖，node / web 两个 tsconfig 都编译）。
- `src/utility/db/work-order-blockers.ts`：Blocker 的 create / update / close、sourceEventId 幂等账本、关闭验证与重算。
- `src/utility/work-order-recheck.ts`：纯函数 `planWorkOrderRecheck`（不读 DB、不读当前时钟）。
- `src/utility/db/work-order-recheck.ts`：`collectWorkOrderRecheckState`、`runWorkOrderRecheck`（可调用入口）、运行记录。
- `src/utility/work-order-critical-path.ts`：纯函数 `analyzeWorkOrderCriticalPath` / `computeWorkOrderCriticalPath`。
- `src/utility/__tests__/r4-m5-workorder-blockers.test.ts`（11 项）、`src/utility/__tests__/db-migration-v34.test.ts`（2 项）。
- 本文件。

修改：`src/utility/db/schema.ts`（v34 迁移、SCHEMA_VERSION 34、升级前备份）、
`src/shared/manager-contracts.ts` 与 `src/utility/db/manager-events.ts`（事件类型 `work_order_recheck`）、
`src/renderer/src/lib/manager-settings-helpers.ts`（该类型的显示文案，仅一行 label，不是新 UI）、
以及所有 v33 / 最新迁移号的既有断言（测试清单见 §07）。**没有改旧事件路径的行为。**

## 02　数据库迁移 v34

- 迁移号 **v34**，名称 `work_order_blockers_v34`；`SCHEMA_VERSION` 33 → 34。
- `openDatabase` 升级前备份清单新增 `*.before-work-order-blockers-v34.sqlite`。
- 纯新增 3 张表，不改既有表结构；无新增触发器（blocker 允许状态流转，不设 append-only）。

| 表 | 作用与关键列 |
|---|---|
| `work_order_blockers` | id、project_id、order_id、source_event_id（**UNIQUE**）、source_task_id（tasks → SET NULL）、kind、facts_json、reason、criterion_ids_json、task_ids_json、owner、decide_by、next_check、state（open / resolved）、merge_key、alternatives_json、resolution_ref / resolution_kind / resolution_note / resolution_json、resolved_at / resolved_by、created_at / updated_at。CHECK：kind / state / resolution_kind 枚举；`state='resolved'` 必须 `resolution_ref IS NOT NULL`。 |
| `work_order_blocker_events` | source_event_id 主键（幂等账本）、blocker_id（CASCADE）、kind、occurred_at、payload_json、created_at。一个 blocker 可以归并多个来源事件。 |
| `work_order_recheck_runs` | order_id 主键、project_id、last_checked_at、last_plan_hash、last_event_keys_json、run_count、updated_at；`runWorkOrderRecheck` 每次成功运行更新。last_checked_at 用于「数据更新」判断。 |

索引：`idx_work_order_blockers_source_event`（UNIQUE）、`idx_work_order_blockers_order_state`、
`idx_work_order_blockers_next_check`、`idx_work_order_blockers_merge`、`idx_work_order_blocker_events_blocker`、
`idx_work_order_recheck_runs_project`。外键 CASCADE 连 projects / work_orders；
source_task_id 为 `ON DELETE SET NULL`。

- 迁移重跑幂等（`CREATE ... IF NOT EXISTS`）；删除 v34 的 schema_migrations 记录后再次升级仍成功，已有 blocker 保留。
- 失败回滚测试：在 schema_migrations 写 v34 时注入失败，三张新表不残留，版本停在 v33，修复后重开可继续升级。
- **回退说明**：新表 additive；回退本提交后旧代码忽略它们，不要 DROP 表（保留审计）。升级前备份可回退。

## 03　Blocker 模型与字段（PM-09）

`WorkOrderBlocker` 字段：`id, projectId, orderId, sourceEventId, sourceEventIds, sourceTaskId, kind, facts,
reason, criterionIds, taskIds, owner, decideBy, nextCheck, state, mergeKey, alternatives, resolutionRef,
resolutionKind, resolutionNote, resolution, resolvedAt, resolvedBy, createdAt, updatedAt`。
`sourceEventIds` 从 `work_order_blocker_events` 读出（首次来源在前）。

- `kind`：`task_failed | delivery_rejected | cancellation_gap | coverage_gap | evidence_invalidated |
  evidence_version_changed | data_updated | recheck_due | manual`。
- `facts`：结构化 `{ code, message, taskId?, criterionId?, data? }` 列表（已知事实）；`reason` 是待验证原因 / 当前判断，两者分开。
- `alternatives`：`{ id, kind, label, detail, requiresApproval?, estimatedCostUsd?, criterionIds?, taskIds? }`；
  kind 有 retry / use_path / replan / reassign / reverify / request_decision / accept_gap 等。
- `owner` 缺省取工单 `ownerId`；`decideBy` 由调用方给出，未给出保持 `null`（**不编造**：当前 task 没有剩余耗时字段，
  无法按「截止时间 − 剩余关键耗时 − 缓冲」推算最晚决策时间；此时按 R4 §5 用 nextCheck 安排复查）。
- `nextCheck` 必须是可解析时间。

### sourceEventId 幂等与同条件合并

`createWorkOrderBlocker(store, input) → { blocker, inserted, merged, duplicateSourceEvent }`：

1. `sourceEventId` 已在 `work_order_blocker_events` 中 → 返回原 blocker，不新增行、不重复合并（`duplicateSourceEvent: true`）；
   若同 sourceEventId 指向另一张工单 → `WORK_ORDER_BLOCKER_SOURCE_EVENT_CONFLICT`。
2. 同工单、同 `mergeKey` 的 **open** blocker 已存在 → 合并：criterionIds / taskIds / facts / alternatives 去重并集，
   reason 追加，nextCheck 取更早者，decideBy 补空；新 sourceEventId 记入幂等账本，不新增 blocker 行（`merged: true`）。
3. 否则新建 blocker（`inserted: true`）并写 source event 账本。

`mergeKey` 缺省为 `orderId:kind:criterionIds|taskIds|sourceEventId`；`planWorkOrderRecheck` 传入同条件键
`${orderId}:criterion:${criterionIds.sort().join('|')}`（无 criterion 时是 task / review / signal 级）。
因此同条件的不同触发（如 task_failed 与 coverage_gap）会合并到同一条 open blocker，原 kind 保留（触发型检查排在派生缺口前）。

`updateWorkOrderBlocker` 可改 owner / decideBy / nextCheck / reason / facts / criterionIds / taskIds / alternatives，
仅允许 open 状态（已关闭 → `WORK_ORDER_BLOCKER_ALREADY_RESOLVED`），写一条 `work_order.blocker_updated` 审计。
`listWorkOrderBlockers(store, { orderId?, projectId?, state?, sourceTaskId?, dueAt? })`、`listDueWorkOrderBlockers`、
`listWorkOrderBlockerSourceEvents` 提供读取；快捷别名：`createBlocker` / `listBlockers` / `getBlocker` / `resolveWorkOrderBlocker`。

## 04　关闭验证与重算

`closeWorkOrderBlocker(store, { blockerId, resolutionRef, resolutionKind, actor?, at?, note? })`：

1. `resolutionRef` 去空白后为空 → `WORK_ORDER_BLOCKER_RESOLUTION_REQUIRED`（**没有证据关闭直接拒绝**）。
2. 以 `getWorkOrderBlockedConditionState` 重算：`evaluateOrder`（`at`）→ 逐条件结果映射成 `WorkOrderCoverageEvidence`
   （passed / failed / pending / inconclusive，id 用 evidenceId，无证据用合成 id，未伪造 passed）→ `computeWorkOrderCoverage`。
3. 按 `resolutionKind` 验证：
   - `evidence`：`resolutionRef` 必须是同工单、当前基线、`status='active'` 的 `work_order_evidence`，且重算结果里该条件
     `status='passed'`、`evidenceId` 一致，并在 blocker.criterionIds 内；否则 `WORK_ORDER_BLOCKER_RESOLUTION_INVALID`。
   - `task`：`resolutionRef` 必须是同项目任务，状态不是 failed / cancelled，且与阻塞相关
     （在 blocker.taskIds / 是 sourceTaskId / 其 TaskLink criterionIds 与阻塞条件相交）。
   - `coverage`：`resolutionRef` 仍必须非空，以重算后的覆盖修复作为处理证据。
4. 若 blocker.criterionIds 中仍有覆盖 `gap` → `WORK_ORDER_BLOCKER_GAP_REMAINS`（details 带 `remainingGapCriterionIds`
   与逐条件状态），blocker 保持 open，不写 resolved 字段。
5. 成功：同一个事务写 `state='resolved'`、resolution_ref / kind / note / json、resolved_at / by；写
   `work_order.blocker_resolved` 审计；返回 `WorkOrderBlockerCloseReceipt { blocker, evaluation, coverage,
   affectedCriterionIds, affectedTaskIds, remainingGapCriterionIds, closedAt }`。**关闭后重算受影响条件的结果就在 receipt 里**
   （coverage 的 verified / covered / partial / uncovered 与 evaluation 的逐条件 passed / failed / unknown / pending）。

已关闭 blocker 再 close → `ALREADY_RESOLVED`；update 同样拒绝。关闭后条件再次出缺口时，下一次复查会用新的
sourceEventId 建新 blocker（旧 blocker 保留历史，不改写）。

错误码：`WORK_ORDER_BLOCKER_NOT_FOUND`、`_INVALID_INPUT`、`_SOURCE_EVENT_CONFLICT`、`_RESOLUTION_REQUIRED`、
`_RESOLUTION_INVALID`、`_GAP_REMAINS`、`_ALREADY_RESOLVED`；`WorkOrderBlockerError` 带 `code` 与 `details`。

## 05　Manager 确定性复查（PM-10）

### 纯函数 `planWorkOrderRecheck(input)`

输入是同版本状态快照 `WorkOrderRecheckInput`（order 的 id / projectId / ownerId / state / revision / baselineVersion / deadline、
当前 criteria / taskLinks / tasks、有效证据、未解决的 acceptance reviews、已归属观察、open blockers、
knownEventIds、lastRecheckAt、可选宿主 signals、evaluation）。函数不读 DB、不读当前时钟（时间都来自 input.now）。

输出 `WorkOrderRecheckPlan`：

- `checks`：每条 `{ checkKey, kind, mergeKey, eventKey, sourceEventId, criterionIds, taskIds, reason, facts, alternatives,
  owner, decideBy, nextCheck, requiresModel, createsBlocker, alreadyEnqueued }`；
- `expectedChecks`（checkKey 列表）、`events`（按 mergeKey 合并的检查组）、`mergedEventKeys`、`newEventKeys`；
- `affectedCriterionIds`、`affectedTaskIds`、`readyTaskIds`（**未受本次阻塞影响的就绪任务，AT-08**）、`blockedTaskIds`；
- `nextCheckAt`、`requiresModel`、`coverage`（同次 `computeWorkOrderCoverage` 报告）、`evaluation`。

### 触发 → 检查

| 触发 | 生成 check | 说明 |
|---|---|---|
| 任务失败 | `task_failed:<taskId>` | `tasks.status='failed'`；criterionIds 取该任务直接 / support / path 关联的条件；taskIds 含任务与 `parentTaskId` 后代。 |
| 交付退回 | `delivery_rejected:<taskId>:<updatedAt>` | `status='todo'` 且 `reviewFeedback` 非空（既有 `reviewTask` reject 的痕迹）；退回理由进 facts / reason。 |
| 取消级联缺口 | `gap:<criterionId>`，kind `cancellation_gap` | coverage 的 gap 条件，且 `reasons` 含 `TASK_CANCELLED` 或有 cancelled path。 |
| 其他覆盖缺口 | `gap:<criterionId>`，kind `coverage_gap` | coverage 的 `gapCriterionIds`。task_failed 造成的缺口也有一条 gap 检查，与 task_failed 同 mergeKey → 合并。 |
| 证据失效 / 版本变更 / 基线改版 / 人工待复核 | `evidence_review:<reviewId>` | `work_order_acceptance_reviews`（openOnly）: evidence_revoked → `evidence_invalidated`；evidence_version_changed / baseline_changed → `evidence_version_changed`；manual → `manual`。criterionId 由 evidenceId 反查。 |
| 数据更新 | `data_updated:<criterionId|observation>:<obsIds>` | `work_order_metric_observations`：`lastRecheckAt` 之后 created / observed 的观察；首次复查（null）全部视为新。 |
| 约定复查时间到达 | `blocker_due:<blockerId>:<nextCheck>`；`link_review_due:<linkId>:<reviewAt>` | open blocker 的 nextCheck ≤ now；当前基线 TaskLink 的 reviewAt ≤ now。kind `recheck_due`。 |
| 宿主信号 | `signal:<sourceEventId>` | 调用方传入的 `signals`（如外部交付退回 / 数据更新）；不入库，只参与本轮计划。 |

`nextCheck`：默认 `now + 24h`（`DEFAULT_WORK_ORDER_RECHECK_INTERVAL_MS`），并取 deadline 或相关 TaskLink 未来 reviewAt 中更早者。
`alternatives`：可行路径（最多 3 条，带 taskIds / owner / reviewAt / 估算成本）、`replan`（用 coverage remediation）、
`request_decision`（需 CEO 批准，`requiresApproval`）、`accept_gap`（需 CEO 确认）、失败任务的 `retry`（沿用原契约与重试额度）。

### 合并键与事件键

- `mergeKey`：有 criterionIds 时 `${orderId}:criterion:${sorted criterionIds.join('|')}`；否则按 task / review / signal 级。
  同 mergeKey 的检查归为同一组 → 一个 manager 事件、一条（或合并到同一条 open）blocker。
- `eventKey = work_order_recheck:${orderId}:${sha256(mergeKey + '|' + sorted checkKeys).slice(0,12)}`。
  相同状态重复扫描 → 相同 eventKey；新检查出现 → 新 eventKey。
- `knownEventIds` 由 `manager_events` 中 `work_order_recheck:<orderId>:` 前缀的 eventId 给出；
  命中则 `alreadyEnqueued=true`：仍列在 `mergedEventKeys`，但不在 `newEventKeys`。
- `sourceEventId = wo-recheck:${orderId}:${checkKey}`：它让重复运行对 blocker 的写入也保持幂等。

### 可调用入口 `runWorkOrderRecheck(store, { orderId, now?, actor?, enqueue?, signals? })`

一个事务里：`collectWorkOrderRecheckState` → `planWorkOrderRecheck` →
对 `createsBlocker` 的每条 check 调 `createWorkOrderBlocker`（重复 sourceEventId 走幂等，同 mergeKey 走合并）→
对 `newEventKeys` 且 `requiresModel` 的组调用既有 `enqueueManagerEvent(store, projectId, { eventId, type:'work_order_recheck',
ref: orderId, occurredAt: now, stateVersion: order.revision }, payload)` → 写 `work_order_recheck_runs` 与
`work_order.recheck_planned` 审计。返回值带 plan、blockersCreated / blockersMerged、duplicateSourceEvents、
eventsEnqueued / eventsAlreadyPresent、advancedNextChecks、checkedAt、runCount。

- **事件**沿用既有 `manager_events`：同一 eventId 幂等、claim 租约、fail 退避重试、needs_manual、recoverExpired 都没变；
  只是 `ManagerEventType` / `MANAGER_EVENT_TYPES` 增加 `work_order_recheck`（另有 renderer label 一行）。
  payload 含 orderId、baselineVersion、mergeKey、kind、checkKeys、criterionIds、taskIds、reasons、blockerIds。
- **无有效处理**：`work_order_recheck` 事件被 claim 后若处理失败，走既有 `failManagerEvents`（退避重试，用尽 → needs_manual）；
  事件行仍在、blocker 仍 open，下一次 `runWorkOrderRecheck` 因 knownEventIds 命中不会重复入队。
  本包不校验模型语义正确性（沿用既有 manager turn / action ledgers 的校验）。
- **到期推进**：当 `enqueue !== false` 时，本轮到期（nextCheck ≤ now）的 open blocker 在入队后把 nextCheck 推到 `now + 24h`，
  `advancedNextChecks` 记录前后值；到新的 nextCheck 再跑会产生不同的 eventKey（新 checkKey）。
- `enqueue:false` 只计算并落 blocker，不写事件、不推进 nextCheck（供预览 / 测试）。
- 没有新增队列、没有改 workflow / manager runtime / manager-runner 的代码。`task_failed` 等旧事件照旧产生，
  旧 eventId / 旧类型行为未被改写。

### 取消 / 覆盖缺口 → 定位（AT-07 / AT-08 确定性部分）

`cancellation_gap` / `coverage_gap` blocker 带：受影响 `criterionIds`、相关及后代 `taskIds`、`owner`、
`alternatives`（可行路径 / replan / CEO 决策 / accept_gap，带是否需要批准的布尔）、`nextCheck`、结构化 `facts`。
`plan.readyTaskIds` 是 coverage 的 ready 任务里去掉本次 affectedTaskIds 的部分；`plan.coverage.readyTaskIds` 保留全部结构性就绪任务。
非关键分支失败（task_failed）时，只有关联该条件的 check / blocker 产生，别的条件仍是 covered、
无依赖的 todo 任务仍在 readyTaskIds 中（AT-08）；`runWorkOrderRecheck` **不改任何 tasks 的状态**。

## 06　PM-11 多上游与关键路径

`analyzeWorkOrderCriticalPath(input)`（别名 `computeWorkOrderCriticalPath`）是纯函数，调用 `computeWorkOrderCoverage` 取
每个条件的有向 supports 贡献链。返回：

- `byCriterion`: 每条件 `{ criterionId, required, taskIds (最长链，上游→直接任务), length, viablePathCount, viable, estimatedCostUsd, costKnown }`；
  多条同长按 taskIds 字符串排序取第一条（确定）。
- `sharedUpstreamTaskIds`：出现在 2 个及以上必需条件贡献链上的任务（多条件共享上游）。
- `multiUpstreamCriterionIds`：有 >1 条 viable path 的必需条件（多上游路径）。
- `criticalTaskIds`：必需条件关键链并集。
- `durationKnown: false`（**没有任务时长字段，所以不声称日历关键路径**）；成本链上有缺失 / 非正估算时 `costKnown=false`
  （未知不是 0），`estimatedCostUsd` 仅对已知估算求和。
- `note` 明示这是结构关键路径，不是排期结论。

未接入任何调度 / 优先级计算；只提供纯函数与测试。

## 07　测试与验证

新增 / 改动的测试：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/utility/__tests__/r4-m5-workorder-blockers.test.ts` | 11 | sourceEventId 幂等 + 同条件 merge + update；无证据关闭拒绝（RESOLUTION_REQUIRED / RESOLUTION_INVALID / GAP_REMAINS）；提交有效证据后关闭并重算（coverage verified / evaluation passed）；两次重复复查只入队一条 manager_events 且 task_failed + gap 合并为一个事件；取消级联缺口 → cancellation_gap blocker（条件、owner、替代方案、nextCheck、后代任务、无关任务仍 ready）；非关键分支失败 AT-08；nextCheck 到期 → recheck_due → 推进 → 下一周期新 eventKey；taskLink reviewAt 到期；未解决的 evidence review / 交付退回 / 数据更新 / 宿主信号；data_updated blocker 入队与重复幂等；无有效处理走 manager_events retry → needs_manual 不丢事件；PM-11 共享上游 / 多可行路径 / durationKnown=false。 |
| `src/utility/__tests__/db-migration-v34.test.ts` | 2 | v33→v34 升级、备份、列 / 索引 / CHECK / UNIQUE / 外键、可写可读、重跑幂等；迁移失败回滚并可修复。 |
| 既有 schema 断言的 12 个文件 | — | 最新版本 / 迁移清单从 33 改到 34（`db-migration-v23/v29/v30/v31/v32/v33`、`contract-v12-v14`、`manager-task-contract`、`runtime-executor-integration`、`core-02-profile-planner`、`agent-session-store`、`bot-manager-cost` 等）。 |

**验证命令与结果**（worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m5-blockers`）：

- `pnpm run typecheck`（node + web）：通过。
- 定向（14 文件）：`r4-m5-workorder-blockers` 11 项、`db-migration-v34` 2 项、v33/v32/v31/v30/v29/v23 迁移、
  contract-v12-v14、manager-task-contract、runtime-executor-integration、core-02-profile-planner、agent-session-store、
  bot-manager-cost 共 **54 项通过**。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **119 个测试文件通过（119/119），1129 项通过，1 项跳过（共 1130 项），0 项失败**（耗时 374.21s）。
- 改动 receipt 字段（`affectedTaskIds`）后，M5 的 6 个工单测试文件（核心 / 覆盖 / 验收 / 阻塞复查 / v34 / 共享契约）重跑 **49 项通过**。

注：worktree 的 node_modules 是 junction，运行 pnpm 时需 `$env:pnpm_config_verify_deps_before_run='false'`。

## 08　未做、未验证与已知边界

- **没有 UI / IPC / preload / renderer 新页面**：没有阻塞卡、决策卡、收件箱或详情展示；AT-07 的桌面取证未做。
  renderer 只加了一行 `work_order_recheck` 的显示 label（TypeScript 穷举 Record 要求）。
- **没有把 `runWorkOrderRecheck` 接到调度器 / 定时器 / worker 执行路径**：它是可调用入口，
  `applyWorkOrderPatch`、`reviewTask`、`revokeWorkOrderEvidence` 等既有写入成功后不会自动调用；调用方需自行在事件后 /
  定时调用（`now` 可由调用方注入）。没有真实 Runtime / 模型消费 `work_order_recheck` 事件的运行验证。
- **未验证模型语义处理**：事件走既有 manager_events 重试 / needs_manual 机制；「有效处理」在本包只是
  处理流程层（claim / fail / manual）；没有新增对 manager 输出内容的语义校验。
- **decideBy 不自动推算**：当前任务没有剩余耗时时长字段，无法按 §5 公式算最晚决策时间；缺省 null（未知）并以
  nextCheck 安排复查，不编造时间。
- **数据更新检测依赖 last_checked_at 与观察的 createdAt / observedAt**（调用方时钟）；无时区归一；
  首次复查（无 lastRecheckAt）会把已有观察全部视为新数据。宿主信号 `signals` 不持久化（只参与当次计划）。
- **合并只覆盖 open 且同 mergeKey 的 blocker**；criterion 集合不同的阻塞分别建 blocker。合并后保留首次的 kind / sourceEventId。
- **关闭验证的强度有限**：`resolutionKind='coverage'` 只依赖重算无 gap + 非空引用，不验证引用对象；未做签名；
  `task` 只要求状态非 failed/cancelled 且相关，并不要求该任务已 done。无跨项目引用（会校验同项目 / 当前基线）。
- **`evidence` 关闭依赖 evaluateOrder 的现行口径**（scope / source / unit / window 精确匹配等）；evaluation 的
  pending / unknown 映射进覆盖引擎为 pending / inconclusive，不会伪造成 passed。
- **未做**：跨周期真实试点、72 小时演练、真实模型验证、真实数据源；没有基准线的性能验证；
  没有把 critical path 接入排期 / 关键链优先级；durationKnown 恒为 false。
- **未改**：R4 规范文档、既有 manager 事件生成点（workflow.ts metric_updated task_failed task_review_ready ceo_request）、
  manager runner 的 prompt / dispatcher 行为。

## 09　回退入口

回退本提交即可撤掉 blocker / recheck / critical path 文件、共享契约、v34 迁移与两个新测试及 schema 断言更新；
v34 新表 additive，回退后旧代码忽略它们，不要 DROP（保留审计）。回退前可保留 `*.before-work-order-blockers-v34.sqlite`。
新增 manager 事件类型在回退后不会被旧代码产生；若库内还留有未处理的 `work_order_recheck` 事件，旧代码的去重与读取仍保留行，
`MANAGER_EVENT_TYPES` 回退后不再接受新入队，旧类型路径不受影响。
