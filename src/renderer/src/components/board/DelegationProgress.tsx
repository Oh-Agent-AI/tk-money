import { CheckCircle2, Clock3, CircleAlert } from 'lucide-react'
import type { Task } from '@shared/contracts'
import type { TeamMemberView } from '@shared/team-contracts'
import type { Attempt } from '@shared/chat/request-progress'
import { useI18n } from '../../i18n/I18nProvider'
import { buildMemberChatTargetFromMember } from '@renderer/store/conversation-quote'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

export function DelegationProgress({ steps, members, task, onTask }: {
  steps: Attempt[]
  members: readonly TeamMemberView[]
  task?: Task
  onTask: (id: string) => void
}) {
  const { t } = useI18n()
  const current = steps.at(-1)!
  const delivered = current.status === 'succeeded' && current.hasResult
  const pending = current.status === 'queued' || current.status === 'running'
  const Icon = delivered ? CheckCircle2 : pending ? Clock3 : CircleAlert
  const elapsed = current.finishedAt && (Date.parse(current.finishedAt) - Date.parse(steps[0].createdAt)) / 1000
  const status = (step: Attempt) => {
    if (step.status === 'succeeded') {
      if (step.taskId) return t('chat.progress.executed')
      return t(step.hasResult ? 'chat.progress.delivered' : 'chat.progress.uncertain')
    }
    return t(['failed', 'running', 'cancelled', 'queued'].includes(step.status)
      ? 'chat.progress.' + step.status : 'chat.progress.uncertain')
  }
  const showAttempt = (step: Attempt) => {
    const member = members.find(m => m.kind === 'agent' && m.id === step.memberId)
    if (!member) return <span key={step.id}>{t('chat.progress.unavailable')} · {status(step)}</span>
    return (
      <button key={step.id} type="button" data-testid="open-delegated-work"
        className="flex min-w-0 items-center gap-2 text-left hover:underline cursor-pointer"
        onClick={() => useUiShellStore.getState().openMemberChat({
          ...buildMemberChatTargetFromMember(member), workTurnId: step.id
        })}>
        <span className="truncate">{member.displayName} · {status(step)}</span>
        <span className="shrink-0 text-info-fg">{t('chat.progress.open')}</span>
      </button>
    )
  }
  return (
    <section data-testid="delegation-progress" className="mt-1.5 max-w-lg rounded-lg border border-border bg-surface/60 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2" aria-live="polite">
        <Icon className={`size-3.5 ${delivered ? 'text-success-fg' : pending ? 'text-info-fg' : 'text-warning-fg'}`} />
        {showAttempt(current)}
        {typeof elapsed === 'number' && elapsed >= 0 && <span className="ml-auto text-fg-muted">
          {t({ id: 'chat.progress.elapsed', values: { seconds: Math.round(elapsed) } })}
        </span>}
      </div>
      {task ? (
        <button type="button" className="mt-1 text-info-fg cursor-pointer hover:underline" onClick={() => onTask(task.id)}>
          {t(task.status === 'review' ? 'chat.progress.review' : task.status === 'done' ? 'chat.progress.done' : 'chat.progress.task')} · {task.title}
        </button>
      ) : (
        <button
          type="button"
          data-testid="open-delegation-board"
          className="mt-1 text-info-fg cursor-pointer hover:underline"
          onClick={() => useUiShellStore.getState().openProjectBoard('delegations')}
        >
          在看板查看委派
        </button>
      )}
      {steps.length > 1 && <details className="mt-1.5 border-t border-border pt-1.5 text-fg-muted">
        <summary className="cursor-pointer">{t(delivered ? 'chat.progress.recovered' : 'chat.progress.history')}</summary>
        <div className="mt-1 space-y-1">{steps.slice(0, -1).map(showAttempt)}</div>
      </details>}
    </section>
  )
}
