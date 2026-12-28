# T2-a 验证记录：业务会话服务接入 AIE sidecar 与跨 backend 指纹隔离（默认仍 legacy）

> 日期：2026-12-27  
> 依据规格：`docs/TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md`（正文 V1.1，§5/§6 T2）  
> TK-Money worktree：分支 `feat/engine-interaction-v0.2-phase2`（本地提交，未 push）  
> 锁定 bundle：`agent-interaction-ts-0.6.0.cjs`（`packaging/agent-interaction-lock.json`，SHA-256 `3544a4115d7a…`）  
> **业务默认状态**：未显式传 `options.agentInteraction` 策略时，`AgentSessionService` 仍 100% 使用原 `legacy` 驱动；只有显式设置 `agentInteraction.defaultBackend` 或 `runtimeBackends[runtimeId]` 才走 AIE sidecar，且**无任何运行失败自动回退 legacy 重发的代码路径**。

## 1. 改动范围与设计要点

### 1.1 `src/utility/agent-session/session-adapter-verification.ts`

- `sessionAdapterConfigDigest` 新增可选 `backend?: string`：
  - **仅当传入时**写入哈希 payload 的 `backend` 字段；legacy 路径调用不传 `backend`，因此 legacy 的 `configDigest` 哈希值与修改前**字节级一致**（`dsh-acp-antigravity.test.ts` 等按固定哈希比对指纹的测试全部原样通过）。
  - sidecar 路径在 `service.sessionAdapterFingerprint` 传入 `backend: 'agent-interaction-ts'`。
- `ensureSessionAdapterVerified` 的 `inFlight` 去重键从 `` `${expected.runtime}@${expected.configDigest}` `` 改为 `` `${expected.runtime}@${expected.adapterVersion}@${expected.configDigest}` ``，防止同 configDigest 下不同 `adapterVersion` 的并发探测共用同一个 Promise。

### 1.2 `src/utility/agent-session/driver-factory.ts`

- `sessionAdapterVersion(runtimeId, backend = 'legacy')` 新增可选第二参数：单参数调用返回值不变（`kimi-acp.test.ts` 等现有测试不受影响）；显式 `backend === 'agent-interaction-ts'` 时返回独立标识 `AIE_SESSION_DRIVER_ADAPTER_VERSION`（`'aie-ts-session/0.6.0'`）。由于 `session-capabilities.ts` 按 `driverPassport.adapterVersion === entry.adapterVersion` 过滤宿主观测记录，旧 legacy verified 记录不会被 sidecar 借用，反之亦然。

### 1.3 `src/utility/agent-interaction/lazy-handle.ts`（新增）

- `LazyAgentInteractionSessionHandle`（实现 `AgentSessionHandle`）：
  - 包装 `Promise<AgentInteractionSessionDriver>`（由共享 `AgentInteractionRuntimeHost` 异步创建），预计算同步可读的 `capabilityPassport`、`capabilities`、`supportsTurnCancel`，满足 `service.ts` 在 `start()` 前同步读取护照的既有流程；
  - 事件与 `promptOptions` 原样透传给内部驱动一次（不重复回调）；`close()` 在内部驱动就绪前被调用会先标本地关闭、就绪后立即关会话；
  - `closeSession` / `stopOwnedProcess` / `waitForExitConfirmed` 委托给内部驱动的会话级进程树回收实现（**只杀本会话的引擎子进程树，不动共享 sidecar**）。
- `toProtocolMcpServersFromAcp`：把宿主 ACP HTTP 声明（`headers` 中 `Authorization: Bearer <token>`）或协议形态条目转为协议 `hostMcpServers: [{ name, url, token }]`（非 HTTP 条目忽略，不改写成命令）。

### 1.4 `src/utility/agent-session/service.ts`

- `AgentSessionServiceOptions` 新增可选 `agentInteraction?: AgentInteractionServiceBackendOptions`（策略 + sidecar `processManagerOptions`）。
- 驱动选择顺序（`buildSessionDriver` 的 `create` 闭包）严格为：
  1. `cli_zcode` + `createCliSession`（原有兼容注入不变）；
  2. **`this.options.createSession` 测试 mock 注入最高优先**（保护全量测试不会因为改 policy 而真 spawn sidecar）；
  3. `sessionBackendFor(runtimeId) === 'agent-interaction-ts'` → `buildAgentInteractionHandle`（`cli_zcode` 若被误配为 sidecar 显式抛错，不静默回退 legacy）；
  4. 原 `createSessionDriver` legacy 驱动。
- **业务与探测同源**：`buildSessionDriver` 是业务会话与 `verifyAdapter` 共用的唯一构造入口，因此策略切到 sidecar 时 `verifyAdapter` 探测的就是生产 sidecar 驱动配置（同一 MCP 签发路径 `attachCodexHostTools` / `adeMcp.issueSessionConfig`、同一 `onPermission` 回调）。Codex 业务工具挂载仍走宿主 `attachCodexHostTools` 签发的 `hostMcpServer` 原样传给 sidecar。
- **`AgentInteractionRuntimeHost` 宿主接线**（按 `AgentSessionService` 实例持有，懒创建）：
  - Codex binary 解析：优先用显式 `codexExecutable`；否则用宿主 `resolveCliCommand('cli_codex')`；若解析结果带 `prefixArgs`（如 `node script.js`），在 `<dataDir>/agent-interaction/codex-sidecar-launch.sh` 生成 `0700/0755` shell 包装脚本（单引号安全转义 `"$@"`），确保 sidecar `spawn(codexExecutable, ['app-server', ...])` 可直接执行。
  - 对策略路由到 AIE 的 ACP runtime，用宿主 `resolveCliCommand(rt)` + `ACP_LAUNCH_PROFILES` 自动组装 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON`（调用方在 `processManagerOptions.extraEnv` 显式给的 launch JSON 按 runtime 覆盖默认值，方便测试与受控配置）。
  - `host/mcp/handshake` 回调直接接 **`this.adeMcp.readClientHandshake(mcpSessionId)`**（宿主真实 MCP 握手观测事实，不来自 sidecar 自报）。每个 sidecar 会话的 `mcpSessionId` 绑定到真实业务会话 ID / 探测 ID，协议 `sessionId` 用每次句柄独立的随机 ID（避免同业务会话重开时协议 ID 撞车）。
- **生命周期回收**：`closeAll()` 触发 sidecar runtime host 异步 `stop()`；`closeAllAndWait(timeoutMs)` 同时 `await Promise.all([manager.closeAllAndWait, runtimeHost.stop()])`，保证测试和宿主退出时能等到共享 sidecar 与其全部子进程退出。

## 2. T2-a 新增集成测试（`src/utility/__tests__/agent-interaction-service-integration.test.ts`）

全部对**真实构建并经过 lock SHA-256 校验的 `0.6.0.cjs` sidecar 子进程**、真实 `AgentSessionService`、真实 `AdeStore` 和真实 `AdeMcpHost` HTTP 服务运行（无任何 `ade.sqlite` 插假数据）：

1. **默认与测试隔离保护**：默认 `sessionAdapterFingerprint` 与纯 legacy 指纹逐字段相等；即便配置了 sidecar 策略，显式传入 `options.createSession` mock 仍优先被调用且不会启动 sidecar。
2. **`cli_codex` sidecar 全链路**：
   - sidecar 指纹 `adapterVersion`（`aie-ts-session/0.6.0`）与 `configDigest` 均不同于 legacy 指纹；
   - `service.verifyAdapter('cli_codex')` 返回 `ok: true, outcome: 'verified', mcpAttached: true, hostMcpStatus: 'ready', closed: true, processExited: true`；
   - `ensureSessionAdapterVerified(force: true)` 写入宿主验证表后，按 sidecar 指纹 `freshSessionAdapterVerification` 查到 `verified`，按 legacy 指纹查询结果为 **`null`**（跨 backend 零借用，真 SQLite 验证）；
   - `service.open` 建立真实业务会话且 `hostToolsAttached(session.id) === true`；`service.send` 文本经 AIE sidecar 发送并返回假引擎回放（`REPLY:` 与原文），假引擎日志确认只收到 1 次 `turn/start`；`service.closeSession` 正常关闭。
3. **ACP `cli_agy` sidecar 真 MCP 握手与真实工具调用（为 `ade_context_search` 检索工具链路的底座）**：
   - 测试用假 ACP Agent 在 `session/new` 收到协议下发的 `mcpServers` 后，用其中的 Bearer token 对宿主真实 `AdeMcpHost` HTTP 端口实际执行 `initialize` → `notifications/initialized` → `tools/list`；
   - sidecar 通过跨进程 stdio `host/mcp/handshake` 请求回到宿主 `runtime-host`，按绑定查出业务/探测 `mcpSessionId` 并返回宿主 `readClientHandshake` 真实观测证据 → sidecar 驱动 `hostMcpStatus` 结算为 `ready`；
   - `verifyAdapter('cli_agy')` 返回 `verified`；`service.open` 后 `service.hostToolsAttached(session.id) === true`；
   - `service.send` 时假 Agent 真实调用宿主 MCP `tools/call`（`ade_work_order_read`），宿主返回成功结果（`MCP_TOOL_CALL_OK` 且工具调用日志 `hasResult: true`）。

## 3. 实际运行的测试命令与结果（Node `v24.22.3`，PATH 含 `/tmp/tk-test-bin`）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck`（node + web） | 通过，0 错误 |
| `pnpm run build` | 通过（main / preload / renderer 全部构建成功） |
| `pnpm exec vitest run src/utility/__tests__/agent-interaction-service-integration.test.ts` | **1 文件通过，3/3 测试通过，0 跳过**（内部 3 个用例全部对真实 lock 校验过的 `0.6.0` bundle 实跑：`verifyAdapter` 双 runtime verified、真 SQLite 跨指纹隔离、Codex 真实业务 `send`、ACP 真 MCP 握手与 `tools/call`） |
| 受影响回归批次：grep 出引用 `agent-session/service` / `driver-factory` / `session-adapter-verification` 的 72 个测试文件（含新增集成测试共 73 个文件入参，其中 1 个已含在列表去重内按 Vitest 实收 72 个文件计） | **Test Files 69 passed / 3 skipped（共 72）；Tests 855 passed / 4 skipped（共 859）；0 failed**。3 个跳过文件均为仓库原有的真机可选验收文件（`real-d5e-runtime-acceptance`、`real-machine-adapter-probe`、`real-manager-orchestrator-acceptance`），与本次改动无关，默认按环境变量跳过 |

补充说明：T2-a 已完成“业务服务接线 + 指纹隔离 + 双 runtime `verifyAdapter` 实测通过 + 默认仍 legacy + mock 注入零干扰”。尚未执行 T2-b（真实模型隔离项目 S9 九项、`ade_context_search` 真实模型调用验收与 AC-14）和 T2-c（默认切流与物理清理 legacy 文件）。
