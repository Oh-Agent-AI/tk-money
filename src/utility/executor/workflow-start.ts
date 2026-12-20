/**
 * 05D D2：工作流任务的启动路径（05D 规格 §4「计划与运行是两次核对」「启动和调度」）。
 *
 * Project Loop 对一项已确认的工作流任务调用这里：重新核对（目录、绑定、输出、就绪度）→ 落启动记录、
 * 认领任务 → 经本项目宿主的协调器登记运行 → 返回关联。登记之后协调器在后台推进，调用方立即拿到结果、
 * 让出调度槽；这里不在任何数据库事务里等待 Agent。
 *
 * 幂等：同一任务同一内容的启动复用同一行启动记录（同一个请求号）；并发由协调器与数据库的唯一约束裁决，
 * 后到的一方拿到原运行的关联（deduplicated）。上一次运行已经结束后重新执行，另起一行（新的请求号）。
 * 可恢复：认领与登记之间崩溃，启动记录停在 claiming——登记先于任何外部效果，没有运行行就可以安全重试。
 * 本文件不含 Kit 的领域内容，也不启动任何未经确认的任务。
 */
import type { Task, TaskStatus, WorkflowAcceptedResult } from '../../shared/contracts'
import { WORKFLOW_KIT_START_ENV, workflowStartDisabledReason } from '../../shared/execution'
import { workflowKitPolicy } from '../coordinator/workflow-kit-policy'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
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
  | 'WORKFLOW_START_DISABLED'
  /** 任务的状态或执行契约不允许启动。 */
  | 'WORKFLOW_TASK_NOT_STARTABLE'
  /** 启动前重新核对没有通过：Kit、绑定或输出与确认时不一致。 */
  | 'WORKFLOW_PLAN_CHANGED'
  /** 现在不能启动：没有已验证的 Runtime 等。 */
  | 'WORKFLOW_NOT_READY'
  /** 登记运行时被拒：请求冲突、确认快照失配、授权或阻塞。 */
  | 'WORKFLOW_START_REJECTED'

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
  /**
   * 运行停靠之后调用（全部条目不再推进：结束、失败或停下等人决定）。调用方据此把运行状态回写到任务。
   * 只有本次确实在这个进程里启动的运行才会调用；拿回原运行关联的那一方不负责观察它。
   */
  readonly onSettled?: (runId: string) => void
}

/** 目标文字进 planHash 与请求摘要：取任务标题，截到固定长度，重试时保持一致。 */
const GOAL_MAX_CHARS = 120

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
}

type Prepared = { readonly ok: true; readonly prepared: PreparedStart } | {
  readonly ok: false
  readonly rejection: WorkflowStartRejected
}

/** 重新核对并建出这次启动的试算：计划与运行是两次核对，确认过的任务启动前再核对一遍。全程只读。 */
function prepare(store: AdeStore, task: Task): Prepared {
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
  const goal = task.title.trim().slice(0, GOAL_MAX_CHARS)
  const plan = buildWorkflowRunPlan(store, task.projectId, execution, goal)
  const requestDigest = runRequestDigest({
    kit: plan.kit,
    items: plan.items,
    modelConfig: null,
    budget: null,
    goal,
    taskId: task.id
  })
  return { ok: true, prepared: { plan, confirmed: confirmPlan(plan.trial), requestDigest, goal } }
}

/** 这次启动记录对应的运行是否已经结束；还没登记运行时为 false。 */
function startRunEnded(store: AdeStore, record: WorkflowTaskStartRow): boolean {
  const run = record.runId
    ? getWorkflowRun(store, record.runId)
    : getWorkflowRunByRequest(store, record.projectId, record.id)
  return run !== null && workflowBatchTerminal(workflowRunBatchStatus(store, run.id))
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
      taskId: task.id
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
  const prepared = prepare(store, task)
  if (!prepared.ok) return prepared.rejection

  // 先落启动记录、再认领：两步之间崩溃时记录停在 claiming 而任务仍是 todo，下一次启动沿用同一行。
  // 认领被守卫拒绝时（未解除的停止阻断等）任务留在 todo，这一行也没有登记任何运行，同样可以沿用。
  let record: WorkflowTaskStartRow
  try {
    record = chooseStartRecord(store, task, prepared.prepared)
    if (store.getTask(task.id)?.status === 'todo') {
      store.transitionTask({
        taskId: task.id,
        toStatus: 'running',
        actor: 'bot',
        reason: `工作流任务已确认，启动 ${prepared.prepared.plan.kit.id}@${prepared.prepared.plan.kit.version}`
      })
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return reject('WORKFLOW_START_REJECTED', `认领任务时被拒：${reason}`, '解除阻塞后重新执行')
  }
  return registerRun(store, store.getTask(task.id) ?? task, record, prepared.prepared, deps, options)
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
    const outcome = registerRun(store, task, record, prepared.prepared, deps, options)
    if (outcome.kind === 'workflow_accepted') result.retried += 1
    else result.failed += 1
  }
  return result
}
