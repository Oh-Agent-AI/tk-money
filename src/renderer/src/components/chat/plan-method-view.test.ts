/**
 * 05D D4 · 计划卡执行方法视图的渲染用例（规格 §6「界面最小交付」）。
 *
 * 断言可见文字随状态变化：普通执行 / 已选模板 / 临时流程、选择理由、输入、人工步骤、
 * 暂不可用说明。数据来自 D1 盖章的静态试算（workflowTrial）；临时流程只做类型区分，
 * 如实显示暂不可用（M1 不在这里实现）；卡片上没有「提取为模板」（M2）。
 */
import { describe, expect, it } from 'vitest'
import type { PlanPreviewItem } from '@shared/contracts'
import { planMethodViewOf } from './plan-method-view'

function ordinaryItem(): PlanPreviewItem {
  return {
    key: 'write',
    title: '写一篇调研稿',
    deliverable: '调研稿',
    description: '普通执行的研究任务',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 1.5,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true
  }
}

const kitTrial = {
  kitId: 'research-report',
  version: '1.0.0',
  contentHash: 'sha256:content',
  planHash: 'sha256:plan',
  maxExpansion: 1,
  items: [
    {
      itemId: 'only',
      inputs: [{ port: 'source', from: 'literal' as const }]
    }
  ],
  requiredCapabilities: ['agent_session_execution'],
  meteredOps: ['invoke:agent'],
  humanDocks: [{ stepId: 'gate', actions: ['approve', 'reject'] }],
  unknowns: [],
  outputChecks: [{ output: 'report', checks: ['non_empty'] }],
  execution: { ready: true, reasons: [] }
}

function kitItem(): PlanPreviewItem {
  return {
    ...ordinaryItem(),
    title: '复用已验收的简报流程',
    estimatedCostUsd: 0.4,
    execution: {
      mode: 'builtin',
      executorId: 'workflow_kit',
      runtimeBindingId: null,
      skillIds: [],
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: { source: { from: 'literal', value: '材料 A' } },
        selectionReason: '用户明确要求复用上次的双步骤简报流程'
      }
    },
    workflowTrial: kitTrial
  } as PlanPreviewItem
}

function draftItem(): PlanPreviewItem {
  return {
    ...ordinaryItem(),
    execution: {
      mode: 'builtin',
      executorId: 'workflow_kit',
      runtimeBindingId: null,
      skillIds: [],
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'draft', draftId: 'draft-1', revision: 2 },
        bindings: { source: { from: 'literal', value: '材料 A' } },
        selectionReason: '步骤可以验证，但没有合适模板'
      }
    }
  } as PlanPreviewItem
}

describe('计划卡的执行方法视图（普通执行 / 已选模板 / 临时流程）', () => {
  it('普通执行：没有工作流字段时只显示方法名，不出现理由、输入与人工步骤区块', () => {
    const view = planMethodViewOf(ordinaryItem())
    expect(view.kind).toBe('普通执行')
    expect(view.kitRef).toBeNull()
    expect(view.selectionReason).toBeNull()
    expect(view.inputLines).toEqual([])
    expect(view.humanStepLines).toEqual([])
    expect(view.estimatedCostUsd).toBe(1.5)
    expect(view.unavailableReason).toBeNull()
  })

  it('已选模板：显示 id@精确版本、选择理由、输入来源与人工步骤', () => {
    const view = planMethodViewOf(kitItem())
    expect(view.kind).toBe('已选模板')
    expect(view.kitRef).toBe('research-report@1.0.0')
    expect(view.selectionReason).toBe('用户明确要求复用上次的双步骤简报流程')
    expect(view.inputLines).toEqual(['source ← 字面量'])
    expect(view.humanStepLines).toEqual(['步骤 gate（可选动作 approve / reject）'])
    expect(view.estimatedCostUsd).toBe(0.4)
    expect(view.unavailableReason).toBeNull()
  })

  it('临时流程：类型上区分并如实显示「暂不可用」（M1 未开放），不给可点的承诺', () => {
    const view = planMethodViewOf(draftItem())
    expect(view.kind).toBe('临时流程')
    expect(view.kitRef).toBeNull()
    expect(view.selectionReason).toBe('步骤可以验证，但没有合适模板')
    expect(view.unavailableReason).toContain('暂不可用')
    // M1 未开放：不给输入与人工步骤的假象
    expect(view.inputLines).toEqual([])
    expect(view.humanStepLines).toEqual([])
  })

  it('没有试算摘要的模板项仍然显示方法与理由，输入与人工步骤为空（不虚构）', () => {
    const item = { ...kitItem(), workflowTrial: undefined } as PlanPreviewItem
    const view = planMethodViewOf(item)
    expect(view.kind).toBe('已选模板')
    expect(view.kitRef).toBe('research-report@1.0.0')
    expect(view.selectionReason).toBe('用户明确要求复用上次的双步骤简报流程')
    expect(view.inputLines).toEqual([])
    expect(view.humanStepLines).toEqual([])
  })
})
