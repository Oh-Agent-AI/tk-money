# TK-Money Run ↔ Session 显式归属（最小切片）

- 日期：2026-12-17
- 对应：`SPEC V0.1` EQ-09、§4.2；DSH RFC §4.2 的“宿主 Task/Run → Session 显式归属”
- 状态：**数据/服务归属 + `TaskExecutor` 的 `runtimeMode=native_session` 最小原生委派已落地**；
  通用 Agent Execution Port、统一 Grant/Permission、预算/WorkerScope 仍未接入
- 数据库：`SCHEMA_VERSION = 37`（迁移 `agent_session_run_links_v37`）

## 1. 解决的问题

此前 `AgentSessionService.open()` 只按 `projectId + agentRole + runtimeId + surface + status=active`
复用会话：不同 Task/Run 可能撞进同一个原生会话；`agent_runs` 与 `agent_sessions` 也没有可查询的关联；
`panel`/`bot` 与业务任务会话无法区分用途。本切片先补齐宿主侧的归属与复用规则，不改变
`panel`/`bot` 的现有聊天行为。

## 2. 数据模型（v37）

- `agent_sessions.purpose TEXT NOT NULL DEFAULT 'interactive'`
  - `interactive`：现有 `panel`/`bot` 交互聊天（旧记录迁移后全部为此值）。
  - `task_run`：业务 Run 的根执行会话；只由 Run 归属规则创建和复用。
- `agent_session_run_links`（每个 Run 最多一条根会话链接）：
  - `run_id` 主键、外键 `agent_runs(id)`（级联删除）
  - `session_id` 外键 `agent_sessions(id)`、`task_id` 外键 `tasks(id)`、`project_id` 外键 `projects(id)`
  - 复用校验快照：`input_version`、`configuration_fingerprint`、`work_dir`
  - `created_at`
  - 索引：`session_id`、`task_id`、`project_id`

## 3. 服务 API

### 3.1 `openForRun(input: OpenRunAgentSessionInput): Promise<AgentSession>`

- 输入只有 `runId`（宿主已登记的 AgentRun）与可选的模型/强度、`sessionId` 和三项快照；
  `taskId`、`projectId`、`agentRole`、`runtimeId` 全部从 Run 记录推导，不来自调用方或模型。
- Run 不存在、Task 不存在、Run 绑定的 runtime 不是常驻会话 runtime → 抛错。
- **新 Run（没有已有链接、没传 `sessionId`）**：新建一条 `purpose=task_run` 的根会话（surface 仅沿用默认 `panel`，
  按 purpose 隔离，不进聊天列表、不被 `open()` 复用），并建立链接。默认 `workDir` 取项目目录；
  可显式传 `workDir` / `inputVersion` / `configurationFingerprint`（`inputVersion` 缺省取 `run.inputVersion`）。
- **同一 Run 再次调用**：返回同一条已链接会话，按已保存的 `nativeSessionId` 重新获取驱动；
  若显式传入的 `sessionId` 或任意快照字段与链接不一致 → 抛错；不静默换会话。
- **新 Run 显式续接旧 `task_run` 会话（传 `sessionId`）**：
  - 目标会话必须 `purpose=task_run`，且与 Run 的 project / agentRole / runtimeId 一致；
  - 必须提供完整非空的 `inputVersion` + `configurationFingerprint` + `workDir`；
  - 目标会话的全部既有链接快照都必须与新快照完全一致；
  - 目标会话若仍被另一个 `running` 或 `queued` 的 Run 链接占用 → 拒绝；
  - 任一条件不满足都抛错，不会新建替代会话或降级。
- `getRunSession(runId)`：查询 Run 当前链接的根会话（没有/已删返回 null）。
- `cancelRun(runId)`：经链接定位根会话，只取消它的当前根回合；没有链接/没有活动回合/驱动不支持返回 false
  （边界与 `cancelTurn` 相同：DSH 只停根，不停止后代）。

### 3.2 与交互式会话的隔离

- `open()` 的复用只考虑 `purpose=interactive` 的会话；`listSessionSummaries` 也只返回 interactive。
- `task_run` 会话不走面板首条消息的指路行/历史摘录/原生标题采纳；不传交互式 `onPermission`
  （没答的权限请求按取消处理，fail-closed），直到后续统一 Grant/Permission 切片接管。
- 关闭、取消、恢复、删除、空闲回收等生命周期函数对两类会话共用同一套实现；
  关闭会话仍不改变已登记的产物或验收。

### 3.3 `TaskExecutor` 的最小原生委派（`runtimeMode=native_session`）

- `runtimeMode=native_session` 是**仅宿主可写入**的模式：不在模型可见的 `RUNTIME_MODES` / 生成 Schema
  与提示词枚举里（planner 不能提议、UI 也没有入口），`parseProposedExecution` 会拒绝它；
  `parseTaskExecution`（已落库任务契约）可读。`native_session` 只允许 `mode=agent` + `executorId=generic_agent`。
- 只有绑定了常驻会话 Runtime（`NATIVE_SESSION_RUNTIME_IDS = cli_dsh / cli_mcode / cli_codex / cli_zcode`）
  才能通过 `executionRuntimeGapReason`；其他 Runtime 在执行前得到明确 gap，不会退回一次性 CLI。
- `runTaskExecutor` 必须由调用入口显式传入 `agentSessions`（`openForRun/send/cancelRun`）：
  真实入口（utility RPC、Bot workflow、Review 退回重试）已接线；没有提供时在创建 Run 前拒绝并
  把任务置为 `needs_you`，不会走一次性 CLI 或写假成功 Run。
- 通用执行器的 native 分支：`AgentSessionService.openForRun({ runId, modelOverride, effort, inputVersion,
  configurationFingerprint: workerCheckpointConfigFingerprint(binding, execution), workDir: runWorkDir })`
  → `send(sessionId, prompt, { timeoutMs, outputSchema })`（仍然要求模型返回既有 `GenericDeliverySchema`
  JSON 交付，宿主沿用原有 `verifyDeliveries` / 文件落盘 / 哈希 / Artifact 登记 / 任务转 `review` 流程）；
  模型来自 send 结果的 `modelUsed`。
- 取消：TaskExecutor 的 `AbortSignal` abort（如 `cancelTaskRun`）会监听并调用 `agentSessions.cancelRun(run.id)`
  取消当前根回合；`stopReason=cancelled` 或 abort 都按取消抛出，TaskExecutor 走已有 `cancelled` Run /
  task 回退 `todo` 路径。只停根回合，不宣称停止 DSH 后代。
- 原生路径的结果不直接等于验收：任务只进入 `review`，后续仍由现有 Work Order/验收规则决定。

## 4. 本切片明确不做

- **没有**新增独立的 Agent Execution Port 或重写 TaskExecutor：原生分支仍挂在现有
  `generic_agent` 执行器内部，其余结构化/视频路径不变。
- `native_session` 不是 planner 可选、也没有经过能力护照/隔离验证，不能视为生产可用的原生蜂群路径；
  DSH `session/cancel` 不停止后代、DSH 全树 usage 未知等 blocker 原样保留。
- **没有**校验业务授权、预算、Grant/Lease、输入文件内容或“上次已执行动作”；快照仅覆盖
  `inputVersion` / `configurationFingerprint` / `workDir` 三项宿主文本。
- 没有自动在 Run 结束时关闭/解除链接；链接是审计归属，会话历史保留。
- 没有把 `WorkerScope`/预算用量接到会话；没有子树取消或全树 usage。

## 5. 验证（2026-12-17）

- 新增 [agent-session-run-ownership.test.ts](../src/utility/__tests__/agent-session-run-ownership.test.ts)（5 用例）：
  - Run 专属 `task_run` 会话 + 链接 + 快照可查询；与 panel 会话隔离；不进聊天摘要；
  - 不同 Run 各自获得根会话，不因 project/role/runtime/surface 相撞；
  - 同一 Run 幂等；快照/改绑不一致拒绝；
  - 跨 Run 显式续接：活动 Run 占用拒绝、缺快照拒绝、非 task_run 拒绝、快照不一致拒绝、项目不一致拒绝；
    条件满足时成功并保留同一会话，链接数增加；
  - `cancelRun` 经链接取消当前根回合，会话保持 active。
- 新增 [db-migration-v37.test.ts](../src/utility/__tests__/db-migration-v37.test.ts)（2 用例）：
  v36→v37 备份、`purpose` 回填 interactive、链接表/索引/外键、CHECK、旧数据保留、重跑幂等、失败回滚。
- 新增 [native-session-executor.test.ts](../src/utility/__tests__/native-session-executor.test.ts)（5 用例）：
  - `native_session` 只接受宿主存储契约、模型提议解析拒绝（`runtimeMode`）；
  - 通用任务经 `openForRun/send` 完成，run ↔ task_run 会话链接/快照可查询，交付仍通过原 JSON
    交付校验与 Artifact 登记，未调用一次性 `cliRunner`；
  - `cancelTaskRun` 中止 TaskExecutor 的 Run 并经链接取消根回合，Run 为 `cancelled`、任务回 `todo`、
    会话保持 active；
  - 缺 `agentSessions` 时创建 Run 前拒绝（任务 `needs_you`，无 Run、无 CLI 回退）；
  - 不支持常驻会话的 Runtime（如 `cli_agy`）在创建 Run 前被 gap 拒绝。
- 相关测试与 `pnpm run typecheck`、全量回归结果见交付报告；迁移/版本断言已更新为 37。

## 6. 代码事实核对（2026-12-18，基于 6e685a4）

> 本文档记录的 v37 数据模型（§2）、`openForRun` 归属/快照/续接规则（§3.1）、`open()`/`listSessionSummaries` 的 interactive 隔离（§3.2）、native_session 仅宿主可写入与 `mode=agent + executorId=generic_agent` 约束（§3.3）、§5 验证记录均仍成立。以下条目已过时。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| 头部（行 7） | 数据库：`SCHEMA_VERSION = 37`（迁移 `agent_session_run_links_v37`） | 版本事实过时：主线已推进到 `SCHEMA_VERSION = 39`；v37 迁移本身仍在 | `src/utility/db/schema.ts:7`（`export const SCHEMA_VERSION = 39`） |
| 头部 状态（行 5-6） | 统一 Grant/Permission、预算/WorkerScope 仍未接入 | Grant/Permission 部分已过时：REL-03 已把所有 purpose/surface 的驱动权限请求接入统一宿主授权裁决（绑定执行上下文/Grant/能力护照）；「WorkerScope/预算仍未接入」仍成立 | `src/utility/agent-session/service.ts:72`（`buildSessionExecutionAuthorization`）、`service.ts:1829-1832`、`service.ts:2374-2416` |
| §3.1（行 47-48） | `cancelRun(runId)` 只取消它的当前根回合 | 行为已扩展：还会把该 Run 仍排在队列里的回合一并置取消信号，且只对 running/queued 的 Run 生效 | `src/utility/agent-session/service.ts:1010-1044`（注释「按 Run 取消它当前的活动/排队回合」） |
| §3.2（行 53-54） | `task_run` 会话不传交互式 `onPermission`（没答的权限请求按取消处理），直到统一 Grant/Permission 切片接管 | 已过时：task_run 会话同样传 `onPermission`，统一走 `handleSessionPermission` 裁决 | `src/utility/agent-session/service.ts:1829-1832`（「所有 purpose/surface（panel/bot/task_run）统一走同一授权裁决入口」） |
| §3.3（行 63-64） | 只有绑定了常驻会话 Runtime（`NATIVE_SESSION_RUNTIME_IDS`）才能通过 `executionRuntimeGapReason` | 已过时（native executor）：REL-06 之后列表成员不再自动放行——native_session 准入还要求宿主已验证的会话适配器记录与能力护照 `native_session` | `src/shared/execution.ts:893-898`（「不再因 Runtime 在列表中就放行」）、`src/shared/execution.ts:303-341`、`src/utility/executor/task-executor.ts:789-802` |
| §3.3（行 65） | 调用入口显式传入 `agentSessions`（`openForRun/send/cancelRun`） | 端口面已扩展：`NativeAgentSessionPort` 现在还含可选 `stopRun`/`getRunStopResult`/`getStopCapabilities`/`closeSession`/`sessionAdapterFingerprint`/`verifyAdapter` | `src/utility/executor/generic-agent.ts:446-457` |
| §3.3（行 68-70） | `send(sessionId, prompt, { timeoutMs, outputSchema })` | 已过时（Run↔Session）：send 现在还传 `runId` 绑定，服务端校验 Run 与会话链接 | `src/utility/executor/generic-agent.ts:869-874`（`runId: run.id`）、`src/utility/agent-session/service.ts:801,845-861` |
| §3.3（行 73-75） | AbortSignal abort（如 `cancelTaskRun`）会监听并调用 `agentSessions.cancelRun(run.id)` 取消当前根回合 | 已过时（取消入口）：abort 现在优先调用 `sessions.stopRun(run.id)`（Stop Run：停止回合并请求释放会话/进程），`cancelRun` 只是端口未提供 `stopRun` 时的回退 | `src/utility/executor/generic-agent.ts:864-872`、`src/utility/executor/task-executor.ts:995-1004` |
| §4（行 82） | native_session「也没有经过能力护照/隔离验证」 | 半过时：「planner 不可选」仍成立；「未经验证」已不成立——执行前强制会话适配器宿主验证，缺失/过期时真实握手探测，未验证则拒绝 | `src/utility/executor/task-executor.ts:789-802`、`src/shared/execution.ts:319`；模型不可选仍由 `src/shared/execution-contract.ts:185`（`RUNTIME_MODES` 枚举）保证 |
