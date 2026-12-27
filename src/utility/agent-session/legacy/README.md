# Legacy 会话驱动隔离区（Quarantine）

本目录存放**业务已切换、但暂时保留用于历史基线对照或特定测试引用的 legacy 驱动源码**，是物理删除（退场 SPEC T4）前的过渡隔离区，**不是运行时可回退分支**。

## 硬边界（由 `scripts/check-legacy-boundary.mjs` 强制，`pnpm test` 前自动运行）

1. `src/` 下的生产代码（非 `.test.ts`）**不得**从 `agent-session/legacy/` 做运行时 `import` / `export from` / 动态 `import()`（纯类型 `import type` 仅在白名单过渡期允许，当前唯一一处是 `permission-binding.ts` 引 `CodexApprovalMethod` 类型）。
2. 生产代码（`driver-factory.ts` / `service.ts` 等）**不得** `new CodexAppServerSession(`；`driver-factory.ts` 也不得出现 `CodexAppServerSession` 标识符。对 `cli_codex` 调用 `createSessionDriver` 会直接抛错，不静默构造 legacy 驱动。
3. `cli_codex` 在 `AgentSessionService` 中恒走 AIE sidecar 驱动（`resolveSessionBackendForRuntime` 对 `cli_codex` 固定返回 `'agent-interaction-ts'`），`options.createSession` 仅作为测试 mock 注入点保留（SPEC §7）。
4. 测试文件允许引用本目录做历史实现单测或 AC-13 H5 `legacy` 对照组；新增此类测试需在 PR 中说明为什么不能改用 AIE 驱动参数化断言。

## 台账

| 隔离文件 | 原路径 | 入区原因 | 业务/非业务引用现状 | 删除条件（DoD） |
|---|---|---|---|---|
| `codex-app-server-session.ts` | `src/utility/agent-session/codex-app-server-session.ts` | `cli_codex` 已通过 T2-b 真机门禁（AIE 0.6.4），业务默认切 AIE，legacy Codex 会话类不再进业务构造 | 生产代码 **0** 运行时 import（`options` 类型已抽到中立 `session-handle.ts` 的 `CodexSessionDriverOptions`）；引用方为历史驱动单测与 AC-13 H5 legacy 对照组等测试 | 退场 SPEC T4：将跨 backend 共性断言并入 AIE 参数化测试（禁止靠删测试凑绿），清理或改写 `new CodexAppServerSession` 的测试引用后删文件，并删除本行台账 |
| `codex-app-server-protocol.ts` | `src/utility/agent-session/codex-app-server-protocol.ts` | 随 `CodexAppServerSession` 一起隔离的 legacy Codex JSON-RPC 协议类型与 item 映射辅助 | 生产仅 `permission-binding.ts` 有一处 `import type { CodexApprovalMethod }`；其余为上述测试 | 与上一项同步处理（`permission-binding.ts` 清理 Codex 分支后解除 type import） |

## 仍在主干 `agent-session/`、`runtime/` 的未退役 legacy 文件（未入本目录的原因）

- `../dsh-acp-client.ts`（ACP 会话与工具实现）：仍被以下**非 AIE**路径使用，T3（ACP runtime 切 AIE）及 One-shot/模型探测迁移完成前**不能整删或移入隔离区**：
  - `src/utility/runtime/cli-runner.ts` 调用 `runDshAcp`（One-shot CLI 通道）；
  - `src/utility/runtime/model-list.ts` 用 `DshAcpSession` 与 `probeDshModelList` 做模型列表探测；
  - `driver-factory.ts` 在未切 AIE 的 ACP runtime（`cli_dsh`、`cli_agy`、`cli_kimi`、`cli_mcode`）上仍经 `createSessionDriver` 构造它。
- `../zcode-app-server-session.ts`：`cli_zcode` 未迁入 AIE（`cli-runner.ts` 还引用 `runZcodeAppServer`）；`cli_zcode` 在 `service.ts` 中若被显式指定 AIE backend 会明确报错而非静默回退。
- `../cli-resume-session.ts`：CLI resume 半退役适配器（SPEC T4 表列为独立技术债工作包清理）。
- `permission-binding.ts` / `driver-events.ts` / `session-handle.ts` / `session-manager.ts` / `session-capabilities.ts` / `stop-result.ts`：宿主中立契约与生命周期组件，属于现行架构，永久保留（不为 legacy 专属）。
