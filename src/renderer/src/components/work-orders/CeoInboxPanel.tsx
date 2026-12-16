import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, ArrowLeft, Inbox, Loader2, RefreshCw } from 'lucide-react'
import {
  CEO_INBOX_KINDS,
  type CeoInboxItem,
  type CeoInboxKind,
  type CeoInboxView
} from '@shared/work-order-inbox-contracts'
import type { WorkOrderDetailView } from '@shared/work-order-view-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { WorkOrderDetail } from './WorkOrderDetail'
import {
  WORK_ORDER_LOAD_ERROR_TITLE,
  classifyWorkOrderLoadError,
  formatWorkOrderTime,
  type WorkOrderLoadErrorKind
} from './work-order-helpers'
import {
  CEO_INBOX_KIND_LABEL,
  countCeoInboxByKind,
  describeCeoInboxWaiting,
  filterCeoInboxByKind,
  formatCeoInboxDue,
  type CeoInboxKindFilter
} from './work-order-inbox-helpers'

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

function InboxErrorPanel({
  message,
  testId,
  onRetry
}: {
  message: string
  testId: string
  onRetry: () => void
}): ReactNode {
  const kind: WorkOrderLoadErrorKind = classifyWorkOrderLoadError(message)
  return (
    <div
      role="alert"
      data-testid={testId}
      className="space-y-2 rounded-xl border border-rose-500/35 bg-danger-surface p-3 text-xs text-danger-fg"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{WORK_ORDER_LOAD_ERROR_TITLE[kind]}</p>
          <p className="break-words leading-relaxed">{message}</p>
          {kind === 'permission' && (
            <p className="text-[11px] leading-relaxed">请向项目负责人申请查看权限，或切换到有权限的项目后重试。</p>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover cursor-pointer"
      >
        重试
      </button>
    </div>
  )
}

function InboxItemRow({
  item,
  nowMs,
  selected,
  marking,
  onSelect,
  onMarkRead
}: {
  item: CeoInboxItem
  nowMs: number
  selected: boolean
  marking: boolean
  onSelect: () => void
  onMarkRead: () => void
}): ReactNode {
  const waiting = describeCeoInboxWaiting(item, nowMs)
  return (
    <li
      data-testid={'ceo-inbox-item-' + item.id}
      className={`rounded-xl border transition-colors ${
        selected
          ? 'border-primary/60 bg-selected'
          : 'border-border bg-card hover:border-border-hover'
      }`}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="w-full cursor-pointer rounded-t-xl p-3 text-left"
      >
        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
            {CEO_INBOX_KIND_LABEL[item.kind]}
          </span>
          {item.overdue && (
            <span className="rounded-md border border-rose-500/35 bg-danger-surface px-1.5 py-0.5 text-[10px] text-danger-fg">
              已逾期
            </span>
          )}
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[10px] ${
              item.read
                ? 'border-border bg-surface text-fg-subtle'
                : 'border-amber-500/35 bg-warning-surface text-warning-fg'
            }`}
          >
            {item.read ? '已读' : '未读'}
          </span>
          <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] text-fg-subtle">
            未解决
          </span>
        </div>
        <p className="mt-1.5 break-words text-xs font-semibold text-foreground">{item.title}</p>
        <p className="mt-1 break-words text-[11px] leading-relaxed text-fg-muted">{item.reason}</p>
        <p className="mt-1 text-[11px] text-fg-subtle">负责人：{item.owner || '—'}</p>
        <p className="mt-0.5 text-[11px] text-fg-subtle">{formatCeoInboxDue(item, nowMs)}</p>
        <p className="mt-1 break-words text-[10px] text-fg-subtle">
          来源 {item.sources.length} 个 · 版本 {item.sourceVersion}
          {waiting ? ' · ' + waiting : ''}
        </p>
      </button>
      {!item.read && (
        <div className="border-t border-border px-3 py-1.5">
          <button
            type="button"
            data-testid={'ceo-inbox-mark-read-' + item.id}
            onClick={onMarkRead}
            disabled={marking}
            className="cursor-pointer rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {marking ? '标记中…' : '标为已读'}
          </button>
        </div>
      )}
    </li>
  )
}

/**
 * R4 M6-C 项目看板 → 收件箱：CEO 统一收件箱最小视图。
 * 只读聚合来自宿主 getCeoInbox；点击条目进入同一工单的已有详情 / M6-B CEO 操作。
 * 类型筛选保存在本组件状态里，查看详情时不清空；已读只在 app_settings 记时间，未解决状态不变。
 */
export function CeoInboxPanel(): ReactNode {
  const projectId = useAdeStore((s) => s.selectedProjectId)
  const projectName = useAdeStore(
    (s) => s.projects.find((project) => project.id === s.selectedProjectId)?.name ?? null
  )

  const [view, setView] = useState<CeoInboxView | null>(null)
  const [loadedProject, setLoadedProject] = useState<string | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [listReload, setListReload] = useState(0)
  const [kindFilter, setKindFilter] = useState<CeoInboxKindFilter>('all')
  const [readError, setReadError] = useState<string | null>(null)
  const [markingId, setMarkingId] = useState<string | null>(null)

  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)
  const [detail, setDetail] = useState<WorkOrderDetailView | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailReload, setDetailReload] = useState(0)

  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // 切换项目立即清空上一项目的收件箱、筛选、选中项与详情。
  useEffect(() => {
    setView(null)
    setLoadedProject(null)
    setListError(null)
    setListLoading(false)
    setKindFilter('all')
    setReadError(null)
    setMarkingId(null)
    setSelectedOrderId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
  }, [projectId])

  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    setListLoading(true)
    setListError(null)
    window.ade.workOrders
      .inbox(projectId)
      .then((next) => {
        if (cancelled) return
        setView(next)
        setLoadedProject(projectId)
      })
      .catch((err: unknown) => {
        if (!cancelled) setListError(errorText(err))
      })
      .finally(() => {
        if (!cancelled) setListLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId, listReload])

  useEffect(() => {
    if (!projectId || !selectedOrderId) {
      setDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError(null)
    window.ade.workOrders
      .detail(projectId, selectedOrderId)
      .then((result) => {
        if (!cancelled) setDetail(result)
      })
      .catch((err: unknown) => {
        if (!cancelled) setDetailError(errorText(err))
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId, selectedOrderId, detailReload])

  function handleMarkRead(itemId: string): void {
    if (!projectId) return
    const pid = projectId
    setMarkingId(itemId)
    setReadError(null)
    window.ade.workOrders
      .markInboxRead({ projectId: pid, itemIds: [itemId] })
      .then((next) => {
        if (next && next.projectId === pid) setView(next)
      })
      .catch((err: unknown) => setReadError(errorText(err)))
      .finally(() => setMarkingId(null))
  }

  function handleActionApplied(nextDetail: WorkOrderDetailView): void {
    if (nextDetail.projectId !== projectId || nextDetail.orderId !== selectedOrderId) return
    setDetail(nextDetail)
    setDetailError(null)
    setDetailReload((value) => value + 1)
    setListReload((value) => value + 1)
  }

  if (!projectId) {
    return (
      <div className="flex flex-1 min-h-0 items-center justify-center p-6 text-xs text-fg-muted">
        请先选择项目。
      </div>
    )
  }

  const loadedForProject =
    loadedProject === projectId && view !== null && view.projectId === projectId
  const allItems = loadedForProject && view ? view.items : []
  const visibleItems = loadedForProject ? filterCeoInboxByKind(allItems, kindFilter) : []
  const counts = countCeoInboxByKind(allItems)
  const visibleDetail =
    detail && detail.projectId === projectId && detail.orderId === selectedOrderId ? detail : null
  const detailMatchesSelection = Boolean(visibleDetail)

  return (
    <div
      data-testid="ceo-inbox-panel"
      className="flex flex-1 min-h-0 flex-col bg-background text-foreground lg:flex-row"
    >
      <aside className="flex min-h-0 w-full shrink-0 flex-col border-b border-border bg-panel/30 lg:w-[380px] lg:border-b-0 lg:border-r">
        <header className="shrink-0 space-y-2 border-b border-border p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-foreground">收件箱</h1>
              <p className="truncate text-[11px] text-fg-subtle">
                项目：{projectName ?? projectId} · 按最晚介入时间排序
              </p>
            </div>
            <button
              type="button"
              data-testid="ceo-inbox-refresh"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              disabled={listLoading}
              onClick={() => setListReload((value) => value + 1)}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${listLoading ? 'animate-spin' : ''}`} />
              {listLoading ? '刷新中…' : '刷新'}
            </button>
          </div>
          <p className="text-[10px] leading-relaxed text-fg-subtle">
            只列出仍未解决的决策、阻塞、澄清、验收与风险。已读只记时间，不会把未解决标为已解决；完成通知不进收件箱。
          </p>
          <div
            role="group"
            aria-label="按类型筛选收件箱"
            className="flex flex-wrap gap-1"
            data-testid="ceo-inbox-kind-filters"
          >
            <button
              type="button"
              data-testid="ceo-inbox-filter-all"
              aria-pressed={kindFilter === 'all'}
              onClick={() => setKindFilter('all')}
              className={`rounded-md border px-2 py-1 text-[11px] cursor-pointer ${
                kindFilter === 'all'
                  ? 'border-primary/60 bg-selected text-foreground'
                  : 'border-border bg-surface text-fg-muted hover:bg-hover'
              }`}
            >
              全部 <span className="font-mono">{allItems.length}</span>
            </button>
            {CEO_INBOX_KINDS.map((kind: CeoInboxKind) => (
              <button
                key={kind}
                type="button"
                data-testid={'ceo-inbox-filter-' + kind}
                aria-pressed={kindFilter === kind}
                onClick={() => setKindFilter(kind)}
                className={`rounded-md border px-2 py-1 text-[11px] cursor-pointer ${
                  kindFilter === kind
                    ? 'border-primary/60 bg-selected text-foreground'
                    : 'border-border bg-surface text-fg-muted hover:bg-hover'
                }`}
              >
                {CEO_INBOX_KIND_LABEL[kind]} <span className="font-mono">{counts[kind]}</span>
              </button>
            ))}
          </div>
          {loadedForProject && view && (
            <p className="text-[10px] text-fg-subtle" data-testid="ceo-inbox-counts">
              共 {view.counts.total} 项 · 未读 {view.counts.unread} · 已逾期 {view.counts.overdue} · 读取于{' '}
              {formatWorkOrderTime(view.generatedAt)}
            </p>
          )}
        </header>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {listError && (
            <InboxErrorPanel
              message={listError}
              testId="ceo-inbox-list-error"
              onRetry={() => setListReload((value) => value + 1)}
            />
          )}

          {readError && (
            <div
              role="alert"
              data-testid="ceo-inbox-read-error"
              className="space-y-1 rounded-xl border border-rose-500/35 bg-danger-surface p-3 text-xs text-danger-fg"
            >
              <p className="font-medium">标记已读失败</p>
              <p className="break-words leading-relaxed">{readError}</p>
              <button
                type="button"
                onClick={() => setListReload((value) => value + 1)}
                className="rounded-lg border border-border bg-surface px-3 py-1 text-xs text-foreground hover:bg-hover cursor-pointer"
              >
                刷新收件箱
              </button>
            </div>
          )}

          {listLoading && !loadedForProject && allItems.length === 0 && (
            <div className="flex items-center gap-2 p-3 text-xs text-fg-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              收件箱加载中…
            </div>
          )}

          {loadedForProject && allItems.length === 0 && (
            <div
              data-testid="ceo-inbox-empty"
              className="space-y-2 rounded-xl border border-dashed border-border bg-card p-4 text-center"
            >
              <Inbox className="mx-auto h-6 w-6 text-fg-muted" />
              <p className="text-xs text-fg-muted">收件箱为空。</p>
              <p className="text-[11px] leading-relaxed text-fg-subtle">
                没有仍待决策、阻塞、澄清、验收或风险的人工事项。完成通知与已解决事项不会出现在这里。
              </p>
            </div>
          )}

          {loadedForProject && allItems.length > 0 && visibleItems.length === 0 && (
            <div
              data-testid="ceo-inbox-filter-empty"
              className="space-y-2 rounded-xl border border-dashed border-border bg-card p-4 text-center text-xs text-fg-muted"
            >
              <p>「{kindFilter === 'all' ? '全部' : CEO_INBOX_KIND_LABEL[kindFilter]}」下没有待办。</p>
              <button
                type="button"
                onClick={() => setKindFilter('all')}
                className="cursor-pointer rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover"
              >
                查看全部
              </button>
            </div>
          )}

          <ul className="space-y-2" aria-label="收件箱条目">
            {visibleItems.map((item) => (
              <InboxItemRow
                key={item.id}
                item={item}
                nowMs={nowMs}
                selected={selectedOrderId === item.orderId}
                marking={markingId === item.id}
                onSelect={() => setSelectedOrderId(item.orderId)}
                onMarkRead={() => handleMarkRead(item.id)}
              />
            ))}
          </ul>
        </div>
      </aside>

      <section className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {selectedOrderId ? (
          <>
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
              <button
                type="button"
                data-testid="ceo-inbox-back"
                onClick={() => setSelectedOrderId(null)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-foreground hover:bg-hover"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                返回收件箱（保留筛选）
              </button>
              <span className="text-[10px] text-fg-subtle">已进入工单详情，可直接使用下方 CEO 操作</span>
            </div>

            {detailError && (
              <div className="p-4">
                <InboxErrorPanel
                  message={detailError}
                  testId="ceo-inbox-detail-error"
                  onRetry={() => setDetailReload((value) => value + 1)}
                />
                {detailMatchesSelection && (
                  <p className="mt-1 text-[10px] text-fg-subtle">
                    当前仍显示上一次成功读取的快照（读取于 {formatWorkOrderTime(visibleDetail?.readAt)}）；刷新失败不会抹掉它。
                  </p>
                )}
              </div>
            )}

            {visibleDetail ? (
              <WorkOrderDetail
                detail={visibleDetail}
                nowMs={nowMs}
                refreshing={detailLoading}
                onRefresh={() => setDetailReload((value) => value + 1)}
                onActionApplied={handleActionApplied}
              />
            ) : selectedOrderId && detailLoading ? (
              <div className="flex items-center justify-center gap-2 p-8 text-xs text-fg-muted">
                <Loader2 className="h-4 w-4 animate-spin" />
                工单详情加载中…
              </div>
            ) : selectedOrderId && detailError ? null : (
              <div className="flex h-full min-h-[200px] items-center justify-center p-8 text-center text-xs text-fg-muted">
                选择一条收件箱待办以读取对应工单。
              </div>
            )}
          </>
        ) : (
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 p-8 text-center">
            <Inbox className="h-7 w-7 text-fg-muted" />
            <p className="max-w-md text-xs leading-relaxed text-fg-muted">
              点击左侧条目进入对应工单详情，查看原始承诺、证据与覆盖，并使用已有 CEO 操作确认、解阻或签收。返回时保留当前类型筛选。
            </p>
          </div>
        )}
      </section>
    </div>
  )
}
