import type { ReviewTaskInput, Task, TaskStatus, TransitionTaskInput } from '../../shared/contracts'
import { checkAssetReadability, nowIso, withTransaction, type SqlRow } from './store-shared'
import { getLinkedAssetsRaw } from './assets'
import type { AdeStore } from './store'

function rejectTransition(
  store: AdeStore,
  task: Task,
  toStatus: TaskStatus,
  actor: string,
  reason: string
): never {
  store.recordActivity({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    taskId: task.id,
    actor,
    action: 'task.transition_blocked',
    eventType: 'task_transition_blocked',
    decision: 'blocked',
    reason,
    before: { status: task.status, blockedReason: task.blockedReason },
    after: { attemptedStatus: toStatus }
  })
  throw new Error(reason)
}

// ==================== Task State Machine ====================

export function transitionTask(store: AdeStore, input: TransitionTaskInput): Task {
  const existing = store.getTask(input.taskId)
  if (!existing) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  const actor = input.actor ?? 'user'
  const toStatus = input.toStatus

  if (existing.status === toStatus && input.summary === undefined && !input.bypassReason) {
    return existing
  }

  // Cancelled tasks can only be reopened back to todo
  if (existing.status === 'cancelled' && toStatus !== 'todo') {
    rejectTransition(
      store,
      existing,
      toStatus,
      actor,
      `已取消的任务只能重新打开至「待开始 (todo)」，不能直接流转至 ${toStatus}`
    )
  }

  // Guard: entering 'running' with unresolved blockedReason
  let clearBlockedReason = false
  if (toStatus === 'running') {
    const hasUnresolvedBlocker = Boolean(existing.blockedReason && existing.blockedReason.trim())
    if (hasUnresolvedBlocker) {
      const hasExplicitClear = Boolean(input.bypassReason && input.bypassReason.trim())
      if (!hasExplicitClear) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          `任务存在未解除阻塞「${existing.blockedReason}」，请先解除阻塞后再移入进行中`
        )
      }
      clearBlockedReason = true
    }
  }

  // Guard: entering 'review' for content/research requires at least one existing, readable artifact
  if (toStatus === 'review' && (existing.taskType === 'content' || existing.taskType === 'research')) {
    const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
    if (linked.length === 0) {
      rejectTransition(
        store,
        existing,
        toStatus,
        actor,
        `无法进入待验收：${existing.taskType === 'content' ? '内容' : '研究'}任务尚未关联任何产物文件`
      )
    }

    const missingIds: string[] = []
    let readableCount = 0
    for (const asset of linked) {
      const check = checkAssetReadability(asset)
      if (check.readable) {
        readableCount += 1
      } else {
        if (asset.verificationStatus !== 'unplayable') {
          store.db
            .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
            .run(asset.id)
        }
        missingIds.push(asset.id)
      }
    }

    if (readableCount === 0) {
      rejectTransition(
        store,
        existing,
        toStatus,
        actor,
        `无法进入待验收：关联产物源文件缺失或不可读（${missingIds.join(', ')}），请先修复后再提交验收`
      )
    }
  }

  // Guard: entering 'done'
  if (toStatus === 'done') {
    if (existing.taskType === 'publish') {
      const pubCountRow = store.db
        .prepare('SELECT COUNT(*) AS cnt FROM publish_records WHERE task_id = ?')
        .get(existing.id) as SqlRow
      if (Number(pubCountRow.cnt) === 0) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          '无法完成发布任务：尚未登记平台发布记录（PublishRecord），禁止通过拖拽直接完成发布或绕过发布审批'
        )
      }
    } else if (existing.taskType === 'content') {
      if (existing.status !== 'review') {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          `无法直接完成内容任务：必须先提交至「待验收 (review)」并通过验收，不能从 ${existing.status} 直接移入已完成`
        )
      }

      const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
      if (linked.length === 0) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          '无法验收完成内容任务：缺少关联产物文件'
        )
      }

      for (const asset of linked) {
        const check = checkAssetReadability(asset)
        if (!check.readable) {
          if (asset.verificationStatus !== 'unplayable') {
            store.db
              .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
              .run(asset.id)
          }
          rejectTransition(
            store,
            existing,
            toStatus,
            actor,
            `无法完成内容任务：关联产物 ${asset.id} (${asset.filePath}) ${check.reason}`
          )
        }
      }
    } else if (existing.taskType === 'research') {
      const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
      if (linked.length === 0) {
        rejectTransition(
          store,
          existing,
          toStatus,
          actor,
          '无法完成研究任务：必须至少关联一个可读研究产物后方可完成'
        )
      }
      for (const asset of linked) {
        const check = checkAssetReadability(asset)
        if (!check.readable) {
          if (asset.verificationStatus !== 'unplayable') {
            store.db
              .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
              .run(asset.id)
          }
          rejectTransition(
            store,
            existing,
            toStatus,
            actor,
            `无法完成研究任务：关联产物 ${asset.id} ${check.reason}`
          )
        }
      }
    }
  }

  const now = nowIso()
  const nextStartedAt =
    toStatus === 'running' ? existing.startedAt ?? now : existing.startedAt
  const nextCompletedAt = toStatus === 'done' ? now : null
  const nextBlockedReason = clearBlockedReason
    ? null
    : toStatus === 'done' || toStatus === 'cancelled'
      ? null
      : toStatus === 'needs_you' && input.reason?.trim()
        ? input.reason.trim()
        : existing.blockedReason
  const nextOutputSummary =
    toStatus !== 'failed' && input.summary !== undefined ? input.summary : existing.outputSummary
  const nextErrorMessage =
    toStatus === 'failed'
      ? (input.reason ?? input.summary ?? existing.errorMessage)
      : existing.errorMessage

  return withTransaction(store, () => {
    store.db
      .prepare(
        `UPDATE tasks
         SET status = ?,
             blocked_reason = ?,
             output_summary = ?,
             error_message = ?,
             started_at = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        toStatus,
        nextBlockedReason,
        nextOutputSummary,
        nextErrorMessage,
        nextStartedAt,
        nextCompletedAt,
        now,
        existing.id
      )

    if (toStatus === 'cancelled' && existing.status !== 'cancelled') {
      // Cancelling a task kills its unfinished publish approvals so a stale
      // approved publish_confirm can never back a later registration.
      store.db
        .prepare(
          `UPDATE approvals
           SET status = 'invalidated',
               invalidated_reason = '任务已取消，发布审批自动失效',
               resolved_at = COALESCE(resolved_at, ?)
           WHERE task_id = ? AND kind = 'publish_confirm' AND status IN ('pending', 'approved')`
        )
        .run(now, existing.id)
    }

    if (toStatus === 'done' && (existing.taskType === 'content' || existing.taskType === 'research')) {
      const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
      for (const asset of linked) {
        if (asset.verificationStatus !== 'verified' && checkAssetReadability(asset).readable) {
          store.db
            .prepare("UPDATE assets SET verification_status = 'verified' WHERE id = ?")
            .run(asset.id)
        }
      }
    }

    const updated = store.getTask(existing.id)!
    store.recordActivity({
      projectId: updated.projectId,
      accountTrackId: updated.accountTrackId,
      taskId: updated.id,
      actor,
      action: 'task.transition',
      eventType: 'task_transition',
      decision: 'allowed',
      reason:
        input.reason ??
        input.bypassReason ??
        `状态流转：${existing.status} -> ${updated.status}`,
      before: {
        status: existing.status,
        blockedReason: existing.blockedReason,
        startedAt: existing.startedAt,
        completedAt: existing.completedAt
      },
      after: {
        status: updated.status,
        blockedReason: updated.blockedReason,
        startedAt: updated.startedAt,
        completedAt: updated.completedAt
      }
    })

    return updated
  })
}

export function reviewTask(store: AdeStore, input: ReviewTaskInput): Task {
  const existing = store.getTask(input.taskId)
  if (!existing) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  const actor = input.actor ?? 'user'
  if (existing.status !== 'review') {
    throw new Error(
      `只有处于「待验收 (review)」状态的任务才能执行验收，当前状态为 ${existing.status}`
    )
  }

  const now = nowIso()

  if (input.decision === 'reject') {
    const feedback = input.feedback?.trim() ?? ''
    if (!feedback) {
      throw new Error('验收退回必须填写具体退回理由 (feedback)')
    }

    return withTransaction(store, () => {
      store.db
        .prepare(
          `UPDATE tasks
           SET status = 'running',
               review_feedback = ?,
               started_at = COALESCE(started_at, ?),
               completed_at = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(feedback, now, now, existing.id)

      const updated = store.getTask(existing.id)!
      store.recordActivity({
        projectId: updated.projectId,
        accountTrackId: updated.accountTrackId,
        taskId: updated.id,
        actor,
        action: 'task.review_rejected',
        eventType: 'review_rejected',
        decision: 'blocked',
        reason: `验收退回：${feedback}`,
        before: { status: existing.status, reviewFeedback: existing.reviewFeedback },
        after: { status: updated.status, reviewFeedback: updated.reviewFeedback }
      })

      return updated
    })
  }

  // decision === 'approve'
  if (existing.taskType === 'publish') {
    const pubCountRow = store.db
      .prepare('SELECT COUNT(*) AS cnt FROM publish_records WHERE task_id = ?')
      .get(existing.id) as SqlRow
    if (Number(pubCountRow.cnt) === 0) {
      throw new Error('发布任务必须通过发布审批并在平台发布后登记发布记录，不能通过内容验收直接完成')
    }
  }

  const linked = getLinkedAssetsRaw(store, existing.id, existing.targetArtifactId)
  if ((existing.taskType === 'content' || existing.taskType === 'research') && linked.length === 0) {
    store.recordActivity({
      projectId: existing.projectId,
      accountTrackId: existing.accountTrackId,
      taskId: existing.id,
      actor,
      action: 'task.review_blocked',
      eventType: 'review_blocked',
      decision: 'blocked',
      reason: '无法通过验收：任务未关联任何必需产物'
    })
    throw new Error('无法通过验收：任务未关联任何必需产物')
  }

  for (const asset of linked) {
    const check = checkAssetReadability(asset)
    if (!check.readable) {
      if (asset.verificationStatus !== 'unplayable') {
        store.db
          .prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?")
          .run(asset.id)
      }
      const reason = `无法通过验收：产物 ${asset.id} (${asset.filePath}) ${check.reason}`
      store.recordActivity({
        projectId: existing.projectId,
        accountTrackId: existing.accountTrackId,
        taskId: existing.id,
        actor,
        action: 'task.review_blocked',
        eventType: 'review_blocked',
        decision: 'blocked',
        reason,
        metadata: { assetId: asset.id, filePath: asset.filePath }
      })
      throw new Error(reason)
    }
  }

  const feedback = input.feedback?.trim() || null

  return withTransaction(store, () => {
    for (const asset of linked) {
      store.db
        .prepare("UPDATE assets SET verification_status = 'verified' WHERE id = ?")
        .run(asset.id)
    }

    store.db
      .prepare(
        `UPDATE tasks
         SET status = 'done',
             review_feedback = ?,
             blocked_reason = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(feedback, now, now, existing.id)

    const updated = store.getTask(existing.id)!
    store.recordActivity({
      projectId: updated.projectId,
      accountTrackId: updated.accountTrackId,
      taskId: updated.id,
      actor,
      action: 'task.review_approved',
      eventType: 'review_approved',
      decision: 'allowed',
      reason: feedback ? `验收通过：${feedback}` : '验收通过',
      before: { status: existing.status, reviewFeedback: existing.reviewFeedback },
      after: {
        status: updated.status,
        reviewFeedback: updated.reviewFeedback,
        verifiedArtifactIds: linked.map((a) => a.id)
      }
    })

    return updated
  })
}
