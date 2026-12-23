import type { TaskStatus } from './contracts'

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  todo: '待开始',
  running: '进行中',
  review: '待验收',
  done: '已完成',
  needs_you: '待人工处理',
  failed: '失败',
  cancelled: '已取消'
}

export function taskStatusLabel(status: TaskStatus): string {
  return TASK_STATUS_LABELS[status] ?? status
}
