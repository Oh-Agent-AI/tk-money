import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Asset, PlanPreviewItem, Task, TaskExecution, TaskType } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { ManagerPlanItem, ManagerPlanProposal, PlanPatch } from '../../shared/manager-contracts'
import { parseManagerAction } from '../bot/manager-actions'
import { evaluateDependency } from '../bot/dependency-gate'
import { pickReadyTask } from '../bot/task-selection'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { applyPlanPatch } from '../coordinator/plan-patch'
import { confirmPlan } from '../coordinator/planner'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { WORKFLOW_KIT_START_ENV } from '../../shared/execution'
import { startWorkflowTask } from '../executor/workflow-start'
import type { WorkflowHostDeps } from '../executor/workflow-host'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { getArtifactInputSnapshotByOwner } from '../db/artifact-input-snapshots'
import { savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'
import { ensureArtifactBindingSharesForProject } from '../executor/artifact-binding-resolution'
import { loadArtifactInputs, preflightArtifactInputs } from '../executor/artifact-input'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import { createWorkerScope, listWorkerArtifactShares, revokeWorkerArtifactShare, shareWorkerArtifact } from '../db/worker-collaboration'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { GOVUK_SCHOOL_POLICY_PURPOSE,GOVUK_SCHOOL_SOURCE_URL,deriveGovukSourceMaterial } from '../executor/govuk-source-adapter'

const dirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function setup(): { store: AdeStore; projectId: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tk-d5-a2-'))
  dirs.push(dir)
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: 'D5 A2 多输入交接',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  for (const role of ['coordinator', 'research', 'creative'] as const) {
    store.setRuntimeBinding({ agentRole: role, runtimeId: 'cli_codex', projectId: project.id })
  }
  seedVerifiedCodexObservation(store)
  return { store, projectId: project.id, dir }
}

function rawGenericExecution(outputs: Array<{ key: string; kind: 'document' | 'text' }>): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: outputs.map(({ key, kind }) => ({
      key,
      kind,
      required: true,
      acceptanceCriteria: []
    }))
  }
}

function planItem(
  key: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    key,
    title: key,
    deliverable: '交付物',
    description: '生成可核验交付',
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
    ...overrides
  }
}

function parseProposal(items: Record<string, unknown>[]): ManagerPlanProposal {
  const parsed = parseManagerAction({
    kind: 'propose_plan',
    payload: { summary: 'D5 A2 多输入计划', items }
  })
  if (!parsed.ok) throw new Error(parsed.reason)
  if (parsed.value.kind !== 'propose_plan') throw new Error('测试动作类型错误')
  return parsed.value.payload
}

function buildPreview(store: AdeStore, projectId: string, items: Record<string, unknown>[]) {
  return buildPlanPreviewFromManagerProposal({
    store,
    projectId,
    proposal: parseProposal(items),
    prompt: 'D5 A2 多输入交接'
  })
}

function textRunner(body: string): typeof runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({
      summary: '已完成集成',
      body,
      outputs: undefined
    })
    return { data, rawOutput: body, modelUsed: 'fake-model', durationMs: 5 }
  }
}

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function createDocumentAsset(
  store: AdeStore,
  dir: string,
  task: Task,
  outputKey: string,
  options: { versionNo?: number; runId?: string | null; kind?: Asset['kind']; name?: string; content?: string } = {}
): Asset {
  const filePath = join(dir, `${task.id}-${outputKey}-v${options.versionNo ?? 1}-${options.name ?? 'doc'}.txt`)
  writeFileSync(filePath, options.content ?? `内容 ${task.id} ${outputKey}`)
  return store.createAsset({
    projectId: task.projectId,
    taskId: task.id,
    runId: options.runId ?? null,
    kind: options.kind ?? 'document',
    filePath,
    sha256: sha256Of(filePath),
    versionNo: options.versionNo ?? 1,
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey, outputKind: options.kind ?? 'document', executorId: 'generic_agent' })
  })
}

function completeSimpleTask(store: AdeStore, dir: string, task: Task, outputKey: string): Asset {
  const kind = task.execution?.expectedOutputs.find((output) => output.key === outputKey)?.kind
  const asset = createDocumentAsset(store, dir, task, outputKey, {
    kind: kind === 'text' ? 'text' : 'document'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id, actor: 'test' })
  store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user', reason: '测试完成上游' })
  return asset
}

function completeMultiOutputTask(store: AdeStore, dir: string, task: Task, outputKeys: readonly string[]): Asset[] {
  const run = store.createAgentRun({
    taskId: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    runtimeId: 'cli_codex',
    triggeredBy: 'user',
    status: 'running'
  })
  const assets = outputKeys.map((key, index) => {
    const kind = task.execution?.expectedOutputs.find((output) => output.key === key)?.kind
    return createDocumentAsset(store, dir, task, key, {
      versionNo: index + 1,
      runId: run.id,
      kind: kind === 'text' ? 'text' : 'document',
      name: `multi-${index}`
    })
  })
  store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: assets.map((asset) => asset.id) })
  const link = store.db
    .prepare('SELECT order_id, baseline_version FROM work_order_task_links WHERE task_id = ?')
    .get(task.id) as { order_id: string; baseline_version: number } | undefined
  if (link) {
    createWorkerScope(store, {
      orderId: link.order_id,
      taskId: task.id,
      runId: run.id,
      workerId: `worker-run-${task.id}-${run.id}`,
      workspaceDir: join(dir, 'workers', `${task.id}-${run.id}`)
    })
  }
  store.updateTask({ taskId: task.id, targetArtifactId: assets[0]!.id, actor: 'test' })
  store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user', reason: '提交待验收' })
  store.reviewTask({
    taskId: task.id,
    decision: 'approve',
    actor: 'user',
    feedback: '验收通过',
    candidateArtifactId: assets[0]!.id
  })
  return assets
}

function tasksByTitle(store: AdeStore, projectId: string): Map<string, Task> {
  return new Map(store.listTasks(projectId).map((task) => [task.title, task]))
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '多输入正式产物交接。' },
    intent: { summary: 'A2 交接验证', expectedOutcome: '下游读到精确版本输入' },
    constraints: [],
    criteria: [{
      id: 'report',
      statement: '输入输出可核验',
      required: true,
      method: '本地研究与写作',
      scope: '本项目本工单',
      source: '任务交付',
      target: { kind: 'artifact', deliverable: 'report.md' },
      window: null,
      verifier: 'ceo'
    }],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

let orderSequence = 0

function linkTasksToOrder(
  store: AdeStore,
  projectId: string,
  dir: string,
  tasks: readonly Task[],
  orderId?: string
): string {
  let id = orderId
  if (!id) {
    const created = createWorkOrderProposal(store, {
      projectId,
      content: orderContent(`D5 A2 工单 ${++orderSequence}`)
    })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision
    })
    confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: `d5-a2-order-${orderSequence}`
    })
    id = created.order.id
  }
  for (const task of tasks) {
    linkTask(store, {
      taskId: task.id,
      orderId: id,
      purpose: 'direct',
      criterionIds: ['report']
    })
    // 只有需要产出/共享的源任务需要预建 WorkerScope；下游消费任务保留未领取状态，允许后续 PlanPatch。
    if (!task.execution?.artifactBindings?.length) {
      createWorkerScope(store, {
        orderId: id,
        taskId: task.id,
        workerId: `worker-${task.id}`,
        workspaceDir: join(dir, 'workers', task.id)
      })
    }
  }
  return id
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]]
  const result: T[][] = []
  for (let index = 0; index < items.length; index += 1) {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)]
    for (const tail of permutations(rest)) result.push([items[index]!, ...tail])
  }
  return result
}

describe('D5 A2 · A08 三来源乱序汇合与端口顺序快照', () => {
  it('六种完成顺序都在缺一时不选择/不调用，齐备后只运行一次且快照顺序等于端口声明顺序', async () => {
    for (const order of permutations(['story', 'covers', 'website'] as const)) {
      const { store, projectId, dir } = setup()
      const preview = buildPreview(store, projectId, [
        planItem('story', { execution: rawGenericExecution([{ key: 'package', kind: 'text' }]) }),
        planItem('covers', { execution: rawGenericExecution([{ key: 'manifest', kind: 'document' }]) }),
        planItem('website', { execution: rawGenericExecution([{ key: 'source', kind: 'document' }]) }),
        planItem('integrate', {
          execution: rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
          artifactBindings: {
            storyPackage: { from: 'task', taskKey: 'story', outputKey: 'package' },
            images: { from: 'task', taskKey: 'covers', outputKey: 'manifest' },
            source: { from: 'task', taskKey: 'website', outputKey: 'source' }
          }
        })
      ])
      const confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId })
      linkTasksToOrder(store, projectId, dir, confirmed.createdTasks)
      const tasks = tasksByTitle(store, projectId)
      const integrate = tasks.get('integrate')!
      expect(integrate.execution?.artifactBindings?.map((binding) => binding.port)).toEqual([
        'storyPackage',
        'images',
        'source'
      ])
      expect(store.listTaskDependencies(integrate.id).filter((dep) => (dep.sourceMask & 2) !== 0)).toHaveLength(3)
      expect(confirmed.createdTasks).toHaveLength(4)

      const expectedAssetByPort: Record<string, string> = {}
      for (const [index, sourceKey] of order.entries()) {
        const source = tasks.get(sourceKey)!
        const outputKey = sourceKey === 'story' ? 'package' : sourceKey === 'covers' ? 'manifest' : 'source'
        if (index < order.length - 1) {
          const asset = completeSimpleTask(store, dir, source, outputKey)
          if (sourceKey === 'story') expectedAssetByPort.storyPackage = asset.id
          if (sourceKey === 'covers') expectedAssetByPort.images = asset.id
          if (sourceKey === 'website') expectedAssetByPort.source = asset.id
          expect(evaluateDependency(store, store.getTask(integrate.id)!).satisfied).toBe(false)
          expect(pickReadyTask(store, projectId)?.id).not.toBe(integrate.id)
          continue
        }
        let calls = 0
        const blocked = await runTaskExecutor({
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: dir,
          taskId: integrate.id,
          cliRunnerOverride: async (req) => {
            calls += 1
            return textRunner('不应调用')(req)
          }
        })
        expect(calls).toBe(0)
        expect(blocked.run.status).toBe('failed')
        store.transitionTask({ taskId: integrate.id, toStatus: 'todo', actor: 'user', reason: '恢复待开始继续测试' })

        const finalAsset = completeSimpleTask(store, dir, source, outputKey)
        if (sourceKey === 'story') expectedAssetByPort.storyPackage = finalAsset.id
        if (sourceKey === 'covers') expectedAssetByPort.images = finalAsset.id
        if (sourceKey === 'website') expectedAssetByPort.source = finalAsset.id
      }

      expect(evaluateDependency(store, store.getTask(integrate.id)!).satisfied).toBe(true)
      expect(pickReadyTask(store, projectId)?.id).toBe(integrate.id)
      let calls = 0
      const executed = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: dir,
        taskId: integrate.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return textRunner('三份输入都已齐备')(req)
        }
      })
      expect(calls).toBe(1)
      expect(executed.run.status).toBe('succeeded')
      const snapshot = getArtifactInputSnapshotByOwner(store, 'agent_run', executed.run.id)
      expect(snapshot?.items.map((item) => item.port)).toEqual(['storyPackage', 'images', 'source'])
      expect(snapshot?.items.map((item) => item.artifactId)).toEqual([
        expectedAssetByPort.storyPackage,
        expectedAssetByPort.images,
        expectedAssetByPort.source
      ])
      const snapshotCount = store.db
        .prepare('SELECT COUNT(*) AS n FROM artifact_input_snapshots WHERE task_id = ?')
        .get(integrate.id) as { n: number }
      expect(Number(snapshotCount.n)).toBe(1)
    }
  })

  it('计划校验拒绝未知输出、类型不符、未支持执行器以及同一端口/双重定义', () => {
    const { store, projectId } = setup()
    expect(() => buildPreview(store, projectId, [
      planItem('story', { execution: rawGenericExecution([{ key: 'package', kind: 'text' }]) }),
      planItem('bad', {
        artifactBindings: { p: { from: 'task', taskKey: 'story', outputKey: 'missing' } }
      })
    ])).toThrow(/artifactBindings\.p\.outputKey|没有声明输出/)
    expect(() => buildPreview(store, projectId, [
      planItem('video', { execution: rawGenericExecution([{ key: 'clip', kind: 'document' }]) }),
      planItem('bad', {
        artifactBindings: { p: { from: 'task', taskKey: 'video', outputKey: 'clip' } },
        execution: {
          ...rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
          inputArtifactIds: []
        }
      })
    ])).not.toThrow()
    expect(() => buildPreview(store, projectId, [
      planItem('story', { execution: rawGenericExecution([{ key: 'package', kind: 'text' }]) }),
      planItem('bad', {
        artifactBindings: { p: { from: 'task', taskKey: 'story', outputKey: 'package' } },
        execution: {
          ...rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
          inputArtifactIds: ['ast_imported']
        }
      })
    ])).toThrow(/artifactBindings/)
    expect(() => buildPreview(store, projectId, [
      planItem('story'),
      planItem('bad', {
        artifactBindings: { p: { from: 'task', taskKey: 'story', outputKey: 'delivery' } },
        execution: {
          mode: 'agent',
          executorId: 'video_replication',
          runtimeId: 'cli_codex',
          inputArtifactIds: [],
          expectedOutputs: [{ key: 'delivery', kind: 'video', required: true, acceptanceCriteria: [] }]
        }
      })
    ])).toThrow(/没有声明多输入产物交接能力/)
  })

  it('Workflow 卡使用 workflow.bindings 的 from=task 交接：确认持久化快照，启动前解析为确切资产版本', () => {
    const { store, projectId, dir } = setup()
    const previousPlanning = process.env[WORKFLOW_KIT_PLANNING_ENV]
    const previousStart = process.env[WORKFLOW_KIT_START_ENV]
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    process.env[WORKFLOW_KIT_START_ENV] = '1'
    try {
      const preview = buildPreview(store, projectId, [
        planItem('story', { execution: rawGenericExecution([{ key: 'package', kind: 'text' }]) }),
        planItem('report', {
          taskType: 'research',
          agentRole: 'research',
          execution: {
            mode: 'builtin',
            executorId: 'workflow_kit',
            inputArtifactIds: [],
            expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
            workflow: {
              method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
              bindings: { source: { from: 'task', taskKey: 'story', outputKey: 'package' } },
              selectionReason: 'A2 验证 Workflow 任务绑定交接'
            }
          }
        })
      ])
      confirmPlan(store, { previewToken: preview.previewToken, projectId })
      const tasks = tasksByTitle(store, projectId)
      const story = tasks.get('story')!
      const report = tasks.get('report')!
      linkTasksToOrder(store, projectId, dir, [story, report])
      expect(report.execution?.artifactBindings?.[0]).toMatchObject({
        port: 'source',
        upstreamTaskId: story.id,
        outputKey: 'package',
        expectedKind: 'text'
      })
      expect(evaluateDependency(store, report).satisfied).toBe(false)
      const asset = completeSimpleTask(store, dir, story, 'package')
      expect(evaluateDependency(store, store.getTask(report.id)!).satisfied).toBe(true)
      expect(store.getTask(report.id)?.execution?.artifactBindings?.[0]).toMatchObject({
        approvedArtifactId: asset.id,
        approvedVersion: 1
      })
      const run2 = store.createAgentRun({
        taskId: story.id,
        projectId,
        agentRole: story.agentRole,
        runtimeId: 'cli_codex',
        triggeredBy: 'user',
        status: 'running'
      })
      const v2 = createDocumentAsset(store, dir, story, 'package', {
        versionNo: 2,
        runId: run2.id,
        kind: 'text',
        name: 'v2',
        content: '内容 v2'
      })
      store.updateAgentRun(run2.id, { status: 'succeeded', artifactIds: [v2.id] })
      store.updateTask({ taskId: story.id, targetArtifactId: v2.id, actor: 'user' })
      expect(evaluateDependency(store, store.getTask(report.id)!).satisfied).toBe(false)
      const planId = preview.previewToken
      applyPlanPatch(store, projectId, {
        planId,
        expectedVersion: getPlanConfirmation(store, planId)!.version,
        reason: 'Workflow 绑定换版重新确认',
        changes: [{
          type: 'update_bindings',
          taskKey: 'report',
          artifactBindings: {
            source: { from: 'task', taskKey: 'story', outputKey: 'package' }
          }
        }]
      })
      expect(store.getTask(report.id)?.execution?.artifactBindings?.[0]).toMatchObject({
        approvedArtifactId: v2.id,
        approvedVersion: 2
      })
      expect(evaluateDependency(store, store.getTask(report.id)!).satisfied).toBe(true)
      const started = startWorkflowTask(store, report.id, {} as WorkflowHostDeps)
      expect(started.kind).toBe('rejected')
      if (started.kind === 'rejected') {
        expect(started.code).not.toBe('WORKFLOW_PLAN_CHANGED')
        expect(started.code).toBe('WORKFLOW_NOT_READY')
      }
      expect(store.listWorkflowRuns({ taskId: report.id })).toHaveLength(0)
      expect(asset.id).toBeTruthy()
    } finally {
      if (previousPlanning === undefined) delete process.env[WORKFLOW_KIT_PLANNING_ENV]
      else process.env[WORKFLOW_KIT_PLANNING_ENV] = previousPlanning
      if (previousStart === undefined) delete process.env[WORKFLOW_KIT_START_ENV]
      else process.env[WORKFLOW_KIT_START_ENV] = previousStart
    }
  })

  it('PlanPatch update_bindings 拒绝已有 inputArtifactIds 的任务，避免两个输入来源', () => {
    const { store, projectId, dir } = setup()
    const upstream = store.createTask({
      projectId,
      title: 'source',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    completeSimpleTask(store, dir, upstream, 'delivery')
    const asset = completeSimpleTask(store, dir, upstream, 'delivery')
    void asset
    const target = store.createTask({
      projectId,
      title: 'target',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: {
        ...genericDocumentExecution(),
        inputArtifactIds: [store.getTask(upstream.id)!.targetArtifactId!]
      }
    })
    const planId = 'd5-a2-mutual-exclusion'
    savePlanConfirmation(store, planId, projectId, [upstream.id, target.id])
    savePlanTaskKeys(store, planId, [
      { taskKey: 'source', taskId: upstream.id },
      { taskKey: 'target', taskId: target.id }
    ])
    expect(() => applyPlanPatch(store, projectId, {
      planId,
      expectedVersion: 1,
      reason: '尝试双输入来源',
      changes: [{
        type: 'update_bindings',
        taskKey: 'target',
        artifactBindings: { p: { from: 'task', taskKey: 'source', outputKey: 'delivery' } }
      }]
    })).toThrow(/不能同时存在/)
    expect(getPlanConfirmation(store, planId)?.version).toBe(1)
    expect(store.getTask(target.id)?.execution?.artifactBindings).toBeUndefined()
  })

  it('PlanPatch update_bindings 保持原子性、刷新依赖隐含边和 approved 快照', () => {
    const { store, projectId, dir } = setup()
    const story = store.createTask({
      projectId,
      title: 'story-existing',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    completeSimpleTask(store, dir, story, 'delivery')
    const other = store.createTask({
      projectId,
      title: 'other-existing',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    completeSimpleTask(store, dir, other, 'delivery')
    const planId = 'd5-a2-patch-bindings'
    savePlanConfirmation(store, planId, projectId, [story.id, other.id])
    savePlanTaskKeys(store, planId, [
      { taskKey: 'story', taskId: story.id },
      { taskKey: 'other', taskId: other.id }
    ])
    const integrate = store.createTask({
      projectId,
      title: 'integrate-existing',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    savePlanConfirmation(store, planId, projectId, [story.id, other.id, integrate.id])
    savePlanTaskKeys(store, planId, [
      { taskKey: 'story', taskId: story.id },
      { taskKey: 'other', taskId: other.id },
      { taskKey: 'integrate', taskId: integrate.id }
    ])
    const patch: PlanPatch = {
      planId,
      expectedVersion: 1,
      reason: '刷新输入端口绑定',
      changes: [{
        type: 'update_bindings',
        taskKey: 'integrate',
        artifactBindings: {
          storyPort: { from: 'task', taskKey: 'story', outputKey: 'delivery' }
        }
      }]
    }
    const result = applyPlanPatch(store, projectId, patch)
    expect(result.version).toBe(2)
    expect(getPlanConfirmation(store, planId)?.version).toBe(2)
    const updated = store.getTask(integrate.id)!
    expect(updated.execution?.artifactBindings?.[0]).toMatchObject({
      port: 'storyPort',
      upstreamTaskId: story.id,
      outputKey: 'delivery',
      approvedArtifactId: store.getTask(story.id)?.targetArtifactId
    })
    expect(store.listTaskDependencies(integrate.id).some((dep) =>
      dep.upstreamTaskId === story.id && (dep.sourceMask & 2) !== 0
    )).toBe(true)
  })
})

describe('D5 A2 · 执行灵活性回归', () => {
  it('无 artifactBindings/无 Workflow 的普通任务仍可直接执行；inputRefs 只作参考，不形成强制等待或输入快照', async () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('solo', {
        execution: rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
        inputRefs: ['参考资料：项目背景说明']
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const solo = tasksByTitle(store, projectId).get('solo')!
    expect(solo.execution?.artifactBindings).toBeUndefined()
    expect(solo.inputRefs).toEqual(['参考资料：项目背景说明'])
    expect(evaluateDependency(store, solo).satisfied).toBe(true)
    expect(pickReadyTask(store, projectId)?.id).toBe(solo.id)
    let calls = 0
    const executed = await runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      taskId: solo.id,
      cliRunnerOverride: async (req) => {
        calls += 1
        return textRunner('普通任务自主完成，无需拆分内部步骤')(req)
      }
    })
    expect(calls).toBe(1)
    expect(executed.run.status).toBe('succeeded')
    expect(executed.task.status).toBe('review')
    const snapshots = store.db
      .prepare('SELECT COUNT(*) AS n FROM artifact_input_snapshots WHERE task_id = ?')
      .get(solo.id) as { n: number }
    expect(Number(snapshots.n)).toBe(0)
  })
})

describe('D5 A2 · A09 同上游多端口与异常交接', () => {
  it('同一上游的两个端口按声明顺序读取不同输出；文件缺失/不可用时阻止派发且不撤销上游签收', async () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('source', {
        execution: rawGenericExecution([
          { key: 'first', kind: 'document' },
          { key: 'second', kind: 'text' }
        ])
      }),
      planItem('join', {
        execution: rawGenericExecution([{ key: 'delivery', kind: 'document' }]),
        artifactBindings: {
          secondPort: { from: 'task', taskKey: 'source', outputKey: 'second' },
          firstPort: { from: 'task', taskKey: 'source', outputKey: 'first' }
        }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    const source = tasks.get('source')!
    const join = tasks.get('join')!
    linkTasksToOrder(store, projectId, dir, [source, join])
    const assets = completeMultiOutputTask(store, dir, source, ['first', 'second'])
    const assetByKey = { first: assets[0]!, second: assets[1]! }

    const loaded = loadArtifactInputs(store, join, join.execution!)
    expect(loaded.artifacts.map((artifact) => artifact.id)).toEqual([
      assetByKey.second.id,
      assetByKey.first.id
    ])
    expect(loaded.artifacts.map((artifact) => artifact.content)).toEqual([
      `内容 ${source.id} second`,
      `内容 ${source.id} first`
    ])

    // 同一上游多个端口只产生一个等待依赖边，端口各自解析。
    expect(store.listTaskDependencies(join.id).filter((dep) => dep.upstreamTaskId === source.id)).toHaveLength(1)

    rmSync(assetByKey.second.filePath, { force: true })
    let calls = 0
    const result = await runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => {
        calls += 1
        return textRunner('不应调用')(req)
      }
    })
    expect(calls).toBe(0)
    expect(result.run.status).toBe('failed')
    expect(store.getTask(source.id)?.status).toBe('done')
  })

  it('绑定资产含占位镜头时依赖门禁拒绝，不能进入派发', () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('source'),
      planItem('join', {
        artifactBindings: { p: { from: 'task', taskKey: 'source', outputKey: 'delivery' } }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    const source = tasks.get('source')!
    const join = tasks.get('join')!
    linkTasksToOrder(store, projectId, dir, [source, join])
    const asset = completeSimpleTask(store, dir, source, 'delivery')
    store.db
      .prepare('UPDATE assets SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ outputKey: 'delivery', placeholderShotIds: ['shot-placeholder-3'] }), asset.id)
    const decision = evaluateDependency(store, store.getTask(join.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.detail).toContain('占位镜头')
    expect(pickReadyTask(store, projectId)?.id).not.toBe(join.id)
    expect(store.getTask(source.id)?.status).toBe('done')
  })

  it('上游经 raw updateTaskStatus 完成时仍冻结下游绑定批准', () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('source'),
      planItem('join', {
        artifactBindings: { p: { from: 'task', taskKey: 'source', outputKey: 'delivery' } }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    const source = tasks.get('source')!
    const join = tasks.get('join')!
    linkTasksToOrder(store, projectId, dir, [source, join])
    const asset = createDocumentAsset(store, dir, source, 'delivery')
    store.updateTask({ taskId: source.id, targetArtifactId: asset.id, actor: 'user' })
    store.updateTaskStatus(source.id, 'done')
    expect(store.getTask(join.id)?.execution?.artifactBindings?.[0]).toMatchObject({
      approvedArtifactId: asset.id,
      approvedVersion: 1
    })
  })

  it('上游输出不可用时依赖门禁拒绝且不调用执行器；上游签收保持', async () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('source'),
      planItem('join', {
        artifactBindings: { p: { from: 'task', taskKey: 'source', outputKey: 'delivery' } }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    const source = tasks.get('source')!
    const join = tasks.get('join')!
    linkTasksToOrder(store, projectId, dir, [source, join])
    const asset = completeSimpleTask(store, dir, source, 'delivery')
    store.db.prepare("UPDATE assets SET verification_status = 'unplayable' WHERE id = ?").run(asset.id)
    const decision = evaluateDependency(store, store.getTask(join.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockers.length).toBeGreaterThan(0)
    let calls = 0
    const result = await runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => {
        calls += 1
        return textRunner('不应调用')(req)
      }
    })
    expect(calls).toBe(0)
    expect(result.run.status).toBe('failed')
    expect(store.getTask(source.id)?.status).toBe('done')
  })
})

describe('D5 A2 · A2-03 输入端口增量更新', () => {
  function setupPartialPatchPlan() {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('A'),
      planItem('B'),
      planItem('C'),
      planItem('B2'),
      planItem('C2'),
      planItem('D', {
        artifactBindings: {
          story: { from: 'task', taskKey: 'A', outputKey: 'delivery' },
          cover: { from: 'task', taskKey: 'B', outputKey: 'delivery' },
          website: { from: 'task', taskKey: 'C', outputKey: 'delivery' }
        }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    linkTasksToOrder(store, projectId, dir, [...tasks.values()])
    for (const key of ['A', 'B', 'C', 'B2', 'C2']) {
      completeSimpleTask(store, dir, tasks.get(key)!, 'delivery')
    }
    return { store, projectId, dir, planId: preview.previewToken, tasks, D: tasks.get('D')! }
  }

  it('A2-R06/R07 只修改一个端口时其他端口、依赖与旧批准完整保留；其他端口已换版不会被自动批准', () => {
    const fx = setupPartialPatchPlan()
    const initial = fx.store.getTask(fx.D.id)!
    expect(initial.execution?.artifactBindings?.map((binding) => binding.port)).toEqual(['story', 'cover', 'website'])
    const storyApprovedBefore = initial.execution?.artifactBindings?.find((binding) => binding.port === 'story')
    expect(storyApprovedBefore?.approvedArtifactId).toBeTruthy()

    // 另一个未修改端口的上游已经换版：本次只改 cover，不能顺带批准 story 的新版本。
    const run = fx.store.createAgentRun({
      taskId: fx.tasks.get('A')!.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'user',
      status: 'running'
    })
    const aV2 = createDocumentAsset(fx.store, fx.dir, fx.tasks.get('A')!, 'delivery', {
      versionNo: 2,
      runId: run.id,
      name: 'a-v2',
      content: 'A v2'
    })
    fx.store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: [aV2.id] })
    fx.store.updateTask({ taskId: fx.tasks.get('A')!.id, targetArtifactId: aV2.id, actor: 'user' })

    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: getPlanConfirmation(fx.store, fx.planId)!.version,
      reason: '只替换封面来源',
      changes: [{
        type: 'update_bindings',
        taskKey: 'D',
        artifactBindings: { cover: { from: 'task', taskKey: 'B2', outputKey: 'delivery' } }
      }]
    })
    const updated = fx.store.getTask(fx.D.id)!
    expect(updated.execution?.artifactBindings?.map((binding) => binding.port)).toEqual(['story', 'cover', 'website'])
    const byPort = new Map(updated.execution!.artifactBindings!.map((binding) => [binding.port, binding]))
    expect(byPort.get('cover')?.upstreamTaskId).toBe(fx.tasks.get('B2')!.id)
    expect(byPort.get('website')?.upstreamTaskId).toBe(fx.tasks.get('C')!.id)
    expect(byPort.get('story')?.upstreamTaskId).toBe(fx.tasks.get('A')!.id)
    expect(byPort.get('story')?.approvedArtifactId).toBe(storyApprovedBefore?.approvedArtifactId)
    const depIds = fx.store.listTaskDependencies(fx.D.id)
      .filter((dep) => (dep.sourceMask & 2) !== 0)
      .map((dep) => dep.upstreamTaskId)
    expect(depIds).toEqual(expect.arrayContaining([
      fx.tasks.get('A')!.id,
      fx.tasks.get('B2')!.id,
      fx.tasks.get('C')!.id
    ]))
    expect(depIds).not.toContain(fx.tasks.get('B')!.id)
    const decision = evaluateDependency(fx.store, updated)
    expect(decision.satisfied).toBe(false)
    expect(decision.detail).toContain('已换版')
  })

  it('A2-R08 同一补丁连续多次 update_bindings 修改不同端口时全部生效，删除端口需显式声明', () => {
    const fx = setupPartialPatchPlan()
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: getPlanConfirmation(fx.store, fx.planId)!.version,
      reason: '同一补丁更新两个端口',
      changes: [
        {
          type: 'update_bindings',
          taskKey: 'D',
          artifactBindings: { cover: { from: 'task', taskKey: 'B2', outputKey: 'delivery' } }
        },
        {
          type: 'update_bindings',
          taskKey: 'D',
          artifactBindings: { website: { from: 'task', taskKey: 'C2', outputKey: 'delivery' } }
        }
      ]
    })
    const updated = fx.store.getTask(fx.D.id)!
    const byPort = new Map(updated.execution!.artifactBindings!.map((binding) => [binding.port, binding]))
    expect(byPort.get('cover')?.upstreamTaskId).toBe(fx.tasks.get('B2')!.id)
    expect(byPort.get('website')?.upstreamTaskId).toBe(fx.tasks.get('C2')!.id)
    expect(byPort.get('story')?.upstreamTaskId).toBe(fx.tasks.get('A')!.id)

    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: getPlanConfirmation(fx.store, fx.planId)!.version,
      reason: '显式删除封面端口',
      changes: [{ type: 'update_bindings', taskKey: 'D', removePorts: ['cover'] }]
    })
    const afterRemove = fx.store.getTask(fx.D.id)!
    expect(afterRemove.execution?.artifactBindings?.map((binding) => binding.port)).toEqual(['story', 'website'])
    expect(fx.store.listTaskDependencies(fx.D.id)
      .filter((dep) => (dep.sourceMask & 2) !== 0)
      .map((dep) => dep.upstreamTaskId)).not.toContain(fx.tasks.get('B2')!.id)
  })
})

function setupPlanWithDoneUpstream(): {
  store: AdeStore
  projectId: string
  dir: string
  planId: string
  orderId: string
  upstream: Task
  v1Asset: Asset
} {
  const { store, projectId, dir } = setup()
  const upstream = store.createTask({
    projectId,
    title: 'upstream',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const orderId = linkTasksToOrder(store, projectId, dir, [upstream])
  const v1Asset = completeSimpleTask(store, dir, upstream, 'delivery')
  const planId = 'd5-a2-versioning'
  savePlanConfirmation(store, planId, projectId, [upstream.id])
  savePlanTaskKeys(store, planId, [{ taskKey: 'upstream', taskId: upstream.id }])
  return { store, projectId, dir, planId, orderId, upstream, v1Asset }
}

function addDownstream(fx: ReturnType<typeof setupPlanWithDoneUpstream>, key = 'join'): Task {
  const item: ManagerPlanItem = {
    key,
    title: key,
    deliverable: '交付物',
    description: '消费上游输出',
    taskType: 'general' as TaskType,
    agentRole: 'coordinator',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution: genericDocumentExecution(),
    artifactBindings: {
      deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' }
    }
  }
  const version = getPlanConfirmation(fx.store, fx.planId)?.version ?? 1
  applyPlanPatch(fx.store, fx.projectId, {
    planId: fx.planId,
    expectedVersion: version,
    reason: '新增消费卡',
    changes: [{ type: 'add_task', item }]
  })
  const created = tasksByTitle(fx.store, fx.projectId).get(key)!
  linkTasksToOrder(fx.store, fx.projectId, fx.dir, [created], fx.orderId)
  return created
}

function bumpUpstreamVersion(fx: ReturnType<typeof setupPlanWithDoneUpstream>, versionNo: number): Asset {
  const run = fx.store.createAgentRun({
    taskId: fx.upstream.id,
    projectId: fx.projectId,
    agentRole: fx.upstream.agentRole,
    runtimeId: 'cli_codex',
    triggeredBy: 'user',
    status: 'running'
  })
  const asset = createDocumentAsset(fx.store, fx.dir, fx.upstream, 'delivery', {
    versionNo,
    runId: run.id,
    name: `v${versionNo}`,
    content: `内容 v${versionNo}`
  })
  fx.store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: [asset.id] })
  fx.store.updateTask({ taskId: fx.upstream.id, targetArtifactId: asset.id, actor: 'user' })
  return asset
}


describe('D5 A2 · A2-02 / A2-05 快照与共享撤权', () => {
  it('A2-R04 有正式绑定但当前候选运行快照缺失时阻止签收', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认 v1',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('绑定任务交付')(req)
    })
    expect(executed.run.status).toBe('succeeded')
    fx.store.db.prepare('DELETE FROM artifact_input_snapshots WHERE owner_kind = ? AND owner_id = ?')
      .run('agent_run', executed.run.id)
    expect(() => fx.store.reviewTask({
      taskId: join.id,
      decision: 'approve',
      actor: 'user',
      feedback: '缺少快照'
    })).toThrow(/INPUT_SNAPSHOT_MISSING|快照/)
    expect(fx.store.getTask(join.id)?.status).toBe('review')
  })

  it('A2-R05 快照属于其他运行时不能替代当前候选运行快照', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认 v1',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('绑定任务交付')(req)
    })
    fx.store.db.prepare('UPDATE artifact_input_snapshots SET owner_id = ? WHERE owner_kind = ? AND owner_id = ?')
      .run('run-other', 'agent_run', executed.run.id)
    expect(() => fx.store.reviewTask({
      taskId: join.id,
      decision: 'approve',
      actor: 'user',
      feedback: '快照错配'
    })).toThrow(/INPUT_SNAPSHOT_MISSING|快照/)
    expect(fx.store.getTask(join.id)?.status).toBe('review')
  })

  it('A2-R11 共享记录仍为 active 但版本依据已失效时阻止交接', () => {
    const fx = setupPartialPatchPlanForShare()
    const target = fx.target
    const execution = target.execution!
    const cleared = {
      ...execution,
      artifactBindings: execution.artifactBindings!.map((binding) => ({
        port: binding.port,
        upstreamTaskId: binding.upstreamTaskId,
        outputKey: binding.outputKey,
        expectedKind: binding.expectedKind
      }))
    }
    fx.store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
      .run(JSON.stringify(cleared), target.id)
    const asset = fx.store.getAsset(fx.sourceAssetId)!
    fx.store.db.prepare('UPDATE assets SET sha256 = ? WHERE id = ?').run('b'.repeat(64), asset.id)
    const decision = evaluateDependency(fx.store, fx.store.getTask(target.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockedReason).toBe('输入共享授权不足')
    expect(decision.detail).toContain('共享')
  })

  it('A2-R12 运行期间撤销共享授权后，后续读取被拒绝', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认 v1',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    const share = listWorkerArtifactShares(fx.store, { targetTaskId: join.id, artifactId: fx.v1Asset.id })
      .find((entry) => entry.state === 'active')
    expect(share).toBeTruthy()
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => {
        revokeWorkerArtifactShare(fx.store, {
          shareId: share!.id,
          actor: 'ceo',
          reason: '运行期间撤销共享'
        })
        return textRunner('共享已撤销后的读取')(req)
      }
    })
    expect(executed.run.status).toBe('failed')
    expect(executed.run.errorMessage).toContain('INPUT_SHARE_DENIED')
    expect(fx.store.getTask(join.id)?.status).not.toBe('review')
  })
})

function setupPartialPatchPlanForShare(): {
  store: AdeStore
  projectId: string
  planId: string
  target: Task
  sourceAssetId: string
} {
  const { store, projectId, dir } = setup()
  const preview = buildPreview(store, projectId, [
    planItem('source'),
    planItem('target', {
      artifactBindings: { p: { from: 'task', taskKey: 'source', outputKey: 'delivery' } }
    })
  ])
  confirmPlan(store, { previewToken: preview.previewToken, projectId })
  const tasks = tasksByTitle(store, projectId)
  const source = tasks.get('source')!
  const target = tasks.get('target')!
  linkTasksToOrder(store, projectId, dir, [source, target])
  const asset = completeSimpleTask(store, dir, source, 'delivery')
  return { store, projectId, planId: preview.previewToken, target, sourceAssetId: asset.id }
}

describe('D5 A2 · A2-06 / A2-07 共享重新授权与动态任务补建', () => {
  function addUnlinkedDownstream(fx: ReturnType<typeof setupPlanWithDoneUpstream>, key: string): Task {
    const item: ManagerPlanItem = {
      key,
      title: key,
      deliverable: '交付物',
      description: '动态追加的下游消费任务',
      taskType: 'general' as TaskType,
      agentRole: 'coordinator',
      accountTrackId: null,
      accountName: null,
      accountStage: null,
      skuId: null,
      skuCode: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      executorSupported: true,
      execution: genericDocumentExecution(),
      artifactBindings: {
        deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' }
      }
    }
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: getPlanConfirmation(fx.store, fx.planId)!.version,
      reason: `动态追加 ${key}`,
      changes: [{ type: 'add_task', item }]
    })
    return tasksByTitle(fx.store, fx.projectId).get(key)!
  }

  it('A2-R13 共享撤销后重新授权，新运行使用新授权正常执行', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const first = listWorkerArtifactShares(fx.store, { targetTaskId: join.id, artifactId: fx.v1Asset.id })
      .find((share) => share.state === 'active')!
    expect(first).toBeTruthy()
    revokeWorkerArtifactShare(fx.store, { shareId: first.id, actor: 'ceo', reason: '先撤销' })
    const regranted = shareWorkerArtifact(fx.store, {
      sourceScopeId: first.sourceScopeId,
      artifactId: fx.v1Asset.id,
      targetTaskId: join.id
    })
    expect(regranted.created).toBe(true)
    expect(regranted.share.id).not.toBe(first.id)
    expect(regranted.share.state).toBe('active')
    expect(evaluateDependency(fx.store, fx.store.getTask(join.id)!).satisfied).toBe(true)
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('使用重新授权后的共享执行')(req)
    })
    expect(executed.run.status, executed.run.errorMessage ?? undefined).toBe('succeeded')
    expect(executed.task.status).toBe('review')
    const snapshot = getArtifactInputSnapshotByOwner(fx.store, 'agent_run', executed.run.id)
    expect(snapshot?.items[0]?.shareId).toBe(regranted.share.id)
  })

  it('A2-R14 多次撤销和重新授权后只使用本次有效授权', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    let active = listWorkerArtifactShares(fx.store, { targetTaskId: join.id, artifactId: fx.v1Asset.id })
      .find((share) => share.state === 'active')!
    let latestId = active.id
    for (let round = 0; round < 3; round += 1) {
      revokeWorkerArtifactShare(fx.store, { shareId: active.id, actor: 'ceo', reason: `第 ${round + 1} 次撤销` })
      const next = shareWorkerArtifact(fx.store, {
        sourceScopeId: active.sourceScopeId,
        artifactId: fx.v1Asset.id,
        targetTaskId: join.id
      })
      expect(next.created).toBe(true)
      latestId = next.share.id
      active = next.share
    }
    const activeShares = listWorkerArtifactShares(fx.store, {
      targetTaskId: join.id,
      artifactId: fx.v1Asset.id
    }).filter((share) => share.state === 'active')
    expect(activeShares).toHaveLength(1)
    expect(activeShares[0]?.id).toBe(latestId)
    expect(evaluateDependency(fx.store, fx.store.getTask(join.id)!).satisfied).toBe(true)
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('多轮重新授权后执行')(req)
    })
    expect(executed.run.status, executed.run.errorMessage ?? undefined).toBe('succeeded')
    expect(getArtifactInputSnapshotByOwner(fx.store, 'agent_run', executed.run.id)?.items[0]?.shareId)
      .toBe(latestId)
  })

  it('A2-R15 运行期间撤销原授权后重新授权，旧运行不能继承新授权', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const first = listWorkerArtifactShares(fx.store, { targetTaskId: join.id, artifactId: fx.v1Asset.id })
      .find((share) => share.state === 'active')!
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => {
        revokeWorkerArtifactShare(fx.store, { shareId: first.id, actor: 'ceo', reason: '运行期间撤销' })
        shareWorkerArtifact(fx.store, {
          sourceScopeId: first.sourceScopeId,
          artifactId: fx.v1Asset.id,
          targetTaskId: join.id
        })
        return textRunner('旧运行不应继承新授权')(req)
      }
    })
    expect(executed.run.status).toBe('failed')
    expect(executed.run.errorMessage).toContain('INPUT_SHARE_DENIED')
    expect(executed.run.errorMessage).toContain(first.id)
  })

  it('A2-R16 上游完成后动态追加下游并在之后建立工单关联，自动补齐合法共享', () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addUnlinkedDownstream(fx, 'join')
    expect(listWorkerArtifactShares(fx.store, { targetTaskId: join.id })).toHaveLength(0)
    const blocked = evaluateDependency(fx.store, fx.store.getTask(join.id)!)
    expect(blocked.satisfied).toBe(false)
    expect(blocked.detail).toContain('工单')
    linkTask(fx.store, {
      taskId: join.id,
      orderId: fx.orderId,
      purpose: 'direct',
      criterionIds: ['report']
    })
    const active = listWorkerArtifactShares(fx.store, { targetTaskId: join.id, artifactId: fx.v1Asset.id })
      .filter((share) => share.state === 'active')
    expect(active).toHaveLength(1)
    expect(evaluateDependency(fx.store, fx.store.getTask(join.id)!).satisfied).toBe(true)
  })

  it('A2-R17 动态追加多个消费任务，建立工单关联后各自获得正确共享', () => {
    const fx = setupPlanWithDoneUpstream()
    const first = addUnlinkedDownstream(fx, 'join-a')
    const second = addUnlinkedDownstream(fx, 'join-b')
    for (const task of [first, second]) {
      linkTask(fx.store, {
        taskId: task.id,
        orderId: fx.orderId,
        purpose: 'direct',
        criterionIds: ['report']
      })
    }
    const sharesA = listWorkerArtifactShares(fx.store, { targetTaskId: first.id })
      .filter((share) => share.state === 'active')
    const sharesB = listWorkerArtifactShares(fx.store, { targetTaskId: second.id })
      .filter((share) => share.state === 'active')
    expect(sharesA).toHaveLength(1)
    expect(sharesB).toHaveLength(1)
    expect(sharesA[0]?.artifactId).toBe(fx.v1Asset.id)
    expect(sharesB[0]?.artifactId).toBe(fx.v1Asset.id)
    expect(sharesA[0]?.id).not.toBe(sharesB[0]?.id)
    expect(evaluateDependency(fx.store, fx.store.getTask(first.id)!).satisfied).toBe(true)
    expect(evaluateDependency(fx.store, fx.store.getTask(second.id)!).satisfied).toBe(true)
  })

  it('A2-R18 已明确撤销的共享不会因再次触发工单关联检查而自动恢复', () => {
    const fx = setupPlanWithDoneUpstream()
    const revokedTarget = addUnlinkedDownstream(fx, 'join-revoked')
    linkTask(fx.store, {
      taskId: revokedTarget.id,
      orderId: fx.orderId,
      purpose: 'direct',
      criterionIds: ['report']
    })
    const first = listWorkerArtifactShares(fx.store, { targetTaskId: revokedTarget.id })
      .find((share) => share.state === 'active')!
    revokeWorkerArtifactShare(fx.store, { shareId: first.id, actor: 'ceo', reason: '明确撤销' })
    const other = addUnlinkedDownstream(fx, 'join-other')
    linkTask(fx.store, {
      taskId: other.id,
      orderId: fx.orderId,
      purpose: 'direct',
      criterionIds: ['report']
    })
    ensureArtifactBindingSharesForProject(fx.store, fx.projectId)
    const revokedShares = listWorkerArtifactShares(fx.store, { targetTaskId: revokedTarget.id })
    expect(revokedShares).toHaveLength(1)
    expect(revokedShares[0]?.state).toBe('revoked')
    expect(listWorkerArtifactShares(fx.store, { targetTaskId: other.id })
      .filter((share) => share.state === 'active')).toHaveLength(1)
    expect(evaluateDependency(fx.store, fx.store.getTask(revokedTarget.id)!).satisfied).toBe(false)
  })

  it('A2-R19 重复触发共享补建不产生重复有效记录', () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    expect(listWorkerArtifactShares(fx.store, { targetTaskId: join.id })
      .filter((share) => share.state === 'active')).toHaveLength(1)
    ensureArtifactBindingSharesForProject(fx.store, fx.projectId)
    ensureArtifactBindingSharesForProject(fx.store, fx.projectId)
    ensureArtifactBindingSharesForProject(fx.store, fx.projectId)
    expect(listWorkerArtifactShares(fx.store, { targetTaskId: join.id })
      .filter((share) => share.state === 'active')).toHaveLength(1)
  })
})

describe('D5 A2 · A10 上游换版时间点', () => {
  it('初始计划的上游先签收 v1，未领取前再换版：旧输入批准失效并阻塞', () => {
    const { store, projectId, dir } = setup()
    const preview = buildPreview(store, projectId, [
      planItem('story'),
      planItem('join', {
        artifactBindings: { p: { from: 'task', taskKey: 'story', outputKey: 'delivery' } }
      })
    ])
    confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const tasks = tasksByTitle(store, projectId)
    const story = tasks.get('story')!
    const join = tasks.get('join')!
    linkTasksToOrder(store, projectId, dir, [story, join])
    expect(join.execution?.artifactBindings?.[0]?.approvedArtifactId).toBeUndefined()
    const v1 = completeSimpleTask(store, dir, story, 'delivery')
    expect(store.getTask(join.id)?.execution?.artifactBindings?.[0]).toMatchObject({
      approvedArtifactId: v1.id,
      approvedVersion: 1
    })
    const run = store.createAgentRun({
      taskId: story.id,
      projectId,
      agentRole: story.agentRole,
      runtimeId: 'cli_codex',
      triggeredBy: 'user',
      status: 'running'
    })
    const v2 = createDocumentAsset(store, dir, story, 'delivery', {
      versionNo: 2,
      runId: run.id,
      name: 'v2',
      content: '内容 v2'
    })
    store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: [v2.id] })
    store.updateTask({ taskId: story.id, targetArtifactId: v2.id, actor: 'user' })
    const decision = evaluateDependency(store, store.getTask(join.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockedReason).toBe('输入已换版')
    expect(pickReadyTask(store, projectId)?.id).not.toBe(join.id)
  })

  it('领取前换版：未启动卡显示输入已换版并阻塞；重新确认后推进', () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const approved = join.execution?.artifactBindings?.[0]
    expect(approved).toMatchObject({
      port: 'deliverablePort',
      approvedArtifactId: fx.v1Asset.id,
      approvedVersion: 1
    })
    const v2 = bumpUpstreamVersion(fx, 2)
    const decision = evaluateDependency(fx.store, fx.store.getTask(join.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockedReason).toBe('输入已换版')
    expect(decision.detail).toContain('已换版')
    expect(pickReadyTask(fx.store, fx.projectId)?.id).not.toBe(join.id)

    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认最新输入版本',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: {
          deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' }
        }
      }]
    })
    const refreshed = fx.store.getTask(join.id)!
    expect(refreshed.execution?.artifactBindings?.[0]).toMatchObject({
      approvedArtifactId: v2.id,
      approvedVersion: 2
    })
    expect(evaluateDependency(fx.store, refreshed).satisfied).toBe(true)
  })

  it('握手中换版：领取事务复核快照失败，零模型调用、零新运行、任务保持未启动', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const v2 = bumpUpstreamVersion(fx, 2)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认 v2',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    expect(fx.store.getTask(join.id)?.execution?.artifactBindings?.[0]?.approvedArtifactId).toBe(v2.id)
    let calls = 0
    await expect(runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      beforeClaim: () => {
        bumpUpstreamVersion(fx, 3)
      },
      cliRunnerOverride: async (req) => {
        calls += 1
        return textRunner('不应调用')(req)
      }
    })).rejects.toThrow(/INPUT_VERSION_STALE|已换版|已变化/)
    expect(calls).toBe(0)
    expect(fx.store.listAgentRuns(join.id)).toHaveLength(0)
    expect(fx.store.getTask(join.id)?.status).toBe('todo')
  })

  it('启动后换版：旧运行快照与费用保留，但旧快照不能再作为新组合签收', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认当前 v1',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('基于 v1 的组合交付')(req)
    })
    expect(executed.run.status).toBe('succeeded')
    expect(executed.task.status).toBe('review')
    const snapshotBefore = getArtifactInputSnapshotByOwner(fx.store, 'agent_run', executed.run.id)
    expect(snapshotBefore?.items[0]?.artifactId).toBe(fx.v1Asset.id)

    const v2 = bumpUpstreamVersion(fx, 2)
    expect(() => fx.store.reviewTask({
      taskId: join.id,
      decision: 'approve',
      actor: 'user',
      feedback: '尝试验收旧快照'
    })).toThrow(/已换版|INPUT_VERSION_STALE/)
    expect(fx.store.getTask(join.id)?.status).toBe('review')
    expect(fx.store.listAuditLogs(fx.projectId, 100, join.id).some((row) =>
      row.action === 'task.review_blocked' && /已换版|INPUT_VERSION_STALE/.test(row.reason ?? '')
    )).toBe(true)
    expect(getArtifactInputSnapshotByOwner(fx.store, 'agent_run', executed.run.id)?.items[0]?.artifactId)
      .toBe(fx.v1Asset.id)
    expect(v2.id).not.toBe(fx.v1Asset.id)
  })

  it('启动后运行期间上游换版：旧快照运行可继续完成，但旧组合仍不能作为新版本签收', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const version = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: version,
      reason: '确认 v1 后启动',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    let bumped = false
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => {
        if (!bumped) {
          bumped = true
          bumpUpstreamVersion(fx, 2)
        }
        return textRunner('运行期间上游换版，仍按 v1 快照完成本次旧运行')(req)
      }
    })
    expect(bumped).toBe(true)
    expect(executed.run.status, executed.run.errorMessage ?? undefined).toBe('succeeded')
    expect(executed.task.status).toBe('review')
    const snapshot = getArtifactInputSnapshotByOwner(fx.store, 'agent_run', executed.run.id)
    expect(snapshot?.items[0]?.artifactId).toBe(fx.v1Asset.id)
    expect(() => fx.store.reviewTask({
      taskId: join.id,
      decision: 'approve',
      actor: 'user',
      feedback: '旧快照不能冒充 v2'
    })).toThrow(/已换版|INPUT_VERSION_STALE/)
    expect(fx.store.getTask(join.id)?.status).toBe('review')
  })

  it('已签收后上游换版：保留历史签收且无自动重跑，新修订可引用新版本', async () => {
    const fx = setupPlanWithDoneUpstream()
    const join = addDownstream(fx)
    const acceptedVersion = getPlanConfirmation(fx.store, fx.planId)!.version
    applyPlanPatch(fx.store, fx.projectId, {
      planId: fx.planId,
      expectedVersion: acceptedVersion,
      reason: '确认 v1 以签收',
      changes: [{
        type: 'update_bindings',
        taskKey: 'join',
        artifactBindings: { deliverablePort: { from: 'task', taskKey: 'upstream', outputKey: 'delivery' } }
      }]
    })
    const executed = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: join.id,
      cliRunnerOverride: async (req) => textRunner('基于 v1 的组合交付')(req)
    })
    expect(executed.run.status).toBe('succeeded')
    fx.store.reviewTask({
      taskId: join.id,
      decision: 'approve',
      actor: 'user',
      feedback: 'v1 组合签收'
    })
    expect(fx.store.getTask(join.id)?.status).toBe('done')
    const runsBefore = fx.store.listAgentRuns(join.id).length
    const v2 = bumpUpstreamVersion(fx, 2)
    expect(fx.store.getTask(join.id)?.status).toBe('done')
    expect(fx.store.listAgentRuns(join.id)).toHaveLength(runsBefore)
    const revision = addDownstream(fx, 'join-revision')
    expect(revision.status).toBe('todo')
    expect(revision.execution?.artifactBindings?.[0]).toMatchObject({
      approvedArtifactId: v2.id,
      approvedVersion: 2
    })
    expect(evaluateDependency(fx.store, revision).satisfied).toBe(true)
    expect(fx.store.getTask(join.id)?.status).toBe('done')
  })
})

it('real source Task/Run through host executor binds both exact outputs into confirmed article-production from:task (synthetic HTTPS fixture)', async()=>{
  const {store,projectId,dir}=setup()
  const previousPlanning=process.env[WORKFLOW_KIT_PLANNING_ENV],previousStart=process.env[WORKFLOW_KIT_START_ENV]
  process.env[WORKFLOW_KIT_PLANNING_ENV]='1';process.env[WORKFLOW_KIT_START_ENV]='1'
  try{
    const outs=(keys:string[])=>keys.map(key=>({key,kind:'text',required:true,acceptanceCriteria:[]}))
    const preview=buildPreview(store,projectId,[planItem('source',{taskType:'research',agentRole:'research',execution:{mode:'builtin',executorId:'govuk_source_capture',inputArtifactIds:[],expectedOutputs:outs(['sourceMaterial','sourceEvidence'])}}),planItem('article',{taskType:'content',agentRole:'creative',dependsOnKey:'source',execution:{mode:'builtin',executorId:'workflow_kit',inputArtifactIds:[],expectedOutputs:[...outs(['articleCandidate','sourceReview']),{key:'reviewPassed',kind:'structured_data',required:true,acceptanceCriteria:[]}],workflow:{method:{source:'kit',kitId:'article-production',version:'1.0.0'},bindings:{sourceMaterial:{from:'task',taskKey:'source',outputKey:'sourceMaterial'},sourceEvidence:{from:'task',taskKey:'source',outputKey:'sourceEvidence'}},selectionReason:'explicit source task'}}})])
    confirmPlan(store,{previewToken:preview.previewToken,projectId})
    const tasks=tasksByTitle(store,projectId),source=tasks.get('source')!,article=tasks.get('article')!
    linkTasksToOrder(store,projectId,dir,[source,article])
    expect(evaluateDependency(store,article).satisfied).toBe(false)
    const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
    grantBrowserSourceAuthorization(store,{projectId,taskId:source.id,origins:['https://www.gov.uk'],purpose:GOVUK_SCHOOL_POLICY_PURPOSE,evidenceRef:'synthetic explicit CEO approval',evidenceHash:sha('synthetic approval only')})
    const run=await runTaskExecutor({store,guardrails:new GuardrailEngine(store,getToolSpec),dataDir:dir,taskId:source.id,govukSourceCaptureOverride:async i=>{await i.revalidate();const raw=Buffer.from(`<main><h1>School admission</h1><p>${'Read the official guide before applying. '.repeat(5)}</p></main>`),sourceMaterial=deriveGovukSourceMaterial(raw),retrievedAt=new Date().toISOString(),rawSha256=sha(raw);return{raw,rawSha256,sourceMaterial,materialSha256:sha(sourceMaterial),retrievedAt,peerAddress:'8.8.8.8',sourceEvidence:[{sourceId:'govuk',canonicalUrl:GOVUK_SCHOOL_SOURCE_URL,retrievedAt,evidenceHash:rawSha256,permission:'public_authorized'}]}}})
    expect(run.run.status).toBe('succeeded');expect(run.task.status).toBe('review');expect(evaluateDependency(store,article).satisfied).toBe(false)
    store.reviewTask({taskId:source.id,decision:'approve',actor:'user',feedback:'synthetic QA source reviewed; no publishing'})
    const updated=store.getTask(article.id)!
    expect(evaluateDependency(store,updated),JSON.stringify({gate:evaluateDependency(store,updated),execution:updated.execution})).toMatchObject({satisfied:true})
    const bindings=updated.execution?.artifactBindings??[]
    expect(bindings).toHaveLength(2)
    for(const binding of bindings){const asset=store.getAsset(binding.approvedArtifactId!)!;expect(asset.runId).toBe(run.run.id);expect(binding.approvedVersion).toBe(asset.versionNo);expect(JSON.parse(asset.metadataJson).outputKey).toBe(binding.outputKey);expect(sha(readFileSync(asset.filePath))).toBe(asset.sha256)}
    // Real workflow start gate sees exact resolved from:task inputs. No model/runtime in this fixture.
    const started=startWorkflowTask(store,article.id,{} as WorkflowHostDeps);expect(started.kind).toBe('rejected');if(started.kind==='rejected')expect(started.code).toBe('WORKFLOW_NOT_READY')
  }finally{if(previousPlanning===undefined)delete process.env[WORKFLOW_KIT_PLANNING_ENV];else process.env[WORKFLOW_KIT_PLANNING_ENV]=previousPlanning;if(previousStart===undefined)delete process.env[WORKFLOW_KIT_START_ENV];else process.env[WORKFLOW_KIT_START_ENV]=previousStart}
})