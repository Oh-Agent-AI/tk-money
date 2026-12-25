import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { evaluateDependency } from '../bot/dependency-gate'
import { validatePlanGraph } from '../coordinator/plan-graph'
import {
  bindTaskReviewCandidates,
  listTaskReviewInstances,
  reviewCandidateReference
} from '../db/task-quality'
import { AdeStore } from '../db/store'
import { setAgentRunStopBlock } from '../db/agent-runs'
import { registerWorkflowRun } from '../db/workflow-runs'

let tempDir: string
const stores: AdeStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-d5-c1-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({
    name: 'D5-C1',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  const target = store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '站点开发',
    execution: genericDocumentExecution()
  })
  const reviewer = store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '独立浏览器检查',
    execution: genericDocumentExecution(),
    reviewTarget: {
      targetTaskId: target.id,
      required: true,
      independentReviewer: true,
      checkDefinitionId: 'browser-smoke-v1',
      checkIds: ['navigation', 'branch-3']
    }
  })
  const downstream = store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '发布准备',
    execution: genericDocumentExecution(),
    dependsOnTaskIds: [target.id]
  })
  return { store, projectId, target, reviewer, downstream }
}

function addCandidate(store: AdeStore, target: Task, label: string) {
  const run = store.createAgentRun({ taskId: target.id, projectId: target.projectId, status: 'succeeded' })
  const assets = ['site.zip', 'manifest.json'].map((name) => {
    const filePath = join(tempDir, `${label}-${name}`)
    writeFileSync(filePath, `${label}:${name}`)
    return store.createAsset({
      projectId: target.projectId,
      taskId: target.id,
      runId: run.id,
      kind: 'document',
      filePath,
      sha256: `${label}-${name}`,
      versionNo: Number(label.replace(/\D/g, '')) || 1,
      verificationStatus: 'verified'
    })
  })
  store.updateAgentRun(run.id, { artifactIds: assets.map((asset) => asset.id) })
  store.db.prepare('UPDATE tasks SET status = \'review\', target_artifact_id = ? WHERE id = ?')
    .run(assets[0]!.id, target.id)
  return { run, assets, target: store.getTask(target.id)! }
}

describe('D5-C1 · 质检关系与候选绑定', () => {
  it('C01/C10：候选只放行质检卡，重复绑定不重复建实例，普通下游仍等正式签收', () => {
    const { store, target, reviewer, downstream } = setup()
    expect(evaluateDependency(store, reviewer).satisfied).toBe(false)
    expect(evaluateDependency(store, reviewer).detail).toContain('等待候选')

    const candidate = addCandidate(store, target, 'v1')
    const first = bindTaskReviewCandidates(store, target.id)
    const second = bindTaskReviewCandidates(store, target.id)
    expect(first).toHaveLength(1)
    expect(second.map((item) => item.id)).toEqual(first.map((item) => item.id))
    expect(first[0]).toMatchObject({
      reviewTaskId: reviewer.id,
      targetTaskId: target.id,
      targetRunId: candidate.run.id,
      candidateArtifactId: candidate.assets[0]!.id,
      attempt: 1,
      status: 'active'
    })
    expect(first[0]!.artifacts).toHaveLength(2)
    expect(evaluateDependency(store, store.getTask(reviewer.id)!).satisfied).toBe(true)
    expect(evaluateDependency(store, downstream).satisfied).toBe(false)
    expect(reviewCandidateReference(store, target.id)).toBe(first[0]!.candidateRef)
  })

  it('C02：直接或间接等待目标正式签收的质检关系被拒绝，合法关系保留', () => {
    const graph = [
      { key: 'develop', title: '开发', dependsOnKey: null },
      {
        key: 'review', title: '质检', dependsOnKey: 'develop',
        reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true }
      }
    ]
    expect(() => validatePlanGraph(graph)).toThrow(/INVALID_DEPENDENCY_GRAPH|循环|等待.*签收/)
    expect(() => validatePlanGraph([
      { key: 'develop', title: '开发', dependsOnKey: null },
      { key: 'package', title: '整理', dependsOnKey: 'develop' },
      {
        key: 'review', title: '质检', dependsOnKey: 'package',
        reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true }
      }
    ])).toThrow(/INVALID_DEPENDENCY_GRAPH|循环|等待.*签收/)
    expect(validatePlanGraph([
      { key: 'develop', title: '开发', dependsOnKey: null },
      {
        key: 'review', title: '质检', dependsOnKey: null,
        reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true }
      }
    ])).toEqual(['develop', 'review'])
  })

  it('C05：目标换版保留旧实例并创建新绑定，完整产物集合变化会改变候选引用', () => {
    const { store, target } = setup()
    const v1 = addCandidate(store, target, 'v1')
    const [first] = bindTaskReviewCandidates(store, target.id)
    addCandidate(store, target, 'v2')
    const [current] = bindTaskReviewCandidates(store, target.id)
    const previous = listTaskReviewInstances(store, { targetTaskId: target.id })[1]
    expect(current!.attempt).toBe(2)
    expect(current!.candidateArtifactId).not.toBe(first!.candidateArtifactId)
    expect(current!.candidateRef).not.toBe(first!.candidateRef)
    expect(current!.targetRunId).not.toBe(v1.run.id)
    expect(previous!.status).toBe('superseded')
    expect(listTaskReviewInstances(store, { targetTaskId: target.id })).toHaveLength(2)
  })

  it('审查修正：停止未核实的质检员不被候选换版重开，旧实例保持原状并留 blocked 审计', () => {
    const { store, projectId, target, reviewer } = setup()
    const markChecking = (id: string) =>
      store.db.prepare("UPDATE tasks SET status = 'review', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id)
    addCandidate(store, target, 'v1')
    bindTaskReviewCandidates(store, target.id)
    // 对照：无停止阻断时，正在质检的质检员随换版重开（回到 todo，留 reopened 审计）
    markChecking(reviewer.id)
    addCandidate(store, target, 'v2')
    const rebound = bindTaskReviewCandidates(store, target.id)
    expect(rebound).toHaveLength(1)
    expect(rebound[0]!.attempt).toBe(2)
    expect(store.getTask(reviewer.id)!.status).toBe('todo')
    expect(store.listAuditLogs(projectId, 100, reviewer.id).some((log) => log.action === 'task.quality_review_reopened')).toBe(true)

    // 停止未核实后再换版：质检员再次进入质检，换版绑定整体不做
    markChecking(reviewer.id)
    const stopRun = store.createAgentRun({ taskId: reviewer.id, projectId, status: 'failed' })
    setAgentRunStopBlock(store, stopRun.id, '停止未确认（外部调用在途）')
    addCandidate(store, target, 'v3')
    // 被拦的质检员不出现在绑定结果里
    const blocked = bindTaskReviewCandidates(store, target.id)
    expect(blocked).toHaveLength(0)
    const instances = listTaskReviewInstances(store, { targetTaskId: target.id })
    expect(instances.filter((item) => item.status === 'active')).toHaveLength(1)
    expect(instances.filter((item) => item.status === 'active')[0]!.attempt).toBe(2)
    // 质检员保持原状态，没有被改回可派工
    expect(store.getTask(reviewer.id)!.status).toBe('review')
    expect(store.listAuditLogs(projectId, 100, reviewer.id).some((log) => log.action === 'task.quality_review_rebind_blocked')).toBe(true)
  })
})


describe('D5-C1 · Workflow 完整批次候选', () => {
  it('从运行输出绑定 Workflow Run、修订和全部产物，而非只取目标资产', () => {
    const { store, target } = setup()
    const runId = `${target.projectId}:research-report:${target.id}:quality-run`
    const kit = {
      id: 'research-report', version: '1.0.0', inputs: { source: 'string' },
      steps: [
        { id: 'extract', type: 'agent', goal: '提取', requires: ['agent_session_execution'], in: { material: '$input.source' }, out: { facts: 'string' } },
        { id: 'compose', type: 'agent', goal: '报告', requires: ['agent_session_execution'], in: { facts: 'extract.facts' }, out: { report: 'string' } }
      ],
      outputs: { report: 'compose.report' }, acceptance: { required: ['report'], mustPass: [] }
    }
    const registered = registerWorkflowRun(store, {
      id: runId, projectId: target.projectId, taskId: target.id, requestId: `${runId}:request`,
      requestDigest: 'quality-digest', kitId: 'research-report', kitVersion: '1.0.0', planHash: 'quality-plan',
      revision: 3, leaseOwner: 'quality-test', kit: kit as never,
      items: [{ itemId: 'item-1', input: { source: 'one' } }, { itemId: 'item-2', input: { source: 'two' } }],
      modelConfig: null, budget: null, confirmed: { planHash: 'quality-plan' } as never, goal: target.title
    })
    expect(registered.ok).toBe(true)
    const assets = ['item-1', 'item-2'].map((itemId, index) => {
      const path = join(tempDir, `workflow-${itemId}.txt`)
      writeFileSync(path, itemId)
      return store.createAsset({
        projectId: target.projectId, taskId: target.id, kind: 'document', filePath: path,
        sha256: `workflow-${itemId}`, verificationStatus: 'verified'
      })
    })
    const now = new Date().toISOString()
    for (const [index, asset] of assets.entries()) {
      store.db.prepare(`
        INSERT INTO workflow_item_outputs (
          run_id, revision, item_id, output_key, port_schema, sha256, byte_length,
          value_json, asset_id, asset_version, created_at, updated_at
        ) VALUES (?, 3, ?, 'report', 'string', ?, 4, ?, ?, 1, ?, ?)
      `).run(runId, `item-${index + 1}`, asset.sha256, JSON.stringify(`item-${index + 1}`), asset.id, now, now)
    }
    store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(assets[0]!.id, target.id)
    const [instance] = bindTaskReviewCandidates(store, target.id)
    expect(instance).toMatchObject({ targetRunId: runId, targetRevision: 3, candidateArtifactId: assets[0]!.id })
    expect(instance!.artifacts.map((artifact) => artifact.artifactId).sort()).toEqual(assets.map((asset) => asset.id).sort())
  })
})
