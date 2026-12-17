import type { ReviewTaskInput, SkillMeta, Task } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { canAutoExecute, executionRuntimeGapReason } from '../../shared/execution'
import { runTaskExecutor } from '../executor/task-executor'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'

export interface ApplyReviewDeps {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  skills?: SkillMeta[]
  agentSessions?: NativeAgentSessionPort
}

/**
 * Review reject used to flip the task to `running` without starting a run.
 * Rejection now returns the task to `todo` and, for roles that have an executor,
 * starts a real attempt. Failures and blocks are recorded on that run.
 */
export async function applyReviewDecision(deps: ApplyReviewDeps, input: ReviewTaskInput): Promise<Task> {
  const reviewed = deps.store.reviewTask(input)
  if (input.decision !== 'reject') return reviewed
  if (!canAutoExecute(reviewed)) return reviewed
  const runtimeId = deps.store.getRuntimeBinding(reviewed.agentRole, reviewed.projectId).runtimeId
  if (executionRuntimeGapReason(
    reviewed,
    runtimeId,
    hostRuntimeAdapterCapabilityOptions(deps.store, runtimeId)
  )) return reviewed

  const result = await runTaskExecutor({
    store: deps.store,
    guardrails: deps.guardrails,
    dataDir: deps.dataDir,
    taskId: reviewed.id,
    triggeredBy: input.actor ?? 'user',
    skills: deps.skills,
    ...(deps.agentSessions ? { agentSessions: deps.agentSessions } : {})
  })

  const leaked = deps.store.listAgentRuns(reviewed.id).find((run) => run.status === 'running')
  if (leaked) {
    deps.store.updateAgentRun(leaked.id, {
      status: 'failed',
      errorMessage: leaked.errorMessage ?? '验收退回后的重试没有正常结束',
      finishedAt: new Date().toISOString()
    })
  }
  return deps.store.getTask(reviewed.id) ?? result.task
}
