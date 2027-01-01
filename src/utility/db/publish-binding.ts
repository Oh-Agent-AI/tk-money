import { assertPackArticlePackage } from '../acceptance/pack-article-evidence'
import type { AccountTrack, Approval, Asset, Task } from '../../shared/contracts'
import { getPlatformProfile } from '../../shared/platform-registry'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import {
  assertPackagePlatform,
  isArticlePackage,
  packageBody,
  packageHashtags,
  packageMedia,
  readContentPackage
} from '../acceptance/content-package'
import type { AdeStore } from './store'
import { computeCopyHash, type SqlRow } from './store-shared'

export function assertPublishAccount(task: Task, account: AccountTrack): void {
  if (task.taskType !== 'publish') throw new Error('只有发布任务可以执行发布审批或登记')
  if (account.projectId !== task.projectId || task.accountTrackId !== account.id) {
    throw new Error('发布账号与当前任务绑定不一致或不属于此项目')
  }
  const platform = getPlatformProfile(account.platform)
  if (!platform?.opened || !account.capabilities.canPublish) {
    throw new Error(`账号「${account.name}」处于 ${account.stage} 阶段，canPublish 能力未解锁`)
  }
  if (platform.publishRole !== task.agentRole) {
    throw new Error('发布任务的渠道与目标账号平台不一致')
  }
  if (task.skuId && (!platform.supportsProductAttachment || !account.capabilities.canAttachProduct)) {
    throw new Error(`账号「${account.name}」处于 ${account.stage} 阶段（canAttachProduct 未解锁），严禁挂车发布`)
  }
}

export function getPackagePublishBinding(store: AdeStore, task: Task, asset: Asset, account: AccountTrack) {
  const producer = asset.taskId ? store.getTask(asset.taskId) : null
  // The publish task may sit behind compliance/review tasks; the accepted package
  // just has to come from a done task in this project bound to this artifact.
  if (!producer || producer.projectId !== task.projectId || producer.status !== 'done' ||
      producer.targetArtifactId !== asset.id) {
    throw new Error('发布必须绑定当前已人工验收的内容包版本')
  }
  if (producer.accountTrackId && producer.accountTrackId !== account.id) {
    throw new Error('内容任务与发布任务绑定的账号不一致')
  }
  const latestReview = store.db.prepare(
    `SELECT id, after_json FROM audit_logs WHERE project_id = ? AND task_id = ?
     AND action = 'task.review_approved' AND actor = 'user'
     ORDER BY created_at DESC, rowid DESC LIMIT 1`
  ).get(producer.projectId, producer.id) as SqlRow | undefined
  const reviewedIds: unknown = latestReview
    ? (JSON.parse(String(latestReview.after_json)) as { verifiedArtifactIds?: unknown }).verifiedArtifactIds
    : undefined
  if (!latestReview || !Array.isArray(reviewedIds) || !reviewedIds.includes(asset.id)) {
    throw new Error('内容包版本缺少人工验收记录')
  }

  const rejection = deliveryRejectionReason(task, asset, (id) => store.getAsset(id))
  if (rejection) throw new Error(rejection)
  const manifest = readContentPackage(asset)
  assertPackagePlatform(manifest, account.platform)
  if (isArticlePackage(manifest)) assertPackArticlePackage(store, producer, asset, manifest, account.id)
  const body = packageBody(manifest)
  if (task.publishCopy?.trim() && task.publishCopy.trim() !== body) {
    throw new Error('发布文案与已验收内容包不一致，请在内容任务创建新版本并重新验收')
  }
  return {
    reviewId: String(latestReview.id),
    version: asset.versionNo,
    fileHash: asset.sha256,
    contentHash: manifest.contentHash,
    type: manifest.type,
    title: manifest.title,
    body,
    destinationUrl: isArticlePackage(manifest) ? null : (manifest.destinationUrl ?? null),
    hashtags: packageHashtags(manifest),
    media: packageMedia(manifest),
    videoRequirements: isArticlePackage(manifest) ? null : (manifest.videoRequirements ?? null),
    article: isArticlePackage(manifest)
      ? {
          summary: manifest.summary,
          categoryKey: manifest.categoryKey,
          locale: manifest.locale,
          jurisdictions: manifest.jurisdictions,
          sources: manifest.sources,
          checkedAt: manifest.checkedAt,
          attribution: manifest.attribution
        }
      : null
  }
}

export function assertPackageApprovalCurrent(store: AdeStore, approval: Approval, task: Task): void {
  if (!approval.artifactId) return
  const artifact = store.getAsset(approval.artifactId)
  let payload: { platform?: string; packageBinding?: unknown } | null = null
  try {
    payload = JSON.parse(approval.payloadJson ?? '{}')
  } catch {
    // 历史视频审批不需要内容包快照。
  }
  if (!payload?.packageBinding && artifact?.kind !== 'content_package') return
  if (task.status !== 'needs_you') throw new Error('任务已不处于等待人工发布状态')
  if (!artifact || artifact.kind !== 'content_package' || artifact.id !== task.targetArtifactId ||
      approval.taskId !== task.id || approval.projectId !== task.projectId ||
      approval.accountTrackId !== task.accountTrackId || approval.copyHash !== computeCopyHash(task.publishCopy)) {
    throw new Error('内容包发布审批的目标已变更，请重新发起审批')
  }
  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  if (!account || payload?.platform !== account.platform) throw new Error('发布审批的目标平台已变更')
  assertPublishAccount(task, account)
  const binding = getPackagePublishBinding(store, task, artifact, account)
  if (JSON.stringify(payload.packageBinding) !== JSON.stringify(binding)) {
    throw new Error('内容包或人工验收记录已变更，请重新发起发布审批')
  }
  const targetPayload = (payload as { publishTarget?: Record<string, unknown> | null }).publishTarget
  if (targetPayload) {
    const current = store.db.prepare(
      `SELECT category_id, site_url, site_id, account_track_id, api_username,
              connector_id, connector_version, policy_version, mode, dispatch_after_approval
         FROM publish_targets WHERE account_track_id = ?`
    ).get(task.accountTrackId) as SqlRow | undefined
    const matches = current && current.category_id === targetPayload.categoryId &&
      current.site_url === targetPayload.siteUrl && current.site_id === targetPayload.siteId &&
      current.account_track_id === targetPayload.accountTrackId && current.api_username === targetPayload.apiUsername &&
      current.connector_id === targetPayload.connectorId && current.connector_version === targetPayload.connectorVersion &&
      current.policy_version === targetPayload.policyVersion && current.mode === targetPayload.mode &&
      (Number(current.dispatch_after_approval) === 1) === (targetPayload.dispatchAfterApproval === true)
    if (!matches) throw new Error('发布目标、发布者或策略已变更，请重新发起审批')
  }
}

export function invalidatePackageApprovals(store: AdeStore, artifactId: string, reason: string): void {
  store.db.prepare(
    `UPDATE approvals SET status = 'invalidated', invalidated_reason = ?,
       resolved_at = COALESCE(resolved_at, ?)
     WHERE artifact_id = ? AND kind = 'publish_confirm' AND status IN ('pending', 'approved')
       AND task_id NOT IN (SELECT task_id FROM publish_records)`
  ).run(reason, new Date().toISOString(), artifactId)
}
