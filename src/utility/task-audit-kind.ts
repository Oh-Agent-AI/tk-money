import type { TaskTimelineFilter, TaskTimelineItemView } from '../shared/team-contracts'

const CHANGE_ACTIONS = new Set([
  'task.transition',
  'task.updated'
])

const QUALITY_REPORT_ACTIONS = new Set([
  'task.quality_review',
  'task.review_approved',
  'task.review_rejected'
])

export function taskAuditKind(action: string): TaskTimelineItemView['kind'] {
  const code = action.trim()
  if (QUALITY_REPORT_ACTIONS.has(code)) return 'quality'
  if (CHANGE_ACTIONS.has(code)) return 'change'
  if (/(?:^|[._])plan_patch(?:[._]|$)/.test(code)) return 'change'
  if (/(?:^|[._])dependencies(?:[._]|$)/.test(code)) return 'change'
  if (/(?:^|[._])handoff(?:[._]|$)/.test(code)) return 'handoff'
  if (code === 'manager.task_reassigned' || code === 'team_member.task_assigned') return 'handoff'
  return 'system'
}

export function matchesTaskTimelineFilter(kind: TaskTimelineItemView['kind'], filter: TaskTimelineFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'discuss') return kind === 'comment' || kind === 'reply' || kind === 'ask'
  if (filter === 'changes') return kind === 'change'
  if (filter === 'quality') return kind === 'quality'
  if (filter === 'handoff') return kind === 'handoff'
  if (filter === 'brief') return kind === 'brief'
  return true
}
