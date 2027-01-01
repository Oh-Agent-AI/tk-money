import { createHash, randomUUID } from 'node:crypto'
import type {
  ArticleCandidateManifest,
  ExecuteControlledPublishInput,
  ExternalEffectOperation,
  PublishRecord,
  ReconcilePublishOperationInput
} from '../../shared/contracts'
import { getPackArticleAssembly, PACK_ARTICLE_ASSEMBLED } from '../acceptance/pack-article-evidence'
import { isArticlePackage, readContentPackage } from '../acceptance/content-package'
import { evaluateDependency } from '../bot/dependency-gate'
import { getPublishTarget } from './publish-targets'
import { assertPackageApprovalCurrent, assertPublishAccount } from '../db/publish-binding'
import { rowToApproval, rowToPublishRecord } from '../db/rows'
import { getTaskUnresolvedStopBlockReason, stopBlockTaskGateMessage } from '../db/stop-block-guard'
import { newId, nowIso, withTransaction, computeCopyHash, type SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { declaresWorkflowExecution, workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { syncObligationsForTask } from '../db/manager-obligations'
import { readPublishCredential } from './credential-store'
import { createFetchPublisherHttp } from './fetch-http'
import { requirePublisher } from './publisher-registry'
import type { PublisherHttp, PublisherIntent, PublisherReceipt } from './publisher-registry'
import { siteNamespace } from './site-url'
import './discourse-adapter'

const LEASE_MS = 90_000

export interface ExternalEffectDeps {
  dataDir: string
  http?: PublisherHttp
  readCredential?: (credentialRef: string) => string | null
  now?: () => Date
  leaseOwner?: string
}

function hashRequest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function buildOperationKey(input: {
  projectId: string
  taskId: string
  accountTrackId: string
  artifactId: string
  version: number
  contentHash: string
  connectorId: string
  siteId: string
  categoryId: string
  action: string
}): string {
  return createHash('sha256').update([
    input.projectId,
    input.taskId,
    input.accountTrackId,
    input.artifactId,
    String(input.version),
    input.contentHash,
    input.connectorId,
    input.siteId,
    input.categoryId,
    input.action
  ].join('|')).digest('hex')
}

function rowToOperation(row: SqlRow): ExternalEffectOperation {
  return {
    id: String(row.id),
    operationKey: String(row.operation_key),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    accountTrackId: String(row.account_track_id),
    artifactId: String(row.artifact_id),
    artifactVersion: Number(row.artifact_version),
    contentHash: String(row.content_hash),
    connectorId: String(row.connector_id),
    siteId: String(row.site_id),
    categoryId: String(row.category_id),
    action: String(row.action),
    requestHash: String(row.request_hash),
    attempt: Number(row.attempt),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    status: String(row.status),
    receiptJson: row.receipt_json == null ? null : String(row.receipt_json),
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function listExternalEffectOperations(store: AdeStore, taskId: string): ExternalEffectOperation[] {
  const rows = store.db.prepare(
    `SELECT * FROM external_effect_operations WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`
  ).all(taskId) as SqlRow[]
  return rows.map(rowToOperation)
}

function getOperation(store: AdeStore, operationKey: string): ExternalEffectOperation | null {
  const row = store.db.prepare(
    'SELECT * FROM external_effect_operations WHERE operation_key = ?'
  ).get(operationKey) as SqlRow | undefined
  return row ? rowToOperation(row) : null
}

function assertHostActor(actor: string | undefined, action: string): void {
  const value = (actor ?? 'user').trim() || 'user'
  if (value !== 'user' && value !== 'host') {
    throw new Error(`${action}只允许宿主或用户发起，Agent 不能直接执行外部写入`)
  }
}

function loadPublishContext(store: AdeStore, taskId: string) {
  const task = store.getTask(taskId)
  if (!task) throw new Error(`Task not found: ${taskId}`)
  if (task.taskType !== 'publish') throw new Error('只有发布任务可以执行受控发布')
  const stop = getTaskUnresolvedStopBlockReason(store, task)
  if (stop) throw new Error(stopBlockTaskGateMessage('受控发布', stop))
  if (!task.accountTrackId) throw new Error('发布任务未绑定账号')
  const account = store.getAccountTrack(task.accountTrackId)
  if (!account) throw new Error(`AccountTrack not found: ${task.accountTrackId}`)
  assertPublishAccount(task, account)
  if (account.platform !== 'discourse') {
    throw new Error('受控 API 发布当前仅支持 Discourse；其他平台继续走人工登记')
  }
  const target = getPublishTarget(store, account.id)
  if (!target) throw new Error('尚未配置 Discourse 发布目标')
  if (target.autoPublishEnabled || target.mode === 'auto_publish') {
    throw new Error('auto_publish 默认关闭')
  }
  if (target.mode === 'target_review') {
    throw new Error('target_review 当前 unavailable')
  }
  if (target.mode !== 'review_then_publish') {
    throw new Error(`当前策略 ${target.mode} 不允许自动公开发布`)
  }
  if (!task.targetArtifactId) throw new Error('发布任务没有绑定目标产物')
  const asset = store.getAsset(task.targetArtifactId)
  if (!asset) throw new Error('目标产物不存在')
  const manifest = readContentPackage(asset)
  if (!isArticlePackage(manifest)) throw new Error('Discourse 发布须绑定已验收的文章包')
  const dependency = evaluateDependency(store, task)
  if (!dependency.satisfied) {
    throw new Error(`受控发布失败：${dependency.detail ?? dependency.blockedReason ?? '等待上游任务完成'}`)
  }
  if (declaresWorkflowExecution(store, task)) {
    const workflowReason = workflowAcceptanceRejectionReason(store, task)
    if (workflowReason) throw new Error(`受控发布失败：${workflowReason}`)
  }
  const approvedRows = store.db.prepare(
    `SELECT * FROM approvals
     WHERE task_id = ? AND kind = 'publish_confirm' AND status = 'approved'
     ORDER BY resolved_at DESC, created_at DESC, rowid DESC`
  ).all(task.id) as SqlRow[]
  const currentCopyHash = computeCopyHash(task.publishCopy)
  const validApproval = approvedRows.map(rowToApproval).find((approval) =>
    approval.accountTrackId === account.id &&
    approval.artifactId === asset.id &&
    approval.copyHash === currentCopyHash
  )
  if (!validApproval) {
    throw new Error('缺少与当前账号、文章版本一致的有效发布审批')
  }
  assertPackageApprovalCurrent(store, validApproval, task)
  let approvalPayload: { publishTarget?: { categoryId?: string; siteUrl?: string; siteId?: string } | null } = {}
  try {
    approvalPayload = JSON.parse(validApproval.payloadJson ?? '{}') as typeof approvalPayload
  } catch {
    approvalPayload = {}
  }
  if (!approvalPayload.publishTarget) {
    throw new Error('发布审批未绑定目标站点与类目，请重新发起审批')
  }
  return { task, account, target, asset, article: manifest, approval: validApproval }
}

function claimOperation(
  store: AdeStore,
  input: {
    operationKey: string
    projectId: string
    taskId: string
    accountTrackId: string
    artifactId: string
    artifactVersion: number
    packCandidateId?: string
    contentHash: string
    connectorId: string
    siteId: string
    categoryId: string
    requestHash: string
    leaseOwner: string
    now: Date
  }
): ExternalEffectOperation {
  return withTransaction(store, () => {
    const existingPackOperations = input.packCandidateId ? store.db.prepare(
      `SELECT op.* FROM external_effect_operations op
        JOIN audit_logs a ON a.project_id = op.project_id AND a.action = ? AND a.actor = 'host'
         AND json_extract(a.after_json, '$.assetId') = op.artifact_id
       WHERE op.project_id = ? AND op.task_id <> ? AND op.connector_id = ? AND op.site_id = ?
         AND op.category_id = ? AND json_extract(a.after_json, '$.selection.candidateAssetId') = ?`
    ).all(PACK_ARTICLE_ASSEMBLED, input.projectId, input.taskId, input.connectorId, input.siteId,
      input.categoryId, input.packCandidateId).map(rowToOperation) : []
    const outstanding = [...listExternalEffectOperations(store, input.taskId), ...existingPackOperations].some((op) =>
      requiresReconciliation(op) || (op.status === 'claimed' && leaseIsLive(op, input.now)))
    if (outstanding) throw new Error('存在尚未结算或已完成的发布操作，请先对账')
    const existing = getOperation(store, input.operationKey)
    const nowIsoValue = input.now.toISOString()
    const leaseExpires = new Date(input.now.getTime() + LEASE_MS).toISOString()
    if (!existing) {
      store.db.prepare(
        `INSERT INTO external_effect_operations (
          id, operation_key, project_id, task_id, account_track_id, artifact_id,
          artifact_version, content_hash, connector_id, site_id, category_id, action,
          request_hash, attempt, lease_owner, lease_expires_at, status, receipt_json,
          last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'publish', ?, 1, ?, ?, 'claimed', NULL, NULL, ?, ?)`
      ).run(
        newId('eop'),
        input.operationKey,
        input.projectId,
        input.taskId,
        input.accountTrackId,
        input.artifactId,
        input.artifactVersion,
        input.contentHash,
        input.connectorId,
        input.siteId,
        input.categoryId,
        input.requestHash,
        input.leaseOwner,
        leaseExpires,
        nowIsoValue,
        nowIsoValue
      )
      return getOperation(store, input.operationKey)!
    }
    if (existing.requestHash !== input.requestHash) {
      throw new Error('同一操作键的请求哈希已变化，拒绝覆盖')
    }
    if (existing.status === 'failed_before_effect' || existing.status === 'claimed') {
      store.db.prepare(
        `UPDATE external_effect_operations
         SET lease_owner = ?, lease_expires_at = ?, attempt = attempt + 1,
             status = 'claimed', last_error = NULL, updated_at = ?
         WHERE operation_key = ?`
      ).run(input.leaseOwner, leaseExpires, nowIsoValue, input.operationKey)
      return getOperation(store, input.operationKey)!
    }
    throw new Error(`操作 ${input.operationKey} 当前状态 ${existing.status}，不能再次发布`)
  })
}

function updateOperation(
  store: AdeStore,
  operationKey: string,
  patch: { status: string; receipt?: PublisherReceipt | null; lastError?: string | null }
): void {
  store.db.prepare(
    `UPDATE external_effect_operations
     SET status = ?, receipt_json = COALESCE(?, receipt_json), last_error = ?, updated_at = ?
     WHERE operation_key = ?`
  ).run(
    patch.status,
    patch.receipt ? JSON.stringify(patch.receipt) : null,
    patch.lastError ?? null,
    nowIso(),
    operationKey
  )
}

function settlePublished(
  store: AdeStore,
  input: {
    taskId: string
    accountTrackId: string
    artifactId: string
    artifactVersion: number
    contentHash: string
    platform: string
    topicId: string
    postId: string
    url: string
    operationKey: string
    connectorId: string
    siteNamespace: string
    actor: string
  }
): PublishRecord {
  return withTransaction(store, () => {
    const existing = store.db.prepare(
      `SELECT * FROM publish_records
       WHERE connector_id = ? AND site_namespace = ? AND platform_content_id = ?`
    ).get(input.connectorId, input.siteNamespace, input.topicId) as SqlRow | undefined
    if (existing) {
      if (String(existing.task_id) !== input.taskId || existing.operation_key !== input.operationKey) {
        throw new Error('该站点主题已登记到其他任务')
      }
      return rowToPublishRecord(existing)
    }
    const now = nowIso()
    const recordId = newId('pub')
    store.db.prepare(
      `INSERT INTO publish_records (
        id, project_id, task_id, account_track_id, artifact_id,
        platform, platform_content_id, published_url, source,
        registered_by, published_at, created_at, manual_receipt_json,
        connector_id, site_namespace, post_id, operation_key, outcome,
        artifact_version, content_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'platform_api', ?, ?, ?, NULL, ?, ?, ?, ?, 'published', ?, ?)`
    ).run(
      recordId,
      store.getTask(input.taskId)!.projectId,
      input.taskId,
      input.accountTrackId,
      input.artifactId,
      input.platform,
      input.topicId,
      input.url,
      input.actor,
      now,
      now,
      input.connectorId,
      input.siteNamespace,
      input.postId,
      input.operationKey,
      input.artifactVersion,
      input.contentHash
    )
    store.db.prepare(
      `UPDATE tasks
       SET status = 'done', blocked_reason = NULL, completed_at = ?, output_summary = ?, updated_at = ?
       WHERE id = ?`
    ).run(now, `已验证发布：${input.topicId} (${input.url})`, now, input.taskId)
    const task = store.getTask(input.taskId)!
    syncObligationsForTask(store, task.projectId, task.id)
    store.recordActivity({
      projectId: task.projectId,
      accountTrackId: input.accountTrackId,
      taskId: task.id,
      actor: input.actor,
      action: 'publish.controlled_settled',
      eventType: 'publish_controlled_settled',
      decision: 'allowed',
      reason: `受控发布已验证：topic ${input.topicId} post ${input.postId}`,
      after: { status: 'done', topicId: input.topicId, postId: input.postId, url: input.url }
    })
    return rowToPublishRecord(store.db.prepare('SELECT * FROM publish_records WHERE id = ?').get(recordId) as SqlRow)
  })
}

function intentFrom(ctx: ReturnType<typeof loadPublishContext>, operationKey: string): PublisherIntent {
  return {
    operationKey,
    title: ctx.article.title,
    bodyMarkdown: ctx.article.bodyMarkdown,
    categoryId: ctx.target.categoryId,
    tags: ctx.article.tags,
    article: ctx.article as ArticleCandidateManifest,
    target: ctx.target
  }
}

function readReceipt(operation: ExternalEffectOperation): PublisherReceipt | undefined {
  return operation.receiptJson ? JSON.parse(operation.receiptJson) as PublisherReceipt : undefined
}

function requiresReconciliation(operation: ExternalEffectOperation): boolean {
  // Older builds also called an empty search a failed_before_effect, without a POST receipt.
  if (operation.status === 'failed_before_effect') {
    return !/^HTTP (400|401|403|404|422)$/.test(readReceipt(operation)?.transportRef ?? '')
  }
  return operation.status !== 'claimed'
}

function leaseIsLive(operation: ExternalEffectOperation, now: Date): boolean {
  return Boolean(operation.leaseExpiresAt && Date.parse(operation.leaseExpiresAt) > now.getTime())
}

type PublishContext = ReturnType<typeof loadPublishContext>

function requestIdentity(ctx: PublishContext) {
  return {
    title: ctx.article.title,
    body: ctx.article.bodyMarkdown,
    categoryId: ctx.target.categoryId,
    siteUrl: ctx.target.siteUrl,
    contentHash: ctx.article.contentHash
  }
}

function requestHash(ctx: PublishContext): string {
  return hashRequest({
    ...requestIdentity(ctx),
    apiUsername: ctx.target.apiUsername,
    connectorVersion: ctx.target.connectorVersion
  })
}

function assertOperationMatches(ctx: PublishContext, operation: ExternalEffectOperation): void {
  if (ctx.account.id !== operation.accountTrackId || ctx.asset.id !== operation.artifactId ||
      ctx.asset.versionNo !== operation.artifactVersion || ctx.article.contentHash !== operation.contentHash ||
      ctx.target.connectorId !== operation.connectorId || ctx.target.siteId !== operation.siteId ||
      ctx.target.categoryId !== operation.categoryId ||
      (operation.requestHash !== requestHash(ctx) && operation.requestHash !== hashRequest(requestIdentity(ctx)))) {
    throw new Error('当前任务或目标与原发布操作不一致，无法自动对账')
  }
}

function assertContextUnchanged(store: AdeStore, ctx: PublishContext): void {
  const current = loadPublishContext(store, ctx.task.id)
  if (current.approval.id !== ctx.approval.id || requestHash(current) !== requestHash(ctx)) {
    throw new Error('等待期间发布审批或目标已变更')
  }
}

function findRecord(store: AdeStore, operationKey: string): PublishRecord | null {
  const row = store.db.prepare('SELECT * FROM publish_records WHERE operation_key = ?')
    .get(operationKey) as SqlRow | undefined
  return row ? rowToPublishRecord(row) : null
}

function finishPublish(
  store: AdeStore,
  ctx: PublishContext,
  operationKey: string,
  receipt: PublisherReceipt,
  actor: string,
  readOnly: boolean
): { operation: ExternalEffectOperation; record: PublishRecord | null } {
  const existing = findRecord(store, operationKey)
  if (existing) return { operation: getOperation(store, operationKey)!, record: existing }
  const { externalId, postId, canonicalUrl } = receipt
  if (receipt.outcome === 'published' && externalId && postId && canonicalUrl) {
    // Keep the remote receipt durable before entering local settlement so it can be replayed.
    updateOperation(store, operationKey, { status: 'unknown', receipt })
    return withTransaction(store, () => {
      assertContextUnchanged(store, ctx)
      const record = settlePublished(store, {
        taskId: ctx.task.id,
        accountTrackId: ctx.account.id,
        artifactId: ctx.asset.id,
        artifactVersion: ctx.asset.versionNo,
        contentHash: ctx.article.contentHash,
        platform: ctx.account.platform,
        topicId: externalId,
        postId,
        url: canonicalUrl,
        operationKey,
        connectorId: ctx.target.connectorId,
        siteNamespace: siteNamespace(ctx.target.siteId, ctx.target.siteUrl),
        actor
      })
      updateOperation(store, operationKey, { status: 'published', receipt })
      return { operation: getOperation(store, operationKey)!, record }
    })
  }

  const status = !readOnly && receipt.outcome === 'failed_before_effect' ? 'failed_before_effect'
    : receipt.outcome === 'submitted' ? 'submitted' : 'unknown'
  updateOperation(store, operationKey, { status, receipt, lastError: receipt.detail ?? receipt.outcome })
  store.recordActivity({
    projectId: ctx.task.projectId, accountTrackId: ctx.account.id, taskId: ctx.task.id,
    actor, action: 'publish.controlled_unsettled', eventType: 'publish_controlled_unsettled',
    decision: 'blocked', reason: receipt.detail ?? receipt.outcome
  })
  return { operation: getOperation(store, operationKey)!, record: null }
}

export async function executeControlledPublish(
  store: AdeStore,
  deps: ExternalEffectDeps,
  input: ExecuteControlledPublishInput
): Promise<{ operation: ExternalEffectOperation; record: PublishRecord | null }> {
  assertHostActor(input.actor, '受控发布')
  const existingTask = store.getTask(input.taskId)
  if (existingTask?.status === 'done') {
    const existingRecord = store.db.prepare(
      `SELECT * FROM publish_records WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`
    ).get(existingTask.id) as SqlRow | undefined
    const existingOp = existingRecord?.operation_key
      ? getOperation(store, String(existingRecord.operation_key))
      : null
    if (existingRecord && existingOp) {
      return { operation: existingOp, record: rowToPublishRecord(existingRecord) }
    }
    throw new Error('发布任务已结束，请核对已有发布记录')
  }

  const ctx = loadPublishContext(store, input.taskId)
  if (input.actor === 'host' && !ctx.target.dispatchAfterApproval) throw new Error('审批后宿主自动执行未开启')
  const adapter = requirePublisher(ctx.target.connectorId, ctx.target.connectorVersion)
  const validation = await adapter.validateTarget(ctx.target)
  if (!validation.ok) throw new Error(validation.reason ?? '目标校验失败')
  assertContextUnchanged(store, ctx)
  if (input.actor === 'host' && !getPublishTarget(store, ctx.account.id)?.dispatchAfterApproval) throw new Error('审批后宿主自动执行已关闭')
  const operationKey = buildOperationKey({
    projectId: ctx.task.projectId,
    taskId: ctx.task.id,
    accountTrackId: ctx.account.id,
    artifactId: ctx.asset.id,
    version: ctx.asset.versionNo,
    contentHash: ctx.article.contentHash,
    connectorId: ctx.target.connectorId,
    siteId: ctx.target.siteId,
    categoryId: ctx.target.categoryId,
    action: 'publish'
  })
  const credential = (deps.readCredential ?? ((ref: string) => readPublishCredential(deps.dataDir, ref)))(ctx.target.credentialRef)
  if (!credential) throw new Error('缺少服务端发布凭据，已拒绝外部调用')
  claimOperation(store, {
    operationKey,
    projectId: ctx.task.projectId,
    taskId: ctx.task.id,
    accountTrackId: ctx.account.id,
    artifactId: ctx.asset.id,
    artifactVersion: ctx.asset.versionNo,
    contentHash: ctx.article.contentHash,
    connectorId: ctx.target.connectorId,
    siteId: ctx.target.siteId,
    categoryId: ctx.target.categoryId,
    requestHash: requestHash(ctx),
    packCandidateId: ctx.asset.taskId
      ? getPackArticleAssembly(store, ctx.task.projectId, ctx.asset.taskId)?.selection.candidateAssetId
      : undefined,
    leaseOwner: deps.leaseOwner ?? `host-${randomUUID()}`,
    now: deps.now?.() ?? new Date()
  })
  updateOperation(store, operationKey, { status: 'publishing' })
  const http = deps.http ?? createFetchPublisherHttp()
  let receipt: PublisherReceipt
  try {
    receipt = await adapter.publish(intentFrom(ctx, operationKey), http, credential)
  } catch {
    receipt = { outcome: 'unknown', detail: '外部写入结果不明，须先对账' }
  }
  const result = finishPublish(store, ctx, operationKey, receipt, input.actor ?? 'user', false)
  if (result.operation.status === 'failed_before_effect') {
    throw new Error(receipt.detail ?? '发布请求被拒绝')
  }
  return result
}

export async function reconcilePublishOperation(
  store: AdeStore,
  deps: ExternalEffectDeps,
  input: ReconcilePublishOperationInput
): Promise<{ operation: ExternalEffectOperation; record: PublishRecord | null }> {
  assertHostActor(input.actor, '发布对账')
  const operation = getOperation(store, input.operationKey)
  if (!operation) throw new Error('找不到外部效果操作')
  const existing = findRecord(store, operation.operationKey)
  if (existing) return { operation, record: existing }
  if (!requiresReconciliation(operation)) throw new Error(`当前状态 ${operation.status} 不需要对账`)
  if (operation.status === 'publishing' && leaseIsLive(operation, deps.now?.() ?? new Date())) {
    throw new Error('发布仍在运行，请等待后再对账')
  }

  const ctx = loadPublishContext(store, operation.taskId)
  assertOperationMatches(ctx, operation)
  if (input.actor === 'host' && !ctx.target.dispatchAfterApproval) throw new Error('审批后宿主自动执行未开启')
  const adapter = requirePublisher(ctx.target.connectorId, ctx.target.connectorVersion)
  const credential = (deps.readCredential ?? ((ref: string) => readPublishCredential(deps.dataDir, ref)))(ctx.target.credentialRef)
  if (!credential) throw new Error('缺少服务端发布凭据，无法对账')
  const http = deps.http ?? createFetchPublisherHttp()
  const previous = readReceipt(operation)
  let receipt: PublisherReceipt
  try {
    receipt = await adapter.query(intentFrom(ctx, operation.operationKey), http, credential, previous)
  } catch {
    receipt = { outcome: 'unknown', externalId: previous?.externalId, detail: '对账读取失败，无法确认发布结果' }
  }
  return finishPublish(store, ctx, operation.operationKey, receipt, input.actor ?? 'user', true)
}
