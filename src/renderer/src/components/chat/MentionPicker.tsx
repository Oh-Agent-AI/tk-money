import type { TeamMemberView } from '@shared/team-contracts'
import { memberKindLabel } from '../member/member-profile-helpers'
import { filterMentionCandidates } from './mention-query'

export interface MentionTaskCandidate {
  id: string
  title: string
}

export function MentionPicker({
  candidates,
  query,
  selectedIds,
  onPick,
  taskCandidates,
  activeTaskId,
  onPickTask
}: {
  candidates: readonly TeamMemberView[]
  query: string
  selectedIds: readonly string[]
  onPick: (member: TeamMemberView) => void
  /** 审查修正：关联任务统一经 @ 选择器（独立「+ 关联任务」入口已移除） */
  taskCandidates?: readonly MentionTaskCandidate[]
  activeTaskId?: string | null
  onPickTask?: (task: MentionTaskCandidate | null) => void
}) {
  const filtered = filterMentionCandidates(candidates, query)
  const filteredTasks = (taskCandidates ?? []).filter((task) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return task.title.toLowerCase().includes(needle)
  })
  const showTasks = Boolean(onPickTask) && (filteredTasks.length > 0 || Boolean(activeTaskId))
  return (
    <div
      data-testid="team-mention-menu"
      role="listbox"
      aria-label="选择要点名的成员或要关联的任务"
      className="max-h-[45vh] overflow-y-auto rounded-xl border border-border bg-panel p-1.5 shadow-lg"
    >
      {filtered.length === 0 && !showTasks ? (
        <p className="px-2 py-1.5 text-[11px] text-fg-muted">没有匹配的成员</p>
      ) : (
        <>
        {filtered.map((member) => {
          const selected =
            member.kind === 'manager'
              ? selectedIds.length === 0
              : selectedIds.includes(member.id)
          return (
            <button
              key={member.id}
              type="button"
              role="option"
              aria-selected={selected}
              data-testid={`team-mention-option-${member.id}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(member)}
              className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-xs focus-visible:outline-2 focus-visible:outline-chat-focus-ring ${
                selected ? 'bg-selected text-foreground' : 'text-fg-subtle hover:bg-hover'
              }`}
            >
              <span className="min-w-0 truncate text-foreground">{member.displayName}</span>
              <span className="shrink-0 text-[11px] text-fg-muted">{memberKindLabel(member)}</span>
            </button>
          )
        })}
        {showTasks && (
          <>
            <p className="px-2 pt-1.5 pb-1 text-[10px] font-medium text-fg-muted">关联任务</p>
            {activeTaskId ? (
              <button
                key="task-none"
                type="button"
                role="option"
                aria-selected={false}
                data-testid="team-mention-option-task-none"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onPickTask?.(null)}
                className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-xs text-fg-muted hover:bg-hover"
              >
                <span className="min-w-0 truncate">不关联任务</span>
              </button>
            ) : null}
            {filteredTasks.map((task) => {
              const selected = activeTaskId === task.id
              return (
                <button
                  key={task.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid={`team-mention-option-task-${task.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onPickTask?.(task)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-xs focus-visible:outline-2 focus-visible:outline-info-fg ${
                    selected ? 'bg-selected text-foreground' : 'text-fg-subtle hover:bg-hover'
                  }`}
                >
                  <span className="min-w-0 truncate text-foreground">{task.title}</span>
                  <span className="shrink-0 text-[11px] text-fg-muted">任务</span>
                </button>
              )
            })}
          </>
        )}
        </>
      )}
    </div>
  )
}
