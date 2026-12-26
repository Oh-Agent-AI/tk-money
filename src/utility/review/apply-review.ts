import type {
  ReviewTaskInput,
  ReviewTaskReceipt,
  ReviewTaskResult,
  SkillMeta,
  Task,
  WorkflowScheduleReceipt
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import {
  canAutoExecute,
  classifyExecution,
  executionRuntimeGapReason,
  nonAutomaticReason
} from '../../shared/execution'
import { runTaskExecutor } from '../executor/task-executor'
import { resolveTaskRuntime } from '../members/task-runtime'
import { workflowKitPolicy } from '../coordinator/workflow-kit-policy'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'

export interface ApplyReviewDeps {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  skills?: SkillMeta[]
  agentSessions?: NativeAgentSessionPort
  requestWorkflowScheduling?: (projectId: string) => WorkflowScheduleReceipt
}

function candidateVersionOf(store: AdeStore, task: Task): number | null {
  if (!task.targetArtifactId) return null
  return store.getAsset(task.targetArtifactId)?.versionNo ?? null
}

function reviewReceipt(
  store: AdeStore,
  task: Task,
  decision: 'approve' | 'reject',
  rework: ReviewTaskReceipt['rework'],
  message: string,
  runId: string | null = null,
  runStatus: ReviewTaskReceipt['runStatus'] = null,
  workflowRunId: string | null = null
): ReviewTaskReceipt {
  return {
    decision,
    taskStatus: task.status,
    candidateArtifactId: task.targetArtifactId,
    candidateVersionNo: candidateVersionOf(store, task),
    rework,
    message,
    runId,
    runStatus,
    workflowRunId
  }
}

/**
 * 验收决定入口：先在宿主事务里完成版本绑定与状态校验（reviewTask），再按真实执行回执给出结果。
 * 退回只把任务放回 todo，绝不伪造 running：
 * - 人工 / 不可自动执行 / 缺 Runtime：返回 pending_manual（已退回待修改，附未自动启动原因）；
 * - Workflow：开关开启且 Project Loop 明确接收调度才报 queued；未开启报 pending_manual，接收失败报 start_failed；
 * - 直接执行：拿到真实 run 回执才报 started；启动抛错或运行失败报 start_failed（退回本身已生效，原因如实返回）。
 */
export async function applyReviewDecision(
  deps: ApplyReviewDeps,
  input: ReviewTaskInput
): Promise<ReviewTaskResult> {
  const reviewed = deps.store.reviewTask(input)
  if (input.decision !== 'reject') {
    // 签收事务已提交后再唤醒项目调度：暂停/取消门禁由调度入口统一检查。
    if (deps.requestWorkflowScheduling) {
      try {
        const scheduling = deps.requestWorkflowScheduling(reviewed.projectId)
        if (!scheduling.accepted && scheduling.blockedReason) {
          deps.store.recordActivity({
            projectId: reviewed.projectId,
            accountTrackId: reviewed.accountTrackId,
            taskId: reviewed.id,
            actor: input.actor ?? 'user',
            action: 'task.acceptance_scheduling_blocked',
            eventType: 'acceptance_scheduling_blocked',
            decision: 'blocked',
            reason: `验收已通过，但项目调度未启动：${scheduling.blockedReason}`
          })
        }
      } catch (err) {
        deps.store.recordActivity({
          projectId: reviewed.projectId,
          accountTrackId: reviewed.accountTrackId,
          taskId: reviewed.id,
          actor: input.actor ?? 'user',
          action: 'task.acceptance_scheduling_blocked',
          eventType: 'acceptance_scheduling_blocked',
          decision: 'blocked',
          reason: `验收已通过，但唤醒项目调度失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    }
    return {
      task: reviewed,
      receipt: reviewReceipt(deps.store, reviewed, 'approve', 'not_applicable', '验收通过，任务状态已更新')
    }
  }

  const finish = (
    task: Task,
    rework: ReviewTaskReceipt['rework'],
    message: string,
    runId: string | null = null,
    runStatus: ReviewTaskReceipt['runStatus'] = null,
    workflowRunId: string | null = null
  ): ReviewTaskResult => ({
    task,
    receipt: reviewReceipt(deps.store, task, 'reject', rework, message, runId, runStatus, workflowRunId)
  })

  const dispatch = classifyExecution(reviewed)
  if (dispatch.kind === 'workflow') {
    if (!workflowKitPolicy().starting) {
      return finish(
        reviewed,
        'pending_manual',
        '已退回待修改（尚未自动执行）：退回理由已记录；需要宿主开启 ADE_WORKFLOW_KIT_START=1 后再启动，当前详情中的手动入口也受同一门禁限制'
      )
    }

    const schedulingFailed = (reason: string): ReviewTaskResult => {
      const latestTask = deps.store.getTask(reviewed.id) ?? reviewed
      deps.store.recordActivity({
        projectId: latestTask.projectId,
        accountTrackId: latestTask.accountTrackId,
        taskId: latestTask.id,
        actor: input.actor ?? 'user',
        action: 'task.review_rework_failed',
        eventType: 'review_rework_failed',
        decision: 'blocked',
        reason: `退回已记录，但 Project Loop 未接收返工调度：${reason}`
      })
      return finish(
        latestTask,
        'start_failed',
        `退回理由已记录（任务已回到待开始），但 Project Loop 未接收返工调度：${reason}`
      )
    }
    if (!deps.requestWorkflowScheduling) return schedulingFailed('宿主未提供项目调度入口')

    try {
      const priorRunIds = new Set(deps.store.listWorkflowRuns({ taskId: reviewed.id }).map((run) => run.id))
      const scheduling = deps.requestWorkflowScheduling(reviewed.projectId)
      const latestTask = deps.store.getTask(reviewed.id) ?? reviewed
      if (!scheduling.accepted && scheduling.blockedReason) {
        return finish(
          latestTask,
          'pending_manual',
          `已退回待修改（尚未自动执行）：${scheduling.blockedReason}`
        )
      }
      if (!scheduling.accepted) return schedulingFailed('项目执行循环没有确认接收')

      const createdRun = deps.store.listWorkflowRuns({ taskId: reviewed.id })
        .filter((run) => !priorRunIds.has(run.id))
        .at(-1)
      if (createdRun) {
        const message = `已退回并登记新的 Workflow 返工运行 ${createdRun.id}（修订 r${createdRun.revision}）；运行由宿主在后台推进`
        deps.store.recordActivity({
          projectId: latestTask.projectId,
          accountTrackId: latestTask.accountTrackId,
          taskId: latestTask.id,
          actor: input.actor ?? 'user',
          action: 'task.review_rework_started',
          eventType: 'review_rework_started',
          decision: 'allowed',
          reason: message,
          metadata: { workflowRunId: createdRun.id, revision: createdRun.revision }
        })
        return finish(latestTask, 'started', message, null, null, createdRun.id)
      }
      if (latestTask.status === 'needs_you' || latestTask.status === 'failed' || latestTask.status === 'cancelled') {
        return schedulingFailed(
          latestTask.blockedReason ?? latestTask.errorMessage ?? `任务已变为 ${latestTask.status}，但没有登记新的 Workflow 运行`
        )
      }
      if (latestTask.status !== 'todo') {
        return schedulingFailed(`任务当前为 ${latestTask.status}，但没有登记新的 Workflow 运行`)
      }

      const message = `已退回，Project Loop 已接收返工调度（${scheduling.alreadyRunning ? '项目循环正在运行' : '已唤醒项目循环'}）：任务等待启动，当前尚未登记新的 Workflow 运行`
      deps.store.recordActivity({
        projectId: latestTask.projectId,
        accountTrackId: latestTask.accountTrackId,
        taskId: latestTask.id,
        actor: input.actor ?? 'user',
        action: 'task.review_rework_queued',
        eventType: 'review_rework_queued',
        decision: 'allowed',
        reason: message,
        metadata: { alreadyRunning: scheduling.alreadyRunning }
      })
      return finish(latestTask, 'queued', message)
    } catch (err) {
      return schedulingFailed(err instanceof Error ? err.message : String(err))
    }
  }

  if (!canAutoExecute(reviewed)) {
    return finish(
      reviewed,
      'pending_manual',
      `已退回待修改（未自动执行）：${nonAutomaticReason(reviewed)}`
    )
  }

  const { runtimeId } = resolveTaskRuntime(deps.store, reviewed, dispatch)
  const runtimeGap = executionRuntimeGapReason(
    reviewed,
    runtimeId,
    hostRuntimeAdapterCapabilityOptions(deps.store, runtimeId)
  )
  if (runtimeGap) {
    return finish(
      reviewed,
      'pending_manual',
      `已退回待修改（未自动启动，缺少执行条件）：${runtimeGap}`
    )
  }

  const priorRunIds = new Set(deps.store.listAgentRuns(reviewed.id).map((run) => run.id))
  let returnedRunId: string | null = null
  try {
    const result = await runTaskExecutor({
      store: deps.store,
      guardrails: deps.guardrails,
      dataDir: deps.dataDir,
      taskId: reviewed.id,
      triggeredBy: input.actor ?? 'user',
      skills: deps.skills,
      ...(deps.agentSessions ? { agentSessions: deps.agentSessions } : {})
    })

    returnedRunId = result.run.id
    if (priorRunIds.has(result.run.id)) {
      throw new Error(`返工执行器返回了返工前已存在的 Run（${result.run.id}），不能作为本次返工回执`)
    }

    const returnedRun = deps.store.getAgentRun(result.run.id) ?? result.run
    if (returnedRun.status === 'running') {
      deps.store.updateAgentRun(returnedRun.id, {
        status: 'failed',
        errorMessage: returnedRun.errorMessage ?? '验收退回后的重试没有正常结束',
        finishedAt: new Date().toISOString()
      })
    }

    const latestTask = deps.store.getTask(reviewed.id) ?? result.task
    const run = deps.store.getAgentRun(result.run.id) ?? result.run
    const runRef = `#${run.id.slice(0, 12)}`
    if (run.status === 'failed' || run.status === 'cancelled') {
      return finish(
        latestTask,
        'start_failed',
        run.status === 'failed'
          ? `已退回并发起返工运行 ${runRef}，但该次运行失败：${run.errorMessage || '请查看运行记录'}`
          : `已退回并发起返工运行 ${runRef}，但该次运行已取消，未产生新交付`,
        run.id,
        run.status
      )
    }
    return finish(
      latestTask,
      'started',
      run.status === 'succeeded'
        ? `已退回并完成一次返工运行 ${runRef}，已登记新的运行记录与产物`
        : `已启动返工（运行 ${runRef} 正在执行），退回理由已记录`,
      run.id,
      run.status
    )
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const newRuns = deps.store.listAgentRuns(reviewed.id).filter((run) => !priorRunIds.has(run.id))
    const createdRun = returnedRunId
      ? newRuns.find((run) => run.id === returnedRunId) ?? null
      : newRuns.length === 1
        ? newRuns[0]!
        : null
    const latestTask = deps.store.getTask(reviewed.id) ?? reviewed
    deps.store.recordActivity({
      projectId: latestTask.projectId,
      accountTrackId: latestTask.accountTrackId,
      taskId: latestTask.id,
      actor: input.actor ?? 'user',
      action: 'task.review_rework_failed',
      eventType: 'review_rework_failed',
      decision: 'blocked',
      reason: `退回已记录，但启动返工失败：${reason}`,
      ...(createdRun ? { metadata: { runId: createdRun.id } } : {})
    })
    return finish(
      latestTask,
      'start_failed',
      `退回理由已记录（任务已回到待开始），但启动返工失败：${reason}`,
      createdRun?.id ?? null,
      createdRun?.status ?? null
    )
  }
}
