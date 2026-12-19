# TK-Money 内置 DSH 与目标导向 Agent 编排 RFC V0.1

- 日期：2026-12-17
- 状态：Proposed（待实施与验收）
- 项目：Oh-Agent-AI/tk-money
- 代码基线：`main@490f32cf12ca30cd395a26d0f5df8cfe9355fc8e`
- 文档用途：架构决策、Code Agent 实施任务、阶段性验收
- 相关规范：`docs/TK_MONEY_BROWSER_MULTI_TAB_RUNTIME_RFC_V0.3.md`、`docs/TK_MONEY_V1.4_R4_AA08_COLLABORATION_IMPLEMENTATION.md`、`docs/TK_MONEY_V1.4_R4_HC16_RUNTIME_FINGERPRINT_IMPLEMENTATION.md`
- 修订记录：2026-12-17 将基线从 `071f725` 更新到 `490f32c`，补齐 ACP/MCP 的静态核对事实，并吸收原独立的最小切片草稿；该草稿已删除，**本文是该主题唯一主 RFC**。同日 DSH-02 真实验收完成，取消与全树用量结论已按实测回填 §1.2 / §4.4。

## 0. 决策摘要

TK-Money 定位为面向目标达成的 Agent 项目经营系统，而不是新的通用 Agent 引擎。内置完整 DeepSeek Harness（DSH），同时保留现有第三方 Agent 接入。DSH 的原生 Agent Loop、Session、Subagent、Skills、工具调用、上下文管理及内部委派机制原则上不修改、不替代、不重复建设。

TK-Money 负责经营目标、项目、工单、业务任务、跨引擎资源协调、预算、审批、交付物与验收。DSH 负责具体执行及执行级蜂群的自主组织。**一个 TK-Money 业务任务可以委派给一个完整的 DSH Agent 团队；其内部 Subagent 不需要逐一映射为 TK-Money Task。**

首轮不引入新的 Agent Runtime Adapter、AgentHub、Browser Planner、Permission Manager 或蜂群调度器。优先扩展现有 ACP Client、Session Driver、Task Executor 与工具桥。现有 Generic Agent 及受控 Workspace Loop 保留兼容路径；只有能力等价并通过回归后，才评估收敛重复实现。

## 1. 现有代码基线与复用机会

2026-12-17 在本地工作树复核，核对时 main 为 `490f32c`；相对上一轮基线 `071f725` 只多 1 个 browser 上下文清理提交，ACP / Agent Session 相关行号已重核。以下为静态源码与官方包文档结论，未运行真实模型、未构建，不代表相关能力已完成生产验收。DSH ACP 行为对照本机安装的 `@deepseek-ai/dsh-acp@0.3.0-rc.3`（`README.zh.md`、`src/index.ts`、`src/mcp.ts`）；它只是本次核对对象，不是随包版本承诺。

| 当前代码 | 已有基础 | 本次处理 |
|---|---|---|
| `src/utility/runtime/dsh-acp-client.ts` | DSH/MiniMax Code ACP、多轮会话、事件、权限回调、取消、模型与 usage 解析 | 复用并补充内置启动配置、MCP 注入、任务执行所需的终态与恢复语义 |
| `src/utility/runtime/cli-detector.ts` | `cli_dsh` 检测；Windows 已安装 DSH 桌面版的 CLI 路径解析 | 增加 TK-Money 自带运行时的解析与版本探测；现有 `resolveBundledDsh` 实际检测外部桌面安装，不等于本应用内置 |
| `src/utility/runtime/cli-runner.ts` | `runStructuredCli` 可经 ACP 调用 DSH，Zod 校验最终 JSON | 保留现有结构化推理路径；不要用它作为完整原生蜂群的唯一入口 |
| `src/utility/agent-session/session-handle.ts` / `driver-factory.ts` | `AgentSessionHandle` 与统一 Driver 创建入口 | 优先复用，不另造 DSH 专属运行时框架 |
| `src/utility/agent-session/session-manager.ts` / `service.ts` | 会话复用、空闲回收、事件持久化、面板审批回调 | 评估复用任务会话生命周期；不将业务 Run 直接混入交互聊天会话 |
| `src/utility/executor/task-executor.ts` / `generic-agent.ts` | 业务执行、交付物、Run、Worker Scope、预算和 Checkpoint 集成 | 新增原生委派分支或最小扩展现有执行分派；复用外层生命周期和验收 |
| `src/shared/execution.ts` | 目前 runtimeMode 解析仅接受 inference/workspace | 若原生执行无法用现有契约准确表达，新增明确且向后兼容的 native_agent 模式；同步解析、UI、预览和运行时门禁 |
| `src/shared/runtime-adapter-capability.ts` | HC-16 能力证明；DSH workspace 未验证时 fail-closed（HC-09） | 保留门禁，不伪造 capability；原生路径也必须有经验证的隔离与工具授权能力 |
| `src/main/browser/browser-harness.ts` | 已有 Tab attach、controlEpoch、配额及租约校验等共享浏览器基础 | 复用已有实现和 V0.3 契约，不另建资源池 |
| `src/utility/db/browser-page-resource-lease.ts` | 已有浏览器页资源 claim/assert/release 及 Worker Scope 策略验证 | 复用 browser_page 租约语义；补齐 DSH 调用者可信归属与团队内部独占控制 |

关键源码定位（固定基线）：

- [ACP 创建/恢复，当前 mcpServers 为空](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/utility/runtime/dsh-acp-client.ts#L669-L700)
- [ACP 启动环境](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/utility/runtime/dsh-acp-client.ts#L600-L622)
- [现有 DSH 检测](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/utility/runtime/cli-detector.ts#L374-L420)
- [结构化 DSH 调用](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/utility/runtime/cli-runner.ts#L1183-L1224)
- [HC-09/HC-16 门禁](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/shared/runtime-adapter-capability.ts#L328-L337)
- [共享浏览器租约](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/src/utility/db/browser-page-resource-lease.ts)

### 1.1 补充核对（2026-12-17，`490f32c`）

- `DshAcpSessionOptions` 目前没有 `mcpServers` 字段；`session/new`（672 行）与 `session/resume`（678 行）都把 `mcpServers` 写死为 `[]`。现有 `dsh-acp.test.ts` / `mcode-acp.test.ts` 没有覆盖非空 MCP 列表。
- `AgentSessionSurface` 只有 `'bot' | 'panel'`（`shared/contracts.ts:746`）；`service.ts:679` 的权限回调在 `surface === 'bot'` 时不传，`bot` 的权限请求按取消处理。
- `agent_sessions` 没有 `work_order_id` / `run_id`，`agent_runs` 没有 `session_id`；`service.ts:333` 起的 `open()` 只按 `projectId + agentRole + runtimeId + surface + status === 'active'` 复用。两个不同工单或 Run 会撞到同一个活动会话。DSH-03 必须先补宿主推导的 Task/Run → Session 归属与复用键。
- `driver-factory.ts:10` 的 `SESSION_DRIVER_RUNTIMES` 只有 `cli_dsh` / `cli_mcode` / `cli_codex`；`cli_zcode` 由 `AgentSessionService` 单独调用 `CliResumeSession`（`service.ts:699` 起），不在工厂里。ACP 驱动也仍有 `cli_dsh` 专属的模型 tuple 与 effort 分支（`dsh-acp-client.ts:712`、`:754`），改名不等于去掉这些差异。
- `cli-detector.ts:374` 的 `resolveBundledDsh()` 只适用于 Windows，查的是本机安装的 DeepSeek Harness 桌面目录（`%LOCALAPPDATA%\Programs\DeepSeek Harness` 与 `%ProgramFiles%\DeepSeek Harness`），使用那个安装的 Electron 可执行文件 + `app.asar` 里的 `dsh-desktop-host/lib/cli.js`；找不到才走 PATH / npm。它不是 TK-Money 自带的运行时。
- 仓库内没有 MCP server 实现；`docs/agent-session-rollout-design.md` §5 的 `src/utility/mcp-server/` 还只是第二期计划。因此「注入 MCP」除传参外，还包括宿主工具面、每会话授权、工具实现与失败语义。

### 1.2 DSH ACP 0.3.0-rc.3 的静态线索（非验收）

本机安装包的 README 与源码提供以下约定，实施时按锁定版本复核，仍以真实验收为准：

- `initialize` 公布 `mcpCapabilities: { http: true }` 与 `sessionCapabilities: { close, list, resume }`（`dsh-acp/src/index.ts:183-192`）。
- `session/new` 支持 stdio 与 Streamable HTTP MCP，且只支持这两种；stdio 的 `command` 必须是绝对路径，`env` 是 `{ name, value }[]` 条目，服务器名会被规范化并拒绝重复（`dsh-acp/src/mcp.ts:36-73`、`:110-122`）。MCP 客户端用 `failOnStartupError: true`，挂载失败会使会话创建/恢复失败。
- `session/resume` 从**本次请求**取 `mcpServers`（源码 `params.mcpServers ?? []`，`index.ts:259-266`），不会沿用上次声明；它只返回 `configOptions`，没有 `sessionId`（现有客户端 670-700 行已按这个形状处理）。
- `session/prompt` 在根 Agent 与全部后代完成、且有序更新交付完后才结算；`session/close` 会释放后代（`dsh-acp/README.zh.md` 的「协议约定」）。**实测纠正（2026-12-17，DSH-02）：README 所说「取消会停止调用时已有的根 Agent 及其后代」在 0.3.0-rc.3 不成立——`session/cancel` 只让根 turn 以 cancelled 结算，两个子会话在 4.5 秒后仍未结束，直到 `session/close` 才被中止。** `dsh-base` 的 profile 组合里已装载 `subagent`、`subagent_fork` 工具与 `subagent-spawn-in-process` / `subagent-fork-in-process` 后端（`dsh-acp-app` 基于 `dsh-base`）。
- 实测还确认：ACP 的 `usage_update` 只有根会话的 `{ used, size }`，`session/prompt` 响应没有 usage 字段，**不覆盖整棵子 Agent 树**。详见 `docs/TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md`。仍待真实验证的有工具可见性、子代理权限请求是否上行等；不能用 mock 或 README 代替。

## 2. 产品与架构边界

```mermaid
flowchart TD
  CEO[CEO / 目标与审批] --> M[Manager / Project / Work Order]
  M --> S[现有 Scheduler / Task / Run]
  S --> A[现有 Session Driver 与执行分派]
  A --> D[内置完整 DSH Primary Agent]
  D --> D1[原生 Subagent A]
  D --> D2[原生 Subagent B]
  A --> E[外部 Codex / Claude / ACP Agent]
  D --> T[受控业务 MCP / 宿主工具]
  D1 --> T
  D2 --> T
  E --> T
  T --> R[Browser / Workspace / Artifact / Resource Lease]
  D --> O[交付物 / usage / 终态]
  E --> O
  R --> O
  O --> V[Evidence / Work Order Acceptance]
  V --> M
```

| 责任 | TK-Money | DSH / 外部执行引擎 |
|---|---|---|
| 经营级规划 | 定义目标、预算、验收标准、工单与必要业务依赖 | 根据工单提出执行方案 |
| 执行级规划 | 不逐步控制内部推理和委派 | 原生 Loop、Subagent、工具选择与执行 |
| 状态 | Project、WorkOrder、Task、Run、审批、业务结果 | 原生 Session、turn、子会话与内部事件 |
| 权限 | 项目、业务资源、预算及敏感操作边界 | 在被授权的环境内自主执行 |
| 成果 | 登记、校验、验收、推进目标 | 提交交付物和执行证据 |

原则：一个 Work Order 可以有多个具有业务意义的 Task；每个 Task Run 可以由一个 DSH 根会话及其子 Agent 团队完成。不要把整份 Work Order 强制压成一个会话，也不要把每个内部 subagent 强制拆成工单。Manager 根据业务需要决定任务粒度；DSH 决定内部执行粒度。

## 3. ADR：保持原生 DSH 完整性

- ADR-01：内置 DSH 与外部 DSH 是同一种引擎的不同安装来源；优先保留 `cli_dsh` 标识，不另造产品级 Agent 类型。
- ADR-02：DSH 官方包固定版本并随应用分发；不依赖用户预先安装 DSH 桌面版或全局 npm 包。第一阶段支持实际开发平台，其他平台在发布前完成验证。
- ADR-03：优先复用已有 ACP；仅当原生能力缺失于该协议（例如树级 usage、取消、子会话事件）时，评估官方 SDK/公开插件 API 的最小补充。不要在首轮同时建设两套完整驱动。
- ADR-04：默认保留原生 Subagent 的正常委派机制，不 fork、不将每个 child 改写为 TK-Money Worker。验证父任务权限可传递且不可扩大；不能证明安全边界时，拒绝该任务的受控生产模式，而非伪称已支持。
- ADR-05：完整原生执行路径不套用 TK-Money 的逐轮 Workspace Agent Loop；两者并存且语义明确。
- ADR-06：Session 可恢复，但 Session 恢复不等于业务副作用已恢复或已完成。TK-Money 保留业务 Checkpoint、幂等键与未知结果对账。
- ADR-07：共享浏览器资源遵循现有 Browser RFC V0.3；资源与 Worker 解耦，授权、租约与真实调用身份仍受宿主验证。
- ADR-08：目标达成必须由现有业务验收体系判断，不能以 DSH 的最终文本、stopReason 或子 Agent 完成状态代替验收。

## 4. 最小集成设计

### 4.1 内置发行与启动

固定一份实际验证过的官方 DSH 版本及依赖锁文件，记录来源、版本、包哈希、许可证及第三方 notices。不要使用浮动 latest。打包方式根据当前 Electron 构建工具确认，不能假设已有安装包 extraResources 配置。Node/DSH CLI 的运行兼容性、asar 内外路径、平台架构和可执行权限均需在安装后的应用中验证。

推荐解析顺序：显式用户配置的来源 > TK-Money 内置 DSH（默认） > 已安装外部 DSH（明确选择或显式 fallback）。禁止内置引擎启动失败时悄悄换到不同版本/不同数据目录的外部引擎。UI 展示来源、版本、模型和可用状态。

以下只是建议契约，不强制重命名现有类型：

```ts
type DshSource = 'bundled' | 'external'
interface ResolvedDshRuntime {
  source: DshSource
  version: string
  command: ResolvedCommand  // 复用已有类型
  profileFingerprint: string
}
```

内置 DSH 使用单独且受控的配置/数据目录；是否能通过官方配置实现隔离，以锁定版本的实测为准。凭据从现有安全存储或用户明确配置获取，不将所有宿主环境变量、数据库路径或敏感 Token 无条件继承给 Agent。版本升级不破坏旧 Session；不承诺跨不兼容版本直接恢复。

### 4.2 原生任务委派与会话复用

现有 `DshAcpSession` 已实现进程启动、initialize、session/new、session/resume、prompt、cancel、close；现有 Driver Factory 提供统一入口。

业务任务应直接委派给原生 Session，而非每轮将 DSH 当作 JSON 生成器再驱动外层工具循环。现有结构化 Planner 与 inference 路径可以继续使用 `runStructuredCli`。原生任务的最终交付依旧接受 schema/文件验证，但中间原生事件与工具调用不受每轮结构化 JSON 输出约束。

建议最小路径：Task Executor 原生分派 → 现有 Session Driver → DSH 根会话 → 原生 Subagent → 收集交付物 → 现有登记与验收。先确认现有 session service 能否安全复用；若 UI 会话与业务 Run 生命周期不同，只补一个薄业务调用层，禁止复制整套 Session Manager。

任务会话归属必须从宿主 Task/Run 推导。不得将同一 Agent Session 同时用于不同项目的任务；新 Run 恢复旧 Session 时，须检查输入版本、授权、配置指纹、工作目录与上次已执行动作。

按 `490f32c` 的核对（§1.1），现有 `AgentSessionService` 的复用键只有 `projectId + agentRole + runtimeId + surface + status`，`agent_sessions` 也没有 Task/Run 归属。因此 DSH-03 要先补「宿主 Task/Run → Session」的显式归属与复用键（含迁移），不能直接把工单 ID 塞进当前 `open()` 复用逻辑；面板聊天的 `surface`、空闲回收和权限语义也不能假定天然适用于业务 Run。任何早期纵向切片都必须按 **Task Run** 的粒度（一个低风险 Task Run 对应一个 DSH 根会话），不得把整张 Work Order 压成一个会话。

### 4.3 业务输入输出契约

最大限度复用现有 TaskExecution、AgentRun、Artifact 和 Work Order 类型，不要求重建数据库。以下为跨引擎语义示意：

```ts
interface NativeAgentTaskRequest {
  projectId: string
  taskId: string
  runId: string
  objective: string
  // 引用现有任务输入、Skill、交付要求和业务约束
  inputRefs: string[]
  deliverableSpecs: unknown[]  // 实施时引用现有类型
  acceptanceCriteriaRefs: string[]
  budgetRef: string
  authorizationRef: string
  nativeSessionId?: string
}

interface NativeAgentTaskObservation {
  runId: string
  nativeSessionId: string
  phase: 'running' | 'needs_human' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  artifactRefs: string[]
  evidenceRefs: string[]
  usage: { inputTokens?: number; outputTokens?: number; costUsd: number | null }
}
```

不要把 DSH 私有内部状态枚举硬编码成业务状态。事件保留原始类型及版本，业务状态只根据明确的生命周期事实推进。`completed` 表示执行完成，不能直接表示经营目标通过验收。

### 4.4 原生蜂群的观察与预算

原生 Subagent 不需要创建对应的 Task/WorkerScope/AgentRun 数据行。根会话关联现有业务 Run；如上游提供子会话 ID、父子关系、事件与用量，可在执行轨迹中展示并用于审计。

必须验证锁定版本在 ACP profile 中实际启用原生 Subagent，子 Agent 可以被创建、并发运行、反馈结果、接受取消。验证原生授权传播、MCP 继承、工具使用范围、树级并发限制。不要仅依赖官方文档宣称支持。

DSH-02 实测确认：`session/prompt` 等后代完成后才结算，`dsh-base` 装载了 subagent 工具；但 `session/cancel` **不**停止后代，`session/close` 才释放。验收证据见 `docs/TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md`。

预算由 TK-Money 管理整体上限，DSH 内部自主分配。确认 usage 是否涵盖整个子 Agent 树、是否包含缓存和不同模型、累计或增量口径；禁止父子重复计费。缺失成本记 null/unknown，不能记 0。若 ACP 只有根回合用量，优先查官方 SDK/插件能力；若无法实现硬限额，则只开放明确受限的试验任务，不能承诺生产级预算。现有 Worker 预算逻辑的预留与实际发生用量应保持分离。**2026-12-17 DSH-02 实测：ACP 的 `usage_update` 仅为根会话上下文占用（`used/size`），`session/prompt` 响应没有 usage 字段，子会话用量不通过 ACP 上报；不能把 `usage_update.used` 当全树 token 或成本口径。**

取消必须覆盖根执行及其子树，验证真实停止而非仅收到取消通知；失败/超时/断连保持 unknown 或 waiting 等真实状态。需要补充 kill/process-tree 兜底时，依据宿主进程所有权实施，不误杀用户外部 DSH。**实测（`0.3.0-rc.3`）：`session/cancel` 只停根；当前若要停住子树只能调用 `session/close`（会关闭整个根会话，是否满足任务取消语义需另行设计）或在宿主侧按进程树兜底。DSH-06 / AT-08 未通过，不得宣称取消覆盖子树。**

## 5. 业务 MCP、授权与资源协调

当前 ACP `session/new` 和 `session/resume` 均传 `mcpServers: []`。这是最直接的扩展点：通过现有客户端注入宿主签发的 MCP 配置，而不是让模型随意填写服务器地址或凭据。

注入实现要先给 `DshAcpSessionOptions` 增加由调用方构造的 `mcpServers`，并让 `session/new` 与 `session/resume` 从同一个构造器取同一份声明：按 §1.2，`session/resume` 只挂载**本次请求**里的声明，不传就等于恢复后没有工具；两条路径都要断言传入非空列表（mock 回归），并对 `failOnStartupError` 引起的会话创建/恢复失败显式落日志和报错。现有测试只覆盖空列表。

建议先暴露最小工具集：读取已授权输入、提交声明的交付物、登记证据、浏览器只读研究。按需求增加已批准的浏览器交互及业务系统工具。项目修改、发布、支付、删除、授权审批等高影响操作仍由现有 Guardrail/CEO Inbox 决定。

每次调用都必须绑定宿主可信的 project/task/run、工具身份与有效授权，不能相信模型自报的 projectId、workerId、scopeId 或角色。MCP 不是沙箱；原生 Shell、文件、网络、第三方插件、用户继承配置也必须接受经过验证的宿主隔离和权限约束。不得为快速接入而关闭 HC-09/HC-16，或将未验证 DSH 标记为支持安全 workspace。

ACP 的权限回调在现有一次性执行或 bot 路径默认 cancelled；面板已有人工审批入口。原生任务需要把权限请求关联 Run 与具体操作，并转交现有审批系统，审批超时/撤销/Run 结束后不得继续执行。审批只批准具体操作，不自动扩大 Grant。

### 5.1 浏览器：复用最新多 Tab 机制，不再设计新资源池

当前基线已存在 `browser_attach`、Tab 控制 epoch、`browser_page` 资源租约 claim/assert/release 等代码；以现有 V0.3 RFC 为权威兼容契约，实施前核对对应验收与实际缺口。

- Tab 属于现有 Work Order/协作 Context 或独立 Run Context，不属于某个 DSH 子 Agent。
- DSH 团队或外部 Agent 获取 Tab 控制权后才能操作；release 保留协作 Tab，close 才销毁。Run/协作终止、权限撤销和空闲回收按照现有 RFC 处理。
- 根 Run 的资源 Scope 不等于所有子 Agent 可同时使用同一 lease。必须有可信的调用身份/操作归属；若当前 MCP 无法区分子 Agent，按根团队共享信任边界处理，宿主串行化同一 Tab 的操作，且只在证明控制权隔离后开放多子 Agent 交互。不得伪造独立子 Agent 身份或将同一租约复制给多个并发控制者。
- 有可靠子调用身份时，复用现有资源租约与 controlEpoch 实施独占和接力；不强制生成新的业务 Task。内部执行身份的映射需先证明官方协议支持，再决定是否需要最小扩展。
- 接管后重新观察，旧 ref/fence 失效；不同项目、账号或授权边界不共享浏览器 Context。Cookie/Storage 的共享不能超出授权范围。
- screenshot/receipt 只是观察与动作证据；业务成功仍需独立核验。公开网站交互保持现有门禁，先通过受控测试环境。

## 6. 会话恢复、证据与验收

当前 `DshAcpSession.start()` 在 resume 失败时会 fallback 到新会话。这对聊天可用性合理，但业务恢复必须区分 resumed 与 new，不能把新 Session 误认成恢复了旧 Run。建议增加显式的恢复策略/返回结果（兼容原聊天行为），任务模式默认不得静默 fallback；必要时由 Manager 根据业务 Checkpoint 决定重新开始。

业务 Checkpoint 至少记录：目标与输入版本、引擎来源与版本、原生 Session ID、当前 Run 状态、已登记交付物、待审批与未知副作用。DSH 内部上下文由 DSH 管理，不重复保存完整内部推理历史。取消、崩溃、断连、恢复等状态变化须有证据，且不自动重复未知结果的非幂等操作。

交付物由现有 Artifact 校验和登记链路接收：文件限定授权目录、路径防逃逸、大小、格式、哈希及版本校验。模型不得自行宣称 evidence verified；页面信息须保留来源、时间和版本，关键业务指标由可验证来源或人工审核确认。Work Order Acceptance 必须使用现有标准检查目标达成，不能只看 DSH 是否结束。

## 7. 分阶段实施任务与 Gate

| 阶段 | 编号 | 任务 | 完成条件 |
|---|---|---|---|
| A：接入与完整性 | DSH-01 | 固定 DSH 版本、来源解析、启动配置与最小打包 | 干净环境无全局 DSH，仍可启动应用内 DSH；显示版本和来源 |
| A | DSH-02 | 复用 ACP Driver 验证原生会话与 Subagent | 真实模型在原生 ACP profile 中自主委派至少两个子 Agent，收回结果；记录实际事件和取消行为 |
| B：最小业务链路 | DSH-03 | 原生任务分派及 Run/Session 关联 | 真实 Work Order → Task → DSH → 交付 → Manager；没有重复 Workspace Loop 或伪造内部 Task |
| B | DSH-04 | 注入最小 MCP 与权限/隔离验证 | 根/子 Agent 合法工具可调用，未授权资源与敏感动作被拒，审批正确归属 |
| B | DSH-05 | 业务结果与全树用量 | Artifact/Evidence 校验，usage 口径有证据，失败/未知正确呈现 |
| C：可靠运行 | DSH-06 | 取消、恢复、未知结果对账、资源清理 | 真实根/子 Agent 取消与进程回收；恢复失败不静默重做；浏览器租约不泄漏 |
| C | DSH-07 | DSH + 外部 Agent 的项目级协作 | 两个引擎独立运行并共享获授权的产物或 Tab，既有隔离和 fence 均通过 |
| D：发布验证 | DSH-08 | 构建打包、跨平台回归、实际经营试点 | 安装包启动与升级兼容验证；真实经营工单验收，后续持续运行测试 |
| D | DSH-09 | 评估旧模块收敛 | 仅在能力等价与回归通过后，逐项决策保留/收敛/废弃，另开 ADR |

实施顺序 A → B → C → D。A 阶段可用现有已安装 DSH 先完成协议与原生蜂群 Spike，再补内置发行验证，降低阻塞。B 阶段优先本地只读/受控测试任务，C 后才讨论生产级开放。不要把所有阶段并行大改。

### 7.1 首轮最小切片（都是既有阶段的一部分，不新增阶段）

| 切片 | 范围 | 对应阶段 | 边界 |
|---|---|---|---|
| 内置 DSH 固定版本 | 随包固定版本、来源解析、独立配置/数据目录、版本可见；按 §4.1 不静默 fallback 到外部版本 | DSH-01 | 先拍板“随包分发”还是“明确复用已安装桌面版”；若是后者，验收与命名随之改，不能叫内置 |
| 原生 ACP / Subagent 真实验收 | 先用已安装的 `0.3.0-rc.3` 跑真实协议 Spike：父子委派、prompt 结算、取消、关闭、子代理权限上行与子树 usage 口径 | DSH-02 | 真实模型与官方运行时；mock 与 README 不算证据 |
| 只读 MCP 第一版与 ACP 注入 | 宿主 stdio MCP server 先提供个位数只读工具（项目概况、已确认基线与验收条件、关联任务、已有产物/证据）；每次调用绑定宿主 project/task/run 与授权；`session/new` 与 `session/resume` 传同一份声明 | DSH-04 的接入部分，不等于 DSH-04 完成 | 只向业务任务会话注入，不默认给 panel/bot；只读；不把 MCP 当沙箱，不越过 HC-09/HC-16 |
| Task/Run 原生分派最小链路 | TaskExecutor 增原生分派分支 → 现有 Session Driver → DSH 根会话；先从一个低风险 Task Run 开始；补宿主 Task/Run → Session 归属与复用键；成果走现有 Artifact/Evidence 登记与验收 | DSH-03（部分）、DSH-05 | 必须先过 A 阶段；按 Task Run 粒度，不把整张 Work Order 压成一个会话，不把内部 Subagent 映射成 Task |
| 审批与授权先行 | 首版不放行自动审批；权限请求关联 Run 与具体操作，转现有审批；超时、拒绝、撤销、Run 结束后不再继续 | DSH-04 / DSH-06 | AT-05/06/07 未过前不宣称隔离、权限或全树预算已可用 |

顺序仍遵守 A → B → C → D：先做 DSH-02 的真实 Spike（可用已安装 DSH），同时落地 DSH-01；A 门禁通过后才进入 DSH-03 的 Task/Run 分派与 DSH-04 的权限/隔离验证。只读 MCP 注入可作为 DSH-04 的接入预研，但不能越过证据门禁标记为完成。首个切片限定为只读、受控试验任务、人工审批；不宣称已有沙箱隔离、无人值守权限、全树硬预算或生产级能力。

## 8. 验收矩阵

| ID | 验收用例 | 可检查证据 |
|---|---|---|
| AT-01 | 无外部 DSH 的干净安装环境 | 版本、启动命令、来源、真实 Session 记录 |
| AT-02 | 原生 DSH 自主委派两个子 Agent | 官方运行时真实事件/日志，子结果进入根任务；无假模型替代 |
| AT-03 | 原生任务端到端 | Project/WorkOrder/Task/Run 链路、Session 关联、交付物哈希、验收记录 |
| AT-04 | 根/子 Agent MCP 权限正反测试 | 同一授权成功、跨项目/过期/无授权拒绝；凭据无泄漏 |
| AT-05 | 原生 Shell/文件/网络与插件隔离 | 真正的越权拒绝证据，而非仅 prompt 限制 |
| AT-06 | 权限审批与撤销 | 正确 Run/操作绑定、拒绝与超时、撤销后无后续派发 |
| AT-07 | 全树用量/预算 | 父子无重复计数；未知成本不作零；达到硬门禁时拒绝或安全停止 |
| AT-08 | 取消、崩溃、恢复 | 子树无残留进程；恢复失败显式处理；未知副作用不重放 |
| AT-09 | 多 Agent 浏览器协作 | 不同 Tab 并行、同 Tab 独占、释放后接力、旧 ref/fence 失效 |
| AT-10 | 外部 Agent 回归 | 既有 Codex、Claude、外部 DSH 及 inference/workspace 路径不受影响 |
| AT-11 | 结果与证据真伪 | 伪造成功文本、错误哈希、无效来源无法令 Work Order 自动通过 |
| AT-12 | 真实经营工单 | 经营目标、花费、交付、实际结果、人工干预次数及验收依据齐全 |

测试要求：运行当前 package.json 的类型检查、相关单测、完整回归、构建；按目标平台运行实际安装包与真实模型测试。报告必须记录 commit、DSH 锁定版本、平台、实际命令、通过/失败/跳过及未验证项。Mock ACP 测试可作为回归，但不代替 AT-01/02/03/04/09。

**本次核对实际执行（2026-12-17，`490f32c` 工作树）**：`pnpm test src/utility/__tests__/dsh-acp.test.ts src/utility/__tests__/mcode-acp.test.ts` → 2 个测试文件、13 个用例通过（mock ACP）。**跳过**：真实 DSH / MiniMax 端到端、类型检查、构建、AT-01～12 全部验收、Claude Code / Antigravity 会话化、异构协作。此结果只证明现有 mock 回归通过，不替代 AT-01/02/03/04/09。

## 9. 最小业务试点

先选择一个低风险、可重复、可验证的市场调研任务：CEO 指定三个已授权网站、要提取的价格/功能字段、预算及交付要求；Manager 创建工单；DSH 原生团队自行组织并行研究，使用受控 Browser MCP，输出带来源与采集时间的结构化报告。Manager 根据 Evidence 与验收标准判断结果，不要求 DSH 把内部步骤逐项登记为业务任务。

通过后再加入 Codex/其他引擎的业务 Task，由 Manager 负责跨团队目标、依赖和结果，不负责每个子 Agent 的执行步骤。后续可进行 72 小时持续经营试点；不要把单次调研成功视为持续经营已经完成。

## 10. 本次明确不做

- 不 fork DSH，不重写 Agent Loop、Subagent、上下文压缩或原生工具系统。
- 不另建 AgentHub、通用蜂群调度器、Browser Planner 或独立 Permission Manager。
- 不强制 Subagent 与 TK-Money Task、WorkerScope 一一对应。
- 不把 DSH Go 的 AGPL 主体代码直接移入项目；仅参考其生命周期设计。DSH 官方 MIT 主体及锁定版本的第三方许可证需分别核查。
- 不把 browser MCP 接入作为原生工具安全隔离的证明；不取消 HC-09/HC-16 门禁。
- 不立即删除 Generic Agent、Worker Checkpoint、现有 Scheduler 或其他外部运行时支持。
- 不承诺生产级能力或工期，直到真实测试证据支持。

## 11. 给 Code Agent 的首轮执行指令

1. 从远端最新 main 建立实施分支；记录实际 HEAD，如与 RFC 基线不同，先列出相关变化与影响，禁止按过时文件结构直接大改。
2. 阅读 ACP Client、CLI Detector、Session Driver、Session Manager、Task Executor、Execution Contract、HC-16 和 Browser V0.3 对应实现。
3. 核对锁定 DSH 版本的官方 ACP/SDK、Subagent profile、MCP 继承和许可证；先用真实 DSH 做最小 Spike，输出能力矩阵与缺口。
4. 提交 A 阶段最小实现与真实验收记录；现有路径回归通过后，再进入 B。若官方接口存在无法证明的隔离/预算/取消能力，记录 blocker、保持 fail-closed，不通过修改门禁绕行。
5. 每一阶段交付变更清单、接口契约、测试结果、实际 evidence、遗留问题与下一步建议。未经验收不删除旧实现，不将文档计划标为已完成。

建议文件落位：`docs/TK_MONEY_EMBEDDED_DSH_GOAL_ORIENTED_ORCHESTRATION_RFC_V0.1.md`。本 RFC 为提案，尚未提交到 GitHub。

## 12. 参考

- [DeepSeek Harness 官方仓库](https://github.com/deepseek-ai/deepseek-harness)：原生 Agent Runtime / Subagent / ACP / SDK；具体功能以锁定版本实测为准。
- [DSH Go](https://github.com/ccch1mneyyy/dsh-go)：独立 Host、会话生命周期、协作机制参考，不直接复用其 AGPL 主体实现。
- [TK-Money 代码基线](https://github.com/Oh-Agent-AI/tk-money/commit/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e)
- [Browser 多 Tab RFC V0.3](https://github.com/Oh-Agent-AI/tk-money/blob/490f32cf12ca30cd395a26d0f5df8cfe9355fc8e/docs/TK_MONEY_BROWSER_MULTI_TAB_RUNTIME_RFC_V0.3.md)

**最终原则：底层 Agent 自主完成工作，TK-Money 管理业务目标与最终结果；最小适配优先于重复造轮子。**

## 13. 代码事实核对（2026-12-18，基于 6e685a4）

> 本 RFC 的代码断言以 `490f32c` 为基线。§1.2（外部 dsh-acp 包 0.3.0-rc.3 的静态线索）、§1.2 末 DSH-02 实测记录、§2/§3/§4.1/§4.3/§6/§7/§8/§9/§10 的设计、ADR 与验收要求不在本次核对范围；§1 表格与 §1.1 中以下条目已过时。带 commit 锚的源码链接（§1「关键源码定位」、§12）锚定在 490f32c 本身，不随工作树漂移，未列为过时项。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §1 表格（行 26） | 现有 `resolveBundledDsh` 实际检测外部桌面安装，不等于本应用内置 | 已过时（native executor 来源）：真实 bundled 来源已实现——manifest 固定版本、校验失败不回退外部；旧函数已改名 `resolveExternalDshDesktopCommand` 并注明是外部桌面版 | `src/utility/runtime/dsh-runtime.ts:11-33`（「bundled：TK-Money 自己暂存/随包分发的固定版本 DSH」「绝不回退到外部版本」）、`src/utility/runtime/cli-detector.ts:391-396`、`cli-detector.ts:784` |
| §1 表格（行 31） | `src/shared/execution.ts` 目前 runtimeMode 解析仅接受 inference/workspace | 已过时（native executor）：`TaskRuntimeMode = RuntimeMode \| 'native_session'` 已存在，native_session 准入经能力护照校验并在 execution.ts 落地 | `src/shared/execution-contract.ts:53`、`src/shared/execution.ts:311,319,364` |
| §1.1（行 47）；§1 链接标注「当前 mcpServers 为空」（行 38） | `DshAcpSessionOptions` 没有 `mcpServers` 字段；session/new 与 session/resume 写死 `[]`；测试没有覆盖非空 MCP 列表 | 已过时（MCP 参数透传）：字段已存在并透传 new/resume/回退 new 三条路径；`dsh-acp.test.ts` 已覆盖非空列表转发，另有 rel-04 专项测试 | `src/utility/runtime/dsh-acp-client.ts:258,874-907`、`src/utility/__tests__/dsh-acp.test.ts:170-209`、`src/utility/__tests__/rel-04-ade-mcp.test.ts` |
| §1.1（行 48） | `AgentSessionSurface` 只有 `'bot' \| 'panel'`（`shared/contracts.ts:746`）；`service.ts:679` 权限回调在 bot 时不传，bot 权限按取消处理 | 半过时：surface 枚举仍在但行号漂移（现 `contracts.ts:760`，并新增 `purpose` 维度）；「bot 权限按取消处理」已不成立——所有 surface/purpose 统一走宿主授权裁决 | `src/shared/contracts.ts:760,766`、`src/utility/agent-session/service.ts:1829-1832` |
| §1.1（行 49）；§4.2（行 140） | `agent_sessions` 没有 work_order_id/run_id；`open()` 只按 projectId+agentRole+runtimeId+surface+status 复用，两个 Run 会撞同一会话 | 已过时（Run↔Session）：归属已经 `agent_session_run_links` 旁表建立（run/task/project 外键 + inputVersion/configurationFingerprint/workDir 快照），purpose=task_run 会话不进 `open()` 复用；新增 `openForRun` 按 Run 打开/复用 | `src/utility/db/schema.ts:1956-1982`、`src/utility/agent-session/service.ts:490-500`、`service.ts:552-567`、`src/utility/db/agent-sessions.ts:298` |
| §1.1（行 50） | `driver-factory.ts:10` 定义 `SESSION_DRIVER_RUNTIMES`；`service.ts:699` 起单独调用 `CliResumeSession`；DSH 专属分支在 `dsh-acp-client.ts:712`/`:754` | 行号与位置过时：`SESSION_DRIVER_RUNTIMES` 移到共享描述表，driver-factory 只再导出；`CliResumeSession` 构造在 `service.ts:1855-1856`；DSH 模型/effort 分支在 `dsh-acp-client.ts:928-931`/`:971` | `src/utility/agent-session/driver-factory.ts:12-23`、`src/shared/runtime-descriptors.ts:74-76`、`src/utility/agent-session/service.ts:1855-1856`、`src/utility/runtime/dsh-acp-client.ts:928,971` |
| §1.1（行 51） | `cli-detector.ts:374` 的 `resolveBundledDsh()` 只适用于 Windows、查外部桌面目录、找不到才走 PATH/npm | 名称与行号过时：函数已改名 `resolveExternalDshDesktopCommand`（现 `cli-detector.ts:396`）；Windows 外部桌面目录解析的行为描述仍成立；bundled 来源另有独立解析 | `src/utility/runtime/cli-detector.ts:391-396`、`cli-detector.ts:784,830` |
| §1.1（行 52） | 仓库内没有 MCP server 实现；`src/utility/mcp-server/` 还只是第二期计划 | 已过时（MCP 参数透传）：宿主 ADE MCP 已实现于 `src/utility/mcp/`（host/credentials/authorization/resources），由 `buildSessionDriver` 按会话签发 | `src/utility/mcp/ade-mcp-host.ts:197-222`（`issueSessionConfig`/`revokeSession`）、`src/utility/agent-session/service.ts:1940-1956` |
| §5（行 187） | 当前 ACP `session/new` 和 `session/resume` 均传 `mcpServers: []`，这是最直接的扩展点 | 已过时（MCP 参数透传）：mcpServers 已从 options 透传；宿主按运行时签发配置，调用方声明一律丢弃 | `src/utility/runtime/dsh-acp-client.ts:874-907`、`src/utility/agent-session/driver-factory.ts:42-52` |
| §5（行 189） | 注入实现要先给 `DshAcpSessionOptions` 增加由调用方构造的 `mcpServers`，两条路径断言非空 | 已过时（MCP 参数透传）：字段已加；REL-04 之后改为宿主接管——`withHostMcpServers` 丢弃调用方 mcpServers，仅对 `cli_dsh`/`cli_mcode` 挂宿主签发配置，模型不能自配 MCP | `src/utility/agent-session/driver-factory.ts:33-52`（「Models never configure arbitrary MCP commands/URLs」）、`src/utility/agent-session/service.ts:1940-1956` |
| §5（行 195） | ACP 的权限回调在现有一次性执行或 bot 路径默认 cancelled；面板已有人工审批入口 | bot 部分已过时：bot 会话权限不再默认取消，统一经 `handleSessionPermission` 按 Grant/护照裁决（allow/deny/转审批）；一次性 `runDshAcp` 路径无权限回调的部分仍成立 | `src/utility/agent-session/service.ts:1829-1832`、`service.ts:2374-2430` |
