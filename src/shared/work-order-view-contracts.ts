/**
 * TK-Money V1.4 R4 M6-A（PM-17–18）：工单桌面总览 / 详情的只读视图契约。
 *
 * 只放可 JSON 序列化的普通对象；不依赖 node / zod，node 与 web 两个 tsconfig 都编译。
 * 事实来自现有 work-orders / work-order-acceptance / work-order-coverage 读取函数，
 * 不引入新的数据库表或迁移。
 */
import type { TaskStatus } from './contracts'
import type {
  WorkOrderAcceptanceDispute,
  WorkOrderAcceptanceVerdict,
  WorkOrderEvaluationIssueCode,
  WorkOrderEvaluationOutcome,
  WorkOrderEvidence,
  WorkOrderSummary,
  WorkOrderTaskLink,
  WorkOrderState
} from './work-order-contracts'
import type { WorkOrderCoverageReport } from './work-order-coverage-contracts'
import type { WorkOrderBlocker } from './work-order-blockers-contracts'

/**
 * 项目工单总览的一行：列表排序、状态徽标与下一步提示所需的宿主事实。
 * 没有已确认基线时 outcome 为 null（不编造结果）；缺证据的计数单独给出。
 */
export interface WorkOrderOverviewItem {
  orderId: string
  projectId: string
  title: string
  ownerId: string
  state: WorkOrderState
  revision: number
  baselineVersion: number
  /** getOrderSummary().progress.outcome；无已确认基线时为 null。 */
  outcome: WorkOrderEvaluationOutcome | null
  /** 最近一次已签收快照的结论；未签收为 null。与 outcome 分离，不能互相替代。 */
  acceptanceVerdict: WorkOrderAcceptanceVerdict | null
  acceptanceBaselineVersion: number | null
  acceptanceSignedAt: string | null
  needsReview: boolean
  hasPendingProposal: boolean
  pendingProposalTargetVersion: number | null
  openDisputeCount: number
  criteriaTotal: number
  criteriaRequired: number
  requiredPassedCount: number
  requiredFailedCount: number
  requiredPendingCount: number
  requiredUnknownCount: number
  /** 0..1；只计 passed / failed（有依据），不是任务完成率。 */
  requiredEvidenceCoverage: number
  /** 覆盖引擎判定的必需缺口条件（partial / uncovered）。 */
  gapCriterionIds: string[]
  issueCodes: WorkOrderEvaluationIssueCode[]
  deadline: string | null
  /** 当前基线 TaskLink 里最近的一个未来 reviewAt；没有为 null。 */
  nextReviewAt: string | null
  lastTransitionAt: string | null
  createdAt: string
  updatedAt: string
}

/** 详情里的任务链接：link 原样来自当前基线；task 只暴露同项目任务。 */
export interface WorkOrderDetailTask {
  link: WorkOrderTaskLink
  task: {
    id: string
    title: string
    status: TaskStatus
    assignee: string
    parentTaskId: string | null
    blockedReason: string | null
  } | null
}

/** 当前基线证据的摘要计数；撤销 / 被替代的旧版本不当作当前有效证据。 */
export interface WorkOrderEvidenceSummary {
  total: number
  active: number
  revoked: number
  superseded: number
  criteriaWithActiveEvidence: number
  latestObservedAt: string | null
}

/**
 * 工单详情：getOrderSummary（原始承诺 / 基线 / criteria / taskLinks / progress / acceptance）
 * 加上同项目任务链接、当前基线证据列表、证据摘要、覆盖报告与未解决争议。
 * coverage 只由当前基线 evaluation 的结果作为证据输入，不读其他数据源。
 */
export interface WorkOrderDetailView {
  projectId: string
  orderId: string
  /** 本次宿主读取时间（ISO）。 */
  readAt: string
  summary: WorkOrderSummary
  tasks: WorkOrderDetailTask[]
  evidence: WorkOrderEvidence[]
  evidenceSummary: WorkOrderEvidenceSummary
  coverage: WorkOrderCoverageReport | null
  openDisputes: WorkOrderAcceptanceDispute[]
  /** R4 M6-B：当前 open 的工单阻塞；解除阻塞必须引用有效的处理证据并经宿主重算。 */
  openBlockers: WorkOrderBlocker[]
}
