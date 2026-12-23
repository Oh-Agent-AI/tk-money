import { useEffect, useMemo } from 'react'
import type { BotWorkflowState } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { coordinatorHasAgent } from '@renderer/components/chat/agent-switcher-helpers'

const BOT_STATE_LABEL: Record<BotWorkflowState, string> = {
  idle: '管家空闲',
  planning: '管家制定计划中',
  running: '管家执行中',
  waiting: '管家等你处理',
  paused: '管家已暂停'
}

const BOT_DOT_CLASS: Record<BotWorkflowState, string> = {
  idle: 'bg-fg-muted',
  planning: 'bg-sky-400 animate-pulse',
  running: 'bg-sky-400 animate-pulse',
  waiting: 'bg-amber-400 animate-pulse',
  paused: 'bg-rose-400'
}

/**
 * 24px Orca-style bottom status bar displaying engine health, available CLI
 * count, and contextual global or current-project summary telemetry.
 */
export function StatusBar() {
  const mainView = useUiShellStore((s) => s.mainView)

  const utilityHealth = useAdeStore((s) => s.utilityHealth)
  const runtimes = useAdeStore((s) => s.runtimes)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const tasks = useAdeStore((s) => s.tasks)
  const assets = useAdeStore((s) => s.assets)
  const benchmarks = useAdeStore((s) => s.benchmarks)
  const openSettings = useAdeStore((s) => s.openSettings)

  const botStatus = useBotStore((s) => s.status)
  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)

  const availableCliCount = useMemo(
    () => runtimes.filter((r) => r.id !== 'local_builtin' && r.available).length,
    [runtimes]
  )

  const isGlobalView = mainView === 'global-board' || mainView === 'asset-library'

  const globalStats = useMemo(() => {
    let activeTasks = 0
    let totalAssets = 0
    let totalBenchmarks = 0

    for (const p of projects) {
      if (p.id === selectedProjectId) {
        activeTasks += tasks.filter(
          (t) =>
            t.status === 'todo' ||
            t.status === 'running' ||
            t.status === 'needs_you' ||
            t.status === 'review'
        ).length
        totalAssets += assets.length
        totalBenchmarks += benchmarks.length
      } else {
        const cached = byProjectId[p.id]
        if (cached) {
          activeTasks += cached.tasks.filter(
            (t) =>
              t.status === 'todo' ||
              t.status === 'running' ||
              t.status === 'needs_you' ||
              t.status === 'review'
          ).length
          totalAssets += cached.assets.length
          totalBenchmarks += cached.benchmarks.length
        }
      }
    }

    return {
      projectCount: projects.length,
      activeTasks,
      totalAssets,
      totalBenchmarks
    }
  }, [projects, selectedProjectId, tasks, assets, benchmarks, byProjectId])

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  )

  // 项目目录被删掉或移走时出一条提示（spec §9.3），照现有提示条的样式与消失方式：
  // 挂在全局 notice 上，用户点 X 关掉后不反复弹，只有缺失的项目变了才再出一条
  const missingDirectoryProject = useMemo(
    () => projects.find((p) => p.directoryMissing) ?? null,
    [projects]
  )
  useEffect(() => {
    if (!missingDirectoryProject) return
    useAdeStore.setState({
      notice: `项目「${missingDirectoryProject.name}」的目录不存在，请在 Bot 设置里更换`
    })
  }, [missingDirectoryProject?.id, missingDirectoryProject?.name])

  const currentBotState: BotWorkflowState | null =
    botStatus && botStatus.projectId === selectedProjectId
      ? botStatus.state
      : null
  const hasManagerEngine = coordinatorHasAgent(runtimeBindings)

  const healthTitle = utilityHealth
    ? `Agent 引擎运行中 (PID ${utilityHealth.pid}) · 已加载 ${utilityHealth.skillsCount} 个 Skills`
    : '正在连接本地 Agent 引擎...'

  return (
    <footer className="h-6 bg-shell-frame border-t border-border px-3 flex items-center justify-between gap-4 text-[11px] text-fg-subtle select-none shrink-0">
      {/* Left: Engine Health + CLI Count */}
      <div className="flex items-center gap-2 min-w-0 shrink-0">
        <button
          type="button"
          onClick={() => openSettings('diagnostics')}
          title={healthTitle}
          className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded hover:bg-hover hover:text-foreground transition-colors cursor-pointer"
        >
          <span
            aria-hidden="true"
            className={`w-1.5 h-1.5 rounded-full ${
              utilityHealth?.ok ? 'bg-emerald-400' : 'bg-rose-400 animate-pulse'
            }`}
          />
          <span>{utilityHealth?.ok ? '本地引擎在线' : '引擎未就绪'}</span>
        </button>

        <span className="h-3 w-px bg-border" aria-hidden="true" />

        <button
          type="button"
          onClick={() => openSettings('engine')}
          title={`已探测到 ${availableCliCount} 个可用外部 CLI（点击配置执行引擎）`}
          className="px-1.5 py-0.5 rounded font-mono hover:bg-hover hover:text-foreground transition-colors cursor-pointer"
        >
          CLI: {availableCliCount} 可用
        </button>
      </div>

      {/* Right: Contextual Portfolio or Project Summary */}
      <div className="flex items-center gap-2 min-w-0 truncate">
        {isGlobalView ? (
          <span className="truncate">
            项目 {globalStats.projectCount} · 活跃任务 {globalStats.activeTasks} · 素材{' '}
            {globalStats.totalAssets} · 蓝图 {globalStats.totalBenchmarks}
          </span>
        ) : selectedProject ? (
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate">
              {selectedProject.name} ({selectedProject.market}) ·{' '}
              {selectedProject.category} · {selectedProject.productionBudgetConfirmed ? `生产日预算 $${selectedProject.budgetDailyUsd}` : '生产预算未授权'} ·
              账号 {accounts.length} · SKU {skus.length}
            </span>
            {currentBotState && (
              <>
                <span className="h-3 w-px bg-border shrink-0" aria-hidden="true" />
                <span className="inline-flex items-center gap-1.5 shrink-0">
                  <span
                    aria-hidden="true"
                    className={`w-1.5 h-1.5 rounded-full ${
                      !hasManagerEngine && currentBotState === 'idle'
                        ? 'bg-amber-400'
                        : BOT_DOT_CLASS[currentBotState]
                    }`}
                  />
                  <span>
                    {!hasManagerEngine && currentBotState === 'idle'
                      ? '管家待配置'
                      : BOT_STATE_LABEL[currentBotState]}
                  </span>
                </span>
              </>
            )}
          </div>
        ) : (
          <span className="truncate">未选择项目 · 共 {projects.length} 个项目</span>
        )}
      </div>
    </footer>
  )
}
