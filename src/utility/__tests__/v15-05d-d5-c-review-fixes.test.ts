import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { bindTaskReviewCandidates, bindTaskReviewExecution, registerTaskReviewReport } from '../db/task-quality'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { AgentSessionService } from '../agent-session/service'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

const dirs: string[] = []
const stores: AdeStore[] = []
const services: AgentSessionService[] = []
beforeEach(() => { dirs.push(mkdtempSync(join(tmpdir(), 'ade-d5-c-review-'))) })
afterEach(() => {
  delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
  for (const service of services.splice(0)) service.closeAll()
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({
    name: 'D5-C review', category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  const target = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '生产任务', execution: genericDocumentExecution() })
  const reviewer = store.createTask({
    projectId, taskType: 'general', agentRole: 'coordinator', title: '独立质检', execution: genericDocumentExecution(),
    reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true, checkDefinitionId: 'smoke-v1', checkIds: ['delivery'] }
  })
  return { store, projectId, target, reviewer }
}

function candidate(store: AdeStore, target: Task) {
  const run = store.createAgentRun({ taskId: target.id, projectId: target.projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const filePath = join(dirs[0]!, 'candidate.txt')
  writeFileSync(filePath, 'candidate-v1')
  const asset = store.createAsset({
    projectId: target.projectId, taskId: target.id, runId: run.id, kind: 'document', filePath,
    sha256: createHash('sha256').update('candidate-v1').digest('hex'), verificationStatus: 'verified'
  })
  store.updateAgentRun(run.id, { artifactIds: [asset.id] })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(asset.id, target.id)
  bindTaskReviewCandidates(store, target.id)
  return { run, asset }
}

function readyForApproval() {
  const fixture = setup()
  const { store, projectId, target, reviewer } = fixture
  const { run: producerRun, asset } = candidate(store, target)
  const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
  const producerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-fixture-producer', purpose: 'task_run' })
  const reviewerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-fixture-reviewer', purpose: 'task_run' })
  store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
  store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
  bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
  const evidencePath = join(dirs[0]!, 'evidence.txt')
  writeFileSync(evidencePath, 'observed evidence')
  const evidence = store.createAsset({
    projectId, taskId: reviewer.id, runId: reviewerRun.id, kind: 'document', filePath: evidencePath,
    sha256: createHash('sha256').update('observed evidence').digest('hex'), verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey: 'review_evidence', outputKind: 'document' })
  })
  const payload = {
    schema: 'review-report/v1', verdict: 'pass',
    checks: [{ id: 'delivery', result: 'pass', evidenceRefs: [evidence.id] }]
  }
  const reportPath = join(dirs[0]!, 'report.json')
  writeFileSync(reportPath, JSON.stringify(payload))
  const report = store.createAsset({
    projectId, taskId: reviewer.id, runId: reviewerRun.id, kind: 'structured_data', filePath: reportPath,
    sha256: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
    metadataJson: JSON.stringify({ outputKey: 'review_report', reviewReport: payload }), verificationStatus: 'verified'
  })
  registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id, reportArtifactId: report.id })
  store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
  return { ...fixture, producerRun, reviewerRun, candidateAsset: asset, evidence, report, evidencePath, reportPath }
}

function completionSideEffects(store: AdeStore) {
  return {
    shares: (store.db.prepare('SELECT COUNT(*) AS n FROM collab_artifact_shares').get() as { n: number }).n,
    snapshots: (store.db.prepare('SELECT COUNT(*) AS n FROM artifact_input_snapshots').get() as { n: number }).n,
    events: (store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'task_accepted'").get() as { n: number }).n
  }
}

describe('D5-C-01 · 原始状态入口', () => {
  it('有候选但必需检查未完成时拒绝 updateTaskStatus(done)，且无副作用', () => {
    const { store, target } = setup()
    candidate(store, target)
    const before = completionSideEffects(store)
    expect(() => store.updateTaskStatus(target.id, 'done', 'raw bypass')).toThrow(/REVIEW_REQUIRED/)
    expect(store.getTask(target.id)!.status).toBe('review')
    expect(completionSideEffects(store)).toEqual(before)
  })

  it('没有候选也不能经原始入口完成带必需检查的目标', () => {
    const { store, target } = setup()
    const before = completionSideEffects(store)
    expect(() => store.updateTaskStatus(target.id, 'done', 'raw bypass')).toThrow(/REVIEW/)
    expect(store.getTask(target.id)!.status).toBe('todo')
    expect(completionSideEffects(store)).toEqual(before)
  })
})


describe('D5-C-02 · 独立执行身份', () => {
  it('相同 Runtime 的不同 Run 没有隔离证据时拒绝，双方独立 Session 后允许', () => {
    const { store, projectId, target, reviewer } = setup()
    const { run: producerRun } = candidate(store, target)
    const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'running' })
    expect(() => bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id }))
      .toThrow(/REVIEWER_NOT_INDEPENDENT/)

    const producerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-c02-producer', purpose: 'task_run' })
    const reviewerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-c02-reviewer', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
    store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
    expect(bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id }))
      .toMatchObject({ reviewerRunId: reviewerRun.id, reviewerSessionId: reviewerSession.id })
  })
})


describe('D5-C-03 · 最终签收真实证据复核', () => {
  it('合法基线可以完成原验收', () => {
    const { store, target, candidateAsset } = readyForApproval()
    expect(store.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: candidateAsset.id }).status).toBe('done')
  })

  it('删除质检证据后拒绝批准', () => {
    const { store, target, candidateAsset, evidencePath } = readyForApproval()
    rmSync(evidencePath)
    expect(() => store.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: candidateAsset.id }))
      .toThrow(/REVIEW|证据/)
    expect(store.getTask(target.id)!.status).toBe('review')
  })

  it('替换报告文件后拒绝批准', () => {
    const { store, target, candidateAsset, reportPath } = readyForApproval()
    writeFileSync(reportPath, '{"schema":"review-report/v1","verdict":"pass","checks":[]}')
    expect(() => store.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: candidateAsset.id }))
      .toThrow(/REVIEW|报告/)
    expect(store.getTask(target.id)!.status).toBe('review')
  })

  it('修改被测试候选文件后拒绝批准', () => {
    const { store, target, candidateAsset } = readyForApproval()
    writeFileSync(candidateAsset.filePath, 'candidate-mutated-after-pass')
    expect(() => store.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: candidateAsset.id }))
      .toThrow(/REVIEW|候选/)
    expect(store.getTask(target.id)!.status).toBe('review')
  })
})

describe('D5-C-04 · 质检报告自身签收', () => {
  it('普通文本不是有效报告，质检任务不能经 transitionTask 或原始入口完成', () => {
    const { store, projectId, target, reviewer } = setup()
    const { run: producerRun } = candidate(store, target)
    const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
    const producerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-c02-producer', purpose: 'task_run' })
    const reviewerSession = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-c02-reviewer', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
    store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })
    const makeOutput = (key: string, kind: 'document' | 'structured_data', body: string) => {
      const filePath = join(dirs[0]!, `${key}.txt`)
      writeFileSync(filePath, body)
      return store.createAsset({
        projectId, taskId: reviewer.id, runId: reviewerRun.id, kind, filePath,
        sha256: createHash('sha256').update(body).digest('hex'),
        metadataJson: JSON.stringify({ outputKey: key, outputKind: kind })
      })
    }
    const delivery = makeOutput('delivery', 'document', '检查过程说明')
    const evidence = makeOutput('review_evidence', 'document', '实际检查观察')
    const invalid = makeOutput('review_report', 'structured_data', 'looks finished but no structured evidence')
    store.updateAgentRun(reviewerRun.id, { artifactIds: [delivery.id, evidence.id, invalid.id] })
    store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(delivery.id, reviewer.id)
    expect(() => store.reviewTask({ taskId: reviewer.id, decision: 'approve', actor: 'user', candidateArtifactId: delivery.id })).toThrow(/REVIEW_REPORT/)
    expect(store.getTask(reviewer.id)!.status).toBe('review')
    expect(() => store.updateTaskStatus(reviewer.id, 'done', 'raw invalid report')).toThrow(/REVIEW_REPORT/)
    expect(store.getTask(reviewer.id)!.status).toBe('review')
  })
})


let driverSequence = 0

class ReviewDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false
  private readonly id = ++driverSequence

  constructor(private readonly options: SessionDriverOptions) {}

  get sessionId(): string { return `review-driver-${this.id}` }
  get isClosed(): boolean { return this.closed }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'review-model' }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    void this.options
    if (text.includes('生产任务')) {
      return { stopReason: 'end_turn', text: JSON.stringify({ summary: '生产候选完成', body: '可运行的站点候选' }) }
    }
    const report = {
      schema: 'review-report/v1', verdict: 'pass',
      checks: [{ id: 'delivery', result: 'pass', evidenceRefs: ['review_evidence'] }]
    }
    return {
      stopReason: 'end_turn',
      text: JSON.stringify({
        summary: '独立检查完成',
        deliveries: [
          { key: 'delivery', body: '独立检查过程说明' },
          { key: 'review_evidence', body: '实际打开候选并核对主要交互' },
          { key: 'review_report', body: JSON.stringify(report) }
        ]
      })
    }
  }
  close(): void { this.closed = true }
  async waitForExit(): Promise<void> {}
}

describe('D5-C-05 · 真实执行器报告交付', () => {
  it('两个原生 Session 经 runTaskExecutor 生成候选、证据和报告，再依次签收 Q 与 D', async () => {
    // 本用例验证的是交付报告链路，不是适配器验证：选择策略显式 off（V1.5 默认解锁后未设置=开，
    // 会触发真实握手，而这里的桩驱动没有实现探测协议），验证记录沿用夹具里手工种下的那条
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'
    const { store, projectId, target, reviewer } = setup()
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    seedVerifiedSessionObservation(store)
    for (const task of [target, reviewer]) {
      const execution = store.getTask(task.id)!.execution!
      store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...execution, runtimeMode: 'native_session' }), task.id)
    }
    const drivers: ReviewDriver[] = []
    const service = new AgentSessionService(store, {
      dataDir: dirs[0]!,
      createSession: (options) => {
        const driver = new ReviewDriver(options)
        drivers.push(driver)
        return driver
      }
    })
    services.push(service)
    const guardrails = new GuardrailEngine(store, getToolSpec)

    const produced = await runTaskExecutor({ store, guardrails, dataDir: dirs[0]!, taskId: target.id, agentSessions: service })
    expect(produced.task.status, produced.run.errorMessage ?? '').toBe('review')
    const checked = await runTaskExecutor({ store, guardrails, dataDir: dirs[0]!, taskId: reviewer.id, agentSessions: service })
    expect(checked.task.status, checked.run.errorMessage ?? '').toBe('review')
    expect(drivers).toHaveLength(2)
    const qualityPrompt = drivers[1]!.promptCalls[0]!.text
    expect(qualityPrompt).toContain('独立质检协议')
    expect(qualityPrompt).toContain('review-report/v1')
    expect(qualityPrompt).toContain('review_evidence')
    expect(qualityPrompt).toContain(produced.task.targetArtifactId!)

    const acceptedReview = store.reviewTask({
      taskId: reviewer.id, decision: 'approve', actor: 'user', candidateArtifactId: checked.task.targetArtifactId
    })
    expect(acceptedReview.status).toBe('done')
    const acceptedTarget = store.reviewTask({
      taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: produced.task.targetArtifactId
    })
    expect(acceptedTarget.status).toBe('done')
    expect(store.listTaskArtifacts(reviewer.id).some((asset) => asset.metadataJson.includes('review-report/v1'))).toBe(true)
  })
})
