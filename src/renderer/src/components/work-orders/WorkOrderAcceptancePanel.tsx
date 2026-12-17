import { useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import type { WorkOrderCriterionKind, WorkOrderCriterionResultStatus } from '@shared/work-order-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  WORK_ORDER_EVIDENCE_KIND_LABEL,
  WORK_ORDER_EVIDENCE_STATUS_LABEL,
  formatWorkOrderHash,
  formatWorkOrderRatio,
  formatWorkOrderTime
} from './work-order-helpers'
import {
  buildWorkOrderAcceptanceRows,
  buildWorkOrderSubmitEvidenceRequest,
  classifyWorkOrderEvidenceError,
  createWorkOrderEvidenceDraft,
  createWorkOrderEvidenceSourceEventKey,
  describeWorkOrderEvidenceSubmitSuccess,
  getWorkOrderEvidenceDraftWarnings,
  toWorkOrderDateTimeLocalValue,
  fromWorkOrderDateTimeLocalValue,
  validateWorkOrderEvidenceDraft,
  type WorkOrderAcceptanceRow,
  type WorkOrderEvidenceDraft,
  type WorkOrderEvidenceErrorInfo
} from './work-order-evidence-helpers'

const STATUS_TONE: Record<WorkOrderCriterionResultStatus, string> = {
  passed: 'border-emerald-500/30 bg-success-surface text-success-fg',
  failed: 'border-rose-500/35 bg-danger-surface text-danger-fg',
  unknown: 'border-amber-500/35 bg-warning-surface text-warning-fg',
  pending: 'border-border bg-surface text-fg-muted'
}

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-60'

export interface WorkOrderAcceptancePanelProps {
  detail: WorkOrderDetailView
  /** 证据写入成功后的宿主回读详情：父组件用它替换当前详情并刷新同工单 / 列表。 */
  onApplied: (detail: WorkOrderDetailView) => void
  onRefresh: () => void
}

function FieldLabel({ children }: { children: ReactNode }): ReactNode {
  return <span className="block text-[11px] text-fg-muted">{children}</span>
}

function kindHint(kind: WorkOrderCriterionKind | null): string {
  if (kind === 'number') return '数字实际值'
  if (kind === 'boolean') return '布尔实际值（是 / 否）'
  if (kind === 'manual') return '人工签收结论'
  if (kind === 'artifact') return '同项目产物引用'
  return '实际值'
}

/**
 * R4 M6-D：工单详情的「验收」面板。
 * - 逐条件显示宿主 evaluation 的结果（pending / unknown / passed / failed）、实际值、来源、
 *   证据时间、证据版本与哈希；缺证据明确说明缺什么，任务 done 不会在这里变成 passed。
 * - 「录入证据」按条件生成草稿（默认沿用条件口径」，由宿主重新判定；提交中禁用，
 *   失败只显示分类后的错误，成功用宿主返回的同工单详情刷新条件与结论。
 */
export function WorkOrderAcceptancePanel({
  detail,
  onApplied,
  onRefresh
}: WorkOrderAcceptancePanelProps): ReactNode {
  const [draft, setDraft] = useState<WorkOrderEvidenceDraft | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<WorkOrderEvidenceErrorInfo | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  const rows = buildWorkOrderAcceptanceRows(detail)
  const progress = detail.summary.progress
  const acceptanceState = detail.summary.acceptance
  const criterion = draft
    ? (detail.summary.criteria.find((entry) => entry.id === draft.criterionId) ?? null)
    : null
  const validationErrors = draft ? validateWorkOrderEvidenceDraft(detail, draft) : []
  const warnings = draft ? getWorkOrderEvidenceDraftWarnings(detail, draft) : []
  const editingRow: WorkOrderAcceptanceRow | null = draft
    ? (rows.find((row) => row.criterionId === draft.criterionId) ?? null)
    : null

  function openDraft(criterionId: string): void {
    if (submitting || inFlightRef.current) return
    setError(null)
    setSuccess(null)
    try {
      setDraft(createWorkOrderEvidenceDraft(detail, criterionId))
    } catch (err: unknown) {
      setError(classifyWorkOrderEvidenceError(err))
    }
  }

  function updateDraft(patch: Partial<WorkOrderEvidenceDraft>): void {
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }

  function closeDraft(): void {
    if (submitting) return
    setDraft(null)
  }

  async function submitDraft(): Promise<void> {
    if (!draft || submitting || inFlightRef.current) return
    if (validateWorkOrderEvidenceDraft(detail, draft).length > 0) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    try {
      const result = await window.ade.workOrders.submitEvidence(
        buildWorkOrderSubmitEvidenceRequest(detail, draft)
      )
      setSuccess(describeWorkOrderEvidenceSubmitSuccess(result))
      setDraft(null)
      onApplied(result.detail)
    } catch (err: unknown) {
      // 失败不得显示成功：清掉旧成功文案，保留草稿供修正，只显示分类后的错误。
      setSuccess(null)
      setError(classifyWorkOrderEvidenceError(err))
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <section
      data-testid="work-order-acceptance-panel"
      className="space-y-3 rounded-2xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">验收：逐条件结果与证据</h3>
        <span className="text-[10px] text-fg-subtle">
          {progress
            ? '必需通过 ' +
              progress.requiredPassedCount +
              '/' +
              progress.criteriaRequired +
              ' · 必需证据覆盖 ' +
              formatWorkOrderRatio(progress.requiredEvidenceCoverage)
            : '尚无已确认基线'}
        </span>
      </div>
      <p className="text-[11px] leading-relaxed text-fg-subtle">
        逐条件结果来自当前基线的宿主评估。passed 只来自有效证据；任务完成（done）不会让条件通过。
        缺证据 / 未到核验时点保持 unknown / pending，不显示为通过或已达成。
      </p>
      {acceptanceState?.needsReview && (
        <div
          data-testid="work-order-acceptance-needs-review"
          className="rounded-lg border border-amber-500/35 bg-warning-surface px-3 py-2 text-[11px] leading-relaxed text-warning-fg"
        >
          已签收快照待复核：证据已撤销或版本 / 基线已变化，旧快照与哈希保留，当前结论不沿用。
        </div>
      )}
      {!progress ? (
        <p className="text-[11px] leading-relaxed text-fg-subtle">
          尚未确认基线，没有可评估的验收条件，也不能提交验收证据。
        </p>
      ) : rows.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-fg-subtle">当前基线没有验收条件。</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li
              key={row.criterionId}
              data-testid={'work-order-acceptance-row-' + row.criterionId}
              className="space-y-1.5 rounded-xl border border-border bg-panel/50 p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="break-words text-xs font-medium leading-relaxed text-foreground">{row.statement}</p>
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  <span className="inline-flex shrink-0 items-center rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
                    {row.required ? '必需' : '可选'}
                  </span>
                  <span
                    className={
                      'inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium ' +
                      STATUS_TONE[row.result.status]
                    }
                  >
                    {row.statusLabel}
                  </span>
                  <span className="inline-flex shrink-0 items-center rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
                    {WORK_ORDER_EVIDENCE_KIND_LABEL[row.kind] ?? row.kind}
                  </span>
                </div>
              </div>
              <div className="grid gap-x-4 gap-y-1 text-[11px] text-fg-muted sm:grid-cols-2">
                <span>目标：{row.targetLabel}</span>
                <span>实际：{row.actualValueLabel}</span>
                <span>来源：{row.sourceLabel}</span>
                <span>证据时间：{formatWorkOrderTime(row.evidenceObservedAt)}</span>
                <span>证据版本：{row.evidenceVersion === null ? '—' : 'v' + row.evidenceVersion}</span>
                <span className="break-all">证据哈希：{formatWorkOrderHash(row.evidenceHash)}</span>
              </div>
              <p className="break-words text-[11px] text-fg-subtle">
                口径：{row.scopeLabel} · 核验人：{row.verifierLabel} · 方式：{row.methodLabel}
              </p>
              {row.windowLabel && <p className="text-[11px] text-fg-subtle">核验窗口：{row.windowLabel}</p>}
              {row.code && (
                <p className="text-[11px] text-fg-subtle">
                  判定码：<span className="font-mono">{row.code}</span>
                </p>
              )}
              {row.missing.length > 0 && (
                <ul
                  data-testid={'work-order-acceptance-missing-' + row.criterionId}
                  className="space-y-1 text-[11px] leading-relaxed text-warning-fg"
                >
                  {row.missing.map((item, index) => (
                    <li key={index} className="break-words">
                      缺：{item}
                    </li>
                  ))}
                </ul>
              )}
              {row.action && (
                <p className="break-words text-[11px] leading-relaxed text-amber-500">下一步：{row.action}</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {row.canSubmit && (
                  <button
                    type="button"
                    data-testid={'work-order-acceptance-open-' + row.criterionId}
                    disabled={submitting}
                    onClick={() => openDraft(row.criterionId)}
                    className="cursor-pointer rounded-lg border border-border bg-surface px-2.5 py-1 text-[11px] text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {row.evidenceVersion === null
                      ? '录入证据'
                      : '更新证据（新版本 v' + row.nextVersion + '）'}
                  </button>
                )}
                {row.evidenceHistory.length > 0 && (
                  <span className="text-[10px] text-fg-subtle">
                    当前基线本条件证据 {row.evidenceHistory.length} 条（含历史版本）
                    {row.evidenceStatus
                      ? ' · 最新 ' + (WORK_ORDER_EVIDENCE_STATUS_LABEL[row.evidenceStatus] ?? row.evidenceStatus)
                      : ''}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {success && (
        <div
          role="status"
          data-testid="work-order-evidence-success"
          className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-success-surface px-3 py-2 text-[11px] leading-relaxed text-success-fg"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="break-words">{success}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="work-order-evidence-error"
          className="space-y-2 rounded-xl border border-rose-500/35 bg-danger-surface p-3 text-xs text-danger-fg"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{error.title}</p>
              <p className="break-words leading-relaxed">{error.message}</p>
              <p className="break-words text-[11px] leading-relaxed">{error.nextStep}</p>
              {error.code && <p className="break-all font-mono text-[10px]">错误码：{error.code}</p>}
            </div>
          </div>
          {error.requiresRefresh && (
            <button
              type="button"
              data-testid="work-order-evidence-refresh"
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

      {draft && criterion && editingRow && (
        <div
          role="dialog"
          aria-label={'录入验收证据 · ' + criterion.id}
          data-testid="work-order-evidence-form"
          className="space-y-3 rounded-xl border border-amber-500/35 bg-warning-surface/40 p-3 text-[11px] leading-relaxed"
        >
          <div className="space-y-1">
            <h4 className="text-sm font-semibold text-foreground">录入验收证据 · 条件 {criterion.id}</h4>
            <p className="break-words text-fg-muted">{criterion.statement}</p>
            <p className="text-fg-subtle">
              当前修订 r{detail.summary.revision} · 基线 v{detail.summary.baselineVersion} · 将写入证据 v
              {editingRow.nextVersion}
              {editingRow.activeEvidence
                ? '（提交后 v' + editingRow.activeEvidence.version + ' 标记为已被替代，历史保留）'
                : ''}
            </p>
            <p className="text-fg-subtle">
              目标：{editingRow.targetLabel} · 口径：{editingRow.scopeLabel} · 核验人：{editingRow.verifierLabel}
              {editingRow.windowLabel ? ' · 窗口：' + editingRow.windowLabel : ''}
            </p>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <FieldLabel>{kindHint(criterion.target.kind)}</FieldLabel>
              {criterion.target.kind === 'number' && (
                <input
                  data-testid="work-order-evidence-actual"
                  type="number"
                  step="any"
                  disabled={submitting}
                  value={draft.actualValue}
                  onChange={(event) => updateDraft({ actualValue: event.target.value })}
                  className={INPUT_CLASS}
                  placeholder={'例如 ' + criterion.target.value}
                />
              )}
              {criterion.target.kind === 'boolean' && (
                <select
                  data-testid="work-order-evidence-actual"
                  disabled={submitting}
                  value={draft.actualValue}
                  onChange={(event) => updateDraft({ actualValue: event.target.value })}
                  className={INPUT_CLASS}
                >
                  <option value="">请选择实际值</option>
                  <option value="true">是（true）</option>
                  <option value="false">否（false）</option>
                </select>
              )}
              {criterion.target.kind === 'manual' && (
                <select
                  data-testid="work-order-evidence-actual"
                  disabled={submitting}
                  value={draft.actualValue}
                  onChange={(event) => updateDraft({ actualValue: event.target.value })}
                  className={INPUT_CLASS}
                >
                  <option value="">请选择人工签收结论</option>
                  <option value="passed">通过（passed）</option>
                  <option value="failed">未通过（failed）</option>
                </select>
              )}
              {criterion.target.kind === 'artifact' && (
                <input
                  data-testid="work-order-evidence-artifact"
                  type="text"
                  disabled={submitting}
                  value={draft.artifactId}
                  onChange={(event) => updateDraft({ artifactId: event.target.value })}
                  className={INPUT_CLASS}
                  placeholder="同项目产物 ID（assets.id）"
                />
              )}
            </label>
            <label className="block space-y-1">
              <FieldLabel>观察时间（本地时间）</FieldLabel>
              <input
                data-testid="work-order-evidence-observed-at"
                type="datetime-local"
                step={1}
                disabled={submitting}
                value={toWorkOrderDateTimeLocalValue(draft.observedAt)}
                onChange={(event) =>
                  updateDraft({
                    observedAt: fromWorkOrderDateTimeLocalValue(event.target.value) ?? ''
                  })
                }
                className={INPUT_CLASS}
              />
            </label>
            <label className="block space-y-1">
              <FieldLabel>提交人 / 签收人</FieldLabel>
              <input
                data-testid="work-order-evidence-submitted-by"
                type="text"
                disabled={submitting}
                value={draft.submittedBy}
                onChange={(event) => updateDraft({ submittedBy: event.target.value })}
                className={INPUT_CLASS}
              />
              {criterion.target.kind === 'manual' && (
                <span className="block text-[10px] text-fg-subtle">
                  人工条件须由约定 verifier「{criterion.verifier}」签收才可通过。
                </span>
              )}
            </label>
            <label className="block space-y-1">
              <FieldLabel>证据哈希（可选，留空由宿主按内容 / 产物生成）</FieldLabel>
              <input
                data-testid="work-order-evidence-hash"
                type="text"
                disabled={submitting}
                value={draft.evidenceHash}
                onChange={(event) => updateDraft({ evidenceHash: event.target.value })}
                className={INPUT_CLASS}
                placeholder="sha256，可留空"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <FieldLabel>证据说明（可选）</FieldLabel>
            <textarea
              data-testid="work-order-evidence-note"
              rows={2}
              disabled={submitting}
              value={draft.note}
              onChange={(event) => updateDraft({ note: event.target.value })}
              className={INPUT_CLASS}
            />
          </label>

          <details className="space-y-2 rounded-lg border border-border bg-surface/60 p-2">
            <summary className="cursor-pointer text-[11px] font-medium text-fg-muted">
              口径 / 来源 / 窗口 / 来源事件标识（默认沿用条件定义）
            </summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <label className="block space-y-1">
                <FieldLabel>scope（范围口径）</FieldLabel>
                <input
                  data-testid="work-order-evidence-scope"
                  type="text"
                  disabled={submitting}
                  value={draft.scope}
                  onChange={(event) => updateDraft({ scope: event.target.value })}
                  className={INPUT_CLASS}
                />
              </label>
              <label className="block space-y-1">
                <FieldLabel>source（来源）</FieldLabel>
                <input
                  data-testid="work-order-evidence-source"
                  type="text"
                  disabled={submitting}
                  value={draft.source}
                  onChange={(event) => updateDraft({ source: event.target.value })}
                  className={INPUT_CLASS}
                />
              </label>
              {criterion.target.kind === 'number' && (
                <label className="block space-y-1">
                  <FieldLabel>unit（单位）</FieldLabel>
                  <input
                    data-testid="work-order-evidence-unit"
                    type="text"
                    disabled={submitting}
                    value={draft.unit}
                    onChange={(event) => updateDraft({ unit: event.target.value })}
                    className={INPUT_CLASS}
                  />
                </label>
              )}
              <label className="block space-y-1">
                <FieldLabel>窗口起点（ISO）</FieldLabel>
                <input
                  data-testid="work-order-evidence-window-start"
                  type="text"
                  disabled={submitting}
                  value={draft.windowStart}
                  onChange={(event) => updateDraft({ windowStart: event.target.value })}
                  className={INPUT_CLASS}
                />
              </label>
              <label className="block space-y-1">
                <FieldLabel>窗口终点（ISO）</FieldLabel>
                <input
                  data-testid="work-order-evidence-window-end"
                  type="text"
                  disabled={submitting}
                  value={draft.windowEnd}
                  onChange={(event) => updateDraft({ windowEnd: event.target.value })}
                  className={INPUT_CLASS}
                />
              </label>
              <label className="block space-y-1">
                <FieldLabel>窗口时区</FieldLabel>
                <input
                  data-testid="work-order-evidence-window-timezone"
                  type="text"
                  disabled={submitting}
                  value={draft.windowTimezone}
                  onChange={(event) => updateDraft({ windowTimezone: event.target.value })}
                  className={INPUT_CLASS}
                />
              </label>
            </div>
            <div className="mt-2 space-y-1">
              <FieldLabel>来源事件标识（幂等键；同内容重放不新增证据）</FieldLabel>
              <div className="flex gap-2">
                <input
                  data-testid="work-order-evidence-event-key"
                  type="text"
                  disabled={submitting}
                  value={draft.sourceEventKey}
                  onChange={(event) => updateDraft({ sourceEventKey: event.target.value })}
                  className={INPUT_CLASS}
                />
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => updateDraft({ sourceEventKey: createWorkOrderEvidenceSourceEventKey() })}
                  className="shrink-0 cursor-pointer rounded-lg border border-border bg-surface px-2 py-1 text-[11px] text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  换新标识
                </button>
              </div>
            </div>
          </details>

          {warnings.length > 0 && (
            <ul
              data-testid="work-order-evidence-warnings"
              className="space-y-1 rounded-lg border border-amber-500/35 bg-warning-surface px-2 py-1 text-warning-fg"
            >
              {warnings.map((warning, index) => (
                <li key={index} className="break-words">{warning}</li>
              ))}
            </ul>
          )}
          {validationErrors.length > 0 && (
            <ul
              role="alert"
              data-testid="work-order-evidence-validation"
              className="space-y-1 text-danger-fg"
            >
              {validationErrors.map((validationError, index) => (
                <li key={index}>{validationError}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="work-order-evidence-submit"
              disabled={submitting || validationErrors.length > 0}
              aria-busy={submitting}
              onClick={() => void submitDraft()}
              className="cursor-pointer rounded-lg border border-primary/60 bg-selected px-3 py-1.5 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? '提交中…' : '提交证据并重新评估'}
            </button>
            <button
              type="button"
              data-testid="work-order-evidence-cancel"
              disabled={submitting}
              onClick={closeDraft}
              className="cursor-pointer rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
