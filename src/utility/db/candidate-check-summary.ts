import type { AgentRun, Asset, Task, TaskCandidateCheckSummaryView } from '../../shared/contracts'
import { candidateCheckSummary, selectCurrentCandidateAssets } from '../../shared/candidate-checks'
import { getLinkedAssetsRaw } from './assets'
import { rowToAgentRun, rowToAsset, rowToTask } from './rows'
import { isPathReadable, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { taskQualitySummary } from './task-quality'

const CANDIDATE_SUMMARY_CHUNK_SIZE = 500

export function candidateHasFailedCheck(asset: Asset): boolean {
  if (asset.verificationStatus === 'unplayable') return true
  if (asset.verificationStatus === 'missing_source') return !isPathReadable(asset.filePath)
  return false
}

function candidateSummaryOf(
  task: Task,
  candidatePool: readonly Asset[],
  getRun: (runId: string) => Pick<AgentRun, 'taskId' | 'artifactIds'> | null
): TaskCandidateCheckSummaryView {
  const assets = selectCurrentCandidateAssets(task, candidatePool, getRun)
  const target = task.targetArtifactId
    ? candidatePool.find((asset) => asset.id === task.targetArtifactId && asset.taskId === task.id) ?? null
    : null
  const localSummary = candidateCheckSummary(assets)
  return {
    taskId: task.id,
    projectId: task.projectId,
    targetArtifactId: task.targetArtifactId,
    candidateRunId: target?.runId ?? null,
    candidateArtifactIds: assets.map((asset) => asset.id),
    ...localSummary,
    failed: assets.some(candidateHasFailedCheck)
  }
}

export function getTaskCandidateCheckSummary(
  store: AdeStore,
  task: Task
): TaskCandidateCheckSummaryView {
  return {
    ...candidateSummaryOf(
      task,
      getLinkedAssetsRaw(store, task.id, task.targetArtifactId),
      (runId) => store.getAgentRun(runId)
    ),
    quality: taskQualitySummary(store, task)
  }
}

export function getTasksCandidateCheckSummary(
  store: AdeStore,
  taskIds: readonly string[]
): TaskCandidateCheckSummaryView[] {
  const uniqueIds = [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  const byId = new Map<string, TaskCandidateCheckSummaryView>()

  for (let start = 0; start < uniqueIds.length; start += CANDIDATE_SUMMARY_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(start, start + CANDIDATE_SUMMARY_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const taskRows = store.db
      .prepare(`SELECT * FROM tasks WHERE id IN (${placeholders})`)
      .all(...chunk) as SqlRow[]
    if (taskRows.length === 0) continue
    const tasks = taskRows.map(rowToTask)
    const projectTasks = new Map<string, Task[]>()
    for (const projectId of new Set(tasks.map((task) => task.projectId))) {
      projectTasks.set(projectId, store.listTasks(projectId))
    }
    const presentIds = tasks.map((task) => task.id)
    const presentPlaceholders = presentIds.map(() => '?').join(', ')

    const assetRows = store.db
      .prepare(
        `SELECT * FROM assets WHERE task_id IN (${presentPlaceholders})
         ORDER BY version_no DESC, created_at DESC, rowid DESC`
      )
      .all(...presentIds) as SqlRow[]
    const assetsByTaskId = new Map<string, Asset[]>()
    for (const row of assetRows) {
      const asset = rowToAsset(row)
      const taskId = asset.taskId!
      const list = assetsByTaskId.get(taskId) ?? []
      list.push(asset)
      assetsByTaskId.set(taskId, list)
    }

    const runIds = [...new Set(tasks.flatMap((task) => {
      const target = task.targetArtifactId
        ? (assetsByTaskId.get(task.id) ?? []).find((asset) => asset.id === task.targetArtifactId)
        : null
      return target?.runId ? [target.runId] : []
    }))]
    const runsById = new Map<string, AgentRun>()
    if (runIds.length > 0) {
      const runPlaceholders = runIds.map(() => '?').join(', ')
      const runRows = store.db
        .prepare(`SELECT * FROM agent_runs WHERE id IN (${runPlaceholders})`)
        .all(...runIds) as SqlRow[]
      for (const row of runRows) {
        const run = rowToAgentRun(row)
        runsById.set(run.id, run)
      }
    }

    for (const task of tasks) {
      byId.set(task.id, {
        ...candidateSummaryOf(task, assetsByTaskId.get(task.id) ?? [], (runId) => runsById.get(runId) ?? null),
        quality: taskQualitySummary(store, task, projectTasks.get(task.projectId))
      })
    }
  }

  return uniqueIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}
