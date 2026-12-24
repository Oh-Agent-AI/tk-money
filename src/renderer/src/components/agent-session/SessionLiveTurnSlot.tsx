import { useEffect, useState } from 'react'
import { CircleAlert, Info, Loader2 } from 'lucide-react'
import type { AgentSessionStage } from '@shared/contracts'
import { stageText } from '@renderer/store/live-turn'
import { ChatMarkdown } from '../chat/ChatMarkdown'
import { ThoughtDisclosure } from '../chat/ThoughtDisclosure'
import type { SessionLiveStreamText } from './live-stream-state'

export type { SessionLiveStreamText } from './live-stream-state'

export function PanelTurnStage({
  stage,
  startedAt
}: {
  stage: AgentSessionStage | null
  startedAt: number
}) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return (
    <div
      data-testid="panel-turn-stage"
      data-stage={stage ?? ''}
      className="flex items-center gap-1.5 text-[11px] text-fg-muted"
    >
      <Loader2 className="w-3 h-3 animate-spin" />
      <span>{stage ? stageText(stage, null) : 'Agent 正在处理…'}</span>
      <span className="font-mono text-[10px] text-fg-muted tabular-nums">{elapsedSeconds}s</span>
    </div>
  )
}

/**
 * Agent 会话的实时回合槽：与正式消息同一套视觉语言——
 * 阶段是一行安静文字，思考是收起的一行摘要，正文是无边框文档流。
 */
export function SessionLiveTurnSlot({
  starting,
  startingLabel,
  sending,
  stage,
  startedAt,
  stream,
  cancelNotice,
  error,
  showReconcile,
  onReconcile
}: {
  starting: boolean
  startingLabel: string
  sending: boolean
  stage: AgentSessionStage | null
  startedAt: number
  stream: SessionLiveStreamText | null
  cancelNotice: string | null
  error: string | null
  showReconcile: boolean
  onReconcile: () => void
}) {
  const hasStream = Boolean(stream && (stream.text || stream.thought))
  if (!starting && !sending && !hasStream && !cancelNotice && !error) return null

  return (
    <div
      className="space-y-1.5 pt-1"
      data-testid="session-live-turn-slot"
      data-live-stream-key={stream?.streamKey ?? ''}
      data-live-turn-id={stream?.turnId ?? ''}
      data-live-turn-attempt-id={stream?.attemptId ?? ''}
      data-live-turn-attribution={stream?.attribution ?? ''}
      data-live-stream-reconcile={stream?.reconcile ?? ''}
      data-live-stream-truncated={stream?.truncated ? 'true' : 'false'}
    >
      {starting && (
        <div
          data-testid="panel-turn-stage"
          data-stage="starting"
          className="flex items-center gap-1.5 text-[11px] text-fg-muted"
        >
          <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
          <span>{startingLabel}</span>
        </div>
      )}
      {sending && <PanelTurnStage stage={stage} startedAt={startedAt} />}
      {stream?.thought && (
        <ThoughtDisclosure text={stream.thought} streaming testId="session-live-thought" />
      )}
      {stream?.text && (
        <ChatMarkdown text={stream.text} streaming />
      )}
      {cancelNotice && (
        <div
          data-testid="session-cancel-notice"
          className="flex items-start gap-1.5 border-l-2 border-border py-0.5 pl-2.5 text-[11px] text-fg-subtle"
        >
          <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="break-words">{cancelNotice}</span>
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-start gap-1.5 border-l-2 border-danger-fg/60 py-0.5 pl-2.5 text-[11px] text-danger-fg"
        >
          <CircleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="break-words">{error}</span>
          {showReconcile && (
            <button type="button" onClick={onReconcile} className="ml-auto shrink-0 underline cursor-pointer">
              核对结果
            </button>
          )}
        </div>
      )}
    </div>
  )
}
