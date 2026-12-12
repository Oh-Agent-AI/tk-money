import { useEffect } from 'react'
import { AlertCircle, Bot, CheckCircle2, FolderKanban, Inbox, MessageSquare, Settings, X } from 'lucide-react'
import { useAdeStore, type CenterView } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useNeedsYouItems } from '@renderer/lib/useNeedsYouItems'
import { LeftSidebar } from './components/LeftSidebar'
import { BoardView } from './components/board/BoardView'
import { ChatStream } from './components/chat/ChatStream'
import { AgentSessionPanel } from './components/agent-session/AgentSessionPanel'
import { NeedsYouPanel } from './components/NeedsYouPanel'
import { RightPanel } from './components/right-panel/RightPanel'
import { TaskDetailDrawer } from './components/TaskDetailDrawer'
import { SettingsModal } from './components/SettingsModal'

const CENTER_TABS: {
  id: CenterView
  label: string
  icon: typeof Inbox
}[] = [
  { id: 'chat', label: '对话', icon: MessageSquare },
  { id: 'agent-session', label: 'Agent 会话', icon: Bot },
  { id: 'board', label: '看板', icon: FolderKanban },
  { id: 'needs-you', label: '待你处理', icon: Inbox }
]

export function App() {
  const {
    utilityHealth,
    runtimes,
    error,
    notice,
    loading,
    centerView,
    setCenterView,
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setSettingsTab,
    bootstrap,
    clearError,
    clearNotice
  } = useAdeStore()

  const needsYouItems = useNeedsYouItems()
  const needsYouCount = needsYouItems.length

  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const utilityReady = Boolean(utilityHealth?.ok)

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  // Bot 状态与介绍同时驱动侧栏状态点、顶栏、对话页和 Bot 设置面板，所以跟随项目在外壳加载，
  // 而不是只在对话页挂载时加载（否则停在看板页切换项目会显示上一个项目的状态）。
  useEffect(() => {
    if (selectedProjectId) {
      void useBotStore.getState().load(selectedProjectId)
      void useBotStore.getState().loadProfile(selectedProjectId)
    } else {
      useBotStore.getState().reset()
    }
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

  const externalCliCount = runtimes.filter(
    (r) => r.id !== 'local_builtin' && r.available
  ).length

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
      {/* Top Bar: Brand / Center Tabs / Engine & Settings */}
      <header className="h-13 px-4 border-b border-slate-800/80 bg-slate-950/95 flex items-center justify-between gap-4 shrink-0 select-none">
        {/* Brand */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div
            className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-white text-xs font-bold flex items-center justify-center shadow-sm shadow-indigo-500/20"
            aria-hidden="true"
          >
            TK
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-bold tracking-tight text-slate-100">
              TK-Money
            </span>
            <span className="text-[11px] text-slate-400 hidden xl:inline">
              跨境电商自动化
            </span>
          </div>
        </div>

        {/* Center Tabs: 对话 / 看板 / 待你处理 */}
        <nav
          aria-label="主导航"
          className="flex items-center gap-1 bg-slate-900/90 border border-slate-800/90 rounded-xl p-1"
        >
          {CENTER_TABS.map(({ id, label, icon: Icon }) => {
            const active = centerView === id
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setCenterView(id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-600/30'
                    : 'text-slate-300 hover:text-slate-100 hover:bg-slate-800/80'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{label}</span>
                {id === 'needs-you' && needsYouCount > 0 && (
                  <span
                    className={`ml-0.5 px-1.5 py-0.2 rounded-full text-[10px] font-semibold font-mono leading-4 ${
                      active
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    }`}
                    title={`当前有 ${needsYouCount} 项待你处理事项`}
                  >
                    {needsYouCount}
                  </span>
                )}
              </button>
            )
          })}
        </nav>

        {/* Secondary Controls */}
        <div className="flex items-center gap-2 shrink-0">
          {/* Engine Health Pill */}
          <div
            className={`px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1.5 border ${
              utilityHealth?.ok
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                : 'bg-rose-500/10 text-rose-300 border-rose-500/25'
            }`}
            title={
              utilityHealth
                ? `Agent 引擎运行中 (PID ${utilityHealth.pid}) · 已加载 ${utilityHealth.skillsCount} 个 Skills · ${utilityHealth.dbPath}`
                : '正在连接本地 Agent 引擎...'
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                utilityHealth?.ok
                  ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]'
                  : 'bg-rose-400 animate-pulse'
              }`}
              aria-hidden="true"
            />
            <span className="hidden md:inline">
              {utilityHealth?.ok
                ? '本地引擎在线'
                : loading
                  ? '正在连接引擎…'
                  : '引擎未就绪'}
            </span>
          </div>

          {/* Settings Modal Trigger */}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-200 flex items-center gap-1.5 transition-colors cursor-pointer"
            title={
              externalCliCount > 0
                ? `已探测到 ${externalCliCount} 个可用本机外部 CLI 执行引擎 · 配置执行引擎、API 密钥与诊断`
                : '配置执行引擎、API 密钥与诊断'
            }
          >
            <Settings className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            <span>设置</span>
            {externalCliCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono font-semibold leading-4 bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                {externalCliCount}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Global Notice Banner */}
      {notice && (
        <div className="px-4 py-2 bg-emerald-950/70 border-b border-emerald-500/30 text-emerald-200 text-xs flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate">{notice}</span>
          </div>
          <button
            type="button"
            onClick={clearNotice}
            aria-label="关闭提示"
            className="p-0.5 rounded hover:bg-emerald-500/20 text-emerald-300 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Global Error Banner */}
      {error && (
        <div
          role="alert"
          className="px-4 py-2 bg-rose-950/80 border-b border-rose-500/40 text-rose-200 text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            aria-label="关闭错误提示"
            className="p-0.5 rounded hover:bg-rose-500/20 text-rose-300 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Docked Layout: Left Sidebar + Center View + Right Panel */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <LeftSidebar />
        <main className="flex-1 min-w-0 h-full overflow-hidden flex flex-col bg-slate-950">
          {centerView === 'chat' ? (
            <ChatStream />
          ) : centerView === 'agent-session' ? (
            <AgentSessionPanel />
          ) : centerView === 'board' ? (
            <BoardView />
          ) : (
            <NeedsYouPanel />
          )}
        </main>
        <RightPanel />
      </div>

      {/* Secondary Overlays */}
      <TaskDetailDrawer />
      <SettingsModal
        open={settingsOpen}
        activeTab={settingsTab}
        onOpenChange={setSettingsOpen}
        onTabChange={setSettingsTab}
      />
    </div>
  )
}

export default App
