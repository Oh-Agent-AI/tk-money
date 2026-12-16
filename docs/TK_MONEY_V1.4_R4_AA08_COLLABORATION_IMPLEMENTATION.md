# TK-Money V1.4 R4｜AA-08 多 Worker 独立并行与跨任务交接实施记录

**实施基线：** `577391f`（分支 `r4/m4-aa08-collaboration`）　｜　**范围：** R4 §13「运行记录与授权交集」分工子运行与修正额度、§16 AT-40、§17 AT-46、§18 AT-30 的输入归属边界、§23「从工单进入工作现场」、§26 ADE-04 / ADE-09 / ADE-15 / ADE-20、§26 AA-08 行与 MAIN_REVIEW HC-17 行　｜　**日期：** 2026-12-17

本轮只交付**持久化模型 + 纯判定 + SQLite 事务/约束 + store 级测试**。没有接入真实 Worker 执行循环、没有新增 IPC/UI、没有启动真实并行子进程，也没有做真实模型或真实经营验证。因此**不能据此签收 AT-40、AT-46 或把 AA-08 标为已验收**；可以确认的是下文的确定性边界与未接线范围。

## 01　交付范围

| 要求 | 本轮实现 | 自动化证据 |
|---|---|---|
| 同一工单的两个独立子任务/worker 并行 | `collab_worker_scopes`：每条 scope 有独立 `id`、`worker_id`、`task_id`、`workspace_dir`、`baseline_version`、`input_version` / `input_hash`；`createWorkerScope` 要求任务已关联当前工单且基线=当前基线。两条 scope 可同时为 `active`。 | `r4-aa08-collaboration.test.ts`「同一工单两个独立 Worker scope 同时 active…」：两条 active 行并存，起止时间重叠；`workspace`、输入哈希、文件哈希各自不同。 |
| 独立运行范围与输入版本 | scope 冻结 `input_manifest_json`（`task.inputRefs` 与 `task.execution.inputArtifactIds` 的资产版本/哈希快照）；`input_hash` 由 schema、工单、基线、任务与输入快照稳定哈希；`checkWorkerScopeInputVersion` 用当前 DB 重算，返回 `current`。 | 同测试：输入 refs 变更后仅受影响 scope `current=false`；初始 `current=true`。 |
| 预算 / 资源隔离 | 每条 scope 独立 `budget_json` 与 `usage_json`（`costUsd/modelCalls/toolActions/wallClockMs`）；`chargeWorkerScopeBudget` 在事务中调用纯判定 `evaluateWorkerBudgetCharge`，超额返回 `WORKER_BUDGET_EXHAUSTED` 且不改用量。 | 「预算按 scope 独立累计…」：A 用尽 `maxModelCalls=1` 后拒绝，B 仍可扣 2；A 的 cost 额度仍独立可扣。 |
| 互斥租约 | `collab_resource_leases`：`resource_kind` 为 `account / file_write / browser_page / publish_target`；`status='held'` 上 `(resource_kind, resource_key)` 唯一（部分唯一索引）；`fence` 单调；过期租约可接管；旧 `lease_token` 不能 renew/release。 | 「账号租约同一时刻只有一个持有者…」：A 持有，B 冲突；过期后 B 接管 `fence=1→2`；A 旧 token 续租/释放失败；另开 SQLite 连接仍看到同一持有者。 |
| 同名文件在不同隔离目录可存在 | `file_write` 的 `resource_key` 规范化为 scope 内绝对路径，因此 `workers/a/report.md` 与 `workers/b/report.md` 是不同资源；`writeWorkerScopedFile` / `readWorkerScopedFile` 只在各自 `workspaceDir` 内读写并拒绝越界、绝对路径和符号链接逃逸。 | 同 test：A、B 同时写 `report.md` 成功且哈希不同；`../worker-b/report.md` 与外部绝对路径均为 `WORKER_WORKSPACE_ESCAPE`，另一个 Worker 的文件保持原样。 |
| 固定并发安全规则 | 共享常量 `WORKER_COLLABORATION_CONCURRENCY_RULES`；规则实施在 §03。 | 下列各测试 + `db-migration-v35.test.ts` 的结构/唯一索引检查。 |
| 跨任务协作消息 | `collab_messages`：来源 scope/task/worker、目标 scope/task/worker、`request_id`、工单内 `seq`、`message_version`、`baseline_version`、问题、产物引用（快照 versionNo/sha256/shareId）、结果/resultJson、已读与完成时间。 | 「消息按 requestId 幂等…」：同 requestId 同内容返回原消息且 `inserted=false`，seq 不增；内容不同 `WORKER_MESSAGE_REQUEST_CONFLICT`。 |
| 按 requestId 幂等 / 处理一次 | `request_id` UNIQUE + 输入指纹；`markWorkerMessageRead` 只读一次改状态；`completeWorkerMessage` 首次写结果，同结果重放 `completed=false`，改结果 `WORKER_MESSAGE_ALREADY_COMPLETED`；非目标 scope 操作 `WORKER_MESSAGE_FORBIDDEN`。 | 同测试：未读数 2→1，重放不改；重复完成/改写结果分别被拒。 |
| 已验收产物交接 | `collab_artifact_shares` 记录 `source_scope_id/source_task_id/target_task_id/artifact_id/artifact_version_no/artifact_sha256/series_key`；`shareWorkerArtifact` 复用 `acceptedArtifactRejectionReason`（任务已完成、当前目标或必需输出）、要求来源 scope 所属任务拥有产物、目标为同项目同工单同基线的另一任务。 | 「已验收上游产物才能共享…」：未验收/非本任务产物被拒；产物引用随消息保存版本与哈希。 |
| 记录实际读取版本/哈希 | `collab_artifact_reads` 记录 `artifact_version_no`、`sha256`（共享快照）、`observed_sha256`（真实读到的文件字节哈希）、`byte_length`、`status`、错误码/原因。`readWorkerSharedArtifact` 真正 `readFileSync` 并比较哈希后才返回内容。 | 同测试：首次读取 `valid`、`observed_sha256===v1.sha256`、内容正确；错误 scope 读被拒 `WORKER_SHARE_FORBIDDEN`。 |
| 新版本 / 撤销后过期，未读/过期可见 | `evaluateWorkerArtifactShareState` 纯判定：撤销 → `revoked`；最新版本号更高 → `stale/NEWER_VERSION`；哈希/归属变化或不再已验收 → stale；`evaluateWorkerArtifactReadReference` 重算每条历史读取的 `currentStatus`。`revokeWorkerArtifactShare` 后再次读取失败。`getWorkerCollaborationOverview` 返回 `unreadMessages/unreadCount`、`staleReads`、`revokedReads`、`activeShares`、`activeLeases`。 | 同测试：v2 创建后旧 share `stale/NEWER_VERSION`，旧读取 `currentStatus=stale`；撤销后读取 `WORKER_SHARE_REVOKED`，所有旧读取 `currentStatus=revoked`；重新共享 v2 后可读；跨重启保留。 |
| 跨项目 / 越界 / 权限不扩大 | 项目/工单/任务/基线/账号/产物引用交叉核对；不改 `workspace-task-authorization`、执行 guardrails 或任务配置。 | 「未验收或非本任务产物…」「workspace 重叠被拒…」及租约跨项目账号用例：`WORKER_CROSS_PROJECT_REFERENCE` / `WORKER_SHARE_FORBIDDEN` / `WORKER_WORKSPACE_ESCAPE`。 |

**不在本轮：** UI、IPC/preload/renderer、真实 Worker 执行接线、真实并行调度器与子进程、预算自动扣费钩子、执行前强制调用本模块的权限校验。详见 §07。

## 02　数据库迁移 v35

- 迁移号 **v35**，名称 `worker_collaboration_v35`；`SCHEMA_VERSION` 34 → 35。`openDatabase` 的升级前备份清单新增 `*.before-worker-collaboration-v35.sqlite`。
- 纯新增 5 张表，不改既有表与数据。同步更新了既有 `SCHEMA_VERSION` / 「最新迁移」断言：`agent-session-store`、`bot-manager-cost`、`contract-v12-v14`、`core-02-profile-planner`、`db-migration-v23/v29/v30/v31/v32/v33/v34`、`manager-task-contract`、`runtime-executor-integration`，并新增 `db-migration-v35.test.ts`。

| 表 | 关键列与约束 |
|---|---|
| `collab_worker_scopes` | `id` PK；`project_id/order_id/task_id/run_id` 外键；`worker_id`、`workspace_dir`、`input_version`、`input_hash`、`input_manifest_json`、`baseline_version>=1`、`budget_json`、`usage_json`、`status∈active/completed/cancelled`、时间戳、`closed_at`。`workspace_dir` 唯一索引。 |
| `collab_resource_leases` | `id` PK、`scope_id` 外键、`resource_kind` CHECK、`resource_key`、`lease_token`、`fence>=1`、`status∈held/released/expired`、`acquired_at/expires_at/released_at`。**部分唯一索引** `idx_collab_resource_leases_held ON (resource_kind, resource_key) WHERE status='held'`。 |
| `collab_artifact_shares` | `id` PK、`source_scope_id`、`source_task_id`、`target_task_id`、`artifact_id`、`artifact_version_no>=1`、`artifact_sha256`、`series_key`、`status∈active/revoked`、`created_at/revoked_at/revoked_by/revoke_reason`。**部分唯一索引** `idx_collab_artifact_shares_active ON (artifact_id, target_task_id) WHERE status='active'`（重复共享返回原记录）。 |
| `collab_artifact_reads` | `id` PK、`share_id`、`project_id`、`order_id`、`reader_scope_id`、`reader_task_id`、`artifact_id`、`artifact_version_no`、`sha256`、`observed_sha256`、`byte_length`、`status∈valid/stale/revoked/failed`、`error_code/error_message`、`read_at`。 |
| `collab_messages` | `id` PK、`request_id` UNIQUE、`seq`（`UNIQUE(order_id, seq)`）、`kind∈request/response/notice`、`message_version`、`source_scope_id/source_task_id/source_worker_id`、`target_scope_id/target_task_id/target_worker_id`、`baseline_version`、`artifact_refs_json`、`question`、`status∈unread/read/completed/cancelled`、`result/result_json`、`reply_to_request_id`、`fingerprint`、已读/完成时间。CHECK 要求至少一个目标且 question 非空。 |

- 索引：scope 按 `(order_id,status,created_at)` / `(task_id,status)` / `(project_id,created_at)`；租约按 scope、`(resource_kind,resource_key,fence)`；share 按 target/source/artifact；read 按 share/reader；message 按 `(order_id,seq)` / target scope / target task。
- **迁移测试** `src/utility/__tests__/db-migration-v35.test.ts`：v34→v35 升级、备份（升级前 v34 快照无新表）、字段/索引/外键/`PRAGMA foreign_key_check`、旧项目/任务保留、删除 v35 记录重跑幂等、迁移失败注入回滚（新表不残留、last=34）、去掉注入后修复成功。
- **回退说明**：新表 additive；回退本提交后旧代码不读取它们，已有行与审计保留，不要 DROP 表。确认升级前备份 `*.before-worker-collaboration-v35.sqlite` 可回退。

## 03　固定并发安全规则与实施位置

共享契约导出只读清单 `WORKER_COLLABORATION_CONCURRENCY_RULES`。规则不是说明文字而已，落点在下列地方：

1. **workspace.disjoint**　`createWorkerScope` 在创建目录之前及事务内各检查一次：新目录与任何已有 scope 的 `workspaceDir` 相同或互相嵌套即 `WORKER_WORKSPACE_CONFLICT`。路径先 `resolve`，存在时 `realpathSync.native`，Windows 比较使用小写化；`workspace_dir` 唯一索引兜底精确重复。`closeWorkerScope` 后不允许复用同一目录（历史 scope 行仍参与检查）。
2. **lease.single_holder_fenced**　`claimWorkerResourceLease` 在同一个 `withTransaction` 内：先把该资源已过期 `held` 行标 `expired` → 查现有 held → 同 scope 返回 `reused=true`，其他 scope 返回 `{acquired:false, holder}`；新领取 `fence = MAX(fence)+1` 并插入新 token。`held` 部分唯一索引在 DB 层阻止两个持有者。`renewWorkerResourceLease` / `releaseWorkerResourceLease` 的 WHERE 同时要求 `lease_token` 与 `status='held'`（并检查过期时间）；过期被接管后旧 token 永远失败。`expireWorkerResourceLeases` 可按时间扫描；领取时也会惰性清理。
3. **lease.resource_key_canonical**　`account`：必须存在且 `account.projectId === scope.projectId`，否则 `WORKER_CROSS_PROJECT_REFERENCE`；`file_write`：`resolveWorkerWorkspacePath(scope, key)` 得到 scope 目录内绝对路径（绝对路径/`..`/NUL/符号链接逃逸均 `WORKER_WORKSPACE_ESCAPE`）；`browser_page` / `publish_target`：trim 后的显式 key。`lease_token` 是每个新领取的随机 UUID。
4. **budget.per_scope_isolated**　每条 scope 的 `budget_json` 限制与 `usage_json` 用量一一对应；`chargeWorkerScopeBudget` 只写当前 scope 的 `usage_json`，不读写其他 scope 的预算；纯函数 `evaluateWorkerBudgetCharge` 按 `maxCostUsd/maxModelCalls/maxToolActions/maxWallClockMs` 检查 `used + requested <= limit`（费用留 1e-9 浮点容差），任何一项超限返回限额、已用、请求值且无部分扣减。非活跃 scope 记账 `WORKER_SCOPE_NOT_ACTIVE`。
5. **message.request_id_idempotent**　`request_id` 全局唯一；同 requestId + 同规范指纹（kind/messageVersion/来源/目标/工单/基线/问题/产物引用/回复目标）返回原消息 `inserted=false`，同 requestId 不同内容抛 `WORKER_MESSAGE_REQUEST_CONFLICT`；seq 在工单内 `MAX(seq)+1`，`UNIQUE(order_id, seq)` 兜底。消息的 fact 包括来源 task/worker、targetScope/task/worker、问题与产物引用快照。完成/已读按上文只能一次。
6. **share.target_scoped_and_versioned**　共享先查来源 scope 的任务所有权与现有 `acceptedArtifactRejectionReason`，再要求目标同项目、同工单、同基线且非来源任务；读取必须由 `share.targetTaskId === readerScope.taskId` 的 scope 发起，跨项目 `WORKER_CROSS_PROJECT_REFERENCE`、非目标 `WORKER_SHARE_FORBIDDEN`。共享快照固定 `(artifact_id, version_no, sha256, series_key)`；同任务同 project、同 `outputLabel`（无 label 时同 artifact id）视为一个系列，系列最大 `version_no` 更高即 `stale/NEWER_VERSION`；撤销后 `revoked`。历史读取行的 `currentStatus` 由 `evaluateWorkerArtifactReadReference` 按当前 share 状态重算，不覆盖原始读取事实。

补充的边界：`writeWorkerScopedFile` 只有在 scope `active` 时可写；`closeWorkerScope` 会同一事务释放该 scope 的全部 `held` 租约并写 `closed_at`；越界检查拒绝指向 workspace 外部的已存在符号链接及其最近存在祖先。

**这不是一个并发调度器。** 这些规则保证两个并发尝试即使真的交错，也不能同时在 DB 拿到同一资源租约/共用同一 workspace 或重复处理同一 requestId；但本轮没有启动两个真实 Worker 或子进程去证明调度层并行。

## 04　API 一览（`src/utility/db/worker-collaboration.ts`）

| 分组 | API |
|---|---|
| 独立 scope | `createWorkerScope`、`getWorkerScope`、`listWorkerScopes`、`checkWorkerScopeInputVersion`、`chargeWorkerScopeBudget`、`closeWorkerScope` |
| 隔离文件 | `writeWorkerScopedFile`、`readWorkerScopedFile`、`resolveWorkerWorkspacePath`、`workerWorkspacePathsOverlap` |
| 资源租约 | `claimWorkerResourceLease`、`renewWorkerResourceLease`、`releaseWorkerResourceLease`、`getWorkerResourceLease`、`listWorkerResourceLeases`、`expireWorkerResourceLeases`、`DEFAULT_WORKER_LEASE_TTL_MS` |
| 产物共享 | `shareWorkerArtifact`、`getWorkerArtifactShare`、`listWorkerArtifactShares`、`revokeWorkerArtifactShare` |
| 共享读取 | `readWorkerSharedArtifact`、`listWorkerArtifactReads`（每条返回 `currentStatus`） |
| 协作消息 | `sendWorkerMessage`、`getWorkerMessage`、`getWorkerMessageByRequestId`、`listWorkerInbox`、`listWorkerMessages`、`markWorkerMessageRead`、`completeWorkerMessage` |
| 汇总可见 | `getWorkerCollaborationOverview`：未读消息、stale/revoked 读取、active share/lease、剩余预算 |
| 共享契约（无 node 依赖） | `src/shared/worker-collaboration-contracts.ts`：上述对象类型、错误码 `WORKER_*` 与 `WorkerCollaborationError`、`evaluateWorkerBudgetCharge`、`evaluateWorkerArtifactShareState`、`evaluateWorkerArtifactReadReference`、`WORKER_COLLABORATION_CONCURRENCY_RULES` |

典型顺序：`createWorkerScope` → `claimWorkerResourceLease` → `writeWorkerScopedFile` →（验收完成后）`shareWorkerArtifact` →（下游）`readWorkerSharedArtifact` → `sendWorkerMessage` / `markWorkerMessageRead` / `completeWorkerMessage` → `getWorkerCollaborationOverview` → `closeWorkerScope`。本顺序是调用约定，未接入真实执行器。

## 05　授权、隔离与不扩大权限

- **未修改** `src/shared/workspace-task-authorization.ts`、`workspace-agent.ts`、`generic-agent.ts`、`task-executor.ts` 或任何授权/guardrail 规则。AA-08 的新 API 不授予工具、账号、浏览器、发布或费用权限。
- `createWorkerScope` 要求工单 `active`、存在已确认基线、任务与工单同项目、任务已通过 `work_order_task_links` 关联且基线=当前基线；若给 `runId`，它必须属于该任务/项目。输入产物 id 若属于其他项目 → `WORKER_CROSS_PROJECT_REFERENCE`。
- 路径访问只接受 scope workspace 内相对路径；拒绝绝对路径、`..`、NUL、符号链接逃逸及越界祖先；真实文件哈希在写后/读时重新计算。
- 跨项目一律拒绝：scope/task 项目不符、artifact 项目不符、target task 项目不符、reader scope 项目不符、account 租约项目不符、消息 artifactRefs 项目不符。跨工单/基线不一致的目标也拒绝。
- **已验收**复用现有 `acceptedArtifactRejectionReason`（任务完成、当前目标/必需输出、非缺失/不可播放），不新增另一套验收口径，也没有把 `work_order_evaluate` 的验收快照硬接过来。消息里的 `artifactRefs` 只是元数据引用，**不授予读取**；真正读取仍要 `shareWorkerArtifact` 的显式共享 + 目标 scope 匹配。
- 一条消息可以被发送给同工单的任务、scope 或 worker id；无 scope 也可以发信给 task，只会有未读记录，不会凭空产生读取权限。

## 06　自动化验证

新增文件：

- `src/shared/worker-collaboration-contracts.ts`：共享类型、错误、三个纯判定与并发规则清单。
- `src/utility/db/worker-collaboration.ts`：持久层、实际文件读写、租约、共享、消息与 overview。
- `src/utility/__tests__/r4-aa08-collaboration.test.ts`：9 项 store 级/纯判定测试。
- `src/utility/__tests__/db-migration-v35.test.ts`：2 项迁移测试。

新增测试覆盖（对应要求）：

| 要求 | 测试（在 `r4-aa08-collaboration.test.ts` 的 `it` 名称） |
|---|---|
| 独立作用域 / 输入版本 / 同名文件 | 同一工单两个独立 Worker scope 同时 active，各自冻结输入版本并可写同名文件 |
| workspace 隔离 / 越界拒 | workspace 重叠被拒绝；越界相对路径与绝对路径被拒绝且不能读到其他 Worker 的文件 |
| 预算独立 | 预算按 scope 独立累计：用尽或拒绝不会动到另一个 Worker 的同额度 |
| 并发锁互斥 / 过期 / fence / 跨项目账号 | 账号租约同一时刻只有一个持有者；过期可被接管且旧 token 失效；同名文件租约按绝对路径区分 |
| 消息幂等 / 未读 / 处理一次 | 消息按 requestId 幂等、seq 递增、未读可见，处理结果只能提交一次 |
| 版本交接 / 过期 / 撤销共享 | 已验收上游产物才能共享给同工单目标任务；读取记录实际版本/哈希，新版本与撤销后旧依据过期 |
| 跨项目拒 / 未验收拒 | 未验收或非本任务产物不能共享；跨项目读取、跨项目消息与目标任务越权被拒 |
| 持久化跨重启 | scope、消息、共享与读取在关闭并重新打开 SQLite 后仍保留 |
| 纯判定 | 纯判定：分享状态与读取依据过期不依赖持久层也能得到同一结果 |

迁移测试覆盖：v34→v35 备份/结构/索引/外键/数据保留/重跑幂等；注入 v35 迁移失败后整体回滚，修复后可升级。

**本轮实际运行的命令与结果**（工作目录 `C:/Users/gold3/Code/tk-money/.worktrees/r4-m4-aa08-collab`，`node_modules` 为 junction，运行前 `$env:pnpm_config_verify_deps_before_run='false'`）：

- `pnpm run typecheck`：通过（node + web）。
- `pnpm exec vitest run src/utility/__tests__/r4-aa08-collaboration.test.ts src/utility/__tests__/db-migration-v35.test.ts --reporter=dot`：**2 文件 11 项通过**。
- `pnpm exec vitest run src/utility/__tests__/agent-session-store.test.ts src/utility/__tests__/bot-manager-cost.test.ts src/utility/__tests__/core-02-profile-planner.test.ts src/utility/__tests__/contract-v12-v14.test.ts src/utility/__tests__/db-migration-v23.test.ts src/utility/__tests__/db-migration-v27.test.ts src/utility/__tests__/db-migration-v29.test.ts src/utility/__tests__/db-migration-v30.test.ts src/utility/__tests__/db-migration-v31.test.ts src/utility/__tests__/db-migration-v32.test.ts src/utility/__tests__/db-migration-v33.test.ts src/utility/__tests__/db-migration-v34.test.ts src/utility/__tests__/manager-task-contract.test.ts src/utility/__tests__/runtime-executor-integration.test.ts --reporter=dot`：**14 文件 46 项通过**（更新 SCHEMA_VERSION / 最新迁移断言后）。
- `pnpm exec vitest run --reporter=dot`（全量）：**123 个测试文件通过，1153 项通过，1 项跳过（共 1154），0 失败**（Duration 418.78s，退出码 0；`ExperimentalWarning: SQLite` 是既有 Node 环境提示）。
- `pnpm run build`：**未通过（环境阻塞）**。main SSR 已到 `162 modules transformed`，随后 `[vite:esbuild-transpile] remove C:\Users\gold3\AppData\Local\Temp\esbuild-...: Access is denied.` 退出码 1；改用独立 `TEMP` 重试两次同样失败。同一 esbuild 0.25.12 的 `transform()` 直接调用成功（ESBUILD_OK），`pnpm run typecheck` 通过；这是构建环境对临时文件删除的访问拒绝，不是本轮 TypeScript 报错，但**本分支生产构建未验证**。

## 07　未接线、未验证与已知边界

- **没有接入真实 Worker 执行循环**：`task-executor.ts` / `workspace-agent.ts` / `generic-agent.ts` 没有调用 `createWorkerScope`、`claimWorkerResourceLease`、`writeWorkerScopedFile` 或消息 API；Worker 提示词也没有装配协作上下文。因此「两个 Worker 真并行干活」「实际执行前再次校验输入版本/授权」「工具调用时自动抢租约」都**未验证**，AT-40 / AT-46 仍是未验收。
- **没有真实并行调度或竞态压测**：测试证明的是持久化的 scope 区间可重叠、跨 SQLite 连接能看到同一持有者、唯一索引阻止双持有。没有两个真实 Worker 进程同时写的端到端用例，也没有计时性能证据。
- **没有 UI / IPC / preload / renderer**：不发消息卡、不展示 overview、无审批/决定入口。
- **检查函数需要调用方使用**：`checkWorkerScopeInputVersion` 只是查询，`chargeWorkerScopeBudget` 和文件写入不会自动因输入漂移而拒绝；租约没有掉线后的后台自动释放/续租循环（只能按时钟或下次 claim 清理过期）；没有自动重试/退避。
- **未联调工单验收**：已验收判断取现有任务交付 `acceptedArtifactRejectionReason`，不读取 `work_order_evidence` / `work_order_acceptances`，不更新工单验收或覆盖率。
- **版本/共享语义简化**：有 `outputLabel` 时同 label 视为同系列，否则同 artifact id；只能读取共享快照，未实现“同版本部分字段/差异”或撤销后的重新授予审批流；消息没有循环请求/无人接收的负责人通知（`reply_to_request_id` 只有存在性校验）。
- **费用/预算单位**：预算/用量仅为数值账本，没有与既有 `cost_entries` / `production_cost_reservations` 自动联动，未知费用（null）未纳入该子账本。
- **文件原子性限制**：DB 写均有 `withTransaction`，但文件写入与 DB 记录不是同一个事务；进程在写文件后、登记资产前崩溃可能留下孤立文件。文件哈希失配只在读取时发现，没有后台重算。
- **没有真实经营验证 / 72 小时演练 / 真实 Runtime 证据**；不能把本记录当作产品验收。

## 08　回退入口与修改文件

回退本提交即回到 v34。新表是 additive，旧代码会忽略，已写行和审计请保留、不要 DROP；升级前备份保留在 `*.before-worker-collaboration-v35.sqlite`。关闭新能力只需不再调用 `worker-collaboration.ts` 的 API（本轮原本就未接入任何生产执行路径）。

- 新增：`src/shared/worker-collaboration-contracts.ts`、`src/utility/db/worker-collaboration.ts`、`src/utility/__tests__/r4-aa08-collaboration.test.ts`、`src/utility/__tests__/db-migration-v35.test.ts`、本文件。
- 修改：`src/utility/db/schema.ts`（v35 迁移、版本 35、备份项）及 14 个既有测试的 SCHEMA_VERSION/迁移列表断言（见 §02）。
