import { useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import type { WorkOrderAcceptanceVerdict } from '@shared/work-order-contracts'
import type {
  WorkOrderCeoTransitionAction
} from '@shared/work-order-action-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import {
  WORK_ORDER_STATE_LABEL,
  WORK_ORDER_VERDICT_LABEL
} from './work-order-helpers'
import {
  buildWorkOrderActionPreview,
  buildWorkOrderCloseRequest,
  buildWorkOrderConfirmRequest,
  buildWorkOrderTransitionRequest,
  classifyWorkOrderActionError,
  createWorkOrderRequestId,
  describeWorkOrderCloseSuccess,
  describeWorkOrderConfirmSuccess,
  describeWorkOrderTransitionSuccess,
  getWorkOrderActualCloseVerdicts,
  listWorkOrderCeoActions,
  validateWorkOrderActionDraft,
  type WorkOrderActionDraft,
  type WorkOrderActionErrorInfo,
  type WorkOrderCeoActionDescriptor
} from './work-order-action-helpers'

export interface WorkOrderActionsPanelProps {
  detail: WorkOrderDetailView
  /** 写操作成功后的宿主回读详情：父组件用它替换当前详情并刷新同工单 / 列表。 */
  onApplied: (detail: WorkOrderDetailView) => void
  onRefresh: () => void
}

/**
 * R4 M6-B：工单详情的 CEO 写操作区。
 * - 每个动作先进入二次确认面板，展示当前修订 / 基线、对象与受影响条件；
 * - 提交中禁用所有按钮（ref 锁再兜底），成功后用宿主返回的同工单详情刷新；
 * - 失败只显示分类后的可操作提示，不显示成功；版本冲突 / 提案过期可一键刷新。
 */
export function WorkOrderActionsPanel({
  detail,
  onApplied,
  onRefresh
}: WorkOrderActionsPanelProps): ReactNode {
  const [draft, setDraft] = useState<WorkOrderActionDraft | null>(null)
  const [confirmRequestId, setConfirmRequestId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<WorkOrderActionErrorInfo | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  const actions = listWorkOrderCeoActions(detail)
  const preview = draft ? buildWorkOrderActionPreview(detail, draft) : null
  const validationErrors = draft ? validateWorkOrderActionDraft(detail, draft) : []
  const summary = detail.summary

  function closeDialog(): void {
    if (submitting) return
    setDraft(null)
    setConfirmRequestId(null)
  }

  function startAction(action: WorkOrderCeoActionDescriptor): void {
    if (!action.available || submitting || inFlightRef.current) return
    setError(null)
    setSuccess(null)
    if (action.kind === 'confirm') {
      setConfirmRequestId(createWorkOrderRequestId())
      setDraft({ kind: 'confirm' })
      return
    }
    if (action.kind === 'close_achieved') {
      setDraft({ kind: 'close_achieved', permissionsVerified: false, costsVerified: false, note: '' })
      return
    }
    if (action.kind === 'close_actual') {
      const verdict = getWorkOrderActualCloseVerdicts(detail)[0]
      if (!verdict) return
      setDraft({ kind: 'close_actual', verdict, reason: '' })
      return
    }
    if (action.transitionAction) {
      setDraft({ kind: 'transition', action: action.transitionAction, reason: '' })
    }
  }

  function refreshAfterError(): void {
    // 刷新后修订可能变化：确认动作换一个新 requestId，避免旧参数指纹被判 REQUEST_CONFLICT。
    if (draft?.kind === 'confirm') setConfirmRequestId(createWorkOrderRequestId())
    onRefresh()
  }

  async function submitDraft(): Promise<void> {
    if (!draft || submitting || inFlightRef.current) return
    if (validateWorkOrderActionDraft(detail, draft).length > 0) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    try {
      let nextDetail: WorkOrderDetailView
      if (draft.kind === 'confirm') {
        const requestId = confirmRequestId ?? createWorkOrderRequestId()
        const result = await window.ade.workOrders.confirm(
          buildWorkOrderConfirmRequest(detail, requestId)
        )
        nextDetail = result.detail
        setSuccess(describeWorkOrderConfirmSuccess(result))
      } else if (draft.kind === 'close_achieved' || draft.kind === 'close_actual') {
        const result = await window.ade.workOrders.close(buildWorkOrderCloseRequest(detail, draft))
        nextDetail = result.detail
        setSuccess(describeWorkOrderCloseSuccess(result))
      } else {
        const result = await window.ade.workOrders.transition(buildWorkOrderTransitionRequest(detail, draft))
        nextDetail = result.detail
        setSuccess(describeWorkOrderTransitionSuccess(result))
      }
      setDraft(null)
      setConfirmRequestId(null)
      onApplied(nextDetail)
    } catch (err: unknown) {
      // 失败不得显示成功：清掉任何旧成功文案，只显示分类后的可操作提示。
      setSuccess(null)
      setError(classifyWorkOrderActionError(err))
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <section
      data-testid="work-order-ceo-actions"
      className="space-y-3 rounded-2xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">CEO 操作</h3>
        <span className="text-[10px] text-fg-subtle">每次提交都带当前修订，宿主事务内重新判定</span>
      </div>
      <p className="text-[11px] text-fg-subtle break-all" data-testid="work-order-action-version">
        当前版本：修订 r{summary.revision} · 基线 v{summary.baselineVersion} · 状态{' '}
        {WORK_ORDER_STATE_LABEL[summary.state]}
      </p>
      {actions.length === 0 ? (
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          当前状态没有可用的 CEO 状态动作；改基线编辑不在本页，验收证据录入见「验收」面板。
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              data-testid={`work-order-action-${action.id}`}
              disabled={submitting || !action.available}
              title={action.unavailableReason ?? undefined}
              onClick={() => startAction(action)}
              className={`rounded-lg border px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer ${
                action.tone === 'primary'
                  ? 'border-primary/60 bg-selected text-foreground'
                  : action.tone === 'danger'
                    ? 'border-rose-500/40 bg-danger-surface text-danger-fg'
                    : 'border-border bg-surface text-foreground hover:bg-hover'
              }`}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
      {actions
        .filter((action) => !action.available && action.unavailableReason)
        .map((action) => (
          <p
            key={`unavailable-${action.id}`}
            data-testid={`work-order-action-unavailable-${action.id}`}
            className="text-[11px] leading-relaxed text-warning-fg break-words"
          >
            「{action.label}」暂不可用：{action.unavailableReason}
          </p>
        ))}

      {success && (
        <div
          role="status"
          data-testid="work-order-action-success"
          className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-success-surface px-3 py-2 text-[11px] leading-relaxed text-success-fg"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="break-words">{success}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="work-order-action-error"
          className="space-y-2 rounded-xl border border-rose-500/35 bg-danger-surface p-3 text-xs text-danger-fg"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{error.title}</p>
              <p className="break-words leading-relaxed">{error.message}</p>
              <p className="text-[11px] leading-relaxed break-words">{error.nextStep}</p>
              {error.code && (
                <p className="font-mono text-[10px] break-all">错误码：{error.code}</p>
              )}
            </div>
          </div>
          {error.requiresRefresh && (
            <button
              type="button"
              data-testid="work-order-action-refresh"
              onClick={refreshAfterError}
              disabled={submitting}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新详情
            </button>
          )}
        </div>
      )}

      {draft && preview && (
        <div
          role="dialog"
          aria-label={preview.dialogTitle}
          data-testid="work-order-action-confirm"
          className="space-y-3 rounded-xl border border-amber-500/35 bg-warning-surface/40 p-3 text-[11px] leading-relaxed"
        >
          <div className="space-y-1">
            <h4 className="text-sm font-semibold text-foreground">{preview.dialogTitle} · 二次确认</h4>
            <p className="text-fg-muted break-words">{preview.objectLine}</p>
            <p className="text-fg-subtle">{preview.versionLine}</p>
            <p className="text-fg-muted break-words">{preview.impactSummary}</p>
          </div>
          {preview.criteria.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium text-fg-muted">受影响条件（{preview.criteria.length} 项）</p>
              <ul className="space-y-1">
                {preview.criteria.map((criterion) => (
                  <li
                    key={criterion.criterionId}
                    className="rounded-lg border border-border bg-surface px-2 py-1 text-[11px] break-words"
                  >
                    <span className="mr-1 rounded border border-border px-1 text-[10px]">
                      {criterion.required ? '必需' : '可选'}
                    </span>
                    <span className="font-mono">{criterion.criterionId}</span> · {criterion.statement}
                    <div className="text-fg-subtle">{criterion.detail}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.blockers.length > 0 && (
            <ul
              data-testid="work-order-action-blockers"
              className="space-y-1 rounded-lg border border-rose-500/35 bg-danger-surface px-2 py-1 text-danger-fg"
            >
              {preview.blockers.map((blocker, index) => (
                <li key={index}>{blocker}</li>
              ))}
            </ul>
          )}
          {draft.kind === 'close_achieved' && (
            <div className="space-y-2">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  data-testid="work-order-check-permissions"
                  checked={draft.permissionsVerified}
                  onChange={(event) =>
                    setDraft({ ...draft, permissionsVerified: event.target.checked })
                  }
                />
                <span>已核对权限与授权（permissionsVerified）</span>
              </label>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  data-testid="work-order-check-costs"
                  checked={draft.costsVerified}
                  onChange={(event) => setDraft({ ...draft, costsVerified: event.target.checked })}
                />
                <span>已核对成本（costsVerified）</span>
              </label>
              <label className="block space-y-1">
                <span>备注（可选）</span>
                <textarea
                  aria-label="签收备注（可选）"
                  value={draft.note}
                  onChange={(event) => setDraft({ ...draft, note: event.target.value })}
                  rows={2}
                  className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
                />
              </label>
            </div>
          )}
          {draft.kind === 'close_actual' && (
            <div className="space-y-2">
              <fieldset className="space-y-1">
                <legend className="font-medium text-fg-muted">结案结论（按当前证据可选）</legend>
                {getWorkOrderActualCloseVerdicts(detail).map((verdict) => (
                  <label key={verdict} className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="work-order-actual-verdict"
                      checked={draft.verdict === verdict}
                      onChange={() => setDraft({ ...draft, verdict })}
                    />
                    <span>{WORK_ORDER_VERDICT_LABEL[verdict]}</span>
                  </label>
                ))}
              </fieldset>
              <label className="block space-y-1">
                <span>结案理由（必填）</span>
                <textarea
                  aria-label="结案理由（必填）"
                  data-testid="work-order-close-reason"
                  value={draft.reason}
                  onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                  rows={3}
                  className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
                />
              </label>
            </div>
          )}
          {draft.kind === 'transition' && (
            <label className="block space-y-1">
              <span>{preview.reasonLabel ?? '备注'}</span>
              <textarea
                aria-label={preview.reasonLabel ?? '理由'}
                data-testid="work-order-transition-reason"
                value={draft.reason}
                onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                rows={3}
                className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs"
              />
            </label>
          )}
          {draft.kind === 'confirm' && confirmRequestId && (
            <p className="text-[10px] text-fg-subtle break-all">
              请求标识：{confirmRequestId}（重试沿用同一标识，最多确认一次）
            </p>
          )}
          {validationErrors.length > 0 && (
            <ul
              role="alert"
              data-testid="work-order-action-validation"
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
              data-testid="work-order-action-submit"
              disabled={submitting || validationErrors.length > 0}
              aria-busy={submitting}
              onClick={() => void submitDraft()}
              className="rounded-lg border border-primary/60 bg-selected px-3 py-1.5 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              {submitting ? '提交中…' : '确认提交'}
            </button>
            <button
              type="button"
              data-testid="work-order-action-cancel-dialog"
              disabled={submitting}
              onClick={closeDialog}
              className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
