/**
 * 阶段 1 经营工具的宿主实现：建单提案与记数。
 * 默认 Bot 路径与 Manager 开启路径共用这一份写入；模型不能确认自己的提案，也不能自报指标来源。
 */
import type { MetricSnapshot, RecordMetricInput } from '../../shared/contracts'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { confirmWorkOrderAction, createWorkOrderAction } from '../db/work-order-actions'
import { getWorkOrder } from '../db/work-orders'
import { getWorkOrderDetailView } from '../db/work-order-views'
import type { AdeStore } from '../db/store'
import { createOkrRuntime } from '../okr/service'
import { parseStructuredMetricRow } from '../okr/metric-csv'
import { appendBotMessage, buildAction } from './messages'
import { currentTurnAudience } from './turn-audience'

export interface ProposeWorkOrderInput {
  content: unknown
}

export interface ProposeWorkOrderResult {
  orderId: string
  proposalId: string
  state: string
  title: string
  quote: string
  criteria: Array<{
    id: string
    statement: string
    required: boolean
    target: WorkOrderCriterion['target']
  }>
  messageId: string
  pendingConfirmation: true
}

export interface RecordMetricsInput {
  csvText?: string
  fileName?: string
  timezone?: string
  observation?: unknown
  rows?: unknown
  source?: unknown
}

export interface RecordedMetricView {
  snapshotId: string
  accountTrackId: string
  observedDate: string
  source: MetricSnapshot['source']
  followers: number | null
  views: number | null
  completionRate: number | null
  clicks: number | null
  organicGmvUsd: number | null
  paidGmvUsd: number | null
  adSpendUsd: number | null
  platformVideoId: string | null
  skuId: string | null
}

export interface RecordMetricsResult {
  imported: number
  failed: Array<{ row: number; message: string }>
  snapshots: RecordedMetricView[]
  spendRecorded: boolean
  audience: MessageAudience
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(label + ' 必须是对象')
  }
  return value as Record<string, unknown>
}

function criterionSummary(criterion: WorkOrderCriterion): ProposeWorkOrderResult['criteria'][number] {
  return {
    id: criterion.id,
    statement: criterion.statement,
    required: criterion.required,
    target: criterion.target
  }
}

function formatTarget(criterion: WorkOrderCriterion): string {
  const target = criterion.target
  if (target.kind === 'number') {
    return `${target.operator} ${target.value}${target.unit ? ' ' + target.unit : ''}`
  }
  if (target.kind === 'boolean') return String(target.expected)
  if (target.kind === 'artifact') return target.deliverable
  return target.description
}

function workOrderCardText(result: ProposeWorkOrderResult): string {
  const lines = [
    `工单提案待确认：${result.title}`,
    `承诺原话：${result.quote}`,
    '必需条件：'
  ]
  for (const criterion of result.criteria.filter((item) => item.required)) {
    lines.push(`- ${criterion.statement}（目标 ${formatTarget({ ...criterion, method: '', scope: '', source: '', window: null, verifier: '' })}）`)
  }
  lines.push('请核对后点确认。确认前不会派发新任务。')
  return lines.join('\n')
}

export function confirmWorkOrderActionButton(orderId: string) {
  return buildAction({
    type: 'confirm_work_order',
    label: '确认工单基线',
    recommended: true,
    orderId
  })
}

function snapshotView(snapshot: MetricSnapshot, includeSpend: boolean): RecordedMetricView {
  return {
    snapshotId: snapshot.id,
    accountTrackId: snapshot.accountTrackId,
    observedDate: snapshot.observedDate,
    source: snapshot.source,
    followers: snapshot.followers,
    views: snapshot.views,
    completionRate: snapshot.completionRate,
    clicks: snapshot.clicks,
    organicGmvUsd: snapshot.organicGmvUsd,
    paidGmvUsd: includeSpend ? snapshot.paidGmvUsd : null,
    adSpendUsd: includeSpend ? snapshot.adSpendUsd : null,
    platformVideoId: snapshot.platformVideoId,
    skuId: snapshot.skuId
  }
}

function rereadSnapshots(store: AdeStore, snapshotIds: string[]): MetricSnapshot[] {
  const found: MetricSnapshot[] = []
  for (const id of snapshotIds) {
    const match = store.listMetricSnapshots({}).find((item) => item.id === id)
    if (match) found.push(match)
  }
  return found
}

function hasSpend(input: RecordMetricInput): boolean {
  return input.adSpendUsd != null || input.paidGmvUsd != null
}

export function proposeWorkOrder(store: AdeStore, projectId: string, raw: ProposeWorkOrderInput): ProposeWorkOrderResult {
  const rec = asRecord(raw, '建单参数')
  if (Object.prototype.hasOwnProperty.call(rec, 'confirm') || Object.prototype.hasOwnProperty.call(rec, 'confirmed')) {
    throw new Error('管家不能确认自己起草的工单')
  }
  const created = createWorkOrderAction(store, {
    projectId,
    content: rec.content ?? rec,
    // V1.5 宿主策略默认解锁（规格 §2.5）：管家起草并提交的工单，提交这一步如实记在管家
    // 名下；此前缺省落到 CEO（team.user.id）。确认仍只能由 CEO 做，不受这里的署名影响。
    actor: 'manager'
  })
  const reread = getWorkOrder(store, created.order.id)
  if (!reread || reread.projectId !== projectId) {
    throw new Error('工单写入后无法回读')
  }
  if (reread.state !== 'pending_confirmation') {
    throw new Error('工单必须停在待确认，当前状态：' + reread.state)
  }
  const detail = getWorkOrderDetailView(store, projectId, reread.id)
  const content = (detail.summary.pendingProposal?.content ?? created.detail.summary.pendingProposal?.content) as
    | WorkOrderProposalContent
    | undefined
  if (!content) throw new Error('待确认提案无法回读')
  const result: ProposeWorkOrderResult = {
    orderId: reread.id,
    proposalId: created.proposalId,
    state: reread.state,
    title: content.title,
    quote: content.originalRef.quote,
    criteria: content.criteria.map(criterionSummary),
    messageId: '',
    pendingConfirmation: true
  }
  const message = appendBotMessage(store, {
    projectId,
    kind: 'work_order',
    text: workOrderCardText(result),
    actions: [confirmWorkOrderActionButton(reread.id)],
    audience: 'team'
  })
  return { ...result, messageId: message.id }
}

export function recordMetrics(store: AdeStore, projectId: string, raw: RecordMetricsInput): RecordMetricsResult {
  const rec = asRecord(raw, '记数参数')
  if (Object.prototype.hasOwnProperty.call(rec, 'source')) {
    throw new Error('调用方不能自报 source，来源由宿主按入口写入')
  }
  const csvText = typeof rec.csvText === 'string' ? rec.csvText : ''
  const hasCsv = csvText.trim() !== ''
  const hasObservation = rec.observation !== undefined
  const hasRows = rec.rows !== undefined
  const modes = [hasCsv, hasObservation, hasRows].filter(Boolean).length
  if (modes !== 1) {
    throw new Error('csvText、observation、rows 必须三选一')
  }

  const okr = createOkrRuntime({ store })
  const snapshotIds: string[] = []
  const failed: Array<{ row: number; message: string }> = []
  let spendRecorded = false
  const timezone = typeof rec.timezone === 'string' ? rec.timezone : undefined

  if (hasCsv) {
    const imported = okr.importMetricsCsv({
      projectId,
      csvText,
      fileName: typeof rec.fileName === 'string' ? rec.fileName : undefined,
      timezone
    })
    snapshotIds.push(...imported.snapshotIds)
    failed.push(...imported.failed)
    for (const snapshot of rereadSnapshots(store, imported.snapshotIds)) {
      if (snapshot.adSpendUsd != null || snapshot.paidGmvUsd != null) spendRecorded = true
    }
  } else if (hasObservation) {
    const input = parseStructuredMetricRow(store, projectId, rec.observation, { timezone })
    spendRecorded = hasSpend(input)
    const snapshot = okr.recordMetric(input, 'manual')
    snapshotIds.push(snapshot.id)
  } else {
    if (!Array.isArray(rec.rows) || rec.rows.length === 0) {
      throw new Error('rows 必须是非空数组')
    }
    rec.rows.forEach((row, index) => {
      try {
        const input = parseStructuredMetricRow(store, projectId, row, {
          timezone,
          evidenceRef: `rows#${index + 1}`
        })
        if (hasSpend(input)) spendRecorded = true
        const snapshot = okr.recordMetric(input, 'csv')
        snapshotIds.push(snapshot.id)
      } catch (error) {
        failed.push({
          row: index + 1,
          message: error instanceof Error ? error.message : String(error)
        })
      }
    })
  }

  const stored = rereadSnapshots(store, snapshotIds)
  const turn = currentTurnAudience(projectId) ?? 'team'
  const includeSpend = turn !== 'team'
  const audience: MessageAudience = spendRecorded ? 'control' : turn === 'private' ? 'private' : 'team'
  if (stored.length > 0) {
    appendBotMessage(store, {
      projectId,
      kind: 'text',
      text: spendRecorded && turn === 'team'
        ? `已写入 ${stored.length} 条指标。花费明细只在管理受众可见。未给的字段保持未知。`
        : `已写入 ${stored.length} 条指标。未给的字段保持未知，不会记为 0。`,
      audience
    })
  }

  return {
    imported: stored.length,
    failed,
    snapshots: stored.map((snapshot) => snapshotView(snapshot, includeSpend)),
    spendRecorded,
    audience
  }
}

export function confirmProposedWorkOrder(
  store: AdeStore,
  projectId: string,
  orderId: string,
  requestId: string
): { orderId: string; state: string; alreadyConfirmed: boolean } {
  const order = getWorkOrder(store, orderId)
  if (!order || order.projectId !== projectId) {
    throw new Error('工单不存在或不属于该项目: ' + orderId)
  }
  if (order.state === 'active') {
    return { orderId: order.id, state: order.state, alreadyConfirmed: true }
  }
  const detail = getWorkOrderDetailView(store, projectId, orderId)
  const proposal = detail.summary.pendingProposal
  if (!proposal) throw new Error('当前工单没有待确认提案')
  const confirmed = confirmWorkOrderAction(store, {
    projectId,
    orderId,
    proposalId: proposal.id,
    expectedRevision: detail.summary.revision,
    requestId,
    actor: 'user'
  })
  return { orderId: confirmed.order.id, state: confirmed.order.state, alreadyConfirmed: false }
}
