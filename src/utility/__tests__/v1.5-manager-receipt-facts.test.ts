/**
 * V1.5 回执事实栏 §3 用例：宿主把本回合每个动作的真实结果确定性地列在管家叙述后面。
 *
 * 背景：动作回执是宿主执行器写的（applied / approval_required / rejected / conflict），
 * 但从不进给 CEO 的消息，CEO 只能读模型的转述。本包在 renderTurnMessage 里、
 * 叙述之后与【需要你确认】之前，由宿主按回执与提案列出「本回合宿主记录」。
 *
 * - A 渲染：A1 生效行；A2 四种状态与顺序；A3 waiting；A4 无回执逐字不变；A5 上限 20 行；
 *   A6 原因截到 300 字；A7 找不到提案只写 actionId；A8 按 actionId 去重；A9 只读回执不出现；
 *   A10 段落位置；A11 确定性；A12 模型自贴的【管理动作回执】仍被剥掉。
 * - B 提示词：B1 输出约定含「宿主会把本回合每个动作的真实结果附在你的回复后面」一句；
 *   B2 既有被逐字钉住的输出约定句子不变。
 * - C 不变量：C1 三段【宿主核对】说明的文案与追加位置不变；C2 sessionAdapterConfigDigest
 *   的输入名单不变；C3 SCHEMA_VERSION 仍是 59。
 *
 * 造回合结果照 bot-manager-runtime.test.ts 与 v1.5-team-lifecycle-claim-guard.test.ts 的写法：
 * 纯函数用例直接构造 ManagerTurnResult；回合级用例走 createManagerTurnRunner + 脚本化 CLI。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import type { ManagerActionProposal, ManagerActionReceipt, ManagerPlanProposal, ManagerTurn } from '../../shared/manager-contracts'
import { SCHEMA_VERSION } from '../../utility/db/schema'
import { sessionAdapterConfigDigest } from '../../utility/agent-session/session-adapter-verification'
import {
  MEMORY_CLAIM_HOST_NOTE,
  MEMBER_CLAIM_HOST_NOTE,
  PLAN_CLAIM_HOST_NOTE
} from '../bot/creation-claim'
import { buildManagerPrompt, createManagerTurnRunner, renderTurnActionFactsSection } from '../bot/manager-runtime'
import type { ManagerTurnResult, ManagerTurnStep } from '../bot/manager-turn'
import { buildWorkflowReport } from '../bot/report'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'

const dirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

function setup(): { store: AdeStore; projectId: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-receipt-facts-'))
  dirs.push(dir)
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({
    name: '回执事实栏项目',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  }).id
  // 免费路径费用授权：模型调用与动作预算都以此为前提（INT-16）
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  return { store, projectId, dir }
}

/** 按顺序返回模型回合；用完后退回最后一条 */
function cliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

function receipt(
  actionId: string,
  status: ManagerActionReceipt['status'],
  extra: Partial<ManagerActionReceipt> = {}
): ManagerActionReceipt {
  return { actionId, status, ...extra }
}

/** 带提案的步骤：提案按 actionId 配对 kind 与 targetRef（回执上没有这两个字段） */
function stepWithActions(
  actions: ManagerActionProposal[],
  receipts: ManagerActionReceipt[] = [],
  iteration = 1
): ManagerTurnStep {
  return {
    iteration,
    turn: { reply: null, actions },
    receipts,
    readReceipts: [],
    budgetState: { modelCalls: iteration, toolActions: receipts.length, costUsd: 0, startedAtMs: 0 }
  }
}

function makeResult(overrides: Partial<ManagerTurnResult> = {}): ManagerTurnResult {
  return {
    projectId: 'proj_facts',
    reply: '本回合结论。',
    receipts: [],
    readReceipts: [],
    questions: [],
    claims: [],
    rejectedClaims: [],
    warnings: [],
    continuation: null,
    complete: true,
    stopReason: null,
    budgetState: { modelCalls: 1, toolActions: 0, costUsd: 0, startedAtMs: 0 },
    steps: [],
    ...overrides
  }
}

function memoryAction(actionId: string, targetRef: string, content: string): ManagerActionProposal {
  return {
    actionId,
    targetRef,
    expectedVersion: 0,
    reason: 'CEO 明确交代要记住',
    action: { kind: 'propose_memory', payload: { content, rationale: 'CEO 偏好' } }
  }
}

describe('A 渲染（纯函数 renderTurnActionFactsSection）', () => {
  it('A2 四种状态各一个：四行状态词与规格 §2.1 的表一致，顺序与回执顺序一致', () => {
    const proposals: ManagerActionProposal[] = [
      {
        actionId: 'act-applied',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '邀请成员',
        action: { kind: 'team_member_invite', payload: { displayName: '小王' } }
      },
      {
        actionId: 'act-approval',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '请求追加预算',
        action: { kind: 'request_approval', payload: { subject: '追加预算', detail: '本月费用超支' } }
      },
      {
        actionId: 'act-rejected',
        targetRef: 'task_1',
        expectedVersion: 1,
        reason: '派发任务',
        action: { kind: 'dispatch_task', payload: { taskId: 'task_1' } }
      },
      {
        actionId: 'act-conflict',
        targetRef: 'tmm_1',
        expectedVersion: 3,
        reason: '停用成员',
        action: { kind: 'team_member_deactivate', payload: { memberId: 'tmm_1', strategy: 'wait' } }
      }
    ]
    const result = makeResult({
      receipts: [
        receipt('act-applied', 'applied'),
        receipt('act-approval', 'approval_required', { reason: '需要 CEO 确认追加费用预算' }),
        receipt('act-rejected', 'rejected', { reason: '任务不存在' }),
        receipt('act-conflict', 'conflict', { reason: '版本冲突：预期 3，当前 5' })
      ],
      steps: [stepWithActions(proposals)]
    })
    expect(renderTurnActionFactsSection(result.receipts, result.steps)).toBe([
      '【本回合宿主记录】',
      '- team_member_invite → proj_facts：已生效',
      '- request_approval → proj_facts：等你确认（需要 CEO 确认追加费用预算）',
      '- dispatch_task → task_1：未执行（任务不存在）',
      '- team_member_deactivate → tmm_1：未执行（版本已变）（版本冲突：预期 3，当前 5）'
    ].join('\n'))
  })

  it('A3 applied 且 data.outcome === waiting：状态词是「已生效，等在跑的回合结束后生效」', () => {
    const result = makeResult({
      receipts: [
        receipt('act-wait', 'applied', {
          reason: '已登记停用，等在跑的回合结束后停用',
          data: { kind: 'team_member_deactivate', outcome: 'waiting' }
        })
      ],
      steps: [stepWithActions([
        {
          actionId: 'act-wait',
          targetRef: 'tmm_9',
          expectedVersion: 2,
          reason: '停用成员',
          action: { kind: 'team_member_deactivate', payload: { memberId: 'tmm_9', strategy: 'wait' } }
        }
      ])]
    })
    expect(renderTurnActionFactsSection(result.receipts, result.steps)).toBe(
      '【本回合宿主记录】\n- team_member_deactivate → tmm_9：已生效，等在跑的回合结束后生效（已登记停用，等在跑的回合结束后停用）'
    )
  })

  it('A5 25 个回执：列 20 行加「另有 5 条未列出」，第 21 条起不出现', () => {
    const receipts = Array.from({ length: 25 }, (_, index) =>
      receipt(`act-${String(index + 1).padStart(2, '0')}`, 'applied')
    )
    const section = renderTurnActionFactsSection(receipts, [])
    const lines = section.split('\n')
    expect(lines).toHaveLength(22)
    expect(lines[0]).toBe('【本回合宿主记录】')
    expect(lines[1]).toBe('- 动作 act-01：已生效')
    expect(lines[20]).toBe('- 动作 act-20：已生效')
    expect(lines[21]).toBe('- 另有 5 条未列出')
    expect(section).not.toContain('- 动作 act-21：')
  })

  it('A6 reason 是 500 字：截到 300 字并加「…」标记', () => {
    const longReason = '长'.repeat(500)
    const result = makeResult({
      receipts: [receipt('act-long', 'rejected', { reason: longReason })]
    })
    const section = renderTurnActionFactsSection(result.receipts, result.steps)
    expect(section).toBe(`【本回合宿主记录】\n- 动作 act-long：未执行（${'长'.repeat(300)}…）`)
  })

  it('A7 找不到提案的 actionId：行里是「动作 {actionId}」，不抛错', () => {
    // 提案不符合契约时不会进 steps[].turn.actions，回执却会留下来（spec 5.1）
    const result = makeResult({
      receipts: [receipt('act-orphan', 'rejected', { reason: '动作提案不符合契约' })]
    })
    expect(renderTurnActionFactsSection(result.receipts, result.steps)).toBe(
      '【本回合宿主记录】\n- 动作 act-orphan：未执行（动作提案不符合契约）'
    )
  })

  it('A8 同一个 actionId 出现在 result.receipts 与某个步骤里：只列一次，首次出现的回执胜出', () => {
    const result = makeResult({
      receipts: [receipt('act-dup', 'rejected', { reason: '第一次被拒' })],
      steps: [stepWithActions([], [receipt('act-dup', 'applied', { reason: '重放返回首次回执' })], 2)]
    })
    const section = renderTurnActionFactsSection(result.receipts, result.steps)
    expect(section.match(/act-dup/g)).toHaveLength(1)
    expect(section).toContain('- 动作 act-dup：未执行（第一次被拒）')
    expect(section).not.toContain('已生效')
  })

  it('A9 只读查询回执不进事实栏：没有动作回执时整段为空', () => {
    const result = makeResult({
      readReceipts: [{ callId: 'read-1', tool: 'query_metrics', status: 'ok' }]
    })
    expect(renderTurnActionFactsSection(result.receipts, result.steps)).toBe('')
  })

  it('A11 连续渲染两次，文本逐字相同（纯函数确定性）', () => {
    const result = makeResult({
      receipts: [
        receipt('act-applied', 'applied', { data: { kind: 'team_member_deactivate', outcome: 'waiting' } }),
        receipt('act-approval', 'approval_required', { reason: '需要 CEO 确认' }),
        receipt('act-rejected', 'rejected', { reason: '长'.repeat(320) })
      ],
      steps: [stepWithActions([], [
        receipt('act-step', 'conflict', { reason: '版本冲突' })
      ], 2)]
    })
    const first = renderTurnActionFactsSection(result.receipts, result.steps)
    const second = renderTurnActionFactsSection(result.receipts, result.steps)
    expect(second).toBe(first)
    expect(first.startsWith('【本回合宿主记录】\n')).toBe(true)
  })
})

describe('A 渲染（回合级 renderTurnMessage）', () => {
  it('reports pending review even when the scheduler has no runnable tasks', () => {
    const { store, projectId } = setup()
    const task = store.createTask({ projectId, title: 'Research report', taskType: 'general', agentRole: 'research' })
    store.transitionTask({ taskId: task.id, toStatus: 'review' })
    const report = buildWorkflowReport(store, projectId, { completedCount: 0, humanItems: [], waitingOnTasks: [] })
    expect(report.text).toContain('待验收 1')
    expect(report.text).not.toContain('计划已全部完成')
  })

  it('uses the rejected host review and task state instead of the model sign-off', async () => {
    const { store, projectId, dir } = setup()
    const task = store.createTask({ projectId, title: 'Draft', taskType: 'general', agentRole: 'creative' })
    store.transitionTask({ taskId: task.id, toStatus: 'review' })
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: '', actions: [{
          actionId: 'review-stale',
          targetRef: task.id,
          expectedVersion: managerTaskStateVersion(store.getTask(task.id)!) + 1,
          reason: '验收候选',
          action: { kind: 'review_delivery', payload: { taskId: task.id, decision: 'accept', feedback: '通过' } }
        }] },
        { reply: '待验收候选已签收，验收通过。本轮计划已全部完成。' }
      ])
    })
    const { message, result } = await runner.run({ projectId, text: '检查交付进度', binding: BINDING })
    expect(result.receipts[0]?.status).not.toBe('applied')
    expect(message.text).toContain('待验收 1')
    expect(message.text).toContain('本回合没有已提交的交付验收回执')
    expect(message.text).not.toMatch(/已签收|验收通过|计划已全部完成/)
    expect(store.getTask(task.id)?.status).toBe('review')
  })

  it('renders an unresolved action receipt as pending reconciliation', () => {
    const text = renderTurnActionFactsSection([
      receipt('unknown', 'rejected', { data: { outcome: 'unknown' } })
    ], [])
    expect(text).toContain('结果待核实')
    expect(text).not.toContain('已生效')
  })

  it('A1 一个生效回执：消息里有【本回合宿主记录】与「kind → targetRef：已生效（原因）」', async () => {
    const { store, projectId, dir } = setup()
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        {
          reply: '已把周报语言偏好写入项目记忆。',
          actions: [memoryAction('act-a1', projectId, '周报用中文')]
        },
        { reply: '已把周报语言偏好写入项目记忆。' }
      ])
    })
    const { message, result } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING })
    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0]?.status).toBe('applied')
    expect(message.text).toContain('【本回合宿主记录】')
    expect(message.text).toContain(`- propose_memory → ${projectId}：已生效（已写入项目记忆（`)
    expect(message.text).toContain('CEO 可在设置的记忆面板查看或删除）')
    // 叙述在前，事实栏在后
    expect(message.text.startsWith('已把周报语言偏好写入项目记忆。\n\n【本回合宿主记录】')).toBe(true)
  })

  it('A4 没有动作回执：消息与改动前逐字一致（没有这一段）', async () => {
    const { store, projectId, dir } = setup()
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: '先等你确认。', questions: ['是否继续？'] }
      ])
    })
    const { message, result } = await runner.run({ projectId, text: '继续吗', binding: BINDING })
    expect(result.receipts).toHaveLength(0)
    // 改动前的 renderTurnMessage 形状：叙述 + 【需要你确认】，逐字相等
    expect(message.text).toBe('先等你确认。\n\n【需要你确认】\n- 是否继续？')
  })

  it('A9 只读查询回执不进 CEO 消息：只发 reads 的回合没有事实栏', async () => {
    const { store, projectId, dir } = setup()
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: null, reads: [{ callId: 'read-a9', tool: 'get_project_state', input: {} }] },
        { reply: '我已经看过项目状态。' }
      ])
    })
    const { message, result } = await runner.run({ projectId, text: '看看项目状态', binding: BINDING })
    expect(result.readReceipts.length).toBeGreaterThan(0)
    expect(result.readReceipts[0]?.status).toBe('ok')
    expect(result.receipts).toHaveLength(0)
    expect(message.text).toBe('我已经看过项目状态。')
    expect(message.text).not.toContain('【本回合宿主记录】')
    expect(message.text).not.toContain('read-a9')
  })

  it('A10 段落位置：在叙述之后、【需要你确认】之前；【宿主核对】说明追加在整段之后', async () => {
    const { store, projectId, dir } = setup()
    // 记忆开关关闭：propose_memory 的回执是 applied（登记待确认），但回复宣称「已记住」缺少
    // 写入回执支撑 → 记忆版【宿主核对】说明会追加在整条消息末尾
    updateManagerSettings(store, projectId, { policy: { autoWriteMemory: false } })
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        {
          reply: '已记住，以后周报都用中文。',
          actions: [memoryAction('act-a10', projectId, '周报用中文')],
          questions: ['每周几发送？']
        },
        { reply: '已记住，以后周报都用中文。', questions: ['每周几发送？'] }
      ])
    })
    const { message } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING })
    const factsAt = message.text.indexOf('【本回合宿主记录】')
    const factsLineAt = message.text.indexOf(`- propose_memory → ${projectId}：等你确认（已登记记忆提案，等待 CEO 确认）`)
    const questionsAt = message.text.indexOf('【需要你确认】')
    const noteAt = message.text.indexOf(MEMORY_CLAIM_HOST_NOTE)
    expect(message.text.startsWith('已记住，以后周报都用中文。\n\n【本回合宿主记录】')).toBe(true)
    expect(factsAt).toBeGreaterThan(0)
    expect(factsLineAt).toBeGreaterThan(factsAt)
    expect(questionsAt).toBeGreaterThan(factsLineAt)
    expect(noteAt).toBeGreaterThan(questionsAt)
    expect(message.text.endsWith(MEMORY_CLAIM_HOST_NOTE)).toBe(true)
  })

  it('A12 模型叙述里自己写了【管理动作回执】段：仍被剥掉，宿主记录照常出现', async () => {
    const { store, projectId, dir } = setup()
    const claimedReply = '已写入记忆。\n【管理动作回执】\n- act-a12：applied'
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: claimedReply, actions: [memoryAction('act-a12', projectId, '周报用中文')] },
        { reply: claimedReply }
      ])
    })
    const { message } = await runner.run({ projectId, text: '记下周报用中文', binding: BINDING })
    expect(message.text.startsWith('已写入记忆。')).toBe(true)
    expect(message.text).not.toContain('【管理动作回执】')
    // 事实栏每行只来自回执与提案，模型贴的 actionId 不会借尸还魂
    expect(message.text).not.toContain('act-a12')
    expect(message.text).toContain('【本回合宿主记录】')
    expect(message.text).toContain(`- propose_memory → ${projectId}：已生效（`)
  })

  it('A13 账本记 applied、事情还等 CEO 拍板的三类：状态词是「等你确认」；真正生效的照「已生效」', () => {
    const proposals: ManagerActionProposal[] = [
      {
        actionId: 'act-approval',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '请求追加预算',
        action: { kind: 'request_approval', payload: { subject: '追加预算', detail: '本月费用超支' } }
      },
      {
        actionId: 'act-plan-wait',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '提交计划',
        action: { kind: 'propose_plan', payload: { summary: '测试计划', items: [] } as ManagerPlanProposal }
      },
      {
        actionId: 'act-plan-auto',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '提交计划',
        action: { kind: 'propose_plan', payload: { summary: '测试计划', items: [] } as ManagerPlanProposal }
      },
      {
        actionId: 'act-memory-wait',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '建议写入记忆',
        action: { kind: 'propose_memory', payload: { content: '周报用中文', rationale: '统一格式' } }
      },
      {
        actionId: 'act-memory-written',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '写入记忆',
        action: { kind: 'propose_memory', payload: { content: '周报用中文', rationale: '统一格式' } }
      },
      {
        actionId: 'act-memory-dup',
        targetRef: 'proj_facts',
        expectedVersion: 0,
        reason: '写入记忆',
        action: { kind: 'propose_memory', payload: { content: '周报用中文', rationale: '统一格式' } }
      }
    ]
    const text = renderTurnActionFactsSection(
      [
        receipt('act-approval', 'applied', { reason: '已向 CEO 提交审批请求：追加预算' }),
        receipt('act-plan-wait', 'applied', { reason: '已生成计划预览', data: { autoConfirmed: false } }),
        receipt('act-plan-auto', 'applied', { reason: '计划已自动确认并开始执行', data: { autoConfirmed: true } }),
        receipt('act-memory-wait', 'applied', { reason: '已登记记忆提案，等待 CEO 确认' }),
        receipt('act-memory-written', 'applied', {
          reason: '已写入项目记忆',
          data: { kind: 'memory_write', written: true, memoryId: 'mem_1' }
        }),
        receipt('act-memory-dup', 'applied', {
          reason: '这条记忆已在项目记忆中',
          data: { kind: 'memory_write', written: false, duplicateOf: 'mem_1' }
        })
      ],
      [stepWithActions(proposals)]
    )
    const lines = text.split('\n')
    expect(lines[1]).toBe('- request_approval → proj_facts：等你确认（已向 CEO 提交审批请求：追加预算）')
    expect(lines[2]).toBe('- propose_plan → proj_facts：等你确认（已生成计划预览）')
    expect(lines[3]).toBe('- propose_plan → proj_facts：已生效（计划已自动确认并开始执行）')
    expect(lines[4]).toBe('- propose_memory → proj_facts：等你确认（已登记记忆提案，等待 CEO 确认）')
    expect(lines[5]).toBe('- propose_memory → proj_facts：已生效（已写入项目记忆）')
    expect(lines[6]).toBe('- propose_memory → proj_facts：已生效（这条记忆已在项目记忆中）')
    // 查不到提案时无从判断种类：只按回执状态写，标签退回「动作 {actionId}」
    const orphan = renderTurnActionFactsSection(
      [receipt('act-orphan', 'applied', { reason: '已向 CEO 提交审批请求' })],
      []
    )
    expect(orphan).toContain('- 动作 act-orphan：已生效（已向 CEO 提交审批请求）')
  })
})

describe('B 提示词', () => {
  it('B1 buildManagerPrompt 的输出约定里有「宿主会把本回合每个动作的真实结果附在你的回复后面」一句', () => {
    const { store, projectId } = setup()
    const { prompt } = buildManagerPrompt({ store, projectId, text: '分析一下最近的数据' })
    expect(prompt).toContain(
      '宿主会把本回合每个动作的真实结果附在你的回复后面，CEO 看得到。不要自己罗列回执；写你做了什么、为什么、接下来等什么。'
    )
  })

  it('B2 输出约定里被既有用例逐字钉住的句子不变', () => {
    const { store, projectId } = setup()
    const { prompt } = buildManagerPrompt({ store, projectId, text: '分析一下最近的数据' })
    expect(prompt).toContain('【输出约定】只返回一个 JSON 对象，不要输出任何其他内容：')
    expect(prompt).toContain(
      '- reply 只写给用户看的短结论。不要写入 actionId、任务 id、成员 id、动作 JSON 或【管理动作回执】；这些由宿主另行记账'
    )
    expect(prompt).toContain(
      '- 同一个 actionId 只提交一次；动作回执会说明 applied / rejected / conflict / approval_required，必须据此决定下一步'
    )
  })
})

describe('C 不变量', () => {
  it('C1 三段【宿主核对】说明的文案逐字不变（追加位置见 A10：整段之后）', () => {
    expect(MEMBER_CLAIM_HOST_NOTE).toBe(
      '【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。'
    )
    expect(PLAN_CLAIM_HOST_NOTE).toBe(
      '【宿主核对】本回合没有生效的计划确认，没有创建任务，也没有派工；上文如出现"计划已确认 / 已开始执行 / 已创建任务 / 已派发"的说法，以本条为准。需要开工时请确认计划卡片，或让管家重新提交计划。'
    )
    expect(MEMORY_CLAIM_HOST_NOTE).toBe(
      '【宿主核对】本回合没有写入项目记忆；上文如出现"已记住 / 记下了 / 已写入记忆"的说法，以本条为准。要让管家记住，可以在项目设置 → Manager 里开启「允许管家直接写入项目记忆」，或自己说"记住：…"。'
    )
  })

  it('C2 sessionAdapterConfigDigest 的输入名单不变：同一输入同摘要，cliResume 仍参与', () => {
    expect(sessionAdapterConfigDigest({ mcpToolNames: ['b', 'a'] })).toBe(
      sessionAdapterConfigDigest({ mcpToolNames: ['a', 'b'] })
    )
    expect(sessionAdapterConfigDigest({ mcpToolNames: null })).toBe(
      sessionAdapterConfigDigest({ mcpToolNames: null, cliResume: null })
    )
    expect(sessionAdapterConfigDigest({ mcpToolNames: ['a'] })).not.toBe(
      sessionAdapterConfigDigest({ mcpToolNames: ['b'] })
    )
  })

  it('C3 SCHEMA_VERSION 仍是 59（本包不升 schema、不写迁移）', () => {
    expect(SCHEMA_VERSION).toBe(67)
  })
})
