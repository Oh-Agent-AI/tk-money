import type { Approval, Asset, ManualPublishReceipt, PublishRecord, RegisterPublishInput } from '../../shared/contracts'
import { getPackArticleAssembly } from '../acceptance/pack-article-evidence'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { evaluateDependency } from '../bot/dependency-gate'
import {
  computeCopyHash,
  newId,
  nowIso,
  withTransaction,
  type SqlRow
} from './store-shared'
import { assertPackageApprovalCurrent, assertPublishAccount, getPackagePublishBinding } from './publish-binding'
import { getPublishTarget } from '../publish/publish-targets'
import { rowToApproval, rowToPublishRecord } from './rows'
import type { AdeStore } from './store'
import { declaresWorkflowExecution, workflowAcceptanceRejectionReason } from './task-lifecycle'
import { syncObligationsForTask } from './manager-obligations'

function assertPublishDependencySatisfied(store: AdeStore, task: { id: string }, prefix: string): void {
  const current = store.getTask(task.id)
  if (!current) throw new Error(`Task not found: ${task.id}`)
  const dependency = evaluateDependency(store, current)
  if (!dependency.satisfied) {
    throw new Error(`${prefix}：${dependency.detail ?? dependency.blockedReason ?? '等待上游任务完成'}`)
  }
}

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
  assertPublishAccount(task, account)

  // Guard: terminal states must never re-enter the publish flow — otherwise a
  // done/cancelled task gets flipped back to needs_you with stale completed_at.
  if (task.status === 'done' || task.status === 'cancelled' || task.status === 'failed') {
    throw new Error(
      `发起发布审批失败：任务当前状态为 ${task.status}（终态），不允许再次进入发布审批流程；如需重新发布请先重新打开任务`
    )
  }

  if (!task.targetArtifactId) {
    throw new Error('发起发布审批前必须明确绑定目标产物 targetArtifactId，不能自动挑选最新或第一条视频')
  }
  const targetAsset = store.getAsset(task.targetArtifactId)
  if (!targetAsset) {
    throw new Error(`任务绑定的目标产物不存在: ${task.targetArtifactId}`)
  }
  const packageBinding = targetAsset.kind === 'content_package'
    ? getPackagePublishBinding(store, task, targetAsset, account)
    : undefined
  if (!packageBinding) {
    const rejection = deliveryRejectionReason(task, targetAsset)
    if (rejection) throw new Error(`无法发起发布审批：${rejection}`)
    assertCurrentVideoVersion(store, targetAsset)
  }

  assertPublishDependencySatisfied(store, task, '无法发起发布审批')

  const copyHash = computeCopyHash(task.publishCopy)
  const now = nowIso()

  return withTransaction(store, () => {
    assertPublishDependencySatisfied(store, task, '无法发起发布审批')
    // Supersede older pending publish approvals for the same task
    store.db
      .prepare(
        `UPDATE approvals
         SET status = 'invalidated',
             invalidated_reason = '已发起新的发布审批请求，旧待审批自动失效',
             resolved_at = COALESCE(resolved_at, ?)
         WHERE task_id = ? AND kind = 'publish_confirm' AND (status = 'pending' OR (? = 1 AND status = 'approved'))`
      )
      .run(now, task.id, Number(Boolean(packageBinding)))

    const approval = store.createApproval({
      projectId: task.projectId,
      accountTrackId: account.id,
      taskId: task.id,
      artifactId: targetAsset!.id,
      copyHash,
      kind: 'publish_confirm',
      title: `待确认发布：${task.title}`,
      detail: `目标账号：${account.name} (${account.platform})；产物：${targetAsset!.outputLabel ?? targetAsset!.id} v${targetAsset!.versionNo}；文案摘要：${(packageBinding?.body ?? task.publishCopy ?? '').slice(0, 80) || '（空）'}`,
      payloadJson: JSON.stringify({
        accountTrackId: account.id,
        accountName: account.name,
        platform: account.platform,
        artifactId: targetAsset!.id,
        artifactVersion: targetAsset!.versionNo,
        copyHash,
        publishCopy: packageBinding?.body ?? task.publishCopy ?? '',
        packageBinding,
        publishTarget: getPublishTarget(store, account.id)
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
    syncObligationsForTask(store, task.projectId, task.id)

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

const PUBLISH_HOSTS: Record<string, string[]> = {
  tiktok: ['tiktok.com'],
  youtube_shorts: ['youtube.com', 'youtu.be'],
  x: ['x.com', 'twitter.com'],
  xiaohongshu: ['xiaohongshu.com', 'xhslink.com']
}

function discourseSiteUrl(store: AdeStore, accountTrackId: string): string | null {
  try {
    const row = store.db.prepare('SELECT site_url FROM publish_targets WHERE account_track_id = ?').get(accountTrackId) as { site_url?: string } | undefined
    return row?.site_url ?? null
  } catch {
    return null
  }
}

function validatePublishedUrl(raw: string, platform: string, contentId: string, discourseOrigin?: string | null): string {
  try {
    const url = new URL(raw)
    if (platform === 'discourse') {
      if (!discourseOrigin) throw new Error('Discourse 人工登记须先配置目标站点')
      const expected = new URL(discourseOrigin)
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.origin === expected.origin) {
        return url.href
      }
      throw new Error('发布链接须是目标平台的有效 HTTP(S) 地址')
    }
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        PUBLISH_HOSTS[platform]?.some((host) => url.hostname === host || url.hostname.endsWith('.' + host))) {
      if (platform === 'x' && !url.pathname.split('/').some((part, index, parts) =>
        part === 'status' && parts[index + 1] === contentId)) {
        throw new Error('X 发布链接与平台内容 ID 不一致')
      }
      return url.href
    }
  } catch (error) {
    if (error instanceof Error && /目标平台|Discourse/.test(error.message)) throw error
  }
  throw new Error('发布链接须是目标平台的有效 HTTP(S) 地址')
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

  // Retries for the same delivery stay idempotent. A content ID cannot complete another task.
  const discourseTarget = account.platform === 'discourse'
    ? store.db.prepare('SELECT site_id, site_url, connector_id FROM publish_targets WHERE account_track_id = ?').get(account.id) as
      { site_id?: string; site_url?: string; connector_id?: string } | undefined
    : undefined
  const matches = discourseTarget?.site_id && discourseTarget.site_url
    ? store.db.prepare(
      `SELECT * FROM publish_records
       WHERE connector_id = ? AND site_namespace = ? AND platform_content_id = ?`
    ).all(
      discourseTarget.connector_id ?? 'discourse',
      `${discourseTarget.site_id}@${discourseTarget.site_url}`,
      platformContentId
    ) as SqlRow[]
    : store.db.prepare(
      `SELECT * FROM publish_records WHERE platform = ? AND platform_content_id = ?`
    ).all(account.platform, platformContentId) as SqlRow[]
  if (matches.length > 0) {
    if (matches.some((row) =>
      row.task_id !== task.id || row.account_track_id !== account.id ||
      (input.artifactId && row.artifact_id !== input.artifactId))) {
      throw new Error('平台内容 ID 已登记到其他任务、账号或产物，无法重复登记')
    }
    const existingRecord = rowToPublishRecord(matches[0])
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

  assertPublishDependencySatisfied(store, task, '登记发布失败')
  assertPublishAccount(task, account)

  // 05D D1-01：声明了工作流执行的任务，运行成功并登记真实交付之前不能经发布登记变成 done——
  // 与状态流转、人工验收、原始状态写入用的是同一道闸门。
  if (declaresWorkflowExecution(store, task)) {
    const workflowReason = workflowAcceptanceRejectionReason(store, task)
    if (workflowReason) throw new Error(`登记发布失败：${workflowReason}`)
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

  const approvedRows = store.db
    .prepare(
      `SELECT * FROM approvals
       WHERE task_id = ?
         AND kind = 'publish_confirm'
         AND status = 'approved'
       ORDER BY resolved_at DESC, created_at DESC, rowid DESC`
    )
    .all(task.id) as SqlRow[]
  const priorPublish = store.db
    .prepare(
      `SELECT created_at FROM publish_records WHERE task_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(task.id) as SqlRow | undefined
  const priorPublishedMs = priorPublish?.created_at ? Date.parse(String(priorPublish.created_at)) : null

  const validApproval = approvedRows
    .map(rowToApproval)
    .find(
      (appr) =>
        appr.accountTrackId === input.accountTrackId &&
        effectiveArtifactId !== null &&
        appr.artifactId === effectiveArtifactId &&
        appr.copyHash === currentCopyHash &&
        (priorPublishedMs == null ||
          (appr.resolvedAt != null && Date.parse(appr.resolvedAt) > priorPublishedMs))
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
  const now = nowIso()
  let publishedAt = input.publishedAt ?? now
  let publishedUrl = input.publishedUrl?.trim() || null
  let manualReceipt: ManualPublishReceipt | null = null
  if (boundAsset.kind === 'content_package') {
    assertPackageApprovalCurrent(store, validApproval, task)
    if (boundAsset.taskId && getPackArticleAssembly(store, task.projectId, boundAsset.taskId)) {
      throw new Error('PACK_ARTICLE_CONTROLLED_RECEIPT_REQUIRED: use verified Discourse readback')
    }
    const payload = JSON.parse(validApproval.payloadJson!) as {
      packageBinding: { version: number; contentHash: string }
    }
    const evidenceRef = input.evidenceRef?.trim()
    if (!evidenceRef || evidenceRef.length > 2000 || !publishedUrl || !input.publishedAt) {
      throw new Error('登记内容包发布须填写平台链接、实际发布时间和证据引用')
    }
    publishedUrl = validatePublishedUrl(
      publishedUrl,
      account.platform,
      platformContentId,
      discourseSiteUrl(store, account.id)
    )
    const actual = Date.parse(input.publishedAt)
    const approvedAt = Date.parse(validApproval.resolvedAt ?? '')
    if (!Number.isFinite(actual) || !Number.isFinite(approvedAt) ||
        Math.floor(actual / 1000) < Math.floor(approvedAt / 1000) || actual > Date.parse(now)) {
      throw new Error('实际发布时间须在审批通过后且不能晚于当前时间')
    }
    publishedAt = new Date(actual).toISOString()
    manualReceipt = {
      approvalId: validApproval.id,
      artifactVersion: payload.packageBinding.version,
      contentHash: payload.packageBinding.contentHash,
      evidenceRef
    }
  } else {
    const registerRejection = deliveryRejectionReason(task, boundAsset)
    if (registerRejection) throw new Error(`登记发布失败：${registerRejection}`)
    assertCurrentVideoVersion(store, boundAsset)
  }
  const registeredBy = input.registeredBy ?? 'user'
  const recordId = newId('pub')

  return withTransaction(store, () => {
    const freshTask = store.getTask(task.id)
    if (!freshTask) throw new Error(`Task not found: ${task.id}`)
    if (freshTask.status !== 'needs_you') {
      throw new Error(
        `登记发布失败：任务当前状态为 ${freshTask.status}，只有处于「等待发布 (needs_you)」状态的任务才能登记发布`
      )
    }
    assertPublishDependencySatisfied(store, freshTask, '登记发布失败')
    store.db
      .prepare(
        `INSERT INTO publish_records (
          id, project_id, task_id, account_track_id, artifact_id,
          platform, platform_content_id, published_url, source,
          registered_by, published_at, created_at, manual_receipt_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual_registration', ?, ?, ?, ?)`
      )
      .run(
        recordId,
        task.projectId,
        task.id,
        account.id,
        effectiveArtifactId,
        account.platform,
        platformContentId,
        publishedUrl,
        registeredBy,
        publishedAt,
        now,
        manualReceipt ? JSON.stringify(manualReceipt) : null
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
        `已人工登记发布：${platformContentId}${publishedUrl ? ` (${publishedUrl})` : ''}`,
        now,
        task.id
      )
    syncObligationsForTask(store, task.projectId, task.id)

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
