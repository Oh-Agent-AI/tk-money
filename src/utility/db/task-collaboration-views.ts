/**
 * TK-Money V1.5-02 — 任务协作卡片的宿主只读摘要组合服务（SPEC §4.4 / AT44）。
 *
 * 只复用既有读取函数（getTask / listAgentRuns / listWorkerScopes / listWorkerMessages /
 * getAsset），不新增表、迁移或写操作。禁止每张卡重复拉取全部日志：这里只按任务读取
 * scope、run 与任务内消息；运行日志不进入摘要。
 *
 * 「未授权内容不可见」在组装时过滤：
 * - 每个 Worker 的产物只来自其授权 run 的 artifactIds，且必须归属本任务本项目的资产；
 * - 授权输入只来自 WorkerScope.inputManifest 的固化快照；
 * - 消息只含来源或目标为本任务的条目，其他任务/其他工单的内容不出现。
 */
import type {
  TaskCollaborationMessageView,
  TaskCollaborationSummaryView,
  TaskCollaborationWorkerView
} from '../../shared/task-collaboration-view-contracts'
import { taskCollaborationOwner } from '../../shared/task-collaboration-view-contracts'
import type { AdeStore } from './store'
import { listWorkerMessages, listWorkerScopes } from './worker-collaboration'
import { getWorkOrderTaskLink } from './work-orders'
import { nowIso } from './store-shared'
import type { Asset, AgentRun } from '../../shared/contracts'

/** 最近一次运行：按开始时间排序，同刻按 id 稳定排序（与看板停止证据同口径） */
function latestRun(runs: AgentRun[]): AgentRun | null {
  if (runs.length === 0) return null
  const ordered = [...runs].sort((a, b) =>
    a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt)
  )
  return ordered[ordered.length - 1]
}

/** Worker 产物按授权归属过滤：只承认其 run 清单内、归属本任务本项目的资产 */
function authorizedArtifacts(
  runs: AgentRun[],
  taskId: string,
  projectId: string,
  scopeRunId: string | null,
  assetsById: Map<string, Asset>
): string[] {
  if (!scopeRunId) return []
  const run = runs.find((candidate) => candidate.id === scopeRunId)
  if (!run || run.taskId !== taskId) return []
  const owned: string[] = []
  for (const artifactId of run.artifactIds) {
    const asset = assetsById.get(artifactId)
    if (asset && asset.taskId === taskId && asset.projectId === projectId) {
      owned.push(artifactId)
    }
  }
  return owned
}

export function getTaskCollaborationSummary(store: AdeStore, taskId: string): TaskCollaborationSummaryView {
  const trimmedTaskId = typeof taskId === 'string' ? taskId.trim() : ''
  if (!trimmedTaskId) throw new Error('taskId 必须是非空字符串')
  const task = store.getTask(trimmedTaskId)
  if (!task) throw new Error(`Task not found: ${trimmedTaskId}`)

  const scopes = listWorkerScopes(store, { taskId: task.id })
  const runs = store.listAgentRuns(task.id)
  const assetsById = new Map<string, Asset>()
  for (const run of runs) {
    for (const artifactId of run.artifactIds) {
      if (assetsById.has(artifactId)) continue
      const asset = store.getAsset(artifactId)
      if (asset) assetsById.set(artifactId, asset)
    }
  }

  // 消息按任务所属工单读取（scope 的工单 + 工单任务链接），再过滤到本任务：跨任务消息不进入摘要。
  // 尚未启动（没有 scope）的任务也能看到指向自己的消息，所以链接工单一并读取。
  const orderIds = [
    ...new Set([
      ...scopes.map((scope) => scope.orderId),
      getWorkOrderTaskLink(store, task.id)?.orderId ?? ''
    ])
  ].filter((orderId) => orderId !== '')
  const taskMessages: TaskCollaborationMessageView[] = []
  for (const orderId of orderIds) {
    for (const message of listWorkerMessages(store, { orderId })) {
      if (message.sourceTaskId !== task.id && message.targetTaskId !== task.id) continue
      taskMessages.push({
        id: message.id,
        kind: message.kind,
        status: message.status,
        sourceWorkerId: message.sourceWorkerId,
        targetWorkerId: message.targetWorkerId,
        sourceTaskId: message.sourceTaskId,
        targetTaskId: message.targetTaskId,
        question: message.question,
        createdAt: message.createdAt
      })
    }
  }

  const workers: TaskCollaborationWorkerView[] = scopes.map((scope) => {
    const run = scope.runId ? runs.find((candidate) => candidate.id === scope.runId) ?? null : null
    const active = scope.status === 'active' &&
      run !== null &&
      run.taskId === task.id &&
      run.status === 'running'
    const relatedMessages = taskMessages.filter(
      (message) =>
        message.sourceWorkerId === scope.workerId || message.targetWorkerId === scope.workerId
    )
    return {
      scopeId: scope.id,
      workerId: scope.workerId,
      scopeStatus: scope.status,
      runId: scope.runId,
      runStatus: run?.status ?? null,
      runtimeId: run?.runtimeId ?? null,
      active,
      waitingReason: run !== null && run.status === 'failed' ? run.errorMessage : null,
      artifactIds: authorizedArtifacts(runs, task.id, task.projectId, scope.runId, assetsById),
      inputArtifactIds: scope.inputManifest.artifacts.map((artifact) => artifact.artifactId),
      messageCount: relatedMessages.length,
      unreadMessageCount: relatedMessages.filter((message) => message.status === 'unread').length
    }
  })

  const owner = taskCollaborationOwner(task.assignee)
  const latest = latestRun(runs)
  return {
    taskId: task.id,
    projectId: task.projectId,
    taskStatus: task.status,
    owner: owner.owner,
    ownerUnverified: owner.unverified,
    runtimeId: latest?.runtimeId ?? null,
    activeWorkerCount: workers.filter((worker) => worker.active).length,
    workerCount: workers.length,
    workers,
    messages: taskMessages,
    readAt: nowIso()
  }
}
