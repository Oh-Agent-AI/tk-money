import { NightShiftSection } from './NightShiftSection'
import { useEffect, useMemo } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { getProjectBoardTabLabel } from '@renderer/lib/workspace-views'
import { buildCostRuntimeOptions } from '@renderer/lib/manager-settings-helpers'
import { ManagerSettingsSection } from './ManagerSettingsSection'
import { ManagerRuntimeSection } from './ManagerRuntimeSection'
import { ManagerEventsSection } from './ManagerEventsSection'
import { CostAuthorizationSection } from './CostAuthorizationSection'
import { RuntimeFallbackSection } from './RuntimeFallbackSection'
import { BrowserSourceAuthorizationSection } from './BrowserSourceAuthorizationSection'
import { TeamMemorySettingsSection } from './TeamMemorySettingsSection'
import { ProjectPackCandidateSection } from './ProjectPackCandidateSection'
import { ProjectDirectorySettingsSection } from './ProjectDirectorySettingsSection'
import { ProjectMemorySettingsSection } from './ProjectMemorySettingsSection'

const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

/**
 * 项目看板 → 项目设置（INT-11B）。
 * 管理视图并入看板，不新增左栏导航：Manager、运行环境、费用授权、待人工恢复的事件。
 */
export function ProjectSettingsPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const selectedProject = useAdeStore(
    (s) => s.projects.find((project) => project.id === s.selectedProjectId) ?? null
  )
  const projectName = selectedProject?.name ?? null
  const view = useManagerSettingsStore((s) => s.view)
  const loading = useManagerSettingsStore((s) => s.loading)
  const loadError = useManagerSettingsStore((s) => s.loadError)
  const paused = useBotStore((s) => s.status?.state === 'paused')

  const costDraft = useManagerSettingsStore((s) => s.costDraft)
  const costSaving = useManagerSettingsStore((s) => s.costSaving)
  const costError = useManagerSettingsStore((s) => s.costError)
  const costNotice = useManagerSettingsStore((s) => s.costNotice)
  const costConflict = useManagerSettingsStore((s) => s.costConflict)

  useEffect(() => {
    if (selectedProjectId) void useManagerSettingsStore.getState().openProject(selectedProjectId)
  }, [selectedProjectId])

  // 事件列表后台刷新：只调用 listManualEvents 更新事件区，不重拉设置、不覆盖任何草稿（UX-07）。
  useEffect(() => {
    if (!selectedProjectId) return
    const timer = window.setInterval(() => {
      const state = useManagerSettingsStore.getState()
      if (state.projectId === selectedProjectId) void state.refreshManualEvents(selectedProjectId)
    }, 10_000)
    return () => window.clearInterval(timer)
  }, [selectedProjectId])

  const runtimeOptions = useMemo(
    () => (view ? buildCostRuntimeOptions(view, costDraft) : []),
    [view, costDraft]
  )

  if (!selectedProjectId) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6 text-xs text-fg-muted">
        请先选择项目。
      </div>
    )
  }

  if ((!view || view.projectId !== selectedProjectId) && loading) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center gap-2 p-6 text-xs text-fg-muted">
        <Loader2 className="w-4 h-4 animate-spin" />
        项目设置加载中…
      </div>
    )
  }

  if (!view || view.projectId !== selectedProjectId) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-6">
        <div className="mx-auto max-w-xl rounded-2xl border border-border bg-card p-4 space-y-3 text-xs">
          <div className="flex items-start gap-2 text-danger-fg">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="break-words">{loadError ?? '项目设置暂时不可用'}</span>
          </div>
          <button
            type="button"
            className={secondaryButton}
            onClick={() => void useManagerSettingsStore.getState().load(selectedProjectId)}
          >
            重新读取项目设置
          </button>
        </div>
      </div>
    )
  }

  const costView = {
    snapshot: view.costAuthorization,
    draft: costDraft ?? null
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground">
      <div className="max-w-4xl mx-auto w-full p-5 space-y-4">
        <div className="space-y-1">
          <h1 className="text-base font-semibold text-foreground">{getProjectBoardTabLabel('settings')}</h1>
          <p className="text-[11px] text-fg-subtle">
            项目：{projectName ?? selectedProjectId} · 设置版本 v{view.revision} · 修改人{' '}
            {view.lastModifiedBy ?? '尚未修改'}
          </p>
        </div>

        {loadError && (
          <p
            role="alert"
            className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-xs text-danger-fg break-words"
          >
            刷新项目设置失败：{loadError}。当前显示的是上一次成功读取的快照。
          </p>
        )}

        <ManagerSettingsSection paused={paused} />
        <ManagerRuntimeSection />
        <NightShiftSection key={selectedProjectId} projectId={selectedProjectId} />
        {costView.draft && (
          <CostAuthorizationSection
            snapshot={view.costAuthorization}
            draft={costView.draft}
            spend={view.costSpend}
            runtimeOptions={runtimeOptions}
            saving={costSaving}
            error={costError}
            notice={costNotice}
            conflict={costConflict}
            onDraftChange={(mutator) => useManagerSettingsStore.getState().updateCostDraft(mutator)}
            onSave={() => void useManagerSettingsStore.getState().saveCost()}
            onForceSave={() => void useManagerSettingsStore.getState().saveCost({ force: true })}
            onDiscardDraft={() => useManagerSettingsStore.getState().discardCostDraft()}
            onRevoke={() => void useManagerSettingsStore.getState().revokeCost()}
            onGoToCostDetails={() => useUiShellStore.getState().setProjectBoardTab('okr')}
            onGoToProductionBudget={() => useUiShellStore.getState().setProjectBoardTab('okr')}
          />
        )}
        <RuntimeFallbackSection projectId={selectedProjectId} />
        <BrowserSourceAuthorizationSection />
        <ProjectDirectorySettingsSection project={selectedProject} />
        {selectedProject && (
          <ProjectPackCandidateSection key={JSON.stringify([selectedProject.id, selectedProject.projectDir])}
            projectId={selectedProject.id} />
        )}
        <ProjectMemorySettingsSection projectId={selectedProjectId} />
        <TeamMemorySettingsSection projectId={selectedProjectId} />
        <ManagerEventsSection />
      </div>
    </div>
  )
}
