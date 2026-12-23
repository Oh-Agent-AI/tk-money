# TK-Money V1.5 · Runtime CLI 设置、安装与连接生命周期 SPEC

版本 V1.0 ｜ 2026-12-23 ｜ 实施提案 · 冷启动修订

目标读者：产品负责人、Coding Agent、代码审核人、桌面与真实 Runtime 验收人。

实施基线：`feature/v1.5-d5-e-unification`，已包含聊天/成员统一重构及 schema 53 的工作树。实施前必须重新获取目标分支并记录实际提交，不得假定本提案中的未提交代码已经形成主干基线。

实施状态：首版工程已在 `feature/v1.5-runtime-cli-lifecycle` 实现；验证范围、跳过项和基线失败见 [Runtime CLI 生命周期实施证据](TK_MONEY_V1.5_RUNTIME_CLI_LIFECYCLE_EVIDENCE.md)。

相邻契约：[D5-E 项目工作群 V1.2](TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md)、[D5-E 证据](TK_MONEY_V1.5_D5E_EVIDENCE.md)、D5-F 远程端点绑定（`endpointId`）。本文只定义 Runtime CLI 的发现、安装、登录、更新和连接验证，不改变任务授权、模型预算、Run 快照、WorkerScope 或投递语义。

## 0. 结论

TK-Money 应在现有 **设置 → Runtime/引擎** 中建立统一的 Runtime CLI 生命周期管理：

> **先准确发现用户已有 CLI；对用户明确授权的官方安装提供两阶段确认；安装后分别验证二进制、协议、认证与真实调用；首版不接管用户全局 CLI 的后台自动更新。**

推荐组合：

- 采用 Orca 的路径发现、安装目录补全、Command override 与 Refresh 机制。
- 采用 T3 Code 的 Provider 设置状态机、安装/登录阶段、进度与取消契约。
- 首版只管理用户明确同意安装的 CLI，不引入 Orca/T3 的完整托管 Runtime、token broker、ACP Registry 或远程多环境安装体系。

安装成功、登录成功、协议握手成功、模型可用和真实业务调用成功必须是不同状态，不能用“检测到一个可执行文件”代替全部可用性。

## 1. 背景与现状

### 1.1 当前 Runtime 依赖

| Runtime/功能 | 命令 | 当前连接方式 | 安装责任 |
|---|---|---|---|
| Antigravity | `agy` | `agy acp` / headless | 外部 CLI；桌面 App 不等于 CLI |
| Codex | `codex` | `codex app-server` | 外部 CLI |
| Claude Code | `claude` | structured CLI | 外部 CLI |
| Gemini | `gemini` | structured CLI | 外部 CLI |
| MiniMax Code | `mcode` | ACP / headless | 外部 CLI |
| ZCode | `zcode` | resume CLI / headless | 外部 CLI |
| DeepSeek Harness | `dsh` | ACP | 优先随包 Runtime，可回退外部 CLI |
| MiniMax Media | `mmx` | 媒体生成 CLI | 外部 CLI |
| 本地确定性处理 | `local_builtin` | 内置实现 | 无 Agent CLI |
| 视频处理 | `ffmpeg` / `ffprobe` | 本地媒体工具 | 独立依赖，不混入 Agent 安装器首版 |

### 1.2 已有基础

- `RuntimeInfo` 已有 `available/version/resolvedPath/authStatus/lastRealRun/source`，可继续作为只读状态主体。
- `RUNTIME_DESCRIPTORS` 已统一声明 ACP、Codex app-server、resume CLI、structured CLI 和 builtin 拓扑。
- Windows npm shim、脚本 Node 宿主、版本探测、超时和进程树终止已有实现。
- 执行前已有能力护照、Runtime 可用性、费用和 Run 快照门禁。
- DSH 已有 bundled/external 来源区分和打包验证先例。

### 1.3 当前缺口

1. macOS/Linux 对 `~/.local/bin` 等官方安装目录覆盖不足；Electron GUI 与终端 PATH 可能不同。
2. 没有统一的 `binaryPath` 用户覆盖配置，检测与实际启动不能共同读取一个来源。
3. 未安装时主要显示文本说明，缺少安装计划、确认、进度、取消、日志和重新检测。
4. 安装、认证、协议握手和真实模型调用虽有部分区分，设置页尚未形成统一生命周期。
5. Utility 进程环境可能在启动时固定，外部安装或 PATH 变化后无法可靠刷新。
6. 远程 `endpointId` 仅表示运行端点，尚不能把本地安装器直接复用到远端主机。
7. 首次启动只有“新建项目”和进入项目后的“管家 Runtime 待配置”提示；没有从创建项目、零 Runtime 空状态、安装、登录、验证、默认绑定到返回群聊的连续向导。
8. 当前 CLI 卡片只有探测与实测等操作；新用户仍需自行离开应用安装和登录，跳过配置后的续配入口与安装中断后的恢复路径也未统一。

## 2. 竞品结论

审核版本：Orca `1bd4684e`，T3 Code `b023624e`。

| 机制 | Orca | T3 Code | 本方案取舍 |
|---|---|---|---|
| 用户 CLI 发现 | PATH、登录 shell、版本管理器、常见目录、App 内置 CLI | PATH、登录 shell、厂商目录、逐候选验证 | 采用两者并集的首版子集 |
| 自定义路径 | Command override | `binaryPath` | 必须实现 |
| 官方脚本安装 | 可见终端或文档入口 | 设置页执行并验证 | 两阶段确认后由宿主执行 |
| 私有托管 Runtime | 多 Agent，完整下载与更新 | 核心 Provider 下载/回退 | 后续可选，不进首版 |
| 设置状态 | Installed/Available、更新、路径、权限 | installed/auth/install/auth phase | 采用 T3 式显式阶段 |
| 自动更新 | 模式多且可能默认开启 | 默认关闭、空闲更新 | 首版仅检查与提醒 |
| 远程执行 | 远端 orcad 检测/安装 | Environment server 执行 | D5-F 后续扩展 |
| Antigravity | 用户安装 `agy`，不再托管 | 官方脚本，失败可托管回退 | 首版官方脚本 + 路径修复 |

参考实现：

- Orca Managed Runtime Registry：`src/main/managed-agent-cli/managed-agent-cli-registry.ts`
- Orca Agent Setup Commands：`src/shared/agent-session/lifecycle/launch/agent-session-setup-commands.ts`
- T3 Provider Installation：`apps/server/src/provider/providerInstallation.ts`
- T3 Provider Setup Contracts：`packages/contracts/src/providerSetup.ts`
- T3 Antigravity Installation：`apps/server/src/provider/AntigravityInstallation.ts`

## 3. 目标与非目标

### 3.1 首版目标

1. 设置页统一展示所有 Agent CLI 的安装来源、版本、路径、认证和验证状态。
2. 支持用户填写或选择已有 Binary Path，保存后立即重新检测。
3. 修复 Electron GUI PATH，覆盖官方默认目录与常见版本管理器。
4. 为 Antigravity、Codex、Claude 提供官方安装器的一键安装入口。
5. 其他 Runtime 提供手动安装命令、文档入口、复制命令和安装后重新检测。
6. 安装过程支持进度、超时、取消、有界脱敏日志和失败重试。
7. 安装后自动执行版本和协议验证，不自动发送模型提示词。
8. 登录与安装分离，支持浏览器、device code、终端和凭据引用等交互形态。
9. 保留现有“允许保存未就绪绑定，任务执行前再阻断”的产品行为。
10. 所有安装、更新和删除动作可审计、可取消、归属明确。
11. 提供“创建项目 → 配置首个 Runtime → 默认绑定项目管家 → 返回群聊”的冷启动主路径；零 Runtime 时提供安装、选择已有 CLI 和暂时跳过三个明确选择。
12. 冷启动可跳过、可续配、可在重启后恢复；配置完成后保留原消息草稿并返回原入口，不自动发送消息或触发真实模型调用。

### 3.2 首版非目标

- 不自动后台安装 CLI。
- 不默认修改 `.zshrc`、`.bashrc`、系统 PATH 或全局 npm prefix。
- 不使用 `sudo`，不写系统目录。
- 不默认自动更新用户全局 CLI。
- 不实现 Orca/T3 完整私有托管 Runtime。
- 不实现 Codex managed token broker、多实例 OAuth profile 或 ACP Registry。
- 不在 Renderer 直接执行 shell。
- 不在安装过程中自动登录、发送模型请求、购买额度或执行发布。
- 不把 FFmpeg 安装与 Agent CLI 安装混成同一个操作。
- 不在首版实现远程机器安装；D5-F 另行扩展。
- 不把冷启动做成强制注册、强制安装或强制付费流程；跳过不能阻止创建项目、保存消息与查看本地数据。
- 不因向导完成而自动发送原草稿、创建任务、确认计划、启动真实实测或扩大任何授权。

## 4. 设置页产品方案

### 4.1 信息架构

```text
设置 → Runtime 与引擎
├── 概览
│   ├── 已就绪 Runtime
│   ├── 待登录 / 待验证
│   └── 未安装 / 路径未解析
├── Agent Runtime
│   ├── Antigravity
│   ├── Codex
│   ├── Claude Code
│   ├── Gemini
│   ├── MiniMax Code
│   ├── ZCode
│   └── DeepSeek Harness
│       ├── 内置 Runtime
│       └── 外部 dsh（可选）
├── 媒体依赖
│   └── MiniMax Media（mmx）
└── 本地内置能力
    └── local_builtin
```

每个 Runtime 使用同一卡片骨架，差异来自静态描述表与服务端能力，不在 Renderer 为每家复制一套页面。

### 4.2 卡片内容

```text
Antigravity
────────────────────────────────────────
连接方式：ACP（agy acp）
CLI：未安装 / 已安装 / 自定义路径 / 内置副本（未来）
版本：unknown / x.y.z
路径：未解析 / 绝对路径
认证：未知 / 未登录 / 已登录 / 凭据不可读
协议：未验证 / 验证中 / 已验证 / 失败
真实调用：从未执行 / 最近结果

[安装 CLI] [选择已有 CLI] [重新检测] [登录] [验证连接]
[查看安装方式] [查看日志] [更新]（仅适用时）
```

### 4.3 状态展示原则

| 状态 | 含义 | 不得推导 |
|---|---|---|
| `not_installed` | 未发现可执行文件 | 无法安装、账户无效 |
| `installed` | 文件存在且可执行 | 版本兼容、已登录、可推理 |
| `version_unknown` | 文件存在但版本未解析 | 一定不兼容 |
| `unsupported` | 已明确低于最低版本或协议缺失 | 可自动更新 |
| `auth_missing` | 没有可用认证 | CLI 未安装 |
| `protocol_unverified` | 未完成零提示词握手 | 模型调用失败 |
| `ready` | 当前二进制、认证与协议门禁通过 | 有额度、后续调用必成功 |
| `last_real_run_failed` | 最近一次真实调用失败 | CLI 一定损坏；保留具体原因 |
| `installing` | 安装操作在途 | 已可使用 |
| `uncertain` | 安装/调用回执未明 | 可盲目重复执行 |

`available` 继续表达当前宿主判定的基本可用性，详细原因由新增 setup/probe 状态补充，避免破坏旧消费者。

### 4.4 安装计划确认页

点击“安装 CLI”后先展示：

- Runtime、协议和用途。
- 官方来源域名与完整 URL。
- 当前 OS、架构和 shell。
- 目标安装目录。
- 完整命令的人类可读版本。
- 是否追加进程内 PATH；首版默认不改 shell 配置。
- 网络访问、超时和取消行为。
- 不使用 sudo、不自动登录、不发送提示词的说明。
- 安装后版本与协议验证步骤。

用户确认后返回一个短期 `approvedPlanId`；真正执行只能使用与该计划完全匹配的 ID。

### 4.5 冷启动主路径

首版只维护一条主路径：**先创建项目，再配置该项目管家，最后回到项目群输入第一个目标。** 全局设置仍可独立使用，但不另做一套全局 Runtime 向导。

```mermaid
flowchart TD
    A[首次启动] --> B[欢迎页：创建项目 / 配置 AI / 开始工作]
    B --> C[创建第一个项目]
    C --> D[只读检测本机 Runtime]
    D -->|发现候选| E[选择 Runtime]
    D -->|零 Runtime| F[零状态设置页]
    F -->|安装 Agent CLI| G[安装计划与二次确认]
    F -->|选择已有 CLI| H[Binary Path 与重新检测]
    F -->|暂时跳过| I[返回项目群并保留续配入口]
    G --> J[安装进度 / 取消 / 日志]
    J --> E
    H --> E
    E --> K[登录或配置 CLI 自有凭据]
    K --> L[Binary / Auth / Protocol 验证]
    L --> M[设为该项目管家 Runtime]
    M --> N{用户是否单独点击真实实测}
    N -->|是| O[L4 最小真实调用]
    N -->|稍后| P[完成页]
    O --> P
    P --> Q[返回项目群并恢复草稿]
    Q --> R[用户自行发送第一个经营目标]
```

冷启动约束：

1. 新项目创建不依赖 Runtime；零 Runtime 不影响项目、群消息、任务草稿和本地数据保存。
2. 首次自动检测只做有界、只读的路径和版本库存探测，不安装、不登录、不发送模型提示词。
3. 安装、登录、协议验证和真实实测是不同步骤，向导不能用一个“连接成功”覆盖全部状态。
4. 用户从哪个入口进入，完成后就返回哪个入口；首版主路径的完成入口是项目工作群。
5. 任何失败都停留在真实失败阶段，提供重试、查看日志、换 Runtime、选择已有 CLI 和暂时跳过。
6. 冷启动只编排现有服务，不新增第二套安装器、认证存储、Runtime 绑定或任务执行路径。

### 4.6 首次启动、零 Runtime 与跳过续配

#### 首次启动判定

- 新库且没有项目、没有冷启动记录时，欢迎页展示三步概览：“创建项目 → 配置管家 → 开始工作”，主按钮为“创建第一个项目”。
- 已有项目的历史库升级后不强弹全屏向导；仅在实际 Runtime 缺口出现时显示可关闭的项目内提示和“继续配置”。
- 已完成或明确跳过的用户，后续启动不重复播放欢迎页；新建另一个项目时沿用该项目实际绑定状态。
- 冷启动记录是否存在不能改变执行层门禁；每次真实执行仍按当前 Run 快照重新验证 Runtime。

#### 零 Runtime 空状态

零 Runtime 指没有检测到可供项目管家选择的 Agent Runtime；`local_builtin`、FFmpeg 和媒体 CLI 不能冒充管家 Agent。bundled DSH 可进入配置时走“发现候选”分支，否则在零状态中展示“内置不可用”的实际原因。

空状态必须提供三个同级、清晰的动作：

| 动作 | 后续页面 | 结果 |
|---|---|---|
| 安装 Agent CLI | Runtime 选择与安装计划 | 只进入计划，不立即执行脚本 |
| 使用电脑里已有的 CLI | 路径扫描与 Binary Path | 保存后立即重新检测 |
| 暂时跳过 | 返回原项目群 | 保存消息但不生成模型回复 |

零状态同时说明“安装 CLI”和“配置模型/API Key”分别解决什么问题。API Key 只在对应 Runtime 的认证方式支持时出现；首版不展示尚未实现的纯 SDK Provider。

#### 跳过与续配

- 跳过只记录向导 UI 状态，不写入虚假的 Runtime ready，也不禁用后续设置入口。
- 项目群保留一条紧凑提示：“管家尚未配置，消息会保存但不会生成回复”，操作为“继续配置”和“关闭提示”。
- 关闭提示只影响当前提示展示，不清除可恢复的向导进度。
- 续配时根据最新 Binary/Auth/Protocol 和现有成员绑定重新计算步骤，不能盲目回到上次页面。
- 从任务执行阻断进入时，错误页提供“修复此 Runtime”深链；修复后返回原任务详情，仍需用户再次明确启动。

### 4.7 冷启动状态与恢复契约

新增共享类型建议：

```ts
type RuntimeOnboardingStep =
  | 'create_project'
  | 'discover'
  | 'choose_source'
  | 'install'
  | 'authenticate'
  | 'verify'
  | 'bind_manager'
  | 'complete'

type RuntimeOnboardingOrigin =
  | { kind: 'global_board' }
  | { kind: 'project_team'; projectId: string }
  | { kind: 'project_manager_settings'; projectId: string }
  | { kind: 'task_runtime_gate'; projectId: string; taskId: string }

interface RuntimeOnboardingState {
  schemaVersion: 1
  status: 'not_started' | 'in_progress' | 'skipped' | 'completed'
  projectId: string | null
  activeRuntimeId: RuntimeProviderId | null
  step: RuntimeOnboardingStep
  origin: RuntimeOnboardingOrigin
  updatedAt: string
  skippedAt: string | null
  completedAt: string | null
}
```

规则：

1. 状态存入现有 `app_settings` 的单一版本化记录；首版不为此新增数据库表。
2. `step` 是导航提示，不是 Runtime 能力事实。读取时用实际安装 operation、RuntimeInfo、Auth/Protocol 观测和成员绑定校正。
3. `origin` 只允许宿主定义的有限联合类型，不接受任意 URL、命令或外部跳转目标。
4. 不保存 token、OAuth code、安装脚本内容、完整环境变量或无限日志。
5. 安装计划审批过期后必须重新确认；应用重启不能自动重放安装脚本。
6. 安装中断或回执不明时先复用第 8 节的对账与恢复；认证中断只回到 Auth，不自动发起第二次登录。
7. 应用内切换向导与群聊时必须保留 Composer 草稿；重启后的草稿恢复沿用各会话已有能力，本 SPEC 不新增另一套草稿数据库。
8. 多次打开向导、重复点击完成和跨窗口读取必须幂等，不能重复绑定、重复实测或重复发送消息。

建议 IPC：

```text
runtime.onboarding.get
runtime.onboarding.start({ projectId, origin })
runtime.onboarding.skip({ projectId })
runtime.onboarding.resume({ projectId })
runtime.onboarding.complete({ projectId, runtimeId })
```

`complete` 只完成向导记录；Runtime 选择、安装、登录和成员保存继续走各自已有/本文定义的 IPC。宿主必须校验项目存在、Runtime 与项目匹配，以及完成时实际绑定一致。

### 4.8 默认管家绑定与完成返回

首个 Runtime 的“默认绑定”只表示**当前项目的 Manager 绑定**，不得隐式修改全局默认、其他项目、Worker 角色、模型、预算或权限。

1. 只有用户选择了 Runtime，并明确保留“设为该项目管家”选项时才保存。
2. 新项目没有 Manager 绑定时可默认勾选；已有绑定时默认保留原值，替换必须再次明确确认。
3. 多个 Runtime 可用时不由宿主猜测用户偏好；用户选择后才进入绑定步骤。
4. 保存复用统一成员资料与 `team_member_runtime_prefs`，scope 为当前项目 Manager；其他成员继续按现有优先级继承。
5. L1 Binary、L2 Auth、L3 Protocol 均通过时显示“连接已就绪”；允许保存未就绪绑定，但向导仍停留在对应缺口步骤。
6. L4 RealRun 不是完成向导的强制条件。完成页必须单独显示“真实实测：未执行 / 成功 / 失败及原因”。
7. 用户点击“实测一次”才执行最小真实调用；结果无论成功失败都回到完成页，不自动换 Runtime 或重试扣费。
8. 点击“开始对话”后关闭向导并返回 `origin`；项目群聚焦 Composer、恢复草稿，由用户自行点击发送。
9. 完成操作不自动创建任务、确认计划、批准工具、提交交接或发布产物。

完成页建议固定为：

```text
项目管家已配置
Runtime：用户选择的 Runtime 与版本
绑定范围：当前项目 · 管家
Binary / Auth / Protocol：逐项状态
真实实测：未执行 / 最近结果

[开始对话] [实测一次] [查看 Runtime 设置]
```

## 5. 总体架构

```mermaid
flowchart TB
    UI[设置 → Runtime 与引擎] --> Contract[类型化 Runtime Setup IPC]
    Onboarding[首次启动 / 项目续配向导] --> Contract
    Contract --> SetupSvc[RuntimeSetupService\n状态聚合 / 操作串行 / 审计]
    SetupSvc --> Registry[RuntimeCliRegistry\n宿主静态描述表]
    SetupSvc --> Discovery[RuntimeCommandResolver\noverride / PATH / 安装目录 / shell刷新]
    SetupSvc --> Installer[RuntimeInstallService\n计划 / 审批 / 执行 / 取消 / 日志]
    SetupSvc --> Auth[RuntimeAuthService\nbrowser / deviceCode / terminal / credentials]
    SetupSvc --> Probe[RuntimeProbeService\nversion / protocol / auth / realRun]
    Discovery --> Existing[用户 CLI 与 bundled DSH]
    Installer --> Official[厂商官方安装器]
    Auth --> CliAuth[CLI 自有凭据与 OAuth 流程]
    Probe --> Passport[能力护照 / 适配器验证记录]
    SetupSvc --> Store[RuntimeInfo + SetupState + OnboardingState\napp_settings / 审计 / 现有观测表]
    Store --> UI
    Store --> Onboarding
    Existing --> Executor[现有 AgentSession / TaskExecutor]
    Official --> Existing
    Passport --> Executor
```

### 5.1 模块边界

- `RuntimeCliRegistry`：只声明命令、目录、官方安装/登录元数据和最低版本；模型与聊天内容不可修改。
- `RuntimeCommandResolver`：检测和实际启动共用的唯一命令解析入口。
- `RuntimeInstallService`：处理安装计划、审批、进程、日志、取消和安装后验证；不决定任务授权。
- `RuntimeAuthService`：编排 CLI 自有登录流程，不读取或复制用户 token。
- `RuntimeProbeService`：分别执行版本、协议和真实调用探测，结果分开记录。
- `RuntimeSetupService`：面向 IPC 聚合状态、串行化操作并保存冷启动导航记录，不变成新的执行器；向导步骤必须由实际 Runtime 状态校正。
- 现有 `AgentSessionService/TaskExecutor`：继续负责真实执行、会话、权限与费用。

## 6. Runtime 静态描述表

新增宿主拥有的声明式注册表，建议放在 `src/shared/runtime-cli-descriptors.ts`（纯数据）与 `src/utility/runtime/setup/runtime-cli-registry.ts`（Node 侧命令构造）。

```ts
type RuntimeCliId = Exclude<RuntimeProviderId, 'local_builtin'>

interface RuntimeCliDescriptor {
  runtimeId: RuntimeCliId
  binaryNames: string[]
  kind: 'agent' | 'media'
  driverKind: RuntimeDriverKind
  defaultInstallDirs: Partial<Record<NodeJS.Platform, string[]>>
  installer?: {
    strategy: 'official_script'
    posixUrl?: string
    windowsUrl?: string
    documentationUrl: string
  }
  manualInstall?: {
    commands: Partial<Record<NodeJS.Platform, string[]>>
    documentationUrl: string
  }
  version: {
    args: string[]
    minimum?: string
    protocolArgs?: string[]
  }
  auth: {
    methods: Array<'browser' | 'deviceCode' | 'terminal' | 'credentials'>
    documentationUrl: string
  }
  supportsManagedRuntime: false
}
```

约束：

1. 描述表是宿主代码，不接受模型、MCP、项目文件或 Renderer 动态增删。
2. `binaryNames` 支持 `agy/antigravity` 等兼容别名，但实际启动仍使用解析后的同一 `ResolvedCommand`。
3. `supportsManagedRuntime` 首版固定为 `false`。
4. `local_builtin` 和 bundled DSH 不显示外部安装按钮。
5. 安装与登录文档链接必须是 `https:`，禁止 `javascript:`、文件 URL 或聊天提供链接。

## 7. Binary Path 与路径发现

### 7.1 统一优先级

```text
显式 binaryPath override
→ 当前进程 PATH
→ 登录 shell / GUI PATH 补全
→ 官方与常见安装目录
→ bundled Runtime（仅声明支持的 Runtime）
→ 私有托管副本（未来，且必须显式启用）
```

用户显式路径优先；安装目录只追加，不遮蔽用户已有版本。

### 7.2 自定义 Binary Path

新增设置：

```ts
interface RuntimeCliOverride {
  runtimeId: RuntimeProviderId
  binaryPath: string | null
  updatedAt: string
}
```

规则：

- 支持绝对路径与 `~/` 展开。
- 裸命令名允许，但仍经统一 PATH 解析。
- 首版只保存 executable path，不接受任意 shell 字符串、管道、重定向或 env 赋值。
- 需要固定 prefix args 的 Runtime 由宿主描述表持有，首版不开放任意参数输入。
- Windows 保留现有 `.cmd/.bat/.ps1/.js` shim 解析，不退化为不受控 `shell: true`。
- 保存后立即使对应 Runtime 的路径、版本和协议缓存失效。
- 自定义路径存在时，官方安装和自动更新入口禁用，避免覆盖用户 wrapper 或包管理器。
- 启动前再次检查文件存在、可执行和项目/端点归属。

### 7.3 默认目录补全

首版至少覆盖：

| 平台 | 追加目录 |
|---|---|
| macOS/Linux | `~/.local/bin`、`~/.bun/bin`、`~/.volta/bin`、`~/.asdf/shims`、mise/fnm 现有可解析目录 |
| macOS | `/opt/homebrew/bin`、`/usr/local/bin`、`~/Library/pnpm` |
| Linux | `/usr/local/bin`、`~/.local/share/pnpm`、Linuxbrew 既有目录 |
| Windows | `%APPDATA%\npm`、`%LOCALAPPDATA%\agy\bin`、现有 Codex 安装目录 |
| Antigravity | macOS/Linux `~/.local/bin/agy`；Windows 既有 agy fallback |

后续再按真实需求增加 nvm 全版本枚举、Nix、Snap、WSL 和更多包管理器，不首版复制 Orca 的全部目录表。

### 7.4 逐候选验证

同一 PATH 中可能存在损坏 shim。对 `agy/codex/claude` 等关键 Runtime：

1. 收集所有候选，不在第一个文件存在时立即结束。
2. 文件存在性库存探测与进程版本探测分开。
3. 版本/协议探测时按顺序尝试候选，跳过不可执行、损坏 shim 或明确不兼容版本。
4. 记录最终 `resolvedPath` 和失败候选原因，不泄露完整环境变量。
5. 版本解析失败可标 `unknown`；明确协议不支持或低于最低版本才标 `unsupported`。

### 7.5 GUI PATH 刷新

- Main 启动时进行静态目录补全，不阻塞窗口。
- 登录 shell 探测异步执行，使用有界输出、10 秒超时和宿主持有进程清理。
- Utility 不永久依赖 fork 时的旧 PATH；手动 Refresh 和安装完成后传递新的 setup environment generation。
- 刷新只重建未就绪 Runtime 的探测缓存，不打断活跃 Session/Run。
- Windows 合并用户与系统 PATH 的实现可后置，但接口必须保留平台适配。
- 后台探测注入 `MISE_OFFLINE=1`，避免健康检查触发 mise 联网安装。

## 8. 安装契约与状态机

### 8.1 安装计划

```ts
interface RuntimeInstallPlan {
  planId: string
  runtimeId: RuntimeProviderId
  strategy: 'official_script'
  platform: NodeJS.Platform
  arch: string
  sourceUrl: string
  documentationUrl: string
  displayCommand: string
  installDir: string
  modifiesShellProfile: false
  requiresNetwork: true
  usesSudo: false
  timeoutMs: number
  createdAt: string
  expiresAt: string
  planHash: string
}

interface RuntimeInstallApproval {
  planId: string
  planHash: string
  approvedAt: string
}
```

计划由宿主生成，短期有效；执行时重新核对平台、Runtime、URL、命令和当前 override。计划过期或任何字段变化都必须重新确认。

### 8.2 安装状态

```ts
type RuntimeInstallPhase =
  | 'idle'
  | 'waiting_approval'
  | 'running'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'uncertain'

interface RuntimeInstallState {
  operationId: string
  runtimeId: RuntimeProviderId
  phase: RuntimeInstallPhase
  planHash: string | null
  startedAt: string | null
  finishedAt: string | null
  executablePath: string | null
  version: string | null
  errorCode: string | null
  message: string | null
  logRef: string | null
  canCancel: boolean
}
```

首版官方脚本不一定提供可靠字节进度，因此使用阶段和日志活动，不伪造百分比。

### 8.3 执行规则

- 仅 `cli_agy`、`cli_codex`、`cli_claude` 在首版开放官方脚本安装。
- Renderer 不传命令文本，只传 `runtimeId + approvedPlanId`。
- POSIX 使用固定 shell 与宿主静态命令；Windows 使用固定 PowerShell 参数模板。
- `stdin` 默认关闭或忽略，交互式脚本不能无限等待。
- 总超时建议 15 分钟；取消时终止宿主持有的进程组/进程树。
- 不使用 sudo，不自动接受厂商其他提示。
- 安装前将厂商目录追加到本次探测环境，不覆盖已有 PATH。
- 安装后必须重新解析命令并成功执行 `--version`。
- ACP/app-server 协议验证作为独立后续步骤，不以版本退出码代替。
- 安装器原始输出保留有界、脱敏尾部日志，建议最多 64KiB；不得记录 token、OAuth code 或完整凭据环境。
- 同一 Runtime 同时最多一个安装操作；重复点击返回当前 operationId。
- 操作已越过外部安装边界而进程回执未明时为 `uncertain`，禁止自动重跑；先检查目标二进制与版本。
- 安装成功后自动刷新设置状态，但不自动修改现有项目绑定。

### 8.4 首版安装来源

| Runtime | POSIX | Windows | 备注 |
|---|---|---|---|
| Antigravity | `https://antigravity.google/cli/install.sh` | 官方 `install.ps1` | 默认目录 `~/.local/bin/agy` 或 LocalAppData |
| Claude | `https://claude.ai/install.sh` | 官方 `install.ps1` | 装后验证 `claude --version` |
| Codex | OpenAI 官方安装器 | OpenAI 官方安装器 | 保留现有 npm 手动安装说明作为回退 |

其他 Runtime 首版提供手动命令与文档：

- Gemini：`npm i -g @google/gemini-cli`
- MiniMax Code：`npm i -g @minimax-ai/code`
- ZCode：桌面版或 `npm i -g @zcode/cli`
- MiniMax Media：`npm i -g mmx-cli`
- 外部 DSH：桌面版或现有手动安装方式

后续若开放 npm 一键安装，必须先识别包管理器所有权、目录可写性和全局安装副作用，不能直接把所有 Runtime 套用同一个 npm 命令。

## 9. 登录与认证生命周期

### 9.1 与安装分离

```ts
type RuntimeAuthPhase =
  | 'idle'
  | 'starting'
  | 'waiting_user'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

type RuntimeAuthInteraction =
  | { kind: 'browser'; authorizationUrl: string; canPasteCallback: boolean }
  | { kind: 'deviceCode'; authorizationUrl: string; userCode: string | null }
  | { kind: 'terminal'; message: string; acceptsInput: boolean }
  | { kind: 'credentials'; fields: Array<{ key: string; label: string; secret: boolean }> }
```

### 9.2 首版策略

- Antigravity：优先复用 `agy` 自有 Google 登录、`agy acp --login` 或 device/code 流程。
- Codex：可复用现有 app-server 的登录能力；未实现应用内登录前提供 `codex login` 手动入口。
- Claude：提供 `claude auth login` 手动/终端流程。
- 其他 Runtime：显示厂商文档与命令，不伪造统一 OAuth。
- 远程回调和 SSH tunnel 场景不在首版承诺，D5-F 单独处理。

### 9.3 凭据边界

- CLI 凭据默认继续由 CLI 自己保存。
- TK-Money 不读取、不复制、不输出 token。
- 必须支持 API key 的 Runtime 只保存 SecretReference， secret 值使用既有安全存储；不得进入 `RuntimeInfo`、日志、审计正文或聊天。
- 设置页只显示 `ready/missing_auth/unknown/locked` 等状态。
- 登录子进程环境与实际会话读取的 home/profile 必须一致。
- 选择实例认证方式时，清除冲突的继承环境变量，避免意外走另一账户；首版只实现有实测依据的 Runtime。
- 认证完成后重新验证协议，不自动发送收费提示词。

## 10. 连接验证与真实调用

### 10.1 四级验证

| 级别 | 验证 | 是否发模型请求 | 默认时机 |
|---|---|---:|---|
| L1 Binary | 文件、版本、基本命令 | 否 | 检测/安装后 |
| L2 Protocol | ACP initialize、app-server 握手、宿主 MCP 状态 | 否 | 用户点击或执行前 |
| L3 Auth | CLI 认证状态或登录流程回执 | 否（按 CLI 实现） | 登录后/状态查询 |
| L4 Real Run | 最小只读真实回合 | 是 | 用户明确点击或验收 |

### 10.2 真实调用

- L4 必须单独确认，展示 Runtime、模型、可能的套餐/费用和只读提示词。
- 使用隔离项目与无敏感随机样本，不执行文件写入、浏览器、发布或外部动作。
- 结果写入 `lastRealRun`，保留模型、时间、错误和费用可知性；未知费用保持未知。
- 配额不足、模型未选择或认证失败是明确阻断，不自动换 Runtime。
- Codex persistent、ZCode resume 和 Antigravity ACP 按各自适配器验证，不能以 CLI `--version` 成功替代。

## 11. 更新与删除

### 11.1 首版更新策略

- 默认 `check_only`：检查版本并提示，不自动执行。
- 用户点击更新后生成独立更新计划并再次确认。
- 识别自定义路径、包管理器、只读目录和桌面 App 所有的 CLI，不能统一调用 Runtime 自带 update。
- 有活跃 Run/Session 引用时不更新当前二进制；等待空闲或提示用户。
- 更新后重新执行 L1/L2 验证，失败保留旧事实与明确错误。
- 不修改已创建 Run 的 Runtime/model 快照。

### 11.2 Antigravity 自更新

如实测确认需要，可在 TK-Money 管理的 `agy` 子进程环境中设置：

```text
AGY_CLI_DISABLE_AUTO_UPDATE=true
```

该变量只进入子进程，不写用户全局环境。是否使用及最低版本必须由本机实测确认，不能直接复制竞品版本门槛。

### 11.3 删除

首版只提供：

- 清除 TK-Money 的 `binaryPath` override。
- 清除探测缓存。
- 打开厂商卸载说明。

首版不卸载用户全局 CLI，不删除 CLI 凭据、配置目录或用户项目文件。

## 12. IPC 与存储

### 12.1 IPC 建议

```ts
interface RuntimeSetupApi {
  getState(runtimeId: RuntimeProviderId): Promise<RuntimeSetupView>
  listStates(): Promise<RuntimeSetupView[]>
  refresh(input?: { runtimeId?: RuntimeProviderId; forceShell?: boolean }): Promise<RuntimeSetupView[]>
  setBinaryPath(input: { runtimeId: RuntimeProviderId; binaryPath: string | null }): Promise<RuntimeSetupView>
  prepareInstall(runtimeId: RuntimeProviderId): Promise<RuntimeInstallPlan>
  startInstall(input: { planId: string; planHash: string }): Promise<RuntimeInstallState>
  cancelInstall(operationId: string): Promise<RuntimeInstallState>
  getInstallLogs(operationId: string): Promise<{ text: string; truncated: boolean }>
  prepareAuth(runtimeId: RuntimeProviderId): Promise<RuntimeAuthState>
  respondAuth(input: { operationId: string; response: string }): Promise<RuntimeAuthState>
  cancelAuth(operationId: string): Promise<RuntimeAuthState>
  verify(input: { runtimeId: RuntimeProviderId; level: 'binary' | 'protocol' | 'auth' }): Promise<RuntimeSetupView>
  runRealProbe(input: { runtimeId: RuntimeProviderId; approved: true }): Promise<RuntimeTestResult>
  getOnboarding(): Promise<RuntimeOnboardingState>
  startOnboarding(input: { projectId: string; origin: RuntimeOnboardingOrigin }): Promise<RuntimeOnboardingState>
  skipOnboarding(input: { projectId: string }): Promise<RuntimeOnboardingState>
  resumeOnboarding(input: { projectId: string }): Promise<RuntimeOnboardingState>
  completeOnboarding(input: { projectId: string; runtimeId: RuntimeProviderId }): Promise<RuntimeOnboardingState>
}
```

所有新增频道沿 `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts`、`src/utility/index.ts` 核对类型和转发白名单。安装/更新属于宿主管理操作，权限边界高于普通只读检测。

### 12.2 存储

首版无需新增业务 schema：

- `binaryPath` override 可存 `app_settings` 的宿主设置键，使用 schema 校验。
- 冷启动导航记录使用 `runtime_onboarding_v1`，只保存第 4.7 节定义的 UI 状态；安装 operation、Auth/Protocol 观测和成员绑定仍以各自数据源为准。
- 安装状态以内存 operation + 有界审计日志为主；需要断线恢复时持久化 operation 快照。
- 协议验证复用现有 Runtime adapter observation / 能力护照记录。
- 真实调用复用 `lastRealRun` 与现有审计。
- SecretReference 不与普通设置 JSON 混存明文。
- 安装日志写宿主私有数据目录，设置页通过受控接口读取尾部。

### 12.3 审计

至少记录：

- 安装计划生成与用户确认。
- 冷启动开始、跳过、续配和完成；只记录项目、Runtime、原入口类型与结果，不记录消息草稿或凭据。
- 安装开始、取消、成功、失败、uncertain。
- Binary Path 设置与清除。
- 登录开始、成功、失败和取消（不含 code/token）。
- 协议验证与真实调用结果。
- 更新计划与执行结果。

审计字段包含 runtimeId、operationId、planHash、来源域名、平台、版本、退出码和脱敏原因；不记录完整环境、密钥或 OAuth 回调参数。

## 13. 安全与故障处理

1. 官方 URL、命令模板、安装目录均由宿主静态描述表控制。
2. Renderer 不能提交任意 shell、PowerShell、npm 包名或下载 URL。
3. 安装前显示来源与命令，执行只接受匹配的计划哈希。
4. 安装与更新不使用 sudo，不默认修改 shell profile。
5. 所有子进程有超时、输出上限、取消和进程树清理。
6. 下载/安装错误保留有界脱敏日志；不能因日志失败把成功安装改为模型可用。
7. 二进制、协议、认证、真实调用分别失败，错误码不互相覆盖。
8. 外部安装回执不明时先检查磁盘与进程，不自动执行第二次安装。
9. 活跃 Session/Run 不因 Refresh、路径变化或更新被中断。
10. 自定义路径在启动前重新验证，拒绝不存在的文件和明显 shell 语法。
11. 后台探测不能触发包管理器自动下载或钥匙串反复弹窗。
12. 真实模型调用必须单独授权，不随安装、登录或协议验证自动发生。

建议错误码：

```text
RUNTIME_CLI_NOT_FOUND
RUNTIME_BINARY_NOT_RUNNABLE
RUNTIME_VERSION_UNKNOWN
RUNTIME_VERSION_UNSUPPORTED
RUNTIME_PROTOCOL_UNSUPPORTED
RUNTIME_AUTH_REQUIRED
RUNTIME_AUTH_INTERACTION_FAILED
RUNTIME_INSTALL_PLAN_EXPIRED
RUNTIME_INSTALL_PLAN_MISMATCH
RUNTIME_INSTALL_ALREADY_RUNNING
RUNTIME_INSTALL_TIMEOUT
RUNTIME_INSTALL_CANCELLED
RUNTIME_INSTALL_RECEIPT_UNKNOWN
RUNTIME_INSTALL_VERIFY_FAILED
RUNTIME_UPDATE_ACTIVE_SESSION
RUNTIME_REAL_PROBE_REQUIRED
```

## 14. D5-F 远程扩展边界

首版所有安装操作仅针对当前桌面宿主。未来远程化必须满足：

1. `endpointId` 指向一个已验证、具备宿主管理能力的远端 Runtime Server。
2. 检测、安装、登录和更新都在目标端点执行，桌面不猜测远端 PATH。
3. IPC/ RPC 请求带 `endpointId + environmentRevision + operationId`，防止重连后装错主机。
4. 远程安装权限与普通项目读取分离，远程客户端可只读。
5. OAuth 使用 device code、客户端回调桥或粘贴 code；不能假定远端 localhost 回调能被本机浏览器访问。
6. 远端二进制和 Run/Session 快照一致，端点切换不混用 `nativeSessionId`。
7. 远程安装是独立里程碑，不通过给首版 IPC 塞一个可选 `endpointId` 就宣称完成。

## 15. 私有托管 Runtime（后续可选）

只有产品明确要求“无用户 CLI 也能运行”时才启动。最低要求：

- 安装到 TK-Money 私有数据目录，不写用户全局目录。
- 用户 CLI、显式 override 和托管副本的优先级只有一套规则。
- 官方 manifest、平台/架构和撤回版本验证。
- SHA-256/SHA-512、大小上限、磁盘预检和临时目录。
- 多进程锁、原子版本切换、安装完成标记。
- 运行中版本租约，旧版本保留到 Session/Run 结束。
- 取消、失败清理、断线恢复和审计。
- 自动更新默认关闭。
- macOS 签名/quarantine、Windows 文件锁和 Linux libc 变体实测。

首版不得为了 Antigravity 直接移植 T3 的 2000 行托管安装器。

## 16. 分阶段实施

### Batch R0 · 基线与只读审计

- 固定当前 RuntimeInfo、检测路径、设置入口和真实 Runtime 证据。
- 枚举所有 `resolveCliCommand` 调用与启动器，确认检测/执行分叉。
- 记录 Codex、ZCode、Antigravity 当前本机阻断，不修改用户安装。
- 为路径、安装计划、状态机和安全边界先写失败用例。

### Batch R1 · 路径发现与设置状态（P0）

- 实现统一 `RuntimeCommandResolver` 与 `binaryPath`。
- 检测和实际启动共用 `ResolvedCommand`。
- 补 `~/.local/bin` 等目录、逐候选验证、GUI Refresh 和 `MISE_OFFLINE=1`。
- 设置卡片展示 Binary/Auth/Protocol/RealRun 分层状态。
- 实现 `RuntimeOnboardingState`、类型化 IPC、零 Runtime 空状态和跳过/续配基础。
- 其他 Runtime 提供文档与复制命令。

验收：RCL-01～RCL-08。

### Batch R2 · 官方安装器（P1）

- 实现计划、审批、operation、取消、日志和审计。
- 将零 Runtime 的“安装 Agent CLI”接入统一安装计划，向导不自行拼接命令。
- 接入 Antigravity、Codex、Claude 官方安装器。
- 安装后自动版本验证与强制 Refresh。
- 自定义路径时禁用覆盖安装。

验收：RCL-09～RCL-14。

### Batch R3 · 登录与分级验证（P1）

- 实现 Auth 状态机和至少 browser/deviceCode/terminal 中实际需要的路径。
- 向导复用同一 Auth/Probe 状态，失败后进入对应阶段，不另存“已连接”布尔值。
- 接 L1/L2/L3；L4 真实调用单独确认。
- 登录后刷新协议状态，不自动推理。

验收：RCL-15～RCL-18 与真实 Runtime H 系列。

### Batch R4 · 冷启动串联与默认绑定（P1）

- 实现首次欢迎页、创建项目后配置、零 Runtime 三分支和项目内续配提示。
- 完成项目 Manager 范围绑定，复用统一成员资料，不修改全局与其他角色默认。
- 实现完成页、原入口返回、应用内草稿恢复和真实实测单独确认。
- 覆盖重启恢复、重复完成、多窗口、历史库升级与任务门禁深链返回。
- 在全新应用数据目录执行真实 Electron 冷启动验收。

验收：RCL-21～RCL-33。

### Batch R5 · 更新、托管与远程（后续独立批准）

- 包管理器感知更新。
- 私有托管 Runtime。
- D5-F 远端安装与 OAuth 回调。
- ACP Registry 暂不在本路线默认范围。

## 17. 验收矩阵

| ID | 场景 | 必须观察 |
|---|---|---|
| RCL-01 | macOS 仅在 `~/.local/bin/agy` 安装 | 无 shell PATH 也能解析绝对路径 |
| RCL-02 | 用户 CLI 与默认目录多版本并存 | 显式 override 优先，其他目录不遮蔽用户 PATH |
| RCL-03 | 第一个 PATH 候选为损坏 shim | 跳过并验证后续候选，记录原因 |
| RCL-04 | 设置/清除 binaryPath | 缓存失效，检测与启动路径一致 |
| RCL-05 | 自定义路径含 `~`、空格、Windows shim | 安全解析，不经过任意 shell |
| RCL-06 | GUI 启动后外部安装 CLI | Refresh 后无需重启即可发现，活跃会话不受影响 |
| RCL-07 | mise shim 未安装对应工具 | 后台探测零联网安装，失败有界 |
| RCL-08 | bundled DSH 与外部 dsh | 来源与优先级明确，不显示错误的外部安装按钮 |
| RCL-09 | 安装计划被改 URL/命令/Runtime | planHash 不匹配，执行前拒绝 |
| RCL-10 | Renderer 提交自定义命令 | IPC 契约拒绝，宿主不执行 |
| RCL-11 | 安装中超时/取消 | 进程树退出、状态正确、日志有界 |
| RCL-12 | 重复点击与并发安装 | 同一 Runtime 一个 operation，不重复脚本 |
| RCL-13 | 安装成功但 PATH 未刷新 | 追加安装目录、版本验证后成功，无重启要求 |
| RCL-14 | 安装器回执丢失但二进制已存在 | 先对账，不自动二次安装；状态可恢复 |
| RCL-15 | 安装成功但未登录 | Binary 成功、Auth 缺失、Protocol/RealRun 不冒充通过 |
| RCL-16 | 登录等待用户时取消 | 子进程退出，无 token/code 入日志 |
| RCL-17 | 协议握手失败 | 明确原因，不自动发模型请求或换 Runtime |
| RCL-18 | 真实调用配额/模型错误 | lastRealRun 记录真实原因，未知费用不按零计 |
| RCL-19 | 活跃 Run 时 Refresh/更新 | 不打断 Run，不改变执行快照 |
| RCL-20 | 卸载/清理设置 | 只清 override/缓存，不删用户 CLI 与凭据 |
| RCL-21 | 全新数据目录、零项目、零外部 Agent CLI | 展示三步欢迎页与创建项目主按钮；不自动安装、登录或发模型请求 |
| RCL-22 | 零 Runtime 创建项目并保存群消息 | 项目与消息保存成功；明确显示管家未配置，不生成虚假回复 |
| RCL-23 | 零 Runtime 空状态 | 同时提供安装、选择已有 CLI、暂时跳过；`local_builtin`/媒体 CLI 不冒充管家 |
| RCL-24 | 从向导安装首个 CLI | 先计划后确认；装后 Refresh 与分级状态正确，回到用户选择的 Runtime |
| RCL-25 | 从向导选择已有 Binary Path | 复用统一 Resolver，检测与实际启动路径一致，无需重启应用 |
| RCL-26 | 暂时跳过、关闭提示、重启后继续配置 | 不强弹向导；续配按最新实际状态进入正确步骤 |
| RCL-27 | 安装或认证途中退出应用 | 重启先对账；不自动重放安装、登录或真实调用，不重复扣费 |
| RCL-28 | 多 Runtime 或项目已有管家绑定 | 不猜测选择、不覆盖已有绑定；替换需明确确认，只影响当前项目 Manager |
| RCL-29 | Binary/Auth/Protocol 任一步失败 | 完成页不冒充 ready；显示真实阶段，可重试、换 Runtime、查看日志或跳过 |
| RCL-30 | L1～L3 通过但从未真实实测 | 允许完成并显示 RealRun 未执行；只有用户点击才执行一次最小调用 |
| RCL-31 | 从群聊或任务门禁进入并完成 | 返回原入口、应用内草稿保留；不自动发送消息、启动任务或确认计划 |
| RCL-32 | 重复点击完成、多窗口同时续配 | 向导与绑定幂等；不重复实测、发消息、创建任务或扩大绑定范围 |
| RCL-33 | 历史库升级且已有项目 | 不强播首次欢迎页；仅按实际 Runtime 缺口显示可关闭提示与续配入口 |

真实桌面至少覆盖：

- macOS Finder/Dock 启动与终端启动两种 PATH 环境。
- Windows（实现对应平台时）PowerShell 安装、shim 和进程组取消。
- 设置页与冷启动向导在 1440/1100/800 三宽度下完成真实 Electron 操作。
- 全新应用数据目录执行“零项目、零 CLI → 创建项目 → 安装/选择 Runtime → 登录与协议验证 → 绑定管家 → 返回群聊”完整链路。
- 跳过、关闭提示、应用重启和再次进入后的可见状态。
- 安装计划、进度、日志、失败、认证和协议状态。
- 安装全程不启动模型；真实调用必须另行点击。

真实 Runtime H 系列：

- H-R1：Antigravity `agy acp --help` 与零提示词握手。
- H-R2：Codex app-server 握手和 MCP ready；额度可用时再跑最小真实回环。
- H-R3：Claude 版本、认证与只读最小回环。
- H-R4：ZCode 模型选择修正后回环与 resume。
- H-R5：各 Runtime 更新前后活跃 Session/Run 快照不变。

## 18. 完成定义与合并门禁

### 18.1 首版工程完成

1. 检测与所有实际启动路径共用统一 Binary Path 解析。
2. macOS/Linux 官方默认目录与 GUI Refresh 可用。
3. 设置页状态完整，无“安装即就绪”的误导。
4. 三类官方安装器具备计划、确认、取消、日志、审计和装后验证。
5. 自定义路径不会被安装或更新覆盖。
6. 安装过程零自动模型调用、零 sudo、零默认 shell profile 修改。
7. RCL-01～RCL-33、类型检查、相关回归、构建与 Electron 验收通过。
8. 真实网络安装按 Runtime 实测；不能实测的项目明确标待验。
9. 证据文档区分 Binary/Protocol/Auth/RealRun，不混写通过范围。
10. 零 Runtime 新用户可以按向导完成首个项目管家配置，也可以跳过后续配；历史库升级不强播向导。
11. 完成返回原入口且应用内草稿保留；全程无自动消息发送、任务启动、计划确认或未经单独点击的真实实测。

### 18.2 合入前

- 全量 `pnpm test` 通过或仅有已登记基线失败。
- `pnpm run typecheck` 与 `pnpm run build` 通过。
- 旧库升级不受影响；首版若改 schema 必须补双次迁移测试。
- 设置页真实 Electron 操作无 pageerror/console error。
- 真实安装只在隔离验收账户/目录执行，测试项目不发布、不购买、不写业务目录。
- 未执行的平台和 Runtime 在证据中逐项标待验。

## 19. 验收后的遗留代码清理

真实 Runtime 验收完成后，单独进行遗留代码审计，不与安装器功能提交混合：

1. 枚举旧 `resolveCliCommand` 包装、平台特判、重复 PATH 补丁和失效安装提示。
2. 确认所有调用已切到统一 Resolver 后，删除无引用分支。
3. 保留旧数据库迁移、能力观测、审计和升级兼容代码。
4. 旧 IPC 只有在无客户端、无测试夹具、无滚动升级兼容需求时才退役。
5. 清理提交独立运行全量测试、旧库升级、构建和 Electron 冒烟。
6. 交付删除清单、保留原因、兼容边界和验证结果，避免向 `dev/main` 混入无证据的批量删除。

## 20. 最终架构不变量

> 新增一个 CLI Runtime，只需要增加宿主描述与对应协议适配器，不复制设置页。  
> 新增一个安装目录，不需要修改每个执行器。  
> 检测到的路径与实际启动路径永远来自同一解析结果。  
> 安装、登录、协议和真实调用分别记录，任何一步都不能冒充下一步。  
> 安装与更新由用户授权、宿主执行、全程可取消和审计。  
> 路径刷新、安装失败或版本更新不打断已确认任务及其 Run 快照。  
> 本地与未来的远程端点都在实际执行机器上完成检测和安装。  
> 冷启动只编排现有发现、安装、认证、验证与成员绑定，不形成第二套事实来源。  
> 零 Runtime 可以创建项目和保存消息；跳过可恢复，完成返回原入口，任何草稿都不会被自动发送。  
> 首个 Runtime 的默认绑定只作用于用户确认的当前项目管家，不扩散到全局、其他项目或 Worker。  
> 任何便利功能都不能绕过现有权限、费用、隐私、审批与恢复边界。
