/**
 * TK-Money V1.4 R4 M6-C（PM-19 首个切片）：CEO 收件箱纯聚合。
 *
 * 输入是「候选来源」（每条来自既有 work order 读模型 / blocker / manager 事件），
 * 这里只做与数据库无关的事情：按 kind+orderId+reasonCode+sourceVersion 去重合并、
 * 汇总 dueAt、判定 overdue、按最晚介入时间排序、按 kind / 未读过滤与计数。
 * 不读库、不写库、不访问 DOM；已读状态由调用方以 readState 传入。
 */
import {
  CEO_INBOX_KINDS,
  isCeoInboxKind,
  type CeoInboxActionTarget,
  type CeoInboxCounts,
  type CeoInboxDueBasis,
  type CeoInboxFocusKind,
  type CeoInboxItem,
  type CeoInboxKind,
  type CeoInboxSource,
  type CeoInboxView
} from '../shared/work-order-inbox-contracts'

/** 一条来源候选：由 db 层从既有事实生成，尚未去重合并。 */
export interface CeoInboxCandidate {
  kind: CeoInboxKind
  projectId: string
  orderId: string
  title: string
  reason: string
  reasonCode: string
  owner: string
  dueAt: string | null
  dueBasis: CeoInboxDueBasis
  sourceVersion: string
  actionTarget: CeoInboxActionTarget
  source: CeoInboxSource
  nextCheckAt?: string | null
}

export type CeoInboxReadState = Readonly<Record<string, string>>

export interface CeoInboxAggregateOptions {
  now?: string
  readState?: CeoInboxReadState
  kind?: CeoInboxKind | readonly CeoInboxKind[]
  unreadOnly?: boolean
}

const KIND_RANK: Record<CeoInboxKind, number> = {
  decision: 0,
  blocker: 1,
  clarification: 2,
  acceptance: 3,
  risk: 4
}

function parseMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** 稳定去重键。相同 key 的来源候选在 aggregateCeoInbox 里合并为一个条目。 */
export function ceoInboxItemId(input: {
  kind: CeoInboxKind
  orderId: string
  reasonCode: string
  sourceVersion: string
}): string {
  return ['ceo-inbox', input.orderId, input.kind, input.reasonCode, input.sourceVersion].join('|')
}

function normalizeKindFilter(
  kind: CeoInboxKind | readonly CeoInboxKind[] | undefined
): Set<CeoInboxKind> | null {
  if (kind === undefined) return null
  const values = Array.isArray(kind) ? kind : [kind as CeoInboxKind]
  const out = new Set<CeoInboxKind>()
  for (const value of values) {
    if (!isCeoInboxKind(value)) {
      throw new Error('kind 必须是 ' + CEO_INBOX_KINDS.join(' / ') + ' 之一')
    }
    out.add(value)
  }
  return out
}

function mergeSource(list: CeoInboxSource[], incoming: CeoInboxSource): void {
  const key = incoming.kind + '|' + incoming.id
  const index = list.findIndex((item) => item.kind + '|' + item.id === key)
  if (index < 0) {
    list.push({ ...incoming, sourceEventIds: [...incoming.sourceEventIds] })
    return
  }
  const previous = list[index]
  const sourceEventIds = [...previous.sourceEventIds]
  for (const eventId of incoming.sourceEventIds) {
    if (!sourceEventIds.includes(eventId)) sourceEventIds.push(eventId)
  }
  list[index] = {
    ...previous,
    sourceEventIds,
    sourceVersion: previous.sourceVersion ?? incoming.sourceVersion,
    occurredAt: previous.occurredAt ?? incoming.occurredAt,
    detail: previous.detail ?? incoming.detail,
    label: previous.label || incoming.label
  }
}

function compareItems(a: CeoInboxItem, b: CeoInboxItem): number {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1
  const aMs = parseMs(a.dueAt)
  const bMs = parseMs(b.dueAt)
  if (aMs !== null && bMs !== null && aMs !== bMs) return aMs - bMs
  if (aMs !== null && bMs === null) return -1
  if (aMs === null && bMs !== null) return 1
  const kind = KIND_RANK[a.kind] - KIND_RANK[b.kind]
  if (kind !== 0) return kind
  const title = a.title.localeCompare(b.title, 'zh-CN')
  if (title !== 0) return title
  return a.id.localeCompare(b.id)
}

/** 过期优先（最早已逾期在前），其次未到期（最早到期在前），缺失时限后置。 */
export function sortCeoInboxItems(items: readonly CeoInboxItem[]): CeoInboxItem[] {
  return [...items].sort(compareItems)
}

export interface CeoInboxFilter {
  kind?: CeoInboxKind | readonly CeoInboxKind[]
  unreadOnly?: boolean
}

export function filterCeoInboxItems(
  items: readonly CeoInboxItem[],
  filter: CeoInboxFilter = {}
): CeoInboxItem[] {
  const kinds = normalizeKindFilter(filter.kind)
  const out: CeoInboxItem[] = []
  for (const item of items) {
    if (kinds && !kinds.has(item.kind)) continue
    if (filter.unreadOnly === true && item.read) continue
    out.push(item)
  }
  return out
}

export function summarizeCeoInbox(items: readonly CeoInboxItem[]): CeoInboxCounts {
  const byKind = Object.fromEntries(CEO_INBOX_KINDS.map((kind) => [kind, 0])) as Record<
    CeoInboxKind,
    number
  >
  let unread = 0
  let overdue = 0
  for (const item of items) {
    byKind[item.kind] += 1
    if (!item.read) unread += 1
    if (item.overdue) overdue += 1
  }
  return { total: items.length, unread, overdue, byKind }
}

/**
 * 去重合并 + 排序 + 过滤。
 * - 合并键 = ceoInboxItemId(candidate)：同 kind / 工单 / reasonCode / sourceVersion 才合并，
 *   合并后保留 sources 列表（同来源 kind+id 的 sourceEventIds 取并集）与最早可用的 dueAt。
 * - 缺失或不可解析的 dueAt 一律视为 null，dueBasis 改为 none；不推断时间。
 * - 已读只影响 read / readAt（由 readState 覆盖），不影响 status（恒为 unresolved）。
 */
export function aggregateCeoInbox(
  candidates: readonly CeoInboxCandidate[],
  options: CeoInboxAggregateOptions = {}
): CeoInboxItem[] {
  const now = options.now ?? new Date().toISOString()
  const nowMs = parseMs(now)
  if (nowMs === null) throw new Error('now 必须是可解析的时间')
  const readState = options.readState ?? {}
  const kinds = normalizeKindFilter(options.kind)

  const groups = new Map<string, CeoInboxCandidate[]>()
  for (const candidate of candidates) {
    const id = ceoInboxItemId(candidate)
    const group = groups.get(id)
    if (group) group.push(candidate)
    else groups.set(id, [candidate])
  }

  const items: CeoInboxItem[] = []
  for (const [id, group] of groups) {
    const first = group[0]
    if (!first) continue

    let dueAt: string | null = null
    let dueMs: number | null = null
    let dueBasis: CeoInboxDueBasis = 'none'
    for (const candidate of group) {
      const ms = parseMs(candidate.dueAt)
      if (ms === null) continue
      if (dueMs === null || ms < dueMs) {
        dueMs = ms
        dueAt = candidate.dueAt as string
        dueBasis = candidate.dueBasis === 'none' ? 'none' : candidate.dueBasis
      }
    }

    const reasons: string[] = []
    for (const candidate of group) {
      const reason = candidate.reason.trim()
      if (reason && !reasons.includes(reason)) reasons.push(reason)
    }

    const sources: CeoInboxSource[] = []
    for (const candidate of group) mergeSource(sources, candidate.source)

    let waitingSince: string | null = null
    let waitingMs: number | null = null
    for (const source of sources) {
      const ms = parseMs(source.occurredAt)
      if (ms === null) continue
      if (waitingMs === null || ms < waitingMs) {
        waitingMs = ms
        waitingSince = source.occurredAt
      }
    }

    let nextCheckMs: number | null = null
    let nextCheckAt: string | null = null
    for (const candidate of group) {
      const ms = parseMs(candidate.nextCheckAt)
      if (ms === null) continue
      if (nextCheckMs === null || ms < nextCheckMs) {
        nextCheckMs = ms
        nextCheckAt = candidate.nextCheckAt as string
      }
    }

    const focusKeys = new Set<string>()
    let focusKind: CeoInboxFocusKind | null = first.actionTarget.focusKind
    let focusId: string | null = first.actionTarget.focusId
    let directAction: CeoInboxActionTarget['directAction'] = null
    for (const candidate of group) {
      const target = candidate.actionTarget
      focusKeys.add((target.focusKind ?? '') + '|' + (target.focusId ?? ''))
      if (directAction === null && target.directAction !== null) directAction = target.directAction
    }
    if (focusKeys.size !== 1) {
      focusKind = null
      focusId = null
    }

    const owner = group.find((candidate) => candidate.owner.trim() !== '')?.owner ?? first.owner
    const storedReadAt = readState[id]
    const readAt = typeof storedReadAt === 'string' && storedReadAt.trim() !== '' ? storedReadAt : null

    const item: CeoInboxItem = {
      id,
      kind: first.kind,
      projectId: first.projectId,
      orderId: first.orderId,
      title: first.title,
      reason: reasons.join('；') ,
      reasonCode: first.reasonCode,
      owner,
      dueAt,
      dueBasis,
      sourceVersion: first.sourceVersion,
      status: 'unresolved',
      actionTarget: { view: 'work_order_detail', orderId: first.orderId, focusKind, focusId, directAction },
      sources,
      overdue: dueMs !== null && dueMs <= nowMs,
      read: readAt !== null,
      readAt,
      nextCheckAt,
      waitingSince
    }
    if (kinds && !kinds.has(item.kind)) continue
    if (options.unreadOnly === true && item.read) continue
    items.push(item)
  }

  return sortCeoInboxItems(items)
}

export function buildCeoInboxView(
  projectId: string,
  items: readonly CeoInboxItem[],
  generatedAt: string
): CeoInboxView {
  const sorted = sortCeoInboxItems(items)
  return { projectId, generatedAt, items: sorted, counts: summarizeCeoInbox(sorted) }
}
