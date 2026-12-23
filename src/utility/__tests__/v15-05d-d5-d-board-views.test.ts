import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CreateTaskInput, Task, TaskStatus } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { PlanPatch } from '../../shared/manager-contracts'
import { evaluateDependency } from '../bot/dependency-gate'
import { applyPlanPatch } from '../coordinator/plan-patch'
import { savePlanConfirmation } from '../db/analytics'
import { savePlanTaskKeys } from '../db/manager-state'
import { recordArtifactInputSnapshot } from '../db/artifact-input-snapshots'
import { getTasksCandidateCheckSummary } from '../db/candidate-check-summary'
import { getPlanPatchHistory } from '../db/plan-change-history'
import { getTaskWorkContext, getTasksBoardSummaries } from '../db/task-board-views'
import { bindTaskReviewCandidates, listTaskReviewInstances, taskQualitySummary } from '../db/task-quality'
import { AdeStore } from '../db/store'
import { createWorkerScope, listWorkerScopes, shareWorkerArtifact } from '../db/worker-collaboration'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'

let store: AdeStore
let projectId: string
let dir: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: 'D5-D board',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  dir = mkdtempSync(join(tmpdir(), 'ade-d5d-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeTask(
  title: string,
  overrides: Partial<CreateTaskInput> = {},
  status: TaskStatus = 'todo'
): Task {
  const task = store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution(),
    ...overrides
  })
  if (status !== 'todo') {
    store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
  }
  return store.getTask(task.id)!
}

function setStatus(taskId: string, status: TaskStatus): void {
  store.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), taskId)
}

function relate(task: Task, ...upstreams: Task[]): void {
  store.replaceTaskDependencies({
    projectId,
    taskId: task.id,
    dependencies: upstreams.map((upstream) => ({ upstreamTaskId: upstream.id, sourceMask: 1 }))
  })
}

function createOutputAsset(task: Task, versionNo = 1, outputKey = 'delivery', content = 'v1'): ReturnType<AdeStore['createAsset']> {
  const filePath = join(dir, `${task.id}-${outputKey}-v${versionNo}-${Date.now()}-${Math.random()}.txt`)
  writeFileSync(filePath, content)
  const asset = store.createAsset({
    projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: createHash('sha256').update(content).digest('hex'),
    versionNo,
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey })
  })
  store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(asset.id, task.id)
  return asset
}

function outputExecution(port: string, upstream: Task, asset: ReturnType<AdeStore['createAsset']>, outputKey = 'delivery') {
  return {
    ...genericDocumentExecution(),
    expectedOutputs: [{ key: 'delivery', kind: 'document' as const, required: true, acceptanceCriteria: [] }],
    artifactBindings: [{
      port,
      upstreamTaskId: upstream.id,
      outputKey,
      expectedKind: 'document' as const,
      approvedArtifactId: asset.id,
      approvedVersion: asset.versionNo,
      approvedSha256: asset.sha256
    }]
  }
}

function orderContent(title: string) {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: 'D5-D 看板验证。' },
    intent: { summary: 'D5-D 看板验证', expectedOutcome: '依赖与输入版本可核实' },
    constraints: [],
    criteria: [{
      id: 'delivery',
      statement: '输入输出可核验',
      required: true,
      method: '本地验证',
      scope: '本项目本工单',
      source: '任务交付',
      target: { kind: 'artifact' as const, deliverable: 'report.md' },
      window: null,
      verifier: 'ceo' as const
    }],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

let orderSeq = 0
function linkOrderAndShare(upstream: Task, downstream: Task, assetId: string, orderId?: string): string {
  let id = orderId
  if (!id) {
    const created = createWorkOrderProposal(store, { projectId, content: orderContent(`D5-D 工单 ${++orderSeq}`) })
    const submitted = submitWorkOrderProposal(store, { proposalId: created.proposal.id, expectedRevision: created.order.revision })
    confirmOrder(store, { proposalId: created.proposal.id, expectedRevision: submitted.order.revision, requestId: `d5d-order-${orderSeq}` })
    id = created.order.id
  }
  const linked = (taskId: string): boolean => Boolean(
    store.db.prepare('SELECT 1 FROM work_order_task_links WHERE task_id = ?').get(taskId)
  )
  if (!linked(upstream.id)) {
    linkTask(store, { taskId: upstream.id, orderId: id, purpose: 'direct', criterionIds: ['delivery'] })
  }
  if (!linked(downstream.id)) {
    linkTask(store, { taskId: downstream.id, orderId: id, purpose: 'direct', criterionIds: ['delivery'] })
  }
  const scope = listWorkerScopes(store, { taskId: upstream.id })[0] ?? createWorkerScope(store, {
    orderId: id,
    taskId: upstream.id,
    workerId: `worker-${upstream.id}`,
    workspaceDir: join(dir, 'workers', upstream.id)
  })
  shareWorkerArtifact(store, { sourceScopeId: scope.id, artifactId: assetId, targetTaskId: downstream.id })
  return id
}

function tableCounts(): Record<string, number> {
  const tables = [
    'tasks', 'task_dependencies', 'task_review_instances', 'task_quality_instances',
    'audit_logs', 'manager_events', 'agent_runs', 'cost_entries', 'production_cost_reservations',
    'bot_messages', 'collab_messages', 'artifact_input_snapshots'
  ]
  const counts: Record<string, number> = {}
  for (const table of tables) {
    const exists = store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
    if (!exists) continue
    counts[table] = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
  }
  return counts
}

describe('D5-D D-A · BD01 多上游依赖计数与首个原因', () => {
  it('三个上游按签收顺序显示 0/3、1/3、2/3、3/3，与调度资格一致', () => {
    const upstreams = [makeTask('A'), makeTask('B'), makeTask('C')]
    const downstream = makeTask('集成')
    relate(downstream, ...upstreams)

    const read = () => getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    let summary = read()
    expect(summary.dependency).toMatchObject({ satisfied: 0, total: 3 })
    expect(summary.primaryReason.label).toBe('等待上游签收 0/3')
    expect(summary.ready).toBe(false)
    expect(evaluateDependency(store, store.getTask(downstream.id)!, { bindReviewCandidates: false }).satisfied).toBe(false)

    for (let index = 0; index < upstreams.length; index += 1) {
      setStatus(upstreams[index]!.id, 'done')
      summary = read()
      expect(summary.dependency.satisfied).toBe(index + 1)
      expect(summary.primaryReason.label).toBe(
        index === 2 ? '可推进' : `等待上游签收 ${index + 1}/3`
      )
      expect(summary.ready).toBe(index === 2)
      expect(evaluateDependency(store, store.getTask(downstream.id)!, { bindReviewCandidates: false }).satisfied)
        .toBe(index === 2)
    }
  })
})

describe('D5-D D-A · BD02 同上游多端口与旧单父', () => {
  it('同一上游两个输入端口只计一次上游，端口分别列出；旧单父任务仍可见', () => {
    const upstream = makeTask('上游')
    const asset = createOutputAsset(upstream)
    setStatus(upstream.id, 'done')
    const downstream = makeTask('双端口', {
      execution: {
        ...genericDocumentExecution(),
        artifactBindings: [
          {
            port: 'primary',
            upstreamTaskId: upstream.id,
            outputKey: 'delivery',
            expectedKind: 'document',
            approvedArtifactId: asset.id,
            approvedVersion: asset.versionNo,
            approvedSha256: asset.sha256
          },
          {
            port: 'secondary',
            upstreamTaskId: upstream.id,
            outputKey: 'delivery',
            expectedKind: 'document',
            approvedArtifactId: asset.id,
            approvedVersion: asset.versionNo,
            approvedSha256: asset.sha256
          }
        ]
      }
    })
    relate(downstream, upstream)
    const summary = getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    expect(summary.dependency.total).toBe(1)
    expect(summary.dependency.satisfied).toBe(1)
    expect(summary.inputPorts.map((port) => port.port)).toEqual(['primary', 'secondary'])

    const legacy = makeTask('旧单父')
    store.db.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run(upstream.id, legacy.id)
    const legacySummary = getTasksBoardSummaries(store, projectId, [legacy.id])[0]!
    expect(legacySummary.dependency.total).toBe(1)
    expect(legacySummary.dependency.upstreams[0]).toMatchObject({
      taskId: upstream.id,
      title: '上游',
      satisfied: true
    })
  })
})

describe('D5-D D-A · BD03 等待、失败、取消与撤权原因', () => {
  it('每个端口独立验证共享权限', () => {
    const upstream = makeTask('来源')
    const asset = createOutputAsset(upstream)
    setStatus(upstream.id, 'done')
    const execution = outputExecution('script', upstream, asset)
    execution.artifactBindings.push({ ...execution.artifactBindings[0]!, port: 'voice' })
    const consumer = makeTask('双端口', { execution })
    const view = getTaskWorkContext(store, projectId, consumer.id)!
    expect(view.inputPorts.map((port) => port.state)).toEqual(['denied', 'denied'])
  })

  it.each(['failed', 'cancelled'] as const)('异常上游 %s 优先于等待且动作指向异常任务', (status) => {
    const pending = makeTask('等待')
    const broken = makeTask('异常', {}, status)
    const downstream = makeTask('合成')
    for (const inputs of [[pending, broken], [broken, pending]]) {
      relate(downstream, ...inputs)
      const view = getTaskWorkContext(store, projectId, downstream.id)!
      expect(view.primaryReason.kind).toBe('upstream_failed')
      expect(view.availableActions[0]?.targetId).toBe(broken.id)
    }
  })

  it('普通等待、上游失败/取消与无权输入分别给出原因和恢复入口，停止未核实优先', () => {
    const waitingUpstream = makeTask('等待上游', {}, 'review')
    const downstream = makeTask('下游')
    relate(downstream, waitingUpstream)
    let summary = getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    expect(summary.primaryReason).toMatchObject({ kind: 'waiting_upstream', label: '等待上游签收 0/1' })
    expect(summary.ready).toBe(false)
    expect(summary.primaryReason.detail).toContain('等待上游任务验收')

    setStatus(waitingUpstream.id, 'failed')
    summary = getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    expect(summary.primaryReason).toMatchObject({ kind: 'upstream_failed', label: '上游失败' })

    setStatus(waitingUpstream.id, 'cancelled')
    summary = getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    expect(summary.primaryReason).toMatchObject({ kind: 'upstream_failed', label: '上游已取消' })

    const upstream = makeTask('输入来源')
    const asset = createOutputAsset(upstream)
    setStatus(upstream.id, 'done')
    const consumer = makeTask('无权消费', { execution: outputExecution('primary', upstream, asset) })
    const denied = getTaskWorkContext(store, projectId, consumer.id)!
    expect(denied.inputPorts[0]!.state).toBe('denied')
    expect(denied.primaryReason).toMatchObject({ kind: 'input_denied', label: '输入无权读取' })
    expect(denied.availableActions.map((action) => action.kind)).toContain('reauthorize_input')

    const stopTask = makeTask('停止未核实', { execution: outputExecution('primary', upstream, asset) })
    store.db.prepare('UPDATE tasks SET blocked_reason = ? WHERE id = ?').run('停止未确认（等待人工核实）', stopTask.id)
    const stopSummary = getTaskWorkContext(store, projectId, stopTask.id)!
    expect(stopSummary.primaryReason.kind).toBe('stop_unverified')
    expect(stopSummary.primaryReason.label).toBe('等待停止对账')
    expect(stopSummary.availableActions.map((action) => action.kind)).toContain('reconcile_stop')
  })
})

describe('D5-D D-A · BD04 两视图一致且查询零写入', () => {
  it('看板摘要、工作上下文与候选摘要给出一致判据，连续查询不写任何业务表', () => {
    const upstream = makeTask('上游')
    const asset = createOutputAsset(upstream)
    setStatus(upstream.id, 'done')
    const downstream = makeTask('下游', { execution: outputExecution('primary', upstream, asset) })
    linkOrderAndShare(upstream, downstream, asset.id)

    const before = tableCounts()
    for (let index = 0; index < 3; index += 1) {
      getTasksBoardSummaries(store, projectId, [upstream.id, downstream.id])
      getTaskWorkContext(store, projectId, downstream.id)
      getTasksCandidateCheckSummary(store, [upstream.id, downstream.id])
      getPlanPatchHistory(store, projectId)
    }
    expect(tableCounts()).toEqual(before)
    const board = getTasksBoardSummaries(store, projectId, [downstream.id])[0]!
    const context = getTaskWorkContext(store, projectId, downstream.id)!
    const candidate = getTasksCandidateCheckSummary(store, [downstream.id])[0]!
    expect(context.primaryReason).toEqual(board.primaryReason)
    expect(context.primaryReason.kind).toBe('ready')
    expect(context.dependency).toEqual(board.dependency)
    expect(candidate.quality).toBeUndefined()
    expect(board.ready).toBe(true)
  })
})

describe('D5-D D-A · BD05 输入版本快照与换版提醒', () => {
  it('计划 v2、实际快照 v2、上游当前 v3 时显示换版；无快照显示未知且不补写当前版本', () => {
    const upstream = makeTask('上游')
    const asset = createOutputAsset(upstream, 2, 'delivery', 'v2')
    setStatus(upstream.id, 'done')
    const consumer = makeTask('消费', { execution: outputExecution('primary', upstream, asset) })
    const consumerNoSnapshot = makeTask('无快照消费', { execution: outputExecution('primary', upstream, asset) })
    const orderId = linkOrderAndShare(upstream, consumer, asset.id)
    linkOrderAndShare(upstream, consumerNoSnapshot, asset.id, orderId)
    const run = store.createAgentRun({ taskId: consumer.id, projectId, status: 'succeeded' })
    recordArtifactInputSnapshot(store, {
      projectId,
      taskId: consumer.id,
      ownerKind: 'agent_run',
      ownerId: run.id,
      executionRevision: 'rev-1',
      dependencyDigest: 'dep-1',
      items: [{
        port: 'primary',
        projectId,
        sourceTaskId: upstream.id,
        outputKey: 'delivery',
        artifactId: asset.id,
        version: 2,
        schema: 'document',
        sha256: asset.sha256
      }]
    })

    let port = getTaskWorkContext(store, projectId, consumer.id, run.id)!.inputPorts[0]!
    expect(port.planned).toMatchObject({ artifactId: asset.id, versionNo: 2 })
    expect(port.actual).toMatchObject({ artifactId: asset.id, versionNo: 2 })
    expect(port.current).toMatchObject({ artifactId: asset.id, versionNo: 2 })
    expect(port.state).toBe('ready')

    // 另一个任务没有读取快照：实际版本保持未知，不用当前版本补写历史
    const noSnapshotBefore = getTaskWorkContext(store, projectId, consumerNoSnapshot.id)!.inputPorts[0]!
    expect(noSnapshotBefore.actual).toBeNull()
    expect(noSnapshotBefore.current).toMatchObject({ versionNo: 2 })
    expect(noSnapshotBefore.reason).toContain('未知')

    store.db.prepare('UPDATE assets SET version_no = 3 WHERE id = ?').run(asset.id)
    const changed = getTaskWorkContext(store, projectId, consumer.id, run.id)!
    port = changed.inputPorts[0]!
    expect(port.planned).toMatchObject({ versionNo: 2 })
    expect(port.actual).toMatchObject({ versionNo: 2 })
    expect(port.current).toMatchObject({ versionNo: 3 })
    expect(port.state).toBe('changed')
    expect(changed.primaryReason.kind).toBe('input_changed')
    expect(changed.primaryReason.detail).toContain('v2')
    expect(changed.primaryReason.detail).toContain('v3')

    const noSnapshotPort = getTaskWorkContext(store, projectId, consumerNoSnapshot.id)!.inputPorts[0]!
    expect(noSnapshotPort.actual).toBeNull()
    expect(noSnapshotPort.current).toMatchObject({ versionNo: 3 })
  })
})

describe('D5-D D-B · BD07 必需检查与建议检查', () => {
  it('Q done + changes_required 时不通过，建议性检查不进入必需分母', () => {
    const target = makeTask('被检查任务')
    const asset = createOutputAsset(target)
    setStatus(target.id, 'review')
    const requiredReview = makeTask('必需质检', {
      reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: false }
    })
    const advisoryReview = makeTask('建议检查', {
      reviewTarget: { targetTaskId: target.id, required: false, independentReviewer: false }
    })
    bindTaskReviewCandidates(store, target.id)
    const requiredInstance = listTaskReviewInstances(store, { reviewTaskId: requiredReview.id, activeOnly: true })[0]!
    const run = store.createAgentRun({ taskId: requiredReview.id, projectId, status: 'succeeded' })
    setStatus(requiredReview.id, 'done')
    const report = store.createAsset({
      projectId, taskId: requiredReview.id, runId: run.id, kind: 'structured_data',
      filePath: join(dir, 'report.json'), sha256: 'report-sha', verificationStatus: 'verified'
    })
    store.db.prepare(`
      UPDATE task_review_instances SET reviewer_run_id = ?, report_artifact_id = ?, report_sha256 = ?, evidence_json = ?, verdict = 'changes_required' WHERE id = ?
    `).run(run.id, report.id, report.sha256, JSON.stringify([{ artifactId: asset.id, sha256: asset.sha256 }]), requiredInstance.id)

    const quality = taskQualitySummary(store, store.getTask(target.id)!)!
    expect(quality.requiredTotal).toBe(1)
    expect(quality.requiredPassed).toBe(0)
    expect(quality.checks.map((check) => [check.title, check.required]).sort()).toEqual([
      ['建议检查', false],
      ['必需质检', true]
    ])
    const requiredCheck = quality.checks.find((check) => check.required)!
    expect(requiredCheck.reportRegistered).toBe(true)
    expect(requiredCheck.candidateVersionNo).toBe(1)
    expect(quality.blockers[0]?.code).toBe('REVIEW_CHANGES_REQUIRED')
    const summary = getTasksBoardSummaries(store, projectId, [target.id])[0]!
    expect(summary.primaryReason).toMatchObject({ kind: 'quality_required', label: '必需检查 0/1 通过' })
    expect(summary.ready).toBe(false)
    void advisoryReview
    void asset
  })
})

describe('D5-D D-B · BD08 换版与身份问题不显示通过', () => {
  it('换版后旧实例报告不显示为当前通过，原因与恢复入口可定位', () => {
    const target = makeTask('被检查任务')
    const v1 = createOutputAsset(target, 1)
    setStatus(target.id, 'review')
    const reviewer = makeTask('必需质检', {
      reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true }
    })
    bindTaskReviewCandidates(store, target.id)
    const instance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]!
    const run = store.createAgentRun({ taskId: reviewer.id, projectId, status: 'succeeded' })
    setStatus(reviewer.id, 'done')
    store.db.prepare(`
      UPDATE task_review_instances SET reviewer_run_id = ?, report_artifact_id = 'old-report', verdict = 'pass' WHERE id = ?
    `).run(run.id, instance.id)

    // 换版：新候选 v2
    const v2File = join(dir, 'v2.txt')
    writeFileSync(v2File, 'v2')
    const v2 = store.createAsset({
      projectId, taskId: target.id, kind: 'document', filePath: v2File,
      sha256: 'v2-sha', versionNo: 2, verificationStatus: 'verified'
    })
    store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(v2.id, target.id)
    const before = listTaskReviewInstances(store).length
    const quality = taskQualitySummary(store, store.getTask(target.id)!)!
    expect(quality.requiredPassed).toBe(0)
    expect(quality.blockers[0]?.code).toBe('REVIEW_TARGET_STALE')
    expect(quality.checks[0]?.reason).toContain('尚未绑定当前候选')
    expect(listTaskReviewInstances(store).length).toBe(before)
    const summary = getTasksBoardSummaries(store, projectId, [target.id])[0]!
    expect(summary.primaryReason.kind).toBe('quality_required')
    expect(summary.primaryReason.label).toBe('必需检查 0/1 通过')
    void v1
    void v2
  })
})

describe('D5-D D-B · BD09 查询不创建实例、不重开质检任务', () => {
  it('缺实例与旧实例连续查询三处视图，实例/任务/审计/运行/费用零变化', () => {
    const target = makeTask('被检查任务')
    createOutputAsset(target)
    setStatus(target.id, 'review')
    const reviewer = makeTask('必需质检', {
      reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true }
    })

    const beforeMissing = tableCounts()
    const missingSummary = getTasksBoardSummaries(store, projectId, [target.id, reviewer.id])
    const missingContext = getTaskWorkContext(store, projectId, reviewer.id)
    getTasksCandidateCheckSummary(store, [target.id, reviewer.id])
    expect(tableCounts()).toEqual(beforeMissing)
    expect(listTaskReviewInstances(store).length).toBe(0)
    expect(missingSummary.find((item) => item.taskId === reviewer.id)?.primaryReason.kind).toBe('waiting_candidate')
    expect(missingSummary.find((item) => item.taskId === reviewer.id)?.primaryReason.label).toBe('等待绑定')
    expect(missingContext?.quality?.checks[0]?.reason).toContain('等待绑定')

    bindTaskReviewCandidates(store, target.id)
    setStatus(reviewer.id, 'done')
    const oldInstance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]!
    // 目标换版，旧实例仍在但不再匹配
    const v2File = join(dir, 'v2.txt')
    writeFileSync(v2File, 'v2')
    const v2 = store.createAsset({
      projectId, taskId: target.id, kind: 'document', filePath: v2File,
      sha256: 'v2-sha', versionNo: 2, verificationStatus: 'verified'
    })
    store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(v2.id, target.id)
    const beforeStale = tableCounts()
    for (let index = 0; index < 3; index += 1) {
      getTasksBoardSummaries(store, projectId, [target.id, reviewer.id])
      getTaskWorkContext(store, projectId, reviewer.id)
      getTasksCandidateCheckSummary(store, [target.id, reviewer.id])
    }
    expect(tableCounts()).toEqual(beforeStale)
    expect(listTaskReviewInstances(store).length).toBe(1)
    expect(listTaskReviewInstances(store)[0]).toMatchObject({ id: oldInstance.id, status: 'active' })
    expect(store.getTask(reviewer.id)!.status).toBe('done')
  })
})

describe('D5-D D-B · BD10 计划变更历史只投影成功回执', () => {
  it('应用成功产生结构化前后差异；旧版本被拒和并发迟到不写入历史', () => {
    const planId = 'd5d-plan-1'
    const task = makeTask('待调整任务')
    savePlanConfirmation(store, planId, projectId, [task.id])
    savePlanTaskKeys(store, planId, [{ taskKey: 'root', taskId: task.id }])

    const patch: PlanPatch = {
      planId,
      expectedVersion: 1,
      reason: '提高优先级',
      changes: [{ type: 'update_priority', taskKey: 'root', priority: 'P0' }]
    }
    applyPlanPatch(store, projectId, patch)
    const history = getPlanPatchHistory(store, projectId)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      planId,
      previousVersion: 1,
      version: 2,
      reason: '提高优先级',
      structuredDiff: true
    })
    expect(history[0]!.changes[0]?.summary).toContain('优先级 P1 → P0')
    expect(getPlanPatchHistory(store, projectId, { taskId: task.id })).toHaveLength(1)

    // 带旧版本号的迟到补丁被拒，不产生成功历史
    expect(() => applyPlanPatch(store, projectId, patch)).toThrow(/PLAN_PATCH_STALE_VERSION/)
    expect(getPlanPatchHistory(store, projectId)).toHaveLength(1)

    // 旧记录没有结构化差异时明确标记历史未记录，不从当前图反推
    store.db.prepare(`
      INSERT INTO audit_logs (id, project_id, actor, action, decision, reason, metadata_json, created_at)
      VALUES (?, ?, 'manager', 'manager.plan_patch_applied', 'allowed', '旧改图记录', ?, '2026-01-01T00:00:00.000Z')
    `).run('legacy-audit', projectId, JSON.stringify({ planId, previousVersion: 2, version: 3, reason: '旧改图记录' }))
    const legacy = getPlanPatchHistory(store, projectId).find((entry) => entry.id === 'legacy-audit')!
    expect(legacy.structuredDiff).toBe(false)
    expect(legacy.changes).toEqual([])
    expect(legacy.note).toContain('历史未记录')
  })

  it('计划外依赖用本项目标题补全，单批只读一次任务且不泄露其他项目标题', () => {
    const target = makeTask('依赖变更任务')
    const upstream = makeTask('计划外上游')
    const otherProject = store.createProject({ name: '其他项目', category: 'SaaS' }).id
    const foreign = store.createTask({
      projectId: otherProject,
      title: '其他项目机密标题',
      taskType: 'general',
      agentRole: 'coordinator'
    })
    const snapshot = (dependsOnTaskIds: string[]) => ({
      taskId: target.id,
      key: 'root',
      title: target.title,
      status: 'todo',
      priority: 'P1',
      dependsOnTaskIds,
      inputPorts: [],
      requiredCheckTaskIds: [],
      estimatedCostUsd: 0
    })
    const metadata = JSON.stringify({
      planId: 'legacy-plan-outside-deps',
      previousVersion: 1,
      version: 2,
      patchReason: '补充计划外依赖',
      changes: [{
        type: 'update_dependencies',
        taskKey: 'root',
        dependsOnKeys: [upstream.id, foreign.id]
      }],
      affectedTaskIds: [target.id],
      before: [snapshot([])],
      after: [snapshot([upstream.id, foreign.id])]
    })
    for (const [id, createdAt] of [
      ['legacy-deps-1', '2026-01-01T00:00:00.000Z'],
      ['legacy-deps-2', '2026-01-02T00:00:00.000Z']
    ] as const) {
      store.db.prepare(`
        INSERT INTO audit_logs (id, project_id, actor, action, decision, reason, metadata_json, created_at)
        VALUES (?, ?, 'manager', 'manager.plan_patch_applied', 'allowed', '补充计划外依赖', ?, ?)
      `).run(id, projectId, metadata, createdAt)
    }

    const listTasks = vi.spyOn(store, 'listTasks')
    const history = getPlanPatchHistory(store, projectId)
    expect(listTasks).toHaveBeenCalledTimes(1)
    expect(listTasks).toHaveBeenCalledWith(projectId)
    expect(history).toHaveLength(2)
    for (const entry of history) {
      expect(entry.structuredDiff).toBe(true)
      expect(entry.changes[0]?.summary).toContain(`无 → 计划外上游、${foreign.id}`)
      expect(entry.changes[0]?.summary).not.toContain('其他项目机密标题')
      expect(entry.changes[0]?.summary).not.toContain(`无 → ${upstream.id}`)
    }
  })
})
