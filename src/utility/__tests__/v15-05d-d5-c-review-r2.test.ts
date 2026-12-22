import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { evaluateDependency } from '../bot/dependency-gate'
import { getTasksCandidateCheckSummary } from '../db/candidate-check-summary'
import {
  bindTaskReviewCandidates,
  bindTaskReviewExecution,
  listTaskReviewInstances,
  registerDeliveredTaskReviewReport,
  registerTaskReviewReport,
  taskQualityAcceptanceBlockers
} from '../db/task-quality'
import { AdeStore } from '../db/store'

const dirs: string[] = []
const stores: AdeStore[] = []
beforeEach(() => { dirs.push(mkdtempSync(join(tmpdir(), 'ade-d5-c-r2-'))) })
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({
    name: 'D5-C R2', category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  const target = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '生产', execution: genericDocumentExecution() })
  const reviewer = store.createTask({
    projectId, taskType: 'general', agentRole: 'coordinator', title: '质检', execution: genericDocumentExecution(),
    reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true, checkDefinitionId: 'smoke-v1', checkIds: ['delivery'] }
  })
  return { store, projectId, target, reviewer }
}

function bindRuns(store: AdeStore, projectId: string, target: Task, reviewer: Task, nativeIds: [string | null, string | null]) {
  const targetRunId = store.getAsset(store.getTask(target.id)!.targetArtifactId!)!.runId!
  const producerRun = store.getAgentRun(targetRunId)!
  const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const producerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: nativeIds[0], purpose: 'task_run' })
  const reviewerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: nativeIds[1], purpose: 'task_run' })
  store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
  store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
  return { producerRun, reviewerRun, producerSession, reviewerSession }
}

function candidate(store: AdeStore, target: Task, version = 1) {
  const run = store.createAgentRun({ taskId: target.id, projectId: target.projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const path = join(dirs[0]!, `candidate-v${version}.txt`)
  const body = `candidate-v${version}`
  writeFileSync(path, body)
  const asset = store.createAsset({
    projectId: target.projectId, taskId: target.id, runId: run.id, versionNo: version,
    kind: 'document', filePath: path, sha256: sha(body), verificationStatus: 'verified'
  })
  store.updateAgentRun(run.id, { artifactIds: [asset.id] })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(asset.id, target.id)
  return { run, asset }
}

function outputAsset(store: AdeStore, reviewer: Task, runId: string, key: string, body: string, metadata: Record<string, unknown> = {}) {
  const path = join(dirs[0]!, `${key}-${Date.now()}-${Math.random()}.txt`)
  writeFileSync(path, body)
  return store.createAsset({
    projectId: reviewer.projectId, taskId: reviewer.id, runId, kind: 'document', filePath: path,
    sha256: sha(body), metadataJson: JSON.stringify({ outputKey: key, outputKind: 'document', ...metadata })
  })
}

describe('D5-C R2 · C-06 原生 Session 身份', () => {
  it('不同 ADE Session 记录但同一 nativeSessionId 不能独立质检', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['same-native-thread', 'same-native-thread'])
    expect(() => bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id }))
      .toThrow(/REVIEWER_NOT_INDEPENDENT/)
  })

  it('不同 nativeSessionId 可独立，null 原生身份不能证明独立', () => {
    const first = setup()
    candidate(first.store, first.target)
    bindTaskReviewCandidates(first.store, first.target.id)
    const distinct = bindRuns(first.store, first.projectId, first.target, first.reviewer, ['native-a', 'native-b'])
    expect(bindTaskReviewExecution(first.store, { reviewTaskId: first.reviewer.id, runId: distinct.reviewerRun.id }))
      .toMatchObject({ reviewerRunId: distinct.reviewerRun.id })

    const second = setup()
    candidate(second.store, second.target)
    bindTaskReviewCandidates(second.store, second.target.id)
    const missing = bindRuns(second.store, second.projectId, second.target, second.reviewer, [null, null])
    expect(() => bindTaskReviewExecution(second.store, { reviewTaskId: second.reviewer.id, runId: missing.reviewerRun.id }))
      .toThrow(/REVIEWER_NOT_INDEPENDENT/)
  })
})

describe('D5-C R2 · C-07 正式报告唯一输出键', () => {
  it('普通 delivery 即使包含合法 pass JSON 也不得冒充 review_report', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-producer', 'native-reviewer'])
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    const pass = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const changes = { schema: 'review-report/v1', verdict: 'changes_required', checks: [{ id: 'delivery', result: 'fail', evidenceRefs: ['review_evidence'] }] }
    const delivery = outputAsset(store, reviewer, reviewerRun.id, 'delivery', JSON.stringify(pass))
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'observed failure')
    const formal = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(changes), { reviewReport: changes })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [delivery.id, evidence.id, formal.id] })
    const registered = registerDeliveredTaskReviewReport(store, reviewer.id)!
    expect(registered.reportArtifactId).toBe(formal.id)
    expect(registered.verdict).toBe('changes_required')
  })
})

describe('D5-C R2 · C-08 禁止报告自证与冻结证据', () => {
  it('报告引用 review_report 自身作为证据必须拒绝', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-a', 'native-b'])
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_report'] }] }
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
  })
})

describe('D5-C R2 · C-09 查询与写入分离', () => {
  it('换版后查询看板摘要和依赖不创建实例、不重开质检任务', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target, 1)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-old-a', 'native-old-b'])
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    candidate(store, target, 2)
    const before = {
      instances: listTaskReviewInstances(store, { targetTaskId: target.id }).length,
      reviewerStatus: store.getTask(reviewer.id)!.status,
      audits: (store.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'task.quality_%'").get() as { n: number }).n
    }
    const summaries = getTasksCandidateCheckSummary(store, [target.id, reviewer.id])
    expect(summaries).toHaveLength(2)
    const dependency = evaluateDependency(store, reviewer)
    expect(dependency.satisfied).toBe(false)
    expect({
      instances: listTaskReviewInstances(store, { targetTaskId: target.id }).length,
      reviewerStatus: store.getTask(reviewer.id)!.status,
      audits: (store.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'task.quality_%'").get() as { n: number }).n
    }).toEqual(before)
  })
})


describe('D5-C R2 · C-07/C-08 强约束', () => {
  it('同一周期出现两份 review_report 时拒绝交付发现', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-dup-a', 'native-dup-b'])
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'observed')
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const first = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    const second = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [first.id, second.id] })
    expect(() => registerDeliveredTaskReviewReport(store, reviewer.id)).toThrow(/只允许一份正式 review_report/)
  })

  it('登记时冻结证据；原证据删除后新增同键文件不能替代', () => {
    const { store, projectId, target, reviewer } = setup()
    candidate(store, target)
    bindTaskReviewCandidates(store, target.id)
    const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-freeze-a', 'native-freeze-b'])
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'original evidence')
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    const registered = registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id })
    expect(registered.evidence).toEqual([{
      reference: 'review_evidence', artifactId: evidence.id, versionNo: 1, sha256: evidence.sha256
    }])
    expect(registered.reportSha256).toBe(report.sha256)
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)

    rmSync(evidence.filePath)
    const replacement = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'replacement evidence')
    store.updateAgentRun(reviewerRun.id, { artifactIds: [replacement.id, report.id] })
    expect(() => store.reviewTask({
      taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: store.getTask(target.id)!.targetArtifactId
    })).toThrow(/冻结证据|不存在|不可读|无法读取|REVIEW_REPORT_EVIDENCE_INVALID/)
  })
})


function reviewFixture() {
  const { store, projectId, target, reviewer } = setup()
  candidate(store, target)
  bindTaskReviewCandidates(store, target.id)
  const { reviewerRun } = bindRuns(store, projectId, target, reviewer, ['native-r10-a', 'native-r10-b'])
  bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
  return { store, projectId, target, reviewer, reviewerRun }
}

describe('D5-C-10 · 证据真实性边界', () => {
  it('C-R10-01 报告原样复制为 review_evidence 时拒绝', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const body = JSON.stringify(payload)
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', body, { reviewReport: payload })
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', body)
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
  })

  it('C-R10-02 报告换格式后作为 review_evidence 仍拒绝', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', JSON.stringify(payload, null, 2))
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
  })

  it('C-R10-03 已声明普通 notes 输出不能充当证据', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const execution = store.getTask(reviewer.id)!.execution!
    store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?').run(JSON.stringify({
      ...execution,
      expectedOutputs: [...execution.expectedOutputs, { key: 'notes', kind: 'document', required: false, acceptanceCriteria: [] }]
    }), reviewer.id)
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['notes'] }] }
    const notes = outputAsset(store, reviewer, reviewerRun.id, 'notes', 'ordinary notes')
    outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'real independent evidence')
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [notes.id, report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
  })

  it('C-R10-04 独立 review_evidence 正常登记', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'observed candidate interaction')
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    expect(registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toMatchObject({ reportArtifactId: report.id, verdict: 'pass' })
  })
})

describe('D5-C-11 · 历史实例冻结字段与看板一致', () => {
  it('C-R11-01/02/03 缺冻结摘要时看板显示阻塞且查询只读，重新登记后恢复签收', () => {
    const { store, target, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'observed candidate interaction')
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    store.db.prepare('UPDATE task_review_instances SET report_sha256 = NULL, evidence_json = NULL WHERE review_task_id = ?').run(reviewer.id)

    const before = (store.db.prepare(`
      SELECT (SELECT COUNT(*) FROM task_review_instances) AS instances,
             (SELECT COUNT(*) FROM audit_logs) AS audits,
             (SELECT status FROM tasks WHERE id = ?) AS reviewerStatus
    `).get(reviewer.id) as { instances: number; audits: number; reviewerStatus: string })
    const summary = getTasksCandidateCheckSummary(store, [target.id, reviewer.id])
    const targetSummary = summary.find((item) => item.taskId === target.id)!
    expect(targetSummary.quality).toMatchObject({ requiredTotal: 1, requiredPassed: 0 })
    expect(targetSummary.quality?.blockers[0]?.code).toBe('REVIEW_TARGET_STALE')
    expect(targetSummary.quality?.blockers[0]?.reason).toContain('冻结摘要')
    expect(taskQualityAcceptanceBlockers(store, target.id)[0]?.code).toBe('REVIEW_TARGET_STALE')
    expect(store.db.prepare(`
      SELECT (SELECT COUNT(*) FROM task_review_instances) AS instances,
             (SELECT COUNT(*) FROM audit_logs) AS audits,
             (SELECT status FROM tasks WHERE id = ?) AS reviewerStatus
    `).get(reviewer.id)).toEqual(before)

    expect(() => store.reviewTask({
      taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: store.getTask(target.id)!.targetArtifactId
    })).toThrow(/冻结摘要/)

    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id })
    expect(taskQualityAcceptanceBlockers(store, target.id)).toEqual([])
    expect(store.reviewTask({
      taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: store.getTask(target.id)!.targetArtifactId
    }).status).toBe('done')
  })
})


describe('D5-C-12 · 文本证据验证上限', () => {
  it('恰好 1 MiB 的合法普通文本证据可以通过', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'a'.repeat(1024 * 1024))
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    expect(registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toMatchObject({ reportArtifactId: report.id, verdict: 'pass' })
  })

  it('超过 1 MiB 的报告格式化副本明确拒绝', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = {
      schema: 'review-report/v1', verdict: 'pass',
      checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }],
      findings: [{ severity: 'low', description: 'x'.repeat(1024 * 1024) }]
    }
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    const evidence = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', JSON.stringify(payload, null, 2))
    expect(evidence.filePath).not.toBe(report.filePath)
    store.updateAgentRun(reviewerRun.id, { artifactIds: [evidence.id, report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_TOO_LARGE|REVIEW_REPORT_EVIDENCE_INVALID/)
  })

  it('超过 1 MiB 的普通文本证据提示大小上限，删除证据不视为通过', () => {
    const { store, reviewer, reviewerRun } = reviewFixture()
    const payload = { schema: 'review-report/v1', verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }] }
    const tooLarge = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'b'.repeat(1024 * 1024 + 1))
    const report = outputAsset(store, reviewer, reviewerRun.id, 'review_report', JSON.stringify(payload), { reviewReport: payload })
    store.updateAgentRun(reviewerRun.id, { artifactIds: [tooLarge.id, report.id] })
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_TOO_LARGE/)

    const missing = outputAsset(store, reviewer, reviewerRun.id, 'review_evidence', 'will be missing')
    rmSync(missing.filePath)
    expect(() => registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id }))
      .toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
  })
})
