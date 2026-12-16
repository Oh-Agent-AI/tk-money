# TK-Money V1.4 R4｜M5-C 缺数判定、归因、进度与验收实施记录（PM-12–PM-15）

**实施基线：** `b4d8c59`（分支 `r4/m5-acceptance`）　｜　**范围：** R4 §3 结案规则、§6 进度/归因/验收快照、§8 evaluate/close 逻辑、§16 AT-04 / AT-05 / AT-11 / AT-17　｜　**日期：** 2026-12-17

本记录只声明本轮确定性实现与本地自动化验证。没有做 UI、没有做趋势预测 P1，也没有接入真实数据源或真实模型；边界见 §09。

## 01　交付范围

| 任务 | 本轮交付 |
|---|---|
| PM-12 缺数判定 | `evaluateOrder` 逐条件输出 `pending / unknown / passed / failed`；缺数 `EVIDENCE_MISSING`，口径不符 `SCOPE_MISMATCH`，失败响应附 `condition / action / retryable`。缺失不是 0。 |
| PM-13 归因 | `work_order_metric_observations`：按 `source_event_key` 幂等导入、归属到单个工单才计数、待归因列表、同项目串单隔离、缺失（null）与已核实零值（0）区分。 |
| PM-14 进度 | `WorkOrderEvaluation`：条件通过数、证据覆盖（passed 与 failed 都算覆盖）、必需/可选分组、参考分与正式验收分离；`getOrderSummary` 单次返回 `progress` 与 `acceptance`。 |
| PM-15 验收 | `closeOrder` 签收闸门：全部必需通过 + 权限成本核对 + 无未解决争议才可 `achieved`；其他结论须 CEO 写明理由并独立计数；验收快照只追加；撤销 / 版本变化 / 基线改版后旧快照保留、当前结论待复核。 |

**不在本轮：** UI / 验收页 / IPC；趋势预测（P1）；真实外部数据源连接器；真实权限、成本账本的计算（本轮只接受调用方明确提交的核对结论，见 §09）。

## 02　数据库迁移 v33

- 迁移号 **v33**，名称 `work_order_acceptance_v33`；`SCHEMA_VERSION` 32 → 33。
- `openDatabase` 的升级前备份清单新增 `*.before-work-order-acceptance-v33.sqlite`。
- `work_order_criteria` 用 `addColumnIfMissing` 增加 `weight REAL NOT NULL DEFAULT 1`（旧条件的参考分权重回填 1）；其余全部为新增表，不改既有数据。
- 同步更新了既有 `SCHEMA_VERSION` 断言、迁移清单与“最新迁移”期望（v23/v29/v30/v31/v32 迁移测试、`contract-v12-v14`、`manager-task-contract`、`runtime-executor-integration` 等），并修正 v32 测试的降级辅助以移除 v33 对象后再走升级。

| 表 | 作用与关键列 |
|---|---|
| `work_order_evidence` | 条件证据及版本：order_id、baseline_version、criterion_id、version、source_event_key、kind（number/boolean/artifact/manual）、evidence_hash、scope/source/unit/window_json、query_json、actual_value_json、artifact_id、signed_by、observed_at、status（active/revoked/superseded）、revoked_*、superseded_by。唯一约束 (order_id, criterion_id, source_event_key) 与 (order_id, baseline_version, criterion_id, version)。 |
| `work_order_metric_observations` | 来源事件观察：project_id、order_id（未归属为 NULL）、criterion_id、source_event_key **UNIQUE**、metric_key、value、unit、observed_at、window_start/window_end、attribution（pending_attribution/attributed）、source、source_ref、payload_json。CHECK 保证 pending ⇔ order_id IS NULL。 |
| `work_order_acceptances` | 验收快照（只追加）：order_id、project_id、baseline_version、verdict（achieved/partial/not_achieved/unverifiable）、results_json、evidence_refs_json、checks_json、signed_by、signed_at、reason、snapshot_hash、created_at。 |
| `work_order_acceptance_reviews` | 待复核标记：acceptance_id、order_id、code（evidence_revoked / evidence_version_changed / baseline_changed / manual）、detail、evidence_id、notified_to、created_at、resolved_at/by/resolution。 |
| `work_order_acceptance_disputes` | 验收争议：order_id、criterion_id、required、statement、raised_by、status（open/resolved）、resolved_*。 |

- 关键索引：`idx_work_order_evidence_order`、`idx_work_order_metric_observations_order`、`idx_work_order_metric_observations_project`、`idx_work_order_acceptances_order`、`idx_work_order_acceptance_reviews_order`、`idx_work_order_acceptance_reviews_acceptance`、`idx_work_order_acceptance_disputes_order`。
- 不可改写：`trg_work_order_acceptances_no_update` / `_no_delete` 让快照在 SQLite 层 ABORT。证据、观察、复核、争议允许状态流转（撤销、归属、解决）。
- CHECK：verdict / status / review code / attribution 枚举；附外键（CASCADE）连到 projects / work_orders / assets（artifact_id ON DELETE SET NULL）。
- **重跑幂等**：`addColumnIfMissing` + `CREATE ... IF NOT EXISTS`；删掉 v33 的 schema_migrations 记录后再升级也成功。
- **失败回滚**：迁移测试注入 schema_migrations insert 失败，确认新表与 weight 列都不残留，去掉注入后可继续升级。
- **回退说明**：新表 additive；回退本提交后旧代码忽略它们，不要 DROP 表。确认升级前备份 `*.before-work-order-acceptance-v33.sqlite` 可回退。`weight` 列保留对旧查询无影响。

## 03　共享契约（`src/shared/work-order-contracts.ts`）

- `WorkOrderCriterion.weight?: number`：可选参考分权重；`validateWorkOrderCriterion` 要求正有限数；缺省 1；只在非 1 时从 DB 行映射返回（不改变旧 `toEqual` 断言）。
- 结果模型：
  - `WorkOrderCriterionResultStatus`：`pending | unknown | passed | failed`。
  - `WorkOrderCriterionResult`：criterionId、required、target、weight、status、actualValue、unit、evidenceId、evidenceHash、evidenceVersion、query、observedAt、signedBy、evaluatedAt、code、action、retryable、reason、score。
  - `WorkOrderEvaluationOutcome`：`in_progress | pending_verification | achieved | partial | not_achieved | unverifiable`。
  - `WorkOrderAcceptanceVerdict`：`achieved | partial | not_achieved | unverifiable`。
- `WorkOrderEvaluation`：outcome、results、issues、criteriaTotal/Required/Optional、passed/failed/pending/unknown 计数、requiredPassed/Failed/Pending/Unknown 计数、coveredRequiredCount、requiredEvidenceCoverage、coveredCount、evidenceCoverage、referenceScore、checks、openDisputeIds、canSignAchieved、closableVerdicts。
- `WorkOrderEvaluationIssue`：`{ code, condition, message, action, retryable }`。`WorkOrderError.details` 中同样带这三个字段并带 `issueCode`、`outcome`、`issues`。
- `WorkOrderEvidence`、`WorkOrderMetricObservation`、`WorkOrderMetricSummary`、`WorkOrderAcceptanceSnapshot`、`WorkOrderAcceptanceState`、`WorkOrderAcceptanceReview`、`WorkOrderAcceptanceDispute`、`WorkOrderAcceptanceVerdictCounts`、`WorkOrderAcceptanceReceipt`。
- `WorkOrderSummary` 新增必填 `progress: WorkOrderEvaluation | null` 与 `acceptance: WorkOrderAcceptanceState | null`（无已确认基线时为 null）。
- 新错误码：`EVIDENCE_MISSING`、`SCOPE_MISMATCH`（精确字符串）、`EVIDENCE_NOT_FOUND/CONFLICT/INVALID`、`ACCEPTANCE_CHECKS_REQUIRED`、`ACCEPTANCE_DISPUTE_OPEN`、`ACCEPTANCE_VERDICT_NOT_ALLOWED`、`ACCEPTANCE_REASON_REQUIRED`、`OBSERVATION_* / DISPUTE_NOT_FOUND / REVIEW_NOT_FOUND` 等。

## 04　逐条件判定口径

| status | 何时出现 |
|---|---|
| `passed` | 有有效证据且满足目标（数字比较符 / 布尔等于 expected / artifact 经宿主核验 / manual 由约定 verifier 签收 true）。 |
| `failed` | 有有效证据、但数字未满足比较符 / 布尔不符 / manual 签收 false。`failed` 也算“证据覆盖”。 |
| `unknown` | 到期 / 结案核验时缺证据；证据被撤销、口径不符、证据无效、人工签收人不是 verifier、产物未验证 / 哈希不一致也归 unknown，并在 `code` 说明。 |
| `pending` | 还没到核验窗口（未过 criterion.window.end 或 baseline.deadline，且不在 in_review/closed）。 |

**缺数判定的时间口径**：`evaluateOrder({orderId, at?, forReview?})`。`forReview=true` 或订单 state 为 `in_review` / `closed` 时，未到期的缺数也按 `unknown` 处理（`forReview` 也是 `closeOrder` 的调用口径）。无 window 且无 deadline 时，缺证据默认 `unknown`。

**数字目标**：`gte/gt/lte/lt/eq/between`（between 两端包含），`actualValue` 必须有限数字。
**布尔**：actualValue 必须布尔。
**artifact**：证据引用同项目 `assets` 行；要求当前 `assets.sha256 === evidence.evidenceHash` 且 `verification_status === 'verified'`，否则 unknown（`ARTIFACT_NOT_VERIFIED`）。未提供 evidenceHash 时默认取 asset.sha256。
**manual**：实际值为布尔（或 `passed` / `failed` 文本归一化）；`signedBy === criterion.verifier` 才有效，否则 unknown（`MANUAL_VERIFIER_MISMATCH`）；不能把缺失外部事实签成已发生。

**口径（scope）核对字段**：`scope`、`source`（trim 后比较）；数字条件的 `unit`（必须与 target.unit 相同）；`window`（start/end 时刻与 timezone 字符串相等；条件无 window 时证据可不带）。任一不符 → `status: unknown`、`code: SCOPE_MISMATCH`，不算证据覆盖，issue 带具体条件与「按口径重新取证」的可恢复动作（retryable true）。

**汇总 outcome**（按必需条件）：

1. 必需全部 passed → `achieved`（**证据判定**，是否可签收还要看 checks / 争议，见 §06）。
2. 没有已确定结果：有 unknown → `unverifiable`；全是 pending → `in_progress`。
3. 有已确定结果但仍有必需项缺数（unknown 或 pending）→ `pending_verification`（保留已失败项）。
4. 结果齐全且有 failed：全失败 → `not_achieved`；有 passed 有 failed → `partial`。

**证据覆盖**：`coveredRequiredCount / criteriaRequired`，其中 covered = `passed` 或 `failed`；`pending` / `unknown` 不算。`coveredCount / criteriaTotal` 同时给出。可选条件不影响 outcome，可选失败不进 blocking issues，但仍计入 `failedCount` 与参考分。

**参考分（与正式验收分离）**：对已出结果的条件 `passed=1, failed=0, 其他=null`，按 `criterion.weight`（缺省 1）对**有分项**加权平均，与既有 `scoreObjective` 同一口径；返回 `{score, evaluatedCount, missingDataCount, items, note}`。`missingDataCount` 可见，但参考分不是签收依据。AT-04 的 0.1/0.9 两项：legacy `scoreObjective` 仍返回 score=1、verdict=achieved、missingDataCount=1；`evaluateOrder` 的 `referenceScore.score` 同为 1，但 `outcome = pending_verification`、`requiredEvidenceCoverage = 0.5`、`canSignAchieved = false`。

**issues**（blocking，针对 required）：`TARGET_NOT_MET`；缺数类 `EVIDENCE_MISSING / EVIDENCE_REVOKED / SCOPE_MISMATCH / EVIDENCE_INVALID / MANUAL_VERIFIER_MISMATCH / ARTIFACT_NOT_VERIFIED`；非条件类 `CHECKS_INCOMPLETE`（checks 未同时为 true）与 `UNRESOLVED_DISPUTE`（未解决且 required 的争议）。每条都带 `condition / action / retryable`。

## 05　证据写入、版本与撤销（`work-order-acceptance.ts`）

`submitWorkOrderEvidence(store, {
  orderId, criterionId, sourceEventKey, observedAt, submittedBy,
  actualValue, evidenceHash?, scope?, source?, unit?, window?, query?, artifactId?, note?, version?
})`

- 必须存在当前已确认基线且 criterion 属于当前 baseline；基线版本更换后旧基线证据不参与新基线判定（按 baseline_version 过滤）。
- **幂等**：同 `(order_id, criterion_id, source_event_key)` 重放同内容 → 返回原证据 `inserted:false`；同 key 改内容 → `WORK_ORDER_EVIDENCE_CONFLICT`。
- **版本**：缺省 `max(version)+1`；新证据写入为 active 并把旧 active 标 `superseded`（`supersededBy`），返回 `supersededEvidenceId`。显式 version 必须大于当前最大版本。
- `evidenceHash` 缺省为 canonical payload 的 sha256（criterionId、actualValue、artifactId、observedAt、query、sourceEventKey）；artifact 缺省为 `assets.sha256`。
- `query` 原样存 `query_json` 并在结果 / 快照中返回，代表指标查询参数。
- `revokeWorkOrderEvidence(store, {evidenceId, actor, reason})`：active → revoked（写 revoked_at/by/reason），不可撤销已 superseded 的旧版。
- 证据的 active / revoked / superseded 是生命周期状态；是否“有效可判”还由 evaluate 的口径、哈希、verifier 检查决定。
- 读取：`getWorkOrderEvidence` / `listWorkOrderEvidence(store, orderId, {criterionId?, baselineVersion?, status?})`。

## 06　evaluate 与 close 分开

`evaluateOrder(store, {orderId, at?, checks?, forReview?})` 只读，不改变工单状态、不写签收。

- `checks` 形如 `{permissionsVerified, costsVerified, note?}`，缺省为 false/false（视为未核对）→ issues 增加 `CHECKS_INCOMPLETE` 且 `canSignAchieved=false`。
- `canSignAchieved = outcome==='achieved' && issues.length===0`（issue 已涵盖未核对与 required 争议）。
- `closableVerdicts`：achieved 只在 `canSignAchieved` 时允许；partial 需必需已通过 > 0 且尚有未通过/缺数；not_achieved 需必需失败 > 0；unverifiable 需必需 unknown+pending > 0。其余结论不允许。
- `getOrderProgressSummary`（别名 `getWorkOrderProgressSummary`）与 `evaluateOrder` 同源；`getOrderSummary().progress` 也是同一次读取里的评估（**缺省 checks=false**，所以其 `canSignAchieved` 为 false；签收时必须以 closeOrder 的 checks 为准）。`getOrderSummary().acceptance` 给出最新快照与待复核状态。

`closeOrder(store, {orderId, expectedRevision, actor?, reason?, verdict?, checks?, signedBy?, acceptanceNote?})`

1. 校验 expectedRevision（旧 → `VERSION_CONFLICT`）、state 必须 `in_review`（否则 `WORK_ORDER_INVALID_TRANSITION`）。`verdict` 缺省 `achieved`。
2. 以 `forReview=true` 在事务内重新 `evaluateOrder`（不信任调用方自带的旧评估）。
3. `achieved` 闸门：先报证据类阻塞（`EVIDENCE_MISSING`、`SCOPE_MISMATCH`、或 `TARGET_NOT_MET` 等经错误码映射后，`details` 均带 condition/action/retryable）→ 再要求 `checks.permissionsVerified && checks.costsVerified`（否则 `WORK_ORDER_ACCEPTANCE_CHECKS_REQUIRED`）→ 再要求无 open 的 required 争议（`WORK_ORDER_ACCEPTANCE_DISPUTE_OPEN`）→ `canSignAchieved` 才可签收。
4. `partial / not_achieved / unverifiable`：必须 `reason`（或 acceptanceNote）非空（否则 `WORK_ORDER_ACCEPTANCE_REASON_REQUIRED`），且 verdict 必须在当前 `closableVerdicts` 内（否则 `WORK_ORDER_ACCEPTANCE_VERDICT_NOT_ALLOWED`）。缺证据永远不能走 achieved；但可以按实际结果以 partial / not_achieved / unverifiable 结案。
5. 成功时同一事务：写 `work_order_acceptances` 快照、把 work_orders 置 closed、revision+1、closed_at=now、写 close transition（metadata 含 acceptanceId/verdict/signedBy/checks/outcome）。返回 `WorkOrderAcceptanceReceipt = { order, acceptance }`（**closeOrder 的返回类型由 WorkOrder 改为该回执**；旧调用方需读 `.order`）。
6. `transitionWorkOrder({action:'close'})` 已拒绝（`WORK_ORDER_INVALID_INPUT`），close 只能走 `closeOrder`，避免绕过验收闸门。

**快照内容**（`WorkOrderAcceptanceSnapshot`）：id、orderId、projectId、baselineVersion、verdict、results（每项含 status / actualValue / unit / evidenceId / evidenceHash / evidenceVersion / query / observedAt / signedBy / evaluatedAt / code / reason / score）、evidenceRefs（criterionId、evidenceId、evidenceHash、evidenceVersion）、checks、signedBy、signedAt、reason、snapshotHash（sha256，含结果/证据/核对/签收人/时间/理由）、createdAt、needsReview、reviewCodes。快照只追加，UPDATE/DELETE 被触发器拒绝。

**独立计数**：`countWorkOrderAcceptanceVerdicts(store, projectId?)`（别名 `getWorkOrderAcceptanceCounts`）按每个工单最新一张快照统计 `achieved / partial / not_achieved / unverifiable` 与 total。可按项目过滤。

**争议**：`raiseWorkOrderDispute({orderId, criterionId?, statement, raisedBy, required?})`（required 缺省 true）、`resolveWorkOrderDispute({disputeId, resolvedBy, resolution})`、`listWorkOrderDisputes(orderId, status?)`。required 的 open 争议阻塞 achieved；optional 的不阻塞。

**签收后待复核**（`getWorkOrderAcceptanceState` → `{acceptance, needsReview, openReviews, reviewCount}`；`listWorkOrderAcceptances` / `getLatestWorkOrderAcceptance`）：

- 撤销已签收快照引用的证据 → 该快照的 `needsReview=true`、`reviewCodes: ['evidence_revoked']`，插入 review 行（`notified_to = work_order.ownerId`、`evidence_id`），旧快照内容与 `snapshotHash` 不变；订单仍 closed，evaluate 变为待核验（`pending_verification`）。
- 同一条件提交新证据版本（旧证据被 superseded）→ review code `evidence_version_changed`，旧快照保留，新版本参与当前 evaluate。
- confirmOrder 确认新基线版本（v+1）且旧快照还在 → review code `baseline_changed`。
- `resolveWorkOrderAcceptanceReview({reviewId, resolvedBy, resolution})` 只关闭复核记录；要重新签收需按生命周期 reopen → in_review → closeOrder。
- 通知仅落库 `notified_to`（及查询接口）；没有发件箱 / UI 推送（见 §09）。

## 07　归因（`work_order_metric_observations`）

`ingestWorkOrderMetricObservation(store, {projectId, sourceEventKey, metricKey, value, unit?, observedAt, source, orderId?, criterionId?, windowStart?, windowEnd?, sourceRef?, payload?})` → `{observation, inserted}`

- `source_event_key` 全局 UNIQUE：重放同内容 → `inserted:false`，原记录不变，不增加计数；同 key 改内容 → `WORK_ORDER_OBSERVATION_CONFLICT`。
- 传入 `orderId` 时必须是同项目工单，`criterionId` 必须属当前基线；否则 `CROSS_PROJECT_REFERENCE` / `CRITERION_NOT_FOUND`。不传 orderId → `attribution='pending_attribution'、order_id=NULL`，进 `listPendingWorkOrderAttribution(store, projectId?)`，**不直接计入任何工单**。`criterionId` 只能随 orderId 给出。
- `attributeWorkOrderMetricObservation({observationId, orderId, criterionId?})` 把待归因观察显式归属到同项目工单（首版单一归属；已归属到别的工单 → `WORK_ORDER_OBSERVATION_CONFLICT`；跨项目 → `CROSS_PROJECT_REFERENCE`）。归属后才进入该工单计数。
- `getWorkOrderMetricSummary(store, orderId, {criterionId?, metricKey?})` → `{value, count, hasData, unit, firstObservedAt, lastObservedAt, observationIds}`：只统计 order_id 等于本工单的观察；**count=0 → value:null / hasData:false（缺失，不是 0）**；有 value=0 的观察 → value:0。`listWorkOrderMetricObservations(store, orderId, filter?)` 只返回已归属本工单的记录。
- AT-05：同项目 B 的两次发布分别导入后 B 汇总=2、count=2；A 汇总 value=null、count=0，不把 B 的计入 A；重复导入同一 sourceEventKey 不增加 count / value；A 导入 value=0 的观察后显示 0（与缺失区分）；项目级观察在归属前不计入。

## 08　自动化证据

新增测试（16 项）：

| 文件 | 数量 | 覆盖 |
|---|---:|---|
| `src/utility/__tests__/r4-m5-workorder-acceptance.test.ts` | 14 | 逐条件四态与证据覆盖（number/boolean/artifact/manual、人工 verifier 不匹配）；AT-04（0.1/0.9 权重、参考分 1、待核验、EVIDENCE_MISSING）；SCOPE_MISMATCH + 条件/action/retryable；achieved 三道门槛（证据、checks、争议）；partial / not_achieved / unverifiable 凭理由结案与独立计数；缺证据不可 close；撤销证据 / 证据新版本后的旧快照保留 + 待复核 + notifiedTo；基线改版触发 baseline_changed；AT-05 归因（重复导入、B→A 串单隔离、缺失与零值）；待归因归属与跨项目拒绝；进度摘要必需/可选覆盖；weight 校验。 |
| `src/utility/__tests__/db-migration-v33.test.ts` | 2 | v32→v33 升级、备份、列/索引/外键/CHECK/只追加触发器；旧条件 weight 回填 1；升级后写证据 → evaluate → close achievable 并验证快照不可改写；删除 v33 记录后重跑幂等；注入 schema_migrations 失败后回滚（新表与 weight 列不残留）并可修复。 |

**验证命令与结果**（`C:/Users/gold3/Code/tk-money/.worktrees/r4-m5-acceptance`）：

- `pnpm run typecheck`（node + web）：通过。
- 定向：`r4-m5-workorder-acceptance.test.ts` 14 项通过；`db-migration-v33.test.ts` 2 项通过；M5-A 核心 7 项、共享契约 6 项、v32 迁移 2 项及 v23/v29/v30/v31 迁移、`manager-task-contract`、`contract-v12-v14`、`core-02-profile-planner`、`agent-session-store`、`runtime-executor-integration`、`bot-manager-cost` 的 v33 断言更新后均通过。
- 全量：`pnpm exec vitest run --reporter=dot` → **116 个测试文件通过（116/116），1107 项通过，1 项跳过（共 1108 项），0 项失败**（368.00s）。

> 注：运行环境里 `pnpm` 需通过 PowerShell 设 `$env:pnpm_config_verify_deps_before_run='false'`（node_modules 为 junction）。

## 09　未做、未验证与已知边界

- **没有 UI / 验收页 / IPC / preload / renderer**：验收、争议、待复核只有共享契约 + utility/db 服务与读取接口。
- **没有趋势预测 P1**（线性情景、需要速度等）与任何预测型字段；不提供未经校准的达成概率。
- **权限 / 成本核对是调用方传入的布尔 attestation**（`checks.permissionsVerified / costsVerified`），本轮没有从授权表、费用表实际推导或核对；没有防伪签名。真正的权限与成本核对仍需后续接入。
- **通知只落库**：review 行的 `notified_to` 为工单 ownerId，无发件箱 / 推送 / UI 提醒消费方。
- **归因与 evidence 判定尚未自动打通**：`work_order_metric_observations` 用于归因计数与进度证据；`evaluateOrder` 只读取 `work_order_evidence`。本轮没有“观察自动生成证据”的连接器，也没有「更正原始数据保留前值与原因」的更正历史表（R4 §6 的该句未实现）。
- **只做 pass/fail 的参考分**（passed=1、failed=0、缺数 null），没有按数值比例的连续得分；参考分权重是可选字段，未改变原有条件必填项校验。
- **证据的 scope/source/unit/window 为精确匹配**（trim；window 比时刻与 timezone 字符串）；未实现更复杂的口径归一化或同义来源映射。
- **证据提交没有审批权限校验**（谁可以调用 submitWorkOrderEvidence 由上层授权决定）；manual 由 `submittedBy === criterion.verifier` 判断。
- **baseline 改版**只给最新快照打 `baseline_changed` 待复核，不自动重新签收、不自动解决复核；`resolveWorkOrderAcceptanceReview` 也不会恢复结论。
- **未做跨周期 / 真实数据源 / 真实模型验证**；没有 72 小时演练；迁移只在合成 v32 库上验证。
- **旧 M5-A 测试改动**：原来 `closeOrder` 是纯生命周期转换，现在必须在 in_review 且通过验收闸门；旧生命周期测试改成用 `verdict: 'unverifiable' + reason` 结案，并读取 `receipt.order`。返回类型变化见 §06。
- `getOrderSummary().progress` 的 `canSignAchieved` 因未传 checks 恒为 false；若要判断可签收，应调用 `evaluateOrder(store, {orderId, checks: {...}})` 或直接 `closeOrder`（它会再评估一次）。

## 10　回退入口

回退本提交即可撤掉 `work-order-acceptance.ts`、共享契约新增段、v33 迁移与相关测试；新表 additive，旧代码忽略即可，不要 DROP 表（保留审计）。`work_order_criteria.weight` 保留对旧查询无影响。回退前请保留升级备份 `*.before-work-order-acceptance-v33.sqlite`。旧 `closeOrder` 行为会随代码回退恢复（不再检查验收）。
