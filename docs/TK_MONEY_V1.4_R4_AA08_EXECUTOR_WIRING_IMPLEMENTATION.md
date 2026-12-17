# TK-Money V1.4 R4｜AA-08-X 执行入口接线（最小纵向切片）实施记录

**实施基线：** `048380b`（分支 `r4/aa08-executor-wiring`，schema v36）　｜　**范围：** 把 AA-08 已有的 Worker scope、资源租约、已验收产物共享接到真实执行入口与验收路径，不新增表、不做迁移。　｜　**日期：** 2026-12-17

本轮把已经存在的 `collab_worker_scopes` / `collab_resource_leases` / `collab_artifact_shares` 接进 `runTaskExecutor` 与 `task-lifecycle` 的验收路径，交付**可确定重放的最小纵向切片**。没有启动真实 CLI 或真实并行子进程，没有真实计时 / 72h 长跑，也**没有据此签收 AT-40 或 AT-46**。

## 01　交付范围

| 要求 | 本轮实现 | 自动化证据 |
|---|---|---|
| 真实执行入口领取独立 Worker scope → 执行 → 完成/失败释放 | `runTaskExecutor` 在进入 running 前为每个**已关联 active 工单的 generic_agent run** 创建一条 `collab_worker_scopes`（`run_id`=本次 run），`workspace_dir` 就是该 run 自己的 `dataDir/runs/<runId>`；run 成功收口 `completed`，失败/取消/租约冲突收口 `cancelled`；`closeWorkerScope` 同时释放该 scope 的 held 租约。 | `r4-aa08-executor-wiring.test.ts`「两个并发 runner 各自 active 的 scope 互不共享目录/输入版本/预算，同名交付互不覆盖」「失败会关闭 scope 并释放租约，随后同账号任务可以领取」 |
| 独立目录 / 输入版本 / 预算 | 两个并发 runner 的 `scope.workspaceDir`、`inputHash`、`inputVersion` 各不相同且目录不重叠；scope 的 `workspaceDir` 就是 workspace-agent staging / 交付文件实际写入的目录。`createWorkerScope` 冻结 `task.inputRefs` 与 `execution.inputArtifactIds` 快照；预算来自执行契约（见 §03）。 | 同测试：两 scope 同时 `active`，目录不重叠，同名交付哈希不同且内容各自保留；预算值随契约不同；`scope.usage` 记下实际用量。 |
| 冲突资源租约（至少一种） | 有 `accountTrackId` 的任务在执行期间持有 `resource_kind='account'` 租约。同一账号同刻只有一个 holder；冲突任务 `needs_you` + `blockedReason` 写明 holder/fence/到期，run 记 failed，**不调用模型**；结束后释放。 | 「同一 account 租约只有一个 holder；冲突任务 needs_you 且不调用模型，释放后重试成功」 |
| 过期接管 / 旧 holder 不能继续提交 | 领取时惰性清理过期 held 并 `fence+1`；每轮模型调用与每个工作区动作前续租，登记产物前再次核对 token/status/到期。过期被接管后旧 Worker 抛 `WORKER_LEASE_LOST`，run 失败、不登记产物。 | 「租约过期可被接管（fence +1），旧 Worker 被拒绝登记产物」 |
| 不绕过 task authorization / guardrail | 没有修改 `workspace-task-authorization`、`validateTaskBeforeExecution`、guardrail 或执行契约校验；scope 领取发生在原前置检查之后、仍走原 generic_agent 授权/工具/guardrail 路径。跨项目 account 在原预执行校验就被 `ACCOUNT_OUT_OF_SCOPE` 拒绝。 | 「跨项目 account 被原有预执行校验拒绝（不绕过授权），不调用模型、不建 scope」「接线层领取跨项目 account 租约时返回 WORKER_CROSS_PROJECT_REFERENCE 并清理 scope」 |
| 已验收产物登记后写共享 | `reviewTask(... approve)` 与 `transitionTask(... -> done)` 后，把当前已验收产物共享给同项目、同工单、同基线中**显式引用该产物（或同系列旧版本）**的下游任务，写 `collab_artifact_shares`。 | 「验收通过后写 collab_artifact_shares；下游读取有效，新版本 stale，撤销后读取失败」 |
| 新版本 / 撤销 | 新版本验收后旧 share 判定为 `stale/NEWER_VERSION`，旧读取 `currentStatus=stale`，旧 share 读取返回 `SHARE_STALE`；新版本自动共享给同一目标。撤销后 `SHARE_REVOKED`，历史读取 `currentStatus=revoked`。 | 同测试；未验收 / 未被引用不广播见「未验收输出不写共享记录；未显式引用该产物的同工单任务也不会被广播」 |

**不在本轮：** 真实 CLI / 真实并行计时 / 72h 演练；UI / IPC / preload；自动重试或等待队列；给工具调用逐次抢 lease 的通用资源锁；file_write / browser_page / publish_target 的自动租约；共享产物读取自动接入 `loadArtifactInputs`。详见 §06。

## 02　迁移

**没有迁移，schema 仍是 v36。** 复用 AA-08 原有 5 张 collab 表与 API：`createWorkerScope` / `claimWorkerResourceLease` / `renewWorkerResourceLease` / `closeWorkerScope` / `chargeWorkerScopeBudget` / `shareWorkerArtifact` / `readWorkerSharedArtifact` / `revokeWorkerArtifactShare`。没有 DDL、没有任何 `SCHEMA_VERSION` 或迁移断言改动。回退本提交不需要数据库回退；已写入的 scope / lease / share / read 行保留。

## 03　接线实现

### 3.1 新模块 `src/utility/db/worker-collaboration-wiring.ts`

| 导出 | 作用 |
|---|---|
| `beginExecutorWorkerCollaboration` | 资格校验 → `createWorkerScope`（workspaceDir = runWorkDir、runId、预算、冻结输入）→ 可选领取 `account` 租约。冲突时关闭刚建的 scope、写 blocked activity，返回 `{kind:'blocked', reason, holder, scope}`；跨项目等硬错误先清理 scope 再抛回原错误。 |
| `renewExecutorWorkerCollaborationLease` / `assertExecutorWorkerCollaborationLeaseHeld` | 分别用于“每步前续租”与“提交前核对”；失败抛 `ExecutorWorkerLeaseLostError`（`code='WORKER_LEASE_LOST'`，消息含 `WORKER_LEASE_LOST`）。 |
| `assertExecutorWorkerCollaborationInputVersion` | 调 `checkWorkerScopeInputVersion`；`current=false` 抛含 `WORKER_INPUT_VERSION_CHANGED` 的错误。 |
| `syncExecutorWorkerCollaborationUsage` | 按检查点快照的**累计用量差值**调 `chargeWorkerScopeBudget`，只写本 scope 的 `usage_json`；预算记账被拒只记 `worker_collab.budget_denied` activity，不改变原 workspace 限额/结果。costUsd 始终不假扣（保持 0，费用语境仍是未知）。 |
| `finishExecutorWorkerCollaboration` | 调 `closeWorkerScope(completed|cancelled)`：收口 scope 并释放该 scope 的 held 租约；写 `worker_collab.scope_closed` activity。 |
| `shareAcceptedTaskArtifactsWithDownstream` | 验收通过后的共享接线；复用 `acceptedArtifactRejectionReason` 与 `shareWorkerArtifact`，逐项 catch 并写 `worker_collab.artifact_shared` / `worker_collab.artifact_share_blocked` activity，不让共享失败回滚已经成立的验收。 |

新增 activity action（均为既有 `recordActivity`，不是新表）：`worker_collab.scope_created` / `scope_closed` / `lease_acquired` / `lease_blocked` / `budget_denied` / `artifact_shared` / `artifact_share_blocked`。metadata 记录 scopeId、runId、holder、fence、expiresAt、inputVersion、budget、shareId、artifactVersionNo / sha256 等。

### 3.2 scope 领取与关闭（`runTaskExecutor`）

- **资格：** `task.execution.executorId === 'generic_agent'`、通过 `work_order_task_links` 关联到 `state='active'` 的工单、工单/任务同项目、`link.baselineVersion === order.baselineVersion`。不满足则 `skipped` 并在 run.log 写原因（`task_not_linked_to_work_order` / `work_order_not_active` / `work_order_baseline_changed` / `not_generic_agent`），完全沿用旧行为——未关联任务不会伪造工单归属。
- **时机：** 在原 `validateTaskBeforeExecution`、依赖门、runtime gap、resume 闸门与 AgentRun 创建之后，`transitionTask(running)` 之前。领取失败（`blocked`）时：run 记 `failed`（errorMessage/summary = 含 holder 的可解释原因），任务 `transitionTask(needs_you, reason=...)` 写 `blockedReason`，不调用模型，然后返回 `{task, run}`。不会把冲突伪装成成功；也不增加重试次数。
- **目录：** `workspaceDir = runWorkDir = dataDir/runs/<runId>`，`createWorkerScope` 在本轮之前没有 scope 占用它（`workerWorkspacePathsOverlap` 再兜底）；workspace-agent 的 `staged/` 与最终交付文件都写在这里。两个并发 run 的目录不同且互不嵌套，同名 `delivery.md` 各自保留。
- **输入版本：** `createWorkerScope` 冻结 `task.inputRefs` + `execution.inputArtifactIds` 的版本/哈希，`inputVersion = in_<hash>`。每步前与提交前用 `checkWorkerScopeInputVersion` 重算，漂移即 `WORKER_INPUT_VERSION_CHANGED` 中断（不登记产物）。
- **预算：** `maxModelCalls = maxToolTurns`（每轮 1 次模型调用）、`maxToolActions = maxActionsPerRun`、`maxWallClockMs = GENERIC_AGENT_TIMEOUT_MS`（180000）、`maxCostUsd = null`（费用未知）。`usage` 由检查点快照（`onUsage`）按差值同步：`modelCalls` / `toolActions` / `wallClockMs`，独立记在各 scope 的 `usage_json`。
- **收口：** 原 try/catch/finally 的 finally 中调用 `finishExecutorWorkerCollaboration`：`result.run.status === 'succeeded'` 时 `completed`，其余（失败、取消、guardless 异常）`cancelled`。`closeWorkerScope` 会把该 scope 的 held 租约置 `released` 并写 `closed_at`。失败后同账号任务可重新领取。
- **续跑兼容：** 已有 AA-05 resume 闸门/检查点逻辑未改；新一轮 attempt 仍有自己的 runId 与 runWorkDir，因此有自己的 scope。租约冲突发生在 resume 闸门 claim 之后时会 `finishRunCheckpoint(..., 'waiting')` 归还 checkpoint 租约。

### 3.3 租约守卫如何进入 generic/workspace 执行循环

`executeGenericAgentTask` 新增可选 `collaborationGuard: { beforeStep, beforeCommit, onUsage? }`，由 `runTaskExecutor` 在已领取 scope 时传入：

- `runWorkspaceAgent.beforeTurn` 包装原有 checkpoint 检查 + `beforeStep`（续租 + 输入版本检查）；新增 `beforeAction` 在每个工作区动作（包括读取/写入）执行前调用同一个 `beforeStep`，过期被接管后旧 Worker 不能继续写草稿。
- 推理模式在调用 `cliRunner` 前调用 `beforeStep`。
- 两条路径都在 `withTransaction(登记 assets / 更新 run / transition review)` 之前调用 `beforeCommit`（token/status/expiry + inputVersion 再核对）。这里抛错会走原 catch 把 run 记 failed、任务 failed，不留下资产。
- 每次 `recordWorkerCheckpoint(snapshot)` 成功后调用 `onUsage(snapshot.usage)` 同步 scope 预算账本；同步异常只写日志，不影响原检查点语义。
- 没有给授权 / guardrail 开后门：`authorizeWorkspaceTask`、`workspaceTaskAuthorizationDenial`、tools 白名单、`guardrails.check`、`validateTaskBeforeExecution` 的调用与顺序均未改。

### 3.4 验收 → 产物共享（`task-lifecycle.ts`）

`reviewTask(decision='approve')` 把任务置 done 之后、以及 `transitionTask(toStatus='done')` 之后调用 `shareAcceptedTaskArtifactsWithDownstream(store, taskId, { now })`。

- 只对 `status==='done'` 的来源任务、当前可 `acceptedArtifactRejectionReason(...) === null` 的产物尝试共享；来源 scope 取该产物同一 `runId` 的未取消 scope（本轮 run 的 scope 已在成功收口为 `completed`）。
- 下游必须：同项目、同一工单的 task link、相同 baselineVersion、不是来源任务；并且**显式引用**该产物（`execution.inputArtifactIds` 包含该 artifactId），或是来源任务的子任务且无显式输入（默认读父 target）。下游引用同系列旧版本（同 task、同 outputLabel）时，新版本验收后也会共享。没有显式引用的同工单任务保持没有 share，不向全工单广播。
- 实际写入走 `shareWorkerArtifact`：已验收、归属、同项目/同工单/同基线、目标非源任务等校验全部复用；重复调用由已有 active unique 约束去重。共享状态、过期（`NEWER_VERSION` / 内容哈希变化 / 不再已验收）、撤销（`revokeWorkerArtifactShare`）继续由原 `evaluateWorkerArtifactShareState` / `readWorkerSharedArtifact` 判定。
- 下游读取仍由既有 `readWorkerSharedArtifact` API 做（测试在 fake runner 内用本轮 active scope 调用并校验 `observed_sha256`）；**没有**把共享读取自动接进 `loadArtifactInputs`。

## 04　新增测试（`src/utility/__tests__/r4-aa08-executor-wiring.test.ts`）

全部使用 fake `cliRunner`（不依赖真实 CLI / 模型）；数据库 `:memory:`，临时 dataDir 每测试隔离。共 **10 项**：

| 测试 | 覆盖 |
|---|---|
| 两个并发 runner 各自 active 的 scope 互不共享目录/输入版本/预算，同名交付互不覆盖 | 并发两 scope active、runId 绑定、workspaceDir 不重叠、inputHash/inputVersion 不同、budget 来自不同契约、usage 记账、各自 `delivery` 内容/哈希保留 |
| 未关联工单的任务保持旧路径：不创建 Worker scope，仍正常执行 | 不伪造工单归属 |
| 同一 account 租约只有一个 holder；冲突任务 needs_you 且不调用模型，释放后重试成功 | account 互斥、blockedReason 含 `WORKER_LEASE_BUSY`/holder scope、无模型调用/无产物、blocked activity、释放后重试成功、scope 状态 |
| 租约过期可被接管（fence +1），旧 Worker 被拒绝登记产物 | 注入时钟 + `leaseTtlMs`：A 领取 fence 1 → 过期 → B 接管 fence 2 → A 提交前 `WORKER_LEASE_LOST`、无产物、scope cancelled |
| 失败会关闭 scope 并释放租约，随后同账号任务可以领取 | 失败 run/任务 failed、scope cancelled + closedAt、lease released、后续任务成功 |
| 跨项目 account 被原有预执行校验拒绝（不绕过授权），不调用模型、不建 scope | 原 guard `ACCOUNT_OUT_OF_SCOPE` 仍在前；无 scope/lease |
| 接线层领取跨项目 account 租约时返回 WORKER_CROSS_PROJECT_REFERENCE 并清理 scope | 直接调用 `beginExecutorWorkerCollaboration`：跨项目 account 拒绝且已建 scope 收口 cancelled、无 lease |
| 执行中冻结的输入版本漂移时拒绝提交产物 | 输入漂移 → `WORKER_INPUT_VERSION_CHANGED`、无产物、scope cancelled |
| 验收通过后写 collab_artifact_shares；下游读取有效，新版本 stale，撤销后读取失败 | 自动 share、source scope、fake runner 内下游 `readWorkerSharedArtifact` valid + observed hash、重跑出 v2 再验收 → 旧 share stale/NEWER_VERSION、旧读取 stale、新 share active、读 v2 成功、撤销后 `SHARE_REVOKED`/revoked |
| 未验收输出不写共享记录；未显式引用该产物的同工单任务也不会被广播 | review 前无 share；approve 后无引用也不产生 share |

## 05　验证记录

工作目录 `C:/Users/gold3/Code/tk-money/.worktrees/r4-aa08-executor-wiring`（`node_modules` 是主工作区 junction，运行前设 `pnpm_config_verify_deps_before_run=false`；node v22.19.0，`node:sqlite` 的 ExperimentalWarning 是既有环境提示）。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（`typecheck:node` + `typecheck:web`）。 |
| `pnpm exec vitest run src/utility/__tests__/r4-aa08-executor-wiring.test.ts --reporter=dot` | **1 文件 10 项通过**（约 6.3s）。 |
| `pnpm exec vitest run <10 个相关文件：r4-aa08-executor-wiring / r4-aa08-collaboration / core-03-generic-executor / workspace-agent / r4-aa05-worker-checkpoint / r4-aa05-worker-resume / hc-r2-task-authorization / runtime-executor-integration / r4-m5-recheck-wiring / board-and-lifecycle> --reporter=dot` | **10 文件 119 项通过**（60.14s）。 |
| `pnpm test -- --reporter=dot`（全量） | **134 文件通过，1261 项通过，1 项跳过（共 1262），0 失败**（412.76s，退出码 0）。基线为 133 文件 1251 通过 1 跳过，本轮新增 1 文件 10 项。 |
| `TEMP/TMP=<worktree>/.build-temp pnpm run build` | **通过**：main（181 modules）/ preload / renderer（1707 modules）均 built；`.build-temp` 与 ignored `out/` 未提交。 |

未运行：真实 CLI / 真实 Runtime 探测 / 桌面交互 / 真实经营试点 / 真实并行计时 / 72h 演练（本轮不涉及，也不作为其验收证据）。

## 06　未验证边界与已知限制

- **未做真实并行计时 / 72h**：并发测试用两个 Promise 与 fake runner barrier 证明两 scope 同刻 active 与目录隔离；不是两个真实 Worker 进程、不是真实模型延迟，不作性能或时长声明。**不构成 AT-40 / AT-46 已验收**。
- **未新增迁移**：复用 v35 的 collab 表；v36 版本及所有迁移断言未变。
- 仅接入 `generic_agent` 且已关联 **active** 工单的任务；未关联工单、工单关闭/取消、基线已变的、以及 video_* 等其他 executor 仍走原路径且**不会**建 Worker scope（日志有 skipped 原因）。`createWorkerScope` 的工单/基线/归属不变量未被放宽。
- 自动租约只接 `account`（`task.accountTrackId`）；`file_write` 仍由 scope 目录隔离保证不相交（同名文件不同 scope 不冲突），`browser_page` / `publish_target` 没有自动领取。没有把每个工具调用逐次抢 lease；租约在整次 run 期间持有（每轮/每动作续租）。
- 没有后台心跳 / 自动重试队列：只有每步前续租与提交前核对。若一次模型调用超过 TTL，其他 Worker 可按规则接管；旧 Worker 的下一步/提交会被 `WORKER_LEASE_LOST` 拒绝（测试即此路径）。等待租约的任务是 `needs_you` + `blockedReason`，需要重新执行（没有自动排队/唤醒/退避）。
- `chargeWorkerScopeBudget` 的用量同步是**按检查点快照的差值、事后记账**，不是预留；预算被拒只写 `worker_collab.budget_denied` activity，不替代原有 workspace turn/action 限额与 wall-clock deadline。costUsd 仍为 0 且原费用语境是“未知”，没有与 cost_entries 联动。
- 自动共享只在验收路径（`reviewTask approve`、`transitionTask -> done`）触发；仅限同工单同基线且显式引用（或同系列旧版本）的目标。未改工单验收/证据/覆盖率；没有为手动绕过验收的 `updateTaskStatus('done')` 补共享。共享失败不会 fail 验收（写 blocked activity）。
- 没有把 `readWorkerSharedArtifact` 的共享读取接入运行时 `loadArtifactInputs`；下游读取仍要靠宿主/调用方显式用 API。下游读取本身沿用原函数（不要求 reader scope active）。
- 没有改 UI / IPC / preload / renderer；没有新增面向用户的等待提示卡（仅 `blockedReason`/run error 与 activity 可查）。
- 没有实测真实 Runtime 的授权交集或原生工作区能力；本轮所有授权/guardrail 相关断言来自既有代码路径与回归集合。

## 07　修改文件

- 新增：`src/utility/db/worker-collaboration-wiring.ts`、`src/utility/__tests__/r4-aa08-executor-wiring.test.ts`、本文件。
- 修改：`src/utility/executor/task-executor.ts`（选项 `collaboration?: { leaseTtlMs?, nowMs? }`；scope 领取/阻塞/收口；guard 传入 generic_agent）、`src/utility/executor/generic-agent.ts`（`GenericAgentCollaborationGuard` 与 beforeStep/beforeCommit/onUsage 调用）、`src/utility/executor/workspace-agent.ts`（`beforeAction` 钩子）、`src/utility/db/task-lifecycle.ts`（验收后触发共享）。
- 未改：schema / migration / SCHEMA_VERSION / workspace-task-authorization / guardrails / 执行契约 / IPC / renderer。
