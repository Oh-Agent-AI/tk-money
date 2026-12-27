# TK-Money 业务 Legacy 退场与 AIE 切换规格 V1.1

> **正文版本**：V1.1（2026-12-27 增补“业务层/引擎层分维护、接入新 Agent 在引擎层插件化适配”架构契约，含 AIE 核心去 `runtimeId` 分支重构）  
> 状态：**实施中**——T1（薄层通用驱动/护照/`RuntimePlugin` 分维护契约）、T2-a（`AgentSessionService` 接入 sidecar 策略路由、指纹隔离）、T2-b（`cli_codex` 隔离真模型冒烟、管家真实调 `ade_context_search`、AC-14 H1 shell 隔离、真实 Electron S9 九项含回放，已全量 `pnpm test` 绿并推送 `c4fe338`）均已完成（验证记录：[`AGENT_INTERACTION_T2B_REAL_GATE_VERIFICATION.md`](./AGENT_INTERACTION_T2B_REAL_GATE_VERIFICATION.md)）。T2-c 代码改动已落地（`cli_codex` 生产恒走 AIE 零回退、`codex-app-server-session`/`protocol` 移入 `legacy/` 隔离区并建台账与 `check-legacy-boundary` 守卫，补充取消与 MCP 每调用鉴权真机实测已过），验证记录见 [`AGENT_INTERACTION_T2C_SWITCH_AND_QUARANTINE_VERIFICATION.md`](./AGENT_INTERACTION_T2C_SWITCH_AND_QUARANTINE_VERIFICATION.md)；切默认后全量 `pnpm test` 已全绿（427 文件过 / 7 跳过，4381 测试过 / 15 跳过，0 失败）。T3（ACP 逐 runtime 切）与 T4（观察期后物理删文件）未执行。  
> 日期：2026-12-27  
> TK-Money worktree：`feat/engine-interaction-v0.2-phase2`（本规格基线 `f98eb0f`；实施后续提交见分支 log）  
> 关联引擎仓：`agent-interaction-engine` `agent-interaction-ts@0.6.4`（HEAD `9fc2f6d221bedec9211c7d5f00d9f0a80ba85f55`，CI run `52119709344` `success`，线协议仍为 `agent-interaction/v1`）  
> 上游规格：`docs/TK_MONEY_V1.5_CEO_CHAT_PRESENTATION_AND_CODEX_PARITY_SPEC_V1.0.md`（V1.1 正文，§16.0 H1～H5、AC-13、AC-14）与 `docs/TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md`（V1.1 正文，§6～§15、M0～M7）

---

## 1. 背景、目标与关键概念区分

用户目标：**TK-Money 业务 legacy 移除**（业务会话不再跑在 legacy 驱动上）。

本规格先把三个经常被混为一谈的动作拆清楚，避免“删了文件但业务断链”或“号称切了实际还在 legacy 上跑”：

| 动作 | 含义 | 本规格的态度 |
|---|---|---|
| **A. 业务切流（Cutover）** | `AgentSessionService` / `driver-factory` 为指定 runtime 创建会话时，只创建 AIE sidecar 驱动；创建失败或运行失败显式报错，**绝不静默回退到 legacy 重跑**（除非发生在首次 dispatch 前且由宿主显式配置选择） | **本次实施的核心目标** |
| **B. 退出默认回退路径（Disable fallback）** | 移除代码中的“sidecar 不可用就自动退回 legacy”或“失败后换 backend 重发”逻辑 | **支持**（这也本来就是迁移规格 §13 的要求） |
| **C. 物理删除源码文件与测试（Delete files）** | 从仓库删除 `codex-app-server-session.ts`、`dsh-acp-client.ts` 等文件 | **分阶段有门禁执行**；现在就全删会直接破坏多个运行时、宿主类型引用与测试套件（证据见 §3.2、§4） |

### 1.2 V1.1 核心原则：以“架构干净终态”为导向，拒绝永久双轨包袱

用户明确目标：**历史代码能够清理干净，让架构更干净。** 本规格据此把终态与过渡期规则定为四条硬原则：

1. **终态是物理清理，不是永久保留 legacy 回退代码**。已迁移 runtime 的 legacy 会话驱动文件、专属适配器常量、过期单测在过门禁后**删除源码**，回滚手段回归软件工程正途（`git revert` + 版本发布回滚），不靠产品代码里常驻两套会话状态机。这替代并明确优先于上游规格中“长期保留 legacy 开关”的保守措辞（用户已明确要彻底清理；过渡期未过门禁前仍遵守不在途跨 backend 重发）。
2. **先拆依赖、后删文件（Clean Cut）**：删文件前先斩断非会话依赖——把 `AcpMcpServer`/`AcpMcpHttpServer`/`DshSessionEvent` 等共享类型移到独立类型文件，把 `runDshAcp`/`runZcodeAppServer` 等仍被 One-shot 引用的函数拆到对应模块，把 `model-list.ts` 的模型探测改走 AIE 或独立探测函数。确保被删的每个文件内部**只剩该被退役的会话状态机本身**。
3. **过渡期强制隔离区（Legacy Quarantine）**：迁移过程中尚未退役的 legacy 会话驱动**统一集中到 `src/utility/agent-session/legacy/` 目录**（含 `README.md` 迁移台账：每个文件对应的 runtime、未迁阻断原因、计划清理里程碑），对应单测移入 `src/utility/agent-session/legacy/__tests__/`。`driver-factory.ts`、`service.ts` 等主干模块**禁止散落 `if legacy` 实现细节**，只按 runtime 映射到驱动构造；`legacy/` 目录的文件数和代码行数**只减不增**，直至随最后一个 runtime 迁移完成而整目录删除。
4. **架构边界守卫防回潮（Automated Architecture Guard）**：新增 `scripts/check-legacy-boundary.mjs`（并在 `package.json` 挂 `check:legacy-boundary`、纳入交付前必跑检查），用 AST/正则静态断言：
   - `legacy/` 目录之外的 `src/` 文件不得 import `legacy/` 内的会话驱动类（类型迁移完成后）；
   - `driver-factory.ts` 主干不得直接 `new CodexAppServerSession` / `new DshAcpSession` / `new ZCodeAppServerSession`；
   - 每删除一个 legacy 文件，`legacy/README.md` 台账同步移除并保证 `legacy/` 目录无孤儿测试引用。
   这样清理成果由自动测试守住，不会在后续迭代里悄悄长回来。

### 1.1 方案选项（供用户拍板，推荐 R2）

| 方案 | 内容 | 代价 / 风险 | 适用时点 |
|---|---|---|---|
| **R1（最小止血）** | 仅把 `driver-factory` 默认改走 AIE，legacy 文件全部原样保留 | **不推荐**：P0 缺口未补会导致 `verifyAdapter` 失败、`native_session` 任务准入被卡、ACP MCP 挂不上、ACP recover 走错 Codex 分支（见 §4） | 不可直接执行 |
| **R2（推荐：先补齐再切流，最后按门禁删文件）** | 先补 P0 协议与宿主接入缺口（含指纹隔离、护照、`host/mcp/handshake` 桥、usage/effort）→ 分 runtime 把业务唯一驱动切到 AIE（**零静默 legacy 回退**）→ 真机验收后按文件边界物理删除已替代驱动代码 | 工作量集中在协议小补齐与护照/指纹对齐；安全门禁与测试不破 | **推荐立即按此路线实施** |
| **R3（激进全删）** | 一次性删除全部 legacy 驱动、ACP/ZCode 会话文件、One-shot CLI 与相关测试 | 直接打断 `cli_mcode`、`cli_zcode`、`cli_claude`/`cli_gemini`/`local_builtin`、模型列表探测和 `cli-runner`；AIE 无对应实现，非测试代码多处直接引用（§3.2） | 不可执行（除非把 One-shot、ZCode、mcode 也全部重写进 AIE，超出“切 backend”范畴） |

---

## 2. 术语与 runtime 分类（源码事实）

`src/shared/runtime-descriptors.ts:48-79` 的 `RUNTIME_DESCRIPTORS` 把 11 个 runtime 分成 4 种连接形态（`driverKind`），只有 `sessionAttachment === 'persistent'` 的 6 个属于常驻会话驱动（`SESSION_DRIVER_RUNTIMES`，`:132-134`）：

| runtime | `driverKind` | `toolChannel` | 当前生产会话实现 | AIE `0.5.0` 支持状态 |
|---|---|---|---|---|
| `cli_codex` | `codex_app_server` | `thread_config` | `CodexAppServerSession`（`codex-app-server-session.ts`） | ✅ 支持（Codex 专用 adapter） |
| `cli_dsh` | `acp` | `session` | `DshAcpSession`（`dsh-acp-client.ts`） | ✅ 协议支持（ACP adapter DSH profile） |
| `cli_kimi` | `acp` | `session` | `DshAcpSession`（同文件，`cli_kimi` profile） | ✅ 协议支持（通用模型字符串 profile） |
| `cli_agy` | `acp` | `session` | `DshAcpSession`（`cli_agy` profile） | ✅ 协议支持（通用模型字符串 profile） |
| `cli_mcode` | `acp` | `session` | `DshAcpSession`（`cli_mcode` profile） | ❌ **不支持**（sidecar 返回 `capability_unsupported`，E2E 已断言） |
| `cli_zcode` | `zcode_app_server` | `none` | `ZCodeAppServerSession` | ❌ **不支持**（ZCode 私有 app-server 协议，未迁入 AIE） |
| `cli_claude`、`cli_gemini`（及其他 runtime 的 One-shot 分支） | `structured_cli` | `none` | 一次性 `runStructuredCli` / `cli-runner` + `RuntimeInteractionSpec`（`src/shared/runtime-interaction/specs.ts` 覆盖 `cli_agy`/`cli_codex`/`cli_claude`/`cli_gemini`/`cli_mcode`/`cli_zcode` 6 个 runtime） | ❌ 非 AIE 常驻会话模型；上游允许**第一阶段**留 legacy，**M5 可选扩展**（见 §4.4） |
| `local_builtin` | `builtin` | `none` | 纯本地非 Agent 执行器（如 `video_assembly` 本地合成，`execution.ts:1240`） | ❌ 非 Agent 引擎，**永久归宿主职责**，不属于 legacy 残留 |
| `cli_mmx` | `builtin`（`runtime-cli-descriptors.ts:262` 标 `kind: 'media'`） | `none` | 外部 `mmx-cli`（底层同时支持 LLM 文本 `mmx text chat` 与图/视频/语音），但 TK-Money 当前硬编码为**纯媒体 runtime**，只调 `video generate` / `speech synthesize`（`mmx-media-adapter.ts`） | ❌ 不属 AIE 常驻会话；**媒体生成永久留宿主**，其 LLM 文本能力当前未接线（启用属独立新增通道决策，见 §4.4） |

**关键结论 1**：`SESSION_DRIVER_RUNTIMES` 有 6 个 runtime，但 AIE 目前只覆盖其中 **4 个**（Codex、DSH、Kimi、AGY）；`cli_mcode` 和 `cli_zcode` 没有任何 AIE 实现。因此“业务会话切 AIE”必须与“ZCode / mcode 迁移”分开立项，否则一切就断。

**关键结论 2**：`cli_dsh` / `cli_kimi` / `cli_agy` 虽然共用 legacy 的 `DshAcpSession` 一个类，但 AIE 侧只有 `cli_dsh` 和 `cli_kimi` 过了真实 CLI 握手（Kimi 与 AGY 另过了真实模型单轮文本），DSH 仅过真实非模型会话。

---

## 3. Legacy 代码地图与耦合面（非测试代码行级事实）

### 3.1 常驻会话驱动与入口

| 文件 | 规模/角色 | 非测试引用方（已用 grep 核对） | 物理删除直接后果 |
|---|---|---|---|
| `src/utility/agent-session/codex-app-server-session.ts`（1,420+ 行） | `CodexAppServerSession` 类 + `CODEX_APP_SERVER_SESSION_ADAPTER_VERSION` + `CodexAppServerSessionOptions` | `driver-factory.ts`；`service.ts:67`（`import type CodexAppServerSessionOptions`） | 被 `driver-factory` 替代后可解耦；被 7 个测试文件引用（含 AC-13 的 `legacy` 对照实现） |
| `src/utility/agent-session/codex-app-server-protocol.ts` | Codex app-server 线协议类型/常量 | 主要被 `codex-app-server-session.ts` 使用（删除前须再 grep 确认） | 随 Codex legacy 驱动文件一起处理 |
| `src/utility/runtime/dsh-acp-client.ts`（2,082 行） | `DshAcpSession` **以及**共享 ACP 类型 `AcpMcpServer` / `AcpMcpHttpServer` / `DshSessionEvent` 和一次性入口 **`runDshAcp`** | `cli-runner.ts:38`（`runDshAcp`）、`model-list.ts:11`（`DshAcpSession`、`explainDshAcpError`、`DshModelOffer`）、`driver-factory.ts`，以及 `ade-mcp-host.ts`、`ade-mcp-credentials.ts`、`codex-host-tools.ts`、`service.ts`、`session-driver.ts`、`zcode-app-server-session.ts`、`cli-resume-session.ts` 等 7 处 `import type` | **绝不能整体删文件**：它被宿主 MCP 类型层和一次性 `cli-runner` 复用。最多退役 `DshAcpSession` 常驻类，并先把共享类型/`runDshAcp` 拆到独立模块 |
| `src/utility/agent-session/zcode-app-server-session.ts` | `ZCodeAppServerSession` 类 + 一次性入口 **`runZcodeAppServer`** | `cli-runner.ts:39`（`runZcodeAppServer`）、`driver-factory.ts` | **未迁 AIE 前不能删**；即便未来迁了会话，也要先拆出 `runZcodeAppServer` |
| `src/utility/agent-session/cli-resume-session.ts` | `CliResumeSession`（注释声明生产不再实例化）+ `CliResumeSessionOptions` 类型 | `service.ts:41`（type）、`zcode-app-server-session.ts:35`（type）、`cli-resume-session.ts` 自身 | 属于可优先清理的半退役候选，但需先清掉两处 `import type` |

### 3.2 `AgentSessionService` 与业务链对会话驱动的 10 个硬耦合点

以下行号均基于 worktree 当前 `src/utility/agent-session/service.ts`（4,106+ 行）：

1. **唯一会话构造入口 `buildSessionDriver`（`:3332-3414`）**：
   - 所有业务常驻会话与 `verifyAdapter` 探测都走这里（注释明确“保证被验证的就是生产配置”）。
   - 测试通过 `AgentSessionServiceOptions.createSession`（`:175`）注入替身驱动——**大量单测依赖这个注入点**，如果绕开它直接实例化 sidecar 管理器会让几十上百个测试变成真 spawn 子进程而失控或失败。
   - Codex 分支调用 `attachCodexHostTools`（`:3416-3435`）→ `this.adeMcp.issueSessionConfig(mcpSessionId)` 把 `hostMcpServer` 写入 `CodexAppServerSessionOptions.hostMcpServer`。
   - ACP 分支（`:3390-3404`）通过 `withHostMcpServers` 把 `mcpServers` 塞进 options，并在 options 上挂 **`readHostMcpHandshake: () => this.adeMcp.readClientHandshake(input.mcpSessionId)`**（闭包捕获 `mcpSessionId`）。
2. **`verifyAdapter` 护照硬门禁（`:3565-3586`）**：
   - `const passport = driver.capabilityPassport` —— **没有护照直接判 `outcome: 'unverified'` 失败**；
   - 要求 `passport.runtimeId === runtimeId`；
   - 要求 `passport.adapterVersion === fingerprint.adapterVersion`（即 `sessionAdapterVersion(runtimeId)` 返回值）。
3. **`verifyAdapter` 其余四步（`:3590-3670`）**：
   - `start`：`driver.start()` 返回非空 `sessionId`；
   - `mcp_attach`：若 `hostToolsSupported(runtimeId)`（`mcpEnabled` 且 `toolChannel` 为 `session`/`thread_config`）则必须 `hostMcpStatus === 'ready'` 且 `hostToolsAttachedNow` 为真（`:3446-3452` 只看 `handle.hostMcpStatus === 'ready'`），否则验证失败；
   - `close`：调 `closeSession`（优先）或 `stopOwnedProcess`，要求 `isConfirmedStop(close)` 且 **`close.scope !== 'root_turn'`**（即必须是会话级/进程级确认，不能只是根回合 `cancelled`）；
   - `process_exit`：`waitForExitConfirmed`（或 `waitForExit` + `isClosed`）必须返回 `true`。
4. **指纹隔离缺陷（`sessionAdapterConfigDigest` 与 `inFlight` 键）**：
   - `service.ts:3460-3488` 的 `sessionAdapterFingerprint` 由 `adapterVersion`、`os`、`configDigest` 组成；`session-adapter-verification.ts:131-146` 的 `configDigest` **只含 `adeMcp` 工具名与 ZCode `modelSelection`，不含 backend 标识**。
   - `session-capabilities.ts:80-90` 按 `driverPassport.adapterVersion === entry.adapterVersion` 过滤宿主观测记录——因此**只要 sidecar 护照的 `adapterVersion` 用独立字符串（如 `'agent-interaction-ts@0.5.0'`）就不串库**；但如果只复用 `sessionAdapterVersion` 的旧常量而不改值，就会把 legacy 的 verified 记录套到 sidecar 上（直接违反迁移规格 §13“旧验证记录不能跨 backend 复用”）。
   - 另外 `ensureSessionAdapterVerified` 的 `inFlight` 去重键为 `` `${expected.runtime}@${expected.configDigest}` ``（`session-adapter-verification.ts:338`）——**不含 `adapterVersion`**。若新旧 backend 的 `configDigest` 相同而 `adapterVersion` 不同，并发探测会复用同一个 inFlight Promise。把 backend/adapterVersion 纳入 `sessionAdapterConfigDigest` 可一并根治。
5. **`resolveSessionCapabilityPassport`（`:3229-3244` 与 `session-capabilities.ts:38-104`）**：
   - 驱动 `capabilityPassport` 为 `undefined` 时返回 `{ passport: null }`（注释写明 fail-closed 按全 unverified 处理）；
   - 驱动 `runtimeId` 不匹配时抛 `runtimeMismatch` 错误并拒绝启动；
   - 宿主会把驱动声明里的 `verified` 全部降级为 `unverified`，只把宿主验证观测记录合成为 `verified`——所以新 sidecar 驱动护照应使用 `createAgentDriverCapabilitySnapshot` 生成，声明里只用 `unverified` / `unsupported`。
6. **适配器验证的业务准入位置（不验证会不会挡业务）**：
   - `service.ts:3192-3199`：长期交互线程且项目开工作记忆时开会话前自动 `ensureSessionAdapterVerified`，失败只退 `ephemeral` 不挡会话（`:3310-3322` `resolveSessionPersistence` 查 `freshSessionAdapterVerification`）。
   - `task-executor.ts:852-866`：任务为 `runtimeMode === 'native_session'` 时执行前跑 `ensureSessionAdapterVerified`；随后按宿主护照/验证记录准入（`task-executor.ts:169` 注释与 `:925-940` 明确 `native_session` **绝不退回一次性 CLI**，缺 `agentSessions` 直接把任务转 `needs_you` 并抛错）。
   - `planner.ts:1607`（规划预检 `ensureSessionAdapterVerified`）、`workflow-agent-delegation.ts:626`（工作流委托查 `freshSessionAdapterVerification`）。
   - **结论**：`native_session` 任务准入高度依赖 `verifyAdapter` 能通过；当前 sidecar 驱动没有 `capabilityPassport`，一旦切过去 `native_session` 任务将全部验证失败并被准入拦截。
7. **Prompt 契约与结构化输出兜底（`:2420-2452`）**：
   - 宿主传给 `session.prompt(promptText, promptOptions)` 的参数含 `timeoutMs`、`outputSchema`、`onEvent`、`signal`、`attemptId`、`repair`。
   - 第 `:2449-2451` 行：**`if (options.outputSchema && session.capabilities.structuredOutput !== true) promptText = appendOutputContractPrompt(promptText, options.outputSchema)`**。即只要 sidecar 驱动如实声明 `structuredOutput: false`，宿主会自动把 JSON Schema 拼进 prompt 文本，不会因为没有原生 `outputSchema` 就丢结构约束（但失去 Codex 原生 outputSchema 约束强度，需在真机验收里观察格式修复率）。
   - 第 `:2474` 行：`enrichAgentTurnUsage(result.usage ?? turn.usage, { source: 'root_turn' })`——消费 `AgentPromptResult.usage`。
8. **停止能力与资源释放（`resolveStopCapabilities`，`:2698-2726`）**：
   - `legacyTurnCancel = session.supportsTurnCancel === true`；
   - `rootTurnCancelScope` 要求护照 `cancel.turn.state !== 'unsupported'`；
   - `descendantsStopAvailable` **只有宿主验证记录里 `cancel.descendants.verified === true` 才为真**（驱动自报不算）——与 AIE ACP `cancelDescendants: false` 不冲突，设计自洽。
   - `stopOwnedProcess` / `closeSession` 在共享 sidecar 模型下必须**只杀该会话自己的引擎子进程/原生会话**，绝不能停掉整个共享 sidecar 进程。
9. **回合事件归属（`eventBelongsToTurn`，`:3680+`）**：
   - 事件带 `attemptId` 必须等于当前 `turn.attemptId`；带 `turnId` 且当前已知 `driverTurnId` 时必须一致。
   - AIE sidecar Codex 驱动发出的 `message.delta`/`turn.completed` 带真实 `attemptId` 和原生 `turnId`；AIE ACP 驱动的 `turnId` 目前等于 `attemptId`（因为 ACP 无原生 turnId），需要在接入 `service.ts` 时验证 `driverTurnId` 记录兼容（不会误过滤正常文本）。
10. **持久化记录回写（`:2464-2480` 与 `start` 后 `:3250+`）**：
    - `start()` 返回的 `started.modelUsed` 写入 `this.models` 作为发送回执的 `modelUsed`；`session.sessionId`（原生 sessionId）回写 `agent_sessions.nativeSessionId` 供下次 `resumeSessionId` 使用。
    - `AgentInteractionSessionDriver` 的 `start()` 对 Codex 返回的 `modelUsed` 目前只是 `opts.modelOverride ?? null`（而 `session/open` 返回里没有 `modelUsed`；ACP adapter 内部其实计算了 `modelUsed` 但 `SidecarSessionManager.toAcpOpenResult` 丢弃了它——需补齐字段或在 schema 透出）。

---

## 4. AIE `0.5.0` 与现有薄接入层的差距清单（切流阻断项）

下面按严重级别列出“直接把业务切到 sidecar 会发生什么问题”。每条都经过源码或测试核实。

### 4.1 P0 阻断项（不补就切会导致门禁失败、数据/协议错误或引擎断链）

| 编号 | 缺口与代码证据 | 直接后果 | 修复方向与验收标准 |
|---|---|---|---|
| **P0-1** | **Sidecar 驱动缺 `capabilityPassport`**（`src/utility/agent-interaction/session-driver.ts` 未实现该字段） | `verifyAdapter` 在 passport 步直接返回 `unverified`；`native_session` 任务被准入拦截；持久交互记忆全部退成 `ephemeral` | 按 runtime 用 `createAgentDriverCapabilitySnapshot` 生成护照：`adapterVersion` 用独立 sidecar 契约标识（如 `agent-interaction-ts-sidecar/0.5.0`），声明只用 `unverified`/`unsupported`（Codex `cancel.turn` 声明 `unverified`；ACP `cancel.descendants` 声明 `unsupported`）。`sessionAdapterVersion()` 对 AIE 管理的 runtime 返回同一值；`sessionAdapterConfigDigest` 纳入 `backend`/`adapterVersion` 并修 `inFlight` 键。测试：`service.verifyAdapter` 在隔离配置下通过并写库，legacy 与 sidecar 指纹互不复用 |
| **P0-2** | **Sidecar 驱动 `session/recover` 未传 `runtimeId`**（`session-driver.ts:241-253` 的 `client.recoverSession({...})` 参数里没有 `runtimeId`） | sidecar `0.5.0` 对未在内存打开的 sessionId 默认按 `cli_codex` 恢复；ACP 会话 `recover` 会走错 Codex 分支报错或错建 Codex 线程 | `recoverSession` 调用补传 `runtimeId: this.opts.runtimeId ?? 'cli_codex'`；`AgentInteractionSessionDriver` 明确支持 `cli_codex`/`cli_dsh`/`cli_kimi`/`cli_agy`。测试：ACP 会话关闭后 reopen 走 `session/resume` 返回 `resumed` 且事件 `runtimeId` 正确 |
| **P0-3** | **ACP `host/mcp/handshake` 没有跨进程桥**（AIE 独立 sidecar 由 `index.ts` 启动，未给 `SidecarServer` 传 `readHostMcpHandshake`；`AcpSessionAdapter` `doProbeHostMcpStatusOnce` 无参调用 `read()`，宿主闭包跨不过 stdio） | AIE 进程内挂 `mcpServers` 时 `hostMcp.status` 永远停在 `pending` → `verifyAdapter` 的 `mcp_attach` 步失败（`service.ts:3611`），业务 ACP 会话全退信封模式丢工具 | 新增 sidecar→host 请求 `host/mcp/handshake`（参数 `{ sessionId, nativeSessionId? }`，返回宿主 `AdeMcpClientHandshake` JSON）。宿主侧维护 `protocolSessionId → mcpSessionId` 映射（driver open/recover/close 时注册与清理），由 `AgentInteractionClient` 的 host request handler 调 `adeMcp.readClientHandshake(mcpSessionId)` 返回。AIE adapter `read` 签名改为可选参数 `(sessionId?: string, nativeSessionId?: string)` 并传 `session.sessionId`——返回字段 `initializeSeen`/`toolsListSeen`/`toolNamesCount` 与 AIE `evidenceShapeA`（`acp-session-adapter.ts:1215`）**完全匹配**（已核对），无需改判定字段。测试：假 ACP 引擎在 `session/new` 携带 `mcpServers` 后模拟握手，跨真实 sidecar 子进程验证 `hostMcpStatus` 变 `ready` 且 `verifyAdapter` 的 `mcp_attach` 通过 |
| **P0-4** | **Sidecar 驱动不支持 ACP `mcpServers` 数组与宿主 `readHostMcpHandshake` 传递**（`session-driver.ts` 只有 `hostMcpServer?: AcpMcpHttpServer | null` 单 Codex 形态） | ACP 宿主声明是 `AcpMcpServer[]`（`service.ts:3394-3403`），当前驱动收不到也传不进 `session/open.hostMcpServers` | 给驱动 options 增加 `mcpServers?: AcpMcpServer[]`（或统一的 `{name,url,headers}` 数组），`service.ts` 的 AIE 分支把 `adeMcp.issueSessionConfig(mcpSessionId)` 转成协议 `hostMcpServers: [{ name, url, token }]`（token 从 `Authorization: Bearer ...` header 提取，与 Codex 相同）；协议 `session/open`/`session/recover` 的 `hostMcpServers` 已支持，不需改 schema 字段名。测试：令牌每次 open/recover 重签且只在 `thread/resume`/`session/new`/`session/resume` 配置里下发，不出现在日志/事件 |
| **P0-5** | **Codex 推理强度 `effort` 在 sidecar 协议与 adapter 中完全缺失**（`ts/src/client-protocol/schema.ts` `session/open`、`session/send` 均无 `effort`；`thread-config.ts:79-92` `buildTurnStartParams` 只有 `model`、`summary: 'auto'`，无 `effort`） | 用户在 TK-Money 设置的 Codex 推理强度（如 `high`/`xhigh`）被静默丢弃——这属于“宿主配置未生效还无报错”，违反协议不伪造原则 | 在 `session/open` 或 `session/send` 增加可选 `effort`（v1 向后兼容可选字段），`session-manager` 透传到 Codex adapter，`buildTurnStartParams` 在有 `effort` 时写 `effort` 到 `turn/start`；ACP 侧复用 adapter 已有的 `effort` 参数在 open 时下发。若引擎不支持 `effort` 按 adapter 规则显式报错或如实声明不支持。测试：wire 假引擎收到 `turn/start.params.effort === 指定值` |
| **P0-6** | **业务默认改 AIE 时测试注入路径与 sidecar 进程生命周期冲突**（`service.ts:3360-3364` 测试通过 `options.createSession` 注入 mock；`service.ts:3090 closeAll()` 只关 session manager 的句柄） | 若 `driver-factory` 内部自建 `AgentInteractionProcessManager` 且测试 mock 旁路它，生产 `dataDir` 下会出现测试真 spawn sidecar 或共享 sidecar 无人回收 | 新增宿主侧 `AgentInteractionRuntimeHost`（按 `dataDir` 单例管理一个常驻 `AgentInteractionProcessManager` + 一个共享 `AgentInteractionClient` + 一个 `AgentInteractionSessionHub` + `host/mcp/handshake` 路由表）。它只在没有 `options.createSession` 测试注入的生产默认分支被 `createSessionDriver` 调用；`AgentSessionService.closeAll()` / 宿主 utility 退出钩子里调用 `runtimeHost.stop()`（先 `closeAllSessions`/`shutdown` 再停 sidecar 进程）。测试：注入 `createSession` 的旧测试零 sidecar 进程启动；生产集成测试结束后无孤儿 sidecar/引擎进程 |

### 4.2 P1 对齐项（切流前必须确认口径或补齐，允许有计划的降级但须显式可见）

| 编号 | 缺口与事实 | 影响 | 处理建议 |
|---|---|---|---|
| **P1-1** | **Codex token 用量事件缺失**：AIE `codex-session-adapter.ts` 全文无 `tokenUsage`/`usage` 处理，`turn.completed` payload 只有 `{ text, status, stopReason, failureKind?, failure? }` | `AgentPromptResult.usage` 为空，`service.ts:2474` 走 `turn.usage`（本轮已累计部分也没有）→ 上下文占用、token 统计与成本账本口径损失 | 在 AIE Codex adapter 处理 Codex `tokenUsage/updated`（或 `thread/tokenUsage/updated`，以真机 `codex 0.178.0` 事件名为准先做日志采样确认）映射到 `turn.completed.usage` 或独立 `usage` 事件；宿主 `AgentInteractionSessionDriver` 聚合成 `AgentTurnUsage`（`costUsd` 未知保持 null，不拿 0 顶替，符合 AGENTS.md 约定） |
| **P1-2** | **原生 `outputSchema` 不透传**：AIE `session/send` 只有 `text`；legacy Codex 走原生 `turn/start.outputSchema` | 宿主 `service.ts:2450` 因 `structuredOutput: false` 自动把 schema 拼进 prompt（功能不丢），但丢失 Codex 原生 JSON Schema 强约束 | 把 `outputSchema?: Record<string, unknown>` 加入 `session/send`（可选），透传到 Codex `buildTurnStartParams` 的 `outputSchema`；完成后驱动 `structuredOutput` 改为 `true`，避免宿主重复拼 prompt。附带测试：`turn/start.params.outputSchema` 透传且宿主不重复拼接 |
| **P1-3** | **`models: false` / ACP 模型列表探测依赖 `DshAcpSession`**：`model-list.ts:130` `probeDshModelList` 直接 `new DshAcpSession`（不走 `createSessionDriver`）；`model-list.ts` 还有 `cli_kimi`/`cli_mcode`/`cli_agy` 的 ACP `session/new` 探测（需核实同样路径） | **只切 `createSessionDriver` 不影响模型列表探测**（它根本不用 driver-factory）；但若“物理删除 `dsh-acp-client.ts` 里的 `DshAcpSession` 类”会直接打断模型探测 | 保留 `DshAcpSession` 用于模型探测直到 AIE 提供 `runtime/models`；或者在 AIE 实现 ACP `runtime/models`（从 `session/new.configOptions` 返回标准化模型列表，`adapter` 内已经解析 `configOptions` 已有基础），再让 `model-list.ts` 改走宿主模型探测端口。分两阶段，不一刀切 |
| **P1-4** | **Codex Home 锁跨 backend 并发与路径解析**：AIE `CodexSessionAdapter` 从 `AGENT_INTERACTION_CODEX_BINARY` 启动 `codex`；TK-Money `resolveCliCommand('cli_codex')` 返回的 `ResolvedCommand` 可能带 `prefixArgs`（例如 `node codex.js`） | 若把带 `prefixArgs` 的 `executable` 直接当 binary 路径传给 `process-manager.codexExecutable`，AIE 会丢掉 `prefixArgs` 导致 spawn 错命令 | `runtime-host.ts` 解析 Codex binary 时：macOS 优先用可执行入口脚本路径（`/usr/local/bin/codex` 是指向 `codex.js` 的 `#!/usr/bin/env node` symlink，可直接 spawn）；若 `resolved.prefixArgs` 非空且非脚本自身执行，需给 AIE Codex launch 支持 `argsPrefix`（同 DSH 的 launchSpec 一样，但仅来自宿主环境）。同时保证 `CODEX_HOME` 与 legacy 一致（传 `codexHome` 给 `session/open` 触发 `.tk-money-exec.lock` 共享锁） |
| **P1-5** | **ACP 沙箱与 H1 隔离空白**：DSH/Kimi/AGY 在 AIE 的 `sandboxModes` 均为 `[]`，`cancelDescendants: false` | 切到 AIE 不会比 legacy 更差（legacy ACP 也没有 OS 沙箱），但**也不满足 AC-14 H1 原生 shell 隔离标准**；`sandbox: 'read-only'` 在 `session/open` 里只是兼容字段，被 ACP adapter 忽略 | 业务切 ACP 时必须确认业务任务默认有 `nativeApprovalInterceptable: true` 审批桥 + 宿主工具裁剪（原生工具未拦截验证前按 H2 默认约束），并在 AC-14 中针对 ACP 引擎重新评估 H1 达标口径；在 SPEC 与 UI 技术详情中如实展示 `sandboxModes: []`，不显示“沙箱隔离已开启” |
| **P1-6** | **`AgentInteractionSessionDriver` 的 `close()` 与 `stopOwnedProcess()` 语义映射需过 `service.ts` 全量停止测试**：当前驱动 `close()` 只是 `void closeSession()` 异步触发，`doCloseSession` 在 `session_not_found` 时返回 `outcome: 'unknown', confirmed: false` | `service.ts` 的 `close()` 后立即 `waitForExitConfirmed` 在某些异常分支可能因 `engineExited` 只在 `closeSession` 返回 `tree_cleared` 时置 true 而超时 | 给 sidecar 驱动补 `engine.exited` 事件与 `close` 后立即本地标记句柄关闭、并透传已确认进程树退出证据的状态机单测（对照 `agent-session-cancel.test.ts` 的相同场景参数化跑一遍 sidecar 驱动） |


### 4.3 信息分词与上下文检索子系统的影响评估（专项代码核对）

针对用户提出的“信息分词和检索会不会受 legacy 移除影响”，按源码逐层核对结论如下：

#### A. 分词器、FTS5 索引与写库同步：**完全不受影响（零耦合）**

- 分词实现在 `src/utility/search/tokenize.ts`：**自研中文二元词组分词（`CONTEXT_TOKENIZER_ID = 'bigram-v1'`）**，纯 TypeScript、**零外部 npm 依赖**（注释明确 `jieba` 等外部方案只在评测临时加载、不进仓库依赖；`setContextTokenizer` 是预留适配点）。它在宿主 Utility/Node 进程内运行，与 sidecar 子进程无关，也不会进 AIE 的 bundle 闭包。
- 索引在宿主 SQLite FTS5（`src/utility/search/context-index.ts`，版本键 `contextIndexVersion`），由宿主 DB 写路径同步维护（`src/utility/db/` 下的 `bot-messages.ts`、`team-collaboration.ts`、`team-memory.ts`、`task-handoffs.ts`、`okr.ts`、`member-work-turns.ts`、`schema.ts` 的 `backfillContextIndex`，以及迁移 v48 `team_memory_index_v48`）。索引键按项目与业务记录 ID 组织，**不依赖引擎原生 sessionId、不依赖某个 backend 的对话状态机**。legacy 驱动或 AIE sidecar 都不读写这张索引表。

#### B. 宿主主动预检索与记忆注入：**完全不受影响（在 prompt 组装前已完成）**

- `collectRelatedContext`（`src/utility/search/context-query.ts:468`）在 `src/utility/bot/manager-runtime.ts:774、:822` 和 `src/utility/bot/opening-brief.ts:28、:429` 由宿主在组装提示词前主动查询，渲染成 `【相关记录（检索所得，不是全部）】` 等段落放进 prompt 文本；`src/utility/memory/prompt-memory.ts` 也直接在 prompt 里拼项目记忆（并提示模型可再用 `ade_context_search` 深查）。
- 无论 backend 是 legacy 还是 AIE，`session.prompt` 最终走 AIE `session/send.text` 把拼好的整段 prompt 发给引擎，宿主预检索内容原样到达模型，不经过引擎原生上下文注入机制。

#### C. 模型主动调用检索工具按需深查（`ade_context_search` / `ade_context_read`）：**取决于 ADE MCP 挂载是否就绪**

- 两个工具定义在 `src/utility/mcp/context-tools.ts`（`ade_context_search` / `ade_context_read`），并入管家级工具名单（`src/utility/mcp/bot-tools.ts:30、:575`），参数校验与执行在宿主 `bot-tools.ts` → `src/utility/bot/tool-handlers.ts:751`（`contextSearch`）/ `:769`（`contextRead`）→ `searchContext`/`readContextItem`。
- **可见面限制**：只对管家对话会话开放（`src/utility/mcp/ade-mcp-host.ts:1292、:1313` 明确 `surface === 'bot'` 才可调用管家级工具；普通成员 task 会话不开放这套管家工具，普通成员有自己的任务工具面）。检索回执有长度上限（搜索约 5,800 字符、读取约 7,800 字符，`context-tools.ts:18-20`）。
- 按 runtime 评估对这条链路的影响：
  - **`cli_codex`**：AIE 通过 `session/open.hostMcpServers` 把宿主 `attachCodexHostTools` 签发的 HTTP MCP 声明（含一次性 Bearer token）写进线程 config，sidecar 用 `mcpServerStatus/list` 验证工具列表把 `hostMcpStatus` 置 `ready`（AIE `0.5.0` 假引擎与 AC-13 H5-3/H5-4 已验过令牌重签与 MCP 就绪）。**只要 T1 把 `hostMcpServer` 正确传给 sidecar 驱动（SPEC P0-4 的 Codex 分支已支持），切流后模型调 `ade_context_search` 的路径是通的**。
  - **ACP（`cli_dsh` / `cli_kimi` / `cli_agy`）**：走 `toolChannel: 'session'`，就绪判据依赖宿主真实握手观测（`readHostMcpHandshake`）。在 **P0-3（`host/mcp/handshake` 跨进程桥）和 P0-4（sidecar 驱动接收并下发 `mcpServers`）未补齐前**，切 ACP 会让 `hostMcpStatus` 停在 `pending` → `service.hostToolsAttached` 为 false → 管家会话落入**信封模式（envelope）**。信封模式不附带 `buildActionPrompt` 的工具调用通道，模型退化为**只能消费宿主预注入/预检索的内容，不能主动调 `ade_context_search` 按需翻历史**——这是可观测的检索能力退化，因此把 P0-3/P0-4 设为 ACP 切流的硬前置是有检索业务依据的。

#### D. 正向收益（为什么宿主检索架构对迁移是有利的）

- 因为分词索引与预检索都在宿主侧，跨引擎替补或原生线程失效重建（如 AIE `recover` 返回 `recreated`、M3 替补切换不同引擎）时，**宿主检索索引不会随旧引擎会话一起丢失**，仍能给新会话/新引擎提供一致的项目记忆与历史检索。只要满足门禁（T1 护照与 MCP 桥补齐），引擎切换不影响检索资产连续性。

#### E. 检索专项验收门禁（追加到 T2 / T3 放行条件）

1. 定向回归：`context-index.test.ts`、`context-query` 相关测试、bot 工具校验测试在切流后全绿。
2. 真机隔离项目端到端验证（不只断言 `hostMcpStatus === 'ready'`）：
   - 对管家（`surface === 'bot'`）在 AIE 后端上发送需要查历史的问题，**真实模型发起 `ade_context_search`（及至少一次 `ade_context_read`）调用**，宿主 MCP 审计/调用记账表出现对应工具调用记录，回执内容包含预置的非公开测试标记文本；
   - 核对参数篡改/越权拒绝路径在 AIE `host/approval` 与宿主 MCP 入口复检下仍 fail-closed（MCP 工具调用不信任 sidecar 放行结论）；
   - 断言检索回执中的测试 token（MCP 凭据）不出现在 sidecar stderr、桥后事件或会话诊断日志里。


### 4.4 One-shot CLI（`runStructuredCli` / `cli-runner`）在业务中的真实覆盖面与迁移选项

这一节回答用户追问：“One-shot CLI 和 builtin 按上游规格保留不迁？”——分两层澄清：

#### A. `builtin`（`local_builtin` / `cli_mmx`）：不是 legacy 会话代码，永久归宿主

- **`local_builtin`**：`src/shared/execution.ts:1240` 注释原文 `local_builtin and the media runtime are not agents`，指本地确定性/媒体执行器（如 `video_assembly` 本地合成，`mode: 'builtin'`），不是 LLM Agent CLI，永久归宿主。
- **`cli_mmx`（`mmx-cli`）需区分“二进制产品能力”与“TK-Money 当前接线状态”**：
  - 底层产品能力（已核对 MiniMax 官方仓库 [`MiniMax-AI/cli`](https://github.com/MiniMax-AI/cli) README）：`mmx` 确实同时支持 **LLM 文本**（`mmx text chat` / `text repl`，默认 `MiniMax-M3.1-Flash`，支持多轮 `--message`/`--messages-file`、`--stream`、`--output json`）、`image`、`video generate`、`speech synthesize`/`transcribe`、`vision`、`search`；认证用 `~/.mmx/config.json`（可 `MMX_CONFIG_DIR` 覆盖）或 API Key/OAuth。用户的纠正成立。
  - **TK-Money 当前代码接线状态**：`src/shared/runtime-cli-descriptors.ts:259-264` 把 `cli_mmx` 显式登记为 `kind: 'media'`、`driverKind: 'builtin'`；`runtime-capability-profile.ts:165`（`NON_REASONING_RUNTIME_IDS = ['local_builtin', 'cli_mmx']`）、`team-member-lifecycle.ts:1057`、`planner.ts:261`（“`local_builtin`、`cli_mmx` 不是 Agent”）、`generic-agent.ts:386`、`task-executor.ts:427`、`cli-runner.ts:75`（`BrainCliRuntimeId` 排除 `cli_mmx`）等十余处硬编码禁止它作为成员推理引擎。它实际只通过 `mmx-media-adapter.ts:78`（`['video','generate',...]`）和 `:119`（`['speech','synthesize',...]`）以及 `four-a-bridge.ts:384`（Hailuo 视频生成）被调用。**TK-Money 已接线的 MiniMax LLM 会话引擎是 `cli_mcode`（MiniMax Code，`mcode acp`），不是 `cli_mmx`。**
  - 对 legacy 退场与 AIE 的影响：
    1. **生视频/语音（`mmx-media-adapter.ts`）永久留 TK-Money**：它们是按次扣费的外部媒体生成调用（与 `stop-result.ts` 的 `paidRequestInFlight` 付费在途保护联动），不属 LLM 会话协议；迁移 legacy 会话驱动不应触碰它们，也不应交给 AIE 沙箱外 shell 调用。
    2. **`mmx text chat` 目前业务未用，启用它属于“新增推理通道”而非“清理 legacy”**：注意 `mmx text chat` 是**无状态单次文本调用 CLI**（多轮需调用方传 `--messages-file` 或多次 `--message`），不是 ACP/app-server 常驻会话协议，若接入应走 **One-shot / `inference` 文本执行通道**（上游 AIE 架构图的 One-shot D4 或宿主 `RuntimeInteractionSpec`），而不是常驻会话 `AgentSessionHandle`。且其 README 未声明自带工具执行循环（MiniMax 官方把 `mmx agent setup` 用于给其他 Agent 配模型），能力位应按纯文本推理如实声明。SPEC 默认不在本轮擅自放开 `cli_mmx` 为推理 runtime；是否启用列为单独决策项。

#### B. One-shot CLI（`runStructuredCli` / `cli-runner`）：承载面远大于 `cli_claude`/`cli_gemini`

上游原文核对：
- §11（`:546`）：`One-shot CLI | 第一阶段继续由 legacy RuntimeInteractionSpec 承载`；`:854` 重复“**第一阶段**允许……One-shot CLI 继续由 legacy 承载”。
- §6 架构图（`:123`）：画出了 `D4[One-shot CLI Adapter] → E4[Structured CLIs]`（未来 One-shot 在 AIE 里的正式位置）。
- §14 M5（`:663`）：标题即为 `M5：按引擎扩展（ACP、其他 ACP 引擎、ZCode、One-shot CLI）`。**结论：上游把 One-shot 迁移安排在 M5 可选项，而不是排除在外。**

TK-Money 当前代码中，`cli-runner.ts`（导出 `runStructuredCli`）在非测试代码里被 **15 个文件 import**，其中直接调用 `runStructuredCli` 的执行/业务路径有：
- **任务执行主链路**：`src/utility/executor/generic-agent.ts:41、:647`——`generic_agent` 的 `runtimeMode === 'native_session'` 才走 `AgentSessionService` 常驻会话；`runtimeMode === 'inference'`（纯推理）走 `runStructuredCli`，`runtimeMode === 'workspace'`（受控工作区）走 `src/utility/executor/workspace-agent.ts:30` 的 `runWorkspaceAgent`（同样基于 `cli-runner`）。`task-executor.ts:62` 也直接 import `runStructuredCli`。
- **规划与预览**：`src/utility/coordinator/planner.ts:101`（Plan preview / 规划阶段模型调用）。
- **管家与对话的非会话分支**：`src/utility/bot/manager-runtime.ts:35`（`:736` 选 `runStructuredCli`）与 `src/utility/bot/conversation.ts:14`（`:526` 注释“其余情况照旧 runStructuredCli……没有会话驱动的运行时行为不变”；有会话驱动的 runtime 走 `bot/turn.ts` 的 `sessions.send`，而 `bot/turn.ts:14` 仍复用 `cli-runner` 的 `extractJsonValue` 解析约定）。
- **探测与实测**：`src/utility/runtime/cli-detector.ts:12`（Runtime 真机可用性探测）、`member-delivery-live-test.ts:26`（成员交付实测）、`codex-workspace-adapter-probe.ts:43`（Codex 工作区适配器工具暴露探测）。

**关键业务含义**：`runtimeMode` 取值是 `inference` / `workspace`（模型与契约可见，`execution-contract.ts:58-60`）加宿主专用的 `native_session`（对模型不可见、由宿主写入，`execution-contract.ts:62-69`）。因此，**只切 `AgentSessionService` 常驻会话到 AIE，只会把走 `native_session` 的任务和会话型对话切过去；所有 `inference`、`workspace` 任务 Run、Plan preview 以及无会话分支的管家调用，仍然 100% 跑在 legacy `cli-runner` 上。** 若用户的“业务 legacy 移除”包含这些执行面，必须单独处理 One-shot 这条腿。

#### C. One-shot 迁移三个选项对比

| 选项 | 做法 | 业务去 legacy 效果 | 风险 / 前置条件 |
|---|---|---|---|
| **O1：第一阶段只切常驻会话**（上游 §11 字面允许） | 只按 T1～T4 切 `AgentSessionService` 驱动；`cli-runner` / `RuntimeInteractionSpec` 原样保留 | 会话入口去 legacy，但任务 `inference`/`workspace` Run 与 Plan preview 仍全走 legacy | 最小；需向 CEO/运营明确解释“任务执行还有一半在 legacy CLI” |
| **O2：宿主侧用 AIE 临时会话包装单回合（渐进替代 `runStructuredCli`）** | 在宿主 `cli-runner` 的外层契约（输入 schema、Zod 解析、`extractJsonValue`、预算/账本、`StructuredCliNotStartedError` 语义）不动的前提下，为支持 runtime 增加 AIE 执行分支：开一个 `ephemeral` AIE 会话 → 带 `outputSchema`/`effort` 发单轮 → 收到 `turn.completed` 后 `closeSession`（`tree_cleared`）回收进程树，再走宿主原 JSON 提取与校验 | 能把支持 runtime 的 `inference` 任务、Plan preview 和部分管家非会话回合从 legacy `cli-runner` spawn 状态机切到 AIE，**而不必在 AIE 协议里立刻造一整套 One-shot 新协议** | ①依赖 T1 补齐 `outputSchema`/`effort` 与 `usage`；②**`workspace`（写工作区文件）模式不能直接切**：AIE Codex 当前强制 `sandbox: 'read-only'`，写文件任务会被沙箱拦截；③各 runtime 的 One-shot 特有 argv（如 `agy` 的 `--mode plan`/`--json-schema`、`cli_claude` 的 stream-json control 协议）在会话模式下行为不同，必须按 runtime 单独做假引擎+真机输出契约一致性测试（`bot/structured-repair.ts`、格式修复率、JSON 提取率对比） |
| **O3：按上游 M5 正式迁移 One-shot Adapter**（AIE 协议增加 `one-shot/run` 或 D4 adapter） | 在 AIE 内实现正式 One-shot Adapter，承接 `RuntimeInteractionSpec` 的 `buildArgs`、`schemaPolicy`、`promptDelivery`、`readOnlyPolicy`、`errorMatchers` 迁移版，宿主 `runStructuredCli` 退化为薄 RPC 调用 | 最符合上游 §6 D4 终态图与 M5 蓝图，覆盖全部 `RUNTIME_INTERACTION_SPECS` 分支 | 工作量最大；`workspace` 沙箱同样受 H1 门禁约束；需逐 runtime 过 M2/M4 子集与 §16 性能对照（One-shot 每次新建 vs 常驻热会话的延迟权衡必须实测） |

> SPEC 推荐：**若目标聚焦“常驻会话 backend 去 legacy”，先按 O1 推进 T1～T4，同时立项 O2 作为 T2 之后消除任务执行 legacy 的主路径**（先做 Codex `inference` 与 Plan preview 的 O2 灰度对照）；`workspace` 模式在沙箱与 H1 验收完成前保留宿主受控工作区执行链。

---

## 5. 目标架构与协议/接口变更设计

### 5.1 进程与会话所有权模型（对齐迁移规格 §8.1，绝不破例）

```text
Electron Utility 进程（TK-Money 宿主）
└── AgentSessionService
    ├── createSessionDriver(runtimeId, options)   [driver-factory.ts]
    │     ├── cli_codex（AIE 强制）：AgentInteractionSessionDriver ──┐
    │     ├── cli_dsh / cli_kimi / cli_agy（按阶段切）：同上          │
    │     ├── cli_mcode / cli_zcode（未迁移）：保留现有 legacy 会话驱动│
    │     └── options.createSession 测试注入：优先注入 mock 句柄       │
    └── 生命周期钩子：closeAll() / utility 退出 → runtimeHost.stop() │
                                                                     ▼
                             AgentInteractionRuntimeHost（按 dataDir 单例，宿主侧薄层）
                               - 1 个 AgentInteractionProcessManager（常驻 sidecar 进程）
                               - 1 个 AgentInteractionClient（h_ 请求，处理 e_ 反向请求）
                               - 1 个 AgentInteractionSessionHub（event/approval 按 sessionId 路由）
                               - mcpSessionIdByProtocolSessionId 映射（供 host/mcp/handshake 查握手证据）
                               - 启动参数：lock 校验后的 .cjs bundle、AGENT_INTERACTION_CODEX_BINARY、
                                 各 ACP 引擎 executable 解析结果、AGENT_INTERACTION_JOURNAL_DB（可选）
                                                                     │ stdio JSONL（agent-interaction/v1）
                                                                     ▼
                             AIE Sidecar 进程（agent-interaction-ts 0.6.0+）
                               ├── CodexSessionAdapter（每会话一个 codex app-server 子进程）
                               └── AcpSessionAdapter（每会话一个 ACP CLI 子进程；cli_dsh/cli_kimi/cli_agy）
```

关键不变量：
- 每个业务会话仍对应一个独立的引擎子进程（Codex app-server 或 ACP CLI），sidecar 只是多路复用协议宿主；关闭会话只杀该会话的引擎进程树，不动其它会话与 sidecar 本身。
- `sessionAdapterVersion(runtimeId)` 与 sidecar 驱动 `capabilityPassport.adapterVersion` 严格相等，并使用**独立于 legacy 的新字符串**（例如 `'aie-ts-session/0.6.0'`），使所有按 `adapterVersion` 查库的旧验证记录天然失效、必须重新 `verifyAdapter`（不产生跨 backend 借用）。
- `sessionAdapterConfigDigest` 增加 `backend` 与 `adapterVersion` 入参并纳入 `payload`，同时修 `ensureSessionAdapterVerified` 的 `inFlight` key 为 `` `${expected.runtime}@${expected.adapterVersion}@${expected.configDigest}` ``。
- **零静默 legacy 回退**：切流后 `cli_codex` 等已切换 runtime 在 `createSessionDriver` 中不再实例化 legacy 会话类；sidecar 未启动/握手失败/sidecar 未安装时直接抛出明确错误（`engine_not_installed`/`engine_unavailable`），绝不偷偷 new 一个 legacy 驱动重跑。在途错误按 `result_unknown` / 对账处理（迁移规格 §13）。

### 5.2 `agent-interaction/v1` 协议新增项（全部向后兼容，协议主版本保持 `agent-interaction/v1`）

| 变更 | 方向 | 字段与约束 |
|---|---|---|
| `host/mcp/handshake`（新增宿主侧方法，由 sidecar 以 `e_` 请求调用） | sidecar → host | 请求 `{ sessionId: string, nativeSessionId?: string }`；宿主返回 `AdeMcpClientHandshake | null`（JSON 对象含 `initializeSeen`、`toolsListSeen`、`toolNamesCount`、`lastToolNames` 等；AIE adapter 已识别 `initializeSeen && toolsListSeen` 为 ready）。`AgentInteractionClient` 的 `handlers` 增加 `onMcpHandshake?: (params) => Promise<unknown> | unknown`；未注册 handler 时 sidecar 视为证据 `null`（保持 `pending`，绝不伪造 ready） |
| `session/open` 增可选 `effort` | host → sidecar | `effort: z.string().min(1).optional()`：Codex 传给 `turn/start` 默认 `effort`（或线程级支持位置），ACP 传 `AcpOpenSessionInput.effort` |
| `session/send` 增可选 `effort` 与 `outputSchema` | host → sidecar | `effort?: string`（可选覆盖本轮 `turn/start.effort`）；`outputSchema?: z.record(z.unknown())`（Codex 写入 `turn/start.outputSchema`；ACP adapter 不支持原生 schema 返回 `capability_unsupported` 或由宿主拼 prompt 时就不传） |
| `sessionOpenResultSchema` / AIE `toAcpOpenResult` 透出 `modelUsed`（可选字段） | sidecar → host | 增加可选 `modelUsed: z.string().nullable().optional()`，把 ACP adapter 已算出的 `modelUsed` 带回宿主（Codex 也可回传实际 thread 生效模型或保持 null） |
| Codex `usage` 在 `turn.completed` payload 增加可选 `usage`（`thread/tokenUsage/updated` 事件驱动） | sidecar → host | 线协议字段名定死为可选非负数值 `inputTokens`、`cachedInputTokens`、`outputTokens`、`reasoningOutputTokens`、`totalTokens`、`contextWindow`（sidecar 从 `tokenUsage.last` 对应字段与 `tokenUsage.modelContextWindow` 提取；未上报则省略 `usage`；sidecar 绝不填 `costUsd`）。宿主侧 `AgentInteractionSessionDriver` 映射为 `AgentTurnUsage`（含 `contextWindow`），由 `service.ts` 现有 `enrichAgentTurnUsage` 补 `source`/`costStatus` 未知等账本元数据 |
| `host/mcp/handshake` 请求精确契约 | sidecar → host（`e_` 请求） | 请求 JSON 参数 `{ sessionId: string, nativeSessionId?: string }`，JSON Schema `$defs.HostMcpHandshakeParams`；响应为宿主 `AdeMcpClientHandshake` 完整 JSON（含 `initializeSeen`、`toolsListSeen`、`toolNamesCount`、`lastToolNames`）或 `null`；sidecar 侧超时默认 5 秒，超时/异常按无证据处理保持 `pending` |

### 5.3 TK-Money 侧改动落点（精确到文件）

| 文件 | 改动性质 | 说明 |
|---|---|---|
| `src/utility/agent-interaction/runtime-host.ts`（新增） | 新增薄接入模块 | 管理按 `dataDir` 隔离的 sidecar 进程单例、`AgentInteractionSessionHub` 复用、`host/mcp/handshake` 回调分发与 `protocolSessionId ↔ mcpSessionId` 映射、`stop()` 幂等回收 |
| `src/utility/agent-interaction/session-driver.ts` | 修改 | 补 `capabilityPassport`、ACP `mcpServers` 支持、`recover` 传 `runtimeId`、`effort`/`outputSchema` 支持、`usage` 汇总与返回、`waitForExitConfirmed` 语义对齐 |
| `src/utility/agent-interaction/client.ts` | 修改 | `AgentInteractionClientHandlers` 增 `onMcpHandshake`；`host/mcp/handshake` 入站请求分发（在 `client.ts` 的 `handleIncomingRequest` 里加分支，未知方法仍 `-32601`）；`openSession`/`sendSession` 类型补 `effort`/`outputSchema` |
| `src/utility/agent-session/driver-factory.ts` | 修改（切流核心） | 引入 `resolveSessionBackendForRuntime` 或配置项；`cli_codex` 默认只构造 `AgentInteractionSessionDriver`（不再 new `CodexAppServerSession`）；`sessionAdapterVersion` 对已切 runtime 返回新 sidecar 标识；`sessionDriverSupportsAdeMcp`/`withHostMcpServers` 兼容新 options |
| `src/utility/agent-session/service.ts` | 修改（小切口） | `buildSessionDriver` 为 sidecar 驱动透传 ACP `mcpServers` / `readHostMcpHandshake` 关联（或统一由 `runtime-host` 按 `mcpSessionId` 映射握手证据，减少 `service.ts` 分支改动）；`sessionAdapterFingerprint` 把 `backend` 传入 `sessionAdapterConfigDigest`；`closeAll()` 时关闭 sidecar runtime host（注意测试多实例共享时不要互相误杀——用引用计数或仅在生产单例路径关闭，SPEC 实施时加测试锁定） |
| `src/utility/agent-session/session-adapter-verification.ts` | 修改（小切口） | `sessionAdapterConfigDigest` 增可选 `backend` / `adapterVersion` 字段纳入哈希；`inFlight` 键补 `adapterVersion` |
| `packaging/agent-interaction-lock.json` | 更新 | 锁新版本 bundle SHA-256 与 schema SHA-256；`scripts/stage-agent-interaction.mjs` 不变 |
| `src/utility/agent-interaction/contracts` 与 `src/shared/agent-interaction-contracts.ts` | 同步 | schema 字段与来源 commit/哈希同步 |


### 5.4 业务层 / 引擎层分维护与“接入新 Agent 只在引擎层适配”的落地架构

用户确认架构方向：**后续业务层（TK-Money）和引擎层（AIE）分开维护；接入更多 Agent 在引擎层做适配。** 这正是上游迁移规格 §6.3（Adapter 职责只含 launch profile、wire 协议、请求/响应翻译、事件翻译、特有错误 matcher、能力声明）与 §11（“公共核心不得出现 `if runtimeId === 'cli_codex'` 形式的业务分支。协议差异应位于 adapter 和显式 capabilities”）的本意。

#### A. 现状自查：AIE `0.5.0` 核心层还残留 runtime 硬编码分支（T1 必须收敛）

诚实核对当前已推送的引擎代码：`SidecarSessionManager` 与 `SidecarServer` 里存在 `SUPPORTED_SIDECAR_ACP_RUNTIMES` 硬编码集合、`open`/`recover` 里按 `runtimeId` 字符串判断分支、`toCodexMcpServers` vs `openAcp` 专用分支，以及 `server.ts` 里分别为 Kimi/AGY 手写 `AGENT_INTERACTION_KIMI_EXECUTABLE` / `AGENT_INTERACTION_AGY_EXECUTABLE` 环境变量解析函数。**照这个结构，每加一个新引擎都要改 sidecar 核心好几个文件，违背分维护目标。** 因此在 T1 把 AIE sidecar 核心重构为**插件注册表分发**：

```ts
// 引擎仓 ts/src/runtime-plugin.ts（核心通用接口；业务核心不含任何具体 runtime 名称）
export interface RuntimePlugin {
  readonly runtimeId: string                     // 例如 'cli_codex'、'cli_kimi'、未来新引擎 id
  readonly family: 'codex_app_server' | 'acp'     // 传输协议族，核心只按 family 管公共生命周期
  readonly binaryName: string                    // 默认 CLI 名（宿主可覆盖 launch）
  readonly defaultArgs: string[]                 // 例如 ['app-server'] 或 ['acp']
  readonly mcpChannel: 'thread_config' | 'session' | 'none'
  readonly modelStrategy: 'codex' | 'dsh-tuple' | 'generic-string'
  readonly effortOptionIds: readonly string[]
  readonly defaultFallbackModel: string | null
  readonly envKeyPrefix: string                  // 兼容单引擎 env 前缀，如 AGENT_INTERACTION_KIMI
  capabilities(coreVersion: string, adapterVersion: string): RuntimeCapabilitiesDescriptor
}
```

- 在引擎仓建 `ts/src/adapters/<engine>/profile.ts`（每个引擎一个自包含目录，放 profile、launch/config 构造、特有错误 matcher）和 `ts/src/adapters/registry.ts`（唯一注册处，聚合所有内置插件）。
- `SidecarSessionManager` 持有 `Map<string, RuntimePlugin>`，会话记录存 `runtimeId`/`family`：`open`/`send`/`cancel`/`close`/`recover`/`processStop` 统一按 `family` 路由到 Codex 族适配器或 ACP 族适配器（两个族适配器实现统一内部接口 `SessionBackendAdapter`），`initialize` 的 `capabilities.runtimes` 与 `runtime/capabilities` 由注册表 `map` 动态生成。**核心代码里不再出现 `cli_codex`/`cli_kimi` 字面量 if 分支**（可加一条引擎仓单测断言 `session-manager.ts`/`server.ts` 源码不含具体 runtimeId 字面量比较，防回潮）。

#### B. H1 统一启动描述（去掉按引擎新增 env 解析函数的膨胀）

- 新增单一宿主启动环境变量 **`AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON`**：JSON 对象，键为 `runtimeId`，值为 `{ executable: string, args: string[], env?: Record<string,string>, envPolicy?: 'inherit'|'isolated' }`（zod 严格校验非空 executable/args 字符串数组，拒绝 `NODE_OPTIONS` 注入风险由 `envPolicy: 'isolated'` 默认白名单兜底）。
- 宿主 `process-manager` / `runtime-host` 统一从 TK-Money 自己的 `cli-detector` 解析各 runtime 可执行文件路径与 Node 前缀参数后，一次打包进这个 JSON 传给 sidecar。`resolveXxxLaunchSpecFromEnv` 专属函数收敛为一个通用 `resolveRuntimeLaunchesFromEnv()`；旧单引擎 env 变量仅作向后兼容回退读取。`session/open` 会话参数里依然**绝不接收** `executable`/`launchSpec`（H1 底线不变）。

#### C. 业务层通用驱动去方言化（TK-Money 不再写任何引擎专用会话类）

- TK-Money 的 `AgentInteractionSessionDriver` 改造为**完全 runtime 无关的通用 AIE 协议驱动**：
  - 启动时从 sidecar `initialize`（或 `runtime/capabilities`）缓存的能力描述读取该 runtime 的 `sandboxModes`、`steer`、`models`、`nativeApprovalInterceptable`、`resumeProofSupported`、`mcpChannel`、`structuredOutput` 等能力位，不在宿主代码里写死“Codex 怎样、Kimi 怎样”；
  - MCP 挂载按能力位 `mcpChannel` 适配：`thread_config` 传 `hostMcpServers` 由 sidecar 核工具列表，`session` 传 `hostMcpServers` 且经 `host/mcp/handshake` 桥核握手证据；
  - `driver-factory.ts` 对走 AIE backend 的所有 runtime **只构造这一个通用驱动类**。业务主干不再出现按引擎 new 不同会话类的代码。

#### D. 新增一个 Agent 的标准操作流程（两仓分维护契约）

明确两类场景，对“业务层零改动”给出诚实边界：

1. **场景一：某现有 runtime 换 AIE 承载，或扩展 AIE 已支持的引擎版本/参数**
   - **TK-Money 会话代码零改动**：业务只通过 `lock` 文件升级 AIE bundle 版本与 SHA-256，跑 TK-Money 侧协议兼容测试（对锁定 bundle 跑参数化用例）即可发布。AIE 仓内部独立改 adapter、跑引擎仓 CI 发版。
2. **场景二：接入一个全新的 Agent 引擎（新 `runtimeId`）**
   - **引擎仓（AIE）**：新增 `ts/src/adapters/<engine>/`（profile、launch/model/effort 翻译、错误 matcher、能力声明）+ 在 `adapters/registry.ts` 注册一行 + 新增假引擎 fixture 与 adapter/conformance 测试 + 声明 `capabilities`（含 H1 沙箱、原生审批可拦截、resumeProof、steer、models 等）→ 独立过引擎 CI 与真机冒烟发布。**不触碰 TK-Money 业务代码。**
   - **业务仓（TK-Money）**：只在**声明式产品描述表**里登记产品元数据（`src/shared/runtime-descriptors.ts` 与 `src/shared/runtime-cli-descriptors.ts`：runtimeId、中文显示名、安装器来源、`driverKind`/`sessionAttachment`/`toolChannel` 标为走 AIE 的声明、模型目录项若需要静态兜底则填 `agent-model-catalog.ts`）——**不写新的会话类、不写 wire RPC 解析、不写进程 spawn 状态机**。宿主通用驱动与 `runtime-host` 自动按 `runtimeId` 接通 AIE。
   - 若新 Agent 只是用户本机自定义命令、无需内置进产品目录，后续还可以再开放“宿主自定义 ACP 命令配置项”经 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON` 下发——连描述表都不用改（这是可选后续能力，不在本轮范围）。

#### E. 独立版本与兼容承诺

- 引擎仓 `agent-interaction-ts` semver 独立演进；线协议主版本固定 `agent-interaction/v1`，新增 runtime/可选字段不破坏旧宿主。
- TK-Money 继续只消费 `packaging/agent-interaction-lock.json` 锁定 SHA-256 的发布 bundle；协议契约类型同步记录来源 commit（现有机制已有）。引擎仓 CI 跑自身全量与 conformance；TK-Money 升级 lock 时跑“参数化宿主兼容测试 + 全量 `pnpm test`”。这保证两仓**维护解耦、节奏解耦、部署物哈希可验**。

---

## 6. 分阶段实施门禁与 legacy 退役路线

严格把“切业务流量”和“删源码文件”分开，任何一步失败立即停在当前阶段，**不把未验证 runtime 强行切过去**。

### 阶段 T0：研究定稿（本次交付，只产本文档）

- 交付本 SPEC；未改 `src/` 代码。
- 确认用户对以下两项的选择（见 §8 决策清单）：①目标是否只针对 6 个常驻会话 runtime（不含 One-shot `cli_claude`/`cli_gemini` 与 `builtin`）；②`cli_mcode`、`cli_zcode` 在 AIE 无实现期间是否允许暂时保留 legacy 会话驱动（推荐允许，绝不让这两个 runtime 断链）。

### 阶段 T1：协议与 sidecar 驱动 P0 补齐（引擎仓 `0.6.0` + TK-Money 薄层同步，生产默认仍 `legacy`）

工作包（可在确认 SPEC 后按 §9 并行子代理拆活）：
1. 引擎仓实现 `host/mcp/handshake`（侧发请求）、`effort`、`outputSchema`、ACP `modelUsed` 回传、Codex `usage` 归一化（先用真机/假帧确认 Codex usage 事件名）；补 `AcpSessionAdapter` `read(session.sessionId)` 传参；全部 schema 双校验与假引擎 E2E。
2. 真实验证回归：Codex（`verify-real-codex.mjs`）、Kimi、Antigravity、内置 DSH 冒烟在 `0.6.0` 全过。
3. TK-Money 侧更新 lock 到 `0.6.0`，补 `AgentInteractionSessionDriver` 护照（`adapterVersion = 'aie-ts-session/0.6.0'`）、ACP `mcpServers`、recover `runtimeId`、`effort`/`outputSchema`/`usage` 映射，新增 `AgentInteractionRuntimeHost`。

门禁（T1 → T2 必过）：
- 引擎仓 `typecheck` + 全量 `pnpm test` + 远端 CI 绿。
- TK-Money 侧在不切默认的前提下写**参数化测试**：同一组 `AgentSessionService` 集成测试（可注入的 mock Codex binary 指向共享假 app-server 脚本）分别以 legacy 与 sidecar 驱动运行 `verifyAdapter`、`resolveSessionPersistence`、发送/取消/迟到事件、Stop Run、`closeAll` 后无残留进程。
- `verifyAdapter` 对 `cli_codex`（挂 MCP）返回 `ok: true, outcome: 'verified'`，且落库指纹与 legacy 指纹完全隔离（旧 legacy verified 记录不会被新 sidecar 指纹命中，反之亦然）。

### 阶段 T2：`cli_codex` 业务唯一驱动切到 AIE（零静默回退）并真机验收

> 执行顺序实际落地为三个子步：**T2-a** 在 `service.ts` `buildSessionDriver` 接入策略路由（默认仍 `legacy`，`createSession` mock 优先级最高，指纹按 backend 隔离）——已完成并验证；**T2-b** 在默认不切的前提下，用显式策略或 `TK_MONEY_AGENT_INTERACTION_RUNTIMES` 在隔离项目跑真模型与 S9/AC-14 门禁——已实测通过且全量 `pnpm test` 绿（见 `AGENT_INTERACTION_T2B_REAL_GATE_VERIFICATION.md`，推送至 `c4fe338`）；**T2-c** 已将 `cli_codex` 业务默认切为 AIE 唯一生产会话驱动（`resolveSessionBackendForRuntime` 对 `cli_codex` 恒返回 AIE，忽略 legacy 策略值；`createSessionDriver('cli_codex')` 抛错；仅 `options.createSession` 测试 mock 优先），并把 `codex-app-server-session.ts` / `codex-app-server-protocol.ts` 移入 `legacy/` 隔离区、挂 `legacy/README.md` 台账与 `scripts/check-legacy-boundary.mjs` 守卫（接入 `pnpm test` 前置）。详见 `AGENT_INTERACTION_T2C_SWITCH_AND_QUARANTINE_VERIFICATION.md`。  
> T2-b 已覆盖：AIE `verifyAdapter`、私聊多轮记忆与原生/契约 schema、原生 MCP `ade_context_search` 调用（含宿主放行审计）、S9 成员派工/失败/替补交付/核验全链（含结构化 `model_unavailable`）、AC-14 H1 原生 shell 读写隔离、真实 token `usage`。  
> T2-c 补充实测已覆盖：宿主 `AbortSignal` 中途取消（`stopReason: 'cancelled'`、`closeSession` 确认、0 残留 app-server 进程）与 H1 下的双层工具控制（原生沙箱允许 cwd 内读/拒绝越界读写 + 宿主 MCP 活动回合内同一令牌只读工具放行 / bot-only 工具 `code:'forbidden'` 拒绝并写 `blocked` 审计 / 假 Bearer HTTP 401）。物理删除 `legacy/` 文件属于 T4 里程碑。

- `service.ts` 的 `buildSessionDriver` 在切默认后仅对 `cli_codex` 构造 `AgentInteractionSessionDriver`（`legacy` 类源码进入 `legacy/` 隔离区直至 T4 删除，业务代码无静默回退分支）。
- `service.ts` 的 `buildSessionDriver` 仍复用同一 `attachCodexHostTools`（签发 `hostMcpServer`）与 `onPermission` 回调，确保 REL-04 令牌重签与审批回调口径完全不变。
- 真机隔离项目验证（不得用插库假数据）：
  - `verifyAdapter` 真机握手探测通过；
  - 私聊普通对话、跨轮记忆、`native_session` 任务派工、工具调用双层审批（允许与拒绝各一次）、Stop Run（取消到确认）；
  - **真实 S9 九项自主替补**在隔离项目全过（H5/AC-14 要求）；
  - AC-14 H1 原生 shell 读业务库/越界写实测在 AIE Codex 上通过；
  - Codex 账号额度与成本账本核对（`usage` 若 P1-1 尚未完成，必须确认账本 `costUsd`/token 口径按“未知保持未知”如实记录而非丢账静默算错）。

门禁（T2 → T3）：上述真机验收全过 + TK-Money `typecheck`、相关定向测试、全量 `pnpm test`（用带 `/tmp/tk-test-bin` 的标准 PATH）全过。

### 阶段 T3：ACP 引擎逐个业务切 AIE（`cli_dsh` → `cli_kimi` → `cli_agy`，严禁一起盲切）

对每个 ACP runtime 单独完成：
1. 阶段 T1 的 `host/mcp/handshake` 已通，`verifyAdapter`（含 MCP `ready` 断言）通过；
2. AIE `session/recover` 对该 runtime 真实 `session/resume` 成功，`resumedNativeSession` 仅在 RPC 成功时为真；
3. 业务切到 sidecar 驱动后，隔离项目跑该引擎的真实模型多轮、MCP 工具调用（允许/拒绝/参数篡改拒绝）、取消（确认 `turn_ended` 不冒充 `tree_cleared`）、Close/Stop Run；
4. H1 隔离说明与 AC-14 针对该引擎的口径结论落文档（`sandboxModes: []` 下原生 shell 风险必须有宿主工具白名单/审批阻断证据）。

### 阶段 T4：物理删除已退役 legacy 代码（按文件可拆边界执行）

只有对应 runtime 在 T2/T3 通过且稳定运行满约定的观察窗口后，才执行“删除源码文件”：

| 文件 | 何时可以删 / 怎么删 | 同步必须处理的引用与测试 |
|---|---|---|
| `codex-app-server-session.ts` 与 `codex-app-server-protocol.ts` | `cli_codex` 业务切 AIE 过 T2 门禁，且决定放弃 legacy Codex 回退开关时 | `driver-factory.ts` 移除 import；`service.ts` 的 `CodexAppServerSessionOptions` type 引用改到中立 options 类型；重写/迁移 7 个引用它的测试文件（见 §7）。若保留 `legacy` 回退开关（M6 原文建议保留管理开关），则**不删文件** |
| `dsh-acp-client.ts` 中的 `DshAcpSession` 类 | **不能整删文件**（§3.1 证明 `cli-runner.ts` 用 `runDshAcp`、`model-list.ts` 用 `DshAcpSession` 和类型） | 先把共享类型（`AcpMcpServer`/`AcpMcpHttpServer`/`DshSessionEvent`）移到独立类型文件；若要删 `DshAcpSession` 会话类，须先把 `probeDshModelList` 和 `cli_kimi`/`cli_mcode`/`cli_agy` 的 ACP 模型探测改走 AIE 或独立探测函数，并确认 `runDshAcp` 是否保留在精简后的 `dsh-headless.ts` 中。`cli_mcode` 未迁 AIE 前 `DshAcpSession` 根本不能删 |
| `zcode-app-server-session.ts` / `cli-resume-session.ts` | 本次范围外（ZCode 未迁 AIE） | 只允许把纯类型 `CliResumeSessionOptions` 抽离后清理生产已无实例化的 `CliResumeSession` 类本体（仍需单独小 commit 并跑相关 6 个测试文件） |

---

## 7. 测试影响与迁移策略（防“删文件导致一堆红测试”）

已核实的测试依赖数量（`grep` 统计 `src/**/*.test.ts`）：

| 符号 | 引用它的测试文件数 | 处理策略 |
|---|---|---|
| `CodexAppServerSession` | 7 个测试文件 | T2 期间**保留类作 `legacy` 测试对照与 AC-13 基线**；T4 物理删除类时必须重写这 7 个文件的被测对象（或明确归档删除纯 legacy 内部实现细节测试，把跨 backend 共性断言移入参数化 conformance 套件，不允许悄悄把测试删掉假装通过） |
| `DshAcpSession` | 15 个测试文件 | 数量大且含 DSH-02 能力验收基线；说明只要 `DshAcpSession` 类保留在代码中，大部分测试可继续跑。全删 15 个测试文件的代价极高且会丢协议回归保护，不建议在业务切流阶段同步删测试 |
| `ZCodeAppServerSession` | 3 个测试文件 | 本次不动（ZCode 未迁 AIE） |
| `CliResumeSession` | 6 个测试文件 | 若要清理半退役 `CliResumeSession`，需同步清理/迁移这 6 个测试，建议作为独立技术债工作包，不与 AIE 切流捆绑 |
| `createSessionDriver` | 3 个测试文件直接 import；大量测试通过 `new AgentSessionService({ createSession: mock })` 注入 | **切流代码必须保留 `options.createSession` 优先级**：当调用方传了 `createSession` 注入时一律走注入的 mock 句柄（这正是现有单测的隔离机制），生产默认（未注入 `createSession`）才走 AIE sidecar。否则全量 `pnpm test` 里会真启动几十个 sidecar 进程 |

验收纪律（继承交接与 AGENTS.md）：
- 每个工作包提交前：`pnpm run typecheck`、`pnpm run build`、对应定向测试（`set -o pipefail`，禁止测试失败仍继续 commit/push——引擎仓 0.5.0 初次推送已踩过一次并修复）。
- 节点验收：带标准 PATH（含 `/tmp/tk-test-bin` 的 ffmpeg）跑全量 `pnpm test` 并报告通过/失败/跳过原始数字。
- 真机验收：隔离项目真实发送并等数据库终态，证据 JSON + 报告存 `artifacts/`（沿用 CP-3 证据规范），不手插假数据截图。

---

## 8. 实施前决策项（V1.1 按“彻底清理、架构干净”原则给出默认裁决，用户只改不同意的项）

以下默认值已与用户“清理干净”的目标对齐；用户只需回复“按默认开工”或指出要改哪一条：

| # | 决策项 | V1.1 默认裁决（契合彻底清理目标） | 仍需接受的客观边界 |
|---|---|---|---|
| 1 | 已切 runtime 的 legacy 源码处理 | **物理删除终态**：按 T1～T3 门禁通过后，不在代码里留运行时回退分支；过渡期遗留文件统一进 `src/utility/agent-session/legacy/` 隔离区并挂 `check-legacy-boundary` 守卫，到达清理里程碑即删文件与台账行 | 回滚方式变为 `git revert` 与发布包版本回退（工程上更干净，但线上临时回退需要发版或配置切到仍在 quarantine 的未删项——观察期保留在隔离区正是缓冲） |
| 2 | `cli_mcode` 与 `cli_zcode` 两个 AIE 未支持 runtime | **分两条干净路线清零**：① `cli_mcode` 本质是标准 ACP（`mcode acp`），把 `AcpSessionAdapter` 的 profile 列表补一个 `cli_mcode` 条目（`extraArgs: ['acp']`、通用字符串模型、通用强度 ID，成本极低），假引擎 E2E + AC-13 参数化全过即具备协议切流条件；② `cli_zcode` 是私有 ZCode app-server 协议，单独立 **M5-ZCode adapter** 工作包迁入 AIE，完成后连 `ZCodeAppServerSession` 会话类一起删除 | 本机未安装 `mcode`（`which mcode` 无），`cli_mcode` 的真机模型/S9 实测在本机标注“环境未安装 `mcode` 未执行”，不假报真机验证；`cli_claude`/`cli_gemini` 同理按实测环境如实标注。在 `cli_zcode` 完成 AIE adapter 前，其驱动只在 quarantine 隔离区暂存，不散落在主干 |
| 3 | One-shot CLI（`cli-runner` / `RuntimeInteractionSpec`）清理路线 | **终态走上游 M5 正式 One-shot Adapter（架构图 D4）**：在 AIE 内实现协议级 One-shot Adapter，按 runtime 迁移 `RuntimeInteractionSpec` 的 `buildArgs`/schema 策略/错误匹配器；过渡期 O2 会话包装桥只作验证与过渡脚手架，D4 对应 runtime 验收后即从宿主删对应 legacy 状态机 | ① `runtimeMode: 'workspace'`（写工作区文件）在 AIE 沙箱策略放开且过 AC-14 H1 前**不硬切**，继续保留在隔离清单；② One-shot 的 JSON/Zod 提取、预算与费用账本、幂等账本按 H1/H4 留在 TK-Money 宿主（上游规格 §6.1 明确预算/账本归宿主），删的是引擎 wire/argv 组装状态机，不是宿主业务账本 |
| 4 | `cli_mmx` 的 LLM 文本能力（`mmx text chat`） | **本轮默认不启用、不混入清理**：`cli_mmx` 的媒体生视频/语音适配器（`mmx-media-adapter.ts`）永久留宿主；`mmx text chat` 若要启用另立一个干净的新增 runtime 工作包（按 One-shot 文本通道接入并配测试），不在 legacy 清理 PR 里夹带新功能 | `cli_mmx` 媒体生成是付费外部 API 调用，宿主保留预算与 `paidRequestInFlight` 保护；不因清理 legacy 误删 `mmx-media-adapter.ts` |

**补充说明：物理清理后的 `agent-session/` 目录目标形态（干净终态预览）**
```text
src/utility/agent-session/
├── service.ts                      # 宿主会话编排（保留，不含 legacy wire 状态机）
├── session-handle.ts               # 宿主会话接口（或收敛为 AIE 协议映射后的薄接口）
├── session-manager.ts              # 宿主句柄与生命周期管理（保留）
├── driver-factory.ts               # 只做 backend/driver 分派，几十行纯函数；legacy 会话类清零
├── session-adapter-verification.ts # 宿主验证记录与指纹（保留）
├── session-capabilities.ts         # 宿主能力护照合成（保留）
├── stop-result.ts                  # 宿主停止判决与资源阻断（保留，AGENTS.md 硬约束）
└── （T4 完成后无任何 legacy 会话驱动文件；测试目录只保留针对现行驱动的测试 + AC-13 历史回归场景）
```

**每个 legacy 文件的删除完成定义（DoD）**：
1. 非测试代码零 import（`grep` 核验）；对应类型已迁移到中立位置；
2. 对应业务 runtime 已在 AIE 后端跑绿参数化会话测试（**测的是 AIE 驱动，不是把测试删掉凑绿**）；
3. `legacy/README.md` 台账删除该行，`scripts/check-legacy-boundary.mjs` 通过；
4. 所在工作包独立提交前 `typecheck` + `build` + 定向测试绿，里程碑节点全量 `pnpm test`（标准 PATH）绿。

## 9. 批准后并行子代理实施拆包建议（文件所有权互斥）

若用户确认按 **R2-A → T4** 实施，建议按以下互不重叠的文件边界派子代理并发执行，主会话统一做 `service.ts` / `driver-factory.ts` 集成与 git 提交推送（严禁子代理自行 push 或改 lock 共享同一版本号）：

| 子代理工作包 | 仓库与独占文件边界 | 前置依赖 | 交付验收 |
|---|---|---|---|
| **SA-1：AIE 协议与 Codex 字段补齐** | 引擎仓独占：`ts/src/client-protocol/schema.ts`、`ts/src/adapters/codex/`、`protocol/v1.schema.json`、`protocol/compatibility.md`、`ts/src/sidecar/server.ts`、`ts/src/sidecar/index.ts`、`conformance/fixtures/fake-codex-app-server.mjs` | 无 | `effort`、`outputSchema`、Codex `usage` 事件、`host/mcp/handshake` 在 `server.ts`/`client-protocol` 的分派支持（不碰 `session-manager.ts` 中 ACP 分支以外的公共签名，或先约定接口签名由主会话定死） |
| **SA-2：AIE ACP adapter 握手回调参数化与测试** | 引擎仓独占：`ts/src/adapters/acp/`（`acp-session-adapter.ts`、`types.ts`、测试）与 `ts/src/sidecar/dsh-sidecar-e2e.test.ts`、`kimi-sidecar-e2e.test.ts`、`agy-sidecar-e2e.test.ts` | 与 SA-1 约定 `readHostMcpHandshake` 回调签名 `(sessionId?: string, nativeSessionId?: string) => unknown | Promise<unknown>` | `read(session.sessionId, session.nativeSessionId)` 调用更新，DSH/Kimi/AGY adapter 单测全绿，`modelUsed` 已在 `AcpOpenSessionReceipt` 中 |
| **SA-3：TK-Money 薄层 client / 驱动 / runtime-host 改造（纯新增与薄层文件）** | TK-Money worktree 独占：`src/utility/agent-interaction/*`、`src/shared/agent-interaction-contracts.ts`（**不碰 `packaging/agent-interaction-lock.json`**，测试新 bundle 时用环境变量 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY` 指定路径） | SA-1 的协议字段名契约（按本 SPEC §5.2 先定死字段名即可并行开工） | `session-driver.ts` 补护照/`mcpServers`/`runtimeId`/`effort`/`usage`，`runtime-host.ts` 新增，`client.ts` 支持 `onMcpHandshake`；薄层自身单测全绿（用真实 `0.6.0` bundle 联调） |
| **SA-4：宿主参数化测试基线与 legacy 测试梳理（只写测试/不改生产）** | TK-Money worktree 独占：新建 `src/utility/__tests__/agent-interaction-session-service-contract.test.ts` 及辅助 fixture（不改任何已有 `.test.ts`） | 无 | 用 `AgentSessionService` 参数化跑 legacy 与 sidecar（通过工厂注入点预留 seam），覆盖 `verifyAdapter`、MCP `ready`、发送/取消/迟到事件、Stop Run、跨指纹隔离；先把当前未切流基线跑绿，SA-3 交付后直接切参数 |
| **主会话（不外包）** | 独占修改引擎仓 `ts/src/sidecar/session-manager.ts`（`RuntimePlugin` 注册表路由集成）、`server.ts` 注册表聚合、`ts/src/adapters/registry.ts`，以及 TK-Money 侧 `service.ts`、`driver-factory.ts`、`session-adapter-verification.ts`、最终 lock 版本、两仓 git commit / push / CI 跟踪 | SA-1～SA-4 全部完成并本地合并后 | 串行集成、解冲突、跑全量 `pnpm test`（标准 PATH）+ 真机隔离 S9/AC-14，按 §6 门禁放行切流 |

> 注意 SA-1 与 SA-2 都在引擎仓但文件不重叠：`session-manager.ts` 由主会话在集成时统一接 `host/mcp/handshake` 的 stdio 转发与 `effort`/`outputSchema` 传递，避免 SA-1/SA-2 争抢同一个文件。
