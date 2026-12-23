import { useState, type FormEvent, type ReactNode } from 'react'
import type { WorkOrderCreateResult } from '@shared/work-order-action-contracts'
import type { WorkOrderCriterion } from '@shared/work-order-contracts'

const INPUT_CLASS =
  'w-full bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover'

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

export function WorkOrderCreateForm({
  projectId,
  onCreated
}: {
  projectId: string
  onCreated: (result: WorkOrderCreateResult) => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [quote, setQuote] = useState('')
  const [summary, setSummary] = useState('')
  const [expectedOutcome, setExpectedOutcome] = useState('')
  const [criterion, setCriterion] = useState('')
  const [method, setMethod] = useState('')
  const [scope, setScope] = useState('')
  const [source, setSource] = useState('')
  const [verifier, setVerifier] = useState('')
  const [targetValue, setTargetValue] = useState('')
  const [targetUnit, setTargetUnit] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault()
    const numeric = Number(targetValue)
    if (!Number.isFinite(numeric)) {
      setError('必需条件的目标值必须是数字')
      return
    }
    const criteria: WorkOrderCriterion[] = [
      {
        id: 'primary',
        statement: criterion.trim(),
        required: true,
        method: method.trim(),
        scope: scope.trim(),
        source: source.trim(),
        target: { kind: 'number', operator: 'gte', value: numeric, unit: targetUnit.trim() },
        window: null,
        verifier: verifier.trim()
      }
    ]
    setSaving(true)
    setError(null)
    try {
      const result = await window.ade.workOrders.create({
        projectId,
        content: {
          title: title.trim(),
          ownerId: '',
          planId: null,
          originalRef: { quote: quote.trim(), sourceKind: 'manual' },
          intent: { summary: summary.trim(), expectedOutcome: expectedOutcome.trim() },
          constraints: [],
          criteria,
          deadline: null,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          pendingAuthorizations: [],
          notes: null
        }
      })
      setTitle('')
      setQuote('')
      setSummary('')
      setExpectedOutcome('')
      setCriterion('')
      setMethod('')
      setScope('')
      setSource('')
      setVerifier('')
      setTargetValue('')
      setTargetUnit('')
      setOpen(false)
      onCreated(result)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        data-testid="work-order-create-open"
        onClick={() => setOpen(true)}
        className="inline-flex shrink-0 cursor-pointer items-center rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-foreground hover:bg-hover"
      >
        新建工单
      </button>
    )
  }

  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center bg-black/40 p-4">
    <form
      data-testid="work-order-create-form"
      onSubmit={(event) => void handleSubmit(event)}
      className="mt-10 max-h-[85vh] w-full max-w-lg space-y-2 overflow-y-auto rounded-xl border border-border bg-card p-4"
    >
      <p className="text-[11px] leading-relaxed text-fg-subtle">
        创建后进入待确认。确认基线仍用现有确认动作，不会自动变成执行中。
      </p>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        标题
        <input className={INPUT_CLASS} value={title} onChange={(e) => setTitle(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        原话
        <textarea className={INPUT_CLASS} value={quote} onChange={(e) => setQuote(e.target.value)} required rows={2} />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        意图摘要
        <input className={INPUT_CLASS} value={summary} onChange={(e) => setSummary(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        预期结果
        <input className={INPUT_CLASS} value={expectedOutcome} onChange={(e) => setExpectedOutcome(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        必需条件
        <input className={INPUT_CLASS} value={criterion} onChange={(e) => setCriterion(e.target.value)} required />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1 text-[10px] text-fg-subtle">
          目标值
          <input className={INPUT_CLASS} value={targetValue} onChange={(e) => setTargetValue(e.target.value)} required />
        </label>
        <label className="block space-y-1 text-[10px] text-fg-subtle">
          单位
          <input className={INPUT_CLASS} value={targetUnit} onChange={(e) => setTargetUnit(e.target.value)} required />
        </label>
      </div>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        核验方法
        <input className={INPUT_CLASS} value={method} onChange={(e) => setMethod(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        范围
        <input className={INPUT_CLASS} value={scope} onChange={(e) => setScope(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        来源
        <input className={INPUT_CLASS} value={source} onChange={(e) => setSource(e.target.value)} required />
      </label>
      <label className="block space-y-1 text-[10px] text-fg-subtle">
        核验方
        <input className={INPUT_CLASS} value={verifier} onChange={(e) => setVerifier(e.target.value)} required />
      </label>
      {error && (
        <p role="alert" className="text-[11px] text-danger-fg">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          data-testid="work-order-create-submit"
          disabled={saving}
          className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-fg disabled:opacity-50"
        >
          {saving ? '提交中…' : '创建并提交确认'}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="rounded-lg border border-border px-3 py-1.5 text-xs"
        >
          取消
        </button>
      </div>
    </form>
    </div>
  )
}
