/**
 * TK-Money V1.4 R4 M6-C（PM-19 首个可用切片）：CEO 统一收件箱共享契约。
 *
 * 只读聚合的普通 JSON 对象；node / web 两个 tsconfig 共用，不依赖 node 或 zod。
 * 条目只表达「仍未解决」的事实；已读状态另存 app_settings（不新增 schema），
 * 已读不会改变 status，也不会让条目从收件箱消失。
 */

export const CEO_INBOX_KINDS = ['decision', 'blocker', 'clarification', 'acceptance', 'risk'] as const
export type CeoInboxKind = (typeof CEO_INBOX_KINDS)[number]

/** 过滤参数可传单个 kind 或 kind 数组；非法值由调用方拒绝。 */
export function isCeoInboxKind(value: unknown): value is CeoInboxKind {
  return typeof value === 'string' && (CEO_INBOX_KINDS as readonly string[]).includes(value)
}

/** 生成收件箱条目的原始来源类别（合并前）。 */
export const CEO_INBOX_SOURCE_KINDS = [
  'pending_proposal',
  'awaiting_clarification',
  'open_blocker',
  'acceptance_in_review',
  'acceptance_overdue',
  'acceptance_needs_review',
  'acceptance_dispute',
  'coverage_gap',
  'deadline_overdue',
  'recheck_failed',
  'manager_event_failed'
] as const
export type CeoInboxSourceKind = (typeof CEO_INBOX_SOURCE_KINDS)[number]

/** dueAt 的取值来源。none 表示没有可用的时限（排序后置，不编造时间）。 */
export const CEO_INBOX_DUE_BASES = [
  'blocker_decide_by',
  'blocker_next_check',
  'proposal_deadline',
  'order_deadline',
  'event_time',
  'none'
] as const
export type CeoInboxDueBasis = (typeof CEO_INBOX_DUE_BASES)[number]

/** 进入已有工单详情（M6-A / M6-B）后应聚焦的对象类别。 */
export type CeoInboxFocusKind = 'proposal' | 'blocker' | 'acceptance' | 'criterion' | 'recheck'

/**
 * 点击条目进入的已有工单详情定位。directAction 只是可复用的已有 CEO 操作提示：
 * 实际能不能提交仍由详情里的 M6-B 面板按当前 revision / 基线 / 证据重新校验。
 */
export interface CeoInboxActionTarget {
  view: 'work_order_detail'
  orderId: string
  focusKind: CeoInboxFocusKind | null
  focusId: string | null
  directAction: 'confirm_proposal' | 'resolve_blocker' | 'close_acceptance' | null
}

/** 被合并进同一个条目的一个来源；sourceEventIds 保留原始事件标识。 */
export interface CeoInboxSource {
  kind: CeoInboxSourceKind
  id: string
  label: string
  sourceVersion: string | null
  sourceEventIds: string[]
  occurredAt: string | null
  detail: string | null
}

export interface CeoInboxItem {
  /** 稳定去重键：kind + orderId + reasonCode + sourceVersion。 */
  id: string
  kind: CeoInboxKind
  projectId: string
  orderId: string
  title: string
  /** 可读的待办原因（同一去重键的来源合并后以「；」连接）。 */
  reason: string
  /** 稳定的原因码（如 coverage_gap / blocker:<blockerId> / pending_proposal）。 */
  reasonCode: string
  owner: string
  /** 最晚介入 / 到期时间；缺失为 null（排序后置，不推断）。 */
  dueAt: string | null
  dueBasis: CeoInboxDueBasis
  /** 生成该条目的来源对象版本快照；对象 / 原因 / 版本相同才合并。 */
  sourceVersion: string
  /** 仍未解决。已读另见 read / readAt，不会改变此字段。 */
  status: 'unresolved'
  actionTarget: CeoInboxActionTarget
  sources: CeoInboxSource[]
  /** dueAt 已到期（<= now）。 */
  overdue: boolean
  read: boolean
  readAt: string | null
  /** 阻塞的下次复查时间（仅有 blocker 条目可能非空）。 */
  nextCheckAt: string | null
  /** 最早来源的发生时间，用于显示等待时长；没有为 null。 */
  waitingSince: string | null
}

export interface CeoInboxCounts {
  total: number
  unread: number
  overdue: number
  byKind: Record<CeoInboxKind, number>
}

export interface CeoInboxView {
  projectId: string
  /** 本次读取的判定时间（options.now 或 nowIso()）；overdue 以它为基准。 */
  generatedAt: string
  items: CeoInboxItem[]
  counts: CeoInboxCounts
}

export interface CeoInboxOptions {
  /** 覆盖判定「到期」的当前时间（ISO）；缺省为 nowIso()。 */
  now?: string
  /** 只返回这些 kind；缺省全部。 */
  kind?: CeoInboxKind | readonly CeoInboxKind[]
  /** 只返回未读条目（不会改变 unresolved 判定）。 */
  unreadOnly?: boolean
}

/** markCeoInboxRead 的 IPC 入参：只把已读时间写进 app_settings。 */
export interface CeoInboxMarkReadRequest {
  projectId: string
  itemIds: string[]
}
