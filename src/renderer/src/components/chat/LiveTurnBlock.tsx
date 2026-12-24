import { useEffect, useState } from 'react'
import { Loader2, Terminal } from 'lucide-react'
import { liveTurnTextPreview, stageLabel, type LiveTurnState } from '@renderer/store/live-turn'
import { ChatMarkdown } from './ChatMarkdown'
import { ThoughtDisclosure } from './ThoughtDisclosure'

/**
 * Bot / Manager 回合的「实时回合块」。
 * 视觉上就是一条正在写着的消息：与正式消息同一条头像列 + 内容列，
 * 阶段、思考、正文、工具行都挂在同一个左边界上，不再是一堆孤立的边框卡片。
 * 根元素带 data-* 便于端到端验收定位。
 */
export function LiveTurnBlock({
  turn,
  authorName = '项目管家'
}: {
  turn: LiveTurnState
  authorName?: string
}) {
  const [now, setNow] = useState(() => Date.now())

  // 挂载期间每秒刷新一次，驱动「已用秒数」
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const elapsedSeconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000))
  const thought = turn.thought.trim()
  const preview = liveTurnTextPreview(turn.text)
  const initial = Array.from(authorName || '?')[0] ?? '?'
  const streamKey = turn.streamKey ?? `streaming:${turn.sessionId}:${turn.startedAt}`
  const attribution = turn.attribution ?? 'unknown'

  return (
    <div
      data-testid="live-turn"
      data-live-turn-key={streamKey}
      data-live-turn-id={turn.turnId ?? ''}
      data-live-turn-attempt-id={turn.attemptId ?? ''}
      data-live-turn-attribution={attribution}
      data-stage={turn.stage}
      data-phase={turn.phase ?? ''}
      data-repair={turn.repair ? 'true' : 'false'}
      className="chat-live-status flex items-start gap-2.5 py-1"
    >
      <div className="w-6 shrink-0 pt-0.5">
        <span
          aria-hidden="true"
          className="grid size-6 place-items-center rounded-full bg-primary text-[11px] font-medium text-primary-fg"
        >
          {initial}
        </span>
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-1.5 text-[length:var(--chat-text-label)]">
          <span className="truncate font-medium text-chat-foreground-strong">{authorName}</span>
          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[length:var(--chat-text-badge)] text-chat-muted">
            管家
          </span>
          <span className="flex min-w-0 items-center gap-1 text-chat-muted">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
            <span className="truncate">{stageLabel(turn)}</span>
          </span>
          <span className="ml-auto shrink-0 font-mono text-[10px] text-fg-muted tabular-nums">
            {elapsedSeconds}s
          </span>
        </div>

        {thought.length > 0 && (
          <ThoughtDisclosure text={turn.thought} streaming testId="live-turn-thought" />
        )}

        {preview.trim().length > 0 && (
          <ChatMarkdown text={preview} streaming testId="live-turn-text" />
        )}

        {turn.tools.length > 0 && (
          <div className="space-y-0.5">
            {turn.tools.map((tool) => (
              <div
                key={tool.id}
                title={tool.label ? `原始标题：${tool.title}` : undefined}
                className="flex items-center gap-1.5 py-0.5 text-[length:var(--chat-text-caption)] text-chat-muted"
              >
                <Terminal className="h-3 w-3 shrink-0" aria-hidden="true" />
                {/* 宿主工具显示中文短标签；认不出工具名的照旧显示 Agent 报的原始标题 */}
                <span className="min-w-0 truncate text-fg-subtle">{tool.label ?? tool.title}</span>
                {tool.status && (
                  <span className="shrink-0 font-mono text-[10px] text-fg-muted">{tool.status}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
