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

/** 宿主往审批卡的负载里补写键值（与已有负载合并）：工作流审批记下人选的动作与转达结果。 */
export function mergeApprovalPayload(
  store: AdeStore,
  approvalId: string,
  patch: Record<string, unknown>
): Approval | null {
  const existing = getApproval(store, approvalId)
  if (!existing) return null
  let payload: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(existing.payloadJson) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    // 负载不是对象时按空负载处理：补写的键照常写入
  }
  store.db
    .prepare('UPDATE approvals SET payload_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...payload, ...patch }), approvalId)
  return getApproval(store, approvalId)
}

/**
 * 宿主让一张还在等人的审批卡失效（绑定内容或运行状态已经变了）。只动 pending 的卡，
 * 不冒充人的裁决：写明失效原因，不写 decision_note。
 */
export function invalidateApproval(store: AdeStore, approvalId: string, reason: string): boolean {
  const result = store.db
    .prepare(
      `UPDATE approvals
       SET status = 'invalidated', invalidated_reason = ?, resolved_at = COALESCE(resolved_at, ?)
       WHERE id = ? AND status = 'pending'`
    )
    .run(reason, nowIso(), approvalId)
  return result.changes > 0
}

export function resolveApproval(
  store: AdeStore,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  note?: string,
  actor = 'user'
): Approval {
  return applyApprovalDecision(store, approvalId, status, note, actor === 'user')
}

interface FeishuApprovalActor {
  accountId: string
  appId: string
  tenantKey: string
  openId: string
  requestId: string
  cardMessageId: string
}

/** Host-only decision entry for a paired Feishu CEO after native card verification. */
export function resolveFeishuPublishReview(
  store: AdeStore,
  approvalId: string,
  status: 'approved' | 'rejected',
  actor: FeishuApprovalActor
): Approval {
  const approval = getApproval(store, approvalId)
  if (approval?.kind !== 'publish_confirm' || approval.status !== 'pending') throw new Error('审批已变更')
  return applyApprovalDecision(store, approvalId, status, undefined, true, actor)
}

function applyApprovalDecision(
  store: AdeStore,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  note: string | undefined,
  canDecidePublish: boolean,
  feishu?: FeishuApprovalActor
): Approval {
  const existing = getApproval(store, approvalId)
  if (!existing) {
    throw new Error(`Approval not found: ${approvalId}`)
  }
  if (existing.kind === 'publish_confirm' && !canDecidePublish) {
    throw new Error('发布审批只允许用户裁决，未授权成员不能批准')
  }
  if (existing.kind === 'manager_decision' && status !== 'resolved' && status !== 'invalidated') {
    throw new Error('管家决策请通过选项裁决（状态 resolved + 选项 key），不能直接批准或驳回')
  }
  if (status === 'resolved' && existing.kind !== 'manager_decision') {
    throw new Error('只有管家决策卡可以使用 resolved 状态')
  }
  if (existing.status === 'invalidated' && status === 'approved') {
    // 工作流审批卡（05D D4）：新的停靠有自己的卡，人到任务详情里对当前的待审内容重新确认
    const next =
      existing.kind === 'workflow_decision'
        ? '请到任务详情里对当前的待审内容重新确认'
        : '请重新发起发布审批'
    throw new Error(
      `该审批已失效（${existing.invalidatedReason ?? '绑定内容已变更'}），不能批准，${next}`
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
            .run((linkedTask.accountTrackId && store.db.prepare('SELECT 1 FROM publish_targets WHERE account_track_id = ? AND dispatch_after_approval = 1').get(linkedTask.accountTrackId))
              ? '已批准，等待宿主执行受控发布' : '已批准，待人工发布并登记', now, linkedTask.id)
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
      actor: feishu ? `feishu:${feishu.accountId}:${feishu.openId}` : 'user',
      action: `approval.${status}`,
      eventType: `approval_${status}`,
      decision: status === 'approved' || status === 'resolved' ? 'allowed' : 'blocked',
      reason:
        note ??
        `审批${
          status === 'approved'
            ? '通过'
            : status === 'invalidated'
              ? '失效'
              : status === 'resolved'
                ? '已裁决'
                : '驳回'
        }: ${existing.title}`,
      before: { status: existing.status },
      after: { status },
      metadata: {
        approvalId,
        kind: existing.kind,
        artifactId: existing.artifactId,
        copyHash: existing.copyHash,
        ...(feishu ? { feishu } : {})
      }
    })

    return getApproval(store, approvalId)!
  })
}
