import type { Approval, Asset, PublishRecord, RegisterPublishInput } from '../../shared/contracts'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import {
  computeCopyHash,
  newId,
  nowIso,
  withTransaction,
  type SqlRow
} from './store-shared'
import { rowToApproval, rowToPublishRecord } from './rows'
import type { AdeStore } from './store'

function assertCurrentVideoVersion(store: AdeStore, asset: Asset): void {
  if (asset.kind !== 'generated_video' || !asset.taskId) return
  const newer = store
    .listTaskArtifacts(asset.taskId)
    .find(
      (item) => item.kind === 'generated_video' && item.id !== asset.id && item.versionNo > asset.versionNo
    )
  if (newer) {
    throw new Error(
      `不能使用旧版本 ${asset.id}（v${asset.versionNo}），已有更新的成片 ${newer.id}（v${newer.versionNo}）`
    )
  }
}

// ==================== Publish Approval & Registration ====================

export function requestPublishApproval(store: AdeStore, taskId: string, actor: string): Approval {
  const task = store.getTask(taskId)
  if (!task) {
    throw new Error(`Task not found: ${taskId}`)
  }
  if (!task.accountTrackId) {
    throw new Error('发起发布审批前必须先为任务绑定目标账号轨道 (accountTrackId)')
  }

  const account = store.getAccountTrack(task.accountTrackId)
  if (!account) {
    throw new Error(`AccountTrack not found: ${task.accountTrackId}`)
  }
  if (!account.capabilities.canPublish) {
    throw new Error(
      `账号「${account.name}」当前处于 ${account.stage} 阶段，canPublish 能力未解锁，禁止发起发布审批`
    )
  }

  // Guard: terminal states must never re-enter the publish flow — otherwise a
  // done/cancelled task gets flipped back to needs_you with stale completed_at.
  if (task.status === 'done' || task.status === 'cancelled' || task.status === 'failed') {
    throw new Error(
      `发起发布审批失败：任务当前状态为 ${task.status}（终态），不允许再次进入发布审批流程；如需重新发布请先重新打开任务`
    )
  }

  // Warmup guardrail: accounts without canAttachProduct must never publish
  // product-attached content, regardless of which creation path bound the sku.
  if (task.skuId && !account.capabilities.canAttachProduct) {
    throw new Error(
      `发起发布审批失败：账号「${account.name}」处于 ${account.stage} 阶段（canAttachProduct 未解锁），严禁挂车发布（skuId: ${task.skuId}）`
    )
  }

  if (!task.targetArtifactId) {
    throw new Error('发起发布审批前必须明确绑定目标产物 targetArtifactId，不能自动挑选最新或第一条视频')
  }
  const targetAsset = store.getAsset(task.targetArtifactId)
  if (!targetAsset) {
    throw new Error(`任务绑定的目标产物不存在: ${task.targetArtifactId}`)
  }
  if (targetAsset.kind === 'content_package') {
    throw new Error('内容包发布需要版本绑定审批，当前发布流程尚未支持')
  }
  const rejection = deliveryRejectionReason(task, targetAsset)
  if (rejection) {
    throw new Error(`无法发起发布审批：${rejection}`)
  }
  assertCurrentVideoVersion(store, targetAsset)

  const copyHash = computeCopyHash(task.publishCopy)
  const now = nowIso()

  return withTransaction(store, () => {
    // Supersede older pending publish approvals for the same task
    store.db
      .prepare(
        `UPDATE approvals
         SET status = 'invalidated',
             invalidated_reason = '已发起新的发布审批请求，旧待审批自动失效',
             resolved_at = COALESCE(resolved_at, ?)
         WHERE task_id = ? AND kind = 'publish_confirm' AND status = 'pending'`
      )
      .run(now, task.id)

    const approval = store.createApproval({
      projectId: task.projectId,
      accountTrackId: account.id,
      taskId: task.id,
      artifactId: targetAsset!.id,
      copyHash,
      kind: 'publish_confirm',
      title: `待确认发布：${task.title}`,
      detail: `目标账号：${account.name} (${account.platform})；产物：${targetAsset!.outputLabel ?? targetAsset!.id} v${targetAsset!.versionNo}；文案摘要：${(task.publishCopy ?? '').slice(0, 80) || '（空）'}`,
      payloadJson: JSON.stringify({
        accountTrackId: account.id,
        accountName: account.name,
        platform: account.platform,
        artifactId: targetAsset!.id,
        artifactVersion: targetAsset!.versionNo,
        copyHash,
        publishCopy: task.publishCopy ?? ''
      })
    })

    store.db
      .prepare(
        `UPDATE tasks
         SET status = 'needs_you',
             blocked_reason = '等待发布审批',
             target_artifact_id = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(targetAsset!.id, now, task.id)

    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: account.id,
      taskId: task.id,
      actor,
      action: 'publish.request_approval',
      eventType: 'publish_approval_requested',
      decision: 'needs_you',
      reason: `发起发布审批：账号 ${account.name}，产物 ${targetAsset!.id}`,
      before: { status: task.status, blockedReason: task.blockedReason },
      after: {
        status: 'needs_you',
        blockedReason: '等待发布审批',
        approvalId: approval.id,
        artifactId: targetAsset!.id,
        copyHash
      }
    })

    return approval
  })
}

export function registerPublish(
  store: AdeStore,
  input: RegisterPublishInput
): { record: PublishRecord; deduplicated: boolean } {
  const platformContentId = input.platformContentId?.trim() ?? ''
  if (!platformContentId) {
    throw new Error('登记发布失败：平台内容 ID (platformContentId) 不能为空')
  }

  const task = store.getTask(input.taskId)
  if (!task) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  const account = store.getAccountTrack(input.accountTrackId)
  if (!account) {
    throw new Error(`AccountTrack not found: ${input.accountTrackId}`)
  }
  if (account.projectId !== task.projectId) {
    throw new Error('登记发布失败：目标账号不属于当前任务所在项目')
  }

  // 1. Deduplicate by (account_track_id, platform_content_id) without incrementing counts or failing
  const existingRow = store.db
    .prepare(
      `SELECT * FROM publish_records
       WHERE account_track_id = ? AND platform_content_id = ?`
    )
    .get(input.accountTrackId, platformContentId) as SqlRow | undefined

  if (existingRow) {
    const existingRecord = rowToPublishRecord(existingRow)
    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: account.id,
      taskId: task.id,
      actor: input.registeredBy ?? 'user',
      action: 'publish.register_deduplicated',
      eventType: 'publish_register_deduplicated',
      decision: 'allowed',
      reason: `发布记录去重命中：(${account.id}, ${platformContentId}) 已存在，未重复计数`,
      metadata: { existingPublishRecordId: existingRecord.id, platformContentId }
    })
    return { record: existingRecord, deduplicated: true }
  }

  // 2. Guard: registration completes a task that is awaiting manual publish.
  //    Terminal tasks must not be flipped to done through a stale registration
  //    (dedup branch above stays reachable so re-registration stays idempotent).
  if (task.status !== 'needs_you') {
    throw new Error(
      `登记发布失败：任务当前状态为 ${task.status}，只有处于「等待发布 (needs_you)」状态的任务才能登记发布`
    )
  }

  // 3. Warmup guardrail (mirror of requestPublishApproval): no product
  //    attachment on accounts without canAttachProduct.
  if (task.skuId && !account.capabilities.canAttachProduct) {
    throw new Error(
      `登记发布失败：账号「${account.name}」处于 ${account.stage} 阶段（canAttachProduct 未解锁），严禁挂车发布（skuId: ${task.skuId}）`
    )
  }

  // 4. Verify task has a valid (non-invalidated) approved publish_confirm approval matching
  //    current accountTrackId + the task's bound artifact version + copyHash.
  if (!task.targetArtifactId) {
    throw new Error('登记发布失败：任务没有明确绑定的目标产物，不能用旧版本或模糊产物完成')
  }
  if (input.artifactId && input.artifactId !== task.targetArtifactId) {
    throw new Error(
      `登记发布失败：提交的产物 ${input.artifactId} 不是任务当前绑定的版本 ${task.targetArtifactId}`
    )
  }
  const effectiveArtifactId = task.targetArtifactId
  const currentCopyHash = computeCopyHash(task.publishCopy)

  if (task.accountTrackId !== input.accountTrackId) {
    throw new Error(
      `登记发布失败：登记账号 (${input.accountTrackId}) 与任务绑定账号 (${task.accountTrackId ?? '未绑定'}) 不一致，请先更新并重新审批`
    )
  }

  const approvedRows = store.db
    .prepare(
      `SELECT * FROM approvals
       WHERE task_id = ?
         AND kind = 'publish_confirm'
         AND status = 'approved'
       ORDER BY resolved_at DESC, created_at DESC, rowid DESC`
    )
    .all(task.id) as SqlRow[]

  const validApproval = approvedRows
    .map(rowToApproval)
    .find(
      (appr) =>
        appr.accountTrackId === input.accountTrackId &&
        effectiveArtifactId !== null &&
        appr.artifactId === effectiveArtifactId &&
        appr.copyHash === currentCopyHash
    )

  if (!validApproval) {
    const latestInvalidatedRow = store.db
      .prepare(
        `SELECT * FROM approvals
         WHERE task_id = ?
           AND kind = 'publish_confirm'
           AND status = 'invalidated'
         ORDER BY resolved_at DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(task.id) as SqlRow | undefined

    if (latestInvalidatedRow) {
      const inv = rowToApproval(latestInvalidatedRow)
      throw new Error(
        `登记发布失败：原发布审批已失效（${inv.invalidatedReason ?? '文案、账号或产物已变更'}），请重新发起审批并通过后再登记`
      )
    }

    throw new Error(
      '登记发布失败：缺少与当前账号、目标产物及发布文案一致的有效已批准发布审批，请先完成发布审批'
    )
  }

  const boundAsset = store.getAsset(effectiveArtifactId)
  if (!boundAsset) {
    throw new Error(`登记发布失败：关联产物 ${effectiveArtifactId} 不存在`)
  }
  if (boundAsset.kind === 'content_package') {
    throw new Error('内容包发布登记需要版本绑定审批，当前发布流程尚未支持')
  }
  const registerRejection = deliveryRejectionReason(task, boundAsset)
  if (registerRejection) {
    throw new Error(`登记发布失败：${registerRejection}`)
  }
  assertCurrentVideoVersion(store, boundAsset)

  const now = nowIso()
  const publishedAt = input.publishedAt ?? now
  const registeredBy = input.registeredBy ?? 'user'
  const recordId = newId('pub')

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO publish_records (
          id, project_id, task_id, account_track_id, artifact_id,
          platform, platform_content_id, published_url, source,
          registered_by, published_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual_registration', ?, ?, ?)`
      )
      .run(
        recordId,
        task.projectId,
        task.id,
        account.id,
        effectiveArtifactId,
        account.platform,
        platformContentId,
        input.publishedUrl ?? null,
        registeredBy,
        publishedAt,
        now
      )

    store.db
      .prepare(
        `UPDATE tasks
         SET status = 'done',
             blocked_reason = NULL,
             completed_at = ?,
             output_summary = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        now,
        `已人工登记发布：${platformContentId}${input.publishedUrl ? ` (${input.publishedUrl})` : ''}`,
        now,
        task.id
      )

    // Increment account's objectiveCurrent when the track's objective measures published video count
    if (account.objectiveUnit === '条') {
      store.db
        .prepare(
          'UPDATE account_tracks SET objective_current = objective_current + 1, updated_at = ? WHERE id = ?'
        )
        .run(now, account.id)
    }

    const recordRow = store.db
      .prepare('SELECT * FROM publish_records WHERE id = ?')
      .get(recordId) as SqlRow
    const record = rowToPublishRecord(recordRow)

    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: account.id,
      taskId: task.id,
      actor: registeredBy,
      action: 'publish.registered',
      eventType: 'publish_registered',
      decision: 'allowed',
      reason: `人工登记发布成功：${account.name} / ${platformContentId}`,
      before: { status: task.status, blockedReason: task.blockedReason },
      after: {
        status: 'done',
        publishRecordId: record.id,
        platformContentId: record.platformContentId,
        publishedUrl: record.publishedUrl,
        approvalId: validApproval.id
      }
    })

    return { record, deduplicated: false }
  })
}

export function listPublishRecords(store: AdeStore, projectId: string, taskId?: string): PublishRecord[] {
  const rows = (
    taskId
      ? store.db
          .prepare(
            `SELECT * FROM publish_records
             WHERE project_id = ? AND task_id = ?
             ORDER BY published_at DESC, created_at DESC, rowid DESC`
          )
          .all(projectId, taskId)
      : store.db
          .prepare(
            `SELECT * FROM publish_records
             WHERE project_id = ?
             ORDER BY published_at DESC, created_at DESC, rowid DESC`
          )
          .all(projectId)
  ) as SqlRow[]
  return rows.map(rowToPublishRecord)
}
