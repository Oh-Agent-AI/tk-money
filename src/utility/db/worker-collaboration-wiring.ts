/**
 * TK-Money V1.4 R4 AA-08-X — 把已有的 Worker scope / 资源租约 / 产物共享接到真实执行入口。
 *
 * 这里只编排 worker-collaboration.ts 的既有 store API，不新增 schema/迁移：
 * - runTaskExecutor 为已关联 active 工单的 generic_agent run 创建一条
 *   collab_worker_scopes：workspaceDir = 该 run 自己的 dataDir/runs/<runId>，
 *   inputHash 冻结任务输入，budget 来自执行契约；run 结束/失败都用 closeWorkerScope 收口，
 *   它同时释放该 scope 的全部 held 租约。
 * - 有 accountTrackId 的任务在整次执行期间持有 account 资源租约（一个资源同时只能有一个
 *   holder）；领取失败时调用方把任务置为 needs_you 并写明 holder，不调用模型。
 * - 租约在每轮模型调用/动作前续租，并在登记交付前再校验一次：过期被接管后的旧 Worker
 *   不能继续提交产物（fence 语义落到执行路径）。
 * - 验收通过（reviewTask approve / transitionTask -> done）后，把已验收产物共享给
 *   同一工单、同一基线里显式引用它的下游任务；共享记录沿用 shareWorkerArtifact 的
 *   版本/撤销/过期判定，不另立一套验收口径。
 *
 * 不改 workspace-task-authorization / guardrails / 执行契约；协作失败不绕过它们。
 */
import type {
  AgentCostStatus,
  AgentRun,
  AgentTurnUsage,
  AgentUsageCoverage,
  AgentUsageSource,
  Asset,
  Task,
  TaskExecution
} from '../../shared/contracts'
import { readExecutionLimits } from '../../shared/execution'
import {
  WorkerCollaborationError,
  type WorkerLeaseConflict,
  type WorkerResourceLease,
  type WorkerScope,
  type WorkerScopeBudget,
  type WorkerScopeUsage,
  type WorkerScopeUsageMeta
} from '../../shared/worker-collaboration-contracts'
import { worstAgentUsageCoverage } from '../../shared/usage-ledger'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { ensureArtifactBindingSharesForProject } from '../executor/artifact-binding-resolution'
import type { AdeStore } from './store'
import { nowIso, withTransaction } from './store-shared'
import { isUnresolvedStopBlockReason } from '../agent-session/stop-result'
import { hasUnresolvedStopBlockedRun, setAgentRunStopBlock } from './agent-runs'
import { getWorkOrder, getWorkOrderTaskLink } from './work-orders'
import {
  DEFAULT_WORKER_LEASE_TTL_MS,
  blockWorkerScopeLeaseRelease,
  chargeWorkerScopeBudget,
  checkWorkerScopeInputVersion,
  claimWorkerResourceLease,
  closeWorkerScope,
  createWorkerScope,
  getWorkerResourceLease,
  getWorkerScope,
  getWorkerScopeStopBlockReason,
  listStopBlockedWorkerLeases,
  listWorkerScopes,
  reconcileStopBlockedWorkerScope,
  recordWorkerScopeUsage,
  renewWorkerResourceLease,
  shareWorkerArtifact
} from './worker-collaboration'

export const WORKER_COLLABORATION_WIRING_ACTIONS = {
  SCOPE_CREATED: 'worker_collab.scope_created',
  SCOPE_CLOSED: 'worker_collab.scope_closed',
  LEASE_ACQUIRED: 'worker_collab.lease_acquired',
  LEASE_BLOCKED: 'worker_collab.lease_blocked',
  BUDGET_DENIED: 'worker_collab.budget_denied',
  SHARE_CREATED: 'worker_collab.artifact_shared',
  SHARE_BLOCKED: 'worker_collab.artifact_share_blocked',
  SCOPE_STOP_HELD: 'worker_collab.scope_stop_held',
  SCOPE_RECONCILED: 'worker_collab.scope_reconciled',
  TASK_RECONCILED: 'worker_collab.task_reconciled'
} as const

/** 已领取的 scope 与（可选）account 租约；随一次 run 存活。 */
export interface ExecutorWorkerCollaboration {
  scope: WorkerScope
  lease: WorkerResourceLease | null
  leaseTtlMs: number
  /** 已记入 scope usage 的累计值（用于按候选检查点快照做差值扣账）。 */
  chargedUsage: WorkerScopeUsage
}

export type StartExecutorWorkerCollaborationResult =
  | { kind: 'skipped'; reason: string }
  | { kind: 'blocked'; reason: string; holder: WorkerLeaseConflict; scope: WorkerScope }
  | { kind: 'started'; collaboration: ExecutorWorkerCollaboration }

/** 租约已被接管/过期：旧 Worker 不得继续提交结果。 */
export class ExecutorWorkerLeaseLostError extends Error {
  readonly code = 'WORKER_LEASE_LOST'
  constructor(message: string) {
    super(message)
    this.name = 'ExecutorWorkerLeaseLostError'
  }
}

function isoAt(nowMs: number): string {
  return new Date(nowMs).toISOString()
}

function zeroUsage(): WorkerScopeUsage {
  return { costUsd: 0, modelCalls: 0, toolActions: 0, wallClockMs: 0 }
}

export interface BeginExecutorWorkerCollaborationInput {
  task: Task
  run: AgentRun
  /** 该 run 自己的可写目录（runTaskExecutor 的 runWorkDir）；与其他 run 不重叠。 */
  workspaceDir: string
  nowMs?: number
  leaseTtlMs?: number
  /** 本次执行契约的超时上限（作用于 scope.budget.maxWallClockMs）。 */
  timeoutMs?: number | null
}

/** 只有已关联 active 工单、基线一致且走 generic_agent 契约的任务才进入协作 scope。 */
function workerCollaborationSkipReason(store: AdeStore, task: Task): string | null {
  if (!task.execution || !['generic_agent','govuk_source_capture'].includes(task.execution.executorId ?? '')) return 'not_generic_agent'
  const link = getWorkOrderTaskLink(store, task.id)
  if (!link) return 'task_not_linked_to_work_order'
  const order = getWorkOrder(store, link.orderId)
  if (!order || order.projectId !== task.projectId || link.projectId !== task.projectId) return 'work_order_project_mismatch'
  if (order.state !== 'active') return 'work_order_not_active'
  if (order.baselineVersion < 1 || link.baselineVersion !== order.baselineVersion) return 'work_order_baseline_changed'
  return null
}

export function beginExecutorWorkerCollaboration(
  store: AdeStore,
  input: BeginExecutorWorkerCollaborationInput
): StartExecutorWorkerCollaborationResult {
  const { task, run } = input
  const skipReason = workerCollaborationSkipReason(store, task)
  if (skipReason !== null) return { kind: 'skipped', reason: skipReason }
  const link = getWorkOrderTaskLink(store, task.id)!
  const nowMs = input.nowMs ?? Date.now()
  const now = isoAt(nowMs)
  const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS
  if (!Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw new Error('collaboration.leaseTtlMs 必须是正数')
  }
  const limits = readExecutionLimits(task.execution as TaskExecution)
  const budget: WorkerScopeBudget = {
    // Worker 的费用未知：不会按 0 元假扣；费用预算留空，沿用原有未知费用语境。
    maxCostUsd: null,
    maxModelCalls: task.execution?.executorId === 'govuk_source_capture' ? 0 : limits.maxToolTurns,
    maxToolActions: task.execution?.executorId === 'govuk_source_capture' ? 0 : limits.maxActionsPerRun,
    maxWallClockMs: input.timeoutMs ?? null
  }
  const boundRow = store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(task.id) as
    | { assignee_member_id?: string | null }
    | undefined
  const boundMemberId = task.assigneeMemberId ?? (boundRow?.assignee_member_id != null ? String(boundRow.assignee_member_id) : null)
  const scope = createWorkerScope(store, {
    orderId: link.orderId,
    taskId: task.id,
    runId: run.id,
    workerId: boundMemberId ?? 'worker:' + task.agentRole + ':' + run.id,
    workspaceDir: input.workspaceDir,
    budget,
    now
  })
  ensureArtifactBindingSharesForProject(store, task.projectId)
  store.recordActivity({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    taskId: task.id,
    actor: task.agentRole,
    action: WORKER_COLLABORATION_WIRING_ACTIONS.SCOPE_CREATED,
    eventType: 'worker_collab_scope',
    decision: 'allowed',
    reason: '为本次 run 领取独立 Worker scope：' + scope.id,
    metadata: {
      scopeId: scope.id,
      runId: run.id,
      orderId: link.orderId,
      inputVersion: scope.inputVersion,
      inputHash: scope.inputHash,
      baselineVersion: scope.baselineVersion,
      workspaceDir: scope.workspaceDir,
      budget: scope.budget
    }
  })

  const accountId = typeof task.accountTrackId === 'string' ? task.accountTrackId.trim() : ''
  if (!accountId) {
    return {
      kind: 'started',
      collaboration: { scope, lease: null, leaseTtlMs, chargedUsage: zeroUsage() }
    }
  }

  let claim: ReturnType<typeof claimWorkerResourceLease>
  try {
    claim = claimWorkerResourceLease(store, {
      scopeId: scope.id,
      resourceKind: 'account',
      resourceKey: accountId,
      ttlMs: leaseTtlMs,
      now
    })
  } catch (error) {
    // 跨项目账号等硬拒绝：关闭刚创建的 scope，再把原始错误交回执行入口。
    try {
      closeWorkerScope(store, { scopeId: scope.id, status: 'cancelled', now })
    } catch {
      // 清理失败不能掩盖原始拒绝原因
    }
    throw error
  }
  if (!claim.acquired) {
    const holder = claim.holder
    const holderScope = getWorkerScope(store, holder.scopeId)
    const holderTask = holderScope ? store.getTask(holderScope.taskId) : null
    const reason =
      'WORKER_LEASE_BUSY：资源 ' + holder.resourceKind + ':' + holder.resourceKey + ' 的租约当前由 Worker scope ' +
      holder.scopeId + ' 持有（fence ' + holder.fence + '，到期 ' + holder.expiresAt +
      (holderTask ? '，任务「' + holderTask.title + '」' : '') +
      '）。本次没有调用模型；' +
      (holder.releaseBlockedReason
        ? '该租约因停止结果未核实/在途未结算被阻断释放，须人工核实后对账，不能等待过期自动接管。'
        : '租约释放或过期后重新执行即可。')
    closeWorkerScope(store, { scopeId: scope.id, status: 'cancelled', now })
    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: task.accountTrackId,
      taskId: task.id,
      actor: task.agentRole,
      action: WORKER_COLLABORATION_WIRING_ACTIONS.LEASE_BLOCKED,
      eventType: 'worker_collab_lease',
      decision: 'blocked',
      reason,
      metadata: {
        scopeId: scope.id,
        runId: run.id,
        resourceKind: holder.resourceKind,
        resourceKey: holder.resourceKey,
        holder
      }
    })
    return { kind: 'blocked', reason, holder, scope }
  }
  store.recordActivity({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    taskId: task.id,
    actor: task.agentRole,
    action: WORKER_COLLABORATION_WIRING_ACTIONS.LEASE_ACQUIRED,
    eventType: 'worker_collab_lease',
    decision: 'allowed',
    reason: '领取 account 资源租约：' + accountId,
    metadata: {
      scopeId: scope.id,
      leaseId: claim.lease.id,
      resourceKind: claim.lease.resourceKind,
      resourceKey: claim.lease.resourceKey,
      fence: claim.lease.fence,
      expiresAt: claim.lease.expiresAt,
      reused: claim.reused
    }
  })
  return {
    kind: 'started',
    collaboration: { scope, lease: claim.lease, leaseTtlMs, chargedUsage: zeroUsage() }
  }
}

/** 每轮模型调用 / 每个动作前：续租；续不上（过期或被接管）即抛出，旧 Worker 停止。 */
export function renewExecutorWorkerCollaborationLease(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration,
  nowMs: number
): void {
  const stopBlockReason = getWorkerScopeStopBlockReason(store, collaboration.scope.id)
  if (stopBlockReason) {
    throw new ExecutorWorkerLeaseLostError(
      'WORKER_STOP_BLOCKED：Worker scope ' + collaboration.scope.id + ' 处于停止结果未核实/在途未结算阻断状态，拒绝继续执行（' + stopBlockReason + '）'
    )
  }
  if (!collaboration.lease) return
  const result = renewWorkerResourceLease(store, {
    leaseId: collaboration.lease.id,
    leaseToken: collaboration.lease.leaseToken,
    ttlMs: collaboration.leaseTtlMs,
    now: isoAt(nowMs)
  })
  if (!result.renewed) {
    throw new ExecutorWorkerLeaseLostError(
      'WORKER_LEASE_LOST：Worker scope ' + collaboration.scope.id + ' 的 account 租约已过期或被其他 Worker 接管，拒绝继续执行'
    )
  }
  collaboration.lease = result.lease
}

/** 提交产物前的最后一道围栏：必须仍由本 scope 持有且未过期。 */
export function assertExecutorWorkerCollaborationLeaseHeld(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration,
  nowMs: number
): void {
  // 即使该任务没有 account 租约（协作跳过/无 accountTrackId），停止阻断仍必须拒绝旧 Worker 提交交付产物。
  const stopBlockReason = getWorkerScopeStopBlockReason(store, collaboration.scope.id)
  if (stopBlockReason) {
    throw new ExecutorWorkerLeaseLostError(
      'WORKER_STOP_BLOCKED：Worker scope ' + collaboration.scope.id + ' 处于停止结果未核实/在途未结算阻断状态，拒绝登记交付（' + stopBlockReason + '）'
    )
  }
  if (!collaboration.lease) return
  const current = getWorkerResourceLease(store, collaboration.lease.id)
  if (
    !current ||
    current.leaseToken !== collaboration.lease.leaseToken ||
    current.status !== 'held' ||
    Date.parse(current.expiresAt) <= nowMs
  ) {
    throw new ExecutorWorkerLeaseLostError(
      'WORKER_LEASE_LOST：Worker scope ' + collaboration.scope.id + ' 的 account 租约已过期或被其他 Worker 接管，拒绝登记交付'
    )
  }
  collaboration.lease = current
}

/** scope 冻结的输入版本与当前任务输入快照不一致时拒绝继续。 */
export function assertExecutorWorkerCollaborationInputVersion(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration
): void {
  const check = checkWorkerScopeInputVersion(store, collaboration.scope.id)
  if (!check.current) {
    throw new Error(
      'WORKER_INPUT_VERSION_CHANGED：Worker scope ' + collaboration.scope.id + ' 冻结的输入版本 ' +
      collaboration.scope.inputVersion + ' 已与当前任务输入不一致，拒绝继续并登记产物'
    )
  }
}

/**
 * REL-07：检查点快照里的尝试用量 / 口径元数据；未知用 null（不记 0）。
 * - toolCallsUsed/toolActions 为 null 表示内部工具调用未知；
 * - costUsd 为 null 表示成本未知，不当作 0 元已确认；
 * - usageSource=host_request 时 modelCalls 只是宿主请求次数。
 */
export interface ExecutorWorkerUsageUpdate {
  modelCalls?: number
  toolCallsUsed?: number | null
  toolActions?: number | null
  wallClockMs?: number
  costUsd?: number | null
  usageSource?: AgentUsageSource
  usageCoverage?: AgentUsageCoverage
  costStatus?: AgentCostStatus
  hostRequests?: number
  reportedUsage?: AgentTurnUsage | null
}

/** 把检查点快照里的尝试用量按差值记入该 scope 自己的 usage（不与其他 scope 共享）。 */
export function syncExecutorWorkerCollaborationUsage(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration,
  usage: ExecutorWorkerUsageUpdate,
  nowMs: number
): void {
  const numericToolActions =
    typeof usage.toolActions === 'number'
      ? Math.max(0, Math.floor(usage.toolActions))
      : typeof usage.toolCallsUsed === 'number'
        ? Math.max(0, Math.floor(usage.toolCallsUsed))
        : null
  const numericCost =
    typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0
      ? usage.costUsd
      : null
  const next: WorkerScopeUsage = {
    costUsd: numericCost ?? collaboration.chargedUsage.costUsd,
    modelCalls: Math.max(0, Math.floor(usage.modelCalls ?? 0)),
    toolActions: numericToolActions ?? collaboration.chargedUsage.toolActions,
    wallClockMs: Math.max(0, Math.floor(usage.wallClockMs ?? 0))
  }
  const delta: Partial<WorkerScopeUsage> = {}
  for (const key of ['costUsd', 'modelCalls', 'toolActions', 'wallClockMs'] as const) {
    const difference = next[key] - collaboration.chargedUsage[key]
    if (difference > 0) delta[key] = difference
  }
  const current = collaboration.chargedUsage
  const usageMeta: WorkerScopeUsageMeta = {}
  if (usage.usageSource !== undefined && usage.usageSource !== current.usageSource) {
    usageMeta.usageSource = usage.usageSource
  }
  if (usage.usageCoverage !== undefined) {
    const merged = worstAgentUsageCoverage(current.usageCoverage, usage.usageCoverage)
    if (merged !== undefined && merged !== current.usageCoverage) usageMeta.usageCoverage = merged
  }
  if (usage.costStatus !== undefined) {
    if (usage.costStatus !== current.costStatus) usageMeta.costStatus = usage.costStatus
  } else if (usage.costUsd === null && current.costStatus === undefined) {
    usageMeta.costStatus = 'unknown'
  }
  if (usage.hostRequests !== undefined) {
    const wanted = Math.max(0, Math.floor(usage.hostRequests))
    const difference = wanted - (current.hostRequests ?? 0)
    if (difference > 0) usageMeta.hostRequests = difference
  }
  const wantedToolActionsKnown =
    usage.toolCallsUsed === null || usage.toolActions === null
      ? false
      : typeof usage.toolActions === 'number' || typeof usage.toolCallsUsed === 'number'
        ? true
        : undefined
  const mergedToolActionsKnown =
    current.toolActionsKnown === false ? false : wantedToolActionsKnown
  if (
    mergedToolActionsKnown !== undefined &&
    mergedToolActionsKnown !== current.toolActionsKnown
  ) {
    usageMeta.toolActionsKnown = mergedToolActionsKnown
  }
  if (usage.usageSource === 'host_request' && current.modelCallsAreHostRequests !== true) {
    usageMeta.modelCallsAreHostRequests = true
  }
  const hasDelta = Object.keys(delta).length > 0
  const hasMeta = Object.keys(usageMeta).length > 0
  if (!hasDelta && !hasMeta) return
  if (collaboration.scope.status !== 'active') return
  if (!hasDelta) {
    // 只有口径元数据变化（例如内部工具数变为未知）：记事实，不触发预算扣账。
    const recorded = recordWorkerScopeUsage(store, {
      scopeId: collaboration.scope.id,
      usageMeta,
      now: isoAt(nowMs)
    })
    collaboration.scope = recorded
    collaboration.chargedUsage = recorded.usage
    return
  }
  const result = chargeWorkerScopeBudget(store, {
    scopeId: collaboration.scope.id,
    ...delta,
    usageMeta,
    now: isoAt(nowMs)
  })
  if (!result.ok) {
    // 预算拒绝：先把已经发生、但被整单拒掉的用量补记进账本（允许越过上限，避免少记），
    // 再把拒绝抛回执行循环——后续模型调用 / 工具动作 / 交付登记都不会再发生。
    try {
      const reconciled = recordWorkerScopeUsage(store, {
        scopeId: collaboration.scope.id,
        ...delta,
        usageMeta,
        now: isoAt(nowMs)
      })
      collaboration.scope = reconciled
      collaboration.chargedUsage = reconciled.usage
    } catch {
      // 对账补记失败不能掩盖拒绝原因
    }
    store.recordActivity({
      projectId: collaboration.scope.projectId,
      taskId: collaboration.scope.taskId,
      actor: 'worker_collab',
      action: WORKER_COLLABORATION_WIRING_ACTIONS.BUDGET_DENIED,
      eventType: 'worker_collab_budget',
      decision: 'blocked',
      reason: 'Worker scope 预算记账被拒：' + result.limit + ' 已用 ' + result.used + '，请求 ' + result.requested + '；已发生用量已补记，拒绝继续执行',
      metadata: { scopeId: collaboration.scope.id, limit: result.limit, limitValue: result.limitValue, usage, requested: delta, recorded: collaboration.scope.usage }
    })
    throw new Error(`${result.code}：${result.limit} 超出 Worker scope 预算`)
  }
  collaboration.scope = result.scope
  collaboration.chargedUsage = result.scope.usage
}

/** run 结束（成功 completed / 失败或取消 cancelled）：关闭 scope，同时释放它的 held 租约。 */
export function finishExecutorWorkerCollaboration(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration,
  input: { outcome: 'completed' | 'cancelled'; reason?: string; nowMs?: number }
): WorkerScope {
  const now = isoAt(input.nowMs ?? Date.now())
  const closed = closeWorkerScope(store, {
    scopeId: collaboration.scope.id,
    status: input.outcome,
    now
  })
  collaboration.scope = closed
  store.recordActivity({
    projectId: closed.projectId,
    taskId: closed.taskId,
    actor: 'worker_collab',
    action: WORKER_COLLABORATION_WIRING_ACTIONS.SCOPE_CLOSED,
    eventType: 'worker_collab_scope',
    decision: 'allowed',
    reason: 'Worker scope ' + closed.id + ' 收口为 ' + input.outcome + (input.reason ? '：' + input.reason : ''),
    metadata: {
      scopeId: closed.id,
      status: closed.status,
      usage: closed.usage,
      leaseId: collaboration.lease?.id ?? null
    }
  })
  return closed
}

/**
 * 停止未知/在途未结算：不关闭 Worker scope、不释放租约，而是给现有 held 租约加释放阻断。
 * 回执写入活动日志，便于人工对账；该路径不授权任何新操作。
 */
export function holdExecutorWorkerCollaborationForStop(
  store: AdeStore,
  collaboration: ExecutorWorkerCollaboration,
  input: { reason: string; stopDisposition?: 'unconfirmed' | 'in_flight'; nowMs?: number }
): WorkerResourceLease[] {
  const now = isoAt(input.nowMs ?? Date.now())
  let firstError: unknown = null
  if (collaboration.scope.runId) {
    // 停止阻断事实持久化在 AgentRun 上，不依赖可编辑的 Task 状态/文案。
    try {
      setAgentRunStopBlock(store, collaboration.scope.runId, input.reason, now)
    } catch (error) {
      firstError = error
    }
  }
  let held: WorkerResourceLease[] = []
  try {
    held = blockWorkerScopeLeaseRelease(store, {
      scopeId: collaboration.scope.id,
      reason: input.reason,
      now
    })
  } catch (error) {
    if (firstError === null) firstError = error
  }
  if (firstError !== null) throw firstError
  store.recordActivity({
    projectId: collaboration.scope.projectId,
    taskId: collaboration.scope.taskId,
    actor: 'worker_collab',
    action: WORKER_COLLABORATION_WIRING_ACTIONS.SCOPE_STOP_HELD,
    eventType: 'worker_collab_scope',
    decision: 'blocked',
    reason:
      '停止结果未核实/在途未结算：Worker scope ' + collaboration.scope.id + ' 保持 active，阻断 ' + held.length + ' 条资源租约的释放与过期接管',
    metadata: {
      scopeId: collaboration.scope.id,
      runId: collaboration.scope.runId,
      stopDisposition: input.stopDisposition ?? 'unconfirmed',
      leaseIds: held.map((lease) => lease.id),
      reason: input.reason
    }
  })
  return held
}

function clearTaskStopBlockedReasonDirect(store: AdeStore, taskId: string, now: string): void {
  store.db
    .prepare('UPDATE tasks SET blocked_reason = NULL, updated_at = ? WHERE id = ?')
    .run(now, taskId)
}

function releaseBlockedTaskLeases(store: AdeStore, taskId: string, now: string): string[] {
  const blockedIds = listStopBlockedWorkerLeases(store, { taskId }).map((lease) => lease.id)
  for (const leaseId of blockedIds) {
    store.db
      .prepare(
        "UPDATE collab_resource_leases SET status = 'released', released_at = ?, updated_at = ?, release_blocked_reason = NULL, release_blocked_at = NULL WHERE id = ? AND status = 'held'"
      )
      .run(now, now, leaseId)
  }
  return blockedIds
}

/** 人工核实停止后的显式对账入口：释放阻断租约并关闭 scope。 */
export function reconcileStopBlockedExecutorCollaboration(
  store: AdeStore,
  input: { scopeId: string; actor: string; reason: string; nowMs?: number }
): WorkerScope {
  const actor = input.actor.trim()
  const reason = input.reason.trim()
  if (!actor) throw new Error('对账 Worker scope 必须提供 actor')
  if (!reason) throw new Error('对账 Worker scope 必须提供 reason')
  const now = isoAt(input.nowMs ?? Date.now())
  let reconciled: ReturnType<typeof reconcileStopBlockedWorkerScope>
  let taskBlockCleared = false
  let remainingBlockedLeaseIds: string[] = []
  withTransaction(store, () => {
    reconciled = reconcileStopBlockedWorkerScope(store, {
      scopeId: input.scopeId,
      reason,
      now
    })
    // 单 Scope 对账只释放并解除当前 Scope；同一任务下其他尚未核实的阻断租约/Run 保持原状，
    // 仅在任务已无任何未核实阻断时才清除任务级停止文案。
    remainingBlockedLeaseIds = listStopBlockedWorkerLeases(store, {
      taskId: reconciled.scope.taskId
    }).map((lease) => lease.id)
    const stillBlockedRun = hasUnresolvedStopBlockedRun(store, reconciled.scope.taskId)
    const stillBlockedLease = remainingBlockedLeaseIds.length > 0
    const task = store.getTask(reconciled.scope.taskId)
    if (task && isUnresolvedStopBlockReason(task.blockedReason) && !stillBlockedRun && !stillBlockedLease) {
      clearTaskStopBlockedReasonDirect(store, task.id, now)
      taskBlockCleared = true
    }
  })
  store.recordActivity({
    projectId: reconciled!.scope.projectId,
    taskId: reconciled!.scope.taskId,
    actor,
    action: WORKER_COLLABORATION_WIRING_ACTIONS.SCOPE_RECONCILED,
    eventType: 'worker_collab_scope',
    decision: 'allowed',
    reason: '人工对账确认停止并释放 Worker scope ' + reconciled!.scope.id + ' 的租约：' + reason,
    metadata: {
      scopeId: reconciled!.scope.id,
      runId: reconciled!.scope.runId,
      releasedLeaseIds: reconciled!.releasedLeaseIds,
      blockedLeaseIds: reconciled!.blockedLeaseIds,
      remainingBlockedLeaseIds,
      taskBlockCleared,
      reason
    }
  })
  return reconciled!.scope
}

/**
 * 无阻断租约任务（协作跳过/非 generic_agent/未关联 active 工单/无 accountTrackId）的人工对账入口：
 * 先严格确认任务确有未核实停止阻断（否则拒绝未核实对账），再关闭仍处于停止阻断的 scope、
 * 释放剩余阻断租约并清除 AgentRun 上持久化的停止阻断事实，最后允许人工重新派工。
 */
export function reconcileStopBlockedTask(
  store: AdeStore,
  input: { taskId: string; actor: string; reason: string; nowMs?: number }
): Task {
  const actor = input.actor.trim()
  const reason = input.reason.trim()
  if (!actor) throw new Error('对账任务必须提供 actor')
  if (!reason) throw new Error('对账任务必须提供 reason')
  const now = isoAt(input.nowMs ?? Date.now())
  return withTransaction(store, () => {
    const task = store.getTask(input.taskId)
    if (!task) throw new Error('任务不存在: ' + input.taskId)
    const blockedRun = hasUnresolvedStopBlockedRun(store, task.id)
    const blockedTaskReason = isUnresolvedStopBlockReason(task.blockedReason)
    const blockedLeases = listStopBlockedWorkerLeases(store, { taskId: task.id })
    if (!blockedRun && !blockedTaskReason && blockedLeases.length === 0) {
      throw new Error('STOP_RECONCILIATION_REQUIRED：任务不存在未核实的停止阻断，拒绝对账: ' + task.id)
    }
    const reconciledScopeIds: string[] = []
    for (const scope of listWorkerScopes(store, { taskId: task.id, status: 'active' })) {
      if (!getWorkerScopeStopBlockReason(store, scope.id)) continue
      reconcileStopBlockedWorkerScope(store, { scopeId: scope.id, reason, now })
      reconciledScopeIds.push(scope.id)
    }
    const releasedLeaseIds = releaseBlockedTaskLeases(store, task.id, now)
    store.db
      .prepare('UPDATE agent_runs SET stop_blocked_reason = NULL, stop_blocked_at = NULL WHERE task_id = ? AND stop_blocked_reason IS NOT NULL')
      .run(task.id)
    let taskBlockCleared = false
    if (isUnresolvedStopBlockReason(store.getTask(task.id)?.blockedReason)) {
      clearTaskStopBlockedReasonDirect(store, task.id, now)
      taskBlockCleared = true
    }
    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: task.accountTrackId,
      taskId: task.id,
      actor,
      action: WORKER_COLLABORATION_WIRING_ACTIONS.TASK_RECONCILED,
      eventType: 'worker_collab_task',
      decision: 'allowed',
      reason: '人工对账确认停止并解除任务停止阻断：' + reason,
      metadata: {
        reconciledScopeIds,
        releasedLeaseIds,
        taskBlockCleared,
        reason
      }
    })
    return store.getTask(task.id)!
  })
}

export interface AcceptedArtifactShareOutcome {
  artifactId: string
  targetTaskId: string
  shareId: string | null
  created: boolean
  reason: string | null
}

function downstreamReferencesArtifactSeries(
  store: AdeStore,
  candidate: Task,
  sourceTask: Task,
  asset: Asset
): boolean {
  const references = [...(candidate.execution?.inputArtifactIds ?? [])]
  if (references.length === 0 && candidate.parentTaskId === sourceTask.id) {
    if (sourceTask.targetArtifactId) references.push(sourceTask.targetArtifactId)
  }
  let assetOutputKey: string | null = null
  try {
    const metadata = JSON.parse(asset.metadataJson || '{}') as { outputKey?: unknown }
    assetOutputKey = typeof metadata.outputKey === 'string' ? metadata.outputKey : null
  } catch {
    assetOutputKey = null
  }
  if ((candidate.execution?.artifactBindings ?? []).some((binding) =>
    binding.upstreamTaskId === sourceTask.id && binding.outputKey === assetOutputKey
  )) {
    references.push(asset.id)
  }
  if (references.includes(asset.id)) return true
  // 下游显式引用的是同系列的旧版本时，新版本验收后继续共享到同一目标。
  const label = typeof asset.outputLabel === 'string' ? asset.outputLabel.trim() : ''
  for (const referencedId of references) {
    const referenced = store.getAsset(referencedId)
    if (!referenced || referenced.projectId !== asset.projectId || referenced.taskId !== asset.taskId) continue
    const referencedLabel = typeof referenced.outputLabel === 'string' ? referenced.outputLabel.trim() : ''
    if (label ? referencedLabel === label : referenced.id === asset.id) return true
  }
  return false
}

/**
 * 验收通过后，把来源任务当前可共享（已验收）的产物，共享给同一工单、同一基线里
 * 显式引用它的下游任务。目标必须同项目、同工单、同基线，且不是来源任务；
 * 具体拒绝口径全部复用 shareWorkerArtifact。这里是尽力而为的副作用：
 * 单个共享失败只记 activity，不影响已经成立的验收。
 */
export function shareAcceptedTaskArtifactsWithDownstream(
  store: AdeStore,
  taskId: string,
  options: { now?: string } = {}
): AcceptedArtifactShareOutcome[] {
  const task = store.getTask(taskId)
  if (!task || task.status !== 'done') return []
  const link = getWorkOrderTaskLink(store, task.id)
  if (!link) return []
  const order = getWorkOrder(store, link.orderId)
  if (!order) return []
  const now = options.now ?? nowIso()
  const scopes = listWorkerScopes(store, { taskId: task.id, projectId: task.projectId })
  const outcomes: AcceptedArtifactShareOutcome[] = []
  const candidates = store.listTasks(task.projectId)
  for (const asset of store.listTaskArtifacts(task.id)) {
    if (asset.taskId !== task.id || asset.projectId !== task.projectId) continue
    if (acceptedArtifactRejectionReason(store, task.projectId, asset) !== null) continue
    const sourceScope = [...scopes]
      .reverse()
      .find((scope) => scope.status !== 'cancelled' && (asset.runId === null || scope.runId === asset.runId))
    if (!sourceScope) continue
    for (const candidate of candidates) {
      if (candidate.id === task.id) continue
      const candidateLink = getWorkOrderTaskLink(store, candidate.id)
      if (!candidateLink || candidateLink.orderId !== link.orderId) continue
      if (candidateLink.baselineVersion !== link.baselineVersion) continue
      if (!downstreamReferencesArtifactSeries(store, candidate, task, asset)) continue
      try {
        const shared = shareWorkerArtifact(store, {
          sourceScopeId: sourceScope.id,
          artifactId: asset.id,
          targetTaskId: candidate.id,
          now
        })
        outcomes.push({
          artifactId: asset.id,
          targetTaskId: candidate.id,
          shareId: shared.share.id,
          created: shared.created,
          reason: null
        })
        if (shared.created) {
          store.recordActivity({
            projectId: task.projectId,
            taskId: task.id,
            actor: 'worker_collab',
            action: WORKER_COLLABORATION_WIRING_ACTIONS.SHARE_CREATED,
            eventType: 'worker_collab_share',
            decision: 'allowed',
            reason: `已将验收产物（v${asset.versionNo}）共享给下游任务「${candidate.title}」`,
            metadata: {
              shareId: shared.share.id,
              sourceScopeId: sourceScope.id,
              sourceTaskId: task.id,
              targetTaskId: candidate.id,
              artifactId: asset.id,
              artifactVersionNo: shared.share.artifactVersionNo,
              artifactSha256: shared.share.artifactSha256
            }
          })
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        outcomes.push({ artifactId: asset.id, targetTaskId: candidate.id, shareId: null, created: false, reason })
        store.recordActivity({
          projectId: task.projectId,
          taskId: task.id,
          actor: 'worker_collab',
          action: WORKER_COLLABORATION_WIRING_ACTIONS.SHARE_BLOCKED,
          eventType: 'worker_collab_share',
          decision: 'blocked',
          reason,
          metadata: {
            artifactId: asset.id,
            targetTaskId: candidate.id,
            code: error instanceof WorkerCollaborationError ? error.code : null
          }
        })
      }
    }
  }
  return outcomes
}
