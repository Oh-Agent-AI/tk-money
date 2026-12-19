# 平等 Agent 执行公民 SPEC · Run ↔ Session 显式归属切片验收记录

- 日期：2026-12-17
- 基线：`main@c5b2402`（第一批 P0 验收后）
- 来源提交：`feat/spec-cancel-turn` @ `ee6eb96`；集成：`76d9a8a`
- 范围：SPEC EQ-09 的**数据 + 服务层**基础切片（SCHEMA_VERSION 36 → 37）；不含 TaskExecutor 原生执行入口
- 相关：[SPEC V0.1](./TK_MONEY_AGENT_EQUAL_CITIZEN_EXECUTION_SPEC_V0.1.md)、[Run ↔ Session 归属设计说明](./TK_MONEY_AGENT_SESSION_RUN_OWNERSHIP.md)

## 1. 交付

### 1.1 数据模型 v37：`agent_session_run_links_v37`

- `agent_sessions.purpose TEXT NOT NULL DEFAULT 'interactive' CHECK (purpose IN ('interactive','task_run'))`：旧记录全部按 `interactive` 回填；`task_run` 表示业务 Run 的根执行会话。
- 新表 `agent_session_run_links`：`run_id` 主键（一个 Run 一条根会话链接）、`session_id`、`task_id`、`project_id`、`input_version`、`configuration_fingerprint`、`work_dir`、`created_at`；外键与 3 个索引；迁移前备份 `.before-agent-session-links-v37.sqlite`。
- 契约：`AgentSessionPurpose`、`AgentSession.purpose`、`OpenRunAgentSessionInput`、`AgentSessionRunLink`。
- Store：`createAgentSessionRunLink` / `getAgentSessionRunLink` / `listAgentSessionRunLinks`；建立链接时校验 Run/Session 存在、purpose=task_run、project/role/runtime 一致，taskId/projectId 只从 Run 推导。

### 1.2 Service API

- `AgentSessionService.openForRun(input)`：
  - `runId` 指向宿主已登记的 AgentRun；taskId/projectId/agentRole/runtimeId 由 Run 推导；
  - 新 Run 默认新建自己的 `task_run` 根会话（不再按 `project+role+runtime+surface` 撞会话）；
  - 同一 Run 幂等返回已有链接会话；改绑 sessionId 或快照不一致 → 抛错；
  - 新 Run 显式传旧 `sessionId` 续接时必须 project/role/runtime 一致，`inputVersion + configurationFingerprint + workDir` 三项非空且与已有全部链接完全一致，且该会话没有被另一个 `running`/`queued` Run 占用；不符合就拒绝，不静默新建/降级。
- `getRunSession(runId)` 按链接取会话；`cancelRun(runId)` 经链接调用 `cancelTurn`（仍仅根回合）。
- 隔离：`open()` 只复用 `purpose=interactive`；`listAgentSessionSummaries` 只列 interactive；`task_run` 不走 panel 指路行/摘录/标题采纳，也不获得交互式 `onPermission`（fail-closed）。
- 当前 **TaskExecutor 尚未接 `openForRun`**，所以生产任务尚未真正产生 Run↔Session 链接（数据+服务基础已就绪）。

### 1.3 明确未完成 / 风险（不要当成 EQ-09 全部完成）

- 没有统一 Agent Execution Port；`TaskExecutor` / `runStructuredCli` 路径未改、无原生执行委派。
- 快照只校验 `inputVersion`、`configurationFingerprint`、`workDir` 三项宿主文本；**未校验 Grant/授权、预算、Lease、输入内容或“上次已执行动作”**，也没有自动链接清理。
- `task_run` 权限暂为 fail-closed（不传交互式 onPermission）；未接 Run 级 Grant/Permission、WorkerScope、Budget、MCP。
- `task_run` 的 `surface` 暂沿用 `panel`，靠 `purpose` 隔离列表/open/标题/权限路径；后续要单独 surface 再收敛。
- 新 Run 若既没有显式 `workDir`、项目也没有 `projectDir`，仍会走既有通用 workDir fallback 到日志目录（本轮未将其改为硬拒绝）；需后续按 EQ-05/09 收紧。
- 并发 `openForRun` 同 Run 的竞态/失败回滚未专门验证（正常路径、幂等、快照拒绝有测试）。
- 未做真机 UI；本切片无 UI 改动。

## 2. 主代理独立验收

### 2.1 测试/类型检查/构建

```powershell
$env:pnpm_config_verify_deps_before_run='false'
pnpm test src/utility/__tests__/agent-session-run-ownership.test.ts `
  src/utility/__tests__/db-migration-v37.test.ts src/utility/__tests__/agent-session-cancel.test.ts `
  src/utility/__tests__/agent-session-service.test.ts src/utility/__tests__/agent-session-store.test.ts `
  src/utility/__tests__/agent-session-context-workdir.test.ts src/utility/__tests__/agent-session-naming.test.ts `
  src/utility/__tests__/contract-v12-v14.test.ts src/utility/__tests__/runtime-executor-integration.test.ts `
  src/utility/__tests__/db-migration-v36.test.ts src/utility/__tests__/db-migration-v31.test.ts
```

- 结果：**11 files / 72 tests passed**（42.51 s）；含新 `agent-session-run-ownership.test.ts` 5 tests、`db-migration-v37.test.ts` 2 tests。
- `pnpm run typecheck`：exit 0（node + web）。
- `pnpm run build`：通过（当前集成后重跑成功）。
- 全量 `pnpm test --reporter=dot`：exit 0。

### 2.2 真机数据库迁移：真实复制库 v36 → v37

- 迁移前查询复制库（`.verify/real-machine/user-data/ade-data/ade.sqlite`）：最新迁移 `36 scheduler_hooks_v36`，`agent_sessions` 无 `purpose`，无 `agent_session_run_links` 表。
- 用本切片 `pnpm run build` 的产物启动真实 Electron（Playwright `_electron`，隔离的复制 user-data；未写原库），页面正常加载。
- 迁移后查询（证据 `.verify/spec-p0-run/migration-v37-evidence.json`）：
  - `schema_migrations` 顶部为 **37 `agent_session_run_links_v37`**；
  - `agent_sessions.purpose` 列存在（TEXT NOT NULL DEFAULT 'interactive'）；
  - `agent_session_run_links` 表存在，当前 0 行（没有 TaskExecutor 调用，符合预期）；
  - 既有 16 条会话全部 `purpose=interactive`；
  - 迁移备份 `ade.sqlite.before-agent-session-links-v37.sqlite` 存在（1,232,896 bytes）。
- 启动截图：`.verify/spec-p0-run/boot-after-v37.png`；启动输出：`boot-output.txt`；脚本：`boot-after-v37.cjs`。

### 2.3 全量回归

- 结果：**145 个测试文件全部通过；1365 passed / 1 skipped（1366）；506.71 s；exit 0**。日志 `.verify/spec-p0-run/full-test.log`。新增 2 个测试文件相对上一轮（143 → 145）。

## 3. 下一步

1. **TaskExecutor → openForRun / 统一 Agent Execution Port**：把业务 Run 委派到原生会话；验证失败/取消/重试都沿用同一 Run 账本。
2. 在真正调用前补齐 Run 级 Grant/Permission、WorkerScope/Lease、MCP 注入；不要给 task_run 特殊放行。
3. 收紧显式 workDir 与并发/幂等边界；让能力护照的 verified 能力进入准入。
4. 全树 usage / 子树取消、DSH-03/04/05 仍按原有门禁推进。

## 4. 代码事实核对（2026-12-18，基于 6e685a4）

> 本文档是 Run↔Session 切片验收记录：§1.1 的 v37 数据模型、§1.2 的 `openForRun` 归属/幂等/续接规则、`getRunSession`、interactive 隔离、§2 的迁移与回归证据均为历史记录且当前仍成立；`task_run` 会话 `surface` 仍沿用 `panel`（§1.3 行 34 仍成立）。以下条目描述的「当前状态」已过时。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §1.2（行 25） | `cancelRun(runId)` 经链接调用 `cancelTurn`（仍仅根回合） | 已过时（取消入口）：`cancelRun` 不再经 `cancelTurn`——直接 abort 该 Run 的活动回合与排队回合，且只对 running/queued 的 Run 生效 | `src/utility/agent-session/service.ts:1010-1044`（注释「按 Run 取消它当前的活动/排队回合」） |
| §1.2（行 26） | `task_run` 不获得交互式 `onPermission`（fail-closed） | 已过时：task_run 会话同样传 `onPermission`，统一走宿主授权裁决（CLEANUP-01：权限路径不再按 purpose 分叉）；指路行/摘录/标题采纳的隔离仍成立 | `src/utility/agent-session/service.ts:1829-1832`、`service.ts:694`、`service.ts:1076` |
| §1.2（行 27） | 当前 TaskExecutor 尚未接 `openForRun`，生产任务尚未真正产生 Run↔Session 链接 | 已过时（native executor）：TaskExecutor 已注入 `agentSessions`，通用执行器的 native_session 分支调用 `openForRun`/`send`，真实任务会产生链接 | `src/utility/executor/task-executor.ts:1184-1200`、`src/utility/executor/generic-agent.ts:849-851` |
| §1.3（行 31） | `TaskExecutor` / `runStructuredCli` 路径未改、无原生执行委派 | 已过时（native executor）：native_session 委派已接入 `executeGenericAgentTask`（structured 路径本身保留） | `src/utility/executor/generic-agent.ts:494-504,849-906` |
| §1.3（行 33） | `task_run` 权限暂为 fail-closed；未接 Run 级 Grant/Permission、WorkerScope、Budget、MCP | 部分已过时：权限已接统一裁决（按活动回合的 runId 绑定执行上下文与 Grant）；MCP 已按会话签发；WorkerScope/Budget 仍未接入会话 | `src/utility/agent-session/service.ts:2397-2416`（`activeTurn?.runId`）、`service.ts:1940-1956` |
| §1.3（行 36） | 并发 `openForRun` 同 Run 的竞态/失败回滚未专门验证 | 已过时：现已实现同 Run 串行链（`runOpenChains`）＋并发建链冲突时清理本实例孤儿会话并按既有链接重走 | `src/utility/agent-session/service.ts:301`、`service.ts:552-567`、`service.ts:704-716` |
