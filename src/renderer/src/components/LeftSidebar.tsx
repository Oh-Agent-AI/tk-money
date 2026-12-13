import { useMemo, useState } from 'react'
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderArchive,
  FolderOpen,
  Globe,
  Kanban,
  LayoutGrid,
  Loader2,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Tag,
  Target,
  X
} from 'lucide-react'
import type { AccountStage, AccountTrack, BotStatus, Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  verdictBadge
} from '@renderer/components/okr/okr-helpers'

const COLLAPSED_ACCOUNTS_LIMIT = 4

const STAGE_META: Record<AccountStage, { label: string; badgeClass: string }> = {
  setup: {
    label: '建号',
    badgeClass: 'bg-surface text-fg-subtle border-border'
  },
  warmup: {
    label: '养号',
    badgeClass: 'bg-info-surface text-info-fg border-sky-500/30'
  },
  limited: {
    label: '试点',
    badgeClass: 'bg-warning-surface text-warning-fg border-amber-500/30'
  },
  selling: {
    label: '带货',
    badgeClass: 'bg-success-surface text-success-fg border-emerald-500/30'
  },
  scaling: {
    label: '放量',
    badgeClass: 'bg-info-surface text-info-fg border-indigo-500/30'
  },
  paused: {
    label: '暂停',
    badgeClass: 'bg-danger-surface text-danger-fg border-rose-500/30'
  }
}

const ACCOUNT_STATUS_DOT: Record<AccountTrack['statusLight'], string> = {
  idle: 'bg-fg-muted',
  running: 'bg-sky-400 animate-pulse',
  needs_you: 'bg-amber-400 animate-pulse',
  error: 'bg-rose-500',
  done: 'bg-emerald-400'
}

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
  const selectedAccountId = useAdeStore((s) => s.selectedAccountId)
  const tasks = useAdeStore((s) => s.tasks)
  const runtimes = useAdeStore((s) => s.runtimes)
  const loading = useAdeStore((s) => s.loading)
  const selectProject = useAdeStore((s) => s.selectProject)
  const selectAccount = useAdeStore((s) => s.selectAccount)
  const setSettingsOpen = useAdeStore((s) => s.setSettingsOpen)

  const botStatus = useBotStore((s) => s.status)
  const botProfile = useBotStore((s) => s.profile)
  const okrOverview = useOkrStore((s) => s.overview)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)

  const theme = useUiShellStore((s) => s.theme)
  const toggleTheme = useUiShellStore((s) => s.toggleTheme)
  const mainView = useUiShellStore((s) => s.mainView)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const leftSidebarWidth = useUiShellStore((s) => s.leftSidebarWidth)
  const rightPanelOpen = useUiShellStore((s) => s.rightPanelOpen)
  const rightPanelTab = useUiShellStore((s) => s.rightPanelTab)
  const openRightPanel = useUiShellStore((s) => s.openRightPanel)
  const openCreateModal = useUiShellStore((s) => s.openCreateModal)
  const setAssetLibraryProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)

  const [searchQuery, setSearchQuery] = useState('')
  const [accountsExpanded, setAccountsExpanded] = useState(false)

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

  const botMeta = botStatus ? BOT_STATE_META[botStatus.state] : null
  const botName = botProfile?.name?.trim() || '项目管家'
  const botTagline = botProfile?.tagline?.trim() || ''

  const externalCliCount = runtimes.filter(
    (r) => r.id !== 'local_builtin' && r.available
  ).length

  const matchingAccounts = useMemo(() => {
    if (!normalizedQuery) return accounts
    const projectMatched =
      selectedProject &&
      (selectedProject.name.toLowerCase().includes(normalizedQuery) ||
        selectedProject.market.toLowerCase().includes(normalizedQuery) ||
        selectedProject.category.toLowerCase().includes(normalizedQuery))
    if (projectMatched) return accounts
    const accountMatches = accounts.filter((acc) =>
      acc.name.toLowerCase().includes(normalizedQuery)
    )
    return accountMatches.length > 0 ? accountMatches : accounts
  }, [accounts, normalizedQuery, selectedProject])

  const visibleAccounts =
    accountsExpanded || normalizedQuery
      ? matchingAccounts
      : matchingAccounts.slice(0, COLLAPSED_ACCOUNTS_LIMIT)
  const hiddenAccountsCount = Math.max(0, matchingAccounts.length - visibleAccounts.length)

  const handleOpenAccountBrowser = (accountId: string) => {
    void selectAccount(accountId)
    openRightPanel('browser')
  }

  const handleSelectProject = (projectId: string) => {
    void selectProject(projectId)
    if (mainView === 'global-board' || mainView === 'asset-library') {
      setMainView('chat')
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
            <span className="truncate">全局看板</span>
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
            <span className="truncate">素材与资料库</span>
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
              项目空间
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
              placeholder="搜索项目或账号"
              aria-label="搜索项目或账号"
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
                        setMainView('chat')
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
                    <div className="ml-3 rounded-xl border border-border bg-card p-2.5 space-y-1.5">
                      <div className="text-[11px] font-semibold text-foreground">
                        新项目准备清单
                      </div>
                      <p className="text-[11px] text-fg-muted leading-relaxed">
                        先配置账号、核心 SKU 与实拍素材，即可开始推进。
                      </p>
                      <div className="space-y-1 pt-0.5">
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
                      </div>
                    </div>
                  )}

                  {/* Management Triad */}
                  <div className="pl-3 space-y-0.5">
                    {/* 1. Bot Chat */}
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setMainView('chat')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setMainView('chat')
                        }
                      }}
                      title={botTagline ? `${botName}：${botTagline}` : '与项目管家对话'}
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer focus:outline-none ${
                        mainView === 'chat'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Bot className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{botName}</span>
                      </span>
                      <span className="flex items-center gap-1 shrink-0">
                        {botMeta && (
                          <span className="flex items-center gap-1 text-[10px] text-fg-muted">
                            <span className={`w-1.5 h-1.5 rounded-full ${botMeta.dotClass}`} />
                            <span>{botMeta.label}</span>
                          </span>
                        )}
                        <button
                          type="button"
                          title="管家配置"
                          aria-label="打开管家配置"
                          onClick={(e) => {
                            e.stopPropagation()
                            openRightPanel('bot')
                          }}
                          className="p-0.5 rounded-md text-fg-muted hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
                        >
                          <Settings className="w-3 h-3" />
                        </button>
                      </span>
                    </div>

                    {/* 2. OKR */}
                    <button
                      type="button"
                      onClick={() => setMainView('okr')}
                      title="查看本周期目标、关键结果评分与复盘"
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        mainView === 'okr'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Target className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">目标与考核</span>
                      </span>
                      {okrBadge && (
                        <span
                          className={`text-[10px] font-medium px-1.5 py-0.2 rounded-md border shrink-0 ${okrPillClass(
                            okrScore?.verdict
                          )}`}
                        >
                          {okrBadge.label}
                        </span>
                      )}
                    </button>

                    {/* 3. Project Board */}
                    <button
                      type="button"
                      onClick={() => setMainView('project-board')}
                      title="查看本项目冲刺与任务看板"
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        mainView === 'project-board'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Kanban className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">项目看板</span>
                      </span>
                      <span className="text-[11px] font-mono text-fg-muted shrink-0">
                        {activeProjectActiveTasksCount}
                      </span>
                    </button>
                  </div>

                  {/* Channel & SKU Subgroup */}
                  <div className="pl-3 pt-1.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-1 px-2 py-0.5">
                      <span className="text-[11px] font-medium text-fg-muted">
                        渠道与选品
                      </span>
                      <button
                        type="button"
                        onClick={() => openCreateModal('account')}
                        title="添加账号轨道"
                        aria-label="添加账号轨道"
                        className="p-0.5 rounded-md text-fg-muted hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>

                    {visibleAccounts.map((acc) => {
                      const stageMeta = STAGE_META[acc.stage]
                      const isAccountFocused =
                        acc.id === selectedAccountId &&
                        rightPanelOpen &&
                        rightPanelTab === 'browser'

                      return (
                        <button
                          key={acc.id}
                          type="button"
                          onClick={() => handleOpenAccountBrowser(acc.id)}
                          title={`${acc.name} · 在沙盒浏览器中打开`}
                          className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                            isAccountFocused
                              ? 'bg-selected text-foreground font-medium'
                              : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                          }`}
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                ACCOUNT_STATUS_DOT[acc.statusLight]
                              }`}
                            />
                            <span className="truncate">{acc.name}</span>
                          </span>
                          <span className="flex items-center gap-1 shrink-0">
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded-md border ${stageMeta.badgeClass}`}
                            >
                              {stageMeta.label}
                            </span>
                            <Globe className="w-3 h-3 text-fg-muted" />
                          </span>
                        </button>
                      )
                    })}

                    {!normalizedQuery && matchingAccounts.length > COLLAPSED_ACCOUNTS_LIMIT && (
                      <button
                        type="button"
                        onClick={() => setAccountsExpanded((v) => !v)}
                        className="w-full px-2 py-1 rounded-md text-[11px] text-fg-muted hover:text-foreground hover:bg-hover text-left transition-colors cursor-pointer"
                      >
                        {accountsExpanded
                          ? '收起部分账号'
                          : `展开其余 ${hiddenAccountsCount} 个账号`}
                      </button>
                    )}

                    {/* Main SKU & Assets Row */}
                    <button
                      type="button"
                      onClick={() => openRightPanel('assets')}
                      className={`w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                        rightPanelOpen && rightPanelTab === 'assets'
                          ? 'bg-selected text-foreground font-medium'
                          : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Tag className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">主推 SKU 与资产</span>
                      </span>
                      <span className="text-[11px] font-mono text-fg-muted shrink-0">
                        {skus.length} · {assets.length}
                      </span>
                    </button>
                  </div>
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
