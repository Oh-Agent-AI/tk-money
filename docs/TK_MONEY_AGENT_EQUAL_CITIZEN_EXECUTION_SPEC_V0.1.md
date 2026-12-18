# TK-Money 平等 Agent 执行公民 SPEC V0.1

- 日期：2026-12-17
- 状态：Proposed（以本文件约束后续业务执行接入与验收，不代表现状已满足）
- 代码基线：`main@62b4cf4`
- 上位文档：[内置 DSH 与目标导向 Agent 编排 RFC V0.1](./TK_MONEY_EMBEDDED_DSH_GOAL_ORIENTED_ORCHESTRATION_RFC_V0.1.md)
- 对齐：[R4 Agent Operations Spec](./TK_MONEY_V1.4_R4_AGENT_OPERATIONS_SPEC.md)（§13 原生执行、授权与恢复）、[R4 Work Order Spec](./TK_MONEY_V1.4_WORK_ORDER_SPEC.md)、[Browser RFC V0.3](./TK_MONEY_BROWSER_MULTI_TAB_RUNTIME_RFC_V0.3.md)
- 规范词：**MUST / MUST NOT** 为必须遵守；**SHOULD** 为默认应当，例外需说明；**MAY** 为可选。

## 0. 目的与一句话结论

本 SPEC 把「所有 Agent 接入都是平等的公民」从原则落成可检查的应用层契约：**ACP / App Server / CLI 只是驱动层的传输差别；内置 / 外置只是运行时来源和配置差别；二者都不是权限、预算、资源或验收的差别。**

平等指**同一规则、同一入口、同一账本、同一门禁**，不是「所有 Agent 能力相同」：

- 所有 Agent 都通过同一业务执行入口，取得同样形状的任务、输入、边界与验收；
- Agent 能拿到什么资源，只由宿主签发的授权、租约和任务契约决定，不由它是什么协议、是否内置、由谁推荐决定；
- 能力可以不同。未声明或未经验证的能力不能使用；能力不足的 Agent 不进入相应任务，不能因为它是内置、主力或已深度集成而被放宽；
- 能力声明与验证记录对每个 Agent 使用同一规则；已通过的能力才能进入规划候选和执行；
- 内置 DSH 不是特权通道。DSH 在取消、全树用量、隔离未通过的地方，和其他 Agent 一样受同一门禁约束。

**应用层不分支于协议或来源。** `runtimeId` 可以作为 Provider 身份用于绑定、启动、模型目录、凭据查找和日志，但**业务授权、任务能否分派、预算口径、验收与审计不得用 `runtimeId`、`protocol`、`source` 做身份偏袒。**

## 1. 术语与边界

| 术语 | 定义 |
|---|---|
| Agent Runtime / Provider | 一个可启动的 Agent 产品与配置，例如 `cli_dsh` 的外部 DSH 桌面版或内置 DSH、`cli_mcode`、`cli_codex`。`runtimeId` 是 Provider 身份的稳定键，不等于信任等级。 |
| Agent Driver / 适配器 | 把某个协议的调用、事件、权限、取消翻译为统一契约的代码：ACP 驱动、App Server 驱动、CLI Resume / 结构化 CLI 驱动。协议差异只在这里出现。 |
| 接入来源 `source` | `bundled` / `external` 等发行来源，只用于启动解析、版本、凭据位置、升级与审计展示。**不是能力，也不是权限。** |
| Agent 执行公民 | 能经统一入口接受 Task/Run 并向宿主交付结果和被验证证据的 Agent Runtime。是否通过 ACP 接入不影响公民资格。 |
| Run | 一次经过宿主授权的执行尝试：绑定 Task、运行身份、输入版本、预算、授权快照、幂等键和最终产物。是业务状态与计费的权威单位。 |
| Session | Agent 原生的会话上下文（如 DSH/ACP 的 session、Codex thread）。它是**执行容器**，不是业务授权，也不是验收对象。 |
| Capability | 可命名、可验证、可版本化的能力，例如流式事件、结构化输出、取消范围、用量范围、受控工作区。声明（claimed）不等于验证（verified）。 |
| Grant / Lease | 宿主持有的任务级或运行级授权，以及带 token/fence/TTL 的资源租约。Agent 不拥有资源。 |
| 派生品 / 证据 | `artifact` 与 `evidence` 由宿主校验、登记、版本化；Agent 的最终文本不自带验收权。 |

**范围**：Task/Run 与 Agent 执行之间的统一入口、会话与运行关系、能力准入、资源与权限、预算/用量、取消/恢复、事件/证据/验收、UI 与审计的最低一致性。

**不在范围**：统一所有 Agent 的协议实现（不要求所有 Agent 改成 ACP）、统一模型质量/价格、为所有 Agent 自动提供全部工具、另建 AgentHub/Runtime Adapter 框架、重写现有 Scheduler/WorkerScope/Work Order 状态机。

## 2. 代码现状核对（`main@62b4cf4`）

### 2.1 已具备、应复用的部分

| 现有设施 | 位置与可复用点 | 本 SPEC 的处理 |
|---|---|---|
| 统一会话最小接口 | [session-handle.ts](../src/utility/agent-session/session-handle.ts) 的 `AgentSessionHandle`：`start` / `prompt` / `close` / `waitForExit` / `sessionId` / `capabilities` | 扩展能力声明与生命周期语义；不另建协议框架 |
| 会话服务 | [service.ts](../src/utility/agent-session/service.ts)：`open` / `send` / `resume` / `close` / `remove`、事件落库、权限回调、空闲回收 | 复用；补 Run 归属、取消入口、权限来源 |
| 驱动分派 | [driver-factory.ts](../src/utility/agent-session/driver-factory.ts) + `AGENT_SESSION_RUNTIMES`；`session-manager.ts` 负责常驻进程复用 | 作为协议差异的边界；补能力注册与验证 |
| ACP 客户端 | [dsh-acp-client.ts](../src/utility/runtime/dsh-acp-client.ts) 同时服务 `cli_dsh` 与 `cli_mcode`；已支持 new/resume、events、permission、usage、signal→`session/cancel`、`mcpServers` 透传 | 抽走 DSH 方言分支；继续复用，不重写 |
| 结构化执行 | [cli-runner.ts](../src/utility/runtime/cli-runner.ts) 的 `runStructuredCli`：一次性、JSON/Zod 校验、超时/取消；DSH 经 `runDshAcp` 包装 | 保留为 `structured_once` 执行方式，不当作二等公民 |
| Task / Run / 执行契约 | [execution-contract.ts](../src/shared/execution-contract.ts) 的 `TaskExecution`、`AgentRun`；调度、预算预留、检查点、失败分类等已有 | 复用业务权威；接入原生会话时仍绑定同一 Run |
| 能力验证先例 | [runtime-adapter-capability.ts](../src/shared/runtime-adapter-capability.ts)：`RuntimeAdapterCapabilityRecord` + host observation + 配置指纹；缺证据/冲突即 fail-closed | 从“工作区隔离”一项推广为能力护照（见 §4） |
| 协作资源 | [worker-collaboration-contracts.ts](../src/shared/worker-collaboration-contracts.ts)：`WorkerScope` 的 `orderId/taskId/runId/workspaceDir/inputVersion/budget/usage`、`WorkerResourceLease`（token、fence、TTL） | 统一为所有 Agent 的资源取得方式；Agent Session 路径也使用 |
| WorkOrder 真实性 | `work_order_*`、`work_order_task_links`、验收/证据链已存在 | 业务目标、验收和签收仍只由现有机制决定 |
| 来源与版本 | `RuntimeInfo.source`、DSH-01 的 bundled/external 解析、设置页来源徽标 | 仅做启动、凭据、版本、审计；不进入授权决策 |
| MCP 传参 | `DshAcpSessionOptions.mcpServers` 已透传 new/resume/回退 new；ACP SDK 约束已校验 | 作为统一工具注入的最后一公里，不代替授权 |

DSH-02 真实验收已经证明：`session/prompt` 等原生后代完成后才结算；但 `session/cancel` **只停根 turn**，`session/close` 才释放后代；ACP `usage_update` 只有根上下文占用（`used/size`），不含全树用量。详见 [DSH-02 验收文档](./TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md)。

### 2.2 阻碍“平等公民”的代码缺口

| 编号 | 事实（基线代码/实测） | 为什么不平 | 对应要求 |
|---|---|---|---|
| G-01 | 常驻会话 `AGENT_SESSION_RUNTIMES` 只有 `cli_dsh / cli_mcode / cli_codex / cli_zcode`；`cli_claude`、`cli_agy` 仍只能走一次性结构化 CLI；DSH/MiniMax 的 ACP、Codex 的 App Server、ZCode 的 resume 各有不同驱动 | 不同 Agent 可用同一业务目的，却只有部分能进会话体系；同一类任务没有统一入口 | EQ-01、EQ-04 |
| G-02 | `AgentSessionSurface = 'bot' \| 'panel'`；`service.ts` 只为非 `bot` 传 `onPermission`，`bot` 会话的权限请求按取消处理；审批超时 5 分钟、只存在内存 resolver | 权限结果取决于这条会话是哪个 UI 用的，而不是 Run 的授权；业务运行没有 per-run 策略 | EQ-05、EQ-06 |
| G-03 | `agent_sessions` 没有 task/run/order 归属；`agent_runs` 没有 session 关联；`open()` 按 `projectId + agentRole + runtimeId + surface + status=active` 复用；两个不同任务可能撞同一个会话 | Session 是上下文容器，却被当成无主共享资源；Run 的预算、授权、产物无法追溯到原生会话 | EQ-04、EQ-09 |
| G-04 | `TaskExecutor` 直接调用 `runStructuredCli`（DSH 分支走一次性 `runDshAcp`；mcode 等走 CLI）；没有把业务 Run 交到 `AgentSessionService` 的原生路径；原生会话路径也没接入 WorkerScope | 业务任务实际上有两套执行公民：结构化路径有 Run/预算/检查点，会话路径没有；谁算“主路径”由代码分支决定 | EQ-01、EQ-04 |
| G-05 | `AgentSessionHandle.capabilities` 只有 `{ streams, structuredOutput }`；`RuntimeInfo` 的标记是探测提示而不是逐项能力证明 | 应用层无法知道能否取消子树、是否能给全树用量、是否支持 MCP；只能按 runtime 名猜 | EQ-03、EQ-07、EQ-08 |
| G-06 | `AgentSessionService.send` 的 `AgentSendOptions` 无 `signal`/cancel；IPC 无 agentSession cancel；`DshAcpSession.prompt` 其实支持 signal→`session/cancel`，但上层没有接；实测 DSH 0.3.0-rc.3 的 cancel 不停止后代 | 用户和 TaskExecutor 不能按同一语义取消；更不能宣称取消覆盖子树 | EQ-08 |
| G-07 | `AgentTurnUsage` 没有 scope / 成本 / 来源字段；服务只按 token 字段归一，`cachedReadTokens` 映射；DSH 实测 ACP 只给根 `usage_update {used,size}`，无全树 token | 没有 scope 的用量不可比较；根上下文占用可能被误当全树 token/预算依据 | EQ-07 |
| G-08 | `dsh-acp-client.ts:789` / `:831` 有 `runtimeId === 'cli_dsh'` 的模型 tuple、effort 分支；`resolveDshModelValue` 是 DSH 方言；ACP 客户端只注册 `cli_dsh`/`cli_mcode` 两个 profile，无法发现任意 ACP Agent | 协议已经部分共用，但“新增一个 ACP Agent”仍需按 Provider 写分支；Dsh 方言泄漏到通用客户端 | EQ-02；§4.1 |
| G-09 | HC-16 能力记录目前只有 `supportsWorkspace`、`nativeToolIsolation` 两个字段，默认注册表只有已验证的 Codex 记录；其他 Runtime 工作区资格默认 fail-closed | 门禁方向正确但太窄，其他能力（取消、用量、MCP 等）没有同等证据制度；反过来也不能因 DSH 是内置就给它特殊待遇 | EQ-03、EQ-05 |
| G-10 | `mcpServers` 已能传到 ACP 驱动，但配置由调用方构造，`AgentSessionService`/`TaskExecutor` 尚无宿主工具面、每 Run 授权；WorkerScope 资源租约没有被 `agent-session` 引用 | Agent 还没在同一套宿主资源授权下接业务工具；会按执行路径形成“有工具的特权 Agent” | EQ-05 |
| G-11 | `RuntimeInfo.source` 能看到 bundled/external（设置页），但会话输入舱的 `SessionRuntimePicker` 是静态列表，只有 `cli_dsh` 一个条目，不显示来源；来源是解析器的隐式选择 | 来源对用户不可见、不可选择用于不同目的；同时来源本来也不该成为业务能力 | EQ-12（显示从属）、EQ-02 |
| G-12 | 内置 DSH 的独立 `DSH_HOME` 没有产品级凭据供给；`buildBundledDshEnv` 会剔除宿主 `DEEPSEEK_API_KEY`；验收时是手工复制凭据 | 内置 DSH 无法仅靠应用配置登录；若为了内置给它特殊权限，就会破坏平等；应统一凭据供给，而不是绕过门禁 | EQ-05、EQ-11 |

> 这些是**契约层差距**，不是“给 DSH 加一个功能”的清单。修复时应先在共享契约/测试中生效，再让 DSH、mcode、Codex、ZCode 与后续 CLI Agent 逐一实现。

## 3. 规范要求（Normative）

### EQ-01 “公民”身份与单一入口（MUST）

1. 应用层（Manager/Planner、TaskExecutor、预算/审批、验收、UI 的操作语义）**只**面对统一的业务执行契约；不得按协议（ACP/App Server/CLI）或来源（bundled/external）选择不同的业务规则。
2. 每个 Agent 执行都必须以同一个 Run 为权威：固定的任务契约、输入版本、授权快照、预算、幂等键与结果登记。会话（Session）是可选/可替换的执行上下文，不是授权的来源。
3. 结构化一次性执行（structured_once）与原生会话执行（native_session）是两种**执行方式**，不是两个等级。选择哪种方式只能基于任务要求与已验证能力（例如“需要原生工具循环”或“只需受限 JSON”），不能基于“哪个 Agent 是内置/主推”。
4. 实现上允许在现有 `TaskExecutor` 前提取一个薄的宿主端口（下称 **Agent Execution Port**，名字可调）；它负责把 request 交给合适的现有 driver，并返回统一结果。**不新增协议适配器框架、不复制 SessionManager。**
5. `runtimeId` 的合法用途仅限：绑定/模型目录、driver 工厂选择、启动/凭据解析、能力记录查找、日志与审计。**禁止**用 `runtimeId === 'xxx'` 决定授权、审批、预算额度、取消承诺或验收结果。

### EQ-02 协议与来源对业务不可见（MUST）

1. 协议差异必须收敛在 driver/方言内：模型值格式（DSH 的 provider/model tuple）、effort 选项、启动参数、会话/线程的 wire 语义、事件到 `AgentDriverEvent` 的映射。上层只看归一事件和 capability。
2. `source`（bundled/external）只属于解析/启动/审计：不得作为调度优先级、权限、信任等级、预算资格或验收条件。内置 DSH 与外置 DSH 在相同版本、相同凭据、相同授权下必须得到相同决策（除了审计记录的来源不同）。
3. 新增任何 ACP Agent 时 SHOULD 只需增加 Provider/启动配置/方言适配与能力验证，不改 TaskExecutor/Planner/授权/验收分支。若做不到，先记录为 dialect 缺口，不得在业务层加 `if`。
4. 文档/UI 可以显示来源徽标与协议信息，但应标为“诊断/来源”，不得暗示权限或优先级。

### EQ-03 能力是唯一准入货币（MUST）

1. 每个 Runtime/适配器版本/配置必须给出**版本化能力描述**，并与宿主验证记录、实际主机观测区分开：`claimed`（自报/静态）≠ `verified`（宿主实测/证明）。
2. 只有 `verified` 的能力能用于任务分派、授予资源、或对用户显示为可用。缺失、失败、过期、指纹不符或冲突 → fail-closed（沿用 HC-16 的观察/记录模式）。
3. 初始能力键至少覆盖：`structured_output`、`native_session`、`session.resume`、`events.stream`、`cancel.turn`、`cancel.descendants`、`usage.turn`、`usage.tree`、`usage.cost`、`mcp.stdio`、`mcp.http`、`tools.workspace`（+隔离模式）、`attachments.image`。值为未验证/不支持时明确不可用，不能默认。
4. 内置 DSH 不因来源获得任何能力。DSH 当前 `session/cancel` 只停根、`usage` 只有根上下文 → 不能声明 `cancel.descendants`、`usage.tree`；除非实测修复并更新验证记录。
5. 能力不同是被允许的：任务可按能力匹配候选；匹配不到时候选为空/需人工，不应悄悄降低任务的安全或验收要求。

### EQ-04 统一执行请求 / 观察 / 结果（MUST）

应用层交给执行入口的语义至少包括（复用现有 `TaskExecution`、`AgentRun`、`WorkerScope`、`OutputSpec`，实现时不必逐字段同名）：

| 语义 | 必须由宿主确定 | 不得来自 Agent 自报 |
|---|---|---|
| 身份 | `runId`、`projectId`、`taskId`、工单/基线版本、输入版本 | project/order/worker 的“自述” |
| 目标 | objective、约束、验收条件引用、输入引用 | 模型自行扩大范围 |
| 权限 | 有效 Grant / allowed origins / 工具集、每会话 capability token | “我是内置 Agent”或 prompt 中的授权 |
| 预算 | Run/WorkerScope 的额度与计量口径（含未知值策略） | Agent 自报的消耗/花费 |
| 环境 | workDir、workspace 隔离、可写范围、MCP 配置 | 模型生成的路径/服务器 |
| 交付 | `expectedOutputs`、必需项、验证方式 | 最终文本自称“已完成” |

执行结果 MUST 至少区分：`stopReason` / 真实状态、可直接展示的文本、归一 usage（带 scope/来源/未知值）、产物与证据引用、实际所用驱动/版本/来源（审计）。`agent_run` 的业务状态（成功/失败/取消/未知/待核验）只由宿主根据生命周期事实推进；**Agent 执行结束 ≠ 工单验收通过。**

### EQ-05 资源与授权通过宿主（MUST）

1. 所有 Agent（内置/外置、ACP/CLI/App Server）取得资源都走同一套宿主 Grant / WorkerScope / 资源 Lease；Agent 身份（runtimeId、source）不构成授权依据。`WorkerScope` 已有 `orderId/taskId/runId/workspaceDir/inputVersion/inputHash/budget/usage` 和带 token/fence/TTL 的 `WorkerResourceLease`，应作为唯一资源账本复用。
2. 每次有副作用或读敏感资源的调用，执行前重新核对授权范围、版本、有效期、撤销版本。授权过期、撤销、Run 结束之后不得继续；不得缓存为永久许可。
3. Workspace、Browser、Artifact/Evidence、账号凭据、发布/付款等分别由现有专用边界控制；**Agent 进程自身拥有的原生能力（shell/文件/网络/插件）也必须有验证过的隔离或权限边界**（HC-09/HC-16）。内置不豁免；未证明隔离的 Agent 只能进入受限模式或不准入。
4. MCP 工具必须绑定宿主签发的 Run/Task/project 与工具集。`mcpServers` 只是 transport 参数，不是授权；不能在 `AgentSessionService` 中“默认给所有会话注入工具”。
5. 凭据属于宿主/运行环境，不属于 Agent 权限。内置 DSH 的独立 `DSH_HOME` 需要与外部 DSH 同等的正式凭据供给（安全存储/显式配置）；不能因它使用空 `DSH_HOME` 就授予额外权限或静默使用外部凭据/版本。DeepSeek API Key 需要明确入口时，应走已有 Secrets 机制，而不是传给所有子进程。

### EQ-06 权限请求只批准具体动作（MUST）

1. 权限决策 MUST 绑定 `runId` + 请求/动作摘要 + 资源引用 + 有效期/撤销版本，而不是绑定 UI 的 `surface`。`surface` 只决定展示位置。
2. 禁止现有的“`bot` 会话的权限请求一律取消、`panel` 才人工审批”作为业务策略；所有入口共享同一个宿主裁决接口：已由 Grant 覆盖的动作直接允许；未覆盖的动作按 Run 的策略转人工审批或拒绝。
3. 默认拒绝；超时、Run 已结束、撤销、权限版本变化、动作范围扩大都不能继续。人工批准只批准这一次具体动作，不自动扩权；会话结束后批准失效。
4. 现有 ACP `session/request_permission` 只携带标题/toolCallId/options，不足以绑定真实动作；归一化权限请求至少补充宿主可验证的 run/action/resource 引用和操作摘要，并由 driver 映射到具体协议的 response。
5. 审批与拒绝都要进同一事件/审计流；任何协议（包括未来 CLI Agent）都通过同一接口取得决定。

### EQ-07 同一本预算，同一套用量口径（MUST）

1. 预算属于 Run/WorkerScope，不属于 Session 或 Agent。所有 Agent 都按相同规则预留、记账、阻断和退款；成本未知保持 `null`，不能记 0。
2. 用量记录 MUST 带 scope（至少 `turn` / `session_root` / `tree`）、来源（runtime 报告/宿主测量/估计）和成本可知性；父/子/重试不得重复计费，跨重试累计属于同一 Run/Scope。
3. 任务若要求“树级/全树用量或成本硬预算”，仅有根回合用量或上下文占用的 Runtime 不合格。DSH 0.3.0-rc.3 的 ACP `usage_update {used,size}` 只是根上下文占用，不能冒充全树 usage；必须找官方 SDK/插件或明确以宿主受控方式补充并验证。
4. 没有可信用量时只能进入明确受限的试验任务并标记未知；不能承诺生产级预算，也不能因为 DSH 内部会调度子代理而假定树级用量自动可得。

### EQ-08 取消与关闭有真实、可验证的语义（MUST）

1. 统一入口 MUST 提供取消（至少按 Run/turn；如能力允许按 tree）。`AgentSessionService.send`/IPC 目前没有 cancel/signal 入口，应补上，复用 driver 已有的 `signal` 通道（ACP 已有 `session/cancel`）。
2. 每个 driver 必须报告其 `cancelScope` 的**真实效果**；`stopReason=cancelled` 只证明根回合结算，不等于子树停止。实测 DSH 0.3.0-rc.3 的 `session/cancel` 只停根，`session/close` 才释放后代；因此该版本不得声明 `cancel.descendants`。
3. 若业务要求子树停止，只能在验证过的路径上执行：例如 `session/close`（语义是关闭整个根会话，需评估对续聊/其他 Run 的影响）或宿主按进程树兜底；不允许只发通知就报成功。DSH-06/AT-08 保持未通过直到真实证据。
4. 取消、超时、断连、失败必须区分；未知副作用保持 unknown/待对账，不自动重放非幂等副作用。`close`（释放/结束会话）不等于取消一次 turn。
5. 任何能力未验证的“取消”按钮/API 不得展示为覆盖全树；UI 文案和审计必须反映实际范围。

### EQ-09 Session、Run、工单生命周期的边界（MUST）

1. **Run 是授权与计费单位；Session 是上下文容器；WorkOrder 验收是经营结果单位。** 三者不得互相替代；`stopReason=end_turn`、最终文本、原生 Session 恢复成功都不能推进业务成功/验收。
2. `agent_runs` 与 `agent_sessions` MUST 有显式、可查询的关联（例如 `run_session_links` 或添加 runId/sessionId 的列，具体迁移由实施决定）；同一 Session 被多个 Run 使用须有明确的 owner/scope 与输入版本/配置指纹校验；不能像当前 `open()` 一样仅凭 project+role+runtime+surface 复用到别的任务。
3. TaskExecutor 原生会话委派 MUST 先在同一 Run 下记录其根 Session；业务任务与交互式 panel/bot 的 Session 分开记录用途。新增用途/归属键需要迁移与旧数据兼容。
4. Resume 只恢复原生对话上下文，不恢复业务副作用或预算；新 Run 恢复旧 Session 时必须检查输入版本、授权、配置指纹、工作目录与上次已执行动作。resume 失败不得在业务路径悄悄 fallback 成新会话当成功；必须显式记录 `native_session_replaced` 并让上层决定是否重新授权。
5. Run 结束/取消/失败/完成后撤销临时 Grant/Lease 并结束对应权限；Session 可保留以便续聊，但不携带过期授权。关闭 Session 不得改变已登记的产物/验收。
6. 重试、取消、幂等、检查点、预算继续复用现有 `agent_runs`/Worker Checkpoint/成本记录，不因新增 Session 关系重写另一套账本。

### EQ-10 事件、证据、验收同形（MUST）

1. 所有 Agent 的驱动事件归一为同一组 `AgentDriverEvent`（text/thought/tool/plan/usage/permission/turn-end/closed/status），并显式关联 `runId`（及能取得的 turn/session）；未知事件可透传但不影响关键判断。原始协议细节留在 driver 日志/审计中。
2. 工具调用、长任务、子 Agent 的完成状态都只是观察证据；**验收只读取现有 WorkOrder 的验收标准、经宿主校验的交付物和证据**。伪造/自述成功、只报 stopReason、只有 Session 恢复成功，都不能通过验收（AT-11）。
3. 所有 Runtime 使用同一 Artifact/Evidence 登记、版本、哈希与验收链：Agent 自报的路径/大小/成功状态不是证据；必需交付缺失则失败/待补，不是成功。
4. 同一失败/成功/取消在不同 UI（panel、bot、执行面板）按相同语义展示；日志/审计保留 driver/version/source 以排障，不用来源代替证据。

### EQ-11 无静默换人、无静默换版本（MUST）

1. 用户/任务绑定了 Runtime、版本、来源或模型后，启动失败、能力不足、凭据缺失必须显式失败或请求重选；**不得**自动从内置切到外部、从某个版本切到另一个版本、从 ACP 切到 CLI 而仍标记同一 Run 成功。
2. 仅用户明确选择或既有明示策略允许的 fallback 才可换来源/模型；换后须记 notice、重做能力/授权检查，必要时重新批准；结果归属与日志显示真实来源。
3. DSH 当前的 `session/resume` 失败回退新会话只适用于交互聊天；业务 Run 必须由上层基于 Checkpoint 重新决定。内置 DSH 的第一次 `--version` 探测超时已按 fail-closed 处理（见 Stage A 验收），启动失败同样不得换外部版本顶替。

### EQ-12 UI 与审计：来源可见，但不排行（MUST）

1. 运行时选择器按能力过滤并解释不可用原因（缺凭据/缺能力/未验证），不以“内置”“主推”做等级排序。来源徽标可以显示在设置/审计卡，但会话选择器不需要用来源区分业务资格。
2. 所有 Agent 在对话/任务/资源授权中使用相同的操作流程和错误文案；不出现“因为它是 DSH/内置所以自动允许”的文案或代码路径。
3. 未取得能力证据、或不支持的能力按钮/承诺必须禁用并说明原因；不能默认打开后失败。

## 4. 最小接口建议（实施语义，名字可调）

> 以下是本 SPEC 的落地形状，不强制照抄类型名；语义不得丢。实施时优先修改 `src/shared` 契约，再改 host 与 driver，并让相同测试覆盖多个 Runtime。

### 4.1 能力护照

在现有 `RuntimeAdapterCapabilityRecord` 的“版本 + 适配器指纹 + 观测 + 验证记录”模式上扩展（不要把静态 `RuntimeInfo` 标记直接当证明）：

```ts
type AgentCapabilityKey =
  | 'structured_output' | 'native_session' | 'session.resume' | 'events.stream'
  | 'cancel.turn' | 'cancel.descendants'
  | 'usage.turn' | 'usage.tree' | 'usage.cost'
  | 'mcp.stdio' | 'mcp.http'
  | 'tools.workspace' | 'attachments.image'

interface AgentCapabilityClaim {
  key: AgentCapabilityKey
  state: 'verified' | 'unverified' | 'unsupported'
  evidenceRef?: string   // host 可核对的实测/验证记录
  scope?: string         // 如 usage 的 tree/session_root、隔离模式等
}
```

- 每个 `(runtimeId, adapterVersion, os, configDigest)` 的验证记录由宿主写入；`AgentCapabilityClaim` 不能来自 prompt/模型/任务文本。
- `AgentSessionHandle.capabilities` 从两个 boolean 扩展为这个快照（或服务侧可查询的等价物）。`RuntimeInfo` 继续做“命令存在/版本/来源”的探测视图，**不用于授权**。

### 4.2 统一执行请求 / 结果

TaskExecutor 只组装一个“对公民的请求”（字段沿用现有契约）；不直接调具体 Runtime：

```text
AgentExecutionRequest
  runId, projectId, taskId, orderId?, baselineVersion?
  executionLane: 'structured_once' | 'native_session'  // 不与既有 TaskExecution.mode / runtimeMode 混用
  objective, prompt, inputRefs, expectedOutputs, acceptanceCriteriaRefs
  workDir, inputVersion, configurationFingerprint
  budgetRef, grantRef, permissionPolicyRef, idempotencyKey
  capabilityRequirements: AgentCapabilityKey[]
```

- Host 先按 RoleBinding 选候选 Provider，再以**能力交集**、预算、授权、可用性过滤；过滤/不能分派的原因要记录。
- 通过后由现有 Driver/`runStructuredCli` 具体执行；任何路径都在同一个 `runId` 下记预算、用量、产物与证据。
- `AgentSession` 表新增显式归属字段或旁表（见 EQ-09）；`agent_runs` 可通过外键/关联表指向根 Session；`AgentSessionService.open` 的复用必须带 Run/Task 归属或明确 `surface` 用途，不能跨任务复用。

### 4.3 权限 / 取消 / 用量事件

- 权限请求归一为 `{ runId, requestId, actionDigest, resourceRefs, summary, options }`，由宿主 `PermissionPolicy` 解析；`surface` 不传给它作为策略。
- `AgentSessionService` 增加 `cancel(runId | sessionId+turnId, scope)`（并有 IPC/API），把 signal 传给现有 driver；`cancelScope` 决定可承诺范围。DSH 0.3.0-rc.3 只能按实测声明。
- `AgentTurnUsage` 变为带 scope/source/complete 的报告；每次写入预算账本前先确认该 scope 由谁测量。

## 5. 验收用例（必须至少覆盖）

> 可以用 mock 驱动测协议中立的规则；涉及 DSH 真实运行时行为的用例必须用真实 DSH 版本并记录版本/来源，不得用 mock 代替。

| ID | 用例 | 通过证据 |
|---|---|---|
| EA-01 | 来源中立：同一 DSH 0.3.0-rc.3、同一凭据/授权，内置与外置 source 下同一动作得到相同 allow/deny/预算/验收结果，只有审计 source 不同 | 对照运行 + 审计记录 |
| EA-02 | 协议中立：以相同 TaskExecution 分别驱动 ACP（DSH/mcode）、App Server（Codex）、CLI Resume（ZCode）、structured CLI（Claude/agy）中的可用者，Run/事件/授权/验收路径一致；业务层无 `runtimeId`/protocol/source 分支 | 静态检查 + 跨驱动测试（可 mock 协议；真实运行另记） |
| EA-03 | 能力门禁：DSH 在 `tools.workspace` 未验证（HC-09/HC-16）时不能执行需要受控工作区的任务；补验证记录对两类 source 同样生效；无内置例外 | HC-16 记录/拒绝原因 |
| EA-04 | Run 级授权：Run A 的批准不能用于 Run B 或换 `surface`；撤销/过期/Run结束后再访问被拒；审批超时拒绝 | 权限/授权测试 + 审计 |
| EA-05 | 预算/用量：未知成本保持 null；父/子/重试不重复计；DSH 无 `usage.tree` 时不能进入要求全树硬预算的任务，只有根上下文时明确标部分/不可用 | 账本、usage 报告、任务阻断记录 |
| EA-06 | 取消：DSH 0.3.0-rc.3 的 `session/cancel` 结果只证明根 turn；要求子树停止的任务必须失败/待修复，直到真实子会话全部结束；`session/close` 的语义另行证明 | 真实 DSH 验收日志（DSH-02 已知失败基线） |
| EA-07 | Session/Run 分离：原生 Session resume 成功不使 Run 成功/验收通过；重启后不自动重放副作用；同一幂等键重试不重复扣费；关闭 Session 不影响已登记产物验收 | 重启/幂等/恢复测试 |
| EA-08 | 交付与证据：任意协议返回的“已完成”文本不能通过工单验收；缺必需产物、错哈希或伪造成功均失败；同一验收规则对全部 Runtime 生效 | WorkOrder 验收回归 |
| EA-09 | 无静默换人/版本：选中的内置 runtime 启动失败或缺少能力时，不切换到外部/其他版本并报成功；若换，必须有用户/策略可见、重新授权和 notice | 失败分支测试 + 日志 |
| EA-10 | UI/审计：同一 Runtime 选择器只按能力给候选/禁用原因；source 只出现在审计卡；内置与外置在同能力和授权下的操作文案/规则一致 | 真机窗口或组件测试 + 截图 |

至少 EA-01、03、04、05、06、07、08 在进入 B 阶段业务委派前必须通过。DSH-02 已经暴露的取消和全树用量失败，作为现有 blocker 计入，不得在验收表里被改写为通过。

## 6. 与 RFC 阶段的关系（不新增另一个 Runtime 框架）

| 现有任务 | 本 SPEC 对其约束 |
|---|---|
| DSH-01 / 内置启动 | 只影响来源/版本/凭据供给，不改变授权、能力与调度；启动失败按 EQ-11 显式处理 |
| DSH-02 / 原生 Subagent 验收 | 暴露真实取消与 usage 范围；据此填 `cancel.*`、`usage.*` 能力记录；不把 DSH 的特有能力当特权 |
| DSH-03 / 原生任务分派、Run↔Session | 必须按 EQ-01/04/09 建统一入口与关联；先解决 TaskExecutor 与 AgentSession 的两套路径，不写成 DSH 专属流程 |
| DSH-04 / 业务 MCP 与权限隔离 | 按 EQ-05/06 由宿主 Grant、WorkerScope/Lease 与统一权限接口签发；`mcpServers` 只是传参 |
| DSH-05 / 业务结果与全树用量 | 先定义 usage scope 与账本口径（EQ-07）；没有验证就标注不支持 |
| DSH-06 / 取消、恢复、未知结果 | 按 EQ-08/09 做统一 cancel API 与真实范围；DSH 需修好才能标通过 |
| DSH-07 / 异构 Agent 协作 | 才可基于同一公民契约做跨引擎共享；不先给某些 Agent 特权 |
| 后续新增 Agent | 只新增 Provider/启动/方言/能力验证；不新增业务层特例 |

**建议实施顺序（先契约、后适配）**：

1. P0：共享契约与能力护照（EQ-01/02/03/12 的静态边界）；把 `AgentSessionHandle.capabilities` 与 `RuntimeInfo` 分清；把现有 `runtimeId` 分支圈在 driver 内。
2. P0：Run↔Session 显式关联 + `AgentSessionService` 的 Run 上下文（EQ-04/09）；不让 TaskExecutor 直接调具体的 `runStructuredCli` 业务分支。
3. P0：统一取消（EQ-08）、权限（EQ-05/06）、用量 scope（EQ-07）接口与 IPC；先让 DSH 的已知缺口在能力表中如实为未验证。
4. P1：把 WorkerScope/Lease/MCP 工具面接到原生会话；按 EQ-05 验收权限/隔离；再完成 DSH-03/04 的真实纵向切片。
5. P1：扩展能力验证到 DSH/mcode/Codex/ZCode/Claude/agy；验证协议中立的 EA 用例。

## 7. 本 SPEC 的退出条件

本 SPEC 不是“DSH 内置提案”的继续加码。完成标志是：

- 任一 Runtime（无论 ACP/App Server/CLI、内置/外置）拿到同一张任务契约时，经过同一个授权、预算、取消、用量、证据、验收判定；它的接入方式只影响 driver 日志/能力验证结果；
- 没有运行时因为来源或协议拿到额外授权或优先权；没有能力未验证的运行时被默认为合格；
- DSH 已暴露的取消、全树用量、凭据供给和内建启动超时问题，按同一门禁列为 blocker 并逐项关闭或明确能力不支持；
- 规约本身成为回归测试与发布门禁的一部分，而不是只有设计文字。

## 8. 代码事实核对（2026-12-18，基于 6e685a4）

> 对 §2.1 的设施清单逐条复核仍然成立（`session-handle.ts`、`service.ts`、`driver-factory.ts`、`dsh-acp-client.ts`、`cli-runner.ts` 的 `runStructuredCli`/`runDshAcp`、`execution-contract.ts`、`runtime-adapter-capability.ts`、`worker-collaboration-contracts.ts`、`work_order_*` 表、`RuntimeInfo.source`、`mcpServers` 透传 new/resume/回退 new 均在）。§2.2 中以下条目已过时；未列出的 G-01 仍成立（`AGENT_SESSION_RUNTIMES` 仍只有 `cli_dsh/cli_mcode/cli_codex/cli_zcode`，`cli_claude`/`cli_agy` 仍无会话 attachment）。§5/§6/§7 为验收与流程要求，未逐条对照代码。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §2.2 G-02（行 67）；§3 EQ-06.2（行 132） | `service.ts` 只为非 `bot` 传 `onPermission`，`bot` 会话的权限请求按取消处理 | 已过时：所有 purpose/surface（panel/bot/task_run）统一走同一宿主授权裁决入口，不再按 surface 分叉 | `src/utility/agent-session/service.ts:1829-1832`（注释「REL-03: 所有 purpose/surface（panel/bot/task_run）统一走同一授权裁决入口」）；裁决在 `handleSessionPermission`（`service.ts:2374`） |
| §2.2 G-03（行 68） | `agent_sessions` 没有 task/run/order 归属；`agent_runs` 没有 session 关联 | 已过时：新增 `agent_session_run_links` 表（task/run/project 索引）与 `agent_sessions.purpose`（interactive/task_run）列；归属可经 `getAgentSessionRunLink` 查询 | `src/utility/db/schema.ts:1956-1982`（迁移 `agent_session_run_links_v37`）、`schema.ts:1963-1964`、`src/utility/db/agent-sessions.ts:298,348,356` |
| §2.2 G-04（行 69） | TaskExecutor 直接调用 `runStructuredCli`，没有把业务 Run 交到 `AgentSessionService` 的原生路径 | 已过时：native_session 原生路径已接入，TaskExecutor 注入 `agentSessions` 并把 `executeGenericAgentTask` 接到 `openForRun`/`send` | `src/utility/executor/task-executor.ts:1184-1200`（`...(options.agentSessions ? { agentSessions: ... } : {})`）、`src/utility/executor/generic-agent.ts:494-504,849-851`（`runtimeMode === 'native_session'` → `sessions.openForRun`） |
| §2.2 G-05（行 70） | `AgentSessionHandle.capabilities` 只有 `{ streams, structuredOutput }` | 已过时：旧两布尔字段保留，但已新增 `capabilityPassport`（EQ-03 能力护照）与 `supportsTurnCancel` 等可选能力声明 | `src/utility/agent-session/session-handle.ts:55`（旧 `capabilities`）、`session-handle.ts:61-67`（`capabilityPassport?`、`supportsTurnCancel?`） |
| §2.2 G-06（行 71）；§3 EQ-08.1（行 146） | `AgentSendOptions` 无 signal/cancel；IPC 无 agentSession cancel | 已过时：`AgentSendOptions` 已有 `runId`/`signal`；IPC 通道 `AGENT_SESSION_CANCEL_TURN` 与 preload `cancelTurn` API 已存在；服务有 `cancelTurn`/`cancelRun` | `src/utility/agent-session/service.ts:121-134`、`service.ts:993,1018`；`src/shared/ipc.ts:230`（`AGENT_SESSION_CANCEL_TURN: 'ade:agentSession:cancelTurn'`）、`ipc.ts:520`；`src/preload/index.ts:320` |
| §2.2 G-07（行 72） | `AgentTurnUsage` 没有 scope/成本/来源字段 | 已过时：已有 `source`/`coverage`/`costUsd`/`costStatus`/`contextOccupancy`（REL-07），未知成本保持 null | `src/shared/contracts.ts:789-810`（`interface AgentTurnUsage`） |
| §2.2 G-08（行 73） | `dsh-acp-client.ts:789` / `:831` 有 `runtimeId === 'cli_dsh'` 的模型 tuple、effort 分支 | DSH 方言分支仍存在但行号漂移：模型分支在 `:928-931`，effort 分支在 `:971`；原 `:789` 现在是凭据供给、`:831` 现在是 ACP 提前退出处理 | `src/utility/runtime/dsh-acp-client.ts:928-931`（`resolveDshModelValue`）、`dsh-acp-client.ts:971`（`if (this.runtimeId === 'cli_dsh')`） |
| §2.2 G-09（行 74） | HC-16 能力记录只有 `supportsWorkspace`、`nativeToolIsolation` 两个字段 | 已过时：`RuntimeAdapterCapabilities` 新增 `nativeSession` 字段；另有 EQ-03 能力护照体系（13 个能力键）；默认注册表仍只有 Codex 一条已验证记录 | `src/shared/runtime-adapter-capability.ts:30-39`（`nativeSession?: boolean`）、`runtime-adapter-capability.ts:176-178`、`src/shared/agent-capabilities.ts:25-40`（`AGENT_CAPABILITY_KEYS`） |
| §2.2 G-10（行 75） | `mcpServers` 配置由调用方构造，`AgentSessionService`/`TaskExecutor` 尚无宿主工具面 | 已过时：宿主已接管 MCP 配置——`buildSessionDriver` 为支持 MCP 的运行时签发宿主配置，`withHostMcpServers` 丢弃调用方传入的 `mcpServers`；仅 `cli_dsh`/`cli_mcode` 支持 | `src/utility/agent-session/service.ts:1940-1956`（`issueSessionConfig`）、`src/utility/agent-session/driver-factory.ts:33-52`（`sessionDriverSupportsAdeMcp`/`withHostMcpServers`） |
| §2.2 G-11（行 76） | `SessionRuntimePicker` 是静态列表，只有 `cli_dsh` 一个条目 | 已过时：现在是 `cli_dsh`/`cli_codex`/`cli_zcode`/`cli_mcode` 四个条目 | `src/renderer/src/components/agent-session/runtime-options.ts:11-36`（`AGENT_SESSION_RUNTIME_OPTIONS`）、`SessionRuntimePicker.tsx:121` |
| §2.2 G-12（行 77） | 内置 DSH 的独立 `DSH_HOME` 没有产品级凭据供给 | 已过时：已有产品级凭据供给——主进程安全配置按白名单下发 `DEEPSEEK_API_KEY`，内置与外置 DSH 共用同一供给规则（`buildBundledDshEnv` 白名单剔除宿主变量的部分仍成立） | `src/utility/runtime/dsh-credentials.ts:35-46`（`resolveDshProvisionedCredentials`）、`src/utility/runtime/dsh-acp-client.ts:783-789`（`mergeProvisionedDshCredentials`） |
| §3 EQ-09.2（行 155） | 不能像当前 `open()` 一样仅凭 project+role+runtime+surface 复用到别的任务 | 已过时：`open()` 复用判定已加 `purpose === 'interactive'` 过滤，task_run 会话只由 `openForRun` 的归属规则管理，不再被 `open()` 复用 | `src/utility/agent-session/service.ts:490-500`（`session.purpose === 'interactive'`）、`src/shared/contracts.ts:762-766`（`AgentSessionPurpose` 注释「不被 open() 复用」） |
