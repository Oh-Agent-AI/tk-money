import { useState } from 'react'
import type { BotAction, BotMessage, Task } from '@shared/contracts'
import { ROLE_META, TASK_STATUS_META } from '@renderer/components/task-card/meta'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { isFallbackNoticeMessage, parseBotText, type ChatInlineSegment } from './chat-helpers'
import { PlanMessageCard } from './PlanMessageCard'
import {
  BotAvatar,
  FallbackNoticeLine,
  KindChip,
  ReportChip,
  RetroChip,
  WithAttribution
} from './ChatMessageParts'

function InlineSegments({ segments }: { segments: ChatInlineSegment[] }) {
  return (
    <>
      {segments.map((segment, idx) => {
        if (segment.kind === 'bold') {
          return (
            <strong key={idx} className="font-semibold text-slate-100">
              {segment.text}
            </strong>
          )
        }
        if (segment.kind === 'code') {
          return (
            <code
              key={idx}
              className="font-mono text-[11px] bg-slate-800/80 text-amber-200 px-1 py-0.5 rounded"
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
  const blocks = parseBotText(text)
  if (blocks.length === 0) return null
  return (
    <div className="space-y-1">
      {blocks.map((block, idx) =>
        block.kind === 'bullet' ? (
          <div key={idx} className="flex gap-1.5">
            <span className="text-indigo-400 shrink-0">•</span>
            <span className="flex-1 min-w-0">
              <InlineSegments segments={block.segments} />
            </span>
          </div>
        ) : (
          <p key={idx} className="whitespace-pre-wrap">
            <InlineSegments segments={block.segments} />
          </p>
        )
      )}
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
    <div className="space-y-1.5 pt-1">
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
          className="w-full rounded-lg bg-slate-950 border border-slate-800 focus:border-amber-500/60 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
      )}
      {noteError && <p className="text-[11px] text-rose-300">{noteError}</p>}
      <div className="flex items-center justify-end gap-1.5 flex-wrap">
        {message.actions.map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={acted || acting}
            onClick={() => runAction(action)}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              action.recommended
                ? 'bg-indigo-600 hover:bg-indigo-500 text-white border border-transparent'
                : 'bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200'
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
    <div className="max-w-[86%] rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-2 space-y-1">
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => message.taskId && useAdeStore.getState().selectTask(message.taskId)}
          className="text-xs font-medium text-sky-300 hover:text-sky-200 hover:underline text-left min-w-0 truncate cursor-pointer"
          title={task?.title ?? message.taskId ?? undefined}
        >
          {task?.title ?? '任务进展'}
        </button>
        {statusMeta && (
          <span className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${statusMeta.badgeClass}`}>
            {statusMeta.label}
          </span>
        )}
        {task && (
          <span className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${ROLE_META[task.agentRole].className}`}>
            {ROLE_META[task.agentRole].label}
          </span>
        )}
      </div>
      <p className="text-[11px] text-slate-300 leading-relaxed whitespace-pre-wrap">{message.text}</p>
    </div>
  )
}

export function ChatMessageItem({
  message,
  projectId,
  tasks,
  acted,
  acting,
  pendingToken
}: {
  message: BotMessage
  projectId: string
  tasks: Task[]
  acted: boolean
  acting: boolean
  pendingToken: string | null
}) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[78%] rounded-2xl rounded-br-sm bg-indigo-600/90 text-white px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap">
          {message.text}
        </div>
      </div>
    )
  }

  // 外部 Agent 没响应、已按内置规则处理的说明（spec §6.6）：一行灰色小字，不要头像、不要大气泡
  if (isFallbackNoticeMessage(message)) {
    return <FallbackNoticeLine message={message} />
  }

  if (message.kind === 'plan') {
    return (
      <WithAttribution note={message.generatedBy}>
        <div className="flex gap-2">
          <BotAvatar />
          <PlanMessageCard
            message={message}
            projectId={projectId}
            acted={acted}
            acting={acting}
            pendingToken={pendingToken}
          />
        </div>
      </WithAttribution>
    )
  }

  if (message.kind === 'progress') {
    return (
      <WithAttribution note={message.generatedBy}>
        <div className="flex gap-2">
          <BotAvatar />
          <ProgressCard message={message} tasks={tasks} />
        </div>
      </WithAttribution>
    )
  }

  const isNeedsYou = message.kind === 'needs_you'
  const isReport = message.kind === 'report'
  const isRetro = message.kind === 'retro'
  return (
    <WithAttribution note={message.generatedBy}>
      <div className="flex gap-2">
        <BotAvatar />
        <div
          className={`max-w-[86%] rounded-2xl rounded-bl-sm border px-3.5 py-2 space-y-1.5 ${
            isNeedsYou
              ? 'border-amber-500/30 bg-amber-950/15'
              : 'border-slate-800 bg-slate-900 text-slate-200'
          }`}
        >
          {(isNeedsYou || isReport || isRetro) && (
            <div className="flex items-center gap-1.5">
              {isNeedsYou ? <KindChip label="需要你决策" /> : isReport ? <ReportChip /> : <RetroChip />}
            </div>
          )}
          <div className="text-sm leading-relaxed">
            <BotTextBody text={message.text} />
          </div>
          <MessageActions message={message} projectId={projectId} acted={acted} acting={acting} />
        </div>
      </div>
    </WithAttribution>
  )
}
