# TK-Money V1.4 R4｜AA-05-W Worker 执行路径长程检查点实施记录

**实施基线：** `b3aa846`（main = schema v35）　｜　**分支 / worktree：** `r4/aa05-worker-checkpoints` · `.worktrees/r4-aa05-worker-checkpoints`　｜　**范围：** R4 §13 长程执行、§17 AT-51、§18 AT-27 / AA-05 的 Worker 侧最小纵向切片　｜　**日期：** 2026-12-17

本记录只声明本轮确定性实现与本地自动化验证。**没有接回真实续跑循环，也没有真实供应商回执 / 真实中断注入 / 72 小时演练；不能据此签收 AT-27、AT-51 或 §18 发布条件。**

## 01　交付范围

本轮把 AA-05 已有的 `run_checkpoints` 持久模型接到 Worker（`generic_agent`）的真实执行路径：**写入检查点**已接在 `runWorkspaceAgent` 的轮次 / 终止节点和 `executeGenericAgentTask` 的推理路径上；**续跑资格**提供必须经过 `evaluateRunCheckpointResume` 的 store 级入口，但本轮没有把它接到 `runTaskExecutor` 的 retry 入口，也没有恢复草稿等内存状态。

| 文件 | 改动 |
|---|---|
| `src/utility/executor/worker-checkpoints.ts`（新） | Worker 检查点上下文 / 快照类型；`workerCheckpointScopeKey`、权限与配置指纹、Worker 预算换算、单次尝试用量与跨尝试累计、`saveWorkerWorkspaceCheckpoint`、`getLatestWorkerCheckpoint`、`workerCheckpointAttemptLimits`、`prepareWorkerCheckpointResume`、`workerCheckpointContextFromResume`。 |
| `src/utility/executor/workspace-agent.ts` | 新增可选 `onCheckpoint`：正确累计 `modelCalls` / `turnsUsed` / `toolCallsUsed` / wall clock；在每个 workspace 轮次之后写 active 快照，在 `deliveries_ready`、预算耗尽、可恢复拒绝耗尽、超时、AbortError 及其它失败时写对应快照；记录草稿摘要（key/sha256/size/version）、进展证据、待办动作与 nextAction；不改默认预算、不改原有报错与任务状态语义。 |
| `src/utility/executor/generic-agent.ts` | 构造 Worker 检查点上下文（inputVersion、权限指纹、配置指纹、预算），在 workspace 路径传入 `onCheckpoint`，推理路径在模型调用前 / 失败 / 成功时记录快照；成功事务提交后把检查点收口为 `completed` 并写入已登记产物。检查点写入异常只写 run 日志，不改变执行结果。 |
| `src/utility/__tests__/r4-aa05-worker-checkpoint.test.ts`（新） | 14 项确定性测试（见 §06）。 |
| `docs/TK_MONEY_V1.4_R4_AA05_WORKER_CHECKPOINT_IMPLEMENTATION.md`（本文件） | 实施记录。 |

**没有改**：`src/utility/db/run-checkpoints.ts`（复用既有闸门与租约围栏）、Manager 的 `manager-longrun.ts` / `manager-events.ts` / `manager-turn.ts` / `manager-runtime.ts`、`task-executor.ts`、UI / IPC、`SCHEMA_VERSION`。

**迁移号：** 无新迁移。复用 v31 的 `run_checkpoints` 表（已有 `scope='worker_workspace'` 的 CHECK 约束）；`SCHEMA_VERSION` 保持 main 的 **35**。不新增表、列或索引，因此没有 v36。

## 02　Worker 检查点内容

所有 Worker 检查点使用 `scope='worker_workspace'`：

- `scopeKey = worker:${projectId}:${taskId}`：同一任务是一条可续跑的逻辑线，新的 AgentRun 仍沿用同一 scopeKey。
- `attemptKey = run.id`：同一次 run 的步骤快照、终止快照只按幂等键更新同一行（不新增 seq、不重复累计）；新 run 才会得到 seq + 1。
- `projectId` / `taskId` / `runId`、`inputVersion`（复用 `generic-agent.ts` 原有输入哈希：任务标题/说明/验收标准/promptReferences/execution）、`policyFingerprint`、`configFingerprint`、`acceptedOutputs`、`usage`、`budget`、`externalRequests`、`pendingActions`、`nextAction`、`progressEvidence`、`reason` 全部落库。

| 字段 | Worker 语义 |
|---|---|
| `inputVersion` | `generic-agent.ts` 既有的 SHA-256（task 输入 + promptReferences + execution）。输入、契约或限额改变即变化。 |
| `policyFingerprint` | 跨 run 稳定的契约授权事实：授权版本、`workspaceOperationsForContract` 的工具操作集合、输出键、输入产物 ID、可选附件开关、限额、浏览器研究 origin、runtimeMode。**不含** runId / workspaceRoot；**不覆盖** `GuardrailEngine` 的完整动态策略，续跑前仍须走原有的 guardrails / workspace 授权检查。 |
| `configFingerprint` | executor=generic_agent、Runtime 绑定（runtimeId / modelOverride / effort）与 runtimeMode。更换 Runtime / 模型 / effort / 模式即拒绝旧检查点。 |
| `acceptedOutputs` | 工作区阶段是宿主已确认哈希与落盘版本的草稿：`{ type:'worker_workspace_draft', key, sha256, size, version, status:'staged' }`（**staged 不等于验收签收**）。成功后为 `{ type:'worker_workspace_asset', assetId, key, kind, sha256, versionNo }`（由成功事务的 run.artifactIds 回读）。 |
| `usage` | `modelCalls`（每次进入 `cliRunner` 前计 1，包括抛错的那次）、`turnsUsed`（每个 workspace 轮次 / 推理调用计 1）、`toolCallsUsed`（进入工具动作预算计数；含并行读批次、skill_read、browser 等）、`toolActions`（= toolCallsUsed）、`wallClockMs`（本尝试开始以来的墙钟）、`costUsd: null`（**未知，绝不按 0**）、`reservedCostUsd: 0`。 |
| `budget` | workspace：`maxToolTurns` / `maxActionsPerRun`（`readExecutionLimits` 的生效值）与 `maxWallClockMs = request.timeoutMs`（generic 为 180000）；`maxModelCalls` / `maxToolActions` 为 null，`maxCostUsd = 0`。推理模式：`maxModelCalls: 1`、`maxWallClockMs`、`maxCostUsd: 0`。 |
| `externalRequests` | 本轮 Worker 路径没有新的付费外部动作，默认 `[]`；快照类型支持调用方写入。闸门仍会阻断任何 unknown / reserved 的请求（缺失回执、结果未知、金额不符），见 §04。 |
| `pendingActions` | 工具动作预算耗尽时记录被预算挡下的那个动作 `{ id: actionId 或 turn-N-action-i, kind:'action', reason }`。轮次耗尽时用 nextAction 说明缺少的必需输出。 |
| `progressEvidence` | 宿主实际取得的新进展签名：`input_read:<artifactId>:<offset>:<size>:<chunkSha256>`、`delivery_write:<key>:<sha256>`（`noteProgress` 的 new_evidence / delivery_check）、`skill_read:<skillId>:<offset>:<eof|nextOffset>:<sentHash>`。未读正文、未写入的空想不会记进展。 |
| `nextAction` | 轮次结束：继续下一轮并列出缺少的必需输出；预算耗尽：补充授权后从检查点继续；可恢复错误：修正后继续；超时：经闸门确认再续跑；失败：查看错误并确认。取消为 null，完成为 null。 |
| `reason` / `errorCode` | 终止快照写真实错误消息与错误码（如 `WORKSPACE_BUDGET_EXHAUSTED`、`WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED`、`WORKSPACE_TIMEOUT`、`CANCELLED`、工具违规 code、推理失败消息）。errorCode 只存在于快照，不落库（表无此列）；落库的是 `reason` 中的消息。 |

### 写入节点

- **workspace 推理进行中**：每轮进入 `cliRunner` 前累计 `modelCalls` / `turnsUsed`；每个轮次结束（非 finish）写 `turn_completed` + `active` 快照；finish 通过后写 `deliveries_ready` + `active`。
- **预算耗尽**：轮次上限（循环结束后抛 `WorkspaceBudgetExhaustedError`）或工具动作上限（进入工具前抛同名错误）都会在 catch 里写 `waiting` 检查点，并保留 staging 草稿。
- **可恢复失败**：可恢复拒绝按类别 / 总计耗尽时写 `recoverable_failure`；动作响应格式错误（`INVALID_ACTION_RESPONSE` / `INVALID_ACTION_ORDER`）的每一轮在 continue 前也会写 active 快照。
- **中断 / 超时**：AbortError / signal.aborted → `cancelled` 检查点（之后 `evaluateRunCheckpointResume` 返回 `NOT_RESUMABLE`）；超时 → `timeout` + `waiting`；其它未分类失败 → `failed` + `waiting`（如工具违规，带 code 便于人工判断）。
- **成功**：`withTransaction` 提交成功后写 `completed`，同时把 `acceptedOutputs` 换成已登记资产；之后闸门返回 `NOT_RESUMABLE`。
- **推理模式（runtimeMode 非 workspace）**：调用前写 `model_call_inflight` / `active`（`maxModelCalls: 1`，费用未知）；调用 / 解析失败写 `waiting` 或 `cancelled`；成功事务后写 `completed`。
- **租约过期**：不是执行循环内的节点；由 §04 的 `prepareWorkerCheckpointResume` 在 `nowMs` 超过 `lease_expires_at` 后允许新 owner 领取、`leaseVersion + 1` 来表达。旧 leaseVersion 的终态回写被 `finishRunCheckpoint` 的 `WHERE lease_version = ?` 拒绝。

**保底边界**：硬中断（进程在两次快照之间被杀）会丢失该轮已发出但尚未写快照的用量；本轮没有 write-ahead 保护，也不声称覆盖。检查点写入失败被 `recordWorkerCheckpoint` 捕获并写 run 日志，不改变 Worker 的既有结果。

## 03　用量与预算：跨尝试累计、未知费用

- 单次尝试内：`runWorkspaceAgent` 的计数器从 0 起累计，每次快照记录**本尝试累计值**；`saveWorkerWorkspaceCheckpoint` 用 `addWorkerAttemptUsage(context.priorUsage, snapshot.usage)` 与上一检查点的累计相加。
- 新尝试的 `priorUsage` 来自 `prepareWorkerCheckpointResume` 返回的 `usage`（版本 / 权限 / 配置 / 回执 / 对账 / 余额 / 进展全部通过闸门之后的值）。把返回结果交给 `workerCheckpointContextFromResume` 即得到带 `priorUsage`、`priorProgressEvidence`、`priorAcceptedOutputs`、`priorExternalRequests` 的上下文；重试 / 换 runId 都不重置累计。
- `costUsd`：`generic_agent` 还没有真实费用回执，因此始终写 `null`。`normalizeRunCheckpointUsage` 与 `addWorkerAttemptUsage` 都保留 null；`evaluateRunCheckpointResume` 在 `COST_UNKNOWN` 时阻断，只有调用方给出 `reconciledCostUsd`（数字）才通过。对账后的金额在下一次尝试又是未知时，累计回到 null（`base.costUsd === null || current.costUsd === null ? null : ...`）。
- `workerCheckpointAttemptLimits(remaining, budget)` 给出下一尝试的上界（`maxToolTurns` / `maxActionsPerRun` / `maxWallClockMs` / `maxModelCalls`）。本轮**没有**把它写回新的 TaskExecution，也没有据它构造下一次 run；它只是给未来接续调用方的纯函数。

## 04　续跑闸门 API：`prepareWorkerCheckpointResume`

```ts
const decision = prepareWorkerCheckpointResume(store, {
  projectId, taskId, nowMs, owner, leaseMs,
  inputVersion, policyFingerprint, configFingerprint, budget?, newProgress?,
  externalReceipts?, reconciledCostUsd?, checkpointId?
})
```

- 默认读取 `getLatestRunCheckpoint(store, 'worker_workspace', workerCheckpointScopeKey(projectId, taskId))`；`checkpointId` 可指定。无检查点 → `NO_CHECKPOINT`；不属于该项目/任务 → `NOT_RESUMABLE`。
- **必须且只通过** `evaluateRunCheckpointResume` 判定，顺序保持 R4 AA-05 原实现：状态 → 未过期租约 → 输入版本 → 基线 → 权限/策略指纹 → 配置指纹 → 外部回执（missing / unknown / mismatch）→ 未知费用 → 原授权剩余额度 → 新增进展。
- 被阻断时返回 `{ allowed:false, code, reason, checkpoint }`；对仍可续跑（active/waiting）的检查点置 `waiting`（`LEASE_HELD` / `LEASE_VERSION_CHANGED` 不改租约状态）。**阻断不领取租约**，也不调用任何模型或工具。
- 通过后调用 `claimRunCheckpointLease(store, checkpoint.id, { owner, nowMs, leaseMs, expectedLeaseVersion: checkpoint.leaseVersion })`：`lease_version` 原子 +1。成功返回 `{ allowed:true, lease, checkpoint, usage, budget, remaining, externalRequests, progressEvidence, attemptLimits }`；失败返回对应 `LEASE_HELD` / `LEASE_VERSION_CHANGED` / `NOT_RESUMABLE` / `NO_CHECKPOINT`。
- 调用方可把返回结果喂给 `workerCheckpointContextFromResume(...)`，在新 run 上继续调用 `saveWorkerWorkspaceCheckpoint`（累计用量 / 凭证 / 回执不断线），并用 `finishRunCheckpoint(store, lease, 'completed' | 'cancelled' | 'waiting' | 'superseded')` 做带 leaseVersion 围栏的终态提交。旧 owner 的旧 leaseVersion 回写返回 null。
- 外部请求：快照可带 unknown / reserved 的外部请求；不提供回执 → `EXTERNAL_RECEIPT_MISSING`，回执 unknown → `EXTERNAL_RESULT_UNKNOWN`，金额不符 → `EXTERNAL_RECEIPT_MISMATCH`；`settled` 才把金额并入 usage 并释放 reserved，`released` / `not_charged` 释放预占。**这些只是调用方注入的本地确定性回执，不是供应商回执。**

### 本轮没有接上的部分（重要）

- **`runTaskExecutor` / `runWorkspaceAgent` 没有调用 `prepareWorkerCheckpointResume`。** 现有失败后的重试 / 再执行仍是原路径：新建 AgentRun 并从 0 开始额度，不会自动继承旧检查点的累计 usage。**不要把现有 UI 重试当成长程续跑。** 在接入之前不能声称「续跑」或「自动续跑」已完成。
- 没有把检查点的草稿、`readRanges`、`failures`、恢复后的 `draftSummary` 等内存态重新水合进 `runWorkspaceAgent`；staging 草稿在非取消的失败上会保留（`preserveDrafts`），但本轮没有读取它们继续执行的代码。
- `task-executor.ts` 的失败 / 取消 / retry 状态机、`retry_count`、`task.status` 等行为**完全未改**。
- 没有接任何 UI / IPC；没有新增设置或可调总授权。

## 05　与 Manager 检查点、既有行为的关系

- `run-checkpoints.ts` 未改，Manager 的 `manager_event` scope 行为与全部既有断言不变（`r4-aa05-longrun-checkpoint.test.ts` 通过）。
- 没有 schema 变更（无新增迁移，`SCHEMA_VERSION` = 35）；`run_checkpoints` 中早已允许 `worker_workspace`。
- 新增的 `onCheckpoint` 只在 `generic_agent` 通过 `task-executor` 调用时传入；直接调用 `runWorkspaceAgent` 而不传回调的既有测试 / 调用方不受影响（快照函数直接 return；无回调时 preserveDrafts 的原语义不变）。
- workspace 失败时会保留 staging 草稿的范围从「仅 `WorkspaceBudgetExhaustedError`」扩大为「有 `onCheckpoint` 回调且非取消错误的失败」；这是为了后续续跑能拿到磁盘草稿，不会改变 run / task 状态。取消仍清理 staging。
- 检查点写入异常不改变执行结果；写入失败的明细仅进 run 日志（`[checkpoint] save failed: ...`）。

## 06　自动化证据（对应用户要求的覆盖）

新增 `src/utility/__tests__/r4-aa05-worker-checkpoint.test.ts`，**14 项全部通过**：

| 要求 | 测试 / 证据 |
|---|---|
| 预算耗尽保存 | 真实 `runTaskExecutor` → workspace `generic_agent` → `WORKSPACE_BUDGET_EXHAUSTED` 后，`listRunCheckpoints(scope worker_workspace)` 恰好 1 行（同一 run 的快照幂等覆盖），status waiting，scope/task/run/attemptKey/seq、inputVersion、policy/config 指纹（与纯函数独立重算相等）、budget、usage（modelCalls 1 / turnsUsed 1 / toolCallsUsed 1 / costUsd null）、staged draft 的 sha256/size/version、progressEvidence、nextAction（含缺少的必需输出）、reason 全部断言。 |
| 工具动作预算耗尽 / pendingActions | 用 maxToolTurns 3 / maxActionsPerTurn 2 / maxActionsPerRun 2，第二轮第三个动作被预算挡下 → waiting 检查点 `pendingActions=[{id:'turn-2-action-1',kind:'action',reason:...}]`，usage.toolCallsUsed=2 / turnsUsed=2。 |
| 可恢复失败 / 中断 | 可恢复拒绝（未声明输出键）耗尽 → waiting，`reason` 含 `WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED`，usage.modelCalls=3 / turnsUsed=3；cliRunner 抛 AbortError → cancelled 检查点，reason 含「受控工作区运行被取消」、nextAction null、usage.modelCalls=1。 |
| 成功收口 | 2 轮完成 → completed 检查点，usage.modelCalls=2 / turnsUsed=2 / toolCallsUsed=1，acceptedOutputs 为 `worker_workspace_asset`（assetId 指向真实登记的 asset），之后 prepare 返回 `NOT_RESUMABLE`。 |
| 推理模式 | 推理调用失败 → waiting / costUsd null / budget.maxModelCalls=1；推理成功 → completed 且 acceptedOutputs 含 assetId。 |
| reopen 后读取 | 临时文件 SQLite 跑出 waiting 检查点 → `store.close()` → `new AdeStore(dbPath)` → `getLatestWorkerCheckpoint` 读回相同 id/版本/usage/budget/acceptedOutputs/progressEvidence；重开后不给对账金额仍被 `COST_UNKNOWN` 阻断。 |
| 输入版本变更拒绝 | `prepareWorkerCheckpointResume` 传旧 inputVersion → `INPUT_VERSION_CHANGED`；policy / config 变化 → `POLICY_CHANGED` / `CONFIG_CHANGED`；被拒后检查点仍 waiting、leaseVersion=0 / leaseOwner=null（没有领租约）。 |
| 未知费用阻断 | waiting 检查点 costUsd=null 时 → `COST_UNKNOWN`；给 `reconciledCostUsd: 0.5` 才 allowed，返回 usage.costUsd=0.5、remaining.toolTurns=1 / actionsPerRun=23、attemptLimits 同值、leaseVersion=1。 |
| 累计跨回合不重置 | 用 resume 返回的 usage 经 `workerCheckpointContextFromResume` 保存第二次尝试（新 runId → seq+1、新 id）：modelCalls 2→3、turnsUsed 2→3、toolCallsUsed 1→2、cost 因新尝试未知回到 null，wallClock 相加，progress 取并集，acceptedOutputs 继承；3 轮额度用完后即便给对账金额仍 `QUOTA_EXHAUSTED`。纯函数层另外验证 null 费用不被当 0 且累计相加。 |
| 无新增进展拒绝 | 手工检查点 progressEvidence=[] 且 costUsd=0（已知）→ `NO_NEW_PROGRESS`；传 `newProgress:['manual:new-evidence']` 后 allowed。 |
| 外部请求未知阻断 | unknown + reservedUsd=1 的请求：无回执 → `EXTERNAL_RECEIPT_MISSING`；回执 unknown → `EXTERNAL_RESULT_UNKNOWN`；settled amountUsd=1 → allowed，usage.costUsd=1 / reservedCostUsd=0，externalRequests[0].status='settled'。 |
| 旧租约 fence / 过期接管 | 同一检查点：首个 owner 领 lease → leaseVersion 1；未过期再 prepare → `LEASE_HELD` 且版本不变；`nowMs + 1001` 后 owner-2 领取成功 → leaseVersion 2；旧 lease（v1）`finishRunCheckpoint` 返回 null 且状态仍 waiting；新 lease（v2）finish 后 completed、leaseOwner null，再 prepare → `NOT_RESUMABLE`。 |
| 幂等重放 | 同一 runId（attemptKey）重复 `saveWorkerWorkspaceCheckpoint`：created=false、id/seq 不变、usage 与首次完全相同（不重复累计）、`listRunCheckpoints` 仍 1 行；再次重放同样。 |

**实际运行命令与结果**（命令均在上述 worktree 根目录，`pnpm_config_verify_deps_before_run=false`）：

- `pnpm test src/utility/__tests__/r4-aa05-worker-checkpoint.test.ts --reporter=verbose`：**1 文件，14 项通过**。
- `pnpm test src/utility/__tests__/workspace-agent.test.ts src/utility/__tests__/core-03-generic-executor.test.ts src/utility/__tests__/r4-aa05-longrun-checkpoint.test.ts src/utility/__tests__/db-migration-v31.test.ts --reporter=dot`：**4 文件，56 项通过**（原有 workspace / generic / Manager 长程 / v31 迁移回归）。
- `pnpm run typecheck`：`typecheck:node` 与 `typecheck:web` 均 exit 0。
- `pnpm test -- --reporter=dot`：**126 个测试文件通过，1194 项通过，1 项跳过（共 1195），0 失败**（411.55s）。首次全量运行时新测试中的一个用例在争用下撞到默认 5s 超时；给 14 个新测试显式加 `30_000`ms 超时后重跑全量通过，单独重跑新测试文件也 14/14 通过。
- `pnpm run build`：首次在系统 Temp 的 esbuild 清理阶段遇到 `Access is denied`（环境临时目录问题，与代码无关）；把 `TMP`/`TEMP` 指向 worktree 内 `.tmp-build` 重试后，main / preload / renderer 三段 build 全部通过（exit 0）。`.tmp-build` 已在提交前删除。
- 未运行真实 Electron 桌面交互；未做桌面截图或人工点击验证。

## 07　未验证边界与风险

- **AT-27 / AT-51 未签收。** 没有真实付费回执、真实供应商「无重复调用」证据、真实 Runtime 中断注入或 72 小时演练。所有回执都是测试注入的确定性数据，所有模型调用都是 `cliRunnerOverride` 桩。
- **续跑没有接回真实循环**：`prepareWorkerCheckpointResume` 只有 store / 纯函数级调用与测试；`runTaskExecutor` 的重试不会调用它。现有失败重试仍可能重新开始一轮新尝试并按新 run 计数（不与旧检查点累计）。在调用方接入闸门、恢复草稿与按 `attemptLimits` 建新执行之前，这**不是**一个完整的跨重启续跑能力。
- **草稿恢复未实现**：检查点保存了草稿 key/sha256/size/version 与 `staging` 保留逻辑，但新 run 的 staging 目录与内存 `drafts` / `readRanges` / `failures` 尚未从检查点重建；不能据此声称可从断点继续。
- **权限指纹只覆盖执行契约授权事实**（工具操作 / 输出键 / 输入 ID / 限额 / 浏览器 origin / 可选附件）。不覆盖 Guardrail 引擎的完整动态策略、CEO 预算批准、浏览器 Grant 有效期等；未来真实续跑前必须在执行前重新做现有 authorization + guardrails 检查，不能只信指纹。
- **硬中断窗口**：崩溃发生在两次快照之间会丢失该轮已经发出 / 已消耗的 model call 与工具动作计数；没有 write-ahead 记录，没有在发外部动作前先落盘。
- **外部副作用**：本轮 Worker 路径没有付费外部工具动作；`externalRequests` 默认空。若未来加入付费工具，必须先把请求（含预留）在调用前写入检查点，否则 `evaluateRunCheckpointResume` 无法拦住未知结果。
- **并发 / 租约**：只测试了单进程顺序调用 lease claim / expire / finish 的围栏。没有并发 claim 的数据库级压力测试；`saveRunCheckpoint` 本身不按 leaseVersion 围栏（它只能靠 attemptKey 隔离；租约围栏只在 `finishRunCheckpoint` / 领取处）。`prepareWorkerCheckpointResume` 的 evaluate → claim 之间仍有理论窗口，靠 `claimRunCheckpointLease` 的 expectedLeaseVersion 原子更新兜底。另：`prepareWorkerCheckpointResume` 领取的是被评估的旧检查点行；用 `workerCheckpointContextFromResume` 保存的新尝试行并没有自动继承租约（`saveRunCheckpoint` 不设 lease 字段）。在真正把续跑接入执行循环前，必须先补「新尝试行也要带唯一 owner 的租约，并在每次执行步骤前检查」的设计，否则并发准备可能对最新行再次放行。
- **费用**：`generic_agent` 的 `costUsd` 始终 null；`reconciledCostUsd` 只有测试赋值。真实费用回执、预算扣减、供应商幂等键均未验证。
- **未改 UI / 无桌面实机验证**；未验证 Electron 打包运行，仅 build 通过（见 §06）。
- 没有新增迁移，因此没有做新表的升级 / 回退演练；v35 的 `run_checkpoints` 表迁移回归 `db-migration-v31.test.ts` 通过。

## 08　回滚说明

回退本提交即可回到无 Worker 检查点的行为：`worker-checkpoints.ts` 与 `onCheckpoint` 回调被移除，`generic_agent` 回到原推理 / workspace 行为。`run_checkpoints` 是既有迁移表，写入的 `worker_workspace` 行仍可查；旧代码不读它们。没有 schema 变更需要回滚。若要临时关闭 Worker 检查点，只需移除 `generic-agent.ts` 的 `onCheckpoint: recordWorkerCheckpoint` 传参（`runWorkspaceAgent` 没有回调就不落检查点）；Manager 的 `longRun` 配置与其行为不受影响。
