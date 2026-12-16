# TK-Money V1.4 R4｜ADE-13 持久化调度 + ADE-14 生命周期 Hooks（最小纵向切片）

**实施分支：** `r4/m4-scheduler-hooks` · `.worktrees/r4-m4-scheduler-hooks`　｜　**基线：** `3780877`（schema v35）　｜　**日期：** 2026-12-17
**范围：** R4 §25 定时器、Hooks 与自主跟进；§13 授权与恢复；§17 AT-49 / AT-50 的工程切片。
**结果：** 新增 schema **v36**（`scheduler_hooks_v36`，4 张调度表 + 2 张 hook 表），`SCHEMA_VERSION` 35 → 36。

本切片只验证「持久化规则 → 到期物化 → 合并检查 → 有期限租约 → 消费前门禁 → 既有 manager_events 队列 → 回执」这条链。
**没有** 新增桌面 UI/IPC、独立常驻调度服务或真实外部连接器，也没有 72 小时实战证据（见 §08）。

## 01　交付与文件

| 文件 | 变更 |
|---|---|
| `src/shared/scheduler-contracts.ts` | 新：`ScheduleTrigger` / `ScheduleDefinition` / `ScheduleReceipt` / `SchedulerCheckRecord` / `LifecycleHookInput` 等共享类型与常量 |
| `src/utility/scheduler/preview-next-run.ts` | 新：纯函数 `previewNextRun(schedule, now)`、`previewDueOccurrences`、`occurrenceWindow`、`localDayWindow` |
| `src/utility/db/scheduler.ts` | 新：调度定义持久化、检查去重/合并、槽位、租约、逐笔外部回执 |
| `src/utility/scheduler/gate.ts` | 新：版本 / 授权 / 依赖 / 预算 / 关闭状态门禁 |
| `src/utility/scheduler/service.ts` | 新：物化 → 门禁 → 入队；状态同步；领取前 admission；`runSchedulerTick` |
| `src/utility/db/lifecycle-hooks.ts` | 新：hook 来源、secret、一次性 replay 账本 |
| `src/utility/scheduler/lifecycle-hooks.ts` | 新：canonical JSON、HMAC 签名、结构校验、`ingestLifecycleHook` |
| `src/utility/db/schema.ts` | v36 迁移 + 升级前备份 `*.before-scheduler-hooks-v36.sqlite` + `SCHEMA_VERSION=36` |
| `src/shared/manager-contracts.ts`、`src/utility/db/manager-events.ts` | 新增 `scheduled_check` 事件类型（既有类型不变）；新增 `withdrawPendingManagerEvent` |
| `src/utility/bot/manager-events.ts` | 领取前**可选** `admission(event)`；缺省不传时行为与原来完全一致；结果可选 `admissionDenied` |
| `src/utility/bot/runtime.ts` | 给 Manager 事件分发器传 `admission: admitScheduledCheckEvent(...)` |
| `src/utility/index.ts` | 接进既有 10 分钟检查定时器：`runSchedulerTickForAllProjects(store)` 在 `processManagerEventsForAllProjects()` 之前执行 |
| `src/renderer/src/lib/manager-settings-helpers.ts` | `MANAGER_EVENT_TYPE_LABEL` 加 `scheduled_check: '定时检查'`（仅为满足 `Record<ManagerEventType, string>`） |
| 既有 12 个迁移/版本断言测试 | `SCHEMA_VERSION` 35→36、最新迁移名改为 `scheduler_hooks_v36`、迁移列表补 36 |
| `src/utility/__tests__/r4-m4-scheduler-hooks.test.ts` | 新：21 项 |
| `src/utility/__tests__/db-migration-v36.test.ts` | 新：2 项升级/回滚迁移测试 |

## 02　ADE-13 持久化调度：数据模型

`scheduler_schedules`（`ScheduleDefinition`）保存：`project_id`、可选 `order_id`、`name`、`purpose`（检查目的）、
`trigger_json`（`once` / `daily` / `weekly`）、`timezone`、`rule_version`、`executor`（本切片仅 `manager`）、
`required_scopes_json`（最小授权，只允许 `manager.context.read` / `manager.event.enqueue` 白名单内的 scope）、
`cost_limit_usd`（单次检查最大预占费用，0 表示只允许零费用授权）、`enabled` / `disabled_at`、
`missed_policy`（`coalesce` 默认 / `run_each`）、`next_run_at`（UTC ISO）、`last_scheduled_slot`、
`last_receipt_json`（最近回执）、`depends_on_schedule_ids_json`。

`scheduler_checks` 是**候选检查**（检查去重层）：

- 主键 `check_key = 'schedchk_' + sha256([projectId, orderId, orderVersion, purpose, windowStart, windowEnd])`。
  合并/去重只看 **工单版本 / 检查目的 / 观察窗口**；重复请求只合并 `sources_json`，不产生第二条检查或第二个 Manager 事件。
- `status`: `candidate → queued → consumed`，或 `blocked` / `cancelled`；终态的同一窗口不会重跑。
- `sources_json` 保留全部来源（`schedule` 槽位 + `lifecycle_hook`），`missed_count` 是合并进本检查的槽位数。
- `lease_owner / lease_version / lease_expires_at` 仅保护「candidate → 入队」这一步（默认 60 秒，过期可被重新领取，条件更新带租约版本）。
- `queued_event_id` 固定为 `scheduler_check:<checkKey>`，进入既有 `manager_events` 后，领取 / 续期 / 失败退避 / needs_manual / 过期恢复**全部沿用原路径**。

其它 v36 表：`scheduler_occurrences`（每个计划槽位一行，`unique(schedule_id, slot_key)`，指向检查；用于 missedCount 与逐笔回执）、
`scheduler_external_receipts`（**逐笔**外部回执，`external_action_key UNIQUE`，与 `check_key` 分开）、
`lifecycle_hook_sources`、`lifecycle_hook_deliveries`（`UNIQUE(source_id, replay_id)` 重放账本）。

## 03　previewNextRun：DST 与本地计划槽位

`previewNextRun(schedule, now)` 为纯函数（只读 `timezone` / `trigger`，不碰存储），返回**严格晚于 now** 的下一个 `ScheduleOccurrence`：

```ts
{ at: string, slotKey: string, deferredFromMissingLocalTime: boolean, fromRepeatedLocalTime: boolean } | null
```

- **缺失时段（spring forward）**：如 America/New_York 2026-03-08 02:30 不存在 → 顺延到**首个有效时刻** 03:00（`2026-03-08T07:00:00.000Z`），`slotKey` 仍是 `2026-03-08T02:30`，`deferredFromMissingLocalTime=true`。
- **重复时段（fall back）**：如 2026-11-01 01:30 出现两次（05:30Z / 06:30Z）→ 只取较早的 05:30Z，`fromRepeatedLocalTime=true`；下一个槽位直接是 11-02 的 01:30，**同一本地计划槽位绝不执行第二次**。
- 一次性 `once.localDateTime` 同样处理；到期后返回 null。`weekly` 的 `weekdays` 为 0（周日）–6。
- `occurrenceWindow(schedule, occurrence)` 用 `localDayWindow(date, timezone)` 给出该槽位的本地日 `[00:00, 次日 00:00)`，DST 日可以是 23 小时。
- 物化使用 `previewDueOccurrences(schedule, nextRunAt-1, now)` 从已持久化的 `next_run_at` 往后枚举，最多 2000 个槽位；达到上限先推进 `nextRunAt` 到已处理槽位之后，下一 tick 继续，不丢。

## 04　消费语义：合并、租约、门禁、停用

`runSchedulerTick(store, now)`：`syncSchedulerCheckStatuses → materializeDueScheduleChecks → dispatchSchedulerChecks → sync`。

### 离线错过

- 默认 `missedPolicy='coalesce'`：多个到期槽位生成**一条**检查，`missedCount=槽位数`，`sources` 每个槽位一条（`slotKey` / `at` / `ruleVersion`），`windowStart` 覆盖首个槽位本地日、`windowEnd` 覆盖最后槽位本地日；`scheduler_occurrences` 每槽位一行。
- `missedPolicy='run_each'`：每个槽位各一条检查；单次只能被消费一次。
- 同一 `now` 重复物化无副作用（`next_run_at` 已推进、槽位唯一、检查键唯一）。
- 物化在一个 savepoint 内完成（检查、来源、槽位、推进 `nextRunAt`、审计一起提交/回滚）。

### 门禁（消费前按当前状态重查，不信创建时快照）

`evaluateSchedulerCheckGate(store, check, nowMs)` 依次：

1. **授权**：`requiredScopes` 非空且在宿主白名单内，并且仍是当前调度的 `requiredScopes` 子集；
2. **规则版本**：来源快照的 `ruleVersion` 必须等于当前 `schedule.ruleVersion`；
3. **Manager 启用**：`getManagerSettings(enabled)`；未启用 → **waiting**（候选保留，下次再试），不调用任何模型；
4. **项目/关闭状态**：项目已归档、工单 `closed`/`cancelled` → 终态 blocked；
5. **工单版本**：`check.orderVersion` 必须等于当前 `workOrder.revision`，否则 `SCHEDULER_TARGET_VERSION_STALE`（终态）；
6. **依赖**：`dependsOnScheduleIds` 的每个前置调度存在、启用且 `lastReceipt.status === 'consumed'`，否则 waiting；
7. **预算**：复用 `getCostAuthorization` + `decideAutomationCost` + `automationSpendSummary`（同一套 Manager 费用门禁）。未确认/已撤销/额度不足 → `SCHEDULER_COST_NOT_AUTHORIZED` waiting；`reserveUsd > costLimitUsd` → `SCHEDULER_BUDGET_LIMIT_EXCEEDED` waiting。

结果三态：`allowed`、`waiting`（候选保留，释放租约）、终态阻塞（`status='blocked'`）。

### 领取、幂等与撤回

- `dispatchSchedulerChecks` 先 `claimSchedulerChecks`（有期限租约），门禁通过后调用既有 `enqueueManagerEvent`：`eventId=scheduler_check:<checkKey>` → 重复派发幂等，不会多出 event。提交时用 `lease_version` 条件更新（旧租约提交失败记 `staleLease`）。
- 此后 Manager 事件领取走原 `claimManagerEvents`：领取版本 +1、租约过期恢复为 pending（退避）、旧租约 `completeManagerEvents` → `stale`；检查的 `queued → consumed` 由 `syncSchedulerCheckStatuses` 从 `manager_events.status='processed'` 推导。`needs_manual` → 检查 blocked，进入既有收件箱路径。
- `admitScheduledCheckEvent` 挂在 `createManagerEventDispatcher` 的**可选** `admission` 上，在真正 `claimManagerEvents` 之前再查一遍门禁。waiting → 不领取、事件保持 pending；终态阻塞 → 检查 blocked，并 `withdrawPendingManagerEvent` 把未领取的 pending 事件作废（`last_error` 记原因，写审计，不伪装成成功回合）。
- **停用**：`enabled=0` 的调度不再 `listDueSchedules`，不再物化；已候选的被门禁阻塞（`SCHEDULER_SCHEDULE_DISABLED`）；已入队但未领取的在 admission 被撤回。**Manager 未启用**：候选保持 `candidate` 待办，`manager_events` 不产生，不自动发起付费调用；启用后同一候选再走门禁。

### 检查去重键 vs 外部操作幂等键

- 检查去重键 = `check_key`（检查层）。外部操作幂等键 = `scheduler_external_receipts.external_action_key`（逐笔、`UNIQUE`、拒绝等于 checkKey）。
- 合并检查不会合并外部回执：**逐笔外部回执分开**保存在各自槽位（`occurrence_id`）上，`listSchedulerExternalReceipts` 逐笔可查。

## 05　ADE-14 生命周期 Hooks

- 来源 `lifecycle_hook_sources`：`project_id`、secret、启用状态；`createLifecycleHookSource` 生成 32 字节随机 secret。
- 输入 `LifecycleHookInput`：`sourceId / projectId / hookKind / replayId / occurredAt / orderId / orderVersion / purpose / observationWindow{start,end} / facts / signature`。
- `ingestLifecycleHook(store, raw, {now})` 顺序：形状校验 → 来源存在 → 来源属同一项目 → 来源启用 → **HMAC-SHA256** 验签（canonical JSON，facts 键顺序无关，`timingSafeEqual`）→ `replayId` 是否已用 → 目标工单存在且属同项目 → 写候选检查 → 写 `lifecycle_hook_deliveries` 账本。
- `hookKind` 包含 `verification`、`work_order_recheck`、`metric_observed`、`dependency_completed`、`approval_decided`、`task_failed`。
- 通过校验后**只** `requestSchedulerCheck` 生成带 `lifecycle_hook` source 的 `candidate`：不直接改任务、工单、预算，不调用模型。消费前仍要过 §04 门禁（版本等），stale 的 hook 候选会在 dispatch 被 blocked。
- 失败码：`HOOK_INPUT_INVALID`、`HOOK_SOURCE_UNKNOWN`、`HOOK_SOURCE_DISABLED`、`HOOK_PROJECT_MISMATCH`、`HOOK_SIGNATURE_INVALID`、`HOOK_REPLAYED`、`HOOK_TARGET_MISMATCH`。已知来源的拒绝也写一笔 `rejected` delivery 并消耗该 replayId；未知来源只写审计。
- **合并**：同一（orderVersion / purpose / window）下 schedule 来源与 `verification` / `work_order_recheck` hook 来源合并进同一 `check_key`，`sources` 保留全部来源，只入队一个 `scheduled_check` 事件。

## 06　迁移 v36 与回退

- `SCHEMA_VERSION` 35 → 36；`MIGRATIONS` 末尾 `scheduler_hooks_v36`，纯新增 6 张表 + 索引，不改既有表。
- `openDatabase` 备份项 `{ exists: hasSchema, version: 36, suffix: 'scheduler-hooks-v36' }` → `*.before-scheduler-hooks-v36.sqlite`。
- 升级 / 重跑幂等 / 注入 v36 失败整体回滚 / 修复后继续升级，见 `db-migration-v36.test.ts`；验证旧 `manager_events` 行、项目、任务保留。
- 回退：v36 是 additive；回退代码即可，已有行与审计保留，不要 DROP 新表。新增的 `scheduled_check` 事件类型，旧代码的 `MANAGER_EVENT_TYPES` 不认它——回退前如有 pending 的 scheduled_check，应先停用调度并处理；这是回退注意事项，不是迁移前兼容承诺。

## 07　实际验证记录

所有命令在 `.worktrees/r4-m4-scheduler-hooks` 下运行，`TEMP`/`TMP` 指向该 worktree 的 `.tmp`，`pnpm_config_verify_deps_before_run=false`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web，0 error） |
| `pnpm test src/utility/__tests__/r4-m4-scheduler-hooks.test.ts -- --reporter=dot` | **1 文件 21 项通过** |
| `pnpm test`（12 个迁移相关文件）| **12 文件 30 项通过** |
| `pnpm test`（core-02 / agent-session-store / bot-manager-cost / runtime-executor-integration） | **4 文件 20 项通过** |
| `pnpm test -- --reporter=dot`（全量） | **131 文件通过，1232 项通过，1 项跳过，0 失败**，313.88s |
| `pnpm run build` | 通过：main / preload / renderer 均成功（esbuild/Vite 输出 `out/`） |

新增测试文件覆盖：

- DST 缺失 / 重复；本地日窗口 23 小时；`previewDueOccurrences` 重复时段只一次；
- 调度定义持久化、规则版本递增、无效时区 / 越权 scope / 缺工单拒绝；
- 离线错过 5 个每日槽位合并为 1 条检查 `missedCount=5`、来源 5、槽位 5、下一 UTC 时刻；重复物化幂等；`run_each` 分槽位；逐笔外部回执分开与幂等键唯一；
- 候选→manager_event 固定 eventId 幂等入队；manager_events 领取租约不重复；租约过期恢复 → 旧回执 stale → 重领完成 → consumed + 最近回执；检查租约过期重领；
- 停用后无 manager_event、再 tick 不再物化；Manager 未启用保留 candidate 且无 manager_event，启用后放行；已入队未领取的调度事件在 admission 被撤回；dispatcher admission 不调用 runTurn；
- 工单 pause 后版本 stale / cancel 后 TARGET_CLOSED；费用授权未确认→确认免费后放行；依赖调度未 consumed→消费后放行；付费授权 costLimit 不足→blocked，改规则→ruleVersion stale，新 purpose + 足够预算→放行；
- hook 未知来源/项目不符/伪造签名/篡改 facts/停用来源/重放全部拒绝；有效 hook 只是 candidate；stale 版本候选在消费门禁 blocked；schedule + verification + work_order_recheck 同窗口合并 sources=3 只入队一次；不同 purpose 不串；canonical facts 顺序无关。

## 08　未验证边界（不得标为通过）

- **未接 UI / IPC**：没有创建、编辑、启停调度与 hook 来源的界面或 RPC；`MANAGER_EVENT_TYPE_LABEL` 只补了类型，未做页面展示与操作。
- **没有独立常驻调度器 / 真实 72h 证据**：只把 `runSchedulerTickForAllProjects` 接到既有 10 分钟检查定时器（启动约 30 秒后首次）。桌面进程退出、休眠、断网期间无准时保证，没有跨多日实际时钟、重启、唤醒演练，也没有 72 小时自动化证据。
- **未接真实外部连接器 / 真实外部回执**：hook 的签名与重放用确定性测试；没有真实 webhook / 消息源接入，没有真实供应商扣费回执，`scheduler_external_receipts` 仅由 store API 写入验证。
- **未接既有 `runWorkOrderRecheck` 直接入队路径**：`verification` / `work_order_recheck` 的合并发生在 scheduler candidate 层；旧 `runWorkOrderRecheck` 仍直接 `enqueueManagerEvent` 旧 `work_order_recheck` 事件，本轮没有把它改道到 `scheduler_checks`，也没有把两条队列互相对账。
- **未做真实模型调用**：所有 Manager 事件都停在 pending 或模拟 claim/complete；门禁的免费/付费授权用测试配置，未做真实计费、预算预占扣费或外部发布/付款。
- **依赖**只支持调度级的 `dependsOnScheduleIds`（前置调度最近回执 consumed）与工单版本/关闭状态；不是任意任务/动作依赖图。
- **`costLimitUsd`** 语义是「单次检查可接受的最大预占（`reserveUsd`）」；没有单独的跨回合费用累计账本，累计由既有 `automationSpendSummary` 提供。0 表示仅允许零费用授权，不表示无限。
- **事件撤回** 把 pending `scheduled_check` 的 manager_events 置为 `processed` 并写 `last_error` 与审计（不是成功回合、不写 attempt 成功回执）；旧代码回退前应清理 pending。
- **无真实 electron 桌面操作记录**；本轮只有类型检查、单元/集成测试与构建。

## 09　关键 API 索引

- `previewNextRun(schedule, now)`：`src/utility/scheduler/preview-next-run.ts`
- 调度定义：`createSchedule` / `getSchedule` / `listSchedules` / `updateSchedule` / `setScheduleEnabled`（`src/utility/db/scheduler.ts`）
- 检查：`schedulerCheckKey` / `requestSchedulerCheck` / `claimSchedulerChecks` / `commitSchedulerCheckQueued` / `commitSchedulerCheckBlocked` / `releaseSchedulerCheckLease` / `recordSchedulerExternalReceipt`
- 流程：`materializeDueScheduleChecks` / `dispatchSchedulerChecks` / `syncSchedulerCheckStatuses` / `runSchedulerTick` / `runSchedulerTickForAllProjects` / `admitScheduledCheckEvent`
- Hooks：`createLifecycleHookSource` / `signLifecycleHook` / `validateLifecycleHookShape` / `ingestLifecycleHook`
