import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCheck,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  RefreshCw,
  X
} from 'lucide-react'
import type { Project, WorkbenchSummary } from '@shared/contracts'
import {
  NEEDS_YOU_KIND_LABEL,
  buildNeedsYouItems,
  formatNeedsYouTime,
  groupNeedsYouItems,
  reviewActionFeedbackOf,
  shouldParseReviewActionFeedback,
  type NeedsYouAction,
  type NeedsYouItem
} from '@renderer/lib/needs-you-items'
import { InlineFeedbackBox } from '@renderer/components/task-card/FeedbackBanner'
import type { InlineFeedback } from '@renderer/components/task-card/meta'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  useGlobalPortfolioStore,
  type ProjectPortfolioSummary
} from '@renderer/store/useGlobalPortfolioStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

/**
 * Derives a WorkbenchSummary from cached portfolio project data using the same
 * predicates as `getWorkbenchSummary` in utility analytics.
 */
export function toPortfolioWorkbenchSummary(
  summary: ProjectPortfolioSummary
): WorkbenchSummary {
  const pendingApprovals = summary.approvals
    .filter((a) => a.status === 'pending')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

  const blockedTasks = summary.tasks
    .filter(
      (t) =>
        t.status === 'needs_you' ||
        (Boolean(t.blockedReason?.trim()) &&
          t.status !== 'done' &&
          t.status !== 'cancelled' &&
          t.status !== 'failed')
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const failedTasks = summary.tasks
    .filter((t) => t.status === 'failed')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const reviewTasks = summary.tasks
    .filter((t) => t.status === 'review')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  return {
    projectId: summary.project.id,
    pendingApprovals,
    blockedTasks,
    failedTasks,
    reviewTasks,
    totalActionCount:
      pendingApprovals.length +
      blockedTasks.length +
      failedTasks.length +
      reviewTasks.length
  }
}

/**
 * Counts the exact number of NeedsYou items represented by a WorkbenchSummary.
 */
export function countWorkbenchNeedsYou(
  workbench: Pick<
    WorkbenchSummary,
    'pendingApprovals' | 'blockedTasks' | 'failedTasks' | 'reviewTasks'
  > | null | undefined
): number {
  if (!workbench) return 0
  return (
    workbench.pendingApprovals.length +
    workbench.blockedTasks.length +
    workbench.failedTasks.length +
    workbench.reviewTasks.length
  )
}

interface CrossProjectEntry {
  project: Project
  item: NeedsYouItem
}

const KIND_BADGE_CLASS: Record<NeedsYouItem['kind'], string> = {
  approval: 'bg-warning-surface text-warning-fg border-border',
  blocked: 'bg-warning-surface text-warning-fg border-border',
  failed: 'bg-danger-surface text-danger-fg border-border',
  review: 'bg-info-surface text-info-fg border-border'
}

const ACTION_BTN_CLASS: Record<NeedsYouAction['variant'], string> = {
  primary: 'bg-primary text-primary-fg hover:opacity-90 border-transparent',
  danger: 'bg-danger-surface text-danger-fg hover:opacity-90 border-border',
  default: 'bg-surface text-foreground hover:bg-surface-hover border-border'
}

interface DrawerRowProps {
  entry: CrossProjectEntry
  busyKey: string | null
  draft: string
  onDraftChange: (entryKey: string, value: string) => void
  onRunAction: (entry: CrossProjectEntry, action: NeedsYouAction) => void
  onOpenTask: (entry: CrossProjectEntry) => void
}

function DrawerRow({
  entry,
  busyKey,
  draft,
  onDraftChange,
  onRunAction,
  onOpenTask
}: DrawerRowProps) {
  const { project, item } = entry
  const entryKey = `${project.id}:${item.id}`
  const isBusy = Boolean(busyKey && busyKey.startsWith(`${entryKey}:`))
  const isUrgent = item.urgency === 'urgent'

  return (
    <div
      role={item.taskId ? 'button' : undefined}
      tabIndex={item.taskId ? 0 : undefined}
      onClick={() => {
        if (item.taskId) onOpenTask(entry)
      }}
      onKeyDown={(e) => {
        if (
          item.taskId &&
          e.target === e.currentTarget &&
          (e.key === 'Enter' || e.key === ' ')
        ) {
          e.preventDefault()
          onOpenTask(entry)
        }
      }}
      className={`rounded-xl border p-3 space-y-2 transition-colors ${
        item.taskId ? 'cursor-pointer' : ''
      } ${
        isUrgent
          ? 'bg-danger-surface/50 border-border hover:border-border-hover'
          : 'bg-card border-border hover:border-border-hover'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap mb-1">
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-selected text-foreground border border-border truncate max-w-[140px]">
              {project.name}
            </span>
            <span
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md border ${KIND_BADGE_CLASS[item.kind]}`}
            >
              {NEEDS_YOU_KIND_LABEL[item.kind]}
            </span>
            {item.waitingOn && (
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded-md border border-border ${
                  item.waitingOn === 'external'
                    ? 'bg-info-surface text-info-fg'
                    : 'bg-warning-surface text-warning-fg'
                }`}
              >
                {item.waitingOn === 'external' ? '等待外部' : '等待人工'}
              </span>
            )}
            {item.badges.map((badge, idx) => (
              <span
                key={`${entryKey}-badge-${idx}`}
                className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border"
              >
                {badge}
              </span>
            ))}
            {item.accountLabel && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
                {item.accountLabel}
              </span>
            )}
            {item.skuLabel && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
                {item.skuLabel}
              </span>
            )}
          </div>
          <div className="text-xs font-semibold text-foreground leading-snug">
            {item.title}
          </div>
        </div>
        <span className="text-[10px] text-fg-muted font-mono shrink-0 flex items-center gap-1">
          <Clock className="w-3 h-3" aria-hidden="true" />
          {formatNeedsYouTime(item.createdAt)}
        </span>
      </div>

      <p className="text-[11px] text-fg-subtle leading-relaxed">{item.summary}</p>

      <div
        className="flex items-center justify-end gap-1.5 flex-wrap pt-0.5"
        onClick={(e) => e.stopPropagation()}
      >
        {(item.kind === 'approval' || item.kind === 'review') && (
          <input
            type="text"
            value={draft}
            onChange={(e) => onDraftChange(entryKey, e.target.value)}
            placeholder={
              item.kind === 'approval'
                ? item.badges.includes('管家决策')
                  ? '补充说明（选填，会随你的选择一起记录）...'
                  : '可选审批备注（驳回建议填写理由）...'
                : '退回理由（退回时必填）...'
            }
            className="flex-1 min-w-[170px] bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
          />
        )}
        {item.actions.map((action) => {
          const needsReason =
            item.kind === 'review' && action.variant === 'danger' && !draft.trim()
          const actionKey = `${entryKey}:${action.label}`
          return (
            <button
              key={actionKey}
              type="button"
              disabled={isBusy || needsReason}
              title={needsReason ? '退回前请填写退回理由' : undefined}
              onClick={() => onRunAction(entry, action)}
              className={`px-2.5 py-1 rounded-lg border text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${ACTION_BTN_CLASS[action.variant]}`}
            >
              {isBusy && busyKey === actionKey && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              )}
              {action.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Cross-project triage drawer anchored under the top bar bell icon.
 * Aggregates approvals, blocked tasks, failures, and pending reviews across all projects.
 */
export function NeedsYouDrawer() {
  const needsYouOpen = useUiShellStore((s) => s.needsYouOpen)
  const setNeedsYouOpen = useUiShellStore((s) => s.setNeedsYouOpen)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const setAssetLibraryProjectFilter = useUiShellStore(
    (s) => s.setAssetLibraryProjectFilter
  )

  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const workbench = useAdeStore((s) => s.workbench)
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const executorCapabilities = useAdeStore((s) => s.executorCapabilities)
  const runningTaskIds = useAdeStore((s) => s.runningTaskIds)
  const selectProject = useAdeStore((s) => s.selectProject)
  const selectTask = useAdeStore((s) => s.selectTask)
  const resolveApproval = useAdeStore((s) => s.resolveApproval)
  const runTaskExecutor = useAdeStore((s) => s.runTaskExecutor)
  const reviewTask = useAdeStore((s) => s.reviewTask)
  const refreshWorkbench = useAdeStore((s) => s.refreshWorkbench)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)
  const portfolioLoading = useGlobalPortfolioStore((s) => s.loading)

  const [scopeFilter, setScopeFilter] = useState<'all' | 'current'>('all')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [notice, setNotice] = useState<InlineFeedback | null>(null)
  const [readMap, setReadMap] = useState<Record<string, string>>({})
  const [mutedProjectIds, setMutedProjectIds] = useState<string[]>([])
  const [showMuted, setShowMuted] = useState(false)

  useEffect(() => {
    if (!needsYouOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNeedsYouOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [needsYouOpen, setNeedsYouOpen])

  useEffect(() => {
    if (!needsYouOpen) return
    void useGlobalPortfolioStore.getState().refreshAll(projects)
    void refreshWorkbench()
    void window.ade.needsYou
      ?.getState()
      .then((prefs) => {
        if (!prefs) return
        setReadMap(prefs.readMap ?? {})
        setMutedProjectIds(prefs.mutedProjectIds ?? [])
      })
      .catch(() => undefined)
  }, [needsYouOpen, projects, refreshWorkbench])

  const allEntries = useMemo<CrossProjectEntry[]>(() => {
    const entries: CrossProjectEntry[] = []

    for (const project of projects) {
      const isSelected = project.id === selectedProjectId
      const cached = byProjectId[project.id]
      const projectWorkbench = isSelected
        ? workbench
        : cached
          ? toPortfolioWorkbenchSummary(cached)
          : null

      if (!projectWorkbench) continue

      const projectAccounts = isSelected ? accounts : (cached?.accounts ?? [])
      const projectSkus = isSelected ? skus : (cached?.skus ?? [])

      const items = buildNeedsYouItems({
        workbench: projectWorkbench,
        accounts: projectAccounts,
        skus: projectSkus,
        executorCapabilities,
        runningTaskIds,
        actions: {
          resolveApproval: async (id, decision, note, action) => {
            await resolveApproval(id, decision, note, action)
            await useGlobalPortfolioStore.getState().refreshAll()
          },
          runTaskExecutor: async (taskId, options) => {
            const res = await runTaskExecutor(taskId, options)
            await useGlobalPortfolioStore.getState().refreshAll()
            return res
          },
          reviewTask: async (input) => {
            const res = await reviewTask(input)
            await useGlobalPortfolioStore.getState().refreshAll()
            return res
          },
          selectTask: (taskId) => {
            if (!taskId) return
            void (async () => {
              if (useAdeStore.getState().selectedProjectId !== project.id) {
                await selectProject(project.id)
              }
              useAdeStore.getState().selectTask(taskId)
              setNeedsYouOpen(false)
            })()
          },
          setPrimaryView: () => {
            void (async () => {
              if (useAdeStore.getState().selectedProjectId !== project.id) {
                await selectProject(project.id)
              }
              setAssetLibraryProjectFilter(project.id)
              setMainView('asset-library')
              setNeedsYouOpen(false)
            })()
          }
        }
      })

      for (const item of items) {
        entries.push({ project, item })
      }
    }

    return entries
  }, [
    projects,
    selectedProjectId,
    workbench,
    accounts,
    skus,
    byProjectId,
    executorCapabilities,
    runningTaskIds,
    resolveApproval,
    runTaskExecutor,
    reviewTask,
    selectProject,
    setNeedsYouOpen,
    setAssetLibraryProjectFilter,
    setMainView
  ])

  const currentCount = useMemo(
    () =>
      selectedProjectId
        ? allEntries.filter((e) => e.project.id === selectedProjectId).length
        : 0,
    [allEntries, selectedProjectId]
  )

  const mutedSet = useMemo(() => new Set(mutedProjectIds), [mutedProjectIds])

  const filteredEntries = useMemo(() => {
    const scoped =
      scopeFilter === 'current' && selectedProjectId
        ? allEntries.filter((e) => e.project.id === selectedProjectId)
        : allEntries
    if (showMuted) return scoped
    return scoped.filter((e) => !mutedSet.has(e.project.id))
  }, [allEntries, scopeFilter, selectedProjectId, showMuted, mutedSet])

  const unreadCount = useMemo(
    () => filteredEntries.filter((e) => !readMap[`${e.project.id}:${e.item.id}`]).length,
    [filteredEntries, readMap]
  )

  const handleMarkAllRead = () => {
    const keys = filteredEntries.map((e) => `${e.project.id}:${e.item.id}`)
    void window.ade.needsYou
      ?.markRead(keys)
      .then((prefs) => {
        if (prefs) setReadMap(prefs.readMap)
      })
      .catch(() => undefined)
  }

  const handleToggleProjectMute = (projectId: string) => {
    const nextMuted = !mutedSet.has(projectId)
    void window.ade.needsYou
      ?.setProjectMute(projectId, nextMuted)
      .then((prefs) => {
        if (prefs) setMutedProjectIds(prefs.mutedProjectIds)
      })
      .catch(() => undefined)
  }

  const { urgentEntries, normalEntries } = useMemo(() => {
    const entryByCompositeId = new Map<string, CrossProjectEntry>()
    const syntheticItems: NeedsYouItem[] = filteredEntries.map((entry) => {
      const compositeId = `${entry.project.id}::${entry.item.id}`
      entryByCompositeId.set(compositeId, entry)
      return { ...entry.item, id: compositeId }
    })
    const grouped = groupNeedsYouItems(syntheticItems)
    return {
      urgentEntries: grouped.urgent
        .map((item) => entryByCompositeId.get(item.id))
        .filter((e): e is CrossProjectEntry => Boolean(e)),
      normalEntries: grouped.normal
        .map((item) => entryByCompositeId.get(item.id))
        .filter((e): e is CrossProjectEntry => Boolean(e))
    }
  }, [filteredEntries])

  if (!needsYouOpen) return null

  const runAction = (entry: CrossProjectEntry, action: NeedsYouAction) => {
    const entryKey = `${entry.project.id}:${entry.item.id}`
    const actionKey = `${entryKey}:${action.label}`
    const payload =
      entry.item.kind === 'approval' || entry.item.kind === 'review'
        ? drafts[entryKey]
        : undefined
    setBusyKey(actionKey)
    void window.ade.needsYou
      ?.markRead([entryKey])
      .then((prefs) => {
        if (prefs) setReadMap(prefs.readMap)
      })
      .catch(() => undefined)
    void Promise.resolve()
      .then(() => action.act(payload))
      .then((result) => {
        if (entry.item.kind === 'review' && shouldParseReviewActionFeedback(result)) {
          const feedback = reviewActionFeedbackOf(result, useAdeStore.getState().error)
          setNotice({ tone: feedback.tone, text: feedback.text })
          if (!feedback.applied) return
        } else if (useAdeStore.getState().error) {
          setNotice({ tone: 'error', text: useAdeStore.getState().error! })
          return
        }
        setDrafts((prev) => {
          const next = { ...prev }
          delete next[entryKey]
          return next
        })
      })
      .catch((err) => {
        setNotice({
          tone: 'error',
          text: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => {
        setBusyKey((current) => (current === actionKey ? null : current))
      })
  }

  const handleOpenTask = (entry: CrossProjectEntry) => {
    const taskId = entry.item.taskId
    if (!taskId) return
    void (async () => {
      if (useAdeStore.getState().selectedProjectId !== entry.project.id) {
        await selectProject(entry.project.id)
      }
      selectTask(taskId)
      setNeedsYouOpen(false)
    })()
  }

  const handleRefresh = () => {
    void useGlobalPortfolioStore.getState().refreshAll(projects)
    void refreshWorkbench()
  }

  return (
    <>
      <div
        aria-hidden="true"
        onClick={() => setNeedsYouOpen(false)}
        className="fixed inset-0 z-40 bg-black/25"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="跨项目待你处理中心"
        className="fixed top-[42px] right-2.5 bottom-[30px] w-[460px] max-w-[92vw] z-50 rounded-2xl bg-popover border border-border shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-warning-surface text-warning-fg flex items-center justify-center shrink-0">
              <Bell className="w-3.5 h-3.5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground truncate">
                待你处理
              </h2>
              <p className="text-[11px] text-fg-muted truncate">
                跨项目审批、阻塞、失败与待验收汇总
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleMarkAllRead}
              title="全部标为已读"
              aria-label="全部标为已读"
              data-testid="needs-you-mark-all-read"
              className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
            >
              <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            {selectedProjectId && (
              <button
                type="button"
                onClick={() => handleToggleProjectMute(selectedProjectId)}
                title={mutedSet.has(selectedProjectId) ? '取消当前项目静音' : '静音当前项目待办'}
                aria-label={mutedSet.has(selectedProjectId) ? '取消当前项目静音' : '静音当前项目待办'}
                data-testid="needs-you-toggle-project-mute"
                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                  mutedSet.has(selectedProjectId)
                    ? 'text-warning-fg bg-warning-surface'
                    : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                }`}
              >
                <BellOff className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={handleRefresh}
              disabled={portfolioLoading}
              title="刷新全部项目待办"
              aria-label="刷新全部项目待办"
              className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${portfolioLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              onClick={() => setNeedsYouOpen(false)}
              title="关闭抽屉"
              aria-label="关闭待你处理抽屉"
              className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scope filter pills */}
        <div className="px-4 py-2 border-b border-border bg-surface flex items-center justify-between gap-2 shrink-0">
          <div className="inline-flex items-center gap-1 rounded-lg bg-background p-0.5 border border-border">
            <button
              type="button"
              onClick={() => setScopeFilter('all')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                scopeFilter === 'all'
                  ? 'bg-selected text-foreground'
                  : 'text-fg-subtle hover:text-foreground'
              }`}
            >
              全部项目 ({allEntries.length})
            </button>
            <button
              type="button"
              disabled={!selectedProjectId}
              onClick={() => setScopeFilter('current')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                scopeFilter === 'current'
                  ? 'bg-selected text-foreground'
                  : 'text-fg-subtle hover:text-foreground'
              }`}
            >
              当前项目 ({currentCount})
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            {unreadCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-info-surface text-info-fg border border-border">
                未读 {unreadCount}
              </span>
            )}
            {mutedProjectIds.length > 0 && (
              <button
                type="button"
                onClick={() => setShowMuted((v) => !v)}
                className="px-2 py-0.5 rounded-full text-[11px] text-fg-muted hover:text-foreground border border-border bg-background cursor-pointer"
              >
                {showMuted ? '隐藏已静音' : `已静音 ${mutedProjectIds.length}`}
              </button>
            )}
            {urgentEntries.length > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-danger-surface text-danger-fg border border-border">
                紧急 {urgentEntries.length}
              </span>
            )}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5">
          {notice && <InlineFeedbackBox feedback={notice} />}
          {filteredEntries.length === 0 ? (
            <div className="rounded-xl border border-border bg-success-surface/50 p-5 flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-success-fg shrink-0" aria-hidden="true" />
              <div>
                <div className="text-xs font-semibold text-foreground">
                  暂无需要你处理的事项
                </div>
                <p className="text-[11px] text-fg-subtle mt-0.5">
                  各项目的审批、补素材阻塞、执行失败与待验收会自动汇总到这里。
                </p>
              </div>
            </div>
          ) : (
            <>
              {urgentEntries.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-danger-fg shrink-0" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-danger-fg">
                      紧急（{urgentEntries.length}）
                    </h3>
                    <span className="text-[10px] text-fg-muted">需要立即介入</span>
                  </div>
                  <div className="space-y-2">
                    {urgentEntries.map((entry) => {
                      const entryKey = `${entry.project.id}:${entry.item.id}`
                      return (
                        <DrawerRow
                          key={entryKey}
                          entry={entry}
                          busyKey={busyKey}
                          draft={drafts[entryKey] ?? ''}
                          onDraftChange={(k, v) =>
                            setDrafts((prev) => ({ ...prev, [k]: v }))
                          }
                          onRunAction={runAction}
                          onOpenTask={handleOpenTask}
                        />
                      )
                    })}
                  </div>
                </section>
              )}

              {normalEntries.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5">
                    <Inbox className="w-3.5 h-3.5 text-fg-subtle shrink-0" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-foreground">
                      一般（{normalEntries.length}）
                    </h3>
                    <span className="text-[10px] text-fg-muted">日常推进事项</span>
                  </div>
                  <div className="space-y-2">
                    {normalEntries.map((entry) => {
                      const entryKey = `${entry.project.id}:${entry.item.id}`
                      return (
                        <DrawerRow
                          key={entryKey}
                          entry={entry}
                          busyKey={busyKey}
                          draft={drafts[entryKey] ?? ''}
                          onDraftChange={(k, v) =>
                            setDrafts((prev) => ({ ...prev, [k]: v }))
                          }
                          onRunAction={runAction}
                          onOpenTask={handleOpenTask}
                        />
                      )
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </aside>
    </>
  )
}
