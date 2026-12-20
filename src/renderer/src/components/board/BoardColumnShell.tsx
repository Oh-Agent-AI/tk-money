import type { ReactNode } from 'react'
import type { Task } from '@shared/contracts'

interface BoardColumnShellProps {
  title: string
  dotClass: string
  headerAccent: string
  emptyText: string
  hint?: string
  tasks: Task[]
  children: ReactNode
}

export function BoardColumnShell({
  title,
  dotClass,
  headerAccent,
  emptyText,
  hint,
  tasks,
  children
}: BoardColumnShellProps) {
  const resolvedHeaderAccent = headerAccent === 'border-slate-700/80' ? 'border-border' : headerAccent

  return (
    <section className="rounded-2xl border border-border bg-surface flex flex-col min-h-[380px]">
      <div
        className={`px-3.5 py-2.5 border-b ${resolvedHeaderAccent} shrink-0 space-y-1`}
        title={hint}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} />
            <h2 className="text-xs font-semibold text-foreground whitespace-nowrap shrink-0">{title}</h2>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-card text-fg-subtle border border-border shrink-0">
            {tasks.length}
          </span>
        </div>
        {hint && (
          <p className="text-[10px] text-fg-muted leading-tight truncate">{hint}</p>
        )}
      </div>
      <div className="p-2.5 space-y-2.5 flex-1 overflow-y-auto">
        {tasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-8 px-3 text-center text-[11px] text-fg-muted">
            {emptyText}
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  )
}
