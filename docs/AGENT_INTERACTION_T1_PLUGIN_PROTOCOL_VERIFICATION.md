# T1 验证记录：插件化 Runtime 核心与协议补齐（agent-interaction-ts 0.6.0）

> 日期：2026-12-27  
> 依据规格：`docs/TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md`（正文 V1.1，§5.2/§5.4/§6 T1）与迁移规格 V1.2（先文档提交 `277fb38`，后代码实施）  
> TK-Money worktree：分支 `feat/engine-interaction-v0.2-phase2`（本批次只本地提交，未 push）  
> 引擎仓库：`https://github.com/Oh-Agent-AI/agent-interaction-engine`  
> 锁定 bundle：`agent-interaction-ts-0.6.0.cjs`，SHA-256 `3544a4115d7a949e1b7925364bcf317605f0ee7b3befd2d80f5d286434848a48`，大小 `1,034,618` 字节

## 1. 实施方式与边界

- **文档先行**：先提交三份规格对齐（`277fb38`），锁定 wire 字段名后并行派 3 个子代理（E1 Codex/schema、E2 ACP adapter、T1-TK1 宿主薄层），主会话独占引擎核心 `session-manager.ts` / `server.ts` / `registry.ts` / `runtime-plugin.ts` 做插件化重构与统一集成。
- **本阶段 T1 不切业务默认**：`driver-factory.ts`、`service.ts`、`session-adapter-verification.ts` **未改动**，TK-Money 业务运行时仍 100% 走 `legacy`。所有新能力都在薄接入层与 AIE 侧就绪并完成独立测试。

## 2. 引擎仓交付（已 push，CI 全绿）

| 提交 | 内容 | 远程 CI |
|---|---|---|
| `ec3dead` | T1 主体：`RuntimePlugin` 注册表 + family 分发、`AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON`、`host/mcp/handshake`、`effort`/`outputSchema`/`usage`、`cli_mcode` profile、核心去 `runtimeId` 字面量分支 | `success`（run `52111829402`） |
| `88c18f0` | `0.6.0` bundle 真实 Codex / Kimi / Antigravity 模型冒烟证据刷新（全部 `passed: true`） | `success` |

- **插件化与防回潮**：`session-manager.ts` 和 `server.ts` 不含任何 `'cli_...'` 字符串字面量比较（`plugin-registry.test.ts` 读源码正则断言）；测试证明通过 `createSidecarServer({ plugins })` 注入新插件 `cli_future_agent` 后，无需改核心文件即可被 `initialize` 宣告并路由到 ACP 族（未配 launch 报 `engine_not_installed`，未注册 runtime 报 `capability_unsupported`）。
- **统一启动描述**：`AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON` 严格校验形状（非对象 JSON、`args` 非字符串数组、缺 `executable` 一律抛错拒绝启动），优先级为 `显式 options > 统一 JSON > 单引擎旧 env 别名`；H1 不变，会话参数里的 `executable`/`launchSpec` 仍被剥离忽略。
- **内置 profile**：`cli_codex`、`cli_dsh`、`cli_mcode`（0.6.0 新纳入）、`cli_kimi`、`cli_agy`（其中 4 个 ACP profile 齐全；`cli_zcode` 未迁，不在注册表）。
- **协议新增项实测**（`ts/src/sidecar/t1-protocol-integration-e2e.test.ts`，对真实构建 `0.6.0.cjs` 子进程）：
  - `host/mcp/handshake`：sidecar 以 `e_` 请求向宿主查询 `{ sessionId, nativeSessionId }`；宿主返回证据时 ACP `hostMcp.status` 结算为 `ready`（`toolCount: 3`）；宿主返回 `null` 时保持 `pending`，且 `requireHostMcpReady: true` 拒绝发送并保证 0 条 `session/prompt` 到引擎。
  - Codex `effort`（会话默认 `'high'` → 单轮覆盖 `'xhigh'` → 下一轮回落 `'high'`）与 `outputSchema` 原样进入 `turn/start` wire 参数；`usage` 精确回传 6 个非负数值字段（`inputTokens: 120, outputTokens: 45, cachedInputTokens: 10, reasoningOutputTokens: 5, totalTokens: 165, contextWindow: 200000`）且不含 `costUsd`。

## 3. TK-Money 侧 T1 薄层交付（本 commit 本地）

- `src/shared/agent-interaction-contracts.ts`：`sessionOpenResultSchema` 增 `modelUsed`；新增 `agentInteractionTokenUsageSchema`（6 个非负整数字段）与 `AgentInteractionMcpHandshakeParams`；`AGENT_INTERACTION_PROTOCOL_SOURCE` 同步到 `0.6.0` 来源 commit 与 schema 哈希。
- `src/utility/agent-interaction/client.ts`：支持入站 `host/mcp/handshake`（无 `onMcpHandshake` handler 时返回 `null` 结果而非 `-32601`）；类型同步 `effort`/`outputSchema`。
- `src/utility/agent-interaction/session-driver.ts`：
  - 通用能力护照 `aieSessionDriverCapabilitySnapshot` 与常量 `AIE_SESSION_DRIVER_ADAPTER_VERSION = 'aie-ts-session/0.6.0'`；13 个标准 key 全部只含 `unverified` / `unsupported`，无驱动自报 `verified`。
  - 同时支持 `hostMcpServer` 与 `mcpServers`；`recover` 传 `runtimeId`；透传 `effort`/`outputSchema`/`modelUsed`；`turn.completed.payload.usage` 映射进 `AgentPromptResult.usage`。
  - `AgentInteractionSessionHub` 统一合并 `onEventAppend`/`onApproval`/`onMcpHandshake` handler，并对同一 client 复用已有 hub，避免多驱动互相覆盖 handler。
- `src/utility/agent-interaction/runtime-host.ts`（新增）：`AgentInteractionRuntimeHost` 懒启动并发幂等（单 `startPromise`）、共享 hub、`protocolSessionId → mcpSessionId` 绑定与解绑、`onMcpHandshake` 按业务 `mcpSessionId` 路由到宿主回调、`retain()`/`release()` 引用计数、`forKey()` 共享实例、`stop()` 幂等回收。
- `packaging/agent-interaction-lock.json`：锁更新为 `0.6.0` bundle 与 schema 哈希、大小和 `sourceCommit = ec3dead69c294dfbe4f0c5df0487c547ec32fc9e`。

## 4. 实际运行的验证命令与结果（Node `v24.22.3`，PATH 含 `/tmp/tk-test-bin`）

| 命令 | 结果 |
|---|---|
| 引擎仓 `pnpm --dir ts run typecheck` + `pnpm test`（含 pretest build） | `tsc` 0 错误；**Test Files 45 passed (45)，Tests 245 passed (245)**，0 failed 0 skipped（在 T1 新增 E2E 并入全量前另跑一次 45/245；随后单独跑新 `t1-protocol-integration-e2e.test.ts` 2/2 通过） |
| 引擎仓 `0.6.0` 真实 CLI 冒烟（Codex `0.178.0`、Kimi `2.10.2`、AGY `1.6.4`） | 全部 `passed: true` 且模型正文精确匹配（`INTERACTION_SMOKE_OK` / `AIE_KIMI_OK` / `AIE_AGY_OK`） |
| TK-Money `pnpm run typecheck`（node + web） | 通过，0 错误 |
| TK-Money `pnpm run build`（main / preload / renderer） | 通过 |
| TK-Money 默认模式 `vitest run src/utility/__tests__/agent-interaction-*.test.ts` | **7 文件通过 / 1 文件跳过；Tests 61 passed / 3 skipped（64）**，0 failed（H5 通过 lock 哈希自动定位 sibling `0.6.0` bundle 实跑了 18/18；3 个跳过均为需显式 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY` 的真 bundle 联调用例） |
| TK-Money 显式 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY=<0.6.0.cjs>` 跑全部 `agent-interaction-*` | **Test Files 8 passed (8)，Tests 64 passed (64)，0 skipped，0 failed**（含新增跨进程 ACP 握手闭环：宿主 `runtime-host` 绑定业务 `mcpSessionId` → 真实 `0.6.0` sidecar ACP `session/new` 携带 MCP → 反向 `host/mcp/handshake` 回宿主取证据 → `driver.hostMcpStatus === 'ready'` → 提示词回合正常完成 → `close` 确认进程树释放） |

## 5. 进入 T2 前仍需做的事（未宣称完成）

1. `driver-factory.ts` / `service.ts` / `session-adapter-verification.ts` 接入通用 AIE 驱动（保留 `options.createSession` 测试 mock 注入优先级；`sessionAdapterVersion` 对 AIE 后端返回 `AIE_SESSION_DRIVER_ADAPTER_VERSION`；`sessionAdapterConfigDigest` 纳入 `backend`/`adapterVersion` 并修 `inFlight` 键 `:338`）。
2. `runtime-host` 接入 `adeMcp.readClientHandshake` 与 `mcpSessionId` 映射生命周期（含会话关闭/撤销时解绑与引用释放），`verifyAdapter` 在 sidecar 驱动上通过（含 MCP `ready` 与进程树退出确认）。
3. 参数化 `AgentSessionService` 测试通过后，再按门禁做真机隔离 S9 与 AC-14，过门禁前生产默认仍保持 `legacy`；过门禁后按 V1.1 隔离区与 `check-legacy-boundary` 清理 legacy。
