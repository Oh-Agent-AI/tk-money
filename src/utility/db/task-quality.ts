import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import type { Asset, Task, TaskQualitySummaryView } from '../../shared/contracts'
import { selectCurrentCandidateAssets } from '../../shared/candidate-checks'
import {
  REVIEW_EVIDENCE_OUTPUT_KEY,
  REVIEW_REPORT_OUTPUT_KEY,
  REVIEW_REPORT_SCHEMA,
  type ReviewReportPayload,
  type ReviewVerdict
} from '../../shared/review-quality'
import { getLinkedAssetsRaw } from './assets'
import { fileSha256Sync } from '../acceptance/content-acceptance'
import { getTaskUnresolvedStopBlockReason } from './stop-block-guard'
import { isPathReadable, newId, nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { resolvePinnedFeatureMap } from '../verification/feature-map'
import { verifyFeatureMapReviewReport } from '../verification/evidence-manifest'
import { collectLearningCandidates } from '../memory/organization-learning'

export interface ReviewCandidateArtifact {
  artifactId: string
  versionNo: number
  sha256: string
}

export interface ReviewEvidenceBinding {
  reference: string
  artifactId: string
  versionNo: number
  sha256: string
}

export interface TaskReviewInstance {
  id: string
  projectId: string
  reviewTaskId: string
  targetTaskId: string
  candidateRef: string
  candidateKey: string
  targetRunId: string | null
  targetRevision: number
  candidateArtifactId: string
  candidateVersionNo: number
  artifacts: ReviewCandidateArtifact[]
  artifactsSha256: string
  attempt: number
  status: 'active' | 'superseded' | 'cancelled'
  reviewerRunId: string | null
  reviewerSessionId: string | null
  reportArtifactId: string | null
  reportSha256: string | null
  evidence: ReviewEvidenceBinding[] | null
  verdict: ReviewVerdict | null
  createdAt: string
  updatedAt: string
}

interface CandidateSnapshot {
  key: string
  ref: string
  targetRunId: string | null
  targetRevision: number
  candidateArtifactId: string
  candidateVersionNo: number
  artifacts: ReviewCandidateArtifact[]
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function candidateSnapshot(store: AdeStore, target: Task): CandidateSnapshot | null {
  if ((target.status !== 'review' && target.status !== 'done') || !target.targetArtifactId) return null
  const selected = selectCurrentCandidateAssets(
    target,
    getLinkedAssetsRaw(store, target.id, target.targetArtifactId),
    (runId) => store.getAgentRun(runId)
  )
  const targetAsset = selected.find((asset) => asset.id === target.targetArtifactId) ?? store.getAsset(target.targetArtifactId)
  if (!targetAsset || targetAsset.taskId !== target.id || targetAsset.projectId !== target.projectId) return null
  const workflow = store.db.prepare(`
    SELECT output.run_id, run.revision FROM workflow_item_outputs output
    JOIN workflow_runs run ON run.id = output.run_id
    WHERE output.asset_id = ? ORDER BY output.rowid DESC LIMIT 1
  `).get(targetAsset.id) as SqlRow | undefined
  const workflowAssets = workflow
    ? (store.db.prepare('SELECT asset_id FROM workflow_item_outputs WHERE run_id = ? AND asset_id IS NOT NULL ORDER BY rowid ASC')
        .all(String(workflow.run_id)) as SqlRow[])
        .map((row) => store.getAsset(String(row.asset_id)))
        .filter((asset): asset is Asset => Boolean(asset && asset.taskId === target.id && asset.projectId === target.projectId))
    : []
  const assets = workflowAssets.length > 0 ? workflowAssets : selected.length > 0 ? selected : [targetAsset]
  const artifacts = assets
    .map((asset: Asset) => ({ artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256 }))
    .sort((a, b) => a.artifactId.localeCompare(b.artifactId))
  const targetRunId = targetAsset.runId ?? (workflow ? String(workflow.run_id) : null) ?? assets.find((asset) => asset.runId)?.runId ?? null
  const identity = {
    targetTaskId: target.id,
    targetRunId,
    targetRevision: workflow ? Number(workflow.revision) : Math.max(...artifacts.map((asset) => asset.versionNo), targetAsset.versionNo),
    candidateArtifactId: targetAsset.id,
    candidateVersionNo: targetAsset.versionNo,
    artifacts
  }
  const key = digest(identity)
  return { ...identity, key, ref: `rcand_${key.slice(0, 32)}` }
}

function rowToInstance(row: SqlRow): TaskReviewInstance {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    reviewTaskId: String(row.review_task_id),
    targetTaskId: String(row.target_task_id),
    candidateRef: String(row.candidate_ref),
    candidateKey: String(row.candidate_key),
    targetRunId: row.target_run_id == null ? null : String(row.target_run_id),
    targetRevision: Number(row.target_revision),
    candidateArtifactId: String(row.candidate_artifact_id),
    candidateVersionNo: Number(row.candidate_version_no),
    artifacts: JSON.parse(String(row.artifacts_json)) as ReviewCandidateArtifact[],
    artifactsSha256: String(row.artifacts_sha256),
    attempt: Number(row.attempt),
    status: String(row.status) as TaskReviewInstance['status'],
    reviewerRunId: row.reviewer_run_id == null ? null : String(row.reviewer_run_id),
    reviewerSessionId: row.reviewer_session_id == null ? null : String(row.reviewer_session_id),
    reportArtifactId: row.report_artifact_id == null ? null : String(row.report_artifact_id),
    reportSha256: row.report_sha256 == null ? null : String(row.report_sha256),
    evidence: row.evidence_json == null ? null : JSON.parse(String(row.evidence_json)) as ReviewEvidenceBinding[],
    verdict: row.verdict == null ? null : String(row.verdict) as ReviewVerdict,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function listTaskReviewInstances(
  store: AdeStore,
  filter: { reviewTaskId?: string; targetTaskId?: string; activeOnly?: boolean } = {}
): TaskReviewInstance[] {
  const where: string[] = []
  const params: string[] = []
  if (filter.reviewTaskId) { where.push('review_task_id = ?'); params.push(filter.reviewTaskId) }
  if (filter.targetTaskId) { where.push('target_task_id = ?'); params.push(filter.targetTaskId) }
  if (filter.activeOnly) where.push("status = 'active'")
  const rows = store.db.prepare(`
    SELECT * FROM task_review_instances
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY attempt DESC, created_at DESC, rowid DESC
  `).all(...params) as SqlRow[]
  return rows.map(rowToInstance)
}

export function getTaskReviewInstance(store: AdeStore, instanceId: string): TaskReviewInstance | null {
  const row = store.db.prepare('SELECT * FROM task_review_instances WHERE id = ?').get(instanceId) as SqlRow | undefined
  return row ? rowToInstance(row) : null
}

export function reviewCandidateReference(store: AdeStore, targetTaskId: string): string | null {
  const target = store.getTask(targetTaskId)
  return target ? candidateSnapshot(store, target)?.ref ?? null : null
}

function reopenReviewerForCandidate(store: AdeStore, reviewTask: Task, now: string): void {
  if (reviewTask.status !== 'done' && reviewTask.status !== 'review') return
  store.db.prepare(`
    UPDATE tasks SET status = 'todo', target_artifact_id = NULL, completed_at = NULL,
      review_feedback = NULL, blocked_reason = NULL, updated_at = ?
    WHERE id = ?
  `).run(now, reviewTask.id)
  store.recordActivity({
    projectId: reviewTask.projectId,
    taskId: reviewTask.id,
    actor: 'host',
    action: 'task.quality_review_reopened',
    eventType: 'quality_review_reopened',
    decision: 'allowed',
    reason: '被检查任务产生了新候选，旧报告保留为历史，质检任务按原检查定义重新检查'
  })
}

/** Bind every declared review exactly once to the current complete candidate set. */
export function bindTaskReviewCandidates(
  store: AdeStore,
  targetTaskId: string,
  projectTasks?: readonly Task[]
): TaskReviewInstance[] {
  const target = store.getTask(targetTaskId)
  if (!target) return []
  const snapshot = candidateSnapshot(store, target)
  if (!snapshot) return []
  const reviewers = (projectTasks ?? store.listTasks(target.projectId)).filter((task) => task.reviewTarget?.targetTaskId === target.id)
  const bound: TaskReviewInstance[] = []
  for (const reviewer of reviewers) {
    const existing = listTaskReviewInstances(store, { reviewTaskId: reviewer.id })
    const latest = existing[0]
    if (latest?.status === 'active' && latest.candidateKey === snapshot.key) {
      bound.push(latest)
      continue
    }
    if (latest?.status === 'cancelled' && latest.candidateKey === snapshot.key) continue
    // 审查修正：候选换版要重开质检员时，若它停止未核实/在途未结算（REL-10），
    // 整个换版绑定先不做（旧实例保持原状），等停止阻断解除后随下一次绑定重开——
    // 否则会留下「实例已换绑、质检员仍 done」的半截状态，还会把停止中的任务改回可派工。
    // 只拦「重开会真的改状态」的质检员（done/review）；进行中的质检员沿用原行为。
    const reopenBlockReason =
      reviewer.status === 'done' || reviewer.status === 'review'
        ? getTaskUnresolvedStopBlockReason(store, reviewer)
        : null
    if (reopenBlockReason) {
      store.recordActivity({
        projectId: reviewer.projectId,
        taskId: reviewer.id,
        actor: 'host',
        action: 'task.quality_review_rebind_blocked',
        eventType: 'quality_review_rebind_blocked',
        decision: 'blocked',
        reason: reopenBlockReason
      })
      continue
    }
    const now = nowIso()
    store.db.prepare("UPDATE task_review_instances SET status = 'superseded', updated_at = ? WHERE review_task_id = ? AND status = 'active'")
      .run(now, reviewer.id)
    const attempt = Math.max(0, ...existing.map((instance) => instance.attempt)) + 1
    const id = newId('review')
    store.db.prepare(`
      INSERT INTO task_review_instances (
        id, project_id, review_task_id, target_task_id, candidate_ref, candidate_key,
        target_run_id, target_revision, candidate_artifact_id, candidate_version_no,
        artifacts_json, artifacts_sha256, attempt, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      id, target.projectId, reviewer.id, target.id, snapshot.ref, snapshot.key,
      snapshot.targetRunId, snapshot.targetRevision, snapshot.candidateArtifactId,
      snapshot.candidateVersionNo, JSON.stringify(snapshot.artifacts), digest(snapshot.artifacts),
      attempt, now, now
    )
    reopenReviewerForCandidate(store, reviewer, now)
    bound.push(getTaskReviewInstance(store, id)!)
  }
  return bound
}

export function reviewCandidateBlockReason(
  store: AdeStore,
  reviewTask: Task,
  projectTasks?: readonly Task[],
  options: { bind?: boolean } = {}
): string | null {
  const review = reviewTask.reviewTarget
  if (!review) return null
  const target = review.targetTaskId ? store.getTask(review.targetTaskId) : null
  if (!target || target.projectId !== reviewTask.projectId) return '质检目标不存在或不属于当前项目'
  if (target.status === 'cancelled') return '质检目标已取消，不能继续读取或派发检查'
  if (target.status === 'done' && review.required) return 'REVIEW_TARGET_STALE：目标已签收，必需质检不能追溯追加'
  if (target.status !== 'review' && target.status !== 'done') return `等待候选：目标「${target.title}」当前状态为 ${target.status}`
  const snapshot = candidateSnapshot(store, target)
  const active = listTaskReviewInstances(store, { reviewTaskId: reviewTask.id, activeOnly: true })
    .find((instance) => instance.candidateKey === snapshot?.key)
  if (!active) {
    const latest = listTaskReviewInstances(store, { reviewTaskId: reviewTask.id })[0]
    if (latest?.status === 'cancelled' && latest.candidateKey === snapshot?.key) {
      return 'INPUT_SHARE_DENIED：当前候选的质检读取授权已撤销，需要人工重新授权'
    }
    return options.bind === false ? '等待绑定：当前候选缺少有效质检实例' : '等待重新绑定：当前候选缺少有效质检实例'
  }
  const currentRef = reviewCandidateReference(store, target.id)
  if (currentRef !== active.candidateRef) return 'REVIEW_TARGET_STALE：目标候选已换版，请按新实例检查'
  if (review.featureMap) {
    const pinned = resolvePinnedFeatureMap(store, reviewTask.projectId, review.featureMap, review.checkIds)
    if (!pinned.ok) return `REVIEW_TARGET_STALE：${pinned.reason}`
  }
  return null
}

export function activeReviewInstanceForRun(store: AdeStore, reviewTaskId: string, runId: string): TaskReviewInstance | null {
  return listTaskReviewInstances(store, { reviewTaskId, activeOnly: true })
    .find((instance) => instance.reviewerRunId === runId) ?? null
}


interface TrustedRunIdentity {
  kind: 'session' | 'worker_scope'
  id: string
  workspaceDir: string | null
}

function trustedRunIdentity(store: AdeStore, runId: string): TrustedRunIdentity | null {
  const sessionLink = store.getAgentSessionRunLink(runId)
  if (sessionLink) {
    const session = store.getAgentSession(sessionLink.sessionId)
    if (!session || session.status === 'failed' || !session.nativeSessionId?.trim()) return null
    return {
      kind: 'session',
      id: `${session.runtimeId}:${session.nativeSessionId.trim()}`,
      workspaceDir: session.workDir
    }
  }
  const scope = store.db.prepare(`
    SELECT * FROM collab_worker_scopes WHERE run_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(runId) as SqlRow | undefined
  if (!scope || !['active', 'completed'].includes(String(scope.status))) return null
  return {
    kind: 'worker_scope',
    id: String(scope.worker_id),
    workspaceDir: String(scope.workspace_dir)
  }
}

function independentIdentityReason(
  store: AdeStore,
  instance: TaskReviewInstance,
  reviewer: Task
): string | null {
  if (!reviewer.reviewTarget?.independentReviewer) return null
  if (!instance.targetRunId || !instance.reviewerRunId || instance.targetRunId === instance.reviewerRunId) {
    return 'REVIEWER_NOT_INDEPENDENT：缺少可验证且不同的生产/质检 Run'
  }
  const producerRun = store.getAgentRun(instance.targetRunId)
  const reviewerRun = store.getAgentRun(instance.reviewerRunId)
  const target = store.getTask(instance.targetTaskId)
  if (!target || !producerRun || !reviewerRun || producerRun.taskId !== target.id || reviewerRun.taskId !== reviewer.id ||
      producerRun.projectId !== reviewer.projectId || reviewerRun.projectId !== reviewer.projectId) {
    return 'REVIEWER_NOT_INDEPENDENT：生产或质检 Run 的归属无法核实'
  }
  const producer = trustedRunIdentity(store, producerRun.id)
  const checker = trustedRunIdentity(store, reviewerRun.id)
  if (!producer || !checker || producer.kind !== checker.kind || producer.id === checker.id ||
      (producer.kind === 'worker_scope' && producer.workspaceDir === checker.workspaceDir)) {
    return 'REVIEWER_NOT_INDEPENDENT：需要双方独立原生 Session，或不同 workerId/工作区且授权有效的 WorkerScope；不同 Run ID 不足以证明独立性'
  }
  return null
}

export function bindTaskReviewExecution(
  store: AdeStore,
  input: { reviewTaskId: string; runId: string }
): TaskReviewInstance | null {
  const reviewer = store.getTask(input.reviewTaskId)
  if (!reviewer?.reviewTarget) return null
  const run = store.getAgentRun(input.runId)
  if (!run || run.taskId !== reviewer.id || run.projectId !== reviewer.projectId) {
    throw new Error('REVIEWER_IDENTITY_INVALID：质检 Run 与质检任务归属不一致')
  }
  const block = reviewCandidateBlockReason(store, reviewer)
  if (block) throw new Error(block)
  let instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
  if (!instance) throw new Error('REVIEW_TARGET_STALE：没有可执行的当前质检实例')
  const reviewerSession = store.getAgentSessionRunLink(run.id)
  const producerIdentity = instance.targetRunId ? trustedRunIdentity(store, instance.targetRunId) : null
  const reviewerIdentity = trustedRunIdentity(store, run.id)
  const pendingNativeSession = reviewer.execution?.runtimeMode === 'native_session' &&
    !reviewerIdentity && producerIdentity?.kind === 'session'
  // The ordinary executor creates its WorkerScope after the atomic Run claim.
  // Only the host Playwright route may defer this identity check to that point.
  const binding = reviewer.reviewTarget.featureMap
  const pinnedHostReview = binding && reviewer.execution?.runtimeMode === 'workspace' &&
    !reviewerIdentity && producerIdentity?.kind === 'worker_scope'
    ? resolvePinnedFeatureMap(store, reviewer.projectId, binding, reviewer.reviewTarget.checkIds)
    : null
  const pendingHostScope = pinnedHostReview?.ok &&
    pinnedHostReview.matchedChecks.some((check) => check.runner === 'playwright_loopback')
  const identityReason = pendingNativeSession || pendingHostScope ? null : independentIdentityReason(store, {
    ...instance,
    reviewerRunId: run.id,
    reviewerSessionId: reviewerSession?.sessionId ?? null
  }, reviewer)
  if (identityReason) throw new Error(identityReason)
  if (instance.reviewerRunId && instance.reviewerRunId !== run.id) {
    const previous = store.getAgentRun(instance.reviewerRunId)
    if (!previous || previous.status === 'running') {
      throw new Error('REVIEWER_IDENTITY_INVALID：当前质检实例已有进行中的 Run，禁止重复派工')
    }
    const now = nowIso()
    store.db.prepare("UPDATE task_review_instances SET status = 'superseded', updated_at = ? WHERE id = ?")
      .run(now, instance.id)
    const retryId = newId('review')
    store.db.prepare(`
      INSERT INTO task_review_instances (
        id, project_id, review_task_id, target_task_id, candidate_ref, candidate_key,
        target_run_id, target_revision, candidate_artifact_id, candidate_version_no,
        artifacts_json, artifacts_sha256, attempt, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      retryId, instance.projectId, instance.reviewTaskId, instance.targetTaskId,
      instance.candidateRef, instance.candidateKey, instance.targetRunId, instance.targetRevision,
      instance.candidateArtifactId, instance.candidateVersionNo, JSON.stringify(instance.artifacts),
      instance.artifactsSha256, instance.attempt + 1, now, now
    )
    instance = getTaskReviewInstance(store, retryId)!
  }
  if (instance.targetRunId === run.id) throw new Error('REVIEWER_NOT_INDEPENDENT：生产 Run 不能检查自己的候选')
  store.db.prepare('UPDATE task_review_instances SET reviewer_run_id = ?, reviewer_session_id = ?, updated_at = ? WHERE id = ?')
    .run(run.id, reviewerSession?.sessionId ?? null, nowIso(), instance.id)
  return getTaskReviewInstance(store, instance.id)
}

export function assertTaskReviewSessionIndependent(store: AdeStore, runId: string, sessionId: string): void {
  const bound = listTaskReviewInstances(store).find((item) => item.reviewerRunId === runId)
  if (!bound) return
  const reviewer = store.getTask(bound.reviewTaskId)!
  if (!reviewer.reviewTarget) return
  if (bound.status !== 'active') throw new Error('INPUT_SHARE_DENIED：候选读取授权已撤销，停止本次质检派发')
  const instance = bound
  const identityReason = independentIdentityReason(store, { ...instance, reviewerSessionId: sessionId }, reviewer)
  if (identityReason) throw new Error(identityReason)
  const currentRef = reviewCandidateReference(store, instance.targetTaskId)
  if (currentRef !== instance.candidateRef) throw new Error('REVIEW_TARGET_STALE：候选已换版，停止本次质检派发')
  if (reviewer.reviewTarget.featureMap) {
    const pinned = resolvePinnedFeatureMap(
      store,
      reviewer.projectId,
      reviewer.reviewTarget.featureMap,
      reviewer.reviewTarget.checkIds
    )
    if (!pinned.ok) throw new Error(`REVIEW_TARGET_STALE：${pinned.reason}`)
  }
  store.db.prepare('UPDATE task_review_instances SET reviewer_session_id = ?, updated_at = ? WHERE id = ?')
    .run(sessionId, nowIso(), instance.id)
}

export function reviewInputAssets(store: AdeStore, reviewTaskId: string): Asset[] {
  const instance = listTaskReviewInstances(store, { reviewTaskId, activeOnly: true })[0]
  if (!instance?.reviewerRunId) return []
  const assets: Asset[] = []
  for (const item of instance.artifacts) {
    assertReviewCandidateReadAllowed(store, reviewTaskId, item.artifactId)
    const asset = store.getAsset(item.artifactId)
    if (asset) assets.push(asset)
  }
  return assets
}

/** Read-only fence for host browser verification on the already bound D5 run. */
export function assertCurrentHostReviewCandidate(
  store: AdeStore,
  reviewer: Task,
  runId: string
): TaskReviewInstance {
  const instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
  const target = instance && store.getTask(instance.targetTaskId)
  if (!instance || instance.reviewerRunId !== runId || !target ||
      instance.projectId !== reviewer.projectId || target.projectId !== reviewer.projectId ||
      instance.targetTaskId !== reviewer.reviewTarget?.targetTaskId ||
      (store.getAgentSessionRunLink(runId)?.sessionId ?? null) !== instance.reviewerSessionId ||
      target.accountTrackId !== reviewer.accountTrackId ||
      digest(instance.artifacts) !== instance.artifactsSha256 ||
      reviewCandidateReference(store, target.id) !== instance.candidateRef) {
    throw new Error('REVIEW_TARGET_STALE：宿主验证需要当前项目、账号和运行绑定的候选')
  }
  if (reviewer.reviewTarget?.independentReviewer !== true) {
    throw new Error('REVIEWER_NOT_INDEPENDENT：宿主验证需要独立质检')
  }
  const identityReason = independentIdentityReason(store, instance, reviewer)
  if (identityReason) throw new Error(identityReason)
  for (const frozen of instance.artifacts) {
    const asset = store.getAsset(frozen.artifactId)
    if (!asset || asset.taskId !== target.id || asset.projectId !== instance.projectId ||
        asset.versionNo !== frozen.versionNo || asset.sha256 !== frozen.sha256) {
      throw new Error('REVIEW_TARGET_STALE：候选内容或归属已变化')
    }
    const reason = assetFileIntegrityReason(asset, frozen.sha256, '被检查候选')
    if (reason) throw new Error(`REVIEW_TARGET_STALE：${reason}`)
  }
  return instance
}

export function assertReviewCandidateReadAllowed(store: AdeStore, reviewTaskId: string, artifactId: string): void {
  const instance = listTaskReviewInstances(store, { reviewTaskId, activeOnly: true })[0]
  if (!instance || !instance.artifacts.some((item) => item.artifactId === artifactId)) {
    throw new Error('INPUT_SHARE_DENIED：该产物不在当前质检实例的只读候选清单中')
  }
  if (reviewCandidateReference(store, instance.targetTaskId) !== instance.candidateRef) {
    throw new Error('REVIEW_TARGET_STALE：目标已换版，旧候选读取授权已失效')
  }
  const asset = store.getAsset(artifactId)
  const frozen = instance.artifacts.find((item) => item.artifactId === artifactId)!
  if (!asset || asset.taskId !== instance.targetTaskId || asset.projectId !== instance.projectId ||
      asset.versionNo !== frozen.versionNo || asset.sha256 !== frozen.sha256) {
    throw new Error('REVIEW_TARGET_STALE：候选内容或归属已变化，旧读取授权已失效')
  }
}

export function revokeTaskReviewCandidateAccess(store: AdeStore, instanceId: string): void {
  store.db.prepare("UPDATE task_review_instances SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'active'")
    .run(nowIso(), instanceId)
}

function assetFileIntegrityReason(asset: Asset, expectedSha256: string, label: string): string | null {
  if (!isPathReadable(asset.filePath)) return `${label} ${asset.id} 不存在或不可读`
  try {
    const actual = fileSha256Sync(asset.filePath)
    if (actual !== expectedSha256.trim().toLowerCase()) {
      return `${label} ${asset.id} 的实际内容摘要已变化（登记 ${expectedSha256}，当前 ${actual}）`
    }
    return null
  } catch (error) {
    return `${label} ${asset.id} 无法复核：${error instanceof Error ? error.message : String(error)}`
  }
}

function assetOutputKey(asset: Asset): string | null {
  try {
    const value = (JSON.parse(asset.metadataJson) as { outputKey?: unknown }).outputKey
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)])
  )
}

function parseReport(asset: Asset): ReviewReportPayload {
  try {
    const metadata = JSON.parse(asset.metadataJson) as { reviewReport?: unknown } & Record<string, unknown>
    const value = JSON.parse(readFileSync(asset.filePath, 'utf8')) as ReviewReportPayload
    if (!value || typeof value !== 'object' || value.schema !== REVIEW_REPORT_SCHEMA ||
        !['pass', 'changes_required', 'inconclusive'].includes(value.verdict) || !Array.isArray(value.checks)) {
      throw new Error('REVIEW_REPORT_INVALID：质检报告必须是 review-report/v1，并包含有效 verdict 与 checks')
    }
    if (metadata.reviewReport !== undefined &&
        JSON.stringify(canonicalValue(metadata.reviewReport)) !== JSON.stringify(canonicalValue(value))) {
      throw new Error('REVIEW_REPORT_INVALID：报告文件内容与登记元数据不一致')
    }
    return value
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('REVIEW_REPORT_')) throw error
    throw new Error(`REVIEW_REPORT_INVALID：报告不是合法 review-report/v1 JSON（${error instanceof Error ? error.message : String(error)}）`)
  }
}

function runOutputAssets(store: AdeStore, reviewer: Task, runId: string): Asset[] {
  return store.listTaskArtifacts(reviewer.id).filter((asset) => asset.runId === runId)
}

function reportEvidenceAsset(store: AdeStore, reviewer: Task, runId: string, reference: string): Asset | null {
  const direct = store.getAsset(reference)
  if (direct) return direct
  return runOutputAssets(store, reviewer, runId).find((asset) => assetOutputKey(asset) === reference) ?? null
}

function allowedEvidenceOutput(asset: Asset): boolean {
  return assetOutputKey(asset) === REVIEW_EVIDENCE_OUTPUT_KEY
}

export const MAX_REVIEW_EVIDENCE_TEXT_BYTES = 1024 * 1024

function assertEvidenceNotReportCopy(evidence: Asset, report: Asset): void {
  if (evidence.sha256.trim().toLowerCase() === report.sha256.trim().toLowerCase()) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：报告或报告副本不能作为检查证据')
  }
  if (!['document', 'text', 'structured_data'].includes(evidence.kind)) return
  let size: number
  try {
    size = statSync(evidence.filePath).size
  } catch {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：质检证据 ${evidence.id} 无法读取复核（文件缺失或无权限）`)
  }
  if (size > MAX_REVIEW_EVIDENCE_TEXT_BYTES) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_TOO_LARGE：文本质检证据 ${evidence.id} 为 ${size} 字节，超过 ${MAX_REVIEW_EVIDENCE_TEXT_BYTES} 字节验证上限`)
  }
  let raw: string
  try {
    raw = readFileSync(evidence.filePath, 'utf8')
  } catch {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：质检证据 ${evidence.id} 无法读取复核（文件缺失或无权限）`)
  }
  let parsed: { schema?: unknown } | null
  try {
    parsed = JSON.parse(raw) as { schema?: unknown }
  } catch {
    return
  }
  if (parsed?.schema === REVIEW_REPORT_SCHEMA) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：报告或报告副本不能作为检查证据')
  }
}

function validateTaskReviewReport(
  store: AdeStore,
  reviewer: Task,
  runId: string,
  report: Asset,
  frozen?: TaskReviewInstance,
  activeInstance?: TaskReviewInstance
): { payload: ReviewReportPayload; bindings: ReviewEvidenceBinding[]; reportSha256: string } {
  if (report.projectId !== reviewer.projectId || report.taskId !== reviewer.id || report.runId !== runId) {
    throw new Error('REVIEW_REPORT_INVALID：报告产物必须属于当前质检任务与 Run')
  }
  if (assetOutputKey(report) !== REVIEW_REPORT_OUTPUT_KEY) {
    throw new Error('REVIEW_REPORT_INVALID：正式质检报告必须来自 review_report 输出键')
  }
  if (!reviewer.execution?.expectedOutputs.some((output) =>
    output.key === REVIEW_REPORT_OUTPUT_KEY && output.kind === 'structured_data' && output.required)) {
    throw new Error('REVIEW_REPORT_INVALID：当前执行契约未声明必需的 review_report 结构化输出')
  }
  const frozenEvidence = frozen ? frozen.evidence : null
  if (frozen) {
    if (!frozen.reportSha256 || !frozenEvidence || frozen.reportArtifactId !== report.id) {
      throw new Error('REVIEW_TARGET_STALE：历史报告缺少冻结摘要，必须重新登记并签收')
    }
    if (report.sha256.trim().toLowerCase() !== frozen.reportSha256.trim().toLowerCase()) {
      throw new Error('REVIEW_REPORT_INVALID：报告产物摘要与登记冻结值不一致')
    }
  }
  const reportIntegrity = assetFileIntegrityReason(report, frozen?.reportSha256 ?? report.sha256, '质检报告')
  if (reportIntegrity) throw new Error(`REVIEW_REPORT_INVALID：${reportIntegrity}`)
  const payload = parseReport(report)
  const expected = reviewer.reviewTarget?.checkIds?.length ? reviewer.reviewTarget.checkIds : ['delivery']
  const actual = payload.checks.map((check) => check.id)
  if (new Set(actual).size !== actual.length || actual.length !== expected.length ||
      expected.some((id) => !actual.includes(id))) {
    throw new Error(`REVIEW_REPORT_INCOMPLETE：检查项必须完整覆盖 ${expected.join('、')}，且不能重复`)
  }
  const bindings = new Map<string, ReviewEvidenceBinding>()
  const evidenceAssetsByRef = new Map<string, Asset>()
  for (const check of payload.checks) {
    if (!['pass', 'fail', 'inconclusive'].includes(check.result) || !Array.isArray(check.evidenceRefs) || check.evidenceRefs.length === 0) {
      throw new Error(`REVIEW_REPORT_INCOMPLETE：检查项 ${check.id} 缺少有效结论或可打开证据`)
    }
    for (const reference of check.evidenceRefs) {
      if (typeof reference !== 'string' || !reference.trim()) {
        throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：证据引用必须是 Artifact ID 或本次交付键')
      }
      if (bindings.has(reference)) continue
      if (frozen) {
        const saved = (frozenEvidence ?? []).find((item) => item.reference === reference)
        if (!saved) throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据 ${reference} 未在登记时冻结`)
        const evidence = store.getAsset(saved.artifactId)
        if (!evidence || evidence.id === report.id || evidence.projectId !== reviewer.projectId ||
            evidence.taskId !== reviewer.id || evidence.runId !== runId || !allowedEvidenceOutput(evidence) ||
            evidence.versionNo !== saved.versionNo ||
            evidence.sha256.trim().toLowerCase() !== saved.sha256.trim().toLowerCase()) {
          throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：冻结证据 ${reference} 的归属、版本或摘要已变化`)
        }
        assertEvidenceNotReportCopy(evidence, report)
        const integrity = assetFileIntegrityReason(evidence, saved.sha256, '质检证据')
        if (integrity) throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：${integrity}`)
        bindings.set(reference, saved)
        evidenceAssetsByRef.set(reference, evidence)
      } else {
        const evidence = reportEvidenceAsset(store, reviewer, runId, reference)
        if (!evidence || evidence.id === report.id || evidence.projectId !== reviewer.projectId ||
            evidence.taskId !== reviewer.id || evidence.runId !== runId || !allowedEvidenceOutput(evidence) ||
            !isPathReadable(evidence.filePath)) {
          throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据 ${reference} 不是本次 Run 的合法检查证据`)
        }
        assertEvidenceNotReportCopy(evidence, report)
        const integrity = assetFileIntegrityReason(evidence, evidence.sha256, '质检证据')
        if (integrity) throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：${integrity}`)
        bindings.set(reference, {
          reference,
          artifactId: evidence.id,
          versionNo: evidence.versionNo,
          sha256: evidence.sha256.trim().toLowerCase()
        })
        evidenceAssetsByRef.set(reference, evidence)
      }
    }
  }
  if (frozen && bindings.size !== (frozenEvidence ?? []).length) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：当前报告的证据集合与登记冻结值不一致')
  }
  if (payload.verdict === 'pass' && payload.checks.some((check) => check.result !== 'pass')) {
    throw new Error('REVIEW_REPORT_CONTRADICTORY：pass 报告不能包含失败或未判定检查项')
  }
  if (payload.verdict === 'changes_required' && !payload.checks.some((check) => check.result === 'fail')) {
    throw new Error('REVIEW_REPORT_CONTRADICTORY：changes_required 至少需要一个失败检查项')
  }
  if (payload.verdict === 'inconclusive' && !payload.checks.some((check) => check.result === 'inconclusive')) {
    throw new Error('REVIEW_REPORT_CONTRADICTORY：inconclusive 至少需要一个未判定检查项')
  }
  if (reviewer.reviewTarget?.featureMap) {
    const pinned = resolvePinnedFeatureMap(
      store,
      reviewer.projectId,
      reviewer.reviewTarget.featureMap,
      reviewer.reviewTarget.checkIds
    )
    if (!pinned.ok) {
      throw new Error(`REVIEW_TARGET_STALE：${pinned.reason}`)
    }
    const instance = frozen ?? activeInstance
    const candidateRef = instance?.candidateRef ?? ''
    const candidateArtifactsSha256 = instance?.artifactsSha256 ?? ''
    const reviewerSessionId = instance?.reviewerSessionId ?? null
    verifyFeatureMapReviewReport({
      store,
      projectId: reviewer.projectId,
      reviewTaskId: reviewer.id,
      runId,
      reviewerSessionId,
      payload,
      binding: reviewer.reviewTarget.featureMap,
      matchedChecks: pinned.matchedChecks,
      candidateRef,
      candidateArtifactsSha256,
      evidenceAssetsByRef,
      ...(pinned.map.candidateProvisioning?.kind === 'single_html_artifact' && instance
        ? { staticCandidate: {
          instanceId: instance.id, targetTaskId: instance.targetTaskId, targetRunId: instance.targetRunId,
          artifactId: instance.candidateArtifactId, versionNo: instance.candidateVersionNo,
          sha256: instance.artifacts.find(item => item.artifactId === instance.candidateArtifactId)?.sha256 ?? '',
          report
        } } : {})
    })
  }
  return { payload, bindings: [...bindings.values()], reportSha256: report.sha256.trim().toLowerCase() }
}

export function registerTaskReviewReport(
  store: AdeStore,
  input: { reviewTaskId: string; runId: string; reportArtifactId: string }
): TaskReviewInstance {
  const instance = activeReviewInstanceForRun(store, input.reviewTaskId, input.runId)
  if (!instance) throw new Error('REVIEW_TARGET_STALE：报告不属于当前有效质检实例与运行')
  if (reviewCandidateReference(store, instance.targetTaskId) !== instance.candidateRef) {
    throw new Error('REVIEW_TARGET_STALE：迟到报告不能作用于新候选')
  }
  const reviewer = store.getTask(input.reviewTaskId)!
  const report = store.getAsset(input.reportArtifactId)
  if (!report) throw new Error('REVIEW_REPORT_INVALID：报告产物不存在')
  if (reviewer.reviewTarget?.featureMap && instance.reportArtifactId) {
    if (instance.reportArtifactId !== report.id || !instance.reportSha256 || !instance.evidence) {
      throw new Error('REVIEW_REPORT_ALREADY_REGISTERED：当前质检实例已登记正式报告')
    }
    validateTaskReviewReport(store, reviewer, input.runId, report, instance)
    return instance
  }
  const validated = validateTaskReviewReport(store, reviewer, input.runId, report, undefined, instance)
  store.db.prepare(`
    UPDATE task_review_instances
       SET report_artifact_id = ?, report_sha256 = ?, evidence_json = ?, verdict = ?, updated_at = ?
     WHERE id = ?
  `).run(
    report.id,
    validated.reportSha256,
    JSON.stringify(validated.bindings),
    validated.payload.verdict,
    nowIso(),
    instance.id
  )
  const updated = getTaskReviewInstance(store, instance.id)!
  if (validated.payload.verdict === 'changes_required') {
    try {
      collectLearningCandidates(
        store,
        {
          projectId: updated.projectId,
          reviewInstanceId: updated.id
        },
        {
          triggerSource: 'quality_review_changes_required'
        }
      )
    } catch {
      // 组织学习候选采集失败不阻断独立质检报告登记
    }
  }
  return updated
}

export function qualityReworkLimitReason(store: AdeStore, targetTaskId: string, maxRecoveryAttempts: number): string | null {
  const target = store.getTask(targetTaskId)
  if (!target) return null
  const hasRequiredReview = store.listTasks(target.projectId).some((task) =>
    task.reviewTarget?.targetTaskId === target.id && task.reviewTarget.required
  )
  if (!hasRequiredReview || target.retryCount < maxRecoveryAttempts) return null
  return `含必需质检的任务「${target.title}」已达到项目自动返工上限 ${maxRecoveryAttempts} 次，停止自动循环并请求人工决策`
}

export interface TaskQualityBlocker {
  reviewTaskId: string
  instanceId: string | null
  code: 'REVIEW_REQUIRED' | 'REVIEW_CHANGES_REQUIRED' | 'REVIEWER_NOT_INDEPENDENT' | 'REVIEW_TARGET_STALE'
  reason: string
}

export function taskQualityAcceptanceBlockers(
  store: AdeStore,
  targetTaskId: string,
  projectTasks?: readonly Task[],
  options: { verifyFiles?: boolean; bind?: boolean } = {}
): TaskQualityBlocker[] {
  const target = store.getTask(targetTaskId)
  if (!target) return []
  const reviewers = (projectTasks ?? store.listTasks(target.projectId)).filter((task) =>
    task.reviewTarget?.targetTaskId === target.id && task.reviewTarget.required
  )
  if (reviewers.length === 0) return []
  const currentRef = reviewCandidateReference(store, target.id)
  const blockers: TaskQualityBlocker[] = []
  for (const reviewer of reviewers) {
    const instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
    if (!instance || instance.candidateRef !== currentRef) {
      blockers.push({
        reviewTaskId: reviewer.id,
        instanceId: instance?.id ?? null,
        code: 'REVIEW_TARGET_STALE',
        reason: `必需质检「${reviewer.title}」尚未绑定当前候选`
      })
      continue
    }
    if (reviewer.status === 'cancelled') {
      blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEW_REQUIRED', reason: `必需质检「${reviewer.title}」已取消，取消不能绕过质量门禁` })
      continue
    }
    if (!instance.reviewerRunId) {
      blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEW_REQUIRED', reason: `必需质检「${reviewer.title}」尚未执行` })
      continue
    }
    if (reviewer.reviewTarget?.featureMap) {
      const pinned = resolvePinnedFeatureMap(
        store,
        reviewer.projectId,
        reviewer.reviewTarget.featureMap,
        reviewer.reviewTarget.checkIds
      )
      if (!pinned.ok) {
        blockers.push({
          reviewTaskId: reviewer.id,
          instanceId: instance.id,
          code: 'REVIEW_TARGET_STALE',
          reason: pinned.reason
        })
        continue
      }
    }
    if (options.verifyFiles) {
      const invalidArtifact = instance.artifacts.map((frozen) => {
        const asset = store.getAsset(frozen.artifactId)
        return asset ? assetFileIntegrityReason(asset, frozen.sha256, '被检查候选') : `被检查候选 ${frozen.artifactId} 不存在`
      }).find((reason): reason is string => Boolean(reason))
      if (invalidArtifact) {
        blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEW_TARGET_STALE', reason: invalidArtifact })
        continue
      }
    }
    const identityReason = independentIdentityReason(store, instance, reviewer)
    if (identityReason) {
      blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEWER_NOT_INDEPENDENT', reason: identityReason })
      continue
    }
    const reviewerRun = store.getAgentRun(instance.reviewerRunId)
    if (!reviewerRun || reviewerRun.status !== 'succeeded') {
      blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEW_REQUIRED', reason: `必需质检「${reviewer.title}」的 Run 未成功结束，不能使用其报告` })
      continue
    }
    if (!instance.reportArtifactId || reviewer.status !== 'done') {
      blockers.push({ reviewTaskId: reviewer.id, instanceId: instance.id, code: 'REVIEW_REQUIRED', reason: `必需质检「${reviewer.title}」的报告尚未交付并签收（当前 ${reviewer.status}）` })
      continue
    }
    if (!instance.reportSha256 || !instance.evidence) {
      blockers.push({
        reviewTaskId: reviewer.id,
        instanceId: instance.id,
        code: 'REVIEW_TARGET_STALE',
        reason: `必需质检「${reviewer.title}」的历史报告缺少冻结摘要与证据清单，必须重新登记并签收`
      })
      continue
    }
    if (options.verifyFiles) {
      try {
        const report = store.getAsset(instance.reportArtifactId)
        if (!report) throw new Error('REVIEW_REPORT_INVALID：登记的报告产物不存在')
        validateTaskReviewReport(store, reviewer, instance.reviewerRunId, report, instance)
      } catch (error) {
        blockers.push({
          reviewTaskId: reviewer.id,
          instanceId: instance.id,
          code: 'REVIEW_TARGET_STALE',
          reason: error instanceof Error ? error.message : String(error)
        })
        continue
      }
    }
    if (instance.verdict !== 'pass') {
      blockers.push({
        reviewTaskId: reviewer.id,
        instanceId: instance.id,
        code: instance.verdict === 'changes_required' ? 'REVIEW_CHANGES_REQUIRED' : 'REVIEW_REQUIRED',
        reason: instance.verdict === 'changes_required'
          ? `必需质检「${reviewer.title}」要求修改，请查看报告 ${instance.reportArtifactId} 并退回目标`
          : `必需质检「${reviewer.title}」未形成通过结论`
      })
    }
  }
  return blockers
}


export function taskQualitySummary(
  store: AdeStore,
  task: Task,
  projectTasks?: readonly Task[]
): TaskQualitySummaryView | undefined {
  if (task.reviewTarget) {
    const reason = reviewCandidateBlockReason(store, task, projectTasks, { bind: false })
    const instance = listTaskReviewInstances(store, { reviewTaskId: task.id, activeOnly: true })[0]
    return {
      requiredTotal: 0,
      requiredPassed: 0,
      checks: [{
        reviewTaskId: task.id,
        title: task.title,
        required: task.reviewTarget.required,
        status: task.status,
        verdict: instance?.verdict ?? null,
        reportArtifactId: instance?.reportArtifactId ?? null,
        candidateVersionNo: instance?.candidateVersionNo ?? null,
        attempt: instance?.attempt ?? null,
        reportRegistered: Boolean(instance?.reportArtifactId),
        reason
      }],
      blockers: []
    }
  }
  const reviewers = (projectTasks ?? store.listTasks(task.projectId)).filter((candidate) => candidate.reviewTarget?.targetTaskId === task.id)
  if (reviewers.length === 0) return undefined
  const blockers = taskQualityAcceptanceBlockers(store, task.id, projectTasks, { bind: false })
  const blockerByReview = new Map(blockers.map((blocker) => [blocker.reviewTaskId, blocker]))
  const checks = reviewers.map((reviewer) => {
    const instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
    return {
      reviewTaskId: reviewer.id,
      title: reviewer.title,
      required: reviewer.reviewTarget?.required === true,
      status: reviewer.status,
      verdict: instance?.verdict ?? null,
      reportArtifactId: instance?.reportArtifactId ?? null,
      candidateVersionNo: instance?.candidateVersionNo ?? null,
      attempt: instance?.attempt ?? null,
      reportRegistered: Boolean(instance?.reportArtifactId),
      reason: blockerByReview.get(reviewer.id)?.reason ?? null
    }
  })
  const required = checks.filter((check) => check.required)
  return {
    requiredTotal: required.length,
    requiredPassed: required.filter((check) => check.verdict === 'pass' && check.status === 'done' && !blockerByReview.has(check.reviewTaskId)).length,
    checks,
    blockers: blockers.map((blocker) => ({ reviewTaskId: blocker.reviewTaskId, code: blocker.code, reason: blocker.reason }))
  }
}


export function registerDeliveredTaskReviewReport(store: AdeStore, reviewTaskId: string): TaskReviewInstance | null {
  const reviewer = store.getTask(reviewTaskId)
  if (!reviewer?.reviewTarget) return null
  const instance = listTaskReviewInstances(store, { reviewTaskId, activeOnly: true })[0]
  if (!instance?.reviewerRunId) return null
  const reports = runOutputAssets(store, reviewer, instance.reviewerRunId)
    .filter((asset) => assetOutputKey(asset) === REVIEW_REPORT_OUTPUT_KEY)
  if (reports.length > 1) {
    throw new Error('REVIEW_REPORT_INVALID：同一质检 Run 只允许一份正式 review_report 交付')
  }
  if (reports.length === 0) return null
  const report = reports[0]!
  return registerTaskReviewReport(store, {
    reviewTaskId,
    runId: instance.reviewerRunId,
    reportArtifactId: report.id
  })
}
