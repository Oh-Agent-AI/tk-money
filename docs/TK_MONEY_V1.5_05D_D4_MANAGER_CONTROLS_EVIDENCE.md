# V1.5-05D · D4 管家四工具受控注册 + 计划卡与任务详情 · 证据

日期：2026-12-20 · 分支 `feat/v1.5-05d-d4-manager-controls`（头 `93975bb`）· 基线提交 `e759420`（`fix/v1.5-05d-d3-review` 的代码头）。**第一轮第三方复审报了三个问题（D4-01 / D4-02 / D4-03），在修复分支 `fix/v1.5-05d-d4-review` 上修正（从 `93975bb` 开出，已合入 dev `41bf215`），见 §12；修复分支推送供复审，D4 未合并。**
本文把「实测 / 读代码得出 / 推断」分开写；没有跑过的一律不写成实测。

## 1. 基线、范围、开关与回退

- 基线：`e759420`。本分支在其上有工人的提交与集成复核的追加（见 §7 与 §11）；2026-12-20 已推送到 origin 同名分支，未合并，没有合并 dev。复审修复分支 `fix/v1.5-05d-d4-review` 从它开出并合入了 dev `41bf215`（合并提交 `f421e78`），未合并。
- 范围：只做规格 §6 表的前四行（workflow.status / cancel / decision / retry）的受控注册、指纹与界面最小交付（计划卡、任务详情）。list_kits / propose / save_kit 属 M1 / M2，没有实现。
- 开关：`ADE_WORKFLOW_KIT_TOOLS`（`src/utility/coordinator/workflow-kit-policy.ts`），**默认关闭**（只有取值 `1` 打开）。只控制四个工具对管家对话的可见性；不受 `ADE_WORKFLOW_KIT_PLANNING` / `ADE_WORKFLOW_KIT_START` 影响，也不影响它们。
- 回退：把开关关闭（或不设置）即回到 D4 之前的工具面；指纹随之回到旧值（有逐字相同的用例）。已产生的运行数据（workflow_runs / workflow_items / workflow_item_outputs / 审计）全部保留，没有删除表或列的回退路径。
- 不变项：§2–§11 描述的是复审修正之前的交付。复审修正之后 status / cancel / retry 三个工具的语义不变；**决定工具的语义变了**（只转达确认卡上人的裁决，见 §12）；普通任务、旧工具、规划与启动路径的行为不变（相关既有回归全部通过）。

## 2. 现在能做什么

实测（以下每条都有用例）：

- 开关打开时，四个 Workflow 管家工具出现在管家对话（`surface=bot`）会话的 `tools/list` 里；面板会话与任务运行的会话不出现。开关关闭时四个工具不出现在工具面，`tools/call` 直接拒绝（`authorization_denied`）并写 `execution_authorization` / blocked 审计；旧工具清单与关闭前逐字一致。
- 项目身份永远取会话绑定的项目：参数 schema 是 `.strict()`，模型伪造 `projectId` 会得到 `invalid_argument`，不会被执行；runId / requestId 属于别的项目时按「不存在于当前项目」拒绝，拒绝理由与审计不携带其他项目的状态。
- 跨项目与重复提交（MW14）：状态查询幂等且不泄露；跨项目取消 / 决定 / 重试拒绝并审计在调用方项目下；取消幂等（取消意图只落一次）；决定只推进一次（重复决定 `duplicate`，第二步委派调用数不变）；重试不会对同一条目二次派发（协调器按「只有失败条目可以重试」拒绝）。
- 决定只转交与当前候选匹配的人工决定：旧候选摘要（`stale_candidate`）拒绝且不派工；没有待审停靠点 / 已取消运行原样拒绝。没有向模型开放 `startRun`（工具面里没有这个动作）。
- **纠正（第一轮复审 D4-01，P0）：这里原先写的是「Manager 不能自批——工具只转达人给的动作与摘要，宿主比对当前候选」，这个结论是错的。** 交付时的决定工具收的是模型给的 `action` / `digest` / `note`：管家先调状态查询拿到候选摘要，再自己填上「CEO 批准当前候选」调用决定工具，宿主只比对摘要与当前候选是否一致就接受了，没有任何人参与（复现见 §12.1：在 `f421e78` 上这次调用返回 `accepted`，第二步随即派工）。修正后审批停靠点有一张宿主补的确认卡（`approvals` 里 `kind = workflow_decision` 的记录），决定只转达卡上人的裁决，见 §12.2。
- 指纹（规格 §6「登记新工具导致适配器指纹变化后重新验证」）：开关关闭时 `configDigest` 与 D4 之前的口径逐字相同；打开后名单多四个名字、digest 变化；按旧指纹落库的 verified 记录在新指纹下不再算「当前」（`freshSessionAdapterVerification` 返回 null），按新指纹重新落 verified 后恢复可用。
- 没有部署依赖（宿主没有装配 `workflowHostDeps`）时四个工具返回明确的不可用原因（`workflowHostDeps` 缺失提示），不抛裸异常（05C 既有用例继续覆盖）。
- MW18：开关关闭后，已存在的运行仍可查询（只读状态视图、只读状态查询）与处理（既有任务级取消级联落取消意图、结束停在审批的条目、投影可核账）。

## 3. 界面最小交付

读代码得出 + 渲染用例断言（桌面真机点验未做，见 §8）：

- 计划卡（`PlanMessageCard.tsx` + `chat/plan-method-view.ts`）：每个计划项显示执行方法「普通执行 / 已选模板 / 临时流程」；已选模板显示 `kitId@精确版本`、选择理由、输入（`端口 ← 字面量/资产`，来自 D1 盖章的 `workflowTrial`）与人工步骤（`humanDocks`）；预计费用沿用条目右上角既有金额。临时流程只在类型上区分并如实显示「暂不可用：草稿图（M1）还没有开放」，不实现 M1；「提取为模板」（M2）没有出现。
- 任务详情（`TaskDetailDrawer.tsx` + 新组件 `task-card/WorkflowRunPanel.tsx` + 视图模型 `task-card/workflow-run-view.ts`）：工作流任务显示当前修订、分母（冻结清单条目数）、成功 / 失败 / 阻塞计数、回执区（未决调用与推进次数；库里的投影如实写「未知」，null 不渲染成「没有」）、D3 候选与版本（条目 × 输出键 → 资产版本 + 摘要前 12 位）。
- 按钮只显示当前可用动作：动作清单由宿主从状态投影推导（`executor/workflow-task-view.ts`）——终态批次不给取消；库里-only 的运行只给查询与取消，不给重试与决定（推进它的实例才接得动）；重试只在条目失败、本进程推进且没有结果不明调用时出现；决定按钮指向这次停靠的确认卡（复审修正 D4-01 之前是带状态投影里的候选摘要）。点击后走新增 IPC（`ade:tasks:workflowStatus` / `ade:tasks:workflowAction`），宿主按任务归属重新取 projectId 并复用管家工具的宿主执行器再校验一遍；拒绝时界面如实贴宿主原因（`WorkflowRunPanel.runAction` 的 `status: 'error' / 'rejected'` 分支）。
- 没有创建第二套看板或节点编辑器；新增 IPC 只有两条（一读一写），沿 `shared/ipc.ts` → `preload/index.ts` → `main/index.ts` → `utility/index.ts` 四层核对。

## 4. 规格要求落点

| 规格要求（§6/§9/§11） | 落点 |
|---|---|
| 独立开关、默认关闭、只管管家对话可见性 | `workflow-kit-policy.ts`（`ADE_WORKFLOW_KIT_TOOLS`）；`ade-mcp-authorization.ts` 的 `adeMcpToolVisibility` |
| 实际 MCP 名称只由 bot-tools.ts 一处生成 | `bot-tools.ts` 的 `ADE_BOT_WORKFLOW_TOOL_DEFINITIONS` / `ADE_BOT_WORKFLOW_TOOL_NAMES`；`ade-mcp-credentials.ts` 只做统一查找 |
| 动作 id 与授权规则 | `shared/execution-authorization.ts`：`ADE_MCP_ACTIONS.botWorkflow*` 四个 id + 交互式会话授权的四条 allow 规则（Run 授权不含，与管家级工具同口径） |
| 身份从会话和宿主取、不信任模型 projectId | MCP 侧：`callAdeBotWorkflowTool(handlers, state.session.projectId, …)` + `.strict()` schema；界面侧：`utility/index.ts` 的 action 处理按任务行取 projectId |
| 跨项目 / 旧审批 / 过期版本 / 无授权拒绝并记审计 | `bot/tool-handlers.ts` 的 `scopedRunOf` + `refuseWorkflowTool`（既有）+ MW14 用例；stale 候选在协调器 `submitDecision` 比对 |
| 幂等：取消 / 重复决定 / 重复重试 | 取消意图唯一（`recordWorkflowCancelIntent` 条件更新）；决定去重在协调器；重试只对失败条目（各有用例断言审计条数与委派调用数） |
| 不开放任意启动 | 工具面只有 status / cancel / decision / retry 四个动作；`startRun` 不在工具面。**「不自批」当时不成立：决定工具收模型给的 action / digest，见 §2 的纠正与 §12（D4-01）** |
| 没有部署依赖返回明确不可用原因 | `WORKFLOW_HOST_DEPS_MISSING`（05C 既有，用例继续覆盖） |
| 指纹变化后重新验证 | `agent-session/service.ts` 的 `sessionAdapterFingerprint`；`v15-05d-d4-fingerprint.test.ts` |
| §9 关闭后冻结新认领、保留查询 / 取消 / 核账 | 工具开关只关 MCP 可见性；只读视图、只读状态查询、任务级取消级联照常（MW18 用例） |
| 计划卡 / 任务详情 / 按钮只显示可用动作 | §3 所列文件 |
| 提取为模板（M2）不做 | 界面上没有这个按钮（计划卡与任务详情都没有） |

## 5. 变更文件

新增（9 个源文件 + 6 个测试）：

- `src/shared/workflow-view-contracts.ts`（只读状态视图与动作的 IPC 契约）
- `src/utility/executor/workflow-task-view.ts`（状态视图组装与可执行动作推导）
- `src/renderer/src/components/chat/plan-method-view.ts` / `.test.ts`
- `src/renderer/src/components/task-card/WorkflowRunPanel.tsx`
- `src/renderer/src/components/task-card/workflow-run-view.ts` / `.test.ts`
- `src/utility/__tests__/v15-05d-d4-tool-registration.test.ts`（4 用例）
- `src/utility/__tests__/v15-05d-d4-manager-controls.test.ts`（5 用例，MW14）
- `src/utility/__tests__/v15-05d-d4-fingerprint.test.ts`（3 用例）
- `src/utility/__tests__/v15-05d-d4-switch-off-readonly.test.ts`（6 用例，任务视图 + MW18）

修改（14 个）：

- `src/utility/coordinator/workflow-kit-policy.ts`（新开关）
- `src/shared/execution-authorization.ts`（四个动作 id + 授权规则）
- `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts`、`src/utility/index.ts`（两条 IPC 端到端）
- `src/utility/mcp/bot-tools.ts`（动作 id 改引共享常量、定义表改用 `AdeMcpToolDefinition`、注释更新；复审修正 D4-01 之后决定工具的参数与语义改了，见 §12）
- `src/utility/mcp/ade-mcp-credentials.ts`（工具名联合并入 Workflow 工具名、统一查找）
- `src/utility/mcp/ade-mcp-authorization.ts`（Workflow 工具的可见范围）
- `src/utility/mcp/ade-mcp-host.ts`（`workflowBotTools` 选项、tools/list、`executeBotWorkflowTool` 分派）
- `src/utility/agent-session/service.ts`（`workflowTools` 选项、指纹、向宿主转接开关）
- `src/renderer/src/store/useAdeStore.ts`（状态视图缓存 + 动作入口）
- `src/renderer/src/components/chat/PlanMessageCard.tsx`（方法区）
- `src/renderer/src/components/TaskDetailDrawer.tsx`（工作流面板挂载）

迁移：无（没有新表或新列，复用 41 / 42 的既有存储）。

## 6. 验证（全部实测）

环境：macOS（darwin 24.6.0 x64）、Node v24.22.3、仓库锁定的 pnpm 依赖。命令与结果（按任务书顺序；数字是最终树上复跑的结果）：

| 命令 | 文件数 | 通过 | 失败 | 跳过 | 耗时 |
|---|---|---|---|---|---|
| `pnpm run typecheck` | — | node + web 两个工程均无错误 | 0 | 0 | — |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02` | 31 | 436 用例 | 0 | 0 | 81.2s（tests 51.9s） |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration` | 25 | 143 用例 | 0 | 0 | 31.7s |
| `pnpm test src/renderer/src` | 32 | 345 用例 | 0 | 0 | 11.8s |
| `pnpm test bot- workflow- task-lifecycle db- task-selection needs-you task-card rel-10` | 48 | 477 用例 | 0 | 0 | 75.7s |
| `pnpm run build` | — | 主进程 / preload / renderer 构建成功 | — | — | — |
| `git diff --check` | — | 干净 | — | — | — |

如实记录一处中途修正：第一批测试写完后 `vitest` 全部通过，但 `pnpm run typecheck` 抓出三个夹具问题（`WorkflowKit` 从错误的模块导入、计划方法夹具缺宿主必填字段、一个变成死代码的辅助函数）——vitest 不做类型检查，类型检查抓到了；修正提交 `8c6e77d`，随后整套验证命令在最终树上复跑，上表数字即复跑结果。

全量 `pnpm test` 没有跑（按任务书留给集成方）；以上口径内没有出现失败，也没有遇到任务书列出的两条既有基线失败（它们在 `r4-aa08-executor-wiring` 与 `rel-05-native-resources`，不在上述过滤范围内）。

新用例共 **18 个**（4 + 5 + 3 + 6 个工具侧用例）加渲染层 **8 个**（4 + 4），合计 26 个；每个用例都断言实际副作用（审计条数与归属、取消意图时间戳、委派调用数、投影行、按钮集合），不止断言异常文本。

### 6.1 变异检查（全部实测：改坏 → 对应用例失败 → 还原）

| 变异 | 位置 | 结果 |
|---|---|---|
| M1 归属校验改坏：`scopedRunOf` 不再比较项目 | `bot/tool-handlers.ts` | `v15-05d-d4-manager-controls.test.ts` 4/5 失败（跨项目全部失守） |
| M2 当前候选比较改坏：`submitDecision` 不比对 digest | `workflow/run.ts` | 同文件决定用例失败（stale 候选被接受） |
| M3 开关判断改坏：可见性不再核对 `workflowToolsRegistered` | `mcp/ade-mcp-authorization.ts` | `v15-05d-d4-tool-registration.test.ts` 2/4 失败（关闭时仍可见 / 调用不被拒） |
| M4 指纹漏掉新工具名 | `agent-session/service.ts` | `v15-05d-d4-fingerprint.test.ts` 2/3 失败（开关打开后 digest 不变） |
| M5 终态批次仍给取消动作 | `executor/workflow-task-view.ts` | `v15-05d-d4-switch-off-readonly.test.ts` 1/6 失败（终态不给取消） |

每次变异后已还原（`git status` 干净），还原后 D4 全部 18 个工具侧用例复跑通过。

## 7. 提交

- `6aed8e4` feat(v1.5-05d-d4): register four workflow bot tools behind ADE_WORKFLOW_KIT_TOOLS and add plan card / task detail views
- `b57c6ed` docs(v1.5-05d-d4): record manager controls evidence and mark D4 as developed in spec
- `8c6e77d` test(v1.5-05d-d4): fix test fixture typing so pnpm typecheck passes
- `feb1323` docs: verification numbers refreshed from the final-tree re-run
- 复核追加见 §11（新 IPC 通道的宿主侧回归 + 变异重跑）。
- 本节之后对证据文档的数字校正随最后的文档提交入库（见 git log）。
- 第一轮复审修正（§12）：`f421e78`（合入 dev `41bf215`）、`0c85cb8`（修正 + 回归），文档提交在其后。

## 8. 未验证范围

- 桌面真机点验（实测未做）：计划卡方法区与任务详情工作流面板在真实 Electron 应用里的视觉呈现、按钮点击后宿主拒绝时的界面文案，只有渲染用例（视图模型纯函数）与代码走读支撑，没有真机截图或人工点验记录。
- 真实 Agent：全程零真实 Agent 调用、零真实发布（委派用假驱动，运行用夹具注册表）。
- 全量回归：工人没有跑；集成方已在定稿的树上跑过，见 §11.1。
- Codex / 其他驱动的真实 MCP `tools/list` 行为只经回环 HTTP 的宿主侧验证，没有在真实 CLI 会话里核对模型看到的清单。

## 9. 留给后续阶段

- M1：临时流程（draft）在计划卡上只显示「暂不可用」；目录 / 编译 / 试算的草稿接入、`propose / validate / preview` 工具都未实现。
- M2：「提取为模板」未实现（界面上没有按钮）；已验收运行的模板提取、第二样本验证与跨项目试算全部未动。
- D5：`task` 绑定、多上游汇合未动；任务详情视图的候选行未来可直接复用 `workflow-view-contracts.ts`。
- 06A：重启后「需要恢复或对账」的运行在任务详情面板如实显示库里投影（未知），恢复 / 对账动作本身不在本包；带不可逆外部效果的自动重跑仍不开放。
- 06：任务详情面板的自动刷新在复审修正 D4-03 里接上了（会话状态推送 + 面板级轮询 + 手动刷新，见 §12.4）；停靠本身的专用事件仍然没有。
- 审批确认卡的裁决说明目前由界面固定生成（「CEO 在任务详情里做出决定：…」）；如需 CEO 自填说明，留给后续迭代加输入框。

## 10. 解读与待确认（按最保守方式实现的点）

- **开关关闭时「已有的运行仍可经只读路径查询」**（任务书）：解读为「开关只关 MCP 工具面对话可见性，不关内部只读查询与既有任务级取消路径」。因此 MW18 用例允许开关关闭后 `handlers.workflowStatus`（宿主内部只读路径）照常返回、任务级取消级联照常落意图；只有「管家对话里的 MCP 工具调用」被拒。若产品希望连宿主内部只读路径也冻结，需要另立口径。
- **决定按钮的出现条件**（复审修正 D4-01 之后改写）：库里-only 的运行投影里没有停靠点，界面不显示决定按钮；本进程推进的运行也要等宿主为这次停靠补了确认卡才有按钮（点击 = 人去裁决那张卡，而不是放一个点了会被拒的按钮）。停着审批的运行重启后，界面将只能取消或等本进程接管——这是「界面不放行宿主会拒绝的动作」的直接推论。
- **每回合工具上限**：`BOT_TURN_TOOL_CALL_LIMIT = 8` 对新工具同样生效（同一记账机制，没有为它们开豁免）。
- **动作 id 归属**：四个动作 id 只加进交互式会话授权（与五个管家级工具同口径），任务运行的 Run 授权不含它们；若未来任务运行的会话需要调用这些工具，需要另开规格口径。
- **工具名的类型归并**：`AdeMcpToolName` 联合并入了四个 Workflow 工具名（`AdeBotWorkflowToolName`），`AdeBotWorkflowToolDefinition` 接口随之删除（定义表直接用 `AdeMcpToolDefinition`）。它在本包之前没有被任何文件引用，属于纯类型整理。

## 11. 集成复核（2026-12-20）

工人交付后由集成方复核：读了注册、可见范围、指纹、任务视图、IPC 转发与四份工具侧测试，重跑了 §6.1 的全部变异，补了一处缺口。

**缺口：两条新 IPC 通道（`TASKS_WORKFLOW_STATUS` / `TASKS_WORKFLOW_ACTION`）没有宿主侧回归。** 渲染层的用例只测视图模型纯函数；utility 侧「按任务归属取 projectId、复用管家工具的宿主执行器」这条新入口没有任何用例触达。补了 `v15-05d-d4-ipc-entry.test.ts`（3 条，经 `createUtilityRuntime` 的真实 IPC 入口）：普通任务 / 没有运行返回 null；有运行时投影与库里-only 的未知数如实；D3 候选按条目与输出键列出；取消落在库里的运行（取消意图落库；条目还在 running 时投影如实算 `cancelling`，要有实例读到意图才终局成已取消）；跨项目（任务在 A、运行在 B）按「不存在于当前项目」拒绝且 B 的运行不动；未知动作与不存在的任务报错。

变异检查：§6.1 的 M1–M5 由复核方独立重跑（按当前代码重新取锚点），全部有用例失败；另加 M6——把动作入口的项目身份从「任务行」改成「从 runId 反查」，被新增的跨项目用例杀掉。六项全部还原（按字节核对）。

### 11.1 复核后的验证（最终树：工人提交 + 复核追加，文档在其后）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过，0 个错误 |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02`（规格 §11） | 32 个文件，439 条全过（§6 的 436 + 复核 3 条） |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration`（规格 §11） | 25 个文件，143 条全过 |
| `pnpm test src/renderer/src` | 32 个文件，345 条全过（任务详情面板的组件测试在别的过滤下，见 §6 与 §8） |
| `pnpm test bot- workflow- task-lifecycle db- task-selection needs-you task-card rel-10` | 48 个文件，477 条全过 |
| `pnpm test`（冻结后全量） | **229 个文件（225 通过、2 失败、2 跳过），2264 条里 2 失败 / 2259 通过 / 3 跳过，352 秒**。两个失败是既有的两条 macOS 既有失败（`r4-aa08-executor-wiring.test.ts:243`、`rel-05-native-resources.test.ts:444`，临时目录符号链接）。基数是 D3 修复分支定稿树的 2235 条，本分支比它多 29 条：工人的 26 条加复核的 3 条，没有新失败。回归期间工作树没有动过（启动前后工作区 diff 的哈希一致）。 |

### 11.2 对 §10 各条保守解读的复核意见

- 开关只关 MCP 工具面对话可见性（宿主内部只读查询与任务级取消级联照常）：**同意**——这正是 §9「关闭后冻结新认领，保留查询、取消、核账」的字面意思。
- 库里-only 的运行不给决定按钮：**同意**；重试按钮同样只在本进程推进时给出，与宿主能力一致。
- 每回合工具上限对新工具生效：**同意**（同一记账机制，没有豁免是正确方向）。
- 四个动作 id 只进交互式会话授权：**同意**；任务运行的 Run 授权不含它们，将来要开另立口径。

### 11.3 复核没有重做的部分

- 桌面真机点验、真实 CLI 会话里的 MCP `tools/list`：与 §8 相同，未执行。
- 本节数字按最终树复跑；渲染层的文件数与 §6 一致（§6 的 32 文件 / 345 条即最终树口径）。
## 12. 第一轮第三方复审修正（`fix/v1.5-05d-d4-review`，2026-12-20）

复审对 `93975bb` 的结论是「需要修正」，报了三个问题：D4-01（P0）Manager 可以在没有人工确认记录时推进审批节点、D4-02（P1）`TASKS_WORKFLOW_ACTION` 入口不验证运行归属、D4-03（P1）`WorkflowRunPanel` 在后台状态变化后不自动刷新。按「先复现、再修复、再补回归与变异检查」逐项处理；复用现有架构，没有新增权限管理层，没有迁移（`approvals.kind` 是不受枚举约束的文本列，新增一种 `workflow_decision` 不需要改表，`SCHEMA_VERSION` 仍是 42）。

修复分支从 `93975bb` 开出，先合入了已合并 D3 的 dev `41bf215`（合并提交 `f421e78`；冲突只有规格表相邻的 D3 / D4 两行与路线图、迭代文档里的同一句，D3 取 dev 的合并记录、D4 保留实施状态）。

### 12.1 复现（实测）

在 `f421e78`（修正之前）上新增用例：管家会话里没有任何确认卡（`listApprovals` 为空），先调 `ade_workflow_status` 拿到候选摘要，再调 `ade_workflow_decision`，参数里的 `action: 'approve'` 与 `note: 'CEO 批准当前候选'` 都由调用方自己填。结果：

```
AssertionError: expected 'accepted' not to be 'accepted'
  v15-05d-d4-manager-controls.test.ts:593
```

调用被接受。根因（读代码）：工具 schema 要求模型提供 `action` / `digest` / `note` 五个参数；宿主执行器只做三件事——运行是否属于当前项目、上游依赖是否满足、把模型给的摘要交给协调器与当前候选比对——没有任何一步核对「人是否做过这个决定」。§2 原先的「Manager 不能自批」因此是错的。

### 12.2 D4-01：人工审批必须有宿主可验证的确认依据

落点（复用 approvals 表与「需要你处理」的确认卡）：

| 环节 | 落点 | 规则 |
|---|---|---|
| 补卡 | `bot/workflow-run-sync.ts` 调 `bot/workflow-decision-approval.ts` 的 `ensureWorkflowDecisionApproval` | 运行在本进程推进并停在审批时，状态回写给每次停靠补一张 `kind = workflow_decision` 的待确认卡；负载绑定运行、条目、停靠点（interruptId）、待审步骤、修订号与候选摘要；同一次停靠只补一张 |
| 作废 | 同文件 `invalidateWorkflowDecisionApprovals` | 运行到终态时还在等人的卡一律作废；停靠点换了（候选、步骤或修订变了）旧卡作废；人已经裁决过的卡是记录，不改写；作废留审计 |
| 裁决 | `resolveApprovalRequest`（`APPROVALS_RESOLVE` 的处理函数） | 人选的动作必须是停靠点给出的动作之一（`approve` 记为批准，其余记为驳回，状态由动作推出；没给动作时按状态推，推不出来就拒绝并说明可选动作）；裁决落库（状态 + actor 为 user 的 `approval.approved` / `approval.rejected` 审计）之后立刻把人的决定应用到运行，结果写回卡 |
| 转达 | `ade_workflow_decision`，参数只有 `runId` / `itemId` / `approvalId` | `verifyWorkflowDecisionConfirmation`：卡必须存在于当前项目、是工作流审批、绑定的运行与条目与这次调用一致、人已裁决、卡上记录了人选的动作、绑定的停靠点与协调器当前的待审停靠逐项一致；动作与候选摘要都取自卡，不从模型取 |
| 界面 | `executor/workflow-task-view.ts`、`WorkflowRunPanel.tsx`、「需要你处理」 | 停靠点有等人的确认卡时，卡上给出的每个动作一个按钮，点击 = 裁决那张卡；候选摘要不经界面传递；提示如实说「已应用 / 没应用」 |

工具 schema 是 `.strict()`：模型附带的 `action` / `digest` / `note` / `confirmed` 一律 `invalid_argument`，不触达执行器。候选摘要只留在宿主侧做身份与版本匹配：状态查询的文字摘要不再写出摘要前缀，动作清单里也没有摘要。

来龙去脉（读文档得出）：[05C 证据](TK_MONEY_V1.5_05C_HOST_ENTRY_EVIDENCE.md) §12 的待定项「决定 1」在四个工具接入之前就写明——「工具只是转达、不代替人做决定」要靠宿主在调用时要求人确认来保证，不能只靠工具描述。D4 交付把四个动作都登记成 `allow`（`shared/execution-authorization.ts` 的交互式会话授权规则），却没有在调用时要求确认，这是 D4-01 的直接来源。修正之后授权表没有动（不新增权限管理层）：决定动作仍是 `allow`，人的确认由执行器在调用时核对确认卡；重试动作也是 `allow`，它核对的是项目的费用授权与对账规则（规格 §6「核对批准与费用」），不经过确认卡——重试要不要另加逐次的人工确认，留给复审确认，本轮没有改。

回归（全部实测；管家一侧经宿主 MCP 服务的真实 `tools/call` 入口，见 `v15-05d-d4-manager-controls.test.ts`）：

| 复审要求 | 用例 | 断言的副作用 |
|---|---|---|
| 无人工确认 | 没有确认卡；卡还在等人 | `human_confirmation_unverified` / `human_confirmation_pending`；第二步不派工（驱动会话数不变）；批次仍是 `paused`；两条 blocked 审计 |
| 伪造确认 | 别的种类的审批、别的项目的确认卡、绑定别的运行 / 别的条目、负载残缺、没有记录人选的动作 | 六种都是同一句拒绝理由（不泄露状态）；不派工；别的项目的卡原封不动；六条 blocked 审计 |
| 旧候选 | 两个审批点的 Kit：人在第一个停靠批准过的卡用到第二个停靠；绑了别的候选摘要的卡 | `stale_candidate`；不派工；人在新停靠的卡上批准后照常应用并跑完 |
| 重复提交 | 同一张卡转达两次 | 第二次 `duplicate`，第二步只有一次派工；两条 allowed 审计都带卡标识 |
| 合法人工确认 | 人在卡上批准 / 驳回 | 裁决落库（`decidedAction`、`relay.accepted`）与 actor 为 user 的 `approval.approved`；立刻应用、第二步派工；同一裁决幂等、改判被拒；卡上没有的动作 / 撤销 / 状态与动作不一致都被拒且裁决不变 |

同文件另有两条经启动记录登记的运行：停靠后补卡（回写之前任务详情没有决定按钮，补卡之后每个动作一个按钮、都指向这张卡；同一次停靠不重复补），取消运行后待确认卡作废并留审计（作废的卡不能批准、转达被拒），停靠点换了之后绑定旧停靠的待确认卡作废、人已裁决的卡不改写。

连带核对（全部实测）：确认卡合法也绕不过协调器（`no_pending_review` / `run_cancelled` / 别的实例推进的运行，05C）；裁决的 IPC 入口（库里的运行应用不了时如实写在卡上，其它种类的审批卡走原路径）；05C 的决定工具用例与 D2 的两处决定入口用例按新口径改写（上游被重新打开时照样不派发；提交之前任务放回进行中、被拒后停回原状）。

### 12.3 D4-02：任务详情的动作入口核对运行归属

`TASKS_WORKFLOW_ACTION` 在转发到宿主执行器之前先核对（`executor/workflow-task-view.ts` 的 `workflowActionTargetRefusal`）：运行行存在于任务所属的项目、`run.taskId === task.id`、界面带的修订与运行的当前修订一致、重试与决定的条目在这次运行的冻结清单里。任何一项对不上就拒绝（不碰目标运行）并留审计（`workflow_action_refused`，记在任务自己的项目下，只带界面给的标识）。界面侧的入参带上了状态视图里的修订；未知动作仍报原来的错。

回归（`v15-05d-d4-ipc-entry.test.ts`，经真实 IPC 入口）：同项目不同任务的取消 / 决定 / 重试一律拒绝，目标运行没有取消意图、条目状态不变，三条 blocked 审计；从运行自己的任务发起同一个取消则放行到宿主执行器。修订对不上、缺修订号、条目不在清单里、缺条目标识都拒绝并留审计，对齐之后照常生效。跨项目（任务在 A、运行在 B）在入口拒绝，拒绝理由不说它登记在哪个任务名下。

### 12.4 D4-03：面板自动刷新

逻辑抽到不依赖 React 的 `task-card/workflow-run-refresh.ts`，面板只接线：

- 复用现有事件：订阅 `window.ade.agentSession.onStatus`，视图所属项目里有会话状态变化就重拉，连着来的推送合并成一次；换项目重新订阅；
- 面板级轻量轮询：批次没到终态时每 3 秒重拉，到终态就停；
- 手动刷新：头部按钮随时可点；
- 旧请求不覆盖新状态：`useAdeStore.loadWorkflowStatus` 给每个任务记请求序号，只让最后一次请求的结果落地（旧请求失败也不清空新状态）。

回归（渲染层）：控制器 3 条（推送按项目筛与合并、轮询的开始与停止、停止时清理干净）；视图模型新增 4 条（轮询判定、确认卡状态、动作入参带修订与确认卡、决定按钮指向确认卡）；store 3 条（旧请求不落地、旧请求失败不清空 / 最新一次失败才清空、裁决后的提示如实）。

### 12.5 变异检查（全部实测：改坏 → 对应用例失败 → 还原，按字节核对）

| 变异 | 位置 | 结果 |
|---|---|---|
| M1 跳过整段确认核对（任何 approvalId 都当作已批准） | `bot/workflow-decision-approval.ts` | MW14 文件 6 条失败：无人工确认、伪造确认、旧候选、重复提交、合法人工确认与 MW14 的决定用例 |
| M2 跳过「卡还在等人」的判断 | 同上 | 无人工确认用例失败 |
| M3 跳过「卡已失效」的判断 | 同上 | 回写补卡 / 作废用例失败 |
| M4 跳过绑定核对（项目 / 运行 / 条目） | 同上 | 伪造确认用例失败 |
| M5 跳过旧候选核对（停靠点 / 步骤 / 修订 / 摘要） | 同上 | 旧候选用例与 MW14 的决定用例失败 |
| M6 不要求卡上记录了人选的动作 | 同上 | 伪造确认用例失败 |
| M7 转达时用当前候选的摘要而不是卡上绑定的摘要 | `bot/tool-handlers.ts` | **存活，等价变异**：摘要与当前停靠的比对在 M5 那一处已经做过，走到提交这一步两者必然相等，换成哪个都一样。不记成被杀 |
| M8 人裁决后不应用（只记录） | `bot/workflow-decision-approval.ts` | 05C 的决定用例、合法人工确认、停靠点更换三条失败 |
| M9 裁决不核对动作是不是停靠点给出的 | 同上 | 裁决入口用例与合法人工确认用例失败 |
| M10 裁决允许撤销工作流确认卡 | 同上 | 裁决入口用例失败 |
| M11 状态回写不补确认卡 | `bot/workflow-run-sync.ts` | 回写补卡、停靠点更换两条失败 |
| M12 状态回写不作废跑完的运行上等人的卡 | 同上 | 回写补卡用例失败 |
| M13 状态回写不作废绑定旧停靠的卡 | 同上 | 停靠点更换用例失败 |
| M14 工具 schema 不再 strict（接受模型给的 action / digest / note） | `mcp/bot-tools.ts` | 复现用例、参数校验用例、伪造 projectId 用例失败 |
| M15 已失效的卡不拦（交给协调器去拒） | `bot/workflow-decision-approval.ts` | 回写补卡用例失败 |
| N1 不核对 `run.taskId === task.id` | `executor/workflow-task-view.ts` | 同项目不同任务用例失败 |
| N2 不核对修订 | 同上 | 修订与条目归属用例失败 |
| N3 不核对条目归属 | 同上 | 修订与条目归属用例失败 |
| N4 不核对项目 | 同上 | 跨项目用例失败（别的项目的运行会被说成「登记在某个任务名下」） |
| N5 拒绝不留审计 | `utility/index.ts` | 同项目不同任务、修订与条目归属、跨项目三条失败 |
| P1 状态视图不防旧请求（先发后至也落地） | `store/useAdeStore.ts` | store 的两条请求序号用例失败 |
| P2 推送不按项目筛 | `task-card/workflow-run-refresh.ts` | 控制器的推送用例失败 |
| P3 连着来的推送不合并 | 同上 | 控制器的推送用例失败 |
| P4 停止时不清理 | 同上 | 控制器的推送与停止清理两条失败 |
| P5 终态批次也轮询 | `task-card/workflow-run-view.ts` | 轮询判定用例失败 |

如实记录一处中途修正：第一遍跑变异的时候，IPC 取消用例里刚加的一条断言本身写错了（它断言拒绝理由不含隔壁任务的标识，而运行标识本身就带着任务号），那条用例在每一项变异下都在失败。修正断言之后，受影响的 M9、M10、N1–N5 七项在修好的用例上重跑，上表取的是重跑结果（N4 由跨项目用例杀掉）。25 项全部还原，按字节核对；§6.1 / §11 的 M1–M6 没有重跑（它们钉的是没改的代码）。

### 12.6 验证

| 命令（在修复分支的代码头 `0c85cb8` 上） | 结果 |
|---|---|
| `pnpm run typecheck` | 通过，0 个错误 |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02`（规格 §11） | 32 个文件，451 条全过（§11.1 的 439 加 12：MW14 文件新增 8 条、裁决入口新增 4 条；05C / D2 / 只读视图的用例是改写，条数不变） |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration`（规格 §11） | 25 个文件，143 条全过 |
| `pnpm test src/renderer/src` | 34 个文件，357 条全过（§11.1 的 345 加 12） |
| `pnpm test bot- workflow- task-lifecycle db- task-selection needs-you task-card rel-10` | 49 个文件，483 条全过（§11.1 的 477 加 6：渲染层的视图模型与刷新控制器） |
| `pnpm run build` | 通过 |
| `git diff --check` | 干净 |
| `pnpm test`（冻结后全量） | **231 个文件（227 通过、2 失败、2 跳过），2288 条里 2 失败 / 2283 通过 / 3 跳过，580 秒**。两个失败是既有的两条 macOS 失败（`r4-aa08-executor-wiring.test.ts:243`、`rel-05-native-resources.test.ts:444`，临时目录符号链接）。基数是已合并 D3 的 dev `41bf215`（2235 条），本分支比它多 53 条：D4 交付的 29 条加本轮的 24 条（宿主侧 12、渲染层 12），没有新失败。回归期间工作树没有动过（启动前后 `git status --porcelain` 与工作区 diff 的哈希一致）；被测的是代码头 `0c85cb8` 加工作区里的文档改动，文档提交在其后。 |

### 12.7 没有做、留给后续阶段

- 真实 Agent 调用 0 次，真实发布 0 次（委派用假驱动，运行用夹具注册表）。
- 桌面真机点验未做：确认卡在「需要你处理」抽屉与任务详情里的实际呈现、轮询与推送刷新的实际观感，只有用例与代码走读支撑。
- 固定 Kit 里目前没有带 review 步骤的：生产里的审批停靠只会在带人工步骤的自定义 / 样本 Kit 上出现，「停靠 → 补卡 → 人裁决 → 应用」的完整链路没有在真实运行上走过。
- 会话状态推送里的 `runId` 是 Agent 子运行的标识，不是工作流运行的标识，所以面板按项目筛而不是按运行筛：同项目里别的工作流的会话状态变化也会触发一次只读重拉。
- 只在库里、不在本进程推进的运行，它的待确认卡不作废（宿主没有装配时不能把卡都作废）；人去批准会得到「已记录但没有应用」，管家转达也会被协调器拒绝。

## 第二轮复审核验

任务取消时作废所属任务仍待裁决的工作流审批，保留已裁决记录，并记录作废原因与审计。面板在每次 Effect 生命周期内创建和销毁刷新控制器，使用任务项目筛选推送，并在尚无运行视图时轮询。

针对性的 Manager 控制与刷新控制器测试共 17 项通过，类型检查和生产构建通过。Electron 实机操作及真实 Agent 业务验收尚待执行。05D-E2E 准备记录见 [验收准备](TK_MONEY_V1.5_05D_E2E_PREPARATION.md)。

全量回归结果为 2285 通过、1 失败、3 跳过。失败用例为 REL-10 CLI 超时后进程树退出确认，期望 processExited 为 true，实际为 false。单独复跑该文件仍有同一失败，另外 8 项通过。该问题待独立定位；不能将本次全量回归标记为通过。
