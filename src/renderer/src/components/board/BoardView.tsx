import { useMemo, useState } from 'react'
import { FolderKanban, MessageSquare } from 'lucide-react'
import type { Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { TASK_STATUS_META } from '@renderer/components/task-card/meta'
import {
  BOARD_COLUMNS,
  collectAssignees,
  matchesBoardFilters,
  sortBoardTasks
} from './board-columns'
import { BoardCard } from './BoardCard'
import { BoardColumnShell } from './BoardColumnShell'
import { StageFocusBar } from './StageFocusBar'
import {
  buildStageBoardModel,
  selectStageReconcileTasks,
  type FocusCategory
} from './board-stages'
import { collaborationCardLine } from './board-collaboration'
import { useCollaborationSummaries } from './useCollaborationSummaries'
import { useTaskStopSummaries } from './useTaskStopSummaries'
import { useTaskCandidateChecks } from './useTaskCandidateChecks'
import { useTaskBoardSummaries } from './useTaskBoardSummaries'
import { useBoardDelegations } from './useBoardDelegations'

const EMPTY_PROJECT_TEXT = '还没有任务。在对话里告诉 Bot 这周的目标，它会拆出任务。'

export function BoardView() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const tasks = useAdeStore((s) => s.tasks)
  const { data: delegationOverview } = useBoardDelegations(selectedProjectId)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const assets = useAdeStore((s) => s.assets)
  const taskRunsByTaskId = useAdeStore((s) => s.taskRunsByTaskId)
  const setCenterView = useAdeStore((s) => s.setCenterView)
  const boardStages = useUiShellStore((s) => s.boardStages)
  const setBoardStages = useUiShellStore((s) => s.setBoardStages)
  // V1.5-02：扩展卡片协作行，独立开关默认关闭，与 boardStages 并列
  const boardCollaboration = useUiShellStore((s) => s.boardCollaboration)
  const setBoardCollaboration = useUiShellStore((s) => s.setBoardCollaboration)
  const boardD5D = useUiShellStore((s) => s.boardD5D)
  const setBoardD5D = useUiShellStore((s) => s.setBoardD5D)

  const [filterAccountId, setFilterAccountId] = useState('all')
  const [filterAssignee, setFilterAssignee] = useState('all')
  const [showFailedCancelled, setShowFailedCancelled] = useState(false)
  const [focusFilter, setFocusFilter] = useState<FocusCategory | null>(null)

  const assignees = useMemo(() => collectAssignees(tasks), [tasks])
  const accountNameById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a.name])),
    [accounts]
  )
  const skuCodeById = useMemo(() => new Map(skus.map((s) => [s.id, s.code])), [skus])

  const scopedTasks = useMemo(
    () =>
      tasks.filter((t) => matchesBoardFilters(t, filterAccountId, filterAssignee)),
    [tasks, filterAccountId, filterAssignee]
  )

  // V1.5-02：开关开启时取协作摘要（缺的补上，运行证据变了重读）；关闭时不发请求
  const taskCollaborationByTaskId = useCollaborationSummaries(boardCollaboration, scopedTasks)
  // FIX-05：六阶段开启时批量取宿主未解决停止摘要（一次 IPC 返回整批，不逐卡请求）
  const taskStopSummaryByTaskId = useTaskStopSummaries(boardStages, scopedTasks)
  const taskCandidateCheckByTaskId = useTaskCandidateChecks(boardStages, scopedTasks, assets)
  const taskBoardSummaryByTaskId = useTaskBoardSummaries(boardD5D, scopedTasks)

  // 六阶段投影（V1.5-01）：boardStages 开启时替代四列。阶段是只读投影，不写回 TaskStatus
  const stageModel = useMemo(
    () =>
      boardStages
        ? buildStageBoardModel(
            scopedTasks,
            assets,
            taskRunsByTaskId,
            taskStopSummaryByTaskId,
            taskCandidateCheckByTaskId
          )
        : null,
    [boardStages, scopedTasks, assets, taskRunsByTaskId, taskStopSummaryByTaskId, taskCandidateCheckByTaskId]
  )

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

  // 失败与已取消默认隐藏，开启后才展示，且不混入四列统计
  const visibleTasks = useMemo(
    () =>
      showFailedCancelled
        ? scopedTasks
        : scopedTasks.filter((t) => t.status !== 'failed' && t.status !== 'cancelled'),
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

  const renderCards = (list: Task[]) =>
    list.map((task) => {
      const projection = stageModel?.projections.get(task.id)
      return (
        <BoardCard
          key={task.id}
          task={task}
          accountName={
            task.accountTrackId
              ? accountNameById.get(task.accountTrackId) ?? null
              : null
          }
          skuCode={task.skuId ? skuCodeById.get(task.skuId) ?? null : null}
          stageNote={projection?.note ?? null}
          attention={projection?.attention ?? false}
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
        />
      )
    })

  // 隐藏了多少要说出来，否则一个计划被跳过后看板会显得“什么都没发生”
  const hiddenCount = showFailedCancelled
    ? 0
    : stageModel
      ? Math.max(0, stageModel.archived.length - allReconcileTasks.length)
      : scopedTasks.length - visibleTasks.length
  const summary = (stageModel ? stageColumns : columns)
    .map(({ col, tasks: colTasks }) => `${col.title} ${colTasks.length}`)
    .join(' · ')

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="px-5 py-2.5 border-b border-border bg-panel/80 shrink-0">
        <p className="text-xs text-fg-subtle truncate">
          {summary}
          {hiddenCount > 0 && (
            <span className="text-warning-fg">
              {' '}
              · 已隐藏 {hiddenCount} 项{stageModel ? '已归档' : '失败/已取消'}（勾选下方选项查看）
            </span>
          )}
        </p>
      </div>

      <div className="px-5 py-2.5 border-b border-border bg-surface flex items-center gap-3 flex-wrap shrink-0">
        <select
          aria-label="按账号筛选"
          value={filterAccountId}
          onChange={(e) => setFilterAccountId(e.target.value)}
          className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer"
        >
          <option value="all">全部账号</option>
          {accounts.map((acc) => (
            <option key={acc.id} value={acc.id}>
              {acc.name}
            </option>
          ))}
          <option value="unassigned">未关联账号</option>
        </select>

        <select
          aria-label="按负责人筛选"
          value={filterAssignee}
          onChange={(e) => setFilterAssignee(e.target.value)}
          className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer"
        >
          <option value="all">全部负责人</option>
          {assignees.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>

        <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover transition-colors">
          <input
            type="checkbox"
            checked={showFailedCancelled}
            onChange={(e) => setShowFailedCancelled(e.target.checked)}
            className="accent-primary cursor-pointer"
          />
          <span>显示失败与已取消</span>
        </label>

        <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover transition-colors">
          <input
            type="checkbox"
            checked={boardStages}
            onChange={(e) => {
              setBoardStages(e.target.checked)
              setFocusFilter(null)
            }}
            className="accent-primary cursor-pointer"
          />
          <span>六阶段看板</span>
        </label>

        <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover transition-colors">
          <input
            type="checkbox"
            checked={boardCollaboration}
            onChange={(e) => setBoardCollaboration(e.target.checked)}
            className="accent-primary cursor-pointer"
          />
          <span>协作卡片</span>
        </label>

        <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-hover transition-colors">
          <input
            type="checkbox"
            checked={boardD5D}
            onChange={(e) => setBoardD5D(e.target.checked)}
            className="accent-primary cursor-pointer"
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

      <div className="flex-1 min-h-0 overflow-auto p-5">
        {tasks.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <div className="max-w-md w-full rounded-2xl border border-dashed border-border bg-panel p-6 text-center space-y-3">
              <FolderKanban className="w-8 h-8 text-fg-muted mx-auto" />
              <p className="text-xs text-fg-subtle leading-relaxed">
                {EMPTY_PROJECT_TEXT}
              </p>
              {delegationOverview && delegationOverview.totalGroups > 0 && (
                <p className="text-[11px] text-fg-muted leading-relaxed">
                  当前项目有 {delegationOverview.totalGroups} 条群聊委派记录（问询不计入任务完成数）。
                </p>
              )}
              <div className="flex items-center justify-center gap-2 flex-wrap">
                {delegationOverview && delegationOverview.totalGroups > 0 && (
                  <button
                    type="button"
                    data-testid="board-empty-open-delegations"
                    onClick={() => useUiShellStore.getState().openProjectBoard('delegations')}
                    className="px-3.5 py-2 rounded-lg bg-surface hover:bg-hover border border-border text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <MessageSquare className="w-3.5 h-3.5 text-info-fg" />
                    查看群聊委派（{delegationOverview.totalGroups}）
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setCenterView('chat')}
                  className="px-3.5 py-2 rounded-lg bg-primary hover:opacity-90 text-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-opacity"
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  去对话
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5 min-h-full">
            {stageModel && visibleReconcileTasks.length > 0 && (
              <section
                data-testid="stage-reconcile-section"
                className="rounded-2xl border border-danger-fg/40 bg-danger-surface/20 p-3 space-y-2.5"
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-danger-fg">
                    停止风险待对账（{visibleReconcileTasks.length}）
                  </span>
                  <span className="text-[11px] text-fg-muted">
                    已取消但停止结果未核实：禁止重派与转交，点击卡片进行人工核实；同一任务只计一次关注
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-4 gap-3">
                  {renderCards(visibleReconcileTasks)}
                </div>
              </section>
            )}

            <div className={stageModel ? 'overflow-x-auto pb-1' : undefined}>
              <div
                className={
                  stageModel
                    ? 'grid grid-flow-col auto-cols-[minmax(248px,1fr)] gap-4'
                    : 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4'
                }
              >
                {(stageModel ? stageColumns : columns).map(({ col, tasks: colTasks }) => (
                  <BoardColumnShell
                    key={col.id}
                    title={col.title}
                    dotClass={col.dotClass}
                    headerAccent={col.headerAccent}
                    emptyText={col.emptyText}
                    hint={col.hint}
                    tasks={colTasks}
                  >
                    {renderCards(colTasks)}
                  </BoardColumnShell>
                ))}
              </div>
            </div>

            {showFailedCancelled && stageModel && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <BoardColumnShell
                  title={`${TASK_STATUS_META.cancelled.label}（已归档）`}
                  dotClass={TASK_STATUS_META.cancelled.dotClass}
                  headerAccent="border-border"
                  emptyText="当前筛选条件下无已归档任务"
                  tasks={visibleArchived}
                >
                  {renderCards(visibleArchived)}
                </BoardColumnShell>
              </div>
            )}

            {showFailedCancelled && !stageModel && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <BoardColumnShell
                  title={TASK_STATUS_META.failed.label}
                  dotClass={TASK_STATUS_META.failed.dotClass}
                  headerAccent="border-danger-fg/40"
                  emptyText="当前筛选条件下无失败任务"
                  tasks={failedTasks}
                >
                  {renderCards(failedTasks)}
                </BoardColumnShell>
                <BoardColumnShell
                  title={TASK_STATUS_META.cancelled.label}
                  dotClass={TASK_STATUS_META.cancelled.dotClass}
                  headerAccent="border-border"
                  emptyText="当前筛选条件下无已取消任务"
                  tasks={cancelledTasks}
                >
                  {renderCards(cancelledTasks)}
                </BoardColumnShell>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
