import { invalidateMatchingWorkflowDecisionApprovals } from '../bot/workflow-decision-approval'
import { existsSync, statSync } from 'node:fs'
import type { Asset, ReviewTaskInput, Task, TaskStatus, TransitionTaskInput } from '../../shared/contracts'
import { REVIEW_CANDIDATE_CHANGED_PREFIX } from '../../shared/contracts'
import {
  MAX_OPTIONAL_ATTACHMENT_FILES,
  MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES,
  OPTIONAL_ATTACHMENT_KINDS
} from '../../shared/execution'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import { assertPackagePlatform, readContentPackage } from '../acceptance/content-package'
import {
  declaredVideoReplicationRequirements,
  deliveryRejectionReason,
  jianyingDraftDeliveryRejectionReason
} from '../acceptance/content-acceptance'
import { checkAssetReadability, isPathReadable, nowIso, withTransaction, type SqlRow } from './store-shared'
import { isUnresolvedStopBlockReason } from '../agent-session/stop-result'
import { selectCurrentCandidateAssets } from '../../shared/candidate-checks'
import { REVIEW_REPORT_OUTPUT_KEY } from '../../shared/review-quality'
import { bindTaskReviewCandidates, registerDeliveredTaskReviewReport, taskQualityAcceptanceBlockers } from './task-quality'
import { recordTaskHandoff } from './task-handoffs'
import { candidateHasFailedCheck } from './candidate-check-summary'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from './stop-block-guard'
import { invalidatePackageApprovals } from './publish-binding'
import { noteTaskMemberWork } from './member-work-turns'
import { collectTerminalLearningOnTaskClosure } from '../memory/organization-learning'
import { recordTeamSystemEvent } from './team-collaboration'
import { taskStatusLabel } from '../../shared/task-status-label'
import { getLinkedAssetsRaw } from './assets'
import type { AdeStore } from './store'
import {
  cancelWorkflowRunsOfTask,
  listWorkflowItemOutputs,
  notifyWorkflowRunsCancelled,
  workflowBatchStatus,
  type WorkflowBatchStatus,
  type WorkflowRunRow
} from './workflow-runs'
import { evaluateDependency } from '../bot/dependency-gate'
import {
  freezeAcceptedArtifactBindingsForPendingDownstream,
  taskInputSnapshotStalenessReason
} from '../executor/artifact-binding-resolution'
import { triggerWorkOrderRecheckForTask } from './work-order-recheck-wiring'
import { shareAcceptedTaskArtifactsWithDownstream } from './worker-collaboration-wiring'
import { emitTaskAcceptedEvent } from './manager-event-emit'
import { syncObligationsForTask } from './manager-obligations'
import {
  captureTaskClaimSnapshot,
  lockTaskForRunningClaim,
  TaskClaimConflictError,
  TaskDependencyBlockedError
} from '../executor/task-claim'

const TEXT_DELIVERY_KINDS = new Set<Asset['kind']>(['document', 'text'])

/** Creative + generic_agent text is still taskType content. It is not a video. */
function isGenericTextContent(task: Task): boolean {
  if (task.executionContractError) return false
  const execution = task.execution
  if (!execution || execution.mode !== 'agent' || execution.executorId !== 'generic_agent') {
    return false
  }
  return !execution.expectedOutputs.some(
    (output) => output.required && output.kind !== 'document' && output.kind !== 'text'
  )
}

export function requiresContentPackage(store: AdeStore, task: Task): boolean {
  // 合规任务绑定的是被复核的上游产物（供下游依赖/发布核对），不是它自己生成的内容包交付。
  if (task.taskType === 'compliance') return false
  return Boolean(task.execution?.expectedOutputs.some((output) => output.required && output.kind === 'content_package') ||
    (task.targetArtifactId && store.getAsset(task.targetArtifactId)?.kind === 'content_package'))
}

function requiresStructuredDelivery(task: Task): boolean {
  const execution = task.execution
  return execution?.executorId === 'generic_agent' &&
    execution.expectedOutputs.some((output) => output.required && output.kind === 'structured_data')
}

interface DeliveryAssetMetadata {
  outputKey?: string
  outputKind?: string
  optionalAttachment?: boolean
  /** 工作流候选：落库输出的内容摘要与所属运行（workflow-deliverables 登记时写入）。 */
  outputDigest?: string
  workflowRunId?: string
  itemId?: string
}

function deliveryMetadata(asset: Asset): DeliveryAssetMetadata {
  try {
    const parsed = JSON.parse(asset.metadataJson || '{}')
    return parsed && typeof parsed === 'object' ? parsed as DeliveryAssetMetadata : {}
  } catch {
    return {}
  }
}

function hasOptionalAttachmentDelivery(store: AdeStore, task: Task): boolean {
  const execution = task.execution
  if (execution?.executorId !== 'generic_agent' || execution.allowOptionalAttachments !== true) return false
  const target = task.targetArtifactId ? store.getAsset(task.targetArtifactId) : null
  const run = target?.runId ? store.getAgentRun(target.runId) : null
  if (!run || run.taskId !== task.id) return false
  const runArtifactIds = new Set(run.artifactIds)
  return getLinkedAssetsRaw(store, task.id, task.targetArtifactId).some((asset) =>
    runArtifactIds.has(asset.id) && deliveryMetadata(asset).optionalAttachment === true
  )
}

function hasMultipleGenericOutputs(store: AdeStore, task: Task): boolean {
  return task.execution?.executorId === 'generic_agent' &&
    (task.execution.expectedOutputs.length > 1 || hasOptionalAttachmentDelivery(store, task))
}

function requiresImageDelivery(task: Task): boolean {
  return task.execution?.executorId === 'generic_agent' &&
    task.execution.expectedOutputs.some((output) => output.required && output.kind === 'image')
}

// ==================== 05D D1-01：声明了工作流执行的任务的签收 ====================
// 05D D3 扩展：候选按最近一次运行的运行交付表（workflow_item_outputs，迁移 42）绑定；
// 冻结条目集合、最新修订、落库摘要与文件可读性都在同一道闸门里核对（05D 规格 §5 第 5 条）。

/**
 * 任务自己的执行契约声明了工作流（executorId=workflow_kit）。签收与下游放行都看这条声明，不看有没有运行记录：
 * 声明了就必须有一次成功的运行和登记在它名下的真实交付。与规划开关无关——关掉开关只是不再接受新提案，
 * 已确认的任务照样要跑完才能签收。契约读不出来的行（executionContractError）直接看存下来的原文里写的执行器。
 */
export function declaresWorkflowExecution(
  store: AdeStore,
  task: Pick<Task, 'id' | 'execution' | 'executionContractError'>
): boolean {
  if (task.execution) return task.execution.executorId === WORKFLOW_KIT_EXECUTOR_ID
  if (!task.executionContractError) return false
  const row = store.db
    .prepare('SELECT execution_json AS json FROM tasks WHERE id = ?')
    .get(task.id) as { json: string | null } | undefined
  if (!row?.json) return false
  try {
    const raw = JSON.parse(row.json) as unknown
    return typeof raw === 'object' && raw !== null &&
      (raw as { executorId?: unknown }).executorId === WORKFLOW_KIT_EXECUTOR_ID
  } catch {
    return false
  }
}

const WORKFLOW_NOT_EXECUTED_REASON =
  '无法签收：任务声明了工作流执行（executorId=workflow_kit），但 Workflow 尚未执行，没有任何运行记录；运行成功并登记真实交付后才能验收'

/** 输出落库的迁移名（迁移 42）：它生效之前登记的运行没有运行交付行。 */
const WORKFLOW_ITEM_OUTPUTS_MIGRATION = 'workflow_item_outputs_v42'

/** 最近一次验收决定，读 reviewTask 写的审计记录。 */
export interface WorkflowReviewDecision {
  readonly decision: 'rejected' | 'approved'
  readonly decidedAt: string
  /** 退回时写下的意见；没有时为 null。 */
  readonly feedback: string | null
  /** 退回时任务绑定的候选；任务当时没有绑定目标产物时为 null。 */
  readonly rejectedArtifactId: string | null
}

/**
 * 这张任务最近一次验收决定。复用 reviewTask 落的审计记录，不另建表：退回记录里有被退回的候选与时间，
 * 签收闸门（被退回的候选不能再签收）与返工启动（把退回意见带给 Agent）都从这里取事实。
 */
export function latestWorkflowReviewDecision(store: AdeStore, taskId: string): WorkflowReviewDecision | null {
  const row = store.db
    .prepare(
      `SELECT action, after_json, created_at FROM audit_logs
       WHERE task_id = ? AND action IN ('task.review_rejected', 'task.review_approved')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(taskId) as SqlRow | undefined
  if (!row) return null
  let after: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(String(row.after_json ?? '{}')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) after = parsed as Record<string, unknown>
  } catch {
    after = {}
  }
  const rejected = row.action === 'task.review_rejected'
  const feedback = typeof after.reviewFeedback === 'string' ? after.reviewFeedback.trim() : ''
  return {
    decision: rejected ? 'rejected' : 'approved',
    decidedAt: String(row.created_at),
    feedback: feedback || null,
    rejectedArtifactId: rejected && typeof after.rejectedArtifactId === 'string' ? after.rejectedArtifactId : null
  }
}

/** 这张任务被验收退回过几次。 */
export function countWorkflowReturns(store: AdeStore, taskId: string): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE task_id = ? AND action = 'task.review_rejected'")
    .get(taskId) as SqlRow
  return Number(row.n)
}

/** 上一版的一份交付：候选资产与它落库的内容。 */
export interface WorkflowPreviousDelivery {
  readonly outputKey: string
  readonly itemId: string
  readonly artifactId: string
  readonly versionNo: number
  readonly content: string
}

function persistedOutputText(valueJson: string): string {
  try {
    const value = JSON.parse(valueJson) as unknown
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    return valueJson
  }
}

/**
 * 被退回的那一版：最近一次登记过真实交付的运行，连同每个输出落库的内容（05D D3 复审修正 D3-02）。
 * 返工启动时把这些交给 Agent。只认本任务名下、绑定在那次运行上的候选；上一版没有可读的落库内容时是空清单。
 */
export function workflowPreviousDeliveries(
  store: AdeStore,
  task: Pick<Task, 'id'>
): { readonly runId: string | null; readonly deliveries: WorkflowPreviousDelivery[] } {
  const runs = [...store.listWorkflowRuns({ taskId: task.id })].reverse()
  for (const run of runs) {
    const deliveries: WorkflowPreviousDelivery[] = []
    for (const row of listWorkflowItemOutputs(store, run.id)) {
      if (row.assetId === null) continue
      const asset = store.getAsset(row.assetId)
      if (!asset || asset.taskId !== task.id || deliveryMetadata(asset).workflowRunId !== run.id) continue
      deliveries.push({
        outputKey: row.outputKey,
        itemId: row.itemId,
        artifactId: asset.id,
        versionNo: asset.versionNo,
        content: persistedOutputText(row.valueJson)
      })
    }
    if (deliveries.length > 0) return { runId: run.id, deliveries }
  }
  return { runId: null, deliveries: [] }
}

/**
 * 被退回的候选不能再签收（05D D3 复审修正 D3-01）。退回只把任务放回待开始并记一条审计，候选本身还在；
 * 退回之后没有另起运行时，同一批候选不能再次进入待验收或被批准。判定用现成的事实：退回记录里被退回的资产
 * 记着它所属的运行——最近一次运行不是它，说明退回之后另起过运行（新候选）。资产认不出来时（退回时任务
 * 没有绑定目标产物，或资产上没有运行绑定）退回按时间比：运行登记在退回之前就不算新候选。
 * 最近一次验收决定是通过时不算被退回——那一轮返工已经验收完毕。
 */
function returnedCandidateReason(store: AdeStore, task: Task, latest: WorkflowRunRow): string | null {
  const decision = latestWorkflowReviewDecision(store, task.id)
  if (!decision || decision.decision !== 'rejected') return null
  const rejectedAsset = decision.rejectedArtifactId ? store.getAsset(decision.rejectedArtifactId) : null
  const rejectedRunId = rejectedAsset ? deliveryMetadata(rejectedAsset).workflowRunId : undefined
  const superseded = rejectedRunId
    ? latest.id !== rejectedRunId
    : latest.createdAt > decision.decidedAt
  if (superseded) return null
  const feedback = decision.feedback ?? task.reviewFeedback?.trim() ?? ''
  const note = feedback ? `，退回意见：${feedback}` : ''
  return `无法签收：这一版候选已被验收退回（${decision.decidedAt}${note}），退回之后没有产生新的候选；重新执行工作流、登记新候选之后才能验收`
}

/**
 * 最新一次运行没有任何运行交付记录时的拒绝原因（05D D3 复审修正 D3-03）。没有记录就不能证明任务名下的
 * 产物属于这次运行，不再按输出键去找同名旧资产。输出落库的迁移生效之前登记的运行确实没有记录（那时还没有
 * 输出落库）：单独点名它是历史运行，结论一样是要重新执行。
 */
function unrecordedDeliveryReason(store: AdeStore, run: WorkflowRunRow): string {
  const row = store.db
    .prepare('SELECT applied_at FROM schema_migrations WHERE name = ?')
    .get(WORKFLOW_ITEM_OUTPUTS_MIGRATION) as SqlRow | undefined
  const appliedAt = row ? String(row.applied_at) : ''
  if (appliedAt && run.createdAt < appliedAt) {
    return `无法签收：运行 ${run.id} 是输出落库上线（迁移 ${WORKFLOW_ITEM_OUTPUTS_MIGRATION}）之前登记的历史运行，没有任何运行交付记录，无法证明任务名下的旧资产属于这次运行；请重新执行工作流，登记新候选后再验收`
  }
  return `无法签收：运行 ${run.id} 没有任何运行交付记录，不能证明候选属于这次运行，也不能拿任务名下的旧资产代替；请重新执行工作流，或恢复登记之后再验收`
}

/**
 * 工作流任务的真实交付解析（05D 规格 §5 第 1 条）：候选只按最近一次运行的运行交付表绑定——每个必需输出
 * 都要有每个冻结条目结算出的、已回填真实资产的候选，摘要与 metadata 一致、文件可读。
 * 没有运行交付记录就不认任何候选（05D D3 复审修正 D3-03）：迁移 42 之前登记的运行没有记录，
 * 是因为那时的代码还不落库输出，同样不能用任务名下同名的旧资产顶替。problems 是候选存在但不能用的
 * 具体原因，定位到条目与输出键；unrecorded 是整条运行没有交付记录时的拒绝原因。
 */
function resolveWorkflowDeliveries(
  store: AdeStore,
  task: Task
): { assets: Asset[]; missing: string[]; problems: string[]; rowsBound: boolean; unrecorded: string | null } {
  const required = task.execution?.expectedOutputs.filter(({ required }) => required) ?? []
  const runs = store.listWorkflowRuns({ taskId: task.id })
  const latest = runs.at(-1) ?? null
  if (!latest) {
    // 没有任何运行记录：无从核对候选属于哪次运行（声明了工作流的任务在闸门更早一层已被拦下，这里同口径兜底）
    return { assets: [], missing: ['（没有任何运行记录）'], problems: [], rowsBound: false, unrecorded: null }
  }
  const rows = listWorkflowItemOutputs(store, latest.id)
  if (rows.length === 0) {
    return { assets: [], missing: [], problems: [], rowsBound: true, unrecorded: unrecordedDeliveryReason(store, latest) }
  }
  const declaredItems = latest.items.map((item) => item.itemId)
  const assets: Asset[] = []
  const missing: string[] = []
  const problems: string[] = []
  for (const output of required) {
    const outputRows = rows.filter((row) => row.outputKey === output.key && declaredItems.includes(row.itemId))
    if (outputRows.length === 0) {
      missing.push(`${output.key}（冻结条目 ${declaredItems.join('、')} 都没有结算出这份输出）`)
      continue
    }
    // 条目覆盖：每个冻结条目都要有这份输出的候选。只有一部分条目有的现场正常链路里登记会先拒绝；
    // 这里是签收前的最后一道，不依赖上游一定拦住（05D 规格 §5 第 1、5 条）
    const covered = new Set(outputRows.map((row) => row.itemId))
    const uncovered = declaredItems.filter((itemId) => !covered.has(itemId))
    if (uncovered.length > 0) {
      missing.push(`${output.key}（冻结条目 ${uncovered.join('、')} 没有结算出这份输出）`)
      continue
    }
    for (const row of outputRows) {
      if (row.assetId === null) {
        problems.push(`输出「${output.key}」的候选还没有登记真实资产（条目 ${row.itemId}）；宿主会从落库输出幂等重试登记`)
        continue
      }
      const asset = store.getAsset(row.assetId)
      if (!asset || asset.taskId !== task.id) {
        problems.push(`输出「${output.key}」回填的资产 ${row.assetId} 不在任务名下（条目 ${row.itemId}）`)
        continue
      }
      if (asset.kind !== output.kind) {
        problems.push(`输出「${output.key}」的候选种类是 ${asset.kind}，任务声明的是 ${output.kind}（条目 ${row.itemId}）`)
        continue
      }
      const metadata = deliveryMetadata(asset)
      if (metadata.outputDigest !== row.sha256 || metadata.workflowRunId !== latest.id) {
        problems.push(`输出「${output.key}」的资产摘要与落库候选不一致（条目 ${row.itemId}）：同键不同摘要报冲突，内容变化属于另一次运行或修订`)
        continue
      }
      const fileReason = taskDeliveryRejectionReason(store, task, asset)
      if (fileReason) {
        problems.push(`输出「${output.key}」的候选文件不可用（条目 ${row.itemId}，资产 ${asset.id}）：${fileReason}`)
        continue
      }
      assets.push(asset)
    }
  }
  return { assets, missing, problems, rowsBound: true, unrecorded: null }
}

/** Primitive workflow evidence must match the frozen row, not generic table JSON or caller metadata. */
function taskDeliveryRejectionReason(store: AdeStore, task: Task, asset: Asset): string | null {
  let verifiedBoolean: boolean | undefined
  if (asset.kind === 'structured_data' && declaresWorkflowExecution(store, task)) {
    const run = store.listWorkflowRuns({ taskId: task.id }).at(-1)
    const meta = deliveryMetadata(asset)
    if (run && meta.workflowRunId === run.id && asset.taskId === task.id &&
        asset.projectId === task.projectId) {
      const row = listWorkflowItemOutputs(store, run.id).find(candidate =>
        candidate.assetId === asset.id && candidate.assetVersion === asset.versionNo &&
        candidate.outputKey === meta.outputKey && candidate.itemId === meta.itemId &&
        candidate.sha256 === meta.outputDigest && candidate.portSchema === 'boolean' &&
        run.items.some(item => item.itemId === candidate.itemId))
      if (row) {
        if (row.valueJson !== 'true' && row.valueJson !== 'false') return 'Invalid frozen boolean output'
        if (run.kit.acceptance.mustPass.includes(run.kit.outputs[row.outputKey]) && row.valueJson !== 'true') {
          return 'Workflow mustPass boolean was not true'
        }
        verifiedBoolean = row.valueJson === 'true'
      }
    }
  }
  return deliveryRejectionReason(task, asset, (id) => store.getAsset(id), verifiedBoolean)
}

/** 闸门与验收共用的同一份解析结果。 */
function workflowDeliveries(store: AdeStore, task: Task): { assets: Asset[]; missing: string[] } {
  const resolved = resolveWorkflowDeliveries(store, task)
  return { assets: resolved.assets, missing: resolved.missing }
}

function workflowDeliveryRejectionReason(store: AdeStore, task: Task): string | null {
  if (!task.execution) return '无法签收：任务的执行契约读不出来，无法核对工作流的必需输出'
  const { missing, problems, unrecorded } = resolveWorkflowDeliveries(store, task)
  if (unrecorded) return unrecorded
  const parts: string[] = []
  if (missing.length > 0) {
    parts.push(`缺少必需输出 ${missing.join('、')}`)
  }
  parts.push(...problems)
  return parts.length === 0
    ? null
    : `无法签收：Workflow 运行已成功，但任务尚未登记真实交付（${parts.join('；')}）；成功只证明图完成，真实产物登记后才能验收`
}

/**
 * 工作流任务必须经人工验收：内容是否可信由人判断（05D 规格 §3.2），成功只证明图完成，
 * 所以不能直接完成，Manager 也不能代为验收。
 */
export function requiresHumanArtifactReview(store: AdeStore, task: Task): boolean {
  const professional = declaredVideoReplicationRequirements(task.execution)
  return declaresWorkflowExecution(store, task) || professional.jianyingDraft || professional.productReplication ||
    hasMultipleGenericOutputs(store, task) || requiresContentPackage(store, task) ||
    requiresStructuredDelivery(task) || requiresImageDelivery(task)
}

function deliveryAssetsForAcceptance(store: AdeStore, task: Task): Asset[] {
  const linked = getLinkedAssetsRaw(store, task.id, task.targetArtifactId)
  // 05D D1-01：工作流任务只验收它按输出键登记的交付。完整性由签收闸门在进入这里之前核对
  //（直接完成与人工验收都先过 workflowAcceptanceRejectionReason），这里负责随后逐份核对可读性。
  if (declaresWorkflowExecution(store, task)) {
    return workflowDeliveries(store, task).assets
  }
  if (hasMultipleGenericOutputs(store, task)) {
    const target = linked.find((asset) => asset.id === task.targetArtifactId && asset.taskId === task.id)
    const run = target?.runId ? store.getAgentRun(target.runId) : null
    if (!target || !run || run.taskId !== task.id || run.status !== 'succeeded' || !run.artifactIds.includes(target.id)) {
      throw new Error('无法验收：任务未绑定同一次成功执行的产物清单')
    }
    const outputSpecs = new Map(task.execution!.expectedOutputs.map((output) => [output.key, output]))
    const delivery = new Map<string, Asset>()
    const deliveredKeys = new Set<string>()
    let attachmentCount = 0
    let attachmentTotalBytes = 0
    for (const artifactId of run.artifactIds) {
      const asset = linked.find((candidate) => candidate.id === artifactId)
      const metadata = asset ? deliveryMetadata(asset) : null
      const key = metadata?.outputKey
      const expected = key ? outputSpecs.get(key) : null
      if (!asset || asset.runId !== run.id || asset.taskId !== task.id ||
          !key || deliveredKeys.has(key.toLowerCase()) || delivery.has(key)) {
        throw new Error('无法验收：产物清单中的文件缺失、重复或不符合交付类型')
      }
      if (expected) {
        if (expected.kind !== asset.kind) {
          throw new Error('无法验收：产物清单中的文件缺失、重复或不符合交付类型')
        }
      } else {
        if (task.execution?.allowOptionalAttachments !== true || metadata?.optionalAttachment !== true ||
            task.execution.expectedOutputs.some((output) => output.key.toLowerCase() === key.toLowerCase()) ||
            !(OPTIONAL_ATTACHMENT_KINDS as readonly string[]).includes(asset.kind) ||
            metadata.outputKind !== asset.kind) {
          throw new Error('无法验收：产物清单中的文件缺失、重复或不符合交付类型')
        }
        attachmentCount += 1
        let size: number
        try {
          size = statSync(asset.filePath).size
        } catch {
          throw new Error('无法验收：可选附件文件缺失或不可读')
        }
        if (size <= 0) throw new Error('无法验收：可选附件文件为空')
        attachmentTotalBytes += size
        if (attachmentCount > MAX_OPTIONAL_ATTACHMENT_FILES ||
            attachmentTotalBytes > MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES) {
          throw new Error('无法验收：可选附件超出数量或总字节上限')
        }
      }
      delivery.set(key, asset)
      deliveredKeys.add(key.toLowerCase())
    }
    for (const [key, spec] of outputSpecs) {
      if (spec.required && !delivery.has(key)) throw new Error(`无法验收：缺少必需产物 ${key}`)
    }
    const maxVersion = Math.max(...Array.from(delivery.values(), (asset) => asset.versionNo))
    if (linked.some((asset) => asset.taskId === task.id && asset.runId !== run.id && asset.versionNo > maxVersion)) {
      throw new Error('无法验收旧版交付清单')
    }
    return [...delivery.values()]
  }
  // A required structured delivery is a hard contract: a manually assembled
  // content package must not silently replace it.
  if (requiresStructuredDelivery(task)) {
    const target = linked.find((asset) => asset.id === task.targetArtifactId)
    if (target?.kind !== 'structured_data' || target.taskId !== task.id ||
        linked.some((asset) => asset.kind === 'structured_data' && asset.versionNo > target.versionNo)) {
      throw new Error('无法验收：任务必须绑定自己生成的最新结构化交付')
    }
    return [target]
  }
  if (requiresImageDelivery(task)) {
    const target = linked.find((asset) => asset.id === task.targetArtifactId)
    if (target?.kind !== 'image' || target.taskId !== task.id || target.verificationStatus !== 'verified' ||
        linked.some((asset) => asset.kind === 'image' && asset.versionNo > target.versionNo)) {
      throw new Error('无法验收：任务必须绑定自己生成且已核验的最新图片交付')
    }
    return [target]
  }
  if (requiresContentPackage(store, task)) {
    const target = linked.find((asset) => asset.id === task.targetArtifactId)
    if (target?.kind !== 'content_package' || target.taskId !== task.id) {
      throw new Error('无法验收：任务必须绑定自己生成的内容包版本')
    }
    if (linked.some((asset) => asset.kind === 'content_package' && asset.taskId === task.id &&
      asset.versionNo > target.versionNo)) {
      throw new Error('无法验收旧版内容包')
    }
    return [target]
  }
  if (task.taskType === 'content' && isGenericTextContent(task)) {
    const texts = linked.filter((asset) => TEXT_DELIVERY_KINDS.has(asset.kind))
    if (texts.length === 0) {
      throw new Error('无法验收内容任务：通用文本交付缺少可读的文档或文本，不能用视频成片代替')
    }
    return texts
  }
  if (task.taskType === 'content' || task.execution?.executorId === 'video_replication') {
    const video = task.targetArtifactId
      ? (linked.find((asset) => asset.id === task.targetArtifactId) ?? null)
      : (linked.find((asset) => asset.kind === 'generated_video') ?? null)
    if (!video || video.kind !== 'generated_video') {
      throw new Error('无法验收内容任务：缺少已通过技术核验的成片')
    }
    return [video]
  }
  return linked
}

function isReviewReportAsset(task: Task, asset: Asset): boolean {
  if (!task.reviewTarget) return false
  try {
    return (JSON.parse(asset.metadataJson) as { outputKey?: unknown }).outputKey === REVIEW_REPORT_OUTPUT_KEY
  } catch {
    return false
  }
}

function assertDeliveryAcceptable(store: AdeStore, task: Task): Asset[] {
  const assets = deliveryAssetsForAcceptance(store, task)
  if ((task.taskType === 'content' || task.taskType === 'research') && assets.length === 0) {
    throw new Error('无法通过验收：任务未关联任何必需产物')
  }
  for (const asset of assets) {
    if (asset.verificationStatus !== 'unplayable' && asset.filePath && !existsSync(asset.filePath)) {
      store.db
        .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
        .run(asset.id)
    }
    const reason = isReviewReportAsset(task, asset)
      ? null
      : taskDeliveryRejectionReason(store, task, asset)
    if (reason) throw new Error(reason)
    if (asset.kind === 'content_package' && task.accountTrackId) {
      const account = store.getAccountTrack(task.accountTrackId)
      if (!account || account.projectId !== task.projectId) throw new Error('内容任务的目标账号无效')
      assertPackagePlatform(readContentPackage(asset), account.platform)
    }
  }
  // HC-04：显式交付契约要求剪映草稿/商品复刻时逐项核验实际文件；未声明的任务不受这些专业要求约束。
  const declaredRequirements = declaredVideoReplicationRequirements(task.execution)
  if (declaredRequirements.jianyingDraft) {
    const video = assets.find((asset) => asset.kind === 'generated_video' &&
      asset.taskId === task.id && asset.projectId === task.projectId)
    const drafts = video ? getLinkedAssetsRaw(store, task.id, task.targetArtifactId).filter(
      (asset) => asset.kind === 'jianying_draft' && asset.taskId === task.id &&
        asset.projectId === task.projectId && asset.runId === video.runId &&
        asset.versionNo === video.versionNo
    ) : []
    if (drafts.length === 0) {
      throw new Error('无法验收：显式交付契约要求与当前成片同一执行版本的剪映草稿包')
    }
    const rejection = drafts.map((asset) => jianyingDraftDeliveryRejectionReason(asset)).find(Boolean)
    if (rejection) throw new Error(`无法验收：${rejection}`)
    assets.push(...drafts)
  }
  if (declaredRequirements.productReplication && !task.skuId) {
    throw new Error('无法验收：显式交付契约要求商品实拍复刻，但任务未绑定目标 SKU')
  }
  return assets
}

// ==================== V1.5-02 候选版本检查与审批绑定门禁 ====================

/**
 * 当前候选版本的产物集合（与看板投影 selectCandidateAssets 同口径）：
 * 绑定 targetArtifactId 时取该产物所在同一次执行的产物清单（多输出交付看整体），
 * 历史任务没有绑定或绑定不属于本任务时回退任务关联产物。检查只看当前候选，
 * 返工后旧报告与旧版本只存历史，不再阻断新候选。
 */
function currentCandidateAssets(store: AdeStore, task: Task): Asset[] {
  return selectCurrentCandidateAssets(task, getLinkedAssetsRaw(store, task.id, task.targetArtifactId), (runId) =>
    store.getAgentRun(runId)
  )
}

/**
 * 检查失败的候选：与看板投影 candidateCheckState 同口径（missing_source / unplayable）。
 * missing_source 按「检查失败未决」处理时要重看当前文件：源文件已修复可读的不再算失败，
 * 否则修复后无法重新提交验收；unplayable 是探测结论，只能靠返工产出新版本解除。
 */
function failedCheckCandidates(assets: Asset[]): Asset[] {
  return assets.filter(candidateHasFailedCheck)
}

function failedCheckRejectionReason(assets: Asset[]): string | null {
  if (assets.length === 0) return null
  const failed = failedCheckCandidates(assets)
  if (failed.length === 0) return null
  const detail = failed
    .map((asset) => `${asset.id}（${asset.verificationStatus}）`)
    .join('、')
  return `检查未通过：当前候选产物 ${detail} 未通过检查，不能提交验收或直接完成任务；请返工产出通过检查的新版本`
}

/** 验收被拒的统一落点：审计记 task.review_blocked 后抛出原因，任务状态不变。 */
function blockReview(
  store: AdeStore,
  task: Task,
  actor: string,
  reason: string,
  after?: Record<string, unknown>
): never {
  store.recordActivity({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    taskId: task.id,
    actor,
    action: 'task.review_blocked',
    eventType: 'review_blocked',
    decision: 'blocked',
    reason,
    ...(after ? { after } : {})
  })
  throw new Error(reason)
}

function registerQualityReport(store: AdeStore, task: Task, actor: string): void {
  if (!task.reviewTarget) return
  try {
    const registered = registerDeliveredTaskReviewReport(store, task.id)
    if (!registered) throw new Error('REVIEW_REPORT_INVALID：缺少当前 Run 的 review-report/v1 质检报告，不能完成质检任务')
  } catch (error) {
    store.recordActivity({
      projectId: task.projectId,
      taskId: task.id,
      actor,
      action: 'task.quality_report_rejected',
      eventType: 'quality_report_rejected',
      decision: 'blocked',
      reason: error instanceof Error ? error.message : String(error),
      after: { targetArtifactId: task.targetArtifactId }
    })
    throw error
  }
}

function describeCandidate(store: AdeStore, artifactId: string | null): string {
  if (!artifactId) return '无'
  const asset = store.getAsset(artifactId)
  return asset ? `v${asset.versionNo}（${artifactId}）` : artifactId
}

/**
 * V1.5-02 AT43 + 审查 FIX-01：验收通过与退回都绑定候选版本。
 * - 两者只要带了 candidateArtifactId，就必须仍是任务当前绑定的候选：返工换了候选，
 *   旧窗口的决定不能作用于新产物——即使新候选已通过检查，也要由人看过当前版本后再决定；
 * - 退回在任务已有绑定候选（targetArtifactId 非空）时还必须显式携带非空 candidateArtifactId，
 *   避免漏传版本的旧调用绕过绑定；历史无候选任务（targetArtifactId 为 null）允许省略或传 null；
 * - 调用方带了 candidateVersionNo 时，即使省略 candidateArtifactId，也与任务当前绑定资产的 versionNo 核对。
 */
function reviewCandidateBindingRejectionReason(
  store: AdeStore,
  input: Pick<ReviewTaskInput, 'decision' | 'candidateArtifactId' | 'candidateVersionNo'>,
  existing: Task
): string | null {
  const current = existing.targetArtifactId
  if (input.decision === 'reject' && current && (input.candidateArtifactId === undefined || input.candidateArtifactId === null)) {
    return `${REVIEW_CANDIDATE_CHANGED_PREFIX}退回未携带所审阅的候选版本，当前候选是 ${describeCandidate(store, current)}；请刷新确认当前版本后重新提交退回`
  }
  if (input.candidateArtifactId !== undefined && input.candidateArtifactId !== current) {
    if (input.decision === 'reject') {
      return `${REVIEW_CANDIDATE_CHANGED_PREFIX}这次退回针对的是 ${describeCandidate(store, input.candidateArtifactId)}，任务当前绑定的候选是 ${describeCandidate(store, current)}；旧审批不能退回返工后的新产物，请刷新后查看当前版本再退回`
    }
    return `${REVIEW_CANDIDATE_CHANGED_PREFIX}这次审批针对的是 ${describeCandidate(store, input.candidateArtifactId)}，任务当前绑定的候选是 ${describeCandidate(store, current)}；旧审批不能签收返工后的新产物，请刷新后查看当前版本再验收`
  }
  const candidateId = input.candidateArtifactId ?? current
  if (candidateId && !store.getAsset(candidateId)) {
    return `${REVIEW_CANDIDATE_CHANGED_PREFIX}候选 ${candidateId} 不存在或已删除，本次${input.decision === 'reject' ? '退回' : '验收'}未生效；请刷新后核对当前交付`
  }
  if (input.candidateVersionNo !== undefined) {
    if (!candidateId) {
      return `${REVIEW_CANDIDATE_CHANGED_PREFIX}审批携带了 v${input.candidateVersionNo}，但任务当前没有绑定候选可核对；请刷新后重新提交`
    }
    const asset = store.getAsset(candidateId)
    if (asset && asset.versionNo !== input.candidateVersionNo) {
      return `${REVIEW_CANDIDATE_CHANGED_PREFIX}这次审批针对的是 v${input.candidateVersionNo}，候选 ${describeCandidate(store, current)} 当前登记为 v${asset.versionNo}；请刷新后按当前版本重新${input.decision === 'reject' ? '退回' : '验收'}`
    }
  }
  return null
}

function validateReviewBeforeCommit(
  store: AdeStore,
  input: ReviewTaskInput,
  current: Task,
  actor: string
): { candidateAssets: Asset[]; acceptedAssets: Asset[] } {
  const operation = input.decision === 'reject' ? '退回' : '验收'
  if (current.status !== 'review') {
    throw new Error(`${REVIEW_CANDIDATE_CHANGED_PREFIX}${operation}提交时任务状态已变化，本次${operation}未生效，请刷新后重试`)
  }

  const stopBlockReason = getTaskUnresolvedStopBlockReason(store, current)
  if (stopBlockReason) throw new Error(stopBlockTaskGateMessage('验收处理', stopBlockReason))

  const candidateBindingReason = reviewCandidateBindingRejectionReason(store, input, current)
  if (candidateBindingReason) throw new Error(candidateBindingReason)
  if (input.decision === 'reject') return { candidateAssets: [], acceptedAssets: [] }

  const dependency = evaluateDependency(store, current)
  if (!dependency.satisfied) {
    throw new Error(`无法验收：${dependency.detail ?? dependency.blockedReason ?? '等待上游任务完成'}`)
  }
  const snapshotStale = taskInputSnapshotStalenessReason(store, current)
  if (snapshotStale) throw new Error(`无法验收：${snapshotStale}`)
  const qualityBlocker = taskQualityAcceptanceBlockers(store, current.id, undefined, { verifyFiles: true })[0]
  if (qualityBlocker) throw new Error(`${qualityBlocker.code}：${qualityBlocker.reason}`)

  if (current.taskType === 'publish') {
    const pubCountRow = store.db
      .prepare('SELECT COUNT(*) AS cnt FROM publish_records WHERE task_id = ?')
      .get(current.id) as SqlRow
    if (Number(pubCountRow.cnt) === 0) {
      throw new Error('发布任务必须通过发布审批并在平台发布后登记发布记录，不能通过内容验收直接完成')
    }
  }

  const workflowReason = workflowAcceptanceRejectionReason(store, current)
  if (workflowReason) throw new Error(workflowReason)
  if (requiresHumanArtifactReview(store, current) && actor !== 'user') {
    throw new Error('交付产物只允许用户确认验收')
  }

  const candidateAssets = currentCandidateAssets(store, current)
  const checkReason = failedCheckRejectionReason(candidateAssets)
  if (checkReason) throw new Error(checkReason)

  let acceptedAssets: Asset[] = []
  if (current.taskType === 'content' || current.taskType === 'research' || requiresHumanArtifactReview(store, current)) {
    acceptedAssets = assertDeliveryAcceptable(store, current)
  }
  return { candidateAssets, acceptedAssets }
}

function rejectTransition(
  store: AdeStore,
  task: Task,
  toStatus: TaskStatus,
  actor: string,
  reason: string
): never {
  store.recordActivity({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    taskId: task.id,
    actor,
    action: 'task.transition_blocked',
    eventType: 'task_transition_blocked',
    decision: 'blocked',
    reason,
    before: { status: task.status, blockedReason: task.blockedReason },
    after: { attemptedStatus: toStatus }
  })
  throw new Error(reason)
}

// ==================== V1.5-05C AT38：承载 Workflow 运行的 Task 的签收对照 ====================

/** succeeded 之外的批次状态各有一句具体的不可签收原因（05 规格 §7.1 的词表）。 */
function workflowRunBlockingText(batchStatus: WorkflowBatchStatus): string {
  switch (batchStatus) {
    case 'running':
      return '还有条目在推进'
    case 'paused':
      return '有条目停在审批等待决定'
    case 'cancelling':
      return '取消已请求但还有在途调用，尚未停止'
    case 'cancelled':
      return '运行已取消（批次保留成功项与费用）'
    case 'partial':
      return '部分成功：接受部分交付须重新明确范围和余项，保留原目标及审批记录'
    case 'failed':
      return '全部失败'
    case 'needs_review':
      return '有条目缺必需产物，等人工处理'
    case 'succeeded':
      return ''
  }
}

/** 还没有落定的批次状态：有条目在推进、停在审批等决定、或取消已请求但还有在途调用。 */
const WORKFLOW_IN_FLIGHT_STATUSES: readonly WorkflowBatchStatus[] = ['running', 'paused', 'cancelling']

interface WorkflowRunCoverage {
  readonly runId: string
  readonly revision: number
  readonly batchStatus: WorkflowBatchStatus
  /** 冻结清单的条目数。 */
  readonly declared: number
  /** 库里的条目数。 */
  readonly stored: number
  /** 已完成的条目数。 */
  readonly completed: number
  /** 冻结清单与库里条目的标识集合是否完全一致（数量相同而 itemId 不同也是不一致，MW11）。 */
  readonly itemIdsMatch: boolean
  /** 集合不一致时的定位：哪边多了谁。 */
  readonly itemIdDiff: string | null
}

function workflowRunCoverage(store: AdeStore, run: WorkflowRunRow): WorkflowRunCoverage {
  const items = store.listWorkflowItems(run.id)
  const declaredIds = run.items.map((item) => item.itemId)
  const storedIds = items.map((item) => item.itemId)
  const declaredSet = new Set(declaredIds)
  const storedSet = new Set(storedIds)
  const missing = declaredIds.filter((itemId) => !storedSet.has(itemId))
  const extra = storedIds.filter((itemId) => !declaredSet.has(itemId))
  const itemIdsMatch = missing.length === 0 && extra.length === 0
  const diffParts: string[] = []
  if (missing.length > 0) diffParts.push(`冻结清单里有、库里没有：${missing.join('、')}`)
  if (extra.length > 0) diffParts.push(`库里出现冻结清单之外的条目：${extra.join('、')}`)
  return {
    runId: run.id,
    revision: run.revision,
    batchStatus: workflowBatchStatus(run.cancelRequestedAt !== null, items.map((item) => item.state)),
    declared: run.items.length,
    stored: items.length,
    completed: items.filter((item) => item.state === 'completed').length,
    itemIdsMatch,
    itemIdDiff: itemIdsMatch ? null : diffParts.join('；')
  }
}

function workflowRunBlockingReason(run: WorkflowRunCoverage): string {
  if (run.batchStatus !== 'succeeded') {
    return `无法签收：Workflow 运行 ${run.runId}（修订 r${run.revision}）的批次状态是 ${run.batchStatus}（${workflowRunBlockingText(run.batchStatus)}）；只有批次状态 succeeded 的运行才生成候选交付，不能整批签收`
  }
  if (run.stored !== run.declared) {
    return `无法签收：Workflow 运行 ${run.runId}（修订 r${run.revision}）的批次覆盖对不上：冻结清单 ${run.declared} 条，落库 ${run.stored} 条，已完成 ${run.completed} 条；有条目被丢掉或未完成，不能整批签收`
  }
  return `无法签收：Workflow 运行 ${run.runId}（修订 r${run.revision}）的条目集合与冻结清单不一致：${run.itemIdDiff ?? '条目标识对不上'}；签收核对的是冻结清单里的每一个条目，不能签收被换过的条目集合`
}

/**
 * AT38（05 规格「本轮验收」）：承载 Workflow 运行的 Task，直接完成与人工验收两条签收入口
 * 都要先核对该 Task 名下的运行（范围 = 按 workflow_runs.task_id 关联的那些运行）：
 * - 只要还有一次运行没有落定（running / paused / cancelling），这个 Task 上就还有事在发生，不签收；
 * - 最近的一次运行必须 succeeded，partial / cancelled / failed / needs_review 都不可整批签收
 *   （§7.1「任务签收」）。更早的运行已被它取代（旧修订取消、失败，或被派生修订替换），不再单独拦：
 *   终态之后重跑或派生修订，签收看的是最近这一次。
 * 版本与必需产物按库里的投影核对：拒绝理由带修订号；批次覆盖（冻结清单、落库条目数、已完成数）
 * 对得上才说明条目没有被无声丢掉，全部条目 completed 才说明必需产物在停靠结算时都齐了
 * （缺产物会停在 needs_review）。
 * 05D D1-01：任务类型不以运行记录为依据。执行契约声明了工作流的任务（executorId=workflow_kit），
 * 没有运行就是还没有执行，直接完成、人工验收、原始状态写入与下游放行一律不放行；运行成功之后
 * 还必须有登记在它名下的真实交付——成功只证明图完成；没有运行交付记录时不拿任务名下的旧资产顶替（D3-03），
 * 被验收退回的候选在另起运行之前不能再签收（D3-01）。没有声明工作流的普通任务（包括只是承载了
 * 运行的 05 实验任务）行为与之前完全一致（无回归）。
 */
export function workflowAcceptanceRejectionReason(store: AdeStore, task: Task): string | null {
  const declared = declaresWorkflowExecution(store, task)
  // 登记时间升序：最后一条是这个 Task 上最近的一次运行（同一毫秒按 rowid，WF-11）
  const runs = store.listWorkflowRuns({ taskId: task.id })
  if (runs.length === 0) return declared ? WORKFLOW_NOT_EXECUTED_REASON : null
  const coverage = runs.map((run) => workflowRunCoverage(store, run))
  const inFlight = coverage.find((run) => WORKFLOW_IN_FLIGHT_STATUSES.includes(run.batchStatus))
  if (inFlight) return workflowRunBlockingReason(inFlight)
  const latest = coverage[coverage.length - 1]!
  // 05D D3：最新登记的运行必须成功、批次覆盖对得上、条目标识集合与冻结清单完全一致
  //（数量相同而 itemId 被换过也不放行）；更早的运行已被它取代，不单独拦
  if (latest.batchStatus !== 'succeeded' || latest.stored !== latest.declared || !latest.itemIdsMatch) {
    return workflowRunBlockingReason(latest)
  }
  if (!declared) return null
  const returned = returnedCandidateReason(store, task, runs[runs.length - 1]!)
  if (returned) return returned
  return workflowDeliveryRejectionReason(store, task)
}

// ==================== Task State Machine ====================

/**
 * 任务取消时对名下工作流状态的统一收口（审查修正）：transitionTask、updateTaskStatus、
 * closeSprint 三条取消路径共用同一套语义，杜绝「任务已取消而确认卡仍在等人」的误导性收口。
 * 先作废本任务名下待裁决的工作流确认卡（审计 actor 与既有口径一致为 system），
 * 再把取消意图落库并通知本进程推进中的协调器立刻停止；历史终态运行不动。
 */
export function teardownWorkflowStateOnTaskCancel(
  store: AdeStore,
  input: { projectId: string; taskId: string; reason: string; now: string }
): void {
  invalidateMatchingWorkflowDecisionApprovals(store, {
    projectId: input.projectId,
    reason: input.reason,
    actor: 'system',
    shouldInvalidate: (approval) => approval.taskId === input.taskId
  })
  const task = store.getTask(input.taskId)
  if (!task || !declaresWorkflowExecution(store, task)) return
  const cancelledRuns = cancelWorkflowRunsOfTask(store, input.taskId, { now: input.now })
  notifyWorkflowRunsCancelled(
    store,
    input.projectId,
    cancelledRuns.map((run) => run.id)
  )
}

export function transitionTask(store: AdeStore, input: TransitionTaskInput): Task {
  const existing = store.getTask(input.taskId)
  if (!existing) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  const actor = input.actor ?? 'user'
  const toStatus = input.toStatus

  if (existing.status === toStatus && input.summary === undefined && !input.bypassReason) {
    return existing
  }

  const runningClaimSnapshot = toStatus === 'running'
    ? captureTaskClaimSnapshot(store, existing)
    : null

  // REL-10：任务存在未核实的停止阻断时，任何路径（含 bypassReason）都不得重新进入 todo/running 或重开派工。
  const stopBlockReason = getTaskUnresolvedStopBlockReason(store, existing)
  if (stopBlockReason && (toStatus === 'todo' || toStatus === 'running')) {
    rejectTransition(
      store,
      existing,
      toStatus,
      actor,
      stopBlockTaskGateMessage(`状态流转 ${existing.status} -> ${toStatus}`, stopBlockReason)
    )
  }

  // Cancelled tasks can only be reopened back to todo
  if (existing.status === 'cancelled' && toStatus !== 'todo') {
    rejectTransition(
      store,
      existing,
      toStatus,
      actor,
      `已取消的任务只能重新打开至「待开始 (todo)」，不能直接流转至 ${toStatus}`
    )
  }

  // Guard: entering 'running' with unresolved blockedReason
  let clearBlockedReason = false
  if (toStatus === 'running') {
    const hasUnresolvedBlocker = Boolean(existing.blockedReason && existing.blockedReason.trim())
    if (hasUnresolvedBlocker) {
      const hasExplicitClear = Boolean(input.bypassReason && input.bypassReason.trim())
      if (!hasExplicitClear) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          `任务存在未解除阻塞「${existing.blockedReason}」，请先解除阻塞后再移入进行中`
        )
      }
      clearBlockedReason = true
    }
  }

  // V1.5-02 AT43：检查失败的候选版本不能提交验收（对全部任务类型生效）；
  // pending_verification 是检查排队中，沿用现有规则允许提交，由验收路径继续核验。
  if (toStatus === 'review') {
    const checkReason = failedCheckRejectionReason(currentCandidateAssets(store, existing))
    if (checkReason) {
      rejectTransition(store, existing, toStatus, actor, checkReason)
    }
  }

  // 05D D1-01：声明了工作流的任务，运行成功并登记真实交付之前不进入待验收
  //（05D 规格 §4.2：succeeded 先落真实资产并生成候选，再进入 review）
  if (toStatus === 'review' && declaresWorkflowExecution(store, existing)) {
    const workflowReason = workflowAcceptanceRejectionReason(store, existing)
    if (workflowReason) {
      rejectTransition(store, existing, toStatus, actor, `无法进入待验收：${workflowReason}`)
    }
  }

  // Guard: entering 'review' for content/research requires at least one existing, readable artifact
  if (toStatus === 'review' && (existing.taskType === 'content' || existing.taskType === 'research')) {
    const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
    if (linked.length === 0) {
      rejectTransition(
        store,
        existing,
        toStatus,
        actor,
        `无法进入待验收：${existing.taskType === 'content' ? '内容' : '研究'}任务尚未关联任何产物文件`
      )
    }

    const missingIds: string[] = []
    let readableCount = 0
    for (const asset of linked) {
      const check = checkAssetReadability(asset)
      if (check.readable) {
        readableCount += 1
      } else {
        if (asset.verificationStatus !== 'unplayable') {
          store.db
            .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
            .run(asset.id)
        }
        missingIds.push(asset.id)
      }
    }

    if (readableCount === 0) {
      rejectTransition(
        store,
        existing,
        toStatus,
        actor,
        `无法进入待验收：关联产物源文件缺失或不可读（${missingIds.join(', ')}），请先修复后再提交验收`
      )
    }
  }

  // Guard: entering 'done'
  if (toStatus === 'done') {
    const qualityBlocker = taskQualityAcceptanceBlockers(store, existing.id, undefined, { verifyFiles: true })[0]
    if (qualityBlocker) {
      rejectTransition(store, existing, toStatus, actor, `${qualityBlocker.code}：${qualityBlocker.reason}`)
    }

    // V1.5-05C AT38：承载 Workflow 运行的 Task，直接完成这条入口同样核对其运行的批次状态、
    // 修订与批次覆盖；普通任务没有关联运行，这里直接放行
    const workflowReason = workflowAcceptanceRejectionReason(store, existing)
    if (workflowReason) {
      rejectTransition(store, existing, toStatus, actor, workflowReason)
    }

    // V1.5-02 AT43：检查失败（如检查失败后拖到完成）不能直接完成，任何任务类型一律拒绝；
    // 旧审批不能绕过返工新候选的检查结果——签收的必须是当前绑定且通过检查的候选版本。
    const doneCheckReason = failedCheckRejectionReason(currentCandidateAssets(store, existing))
    if (doneCheckReason) {
      rejectTransition(store, existing, toStatus, actor, doneCheckReason)
    }

    if (requiresHumanArtifactReview(store, existing)) {
      rejectTransition(store, existing, toStatus, actor, '交付产物须通过人工验收才能完成任务')
    }

    if (existing.taskType === 'publish') {
      const pubCountRow = store.db
        .prepare('SELECT COUNT(*) AS cnt FROM publish_records WHERE task_id = ?')
        .get(existing.id) as SqlRow
      if (Number(pubCountRow.cnt) === 0) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          '无法完成发布任务：尚未登记平台发布记录（PublishRecord），禁止通过拖拽直接完成发布或绕过发布审批'
        )
      }
    } else if (existing.taskType === 'content' || existing.taskType === 'research') {
      if (existing.taskType === 'content' && existing.status !== 'review') {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          `无法直接完成内容任务：必须先提交至「待验收 (review)」并通过验收，不能从 ${existing.status} 直接移入已完成`
        )
      }
      try {
        assertDeliveryAcceptable(store, existing)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        rejectTransition(store, existing, toStatus, actor, reason)
      }
    }
  }

  const now = nowIso()
  const nextStartedAt =
    toStatus === 'running' ? existing.startedAt ?? now : existing.startedAt
  const nextCompletedAt = toStatus === 'done' ? now : null
  let nextBlockedReason = clearBlockedReason
    ? null
    : toStatus === 'done' || toStatus === 'cancelled'
      ? null
      : toStatus === 'needs_you' && input.reason?.trim()
        ? input.reason.trim()
        : existing.blockedReason
  if (stopBlockReason) {
    if (toStatus === 'needs_you' && input.reason?.trim() && isUnresolvedStopBlockReason(input.reason)) {
      nextBlockedReason = input.reason.trim()
    } else if (toStatus !== 'todo' && toStatus !== 'running') {
      nextBlockedReason = isUnresolvedStopBlockReason(existing.blockedReason)
        ? existing.blockedReason
        : stopBlockReason
    }
  }
  const nextOutputSummary =
    toStatus !== 'failed' && input.summary !== undefined ? input.summary : existing.outputSummary
  const nextErrorMessage =
    toStatus === 'failed'
      ? (input.reason ?? input.summary ?? existing.errorMessage)
      : existing.errorMessage

  try {
    return withTransaction(store, () => {
      if (runningClaimSnapshot) {
        lockTaskForRunningClaim(store, existing.id, runningClaimSnapshot)
      }
      if (toStatus === 'done') {
        const current = store.getTask(existing.id)
        if (!current) throw new Error(`Task not found: ${existing.id}`)
        if (current.status !== 'done') {
          const dependency = evaluateDependency(store, current)
          if (!dependency.satisfied) throw new TaskDependencyBlockedError(dependency)
          const snapshotStale = taskInputSnapshotStalenessReason(store, current)
          if (snapshotStale) throw new Error(snapshotStale)
          const qualityBlocker = taskQualityAcceptanceBlockers(store, current.id, undefined, { verifyFiles: true })[0]
          if (qualityBlocker) throw new Error(`${qualityBlocker.code}：${qualityBlocker.reason}`)
        }
      }
      store.db
        .prepare(
          `UPDATE tasks
         SET status = ?,
             blocked_reason = ?,
             output_summary = ?,
             error_message = ?,
             started_at = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        toStatus,
        nextBlockedReason,
        nextOutputSummary,
        nextErrorMessage,
        nextStartedAt,
        nextCompletedAt,
        now,
        existing.id
      )

    if (existing.taskType !== 'publish' && existing.status === 'done' && toStatus !== 'done' &&
        existing.targetArtifactId && store.getAsset(existing.targetArtifactId)?.kind === 'content_package') {
      invalidatePackageApprovals(store, existing.targetArtifactId, '上游内容任务已重新打开，须重新验收')
    }

    if (toStatus === 'cancelled' && existing.status !== 'cancelled') {
      // Cancelling a task kills its unfinished publish approvals so a stale
      // approved publish_confirm can never back a later registration.
      store.db
        .prepare(
          `UPDATE approvals
           SET status = 'invalidated',
               invalidated_reason = '任务已取消，发布审批自动失效',
               resolved_at = COALESCE(resolved_at, ?)
           WHERE task_id = ? AND kind = 'publish_confirm' AND status IN ('pending', 'approved')`
        )
        .run(now, existing.id)

      // FIX-06 + 审查修正：取消收口抽成共享函数，与 updateTaskStatus / closeSprint 的取消共用同一套语义
      teardownWorkflowStateOnTaskCancel(store, {
        projectId: existing.projectId,
        taskId: existing.id,
        reason: '任务已取消，工作流审批自动失效',
        now
      })
    }

    if (toStatus === 'done' && (existing.taskType === 'research' || existing.taskType === 'content')) {
      const candidates = currentCandidateAssets(store, existing)
      for (const asset of candidates) {
        if (
          asset.kind !== 'generated_video' &&
          asset.verificationStatus !== 'verified' &&
          !taskDeliveryRejectionReason(store, existing, asset)
        ) {
          store.db
            .prepare("UPDATE assets SET verification_status = 'verified' WHERE id = ?")
            .run(asset.id)
        }
      }
    }

    const updated = store.getTask(existing.id)!
    if (toStatus === 'review') bindTaskReviewCandidates(store, updated.id)
    if (toStatus === 'review' || toStatus === 'done') registerQualityReport(store, updated, actor)
    store.recordActivity({
      projectId: updated.projectId,
      accountTrackId: updated.accountTrackId,
      taskId: updated.id,
      actor,
      action: 'task.transition',
      eventType: 'task_transition',
      decision: 'allowed',
      reason:
        input.reason ??
        input.bypassReason ??
        `状态流转：${existing.status} -> ${updated.status}`,
      before: {
        status: existing.status,
        blockedReason: existing.blockedReason,
        startedAt: existing.startedAt,
        completedAt: existing.completedAt
      },
      after: {
        status: updated.status,
        blockedReason: updated.blockedReason,
        startedAt: updated.startedAt,
        completedAt: updated.completedAt
      }
    })

    if (toStatus === 'review' && existing.status !== 'review') {
      const candidate = updated.targetArtifactId ? store.getAsset(updated.targetArtifactId) : null
      const versionTag = candidate ? `（v${candidate.versionNo}）` : ''
      recordTeamSystemEvent(store, {
        projectId: updated.projectId,
        taskId: updated.id,
        sourceKind: 'task_review_submitted',
        sourceId: `${updated.id}:review:${candidate ? `${candidate.id}:v${candidate.versionNo}` : updated.updatedAt}`,
        revision: 1,
        body: `任务「${updated.title}」已提交候选交付${versionTag}，进入待验收`
      })
    }

    if (actor === 'user' && toStatus !== 'review') {
      recordTeamSystemEvent(store, {
        projectId: updated.projectId,
        taskId: updated.id,
        sourceKind: 'task_transition',
        sourceId: `${updated.id}:${updated.updatedAt}:${updated.status}`,
        revision: 1,
        body: `任务「${updated.title}」状态流转：${taskStatusLabel(existing.status)} → ${taskStatusLabel(updated.status)}`
      })
    }

    // M5-E：任务失败 / 取消的写入在同一事务里触发确定性工单复查（未关联工单则不触发）。
    // applyWorkOrderPatch 等批处理会通过 withDeferredWorkOrderRechecks 把它们合并到事务末尾。
    if (toStatus === 'failed' || toStatus === 'cancelled') {
      triggerWorkOrderRecheckForTask(store, updated.id, { now })
    }

    // AA-08-X：任务验收通过后，把已验收产物共享给同工单同基线里显式引用它的下游任务。
    if (toStatus === 'done' && existing.status !== 'done') {
      shareAcceptedTaskArtifactsWithDownstream(store, updated.id, { now })
      freezeAcceptedArtifactBindingsForPendingDownstream(store, updated.id)
      emitTaskAcceptedEvent(store, updated)
    }

      noteTaskMemberWork(store, updated, input.memberBrief)
      // V1.5 §5.6 写入点第 4 条：任务签收 / 完成 / 失败 / 取消 / 待验收时同步关联的 CEO 请求义务
      if (
        updated.status === 'done' ||
        updated.status === 'failed' ||
        updated.status === 'cancelled' ||
        updated.status === 'needs_you' ||
        updated.status === 'review'
      ) {
        syncObligationsForTask(store, updated.projectId, updated.id)
      }
      collectTerminalLearningOnTaskClosure(store, updated)
      return updated
    })
  } catch (error) {
    if (error instanceof TaskDependencyBlockedError) {
      const prefix = toStatus === 'done' ? '无法完成任务' : '无法进入进行中'
      rejectTransition(
        store,
        existing,
        toStatus,
        actor,
        `${prefix}：${error.decision.detail ?? error.decision.blockedReason ?? '等待上游任务完成'}`
      )
    }
    if (error instanceof TaskClaimConflictError) {
      rejectTransition(store, existing, toStatus, actor, error.message)
    }
    if (error instanceof Error && /^(INPUT_VERSION_STALE|INPUT_SHARE_DENIED|INPUT_ARTIFACT_MISSING|ARTIFACT_BINDING_INVALID|ARTIFACT_BINDING_UNAVAILABLE|ARTIFACT_BINDING_AMBIGUOUS)：/.test(error.message)) {
      rejectTransition(store, existing, toStatus, actor, error.message)
    }
    throw error
  }
}

export function reviewTask(store: AdeStore, input: ReviewTaskInput): Task {
  const existing = store.getTask(input.taskId)
  if (!existing) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  // REL-10：停止阻断未解除前不得验收/退回收口（两条路径都会改状态或清 blocked_reason）。
  const stopBlockReason = getTaskUnresolvedStopBlockReason(store, existing)
  if (stopBlockReason) {
    throw new Error(stopBlockTaskGateMessage('验收处理', stopBlockReason))
  }

  const actor = input.actor ?? 'user'
  if (existing.status !== 'review') {
    throw new Error(
      `只有处于「待验收 (review)」状态的任务才能执行验收，当前状态为 ${existing.status}`
    )
  }

  const now = nowIso()

  const rejectFeedback = input.feedback?.trim() ?? ''
  if (input.decision === 'reject' && !rejectFeedback) {
    throw new Error('验收退回必须填写具体退回理由 (feedback)')
  }

  const candidateBindingReason = reviewCandidateBindingRejectionReason(store, input, existing)
  if (candidateBindingReason) {
    blockReview(store, existing, actor, candidateBindingReason, {
      decision: input.decision,
      requestedCandidateArtifactId: input.candidateArtifactId ?? null,
      ...(input.decision === 'reject'
        ? { rejectedCandidateArtifactId: input.candidateArtifactId ?? null }
        : { approvedCandidateArtifactId: input.candidateArtifactId ?? null }),
      requestedCandidateVersionNo: input.candidateVersionNo ?? null,
      currentCandidateArtifactId: existing.targetArtifactId
    })
  }

  if (input.decision === 'reject') {
    const feedback = rejectFeedback

    // 审查修正（E2E-26）：与批准分支一致——事务内复核拒绝（另一窗口先改了状态或候选）也要
    // 留 task.review_blocked 审计，而不是只把错误抛回给提交退回的那一个窗口。
    try {
      return withTransaction(store, () => {
        const current = store.getTask(existing.id)
        if (!current) throw new Error(`Task not found: ${existing.id}`)
        validateReviewBeforeCommit(store, input, current, actor)

        // Back to todo, not a phantom `running` state. The caller decides whether a retry actually started.
        const rejected = store.db
          .prepare(
            `UPDATE tasks
             SET status = 'todo',
                 review_feedback = ?,
                 blocked_reason = NULL,
                 completed_at = NULL,
                 updated_at = ?
             WHERE id = ? AND status = 'review' AND target_artifact_id IS ?`
          )
          .run(feedback, now, existing.id, input.candidateArtifactId ?? null)
        if (Number(rejected.changes) !== 1) {
          throw new Error(
            `${REVIEW_CANDIDATE_CHANGED_PREFIX}退回提交时任务状态或候选已变化，本次退回未生效，请刷新后重试`
          )
        }

        const updated = store.getTask(existing.id)!
        // V1.5-02：退回时记录被退回的候选版本，旧报告只存历史；返工后的新候选须重新走检查与验收
        const rejectedCandidate = existing.targetArtifactId
          ? store.getAsset(existing.targetArtifactId)
          : null
        const rejectionActivity = store.recordActivity({
          projectId: updated.projectId,
          accountTrackId: updated.accountTrackId,
          taskId: updated.id,
          actor,
          action: 'task.review_rejected',
          eventType: 'review_rejected',
          decision: 'blocked',
          reason: `验收退回，任务回到待开始以便重新执行：${feedback}`,
          before: { status: existing.status, reviewFeedback: existing.reviewFeedback },
          after: {
            status: updated.status,
            reviewFeedback: updated.reviewFeedback,
            rejectedArtifactId: existing.targetArtifactId,
            rejectedArtifactVersionNo: rejectedCandidate?.versionNo ?? null
          }
        })
        // D5-D：退回后保留可核实工作交接；同一退回事件重放不重复交接。
        recordTaskHandoff(store, {
          projectId: updated.projectId,
          taskId: updated.id,
          eventId: `review_rejected:${rejectionActivity.id}`
        })

        const actorLabel = actor === 'manager' ? '项目管家' : 'CEO'
        const versionTag = rejectedCandidate ? `（v${rejectedCandidate.versionNo}）` : ''
        recordTeamSystemEvent(store, {
          projectId: updated.projectId,
          taskId: updated.id,
          sourceKind: 'task_review_rejected',
          sourceId: `review_rejected:${rejectionActivity.id}`,
          revision: 1,
          body: `${actorLabel}退回了任务「${updated.title}」${versionTag}要求返工：${feedback}`
        })
        syncObligationsForTask(store, updated.projectId, updated.id)

        // M5-E：验收退回落回 todo 后触发确定性复查（delivery_rejected 检查）。
        triggerWorkOrderRecheckForTask(store, updated.id, { now })

        return updated
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      const current = store.getTask(existing.id) ?? existing
      store.recordActivity({
        projectId: current.projectId,
        accountTrackId: current.accountTrackId,
        taskId: current.id,
        actor,
        action: 'task.review_blocked',
        eventType: 'review_blocked',
        decision: 'blocked',
        reason
      })
      throw err
    }
  }
  // decision === 'approve'
  if (existing.taskType === 'publish') {
    const pubCountRow = store.db
      .prepare('SELECT COUNT(*) AS cnt FROM publish_records WHERE task_id = ?')
      .get(existing.id) as SqlRow
    if (Number(pubCountRow.cnt) === 0) {
      throw new Error('发布任务必须通过发布审批并在平台发布后登记发布记录，不能通过内容验收直接完成')
    }
  }

  // V1.5-05C AT38：人工验收这条入口同样核对承载的 Workflow 运行处于可签收的批次状态
  //（succeeded 才生成候选交付）；拒绝理由具体到运行的修订号与批次状态，并记审计
  const workflowReason = workflowAcceptanceRejectionReason(store, existing)
  if (workflowReason) {
    blockReview(store, existing, actor, workflowReason)
  }

  let acceptedAssets: Asset[] = []
  // V1.5-02 AT43 + 审查 FIX-01：候选版本绑定（含退回必须显式携带版本）已在上方写库前统一核对并留审计。
  // V1.5-02 AT43：人工签收只放行通过检查的当前候选（任何任务类型），
  // 必须先返工出通过检查的新版本。
  const approveCheckReason = failedCheckRejectionReason(currentCandidateAssets(store, existing))
  if (approveCheckReason) {
    blockReview(store, existing, actor, approveCheckReason)
  }
  if (requiresHumanArtifactReview(store, existing) && actor !== 'user') {
    throw new Error('交付产物只允许用户确认验收')
  }
  if (existing.taskType === 'content' || existing.taskType === 'research' || requiresHumanArtifactReview(store, existing)) {
    try {
      acceptedAssets = assertDeliveryAcceptable(store, existing)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      store.recordActivity({
        projectId: existing.projectId,
        accountTrackId: existing.accountTrackId,
        taskId: existing.id,
        actor,
        action: 'task.review_blocked',
        eventType: 'review_blocked',
        decision: 'blocked',
        reason
      })
      throw new Error(reason)
    }
  }

  const feedback = input.feedback?.trim() || null

  try {
    return withTransaction(store, () => {
      // R3：所有最终门禁在同一个事务内复核；技术核验只写当前候选，不改写已退回历史版本。
      const current = store.getTask(existing.id)
      if (!current) throw new Error(`Task not found: ${existing.id}`)
      const finalValidation = validateReviewBeforeCommit(store, input, current, actor)
      acceptedAssets = finalValidation.acceptedAssets

      const technicalAssets = finalValidation.candidateAssets.filter(
        (asset) =>
          asset.kind !== 'generated_video' &&
          (!requiresHumanArtifactReview(store, current) || acceptedAssets.some((accepted) => accepted.id === asset.id)) &&
          asset.verificationStatus !== 'verified' &&
          taskDeliveryRejectionReason(store, current, asset) === null
      )

      // Videos keep the status their technical probe already assigned.
      // Readable non-video intermediates (drafts, reports, images) are accepted here.
      for (const asset of technicalAssets) {
        store.db
          .prepare("UPDATE assets SET verification_status = 'verified' WHERE id = ?")
          .run(asset.id)
      }

      const approvedUpdate = store.db
        .prepare(
          `UPDATE tasks
           SET status = 'done',
               review_feedback = ?,
               blocked_reason = NULL,
               completed_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'review' AND target_artifact_id IS ?`
        )
      const approvedChanges = approvedUpdate.run(feedback, now, now, existing.id, current.targetArtifactId).changes
      if (Number(approvedChanges) !== 1) {
        throw new Error(
          `${REVIEW_CANDIDATE_CHANGED_PREFIX}验收提交时任务状态或候选已变化，本次验收未生效，请刷新后重试`
        )
      }

      const updated = store.getTask(existing.id)!
      store.recordActivity({
        projectId: updated.projectId,
        accountTrackId: updated.accountTrackId,
        taskId: updated.id,
        actor,
        action: 'task.review_approved',
        eventType: 'review_approved',
        decision: 'allowed',
        reason: feedback ? `验收通过：${feedback}` : '验收通过',
        before: { status: existing.status, reviewFeedback: existing.reviewFeedback },
        after: {
          status: updated.status,
          reviewFeedback: updated.reviewFeedback,
          verifiedArtifactIds: acceptedAssets.map((a) => a.id)
        }
      })

      registerQualityReport(store, updated, actor)
      // AA-08-X：验收通过（task.status 变 done）后登记到 collab_artifact_shares。
      shareAcceptedTaskArtifactsWithDownstream(store, updated.id, { now })
      freezeAcceptedArtifactBindingsForPendingDownstream(store, updated.id)
      emitTaskAcceptedEvent(store, updated)
      const actorLabel = actor === 'manager' ? '项目管家' : 'CEO'
      const approvedCandidate = current.targetArtifactId
        ? store.getAsset(current.targetArtifactId)
        : (acceptedAssets[0] ?? null)
      const versionTag = approvedCandidate ? `（v${approvedCandidate.versionNo}）` : ''
      const feedbackSuffix = feedback ? `：${feedback}` : ''
      recordTeamSystemEvent(store, {
        projectId: updated.projectId,
        taskId: updated.id,
        sourceKind: 'task_review_approved',
        sourceId: `review_approved:${updated.id}:${approvedCandidate ? `${approvedCandidate.id}:v${approvedCandidate.versionNo}` : (updated.completedAt ?? now)}`,
        revision: 1,
        body: `${actorLabel}已签收任务「${updated.title}」${versionTag}${feedbackSuffix}`
      })
      syncObligationsForTask(store, updated.projectId, updated.id)
      collectTerminalLearningOnTaskClosure(store, updated)

      return updated
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const current = store.getTask(existing.id) ?? existing
    store.recordActivity({
      projectId: current.projectId,
      accountTrackId: current.accountTrackId,
      taskId: current.id,
      actor,
      action: 'task.review_blocked',
      eventType: 'review_blocked',
      decision: 'blocked',
      reason
    })
    throw err
  }
}
