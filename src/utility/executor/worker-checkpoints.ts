/**
 * TK-Money V1.4 R4 AA-05-W：Worker（generic_agent 推理 / 受控工作区）执行路径的
 * 长程检查点适配层。
 *
 * 范围：
 * - 把 run_checkpoints 的 scope='worker_workspace' 接到 generic_agent 的真实执行路径：
 *   由 runWorkspaceAgent 在轮次结束、预算耗尽、可恢复失败、中断/超时等节点给出快照，
 *   由 generic_agent 计算输入版本 / 权限指纹 / 配置指纹并写入检查点。
 * - 提供唯一的续跑判定入口 prepareWorkerCheckpointResume：先走
 *   evaluateRunCheckpointResume，再原子领取检查点租约（leaseVersion 围栏）。
 * - AA-05-R：runTaskExecutor({ resumeFromCheckpointId }) 真实调用 prepare→claim→
 *   beginResumedWorkerWorkspaceAttempt→execute→finish；草稿与输入读取范围从检查点
 *   证据重建。仍不能宣称 AT-27 / AT-51 已通过（没有真实供应商回执 / 72h 演练）。
 *
 * 费用：generic_agent 的模型费用目前只记录为 unknown（null），绝不按 0 处理。
 * Worker 路径本轮没有新的付费外部动作，externalRequests 默认空；调用方仍可写入
 * 外部请求，闸门会按 evaluateRunCheckpointResume 的规则在回执未知时阻断。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AgentCostStatus,
  AgentTurnUsage,
  AgentUsageCoverage,
  AgentUsageSource,
  OutputSpec,
  RuntimeBinding,
  TaskExecution
} from '../../shared/contracts'
import { readExecutionLimits } from '../../shared/execution'
import { worstAgentUsageCoverage } from '../../shared/usage-ledger'
import { workspaceOperationsForContract } from '../../shared/workspace-task-authorization'
import type { AdeStore } from '../db/store'
import {
  checkpointContentHash,
  claimRunCheckpointLease,
  EMPTY_RUN_CHECKPOINT_USAGE,
  evaluateRunCheckpointResume,
  finishRunCheckpoint,
  getLatestRunCheckpoint,
  getRunCheckpoint,
  normalizeRunCheckpointUsage,
  saveRunCheckpoint,
  updateRunCheckpointStatus,
  type RunCheckpoint,
  type RunCheckpointBudget,
  type RunCheckpointExternalReceipt,
  type RunCheckpointExternalRequest,
  type RunCheckpointLease,
  type RunCheckpointPendingAction,
  type RunCheckpointRemaining,
  type RunCheckpointResumeBlockCode,
  type RunCheckpointStatus,
  type RunCheckpointUsage
} from '../db/run-checkpoints'
import type { InputArtifactDescriptor, WorkspaceInputReadRange } from './artifact-input'

/** 同一条 Worker 逻辑线：项目 + 任务。新的尝试（新的 run）仍沿用同一 scopeKey。 */
export function workerCheckpointScopeKey(projectId: string, taskId: string): string {
  return `worker:${projectId}:${taskId}`
}

/**
 * 权限/策略指纹：只取与续跑资格相关、跨 run 稳定的授权事实。
 * 不包含 runId / workspaceRoot（每次 run 会变），也不包含 workspaceRoot 绝对路径。
 * 覆盖：授权版本、工具操作集合、输出键、输入产物 ID、可选附件开关、限额、
 * 浏览器研究 origin、角色审计标签。
 */
export function workerCheckpointPolicyFingerprint(execution: TaskExecution, browserAvailable: boolean): string {
  const limits = readExecutionLimits(execution)
  const browserInteractionTest = execution.browserResearch?.allowInteractionTest === true
  const operations = [...workspaceOperationsForContract({
    outputs: execution.expectedOutputs,
    browserAvailable,
    browserInteractionAvailable: browserAvailable && browserInteractionTest
  })].sort()
  const origins = execution.browserResearch?.allowedOrigins ?? []
  return checkpointContentHash({
    authorizationVersion: 1,
    operations,
    outputKeys: execution.expectedOutputs.map(({ key }) => key).sort(),
    inputArtifactIds: [...execution.inputArtifactIds].sort(),
    allowOptionalAttachments: execution.allowOptionalAttachments === true,
    limits: {
      maxToolTurns: limits.maxToolTurns,
      maxActionsPerTurn: limits.maxActionsPerTurn,
      maxActionsPerRun: limits.maxActionsPerRun
    },
    browserOrigins: [...origins].sort(),
    browserInteractionTest,
    runtimeMode: execution.runtimeMode ?? null
  })
}

/**
 * 配置指纹：Runtime 绑定（Runtime/模型/effort）与 runtimeMode。
 * 换 Runtime 或模型后不能沿用旧检查点。
 */
export function workerCheckpointConfigFingerprint(
  binding: Pick<RuntimeBinding, 'runtimeId' | 'modelOverride' | 'effort'>,
  execution: Pick<TaskExecution, 'runtimeMode'>
): string {
  return checkpointContentHash({
    executor: 'generic_agent',
    runtimeId: binding.runtimeId,
    modelOverride: binding.modelOverride ?? null,
    effort: binding.effort ?? null,
    runtimeMode: execution.runtimeMode ?? null
  })
}

/**
 * 原授权总额度 = 本次执行契约里的工作区限额（轮次 / 总工具动作）+ 运行超时。
 * Worker 没有 Manager 的模型调用次数与费用授权，因此 maxModelCalls / maxToolActions
 * 保持 null，避免 Manager 的闸门用不存在的额度去判断 Worker。
 */
export function workerCheckpointBudgetFromExecution(
  execution: TaskExecution,
  timeoutMs: number | null
): RunCheckpointBudget {
  const limits = readExecutionLimits(execution)
  return {
    maxToolTurns: limits.maxToolTurns,
    maxActionsPerRun: limits.maxActionsPerRun,
    maxWallClockMs: timeoutMs,
    maxModelCalls: null,
    maxToolActions: null,
    maxCostUsd: 0
  }
}

/** 单次尝试内的用量计数（从本次 run 开始计）。costUsd 缺省表示未知，必须落为 null。 */
export interface WorkerWorkspaceAttemptUsage {
  /** usageSource=host_request 时等于宿主发起请求次数，不是底层模型调用次数 */
  modelCalls: number
  turnsUsed: number
  /** null 表示内部工具调用未知（host_request 不冒充 0 次） */
  toolCallsUsed: number | null
  wallClockMs: number
  /** 未传时视为未知（null），绝不按 0 */
  costUsd?: number | null
  reservedCostUsd?: number
  /** 工具动作数；未传时等于 toolCallsUsed。null 表示未知。 */
  toolActions?: number | null
  /** REL-07 账本口径 */
  usageSource?: AgentUsageSource
  usageCoverage?: AgentUsageCoverage
  costStatus?: AgentCostStatus
  hostRequests?: number
  reportedUsage?: AgentTurnUsage | null
}

/** 把一次尝试的计数换算成检查点用量；未知费用保持 null。 */
export function workerAttemptUsage(attempt: WorkerWorkspaceAttemptUsage): RunCheckpointUsage {
  return normalizeRunCheckpointUsage({
    modelCalls: attempt.modelCalls,
    toolActions: attempt.toolActions === undefined ? attempt.toolCallsUsed : attempt.toolActions,
    turnsUsed: attempt.turnsUsed,
    toolCallsUsed: attempt.toolCallsUsed,
    // undefined 不是「明确的 0」：这里显式保留未知
    costUsd: attempt.costUsd === undefined ? null : attempt.costUsd,
    reservedCostUsd: attempt.reservedCostUsd ?? 0,
    wallClockMs: attempt.wallClockMs,
    ...(attempt.usageSource !== undefined ? { usageSource: attempt.usageSource } : {}),
    ...(attempt.usageCoverage !== undefined ? { usageCoverage: attempt.usageCoverage } : {}),
    ...(attempt.costStatus !== undefined ? { costStatus: attempt.costStatus } : {}),
    ...(attempt.hostRequests !== undefined ? { hostRequests: attempt.hostRequests } : {}),
    ...(attempt.reportedUsage !== undefined ? { reportedUsage: attempt.reportedUsage } : {})
  })
}

function sumOrUnknown(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : left + right
}

/**
 * 跨尝试累加用量：prior 是上一检查点已确认的累计，attempt 是本次尝试从 0 开始的计数。
 * 任一侧费用未知，累计就保持 null；内部工具数未知（null）也保持 null，不记 0。
 * 重试、新尝试都不重置累计。
 */
export function addWorkerAttemptUsage(
  prior: RunCheckpointUsage | null | undefined,
  attempt: WorkerWorkspaceAttemptUsage
): RunCheckpointUsage {
  const base = normalizeRunCheckpointUsage(prior ?? EMPTY_RUN_CHECKPOINT_USAGE)
  const current = workerAttemptUsage(attempt)
  const costUsd =
    base.costUsd === null || current.costUsd === null ? null : base.costUsd + current.costUsd
  const costStatus: AgentCostStatus | undefined =
    base.costStatus === 'unknown' || current.costStatus === 'unknown' || costUsd === null
      ? 'unknown'
      : current.costStatus ?? base.costStatus
  const usageCoverage = worstAgentUsageCoverage(base.usageCoverage, current.usageCoverage)
  const hostRequests =
    base.hostRequests !== undefined || current.hostRequests !== undefined
      ? (base.hostRequests ?? 0) + (current.hostRequests ?? 0)
      : undefined
  const reportedUsage =
    current.reportedUsage !== undefined ? current.reportedUsage : base.reportedUsage
  return normalizeRunCheckpointUsage({
    ...base,
    modelCalls: base.modelCalls + current.modelCalls,
    toolActions: sumOrUnknown(base.toolActions, current.toolActions),
    turnsUsed: base.turnsUsed + current.turnsUsed,
    toolCallsUsed: sumOrUnknown(base.toolCallsUsed, current.toolCallsUsed),
    costUsd,
    reservedCostUsd: base.reservedCostUsd + current.reservedCostUsd,
    wallClockMs: base.wallClockMs + current.wallClockMs,
    ...(current.usageSource ?? base.usageSource
      ? { usageSource: current.usageSource ?? base.usageSource }
      : {}),
    ...(usageCoverage ? { usageCoverage } : {}),
    ...(costStatus ? { costStatus } : {}),
    ...(hostRequests !== undefined ? { hostRequests } : {}),
    ...(reportedUsage !== undefined ? { reportedUsage } : {})
  })
}

export type WorkerWorkspaceCheckpointStopKind =
  | 'turn_completed'
  | 'deliveries_ready'
  | 'model_call_inflight'
  | 'budget_exhausted'
  | 'recoverable_failure'
  | 'cancelled'
  | 'timeout'
  | 'failed'
  | 'completed'

/** runWorkspaceAgent 在每个轮次 / 终止节点交给 generic_agent 的快照。 */
export interface WorkerWorkspaceCheckpointSnapshot {
  stopKind: WorkerWorkspaceCheckpointStopKind
  status: RunCheckpointStatus
  turn: number
  /** 本次尝试从 0 开始的用量 */
  usage: WorkerWorkspaceAttemptUsage
  /** 宿主已确认落盘（sha256 / size / version）的交付草稿或已登记产物 */
  acceptedOutputs?: unknown[]
  externalRequests?: RunCheckpointExternalRequest[]
  pendingActions?: RunCheckpointPendingAction[]
  progressEvidence?: string[]
  nextAction?: string | null
  reason?: string | null
  errorCode?: string | null
}

/** 一条 Worker 逻辑线（任务）在一次尝试里的检查点上下文。 */
export interface WorkerWorkspaceCheckpointContext {
  projectId: string
  taskId: string
  runId: string
  inputVersion: string
  policyFingerprint: string
  configFingerprint: string
  budget: RunCheckpointBudget
  scopeKey?: string
  /** 上一检查点已确认的累计用量（新尝试时由 prepareWorkerCheckpointResume 给出） */
  priorUsage?: RunCheckpointUsage | null
  priorProgressEvidence?: string[]
  priorAcceptedOutputs?: unknown[]
  priorExternalRequests?: RunCheckpointExternalRequest[]
  /** AA-05-R：续跑 attempt 继承的租约；有 lease 时每次保存都按 lease_version 围栏。 */
  lease?: RunCheckpointLease
}

function mergeWorkerExternalRequests(
  prior: readonly RunCheckpointExternalRequest[],
  next: readonly RunCheckpointExternalRequest[]
): RunCheckpointExternalRequest[] {
  const byId = new Map<string, RunCheckpointExternalRequest>()
  for (const request of prior) byId.set(request.requestId, { ...request })
  for (const request of next) byId.set(request.requestId, { ...request })
  return [...byId.values()]
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 合并 acceptedOutputs：draft 快照按 key 覆盖旧草稿（不重复堆积）；成功收口时
 * 的 asset 快照取代旧草稿；空快照沿用旧值（例如手工保存的中间快照）。
 */
function mergeWorkerAcceptedOutputs(prior: readonly unknown[], next: readonly unknown[]): unknown[] {
  if (next.some((entry) => isRecord(entry) && entry.type === 'worker_workspace_asset')) {
    return [...next]
  }
  const nextDrafts = next.filter((entry) => isRecord(entry) && entry.type === 'worker_workspace_draft')
  if (nextDrafts.length === 0) return [...prior]
  const replacedKeys = new Set(nextDrafts.map((entry) => String((entry as Record<string, unknown>).key)))
  return [
    ...prior.filter((entry) =>
      !(isRecord(entry) && entry.type === 'worker_workspace_draft' && replacedKeys.has(String(entry.key)))
    ),
    ...next
  ]
}

/**
 * 写入（或按幂等键更新）一次 Worker 尝试的检查点。
 * - attemptKey = runId：同一 run 的多次快照只更新同一行，不新增 seq、不重复累计。
 * - 新 run 才能得到 seq + 1。
 * - priorUsage / priorProgressEvidence / priorAcceptedOutputs / priorExternalRequests 由调用方
 *   从上一次检查点的闸门结果带入，使跨尝试的用量与凭证连续。
 */
export function saveWorkerWorkspaceCheckpoint(
  store: AdeStore,
  context: WorkerWorkspaceCheckpointContext,
  snapshot: WorkerWorkspaceCheckpointSnapshot
): { checkpoint: RunCheckpoint; created: boolean } {
  const usage = addWorkerAttemptUsage(context.priorUsage, snapshot.usage)
  const progressEvidence = uniqueStrings([
    ...(context.priorProgressEvidence ?? []),
    ...(snapshot.progressEvidence ?? [])
  ])
  const acceptedOutputs = mergeWorkerAcceptedOutputs(
    context.priorAcceptedOutputs ?? [],
    snapshot.acceptedOutputs ?? []
  )
  const externalRequests = mergeWorkerExternalRequests(
    context.priorExternalRequests ?? [],
    snapshot.externalRequests ?? []
  )
  return saveRunCheckpoint(store, {
    projectId: context.projectId,
    taskId: context.taskId,
    runId: context.runId,
    scope: 'worker_workspace',
    scopeKey: context.scopeKey ?? workerCheckpointScopeKey(context.projectId, context.taskId),
    attemptKey: context.runId,
    status: snapshot.status,
    inputVersion: context.inputVersion,
    baselineVersion: null,
    acceptedOutputs,
    usage,
    budget: context.budget,
    externalRequests,
    pendingActions: snapshot.pendingActions ?? [],
    nextAction: snapshot.nextAction ?? null,
    progressEvidence,
    policyFingerprint: context.policyFingerprint,
    configFingerprint: context.configFingerprint,
    reason: snapshot.reason ?? null,
    ...(context.lease
      ? {
          lease: {
            owner: context.lease.leaseOwner,
            version: context.lease.leaseVersion,
            expiresAt: context.lease.leaseExpiresAt
          },
          leaseFence: { owner: context.lease.leaseOwner, version: context.lease.leaseVersion }
        }
      : {})
  })
}

export function getLatestWorkerCheckpoint(
  store: AdeStore,
  projectId: string,
  taskId: string
): RunCheckpoint | null {
  return getLatestRunCheckpoint(store, 'worker_workspace', workerCheckpointScopeKey(projectId, taskId))
}

/** 下一尝试可用的额度上界：原授权剩余（与检查点预算取小已经在 evaluate 内完成）。 */
export interface WorkerCheckpointAttemptLimits {
  maxModelCalls: number | null
  maxToolTurns: number | null
  maxActionsPerRun: number | null
  maxWallClockMs: number | null
}

export function workerCheckpointAttemptLimits(
  remaining: RunCheckpointRemaining,
  budget: RunCheckpointBudget
): WorkerCheckpointAttemptLimits {
  return {
    maxModelCalls: remaining.modelCalls,
    maxToolTurns: remaining.toolTurns ?? budget.maxToolTurns ?? null,
    maxActionsPerRun: remaining.actionsPerRun ?? budget.maxActionsPerRun ?? null,
    maxWallClockMs: remaining.wallClockMs
  }
}

export type WorkerCheckpointResumeBlockCode =
  | RunCheckpointResumeBlockCode
  | 'NO_CHECKPOINT'
  | 'RESUME_STATE_UNAVAILABLE'

/** 真实续跑入口在闸门阻断时抛出的类型化错误；此时不得创建新的 AgentRun。 */
export class WorkerCheckpointResumeBlockedError extends Error {
  readonly code: WorkerCheckpointResumeBlockCode
  readonly checkpointId: string | null
  constructor(block: { code: WorkerCheckpointResumeBlockCode; reason: string; checkpointId?: string | null }) {
    super(`${block.code}: ${block.reason}`)
    this.name = 'WorkerCheckpointResumeBlockedError'
    this.code = block.code
    this.checkpointId = block.checkpointId ?? null
  }
}

export interface PrepareWorkerCheckpointResumeOptions {
  projectId: string
  taskId: string
  nowMs: number
  /** 领取检查点租约的 owner（例如新的 attempt id） */
  owner: string
  leaseMs: number
  /** 当前输入版本 / 权限指纹 / 配置指纹（必填由调用方给出当前值） */
  inputVersion?: string | null
  baselineVersion?: string | null
  policyFingerprint?: string | null
  configFingerprint?: string | null
  /** 当前原授权总额度；省略时沿用检查点保存的 budget */
  budget?: RunCheckpointBudget
  newProgress?: string[]
  externalReceipts?: RunCheckpointExternalReceipt[]
  reconciledCostUsd?: number
  checkpointId?: string
}

export type WorkerCheckpointResumePreparation =
  | {
      allowed: true
      checkpoint: RunCheckpoint
      lease: RunCheckpointLease
      usage: RunCheckpointUsage
      budget: RunCheckpointBudget
      remaining: RunCheckpointRemaining
      externalRequests: RunCheckpointExternalRequest[]
      progressEvidence: string[]
      attemptLimits: WorkerCheckpointAttemptLimits
    }
  | {
      allowed: false
      code: WorkerCheckpointResumeBlockCode
      reason: string
      checkpoint: RunCheckpoint | null
    }

/**
 * Worker 续跑的唯一闸门入口：evaluateRunCheckpointResume 决定能否续跑，
 * 只有 allowed 才用 expectedLeaseVersion 原子领取检查点租约。
 * 被阻断时把仍可续跑状态的检查点标为 waiting（租约仍被占用时不动）。
 *
 * 注意：本函数不启动任何执行、不调用模型、不重放工具；调用方拿到 lease 后必须
 * 重新对照 attemptLimits 建新尝试，并在旧租约被接管后依赖 leaseVersion 围栏拒绝迟到回写。
 */
export function prepareWorkerCheckpointResume(
  store: AdeStore,
  options: PrepareWorkerCheckpointResumeOptions
): WorkerCheckpointResumePreparation {
  const checkpoint = options.checkpointId
    ? getRunCheckpoint(store, options.checkpointId)
    : getLatestWorkerCheckpoint(store, options.projectId, options.taskId)
  if (!checkpoint) {
    return {
      allowed: false,
      code: 'NO_CHECKPOINT',
      reason: '该任务没有可续跑的 Worker 工作区检查点',
      checkpoint: null
    }
  }
  if (
    checkpoint.scope !== 'worker_workspace' ||
    checkpoint.projectId !== options.projectId ||
    checkpoint.taskId !== options.taskId
  ) {
    return {
      allowed: false,
      code: 'NOT_RESUMABLE',
      reason: '检查点不属于该项目的这个 Worker 工作区任务',
      checkpoint
    }
  }
  const decision = evaluateRunCheckpointResume(checkpoint, {
    nowMs: options.nowMs,
    ...(options.inputVersion !== undefined ? { inputVersion: options.inputVersion } : {}),
    ...(options.baselineVersion !== undefined ? { baselineVersion: options.baselineVersion } : {}),
    ...(options.policyFingerprint !== undefined ? { policyFingerprint: options.policyFingerprint } : {}),
    ...(options.configFingerprint !== undefined ? { configFingerprint: options.configFingerprint } : {}),
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    ...(options.newProgress !== undefined ? { newProgress: options.newProgress } : {}),
    ...(options.externalReceipts !== undefined ? { externalReceipts: options.externalReceipts } : {}),
    ...(options.reconciledCostUsd !== undefined ? { reconciledCostUsd: options.reconciledCostUsd } : {})
  })
  if (!decision.allowed) {
    if (
      (checkpoint.status === 'active' || checkpoint.status === 'waiting') &&
      decision.code !== 'LEASE_HELD' &&
      decision.code !== 'LEASE_VERSION_CHANGED'
    ) {
      updateRunCheckpointStatus(store, checkpoint.id, 'waiting', {
        reason: `${decision.code}: ${decision.reason}`,
        nowMs: options.nowMs
      })
    }
    return {
      allowed: false,
      code: decision.code,
      reason: decision.reason,
      checkpoint: getRunCheckpoint(store, checkpoint.id) ?? checkpoint
    }
  }
  const claimed = claimRunCheckpointLease(store, checkpoint.id, {
    owner: options.owner,
    nowMs: options.nowMs,
    leaseMs: options.leaseMs,
    expectedLeaseVersion: checkpoint.leaseVersion
  })
  if (!claimed.ok) {
    return {
      allowed: false,
      code: claimed.code === 'NOT_FOUND' ? 'NO_CHECKPOINT' : claimed.code,
      reason: '检查点租约不可用：' + claimed.code,
      checkpoint: claimed.checkpoint
    }
  }
  return {
    allowed: true,
    checkpoint: claimed.checkpoint,
    lease: claimed.lease,
    usage: decision.usage,
    budget: decision.budget,
    remaining: decision.remaining,
    externalRequests: decision.externalRequests,
    progressEvidence: decision.progressEvidence,
    attemptLimits: workerCheckpointAttemptLimits(decision.remaining, decision.budget)
  }
}

/** 续跑被放行后，用同一个闸门结果构造新尝试的检查点上下文（累计用量不重置）。 */
export function workerCheckpointContextFromResume(input: {
  projectId: string
  taskId: string
  runId: string
  inputVersion: string
  policyFingerprint: string
  configFingerprint: string
  budget: RunCheckpointBudget
  resume: Extract<WorkerCheckpointResumePreparation, { allowed: true }>
}): WorkerWorkspaceCheckpointContext {
  return {
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    inputVersion: input.inputVersion,
    policyFingerprint: input.policyFingerprint,
    configFingerprint: input.configFingerprint,
    budget: input.budget,
    priorUsage: input.resume.usage,
    priorProgressEvidence: input.resume.progressEvidence,
    priorAcceptedOutputs: input.resume.checkpoint.acceptedOutputs,
    priorExternalRequests: input.resume.externalRequests
  }
}

export type WorkerCheckpointAttemptBudgetInput = {
  maxToolTurns?: number
  maxActionsPerRun?: number
  maxWallClockMs?: number
}

/** 只续自己持有、版本未变的检查点行；每次尝试开始前 / 每轮前调用（围栏检查）。 */
export class WorkerCheckpointLeaseLostError extends Error {
  readonly code = 'LEASE_VERSION_CHANGED'
  constructor(message = '检查点租约已失效（leaseVersion 已变），本次尝试不得继续写入') {
    super(message)
    this.name = 'WorkerCheckpointLeaseLostError'
  }
}

export function assertWorkerCheckpointLease(store: AdeStore, lease: RunCheckpointLease): void {
  const current = getRunCheckpoint(store, lease.checkpointId)
  if (!current || current.leaseOwner !== lease.leaseOwner || current.leaseVersion !== lease.leaseVersion) {
    throw new WorkerCheckpointLeaseLostError()
  }
}

/**
 * 续跑闸门通过并领取旧检查点租约后，为新 attempt 建一行带同一 leaseVersion 的
 * active 检查点，并把旧行标为 superseded。返回的 lease.checkpointId 指向新行；
 * 之后的每次 saveWorkerWorkspaceCheckpoint 都以 lease_owner / lease_version 为围栏。
 */
export function beginResumedWorkerWorkspaceAttempt(
  store: AdeStore,
  input: {
    context: WorkerWorkspaceCheckpointContext
    checkpoint: RunCheckpoint
    lease: RunCheckpointLease
  }
): { checkpoint: RunCheckpoint; lease: RunCheckpointLease } {
  const { context, checkpoint, lease } = input
  const saved = saveRunCheckpoint(store, {
    projectId: context.projectId,
    taskId: context.taskId,
    runId: context.runId,
    scope: 'worker_workspace',
    scopeKey: context.scopeKey ?? workerCheckpointScopeKey(context.projectId, context.taskId),
    attemptKey: context.runId,
    status: 'active',
    inputVersion: context.inputVersion,
    baselineVersion: null,
    acceptedOutputs: context.priorAcceptedOutputs ?? checkpoint.acceptedOutputs,
    usage: context.priorUsage ?? checkpoint.usage,
    budget: context.budget,
    externalRequests: context.priorExternalRequests ?? checkpoint.externalRequests,
    pendingActions: checkpoint.pendingActions,
    nextAction: checkpoint.nextAction ?? '从检查点继续 Worker 执行',
    progressEvidence: context.priorProgressEvidence ?? checkpoint.progressEvidence,
    policyFingerprint: context.policyFingerprint,
    configFingerprint: context.configFingerprint,
    reason: `续跑闸门通过，从检查点 ${checkpoint.id}（seq ${checkpoint.seq}）接续新尝试`,
    lease: {
      owner: lease.leaseOwner,
      version: lease.leaseVersion,
      expiresAt: lease.leaseExpiresAt
    }
  })
  if (!saved.created) {
    throw new Error(`续跑新尝试的检查点 attemptKey ${context.runId} 已存在，拒绝覆盖`)
  }
  const superseded = finishRunCheckpoint(store, lease, 'superseded', {
    reason: `已由新尝试检查点 ${saved.checkpoint.id} 接续`
  })
  if (!superseded) {
    throw new Error(`旧检查点 ${checkpoint.id} 的租约已被接管，不能完成续跑接管`)
  }
  return {
    checkpoint: saved.checkpoint,
    lease: { ...lease, checkpointId: saved.checkpoint.id }
  }
}

export interface WorkerWorkspaceResumedDraft {
  key: string
  sha256: string
  size: number
  version: number
  kind: OutputSpec['kind']
  /** 旧 attempt 的 staged 文件（调用方新 staging 会重新复制并核验）。 */
  sourcePath: string
}

export interface WorkerWorkspaceResumeState {
  drafts: WorkerWorkspaceResumedDraft[]
  readRanges: Array<{ artifactId: string; ranges: WorkspaceInputReadRange[] }>
  inputReadBytes: number
}

export type WorkerWorkspaceResumeStateLoad =
  | { ok: true; state: WorkerWorkspaceResumeState }
  | { ok: false; code: 'RESUME_STATE_UNAVAILABLE'; reason: string }

function parseInputReadEvidence(
  evidence: string
): { artifactId: string; offset: number; size: number; chunkSha256: string } | null {
  const rest = evidence.slice('input_read:'.length)
  const parts = rest.split(':')
  if (parts.length !== 4) return null
  const [artifactId, offsetRaw, sizeRaw, chunkSha256] = parts
  const offset = Number(offsetRaw)
  const size = Number(sizeRaw)
  if (!artifactId || !chunkSha256 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size <= 0) {
    return null
  }
  return { artifactId, offset, size, chunkSha256 }
}

/**
 * 从检查点重建新 attempt 可用的草稿（文件仍来自保留的旧 staged 目录，读取并核验
 * sha256/size）与已读范围（来自 progressEvidence 的 input_read 凭证）。
 * 只支持契约声明的文本类输出；图片取帧草稿 / 可选附件草稿缺少可恢复元数据，fail closed。
 */
export function loadWorkerWorkspaceResumeState(input: {
  store: AdeStore
  checkpoint: RunCheckpoint
  outputs: readonly OutputSpec[]
  inputs: readonly InputArtifactDescriptor[]
}): WorkerWorkspaceResumeStateLoad {
  const { checkpoint, outputs, inputs } = input
  const draftByKey = new Map<string, { key: string; sha256: string; size: number; version: number }>()
  for (const entry of checkpoint.acceptedOutputs) {
    if (!isRecord(entry) || entry.type !== 'worker_workspace_draft') continue
    if (
      typeof entry.key !== 'string' || typeof entry.sha256 !== 'string' ||
      typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
      typeof entry.version !== 'number' || !Number.isSafeInteger(entry.version) || entry.version < 1
    ) {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: '检查点中的草稿摘要格式无效' }
    }
    draftByKey.set(entry.key, { key: entry.key, sha256: entry.sha256.toLowerCase(), size: entry.size, version: entry.version })
  }

  const rangeMap = new Map<string, WorkspaceInputReadRange[]>()
  const seen = new Set<string>()
  let inputReadBytes = 0
  for (const evidence of checkpoint.progressEvidence) {
    if (!evidence.startsWith('input_read:')) continue
    const parsed = parseInputReadEvidence(evidence)
    if (!parsed) {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `无法解析输入读取凭证：${evidence}` }
    }
    const signature = `${parsed.artifactId}:${parsed.offset}:${parsed.size}:${parsed.chunkSha256}`
    if (seen.has(signature)) continue
    const descriptor = inputs.find((item) => item.id === parsed.artifactId)
    if (!descriptor) {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `输入读取凭证引用了当前输入清单之外的产物：${parsed.artifactId}` }
    }
    seen.add(signature)
    const ranges = rangeMap.get(parsed.artifactId) ?? []
    ranges.push({
      offset: parsed.offset,
      size: parsed.size,
      sha256: descriptor.sha256,
      chunkSha256: parsed.chunkSha256
    })
    rangeMap.set(parsed.artifactId, ranges)
    inputReadBytes += parsed.size
  }
  const readRanges = [...rangeMap].map(([artifactId, ranges]) => ({ artifactId, ranges }))

  if (draftByKey.size === 0) {
    return { ok: true, state: { drafts: [], readRanges, inputReadBytes } }
  }
  const oldRun = checkpoint.runId ? input.store.getAgentRun(checkpoint.runId) : null
  if (!oldRun?.logPath) {
    return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: '旧尝试的 Run 记录/工作目录不可用，无法恢复草稿' }
  }
  const stagingDir = join(dirname(oldRun.logPath), 'staged')
  if (!existsSync(stagingDir)) {
    return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: '旧尝试的 staged 草稿目录已不存在，无法恢复草稿' }
  }
  const wantedSizes = new Set([...draftByKey.values()].map((draft) => draft.size))
  const candidates: Array<{ path: string; size: number; sha256: string }> = []
  try {
    for (const dirent of readdirSync(stagingDir, { withFileTypes: true })) {
      if (!dirent.isFile()) continue
      const filePath = join(stagingDir, dirent.name)
      try {
        if (!lstatSync(filePath).isFile()) continue
        const size = statSync(filePath).size
        if (!wantedSizes.has(size)) continue
        const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex')
        candidates.push({ path: filePath, size, sha256 })
      } catch {
        // 单个文件读失败时留给匹配阶段 fail closed。
      }
    }
  } catch (error) {
    return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `读取旧 staged 目录失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const used = new Set<string>()
  const drafts: WorkerWorkspaceResumedDraft[] = []
  for (const draft of [...draftByKey.values()].sort((left, right) => left.key.localeCompare(right.key))) {
    const spec = outputs.find((output) => output.key === draft.key)
    if (!spec) {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `草稿 ${draft.key} 不在当前执行契约的声明输出中（可选附件草稿暂不自动续跑）` }
    }
    if (spec.kind === 'image') {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `图片草稿 ${draft.key} 的取帧上下文未持久化，暂不自动续跑` }
    }
    const match = candidates.find((candidate) =>
      !used.has(candidate.path) && candidate.size === draft.size && candidate.sha256 === draft.sha256
    )
    if (!match) {
      return { ok: false, code: 'RESUME_STATE_UNAVAILABLE', reason: `旧尝试的草稿文件缺失或哈希不符：${draft.key}` }
    }
    used.add(match.path)
    drafts.push({ ...draft, kind: spec.kind, sourcePath: match.path })
  }
  return { ok: true, state: { drafts, readRanges, inputReadBytes } }
}
