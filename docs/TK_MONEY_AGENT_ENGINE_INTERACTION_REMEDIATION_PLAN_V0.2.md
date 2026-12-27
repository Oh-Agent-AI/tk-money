# Agent 引擎交互整改方案（TK-Money × Orca 代码对照）V0.2

> **基线**
> - TK-Money：`dev 9a6cf25`（2026-12-27；含 `f2e584d` 方案 V0.1；`SCHEMA_VERSION` 61）
> - Orca：`stablyai/orca@99f17c31`（本地只读快照 `~/tools/refs/orca`，2026-12-18）
> - 既有调研：`docs/orca-agent-session-architecture.md`（基于 Orca `52d6215c`，讲 ACP/会话架构）；本方案聚焦「宿主 ↔ 引擎」的**交互契约**。
>
> **修订（V0.1 → V0.2，2026-12-27）**：按 `9a6cf25` 真机证据与设计评审调整：
> 1. **P0 结构化输出改为双路径**：严格兼容的契约继续走原生 JSON Schema；含开放对象/可选字段等不兼容结构的契约走 Prompt + Zod。`9a6cf25` 已落地主体，V0.2 补完整兼容性矩阵与验收断言。
> 2. **错误分类与自主恢复提前**（原 P2 → 第一阶段），按错误类型直接驱动恢复策略。
> 3. **G14 预检与执行 Runtime 不同源升为 P0**：以执行端解析规则统一预检、任务选择、派工与恢复。
> 4. **重排开发顺序**（见 §7）：Codex 输出兼容 → 错误分类与恢复 → 统一 Runtime 解析 → 真实管家替补验收 → 统一引擎调用规范 → 模型目录 → 会话协议与工具能力 → 进程治理；P6 暂缓。
> 5. **新增第一阶段发布门槛：真实管家自主替补业务验收**（§9）。
> 6. 八项决策全部记录为已定（§12），并保留全部引擎模型目录范围（附录 C，区分静态目录与真实验证）。
>
> **证据口径**：【读代码·TK】= TK 源码确认；【读代码·Orca】= Orca 源码确认；【实测·审查报告】= 2026-12-27 用户转述的另一会话真机结果，本方案未独立复跑；【实测·本方案】= 本方案作者亲自跑过；【推断】= 未验证。除注明外，行号以 `dfb7208` 为基线；`9a6cf25` 改动处按符号名与改动后行号核对。
>
> **状态**：第一、第二阶段已实施；集成复审发现的恢复调度、进程树停止确认、Codex 结构化输出与临时会话生命周期问题已修复。实际验证命令、结果与未实测边界见任务书验收记录。

---

## 0. 一页结论

1. **Codex 拒 Schema 的教训已转化为双路径设计**：`9a6cf25` 新增 `codex-output.ts` 的 `requiresPromptSchema` / `codexContractPrompt`，对严格兼容契约保留 `--output-schema` / `turn/start.outputSchema`，对开放对象或可选字段走 Prompt 契约，宿主仍做 zod 校验与权限验证。这保留了原生结构化输出的价值，同时解决 Manager 契约无法执行的问题——**这是 V0.2 正式采纳的方向**，不再主张「Codex 永久停发 schema」。
2. **当前最紧迫的短板是错误分类与自主恢复**：真机上 Codex 管家已能查成员、查引擎能力、做诊断，但「引擎不可用 → 找替代 → 创建替代成员 → 实际 @ 并派工 → 验收关闭」整条链路尚未跑通（当前被 Codex 账号额度耗尽打断）。需要把引擎错误变成**结构化种类（kind）**，并由分类直接驱动恢复策略，而不是仅靠文案解释。
3. **G14（预检/执行 Runtime 不同源）必须提前**：`plan-validation.ts:313`、`planner.ts:1549/1581`、`preflight.ts:61/72`、`apply-review.ts:215` 仍读角色绑定；`task-selection.ts:32`、`task-executor.ts:790` 用 `resolveTaskRuntime`（成员偏好/任务显式优先）。已有可用引擎的 Agent 可能在计划阶段被失效的角色默认引擎拦截，直接影响管家自主组队/替补。**统一为执行端解析规则**，并在执行前重新验证授权。
4. **实施顺序重排**（评审建议）：第一阶段 = Codex 输出兼容补全 + 错误分类与恢复 + 统一 Runtime 解析 + 真实管家自主替补业务验收；第二阶段 = RuntimeInteractionSpec（公共调用规范）→ 模型目录与推理强度 → 会话协议与工具能力验证 → 进程治理与可观测；多引擎扩展（P6）暂缓。**不整搬 Orca**（约 58.9 万行 TS），只取其行为契约与分层。
5. **第一阶段发布门槛**是 §9 的九项真实业务验收：`@文案写手 请给我个文案`、人为让原文案写手引擎失效，管家必须完成发现、诊断、查可用成员/引擎、授权内创建替代 Agent、在项目群实际 @、新成员交付、管家验收、关闭原请求，并验证重复事件不重复建成员/派工。

---

## 1. 范围与边界

**覆盖**：宿主与外部 Agent 引擎（CLI/app-server/ACP/会话）的交互层——启动与参数、prompt 投递、输出契约、会话协议、宿主工具注入、模型/强度、认证/版本/额度诊断、失败分类与恢复、进程治理、可观测性。

**不覆盖**：Manager/成员的业务语义（规划、派工、审批、简报）、执行契约与能力护照的授权规则、费用闸与预算、计划/任务模型（除非涉及引擎交互指纹）。相关文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`、`docs/orca-agent-session-architecture.md`、`docs/TK_MONEY_AGENT_ENGINE_INTERACTION_REMEDIATION_PLAN_V0.1.md`。

---

## 2. 现状快照

### 2.1 TK-Money（`dev 9a6cf25`）

**引擎清单（`src/shared/runtime-descriptors.ts:48-79`）**

| runtime | sessionAttachment | driverKind | toolChannel | 一次性 schema 策略（9a6cf25 后） |
|---|---|---|---|---|
| `cli_agy` | persistent | acp | session | `--json-schema <file>`（现行策略保持，待实测） |
| `cli_codex` | persistent | codex_app_server | thread_config | **双路径**：严格兼容 → `--output-schema <file>`；否则 Prompt 契约 |
| `cli_claude` | none | structured_cli | none | `--json-schema <compact>`（现行策略保持，待实测） |
| `cli_gemini` | none | structured_cli | none | 无（`-o json`） |
| `cli_dsh` | persistent | acp | session | 无（ACP，schema 拼进 prompt） |
| `cli_mcode` | persistent | acp | session | `--output-schema <file>`（现行策略保持，待实测） |
| `cli_zcode` | resumable_cli（与生产驱动不一致） | resume_cli（生产用 app-server） | none | 无（schema 拼进 prompt） |
| `cli_kimi` | persistent | acp | session | 无（ACP） |
| `cli_mmx` | none | builtin | none | — |
| `local_builtin` | none | builtin | none | — |

**已落地（`9a6cf25`，5 文件 +135/−17）**

- `src/utility/runtime/codex-output.ts:2-18`：
  - `requiresPromptSchema(schema)`：对象缺 `additionalProperties:false`、缺 `properties`、`required` 未覆盖全部属性、递归 `items`/`anyOf` 不兼容、或出现 `oneOf`/`allOf`/`$ref` → 返回 `true`（走 Prompt）。
  - `codexContractPrompt(text, schema)`：追加 `[OUTPUT CONTRACT]` + 「只输出符合下列 JSON Schema 的 JSON 对象，不要 Markdown 或额外说明。」+ 紧凑 schema。
- `src/utility/runtime/cli-runner.ts`：
  - `codexPromptSchema` 判定（1347-1349）；`buildCliInvocation` 在 Prompt 路径不传 `--output-schema`（239）；保留 `--sandbox read-only`、`-o`、`--json`。
  - 工具隔离旧开关兼容（137-158、585-620、1197-1207）：Codex 0.180 移除 `incremental_tools_legacy_gcp`；隔离探测若报 `Unknown feature flag: incremental_tools_legacy_gcp`，**仅在重做隔离探测且仍确认零可见工具后**才采用去掉该开关的参数（`codexOmitRemovedFlag`），否则照旧拒绝。
  - Codex 额度错误（1664-1670）：`turn.failed` 的 `error.message` 匹配 `You've hit your usage limit` → 抛中文提示「Codex 账号额度已用完…」。
- `src/utility/agent-session/codex-app-server-session.ts:490-503`：会话车道同样双路径——严格兼容才在 `turn/start` 传 `outputSchema`，否则把 `codexContractPrompt` 拼进 `input[0].text`。
- 测试：`src/utility/__tests__/cli-runtime.test.ts`（+52）与 `codex-app-server-session.test.ts`（双路径断言）。

**尚未做/仍存问题（读代码·TK）**

- 预检/规划/复审/恢复的 Runtime 解析仍多处读角色绑定（G14，§4）。
- 错误分类仍分散：`manager-error-explainer.ts` 只按文本归类给 CEO 看；`manager-events.ts:126-261` 只分 `manual`/`retryable`；`dispatch-stop.ts` 只识别 `RUNTIME_UNAVAILABLE_ERROR_PREFIX`；`9a6cf25` 的额度提示只覆盖一次性 Codex 路径，未成为结构化 `EngineFailure`，也未驱动恢复；会话车道的额度错误未与之一致处理。
- 结构化输出兼容性检测仅覆盖部分结构（对象/数组/`anyOf`，拒绝 `oneOf`/`allOf`/`$ref`），没有完整兼容性矩阵与业务 schema 快照断言。
- 工具隔离探测/会话驱动/模型目录/进程治理等既有缺口仍在 §4。

**用户转述的真机与测试状态（2026-12-27，审查报告；未由本方案独立复跑）**

- Node/Web 类型检查 ✅、项目构建 ✅、定向回归 143 条 ✅。
- Codex 0.172.0 / 0.180.0 工具隔离探测 ✅；真实 Codex 管家群聊回复 ✅；真实 Codex 成员交付 ✅。
- 管家自主创建替代 Agent 并完成派工：⚠️ 账号额度耗尽，未完成。
- **尚未执行全量回归。**

### 2.2 Orca（参照）

Orca 的三类交互（只读）：ACP 22 个 `AcpLaunchSpec` + 23 个 dialect；Codex app-server 协议层（`thread/start·resume·fork`、`turn/start·steer·interrupt`、`model/list`、账号/额度探针等）；一次性文本生成 `CommitMessageAgentSpec`（13+1 个 agent）。**全仓不给 Codex/ACP 发 `outputSchema` / `response_format`**；结构化数据靠 MCP 工具调用与协议事件；错误按精确文本/退出码做单次策略重试；模型发现分 `initialize` / `session` / `command` / `codex-app-server` / `static`；进程治理有 supervisor/进程组回收/home 锁。详见 V0.1 §2.2、§3 与附录 A，本版不重复展开。

---

## 3. 逐维度对照（V0.2 更新）

（等级：🔴 阻塞/高风险；🟠 明显差距；🟡 小差距；✅ 相当）

| # | 维度 | TK 现状（9a6cf25） | Orca 做法 | 差距 | 优先级 |
|---|---|---|---|---|---|
| 1 | 引擎清单/拓扑 | 10 runtime，6 会话；zcode descriptor 与实际驱动不一致 | 每个引擎一个 spec 注册表 | 🟠 缺声明式契约 | 第二阶段（P1） |
| 2 | 结构化输出契约 | **Codex 双路径已落地**（严格兼容原生 schema；开放对象 prompt）；agy/claude/mcode 仍发 schema；ACP/ZCode 忽略并拼 prompt；兼容性检测只覆盖部分结构 | 不发 schema，purpose-built 结构化靠工具/事件 | 🟡 Codex 主因已解；需兼容矩阵 + agy/claude/mcode 实测 | 第一阶段 P0-a |
| 3 | 启动参数/prompt 投递 | `cli-runner` switch 手写；codex 一次性仍有 `--output-schema` 条件分支；zcode argv 预算缺失；codex 工具隔离已兼容旧开关 | spec + argv 预算 + 策略清理 | 🟠 无声明式、无预算 | 第二阶段 P1 |
| 4 | 会话协议 | Codex 最小子集；ACP 忽略 outputSchema、hostMcpStatus 未真验；ZCode 无 cancel.turn、超时不发 session/stop、resume 失败不回退；`CliResumeSession` 死代码 | 全协议 + capability 协商 | 🟠 能力/行为不一致 | 第二阶段 P4 |
| 5 | 回合适件/流式 | 会话事件落 `agent_session_events`；Codex 未读 `structured_output`；ACP 只映射 6 类更新 | journal 统一事件模型 | 🟡 业务够用 | P4 |
| 6 | 宿主工具注入 | loopback HTTP MCP；`TEAM_MCP_TOOL_DEFINITIONS` 不在指纹；ACP 未真验工具面 | 统一 relay MCP + 能力协商 | 🟠 指纹缺 Team、能力核验弱 | 第二阶段 P4（优先工具能力核验） |
| 7 | 模型目录/强度 | 仅 DSH 真探测；其余静态/空 | 多引擎动态发现 + 静态 fallback | 🟠 模型错配直接失败 | 第二阶段 P3（全部引擎，区分静态/实测） |
| 8 | 认证/额度/版本 | Codex 额度已有一次性路径中文提示；`manager-error-explainer` 只做展示；无统一错误分类；版本仅 Codex ≥0.175 + 启动重握手 | 账号/额度探针、错误码表、版本检查 | 🔴 错误未分类驱动恢复 | **第一阶段 P2** |
| 9 | 错误分类/重试/恢复 | Manager 事件 `manual/retryable`（3 次 1/5/15 退避）；`RUNTIME_UNAVAILABLE` 项目级停派；无 `EngineFailure`，无恢复策略表，无幂等替补验证 | 精确单次策略重试 + 失败分类 | 🔴 恢复链路未闭环 | **第一阶段 P2** |
| 10 | 进程治理 | 一次性：detached 进程组 + 2.5s fallback；会话无 supervisor/owner-death；无 Codex home 锁；多会话可能共用 `~/.codex` | supervisor、home 锁、共享池（生产 ACP 未启） | 🟠 并发风险 | 第二阶段 P5（避免过度串行化） |
| 11 | 预检与准入 | **两套解析**：预检/规划/复审用角色绑定；执行/挑任务用 `resolveTaskRuntime`（成员偏好/任务显式优先）；能力护照只现场握手 verified；预检不探测 | 模型/账号/能力启动前统一判定 | 🔴 有可用引擎的成员可能在计划阶段被挡 | **第一阶段 G14（升 P0）** |
| 12 | 模型发现/版本 | `model-list.ts` 只 DSH；`runtime-engine-identity`/`protocol-reverify` 已有 | 模型目录 + 版本新鲜度 | 🟡 已有方向 | 第二阶段 P3 |
| 13 | 可观测 | `agent_session_events`/`audit_logs`/`run.log`/`session.log`；无统一失败码/恢复轨迹 | 错误码文案 + journal | 🟡 缺 `engine_failure` 事件 | 第二阶段 P5 |

---

## 4. 差距清单（V0.2）

**A. 结构化输出（第一阶段 P0-a）**
- **G1 🟡 → 部分修复（9a6cf25）**：Codex 双路径已落地；剩余 = 完整兼容性测试矩阵与业务契约快照断言（§6 P0-a）。
- **G2 🟠**：会话车道 Codex 已双路径；ACP/ZCode 忽略 schema 靠 prompt（可接受）；Planner 在 ACP/ZCode 上未把 schema 嵌进 prompt（需确认/补齐）；`structured_repair` 仍只兜底 ZodError/`StructuredCliJsonError`。
- **G3 🟠**：`requiresPromptSchema` 覆盖有限（未系统覆盖 `type` 数组/可空、`enum`/`const`、格式关键字、嵌套 `oneOf/allOf/$ref`、`additionalProperties` 缺省语义等）；缺兼容性矩阵。
- **G21 🔴（新增）**：`9a6cf25` 只处理 Codex **一次性**额度错误文本；会话车道额度、其他引擎额度/限流/认证/模型不存在等尚无统一结构化分类。

**B. 错误分类与自主恢复（第一阶段 P2，提前）**
- **G9 🔴**：无 `EngineFailure {runtime, kind, code?, retryable, message, raw}`；各驱动/执行器抛普通 `Error`/`TimeoutError`/`AbortError`；Manager 只靠文案/关键词。
- **G10 🟠**：无错误→恢复策略表；无有界退避/单次策略重试执行点；`manager-events` 的 3 次退避只作用于管家回合事件而非引擎调用。
- **G11 🟠**：额度/限流/未登录/模型不可用/未安装/权限不足/结果未知没有统一种类与恢复动作；真机上管家能自主诊断，但缺乏宿主结构化的失败事实与可验证恢复闭环。
- **G22 🔴（新增）**：恢复动作的幂等与去重未端到端验证（重复事件不重复建成员/重复派工）；替代成员的授权边界（模型指定、工具权限、资金授权、四类受保护操作）需在恢复路径上明确。

**C. Runtime 解析同源（第一阶段 G14，升 P0）**
- **G14 🔴**：预检/规划/复审/恢复读角色绑定（`plan-validation.ts:313`、`planner.ts:1549,1581`、`preflight.ts:61,72`、`apply-review.ts:215`），执行读 `resolveTaskRuntime`（`task-selection.ts:32`、`task-executor.ts:790`、`workflow.ts:400,559`）；详见 §6 G14。
- **G15 🟡**：`TEAM_MCP_TOOL_DEFINITIONS` 不在指纹；**G13 🟠**：ACP `hostMcpStatus` 只以 `session/new` 成功为 ready，无真正工具列表核对；**G17 🟡**：一次性 DSH/Kimi 未传 `mcpServers`、无等价核对。

**D. 启动契约（第二阶段 P1）**
- **G4–G8**：无 per-runtime spec；一次性 codex 缺 `--ephemeral`/隔离（需先验证）；agy 沙箱参数差异；zcode argv 无预算；descriptor 与生产驱动不一致、`CliResumeSession` 死代码。

**E. 模型（第二阶段 P3）**
- **G12 🟠**：模型目录仅 DSH 真探测；P3 覆盖全部 10 runtime（含未安装引擎），区分静态目录与真实验证（附录 C）。

**F. 会话协议/进程/可观测（第二阶段 P4/P5）**
- **G16 🟠**：ZCode 无 `cancel.turn`、超时不发 `session/stop`、resume 失败不回退新建；ACP `sessionPersistence`、Codex `structured_output` 未落地；**G18 🟠**：会话进程无 supervisor/owner-death；无 Codex home 锁（只在共享 `CODEX_HOME` 并发短命 spawn 有必要，避免过度串行化）；**G19 🟡**：缺 `engine_failure` 事件/恢复轨迹。

---

## 5. 目标架构与设计原则（V0.2）

1. **结构化输出双路径（Codex）**：`requiresPromptSchema(schema)` 单点判定；严格兼容 → 原生 `--output-schema` / `turn/start.outputSchema`；否则 → `codexContractPrompt`（Prompt + 紧凑 schema）。宿主 zod 校验与权限验证不变。判定器覆盖完整关键字矩阵，遇到不认识的约束**fail-safe 走 Prompt**（绝不静默放弃契约校验）。
2. **错误分类驱动恢复**：`EngineFailure` 是跨层事实（runtime / kind / code / retryable / message / raw / source），从驱动与执行器一路传到 Manager 事件/回执/读工具；恢复策略是纯函数映射，真正执行恢复动作仍走既有 Manager 动作与宿主校验。
3. **Runtime 解析唯一来源**：执行端 5 级规则（run snapshot > task explicit > member preference > project role binding > global default）抽成共享解析函数，预检、规划、复审、任务选择、派工、恢复全部调用它；在执行前重新核对授权与能力，**不静默降级/换引擎**。
4. **恢复必须在授权边界内**：模型/引擎指定（任务契约钉的 runtime 与 model 不因恢复被悄悄换掉）、工具权限、资金授权、四类受保护操作（发布/扣费/改预算/改目标）不自动授权；浏览器来源批准不变。
5. **恢复必须幂等**：同一失败事件重复投递不重复建成员、不重复派工；依赖既有 `actionId`/回执账本、`team_member_invite` 去重与 `delegate_member_work` 源消息护栏。
6. **声明式调用规范（第二阶段 P1）**：在 P0/P2/G14 之后把 per-runtime 的 args / promptDelivery / schemaPolicy / session capabilities / model / error matchers 抽到 `RuntimeInteractionSpec`，不先做全面重构。
7. **进程治理克制**：supervisor/owner-death 优先必要路径；Codex home 锁只保护共享 `CODEX_HOME` 的并发短命 spawn；**不做全引擎串行化**，不建共享 server 池。
8. **能验证才写验证**：真机结果按 `AGENTS.md` 记录实际步骤与可见结果；未安装引擎仅代码+夹具单测，标「未实测」。

**第一阶段恢复策略表（P2 落地依据）**

| 错误种类 | 建议处理 | 边界/说明 |
|---|---|---|
| `schema_incompatible` | 切换兼容输出方式（双路径已覆盖）；仍失败做一次结构化修复；再失败诊断 | 宿主 zod 校验始终保留 |
| `rate_limited`（临时限流） | 有界退避重试（复用 1/5/15 分钟退避，封顶 3 次） | 不无限重试；`retryAfterMs` 有值则遵守 |
| `engine_not_installed` / `engine_unavailable` | 查找其他可用引擎/成员；由管家在授权内改派/邀请/走绑定决策 | 不静默改当前契约钉的引擎；改绑定需 CEO 决策卡（`role_binding` proposal） |
| `agent_execution_failed` | 诊断（错误种类、简报、交付事实）→ 重新派工或创建替代成员 | 不重复执行不明结果的动作 |
| `quota_exhausted` | 在授权范围内寻找替代引擎；保留原请求（未完成/待恢复） | 无替代时明确提示 CEO；不谎报完成；当前 Codex 真机受此阻塞 |
| `auth_required` | 引导重新认证（`codex login`/设置密钥/登录），暂停该引擎重试 | 认证授权只能用户亲手完成 |
| `permission_denied` | 请求必要授权（审批卡/决策卡）；不得绕过 | 四类受保护操作永不自动授权 |
| `model_unavailable` | 按目录校验模型/回退默认模型（单次策略重试） | 不静默换成契约外模型 |
| `result_unknown` | 先核对回执/外部动作对账，避免重复执行 | 复用既有幂等记录与对账 |
| `timeout` / `cancelled` | 超时按可重试（有界）/取消走停止链 | 停止未确认保持 `unknown` |
| `unknown` | 展示技术细节并交给 Manager 诊断 | 不伪装成可重试 |

---

## 6. 实施计划（V0.2 分包）

### 第一阶段（发布门槛；按顺序）

#### P0-a：Codex 结构化输出兼容补全（前置：`9a6cf25` 已落地主体）

**状态**：双路径、旧工具开关兼容、一次性额度提示已落地（见 §2.1），本包只补完与验收断言。

**改动**
- 兼容性矩阵（新测试文件，如 `src/utility/__tests__/codex-schema-compatibility.test.ts`）：
  - 业务契约清单逐一快照 `requiresPromptSchema` 结果：`MANAGER_TURN_JSON_SCHEMA`、`CONVERSATION_JSON_SCHEMA`、`GENERIC_DELIVERY_JSON_SCHEMA`、`GENERIC_MULTI_DELIVERY_JSON_SCHEMA`、`COORDINATOR_PLAN_JSON_SCHEMA`、`WORK_BRIEF_INPUT_JSON_SCHEMA`、`CONNECTIVITY_INFERENCE_JSON_SCHEMA`、`STORYBOARD_ENRICHMENT_JSON_SCHEMA`、`CREATIVE_SCRIPT_POLISH_JSON_SCHEMA`、`COMPLIANCE_AUDIT_JSON_SCHEMA`、`workspace-agent` 的 `actionJsonSchema(maxActions)`、`member-delivery-live-test` 的 `GENERIC_DELIVERY_JSON_SCHEMA`。断言写明「哪条走原生、哪条走 Prompt」是**有意选择**，不是函数碰巧的结果。
  - 关键字表驱动：对象缺 `additionalProperties:false` / 缺 `properties` / `required` 不全 / 嵌套可选 / `items` / `anyOf` / `oneOf` / `allOf` / `$ref` / `type` 数组（如 `['string','null']`）/ `enum` / `const` / 空对象 / 非对象根 → 明确 native vs prompt，遇到未知关键字 fail-safe prompt。
  - 每条 Prompt 路径断言：`buildCliInvocation` 不含 `--output-schema`，含 `--sandbox read-only`、`-o`、`--json`；prompt 含 `[OUTPUT CONTRACT]` 与精确 schema JSON；`turn/start` 无 `outputSchema` 且 `input[0].text` 含契约文本；原生路径仍传 schema（一次性 + 会话）。
  - 会话车道额度错误与一次性对齐（`turn/completed`/`turn.failed` 的额度文本 → 与 `9a6cf25` 一致的中文提示或分类器预埋）。
- 回归/构建：`pnpm run typecheck`、`pnpm run build`、定向 `cli-runtime.test.ts`、`codex-app-server-session.test.ts`；合并进 dev 前按 §8 跑全量（当前尚未跑）。

#### P2：错误分类与自主恢复（提前到第一阶段）

**问题**：G9/G10/G11/G21/G22；恢复链路未闭环。

**改动**
- 新增 `src/shared/engine-failure.ts`（名称可按仓库风格定）：
  - `EngineFailureKind`：`schema_incompatible | rate_limited | engine_not_installed | engine_unavailable | quota_exhausted | auth_required | permission_denied | model_unavailable | agent_execution_failed | result_unknown | timeout | cancelled | unknown`；
  - `EngineFailure { runtime, kind, code?, retryable, retryAfterMs?, message, raw?, source }`；
  - `classifyEngineFailure({runtime, message, facts, code})` 纯函数 + per-runtime matcher 表。
- 分类器吸收：`manager-error-explainer.ts` 关键词（AUTH/QUOTA/TIMEOUT/RUNTIME/FORMAT）、`manager-failure-facts.ts` 的结构化状态/错误名/错误码、`codex-auth.ts`、`codex` 额度文案（`9a6cf25`）、ZCode Provider Registry 模型不存在、DSH 缺 Key/路由、`RUNTIME_UNAVAILABLE` 前缀、`StructuredCliJsonError`/Zod 格式错误、超时/取消/未知结果。
- 恢复策略纯函数：按 §5 表映射 `kind → recovery {strategy, maxAttempts, backoff?, requiresAuthorization?}`；执行层复用既有 `manager-events` 退避与 `request_approval`/`request_decision`，**不新增绕过授权的自动动作**。
- 事实透传：`task_failed`/`member_turn_finished` 事件与任务执行失败结果带 `failure.kind/runtime/code`（Manager 读工具/简报可见）；`get_runtime_capabilities`、`get_team` 的输出与管家提示词按 `kind` 给出恢复指引（策略放管理技能/提示词，宿主只提供事实与动作校验）。
- 幂等/去重：恢复路径（建替代成员、改派、重新派工）必须走 `team_member_invite` 去重（同名/同角色 `reuseExisting`/`separateIdentity` 校验）、动作幂等账本、`delegate_member_work` 源消息校验；重复事件不得重复建成员/重复派工。
- 边界校验：恢复动作不得改变任务契约钉的引擎（除非 CEO 在决策卡改绑定）；不得绕过工具权限/费用授权；四类受保护操作永不自动授权。
- 测试：表驱动分类（每类 + 每引擎特异文本）；`9a6cf25` 额度文本被分到 `quota_exhausted`；事件/回执含 kind；恢复策略映射；重复事件幂等；不得静默换引擎；既有 `manager-events`/`manager-error-explainer`/`dispatch-stop` 用例更新。
- 验收：单元 + 真机（`@文案写手 请给我个文案` 场景下的失败与替代流程；当前 Codex 额度恢复后跑完整链）。

#### G14：统一 Runtime 解析（升为 P0）

**问题**：预检/规划/复审/恢复与执行不同源，可能导致有可用引擎的成员被失效角色绑定拦截。

**现状（读代码·TK）**

| 位置 | 现状 | 用执行端规则后 |
|---|---|---|
| `coordinator/plan-validation.ts:313-333,443-449` | `store.getRuntimeBinding(agentRole, projectId)` | 用统一解析（见下） |
| `coordinator/planner.ts:1549,1581` | 角色绑定判断是否探 Codex workspace / 验证 native session | 用统一解析得到的目标 runtime |
| `bot/preflight.ts:61,72` | 角色绑定给出阻塞提醒 | 用统一解析，避免误报/漏报 |
| `review/apply-review.ts:215-216` | 角色绑定判断能否自动启动 | 用统一解析（复审任务已带归属成员） |
| `bot/task-selection.ts:30-39`、`executor/task-executor.ts:789-885`、`bot/workflow.ts:400,559` | `resolveTaskRuntime`（成员偏好/任务显式优先） | 保持，作为唯一来源 |
| `agent-session/service.ts:1367-1378` | `resolveMemberRuntimeForMember` | 保持 |

**改动**
- 在 `members/task-runtime.ts` 暴露统一入口（如 `resolveRuntimeForTaskLike(store, { projectId, agentRole, execution?, assigneeMemberId?, assignee?, runSnapshot? })`），内部复用 `resolveMemberRuntimeForMember`/`resolveMemberRuntime` 的五级顺序；`resolveTaskRuntime` 改为调用它，**执行端语义不变**。
- 上述预检/规划/复审/恢复调用点全部改用该入口：
  - 任务/复审/恢复已有成员归属（`assigneeMemberId`/`assignee` 能解析到成员）→ 成员偏好优先；
  - 计划草稿无成员归属 → 与执行端一致按角色绑定/全局默认（若后续草稿带目标成员，则按成员偏好）；
  - `planner` 的 Codex workspace 探测与 native session 验证对象改为统一解析出的目标 runtime，而不是角色绑定；
  - `preflight` 的阻塞提醒基于统一解析结果；
  - 执行前在 `task-executor` 内保留并强化「解析后重新校验能力护照/会话验证/契约授权」，拒绝时写明解析来源与 target runtime，**不静默降级**。
- 语义核对：不改变「改绑定后旧任务被拒」的既有真机行为（契约-引擎一致性门禁仍由既有逻辑校验）；只是让「哪台引擎是该任务的默认」在两端一致。
- 测试（新增 `runtime-resolution-unification` 类用例）：
  - 场景：creative 角色绑定失效引擎（如缺 key/未安装），成员「文案写手」偏好可用引擎（如 agy/dsh）→ 计划校验/预检/复审不误拦，挑任务与执行器选同一引擎；
  - 反向：成员偏好也不可用 → 两端一致拒绝，`RUNTIME_UNAVAILABLE` 来源正确；
  - 任务显式 runtime、run snapshot 优先级不变；`apply-review` 用任务解析；`planner` 按目标 runtime 做探测/验证；
  - 既有 `task-runtime`/`plan-validation`/`planner`/`preflight`/`apply-review` 用例更新。
- 验收：typecheck/build + 定向 + 全量；真机按 §9 业务链验证。

#### 第一阶段发布门槛：真实管家自主替补业务验收（§9）

不满足 §9 全部条目不得宣告第一阶段完成。

### 第二阶段（按评审顺序）

#### P1：RuntimeInteractionSpec（公共调用规范；延后全面重构）

**前置**：P0/P2/G14 完成后抽取（决策 #4）。
- 新建 `src/shared/runtime-interaction/`（或等价位置）声明式 spec：`binary`、`buildArgs`、`promptDelivery`、`schemaPolicy`（共用 `requiresPromptSchema` 双路径）、`sessionCapabilities`、`modelFlag/effortFlag`、`modelsDiscovery`、`errorMatchers`（引用 P2 分类器）、`retryPolicy`；
- `cli-runner.ts` 与各驱动改读 spec；保持现有调用签名与测试兼容；
- 一次性 Codex 优先**只验证 `--ephemeral`**（决策 #7），谨慎扩大 `--ignore-user-config` 等隔离范围；对齐 agy 只读/沙箱参数、zcode argv 预算（或 stdin）、`cli_zcode` descriptor 与实际驱动对齐、`CliResumeSession` 清理。
- 验收：spec 快照 + 每 runtime argv 断言 + typecheck/定向；真机冒烟 codex/agy/zcode（本机已装）。

#### P3：模型目录与推理强度（全部引擎范围；区分静态目录与真实验证）

- 同 V0.1 附录 C：覆盖全部 10 个 runtime（含未安装 claude/gemini/mcode/kimi）；`model-list.ts` 按 runtime 分派——Codex app-server `model/list` 分页；Claude `list_models` control_request；ACP 会话宣告（dsh/mcode/agy/kimi，读 `configOptions` + `models.availableModels`）；`agy models`；静态 fallback 与逐模型 effort。
- **明确区分**：`cli_codex`/`cli_agy`/`cli_dsh` 本机可实测（真机探测记为实测）；`cli_claude`/`cli_gemini`/`cli_mcode`/`cli_kimi` 仅实现 + 夹具单测 + 静态种子核对，标「未实测」；`cli_zcode` 保持手填/Provider Config 默认，不做探测；`cli_mmx`/`local_builtin` 不适用。
- 验收：parser/argv/夹具单测；本机 codex/agy/dsh 模型探测；未安装引擎不写「已验证」。细节见 V0.1 附录 C。

#### P4：会话协议与工具能力验证（优先工具能力核验）

- **工具能力核验优先**（决策 #5）：
  - `TEAM_MCP_TOOL_DEFINITIONS` 纳入会话适配器指纹（`service.ts:3451-3493`）；adapter version bump 与重新握手说明；
  - ACP `hostMcpStatus` 需真正核对工具列表/握手结果才算 ready（不能只靠 `session/new` 成功）；一次性 DSH/Kimi 是否带宿主 MCP 按能力决定；
  - 一次性会话/会话驱动工具面与 `ADE_BOT_TOOL_NAMES`/workflow 工具一致性测试；
- **ZCode 取消语义**（决策 #5）：实现 `supportsTurnCancel`（`session/stop` 真发送）、超时也发 `session/stop`、`session/resume` 失败回退 `session/create`；descriptor 与实际驱动对齐；处理 `CliResumeSession` 死代码；
- 其余：Codex `structured_output` 读取与失败分类对齐；ACP `sessionPersistence` 语义落地；ZCode 能力声明从同一 `SessionCapabilities` 来源。
- 验收：每驱动契约测试 + 真机 dsh/codex/agy/zcode 往返（按可用性）；指纹变更触发一次性重新握手说明。

#### P5：进程治理与可观测性（避免过度串行化）

- 会话进程：统一 supervisor 语义（stdin EOF → SIGTERM → SIGKILL 进程组；owner-death 检测；退出 root/tree 判决），仅用于必要的常驻驱动；
- Codex home 锁：**只对同 `CODEX_HOME` 的并发短命 spawn** 做进程锁（防 refresh token 轮转竞争），**不把常驻会话或所有引擎调用串行化**；
- 可观测：`EngineFailure` 写入 `agent_session_events`/`run.log`/`audit_logs`（runtime/kind/code/retry/原文）；诊断面板显示「最近失败原因」；恢复动作审计轨迹；
- **不做**：共享 server 池（决策 #8）；全引擎/全会话串行化。
- 验收：进程/锁/事件样本测试。

#### P6：多引擎扩展（暂缓）

- 按实际需求驱动；不预先移植 23 个 dialect；新增引擎单独立项（P1 spec + 必要时 dialect）。

---

## 7. 顺序、依赖与工作量（V0.2）

**建议顺序（采纳评审）**

```
Codex 输出兼容修复（9a6cf25 已落地主体，P0-a 补完）
  → 错误分类与自主恢复（P2，提前）
  → 统一 Runtime 解析（G14，升 P0）
  → 真实管家自主替补验收（§9 发布门槛）
  → 统一引擎调用规范（P1 RuntimeInteractionSpec）
  → 模型目录与推理强度（P3）
  → 会话协议与工具能力验证（P4）
  → 进程治理与可观测性（P5）
P6 暂缓
```

| 步骤 | 依赖 | 估时（1 人） | 交付物 |
|---|---|---|---|
| P0-a Codex 兼容补全 | `9a6cf25` | 0.5–1 天 | 兼容性矩阵 + 断言 + 额度提示对齐 |
| P2 错误分类与恢复 | 无（可与 P0-a 并行） | 3–5 天 | `EngineFailure` + 分类器 + 恢复策略 + 事件/幂等测试 |
| G14 统一 Runtime 解析 | 无（可与 P2 并行） | 1–2 天 | 统一解析函数 + 全部调用点迁移 + 测试 |
| 第一阶段发布门槛验收 | P0-a + P2 + G14 | 0.5–1 天 + 真机 | §9 九项验收记录（真实数据/截图/日志） |
| P1 RuntimeInteractionSpec | 第一阶段通过 | 3–5 天 | 声明式 spec + cli-runner/驱动改造 |
| P3 模型目录与强度 | 可并行 P1/P4 | 3–5 天 | 全 runtime 目录 + 夹具单测 + 本机实测 |
| P4 会话协议与工具能力 | P1（能力表） | 5–8 天 | Team 指纹 + 工具核验 + ZCode 取消语义 + 契约测试 |
| P5 进程治理与可观测 | 可并行 P4 | 3–5 天 | supervisor/home 锁/engine_failure 事件 |
| P6 多引擎扩展 | 需求驱动 | 按需 | — |

---

## 8. 验证与验收矩阵（V0.2）

- **每个包 PR 要求**：`pnpm run typecheck`、`pnpm run build`、`git diff --check`、定向测试（下文）、新增用例 ≥ 1 每改动点，且每个行为断言做过至少一次独立变异；合并进 dev 前在冻结树跑全量回归并记证据（当前 `9a6cf25` **尚未跑全量**，属未完成项，不是通过项）。
- **已有验证状态（2026-12-27 审查报告，未由本方案独立复跑）**：类型检查 ✅、构建 ✅、定向 143 条 ✅、Codex 0.172.0/0.180.0 隔离探测 ✅、真实 Codex 管家群聊回复 ✅、真实 Codex 成员交付 ✅；管家自主创建替代 Agent 并完成派工 ⚠️（Codex 账号额度耗尽，未完成）；全量回归未跑。
- **定向清单（按包更新）**：
  - P0-a：`pnpm test src/utility/__tests__/cli-runtime.test.ts src/utility/__tests__/codex-app-server-session.test.ts` + 新增兼容矩阵用例 + `manager-runtime`/`generic-agent`/`conversation`/`planner`/`structured-repair` 相关契约用例。
  - P2：`pnpm test engine-failure manager-events manager-error-explainer dispatch-stop stop-result task-executor manager-executor` 等。
  - G14：`pnpm test task-runtime runtime-resolver plan-validation planner preflight apply-review task-selection` 等。
  - P1：`pnpm test cli-runner cli-detection runtime-setup runtime-descriptors`。
  - P3：`pnpm test model-list agent-model-catalog`。
  - P4：`pnpm test agent-session-service native-session-executor v15-05d-d2-workflow-start v1.5-host-policy-defaults ...`。
  - P5：`pnpm test session-adapter-verification agent-session-service real-d5e-runtime-acceptance`。
- **全量**：冻结树 + 磁盘守护（磁盘 < ~3Gi 先腾空间）；合并进 dev 前必须跑全量并记录结果。
- **真机验收（本机可用：codex 0.178、agy 1.6.4、zcode shim、bundled dsh；Codex 配额当前耗尽）**：
  - 第一节发布门槛 §9（必须全过）；
  - Codex 管家回合 + 成员任务（配额可用时；P0-a 后仍要保留原生 schema 路径与 prompt 路径的实测）；
  - DSH 管家回合（已有）；
  - agy / zcode 的清单探测与一次会话/一次性调用（按账号可用性）；
  - 不存在的模型名 → 单次策略重试 + 明确 `model_unavailable`；
  - 各错误种类触发：认证/额度/限流/模型不存在/权限拒绝/结果未知（按可用引擎）；
  - 并发两任务同 runtime 的进程/锁行为（P5）。
- **未安装引擎（claude/gemini/mcode/kimi）**：P3 相关只写实现 + 夹具单测，标注「未实测」，不写成「已验证」。

---

## 9. 第一阶段发布门槛：真实管家自主替补业务验收

**场景（沿用真机）**：项目群中 CEO 发 `@文案写手 请给我个文案`。人为把原文案写手的执行引擎置为失效（例如禁用其绑定的引擎/使其不可用），然后验证管家与被派成员的完整自主替补链。**任何一项未通过即不得宣告第一阶段完成。**

- [ ] 发现原成员无法执行（任务/成员回合失败被宿主准确记录，Manager 获得事件/事实）。
- [ ] 判断具体失败原因（结构化 `failure.kind`：`engine_unavailable` / `quota_exhausted` / `auth_required` / `model_unavailable` 等 + 原文，管家能说出原因）。
- [ ] 查询其他可用成员及引擎（`get_team`、`get_runtime_capabilities`，按能力档案与可用性选择，不猜）。
- [ ] 在授权范围内创建替代 Agent（`team_member_invite` 通过宿主预检/预算/去重；必要时申请审批/决策卡；不绕过四类受保护操作）。
- [ ] 在项目群中实际 @ 新成员（真实群消息，不是只写回执/声称；遵守 `creation-claim` 核对）。
- [ ] 新成员完成文案交付（真实交付写入磁盘并过宿主校验；`member_turn_finished`/交付回执/产物可见）。
- [ ] 管家检查交付结果（`review_delivery`/验收动作按真实产物，不虚报）。
- [ ] 原始请求正确关闭（原任务/成员回合/待办收尾：完成、取消或保持明确状态，不让原请求悬空）。
- [ ] 重复事件不会重复创建成员或重复派工（同一失败事件重放 → 幂等账本/去重生效，无第二个替代成员、无重复任务/群消息）。

**验收准备与记录**
- 明确失效方式与恢复方式（如将某引擎标记不可用 / 移除 key），不要破坏真实用户数据；使用项目测试数据或已备份数据目录；真实数据目录动前先备份。
- 记录实际操作步骤、可见结果、任务/成员/事件 id（按仓库隐私规定脱敏后写入证据文档，不入库本地路径、真实项目/成员/消息 id、密钥）。
- 当前状态（2026-12-27）：真机已到「管家自主创建替代 Agent 并完成派工」前因 Codex 账号额度耗尽而停；**该验收未通过**，待额度恢复或改用可用引擎后补做。
- 证据口径：§9 的每条必须对应真实运行；静态测试或单测通过不能替代本业务链的真机记录。

---

## 10. 明确不搬的 Orca 部分（避免范围膨胀）

- native-chat journal / timeline / session projection / UI；PTY / TUI agent 注入、worktree/终端管理、agent-hooks；
- Codex 共享 server 池 / relay / kept agent / ack floor（决策 #8 不做）；
- Codex 账号多 home 管理、额度/用量扫描、托管 CLI 下载与升级；
- ACP 23 个 dialect 的全量移植、22 个 ACP spec / 13 个文本 agent 的全量引擎接入（P6 暂缓）；
- Orca 配置镜像、trust/hooks 写入、历史 rollout 导入、会话 fork UI；
- 通过「全引擎串行化」实现进程治理（P5 只做必要的 home 锁与 supervisor）。

**只取**：每引擎行为事实（参数/prompt 投递/模型/effort/权限/schema 策略/错误文本/模型发现/进程语义）、无 schema 的结构化思路、错误分类与单次重试、supervisor/进程组与 home 锁、模型目录分层。

---

## 11. 风险与回滚（V0.2）

| 风险 | 缓解 |
|---|---|
| 双路径判定器不完整（漏判 open/可选导致 Codex 拒收，或误判为 prompt 丢失约束） | 完整兼容矩阵 + 业务 schema 快照断言；未知关键字 fail-safe 走 Prompt；宿主 zod 校验始终保留；不删业务契约 |
| 错误恢复绕过授权/模型契约/费用边界 | 恢复动作只走既有 Manager 动作与宿主校验；四类受保护操作永不自动授权；测试禁止静默换引擎 |
| 恢复流程重复执行/重复建成员 | 依赖动作幂等账本、`team_member_invite` 去重、`delegate_member_work` 源消息校验；重复事件测试；未知结果先对账 |
| G14 统一解析改变既有准入行为（放行/拦截变化） | 保持 5 级顺序与「不静默降级」；按调用点逐条测试对照；改绑定门禁与旧任务拒跑保持；证据记录 |
| Codex 账号额度耗尽阻断真机验收 | 如实记录为外部阻塞；用可用引擎/换绑或等恢复后补跑 §9；不把未完成写成通过 |
| 全量回归未跑导致隐藏回归 | 合并进 dev 前在冻结树跑全量并记录；当前 `9a6cf25` 全量属待办 |
| 引擎未安装无法真机验证（claude/gemini/mcode/kimi） | 代码 + 夹具单测 + 标注「未实测」；装好后补冒烟 |
| 范围膨胀到整搬 Orca / 全量重构 | 按 §7 顺序与 §10 不搬清单执行；P1 延后至第一阶段通过后；每包独立规格与验收 |

---

## 12. 决策记录（2026-12-27 已定，按评审建议采纳）

| # | 决策 | 结论 |
|---|---|---|
| 1 | Codex 结构化输出 | **保留双路径**：严格兼容契约用原生 JSON Schema；开放对象/可选字段等不兼容契约走 Prompt + Zod；宿主校验不变 |
| 2 | agy / Claude / MiniMax 的 Schema 策略 | **暂时保持现有策略，分别实测**后再决定是否切换 |
| 3 | 预检与执行 Runtime 不同源 | **以执行端运行时解析规则统一预检**（含规划/复审/恢复/执行前复核） |
| 4 | P1 RuntimeInteractionSpec 时机 | **先完成 P0、P2、G14，再抽取公共调用规范**（延后全面重构） |
| 5 | P4 范围 | **本期完善 Team 工具指纹、工具能力验证和 ZCode 取消语义** |
| 6 | P3 模型目录范围 | **同意覆盖全部引擎，区分静态目录与真实验证**（含未安装 claude/gemini/mcode/kimi，见附录 C） |
| 7 | 一次性车道隔离参数 | **优先验证 `--ephemeral`，谨慎扩大忽略用户配置的范围** |
| 8 | 共享 Server 池 | **暂不建设** |

（决策 #6 的细节见 V0.1 附录 C 与本版附录 C；评审指出其未独立核验 Orca 源码——本方案作者所引 Orca 结论来自 `~/tools/refs/orca@99f17c31` 只读快照，后续修改前复核。）

---

## 13. 执行前检查与待办

1. `9a6cf25` 尚未跑全量回归 → 合并/发布前在冻结树跑全量并记录（磁盘守护）。
2. §9 真机业务验收被 Codex 账号额度耗尽打断 → 额度恢复或改用可用引擎后必须补做并留证。
3. P0-a 兼容矩阵、P2、G14 尚未实施（本版只是修订后的方案；开工前按包写规格/任务书）。
4. V0.2 文档当前仅在工作树，未提交/推送；提交前扫描本地路径与隐私信息。

---

## 附录 A：证据索引（便于复核）

### TK-Money（`dev 9a6cf25`；行号以核对时为准）

- **9a6cf25 改动**：`src/utility/runtime/codex-output.ts:2-18`（`requiresPromptSchema`/`codexContractPrompt`）；`src/utility/runtime/cli-runner.ts:137-158`（`codexFeatureArgs`/`codexHostExecArgs`/`CODEX_HOST_TOOL_EXEC_ARGS`/`PROBE_ARGS`）、`233-240`（`codexPromptSchema` 去 `--output-schema`、`codexHostExecArgs` 兼容旧开关）、`585-620`（隔离探测重试）、`1197-1207`（`codexOmitRemovedFlag`）、`1347-1349`（Prompt 契约拼接）、`1664-1670`（额度错误提示）；`src/utility/agent-session/codex-app-server-session.ts:490-503`（会话双路径）；测试 `src/utility/__tests__/cli-runtime.test.ts`、`codex-app-server-session.test.ts`。
- **引擎交互（基线 dfb7208）**：
  - Runtime 描述表：`src/shared/runtime-descriptors.ts:48-79`；
  - 一次性车道：`cli-runner.ts`（入口 1119-1140；ACP/ZCode 分支约 1207-1315；`buildCliInvocation` 181-329 现因 9a6cf25 略移位，按符号名查；超时/取消/杀进程组 1385-1489、1597-1606；输出解析 823-1112；`extractJsonValue` 494-533）；
  - structured repair：`src/utility/bot/structured-repair.ts:14-27,126-174`；
  - 调用方 schema：`manager-runtime.ts:146-185,840-1005`；`conversation.ts:216-226,450-535`；`generic-agent.ts:110-159,375-383,1023-1102`；`workspace-agent.ts` `actionJsonSchema`/934-1000；`planner.ts:847,1010-1070,1518-1670`；`member-delivery-live-test.ts:130-191`；`cli-detector.ts:1498-1630`；
  - 会话服务：`agent-session/service.ts`（open/openForRun 738-1174；sendQueues 1951-2024；runTurn 2298-2557；cancel 2236-2287；stop 2761-3082；权限 4139-4256；事件 3886-3930、4057-4110；能力护照 3258-3286；verifyAdapter 3529-3699；指纹 3451-3493；MCP 挂载 3389-3430）；驱动 `codex-app-server-session.ts`、`dsh-acp-client.ts`、`zcode-app-server-session.ts`、`cli-resume-session.ts`；
  - 工具：`mcp/ade-mcp-credentials.ts`、`mcp/bot-tools.ts`、`mcp/team-tools.ts`、`mcp/ade-mcp-host.ts`；
  - 解析/预检：`members/runtime-resolver.ts:59-112,155-259`；`members/task-runtime.ts:15-62`；`coordinator/plan-validation.ts:313-333,443-449`；`coordinator/planner.ts:1081,1549,1581`；`bot/preflight.ts:61,72`；`bot/task-selection.ts:30-39`；`executor/task-executor.ts:789-885`；`review/apply-review.ts:215-216`；
  - 错误/恢复：`bot/manager-events.ts:128-330`（`manual/retryable` + `managerTurnOutcome`；`manager-failure-facts.ts`）；`bot/manager-error-explainer.ts:59-119`；`bot/dispatch-stop.ts`（`MAX_CONSECUTIVE_FAILED_TASKS=3`、`isRuntimeUnavailableFailure`）；`agent-session/stop-result.ts`；`bot/manager-executor.ts`（`team_member_invite`/`deactivate`/`reassign_task` 授权与去重，约 518-1111、1235-1400）；
  - 管家能力工具：`bot/management-tools.ts:49-51,341-443,1049,1184-1200`（`get_team`、`get_runtime_capabilities`）；`bot/manager-runtime.ts:220-261`（动作与提示词）；
  - 可观测：`db/schema.ts:432-444`、`db/agent-sessions.ts:244-281`、`db/analytics.ts:333-376`、`task-executor.ts:1109-1120`。

### Orca（`99f17c31`）

- 模型发现/目录：`src/shared/agent-session/options/model-catalog/claude-model-list-probe.ts:6-29,152-208`；`claude-background-run-isolation.ts:55-64`；`agent-session-option-catalog-claude-codex.ts:110-165,221-266`；`agent-session-option-catalog-gemini-cursor.ts:9-32`；`agent-session-option-catalog-dsh.ts:3-27`；`codex-structured-model-catalog.ts:57-127`；`codex-model-list-discovery.ts:49-120`；`codex-read-only-app-server-args.ts`；`acp-model-discovery-policy.ts`；`acp-session-setup.ts:26-41`；`acp-structured-handshake.ts:248`；`kimi-acp-launch-spec.ts:29,43`；`gemini-acp-launch-spec.ts:57-61`；`dsh-acp-launch-spec.ts:66-80,122-128`；`antigravity-acp-launch-spec.ts:158`；`agy-session-model-discovery.ts`；`commit-message-model-parsers.ts:204-226`；`commit-message-agent-specs-secondary.ts:86-113,264-283`；`tui-agent-config.ts:134-137,332`。
- 其余见 V0.1 附录 A（Codex 协议/ACP/文本生成/失败重试/进程治理/工具注入的 Orca 证据索引）。

---

## 附录 B：TK 一次性车道逐引擎 argv 快照（`9a6cf25` 后）

| runtime | prompt | 关键 args | schema |
|---|---|---|---|
| `cli_agy` | stdin NDJSON | `--input-format stream-json --output-format stream-json --mode plan --sandbox --print-timeout <sec>s --add-dir … --model …` | `--json-schema <file>`；读 `result.structured_output` |
| `cli_codex` | stdin（末尾 `-`） | `exec --skip-git-repo-check --sandbox read-only -C <workDir> --json [-i image] --model … -c model_reasoning_effort=…`；`hostToolsOnly` 加 `--ignore-user-config --ignore-rules --ephemeral --disable <features，兼容旧版时去 incremental_tools_legacy_gcp> -c web_search=disabled -c approval_policy=never -c mcp_servers={}` | **双路径**：严格兼容 → `--output-schema <file>` + `-o <output.json>`；否则不传 `--output-schema`，prompt 末尾拼 `[OUTPUT CONTRACT]`+schema（保留 `-o`/`--json`） |
| `cli_claude` | stdin | `-p --no-session-persistence --permission-mode plan --tools Read\|'' --add-dir … --model … --effort …` | `--json-schema <compact JSON>`；`--output-format json` |
| `cli_gemini` | stdin | `-o json --approval-mode default -m <model>` | 无 |
| `cli_mcode` | stdin（`--input -`） | `exec --input - --output-format json --cwd <workDir> --permission smart --file <image> --model … --effort …` | `--output-schema <file>` + `-o` |
| `cli_zcode`（CLI） | argv `-p <prompt>` | `-p <text> --json --mode plan --no-color --cwd <workDir> --attach <image>` | 无（读 stdout JSON/`result`） |
| `cli_dsh`/`cli_kimi` | ACP `session/prompt` | `--profile acp`（dsh）/ `acp`（kimi） | 无（schema 拼进 prompt） |
| `cli_zcode`（默认 app-server） | `session/send` content | `zcode app-server` | 无（schema 拼进 prompt） |

---

## 附录 C：逐引擎模型目录与发现来源（含未安装引擎，参考 Orca 代码）

> 口径：本机已装 = codex / agy / zcode / dsh；未装 = claude / gemini / mcode / kimi。**未安装引擎本轮按 Orca 代码写实现 + 夹具单测，真机待安装后验证，不写「实测/已验证」**。P3 执行时以本节为准。

### C.1 总表

| runtime | 本机 | TK 现状 | P3 发现方式 | 静态 fallback | effort / 强度 | 主要参考（Orca） |
|---|---|---|---|---|---|---|
| `cli_codex` | 已装 | 静态 5 项 | app-server `initialize` → `model/list` 分页（`limit:100, includeHidden:false, cursor`，≤20 页） | 现有 5 项（与 Orca 一致） | 逐模型 `supportedReasoningEfforts` + `defaultReasoningEffort` + `serviceTiers` | `codex-structured-model-catalog.ts:57-127`、`codex-model-list-discovery.ts:49-120` |
| `cli_claude` | **未装** | 静态 4 项 | CLI `-p --input-format stream-json --output-format stream-json --verbose` + stdin `control_request{list_models}` → `control_response` | 现有 fable/opus/sonnet/haiku（与 Orca 一致） | 逐模型 `supportedEffortLevels`（low/medium/high/xhigh/max；haiku 无）+ `supportsFastMode`/`supportsAutoMode` | `claude-model-list-probe.ts:6-29,152-208`、`agent-session-option-catalog-claude-codex.ts:110-165`、`claude-background-run-isolation.ts:55-64` |
| `cli_gemini` | **未装** | 静态 5 项 | 不做动态探测（Orca 仅静态；ACP `unavailable`） | 现有 5 项（与 Orca 一致） | 无 | `agent-session-option-catalog-gemini-cursor.ts:9-32`、`gemini-acp-launch-spec.ts:57-61` |
| `cli_kimi` | **未装** | 无种子 | ACP 会话宣告（`configOptions` 的 model 选项 或 `models.availableModels`） | 新增：`default`（不下发 `--model`）、`kimi-code/kimi-for-coding`（Kimi K2.6）、`kimi-code/k3`（Kimi K3） | 无（`effortFlag: []`） | `kimi-acp-launch-spec.ts:43`、`commit-message-agent-specs-secondary.ts:86-113` |
| `cli_mcode` | **未装** | 无种子 | ACP 会话宣告（Orca 无模型参考；仅 TUI 元数据） | 无（手填） | 以 ACP 宣告为准 | `tui-agent-config.ts:134-137`、`minimax-code-non-interactive-command.ts`（仅 CLI 语法） |
| `cli_agy` | 已装 | 无种子 | ACP 会话宣告 + `agy models` CLI（任一先成功） | `default`（Config default，不下发 `--model`） | 取 ACP 宣告 / `--effort` | `antigravity-acp-launch-spec.ts:158`、`agy-session-model-discovery.ts`、`commit-message-model-parsers.ts:204-226`、`commit-message-agent-specs-secondary.ts:264-283` |
| `cli_dsh` | 已装 | ACP 真探测 + 静态 4 项 | ACP 会话宣告（现有）；参考 Orca 私有目录 `--patch` 隔离 | 现有 4 项 | `default/none/off/minimal/low/medium/high/xhigh/max`（以宣告为准） | `dsh-acp-launch-spec.ts:66-80,122-128`、`agent-session-option-catalog-dsh.ts:3-27`、`acp-session-setup.ts:26-41` |
| `cli_zcode` | 已装 | 无种子（手填/Provider Config 默认） | 不做（Orca 无模型目录参考） | 无 | 无 | `tui-agent-config.ts:332`（仅 TUI 识别）；TK `zcode-provider-runtime.ts` |
| `cli_mmx` | 内置 | 无 | 不适用 | 无 | 无 | — |
| `local_builtin` | 内置 | 无 | 不适用 | 无 | 无 | — |

### C.2 未安装引擎的实现要点

**Claude（`cli_claude`）**
- 探测参数：`claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --settings {"disableAllHooks":true}`。
- stdin：`{"type":"control_request","request_id":"orca-model-discovery","request":{"subtype":"list_models"}}\n`。
- 输出：找 `type:"control_response"` 且 `response.subtype:"success"` 的行，读 `response.response.models`：字段 `value`/`displayName`/`description`/`supportsEffort`/`supportedEffortLevels`/`supportsFastMode`/`supportsAutoMode`/`disabled`/`resolvedModel`；丢弃 `disabled:true`；`value:"default"` 只用于确定默认/不重复列出；`resolvedModel` 优先作 id；别名去重最小实现；旧 CLI 返回 error 且 exit 0 → 视为空、回退静态种子。
- 静态种子：`fable`/`opus`/`sonnet`(默认)/`haiku`；`opus` 支持 fastMode（可后续加 UI）。

**Gemini（`cli_gemini`）**
- 静态 5 项：`gemini-3.1-pro-preview`、`gemini-3.8-flash`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-3.5-flash-lite`；不探测、不做 effort。

**Kimi（`cli_kimi`）**
- 静态 3 项（`default` 等价空模型，**不要作为 `--model default` 下发**）；探测走 ACP `session/new` 宣告（`configOptions` model 选项 或 `models.availableModels`/`currentModelId`）；TK 的 `DshAcpSession` 需把 `availableModels` 解析从 dsh 分支扩到通用分支，并把 `probeDshModelList` 泛化为按 runtime 的 `probeAcpModelList`；Kimi 必须 `provider/model`（裸名报 LLM not set）；Orca 启动环境 `KIMI_CODE_NO_AUTO_UPDATE=1`（归 P1）。

**MiniMax Code（`cli_mcode`）**
- Orca 没有模型目录/发现（仅 TUI 元数据：detectCmd `mcode`、`minimax-code` 进程名与 0.8.3 非交互子命令语法）；P3 按 ACP 通用会话宣告实现（`mcode acp`），静态种子留空，不凭空写模型 id。一次性车道 CLI 为 `mcode exec --input - …`。

### C.3 Orca 的 ACP 模型发现形态
- `initialize`（grok/cursor 等）；`session`（dsh/kimi/agy，可私有目录；`inPrivateFolder`/`listsOnDemand`）；`unavailable`（gemini/codebuddy/droid/cline 等，用静态目录）；非 ACP 另有 `command`（`agy models` 等）、Codex `listing: 'codex-app-server'`（`model/list` 分页）、纯 static（kimi/muse/dsh/copilot/amp）。

### C.4 验证说明
本机未装 claude/gemini/mcode/kimi：P3 交付只含「按 Orca 代码对齐的实现 + 夹具单测 + 静态种子核对」；不标实测、不写「已验证」。安装后冒烟：`claude … list_models`、kimi/mcode ACP 会话宣告、`gemini` 静态目录展示。

---

## 附：与既有文档的关系

- `docs/TK_MONEY_AGENT_ENGINE_INTERACTION_REMEDIATION_PLAN_V0.1.md`：被本版修订的基线（含完整 Orca 对照、差距明细与证据索引）。
- `docs/orca-agent-session-architecture.md`：Orca 会话架构调研（12-12，Orca `52d6215c`）。
- `docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`：管家与成员的能力缺口、MCP 补全与迭代方案（业务面）。
- 本方案不动业务面；每包开工前按仓库惯例写规格/任务书并在功能分支提交。
