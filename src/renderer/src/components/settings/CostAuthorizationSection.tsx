import { useState, type FormEvent } from 'react'
import type { CostAuthorization, CostBillingMode } from '@shared/cost-authorization'
import type { ManagerCostSpendView } from '@shared/manager-contracts'
import {
  COST_BILLING_MODES_UI,
  COST_BILLING_MODE_HINT,
  COST_BILLING_MODE_LABEL,
  costAuthorizationStatusLabel,
  costAuthorizationStatusDetail,
  costAuthorizationSummary,
  costSpendSummary,
  describeCostDraft,
  formatManagerTime,
  formatUsd,
  type CostAuthorizationDraft,
  type CostRuntimeOption
} from '@renderer/lib/manager-settings-helpers'
import { runtimeStatusBadges } from '../chat/agent-switcher-helpers'
import { ROLE_META } from '../task-card/meta'

const fieldClass =
  'block w-full rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover disabled:opacity-60'
const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const dangerButton =
  'rounded-lg border border-rose-500/40 bg-danger-surface px-3 py-1.5 text-xs text-danger-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

const STATUS_BADGE: Record<CostAuthorization['status'], string> = {
  unconfirmed: 'bg-warning-surface text-warning-fg border-amber-500/35',
  active: 'bg-success-surface text-success-fg border-emerald-500/30',
  revoked: 'bg-danger-surface text-danger-fg border-rose-500/35'
}

const SAVE_LABEL: Record<CostAuthorization['status'], string> = {
  unconfirmed: '确认计费方式并启用',
  active: '保存修改并重新确认',
  revoked: '重新确认并恢复授权'
}

/** 保存按钮文案：默认授权下是「替换默认授权」，不用「已生效」口径（V1.5 默认放开）。 */
function saveLabel(snapshot: CostAuthorization): string {
  if (snapshot.status === 'active' && snapshot.origin === 'default') return '确认计费方式并替换默认授权'
  return SAVE_LABEL[snapshot.status]
}

export interface CostAuthorizationSectionProps {
  snapshot: CostAuthorization
  draft: CostAuthorizationDraft
  spend: ManagerCostSpendView
  runtimeOptions: CostRuntimeOption[]
  saving: boolean
  error: string | null
  notice: string | null
  conflict: { latest: CostAuthorization; message: string } | null
  onDraftChange: (mutator: (draft: CostAuthorizationDraft) => CostAuthorizationDraft) => void
  onSave: () => void
  onForceSave: () => void
  onDiscardDraft: () => void
  onRevoke: () => void
  onGoToCostDetails: () => void
  onGoToProductionBudget: () => void
}

/**
 * 费用授权区（UX-05 / UX-07 / INT-16 UI）：
 * 服务器快照与草稿分开呈现；计费模式三分支只渲染当前模式的有效字段；
 * 错误原文来自宿主，界面不复制一套业务判断。
 */
export function CostAuthorizationSection(props: CostAuthorizationSectionProps) {
  const {
    snapshot,
    draft,
    spend,
    runtimeOptions,
    saving,
    error,
    notice,
    conflict,
    onDraftChange,
    onSave,
    onForceSave,
    onDiscardDraft,
    onRevoke,
    onGoToCostDetails,
    onGoToProductionBudget
  } = props
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  const summary = costAuthorizationSummary(snapshot)
  const spendSummary = costSpendSummary(snapshot, spend)
  const draftSummary = describeCostDraft(draft)

  const setMode = (mode: CostBillingMode): void => {
    onDraftChange((current) => ({ ...current, billingMode: mode }))
  }
  const toggleRuntime = (id: string): void => {
    onDraftChange((current) => ({
      ...current,
      allowedRuntimeIds: current.allowedRuntimeIds.includes(id)
        ? current.allowedRuntimeIds.filter((candidate) => candidate !== id)
        : [...current.allowedRuntimeIds, id]
    }))
  }
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    onSave()
  }

  return (
    <section
      id="project-settings-cost"
      data-testid="cost-authorization-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">费用授权</h2>
          <p className="text-[11px] text-fg-subtle">
            现阶段费用授权只控制 Manager 的模型调用。Worker 的生产预算、工具费用与预占记录走独立入口，
            不由这里授权。
          </p>
        </div>
        <span
          data-testid="cost-status"
          className={`text-[11px] font-medium px-2 py-0.5 rounded-full border shrink-0 ${STATUS_BADGE[snapshot.status]}`}
        >
          {costAuthorizationStatusLabel(snapshot)}
        </span>
      </header>

      <p className="text-[11px] text-fg-subtle leading-relaxed">{costAuthorizationStatusDetail(snapshot)}</p>

      <div className="rounded-xl border border-border bg-panel/60 p-3 space-y-2">
        <h3 className="text-xs font-semibold text-foreground">当前授权（服务器快照）</h3>
        <dl data-testid="cost-snapshot-summary" className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
          {summary.map((item) => (
            <div key={item.label} className="flex gap-2 min-w-0">
              <dt className="text-fg-muted shrink-0">{item.label}</dt>
              <dd className="text-foreground break-all">{item.value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-[10px] text-fg-muted">
          更新时间：{formatManagerTime(snapshot.updatedAt)}
          {snapshot.revokedAt ? ` · 撤销于 ${formatManagerTime(snapshot.revokedAt)}` : ''}
        </p>
      </div>

      <div data-testid="cost-spend-summary" className="rounded-xl border border-border bg-panel/60 p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="text-fg-muted">
            已结算 <span className="text-foreground font-medium">{formatUsd(spendSummary.settledUsd)}</span>
          </span>
          <span className="text-fg-muted">
            预占 <span className="text-foreground font-medium">{formatUsd(spendSummary.reservedUsd)}</span>
          </span>
          <span className="text-fg-muted">
            剩余{' '}
            <span className="text-foreground font-medium">
              {spendSummary.remainingUsd !== null ? formatUsd(spendSummary.remainingUsd) : '不适用（仅按量付费计算）'}
            </span>
          </span>
          <span className="text-fg-muted">
            待对账（过期未核销）{' '}
            <span className={spendSummary.expiredCount > 0 ? 'text-warning-fg font-medium' : 'text-foreground'}>
              {spendSummary.expiredCount} 条
            </span>
          </span>
          {snapshot.billingMode === 'subscription' && (
            <span className="text-fg-muted">
              订阅今日调用 <span className="text-foreground">{spendSummary.subscriptionCallsToday}</span>
              {snapshot.subscription?.dailyCallLimit != null
                ? ` / ${snapshot.subscription.dailyCallLimit} 次`
                : ' 次（未设次数上限）'}
              {spendSummary.subscriptionRemainingCalls !== null
                ? ` · 剩余 ${spendSummary.subscriptionRemainingCalls} 次`
                : ''}
            </span>
          )}
        </div>
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          无回执的金额保留未知，不按 0 计入，也不当作免费；订阅额度内的调用无法分摊时同样保持未知。
          结算实际金额须由人明确录入或来自可信凭证，不会把预占上限自动当作实际金额。
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryButton} onClick={onGoToCostDetails} data-testid="cost-go-details">
            前往费用预占与对账（{spendSummary.expiredCount > 0 ? '有未对账预占' : '生产费用预占'}）
          </button>
          <button
            type="button"
            className={secondaryButton}
            onClick={onGoToProductionBudget}
            data-testid="cost-go-production-budget"
          >
            Worker 生产预算（独立入口）
          </button>
        </div>
      </div>

      {conflict && (
        <div
          role="alert"
          data-testid="cost-conflict"
          className="rounded-xl border border-rose-500/40 bg-danger-surface p-3 space-y-2 text-danger-fg"
        >
          <p className="font-medium">授权冲突：{conflict.message}</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
            <div className="rounded-lg border border-border bg-panel/70 p-2 space-y-1">
              <p className="font-semibold text-foreground">
                最新服务器授权（{costAuthorizationStatusLabel(conflict.latest)}）
              </p>
              {costAuthorizationSummary(conflict.latest).map((item) => (
                <p key={item.label} className="break-all text-foreground">
                  <span className="text-fg-muted">{item.label}：</span>
                  {item.value}
                </p>
              ))}
            </div>
            <div className="rounded-lg border border-border bg-panel/70 p-2 space-y-1">
              <p className="font-semibold text-foreground">你的草稿（尚未写入）</p>
              {draftSummary.map((item) => (
                <p key={item.label} className="break-all text-foreground">
                  <span className="text-fg-muted">{item.label}：</span>
                  {item.value}
                </p>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryButton} onClick={onForceSave} disabled={saving} data-testid="cost-force-save">
              以当前草稿重新确认（覆盖最新授权）
            </button>
            <button type="button" className={secondaryButton} onClick={onDiscardDraft} disabled={saving} data-testid="cost-adopt-latest">
              放弃草稿，采用最新授权
            </button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" data-testid="cost-error" className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-danger-fg break-words">
          宿主未接受：{error}
        </p>
      )}
      {notice && (
        <p role="status" data-testid="cost-notice" className="rounded-lg border border-emerald-500/30 bg-success-surface px-3 py-2 text-success-fg break-words">
          {notice}
        </p>
      )}

      <form onSubmit={handleSubmit} className="rounded-xl border border-border bg-panel/60 p-3 space-y-3">
        <fieldset className="space-y-2">
          <legend className="text-xs font-semibold text-foreground">计费方式（三选一）</legend>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {COST_BILLING_MODES_UI.map((mode) => (
              <label
                key={mode}
                className={`flex items-start gap-2 rounded-lg border p-2 cursor-pointer ${
                  draft.billingMode === mode ? 'border-primary bg-selected' : 'border-border bg-card'
                }`}
              >
                <input
                  type="radio"
                  name="cost-billing-mode"
                  value={mode}
                  data-testid={`cost-mode-${mode}`}
                  checked={draft.billingMode === mode}
                  disabled={saving}
                  onChange={() => setMode(mode)}
                  className="mt-0.5"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block text-xs font-medium text-foreground">
                    {COST_BILLING_MODE_LABEL[mode]}
                  </span>
                  <span className="block text-[10px] text-fg-subtle leading-relaxed">
                    {COST_BILLING_MODE_HINT[mode]}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="space-y-1.5">
          <legend className="text-xs font-semibold text-foreground">允许的运行时（可多选）</legend>
          {runtimeOptions.length === 0 ? (
            <p className="text-[11px] text-fg-muted">还没有已探测到的运行时；可先重新探测运行环境，再选择允许范围。</p>
          ) : (
            <div className="space-y-1.5">
              {runtimeOptions.map((option) => {
                const checked = draft.allowedRuntimeIds.includes(option.id)
                return (
                  <label
                    key={option.id}
                    className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer ${
                      checked ? 'border-primary/60 bg-selected' : 'border-border bg-card'
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid={`cost-runtime-${option.id}`}
                      checked={checked}
                      disabled={saving}
                      onChange={() => toggleRuntime(option.id)}
                      className="mt-0.5"
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium text-foreground">{option.label}</span>
                        {option.probe ? (
                          runtimeStatusBadges(option.probe).map((badge) => (
                            <span
                              key={badge.label}
                              title={badge.title}
                              className={`text-[10px] px-1.5 py-0.5 rounded-md border ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                          ))
                        ) : (
                          <span className="text-[10px] px-1.5 py-0.5 rounded-md border border-border text-fg-muted">
                            {option.authorized ? '已授权，当前未探测到' : '尚无探测结果'}
                          </span>
                        )}
                        {option.boundRoles.length > 0 && (
                          <span className="text-[10px] text-fg-subtle">
                            已绑定：{option.boundRoles.map((role) => ROLE_META[role].label).join('、')}
                          </span>
                        )}
                      </span>
                      <span className="block text-[10px] text-fg-muted break-all">
                        {option.id}
                        {option.probe?.note ? ` · ${option.probe.note}` : ''}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </fieldset>

        {draft.billingMode === 'free' && (
          <label
            data-testid="cost-free-branch"
            className="flex items-start gap-2 rounded-lg border border-border bg-card p-2.5 cursor-pointer"
          >
            <input
              type="checkbox"
              data-testid="cost-free-confirm"
              checked={draft.freeConfirmed}
              disabled={saving}
              onChange={(event) => onDraftChange((current) => ({ ...current, freeConfirmed: event.target.checked }))}
              className="mt-0.5"
            />
            <span className="text-[11px] text-foreground leading-relaxed">
              我明确确认：所选运行时不会产生外部扣费（本地免费执行，费用记 0）。
              不再免费时必须改选订阅或按量付费，不能静默切换。
            </span>
          </label>
        )}

        {draft.billingMode === 'subscription' && (
          <div data-testid="cost-subscription-branch" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">订阅额度来源（必填）</span>
              <input
                className={fieldClass}
                data-testid="cost-subscription-source"
                value={draft.subscriptionSource}
                disabled={saving}
                maxLength={120}
                placeholder="例如：ChatGPT Plus 订阅、Codex 团队席位"
                onChange={(event) =>
                  onDraftChange((current) => ({ ...current, subscriptionSource: event.target.value }))
                }
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">每日调用上限（可留空）</span>
              <input
                className={fieldClass}
                data-testid="cost-subscription-daily-limit"
                type="number"
                min={0}
                step={1}
                value={draft.subscriptionDailyCallLimit}
                disabled={saving}
                placeholder="留空 = 不按次数限制"
                onChange={(event) =>
                  onDraftChange((current) => ({
                    ...current,
                    subscriptionDailyCallLimit: event.target.value
                  }))
                }
              />
            </label>
            <p className="sm:col-span-2 text-[11px] text-fg-subtle leading-relaxed">
              留空表示不按次数限制；0 表示当日不允许调用。每日调用次数按 UTC 自然日重置。
              订阅额度内的费用无法分摊时保持未知，不按免费计入实际支出。
            </p>
          </div>
        )}

        {draft.billingMode === 'pay_as_you_go' && (
          <div data-testid="cost-payg-branch" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">额外支出上限（USD，必填）</span>
              <input
                className={fieldClass}
                data-testid="cost-extra-cap"
                type="number"
                min={0}
                step="0.01"
                value={draft.extraSpendCapUsd}
                disabled={saving}
                placeholder="0 表示禁止新增扣费"
                onChange={(event) =>
                  onDraftChange((current) => ({ ...current, extraSpendCapUsd: event.target.value }))
                }
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">单次调用上限（USD，必填）</span>
              <input
                className={fieldClass}
                data-testid="cost-per-call-cap"
                type="number"
                min={0}
                step="0.01"
                value={draft.perCallCapUsd}
                disabled={saving}
                placeholder="可信的单次调用上限"
                onChange={(event) =>
                  onDraftChange((current) => ({ ...current, perCallCapUsd: event.target.value }))
                }
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="text-[11px] text-fg-muted">单次上限依据（必填）</span>
              <input
                className={fieldClass}
                data-testid="cost-per-call-evidence"
                value={draft.perCallCapEvidenceRef}
                disabled={saving}
                maxLength={500}
                placeholder="外部强制额度，或单次用量 × 单价的算法"
                onChange={(event) =>
                  onDraftChange((current) => ({
                    ...current,
                    perCallCapEvidenceRef: event.target.value
                  }))
                }
              />
            </label>
            <p className="sm:col-span-2 text-[11px] text-fg-subtle leading-relaxed">
              按量付费目前只支持 USD，不自动折算其他币种。调用前按可信单次上限原子预占；
              额外支出上限为 0 禁止新增扣费；结果不明时保留待对账，对账前会拦截新的付费调用。
            </p>
          </div>
        )}

        <label className="block space-y-1">
          <span className="text-[11px] text-fg-muted">备注（可选）</span>
          <input
            className={fieldClass}
            data-testid="cost-note"
            value={draft.note}
            disabled={saving}
            maxLength={500}
            placeholder="给这份授权留一句说明"
            onChange={(event) => onDraftChange((current) => ({ ...current, note: event.target.value }))}
          />
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={primaryButton} disabled={saving} data-testid="cost-save">
            {saving ? '保存中…' : saveLabel(snapshot)}
          </button>
          <button type="button" className={secondaryButton} disabled={saving} onClick={onDiscardDraft} data-testid="cost-discard">
            还原为已保存授权
          </button>
          {snapshot.status !== 'revoked' &&
            (confirmRevoke ? (
              <>
                <button
                  type="button"
                  className={dangerButton}
                  disabled={saving}
                  data-testid="cost-revoke-confirm"
                  onClick={() => {
                    setConfirmRevoke(false)
                    onRevoke()
                  }}
                >
                  确认撤销费用授权
                </button>
                <button type="button" className={secondaryButton} onClick={() => setConfirmRevoke(false)}>
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className={dangerButton}
                disabled={saving}
                data-testid="cost-revoke"
                onClick={() => setConfirmRevoke(true)}
              >
                撤销费用授权
              </button>
            ))}
        </div>
        <p className="text-[10px] text-fg-muted">
          撤销费用授权与撤销 Manager 自动管理权限是两件独立的事。撤销后已发生的预占与费用仍保留，待你继续对账。
        </p>
      </form>
    </section>
  )
}
