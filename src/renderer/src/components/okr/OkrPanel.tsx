import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Loader2, MessageSquare, Target } from 'lucide-react'
import type { ProjectMemoryEntry } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { formatDateTime, objectiveScoreFromOverview } from './okr-helpers'
import { memoryEntrySourceLabel } from '@renderer/components/bot/bot-memory-helpers'
import { CycleActions, CycleHeader } from './OkrCycleHeader'
import { KeyResultList } from './KeyResultList'
import { ProjectCostPanel } from './ProjectCostPanel'
import { OkrMetricForm } from './OkrMetricForm'
import { OkrMetricCsvImport } from './OkrMetricCsvImport'
import { RetroList } from './RetroList'

const FLASH_AUTO_DISMISS_MS = 4000

export function OkrPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const project = useAdeStore((s) => s.projects.find((item) => item.id === s.selectedProjectId))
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
        icon={<Loader2 className="w-4 h-4 animate-spin text-fg-muted" />}
      />
    )
  }

  if (!overview) {
    return (
      <PanelHint
        text={error ?? '暂无目标数据，引擎就绪后会自动加载'}
        icon={<AlertCircle className="w-4 h-4 text-danger-fg" />}
        action={
          <button
            type="button"
            onClick={() => void useOkrStore.getState().load(selectedProjectId)}
            className="px-3 py-1.5 rounded-lg bg-card hover:bg-hover border border-border text-xs text-foreground transition-colors cursor-pointer"
          >
            重试
          </button>
        }
      />
    )
  }

  const objective = overview.objective
  const costPanel = project ? <ProjectCostPanel key={project.id} project={project} /> : null

  if (!objective) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-6 bg-background text-foreground">
        <div className="mx-auto mb-5 max-w-sm w-full rounded-2xl border border-dashed border-border bg-panel p-5 text-center space-y-3">
          <Target className="w-7 h-7 text-fg-muted mx-auto" />
          <p className="text-xs text-fg-subtle leading-relaxed">
            这个项目还没有目标。在对话里下达目标后，Bot
            会随计划提出本周期 OKR 草案，确认计划即生效；之后可以在这里录入平台数据、看评分和复盘。
          </p>
          <button
            type="button"
            onClick={() => setCenterView('chat')}
            className="px-3.5 py-2 rounded-lg bg-primary hover:opacity-90 text-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-opacity"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            去对话下目标
          </button>
        </div>
        <OkrMetricCsvImport projectId={selectedProjectId} onFeedback={() => undefined} />
        {costPanel}
      </div>
    )
  }

  // O 得分与结论来自后端在复盘报告里给出的 ObjectiveScore，前端不另算
  const score = objectiveScoreFromOverview(overview)

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground">
      <div className="max-w-4xl mx-auto w-full p-6 space-y-5">
        {error && (
          <div className="rounded-lg border border-danger-fg/30 bg-danger-surface px-3 py-2 text-xs text-danger-fg flex items-start gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
        {flash && (
          <div className="rounded-lg border border-success-fg/30 bg-success-surface px-3 py-2 text-xs text-success-fg flex items-start gap-1.5">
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

        <OkrMetricCsvImport projectId={selectedProjectId} onFeedback={setFlash} />

        {costPanel}

        <RetroList
          retrospectives={overview.retrospectives}
          projectId={selectedProjectId}
          onFeedback={setFlash}
        />

        <MemorySection memory={overview.memory} />
      </div>
    </div>
  )
}

/** 项目记忆：Bot 确认复盘后写入的经验沉淀。 */
function MemorySection({ memory }: { memory: ProjectMemoryEntry[] }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-foreground">项目记忆</h3>
        <span className="text-[11px] text-fg-muted font-mono">{memory.length}</span>
      </div>
      {memory.length === 0 ? (
        <p className="text-[11px] text-fg-muted">
          暂无项目记忆。确认复盘后，报告里的经验沉淀会写入这里。
        </p>
      ) : (
        <div className="space-y-1.5">
          {memory.map((entry) => (
            <div
              key={entry.id}
              className="rounded-xl border border-border bg-card px-3 py-2.5 space-y-1"
            >
              <p className="text-[11px] text-fg-subtle leading-relaxed whitespace-pre-wrap">
                {entry.content}
              </p>
              <p className="text-[10px] text-fg-muted font-mono">
                {memoryEntrySourceLabel(entry)} · {formatDateTime(entry.createdAt)}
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
    <div className="flex-1 min-h-0 overflow-y-auto p-6 bg-background text-foreground">
      <div className="flex flex-col items-center gap-2.5 text-center">
        {icon ?? <Target className="w-6 h-6 text-fg-muted" />}
        <p className="text-xs text-fg-subtle max-w-[320px] leading-relaxed">{text}</p>
        {action}
      </div>
    </div>
  )
}
