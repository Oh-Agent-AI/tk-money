import { useState, type FormEvent } from 'react'
import { Loader2, Pencil } from 'lucide-react'
import type { KeyResult, KrEvaluation } from '@shared/contracts'
import { useOkrStore } from '@renderer/store/useOkrStore'
import {
  formatDateTime,
  formatKrActual,
  formatScore,
  krDirectionLabel,
  latestEvaluationMap,
  scoreBarClass
} from './okr-helpers'

const INPUT_CLASS =
  'w-full bg-input border border-border rounded-lg px-2 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover'

interface KeyResultListProps {
  keyResults: KeyResult[]
  latestEvaluations: KrEvaluation[]
  /** 只进行中的周期允许改 KR */
  editable: boolean
  saving: boolean
  onFeedback: (message: string | null) => void
}

export function KeyResultList({
  keyResults,
  latestEvaluations,
  editable,
  saving,
  onFeedback
}: KeyResultListProps) {
  const evaluationByKr = latestEvaluationMap(latestEvaluations)

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-foreground">关键结果</h3>
        <span className="text-[11px] text-fg-muted font-mono">{keyResults.length}</span>
      </div>

      {keyResults.length === 0 ? (
        <p className="text-[11px] text-fg-muted">本周期还没有关键结果。</p>
      ) : (
        <div className="space-y-2">
          {keyResults.map((kr) => (
            <KeyResultRow
              key={kr.id}
              kr={kr}
              evaluation={evaluationByKr.get(kr.id) ?? null}
              editable={editable}
              saving={saving}
              onFeedback={onFeedback}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function KeyResultRow({
  kr,
  evaluation,
  editable,
  saving,
  onFeedback
}: {
  kr: KeyResult
  evaluation: KrEvaluation | null
  editable: boolean
  saving: boolean
  onFeedback: (message: string | null) => void
}) {
  const [editing, setEditing] = useState(false)

  // 进度条宽度直接用后端算好的 KR 得分（已按方向与截断处理），前端不再另算达成率
  const progress = evaluation?.score ?? null
  const progressPct =
    progress === null ? 0 : Math.round(Math.min(Math.max(progress, 0), 1) * 100)

  return (
    <div className="rounded-xl border border-border bg-card p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <span className="text-xs font-medium text-foreground min-w-0 leading-snug">
          {kr.title}
        </span>
        <span className="text-[11px] text-fg-subtle font-mono shrink-0">
          {formatKrActual(evaluation?.actual ?? null, kr.unit)}
          <span className="text-fg-muted"> / </span>
          {formatKrActual(kr.target, kr.unit)}
        </span>
      </div>

      <div className="h-1.5 w-full rounded-full bg-surface overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${scoreBarClass(progress)}`}
          style={{ width: `${progressPct}%` }}
        />
      </div>

      <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap text-[10px] text-fg-muted">
        <span>
          得分 <span className="font-mono text-foreground">{formatScore(progress)}</span>
        </span>
        <span>
          权重 <span className="font-mono text-foreground">{kr.weight}</span>
        </span>
        <span>{krDirectionLabel(kr.direction)}</span>
        <span className="truncate max-w-full" title={kr.dataSource}>
          来源 {kr.dataSource}
        </span>
        {evaluation && (
          <span className="shrink-0">
            评分于 {formatDateTime(evaluation.evaluatedAt)}
            <span className="text-fg-muted"> · {krEvaluationKindLabel(evaluation.kind)}</span>
          </span>
        )}
      </div>

      {editable && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="text-[11px] text-fg-subtle hover:text-foreground flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={saving && !editing}
          >
            <Pencil className="w-3 h-3" />
            {editing ? '收起编辑' : '调整目标'}
          </button>
        </div>
      )}

      {editing && (
        <KrEditForm
          kr={kr}
          saving={saving}
          onClose={() => setEditing(false)}
          onFeedback={onFeedback}
        />
      )}
    </div>
  )
}

function KrEditForm({
  kr,
  saving,
  onClose,
  onFeedback
}: {
  kr: KeyResult
  saving: boolean
  onClose: () => void
  onFeedback: (message: string | null) => void
}) {
  const [target, setTarget] = useState(String(kr.target))
  const [baseline, setBaseline] = useState(kr.metric.baselineUnknown ? '' : String(kr.baseline))
  const [weight, setWeight] = useState(String(kr.weight))
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmedTarget = target.trim()
    const trimmedBaseline = baseline.trim()
    const trimmedWeight = weight.trim()
    const trimmedNote = note.trim()
    if (!trimmedTarget || !trimmedBaseline || !trimmedWeight) {
      setError('目标值、基线与权重都要填数字')
      return
    }
    const targetNum = Number(trimmedTarget)
    const baselineNum = Number(trimmedBaseline)
    const weightNum = Number(trimmedWeight)
    if (
      !Number.isFinite(targetNum) ||
      !Number.isFinite(baselineNum) ||
      !Number.isFinite(weightNum)
    ) {
      setError('目标值、基线与权重必须是数字')
      return
    }
    // 修改原因必填：周期开始后 KR 已锁定，原因会写入审计日志
    if (!trimmedNote) {
      setError('修改原因必填，会写入审计日志')
      return
    }
    const updated = await useOkrStore.getState().updateKeyResult({
      keyResultId: kr.id,
      target: targetNum,
      baseline: baselineNum,
      weight: weightNum,
      note: trimmedNote
    })
    if (updated) {
      onFeedback(`已更新「${kr.title}」，修改原因已留痕`)
      onClose()
    } else {
      setError(useOkrStore.getState().error ?? '保存失败，请重试')
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="rounded-lg border border-border bg-surface p-3 space-y-2"
    >
      <div className="grid grid-cols-3 gap-2">
        <label className="space-y-1">
          <span className="text-[10px] text-fg-subtle">目标值</span>
          <input
            type="number"
            step="any"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[10px] text-fg-subtle">基线</span>
          <input
            type="number"
            step="any"
            value={baseline}
            onChange={(e) => setBaseline(e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[10px] text-fg-subtle">权重</span>
          <input
            type="number"
            step="any"
            min={0}
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
      </div>
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="修改原因（必填，写入审计日志）"
        className={INPUT_CLASS}
      />
      {error && <p className="text-[11px] text-danger-fg">{error}</p>}
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onClose}
          className="px-2.5 py-1 rounded-md bg-card hover:bg-hover border border-border text-fg-subtle hover:text-foreground text-[11px] transition-colors cursor-pointer"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={saving}
          className="px-2.5 py-1 rounded-md bg-primary hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-primary-fg text-[11px] font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed"
        >
          {saving && <Loader2 className="w-3 h-3 animate-spin" />}
          保存
        </button>
      </div>
    </form>
  )
}

function krEvaluationKindLabel(kind: KrEvaluation['kind']): string {
  switch (kind) {
    case 'weekly':
      return '周评'
    case 'cycle_end':
      return '期末'
    case 'manual':
      return '手动'
  }
}
