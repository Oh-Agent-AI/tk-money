# TK-Money V1.4 R4｜M6-C CEO 统一收件箱实施记录（PM-19 首个可用切片）

**实施基线：** `b3aa846`（分支 `r4/m6-ceo-inbox`，schema v35）　｜　**范围：** R4 §7 桌面端交互规格、§24 CEO 统一收件箱 / §5 阻塞的最小只读聚合切片　｜　**日期：** 2026-12-17

本包交付 **CEO 统一收件箱的只读聚合模型 + 最小桌面入口**：把既有工单事实里的决策、阻塞、澄清、验收和风险汇成按「最晚介入 / 到期时间」排序的去重列表；点击条目进入已有工单详情（沿用 M6-B 的 CEO 操作），类型筛选在查看详情 / 返回时保留。**没有新增数据库迁移**（`SCHEMA_VERSION` 仍为 35）；唯一写入是把「已读时间」记进既有 `app_settings`，它不会改变未解决状态或任何工单事实。没有做时间线 / 趋势 / 跨周期，也没有新增 work-order 写动作。

## 01　交付范围与改动文件

| 文件 | 改动 |
|---|---|
| `src/shared/work-order-inbox-contracts.ts`（新） | 共享契约：`CEO_INBOX_KINDS`、`CeoInboxItem`（kind / orderId / title / reason / owner / dueAt / sourceVersion / status / actionTarget / sources / overdue / read / readAt / nextCheckAt / waitingSince）、`CeoInboxSource`、`CeoInboxView`、`CeoInboxOptions`、`CeoInboxMarkReadRequest`。可 JSON 序列化，node / web 共用。 |
| `src/utility/work-order-inbox.ts`（新） | 纯聚合：`ceoInboxItemId`、`aggregateCeoInbox`、`sortCeoInboxItems`、`filterCeoInboxItems`、`summarizeCeoInbox`、`buildCeoInboxView`。不读库、不写库、不访问 DOM。 |
| `src/utility/db/work-order-inbox.ts`（新） | store 聚合 `getCeoInbox(store, projectId, options?)`；`markCeoInboxRead(store, raw)` 只写 `app_settings`；`ceoInboxReadSettingsKey(projectId)`。复用既有读取函数，不调用 work-order 写函数。 |
| `src/shared/ipc.ts` | 新频道 `WORK_ORDERS_INBOX`（`ade:workOrders:inbox`）、`WORK_ORDERS_INBOX_MARK_READ`（`ade:workOrders:inboxMarkRead`）；`AdeRendererApi.workOrders.inbox / markInboxRead` 类型。 |
| `src/preload/index.ts`、`src/main/index.ts`、`src/utility/index.ts` | 两个频道沿既有 UtilityBridge 转发；preload 暴露 `window.ade.workOrders.inbox(projectId)` / `markInboxRead(input)`；utility `switch` 参数守卫后调 store 服务。 |
| `src/renderer/src/components/work-orders/CeoInboxPanel.tsx`（新） | 项目看板「收件箱」页签：类型筛选、原因 / 负责人 / 最晚时间 / 等待时长 / 来源数 / 已读徽标、加载 / 错误 / 空态、点击条目读取已有工单详情并复用 M6-B 操作、返回保留筛选、标为已读。 |
| `src/renderer/src/components/work-orders/work-order-inbox-helpers.ts`（新） | 纯展示 helper：中英标签、`filterCeoInboxByKind`、`countCeoInboxByKind`、`formatCeoInboxDue`、`describeCeoInboxWaiting`、`isCeoInboxDueOverdue`。 |
| `src/renderer/src/lib/workspace-views.ts`、`src/renderer/src/store/useUiShellStore.ts`、`src/renderer/src/components/board/ProjectBoardView.tsx` | 项目看板页签在「工单」与「项目设置」之间新增「收件箱」（`ProjectBoardTab` 增加 `inbox`）；渲染 `CeoInboxPanel`。 |
| `src/renderer/src/components/work-orders/WorkOrderDetail.tsx` | 只改「版本与边界」的说明文案：统一收件箱见项目看板「收件箱」页签。详情结构与写操作未改。 |
| `src/renderer/src/lib/__tests__/workspace-views.test.ts` | 页签断言同步加入 `inbox` / 「收件箱」。 |
| `src/utility/__tests__/r4-m6-ceo-inbox-aggregate.test.ts`（新，5 项） | 纯聚合：合并 / 保留来源事件 / 排序 / 过滤 / 已读不影响 unresolved / 计数 / 焦点不一致。 |
| `src/utility/__tests__/r4-m6-ceo-inbox.test.ts`（新，6 项） | store 聚合 + IPC：各类来源、排序、跨项目隔离、只读状态、已读持久化与版本变化、needs_manual 复审、完成通知不进收件箱。 |
| `src/renderer/src/components/work-orders/work-order-inbox-helpers.test.ts`（新，4 项） | helper：标签 / 筛选 / 计数 / 到期格式化 / 等待时长 / 已读徽标。 |

**未改**既有 M5 判定逻辑、M6-A 详情读取、M6-B 写操作与验收闸门；没有新增依赖；没有改规范文档。

## 02　聚合模型契约（`getCeoInbox`）

```ts
getCeoInbox(store: AdeStore, projectId: unknown, options?: CeoInboxOptions): CeoInboxView
// CeoInboxOptions = { now?: string; kind?: CeoInboxKind | CeoInboxKind[]; unreadOnly?: boolean }
```

- `projectId` 必须先过 `requireWorkOrderViewId`（非字符串 / 空串 / 纯空白 → `projectId 必须是非空字符串`），项目不存在 → `项目不存在: <id>`。
- 返回 `CeoInboxView { projectId, generatedAt, items, counts }`。`generatedAt` 是本次判定时间（`options.now`，缺省 `nowIso()`），也是 `overdue` 的基准。
- `options.now` 不可解析 / `options.kind` 非法均抛错（`now 必须是可解析的时间` / `kind 必须是 … 之一`）。`kind`、`unreadOnly` 只是过滤视图；不带过滤时所有仍未解决的条目都在，包括已读。
- `counts = { total, unread, overdue, byKind }` 对**返回的 items** 做计数（带过滤时是过滤后的集合）。

每条 `CeoInboxItem`：

| 字段 | 说明 |
|---|---|
| `id` | 稳定去重键：`ceo-inbox|<orderId>|<kind>|<reasonCode>|<sourceVersion>`。 |
| `kind` | `decision`（决策）/ `blocker`（阻塞）/ `clarification`（澄清）/ `acceptance`（验收）/ `risk`（风险）。 |
| `orderId`、`projectId`、`title`、`owner` | 工单归属 / 标题 / 负责人（blocker 用自己的 owner，缺省退回工单 owner）。 |
| `reason`、`reasonCode` | 可读原因（合并的来源以「；」连接）与稳定原因码。 |
| `dueAt`、`dueBasis` | 最晚介入 / 到期时间及来源：`blocker_decide_by`、`blocker_next_check`、`proposal_deadline`、`order_deadline`、`event_time`、`none`。缺失或不可解析一律 null + `none`，不推断时间。 |
| `sourceVersion` | 生成条目的来源对象版本快照（见 §03 表）。 |
| `status` | 恒为 `'unresolved'`（条目只来自仍未解决的事实）。已读不改变它。 |
| `actionTarget` | `{ view: 'work_order_detail', orderId, focusKind, focusId, directAction }`：已有 M6-A 详情页的定位参数；`directAction` 只是提示可复用的 M6-B 动作（`confirm_proposal` / `resolve_blocker` / `close_acceptance` / null），能否提交仍由详情面板用当前 revision / 基线 / 证据重新校验。 |
| `sources` | 合并来源列表（`kind / id / label / sourceVersion / sourceEventIds / occurredAt / detail`）；同来源去重，`sourceEventIds` 取并集。 |
| `overdue` | `dueAt` 可解析且 `<= now`。 |
| `read`、`readAt` | 来自 app_settings 的已读覆盖，与 unresolved 分开。 |
| `nextCheckAt` | blocker 的下次复查时间（其它为 null），不当作 dueAt 使用。 |
| `waitingSince` | 最早来源的 `occurredAt`（用于展示等待时长）；没有则 null。 |

## 03　来源映射、去重与排序

候选来源全部来自既有读取：`listWorkOrders` → `getOrderSummary`（含 pendingProposal / progress / acceptance）、`listWorkOrderProposals`、`listWorkOrderBlockers(open)`、`getWorkOrderCoverage`（证据桥同 M6-A：只喂当前 baseline 的 `evaluateOrder` 结果）、`listWorkOrderDisputes(open)`、`listManagerEventsNeedingManual`。**不生成任何新数据**；coverage gap 不会把 `task.status === 'done'` 当证据，缺证据仍不出 verified。

| 来源 | kind | reasonCode | dueAt（dueBasis） | sourceVersion | actionTarget |
|---|---|---|---|---|---|
| pending proposal（`pending_confirmation`，可多个） | decision | `pending_proposal` | 提案 `content.deadline`，否则当前基线 deadline；否则 null | `proposal:<id>:<contentHash>` | focus proposal / `confirm_proposal` |
| 工单状态 `clarifying` | clarification | `awaiting_clarification` | 当前 pending proposal deadline，否则基线 deadline，否则 null | `order:<id>:r<rev>:b<baseline>` | 无 |
| 每个 open blocker（工单 / 项目匹配） | blocker | `blocker:<blockerId>` | `decideBy`（`blocker_decide_by`），缺失时 `nextCheck`（`blocker_next_check`） | `blocker:<id>:<updatedAt>` | focus blocker / `resolve_blocker` |
| 工单状态 `in_review` | acceptance | `acceptance_in_review` | 基线 deadline | `acceptance:r<rev>:b<baseline>` | focus acceptance / `close_acceptance` |
| 同上且 deadline < now：再追加 `acceptance_overdue` 来源，只合并进同一个验收条目 | acceptance | `acceptance_in_review` | 同上 | 同上 | 同上 |
| `acceptance.needsReview` 的每个 open review | acceptance | `acceptance_needs_review` | 基线 deadline | `acceptance-review:<acceptanceId>:<sorted reviewIds>` | focus acceptance（review id） |
| 每个 open 验收争议 | acceptance | `acceptance_dispute` | 基线 deadline | `acceptance-dispute:<sorted disputeIds>` | focus acceptance |
| 当前 baseline 的必需覆盖缺口（每条 criterion 一个来源；closed / cancelled 不出） | risk | `coverage_gap` | 基线 deadline | `coverage:r<rev>:b<baseline>` | focus criterion |
| 已过 deadline 且 state 不是 `in_review`/closed/cancelled、outcome 不是 achieved | risk | `deadline_overdue` | deadline | `deadline:<dueAt>` | 无 |
| Manager 事件 `status = needs_manual` 且可归属到本项目工单；`work_order_recheck` → `recheck_failed`，其它类型 → `manager_event_failed:<type>` | risk | 见左 | `event.occurredAt`（`event_time`） | `recheck:<eventId>@<attempt>:<lease>,…` / `manager-event:<type>:…` | focus recheck（event id） |

**合并**：同一 `id`（`kind + orderId + reasonCode + sourceVersion` 全同）的候选合并成一条；`sources` 去重累加、`sourceEventIds` 取并集；`dueAt` 取所有候选里最早的可解析值；`reason` 去重后「；」连接；`nextCheckAt` 取最早；`waitingSince` 取最早来源 `occurredAt`；焦点不一致（多个 criterion / 多个事件）时 `focusKind / focusId` 置 null，`directAction` 取首个非空提示。例如：多个覆盖缺口来源合并为一条 `coverage_gap` risk（保留每条件来源），`in_review` + 逾期合并为一条 acceptance。

**排序**（`sortCeoInboxItems`）：`overdue` 在前（`dueAt <= now` 的最早已逾期在前）→ 未到期按 dueAt 最早在前 → 缺失时限最后（`dueAt = null`）→ 同序按 kind 次序（decision、blocker、clarification、acceptance、risk）→ title → id。排序不修改输入数组。

**不进入收件箱**：已处理的完成通知（`processed` 的 `task_review_ready` 等）、尚未耗尽重试的 `pending` 事件、`task.status === done` 的任务、已解决 blocker / 已确认提案、已解决的复核或争议、closed / cancelled 工单的覆盖缺口。只有属于当前项目工单的候选才会进入（manager 事件按 payload.orderId / ref / task link 映射后再用本项目订单集合白名单过滤）。

**跨项目隔离**：`listWorkOrders(store, projectId)` 只读本项目；每条 summary / blocker / dispute / review / coverage / manager 事件都再次校验 projectId 或归属；跨项目工单不会出现，标题等也不泄漏。`markCeoInboxRead` 只能标记当前项目收件箱里存在的 id，其它项目的 id 一律 `收件箱条目不存在: <id>`（与不存在同句，且不写）。

## 04　已读与未解决分开

- **唯一的写**：`markCeoInboxRead(store, raw)` → 校验 `{ projectId, itemIds }`（对象、projectId 非空、itemIds 非空字符串数组、≤200 条、去重），逐条确认是该项目**当前**收件箱 id；无任何 work-order 写函数调用。
- **存储**：既有 `app_settings` 表，key = `ceo_inbox_read:<projectId>`，value = `{ entries: { <itemId>: <readAt ISO> }, updatedAt }`。不新增表 / 列 / 索引 / 迁移；写入时只保留当前 id 的已读条目并最多 500 条（按 readAt 最新保留）。非法 / 损坏的旧 JSON 按无已读处理。
- **语义**：已读只影响 `read` / `readAt`。已读后条目仍 `status: 'unresolved'`、仍在默认 `items` 中（计数 total 不变，unread 减一）；`unreadOnly: true` 只是视图过滤。条目「解决」只来自来源事实消失（blocker 解除、提案确认、验收签收…）或版本变化后旧条目不再产生。
- **版本**：`item.id` 包含 `sourceVersion`（例如工单 revision / blocker.updatedAt / proposal contentHash / 事件 attempt）。工单修订或来源版本变化后生成新 id → 新条目默认未读，旧 id 不可再标记（`收件箱条目不存在`）。
- 已知边界：读状态是一个 JSON 值，不做跨窗口冲突合并；app 重启后已读仍在；切换项目会清空 UI 筛选但不清 read 状态。

## 05　桌面 UI（项目看板 → 收件箱）

入口：**项目看板页签**（「任务看板 / 目标与考核 / 工单 / **收件箱** / 项目设置」），不新增左栏入口。

- 左侧：标题「收件箱」、项目名、刷新按钮；按 kind 的筛选 chips（全部 + 决策 / 阻塞 / 澄清 / 验收 / 风险 + 数量）；一行汇总「共 N 项 · 未读 N · 已逾期 N · 读取于 …」。
- 每条卡片：kind 徽标、`已逾期` 徽标（`dueAt <= now`）、`未读 / 已读`、`未解决`、工单标题、原因、负责人、`formatCeoInboxDue`（最晚决策 / 下次复查 / 提案截止 / 工单截止 / 事件时间 / 未设时限；过期前加「已逾期」）、来源数、修订 sourceVersion、等待时长；未读时显示「标为已读」按钮。
- 点击条目 → 用已有的 `window.ade.workOrders.detail(projectId, orderId)` 读取同一个工单详情并渲染 `WorkOrderDetail`（含既有 M6-B CEO 操作：确认提案 / 签收 / 退回 / 生命周期 / 解除阻塞）。详情刷新 / 动作成功：用宿主回读的 detail 替换当前快照，同时重读收件箱（条目可能消失或版本变化）。
- 「返回收件箱（保留筛选）」只清空选中 orderId，**不清 `kindFilter`**（组件状态），满足返回原筛选。切换项目立即清空 view、筛选、选中、详情并以后续 projectId 校验丢弃过期响应。
- 「标为已读」调用 `window.ade.workOrders.markInboxRead({ projectId, itemIds: [id] })`，成功后用返回的 view 替换（仍 unresolved、仍在列表）。失败显示 `role=alert` 的「标记已读失败」+ 原始消息 + 刷新收件箱；不本地推测成功。
- 状态：首次加载 spinner；列表 / 详情失败显示 `role=alert` 错误面板（复用 `classifyWorkOrderLoadError` 分类，无权限类有申请提示）；详情失败且已有同一工单快照时保留旧快照并提示读取时间；空收件箱给出空态说明（只列仍未解决事项，完成通知不会出现）；筛选为空展示「该类型下没有待办」+「查看全部」；未选项目提示「请先选择项目」。
- 每 30 秒更新 `nowMs` 用于到期 / 等待时长显示（不自动重拉数据）；所有可交互元素为原生 button，含 `data-testid` 与 `aria-pressed` / `role`。
- 未改 `WorkOrdersPanel` 的布局与既有写操作；新增收件箱面板只读 host 汇总，唯一新增 UI 写入是已读标记（app_settings）。

## 06　测试与验证

运行环境：worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m6-ceo-inbox`；`node_modules` 为 junction，需 `$env:pnpm_config_verify_deps_before_run='false'`；按 M6-A/B 记录把 `TEMP` / `TMP` 指到工作区内临时目录 `.tmp-m6c`（已清理，不提交该目录）。

- `pnpm run typecheck`（node + web）：**通过，0 错误**。
- 新增定向：`pnpm exec vitest run src/utility/__tests__/r4-m6-ceo-inbox-aggregate.test.ts src/utility/__tests__/r4-m6-ceo-inbox.test.ts src/renderer/src/components/work-orders/work-order-inbox-helpers.test.ts src/renderer/src/lib/__tests__/workspace-views.test.ts` → **4 文件 / 20 项通过**（新增 3 文件 15 项 + 既有 workspace-views 5 项）。
- 相关回归：`r4-m6-workorder-ui`、`r4-m6-workorder-actions`、`r4-m5-workorder-core / coverage / acceptance / blockers`、`work-order-contracts`、`work-order-helpers`、`work-order-action-helpers`、`useUiShellStore` → **10 文件 / 92 项通过**。
- `pnpm run build`（`$env:TEMP = $env:TMP = <worktree>/.tmp-m6c`）：**通过**；electron-vite 输出 `out/main/index.js`、`out/main/utility.js`、`out/preload/index.js`、`out/renderer/index.html` + assets（main 169 modules / preload 2 modules / renderer 1707 modules），exit 0。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **128 个测试文件通过（128/128），1195 项通过，1 项跳过（共 1196 项），0 失败**（436.53s）。
- 备注：全量回归 / build 后仅清理了 `.tmp-m6c` 临时目录与未跟踪构建产物，没有改源码；前述 typecheck 在最后的测试补充后再次运行通过。

新增集成测试覆盖：空项目 / 非法 projectId / 未知项目；跨项目只返回本项目且不泄漏标题；跨项目 markRead 被拒；decision / clarification / coverage gap / deadline overdue 的实际事实与 due 排序；blocker decideBy 优先、nextCheck 兜底、sourceEventIds 合并；in_review 待验收 + 逾期合并；验收争议；签收后条目消失；撤销证据后 needsReview；needs_manual 的 work_order_recheck 复审失败合并；processed 的 task_review_ready 与 pending 复查事件不进收件箱；已读写 app_settings、unresolved 不变、unreadOnly / kind 过滤、版本变化后新 id 未读；IPC 两个 handler 的参数拒绝与成功返回。

## 07　迁移号与回退

- **新增迁移：无。** `SCHEMA_VERSION` 保持 **35**；`schema_migrations` / `openDatabase` 升级清单未改；没有新表 / 列 / 索引 / 触发器。
- 唯一的持久化是既有 `app_settings` 的 `ceo_inbox_read:<projectId>` JSON；即使不迁移 / 回退后残留也只是无引用的设置键，不影响任何判定。
- 回退：回退本提交即可撤掉收件箱契约、聚合、两频道与「收件箱」页签；既有工单 / blocker / 证据 / 快照 / manager 事件完全不受影响。若需清理，可删除 `app_settings` 中 `ceo_inbox_read:%` 行。
- 本包不新增后台任务、定时器、队列或迁移批处理。

## 08　未验证边界 / 已知不足

- **没有 Electron 桌面实机截图 / 人工点击验证**：验证限于 typecheck、utility IPC 集成测试、纯聚合 / helper 测试、相关回归与 electron-vite build。
- **没有做新的人工决定动作**：收件箱点击进入已有 M6-A 详情并使用 M6-B 既有 CEO 操作；没有新增确认 / 解阻 / 签收 / 退回 IPC，没有自动提交流程。`actionTarget.directAction` 仅是提示，不代替详情面板的版本 / 权限 / 证据校验。
- 没有 RBAC / 真实身份：保护仍是参数校验 + projectId 归属；UI 的「无权限」错误分类来自 host 拒绝消息，当前没有可触发的真实权限策略。
- dueAt 不是完整的 §5「最晚决策时间」公式（没有任务时长估时）：blocker 用 decideBy 否则 nextCheck；提案用提案 deadline 否则当前基线 deadline；验收 / 覆盖用基线 deadline；manager 事件用 occurredAt；都没有为 null 并排在最后。`waitingSince` 只取最早来源 occurredAt。
- 只有 `needs_manual` 的 manager 事件且能映射到工单的进入收件箱；`ceo_request` / `metric_updated` 等无工单关联的 needs_manual 事件仍由既有「项目设置 → 待人工恢复事件」入口处理，不在此列表。`listManagerEventsNeedingManual` 的 pending / 普通失败不进入。
- 只读快照：没有实时推送 / 轮询数据重拉（30s 只更新本地 nowMs）。动作成功后重读；跨窗口的 read 标记为最后写入、不是实时同步。
- 类型筛选保存在 `CeoInboxPanel` 组件状态，切换页签 / 组件卸载后回到「全部」（返回详情仍保留）；没有把筛选放进 UI store 持久化。
- 没有做 PM-20 时间线、PM-21 趋势 / 复盘、跨周期试点、自动化定时器或「动态流」页面；没有做收件箱分配人 / 稍后提醒 / 批量已读 / 未读重置。
- 没有为本次新增面板单独做 keyboard-only / 屏幕阅读器自动化；使用原生 button 与 `aria-pressed` / `role=alert` / `aria-label`。
- 读状态为单 JSON、最多 500 条、按当前 id 裁剪；并发写入不做乐观锁合并（utility 进程内单线程顺序调用，多窗口极端竞争未测）。
