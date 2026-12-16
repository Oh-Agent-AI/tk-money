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
 * - 本模块只提供「保存 + 闸门 + 租约领取 + 下一尝试额度」；仍未把续跑接回
 *   runWorkspaceAgent（草稿、已完成读取范围等内存状态没有恢复载体）。
 *   因此不能宣称 AT-27 / AT-51 已通过。
 *
 * 费用：generic_agent 的模型费用目前只记录为 unknown（null），绝不按 0 处理。
 * Worker 路径本轮没有新的付费外部动作，externalRequests 默认空；调用方仍可写入
 * 外部请求，闸门会按 evaluateRunCheckpointResume 的规则在回执未知时阻断。
 */
import type { RuntimeBinding, TaskExecution } from '../../shared/contracts'
import { readExecutionLimits } from '../../shared/execution'
import { workspaceOperationsForContract } from '../../shared/workspace-task-authorization'
import type { AdeStore } from '../db/store'
import {
  checkpointContentHash,
  claimRunCheckpointLease,
  EMPTY_RUN_CHECKPOINT_USAGE,
  evaluateRunCheckpointResume,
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
  const operations = [...workspaceOperationsForContract({
    outputs: execution.expectedOutputs,
    browserAvailable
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
  modelCalls: number
  turnsUsed: number
  toolCallsUsed: number
  wallClockMs: number
  /** 未传时视为未知（null），绝不按 0 */
  costUsd?: number | null
  reservedCostUsd?: number
  /** 工具动作数；未传时等于 toolCallsUsed。 */
  toolActions?: number
}

/** 把一次尝试的计数换算成检查点用量；未知费用保持 null。 */
export function workerAttemptUsage(attempt: WorkerWorkspaceAttemptUsage): RunCheckpointUsage {
  return normalizeRunCheckpointUsage({
    modelCalls: attempt.modelCalls,
    toolActions: attempt.toolActions ?? attempt.toolCallsUsed,
    turnsUsed: attempt.turnsUsed,
    toolCallsUsed: attempt.toolCallsUsed,
    // undefined 不是「明确的 0」：这里显式保留未知
    costUsd: attempt.costUsd === undefined ? null : attempt.costUsd,
    reservedCostUsd: attempt.reservedCostUsd ?? 0,
    wallClockMs: attempt.wallClockMs
  })
}

/**
 * 跨尝试累加用量：prior 是上一检查点已确认的累计，attempt 是本次尝试从 0 开始的计数。
 * 任一侧费用未知，累计就保持 null。重试、新尝试都不重置累计。
 */
export function addWorkerAttemptUsage(
  prior: RunCheckpointUsage | null | undefined,
  attempt: WorkerWorkspaceAttemptUsage
): RunCheckpointUsage {
  const base = normalizeRunCheckpointUsage(prior ?? EMPTY_RUN_CHECKPOINT_USAGE)
  const current = workerAttemptUsage(attempt)
  return normalizeRunCheckpointUsage({
    ...base,
    modelCalls: base.modelCalls + current.modelCalls,
    toolActions: base.toolActions + current.toolActions,
    turnsUsed: base.turnsUsed + current.turnsUsed,
    toolCallsUsed: base.toolCallsUsed + current.toolCallsUsed,
    costUsd: base.costUsd === null || current.costUsd === null ? null : base.costUsd + current.costUsd,
    reservedCostUsd: base.reservedCostUsd + current.reservedCostUsd,
    wallClockMs: base.wallClockMs + current.wallClockMs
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
  const acceptedOutputs = [
    ...(context.priorAcceptedOutputs ?? []),
    ...(snapshot.acceptedOutputs ?? [])
  ]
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
    reason: snapshot.reason ?? null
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

export type WorkerCheckpointResumeBlockCode = RunCheckpointResumeBlockCode | 'NO_CHECKPOINT'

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
