import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  assertReviewCandidateReadAllowed,
  assertTaskReviewSessionIndependent,
  bindTaskReviewCandidates,
  bindTaskReviewExecution,
  listTaskReviewInstances,
  registerTaskReviewReport,
  revokeTaskReviewCandidateAccess,
  taskQualityAcceptanceBlockers
} from '../db/task-quality'
import { AdeStore } from '../db/store'
import { loadArtifactInputs } from '../executor/artifact-input'

let tempDir: string
const stores: AdeStore[] = []
beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'ade-d5-c2-')) })
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function file(name: string, content: string) {
  const path = join(tempDir, name)
  writeFileSync(path, content)
  return { path, sha256: createHash('sha256').update(content).digest('hex') }
}

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({
    name: 'D5-C2', category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  const target = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '生产', execution: genericDocumentExecution() })
  const reviewer = store.createTask({
    projectId, taskType: 'general', agentRole: 'coordinator', title: '质检', execution: genericDocumentExecution(),
    reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true, checkDefinitionId: 'smoke-v1', checkIds: ['build', 'mobile'] }
  })
  const producerRun = store.createAgentRun({ taskId: target.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const source = file('site.txt', 'site-v1')
  const candidate = store.createAsset({
    projectId, taskId: target.id, runId: producerRun.id, kind: 'document', filePath: source.path,
    sha256: source.sha256, verificationStatus: 'verified'
  })
  store.updateAgentRun(producerRun.id, { artifactIds: [candidate.id] })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(candidate.id, target.id)
  bindTaskReviewCandidates(store, target.id)
  const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const producerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-producer', purpose: 'task_run' })
  const reviewerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-reviewer', purpose: 'task_run' })
  store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
  store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
  bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
  return { store, projectId, target, reviewer, producerRun, candidate, reviewerRun }
}

function report(store: AdeStore, reviewer: Task, runId: string, verdict: 'pass' | 'changes_required' | 'inconclusive', options: { missingCheck?: boolean; foreignEvidence?: boolean } = {}) {
  const evidenceFile = file(`evidence-${Date.now()}-${Math.random()}.txt`, 'observed interaction')
  const evidence = store.createAsset({
    projectId: reviewer.projectId, taskId: reviewer.id, runId, kind: 'document', filePath: evidenceFile.path,
    sha256: evidenceFile.sha256, verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey: 'review_evidence', outputKind: 'document' })
  })
  const checks = [
    { id: 'build', result: 'pass' as const, evidenceRefs: [evidence.id] },
    ...(options.missingCheck ? [] : [{
      id: 'mobile',
      result: verdict === 'pass' ? 'pass' as const : verdict === 'changes_required' ? 'fail' as const : 'inconclusive' as const,
      evidenceRefs: [options.foreignEvidence ? 'ast_foreign' : evidence.id]
    }])
  ]
  const body = JSON.stringify({ schema: 'review-report/v1', verdict, checks })
  const reportFile = file(`report-${Date.now()}-${Math.random()}.json`, body)
  return store.createAsset({
    projectId: reviewer.projectId, taskId: reviewer.id, runId, kind: 'structured_data', filePath: reportFile.path,
    sha256: reportFile.sha256, verificationStatus: 'pending_verification',
    metadataJson: JSON.stringify({ outputKey: 'review_report', reviewReport: { schema: 'review-report/v1', verdict, checks } })
  })
}

describe('D5-C2 · 独立执行、候选读取与报告', () => {
  it('C06：复用生产会话被拒绝，不同 Run/Session 可以执行；候选之外及撤权后的读取被拒绝', () => {
    const { store, projectId, target, reviewer, producerRun, candidate, reviewerRun } = setup()
    expect(() => assertReviewCandidateReadAllowed(store, reviewer.id, candidate.id)).not.toThrow()
    expect(() => assertReviewCandidateReadAllowed(store, reviewer.id, 'ast_other')).toThrow(/INPUT_SHARE_DENIED/)

    const sharedSessionId = store.getAgentSessionRunLink(producerRun.id)!.sessionId
    store.db.prepare('UPDATE agent_session_run_links SET session_id = ? WHERE run_id = ?').run(sharedSessionId, reviewerRun.id)
    store.updateAgentRun(reviewerRun.id, { status: 'running' })
    const otherReviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'running' })
    const otherSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-other-reviewer', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: otherReviewerRun.id, sessionId: otherSession.id })
    expect(() => bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: otherReviewerRun.id })).toThrow(/进行中的 Run|已经绑定另一个 Run/)
    const current = listTaskReviewInstances(store, { reviewTaskId: reviewer.id })[0]!
    store.db.prepare('UPDATE task_review_instances SET reviewer_run_id = NULL WHERE id = ?').run(current.id)
    expect(() => bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })).toThrow(/REVIEWER_NOT_INDEPENDENT/)

    store.db.prepare('UPDATE task_review_instances SET reviewer_run_id = ? WHERE id = ?').run(reviewerRun.id, current.id)
    revokeTaskReviewCandidateAccess(store, current.id)
    expect(() => assertReviewCandidateReadAllowed(store, reviewer.id, candidate.id)).toThrow(/INPUT_SHARE_DENIED|REVIEW_TARGET_STALE/)
    expect(() => assertTaskReviewSessionIndependent(store, reviewerRun.id, 'session-after-revoke')).toThrow(/INPUT_SHARE_DENIED/)
    expect(() => loadArtifactInputs(store, reviewer, reviewer.execution!)).toThrow(/INPUT_SHARE_DENIED/)
    expect(target.id).toBeTruthy()
  })

  it('C04/C11：缺项和伪造证据被拒绝；changes_required 可交付但不满足目标签收', () => {
    const { store, target, reviewer, reviewerRun } = setup()
    const incomplete = report(store, reviewer, reviewerRun.id, 'pass', { missingCheck: true })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: incomplete.id }))
      .toThrow(/REVIEW_REPORT_INCOMPLETE/)
    const forged = report(store, reviewer, reviewerRun.id, 'changes_required', { foreignEvidence: true })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: forged.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    const valid = report(store, reviewer, reviewerRun.id, 'changes_required')
    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: valid.id })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    expect(store.getTask(reviewer.id)!.status).toBe('done')
    expect(taskQualityAcceptanceBlockers(store, target.id)[0]).toMatchObject({ code: 'REVIEW_CHANGES_REQUIRED' })
    expect(() => store.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: store.getTask(target.id)!.targetArtifactId }))
      .toThrow(/REVIEW_CHANGES_REQUIRED/)
    expect(store.getTask(target.id)!.status).toBe('review')
  })

  it('C04/C07：完整 pass 报告且 Q 已签收后才满足必需检查，原有候选验收仍执行', () => {
    const { store, target, reviewer, reviewerRun } = setup()
    const passing = report(store, reviewer, reviewerRun.id, 'pass')
    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: passing.id })
    expect(taskQualityAcceptanceBlockers(store, target.id)[0]?.code).toBe('REVIEW_REQUIRED')
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    expect(taskQualityAcceptanceBlockers(store, target.id)).toEqual([])
    const approved = store.reviewTask({
      taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: store.getTask(target.id)!.targetArtifactId
    })
    expect(approved.status).toBe('done')
  })

  it('C05：目标换版后，旧 Run 的迟到 pass 报告不能登记到新实例', () => {
    const { store, target, reviewer, reviewerRun } = setup()
    const passing = report(store, reviewer, reviewerRun.id, 'pass')
    const v2 = file('site-v2.txt', 'site-v2')
    const run2 = store.createAgentRun({ taskId: target.id, projectId: target.projectId, status: 'succeeded' })
    const candidate2 = store.createAsset({
      projectId: target.projectId, taskId: target.id, runId: run2.id, versionNo: 2, kind: 'document',
      filePath: v2.path, sha256: v2.sha256, verificationStatus: 'verified'
    })
    store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(candidate2.id, target.id)
    bindTaskReviewCandidates(store, target.id)
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: passing.id }))
      .toThrow(/REVIEW_TARGET_STALE/)
    expect(taskQualityAcceptanceBlockers(store, target.id)).not.toEqual([])
  })
})


describe('D5-C2 · 同候选质检重试', () => {
  it('旧 Run 终态后创建新 attempt，进行中的 Run 防重，历史 pass 不择优继承', () => {
    const { store, target, reviewer, reviewerRun } = setup()
    const passing = report(store, reviewer, reviewerRun.id, 'pass')
    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: passing.id })
    const retry = store.createAgentRun({ taskId: reviewer.id, projectId: reviewer.projectId, runtimeId: 'cli_codex', status: 'running' })
    store.updateAgentRun(reviewerRun.id, { status: 'running' })
    const retrySession = store.createAgentSession({ projectId: reviewer.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-reviewer-retry', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: retry.id, sessionId: retrySession.id })
    expect(() => bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: retry.id }))
      .toThrow(/进行中的 Run/)

    store.updateAgentRun(reviewerRun.id, { status: 'failed', finishedAt: new Date().toISOString() })
    const rebound = bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: retry.id })!
    expect(rebound.attempt).toBe(2)
    expect(rebound.reviewerRunId).toBe(retry.id)
    expect(rebound.reportArtifactId).toBeNull()
    expect(rebound.verdict).toBeNull()
    expect(listTaskReviewInstances(store, { reviewTaskId: reviewer.id })[1]).toMatchObject({
      attempt: 1, status: 'superseded', reportArtifactId: passing.id, verdict: 'pass'
    })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    expect(taskQualityAcceptanceBlockers(store, target.id)[0]?.code).toBe('REVIEW_REQUIRED')
  })
})
