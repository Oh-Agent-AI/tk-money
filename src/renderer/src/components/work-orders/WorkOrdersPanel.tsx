import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, ClipboardList, Loader2, RefreshCw } from 'lucide-react'
import type { WorkOrderDetailView, WorkOrderOverviewItem } from '@shared/work-order-view-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { WorkOrderDetail } from './WorkOrderDetail'
import { WorkOrderCreateForm } from './WorkOrderCreateForm'
import {
  WORK_ORDER_LOAD_ERROR_TITLE,
  WORK_ORDER_OUTCOME_LABEL,
  WORK_ORDER_STATE_LABEL,
  buildWorkOrderOverviewView,
  classifyWorkOrderLoadError,
  describeWorkOrderNextStep,
  formatWorkOrderRatio,
  formatWorkOrderTime,
  getWorkOrderAttention,
  type WorkOrderLoadErrorKind
} from './work-order-helpers'

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

function kindOf(message: string): WorkOrderLoadErrorKind {
  return classifyWorkOrderLoadError(message)
}

function LoadErrorPanel({
  message,
  testId,
  onRetry
}: {
  message: string
  testId: string
  onRetry: () => void
}): ReactNode {
  const kind = kindOf(message)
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

function SummaryChip({ label, value }: { label: string; value: number }): ReactNode {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] text-fg-muted">
      {label}
      <span className="font-mono text-foreground">{value}</span>
    </span>
  )
}

function OverviewRow({
  item,
  nowMs,
  selected,
  onSelect
}: {
  item: WorkOrderOverviewItem
  nowMs: number
  selected: boolean
  onSelect: () => void
}): ReactNode {
  const attention = getWorkOrderAttention(item, nowMs)
  return (
    <button
      type="button"
      data-testid={`work-order-list-item-${item.orderId}`}
      aria-pressed={selected}
      onClick={onSelect}
      className={`w-full cursor-pointer rounded-xl border p-3 text-left transition-colors ${
        selected
          ? 'border-primary/60 bg-selected'
          : 'border-border bg-card hover:border-border-hover hover:bg-hover'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 break-words text-xs font-semibold text-foreground">{item.title}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1">
        <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] text-fg-muted">
          {WORK_ORDER_STATE_LABEL[item.state]}
        </span>
        {item.outcome && (
          <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] text-fg-muted">
            评估：{WORK_ORDER_OUTCOME_LABEL[item.outcome]}
          </span>
        )}
        {attention.needsDecision && (
          <span className="rounded-md border border-amber-500/35 bg-warning-surface px-1.5 py-0.5 text-[10px] text-warning-fg">
            待决策
          </span>
        )}
        {attention.atRisk && (
          <span className="rounded-md border border-rose-500/35 bg-danger-surface px-1.5 py-0.5 text-[10px] text-danger-fg">
            风险
          </span>
        )}
        {attention.dueSoon && (
          <span className="rounded-md border border-amber-500/35 bg-warning-surface px-1.5 py-0.5 text-[10px] text-warning-fg">
            即将到期
          </span>
        )}
      </div>
      <p className="mt-1.5 text-[11px] text-fg-subtle">
        必需条件通过 {item.requiredPassedCount}/{item.criteriaRequired} · 证据覆盖{' '}
        {formatWorkOrderRatio(item.requiredEvidenceCoverage)}
      </p>
      {attention.riskReasons.length > 0 && (
        <p className="mt-1 break-words text-[11px] leading-relaxed text-danger-fg">
          风险：{attention.riskReasons.join('；')}
        </p>
      )}
      <p className="mt-1 break-words text-[11px] leading-relaxed text-fg-muted">
        下一步：{describeWorkOrderNextStep(item)}
      </p>
      <p className="mt-1.5 break-all text-[10px] text-fg-subtle">
        负责人 {item.ownerId} · 修订 r{item.revision} · 基线 v{item.baselineVersion} · 更新{' '}
        {formatWorkOrderTime(item.updatedAt)}
      </p>
    </button>
  )
}

/**
 * R4 M6-A/B 项目看板 → 工单：项目工单总览 + 单张工单详情 + CEO 写操作入口。
 * 每次切换项目清空选中项；同一次选中始终读取同一个 projectId/orderId 的详情。
 * 写操作成功只用宿主返回的同工单详情，失败不改动当前详情。
 */
export function WorkOrdersPanel() {
  const projectId = useAdeStore((s) => s.selectedProjectId)
  const projectName = useAdeStore(
    (s) => s.projects.find((project) => project.id === s.selectedProjectId)?.name ?? null
  )

  const [items, setItems] = useState<WorkOrderOverviewItem[]>([])
  const [listLoadedProject, setListLoadedProject] = useState<string | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [listReload, setListReload] = useState(0)

  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)
  const [awaitingCreatedOrderId, setAwaitingCreatedOrderId] = useState<string | null>(null)
  const [detail, setDetail] = useState<WorkOrderDetailView | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailReload, setDetailReload] = useState(0)

  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // 切换项目立即清空上一项目的列表 / 选中项 / 详情（渲染层另有 projectId 兜底校验）。
  useEffect(() => {
    setItems([])
    setListLoadedProject(null)
    setListError(null)
    setListLoading(false)
    setSelectedOrderId(null)
    setAwaitingCreatedOrderId(null)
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
      .list(projectId)
      .then((list) => {
        if (cancelled) return
        setItems(Array.isArray(list) ? list : [])
        setListLoadedProject(projectId)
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

  // 列表刷新后如果选中的工单已不在列表里，取消选中（避免展示过期的详情）。
  // 刚创建的工单在列表刷新完成前不在旧快照里，这时不能清选中。
  useEffect(() => {
    if (listLoading) return
    if (!listLoadedProject || listLoadedProject !== projectId) return
    if (awaitingCreatedOrderId && items.some((item) => item.orderId === awaitingCreatedOrderId)) {
      setAwaitingCreatedOrderId(null)
    }
    if (
      selectedOrderId &&
      selectedOrderId !== awaitingCreatedOrderId &&
      !items.some((item) => item.orderId === selectedOrderId)
    ) {
      setSelectedOrderId(null)
      setDetail(null)
      setDetailError(null)
    }
  }, [awaitingCreatedOrderId, items, listLoadedProject, listLoading, projectId, selectedOrderId])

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

  function handleActionApplied(nextDetail: WorkOrderDetailView): void {
    if (nextDetail.projectId !== projectId || nextDetail.orderId !== selectedOrderId) return
    // 先用宿主同一次事务回读的详情立即替换；随后再刷新同工单 / 列表，确认结果不以本地推测为准。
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

  const loadedForProject = listLoadedProject === projectId
  const visibleItems = loadedForProject ? items : []
  const view = buildWorkOrderOverviewView(visibleItems, nowMs)
  const visibleDetail =
    detail && detail.projectId === projectId && detail.orderId === selectedOrderId ? detail : null
  const detailMatchesSelection = Boolean(visibleDetail)

  return (
    <div
      data-testid="work-orders-panel"
      className="flex flex-1 min-h-0 flex-col bg-background text-foreground lg:flex-row"
    >
      <aside className="flex min-h-0 w-full shrink-0 flex-col border-b border-border bg-panel/30 lg:w-[340px] lg:border-b-0 lg:border-r">
        <header className="shrink-0 space-y-2 border-b border-border p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-foreground">工单</h1>
              <p className="truncate text-[11px] text-fg-subtle">
                项目：{projectName ?? projectId} · 总览
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
            <WorkOrderCreateForm
              projectId={projectId}
              onCreated={(result) => {
                setSelectedOrderId(result.order.id)
                setAwaitingCreatedOrderId(result.order.id)
                setDetail(result.detail)
                setDetailError(null)
                setListReload((value) => value + 1)
                setDetailReload((value) => value + 1)
              }}
            />
            <button
              type="button"
              data-testid="work-order-list-refresh"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-foreground hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              disabled={listLoading}
              onClick={() => setListReload((value) => value + 1)}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${listLoading ? 'animate-spin' : ''}`} />
              {listLoading ? '刷新中…' : '刷新'}
            </button>
            </div>
          </div>
          <p className="text-[10px] leading-relaxed text-fg-subtle">
            缺证据显示为未知 / 缺证据，不会当成 0 或已达成；任务完成率不代替结果。
          </p>
          <div className="flex flex-wrap gap-1.5" data-testid="work-order-summary-chips">
            <SummaryChip label="全部" value={view.summary.total} />
            <SummaryChip label="执行中" value={view.summary.executing} />
            <SummaryChip label="待决策" value={view.summary.needsDecision} />
            <SummaryChip label="风险" value={view.summary.atRisk} />
            <SummaryChip label="已结案" value={view.summary.closed} />
          </div>
        </header>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {listError && (
            <LoadErrorPanel
              message={listError}
              testId="work-order-list-error"
              onRetry={() => setListReload((value) => value + 1)}
            />
          )}

          {listLoading && !loadedForProject && view.rows.length === 0 && (
            <div className="flex items-center gap-2 p-3 text-xs text-fg-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              工单总览加载中…
            </div>
          )}

          {loadedForProject && view.empty && (
            <div
              data-testid="work-order-list-empty"
              className="space-y-2 rounded-xl border border-dashed border-border bg-card p-4 text-center"
            >
              <ClipboardList className="mx-auto h-6 w-6 text-fg-muted" />
              <p className="text-xs text-fg-muted">这个项目还没有工单。</p>
              <p className="text-[11px] leading-relaxed text-fg-subtle">
                可以在这里新建工单。创建后进入待确认，确认基线后才会开始执行。
              </p>
            </div>
          )}

          {view.rows.map((item) => (
            <OverviewRow
              key={item.orderId}
              item={item}
              nowMs={nowMs}
              selected={selectedOrderId === item.orderId}
              onSelect={() => setSelectedOrderId(item.orderId)}
            />
          ))}
        </div>
      </aside>

      <section className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {detailError && (
          <div className="p-4">
            <LoadErrorPanel
              message={detailError}
              testId="work-order-detail-error"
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
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 p-8 text-center">
            <ClipboardList className="h-7 w-7 text-fg-muted" />
            <p className="max-w-md text-xs leading-relaxed text-fg-muted">
              从左侧列表点开一张工单，查看原始承诺、版本、每项必需条件状态、证据来源、覆盖缺口与下一步。
            </p>
          </div>
        )}
      </section>
    </div>
  )
}
