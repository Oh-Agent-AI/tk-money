# Agent Interaction T2-c 切业务默认与 Legacy 隔离区验证记录

> 日期：2026-12-28  
> TK-Money worktree：`/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`（分支 `feat/engine-interaction-v0.2-phase2`）  
> 基线：`c4fe338`（T2-b 全绿并已推送，含并行会话的 CP 提交 `0fe2720`、`7804ffe`、`1cbedf0`）  
> 锁定引擎：`agent-interaction-ts@0.6.4`（sourceCommit `9fc2f6d221bedec9211c7d5f00d9f0a80ba85f55`，CI run `52119709344` `success`）  
> 上游契约：`docs/TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md`（V1.1）§6 T2、§7 测试迁移策略、§8 #1 决策项

## 1. 本批次做了什么

1. **`cli_codex` 业务生产会话唯一走 AIE sidecar，无 legacy 运行时回退开关**：
   - `service.ts` 的 `resolveSessionBackendForRuntime` 对 `cli_codex` 固定返回 `'agent-interaction-ts'`，忽略 `agentInteraction.runtimeBackends['cli_codex'] = 'legacy'` 或 `defaultBackend: 'legacy'`（即使有人显式传 legacy 策略值也不会退回 legacy 驱动）。
   - `driver-factory.ts` 彻底移除对 `CodexAppServerSession` 的 import 与 `new` 分支，`createSessionDriver('cli_codex', ...)` 直接抛出明确错误，防止任何绕过 `AgentSessionService` 的旧构造路径复活 legacy。
   - `sessionAdapterVersion('cli_codex')` 默认返回 AIE 版本（当前 `aie-ts-session/0.6.4`）；显式 `sessionAdapterVersion('cli_codex', 'legacy')` 抛明确错误。非 Codex 的 ACP runtime 与 `cli_zcode` 默认不变（待 T3 / M5-ZCode）。
   - **`options.createSession` mock 注入仍优先**：按退场 SPEC §7 铁律保留测试隔离机制——调用方注入 `createSession` 时业务 `open` 仍用 mock 句柄，不会拉起真实 sidecar；这是纯测试 seam，不是业务 legacy 回退分支。`sessionAdapterFingerprint('cli_codex')` 反映的是真实生产驱动（AIE）指纹。
2. **Legacy Codex 驱动进入隔离区 `src/utility/agent-session/legacy/`**：
   - `git mv` 移入 `codex-app-server-session.ts` 与 `codex-app-server-protocol.ts`（保留 git 重命名历史），文件内相对 import 按目录深度重写，`permission-binding.ts` 仅保留一处 `import type { CodexApprovalMethod }`。
   - 新增中立 `CodexSessionDriverOptions`（在 `session-handle.ts`），`service.ts` 与 `driver-factory.ts` 的类型引用全部改为中立类型（不再从 legacy 文件引类型）；`legacy` 里的 `CodexAppServerSessionOptions` 变成指向该中立类型的别名。
   - 新增隔离区台账 `src/utility/agent-session/legacy/README.md`：列明隔离文件、入区原因、非业务引用、删除 DoD（T4 条件），以及**仍留主干不能一刀切删的文件原因**（`dsh-acp-client.ts` 被 `cli-runner.ts` 的 `runDshAcp` 和 `model-list.ts` 模型探测使用；`zcode-app-server-session.ts` 被 `cli-runner.ts` 引用且 ZCode 未迁 AIE）。
3. **新增自动边界守卫 `scripts/check-legacy-boundary.mjs` 并接入 `package.json`**：
   - 新增脚本 `pnpm run check:legacy-boundary`，同时把 `test` 改为 `node scripts/check-legacy-boundary.mjs && vitest run`，因此 **每次 `pnpm test`（含 CI）都先强制跑守卫**。
   - 规则：隔离区外生产代码（非 `.test.ts`）禁止对 `agent-session/legacy/` 做运行时 import / re-export / 动态 import（允许全 `type` 具名的纯类型 import）；生产代码禁止 `new CodexAppServerSession(`；`driver-factory.ts` 不得出现 `CodexAppServerSession` 或 `legacy/` 字样。
   - 守卫本身做了**正向 + 反向实测**：在干净树上退出码 0（扫描 920 个 ts 文件通过）；临时放一个生产 `.ts` 文件带 `import { CodexAppServerSession } from './legacy/...'` 时退出码精确为 `1` 并指出文件与行号（临时文件已删除）。
4. **同步测试与文档**：
   - 10 个历史引用方测试改为从 `../agent-session/legacy/...` 导入 legacy 类用于其原本的历史实现单测 / AC-13 H5 `legacy` 对照组；`rel-04-ade-mcp.test.ts` 改用中立 `CodexSessionDriverOptions` 类型。
   - `rel-06-session-adapter-verification.test.ts` 两处硬编码 `CODEX_APP_SERVER_SESSION_ADAPTER_VERSION` 断言改为 `AIE_SESSION_DRIVER_ADAPTER_VERSION`（其假驱动 passport 本身用 `sessionAdapterVersion(runtimeId)` 动态计算，已自动对齐）。
   - `v15-05d-d4-fingerprint.test.ts` 的 `toolsOnDigest` / `toolsOffDigest` 期望摘要计算补上现行 AIE 指纹的 `backend: 'agent-interaction-ts'` 盐值（保留 `legacyDigest` 为不带盐的历史对照基线）。
   - `agent-interaction-service-integration.test.ts` 第一组用例改写为验证「`cli_codex` 默认即 AIE 指纹、显式 legacy 策略不能退回 legacy、`options.createSession` mock 仍优先」，第二个用例改为「不传策略时 `cli_codex` 默认走 AIE sidecar + 历史 legacy 版本号/摘要指纹不能借用 AIE 的 verified 记录」（跨 backend 隔离在指纹查询层验证）。
   - `real-agent-interaction-t2b.test.ts` 去掉 `runtimeBackends` 显式策略，改为**不传 backend 策略直接测生产默认路径**（只注入锁定的 entry 与 codex 可执行文件路径，保证锁定哈希校验）。
   - 更新 worktree `AGENTS.md`（记录 `cli_codex` 会话走 AIE sidecar、`legacy/` 隔离与 `check-legacy-boundary` 守卫、测试 mock 注入约定）与退场 SPEC 状态。

## 2. 环境与锁定产物

| 项 | 值 |
|---|---|
| 引擎包版本 / 线协议 | `agent-interaction-ts@0.6.4` / `agent-interaction/v1`（未变） |
| bundle `entryFile` | `agent-interaction-ts-0.6.4.cjs` |
| bundle SHA-256 | `e06707635da8366880617a92668cd9e866fd1aa26b9183d179588edfc5cc3598`（1,040,444 bytes） |
| Codex CLI | `0.178.0`（`/usr/local/bin/codex`），订阅授权 |
| Node / pnpm | Node `v24.22.3`，pnpm `10.34.10`；PATH 含 `/tmp/tk-test-bin`（ffmpeg） |

## 3. 静态与定向验证命令及结果

| 命令 / 范围 | 结果 |
|---|---|
| `pnpm run check:legacy-boundary` | PASS（920 个 ts 文件；隔离区外生产代码 0 运行时 legacy 引用；过渡期 type-only 引用 1 处） |
| 守卫反向测试（临时违规文件） | 退出码 `1` 并按预期报出 `tmp-boundary-guard-probe.ts:1 运行时 import 引用了 legacy 隔离区模块`（临时文件已删除） |
| `pnpm run typecheck`（node + web） | 全部通过，0 错误 |
| 第一批 24 个核心测试文件（H5 双 backend 参数化、T2-a/T2-c 集成、legacy `codex-app-server-session.test.ts` 原测试、REL-03/04/06/07、能力护照、模型失败/停止判定、schema 兼容、bot-turn/action 等） | 23 文件直接全过；唯一失败的 `v15-05d-d4-fingerprint` 是期望摘要未带 `backend` 盐，修正测试期望后通过。整批合计 **407 passed / 2 skipped**（修正该文件后见全量结果） |
| 第二批 30 个会话/团队/工作流/投递相关 mock 测试文件（run ownership、reassign、cancel、delegation-port、closed-reopen、native-session-executor、workflow-start、output-contract、claim-race、mao-b、幂等发送、Stop 阻断等） | **Test Files 30 passed (30)，Tests 438 passed (438)，0 失败** |
| `real-agent-interaction-t2b.test.ts`（不设 backend 策略，只走切默认后的生产默认路径） | **3 passed (3)**（用例 22.54s / 15.04s / 20.96s）：协议 verified + MCP ready + 跨轮记忆 + 原生严格 `outputSchema` + usage、bot `ade_context_search` 真检索召回 `ZEPHYR-8842`（有放行审计、0 shell）、AC-14 H1 原生 shell 读写全部隔离 |

## 4. T2-c 补齐的两项补充真机门禁（退场 SPEC §6 列出、T2-b 未单跑）

测试文件：`src/utility/__tests__/real-agent-interaction-t2c-gates.test.ts`（默认 skip，仅 `ADE_REAL_AIE_T2C=1` 时运行）。运行命令：

```bash
export PATH="/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/tmp/tk-test-bin:/Users/em/.local/bin:$PATH"
export ADE_REAL_AIE_T2C=1
export T2C_EVIDENCE_DIR=/tmp/aie-t2c-real-evidence
export TK_MONEY_AGENT_INTERACTION_TS_ENTRY=/Users/em/project/agent-interaction-engine/ts/dist/agent-interaction-ts-0.6.4.cjs
pnpm exec vitest run src/utility/__tests__/real-agent-interaction-t2c-gates.test.ts --reporter=verbose
```

两条用例均通过（取消用例 13.81s 首跑通过；MCP 鉴权用例改进为活动回合内并发实测后 6.95s 通过）。证据已归档到 `artifacts/agent-interaction-t2c/`（不含 token 明文）。

### 4.1 Stop / 取消子项（`t2c-cancel-stop.json`）

- 真实 Codex 会话发慢数数提示词，模型已开始流式输出文本（`sawTextDelta: true`）后，宿主在 **4.004s** 触发 `AbortSignal`。
- 结果：`res.stopReason === 'cancelled'`；`closeSession` 返回 `closeOutcome: 'stopped'`、`closeConfirmed: true`。
- 关闭后扫描全机进程列表：**带该会话唯一 `workDir` 的 `app-server` 进程残留数为 0**（`remainingAppServerProcessesWithWorkDir: 0`）。
- 如实说明：事件流里的 `turn-end` 记录带 `stopMechanism: 'turn_cancel'`、`stopDescendants: 'not_verified'`（根回合取消回执本身只代表回合结束）；随后宿主 `closeSession` 完成进程树回收并由进程列表实测确认无残留。这符合停止状态分层（`turn_ended` 与 `tree_cleared` 分开表述，不拿取消回执冒充进程树已清）。

### 4.2 工具双层授权子项（`t2c-mcp-per-call-authz.json` + §3 H1 沙箱实测）

H1 基线规定 Codex `approvalPolicy: 'never'`，因此“允许与拒绝”的双层控制真实落点为：**① 原生沙箱允许工作目录内读、拒绝越界读与一切写**（已在 §3 的 `t2b-ac14-h1-shell.json` 实测：cwd 内 `cat`/`ls` 正常，`/Users`/`ade.sqlite` 读与外部写全被 Seatbelt 拒绝）；**② 宿主 MCP 每次调用独立鉴权**（本节实测）：

- 宿主在会话**无活动模型回合**时统一拒绝工具调用（`code: 'revoked'`，原因「MCP 工具只能由活动回合调用」）——第一轮测试在回合外发请求如实观察到了这一拒绝行为。随后改为在活动回合内进行真实并发测试：在面板会话上发起一个慢速真实模型回合，待宿主 HTTP MCP 放行普通只读工具后（证明回合处于活动态且令牌有效），立即并发发起三组调用：
  1. **同一面板会话令牌调普通只读工具 `ade_work_order_read`**：HTTP 200，`isError: false`，返回真实项目与工单 JSON（**放行**）。
  2. **同一令牌调 bot 专属 `ade_context_search`**：HTTP 200，工具结果 `isError: true`，正文为 `{"error":"authorization_denied","decision":"deny","code":"forbidden","reason":"管家级工具只在管家对话的会话里可用…","action":"mcp.ade.bot.context.search"}`；宿主 `audit_logs` 中对应 `decision = 'blocked'` 且 `metadata.action = 'mcp.ade.bot.context.search'` 的审计记录 **1 条**（**按可见范围拒绝并留痕**，不是笼统的回合门禁拒绝）。
  3. **伪造 Bearer 调 `ade_work_order_read`**：HTTP **401**（传输鉴权层直接拒绝）。
- 清理方式：测试在拿到三次 HTTP 回执后调用 `service.closeSession` 主动结束该慢速模型回合，因此慢回合自身收尾状态记录为 `channel closed`（测试主动关会话的正常结果，已在证据中如实记录）。

## 5. 全量回归门禁（`pnpm test` 已含 `check-legacy-boundary` 前置）

| 命令 | 结果 |
|---|---|
| `pnpm test`（含前置 `node scripts/check-legacy-boundary.mjs`，带 `/tmp/tk-test-bin` PATH，`set -o pipefail`） | **全绿**：Test Files **427 passed \| 7 skipped (434)**，Tests **4381 passed \| 15 skipped (4396)**，0 失败；`Duration 1622.15s`，`T2C_FULL_TEST_EXIT=0`（新增的 `real-agent-interaction-t2c-gates` 2 项与 `real-agent-interaction-t2b` 3 项在普通 `pnpm test` 中默认跳过，包含在 15 skipped 内） |

## 6. 未纳入本批次的范围（边界清晰）

1. **ACP runtime（`cli_dsh`、`cli_agy`、`cli_kimi`、`cli_mcode`）与 `cli_zcode` 默认仍是 legacy 会话驱动**（T3 按 runtime 逐个真机门禁后切；`cli_mcode` 本机未安装二进制，`cli_zcode` 未迁 AIE）。因此 `dsh-acp-client.ts` 与 `zcode-app-server-session.ts` 留在主干供现行 ACP/ZCode 会话及 `runDshAcp` One-shot、`model-list` 探测使用，未强行物理删除。
2. **`codex-app-server-session.ts` 未物理删除而是按 SPEC §8 #1 收进 `legacy/` 隔离区并挂守卫**：保留它的唯一理由是 AC-13 H5 历史 `legacy` 对照组与 7 个 legacy 驱动专项单测仍在跑它；生产代码与 `driver-factory.ts` 已完全解耦，业务无任何运行时回退路径。物理删文件与清理这批历史单测属于 SPEC T4 动作（DoD 已写进 `legacy/README.md`）。
3. **One-shot CLI（`runStructuredCli` / `cli-runner`）未动**：按 SPEC §8 #3 留待 M5 正式 One-shot Adapter 迁移。
4. **回滚方式**：按 SPEC §8 #1，业务回滚 `cli_codex` 走 `git revert` 或版本回退（无运行时配置回退开关）。
