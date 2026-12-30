import { createHash, randomBytes } from 'node:crypto'
import { assertPackageApprovalCurrent } from '../db/publish-binding'
import { getPublishTarget } from '../publish/publish-targets'
import type { AdeStore } from '../db/store'

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
export const newNonce = (): string => randomBytes(32).toString('base64url')
export const approvalLifetimeMs = 10 * 60 * 1000

/** Only canonical, current package reviews for a review-then-publish target qualify. */
export function currentPublishReview(store: AdeStore, projectId: string, approvalId: string) {
  const approval = store.getApproval(approvalId)
  if (approval?.kind !== 'publish_confirm' || approval.projectId !== projectId ||
    approval.status !== 'pending' || !approval.taskId || !approval.accountTrackId || !approval.artifactId) return null
  const task = store.getTask(approval.taskId)
  const artifact = store.getAsset(approval.artifactId)
  const target = getPublishTarget(store, approval.accountTrackId)
  if (!task || task.projectId !== projectId || artifact?.kind !== 'content_package' ||
    artifact.projectId !== projectId || !artifact.sha256 || target?.mode !== 'review_then_publish') return null
  try {
    const payload = JSON.parse(approval.payloadJson)
    if (!payload.packageBinding || !payload.publishTarget) return null
    assertPackageApprovalCurrent(store, approval, task)
    const snapshot = digest(JSON.stringify([approval, artifact.versionNo, artifact.sha256, target]))
    // Identify the exact desktop review without exporting publish copy, target credentials or local paths.
    return { snapshot, label: `OAW 审批编号 ${approval.id}\n内容包版本 v${artifact.versionNo}\n快照 ${snapshot.slice(0, 16)}` }
  } catch {
    return null
  }
}
