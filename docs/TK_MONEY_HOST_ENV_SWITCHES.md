# 宿主环境变量开关说明

本文基于 commit `6e685a4` 核对（2026-12-18）。每个开关的默认值、取值与作用均以所引代码为准；代码注释写明了对应规格条目的已注明，未写明的不标。

## 生效进程与继承规则

- **main** = Electron 主进程；**utility** = 宿主的 `utilityProcess`（`tk-money-utility`），承载规划、执行与持久化。
- 主进程 fork utility 时以 `...process.env` 继承当前环境，再强制覆盖 `ADE_DATA_DIR`、`ADE_SKILLS_DIR`、`ADE_DSH_RUNTIME_DIR` 三个变量（`src/main/utility-bridge.ts:90-98`）。因此在桌面应用里，这三个变量由主进程注入的值生效；其余变量（含 `ADE_DB_PATH`、`TK_MONEY_DSH_SOURCE`）会把用户在外层 shell 里设置的值带进 utility。
- 标注「测试专用」的开关只在回归测试或注入 env 的调用里生效。

## 总表

| 分组 | 开关 | 默认（未设置时） | 取值 | 作用 | 读取位置 |
|---|---|---|---|---|---|
| 原生会话（默认打开） | `ADE_NATIVE_SESSION_HOST_SELECTION` | 打开（when_verified） | `when_verified` / `off`（其他任何值都按 off） | 允许宿主为显式契约的任务选择 native_session 运行方式；显式 `off` 关闭 | `src/utility/coordinator/host-native-session-policy.ts` |
| 原生会话（默认打开） | `ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION` | 打开 | `1` / `0`（其他任何值都按关闭） | 允许预估费用 > 0、且执行契约需要原生会话的任务自动选择 native_session；显式 `0` 关闭。D-03 已于 2026-12-25 拍板放开 | `src/utility/coordinator/host-native-session-policy.ts` |
| 工作流 Kit（默认打开） | `ADE_WORKFLOW_KIT_PLANNING` | 打开 | `1` / `0`（其他任何值都按关闭） | 允许计划里出现工作流 Kit 任务（executorId=workflow_kit），按目录核对并做静态试算；显式 `0` 关闭 | `src/utility/coordinator/workflow-kit-policy.ts` |
| 工作流 Kit（默认打开） | `ADE_WORKFLOW_KIT_START` | 打开 | `1` / `0`（其他任何值都按关闭） | 允许 Project Loop 启动已确认的工作流任务；显式 `0` 关闭（Loop 只发说明卡） | `src/utility/coordinator/workflow-kit-policy.ts`（常量名在 `src/shared/execution.ts`） |
| 工作流 Kit（默认打开） | `ADE_WORKFLOW_KIT_TOOLS` | 打开 | `1` / `0`（其他任何值都按关闭） | 把四个 Workflow 管家工具（状态 / 取消 / 决定 / 重试）登记进管家对话的 MCP 工具面；显式 `0` 关闭。工具面变化会改变会话适配器指纹，升级后已验证 Runtime 自动重新握手 | `src/utility/coordinator/workflow-kit-policy.ts` |
| 浏览器交互测试（默认关闭） | `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE` | 关闭 | `1` | 启用宿主级本地浏览器交互测试：允许环回/私网 origin 与 click/fill/wait 交互能力 | `src/main/index.ts:733`、`src/main/index.ts:771`、`src/main/index.ts:1036`、`src/utility/coordinator/plan-validation.ts:327`、`src/utility/coordinator/plan-validation.ts:469`、`src/utility/coordinator/planner.ts:1215`、`src/utility/executor/generic-agent.ts:717` |
| 凭据落盘（默认关闭） | `ADE_ALLOW_INSECURE_SECRETS_FALLBACK` | 关闭（拒绝明文落盘） | `1` | 系统钥匙串加密不可用时，允许以 base64 明文回退保存密钥 | `src/main/secrets.ts:45` |
| DSH Runtime 来源 | `TK_MONEY_DSH_SOURCE` | `auto`（空值按 auto） | `auto` / `bundled` / `external` | 选择 cli_dsh 使用内置还是本机外部 DSH | `src/utility/runtime/dsh-runtime.ts:474` |
| DSH Runtime 来源 | `ADE_DSH_RUNTIME_DIR` | 按 resourcesPath / cwd 约定推断 | 目录路径 | 覆盖内置 DSH 暂存根目录的查找位置 | `src/utility/runtime/dsh-runtime.ts:160` |
| ZCode 默认模型 | `TK_MONEY_ZCODE_MODEL_SELECTION` | 未配置（使用内置默认 `account:bigmodel-individual-coding-plan/GLM-5.4`） | JSON `{providerId, modelId, reasoningLevel?}` 或 `providerId/modelId[#reasoningLevel]`；也可用 `TK_MONEY_ZCODE_PROVIDER_ID` + `TK_MONEY_ZCODE_MODEL_ID`（可选 `TK_MONEY_ZCODE_REASONING_LEVEL`） | 覆盖宿主会话服务默认 ZCode 模型选择（`AgentSessionService.zcodeModelSelection`），写入每会话 Personal Provider Config 默认选择 | `src/utility/index.ts`、`src/utility/runtime/zcode-provider-runtime.ts` |
| 数据与资源目录 | `ADE_DATA_DIR` | `<cwd>/.ade-data`（桌面应用内被主进程覆盖为用户数据目录） | 目录路径 | utility 运行时的数据根目录，SQLite 与内置 DSH 数据都放在其下 | `src/utility/index.ts:236` |
| 数据与资源目录 | `ADE_DB_PATH` | `<dataDir>/ade.sqlite` | 文件路径 | 指定 SQLite 数据库文件位置 | `src/utility/index.ts:237` |
| 数据与资源目录 | `ADE_SKILLS_DIR` | `<cwd>/skills`（桌面应用内被主进程覆盖为仓库 skills 目录） | 目录路径 | Skill 库目录；未设 `ADE_KNOWLEDGE_DIR` 时领域知识目录按其同级推导 | `src/utility/index.ts:238`、`src/utility/bot/manager-runtime.ts:305`、`src/utility/knowledge/domain-catalog.ts:24` |
| 数据与资源目录 | `ADE_KNOWLEDGE_DIR` | `<cwd>/knowledge` | 目录路径 | 领域知识目录（`domain-knowledge.json` 所在位置） | `src/utility/knowledge/domain-catalog.ts:23` |
| 功能回退 | `ADE_DISABLE_ADE_MCP` | ADE MCP 注入保持启用 | `1`（仅识别 `1`） | 显式关闭宿主生成并注入的 ADE MCP 配置 | `src/utility/index.ts:256` |
| 外部工具路径 | `FOUR_A_ROOT` | 未配置（不生成剪映草稿） | 4A-creative-team 根目录路径 | 提供 4A-creative-team 目录以生成剪映草稿；未配置时只导出 FFmpeg 成片 | `src/utility/replication/four-a-bridge.ts:680` |

## 原生会话选择与付费自动化（默认打开）

### `ADE_NATIVE_SESSION_HOST_SELECTION`

- 读取位置：`src/utility/coordinator/host-native-session-policy.ts`（V1.5 宿主策略默认解锁，规格 `docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md` §2.1：未设置或空串按 `when_verified` 打开；显式 `off` 或任何未知取值按 off 关闭，行为与改动前逐字一致）。
- 生效进程：utility。
- 作用：默认（`when_verified`）下宿主允许两类行为——
  - 规划校验时为「需要宿主已验证 native_session 能力」的任务选择 native_session 运行方式（`src/utility/coordinator/plan-validation.ts`；关闭时的提示语见 `src/shared/execution-routing.ts:81`）；
  - 对绑定会话适配器的 Runtime 执行会话适配器验证：规划预检、执行前与打开交互会话前三个入口发现验证不是当前有效时自动握手一次（`src/utility/agent-session/session-adapter-verification.ts` 的 `ensureSessionAdapterVerified`），不需要用户去运行时设置手动点「验证」（该入口保留）。
- 显式关闭：设 `off` 后跳过验证并标记 `skipped_policy_off`（显式 `force` 重验不受此限制），规划也不盖章 native_session。

### `ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION`

- 读取位置：`src/utility/coordinator/host-native-session-policy.ts`（V1.5 宿主策略默认解锁，规格 `docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md` §2.1 与 §8：未设置或空串按打开；显式 `0` 或任何未知取值按关闭）。
- 依据：D-03 原先写明「预算范围未定时付费自动化绝不自动选上 native_session 通道」；用户 2026-12-25 拍板「付费任务自动走原生会话车道放开」。
- 生效进程：utility。
- 前置条件：只有原生会话选择策略是 `when_verified`（产品默认）时才有机会生效；选择逻辑先检查策略开关，再检查这道付费门，最后检查能力护照（`src/shared/execution-routing.ts`）。
- 作用范围：只放宽「预估费用 > 0 的任务不自动选择 native_session」这一条车道选择检查，并且只对执行契约明确需要原生会话的任务生效（通用 Agent 的受限工具预算，或受控的浏览器研究；纯文本推理任务不经过这里）。它不绕过任何费用门禁——项目费用授权、预算、按量付费的预占与对账在委派与执行路径上照常生效；能力护照没有验证 native_session 时任务照样被拒。
- 显式关闭：设 `0` 后付费任务被拦，拒因为「付费任务不自动选择 native_session：宿主已显式关闭付费自动化走原生会话车道」。

## 工作流 Kit（默认打开）

三个开关彼此独立，读取位置都在 `src/utility/coordinator/workflow-kit-policy.ts`；取值规则相同：未设置或空串按打开（产品默认，V1.5 宿主策略默认解锁，规格 §2.1/§2.3），`1` 显式打开，`0` 与任何未知取值一律按关闭——关闭时的行为与改动前逐字一致。

### `ADE_WORKFLOW_KIT_PLANNING`

- 默认：打开。作用：允许计划里出现工作流 Kit 任务（executorId=workflow_kit）：Manager 预览、Coordinator 预览、确认、Plan Patch 与手工创建都按目录核对并做静态试算（`src/utility/coordinator/plan-validation.ts`、`src/utility/executor/workflow-kit-service.ts`）。
- 显式关闭（`0`）：这类任务项被拒绝（`WORKFLOW_KIT_DISABLED`）并说明原因，宿主不会把它改写成其他执行方式。开关只管新提案；已有任务的查询、取消、核账与普通任务不受影响。

### `ADE_WORKFLOW_KIT_START`

- 默认：打开。常量名在 `src/shared/execution.ts`（`WORKFLOW_KIT_START_ENV`）。作用：允许 Project Loop 启动已确认的工作流任务（05D D2）：认领、落启动记录、经宿主协调器登记运行，然后让出调度槽。启动要求的项目授权清单（`workflowAuthorityFor`）与审批点不随本开关变化。
- 显式关闭（`0`）：已确认的工作流任务保持待办，Loop 只发一张说明卡（标记 `WORKFLOW_START_DISABLED_MARK`）。开关只管新启动；已有运行的查询、取消、核账与状态回写不受影响。

### `ADE_WORKFLOW_KIT_TOOLS`

- 默认：打开。作用：把四个 Workflow 管家工具（状态 / 取消 / 决定 / 重试）登记进管家对话的 MCP 工具面（05D D4）。它只管家家对话的可见性，与规划 / 启动两个开关互不联动；也不改变旧工具的含义。
- 显式关闭（`0`）：这四个工具不出现在工具面，调用即拒绝并写审计；已有运行的只读查询、任务级取消与核账走原有路径。
- 注意：工具面变化会改变会话适配器指纹（`AgentSessionService.sessionAdapterFingerprint`）。升级到默认打开后，已验证 Runtime 的旧记录在新指纹下不算「当前」，宿主会在规划预检、执行前或打开交互会话前自动按新指纹重新握手一次；显式 `0` 时指纹与改动前逐字相同。

## 浏览器交互测试（默认关闭）

### `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE`

- 读取位置：
  - utility 进程——规划校验 `src/utility/coordinator/plan-validation.ts:327`；执行前复核 `src/utility/coordinator/plan-validation.ts:469`；执行器门禁 `src/utility/executor/generic-agent.ts:717`；规划提示仅在开关开启时向模型描述该测试通道 `src/utility/coordinator/planner.ts:1215-1217`。
  - main 进程——浏览器 Grant RPC 门禁 `src/main/index.ts:732-735`；协作 Worker 范围校验的 `allowPrivateOrigins` 传参 `src/main/index.ts:771`；BrowserHarness 构造 `src/main/index.ts:1035-1036`。
- 默认：关闭。未设置时，`browserResearch.allowInteractionTest=true` 的任务在规划、执行前复核、执行器与宿主 Grant 四道门全部被拒（如 `src/utility/coordinator/plan-validation.ts:329-330`：「这是宿主级隔离测试开关，不能让模型或计划自行开启」）。
- 打开后放宽的检查：
  - 允许任务契约声明 `allowInteractionTest=true`，并把 `allowedOrigins` 限制为自有的 localhost / 127.0.0.1 / 私网测试 origin，同一测试 Run 额外签发 `browser_click`、`browser_fill`、`browser_wait` 交互能力（`src/utility/coordinator/planner.ts:1216`）；
  - 浏览器交互能力原本「只允许在显式开启的环回/私网测试环境中签发」，该开关即那个显式开启条件（`src/main/browser/browser-harness.ts:401-409`）。
- 风险（按代码注释，不自行发挥）：该开关只应在本机显式隔离的测试环境设置，「绝不能由规划器或模型输出设置」（`src/main/index.ts:1035` 注释）；交互动作不得用于公开站点、账号后台、发布或付款（`src/utility/coordinator/planner.ts:1216`），也不要对公开或生产站点授权交互（`src/main/browser/browser-harness.ts:407`）。交互动作仍只消费宿主快照签发的一次性 ref，不能传 selector / CDP / JavaScript（`src/utility/coordinator/planner.ts:1216`）。

## 凭据落盘回退（默认关闭）

### `ADE_ALLOW_INSECURE_SECRETS_FALLBACK`

- 读取位置：`src/main/secrets.ts:45`（仅识别 `1`）。生效进程：main。
- 默认：关闭。Electron `safeStorage` 加密不可用时，写密钥直接抛错拒绝以明文落盘（`src/main/secrets.ts:44-47`）。
- 打开后放宽的检查：系统钥匙串加密不可用时仍允许保存，密钥仅做 base64 编码、不带操作系统级加密写入磁盘（`src/main/secrets.ts:48-53`），并在日志里警告一次「falling back to base64 encoding without OS keyring encryption」（`src/main/secrets.ts:116-125`）。
- 风险（按放宽的检查）：密钥文件失去操作系统钥匙串保护，任何能读到该文件的本地进程都能解码出明文。

## DSH Runtime 来源

当前仓库还没有完整的安装器/打包流程（`src/utility/runtime/dsh-runtime.ts:15-16` 注释），因此未暂存内置 DSH 候选的机器上，`auto` 实际使用本机外部 DSH。文件头注明这是 DSH-01 来源解析（`src/utility/runtime/dsh-runtime.ts:7-18`）。两个变量生效于 utility 进程（`resolveDshRuntime` 由 `src/utility/runtime/cli-detector.ts:453` 调用）。

### `TK_MONEY_DSH_SOURCE`

- 读取位置：`src/utility/runtime/dsh-runtime.ts:474`（常量 `DSH_SOURCE_ENV` 定义于 `dsh-runtime.ts:25`）。
- 取值与解析：`auto` / `bundled` / `external`；未设置或空值按 `auto` 处理，其他值直接报错「只能是 auto / bundled / external」并使本轮解析不可用（`src/utility/runtime/dsh-runtime.ts:450-455`、`dsh-runtime.ts:485-488`）。
- 三种取值的行为（按 `resolveDshRuntime` 上方注释 `src/utility/runtime/dsh-runtime.ts:457-463` 及对应分支）：
  - **auto（默认）**：内置候选目录存在 → 只校验并使用内置；manifest/入口校验不过即整体不可用，绝不回退到外部 DSH（`src/utility/runtime/dsh-runtime.ts:490-528`，不回退的报错在 `dsh-runtime.ts:494`）。内置候选目录完全不存在 → 走外部查找（DeepSeek Harness 桌面版或 PATH/npm 中的 dsh），并标 `autoFallbackToExternal`，RuntimeInfo 与日志中注明 source=external（`src/utility/runtime/dsh-runtime.ts:535-547`，说明文案 `dsh-runtime.ts:551`）。
  - **bundled**：只允许内置；候选目录缺失也直接失败（`src/utility/runtime/dsh-runtime.ts:529-531`）。内置版本固定为 `@deepseek-ai/dsh` `0.3.0-rc.3`，不是 latest，也不是「本机装了什么就用什么」（`src/utility/runtime/dsh-runtime.ts:33-35`）。
  - **external**：显式跳过内置（即使内置候选可用），保留旧的外部 DSH 路径（`src/utility/runtime/dsh-runtime.ts:463` 注释与 `dsh-runtime.ts:548-552` 分支）。auto 回退外部时的说明文案也提示「可设 `TK_MONEY_DSH_SOURCE=external` 固定该来源」（`src/utility/runtime/dsh-runtime.ts:551`）。
- 对 `value=external` 的补充（按代码分支）：external 不进入内置候选分支，不做内置目录探测，直接外部查找。
- 规格条目：DSH-01（`src/utility/runtime/dsh-runtime.ts:8`）。

### `ADE_DSH_RUNTIME_DIR`

- 读取位置：`src/utility/runtime/dsh-runtime.ts:160`（常量 `DSH_BUNDLED_DIR_ENV` 定义于 `dsh-runtime.ts:27`）。
- 取值：目录路径。作用：覆盖「内置 DSH 暂存根目录」的查找位置，即 `inspectBundledDsh` 校验的 root，其下须有合法 `manifest.json`（`src/utility/runtime/dsh-runtime.ts:359-374`）。
- 未设置时的推断约定：1) 该变量；2) `<process.resourcesPath>/dsh-runtime`（Electron 打包位置）；3) `<cwd>/resources/dsh-runtime`（Node 直接运行/测试）（`src/utility/runtime/dsh-runtime.ts:149-154`、`dsh-runtime.ts:155-166`）。
- 生效范围：桌面应用里该值由主进程计算并注入 utility——开发时指 `<appPath>/resources/dsh-runtime`，打包后指 `process.resourcesPath/dsh-runtime`（`src/main/index.ts:1023-1027`），注入时覆盖用户 shell 里的同名设置（`src/main/utility-bridge.ts:95`）；手工设置只对直接以 Node 运行 utility Runtime 或测试注入 env 的场景生效。
- 规格条目：DSH-01（与 `TK_MONEY_DSH_SOURCE` 同文件，`src/utility/runtime/dsh-runtime.ts:8`）。

## 数据与资源目录

### `ADE_DATA_DIR`

- 读取位置：`src/utility/index.ts:236`（`createUtilityRuntime` 的选项优先，其次该变量，最后 `<cwd>/.ade-data`）。
- 作用：utility 运行时数据根目录；SQLite 默认库文件放在其下（见 `ADE_DB_PATH`），内置 DSH 的 `DSH_HOME`、`DSH_AGENTS_HOME` 固定在 `<dataDir>/dsh/` 下，内置运行时预热标记也在 `<dataDir>/dsh/runtime-warm.json`（`src/utility/runtime/dsh-runtime.ts:41-44`、`dsh-runtime.ts:168-181`、`dsh-runtime.ts:203-209`）。
- 生效范围：桌面应用内被主进程覆盖为 Electron 用户数据目录下的 `ade-data`（`src/main/index.ts:1020`、`src/main/utility-bridge.ts:93`）；手工设置只对直接以 Node 运行 utility Runtime 或测试注入生效。

### `ADE_DB_PATH`

- 读取位置：`src/utility/index.ts:237`（选项优先，其次该变量，最后 `<dataDir>/ade.sqlite`）。
- 作用：指定 SQLite 数据库文件位置。
- 生效范围：主进程 fork utility 时不覆盖该变量，外层 shell 的设置经 `...process.env` 传入（`src/main/utility-bridge.ts:90-98`），因此桌面应用内也可用它指定独立数据库文件（README「本地数据与开发」一节同此说明）。

### `ADE_SKILLS_DIR`

- 读取位置：`src/utility/index.ts:238`（Skill 库加载，选项优先，默认 `<cwd>/skills`）；Manager 管理技能加载 `src/utility/bot/manager-runtime.ts:305`（同默认）；领域知识目录推导 `src/utility/knowledge/domain-catalog.ts:24`（未设 `ADE_KNOWLEDGE_DIR` 时取 `dirname(ADE_SKILLS_DIR)/knowledge`）。
- 生效范围：桌面应用内被主进程覆盖为 `<appPath>/skills`（`src/main/index.ts:1022`、`src/main/utility-bridge.ts:94`）；手工设置只对直接以 Node 运行或测试注入生效。

### `ADE_KNOWLEDGE_DIR`

- 读取位置：`src/utility/knowledge/domain-catalog.ts:23`（优先于 `ADE_SKILLS_DIR` 推导，默认 `<cwd>/knowledge`，见 `domain-catalog.ts:22-26`）。
- 作用：指定领域知识目录（`domain-knowledge.json` 所在位置，`src/utility/knowledge/domain-catalog.ts:20`）。
- 规格条目：该文件头注明 SK-03「领域知识不再是写死在代码里的正文」（`src/utility/knowledge/domain-catalog.ts:5-9`）。

## 功能回退与外部工具路径

### `ADE_DISABLE_ADE_MCP`

- 读取位置：`src/utility/index.ts:256`（`!== '1'` 时 `mcpEnabled` 为真）。生效进程：utility。
- 默认：ADE MCP 注入启用。
- 作用：设为 `1` 时显式关闭「宿主生成并注入 ADE MCP 配置」。代码注释标明这是 REL-04 的显式回退开关，并写明移除条件（真实 DSH 根/子代理与第二 Runtime 验收通过且无回归）与责任人（发布负责人）（`src/utility/index.ts:252-253`）。
- 关闭后的效果：会话服务不再为支持的驱动挂载 ADE MCP，能力探测结果中的 `mcpAttached` 相应为假（`src/utility/agent-session/service.ts:1941`、`src/utility/agent-session/service.ts:2033`）。

### `FOUR_A_ROOT`

- 读取位置：`src/utility/replication/four-a-bridge.ts:680`。生效进程：utility（由任务执行器调用，`src/utility/executor/task-executor.ts:43`）。
- 默认：未配置。代码注释写明「4A-creative-team 目录只从环境变量读取：不再写死任何本机路径，未配置时明确告知后果（没有剪映草稿），而不是静默降级」（`src/utility/replication/four-a-bridge.ts:678-679`）。
- 作用：配置后使用 `<FOUR_A_ROOT>/scripts/generate_capcut_draft.py` 生成剪映草稿；未配置时不生成剪映草稿，只导出 FFmpeg 成片与素材包，并在结果警告中说明原因（`src/utility/replication/four-a-bridge.ts:681`、`src/utility/replication/four-a-bridge.ts:688-691`）。

## 不属于功能开关的环境变量

以下变量被代码读取，但只用于探测或由工具链注入，不是宿主功能开关：

- `PATH` / `Path`、`APPDATA`：探测本机 CLI（npm 全局目录等）的搜索路径（`src/utility/runtime/cli-detector.ts:226-241`）。
- `LOCALAPPDATA`、`ProgramFiles`：探测外部 DeepSeek Harness 桌面版安装位置与 agy 回退路径（`src/utility/runtime/cli-detector.ts:396-403`、`src/utility/runtime/cli-detector.ts:475-488`）。
- `ELECTRON_RENDERER_URL`：electron-vite 开发服务器地址，由开发工具链注入（`src/main/index.ts:98`）。
- `scripts/` 下验收脚本读取的 `DSH_HOME`、`ComSpec`、`LOCALAPPDATA` 等只属于脚本自身（如 `scripts/dsh-acp-subagent-acceptance.mjs:279`、`scripts/dsh-acp-subagent-acceptance.mjs:321`）。
