/**
 * 05D D2：工作流任务的启动路径（05D 规格 §4「计划与运行是两次核对」「启动和调度」）。
 *
 * Project Loop 对一项已确认的工作流任务调用这里：重新核对（目录、绑定、输出、就绪度）→ 在同一同步事务
 * 落启动记录并认领任务 → 经本项目宿主的协调器登记运行 → 返回关联。登记之后协调器在后台推进，调用方立即拿到结果、
 * 让出调度槽；这里不在任何数据库事务里等待 Agent。
 *
 * 幂等：同一任务同一内容的启动复用同一行启动记录（同一个请求号）；并发由协调器与数据库的唯一约束裁决，
 * 后到的一方拿到原运行的关联（deduplicated）。上一次运行已经结束后重新执行，另起一行（新的请求号）。
 * 可恢复：认领与登记之间崩溃，启动记录停在 claiming——登记先于任何外部效果，没有运行行就可以安全重试。
 * 本文件不含 Kit 的领域内容，也不启动任何未经确认的任务。
 */
import { workflowCapacity } from './workflow-capacity'
import type { Task, TaskExecution, TaskStatus, WorkflowAcceptedResult } from '../../shared/contracts'
import type { WorkflowBinding } from '../../shared/execution-contract'
import { WORKFLOW_KIT_START_ENV, workflowStartDisabledReason } from '../../shared/execution'
import { resolveTaskArtifactBindings, type ArtifactInputSnapshotItem } from './artifact-binding-resolution'
import { recordArtifactInputSnapshot } from '../db/artifact-input-snapshots'
import { getWorkOrderTaskLink } from '../db/work-orders'
import { workflowKitPolicy } from '../coordinator/workflow-kit-policy'
import { evaluateDependency } from '../bot/dependency-gate'
import {
  captureTaskClaimSnapshot,
  claimTaskWithFence,
  revalidateTaskClaim,
  TaskDependencyBlockedError
} from './task-claim'
import { listProductionReservations } from '../db/actual-costs'
import {
  countWorkflowReturns,
  declaresWorkflowExecution,
  latestWorkflowReviewDecision,
  workflowPreviousDeliveries
} from '../db/task-lifecycle'
import {
  getWorkflowRun,
  getWorkflowRunByRequest,
  workflowBatchTerminal,
  workflowRunBatchStatus,
  type WorkflowRunRow
} from '../db/workflow-runs'
import {
  getWorkflowTaskStart,
  insertWorkflowTaskStart,
  latestWorkflowTaskStart,
  listClaimingWorkflowTaskStarts,
  markWorkflowTaskStartFailed,
  markWorkflowTaskStartRegistered,
  type WorkflowTaskStartRow
} from '../db/workflow-task-starts'
import { newId } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import type { AuthorityGrantEntries } from '../workflow/authority'
import { compileKit } from '../workflow/compile'
import type { AgentReworkContext } from '../workflow/ade-execution-port'
import { confirmPlan, runRequestDigest, type ConfirmedPlan } from '../workflow/confirmation'
import { builtinKitCatalog } from '../kits'
import {
  getProjectWorkflowHost,
  type ProjectWorkflowHost,
  type WorkflowHostDeps
} from './workflow-host'
import {
  buildWorkflowRunPlan,
  checkWorkflowPlanItem,
  type WorkflowRunPlan
} from './workflow-kit-service'

export type WorkflowStartRejectionCode =
  /** 宿主的启动开关没有打开。 */
  | 'WORKFLOW_CAPACITY_FULL'
  | 'WORKFLOW_START_DISABLED'
  /** 任务的状态或执行契约不允许启动。 */
  | 'WORKFLOW_TASK_NOT_STARTABLE'
  /** 启动前重新核对没有通过：Kit、绑定或输出与确认时不一致。 */
  | 'WORKFLOW_PLAN_CHANGED'
  /** 现在不能启动：没有已验证的 Runtime 等。 */
  | 'WORKFLOW_NOT_READY'
  /** 登记运行时被拒：请求冲突、确认快照失配、授权或阻塞。 */
  | 'WORKFLOW_START_REJECTED'
  /** 上游任务还没有被验收（05D D2 复审修正 D2-01）：与 Project Loop 同一个依赖判定。 */
  | 'WORKFLOW_UPSTREAM_PENDING'
  /** 以前的运行里有结果不明的调用，核实或对账之前不另起运行（05D D2 复审修正 D2-04）。 */
  | 'WORKFLOW_RECONCILIATION_REQUIRED'

/** 启动被接受：登记后立即返回，运行在后台推进（05D 规格 §4.2 的区分返回值）。形状定义在共享契约里：Project Loop、手动启动（IPC）与界面同用。 */
export type WorkflowStartAccepted = WorkflowAcceptedResult

export interface WorkflowStartRejected {
  readonly kind: 'rejected'
  readonly code: WorkflowStartRejectionCode
  readonly reason: string
  readonly resolution: string
}

export type WorkflowStartOutcome = WorkflowStartAccepted | WorkflowStartRejected

export interface WorkflowStartOptions {
  /** 同步竞争测试钩子：在最终原子领取或恢复复核前执行，不得返回 Promise。 */
  readonly beforeClaim?: () => void
  /**
   * 运行停靠之后调用（全部条目不再推进：结束、失败或停下等人决定）。调用方据此把运行状态回写到任务。
   * 只有本次确实在这个进程里启动的运行才会调用；拿回原运行关联的那一方不负责观察它。
   */
  readonly onSettled?: (runId: string) => void
}

/** 目标文字进 planHash 与请求摘要：取任务标题，截到固定长度，重试时保持一致。 */
const GOAL_MAX_CHARS = 120
/** 上一版每份交付交给 Agent 的内容上限；超出时只给前一段并注明总长，免得一次返工请求过大。 */
const REWORK_CONTENT_MAX_CHARS = 12_000
/** 返工运行的目标文字里退回意见的上限；全文在委派请求的返工上下文里。 */
const REWORK_GOAL_FEEDBACK_MAX_CHARS = 300

/**
 * 这张任务这次启动是不是返工，是就给出返工上下文（05D D3 复审修正 D3-02）。事实取自验收决定与任务上的
 * 退回意见：最近一次验收决定是退回、意见还在，就是返工——上一版是被退回的那次运行登记过的交付，
 * 连同落库的内容一起交给 Agent。首次执行，以及退回之后已被再次验收通过的任务，不带返工上下文：
 * 请求、摘要与操作键都与之前逐字相同。
 */
export function workflowReworkContext(store: AdeStore, task: Task): AgentReworkContext | null {
  const decision = latestWorkflowReviewDecision(store, task.id)
  if (!decision || decision.decision !== 'rejected') return null
  const feedback = task.reviewFeedback?.trim() || decision.feedback || ''
  if (!feedback) return null
  const previous = workflowPreviousDeliveries(store, task)
  return {
    attempt: countWorkflowReturns(store, task.id),
    feedback,
    previousRunId: previous.runId,
    previous: previous.deliveries.map((delivery) => ({
      outputKey: delivery.outputKey,
      artifactId: delivery.artifactId,
      versionNo: delivery.versionNo,
      content: delivery.content.length > REWORK_CONTENT_MAX_CHARS
        ? `${delivery.content.slice(0, REWORK_CONTENT_MAX_CHARS)}\n…（上一版共 ${delivery.content.length} 字，这里只给出前 ${REWORK_CONTENT_MAX_CHARS} 字）`
        : delivery.content
    }))
  }
}

/** 返工运行的目标文字里附上的一句：落在运行行与启动记录上，事后查得到这次运行是按什么意见返工的。 */
function reworkGoalNote(rework: AgentReworkContext): string {
  const feedback = rework.feedback.length > REWORK_GOAL_FEEDBACK_MAX_CHARS
    ? `${rework.feedback.slice(0, REWORK_GOAL_FEEDBACK_MAX_CHARS)}…`
    : rework.feedback
  return `返工（第 ${rework.attempt} 次）：上一版交付已被验收退回，退回意见：${feedback}`
}

function reject(
  code: WorkflowStartRejectionCode,
  reason: string,
  resolution: string
): WorkflowStartRejected {
  return { kind: 'rejected', code, reason, resolution }
}

/**
 * 本项目的工作流授权清单：这个项目里已确认（未取消）的工作流任务，各自 Kit 所需的能力与执行器精确版本的并集。
 * 用户确认计划就是对这些能力的批准；任务取消后它独占的能力随之收回，在途运行下一次核对就被拒。
 */
export function workflowAuthorityFor(store: AdeStore, projectId: string): AuthorityGrantEntries {
  const capabilities = new Set<string>()
  const executors = new Set<string>()
  for (const task of store.listTasks(projectId)) {
    if (task.status === 'cancelled' || !declaresWorkflowExecution(store, task)) continue
    const method = task.execution?.workflow?.method
    if (!method || method.source !== 'kit') continue
    const lookup = builtinKitCatalog().lookup(method.kitId, method.version)
    if (lookup.status !== 'ok') continue
    const compiled = compileKit(lookup.kit)
    if (!compiled.ok) continue
    for (const capability of compiled.plan.requiredCapabilities) capabilities.add(capability)
    for (const executor of compiled.plan.executorKeys) executors.add(executor)
  }
  return { executors: [...executors].sort(), capabilities: [...capabilities].sort() }
}

interface PreparedStart {
  readonly plan: WorkflowRunPlan
  /** 已批准的确认快照：启动时与当前状态重算的试算逐段核对。 */
  readonly confirmed: ConfirmedPlan
  readonly requestDigest: string
  readonly goal: string
  /** 返工上下文；首次执行与已验收通过之后的启动为 null。 */
  readonly rework: AgentReworkContext | null
  readonly artifactSnapshot?: readonly ArtifactInputSnapshotItem[]
}

type Prepared = { readonly ok: true; readonly prepared: PreparedStart } | {
  readonly ok: false
  readonly rejection: WorkflowStartRejected
}

class WorkflowClaimPreparationError extends Error {
  constructor(readonly rejection: WorkflowStartRejected) {
    super(rejection.reason)
    this.name = 'WorkflowClaimPreparationError'
  }
}

/** 重新核对并建出这次启动的试算：计划与运行是两次核对，确认过的任务启动前再核对一遍。全程只读。 */
function materializeWorkflowExecution(
  store: AdeStore,
  task: Task
): { ok: true; execution: TaskExecution; artifactSnapshot?: readonly ArtifactInputSnapshotItem[] } | {
  ok: false
  rejection: WorkflowStartRejected
} {
  const execution = task.execution
  const workflow = execution?.workflow
  if (!execution || !workflow) {
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_TASK_NOT_STARTABLE',
        '任务的执行契约读不出来，无法启动工作流',
        '重新确认这张任务的执行方式'
      )
    }
  }
  const hasTaskBindings = Object.values(workflow.bindings).some((binding) => binding.from === 'task')
  if (!hasTaskBindings) return { ok: true, execution }
  const resolved = resolveTaskArtifactBindings(store, task, execution)
  if (!resolved.ok) {
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_PLAN_CHANGED',
        `启动前核对输入端口失败：[${resolved.code}] ${resolved.reason}`,
        '重新确认上游输入版本或共享授权后再启动；宿主不会悄悄改用最新版本'
      )
    }
  }
  const snapshotByPort = new Map(resolved.snapshots.map((item) => [item.port, item]))
  const bindings: Record<string, WorkflowBinding> = {}
  for (const [port, binding] of Object.entries(workflow.bindings)) {
    if (binding.from !== 'task') {
      bindings[port] = binding
      continue
    }
    const snapshot = snapshotByPort.get(port)
    if (!snapshot) {
      return {
        ok: false,
        rejection: reject(
          'WORKFLOW_PLAN_CHANGED',
          `启动前核对输入端口失败：端口「${port}」缺少已冻结的输入快照`,
          '重新确认输入端口绑定后再启动'
        )
      }
    }
    bindings[port] = { from: 'asset', artifactId: snapshot.artifactId, version: snapshot.version }
  }
  const derivedIds: string[] = []
  for (const binding of Object.values(bindings)) {
    if (binding.from === 'asset' && !derivedIds.includes(binding.artifactId)) derivedIds.push(binding.artifactId)
  }
  const { artifactBindings: _resolvedBindings, ...restExecution } = execution
  void _resolvedBindings
  const effectiveExecution: TaskExecution = {
    ...restExecution,
    inputArtifactIds: derivedIds,
    workflow: { ...workflow, bindings }
  }
  return { ok: true, execution: effectiveExecution, artifactSnapshot: resolved.snapshots }
}

function prepare(store: AdeStore, task: Task): Prepared {
  // 上游依赖与 Project Loop 挑任务用的是同一个判定：手动启动、重新执行、认领后中断的补查都经过这里，
  // 任何入口都不能在上游没有被验收时启动（05D D2 复审修正 D2-01）
  const dependency = evaluateDependency(store, task)
  if (!dependency.satisfied) {
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_UPSTREAM_PENDING',
        `上游还没完成：${dependency.detail ?? dependency.blockedReason ?? '依赖没有满足'}`,
        '等上游任务被验收后再启动；宿主不会跳过依赖'
      )
    }
  }
  const materialized = materializeWorkflowExecution(store, task)
  if (!materialized.ok) return { ok: false, rejection: materialized.rejection }
  const execution = materialized.execution
  const workflow = execution.workflow
  if (!execution || !workflow) {
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_TASK_NOT_STARTABLE',
        '任务的执行契约读不出来，无法启动工作流',
        '重新确认这张任务的执行方式'
      )
    }
  }
  const checked = checkWorkflowPlanItem({ store, projectId: task.projectId, execution })
  // 有任何问题就没有试算（checkWorkflowPlanItem 的约定）：按问题原样拒绝，不拿带问题的计划去登记
  if (!checked.trial) {
    const first = checked.issues[0]
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_PLAN_CHANGED',
        `启动前重新核对没有通过：${first ? first.reason : '无法试算'}`,
        first?.resolution ?? '修正后重新确认任务；宿主不会改用其他 Kit 或执行方式'
      )
    }
  }
  if (!checked.trial.execution.ready) {
    return {
      ok: false,
      rejection: reject(
        'WORKFLOW_NOT_READY',
        `现在不能启动：${checked.trial.execution.reasons.join('；')}`,
        '补齐上面的条件后再试；宿主不会改用其他执行方式'
      )
    }
  }
  // 返工：上一版被退回之后重新执行，退回意见进目标文字（随运行行与启动记录落库）、也进委派请求
  const rework = workflowReworkContext(store, task)
  const title = task.title.trim().slice(0, GOAL_MAX_CHARS)
  const goal = rework ? `${title}\n\n${reworkGoalNote(rework)}` : title
  const plan = buildWorkflowRunPlan(store, task.projectId, execution, goal)
  const requestDigest = runRequestDigest({
    kit: plan.kit,
    items: plan.items,
    modelConfig: null,
    budget: null,
    goal,
    taskId: task.id,
    rework
  })
  return {
    ok: true,
    prepared: {
      plan,
      confirmed: confirmPlan(plan.trial),
      requestDigest,
      goal,
      rework,
      ...(materialized.artifactSnapshot ? { artifactSnapshot: materialized.artifactSnapshot } : {})
    }
  }
}

/** 结果不明的一笔调用：可能已经执行、费用也未知，核实或对账之前不能再发。 */
export interface WorkflowUnknownCall {
  /** 这笔调用所属的工作流运行；只从预占查到时不知道（预占上记的是执行记录的编号，不是工作流运行）。 */
  readonly runId: string | null
  /** 这笔调用的执行记录（Agent Run）编号；只有费用账本里有。 */
  readonly agentRunId: string | null
  readonly operationKey: string
  /** intent：本进程账本里只有意图没有回执；reservation：按量付费的预占还没结清（落库的，宿主重建后仍看得到）。 */
  readonly source: 'intent' | 'reservation'
}

/**
 * 这张任务以前的运行里有没有结果不明的调用（05D D2 复审修正 D2-04）。复用已有记录，不另造一套：
 * - 回执账本：只有意图没有回执的调用（协调器重试同一步骤时拦的正是这一种）；
 * - 费用账本：这张任务名下还没有凭证的按量付费预占（reserved / expired 且没有挂上凭证）——账本只在内存里，
 *   宿主重建之后靠它。调用有明确结局时端口会给预占挂上凭证（金额可能未知，但调用是回来了）；
 *   没有凭证说明这笔调用没有回来。
 * 同一笔调用在两个账本里各有一条记录，按操作号只算一次。
 * 还在本进程里推进的运行，它的调用是「进行中」，不算结果不明——意图按所属的运行认，预占按同一笔调用的
 * 操作号认（预占上的编号是执行记录的，对不上工作流运行）。调用发出之前就被拒的委派当场有了结论
 * （not_executed）、预占按未扣费释放（或者根本还没有预占），不会出现在这里。
 */
export function workflowUnknownCalls(store: AdeStore, task: Task, deps: WorkflowHostDeps): WorkflowUnknownCall[] {
  const runs = store.listWorkflowRuns({ taskId: task.id })
  if (runs.length === 0) return []
  const unknown = new Map<string, WorkflowUnknownCall>()
  const inFlight = new Set<string>()
  const inFlightCalls = new Set<string>()
  let host: ProjectWorkflowHost | null = null
  try {
    host = getProjectWorkflowHost(store, task.projectId, deps)
  } catch {
    host = null
  }
  if (host) {
    const runIds = new Set(runs.map((run) => run.id))
    for (const runId of runIds) {
      const status = host.coordinator.status(runId)
      if (status.source === 'memory' && !workflowBatchTerminal(status.batchStatus)) inFlight.add(runId)
    }
    for (const intent of host.receiptStore.listIntents()) {
      if (intent.projectId !== task.projectId || !runIds.has(intent.runId)) continue
      if (inFlight.has(intent.runId)) {
        inFlightCalls.add(intent.operationKey)
        continue
      }
      if (host.receiptStore.lookup(intent.operationKey).status === 'intent_only') {
        unknown.set(intent.operationKey, {
          runId: intent.runId,
          agentRunId: null,
          operationKey: intent.operationKey,
          source: 'intent'
        })
      }
    }
  }
  for (const reservation of listProductionReservations(store, task.projectId, {
    taskId: task.id,
    status: ['reserved', 'expired']
  })) {
    if (reservation.receiptId !== null) continue
    if (inFlightCalls.has(reservation.operationKey)) continue
    const known = unknown.get(reservation.operationKey)
    unknown.set(reservation.operationKey, {
      runId: known?.runId ?? null,
      agentRunId: reservation.runId ?? null,
      operationKey: reservation.operationKey,
      source: known?.source ?? 'reservation'
    })
  }
  return [...unknown.values()]
}

function reconciliationReason(unknown: readonly WorkflowUnknownCall[]): string {
  return `上一次运行有 ${unknown.length} 笔调用结果不明（可能已经执行，费用也未知）：核实或对账之前不能重新执行，也不会另起运行`
}

const RECONCILIATION_RESOLUTION =
  '先核实这些调用：确认没有执行的，对账解除之后可以重试；对账能力接入之前，可以取消这张任务后重新规划'

/** 这次启动记录对应的运行是否已经结束；还没登记运行时为 false。 */
function startRunEnded(store: AdeStore, record: WorkflowTaskStartRow): boolean {
  const run = record.runId
    ? getWorkflowRun(store, record.runId)
    : getWorkflowRunByRequest(store, record.projectId, record.id)
  return run !== null && workflowBatchTerminal(workflowRunBatchStatus(store, run.id))
}

/**
 * 这张任务最近的一次启动有没有「已经登记、还没结束」的运行可以沿用。只有这种情况下再次启动才是拿回
 * 原运行的关联、不发出新的调用。启动记录还没登记运行（认领之后中断、认领时被拒）时不算：沿着那一行
 * 往下走会登记一个新的运行（05D D2 第二轮复审修正 D2-05）。
 */
function hasReusableRun(store: AdeStore, task: Task): boolean {
  const latest = latestWorkflowTaskStart(store, task.id)
  if (!latest) return false
  const run = latest.runId
    ? getWorkflowRun(store, latest.runId)
    : getWorkflowRunByRequest(store, latest.projectId, latest.id)
  return run !== null && !workflowBatchTerminal(workflowRunBatchStatus(store, run.id))
}

/**
 * 这次启动用哪一行记录：先看这张任务最近的一次启动（不分内容）——它还没结束（包括还没登记运行）就沿用
 * 同一行、同一个请求号：内容没变拿回原运行的关联，内容变了由协调器按请求冲突拒绝。一张任务同时只有一个运行。
 * 上一次已经结束（失败、取消、部分成功、成功后重新执行）才另起一行。
 * 两方同时开同一次启动时由唯一约束裁决，后到的沿用已有行。
 */
function chooseStartRecord(
  store: AdeStore,
  task: Task,
  prepared: PreparedStart
): WorkflowTaskStartRow {
  const latest = latestWorkflowTaskStart(store, task.id)
  if (latest && !startRunEnded(store, latest)) return latest
  // 另起一行：同一内容按 attempt 递增，不同内容从第 1 次算起
  const sameContent = latestWorkflowTaskStart(store, task.id, prepared.requestDigest)
  const inserted = insertWorkflowTaskStart(store, {
    id: newId('wfstart'),
    projectId: task.projectId,
    taskId: task.id,
    requestDigest: prepared.requestDigest,
    attempt: (sameContent?.attempt ?? 0) + 1,
    kitId: prepared.plan.kit.id,
    kitVersion: prepared.plan.kit.version,
    planHash: prepared.confirmed.planHash,
    confirmed: prepared.confirmed,
    goal: prepared.goal
  })
  return inserted.ok ? inserted.row : inserted.existing
}

/** 启动被拒后把任务停在「需要你处理」：任务已被取消或已被别处处理时不动。 */
function parkTask(store: AdeStore, taskId: string, reason: string): void {
  try {
    const task = store.getTask(taskId)
    if (!task || task.status !== 'running') return
    store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'bot', reason, summary: reason })
  } catch {
    // 停靠只是把原因摆到用户面前；停靠本身被别的守卫拒绝时，拒绝原因已经由那条守卫记录
  }
}

/**
 * 等这个运行停靠（全部条目不再推进：结束、失败或停下等人决定）之后调用 onSettled，调用方据此把状态回写到任务。
 * 只有登记在本进程协调器里的运行能等；只存在于库里的运行在这里不会推进，不等。
 */
export function watchWorkflowRun(
  store: AdeStore,
  projectId: string,
  runId: string,
  deps: WorkflowHostDeps,
  onSettled?: () => void
): void {
  if (!onSettled) return
  let host: ProjectWorkflowHost
  try {
    host = getProjectWorkflowHost(store, projectId, deps)
  } catch {
    return
  }
  if (host.coordinator.status(runId).source !== 'memory') return
  void host.coordinator.waitUntilQuiescent(runId).then(
    () => onSettled(),
    () => undefined
  )
}

/**
 * 让停靠的运行重新推进（按条目重试、审批决定）会派出新的调用：上游在这期间被重新打开的，不能再按旧输入派发
 * （05D D2 复审修正 D2-01）。用的是同一个依赖判定。依赖满足（或运行没有归属任务）时返回 null。
 */
export function workflowAdvanceDependencyReason(store: AdeStore, run: WorkflowRunRow): string | null {
  if (!run.taskId) return null
  const task = store.getTask(run.taskId)
  if (!task) return null
  const dependency = evaluateDependency(store, task)
  if (dependency.satisfied) return null
  return `上游还没完成：${dependency.detail ?? dependency.blockedReason ?? '依赖没有满足'}；核实上游之前不能重试或转达决定`
}

/** 停靠之后跟着运行停下的两种任务状态；别的状态（待办、已取消、人工在处理）不在这里放回去。 */
const PARKED_BY_RUN: ReadonlySet<TaskStatus> = new Set(['needs_you', 'failed'])

/**
 * 让一次已经停靠的运行重新推进（按条目重试、人对审批步骤做出决定）之前，把它归属的任务放回进行中。
 * 状态回写把任务停在「需要你处理」或「失败」之后，委派端口不会再给它派发（只给 todo/running 的任务派发）：
 * 不先放回去，运行一推进就在派发处被拒。只对经启动路径登记的运行这么做；
 * 未核实的停止阻断、取消等既有守卫照常由状态机拦下（这里不绕）。
 * 返回一个函数：推进没有被接受时调用它，把任务停回原状。
 */
export function reopenWorkflowTaskForAdvance(store: AdeStore, run: WorkflowRunRow): () => void {
  const noop = (): void => undefined
  if (!run.taskId || !getWorkflowTaskStart(store, run.requestId)) return noop
  const task = store.getTask(run.taskId)
  if (!task || !PARKED_BY_RUN.has(task.status)) return noop
  const parked = { status: task.status, reason: task.errorMessage ?? task.blockedReason }
  store.transitionTask({
    taskId: task.id,
    toStatus: 'running',
    actor: 'bot',
    reason: '工作流重新推进',
    bypassReason: '工作流重新推进：按条目重试，或对审批步骤做出决定'
  })
  return () => {
    try {
      store.transitionTask({
        taskId: task.id,
        toStatus: parked.status,
        actor: 'bot',
        ...(parked.reason ? { reason: parked.reason, summary: parked.reason } : {})
      })
    } catch {
      // 停回去只是恢复原状；被别的守卫拒绝时，拒绝原因已经由那条守卫记录
    }
  }
}

/** 经本项目宿主的协调器登记运行，并把启动记录推进到 registered。 */
function registerRun(
  store: AdeStore,
  task: Task,
  record: WorkflowTaskStartRow,
  prepared: PreparedStart,
  deps: WorkflowHostDeps,
  options: WorkflowStartOptions
): WorkflowStartOutcome {
  try {
    const host = getProjectWorkflowHost(store, task.projectId, deps)
    const association = host.coordinator.startRun({
      projectId: task.projectId,
      requestId: record.id,
      kit: prepared.plan.kit,
      confirmed: record.confirmed,
      items: prepared.plan.items,
      goal: record.goal,
      taskId: task.id,
      ...(prepared.rework ? { rework: prepared.rework } : {})
    })
    markWorkflowTaskStartRegistered(store, record.id, association.runId)
    watchWorkflowRun(store, task.projectId, association.runId, deps, () => options.onSettled?.(association.runId))
    return {
      kind: 'workflow_accepted',
      taskId: task.id,
      runId: association.runId,
      revision: association.revision,
      deduplicated: association.status === 'deduplicated'
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 这个请求号的运行其实已经登记（并发的一方先登记、这一方被拒）：那一行仍是已登记，不改成失败
    if (!getWorkflowRunByRequest(store, task.projectId, record.id)) {
      markWorkflowTaskStartFailed(store, record.id, reason)
    }
    parkTask(store, task.id, `工作流启动被拒：${reason}`)
    return reject(
      'WORKFLOW_START_REJECTED',
      `工作流启动被拒：${reason}`,
      '按原因处理后重新执行；宿主不会改用其他 Kit 或执行器'
    )
  }
}

/**
 * 启动一项已确认的工作流任务。只接受待开始 (todo) 的任务：认领（转 running）之后它不会再被认领一次。
 * 被拒时任务保持原状（开关未开、核对未通过、未就绪）或停在「需要你处理」（登记被拒），不建任何运行。
 */
export function startWorkflowTask(
  store: AdeStore,
  taskId: string,
  deps: WorkflowHostDeps,
  options: WorkflowStartOptions = {}
): WorkflowStartOutcome {
  const task = store.getTask(taskId)
  if (!task) return reject('WORKFLOW_TASK_NOT_STARTABLE', `Task ${taskId} 不存在`, '刷新任务列表后重试')
  const workflow = task.execution?.workflow
  if (!workflow || !declaresWorkflowExecution(store, task)) {
    return reject(
      'WORKFLOW_TASK_NOT_STARTABLE',
      '这张任务没有可启动的工作流声明，不走工作流启动路径',
      '按普通任务执行，或重新确认执行方式'
    )
  }
  if (!workflowKitPolicy().starting) {
    return reject(
      'WORKFLOW_START_DISABLED',
      workflowStartDisabledReason(workflow),
      `由宿主打开开关 ${WORKFLOW_KIT_START_ENV}=1，或把这张任务改成普通执行`
    )
  }
  if (task.status !== 'todo') {
    return reject(
      'WORKFLOW_TASK_NOT_STARTABLE',
      `任务当前状态为 ${task.status}，只有待开始 (todo) 的工作流任务可以启动`,
      '先让任务回到待开始'
    )
  }
  if (!declaresWorkflowExecution(store, task)) {
    return reject(
      'WORKFLOW_TASK_NOT_STARTABLE',
      '这张任务没有声明工作流执行，不走工作流启动路径',
      '按普通任务执行'
    )
  }
  const claimSnapshot = captureTaskClaimSnapshot(store, task)
  const prepared = prepare(store, task)
  if (!prepared.ok) return prepared.rejection

  // 只有最近的一次启动已经登记了运行、而且还没结束时，再次启动才是拿回原运行的关联、不会发出新的调用。
  // 其余每一种都会登记一个新的运行——第一次启动、上一次已经结束、启动记录还没登记运行（认领之后中断、
  // 认领时被拒）——之前都先核对以前的运行里有没有结果不明的调用：有就不建运行、不调用 Agent、不预占费用，
  // 换一个请求号再启动也绕不过对账（05D D2 复审修正 D2-04；第二轮复审修正 D2-05）。
  if (!hasReusableRun(store, task)) {
    const unknown = workflowUnknownCalls(store, task, deps)
    if (unknown.length > 0) {
      return reject('WORKFLOW_RECONCILIATION_REQUIRED', reconciliationReason(unknown), RECONCILIATION_RESOLUTION)
    }
  }

  // 启动记录与 running 认领在同一事务提交；任何拒绝都同时回滚。提交后、登记前崩溃才留下
  // claiming + running 的可恢复现场；历史两步写入留下的 claiming + todo 记录仍可按原约定沿用。
  let record: WorkflowTaskStartRow
  let lockedPrepared: PreparedStart
  let claimedTask: Task
  try {
    const claimed = claimTaskWithFence(store, {
      task,
      snapshot: claimSnapshot,
      actor: 'bot',
      reason: `工作流任务已确认，启动 ${prepared.prepared.plan.kit.id}@${prepared.prepared.plan.kit.version}`,
      ...(options.beforeClaim ? { beforeClaim: options.beforeClaim } : {}),
      createFence: (current) => {
        const locked = prepare(store, current)
        if (!locked.ok) throw new WorkflowClaimPreparationError(locked.rejection)
        const previous=latestWorkflowTaskStart(store,current.id)
        // Mismatched historical claim can only be parked as REQUEST_CONFLICT, not dispatched.
        const conflictOnly=previous?.state==='claiming'&&previous.requestDigest!==locked.prepared.requestDigest
        if (!hasReusableRun(store,current) && !conflictOnly) {
          const capacity=workflowCapacity(store,current.projectId,current.id)
          if(!capacity.available)throw new WorkflowClaimPreparationError(reject('WORKFLOW_CAPACITY_FULL',`工作流队列已满：项目 ${capacity.projectOccupied}/${capacity.projectLimit}，设备 ${capacity.deviceOccupied}/${capacity.deviceLimit}`,'保留待办；等待已启动工作流结算后再推进，不增加并发或重复调用'))
        }
        const record = chooseStartRecord(store, current, locked.prepared)
        if (locked.prepared.artifactSnapshot && locked.prepared.artifactSnapshot.length > 0) {
          recordArtifactInputSnapshot(store, {
            projectId: current.projectId,
            taskId: current.id,
            ownerKind: 'workflow_start',
            ownerId: record.id,
            executionRevision: current.updatedAt,
            dependencyDigest: store.listTaskDependencies(current.id)
              .map((dependency) => `${dependency.ordinal}:${dependency.sourceMask}:${dependency.upstreamTaskId}`)
              .join('|'),
            baselineVersion: getWorkOrderTaskLink(store, current.id)?.baselineVersion ?? null,
            items: locked.prepared.artifactSnapshot
          })
        }
        return { record, prepared: locked.prepared }
      }
    })
    record = claimed.fence.record
    lockedPrepared = claimed.fence.prepared
    claimedTask = claimed.task
  } catch (error) {
    if (error instanceof WorkflowClaimPreparationError) return error.rejection
    const reason = error instanceof Error ? error.message : String(error)
    if (error instanceof TaskDependencyBlockedError) {
      return reject(
        'WORKFLOW_UPSTREAM_PENDING',
        `上游还没完成：${reason}`,
        '等上游任务被验收后再启动；宿主不会跳过依赖'
      )
    }
    return reject('WORKFLOW_START_REJECTED', `认领任务时被拒：${reason}`, '按最新计划与任务状态重新执行')
  }
  return registerRun(store, claimedTask, record, lockedPrepared, deps, options)
}

/**
 * 补查停在 claiming 的启动（循环开始或重启后调用）：已经登记的只把关联补齐，不推进；
 * 还没登记的可以安全重试——登记先于任何外部效果，没有运行行就什么都没发生。
 * 启动开关关闭时不动它们：恢复不等于新认领，等开关打开再补。
 */
export function resumeWorkflowTaskStarts(
  store: AdeStore,
  projectId: string,
  deps: WorkflowHostDeps,
  options: WorkflowStartOptions = {}
): { registered: number; retried: number; failed: number } {
  const result = { registered: 0, retried: 0, failed: 0 }
  if (!workflowKitPolicy().starting) return result
  for (const record of listClaimingWorkflowTaskStarts(store, projectId)) {
    const task = store.getTask(record.taskId)
    if (!task || task.projectId !== projectId) continue
    const run = record.runId
      ? getWorkflowRun(store, record.runId)
      : getWorkflowRunByRequest(store, projectId, record.id)
    if (run) {
      markWorkflowTaskStartRegistered(store, record.id, run.id)
      result.registered += 1
      continue
    }
    if (task.status === 'cancelled') {
      markWorkflowTaskStartFailed(store, record.id, '任务已取消，运行没有登记')
      result.failed += 1
      continue
    }
    // 任务已回到别的状态（被人工处理、人工重新执行）：不自动重启，留给下一次显式启动
    if (task.status !== 'running') continue
    const claimSnapshot = captureTaskClaimSnapshot(store, task)
    const prepared = prepare(store, task)
    if (!prepared.ok) {
      markWorkflowTaskStartFailed(store, record.id, prepared.rejection.reason)
      parkTask(store, task.id, `工作流启动没有完成：${prepared.rejection.reason}`)
      result.failed += 1
      continue
    }
    if (prepared.prepared.requestDigest !== record.requestDigest) {
      const reason = '任务内容与认领时不一致，原来的启动记录不能再沿用'
      markWorkflowTaskStartFailed(store, record.id, reason)
      parkTask(store, task.id, `工作流启动没有完成：${reason}`)
      result.failed += 1
      continue
    }
    // 这次补登记会发出新的调用：以前的运行里有结果不明的调用时同样不派发（05D D2 复审修正 D2-04）
    const unknown = workflowUnknownCalls(store, task, deps)
    if (unknown.length > 0) {
      const reason = reconciliationReason(unknown)
      markWorkflowTaskStartFailed(store, record.id, reason)
      parkTask(store, task.id, `工作流启动没有完成：${reason}`)
      result.failed += 1
      continue
    }
    let current: Task
    try {
      current = revalidateTaskClaim(store, task, claimSnapshot, options.beforeClaim)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      markWorkflowTaskStartFailed(store, record.id, reason)
      parkTask(store, task.id, `工作流启动没有完成：${reason}`)
      result.failed += 1
      continue
    }
    const lockedPrepared = prepare(store, current)
    if (!lockedPrepared.ok) {
      markWorkflowTaskStartFailed(store, record.id, lockedPrepared.rejection.reason)
      parkTask(store, current.id, `工作流启动没有完成：${lockedPrepared.rejection.reason}`)
      result.failed += 1
      continue
    }
    if (lockedPrepared.prepared.requestDigest !== record.requestDigest) {
      const reason = '任务内容与认领时不一致，原来的启动记录不能再沿用'
      markWorkflowTaskStartFailed(store, record.id, reason)
      parkTask(store, current.id, `工作流启动没有完成：${reason}`)
      result.failed += 1
      continue
    }
    const outcome = registerRun(store, current, record, lockedPrepared.prepared, deps, options)
    if (outcome.kind === 'workflow_accepted') result.retried += 1
    else result.failed += 1
  }
  return result
}
