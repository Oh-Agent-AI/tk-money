import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Loader2, MessageSquare, Target } from 'lucide-react'
import type { ProjectMemoryEntry } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { formatDateTime, objectiveScoreFromOverview } from './okr-helpers'
import { CycleActions, CycleHeader } from './OkrCycleHeader'
import { KeyResultList } from './KeyResultList'
import { OkrMetricForm } from './OkrMetricForm'
import { RetroList } from './RetroList'

const FLASH_AUTO_DISMISS_MS = 4000

export function OkrPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const setCenterView = useAdeStore((s) => s.setCenterView)

  const overview = useOkrStore((s) => s.overview)
  const loading = useOkrStore((s) => s.loading)
  const saving = useOkrStore((s) => s.saving)
  const error = useOkrStore((s) => s.error)

  const [flash, setFlash] = useState<string | null>(null)
  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), FLASH_AUTO_DISMISS_MS)
    return () => window.clearTimeout(timer)
  }, [flash])

  if (!selectedProjectId) {
    return <PanelHint text="请先选择项目" />
  }

  if (loading && !overview) {
    return (
      <PanelHint
        text="目标数据加载中…"
        icon={<Loader2 className="w-4 h-4 animate-spin text-slate-400" />}
      />
    )
  }

  if (!overview) {
    return (
      <PanelHint
        text={error ?? '暂无目标数据，引擎就绪后会自动加载'}
        icon={<AlertCircle className="w-4 h-4 text-rose-400" />}
        action={
          <button
            type="button"
            onClick={() => void useOkrStore.getState().load(selectedProjectId)}
            className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-indigo-300 transition-colors cursor-pointer"
          >
            重试
          </button>
        }
      />
    )
  }

  const objective = overview.objective

  if (!objective) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6">
        <div className="max-w-sm w-full rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-5 text-center space-y-3">
          <Target className="w-7 h-7 text-indigo-400 mx-auto" />
          <p className="text-xs text-slate-400 leading-relaxed">
            这个项目还没有目标。在对话里下达目标后，Bot
            会随计划提出本周期 OKR 草案，确认计划即生效；之后可以在这里录入平台数据、看评分和复盘。
          </p>
          <button
            type="button"
            onClick={() => setCenterView('chat')}
            className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            去对话下目标
          </button>
        </div>
      </div>
    )
  }

  // O 得分与结论来自后端在复盘报告里给出的 ObjectiveScore，前端不另算
  const score = objectiveScoreFromOverview(overview)

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
      {error && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-950/30 px-2.5 py-2 text-[11px] text-rose-200 flex items-start gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {flash && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/40 px-2.5 py-2 text-[11px] text-emerald-200 flex items-start gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0">{flash}</span>
        </div>
      )}

      <CycleHeader objective={objective} score={score} />

      <KeyResultList
        keyResults={overview.keyResults}
        latestEvaluations={overview.latestEvaluations}
        editable={objective.status === 'active'}
        saving={saving}
        onFeedback={setFlash}
      />

      {objective.status === 'active' && (
        <CycleActions objectiveId={objective.id} saving={saving} onFeedback={setFlash} />
      )}

      {objective.status === 'active' && (
        <OkrMetricForm
          key={selectedProjectId}
          projectId={selectedProjectId}
          accounts={accounts}
          skus={skus}
          saving={saving}
          onFeedback={setFlash}
        />
      )}

      <RetroList
        retrospectives={overview.retrospectives}
        projectId={selectedProjectId}
        onFeedback={setFlash}
      />

      <MemorySection memory={overview.memory} />
    </div>
  )
}

/** 项目记忆：Bot 确认复盘后写入的经验沉淀。 */
function MemorySection({ memory }: { memory: ProjectMemoryEntry[] }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-slate-200">项目记忆</h3>
        <span className="text-[11px] text-slate-500 font-mono">{memory.length}</span>
      </div>
      {memory.length === 0 ? (
        <p className="text-[11px] text-slate-500">
          暂无项目记忆。确认复盘后，报告里的经验沉淀会写入这里。
        </p>
      ) : (
        <div className="space-y-1.5">
          {memory.map((entry) => (
            <div
              key={entry.id}
              className="rounded-lg border border-slate-800/80 bg-slate-950/50 px-2.5 py-2 space-y-1"
            >
              <p className="text-[11px] text-slate-300 leading-relaxed whitespace-pre-wrap">
                {entry.content}
              </p>
              <p className="text-[10px] text-slate-500 font-mono">
                {formatDateTime(entry.createdAt)}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function PanelHint({
  text,
  icon,
  action
}: {
  text: string
  icon?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="flex-1 min-h-0 flex items-center justify-center p-6">
      <div className="flex flex-col items-center gap-2.5 text-center">
        {icon ?? <Target className="w-6 h-6 text-slate-600" />}
        <p className="text-xs text-slate-400 max-w-[320px] leading-relaxed">{text}</p>
        {action}
      </div>
    </div>
  )
}
