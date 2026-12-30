import { useEffect, useRef } from 'react'
import { AlertCircle, CheckCircle2, X } from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { useUiShellStore, type MainWorkspaceView } from '@renderer/store/useUiShellStore'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import { LeftSidebar } from './components/LeftSidebar'
import { ProjectTeamChatPanel } from './components/board/ProjectTeamChatPanel'
import { ProjectBoardView } from './components/board/ProjectBoardView'
import { GlobalPortfolioBoard } from './components/board/GlobalPortfolioBoard'
import { AgentSessionPanel } from './components/agent-session/AgentSessionPanel'
import { GlobalAssetLibrary } from './components/library/GlobalAssetLibrary'
import { RightPanel } from './components/right-panel/RightPanel'
import { CreateEntityModal } from './components/shell/CreateEntityModal'
import { NeedsYouDrawer } from './components/shell/NeedsYouDrawer'
import { ResizeHandle } from './components/shell/ResizeHandle'
import { StatusBar } from './components/shell/StatusBar'
import { WorkspaceTopBar } from './components/shell/WorkspaceTopBar'
import { TaskDetailDrawer } from './components/TaskDetailDrawer'
import { SettingsModal } from './components/SettingsModal'
import { ProjectSwitchGuardModal } from './components/settings/ProjectSwitchGuardModal'
import { RuntimeOnboardingWizard } from './components/settings/RuntimeOnboardingWizard'
import { useRuntimeSetupStore } from './store/useRuntimeSetupStore'
import { I18nProvider } from './i18n/I18nProvider'

/** 中栏主画布：项目外看全局，项目内看项目聊天和看板。成员跟进留在项目聊天工作面。 */
export function MainCanvas({ view }: { view: MainWorkspaceView }) {
  const memberChat = useUiShellStore((s) => s.memberChat)
  switch (view) {
    case 'global-board':
      return <GlobalPortfolioBoard />
    case 'asset-library':
      return <GlobalAssetLibrary />
    case 'chat':
    case 'project-team':
    case 'agent-session':
      return memberChat ? <AgentSessionPanel followUp /> : <ProjectTeamChatPanel />
    case 'project-board':
      return <ProjectBoardView />
  }
}

export function App() {
  return (
    <I18nProvider>
      <AppShell />
    </I18nProvider>
  )
}

function AppShell() {
  const utilityHealth = useAdeStore((s) => s.utilityHealth)
  const projects = useAdeStore((s) => s.projects)
  const loading = useAdeStore((s) => s.loading)
  const error = useAdeStore((s) => s.error)
  const notice = useAdeStore((s) => s.notice)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const selectedTaskId = useAdeStore((s) => s.selectedTaskId)
  const settingsOpen = useAdeStore((s) => s.settingsOpen)
  const settingsTab = useAdeStore((s) => s.settingsTab)
  const bootstrap = useAdeStore((s) => s.bootstrap)
  const clearError = useAdeStore((s) => s.clearError)
  const clearNotice = useAdeStore((s) => s.clearNotice)
  const setSettingsOpen = useAdeStore((s) => s.setSettingsOpen)
  const setSettingsTab = useAdeStore((s) => s.setSettingsTab)
  const onboarding = useRuntimeSetupStore((s) => s.onboarding)

  const mainView = useUiShellStore((s) => s.mainView)
  const leftSidebarOpen = useUiShellStore((s) => s.leftSidebarOpen)
  const leftSidebarWidth = useUiShellStore((s) => s.leftSidebarWidth)
  const setLeftSidebarWidth = useUiShellStore((s) => s.setLeftSidebarWidth)
  const rightPanelOpen = useUiShellStore((s) => s.rightPanelOpen)
  const rightPanelWidth = useUiShellStore((s) => s.rightPanelWidth)
  const setRightPanelWidth = useUiShellStore((s) => s.setRightPanelWidth)
  const rightPanelExpanded = useUiShellStore((s) => s.rightPanelExpanded)
  const needsYouOpen = useUiShellStore((s) => s.needsYouOpen)
  const activeCreateModal = useUiShellStore((s) => s.activeCreateModal)
  const isResizingSplit = useUiShellStore((s) => s.isResizingSplit)
  const shellMenuOpen = useUiShellStore((s) => s.shellMenuOpen)

  const utilityReady = Boolean(utilityHealth?.ok)
  const autoCollapsed = useRef(false)

  useEffect(() => {
    const syncNarrowLayout = (): void => {
      const shell = useUiShellStore.getState()
      if (window.innerWidth < 960) {
        if (shell.leftSidebarOpen) {
          autoCollapsed.current = true
          shell.setLeftSidebarOpen(false)
        }
      } else if (autoCollapsed.current) {
        autoCollapsed.current = false
        shell.setLeftSidebarOpen(true)
      }
    }
    syncNarrowLayout()
    window.addEventListener('resize', syncNarrowLayout)
    return () => window.removeEventListener('resize', syncNarrowLayout)
  }, [])

  useEffect(() => {
    return window.ade?.onUtilityStatus?.((status) => {
      if (status.state === 'restarting') {
        useAdeStore.setState({ error: '引擎服务意外退出，正在重启。请在恢复后重试。' })
      } else if (status.state === 'failed') {
        useAdeStore.setState({ error: '引擎服务无法自动恢复，请重启应用。' })
      }
    })
  }, [])

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  useEffect(() => {
    const shell = useUiShellStore.getState()
    if (shell.mainView === 'chat') {
      shell.setMainView('project-team')
    }
  }, [])

  useEffect(() => {
    if (!utilityReady || loading) return
    void useRuntimeSetupStore.getState().loadOnboarding()
  }, [utilityReady, loading])

  useEffect(() => {
    if (!onboarding) return
    const store = useRuntimeSetupStore.getState()
    if (onboarding.status === 'not_started' && projects.length === 0) {
      store.setWizardOpen(true)
    } else if (
      onboarding.status === 'in_progress' &&
      onboarding.projectId &&
      onboarding.projectId === selectedProjectId
    ) {
      store.setWizardOpen(true)
    }
  }, [onboarding, projects.length, selectedProjectId])

  // Bot 状态与介绍同时驱动侧栏状态点、状态栏、对话页和 Bot 设置面板，所以跟随项目在外壳加载，
  // 而不是只在对话页挂载时加载（否则停在看板页切换项目会显示上一个项目的状态）。
  useEffect(() => {
    if (selectedProjectId) {
      void useBotStore.getState().load(selectedProjectId)
      void useBotStore.getState().loadProfile(selectedProjectId)
    } else {
      useBotStore.getState().reset()
    }
  }, [selectedProjectId, utilityReady])

  // 项目设置快照跟随所选项目加载：对话页的模式/暂停状态与「项目设置」标签共用这一份。
  useEffect(() => {
    if (selectedProjectId) void useManagerSettingsStore.getState().openProject(selectedProjectId)
    else useManagerSettingsStore.getState().reset()
  }, [selectedProjectId, utilityReady])

  // 项目成员目录单缓存：跟随所选项目订阅 TEAM_CHANGED 与统一轮询，供右栏、@ 与资料页共用。
  useEffect(() => {
    if (!selectedProjectId || !utilityReady) return
    return useMemberDirectoryStore.getState().ensureProject(selectedProjectId)
  }, [selectedProjectId, utilityReady])

  // OKR 概览同样跟随所选项目加载（侧栏「目标与考核」入口行也读这份数据）；
  // 引擎从不可用变为可用时重试一次，覆盖「应用启动时引擎还没就绪」的时序。
  useEffect(() => {
    if (selectedProjectId) {
      void useOkrStore.getState().load(selectedProjectId)
    } else {
      useOkrStore.getState().reset()
    }
  }, [selectedProjectId, utilityReady])

  // Bot 的消息会改变目标状态（确认计划锁定目标、定时周报、复盘卡片、确认复盘写入记忆），
  // 所以在外壳层跟随最后一条 Bot 消息静默重拉 overview，面板开没开都同步。
  const lastBotMessageId = useBotStore((s) => {
    for (let i = s.messages.length - 1; i >= 0; i -= 1) {
      if (s.messages[i].role === 'bot') return s.messages[i].id
    }
    return null
  })
  useEffect(() => {
    if (!selectedProjectId || !lastBotMessageId) return
    void useOkrStore.getState().refresh()
  }, [lastBotMessageId, selectedProjectId])

  // Ctrl/Cmd+B 收起或展开左侧栏；收起后靠顶栏面包屑切换项目与工作面
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.altKey || e.shiftKey) return
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'b') return
      e.preventDefault()
      useUiShellStore.getState().toggleLeftSidebar()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 原生浏览器视图永远画在 DOM 之上：任何覆盖层、菜单展开或分隔条拖拽期间都必须先把它藏起来
  const nativeViewSuppressed =
    settingsOpen ||
    Boolean(selectedTaskId) ||
    needsYouOpen ||
    activeCreateModal !== null ||
    isResizingSplit ||
    shellMenuOpen

  return (
    <div className="h-screen w-screen flex flex-col bg-shell-frame text-foreground overflow-hidden">
      <WorkspaceTopBar />

      {notice && (
        <div
          role="status"
          className="px-4 py-2 bg-success-surface border-b border-success-fg/30 text-success-fg text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="truncate">{notice}</span>
          </div>
          <button
            type="button"
            onClick={clearNotice}
            aria-label="关闭提示"
            className="p-0.5 rounded hover:bg-success-fg/15 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="px-4 py-2 bg-danger-surface border-b border-danger-fg/40 text-danger-fg text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            aria-label="关闭错误提示"
            className="p-0.5 rounded hover:bg-danger-fg/15 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 工作区：左栏 | 中栏主画布 | 右栏协同副屏 */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {leftSidebarOpen && (
          <>
            <LeftSidebar />
            <ResizeHandle
              side="left"
              currentWidth={leftSidebarWidth}
              onResize={setLeftSidebarWidth}
            />
          </>
        )}

        {/* 右栏铺满时中栏只隐藏不卸载，对话草稿、看板筛选等状态原样保留 */}
        <main
          className={
            rightPanelExpanded
              ? 'hidden'
              : 'flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden'
          }
        >
          <MainCanvas view={mainView} />
        </main>

        {rightPanelOpen && !rightPanelExpanded && (
          <ResizeHandle
            side="right"
            currentWidth={rightPanelWidth}
            onResize={setRightPanelWidth}
          />
        )}
        <RightPanel nativeViewSuppressed={nativeViewSuppressed} />
      </div>

      <StatusBar />

      {/* 覆盖层 */}
      <NeedsYouDrawer />
      <CreateEntityModal />
      <TaskDetailDrawer />
      <SettingsModal
        open={settingsOpen}
        activeTab={settingsTab}
        onOpenChange={setSettingsOpen}
        onTabChange={setSettingsTab}
      />
      <RuntimeOnboardingWizard />
      <ProjectSwitchGuardModal />
    </div>
  )
}

export default App
