# Agent 引擎交互整改方案（TK-Money × Orca 代码对照）V0.1

> **基线**
> - TK-Money：`dev dfb7208`（`SCHEMA_VERSION` 61，2026-12-27）
> - Orca：`stablyai/orca@99f17c31`（本地只读快照 `~/tools/refs/orca`，2026-12-18）
> - 既有调研：`docs/orca-agent-session-architecture.md`（2026-12-12，基于 Orca `52d6215c`，讲 ACP/截图会话架构）；本方案是它的补充，聚焦「宿主 ↔ 引擎」的**交互契约**，覆盖一次性车道、会话车道、错误/重试、模型目录、进程治理。
>
> **证据口径**：【读代码·TK】= TK 源码确认；【读代码·Orca】= Orca 源码确认；【实测】= 真机跑过；【推断】= 未验证。除注明外，所有行号以基线为准。
>
> **起因**：真机上 Codex 会话握手已通过，但管家和成员调用被 Codex **拒绝应用提交的 JSON Schema**（`turn/start.outputSchema` / `codex exec --output-schema`）。读代码确认 Orca 对 Codex **从不发 JSON Schema**，由此引出本方案：把 TK 的引擎交互按 Orca 的经验重新梳理一遍，给出分包的整改方案。
>
> **状态**：草案，未提交；开工前按包另写规格。

---

## 0. 一页结论

1. **TK 的引擎交互是「一次性结构化 CLI 车道 + 4 个异构会话驱动」拼起来的**：10 个 runtime（6 个有会话、4 个没有），每层的逻辑都能跑，但缺少**按引擎声明的交互契约**，于是引擎的特异性（strict schema 校验、开放对象、模型名、权限模式、错误文本、会话能力）在某一层意外暴露。这次 Codex 拒 Schema 就是「结构化输出」这一层按引擎一刀切的结果。
2. **Orca 的经验**（只读对照，规模约 58.9 万行 TS）：
   - **结构化输出不靠 JSON Schema**：对 22 个 ACP 引擎、Codex app-server、Claude Agent SDK 都不下发 `outputSchema` / `response_format`；一次性文本生成靠「prompt 约定 + 本地清洗 + 精确单次重试」；交互会话的结构化数据来自 **MCP 工具调用** 和协议事件（tool_call / plan / usage / requests）。
   - **每个引擎一张声明式的表**：文本生成用 `CommitMessageAgentSpec`（binary / promptDelivery / buildArgs / modelFlag / effortFlag / modelDiscovery / models）；ACP 引擎用 `AcpLaunchSpec + AcpDialect`（约 50 个可定制钩子）；Codex 用独立的 app-server 协议层。
   - **错误分类 + 单次策略重试**：精确文本/退出码匹配（模型不可用、旧 CLI flag 不识别、vendor 拒绝等），每个只重试一次，没有循环；超时 60s + 4MiB 输出上限 + 受控进程树终止（supervisor/进程组、owner-death、stdin EOF→SIGTERM→SIGKILL）。
   - **能力/模型/认证/版本**各有一层（模型目录探测+缓存+静态 fallback、额度/登录探针、版本最低要求及运行期过期检测、共享进程池、home 锁）。
3. **建议**：不整搬 Orca（规模与架构都不合适）；取其**行为契约与分层**，分 **6 个包、3 期** 落地：
   - **P0（止血，本次直接阻塞）**：结构化输出按引擎分流——Codex 一次性与会话车道停发 schema，改为「prompt 自带输出约定（紧凑 schema 文本）+ 既有 `extractJsonValue` / structured-repair / zod」；对 agy/claude/mcode 加策略开关并实测确认。
   - **P1**：新建 per-runtime 的 `RuntimeInteractionSpec`（启动参数 / prompt 投递 / 权限沙箱 / 模型 / 强度 / 会话能力 / schema 策略），`cli-runner` 与各 driver 改读它，按 Orca 对照表对齐差异（`--ephemeral`、用户配置隔离、argv 长度预算等）。
   - **P2**：统一错误分类与重试（`EngineFailure{kind}`：auth / quota / model_unavailable / runtime_unavailable / unsupported / timeout / cancelled / format / unknown；per-runtime matcher 表；与既有 `stop-result` 合并）。
   - **P3**：模型目录与思考强度（**覆盖全部 10 个 runtime，含未安装的 Claude/Gemini/MiniMax Code/Kimi**；发现方式按 Orca 代码对齐：Codex app-server `model/list` 分页、Claude `list_models` control_request、ACP 会话宣告（dsh/agy/kimi/mcode）、`agy models`；静态 fallback 与逐引擎来源见附录 C；缓存）。
   - **P4**：会话协议收口（ZCode driver 的 cancel/超时/回退修正、ACP 的 `hostMcpStatus` 与 `sessionPersistence` 落地、Codex driver 读 `structured_output`/分类错误、`TEAM_MCP_TOOL_DEFINITIONS` 补进指纹、`CliResumeSession` 死代码清理）。
   - **P5**：进程治理与可观测性（常驻进程 supervisor 语义、Codex home 进程锁、统一 `engine_failure` 事件/日志；共享 server 池列为**不做**）。

---

## 1. 范围与边界

**本方案覆盖**：TK 宿主与外部 Agent 引擎（CLI/app-server/ACP/会话）之间的**交互层**——启动与参数、prompt 投递、输出契约、会话协议（回合/事件/取消/恢复/关闭）、宿主工具注入、模型/强度、认证/版本/额度诊断、失败分类与重试、进程治理、可观测性。

**不覆盖**（沿用既有规格）：Manager/成员的业务语义（规划、派工、审批、简报）、执行契约与能力护照的授权规则、费用闸与预算、（除非涉及引擎交互指纹）计划/任务模型。轮子：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（能力缺口/MCP）、`docs/orca-agent-session-architecture.md`（Orca 会话架构）。

---

## 2. 双方架构总览

### 2.1 TK-Money：现状快照

**引擎清单（`src/shared/runtime-descriptors.ts:48-79`）**

| runtime | sessionAttachment | driverKind | toolChannel | 一次性 schema 下发 |
|---|---|---|---|---|
| `cli_agy` | persistent | acp | session（mcpServers） | `--json-schema <file>` |
| `cli_codex` | persistent | codex_app_server | thread_config | `--output-schema <file>`（一次性）/ `turn/start.outputSchema`（会话，coach）|
| `cli_claude` | none | structured_cli | none | `--json-schema <compact>` |
| `cli_gemini` | none | structured_cli | none | 无（`-o json`） |
| `cli_dsh` | persistent | acp | session | 无（ACP，schema 拼进 prompt） |
| `cli_mcode` | persistent | acp | session | `--output-schema <file>` |
| `cli_zcode` | resumable_cli（**与生产驱动不一致**） | resume_cli（**生产用 app-server**） | none | 无（schema 拼进 prompt） |
| `cli_kimi` | persistent | acp | session | 无（ACP） |
| `cli_mmx` | none | builtin | none | — |
| `local_builtin` | none | builtin | none | — |

**分层（TK 现有代码位置）**

```
UI / 任务循环 / 管家、成员回合 / 规划器
   │  resolveTaskRuntime（成员偏好 > 角色绑定）  /  预检（角色绑定）——两端不同源
   ▼
车道选择：一次性（runStructuredCli）  或  原生会话（AgentSessionService → driver）
   ├ 一次性：cli-runner.ts（buildCliInvocation 每 runtime args；schema 落盘；stdout/文件/JSONL 解析；超时；杀进程组；诊断）
   │        └ 调用方各自做 structured-repair（仅 ZodError/StructuredCliJsonError 一次）
   └ 会话：service.ts（会话记录、run link、sendQueues、stopRun/stop-block、事件、权限、指纹/握手）
            ├ CodexAppServerSession（codex app-server）——真正消费 outputSchema
            ├ DshAcpSession（dsh/mcode/agy/kimi，ACP）——忽略 outputSchema
            └ ZCodeAppServerSession（zcode app-server；CliResumeSession 为未使用遗留）
   ▼
宿主工具：ADE MCP（本机 loopback HTTP MCP，按 toolChannel 注入）
诊断：cli-detector / runtime-setup-service / codex-auth / codex-version / protocol-reverify / capability profile / live test
```

**关键事实（读代码·TK）**

- 一次性车道把同一批手写 schema（`MANAGER_TURN_JSON_SCHEMA`、`CONVERSATION_JSON_SCHEMA`、`GENERIC_DELIVERY_JSON_SCHEMA`、`GENERIC_MULTI_DELIVERY_JSON_SCHEMA`、`COORDINATOR_PLAN_JSON_SCHEMA`、`CONNECTIVITY_INFERENCE_JSON_SCHEMA`、`STORYBOARD_ENRICHMENT_JSON_SCHEMA`、`CREATIVE_SCRIPT_POLISH_JSON_SCHEMA`、`COMPLIANCE_AUDIT_JSON_SCHEMA`、`WORK_BRIEF_INPUT_JSON_SCHEMA`）交给 4 个引擎；其中大量是「可选字段不进 required、裸 `{type:'object'}`」的松散写法（如 `MANAGER_TURN_JSON_SCHEMA` 顶层 `required: []`、`claims.items.required` 只 3/8、`actions.items` 无 `properties`）。
- 会话车道：只有 Codex driver 把 `options.outputSchema` 放进 `turn/start`（`codex-app-server-session.ts:489-502`）；ACP 明确忽略（`dsh-acp-client.ts:117-118,320`）；ZCode 忽略。Codex driver 的通知处理只拼 `agentMessage` 文本，**没读 `structured_output`**（未查清 Codex 是否在 agentMessage 返回 JSON）。
- 一次性 Codex：`exec --skip-git-repo-check --sandbox read-only -C … --output-schema … -o … --json … '-'`（`cli-runner.ts:216-237`）；**没有 `--ephemeral`、没有 `--ignore-user-config`**（除了 workspace 的 `hostToolsOnly` 路径，它带 `--ignore-user-config --ignore-rules --ephemeral --disable <25 features> -c mcp_servers={}` 并做隔离探测，`cli-runner.ts:99-144,572-681`）。
- 宿主 MCP：`ADE_MCP_TOOL_DEFINITIONS`(7) + `ADE_BOT_TOOL_NAMES`(9，含 context_search/read) + `ADE_BOT_WORKFLOW_TOOL_NAMES`(4) + `TEAM_MCP_TOOL_DEFINITIONS`(5)。**会话适配器指纹（`service.ts:3451-3493`）只算前三组，不含 Team 工具**。
- 预检用角色绑定（`plan-validation.ts:313-333,443-449`、`planner.ts:1081,1549,1581`、`preflight.ts:61,72`、`apply-review.ts:215-216`），执行/挑任务用 `resolveTaskRuntime`（`task-selection.ts:30-39`、`task-executor.ts:789-885` 含成员偏好/任务显式）——两端可能给出不同结论。
- 模型目录：只有 `cli_dsh` 真探测（`model-list.ts:94-222`）；其他 runtime 用静态目录或空（`shared/agent-model-catalog.ts:30-115`）。
- 错误/重试：Manager 事件层有 `manual/retryable`（认证/额度/未安装→manual；其余 3 次 1/5/15 分钟退避，`manager-events.ts:128-261`）；任务执行失败不自动重试；`RUNTIME_UNAVAILABLE` 判为项目级停派（`dispatch-stop.ts`）；**没有 per-runtime 的错误分类器 / 重试策略**。`model not found` 没有专门分类。
- 进程治理：一次性车道 POSIX 用 detached 进程组 + 进程树快照 + 2.5s fallback（`cli-runner.ts:1385-1489`）；会话驱动无统一 supervisor/owner-death；多会话可能同时开多个 `codex app-server` 共享 `~/.codex`（无 home 锁）。
- 可观测：`agent_session_events`（流式事件）、`audit_logs`（`runtime.*` / `agent.session_adapter_verified` 等）、`run.log` / `session.log`。

**规模**：`src/utility/runtime` 19 文件、`agent-session` 15 文件、`executor` 17 文件；`service.ts` 187 KB。

### 2.2 Orca：参照快照

**三类交互（`~/tools/refs/orca`）**

| 层 | 内容 | 规模（非测试） |
|---|---|---|
| ACP 结构化聊天 | 22 个 `AcpLaunchSpec` + 23 个 dialect；通用 JSON-RPC 会话生命周期、journal、requests、turns、options、discovery、shared-server、relay/kept | `src/main/acp` 多模块；dialects 72 文件 |
| Codex app-server | 完整协议层：`thread/start·resume·fork`、`turn/start·steer·interrupt`、`thread/settings/update`、`thread/compact/start`、`thread/goal/*`、`model/list`、`account/read`、`rateLimits/read`、`skills/list`、`mcpServerStatus/list`、共享 server 池、journal 翻译、账号/额度/版本、config 镜像 | `src/main/codex/**` ~625 文件、7.37 万行 |
| 非 ACP 结构化聊天 | Claude（`@anthropic-ai/claude-agent-sdk` stream-json + control request）、Pi（`pi --mode rpc`） | `src/main/claude/**`、`src/main/pi/**` |
| 一次性文本生成 | 13+1 个 agent 的 `CommitMessageAgentSpec`（claude/codex/opencode/opencode2/pi/amp/cursor/kimi/muse/dsh/copilot/antigravity/jcode/omp）；plan/预算/进程/失败分类/重试/模型发现/策略/托管二进制 | 3 棵树 66 文件、9,022 行 + 进程基础设施约 8,600 行 |
| 终端 TUI agents | PTY + hook + OSC 状态（ambient，本方案不搬） | — |

**关键事实（读代码·Orca）**

- **全仓没有给 Codex 发送任何 `outputSchema` / `response_format` / `--output-schema`**；唯一的 `json_schema` 命中在编辑器 JSON 语言服务设置与 Pi fixture。ACP 路径也没有 `outputSchema`/`structured_output`。
- **结构化数据的来源**：
  - Codex：app-server 通知/物品流（`agentMessage`、`mcpToolCall`、`commandExecution`、`fileChange`、`dynamicToolCall`、`plan`、`reasoning`…）→ journal；
  - Codex 的工具：**MCP 服务器**，经 `thread/start.params.config` 的 `mcp_servers.<name>.url/http_headers/command/args/env` 注入（bot 工具 relay 用 loopback URL + Bearer）；
  - ACP：`tool_call`/`tool_call_update`/`plan`/`usage_update` + agent→client 请求（`session/request_permission`、`elicitation/create`、cursor/grok 自定义请求）→ journal + UI 卡片。
- **`CommitMessageAgentSpec`（声明式）**：`binary`、`promptDelivery: 'argv'|'stdin'|'file'`、`buildArgs`、`singletonOptions`、`modelFlag/effortFlag`、`modelSource: 'static'|'dynamic'`、`modelDiscovery`（CLI 子命令 / `codex app-server model/list`）、`models` 静态 fallback、`defaultModelId`；参数合并把用户 recipe args 放在生成值之前并做单例去重；argv 预算（Windows 30k / Linux 单参数 120KiB）超限走 stdin/file 或拒绝。
- **`AcpDialect`**：约 50 个可选钩子，涵盖模型/effort 语法、权限/模式、命令/上下文报告、工具/子会话归一化、重开/认证/session lost 语义等；`GENERIC_ACP_DIALECT = {}` 为默认实现。**生命周期与行标识共享，只有引擎偏差走 dialect**（`acp-dialect.ts:233`）。
- **失败与重试**：针对精确错误文本/退出码的单次重试（Claude 多步降级、Codex `model_not_found`、Cursor `--trust`、Copilot 模型不可用、OpenCode `--variant`）；错误码文案表（`text-generation-failure-copy.ts`）；CLI 失败带 `errorCode/errorParams/errorDetail`；超时 60s + 输出上限 4MiB + 取消令牌（按 `(operation, cwd, laneId)`）。
- **进程治理**：POSIX 一次性 agent 走 detached supervisor（stdin EOF 1s → SIGTERM 组 3s → SIGKILL 组 1.5s；owner 死亡感知）；Windows `taskkill /T /F`；Codex home 进程锁（短命 spawn 串行，防 refresh token 轮转竞争）；共享 server 池（一进程多线程、lease/router、60s idle）在 Codex 启用、**在 ACP 侧存在但没有 spec 启用**。
- **能力/模型/认证/版本**：模型目录（claude `control_request list_models`、codex `model/list` 分页、agy `models`、opencode `models`、cursor `--list-models`、pi `--list-models`、omp `models --json`、jcode `model list`…）+ 10 分钟缓存 + 静态 fallback；Codex 账号/`account/read`+`rateLimits/read` 探针、`codex login` 流程、最低版本 `0.136.0` 与运行期过期检测；文本生成另有一次性的「模型不匹配提示」。
- **不适用/未验证**：ACP shared-server 池生产未启用；`AcpTextTasks` 一次性文本任务只对 grok/antigravity 开放；不同 CLI 版本的协议差异只能靠实测。

**定位差异**：Orca 是「多 Agent 工作台 GUI」（终端+会话+worktree+journal+账号面板）；TK 是「经营型 Agent 工作台」（执行契约、授权/预算/验收、Manager/成员模型）。Orca 的代码规模与架构不能整搬；可搬的是**对每个引擎的行为事实与契约分层**。

---

## 3. 逐维度对照

（等级：🔴 直接阻塞/高风险；🟠 明显差距；🟡 小差距；✅ 相当）

| # | 维度 | TK 现状 | Orca 做法 | 差距 | 优先级 |
|---|---|---|---|---|---|
| 1 | 引擎清单 / 拓扑 | 10 runtime，6 会话（5 persistent + zcode resume）+ 4 structured/builtin；zcode descriptor 与实际驱动不一致【读代码·TK `runtime-descriptors.ts:48-79`；`service.ts:3234-3256`】 | 22 ACP spec + 3 非 ACP 结构化 + 13 文本 + 一批 TUI；每个 spec 是唯一注册表【读代码·Orca `acp-launch-registry.ts:200-223`、`commit-message-agent-spec.ts`】 | 🟠 TK 缺「每个引擎一张声明式表」，差异散在 switch/driver 里 | P1 |
| 2 | 结构化输出契约 | **同一套松散 schema 给 agy/codex/claude/mcode 4 引擎 + codex 会话**；codex 已被 strict 拒绝；schema 是手写 `Record<string,unknown>`，无严格度校验；ACP/ZCode/Gemini 不下发，靠 prompt | **完全不用 schema**：文本约定+本地解析；交互数据来自 MCP 工具调用/协议事件；文本生成 prompt 给输出格式后清洗【读代码·Orca 全仓 grep 无 outputschema】 | 🔴 Codex 被拒；其他 3 个引擎是否 strict 未知；无 schema 策略表 | **P0** |
| 3 | 启动参数 / prompt 投递 | `cli-runner.ts:181-329` switch 手写；codex 一次性无 `--ephemeral`/`--ignore-user-config`；zcode 一次性 `-p <prompt>` 走 argv（无长度预算）；agy 走 stdin NDJSON；其余 stdin | `CommitMessageAgentSpec` 的 `promptDelivery` + `buildArgs` + argv 预算（30k/120KiB）+ 用户 args 合并/去重 + 只读策略清理提权 flag【Orca `commit-message-plan.ts`、`source-control-command-line-budget.ts`】 | 🟠 无声明式、无预算、无策略清理（除 hostToolsOnly 的 codex） | P1 |
| 4 | 会话协议 | Codex app-server 只做最小子集（thread/start·resume + turn/start + interrupt）；无 steer/fork/compact/goal/settings；ACP 共用 dsh-acp-client（忽略 outputSchema、hostMcpStatus 未验证、sessionPersistence 未落地）；ZCode 无 cancel.turn（能力声明 unsupported）、超时不发 `session/stop`、resume 失败不回退新建；`CliResumeSession` 死代码 | Codex app-server 全协议（含 steer、fork、revert、compact、settings/update、goal、model/list、account/read、rateLimits/read）；ACP 通用生命周期 + 23 dialect；token/session 能力从 initialize 协商 | 🟠 能力/行为不一致；driver 接口只有可选方法，没有强制契约 | P4 |
| 5 | 回合事件 / 流式 | 会话事件落 `agent_session_events`（text/thought/tool/plan/usage/permission/turn-end/error）；Codex driver 没读 `structured_output`；ACP 只映射 6 类更新 | journal 统一事件模型（turn/item/text/tool/plan/usage/request）+ 翻译器；Codex 全物品类型翻译；ACP `session/update` 全类型翻译 | 🟡 事件覆盖面小（但 TK 当前业务够用） | P4 |
| 6 | 宿主工具注入 | 本机 loopback HTTP MCP（`ADE_MCP_TOOL_DEFINITIONS`、bot、workflow、team）；Codex 走 `thread/start.config.mcp_servers.*`，ACP 走 `session/new mcpServers`；`TEAM_MCP_TOOL_DEFINITIONS` 不在指纹里；ACP mcp 状态未真验证；一次性 DSH/Kimi 不传 mcp | 同一套 loopback relay MCP 注入 Codex 与 ACP（`mcp_servers.<name>.*`）、工具列表与权限由会话授权、ACP `mcpCapabilities` 过滤 | 🟠 指纹缺 Team；状态验证弱 | P4 |
| 7 | 模型目录 / 强度 | 仅 `cli_dsh` 真探测；其余静态目录或空；无 effort 目录；模型名错误无分类 | 8+ 引擎动态发现 + 静态 fallback + 10 分钟缓存；effort/fastMode/serviceTier 由目录给出 | 🟠 模型错配直接失败，无发现/回退 | P3 |
| 8 | 认证 / 额度 / 版本 | 仅 Codex/mmx 有 auth 探测；`codex-auth.ts` 文本匹配；无 quota/rate-limit 诊断；版本只有 Codex ≥0.175 与启动重握手 | 登录探针/`account/read`+`rateLimits/read`/`codex login` 流程/最低版本/运行期过期/额度重置时间/用量解析 | 🟠 大多引擎 authStatus=unknown；quota 没有分类 | P2/P3 |
| 9 | 错误分类 / 重试 | 只有 `stop-result` 4 类 + `RUNTIME_UNAVAILABLE` 前缀 + Manager 事件层 `manual/retryable`（3 次退避）+ `manager-error-explainer` 关键词；无 per-runtime 错误码；无单次策略重试；`model not found` 无专门分类 | 错误类/错误码表 + 精确文本单次重试（Claude 降级、Codex 模型不可用、Cursor `--trust`、Copilot 模型、OpenCode variant…）；启动/请求/超时/退出分类；ack floor | 🔴 一个引擎的特异错误文本（quota/model not found/旧版本 flag）会落成「普通失败」 | P2 |
| 10 | 进程治理 / 隔离 | 一次性：detached 进程组 + 快照 + 2.5s fallback；会话：无 supervisor/owner-death；无 Codex home 锁；多会话并起多个 codex app-server 共用 `~/.codex` | supervisor（stdin EOF→SIGTERM→SIGKILL 组，owner-death，root/tree 判决）；Codex home 进程锁；共享 server 池（可选）；managed CLI 托管副本 | 🟠 并发多会话下的 refresh-token 竞争/孤儿进程风险 | P5 |
| 11 | 预检与准入 | 预检（计划校验/planner/审批/复审）用**角色绑定**；执行/挑任务用 `resolveTaskRuntime`（成员偏好/任务显式）；capability passport 仅 `unverified/unsupported`（现场握手才 verified）；workspace 只 Codex 有 win32/darwin 静态记录；预检不会探测引擎可用性（只读缓存） | 启动前读取模型/账号/能力，`initialize` 协商能力（capabilities/sessionCapabilities），未登录/无模型在 UI 先拦 | 🟠 预检与执行不同源；能力声明不统一 | P1/P4 |
| 12 | 模型发现/版本 | `model-list.ts` 只 DSH；`runtime-engine-identity` 做身份 key；protocol-reverify 启动重握手 | 模型目录、版本/新鲜度、CLI 升级后重启提示 | 🟡 方向已有（dfb7208 在做） | P3 |
| 13 | 可观测 | `agent_session_events` + `audit_logs` + `run.log`/`session.log`；无统一错误码；缺诊断面板里的「最近错误类型/原因」 | `errorCode/errorParams/errorDetail` 文案体系；journal 事件与 timeline；usage/额度 | 🟡 缺「引擎失败」的结构化记录 | P5 |

---

## 4. 差距清单（编号，供追踪）

**A. 结构化输出（最紧急）**
- **G1 🔴**：一次性车道把同一批松散 JSON Schema 交给 agy / codex / claude / mcode；Codex 已拒（strict）。
- **G2 🟠**：会话车道只有 Codex 消费 `outputSchema`，且 driver 未读 `structured_output`（靠 `agentMessage` 文本）；ACP/ZCode 忽略，Planner 在 ACP/ZCode 上未把 schema 嵌进 prompt（`planner.ts:1520-1545`），输出格式可能靠猜。
- **G3 🟠**：schema 是手写结构、没有 strict 校验器/测试门禁；开放对象（`actions.items`、`reads.input`）无法 strict 表达。

**B. 启动契约（声明式）**
- **G4 🟠**：无 per-runtime `RuntimeInteractionSpec`；`cli-runner` 与各 driver 各自手写参数。
- **G5 🟠**：一次性 codex 缺 `--ephemeral` 与用户配置隔离（`--ignore-user-config` 等）；用户 `~/.codex` 的 MCP/工具可能被加载（仅 workspace hostToolsOnly 清空）。
- **G6 🟠**：一次性 agy 的只读/沙箱参数与 Orca 的 agy 规格有差距（Orca 用 `--print= --input-format=stream-json --output-format=stream-json --sandbox --settings <deny...>`；TK 用 `--mode plan --sandbox`，prompt 走 NDJSON stdin）；需对齐或确认等价。
- **G7 🟡**：zcode 一次性 `-p <prompt>` 走 argv，无长度预算；Orca 对 argv 有 30k/120KiB 预算与 stdin/file 备用。
- **G8 🟡**：`cli_zcode` 描述表（`resume_cli`）与生产 `ZCodeAppServerSession` 不一致；`CliResumeSession` 为未用遗留。

**C. 错误与重试**
- **G9 🔴**：无 per-runtime 错误分类器（`auth`/`quota`/`model_unavailable`/`runtime_unavailable`/`unsupported`/`timeout`/`cancelled`/`format`/`unknown`），无统一 `EngineFailure`；各 driver 抛普通 `Error`/`TimeoutError`/`AbortError`。
- **G10 🟠**：无单次策略重试（codex `model_not_found`、旧 CLI flag 不识别等）；Manager 事件层的 3 次退避 ≠ 引擎调用重试。
- **G11 🟠**：quota / rate-limit / 未登录 / 版本过旧 在一次性与会话车道都没有结构化诊断（`manager-error-explainer` 只是文本关键词）。

**D. 模型 / 能力 / 诊断**
- **G12 🟠**：模型目录仅 DSH 探测；其他静态或空；无 effort/思考强度目录；无模型不可用重试。
- **G13 🟠**：能力护照里的会话能力只能现场握手为 verified；预检不探测；`hostMcpStatus` 在 ACP 只靠 `session/new` 成功即 ready（无真正工具列表核对）。
- **G14 🟠**：预检与执行 runtime 不同源（`plan-validation`/`planner`/`preflight`/`apply-review` 用角色绑定；`task-selection`/`task-executor`/`openMemberContext` 用 `resolveTaskRuntime`）。
- **G15 🟡**：`TEAM_MCP_TOOL_DEFINITIONS` 不在适配器指纹中（工具面变化不触发重新握手）。

**E. 会话协议**
- **G16 🟠**：四个驱动能力不一致——ZCode 无 `cancel.turn`、超时不发 `session/stop`、resume 失败不回退新建；ACP 忽略 `sessionPersistence`、`outputSchema`；Codex 无原生 close、无 `structured_output` 读取、无 `steer/fork/compact/goal/settings/update`。
- **G17 🟡**：Codex 启动后 `mcpServerStatus` 轮询/ready 判定已有，但 ACP 侧没有等价核对；一次性 DSH/Kimi 的 ACP 分支未传 `mcpServers`。

**F. 进程治理 / 事件**
- **G18 🟠**：会话进程无 supervisor 语义（owner-death、进程组回收证明）；无 Codex home 进程锁；并发多会话共用 `~/.codex` 有 refresh-token 竞争风险。
- **G19 🟡**：`agent_session_events`、`audit_logs` 已有，但缺少 `engine_failure`（runtime/kind/code/retryable）事件与诊断面板口径。
- **G20 🟡**：一次性 codex 流的 `--json` 事件解析、warning 过滤、认证失败检测已有（`codex-auth.ts`、`cli-runner.ts:1629-1631`），但只覆盖 Codex。

---

## 5. 目标架构（设计原则）

**原则**

1. **一个引擎一张声明式表（single source of truth）**：`src/shared/runtime-interaction/<runtime>.ts`（或一个 `runtime-interaction-specs.ts`），CLI 一次性车道与会话驱动都从这里读：binary、args 构造、prompt 投递、权限/沙箱、模型/强度 flag、schema 策略、会话能力、模型发现、错误匹配、重试规则。
2. **结构化输出默认「prompt 约定 + zod 校验 + 既有 repair」**；只有明确通过验证且 strict 合规的引擎才下发 JSON Schema。下发时由统一 `renderSchemaPrompt(schema)` 生成紧凑 schema 文本（现有 ACP/ZCode 分支已有类似做法）。
3. **引擎错误统一类型**：`EngineFailure { runtime, kind, code?, message, retryable, retryPolicy?, raw? }`；per-runtime matcher 表（纯函数、可单测）；与 `stop-result`、`RUNTIME_UNAVAILABLE` 对齐。
4. **单次策略重试**：只对精确匹配、幂等、可解释的错误做一次（如模型不可用→去 model 重跑一次；旧 CLI flag 不识别→降级重跑一次），绝不无限循环；与「格式修复」分开（格式修复仍是同会话再问一次）。
5. **进程治理不依赖引擎**：常驻驱动走统一 supervisor/进程组回收 + owner-death；Codex home 锁；一次性车道已有进程组回收沿用。
6. **预检与执行同源**：`resolveTaskRuntime` 作为唯一 runtime 解析入口（或至少让预检与执行使用同一结果），把成员偏好纳入预检；这条涉及产品口径（见 §11）。
7. **能验证的都验证**：每个引擎至少一个静态契约测试（参数/解析/错误表）+ 一个真机冒烟清单（有装才跑，没装标 unknown）。

**分层图（目标）**

```
引擎选择/准入 ── RuntimeCatalog(spec) + CapabilityPassport（同一来源）
   │
交互契约层 ── RuntimeInteractionSpec（声明式）：invocation / schemaPolicy / sessionCapabilities / models / errors / retry
   │
车道执行 ── 一次性车道（runStructuredCli 读 spec）    会话车道（AgentSessionService + drivers 读 spec）
   │
治理层 ── 进程组/supervisor、home 锁、超时、取消、输出上限
   │
诊断/可观测 ── EngineFailure 事件 + audit + run.log/session.log + 诊断面板
```

---

## 6. 分包（P0–P5）

> 每包按仓库惯例先写规格再派工/实现；下列为方案级范围与验收。

### P0 结构化输出止血（先做；目标：Codex 管家与成员调用恢复）

**问题**：G1/G2/G3。

**改动**
- 新建 `src/shared/runtime-schema-policy.ts`（或并入 `runtime-descriptors.ts` 的 descriptor）：
  - `schemaPolicy: 'schema' | 'prompt-only'` 按 runtime；初始：`cli_codex: 'prompt-only'`；`cli_agy`/`cli_claude`/`cli_mcode` 暂 `'schema'` 并标记「待实测」；`cli_dsh`/`cli_kimi`/`cli_zcode`/`cli_gemini: 'prompt-only'`。
  - `renderSchemaPrompt(schema)`：生成与现有 ACP/ZCode 分支一致的 `[OUTPUT CONTRACT]` 文本（紧凑 JSON 文本 + 说明）。
- `src/utility/runtime/cli-runner.ts`：
  - codex 分支：`schemaPolicy === 'prompt-only'` 时**不传 `--output-schema`**（是否保留 `-o` / 走 `--json` JSONL 回退，按实测）；把 `renderSchemaPrompt(req.jsonSchema)` 追加进 stdin prompt（复用 dsh/kimi 的做法）；
  - 其他 `prompt-only` runtime（gemini 本就没有 schema flag）保持一致；
  - 解析仍用 `extractRuntimePayload` 的 codex JSONL 回退（`structured_output` → `item.text` → `result` → `extractJsonValue`）。
- `src/utility/agent-session/codex-app-server-session.ts`：
  - `turnStartParams` 不再写 `params.outputSchema`；若 prompt 侧没有输出约定，由上层在 prompt 末尾附带 `renderSchemaPrompt`（manager/conversation/generic-agent 的 prompt 已有 OUTPUT CONTRACT，逐条核对）。
  - 读 `item/completed` 等事件时检查是否有结构化字段（待实测确认 Codex 对无 schema 的 JSON 文本回复）。
- 测试（新增 `src/utility/__tests__/v1.5-engine-schema-policy.test.ts`）：
  - cli-runner 对 codex 生成的 argv 不含 `--output-schema`；对 agy/claude/mcode 仍含（现状不变）；
  - `codex-app-server-session` 的 `turn/start` 参数不含 `outputSchema`；
  - `prompt-only` 的 prompt 含 `[OUTPUT CONTRACT]` 与 schema 文本；
  - strict 校验器（纯函数）对现有 schema 做快照报告（不阻断，作为 TODO 清单）。
- **验收**：`pnpm run typecheck` + 定向（cli-runner / codex-app-server-session / manager-runtime / generic-agent / conversation / planner / structured-repair）+ 全量；真机：Codex 管家回合与成员任务调用返回 JSON 并被 zod 通过。
- **风险 / 回滚**：模型不按 JSON 输出时靠 prompt 约定 + 现有 `extractJsonValue`/repair；保留开关 `ADE_ENGINE_SCHEMA_POLICY=legacy` 可临时恢复下发（回滚用）。**替代方案（不先做）**：把 schema 改写成 strict 合规并保留 `outputSchema`（开放对象表达不了，需改协议形状；列为 P3 可选）。

### P1 RuntimeInteractionSpec：启动与 prompt 契约（3–5 天）

**问题**：G4/G5/G6/G7/G8、G14（部分）。

**改动**
- 新建 `src/shared/runtime-interaction/`：
  - 每 runtime 一个 spec：`binary`、`buildArgs({prompt, model, effort, permissions, workDir, imagePaths, promptDelivery})`、`promptDelivery`、`modelFlag/effortFlag`、`schemaPolicy`、`session {driver, capabilities}`、`modelsDiscovery`、`errorMatchers`、`retryRules`；
  - `cli-runner.ts` 的 `buildCliInvocation` 改为调用 spec（保留现有函数签名/测试兼容）；
  - `AgentSessionService`/驱动读 spec 的 capabilities（替代散落的 optional 字段判断）。
- 按 Orca 对照对齐差异（逐条先出核对表，再改）：
  1. 一次性 codex：补 `--ephemeral`；是否 `--ignore-user-config`/`-c features.plugins=false -c features.apps=false`（Orca 的做法）需真机验证（默认一次性 codex 的只读/隔离口径）；
  2. 一次性 agy：对照 Orca `--print= --input-format=stream-json --output-format=stream-json --sandbox --settings <deny write/command/mcp>` 与 TK 的 `--mode plan --sandbox`，确认是否要给 tool-free/只读策略（至少记录差异）；
  3. zcode 一次性 argv prompt：加长度预算检查或改用 stdin（若 CLI 支持）；超限给明确错误；
  4. `cli_zcode` descriptor 与生产驱动对齐（改 descriptor 为 app_server 或显式注明实际驱动；删除未用的 `CliResumeSession`）。
- 测试：spec 快照测试 + 每 runtime argv 断言（基于现有 cli-runner 测试扩展）+ 端口一致。
- **验收**：`pnpm test cli-runner cli-detection runtime-setup ...`；真机冒烟：codex（已装）、agy（已装）、zcode（已装）。

### P2 错误分类与单次重试（3–5 天）

**问题**：G9/G10/G11。

**改动**
- 新建 `src/shared/engine-failure.ts`（类型 + `classifyEngineFailure(runtime, raw)` 纯函数）与 `src/utility/runtime/engine-retry.ts`（单次策略重试）：
  - kinds：`auth` / `quota` / `model_unavailable` / `runtime_unavailable` / `unsupported` / `timeout` / `cancelled` / `format` / `unknown`；
  - per-runtime matcher：吸收 `codex-auth.ts`（401/refresh token）、`manager-error-explainer` 关键词、ACP `explainDshAcpError`、ZCode「Provider Registry 中不存在 Model…」文本、模型名不存在（codex/app-server/CLI）、旧 flag 不识别等；
  - 重试规则：`model_unavailable` → 去掉 model 重试一次；`unsupported`（如 `--effort` 旧版）→ 降级重试一次；`auth`/`quota` → 不重试、给明确文案（含 `codex login` 指引等）。所有重试带次数上限，不循环。
- `runStructuredCli`/驱动调用点统一抛 `EngineFailure`（兼容旧 `contentMessage` 文案）；`stop-result` 与 `RUNTIME_UNAVAILABLE` 走同一分类器。
- 诊断：`runtime_capability_profile` / `runtime-setup-service` / 能力档案的「最近失败」显示 kind + 原文；`audit_logs` 加 `engine.failure`（或复用 `runtime.*`）；`run.log` 写结构化错误行。
- 测试：表驱动单测（错误文本 → kind）、重试单次性（一个请求最多两次调用）、现有错误文案测试更新。
- **验收**：真机——不存在的 Codex 模型 → 一次重试 → 明确 `model_unavailable` 提示；DSH 无 key → `auth/quota` 明确文案（已有）；ZCode Provider Registry → `model_unavailable` 明确文案。

### P3 模型目录与思考强度（3–5 天；**覆盖全部 runtime，含未安装引擎**）

**问题**：G12/G13（部分）。

**已确认口径（2026-12-27）**：用户选择「连未安装的也写上去，参考 Orca 代码补充」——**Claude / Gemini / MiniMax Code / Kimi 全部纳入本轮模型目录与发现实现**（代码 + 解析器夹具单测；本机未装的标注「未实测」，装好后补真机冒烟）。逐引擎来源与 Orca 证据见附录 C。

**改动**
- `src/utility/runtime/model-list.ts`：由「只探测 DSH」泛化为 `listRuntimeModels` 按 runtime 分派。
  - **ACP 会话宣告（dsh / mcode / agy / kimi）**：复用 `DshAcpSession`（`initialize` → `session/new`）。要读**两种宣告**：① `configOptions` 里的 model 选项（TK 已有 `dshModelOffersFromConfig` → `advertisedModelOffers`；`dsh-acp-client.ts:591-594` 注释：mcode 走 `configOptions` 的 `id:'model'`）；② ACP 标准的 `models.availableModels`（`{modelId, name, description?}` + `currentModelId`，Orca `acp-session-setup.ts:26-41`、`acp-structured-handshake.ts:248`；TK 目前只在 dsh 分支读了 `availableModels`/`session/set_model`，P3 需扩到全部 ACP runtime）。Orca 把这叫 `modelDiscovery: { kind: 'session' }`（dsh / kimi / agy 都是；gemini 明确为 `unavailable`，见 `acp-model-discovery-policy.ts`）。
    - **dsh**：保留现有探测；参考 Orca `dshSessionFolderArgs`（`dsh-acp-launch-spec.ts:66-80`）用私有会话目录（`--patch` 把 `session-persistence-jsonl.root` 指到临时目录并禁用 `session-query-sqlite`），不污染用户会话历史；effort 目录参考 Orca `DSH_EFFORT_LEVELS`（`default/none/off/minimal/low/medium/high/xhigh/max`）。
    - **agy**：会话宣告为主；另可按 Orca `agy models` CLI 探测（`commit-message-model-parsers.ts:204-226`：新版本每行 `id\tlabel`，旧版 `name (low|medium|high|thinking)`；`id/label` 等表头行与带空格 id 跳过）；两者先成功者；静态 fallback `default`（Config default，TK 里等价空模型/不下发 `--model`）。
    - **kimi**：Orca `KIMI_LAUNCH_SPEC` 是 `modelDiscovery: { kind: 'session' }`（`kimi-acp-launch-spec.ts:43`）；静态种子取 Orca 文本生成 spec（`commit-message-agent-specs-secondary.ts:86-113`）：`default`（Config default，**TK 落地为空模型/不下发 `--model`，不能把 `default` 当参数值**）、`kimi-code/kimi-for-coding`（Kimi K2.6）、`kimi-code/k3`（Kimi K3）；注释写明 Kimi 必须 `provider/model`，裸名会报 LLM not set；effort 不提供（Orca `effortFlag: []`）。
    - **mcode（MiniMax Code）**：Orca 只有 TUI 元数据（`tui-agent-config.ts:136` detectCmd `mcode`、`minimax-code-non-interactive-command.ts` 0.8.3 子命令语法），**没有模型目录/发现可抄**；按 ACP 会话宣告通用实现，静态种子留空（不编造模型，模型栏允许手填）；真机安装后按宣告补种子。
  - **Codex**：`codex app-server` 短命进程（参考 Orca `CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS`：`-c approval_policy=never -c features.plugins=false app-server`）→ `initialize` → `model/list` 分页（`limit:100, includeHidden:false, cursor`，最多 20 页；`listCodexModelPages`）→ 映射 `model/displayName/description/hidden/defaultReasoningEffort/supportedReasoningEfforts[{reasoningEffort,description}]/isDefault/serviceTiers`；列表为空/不完整回退静态种子（现有 `gpt-5.6-sol/terra/luna/5.5/5.2-codex`，与 Orca `CODEX_SESSION_OPTION_CATALOG` 一致）；effort 取每模型 `supportedReasoningEfforts`（含 `xhigh/max/ultra/persistent` 与 `serviceTiers`）。
  - **Claude（未安装；参考 Orca 实现 + 夹具单测）**：短命 `claude -p --input-format stream-json --output-format stream-json --verbose`（参考 `claudeBackgroundArgs`：`--strict-mcp-config --settings '{"disableAllHooks":true}'`），stdin 写一行 `{"type":"control_request","request_id":"…","request":{"subtype":"list_models"}}`，从 `control_response`（`subtype:success`）的 `response.response.models` 解析：丢弃 `value==='default'` 与 `disabled:true`、`resolvedModel` 优先作 id、`displayName`→label、`supportsEffort`+`supportedEffortLevels`→逐模型 effort、`supportsFastMode`/`supportsAutoMode`（解析器对齐 `claude-model-list-probe.ts:152-208`，含别名标签去重的最小集）。静态种子沿用现有 `fable/opus/sonnet(默认)/haiku`（与 Orca `CLAUDE_SESSION_OPTION_CATALOG` 一致）+ 逐模型 effort 上限（low→max，haiku 无）；探测失败回退种子。
  - **Gemini（未安装）**：Orca 只有静态目录（`agent-session-option-catalog-gemini-cursor.ts:9-32`，注释称按 `gemini --list-models` 0.72.0 的 5 项；与 TK 现有目录一致），且 ACP `modelDiscovery` 是 `unavailable`（「Gemini 只在已登录会话里列模型」，`gemini-acp-launch-spec.ts:57-61`）；P3 **不实现动态探测**，保留现有 5 项静态种子（`gemini-3.1-pro-preview`/`gemini-3.8-flash`/`gemini-3-flash-preview`/`gemini-2.5-pro`/`gemini-3.5-flash-lite`），effort 不提供。
  - **ZCode（已装；Orca 无模型参考）**：Orca 只有 TUI 识别（`tui-agent-config.ts:332`）与额度查询，无模型目录；保持现状（手填/Provider Config 默认，`zcode-provider-runtime.ts` 兜底），本轮不加探测；后续 app-server 若暴露模型列表再补。
  - **mmx / local_builtin**：内置、无模型目录。
- `src/shared/agent-model-catalog.ts`：补 `cli_kimi` 静态种子（上表 3 项）；`cli_dsh` 的 effort 目录按 Orca `DSH_EFFORT_LEVELS` 与实测宣告补齐（优先读 session 宣告的模型级 effort）；`cli_claude`/`cli_gemini`/`cli_codex` 静态种子与 Orca 对齐核对（现有基本一致）。
- `src/shared/runtime-models.ts`：`RuntimeModelOption` 增加可选 `effortLevels`/`defaultEffort`（或独立字段），`RuntimeModelListView` 保持 `source: 'probed' | 'catalog'` 与 `error`；界面模型栏按目录展示 effort；调用点（设置/模型选择/一次性请求的 model 校验）对非法模型给出明确提示（不静默）。
- 缓存沿用：成功 10 分钟 / 失败 30 秒 + 单飞（`modelListCache` / `inflightProbes`）；probe 进程 25–30s 超时，结束时关闭并等进程退出（沿用 `probeDshModelList` 的 cleanup；参考 Orca 探测用 60s 超时 + 4MiB 输出上限）。
- **未安装引擎的验证口径**：全部做 parser/argv/响应夹具单测（用 Orca 代码中的样例输出构造 fixture：Claude `control_response` 行、`agy models` 两行格式、Codex `model/list` 响应）；不写「实测」；写作「按 Orca 代码对齐，真机待安装后验证」。
- 测试：parser 单测 + 缓存单测 + 现有 model-list 测试（新增 `cli_kimi`/`cli_claude`/`cli_agy`/`cli_mcode` fixture 用例）；真机：codex 与 agy 列出模型（本机可测）；claude/gemini/mcode/kimi 待安装。

### P4 会话协议收口与能力声明（5–8 天）

**问题**：G2（会话侧）、G13（hostMcp 验证）、G15、G16、G17。

**改动**
- 驱动接口收口（`session-handle.ts` / `session-capabilities.ts`）：
  - 把能力从 optional 方法提升为显式 `SessionCapabilities` 记录（resume、cancel.turn、close.native、steer、fork、mcp、outputSchema…），`AgentSessionService` 与 `capabilityPassport` 读同一份；
  - 每个 driver 按表补齐：
    - **ZCode**：实现 `supportsTurnCancel`（`session/stop` 真发送）、超时也发 `session/stop`、`session/resume` 失败回退 `session/create`（与 codex/ACP 一致）；descriptor 与驱动对齐；移除 `CliResumeSession` 或标注 deprecated 且不被生产引用；
    - **ACP**：`hostMcpStatus` 需拿到工具列表/握手结果才算 ready（不能仅 `session/new` 成功）；`sessionPersistence` 语义落地（查 ACP/dsh 是否支持；不支持则文档写明）；一次性 ACP 分支（dsh/kimi）是否带宿主 MCP 按能力决定；`mcpServers` 过滤按 `mcpCapabilities`（若协议提供）；
    - **Codex**：`structured_output` 读取（视 P0 实测）；错误按 P2 分类器转 `EngineFailure`；`turn/start` 参数不传 `outputSchema` 时的输出约定核对；可选补 `thread/settings/update` 或 `steer`（按业务是否需要）。
  - 指纹补 `TEAM_MCP_TOOL_DEFINITIONS`（并做一次增量重握手提示）；`ADAPTER_VERSION` 变更需 bump。
- 测试：每驱动契约测试（取消/超时/恢复/关闭/hostMcp 状态）；会话服务测试更新；`v1.5-host-policy-defaults` 等指纹相关用例检查。
- **验收**：真机三驱动往返（DSH 已实测；Codex 待 P0 后；agy/zcode 按可用性）+ 迁移说明（指纹变更→需要重新握手一次）。

### P5 进程治理与可观测性（3–5 天）

**问题**：G18/G19。

**改动**
- 会话进程：统一 `spawnSupervised` 语义（stdin EOF → SIGTERM → SIGKILL 进程组；owner-death 检测；退出结果 root/tree 判决）；`stopOwnedProcess` 现有路径接入；所有 driver 复用。
- Codex home 进程锁：对同 `CODEX_HOME` 的短命 spawn（模型探测/文本生成/多会话并发）串行化（参考 Orca `codex-home-process-lock.ts` 的 promise 链锁）；若暂不做，至少在并发多会话启动时记录风险并限制。
- 可观测：`EngineFailure` 统一写入 `agent_session_events`/`run.log`/`audit_logs`（runtime、kind、code、retry、原文）；诊断面板显示「最近失败原因」；样本事件测试。
- **不做**：Codex app-server 共享进程池（一进程多线程、lease/router、60s idle）——Orca 的实现成本高（`shared-servers` 6,787 行 + 大量测试），TK 当前每会话一进程够用；列为后续可选，不纳入本期。

### P6（可选，按需）多引擎接入与 dialect 化

- 若后续新增 claude/gemini 会话或更多引擎：按 Orca 的 `AcpDialect` 思路，在 `dsh-acp-client.ts` 之上建 dialect 表（先 claude/gemini/opencode 的 ACP 入口与方言差异）；一次性车道按 `CommitMessageAgentSpec` 的风格补 spec。
- 不预先做 23 个 dialect 的全量移植；每个引擎单独立项。

---

## 7. 顺序、依赖与工作量（粗估）

| 包 | 依赖 | 估时（1 人） | 交付物 |
|---|---|---|---|
| P0 结构化输出止血 | 无 | 0.5–1 天 | 代码+测试+真机 Codex 验证 |
| P1 RuntimeInteractionSpec | P0（同文件改动，建议 P0 后做） | 3–5 天 | spec 文件+cli-runner 重构+对齐表 |
| P2 错误分类与重试 | 可并行 P1 | 3–5 天 | `engine-failure.ts` + 测试 |
| P3 模型目录 | 可并行 P1/P2 | 3–5 天 | model-list 扩展（全 runtime，含未安装引擎的夹具单测）+ 真机 codex/agy |
| P4 会话协议收口 | P1（capabilities 表） | 5–8 天 | 驱动契约测试+指纹补全 |
| P5 进程治理/可观测 | 可并行 P4 | 3–5 天 | supervisor/home 锁/事件 |
| P6 可选 | P1/P4 之后 | 按引擎 | — |

建议里程碑：**M1（P0）** 恢复 Codex 调用；**M2（P1+P2）** 启动/错误契约收口；**M3（P3+P4）** 模型与会话能力；**M4（P5）** 治理与可观测。

---

## 8. 验证与验收矩阵

- **每个包的 PR 要求**：`pnpm run typecheck`、`pnpm run build`、`git diff --check`、定向测试（下表）、新增用例 ≥ 1 每改动点，且每个行为断言做过至少一次独立变异。
- **定向清单（随包更新）**：
  - P0：`pnpm test v1.5-engine-schema-policy cli-runner manager-runtime generic-agent conversation planner structured-repair codex-app-server`
  - P1：`pnpm test cli-runner cli-detection runtime-setup runtime-descriptors`
  - P2：`pnpm test engine-failure manager-events manager-error-explainer stop-result`
  - P3：`pnpm test model-list agent-model-catalog`（含未安装引擎的夹具用例：claude list_models、agy models、codex model/list、kimi/mcode ACP 会话宣告）
  - P4：`pnpm test agent-session-service native-session-executor v15-05d-d2-workflow-start v1.5-host-policy-defaults ...`
  - P5：`pnpm test session-adapter-verification agent-session-service real-d5e-runtime-acceptance`
- **全量**：所有合并进 dev 的改动在定稿树上冻结跑全量并记证据文档（按仓库规矩）。
- **真机验收（可用引擎：本机 codex 0.178.0、agy 1.6.4、zcode shim、bundled dsh）**：
  - Codex 管家回合 + 成员任务（P0 后必做；需可用配额）；
  - DSH 管家回合（已有）；
  - agy / zcode 的清单探测与一次会话或一次性调用（按账号可用性）；
  - P3 模型探测（本机可测）：codex `model/list`、agy（ACP 宣告 / `agy models`）、dsh ACP 宣告；claude/gemini/mcode/kimi 仅夹具单测（未装）；
  - 不存在的模型名 → 单次重试 + 明确提示；
  - 并发两任务同 runtime 的进程/锁行为（P5）。
- 未安装的引擎（claude/gemini/mcode/kimi）——**P3 的模型目录按 Orca 代码写实现与夹具单测**，但真机一律标注「未实测」，不写成「已验证」；装好后补跑模型探测冒烟。

---

## 9. 明确不搬的 Orca 部分（避免范围膨胀）

- **native-chat journal / timeline / session projection / UI**（Orca 的 GUI 状态层）；
- **PTY / TUI agent 注入、worktree/终端管理、agent-hooks（OSC 7501）**；
- **Codex 共享 server 池 / relay / kept agent / ack floor**；
- **Codex 账号多 home 管理、额度/用量扫描、托管 CLI 下载与升级**（TK 只做诊断与提示即可）；
- **ACP 23 个 dialect 的全量移植**（只按需借鉴 dialect 模式）；
- **22 个 ACP spec / 13 个文本 agent 的全量引擎接入**；
- Orca 的配置镜像（config.toml 同步）、trust/hooks 写入、历史 rollout 导入、会话 fork UI 等。

**只取**：每个引擎的行为事实（参数/prompt 投递/模型/effort/权限/schema 策略/错误文本/模型发现/进程语义）、「无 schema + 工具调用」的结构化输出思路、错误分类与单次重试、supervisor/进程组与 home 锁。

---

## 10. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 去掉 Codex schema 后模型输出不守 JSON → zod 失败 | prompt 里已有 OUTPUT CONTRACT + 紧凑 schema 文本 + `extractJsonValue` + structured-repair（一次）；真机验证；必要时保留 `ADE_ENGINE_SCHEMA_POLICY=legacy` 开关回滚 |
| 给一次性 codex 加 `--ephemeral`/`--ignore-user-config` 改变行为 | 先跑现状基线 + 真机对比；只加在一次性车道；可回滚 |
| P4 改能力声明/指纹触发重新握手 | 只影响需握手的 runtime；启动 `protocol-reverify` 已有；记录审计 |
| 预检/执行同源改变口径（拒掉此前能跑的任务） | 需产品确认（见 §11），先做「同样的解析结果」不做严格化 |
| 并发多会话共用 `~/.codex` 的 refresh-token 竞争 | P5 加 home 锁；期间在文档/观测提示 |
| 引擎未安装无法验证（claude/gemini/mcode/kimi） | 标 unknown；用契约测试+parser 单测；不写「已验证」 |
| 范围膨胀到整搬 Orca | 按 §9 不搬清单执行；每包独立规格与验收 |

---

## 11. 待确认决策

> **已定（2026-12-27）**：**#6 模型目录「连未安装的也写上去，参考 Orca 代码补充」**——Claude / Gemini / MiniMax Code / Kimi 全部纳入 P3 本轮实现与夹具单测（见 P3 与附录 C）；本机未装的部分不写「实测」，装好后补真机冒烟。

1. **Codex 车道永久不发 JSON Schema（推荐）**，还是先尝试 strict 合规改造保留约束？（推荐前者：Orca 验证过的路线，schema 开放对象难 strict。）
2. **agy / claude / mcode 是否也停发 schema 统一走 prompt+zod**？本机只有 agy 可用；claude/mcode 未安装，需实测后再定；建议 P0 先给配置开关，默认暂保持现状。
3. **预检与执行 runtime 同源**统一到哪一端（执行端的 `resolveTaskRuntime` 优先 vs 预检的角色绑定严格口径）；这影响任务准入行为，需要产品决定。
4. **`RuntimeInteractionSpec` 是否同时重构一次性车道**（P1）还是先只做 P0+P2 最小改动？
5. **P4 是否本期就做 ZCode driver 收口**（cancel/超时/回退）与指纹补 Team 工具？还是只登记为后续包？
6. ~~**P3 模型目录覆盖范围**~~ **已定（2026-12-27）**：连未安装的也写上去，参考 Orca 代码补充；见 P3 与附录 C。
7. **一次性一次性车道是否加 `--ephemeral`/`--ignore-user-config`**：先按 Orca 对齐，还是保持现状只记录差异？
8. **共享 server 池**：确认不做（本方案建议不做）。

---

## 附录 A：证据索引（便于复核）

### TK-Money（dev dfb7208）

- Runtime 描述表：`src/shared/runtime-descriptors.ts:48-79`，派生列表 `:117-152`
- 一次性车道：`src/utility/runtime/cli-runner.ts`
  - 入口 1119–1140；`--hostToolsOnly` 限制 1150–1159；schema 落盘 1188–1202；ACP/ZCode 分支 1207–1315；`buildCliInvocation` 181–329（各 runtime args：192–328）；codex 隔离参数 99–144；探测 572–681；运行时事件守卫 749–774、1491–1515
  - 输出解析 823–1112；`extractJsonValue` 494–533；`parseNdjsonObjects` 536–550
  - 超时 1535–1546；取消 1517–1533；杀进程组 1385–1395、1449–1489、1597–1606；`realRunRecords` 1119–1140
  - codex 认证失败 1629–1631
- structured repair：`src/utility/bot/structured-repair.ts:14-27,126-174`
- 调用方：`manager-runtime.ts:840-1005`（一次性/会话与 `MANAGER_TURN_JSON_SCHEMA` 146–185）；`conversation.ts:450-535,638-680`（`CONVERSATION_JSON_SCHEMA` 216–226）；`generic-agent.ts:375-383,1023-1102`（`GENERIC_DELIVERY_JSON_SCHEMA` 110–133、多交付 141–159）；`workspace-agent.ts:934-1000`；`planner.ts:1010-1070,1518-1670`；`member-delivery-live-test.ts:130-191`；`cli-detector.ts:1498-1630`
- 会话服务：`src/utility/agent-session/service.ts`
  - open 738–922；openForRun 936–1174；sendQueues 1951–2024；runTurn 2298–2557；idle 见 `session-manager.ts:13-20,119-133`；cancelTurn 2236–2250；cancelRun 2261–2287；stopRun 2919–3082；stopSessionHandle 2761–2827；权限 4139–4256；事件 3886–3930、4057–4110；能力护照 3258–3286；verifyAdapter 3529–3699；ZCode 探针 3714–3851；指纹 3451–3493；驱动分派 3234–3256、3742–3755；MCP 挂载 3389–3430
  - 驱动：`codex-app-server-session.ts`（启动 88? / initialize/version 326–400；resume 409–436；turn/start 489–502；interrupt 585–598,642–682；事件 700–883；stop 1126–1166；MCP 407–451,470–485,891–946；能力 135–157）；`dsh-acp-client.ts`（initialize/session new|resume 946–1152；ACP profiles 156–190；outputSchema 忽略 117–118,320,1459–1462；模型 1154–1264；事件 849–900；权限 817–847；取消 1384–1557；关闭 1673–1845；mcpServers 1064–1116）；`zcode-app-server-session.ts`（启动 155–230；send/read 233–314；stop/timeout 261–278；close 316–354；能力 123–145）；`cli-resume-session.ts`（遗留）
  - 适配器验证：`session-adapter-verification.ts:57-67,128-143,167-178,284-343`；`driver-factory.ts:35-93`
- 工具：`mcp/ade-mcp-credentials.ts:21,44-189`；`mcp/bot-tools.ts:22-33,67-73`；`mcp/team-tools.ts:67-`；`mcp/ade-mcp-host.ts:67-80,222-225,287-299,562-639`
- 选择/预检：`members/runtime-resolver.ts:59-112,155-259`；`members/task-runtime.ts:15-62`；`coordinator/plan-validation.ts:313-333,443-449`；`bot/task-selection.ts:30-39`；`executor/task-executor.ts:789-885`；`review/apply-review.ts:215-216`；`bot/preflight.ts:61,72`
- 能力/握手/模型/认证/版本：`db/runtime-adapter-observations.ts`；`shared/runtime-adapter-capability.ts`；`runtime/runtime-protocol-state.ts`；`runtime/protocol-reverify.ts`；`runtime/runtime-capability-profile.ts`；`runtime/codex-auth.ts`；`runtime/codex-version.ts`；`runtime/cli-detector.ts:1067-1305`；`runtime/runtime-setup-service.ts:861-933`；`runtime/model-list.ts:9-24,94-222`；`runtime/member-delivery-live-test.ts`；`runtime/runtime-engine-identity.ts`
- 错误/重试：`agent-session/stop-result.ts:1-56,66-145`；`bot/manager-events.ts:128-261,265-330`；`bot/manager-error-explainer.ts:59-119`；`bot/dispatch-stop.ts`；`executor/task-executor.ts:1390-1495,1547-1607`
- 可观测：`db/schema.ts:432-444`（agent_session_events）、`db/agent-sessions.ts:244-281`；`db/analytics.ts:333-376`；`task-executor.ts:1109-1120`

### Orca（99f17c31）

- 文本生成 spec：`src/shared/source-control/ai/generation/commit-message-agent-spec.ts:63-99`；`commit-message-agent-specs-primary.ts:36-255`；`-secondary.ts:25-318`；`commit-message-plan.ts:115-322`；`commit-message-recipe-options.ts:6-188`；`commit-message-prompt.ts:5,119-298`；`commit-message-agent-output.ts:15-60`
- 预算/投递：`src/main/text-generation/execution/source-control-command-line-budget.ts:15-48`；`requests/source-control-text-generation-requests.ts:48-94`；`prompts/source-control-prompt-files.ts:42-212`
- 失败/重试：`src/main/text-generation/failures/*`（`codex-unavailable-model-retry.ts:16-116`、`cursor-unsupported-trust-retry.ts:5-23`、`copilot-unavailable-model-retry.ts:17-53`、`source-control-agent-failure.ts:35-230`、`agent-failure-output.ts:12-124`）；`src/shared/text-generation/text-generation-failure-copy.ts:3-117`；`src/main/text-generation/agent-generation-request.ts:142-215`；`claude-background-run-isolation.ts:1-165`
- 进程/超时：`src/main/text-generation/execution/source-control-local-process.ts:37-303`；`source-control-supervised-agent-spawn.ts:16-47`；`source-control-agent-termination.ts:8-31`；`src/main/provider-process/provider-process-supervisor.ts:3-25,287-326`；`provider-process-close.ts:47-140`；`provider-process-teardown.ts:88-211`
- 模型发现：`src/main/text-generation/models/commit-message-model-discovery.ts:61-312`；`codex-model-list-discovery.ts:8-175`；`model-discovery-host-cache.ts:32-117`；`src/main/codex/structured/catalog/codex-structured-model-catalog.ts:23-277`
- 二进制/环境：`src/main/text-generation/execution/managed-generation-binary.ts:14-48`；`commit-message-agent-environment.ts:64-171`；`src/main/managed-agent-cli/managed-agent-cli-registry.ts:34-198`
- Codex 协议：`src/main/codex/app-server/*`（`codex-app-server-request-error.ts:7-101`、`codex-startup-outcome.ts:14-80`）；`src/main/codex/structured/threads/codex-structured-thread-open.ts:112-223`；`turns/codex-structured-turn-start.ts:107-235`；`turns/codex-structured-turn-steer.ts:46-93`；`catalog/codex-structured-model-catalog.ts`；`src/main/codex/app-server/shared-servers/codex-shared-server-key.ts:57-141`、`codex-shared-server-pool.ts:40-296`；`codex-cli/codex-home-process-lock.ts:5-48`；`src/main/codex/structured/journal/*`、`items/codex-structured-item-translation.ts:99-273`；`codex-turn-failures.ts:84-236`
- Bot 工具/MCP 注入：`src/main/bots/bot-tools-codex.ts:28-156`；`bot-tools-acp.ts:13-47`；`src/main/mcp-servers/session-mcp-tools.ts:97-177`
- ACP：`src/main/acp/acp-dialects/acp-dialect.ts:234-445`；`acp-launch-registry.ts:200-223`；`protocol/acp-session-setup.ts:90-228`；`session/start/acp-structured-handshake.ts:153-260`；`turns/acp-structured-turns.ts:30-339`；`turns/acp-structured-stop.ts:35-177`；`requests/acp-structured-prompts.ts:50-130`；`acp-structured-permission-handler.ts:14-161`；`transport/acp-json-rpc-peer.ts:43-110`；`timeline/acp-session-update.ts:130-305`；`acp-dialects/*`（antigravity/cursor/copilot/opencode/grok 等）
- 账号/额度/版本：`src/main/codex-accounts/login/codex-login-session.ts:34-300`；`src/main/rate-limits/providers/codex/codex-rpc-rate-limit-probe.ts:26-287`；`codex-fetcher.ts:45-142`；`src/main/codex-cli/codex-probe-termination.ts:6-107`；`src/shared/agent-launch/startup/codex-cli-installation.ts:3-22`；`codex-cli-freshness-probes.ts`、`codex-launched-cli-freshness.ts:48-283`

---

## 附录 B：TK 一次性车道逐引擎 argv 快照（基线 dfb7208）

来源 `src/utility/runtime/cli-runner.ts:181-329`（`buildCliInvocation`）；仅列关键项。

| runtime | prompt | 关键 args | schema |
|---|---|---|---|
| `cli_agy` | stdin NDJSON（`{"event":"user","message":{...}}`） | `--input-format stream-json --output-format stream-json --mode plan --sandbox --print-timeout <sec>s --add-dir … --model …` | `--json-schema <file>`；读 `result.structured_output` |
| `cli_codex` | stdin（args 末尾 `-`） | `exec --skip-git-repo-check --sandbox read-only -C <workDir> --json [-i <image>] --model … -c model_reasoning_effort=…`（`hostToolsOnly`: `--ignore-user-config --ignore-rules --ephemeral --disable <25 features> -c web_search=disabled -c approval_policy=never -c mcp_servers={}`） | `--output-schema <file>` + `-o <output.json>`；读 `structured_output`/`item.text`/`result`/`extractJsonValue` |
| `cli_claude` | stdin | `-p --no-session-persistence --permission-mode plan --tools Read\|'' --add-dir … --model … --effort …` | `--json-schema <compact JSON>`；`--output-format json` 读 `structured_output`/`result` |
| `cli_gemini` | stdin | `-o json --approval-mode default -m <model>` | 无 | 
| `cli_mcode` | stdin（`--input -`） | `exec --input - --output-format json --cwd <workDir> --permission smart --file <image> --model … --effort …` | `--output-schema <file>` + `-o` |
| `cli_zcode`（CLI） | argv `-p <prompt>` | `-p <text> --json --mode plan --no-color --cwd <workDir> --attach <image>` | 无（读 stdout JSON / `result`） |
| `cli_dsh`/`cli_kimi` | ACP `session/prompt`（text） | `--profile acp`（dsh）/ `acp`（其余） | 无（schema 拼进 prompt） |
| `cli_zcode`（默认 app-server） | `session/send` content | `zcode app-server` | 无（schema 拼进 prompt） |

**Orca 文本生成逐引擎 spec 快照**（见 `docs/orca-agent-session-architecture.md` 与本方案 §2.2；详细表在 4 路盘点的原始记录里可复核：claude/codex/opencode/opencode2/pi/amp/cursor/kimi/muse/dsh/copilot/antigravity/jcode/omp 的 binary、promptDelivery、args、模型发现）。

---

## 附录 C：逐引擎模型目录与发现来源（含未安装引擎，参考 Orca 代码）

> 口径：本机已装 = codex / agy / zcode / dsh；本机未装 = claude / gemini / mcode / kimi。**未安装引擎本轮按 Orca 代码写实现 + 夹具单测，真机待安装后验证，不写「实测/已验证」**。Orca 来源以 `~/tools/refs/orca@99f17c31` 为准。

### C.1 总表

| runtime | 本机 | TK 现状（dfb7208） | P3 发现方式 | 静态 fallback（`AGENT_MODEL_CATALOG`） | effort / 强度 | 主要参考（Orca） |
|---|---|---|---|---|---|---|
| `cli_codex` | 已装 | 静态 5 项 | app-server `initialize` → `model/list` 分页（`limit:100, includeHidden:false, cursor`，≤20 页） | 现有 5 项（与 Orca 一致） | 逐模型 `supportedReasoningEfforts` + `defaultReasoningEffort` + `serviceTiers` | `codex-structured-model-catalog.ts:57-127`、`codex-model-list-discovery.ts:49-120`、`codex-read-only-app-server-args.ts` |
| `cli_claude` | **未装** | 静态 4 项 | CLI `-p --input-format stream-json --output-format stream-json --verbose` + stdin `control_request{list_models}` → `control_response` | 现有 4 项（fable/opus/sonnet/haiku，与 Orca 一致） | 逐模型 `supportedEffortLevels`（low/medium/high/xhigh/max；haiku 无）+ `supportsFastMode`/`supportsAutoMode` | `claude-model-list-probe.ts:6-29,152-208`、`agent-session-option-catalog-claude-codex.ts:110-165`、`claude-background-run-isolation.ts:55-64` |
| `cli_gemini` | **未装** | 静态 5 项 | 不做动态探测（Orca 仅静态；ACP `unavailable`） | 现有 5 项（与 Orca 一致） | 无 | `agent-session-option-catalog-gemini-cursor.ts:9-32`、`gemini-acp-launch-spec.ts:57-61` |
| `cli_kimi` | **未装** | 无种子 | ACP 会话宣告（`configOptions` 的 model 选项 或 `models.availableModels`） | 新增 3 项：`default`（Config default，不下发 `--model`）、`kimi-code/kimi-for-coding`（Kimi K2.6）、`kimi-code/k3`（Kimi K3） | 无（Orca `effortFlag: []`） | `kimi-acp-launch-spec.ts:43`、`commit-message-agent-specs-secondary.ts:86-113` |
| `cli_mcode` | **未装** | 无种子 | ACP 会话宣告（Orca 无模型参考；仅 TUI 元数据） | 无（手填） | 无（以 ACP 宣告为准） | `tui-agent-config.ts:134-137`、`minimax-code-non-interactive-command.ts`（仅 CLI 语法） |
| `cli_agy` | 已装 | 无种子 | ACP 会话宣告 + `agy models` CLI（任一先成功） | `default`（Config default，不下发 `--model`） | 取 ACP 宣告 / `--effort` | `antigravity-acp-launch-spec.ts:158`、`agy-session-model-discovery.ts`、`commit-message-model-parsers.ts:204-226`、`commit-message-agent-specs-secondary.ts:264-283` |
| `cli_dsh` | 已装 | ACP 真探测 + 静态 4 项 | ACP 会话宣告（现有）；参考 Orca 私有目录 `--patch` 隔离 | 现有 4 项（API Key / 账号路由） | `default/none/off/minimal/low/medium/high/xhigh/max`（以宣告为准） | `dsh-acp-launch-spec.ts:66-80,122-128`、`agent-session-option-catalog-dsh.ts:3-27`、`acp-session-setup.ts:26-41` |
| `cli_zcode` | 已装 | 无种子（手填/Provider Config 默认） | 不做（Orca 无模型目录参考） | 无 | 无 | `tui-agent-config.ts:332`（仅 TUI 识别）；TK `zcode-provider-runtime.ts` |
| `cli_mmx` | 内置 | 无 | 不适用 | 无 | 无 | — |
| `local_builtin` | 内置 | 无 | 不适用 | 无 | 无 | — |

### C.2 未安装引擎的实现要点（供 P3 任务书直接引用）

**Claude（`cli_claude`）**
- 探测参数：`claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --settings {"disableAllHooks":true}`（Orca `buildClaudeModelListArgs` + `claudeBackgroundArgs`；严格 MCP/hook 隔离）。
- stdin：一行 JSON：`{"type":"control_request","request_id":"orca-model-discovery","request":{"subtype":"list_models"}}\n`。
- 输出：逐行找 `type:"control_response"` 且 `response.subtype:"success"` 的行，读 `response.response.models` 数组：
  - 字段：`value`（别名/模型 id）、`displayName`、`description`、`supportsEffort`、`supportedEffortLevels`、`supportsFastMode`、`supportsAutoMode`、`disabled`、`resolvedModel`；
  - 规则：丢弃 `disabled:true` 与非对象；`value:"default"` 行只用来确定默认（`resolvedModel`）或跳过不重复列出；`resolvedModel` 优先作为 id（版本化模型键），别名去重（`claudeAliasLabel` 的最小实现即可）；旧 CLI 可能返回 error 但 exit 0 → 视为空、回退静态种子（不要抛错）。
- 静态种子：`fable`/`opus`/`sonnet`(默认)/`haiku`；effort 上限与 TK 现有 `effortCeiling` 一致；`opus` 支持 fastMode（可后续在 UI 加）。

**Gemini（`cli_gemini`）**
- 静态 5 项（`gemini-3.1-pro-preview`、`gemini-3.8-flash`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-3.5-flash-lite`）；不做探测、不做 effort。

**Kimi（`cli_kimi`）**
- 静态 3 项如上（`default` = Config default，TK 里等价于空模型，**不要作为 `--model default` 下发**）；探测走 ACP `session/new` 宣告（`configOptions` 的 model 选项，或 ACP 标准 `models.availableModels`/`currentModelId`）；TK 的 `DshAcpSession` 需把 `availableModels` 解析从 dsh 分支扩到通用分支，并把 `probeDshModelList` 泛化为按 runtime 传 `runtimeId` 的 `probeAcpModelList` 注册到 `listRuntimeModels`。
- 注意：Kimi 的模型值必须 `provider/model`（裸名报 LLM not set）；模型选项缺省时不要下发（Orca 文本 spec 的 `model && model !== 'default'` 规则）；Orca 启动时设 `KIMI_CODE_NO_AUTO_UPDATE=1`（`kimi-acp-launch-spec.ts:29`，归 P1）。

**MiniMax Code（`cli_mcode`）**
- Orca 没有模型目录/发现（只在 TUI 侧识别 `mcode`/`minimax-code` 与 0.8.3 非交互子命令语法）；P3 按 ACP 通用会话宣告实现（`mcode acp`，TK ACP profile 已有），静态种子留空；不要凭空写模型 id。
- 现有一次性车道走 CLI `mcode exec --input - --output-format json --output-schema …`（附录 B），与模型目录无关。

### C.3 Orca 的 ACP 模型发现三种形态（实现参考）

- `kind: 'initialize'`：从 `initialize` 响应读取（grok/cursor 等）。
- `kind: 'session'`：起一个（可私有目录的）`session/new` 读模型宣告（dsh/kimi/agy 等；Orca dsh 用 `--patch` 把会话持久化改到私有目录、agy 用一次性 discovery home；`inPrivateFolder` / `listsOnDemand` 控制懒探测；`acp-session-setup.ts:26-41` 把 `SessionModelStateSchema` 并进 new/load/resume 响应，`acp-structured-handshake.ts:248` 消费 `models`）。
- `kind: 'unavailable'`：引擎不提供安全的模型发现（gemini/codebuddy/droid/cline 等），用静态目录。
- 非 ACP 另有：`command`（`agy models`、`opencode models`、`cursor-agent models`、`--list-models`、`models --json`、`model list`）、Codex `listing: 'codex-app-server'`（`model/list` 分页）、纯 static（kimi/muse/dsh/copilot/amp）。

### C.4 未安装引擎的验证说明

本机未安装 claude/gemini/mcode/kimi：P3 交付只包含「按 Orca 代码对齐的实现 + 夹具单测 + 静态种子核对」；不标实测、不写「已验证」。安装后可跑的冒烟：`claude … list_models` 探测、kimi/mcode ACP 会话宣告、`gemini` 静态目录展示。

---

## 附：与既有文档的关系

- `docs/orca-agent-session-architecture.md`：Orca 会话架构调研（12-12，Orca `52d6215c`）——讲 ACP 传输/握手/回合/事件/journal/权限/模型/UI/TUI；本方案只补「交互契约」维度并给出整改分包。
- `docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`：管家与成员的能力缺口、MCP 补全与迭代方案（业务面）。
- 本方案不动业务面；如需把 P0 直接做成规格/任务书，可在 `docs/` 下新建规格并提交到功能分支。
