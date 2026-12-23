import { useEffect, useState } from 'react'
import { Brain, CircleAlert, Info, Loader2 } from 'lucide-react'
import type { AgentSessionStage } from '@shared/contracts'
import { stageText } from '@renderer/store/live-turn'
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
      <span className="font-mono text-[10px] text-fg-muted">{elapsedSeconds}s</span>
    </div>
  )
}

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
    <div className="space-y-2 pt-2" data-testid="session-live-turn-slot">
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
        <div className="rounded-lg border border-border bg-surface px-3 py-1.5 text-[11px] text-fg-subtle">
          <div className="flex items-center gap-1 text-fg-muted mb-1">
            <Brain className="w-3 h-3" aria-hidden="true" />
            实时思考
          </div>
          <div className="whitespace-pre-wrap leading-relaxed">{stream.thought}</div>
        </div>
      )}
      {stream?.text && (
        <div className="text-sm leading-relaxed whitespace-pre-wrap text-foreground/90 break-words">
          {stream.text}
        </div>
      )}
      {cancelNotice && (
        <div
          data-testid="session-cancel-notice"
          className="rounded-lg border border-border bg-surface px-3 py-2 text-[11px] text-fg-subtle flex items-start gap-1.5"
        >
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="break-words">{cancelNotice}</span>
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-danger-fg/40 bg-danger-surface px-3 py-2 text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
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
