import { useState } from 'react'
import { useBotStore } from '@renderer/store/useBotStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import {
  AUTO_POLICY_KEYS,
  MANAGER_ENABLE_META,
  MANAGER_LIMIT_META,
  MANAGER_POLICY_META,
  describeManagerDraftChanges,
  effectiveMaxConcurrentTaskRuns,
  formatManagerConcurrency,
  formatManagerLimit,
  formatManagerTime,
  managerBudgetImpactText,
  type AutoPolicyKey
} from '@renderer/lib/manager-settings-helpers'
import { BotPauseButton } from '../bot/BotPauseButton'
import { BotResumeActionButton } from '../bot/BotResumeActionButton'

const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const dangerButton =
  'rounded-lg border border-rose-500/40 bg-danger-surface px-3 py-1.5 text-xs text-danger-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const fieldClass =
  'block w-28 rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover disabled:opacity-60'

/** 项目设置 → Manager 策略全量配置（UX-05）：所有开关、三个上限（含蜂群调度并发上限）、授权摘要与撤销/暂停。 */
export function ManagerSettingsSection({ paused }: { paused: boolean }) {
  const view = useManagerSettingsStore((s) => s.view)
  const draft = useManagerSettingsStore((s) => s.managerDraft)
  const saving = useManagerSettingsStore((s) => s.managerSaving)
  const error = useManagerSettingsStore((s) => s.managerError)
  const notice = useManagerSettingsStore((s) => s.managerNotice)
  const conflict = useManagerSettingsStore((s) => s.managerConflict)
  const updateDraft = useManagerSettingsStore((s) => s.updateManagerDraft)
  const saveManager = useManagerSettingsStore((s) => s.saveManager)
  const discardDraft = useManagerSettingsStore((s) => s.discardManagerDraft)
  const revokeManager = useManagerSettingsStore((s) => s.revokeManagerAuthorizations)
  const [confirmRevoke, setConfirmRevoke] = useState(false)

  if (!view || !draft) return null

  const rows = describeManagerDraftChanges(view.settings, draft)
  const dirty = rows.length > 0
  const conflictRows = conflict ? describeManagerDraftChanges(conflict, draft) : []
  const savedScope = AUTO_POLICY_KEYS.filter((key) => view.settings.policy[key]).map(
    (key) => MANAGER_POLICY_META[key].label
  )
  const toggleAuto = (key: AutoPolicyKey): void => {
    updateDraft((current) => ({ ...current, policy: { ...current.policy, [key]: !current.policy[key] } }))
  }

  return (
    <section
      id="project-settings-manager"
      data-testid="manager-settings-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="space-y-1">
        <h2 className="text-sm font-semibold text-foreground">Manager</h2>
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          启用 Manager 与自动动作授权是两件独立的事：启用后可以对话、查询与提出计划；自动动作默认开启，可在下方逐项关闭。
          对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行。
        </p>
        <p data-testid="manager-version" className="text-[11px] text-fg-muted">
          设置版本 v{view.revision} · 最后修改 {formatManagerTime(view.updatedAt)} · 修改人{' '}
          {view.lastModifiedBy ?? '尚未修改'}
        </p>
      </header>

      <div className="rounded-xl border border-border bg-panel/60 p-3 space-y-2">
        <label className="flex items-start gap-2 cursor-pointer">
          <input
            type="checkbox"
            data-testid="manager-enabled"
            checked={draft.enabled}
            disabled={saving}
            onChange={(event) => updateDraft((current) => ({ ...current, enabled: event.target.checked }))}
            className="mt-0.5"
          />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-xs font-semibold text-foreground">{MANAGER_ENABLE_META.label}</span>
            <span className="block text-[11px] text-fg-subtle leading-relaxed">{MANAGER_ENABLE_META.impact}</span>
          </span>
        </label>
      </div>

      <div className="rounded-xl border border-border bg-panel/60 p-3 space-y-2">
        <h3 className="text-xs font-semibold text-foreground">自动动作授权（逐项开关）</h3>
        {AUTO_POLICY_KEYS.map((key) => (
          <label key={key} className="flex items-start gap-2 cursor-pointer border-t border-border pt-2 first:border-t-0 first:pt-0">
            <input
              type="checkbox"
              data-testid={`manager-policy-${key}`}
              checked={draft.policy[key]}
              disabled={saving}
              onChange={() => toggleAuto(key)}
              className="mt-0.5"
            />
            <span className="min-w-0 space-y-0.5">
              <span className="block text-xs font-medium text-foreground">{MANAGER_POLICY_META[key].label}</span>
              <span className="block text-[11px] text-fg-subtle leading-relaxed">
                {MANAGER_POLICY_META[key].impact}
              </span>
            </span>
          </label>
        ))}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 border-t border-border pt-2">
          <label className="space-y-1">
            <span className="block text-[11px] text-fg-muted">{MANAGER_LIMIT_META.maxRecoveryAttempts.label}</span>
            <input
              className={fieldClass}
              data-testid="manager-max-recovery"
              type="number"
              min={0}
              step={1}
              value={draft.maxRecoveryAttempts}
              disabled={saving}
              onChange={(event) =>
                updateDraft((current) => ({ ...current, maxRecoveryAttempts: event.target.value }))
              }
            />
            <span data-testid="manager-max-recovery-hint" className="block text-[10px] text-fg-subtle">
              {formatManagerLimit(draft.maxRecoveryAttempts)} · {MANAGER_LIMIT_META.maxRecoveryAttempts.impact}
            </span>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-fg-muted">{MANAGER_LIMIT_META.maxAdditionalTasks.label}</span>
            <input
              className={fieldClass}
              data-testid="manager-max-additional"
              type="number"
              min={0}
              step={1}
              value={draft.maxAdditionalTasks}
              disabled={saving}
              onChange={(event) =>
                updateDraft((current) => ({ ...current, maxAdditionalTasks: event.target.value }))
              }
            />
            <span data-testid="manager-max-additional-hint" className="block text-[10px] text-fg-subtle">
              {formatManagerLimit(draft.maxAdditionalTasks)} · {MANAGER_LIMIT_META.maxAdditionalTasks.impact}
            </span>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] text-fg-muted">{MANAGER_LIMIT_META.maxConcurrentTaskRuns.label}</span>
            <input
              className={fieldClass}
              data-testid="manager-max-concurrent-runs"
              type="number"
              min={1}
              max={8}
              step={1}
              value={draft.maxConcurrentTaskRuns}
              disabled={saving}
              onChange={(event) =>
                updateDraft((current) => ({ ...current, maxConcurrentTaskRuns: event.target.value }))
              }
            />
            <span data-testid="manager-max-concurrent-runs-hint" className="block text-[10px] text-fg-subtle">
              {formatManagerConcurrency(draft.maxConcurrentTaskRuns)} ·{' '}
              {MANAGER_LIMIT_META.maxConcurrentTaskRuns.impact}
            </span>
          </label>
        </div>
      </div>

      <div
        data-testid="manager-authorization-summary"
        className="rounded-xl border border-border bg-panel/60 p-3 space-y-1"
      >
        <h3 className="text-xs font-semibold text-foreground">本项目授权摘要（已保存）</h3>
        <p className="text-[11px] text-foreground leading-relaxed">
          有效范围：{savedScope.length > 0 ? savedScope.join('、') : '未授权任何自动动作'}
        </p>
        <p className="text-[11px] text-foreground">
          最大恢复次数：{formatManagerLimit(view.settings.policy.maxRecoveryAttempts)} · 最大新增任务数：
          {formatManagerLimit(view.settings.policy.maxAdditionalTasks)} · 并发任务上限：
          {formatManagerConcurrency(
            effectiveMaxConcurrentTaskRuns(view.settings.policy.maxConcurrentTaskRuns)
          )}
        </p>
        <p className="text-[11px] text-fg-subtle">
          最后修改时间：{formatManagerTime(view.updatedAt)} · 修改人：{view.lastModifiedBy ?? '尚未修改'}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={primaryButton}
          disabled={saving || !dirty}
          data-testid="manager-save"
          onClick={() => void saveManager()}
        >
          {saving ? '保存中…' : '保存 Manager 设置'}
        </button>
        {!paused ? (
          <BotPauseButton
            label="暂停自动动作"
            title="暂停自动动作（与对话输入舱的暂停控件相同）"
            disabled={saving}
            onPause={() => void useBotStore.getState().pause(view.projectId)}
          />
        ) : (
          <>
            <span className="text-[11px] text-warning-fg">已暂停：不领取新事件、不执行自动动作；CEO 对话仍可用。</span>
            <BotResumeActionButton projectId={view.projectId} />
          </>
        )}
        {confirmRevoke ? (
          <>
            <button
              type="button"
              className={dangerButton}
              disabled={saving}
              data-testid="manager-revoke-confirm"
              onClick={() => {
                setConfirmRevoke(false)
                void revokeManager()
              }}
            >
              确认撤销授权（关闭全部自动动作开关）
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
            data-testid="manager-revoke"
            onClick={() => setConfirmRevoke(true)}
          >
            撤销授权
          </button>
        )}
        {dirty && (
          <button
            type="button"
            className={secondaryButton}
            disabled={saving}
            data-testid="manager-discard"
            onClick={discardDraft}
          >
            放弃未保存修改
          </button>
        )}
      </div>
      <p className="text-[10px] text-fg-muted leading-relaxed">
        撤销授权会把全部自动动作开关关闭并写审计（设置版本递增）；Manager 对话能力不受影响。
        撤销费用授权是费用授权区的独立操作。
      </p>

      <div
        data-testid="manager-impact-preview"
        className="rounded-xl border border-border bg-panel/60 p-3 space-y-1.5"
      >
        <h3 className="text-xs font-semibold text-foreground">保存前影响预览（权限、范围与预算）</h3>
        {rows.length === 0 ? (
          <p className="text-[11px] text-fg-muted">尚未修改：改动并保存后才会写入并记录审计。</p>
        ) : (
          <ul className="space-y-1.5">
            {rows.map((row) => (
              <li key={row.field} className="text-[11px] leading-relaxed border-t border-border pt-1.5 first:border-t-0 first:pt-0">
                <p className="text-foreground font-medium">
                  {row.label}：<span className="text-fg-muted">{row.before}</span> → {row.after}
                </p>
                <p className="text-fg-subtle">{row.impact}</p>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[11px] text-fg-subtle leading-relaxed">{managerBudgetImpactText(view.costAuthorization)}</p>
      </div>

      {conflict && (
        <div
          role="alert"
          data-testid="manager-conflict"
          className="rounded-xl border border-rose-500/40 bg-danger-surface p-3 space-y-2 text-danger-fg"
        >
          <p className="font-medium">{error ?? '设置已被其他窗口修改，请刷新后重试'}</p>
          <p className="text-[11px]">
            服务器最新版本 v{view.revision}（{formatManagerTime(view.updatedAt)}）。你的草稿已保留，下面是草稿与最新版本的差异：
          </p>
          {conflictRows.length === 0 ? (
            <p className="text-[11px] text-foreground">草稿与服务器最新版本一致，可以直接重新保存。</p>
          ) : (
            <ul className="space-y-1">
              {conflictRows.map((row) => (
                <li key={row.field} className="text-[11px] text-foreground">
                  {row.label}：服务器 {row.before} → 你的草稿 {row.after}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primaryButton}
              disabled={saving}
              data-testid="manager-conflict-resave"
              onClick={() => void saveManager()}
            >
              保留草稿并基于 v{view.revision} 重新保存
            </button>
            <button
              type="button"
              className={secondaryButton}
              disabled={saving}
              data-testid="manager-conflict-discard"
              onClick={discardDraft}
            >
              放弃草稿，采用最新设置
            </button>
          </div>
        </div>
      )}

      {!conflict && error && (
        <p role="alert" data-testid="manager-error" className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-danger-fg break-words">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" data-testid="manager-notice" className="rounded-lg border border-emerald-500/30 bg-success-surface px-3 py-2 text-success-fg break-words">
          {notice}
        </p>
      )}
    </section>
  )
}
