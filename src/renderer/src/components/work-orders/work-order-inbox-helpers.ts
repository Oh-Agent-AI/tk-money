/**
 * R4 M6-C CEO 收件箱展示辅助纯函数（中文标签、筛选、期限 / 等待时长格式化）。
 * 不访问 window / DOM；不改变宿主排序，不把已读当作已解决。
 */
import {
  CEO_INBOX_KINDS,
  type CeoInboxDueBasis,
  type CeoInboxItem,
  type CeoInboxKind,
  type CeoInboxSourceKind
} from '@shared/work-order-inbox-contracts'
import { formatWorkOrderTime } from './work-order-helpers'

export type CeoInboxKindFilter = CeoInboxKind | 'all'

export const CEO_INBOX_KIND_LABEL: Record<CeoInboxKind, string> = {
  decision: '决策',
  blocker: '阻塞',
  clarification: '澄清',
  acceptance: '验收',
  risk: '风险'
}

export const CEO_INBOX_DUE_BASIS_LABEL: Record<CeoInboxDueBasis, string> = {
  blocker_decide_by: '最晚决策',
  blocker_next_check: '下次复查',
  proposal_deadline: '提案截止',
  order_deadline: '工单截止',
  event_time: '事件时间',
  none: '未设时限'
}

export const CEO_INBOX_SOURCE_KIND_LABEL: Record<CeoInboxSourceKind, string> = {
  pending_proposal: '待确认提案',
  awaiting_clarification: '工单待澄清',
  open_blocker: '开放阻塞',
  acceptance_in_review: '待验收',
  acceptance_overdue: '验收已逾期',
  acceptance_needs_review: '签收结论待复核',
  acceptance_dispute: '验收争议',
  coverage_gap: '覆盖缺口',
  deadline_overdue: '超过截止时间',
  recheck_failed: 'Manager 复审失败',
  manager_event_failed: 'Manager 事件重试耗尽'
}

export function filterCeoInboxByKind(
  items: readonly CeoInboxItem[],
  kind: CeoInboxKindFilter
): CeoInboxItem[] {
  if (kind === 'all') return [...items]
  return items.filter((item) => item.kind === kind)
}

export function countCeoInboxByKind(items: readonly CeoInboxItem[]): Record<CeoInboxKind, number> {
  const counts = Object.fromEntries(CEO_INBOX_KINDS.map((kind) => [kind, 0])) as Record<CeoInboxKind, number>
  for (const item of items) counts[item.kind] += 1
  return counts
}

export function isCeoInboxDueOverdue(dueAt: string | null, nowMs: number = Date.now()): boolean {
  if (!dueAt) return false
  const ms = Date.parse(dueAt)
  return Number.isFinite(ms) && ms <= nowMs
}

/** 展示「最晚介入 / 到期」：缺失时限显示未设时限（不编造时间）。 */
export function formatCeoInboxDue(
  item: Pick<CeoInboxItem, 'dueAt' | 'dueBasis'>,
  nowMs: number = Date.now()
): string {
  if (!item.dueAt || !Number.isFinite(Date.parse(item.dueAt))) return '未设时限'
  const basis = CEO_INBOX_DUE_BASIS_LABEL[item.dueBasis] ?? '最晚介入'
  const overdue = isCeoInboxDueOverdue(item.dueAt, nowMs)
  return (overdue ? '已逾期 · ' : '') + basis + ' ' + formatWorkOrderTime(item.dueAt)
}

/** 等待时长（自最早来源发生起算）；缺失或未解析返回 null。 */
export function describeCeoInboxWaiting(
  item: Pick<CeoInboxItem, 'waitingSince'>,
  nowMs: number = Date.now()
): string | null {
  if (!item.waitingSince) return null
  const ms = Date.parse(item.waitingSince)
  if (!Number.isFinite(ms) || ms > nowMs) return null
  const diff = nowMs - ms
  if (diff < 60_000) return '等待不足 1 分钟'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return '已等待 ' + minutes + ' 分钟'
  const hours = Math.floor(diff / 3_600_000)
  if (hours < 24) return '已等待 ' + hours + ' 小时'
  const days = Math.floor(diff / 86_400_000)
  return '已等待 ' + days + ' 天'
}
