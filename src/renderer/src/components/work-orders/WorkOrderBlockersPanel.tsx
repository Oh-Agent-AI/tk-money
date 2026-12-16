import { useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  WORK_ORDER_BLOCKER_RESOLUTION_KINDS,
  type WorkOrderBlockerResolutionKind
} from '@shared/work-order-blockers-contracts'
import { formatWorkOrderTime } from './work-order-helpers'
import {
  WORK_ORDER_BLOCKER_KIND_LABEL,
  WORK_ORDER_BLOCKER_RESOLUTION_KIND_LABEL,
  buildWorkOrderResolveBlockerRequest,
  classifyWorkOrderActionError,
  describeWorkOrderBlockerResolutionSuccess,
  validateWorkOrderBlockerResolutionDraft,
  type WorkOrderActionErrorInfo,
  type WorkOrderBlockerResolutionDraft
} from './work-order-action-helpers'

export interface WorkOrderBlockersPanelProps {
  detail: WorkOrderDetailView
  onApplied: (detail: WorkOrderDetailView) => void
  onRefresh: () => void
}

const RESOLUTION_PLACEHOLDER: Record<WorkOrderBlockerResolutionKind, string> = {
  evidence: '当前基线的 active 证据 ID（须在重算中通过对应条件）',
  task: '同项目任务 ID（不能是 failed / cancelled）',
  coverage: '覆盖修复的引用（如计划补丁 / 链接 ID）'
}

/**
 * R4 M6-B：工单详情里的 open 阻塞列表与「解除阻塞」二次确认。
 * 解除必须引用处理证据 / 任务 / 覆盖并交 closeWorkOrderBlocker 重算验证；
 * 仍有缺口（GAP_REMAINS）时保持 open，界面只显示失败原因。
 */
export function WorkOrderBlockersPanel({ detail, onApplied, onRefresh }: WorkOrderBlockersPanelProps): ReactNode {
  const [activeBlockerId, setActiveBlockerId] = useState<string | null>(null)
  const [resolutionKind, setResolutionKind] = useState<WorkOrderBlockerResolutionKind>('evidence')
  const [resolutionRef, setResolutionRef] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<WorkOrderActionErrorInfo | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  if (detail.openBlockers.length === 0) return null

  const blocker = detail.openBlockers.find((item) => item.id === activeBlockerId) ?? null
  const draft: WorkOrderBlockerResolutionDraft | null = blocker
    ? {
        blockerId: blocker.id,
        resolutionKind,
        resolutionRef,
        note
      }
    : null
  const validationErrors = draft ? validateWorkOrderBlockerResolutionDraft(draft) : []

  function openResolver(blockerId: string): void {
    if (submitting || inFlightRef.current) return
    setActiveBlockerId(blockerId)
    setResolutionKind('evidence')
    setResolutionRef('')
    setNote('')
    setError(null)
    setSuccess(null)
  }

  async function submit(): Promise<void> {
    if (!draft || !blocker || submitting || inFlightRef.current) return
    if (validateWorkOrderBlockerResolutionDraft(draft).length > 0) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    try {
      const result = await window.ade.workOrders.resolveBlocker(
        buildWorkOrderResolveBlockerRequest(detail, draft)
      )
      setSuccess(describeWorkOrderBlockerResolutionSuccess(result.blocker))
      setActiveBlockerId(null)
      onApplied(result.detail)
    } catch (err: unknown) {
      setSuccess(null)
      setError(classifyWorkOrderActionError(err))
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <section
      data-testid="work-order-blockers"
      className="space-y-3 rounded-2xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">开放阻塞（{detail.openBlockers.length}）</h3>
        <span className="text-[10px] text-fg-subtle">解除需引用处理依据，宿主重算验证</span>
      </div>
      {success && (
        <div
          role="status"
          data-testid="work-order-blocker-success"
          className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-success-surface px-3 py-2 text-[11px] leading-relaxed text-success-fg"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="break-words">{success}</span>
        </div>
      )}
      {error && (
        <div
          role="alert"
          data-testid="work-order-blocker-error"
          className="space-y-2 rounded-xl border border-rose-500/35 bg-danger-surface p-3 text-xs text-danger-fg"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{error.title}</p>
              <p className="break-words leading-relaxed">{error.message}</p>
              <p className="text-[11px] leading-relaxed break-words">{error.nextStep}</p>
              {error.code && <p className="font-mono text-[10px] break-all">错误码：{error.code}</p>}
            </div>
          </div>
          {error.requiresRefresh && (
            <button
              type="button"
              data-testid="work-order-blocker-refresh"
              onClick={onRefresh}
              disabled={submitting}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新详情
            </button>
          )}
        </div>
      )}
      <ul className="space-y-2">
        {detail.openBlockers.map((item) => (
          <li
            key={item.id}
            data-testid={`work-order-blocker-${item.id}`}
            className="space-y-1 rounded-xl border border-border bg-panel/50 p-3 text-[11px] leading-relaxed"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded border border-amber-500/35 bg-warning-surface px-1.5 py-0.5 text-[10px] text-warning-fg">
                {WORK_ORDER_BLOCKER_KIND_LABEL[item.kind] ?? item.kind}
              </span>
              <span className="font-medium text-foreground break-words">{item.reason}</span>
            </div>
            <p className="text-fg-subtle break-all">
              阻塞 {item.id} · 负责人 {item.owner} · 最晚决策 {formatWorkOrderTime(item.decideBy)} · 下次复查{' '}
              {formatWorkOrderTime(item.nextCheck)}
            </p>
            <p className="text-fg-subtle break-all">
              受影响条件：{item.criterionIds.length > 0 ? item.criterionIds.join('、') : '—'} · 受影响任务：
              {item.taskIds.length > 0 ? item.taskIds.join('、') : '—'}
            </p>
            {item.facts.length > 0 && (
              <ul className="space-y-0.5 text-fg-subtle">
                {item.facts.slice(0, 5).map((fact, index) => (
                  <li key={`${fact.code}:${index}`}>
                    <span className="font-mono">{fact.code}</span> · {fact.message}
                  </li>
                ))}
              </ul>
            )}
            {activeBlockerId === item.id ? (
              <div
                role="dialog"
                aria-label={`解除阻塞 ${item.id}`}
                data-testid="work-order-blocker-confirm"
                className="mt-2 space-y-2 rounded-lg border border-amber-500/35 bg-warning-surface/40 p-3"
              >
                <p className="font-semibold text-foreground">解除阻塞 · 二次确认</p>
                <p className="text-fg-muted break-words">
                  对象：{detail.summary.title}（工单 {detail.orderId}）· 阻塞 {item.id}
                </p>
                <p className="text-fg-subtle">
                  当前修订 r{detail.summary.revision} · 基线 v{detail.summary.baselineVersion} · 受影响条件{' '}
                  {item.criterionIds.length > 0 ? item.criterionIds.join('、') : '—'}
                </p>
                <label className="block space-y-1">
                  <span>处理方式</span>
                  <select
                    aria-label="处理方式"
                    data-testid="work-order-blocker-kind"
                    value={resolutionKind}
                    onChange={(event) =>
                      setResolutionKind(event.target.value as WorkOrderBlockerResolutionKind)
                    }
                    className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
                  >
                    {WORK_ORDER_BLOCKER_RESOLUTION_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {WORK_ORDER_BLOCKER_RESOLUTION_KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span>处理依据引用（必填）</span>
                  <input
                    type="text"
                    aria-label="处理依据引用（必填）"
                    data-testid="work-order-blocker-ref"
                    value={resolutionRef}
                    placeholder={RESOLUTION_PLACEHOLDER[resolutionKind]}
                    onChange={(event) => setResolutionRef(event.target.value)}
                    className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
                  />
                </label>
                <label className="block space-y-1">
                  <span>备注（可选）</span>
                  <textarea
                    aria-label="解除阻塞备注（可选）"
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    rows={2}
                    className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
                  />
                </label>
                {validationErrors.length > 0 && (
                  <ul role="alert" className="space-y-1 text-danger-fg">
                    {validationErrors.map((message, index) => (
                      <li key={index}>{message}</li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="work-order-blocker-submit"
                    disabled={submitting || validationErrors.length > 0}
                    aria-busy={submitting}
                    onClick={() => void submit()}
                    className="rounded-lg border border-primary/60 bg-selected px-3 py-1.5 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                  >
                    {submitting ? '提交中…' : '确认解除'}
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => setActiveBlockerId(null)}
                    className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid={`work-order-blocker-resolve-${item.id}`}
                disabled={submitting}
                onClick={() => openResolver(item.id)}
                className="rounded-lg border border-border bg-surface px-2.5 py-1 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                解除阻塞…
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
