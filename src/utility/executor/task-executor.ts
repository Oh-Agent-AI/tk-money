import { memberInstructions, resolveTaskAgentMember, withMemberInstructions } from '../db/team-member-lifecycle'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type {
  AgentRole,
  AgentRun,
  Asset,
  ExecutorCapability,
  GuardrailDecision,
  RuntimeBinding,
  RuntimeProviderId,
  SkillMeta,
  StoryboardBlueprint,
  Task,
  TaskStatus
} from '../../shared/contracts'
import {
  classifyExecution,
  executionRuntimeGapReason,
  workflowExecutorRefusalReason
} from '../../shared/execution'
import { BROWSER_MAIN_RPC_METHODS } from '../../shared/browser-harness'
import { callMainRpc, isMainRpcAvailable } from '../browser/main-rpc'
import { isWarmupSkuExternalPromotion } from '../../shared/warmup-policy'
import { formatPlanIssues, validateTaskBeforeExecution } from '../coordinator/plan-validation'
import type { HostFeatureVerificationDependencies } from '../verification/host-review'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { executeVideoAssembly } from './video-assembly'
import { executeGovukSourceTask, requireGovukTaskPolicy } from './govuk-source-task'
import type { captureGovukSchoolSource } from './govuk-source-adapter'
import {
  GENERIC_AGENT_TIMEOUT_MS,
  executeGenericAgentTask,
  genericAgentCheckpointFacts,
  inspectGenericAgentCheckpointResumeState,
  type GenericAgentCheckpointFacts,
  type GenericAgentCollaborationGuard,
      type GenericAgentCheckpointResumeExecution,
      type NativeAgentSessionPort
} from './generic-agent'
import { ensureSessionAdapterVerified } from '../agent-session/session-adapter-verification'
import { buildChildSessionContext } from '../db/session-lineage'
import { currentDelegatedTurn, currentTurnId } from '../bot/turn-audience'
import { resolveTaskRuntime, TaskRuntimeUnavailable } from '../members/task-runtime'
import {
  attachEngineFailure,
  classifyEngineFailure,
  ensureEngineFailureAttached,
  type EngineFailureKind
} from '../../shared/engine-failure'
export type { NativeAgentSessionPort } from './generic-agent'
import { evaluateDependency } from '../bot/dependency-gate'
import {
  captureTaskClaimSnapshot,
  claimTaskRun
} from './task-claim'
import type { AdeStore } from '../db/store'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { computeFileSha256, extractKeyframes1fps } from '../media/ffprobe-ffmpeg'
import { analyzeCompetitorVideo } from '../replication/fast-clone-analyzer'
import { PaidMediaBlockedError, PlaceholderShotsError, runFastCloneReplication } from '../replication/four-a-bridge'
import { runStructuredCli, type BrainCliRuntimeId } from '../runtime/cli-runner'
import type { generateVideoWithMmx } from '../runtime/mmx-media-adapter'
import {
  cancelActiveRun,
  createAbortError,
  isRunActive,
  registerActiveRun,
  unregisterActiveRun
} from '../runtime/run-controller'
import {
  buildLocalProcessStopResult,
  classifyAgentRunStop,
  getLocalProcessStopEvidence,
  isTimeoutStopError,
  isUnknownStopError,
  setLocalProcessStopEvidence,
  type AgentRunStopResult
} from '../agent-session/stop-result'
import { getToolSpec } from '../tools/tool-registry'
import { composeWorkerReferences } from './skill-prompt'
import {
  beginResumedWorkerWorkspaceAttempt,
  prepareWorkerCheckpointResume,
  workerCheckpointContextFromResume,
  WorkerCheckpointResumeBlockedError,
  type WorkerCheckpointAttemptBudgetInput,
  type WorkerCheckpointAttemptLimits,
  type WorkerCheckpointResumePreparation,
  type WorkerWorkspaceResumeState
} from './worker-checkpoints'
import {
  finishRunCheckpoint,
  type RunCheckpointExternalReceipt,
  type RunCheckpointLease
} from '../db/run-checkpoints'
import { withTransaction } from '../db/store-shared'
import { getWorkOrderTaskLink } from '../db/work-orders'
import {
  getArtifactInputSnapshotByOwner,
  latestTaskArtifactInputSnapshot,
  type ArtifactInputSnapshotRecord
} from '../db/artifact-input-snapshots'
import { resolveTaskArtifactBindings } from './artifact-binding-resolution'
import { clearAgentRunStopBlock, setAgentRunStopBlock } from '../db/agent-runs'
import { getTaskUnresolvedStopBlockReason, taskHasUnresolvedStopBlock } from '../db/stop-block-guard'
import {
  clearWorkerRunLeaseRelease,
  listStopBlockedWorkerLeases
} from '../db/worker-collaboration'
import {
  assertExecutorWorkerCollaborationInputVersion,
  assertExecutorWorkerCollaborationLeaseHeld,
  beginExecutorWorkerCollaboration,
  finishExecutorWorkerCollaboration,
  holdExecutorWorkerCollaborationForStop,
  renewExecutorWorkerCollaborationLease,
  syncExecutorWorkerCollaborationUsage,
  type ExecutorWorkerCollaboration
} from '../db/worker-collaboration-wiring'

/** 所选 Runtime 不可用或缺登录授权时，执行器在抛错与任务原因里用的原因前缀（项目级失败，蜂群调度包 B §5.2）。 */
export const RUNTIME_UNAVAILABLE_ERROR_PREFIX = 'RUNTIME_UNAVAILABLE'

function attachTaskExecutorFailure<E>(
  error: E,
  runtimeId: string | null,
  fallbackKind?: EngineFailureKind
): E {
  const classified = classifyEngineFailure({ runtime: runtimeId, error, source: 'task_executor' })
  const failure =
    fallbackKind && classified.kind === 'unknown'
      ? { ...classified, kind: fallbackKind, retryable: false }
      : classified
  return attachEngineFailure(error, failure)
}


/** 续跑闸门需要的输入（新增进展 / 对账 / 外部回执）；省略时只按原检查点确定性判定。 */
export interface WorkerCheckpointResumeOptions {
  nowMs?: number
  leaseMs?: number
  owner?: string
  newProgress?: string[]
  externalReceipts?: RunCheckpointExternalReceipt[]
  reconciledCostUsd?: number
  /** 本次尝试的已知费用（USD，测试/回执注入）；不传则本次费用保持未知 null。 */
  attemptCostUsd?: number
}

export interface RunTaskExecutorOptions {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  taskId: string
  retryOfRunId?: string
  triggeredBy?: string
  cliRunnerOverride?: typeof runStructuredCli
  /** Test-only host injection; not exposed via IPC. */
  govukSourceCaptureOverride?: typeof captureGovukSchoolSource
  mmxGeneratorOverride?: typeof generateVideoWithMmx
  /** 任务可用的技能库（按 id 匹配 task.skills 后注入三个模型提示词） */
  skills?: SkillMeta[]
  /** AA-05-R：从该 Worker 检查点经闸门续跑；省略时完全沿用旧 runTaskExecutor 行为。 */
  resumeFromCheckpointId?: string
  resume?: WorkerCheckpointResumeOptions
  /** 单次尝试上限（可选，<= 原授权总额度）；原授权 budget 与累计 usage 不因此改变。 */
  attemptBudget?: WorkerCheckpointAttemptBudgetInput
  /** AA-08-X：真实执行入口的 Worker scope / 资源租约接线。缺省使用默认 TTL 与系统时钟。 */
  collaboration?: RunTaskExecutorCollaborationOptions
  /** runtimeMode=native_session 的根会话入口；不提供时该模式在创建 Run 前拒绝，不会退回一次性 CLI */
  agentSessions?: NativeAgentSessionPort
  /** Host-only access to an existing running candidate reservation. */
  featureVerification?: HostFeatureVerificationDependencies
  /** 同步竞争测试钩子：在最终原子领取前执行，不得返回 Promise。 */
  beforeClaim?: () => void
  /** 阶段 D：宿主声明的父子归属，二选一；模型不能自报 */
  parentSessionId?: string
  parentTurnId?: string
}

export interface RunTaskExecutorCollaborationOptions {
  /** 覆盖 account 资源租约的 TTL（毫秒），缺省 5 分钟；测试可注入更短值。 */
  leaseTtlMs?: number
  /** 注入时钟（测试用），缺省 Date.now。 */
  nowMs?: () => number
}

const DEFAULT_WORKER_CHECKPOINT_LEASE_MS = 5 * 60_000

function hasUnresolvedStopBlock(store: AdeStore, task: Task): boolean {
  // 不依赖可编辑的 Task 状态/文案：AgentRun 上持久化的停止阻断事实同样生效。
  return taskHasUnresolvedStopBlock(store, task)
}

function capWorkerAttemptLimits(
  limits: WorkerCheckpointAttemptLimits,
  cap: WorkerCheckpointAttemptBudgetInput | undefined
): WorkerCheckpointAttemptLimits {
  if (!cap) return limits
  const positive = (value: number, label: string): number => {
    if (!Number.isFinite(value) || value < 1) throw new Error(`${label} 必须是正整数`)
    return Math.floor(value)
  }
  const capOne = (current: number | null, requested: number | undefined, label: string): number | null => {
    if (requested === undefined) return current
    const value = positive(requested, label)
    return current === null ? value : Math.min(current, value)
  }
  return {
    maxModelCalls: limits.maxModelCalls,
    maxToolTurns: capOne(limits.maxToolTurns, cap.maxToolTurns, 'attemptBudget.maxToolTurns'),
    maxActionsPerRun: capOne(limits.maxActionsPerRun, cap.maxActionsPerRun, 'attemptBudget.maxActionsPerRun'),
    maxWallClockMs: capOne(limits.maxWallClockMs, cap.maxWallClockMs, 'attemptBudget.maxWallClockMs')
  }
}

function attemptLimitsFromBudget(budget: {
  maxModelCalls?: number | null
  maxToolTurns?: number | null
  maxActionsPerRun?: number | null
  maxWallClockMs?: number | null
}): WorkerCheckpointAttemptLimits {
  return {
    maxModelCalls: budget.maxModelCalls ?? null,
    maxToolTurns: budget.maxToolTurns ?? null,
    maxActionsPerRun: budget.maxActionsPerRun ?? null,
    maxWallClockMs: budget.maxWallClockMs ?? null
  }
}

const ShotRoleSchema = z.enum(['hook', 'pain_point', 'product_demo', 'social_proof', 'cta'])
const ShotSlotTypeSchema = z.enum(['ai_generated', 'factory_footage_slot', 'image_to_video'])

export const StoryboardEnrichmentSchema = z.object({
  hookSummary: z.string().min(1),
  pacingNotes: z.string().min(1),
  visualLock: z.object({
    mustKeep: z.array(z.string()),
    mustNot: z.array(z.string()),
    postOnly: z.array(z.string())
  }),
  shots: z.array(
    z.object({
      shotId: z.string().min(1),
      visualDesc: z.string().min(1),
      scriptLine: z.string().min(1),
      role: ShotRoleSchema,
      slotType: ShotSlotTypeSchema
    })
  )
})

const STORYBOARD_ENRICHMENT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['hookSummary', 'pacingNotes', 'visualLock', 'shots'],
  properties: {
    hookSummary: { type: 'string' },
    pacingNotes: { type: 'string' },
    visualLock: {
      type: 'object',
      additionalProperties: false,
      required: ['mustKeep', 'mustNot', 'postOnly'],
      properties: {
        mustKeep: { type: 'array', items: { type: 'string' } },
        mustNot: { type: 'array', items: { type: 'string' } },
        postOnly: { type: 'array', items: { type: 'string' } }
      }
    },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['shotId', 'visualDesc', 'scriptLine', 'role', 'slotType'],
        properties: {
          shotId: { type: 'string' },
          visualDesc: { type: 'string' },
          scriptLine: { type: 'string' },
          role: {
            type: 'string',
            enum: ['hook', 'pain_point', 'product_demo', 'social_proof', 'cta']
          },
          slotType: {
            type: 'string',
            enum: ['ai_generated', 'factory_footage_slot', 'image_to_video']
          }
        }
      }
    }
  }
}

export const CreativeScriptPolishSchema = z.object({
  hookSummary: z.string(),
  shots: z.array(
    z.object({
      shotId: z.string().min(1),
      visualDesc: z.string().min(1),
      scriptLine: z.string().min(1)
    })
  )
})

const CREATIVE_SCRIPT_POLISH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['hookSummary', 'shots'],
  properties: {
    hookSummary: { type: 'string' },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['shotId', 'visualDesc', 'scriptLine'],
        properties: {
          shotId: { type: 'string' },
          visualDesc: { type: 'string' },
          scriptLine: { type: 'string' }
        }
      }
    }
  }
}

export const ComplianceAuditSchema = z.object({
  passed: z.boolean(),
  issues: z.array(z.string()),
  hookScore: z.number().min(0).max(100),
  summary: z.string().min(1)
})

const COMPLIANCE_AUDIT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['passed', 'issues', 'hookScore', 'summary'],
  properties: {
    passed: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
    hookScore: { type: 'number', minimum: 0, maximum: 100 },
    summary: { type: 'string' }
  }
}

const EXECUTOR_CAPABILITIES: readonly ExecutorCapability[] = [
  {
    agentRole: 'research',
    supported: true,
    supportsPause: false,
    supportsCancel: true,
    supportsRetry: true,
    summary: '支持本地竞品视频 1fps 抽帧、Fast Clone 分镜拆解与可插拔 CLI 智能增强（支持取消）'
  },
  {
    agentRole: 'creative',
    supported: true,
    supportsPause: false,
    supportsCancel: true,
    supportsRetry: true,
    summary: '支持本地/CLI 脚本润色、可选 MiniMax 海螺生片与版本化 FFmpeg + 剪映双导出（支持取消）'
  },
  {
    agentRole: 'compliance',
    supported: true,
    supportsPause: false,
    supportsCancel: true,
    supportsRetry: true,
    summary: '支持产物可读性校验、SHA-256 跨号查重、平台规则初审与可插拔 CLI 审片（支持取消）'
  },
  {
    agentRole: 'channel_tiktok',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: '首版仅支持计划生成、发布审批与人工发布登记，暂不自动操作平台发布'
  },
  {
    agentRole: 'channel_youtube',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: '首版仅支持计划生成、发布审批与人工发布登记，暂不自动操作平台发布'
  },
  {
    agentRole: 'channel_x',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: 'X 只支持人工发布登记，不自动发帖，也不花费广告预算'
  },
  {
    agentRole: 'channel_xiaohongshu',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: '小红书只支持人工发布登记，不自动发笔记，也不花费广告预算'
  },
  {
    agentRole: 'channel_discourse',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: 'Discourse 由宿主受控发布服务执行，渠道角色本身不直接发帖'
  },
  {
    agentRole: 'growth_analyst',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: '首版暂未接入自动数据回流执行器，请在周期快照中查看复盘结果'
  },
  {
    agentRole: 'coordinator',
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: 'Coordinator 仅负责生成计划预览与任务编排确认，不直接执行交付任务'
  }
]

const CAPABILITY_BY_ROLE = new Map<AgentRole, ExecutorCapability>(
  EXECUTOR_CAPABILITIES.map((cap) => [cap.agentRole, cap])
)

function nowIso(): string {
  return new Date().toISOString()
}

function isBrainCliRuntime(runtimeId: RuntimeProviderId): runtimeId is BrainCliRuntimeId {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

function appendExecutorLog(logPath: string, line: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `[${nowIso()}] ${line}\n`, 'utf-8')
  } catch {
    // Ignore transient log write failure
  }
}

function dedupeExistingPaths(paths: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of paths) {
    if (!candidate) continue
    const trimmed = candidate.trim()
    if (!trimmed || !existsSync(trimmed)) continue
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (!seen.has(key)) {
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
}

function collectKeyframesFromDir(keyframesDir: string, fallbackPaths: Array<string | null>): string[] {
  const fromDir: string[] = []
  if (existsSync(keyframesDir)) {
    try {
      const files = readdirSync(keyframesDir)
        .filter((name) => /\.(jpe?g|png|webp)$/i.test(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => join(keyframesDir, name))
      fromDir.push(...files)
    } catch {
      // ignore directory listing failure
    }
  }
  return dedupeExistingPaths([...fromDir, ...fallbackPaths]).slice(0, 6)
}

export function cancelTaskRun(
  store: AdeStore,
  runId: string
): { cancelled: boolean; run: AgentRun | null } {
  const existing = store.getAgentRun(runId)
  if (!existing) {
    const wasActive = cancelActiveRun(runId)
    return { cancelled: wasActive, run: null }
  }

  const isActive = isRunActive(runId)
  const shouldCancel = isActive || existing.status === 'running' || existing.status === 'queued'
  if (!shouldCancel) {
    return { cancelled: false, run: existing }
  }

  if (existing.logPath) {
    appendExecutorLog(existing.logPath, `[cancel] Cancellation requested for run ${runId}`)
  }
  const now = nowIso()
  const blockReason = `停止未确认（停止请求已发出）：Run ${runId} 等待停止与在途结算确认`
  // 写前阻断：先把停止阻断事实持久化到 AgentRun 并为该 Run 的 held 租约打释放阻断，
  // 再请求停止（abort）。这样即使停止请求后崩溃，也不会退化成可派工或可接管资源。
  withTransaction(store, () => {
    store.db
      .prepare(
        'UPDATE agent_runs SET stop_blocked_reason = COALESCE(stop_blocked_reason, ?), stop_blocked_at = COALESCE(stop_blocked_at, ?) WHERE id = ?'
      )
      .run(blockReason, now, runId)
    const heldLeases = store.db
      .prepare(
        "SELECT id FROM collab_resource_leases WHERE status = 'held' AND scope_id IN (SELECT id FROM collab_worker_scopes WHERE run_id = ? AND status = 'active')"
      )
      .all(runId) as Array<Record<string, unknown>>
    for (const row of heldLeases) {
      store.db
        .prepare(
          'UPDATE collab_resource_leases SET release_blocked_reason = COALESCE(release_blocked_reason, ?), release_blocked_at = COALESCE(release_blocked_at, ?), updated_at = ? WHERE id = ?'
        )
        .run(blockReason, now, now, String(row.id))
    }
  })
  // 请求停止：仅中止进程内活动 Run；停止结果确认与资源释放由执行器按 StopResult 决定。
  if (isActive) cancelActiveRun(runId)
  return { cancelled: true, run: store.getAgentRun(runId) ?? existing }
}

/**
 * Stop Run（业务入口）：立即请求取消 Run，并等待 AgentSessionService 停止/可靠隔离该 Run 的
 * 根回合与所属会话/进程。只有确认停止才返回 stopped；未确认时为 timeout/failed/unknown，
 * 由调用方与执行器保留待核实状态（不自动重试、不转交资源）。
 */
export async function stopTaskRun(
  store: AdeStore,
  runId: string,
  options: { agentSessions?: NativeAgentSessionPort; timeoutMs?: number } = {}
): Promise<{ cancelled: boolean; run: AgentRun | null; stop: AgentRunStopResult | null }> {
  const cancel = cancelTaskRun(store, runId)
  if (!cancel.cancelled) {
    return { cancelled: false, run: cancel.run, stop: null }
  }
  let stop: AgentRunStopResult | null = null
  const sessions = options.agentSessions
  // 只有确实关联了 AgentSession 的 Run 才交给 AgentSessionService 停止；
  // 旧 CLI 执行路径没有 session link，不能拿「无会话可停」当成本地已确认停止。
  const link = store.getAgentSessionRunLink(runId)
  if (sessions && link && typeof sessions.stopRun === 'function') {
    try {
      stop =
        (await sessions.stopRun(runId, { timeoutMs: options.timeoutMs })) ??
        null
    } catch (error) {
      stop = {
        runId,
        outcome: 'unknown',
        scope: 'session',
        confirmed: false,
        mechanism: 'none',
        descendants: 'unknown',
        stage: 'unknown',
        inFlight: 'none',
        detail: `stopRun failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
  return { cancelled: true, run: store.getAgentRun(runId) ?? cancel.run, stop }
}

/**
 * 只用于护栏的预算预检：这是计划阶段的估价（estimated），不是任何真实花费。
 * 执行器不再把估价记成 actual cost——没有真实引擎产出就没有花费可记。
 */
function resolveTaskEstimatedCost(task: Task, toolName: string): number {
  if (task.estimatedCostUsd > 0) {
    return task.estimatedCostUsd
  }
  const tool = getToolSpec(toolName)
  return tool?.estimatedCostUsd ?? 0
}

function countKeyframesInDir(keyframesDir: string): number {
  if (!existsSync(keyframesDir)) return 0
  try {
    return readdirSync(keyframesDir).filter((name) => /\.(jpe?g|png|webp)$/i.test(name)).length
  } catch {
    return 0
  }
}

function refuseUnmatchedExecution(ctx: {
  store: AdeStore
  task: Task
  binding: RuntimeBinding
  triggeredBy: string
  retryOfRunId?: string
  reason: string
}): { task: Task; run: AgentRun } {
  const run = ctx.store.createAgentRun({
    taskId: ctx.task.id,
    projectId: ctx.task.projectId,
    agentRole: ctx.task.agentRole,
    runtimeId: ctx.binding.runtimeId,
    modelUsed: ctx.binding.modelOverride,
    triggeredBy: ctx.triggeredBy,
    status: 'failed',
    retryOfRunId: ctx.retryOfRunId ?? null
  })
  const finished = ctx.store.updateAgentRun(run.id, {
    status: 'failed',
    errorMessage: ctx.reason,
    summary: ctx.reason,
    finishedAt: nowIso()
  })
  const blocked = ctx.store.transitionTask({
    taskId: ctx.task.id,
    toStatus: 'needs_you',
    actor: ctx.task.agentRole,
    reason: ctx.reason,
    summary: ctx.reason
  })
  return { task: blocked, run: finished }
}

function pauseTaskForGuardrail(ctx: {
  store: AdeStore
  task: Task
  run: AgentRun
  decision: GuardrailDecision
}): { task: Task; run: AgentRun } {
  const { store, task, run, decision } = ctx
  const blockedReason = decision.reason
  const failedRun = store.updateAgentRun(run.id, {
    status: 'failed',
    errorMessage: blockedReason,
    finishedAt: nowIso()
  })
  store.updateTask({
    taskId: task.id,
    blockedReason,
    actor: task.agentRole
  })
  const blockedTask = store.transitionTask({
    taskId: task.id,
    toStatus: 'needs_you',
    actor: task.agentRole,
    reason: blockedReason,
    summary: blockedReason
  })
  return { task: blockedTask, run: failedRun }
}

export function getExecutorCapabilities(): ExecutorCapability[] {
  return EXECUTOR_CAPABILITIES.map((cap) => ({ ...cap }))
}

export function getExecutorCapability(role: AgentRole): ExecutorCapability {
  const cap = CAPABILITY_BY_ROLE.get(role)
  if (cap) return { ...cap }
  return {
    agentRole: role,
    supported: false,
    supportsPause: false,
    supportsCancel: false,
    supportsRetry: false,
    summary: '该 Agent 角色暂未接入真实执行器'
  }
}

export function isExecutorSupported(role: AgentRole): boolean {
  return getExecutorCapability(role).supported
}

function gatherComplianceArtifacts(store: AdeStore, task: Task): Asset[] {
  const seen = new Map<string, Asset>()

  const add = (asset: Asset | null | undefined): void => {
    if (asset && !seen.has(asset.id)) {
      seen.set(asset.id, asset)
    }
  }

  if (task.targetArtifactId) {
    add(store.getAsset(task.targetArtifactId))
  }
  for (const a of store.listTaskArtifacts(task.id)) {
    add(a)
  }

  if (seen.size === 0 && task.parentTaskId) {
    const parent = store.getTask(task.parentTaskId)
    if (parent?.status === 'done' && parent.targetArtifactId && parent.projectId === task.projectId) {
      const accepted = store.getAsset(parent.targetArtifactId)
      if (accepted && accepted.projectId === task.projectId) add(accepted)
    }
  }

  return Array.from(seen.values())
}

function findCrossScopeDuplicateVideos(
  store: AdeStore,
  task: Task,
  videoArtifacts: Asset[]
): Array<{ asset: Asset; duplicate: Asset; scopeLabel: string }> {
  if (videoArtifacts.length === 0) return []

  const hashes = new Set(videoArtifacts.map((a) => a.sha256).filter(Boolean))
  const ownIds = new Set(videoArtifacts.map((a) => a.id))
  const findings: Array<{ asset: Asset; duplicate: Asset; scopeLabel: string }> = []

  const allProjects = store.listProjects()
  for (const proj of allProjects) {
    const projAssets = store.listAssets(proj.id)
    for (const candidate of projAssets) {
      if (candidate.kind !== 'generated_video') continue
      if (ownIds.has(candidate.id)) continue
      if (!hashes.has(candidate.sha256)) continue

      // Ignore earlier/other versions belonging to the exact same task or parent task
      if (
        candidate.taskId &&
        (candidate.taskId === task.id || candidate.taskId === task.parentTaskId)
      ) {
        continue
      }

      if (candidate.projectId !== task.projectId) {
        const matched = videoArtifacts.find((a) => a.sha256 === candidate.sha256)!
        findings.push({
          asset: matched,
          duplicate: candidate,
          scopeLabel: `项目「${proj.name}」`
        })
        continue
      }

      if (candidate.taskId && task.accountTrackId) {
        const otherTask = store.getTask(candidate.taskId)
        if (otherTask?.accountTrackId && otherTask.accountTrackId !== task.accountTrackId) {
          const otherAcct = store.getAccountTrack(otherTask.accountTrackId)
          const matched = videoArtifacts.find((a) => a.sha256 === candidate.sha256)!
          findings.push({
            asset: matched,
            duplicate: candidate,
            scopeLabel: `同项目其他账号「${otherAcct?.name ?? otherTask.accountTrackId}」`
          })
        }
      }
    }
  }

  return findings
}

export async function runTaskExecutor(
  options: RunTaskExecutorOptions
): Promise<{ task: Task; run: AgentRun }> {
  const {
    store,
    guardrails,
    dataDir,
    taskId,
    retryOfRunId,
    triggeredBy = 'user',
    cliRunnerOverride,
    mmxGeneratorOverride,
    skills
  } = options

  let task = store.getTask(taskId)
  if (!task) {
    throw new Error(`任务不存在: ${taskId}`)
  }
  const claimSnapshot = captureTaskClaimSnapshot(store, task)

  // Historical rows still dispatch by role. An explicit contract never falls
  // through to a different business when its capability is missing.
  let dispatch = classifyExecution(task)
  if (dispatch.kind === 'legacy_unsupported') {
    const cap = getExecutorCapability(task.agentRole)
    throw new Error(`该 Agent (${task.agentRole}) 尚未接入真实执行器：${cap.summary}`)
  }
  // 工作流 Kit 任务只由 Project Loop 的工作流启动路径启动（05D D2）。通用执行器不接手：不建 Run、
  // 不改任务状态，也不降级给 generic_agent。
  if (dispatch.kind === 'workflow') {
    throw new Error(workflowExecutorRefusalReason(dispatch.workflow))
  }

  if (task.status === 'cancelled') {
    throw new Error('已取消的任务不能启动执行器')
  }

  // REL-10：停止未知或在途未结算时不得重新派工；必须人工核实停止并解除阻断后才可再次执行。
  // 两道门禁错误前缀可区分：STOP_BLOCK_TASK_GATE（任务级）与 STOP_BLOCK_LEASE_GATE（租约级）。
  if (hasUnresolvedStopBlock(store, task)) {
    const reason = getTaskUnresolvedStopBlockReason(store, task) ?? '停止未确认或在途操作未结算'
    throw new Error(
      `STOP_BLOCK_TASK_GATE：任务存在未核实的停止结果（${reason}），已阻断重新派工；请先人工核实执行已停止并解除阻断`
    )
  }
  if (listStopBlockedWorkerLeases(store, { taskId: task.id }).length > 0) {
    throw new Error(
      'STOP_BLOCK_LEASE_GATE：任务存在停止结果未核实的 Worker 资源租约，已阻断重新派工；请先人工核实执行已停止并完成资源对账'
    )
  }

  // One active run per task: concurrent triggers (double-click / duplicated
  // message) would otherwise run the whole generation flow twice and double-bill.
  const runningRun = store.listAgentRuns(taskId).find((r) => r.status === 'running')
  if (runningRun) {
    throw new Error(`该任务已有执行中的 Run（${runningRun.id}），请等待其完成或先取消后再执行`)
  }

  const { roleBinding, isVideoAssembly, taskRuntimeResolution, resolvedHighPriorityRuntime } =
    resolveTaskRuntime(store, task, dispatch)
  const binding: RuntimeBinding = isVideoAssembly || (dispatch.kind === 'run' && dispatch.executorId === 'govuk_source_capture')
    ? { ...roleBinding, runtimeId: 'local_builtin', modelOverride: null, endpointId: null }
    : !resolvedHighPriorityRuntime
      ? roleBinding
      : {
          ...roleBinding,
          runtimeId: resolvedHighPriorityRuntime.runtimeId as RuntimeProviderId,
          modelOverride: resolvedHighPriorityRuntime.modelOverride,
          effort: resolvedHighPriorityRuntime.effort,
          endpointId: resolvedHighPriorityRuntime.endpointId
        }
  const cliRunner = cliRunnerOverride ?? runStructuredCli

  if (dispatch.kind === 'human') {
    throw new Error(dispatch.reason)
  }
  if (dispatch.kind === 'blocked') {
    return refuseUnmatchedExecution({
      store,
      task,
      binding,
      triggeredBy,
      retryOfRunId,
      reason: dispatch.reason
    })
  }

  if(dispatch.kind === 'run' && dispatch.executorId === 'govuk_source_capture') {
    requireGovukTaskPolicy(store,task)
  }

  // 执行前复核可变条件（INT-13）：任务创建后账号或 SKU 被删除、挪到别的项目时不得启动
  const preExecuteIssues = validateTaskBeforeExecution(store, task)
  if (preExecuteIssues.length > 0) {
    return refuseUnmatchedExecution({
      store,
      task,
      binding,
      triggeredBy,
      retryOfRunId,
      reason: formatPlanIssues(preExecuteIssues)
    })
  }

  // REL-06：native_session 准入只认宿主的会话适配器验证记录。执行前发现记录缺失或过期时
  // 做一次真实握手探测（不发 prompt、不调用模型）；策略开关关闭、记录仍有效时都是空操作。
  if (dispatch.kind === 'run' && dispatch.execution.runtimeMode === 'native_session' && options.agentSessions) {
    try {
      await ensureSessionAdapterVerified({
        service: options.agentSessions,
        store,
        runtimeId: binding.runtimeId
      })
    } catch (error) {
      // 探测失败已在验证模块里转成失败记录；到这里说明是落库等宿主错误。不中断流程：
      // 随后的准入检查会按"没有验证记录"如实拒绝，并把原因写给用户。
      console.error(
        `[rel-06] 会话适配器验证未完成：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  if (
    taskRuntimeResolution &&
    taskRuntimeResolution.priority >= 1 &&
    taskRuntimeResolution.priority <= 3 &&
    !taskRuntimeResolution.available
  ) {
    const reason = `${RUNTIME_UNAVAILABLE_ERROR_PREFIX}：${taskRuntimeResolution.reason ?? `所选 Runtime ${binding.runtimeId} 当前不可用`}（来源 ${taskRuntimeResolution.source}，目标 Runtime ${binding.runtimeId}，拒绝静默降级到其他引擎）`
    store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: task.agentRole,
      reason,
      summary: reason
    })
    if (taskRuntimeResolution.runtimeId) {
      const targetRuntime = taskRuntimeResolution.runtimeId
      // 优先按内部不可用原因给精确 kind（如缺 key → auth_required、未安装 → engine_not_installed），
      // 只有判不出具体原因时才落 engine_unavailable；外层 message 的 RUNTIME_UNAVAILABLE 前缀保持不变。
      const inner = classifyEngineFailure({
        runtime: targetRuntime,
        message: taskRuntimeResolution.reason ?? reason,
        code: 'RUNTIME_UNAVAILABLE',
        source: 'task_executor'
      })
      const failure =
        inner.kind === 'unknown' || inner.kind === 'agent_execution_failed'
          ? { ...inner, kind: 'engine_unavailable' as const, retryable: false }
          : { ...inner, retryable: false }
      throw attachEngineFailure(
        new TaskRuntimeUnavailable(targetRuntime, taskRuntimeResolution.source, reason),
        failure
      )
    }
    throw attachTaskExecutorFailure(new Error(reason), binding.runtimeId, 'engine_unavailable')
  }

  // The resolved runtime still passes capability passport, workspace and session gates below;
  // any gap blocks execution rather than switching to another engine.
  const runtimeGap = executionRuntimeGapReason(
    task,
    binding.runtimeId,
    hostRuntimeAdapterCapabilityOptions(store, binding.runtimeId)
  )
  if (runtimeGap) {
    const resolutionSource = taskRuntimeResolution?.source ?? 'role_binding'
    const reason = `${runtimeGap}（解析来源 ${resolutionSource}，目标 Runtime ${binding.runtimeId}）`
    store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: task.agentRole,
      reason,
      summary: reason
    })
    throw attachTaskExecutorFailure(new Error(reason), binding.runtimeId, 'engine_unavailable')
  }
  if (
    dispatch.kind === 'run' &&
    dispatch.execution.runtimeMode === 'native_session' &&
    !options.agentSessions
  ) {
    const reason =
      `原生 Session 执行需要 AgentSessionService（当前执行入口未提供），不能开始，也不会退回一次性 CLI（解析来源 ${taskRuntimeResolution?.source ?? 'role_binding'}，目标 Runtime ${binding.runtimeId}）`
    store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: task.agentRole,
      reason,
      summary: reason
    })
    throw attachTaskExecutorFailure(new Error(reason), binding.runtimeId, 'engine_unavailable')
  }

  let executorId = dispatch.executorId

  const explicitParent = Boolean(options.parentSessionId || options.parentTurnId)
  const hostTurnId = explicitParent
    ? null
    : (currentTurnId(task.projectId) ?? currentDelegatedTurn(task.projectId))
  const parentSessionId = options.parentSessionId
  const parentTurnId = options.parentTurnId ?? hostTurnId ?? undefined
  const childContext = (parentSessionId || parentTurnId) && (explicitParent || Boolean(task.execution))
    ? buildChildSessionContext(store, {
        projectId: task.projectId,
        taskId: task.id,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(parentTurnId ? { parentTurnId } : {})
      })
    : null

  // 2. Same dependency gate as the scheduler: missing, review, rejected and
  //    version-mismatched parents do not start a run that is left active.
  const dependency = evaluateDependency(store, task)
  if (!dependency.satisfied) {
    const blockedReason = dependency.blockedReason ?? '等待上游任务完成'
    const detail = dependency.detail ?? blockedReason

    const run = store.createAgentRun({
      taskId: task.id,
      projectId: task.projectId,
      agentRole: task.agentRole,
      runtimeId: binding.runtimeId,
      modelUsed: binding.modelOverride,
      triggeredBy,
      status: 'failed',
      retryOfRunId: retryOfRunId ?? null
    })
    const finishedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      errorMessage: detail,
      finishedAt: nowIso()
    })

    // Set the block through the status transition. A full task update would
    // rewrite parent_task_id and fail when that parent row is already gone.
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: task.agentRole,
      reason: blockedReason,
      summary: detail
    })

    return { task: blockedTask, run: finishedRun }
  }

  // AA-05-R：显式 resumeFromCheckpointId 才走续跑闸门。闸门（evaluate → 原子 claim）
  // 全部通过之前不创建新的 AgentRun / 不改任务状态；任何阻断都不产生「隐藏成功 run」。
  let resumeGate: {
    preparation: Extract<WorkerCheckpointResumePreparation, { allowed: true }>
    facts: GenericAgentCheckpointFacts
    state: WorkerWorkspaceResumeState
  } | null = null
  if (options.resumeFromCheckpointId) {
    if (executorId !== 'generic_agent' || dispatch.kind !== 'run') {
      throw new Error('resumeFromCheckpointId 只支持 generic_agent 的 Worker 检查点续跑')
    }
    const resumeOptions = options.resume ?? {}
    const nowMs = resumeOptions.nowMs ?? Date.now()
    const leaseMs = resumeOptions.leaseMs ?? DEFAULT_WORKER_CHECKPOINT_LEASE_MS
    if (!Number.isFinite(leaseMs) || leaseMs < 1) throw new Error('resume.leaseMs 必须是正整数')
    if (
      resumeOptions.attemptCostUsd !== undefined &&
      (!Number.isFinite(resumeOptions.attemptCostUsd) || resumeOptions.attemptCostUsd < 0)
    ) {
      throw new Error('resume.attemptCostUsd 必须是非负有限数字')
    }
    if (options.attemptBudget) {
      for (const value of [
        options.attemptBudget.maxToolTurns,
        options.attemptBudget.maxActionsPerRun,
        options.attemptBudget.maxWallClockMs
      ]) {
        if (value !== undefined && (!Number.isFinite(value) || value < 1)) {
          throw new Error('attemptBudget 的额度必须是正整数')
        }
      }
    }
    const execution = dispatch.execution
    const resumeSnapshot = latestTaskArtifactInputSnapshot(store, task.id)?.items
    const facts = genericAgentCheckpointFacts({
      store,
      task,
      execution,
      binding,
      skills,
      ...(task.execution?.artifactBindings?.length && resumeSnapshot
        ? { artifactInputSnapshot: resumeSnapshot }
        : {})
    })
    const prepared = prepareWorkerCheckpointResume(store, {
      projectId: task.projectId,
      taskId: task.id,
      nowMs,
      owner: resumeOptions.owner ?? `worker-resume:${randomUUID()}`,
      leaseMs,
      inputVersion: facts.inputVersion,
      policyFingerprint: facts.policyFingerprint,
      configFingerprint: facts.configFingerprint,
      budget: facts.budget,
      checkpointId: options.resumeFromCheckpointId,
      ...(resumeOptions.newProgress !== undefined ? { newProgress: resumeOptions.newProgress } : {}),
      ...(resumeOptions.externalReceipts !== undefined ? { externalReceipts: resumeOptions.externalReceipts } : {}),
      ...(resumeOptions.reconciledCostUsd !== undefined ? { reconciledCostUsd: resumeOptions.reconciledCostUsd } : {})
    })
    if (!prepared.allowed) {
      throw new WorkerCheckpointResumeBlockedError({
        code: prepared.code,
        reason: prepared.reason,
        checkpointId: prepared.checkpoint?.id ?? null
      })
    }
    const stateResult = inspectGenericAgentCheckpointResumeState({
      store,
      task,
      execution,
      checkpoint: prepared.checkpoint,
      ...(task.execution?.artifactBindings?.length && resumeSnapshot
        ? { artifactInputSnapshot: resumeSnapshot }
        : {})
    })
    if (!stateResult.ok) {
      finishRunCheckpoint(store, prepared.lease, 'waiting', {
        reason: `${stateResult.code}: ${stateResult.reason}`,
        nowMs
      })
      throw new WorkerCheckpointResumeBlockedError({
        code: stateResult.code,
        reason: stateResult.reason,
        checkpointId: prepared.checkpoint.id
      })
    }
    resumeGate = { preparation: prepared, facts, state: stateResult.state }
  }

  const priorStatus = task.status
  const hasPriorProgress = Boolean(
    task.targetArtifactId ||
      store.listTaskArtifacts(task.id).length > 0 ||
      task.outputSummary ||
      priorStatus === 'running' ||
      priorStatus === 'review'
  )

  let claimed: ReturnType<typeof claimTaskRun>
  try {
    claimed = claimTaskRun(store, {
      task,
      snapshot: claimSnapshot,
      actor: task.agentRole,
      reason: retryOfRunId ? `重试执行（原记录 ${retryOfRunId}）` : '启动真实执行器',
      run: {
        projectId: task.projectId,
        agentRole: task.agentRole,
        runtimeId: binding.runtimeId,
        modelUsed: binding.modelOverride,
        triggeredBy,
        retryOfRunId: retryOfRunId ?? null
      },
      ...(task.execution?.artifactBindings?.length
        ? {
            artifactInputSnapshot: (current: Task) => {
              if (!current.execution?.artifactBindings?.length) {
                throw new Error('ARTIFACT_BINDING_INVALID：任务输入端口绑定在领取时已变化')
              }
              const resolved = resolveTaskArtifactBindings(store, current, current.execution)
              if (!resolved.ok) throw new Error(`[${resolved.code}] ${resolved.reason}`)
              const dependencyDigest = store.listTaskDependencies(current.id)
                .map((dependency) => `${dependency.ordinal}:${dependency.sourceMask}:${dependency.upstreamTaskId}`)
                .join('|')
              return {
                executionRevision: current.updatedAt,
                dependencyDigest,
                baselineVersion: getWorkOrderTaskLink(store, current.id)?.baselineVersion ?? null,
                items: resolved.snapshots
              }
            }
          }
        : {}),
      ...(options.beforeClaim ? { beforeClaim: options.beforeClaim } : {})
    })
  } catch (error) {
    if (resumeGate) {
      finishRunCheckpoint(store, resumeGate.preparation.lease, 'waiting', {
        reason: error instanceof Error ? error.message : String(error)
      })
    }
    throw error
  }
  task = claimed.task
  dispatch = classifyExecution(task)
  if (dispatch.kind === 'legacy_unsupported' || dispatch.kind === 'human' || dispatch.kind === 'blocked') {
    throw new Error(`该 Agent (${task.agentRole}) 尚未接入真实执行器`)
  }
  executorId = dispatch.executorId
  const initialRun = claimed.fence

  // Allocate run workspace/log & register active AbortController only after the atomic claim.
  const runWorkDir = join(dataDir, 'runs', initialRun.id)
  const logPath = join(runWorkDir, 'run.log')
  mkdirSync(runWorkDir, { recursive: true })
  appendExecutorLog(
    logPath,
    `[executor] start run=${initialRun.id} task=${task.id} role=${task.agentRole} executor=${executorId} runtime=${binding.runtimeId}${
      binding.modelOverride ? ` model=${binding.modelOverride}` : ''
    } cost=unknown`
  )

  const run = store.updateAgentRun(initialRun.id, { logPath })
  const artifactInputSnapshot: ArtifactInputSnapshotRecord | null =
    getArtifactInputSnapshotByOwner(store, 'agent_run', run.id)
  const controller = registerActiveRun(run.id)
  const isNativeSessionRun =
    dispatch.kind === 'run' && dispatch.execution.runtimeMode === 'native_session'
  // 旧 CLI 默认初始证据：执行尚未启动子进程；cli-runner 在真正 spawn 后覆盖为「已启动、未确认退出」。
  setLocalProcessStopEvidence(controller.signal, {
    started: false,
    processExited: true,
    detail: '旧 CLI 执行尚未启动子进程'
  })
  // Stop Run：取消信号到达时立即要求会话服务停止该 Run 的实际执行；
  // cancelTaskRun 已先持久化阻断再 abort，执行器 catch 再按 StopResult 决定资源释放。
  const stopRunOnAbort = (): void => {
    if (!isNativeSessionRun) return
    const sessions = options.agentSessions
    if (!sessions || typeof sessions.stopRun !== 'function') return
    void sessions.stopRun(run.id, { timeoutMs: 5_000 }).catch(() => undefined)
  }
  if (controller.signal.aborted) {
    stopRunOnAbort()
  } else {
    controller.signal.addEventListener('abort', stopRunOnAbort, { once: true })
  }
  let activeResumeLease: RunCheckpointLease | null = null
  let collaboration: ExecutorWorkerCollaboration | null = null
  let collaborationOutcome: 'completed' | 'cancelled' = 'cancelled'
  let holdCollaborationForStop = false
  const collaborationNowMs = (): number => options.collaboration?.nowMs?.() ?? Date.now()
  const finalizeResumeLease = (
    status: 'completed' | 'waiting' | 'cancelled',
    reason?: string
  ): void => {
    if (!activeResumeLease) return
    const lease = activeResumeLease
    activeResumeLease = null
    try {
      const finished = reason
        ? finishRunCheckpoint(store, lease, status, { reason })
        : finishRunCheckpoint(store, lease, status)
      appendExecutorLog(
        logPath,
        finished
          ? `[checkpoint] resume lease finalized status=${status} checkpoint=${finished.id} leaseVersion=${lease.leaseVersion}`
          : `[checkpoint] resume lease stale: finalize rejected leaseVersion=${lease.leaseVersion}`
      )
    } catch (error) {
      appendExecutorLog(logPath, `[checkpoint] resume lease finalize failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  try {
    if (controller.signal.aborted) {
      throw createAbortError('Run cancelled before execution started')
    }

    // AA-08-X：先领取独立 Worker scope（独立目录/输入版本/预算）与 account 资源租约，
    // 再进入原任务授权/guardrail 执行。领不到租约时任务进入可解释的等待，不调用模型。
    const collaborationStart = beginExecutorWorkerCollaboration(store, {
      task,
      run,
      workspaceDir: runWorkDir,
      nowMs: collaborationNowMs(),
      timeoutMs: GENERIC_AGENT_TIMEOUT_MS,
      ...(options.collaboration?.leaseTtlMs !== undefined
        ? { leaseTtlMs: options.collaboration.leaseTtlMs }
        : {})
    })
    if (collaborationStart.kind === 'blocked') {
      appendExecutorLog(
        logPath,
        `[collab] account lease busy: holder=${collaborationStart.holder.scopeId} fence=${collaborationStart.holder.fence}`
      )
      const blockedRun = store.updateAgentRun(run.id, {
        status: 'failed',
        errorMessage: collaborationStart.reason,
        summary: collaborationStart.reason,
        finishedAt: nowIso()
      })
      const blockedTask = store.transitionTask({
        taskId: task.id,
        toStatus: 'needs_you',
        actor: task.agentRole,
        reason: collaborationStart.reason,
        summary: collaborationStart.reason
      })
      if (resumeGate) {
        try {
          finishRunCheckpoint(store, resumeGate.preparation.lease, 'waiting', {
            reason: collaborationStart.reason
          })
        } catch (error) {
          appendExecutorLog(
            logPath,
            `[checkpoint] lease-busy finalize failed: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
      return { task: blockedTask, run: blockedRun }
    }
    if (collaborationStart.kind === 'started') {
      collaboration = collaborationStart.collaboration
      appendExecutorLog(
        logPath,
        `[collab] scope=${collaboration.scope.id} workspace=${collaboration.scope.workspaceDir} inputVersion=${collaboration.scope.inputVersion} lease=${collaboration.lease ? collaboration.lease.resourceKind + ':' + collaboration.lease.resourceKey + ' fence=' + collaboration.lease.fence : 'none'}`
      )
    } else if (collaborationStart.reason !== 'not_generic_agent') {
      appendExecutorLog(logPath, `[collab] skipped: ${collaborationStart.reason}`)
    }

    if (controller.signal.aborted) {
      throw createAbortError('Run cancelled before execution started')
    }

    let result: { task: Task; run: AgentRun }
    if (executorId === 'generic_agent') {
      const execution = dispatch.kind === 'run' ? dispatch.execution : null
      if (!execution) {
        throw new Error('通用执行缺少执行契约，不会改走视频复刻')
      }
      const activeCollaboration = collaboration
      const collaborationGuard: GenericAgentCollaborationGuard | undefined = activeCollaboration
        ? {
            browserWorker: {
              scopeId: activeCollaboration.scope.id,
              workerId: activeCollaboration.scope.workerId,
              collaborationScopeId: activeCollaboration.scope.orderId,
              orderId: activeCollaboration.scope.orderId
            },
            beforeStep: () => {
              renewExecutorWorkerCollaborationLease(store, activeCollaboration, collaborationNowMs())
              assertExecutorWorkerCollaborationInputVersion(store, activeCollaboration)
            },
            beforeCommit: () => {
              assertExecutorWorkerCollaborationLeaseHeld(store, activeCollaboration, collaborationNowMs())
              assertExecutorWorkerCollaborationInputVersion(store, activeCollaboration)
            },
            onUsage: (usage) =>
              syncExecutorWorkerCollaborationUsage(store, activeCollaboration, usage, collaborationNowMs())
          }
        : undefined
      let attemptLimits: WorkerCheckpointAttemptLimits | undefined
      let checkpointResume: GenericAgentCheckpointResumeExecution | undefined
      if (resumeGate) {
        const { preparation, facts, state } = resumeGate
        const baseContext = workerCheckpointContextFromResume({
          projectId: task.projectId,
          taskId: task.id,
          runId: run.id,
          inputVersion: facts.inputVersion,
          policyFingerprint: facts.policyFingerprint,
          configFingerprint: facts.configFingerprint,
          budget: facts.budget,
          resume: preparation
        })
        const begun = beginResumedWorkerWorkspaceAttempt(store, {
          context: baseContext,
          checkpoint: preparation.checkpoint,
          lease: preparation.lease
        })
        activeResumeLease = begun.lease
        checkpointResume = {
          context: { ...baseContext, lease: activeResumeLease },
          lease: activeResumeLease,
          state,
          ...(options.resume?.attemptCostUsd !== undefined
            ? { attemptCostUsd: options.resume.attemptCostUsd }
            : {})
        }
        attemptLimits = capWorkerAttemptLimits(preparation.attemptLimits, options.attemptBudget)
        appendExecutorLog(
          logPath,
          `[checkpoint] resume checkpoint=${preparation.checkpoint.id} seq=${preparation.checkpoint.seq} leaseVersion=${activeResumeLease.leaseVersion} attemptTurns=${attemptLimits.maxToolTurns ?? 'n/a'}`
        )
      } else if (options.attemptBudget) {
        const factsForLimits = genericAgentCheckpointFacts({
          store,
          task,
          execution,
          binding,
          skills,
          ...(artifactInputSnapshot ? { artifactInputSnapshot: artifactInputSnapshot.items } : {})
        })
        attemptLimits = capWorkerAttemptLimits(attemptLimitsFromBudget(factsForLimits.budget), options.attemptBudget)
        appendExecutorLog(
          logPath,
          `[checkpoint] attemptBudget turns=${attemptLimits.maxToolTurns ?? 'n/a'} actions=${attemptLimits.maxActionsPerRun ?? 'n/a'} wallClockMs=${attemptLimits.maxWallClockMs ?? 'n/a'}`
        )
      }
      result = await executeGenericAgentTask({
        store,
        guardrails,
        task,
        execution,
        run,
        binding,
        runWorkDir,
        logPath,
        signal: controller.signal,
        cliRunner,
        skills,
        pauseForGuardrail: (decision) => pauseTaskForGuardrail({ store, task, run, decision }),
        ...(attemptLimits ? { attemptLimits } : {}),
        ...(checkpointResume ? { checkpointResume } : {}),
        ...(collaborationGuard ? { collaborationGuard } : {}),
        ...(artifactInputSnapshot ? { artifactInputSnapshot: artifactInputSnapshot.items } : {}),
        ...(options.agentSessions ? { agentSessions: options.agentSessions } : {}),
        ...(options.featureVerification ? { featureVerification: options.featureVerification } : {}),
        ...(childContext ? { childContextText: childContext.promptText } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(parentTurnId ? { parentTurnId } : {})
      })
    } else if (dispatch.kind === 'run' && executorId === 'govuk_source_capture') {
      const sourceCollaboration = collaboration
      result = await executeGovukSourceTask({store,guardrails,task,run,runWorkDir,signal:controller.signal,...(sourceCollaboration ? {assertCollaboration:()=>{assertExecutorWorkerCollaborationLeaseHeld(store,sourceCollaboration,collaborationNowMs());assertExecutorWorkerCollaborationInputVersion(store,sourceCollaboration)}}:{}),...(options.govukSourceCaptureOverride ? {captureOverride:options.govukSourceCaptureOverride}:{})})
    } else if (dispatch.kind === 'run' && executorId === 'video_assembly') {
      result = await executeVideoAssembly({
        store,
        guardrails,
        task,
        run,
        execution: dispatch.execution,
        runWorkDir,
        signal: controller.signal,
        ...(artifactInputSnapshot ? { artifactInputSnapshot: artifactInputSnapshot.items } : {})
      })
    } else if (executorId === 'video_research') {
      result = await executeResearchTask({
        store,
        guardrails,
        dataDir,
        task,
        run,
        binding,
        runWorkDir,
        logPath,
        signal: controller.signal,
        cliRunner,
        skills
      })
    } else if (executorId === 'video_replication') {
      result = await executeCreativeTask({
        store,
        guardrails,
        dataDir,
        task,
        run,
        binding,
        runWorkDir,
        logPath,
        signal: controller.signal,
        cliRunner,
        mmxGeneratorOverride,
        skills
      })
    } else if (executorId === 'video_compliance') {
      result = await executeComplianceTask({
        store,
        guardrails,
        task,
        run,
        binding,
        runWorkDir,
        logPath,
        signal: controller.signal,
        cliRunner,
        skills
      })
    } else {
      throw new Error(`没有匹配的执行能力：${executorId}。不会改走视频复刻或带货。`)
    }

    appendExecutorLog(
      logPath,
      `[executor] finished run=${run.id} status=${result.run.status} taskStatus=${result.task.status}`
    )
    if (collaboration && result.run.status === 'succeeded') collaborationOutcome = 'completed'
    finalizeResumeLease(result.run.status === 'succeeded' ? 'completed' : 'waiting')
    return result
  } catch (err) {
    const userStop = controller.signal.aborted || isAbortError(err)
    const timeoutStop = err instanceof Error && err.name === 'TimeoutError'
    const unknownStop = isUnknownStopError(err)
    const timeoutEvidence =
      isTimeoutStopError(err) && getLocalProcessStopEvidence(controller.signal)?.timedOut === true
    if (userStop || timeoutStop || unknownStop || timeoutEvidence) {
      const sessions = options.agentSessions
      const isNativeSession = isNativeSessionRun
      let stopForDecision: AgentRunStopResult
      if (!userStop) {
        // 系统自动超时/执行状态未知与用户主动停止遵循同一套资源保护：先持久化阻断，再请求/核实停止。
        const preliminaryOutcome = timeoutStop || timeoutEvidence ? 'timeout' : 'unknown'
        try {
          setAgentRunStopBlock(
            store,
            run.id,
            `停止未确认（${preliminaryOutcome}）：系统自动超时或执行状态未知，等待停止与在途结算确认`,
            nowIso()
          )
        } catch (error) {
          appendExecutorLog(
            logPath,
            `[executor] preliminary stop-block persist failed run=${run.id}: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
      if (isNativeSession) {
        let stop: AgentRunStopResult | null = null
        if (sessions && typeof sessions.getRunStopResult === 'function') {
          stop = sessions.getRunStopResult(run.id) ?? null
        }
        if (!stop && sessions && typeof sessions.stopRun === 'function') {
          try {
            stop = (await sessions.stopRun(run.id, { timeoutMs: 5_000 })) ?? null
          } catch (error) {
            appendExecutorLog(
              logPath,
              `[executor] stopRun call failed run=${run.id}: ${error instanceof Error ? error.message : String(error)}`
            )
          }
        }
        stopForDecision = stop ?? {
          runId: run.id,
          outcome: 'unknown',
          scope: 'session',
          confirmed: false,
          mechanism: 'none',
          descendants: 'unknown',
          stage: 'unknown',
          inFlight: 'pending',
          detail: 'native session stop result unavailable'
        }
      } else {
        // 旧 CLI 一次性执行器：统一按 cli-runner 记录的子进程退出确认证据判定，不再构造 local_close confirmed:true。
        stopForDecision = buildLocalProcessStopResult(
          run.id,
          getLocalProcessStopEvidence(controller.signal)
        )
      }

      const stopDisposition = classifyAgentRunStop(stopForDecision)
      if (stopDisposition === 'unconfirmed' || stopDisposition === 'in_flight') {
        // 停止未知或仍有在途操作未结算：保留待核实状态，不把 Task 回退 todo、不自动重试、
        // 不释放/转交 Worker 资源租约；阻断状态留给人工核实后显式对账。
        holdCollaborationForStop = true
        const outcome = stopForDecision.outcome
        const detail =
          stopForDecision.detail ??
          (stopDisposition === 'in_flight'
            ? `停止后在途操作未结算（${outcome}）`
            : `停止结果未确认（${outcome}）`)
        const summary =
          stopDisposition === 'in_flight'
            ? `在途操作未结算（${outcome}）：保留待核实，不自动重试`
            : `停止未确认（${outcome}）：保留待核实，不自动重试`
        const stopBlockReason = `${summary}；${detail}`
        appendExecutorLog(
          logPath,
          `[executor] stop held run=${run.id} disposition=${stopDisposition} outcome=${outcome} detail=${detail}`
        )
        // 先确保停止阻断事实落在 AgentRun 上；即使后续协作阻断写入失败，也不能退化成可派工。
        try {
          setAgentRunStopBlock(store, run.id, stopBlockReason)
        } catch (error) {
          appendExecutorLog(
            logPath,
            `[executor] run stop-block persist failed run=${run.id}: ${error instanceof Error ? error.message : String(error)}`
          )
        }
        if (collaboration) {
          try {
            const blockedLeases = holdExecutorWorkerCollaborationForStop(store, collaboration, {
              reason: stopBlockReason,
              stopDisposition,
              nowMs: collaborationNowMs()
            })
            appendExecutorLog(
              logPath,
              `[collab] scope=${collaboration.scope.id} stop-held disposition=${stopDisposition} blockedLeases=${blockedLeases.length}`
            )
          } catch (error) {
            appendExecutorLog(
              logPath,
              `[collab] stop-hold failed: ${error instanceof Error ? error.message : String(error)}`
            )
            // 兜底：协作阻断写入失败时，直接用最小写入给该 Run 的 held 租约加释放阻断并补写 Run 阻断事实。
            try {
              const now = nowIso()
              withTransaction(store, () => {
                store.db
                  .prepare(
                    'UPDATE agent_runs SET stop_blocked_reason = COALESCE(stop_blocked_reason, ?), stop_blocked_at = COALESCE(stop_blocked_at, ?) WHERE id = ?'
                  )
                  .run(stopBlockReason, now, run.id)
                const heldRows = store.db
                  .prepare(
                    "SELECT id FROM collab_resource_leases WHERE status = 'held' AND scope_id IN (SELECT id FROM collab_worker_scopes WHERE run_id = ? AND status = 'active')"
                  )
                  .all(run.id) as Array<Record<string, unknown>>
                for (const heldRow of heldRows) {
                  store.db
                    .prepare(
                      'UPDATE collab_resource_leases SET release_blocked_reason = COALESCE(release_blocked_reason, ?), release_blocked_at = COALESCE(release_blocked_at, ?), updated_at = ? WHERE id = ?'
                    )
                    .run(stopBlockReason, now, now, String(heldRow.id))
                }
              })
            } catch (fallbackError) {
              appendExecutorLog(
                logPath,
                `[collab] stop-hold fallback failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`
              )
            }
          }
        }
        const latestRun = store.getAgentRun(run.id)
        const failedRun =
          latestRun && latestRun.status === 'failed'
            ? latestRun
            : store.updateAgentRun(run.id, {
                status: 'failed',
                summary,
                errorMessage: `${summary}；${detail}`,
                finishedAt: nowIso()
              })
        const blockedTask = store.transitionTask({
          taskId: task.id,
          toStatus: 'needs_you',
          actor: task.agentRole,
          reason: `${summary}（Run ${run.id}）`,
          summary: detail
        })
        store.recordActivity({
          projectId: task.projectId,
          accountTrackId: task.accountTrackId,
          taskId: task.id,
          actor: task.agentRole,
          action: 'agent_run.stop_unconfirmed',
          eventType: 'run_stop_unconfirmed',
          decision: 'blocked',
          reason: summary,
          metadata: {
            runId: run.id,
            runtimeId: binding.runtimeId,
            stopOutcome: outcome,
            stopDisposition,
            stopScope: stopForDecision.scope,
            stopMechanism: stopForDecision.mechanism,
            stopDescendants: stopForDecision.descendants,
            stopStage: stopForDecision.stage,
            stopInFlight: stopForDecision.inFlight,
            confirmed: stopForDecision.confirmed,
            resourcesHeld: Boolean(collaboration),
            detail
          }
        })
        finalizeResumeLease('waiting', `${summary}：${detail}`)
        return { task: blockedTask, run: failedRun }
      }

      // 停止已确认且 inFlight 已结算：先解除写前持久化阻断，再由后续收尾更新 Run/Task 并释放资源。
      try {
        clearAgentRunStopBlock(store, run.id)
        clearWorkerRunLeaseRelease(store, { runId: run.id, now: nowIso() })
      } catch (error) {
        holdCollaborationForStop = true
        appendExecutorLog(
          logPath,
          `[executor] stop-block clear failed run=${run.id}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (userStop) {
        appendExecutorLog(logPath, `[executor] cancelled run=${run.id}; reverting task without failure`)
        const latestRun = store.getAgentRun(run.id)
        const cancelledRun =
          latestRun && latestRun.status === 'cancelled'
            ? latestRun
            : store.updateAgentRun(run.id, {
                status: 'cancelled',
                summary: '执行已被用户取消',
                finishedAt: nowIso()
              })

        // A cancelled run must not leave the task looking in-progress with no active run.
        const revertStatus: TaskStatus = 'todo'
        const revertedTask = store.transitionTask({
          taskId: task.id,
          toStatus: revertStatus,
          actor: task.agentRole,
          reason: `执行记录 ${run.id} 已取消，已回退状态并保留历史产物`
        })

        store.recordActivity({
          projectId: task.projectId,
          accountTrackId: task.accountTrackId,
          taskId: task.id,
          actor: task.agentRole,
          action: 'agent_run.cancelled',
          eventType: 'run_cancelled',
          decision: 'allowed',
          reason: `执行记录 ${run.id} 已取消，任务已恢复为 ${revertStatus}`,
          metadata: {
            runId: run.id,
            runtimeId: binding.runtimeId,
            revertedStatus: revertStatus,
            stopOutcome: stopForDecision.outcome,
            stopScope: stopForDecision.scope,
            stopMechanism: stopForDecision.mechanism,
            stopDescendants: stopForDecision.descendants,
            stopStage: stopForDecision.stage,
            stopInFlight: stopForDecision.inFlight
          }
        })

        finalizeResumeLease('cancelled')
        return { task: revertedTask, run: cancelledRun }
      }
      // 自动超时/停止状态未知已通过同一停止判定确认停止：不标记为取消，按普通失败路径收尾并释放资源。
      appendExecutorLog(
        logPath,
        `[executor] timeout/unknown stop confirmed run=${run.id} outcome=${stopForDecision.outcome}; recording failure`
      )
    }

    const errMsg = err instanceof Error ? err.message : String(err)
    ensureEngineFailureAttached(err, { runtime: binding.runtimeId, source: 'task_executor' })
    appendExecutorLog(logPath, `[executor] failed run=${run.id} error=${errMsg}`)
    const failedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      errorMessage: errMsg,
      finishedAt: nowIso()
    })
    try {
      store.transitionTask({
        taskId: task.id,
        toStatus: 'failed',
        actor: task.agentRole,
        reason: errMsg,
        summary: errMsg
      })
    } catch {
      // The task may refuse 'failed' (e.g. concurrently cancelled mid-run);
      // the failed run record above already captures the outcome.
    }
    if (!retryOfRunId) {
      store.db
        .prepare('UPDATE tasks SET retry_count = retry_count + 1, updated_at = ? WHERE id = ?')
        .run(nowIso(), task.id)
    }
    const failedTask = store.getTask(task.id)!
    finalizeResumeLease('waiting')
    return { task: failedTask, run: failedRun }
  } finally {
    if (collaboration) {
      if (holdCollaborationForStop) {
        appendExecutorLog(
          logPath,
          `[collab] scope=${collaboration.scope.id} kept active with release-blocked leases; awaiting manual reconciliation`
        )
      } else {
        try {
          const closedScope = finishExecutorWorkerCollaboration(store, collaboration, {
            outcome: collaborationOutcome,
            nowMs: collaborationNowMs()
          })
          appendExecutorLog(
            logPath,
            `[collab] scope=${closedScope.id} closed=${closedScope.status} usage=${JSON.stringify(closedScope.usage)}`
          )
          if (isMainRpcAvailable()) {
            // BrowserHarness is in Main: proactively invalidate this Worker's
            // browser_page execution handles after its WorkerScope is closed.
            void callMainRpc(BROWSER_MAIN_RPC_METHODS.WORKER_ENDED, {
              workerScopeId: closedScope.id
            }, 2_000).catch(() => undefined)
          }
        } catch (error) {
          appendExecutorLog(
            logPath,
            `[collab] scope close failed: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
    controller.signal.removeEventListener('abort', stopRunOnAbort)
    if (activeResumeLease) finalizeResumeLease('waiting')
    unregisterActiveRun(run.id)
  }
}

export function resolveResearchBenchmark(
  store: AdeStore,
  task: Task
): { benchmarkId: string | null; reason: string | null } {
  if (task.benchmarkId) {
    const bound = store.getBenchmark(task.benchmarkId)
    if (!bound) return { benchmarkId: null, reason: `指定的竞品记录不存在：${task.benchmarkId}` }
    if (bound.projectId !== task.projectId) {
      return { benchmarkId: null, reason: `竞品记录 ${bound.id} 不属于当前项目` }
    }
    if (!bound.sourceUrl || !existsSync(bound.sourceUrl)) {
      return {
        benchmarkId: null,
        reason: `竞品记录 ${bound.id} 的本地视频不存在，请重新绑定，不能改用其他竞品`
      }
    }
    return { benchmarkId: bound.id, reason: null }
  }
  const local = store
    .listBenchmarks(task.projectId)
    .filter((item) => Boolean(item.sourceUrl && existsSync(item.sourceUrl)))
  if (local.length === 1) return { benchmarkId: local[0].id, reason: null }
  if (local.length === 0) {
    return { benchmarkId: null, reason: '缺少本地竞品视频，请先在素材工坊导入竞品视频' }
  }
  return {
    benchmarkId: null,
    reason: `项目里有 ${local.length} 条本地竞品视频（${local.map((item) => item.id).join('、')}），必须明确指定 benchmarkId，不能默认取第一条`
  }
}

export function resolveCreativeBenchmark(
  store: AdeStore,
  task: Task
): { benchmarkId: string | null; reason: string | null } {
  const accept = (id: string | null | undefined): { benchmarkId: string | null; reason: string | null } | null => {
    if (!id) return null
    const bound = store.getBenchmark(id)
    if (!bound) return { benchmarkId: null, reason: `指定的分镜蓝图不存在：${id}` }
    if (bound.projectId !== task.projectId) {
      return { benchmarkId: null, reason: `分镜蓝图 ${bound.id} 不属于当前项目` }
    }
    if (!bound.blueprintJson) {
      return { benchmarkId: null, reason: `分镜蓝图 ${bound.id} 还没有 blueprint，不能改用其他蓝图` }
    }
    return { benchmarkId: bound.id, reason: null }
  }

  if (task.benchmarkId) {
    return (
      accept(task.benchmarkId) ?? {
        benchmarkId: null,
        reason: '缺少竞品分镜蓝图，请先在素材工坊完成拆解或关联蓝图'
      }
    )
  }
  if (task.parentTaskId) {
    const parent = store.getTask(task.parentTaskId)
    const fromParent = accept(parent?.benchmarkId)
    if (fromParent) return fromParent
  }
  const withBlueprint = store.listBenchmarks(task.projectId).filter((item) => Boolean(item.blueprintJson))
  if (withBlueprint.length === 1) return { benchmarkId: withBlueprint[0].id, reason: null }
  if (withBlueprint.length === 0) {
    return { benchmarkId: null, reason: '缺少竞品分镜蓝图，请先在素材工坊完成拆解或关联蓝图' }
  }
  return {
    benchmarkId: null,
    reason: `项目里有 ${withBlueprint.length} 条分镜蓝图（${withBlueprint.map((item) => item.id).join('、')}），必须明确指定 benchmarkId，不能默认取第一条`
  }
}

function specialistPrompt(store: AdeStore, task: Task, prompt: string): string {
  const member = resolveTaskAgentMember(store, task)
  return member ? withMemberInstructions(prompt, memberInstructions(store, task.projectId, member.id)) : prompt
}

async function executeResearchTask(ctx: {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  task: Task
  run: AgentRun
  binding: RuntimeBinding
  runWorkDir: string
  logPath: string
  signal: AbortSignal
  cliRunner: typeof runStructuredCli
  skills?: SkillMeta[]
}): Promise<{ task: Task; run: AgentRun }> {
  const {
    store,
    guardrails,
    dataDir,
    task,
    run,
    binding,
    runWorkDir,
    logPath,
    signal,
    cliRunner,
    skills
  } = ctx

  // 仅作为预算预检的估价；执行器不再把估价记成实际花费
  const estimatedCostUsd = resolveTaskEstimatedCost(task, 'fast_clone_blueprint')
  const decision = guardrails.check({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    skuId: task.skuId,
    taskId: task.id,
    agentRole: task.agentRole,
    toolName: 'fast_clone_blueprint',
    estimatedCostUsd
  })
  if (!decision.allowed) {
    if (decision.requiresApproval || decision.approvalKind === 'budget_override') {
      return pauseTaskForGuardrail({ store, task, run, decision })
    }
    throw new Error(`护栏拦截竞品拆解：${decision.reason}`)
  }

  const researchBinding = resolveResearchBenchmark(store, task)
  let benchmark = researchBinding.benchmarkId ? store.getBenchmark(researchBinding.benchmarkId) : null
  if (!benchmark) {
    const blockedReason = researchBinding.reason ?? '缺少本地竞品视频，请先在素材工坊导入竞品视频'
    const failedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      errorMessage: blockedReason,
      finishedAt: nowIso()
    })
    store.updateTask({
      taskId: task.id,
      blockedReason,
      actor: 'research'
    })
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'research',
      reason: blockedReason,
      summary: blockedReason
    })
    return { task: blockedTask, run: failedRun }
  }

  if (task.benchmarkId !== benchmark.id) {
    store.updateTask({ taskId: task.id, benchmarkId: benchmark.id, actor: 'research' })
  }

  const workDir = join(dataDir, 'benchmarks', benchmark.id)
  const blueprint = await analyzeCompetitorVideo({
    benchmarkId: benchmark.id,
    videoPath: benchmark.sourceUrl,
    cloneMode: benchmark.cloneMode,
    workDir
  })

  if (signal.aborted) {
    throw createAbortError('Research run cancelled after local keyframe extraction')
  }

  let modelUsed: string | null = binding.modelOverride
  let keyframeCount = 0
  let enrichedShotCount = 0

  if (isBrainCliRuntime(binding.runtimeId)) {
    const keyframesDir = join(workDir, 'keyframes')
    const keyframePaths = collectKeyframesFromDir(
      keyframesDir,
      blueprint.shots.map((s) => s.keyframePath)
    )
    keyframeCount = countKeyframesInDir(keyframesDir) || keyframePaths.length
    const addDirs = dedupeExistingPaths([dirname(benchmark.sourceUrl), keyframesDir])
    const project = store.getProject(task.projectId)
    const sku = task.skuId ? store.getSku(task.skuId) : null

    const researchPromptLines = [
      '你是跨境短视频带货 Research Agent（Fast Clone 爆款分镜拆解专家）。',
      '请结合提供的竞品视频原片（如支持原生看片）与 1fps 关键帧图片，输出结构化分镜增强 JSON。',
      `项目市场：${project?.market ?? 'SEA'}；类目：${project?.category ?? '未知'}`,
      sku
        ? `主推 SKU：${sku.code} ${sku.name}；卖点：${sku.sellingPoints.join('、') || '无'}`
        : '主推 SKU：未绑定',
      `竞品视频路径：${benchmark.sourceUrl}`,
      task.reviewFeedback ? `验收退回意见（针对这些意见重做）：${task.reviewFeedback}` : '',
      `视频规格：${blueprint.videoMeta.durationSec}s, ${blueprint.videoMeta.width}x${blueprint.videoMeta.height} @ ${blueprint.videoMeta.fps}fps`,
      keyframePaths.length > 0 ? `关键帧路径：${keyframePaths.join(', ')}` : '关键帧路径：无',
      '请保持原有 shotId 列表并丰富每个镜头的 visualDesc、scriptLine、role、slotType（产品特写优先标为 factory_footage_slot）以及 visualLock（mustKeep/mustNot/postOnly）、hookSummary、pacingNotes。',
      `当前基础分镜草稿：${JSON.stringify(
        blueprint.shots.map((s) => ({
          shotId: s.shotId,
          startSec: s.startSec,
          endSec: s.endSec,
          role: s.role,
          slotType: s.slotType,
          visualDesc: s.visualDesc,
          scriptLine: s.scriptLine
        }))
      )}`
    ]
    const references = composeWorkerReferences(
      task,
      skills,
      store.getProject(task.projectId),
      task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
    )
    if (references.text) researchPromptLines.push(references.text)

    appendExecutorLog(
      logPath,
      `[research] invoking CLI runtime=${binding.runtimeId} keyframes=${keyframePaths.length} addDirs=${addDirs.length}`
    )

    store.updateAgentRun(run.id, { promptReferences: references.references })
    const cliRes = await cliRunner({
      runtimeId: binding.runtimeId,
      prompt: specialistPrompt(store, task, researchPromptLines.join('\n')),
      jsonSchema: STORYBOARD_ENRICHMENT_JSON_SCHEMA,
      zodSchema: StoryboardEnrichmentSchema,
      workDir: runWorkDir,
      addDirs,
      imagePaths: keyframePaths,
      modelOverride: binding.modelOverride,
      effort: binding.effort ?? null,
      logPath,
      signal
    })

    if (signal.aborted) {
      throw createAbortError('Research run cancelled after CLI enrichment')
    }

    const enriched = cliRes.data
    modelUsed = cliRes.modelUsed ?? binding.modelOverride
    appendExecutorLog(
      logPath,
      `[research] CLI enriched ${enriched.shots.length} shots (model=${modelUsed ?? 'default'})`
    )

    blueprint.hookSummary = enriched.hookSummary
    blueprint.pacingNotes = enriched.pacingNotes
    blueprint.visualLock = {
      mustKeep:
        enriched.visualLock.mustKeep.length > 0
          ? enriched.visualLock.mustKeep
          : blueprint.visualLock.mustKeep,
      mustNot:
        enriched.visualLock.mustNot.length > 0
          ? enriched.visualLock.mustNot
          : blueprint.visualLock.mustNot,
      postOnly:
        enriched.visualLock.postOnly.length > 0
          ? enriched.visualLock.postOnly
          : blueprint.visualLock.postOnly
    }

    const enrichedById = new Map(enriched.shots.map((s) => [s.shotId.toUpperCase(), s]))
    blueprint.shots = blueprint.shots.map((shot, idx) => {
      const matched =
        enrichedById.get(shot.shotId.toUpperCase()) ??
        (enriched.shots.length === blueprint.shots.length ? enriched.shots[idx] : undefined)
      if (!matched) return shot
      enrichedShotCount += 1
      return {
        ...shot,
        visualDesc: matched.visualDesc,
        scriptLine: matched.scriptLine,
        role: matched.role,
        slotType: matched.slotType
      }
    })

    // 骨架仍来自模板，但镜头描述与口播已由模型根据关键帧改写：如实标注来源
    blueprint.analysisSource = 'model_enriched'
  }

  if (signal.aborted) {
    throw createAbortError('Research run cancelled before persisting blueprint')
  }

  // 无论有没有模型，模板骨架草稿都先存进竞品记录：人工可以在素材工坊接着改
  store.updateBenchmarkBlueprint(benchmark.id, blueprint)

  if (!isBrainCliRuntime(binding.runtimeId)) {
    // 没有模型就不能假装"已完成拆解"：抽帧与骨架草稿已保存供人工接手，
    // 但不登记任何"已验证"产物资产，也不把任务记成完成。
    const blockedReason =
      '竞品拆解需要模型：请为「调研」角色绑定可用的 Agent 后重试，或在素材工坊人工完成分镜'
    const failedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      errorMessage: blockedReason,
      finishedAt: nowIso()
    })
    store.updateTask({
      taskId: task.id,
      benchmarkId: benchmark.id,
      blockedReason,
      actor: 'research'
    })
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'research',
      reason: blockedReason,
      summary: blockedReason
    })
    return { task: blockedTask, run: failedRun }
  }

  // Register a readable evidence artifact for the research task so research completion & traceability are verifiable
  const keyframePath =
    blueprint.shots.find((s) => s.keyframePath && existsSync(s.keyframePath))?.keyframePath ?? null
  const evidencePath = keyframePath ?? benchmark.sourceUrl
  const evidenceKind: Asset['kind'] = keyframePath ? 'product_image' : 'raw_footage'
  const evidenceSha = await computeFileSha256(evidencePath)
  const blueprintHash = createHash('sha256')
    .update(JSON.stringify(blueprint))
    .digest('hex')
  const evidenceAsset = store.createAsset({
    projectId: task.projectId,
    skuId: task.skuId,
    taskId: task.id,
    runId: run.id,
    versionNo: store.getNextAssetVersion(task.id, benchmark.id),
    inputHash: blueprintHash,
    outputLabel: `抽帧证据与分镜蓝图（骨架为模板，镜头描述由 ${binding.runtimeId} 改写）`,
    verificationStatus: 'verified',
    kind: evidenceKind,
    filePath: evidencePath,
    sha256: evidenceSha,
    durationMs: Math.round((blueprint.videoMeta.durationSec || 0) * 1000) || null,
    metadataJson: JSON.stringify({
      benchmarkId: benchmark.id,
      shotsCount: blueprint.shots.length,
      cloneMode: blueprint.mode,
      analysisSource: blueprint.analysisSource,
      runtimeId: binding.runtimeId,
      modelUsed
    })
  })

  store.updateTask({
    taskId: task.id,
    benchmarkId: benchmark.id,
    targetArtifactId: evidenceAsset.id,
    blockedReason: null,
    actor: 'research'
  })

  const summary = `已为竞品视频「${benchmark.title}」抽取 ${keyframeCount} 帧；分镜骨架按片长套用模板，${enrichedShotCount} 镜的画面描述与口播由 ${binding.runtimeId}${modelUsed ? ` / ${modelUsed}` : ''} 根据关键帧改写`

  const finalRun = store.updateAgentRun(run.id, {
    status: 'succeeded',
    modelUsed,
    inputVersion: benchmark.id,
    summary,
    artifactIds: [evidenceAsset.id],
    finishedAt: nowIso()
  })
  const finalTask = store.transitionTask({
    taskId: task.id,
    toStatus: 'done',
    actor: 'research',
    reason: summary,
    summary
  })

  return { task: finalTask, run: finalRun }
}

async function executeCreativeTask(ctx: {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  task: Task
  run: AgentRun
  binding: RuntimeBinding
  runWorkDir: string
  logPath: string
  signal: AbortSignal
  cliRunner: typeof runStructuredCli
  mmxGeneratorOverride?: typeof generateVideoWithMmx
  skills?: SkillMeta[]
}): Promise<{ task: Task; run: AgentRun }> {
  const {
    store,
    guardrails,
    dataDir,
    task,
    run,
    binding,
    runWorkDir,
    logPath,
    signal,
    cliRunner,
    mmxGeneratorOverride,
    skills
  } = ctx

  // 仅作为预算预检的估价；执行器不再把估价记成实际花费
  const estimatedCostUsd = resolveTaskEstimatedCost(task, 'export_jianying_and_ffmpeg')
  const decision = guardrails.check({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    skuId: task.skuId,
    taskId: task.id,
    agentRole: task.agentRole,
    toolName: 'export_jianying_and_ffmpeg',
    estimatedCostUsd
  })
  if (!decision.allowed) {
    if (decision.requiresApproval || decision.approvalKind === 'budget_override') {
      return pauseTaskForGuardrail({ store, task, run, decision })
    }
    throw new Error(`护栏拦截复刻导出：${decision.reason}`)
  }

  const creativeBinding = resolveCreativeBenchmark(store, task)
  let benchmark = creativeBinding.benchmarkId ? store.getBenchmark(creativeBinding.benchmarkId) : null
  if (benchmark && benchmark.projectId !== task.projectId) benchmark = null

  if (!benchmark || !benchmark.blueprintJson) {
    const blockedReason =
      creativeBinding.reason ?? '缺少竞品分镜蓝图，请先在素材工坊完成拆解或关联蓝图'
    const failedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      errorMessage: blockedReason,
      finishedAt: nowIso()
    })
    store.updateTask({
      taskId: task.id,
      blockedReason,
      actor: 'creative'
    })
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'creative',
      reason: blockedReason,
      summary: blockedReason
    })
    return { task: blockedTask, run: failedRun }
  }

  if (task.benchmarkId !== benchmark.id) {
    store.updateTask({ taskId: task.id, benchmarkId: benchmark.id, actor: 'creative' })
  }

  let modelUsed: string | null = binding.modelOverride
  let blueprintForExport = benchmark.blueprintJson ?? ''
  if (isBrainCliRuntime(binding.runtimeId)) {
    // Stored blueprint JSON is external input (IPC casts, no shape validation
    // on write) — fail with a clear error instead of a TypeError deep in the run.
    let blueprint: StoryboardBlueprint
    try {
      blueprint = JSON.parse(benchmark.blueprintJson) as StoryboardBlueprint
      if (!blueprint || !Array.isArray(blueprint.shots)) {
        throw new Error('blueprint.shots 缺失或不是数组')
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(`任务关联的竞品蓝图数据损坏（benchmark ${benchmark.id}）：${reason}`)
    }
    const project = store.getProject(task.projectId)
    const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
    const sku = task.skuId ? store.getSku(task.skuId) : null
    const keyframePaths = dedupeExistingPaths(blueprint.shots.map((s) => s.keyframePath)).slice(0, 6)
    const addDirs = dedupeExistingPaths(keyframePaths.map((p) => dirname(p)))

    const creativePromptLines = [
      '你是跨境短视频带货 Creative Agent，负责针对目标市场与账号阶段润色分镜口播文案 (scriptLine) 与画面描述 (visualDesc)。',
      `项目市场：${project?.market ?? 'SEA'}；类目：${project?.category ?? '未知'}`,
      account
        ? `目标账号：${account.name}（平台：${account.platform}，阶段：${account.stage}）`
        : '目标账号：通用带货账号',
      account?.stage === 'warmup'
        ? '重要合规约束：账号处于 warmup 养号阶段，严禁出现任何小黄车/挂车/购买链接引导！'
        : sku
          ? `主推 SKU：${sku.code} ${sku.name}；核心卖点：${sku.sellingPoints.join('、') || '突出实物体验与性价比'}`
          : '请保持高完播带货节奏与自然口语风格。',
      `任务要求：${task.title} — ${task.description}`,
      task.reviewFeedback ? `验收退回意见（针对这些意见重做，不要重复被退回的问题）：${task.reviewFeedback}` : '',
      `当前分镜：${JSON.stringify(
        blueprint.shots.map((s) => ({
          shotId: s.shotId,
          role: s.role,
          slotType: s.slotType,
          durationSec: s.durationSec,
          visualDesc: s.visualDesc,
          scriptLine: s.scriptLine
        }))
      )}`
    ]
    const references = composeWorkerReferences(
      task,
      skills,
      store.getProject(task.projectId),
      task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
    )
    if (references.text) creativePromptLines.push(references.text)

    const creativePrompt = creativePromptLines.join('\n')

    appendExecutorLog(
      logPath,
      `[creative] invoking CLI runtime=${binding.runtimeId} to polish ${blueprint.shots.length} shots`
    )

    store.updateAgentRun(run.id, { promptReferences: references.references })
    const cliRes = await cliRunner({
      runtimeId: binding.runtimeId,
      prompt: specialistPrompt(store, task, creativePrompt),
      jsonSchema: CREATIVE_SCRIPT_POLISH_JSON_SCHEMA,
      zodSchema: CreativeScriptPolishSchema,
      workDir: runWorkDir,
      addDirs,
      imagePaths: keyframePaths,
      modelOverride: binding.modelOverride,
      effort: binding.effort ?? null,
      logPath,
      signal
    })

    if (signal.aborted) {
      throw createAbortError('Creative run cancelled after script polishing')
    }

    modelUsed = cliRes.modelUsed ?? binding.modelOverride
    const polishedById = new Map(cliRes.data.shots.map((s) => [s.shotId.toUpperCase(), s]))
    const updatedBlueprint: StoryboardBlueprint = {
      ...blueprint,
      hookSummary: cliRes.data.hookSummary.trim() || blueprint.hookSummary,
      shots: blueprint.shots.map((shot, idx) => {
        const matched =
          polishedById.get(shot.shotId.toUpperCase()) ??
          (cliRes.data.shots.length === blueprint.shots.length ? cliRes.data.shots[idx] : undefined)
        if (!matched) return shot
        return {
          ...shot,
          visualDesc: matched.visualDesc,
          scriptLine: matched.scriptLine
        }
      })
    }

    benchmark = store.updateBenchmarkBlueprint(benchmark.id, updatedBlueprint)
    blueprintForExport = benchmark.blueprintJson ?? JSON.stringify(updatedBlueprint)
    appendExecutorLog(
      logPath,
      `[creative] updated benchmark ${benchmark.id} blueprint with polished script (model=${modelUsed ?? 'default'})`
    )
  }

  if (signal.aborted) {
    throw createAbortError('Creative run cancelled before replication export')
  }

  const blueprintHash = createHash('sha256')
    .update(benchmark.blueprintJson ?? '')
    .digest('hex')
    .slice(0, 12)
  const inputVersion = `${benchmark.id}:${blueprintHash}`

  let result: Awaited<ReturnType<typeof runFastCloneReplication>>
  try {
    result = await runFastCloneReplication({
      store,
      guardrails,
      dataDir,
      input: {
        projectId: task.projectId,
        benchmarkId: benchmark.id,
        taskId: task.id,
        runId: run.id,
        skuId: task.skuId,
        accountTrackId: task.accountTrackId,
        exportTarget: 'both',
        enableAiMediaGen: binding.enableAiMediaGen,
        mediaRuntimeId: binding.mediaRuntimeId,
        blueprintJson: blueprintForExport
      },
      skipGuardrailCheck: true,
      signal,
      logPath,
      mmxGeneratorOverride,
      // 执行器绝不允许把深色占位片拼接成的"成片"登记成真实产出：
      // 有占位镜头就直接中断，转人工补素材或开启模型生成。
      placeholderPolicy: 'reject'
    })
  } catch (err) {
    if (err instanceof PlaceholderShotsError || err instanceof PaidMediaBlockedError) {
      const blockedReason = err instanceof PaidMediaBlockedError ? err.message :
        `有 ${err.placeholderShotIds.length} 个镜头没有真实画面（${err.placeholderShotIds.join('、')}）：请为这些镜头绑定真实素材后重试`
      const failedRun = store.updateAgentRun(run.id, {
        status: 'failed',
        errorMessage: blockedReason,
        finishedAt: nowIso()
      })
      store.updateTask({
        taskId: task.id,
        benchmarkId: benchmark.id,
        blockedReason,
        actor: 'creative'
      })
      const blockedTask = store.transitionTask({
        taskId: task.id,
        toStatus: 'needs_you',
        actor: 'creative',
        reason: blockedReason,
        summary: blockedReason
      })
      return { task: blockedTask, run: failedRun }
    }
    throw err
  }

  if (signal.aborted) {
    throw createAbortError('Creative run cancelled before finalizing task')
  }

  let primaryArtifactId: string | null = null
  for (const assetId of result.assetIds) {
    const asset = store.getAsset(assetId)
    if (asset?.kind === 'generated_video') {
      primaryArtifactId = asset.id
      break
    }
  }
  if (!primaryArtifactId && result.assetIds.length > 0) {
    primaryArtifactId = result.assetIds[0]
  }

  store.updateTask({
    taskId: task.id,
    benchmarkId: benchmark.id,
    targetArtifactId: primaryArtifactId,
    blockedReason: null,
    actor: 'creative'
  })

  // 成片引擎标注：4A 脚本产出完整草稿，内置 FFmpeg 只是片段拼接
  const engineLabel = result.engine === '4a_capcut_script' ? '4A 剪映脚本' : '内置 FFmpeg 拼接'
  let summary: string
  if (result.jianyingVerified) {
    summary = `已生成 v${result.versionNo} 成片与可编辑剪映草稿（${engineLabel}，渲染 ${result.shotsRendered} 镜均为真实画面，产物 ${result.assetIds.length} 项），待人工验收`
  } else {
    // 草稿没验证通过时，"草稿"只是一目录片段 + draft_meta.json，不是可编辑剪映工程：如实说明
    const draftUnavailableReason =
      result.warnings.find((w) => w.includes('FOUR_A_ROOT') || w.includes('4A-creative-team')) ??
      '4A 剪映脚本不可用'
    summary = `已生成 v${result.versionNo} 成片（${engineLabel}，${result.shotsRendered} 镜均为真实画面）；剪映草稿未生成（${draftUnavailableReason}），只导出了素材包。待人工验收`
  }

  const finalRun = store.updateAgentRun(run.id, {
    status: 'succeeded',
    modelUsed,
    inputVersion,
    summary,
    artifactIds: result.assetIds,
    finishedAt: nowIso()
  })

  const finalTask = store.transitionTask({
    taskId: task.id,
    toStatus: 'review',
    actor: 'creative',
    reason: summary,
    summary
  })

  return { task: finalTask, run: finalRun }
}

async function executeComplianceTask(ctx: {
  store: AdeStore
  guardrails: GuardrailEngine
  task: Task
  run: AgentRun
  binding: RuntimeBinding
  runWorkDir: string
  logPath: string
  signal: AbortSignal
  cliRunner: typeof runStructuredCli
  skills?: SkillMeta[]
}): Promise<{ task: Task; run: AgentRun }> {
  const {
    store,
    guardrails,
    task,
    run,
    binding,
    runWorkDir,
    logPath,
    signal,
    cliRunner,
    skills
  } = ctx

  // 仅作为预算预检的估价；执行器不再把估价记成实际花费
  const estimatedCostUsd = resolveTaskEstimatedCost(task, 'compliance_dedup_hash')
  const decision = guardrails.check({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    skuId: task.skuId,
    taskId: task.id,
    agentRole: task.agentRole,
    toolName: 'compliance_dedup_hash',
    estimatedCostUsd
  })
  if (!decision.allowed) {
    if (decision.requiresApproval || decision.approvalKind === 'budget_override') {
      return pauseTaskForGuardrail({ store, task, run, decision })
    }
    throw new Error(`护栏拦截合规复核：${decision.reason}`)
  }

  const artifacts = gatherComplianceArtifacts(store, task)
  const issues: string[] = []
  const notes: string[] = []

  if (artifacts.length === 0) {
    issues.push('未找到待复核的关联产物，请先生成成片或为任务关联产物')
  }

  for (const artifact of artifacts) {
    if (!existsSync(artifact.filePath)) {
      issues.push(`产物路径不存在（${artifact.kind}）：${artifact.filePath}`)
      continue
    }
    const stat = statSync(artifact.filePath)
    if (stat.isFile() && stat.size <= 0) {
      issues.push(`产物文件为空（0 字节）：${artifact.filePath}`)
    } else if (stat.isDirectory()) {
      const entries = readdirSync(artifact.filePath)
      if (entries.length === 0) {
        issues.push(`产物目录为空：${artifact.filePath}`)
      }
    }
  }

  const videoArtifacts = artifacts.filter((a) => a.kind === 'generated_video')
  for (const video of videoArtifacts) {
    const rejection = deliveryRejectionReason(task, video)
    if (rejection) issues.push(rejection)
  }
  const duplicates = findCrossScopeDuplicateVideos(store, task, videoArtifacts)
  for (const dup of duplicates) {
    issues.push(
      `SHA-256 跨号/跨项目查重冲突（${dup.asset.sha256.slice(0, 12)}... 与 ${dup.scopeLabel} 重复），请重新生成差异化变体`
    )
  }

  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  const project = store.getProject(task.projectId)

  if (account?.stage === 'warmup') {
    if (task.skuId !== null && isWarmupSkuExternalPromotion({
      taskType: task.taskType,
      agentRole: task.agentRole,
      execution: task.execution
    })) {
      issues.push(`账号「${account.name}」处于 warmup 养号阶段，禁止对外推广或挂车任务关联 SKU`)
    }
    if (task.publishCopy && /小黄车|挂车|购物车|shop\s*link/i.test(task.publishCopy)) {
      issues.push(`账号「${account.name}」处于 warmup 养号阶段，发布文案不得包含挂车导购引导`)
    }
  }

  const isToyCategory = Boolean(
    project && /玩具|潮玩|解压|toy|fidget/i.test(`${project.category} ${task.title}`)
  )
  if (account?.platform === 'youtube_shorts' && isToyCategory) {
    notes.push('YouTube 玩具类目须声明非儿童向（selfDeclaredMadeForKids=false）并保留成人解压定位')
    if (task.publishCopy && /made for kids|儿童专属|宝宝玩具/i.test(task.publishCopy)) {
      issues.push('YouTube 玩具类目文案触发儿童向风险，请移除儿童向表述并确认非儿童向声明')
    }
  }

  if (signal.aborted) {
    throw createAbortError('Compliance run cancelled after deterministic checks')
  }

  let modelUsed: string | null = binding.modelOverride
  const readableArtifacts = artifacts.filter((a) => existsSync(a.filePath))
  // 记录 AI 审片是否真的发生：合规角色没绑定模型时，总结必须如实说明"未做 AI 审片"
  const aiAuditRan = isBrainCliRuntime(binding.runtimeId) && readableArtifacts.length > 0
  if (isBrainCliRuntime(binding.runtimeId) && readableArtifacts.length > 0) {
    const auditFramesDir = join(runWorkDir, 'audit_frames')
    const extractedFrames: string[] = []
    const primaryVideo = videoArtifacts.find((v) => existsSync(v.filePath))
    if (primaryVideo) {
      try {
        const frames = await extractKeyframes1fps(primaryVideo.filePath, auditFramesDir, 4)
        extractedFrames.push(...frames)
      } catch {
        // Non-decodable/mock fixture files safely skip frame extraction
      }
    }

    const imageArtifacts = readableArtifacts
      .filter((a) => a.kind === 'product_image')
      .map((a) => a.filePath)
    const imagePaths = dedupeExistingPaths([...extractedFrames, ...imageArtifacts]).slice(0, 6)
    const addDirs = dedupeExistingPaths([
      ...readableArtifacts.map((a) => (statSync(a.filePath).isDirectory() ? a.filePath : dirname(a.filePath))),
      extractedFrames.length > 0 ? auditFramesDir : null
    ])

    const compliancePromptLines = [
      '你是跨境电商短视频 Compliance 终审 Agent。请审查以下待发布产物、文案与账号阶段约束，返回结构化 JSON 审片结论。',
      `项目：${project?.name ?? task.projectId}（市场：${project?.market ?? 'SEA'}，类目：${project?.category ?? '未知'}）`,
      account
        ? `目标账号：${account.name}（平台：${account.platform}，阶段：${account.stage}）`
        : '目标账号：未绑定',
      `任务标题：${task.title}`,
      `发布文案：${task.publishCopy ?? '（空）'}`,
      `关联产物路径：${readableArtifacts.map((a) => `${a.kind}:${a.filePath}`).join(' ; ')}`,
      `前置规则校验已发现问题：${issues.length > 0 ? issues.join('；') : '无'}`,
      '请检查：1) 是否存在竞品水印/黑边/违禁夸大表达；2) 实物一致性与前3秒钩子质量（hookScore 0-100）；3) 是否符合账号阶段与平台合规要求。'
    ]
    const references = composeWorkerReferences(
      task,
      skills,
      store.getProject(task.projectId),
      task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
    )
    if (references.text) compliancePromptLines.push(references.text)

    const compliancePrompt = compliancePromptLines.join('\n')

    appendExecutorLog(
      logPath,
      `[compliance] invoking CLI runtime=${binding.runtimeId} artifacts=${readableArtifacts.length} frames=${imagePaths.length}`
    )

    store.updateAgentRun(run.id, { promptReferences: references.references })
    const cliRes = await cliRunner({
      runtimeId: binding.runtimeId,
      prompt: specialistPrompt(store, task, compliancePrompt),
      jsonSchema: COMPLIANCE_AUDIT_JSON_SCHEMA,
      zodSchema: ComplianceAuditSchema,
      workDir: runWorkDir,
      addDirs,
      imagePaths,
      modelOverride: binding.modelOverride,
      effort: binding.effort ?? null,
      logPath,
      signal
    })

    if (signal.aborted) {
      throw createAbortError('Compliance run cancelled after CLI audit')
    }

    const audit = cliRes.data
    modelUsed = cliRes.modelUsed ?? binding.modelOverride
    appendExecutorLog(
      logPath,
      `[compliance] CLI audit passed=${audit.passed} hookScore=${audit.hookScore} issues=${audit.issues.length} (model=${modelUsed ?? 'default'})`
    )

    if (!audit.passed) {
      if (audit.issues.length > 0) {
        issues.push(...audit.issues)
      } else {
        issues.push(`AI 审片未通过（${binding.runtimeId}）：${audit.summary}`)
      }
    } else {
      notes.push(
        `AI 审片通过（${binding.runtimeId}${modelUsed ? `/${modelUsed}` : ''}，钩子评分 ${audit.hookScore}/100）：${audit.summary}`
      )
      if (audit.issues.length > 0) {
        notes.push(`AI 建议关注：${audit.issues.join('、')}`)
      }
    }
  }

  const artifactIds = artifacts.map((a) => a.id)

  if (issues.length > 0) {
    const errMsg = issues.join('；')
    const failedRun = store.updateAgentRun(run.id, {
      status: 'failed',
      modelUsed,
      errorMessage: errMsg,
      artifactIds,
      finishedAt: nowIso()
    })
    store.updateTask({
      taskId: task.id,
      blockedReason: errMsg,
      actor: 'compliance'
    })
    store.db
      .prepare('UPDATE tasks SET error_message = ?, updated_at = ? WHERE id = ?')
      .run(errMsg, nowIso(), task.id)
    const blockedTask = store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'compliance',
      reason: errMsg,
      summary: errMsg
    })
    return { task: blockedTask, run: failedRun }
  }

  // Link the reviewed artifact if the compliance task didn't already reference one directly.
  // Video stays first for existing video flows; non-video packages (content_package/text/etc.)
  // also bind so downstream dependency gates can verify the accepted upstream version.
  const primaryArtifact = videoArtifacts[0] ??
    artifacts.find((artifact) => artifact.kind === 'content_package') ??
    artifacts[0]
  if (!task.targetArtifactId && primaryArtifact) {
    store.updateTask({
      taskId: task.id,
      targetArtifactId: primaryArtifact.id,
      blockedReason: null,
      actor: 'compliance'
    })
  } else if (task.blockedReason !== null) {
    store.updateTask({
      taskId: task.id,
      blockedReason: null,
      actor: 'compliance'
    })
  }

  const summary = [
    aiAuditRan
      ? `合规初审通过：已核验 ${artifacts.length} 项产物可读性、SHA-256 跨号防同质及平台基础规则`
      : `合规初审通过（未做 AI 审片：合规角色未绑定模型）：已核验 ${artifacts.length} 项产物可读性、SHA-256 跨号防同质及平台基础规则`,
    ...notes.map((n) => `注：${n}`)
  ].join('；')

  const finalRun = store.updateAgentRun(run.id, {
    status: 'succeeded',
    modelUsed,
    summary,
    artifactIds,
    finishedAt: nowIso()
  })

  const finalTask = store.transitionTask({
    taskId: task.id,
    toStatus: 'review',
    actor: 'compliance',
    reason: summary,
    summary
  })

  return { task: finalTask, run: finalRun }
}
