import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bell,
  Bot,
  Check,
  ChevronDown,
  Globe,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  PanelRightClose
} from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useBotStore } from '@renderer/store/useBotStore'
import {
  DEFAULT_BOT_NAME,
  GLOBAL_SCOPE_LABEL,
  GLOBAL_VIEWS,
  PROJECT_SPACE_LABEL,
  PROJECT_VIEWS,
  VIEW_EMOJI,
  getViewLabel
} from '@renderer/lib/workspace-views'
import { useUiShellStore, type InspectorTab, type MainWorkspaceView } from '@renderer/store/useUiShellStore'
import { DesktopWindowControls } from './DesktopWindowControls'
import { countWorkbenchNeedsYou, toPortfolioWorkbenchSummary } from './NeedsYouDrawer'

const INSPECTOR_QUICK_TABS: {
  tab: Extract<InspectorTab, 'browser' | 'assets' | 'bot'>
  label: string
  icon: typeof Globe
}[] = [
  { tab: 'browser', label: '账号隔离浏览器', icon: Globe },
  { tab: 'assets', label: '本项目选品与资产', icon: Package },
  { tab: 'bot', label: '管家配置', icon: Bot }
]

/**
 * 38px Orca/ZCode-inspired top workspace bar featuring smart dual-dropdown
 * scope/view breadcrumbs, cross-project triage bell, inspector quick tabs,
 * and frameless window controls pinned to the top-right corner.
 */
export function WorkspaceTopBar() {
  const mainView = useUiShellStore((s) => s.mainView)
  const leftSidebarOpen = useUiShellStore((s) => s.leftSidebarOpen)
  const rightPanelOpen = useUiShellStore((s) => s.rightPanelOpen)
  const rightPanelTab = useUiShellStore((s) => s.rightPanelTab)
  const needsYouOpen = useUiShellStore((s) => s.needsYouOpen)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const toggleLeftSidebar = useUiShellStore((s) => s.toggleLeftSidebar)
  const openRightPanel = useUiShellStore((s) => s.openRightPanel)
  const closeRightPanel = useUiShellStore((s) => s.closeRightPanel)
  const toggleRightPanel = useUiShellStore((s) => s.toggleRightPanel)
  const toggleNeedsYouOpen = useUiShellStore((s) => s.toggleNeedsYouOpen)
  const setShellMenuOpen = useUiShellStore((s) => s.setShellMenuOpen)

  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const workbench = useAdeStore((s) => s.workbench)
  const botProfile = useBotStore((s) => s.profile)
  const selectProject = useAdeStore((s) => s.selectProject)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)

  const [openMenu, setOpenMenu] = useState<'scope' | 'view' | null>(null)
  const breadcrumbRef = useRef<HTMLDivElement | null>(null)

  const isGlobalScope = mainView === 'global-board' || mainView === 'asset-library'
  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  )

  // 面包屑与下拉菜单的文案取自 lib/workspace-views，和左栏导航是同一份
  const botName = botProfile?.name?.trim() || DEFAULT_BOT_NAME
  const viewOption = (id: MainWorkspaceView) => ({
    id,
    label: `${VIEW_EMOJI[id]} ${getViewLabel(id, botName)}`
  })
  const projectViewOptions = PROJECT_VIEWS.map(viewOption)
  const globalViewOptions = GLOBAL_VIEWS.map(viewOption)

  const totalNeedsYouCount = useMemo(() => {
    let total = 0
    for (const project of projects) {
      if (project.id === selectedProjectId) {
        total += countWorkbenchNeedsYou(workbench)
      } else {
        const cached = byProjectId[project.id]
        if (cached) {
          total += countWorkbenchNeedsYou(toPortfolioWorkbenchSummary(cached))
        }
      }
    }
    return total
  }, [projects, selectedProjectId, workbench, byProjectId])

  useEffect(() => {
    if (!openMenu) return
    const handlePointerDown = (e: PointerEvent) => {
      if (breadcrumbRef.current && !breadcrumbRef.current.contains(e.target as Node)) {
        setOpenMenu(null)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [openMenu])

  // 菜单展开期间屏蔽右栏的原生浏览器视图，否则浏览器铺满主区时会盖住下拉菜单
  useEffect(() => {
    setShellMenuOpen(openMenu !== null)
    return () => setShellMenuOpen(false)
  }, [openMenu, setShellMenuOpen])

  const handleSelectGlobal = () => {
    setMainView('global-board')
    setOpenMenu(null)
  }

  const handleSelectProjectScope = (projectId: string) => {
    setOpenMenu(null)
    void selectProject(projectId)
    if (isGlobalScope) {
      setMainView('chat')
    }
  }

  const handleSelectView = (view: MainWorkspaceView) => {
    setMainView(view)
    setOpenMenu(null)
  }

  const handleInspectorTabClick = (
    tab: Extract<InspectorTab, 'browser' | 'assets' | 'bot'>
  ) => {
    if (rightPanelOpen && rightPanelTab === tab) {
      closeRightPanel()
    } else {
      openRightPanel(tab)
    }
  }

  return (
    <header className="h-[38px] bg-background border-b border-border px-2.5 flex items-center justify-between gap-2 shrink-0 select-none app-drag">
      {/* Left: Brand badge + Left sidebar toggle + Dual-Dropdown Breadcrumbs */}
      <div className="app-no-drag flex items-center gap-1.5 min-w-0">
        <div
          aria-hidden="true"
          className="w-6 h-6 rounded-md bg-primary text-primary-fg text-[11px] font-bold flex items-center justify-center shrink-0"
        >
          TK
        </div>

        <button
          type="button"
          onClick={toggleLeftSidebar}
          title="切换左侧栏"
          aria-label="切换左侧栏"
          aria-pressed={leftSidebarOpen}
          className="w-7 h-7 rounded-md flex items-center justify-center text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer shrink-0"
        >
          {leftSidebarOpen ? (
            <PanelLeftClose className="w-4 h-4" aria-hidden="true" />
          ) : (
            <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
          )}
        </button>

        {/* Smart Dual-Dropdown Breadcrumbs */}
        <div ref={breadcrumbRef} className="flex items-center gap-1 min-w-0">
          {/* Dropdown 1: Scope */}
          <div className="relative min-w-0">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'scope'}
              onClick={() =>
                setOpenMenu((prev) => (prev === 'scope' ? null : 'scope'))
              }
              className="h-7 px-2 rounded-md text-xs font-medium text-foreground hover:bg-hover flex items-center gap-1.5 transition-colors cursor-pointer max-w-[220px]"
            >
              {isGlobalScope ? (
                <span className="truncate">🌐 {GLOBAL_SCOPE_LABEL}</span>
              ) : selectedProject ? (
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="truncate">
                    📁 {selectedProject.name} ({selectedProject.market})
                  </span>
                  {selectedProject.isDemo && (
                    <span className="px-1 py-0.2 rounded text-[10px] font-medium bg-warning-surface text-warning-fg shrink-0">
                      示例
                    </span>
                  )}
                </span>
              ) : (
                <span className="truncate text-fg-subtle">选择工作空间</span>
              )}
              <ChevronDown
                className="w-3.5 h-3.5 text-fg-muted shrink-0"
                aria-hidden="true"
              />
            </button>

            {openMenu === 'scope' && (
              <div
                role="menu"
                aria-label="切换全局或项目作用域"
                className="absolute left-0 top-full mt-1.5 min-w-[230px] max-w-[300px] max-h-[340px] overflow-y-auto rounded-xl bg-popover border border-border shadow-xl p-1 z-50"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleSelectGlobal}
                  className={`w-full px-2.5 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                    isGlobalScope
                      ? 'bg-selected text-foreground font-medium'
                      : 'text-fg-subtle hover:bg-hover hover:text-foreground'
                  }`}
                >
                  <span className="truncate">🌐 {GLOBAL_SCOPE_LABEL}</span>
                  {isGlobalScope && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
                </button>

                {projects.length > 0 && (
                  <>
                    <div className="my-1 border-t border-border" />
                    <div className="px-2 py-1 text-[10px] font-medium text-fg-muted">
                      {PROJECT_SPACE_LABEL}
                    </div>
                    {projects.map((p) => {
                      const active = !isGlobalScope && p.id === selectedProjectId
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="menuitem"
                          onClick={() => handleSelectProjectScope(p.id)}
                          className={`w-full px-2.5 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                            active
                              ? 'bg-selected text-foreground font-medium'
                              : 'text-fg-subtle hover:bg-hover hover:text-foreground'
                          }`}
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate">
                              {p.name} ({p.market})
                            </span>
                            {p.isDemo && (
                              <span className="px-1 py-0.2 rounded text-[10px] bg-warning-surface text-warning-fg shrink-0">
                                示例
                              </span>
                            )}
                          </span>
                          {active && (
                            <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          )}
                        </button>
                      )
                    })}
                  </>
                )}
              </div>
            )}
          </div>

          <span className="text-fg-muted text-xs select-none" aria-hidden="true">
            /
          </span>

          {/* Dropdown 2: View */}
          <div className="relative min-w-0">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'view'}
              onClick={() =>
                setOpenMenu((prev) => (prev === 'view' ? null : 'view'))
              }
              className="h-7 px-2 rounded-md text-xs font-medium text-foreground hover:bg-hover flex items-center gap-1.5 transition-colors cursor-pointer max-w-[220px]"
            >
              <span className="truncate">
                {VIEW_EMOJI[mainView]} {getViewLabel(mainView, botName)}
              </span>
              <ChevronDown
                className="w-3.5 h-3.5 text-fg-muted shrink-0"
                aria-hidden="true"
              />
            </button>

            {openMenu === 'view' && (
              <div
                role="menu"
                aria-label="切换当前工作视图"
                className="absolute left-0 top-full mt-1.5 min-w-[200px] rounded-xl bg-popover border border-border shadow-xl p-1 z-50"
              >
                {isGlobalScope ? (
                  globalViewOptions.map((opt) => {
                    const active = mainView === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        onClick={() => handleSelectView(opt.id)}
                        className={`w-full px-2.5 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                          active
                            ? 'bg-selected text-foreground font-medium'
                            : 'text-fg-subtle hover:bg-hover hover:text-foreground'
                        }`}
                      >
                        <span>{opt.label}</span>
                        {active && (
                          <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        )}
                      </button>
                    )
                  })
                ) : (
                  <>
                    {projectViewOptions.map((opt) => {
                      const active = mainView === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitem"
                          onClick={() => handleSelectView(opt.id)}
                          className={`w-full px-2.5 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                            active
                              ? 'bg-selected text-foreground font-medium'
                              : 'text-fg-subtle hover:bg-hover hover:text-foreground'
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && (
                            <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          )}
                        </button>
                      )
                    })}
                    <div className="my-1 border-t border-border" />
                    <div className="px-2 py-1 text-[10px] font-medium text-fg-muted">
                      快捷跳转到全局
                    </div>
                    {globalViewOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        onClick={() => handleSelectView(opt.id)}
                        className="w-full px-2.5 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 text-left text-fg-subtle hover:bg-hover hover:text-foreground transition-colors cursor-pointer"
                      >
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right: Triage Bell + Inspector Quick Tabs + Right Panel Toggle + Window Controls */}
      <div className="app-no-drag flex items-center gap-1 shrink-0">
        {/* Cross-Project Triage Bell */}
        <button
          type="button"
          onClick={toggleNeedsYouOpen}
          aria-expanded={needsYouOpen}
          aria-label={
            totalNeedsYouCount > 0
              ? `待你处理（跨项目共 ${totalNeedsYouCount} 项）`
              : '待你处理'
          }
          title={
            totalNeedsYouCount > 0
              ? `待你处理：跨项目共 ${totalNeedsYouCount} 项`
              : '待你处理（暂无阻塞与审批）'
          }
          className={`h-7 px-2 rounded-md flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
            needsYouOpen
              ? 'bg-selected text-foreground'
              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
          }`}
        >
          <Bell
            className={`w-3.5 h-3.5 ${
              totalNeedsYouCount > 0 ? 'text-warning-fg' : ''
            }`}
            aria-hidden="true"
          />
          {totalNeedsYouCount > 0 && (
            <span className="px-1.5 min-w-[18px] h-4 rounded-full text-[10px] font-mono font-semibold leading-4 bg-warning-surface text-warning-fg flex items-center justify-center">
              {totalNeedsYouCount}
            </span>
          )}
        </button>

        <span className="h-3.5 w-px bg-border mx-0.5" aria-hidden="true" />

        {/* Right Inspector Quick-Tab Buttons */}
        {INSPECTOR_QUICK_TABS.map(({ tab, label, icon: Icon }) => {
          const active = rightPanelOpen && rightPanelTab === tab
          return (
            <button
              key={tab}
              type="button"
              onClick={() => handleInspectorTabClick(tab)}
              title={label}
              aria-label={label}
              aria-pressed={active}
              className={`w-7 h-7 rounded-md flex items-center justify-center transition-colors cursor-pointer ${
                active
                  ? 'bg-selected text-foreground'
                  : 'text-fg-subtle hover:text-foreground hover:bg-hover'
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )
        })}

        {/* Right Panel Toggle */}
        <button
          type="button"
          onClick={toggleRightPanel}
          title={rightPanelOpen ? '收起右侧协同副屏' : '展开右侧协同副屏'}
          aria-label={rightPanelOpen ? '收起右侧协同副屏' : '展开右侧协同副屏'}
          aria-pressed={rightPanelOpen}
          className={`w-7 h-7 rounded-md flex items-center justify-center transition-colors cursor-pointer ${
            rightPanelOpen
              ? 'bg-selected text-foreground'
              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
          }`}
        >
          {rightPanelOpen ? (
            <PanelRightClose className="w-4 h-4" aria-hidden="true" />
          ) : (
            <PanelRight className="w-4 h-4" aria-hidden="true" />
          )}
        </button>

        <span className="h-3.5 w-px bg-border mx-0.5" aria-hidden="true" />
        <DesktopWindowControls />
      </div>
    </header>
  )
}
