# TK-Money Agent Session 生命周期语义：Cancel / Close / Resume

- 日期：2026-12-17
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
  - **zcode / `CliResumeSession`**：每条消息一个进程，`prompt` 不接收 signal，没有取消能力；`cancelTurn` 明确返回 `false`，不 abort、不假报成功。`supportsTurnCancel` 为 false/缺省。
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
  - 真实 `CliResumeSession`（zcode）取消返回 false；真实 `DshAcpSession` 端到端发出 `session/cancel` 并允许下一回合；
  - `AGENT_SESSION_CANCEL_TURN` 经 utility IPC handler 路由。
- 上述测试不等于 DSH 0.3.0-rc.3 真机验收；DSH-02 对子树取消与全树用量的 blocker 仍然成立。

## 5. 明确不做

- 子树取消（例如自动调用 `session/close` 或宿主进程树兜底）；如需业务要求子树停止，另开 DSH-06 设计。
- Run↔Session 归属与 `TaskExecutor` 的 `runtimeMode=native_session` 最小原生分派由
  [Run ↔ Session 显式归属](./TK_MONEY_AGENT_SESSION_RUN_OWNERSHIP.md) 单独记录（仅宿主写入，
  仍待统一能力门禁、Grant/Permission、预算接入）。
- 权限策略按 Run 授权、全树 token/成本预算、恢复业务副作用。
