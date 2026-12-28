# TK-Money 侧 Agent Interaction 薄接入层验证记录（M1 宿主侧 + OI-2 联调子集）

> 后续更新：薄接入层在 AC-13 工作包中已将锁定版本升级至 `agent-interaction-ts@0.2.3` 并新增 `AgentInteractionSessionDriver`，最新记录见 [AC-13 验证记录](AGENT_INTERACTION_AC13_H5_CONFORMANCE.md)。  
> 日期：2026-12-27  
> 分支 / worktree：`feat/engine-interaction-v0.2-phase2`（仅 worktree 本地提交，未 push）  
> 引擎仓库：`https://github.com/Oh-Agent-AI/agent-interaction-engine`，commit `d284be9540d3f4013de1bfc18ad9c37b001cb355`  
> 线协议：`agent-interaction/v1`；实现 `agent-interaction-ts` `0.2.0`（coreVersion / adapterVersion 均为 `0.2.0`）

## 1. 本次交付范围与边界

- `src/shared/agent-interaction-contracts.ts`：与引擎仓 `ts/src/client-protocol/schema.ts` 对齐的 zod 契约与类型，记录来源仓库、来源提交、schema 文件 SHA-256（`3f9493bc…`）与 git blob SHA-1（`81dcc33e…`）。
- `packaging/agent-interaction-lock.json`：锁定 `agent-interaction-ts` `0.2.0` 四个产物（`.cjs`、`protocol-v1.schema.json`、`THIRD_PARTY_NOTICES`、`Orca-LICENSE`）的 SHA-256 与字节大小；`.cjs` SHA-256 = `1e414089b0ddc427c364bea0cfd3df6343c5fc107f48a11135a506cb9576789a`。
- `src/utility/agent-interaction/`：
  - `client.ts`：`AgentInteractionClient`，JSONL 双向协议、请求前缀 `h_`（响应 sidecar 的 `e_` 请求）、硬上限 8MiB（超帧即断连并拒绝全部在途请求）、typed response 校验、RPC 错误解析（`protocolError` / `failureKind` / `retryable`）、超时与断连区分“是否可能已到达引擎”（`mayHaveReachedEngine` / `outcomeUnknown`），崩溃后绝不自动重发或接收新请求。
  - `process-manager.ts`：`AgentInteractionProcessManager`，staged 产物强制 size + SHA-256 + 非 symlink 校验后才 spawn；独立 `0700` 技术 cwd（退出时清理）；受控环境变量（`AGENT_INTERACTION_CODEX_BINARY` 只来自宿主配置/环境，不来自模型参数）；`initialize` 协议与 core/adapter 版本核对；崩溃看护只通知不自动重启；`stop()` 走 `shutdown` → stdin EOF（sidecar 自清进程树）→ 超时 `SIGKILL`。
  - `backend-selector.ts`：默认 `legacy`；`agent-interaction-ts` 仅按显式策略对 `cli_codex` 开放；`agent-interaction-rs` 当前显式不可用；`configDigest` 纳入 `backend / coreVersion / adapterVersion / protocolVersion`；首次 dispatch 后禁切 backend；出错只返回对账计划（`result_unknown` 或 `failed`），`allowBackendSwitch: false`、`allowAutomaticResend: false`；验证记录不跨 backend 复用。
  - `event-bridge.ts`：单队列串行处理；`eventId` 去重（重复 durable 请求幂等返回原 `hostSeq` 的 `journalAck`）；核对 `sessionId + generation` 拒收旧代事件；durable 事件在宿主技术接收器成功后才返回 `accepted: true`；`journalAck` 不作为业务完成或签收；`diagnosticRef` 脱敏。
  - `approval-bridge.ts`：无回调、异常、超时、过期、非枚举裁决、会话 generation 漂移一律 `reject`；返回的 `requestId / generation / paramsDigest` 只取原请求字段。
  - `recovery.ts`：每次恢复绑定新 generation；只有 `outcome='resumed'` 且 `resumeProof.method !== 'none'` 才标 `continuityVerified: true`；`recreated` 显式标 `requiresContextRebuild: true`；`openToolCalls` 中 `unknown` 映射为 `result_unknown` 对账，绝不自动重发外部动作。
- `scripts/stage-agent-interaction.mjs`（附 `.d.mts`）：从已构建 dist 复制（拒绝 symlink）到目标目录，写入前后核对 lock 哈希与大小，生成确定性 `manifest.json`；已加入 `package.json` 的 `stage:agent-interaction` / `verify:agent-interaction` 脚本与 `.gitignore`（`resources/agent-interaction/`）。
- 规格文档 `docs/TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md` 中仓库名/路径同步为实际落地的 `agent-interaction-engine` 与 `Oh-Agent-AI/agent-interaction-engine`。

## 2. 明确未做 / 未宣称完成

- **未改动 `createSessionDriver` 或任何默认派发路径**：业务运行时当前仍 100% 走 `legacy`。`AgentInteractionProcessManager` 等模块由宿主显式实例化调用，尚未接入 `AgentSessionService` 主链路。
- **未宣称 M2 准入门禁通过**：真实隔离环境 S9 九项、AC-13（H5 九项）跨 backend 参数化 conformance、AC-14（H1～H4）原生 shell 沙箱真机攻击复测、Electron 打包后 sidecar 随包验收均未执行。
- 真实 Codex 模型正文生成在引擎仓侧因账号额度窗口限制暂未验证（sidecar 侧已验证到 `session/open` / `close(tree_cleared)` / `recover(resumed, thread_resume_rpc)`）。

## 3. 实际运行的验证命令与结果（Node `v24.22.3`）

PATH 前缀：`export PATH="/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/Users/em/.local/bin:$PATH"`，全程未在 worktree 执行 `pnpm install`，未改动 `resources` 软链。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck`（`typecheck:node` + `typecheck:web`） | 通过，0 错误 |
| 定向 Vitest（4 个测试文件，无 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY`） | 29 passed / 1 skipped（真 sidecar 联调用例按 `runIf` 如实记为跳过） |
| 定向 Vitest + `TK_MONEY_AGENT_INTERACTION_TS_ENTRY=<engine>/ts/dist/agent-interaction-ts-0.2.0.cjs`、`TK_MONEY_TEST_CODEX_BINARY=/usr/local/bin/codex` | 4 文件 30/30 全过；真 sidecar 联调实测：lock SHA-256 校验通过、`initialize` 握手返回 `0.2.0`、`cli_zcode` open 显式 `capability_unsupported`、真实 Codex `session/open`（返回真实 `nativeSessionId`）→ `session/close` 返回 `tree_cleared`、`stop()` 干净退出 |
| `node scripts/stage-agent-interaction.mjs --from <engine>/ts/dist --out <临时目录>` 及 `--verify-only <临时目录>` | 通过；manifest 无本机绝对路径与时间戳，`.cjs` 权限 `0755`；未写入 worktree `resources/` |
| `pnpm run build` | 通过（main / preload / renderer 全部构建成功，仅有仓库原有 chunk 提示） |

测试覆盖点：8MiB/自定义上限超帧断连、`h_`/`e_` 双向帧与分片重组、崩溃/EOF 后 `outcomeUnknown` 且不自动重发、发送超时忽略迟到响应、审批超时/异常/generation 漂移 fail-closed、`eventId` 幂等 ack 与 `persist` 失败不推进游标、staged 篡改（size / 同长改内容 / symlink）拒绝启动、core 版本不匹配清理子进程、假引擎崩溃码 17 看护且不自动重启、忽略 `shutdown` 和 EOF 的假 sidecar 被 `SIGKILL` 回收、backend 首次 dispatch 后禁切、恢复三种 outcome 与旧 generation 拒收、legacy Home 锁文件名 `.tk-money-exec.lock` 一致性。
