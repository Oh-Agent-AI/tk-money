import type {
  ConfigurePublishTargetInput,
  PublishTargetConfig
} from '../../shared/contracts'
import { newId, nowIso, type SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { discourseCredentialRef } from './credential-store'
import { DISCOURSE_CONNECTOR_ID, DISCOURSE_CONNECTOR_VERSION } from './discourse-adapter'
import { normalizePublishSiteUrl } from './site-url'
import './discourse-adapter'

function rowToTarget(row: SqlRow): PublishTargetConfig {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    accountTrackId: String(row.account_track_id),
    connectorId: String(row.connector_id),
    connectorVersion: String(row.connector_version),
    siteId: String(row.site_id),
    siteUrl: String(row.site_url),
    categoryId: String(row.category_id),
    apiUsername: String(row.api_username),
    credentialRef: String(row.credential_ref),
    mode: String(row.mode) as PublishTargetConfig['mode'],
    autoPublishEnabled: Number(row.auto_publish_enabled) === 1,
    dispatchAfterApproval: Number(row.dispatch_after_approval) === 1,
    targetReviewCapability: String(row.target_review_capability) as PublishTargetConfig['targetReviewCapability'],
    policyVersion: String(row.policy_version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function getPublishTarget(store: AdeStore, accountTrackId: string): PublishTargetConfig | null {
  const row = store.db
    .prepare('SELECT * FROM publish_targets WHERE account_track_id = ?')
    .get(accountTrackId) as SqlRow | undefined
  return row ? rowToTarget(row) : null
}

export function configurePublishTarget(store: AdeStore, input: ConfigurePublishTargetInput): PublishTargetConfig {
  const account = store.getAccountTrack(input.accountTrackId)
  if (!account) throw new Error(`AccountTrack not found: ${input.accountTrackId}`)
  if (account.platform !== 'discourse') {
    throw new Error('当前仅 Discourse 账号可以配置受控发布目标')
  }
  const connectorId = input.connectorId.trim() || DISCOURSE_CONNECTOR_ID
  const connectorVersion = (input.connectorVersion ?? DISCOURSE_CONNECTOR_VERSION).trim()
  if (connectorId !== DISCOURSE_CONNECTOR_ID || connectorVersion !== DISCOURSE_CONNECTOR_VERSION) {
    throw new Error(`未登记的发布适配器 ${connectorId}@${connectorVersion}`)
  }
  const siteUrl = normalizePublishSiteUrl(input.siteUrl)
  const mode = input.mode ?? 'review_then_publish'
  if (mode === 'auto_publish') {
    throw new Error('auto_publish 默认关闭，不能在本阶段打开')
  }
  if (mode === 'target_review') {
    throw new Error('target_review 尚未通过真实待审验收，当前为 unavailable')
  }
  if (input.dispatchAfterApproval !== undefined && typeof input.dispatchAfterApproval !== 'boolean') {
    throw new Error('审批后自动执行开关必须为布尔值')
  }
  const dispatch = Number(input.dispatchAfterApproval === true)
  const now = nowIso()
  const existing = getPublishTarget(store, account.id)
  if (input.expectedPolicyVersion !== undefined && input.expectedPolicyVersion !== (existing?.policyVersion ?? null)) {
    throw new Error('发布目标配置已变更，请刷新后重新确认')
  }
  const credentialRef = discourseCredentialRef(account.id)
  if (existing) {
    store.db.prepare(
      `UPDATE publish_targets
       SET connector_id = ?, connector_version = ?, site_id = ?, site_url = ?, category_id = ?,
           api_username = ?, credential_ref = ?, mode = 'review_then_publish',
           auto_publish_enabled = 0, dispatch_after_approval = ?, target_review_capability = 'unavailable',
           policy_version = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      connectorId,
      connectorVersion,
      input.siteId.trim(),
      siteUrl,
      input.categoryId.trim(),
      input.apiUsername.trim(),
      credentialRef,
      dispatch,
      String(Number(existing.policyVersion || '1') + 1),
      now,
      existing.id
    )
  } else {
    store.db.prepare(
      `INSERT INTO publish_targets (
        id, project_id, account_track_id, connector_id, connector_version,
        site_id, site_url, category_id, api_username, credential_ref, mode,
        auto_publish_enabled, dispatch_after_approval, target_review_capability, policy_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review_then_publish', 0, ?, 'unavailable', '1', ?, ?)`
    ).run(
      newId('ptgt'),
      account.projectId,
      account.id,
      connectorId,
      connectorVersion,
      input.siteId.trim(),
      siteUrl,
      input.categoryId.trim(),
      input.apiUsername.trim(),
      credentialRef,
      dispatch,
      now,
      now
    )
  }
  store.recordActivity({
    projectId: account.projectId,
    accountTrackId: account.id,
    actor: 'user',
    action: 'publish.configure_target',
    eventType: 'publish_target_configured',
    decision: 'allowed',
    reason: `配置 Discourse 目标 ${input.siteId} / 类目 ${input.categoryId}`,
    metadata: { siteUrl, categoryId: input.categoryId, credentialRef, dispatchAfterApproval: dispatch === 1 }
  })
  return getPublishTarget(store, account.id)!
}
