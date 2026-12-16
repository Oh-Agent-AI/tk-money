# TK-Money V1.4 R4｜M5-E 工单复查 / 阻塞 / 调度接线实施记录

**实施基线：** `e9419aa`（`main`，schema v36；全量 131 文件 1232 passed）
**分支 / worktree：** `r4/m5-recheck-wiring` · `.worktrees/r4-m5-recheck-wiring`
**范围：** M5-E。把 `runWorkOrderRecheck` 与 `manager_events` 的消费前门禁接到实际写入路径。
**日期：** 2026-12-17

本包不改 schema、不新增迁移（`SCHEMA_VERSION` 保持 36）、不新增 Manager 事件类型、不改
`manager_events` 的领取 / 租约 / 退避 / needs_manual 语义。没有接真实模型或 UI。

## 01　选择的路径（以及没有选择的）

本轮选择：**状态驱动的确定性计划 → 既有 `work_order_recheck` manager 事件**。

- 写入成功后，在同一事务里调用 `runWorkOrderRecheck(store, { orderId, now })`：
  `collectWorkOrderRecheckState` 读写入后的同一状态 → `planWorkOrderRecheck` 做确定性检查 →
  `createWorkOrderBlocker` 幂等落 blocker → 已有 `manager_events.work_order_recheck` 事件。
- `eventId = work_order_recheck:<orderId>:<hash(mergeKey|checkKeys)>` 与
  `sourceEventId = wo-recheck:<orderId>:<checkKey>` 都是上一包既有的幂等键，未改公式。
- **没有**为状态触发新建事件类型；**没有**把状态触发改道到 `scheduler_checks` / `scheduled_check`。
  M4 的 `scheduled_check`（调度槽位、生命周期 hook）仍按原样由 `runSchedulerTick` 物化、门禁和入队。
  两条路径仍各自独立：状态触发不经过 `scheduler_checks`，调度候选也不会自动调用 `runWorkOrderRecheck`；
  同一工单同一时段可能同时有一个 `work_order_recheck` 和一个 `scheduled_check`，本包没有做跨队列互相对账（见 §07）。
- 消费前门禁复用 scheduler 门禁的**同一批当前状态规则**与同一套费用授权函数 / gate code
  （Manager 启用、项目未归档、工单未关闭、运行时绑定、`getCostAuthorization` + `decideAutomationCost` +
  `automationSpendSummary`）。没有直接调用 `evaluateSchedulerCheckGate`：它的 `requiredScopes`、
  `schedule` 来源、`ruleVersion`、`dependsOnScheduleIds`、`costLimitUsd`、`orderVersion` 是 scheduler
  candidate 的字段，状态触发的 `work_order_recheck` 没有这些快照字段（见 §04 边界）。

因此本轮的真实链路是：

```
实际写入（transitionTask / reviewTask / applyWorkOrderPatch / 证据撤销·换版·基线改版）
  → work-order-recheck-wiring 触发（同事务 / 批处理末尾 flush）
  → runWorkOrderRecheck → work_order_blockers + manager_events(work_order_recheck)
  → createManagerEventDispatcher.admission = admitManagerEventForDispatch
  → 领取/租约/失败退避/needs_manual/人工 retry 沿用既有 manager_events
```

## 02　实际写入挂钩点

新增 `src/utility/db/work-order-recheck-wiring.ts`：

- `triggerWorkOrderRecheckForTask(store, taskId, { now? })`：从唯一 `work_order_task_links` 找到任务所属工单，
  未关联 / 工单无基线 / 工单 closed、cancelled 时不触发；
- `triggerWorkOrderRecheckForOrder(store, orderId, { now? })`：同样跳过无基线、closed、cancelled；
- `withDeferredWorkOrderRechecks(store, fn)`：同一事务中多次写入只登记 orderId，回调成功后统一 flush 一次；
  回调抛错不 flush，交给外层事务回滚。

挂钩（全部在写入已发生、同一事务 / savepoint 内）：

| 写入函数 | 触发条件 | 写入后自动发生的确定性检查 |
|---|---|---|
| `transitionTask`（`task-lifecycle.ts`） | `toStatus === 'failed'` | `task_failed:<taskId>` + 同条件 `gap:<criterionId>`；合并成同 mergeKey 的一条 open blocker 和一个事件 |
| `transitionTask` | `toStatus === 'cancelled'` | 取消造成缺口 → `cancellation_gap`（含 `gap:` 检查）；未造成缺口时不产生事件 |
| `reviewTask`（`decision === 'reject'`） | 退回已写 `status=todo`、`review_feedback` | `delivery_rejected:<taskId>:<updatedAt>` |
| `applyWorkOrderPatch`（`work-order-coverage.ts`） | 补丁成功（revision 已 +1、审计已写） | 按整批补丁后的最终状态做一次 `runWorkOrderRecheck`；仍有 gap → `coverage_gap` / `cancellation_gap` |
| `submitWorkOrderEvidence` | 有旧 active 证据被 supersede（产生 `evidence_version_changed` 待复核） | `evidence_review:<reviewId>` → `evidence_version_changed` blocker |
| `revokeWorkOrderEvidence` | 证据从 active 变 revoked（产生 `evidence_revoked` 待复核） | `evidence_review:<reviewId>` → `evidence_invalidated` blocker |
| `flagAcceptanceReviewForBaselineChange` | 真正插入 `baseline_changed` 待复核行后 | `evidence_review:<reviewId>` → `evidence_version_changed` blocker |

补充：

- `applyWorkOrderPatch` 内部对同一工单可连续 `transitionTask(cancelled)`。它被
  `withTransaction(store, () => withDeferredWorkOrderRechecks(store, () => ...))` 包住：批内 transitionTask 只记 orderId，
  补丁全部操作、revision +1 与审计完成后再 flush，**不会用补丁中间的临时缺口**生成事件。
- `applyPlanPatch`（`coordinator/plan-patch.ts`）也套了同一个 deferral：它同事务取消任务时，在事务末尾按最终状态复查一次。
- 任何成功的 `applyWorkOrderPatch` 都算一次计划变更并触发扫描；但只有当前状态真的有 check（如 gap / task_failed）时
  才会产生 blocker 或事件。同批取消+同批 link 补救后状态已 covered，验证不会出现 transient 事件。
- 未挂：`ingestWorkOrderMetricObservation` 的数据更新（需调用方显式 `runWorkOrderRecheck`，或由调度/ hook 路径触发）、
  `transitionWorkOrder` 的生命周期状态变化（pause / reopen 等）、`sprints.ts` 直接 SQL 取消任务的旁路。
- 触发只做「状态 → 确定性计划」，不调用模型；是否 `requiresModel` 由既有纯函数决定，无检查时不入队。

## 03　同工单同原因合并去重

1. 计划器按 `mergeKey`（同条件为主）把 `task_failed` + `gap` 等检查分成同一组，只生成一个 `eventKey`；
   `createWorkOrderBlocker` 对同 mergeKey open blocker 合并 facts / taskIds / alternatives，
   重复 `sourceEventId` 直接返回原 blocker。
2. `knownEventIds` 是 `manager_events` 中 `work_order_recheck:<orderId>:` 前缀的全部 eventId（含已 processed /
   needs_manual）。同一状态再次触发或显式再跑 `runWorkOrderRecheck`：`alreadyEnqueued=true`，不入队新事件；
   blocker 走 `duplicateSourceEvent`，不新增行。
3. 多次 trigger 同一 orderId 在 batch 内只登记一次；同一 `now` 由写入方法提供，计划时间来自调用方。
4. 新增测试覆盖：失败 → 自动 1 条事件；重复 failed 写入 + 显式 runWorkOrderRecheck → 仍 1 条；
   取消后再取消子任务 → 同 gap checkKey / 同 eventKey，只合并 blocker。

## 04　消费前门禁（预算 / 权限 / 关闭状态）

`src/utility/scheduler/gate.ts` 新增 `evaluateWorkOrderRecheckGate(store, event, nowMs)`，
`src/utility/scheduler/service.ts` 新增 `admitWorkOrderRecheckEvent` 与统一入口 `admitManagerEventForDispatch`。

复核顺序与结果（复用 scheduler 的 gate code 与等待/终态二分类）：

| 条件 | 结果 |
|---|---|
| Manager 设置 `enabled=false` | waiting：不放行，事件保持 pending |
| 项目不存在 / archived | 终态 block：不放行，事件保持 pending |
| 工单不存在 / 不属于项目 | 终态 block：`SCHEDULER_TARGET_MISSING` |
| 工单 state = closed / cancelled | 终态 block：`SCHEDULER_TARGET_CLOSED` |
| 没有 coordinator 运行时绑定 | waiting：`SCHEDULER_RUNTIME_NOT_BOUND` |
| 费用授权未确认 / 已撤销 / 运行时不在 allowedRuntimeIds / 上限不足 / 待对账 | waiting：`SCHEDULER_COST_NOT_AUTHORIZED`（内含 `decision.code` 与原因） |
| 其他 | `allowed:true` |

- 该门禁在 `createManagerEventDispatcher` 的 `admission` 中、`claimManagerEvents` 之前执行；
  `bot/runtime.ts` 的 admission 从 `admitScheduledCheckEvent` 换成 `admitManagerEventForDispatch`：
  `scheduled_check` 仍交回原 `admitScheduledCheckEvent`（未改其语义），`work_order_recheck` 走新门禁，其他类型直接放行。
  既有 `admitScheduledCheckEvent` 入口也把 `work_order_recheck` 转交新门禁（兼容仍在直接调用它的调用方）。
- `admitWorkOrderRecheckEvent` 拒绝时**不改事件行**（status 仍 pending、attemptCount 不变），只写一条
  `work_order.recheck_admission_denied` 审计。waiting 条件恢复（如确认免费授权、打开 Manager）后同一条事件可被领取；
  关闭 / 取消等终态下事件保持 pending，不调用模型。关闭后重开同一条事件可恢复领取（已测）。
- 与 scheduler candidate 门禁的差异：状态触发的 `work_order_recheck` 没有 schedule 来源，所以没有
  `requiredScopes` 白名单 / `ruleVersion` / `dependsOnScheduleIds` / `costLimitUsd` 检查；也不按
  `orderVersion === event.stateVersion` 判 stale（事件是触发器不是调度快照；工单 revision 改变后仍可处理，
  是否还需复查由状态计划与 Manager 当前读取决定）。权限方面覆盖 Manager enabled、运行时绑定、费用授权
  allowedRuntimeIds。

## 05　无有效处理结果与重试幂等

- 自动入队的事件沿用 `manager_events`：`claimManagerEvents` 租约 / 版本、`failManagerEvents` 的 1/5/15 分钟退避、
  用尽转 `needs_manual`、`recoverExpiredManagerEventLeases`、`retryManagerEvent` 人工恢复，全部未改。
- 自动事件失败两次（test `maxAttempts:2`）→ `needs_manual`；人工 retry → pending → 领取 → complete → `processed`。
  期间重复写入 / 再次 `runWorkOrderRecheck` 不会新建事件、不会覆盖 needs_manual，blocker 仍为 1 条。
- 既有 `manager-events.ts` 的语义与其它事件类型（如 `task_failed`）的 admission 结果未改；
  `admitManagerEventForDispatch` 对其他类型直接 `allowed:true`（真实验证见测试）。
- 与 M5-D 相同的边界：`work_order_recheck` 被成功处理（manager turn completed）并不代表模型给出了
  语义上有效的管理动作；本包不新增语义校验。失败 / 未完成由既有 manager turn outcome 决定退避或
  needs_manual。

## 06　测试

新增 `src/utility/__tests__/r4-m5-recheck-wiring.test.ts`（11 项）：

- 任务 failed → 自动 1 条 `work_order_recheck` 事件 + 合并 blocker（payload checkKeys / blockerIds）；
  重复 failed 写入 + 显式复查幂等（事件 1、blocker 1、runCount 累积）。
- `reviewTask` reject → 自动 `delivery_rejected` 事件 + blocker。
- 取消导致覆盖缺口 → 自动 `cancellation_gap`；再取消子任务同 checkKey 只合并。
- `applyWorkOrderPatch`：成功补丁后在最终状态复查 → 仍有 gap 时自动 `coverage_gap`；
  同批取消 + link 补救 → 不产生 transient 缺口事件。
- 证据撤销 → 自动 `evidence_invalidated`；证据出新版本 → 自动 `evidence_version_changed`。
- 消费前门禁：Manager disabled → 无费用授权 → 撤权，均 `allowed:false` 且事件保持 pending / attemptCount=0；
  授权恢复后 allowed。关闭工单 `SCHEDULER_TARGET_CLOSED` 不放行；重新打开后同事件恢复可领取。
- dispatcher admission 在关闭后不领取、不调用 runTurn；既有 `task_failed` 事件仍 allowed。
- 自动事件经既有 manager_events 退避重试 → needs_manual → 人工 retry → complete；重复触发无重复事件/blocker。

同步修正 `r4-m5-workorder-blockers.test.ts` 的 5 个旧断言：此前的 `failTask` / `transitionTask(cancelled)`
现在会在写入时就自动产生 blocker 与事件，所以显式 `runWorkOrderRecheck` 的返回变成幂等重放
（`blockersCreated=0`、`eventsEnqueued=0`、`duplicateSourceEvents`）而不是首次创建。业务断言未减。

## 07　未覆盖 / 未验证边界

- 没有新增迁移：schema 仍为 v36；没有新表 / 新列 / 新事件类型。
- 没有在 scheduler 的 `scheduled_check` 与状态触发 `work_order_recheck` 之间做跨队列表去重 / 对账：
  同一工单同一时段可能同时收到两种事件。调度停用（schedule.enabled=false）只拦 `scheduled_check`，
  不自动停用状态触发的事件；停用状态触发链路的是 Manager.enabled / 费用授权 / 工单关闭。
- `nextCheck` 到期、TaskLink reviewAt 到期、数据更新观察、外部 hook 仍需原有调用方（显式 `runWorkOrderRecheck` 或
  scheduler / hook 路径）；本轮没有接新的定时器，也没有把 `runWorkOrderRecheck` 接进 `runSchedulerTick`。
- 未挂接 `transitionWorkOrder` 的 pause/reopen 等、`ingestWorkOrderMetricObservation`、sprints 直接 SQL 取消。
- 证据换版 / 撤销自动触发依赖有已签收快照产生的 `work_order_acceptance_reviews`（既有 planner 的输入）；
  没有签收快照时不会凭「证据换版」凭空生成 evidence_review 检查（若有覆盖缺口等其它检查仍由 planner 决定）。
- 没有新增对 Manager 输出语义的校验；没有模型调用 / 真实 Runtime / UI / 72h 验证；测试使用内存或临时 SQLite。
- `evaluateWorkOrderRecheckGate` 不判 `stateVersion` 与当前 revision 相等（见 §04 差异），不检查 scheduler
  scope / costLimit / 依赖。`stateVersion` 写入事件时取当时 revision；仅作上下文。
- 未验证真实桌面操作；本轮只有 typecheck、vitest、build。

## 08　验证记录

以下均在 worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m5-recheck-wiring` 运行，
`pnpm_config_verify_deps_before_run=false`，`TEMP`/`TMP` 指向 worktree `.tmp`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web） |
| 定向：`r4-m5-recheck-wiring` + `r4-m5-workorder-blockers` | 22 项通过 |
| 定向：M4 scheduler hooks、M5 coverage/core/acceptance、M6 inbox/ui/actions 共 8 文件 | 73 项通过 |
| 全量 `pnpm test -- --reporter=dot`（最终源） | **132 文件通过（132/132），1243 项通过，1 项跳过（共 1244 项），0 失败**，455.87s |
| `pnpm run build` | 通过：main / preload / renderer 均成功（`out/`） |

## 09　关键 API 索引

- `src/utility/db/work-order-recheck-wiring.ts`：`triggerWorkOrderRecheckForTask` / `triggerWorkOrderRecheckForOrder` /
  `withDeferredWorkOrderRechecks`
- `src/utility/scheduler/gate.ts`：`evaluateWorkOrderRecheckGate`
- `src/utility/scheduler/service.ts`：`admitWorkOrderRecheckEvent` / `admitManagerEventForDispatch`
- 既有：`runWorkOrderRecheck`、`planWorkOrderRecheck`、`createWorkOrderBlocker`、`enqueueManagerEvent`
