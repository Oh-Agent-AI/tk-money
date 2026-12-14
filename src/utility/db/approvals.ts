import type { Approval, ApprovalStatus } from '../../shared/contracts'
import { type CreateApprovalInput, newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { assertPackageApprovalCurrent } from './publish-binding'
import { rowToApproval } from './rows'
import type { AdeStore } from './store'

// ==================== Approvals ====================

export function listApprovals(store: AdeStore, projectId?: string): Approval[] {
  const rows = (
    projectId
      ? store.db
          .prepare(
            `SELECT * FROM approvals WHERE project_id = ?
             ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, rowid DESC`
          )
          .all(projectId)
      : store.db
          .prepare(
            `SELECT * FROM approvals
             ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, rowid DESC`
          )
          .all()
  ) as SqlRow[]

  return rows.map(rowToApproval)
}

export function getApproval(store: AdeStore, approvalId: string): Approval | null {
  const row = store.db
    .prepare('SELECT * FROM approvals WHERE id = ?')
    .get(approvalId) as SqlRow | undefined
  return row ? rowToApproval(row) : null
}

export function createApproval(store: AdeStore, input: CreateApprovalInput): Approval {
  const id = newId('appr')
  const now = nowIso()

  store.db
    .prepare(
      `INSERT INTO approvals (
        id, project_id, account_track_id, task_id, artifact_id, copy_hash,
        kind, title, detail, screenshot_path, payload_json, status,
        decision_note, invalidated_reason, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`
    )
    .run(
      id,
      input.projectId,
      input.accountTrackId ?? null,
      input.taskId ?? null,
      input.artifactId ?? null,
      input.copyHash ?? null,
      input.kind,
      input.title,
      input.detail ?? '',
      input.screenshotPath ?? null,
      input.payloadJson ?? '{}',
      now
    )

  return getApproval(store, id)!
}

export function resolveApproval(
  store: AdeStore,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  note?: string
): Approval {
  const existing = getApproval(store, approvalId)
  if (!existing) {
    throw new Error(`Approval not found: ${approvalId}`)
  }
  if (existing.status === 'invalidated' && status === 'approved') {
    throw new Error(
      `该审批已失效（${existing.invalidatedReason ?? '绑定内容已变更'}），不能批准，请重新发起发布审批`
    )
  }
  // A decision is final: same-status repeats stay idempotent (no new
  // resolved_at), flip-flopping approved <-> rejected is refused.
  const withdrawing = existing.kind === 'publish_confirm' &&
    existing.status === 'approved' && status === 'invalidated' && Boolean(existing.taskId) &&
    !store.db.prepare('SELECT 1 FROM publish_records WHERE task_id = ?').get(existing.taskId)
  if (existing.status !== 'pending' && !withdrawing) {
    if (existing.status === status) {
      return existing
    }
    throw new Error(
      `该审批已裁决为 ${existing.status}，不能改判为 ${status}；如需变更请重新发起审批`
    )
  }

  if (status === 'approved' && existing.kind === 'publish_confirm' && existing.taskId) {
    const task = store.getTask(existing.taskId)
    if (!task) throw new Error('发布审批关联任务不存在')
    assertPackageApprovalCurrent(store, existing, task)
  }

  const now = nowIso()
  return withTransaction(store, () => {
    store.db
      .prepare(
        `UPDATE approvals
         SET status = ?,
             decision_note = ?,
             invalidated_reason = CASE WHEN ? = 'invalidated' THEN COALESCE(?, invalidated_reason) ELSE invalidated_reason END,
             resolved_at = ?
         WHERE id = ?`
      )
      .run(status, note ?? null, status, status === 'invalidated' ? note ?? '人工撤销发布审批' : null, now, approvalId)

    // For publish_confirm approval, approving does NOT complete publish or increase publish count:
    // task stays in needs_you awaiting manual platform publish + registerPublish.
    if (existing.kind === 'publish_confirm' && existing.taskId) {
      const linkedTask = store.getTask(existing.taskId)
      if (linkedTask && linkedTask.status === 'needs_you') {
        if (status === 'approved') {
          store.db
            .prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE id = ?')
            .run('已批准，待人工发布并登记', now, linkedTask.id)
        } else if (status === 'invalidated') {
          store.db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE id = ?')
            .run('发布审批已撤销，须重新发起审批', now, linkedTask.id)
        } else if (status === 'rejected') {
          store.db
            .prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE id = ?')
            .run(note ? `发布审批已驳回：${note}` : '发布审批已驳回', now, linkedTask.id)
        }
      }
    }

    store.recordActivity({
      projectId: existing.projectId,
      accountTrackId: existing.accountTrackId,
      taskId: existing.taskId,
      actor: 'user',
      action: `approval.${status}`,
      eventType: `approval_${status}`,
      decision: status === 'approved' ? 'allowed' : 'blocked',
      reason:
        note ??
        `审批${status === 'approved' ? '通过' : status === 'invalidated' ? '失效' : '驳回'}: ${existing.title}`,
      before: { status: existing.status },
      after: { status },
      metadata: {
        approvalId,
        kind: existing.kind,
        artifactId: existing.artifactId,
        copyHash: existing.copyHash
      }
    })

    return getApproval(store, approvalId)!
  })
}
