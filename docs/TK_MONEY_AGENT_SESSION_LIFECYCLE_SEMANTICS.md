# TK-Money Agent Session 生命周期语义：Cancel / Close / Resume

- 日期：2026-12-17（2026-12-28 更新 ZCode 段落为常驻 `ZCodeAppServerSession`；`CliResumeSession` 已按 AIE-02 退役）
- 对应：`SPEC V0.1` EQ-08、EQ-09、G-06；`AgentSessionService`
- 范围：交互式 Agent Session（`panel` / `bot`）的当前实现，不包含 Run↔Session 归属、Grant 撤销或预算恢复

## 1. 三个动作不是一回事

| 动作 | 入口 | 会话记录 | 驱动进程 | 在途回合 | 对话记录 | 能否继续聊 |
|---|---|---|---|---|---|---|
| 取消当前回合 | `AgentSessionService.cancelTurn(sessionId)` / `agentSession.cancelTurn` | 保持 `active` | 保持运行 | 当前根回合收到 AbortSignal；服务归一为 `stopReason: 'cancelled'` | 保留，补记 `turn-end { stopReason: 'cancelled' }` | 可以，当前结算后同会话可继续发（排队的下一回合照常执行） |
| 结束会话 | `AgentSessionService.close(sessionId)` / `agentSession.close` | 改为 `closed`，记录与历史保留 | 关闭；DSH `session/close` 语义会释放后代 | 由驱动以普通错误收尾（不是 cancelled） | 保留 | 需要先 `resume()`，或对其调用 `send()` 时自动按原生会话 id 续接 |
| 续接会话 | `AgentSessionService.resume(sessionId)` | 改回 `active` | 按已保存的 `nativeSessionId` 重新启动/续接 | 无 | 原样保留、事件 seq 延续 | 可以继续发送 |

`close` 不等于取消一次 turn；`cancelTurn` 也不关闭会话。任何“取消成功”只表示当前根回合按驱动能力收到取消请求并结算，不代表已派生的子 Agent 停止。

## 2. Cancel 的真实边界

- 服务为每个会话**当前已进入 `runTurn` 的 prompt** 维护一个 `AbortController`，通过 `AgentPromptOptions.signal` 传给驱动。
- `cancelTurn` 只 abort 这个 controller；不关闭、不清理会话、不影响其他会话。
- 尚未进入驱动的 `send`（还在建立/续接会话、或在同一会话的发送队列里等待）不是活动回合；对它们取消返回 `false`。已排队等待的下一回合有自己新的 controller/signal，不会被当前取消牵连。
- 返回 `true`：已发出 abort；同一活动回合正在取消中再次调用返回 `true`（幂等）。返回 `false`：没有活动回合，或驱动不支持取消。`close()` 之后 `cancelTurn` 返回 `false`。
- 各驱动真实能力：
  - **DSH / MiniMax Code（ACP）**：signal → `session/cancel`。DSH 0.3.0-rc.3 实测只停根 turn，不停止后代；`session/close` 才释放后代（见 [DSH-02 验收](./TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md)）。本实现不宣称 `cancel.descendants`，也不把 `session/close` 当 turn cancel。
  - **Codex（app-server）**：signal → `turn/interrupt`，本回合以 AbortError 收尾。
  - **ZCode（`ZCodeAppServerSession`，`zcode app-server` 常驻）**：`supportsTurnCancel` 为 true，signal → `session/stop` 并等待确认；`session/stop` 确认成功时业务归一为 `cancelled`，`session/stop` 明确失败时保留 `outcome=failed / confirmed=false` 诊断不虚报取消；回合超时也发送 `session/stop`，但保留 `TimeoutError` 与超时/未确认诊断（不伪装成取消）。旧单轮 `CliResumeSession` 已按 AIE-02 退役。
- 驱动因取消 reject 的 `AbortError` 在服务层归一为正常返回的 `{ stopReason: 'cancelled', text: 已累计的部分正文, usage, modelUsed }`，并补记一条 `turn-end { stopReason: 'cancelled' }`。UI 把它显示成信息行，而不是错误横幅。超时（驱动的 timeout 错误）与普通失败保持原错误语义，不会被当作取消。
- 取消当前运行中的回合时，该会话尚未答复的权限请求一并按拒绝（`optionId: null`）收尾并记 `permission-answer`，避免 resolver 悬着占住空闲回收。

## 3. Close 与 Resume

- `close(sessionId)`：
  - 先把该会话挂起的权限请求按拒绝收尾，再关闭驱动并清掉该会话的活动取消项；
  - 冲刷未落库的流式缓冲，更新记录为 `closed`；不清对话记录、不删日志目录；
  - 在途 `send` 随驱动关闭而失败（驱动错误），**不会**被归一到 `stopReason: 'cancelled'`；如果此前已经 `cancelTurn`，则仍按取消结算；
  - 不改变任何已登记产物、证据或验收状态（本服务不触碰这些表）。
- `resume(sessionId)`：把记录改回 `active`，用保存的 `nativeSessionId` 重新启动驱动；驱动启动成功即持久化 `active`、模型/强度与最新原生会话 id。驱动启动失败会记 `error` 事件并把记录标成 `failed`。
- `send()` 时如果记录是 `closed`/`failed` 且没有常驻驱动，也会按同样路径续接（面板界面通常先显式 `resume()`）；成功启动后记录恢复 `active`。空的原生会话 id 不会覆盖已保存的值。
- 续接只恢复原生对话上下文；不恢复、也不重新授予已过期的 Grant/Lease、预算或业务副作用。业务重试/幂等/验收仍复用现有 Run/Checkpoint/Work Order 记录。

## 4. 验证记录（2026-12-17）

- 新增/保留的用例见 [agent-session-cancel.test.ts](../src/utility/__tests__/agent-session-cancel.test.ts)：
  - 取消活动回合、归一 cancelled、保留部分正文、会话与驱动未关闭、取消后可继续发；
  - 无活动回合/未知会话/正常结束返回 false；不同会话互不影响；排队中的下一回合不被取消；
  - 取消与关闭都会拒绝挂起权限；close 的在途失败不冒充 cancelled；close 后 resume / send 按原 native id 续接；
  - 不支持根取消能力的句柄（`cancel.turn` 为 `unsupported`）取消返回 false 且不 abort signal、回合正常完成；Stop Run 回收真实子进程与孙进程树并确认退出；真实 `ZCodeAppServerSession` 取消发送 `session/stop` 并收敛为 cancelled；真实 `DshAcpSession` 端到端发出 `session/cancel` 并允许下一回合；
  - `AGENT_SESSION_CANCEL_TURN` 经 utility IPC handler 路由。
- 上述测试不等于 DSH 0.3.0-rc.3 真机验收；DSH-02 对子树取消与全树用量的 blocker 仍然成立。

## 5. 明确不做

- 子树取消（例如自动调用 `session/close` 或宿主进程树兜底）；如需业务要求子树停止，另开 DSH-06 设计。
- Run↔Session 归属与 `TaskExecutor` 的 `runtimeMode=native_session` 最小原生分派由
  [Run ↔ Session 显式归属](./TK_MONEY_AGENT_SESSION_RUN_OWNERSHIP.md) 单独记录（仅宿主写入，
  仍待统一能力门禁、Grant/Permission、预算接入）。
- 权限策略按 Run 授权、全树 token/成本预算、恢复业务副作用。

## 6. 代码事实核对（2026-12-18，基于 6e685a4）

> §1 表格中 cancelTurn/close/resume 三行的语义、§2 的取消边界（AbortController、排队回合不受牵连、幂等返回值、AbortError 归一为 `stopReason: 'cancelled'`、挂起权限按拒绝收尾）、§2 各驱动的真实能力（ACP signal→`session/cancel` 只停根、Codex signal→`turn/interrupt`、zcode 无取消能力）、§3 的 close/resume 流程与 §4 验证记录均仍成立。以下条目已过时或不完整。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §1（行 7-15） | 会话生命周期只有「取消当前回合 / 结束会话 / 续接会话」三个动作 | 入口清单已不完整（取消入口）：服务与 IPC 后续新增 `cancelRun`（按 Run 取消活动+排队回合）、`closeSession`（显式原生关闭并返回确认的停止结果）、`stopRun`（Stop Run：停止 Run 的全部实际执行），业务 Run 取消走 `TASKS_CANCEL_RUN` → `stopTaskRun` | `src/utility/agent-session/service.ts:1018,1530,1585`、`src/utility/executor/task-executor.ts:482-514`、`src/shared/ipc.ts:177,230` |
| §2（行 20） | `cancelTurn` 只 abort 这个 controller；不关闭、不清理会话、不影响其他会话 | 行为已扩展（取消入口）：取消当前运行回合时还会一并撤销该会话已签发的浏览器研究 Grant（REL-05）；「不关闭会话/不影响其他会话」仍成立 | `src/utility/agent-session/service.ts:1003-1004`（「REL-05: 取消回合即撤销该会话已签发的浏览器研究 Grant」） |
| §3 close（行 33-36） | close 的动作：拒绝挂起权限 → 关闭驱动 → 冲刷缓冲 → 记录改 `closed` | 行为已扩展：关闭还会撤销该会话的 ADE MCP 凭据（`finalizeClosedSessionState` 内 `adeMcp.revokeSession`）；其余步骤仍成立 | `src/utility/agent-session/service.ts:1508`、`service.ts:1518-1524` |
| §5（行 54-56） | Run↔Session 归属「仍待统一能力门禁、Grant/Permission、预算接入」 | Grant/Permission 部分已过时：权限请求已统一接入宿主授权裁决（绑定执行上下文/Grant/能力护照）；native_session 能力门禁（适配器验证）也已落地；预算/WorkerScope 仍未接入 | `src/utility/agent-session/service.ts:1829-1832,2374-2416`、`src/utility/executor/task-executor.ts:789-802` |
