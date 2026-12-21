import { createHash } from 'node:crypto'
import { nowIso } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { getManagerSettings } from '../db/manager-policy'
import { emitManagerDomainEvent } from '../db/manager-event-emit'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { listWorkflowRuns, workflowBatchTerminal, workflowRunBatchStatus } from '../db/workflow-runs'
import { dependencySatisfied } from './task-selection'
import { hasUnreconciledProductionCost } from '../db/actual-costs'

function stableHash(value: string): number {
  return createHash('sha256').update(value).digest().readUInt32BE(0)
}

/**
 * D5-B：项目没有可执行工作但仍有未达成目标时，投递一条可去重的 project_idle 事件。
 * 等待人工、在途 Workflow、停止未对账、暂停或 KR 证据已达成时都不触发；同一稳定状态只产生一次。
 */
export function emitProjectIdleEventIfNeeded(
  store: AdeStore,
  projectId: string,
  options: { waitingOnHuman?: boolean } = {}
): boolean {
  if (options.waitingOnHuman) return false
  if (!getManagerSettings(store, projectId).enabled) return false
  if (store.getBotState(projectId)?.paused) return false
  const project = store.getProject(projectId)
  if (!project || project.status === 'archived') return false
  const objective = store.getActiveObjective(projectId)
  if (!objective) return false
  const keyResults = store.listKeyResults(objective.id)
  const latestEvaluations = store.getLatestKrEvaluations(objective.id)
  const scores = new Map(latestEvaluations.map((evaluation) => [evaluation.keyResultId, evaluation.score]))
  if (keyResults.length > 0 &&
      keyResults.every((kr) => {
        const score = scores.get(kr.id)
        return score !== null && score !== undefined && score >= 0.7
      })) {
    return false
  }

  const tasks = store.listTasks(projectId)
  if (tasks.some((task) =>
    task.status === 'running' || task.status === 'review' ||
    task.status === 'needs_you' || task.status === 'failed'
  )) {
    return false
  }
  if (tasks.some((task) => getTaskUnresolvedStopBlockReason(store, task) !== null)) return false
  if (listWorkflowRuns(store, { projectId }).some((run) =>
    !workflowBatchTerminal(workflowRunBatchStatus(store, run.id))
  )) return false
  const runningRuns = store.db
    .prepare("SELECT 1 AS present FROM agent_runs WHERE project_id = ? AND status IN ('queued', 'running') LIMIT 1")
    .get(projectId)
  if (runningRuns) return false
  if (hasUnreconciledProductionCost(store, projectId)) return false
  const pendingReservation = store.db
    .prepare("SELECT 1 AS present FROM production_cost_reservations WHERE project_id = ? AND status = 'reserved' LIMIT 1")
    .get(projectId)
  if (pendingReservation) return false

  const openTasks = tasks.filter((task) => task.status !== 'done' && task.status !== 'cancelled')
  if (openTasks.some((task) => task.status === 'todo' && dependencySatisfied(store, task))) {
    return false
  }

  const blockedSummary = openTasks.length > 0
    ? openTasks.map((task) => {
        const dependencies = store.listTaskDependencies(task.id)
          .map((dependency) => {
            const upstream = store.getTask(dependency.upstreamTaskId)
            return `${dependency.upstreamTaskId}:${upstream?.status ?? 'missing'}`
          })
          .sort()
          .join(',')
        return `${task.id}:${task.status}:${task.blockedReason ?? ''}:${dependencies}`
      }).sort().join('|')
    : 'no-open-tasks'
  const plan = store.db
    .prepare(
      `SELECT preview_token, version FROM plan_confirmations
        WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(projectId) as { preview_token?: string; version?: number } | undefined
  const planVersion = plan ? Number(plan.version ?? 1) : 0
  const planKey = plan?.preview_token ? `${String(plan.preview_token)}@v${planVersion}` : 'no-plan'
  const krSummary = keyResults
    .map((kr) => `${kr.id}:${scores.get(kr.id) ?? 'unknown'}`)
    .sort()
    .join(',')
  const stateKey = `${projectId}|${objective.id}|${krSummary}|${planKey}|${blockedSummary}`
  return emitManagerDomainEvent(store, projectId, {
    eventId: `project_idle:${stableHash(stateKey).toString(16)}`,
    type: 'project_idle',
    ref: projectId,
    occurredAt: nowIso(),
    stateVersion: stableHash(stateKey)
  }, {
    objectiveId: objective.id,
    objectiveTitle: objective.title,
    planId: plan?.preview_token ?? null,
    planVersion,
    openTaskCount: openTasks.length,
    blockedSummary,
    missingKrDataCount: keyResults.filter((kr) => scores.get(kr.id) == null).length
  })
}
