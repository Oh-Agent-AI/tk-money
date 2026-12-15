# TK-Money V1.3 · 模型分配、共享契约与执行模型任务包 V1.0

| 文档属性 | 约定 |
|---|---|
| 适用版本 | TK-Money 产品迭代规格 V1.3（`docs/TK_MONEY_PRODUCT_ITERATION_V1.3.md`，目前只在本地工作区、尚未入库），代码基线 `main@c18fe0b` |
| 模型分配 | **主责（技术负责人）GLM-5.4**：跨模块与高风险工作；**执行模型 GLM-5.3-FLASH**：边界清晰的工作包 |
| 主责分支 | `feat/v13-contracts`（自 `main@c18fe0b`；INT-12 / 13 / 15 / 16 已实现，2026-12-16 提交并推送到 `origin/feat/v13-contracts`，**尚未合入 `main`**） |
| 文档状态 | 2026-12-16 更新。排期、真实项目、账号、预算与负责人仍以 V1.3 规格第 12 节的待确认项为准 |

本文承接会话里给出的模型分配计划：把其中的 Astra 替换为 GLM-5.4、普通模型替换为 GLM-5.3-FLASH 后执行。主责按「单会话工作顺序」做完了第 1–4 步，本文是第 3 步的交付物（可独立执行的任务包），也是第 5 步（评审）的依据。V1.3 规格原文未改动；本文只记录实施层面的决定。

## 01　模型分配与进度

| 工作包 | 内容 | 模型 | 状态 |
|---|---|---|---|
| INT-12 | Manager 与 Worker 共享执行契约 | GLM-5.4 | 已实现并测试 |
| INT-13 | 统一计划校验 | GLM-5.4 | 已实现并测试 |
| INT-15 | 中断恢复与有界重试 | GLM-5.4 | 已实现并测试 |
| INT-16 | Manager 费用门禁 | GLM-5.4 | 已实现并测试（范围见 §02.4） |
| INT-19 | 真实联合验收 | GLM-5.4 协助 | 待 INT-11 至 INT-18 集成 |
| INT-20 | 两个业务试点 | GLM-5.4 协助 | 待 INT-19 |
| INT-11 | Manager 启用与授权 | GLM-5.3-FLASH | 任务包见 §05.1（分 A / B 两步） |
| INT-14 | 计划预览持久化 | GLM-5.3-FLASH | 任务包见 §05.2 |
| INT-17 | KR 可测量性 | GLM-5.3-FLASH | 任务包见 §05.3 |
| INT-18 | 来源授权与研究证据 | GLM-5.3-FLASH | 任务包见 §05.4（分 A / B 两步） |
| INT-22 | 经营首页与待办（P1） | GLM-5.3-FLASH | 未开始：进入条件未满足，见 §05.5 |

依赖顺序：INT-11 与 INT-14 可并行（接口已定、文件不冲突）；INT-17 独立；INT-18 依赖 INT-12 / INT-13 已合入。四个任务都以主责分支合入后的 `main` 为起点，不要基于未合入的 `feat/v13-contracts` 开分支。

**合并顺序上的一个硬约束**：INT-16 生效后，Manager 对外部运行时的每一次模型调用都要先过项目的费用授权，未确认计费方式的项目一次调用都不会发出。而确认计费方式的界面属于 INT-11。所以 **INT-16 不能先于 INT-11B 单独进入日常使用的版本**，否则 Manager 在界面上无法启用（宿主函数与 RPC 已具备，只是没有入口）。要么两者一起合入，要么由 Bear 决定先补一个最小面板。

## 02　主责已交付的共享契约

执行模型直接使用下面这些接口，不要另写一套。每一条都有一致性或反例测试守着，改动它们属于主责。

### 2.1　执行契约（INT-12）

| 位置 | 导出 | 用途 |
|---|---|---|
| `src/shared/execution-contract.ts` | `PROPOSED_EXECUTION_SHAPE`、`EXECUTOR_IDS`、`OUTPUT_KINDS`、`OUTPUT_FORMATS`、`RUNTIME_PROVIDER_IDS`、`contractJsonSchema()`、`parseContractObject()`、`contractShapeTypeText()` | 唯一权威定义。模型提示、输出 Schema 与宿主严格解析都由它生成 |
| `src/shared/execution.ts` | `parseProposedExecution(raw, host)`、`describeContractIssues()`、`genericDocumentExecution()`、`humanExecution()` | 模型输出进入宿主的解析入口；字段级问题带路径 |
| `src/utility/contract-zod.ts` | `proposedExecutionZod()` | 只管结构的 Zod（未知键、类型），不判断枚举值与范围 |

规则：新建任务必须显式声明 `execution`；历史任务继续用兼容读取；**不要把兼容兜底值写回新提案**。一致性测试在 `src/utility/__tests__/execution-contract.test.ts`——新增执行器、输出种类或 Runtime 时，这个测试会报出遗漏的提示或 Schema。

### 2.2　计划校验（INT-13）

| 位置 | 导出 | 用途 |
|---|---|---|
| `src/utility/coordinator/plan-validation.ts` | `validatePlanItem(ctx, draft)`、`PlanValidationStage`、`PLAN_ISSUE_CODES`、`PlanIssue`、`formatPlanIssues()`、`browserOriginsInRequest()`、`CONFIRM_SKIPPABLE_ISSUE_CODES`、`validateTaskBeforeExecution()` | Coordinator、Manager、Plan Patch、手工创建四个入口共用的规则集。阶段：`proposal` / `preview` / `patch` / `confirm` / `pre_execute` |
| `src/utility/coordinator/plan-errors.ts` | `PlanInputError`、`PlanConfirmError` | 都带 `issues`（错误码、任务键、字段路径、原因、修复建议、是否可重试） |

确认阶段只有四类问题允许「拦截受影响任务、其余照常创建」（`CONFIRM_SKIPPABLE_ISSUE_CODES`：账号范围、warmup 绑 SKU、发布不可用、商品绑定不可用），其余整单拒绝。反例矩阵在 `src/utility/__tests__/plan-validation.test.ts`：**给规则集加新规则时，在这个矩阵里补一行，让四个入口一起验证**。

### 2.3　事件恢复（INT-15）

| 位置 | 导出 | 用途 |
|---|---|---|
| `src/utility/db/manager-events.ts` | `claimManagerEvents()`、`completeManagerEvents()`、`failManagerEvents()`、`recoverExpiredManagerEventLeases()`、`retryManagerEvent()`、`listManagerEventAttempts()`、`MANAGER_EVENT_BACKOFF_MS` | 租约领取与提交、过期恢复、人工恢复、处理记录 |
| `src/utility/bot/manager-events.ts` | `createManagerEventDispatcher()`、`managerTurnOutcome()`、`commitFailedManagerTurn()`、`holdManagerEventLeases()`、`recoverManagerEvents()` | CEO 请求与后台事件共用的完成判定与提交 |
| `src/utility/db/manager-state.ts` | `recordManagerActionApplied(…, turnId)`、`listManagerActionsByTurns()` | 动作幂等账本记住是哪个回合应用的 |

策略：临时错误按 1 / 5 / 15 分钟退避、最多 3 次；登录失效、额度用完、运行时未绑定等必须人工处理的失败第一次就转 `needs_manual` 并给待办卡片；过期的租约由启动与定时检查恢复；迟到回执只进审计。迁移 v27，测试在 `manager-event-recovery.test.ts` 与 `db-migration-v27.test.ts`。

### 2.4　费用授权（INT-16）

| 位置 | 导出 | 用途 |
|---|---|---|
| `src/shared/cost-authorization.ts` | `CostAuthorization`、`ConfirmCostAuthorizationInput`、`COST_BILLING_MODES`、`COST_GATE_CODES`、`decideAutomationCost()` | 纯规则：谁能发、为什么不能发、怎么补 |
| `src/utility/db/cost-authorization.ts` | `getCostAuthorization()`、`confirmCostAuthorization()`、`revokeCostAuthorization()`、`confirmCostAuthorizationSchema` | 存储与输入校验 |
| `src/utility/bot/manager-cost-gate.ts` | `authorizeManagerModelCall()`、`recordManagerModelCallResult()`、`automationSpendSummary()`、`ManagerCostDeniedError` | Manager 模型调用的门禁：先记账再调用 |
| IPC | `PROJECT_COST_AUTHORIZATION_GET / CONFIRM / REVOKE`；`window.ade.projects.getCostAuthorization / confirmCostAuthorization / revokeCostAuthorization` | 已接好 preload、主进程白名单与 utility 分发，界面可直接调用 |

约定的语义：

- 没有确认过计费方式的项目一律「待确认」。迁移 v28 给每个已有项目打了 `unconfirmed` 标记（`origin: 'migration'`），新项目没有记录（`origin: 'none'`），两者在门禁上相同：不发。
- 三种计费方式互斥：`free`（CEO 确认无外部扣费，记 0）、`subscription`（必须说明额度来源，可设每日调用上限；费用无法分摊，保持未知）、`pay_as_you_go`（必须有可信的单次上限及其依据；额外支出上限为 0 表示禁止新增扣费）。
- 按量付费目前只支持 USD。没有可信汇率时不比较其他币种，明确拒绝 `COST_CURRENCY_UNSUPPORTED`，不悄悄折算。
- 每次调用在**调用之前**记账：按量付费原子预占单次上限，调用后留在待对账；确认未扣费按 0 结算；结果不明继续占额度；超过有效期未对账会挡住新的付费调用，对账后恢复。这些预占与凭证复用 `production_cost_reservations` / `cost_entries`，在现有的费用预占界面里可以看到和结算。
- 回合被拒绝时错误码是 `MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED`，原因文本以 `[COST_…]` 开头。

**本轮范围边界（需要 Bear 知道）**：门禁覆盖的是 Manager 的模型调用。Worker 的付费工具仍走原有的 `productionBudgetConfirmed` + 预占机制，**没有**接入「额外支出上限」——接入会改变现有项目的行为，留作单独决定（见 §07）。

## 03　所有任务共同遵守

《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》全文适用于本文件的每个任务包（红线、Mock 与 REAL 分列、PASS / FAIL / BLOCKED / NOT RUN、不直接 push 或 merge main）。下面只写本轮的补充，与该文件冲突时以该文件为准。

### 3.1　文件所有权

| 类别 | 文件 | 执行模型可以做什么 |
|---|---|---|
| 主责独占 | `src/shared/execution-contract.ts`、`execution.ts`、`cost-authorization.ts`；`src/utility/contract-zod.ts`；`src/utility/coordinator/plan-validation.ts`、`plan-errors.ts`、`plan-graph.ts`、`plan-patch.ts`；`src/utility/bot/manager-events.ts`、`manager-cost-gate.ts`、`manager-turn.ts`、`manager-runtime.ts`、`manager-executor.ts`、`manager-actions.ts`、`runtime.ts`；`src/utility/db/manager-events.ts`、`manager-state.ts`、`cost-authorization.ts`、`actual-costs.ts` | 不改。需要新能力时在任务报告里写明需求，由主责加 |
| 只允许追加 | `src/shared/contracts.ts`、`manager-contracts.ts`、`ipc.ts`、`browser-harness.ts`；`src/preload/index.ts`；`src/main/index.ts`（只加 `forwardedChannels` 条目）；`src/utility/index.ts`（只加 `case`）；`src/utility/db/schema.ts`（只加分配到的新迁移与 `SCHEMA_VERSION`） | 只新增类型、可选字段、通道、方法、分发分支；**不改写、不删除已有条目** |
| 指定的插入点 | `src/utility/coordinator/planner.ts`（INT-14 的两处）、`src/utility/db/manager-policy.ts`（INT-11A 的版本与差异审计） | 只改任务包里点名的函数，改动保持最小 |
| 自由新增 | 下列目录中的新文件及其测试：`src/utility/<模块>/`、`src/renderer/src/components/…`、`src/renderer/src/lib/…` | 新逻辑尽量放进新文件，再在指定插入点接线 |

### 3.2　数据库迁移号（统一分配）

版本号必须连续，由主责分配；执行模型只用分给自己的号，不跳号、不占号。

| 版本 | 迁移名 | 归属 | 状态 |
|---|---|---|---|
| 27 | `manager_event_recovery_v27` | INT-15 | 已用 |
| 28 | `cost_authorization_v28` | INT-16 | 已用 |
| 29 | `plan_preview_persistence_v29` | INT-14 | 已分配 |
| 30 | `kr_measurement_v30` | INT-17 | 已分配 |
| 31 | `browser_evidence_v31` | INT-18 | 已分配 |
| 32–33 | 待定 | INT-11 / INT-22 如需要 | 预留，先向主责确认 |

新增迁移的固定步骤：

1. 在 `src/utility/db/schema.ts` 的 `MIGRATIONS` 末尾追加自己的迁移，`SCHEMA_VERSION` 加一。重建表或改变语义的迁移要在 `openDatabase` 的 `backups` 里登记升级前备份（照 v27 / v28 的写法）。
2. 运行 `node scripts/bump-schema-version.mjs <版本号> <迁移名>`。它会把测试里的 10 处版本断言与迁移列表一次改完（6 处 `SCHEMA_VERSION`、1 处连续版本列表、3 处迁移列表）。
3. 为迁移写测试：上一版本的真实结构、升级后数据保留、备份可打开、迁移记录被删后重跑幂等、失败时回滚。样板见 `src/utility/__tests__/db-migration-v27.test.ts` 与 `cost-authorization.test.ts` 最后一节。
4. 迁移测试里把版本「降级」时，删除的是 `WHERE version > <上一版>`，不是只删自己那一行。

### 3.3　在本机运行检查

`node_modules/.bin` 在这个工作区里不存在，`pnpm test` 与 `pnpm run typecheck` 会找不到命令。直接用 node 调二进制：

```bash
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json
node node_modules/vitest/vitest.mjs run src/utility/__tests__/<文件>.test.ts
node node_modules/vitest/vitest.mjs run                                       # 全量约 12 分钟
```

- **不要为了跑测试把 `TEMP` 改到工作区里面**。测试用系统 Temp 就能跑；把 Temp 指进工作区后，每次起 ffmpeg 都变慢，`core-03-generic-executor.test.ts` 的「拼接演示视频」用例从约 3.7–4.5 秒变成 5.1–5.6 秒而超时（按阶段计时，同样的视频执行阶段在 `main` 上也慢 0.6–1 秒，与分支无关）。需要工作区内 Temp 的只有构建：工作区里的 `esbuild.exe`、`electron.exe` 带低完整性标签，进程只能写工作区内部。
- 从 `grep -r` 的输出拼测试文件列表时先去掉 `\r`（`| tr -d '\r'`），否则 vitest 报「No test files found」。
- 全量串行（`fileParallelism: false`），机器忙时会出现 `core-04-content-packages.test.ts` 的 5 秒超时、`memory-file.test.ts` 的改名 `EPERM`；`cli-runtime.test.ts` 依赖本机 agy 版本。这三类属于环境失败，单独重跑确认，报告里与新增失败分开写。会多次起外部进程的用例按仓库惯例显式给超时（`}, 30_000)`），不要贴着默认的 5 秒。
- 新增测试不要放进既有的大文件；每个工作包一个新文件，命名 `<主题>.test.ts`。
- 驱动真实 Manager 回合的测试必须显式写出费用前提：`allowFreeManagerRuntime(store, projectId, 'cli_codex')`（`src/utility/__tests__/manager-cost-test-support.ts`）。**不要**为了绕过费用门禁去改生产代码或在测试里关掉门禁。

### 3.4　界面规则（Bear 已定，不要重新讨论）

- 左侧导航只负责切换主画布，不放任何控制右侧面板的控件。管理类视图并入它所解释的看板，作为一个标签页，不新增导航行。
- 同一个模块在每个入口（顶栏面包屑与菜单、左侧栏、面板标题）叫同一个名字；名称只写在 `src/renderer/src/lib/workspace-views.ts`。
- 同一种交互只做一个组件、到处复用（输入框、暂停按钮、确认按钮都是）；需要差异时给共享组件加属性，不写变体。
- Bot 的消息只经主 Agent 产生，不做关键词或固定文案兜底；Mock、演练与真实行为分开，不混在一起。

### 3.5　测试里驱动真实 Manager 回合的约定

费用门禁、事件租约、计划校验默认都是开的。测试要说明自己处在哪种授权状态下，例如：

```ts
import { allowFreeManagerRuntime } from './manager-cost-test-support'
allowFreeManagerRuntime(store, projectId, 'cli_codex')          // 免费
confirmCostAuthorization(store, { projectId, billingMode: 'pay_as_you_go', allowedRuntimeIds: ['cli_codex'],
  extraSpendCapUsd: 10, perCallCapUsd: 3, perCallCapEvidenceRef: '测试用硬性上限' })   // 按量付费
```

## 04　分支与交付

| 任务 | 分支 | 起点 |
|---|---|---|
| INT-11 | `feat/v13-manager-settings` | 主责分支合入后的 `main` |
| INT-14 | `feat/v13-plan-storage` | 同上 |
| INT-17 | `feat/v13-measurement` | 同上 |
| INT-18 | `feat/v13-browser-evidence` | 同上 |
| INT-22 | `feat/v13-home` | 进入条件满足后再定 |

每个任务交付：可审查的 diff、变更文件清单、新增迁移与回滚说明、测试证据（实际命令、退出码、通过 / 失败 / 跳过数，基线失败与新失败分开）、未能运行的真实项（BLOCKED 或 NOT RUN 及原因）。不直接 push 或 merge main。

## 05　任务包

### 5.1　INT-11　Manager 启用与授权 [P0]　分两步

依据 V1.3 §04 INT-11 与 §09 用例 T01。现状（已核对）：

- `ManagerSettings { enabled, policy }` 存在 `app_settings` 表，键 `manager_settings:<projectId>`（`src/utility/db/manager-policy.ts`）。`updateManagerSettings` 只把后态写进审计，没有版本号，也没有前后差异。
- Manager 设置没有任何 IPC、preload 或界面代码。没有「项目设置」视图：主画布只有 `global-board` / `asset-library` / `chat` / `project-board` / `agent-session`，项目看板只有 `任务看板` 与 `目标与考核` 两个标签（`workspace-views.ts`）。
- 暂停只挡住新的目标意图和执行循环。**Manager 事件回合不看暂停位**：`processManagerEvents` 只判断 `enabled`，定时检查每 10 分钟照常触发。

#### INT-11A　宿主侧：读写、版本、差异审计、暂停语义、IPC

**依赖**：无（INT-16 的费用授权 RPC 已在 `main` 之后的基线里）。

**实施**：

1. 设置版本。`src/utility/db/manager-policy.ts` 的存储 JSON 增加两个字段 `revision`（非负整数，缺省 0）与 `updatedAt`；`parseSettings` 要能读出它们，读不到时按 0 / 空串处理，**不能因为多了字段就回退到默认值**。`updateManagerSettings` 每次写入让 `revision` 加一。
2. 乐观并发。新文件 `src/utility/bot/manager-settings-service.ts`：
   - `readManagerSettingsView(store, projectId)` 返回 `{ settings, revision, updatedAt, costAuthorization, runtimeBindings }`。`costAuthorization` 来自 `getCostAuthorization`；`runtimeBindings` 给出 Manager 与各 Worker 角色当前绑定的运行时与最近一次探测结果（探测缓存怎么读，见 `src/utility/runtime/cli-detector.ts`，不要在读取设置时重新探测）。
   - `updateManagerSettingsChecked(store, projectId, patch, { expectedRevision, actor })`：`expectedRevision` 与当前不一致时抛出「设置已被其他窗口修改，请刷新后重试」，不写入。一致时在同一事务里调用 `updateManagerSettings` 并写一条带 `before` / `after` 的审计（`store.recordActivity`）。界面只拿到凭据状态，不拿到任何密钥。
3. 暂停语义（两处指定的插入点）：
   - `src/utility/bot/runtime.ts` 的 `processManagerEvents`：项目处于暂停（`store.getBotState(projectId)?.paused`，与现有 `isPaused` 的读法一致）时不领取事件，返回 `{ status: 'empty', eventIds: [], remainingPending, error: '项目已暂停，Manager 的自动处理已暂停' }`。事件保持 pending，恢复后照常处理。
   - `src/utility/bot/manager-executor.ts` 的 `execute()`：新增可选选项 `paused`。为真时，`MANAGER_ACTION_TIER` 不是 `ceo_confirm` 的动作一律不执行，回执为 `approval_required`，原因「项目已暂停，自动动作已停止；恢复执行后可重新提交」。`createManagerTurnRunner.run` 透传 `paused`，`runtime.ts` 两处构造回合时传入同一个暂停位。CEO 的对话仍然可用，只是不产生自动动作。
   - 这两个文件平时属于主责独占，本任务是经主责点名的例外；改动只限上面描述的内容。
4. 撤销与重新核验。策略或上限每次修改都让 `revision` 加一；Manager 回合在开始时读取当时的策略（现有行为），排队与重试的回合因此自动按新策略重新核验——为这一点写一个测试，不要另加机制。
5. 类型化 IPC（只追加）：
   - `IPC_CHANNELS.MANAGER_SETTINGS_GET = 'ade:manager:settings:get'`、`MANAGER_SETTINGS_UPDATE = 'ade:manager:settings:update'`。
   - `AdeRendererApi.manager = { getSettings(projectId), updateSettings(input) }`；`input` 为 `{ projectId, expectedRevision, patch: ManagerSettingsPatch }`。
   - preload、`src/main/index.ts` 的 `forwardedChannels`、`src/utility/index.ts` 的分发各加对应条目；分发里用 zod 校验入参（参照 `confirmCostAuthorizationSchema` 的写法）。

**验收（自动化）**：

- 新建项目默认关闭；启用、分别授权四个自动动作、把 `maxRecoveryAttempts` / `maxAdditionalTasks` 设为 0 与正数，读回一致；两次修改之间 `revision` 递增；审计里有前后差异。
- 用旧的 `expectedRevision` 提交被拒绝且没有写入。
- 切换项目后授权隔离：A 项目的设置不影响 B 项目。
- 暂停后：事件不被领取；CEO 消息仍有回复但自动动作回执为 `approval_required`；恢复后事件被处理。
- 关闭 Manager 后旧的对话路径可用（`bot-manager-runtime.test.ts` 里已有这个用例，不要改坏）。
- 走一遍 RPC：读、改、旧版本提交、不存在或跨项目的 ID。

**不得做**：不新增导航行；不改四个自动动作的语义；不在读取设置时重新探测运行时；不提交凭据明文。

#### INT-11B　界面：「项目设置 → Manager」与对话页的模式与暂停

**依赖**：INT-11A 合入后启动。

**实施**：

1. 入口。在项目看板增加第三个标签 `项目设置`（`PROJECT_BOARD_TABS` 追加 `{ id: 'settings', label: '项目设置' }`，名称只写在 `workspace-views.ts`）。标签页内分栏：Manager、运行环境、费用授权。这符合「管理视图并入看板」的规则；如果 Bear 希望换个位置，只动这一处定义。
2. Manager 栏：启用开关；四个自动动作各自的开关；`maxRecoveryAttempts` 与 `maxAdditionalTasks` 两个数字输入（0 显示为「不可自动增加」）；本项目授权摘要（有效范围、最后修改时间与修改人）；「暂停自动动作」与「撤销授权」按钮。撤销 = 把四个开关全部关闭并写审计；撤销后旧窗口提交会被版本检查拒绝并提示刷新。
3. 运行环境栏：Manager 与各 Worker 角色的运行时绑定、最近一次探测结果与时间；允许保存未就绪的配置，开始受影响的任务前由宿主展示缺口（现有 `RUNTIME_UNAVAILABLE` 等校验已覆盖，不在界面重复判断）。
4. 费用授权栏（INT-16 的界面）：计费方式三选一；允许的运行时（多选，来自已探测到的运行时）；按量付费时显示额外支出上限、单次上限及其依据；订阅时显示额度来源与每日调用上限（可留空）；「待确认」「已生效」「已撤销」三种状态与各自的下一步操作。字段含义与校验规则以 `src/shared/cost-authorization.ts` 的注释为准，错误信息直接显示宿主返回的文本，不在界面另写一套判断。
5. 对话页：显示当前模式（已启用 / 已暂停 / 已撤销），暂停与恢复**复用现有的暂停控件**（搜索 `bot.pause` 与 `resumeAction` 的界面用法），不新做一种按钮。

**验收（自动化 + 桌面）**：

- 组件测试：三种计费方式各自的表单分支、校验失败时显示宿主错误、保存后摘要更新。
- 桌面用例 T01（需要真实窗口）：从新建项目开始，经界面完成启用、授权、重启后仍生效、撤销。能跑则附截图与步骤；不能跑记 BLOCKED 并说明缺什么，不要用组件测试冒充。
- 同模块同名：标签名、面板标题、面包屑一致（`workspace-views.test.ts` 已有同名校验，保持通过）。

**不得做**：不在左侧栏加设置入口；不新写暂停按钮；不把探测、授权判断的逻辑复制到界面。

### 5.2　INT-14　计划预览持久化 [P0]

**依赖**：INT-12 / INT-13 已合入；迁移号 **29**。依据 V1.3 §05 INT-14、§09 用例 T04。

现状（已核对）：预览只存在于进程内的 `previewCache`（`src/utility/coordinator/planner.ts` 的 `rememberPlanPreview`），`bot_state.pending_plan_token` 只存令牌。计划卡片把整份 `PlanPreview` 序列化进了 `bot_messages.plan_json`，但 `confirmPlan` 在缓存未命中时直接抛「计划预览不存在或已过期」，从不回读消息。`plan_confirmations` 表已有 `version`，由 `bumpPlanConfirmation` 维护。

**实施**：

1. 迁移 `plan_preview_persistence_v29`：新表 `plan_previews`——`preview_token`（主键）、`project_id`、`version`、`content_hash`、`preview_json`、`source`（`coordinator` / `manager` / `goal`）、`input_versions_json`、`authorization_revision`、`created_at`、`expires_at`、`status`（`pending` / `confirmed` / `cancelled` / `expired` / `superseded`）、`superseded_by`。`plan_confirmations` 保持不动，继续作为已确认计划的版本来源。
2. 新文件 `src/utility/db/plan-previews.ts`：`savePlanPreview`、`getPlanPreview`、`contentHashOf`（规范化 JSON 的 SHA-256）、`recordInputVersions`、`markPlanPreview…`（确认 / 取消 / 过期 / 被替代）、`expirePlanPreviews`。过期时长做成可配置的应用或项目设置，给一个保守默认值并在报告里写明。
3. 两处指定的插入点（`planner.ts`）：
   - `rememberPlanPreview`：写入缓存的同时落库；同一项目已有 pending 预览时把它标为 `superseded` 并记下新令牌——重新生成后旧卡片指向新版本。
   - `confirmPlan`：缓存未命中时回读持久化的预览（这就是重启后仍可确认）；确认成功后在同一事务里标记 `confirmed`；预览已过期、被取消或被替代时拒绝并说明。
4. 幂等与并发。确认的幂等键仍是 `preview_token`：重复确认返回同一组任务 ID（现有行为，补并发测试）。两个窗口同时确认不同子集时，后提交者看到已生效的版本与任务，不产生第二组。目标、KR、任务、确认记录、预览状态在同一事务里提交或回滚。
5. 输入版本。落库时记录每个 `execution.inputArtifactIds` 对应产物的当前 `sha256`；确认时逐个比对，有不一致就整单拒绝，原因写明哪个输入在预览后被改动。
6. 旧卡片。没有可验证快照（`plan_previews` 里没有行）的计划卡片，给出「基于原需求重新生成」的入口：用卡片里的原话重新走预览，**不自动确认**；恢复历史内容时不带任何临时授权，按当前权限重新校验（确认阶段的校验由 INT-13 完成）。

**验收（自动化，对应 T04）**：

- 关闭并重新打开数据库后，合法预览仍可确认，任务、目标与 KR 与不重启时一致。
- 预览后撤权、切换账号阶段或改动输入素材，旧计划被拦截（前两者由 INT-13 的确认校验负责，写用例证明它接上了；第三项是本任务的输入版本检查）。
- 模拟双击（同一令牌两次确认）与两个并发确认：只产生一组有效任务。
- 在创建目标之后、创建任务之前注入失败：目标、KR、任务、确认记录、预览状态全部回滚。
- 过期后确认被拒绝；被替代后旧令牌确认被拒绝；旧卡片走重新生成入口。
- 迁移 v29：上一版结构升级、历史确认记录保留、备份、重跑幂等。

**不得做**：不把内存缓存当成真值来源；不绕过 `confirmPlan` 直接建任务；不改 `plan_confirmations` 的既有语义。

### 5.3　INT-17　KR 可测量性 [P0]

**依赖**：无前置工作包；迁移号 **30**。依据 V1.3 §07 INT-17、§09 用例 T07。

现状（已核对）：`KeyResult.metric` 是 `KrMetricSpec { kind, baselineUnknown?, field?, aggregate?, accountTrackId?, skuId?, agentRole?, taskType?, scale? }`，`kind` 只有五种（`platform_metric` / `cost_per_output` / `publish_count` / `task_completion_rate` / `guardrail_blocks`）。`computeMetric(store, kr, window)`（`src/utility/okr/metrics.ts`）没有数据时返回 `actual: null`；`scoreKeyResult`（`scoring.ts`）在 `actual` 为空或 `baselineUnknown` 时不给分；未知 `kind` 直接抛错。**目前没有 measurable 一类的状态词汇**，只有 `baselineUnknown` 一个布尔值。

**实施**：

1. 契约（只追加到 `src/shared/contracts.ts`）：`KrMeasurementStatus = 'measurable' | 'baseline_unknown' | 'data_source_required' | 'unsupported'`；`KrMeasurement` 保存指标定义、数据来源 ID、项目或账号范围、粒度、聚合方式、单位、币种、时区、观察窗口、基线状态与目标确认状态。
2. 迁移 `kr_measurement_v30`：`key_results` 增加可空列 `measurement_json`、`measurement_status`、`status_reason`、`target_confirmed_at`；旧数据保持空，由规则函数按现有字段推导。
3. 新文件 `src/utility/okr/measurement.ts`，纯函数 `classifyKrMeasurement(store, kr, options): KrMeasurement`，**由宿主依据实际可用的数据与计算规则判定**，模型提案里写的状态一律不采信：
   - `unsupported`：`kind` 不在支持范围，或计算所需的粒度 / 聚合方式当前没有实现——不再抛错，保留为建议。
   - `data_source_required`：没有数据来源；平台指标在窗口内对该范围没有观测；或需要人工录数却没有指定负责人。
   - `baseline_unknown`：`metric.baselineUnknown` 为真。依赖基线的增长率暂停评分。
   - `measurable`：`computeMetric` 能得到数值，注明自动计算还是人工录入。
4. 让未知 `kind` 不再抛错：`metrics.ts` 的 `computeMetric` 对未知类型返回 `{ actual: null, note }`，状态由第 3 步给出。`service.ts` 的评估把状态与原因一并写进 `evidence`。
5. 数字可信度（`measurement.ts` 或同目录新文件）：观测值只接受同项目的指标或工具回执，跨项目回执拒绝；派生值保留输入与公式；估算与假设带标注；目标有确认状态；**拒绝一条声明后，依赖它的结论要标为待修正**。缺数、真实零值、来源冲突、窗口未结束分别给出不同的说明；分母为零时比例显示「不可计算」，不显示 0%。
6. 更正数据后保留旧版评分与更正记录：确认 `kr_evaluations` 只追加不覆盖，必要时增加 `superseded_by` 列（用同一个迁移号，在迁移里一并加）。

**验收（自动化，对应 T07）**：

- 未知来源、跨项目回执、过期数据、混合粒度汇总、缺失基线五种输入都得不到「达标」结论，且各自的状态与原因可区分。
- 真实零值（有观测、值为 0）与缺数不是同一种状态。
- 更正一条观测后：旧评分仍在、新评分带更正引用。
- 迁移 v30：旧 KR 升级后可读、状态按现有字段推导、备份与重跑幂等。
- 发布数量类 KR 的说明里写明它只衡量执行进度，不代表经营效果。

**不得做**：不给无法计算的 KR 打分；不把未知当成 0；不改评分阈值（`SCORE_ACHIEVED_THRESHOLD` 等属于既有口径）。

### 5.4　INT-18　来源授权与研究证据 [P0]　分两步

**依赖**：INT-12 / INT-13 已合入；迁移号 **31**。依据 V1.3 §07 INT-18、§09 用例 T08。

现状（已核对）：

- 浏览器来源的授权只来自 CEO 原话：`browserOriginsInRequest(text)` 从消息里提取 origin，`validatePlanItem` 用它校验 `execution.browserResearch.allowedOrigins`；通过后来源存在任务的执行契约里。运行时由宿主按任务契约签发 Grant（`createBrowserResearchGrant`，主进程以任务契约里的来源为准，不信任调用方传值），默认 30 分钟、最长 2 小时。
- 导航后的文字快照（`snapshot()`）只返回给 Agent，不落盘；截图（`screenshot()`）写到 harness 的数据目录，返回带 `sha256` 的回执，**没有登记成 Asset**，和报告之间没有任何关联。
- 相关文件：`src/shared/browser-harness.ts`、`src/main/browser/browser-harness.ts`、`session-policy.ts`、`src/utility/browser/browser-client.ts`、`src/utility/executor/generic-agent.ts`。

#### INT-18A　证据落盘与撤销

**实施**：

1. 迁移 `browser_evidence_v31`：新表 `browser_evidence`——`id`、`project_id`、`task_id`、`run_id`、`lease_id`、`grant_id`、`authorization_ref`、`kind`（`snapshot` / `screenshot`）、`original_url`、`final_url`、`origin`、`captured_at`、`page_version`、`file_path`、`sha256`、`asset_id`（关联 `assets`）、`access_scope`、`invalidated_at`、`invalidation_reason`、`created_at`。
2. 导航成功后保存快照或截图：复用 Asset 与现有引用机制（`Asset` 类型见 `src/shared/contracts.ts`；现有登记入口是渲染端的 `assets.import`，本任务要在 utility 侧补一个可直接调用的登记函数——先看 `src/utility/assets/import-copy.ts` 里能否抽出复用，抽不出再新增）。记录原始与最终 URL、采集时间、页面版本、文件哈希、Run、授权引用与可访问范围。
3. 凭据、Cookie 与敏感查询参数不写入证据：URL 用 `normalizeBrowserUrl` 之后再落盘，快照文本里的 Cookie 与 Authorization 头不进入文件。
4. 结束、取消、失败、超时都撤销临时授权：在 Run 结束的各个出口调用 `revokeBrowserGrant` 并把对应的租约标记为已释放（找 `generic-agent.ts` 里 Run 收尾的位置接线）。证据保存期限按项目策略；删除文件后保留失效标记与审计记录。
5. 访问校验：`getBrowserEvidence(store, { projectId, evidenceId })` 只返回同项目的证据；文件哈希与记录不一致、页面版本变化或证据已失效时，返回值里带「需要复核」的标记。

**验收（自动化）**：跨项目读取被拒；哈希不符与文件缺失分别有明确结果；Run 的每个结束出口都撤销了授权；迁移 v31 的常规检查。

#### INT-18B　候选来源卡片与报告引用

**实施**：

1. 候选来源卡片：计划预览或 Manager 提案里出现浏览器研究任务时，列出候选来源（访问目的、完整 origin、只读范围、有效期），用户逐项增删并批准。批准结果落库（同一迁移里加表 `browser_origin_approvals`：项目、任务、origin、用途、批准人、批准时间、有效期、撤销时间）。**只有这张批准记录有授权效力**——候选域名、历史消息、网页正文都没有。宿主签发 Grant 时以批准记录为准（指定的插入点：`src/main/index.ts` 里校验 Grant 的那段，把「任务契约来源」与「批准记录」做一致性核对）。
2. 跨来源跳转须重新核验：沿用 `session-policy.ts` 的主框架来源检查，跳到未批准的 origin 即拒绝并留审计（现有行为，写用例证明）。
3. 报告里的关键事实引用证据 ID 与对应片段：研究任务的交付模板增加「证据引用」段落（证据 ID + 原文片段），下游内容包保留这些引用。Manager、审核人与下游任务按权限打开证据（同项目可读）。
4. 证据缺失、过期、哈希不符或页面版本变化时，审核界面提示复核（复用 INT-18A 第 5 步的返回值）。

**验收（自动化 + 真实）**：

- 访问未批准来源、私网地址、带凭据的 URL、已失效的租约，均被拒绝（私网与凭据 URL 的拦截已有：`isPrivateBrowserHost`、`normalizeBrowserUrl`，写用例证明接上了）。
- 撤销批准后无法继续访问。
- **真实页面的至少一项研究结论能从报告追溯并独立核对**——这是 E3 证据：未经授权不要访问外网；不能运行就记 BLOCKED，不用 Mock 冒充。

**不得做**：不从网页正文或模型输出里推导授权；不放宽现有来源检查；不把截图当作「已验收」的依据。

### 5.5　INT-22　经营首页与待办 [P1]　未开始

进入条件（V1.3）：根据人工协作记录优先合并高频入口。这个条件要等 INT-19 / INT-20 的真实记录，现在不启动。先记下已核对的事实，供届时使用：

- 默认主画布是对话（`useUiShellStore` 的 `mainView: 'chat'`，`ChatStream`）。
- 待处理项的数据来自按项目的 `workbench.summary`（`WorkbenchSummary`：待审批、被阻塞、失败、待验收与计数），由 `useNeedsYouItems()` 汇总给 `NeedsYouDrawer`、侧栏角标与聊天卡片。没有全局的待决策流。
- 届时的硬约束：首页要显示目标进度、费用、异常与待决策事项，操作后原卡片同步更新；仍然遵守 §3.4 的界面规则（不新增导航行、名称只写在 `workspace-views.ts`、复用现有卡片与按钮）。

## 06　主责评审清单

评审执行模型的代码时逐项检查，任何一项不满足就退回：

1. 契约来源唯一：执行契约、计划校验、费用授权、事件恢复只引用 §02 的导出，没有复制规则或另写判断。
2. 迁移：用的是分配到的版本号；`scripts/bump-schema-version.mjs` 跑过且 10 处断言一致；迁移测试覆盖上一版真实结构、备份、幂等与回滚；降级用 `version >`。
3. 核心文件只有追加；指定插入点的改动与任务包描述一致，没有顺手重构。
4. 测试说明了自己的授权前提（费用、Manager 开关），没有通过关闭门禁来通过测试。
5. 否定用例真实执行过：每个「应拒绝」都有一条实际跑到拒绝分支的测试，并说明分母。
6. 报告把 PASS / FAIL / BLOCKED / NOT RUN 分列，环境失败与新失败分开；真实项没有被 Mock 替代。
7. 界面改动符合 §3.4，`workspace-views.test.ts` 的同名校验仍然通过。

## 07　需要 Bear 决定的事项

| # | 事项 | 主责的默认做法 | 影响 |
|---|---|---|---|
| 1 | `feat/v13-contracts` 合入 `main` | 已提交并推送到 `origin/feat/v13-contracts`（2026-12-16，Bear：「git push」）；合入等指示 | 四个执行模型任务都以它合入后的 `main` 为起点 |
| 2 | INT-16 与 INT-11 的合入顺序 | 一起合入，或先补最小授权面板 | 否则 Manager 在界面上无法启用（§01） |
| 3 | 确认阶段的语义 | 账号阶段 / 平台能力在预览后变化时，拦截受影响任务并告警，其余照常创建（沿用既有行为，`CONFIRM_SKIPPABLE_ISSUE_CODES`）；其余问题整单拒绝 | V1.3 写的是「版本变化要求重新确认」。如果要严格按规格，改成整单拒绝并要求重新确认，改动集中在一处 |
| 4 | 「额外支出上限」是否也约束 Worker 的付费工具 | 本轮只覆盖 Manager 模型调用；Worker 仍走 `productionBudgetConfirmed` + 预占 | 接入会改变现有项目的付费工具行为，需要迁移标记与界面一起考虑 |
| 5 | 按量付费只支持 USD | 其他币种明确拒绝 | 需要多币种上限时要先有可信汇率来源 |
| 6 | 「项目设置」的位置 | 项目看板的第三个标签 | 只改 `PROJECT_BOARD_TABS` 一处即可换位置 |
| 7 | `wp-e` 工作树（`feat/mgr-e-plan-proposal`，已被取代） | 未删除 | 等指示 |
| 8 | 哪一版 Manager 规格是正本（`docs/local-backup-20261215/` 里的本地草稿，还是 `main` 上的 V1.2） | 未改动 | 只影响文档归属 |
