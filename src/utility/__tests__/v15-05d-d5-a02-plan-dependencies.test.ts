import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CreateTaskInput, Task, TaskExecution } from '../../shared/contracts'
import { mergedDependencyKeys } from '../../shared/dependency-keys'
import type { ManagerPlanProposal } from '../../shared/manager-contracts'
import { canAutoExecute, classifyExecution } from '../../shared/execution'
import { parseProposedExecution } from '../../shared/execution'
import { parseManagerAction, parseManagerTurn } from '../bot/manager-actions'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { validatePlanGraph } from '../coordinator/plan-graph'
import { applyPlanPatch } from '../coordinator/plan-patch'
import { confirmPlan, previewPlanWithRuntime } from '../coordinator/planner'
import type { runStructuredCli } from '../runtime/cli-runner'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { AdeStore } from '../db/store'

const stores: AdeStore[] = []

afterEach(() => {
  delete process.env[WORKFLOW_KIT_PLANNING_ENV]
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
})

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: 'D5 A02',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  return { store, projectId: project.id }
}

function genericExecution(kind: 'text' | 'document' = 'document'): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind, required: true, acceptanceCriteria: [] }]
  }
}

function baseItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'task',
    title: '任务',
    deliverable: '报告',
    description: '生成可核验的报告',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericExecution(),
    ...overrides
  }
}

function taskItem(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return baseItem({ key, title: key, ...overrides })
}

function parseProposal(items: Record<string, unknown>[]): ManagerPlanProposal {
  const parsed = parseManagerAction({
    kind: 'propose_plan',
    payload: { summary: 'D5 A02 真实 schema 计划', items }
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
    prompt: '验证动态任务图'
  })
}

function footprint(store: AdeStore): Record<string, number> {
  const count = (table: string): number =>
    (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return {
    tasks: count('tasks'),
    previews: count('plan_previews'),
    confirmations: count('plan_confirmations'),
    agentRuns: count('agent_runs'),
    workflowRuns: count('workflow_runs'),
    costs: count('cost_entries'),
    reservations: count('production_cost_reservations')
  }
}

function caught(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('预期入口拒绝，但实际成功')
}

describe('D5 A02 · 新旧依赖协议与完整有序图', () => {
  it('接受四阶段提案中省略的三个 nullable 字段，并保留依赖和独立审稿', () => {
    const { store, projectId } = setup()
    const items = [
      taskItem('research'),
      taskItem('draft', { dependsOnKeys: ['research'] }),
      taskItem('review', {
        reviewTarget: { taskKey: 'draft', required: true, independentReviewer: true }
      }),
      taskItem('prepare', { dependsOnKey: 'review', requiresHumanConfirm: true })
    ]
    for (const item of items) {
      delete item.accountTrackId
      delete item.skuId
      if (item.key !== 'prepare') delete item.dependsOnKey
    }
    const parsed = parseManagerTurn({ actions: [{
      actionId: 'four-stage',
      targetRef: projectId,
      expectedVersion: 0,
      reason: '生产中文文章',
      action: { kind: 'propose_plan', payload: { summary: '四阶段内容生产', items } }
    }] })
    if (!parsed.ok) throw new Error(parsed.reason)
    expect(parsed.rejectedActions).toEqual([])
    const proposal = parsed.value.actions?.[0]?.action
    if (proposal?.kind !== 'propose_plan') throw new Error('缺少计划提案')
    const preview = buildPlanPreviewFromManagerProposal({ store, projectId, proposal: proposal.payload })
    expect(preview.items.map(({ accountTrackId, skuId }) => [accountTrackId, skuId]))
      .toEqual(items.map(() => [null, null]))
    expect(preview.items[1]).toMatchObject({ dependsOnKey: null, dependsOnKeys: ['research'] })
    expect(preview.items[2]).toMatchObject({ dependsOnKey: null, reviewTarget: { required: true, independentReviewer: true } })
    expect(preview.items[3]).toMatchObject({ dependsOnKey: 'review', requiresHumanConfirm: true })
  })

  it('一次反馈多个 wire 字段错误及多任务的宿主错误', () => {
    const { store, projectId } = setup()
    const malformed = parseManagerAction({
      kind: 'propose_plan',
      payload: { summary: 'invalid', items: [taskItem('first', { title: undefined, deliverable: undefined })] }
    })
    expect(malformed).toMatchObject({ ok: false, reason: expect.stringMatching(/items\.0\.title.*items\.0\.deliverable/) })
    const invalid = caught(() => buildPreview(store, projectId, [
      taskItem('first', { accountTrackId: 'foreign-account' }),
      taskItem('second', { skuId: 'foreign-sku' }),
      taskItem('publish', { taskType: 'publish', accountTrackId: undefined })
    ]))
    expect(invalid).toMatchObject({ issues: expect.arrayContaining([
      expect.objectContaining({ taskKey: 'first', field: 'accountTrackId' }),
      expect.objectContaining({ taskKey: 'second', field: 'skuId' }),
      expect.objectContaining({ taskKey: 'publish', code: 'PUBLISH_ACCOUNT_REQUIRED' }),
      expect.objectContaining({ taskKey: 'publish', field: 'requiresHumanConfirm' })
    ]) })
    expect(store.listTasks(projectId)).toHaveLength(0)
  })

  it('真实 schema 接受一致的新旧依赖，数组按首次出现去重，重复任务 key 整单拒绝', () => {
    const { store, projectId } = setup()
    const preview = buildPreview(store, projectId, [
      taskItem('upstream'),
      taskItem('child', { dependsOnKey: ' upstream ', dependsOnKeys: ['upstream', ' upstream '] })
    ])
    expect(preview.items[1]).toMatchObject({ dependsOnKey: 'upstream', dependsOnKeys: ['upstream'] })

    const conflictBefore = footprint(store)
    const conflict = caught(() => buildPreview(store, projectId, [
      taskItem('a'),
      taskItem('b'),
      taskItem('child', { dependsOnKey: 'a', dependsOnKeys: ['a', 'b'] })
    ]))
    expect(conflict).toMatchObject({
      issues: [expect.objectContaining({ code: 'INVALID_DEPENDENCY_GRAPH', taskKey: 'child' })]
    })
    expect(footprint(store)).toEqual(conflictBefore)

    const duplicateBefore = footprint(store)
    const duplicate = caught(() => buildPreview(store, projectId, [taskItem('same'), taskItem('same')]))
    expect(duplicate).toMatchObject({
      issues: [expect.objectContaining({ code: 'INVALID_DEPENDENCY_GRAPH', field: 'key', taskKey: 'same' })]
    })
    expect(footprint(store)).toEqual(duplicateBefore)
    expect(store.listTasks(projectId)).toHaveLength(0)
  })

  it('Coordinator 的真实 Zod 与模型 JSON Schema 同步接受前向多依赖，假 runner 只调用一次', async () => {
    const { store, projectId } = setup()
    let calls = 0
    let jsonSchema: Record<string, unknown> | null = null
    const runner = (async (req: {
      zodSchema: { parse: (value: unknown) => unknown }
      jsonSchema: Record<string, unknown>
    }) => {
      calls += 1
      jsonSchema = req.jsonSchema
      return {
        data: req.zodSchema.parse({
          summary: 'Coordinator A02',
          learning: null,
          items: [taskItem('child', { dependsOnKeys: ['parent'] }), taskItem('parent')]
        }),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      }
    }) as unknown as typeof runStructuredCli
    const preview = await previewPlanWithRuntime(store, [], projectId, '验证 Coordinator 依赖', undefined, undefined, runner)
    expect(calls).toBe(1)
    expect(preview.items.map(({ key }) => key)).toEqual(['child', 'parent'])
    expect(preview.items[0]?.dependsOnKeys).toEqual(['parent'])
    expect(JSON.stringify(jsonSchema)).toContain('dependsOnKeys')
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()).toMatchObject({ n: 0 })
  })

  it('前向引用按完整图拓扑创建，createTask 收到按声明顺序去重的全部上游 ID', () => {
    const { store, projectId } = setup()
    const preview = buildPreview(store, projectId, [
      taskItem('final', { dependsOnKeys: ['second', 'first', 'second'] }),
      taskItem('first'),
      taskItem('second', { dependsOnKeys: ['first'] })
    ])
    const calls: Array<{ input: CreateTaskInput; task: Task }> = []
    const original = store.createTask.bind(store)
    vi.spyOn(store, 'createTask').mockImplementation((input) => {
      const task = original(input)
      calls.push({ input, task })
      return task
    })

    const beforeRuns = footprint(store)
    const result = confirmPlan(store, { previewToken: preview.previewToken, projectId })
    expect(calls.map(({ input }) => input.title)).toEqual(['first', 'second', 'final'])
    const byTitle = new Map(calls.map((call) => [call.input.title, call]))
    expect(byTitle.get('first')?.input.dependsOnTaskIds).toEqual([])
    expect(byTitle.get('second')?.input).toMatchObject({
      dependsOnTaskIds: [byTitle.get('first')!.task.id],
      parentTaskId: byTitle.get('first')!.task.id
    })
    expect(byTitle.get('final')?.input).toMatchObject({
      dependsOnTaskIds: [byTitle.get('second')!.task.id, byTitle.get('first')!.task.id],
      parentTaskId: null
    })
    expect(result.createdTaskIds).toHaveLength(3)
    expect(store.listTasks(projectId)).toHaveLength(3)
    expect(store.listTaskDependencies(byTitle.get('final')!.task.id).map(({ upstreamTaskId }) => upstreamTaskId))
      .toEqual([byTitle.get('second')!.task.id, byTitle.get('first')!.task.id])
    expect(footprint(store)).toEqual({
      ...beforeRuns,
      tasks: beforeRuns.tasks + 3,
      confirmations: beforeRuns.confirmations + 1
    })
  })

  it('选择集必须包含全部直接及传递上游，不能只闭合首父', () => {
    const { store, projectId } = setup()
    const preview = buildPreview(store, projectId, [
      taskItem('root'),
      taskItem('second', { dependsOnKeys: ['root'] }),
      taskItem('final', { dependsOnKeys: ['root', 'second'] })
    ])
    const before = footprint(store)
    const error = caught(() => confirmPlan(store, {
      previewToken: preview.previewToken,
      projectId,
      selectedKeys: ['root', 'final']
    }))
    expect(error).toMatchObject({
      issues: [expect.objectContaining({ code: 'INVALID_DEPENDENCY_GRAPH', taskKey: 'final', field: 'dependsOnKeys' })]
    })
    expect(String((error as Error).message)).toContain('second')
    expect(footprint(store)).toEqual(before)
  })

  it('任一上游被跳过都会跳过下游，不因首个上游已创建而漏放行', () => {
    const { store, projectId } = setup()
    const account = store.createAccountTrack({
      projectId,
      name: '确认前暂停',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const preview = buildPreview(store, projectId, [
      taskItem('first'),
      taskItem('second', { accountTrackId: account.id }),
      taskItem('final', { dependsOnKeys: ['first', 'second'] })
    ])
    store.updateAccountStage(account.id, 'paused', 'D5 A02 跳过传播')

    const result = confirmPlan(store, { previewToken: preview.previewToken, projectId })
    expect(result.createdTasks.map(({ title }) => title)).toEqual(['first'])
    expect(result.skipped.map(({ key }) => key)).toEqual(['second', 'final'])
    expect(result.skipped.find(({ key }) => key === 'final')?.reason).toContain('second')
    expect(store.listTasks(projectId).map(({ title }) => title)).toEqual(['first'])
  })

  it('同一上游的两个输入端口只产生一个有序前置，图顺序稳定', () => {
    const execution: TaskExecution = {
      mode: 'builtin',
      executorId: 'workflow_kit',
      runtimeBindingId: null,
      skillIds: [],
      inputArtifactIds: [],
      expectedOutputs: [],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: {
          first: { from: 'task', taskKey: 'upstream', outputKey: 'report' },
          second: { from: 'task', taskKey: 'upstream', outputKey: 'report' }
        },
        selectionReason: '验证多端口隐含边去重'
      }
    }
    const input = { dependsOnKey: null, dependsOnKeys: ['upstream', 'upstream'] }
    expect(mergedDependencyKeys(input, execution)).toEqual(['upstream'])
    expect(validatePlanGraph([
      { key: 'child', title: 'child', ...input, execution },
      { key: 'upstream', title: 'upstream', dependsOnKey: null }
    ])).toEqual(['upstream', 'child'])
  })

  it('真实预览确认与补丁分别保留显式、输入及同源依赖掩码', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const { store, projectId } = setup()
    const workflow = (upstreamKey: string) => ({
      mode: 'builtin',
      executorId: 'workflow_kit',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: { source: { from: 'task', taskKey: upstreamKey, outputKey: 'report' } },
        selectionReason: 'D5 P1-2：验证来源掩码跨确认与补丁保留'
      }
    })
    const preview = buildPreview(store, projectId, [
      taskItem('A', { execution: genericExecution('text') }),
      taskItem('X', { execution: genericExecution('text') }),
      taskItem('B', { dependsOnKeys: ['A'], execution: workflow('X') }),
      taskItem('C', { dependsOnKeys: ['A'], execution: workflow('A') })
    ])

    const confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const byTitle = new Map(confirmed.createdTasks.map((task) => [task.title, task]))
    const dependencies = (title: string) => store.listTaskDependencies(byTitle.get(title)!.id)
      .map(({ upstreamTaskId, sourceMask }) => ({
        upstream: confirmed.createdTasks.find(({ id }) => id === upstreamTaskId)!.title,
        sourceMask
      }))
    expect(dependencies('B')).toEqual([
      { upstream: 'A', sourceMask: 1 },
      { upstream: 'X', sourceMask: 2 }
    ])
    expect(dependencies('C')).toEqual([{ upstream: 'A', sourceMask: 3 }])

    const patched = applyPlanPatch(store, projectId, {
      planId: preview.previewToken,
      expectedVersion: confirmed.version,
      reason: 'D5 P1-2：只修改显式依赖',
      changes: [
        { type: 'update_dependencies', taskKey: 'B', dependsOnKeys: [] },
        { type: 'update_dependencies', taskKey: 'C', dependsOnKeys: ['X'] }
      ]
    })
    expect(patched.version).toBe(2)
    expect(dependencies('B')).toEqual([{ upstream: 'X', sourceMask: 2 }])
    expect(dependencies('C')).toEqual(expect.arrayContaining([
      { upstream: 'A', sourceMask: 2 },
      { upstream: 'X', sourceMask: 1 }
    ]))
  })

  it('from=task 隐含边与显式边合并去重且保留端口，执行交接仍关闭', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const { store, projectId } = setup()
    const workflow = {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'task', taskKey: 'upstream', outputKey: 'report' } },
      selectionReason: 'A1 只验证计划图，不启动交接'
    }
    const preview = buildPreview(store, projectId, [
      taskItem('upstream', { execution: genericExecution('text') }),
      taskItem('brief', {
        dependsOnKeys: ['upstream', 'upstream'],
        execution: {
          mode: 'builtin',
          executorId: 'workflow_kit',
          inputArtifactIds: [],
          expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
          workflow
        }
      })
    ])
    const brief = preview.items.find(({ key }) => key === 'brief')!
    expect(brief.dependsOnKeys).toEqual(['upstream'])
    expect(brief.execution?.workflow?.bindings).toEqual(workflow.bindings)
    expect(classifyExecution({ execution: brief.execution!, executionContractError: null, agentRole: 'research' }).kind)
      .toBe('blocked')
    expect(canAutoExecute({ execution: brief.execution!, executionContractError: null, agentRole: 'research' })).toBe(false)
    expect('error' in parseProposedExecution(brief.execution, { skillIds: [] })).toBe(true)

    const calls: CreateTaskInput[] = []
    const original = store.createTask.bind(store)
    vi.spyOn(store, 'createTask').mockImplementation((input) => {
      calls.push(input)
      return original(input)
    })
    const result = confirmPlan(store, { previewToken: preview.previewToken, projectId })
    const upstream = result.createdTasks.find(({ title }) => title === 'upstream')!
    expect(calls.find(({ title }) => title === 'brief')).toMatchObject({
      dependsOnTaskIds: [upstream.id],
      parentTaskId: upstream.id,
      execution: { workflow: { bindings: workflow.bindings } }
    })
    const createdBrief = result.createdTasks.find(({ title }) => title === 'brief')!
    expect(store.listTaskDependencies(createdBrief.id)).toHaveLength(1)
    expect(store.listTaskDependencies(createdBrief.id)[0]).toMatchObject({ upstreamTaskId: upstream.id, ordinal: 0 })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get()).toMatchObject({ n: 0 })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workflow_runs').get()).toMatchObject({ n: 0 })
  })
})
