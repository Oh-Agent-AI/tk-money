import { useEffect, useState } from 'react'
import { Brain, Loader2, Terminal } from 'lucide-react'
import { stageLabel, type LiveTurnState } from '@renderer/store/live-turn'

/**
 * Bot 对话的「实时回合块」：发送在途时展示当前回合的阶段、已用秒数、
 * 思考摘要与工具行。Bot 的最终回复是 JSON、不会逐字流出，所以这里不显示 text。
 * 根元素带 data-* 便于端到端验收定位。
 */
export function LiveTurnBlock({ turn }: { turn: LiveTurnState }) {
  const [now, setNow] = useState(() => Date.now())

  // 挂载期间每秒刷新一次，驱动「已用秒数」
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const elapsedSeconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000))
  const thought = turn.thought.trim()

  return (
    <div
      data-testid="live-turn"
      data-stage={turn.stage}
      data-phase={turn.phase ?? ''}
      className="space-y-1.5 pl-1 pt-0.5"
    >
      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
        <Loader2 className="w-3 h-3 animate-spin shrink-0" />
        <span>{stageLabel(turn)}</span>
        <span className="font-mono text-[10px] text-slate-600">{elapsedSeconds}s</span>
      </div>
      {thought.length > 0 && (
        <details className="rounded-lg border border-slate-800/80 bg-slate-900/30 px-3 py-1.5 text-[11px] text-slate-400">
          <summary className="cursor-pointer flex items-center gap-1.5 select-none">
            <Brain className="w-3 h-3" />
            思考
          </summary>
          <div className="mt-1.5 whitespace-pre-wrap leading-relaxed">{thought}</div>
        </details>
      )}
      {turn.tools.length > 0 && (
        <div className="space-y-1">
          {turn.tools.map((tool) => (
            <div
              key={tool.id}
              className="rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2 text-xs flex items-start gap-2"
            >
              <Terminal className="w-3.5 h-3.5 text-sky-400 mt-0.5 shrink-0" />
              <div className="min-w-0 flex items-center gap-2">
                <span className="text-slate-200 truncate">{tool.title}</span>
                {tool.status && (
                  <span className="text-[10px] font-mono text-slate-500">{tool.status}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
