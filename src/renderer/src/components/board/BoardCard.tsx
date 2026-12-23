import type { KeyboardEvent } from 'react'
import { AlertTriangle, Clock, User } from 'lucide-react'
import type { Task, TaskPriority } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { ROLE_META, TASK_TYPE_LABEL } from '@renderer/components/task-card/meta'
import { formatShortTime } from './board-columns'
import type { CollaborationLine } from './board-collaboration'
import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { boardWorkCountText, boardWorkReasonText } from './board-work-copy'

const CARD_PRIORITY_BADGE: Record<TaskPriority, string> = {
  P0: 'bg-danger-surface text-danger-fg border-danger-fg/30',
  P1: 'bg-warning-surface text-warning-fg border-warning-fg/30',
  P2: 'bg-surface text-fg-subtle border-border'
}

interface BoardCardProps {
  task: Task
  accountName: string | null
  skuCode: string | null
  /** 六阶段投影的卡片副标题：排队 / 检查中 / 等待处理 / 对账提示等区分（V1.5-01） */
  stageNote?: string | null
  /** needs_you、failed 恢复有效阶段后保留的关注标记 */
  attention?: boolean
  /** V1.5-02 扩展卡片协作行（主责人 / 实际 Runtime / 活跃协作者数）；boardCollaboration 开启时提供 */
  collaboration?: CollaborationLine | null
  /** D5-D 只读看板摘要：关键原因与讨论/交接计数 */
  workSummary?: TaskBoardSummaryView | null
}

export function BoardCard({
  task,
  accountName,
  skuCode,
  stageNote,
  attention,
  collaboration,
  workSummary
}: BoardCardProps) {
  const roleMeta = ROLE_META[task.agentRole]
  const isWaiting = task.status === 'needs_you' || Boolean(task.blockedReason)
  const stale = useAdeStore((s) => s.boardReadFailed[task.id])
  const workReason = stale && workSummary !== undefined
    ? '无法同步 · ' + (boardWorkReasonText(workSummary) ?? '待刷新')
    : boardWorkReasonText(workSummary)
  const workCount = boardWorkCountText(workSummary)

  const openTask = (): void => {
    useAdeStore.getState().selectTask(task.id)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      openTask()
    }
  }

  return (
    <article
      tabIndex={0}
      onClick={openTask}
      onKeyDown={handleKeyDown}
      title={task.title}
      className={`rounded-xl p-3 bg-card border transition-colors cursor-pointer select-none space-y-2 focus:outline-none focus:ring-1 focus:ring-border-hover ${
        isWaiting
          ? 'border-warning-fg/45 hover:border-warning-fg/75'
          : 'border-border hover:border-border-hover hover:bg-surface-hover'
      }`}
    >
      <div className="flex items-center gap-1 flex-wrap">
        <span
          className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md border ${CARD_PRIORITY_BADGE[task.priority]}`}
        >
          {task.priority}
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
          {TASK_TYPE_LABEL[task.taskType]}
        </span>
        {task.isDemo && (
          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-warning-surface text-warning-fg border border-warning-fg/30">
            示例
          </span>
        )}
      </div>

      <h3 className="text-xs font-semibold text-foreground leading-snug line-clamp-2">
        {task.title}
      </h3>

      {/* V1.5-02 扩展卡片第二行：主责人、实际 Runtime、活跃协作者数；缺少观测值显示未确认 */}
      {collaboration && (
        <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-fg-muted">
          <span className="inline-flex items-center gap-1 min-w-0">
            <User className="w-2.5 h-2.5 text-fg-muted shrink-0" aria-hidden="true" />
            <span className="truncate">
              主责人 {collaboration.owner ?? '未确认'}
              {collaboration.ownerUnverified ? '（待核实）' : ''}
            </span>
          </span>
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono truncate max-w-[130px]">
            Runtime {collaboration.runtimeId ?? '未确认'}
          </span>
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
            活跃协作者 {collaboration.activeCollaborators ?? '未确认'}
          </span>
        </div>
      )}

      {(!workSummary || !workReason) && (attention || stageNote) && (
        <p className="text-[10px] leading-snug flex items-start gap-1 text-fg-muted">
          {attention && (
            <span
              className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0 mt-1"
              aria-label="需要关注"
            />
          )}
          {stageNote && <span className="min-w-0 truncate">{stageNote}</span>}
        </p>
      )}

      {(workReason || workCount) && (
        <div className="space-y-0.5 text-[10px] leading-snug" data-testid={`board-work-${task.id}`}>
          {workReason && (
            <p
              className={`min-w-0 truncate ${!stale && workSummary?.primaryReason.kind === 'ready' ? 'text-fg-muted' : 'text-warning-fg'}`}
              title={workReason}
            >
              {workReason}
            </p>
          )}
          {workCount && <p className="min-w-0 truncate text-fg-subtle" title={workCount}>{workCount}</p>}
        </div>
      )}

      <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
        <span className={`px-1.5 py-0.5 rounded-md border ${roleMeta.className}`}>
          {roleMeta.label}
        </span>
        <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle flex items-center gap-1">
          <User className="w-2.5 h-2.5 text-fg-muted" />
          {task.assignee || '未分配'}
        </span>
        {accountName && (
          <span className="px-1.5 py-0.5 rounded-md bg-info-surface border border-info-fg/25 text-info-fg truncate max-w-[140px]">
            {accountName}
          </span>
        )}
        {skuCode && (
          <span className="px-1.5 py-0.5 rounded-md bg-warning-surface border border-warning-fg/25 text-warning-fg font-mono">
            {skuCode}
          </span>
        )}
      </div>

      {isWaiting && (
        <div className="rounded-lg bg-warning-surface border border-warning-fg/30 px-2 py-1.5 text-[11px] text-warning-fg flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-warning-fg shrink-0 mt-0.5" />
          <span className="min-w-0 leading-snug">
            <span className="font-semibold">等待人工：</span>
            <span>{task.blockedReason || '需要人工确认或补充素材'}</span>
          </span>
        </div>
      )}

      <div className="pt-1.5 border-t border-border flex items-center justify-between gap-2">
        <span className="text-[10px] text-fg-muted font-mono flex items-center gap-1">
          <Clock className="w-3 h-3" />
          {formatShortTime(task.updatedAt)}
        </span>
      </div>
    </article>
  )
}
