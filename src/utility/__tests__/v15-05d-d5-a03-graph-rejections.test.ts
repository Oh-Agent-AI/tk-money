import { afterEach, describe, expect, it } from 'vitest'
import type { PlanPreviewItem, TaskExecution } from '../../shared/contracts'
import { parseManagerAction } from '../bot/manager-actions'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan, rememberPlanPreview } from '../coordinator/planner'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { AdeStore } from '../db/store'

const stores: AdeStore[] = []
let sequence = 0

afterEach(() => {
  delete process.env[WORKFLOW_KIT_PLANNING_ENV]
  for (const store of stores.splice(0)) store.close()
})

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: 'D5 A03',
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

function buildPreview(store: AdeStore, projectId: string, items: Record<string, unknown>[]) {
  const parsed = parseManagerAction({
    kind: 'propose_plan',
    payload: { summary: 'D5 A03 真实 schema 计划', items }
  })
  if (!parsed.ok) throw new Error(parsed.reason)
  if (parsed.value.kind !== 'propose_plan') throw new Error('测试动作类型错误')
  return buildPlanPreviewFromManagerProposal({ store, projectId, proposal: parsed.value.payload })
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

function caught(fn: () => unknown): { issues?: readonly Record<string, unknown>[] } {
  try {
    fn()
  } catch (error) {
    return error as { issues?: readonly Record<string, unknown>[] }
  }
  throw new Error('预期入口拒绝，但实际成功')
}

function expectGraphIssue(error: { issues?: readonly Record<string, unknown>[] }, taskKey: string): void {
  expect(error.issues).toEqual([
    expect.objectContaining({ code: 'INVALID_DEPENDENCY_GRAPH', taskKey })
  ])
}

function previewItem(key: string, dependsOnKeys: string[]): PlanPreviewItem {
  return {
    ...baseItem({ key, title: key, dependsOnKeys }),
    execution: genericExecution() as unknown as TaskExecution
  } as PlanPreviewItem
}

describe('D5 A03 · 严格 update_dependencies 协议', () => {
  it('只接受 { taskKey, dependsOnKeys }，空数组表示清空，旧字段或额外字段被拒绝', () => {
    const action = {
      kind: 'propose_plan_patch',
      payload: {
        planId: 'plan-1',
        expectedVersion: 1,
        reason: '替换显式依赖',
        changes: [{ type: 'update_dependencies', taskKey: 'render', dependsOnKeys: [] }]
      }
    }
    const parsed = parseManagerAction(action)
    expect(parsed).toMatchObject({
      ok: true,
      value: { kind: 'propose_plan_patch', payload: { changes: [{ type: 'update_dependencies', dependsOnKeys: [] }] } }
    })
    for (const change of [
      { type: 'update_dependencies', taskKey: 'render', dependsOnKey: 'script' },
      { type: 'update_dependencies', taskKey: 'render' },
      { type: 'update_dependencies', taskKey: 'render', dependsOnKeys: ['script'], inputRefs: ['task:script'] },
      { type: 'update_dependencies', taskKey: 'render', dependsOnKeys: [''] }
    ]) {
      const rejected = parseManagerAction({
        ...action,
        payload: { ...action.payload, changes: [change] }
      })
      expect(rejected.ok, JSON.stringify(change)).toBe(false)
    }
  })
})

describe('D5 A03 · 初始预览与确认拒绝坏图且零外部副作用', () => {
  it('真实宿主预览拒绝自环、多跳环、缺失和跨计划/跨项目引用，并定位任务字段', () => {
    const { store, projectId } = setup()
    const other = store.createProject({
      name: '其他项目',
      category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: other.id })
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: other.id })
    const otherPreview = buildPreview(store, other.id, [taskItem('external-plan-task')])
    confirmPlan(store, { previewToken: otherPreview.previewToken, projectId: other.id })

    const cases: Array<{ items: Record<string, unknown>[]; taskKey: string; text: RegExp }> = [
      { items: [taskItem('self', { dependsOnKeys: ['self'] })], taskKey: 'self', text: /自己/ },
      {
        items: [
          taskItem('a', { dependsOnKeys: ['c'] }),
          taskItem('b', { dependsOnKeys: ['a'] }),
          taskItem('c', { dependsOnKeys: ['b'] })
        ],
        taskKey: 'a',
        text: /a.*c.*b.*a|c.*b.*a.*c|b.*a.*c.*b/
      },
      { items: [taskItem('child', { dependsOnKeys: ['missing'] })], taskKey: 'child', text: /不在计划中/ },
      { items: [taskItem('child', { dependsOnKeys: ['external-plan-task'] })], taskKey: 'child', text: /不在计划中/ }
    ]
    for (const testCase of cases) {
      const before = footprint(store)
      const error = caught(() => buildPreview(store, projectId, testCase.items))
      expectGraphIssue(error, testCase.taskKey)
      expect(String((error as unknown as Error).message)).toMatch(testCase.text)
      expect(footprint(store)).toEqual(before)
    }
  })

  it('confirmPlan 在写入前再次拒绝新数组表达的自环与多跳环', () => {
    const { store, projectId } = setup()
    const graphs = [
      [previewItem('self', ['self'])],
      [previewItem('a', ['b']), previewItem('b', ['c']), previewItem('c', ['a'])]
    ]
    for (const items of graphs) {
      const token = `d5-a03-invalid-${++sequence}`
      rememberPlanPreview({
        previewToken: token,
        projectId,
        prompt: '坏图确认',
        scope: {},
        summary: '坏图确认',
        items,
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        okrDraft: null,
        createdAt: new Date().toISOString()
      })
      const before = footprint(store)
      const error = caught(() => confirmPlan(store, { previewToken: token, projectId }))
      expectGraphIssue(error, items[0]!.key)
      expect(footprint(store)).toEqual(before)
    }
  })

  it('from=task 引用未声明输出或类型不符时按端口字段拒绝，复用 Kit 输出类型检查', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const { store, projectId } = setup()
    const workflow = (outputKey: string) => ({
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'task', taskKey: 'upstream', outputKey } },
      selectionReason: 'A03 验证计划期绑定'
    })
    const workflowItem = (outputKey: string, upstreamKind: 'text' | 'document') => [
      taskItem('upstream', { execution: genericExecution(upstreamKind) }),
      taskItem('brief', {
        execution: {
          mode: 'builtin',
          executorId: 'workflow_kit',
          inputArtifactIds: [],
          expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
          workflow: workflow(outputKey)
        }
      })
    ]
    for (const testCase of [
      { outputKey: 'not_declared', upstreamKind: 'text' as const, reason: /没有声明输出/ },
      { outputKey: 'report', upstreamKind: 'document' as const, reason: /类型不符/ }
    ]) {
      const before = footprint(store)
      const error = caught(() => buildPreview(store, projectId, workflowItem(testCase.outputKey, testCase.upstreamKind)))
      expect(error.issues).toEqual([
        expect.objectContaining({
          code: 'WORKFLOW_BINDING_INVALID',
          taskKey: 'brief',
          field: 'execution.workflow.bindings.source.outputKey',
          reason: expect.stringMatching(testCase.reason)
        })
      ])
      expect(footprint(store)).toEqual(before)
    }
  })

  it('Kit 自身少声明必需输出或输出类型不符仍由既有工作流检查拒绝', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
    const { store, projectId } = setup()
    for (const expectedOutputs of [
      [{ key: 'summary', kind: 'text', required: true, acceptanceCriteria: [] }],
      [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }]
    ]) {
      const before = footprint(store)
      const error = caught(() => buildPreview(store, projectId, [taskItem('brief', {
        execution: {
          mode: 'builtin',
          executorId: 'workflow_kit',
          inputArtifactIds: [],
          expectedOutputs,
          workflow: {
            method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
            bindings: { source: { from: 'literal', value: '材料' } },
            selectionReason: '复用既有工作流输出检查'
          }
        }
      })]))
      expect(error.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'WORKFLOW_OUTPUT_MISMATCH', field: 'execution.expectedOutputs' })
      ]))
      expect(footprint(store)).toEqual(before)
    }
  })
})
