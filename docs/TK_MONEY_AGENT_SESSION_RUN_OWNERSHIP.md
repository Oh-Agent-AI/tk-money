# TK-Money Run ↔ Session 显式归属（最小切片）

- 日期：2026-12-17
- 对应：`SPEC V0.1` EQ-09、§4.2；DSH RFC §4.2 的“宿主 Task/Run → Session 显式归属”
- 状态：**数据/服务基础已落地；TaskExecutor 原生分派与统一执行入口尚未接入**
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

## 4. 本切片明确不做

- **没有**让 `TaskExecutor` 走 `openForRun` 或新增原生 Session 执行路径（统一执行入口 / DSH-03 尚待下一
  切片）；因此生产任务目前还不会自动产生 Run↔Session 链接，也没有改动 `runTaskExecutor` 的行为。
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
- 相关测试（21 个文件）与 `pnpm run typecheck` 结果见交付报告；迁移/版本断言已更新为 37。
