import { useEffect } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'

const primaryButton =
  'rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

/**
 * 切换项目前的未保存草稿守卫（UX-07）：
 * 只有当前项目有未保存的 Manager 设置或费用授权草稿时才出现，三选一：保存并切换 / 放弃更改并切换 / 返回。
 * 目标项目的数据只在离开当前项目后才加载，绝不把 A 项目的草稿带进 B 项目。
 */
export function ProjectSwitchGuardModal() {
  const pending = useManagerSettingsStore((s) => s.pendingProjectSwitch)
  const savingManager = useManagerSettingsStore((s) => s.managerSaving)
  const savingCost = useManagerSettingsStore((s) => s.costSaving)
  const error = useManagerSettingsStore((s) => s.managerError ?? s.costError)
  const projects = useAdeStore((s) => s.projects)
  const managerDirty = useManagerSettingsStore((s) => s.isManagerDirty())
  const costDirty = useManagerSettingsStore((s) => s.isCostDirty())

  useEffect(() => {
    if (!pending) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') useManagerSettingsStore.getState().cancelProjectSwitch()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pending])

  if (!pending) return null

  const busy = savingManager || savingCost
  const fromName = projects.find((project) => project.id === pending.from)?.name ?? pending.from
  const toName = projects.find((project) => project.id === pending.to)?.name ?? pending.to

  const saveAndSwitch = async (): Promise<void> => {
    const ok = await useManagerSettingsStore.getState().saveDraftsForSwitch()
    if (!ok) return
    const target = useManagerSettingsStore.getState().pendingProjectSwitch?.to
    if (!target) return
    useManagerSettingsStore.getState().clearAfterSwitch()
    await useAdeStore.getState().loadProjectData(target)
  }

  const discardAndSwitch = async (): Promise<void> => {
    const target = pending.to
    useManagerSettingsStore.getState().clearAfterSwitch()
    await useAdeStore.getState().loadProjectData(target)
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-switch-guard-title"
        data-testid="project-switch-guard"
        className="w-full max-w-md rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
      >
        <div className="flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-warning-fg shrink-0 mt-0.5" />
          <h2 id="project-switch-guard-title" className="text-sm font-semibold text-foreground">
            切换项目前，当前项目有未保存的修改
          </h2>
        </div>
        <p className="text-[11px] text-fg-subtle leading-relaxed">
          从「{fromName}」切换到「{toName}」前请先决定：
          {managerDirty ? ' Manager 设置草稿' : ''}
          {managerDirty && costDirty ? '、' : ''}
          {costDirty ? '费用授权草稿' : ''}
          尚未保存。保存失败时会留在当前项目并保留草稿；不会把当前项目的授权带入目标项目。
        </p>
        {error && (
          <p
            role="alert"
            data-testid="project-switch-guard-error"
            className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-danger-fg break-words"
          >
            保存失败，未切换项目：{error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button
            type="button"
            className={primaryButton}
            disabled={busy}
            data-testid="project-switch-save"
            onClick={() => void saveAndSwitch()}
          >
            {busy ? '正在保存…' : '保存并切换'}
          </button>
          <button
            type="button"
            className={secondaryButton}
            disabled={busy}
            data-testid="project-switch-discard"
            onClick={() => void discardAndSwitch()}
          >
            放弃更改并切换
          </button>
          <button
            type="button"
            className={secondaryButton}
            disabled={busy}
            data-testid="project-switch-cancel"
            onClick={() => useManagerSettingsStore.getState().cancelProjectSwitch()}
          >
            返回
          </button>
        </div>
      </div>
    </div>
  )
}
