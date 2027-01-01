import type { Asset } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import type { ReceiptStore } from '../workflow/receipts'
import { persistArticlePackage } from './assemble-article-package'
import { assertPackArticlePackage, PACK_ARTICLE_ASSEMBLED, readPackArticle, type PackArticleSelection } from './pack-article-evidence'

/** Staging host entry. The caller supplies identifiers only, never article or source fields. */
export function assemblePackArticle(
  store: AdeStore, dataDir: string, projectId: string, receipts: ReceiptStore, selection: PackArticleSelection
): Asset {
  const { manifest, proof } = readPackArticle(store, projectId, selection, receipts)
  return withTransaction(store, () => {
    const existing = store.db.prepare(
      `SELECT task_id FROM audit_logs WHERE project_id = ? AND action = ? AND actor = 'host'
       AND json_extract(after_json, '$.proof') = ? LIMIT 1`
    ).get(projectId, PACK_ARTICLE_ASSEMBLED, proof)
    if (existing) {
      const producer = store.getTask(String(existing.task_id))
      const asset = producer?.targetArtifactId ? store.getAsset(producer.targetArtifactId) : null
      if (!producer || !asset || !['review', 'done'].includes(producer.status)) {
        throw new Error('PACK_ARTICLE_PACKAGE_STALE: existing package needs owner attention')
      }
      assertPackArticlePackage(store, producer, asset, manifest, selection.accountTrackId)
      return asset
    }
    const producer = store.createTask({
      projectId, inputRefs: [selection.candidateAssetId], accountTrackId: selection.accountTrackId,
      taskType: 'general', agentRole: 'creative', title: manifest.title
    })
    return persistArticlePackage(store, dataDir, producer, manifest, asset => {
      store.recordActivity({
        projectId, accountTrackId: selection.accountTrackId, taskId: producer.id,
        actor: 'host', action: PACK_ARTICLE_ASSEMBLED, eventType: PACK_ARTICLE_ASSEMBLED, decision: 'allowed',
        reason: 'Assembled the owner-accepted Pack output for separate package review',
        after: { selection, proof, assetId: asset.id, version: asset.versionNo, fileHash: asset.sha256 }
      })
    })
  })
}
