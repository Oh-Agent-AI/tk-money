import { useMemo, useState } from 'react'
import {
  Bot as BotIcon,
  Users,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Folder,
  FolderArchive,
  FolderOpen,
  Kanban,
  LayoutGrid,
  Loader2,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  X
} from 'lucide-react'
import type { BotStatus, Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { PROJECT_SPACE_LABEL, getViewLabel, resolveGroupNavLabel } from '@renderer/lib/workspace-views'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useBotStore } from '@renderer/store/useBotStore'
import {
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  verdictBadge
} from '@renderer/components/okr/okr-helpers'

const BOT_STATE_META: Record<BotStatus['state'], { label: string; dotClass: string }> = {
  idle: {
    label: '空闲',
    dotClass: 'bg-fg-muted'
  },
  planning: {
    label: '规划中',
    dotClass: 'bg-sky-400 animate-pulse'
  },
  running: {
    label: '执行中',
    dotClass: 'bg-sky-400 animate-pulse'
  },
  waiting: {
    label: '待处理',
    dotClass: 'bg-amber-400 animate-pulse'
  },
  paused: {
    label: '已暂停',
    dotClass: 'bg-rose-400'
  }
}

function isTaskActive(task: Task): boolean {
  return task.status !== 'done' && task.status !== 'cancelled'
}

function okrPillClass(verdict: string | undefined): string {
  switch (verdict) {
    case 'achieved':
      return 'bg-success-surface text-success-fg border-emerald-500/30'
    case 'partial':
      return 'bg-warning-surface text-warning-fg border-amber-500/30'
    case 'missed':
      return 'bg-danger-surface text-danger-fg border-rose-500/30'
    default:
      return 'bg-surface text-fg-subtle border-border'
  }
}

export interface LeftSidebarProps {
  width?: number
}

export function LeftSidebar({ width }: LeftSidebarProps) {
  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const skus = useAdeStore((s) => s.skus)
  const assets = useAdeStore((s) => s.assets)
  const benchmarks = useAdeStore((s) => s.benchmarks)
  const accounts = useAdeStore((s) => s.accounts)
  const tasks = useAdeStore((s) => s.tasks)
  const runtimes = useAdeStore((s) => s.runtimes)
  const loading = useAdeStore((s) => s.loading)
  const selectProject = useAdeStore((s) => s.selectProject)
  const setSettingsOpen = useAdeStore((s) => s.setSettingsOpen)

  const okrOverview = useOkrStore((s) => s.overview)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)

  const theme = useUiShellStore((s) => s.theme)
  const toggleTheme = useUiShellStore((s) => s.toggleTheme)
  const mainView = useUiShellStore((s) => s.mainView)
  const directoryManagerName = useMemberDirectoryStore((s) =>
    selectedProjectId
      ? s.summariesByProject[selectedProjectId]?.find((m) => m.kind === 'manager')?.displayName?.trim() || null
      : null
  )
  const directoryGroupTitle = useMemberDirectoryStore((s) =>
    selectedProjectId ? s.groupMetaByProject[selectedProjectId]?.title ?? null : null
  )
  const profileManagerName = useBotStore((s) => s.profile?.name?.trim() || '项目管家')
  const rawManagerName = directoryManagerName || profileManagerName
  const managerName = rawManagerName === '项目 Bot' ? '项目管家' : rawManagerName
  const managerStatus = useBotStore((s) => s.status)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const leftSidebarWidth = useUiShellStore((s) => s.leftSidebarWidth)
  const openCreateModal = useUiShellStore((s) => s.openCreateModal)
  const setAssetLibraryProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)

  const [searchQuery, setSearchQuery] = useState('')

  const resolvedWidth = width ?? leftSidebarWidth

  const portfolioSummaries = useMemo(() => Object.values(byProjectId), [byProjectId])

  const globalActiveTasksCount = useMemo(() => {
    if (portfolioSummaries.length === 0) {
      return tasks.filter(isTaskActive).length
    }
    return portfolioSummaries.reduce(
      (sum, item) => sum + item.tasks.filter(isTaskActive).length,
      0
    )
  }, [portfolioSummaries, tasks])

  const globalMaterialsCount = useMemo(() => {
    if (portfolioSummaries.length === 0) {
      return assets.length + benchmarks.length
    }
    return portfolioSummaries.reduce(
      (sum, item) => sum + item.assets.length + item.benchmarks.length,
      0
    )
  }, [portfolioSummaries, assets.length, benchmarks.length])

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const filteredProjects = useMemo(() => {
    if (!normalizedQuery) return projects
    return projects.filter((p) => {
      const projectMatch =
        p.name.toLowerCase().includes(normalizedQuery) ||
        p.market.toLowerCase().includes(normalizedQuery) ||
        p.category.toLowerCase().includes(normalizedQuery)
      if (projectMatch) return true

      const projectAccounts =
        p.id === selectedProjectId ? accounts : (byProjectId[p.id]?.accounts ?? [])
      return projectAccounts.some((acc) =>
        acc.name.toLowerCase().includes(normalizedQuery)
      )
    })
  }, [projects, normalizedQuery, selectedProjectId, accounts, byProjectId])

  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null
  const isEmptyProject =
    Boolean(selectedProject) && !loading && accounts.length === 0 && skus.length === 0

  const activeProjectActiveTasksCount = useMemo(
    () => tasks.filter(isTaskActive).length,
    [tasks]
  )

  const okrObjective = okrOverview?.objective ?? null
  const okrScore = objectiveScoreFromOverview(okrOverview)
  const okrBadge = okrObjective ? (objectiveScoreBadge(okrScore) ?? verdictBadge(null)) : null


  const externalCliCount = runtimes.filter(
    (r) => r.id !== 'local_builtin' && r.available
  ).length

  const handleSelectProject = (projectId: string) => {
    void selectProject(projectId)
    if (mainView === 'global-board' || mainView === 'asset-library') {
      setMainView('project-team')
    }
  }

  return (
    <aside
      style={{ width: `${resolvedWidth}px` }}
      className="bg-sidebar border-r border-border text-foreground h-full shrink-0 flex flex-col select-none min-w-0"
    >
      {/* Top Global Section */}
      <div className="px-2 pt-2.5 pb-2 border-b border-border space-y-0.5 shrink-0">
        <button
          type="button"
          onClick={() => setMainView('global-board')}
          className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer ${
            mainView === 'global-board'
              ? 'bg-selected text-foreground'
              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{getViewLabel('global-board')}</span>
          </span>
          <span className="text-[11px] font-mono text-fg-muted shrink-0">
            {globalActiveTasksCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setAssetLibraryProjectFilter('all')
            setMainView('asset-library')
          }}
          className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer ${
            mainView === 'asset-library'
              ? 'bg-selected text-foreground'
              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <FolderArchive className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{getViewLabel('asset-library')}</span>
          </span>
          <span className="text-[11px] font-mono text-fg-muted shrink-0">
            {globalMaterialsCount}
          </span>
        </button>
      </div>

      {/* Middle Scrollable Projects Tree */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2.5 space-y-2">
        {/* Projects Section Header & Search */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-1 px-1">
            <span className="text-[11px] font-medium text-fg-muted tracking-wide">
              {PROJECT_SPACE_LABEL}
            </span>
            <button
              type="button"
              onClick={() => openCreateModal('project')}
              title="新建项目"
              aria-label="新建项目"
              className="p-1 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索项目"
              aria-label="搜索项目"
              className="w-full rounded-lg bg-input border border-border focus:border-border-hover pl-7 pr-7 py-1 text-xs text-foreground placeholder:text-fg-muted focus:outline-none transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清除搜索"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-fg-muted hover:text-foreground cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* Project Accordion List */}
        {loading && projects.length === 0 ? (
          <div className="py-6 flex items-center justify-center gap-1.5 text-xs text-fg-muted">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在加载项目…
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-3 text-center space-y-2">
            <p className="text-xs text-fg-muted">
              {normalizedQuery ? '未匹配到项目或账号' : '暂无项目'}
            </p>
            {!normalizedQuery && (
              <button
                type="button"
                onClick={() => openCreateModal('project')}
                className="px-2.5 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-xs text-foreground cursor-pointer"
              >
                + 新建项目
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-1">
            {filteredProjects.map((project) => {
              const isActive = project.id === selectedProjectId
              const summary = byProjectId[project.id]

              if (!isActive) {
                const summaryBotMeta = summary?.botStatus
                  ? BOT_STATE_META[summary.botStatus.state]
                  : BOT_STATE_META.idle
                const pendingCount = summary
                  ? summary.approvals.filter((a) => a.status === 'pending').length +
                    summary.tasks.filter(
                      (t) =>
                        t.status === 'needs_you' ||
                        t.status === 'failed' ||
                        t.status === 'review'
                    ).length
                  : 0

                return (
                  <button
                    key={project.id}
                    type="button"
                    onClick={() => handleSelectProject(project.id)}
                    className="w-full h-[34px] px-2 rounded-lg text-left flex items-center justify-between gap-1.5 text-xs text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
                    title={`${project.name} (${project.market}) · ${project.category}`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <ChevronRight className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                      <Folder className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                      <span className="truncate font-medium">
                        {project.name} ({project.market})
                      </span>
                      {project.isDemo && (
                        <span className="px-1 py-0.2 rounded text-[10px] bg-warning-surface text-warning-fg shrink-0">
                          示例
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      {pendingCount > 0 && (
                        <span
                          className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-warning-surface text-warning-fg"
                          title={`${pendingCount} 项待处理`}
                        >
                          {pendingCount}
                        </span>
                      )}
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${summaryBotMeta.dotClass}`}
                        title={`管家状态: ${summaryBotMeta.label}`}
                      />
                    </span>
                  </button>
                )
              }

              return (
                <div key={project.id} className="space-y-1 pb-1">
                  {/* Expanded Active Project Header */}
                  <button
                    type="button"
                    onClick={() => {
                      if (mainView === 'global-board' || mainView === 'asset-library') {
                        setMainView('project-team')
                      }
                    }}
                    className="w-full h-[34px] px-2 rounded-lg text-left flex items-center justify-between gap-1.5 text-xs font-semibold text-foreground bg-surface hover:bg-hover transition-colors cursor-pointer"
                    title={`${project.name} (${project.market}) · ${project.category}`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <ChevronDown className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                      <FolderOpen className="w-3.5 h-3.5 text-foreground shrink-0" />
                      <span className="truncate">
                        {project.name} ({project.market})
                      </span>
                    </span>
                    {project.isDemo && (
                      <span
                        className="px-1.5 py-0.2 rounded text-[10px] font-medium bg-warning-surface text-warning-fg border border-amber-500/30 shrink-0"
                        title="该项目及其初始任务、审批为内置示例数据"
                      >
                        示例
                      </span>
                    )}
                  </button>

                  {/* Empty Project Onboarding Card */}
                  {isEmptyProject && (
                    <div className="ml-3 rounded-xl border border-border bg-card p-2 space-y-1.5">
                      <button
                        type="button"
                        data-testid="project-onboarding-toggle"
                        aria-expanded={onboardingOpen}
                        onClick={() => setOnboardingOpen(open => !open)}
                        className="w-full text-left text-[11px] font-semibold text-foreground cursor-pointer flex items-center justify-between"
                      >
                        <span>新项目准备清单 (0/3)</span>
                        <span aria-hidden="true">{onboardingOpen ? '▾' : '▸'}</span>
                      </button>
                      {onboardingOpen && <p className="text-[11px] text-fg-muted leading-relaxed">
                        先配置账号、核心 SKU 与实拍素材，即可开始推进。
                      </p>}
                      {onboardingOpen && <div className="space-y-1 pt-0.5">
                        <button
                          type="button"
                          onClick={() => openCreateModal('account')}
                          className="w-full px-2 py-1.5 rounded-lg bg-surface hover:bg-hover border border-border text-[11px] text-foreground flex items-center gap-1.5 transition-colors cursor-pointer text-left"
                        >
                          <Plus className="w-3 h-3 text-success-fg shrink-0" />
                          <span className="truncate">1. 添加账号轨道</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openCreateModal('sku')}
                          className="w-full px-2 py-1.5 rounded-lg bg-surface hover:bg-hover border border-border text-[11px] text-foreground flex items-center gap-1.5 transition-colors cursor-pointer text-left"
                        >
                          <Plus className="w-3 h-3 text-warning-fg shrink-0" />
                          <span className="truncate">2. 添加核心 SKU</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setAssetLibraryProjectFilter(project.id)
                            setMainView('asset-library')
                          }}
                          className="w-full px-2 py-1.5 rounded-lg bg-surface hover:bg-hover border border-border text-[11px] text-foreground flex items-center gap-1.5 transition-colors cursor-pointer text-left"
                        >
                          <FolderArchive className="w-3 h-3 text-info-fg shrink-0" />
                          <span className="truncate">3. 打开资料库导入素材</span>
                        </button>
                      </div>}
                    </div>
                  )}

                  {/* Management Triad */}
                  <div className="pl-3 space-y-0.5">
                    <button
                      type="button"
                      data-testid="nav-project-group"
                      title={resolveGroupNavLabel(directoryGroupTitle, project.name)}
                      onClick={() => setMainView('project-team')}
                      className={`w-full flex items-center gap-2 px-2 py-1.5 text-xs rounded-md cursor-pointer ${
                        mainView === 'project-team'
                          ? 'bg-selected text-foreground' : 'text-fg-subtle hover:bg-hover'
                      }`}
                    >
                      <Users className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        {getViewLabel('project-team', managerName, resolveGroupNavLabel(directoryGroupTitle, project.name))}
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="nav-project-manager"
                      onClick={() => setMainView('chat')}
                      title={`打开${managerName}私聊`}
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        mainView === 'chat'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <BotIcon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{managerName}</span>
                      </span>
                      <span
                        aria-label={managerStatus?.state === 'paused' ? '已暂停' : managerStatus?.state === 'running' ? '处理中' : '空闲'}
                        title={managerStatus?.state === 'paused' ? '已暂停' : managerStatus?.state === 'running' ? '处理中' : '空闲'}
                        className={`size-2 rounded-full shrink-0 ${
                          managerStatus?.state === 'paused'
                            ? 'bg-warning-fg'
                            : managerStatus?.state === 'running'
                              ? 'bg-info-fg'
                              : 'bg-success-fg'
                        }`}
                      />
                    </button>

                    {/* 2. 项目看板（含本周期目标与考核；右侧徽标是目标评分，数字是在办任务数） */}
                    <button
                      type="button"
                      onClick={() => useUiShellStore.getState().openProjectBoard('board')}
                      title="查看本项目任务看板、本周期目标与考核"
                      data-testid="nav-project-board"
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        mainView === 'project-board'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Kanban className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{getViewLabel('project-board')}</span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        {okrBadge && (
                          <span
                            className={`text-[10px] font-medium px-1.5 py-0.2 rounded-md border shrink-0 ${okrPillClass(
                              okrScore?.verdict
                            )}`}
                          >
                            {okrBadge.label}
                          </span>
                        )}
                        <span className="text-[11px] font-mono text-fg-muted shrink-0">
                          {activeProjectActiveTasksCount}
                        </span>
                      </span>
                    </button>

                    {/* 3. Agent Session（与顶栏视图菜单是同一个入口） */}
                    <button
                      type="button"
                      onClick={() => setMainView('agent-session')}
                      title="打开常驻 Agent 会话"
                      data-testid="nav-agent-session"
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        mainView === 'agent-session'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <FlaskConical className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{getViewLabel('agent-session')}</span>
                      </span>
                    </button>
                  </div>

                  {/* 账号与 SKU 不在这里列：它们是右栏的内容（账号隔离浏览器、本项目选品与资产），
                      入口和切换都在右栏自己的页签里，左栏只负责导航中栏的视图 */}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Bottom Fixed Footer */}
      <div className="h-[38px] px-2.5 border-t border-border flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={toggleTheme}
          title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          className="px-2 py-1 rounded-md text-xs text-fg-subtle hover:text-foreground hover:bg-hover flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          {theme === 'dark' ? (
            <>
              <Moon className="w-3.5 h-3.5" />
              <span>深色</span>
            </>
          ) : (
            <>
              <Sun className="w-3.5 h-3.5" />
              <span>浅色</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={
            externalCliCount > 0
              ? `已探测到 ${externalCliCount} 个可用本机外部 CLI 执行引擎 · 打开设置`
              : '打开全局设置'
          }
          className="px-2 py-1 rounded-md text-xs text-fg-subtle hover:text-foreground hover:bg-hover flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <Settings className="w-3.5 h-3.5" />
          <span>设置</span>
          {externalCliCount > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono font-semibold bg-success-surface text-success-fg">
              {externalCliCount}
            </span>
          )}
        </button>
      </div>
    </aside>
  )
}
