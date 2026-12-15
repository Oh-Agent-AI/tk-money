import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clapperboard,
  Clock,
  Film,
  History,
  Loader2,
  X
} from 'lucide-react'
import type { Approval, Asset, ExecutorCapability } from '@shared/contracts'
import { executionBadge } from '@shared/execution'
import { platformDisplayLabel } from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { QuickActions } from '@renderer/components/task-card/QuickActions'
import { ArtifactCard, ArtifactEmptyState } from '@renderer/components/task-card/ArtifactCard'
import { FeedbackBanner } from '@renderer/components/task-card/FeedbackBanner'
import { BasicInfoEditor } from '@renderer/components/task-card/BasicInfoEditor'
import { RunHistoryList } from '@renderer/components/task-card/RunHistoryList'
import { ContentPackageEditor } from '@renderer/components/task-card/ContentPackageEditor'
import { ArtifactVersionList } from '@renderer/components/task-card/ArtifactVersionList'
import { PublishPanel } from '@renderer/components/task-card/PublishPanel'
import { ActivityHistory } from '@renderer/components/task-card/ActivityHistory'
import {
  ROLE_META,
  TASK_STATUS_META,
  TASK_TYPE_LABEL,
  buildProgressLine,
  formatDateTime,
  isTaskInRunningSet,
  parseJsonSafe,
  type InlineFeedback,
  type ProgressTone
} from '@renderer/components/task-card/meta'

const PROGRESS_TONE_META: Record<ProgressTone, { className: string }> = {
  running: { className: 'text-info-fg' },
  blocked: { className: 'text-warning-fg' },
  failed: { className: 'text-danger-fg' },
  waiting: { className: 'text-violet-300 [.theme-light_&]:text-violet-700' },
  success: { className: 'text-success-fg' },
  idle: { className: 'text-fg-subtle' }
}

function ProgressIcon({ tone }: { tone: ProgressTone }) {
  if (tone === 'running') return <Loader2 className="w-3.5 h-3.5 shrink-0 mt-0.5 animate-spin" />
  if (tone === 'blocked' || tone === 'failed')
    return tone === 'blocked' ? (
      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
    ) : (
      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
    )
  if (tone === 'success') return <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
  return <Clock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
}

export function TaskDetailDrawer() {
  const {
    selectedProjectId,
    selectedTaskId,
    selectTask,
    tasks,
    accounts,
    skus,
    assets,
    approvals,
    publishRecords,
    executorCapabilities,
    taskRunsByTaskId,
    runningTaskIds,
    settingsOpen,
    setPrimaryView,
    selectBenchmark,
    loadTaskRuns,
    loadProjectData
  } = useAdeStore()

  const task = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [tasks, selectedTaskId]
  )

  const [detailsOpen, setDetailsOpen] = useState(false)
  const [bannerFeedback, setBannerFeedback] = useState<InlineFeedback | null>(null)
  const [activityRefreshKey, setActivityRefreshKey] = useState(0)

  // Linked artifacts: taskId matches OR targetArtifactId matches, newest versionNo first
  const linkedArtifacts = useMemo(() => {
    if (!task) return []
    return assets
      .filter((a) => a.taskId === task.id || (task.targetArtifactId && a.id === task.targetArtifactId))
      .sort((a, b) => {
        if (b.versionNo !== a.versionNo) return b.versionNo - a.versionNo
        return b.createdAt.localeCompare(a.createdAt)
      })
  }, [assets, task])

  // 产物 on the card surface: bound target version first, else the newest linked version
  const currentArtifact = useMemo<Asset | null>(() => {
    if (task?.targetArtifactId) {
      const target = linkedArtifacts.find((a) => a.id === task.targetArtifactId)
      if (target) return target
    }
    return linkedArtifacts[0] ?? null
  }, [task, linkedArtifacts])

  const taskRuns = useMemo(() => {
    if (!task) return []
    const list = taskRunsByTaskId[task.id] ?? []
    return [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }, [task, taskRunsByTaskId])

  const latestRun = taskRuns[0] ?? null
  const activeRun = taskRuns.find((r) => r.status === 'running') ?? null

  const hasActiveRun = useMemo(() => {
    if (!task) return false
    return isTaskInRunningSet(runningTaskIds, task.id) || taskRuns.some((r) => r.status === 'running')
  }, [task, runningTaskIds, taskRuns])

  const capability = useMemo<ExecutorCapability | null>(() => {
    if (!task) return null
    return executorCapabilities.find((c) => c.agentRole === task.agentRole) ?? null
  }, [executorCapabilities, task])

  const linkedPublishApprovals = useMemo(() => {
    if (!task) return [] as Approval[]
    return approvals
      .filter((a) => a.taskId === task.id && a.kind === 'publish_confirm')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }, [approvals, task])

  const pendingApproval = linkedPublishApprovals.find((a) => a.status === 'pending') ?? null
  const hasActiveApproval = linkedPublishApprovals.some(
    (a) => a.status === 'approved' || a.status === 'pending'
  )

  const publishRecordCount = useMemo(
    () => (task ? publishRecords.filter((r) => r.taskId === task.id).length : 0),
    [publishRecords, task]
  )

  const account = useMemo(
    () => (task?.accountTrackId ? accounts.find((a) => a.id === task.accountTrackId) ?? null : null),
    [accounts, task]
  )
  const sku = useMemo(
    () => (task?.skuId ? skus.find((s) => s.id === task.skuId) ?? null : null),
    [skus, task]
  )

  // Load runs & reset card-level transient state whenever the selected task opens or changes
  useEffect(() => {
    if (!selectedTaskId) return
    setBannerFeedback(null)
    setDetailsOpen(false)
    void loadTaskRuns(selectedTaskId)
  }, [selectedTaskId, loadTaskRuns])

  // Poll AgentRun list while execution is in progress so the card surface
  // (启动执行 / 取消执行 / 一句进度) stays current without user refresh.
  useEffect(() => {
    if (!selectedTaskId || !hasActiveRun) return
    let stopped = false

    const poll = async () => {
      if (stopped) return
      await loadTaskRuns(selectedTaskId)
    }

    const initialTimer = window.setTimeout(() => {
      void poll()
    }, 500)
    const interval = window.setInterval(() => {
      void poll()
    }, 1500)

    return () => {
      stopped = true
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
    }
  }, [selectedTaskId, hasActiveRun, loadTaskRuns])

  // Escape key closes card (unless the settings modal is currently open)
  useEffect(() => {
    if (!selectedTaskId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !settingsOpen) {
        selectTask(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedTaskId, settingsOpen, selectTask])

  const handleOpenInStudio = (asset?: Asset) => {
    if (!task) return
    const meta = asset ? parseJsonSafe<{ benchmarkId?: string }>(asset.metadataJson) : null
    const targetBenchmarkId = meta?.benchmarkId ?? task.benchmarkId
    if (targetBenchmarkId) {
      selectBenchmark(targetBenchmarkId)
    }
    setPrimaryView('studio')
    selectTask(null)
  }

  const handleActionChanged = () => {
    setActivityRefreshKey((k) => k + 1)
  }

  if (!selectedTaskId || !task) return null

  const roleMeta = ROLE_META[task.agentRole]
  const statusMeta = TASK_STATUS_META[task.status]
  const progress = buildProgressLine({
    task,
    isRunning: hasActiveRun,
    latestRun,
    hasPendingApproval: pendingApproval !== null,
    hasApprovedApproval: hasActiveApproval,
    publishRecordCount,
    currentArtifact
  })
  const progressToneMeta = PROGRESS_TONE_META[progress.tone]

  return (
    <div
      className="fixed inset-0 z-40 bg-black/65 backdrop-blur-[2px] flex justify-end"
      onClick={() => selectTask(null)}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`任务卡：${task.title}`}
        onClick={(e) => e.stopPropagation()}
        className="w-[520px] max-w-[92vw] h-full bg-background border-l border-border shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Sticky Card Header */}
        <header className="px-5 py-3.5 border-b border-border bg-surface flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-medium ${statusMeta.badgeClass}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dotClass}`} />
                {statusMeta.label}
              </span>
              {account && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
                  {account.name} · {platformDisplayLabel(account.platform, 'YT', 'TK')}
                </span>
              )}
              {sku && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
                  SKU · {sku.code}
                </span>
              )}
              {task.isDemo && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-warning-surface text-warning-fg border border-warning-fg/30">
                  示例
                </span>
              )}
            </div>
            <h2 className="text-sm font-semibold text-foreground leading-snug break-words">{task.title}</h2>
            <div className="flex items-center gap-2 text-[11px] text-fg-subtle flex-wrap">
              <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${roleMeta.className}`}>
                {TASK_TYPE_LABEL[task.taskType]} · {roleMeta.label}
              </span>
              {executionBadge(task.execution) && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded border border-border bg-surface text-fg-subtle">
                  {executionBadge(task.execution)}
                </span>
              )}
              {task.blockedReason && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-warning-surface text-warning-fg border border-warning-fg/30 text-[11px]">
                  <AlertTriangle className="w-3 h-3" />
                  已阻塞
                </span>
              )}
              <span className="text-fg-muted font-mono text-[10px]">{task.id}</span>
              <span className="text-fg-muted font-mono text-[10px]">更新于 {formatDateTime(task.updatedAt)}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => selectTask(null)}
            className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-surface-hover transition-colors cursor-pointer shrink-0"
            title="关闭任务卡 (Esc)"
            aria-label="关闭任务卡"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {bannerFeedback && (
          <FeedbackBanner feedback={bannerFeedback} onDismiss={() => setBannerFeedback(null)} />
        )}

        {/* Card Body: 产物 · 一句进度 · 当前状态动作；其余收进详情 */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <div className={`flex items-start gap-2 text-xs leading-relaxed ${progressToneMeta.className}`}>
            <ProgressIcon tone={progress.tone} />
            <span className="break-words min-w-0">{progress.text}</span>
          </div>

          <section className="rounded-xl bg-surface border border-border p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <Film className="w-3.5 h-3.5 text-fuchsia-400 [.theme-light_&]:text-fuchsia-600" />
                产物{currentArtifact ? ` · v${currentArtifact.versionNo}` : ''}
              </h3>
              <button
                type="button"
                onClick={() => handleOpenInStudio()}
                className="text-[11px] text-fg-subtle hover:text-foreground flex items-center gap-1 cursor-pointer"
              >
                <Clapperboard className="w-3.5 h-3.5" />
                前往素材工坊
              </button>
            </div>
            {currentArtifact ? (
              <ArtifactCard
                task={task}
                asset={currentArtifact}
                onOpenStudio={handleOpenInStudio}
                onFeedback={setBannerFeedback}
              />
            ) : (
              <ArtifactEmptyState onOpenStudio={() => handleOpenInStudio()} />
            )}
            {!hasActiveRun && ['general', 'content'].includes(task.taskType) &&
              !task.execution?.expectedOutputs.some((output) => output.required && (output.kind === 'structured_data' || output.kind === 'image')) &&
              ['todo', 'needs_you', 'review'].includes(task.status) && (
              <ContentPackageEditor key={task.id} task={task} assets={assets}
                onSaved={() => loadProjectData(task.projectId)} />
            )}
          </section>

          <QuickActions
            task={task}
            capability={capability}
            isRunning={hasActiveRun}
            activeRun={activeRun}
            pendingApproval={pendingApproval}
            hasActiveApproval={hasActiveApproval}
            onFeedback={setBannerFeedback}
            onChanged={handleActionChanged}
          />

          {/* Collapsed read-only details; expand to reach everything else */}
          <div className="rounded-xl bg-surface border border-border">
            <button
              type="button"
              onClick={() => setDetailsOpen((open) => !open)}
              aria-expanded={detailsOpen}
              className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left cursor-pointer hover:bg-surface-hover rounded-xl transition-colors"
            >
              <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <History className="w-3.5 h-3.5 text-fg-subtle" />
                详情
                <span className="text-[11px] font-normal text-fg-muted">
                  {taskRuns.length} 次运行 · {linkedArtifacts.length} 个版本 · 只读
                </span>
              </span>
              <ChevronDown
                className={`w-4 h-4 text-fg-subtle shrink-0 transition-transform ${detailsOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {detailsOpen && (
              <div className="px-3 pb-3 pt-1 space-y-3 border-t border-border">
                <BasicInfoEditor task={task} onFeedback={setBannerFeedback} onChanged={handleActionChanged} />
                <RunHistoryList
                  task={task}
                  taskRuns={taskRuns}
                  capability={capability}
                  isRunning={hasActiveRun}
                  onFeedback={setBannerFeedback}
                  onChanged={handleActionChanged}
                />
                <ArtifactVersionList
                  task={task}
                  linkedArtifacts={linkedArtifacts}
                  onOpenStudio={handleOpenInStudio}
                  onFeedback={setBannerFeedback}
                />
                {task.taskType === 'publish' && (
                  <PublishPanel task={task} onFeedback={setBannerFeedback} onChanged={handleActionChanged} />
                )}
                <ActivityHistory task={task} projectId={selectedProjectId} key={activityRefreshKey} />
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  )
}
