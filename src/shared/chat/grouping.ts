import type { ChatMessage } from './contracts'
import { messageBreaksSenderGroup } from './presentation'

export const SENDER_GROUP_WINDOW_MS = 5 * 60_000

export type GroupableMessage = Pick<ChatMessage, 'id' | 'author' | 'createdAt'> & {
  breaksSenderGroup: boolean
}

export type TranscriptDisplayRow<T extends GroupableMessage = GroupableMessage> =
  | { kind: 'date'; id: string; dayKey: string; label: string; createdAt: string }
  | { kind: 'unread'; id: string; beforeMessageId: string | null }
  | {
      kind: 'message'
      message: T
      continuedSender: boolean
      timeLabel: string
      fullTimestamp: string
    }

function localDateOf(iso: string): Date | null {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return new Date(ms)
}

export function localDayKey(createdAt: string): string {
  const d = localDateOf(createdAt)
  if (!d) return `invalid:${createdAt.slice(0, 10)}`
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function isSameLocalDay(a: string, b: string): boolean {
  const da = localDateOf(a)
  const db = localDateOf(b)
  if (!da || !db) return a.slice(0, 10) === b.slice(0, 10)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

export function formatMessageTime(createdAt: string): string {
  const d = localDateOf(createdAt)
  if (!d) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatDateLabel(createdAt: string, now: Date = new Date()): string {
  const d = localDateOf(createdAt)
  if (!d) return ''
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startToday - startDay) / 86_400_000)
  if (diffDays === 0) return '今天'
  if (diffDays === 1) return '昨天'
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

/**
 * 返回应在其前方插入日期分隔的消息 ID 集合（每个本地自然日第一条消息）。
 */
export function dateSeparatorIds(messages: readonly Pick<ChatMessage, 'id' | 'createdAt'>[]): Set<string> {
  const ids = new Set<string>()
  let prevDay: string | null = null
  for (const message of messages) {
    const day = localDayKey(message.createdAt)
    if (day !== prevDay) {
      ids.add(message.id)
      prevDay = day
    }
  }
  return ids
}

export function toGroupableMessage(
  message: Pick<ChatMessage, 'id' | 'author' | 'createdAt' | 'blocks'>
): GroupableMessage {
  return {
    id: message.id,
    author: message.author,
    createdAt: message.createdAt,
    breaksSenderGroup: messageBreaksSenderGroup(message)
  }
}

/**
 * separatorIds 采用与 dateSeparatorIds 相同的锚点约定：分隔线位于该 ID 消息之前。
 * unreadDividerId 既兼容「分隔线前的最后一条消息 ID」，也兼容「分隔线后的第一条消息 ID」。
 */
export function continuedSenderIds(
  messages: readonly GroupableMessage[],
  separatorIds: ReadonlySet<string>,
  unreadDividerId: string | null
): Set<string> {
  const continued = new Set<string>()
  for (let i = 1; i < messages.length; i += 1) {
    const prev = messages[i - 1]!
    const cur = messages[i]!
    if (prev.breaksSenderGroup || cur.breaksSenderGroup) continue
    if (separatorIds.has(cur.id)) continue
    if (!isSameLocalDay(prev.createdAt, cur.createdAt)) continue
    if (
      unreadDividerId !== null &&
      (unreadDividerId === prev.id || unreadDividerId === cur.id)
    ) {
      continue
    }
    if (cur.author.kind === 'system' || prev.author.kind === 'system') continue
    const prevMs = Date.parse(prev.createdAt)
    const curMs = Date.parse(cur.createdAt)
    if (!Number.isFinite(prevMs) || !Number.isFinite(curMs)) continue
    if (curMs - prevMs > SENDER_GROUP_WINDOW_MS) continue
    if (cur.author.memberId === null || prev.author.memberId === null) continue
    if (cur.author.kind !== prev.author.kind || cur.author.memberId !== prev.author.memberId) continue
    continued.add(cur.id)
  }
  return continued
}

export function buildTranscriptDisplayRows<T extends GroupableMessage>(
  messages: readonly T[],
  options: {
    unreadDividerId?: string | null
    separatorIds?: ReadonlySet<string>
    now?: Date
  } = {}
): Array<TranscriptDisplayRow<T>> {
  const explicitSeparators = options.separatorIds ?? dateSeparatorIds(messages)
  const unreadDividerId = options.unreadDividerId ?? null
  const continued = continuedSenderIds(messages, explicitSeparators, unreadDividerId)
  const rows: Array<TranscriptDisplayRow<T>> = []

  for (const message of messages) {
    if (explicitSeparators.has(message.id)) {
      rows.push({
        kind: 'date',
        id: `date:${localDayKey(message.createdAt)}:${message.id}`,
        dayKey: localDayKey(message.createdAt),
        label: formatDateLabel(message.createdAt, options.now),
        createdAt: message.createdAt
      })
    }
    if (unreadDividerId === message.id) {
      rows.push({
        kind: 'unread',
        id: `unread:before:${message.id}`,
        beforeMessageId: message.id
      })
    }
    rows.push({
      kind: 'message',
      message,
      continuedSender: continued.has(message.id),
      timeLabel: formatMessageTime(message.createdAt),
      fullTimestamp: message.createdAt
    })
  }
  return rows
}
