# TK-Money V1.4 R4｜M6-D 工单验收证据与结果桌面写操作 / 界面实施记录

**实施基线：** `048380b`（分支 `r4/m6-evidence-ui`，schema v36）　｜　**范围：** R4 §6 验收快照、§7 验收页、§24 CEO 收件箱与专业工作台　｜　**日期：** 2026-12-17

本包在 M6-A 只读详情和 M6-B「CEO 操作」之上，补上**验收证据录入**与**逐条件结果**的最小桌面闭环：新增验收读取与证据提交 IPC / preload，工单详情新增「验收：逐条件结果与证据」面板；逐必需条件显示宿主 evaluation 的 pending / unknown / passed / failed，以及实际值、来源、证据时间、版本与哈希；可按条件录入 number / boolean / artifact / manual 四类证据，成功后用宿主返回的同一事务详情刷新逐条件结果与结论。缺证据仍是 unknown / pending，**不会**因为任务 done 或写入失败而变成 passed。**没有新增 schema 迁移**（`SCHEMA_VERSION` 仍为 36）；未做桌面实机点击 / 截图，边界见 §08。

## 01　交付范围与改动文件

| 文件 | 改动 |
|---|---|
| `src/shared/work-order-evidence-contracts.ts`（新） | `WorkOrderSubmitEvidenceRequest / Result`、`WorkOrderAcceptanceView`、`WorkOrderAcceptanceCriterionView`；只含可 JSON 序列化普通对象。 |
| `src/utility/db/work-order-evidence.ts`（新） | `submitWorkOrderEvidenceAction`：入参 / 归属 / 当前基线 /修订校验后调用既有 `submitWorkOrderEvidence`，同一事务回读详情；`getWorkOrderAcceptanceView`：逐条件 evaluation + 证据历史读取。 |
| `src/shared/ipc.ts` | 新频道 `WORK_ORDERS_ACCEPTANCE`、`WORK_ORDERS_SUBMIT_EVIDENCE`；`AdeRendererApi.workOrders` 增加 `acceptance / submitEvidence` 类型。 |
| `src/preload/index.ts` | `window.ade.workOrders.acceptance(projectId, orderId)`、`submitEvidence(input)` 两个 `ipcRenderer.invoke` 包装。 |
| `src/main/index.ts` | 两个新频道加入既有 `forwardedChannels`（UtilityBridge 代理，无额外数据加工）。 |
| `src/utility/index.ts` | 两个新频道 `switch` case：验收读取参数守卫后调 `getWorkOrderAcceptanceView`，提交转交 `submitWorkOrderEvidenceAction`（错误仍由 `handleRequest` 返回 `{ ok:false, error }`）。 |
| `src/renderer/src/components/work-orders/WorkOrderAcceptancePanel.tsx`（新） | 工单详情「验收」面板：逐条件结果 / 缺失原因 / 证据表单 / 提交中禁用 / 错误与成功反馈。 |
| `src/renderer/src/components/work-orders/work-order-evidence-helpers.ts`（新） | 验收 view model、缺什么说明、草稿 / 校验 / 请求体、错误归类、成功文案；纯函数，不访问 DOM。 |
| `src/renderer/src/components/work-orders/WorkOrderDetail.tsx` | 在「结果评估」之后插入 `WorkOrderAcceptancePanel`；更新「版本与边界」里“证据写入不在本页”的旧文案。 |
| `src/renderer/src/components/work-orders/WorkOrderActionsPanel.tsx` | 无动作时的提示改为指向「验收」面板的取证入口（仅文案）。 |
| `src/renderer/src/components/work-orders/work-order-evidence-helpers.test.ts`（新） | 9 项 helper / view model 测试。 |
| `src/utility/__tests__/r4-m6-workorder-evidence-ui.test.ts`（新） | 6 项 utility IPC handler 级测试。 |

**未改**既有 M5 的 `submitWorkOrderEvidence / evaluateOrder / closeOrderWithAcceptance / revokeWorkOrderEvidence` 判定逻辑，未改既有 M6-B 写操作、M6-C 收件箱、工单总览与无关页面；没有新增依赖或迁移。

## 02　共享契约与 IPC / preload

| 频道 | 参数（运行时校验） | 返回 |
|---|---|---|
| `ade:workOrders:acceptance` | `{ projectId, orderId }` | `WorkOrderAcceptanceView`（只读） |
| `ade:workOrders:submitEvidence` | `WorkOrderSubmitEvidenceRequest` | `WorkOrderSubmitEvidenceResult` |

- preload：`window.ade.workOrders.acceptance(projectId, orderId)`、`window.ade.workOrders.submitEvidence(input)`。
- `WorkOrderAcceptanceView`：`projectId / orderId / readAt / revision / baselineVersion / state / evaluation / criteria[] / evidence / evidenceSummary / acceptance / openDisputes`。`criteria[]` 来自当前基线 `evaluation.results`，每项带条件定义 `criterion`、`result`、该条件的证据历史（新版本在前）与 `activeEvidence`；按必需在前稳定排序。
- `evaluation` 直接来自既有 `getOrderSummary().progress`（`evaluateOrder`），`evidence` 为当前 baseline 的 `listWorkOrderEvidence` 结果。**没有任何按 task.status 推导 passed 的分支**。
- `WorkOrderSubmitEvidenceRequest` 带当前读取快照 `baselineVersion` 与 `expectedRevision`，以及 `criterionId / sourceEventKey / observedAt / submittedBy / actualValue | artifactId / scope / source / unit / window / evidenceHash / note / query | version`。
- `WorkOrderSubmitEvidenceResult`：`{ evidence, inserted, supersededEvidenceId, detail }`。`detail` 是写入与回读同一事务里取得的**同工单最新详情**，含重新评估的 `summary.progress.results`、`acceptance`、证据列表与 open 阻塞等。

## 03　utility 写服务：校验、归属、基线 / 修订与事务

`submitWorkOrderEvidenceAction(store, raw)` 先做运行时结构校验（不信任 renderer 的 TS 类型）：

- 请求必须是对象；`projectId / orderId / criterionId / sourceEventKey / submittedBy` 必须是非空字符串（trim 后使用）；`baselineVersion / expectedRevision` 必须是非负整数；`version` 若给出必须是正整数；`observedAt` 必须可被 `Date.parse` 解析。
- 可选 `scope / source / evidenceHash / artifactId` 给出时必须非空字符串；`note` 允许 null；`unit` 允许字符串或 null；`query` 必须是普通对象（不是数组）；`window` 必须是 null 或 `{ start, end, timezone }`，起止可解析且 `start < end`、`timezone` 非空。
- `actualValue` 允许有限数字 / 布尔 / 字符串 / null（null 与缺省仍由既有 API 按条件类型判定，数值 / 布尔 / 人工的缺数会被 `WORK_ORDER_EVIDENCE_INVALID` 拒绝）。

事务内顺序：

1. 项目必须存在（`WORK_ORDER_NOT_FOUND: 项目不存在`）；`order.projectId === projectId`，否则与只读详情同句 `工单不存在或不属于该项目`（不确认跨项目工单是否存在）。
2. **先比基线**：`order.baselineVersion !== baselineVersion` → `WORK_ORDER_BASELINE_VERSION_CONFLICT`（details 带 expected / current baseline 与 revision）。确认新基线会同时 bump revision，所以先报基线已变更准确。
3. **再比修订**：`order.revision !== expectedRevision` → `VERSION_CONFLICT`（details 带 expected / currentRevision）。
4. 调用既有 `submitWorkOrderEvidence`：`(order, criterion, sourceEventKey)` 同内容重放返回原证据 `inserted:false`；同 key 改内容 → `WORK_ORDER_EVIDENCE_CONFLICT`；未给 `version` 时宿主取当前最大版本 +1，并把旧 active 标为 `superseded`；criterion 不在当前基线 → `WORK_ORDER_CRITERION_NOT_FOUND`；无基线 → `WORK_ORDER_NO_BASELINE`；artifact 不在本项目 → `CROSS_PROJECT_REFERENCE`；number / boolean / manual 的实参类型或产物缺失 → `WORK_ORDER_EVIDENCE_INVALID`。证据写入后的 scope / 哈希 / verifier / 产物核验仍由 `evaluateOrder` 判定。
5. 通过 `getWorkOrderDetailView` 在同一外层事务里回读最新详情并返回；任一步抛错则整个 savepoint 回滚，不会出现“证据写了但回执失败”或“失败却留下证据”。

`getWorkOrderAcceptanceView` 复用 `getWorkOrderDetailView` 的项目 / 工单归属校验，把当前基线 `evaluation.results` 与 `detail.evidence` 按 criterionId 分组（再按 version 降序），并取 `activeEvidence`；无已确认基线时 `evaluation:null`、`criteria:[]`、`evidence:[]`，不编造结果。已签收快照的 `acceptance`（含 needsReview / openReviews）原样带出。

## 04　桌面「验收」面板

位置：项目看板 → 工单 → 选中工单详情 → 「结果评估」之后，「必需条件与可选条件」之前。标题为「验收：逐条件结果与证据」。

- **逐条件结果**：每条件一枚必需 / 可选徽标与状态徽标（已通过 / 未通过 / 未知 / 缺证据 / 未到核验时点），类型徽标（数字 / 布尔 / 产物 / 人工签收）。逐项显示目标、实际值（null 显示「未提供」，与 0 严格区分）、来源、证据时间、证据版本（vN / —）、证据哈希（缩写，空为 —）、口径 / 核验人 / 方式 / 核验窗口、判定码、下一步。
- **缺什么**：`describeWorkOrderCriterionGaps` 对 unknown / pending / failed 生成缺口说明：EVIDENCE_MISSING 写明“缺少有效证据”并列出目标、口径 scope、来源 source、数字单位、窗口、artifact 交付物或 manual verifier；SCOPE_MISMATCH 写明“证据口径不符”并给出原因；EVIDENCE_REVOKED / MANUAL_VERIFIER_MISMATCH / ARTIFACT_NOT_VERIFIED / EVIDENCE_INVALID / TARGET_NOT_MET 各有具体说明。pending 在代码判定前单独处理（evaluateOrder 的 pending 也带 EVIDENCE_MISSING code），写「未到核验时点」而不是缺证据。
- **不会把 done 当 passed**：面板只消费 `summary.progress.results`；测试 fixture 中 task.status='done' 但无证据的必需条件仍为 unknown，并进入 blocker。
- **待复核提示**：`summary.acceptance.needsReview` 时面板顶部显示「已签收快照待复核…旧快照与哈希保留，当前结论不沿用」。既有「验收状态」区的 openReviews / 哈希仍显示。
- **「录入证据」**：每个可提交的条件一个按钮（没有有效证据显示“录入证据”，已有则显示“更新证据（新版本 vN）”）。打开后生成草稿并展示对象、当前修订 / 基线、目标、将写入的证据版本、当前 active 证据会被替代的说明。
  - 按条件类型渲染实际值：number 数字输入（step any）；boolean 是 / 否下拉（'true'/'false'）；manual 通过 / 未通过下拉（'passed'/'failed'）；artifact 同项目 `artifactId` 输入。
  - 共享字段：本地 datetime-local 观察时间（预填当前时间并转 ISO）、提交人 / 签收人、可选证据哈希（留空由宿主按内容 / 产物生成）、证据说明 note。
  - `<details>` 内：scope、source、number 的 unit、窗口起 / 止（ISO）/ 时区、来源事件标识 sourceEventKey（每次打开表单自动生成；可编辑、可“换新标识”）。默认 scope / source / unit / window 都沿用条件定义。
  - 本地校验（`validateWorkOrderEvidenceDraft`）不通过时提交按钮禁用、错误列在字段下方；口径 / 来源 / 单位 / 窗口与条件不一致、manual 签收人不是 verifier、已结案后再交新证据，分别给非阻断黄色警告（写明“提交后会被判 SCOPE_MISMATCH / MANUAL_VERIFIER_MISMATCH”或“待复核”），由宿主重新判定而不是前端假装通过。
  - **提交中禁用**：`submitting` state + `inFlightRef` 锁；所有 input / select / textarea / button 均 `disabled={submitting}`，提交按钮 `aria-busy` 并显示「提交中…」。
  - **成功后**：清空草稿，显示 `role=status` 的成功文案（如「已提交证据 v2（条件 regs）；旧证据已标记为已被替代；重新评估：已通过；当前评估：…；必需通过 x/y；评估不是签收结论」），并 `onApplied(result.detail)` → 父组件替换详情并重新读取同工单 / 列表。若重新评估仍是 unknown / failed / pending，文案明确写「未知 / 缺证据（SCOPE_MISMATCH）」等，不写成通过或已签收。
  - **失败后**：立即清空旧成功文案，显示 `role=alert` 错误框（标题 + 原始宿主消息 + 下一步 + 错误码）；`requiresRefresh` 的错误（VERSION_CONFLICT / 基线冲突 / 证据冲突 / 找不到条件 / 证据 / 权限等）带「刷新详情」按钮。失败不会修改当前详情，也不会显示成功。
- 无已确认基线时不渲染逐条件行与表单，显示「尚未确认基线」。面板保持既有 Tailwind / CSS 变量样式，不改其他页面。

错误归类（`classifyWorkOrderEvidenceError`）覆盖：`VERSION_CONFLICT`（版本已变化，证据未提交，刷新）、`WORK_ORDER_BASELINE_VERSION_CONFLICT`（基线已更新，证据未提交，刷新）、`SCOPE_MISMATCH`、`EVIDENCE_MISSING`、`WORK_ORDER_EVIDENCE_CONFLICT`（换来源事件标识 / 让宿主递增版本）、`WORK_ORDER_EVIDENCE_INVALID`、`WORK_ORDER_CRITERION_NOT_FOUND`、`WORK_ORDER_NO_BASELINE`、`CROSS_PROJECT_REFERENCE`、`WORK_ORDER_INVALID_INPUT`、`WORK_ORDER_NOT_FOUND`、manual / artifact / revoked 等 evidence 拒绝码、权限文案、未知错误兜底（「提交证据失败，未确认成功」）。

## 05　纯 helper 与测试

`work-order-evidence-helpers.ts`（不访问 window / DOM，可 node 单测）：

- `buildWorkOrderAcceptanceRows(detail)`：必需在前（稳定），每行绑定 result / criterion / 当前基线同条件证据历史（version 降序）/ activeEvidence / nextVersion / canSubmit / 缺失说明。
- `describeWorkOrderCriterionGaps(result, criterion)`：上面的「缺什么」文案生成。
- `createWorkOrderEvidenceDraft(detail, criterionId, options?)`、`createWorkOrderEvidenceSourceEventKey()`、`validateWorkOrderEvidenceDraft`、`getWorkOrderEvidenceDraftWarnings`、`buildWorkOrderSubmitEvidenceRequest`。
- `classifyWorkOrderEvidenceError`、`describeWorkOrderEvidenceSubmitSuccess`。
- `toWorkOrderDateTimeLocalValue / fromWorkOrderDateTimeLocalValue`（本地 datetime-local ↔ ISO）。
- `formatWorkOrderCriterionWindow`。

新增测试：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/utility/__tests__/r4-m6-workorder-evidence-ui.test.ts` | 6 | 验收读取（无基线 eval null、确认后逐条件结果 / 必需在前 / 缺证据 actualValue null 与 EVIDENCE_MISSING、证据列表、跨项目与非法 id）；提交成功（inserted、证据字段、同事务 detail 的 passed 结果、revision 不变、同 sourceEventKey 幂等不新增、改内容 conflict、新事件新 v2 替代旧 active 并重新判定 failed）；scope mismatch 写入后仍 unknown 且 close achieved 报 SCOPE_MISMATCH；缺数 close achieved 报 EVIDENCE_MISSING、补齐 + checks 才 achieved；签收后新证据版本 → evidence_version_changed 待复核 / 旧快照同哈希保留；撤销快照引用证据 → evidence_revoked 待复核 / 结果 EVIDENCE_REVOKED；修订冲突、基线冲突、跨项目、未知条件、非法参数 / 缺 actual value / 布尔错误类型都不写证据、无基线 NO_BASELINE；基线改版 v2 后旧基线读数被拒且新基线视图不沿用旧证据；四类证据（artifact 同项目 verified 才 passed、跨项目 / 缺 artifactId 拒绝、boolean failed、manual 非 verifier 为 MANUAL_VERIFIER_MISMATCH / 约定 verifier 才 passed）。 |
| `src/renderer/src/components/work-orders/work-order-evidence-helpers.test.ts` | 9 | 验收 view model（必需在前、实际值 / 来源 / 时间 / 版本 / 哈希、缺什么句、done 任务不算 passed、blocker、pending 优先、SCOPE_MISMATCH / failed 文案、无 progress 空数组）；草稿默认沿用条件口径与窗口、sourceEventKey 唯一、datetime 往返；四类条件请求体（number / boolean / manual / artifact、window / hash / note trim）；草稿校验（非法值、缺字段、版本过期、窗口不完整 / 反序、无基线、产物缺 ID）；SCOPE_MISMATCH / verifier / 已结案待复核警告；多类错误码归类与 next step；提交后成功文案（inserted / replay / scope mismatch / needsReview）不把写入当签收。 |

**已运行命令与结果**（worktree `C:/Users/gold3/Code/tk-money/.worktrees/r4-m6-evidence-ui`，`$env:pnpm_config_verify_deps_before_run='false'`，node_modules 为 junction）：

- `pnpm run typecheck`（node + web）：**通过**，0 错误。
- `pnpm exec vitest run src/utility/__tests__/r4-m6-workorder-evidence-ui.test.ts src/renderer/src/components/work-orders/work-order-evidence-helpers.test.ts` → **2 文件 / 15 项通过**（6 + 9）。
- 相关回归：`Get-ChildItem -Recurse src -Filter '*.test.ts' | Where-Object { $_.Name -match 'workorder|work-order' }` 列出的 12 个文件 → **12 文件 / 106 项通过**（含上述 2 个新文件；M5 acceptance / blockers / core / coverage、M6 actions / ui / inbox helpers、work-order contracts、helpers、action helpers 等）。
- `pnpm run build`：**通过**（electron-vite main / preload / renderer 均构建）。沿用既有记录的系统 TEMP `Access is denied` 规避：把 `TEMP` / `TMP` 指到工作区内 `.tmp-build-m6d`，构建后已删除该目录。
- 全量回归：`pnpm exec vitest run --reporter=dot` → **135 个测试文件通过（135/135），1266 项通过，1 项跳过（共 1267 项），0 失败**（437.29s；exit 0）。基线 133 文件 / 1251 通过 + 本包 2 个新文件 / 15 项。
- 未做：Electron 桌面实机点击 / 截图、真实数据源 / 真实模型 / 72 小时演练。

## 06　迁移号与回退

- **新增迁移：无。** `SCHEMA_VERSION` 仍为 **36**（`scheduler_hooks_v36` 仍是最新迁移）；`schema_migrations` / `openDatabase` 升级清单未改；没有新表 / 列 / 索引。
- 证据写入仍复用既有 `work_order_evidence` / `work_order_acceptance_reviews` 表；没有新状态枚举。
- 回退：回退本提交即可撤掉两个新频道、preload 方法、`work-order-evidence.ts`、验收面板与 helper；已写入的证据与既有验收快照原样保留（不要 DROP），既有 M6-B 动作与 M6-A 详情按旧代码继续读取。
- 本包不新增后台任务、定时器或迁移批处理。

## 07　未验证边界 / 已知不足

- **没有 Electron 桌面实机截图或人工点击验证**：验证限于 typecheck、utility IPC handler 级集成测试、纯 helper 测试、相关回归与 electron-vite build。没有自动化 React DOM / 点击测试（仓库无 @testing-library 依赖），因此面板交互的可见结果只在代码与 helper 层验证，未在真实窗口确认。
- **preload 新方法仅 typecheck / build 覆盖**，未在 Electron 进程里实测一次真实 IPC 往返；utility handler 调用、参数与返回结构已在测试中验证。
- **没有 RBAC / 真实身份**：权限边界仍是参数类型、项目 / 工单归属与 `expectedRevision` / baseline 校验；界面固定 `submittedBy` 初始为 `user`（manual 条件须手动填约定 verifier，错填会提示警告且宿主判 MANUAL_VERIFIER_MISMATCH）。没有按角色的 CEO 权限模型。
- **没有新增撤销证据 UI 或撤销 IPC**：既有 `revokeWorkOrderEvidence` utility API 仍可被其他宿主路径调用；本包测试用它验证“撤销后待复核 / 结果 EVIDENCE_REVOKED”。界面可提交新证据版本，也会触发 evidence_version_changed 待复核；没有做在面板内一键撤销。
- **scope mismatch 是提交后评估结果**：本地只对明显口径差异给非阻断警告，不阻止提交（宿主 `evaluateOrder` 判 unknown / SCOPE_MISMATCH 并显示在逐条件行与成功文案里）；没有自动改写 scope / window / unit。
- **表单没有暴露 query JSON、显式证据 version、artifact 选择器**：artifactId 需手工填写当前项目 `assets.id`；`query` 与显式版本仍可通过共享请求类型 / utility wrapper 传入，但界面不提供输入。证据哈希是可选项，默认由宿主按内容 / 产物 sha256 生成。
- 表单草稿不跨刷新 / 重启保留，来源事件标识仅保存在当前表单状态；失败后若宿主版本已变，需要刷新详情并取消 / 重新打开表单（validation 会提示“请重新打开证据表单”）。
- 未做统一收件箱 / 决策页、时间线、争议 UI、取消 / 退回 / 改基线等其它操作的新入口；复用既有 M6-B 操作区。没有变更“签收 achieved 仍需权限与成本核对”的闸门。
- 未做窄窗口逐层进入、无屏幕阅读器 / keyboard-only 自动化测试；面板使用原生 button / input / select / label 与 `role=alert` / `role=status` / `role=dialog`。
- 未接真实数据源 / 真实模型 / 72 小时演练；没有做全量回归之外的真实运行验证（见 §05 的全量结果）。
