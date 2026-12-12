import type { Task, TaskPriority, TaskStatus } from '@shared/contracts'

export type BoardColumnId = 'todo' | 'in_progress' | 'review' | 'done'

export interface BoardColumn {
  id: BoardColumnId
  title: string
  statuses: TaskStatus[]
  dotClass: string
  headerAccent: string
  emptyText: string
  hint?: string
}

export const BOARD_COLUMNS: BoardColumn[] = [
  {
    id: 'todo',
    title: '待开始',
    statuses: ['todo'],
    dotClass: 'bg-slate-400',
    headerAccent: 'border-slate-700/80',
    emptyText: '暂无待开始任务'
  },
  {
    id: 'in_progress',
    title: '进行中',
    statuses: ['running', 'needs_you'],
    dotClass: 'bg-sky-400',
    headerAccent: 'border-sky-500/40',
    emptyText: '暂无进行中或等待人工任务',
    hint: '含等待人工'
  },
  {
    id: 'review',
    title: '待验收',
    statuses: ['review'],
    dotClass: 'bg-violet-400',
    headerAccent: 'border-violet-500/40',
    emptyText: '暂无待验收任务'
  },
  {
    id: 'done',
    title: '已完成',
    statuses: ['done'],
    dotClass: 'bg-emerald-400',
    headerAccent: 'border-emerald-500/40',
    emptyText: '暂无已完成任务'
  }
]

const PRIORITY_RANK: Record<TaskPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2
}

export const PRIORITY_BADGE: Record<TaskPriority, string> = {
  P0: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
  P1: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  P2: 'bg-slate-800 text-slate-300 border-slate-700'
}

export function sortBoardTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    if (pDiff !== 0) return pDiff
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

export function matchesBoardFilters(
  task: Task,
  filterAccountId: string,
  filterAssignee: string
): boolean {
  if (filterAccountId !== 'all') {
    if (filterAccountId === 'unassigned') {
      if (task.accountTrackId !== null) return false
    } else if (task.accountTrackId !== filterAccountId) {
      return false
    }
  }
  if (filterAssignee !== 'all' && task.assignee !== filterAssignee) return false
  return true
}

export function collectAssignees(tasks: Task[]): string[] {
  const set = new Set<string>()
  for (const task of tasks) {
    const name = task.assignee?.trim()
    if (name) set.add(name)
  }
  return Array.from(set).sort()
}

export function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}
