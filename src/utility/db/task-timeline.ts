import type {
  TaskTimelineFilter,
  TaskTimelineItemView,
  TaskTimelinePageView
} from '../../shared/team-contracts'
import { TEAM_TIMELINE_PAGE_SIZE } from '../../shared/team-contracts'
import { parseWorkBrief } from '../../shared/work-brief'
import { matchesTaskTimelineFilter, taskAuditKind } from '../task-audit-kind'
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
  const filter: TaskTimelineFilter = options.filter &&
    ['all', 'discuss', 'changes', 'quality', 'handoff', 'brief'].includes(options.filter)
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
    if (!matchesTaskTimelineFilter(kind, filter)) continue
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
    const kind = taskAuditKind(audit.action)
    if (!matchesTaskTimelineFilter(kind, filter)) continue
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

  // V1.5 工作简报：member_work_turns 里 brief_json 非空的行成为「简报」条目，与评论、系统行按时间混排。
  // 迁移前的旧回合 brief_json 为 NULL，不产生简报条目（D4）。
  for (const row of store.db
    .prepare(
      `SELECT t.id, t.member_id, t.finished_at, t.created_at, t.brief_json, m.display_name AS member_display_name
        FROM member_work_turns t
        LEFT JOIN team_members m ON m.id = t.member_id
        WHERE t.task_id = ? AND t.brief_json IS NOT NULL
        ORDER BY t.finished_at ASC, t.created_at ASC`
    )
    .all(id) as SqlRow[]) {
    if (!matchesTaskTimelineFilter('brief', filter)) continue
    const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    items.push({
      sourceKey: `brief:${String(row.id)}`,
      kind: 'brief',
      timestamp: String(row.finished_at ?? row.created_at),
      authorLabel: row.member_display_name == null ? '成员' : String(row.member_display_name),
      authorMemberId: String(row.member_id),
      body: brief ? `工作简报：${brief.outcome}` : '工作简报',
      taskId: id,
      messageId: null,
      replyToId: null,
      originSurface: 'activity',
      sourceKind: 'member_work_brief',
      sourceId: String(row.id),
      artifactRefs: [],
      workBrief: brief
    })
  }

  // PEU-05：同一 task_id 上的成员工作回合进入任务工作记录，覆盖失败、替补接手与返工尝试。
  for (const row of store.db
    .prepare(
      `SELECT t.id, t.member_id, t.kind, t.status, t.blocker_text, t.result_summary,
              t.finished_at, t.created_at, m.display_name AS member_display_name
        FROM member_work_turns t
        LEFT JOIN team_members m ON m.id = t.member_id
        WHERE t.task_id = ? AND t.project_id = ?
        ORDER BY t.created_at ASC, t.rowid ASC`
    )
    .all(id, project) as SqlRow[]) {
    if (!matchesTaskTimelineFilter('system', filter)) continue
    const memberName = row.member_display_name == null ? '成员' : String(row.member_display_name)
    const kindLabel = String(row.kind) === 'inquiry' ? '问询' : '任务'
    const status = String(row.status)
    const statusLabel =
      status === 'failed' ? '失败' : status === 'succeeded' ? '已执行' : status === 'cancelled' ? '已取消' : status
    const blocker = row.blocker_text == null ? '' : String(row.blocker_text).trim()
    const summary = row.result_summary == null ? '' : String(row.result_summary).trim()
    const detail = blocker || summary
    items.push({
      sourceKey: `attempt:${String(row.id)}`,
      kind: 'system',
      timestamp: String(row.finished_at ?? row.created_at),
      authorLabel: memberName,
      authorMemberId: String(row.member_id),
      body: detail
        ? `${memberName} · ${kindLabel}尝试 · ${statusLabel}：${detail}`
        : `${memberName} · ${kindLabel}尝试 · ${statusLabel}`,
      taskId: id,
      messageId: null,
      replyToId: null,
      originSurface: 'activity',
      sourceKind: 'member_work_attempt',
      sourceId: String(row.id),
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
