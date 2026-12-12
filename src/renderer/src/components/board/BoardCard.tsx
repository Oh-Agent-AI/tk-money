import type { KeyboardEvent } from 'react'
import { AlertTriangle, Clock, User } from 'lucide-react'
import type { Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { ROLE_META, TASK_TYPE_LABEL } from '@renderer/components/task-card/meta'
import { PRIORITY_BADGE, formatShortTime } from './board-columns'

interface BoardCardProps {
  task: Task
  accountName: string | null
  skuCode: string | null
}

export function BoardCard({ task, accountName, skuCode }: BoardCardProps) {
  const roleMeta = ROLE_META[task.agentRole]
  const isWaiting = task.status === 'needs_you' || Boolean(task.blockedReason)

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
      className={`rounded-xl p-3 bg-slate-950/90 border transition-colors cursor-pointer select-none space-y-2 focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
        isWaiting
          ? 'border-amber-500/45 hover:border-amber-400/70'
          : 'border-slate-800/90 hover:border-indigo-500/50 hover:bg-slate-900/90'
      }`}
    >
      <div className="flex items-center gap-1 flex-wrap">
        <span
          className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${PRIORITY_BADGE[task.priority]}`}
        >
          {task.priority}
        </span>
        <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800/90 text-slate-300">
          {TASK_TYPE_LABEL[task.taskType]}
        </span>
        {task.isDemo && (
          <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
            示例
          </span>
        )}
      </div>

      <h3 className="text-xs font-semibold text-slate-100 leading-snug line-clamp-2">
        {task.title}
      </h3>

      <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
        <span className={`px-1.5 py-0.5 rounded border ${roleMeta.className}`}>
          {roleMeta.label}
        </span>
        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300 flex items-center gap-1">
          <User className="w-2.5 h-2.5 text-slate-500" />
          {task.assignee || '未分配'}
        </span>
        {accountName && (
          <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-cyan-200 truncate max-w-[140px]">
            {accountName}
          </span>
        )}
        {skuCode && (
          <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-amber-300 font-mono">
            {skuCode}
          </span>
        )}
      </div>

      {isWaiting && (
        <div className="rounded-lg bg-amber-950/45 border border-amber-500/35 px-2 py-1.5 text-[11px] text-amber-200 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          <span className="min-w-0 leading-snug">
            <span className="font-semibold text-amber-300">等待人工：</span>
            <span>{task.blockedReason || '需要人工确认或补充素材'}</span>
          </span>
        </div>
      )}

      <div className="pt-1 border-t border-slate-800/70 flex items-center justify-between gap-2">
        <span className="text-[10px] text-slate-500 font-mono flex items-center gap-1">
          <Clock className="w-3 h-3" />
          {formatShortTime(task.updatedAt)}
        </span>
      </div>
    </article>
  )
}
