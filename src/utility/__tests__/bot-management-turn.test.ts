import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MANAGER_POLICY,
  MANAGER_ERROR_CODES,
  type ManagerActionEnvelope,
  type ManagerActionKind,
  type ManagerActionProposal,
  type ManagerActionReceipt,
  type ManagerBudgetState,
  type ManagerReadCall,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import { AdeStore } from '../db/store'
import { resolveManagerPolicy } from '../bot/manager-policy'
import {
  runManagerTurn,
  type ManagerCallModel,
  type ManagerModelCallInput,
  type ManagerTurnTool
} from '../bot/manager-turn'

// ==================== 有界 Manager Agent Loop（SPEC V1.1 §3.3） ====================
//
// 全部用注入的 callModel 与工具，不发起真实 CLI 调用、不访问网络。
// 覆盖：默认策略、模型调用与工具动作分别计数、四类预算上限、费用未知不按 0、
// 预算耗尽保留部分结论与继续建议、数字声明五类校验、不合格动作提案只拒绝它自己（spec 5.1）。

let store: AdeStore
let projectId: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '有界回合测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
})

afterEach(() => {
  store.close()
})

function makeBudget(partial: Partial<ManagerTurnBudget> = {}): ManagerTurnBudget {
  return {
    maxModelCalls: 4,
    maxToolActions: 6,
    maxWallClockMs: 120_000,
    maxCostUsd: 0,
    ...partial
  }
}

function memoryProposal(actionId: string, targetRef = 'project-memory'): ManagerActionProposal {
  return {
    actionId,
    targetRef,
    expectedVersion: 1,
    reason: '沉淀项目经验',
    action: {
      kind: 'propose_memory',
      payload: { content: '经验 ' + actionId, rationale: '复盘沉淀' }
    }
  }
}

function dispatchProposal(actionId: string, taskId = 'task-1'): ManagerActionProposal {
  return {
    actionId,
    targetRef: taskId,
    expectedVersion: 1,
    reason: '派发已批准任务',
    action: { kind: 'dispatch_task', payload: { taskId } }
  }
}

function recoverProposal(actionId: string, taskId: string): ManagerActionProposal {
  return {
    actionId,
    targetRef: taskId,
    expectedVersion: 1,
    reason: '恢复失败任务',
    action: { kind: 'resolve_blocker', payload: { taskId, strategy: 'retry' } }
  }
}

const ALL_KINDS: ManagerActionKind[] = [
  'propose_plan',
  'propose_plan_patch',
  'dispatch_task',
  'review_delivery',
  'resolve_blocker',
  'request_approval',
  'propose_memory'
]

interface ToolCall {
  actionId: string
  envelope: ManagerActionEnvelope
}

function createTools(
  calls: ToolCall[],
  status: ManagerActionReceipt['status'] = 'applied'
): ManagerTurnTool[] {
  return [
    {
      kinds: ALL_KINDS,
      label: '测试工具',
      description: '记录调用并返回固定回执',
      execute: (envelope) => {
        calls.push({ actionId: envelope.actionId, envelope })
        return { actionId: envelope.actionId, status }
      }
    }
  ]
}

describe('runManagerTurn 有界循环与计数', () => {
  it('策略全关（最小权限夹具）时预授权动作被拒且不调用工具，模型与工具计数相互独立', async () => {
    const calls: ToolCall[] = []
    const modelInputs: ManagerModelCallInput[] = []
    const callModel: ManagerCallModel = (input) => {
      modelInputs.push(input)
      if (input.iteration === 1) {
        return {
          output: { reply: '准备派发任务', actions: [dispatchProposal('d1')] },
          costUsd: 0
        }
      }
      return {
        output: { reply: '派发需要你批准，我已改为请求审批', questions: ['是否批准派发？'] },
        costUsd: 0
      }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '推进任务',
      callModel,
      tools: createTools(calls),
      // V1.5 默认解锁后 resolveManagerPolicy 返回产品默认；这里显式构造「全关」夹具（§2.6）
      policy: { ...DEFAULT_MANAGER_POLICY, autoTeamMemberLifecycle: false },
      budget: makeBudget()
    })

    expect(result.complete).toBe(true)
    expect(result.error).toBeUndefined()
    expect(modelInputs).toHaveLength(2)
    expect(result.budgetState.modelCalls).toBe(2)
    expect(result.budgetState.toolActions).toBe(0)
    expect(calls).toHaveLength(0)
    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0].status).toBe('rejected')
    expect(result.receipts[0].reason).toContain('autoDispatchApprovedTasks')
    expect(result.reply).toBe('派发需要你批准，我已改为请求审批')
    expect(result.questions).toEqual(['是否批准派发？'])
    expect(result.steps).toHaveLength(2)
  })

  it('策略显式开启后动作经工具执行并返回真实回执', async () => {
    const calls: ToolCall[] = []
    const policy = resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: true })
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        return { output: { reply: '开始派发', actions: [dispatchProposal('d1')] }, costUsd: 0 }
      }
      return { output: { reply: '已派发完成' }, costUsd: 0 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '推进任务',
      callModel,
      tools: createTools(calls),
      policy,
      budget: makeBudget()
    })

    expect(result.complete).toBe(true)
    expect(result.receipts).toEqual([{ actionId: 'd1', status: 'applied' }])
    expect(calls).toHaveLength(1)
    expect(result.budgetState.modelCalls).toBe(2)
    expect(result.budgetState.toolActions).toBe(1)
    expect(calls[0].envelope.projectId).toBe(projectId)
  })

  it('回合内累计自动恢复次数：超过 maxRecoveryAttempts 的后续动作被拒', async () => {
    const calls: ToolCall[] = []
    const policy = resolveManagerPolicy(store, projectId, {
      autoRecoverFailedTasks: true,
      maxRecoveryAttempts: 1
    })
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        return {
          output: {
            reply: '尝试恢复两个失败任务',
            actions: [recoverProposal('r1', 'task-1'), recoverProposal('r2', 'task-2')]
          },
          costUsd: 0
        }
      }
      return { output: { reply: '第一个恢复已受理，第二个需要人工处理' }, costUsd: 0 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '处理失败任务',
      callModel,
      tools: createTools(calls),
      policy,
      budget: makeBudget()
    })

    expect(result.complete).toBe(true)
    expect(calls.map((call) => call.actionId)).toEqual(['r1'])
    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0]).toMatchObject({ actionId: 'r1', status: 'applied' })
    expect(result.receipts[1].actionId).toBe('r2')
    expect(result.receipts[1].status).toBe('rejected')
    expect(result.receipts[1].reason).toContain('自动恢复次数已达上限')
    expect(result.budgetState.toolActions).toBe(1)
  })
})

describe('D5 A05 · Manager 回合动作重投', () => {
  it('提前路径对同内容返回原回执、异内容返回冲突，均不执行工具或占用动作预算', async () => {
    const calls: ToolCall[] = []
    const originalProposal = memoryProposal('replay-1')
    const originalEnvelope: ManagerActionEnvelope = { ...originalProposal, projectId }
    const originalReceipt: ManagerActionReceipt = {
      actionId: 'replay-1',
      status: 'applied',
      reason: '首次已保存的原回执'
    }
    const reorderedProposal: ManagerActionProposal = {
      action: originalProposal.action,
      reason: originalProposal.reason,
      expectedVersion: originalProposal.expectedVersion,
      targetRef: originalProposal.targetRef,
      actionId: originalProposal.actionId
    }
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        return {
          output: {
            reply: '重投已记录动作',
            actions: [
              reorderedProposal,
              { ...originalProposal, reason: '相同 actionId 的不同内容' }
            ]
          },
          costUsd: 0
        }
      }
      return { output: { reply: '重投处理完成' }, costUsd: 0 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '继续处理',
      callModel,
      tools: createTools(calls),
      findActionRecord: (actionId) => actionId === originalEnvelope.actionId
        ? { envelope: originalEnvelope, receipt: originalReceipt }
        : null,
      budget: makeBudget({ maxToolActions: 1 })
    })

    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0]).toEqual(originalReceipt)
    expect(result.receipts[1]).toMatchObject({ actionId: 'replay-1', status: 'conflict' })
    expect(result.receipts[1].reason).toContain('内容冲突')
    expect(result.receipts[1].reason).toContain(MANAGER_ERROR_CODES.ACTION_DUPLICATE)
    expect(calls).toHaveLength(0)
    expect(result.budgetState.toolActions).toBe(0)
    expect(result.complete).toBe(true)
  })
})

describe('预算耗尽：返回已得结论 + 未完成问题 + 继续建议', () => {
  it('模型调用次数耗尽时保留回复、回执与数字声明', async () => {
    const calls: ToolCall[] = []
    const callModel: ManagerCallModel = () => ({
      output: {
        reply: '已确认目标并提出记忆更新',
        actions: [memoryProposal('m1')],
        questions: ['是否继续投放测试？'],
        claims: [
          { kind: 'target', label: '本月 GMV 目标', value: 10000, pendingConfirmation: true }
        ]
      },
      costUsd: 0
    })

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxModelCalls: 1, maxToolActions: 5 })
    })

    expect(result.complete).toBe(false)
    expect(result.stopReason).toBe('model_calls')
    expect(result.reply).toBe('已确认目标并提出记忆更新')
    expect(result.receipts).toEqual([{ actionId: 'm1', status: 'applied' }])
    expect(calls).toHaveLength(1)
    expect(result.claims).toHaveLength(1)
    expect(result.continuation).not.toBeNull()
    if (!result.continuation) return
    expect(result.continuation.reason).toBe('model_calls')
    expect(result.continuation.conclusions.join('\n')).toContain('已确认目标并提出记忆更新')
    expect(result.continuation.conclusions.join('\n')).toContain('m1')
    expect(result.continuation.openQuestions).toContain('是否继续投放测试？')
    expect(result.continuation.nextSteps.length).toBeGreaterThan(0)
    expect(result.continuation.nextSteps.join('\n')).toContain('maxModelCalls')
  })

  it('工具动作次数耗尽时剩余动作返回预算拒绝回执，不丢弃已有结论', async () => {
    const calls: ToolCall[] = []
    let modelCalls = 0
    const callModel: ManagerCallModel = () => {
      modelCalls += 1
      return {
        output: {
          reply: '先记录两条经验',
          actions: [memoryProposal('m1'), memoryProposal('m2')],
          questions: ['是否继续补充经验？']
        },
        costUsd: 0
      }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxModelCalls: 4, maxToolActions: 1 })
    })

    expect(modelCalls).toBe(1)
    expect(result.complete).toBe(false)
    expect(result.stopReason).toBe('tool_actions')
    expect(calls.map((call) => call.actionId)).toEqual(['m1'])
    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0]).toMatchObject({ actionId: 'm1', status: 'applied' })
    expect(result.receipts[1].actionId).toBe('m2')
    expect(result.receipts[1].status).toBe('rejected')
    expect(result.receipts[1].reason).toContain(MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
    expect(result.reply).toBe('先记录两条经验')
    expect(result.continuation).not.toBeNull()
    if (!result.continuation) return
    expect(result.continuation.conclusions.join('\n')).toContain('先记录两条经验')
    expect(result.continuation.openQuestions).toContain('是否继续补充经验？')
    expect(result.continuation.nextSteps.join('\n')).toContain('m2')
    expect(result.continuation.nextSteps.join('\n')).toContain('maxToolActions')
  })

  it('实际耗时超限由注入时钟判定，未执行动作有预算拒绝回执', async () => {
    const calls: ToolCall[] = []
    let nowMs = 1_000
    const callModel: ManagerCallModel = () => {
      nowMs += 500
      return {
        output: { reply: '已给出初步建议', actions: [memoryProposal('m1')] },
        costUsd: 0
      }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxWallClockMs: 100, maxModelCalls: 4, maxToolActions: 5 }),
      now: () => nowMs
    })

    expect(result.complete).toBe(false)
    expect(result.stopReason).toBe('wall_clock')
    expect(calls).toHaveLength(0)
    expect(result.receipts[0].status).toBe('rejected')
    expect(result.receipts[0].reason).toContain(MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
    expect(result.reply).toBe('已给出初步建议')
    expect(result.continuation?.reason).toBe('wall_clock')
    expect(result.continuation?.conclusions.join('\n')).toContain('已给出初步建议')
  })
})

describe('费用预算：未知费用不得按 0 处理', () => {
  it('costUsd = null 时保持未知，不触发 cost 停止，也不伪造成 0', async () => {
    const calls: ToolCall[] = []
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        expect(input.budgetState.costUsd).toBe(0)
        return { output: { reply: null, actions: [memoryProposal('m1')] }, costUsd: null }
      }
      return { output: { reply: '已完成' }, costUsd: 0.0005 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxCostUsd: 0.001, maxModelCalls: 3, maxToolActions: 5 })
    })

    expect(result.complete).toBe(true)
    expect(result.stopReason).toBeNull()
    expect(result.continuation).toBeNull()
    expect(result.budgetState.costUsd).toBeNull()
    expect(result.budgetState.modelCalls).toBe(2)
    expect(calls).toHaveLength(1)
    expect(result.reply).toBe('已完成')
  })

  it('已知费用超过 maxCostUsd 时在工具动作前停止并保留部分结论', async () => {
    const calls: ToolCall[] = []
    const callModel: ManagerCallModel = () => ({
      output: { reply: '已分析但费用已超', actions: [memoryProposal('m1')] },
      costUsd: 0.002
    })

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxCostUsd: 0.001, maxModelCalls: 3, maxToolActions: 5 })
    })

    expect(result.complete).toBe(false)
    expect(result.stopReason).toBe('cost')
    expect(result.budgetState.costUsd).toBe(0.002)
    expect(calls).toHaveLength(0)
    expect(result.receipts[0].status).toBe('rejected')
    expect(result.receipts[0].reason).toContain(MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
    expect(result.continuation?.reason).toBe('cost')
    expect(result.continuation?.openQuestions.length).toBeGreaterThan(0)
    expect(result.continuation?.nextSteps.length).toBeGreaterThan(0)
  })
})

describe('数字声明五类校验', () => {
  it('合规五类声明保留；不合规声明被拒绝并明确标注，不静默放行', async () => {
    const callModel: ManagerCallModel = () => ({
      output: {
        reply: '给出经营数据与预测：实际 GMV 999。',
        claims: [
          { kind: 'observed', label: '合规-观测GMV', value: 1200, sourceRef: 'tool:metrics:1' },
          { kind: 'derived', label: '合规-推导ROI', value: 2.5, formula: 'GMV / 花费' },
          {
            kind: 'estimated',
            label: '合规-估算播放',
            value: 50000,
            basis: '历史同类视频均值'
          },
          { kind: 'assumption', label: '合规-假设转化率', value: 0.03, basis: '行业基准 3%' },
          {
            kind: 'target',
            label: '合规-目标GMV',
            value: 10000,
            pendingConfirmation: true
          },
          { kind: 'observed', label: '违规-无来源', value: 999 },
          { kind: 'derived', label: '违规-无公式', value: 1.1 },
          { kind: 'estimated', label: '违规-估算无依据', value: 200 },
          { kind: 'assumption', label: '违规-假设无依据', value: 0.5, basis: '   ' },
          {
            kind: 'target',
            label: '违规-目标未标记确认',
            value: 8000,
            pendingConfirmation: false
          }
        ]
      },
      costUsd: 0
    })

    const result = await runManagerTurn({
      store,
      projectId,
      text: '汇报进展',
      callModel,
      tools: createTools([]),
      budget: makeBudget()
    })

    expect(result.complete).toBe(true)
    expect(result.claims.map((claim) => claim.label)).toEqual([
      '合规-观测GMV',
      '合规-推导ROI',
      '合规-估算播放',
      '合规-假设转化率',
      '合规-目标GMV'
    ])
    expect(result.reply).toContain('未通过校验')
    expect(result.reply).not.toContain('999')
    expect(result.rejectedClaims).toHaveLength(5)
    expect(result.rejectedClaims.map((item) => item.claim.label)).toEqual([
      '违规-无来源',
      '违规-无公式',
      '违规-估算无依据',
      '违规-假设无依据',
      '违规-目标未标记确认'
    ])
    for (const rejected of result.rejectedClaims) {
      expect(rejected.code).toBe(MANAGER_ERROR_CODES.NUMBER_CLAIM_INVALID)
      expect(rejected.reason.length).toBeGreaterThan(0)
    }
    expect(result.warnings).toHaveLength(5)
    for (const warning of result.warnings) {
      expect(warning).toContain('已拒绝不合规数字声明')
    }
  })

  it('数字声明包含描述字符串时，保留合规声明并提示核验回复', async () => {
    const callModel: ManagerCallModel = () => ({
      output: {
        reply: '项目目前没有数据，无法确认经营状态。',
        claims: [
          { kind: 'observed', label: '描述型数字', value: '0 个账号，无指标', sourceRef: 'ctx' },
          { kind: 'observed', label: '数字字符串', value: '1200', sourceRef: 'ctx' }
        ]
      },
      costUsd: null
    })
    const result = await runManagerTurn({
      store,
      projectId,
      text: '汇报进展',
      callModel,
      tools: createTools([]),
      budget: makeBudget()
    })
    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    expect(result.reply).toContain('未通过校验')
    expect(result.claims.map((claim) => claim.label)).toEqual(['数字字符串'])
    expect(result.claims[0].value).toBe(1200)
    expect(result.rejectedClaims).toHaveLength(1)
    expect(result.rejectedClaims[0].claim.label).toBe('描述型数字')
    expect(result.warnings.some((warning) => warning.includes('已拒绝不合规数字声明'))).toBe(true)
  })
})

describe('只读查询 reads：宿主执行并回喂下一轮模型', () => {
  it('只有 reads 时继续下一轮；结果进入 history/steps，不写动作回执', async () => {
    const calls: ToolCall[] = []
    const seen: ManagerReadCall[] = []
    const modelInputs: ManagerModelCallInput[] = []
    const callModel: ManagerCallModel = (input) => {
      modelInputs.push(input)
      if (input.iteration === 1) {
        return {
          output: {
            reply: null,
            reads: [{ callId: 'read-1', tool: 'query_metrics', input: { granularity: 'all' } }]
          },
          costUsd: null
        }
      }
      return { output: { reply: '已读取指标并给出结论。' }, costUsd: null }
    }
    const result = await runManagerTurn({
      store,
      projectId,
      text: '查一下指标',
      callModel,
      tools: createTools(calls),
      executeRead: (call) => {
        seen.push(call)
        return {
          callId: call.callId,
          tool: call.tool,
          status: 'ok',
          result: { metrics: [{ views: 7 }] }
        }
      },
      budget: makeBudget()
    })
    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    expect(result.reply).toBe('已读取指标并给出结论。')
    expect(result.receipts).toHaveLength(0)
    expect(result.readReceipts).toEqual([
      { callId: 'read-1', tool: 'query_metrics', status: 'ok', result: { metrics: [{ views: 7 }] } }
    ])
    expect(result.steps).toHaveLength(2)
    expect(result.steps[0].readReceipts).toHaveLength(1)
    expect(modelInputs).toHaveLength(2)
    expect(modelInputs[1].history[0].readReceipts[0].result).toEqual({ metrics: [{ views: 7 }] })
    expect(result.budgetState).toMatchObject({ modelCalls: 2, toolActions: 1 })
    expect(seen).toEqual([{ callId: 'read-1', tool: 'query_metrics', input: { granularity: 'all' } }])
    expect(calls).toHaveLength(0)
  })

  it('只读查询占用 toolActions 预算；超出部分返回结构化拒绝并进入继续建议', async () => {
    const calls: ToolCall[] = []
    let modelCalls = 0
    const callModel: ManagerCallModel = () => {
      modelCalls += 1
      return {
        output: {
          reply: null,
          reads: [
            { callId: 'q1', tool: 'query_metrics', input: { granularity: 'all' } },
            { callId: 'q2', tool: 'search_resources', input: { query: 'x' } }
          ]
        },
        costUsd: null
      }
    }
    const result = await runManagerTurn({
      store,
      projectId,
      text: '查数据',
      callModel,
      tools: createTools(calls),
      executeRead: (call) => ({ callId: call.callId, tool: call.tool, status: 'ok', result: { any: 1 } }),
      budget: makeBudget({ maxToolActions: 1, maxModelCalls: 4 })
    })
    expect(modelCalls).toBe(1)
    expect(result.complete).toBe(false)
    expect(result.continuation?.reason).toBe('tool_actions')
    expect(result.continuation?.nextSteps.join('\n')).toContain('q2')
    expect(result.budgetState.toolActions).toBe(1)
    expect(result.readReceipts.map((receipt) => [receipt.callId, receipt.status])).toEqual([
      ['q1', 'ok'],
      ['q2', 'rejected']
    ])
    expect(result.readReceipts[1].reason).toContain('BUDGET_EXHAUSTED')
    expect(result.steps[0].receipts).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('没有注入只读执行器时逐条拒绝，不假装成功也不丢失模型后续回复', async () => {
    let iteration = 0
    const callModel: ManagerCallModel = () => {
      iteration += 1
      if (iteration === 1) {
        return {
          output: { reply: null, reads: [{ callId: 'r1', tool: 'get_project_state', input: {} }] },
          costUsd: null
        }
      }
      return { output: { reply: '未能读取，向 CEO 说明。' }, costUsd: null }
    }
    const result = await runManagerTurn({
      store,
      projectId,
      text: '读取',
      callModel,
      tools: createTools([]),
      budget: makeBudget()
    })
    expect(result.readReceipts).toHaveLength(1)
    expect(result.readReceipts[0]).toMatchObject({
      callId: 'r1',
      status: 'rejected',
      code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE
    })
    expect(result.complete).toBe(true)
    expect(result.reply).toContain('未能读取')
  })
})

describe('回合错误与边界', () => {
  it('动作提案不合格时只拒绝它自己：其它动作照常执行，拒绝原因进下一轮历史（spec 5.1）', async () => {
    const calls: ToolCall[] = []
    const modelInputs: ManagerModelCallInput[] = []
    const callModel: ManagerCallModel = (input) => {
      modelInputs.push(input)
      if (input.iteration === 1) {
        return {
          output: {
            reply: '一边沉淀经验，一边尝试对外发布',
            actions: [
              memoryProposal('m1'),
              {
                ...memoryProposal('m2'),
                action: { kind: 'publish_externally', payload: { taskId: 'task-1' } }
              }
            ]
          },
          costUsd: 0
        }
      }
      return { output: { reply: '发布动作被拒绝了，我不再尝试' }, costUsd: 0 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '发布内容',
      callModel,
      tools: createTools(calls),
      budget: makeBudget()
    })

    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    // 合法的动作照常执行，不合格的只拒绝它自己（解析阶段的拒绝回执排在动作回执之前）
    expect(calls.map((call) => call.actionId)).toEqual(['m1'])
    expect(result.receipts.map((receipt) => [receipt.actionId, receipt.status])).toEqual([
      ['m2', 'rejected'],
      ['m1', 'applied']
    ])
    expect(result.receipts[0].reason).toContain('publish_externally')
    expect(result.warnings.some((warning) => warning.includes('m2'))).toBe(true)
    // 拒绝原因要模型看得到：下一轮的历史渲染里有这条回执
    expect(modelInputs).toHaveLength(2)
    expect(
      modelInputs[1].history[0].receipts.some(
        (receipt) => receipt.actionId === 'm2' && receipt.reason?.includes('publish_externally')
      )
    ).toBe(true)
  })

  it('提案缺 actionId 时用序号占位拒绝；只有不合格提案的回合继续下一轮让模型看到原因', async () => {
    const calls: ToolCall[] = []
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        return {
          output: {
            reply: null,
            actions: [{ targetRef: 'task-1', expectedVersion: 1, reason: '缺 actionId', action: { kind: 'dispatch_task', payload: { taskId: 'task-1' } } }]
          },
          costUsd: 0
        }
      }
      return { output: { reply: '收到，我补上 actionId 再提交', questions: [] }, costUsd: 0 }
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '推进任务',
      callModel,
      tools: createTools(calls),
      budget: makeBudget({ maxModelCalls: 4 })
    })

    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    expect(calls).toHaveLength(0)
    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0]).toMatchObject({ actionId: '#1', status: 'rejected' })
    expect(result.warnings.some((warning) => warning.includes('#1'))).toBe(true)
  })

  it('后续模型调用失败时保留前序回执与结论，不丢弃整个回合', async () => {
    const calls: ToolCall[] = []
    const callModel: ManagerCallModel = (input) => {
      if (input.iteration === 1) {
        return {
          output: { reply: '已记录经验', actions: [memoryProposal('m1')] },
          costUsd: 0
        }
      }
      throw new Error('模型服务超时')
    }

    const result = await runManagerTurn({
      store,
      projectId,
      text: '复盘',
      callModel,
      tools: createTools(calls),
      budget: makeBudget()
    })

    expect(result.complete).toBe(false)
    expect(result.error?.code).toBe(MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    expect(result.error?.reason).toContain('模型服务超时')
    expect(result.reply).toBe('已记录经验')
    expect(result.receipts).toEqual([{ actionId: 'm1', status: 'applied' }])
    expect(result.steps).toHaveLength(1)
  })

  it('项目不存在时返回结构化错误且不调用模型', async () => {
    let called = false
    const callModel: ManagerCallModel = () => {
      called = true
      return { output: { reply: '不应到达' }, costUsd: null }
    }

    const result = await runManagerTurn({
      store,
      projectId: 'missing-project',
      text: '复盘',
      callModel,
      tools: createTools([]),
      budget: makeBudget()
    })

    expect(called).toBe(false)
    expect(result.complete).toBe(false)
    expect(result.error?.code).toBe(MANAGER_ERROR_CODES.ACTION_TARGET_INVALID)
    expect(result.budgetState).toEqual<ManagerBudgetState>({
      modelCalls: 0,
      toolActions: 0,
      costUsd: 0,
      reservedCostUsd: 0,
      startedAtMs: expect.any(Number)
    })
  })
})
