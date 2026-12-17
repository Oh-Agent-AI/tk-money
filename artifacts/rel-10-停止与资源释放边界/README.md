# REL-10 停止与资源释放边界 — 实施记录

- 分支：`rel-10-stop-resource-boundary`（基于 `origin/dev` = `a887248ea19dbd7e56f8000d499dd41663eeea2b`）
- 代码与测试提交：`d91b9229983585c631775ee3281bb29747141e47`（`fix(rel-10): 停止未确认或在途未结算时阻断资源释放与重新派工`）
- 实施记录文件：本文件，随分支单独提交；未合并 main（`main` 仍为 `2e95304645b0fdc754a8d3e5fa1545ddd162170d`），未推送、未建 PR、未触碰其他工作树。

## 1. 基线核实：P0-02 / P0-03 在 a887248 是否成立

均成立。

- **P0-02：停止未确认仍会释放资源租约并允许重新派工**
  - `src/utility/agent-session/stop-result.ts:59-61`：`isConfirmedStop` 只看 `confirmed && outcome in stopped/cancelled`，忽略 `scope / mechanism / descendants / processExited / inFlight`。
  - `src/utility/executor/task-executor.ts:1220` 只用 `isConfirmedStop(stopForDecision)` 分流；未确认分支在 1241 置 `needs_you`、1269 提前 return，但 `finally`（1345-1361）仍无条件调用 `finishExecutorWorkerCollaboration` → `closeWorkerScope`。
  - `src/utility/db/worker-collaboration.ts:679-704`：`closeWorkerScope` 无条件把所有 held 租约置为 `released`。
  - `src/utility/db/worker-collaboration.ts:840-845`：`claimWorkerResourceLease` 先清理过期 held 租约，其他 Worker 可在 TTL 到期后接管，即使停止未确认。
- **P0-03：停止已确认但外部操作仍在途（inFlight=pending）仍被当作安全释放**
  - `src/utility/agent-session/service.ts:1692-1710`：`performStopRun` 在 `settleTimeoutMs` 超时后返回 `inFlight: 'pending'`，同时 `confirmed: isConfirmedStop(stop)` 可为 `true`；旧 `isConfirmedStop` 忽略 `inFlight`，执行器会按已停止把 Task 回退 `todo` 并在 finally 释放租约。

## 2. 改了什么

1. **停止结果四类处置判定**（`src/utility/agent-session/stop-result.ts`）
   - 新增 `AgentRunStopDisposition = 'confirmed' | 'isolated' | 'in_flight' | 'unconfirmed'`、`classifyAgentRunStop`、`mustHoldResourcesForRunStop`（66-124 行）。
   - `unconfirmed`：`!confirmed`、outcome 非 stopped/cancelled、`descendants === 'unknown'`、`root_turn + turn_cancel` 且后代未 `released`、`process_tree` 未确认退出（`processExited === false` 或无隔离/退出确认）、`session_close` 且 `descendants === 'not_verified'`。
   - `in_flight`：已确认停止但 `inFlight === 'pending'`。
   - `isolated`：`process_tree` 且 `descendants isolated/released` 或 `processExited === true`。
   - `isConfirmedStop` 改为基于分类（`confirmed/isolated` 才 true）。
   - 保留既有 `local_close/none + descendants:not_verified` 的确认口径以兼容既有本地关闭契约。
   - 新增导出 `UNRESOLVED_STOP_BLOCK_PREFIXES` 与 `isUnresolvedStopBlockReason`，供执行器守卫与人工对账共用。

2. **执行器停止分支与入口守卫**（`src/utility/executor/task-executor.ts`）
   - 入口新增停止阻断守卫（701-711 行）：任务为 `needs_you` 且 `blockedReason` 以停止阻断前缀开头，或存在按 taskId 查询到的停止阻断租约时，拒绝重新派工（抛错包含“阻断重新派工”）。
   - 停止分支改用 `classifyAgentRunStop`（1242 行）；`unconfirmed/in_flight` 时：
     - 任务进入 `needs_you`，阻塞原因分别写“停止未确认（outcome）”/“在途操作未结算（outcome）”；
     - 审计 `run_stop_unconfirmed` 增加 `stopDisposition`、`resourcesHeld`；
     - 调用 `holdExecutorWorkerCollaborationForStop` 给现有 held 租约打释放阻断并记录活动；
     - `finally` 中不再调用 `finishExecutorWorkerCollaboration`/关闭 scope，保持 scope active，仅记日志（1400-1404 行）。
   - 旧 CLI 执行器（无 NativeAgentSessionPort）的合成取消结果从 `scope:root_turn + mechanism:turn_cancel` 修正为 `scope:session + mechanism:local_close`（一次性外部进程本地取消，无常驻会话子树），保持既有取消测试行为不被收紧规则误伤。

3. **现有资源租约增加“释放阻断”列（不新增资源系统/表/状态机）**
   - `src/shared/worker-collaboration-contracts.ts`：新增错误码 `WORKER_STOP_RECONCILIATION_REQUIRED`；`WorkerResourceLease` 增加 `releaseBlockedReason/releaseBlockedAt`；`WorkerLeaseConflict` 增加可选 `releaseBlockedReason`。
   - `src/utility/db/schema.ts`：`SCHEMA_VERSION = 38`；新增 v38 迁移 `worker_lease_stop_gate_v38`（1986-1994 行）为 `collab_resource_leases` 增加 `release_blocked_reason / release_blocked_at` 两列；升级前备份列表追加 `worker-lease-stop-gate-v38`。
   - `src/utility/db/worker-collaboration.ts`：
     - `leaseFromRow` 读取新列；
     - `closeWorkerScope` 遇到 held + blocked 租约抛 `WORKER_STOP_RECONCILIATION_REQUIRED`；
     - `claimWorkerResourceLease` 过期清理排除 blocked 租约（855-860 行），TTL 到期也不能被其他 Worker 接管；
     - `renewWorkerResourceLease` / `releaseWorkerResourceLease` 对 blocked 租约返回失败，不自动置过期/释放；
     - 新增 `blockWorkerScopeLeaseRelease`（989 行）、`reconcileStopBlockedWorkerScope`（1013 行）、`listStopBlockedWorkerLeases`（1070 行）。

4. **协作 wiring 的停止 hold 与人工对账**
   - `src/utility/db/worker-collaboration-wiring.ts`：
     - 新增活动动作 `SCOPE_STOP_HELD / SCOPE_RECONCILED`；
     - `holdExecutorWorkerCollaborationForStop`（489 行）：阻断租约释放并写活动日志；
     - `reconcileStopBlockedExecutorCollaboration`（521 行）：显式人工对账入口，释放租约、关闭 scope（cancelled），并清除该任务上由停止守卫写入的 `blockedReason`（仅人工调用；不自动重新派工）；
     - `WORKER_LEASE_BUSY` 文案在 holder 被阻断时提示“须人工核实后对账，不能等待过期自动接管”。

5. **测试**
   - 新增 `src/utility/__tests__/rel-10-stop-resource-boundary.test.ts`（3 个用例，见第 4 节映射）。
   - 新增 `src/utility/__tests__/db-migration-v38.test.ts`（2 个用例：v37→v38 升级/备份/既有租约保留/重跑幂等；注入失败回滚与修复后升级）。
   - 既有测试仅同步硬编码 schema 版本 `37 → 38`/迁移列表追加 38，以及 `db-migration-v35.test.ts` 的严格列清单加入 v38 两列；没有删除或放宽任何断言。

## 3. 没改什么 / 取舍与残留风险

- 未新增资源管理系统、资源表、独立状态机或新调度器；只复用现有 WorkerScope、Lease、Fence、StopResult，增加两列释放阻断标记与显式对账 API。
- 未新增 UI/IPC 入口，人工对账通过 `reconcileStopBlockedExecutorCollaboration`（utility API）完成；重启后没有后台扫描/弹窗提示，阻断在下一次派工、租约领取或人工对账路径生效。
- 旧 CLI 一次性执行器（无 NativeAgentSessionPort）的取消仍按 `local_close` 确认处理，以保持既有取消契约；真实 `runStructuredCli` 的 1.5s kill fallback 定时器可能在未确认子进程退出前就拒绝，这一既有风险不在本次 P0 范围内处理。
- 宿主仍信任驱动上报的 `confirmed/inFlight/descendants`；若驱动错误上报，宿主无法独立核查第三方副作用，需人工对账确认。
- 浏览器 Grant/MCP 凭据的停止撤销沿用现有 `stopRun` 路径，本次未新增额外撤销点。
- 阻断仅覆盖创建了 Worker collaboration 的执行；无 collaboration 的任务仍有持久化 Task 级 `needs_you + blockedReason` 阻断重新派工。

## 4. 四条必须成立规则的代码/测试映射

1. **停止请求不等于停止成功**
   - 代码：`stop-result.ts:73-124`（只有 `confirmed` 且 outcome 为 stopped/cancelled 才可能确认，timeout/failed/unknown 直接 unconfirmed）；`task-executor.ts:1242-1255`（按四类处置分流）；`stopTaskRun/cancelTaskRun` 只发起请求并等待 stop 结果。
   - 测试：`rel-10-stop-resource-boundary.test.ts:228`（分类单测覆盖 timeout/failed/unknown/descendants unknown/processExited=false）；既有 `native-session-executor.test.ts` 的停止未确认用例。
   - 未保证：旧 CLI 合成取消（`local_close`）及驱动自报 `confirmed` 的直接信任。
2. **停止成功不等于外部操作已结算**
   - 代码：`stop-result.ts:78`（`inFlight === 'pending'` → `in_flight`）；`task-executor.ts:1242-1315`（`in_flight` 与 unconfirmed 同样阻断，不释放、不回退 todo，摘要写“在途操作未结算”）。
   - 测试：`rel-10-stop-resource-boundary.test.ts:456`（service 返回 confirmed=true 但 settleTimeout 后 `inFlight:pending`，任务 needs_you、scope active、lease held+blocked）；迁移测试 `db-migration-v38.test.ts`。
   - 未保证：无法直接观测第三方系统是否仍有在途请求，需人工对账确认后显式释放。
3. **停止未知时撤销新操作权限，但危险资源不得重新分配给其他 Worker**
   - 代码：停止未知/在途未结算时 Task → `needs_you` + 持久化 `blockedReason`（`task-executor.ts:1290-1305`）；入口守卫 `hasUnresolvedStopBlock` 与 `listStopBlockedWorkerLeases`（`task-executor.ts:701-710`）；`holdExecutorWorkerCollaborationForStop` 打阻断且 finally 保持 scope active（`task-executor.ts:1259-1275, 1400-1404`，`worker-collaboration-wiring.ts:489`）；`closeWorkerScope` 拒绝关闭（`worker-collaboration.ts:694-703`）；`claimWorkerResourceLease` 过期清理排除 blocked（855-860 行）；renew/release 拒绝（935-975 行）；`WORKER_LEASE_BUSY` 提示人工对账（wiring 210-215 行）；人工对账入口（`wiring.ts:521`）。
   - 测试：`rel-10-stop-resource-boundary.test.ts:299`（停止未确认后同任务重派被拒；TTL 过期后另一任务仍 WORKER_LEASE_BUSY 且未调用模型；显式对账后才释放并允许其他任务成功）。
   - 未保证：无 UI/IPC 对账入口；浏览器/MCP 撤销沿用既有路径未新增审计。
4. **应用重启后，未确认停止的 Run 仍需对账，不能因内存状态丢失自动恢复派工**
   - 代码：任务 `needs_you + blockedReason` 落 SQLite（Task 表持久化字段）；WorkerScope 保持 active；租约 blocked 标记持久化在 `collab_resource_leases.release_blocked_reason / release_blocked_at`（v38 迁移，`schema.ts:1986-1994`，`leaseFromRow` 读取）；入口守卫每次执行都从 DB 查询，不依赖内存 `stopBlockedSessions`。
   - 测试：`rel-10-stop-resource-boundary.test.ts:299` 中关闭服务与数据库、重新打开同一 SQLite 文件：重启后同任务仍被“阻断重新派工”拒绝；另一 Worker 在 TTL 过期后仍被 WORKER_LEASE_BUSY 拦截；重启后人工对账释放租约并清除任务阻断标记，另一任务成功交付。`db-migration-v38.test.ts` 验证旧租约升级保留、备份、幂等与失败回滚。
   - 未保证：没有启动时后台对账任务/提示，仅在下一次派工或人工对账时拦截与处理。

## 5. 实际运行命令与结果

- 类型检查（在工作树根目录，因本机 pnpm 在 worktree 报 ERR_PNPM_UNSAFE_MODULES_DIR，使用主仓 node_modules junction 直调）：
  - `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json` → exit 0
  - `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json` → exit 0
- 受影响定向回归（26 个测试文件，143 个用例）：
  - 命令：`node node_modules/vitest/vitest.mjs run <下列 26 个文件>` → **26 files passed / 143 tests passed，exit 0**
  - 文件：`rel-10-stop-resource-boundary`、`db-migration-v38`、`db-migration-v23/29/30/31/32/33/34/35/36/37`、`runtime-executor-integration`、`native-session-executor`、`agent-session-cancel`、`browser-research`、`core-03-generic-executor`、`r4-aa08-collaboration`、`r4-aa08-executor-wiring`、`rel-07-usage-budget`、`ade-db-maintenance`、`agent-session-store`、`bot-manager-cost`、`contract-v12-v14`、`core-02-profile-planner`、`manager-task-contract`
- 未运行全量回归：本机 C 盘当时仅约 878MB 可用（预期约 2.5GB），为避免写满磁盘未执行 `pnpm test` 全量；已对上列所有受影响文件和类型检查完整验证。
- 说明：`ade-db-maintenance.test.ts` 在 Windows 上因 Git `core.autocrlf=true` 检出 CRLF，触发既有 Vite/vite-node 对 `scripts/ade-db-maintenance.mjs` shebang 转换问题（`SyntaxError: Invalid or unexpected token`），该问题在基线 a887248 即存在且与本次改动无关。验证时仅临时把该脚本工作区副本规范为 LF 后运行通过，随后已 `git checkout -- scripts/ade-db-maintenance.mjs` 还原，未提交任何脚本改动。
