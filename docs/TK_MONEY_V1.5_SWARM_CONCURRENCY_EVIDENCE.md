# 蜂群调度 包 B：有界并发 证据文档

## 1. 基线与提交

- 基线：`a0b9072`（`origin/dev` `25666e8` + 规格 `docs/TK_MONEY_V1.5_SWARM_SCHEDULING_SPEC_V0.1.md` V0.2）。
- 分支：`feat/v1.5-swarm-concurrency`。
- 提交：
  - `c35c458` feat(v1.5): run independent plain tasks in a bounded sliding window
  - 证据文档提交见本文件所在提交。
- 说明：本包原定由并行工人完成；工人开工后撞上运行时周限额，只留下未提交的设置层开头。剩余实现、用例、验证与变异由集成方按同一任务书完成。
- **B1 逐字基线**：`v1.5-swarm-concurrency.test.ts` 的 B1 用例在循环重写**之前**、在未改动的 `a0b9072` 树上先写好并跑通（把 `runTask` 调用序列与全部消息的 kind/taskId/text 写死），重写后再跑仍逐字相同。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/workflow.ts` | 调度段重写为滑动窗口；`WorkflowLoopContext.onTaskStarted(taskId)` / `onTaskFinished(taskId)`；`taskMutexKey`、`pickNextReadyTask`、`RunningTask` / `TaskOutcome`、`waitForNextSettled` / `reap` / `drainRunning`；结果分类与项目级停止（`noteProjectLevelFailure`）；卡额度只限卡；结束后 `waitingOnHuman || hasOpenHumanItems` |
| `src/utility/bot/dispatch-stop.ts`（新） | `MAX_CONSECUTIVE_FAILED_TASKS = 3`、`isRuntimeUnavailableFailure`、`latestBudgetClassGuardrailBlock`（读最新一条 `guardrail_check` 审计）、`isConsecutiveFailureTrip` |
| `src/utility/bot/runtime.ts` | `ProjectWorkflowState.activeTaskIds: Set<string>`（保持启动顺序）；`onTaskStarted` / `onTaskFinished` 增删集合；`pauseProject` 取消集合里每个任务的在跑 Run；`resolveWorkflowState` 返回 `activeTaskId`（最早开始的）+ `activeTaskIds`；`status` 带 `activeTaskIds` |
| `src/shared/contracts.ts` | `BotStatus.activeTaskIds: string[]` |
| `src/shared/manager-contracts.ts` | `ManagerPolicy.maxConcurrentTaskRuns?: number`；`DEFAULT_MANAGER_POLICY` 带 `maxConcurrentTaskRuns: 1` |
| `src/utility/db/manager-policy.ts` | `DEFAULT_MAX_CONCURRENT_TASK_RUNS = 2`、`MIN/MAX`、`normalizeMaxConcurrentTaskRuns`（取整；非有限数按默认；夹 1–8）；`defaultManagerPolicy()` 带 2；`minimalPermissionSettings()` 带 1；`parseSettings` 缺键读 2；`updateManagerSettings` 写回前夹取 |
| `src/utility/bot/manager-policy.ts` | `mergePolicy` 带 `maxConcurrentTaskRuns`（与持久化读取同一夹取规则） |
| `src/utility/bot/manager-settings-service.ts` | 策略补丁 zod 加 `maxConcurrentTaskRuns: limitPatch`（`int().nonnegative()`，越界不在这里拒，读取方夹取） |
| `src/renderer/src/lib/manager-settings-helpers.ts` | `MANAGER_LIMIT_META.maxConcurrentTaskRuns`、`effectiveMaxConcurrentTaskRuns`、`formatManagerConcurrency`、`ManagerSettingsDraft.maxConcurrentTaskRuns`、`managerDraftFromSettings`、`buildManagerSettingsPatch`、`describeManagerDraftChanges` 加并发行 |
| `src/renderer/src/components/settings/ManagerSettingsSection.tsx` | 第三个数字输入项（1–8，`data-testid="manager-max-concurrent-runs"`，提示「同时执行的正式任务数；1 表示逐个执行」）；授权摘要加并发上限 |
| `src/utility/guardrails/guardrail-engine.ts` | 导出 `GUARDRAIL_BUDGET_REASONS` 与 `isBudgetClassGuardrailBlock`；四处预算类文案改用同一组常量 |
| `src/utility/executor/task-executor.ts` | 导出 `RUNTIME_UNAVAILABLE_ERROR_PREFIX = 'RUNTIME_UNAVAILABLE'`，引擎不可用抛错改用它拼 |
| `src/utility/__tests__/v1.5-swarm-concurrency.test.ts`（新） | B1–B15（22 条） |
| `src/utility/__tests__/bot-runtime.test.ts` | 改写 2 条既有用例；1 条既有用例的等待条件加 `state !== 'running'`（见 §5） |
| `src/utility/__tests__/v1.5-manager-defaults.test.ts` | B4 的 `DEFAULT_MANAGER_POLICY` 形状补 `maxConcurrentTaskRuns: 1`；`minimalPolicy()` 注释 |
| `src/renderer/src/lib/__tests__/manager-defaults-ui.test.ts` | 快照形状补字段 + 断言补充 + 新增 F 组 3 条（并发上限界面） |
| `src/renderer/src/store/bot-sync.test.ts`、`bot-send-reconcile.test.ts`、`bot-input-queue.test.ts`、`live-turn-hide.test.ts` | 状态 mock 补 `activeTaskIds: []` |

## 3. 规格 §5 各条的落点

- **§5.1 滑动窗口**：`runWorkflowLoop` 的 `while (true)` 主体重写。`running: Map<string, RunningTask>`、`attemptedFailures`、`stopDispatchReason`、`failedTaskIds`；`launch` 把 `ctx.runTask` 包成永不以异常结束的 `TaskOutcome`（`returned` / `threw`）；填窗口 `while (running.size < maxConcurrent)`；`waitForNextSettled`（`Promise.race`）→ `reap`（移出集合并调 `onTaskFinished`）→ 暂停检查 → 处理结果；循环任何返回前在跑任务都已结束（`drainRunning`）；工作流启动、待验收指引、循环之后的三段门卡/发布审批/等待清单/报告照旧。
- **§5.2 结果分类与停止派发**：`done` 完成（清零 `failedTaskIds`）；`review` 下一步发指引；`needs_you`/`failed` 任务级（事件 + 卡额度内，`failedTaskIds` +1）；`run.status === 'cancelled'`（项目未暂停）任务级（不处理、不计数，本轮不再挑它）；`threw` 一般 → 任务级 + `attemptedFailures` + `failedTaskIds`；`threw` 且原因以 `RUNTIME_UNAVAILABLE` 开头 → 项目级；费用闸预算类（`threw` 的报错文本或 `needs_you`/`failed` 的 blockedReason + 最新 `guardrail_check` 审计）→ 项目级；`failedTaskIds.size >= 3` → 项目级熔断；项目暂停 → 等在跑结束、不处理结果、直接返回 `{ waitingOnHuman: true, completedCount }`。停止派发只是不再填窗口，在跑任务的结果照常处理。卡额度（3）只限卡，不再停整轮；待验收指引卡额度用完不标已指引、退出条件 `hasPointableReview` 把额度算进去，不空转。
- **§5.3 并发上限**：`ManagerPolicy.maxConcurrentTaskRuns?`；`defaultManagerPolicy()` = 2；`DEFAULT_MANAGER_POLICY` 与 `minimalPermissionSettings()` = 1；`normalizeMaxConcurrentTaskRuns` 取整/非有限数按默认/夹 1–8；`getManagerSettings` 缺键读 2、损坏记录回落 1；循环开始时 `Math.max(1, getManagerSettings(...).policy.maxConcurrentTaskRuns ?? 1)` 读一次。界面第三个数字输入项 + 草稿/补丁/差异行。
- **§5.4 在跑集合**：`WorkflowLoopContext` 两个回调；`ProjectWorkflowState.activeTaskIds` 为 `Set`；`pauseProject` 对集合里每个任务找 `running` 的 Run 调 `cancelTaskRun`；`BotStatus.activeTaskId` 取 `activeTaskIds[0] ?? null`、新增 `activeTaskIds`；渲染层读取单字段未动，四个 store 测试 mock 补字段。
- **§5.5 互斥键**：`taskMutexKey(task) = task.accountTrackId ? 'account:<id>' : null`；`pickNextReadyTask` 排除与在跑任务同键的任务；无账号轨道的任务没有键。调度器不加会话/工作区锁（每运行一份隔离见 §1.5 的读代码结论，B15 钉住运行目录不同）。
- **§5.6 预算与原子性**：`guardrail-engine.ts` 导出 `GUARDRAIL_BUDGET_REASONS`（zero / unauthorized / insufficientPrefix / unreconciled）与 `isBudgetClassGuardrailBlock`（含 `approvalKind === 'budget_override'`）；四处文案改引用常量，文案只定义一次。`dispatch-stop.ts` 的 `latestBudgetClassGuardrailBlock` 读这个任务最新一条 `guardrail_check` 审计（`listAuditLogs(store, projectId, 50, taskId)` 按时间倒序，`decision` 为 `blocked` / `needs_you`，metadata 取 `approvalKind`）。`task-executor.ts` 的 `RUNTIME_UNAVAILABLE_ERROR_PREFIX`。
- **§5.7 领取与重入**：循环窗口不依赖「先查后领」；`wf.running` 重入闸未动。

## 4. §7 B1–B15 用例对照（`src/utility/__tests__/v1.5-swarm-concurrency.test.ts`，22 条）

| 编号 | 用例 | 要点 |
|---|---|---|
| B1 | 两个独立任务 + 一个依赖任务 + 一个待验收任务：runTask 调用序列与消息序列与改动前相同 | 并发上限 1；`started` 序列、`result`、消息 kind/taskId 序列与 5 条消息全文逐字断言（改动前先在旧循环上跑通） |
| B2 | 两个无依赖任务同时启动（第一个还没结束时第二个已启动）；第三个要等空位 | 延迟承诺证明：flush 后 `started == [a, b]`；放行 a 后 c 才启动；完成顺序与进度消息 [a, b, c] |
| B3 | 默认 2；夹取范围（0 → 1、10 → 8、非有限数 → 默认）；旧记录缺键读默认；最小权限基底为 1 | 新项目默认 2；`setConcurrency` 的 0/10/2.9/NaN/Infinity/5 逐一断言；手写旧记录缺键读 2；损坏记录 / 项目不存在 → 1；`DEFAULT_MANAGER_POLICY.maxConcurrentTaskRuns === 1` |
| B3 | 项目各自读取；循环开始时读一次设置（中途改不生效） | 两个项目独立；本轮读一次，跑的中途改 1→2 不改变本轮 |
| B4 | 任务 A 失败后：无关的 C、D 照常完成，依赖 A 的 B 不启动，在跑的跑完照发进度，waitingOnHuman 为真 | 窗口 2：a、c 启动；a 失败后窗口空位照常填 d（若把普通失败当项目级则 d 不启动）；b（依赖 a）始终不启动；进度 [c, d]；报告无「提前停止」 |
| B5 | 两个在跑时取消请求到来：循环等在跑的都结束再返回，不处理结果、不发卡 | `isCancelled` 翻转后放行两个任务；`onTaskFinished` 两个都报；零 progress/needs_you |
| B5 | 运行时暂停：两个在跑任务各自的 Run 都收到取消请求（停止阻断事实落库），循环在它们结束后返回 | 真实 `BotRuntime` + `pause`；`activeTaskIds` 先有两个；两个 `agent_runs` 的 `stopBlockedReason` 非空；放行后零进度/卡 |
| B6 | 只停那一个，另一个继续到结束，循环继续派发 | a 以 `run.status='cancelled'` + 任务 cancelled 收场 → c 补位启动；b、c 完成；a 无卡；进度 [b, c] |
| B7 | RUNTIME_UNAVAILABLE 抛错后不再起新任务；在跑的跑完；报告写明原因 | 窗口 2：a 抛 `RUNTIME_UNAVAILABLE：…`，b 在跑、c 不启动；b 完成；报告含「提前停止」「Runtime 不可用」「RUNTIME_UNAVAILABLE」 |
| B8 | activeTaskIds 列出全部在跑任务（保持启动顺序），activeTaskId 是最早开始的；任务结束后从集合移除 | 真实 `BotRuntime`：`[a, b]` → `activeTaskId === a` → 放行 a 后 `[b]`/`b` → 放行 b 后 `[]`/`null`/`idle` |
| B9 | 同一轮里在跑的任务不会被再次挑中（任务状态还没流转也不重挑） | 假 runner 放行前不改任务状态（仍是 todo）：`started` 始终只有一个 a |
| B9 | 抛错收场、仍是待办的任务本轮不再挑；下一轮可以再挑 | a 抛普通错（仍 todo）后本轮 `started` 不出现第二次 a；下一轮再挑到 a 并完成 |
| B9 | 两个运行同时认领同一个任务只成功一次（真实领取围栏） | 真实 `runTaskExecutor` 两次并发：一次 fulfilled、一次 rejected，CLI 调用 1 次，无残留 running Run |
| B10 | 后台工作流启动不占窗口：同一轮里普通任务照常并发派出 | 真实 `parseProposedExecution` 工作流契约 + `startWorkflow` 桩返回 `workflow_accepted`：启动消息发出，同轮普通任务 a、b 并发派出，两者完成 |
| B11 | 同账号的两个任务不同时跑，一个结束后另一个才启动；没有账号轨道的任务不受影响 | 账号任务 x、y + 无账号 z：`started == [x, z]`；放行 x 后 y 才启动 |
| B12 | 三个不同的任务连续失败 → 停止派发；第四个不启动，报告写明原因 | 并发 1：a、b、c 全失败 → 停止；d 不启动；报告含「连续 3 个任务失败」 |
| B12 | 中间有一个成功 → 计数清零、继续派发 | a 败、b 成、c 败、d 败、e 成：e 照常派发，无「提前停止」 |
| B12 | 两个不同任务失败还不到阈值，第三个不同任务失败才熔断 | 并发 1：a、b 失败后 c 照常启动；c 失败后 d 不启动 |
| B13 | 三项之后不再发卡：事件照记、派发照常；报告不再写「暂停自动推进」 | 失败与成功交替（不触发熔断）：3 张卡、4 个失败任务都有 `task_failed` 事件、8 个任务全部派发、报告无「暂停自动推进」「提前停止」 |
| B14 | 走真实费用闸产生一条预算类拒绝的审计：停止派发新任务，报告写明原因 | `setProductionBudget(0, 0)` + 真实 `GuardrailEngine.check`（带 `productionCharge`）→ `blocked` 审计；循环读审计判项目级；b 不启动；报告含「提前停止」「预算类拦截」「生产预算为 0」 |
| B15 | 两个并发任务各自在自己的运行目录里执行（真实执行器 + 假 CLI） | 真实 `runTaskExecutor` + 假 CLI：`maxInFlight === 2`；两个 Run id 不同、`dataDir/runs/<runId>` 都存在且不同；两任务到 review |

## 5. 改动的既有用例逐条清单

| 文件 | 用例 | 原来断言什么 | 现在断言什么 | 为什么必须改 |
|---|---|---|---|---|
| `bot-runtime.test.ts` | 「stops with a report when the same task fails twice in a row」→「counts a repeated failure of the same task as a task-level failure without stopping the round」 | `failureCounts` 预置 1，再失败一次 → 报告含「连续失败 2 次」 | `failureCounts` 增到 2；发卡；报告**不**含「提前停止」「连续失败」 | 规格 §5.2：同一任务再次失败是任务级结果，不再有「同一任务连续失败」停止规则；熔断按「连续 3 个不同任务」算，这个场景不触发 |
| `bot-runtime.test.ts` | 「stops after more than three tasks need the human in one run」→「posts at most three cards per run and leaves the remaining review pointers for the next round」 | 4 个待验收任务 → 只发 3 张卡、报告含「暂停自动推进」 | 3 张卡、有一项没卡；报告不含「暂停自动推进」、含「本轮有 3 项任务需要你处理」；再跑一轮不挂起、`completedCount` 0 | 规格 §5.2：卡额度只是不再发卡，不再停整轮 |
| `bot-runtime.test.ts` | 「rerun_task moves the task back to todo and restarts the workflow」 | `waitUntil(() => task.status === 'done')` 后立刻断言 `state === 'idle'` | 等待条件加 `&& bot.status(projectId).state !== 'running'`，断言不变 | 新窗口在结果落库到循环收尾之间多几个微任务；`waitUntil` 第一次检查就为真时不再让出事件循环，原断言会读到收尾前的 `running`。不是放宽：仍断言 `idle` |
| `v1.5-manager-defaults.test.ts` | B4「DEFAULT_MANAGER_POLICY 仍是全关与 0；resolveManagerPolicy 对不存在的项目返回最小权限」 | `toEqual` 六个字段 | `toEqual` 七字段（加 `maxConcurrentTaskRuns: 1`） | 规格 §5.3：最小权限基底带并发上限 1 |
| `v1.5-manager-defaults.test.ts` | `minimalPolicy()` 夹具 | — | 注释说明 `maxConcurrentTaskRuns` 随基底为 1（值由 `...DEFAULT_MANAGER_POLICY` 带出） | 同上 |
| `manager-defaults-ui.test.ts` | `defaultSnapshot()`、A2 草稿断言、E3 视图断言 | 默认快照无并发字段 | 补 `maxConcurrentTaskRuns: 2`；A2 断言草稿值为 `'2'`；E3 断言 `data-testid="manager-max-concurrent-runs"`、`value="2"`、`同时执行 2 个`、impact 文案；新增 F 组 3 条 | 规格 §5.3：界面加第三项 + 钉策略形状的用例补字段 |
| `bot-sync.test.ts`、`bot-send-reconcile.test.ts`、`bot-input-queue.test.ts`、`live-turn-hide.test.ts` | 状态 mock | 无 `activeTaskIds` | 补 `activeTaskIds: []`（及 `bot-input-queue` 的 `statusImpl` 返回类型） | 规格 §5.4：`BotStatus.activeTaskIds` 为必填新字段 |

| `v15-05d-d5-b-review-fixes.test.ts` | `setupStoppingScenario` 夹具（B-R01–B-R05、B-R12–B-R13 等 19 条） | 两个就绪任务（first P0、second P1），默认并发下只启动 first 并断言 `calls === [first]` | 夹具里把项目并发上限显式设为 1（`updateManagerSettings(..., { policy: { maxConcurrentTaskRuns: 1 } })`）；**一条断言都没改** | 这些用例钉的是暂停/恢复/停止阻断的状态机，断言只在逐个执行下成立（规格 §5.9 明确允许显式设成 1 保留断言）；并发默认 2 会让 second 也被派出 |
| `v15-05d-d5-e-review-fixes.test.ts` | #7「projectBotMessagesToTeam 发变更提示，bot.act 后续消息与 regeneratePlanFromPrompt 自动投影到群」 | 确认计划后紧接着 `bot.regeneratePlan`，隐含「循环已在 `bot.act` 的微任务链里收尾」 | 在 `regeneratePlan` 前加 `await vi.waitFor(() => { expect(bot.status(pid).state).not.toBe('running') })`；其余断言不变 | 新窗口每处理一个结果多几个微任务，`bot.act` 返回时循环还在跑，`regeneratePlan` 撞上「当前已有执行中的计划，请等本轮任务完成…」 |
| `v15-05d-d5-e01-project-team.test.ts` | T02「v47 前旧库升级与二次打开…」 | 确认待确认计划后立刻记 `botMessagesAfterConfirm = tableCount(upgraded, 'bot_messages', pid)` 并断言点击已执行卡片不新增消息；隐含循环已写完进度/报告消息 | 在记 `botMessagesAfterConfirm` 前同样等 `bot.status(pid).state !== 'running'`；其余断言不变（预期 count 6→8 变回 6） | 同上：确认后循环晚几个微任务写完 2 条消息，快照取早了 |

无删除的既有用例。

**原样通过、一字未改的既有用例**（证明成功路径逐字不变）：`bot-runtime.test.ts`「runs ready tasks one at a time and posts progress + final report」、`posts a needs_you card on failure without auto-retrying`、`does not auto-accept review tasks…`、`leaves review tasks without dependents…`、`prepares publish gates…`、`points out a manual-only task…`；`core-01-gates`、`core-03-generic-executor`、`v15-05d-d2-workflow-start`、`v15-05d-d5-a06-claim-race`、`v15-05d-d5-a07`、`v15-05d-plan-entry-points`、`v1.5-plan-auto-confirm`、`v1.5-host-policy-defaults`、`bot-manager-events`、`manager-events` 等直接跑循环的用例全部未改（这些用例的项目走产品默认并发 2，没有把上限设成 1）。

## 6. 既有原子性 / 隔离用例的引用（B9、B15 不重复造）

- 认领原子（既有）：`v15-05d-d5-a06-claim-race.test.ts`「自动 Project Loop 领取：先改边则旧领取失败，不调用模型也不留下活动 Run」等；B9 另加一条直接的两次并发真实 `runTaskExecutor` 认领。
- 预占 check+reserve 原子（既有）：`core-06-actual-costs.test.ts`「项目日/月、SKU 日、账号日预算都计入对应预占；check 与 reserveProduction 同规则且连续预占不可越限」（`reserveProduction` 在同一事务里重跑 `check` 再插入预占，见规格 §1.5）。
- 会话按运行隔离（既有）：`agent-session-run-ownership.test.ts`「gives different runs their own root sessions instead of colliding on project/role/runtime/surface」「concurrent openForRun for the same run creates only one root session and one link」。
- 运行目录隔离：B15（两条并发任务的 Run 目录不同且都存在）。

## 7. 验证命令与结果（实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck        → 通过（node + web）
pnpm test v1.5-swarm-concurrency bot-runtime v15-05d-d2-workflow-start v15-05d-d5-a06-claim-race v15-05d-d5-a07 v15-05d-plan-entry-points v1.5-plan-auto-confirm v1.5-host-policy-defaults bot-manager-events manager-events core-03-generic-executor core-01-gates v1.5-manager-defaults manager-settings manager-defaults-ui bot-sync bot-send-reconcile bot-input-queue live-turn-hide MentionPicker guardrail cost-reservation
                          → Test Files 26 passed (26)，Tests 407 passed (407)
pnpm run build            → 通过（rc=0）
git diff --check          → 干净
```

另：B3 设置的界面用例在 `manager-defaults-ui.test.ts`（F 组 3 条）与 `manager-settings.test.ts`（既有，未改）里；两者的定向都包含在上面的命令里。

### 集成树全量回归（2026-12-26，实测）

在冻结的集成树上带磁盘守护跑 `pnpm test`（`650b229`）：**Test Files 390 passed | 4 skipped (394)；Tests 3845 passed | 8 skipped (3853)；0 失败；1227 秒**。

- 跳过的 8 条：`real-d5e-runtime-acceptance` 2、`real-machine-adapter-probe`、`real-machine-dsh02-ade-mcp`、`real-manager-orchestrator-acceptance`、`executor-and-versioning`、`process-tree-async` 各 1（与基线 7 条相同），另 1 条是 `dsh-headless-acceptance` 里依赖 `<repoRoot>/resources/dsh-runtime/manifest.json` 的真运行时用例——集成工作树没有链 `resources` 所以被跳过，临时链上主检出 `resources` 后该文件 11/11 通过（链已移除）。
- 首轮全量（`1ca2976`）8 条失败已全部处理：6 条是包 B 规则/时序引出的既有测试（§5 新增三行，`650b229` 适配）、2 条是 `runtime-cli-lifecycle` 在高负载下 5 秒超时（隔离 15 条全过，每条约 2.6 秒，与改动无关）。

## 8. 变异检查（独立变异，MB1–MB10；均在提交后的树上做：备份 → 改 → 跑 → 拷回 → 比对 md5）

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| MB1 | 并发上限恒为 1（`maxConcurrent = 1`） | B2 |
| MB2 | 不设上限（`while (true)` 填窗口） | B2 |
| MB3 | 判为项目级后仍起新任务（填窗口不看 `stopDispatchReason`） | B7 |
| MB4 | 普通失败（`needs_you`/`failed`）被当成项目级停止 | B4 |
| MB5 | 暂停只取消集合里第一个任务的 Run（`.slice(0, 1)`） | B5「运行时暂停」 |
| MB6 | 产品默认写错（`DEFAULT_MAX_CONCURRENT_TASK_RUNS = 1`） | B3 |
| MB6b | 最小权限基底写成 2（`DEFAULT_MANAGER_POLICY.maxConcurrentTaskRuns: 2`） | B3 |
| MB7 | 结束回调不报（`onTaskFinished` 不调） | B8 |
| MB8 | 读取时不夹取范围（`normalizeMaxConcurrentTaskRuns` 只取整） | B3 |
| MB9 | 不排除同互斥键的任务（`return true`） | B11 |
| MB10 | 卡额度用完就停止派发（失败分支额度用完 `break` 并写「暂停自动推进」） | B13 |

全部被抓到；每轮之后文件已从备份拷回并核对 md5 与原文件一致，工作树最终 `git status` 干净。

## 9. 未验证范围

- **真实引擎并发表现**没有测过（限流、会话数上限、速度）；默认 2 是保守起点，需要真机验收（规格 §10）。
- **两个任务并发时的会话隔离**只有读代码与既有用例（`agent-session-run-ownership.test.ts`）；没有在真实引擎上看过。
- 真机上的 `BotStatus.activeTaskIds` 展示、并发上限设置界面的实际保存路径（`useManagerSettingsStore` → IPC → `manager-settings-service`）只经类型检查与既有 store 测试，没有真机点过；`manager-settings-service` 的 zod 接受了 `maxConcurrentTaskRuns` 但既有 `manager-settings.test.ts` 没有新增一条走 service 的用例。
- 预算类拦截的判定对「走其它执行器的任务」有效；普通文本车道今天触发不到预算类拦截（`forecastOnly: true`，规格 §1.5/§5.6），B14 用带 `productionCharge` 的真实 `check` 产生审计。
- `cli-runner.ts` 的 `realRunRecords` 并发写互相覆盖（只影响徽标显示，未测）。
- 多个项目同时跑时的全局负载没有限制（非目标）。
- 跨进程写竞争（单进程单连接前提，见规格 §11）。
- 全量回归在本机高负载下 `runtime-cli-lifecycle.test.ts` 的 2 条用例曾以「Test timed out in 5000ms」超时（隔离跑 15 条全过、每条约 2.6 秒；该文件是运行时 CLI 探测，不涉及本包改动），归为环境负载；重建集成树后的全量结果见 §7 末尾。

## 10. 解读与待确认

1. **熔断阈值 3**（`MAX_CONSECUTIVE_FAILED_TASKS = 3`）：连续 3 个不同的任务失败、期间没有任务成功；任何 `done` 清零；同一个任务只计一次（`Set`）。「意外结局」（执行返回但任务状态不是 done/review/needs_you/failed/取消）也计入熔断并本轮不再挑它（沿用旧循环「不要空转」的意图，不是项目级）。
2. **引擎不可用直接判项目级**（`RUNTIME_UNAVAILABLE` 开头），不等熔断。
3. **卡额度用完不再停整轮只改主循环**：循环之后的三段门卡与发布审批（`readyWithoutExecutor`）仍按原文用 `humanCardAllowed` + `break` + `stoppedEarlyReason`（规格 §5.2 的「循环之后照旧」）；只有主循环里的待验收指引与失败卡不再停。
4. **单个运行被取消（项目没暂停）**：任务级、不计数，且 `attemptedFailures.add(task.id)`——运行被取消时任务可能还没流转到终态，本轮不再挑它以免原地打转。
5. **`waitingOnHuman` 的最终值**：`waitingOnHuman || hasOpenHumanItems(store, projectId)`（规格 §5.2「或有任务停在 needs_you / failed / review」）；`hasOpenHumanItems` 是 `task-selection.ts` 已有导出，未改那个文件。
6. **待验收指引卡额度**：不跨轮去重是既有口径（每轮 `pointedReviews` 重新开始，同几个待验收任务下一轮仍会各发一张）；本包只做「额度用完这轮不指引、不空转」。没有改这个既有行为。
7. **互斥键**只按 `task.accountTrackId`（`account:<id>`），不看是否挂工单（比执行器的账号租约略宽，规格 §5.5）；同一成员不互斥。
8. **设置写入口的边界**：`updateManagerSettings` 写回前夹取；`manager-settings-service` 的 zod 允许非负整数（越界由读取方夹取）；界面草稿的比较/落盘按同一夹取口径（`effectiveMaxConcurrentTaskRuns`）；非法字符串在界面提示无效、提交给宿主 zod 拒绝。
9. **`DEFAULT_MANAGER_POLICY.maxConcurrentTaskRuns = 1`**：`resolveManagerPolicy` 对不存在的项目返回的最小权限策略因此是 1；`minimalPermissionSettings()` 也显式写 1（没有依赖基底展开）。
10. **「跑的中途改设置下一轮才生效」**：每个不变量在循环开头读一次（B3 用例钉住）。
