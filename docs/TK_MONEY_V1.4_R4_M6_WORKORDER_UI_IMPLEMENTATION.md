# TK-Money V1.4 R4｜M6-A 工单桌面总览 / 详情实施记录（PM-17–18 首个只读切片）

**实施基线：** `0f19b54`（分支 `r4/m6-workorder-ui`，schema v33）　｜　**范围：** R4 §7 桌面端交互规格、§24 CEO 收件箱与专业工作台的最小总览 / 详情切片、§16 AT-42 / AT-47 的界面承载部分　｜　**日期：** 2026-12-17

本包只交付**只读**的工单总览 / 详情 IPC 与最小 UI。没有确认、改基线、解阻、签收、退回等动作入口；这些动作与 PM-19 收件箱、PM-20 时间线、PM-21 趋势不在本包。没有做桌面实机截图，也没有真实模型 / 真实经营数据验证。

## 01　交付范围与改动文件

| 文件 | 改动 |
|---|---|
| `src/shared/work-order-view-contracts.ts`（新） | `WorkOrderOverviewItem`、`WorkOrderDetailView`、`WorkOrderDetailTask`、`WorkOrderEvidenceSummary` 共享只读视图契约。可 JSON 序列化，node / web 共用。 |
| `src/utility/db/work-order-views.ts`（新） | `listWorkOrderOverviews`、`getWorkOrderDetailView`、`requireWorkOrderViewId`、`coverageEvidenceFromEvaluation`。组合既有读取函数，无写入。 |
| `src/utility/db/work-orders.ts` | 新增 `listWorkOrders(store, projectId)`：按 `project_id` 过滤的只读查询。 |
| `src/shared/ipc.ts` | 新 IPC 频道 `WORK_ORDERS_LIST` / `WORK_ORDERS_DETAIL`，`AdeRendererApi.workOrders.list / detail` 类型。 |
| `src/main/index.ts` | 两频道加入 `forwardedChannels`，复用既有 UtilityBridge 代理。 |
| `src/preload/index.ts` | 暴露 `window.ade.workOrders.list(projectId)` / `detail(projectId, orderId)`。 |
| `src/utility/index.ts` | 两个 `switch` case：参数守卫后调用视图读取服务。 |
| `src/renderer/src/components/work-orders/WorkOrdersPanel.tsx`（新） | 项目看板「工单」总览 + 选中 + 加载 / 失败 / 空态。 |
| `src/renderer/src/components/work-orders/WorkOrderDetail.tsx`（新） | 单张工单的只读详情。 |
| `src/renderer/src/components/work-orders/work-order-helpers.ts`（新） | 标签、格式化、注意力判定、排序、汇总、下一步、错误归类等纯函数。 |
| `src/renderer/src/components/board/ProjectBoardView.tsx`、`src/renderer/src/lib/workspace-views.ts`、`src/renderer/src/store/useUiShellStore.ts` | 项目看板加「工单」页签（位于「目标与考核」与「项目设置」之间）；既有三页签测试同步更新。 |
| `src/renderer/src/components/work-orders/work-order-helpers.test.ts`（新）、`src/utility/__tests__/r4-m6-workorder-ui.test.ts`（新） | helper 纯函数测试 11 项；utility RPC / 视图契约测试 2 项。 |

**未改**既有工单核心 / 覆盖 / 验收实现与规范文档；**没有新增 DB 迁移**（见 §06）。

## 02　最小 IPC / preload 契约

两个只读频道（沿用现有 `utility RPC` 转发约定，main 不做额外数据加工）：

| 频道 | 参数 | 返回 |
|---|---|---|
| `ade:workOrders:list` | `{ projectId: string }` | `WorkOrderOverviewItem[]` |
| `ade:workOrders:detail` | `{ projectId: string, orderId: string }` | `WorkOrderDetailView` |

- preload：`window.ade.workOrders.list(projectId)`、`window.ade.workOrders.detail(projectId, orderId)`。
- `WorkOrderOverviewItem`：state / revision / baselineVersion、outcome、签收结论（`acceptanceVerdict` + 签收基线 / 时间）、`needsReview`、待确认提案版本、开放争议数、必需条件 passed / failed / pending / unknown 计数、必需证据覆盖（0..1）、`gapCriterionIds`、`issueCodes`、deadline、`nextReviewAt`、updatedAt。
- `WorkOrderDetailView`：
  - `summary`：直接来自 `getOrderSummary`（原始承诺 / 基线 / criteria / taskLinks / counts / progress / acceptance / pendingProposal，单一 baseline 版本一致读取）；
  - `tasks`：当前基线 TaskLink + 同项目任务的可展示字段（title / status / assignee / parentTaskId / blockedReason）；只对 `task.projectId === projectId` 的任务出详情，否则 `task: null`；
  - `evidence`：当前 baseline 的 `listWorkOrderEvidence` 结果（按 criterion / version 排序）；
  - `evidenceSummary`：total / active / revoked / superseded、有 active 证据的条件数、最近 observedAt；
  - `coverage`：`getWorkOrderCoverage` 报告（无已确认基线时为 `null`）；
  - `openDisputes`：`listWorkOrderDisputes(orderId, 'open')`；
  - `readAt`：宿主读取时间。

### 读取函数复用与覆盖证据桥

- 总览：`listWorkOrders(projectId)` → 每张工单 `getOrderSummary` → `getWorkOrderCoverage`。
- 详情：`getOrderSummary` + `listWorkOrderEvidence(当前 baseline)` + `getWorkOrderCoverage` + `listWorkOrderDisputes(open)` + 同项目任务读取。
- 覆盖引擎（M5-B）仍要求调用方注入 `WorkOrderCoverageEvidence[]`。本包只在 `coverageEvidenceFromEvaluation` 中把**当前 baseline 的 evaluateOrder 结果**作为证据输入：有 `evidenceId` 的结果按 `passed → passed`、`failed → failed`、`unknown → inconclusive`、`pending → pending` 映射；无 evidenceId（缺证据 / 已撤销）的结果**不生成**覆盖证据。
- 因此只有 evaluation 判 passed 的条件才可能 `verified`；活跃直接任务只会让它到 `covered`，`task.status === 'done'` 没有任何分支能产生 `verified`。`coverage.evaluatedAt` 用 evaluation 的 `evaluatedAt` 作为 now，过期判断与同一次评估对齐。
- 没有接新的证据表 / 迁移 / 外部数据源；覆盖缺口来自既有 M5-B 引擎输出。

### 严格校验与跨项目隔离

- `requireWorkOrderViewId(value, field)`：非字符串、空串、纯空白都抛 `${field} 必须是非空字符串`；合法值 trim 后使用。
- 列表：项目不存在 → `项目不存在: <projectId>`；查询 `WHERE project_id = ?`，返回记录必属该 projectId。
- 详情：先验证项目存在，再 `getOrderSummary(orderId)` 并校验 `summary.projectId === projectId && summary.orderId === orderId`。**他项目工单与不存在的工单使用同一句** `工单不存在或不属于该项目: <orderId>`，错误中不带对方标题、摘要或计数，不泄漏存在性。
- 任务详情只在 task.projectId 等于请求 projectId 时返回，否则 `task: null`；taskLinks / evidence 再做一次 projectId / orderId 过滤。没有返回任何其他项目的标题、条件、证据或任务。
- utility RPC 的 `handleRequest` 仍按既有格式把错误转成 `{ ok: false, error: message }`；preload 不捕获、不重写。

## 03　Renderer「工单」总览 / 详情

入口：**项目看板 → 工单页签**（不新增左栏主导航）。既有「任务看板 / 目标与考核 / 项目设置」顺序保留，只在中间插入「工单」。

### 总览（PM-17 首个切片）

- 头部：项目名、只读标识、刷新按钮；汇总 chips：全部 / 执行中 / 待决策 / 风险 / 已结案。
- 每张卡片：state 徽标（含「执行中」）、评估结果、`待决策` / `风险` / `即将到期` 徽标、必需条件通过 x/y、必需证据覆盖百分比、风险原因、`下一步`、负责人、修订 revision、基线 baselineVersion、更新时间。
- 排序：风险优先，其次待决策，再按生命周期状态 rank、updatedAt 倒序、标题；纯 helper 不修改输入数组。
- 点击卡片即选中同一个 orderId，右侧（窄屏为下方）读取并展示该工单详情。

### 详情（PM-18 首个切片）

- **下一步**：按 state / outcome / 阻塞计数 / 未解决争议 / 待复核生成只读提示（明确「不提交任何决定」）；同时列出待决策 / 风险原因。
- **原始承诺与基线**：原话 quote、来源、意图摘要、预期结果、约束、待授权、批准人 / 时间、基线版本、deadline、timezone。未确认基线时说明没有可评估条件，并只把待确认提案标成「尚未生效，不是承诺」。
- **结果评估**：评估结果（outcome）、必需通过 / 未通过 / 待核验 / 缺证据计数、必需证据覆盖、参考分（明确标注不是正式验收结论）、全部计数、条件 issues（每条含建议；默认的 `CHECKS_INCOMPLETE` 不混入条件问题，也不判风险）、当前可选结案结论；并说明该只读摘要的 checks 缺省未通过，签收时宿主会重新评估，已签收快照的核对结果见验收状态。
- **逐条件卡片**（必需在前）：状态（已通过 / 未通过 / 未知 / 未到核验时点）、必需 / 可选、目标、实际值、条件 id、参考分、口径 / 来源 / 核验方法 / 核验人、核验窗口、证据版本 / 来源 / 观察时间 / 签收人 / 哈希、判定码、原因、下一步、覆盖状态与补救、必需缺口徽标。
- **覆盖缺口**：必需缺口数、verified / covered / partial / uncovered 计数、缺口条件 ID、受影响任务、不确定性、完整性 issues。
- **验收状态**：最近签收快照的 verdict / 基线版本 / 签收人 / 时间 / 理由 / 权限与成本核对 / 证据引用数 / 快照哈希；旧基线快照提示；`needsReview` 与 openReviews（code、detail、通知人、时间）；未解决争议列表；未签收时明确说明评估结果不等于签收结论。
- **任务链接**：任务标题 / 状态 / 负责人 / 阻塞原因、purpose（直接 / 支撑 / 探索）、贡献条件、supports、用途、问题、停止条件、复查时点、资源限制。
- **证据摘要（当前基线）**：active / revoked / superseded 计数与最近观察时间；证据列表显示 kind、status、source、scope、observedAt、signedBy、实际值、哈希、sourceEventKey、query、产物、撤销人 / 原因、supersededBy。
- **版本与边界**：revision、baselineVersion、planId、待确认提案；说明本页只读、不提供确认 / 改基线 / 解阻 / 签收 / 退回，也未实现趋势预测或概率。

### 状态与交互边界

- 加载中显示 spinner；列表 / 详情失败显示 `role=alert` 的明确原因与重试按钮；项目为空时给出空态与「去对话提出需求」跳转；没有选择项目提示「请先选择项目」。
- 错误分类 helper 把 `permission`（无权限 / forbidden 等字样）单独归为「无权限查看」并提示申请入口；这是**展示层分支**，当前宿主没有按角色的项目权限模型可产生它（见 §08）。
- 详情刷新失败且之前有同一工单的成功快照时，保留旧快照并显示读取时间；切换项目立即清空列表、选中项和详情（渲染时再以 projectId / orderId 兜底校验，防止上一项目数据闪现）。
- 列表刷新后若选中的工单消失，则清除选中。`nowMs` 每 30 秒刷新，用于过期 / 即将到期判定。
- 所有可交互元素为原生 button（键盘可聚焦）；状态都有文字标签，不只靠颜色。
- 没有写操作：除刷新 / 重试 / 去对话外没有动作按钮；没有新增任何写 IPC。

### 诚实显示（PM-12–15 事实不被夸大）

- 缺证据结果显示 `unknown`「未知 / 缺证据」或 `pending`「未到核验时点」，不显示 passed，不显示 0。`formatWorkOrderValue(null)` 是「未提供」，与 `0` 区分。
- 页面没有任何「任务完成率」或按任务状态推导的达成率。证据覆盖只统计 passed + failed（有依据），并明确说明 pending / unknown 不计入；`covered` 只写「有覆盖路径」，不写成达成。
- `outcome` 与签收快照（acceptance verdict）分开显示：outcome 是评估，签收结论只来自 acceptance 快照；未签收时显示「尚未签收」。
- `getOrderSummary().progress` 的 checks 缺省为 false，`issues` 恒含 `CHECKS_INCOMPLETE`。前端**不**据它判风险（`getWorkOrderAttention` 只用条件计数 / 缺口 / 争议 / 待复核 / 逾期），详情同时说明该 only-read 摘要的 checks 缺省未通过、签收时会重新评估；不以 `canSignAchieved` 作本次只读摘要的最终结论。
- 「待决策 / 风险」是展示层对宿主事实的分类（不落库、不新增状态）：待决策来自 clarifying / pending_confirmation / in_review、待确认提案、待复核、未解决争议；风险来自必需失败、必需缺证据、覆盖缺口、未解决争议、待复核、超过 deadline（且未 achieved）。closed / cancelled 的历史计数不再当作当前风险。

## 04　自动化验证

新增测试（2 文件 13 项）：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/renderer/src/components/work-orders/work-order-helpers.test.ts` | 11 | 四种 target 与值格式化（null 不写成 0）、比率缺数、哈希缩写、注意力 / 风险 / 逾期、CHECKS_INCOMPLETE 不判风险、排序与输入不变、汇总 / 空态、下一步文案、错误分类、证据摘要、逐条件行（必需在前、缺证据仍 unknown、证据 / 缺口绑定）。 |
| `src/utility/__tests__/r4-m6-workorder-ui.test.ts` | 2 | utility RPC 总览按项目隔离；projectId / orderId 缺失 / 空串 / 非字符串被拒；未知项目；跨项目详情与不存在同句错误、不泄漏标题；详情字段（承诺、基线、revision、criteria、任务链接、逐条件结果）；缺证据不达成、有任务 only covered 不 verified；提交证据后 passed → coverage verified、证据来源 / query / 版本 / 摘要；真实 closeOrder 后的签收快照；撤销证据后旧快照保留、needsReview、结果回到待核验、缺口回来。 |

**已运行命令与结果**（worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m6-workorder-ui`；运行环境需要 `$env:pnpm_config_verify_deps_before_run='false'`，node_modules 为 junction）：

- `pnpm run typecheck`（node + web）：**通过**，0 错误。
- 新增定向：`pnpm exec vitest run src/renderer/src/components/work-orders/work-order-helpers.test.ts src/utility/__tests__/r4-m6-workorder-ui.test.ts` → **2 文件 / 13 项通过**。
- 相关回归：workspace-views、useUiShellStore、work-order-contracts、r4-m5-workorder-core / coverage / acceptance、db-migration-v32 / v33 → **8 文件 / 50 项通过**。
- `pnpm run build`：默认系统 TEMP 下两次在 esbuild 删除临时文件时报 `Access is denied`；将 `TEMP` / `TMP` 指到工作区本地目录后 `pnpm run build` **成功**（main / preload / renderer 均构建通过），随后清除了该临时目录。默认 TEMP 失败的具体原因未确认。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **119 个测试文件通过（119/119），1129 项通过，1 项跳过（共 1130 项），0 项失败**（373.12s）。全量运行后又调整了 `WorkOrderDetail` 对默认 `CHECKS_INCOMPLETE` 的展示过滤（非测试覆盖的展示代码）；随后 `pnpm run typecheck` 与新增 13 项定向测试再次通过，最终 build 也再次通过。

## 05　未被本包覆盖 / 未验证边界

- **没有桌面实机截图，也没有手动点开 Electron 窗口验证**。只验证了 typecheck、utility IPC 契约测试、helper 纯函数测试、相关回归与 build。
- **没有写操作**：确认提案、确认基线、改基线版本、解阻、签收、退回、撤销证据、重新打开等界面动作全部未做；也没有 PM-19 统一收件箱 / 决策、PM-20 时间线、PM-21 趋势复盘、PM-22 跨周期试点。
- 没有实现「从需求创建」流程：空态只给去对话的入口；本页不创建工单。
- **没有 RBAC / 项目权限模型**：宿主的保护是参数校验 + projectId 归属（跨项目读与不存在同样报错）。UI 的「无权限查看」分支只是对 host 拒绝消息的归类，当前没有真实权限策略能触发它；也没有申请入口后端。
- 没有静默推送 / 实时刷新：数据在切换选中、刷新、切换项目时重新读取；`nowMs` 每 30 秒只更新到期判定，不自动重拉数据。
- 没有做「加载失败保留上次列表」的持久快照；详情刷新失败时会保留同一工单的上一次成功快照，切换项目时清空。
- `CHECKS_INCOMPLETE` 恒在 `getOrderSummary().progress.issues` 中（read-only 摘要 checks=false）；本包不把它列为条件问题、不用它判风险，也没有伪造权限 / 成本核对。已签收快照的 checks 才按快照显示。
- 覆盖证据桥只来自 evaluation 结果，不是新的「已验收」数据源；证据仍由 M5-C 既有接口写入，本包没有接外部数据源或真实模型。
- 没有做 AT-42 / AT-47 的完整场景（实时进展重连、两版差异 / 旧审批失效）；本包只是它们依赖的总览 / 详情只读切片。
- 没有做无障碍自动化 / 屏幕阅读器测试；只有语义标签与键盘可聚焦的原生按钮。
- 没有专门实现 R4 §24 的窄窗口单栏逐层进入 / 返回保留位置（当前列表与详情是同一个可堆叠布局），也没有跨页签保留选中项（切走再回来会回到未选中）。
- 没有改任何规范文档；没有新增依赖。

## 06　迁移号与回退

- **新增迁移：无。** `SCHEMA_VERSION` 保持 **33**（`work_order_acceptance_v33` 仍是最新）；`schema_migrations` / `openDatabase` 升级清单未改。
- 只新增一条 `SELECT ... FROM work_orders WHERE project_id = ?` 的只读查询（`listWorkOrders`）与复用既有读取函数；没有新表 / 列 / 索引 / 触发器，没有写库。
- 回退：回退本提交即可撤掉视图契约、只读服务、两频道与「工单」页签；无数据迁移需撤销，现有工单 / 证据 / 快照原样保留。
