import type {
  CloseSprintInput,
  CreateSprintInput,
  Sprint,
  SprintDisposition,
  SprintSnapshot
} from '../../shared/contracts'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { rowToSprint, rowToSprintSnapshot, rowToTask } from './rows'
import { getLinkedAssetsRaw } from './assets'
import { teardownWorkflowStateOnTaskCancel } from './task-lifecycle'
import { syncObligationsForTask } from './manager-obligations'
import type { AdeStore } from './store'

// ==================== Sprints & Snapshots ====================

export function listSprints(store: AdeStore, projectId: string): Sprint[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM sprints
       WHERE project_id = ?
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC, rowid DESC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToSprint)
}

export function getSprint(store: AdeStore, sprintId: string): Sprint | null {
  const row = store.db
    .prepare('SELECT * FROM sprints WHERE id = ?')
    .get(sprintId) as SqlRow | undefined
  return row ? rowToSprint(row) : null
}

export function getActiveSprint(store: AdeStore, projectId: string): Sprint | null {
  const row = store.db
    .prepare(
      `SELECT * FROM sprints
       WHERE project_id = ? AND status = 'active'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(projectId) as SqlRow | undefined
  return row ? rowToSprint(row) : null
}

export function createSprint(store: AdeStore, input: CreateSprintInput): Sprint {
  const project = store.getProject(input.projectId)
  if (!project) {
    throw new Error(`Project not found: ${input.projectId}`)
  }
  if (!input.name.trim()) {
    throw new Error('周期名称不能为空')
  }

  const active = store.getActiveSprint(input.projectId)
  if (active) {
    throw new Error(
      `项目已存在进行中的周期「${active.name}」，同一时间仅允许一个进行中周期，请先结束当前周期`
    )
  }

  const id = newId('spr')
  const now = nowIso()

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO sprints (
          id, project_id, name, goal, start_date, end_date, status, created_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL)`
      )
      .run(id, input.projectId, input.name.trim(), input.goal, input.startDate, input.endDate, now)

    const taskIds = Array.from(new Set(input.taskIds ?? []))
    for (const taskId of taskIds) {
      const task = store.getTask(taskId)
      if (!task || task.projectId !== input.projectId) {
        throw new Error(`无法将任务 ${taskId} 纳入周期：任务不存在或不属于当前项目`)
      }
      store.db
        .prepare(
          'UPDATE tasks SET sprint_id = ?, added_in_sprint = 0, updated_at = ? WHERE id = ?'
        )
        .run(id, now, taskId)
    }

    const sprint = getSprint(store, id)!
    store.recordActivity({
      projectId: input.projectId,
      actor: 'user',
      action: 'sprint.created',
      eventType: 'sprint_created',
      decision: 'allowed',
      reason: `创建周期「${sprint.name}」（纳入 ${taskIds.length} 项任务）`,
      after: { sprintId: sprint.id, taskIds }
    })

    return sprint
  })
}

export function closeSprint(
  store: AdeStore,
  input: CloseSprintInput
): { snapshot: SprintSnapshot; nextSprint: Sprint | null } {
  const sprint = getSprint(store, input.sprintId)
  if (!sprint) {
    throw new Error(`Sprint not found: ${input.sprintId}`)
  }
  if (sprint.status === 'closed') {
    throw new Error(`周期「${sprint.name}」已结束，不能重复结算`)
  }

  const sprintTasks = (
    store.db
      .prepare('SELECT * FROM tasks WHERE sprint_id = ? ORDER BY created_at ASC')
      .all(sprint.id) as SqlRow[]
  ).map(rowToTask)

  const incompleteTasks = sprintTasks.filter(
    (t) => t.status !== 'done' && t.status !== 'cancelled'
  )

  const validDispositions = new Set<SprintDisposition>([
    'move_to_backlog',
    'carry_over',
    'cancel'
  ])
  const missingDispositions: string[] = []
  let hasCarryOver = false

  for (const task of incompleteTasks) {
    const disp = input.dispositions[task.id]
    if (!disp || !validDispositions.has(disp)) {
      missingDispositions.push(task.id)
    } else if (disp === 'carry_over') {
      hasCarryOver = true
    }
  }

  if (missingDispositions.length > 0) {
    throw new Error(
      `周期结束前必须为所有未完成任务指定去向（move_to_backlog / carry_over / cancel），缺失任务：${missingDispositions.join(', ')}`
    )
  }

  if (hasCarryOver && !input.nextSprint) {
    throw new Error('存在需要结转 (carry_over) 的任务，必须同时提供下一周期 (nextSprint) 信息')
  }

  // Compute immutable snapshot metrics BEFORE mutating task sprint memberships
  const completedTasks = sprintTasks.filter((t) => t.status === 'done')
  const alreadyCancelledTasks = sprintTasks.filter((t) => t.status === 'cancelled')

  const verifiedArtifactIds = new Set<string>()
  for (const task of completedTasks) {
    if (task.taskType !== 'content') continue
    const linked = getLinkedAssetsRaw(store, task.id, task.targetArtifactId)
    for (const asset of linked) {
      if (asset.verificationStatus === 'verified') {
        verifiedArtifactIds.add(asset.id)
      }
    }
  }
  const deliveredArtifactCount = verifiedArtifactIds.size

  let registeredPublishCount = 0
  if (sprintTasks.length > 0) {
    const placeholders = sprintTasks.map(() => '?').join(', ')
    const pubRow = store.db
      .prepare(
        `SELECT COUNT(DISTINCT id) AS cnt FROM publish_records WHERE task_id IN (${placeholders})`
      )
      .get(...sprintTasks.map((t) => t.id)) as SqlRow | undefined
    registeredPublishCount = Number(pubRow?.cnt ?? 0)
  }

  let carriedOverCount = 0
  let returnedToBacklogCount = 0
  let newlyCancelledCount = 0

  for (const task of incompleteTasks) {
    const disp = input.dispositions[task.id]
    if (disp === 'carry_over') carriedOverCount += 1
    else if (disp === 'move_to_backlog') returnedToBacklogCount += 1
    else if (disp === 'cancel') newlyCancelledCount += 1
  }

  const cancelledCount = alreadyCancelledTasks.length + newlyCancelledCount
  const completedTaskCount = completedTasks.length

  const accounts = store.listAccountTracks(sprint.projectId)
  const accountStageProgress = accounts.map((acct) => ({
    accountTrackId: acct.id,
    name: acct.name,
    platform: acct.platform,
    stage: acct.stage,
    objectiveTitle: acct.objectiveTitle,
    objectiveCurrent: acct.objectiveCurrent,
    objectiveTarget: acct.objectiveTarget,
    objectiveUnit: acct.objectiveUnit
  }))

  const taskSnapshots = sprintTasks.map((t) => ({
    taskId: t.id,
    title: t.title,
    taskType: t.taskType,
    statusAtClose: t.status,
    disposition:
      t.status === 'done' || t.status === 'cancelled'
        ? 'completed_or_closed'
        : input.dispositions[t.id],
    addedInSprint: t.addedInSprint,
    accountTrackId: t.accountTrackId,
    skuId: t.skuId,
    assignee: t.assignee
  }))

  const actor = input.actor ?? 'user'
  const now = nowIso()

  return withTransaction(store, () => {
    // 1. Close current sprint first so single-active constraint allows creating nextSprint
    store.db
      .prepare("UPDATE sprints SET status = 'closed', closed_at = ? WHERE id = ?")
      .run(now, sprint.id)

    // 2. Optionally create next sprint
    let nextSprint: Sprint | null = null
    if (input.nextSprint) {
      const nextId = newId('spr')
      store.db
        .prepare(
          `INSERT INTO sprints (
            id, project_id, name, goal, start_date, end_date, status, created_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL)`
        )
        .run(
          nextId,
          sprint.projectId,
          input.nextSprint.name.trim(),
          input.nextSprint.goal,
          input.nextSprint.startDate,
          input.nextSprint.endDate,
          now
        )
      nextSprint = getSprint(store, nextId)!
    }

    // 3. Apply dispositions to incomplete tasks (preserving task ID & history!)
    for (const task of incompleteTasks) {
      const disp = input.dispositions[task.id]
      if (disp === 'move_to_backlog') {
        store.db
          .prepare(
            'UPDATE tasks SET sprint_id = NULL, added_in_sprint = 0, updated_at = ? WHERE id = ?'
          )
          .run(now, task.id)
        store.recordActivity({
          projectId: sprint.projectId,
          accountTrackId: task.accountTrackId,
          taskId: task.id,
          actor,
          action: 'sprint.task_move_to_backlog',
          eventType: 'sprint_task_disposition',
          decision: 'allowed',
          reason: `周期「${sprint.name}」结束：任务移回待办池`,
          before: { sprintId: sprint.id, status: task.status },
          after: { sprintId: null, status: task.status }
        })
      } else if (disp === 'carry_over') {
        store.db
          .prepare(
            'UPDATE tasks SET sprint_id = ?, added_in_sprint = 0, updated_at = ? WHERE id = ?'
          )
          .run(nextSprint!.id, now, task.id)
        store.recordActivity({
          projectId: sprint.projectId,
          accountTrackId: task.accountTrackId,
          taskId: task.id,
          actor,
          action: 'sprint.task_carry_over',
          eventType: 'sprint_task_disposition',
          decision: 'allowed',
          reason: `周期「${sprint.name}」结束：任务结转至「${nextSprint!.name}」`,
          before: { sprintId: sprint.id, status: task.status },
          after: { sprintId: nextSprint!.id, status: task.status }
        })
      } else if (disp === 'cancel') {
        store.db
          .prepare(
            "UPDATE tasks SET status = 'cancelled', blocked_reason = NULL, updated_at = ? WHERE id = ?"
          )
          .run(now, task.id)
        store.db
          .prepare(
            `UPDATE approvals
             SET status = 'invalidated',
                 invalidated_reason = '任务随周期结算取消，发布审批自动失效',
                 resolved_at = COALESCE(resolved_at, ?)
             WHERE task_id = ? AND kind = 'publish_confirm' AND status IN ('pending', 'approved')`
          )
          .run(now, task.id)
        // 审查修正（E2E-23）：周期结算按「取消」处置与状态流转取消共用同一套工作流收口——
        // 否则任务随周期取消后，它停在审批的确认卡仍可被人批准并「接受」。
        teardownWorkflowStateOnTaskCancel(store, {
          projectId: sprint.projectId,
          taskId: task.id,
          reason: '任务随周期结算取消，工作流审批自动失效',
          now
        })
        syncObligationsForTask(store, sprint.projectId, task.id)
        store.recordActivity({
          projectId: sprint.projectId,
          accountTrackId: task.accountTrackId,
          taskId: task.id,
          actor,
          action: 'sprint.task_cancelled',
          eventType: 'sprint_task_disposition',
          decision: 'blocked',
          reason: `周期「${sprint.name}」结束：任务已取消`,
          before: { sprintId: sprint.id, status: task.status },
          after: { sprintId: sprint.id, status: 'cancelled' }
        })
      }
    }

    // 4. Persist immutable SprintSnapshot
    const snapshotId = newId('ssnp')
    const snapshotPayload = {
      sprintId: sprint.id,
      name: sprint.name,
      goal: sprint.goal,
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      closedAt: now,
      nextSprintId: nextSprint?.id ?? null,
      metrics: {
        deliveredArtifactCount,
        registeredPublishCount,
        completedTaskCount,
        carriedOverCount,
        returnedToBacklogCount,
        cancelledCount,
        totalTaskCount: sprintTasks.length
      },
      tasks: taskSnapshots,
      accountStageProgress
    }

    store.db
      .prepare(
        `INSERT INTO sprint_snapshots (
          id, sprint_id, project_id, name, goal, start_date, end_date,
          delivered_artifact_count, registered_publish_count, completed_task_count,
          carried_over_count, returned_to_backlog_count, cancelled_count,
          snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        snapshotId,
        sprint.id,
        sprint.projectId,
        sprint.name,
        sprint.goal,
        sprint.startDate,
        sprint.endDate,
        deliveredArtifactCount,
        registeredPublishCount,
        completedTaskCount,
        carriedOverCount,
        returnedToBacklogCount,
        cancelledCount,
        JSON.stringify(snapshotPayload),
        now
      )

    const snapshotRow = store.db
      .prepare('SELECT * FROM sprint_snapshots WHERE id = ?')
      .get(snapshotId) as SqlRow
    const snapshot = rowToSprintSnapshot(snapshotRow)

    store.recordActivity({
      projectId: sprint.projectId,
      actor,
      action: 'sprint.closed',
      eventType: 'sprint_closed',
      decision: 'allowed',
      reason: `周期「${sprint.name}」已结算：完成 ${completedTaskCount} 项，结转 ${carriedOverCount} 项，移回待办 ${returnedToBacklogCount} 项，取消 ${cancelledCount} 项`,
      before: { status: 'active' },
      after: {
        status: 'closed',
        snapshotId: snapshot.id,
        nextSprintId: nextSprint?.id ?? null
      }
    })

    return { snapshot, nextSprint }
  })
}

export function listSprintSnapshots(store: AdeStore, projectId: string): SprintSnapshot[] {
  const rows = store.db
    .prepare(
      'SELECT * FROM sprint_snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC'
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToSprintSnapshot)
}
