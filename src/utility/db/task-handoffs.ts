import type {
  TaskHandoffCompletedItem,
  TaskHandoffNextStep,
  TaskHandoffRecordView,
  TaskHandoffRemainingItem,
  TaskHandoffResultView,
  TaskHandoffUnknownItem,
  TaskHandoffView
} from '../../shared/d5d-handoff-contracts'
import { rowToAsset } from './rows'
import { getTasksStopSummary } from './stop-block-guard'
import { taskQualitySummary } from './task-quality'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { syncContextIndexForHandoffRow } from '../search/context-index'

export interface BuildTaskHandoffOptions {
  eventId?: string
  assignmentVersion?: number
  planVersion?: number | null
}

function parseJson<T>(value: unknown, fallback: T): T {
  try {
    if (typeof value !== 'string' || !value) return fallback
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function latestPlanVersion(store: AdeStore, projectId: string, taskId: string): number | null {
  const rows = store.db
    .prepare('SELECT version, task_ids_json FROM plan_confirmations WHERE project_id = ? ORDER BY version DESC, created_at DESC, rowid DESC')
    .all(projectId) as SqlRow[]
  for (const row of rows) {
    const ids = parseJson<string[]>(row.task_ids_json, [])
    if (ids.includes(taskId)) return Number(row.version)
  }
  return null
}

function taskAssets(store: AdeStore, projectId: string, taskId: string): ReturnType<typeof rowToAsset>[] {
  const rows = store.db
    .prepare('SELECT * FROM assets WHERE project_id = ? AND task_id = ? ORDER BY version_no DESC, created_at DESC, rowid DESC')
    .all(projectId, taskId) as SqlRow[]
  return rows.map(rowToAsset)
}

function currentAssignmentVersion(store: AdeStore, task: { id: string; retryCount?: number }): number {
  const row = store.db.prepare('SELECT retry_count FROM tasks WHERE id = ?').get(task.id) as { retry_count?: number } | undefined
  return Math.max(1, Number(row?.retry_count ?? task.retryCount ?? 0) + 1)
}

function checkpointRows(store: AdeStore, projectId: string, taskId: string): SqlRow[] {
  return store.db
    .prepare('SELECT * FROM run_checkpoints WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, seq DESC LIMIT 20')
    .all(projectId, taskId) as SqlRow[]
}

function buildHandoffCore(
  store: AdeStore,
  projectId: string,
  taskId: string,
  options: BuildTaskHandoffOptions = {}
): TaskHandoffView {
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  const runs = store.listAgentRuns(taskId)
  const latestRun = runs[0] ?? null
  const assignmentVersion = options.assignmentVersion ?? currentAssignmentVersion(store, task)
  const planVersion = options.planVersion === undefined
    ? latestPlanVersion(store, projectId, taskId)
    : options.planVersion
  const eventId = options.eventId ?? 'current'
  const dedupKey = `${taskId}:${latestRun?.id ?? ''}:${assignmentVersion}:${eventId}`
  const targetAsset = task.targetArtifactId ? store.getAsset(task.targetArtifactId) : null
  if (targetAsset && (targetAsset.projectId !== projectId || targetAsset.taskId !== taskId)) {
    throw new Error('候选产物归属不一致')
  }

  const completed: TaskHandoffCompletedItem[] = []
  for (const asset of taskAssets(store, projectId, taskId)) {
    completed.push({
      kind: 'artifact',
      id: asset.id,
      label: `${asset.kind}${task.targetArtifactId === asset.id ? '（候选）' : ''} v${asset.versionNo}`,
      versionNo: asset.versionNo,
      artifactRef: {
        artifactId: asset.id,
        versionNo: asset.versionNo,
        sha256: asset.sha256,
        shareId: null
      }
    })
  }
  for (const run of runs.filter((item) => item.status === 'succeeded').slice(0, 3)) {
    completed.push({
      kind: 'run',
      id: run.id,
      label: `已完成运行 ${run.id}`,
      versionNo: null,
      artifactRef: null
    })
  }
  const checkpoints = checkpointRows(store, projectId, taskId)
  for (const row of checkpoints) {
    const accepted = parseJson<unknown[]>(row.accepted_outputs_json, [])
    if (accepted.length > 0) {
      completed.push({
        kind: 'checkpoint',
        id: String(row.id),
        label: `检查点记录 ${accepted.length} 项已接受输出`,
        versionNo: null,
        artifactRef: null
      })
    }
  }

  const unknownInFlight: TaskHandoffUnknownItem[] = []
  const stop = getTasksStopSummary(store, [taskId])[0] ?? { stopUnverified: false, reason: null }
  if (stop.stopUnverified) {
    unknownInFlight.push({
      kind: 'stop',
      id: `stop:${taskId}`,
      label: '停止结果未核实',
      reason: stop.reason ?? '停止结果未核实，禁止重试或转交'
    })
  }
  for (const row of checkpoints) {
    const external = parseJson<Array<{ requestId?: string; provider?: string; status?: string }>>(row.external_requests_json, [])
    for (const request of external) {
      if (!request || !['unknown', 'reserved'].includes(String(request.status ?? 'unknown'))) continue
      // 管家自己的模型调用在回合收口（completed/cancelled/superseded）后没有动作在途；
      // 费用未知是 CLI 引擎的常态，不是待对账的账。只在读取时不把它算作在途，
      // 不写库、不把未知标成已对账；回合还在进行（active/waiting）时照旧列出。
      const isSettledManagerModelCall = String(request.requestId ?? '').startsWith('manager_model_call:')
        && ['completed', 'cancelled', 'superseded'].includes(String(row.status ?? ''))
      if (isSettledManagerModelCall) continue
      unknownInFlight.push({
        kind: 'external_request',
        id: `${String(row.id)}:${String(request.requestId ?? 'request')}`,
        label: `${request.provider ?? '外部请求'} 结果待核对`,
        reason: `外部请求状态为 ${request.status ?? 'unknown'}，不得重复发起`
      })
    }
  }
  const reservations = store.db.prepare(`
    SELECT id, provider, operation_key, max_usd FROM production_cost_reservations
     WHERE project_id = ? AND task_id = ? AND status = 'reserved'
     ORDER BY created_at DESC
  `).all(projectId, taskId) as SqlRow[]
  for (const row of reservations) {
    unknownInFlight.push({
      kind: 'reservation',
      id: String(row.id),
      label: `${String(row.provider)} 费用预占待对账`,
      reason: `预占 ${String(row.operation_key)} 尚未结算或释放`
    })
  }
  const leaseRows = store.db.prepare(`
    SELECT l.id, l.resource_kind, l.resource_key, l.release_blocked_reason, r.stop_blocked_reason
      FROM collab_resource_leases l
      JOIN collab_worker_scopes s ON s.id = l.scope_id
      LEFT JOIN agent_runs r ON r.id = s.run_id
     WHERE s.task_id = ? AND l.status = 'held'
       AND (l.release_blocked_reason IS NOT NULL OR r.stop_blocked_reason IS NOT NULL)
     ORDER BY l.created_at DESC
  `).all(taskId) as SqlRow[]
  for (const row of leaseRows) {
    unknownInFlight.push({
      kind: 'lease',
      id: String(row.id),
      label: `资源租约 ${String(row.resource_kind)} 未释放`,
      reason: String(row.release_blocked_reason ?? row.stop_blocked_reason ?? '租约释放结果待核实')
    })
  }

  const remaining: TaskHandoffRemainingItem[] = []
  if (task.reviewFeedback?.trim()) {
    remaining.push({
      kind: 'review_feedback',
      id: `feedback:${task.id}`,
      label: task.reviewFeedback.trim(),
      sourceRef: `task:${task.id}:reviewFeedback`
    })
  }
  const quality = taskQualitySummary(store, task)
  for (const blocker of quality?.blockers ?? []) {
    remaining.push({
      kind: 'review_gap',
      id: `quality:${blocker.reviewTaskId}:${blocker.code}`,
      label: blocker.reason,
      sourceRef: `reviewTask:${blocker.reviewTaskId}`
    })
  }
  const openQuestions = store.db.prepare(`
    SELECT m.id, m.body FROM team_messages m
     WHERE m.project_id = ? AND m.task_id = ? AND m.mode = 'ask' AND m.source_kind = 'message'
       AND NOT EXISTS (SELECT 1 FROM team_messages reply WHERE reply.reply_to_id = m.id)
     ORDER BY m.seq ASC
  `).all(projectId, taskId) as SqlRow[]
  for (const row of openQuestions) {
    remaining.push({
      kind: 'open_question',
      id: String(row.id),
      label: String(row.body ?? '未回答的问题'),
      sourceRef: `message:${String(row.id)}`
    })
  }
  if (task.blockedReason?.trim() && !stop.stopUnverified) {
    remaining.push({
      kind: 'decision',
      id: `blocked:${task.id}`,
      label: task.blockedReason.trim(),
      sourceRef: `task:${task.id}:blockedReason`
    })
  }
  const latestCheckpoint = checkpoints[0] ?? null
  if (latestCheckpoint) {
    const pendingActions = parseJson<Array<{ id?: string; reason?: string }>>(latestCheckpoint.pending_actions_json, [])
    for (const action of pendingActions) {
      remaining.push({
        kind: 'decision',
        id: `checkpoint:${String(latestCheckpoint.id)}:${String(action.id ?? 'pending')}`,
        label: action.reason ?? `未决动作 ${String(action.id ?? '')}`,
        sourceRef: `checkpoint:${String(latestCheckpoint.id)}`
      })
    }
  }

  const nextSteps: TaskHandoffNextStep[] = []
  if (stop.stopUnverified) {
    nextSteps.push({
      kind: 'formal',
      label: '先核实停止并完成对账，解除阻断后才能重试或交接',
      sourceRef: `stop:${taskId}`
    })
  }
  if (quality?.blockers.length) {
    nextSteps.push({
      kind: 'formal',
      label: '完成必需质检并签收通过报告',
      sourceRef: `reviewTask:${quality.blockers[0]!.reviewTaskId}`
    })
  }
  if (task.reviewFeedback?.trim()) {
    nextSteps.push({
      kind: 'formal',
      label: stop.stopUnverified ? '停止核实解除阻断后再按退回意见返工' : '按退回意见返工后重新提交验收',
      sourceRef: `task:${task.id}:reviewFeedback`
    })
  }
  if (nextSteps.length === 0) {
    const formalByStatus: Record<string, string | null> = {
      todo: '从任务入口启动或等待上游依赖满足后执行',
      running: '等待当前运行结束并核对回执',
      review: '由用户验收或退回当前候选',
      done: null,
      failed: '等待人工确认失败原因后决定重试或改派',
      needs_you: '等待人工确认后继续',
      cancelled: null
    }
    const formal = formalByStatus[task.status]
    if (formal) nextSteps.push({ kind: 'formal', label: formal, sourceRef: `task:${task.id}:status` })
  }
  if (latestCheckpoint && latestCheckpoint.next_action) {
    nextSteps.push({
      kind: 'suggestion',
      label: String(latestCheckpoint.next_action),
      sourceRef: `checkpoint:${String(latestCheckpoint.id)}`
    })
  }

  const sourceRefs = [
    `task:${task.id}`,
    ...(latestRun ? [`run:${latestRun.id}`] : []),
    ...(targetAsset ? [`asset:${targetAsset.id}:v${targetAsset.versionNo}`] : []),
    ...(latestCheckpoint ? [`checkpoint:${String(latestCheckpoint.id)}`] : []),
    ...(task.reviewFeedback ? [`task:${task.id}:reviewFeedback`] : [])
  ]
  return {
    taskId,
    projectId,
    assignmentVersion,
    planVersion,
    previousAssignee: task.assignee,
    previousRunId: latestRun?.id ?? null,
    candidateArtifactId: task.targetArtifactId,
    candidateVersionNo: targetAsset?.versionNo ?? null,
    status: 'current',
    invalidReason: null,
    stopBlocked: stop.stopUnverified,
    generatedAt: nowIso(),
    dedupKey,
    completed,
    unknownInFlight,
    remaining,
    nextSteps,
    sourceRefs,
    zeroLlm: true
  }
}

export function buildTaskHandoff(
  store: AdeStore,
  projectId: string,
  taskId: string,
  options: BuildTaskHandoffOptions = {}
): TaskHandoffView {
  return buildHandoffCore(store, projectId, taskId, options)
}

export function rowToTaskHandoffRecord(store: AdeStore, row: SqlRow): TaskHandoffRecordView {
  return rowToRecord(store, row)
}

function rowToRecord(store: AdeStore, row: SqlRow): TaskHandoffRecordView {
  const snapshot = parseJson<TaskHandoffView | null>(row.snapshot_json, null)
  if (!snapshot) throw new Error(`交接快照损坏：${String(row.id)}`)
  const task = store.getTask(String(row.task_id))
  const storedStatus = String(row.status) as 'current' | 'superseded'
  let status: TaskHandoffView['status'] = 'current'
  let invalidReason: string | null = null
  if (storedStatus === 'superseded') {
    status = 'stale'
    invalidReason = row.invalid_reason == null ? '已被更新的交接取代' : String(row.invalid_reason)
  } else if (!task) {
    status = 'stale'
    invalidReason = '任务已不存在'
  } else {
    const assignmentVersion = currentAssignmentVersion(store, task)
    if (snapshot.assignmentVersion !== assignmentVersion) {
      status = 'stale'
      invalidReason = `分派版本已变化（交接 v${snapshot.assignmentVersion}，当前 v${assignmentVersion}）`
    } else if ((snapshot.candidateArtifactId ?? null) !== (task.targetArtifactId ?? null)) {
      status = 'stale'
      invalidReason = '候选产物已换版，旧交接仅作历史'
    } else if (task.updatedAt > String(row.created_at)) {
      status = 'stale'
      invalidReason = '任务已有新反馈或变化，旧交接仅作历史'
    }
  }
  return {
    ...snapshot,
    status,
    invalidReason,
    id: String(row.id),
    eventId: String(row.event_id),
    storedStatus,
    storedInvalidReason: row.invalid_reason == null ? null : String(row.invalid_reason),
    createdAt: String(row.created_at)
  }
}

export function listTaskHandoffRecords(
  store: AdeStore,
  projectId: string,
  taskId: string
): TaskHandoffRecordView[] {
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  const rows = store.db.prepare(`
    SELECT * FROM task_handoffs
     WHERE project_id = ? AND task_id = ?
     ORDER BY created_at DESC, rowid DESC
  `).all(projectId, taskId) as SqlRow[]
  return rows.map((row) => rowToRecord(store, row))
}

/**
 * D5-D D-D：读取当前工作交接与历史。
 * 只读事实重建，不调用模型；没有存库交接时返回由当前事实重建的视图，不写业务记录。
 */
export function getTaskHandoff(
  store: AdeStore,
  projectId: string,
  taskId: string
): TaskHandoffResultView {
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  const history = listTaskHandoffRecords(store, projectId, taskId)
  const storedCurrent = history.find((item) => item.storedStatus === 'current') ?? null
  if (storedCurrent && storedCurrent.status === 'current') {
    const { id: _id, eventId: _eventId, storedStatus: _storedStatus, storedInvalidReason: _storedInvalidReason, createdAt: _createdAt, ...view } = storedCurrent
    void _id; void _eventId; void _storedStatus; void _storedInvalidReason; void _createdAt
    return { current: view, history }
  }
  const current = buildHandoffCore(store, projectId, taskId)
  if (storedCurrent) {
    current.status = 'current'
  }
  return { current, history }
}

export interface RecordTaskHandoffInput {
  projectId: string
  taskId: string
  eventId: string
  assignmentVersion?: number
  planVersion?: number | null
}

/**
 * 在宿主写事务内生成并保存一次交接；同一 taskId+runId+assignmentVersion+eventId 只保留一条。
 * 读取/打开卡片不会调用本函数。
 */
export function recordTaskHandoff(store: AdeStore, input: RecordTaskHandoffInput): TaskHandoffRecordView {
  const projectId = String(input.projectId ?? '').trim()
  const taskId = String(input.taskId ?? '').trim()
  const eventId = String(input.eventId ?? '').trim()
  if (!projectId || !taskId || !eventId) throw new Error('交接需要 projectId、taskId 与 eventId')
  return withTransaction(store, () => {
    const view = buildHandoffCore(store, projectId, taskId, {
      eventId,
      assignmentVersion: input.assignmentVersion,
      planVersion: input.planVersion
    })
    const existing = store.db.prepare('SELECT * FROM task_handoffs WHERE task_id = ? AND dedup_key = ?')
      .get(taskId, view.dedupKey) as SqlRow | undefined
    if (existing) return rowToRecord(store, existing)
    const now = nowIso()
    const supersededRows = store.db.prepare(`
      SELECT id FROM task_handoffs
       WHERE project_id = ? AND task_id = ? AND status = 'current'
    `).all(projectId, taskId) as SqlRow[]
    store.db.prepare(`
      UPDATE task_handoffs
         SET status = 'superseded', invalid_reason = COALESCE(invalid_reason, ?)
       WHERE project_id = ? AND task_id = ? AND status = 'current'
    `).run('新交接已生成，旧交接保留为历史', projectId, taskId)
    const id = newId('thnd')
    store.db.prepare(`
      INSERT INTO task_handoffs (
        id, project_id, task_id, dedup_key, assignment_version, run_id, event_id,
        plan_version, candidate_artifact_id, snapshot_json, status, invalid_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', NULL, ?)
    `).run(
      id,
      projectId,
      taskId,
      view.dedupKey,
      view.assignmentVersion,
      view.previousRunId,
      eventId,
      view.planVersion,
      view.candidateArtifactId,
      JSON.stringify({ ...view, generatedAt: now }),
      now
    )
    // 交接与检索索引同事务写入（规格 §6.8）：新 current 进索引，被取代的旧行撤出索引（§6.5）
    for (const row of supersededRows) {
      syncContextIndexForHandoffRow(store, {
        id: String(row.id),
        project_id: projectId,
        task_id: taskId,
        snapshot_json: row.snapshot_json == null ? null : String(row.snapshot_json),
        created_at: String(row.created_at),
        status: 'superseded'
      })
    }
    syncContextIndexForHandoffRow(store, {
      id,
      project_id: projectId,
      task_id: taskId,
      snapshot_json: JSON.stringify({ ...view, generatedAt: now }),
      created_at: now,
      status: 'current'
    })
    return rowToRecord(store, store.db.prepare('SELECT * FROM task_handoffs WHERE id = ?').get(id) as SqlRow)
  })
}

export function hasTaskHandoff(store: AdeStore, projectId: string, taskId: string): boolean {
  const row = store.db.prepare(`
    SELECT COUNT(*) AS n FROM task_handoffs
     WHERE project_id = ? AND task_id = ? AND status = 'current'
  `).get(projectId, taskId) as { n?: number }
  return Number(row?.n ?? 0) > 0
}
