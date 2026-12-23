import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import {
  AlertTriangle,
  BarChart3,
  Clock,
  FolderKanban,
  MessageSquare,
  Plus,
  RefreshCw,
  Target,
  User
} from 'lucide-react'
import type {
  AgentRole,
  Asset,
  BotWorkflowState,
  ObjectiveVerdict,
  OkrOverview,
  Project,
  Task,
  TaskPriority
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  BOARD_COLUMNS,
  formatShortTime,
  sortBoardTasks
} from '@renderer/components/board/board-columns'
import { StageFocusBar } from '@renderer/components/board/StageFocusBar'
import {
  buildStageBoardModel,
  selectStageReconcileTasks,
  type FocusCategory
} from '@renderer/components/board/board-stages'
import { useTaskStopSummaries } from '@renderer/components/board/useTaskStopSummaries'
import { useTaskCandidateChecks } from '@renderer/components/board/useTaskCandidateChecks'
import { collaborationCardLine, type CollaborationLine } from '@renderer/components/board/board-collaboration'
import { useCollaborationSummaries } from '@renderer/components/board/useCollaborationSummaries'
import { useTaskBoardSummaries } from '@renderer/components/board/useTaskBoardSummaries'
import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { boardWorkCountText, boardWorkReasonText } from '@renderer/components/board/board-work-copy'
import {
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  verdictBadge
} from '@renderer/components/okr/okr-helpers'
import {
  ROLE_META,
  TASK_STATUS_META,
  TASK_TYPE_LABEL
} from '@renderer/components/task-card/meta'
import {
  countWorkbenchNeedsYou,
  toPortfolioWorkbenchSummary
} from '../shell/NeedsYouDrawer'

const BOT_STATE_META: Record<
  BotWorkflowState,
  { label: string; dotClass: string }
> = {
  idle: { label: '空闲', dotClass: 'bg-fg-muted' },
  planning: { label: '制定计划中', dotClass: 'bg-sky-400 animate-pulse' },
  running: { label: '执行中', dotClass: 'bg-sky-400 animate-pulse' },
  waiting: { label: '等你处理', dotClass: 'bg-amber-400 animate-pulse' },
  paused: { label: '已暂停', dotClass: 'bg-rose-400' }
}

const PRIORITY_CLASS: Record<TaskPriority, string> = {
  P0: 'bg-danger-surface text-danger-fg border-border',
  P1: 'bg-warning-surface text-warning-fg border-border',
  P2: 'bg-surface text-fg-subtle border-border'
}

const VERDICT_CLASS: Record<ObjectiveVerdict | 'none', string> = {
  achieved: 'bg-success-surface text-success-fg border-border',
  partial: 'bg-warning-surface text-warning-fg border-border',
  missed: 'bg-danger-surface text-danger-fg border-border',
  no_data: 'bg-surface text-fg-subtle border-border',
  none: 'bg-surface text-fg-muted border-border'
}

const ROLE_OPTIONS = (Object.keys(ROLE_META) as AgentRole[]).map((role) => ({
  role,
  label: ROLE_META[role].label
}))

interface MergedProjectSnapshot {
  project: Project
  tasks: Task[]
  accountNameById: Map<string, string>
  skuCodeById: Map<string, string>
  assets: Asset[]
  okrOverview: OkrOverview | null
  botState: BotWorkflowState | null
  needsYouCount: number
}

interface PortfolioTaskCardProps {
  task: Task
  projectName: string
  accountName: string | null
  skuCode: string | null
  /** 六阶段投影的卡片副标题（与项目看板同源） */
  stageNote?: string | null
  /** 恢复有效阶段后的关注标记 / 对账风险标记 */
  attention?: boolean
  /** V1.5-02 扩展卡片协作行；boardCollaboration 开启时提供 */
  collaboration?: CollaborationLine | null
  workSummary?: TaskBoardSummaryView | null
  onOpenTask: (task: Task) => void
}

export function PortfolioTaskCard({
  task,
  projectName,
  accountName,
  skuCode,
  stageNote,
  attention,
  collaboration,
  workSummary,
  onOpenTask
}: PortfolioTaskCardProps) {
  const roleMeta = ROLE_META[task.agentRole]
  const isWaiting = task.status === 'needs_you' || Boolean(task.blockedReason)
  const stale = useAdeStore((s) => s.boardReadFailed[task.id])
  const workReason = stale && workSummary !== undefined
    ? '无法同步 · ' + (boardWorkReasonText(workSummary) ?? '待刷新')
    : boardWorkReasonText(workSummary)
  const workCount = boardWorkCountText(workSummary)

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      onOpenTask(task)
    }
  }

  return (
    <article
      tabIndex={0}
      onClick={() => onOpenTask(task)}
      onKeyDown={handleKeyDown}
      title={task.title}
      className={`rounded-xl p-3 bg-card border transition-colors cursor-pointer select-none space-y-2 focus:outline-none focus:ring-1 focus:ring-resize-handle ${
        isWaiting
          ? 'border-amber-500/45 hover:border-amber-400/75'
          : 'border-border hover:border-border-hover hover:bg-surface-hover'
      }`}
    >
      <div className="flex items-center gap-1 flex-wrap">
        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-selected text-foreground border border-border truncate max-w-[140px]">
          {projectName}
        </span>
        <span
          className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md border ${PRIORITY_CLASS[task.priority]}`}
        >
          {task.priority}
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
          {TASK_TYPE_LABEL[task.taskType]}
        </span>
        {task.isDemo && (
          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-warning-surface text-warning-fg border border-border">
            示例
          </span>
        )}
      </div>

      <h4 className="text-xs font-semibold text-foreground leading-snug line-clamp-2">
        {task.title}
      </h4>

      {/* V1.5-02 扩展卡片第二行：主责人、实际 Runtime、活跃协作者数；缺少观测值显示未确认 */}
      {collaboration && (
        <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-fg-muted">
          <span className="inline-flex items-center gap-1 min-w-0">
            <User className="w-2.5 h-2.5 text-fg-muted shrink-0" aria-hidden="true" />
            <span className="truncate">
              主责人 {collaboration.owner ?? '未确认'}
              {collaboration.ownerUnverified ? '（待核实）' : ''}
            </span>
          </span>
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono truncate max-w-[120px]">
            Runtime {collaboration.runtimeId ?? '未确认'}
          </span>
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
            活跃协作者 {collaboration.activeCollaborators ?? '未确认'}
          </span>
        </div>
      )}

      <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
        <span className="px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-border">
          {roleMeta.label}
        </span>
        <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle flex items-center gap-1">
          <User className="w-2.5 h-2.5 text-fg-muted" aria-hidden="true" />
          {task.assignee || '未分配'}
        </span>
        {accountName && (
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle truncate max-w-[130px]">
            {accountName}
          </span>
        )}
        {skuCode && (
          <span className="px-1.5 py-0.5 rounded-md bg-surface border border-border text-warning-fg font-mono">
            {skuCode}
          </span>
        )}
      </div>

      {(!workSummary || !workReason) && (attention || stageNote) && (
        <p className="text-[10px] leading-snug flex items-start gap-1 text-fg-muted">
          {attention && (
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0 mt-1" aria-label="需要关注" />
          )}
          {stageNote && <span className="min-w-0 truncate" title={stageNote}>{stageNote}</span>}
        </p>
      )}

      {(workReason || workCount) && (
        <div className="space-y-0.5 text-[10px] leading-snug" data-testid={`board-work-${task.id}`}>
          {workReason && (
            <p
              className={`min-w-0 truncate ${!stale && workSummary?.primaryReason.kind === 'ready' ? 'text-fg-muted' : 'text-warning-fg'}`}
              title={workReason}
            >
              {workReason}
            </p>
          )}
          {workCount && <p className="min-w-0 truncate text-fg-subtle" title={workCount}>{workCount}</p>}
        </div>
      )}

      {isWaiting && (
        <div className="rounded-lg bg-warning-surface border border-border px-2 py-1.5 text-[11px] text-warning-fg flex items-start gap-1.5">
          <AlertTriangle
            className="w-3.5 h-3.5 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <span className="min-w-0 leading-snug">
            <span className="font-semibold">等待人工：</span>
            <span>{task.blockedReason || '需要人工确认或补充素材'}</span>
          </span>
        </div>
      )}

      <div className="pt-1 border-t border-border flex items-center justify-between gap-2">
        <span className="text-[10px] text-fg-muted font-mono flex items-center gap-1">
          <Clock className="w-3 h-3" aria-hidden="true" />
          {formatShortTime(task.updatedAt)}
        </span>
      </div>
    </article>
  )
}

interface PortfolioColumnProps {
  title: string
  dotClass: string
  emptyText: string
  hint?: string
  count: number
  children: React.ReactNode
}

function PortfolioColumn({
  title,
  dotClass,
  emptyText,
  hint,
  count,
  children
}: PortfolioColumnProps) {
  return (
    <section className="rounded-2xl border border-border bg-panel flex flex-col min-h-[340px] min-w-0">
      <div className="px-3.5 py-2.5 border-b border-border shrink-0 space-y-1" title={hint}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
            <h3 className="text-xs font-semibold text-foreground whitespace-nowrap shrink-0">{title}</h3>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-surface text-fg-subtle border border-border shrink-0">
            {count}
          </span>
        </div>
        {hint && <p className="text-[10px] text-fg-muted leading-tight truncate">{hint}</p>}
      </div>
      <div className="p-2.5 space-y-2.5 flex-1 min-h-0 overflow-y-auto">
        {count === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-8 px-3 text-center text-[11px] text-fg-muted">
            {emptyText}
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  )
}

/**
 * Global CEO portfolio view (`mainView === 'global-board'`):
 * - Top section: cross-project health & OKR comparison cards
 * - Bottom section: cross-project 4-column task board with project & role filters
 */
export function GlobalPortfolioBoard() {
  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const liveTasks = useAdeStore((s) => s.tasks)
  const liveAccounts = useAdeStore((s) => s.accounts)
  const liveSkus = useAdeStore((s) => s.skus)
  const liveAssets = useAdeStore((s) => s.assets)
  const liveWorkbench = useAdeStore((s) => s.workbench)
  const selectProject = useAdeStore((s) => s.selectProject)
  const selectTask = useAdeStore((s) => s.selectTask)

  const liveBotStatus = useBotStore((s) => s.status)
  const liveOkrOverview = useOkrStore((s) => s.overview)
  const liveOkrProjectId = useOkrStore((s) => s.projectId)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)
  const portfolioLoading = useGlobalPortfolioStore((s) => s.loading)

  const setMainView = useUiShellStore((s) => s.setMainView)
  const openCreateModal = useUiShellStore((s) => s.openCreateModal)
  const boardStages = useUiShellStore((s) => s.boardStages)
  const setBoardStages = useUiShellStore((s) => s.setBoardStages)
  // V1.5-02：扩展卡片协作行，独立开关默认关闭，与 boardStages 并列
  const boardCollaboration = useUiShellStore((s) => s.boardCollaboration)
  const setBoardCollaboration = useUiShellStore((s) => s.setBoardCollaboration)
  const boardD5D = useUiShellStore((s) => s.boardD5D)
  const setBoardD5D = useUiShellStore((s) => s.setBoardD5D)
  const taskRunsByTaskId = useAdeStore((s) => s.taskRunsByTaskId)

  const [filterProjectId, setFilterProjectId] = useState<string>('all')
  const [filterRole, setFilterRole] = useState<string>('all')
  const [showFailedCancelled, setShowFailedCancelled] = useState(false)
  const [focusFilter, setFocusFilter] = useState<FocusCategory | null>(null)

  useEffect(() => {
    void useGlobalPortfolioStore.getState().refreshAll(projects)
  }, [projects])

  useEffect(() => {
    if (
      filterProjectId !== 'all' &&
      projects.length > 0 &&
      !projects.some((p) => p.id === filterProjectId)
    ) {
      setFilterProjectId('all')
    }
  }, [filterProjectId, projects])

  const snapshots = useMemo<MergedProjectSnapshot[]>(() => {
    return projects.map((project) => {
      const isSelected = project.id === selectedProjectId
      const cached = byProjectId[project.id]

      const projectTasks = isSelected ? liveTasks : (cached?.tasks ?? [])
      const projectAccounts = isSelected ? liveAccounts : (cached?.accounts ?? [])
      const projectSkus = isSelected ? liveSkus : (cached?.skus ?? [])
      const projectAssets = isSelected ? liveAssets : (cached?.assets ?? [])

      const okrOverview =
        isSelected && liveOkrProjectId === project.id
          ? liveOkrOverview
          : (cached?.okrOverview ?? null)

      const botState =
        isSelected && liveBotStatus?.projectId === project.id
          ? liveBotStatus.state
          : (cached?.botStatus?.state ?? null)

      const needsYouCount = isSelected
        ? countWorkbenchNeedsYou(liveWorkbench)
        : cached
          ? countWorkbenchNeedsYou(toPortfolioWorkbenchSummary(cached))
          : 0

      return {
        project,
        tasks: projectTasks,
        accountNameById: new Map(projectAccounts.map((a) => [a.id, a.name])),
        skuCodeById: new Map(projectSkus.map((s) => [s.id, s.code])),
        assets: projectAssets,
        okrOverview,
        botState,
        needsYouCount
      }
    })
  }, [
    projects,
    selectedProjectId,
    byProjectId,
    liveTasks,
    liveAccounts,
    liveSkus,
    liveAssets,
    liveWorkbench,
    liveBotStatus,
    liveOkrOverview,
    liveOkrProjectId
  ])

  const snapshotByProjectId = useMemo(
    () => new Map(snapshots.map((s) => [s.project.id, s])),
    [snapshots]
  )

  const allTasks = useMemo(
    () => snapshots.flatMap((s) => s.tasks),
    [snapshots]
  )

  const allAssets = useMemo(() => snapshots.flatMap((s) => s.assets), [snapshots])

  const scopedTasks = useMemo(
    () =>
      allTasks.filter((task) => {
        if (filterProjectId !== 'all' && task.projectId !== filterProjectId) {
          return false
        }
        if (filterRole !== 'all' && task.agentRole !== filterRole) {
          return false
        }
        return true
      }),
    [allTasks, filterProjectId, filterRole]
  )

  // 全局组合视图复用项目视图的阶段计算与计数规则（V1.5-01 §4.1 + FIX-05 停止风险摘要）
  const taskStopSummaryByTaskId = useTaskStopSummaries(boardStages, scopedTasks)
  const taskCandidateCheckByTaskId = useTaskCandidateChecks(boardStages, scopedTasks, allAssets)
  const stageModel = useMemo(
    () =>
      boardStages
        ? buildStageBoardModel(
            scopedTasks,
            allAssets,
            taskRunsByTaskId,
            taskStopSummaryByTaskId,
            taskCandidateCheckByTaskId
          )
        : null,
    [boardStages, scopedTasks, allAssets, taskRunsByTaskId, taskStopSummaryByTaskId, taskCandidateCheckByTaskId]
  )

  // V1.5-02：开关开启时取协作摘要（缺的补上，运行证据变了重读）；关闭时不发请求
  const taskCollaborationByTaskId = useCollaborationSummaries(boardCollaboration, scopedTasks)
  const taskBoardSummaryByTaskId = useTaskBoardSummaries(boardD5D, scopedTasks)

  const focusFilteredIds = useMemo(() => {
    if (!stageModel || !focusFilter) return null
    return new Set(
      [...stageModel.projections.entries()]
        .filter(([, projection]) => projection.focus.includes(focusFilter))
        .map(([taskId]) => taskId)
    )
  }, [stageModel, focusFilter])

  const allReconcileTasks = useMemo(
    () => (stageModel ? selectStageReconcileTasks(stageModel) : []),
    [stageModel]
  )
  const reconcileIdSet = useMemo(
    () => new Set(allReconcileTasks.map((task) => task.id)),
    [allReconcileTasks]
  )
  const visibleReconcileTasks = useMemo(
    () => (focusFilteredIds ? allReconcileTasks.filter((task) => focusFilteredIds.has(task.id)) : allReconcileTasks),
    [allReconcileTasks, focusFilteredIds]
  )
  const visibleArchived = useMemo(() => {
    if (!stageModel) return []
    return stageModel.archived.filter(
      (task) => !reconcileIdSet.has(task.id) && (!focusFilteredIds || focusFilteredIds.has(task.id))
    )
  }, [stageModel, reconcileIdSet, focusFilteredIds])

  const stageColumns = useMemo(() => {
    if (!stageModel) return []
    return stageModel.columns.map(({ col, tasks: colTasks }) => ({
      col,
      tasks: focusFilteredIds ? colTasks.filter((t) => focusFilteredIds.has(t.id)) : colTasks
    }))
  }, [stageModel, focusFilteredIds])

  const visibleTasks = useMemo(
    () =>
      showFailedCancelled
        ? scopedTasks
        : scopedTasks.filter(
            (t) => t.status !== 'failed' && t.status !== 'cancelled'
          ),
    [scopedTasks, showFailedCancelled]
  )

  const columns = useMemo(
    () =>
      BOARD_COLUMNS.map((col) => ({
        col,
        tasks: sortBoardTasks(
          visibleTasks.filter((t) => col.statuses.includes(t.status))
        )
      })),
    [visibleTasks]
  )

  const failedTasks = useMemo(
    () => sortBoardTasks(scopedTasks.filter((t) => t.status === 'failed')),
    [scopedTasks]
  )

  const cancelledTasks = useMemo(
    () => sortBoardTasks(scopedTasks.filter((t) => t.status === 'cancelled')),
    [scopedTasks]
  )

  const hiddenCount = showFailedCancelled
    ? 0
    : stageModel
      ? Math.max(0, stageModel.archived.length - allReconcileTasks.length)
      : scopedTasks.length - visibleTasks.length

  const handleOpenProjectBoard = (projectId: string) => {
    void selectProject(projectId)
    setMainView('project-board')
  }

  const handleOpenProjectChat = (projectId: string) => {
    void selectProject(projectId)
    setMainView('project-team')
  }

  const handleOpenTask = (task: Task) => {
    void (async () => {
      if (useAdeStore.getState().selectedProjectId !== task.projectId) {
        await selectProject(task.projectId)
      }
      selectTask(task.id)
    })()
  }

  const renderCards = (list: Task[]) =>
    list.map((task) => {
      const snap = snapshotByProjectId.get(task.projectId)
      const projectName = snap?.project.name ?? '未知项目'
      const accountName = task.accountTrackId
        ? snap?.accountNameById.get(task.accountTrackId) ?? null
        : null
      const skuCode = task.skuId
        ? snap?.skuCodeById.get(task.skuId) ?? null
        : null

      return (
        <PortfolioTaskCard
          key={task.id}
          task={task}
          projectName={projectName}
          accountName={accountName}
          skuCode={skuCode}
          stageNote={stageModel?.projections.get(task.id)?.note ?? null}
          attention={stageModel?.projections.get(task.id)?.attention ?? false}
          collaboration={
            boardCollaboration
              ? collaborationCardLine(
                  task,
                  taskRunsByTaskId[task.id],
                  taskCollaborationByTaskId[task.id]
                )
              : null
          }
          workSummary={boardD5D ? taskBoardSummaryByTaskId[task.id] ?? null : undefined}
          onOpenTask={handleOpenTask}
        />
      )
    })

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden bg-background text-foreground">
      {/* Header */}
      <div className="px-5 py-3 border-b border-border bg-background flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-fg-subtle shrink-0" aria-hidden="true" />
            <h1 className="text-sm font-semibold text-foreground truncate">
              全局看板
            </h1>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-surface text-fg-subtle border border-border">
              {projects.length} 个项目
            </span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            跨项目 OKR 达成率、管家运行态横评与全量任务流转看板
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void useGlobalPortfolioStore.getState().refreshAll(projects)}
            disabled={portfolioLoading}
            className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${portfolioLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            刷新
          </button>
          <button
            type="button"
            onClick={() => openCreateModal('project')}
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-xs font-semibold flex items-center gap-1.5 transition-opacity cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            新建项目
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-6">
        {/* Top Section: Project Progress Cards */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-fg-subtle uppercase tracking-wider">
              各项目进展横评
            </h2>
            <span className="text-[11px] text-fg-muted">
              点击项目卡片下钻查看项目看板
            </span>
          </div>

          {projects.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-panel p-8 text-center space-y-3">
              <FolderKanban
                className="w-8 h-8 text-fg-muted mx-auto"
                aria-hidden="true"
              />
              <div className="text-xs font-medium text-foreground">
                还没有业务项目
              </div>
              <p className="text-[11px] text-fg-muted max-w-sm mx-auto">
                创建一个项目工作空间后，即可配置账号轨道、主推 SKU、OKR 目标并由管家 Bot 驱动任务执行。
              </p>
              <button
                type="button"
                onClick={() => openCreateModal('project')}
                className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                新建项目
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {snapshots.map((snap) => {
                const { project, tasks: pTasks, okrOverview, botState, needsYouCount } = snap
                const nonCancelled = pTasks.filter((t) => t.status !== 'cancelled')
                const doneCount = nonCancelled.filter((t) => t.status === 'done').length
                const activeTotal = nonCancelled.length
                const completionPct =
                  activeTotal > 0 ? Math.round((doneCount / activeTotal) * 100) : 0

                const botMeta = botState ? BOT_STATE_META[botState] : null
                const okrObjective = okrOverview?.objective ?? null
                const okrScore = objectiveScoreFromOverview(okrOverview)
                const rawScoreBadge = objectiveScoreBadge(okrScore)
                const okrBadge = okrObjective
                  ? rawScoreBadge ?? verdictBadge(null)
                  : null
                const okrBadgeClass = okrObjective
                  ? VERDICT_CLASS[okrScore?.verdict ?? 'no_data']
                  : VERDICT_CLASS.none

                const isCurrent = project.id === selectedProjectId

                return (
                  <div
                    key={project.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleOpenProjectBoard(project.id)}
                    onKeyDown={(e) => {
                      if (
                        e.target === e.currentTarget &&
                        (e.key === 'Enter' || e.key === ' ')
                      ) {
                        e.preventDefault()
                        handleOpenProjectBoard(project.id)
                      }
                    }}
                    className={`rounded-xl border p-3.5 bg-card transition-colors cursor-pointer text-left space-y-3 focus:outline-none focus:ring-1 focus:ring-resize-handle ${
                      isCurrent
                        ? 'border-border-hover shadow-sm'
                        : 'border-border hover:border-border-hover hover:bg-surface-hover'
                    }`}
                  >
                    {/* Card Header */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h3 className="text-xs font-semibold text-foreground truncate">
                            {project.name} ({project.market})
                          </h3>
                          {project.isDemo && (
                            <span className="px-1.5 py-0.2 rounded text-[10px] font-medium bg-warning-surface text-warning-fg border border-border shrink-0">
                              示例
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-fg-muted mt-0.5 truncate">
                          {project.category} · 日预算 ${project.budgetDailyUsd}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {needsYouCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-warning-surface text-warning-fg border border-border">
                            待处理 {needsYouCount}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleOpenProjectChat(project.id)
                          }}
                          title="进入该项目聊天"
                          className="px-2 py-1 rounded-md bg-surface hover:bg-selected border border-border text-[11px] font-medium text-foreground flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          <MessageSquare className="w-3 h-3" aria-hidden="true" />
                          管家
                        </button>
                      </div>
                    </div>

                    {/* Bot Status + OKR */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="inline-flex items-center gap-1.5 text-fg-subtle">
                          <span
                            aria-hidden="true"
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              botMeta ? botMeta.dotClass : 'bg-fg-muted'
                            }`}
                          />
                          <span>管家：{botMeta ? botMeta.label : '未连接'}</span>
                        </span>

                        {okrBadge && (
                          <span
                            className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md border shrink-0 ${okrBadgeClass}`}
                          >
                            {okrBadge.label}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px] text-fg-subtle min-w-0">
                        <Target className="w-3 h-3 text-fg-muted shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {okrObjective ? okrObjective.title : '尚未设定本周期 OKR'}
                        </span>
                      </div>
                    </div>

                    {/* Task Completion Progress */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] mb-1">
                        <span className="text-fg-muted">任务交付进度</span>
                        <span className="font-mono text-fg-subtle">
                          {doneCount} / {activeTotal} ({completionPct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-surface overflow-hidden">
                        <div
                          className="h-full rounded-full bg-emerald-500 transition-all"
                          style={{ width: `${completionPct}%` }}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Bottom Section: Cross-Project Task Board */}
        <section className="space-y-3 min-w-0">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-xs font-semibold text-fg-subtle uppercase tracking-wider">
                跨项目全量任务看板
              </h2>
              {hiddenCount > 0 && (
                <span className="text-[11px] text-warning-fg">
                  · 已隐藏 {hiddenCount} 项{stageModel ? '已归档' : '失败/已取消'}
                </span>
              )}
            </div>

            {/* Filters */}
            <div className="flex items-center gap-2 flex-wrap">
              <select
                aria-label="按项目筛选任务"
                value={filterProjectId}
                onChange={(e) => setFilterProjectId(e.target.value)}
                className="bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
              >
                <option value="all">全部项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.market})
                  </option>
                ))}
              </select>

              <select
                aria-label="按 Agent 角色筛选任务"
                value={filterRole}
                onChange={(e) => setFilterRole(e.target.value)}
                className="bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
              >
                <option value="all">全部 Agent 角色</option>
                {ROLE_OPTIONS.map((opt) => (
                  <option key={opt.role} value={opt.role}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover">
                <input
                  type="checkbox"
                  checked={showFailedCancelled}
                  onChange={(e) => setShowFailedCancelled(e.target.checked)}
                  className="cursor-pointer"
                />
                <span>显示失败/已取消</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover">
                <input
                  type="checkbox"
                  checked={boardStages}
                  onChange={(e) => {
                    setBoardStages(e.target.checked)
                    setFocusFilter(null)
                  }}
                  className="cursor-pointer"
                />
                <span>六阶段看板</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover">
                <input
                  type="checkbox"
                  checked={boardCollaboration}
                  onChange={(e) => setBoardCollaboration(e.target.checked)}
                  className="cursor-pointer"
                />
                <span>协作卡片</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover">
                <input
                  type="checkbox"
                  checked={boardD5D}
                  onChange={(e) => setBoardD5D(e.target.checked)}
                  className="cursor-pointer"
                />
                <span>就绪与版本</span>
              </label>

              {stageModel && (
                <StageFocusBar
                  summary={stageModel.focus}
                  active={focusFilter}
                  onToggle={(category) =>
                    setFocusFilter((current) => (current === category ? null : category))
                  }
                />
              )}
            </div>
          </div>

          {stageModel && visibleReconcileTasks.length > 0 && (
            <div
              data-testid="stage-reconcile-section"
              className="rounded-2xl border border-danger-fg/40 bg-danger-surface/20 p-3 space-y-2.5"
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-danger-fg">
                  停止风险待对账（{visibleReconcileTasks.length}）
                </span>
                <span className="text-[11px] text-fg-muted">
                  已取消但停止结果未核实：禁止重派与转交，点击卡片进入项目任务进行人工核实
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-4 gap-3 min-w-0">
                {renderCards(visibleReconcileTasks)}
              </div>
            </div>
          )}

          <div className={stageModel ? 'overflow-x-auto pb-1' : undefined}>
            <div
              className={
                stageModel
                  ? 'grid grid-flow-col auto-cols-[minmax(248px,1fr)] gap-4'
                  : 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 min-w-0'
              }
            >
              {(stageModel ? stageColumns : columns).map(({ col, tasks: colTasks }) => (
                <PortfolioColumn
                  key={col.id}
                  title={col.title}
                  dotClass={col.dotClass}
                  emptyText={col.emptyText}
                  hint={col.hint}
                  count={colTasks.length}
                >
                  {renderCards(colTasks)}
                </PortfolioColumn>
              ))}
            </div>
          </div>

          {showFailedCancelled && stageModel && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 min-w-0">
              <PortfolioColumn
                title={`${TASK_STATUS_META.cancelled.label}（已归档）`}
                dotClass={TASK_STATUS_META.cancelled.dotClass}
                emptyText="当前筛选条件下无已归档任务"
                count={visibleArchived.length}
              >
                {renderCards(visibleArchived)}
              </PortfolioColumn>
            </div>
          )}

          {showFailedCancelled && !stageModel && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 min-w-0">
              <PortfolioColumn
                title={TASK_STATUS_META.failed.label}
                dotClass={TASK_STATUS_META.failed.dotClass}
                emptyText="当前筛选条件下无失败任务"
                count={failedTasks.length}
              >
                {renderCards(failedTasks)}
              </PortfolioColumn>
              <PortfolioColumn
                title={TASK_STATUS_META.cancelled.label}
                dotClass={TASK_STATUS_META.cancelled.dotClass}
                emptyText="当前筛选条件下无已取消任务"
                count={cancelledTasks.length}
              >
                {renderCards(cancelledTasks)}
              </PortfolioColumn>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
