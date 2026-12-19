# 平等 Agent 执行公民 SPEC · TaskExecutor `native_session` 最小委派验收记录

- 日期：2026-12-17
- 基线：`main@71e99a7`（Run ↔ Session 归属已合入）
- 来源提交：`feat/spec-cancel-turn` @ `256538a`；集成：`4d6c599`
- 范围：SPEC EQ-01/04/09 的**最小执行入口切片**：`generic_agent` + `runtimeMode=native_session` 通过 AgentSessionService 执行；不含 Grant/Permission、WorkerScope、MCP、预算/usage、其他执行器或 DSH 生产级能力
- 相关：[SPEC V0.1](./TK_MONEY_AGENT_EQUAL_CITIZEN_EXECUTION_SPEC_V0.1.md)、[Run ↔ Session 归属文档](./TK_MONEY_AGENT_SESSION_RUN_OWNERSHIP.md)、[生命周期文档](./TK_MONEY_AGENT_SESSION_LIFECYCLE_SEMANTICS.md)

## 1. 实现要点（核对后）

- **共享契约**：`TaskRuntimeMode = RuntimeMode | 'native_session'` 是仅宿主写字段；模型可见的 `RUNTIME_MODES` 仍是 `inference|workspace`，生成 Schema/提示词不含 native_session；`parseProposedExecution` 拒绝模型提议，`parseTaskExecution` 接受宿主已保存契约。`NATIVE_SESSION_RUNTIME_IDS = cli_dsh/cli_mcode/cli_codex/cli_zcode`。
- **门禁**：`classifyExecution` 只允许 `mode=agent + executorId=generic_agent` 的 native_session；`executionRuntimeGapReason` 拒绝其他 Runtime，**不改走一次性 CLI**。
- **没有 AgentSessionService 时不产生 Run**：`RunTaskExecutorOptions.agentSessions`（`NativeAgentSessionPort = Pick<AgentSessionService,'openForRun'|'send'|'cancelRun'>`）缺失时 task→needs_you 并抛错，发生在创建 Run 前。
- **生产入口接线**：`utility/index.ts` 的三条 TASKS_RUN_EXECUTOR 分支、review 退回重试 `applyReviewDecision`、`bot/runtime.ts` 的任务 runner 均传入同一个 AgentSessionService（新增 `createBotRuntime`/`createDefaultBotTaskRunner` 可选参数）。
- **generic-agent 原生分支**（仅 `generic_agent`）：沿用既有 generic prompt、`openForRun({runId, modelOverride, effort, inputVersion, configurationFingerprint, workDir})` → `sessions.send(session.id, prompt, {timeoutMs, outputSchema})` → `extractJsonValue` → `GenericDeliverySchema` / `GenericMultiDeliverySchema` → 原 `verifyDeliveries`/文件落盘/哈希/Artifact 登记/任务 `review`。没有跳过成功证据登记。
- **取消**：TaskExecutor 的 `AbortSignal`（`cancelTaskRun`）在 native 分支中调用 `sessions.cancelRun(run.id)`；`stopReason=cancelled`/abort 走 `AbortError` → 既有 Run cancelled + task 回退 todo 路径；仍只取消根回合，不宣称停止 DSH 后代。
- 新增 [native-session-executor.test.ts](../src/utility/__tests__/native-session-executor.test.ts)（5 tests）：模型提议拒绝/宿主接受、真实 AgentSessionService + fake driver 完成 openForRun→send→Artifact 登记且不调 cliRunner、cancelTaskRun→cancelRun→Run cancelled/task todo/session active、缺 service 时无 Run 无 CLI、非会话 Runtime 拒绝。

## 2. 明确未完成 / 风险（不能视为生产级原生蜂群）

- **没有消费能力护照**（该分支没有 `agent-capabilities` 模块；主线已有但此切片没接）：native_session 仅由宿主显式写任务契约，**不是 verified 能力**，没有把能力门禁接入分派/准入。
- **没有 Grant/Permission、WorkerScope/Lease、MCP、预算/usage**；`task_run` 权限仍 fail-closed（不传交互式 onPermission），DSH 原生工具隔离/权限没有验证。不能据此宣称 DSH 可生产无人值守执行。
- 仅支持 `generic_agent` 的既有文本交付（document/text/structured_data/content_package）；不支持 workspace/browser/image/可选附件；其他 video executor 未接 native_session。`classifyExecution` 只限制 mode/executor，若组合其他字段还需要后续 `genericExecutionContractError`/门禁验证补全。
- 只有 `runtimeMode=native_session` 是内部试验路径；没有 planner/UI/用户入口；TaskExecutor 新 Run 总是新开 task_run 会话，重试不会用 `openForRun({sessionId})` 显式续接旧会话；Run 结束不会自动关会话/解除链接。
- `cancelRun` 只停根回合；DSH 后代可能继续运行；DSH-02/EA-06 blocker 仍在。
- 没有真机跑 native_session（测试使用真实 `AgentSessionService` + fake driver，不是真实 DSH 模型端到端）；本轮无 UI 改动、无真机 UI 操作。
- 未验证的能力/用量仍为 unknown/null：usage 未记、成本未知，未接全树 usage。

## 3. 主代理独立验收

- `pnpm test` 定向（9 files）：`native-session-executor.test.ts`、`execution-contract.test.ts`、`plan-validation.test.ts`、`core-03-generic-executor.test.ts`、`runtime-executor-integration.test.ts`、`agent-session-run-ownership.test.ts`、`agent-session-cancel.test.ts`、`agent-session-service.test.ts`、`r4-aa08-executor-wiring.test.ts` → **9 files / 106 tests passed**（40.74 s）。
- `pnpm run typecheck`：exit 0（node + web）。
- `pnpm run build`：exit 0（main 194 modules、preload、renderer 1709 modules）。
- 全量 `pnpm test --reporter=dot`：exit 0（结果见 §4）。
- 前置 Run↔Session / v37 迁移真机证据仍见 [Run-Session 验收记录](./TK_MONEY_AGENT_EQUAL_CITIZEN_SPEC_P0_RUN_OWNERSHIP_ACCEPTANCE.md)；本轮未修改 schema，无新迁移。

## 4. 全量回归结果

- 结果：**146 个测试文件全部通过；1370 passed / 1 skipped（1371）；419.52 s；exit 0**。日志 `.verify/spec-p0-native/full-test.log`（相对上一轮 145 files 增加 native-session-executor.test.ts）。

## 5. 代码事实核对（2026-12-18，基于 6e685a4）

> 本文档是 native_session 最小委派切片的验收记录：§1 的共享契约/门禁/入口接线（`utility/index.ts` 各分支与 `bot/runtime.ts` 仍传入同一 `AgentSessionService`）、`openForRun`→`send`→交付校验流程、§3/§4 的测试与回归证据均为历史记录且当前仍成立；「重试不用 `openForRun({sessionId})` 显式续接」「Run 结束不自动关会话」「无全树 usage」等边界（§2 行 24、行 27 后半）也仍成立。以下条目描述的「当前状态」已过时。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §1（行 13） | `NativeAgentSessionPort = Pick<AgentSessionService,'openForRun'\|'send'\|'cancelRun'>` | 已过时：端口已扩展可选 `stopRun`/`getRunStopResult`/`getStopCapabilities`/`closeSession`/`sessionAdapterFingerprint`/`verifyAdapter` | `src/utility/executor/generic-agent.ts:446-457` |
| §1（行 16） | AbortSignal（`cancelTaskRun`）在 native 分支调用 `sessions.cancelRun(run.id)`；仍只取消根回合 | 已过时（取消入口）：abort 现在优先调用 `sessions.stopRun`（Stop Run：中止回合并请求释放会话/进程）；`cancelRun` 只是端口未提供 `stopRun` 时的回退，且 `cancelRun` 本身已扩展到排队回合 | `src/utility/executor/generic-agent.ts:864-872`、`src/utility/executor/task-executor.ts:995-1004`、`src/utility/agent-session/service.ts:1010-1044` |
| §2（行 21） | 没有消费能力护照；native_session 不是 verified 能力，能力门禁未接入分派/准入 | 已过时（native executor）：REL-06 已接入——native_session 准入消费宿主验证的护照与会话适配器验证记录，缺失/过期按未验证拒绝 | `src/shared/execution.ts:303-341,893-898`、`src/utility/executor/task-executor.ts:789-802` |
| §2（行 22） | 没有 Grant/Permission、WorkerScope/Lease、MCP、预算/usage；`task_run` 权限仍 fail-closed（不传 onPermission） | 部分已过时：权限统一裁决（含按活动回合 runId 绑定）、宿主 MCP 按会话签发、usage 记录均已落地；WorkerScope/Lease/Budget 仍未接入会话；DSH 原生工具隔离仍未验证 | `src/utility/agent-session/service.ts:1829-1832,2397-2416,1940-1956` |
| §2（行 27） | usage 未记、成本未知，未接全树 usage | 部分已过时：native 分支已记录宿主请求用量（`usageSource='host_request'`、coverage/costStatus、引擎上报的 `reportedUsage`），成本未知保持 null；全树 usage 仍不可得 | `src/utility/executor/generic-agent.ts:813-846,888` |
