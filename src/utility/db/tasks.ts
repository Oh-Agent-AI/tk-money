import type { AgentRole, CreateTaskInput, Task, TaskStatus, TaskType, UpdateTaskInput } from '../../shared/contracts'
import { evaluateDependency } from '../bot/dependency-gate'
import {
  freezeAcceptedArtifactBindingsForPendingDownstream,
  taskInputSnapshotStalenessReason
} from '../executor/artifact-binding-resolution'
import { shareAcceptedTaskArtifactsWithDownstream } from './worker-collaboration-wiring'
import { emitTaskAcceptedEvent } from './manager-event-emit'
import { syncObligationsForTask } from './manager-obligations'
import { parseTaskExecution } from '../../shared/execution'
import { parseReviewTarget, withReviewReportExecution } from '../../shared/review-quality'
import { bindTaskReviewCandidates, taskQualityAcceptanceBlockers } from './task-quality'
import { resolvePinnedFeatureMap } from '../verification/feature-map'
import { computeCopyHash, newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { invalidatePackageApprovals } from './publish-binding'
import { requiresHumanArtifactReview, reviewTask, teardownWorkflowStateOnTaskCancel, transitionTask, workflowAcceptanceRejectionReason } from './task-lifecycle'
import { rowToTask, serializeTaskGoalRefs, serializeTaskInputRefs } from './rows'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from './stop-block-guard'
import type { AdeStore } from './store'
import {
  replaceTaskDependencies,
  TASK_DEPENDENCY_SOURCE_EXPLICIT,
  type TaskDependencyInput
} from './task-dependencies'

export function defaultTaskTypeForRole(role: AgentRole): TaskType {
  switch (role) {
    case 'research':
      return 'research'
    case 'compliance':
      return 'compliance'
    case 'channel_tiktok':
    case 'channel_youtube':
    case 'channel_x':
    case 'channel_xiaohongshu':
    case 'channel_discourse':
      return 'publish'
    case 'creative':
      return 'content'
    case 'coordinator':
    case 'growth_analyst':
      return 'general'
  }
}

// ==================== Tasks ====================

export function listTasks(store: AdeStore, projectId: string): Task[] {
  const rows = store.db
    .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToTask)
}

export function listWorkOrderProjectTasks(store: AdeStore, projectId: string) {
  // tasks historically defaults missing estimates to zero. Only an explicit estimate
  // in the creation receipt distinguishes a known zero from an unspecified amount.
  const explicitZeroIds = new Set(store.db.prepare(`
    SELECT task_id FROM audit_logs WHERE project_id = ? AND action = 'task.created'
      AND json_extract(after_json, '$.estimatedCostUsd') = 0
  `).all(projectId).map(row => String(row.task_id)))
  return listTasks(store, projectId).map(task => ({
    ...task,
    estimatedCostUsd: task.estimatedCostUsd === 0 && !explicitZeroIds.has(task.id) ? null : task.estimatedCostUsd
  }))
}

export function getTask(store: AdeStore, taskId: string): Task | null {
  const row = store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as SqlRow | undefined
  return row ? rowToTask(row) : null
}

function resolveAssigneeForWrite(
  store: AdeStore,
  projectId: string,
  inputAssignee: string | undefined,
  inputMemberId: string | null | undefined,
  currentAssignee: string,
  currentMemberId: string | null
): { assignee: string; assigneeMemberId: string | null } {
  if (inputMemberId !== undefined) {
    if (inputMemberId === null) {
      return { assignee: inputAssignee ?? currentAssignee, assigneeMemberId: null }
    }
    const member = store.db
      .prepare('SELECT id, display_name FROM team_members WHERE id = ? AND project_id = ?')
      .get(inputMemberId, projectId) as { id?: string; display_name?: string } | undefined
    if (!member?.id) throw new Error(`Assignee member not found in project: ${inputMemberId}`)
    return {
      assignee: inputAssignee !== undefined && inputAssignee !== inputMemberId ? inputAssignee : String(member.display_name ?? inputAssignee),
      assigneeMemberId: String(member.id)
    }
  }
  if (inputAssignee !== undefined && inputAssignee !== currentAssignee) {
    const resolved = resolveUniqueAssigneeMember(store, projectId, inputAssignee)
    return { assignee: inputAssignee, assigneeMemberId: resolved }
  }
  if (inputAssignee !== undefined && inputAssignee === currentAssignee && !currentMemberId) {
    return { assignee: inputAssignee, assigneeMemberId: resolveUniqueAssigneeMember(store, projectId, inputAssignee) }
  }
  return { assignee: inputAssignee ?? currentAssignee, assigneeMemberId: currentMemberId }
}

function resolveUniqueAssigneeMember(store: AdeStore, projectId: string, assigneeText: string): string | null {
  const trimmed = assigneeText.trim()
  if (!trimmed || trimmed === '未指派') return null
  const byId = store.db
    .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'agent' AND id = ?")
    .get(projectId, trimmed) as { id?: string } | undefined
  if (byId?.id) return String(byId.id)
  const matches = store.db
    .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'agent' AND display_name = ?")
    .all(projectId, trimmed) as Array<{ id: string }>
  return matches.length === 1 ? String(matches[0]!.id) : null
}

export function createTask(store: AdeStore, input: CreateTaskInput): Task {
  const id = newId('task')
  const now = nowIso()
  const project = store.getProject(input.projectId)
  const taskType: TaskType = input.taskType ?? defaultTaskTypeForRole(input.agentRole)
  const isDemo = input.isDemo ?? Boolean(project?.isDemo)
  let executionJson: string | null = null
  if (input.execution) {
    const parsed = parseTaskExecution(input.execution)
    if ('error' in parsed) {
      throw new Error(parsed.error)
    }
    executionJson = JSON.stringify(parsed.execution)
  }
  // 未提供时写 NULL；提供但非法时直接抛错，不静默丢弃也不写空串。
  const objectiveId = input.objectiveId ?? null
  const contributesToJson = serializeTaskGoalRefs(input.contributesTo)
  const inputRefsJson = serializeTaskInputRefs(input.inputRefs)
  const reviewTarget = input.reviewTarget ? parseReviewTarget(input.reviewTarget) : null
  if (reviewTarget) {
    if (input.execution?.executorId === 'workflow_kit' || input.execution?.mode === 'human') {
      throw new Error('REVIEWER_IDENTITY_INVALID：质检任务需要可核验的普通 Agent Run')
    }
    const target = reviewTarget.targetTaskId ? getTask(store, reviewTarget.targetTaskId) : null
    if (!target || target.projectId !== input.projectId) {
      throw new Error('REVIEW_TARGET_INVALID：质检目标必须属于当前项目且已经存在')
    }
    if (target.reviewTarget?.required) {
      throw new Error('INVALID_DEPENDENCY_GRAPH：首版不允许必需质检任务再挂必需质检')
    }
    if (reviewTarget.featureMap) {
      const pinned = resolvePinnedFeatureMap(store, input.projectId, reviewTarget.featureMap, reviewTarget.checkIds)
      if (!pinned.ok) {
        throw new Error(`REVIEW_TARGET_STALE：${pinned.reason}`)
      }
    }
    if (input.execution) {
      const parsed = parseTaskExecution(input.execution)
      if ('error' in parsed) throw new Error(parsed.error)
      executionJson = JSON.stringify(withReviewReportExecution(parsed.execution))
    }
  }
  const dependsOnTaskIds = (input as CreateTaskInput & { dependsOnTaskIds?: string[] }).dependsOnTaskIds
  const dependencies: TaskDependencyInput[] = dependsOnTaskIds === undefined
    ? input.parentTaskId == null
      ? []
      : [{ upstreamTaskId: input.parentTaskId, sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT }]
    : dependsOnTaskIds.map((upstreamTaskId) => ({
        upstreamTaskId,
        sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
      }))
  if (input.parentTaskId != null && dependsOnTaskIds !== undefined) {
    const uniqueDependencies = new Set(dependsOnTaskIds)
    if (uniqueDependencies.size !== 1 || !uniqueDependencies.has(input.parentTaskId)) {
      throw new Error('parentTaskId 与 dependsOnTaskIds 不一致')
    }
  }

  let addedInSprint = 0
  if (input.sprintId) {
    const sprint = store.getSprint(input.sprintId)
    if (!sprint || sprint.projectId !== input.projectId) {
      throw new Error(`Sprint not found in project: ${input.sprintId}`)
    }
    if (sprint.status !== 'active') {
      throw new Error(`无法将任务添加到已结束周期: ${sprint.name}`)
    }
    addedInSprint = 1
  }

  const initialAssignee = resolveAssigneeForWrite(
    store,
    input.projectId,
    input.assignee,
    input.assigneeMemberId,
    '未指派',
    null
  )

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO tasks (
          id, project_id, account_track_id, sku_id, benchmark_id, parent_task_id,
          sprint_id, added_in_sprint, task_type, title, deliverable, description,
          assignee, assignee_member_id, priority, blocked_reason, acceptance_criteria_json,
          review_feedback, publish_copy, target_artifact_id,
          objective_id, contributes_to, input_refs,
          agent_role, skills_json, execution_json, status, step_cursor,
          estimated_cost_usd, actual_cost_usd, retry_count,
          output_summary, error_message, is_demo,
          origin_kind, source_message_id, obligation_id,
          started_at, completed_at,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          NULL, ?, ?,
          ?, ?, ?,
          ?, ?, ?, 'todo', NULL,
          ?, 0, 0,
          NULL, NULL, ?,
          ?, ?, ?,
          NULL, NULL,
          ?, ?
        )`
      )
      .run(
        id,
        input.projectId,
        input.accountTrackId ?? null,
        input.skuId ?? null,
        input.benchmarkId ?? null,
        null,
        input.sprintId ?? null,
        addedInSprint,
        taskType,
        input.title,
        input.deliverable ?? '',
        input.description ?? '',
        initialAssignee.assignee,
        initialAssignee.assigneeMemberId,
        input.priority ?? 'P1',
        input.blockedReason ?? null,
        JSON.stringify(input.acceptanceCriteria ?? []),
        input.publishCopy ?? null,
        input.targetArtifactId ?? null,
        objectiveId,
        contributesToJson,
        inputRefsJson,
        input.agentRole,
        JSON.stringify(input.skills ?? []),
        executionJson,
        input.estimatedCostUsd ?? 0,
        isDemo ? 1 : 0,
        input.originKind ?? 'manual',
        input.sourceMessageId ?? null,
        input.obligationId ?? null,
        now,
        now
      )

    replaceTaskDependencies(store, {
      projectId: input.projectId,
      taskId: id,
      dependencies
    })
    if (reviewTarget) {
      store.db.prepare('UPDATE tasks SET review_target_json = ? WHERE id = ?')
        .run(JSON.stringify(reviewTarget), id)
    }
    const created = getTask(store, id)!
    store.recordActivity({
      projectId: created.projectId,
      accountTrackId: created.accountTrackId,
      taskId: created.id,
      actor: 'user',
      action: 'task.created',
      eventType: 'task_created',
      decision: 'allowed',
      reason: `创建任务：${created.title}`,
      after: {
        estimatedCostUsd: input.estimatedCostUsd ?? null,
        status: created.status,
        taskType: created.taskType,
        sprintId: created.sprintId,
        addedInSprint: created.addedInSprint
      }
    })

    return created
  })
}

export function updateTask(store: AdeStore, input: UpdateTaskInput): Task {
  const existing = getTask(store, input.taskId)
  if (!existing) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  // REL-10：停止未确认/在途未结算的阻断状态必须由人工对账解除；UI/编辑入口不得清空或改写阻塞原因。
  if (input.blockedReason !== undefined && input.blockedReason !== existing.blockedReason) {
    const stopBlockReason = getTaskUnresolvedStopBlockReason(store, existing)
    if (stopBlockReason) {
      throw new Error(
        stopBlockTaskGateMessage(
          `改写阻塞原因（${existing.blockedReason ?? 'null'} -> ${input.blockedReason ?? 'null'}）`,
          stopBlockReason
        )
      )
    }
  }

  const nextTitle = input.title !== undefined ? input.title : existing.title
  const nextDeliverable = input.deliverable !== undefined ? input.deliverable : existing.deliverable
  const nextDescription = input.description !== undefined ? input.description : existing.description
  const existingMemberRow = store.db
    .prepare('SELECT assignee_member_id FROM tasks WHERE id = ?')
    .get(existing.id) as { assignee_member_id?: string | null } | undefined
  const resolvedAssignee = resolveAssigneeForWrite(
    store,
    existing.projectId,
    input.assignee,
    input.assigneeMemberId,
    existing.assignee,
    existingMemberRow?.assignee_member_id != null ? String(existingMemberRow.assignee_member_id) : (existing.assigneeMemberId ?? null)
  )
  const nextAssignee = resolvedAssignee.assignee
  const nextPriority = input.priority !== undefined ? input.priority : existing.priority
  const nextAccountTrackId =
    input.accountTrackId !== undefined ? input.accountTrackId : existing.accountTrackId
  const nextSkuId = input.skuId !== undefined ? input.skuId : existing.skuId
  const nextBenchmarkId =
    input.benchmarkId !== undefined ? input.benchmarkId : existing.benchmarkId
  const nextBlockedReason =
    input.blockedReason !== undefined ? input.blockedReason : existing.blockedReason
  const nextAcceptanceCriteria =
    input.acceptanceCriteria !== undefined ? input.acceptanceCriteria : existing.acceptanceCriteria
  const nextPublishCopy =
    input.publishCopy !== undefined ? input.publishCopy : existing.publishCopy
  const nextTargetArtifactId =
    input.targetArtifactId !== undefined ? input.targetArtifactId : existing.targetArtifactId
  const nextObjectiveId =
    input.objectiveId !== undefined ? input.objectiveId : (existing.objectiveId ?? null)
  // undefined = 保持不变；null = 清空为 NULL；提供数组时校验并序列化。
  const nextContributesToJson =
    input.contributesTo !== undefined
      ? serializeTaskGoalRefs(input.contributesTo)
      : serializeTaskGoalRefs(existing.contributesTo)
  const nextInputRefsJson =
    input.inputRefs !== undefined
      ? serializeTaskInputRefs(input.inputRefs)
      : serializeTaskInputRefs(existing.inputRefs)

  let nextSprintId = existing.sprintId
  let nextAddedInSprint = existing.addedInSprint
  if (input.sprintId !== undefined && input.sprintId !== existing.sprintId) {
    if (input.sprintId === null) {
      nextSprintId = null
      nextAddedInSprint = false
    } else {
      const targetSprint = store.getSprint(input.sprintId)
      if (!targetSprint || targetSprint.projectId !== existing.projectId) {
        throw new Error(`Sprint not found in project: ${input.sprintId}`)
      }
      if (targetSprint.status !== 'active') {
        throw new Error(`无法将任务移入已结束周期: ${targetSprint.name}`)
      }
      nextSprintId = input.sprintId
      nextAddedInSprint = true
    }
  }

  const changedPublishBindings: string[] = []
  if (nextPublishCopy !== existing.publishCopy) changedPublishBindings.push('发布文案')
  if (nextAccountTrackId !== existing.accountTrackId) changedPublishBindings.push('目标账号')
  if (nextTargetArtifactId !== existing.targetArtifactId) changedPublishBindings.push('关联产物')

  const actor = input.actor ?? 'user'
  const now = nowIso()

  return withTransaction(store, () => {
    store.db
      .prepare(
        `UPDATE tasks
         SET title = ?,
             deliverable = ?,
             description = ?,
             assignee = ?,
             assignee_member_id = ?,
             priority = ?,
             account_track_id = ?,
             sku_id = ?,
             benchmark_id = ?,
             sprint_id = ?,
             added_in_sprint = ?,
             blocked_reason = ?,
             acceptance_criteria_json = ?,
             publish_copy = ?,
             target_artifact_id = ?,
             objective_id = ?,
             contributes_to = ?,
             input_refs = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextTitle,
        nextDeliverable,
        nextDescription,
        nextAssignee,
        resolvedAssignee.assigneeMemberId,
        nextPriority,
        nextAccountTrackId,
        nextSkuId,
        nextBenchmarkId,
        nextSprintId,
        nextAddedInSprint ? 1 : 0,
        nextBlockedReason,
        JSON.stringify(nextAcceptanceCriteria),
        nextPublishCopy,
        nextTargetArtifactId,
        nextObjectiveId,
        nextContributesToJson,
        nextInputRefsJson,
        now,
        existing.id
      )

    if (existing.taskType !== 'publish' && existing.targetArtifactId &&
        (nextTargetArtifactId !== existing.targetArtifactId || nextAccountTrackId !== existing.accountTrackId) &&
        store.getAsset(existing.targetArtifactId)?.kind === 'content_package') {
      invalidatePackageApprovals(store, existing.targetArtifactId, '上游内容包版本或账号已变更')
    }

    if (changedPublishBindings.length > 0) {
      const activePublishApprovals = store.db
        .prepare(
          `SELECT * FROM approvals
           WHERE task_id = ?
             AND kind = 'publish_confirm'
             AND status IN ('approved', 'pending')`
        )
        .all(existing.id) as SqlRow[]

      if (activePublishApprovals.length > 0) {
        const invalidatedReason = `发布文案、目标账号或关联产物已变更（变更项：${changedPublishBindings.join('、')}），原审批自动失效`
        store.db
          .prepare(
            `UPDATE approvals
             SET status = 'invalidated',
                 invalidated_reason = ?,
                 resolved_at = COALESCE(resolved_at, ?)
             WHERE task_id = ?
               AND kind = 'publish_confirm'
               AND status IN ('approved', 'pending')`
          )
          .run(invalidatedReason, now, existing.id)

        store.recordActivity({
          projectId: existing.projectId,
          accountTrackId: nextAccountTrackId,
          taskId: existing.id,
          actor,
          action: 'approval.invalidated',
          eventType: 'approval_invalidated',
          decision: 'blocked',
          reason: invalidatedReason,
          before: {
            approvalIds: activePublishApprovals.map((a) => String(a.id)),
            accountTrackId: existing.accountTrackId,
            targetArtifactId: existing.targetArtifactId,
            copyHash: computeCopyHash(existing.publishCopy)
          },
          after: {
            status: 'invalidated',
            accountTrackId: nextAccountTrackId,
            targetArtifactId: nextTargetArtifactId,
            copyHash: computeCopyHash(nextPublishCopy)
          },
          metadata: {
            invalidatedApprovalIds: activePublishApprovals.map((a) => String(a.id)),
            changedFields: changedPublishBindings
          }
        })
      }
    }

    const updated = getTask(store, existing.id)!
    store.recordActivity({
      projectId: updated.projectId,
      accountTrackId: updated.accountTrackId,
      taskId: updated.id,
      actor,
      action: 'task.updated',
      eventType: 'task_updated',
      decision: 'allowed',
      reason: `更新任务信息：${updated.title}`,
      before: {
        title: existing.title,
        assignee: existing.assignee,
        priority: existing.priority,
        sprintId: existing.sprintId,
        blockedReason: existing.blockedReason,
        accountTrackId: existing.accountTrackId,
        targetArtifactId: existing.targetArtifactId
      },
      after: {
        title: updated.title,
        assignee: updated.assignee,
        priority: updated.priority,
        sprintId: updated.sprintId,
        addedInSprint: updated.addedInSprint,
        blockedReason: updated.blockedReason,
        accountTrackId: updated.accountTrackId,
        targetArtifactId: updated.targetArtifactId
      }
    })

    return updated
  })
}

export function updateTaskStatus(store: AdeStore, taskId: string, status: TaskStatus, summary?: string): Task {
  const existing = getTask(store, taskId)
  if (!existing) {
    throw new Error(`Task not found: ${taskId}`)
  }

  // REL-10：停止未确认/在途未结算时，原始状态写入也不得绕过门禁把任务改回可派工或脱离阻断。
  if (status !== existing.status) {
    const stopBlockReason = getTaskUnresolvedStopBlockReason(store, existing)
    if (stopBlockReason) {
      throw new Error(
        stopBlockTaskGateMessage(`经原始写入改写任务状态 ${existing.status} -> ${status}`, stopBlockReason)
      )
    }
  }

  // This method is exposed over IPC untyped — validate the value explicitly.
  const VALID_STATUSES: readonly TaskStatus[] = [
    'todo',
    'running',
    'needs_you',
    'review',
    'done',
    'failed',
    'cancelled'
  ]
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`非法任务状态: ${String(status)}`)
  }

  // Terminal states are immutable through this raw path; reopening must go
  // through transitionTask so its guards apply.
  if ((existing.status === 'done' || existing.status === 'cancelled') && status !== existing.status) {
    throw new Error(
      `任务已处于终态 ${existing.status}，不允许经 updateTaskStatus 改写；如需重开请使用状态流转`
    )
  }

  if (status === 'done' && existing.status !== 'done' && existing.reviewTarget) {
    return reviewTask(store, {
      taskId,
      decision: 'approve',
      actor: 'user',
      candidateArtifactId: existing.targetArtifactId,
      ...(summary !== undefined ? { feedback: summary } : {})
    })
  }

  // 05D D1-01：原始写入同样过工作流签收闸门——声明了工作流的任务没有成功的运行与真实交付时不能变成 done
  if (status === 'done' && existing.status !== 'done') {
    const workflowReason = workflowAcceptanceRejectionReason(store, existing)
    if (workflowReason) throw new Error(workflowReason)
  }

  if (status === 'done' && existing.status !== 'done' && requiresHumanArtifactReview(store, existing)) {
    throw new Error('交付产物须通过人工验收才能完成任务')
  }

  if (status === 'running' && existing.status !== 'running') {
    return transitionTask(store, {
      taskId,
      toStatus: 'running',
      actor: 'user',
      reason: '经原始状态入口请求开始执行',
      ...(summary !== undefined ? { summary } : {})
    })
  }

  // Content/research completion is gated by reviewTask — a raw todo→done
  // here would bypass the artifact readability checks entirely.
  if (
    status === 'done' &&
    (existing.taskType === 'content' || existing.taskType === 'research') &&
    existing.status !== 'review'
  ) {
    throw new Error(
      'content/research 任务必须先进入「待验收 (review)」并通过验收才能完成，禁止经 updateTaskStatus 直接置为 done'
    )
  }

  const now = nowIso()
  const outputSummary =
    status !== 'failed' && summary !== undefined ? summary : existing.outputSummary
  const errorMessage =
    status === 'failed' && summary !== undefined ? summary : existing.errorMessage
  const startedAt =
    status === 'running' && !existing.startedAt ? now : existing.startedAt
  const completedAt =
    status === 'done' ? existing.completedAt ?? now : status !== existing.status ? null : existing.completedAt

  return withTransaction(store, () => {
    // 审查修正（E2E-24）：经原始写入取消任务与状态流转取消共用同一套工作流收口——
    // 否则任务已取消而它停在审批的确认卡仍可被人批准并「接受」。
    if (status === 'cancelled' && existing.status !== 'cancelled') {
      teardownWorkflowStateOnTaskCancel(store, {
        projectId: existing.projectId,
        taskId: existing.id,
        reason: '任务已取消，工作流审批自动失效',
        now
      })
    }
    if (status === 'done') {
      const current = getTask(store, taskId)
      if (!current) throw new Error(`Task not found: ${taskId}`)
      if (current.status !== 'done') {
        const dependency = evaluateDependency(store, current)
        if (!dependency.satisfied) {
          throw new Error(
            `无法完成任务：${dependency.detail ?? dependency.blockedReason ?? '等待上游任务完成'}`
          )
        }
        const snapshotStale = taskInputSnapshotStalenessReason(store, current)
        if (snapshotStale) throw new Error(`无法完成任务：${snapshotStale}`)
        const qualityBlocker = taskQualityAcceptanceBlockers(store, current.id, undefined, { verifyFiles: true })[0]
        if (qualityBlocker) throw new Error(`${qualityBlocker.code}：${qualityBlocker.reason}`)
      }
    }

    store.db
      .prepare(
        `UPDATE tasks
         SET status = ?, output_summary = ?, error_message = ?,
             started_at = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(status, outputSummary, errorMessage, startedAt, completedAt, now, taskId)

    if (status === 'review' && existing.status !== 'review') {
      bindTaskReviewCandidates(store, taskId)
    }

    if (status === 'done' && existing.status !== 'done') {
      shareAcceptedTaskArtifactsWithDownstream(store, taskId, { now })
      freezeAcceptedArtifactBindingsForPendingDownstream(store, taskId)
      const accepted = getTask(store, taskId)
      if (accepted) emitTaskAcceptedEvent(store, accepted)
    }
    const finalTask = getTask(store, taskId)!
    // V1.5 §5.6 写入点第 4 条：原始状态入口同样同步关联义务
    if (
      finalTask.status === 'done' ||
      finalTask.status === 'failed' ||
      finalTask.status === 'cancelled' ||
      finalTask.status === 'needs_you' ||
      finalTask.status === 'review'
    ) {
      syncObligationsForTask(store, finalTask.projectId, finalTask.id)
    }
    return finalTask
  })
}
