# Agent 引擎交互整改 V0.2 分包任务书与执行记录

> 依据：`docs/TK_MONEY_AGENT_ENGINE_INTERACTION_REMEDIATION_PLAN_V0.2.md`（§7 顺序、§12 决策）。
> 本文记录各包的精确代码入口、文件边界（避免并行冲突）与实测/未实测口径。随实施推进更新结果。

## 通用工程约束

- 命令环境：`export PATH="/tmp/tk-test-bin:/Users/em/.local/bin:/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`（Node v24.22.3、pnpm 10.34.10；`/tmp/tk-test-bin` 内是指向 `~/tools/ffmpeg-evermeet` 二进制的 `ffmpeg`/`ffprobe` 符号链接；`~/.local/bin` 有 `agy` 1.6.4）。
- worktree 复用主仓 `node_modules` 符号链接，禁止 `pnpm install`；tsc 增量缓存报旧错时删 worktree 内 `tsconfig.*.tsbuildinfo`。
- 每包必过：`pnpm run typecheck`、`pnpm run build`、定向 `pnpm test`、`git diff --check`、关键新断言至少 3 项独立变异（变红后恢复复绿）。
- 不绕过授权/预算/四类受保护操作；不改 `SCHEMA_VERSION`（除非单独立项评估迁移）；不静默换引擎或模型。
- 未安装引擎（claude/gemini/mcode/kimi）只写实现 + 夹具单测并标「未实测」；本机已装 codex（0.178.0，额度已恢复）、agy（1.6.4，`~/.local/bin/agy`）、zcode（0.18.4）、bundled dsh（0.3.0-rc.3）可实测。

## 第一阶段范围与文件边界（已实施/合并）

| 包 | 分支/提交 | 主要文件 | 状态 |
|---|---|---|---|
| P0-a | `feat/engine-v0.2-p0a` `c849037` | `codex-output.ts`、`codex-errors.ts`（新）、`cli-runner.ts`（额度）、`codex-app-server-session.ts`（双路径/额度）、`codex-schema-compatibility.test.ts`（新，148 条） | 已合入集成分支 |
| G14 | `feat/engine-v0.2-g14` `8130b91` | `task-runtime.ts`（`resolveRuntimeForTaskLike`）、`plan-validation.ts`、`planner.ts`、`preflight.ts`、`apply-review.ts`、`task-executor.ts`（拒绝原因附来源/target）、`runtime-resolution-unification.test.ts`（新，11 条） | 已合入集成分支 |
| G2 | `feat/engine-v0.2-g2` `21a50f5` | `output-contract.ts`（新，`appendOutputContractPrompt`）、`service.ts`（`structuredOutput !== true` 的会话统一在 prompt 末尾拼契约，user 事件只存原话）、`cli-runner.ts`（`cli_zcode` CLI 与 `cli_gemini` 一次性拼 schema）、`output-contract-prompt.test.ts`（新，5 条） | 已合入集成分支 |
| P2 | `feat/engine-v0.2-p2` | `src/shared/engine-failure.ts`、驱动挂接、`task_failed`/`member_turn_finished` payload、读工具 `failureKind`、管家恢复指引、幂等与边界测试 | 已合入集成分支；复审已接通实际重试调度 |

## 第二阶段任务书（第一阶段 §9 验收通过后开工）

### P1：RuntimeInteractionSpec（公共调用规范）

**目标**：把一次性 `cli-runner.ts` 手写的 per-runtime args / prompt 投递 / schema 策略 / model/effort flag / errorMatchers 引用 / retryPolicy 抽成声明式 spec；保持现有 `buildCliInvocation` / `runStructuredCli` 签名与测试兼容。

**已核实入口**
- `src/utility/runtime/cli-runner.ts`：`buildCliInvocation`（约 180-335 行 switch：`cli_agy` 206-228、`cli_codex` 230+、`cli_claude` ~260-279、`cli_gemini` 281-289、`cli_mcode` 295-317、`cli_zcode` 319-330），stdin 帧格式 `frameStdinPayload`（373-378：`cli_agy` 用 `{event:'user',message:{content:prompt}}` NDJSON，其余纯文本），`codexHostExecArgs`（约 137-158）。
- 双路径 schema 判定复用 `src/utility/runtime/codex-output.ts` 的 `requiresPromptSchema`；Prompt 契约文本复用 `codexContractPrompt` 与 `output-contract.ts` 的 `appendOutputContractPrompt`。
- 错误匹配引用 P2 的 `classifyEngineFailure` / per-runtime matcher（不另写一套关键词正则）。
- `--ephemeral` 决策 #7：Codex 一次性 `hostToolsOnly` 已含 `--ephemeral`；非 `hostToolsOnly` 的普通 `codex exec` 当前未带 `--ephemeral`（先实测 `codex exec --ephemeral` 0.178.0 可用——已实测可用），按决策优先验证并补齐普通一次性隔离；**不**扩大 `--ignore-user-config` / `--ignore-rules` 到非 `hostToolsOnly` 路径。
- agy 只读/沙箱对齐（12-27 主 Agent 已实测 agy 1.6.4 根因与解法）：
  - 根因：`--mode plan --sandbox` 下模型仍会尝试 `run_command`，headless 交互权限自动拒绝后整回合无输出，`result.status='SUCCESS'`、`response=''`、无 `structured_output`（stderr：`agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied...`）。这就是 12-26 验收记录里 agy 成员交付缺 `summary/body` 的真凶。
  - **已实测有效解法**：`cli_agy` invocation 增加 `--settings '{"permissions":{"deny":["command(*)"]}}'`（Go flag `--settings` 支持 inline JSON，会话级不落盘；`permissions.deny` 是立即硬阻断规则，不同于权限询问自动拒绝）。实测提示明确要求先跑 `run_command` 的场景：加该参数后模型命令被硬阻断但回合继续，返回了完整合法的 `structured_output`（summary/body 齐全，exit 0，stderr 空）。同时它保证一次性推理车道不会执行任何 shell 命令（满足只读推理定位；文件读取仍由模型自身工具或宿主 prompt 提供——如需进一步禁写文件可加 `write_file(*)` 等，先按最小必要验证并测试）。P1 把该参数纳入 `cli_agy` spec 的静态 args（或 `readOnlySettings` 字段），补 `buildCliInvocation` argv 断言与真机复测（再跑一条不带「禁止工具」提示的普通文案任务确认稳定返回 `structured_output`）。
- Codex 额度状态更新（12-27 08:00 后实测）：`/usr/local/bin/codex`（0.178.0）额度**已恢复**，`codex exec --ephemeral --skip-git-repo-check --sandbox read-only --json "只回复 ok"` 实测 exit 0 返回 `ok`。P3 的 Codex `model/list` 真机探测、第一阶段 §9 的 Codex 真机业务链都可以在本机真跑。
- ZCode CLI argv 预算：`cli_zcode` CLI 用 `-p opts.prompt` 传 argv（Linux 单参数上限 ~128KB，macOS ARG_MAX ~1MB）；设保守字节预算（如 UTF-8 80KB），超限时走 stdin（先实测 zcode CLI 是否支持 `-p -` 或 stdin 模式；不支持则在超限时抛带明确指引的 `StructuredCliNotStartedError`/`Error`，不静默截断 prompt）。

**明确边界（防与 P3/P4 冲突）**
- 新建 `src/shared/runtime-interaction/`（纯数据 + 纯函数，类型与 builder 可拆文件），`cli-runner.ts` 改为读 spec；不修改 `src/shared/runtime-descriptors.ts`（`cli_zcode` descriptor 对齐移到 P4，避免与 P4 的 driverKind/sessionAttachment 改动冲突）。
- 不修改 `service.ts`、`dsh-acp-client.ts`、`zcode-app-server-session.ts`、`model-list.ts`。spec 中可声明 `modelsDiscovery` 描述性元数据供后续引用，但不在 `model-list.ts` 接线（P3 负责 `model-list.ts`）。
- `session-handle.ts` / `cli-resume-session.ts` 的死代码与注释清理也移交 P4（P4 一并处理 descriptor 与 `CliResumeSessionOptions` 类型引用）。

### P3：模型目录与推理强度（全部 10 runtime，区分静态目录与真实验证）

**目标**：按 V0.2 附录 C 覆盖全部 10 runtime 的模型目录与逐模型推理强度（effort）；`listRuntimeModels` 按 runtime 分派探测与静态 fallback；保持 `RuntimeModelListView.source`（`'catalog' | 'probed'`）等对外契约兼容。

**已核实入口与边界**
- `src/utility/runtime/model-list.ts`：现有 `listCatalogModels`、`probeDshModelList`（`DshAcpSession` 读 `advertisedModelOffers`）、10 分钟成功 / 30 秒失败缓存、`listRuntimeModels(runtimeId, options)`。`options` 扩展支持 `commandOverride`、超时、`modelOverride`（探测用默认/指定模型开会话但**不下发 set_config_option 改用户配置**，除非只为探测临时会话）。
- `src/shared/agent-model-catalog.ts`（`getAgentModelChoices`）、`src/shared/runtime-models.ts`（`RuntimeModelOption` / `RuntimeModelListView`）：读现有类型与 renderer 消费处（grep `RuntimeModelOption` / `listRuntimeModels` / effort 选择器）再扩展。逐模型 effort：Codex `supportedReasoningEfforts` + `defaultReasoningEffort`；Claude `supportedEffortLevels`；ACP 宣告 effort configOption（有则读，无则不强造）；DSH 现有 effort 选项保持兼容。若 UI 模型选择器已有 effort 入口则按模型过滤可选项；没有则不硬塞新 UI 大块，先保证数据与 IPC 契约正确并有单测。
- **防冲突关键要求（不修改 `dsh-acp-client.ts`）**：把 ACP `configOptions` / `models.availableModels` 解析写成新纯模块 `src/utility/runtime/acp-model-offers.ts`（可参考 `dsh-acp-client.ts` 中 `advertisedModelOffers` 的解析逻辑），并新建轻量独立 ACP 探测客户端 `acp-model-probe.ts`（自己 spawn ACP 进程 → `initialize` → `session/new`（`mcpServers:[]`）→ 读响应里的 `configOptions` model 项与 `models.availableModels`/`currentModelId` → 立即关闭回收进程）。这样不改动 `DshAcpSession` 主类，完全避开与 P4/P5 在 `dsh-acp-client.ts` 上的文件冲突。探测 Kimi 时用 `cli_kimi` 启动参数（读 `dsh-acp-client.ts` 的 `AcpLaunchProfile` 确认各 runtime 的 `extraArgs`，如 kimi `acp`、mcode/agy 对应入口），Kimi 模型 id 保持 `provider/model` 且 `default` 不作为 `--model default` 下发。
- Codex `model/list`：新建独立轻量 app-server 探测（spawn `codex app-server` → `initialize` → `model/list` `{limit:100, includeHidden:false, cursor}` 分页 ≤20 页 → 解析 `data`/`models` 数组字段、`supportedReasoningEfforts`/`defaultReasoningEffort`/`serviceTiers` → 关闭回收进程），可参考 Orca `codex-structured-model-catalog.ts` / `codex-model-list-discovery.ts`（本地只读快照 `~/tools/refs/orca`）与本仓 `codex-app-server-session.ts` 的 JSON-RPC 帧读写方式。不修改 `codex-app-server-session.ts`。
- Claude `list_models`：`claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --settings '{"disableAllHooks":true}'`，stdin 一行 `{"type":"control_request","request_id":"...","request":{"subtype":"list_models"}}\n`；解析 `control_response`（字段见 V0.2 C.2，丢弃 `disabled:true`，`resolvedModel` 优先作 id，别名去重；error 或 exit 0 无 models → 空回退静态种子）。本机未装 → 只写实现 + 夹具单测，标未实测。
- 静态种子核对（写进 `agent-model-catalog.ts` 或对应目录源）：
  - `cli_claude`：fable / opus / sonnet(默认) / haiku（以现有 `getAgentModelChoices('cli_claude')` 对齐，若现有不同则核对 Orca 种子与注释）。
  - `cli_gemini`：附录 C 的 5 项静态种子（`gemini-3.1-pro-preview`、`gemini-3.8-flash`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-3.5-flash-lite`；与现有 `getAgentModelChoices('cli_gemini')` 对比，更新到附录 C 口径并在报告注明变化）。
  - `cli_kimi`：`default`（不下发 `--model`）、`kimi-code/kimi-for-coding`、`kimi-code/k3`。
  - `cli_agy`：`default`（Config default，不下发 `--model`）+ 探测补充；`agy models` CLI 解析（子命令已在本机 `agy --help` 确认存在）作为 ACP 之外的另一来源，任一先成功即可（注意缓存 10 分钟/失败 30 秒与整体 ≤25s 超时清理）。
  - `cli_mcode`：ACP 通用会话宣告（`mcode acp` 或按 `dsh-acp-client.ts` profile 的实际入口），静态种子不凭空造 id（留空或现有种子）。
  - `cli_zcode`：不探测，保持手填/Provider Config 默认（`listCatalogModels` / `source:'catalog'`，`error:null`）。
  - `cli_mmx` / `local_builtin`：不适用，返回静态空/`catalog` 不报错。
- 缓存键与分派：10 个 runtime 各自独立缓存（`Map<RuntimeProviderId, ...>` 已按 runtimeId 分键，沿用）；probe 失败返回 `source:'catalog'` + `error` 说明（与现有 DSH 行为一致），并新增字段或保持 `source` 兼容。
- 验收：parser/分页/去重/effort/argv/超时清理夹具单测；本机实测 `cli_codex`（0.178.0 已恢复）、`cli_agy`（1.6.4）、`cli_dsh`（bundled ACP，若缺 key 如实记探测 error 或宣告列表）的 `listRuntimeModels` 结果；未安装 4 个明确标「未实测」。

### P4：会话协议与工具能力验证（优先工具能力核验）

**范围**：Team 工具指纹、ACP 工具能力核验、ZCode 取消/停止/恢复语义、`cli_zcode` descriptor 与实际驱动对齐、`CliResumeSession` 清理、Codex `structured_output`、能力声明单一来源。

**已核实入口与设计方向**
1. **Team 工具指纹**：
   - `src/utility/agent-session/service.ts:3462-3482` `sessionAdapterFingerprint` 的 `mcpToolNames` 目前拼 `ADE_MCP_TOOL_DEFINITIONS` + `ADE_BOT_TOOL_NAMES` + 条件 `ADE_BOT_WORKFLOW_TOOL_NAMES`，缺 `src/utility/mcp/team-tools.ts` 的 `TEAM_MCP_TOOL_DEFINITIONS`（先确认 `TEAM_MCP_TOOL_DEFINITIONS` 工具名与宿主 MCP 实际注册的 Team 工具名一一对应——grep `TEAM_MCP_TOOL_DEFINITIONS` 在 `ade-mcp-host.ts` 或 `service.ts` 的注册方式，按开关条件与实际注册保持一致）。
   - 指纹变了 → 已验证记录自动失效需重新握手（既有机制）；更新相关指纹测试，并在文档/报告写明重新握手原因。bump 对应 session adapter version 常量（若工具面变化已反映在 `configDigest` 而驱动协议行为未变，按测试约定决定是否需要 bump adapterVersion，不要无意义双 bump）。
2. **ACP `hostMcpStatus` 真核验**（`src/utility/runtime/dsh-acp-client.ts:1092-1095` 目前 `session/new` 成功即置 `'ready'`）：
   - 宿主 MCP 服务 `src/utility/mcp/ade-mcp-host.ts` 每个请求都带 Bearer 凭据并解析出 `credential.sessionId`（410-473 行），且已处理 `initialize`（507 行）与 `tools/list`（525 行）。在 `ade-mcp-host.ts` 为每个 `sessionId` 记录握手观测事实（`initializeAt`、`initializedNotificationAt`/`toolsListAt`、`lastToolNames` 或工具数；接口如 `readMcpClientHandshake(sessionId)` 或回调），这是宿主可核对的客户端连接事实。
   - ACP 驱动或 `service.ts` 只有在观测到该会话凭据对应的真实 MCP `initialize`（以及实测客户端会发的 `tools/list`）后才把 `hostMcpStatus` 置 `'ready'`；只有 `session/new` HTTP 声明成功未观测到连接 → 保持 `'pending'` 并在有界等待后按既有 §8.4 规则处理（`verifyAdapter` 需要 `hostMcpStatus==='ready'` 时等待有界时间，未 ready 不判 verified；业务会话 `hostToolsAttached` 为 false 退信封模式，不换通道、不抛崩 start）。
   - **先真机观测**：用本机 bundled DSH ACP 和 `agy acp`（`/Users/em/.local/bin/agy acp`）各起一次带宿主 `mcpServers` 的会话，记录 Agent 侧实际发出的 MCP JSON-RPC 方法序列（是否发 `initialize`、是否紧接 `tools/list`、时机是在 `session/new` 内还是首个 prompt 前）。按**实测到的客户端行为**设定判定条件，避免写出 DSH/agy 永远达不到的条件导致宿主工具永远挂不上！若某客户端只在首回合 prompt 时才连 MCP，则 `verifyAdapter` 探测分支需如实反映（或只做轻量 MCP 初始化回合/如实标 pending 并在报告中说明，不能假装 ready）。附真机观测日志结论（脱敏）。
   - 一次性 DSH/Kimi 车道（`cli-runner.ts` ACP 分支）是否带宿主 MCP：按 `toolChannel`/能力决定，保持现状除非已支持，报告说明结论。
3. **ZCode 取消/超时/续接语义**（`src/utility/agent-session/zcode-app-server-session.ts`）：
   - 先读 `zcode app-server` 协议在本仓的实现与测试夹具（grep `zcode-app-server-session` 测试文件、`session/stop`、`cancel.turn`、`session/resume`、`session/create`）。
   - 实现 `supportsTurnCancel`（能力声明与 `SessionCapabilities` 同源；注意 `sessionSupportsTurnCancel` 还会看 capabilityPassport `cancel.turn` 是否 verified——确认宿主验证记录与声明一致，不要只改布尔值导致 `service.ts:2330` 仍判 false）。
   - 取消与超时也真实发送 `session/stop`（或协议对应停止方法；先核实 ZCode app-server 实际停止方法是 `session/stop` 还是别的），未确认停止保持 `unknown`（沿用 `stop-result.ts` 语义）。
   - `session/resume`（或现有续接方法）失败时回退 `session/create` 新建（带一次性说明日志，不改用户配置），续接失败后的旧 nativeSessionId 不污染台账。
4. **`cli_zcode` descriptor 与实际驱动对齐 + `CliResumeSession` 清理**：
   - 现状：`src/shared/runtime-descriptors.ts` 里 `cli_zcode` 是 `sessionAttachment:'resumable_cli', driverKind:'resume_cli', toolChannel:'none'`，`driver-factory.ts` `SessionDriverRuntime` 只含 `'persistent'`；生产 `service.ts`（约 3243、3484-3498、3750 行）对 `cli_zcode` 走 `isResumableCliRuntime` 分支并实际实例化 `ZCodeAppServerSession`（用 `CliResumeSessionOptions` 类型）。
   - 把 `RuntimeDriverKind` 增加 `'zcode_app_server'`、`cli_zcode` 改为与生产一致的 `sessionAttachment:'persistent'` / `driverKind:'zcode_app_server'`（`toolChannel` 按 ZCode 实际是否支持挂宿主 MCP 定，未支持保持 `'none'`），并同步 `isSessionDriverRuntime`/`SESSION_DRIVER_RUNTIMES`/`SessionDriverRuntime`/`isResumableCliRuntime`/`driver-factory.ts`（`createSessionDriver` 与 `sessionAdapterVersion` 分派 `ZCodeAppServerSession` 和 `ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION`）、`service.ts` 原 `isResumableCliRuntime` 分支（迁移到统一 session driver 分支，保留 ZCode 的 modelSelection 与 `sessionAdapterFingerprint` 特殊 configDigest）以及 planner/preflight/scheduler 里引用 `isResumableCliRuntime`/`sessionAttachment` 的地方。
   - 这是类型级重构，必须 `pnpm run typecheck` 全绿并跑全部会话/规划/预检测试；若发现某处把 `'resumable_cli'` 当「ZCode 非 app-server」语义使用导致行为改变，保持业务语义等价并在报告列出。
   - `CliResumeSession`（`cli-resume-session.ts`）：生产已不实例化，但 `CliResumeSessionOptions` 被 `ZCodeAppServerSession`/`service.ts` 引用且 `agent-session-cancel.test.ts` 等 3 个测试文件直接使用它。将共享 options 类型保留（或抽为 `CliSessionOptions` 并保留别名导出），修正 `session-handle.ts` 顶部过时注释（ZCode 生产用 `ZCodeAppServerSession`）；保留仍有独立单测的 `CliResumeSession` 类作为 legacy/fallback 或明确标注不用于生产路径，**不要为删类而删测试或改坏既有取消用例**。
5. **Codex `structured_output` 与 `sessionPersistence`、能力声明同源**：
   - `codex-app-server-session.ts`：当 `outputSchema` 原生路径（非 promptSchema）时，检查 `item/completed` 的 `agent_message` / `structured_output` 字段与 `turn/completed` 是否带结构化结果字段（先读协议类型 `codex-app-server-protocol.ts` 与现有测试 fixture，按真实协议形状读取；读不到保持现有 text 提取兜底）；结构化解析/协议错误接 P2 `attachEngineFailure` 分类（不覆盖 P2 已接的额度/错误分类）。
   - ACP `sessionPersistence`：确认 `ephemeral` / `persistent` 在 ACP 路径的实际映射（目前 `dsh-acp-client.ts` 是否有 session/load 与 resume 的分支），使声明与行为一致（不能支持 persistent 的 ACP 路径诚实保持 ephemeral）。
   - ZCode 能力声明（`capabilities` 与 `capabilityPassport`）从同一来源派生（避免一处 `streams:true`、另一处矛盾）。

### P5：进程治理与可观测性（避免过度串行化）

**前置与边界**：Wave B 与 P4 并行，但 P5 **只新建模块 + 改 `cli-runner.ts` 和必要的 DB/审计只增函数**，**不直接改 `dsh-acp-client.ts`、`codex-app-server-session.ts`、`zcode-app-server-session.ts`、`service.ts`**（这些归 P4）；P5 会话侧 supervisor 接线由主 Agent 在 P4+P5 都合并后统一做 3 行级接入（或 P5 导出开箱即用的包装函数供主 Agent 调用）。

**任务内容**
1. `src/utility/runtime/process-supervisor.ts`（新）：
   - 为常驻会话子进程提供统一 supervisor 包装（纯 Node child_process 工具，易单测）：stdin EOF → SIGTERM → 宽限后 SIGKILL 整个 detached 进程组（POSIX `process.kill(-pid)`，Windows `taskkill /T`，参考 `cli-runner.ts` 现有一次性杀树逻辑）；`owner-death` 检测（宿主进程退出时通过父进程死亡轮询/管道 EOF 兜底自清理，确保不会遗留孤儿 app-server）；退出时给出 root 退出码与进程树是否已清空的判决（`rootExited`/`treeCleared`/`unknown`）。提供 `createSessionProcessSupervisor(child, options)` 返回 `{ stop(reason), dispose(), verdict() }`，供主 Agent 接进 3 个会话驱动的 `close()`/`waitForExit()`。
2. Codex `CODEX_HOME` 短命 spawn 锁（`codex-home-lock.ts` 新，**只锁并发短命 spawn，不锁常驻会话、不锁其他引擎**）：
   - 防同一 `CODEX_HOME` 下并发一次性 `codex exec` refresh token 轮转竞争：用锁文件（`CODEX_HOME/.tk-money-exec.lock` 或 `os.tmpdir()` 按 CODEX_HOME 哈希命名）+ `fs.open(..., 'wx')` 原子创建（存 pid、pid 存活检测防 stale 锁——进程死后可安全接管 stale lock）、有界等待（如 30s 超时退化为带说明继续或报可重试错误，选合理行为并测试）与 `finally` 释放。
   - 接入 `cli-runner.ts` 的 `cli_codex` 一次性子进程执行段（含 `runStructuredCli` 的一次性 codex 路径）：只包住 spawn → exit 的短命阶段；同 `CODEX_HOME` 并发两个 `runStructuredCli` 在测试中验证第二个等第一个释放后才 spawn（用 mock 慢脚本验证不重叠），不同 `CODEX_HOME` 不互斥，**不做全引擎/全会话串行化**。
3. `engine_failure` 可观测：
   - 新增轻量记录函数（如 `recordEngineFailureEvent` 于新文件）：把 `EngineFailureSummary`（runtime/kind/code/retryable/message 截断脱敏、**绝不记录密钥/token**）写入：① `audit_logs`（复用 `src/utility/db/analytics.ts` 的审计写入函数，eventType `'engine_failure'`，按项目上下文关联 taskId；无 projectId 时跳过 audit 仅写日志）；② `run.log` / `session.log`（追加一行 `[engine_failure] runtime=... kind=... code=... retryable=... msg=...`，复用 `safeAppendLog`）。
   - 接入 `cli-runner.ts` 失败出口（超时/额度/schema/非零退出统一打一条 `engine_failure` 日志，不重复刷屏）；会话侧 `agent_session_events` 的 `engine_failure` 事件类型由主 Agent 在合并后检查 `service.ts` 事件白名单再接（避免与 P4 改 `service.ts` 冲突——若 P5 要接 `service.ts` 的 `catch` 段，只加 3-5 行独立调用并在报告高亮行区间，主 Agent 合并处理）。
   - 诊断面板「最近失败原因」：先查 renderer 现有引擎/运行时设置面板与 `cli-detector` / `runtime-setup-service` 的状态字段；若有现成 `note`/`lastError` 字段可复用则显示 `kind` 对应的人话 + 原文摘要（最小改动，不大改 UI）。

## 验收记录汇总

### 集成复审修复（2026-12-27）

复审发现的四项问题已修复：

1. **恢复调度**：`managerTurnOutcome` / `thrownManagerTurnOutcome` 的外层重试车道采用结构化 `EngineFailure`；`result_unknown`、不可重试的引擎不可用等不再自动重跑。`commitFailedManagerTurn` 使用各类恢复策略的补跑次数、退避表及 `retryAfterMs`，显式全局次数上限仍然有效。
2. **进程树停止**：Codex、ACP、ZCode 的 `stopOwnedProcess` 统一使用 `supervisorVerdictToAgentStopResult`；`treeCleared=false/null` 均保持未确认，不再只凭根进程退出报告 `descendants=isolated`。
3. **Codex 结构化输出**：会话驱动读取 `item/completed` 与 `turn/completed` 的 `structured_output` / `structuredOutput`（含 `result` 嵌套），原生结构优先于普通 agentMessage 文本。
4. **临时会话**：ACP/ZCode 的 `ephemeral` 忽略旧原生 resume id、总是新建；本地 close 发出 `session/close` 请求，只有显式 `closeSession` 收到对端确认才视为原生关闭确认。`persistent` 保留续接。Codex/ACP/ZCode 适配器版本均升至 v3，旧验证记录按新指纹重新握手。

实际运行命令与结果：

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | Node / Web 类型检查通过 |
| `pnpm run build` | 主进程、preload、renderer 构建通过 |
| `pnpm test src/utility/__tests__/manager-event-recovery.test.ts src/utility/__tests__/hc-r2-failure-classification.test.ts src/utility/__tests__/hardcode-r2-p0.test.ts src/utility/__tests__/engine-failure-recovery.test.ts` | 4 文件、43 条通过 |
| `pnpm test src/utility/__tests__/p5-driver-stop-verdict.test.ts src/utility/__tests__/process-supervisor.test.ts src/utility/__tests__/codex-app-server-session.test.ts src/utility/__tests__/dsh-session.test.ts src/utility/__tests__/zcode-app-server-session.test.ts` | 5 文件、57 条通过 |
| `pnpm test src/utility/__tests__/codex-app-server-session.test.ts src/utility/__tests__/codex-schema-compatibility.test.ts src/utility/__tests__/output-contract-prompt.test.ts` | 3 文件、172 条通过 |
| `pnpm test src/utility/__tests__/dsh-session.test.ts src/utility/__tests__/zcode-app-server-session.test.ts src/utility/__tests__/dsh-acp-antigravity.test.ts src/utility/__tests__/dsh-acp-resource-boundary.test.ts src/utility/__tests__/dsh-runtime-model-list.test.ts src/utility/__tests__/p5-driver-stop-verdict.test.ts` | 6 文件、64 条通过 |
| `pnpm test src/utility/__tests__/rel-06-session-adapter-verification.test.ts src/utility/__tests__/dsh-session.test.ts src/utility/__tests__/zcode-app-server-session.test.ts src/utility/__tests__/codex-app-server-session.test.ts` | 4 文件、74 条通过 |
| `pnpm test`（日志 `/tmp/tk-engine-review-fixes-full.log`） | 运行约 869 秒后被用户中止；中止前日志有 212 个测试文件通过记录、0 条 FAIL，无最终汇总，不能记为全量通过 |

新增回归覆盖：结果未知禁止重跑、429 自定义等待、超时只补跑一次；三个驱动的存活/未知后代停止判决；Codex item/turn 两种结构化结果；ACP/ZCode 临时与持久会话分路。未安装引擎与 Windows 进程树仍未真机实测，P6 按 §12 决策暂缓。
