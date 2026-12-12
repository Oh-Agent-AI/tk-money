import { useMemo, useState } from 'react'
import { FolderKanban, MessageSquare } from 'lucide-react'
import type { Task } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { TASK_STATUS_META } from '@renderer/components/task-card/meta'
import {
  BOARD_COLUMNS,
  collectAssignees,
  matchesBoardFilters,
  sortBoardTasks
} from './board-columns'
import { BoardCard } from './BoardCard'
import { BoardColumnShell } from './BoardColumnShell'

const EMPTY_PROJECT_TEXT = '还没有任务。在对话里告诉 Bot 这周的目标，它会拆出任务。'

export function BoardView() {
  const tasks = useAdeStore((s) => s.tasks)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const setCenterView = useAdeStore((s) => s.setCenterView)

  const [filterAccountId, setFilterAccountId] = useState('all')
  const [filterAssignee, setFilterAssignee] = useState('all')
  const [showFailedCancelled, setShowFailedCancelled] = useState(false)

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
    list.map((task) => (
      <BoardCard
        key={task.id}
        task={task}
        accountName={
          task.accountTrackId
            ? accountNameById.get(task.accountTrackId) ?? null
            : null
        }
        skuCode={task.skuId ? skuCodeById.get(task.skuId) ?? null : null}
      />
    ))

  // 隐藏了多少要说出来，否则一个计划被跳过后看板会显得“什么都没发生”
  const hiddenCount = showFailedCancelled ? 0 : scopedTasks.length - visibleTasks.length
  const summary = columns
    .map(({ col, tasks: colTasks }) => `${col.title} ${colTasks.length}`)
    .join(' · ')

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-950 text-slate-200">
      <div className="px-5 py-2.5 border-b border-slate-800/80 bg-slate-950/95 shrink-0">
        <p className="text-xs text-slate-400 truncate">
          {summary}
          {hiddenCount > 0 && (
            <span className="text-amber-300/90">
              {' '}
              · 已隐藏 {hiddenCount} 项失败/已取消（勾选下方选项查看）
            </span>
          )}
        </p>
      </div>

      <div className="px-5 py-2.5 border-b border-slate-800/80 bg-slate-950/70 flex items-center gap-3 flex-wrap shrink-0">
        <select
          aria-label="按账号筛选"
          value={filterAccountId}
          onChange={(e) => setFilterAccountId(e.target.value)}
          className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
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
          className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
        >
          <option value="all">全部负责人</option>
          {assignees.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>

        <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none px-2 py-1 rounded-lg hover:bg-slate-900">
          <input
            type="checkbox"
            checked={showFailedCancelled}
            onChange={(e) => setShowFailedCancelled(e.target.checked)}
            className="accent-indigo-500 cursor-pointer"
          />
          <span>显示失败与已取消</span>
        </label>
      </div>

      <div className="flex-1 min-h-0 overflow-auto p-5">
        {tasks.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <div className="max-w-md w-full rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-center space-y-3">
              <FolderKanban className="w-8 h-8 text-indigo-400 mx-auto" />
              <p className="text-xs text-slate-400 leading-relaxed">
                {EMPTY_PROJECT_TEXT}
              </p>
              <button
                type="button"
                onClick={() => setCenterView('chat')}
                className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                去对话
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5 min-h-full">
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
              {columns.map(({ col, tasks: colTasks }) => (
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

            {showFailedCancelled && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <BoardColumnShell
                  title={TASK_STATUS_META.failed.label}
                  dotClass={TASK_STATUS_META.failed.dotClass}
                  headerAccent="border-rose-500/40"
                  emptyText="当前筛选条件下无失败任务"
                  tasks={failedTasks}
                >
                  {renderCards(failedTasks)}
                </BoardColumnShell>
                <BoardColumnShell
                  title={TASK_STATUS_META.cancelled.label}
                  dotClass={TASK_STATUS_META.cancelled.dotClass}
                  headerAccent="border-slate-700/80"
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
