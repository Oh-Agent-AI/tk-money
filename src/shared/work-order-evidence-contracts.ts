/**
 * TK-Money V1.4 R4 M6-D：工单验收证据录入 / 逐条件验收视图共享契约。
 *
 * 只放可 JSON 序列化的普通对象；node 与 web 两端都编译，不依赖 node / zod。
 * 证据写入仍由既有 submitWorkOrderEvidence 判定（基线、条件、幂等、版本、scope）；
 * 本层补项目归属 / 当前基线 / 修订的乐观并发校验与统一回执，不重复实现判定逻辑。
 */
import type {
  WorkOrderAcceptanceDispute,
  WorkOrderAcceptanceState,
  WorkOrderCriterion,
  WorkOrderCriterionResult,
  WorkOrderCriterionWindow,
  WorkOrderEvaluation,
  WorkOrderEvidence,
  WorkOrderState
} from './work-order-contracts'
import type { WorkOrderDetailView, WorkOrderEvidenceSummary } from './work-order-view-contracts'

/**
 * 提交 / 更新一条条件证据。
 * baselineVersion 与 expectedRevision 是界面读取时的快照：与当前不一致就拒绝，避免把
 * 旧读数里的证据静默挂到新基线 / 新修订上。sourceEventKey 同条件内幂等；不传 version
 * 时由宿主自动递增并替代当前 active 证据。
 */
export interface WorkOrderSubmitEvidenceRequest {
  projectId: string
  orderId: string
  /** 界面读取时的基线版本；与当前基线不一致时拒绝（WORK_ORDER_BASELINE_VERSION_CONFLICT）。 */
  baselineVersion: number
  /** 界面读取时的工单修订；与当前修订不一致时拒绝（VERSION_CONFLICT）。 */
  expectedRevision: number
  criterionId: string
  sourceEventKey: string
  observedAt: string
  submittedBy: string
  /** number: 数字；boolean: 布尔；manual: 布尔或 passed / failed；artifact: 可省略，用 artifactId。 */
  actualValue?: number | boolean | string | null
  evidenceHash?: string
  scope?: string
  source?: string
  unit?: string | null
  window?: WorkOrderCriterionWindow | null
  query?: Record<string, unknown>
  artifactId?: string | null
  note?: string | null
  /** 显式证据版本必须大于当前最大版本；通常省略，由宿主自动递增。 */
  version?: number
}

export interface WorkOrderSubmitEvidenceResult {
  evidence: WorkOrderEvidence
  inserted: boolean
  supersededEvidenceId: string | null
  /** 写入与回读同一事务得到的同工单最新详情（含重新评估的 progress 与 acceptance）。 */
  detail: WorkOrderDetailView
}

/** 一条当前基线条件的验收读取：条件定义、判定结果与该条件的证据历史（新到旧）。 */
export interface WorkOrderAcceptanceCriterionView {
  criterionId: string
  statement: string
  required: boolean
  criterion: WorkOrderCriterion | null
  result: WorkOrderCriterionResult | null
  evidence: WorkOrderEvidence[]
  activeEvidence: WorkOrderEvidence | null
}

/** 工单验收页读取：逐条件评估结果 + 证据列表 + 签收 / 争议状态。没有新表或迁移。 */
export interface WorkOrderAcceptanceView {
  projectId: string
  orderId: string
  readAt: string
  revision: number
  baselineVersion: number
  state: WorkOrderState
  evaluation: WorkOrderEvaluation | null
  criteria: WorkOrderAcceptanceCriterionView[]
  evidence: WorkOrderEvidence[]
  evidenceSummary: WorkOrderEvidenceSummary
  acceptance: WorkOrderAcceptanceState | null
  openDisputes: WorkOrderAcceptanceDispute[]
}
