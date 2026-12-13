import { useState } from 'react'
import type { BotAction, BotMessage, Task } from '@shared/contracts'
import { ROLE_META, TASK_STATUS_META } from '@renderer/components/task-card/meta'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { parseBotRichBlocks, type ChatInlineSegment } from './chat-helpers'
import { PlanMessageCard } from './PlanMessageCard'
import {
  BotAvatar,
  KindChip,
  ReportChip,
  RetroChip,
  WithAttribution
} from './ChatMessageParts'
import { DEFAULT_BOT_NAME } from '@renderer/lib/workspace-views'

function InlineSegments({ segments }: { segments: ChatInlineSegment[] }) {
  return (
    <>
      {segments.map((segment, idx) => {
        if (segment.kind === 'bold') {
          return (
            <strong key={idx} className="font-semibold text-foreground">
              {segment.text}
            </strong>
          )
        }
        if (segment.kind === 'code') {
          return (
            <code
              key={idx}
              className="font-mono text-[11px] bg-surface border border-border text-foreground px-1 py-0.5 rounded"
            >
              {segment.text}
            </code>
          )
        }
        return <span key={idx}>{segment.text}</span>
      })}
    </>
  )
}

export function BotTextBody({ text }: { text: string }) {
  const blocks = parseBotRichBlocks(text)
  if (blocks.length === 0) return null
  return (
    <div className="space-y-1.5">
      {blocks.map((block, idx) => {
        if (block.kind === 'table') {
          return (
            <div
              key={idx}
              className="my-1.5 overflow-x-auto rounded-lg border border-border bg-card"
            >
              <table className="w-full text-xs border-collapse">
                <thead className="bg-surface border-b border-border">
                  <tr>
                    {block.headers.map((headerCells, colIdx) => (
                      <th
                        key={colIdx}
                        className="px-2.5 py-1.5 text-left font-semibold text-foreground border-r border-border last:border-r-0"
                      >
                        <InlineSegments segments={headerCells} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr
                      key={rowIdx}
                      className="border-b border-border last:border-b-0"
                    >
                      {row.map((cellSegments, colIdx) => (
                        <td
                          key={colIdx}
                          className="px-2.5 py-1.5 text-fg-subtle border-r border-border last:border-r-0 align-top"
                        >
                          <InlineSegments segments={cellSegments} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }

        if (block.kind === 'bullet') {
          return (
            <div key={idx} className="flex gap-2">
              <span className="text-fg-muted shrink-0">•</span>
              <span className="flex-1 min-w-0">
                <InlineSegments segments={block.segments} />
              </span>
            </div>
          )
        }

        return (
          <p key={idx} className="whitespace-pre-wrap">
            <InlineSegments segments={block.segments} />
          </p>
        )
      })}
    </div>
  )
}

function MessageActions({
  message,
  projectId,
  acted,
  acting
}: {
  message: BotMessage
  projectId: string
  acted: boolean
  acting: boolean
}) {
  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | null>(null)
  if (message.actions.length === 0) return null
  const hasRejectAction = message.actions.some(
    (action) => action.type === 'reject_publish' || action.type === 'reject_retro'
  )
  const hasRejectRetro = message.actions.some((action) => action.type === 'reject_retro')

  const runAction = (action: BotAction) => {
    if (action.type === 'open_task') {
      if (action.taskId) useAdeStore.getState().selectTask(action.taskId)
      return
    }
    const trimmedNote = note.trim()
    // 退回复盘必须带备注：Bot 会按备注调整复盘后重新提交
    if (action.type === 'reject_retro' && !trimmedNote) {
      setNoteError('请先填写修改备注，Bot 会按备注调整复盘')
      return
    }
    setNoteError(null)
    void useBotStore
      .getState()
      .act(projectId, message.id, action.id, trimmedNote ? trimmedNote : undefined)
  }

  return (
    <div className="space-y-1.5 pt-1.5">
      {hasRejectAction && (
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={
            hasRejectRetro
              ? '修改备注（必填，说明需要修改什么）...'
              : '驳回备注（选填，建议写明原因）...'
          }
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
        />
      )}
      {noteError && <p className="text-[11px] text-danger-fg">{noteError}</p>}
      <div className="flex items-center justify-end gap-1.5 flex-wrap">
        {message.actions.map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={acted || acting}
            onClick={() => runAction(action)}
            className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              action.recommended
                ? 'bg-primary text-primary-fg hover:opacity-90 border border-transparent'
                : 'bg-surface hover:bg-hover border border-border text-foreground'
            }`}
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function ProgressCard({ message, tasks }: { message: BotMessage; tasks: Task[] }) {
  const task = message.taskId ? tasks.find((item) => item.id === message.taskId) ?? null : null
  const statusMeta = task ? TASK_STATUS_META[task.status] : null
  return (
    <div className="rounded-xl border border-border bg-card px-3.5 py-2.5 space-y-1">
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => message.taskId && useAdeStore.getState().selectTask(message.taskId)}
          className="text-xs font-medium text-info-fg hover:underline text-left min-w-0 truncate cursor-pointer"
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
      <p className="text-xs text-fg-subtle leading-relaxed whitespace-pre-wrap">{message.text}</p>
    </div>
  )
}

/**
 * 摘要分隔行（spec §5.4）：kind = 'summary' 的消息不是一段回复，是一条细分隔行。
 * generatedBy 非空时点开能看全文；为空时这一段没有生成摘要，一行灰字如实写明原因。
 */
function SummaryRow({ message }: { message: BotMessage }) {
  if (!message.generatedBy) {
    return (
      <div
        data-testid="chat-summary-row"
        data-ok="false"
        className="flex items-center gap-3 py-0.5"
      >
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
        <span className="text-[11px] text-fg-muted text-center leading-relaxed min-w-0">
          {message.text}
        </span>
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
      </div>
    )
  }
  return (
    <details data-testid="chat-summary-row" data-ok="true" className="py-0.5">
      <summary className="flex items-center gap-3 cursor-pointer select-none text-[11px] text-fg-muted">
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
        <span className="text-center leading-relaxed min-w-0 hover:text-foreground transition-colors">
          以上对话已整理为摘要（由 {message.generatedBy} 生成）
        </span>
        <span className="h-px flex-1 bg-border shrink-0" aria-hidden="true" />
      </summary>
      <div className="mt-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg-subtle leading-relaxed whitespace-pre-wrap break-words">
        {message.text}
      </div>
    </details>
  )
}

export function ChatMessageItem({
  message,
  projectId,
  tasks,
  acted,
  acting,
  pendingToken,
  botName = DEFAULT_BOT_NAME
}: {
  message: BotMessage
  projectId: string
  tasks: Task[]
  acted: boolean
  acting: boolean
  pendingToken: string | null
  botName?: string
}) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[78%] rounded-2xl bg-user-bubble text-foreground px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap">
          {message.text}
        </div>
      </div>
    )
  }

  if (message.kind === 'summary') {
    return <SummaryRow message={message} />
  }

  if (message.kind === 'plan') {
    return (
      <WithAttribution note={message.generatedBy}>
        <article className="space-y-2 py-1">
          <div className="flex items-center gap-2">
            <BotAvatar />
            <span className="text-xs font-medium text-fg-subtle">{botName}</span>
          </div>
          <PlanMessageCard
            message={message}
            projectId={projectId}
            acted={acted}
            acting={acting}
            pendingToken={pendingToken}
          />
        </article>
      </WithAttribution>
    )
  }

  if (message.kind === 'progress') {
    return (
      <WithAttribution note={message.generatedBy}>
        <article className="space-y-2 py-1">
          <div className="flex items-center gap-2">
            <BotAvatar />
            <span className="text-xs font-medium text-fg-subtle">{botName}</span>
          </div>
          <ProgressCard message={message} tasks={tasks} />
        </article>
      </WithAttribution>
    )
  }

  const isNeedsYou = message.kind === 'needs_you'
  const isReport = message.kind === 'report'
  const isRetro = message.kind === 'retro'

  if (isNeedsYou) {
    return (
      <WithAttribution note={message.generatedBy}>
        <article className="rounded-xl border border-amber-500/35 bg-warning-surface px-3.5 py-2.5 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <BotAvatar />
            <span className="text-xs font-medium text-foreground">{botName}</span>
            <KindChip label="需要你决策" />
          </div>
          <div className="text-sm text-foreground leading-relaxed">
            <BotTextBody text={message.text} />
          </div>
          <MessageActions message={message} projectId={projectId} acted={acted} acting={acting} />
        </article>
      </WithAttribution>
    )
  }

  return (
    <WithAttribution note={message.generatedBy}>
      <article className="space-y-2 py-1">
        <div className="flex items-center gap-2 flex-wrap">
          <BotAvatar />
          <span className="text-xs font-medium text-fg-subtle">{botName}</span>
          {isReport && <ReportChip />}
          {isRetro && <RetroChip />}
        </div>
        <div className="text-sm text-foreground leading-relaxed space-y-1.5">
          <BotTextBody text={message.text} />
          <MessageActions message={message} projectId={projectId} acted={acted} acting={acting} />
        </div>
      </article>
    </WithAttribution>
  )
}
