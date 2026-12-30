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
  MessageSquare,
  Users,
  X
} from 'lucide-react'
import type { Approval, Asset, ExecutorCapability, Task } from '@shared/contracts'
import type { TaskWorkActionView } from '@shared/d5d-board-contracts'
import { executionBadge } from '@shared/execution'
import { WORKFLOW_KIT_EXECUTOR_ID } from '@shared/execution-contract'
import { platformDisplayLabel } from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { useBoardDelegations } from '@renderer/components/board/useBoardDelegations'
import { QuickActions } from '@renderer/components/task-card/QuickActions'
import { WorkflowRunPanel } from '@renderer/components/task-card/WorkflowRunPanel'
import { ArtifactCard, ArtifactEmptyState } from '@renderer/components/task-card/ArtifactCard'
import { FeedbackBanner } from '@renderer/components/task-card/FeedbackBanner'
import { BasicInfoEditor } from '@renderer/components/task-card/BasicInfoEditor'
import { RunHistoryList } from '@renderer/components/task-card/RunHistoryList'
import { ContentPackageEditor } from '@renderer/components/task-card/ContentPackageEditor'
import { ArticlePackageEditor } from '@renderer/components/task-card/ArticlePackageEditor'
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
import { workerFactLines } from '@renderer/components/board/board-collaboration'
import { useCollaborationSummaries } from '@renderer/components/board/useCollaborationSummaries'
import { useTaskCandidateChecks } from '@renderer/components/board/useTaskCandidateChecks'
import { useTaskWorkContext } from '@renderer/components/board/useTaskWorkContext'
import { TaskDiscussionPanel } from '@renderer/components/task-card/TaskDiscussionPanel'
import {
  boardTaskStatusText,
  boardWorkReasonDetailText,
  inputPortVersionLine
} from '@renderer/components/board/board-work-copy'

const PROGRESS_TONE_META: Record<ProgressTone, { className: string }> = {
  running: { className: 'text-info-fg' },
  blocked: { className: 'text-warning-fg' },
  failed: { className: 'text-danger-fg' },
  waiting: { className: 'text-violet-300 [.theme-light_&]:text-violet-700' },
  success: { className: 'text-success-fg' },
  idle: { className: 'text-fg-subtle' }
}

export function openTaskWorkProjectChat(): void {
  useUiShellStore.getState().setMainView('project-team')
  useAdeStore.getState().selectTask(null)
}

export function resolveTaskWorkAction(
  action: TaskWorkActionView,
  task: Pick<Task, 'id' | 'projectId'>,
  tasks: readonly Task[],
  assets: readonly Asset[],
  stale: boolean
) {
  const report = action.targetKind === 'artifact'
    ? assets.find((asset) => asset.id === action.targetId && asset.projectId === task.projectId) ?? null
    : null
  const linkedTask = action.targetKind === 'task' && action.targetId !== task.id
    ? tasks.find((item) => item.id === action.targetId && item.projectId === task.projectId) ?? null
    : null
  const isSelfTask = action.targetKind === 'task' && action.targetId === task.id
  const isProjectAction = action.targetKind === 'project' && action.targetId === task.projectId
  return {
    report,
    linkedTask,
    isSelfTask,
    isProjectAction,
    disabled: stale || (!report && !linkedTask && !isSelfTask && !isProjectAction)
  }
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
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const selectedTaskId = useAdeStore((s) => s.selectedTaskId)
  const selectTask = useAdeStore((s) => s.selectTask)
  const tasks = useAdeStore((s) => s.tasks)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const assets = useAdeStore((s) => s.assets)
  const approvals = useAdeStore((s) => s.approvals)
  const publishRecords = useAdeStore((s) => s.publishRecords)
  const executorCapabilities = useAdeStore((s) => s.executorCapabilities)
  const taskRunsByTaskId = useAdeStore((s) => s.taskRunsByTaskId)
  const runningTaskIds = useAdeStore((s) => s.runningTaskIds)
  const settingsOpen = useAdeStore((s) => s.settingsOpen)
  const setPrimaryView = useAdeStore((s) => s.setPrimaryView)
  const selectBenchmark = useAdeStore((s) => s.selectBenchmark)
  const loadTaskRuns = useAdeStore((s) => s.loadTaskRuns)
  const loadProjectData = useAdeStore((s) => s.loadProjectData)
  const refreshProjectOperationalData = useAdeStore((s) => s.refreshProjectOperationalData)

  // V1.5-02：扩展卡片协作详情，与看板卡片共用同一个独立开关（默认关闭）
  const boardCollaboration = useUiShellStore((s) => s.boardCollaboration)
  const boardD5D = useUiShellStore((s) => s.boardD5D)

  const task = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [tasks, selectedTaskId]
  )

  // V1.5-02：开关开启且打开详情时取协作摘要（运行证据变了重读，详情里的活跃数才是当前值）
  const summaryTasks = useMemo(() => (task ? [task] : []), [task])
  const taskCollaborationByTaskId = useCollaborationSummaries(boardCollaboration, summaryTasks)
  const candidateCheckByTaskId = useTaskCandidateChecks(Boolean(task), summaryTasks, assets)
  const quality = selectedTaskId ? candidateCheckByTaskId[selectedTaskId]?.quality : undefined
  const { context: workContext, planHistory, stale, refresh } = useTaskWorkContext(boardD5D, task, null)
  const { data: delegationOverview } = useBoardDelegations(task?.projectId ?? null, {
    refreshKey: task ? `${task.status}:${task.updatedAt}:${task.targetArtifactId ?? ''}` : ''
  })
  const originDelegationGroup = useMemo(() => {
    if (!task || !delegationOverview) return null
    return (
      delegationOverview.groups.find(
        (group) =>
          group.linkedTasks.some((linked) => linked.taskId === task.id) ||
          group.attemptChains.some((chain) => chain.some((attempt) => attempt.taskId === task.id))
      ) ?? null
    )
  }, [delegationOverview, task])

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

  // 打开任务抽屉及收到同项目团队动态（如后台返工提交 v2 候选）时静默刷新任务与产物，避免顶部候选停留在旧版本。
  const taskProjectId = task?.projectId ?? null
  useEffect(() => {
    if (!selectedTaskId || !taskProjectId) return
    void refreshProjectOperationalData(taskProjectId).catch(() => undefined)
    const subscribe = typeof window !== 'undefined' ? window.ade?.team?.onChanged : undefined
    if (!subscribe) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = subscribe((hint) => {
      if (hint?.projectId !== taskProjectId) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void refreshProjectOperationalData(taskProjectId).catch(() => undefined)
        void loadTaskRuns(selectedTaskId)
      }, 200)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribe()
    }
  }, [selectedTaskId, taskProjectId, refreshProjectOperationalData, loadTaskRuns])

  // V1.5-02：详情里的协作摘要取自共享缓存；何时重读见 useCollaborationSummaries
  const collaborationSummary = selectedTaskId
    ? taskCollaborationByTaskId[selectedTaskId] ?? null
    : null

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
  // V1.5-02：详情里的协作者可验证事实（各自负责的产物数 / 消息数 / 运行与等待状态）
  const collaborationFacts =
    boardCollaboration && collaborationSummary ? workerFactLines(collaborationSummary) : []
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
              {originDelegationGroup && (
                <button
                  type="button"
                  data-testid="task-drawer-open-source-chat"
                  onClick={() => {
                    selectTask(null)
                    useUiShellStore
                      .getState()
                      .openChatMessage(task.projectId, originDelegationGroup.sourceMessageId)
                  }}
                  className="inline-flex items-center gap-1 text-[10px] text-info-fg hover:underline cursor-pointer"
                >
                  <MessageSquare className="w-3 h-3" aria-hidden="true" />
                  查看来源对话
                </button>
              )}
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

          {originDelegationGroup && (
            <section
              aria-label="工作记录"
              data-testid="task-work-attempts-timeline"
              className="rounded-xl bg-surface border border-border p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">工作记录（尝试与交付演进）</h3>
                {task.targetArtifactId && (
                  <span className="text-[10px] text-fg-subtle">
                    当前候选 {linkedArtifacts.find((asset) => asset.id === task.targetArtifactId)?.versionNo != null
                      ? `v${linkedArtifacts.find((asset) => asset.id === task.targetArtifactId)!.versionNo}`
                      : '已绑定'}
                  </span>
                )}
              </div>
              {task.reviewFeedback && (
                <p className="text-[11px] text-warning-fg leading-snug">退回意见：{task.reviewFeedback}</p>
              )}
              <ol className="space-y-1.5">
                {originDelegationGroup.attemptChains
                  .flat()
                  .filter(
                    (attempt) =>
                      attempt.taskId === task.id ||
                      originDelegationGroup.linkedTasks.some((linked) => linked.taskId === task.id && attempt.taskId === task.id)
                  )
                  .map((attempt) => (
                    <li key={attempt.turnId} className="text-[11px] text-fg-subtle leading-snug">
                      <span className="text-foreground">{attempt.memberName}</span>
                      {' · '}
                      {attempt.kind === 'inquiry' ? '问询' : '任务'}
                      {' · '}
                      {attempt.status === 'failed'
                        ? `失败${attempt.blockerText ? `：${attempt.blockerText}` : ''}`
                        : attempt.status === 'succeeded'
                          ? '已执行'
                          : attempt.status}
                      {attempt.delegationMessageId && (
                        <button
                          type="button"
                          className="ml-2 text-info-fg hover:underline cursor-pointer"
                          onClick={() => {
                            selectTask(null)
                            useUiShellStore.getState().openChatMessage(task.projectId, attempt.delegationMessageId!)
                          }}
                        >
                          查看执行过程
                        </button>
                      )}
                    </li>
                  ))}
              </ol>
            </section>
          )}

          {boardD5D && (
            <div className="flex items-center justify-between text-xs">
              <span role="status" className="text-warning-fg">
                {stale ? '工作上下文或历史无法同步，已有数据可能过期' : !workContext ? '工作上下文待同步' : ''}
              </span>
              <button type="button" className="text-info-fg" onClick={refresh}>刷新工作上下文</button>
            </div>
          )}
          {boardD5D && workContext && (
            <section aria-label="任务工作上下文" className="rounded-xl bg-surface border border-border p-3 space-y-2" data-testid="d5d-work-context">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">工作上下文</h3>
                <span className="text-[10px] text-fg-subtle">{workContext.primaryReason.label}</span>
              </div>
              {workContext.primaryReason.detail && (
                <p className="text-[11px] text-warning-fg leading-snug">
                  {boardWorkReasonDetailText(workContext.primaryReason.detail)}
                </p>
              )}
              {workContext.dependency.total > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] text-fg-subtle">
                    上游签收 {workContext.dependency.satisfied}/{workContext.dependency.total}
                  </p>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {workContext.dependency.upstreams.map((upstream) => (
                      <button
                        key={upstream.taskId}
                        type="button"
                        onClick={() => selectTask(upstream.taskId)}
                        className="px-2 py-0.5 rounded-md border border-border bg-panel text-[10px] text-info-fg cursor-pointer max-w-full truncate"
                        title={boardWorkReasonDetailText(upstream.reason) ?? upstream.title}
                      >
                        {upstream.title} · {boardTaskStatusText(upstream.status)}{upstream.satisfied ? ' ✓' : ''}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {workContext.inputPorts.length > 0 && (
                <div id="d5d-input-ports" className="space-y-1">
                  <p className="text-[11px] text-fg-subtle">输入端口版本</p>
                  {workContext.inputPorts.map((port) => (
                    <p key={port.port} className="text-[10px] text-fg-muted leading-snug break-words">
                      {inputPortVersionLine(port)}
                    </p>
                  ))}
                </div>
              )}
              {workContext.downstream.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] text-fg-subtle">下游</span>
                  {workContext.downstream.map((downstream) => (
                    <button
                      key={downstream.taskId}
                      type="button"
                      onClick={() => selectTask(downstream.taskId)}
                      className="px-2 py-0.5 rounded-md border border-border bg-panel text-[10px] text-info-fg cursor-pointer max-w-full truncate"
                    >
                      {downstream.title} · {boardTaskStatusText(downstream.status)}
                    </button>
                  ))}
                </div>
              )}
              {workContext.availableActions.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {workContext.availableActions.map((action) => {
                    const { report, linkedTask, isProjectAction, disabled } = resolveTaskWorkAction(
                      action,
                      task,
                      tasks,
                      assets,
                      stale
                    )
                    return (
                      <button
                        key={action.kind + '-' + action.targetId}
                        type="button"
                        disabled={disabled}
                        title={disabled ? '当前无法直接操作' : action.label}
                        onClick={() => {
                          if (linkedTask) selectTask(linkedTask.id)
                          if (report) void window.ade.shell.openPath(report.filePath).catch(() =>
                            setBannerFeedback({ tone: 'error', text: '无法打开检查报告，请核实文件是否存在' })
                          )
                          if (action.kind === 'reconcile_stop') {
                            document.getElementById('task-quick-actions')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                            window.setTimeout(() => {
                              document.querySelector<HTMLTextAreaElement>('#task-quick-actions textarea[placeholder^="核实说明"]')?.focus()
                            }, 350)
                          }
                          if (action.kind === 'reauthorize_input') {
                            document.getElementById('d5d-input-ports')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                          }
                          if (isProjectAction) openTaskWorkProjectChat()
                        }}
                        className="px-2 py-0.5 rounded-md border border-border bg-panel text-[10px] text-fg-subtle cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {action.label}{disabled ? '（暂不可用）' : ''}
                      </button>
                    )
                  })}
                </div>
              )}
              {planHistory.length > 0 && (
                <div className="space-y-1 border-t border-border pt-2">
                  <p className="text-[11px] text-fg-subtle">计划变更历史</p>
                  {planHistory.slice(0, 5).map((entry) => (
                    <div key={entry.id} className="rounded-lg border border-border p-1.5 space-y-0.5">
                      <p className="text-[10px] text-fg-muted">
                        v{entry.previousVersion ?? '?'} → v{entry.version ?? '?'} · {entry.reason ?? '未记录原因'}
                      </p>
                      {entry.structuredDiff ? (
                        entry.changes.map((change, index) => (
                          <p key={`${entry.id}-${index}`} className="text-[10px] text-fg-subtle leading-snug">
                            {change.summary}
                          </p>
                        ))
                      ) : (
                        <p className="text-[10px] text-fg-muted">{entry.note ?? '历史未记录'}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <TaskDiscussionPanel key={`${task.projectId}:${task.id}`} task={task} />

          {quality && quality.checks.length > 0 && (
            <section aria-label="质量检查" className="rounded-xl bg-surface border border-border p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">质量检查</h3>
                {quality.requiredTotal > 0 && (
                  <span className="text-[11px] text-fg-subtle">必需 {quality.requiredPassed}/{quality.requiredTotal}</span>
                )}
              </div>
              {quality.checks.map((check) => (
                <div key={check.reviewTaskId} className="rounded-lg border border-border p-2 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-foreground">
                      {check.title}
                      {check.required ? '（必需）' : '（建议）'}
                    </span>
                    <span className="text-fg-subtle">{check.verdict ?? check.status}</span>
                  </div>
                  <p className="text-[10px] text-fg-muted">
                    候选 {check.candidateVersionNo != null ? `v${check.candidateVersionNo}` : '未绑定'}
                    {check.attempt != null ? ` · 第 ${check.attempt} 次` : ''}
                    {' · '}
                    {check.reportRegistered ? '报告已登记' : '报告未登记'}
                  </p>
                  {check.reason && <p className="text-[11px] text-warning-fg leading-snug">{check.reason}</p>}
                  <div className="flex items-center gap-3 text-[10px]">
                    <button type="button" className="text-info-fg cursor-pointer" onClick={() => selectTask(check.reviewTaskId)}>
                      查看质检任务
                    </button>
                    {check.reportArtifactId && (
                      <span className="text-fg-muted font-mono">报告 {check.reportArtifactId}</span>
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}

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
            {!hasActiveRun && ['general', 'content'].includes(task.taskType) &&
              ['todo', 'needs_you', 'review'].includes(task.status) && (
              <ArticlePackageEditor key={`${task.id}-article`} task={task}
                onSaved={() => loadProjectData(task.projectId)} />
            )}
          </section>

          <div id="task-quick-actions">
          <QuickActions
            task={task}
            capability={capability}
            isRunning={hasActiveRun}
            activeRun={activeRun}
            pendingApproval={pendingApproval}
            hasActiveApproval={hasActiveApproval}
            onFeedback={setBannerFeedback}
            onChanged={handleActionChanged}
            onOpenRunHistory={() => {
              setDetailsOpen(true)
              requestAnimationFrame(() => {
                document.getElementById('task-run-history')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              })
            }}
          />
          </div>

          {/* 05D D4：工作流任务的运行面板（修订 / 清单进度 / 回执 / 候选与当前可用动作） */}
          {task.execution?.executorId === WORKFLOW_KIT_EXECUTOR_ID && (
            <WorkflowRunPanel taskId={task.id} onFeedback={setBannerFeedback} />
          )}

          {/* V1.5-02 扩展详情：主责人 / 实际 Runtime / 活跃协作者与授权范围内的证据（boardCollaboration 开启时显示） */}
          {boardCollaboration && (
            <section className="rounded-xl bg-surface border border-border p-3 space-y-2">
              <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-fg-subtle" />
                协作与证据
              </h3>
              <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-fg-muted">
                <span>
                  主责人 {collaborationSummary?.owner ?? '未确认'}
                  {collaborationSummary?.ownerUnverified ? '（待核实）' : ''}
                </span>
                <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono">
                  Runtime {collaborationSummary?.runtimeId ?? '未确认'}
                </span>
                <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
                  活跃协作者 {collaborationSummary ? collaborationSummary.activeWorkerCount : '未确认'}
                </span>
              </div>
              {!collaborationSummary ? (
                <p className="text-[10px] text-fg-muted leading-snug">
                  协作摘要尚未观测到，稍后自动补拉。
                </p>
              ) : collaborationFacts.length === 0 ? (
                <p className="text-[10px] text-fg-muted leading-snug">
                  本任务没有 Worker 协作记录（无 scope），活跃协作者数为 0 是观测事实。
                </p>
              ) : (
                <div className="space-y-2">
                  {collaborationFacts.map((worker, index) => {
                    const workerSummary = collaborationSummary.workers[index]
                    return (
                      <div
                        key={worker.scopeId ?? `${worker.workerId}-${index}`}
                        className="rounded-lg bg-panel border border-border px-2 py-1.5 space-y-1"
                      >
                        <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-fg-muted">
                          <span className="text-fg-subtle font-medium truncate max-w-[160px]">
                            {worker.workerId}
                          </span>
                          <span className="px-1 py-0.5 rounded bg-surface border border-border">
                            {worker.active ? '执行中' : worker.scopeStatus === 'completed' ? '已结束' : worker.scopeStatus === 'cancelled' ? '已取消' : '待命'}
                          </span>
                          <span className="font-mono">
                            {worker.runtimeId ?? '未确认'}
                          </span>
                          {worker.runStatus && (
                            <span>运行 {worker.runStatus}</span>
                          )}
                          {worker.waitingReason && (
                            <span className="text-warning-fg truncate max-w-[180px]">
                              等待人工：{worker.waitingReason}
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-fg-muted leading-snug">
                          产物 {worker.artifactCount} 项 · 授权输入 {worker.inputArtifactCount} 项 ·
                          消息 {worker.messageCount} 条（未读 {worker.unreadMessageCount}）
                        </p>
                        {workerSummary.artifactIds.length > 0 && (
                          <p className="text-[10px] text-fg-subtle font-mono truncate">
                            产物：{workerSummary.artifactIds
                              .map((artifactId) => {
                                const asset = assets.find((a) => a.id === artifactId)
                                return asset ? `${asset.id}（v${asset.versionNo} ${asset.kind}）` : artifactId
                              })
                              .join('、')}
                          </p>
                        )}
                        {collaborationSummary.messages.length > 0 && (
                          <div className="space-y-0.5">
                            {collaborationSummary.messages.slice(0, 5).map((message) => (
                              <p
                                key={message.id}
                                className="text-[10px] text-fg-muted leading-snug truncate"
                              >
                                [{message.kind}/{message.status}] {message.sourceWorkerId}
                                {message.targetWorkerId ? ` → ${message.targetWorkerId}` : ''}：
                                {message.question}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          )}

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
                <div id="task-run-history">
                  <RunHistoryList
                    task={task}
                    taskRuns={taskRuns}
                    capability={capability}
                    isRunning={hasActiveRun}
                    onFeedback={setBannerFeedback}
                    onChanged={handleActionChanged}
                  />
                </div>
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
