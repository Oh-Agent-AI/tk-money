# TK-Money V1.4 R4｜AA-05-R Worker 检查点接回复跑循环实施记录

**实施基线：** `e9419aa`（main，`SCHEMA_VERSION` = 36）　｜　**分支 / worktree：** `r4/aa05-worker-resume` · `.worktrees/r4-aa05-worker-resume`　｜　**范围：** AA-05-R Worker 检查点最小纵向续跑切片　｜　**日期：** 2026-12-17

本轮只声明确定性实现与本地自动化验证。**没有真实供应商回执、真实外部 CLI、真实进程中断注入，也没有 72 小时演练；不能据此签收 AT-27、AT-51 或 18 节。**

## 01　本轮接通了什么

上一包 AA-05-W 只做到「保存检查点 + 纯函数级 prepareWorkerCheckpointResume」。本轮把 Worker 检查点接回 **runTaskExecutor 的真实执行路径**：

```text
runTaskExecutor({ resumeFromCheckpointId })
  → genericAgentCheckpointFacts（当前 inputVersion / policyFingerprint / configFingerprint / budget）
  → prepareWorkerCheckpointResume（evaluateRunCheckpointResume → claimRunCheckpointLease(expectedLeaseVersion)）
  → inspectGenericAgentCheckpointResumeState（旧草稿文件、已读范围可重建性校验）
  → [仅 allowed 才继续] createAgentRun + transitionTask(running)
  → workerCheckpointContextFromResume + beginResumedWorkerWorkspaceAttempt
      （新 attempt 行 seq+1 继承同一 leaseVersion/owner/expiry；旧检查点标 superseded）
  → executeGenericAgentTask → runWorkspaceAgent（恢复草稿/readRanges，按剩余额度执行）
  → 带 leaseFence 的 saveWorkerWorkspaceCheckpoint → finishRunCheckpoint(lease, completed|waiting|cancelled)
```

- **阻断发生在创建 AgentRun 之前。** `prepareWorkerCheckpointResume` 返回 `allowed:false` 时抛 `WorkerCheckpointResumeBlockedError`（带 `code` / `checkpointId`），不创建 AgentRun、不流转任务、也不领取租约。
- 闸门通过、但旧草稿/读取范围校验失败时，会 `finishRunCheckpoint(prepared.lease, 'waiting')` 释放已领取的租约，再抛 `code='RESUME_STATE_UNAVAILABLE'` 的同一类型错误；仍然不创建 AgentRun。
- 闸门通过后先创建新 AgentRun，再由 `beginResumedWorkerWorkspaceAttempt` 把租约接到新 attempt 行；之后每次快照保存都带 lease owner + leaseVersion 围栏。
- 省略 `resumeFromCheckpointId` 时，`runTaskExecutor` 的旧路径、默认额度和原测试行为不变；默认不启用 resume。

## 02　新增入口与参数

`RunTaskExecutorOptions` 新增（其余旧字段不变）：

```ts
await runTaskExecutor({
  store, guardrails, dataDir, taskId,
  cliRunnerOverride: fakeRunner,              // 测试可注入，不需要真实外部 CLI
  resumeFromCheckpointId: checkpoint.id,       // 显式开启真实续跑
  resume: {
    reconciledCostUsd: 0.5,                    // 检查点 costUsd===null 时必须先对账，否则 COST_UNKNOWN
    attemptCostUsd: 0.25,                      // 可选：本次尝试已知费用；不传则本次费用未知(null)
    newProgress: ['manual:evidence'],          // 可选：闸门新增进展凭证
    externalReceipts: [],                      // 可选：外部请求回执；不明时阻断
    nowMs, owner, leaseMs                      // 可选：租约时钟/owner/期限
  },
  attemptBudget: { maxToolTurns: 1 }            // 可选：本次尝试上限，不改变原授权 budget
})
```

- `resumeFromCheckpointId` 目前只支持 `generic_agent`；其他执行器会直接报错（不创建 run）。
- `attemptBudget` 是**单次尝试上限**：可选 `maxToolTurns` / `maxActionsPerRun` / `maxWallClockMs`，运行中取它与原授权/闸门剩余额度的较小值。它**不写回原授权 budget、不改 inputVersion / 指纹**；省略时首次尝试仍按执行契约原额度运行（旧行为）。
- `resume.attemptCostUsd` 是调用方明确提供的「本次尝试已知费用」；**未提供时仍按未知 null 处理**，绝不按 0。未知费用会让累计 costUsd 回到 null，下一次续跑仍需再次对账。
- 阻断错误：`WorkerCheckpointResumeBlockedError` 带原 `RunCheckpointResumeBlockCode`（`NOT_RESUMABLE` / `LEASE_HELD` / `LEASE_VERSION_CHANGED` / `INPUT_VERSION_CHANGED` / `BASELINE_VERSION_CHANGED` / `POLICY_CHANGED` / `CONFIG_CHANGED` / `EXTERNAL_RECEIPT_MISSING` / `EXTERNAL_RESULT_UNKNOWN` / `EXTERNAL_RECEIPT_MISMATCH` / `COST_UNKNOWN` / `QUOTA_EXHAUSTED` / `NO_NEW_PROGRESS`）、`NO_CHECKPOINT` 与 `RESUME_STATE_UNAVAILABLE`。

## 03　用量累计、预算与费用

- 闸门 allowed 后，`workerCheckpointContextFromResume` 把 `decision.usage` 作为新 attempt 的 `priorUsage`，并把对账后的 `progressEvidence` / `externalRequests`、旧 `acceptedOutputs` 带入；`budget` 始终是**原授权总额**（不是剩余额）。
- 每次尝试内的计数仍按本尝试从 0 起算，`saveWorkerWorkspaceCheckpoint` 通过 `addWorkerAttemptUsage(priorUsage, snapshot.usage)` 跨 attempt 相加：`modelCalls` / `turnsUsed` / `toolCallsUsed` / `toolActions` / `wallClockMs` / `costUsd` 都不重置。
- 新 attempt 的运行时额度 = 闸门 `attemptLimits`（`remaining.toolTurns` / `remaining.actionsPerRun` / `remaining.wallClockMs`，可再被 `attemptBudget` 取小）：
  - `runWorkspaceAgent` 以覆盖后的 `maxToolTurns` / `maxActionsPerRun` 循环，prompt 可见（测试断言 `当前轮次：1/1`、`剩余工具动作预算：15/15`）；
  - `generic-agent` 把 `request.timeoutMs` 限制为 `min(180000, remaining.wallClockMs)`；workspace 每轮 deadline 用同一请求超时；
  - 闸门在 `remaining` 任一额度 <= 0 时已经返回 `QUOTA_EXHAUSTED`，不会建 run。原授权若完全用尽，本轮没有追加授权入口。
- 费用：`reconciledCostUsd` 先替换旧 `usage.costUsd` 的未知；本次 attempt 的 `attemptCostUsd`（若提供）由 generic 的 snapshot 包装写入；否则本次为 null，累计回到 null。`evaluateRunCheckpointResume` 的 `COST_UNKNOWN` 阻断继续生效。
- **「预算耗尽后续跑」的确定性造法**：契约原授权 `maxToolTurns: 2`，首次调用传 `attemptBudget: { maxToolTurns: 1 }`，第一轮写入草稿后按 attempt 上限触发 `WORKSPACE_BUDGET_EXHAUSTED`（checkpoint reason/同旧逻辑）并留下 waiting；原授权剩余 1 轮 / 15 动作 → 闸门允许后第二轮成功。无需虚构额外授权。
- 重放：同一 attemptKey 的重复快照仍只更新同一行并得到相同 usage（不新增 seq、不重复扣）；成功后的检查点 gate 返回 `NOT_RESUMABLE`，再次以旧/新 checkpoint 续跑都不会创建新 AgentRun 或增长 usage。
- `attemptBudget` 只约束单次尝试；原授权 `budget`、`inputVersion`、`policyFingerprint`、`configFingerprint` 都按首次 attempt 保存的值保持不变。

## 04　恢复草稿与输入读取范围

- **草稿**：读检查点 `acceptedOutputs` 中的 `worker_workspace_draft`（key / sha256 / size / version），经 `checkpoint.runId` → 旧 `AgentRun.logPath` 的 `staged/` 目录，按 size 筛候选、重算 sha256 找到旧草稿文件；复制到新 run 的 `staged/` 并再次校验。恢复进 `drafts` Map 时保留原 version（下一次写入仍是 version+1）和当前契约的 kind；没有伪造新草稿或空交付。
- **输入读取范围**：从 `progressEvidence` 的 `input_read:<artifactId>:<offset>:<size>:<chunkSha256>` 重建 `WorkspaceInputReadRange[]`（`sha256` 取当前输入描述符），恢复每产物范围；把 `inputReadBytes` 设为已读范围大小之和并预填 evidence 签名（重复读同一块不重复记进展）。同时把恢复的已读范围填回 `generic-agent` 本地 readRanges → 首轮 prompt 的「输入已读范围摘要」与 `run.promptReferences` 都含旧 read 范围（测试断言 delivery=read、readBytes、readRanges offset/size）。
- **acceptedOutputs 合并修正**：续跑 attempt 的 draft 快照按 key 覆盖旧草稿，避免旧+新重复堆积；成功收口的 `worker_workspace_asset` 快照取代旧草稿（completed 检查点不再残留 staged draft）；空快照仍沿用旧值。
- **fail closed**：旧 staged 目录/文件缺失、size/hash 不符、evidence 解析失败、引用当前输入外产物 → 校验失败；已领取租约被 finish 为 waiting 并释放。
- **未恢复**：可选附件草稿（缺少 kind/optional 元数据）、图片取帧草稿（frames 的 artifact/version/seconds 未持久化）都显式 `RESUME_STATE_UNAVAILABLE`，不猜测。草稿读回字节预算 `deliveryReadBytes`、可恢复拒绝分类计数、上一轮失败 receipts 历史、pendingActions 之外的内存态尚未恢复/重置（不影响本轮验证的文本草稿 + readRanges 切片）。

## 05　租约围栏：新 attempt 行也持租约

- 上一包指出「新尝试行没有 lease，可能被并发 prepare 再次放行」。本轮修正：`claimRunCheckpointLease` 领取旧行（version+1）后，`beginResumedWorkerWorkspaceAttempt` 为新 attempt 建 seq+1 active 行时写入相同 `lease_owner` / `lease_version` / `lease_expires_at`，再把旧行 `superseded`；返回的 active lease `checkpointId` 改指新行。
- `saveRunCheckpoint` 新增可选 `lease`（仅 INSERT 写入 lease 字段）与 `leaseFence`（UPDATE 追加 `AND lease_owner=? AND lease_version=?`）；条件不匹配时抛 `RunCheckpointLeaseFenceError`（`code='LEASE_VERSION_CHANGED'`）。`saveWorkerWorkspaceCheckpoint` 在 `context.lease` 存在时总是带同一个 fence；generic 的 `recordWorkerCheckpoint` 遇到 fence 错误不再吞掉，直接中止本次 attempt（不会静默改写别人的行）。
- `runWorkspaceAgent` 每轮模型调用前调用 `beforeTurn → assertWorkerCheckpointLease`，owner/version 不符即抛 `WorkerCheckpointLeaseLostError`；旧 owner 的迟到快照写入也被条件更新拒绝。
- `runTaskExecutor` 在成功时 `finishRunCheckpoint(lease,'completed')`，失败/waiting 时 `'waiting'`，取消时 `'cancelled'`（finally 兜底 waiting）；都是带 leaseVersion 的终态提交。竞争者过期接管后，旧 leaseVersion 的 finish 返回 null（测试断言）。
- 默认 `leaseMs = 5 分钟`（≥ 单次最大 180s 墙钟）；本轮**没有**租约心跳续期。租约到期被接管时旧 attempt 会因 fence 失败而失败，这是测试的确定性 takeover 路径。

## 06　改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/db/run-checkpoints.ts` | `SaveRunCheckpointInput` 可选 `lease`（INSERT 写入）/`leaseFence`（UPDATE 条件）；新增 `RunCheckpointLeaseFenceError`。既有 Manager 调用不传新字段，行为不变。 |
| `src/utility/executor/worker-checkpoints.ts` | context 可选 `lease`；acceptedOutputs 按 key 合并；新增 `WorkerCheckpointResumeBlockedError`、`WorkerCheckpointLeaseLostError`、`assertWorkerCheckpointLease`、`beginResumedWorkerWorkspaceAttempt`、`loadWorkerWorkspaceResumeState`、`WorkerCheckpointAttemptBudgetInput` 与类型。 |
| `src/utility/executor/generic-agent.ts` | 导出 `GENERIC_AGENT_TIMEOUT_MS`、`genericAgentCheckpointFacts`、`inspectGenericAgentCheckpointResumeState`、`GenericAgentCheckpointResumeExecution`；`executeGenericAgentTask` 接受 `attemptLimits` / `checkpointResume`，用剩余时间做 timeout、复用 resume context、带 fence 保存、逐轮 lease 检查、恢复 readRanges。 |
| `src/utility/executor/workspace-agent.ts` | `attemptLimits` 覆盖轮次/动作额度；`resumeState` 恢复 drafts/readRanges/inputReadBytes；`beforeTurn` 围栏检查。 |
| `src/utility/executor/task-executor.ts` | `resumeFromCheckpointId` / `resume` / `attemptBudget` 入口；建 AgentRun 前闸门；context+begin；lease 终态收口；旧路径默认不变。 |
| `src/utility/__tests__/r4-aa05-worker-resume.test.ts`（新） | 8 项确定性续跑测试（见 07 节）。 |

**迁移号：** 无新迁移。`SCHEMA_VERSION` 保持 **36**（基线 main 值）；仅复用 v31 的 `run_checkpoints` 既有表与列（`lease_owner/lease_version/lease_expires_at` 等），未改 `schema.ts`，未新增表/列/索引。

## 07　自动化证据（确定性、无真实外部 CLI）

新增 `src/utility/__tests__/r4-aa05-worker-resume.test.ts` **8 项**（临时 SQLite，`cliRunnerOverride` fake）：

| 用例 | 证据 |
|---|---|
| 预算耗尽后真实续跑成功并累计 | attemptBudget 1 轮耗尽 → 无对账 `COST_UNKNOWN` 阻断（不建 run、leaseVersion 0）→ 带 `reconciledCostUsd:0.5` + `attemptCostUsd:0.25` → seq2 完成。old `superseded`；latest `completed`；usage `modelCalls2/turnsUsed2/toolCallsUsed1/costUsd0.75/wallClockMs>=old`；budget 保持 `maxToolTurns2/maxActionsPerRun16`；prompt 显示 1/1、15/15 且含恢复草稿 sha；timeout <= 剩余墙钟；产物内容来自旧草稿；completed 无残留 draft。 |
| 版本/配置变化拒绝 | 改 task.title → `INPUT_VERSION_CHANGED`；新任务改 Runtime binding model → `CONFIG_CHANGED`；均无新 AgentRun、leaseVersion 0/leaseOwner null/status waiting。 |
| 闸门逐项阻断 | 手工但输入/配置一致的 waiting：stale policy → `POLICY_CHANGED`；quota 满 → `QUOTA_EXHAUSTED`；unknown 外部请求无回执 → `EXTERNAL_RECEIPT_MISSING`；均无新 AgentRun、leaseVersion 0。 |
| 旧 leaseVersion 回写失败 | 续跑中 fake runner 以 `nowMs+5000` 让 rival 过期接管（lease 1→2）→ 旧 owner 的下一次快照带 fence 被拒 → run failed/task failed（无 succeeded run）；latest 仍 status active、leaseOwner rival、leaseVersion 2；旧 leaseVersion 1 的 `finishRunCheckpoint` 返回 null。 |
| 重放不重复 | 成功后以旧/新检查点再续跑 → `NOT_RESUMABLE`，AgentRun 数不变、usage 不变；同 attemptKey 快照存两次 → created false、同 id/seq/usage（modelCalls2、turnsUsed2、toolCalls2、cost0.75）不重复累加。 |
| 缺进展拒绝 | 手工 waiting（progressEvidence=[]、costUsd=0 已知）→ 真实入口 `NO_NEW_PROGRESS`，无新 AgentRun、leaseVersion 0。 |
| 恢复 readRanges | 首 attempt 读第一块输入并写草稿后耗尽；续跑 prompt 含「输入已读范围摘要」、旧 artifactId、readBytes 与 offset/size；Run trace delivery=read、readBytes、readRanges 保留；续跑首轮即可 finish 成功。 |
| 旧草稿缺失 fail closed | 删除旧 run `staged/` 后真实入口 `RESUME_STATE_UNAVAILABLE`，不建 AgentRun；已 claim 的租约被 finish 为 waiting（leaseVersion1、leaseOwner null）。 |

**实际命令与结果**（worktree 根目录，`pnpm_config_verify_deps_before_run=false`）：

- `pnpm run typecheck`：`typecheck:node` 与 `typecheck:web` exit 0。
- `pnpm test src/utility/__tests__/r4-aa05-worker-resume.test.ts --reporter=verbose`：**1 文件，8 项通过**。
- 相关回归（worker resume/checkpoint、workspace-agent、core-03 generic、aa05 longrun、v31 migration）：**6 文件 78 项通过**。
- `pnpm test -- --reporter=dot`：**132 个测试文件通过，1240 项通过、1 项跳过（共 1241），0 失败**（428.24s）。
- `pnpm run build`：main / preload / renderer 三段全部 exit 0；`TMP`/`TEMP` 指到 worktree 内 `.tmp-build`（提交前已删除）。

## 08　未验证边界与风险

- **AT-27 / AT-51 未签收。** 没有真实付费回执、真实供应商无重复调用证据、真实 Runtime 中断注入或 72 小时演练；所有模型调用都是 fake runner，费用是注入的 `reconciledCostUsd` / `attemptCostUsd`，不是供应商回执。
- **没有新增授权入口**：原授权剩余额度为 0 时 gate 必返回 `QUOTA_EXHAUSTED`；`attemptBudget` 只能把一次尝试截短，不能提高原授权。本轮把「预算耗尽后续跑」建立在契约原授权尚有剩余、仅单次尝试额度耗尽的场景（见 03 节）；如产品需要「预算用尽后 CEO 加额」应另行接入授权变更，不在本包。
- **权限指纹覆盖有限**：仍沿用上一包 `workerCheckpointPolicyFingerprint`（授权版本、工具操作、输出键、输入产物、限额、浏览器 origins、runtimeMode）, 不覆盖 Guardrail 动态策略、浏览器 Grant 过期/撤销等；续跑时 `executeGenericAgentTask` 仍会重新走 `guardrails.check` 与 `runWorkspaceAgent` 的任务级授权，但本轮没有真实撤权/审批 UI 验证。
- **未恢复全部内存态**：可选附件草稿、图片取帧草稿、deliveryReadBytes、recoverableRejectionsByCategory/total、上一轮失败 receipts、history/pendingActions 的完整语义未恢复（部分重置）；因此不是任意 Worker 任务都能自动续跑——未支持的状态会 fail closed 为 `RESUME_STATE_UNAVAILABLE`，文本草稿 + readRanges 的切片已验证。
- **租约**：没有心跳/自动续期；默认 5 分钟大于单次 180s，但若调用方传小 leaseMs 或任务被挂起，到期可被接管。并发竞态用单进程顺序/`nowMs` 未来时刻确定性模拟，未做多进程/多连接 SQLite 压力验证；`saveWorkerWorkspaceCheckpoint` 无 lease context 的旧调用（首次 attempt）仍无 fence。
- **硬中断窗口**：崩溃在两次快照之间仍可能丢该轮已发出/已计费的模型调用（上一包已记录）；没有 write-ahead、没有进程 kill 注入。
- **不涉及真实 GUI / Electron**：未做桌面交互验证。未改 UI/IPC/settings；`resumeFromCheckpointId` 与 `attemptBudget` 是程序 API，尚无自动调度/按钮触发。
- **不涉及 schema 升级演练**：无新迁移，仅跑既有 v31 migration 测试。

## 09　回退

回退本提交即回到「检查点只保存、未接续跑」的 AA-05-W 状态：新增的 `resumeFromCheckpointId`/`resume`/`attemptBudget` 字段不被调用时，`runTaskExecutor` 与旧代码路径一致；新增的可选 `lease`/`leaseFence` 字段不传时 `saveRunCheckpoint` 行为不变。`run_checkpoints` 既有数据仍可读。
