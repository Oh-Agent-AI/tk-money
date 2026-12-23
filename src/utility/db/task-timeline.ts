import type {
  TaskTimelineFilter,
  TaskTimelineItemView,
  TaskTimelinePageView
} from '../../shared/team-contracts'
import { TEAM_TIMELINE_PAGE_SIZE } from '../../shared/team-contracts'
import { listAuditLogs } from './analytics'
import { getTeamMessageById, listTaskMessageRows } from './team-collaboration'
import type { SqlRow } from './store-shared'
import type { AdeStore } from './store'

function encodeCursor(item: Pick<TaskTimelineItemView, 'timestamp' | 'sourceKey'>): string {
  return Buffer.from(`${item.timestamp}|${item.sourceKey}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string | null | undefined): { timestamp: string; sourceKey: string } | null {
  if (!cursor) return null
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
    const split = decoded.indexOf('|')
    if (split <= 0) return null
    return { timestamp: decoded.slice(0, split), sourceKey: decoded.slice(split + 1) }
  } catch {
    return null
  }
}

function compareTimeline(a: Pick<TaskTimelineItemView, 'timestamp' | 'sourceKey'>, b: Pick<TaskTimelineItemView, 'timestamp' | 'sourceKey'>): number {
  if (a.timestamp !== b.timestamp) return a.timestamp.localeCompare(b.timestamp)
  return a.sourceKey.localeCompare(b.sourceKey)
}

function kindFromAudit(action: string): TaskTimelineItemView['kind'] {
  if (action.includes('quality') || action.includes('review')) return 'quality'
  if (action.includes('handoff')) return 'handoff'
  if (action.includes('plan_patch') || action.includes('dependencies') || action.includes('plan')) return 'change'
  return 'system'
}

function matchesFilter(kind: TaskTimelineItemView['kind'], filter: TaskTimelineFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'discuss') return kind === 'comment' || kind === 'reply' || kind === 'ask'
  if (filter === 'changes') return kind === 'change'
  if (filter === 'quality') return kind === 'quality'
  if (filter === 'handoff') return kind === 'handoff'
  return true
}

/**
 * D5-D D5D-05：任务时间线（TASKS_TIMELINE）。
 * 统一来源：team_messages（任务评论/回复/系统事件）与 audit_logs（正式动作与质检/交接/改图系统记录）。
 * 只读、按服务端时间和 sourceKey 稳定排序；系统事件不计入讨论数。
 */
export function getTaskTimeline(
  store: AdeStore,
  projectId: string,
  taskId: string,
  options: { filter?: TaskTimelineFilter; cursor?: string | null; limit?: number } = {}
): TaskTimelinePageView {
  const project = String(projectId ?? '').trim()
  const id = String(taskId ?? '').trim()
  if (!project) throw new Error('projectId 必须是非空字符串')
  if (!id) throw new Error('taskId 必须是非空字符串')
  const task = store.getTask(id)
  if (!task || task.projectId !== project) throw new Error(`任务不存在或不属于当前项目：${id}`)
  const filter: TaskTimelineFilter = options.filter && ['all', 'discuss', 'changes', 'quality', 'handoff'].includes(options.filter)
    ? options.filter
    : 'all'
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? TEAM_TIMELINE_PAGE_SIZE)))
  const cursor = decodeCursor(options.cursor)

  const items: TaskTimelineItemView[] = []
  for (const row of listTaskMessageRows(store, project, id)) {
    const message = getTeamMessageById(store, project, String(row.id))
    if (!message || !message.body) continue
    const kind: TaskTimelineItemView['kind'] = message.sourceKind !== 'message'
      ? 'system'
      : message.mode === 'ask'
        ? 'ask'
        : message.replyToId
          ? 'reply'
          : 'comment'
    if (!matchesFilter(kind, filter)) continue
    items.push({
      sourceKey: `team:${message.id}:r${message.revision}`,
      kind,
      timestamp: message.createdAt,
      authorLabel: message.authorName,
      authorMemberId: message.authorMemberId,
      body: message.body,
      taskId: id,
      messageId: message.id,
      replyToId: message.replyToId,
      originSurface: message.originSurface,
      sourceKind: message.sourceKind,
      sourceId: message.sourceId,
      artifactRefs: message.artifactRefs
    })
  }

  for (const audit of listAuditLogs(store, project, 500, id)) {
    const kind = kindFromAudit(audit.action)
    if (!matchesFilter(kind, filter)) continue
    const body = audit.reason?.trim() || audit.action
    items.push({
      sourceKey: `audit:${audit.id}`,
      kind,
      timestamp: audit.createdAt,
      authorLabel: audit.actor === 'manager' ? '管家' : audit.actor === 'host' ? '系统' : audit.actor,
      authorMemberId: null,
      body,
      taskId: id,
      messageId: null,
      replyToId: null,
      originSurface: 'activity',
      sourceKind: audit.action,
      sourceId: audit.id,
      artifactRefs: []
    })
  }

  items.sort(compareTimeline)
  const filtered = cursor
    ? items.filter((item) => compareTimeline(item, cursor) > 0)
    : items
  const page = filtered.slice(0, limit)
  const hasMore = filtered.length > limit
  return {
    items: page,
    ...(hasMore && page.length > 0 ? { nextCursor: encodeCursor(page[page.length - 1]!) } : {}),
    hasMore
  }
}

/** 测试和内部投影用：返回某任务的全部可见消息与系统记录（无分页）。 */
export function listTaskTimelineRows(store: AdeStore, projectId: string, taskId: string): SqlRow[] {
  return listTaskMessageRows(store, projectId, taskId)
}
