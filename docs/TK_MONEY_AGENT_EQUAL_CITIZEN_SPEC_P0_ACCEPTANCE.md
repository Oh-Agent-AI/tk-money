# 平等 Agent 执行公民 SPEC · P0 第一批验收记录

- 日期：2026-12-17
- 状态：已完成第一批 P0（能力护照共享契约 + Agent Session 取消当前根回合 + 生命周期语义补丁）；其余 SPEC 条款未开始
- 基线：`main@c95195f`（含 [SPEC V0.1](./TK_MONEY_AGENT_EQUAL_CITIZEN_EXECUTION_SPEC_V0.1.md)）
- 集成分支：`feat/spec-p0-integration`
- 子分支：`feat/spec-capability-passport` @ `ac3cbe4`、`feat/spec-cancel-turn` @ `9ed5b53` + `dfb451f`；集成提交 `3fa0b7f`、`aba7a2b`、`5487b8c`

## 1. 本轮做了什么

### 1.1 能力护照共享契约（SPEC EQ-03 / §4.1，只建立契约与声明）

- 新增 `src/shared/agent-capabilities.ts`：
  - `AGENT_CAPABILITY_KEYS`：`structured_output`、`native_session`、`session.resume`、`events.stream`、`cancel.turn`、`cancel.descendants`、`usage.turn`、`usage.tree`、`usage.cost`、`mcp.stdio`、`mcp.http`、`tools.workspace`、`attachments.image`。
  - `AgentCapabilityClaim` / `AgentCapabilitySnapshot`；`claimed`（驱动声明）与 `verified`（宿主验证）分离；驱动声明类型不能写 `verified`，运行期转换也会把伪造的 `verified` 降为 `unverified`。
  - `normalizeAgentCapabilityClaims`、`resolveAgentCapability`、`isAgentCapabilityVerified`、`createAgentCapabilitySnapshot`、`createAgentDriverCapabilitySnapshot`、`agentCapabilityClaimsFromAdapterRecord` / `agentCapabilitySnapshotFromAdapterRecord`。
  - 缺键、重复、冲突、`verified` 但无 `evidenceRef` → `unverified`（fail-closed）。
  - 现有 HC-16 `RuntimeAdapterCapabilityRecord` 的映射只把已验证的 `cli_codex` 工作区 allowlist 记录表为 `tools.workspace: verified`；该记录只属于 cli-runner 的 workspace 适配器，**不套用到 Codex App Server 会话**。
- `AgentSessionHandle` 新增可选 `capabilityPassport?: AgentCapabilitySnapshot`；旧 `capabilities: {streams, structuredOutput}` 保持原值和原语义（旧自报不是准入证据）。
- ACP（cli_dsh/cli_mcode）、Codex App Server、CLI Resume 三个驱动各自声明能力快照，**均没有任何 `verified`**（全部 unverified/unsupported）；特别地：DSH 的 `cancel.descendants`、`usage.tree` 为 `unsupported`（有 DSH-02 真实验收依据：cancel 只停根，ACP usage 只给根上下文占用）；`structured_output` 对 ACP unsupported；CliResume 的 `cancel.turn` unsupported。
- **没有消费者**：本轮没有把能力快照接到任务分派、授权、预算或执行准入；这是下一步的工作。

### 1.2 取消 Agent Session 的当前根回合（SPEC EQ-08 的最小切片）

- `AgentSessionService.cancelTurn(sessionId): boolean`：只 abort 当前已经进入驱动的这一回合的 `AbortController`，经 `AgentPromptOptions.signal` 传给驱动；不关闭会话、不动记录/事件、不影响其他会话、不取消排队中的下一回合。没有活动回合、驱动不支持（zcode）、尚未进入驱动（启动/续接或仅排队）时返回 `false`；同一活动回合重复取消幂等返回 `true`。
- 取消时把该会话尚未答复的权限 resolver 以 null 拒绝并记录，避免审批卡拖住会话。
- 驱动因 signal 取消而 reject 的 `AbortError` 在服务层归一为正常返回 `{ stopReason: 'cancelled', text: 已累计部分正文, usage, modelUsed }`，并补记 `turn-end {stopReason:'cancelled'}`；不再落入普通错误处理。普通失败与超时语义不变。
- `AgentSessionHandle` 新增可选 `supportsTurnCancel?: boolean`（临时机械开关，不是授权依据）。`DshAcpSession`、`CodexAppServerSession` 为 true；`CliResumeSession` 缺省 false。仅代表“驱动接住 signal”；**只承诺根回合取消**，不代表子树取消。DSH 0.3.0-rc.3 的实际范围仍是 `session/cancel` 只停根；`session/close` 才释放后代。
- 新 IPC：`AGENT_SESSION_CANCEL_TURN` → shared 类型 → main forwardedChannels → utility handler → preload `agentSession.cancelTurn(sessionId)`。
- `AgentSessionPanel`：`sending` 时 header 显示独立“取消当前回合”按钮（不关闭会话）；不能取消时显示中性提示；取消的 `turn-end` 在时间线渲染为信息行「已取消当前回合（仅根回合，会话未关闭）」。

### 1.3 生命周期语义补丁（`dfb451f`）

- `cancelTurn` 与 `close()` 共用 `denyPendingPermissions(sessionId)`：关闭会话时尚未答复的权限请求也按拒绝收尾并记 `permission-answer`，不再等 5 分钟内存超时；关闭后 `cancelTurn` 返回 false，重复 close 幂等；在途回合随进程关闭以普通驱动错误收尾，不被归一成 `cancelled`。
- `ensureSession()` 启动/续接成功即把记录持久化为 `active`，写入当前 model/effort/native id；空 native id 不覆盖旧值。修复了「closed 记录直接 send 重建了驱动但状态仍停 closed」的不一致；现在 closed 记录直接 `send()` 或 `resume()` 都按原 nativeSessionId 续接并恢复 `active`。
- 语义文档：[Agent Session 生命周期语义](./TK_MONEY_AGENT_SESSION_LIFECYCLE_SEMANTICS.md)。新增 2 个 lifecycle 用例（close during active turn、closed record direct send）。

## 2. 主代理验收（独立运行）

### 2.1 测试与类型检查

```powershell
$env:pnpm_config_verify_deps_before_run='false'
pnpm test src/shared/__tests__/agent-capabilities.test.ts src/utility/__tests__/agent-session-capability-passport.test.ts `
  src/utility/__tests__/agent-session-cancel.test.ts src/utility/__tests__/agent-session-service.test.ts `
  src/utility/__tests__/agent-session-context-workdir.test.ts src/utility/__tests__/agent-session-naming.test.ts `
  src/utility/__tests__/agent-session-store.test.ts src/utility/__tests__/session-manager.test.ts `
  src/utility/__tests__/codex-app-server-session.test.ts src/utility/__tests__/dsh-session.test.ts `
  src/utility/__tests__/dsh-acp.test.ts src/utility/__tests__/mcode-acp.test.ts `
  src/utility/__tests__/cli-resume-session.test.ts src/utility/__tests__/contract-v12-v14.test.ts `
  src/utility/__tests__/bot-turn.test.ts src/utility/__tests__/runtime-executor-integration.test.ts `
  src/utility/__tests__/cli-runtime.test.ts
```

结果（并入 `dfb451f` 后）：**17 files / 168 tests passed**（71.80 s）。新增的 10 个 cancel/lifecycle 测试含：活动回合 abort/normalize cancelled/可续发、无活动/未知会话/正常结束 false、跨会话互不影响、排队下一回合不受影响、待审批权限被拒、真实 CliResumeSession(zcode) 返回 false、utility IPC 路由、真实 DshAcpSession(signal→ACP `session/cancel`) 端到端、close during active turn、closed 直接 send 续接。新能力测试 10 个。

- `pnpm run typecheck`：exit 0（node + web）。
- `pnpm run build`：成功（`electron-vite build`；main 194 modules、preload、renderer 1709 modules）。使用 workspace 内 `.tmp-build-temp` 作为 TEMP 以避开系统 TEMP 的 esbuild 清理权限问题；`.tmp-build-temp` 不提交。
- 全量回归：首次 `pnpm test --reporter=dot` → 143 个测试文件：142 passed / 1 failed；1356 用例：1354 passed / 1 failed / 1 skipped；失败是 `memory-approval.test.ts` 一个用例 5000ms 超时（负载下的既有时序问题），立即隔离复跑 **7/7 passed**（2.29s，该用例 1.03s）。
  - 重跑全量（集成 `aba7a2b`）：**143 files passed，1355 passed / 1 skipped（1356），458.36 s，exit 0**。
  - 并入生命周期补丁后的全量（`5487b8c`）：**143 files passed，1357 passed / 1 skipped（1358），424.29 s，exit 0**。日志见 `.verify/spec-p0-cancel/full-test-final.log`。
  - 真机 UI 竞态修复后：`turn-tracks.test.ts` 6 tests passed、`pnpm run typecheck` 通过、`pnpm run build` 通过；最终全量：**143 files passed，1358 passed / 1 skipped（1359），560.27 s，exit 0**；日志见 `.verify/spec-p0-cancel/full-test-final2.log`。

### 2.2 真机 UI：取消当前根回合 + 取消后继续发送

用本轮 `pnpm run build` 的 `out/` 真实 Electron 应用（Playwright `_electron` 驱动真实窗口；不设 `DSH_*` 环境、`--user-data-dir` 指向前序真机验收的复制数据，不写原库；外部 DSH、`deepseek-account/deepseek-flash`）：

```powershell
node .verify/spec-p0-cancel/cancel-ui-check.cjs
```

实际结果（exit 0）：

- 第一次真机运行（集成 `aba7a2b`）已通过一次：取消按钮 **10,166 ms** 出现，取消提示 **17 ms** 出现，follow-up **2,026 ms** 取得 `OK-UI-CANCEL-AFTER-20261217`，会话保持在线。
- 并入生命周期补丁后的第一次复验暴露了 UI 竞态并已修复（见 §2.3）；修复后最终真机运行通过：取消按钮 **15,321 ms** 出现，取消提示 **512 ms** 内出现，follow-up **2,050 ms** 取得精确回复 `OK-UI-CANCEL-AFTER-20261217`，无“未取消/不支持”提示、无普通错误横幅，会话在线，未关闭。
- 最终数据库证据（`.verify/spec-p0-cancel/db-evidence.json`）：会话 `sess_ef2db30b18cb` 保持 `status=active`，`runtime_id=cli_dsh`、`model_override=deepseek-account/deepseek-flash`、native id `a7088159-c09d-4157-b42e-da91715e0559`；事件顺序：
  `user → turn-end{cancelled} → user → thought → text"OK-UI-CANCEL-AFTER-20261217" → usage → turn-end{end_turn}`。
- 证据：`.verify/spec-p0-cancel/`：`cancel-ui-check.cjs`、`ui-check-output.txt`、`before-cancel.png`、`after-cancel.png`、`after-followup.png`、`db-evidence.json`、`mainlog.txt`、`pagelogs.txt`、`full-test-final2.log`。

### 2.3 真机复验暴露并修复的 UI 竞态

- 并入 `dfb451f` 后的首次复验：取消后页面已显示「已取消当前回合」，但约 500ms 后仍出现 `思考中` 和 `1797504986s` 的计时，输入舱被 `sending` 锁住，后续 follow-up 等待 120s 未被发送（证据：`ui-check-output-before-late-status-fix.txt`、`after-cancel-before-late-status-fix.png`，exit 2）。
- 根因：取消后 DSH 仍可能来一条迟到的 `thought`/`status`；`handleSend` 的 `finally` 已 `endTurn` 清除在途状态后，`onStatus` 仍调用 `turn-tracks.setTurnStage`，而旧实现只要 `id` 不在表里也会新建条目 → “思考中”在途状态复活，`sending` 永远为 true（`turnStartedAt` 已删，所以出现巨大计时）。
- 修复：`setTurnStage` 对不在 `tracks` 的会话直接返回原引用（回合结束后的迟到阶段通知不得重建在途条目）；`turn-tracks.test.ts` 新增「回合已经结束后的迟到阶段通知不会重建在途条目」回归。重建后最终真机复验通过（§2.2）；`turn-tracks.test.ts` 6 tests passed。

### 2.4 已知边界（不冒充完成）

- 只取消当前**根回合**；DSH 0.3.0-rc.3 的 `session/cancel` 不停止后代，本轮没有实现也没有宣称子树取消；DSH-02/EA-06 仍为 blocker。
- 只在回合已进入 `runTurn` 后可取消；启动/续接中、仅排队中的下一条返回 false，不误杀。
- `supportsTurnCancel` 是能力护照落地前的临时驱动自我标记，不是授权/准入依据；能力护照没有任何 `verified`，也尚未被 TaskExecutor/授权/预算消费。
- 未在真机 UI 验证 Codex 取消（只有驱动/服务测试）；CliResume(zcode) 真机不支持取消，测试中返回 false。未验证轮询期间的并发/点击重复等更复杂 UI 交互；按钮单次点击路径已覆盖。
- 未做 Run↔Session 归属、统一 Agent Execution Port、Run 级 Grant/Permission、预算/用量 scope、WorkerScope/MCP 接入、DSH 方言迁移、全树取消/全树用量；这些仍属后续 P0/P1。

## 3. 下一步（不绕过未完成门禁）

1. **Run↔Session 显式关联与单一入口**（SPEC EQ-01/04/09）：`agent_runs` / `agent_sessions` 归属、TaskExecutor 原生委派、`open()` 复用键改带 run/task 归属；这是统一权限/预算的前置。
2. **消费能力护照**：把 `verified` 快照接入规划/执行准入（缺证据 fail-closed），并为各能力补宿主验证记录；`supportsTurnCancel` 最终由能力护照的 `cancel.turn` 收敛。
3. **Run 级权限与资源**（EQ-05/06）：去掉 surface 决定权限的路径，补 action digest/绑定 Run 的审批；把 WorkerScope/Lease/MCP 接到原生会话。
4. **Usage scope / 全树用量**（EQ-07）与 DSH 取消语义修复（EQ-08），再谈 DSH-03/04/05 的阶段门禁。

## 4. 代码事实核对（2026-12-18，基于 6e685a4）

> 本文档是 P0 第一批验收记录：§1 的实现描述（能力护照契约、cancelTurn 语义、生命周期补丁）、§2 的测试与真机结果、§2.3 的竞态修复均为历史证据，原样保留；§2.2 的取消按钮/信息行在当前代码仍成立（`AgentSessionPanel.tsx:593,873`）。以下条目描述的「当前状态」已过时。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| 头部 状态（行 4） | 已完成第一批 P0；「其余 SPEC 条款未开始」 | 状态已过时：后续批次已落地——Run↔Session 显式归属（v37）、native_session 执行分支、统一权限裁决（REL-03）、宿主 MCP 签发（REL-04/05）、usage scope 字段（REL-07）、会话适配器验证门禁（REL-06） | `src/utility/db/schema.ts:1956-1982`、`src/utility/agent-session/service.ts:1829-1832`、`src/utility/executor/generic-agent.ts:494-504`、`src/utility/executor/task-executor.ts:789-802`、`src/shared/contracts.ts:789-810` |
| §1.1（行 18） | HC-16 `RuntimeAdapterCapabilityRecord` 映射「只」把已验证的 cli_codex 工区 allowlist 记录表为 `tools.workspace: verified` | 已过时：映射现在也会从宿主会话适配器验证记录（`nativeSession: true` 字段）产生 `native_session: verified` claim（REL-06） | `src/shared/agent-capabilities.ts:329-341`（「REL-06: only an explicit host verification record field may produce a verified native_session claim」） |
| §2.4（行 90） | 能力护照没有任何 `verified`，也尚未被 TaskExecutor/授权/预算消费；`supportsTurnCancel` 是护照落地前的临时机械开关 | 已过时：护照已接入消费——native_session 准入要求宿主验证的护照（缺验证记录按未验证拒绝）；权限裁决消费护照；取消能力已按护照 `cancel.turn` 收敛（`resolveStopCapabilities`） | `src/shared/execution.ts:319`（`resolution.verified && isAgentCapabilityVerified(passport, 'native_session')`）、`src/utility/agent-session/service.ts:1376-1399`、`service.ts:2401-2406` |
| §2.4（行 92） | 未做 Run↔Session 归属、Run 级 Grant/Permission、WorkerScope/MCP 接入、用量 scope；这些仍属后续 P0/P1 | 部分已过时：Run↔Session 归属、统一权限裁决、宿主 MCP 接入、usage scope 字段均已落地；统一 Agent Execution Port、DSH 方言迁移、全树取消/全树用量仍未做；WorkerScope 仍未接入会话 | `src/utility/db/schema.ts:1956-1982`、`src/utility/agent-session/service.ts:1829-1832,1940-1956`、`src/shared/contracts.ts:789-810`；`src/utility/agent-session/` 目录无 WorkerScope 引用 |
