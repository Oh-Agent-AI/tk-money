/**
 * TK-Money V1.4 R4 M6-B：工单 CEO 写操作共享契约（确认提案 / 签收结案 / 退回补做 / 生命周期）。
 *
 * 只放可 JSON 序列化的请求与回执类型；node 与 web 两端都编译，不依赖 node / zod。
 * 宿主写操作仍走既有 work-orders / work-order-acceptance 的事务函数（含版本、归属与验收闸门），
 * 本文件不重复实现任何判定逻辑。
 */
import type {
  WorkOrder,
  WorkOrderAcceptanceChecks,
  WorkOrderAcceptanceReceipt,
  WorkOrderAcceptanceVerdict,
  WorkOrderConfirmationReceipt,
  WorkOrderProposalContent,
  WorkOrderTaskLink,
  WorkOrderLinkPurpose
} from './work-order-contracts'
import type { WorkOrderDetailView } from './work-order-view-contracts'
import type {
  WorkOrderBlocker,
  WorkOrderBlockerResolutionKind
} from './work-order-blockers-contracts'

/** 界面可发起的生命周期动作子集：close 必须走 closeOrder 的验收闸门，不在这里。 */
export const WORK_ORDER_CEO_TRANSITION_ACTIONS = [
  'start_review',
  'pause',
  'resume',
  'cancel',
  'reopen',
  'return_for_rework'
] as const
export type WorkOrderCeoTransitionAction = (typeof WORK_ORDER_CEO_TRANSITION_ACTIONS)[number]

/** 需要 CEO 说明 reason 的动作（与 transitionWorkOrder 的校验一致）。 */
export const WORK_ORDER_REASON_REQUIRED_TRANSITION_ACTIONS: readonly WorkOrderCeoTransitionAction[] = [
  'pause',
  'cancel',
  'reopen',
  'return_for_rework'
]

/** 宿主创建提案并提交确认。创建后仍须走既有确认动作，不会直接变成 active。 */
export interface WorkOrderCreateRequest {
  projectId: string
  content: WorkOrderProposalContent
  actor?: string
}

export interface WorkOrderCreateResult {
  order: WorkOrder
  proposalId: string
  detail: WorkOrderDetailView
}

/** 确认待确认提案（初始确认或 active 上的基线改版确认）。requestId 是幂等键。 */
export interface WorkOrderConfirmRequest {
  projectId: string
  orderId: string
  proposalId: string
  expectedRevision: number
  requestId: string
  actor?: string
}

/** 签收结案。verdict=achieved 需 checks 两项核对全真；其他结论需写 reason。 */
export interface WorkOrderCloseRequest {
  projectId: string
  orderId: string
  expectedRevision: number
  verdict: WorkOrderAcceptanceVerdict
  reason?: string | null
  checks?: WorkOrderAcceptanceChecks
  signedBy?: string
  actor?: string
}

export interface WorkOrderTransitionRequest {
  projectId: string
  orderId: string
  expectedRevision: number
  action: WorkOrderCeoTransitionAction
  reason?: string | null
  actor?: string
  resumeOwner?: string | null
}

export interface WorkOrderConfirmResult {
  order: WorkOrder
  receipt: WorkOrderConfirmationReceipt
  /** 写入与回读同一事务得到的同工单最新详情。 */
  detail: WorkOrderDetailView
}

export interface WorkOrderCloseResult {
  order: WorkOrder
  receipt: WorkOrderAcceptanceReceipt
  detail: WorkOrderDetailView
}

export interface WorkOrderTransitionResult {
  action: WorkOrderCeoTransitionAction
  order: WorkOrder
  detail: WorkOrderDetailView
}

/** 解除一条 open 阻塞：引用处理证据 / 任务 / 覆盖引用，由宿主重算验证后才允许关闭。 */
export interface WorkOrderResolveBlockerRequest {
  projectId: string
  orderId: string
  blockerId: string
  resolutionKind: WorkOrderBlockerResolutionKind
  resolutionRef: string
  note?: string | null
  actor?: string
}

export interface WorkOrderResolveBlockerResult {
  blocker: WorkOrderBlocker
  detail: WorkOrderDetailView
}

/** 将项目任务显式关联到已确认工单的当前基线（用于正式产物共享与覆盖追踪）。 */
export interface WorkOrderLinkTaskRequest {
  projectId: string
  orderId: string
  taskId: string
  purpose: WorkOrderLinkPurpose
  criterionIds?: string[]
  supports?: string[]
  purposeNote?: string
  question?: string | null
  stopCondition?: string | null
  reviewAt?: string | null
  resourceLimit?: string | null
  actor?: string
}

export interface WorkOrderLinkTaskResult {
  link: WorkOrderTaskLink
  created: boolean
  backfilledScopeId: string | null
  sharedIds: string[]
  detail: WorkOrderDetailView
}
