# TK-Money Agent Interaction（Agent 交互引擎 / Agent Interaction Engine）：独立项目与 Orca TypeScript 接入规格 V1.2（含可选 Rust 演进）

> **版本**：V1.2（文件名保留 `_V1.0.md` 以兼容既有链接）  
> **状态**：Codex 切片与 H5 假引擎跨 backend 对照已落地；业务默认仍为 `legacy`，业务切流与物理清理按新增 §1 附录 V1.2 契约推进；安全硬契约 H1～H5 为强制门禁  
> **组件名**：Agent Interaction  
> **协议**：`agent-interaction/v1`  
> **TK-Money 基线**：`46e921f`  
> **Orca 参照**：`99f17c31`（`/Users/em/tools/refs/orca`）  
> **现有基线数据**：`artifacts/engine-core-baseline-current-ts-46e921f.json`  
> **关联规格**：`docs/TK_MONEY_V1.5_CEO_CHAT_PRESENTATION_AND_CODEX_PARITY_SPEC_V1.0.md`（正文版本 V1.1）  
> **V1.1 修订**：与主规格同步五条硬性安全/运行契约；补全 `agent-interaction/v1` 最小协议矩阵、进程所有权、Home 锁共享、Journal 敏感数据治理、`journalAck` 与 `resumeProof` 语义；实施顺序改为 Codex 垂直切片优先，ACP 待解耦后接入，Rust 不绑定替换时间；修正性能样本口径。

> **V1.2 修订（2026-12-27，产品负责人确认）**：①终态目标改为**业务切流与 legacy 源码分阶段物理清理**，过渡期以 `src/utility/agent-session/legacy/` 隔离区集中管理与 `check-legacy-boundary` 守卫约束，废弃“代码内永久保留 legacy 运行时回退开关”的长期形态（回滚走版本回退/`git revert`，在途绝不跨 backend 静默重发）；②业务层与引擎层分维护，AIE 公共核心改为 **`RuntimePlugin` 注册表 + 协议族（`codex_app_server`/`acp`）内部分发**，禁止按具体 `runtimeId` 硬编码分支，统一宿主启动环境变量 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON`；③协议在 `agent-interaction/v1` 内向后兼容新增 `host/mcp/handshake` 与 `effort`/`outputSchema`/`modelUsed`/`usage` 可选字段，纳入 `cli_mcode` ACP profile；④One-shot CLI 按 §6 D4 蓝图在 M5 正式 One-shot Adapter 路线分阶段迁移，`local_builtin` 与 `cli_mmx` 媒体生成调用永久留宿主（`mmx` 的 `text chat` LLM 通道未接线，不夹带启用）；⑤实施契约细则见 `docs/TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md`（正文 V1.1）。**诚实声明：本条修订更新目标契约与实施顺序优先级，不等于已完成真机 S9、AC-14 或生产切流；对应门禁实测通过前不得宣称生产准入。**  

## 1. 决策摘要

TK-Money 将建设独立的多引擎组件 **Agent Interaction**。Agent Interaction 使用独立 Git 仓库、独立版本、独立 CI 和独立发布物；TK-Money 不保存其 TS/Rust 源码工作区。

实施顺序：

1. 完成 OI-0 依赖、许可与运行时闭包核验，固定迁移清单（见主规格 OI-0 实测数据：基础闭包 51 文件、Codex launch 定义闭包 67 文件，剔除 `import type` 后无 `electron` 依赖）。
2. 在独立 `agent-interaction-engine` 仓库中先迁入 Orca TypeScript **Codex 最小端到端切片**（Adapter/Registry/Router + Codex 必要子集），第一版作为独立 Node.js sidecar 运行，协议固定为 `agent-interaction/v1`。
3. TK-Money 宿主只通过 `AgentInteractionClient` 使用新组件，保持现有引擎实现作为 `legacy` 后端双轨对照。
4. Codex 切片通过跨 backend conformance 与真实 S9 后，再决定 ACP（须先端口化 `acp-shared-server-pool` 等耦合）、完整 Journal 和进程池的迁移规模；每个引擎单独记录实测能力与限制。
5. Rust 作为**不绑定时间的可选后续演进**：仅当 TS sidecar 已达标且实测存在明确资源/部署/维护问题时才立项，按 `agent-interaction/v1` 切片替换。

第一版目标是把引擎生命周期、事件、错误和进程治理收敛到稳定边界后，不以“Rust 一定更快”为前提。

## 2. 命名规范

| 对象 | 名称 |
|---|---|
| 品牌/简称 | **Agent Interaction** |
| 中文全称 | **Agent 交互引擎** |
| 英文技术全称 | **Agent Interaction Engine** |
| 独立仓库 | `agent-interaction-engine`（远程 `https://github.com/Oh-Agent-AI/agent-interaction-engine`） |
| 推荐本地 sibling 目录 | `/Users/em/project/agent-interaction-engine` |
| 协议版本 | `agent-interaction/v1` |
| TypeScript sidecar | `agent-interaction-ts` |
| Rust sidecar | `agent-interaction-rs` |
| 最终 Rust 可执行文件 | `agent-interaction` / `agent-interaction.exe` |
| 宿主客户端 | `AgentInteractionClient` |
| 宿主接入目录 | `src/utility/agent-interaction/` |
| 技术 Journal | `agent-interaction.sqlite` |
| 后端枚举 | `legacy \| agent-interaction-ts \| agent-interaction-rs` |
| 环境变量前缀 | `TK_MONEY_AGENT_INTERACTION_` |
| 打包资源目录 | `resources/agent-interaction/` |

命名约束：

- 文档首次出现使用“Agent Interaction（Agent 交互引擎，Agent Interaction Engine）”，后文使用 `Agent Interaction`；代码标识使用 kebab-case 或 camelCase，不使用全大写 `AGENT INTERACTION` 作为包名。
- `agent-interaction/v1` 是线协议版本，不随 sidecar 实现语言变化。
- `agent-interaction-ts` 与 `agent-interaction-rs` 是实现后端，不进入 Manager 业务语义。
- 引擎供应商名称只存在于 adapter、runtimeId 和能力描述中。

## 3. 背景与问题

当前 TK-Money 已具备：

- 10 个 Runtime 描述与多类调用通道；
- Codex、ACP、ZCode 常驻会话；
- 一次性 Structured CLI；
- `RuntimeInteractionSpec`；
- `EngineFailureKind` 与恢复策略；
- 模型目录与 effort；
- 进程 supervisor 和停止判决；
- Manager 自主排障、替代成员创建、派工和验收闭环。

仍存在的问题：

- Codex、ACP、ZCode 的协议生命周期深度不一致；
- 事件归属、恢复、背压和退出证明由不同模块分别处理；
- 新引擎接入需要理解较多宿主内部结构；
- 未来 Rust 替换若没有稳定边界，会再次影响 Manager、任务和 UI。

Orca 提供了较完整的 Codex 协议状态机、Journal、背压、恢复和进程治理实现，但也深度依赖其 process-host、native-chat、账户和 daemon 架构。

## 4. 目标

### 4.1 第一阶段：TypeScript 接入

- Agent Interaction 作为独立仓库、独立进程运行，不把 Orca 或 Agent Interaction 源码散落到 TK-Money。
- 协议层对 Codex 与 ACP 等多引擎中立；实施顺序上 Codex 最小切片先行接入并验收，ACP 在耦合端口化后通过同一协议接入。
- 保留现有 Manager、授权、预算、成员、任务和 UI。
- 原始协议事件可以持久化、核对和恢复。
- sidecar 崩溃、Electron 退出和引擎挂死都有明确清理与结果归属。
- legacy 与 Agent Interaction 可按 runtime/项目受控选择。
- 已发送请求不能在 backend 间静默重放。

### 4.2 可选后续方向：按证据决定 Rust 替换

- Rust 不与时间绑定；仅当 TS sidecar 达标且实测证明存在明确收益空间时立项。
- 若立项：Rust sidecar 实现同一 `agent-interaction/v1`，宿主只切换 backend，不改变 Manager 和 UI 代码。
- 每个替换切片复用同一套一致性测试与真机 S9 验收。

## 5. 非目标

- 不一次性迁入整个 Orca 仓库。
- 不迁移 Orca renderer、PTY、IDE、遥测、hooks/trust 和终端产品逻辑。
- 不在第一版引入共享 Server 池、多账户托管、完整 rollout/state DB 导入。
- 不让 Agent Interaction 决定 Manager 派工、预算、审批或经营目标。
- 不让 sidecar（TS 或 Rust）直接或间接写 TK-Money 业务数据库 `ade.sqlite`，sidecar 也不持有其路径（H1）。
- 不假设单一 `approval` 回调能覆盖所有原生工具风险（H2）。
- 不用 sidecar 私有进程锁替代跨进程共享 Home 锁（H3）。
- 不将实时流式 token delta 默认全量持久化到 Journal（H4）。
- 不在协议未稳定前一次性重写全部 Rust Core。
- 不把性能提升作为第一阶段完成条件；第一阶段先测量完整链路。
- 不使用 git submodule、源码复制或相对路径 import 将 Agent Interaction 工作区嵌进 TK-Money。

## 6. 总体架构

```mermaid
flowchart TD
    A[Manager / Task Executor / Agent Session] --> G[Host Execution Gateway]
    U[React UI] --> G
    G --> C[AgentInteractionClient]
    C -->|agent-interaction/v1 stdio| S[Agent Interaction Sidecar]
    S --> P[Protocol & Lifecycle]
    P --> J[Technical Journal]
    P --> F[Failure / Capability / Backpressure]
    P --> X[Process Supervisor]
    P --> D1[Codex Adapter]
    P --> D2[ACP Adapter]
    P --> D3[ZCode Adapter]
    P --> D4[One-shot CLI Adapter]
    D1 --> E1[Codex app-server]
    D2 --> E2[DSH / agy / Kimi / MCode]
    D3 --> E3[ZCode app-server]
    D4 --> E4[Structured CLIs]
    S -->|host/event/append host/approval| G
    G --> DB[(ade.sqlite)]
    J --> AE[(agent-interaction.sqlite)]
```

### 6.1 宿主职责

- Runtime 解析与项目绑定；
- Manager、成员和任务生命周期；
- 工具权限、费用授权、四类受保护操作；
- MCP Host 与审批裁决；
- `ade.sqlite` 业务事实与审计；
- ChatBlock、ChatCopy、国际化和 UI；
- backend 选择与配置指纹；
- 结果未知和停止未确认的最终业务处理；
- sidecar 进程的启动、健康检查、升级与停止（宿主 `process-manager.ts`）；
- 指定 CLI 登录态隔离目录（如 `CODEX_HOME`）及 Home 锁共享路径与互斥规则。

### 6.2 Agent Interaction 职责

- 引擎进程和传输生命周期；
- session/open/send/steer/cancel/close；
- 原生事件规范化；
- echo 对账和迟到事件隔离；
- 技术 Journal 和背压；
- 引擎错误 matcher 与脱敏；
- 模型、账户和能力探测；
- 进程组与退出证明；
- sidecar 自愈所需的协议状态恢复；
- sidecar 内部引擎子进程（CLI / app-server / ACP 进程）、进程组、热会话池与 tree-kill（不含宿主 sidecar 进程本身的拉起）；
- 维护 `hostSessionId/generation/attemptId ↔ nativeSessionId/turnId/恢复游标` 映射并上报核验事实（不自行决定业务回合归属）。

### 6.3 Adapter 职责

Adapter 只包含：

- launch profile；
- wire protocol；
- request/response 翻译；
- native event 翻译；
- 特有错误 matcher；
- 能力声明。

Adapter 不包含 Manager 决策、CEO 文案、项目预算、通用 UI 或跨引擎恢复策略。

## 7. 独立仓库与 TK-Money 接入边界

### 7.1 独立 Agent Interaction 仓库

Agent Interaction 在独立 Git 仓库中开发，仓库名为 `agent-interaction-engine`，本地作为 sibling checkout 放在 `/Users/em/project/agent-interaction-engine`。该仓库拥有自己的 `AGENTS.md`、依赖锁、测试、CI、版本标签、CHANGELOG 和发布流程：

```text
agent-interaction-engine/                # 独立 Git 仓库，不位于 TK-Money 内
├── protocol/
│   ├── v1.schema.json
│   ├── errors.md
│   └── compatibility.md
├── ts/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── sidecar/
│   │   ├── client-protocol/
│   │   ├── lifecycle/
│   │   ├── journal/
│   │   ├── process/
│   │   ├── adapters/
│   │   └── orca/
│   └── THIRD_PARTY_NOTICES
├── rs/                             # 后续独立 Cargo workspace
├── conformance/
│   ├── fixtures/
│   ├── scenarios/
│   └── golden/
├── packaging/
├── docs/
└── THIRD_PARTY_NOTICES
```

Orca 迁移源码只存在于这个仓库。TK-Money 不使用 git submodule、npm `file:`、相对路径源码 import 或提交内 symlink 引入它。

### 7.2 TK-Money 只保留薄接入层（目标约束，非文件数限制）

```text
src/shared/agent-interaction-contracts.ts  # 由固定协议版本生成/同步的宿主类型
src/utility/agent-interaction/
├── client.ts
├── process-manager.ts
├── backend-selector.ts
├── event-bridge.ts
├── approval-bridge.ts
└── recovery.ts
packaging/agent-interaction-lock.json     # 固定实现版本、协议版本与产物校验
scripts/stage-agent-interaction.mjs       # 获取并验证已发布 sidecar 产物
resources/agent-interaction/              # 打包时生成的版本化产物，不是源码工作区
```

协议类型同步必须记录来源仓库、协议提交和兼容性检查结果。业务代码不得 import Agent Interaction 内部模块。“薄接入层”是职责边界目标而非代码行数硬指标：`recovery.ts`、`approval-bridge.ts`、`event-bridge.ts` 涉及真实对账与授权边界，允许有充分实现与测试。宿主侧验收标准是**不出现第二套 CLI wire 状态机**，且 sidecar 不 import TK-Money 任何业务表结构或业务状态机代码。

### 7.3 独立版本与发布物

Agent Interaction 的实现版本与协议版本分离：

- `agent-interaction/v1` 表示线协议主版本；
- `agent-interaction-ts` 使用独立 semver；
- `agent-interaction-rs` 使用独立 semver；
- 同一协议主版本内新增能力必须向后兼容，破坏性变更升级协议主版本。

发布物至少包括：

```text
agent-interaction-ts-<version>.cjs
agent-interaction-rs-<version>-darwin-arm64
agent-interaction-rs-<version>-darwin-x64
agent-interaction-rs-<version>-win32-x64.exe
agent-interaction-rs-<version>-linux-x64
protocol-v1.schema.json
THIRD_PARTY_NOTICES
SHA256SUMS
```

TS 包含原生依赖时按 target 分别发布；纯 JS bundle 可以使用跨平台产物。TK-Money 只消费带固定版本和 SHA-256 的发布物，不从 Agent Interaction 分支头部构建。

### 7.4 本地联合开发

- 本地允许 sibling checkout，但只用于开发和契约联调。
- 开发覆盖使用 `TK_MONEY_AGENT_INTERACTION_BINARY` 或 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY` 指向本地已构建产物。
- 环境变量只影响开发/测试，不进入提交的项目配置。
- 正式构建必须读取 `packaging/agent-interaction-lock.json` 并校验产物哈希。
- 提交中不记录个人绝对路径，不提交源码 symlink。

### 7.5 CI 边界

Agent Interaction CI 负责：

- 协议、自测、conformance、TS/RS golden；
- 构建、签名前产物、SHA-256 与发布；
- Orca license/NOTICE 校验。

TK-Money CI 负责：

- 获取固定版本发布物；
- 宿主协议兼容测试；
- Electron 集成、权限、S9 和打包验收；
- 版本升级时的完整回归。

协议变更需要在两个仓库运行兼容测试，但各自独立提交和发布。

## 8. Sidecar 进程模型与进程所有权

### 8.1 进程生命周期双层所有权

| 对象 | 负责方 | 具体职责 |
|---|---|---|
| Sidecar 进程本身 | **TK-Money 宿主**（`process-manager.ts`） | 拉起、指定 binary/入口与受控环境变量、健康检查、版本与 SHA-256 校验、正常 `shutdown`、超时强杀与升级切换 |
| Sidecar 创建的 CLI / app-server / ACP 子进程与进程组 | **Sidecar**（内部 process supervisor / pool） | spawn、传输管道、进程池热复用（key = runtime + account + `configDigest`）、stdin EOF/会话关闭回收、进程组 tree-kill 与退出证明 |
| 跨 backend 共享的 CLI 登录目录与 Home 锁 | **宿主定义规则与路径，legacy 与 sidecar 共同遵守** | 同一锁文件路径与原子锁协议；常驻进程令牌刷新互斥或隔离 Home 策略；禁止 sidecar 私有锁目录 |

基本模型约束：

- 每个 Electron 应用数据根运行一个长期驻留 Agent Interaction sidecar；内部管理多个 runtime/session，不按消息创建 sidecar。
- 会话隔离通过 `sessionId + generation + runtime/account key + 隔离工作目录/沙箱` 实现；sidecar 的 cwd 为独立技术目录，不授予通用业务目录写权限。
- 宿主与 sidecar 都使用有界请求 deadline；sidecar stdin EOF 后停止接受新工作，并按协议回收引擎子进程。
- Electron 正常退出先调用 `shutdown` 并等待 `process/stop` 回执；异常退出由宿主 supervisor 与 sidecar 父进程死亡检测（owner-death / pipe EOF）兜底回收子进程树。
- sidecar 崩溃后宿主禁止自动重发在途请求；先执行 `session/recover` 与对账。重启后不自动复用旧 `generation` 的事件。

### 8.2 停止回执四级语义（不得合并为单一 boolean）

协议 `session/cancel` 与 `process/stop` 返回并持续报告以下状态枚举，宿主 UI 与状态机仅在满足对应级别时展示相应结论：

```text
requested          停止/中断请求已发送给引擎（不代表已停止）
turn_ended         根回合已收到结束/中断确认（子进程可能仍在运行）
process_exited     目标引擎根进程已退出（不代表孙进程树已清空）
tree_cleared       已核验进程组/进程树退出（可展示“已安全停止”的最高级别）
unknown            超时、连接断开或无法核验状态（必须显示“停止状态未确认”）
```

约束：只有 `tree_cleared`（或沙箱保证无副作用且进程已 `process_exited` 且声明无子进程残留的受控情形）才可标记进程完全回收；宿主业务层的“回合已停止”以 `turn_ended` 加在途工具处置核对为准；`unknown` 绝不可映射为 `cancelled` 成功或“已安全停止”。

## 9. 线协议

### 9.0 V1 最小协议内容矩阵与字段信任边界

| 类别 | `agent-interaction/v1` 必含内容 |
|---|---|
| 能力协商 | `protocolVersion` 兼容范围、协商结果、coreVersion、adapterVersion、引擎实测版本、`capabilities`（含 `nativeApprovalInterceptable`、`sandboxModes`、`resumeProofSupported`、`steer`、`liveDelta`、`models` 等显式能力位） |
| 会话 | `open`（含 `cwd`、沙箱策略、宿主 MCP 配置与一次性令牌、`resumeToken?`）、`send`（含 `attemptId`、`generation`、幂等键）、`steer`、`cancel`、`close`、`recover`（返回 `resumeOutcome` 与 `resumeProof`） |
| 事件 | 流式文本/thought delta（`durable=false`）、工具调用请求与状态、工具回执引用、审批请求/撤销、结构化错误与原始诊断 ref、终态（含结构化 finish reason） |
| 身份 | 事件信封携带 `sessionId`、`attemptId`、`generation`、`nativeSessionId`、`providerTurnId`（原生 turn ID）、`attribution` |
| 审批 | `host/approval` 请求与响应、`approval/revoke`、过期通知；字段绑定 `sessionId`、`generation`、`attemptId`、工具、资源、参数 digest、授权版本、过期时间 |
| 停止 | 四级停止状态（§8.2）+ 未闭合工具调用列表 + 最后确认 turn 终态 |
| 持久化 | `eventId`（全局唯一 UUID）、`seq`（coreSession/generation 内单调递增）、去重键、`replayFromSeq`/`replayCursor`、`host/event/append` ack |
| 容错 | sidecar 崩溃检测、宿主重启后 `initialize` 重握手、重复事件按 `eventId` 去重、断线重连后按 `replayFromSeq` 补发并对账、未完成外部动作保持 `result_unknown` |
| 边界 | 控制帧默认 1MiB/硬上限 8MiB、每会话有界发送队列与字节预算、所有请求 `deadlineMs`、日志与 `diagnosticRef` 脱敏、Journal 保留期限与清理接口 |

字段信任与再验证边界（**sidecar 声称 ≠ 宿主采信**）：

| 字段 / 事实 | sidecar 可否直接声称 | 宿主侧强制再验证 |
|---|---|---|
| `sessionId`、`attemptId`、`generation` | sidecar 回显 | 宿主核对与当前派发记录完全一致；不一致直接丢弃 |
| `nativeSessionId`、`providerTurnId` | sidecar 转述引擎事实 | 仅作关联键，不据此判业务回合完成或记忆连续；续接须有 `resumeProof` |
| 文本 delta、工具输出、模型自述结论 | sidecar 转述 | 只是模型/工具输入；不能作为任务完成或交付签收证据 |
| 工具终态、token 用量、费用估算 | sidecar 汇总 | 宿主核对计价规则；费用未知保持 `unknown`，不用 0 代替 |
| 业务授权、预算是否放行 | sidecar **无权决定** | 只能由宿主授权层与 MCP 入口裁决 |
| `tree_cleared` / 进程退出证明 | sidecar 提供退出码与进程探测证据 | 宿主记录证据并抽样复核；sidecar 失联时按 `unknown` 处理 |

### 9.1 传输

- JSON-RPC 风格消息，一行一个 UTF-8 JSON 对象。
- 双向请求：宿主可调 sidecar，sidecar也可请求宿主。
- 请求 ID 使用字符串前缀：`h_` 表示宿主，`e_` 表示 Agent Interaction。
- 默认控制帧上限 1MiB，硬上限 8MiB。
- 大附件、完整工具输出和大型诊断使用受控文件/日志引用，不嵌入控制帧。
- 所有方法都有协议版本和 deadline。
- 未知版本、未知方法和过期 generation 必须显式拒绝。

### 9.2 宿主到 Sidecar 方法

```text
initialize
runtime/capabilities
runtime/verify
runtime/models
session/open
session/send
session/steer
session/cancel
session/close
session/recover
account/read
process/stop
shutdown
```

第一版必须实现：

- `initialize`
- `runtime/capabilities`
- `runtime/models`
- `session/open`
- `session/send`
- `session/cancel`
- `session/close`
- `process/stop`
- `shutdown`

不支持 `steer/account/read` 的 adapter 返回能力不支持，不伪造成功。

### 9.3 Sidecar 到宿主方法

```text
host/event/append
host/approval
host/approval/revoke   # 宿主主动撤销尚未消费或会话级批准
host/mcp/handshake     # V1.2 新增：sidecar 查询指定会话的宿主 MCP 真实握手观测证据（ACP toolChannel=session 就绪判据）
host/audit
host/log
```

**V1.2 协议向后兼容增量（`agent-interaction/v1` 不变）**：

- `host/mcp/handshake`：sidecar 以带 `e_` ID 的请求发起，参数 `{ sessionId: string, nativeSessionId?: string }`（`$defs/HostMcpHandshakeParams`）；宿主按映射找到业务 `mcpSessionId` 后返回宿主 `AdeMcpClientHandshake` JSON 或 `null`（含 `initializeSeen`、`toolsListSeen`、`toolNamesCount`、`lastToolNames` 等字段；只有宿主 MCP 服务真实观测到 `initialize` 与 `tools/list` 时 `initializeSeen`/`toolsListSeen` 才为真）。宿主未提供该能力或查询失败时返回 `null`，sidecar 保持 `hostMcp.status='pending'`，绝不伪造 `ready`。
- `session/open` 与 `session/send` 新增可选 `effort`（正长度字符串）：Codex 透传到 `turn/start.effort`，ACP 在会话配置阶段经 `session/set_config_option` 下发（按 adapter 能力规则匹配强度选项）。
- `session/send` 新增可选 `outputSchema`（JSON Schema object）：Codex 透传到 `turn/start.outputSchema`；不支持原生结构化输出的 adapter 不伪造支持（由宿主按 `capabilities.structuredOutput` 拼 prompt 契约）。
- `session/open` 响应新增可选 `modelUsed`（`string | null`）：回传 adapter 实际下发成功的模型标签，未知保持 `null`。
- Codex `turn.completed` 事件 `payload.usage` 可选归一化 token 用量对象，字段严格限定为可选非负数值：`inputTokens`、`cachedInputTokens`、`outputTokens`、`reasoningOutputTokens`、`totalTokens`、`contextWindow`（从引擎 `thread/tokenUsage/updated` 的 `params.tokenUsage.last` 与 `params.tokenUsage.modelContextWindow` 提取；只传引擎事实，**不在 sidecar 计算 `costUsd`**，成本计价与 `costStatus` 归宿主账本）。引擎未上报用量时省略 `usage`，不拿 0 顶替。
- 引擎启动描述统一经宿主启动环境变量 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON` 传入：JSON 对象 `{ [runtimeId]: { executable, args: string[], env?, envPolicy?: 'isolated'|'inherit' } }`，只来自宿主 `process-manager` 启动环境；会话 `open`/`send` 参数不得指定 binary 或 launch 命令（H1）。旧单引擎 `AGENT_INTERACTION_<...>` 环境变量仅作向后兼容别名。

`session/recover` 请求返回结构至少包含：

```ts
interface SessionRecoverResult {
  outcome: 'resumed' | 'recreated' | 'unrecoverable'
  nativeSessionId: string | null
  resumeProof: {
    verifiedAt: string
    method: 'thread_resume_rpc' | 'session_load_rpc' | 'journal_cursor' | 'none'
    detailRef?: string
  }
  lastConfirmedTurnId: string | null
  lastConfirmedTurnStatus: string | null
  replayFromSeq: number
  openToolCalls: Array<{ providerToolCallId: string; toolName: string; status: 'unknown' | 'running' }>
}
```

`openToolCalls` 中状态为 `unknown` 的条目在宿主侧映射为 `result_unknown` 对账流程，禁止自动重发。

### 9.4 公共事件信封

```ts
interface AgentInteractionEvent {
  protocolVersion: 'agent-interaction/v1'
  runtimeId: string
  backend: 'agent-interaction-ts' | 'agent-interaction-rs'
  coreVersion: string
  adapterVersion: string
  sessionId: string
  nativeSessionId: string | null
  generation: string
  turnId: string | null
  attemptId: string | null
  seq: number
  observedAt: string
  attribution: 'known' | 'unknown'
  kind: string
  durable: boolean
  payload: unknown
  diagnosticRef?: string
}
```

约束：

- `sessionId`、`attemptId`、`generation` 由宿主分配并核对。
- `nativeSessionId` 由 adapter 返回，不能替代宿主身份。
- `seq` 在 coreSession/generation 内单调递增。
- `attribution=unknown` 的迟到事件不能并入其它回合正文。
- `kind` 使用公共命名空间；adapter 扩展使用 `provider.<runtime>.<kind>`。
- `diagnosticRef` 指向有界、脱敏的技术记录。

### 9.5 持久化与背压

控制、审批、错误和终态事件：

1. sidecar 发送 `host/event/append`（携带 `eventId`、`seq`、脱敏 payload 或内容哈希/受控 ref；敏感正文按 H4 规则过滤）。
2. 宿主按 `sessionId + generation + attemptId` 核对归属，按受众与权限做**事件登记/审计或展示投影**（非直接判业务完成），并按 `eventId` 去重。
3. 宿主返回 `{ accepted: true, deduplicated: boolean, hostSeq }` 作为 `journalAck`。
4. sidecar 收到 ack 后推进本地重放游标并继续后续控制事件。**该 ack 绝不触发任务 completed、产物签收或义务 satisfied。**
5. sidecar 本地 `agent-interaction.sqlite` 仅缓存必要的恢复游标、ID 映射与未确认发送队列，遵守 §12.2 保留期限与权限规则。

流式正文：

- 可以发送 `durable=false` 的 live event；
- 按时间/大小 checkpoint 发送 durable event；
- 终态前必须 flush；
- 宿主背压时 sidecar 有界暂停 adapter 读取；
- 背压按 session 隔离，不能默认暂停所有 runtime。

### 9.6 审批（双层授权协议表达）

sidecar 不直接批准业务工具；协议承载 `host/approval`，但它只是双层授权中的一环：

```text
host/approval 请求字段：
  requestId, sessionId, generation, attemptId, toolName, resourceRef,
  paramsDigest (sha256), grantVersion, issuedAt, expiresAt, reasonSummary

宿主核对：当前 generation/attemptId 有效 + 参数 digest 与实际调用一致
         + 成员/任务/资源权限 + Grant 版本未撤销 + 预算与有效期
  → 返回 allow_once / allow_session / reject / cancel（绑定 requestId + generation + paramsDigest）
```

约束：

- 旧 `requestId`、旧 `generation`、参数 digest 不匹配或已过期决定一律无效；`allow_session` 仅在同一 `sessionId + generation + grantVersion` 内有效，且宿主支持主动 revoke。
- **MCP 入口每次调用独立复检**：即使 sidecar 未经 `host/approval` 或审批已通过，TK-Money MCP server 仍按 H2 重新验证令牌范围、Grant、参数与预算。
- **不可拦截原生工具**：能力协商中 `nativeApprovalInterceptable=false` 或对应工具无法约束时，sidecar 必须在沙箱/工具白名单中关闭该能力，不能依赖 `host/approval` 兜底。

### 9.7 标准协议错误

```text
unsupported_version
unknown_method
invalid_params
backpressure
stale_generation
session_not_found
capability_unsupported
engine_unavailable
engine_not_installed
auth_required
permission_denied
model_unavailable
result_unknown
process_exit_unproven
internal_error
```

业务 `EngineFailureKind` 保持现有枚举，协议错误通过统一映射进入，不另建平行恢复分类。

## 10. Orca TypeScript 迁移范围

### 10.1 第一优先级：Codex 最小切片（剔除 `import type` 的运行时闭包）

- `StructuredAgentSessionAdapter`、`StructuredAgentRegistry`、Router 与 definition/capability 类型（实测运行时闭包 51 文件、外部依赖仅 `zod`）；
- Codex `launch`、`session-lifecycle`、`threads`、`turns`、`prompts`、`items` 与 `app-server` 传输的必要子集（Codex launch definition 实测运行时闭包 67 文件）；
- 切片直接依赖的 provider process、record reader 与进程 close/tree-kill 实现；
- 支撑上述切片的协议 fixture。

**以运行时闭包而非全类型图作为复制边界**：`import type` 全图会把闭包放大到 13,158 文件并拉入 PTY/SSH/electron；`import type` 仅抽取所需类型声明。第一阶段不默认迁入完整 native-chat SQL Journal 栈与 SQLite worker（先用窄协议事件 + 宿主 ack + sidecar 最小游标持久化满足恢复，后续按 OI-0 证据评估是否迁入更多 Journal 子集）。

### 10.2 第二阶段（Codex 切片与双轨验收通过后）

- ACP 适配器：必须先通过依赖注入端口替换对 `acp-shared-server-pool`、managed home、hooks/trust 的值引用，重新测量运行时闭包后再迁入；
- Orca Journal 更多子集与背压优化（确有必要时，经 fixture 验证）；
- Orca native-chat sink → Agent Interaction Event Bridge；
- Orca UI notice → TK ChatBlock/ChatCopy；
- Orca session owner → 宿主 sessionId/generation；
- Orca telemetry → TK 脱敏技术诊断；
- Orca approval item → 宿主审批桥。

### 10.3 第一版排除

- 共享 Server/daemon relay；
- 多账户 managed home；
- 完整历史导入、rewind 和 state DB；
- renderer、mobile、PTY、WSL；
- hooks/trust；
- IDE、Git、遥测与产品设置。

### 10.4 许可证与来源

- Orca 使用 MIT License。
- 每个复制或实质改写的代码集合保留 Lovecast Inc. 版权和 MIT 许可。
- `THIRD_PARTY_NOTICES` 记录 Orca 仓库、提交、许可证与修改范围。
- 维护迁移清单，记录上游文件、TK 文件和本地修改，便于后续补丁同步。

## 11. 多引擎策略

协议类型保持引擎中立（不在公共核心写供应商业务分支），但**实施顺序 Codex 先行**；未迁入 `agent-interaction-ts` 的引擎通过 `legacy` backend 承载，sidecar 返回显式 `capability_unsupported`。

| Adapter / 引擎 | 第一优先级范围 |
|---|---|
| Codex | 最小垂直切片：session open/send/cancel/close/recover、models、宿主 MCP 桥与双层授权、错误与恢复、Home 锁共享 |
| ACP（DSH / agy 等） | Codex 切片通过且 `acp-shared-server-pool` 等耦合端口化后再迁入；未迁入前由 `legacy` 承载 |
| ZCode | 可先由 legacy 承载，随后单独评估迁入 |
| One-shot CLI | 第一阶段继续由 legacy `RuntimeInteractionSpec` 承载 |

公共核心不得出现 `if runtimeId === 'cli_codex'` 形式的业务分支。协议差异应位于 adapter 和显式 capabilities。

## 12. 数据所有权

### 12.1 `ade.sqlite`

由 TK-Money 宿主独占写入：

- 项目、任务、成员；
- Manager 事件、动作与义务；
- 业务消息和受众；
- 授权、费用和审计；
- UI 需要的业务投影。

### 12.2 `agent-interaction.sqlite`

由 Agent Interaction 独占写入：

- 原生协议事件；
- coreSession/generation；
- Journal seq 与恢复游标；
- 原生 turn/thread 对应关系；
- 技术进程事实。

关联方式：

```text
hostSessionId ↔ coreSessionId
hostAttemptId ↔ providerTurnId
businessEventId ↔ journalSeq / journalItemId
```

禁止：

- Node 宿主与 sidecar 同时写 `ade.sqlite`（sidecar 不持有其路径或句柄）；
- 用技术 Journal 中的模型自述或 `journalAck` 替代业务验收；
- 因技术 Journal 恢复自动重放外部动作。

`agent-interaction.sqlite` 额外治理规则（H4）：

- 文件权限 `0600`、父目录 `0700`；敏感字段加密或以脱敏摘要 + 哈希 + 受控引用替代明文；
- 只持久化恢复必需的控制事实、ID 映射、游标与去重队列；`durable=false` 的实时 delta 默认只走内存流，不写 SQLite；
- 默认 7～30 天滚动清理（可配置）与队列容量上限；
- 项目删除时按 `hostSessionId/projectId` 关联索引清理或匿名化对应记录；退出登录时吊销会话凭证并关闭关联会话；默认导出/备份不含未脱敏技术 Journal；
- 若宿主与 sidecar 共享 SQLite WAL 不可行（进程隔离），sidecar 库由 sidecar 单写，宿主只通过协议查询/指令触发清理，不跨进程直接改其表。

## 13. Backend 选择与回退

```ts
type AgentInteractionBackend = 'legacy' | 'agent-interaction-ts' | 'agent-interaction-rs'
```

规则：

- 默认先使用 `legacy`。
- 可按 runtime 和隔离项目启用 `agent-interaction-ts`。
- backend、coreVersion、adapterVersion、protocolVersion 纳入 configDigest。
- 只在第一次 dispatch 前允许选择另一 backend。
- 请求已可能到达引擎后发生错误，保持 `result_unknown` 并对账。
- 禁止失败后静默换 backend 重发。
- 旧验证记录不能跨 backend 复用。
- UI 必须显示当前 backend 与引擎技术详情，但不增加 CEO 默认噪声。

## 14. 迁移阶段（与主规格 §16.1 门禁一致）

展示分层（CP-0～CP-3）与引擎 sidecar 解耦，可在阶段 0 并行先行验收，不互相阻塞。

### M0：契约基线 + OI-0 可核验迁移清单

交付：

- `agent-interaction/v1` JSON Schema（覆盖 §9.0 最小矩阵）；
- 公共事件、`EngineFailureKind` 映射与字段信任表；
- legacy 全链路基线（含完整回合 SQLite/IPC/模型时延，不仅是 adapter 内部 RTT）；
- OI-0 五张清单（许可与传递依赖、纯协议 vs 桌面耦合、与 TK-Money 重叠对照、替换/适配/暂留决策、fixture 独立可运行性）；
- Codex 切片精确运行时闭包脚本与产物文件清单、`@orca/process-host` vendor/端口二选一方案。

门禁：五张清单与闭包产物可复现，Codex 切片安全基线（`approvalPolicy:'never'` + 沙箱 + 自带 MCP 裁剪 + 令牌重签 + fail-closed 审批）写入 sidecar 设计。

### M1：独立仓库与 Sidecar 骨架

交付：

- 独立 `agent-interaction-engine` Git 仓库、lockfile、CI 与版本化发布流程；
- TS sidecar 可执行 bundle 与 `THIRD_PARTY_NOTICES` / `SHA256SUMS`；
- TK-Money 侧 `AgentInteractionClient`、协议类型同步与 `packaging/agent-interaction-lock.json`；
- `initialize`（能力协商）/`shutdown`、宿主 `process-manager.ts` 健康检查与崩溃看护、默认 `backend=legacy`。

### M2：Codex 最小端到端垂直切片

交付：

- 迁入 Codex Adapter/Registry/Router 必要闭包与保留 fixture；
- Codex `capabilities`/`models`/`session open/send/cancel/close/recover`；
- H1 访问隔离与原生沙箱落地、H2 MCP 桥与双层授权、H3 Home 锁共享路径、停止四级回执（§8.2）；
- 假引擎 conformance 基础集 + 真实 Codex 隔离会话（open/send、MCP 工具握手与审批、取消、关闭、重启恢复）。

门禁：Codex 切片真实隔离环境 S9 九项通过；ACP 尚未迁入不视为 M2 阻塞项，但 `agent-interaction-ts` 对 ACP 请求必须返回显式 `capability_unsupported`。

### M3：双轨与跨 backend 一致性对照

- `legacy` 与 `agent-interaction-ts` 在参数化 conformance 中跑同一套 §15 场景（含 H5 九项）。
- Shadow 对比只做只读观测与事件序列 diff，不重复执行工具、不重复消耗模型额度或产生外部副作用。
- 双轨并存期间验证 legacy 与 sidecar 共享 Home 锁无并发刷新冲突。
- 按隔离项目灰度启用 `agent-interaction-ts`（仅限 Codex）。

### M4：真实业务与韧性验收（Codex 生产准入）

- Codex 私聊与跨重启记忆、原生 Session ID 连续性与 `resumeProof`；
- MCP 工具审批双层校验、越权/过期/参数篡改拒绝；
- 真实 S9 自主替补九项在候选 backend 全通过；
- sidecar 崩溃（send 前/后、流式中、关闭中）、Electron 强退恢复无重复外部动作；
- H1～H4 安全实测（AC-14）与打包后真机运行；
- 性能与样本规范满足 §16（含基线对比）。

### M5：按引擎扩展（ACP、其他 ACP 引擎、ZCode、One-shot CLI）

每个引擎单独走一遍 M2/M4 子集：

- 先解除上游耦合（ACP 需端口化 `acp-shared-server-pool` 等），记录实际迁入文件数与依赖；
- 按引擎真实能力声明 `capabilities`（尤其沙箱模式、原生审批可拦截性、恢复证明方式），不支持的显式 `unsupported`；
- 保留各引擎仍在 `legacy` 运行的明确配置项。

### M6：默认后端迁移

只有对应引擎的 M4（或 M5 对应引擎子集）全过后，才扩大 `agent-interaction-ts` 默认范围。保留明确的 `legacy` 管理开关和版本兼容窗口；任何在途请求不跨 backend 重发。

### M7（可选，不绑定时间）：按证据决定 Rust 替换

- 触发条件：TS sidecar 已通过 M4 且稳定运行，且基准测量证明存在值得用 Rust 解决的具体瓶颈（RSS/CPU、冷启动、部署体积或运维成本），预期收益大于双实现维护成本。
- 若立项，顺序建议：JSONL/JSON-RPC framing → 进程治理 → 模型探测 → Codex session → ACP session → 其他 session → 本地游标状态。
- 每一步通过 `agent-interaction/v1` 接入，宿主无需按 Rust 类型重构；若 TS sidecar 持续满足目标，M7 可不执行。

## 15. 一致性测试

所有 backend 使用同一 `conformance` 场景：

- 安装缺失、认证缺失；
- initialize 与版本协商；
- capabilities；
- 模型目录；
- session new/resume/rebuild；
- prompt/text/thought/tool；
- turn echo 和迟到事件；
- timeout/cancel/close；
- quota/rate limit/model unavailable；
- MCP 成功、拒绝与断开；
- Journal 背压与恢复；
- sidecar 崩溃；
- 进程树退出与未确认；
- 日志脱敏。

能力声明不支持的测试必须显式标记 unsupported；声明支持的测试不能跳过。

**强制跨 backend 共享项（H5 九项，同一测试代码在 `legacy` 与 sidecar backend 参数化运行）**：发送前取消不派发、旧 turn/旧 generation 隔离、续接 vs 新建区分（含 MCP 令牌重签核实）、MCP 真实工具发现就绪与通知时序竞争、结构化终态优先于 stderr 噪音、未知结果先对账且不越模型/权限/预算约束、日志与诊断脱敏、预检与派工 Runtime 解析同源、停止未确认不显示已安全停止。

## 16. 性能验证

至少比较：

- sidecar 冷启动到 ready；
- 引擎冷启动到 session ready；
- 热路径 send 到首个 live event；
- send 到 durable commit；
- 5,000 条流式事件的 p50/p95、CPU 和 RSS；
- 20 个并发假会话；
- 单会话背压对其它会话的影响；
- 长历史恢复；
- cancel 到进程树清空；
- 应用退出回收。

性能报告必须注明：

- 提交、backend、coreVersion；
- Node/Rust 版本；
- OS、CPU、架构和负载；
- 是否包含 SQLite、MCP、真实模型与 UI。

不使用“Rust 重写”替代测量结果。

**样本量与统计口径（V1.1）**：

- `n ≥ 5` 只用于冒烟与脚本排障，**不允许据此报告 p95 结论**。
- 无真实模型的确定性基准（假 CLI / 假 app-server / 固定延迟）：每组不少于 **100 次**，报告 p50、p95、min/max 与逐次原始 trace。
- 含真实模型的端到端对比：在成本允许时各 backend 不少于 **20 次**；样本少于 20 时必须披露全部逐次结果，只给 **p50、IQR、失败率、模型调用次数、token/费用与冷启动次数**，不给伪精确 p95。
- 产品低时延主判定指标为中位数（p50）改善，并同时披露分布重叠/区间与模型调用次数变化。

## 17. 安全与隐私（H1～H4 强制契约）

完整条款与验收以主规格 §16.0 H1～H4 为准，本节固化 sidecar 实现侧必须满足的底线：

1. **启动面收敛**：sidecar 只接受宿主启动参数和受控环境变量；模型或上游配置不能指定 sidecar binary、adapter 命令、回调地址或监听端口。
2. **业务库与文件隔离**：sidecar 不接收 `ade.sqlite` 路径；文件引用限制在会话授权 `cwd` 与沙箱白名单目录；不同项目/成员会话不共享默认可写目录。原生 shell 访问业务库或越权路径必须由沙箱或工具裁剪阻断，并在 AC-14 用真实引擎复测。
3. **双层授权**：未证明可拦截/约束的原生工具默认关闭；`host/approval` 绑定 `sessionId/generation/attemptId/paramsDigest/grantVersion/expiresAt`；宿主 MCP 入口每次调用独立复检权限与预算，不信任 sidecar 已放行结论。
4. **凭据与 CLI 登录态**：TK-Money API Key 与 MCP 令牌经受控环境/线程配置下发且不进日志事件；CLI OAuth 登录态（如 `CODEX_HOME/auth.json`）由 CLI 自管刷新，宿主负责隔离目录、权限位与生命周期；legacy 与 sidecar 共享同一 Home 锁文件路径与原子锁协议，常驻刷新并发按 H3 策略互斥或隔离。
5. **脱敏与最小暴露**：日志、IPC 诊断、`diagnosticRef` 默认脱敏 API Key、Bearer token、Cookie、`auth.json` 内容；审批拒绝原因不泄露密钥原文；sidecar 不将完整原始 frame 无界推送至 CEO 视图。
6. **Journal 最小化与治理**：默认不落全量 prompt/模型正文，只存控制事实、哈希与受控 ref；文件 `0600`；设定保留期与滚动清理；支持项目删除、退出登录、导出/备份的明确策略。
7. **资源与帧上限**：控制帧默认 1MiB / 硬上限 8MiB；每 session 有界 mailbox 与字节预算，单会话背压不冻结其他会话的共享传输。

## 18. 打包与发布

TypeScript：

- sidecar bundle 由 Agent Interaction 仓库 CI 发布，TK-Money 按 lock 文件获取并校验后放入 ASAR 外；
- TK-Money 构建机不编译 Orca/Agent Interaction 源码；
- 使用 TK-Money 既有 Node.js 运行环境；
- 不重复打入另一份 Node；
- 开发、签名包和隔离测试使用明确不同的数据目录。

Rust：

- 按 darwin-arm64、darwin-x64、win32-x64、linux-x64 提供二进制；
- macOS 签名与 notarization；
- Windows 签名；
- executable bit 和架构校验；
- 版本与协议协商失败时提供可操作诊断。

共同要求：

- Electron 退出、崩溃、更新和重装时的 sidecar 回收；
- 旧 sidecar 不得持有已失效配置继续接收新请求；
- 安装包体积和常驻 RSS 纳入发布记录。

## 19. 验收场景

### AE-01：协议与版本

- TS/RS 均能通过 initialize 协商 `agent-interaction/v1`。
- 不支持版本明确拒绝。
- 旧 generation 的事件不进入新回合。

### AE-02：Codex 与 ACP 公共路径

- 两者使用同一宿主 Client 完成 open/send/cancel/close。
- 核心没有供应商业务分支。
- 事件和失败分类可统一投影。

### AE-03：在途崩溃

分别在 send 前、send 后未回执、回合中流式输出、关闭中杀死 sidecar：

- 不重复发送；
- 不重复建成员或派工；
- 结果未知保持待核对；
- 进程和 Journal 可恢复。

### AE-04：S9 业务不变

真实 `@文案写手 请给我个文案` 与失效模型场景保持九项通过。

### AE-05：权限、访问隔离与受众

- team/private/restricted 不越权，折叠与诊断详情不跨受众合并。
- 原生工具受沙箱与白名单约束，未证明可拦截/约束的原生能力默认关闭；`host/approval` 参数摘要与 generation 绑定生效。
- MCP 工具每次调用仍由宿主入口独立裁决（越权 Grant、超预算、过期令牌均被拒），不依赖 sidecar 审批。
- sidecar 与引擎子进程无法经原生 shell 直接读取 `ade.sqlite`；sidecar 环境变量不含业务库路径。
- sidecar 日志与诊断 ref 无 token、Authorization、Cookie 和 API Key；Journal 文件权限 `0600` 且项目删除触发清理。

### AE-06：进程治理

- Electron 正常退出、强退、sidecar 崩溃、引擎挂死均无未说明的孤儿进程。
- 停止回执区分 `requested` / `turn_ended` / `process_exited` / `tree_cleared` / `unknown`；非 `tree_cleared`（或未满足 §8.2 受控豁免）不得报告已完全回收，`unknown` 在 UI 显示停止状态未确认。
- 双轨运行时 legacy 与 sidecar 对同一 `CODEX_HOME` 使用同一锁文件路径，不出现并发刷新竞态。

### AE-07：Rust 可替换性

同一 conformance fixture 在 TS/RS 上产生等价的公共事件与失败事实，宿主不修改业务代码。

### AE-08：真实打包

签名 Electron 包在隔离环境完成 Codex 和一个 ACP 引擎的真实会话、取消、关闭和重启恢复。

## 20. 完成定义

### TypeScript Agent Interaction 完成

- [ ] Agent Interaction 在独立 Git 仓库中开发，拥有独立版本、CI 和发布物。
- [ ] TK-Money 不包含 Agent Interaction/Orca 源码工作区、submodule、源码 symlink 或相对路径源码 import。
- [ ] 独立 sidecar 与固定协议运行。
- [ ] Orca 来源、许可证和修改清单完整。
- [ ] Codex 切片完成双轨与真实 S9 生产准入；ACP 在端口化解耦后单独接入（未接入前由 `legacy` 承载并显式声明能力不支持）。
- [ ] 技术 Journal、背压和恢复可用。
- [ ] 宿主业务数据库仍由 TK-Money 独占，且 sidecar 与引擎原生工具在真实沙箱测试中无法直接读取或写入 `ade.sqlite`（H1）。
- [ ] H2 双层授权、H3 共享 Home 锁与 CLI 登录态隔离、H4 Journal 治理与精确 `journalAck`/`resumeProof` 语义全部落地（AC-14）。
- [ ] H5 九项跨 backend conformance 测试在 `legacy` 与 `agent-interaction-ts` 上同时通过。
- [ ] backend 受控选择，无在途静默换 backend。
- [ ] S9 与权限回归通过。
- [ ] 崩溃与退出无未说明的重复执行或孤儿进程。
- [ ] 全链路基线和打包真机证据入库。

### Rust 替换就绪

- [ ] Rust 可从任一 conformance 能力开始替换。
- [ ] 宿主无需理解 Rust 内部类型。
- [ ] TS/RS 使用同一协议、事件和错误契约。
- [ ] 可按能力回退到 TS，不回放在途外部动作。
- [ ] 性能与稳定性结论来自同一基准。

## 21. 已作决策

1. 组件正式命名为 **Agent Interaction**。
2. Agent Interaction 使用独立 Git 仓库、独立版本、独立 CI 和独立发布物。
3. TK-Money 只保留薄客户端、协议类型、版本锁与发布产物（“薄”指职责不含 wire 状态机，不限定文件行数），不保存 Agent Interaction 源码工作区。
4. TypeScript 第一版也采用独立 sidecar；宿主管理 sidecar 进程生命周期，sidecar 管理其内部 CLI/app-server/ACP 子进程、进程组与热池。
5. 第一天固定 `agent-interaction/v1`；Rust 若未来立项复用同一协议，不绑定替换时间，TS sidecar 长期达标可不换。
6. Orca TS 按**剔除 `import type` 的运行时闭包 + 显式端口注入**迁移，不复制整个仓库，也不按全类型闭包搬入桌面/PTY 依赖。
7. **Codex 端到端垂直切片先行**；ACP 在端口化解耦后单独迁移，第一阶段允许 ACP、ZCode 与 One-shot CLI 继续由 `legacy` 承载。
8. 宿主独占业务数据库写入且 sidecar 实际访问受沙箱隔离；sidecar 技术 Journal 最小化持久化并遵守 H4 保留/权限/`journalAck` 语义。
9. 默认从 `legacy` 逐步启用，禁止在途请求静默换 backend；双轨期间共享同一 Home 锁路径与登录态互斥规则。
10. 第一版排除共享 Server、多账户托管和完整历史 rewind；上游代码中的这类耦合在迁移边界用端口替换或 `capability_unsupported` 显式拒绝。
11. 授权采用 H2 双层模型：原生工具靠沙箱/白名单与可拦截审批，MCP 工具每次调用由宿主入口独立复检；不依赖单一 `approval` 回调。
12. 性能结论遵守样本规范：n≥5 仅冒烟，确定性基准 n≥100 报 p95，真实模型以 p50/分布与调用次数变化为主口径。
