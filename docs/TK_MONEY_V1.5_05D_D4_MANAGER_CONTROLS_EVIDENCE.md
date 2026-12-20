# V1.5-05D · D4 管家四工具受控注册 + 计划卡与任务详情 · 证据

日期：2026-12-20 · 分支 `feat/v1.5-05d-d4-manager-controls` · 基线提交 `e759420`（`fix/v1.5-05d-d3-review` 的代码头）。
本文把「实测 / 读代码得出 / 推断」分开写；没有跑过的一律不写成实测。

## 1. 基线、范围、开关与回退

- 基线：`e759420`。本分支在其上有工人的提交与集成复核的追加（见 §7 与 §11）；2026-12-20 已推送到 origin 同名分支，未合并，没有合并 dev。
- 范围：只做规格 §6 表的前四行（workflow.status / cancel / decision / retry）的受控注册、指纹与界面最小交付（计划卡、任务详情）。list_kits / propose / save_kit 属 M1 / M2，没有实现。
- 开关：`ADE_WORKFLOW_KIT_TOOLS`（`src/utility/coordinator/workflow-kit-policy.ts`），**默认关闭**（只有取值 `1` 打开）。只控制四个工具对管家对话的可见性；不受 `ADE_WORKFLOW_KIT_PLANNING` / `ADE_WORKFLOW_KIT_START` 影响，也不影响它们。
- 回退：把开关关闭（或不设置）即回到 D4 之前的工具面；指纹随之回到旧值（有逐字相同的用例）。已产生的运行数据（workflow_runs / workflow_items / workflow_item_outputs / 审计）全部保留，没有删除表或列的回退路径。
- 不变项：四个工具的定义（`bot-tools.ts`）与执行器（`bot/tool-handlers.ts`，05C 交付）没有改语义；普通任务、旧工具、规划与启动路径的行为不变（相关既有回归全部通过）。

## 2. 现在能做什么

实测（以下每条都有用例）：

- 开关打开时，四个 Workflow 管家工具出现在管家对话（`surface=bot`）会话的 `tools/list` 里；面板会话与任务运行的会话不出现。开关关闭时四个工具不出现在工具面，`tools/call` 直接拒绝（`authorization_denied`）并写 `execution_authorization` / blocked 审计；旧工具清单与关闭前逐字一致。
- 项目身份永远取会话绑定的项目：参数 schema 是 `.strict()`，模型伪造 `projectId` 会得到 `invalid_argument`，不会被执行；runId / requestId 属于别的项目时按「不存在于当前项目」拒绝，拒绝理由与审计不携带其他项目的状态。
- 跨项目与重复提交（MW14）：状态查询幂等且不泄露；跨项目取消 / 决定 / 重试拒绝并审计在调用方项目下；取消幂等（取消意图只落一次）；决定只推进一次（重复决定 `duplicate`，第二步委派调用数不变）；重试不会对同一条目二次派发（协调器按「只有失败条目可以重试」拒绝）。
- 决定只转交与当前候选匹配的人工决定：旧候选摘要（`stale_candidate`）拒绝且不派工；没有待审停靠点 / 已取消运行原样拒绝；Manager 不能自批——工具只转达人给的动作与摘要，宿主比对当前候选。没有向模型开放 `startRun` 或任何自批入口（工具面里根本没有这两个动作）。
- 指纹（规格 §6「登记新工具导致适配器指纹变化后重新验证」）：开关关闭时 `configDigest` 与 D4 之前的口径逐字相同；打开后名单多四个名字、digest 变化；按旧指纹落库的 verified 记录在新指纹下不再算「当前」（`freshSessionAdapterVerification` 返回 null），按新指纹重新落 verified 后恢复可用。
- 没有部署依赖（宿主没有装配 `workflowHostDeps`）时四个工具返回明确的不可用原因（`workflowHostDeps` 缺失提示），不抛裸异常（05C 既有用例继续覆盖）。
- MW18：开关关闭后，已存在的运行仍可查询（只读状态视图、只读状态查询）与处理（既有任务级取消级联落取消意图、结束停在审批的条目、投影可核账）。

## 3. 界面最小交付

读代码得出 + 渲染用例断言（桌面真机点验未做，见 §8）：

- 计划卡（`PlanMessageCard.tsx` + `chat/plan-method-view.ts`）：每个计划项显示执行方法「普通执行 / 已选模板 / 临时流程」；已选模板显示 `kitId@精确版本`、选择理由、输入（`端口 ← 字面量/资产`，来自 D1 盖章的 `workflowTrial`）与人工步骤（`humanDocks`）；预计费用沿用条目右上角既有金额。临时流程只在类型上区分并如实显示「暂不可用：草稿图（M1）还没有开放」，不实现 M1；「提取为模板」（M2）没有出现。
- 任务详情（`TaskDetailDrawer.tsx` + 新组件 `task-card/WorkflowRunPanel.tsx` + 视图模型 `task-card/workflow-run-view.ts`）：工作流任务显示当前修订、分母（冻结清单条目数）、成功 / 失败 / 阻塞计数、回执区（未决调用与推进次数；库里的投影如实写「未知」，null 不渲染成「没有」）、D3 候选与版本（条目 × 输出键 → 资产版本 + 摘要前 12 位）。
- 按钮只显示当前可用动作：动作清单由宿主从状态投影推导（`executor/workflow-task-view.ts`）——终态批次不给取消；库里-only 的运行只给查询与取消，不给重试与决定（推进它的实例才接得动）；重试只在条目失败、本进程推进且没有结果不明调用时出现；决定带状态投影里的候选摘要。点击后走新增 IPC（`ade:tasks:workflowStatus` / `ade:tasks:workflowAction`），宿主按任务归属重新取 projectId 并复用管家工具的宿主执行器再校验一遍；拒绝时界面如实贴宿主原因（`WorkflowRunPanel.runAction` 的 `status: 'error' / 'rejected'` 分支）。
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
| 不开放任意启动 / 自批 | 工具面只有 status / cancel / decision / retry 四个动作；`startRun` 不在工具面 |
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
- `src/utility/mcp/bot-tools.ts`（动作 id 改引共享常量、定义表改用 `AdeMcpToolDefinition`、注释更新；工具语义未改）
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
- 06：任务详情面板的自动刷新目前依赖动作后与挂载时的两次拉取，停靠事件的推送刷新未接（可复用 D2 的回写事件）。
- 界面动作的 `note`（决定人说明）目前由界面固定生成（「CEO 在任务详情里做出决定：…」）；如需 CEO 自填说明，留给后续迭代加输入框。

## 10. 解读与待确认（按最保守方式实现的点）

- **开关关闭时「已有的运行仍可经只读路径查询」**（任务书）：解读为「开关只关 MCP 工具面对话可见性，不关内部只读查询与既有任务级取消路径」。因此 MW18 用例允许开关关闭后 `handlers.workflowStatus`（宿主内部只读路径）照常返回、任务级取消级联照常落意图；只有「管家对话里的 MCP 工具调用」被拒。若产品希望连宿主内部只读路径也冻结，需要另立口径。
- **决定按钮的候选摘要来源**：库里-only 的运行投影里没有候选摘要，界面因此不显示决定按钮（而不是放一个点了会被拒的按钮）。停着审批的运行重启后，界面将只能取消或等本进程接管——这是「界面不放行宿主会拒绝的动作」的直接推论。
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
