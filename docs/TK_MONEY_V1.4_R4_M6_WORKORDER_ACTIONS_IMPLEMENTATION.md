# TK-Money V1.4 R4｜M6-B 工单 CEO 写操作 IPC 与界面实施记录

**实施基线：** `577391f`（分支 `r4/m6-workorder-actions`，schema v34）　｜　**范围：** R4 §7 桌面端交互、§24 CEO 收件箱与专业工作台中的「确认提案 / 签收结案 / 退回补做 / 解除阻塞」最先可用切片　｜　**日期：** 2026-12-17

本包在 M6-A 只读总览 / 详情之上增加 CEO 写操作：确认待确认提案、签收或按实际结果结案、退回补做与其他生命周期动作、解除 open 阻塞。没有新页面，没有做 PM-19 统一收件箱；**没有新增 schema 迁移**（`SCHEMA_VERSION` 仍为 34）。没有做桌面实机截图或人工点击验证，边界见 §08。

## 01　交付范围与改动文件

| 文件 | 改动 |
|---|---|
| `src/shared/work-order-action-contracts.ts`（新） | `WorkOrderConfirmRequest / Result`、`WorkOrderCloseRequest / Result`、`WorkOrderTransitionRequest / Result`、`WorkOrderResolveBlockerRequest / Result`；`WORK_ORDER_CEO_TRANSITION_ACTIONS`（界面可发起子集）与需 reason 的动作清单。全部可 JSON 序列化，node / web 共用。 |
| `src/shared/work-order-contracts.ts` | `WorkOrderTransitionAction` 与 `WORK_ORDER_ACTION_TRANSITIONS` 增加 `return_for_rework: in_review → active`（R4 §3 的验收退回 / 需要补做）。 |
| `src/shared/work-order-view-contracts.ts` | `WorkOrderDetailView` 增加 `openBlockers: WorkOrderBlocker[]`。 |
| `src/shared/ipc.ts` | 新频道 `WORK_ORDERS_CONFIRM`、`WORK_ORDERS_CLOSE`、`WORK_ORDERS_TRANSITION`、`WORK_ORDERS_RESOLVE_BLOCKER`；`AdeRendererApi.workOrders` 增加 `confirm / close / transition / resolveBlocker`。 |
| `src/preload/index.ts` | 四个 `ipcRenderer.invoke` 包装。 |
| `src/main/index.ts` | 四个频道加入既有 `forwardedChannels`，复用 UtilityBridge 代理。 |
| `src/utility/db/work-order-actions.ts`（新） | 四个写操作 wrapper：严格入参校验、项目 / 工单 / 提案 / 阻塞归属校验、复用既有事务函数，并在同一事务里回读最新详情。 |
| `src/utility/db/work-order-views.ts` | 详情读取附带当前 open 的 `listWorkOrderBlockers`（按 projectId / orderId 过滤）。 |
| `src/utility/db/work-orders.ts` | `WorkOrderLifecycleAction` 增加 `return_for_rework`；`transitionWorkOrder` 对该动作要求 reason。 |
| `src/utility/index.ts` | 四个 `switch` case，把参数交给 `work-order-actions` 校验后执行。 |
| `src/renderer/src/components/work-orders/WorkOrderActionsPanel.tsx`（新） | 「CEO 操作」区：状态化按钮、二次确认面板、表单、等待中防双击、失败提示 / 刷新、成功文案。 |
| `src/renderer/src/components/work-orders/WorkOrderBlockersPanel.tsx`（新） | open 阻塞列表与「解除阻塞」二次确认（只有存在 open blocker 时出现）。 |
| `src/renderer/src/components/work-orders/work-order-action-helpers.ts`（新） | 纯 helper：可用动作与前提、影响预览、表单校验、请求体构造、错误映射、成功映射、阻塞解除 helper。 |
| `src/renderer/src/components/work-orders/WorkOrderDetail.tsx` | 插入两个写操作面板，新增 `onActionApplied` prop，修正「只读」文案。 |
| `src/renderer/src/components/work-orders/WorkOrdersPanel.tsx` | 写操作成功后的回调：用宿主回读详情替换当前详情，再刷新同工单与总览列表；修正文案。 |
| `src/renderer/src/components/work-orders/work-order-action-helpers.test.ts`（新） | 纯 helper 测试 18 项。 |
| `src/utility/__tests__/r4-m6-workorder-actions.test.ts`（新） | utility IPC / 事务 wrapper 测试 9 项。 |
| `src/renderer/src/components/work-orders/work-order-helpers.test.ts` | 既有 detail fixture 补 `openBlockers: []`（类型必需）。 |

**未改**既有 M5 判定逻辑（`evaluateOrder` / `closeOrderWithAcceptance` / `closeWorkOrderBlocker` 等）；写操作只包装、不重写。没有新增依赖。

## 02　共享 IPC 契约与转发

四个频道（沿用 utility RPC 转发约定，main 不多做数据加工）：

| 频道 | 参数（运行时严格校验） | 返回 |
|---|---|---|
| `ade:workOrders:confirm` | `{ projectId, orderId, proposalId, expectedRevision, requestId, actor? }` | `{ order, receipt: WorkOrderConfirmationReceipt, detail: WorkOrderDetailView }` |
| `ade:workOrders:close` | `{ projectId, orderId, expectedRevision, verdict, reason?, checks?, signedBy?, actor? }` | `{ order, receipt: WorkOrderAcceptanceReceipt, detail }` |
| `ade:workOrders:transition` | `{ projectId, orderId, expectedRevision, action, reason?, actor?, resumeOwner? }` | `{ action, order, detail }` |
| `ade:workOrders:resolveBlocker` | `{ projectId, orderId, blockerId, resolutionKind, resolutionRef, note?, actor? }` | `{ blocker: WorkOrderBlocker, detail }` |

- preload：`window.ade.workOrders.confirm(input)` / `close(input)` / `transition(input)` / `resolveBlocker(input)`。
- `action` 只接受 `start_review / pause / resume / cancel / reopen / return_for_rework`；`close` 被明确拒绝，只能走 `closeOrder` 的验收闸门。
- 每个成功结果都带 `detail`：这是写操作同一外层事务里回读的**同工单最新详情**（含新的 revision / baseline / state / acceptance / openBlockers 等）。
- 失败仍由 `handleRequest` 转成 `{ ok: false, error: message }`；`WorkOrderError.message` 自带 `CODE:` 前缀（如 `VERSION_CONFLICT: …`），界面据此分类。

## 03　utility 写服务：校验、归属、版本与事务

`src/utility/db/work-order-actions.ts` 是唯一的写入口，全部在 `withTransaction` 内执行（外层 savepoint），任一步抛错连同回读一起回滚：

### confirmProposal（`confirmWorkOrderAction`）

- 校验 `projectId / orderId / proposalId / requestId` 为非空字符串（trim 后使用）；`expectedRevision` 必须是非负整数。
- 项目必须存在；`order.projectId === projectId`，否则与只读详情同一句 `工单不存在或不属于该项目: <orderId>`（不泄漏他项目工单）；提案必须存在且 `proposal.orderId === orderId && proposal.projectId === projectId`，否则 `提案不存在或不属于该工单: <proposalId>`。
- 调用既有 `confirmOrder(store, { proposalId, expectedRevision, requestId, actor? })`：
  - 同 requestId + 同参数重放由既有 `work_order_requests` 账本返回原回执，不重复写基线 / revision；
  - 同 requestId 改参数 → `REQUEST_CONFLICT`；
  - 旧 `expectedRevision` → `VERSION_CONFLICT`（先于提案状态检查）；已确认 / 被替代的提案 → `WORK_ORDER_PROPOSAL_NOT_PENDING`（界面归类为提案过期 / 已被处理）；
  - 基线改版提案（active 工单，target = current + 1）同样走这里。
- 不预先判断提案状态，避免破坏幂等重放语义；由 `confirmOrder` 在事务内按序判定。

### close（`closeWorkOrderAction`）

- 校验 `verdict` 必须是 `achieved / partial / not_achieved / unverifiable` 之一；`checks` 若提供必须是对象且 `permissionsVerified / costsVerified` 为布尔值（`note` 字符串或 null）；`reason / actor / signedBy` 必须是字符串或 null。
- 校验项目 / 工单归属后调用既有 `closeOrder`（→ `closeOrderWithAcceptance`），**不简化成 unconditional update**：
  - `achieved`：事务内 `forReview=true` 重新评估；缺证据 → `EVIDENCE_MISSING`、口径不符 → `SCOPE_MISMATCH`、未核对 → `WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED`、争议 → `WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN`、不满足 → `WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED`；不会把缺证据条件写成 passed。
  - 其他结论：必须在当前 `closableVerdicts` 内且必须有 reason，否则 `WORK_ORDER_ACCEPTANCE_REASON_REQUIRED` / `WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED`；`checks` 缺省仍为 false（快照如实记录未核对）。
  - 只允许 `in_review` 且 `expectedRevision` 匹配；成功后追加不可改写验收快照并回读详情。

### transition（`transitionWorkOrderAction`）

- 校验 action 在白名单内；`reason`、`resumeOwner`、`actor` 类型校验；项目 / 工单归属校验。
- 调用既有 `transitionWorkOrder`：`expectedRevision` 旧 → `VERSION_CONFLICT`；非法状态 → `WORK_ORDER_INVALID_TRANSITION`；`pause / cancel / reopen / return_for_rework` 缺 reason → `WORK_ORDER_INVALID_INPUT`（消息含 `<action> 必须说明 reason`）；`close` 永远不走此路。
- 新增 `return_for_rework`（R4 §3）：仅 `in_review → active`，必须有 reason，不删除证据、不删除验收历史，原有 transition 行与证据保持。`work_order_transitions.action` 列无 CHECK 约束，所以**不需要迁移**。

### resolveBlocker（`resolveWorkOrderBlockerAction`）

- 校验 `resolutionKind` 为 `evidence / task / coverage` 之一、`resolutionRef` 非空字符串、`note / actor` 类型；阻塞必须存在且属于该工单 / 项目（`阻塞不存在或不属于该工单: <blockerId>`）。
- 调用既有 `closeWorkOrderBlocker`：必须给处理证据引用，重算后仍有受影响缺口 → `WORK_ORDER_BLOCKER_GAP_REMAINS`（保持 open）；无效证据 → `WORK_ORDER_BLOCKER_RESOLUTION_INVALID`；已解除 → `WORK_ORDER_BLOCKER_ALREADY_RESOLVED`；成功后回读详情（`openBlockers` 减少）。

## 04　桌面界面（在既有只读面板上增量接入）

「工单」页签仍是项目看板 → 工单，不新增主导航 / 新页面。`WorkOrderDetail` 在「下一步」之后增加：

### 「CEO 操作」区（`WorkOrderActionsPanel`）

- 始终显示 `当前版本：修订 r{revision} · 基线 v{baselineVersion} · 状态 {state}`。按状态给出按钮：
  - `pending_confirmation` 且有 pendingProposal：确认基线提案 vN；`active` 且有 pendingProposal：确认基线改版提案 vN（同一 `confirm` IPC）。
  - `active`：发起待验收 / 暂停工单 / 取消工单；`paused`：恢复执行 / 取消工单。
  - `in_review`：签收 · 已达成 / 按实际结果结案 / 退回补做 / 取消工单。
  - `closed` / `cancelled`：重新开启；`draft` / `clarifying`：无按钮。
  - 暂不可用的动作仍列出并明示原因（如缺证据不可签收 achieved、没有可选的实际结果结论），不会让用户误以为能提交。
- 点任一动作进入 **二次确认面板**（`role=dialog`，标题带「二次确认」）：
  - 显示对象（工单标题 / orderId / 负责人）、**当前版本行**、影响说明；
  - 显示**受影响条件**：确认取 pendingProposal.content.criteria（必需在前），签收 / 退回取当前评估的逐条件结果（状态 + 实际值）；
  - achieved：列出 `getAchievedCloseBlockers` 的缺口（逐条件 / 未全通过），必须勾选「已核对权限与授权」「已核对成本」才可提交（`checks` 原样送宿主重新判定）；备注可选；
  - 按实际结果：仅列出当前 `closableVerdicts` 去掉 achieved 的结案结论，必须填写理由；
  - 退回补做 / 暂停 / 取消 / 重新开启：必须填写理由；发起待验收 / 恢复执行：备注可选；
  - 底部有本地校验错误列表；提交按钮在 `submitting` 或校验未通过时禁用；用 `useRef` 锁 + `submitting` 再兜底防双击。
- 确认对话框打开时生成 `requestId` 并显示；同一次对话框内重试沿用同一标识，成功后清空。按错误面板的「刷新详情」会给确认动作换新标识（避免旧参数指纹判 `REQUEST_CONFLICT`）。
- **成功**：只用宿主返回的 `detail` 调 `onApplied`（`WorkOrdersPanel` 立即 `setDetail` 并重新读取同工单详情 + 列表），成功文案来自回执（确认基线 vN / 签收结论 + 快照哈希 / 动作 + 新状态 + revision）。
- **失败**：清空一切旧成功文案，显示 `role=alert` 的「标题 + 原始消息 + 下一步 + 错误码」；`requiresRefresh` 时提供「刷新详情」按钮。不会在失败时显示成功，也不修改当前详情为本地推测。
- 错误归类（`classifyWorkOrderActionError`）涵盖：`VERSION_CONFLICT`（版本已变化，操作未提交 → 刷新后重试）、`WORK_ORDER_PROPOSAL_NOT_PENDING` / `WORK_ORDER_BASELINE_VERSION_CONFLICT`（提案已过期或已被处理 → 刷新查看最新提案）、`REQUEST_CONFLICT`、`EVIDENCE_MISSING`、`SCOPE_MISMATCH`、其他证据未通过、`TARGET_NOT_MET`、`WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED`、`WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN`、`WORK_ORDER_ACCEPTANCE_REASON_REQUIRED`、`WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED`、`WORK_ORDER_INVALID_TRANSITION`、`WORK_ORDER_INVALID_INPUT`、not-found、permission、blocker 相关 code 与未知错误（标题「操作失败，未确认成功」）。
- 说明：本仓库工单契约没有独立的 `APPROVAL_STALE` 错误码；「审批过期」以提案不再是 pending / 基线版本冲突两类既有 code 呈现并给出刷新指引。

### 「开放阻塞」区（`WorkOrderBlockersPanel`）

- 只在 `detail.openBlockers.length > 0` 时出现；显示 kind 中文标签、原因、负责人、最晚决策 / 下次复查、受影响条件与任务、facts。
- 「解除阻塞…」→ 二次确认面板：再次显示对象与当前修订 / 基线 / 受影响条件；选择处理方式（处理证据 / 处理任务 / 覆盖修复引用）并填写处理依据引用（必填）、备注（可选）。
- 成功后用返回的详情刷新（该阻塞从 open 列表消失），成功文案显示处理依据；失败（无效引用 / `GAP_REMAINS` / 已解除）用同一错误归类，blocker 保持 open，不显示成功。

### 只读面板不变的部分

- 既有总览、逐条件卡片、覆盖、验收状态、任务链接、证据摘要等保持原样；只把「只读」相关文案改成符合现在的行为（本页现在有写操作）。
- 缺证据仍显示 unknown / 未提供，不显示 passed / 0；评估结果与签收结论仍分开。

## 05　纯 helper 与测试

`work-order-action-helpers.ts` 不访问 window / DOM，可 node 单测：

- `getAchievedCloseBlockers` / `getWorkOrderActualCloseVerdicts` / `listWorkOrderCeoActions`（状态化动作与不可用原因）；
- `validateWorkOrderActionDraft`（确认 / 签收 / 实际结果 / 生命周期）与 `buildWorkOrderConfirmRequest / CloseRequest / TransitionRequest`（带当前 `expectedRevision`）、`createWorkOrderRequestId`；
- `buildWorkOrderActionPreview`（二次确认里的对象 / 版本 / 受影响条件 / 必需填写项 / 阻断原因）；
- `classifyWorkOrderActionError`、`cleanWorkOrderActionErrorText`、`extractWorkOrderErrorCode`（失败映射）；
- `describeWorkOrderConfirmSuccess / CloseSuccess / TransitionSuccess`（成功映射）；
- 阻塞：`validateWorkOrderBlockerResolutionDraft`、`buildWorkOrderResolveBlockerRequest`、`describeWorkOrderBlockerResolutionSuccess`、blocker 错误映射。

新增测试：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/utility/__tests__/r4-m6-workorder-actions.test.ts` | 9 | 确认成功并返回回执 + 详情；同 requestId 重放不回写；同 requestId 改参 `REQUEST_CONFLICT`；已确认提案 `PROPOSAL_NOT_PENDING`；版本冲突 / 跨项目 / 错提案 / 错订单 / 非法参数不写；基线改版 v2 确认；缺证据拒绝 achieved 且不写快照；未核对 checks 被拒；核对后 achieved 成功 + 快照；按实际结果无 reason 被拒、错误 verdict 被拒、unverifiable 成功且没有伪造 passed；签收版本冲突 / 跨项目 / 非法 checks；`start_review → return_for_rework（必须有 reason）→ pause/resume → cancel → reopen`；transition 拒绝 close / 未知 action；open 阻塞详情与解除（无效引用、`GAP_REMAINS` 保持 open，补齐有效证据后解除，再次解除 `ALREADY_RESOLVED`）。 |
| `src/renderer/src/components/work-orders/work-order-action-helpers.test.ts` | 18 | 错误码到可操作提示（版本冲突、缺证据、口径不符、未核对、缺理由、争议、结论不允许、提案过期、请求冲突、权限、未知）；审批过期 / 提案过期分类；动作列表与不可用原因；确认 / 签收 / 实际结果 / 退回校验与请求体；二次确认预览（当前版本、对象、受影响条件、blockers）；成功文案；阻塞错误 / 解除表单 / 成功文案。 |

**已运行命令与结果**（worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m6-workorder-actions`，`pnpm_config_verify_deps_before_run=false`，node_modules 为 junction）：

- `pnpm run typecheck`（node + web）：**通过**，0 错误。
- `pnpm exec vitest run src/utility/__tests__/r4-m6-workorder-actions.test.ts src/renderer/src/components/work-orders/work-order-action-helpers.test.ts` → **2 文件 / 27 项通过**（9 + 18）。
- 既有相关回归：`work-order-helpers.test.ts`、`r4-m6-workorder-ui.test.ts`、`r4-m5-workorder-core.test.ts`、`r4-m5-workorder-acceptance.test.ts`、`r4-m5-workorder-blockers.test.ts`、`r4-m5-workorder-coverage.test.ts`、`work-order-contracts.test.ts` → **7 文件 / 60 项通过**。
- `pnpm run build`：**通过**（main / preload / renderer 均构建）。沿用 M6-A 记录的系统 TEMP `Access is denied` 规避：把 `TEMP` / `TMP` 指到工作区 `.tmp-build-m6b`，随后清除了该目录。

- 全量回归：`pnpm exec vitest run --reporter=dot` → **123 个测试文件通过（123/123），1169 项通过，1 项跳过（共 1170 项），0 失败**（380.08s）。全量运行后只改了一行界面提示文案，随后 `pnpm run typecheck` 与 `pnpm run build` 再次通过。

## 06　迁移号与回退

- **新增迁移：无。** `SCHEMA_VERSION` 仍为 **34**；`schema_migrations` / `openDatabase` 升级清单未改；没有新表 / 列 / 索引。
- `return_for_rework` 只是既有 `work_order_transitions.action` 文本列的新取值（该列无 CHECK）；确认幂等仍复用既有 `work_order_requests` 账本。
- 回退：回退本提交即可撤掉四个频道、界面写操作与 `return_for_rework` 分支。已有 `return_for_rework` transition 行、既有验收快照与证据原样保留（不要 DROP）；旧代码不会主动生成这些 action，旧只读页仍可按库内状态读取。
- 本包不新增后台任务、定时器或迁移批处理。

## 07　已知不足 / 未验证边界

- **没有 Electron 桌面实机截图 / 人工点击**：验证限于 typecheck、utility IPC 集成测试、纯 helper 测试、相关回归与 electron-vite build。
- **没有 RBAC / 真实身份**：界面以 `actor: 'user'` 调用；宿主只做参数类型、项目归属、工单 / 提案 / 阻塞归属与修订校验。没有按角色的 CEO 权限模型。
- `checks.permissionsVerified / costsVerified` 是界面勾选后提交的布尔 attestation（与 M5-C 相同，没有从授权表 / 费用表推导，也无防伪）。
- **requestId 不跨应用重启持久化**：确认对话框打开时生成的标识只在当前对话框内沿用；应用重启后重新打开会生成新的标识。若写入已提交，重新读取详情即可看到确认后的状态与基线。没有实现「重启按 requestId 自动恢复提交结果」的 UI。
- 版本冲突 / 提案过期后只提供「刷新详情」并让用户重新确认；不做自动合并或自动重试。
- 没有「审批过期」独立错误码：对应既有 `WORK_ORDER_PROPOSAL_NOT_PENDING` / `WORK_ORDER_BASELINE_VERSION_CONFLICT` 的提示。
- **未做 PM-19 统一收件箱 / 决策页**；未做 PM-20 时间线、PM-21 趋势复盘；没有新页面 / 主导航；没有从需求创建工单的入口。
- 未改基线编辑、未做证据提交 UI、未做 blocker 新建 / 更新 UI、未做验收争议 UI；阻塞解除需要手工填写证据 / 任务 / 覆盖引用（没有选择器）。
- 没有实时推送 / 轮询：成功后靠同工单详情重读与列表刷新；没有跨窗口同步保证。
- 没有变更基线的差异对比、旧审批失效预览（AT-47 的完整场景不在本包）。
- 没有为本次新增动作单独做 keyboard-only / 屏幕阅读器自动化测试；面板使用原生 button / input / label 与 `role=alert` / `status` / `dialog`。
- 全量回归结果见 §05；未跑真实模型、真实经营数据或 72 小时演练。
