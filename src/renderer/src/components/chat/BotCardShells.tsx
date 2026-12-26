import { useState } from 'react'
import type { BotAction, BotMessage, Task } from '@shared/contracts'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import { ROLE_META, TASK_STATUS_META } from '@renderer/components/task-card/meta'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { BotActionButton } from '../bot/BotActionButton'
import { ChatMarkdown } from './ChatMarkdown'
import { KindChip, ReportChip, RetroChip, WithAttribution } from './ChatMessageParts'
import { ChatCardAccent } from './ChatMessageSurface'
import { SystemNoticeLine } from './SystemNoticeLine'
import type { OpenTaskHandler } from './transcript-types'

export function BotCardActions({
  message,
  acted,
  acting,
  onOpenTask
}: {
  message: BotMessage
  acted: boolean
  acting: boolean
  onOpenTask?: OpenTaskHandler
}) {
  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | null>(null)
  if (message.actions.length === 0) return null
  const hasRejectAction = message.actions.some(
    (action) => action.type === 'reject_publish' || action.type === 'reject_retro'
  )
  const hasRejectRetro = message.actions.some((action) => action.type === 'reject_retro')
  const decisionActions = message.actions.filter((action) => action.type === 'choose_decision')
  const otherActions = message.actions.filter((action) => action.type !== 'choose_decision')
  const hasDecision = decisionActions.length > 0

  const runAction = (action: BotAction) => {
    if (action.type === 'open_task') {
      if (action.taskId) {
        if (onOpenTask) onOpenTask(action.taskId)
        else useAdeStore.getState().selectTask(action.taskId)
      }
      return
    }
    const trimmedNote = note.trim()
    if (action.type === 'reject_retro' && !trimmedNote) {
      setNoteError('请先填写修改备注，Bot 会按备注调整复盘')
      return
    }
    setNoteError(null)
    void useBotStore
      .getState()
      .act(message.projectId, message.id, action.id, trimmedNote ? trimmedNote : undefined)
  }

  return (
    <div data-testid="bot-card-actions" className="space-y-1.5 pt-1.5">
      {(hasDecision || hasRejectAction) && (
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={
            hasDecision
              ? '补充说明（选填，会随你的选择一起记录）...'
              : hasRejectRetro
                ? '修改备注（必填，说明需要修改什么）...'
                : '驳回备注（选填，建议写明原因）...'
          }
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
        />
      )}
      {noteError && <p className="text-[11px] text-danger-fg">{noteError}</p>}
      {hasDecision && (
        <div className="space-y-1.5" data-testid="decision-options">
          {decisionActions.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={acted || acting}
              onClick={() => runAction(action)}
              data-bot-action={action.type}
              data-decision-key={action.decisionKey ?? undefined}
              className={`w-full text-left rounded-lg border p-2.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                action.recommended
                  ? 'border-primary/50 bg-primary/5 hover:bg-primary/10'
                  : 'border-border bg-surface/60 hover:bg-hover'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">{action.label}</span>
                {action.recommended && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-md border border-border bg-selected text-fg-subtle shrink-0">
                    推荐
                  </span>
                )}
              </div>
              {action.decisionDetail && (
                <p className="mt-1 text-[11px] text-fg-subtle leading-snug">{action.decisionDetail}</p>
              )}
            </button>
          ))}
        </div>
      )}
      {otherActions.length > 0 && (
        <div className="flex items-center justify-end gap-1.5 flex-wrap">
          {otherActions.map((action) => (
            <BotActionButton
              key={action.id}
              action={action}
              disabled={acted || acting}
              onClick={() => runAction(action)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function BusinessApprovalCard({
  message,
  acted,
  acting,
  onOpenTask
}: {
  message: BotMessage
  acted: boolean
  acting: boolean
  onOpenTask?: OpenTaskHandler
}) {
  const isDecision = message.actions.some((action) => action.type === 'choose_decision')
  const decisionLines = isDecision ? message.text.split('\n') : []
  const decisionTitle = isDecision ? (decisionLines[0] ?? '').trim() : ''
  const decisionBody = isDecision ? decisionLines.slice(1).join('\n').trim() : ''
  return (
    <WithAttribution note={message.generatedBy}>
      <article
        data-testid="business-approval-card"
        className="relative overflow-hidden space-y-2 rounded-xl border border-chat-card-border bg-chat-card py-2.5 pr-3.5 pl-4"
      >
        <ChatCardAccent tone="warning" />
        <div className="flex items-center gap-2 flex-wrap">
          <KindChip label="需要你决策" />
          {acted && <span className="text-[11px] text-fg-muted">已处理</span>}
        </div>
        {isDecision && decisionTitle ? (
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground leading-snug">{decisionTitle}</h3>
            {decisionBody && (
              <ChatMarkdown text={decisionBody} className="text-xs text-fg-subtle leading-relaxed" />
            )}
          </div>
        ) : (
          <div className="text-sm text-foreground leading-relaxed">
            <ChatMarkdown text={message.text} />
          </div>
        )}
        <BotCardActions message={message} acted={acted} acting={acting} onOpenTask={onOpenTask} />
      </article>
    </WithAttribution>
  )
}

export function ProgressCardView({
  message,
  tasks = [],
  onOpenTask
}: {
  message: BotMessage
  tasks?: readonly Task[]
  onOpenTask?: OpenTaskHandler
}) {
  const task = message.taskId ? tasks.find((item) => item.id === message.taskId) ?? null : null
  const statusMeta = task ? TASK_STATUS_META[task.status] : null
  return (
    <WithAttribution note={message.generatedBy}>
      <div className="relative overflow-hidden space-y-1.5 rounded-xl border border-chat-card-border bg-chat-card py-2.5 pr-3.5 pl-4" data-testid="progress-card">
        <ChatCardAccent tone="info" />
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => {
              if (!message.taskId) return
              if (onOpenTask) onOpenTask(message.taskId)
              else useAdeStore.getState().selectTask(message.taskId)
            }}
            disabled={!message.taskId}
            className="text-xs font-medium text-info-fg hover:underline text-left min-w-0 truncate cursor-pointer disabled:cursor-default"
            title={task?.title ?? message.taskId ?? undefined}
          >
            {task?.title ?? '任务进展'}
          </button>
          {statusMeta && (
            <span className={`text-[10px] px-1.5 py-0.5 rounded-md border shrink-0 ${statusMeta.badgeClass}`}>
              {statusMeta.label}
            </span>
          )}
          {task && (
            <span className={`text-[10px] px-1.5 py-0.5 rounded-md border shrink-0 ${ROLE_META[task.agentRole].className}`}>
              {ROLE_META[task.agentRole].label}
            </span>
          )}
        </div>
        <ChatMarkdown text={message.text} className="text-xs text-fg-subtle leading-relaxed" />
      </div>
    </WithAttribution>
  )
}

export function DocumentBotCard({
  message,
  variant,
  acted,
  acting,
  onOpenTask
}: {
  message: BotMessage
  variant: 'report' | 'retrospective'
  acted: boolean
  acting: boolean
  onOpenTask?: OpenTaskHandler
}) {
  return (
    <WithAttribution note={message.generatedBy}>
      <div className="chat-body space-y-1.5 text-chat-foreground-strong" data-testid={`bot-${variant}-block`}>
        <div className="flex items-center gap-2">
          {variant === 'report' ? <ReportChip /> : <RetroChip />}
        </div>
        <ChatMarkdown text={message.text} />
        <BotCardActions message={message} acted={acted} acting={acting} onOpenTask={onOpenTask} />
      </div>
    </WithAttribution>
  )
}

export function HandoffCardShell({ handoff }: { handoff: TaskHandoffRecordView }) {
  return (
    <div
      data-testid="handoff-card"
      className="relative overflow-hidden space-y-1.5 rounded-xl border border-chat-card-border bg-chat-card py-2.5 pr-3.5 pl-4 text-xs"
    >
      <ChatCardAccent tone="neutral" />
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-foreground">工作交接</span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded border ${
          handoff.status === 'current'
            ? 'bg-info-surface text-info-fg border-info-fg/30'
            : 'bg-surface text-fg-muted border-border'
        }`}>
          {handoff.status === 'current' ? '当前交接' : '历史交接'}
        </span>
        <span className="ml-auto text-[10px] text-fg-muted font-mono">分派 v{handoff.assignmentVersion}</span>
      </div>
      <p className="text-[11px] text-fg-subtle">
        前任 {handoff.previousAssignee || '未指派'}
        {handoff.candidateVersionNo != null ? ` · 候选产物 v${handoff.candidateVersionNo}` : ''}
        {` · 已完成 ${handoff.completed.length} 项 · 待处理 ${handoff.remaining.length} 项`}
      </p>
      {handoff.invalidReason && (
        <p className="text-[11px] text-warning-fg">{handoff.invalidReason}</p>
      )}
      {handoff.nextSteps.slice(0, 3).map((step, index) => (
        <p key={`${step.sourceRef}-${index}`} className="text-[11px] text-fg-muted leading-snug">
          {index + 1}. {step.kind === 'formal' ? '正式要求' : '建议'}：{step.label}
        </p>
      ))}
    </div>
  )
}

export function MissingLinkedRecordLine({ text }: { text: string }) {
  return <SystemNoticeLine text={text} />
}
