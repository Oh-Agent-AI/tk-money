import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentSession, AgentTurnUsage, OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import type { ManagerTurn } from '../../shared/manager-contracts'
import { buildManagerPrompt, createManagerTurnRunner, MANAGER_DUTY } from '../bot/manager-runtime'
import { readSessionLedgerEntry } from '../bot/turn-ledger'
import { buildRepairPrompt, buildSessionRepairPrompt, collectRepairIssues } from '../bot/structured-repair'
import { createBotRuntime } from '../bot/runtime'
import { createAgentSession } from '../db/agent-sessions'
import {
  defaultManagerPolicy,
  getManagerSettings,
  managerSettingsKey,
  updateManagerSettings
} from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import * as contextQuery from '../search/context-query'
import { RELATED_CONTEXT_MAX_ITEMS } from '../search/context-query'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runStructuredCli } from '../runtime/cli-runner'
import { resetBotTurnUsageCacheForTests } from '../bot/turn'
import type { BotTurnSendOptions, BotTurnSessionPort } from '../bot/turn'
import { getToolSpec } from '../tools/tool-registry'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { isManagerActionRecorded, readManagerActionUsage } from '../db/manager-state'
import { getManagerEvent } from '../db/manager-events'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'Manager 测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id }
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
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

function dispatchTurn(taskId: string, reply: string, expectedVersion: number): ManagerTurn {
  return {
    reply,
    actions: [
      {
        actionId: 'a1',
        targetRef: taskId,
        expectedVersion,
        reason: '推进调研',
        action: { kind: 'dispatch_task', payload: { taskId } }
      }
    ]
  }
}

describe('Manager 项目级设置', () => {
  it('未配置时默认启用且策略全开（能力解锁）；显式关闭的对照读回 false', () => {
    const { store, projectId } = setup()
    const settings = getManagerSettings(store, projectId)
    // V1.5 能力默认解锁 §2.1：没有设置记录的项目启用 Manager、全开、上限 3/20
    expect(settings.enabled).toBe(true)
    expect(settings.policy).toEqual(defaultManagerPolicy())
    // 对照：显式关闭过的项目按存值，不随默认值翻转
    updateManagerSettings(store, projectId, { enabled: false })
    expect(getManagerSettings(store, projectId).enabled).toBe(false)
    expect(getManagerSettings(store, projectId).policy).toEqual(defaultManagerPolicy())
  })

  it('更新后持久化并把非法上限归一化为最严格取值', () => {
    const { store, projectId } = setup()
    const next = updateManagerSettings(store, projectId, {
      enabled: true,
      policy: {
        autoDispatchApprovedTasks: true,
        maxRecoveryAttempts: -3,
        maxAdditionalTasks: 2.7
      }
    })
    expect(next.enabled).toBe(true)
    expect(next.policy.autoDispatchApprovedTasks).toBe(true)
    expect(next.policy.maxRecoveryAttempts).toBe(0)
    expect(next.policy.maxAdditionalTasks).toBe(2)
    expect(getManagerSettings(store, projectId)).toEqual(next)
  })

  it('存储内容损坏时退回最小权限，绝不放宽', () => {
    const { store, projectId } = setup()
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(managerSettingsKey(projectId), '{这不是合法 JSON', new Date().toISOString())
    const settings = getManagerSettings(store, projectId)
    expect(settings.enabled).toBe(false)
    expect(settings.policy.autoDispatchApprovedTasks).toBe(false)
    expect(settings.policy.maxAdditionalTasks).toBe(0)
  })

  it('项目不存在时拒绝写入设置', () => {
    const { store } = setup()
    expect(() => updateManagerSettings(store, 'no-such-project', { enabled: true })).toThrow()
  })
})

describe('Manager 提示词装配', () => {
  it('包含平台规则、经营上下文、管理技能与工具预取回执', () => {
    const { store, projectId } = setup()
    const bundle = buildManagerPrompt({
      store,
      projectId,
      text: '最近推广效果不好，帮我分析一下原因'
    })
    expect(bundle.prompt).toContain('【平台规则')
    expect(bundle.prompt).toContain('【经营上下文与工具结果')
    expect(bundle.prompt).toContain('【管理技能')
    expect(bundle.skillTraces.length).toBe(5)
    expect(bundle.skillDiagnostics).toEqual([])
    expect(bundle.toolReceipts.length).toBe(3)
  })

  it('A1 MANAGER_DUTY 在 PLATFORM_RULES 之后带键 duty，首回合全文含，同原生会话第二回合按台账不再重发', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const bundle = buildManagerPrompt({ store, projectId, text: '请安排团队完成这件事' })
    // 段落顺序：平台规则 → duty → skills（其余略）
    expect(bundle.segments[0]).toEqual({ text: expect.stringContaining('【平台规则') })
    expect(bundle.segments[1]).toEqual({ key: 'duty', text: MANAGER_DUTY })
    expect(bundle.segments[2]).toMatchObject({ key: 'skills' })
    expect(MANAGER_DUTY).toContain('你是项目负责人，对 CEO 委托的工作结果负责。')
    expect(MANAGER_DUTY).toContain('只有涉及额外授权、重要经营决策、缺少外部凭据，或者合理解决方案已经耗尽时，才请求 CEO 介入。')
    expect(bundle.prompt).toContain(MANAGER_DUTY)

    const fake = fakeRotatingManagerSessions(projectId, [
      JSON.stringify({ reply: '第一回合' }),
      JSON.stringify({ reply: '第二回合' })
    ])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    await runner.run({ projectId, text: '第一条', binding: BINDING })
    await runner.run({ projectId, text: '第二条', binding: BINDING })

    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[0]!.text).toContain(MANAGER_DUTY)
    const recordId = fake.sends[0]!.sessionId
    const entry = readSessionLedgerEntry(store, projectId, recordId, `native_of_${recordId}`)
    expect(Object.keys(entry?.blocks ?? {}).sort()).toEqual([
      'duty',
      'outputContract',
      'payloadGuide',
      'readGuide',
      'readToolCatalog',
      'skills'
    ])
    expect(entry?.blocks.duty).toBeDefined()
    // 同原生会话第二回合：duty 块按台账裁掉，不再重发
    expect(fake.sends[1]!.text).not.toContain(MANAGER_DUTY)
    expect(fake.sends[1]!.text).toContain('【常驻说明】')
  })
})

describe('Manager 回合运行器', () => {
  it('自动派发开关关闭时预授权动作被拒绝，任务状态不变', async () => {
    const { store, projectId } = setup()
    // V1.5 能力默认解锁后，这个行为只在 CEO 显式关掉开关时成立（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, projectId, { policy: { autoDispatchApprovedTasks: false } })
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '调研任务'
    })
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliSequence([
        {
          ...dispatchTurn(task.id, '我先看了数据，建议先停掉低效渠道。', managerTaskStateVersion(task)),
          questions: ['是否确认停止该渠道？']
        },
        { reply: '我先等你确认。' }
      ])
    })
    const { result, message } = await runner.run({ projectId, text: '分析一下', binding: BINDING })

    // reply 取最近一次非空模型回复；第一步的结论仍在 steps 里可追溯
    expect(result.reply).toContain('我先等你确认')
    expect(result.steps[0].turn.reply).toContain('建议先停掉低效渠道')
    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0].status).toBe('rejected')
    expect(result.receipts[0].reason).toContain('autoDispatchApprovedTasks')
    expect(store.getTask(task.id)?.status).toBe('todo')
    expect(message.text).toContain('需要你确认')
    expect(message.text).toContain('是否确认停止该渠道？')
  })

  it('授权通过后执行器真实派发，跨回合相同 actionId 不会重复派发', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, {
      enabled: true,
      policy: { autoDispatchApprovedTasks: true }
    })
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '调研任务'
    })
    store.savePlanConfirmation('plan_dispatch_test', projectId, [task.id])
    let starts = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      startWorkflow: () => {
        starts += 1
      },
      cliRunnerOverride: cliSequence([
        dispatchTurn(task.id, '已按授权派发。', managerTaskStateVersion(task)),
        { reply: '派发完成。' },
        dispatchTurn(task.id, '再次派发。', managerTaskStateVersion(task)),
        { reply: '派发完成。' }
      ])
    })
    const { result } = await runner.run({ projectId, text: '继续推进', binding: BINDING })

    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0].status).toBe('applied')
    expect(result.receipts[0].reason).toContain('已请求唤醒项目调度器')
    expect(starts).toBe(1)
    expect(isManagerActionRecorded(store, projectId, 'a1')).toBe(true)
    expect(store.getTask(task.id)?.status).toBe('todo')

    // 新回合重投同一份动作：命中跨回合幂等账本并返回首次原回执，不再调用执行循环
    const second = await runner.run({ projectId, text: '继续推进', binding: BINDING })
    expect(second.result.receipts).toEqual(result.receipts)
    expect(starts).toBe(1)
  })

  it('同一回合内重复提交的 actionId 只生效一次，重投返回首次原回执', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, {
      enabled: true,
      policy: { autoDispatchApprovedTasks: true }
    })
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '调研任务'
    })
    store.savePlanConfirmation('plan_dispatch_duplicate', projectId, [task.id])
    const version = managerTaskStateVersion(task)
    const action = dispatchTurn(task.id, '派发', version).actions![0]
    let starts = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      startWorkflow: () => {
        starts += 1
      },
      cliRunnerOverride: cliSequence([
        { reply: '派发', actions: [action, action] },
        { reply: '完成' }
      ])
    })
    const { result } = await runner.run({ projectId, text: '继续推进', binding: BINDING })

    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0].status).toBe('applied')
    expect(result.receipts[1]).toEqual(result.receipts[0])
    expect(result.budgetState.toolActions).toBe(1)
    expect(starts).toBe(1)
    expect(readManagerActionUsage(store, projectId)).toEqual({
      recoveryAttemptsUsed: 0,
      additionalTasksUsed: 0
    })
    expect(store.getTask(task.id)?.status).toBe('todo')
  })

  it('整份输出读不了时带不合格项修复一次；两次调用都先过费用门禁并记账（spec 5.3）', async () => {
    const { store, projectId } = setup()
    const prompts: string[] = []
    const rawOutput = '{"reply": 42}'
    let calls = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: (async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        calls += 1
        if (calls === 1) {
          // 真实 runStructuredCli 的形状：zod 校验失败时把受限原始输出挂在错误上再抛
          const error = new z.ZodError([{
            code: 'invalid_type',
            expected: 'string',
            received: 'number',
            path: ['reply'],
            message: 'Expected string, received number'
          }])
          Object.assign(error, { rawOutput })
          throw error
        }
        return { data: { reply: '修复后给出的结论' }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })
    const { result } = await runner.run({ projectId, text: '分析一下', binding: BINDING })

    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    expect(result.reply).toBe('修复后给出的结论')
    expect(calls).toBe(2)
    // 修复提示带不合格字段与上一次的原文
    expect(prompts[1]).toContain('你上一次的回复程序读不了')
    expect(prompts[1]).toContain('reply')
    expect(prompts[1]).toContain(rawOutput)
    // 两次调用各自过了费用门禁：两次放行、两次记账
    const allowed = store
      .listAuditLogs(projectId, 100)
      .filter((log) => log.action === 'cost.manager_call_allowed')
    expect(allowed).toHaveLength(2)
    const recorded = store
      .listAuditLogs(projectId, 100)
      .filter((log) => log.action === 'cost.manager_call_result')
    expect(recorded).toHaveLength(2)
  })

  it('修复也救不回来时带两轮不合格项报错，两笔调用都已记账', async () => {
    const { store, projectId } = setup()
    let calls = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: (async (request: { prompt: string }) => {
        void request.prompt
        calls += 1
        const error = new z.ZodError([{
          code: 'invalid_type',
          expected: 'object',
          received: 'number',
          path: [],
          message: 'Expected object, received number'
        }])
        Object.assign(error, { rawOutput: `bad-output-${calls}` })
        throw error
      }) as unknown as typeof runStructuredCli
    })
    const { result } = await runner.run({ projectId, text: '分析一下', binding: BINDING })

    expect(result.error).toBeDefined()
    expect(calls).toBe(2)
    const allowed = store
      .listAuditLogs(projectId, 100)
      .filter((log) => log.action === 'cost.manager_call_allowed')
    expect(allowed).toHaveLength(2)
  })
})

describe('对话入口接线', () => {
  it('关闭时保持既有四意图路径，开启后改走 Manager 回合', async () => {
    const { store, projectId } = setup()
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    // 经典路径是「显式关闭」的对照：默认解锁后必须写明 enabled=false 才走旧路径（§2.6）
    updateManagerSettings(store, projectId, { enabled: false })

    const interpret = vi.fn(async () => ({
      intent: 'chat' as const,
      reply: '旧路径回复',
      goalText: null,
      control: null,
      modelUsed: null
    }))
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      interpretConversation: interpret,
      cliRunnerOverride: (async (request) => {
        if (request.prompt.includes('【CEO 这条消息】先做第二个方案')) {
          expect(request.prompt).toContain('方案一：完善产品页。方案二：做演示视频。')
          return { data: { reply: '先做演示视频。' }, modelUsed: 'test-model' }
        }
        return { data: { reply: 'Manager 回复。方案一：完善产品页。方案二：做演示视频。' }, modelUsed: 'test-model' }
      }) as typeof runStructuredCli
    })

    const legacy = await bot.send(projectId, '你好')
    expect(interpret).toHaveBeenCalledTimes(1)
    expect(legacy[legacy.length - 1].text).toBe('旧路径回复')

    updateManagerSettings(store, projectId, { enabled: true })
    const managed = await bot.send(projectId, '分析一下推广效果')
    expect(interpret).toHaveBeenCalledTimes(1)
    expect(managed[managed.length - 1].text).toContain('Manager 回复')
    expect(getManagerEvent(store, `ceo_request:${managed[0].id}`)).toMatchObject({
      type: 'ceo_request',
      status: 'processed'
    })
    const followUp = await bot.send(projectId, '先做第二个方案')
    expect(followUp.at(-1)?.text).toContain('先做演示视频')
  })
})

describe('Manager 只读查询接线', () => {
  it('真实执行器的 search_resources 结果会在下一次模型提示词中回喂', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '独特查询目标-42'
    })
    const prompts: string[] = []
    let index = 0
    const turns: ManagerTurn[] = [
      {
        reply: null,
        reads: [
          {
            callId: 'r1',
            tool: 'search_resources',
            input: { query: '独特查询目标-42', limit: 5 }
          }
        ]
      },
      { reply: '已根据查询结果定位到任务。' }
    ]
    const runnerOverride = (async (request: { prompt: string }) => {
      prompts.push(request.prompt)
      const turn = turns[Math.min(index, turns.length - 1)]
      index += 1
      return { data: turn, modelUsed: 'test-model' }
    }) as unknown as typeof runStructuredCli
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: runnerOverride
    })
    const { result } = await runner.run({ projectId, text: '查一下项目里的独特任务', binding: BINDING })
    expect(result.error).toBeUndefined()
    expect(result.complete).toBe(true)
    expect(result.reply).toContain('定位到任务')
    expect(result.readReceipts).toHaveLength(1)
    expect(result.readReceipts[0]).toMatchObject({
      callId: 'r1',
      tool: 'search_resources',
      status: 'ok'
    })
    expect(result.steps).toHaveLength(2)
    expect(result.receipts).toHaveLength(0)
    expect(result.budgetState.toolActions).toBe(1)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('只读查询 r1（search_resources）')
    expect(prompts[1]).toContain('独特查询目标-42')
  })
})

describe('Manager 会话驱动路径（实时事件来源）', () => {
  function fakeManagerSessions(projectId: string, replies: string[]) {
    const opened: OpenAgentSessionInput[] = []
    const sends: Array<{
      sessionId: string
      text: string
      options: BotTurnSendOptions | undefined
    }> = []
    let currentId: string | null = null
    const port: BotTurnSessionPort = {
      async open(input) {
        opened.push(input)
        if (!currentId) currentId = 'sess_mgr_' + opened.length
        return {
          id: currentId,
          projectId,
          agentRole: 'coordinator',
          runtimeId: input.runtimeId ?? 'cli_codex',
          nativeSessionId: 'native-mgr-' + opened.length,
          modelOverride: input.modelOverride ?? null,
          effort: input.effort ?? null,
          endpointId: input.endpointId ?? null,
          status: 'active',
          title: null,
          titleSource: null,
          workDir: null,
          surface: input.surface ?? 'bot',
          purpose: 'interactive',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString()
        } as AgentSession
      },
      async send(sessionId, text, options) {
        sends.push({ sessionId, text, options })
        const reply = replies[Math.min(sends.length - 1, replies.length - 1)]
        return { stopReason: 'end_turn', text: reply, modelUsed: 'session-model', usage: null }
      },
      close() {}
    }
    return { port, opened, sends }
  }

  it('提供 sessions 且是会话驱动时，模型调用走 surface=bot 的会话回合', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeManagerSessions(projectId, [JSON.stringify({ reply: '会话路径回复' })])
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      sessions: fake.port
    })
    const { result, message } = await runner.run({ projectId, text: '在吗', binding: BINDING })

    expect(fake.opened).toHaveLength(1)
    expect(fake.opened[0]).toMatchObject({
      surface: 'bot',
      runtimeId: 'cli_codex',
      contextKey: 'orchestrator:main_chat'
    })
    expect(fake.sends).toHaveLength(1)
    expect(fake.sends[0]?.options).toMatchObject({ phase: 'interpret' })
    expect(fake.sends[0]?.options?.outputSchema).toMatchObject({ type: 'object' })
    expect(result.reply).toBe('会话路径回复')
    expect(message.text).toContain('会话路径回复')
  })

  it('会话路径格式不合格时沿用 Manager 的修复循环在同一会话再调一次', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeManagerSessions(projectId, [
      '不是 JSON',
      JSON.stringify({ reply: '修好了' })
    ])
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      sessions: fake.port
    })
    const { result, message } = await runner.run({ projectId, text: '在吗', binding: BINDING })

    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[1]?.sessionId).toBe(fake.sends[0]?.sessionId)
    expect(fake.sends[1]?.text).toContain('格式修复')
    expect(result.reply).toBe('修好了')
    expect(message.text).toContain('修好了')
  })
})

// ==================== 会话上下文期一（§5）：会话车道按台账少发（§11 B/C/E/F） ====================
//
// 走真实装配（buildManagerPrompt + runManagerTurn 的会话车道）。假端口比上面的
// fakeManagerSessions 多两件事：close 过才换记录（模拟换会话真正换新），send 可以按次序
// 给用量与 stopReason。台账断言用真实库（readSessionLedgerEntry）。

const SIX_SESSION_BLOCK_MARKERS = [
  '你是项目负责人，对 CEO 委托的工作结果负责。',
  '【管理技能',
  '【可用只读工具',
  '【输出约定】',
  '【动作 payload 字段',
  '【只读查询 reads 的 input'
] as const

interface RotatingPortOptions {
  /** 每次 send 依次返回的用量 */
  usageBySend?: Array<AgentTurnUsage | null>
  /** 每次 send 依次返回的 stopReason；缺省 end_turn */
  stopReasonsBySend?: Array<string>
  /** 给了它就按「挂上了宿主工具」处理（§6.4 的工具通道；简报末行换写法、不附代查） */
  hostToolsAttached?: boolean
}

/** 会话车道用的假端口：同一 contextKey 复用同一条记录，close 过之后重新 open 才换记录与原生 id */
function fakeRotatingManagerSessions(
  projectId: string,
  replies: string[],
  options: RotatingPortOptions = {}
) {
  const opened: OpenAgentSessionInput[] = []
  const sends: Array<{ sessionId: string; text: string; options: BotTurnSendOptions | undefined }> = []
  const closes: string[] = []
  const closedIds = new Set<string>()
  let currentId: string | null = null

  const port: BotTurnSessionPort = {
    async open(input) {
      opened.push(input)
      if (!currentId || closedIds.has(currentId)) {
        currentId = `sess_mgr_${opened.length}`
        closedIds.delete(currentId)
      }
      return {
        id: currentId,
        projectId,
        agentRole: 'coordinator',
        runtimeId: input.runtimeId ?? 'cli_codex',
        // 原生会话 id 跟着会话记录走（服务层复用记录时按 nativeSessionId 续接），换记录才换 id
        nativeSessionId: `native_of_${currentId}`,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null,
        endpointId: input.endpointId ?? null,
        status: 'active',
        title: null,
        titleSource: null,
        workDir: null,
        surface: input.surface ?? 'bot',
        purpose: 'interactive',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString()
      } as AgentSession
    },
    async send(sessionId, text, sendOptions) {
      sends.push({ sessionId, text, options: sendOptions })
      const index = sends.length - 1
      return {
        stopReason: options.stopReasonsBySend?.[index] ?? 'end_turn',
        text: replies[Math.min(index, replies.length - 1)],
        modelUsed: 'session-model',
        usage: options.usageBySend?.[index] ?? null
      }
    },
    close(sessionId: string) {
      closes.push(sessionId)
      closedIds.add(sessionId)
    },
    ...(options.hostToolsAttached ? { hostToolsAttached: () => true } : {})
  }
  return { port, opened, sends, closes }
}

/** 带只读查询的模型回合：宿主执行 reads 后把回执喂给下一次调用（驱动 3 次迭代用） */
function readsTurn(callId: string): ManagerTurn {
  return { reply: null, reads: [{ callId, tool: 'get_project_state', input: {} }] }
}

describe('会话上下文期一：会话车道按台账少发', () => {
  beforeEach(() => {
    resetBotTurnUsageCacheForTests()
  })

  it('B1 一个回合 3 次模型调用：第 1 次带十段，第 2、3 次只带回声、历史与调用序号；台账记下六个说明块', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, [
      JSON.stringify(readsTurn('r1')),
      JSON.stringify(readsTurn('r2')),
      JSON.stringify({ reply: '三次调用的结论' })
    ])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '查一下现状再给结论', binding: BINDING })

    expect(result.reply).toBe('三次调用的结论')
    expect(fake.sends).toHaveLength(3)

    // 第 1 次调用：十段全量（新原生会话的第一次发送）
    const first = fake.sends[0]!.text
    for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(first).toContain(marker)
    expect(first).toContain('【经营上下文与工具结果（只读）】')
    expect(first).toContain('【CEO 这条消息】查一下现状再给结论')
    expect(first).toContain('【本回合第 1 次模型调用】')
    expect(first).not.toContain('【常驻说明】')

    // 台账副作用：六个说明块记为已送达
    const recordId = fake.sends[0]!.sessionId
    const entry = readSessionLedgerEntry(store, projectId, recordId, `native_of_${recordId}`)
    expect(Object.keys(entry?.blocks ?? {}).sort()).toEqual([
      'duty',
      'outputContract',
      'payloadGuide',
      'readGuide',
      'readToolCatalog',
      'skills'
    ])

    // 第 2、3 次调用：说明块与经营上下文不再发，历史与调用序号照带；回声每次都在
    for (const [index, send] of [fake.sends[1]!, fake.sends[2]!].entries()) {
      for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(send.text).not.toContain(marker)
      expect(send.text).not.toContain('【经营上下文与工具结果（只读）】')
      expect(send.text).toContain('【平台规则')
      expect(send.text).toContain('只返回一个 JSON 对象，不要输出任何其他内容。')
      expect(send.text).toContain('【已完成步骤与真实回执】')
      expect(send.text).toContain(`【本回合第 ${index + 2} 次模型调用】`)
    }
    // 只读查询的回执进了第 2 次调用的历史段
    expect(fake.sends[1]!.text).toContain('只读查询 r1')
    expect(fake.sends[2]!.text).toContain('只读查询 r2')
  })

  it('B2 第 2 次起发送的字符数小于第 1 次的三分之一（固定夹具）', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, [
      // 回执要小：查不到任何资源的检索，历史段才不会把第二次发送撑大
      JSON.stringify({ reads: [{ callId: 's1', tool: 'search_resources', input: { query: '不存在的资源xyzzy' } }] }),
      JSON.stringify({ reply: '结论' })
    ])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    await runner.run({ projectId, text: '查一下现状再给结论', binding: BINDING })

    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[1]!.text.length).toBeLessThan(fake.sends[0]!.text.length / 3)
    // 固定夹具下的具体数值：第一次整包约 2.6 万字符，第二次只有回声、一条小回执与调用序号
    expect(fake.sends[0]!.text.length).toBeGreaterThan(20_000)
    expect(fake.sends[1]!.text.length).toBeLessThan(1_000)
  })

  it('B3 回合内换会话：第 1 次调用后占用过阈值，第 2 次调用重新传十段并接历史与调用序号', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(
      projectId,
      [JSON.stringify(readsTurn('r1')), JSON.stringify({ reply: '换会话后的结论' })],
      { usageBySend: [{ contextOccupancy: { used: 260_000, size: 1_000_000 } }] }
    )
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '查一下现状再给结论', binding: BINDING })

    expect(result.reply).toBe('换会话后的结论')
    expect(fake.sends).toHaveLength(2)
    // 换会话真正换新：close 之后的 open 带 fresh
    expect(fake.closes).toHaveLength(1)
    // open 次序：迭代 1 打开 → 迭代 2 先复用旧记录、判出要换 → close → 带 fresh 重新打开
    expect(fake.opened).toHaveLength(3)
    expect(fake.opened[2]?.fresh).toBe(true)
    expect(fake.sends[1]!.sessionId).not.toBe(fake.sends[0]!.sessionId)

    // 第 2 次调用（新原生会话的第一回合）：六个说明块与经营上下文重新带上，历史与调用序号照接
    const second = fake.sends[1]!.text
    for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(second).toContain(marker)
    expect(second).toContain('【经营上下文与工具结果（只读）】')
    expect(second).toContain('【已完成步骤与真实回执】')
    expect(second).toContain('【本回合第 2 次模型调用】')
    expect(second).toContain('只读查询 r1')
  })

  it('C1 会话路径的格式修复只发两段：回声之后就是【格式修复】，不含说明块与经营上下文', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const badOutput = '这不是 JSON'
    const fake = fakeRotatingManagerSessions(projectId, [badOutput, JSON.stringify({ reply: '修好了' })])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '在吗', binding: BINDING })

    expect(result.reply).toBe('修好了')
    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[1]!.sessionId).toBe(fake.sends[0]!.sessionId)
    const repairSend = fake.sends[1]!.text
    expect(repairSend.startsWith('【平台规则')).toBe(true)
    expect(repairSend).toContain('【格式修复】你上一次的回复程序读不了：')
    expect(repairSend).toContain(badOutput)
    for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(repairSend).not.toContain(marker)
    expect(repairSend).not.toContain('【经营上下文与工具结果（只读）】')
    // 回声行补上：本次发送不带输出约定块
    expect(repairSend).toContain('只返回一个 JSON 对象，不要输出任何其他内容。')
    // 会话车道的修复还会点明 Manager 顶层字段，减少 ACP 自由文本运行时反复输出非 JSON
    expect(repairSend).toContain('必须输出单个 JSON 对象，顶层字段只能使用：reply、actions、reads、questions、claims')
    // 台账在第一次发送后就已记账，修复那一次不重发也不覆盖
    const entry = readSessionLedgerEntry(store, projectId, fake.sends[0]!.sessionId, `native_of_${fake.sends[0]!.sessionId}`)
    expect(Object.keys(entry?.blocks ?? {})).toHaveLength(6)
  })

  it('C2 两次都不合格：仍带两轮不合格项报错，会话里的修复发送还是只有两段（既有语义不变）', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, ['两次都不是 JSON', '还是不是 JSON'])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '在吗', binding: BINDING })

    expect(result.error).toBeDefined()
    // 修复过仍不对：失败文案带上「让它改了一次仍不对」
    expect(result.error?.reason).toContain('让它改了一次仍不对')
    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[1]!.text).toContain('【格式修复】')
    expect(fake.sends[1]!.text).not.toContain('【管理技能')
  })

  it('C3 修复之前回合内换了会话（第 1 次发送把占用顶过阈值）：修复发送退回十段再接修复说明，不把两段发进一条空会话', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const badOutput = '这不是 JSON'
    const fake = fakeRotatingManagerSessions(
      projectId,
      [badOutput, JSON.stringify({ reply: '换会话后修好了' })],
      { usageBySend: [{ contextOccupancy: { used: 260_000, size: 1_000_000 } }] }
    )
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '在吗', binding: BINDING })

    expect(result.error).toBeUndefined()
    expect(result.reply).toBe('换会话后修好了')
    expect(fake.sends).toHaveLength(2)
    // 修复那一次打开会话时占用已过阈值：先 close 再带 fresh 重开
    expect(fake.closes).toHaveLength(1)
    expect(fake.sends[1]!.sessionId).not.toBe(fake.sends[0]!.sessionId)
    const repairSend = fake.sends[1]!.text
    // 新会话什么都没收到过：六个说明块与经营上下文先补齐（没有指引行），修复说明接在后面
    for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(repairSend).toContain(marker)
    expect(repairSend).toContain('【经营上下文与工具结果（只读）】')
    expect(repairSend).toContain('【CEO 这条消息】在吗')
    expect(repairSend).not.toContain('【常驻说明】')
    expect(repairSend).toContain('【格式修复】你上一次的回复程序读不了：')
    expect(repairSend).toContain(badOutput)
    // 这次发送带上的说明块照常记进新会话的台账
    const entry = readSessionLedgerEntry(
      store,
      projectId,
      fake.sends[1]!.sessionId,
      `native_of_${fake.sends[1]!.sessionId}`
    )
    expect(Object.keys(entry?.blocks ?? {})).toHaveLength(6)
  })

  it('E1/E2 一次完整会话（首回合、3 次迭代、一次修复）：六个说明块与经营上下文各完整出现一次，平台规则每次都在', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const text = '查一下现状再给结论'
    // 回合开始前装配一次：同一进程同一库状态，十段与 runner 内部的那份逐字相同
    const preBundle = buildManagerPrompt({ store, projectId, text })
    const sixBlocksAndContext = [
      preBundle.segments[1]!, // duty
      preBundle.segments[2]!, // skills
      preBundle.segments[3]!, // readToolCatalog
      preBundle.segments[4]!, // 经营上下文与工具结果（回合块）
      preBundle.segments[7]!, // outputContract
      preBundle.segments[8]!, // payloadGuide
      preBundle.segments[9]! // readGuide
    ].map((segment) => segment.text)

    const fake = fakeRotatingManagerSessions(projectId, [
      JSON.stringify({ reply: '第一回合结论' }),
      // 第 2 回合：第 1 次输出读不了 → 修复；修复后给 reads → 第 3 次迭代 → 最终结论
      '还是不是 JSON',
      JSON.stringify(readsTurn('r1')),
      JSON.stringify(readsTurn('r2')),
      JSON.stringify({ reply: '完整会话的最终结论' })
    ])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    await runner.run({ projectId, text, binding: BINDING })
    await runner.run({ projectId, text, binding: BINDING })

    // 5 次发送：回合 1 一次；回合 2 的整包、修复、两次三段
    expect(fake.sends).toHaveLength(5)
    const concatenated = fake.sends.map((send) => send.text).join('\n\n')
    for (const blockText of sixBlocksAndContext) {
      expect(concatenated).toContain(blockText)
    }

    // E2：平台规则每次都在；每次发送要么带 CEO 这条消息、要么带调用序号、要么带修复说明
    for (const send of fake.sends) {
      expect(send.text).toContain('【平台规则')
      expect(
        send.text.includes('【CEO 这条消息】') ||
          send.text.includes('【本回合第') ||
          send.text.includes('【格式修复】')
      ).toBe(true)
    }
  })

  it('L10 一次性车道只增不改：没有命中时提示词与基线逐字相同（含修复）；有命中时整包之后多一段【相关记录】', async () => {
    // 半边一：库里没有能命中的记录（与原 F1 同一夹具），每次调用的提示词与基线逐字相同
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const prompts: string[] = []
    const rawOutput = '{"reply": 42}'
    const firstError = new z.ZodError([
      { code: 'invalid_type', expected: 'string', received: 'number', path: ['reply'], message: 'Expected string, received number' }
    ])
    Object.assign(firstError, { rawOutput })
    let calls = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: (async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        calls += 1
        if (calls === 1) throw firstError
        if (calls === 2) return { data: readsTurn('r1'), modelUsed: 'test-model' }
        if (calls === 3) return { data: readsTurn('r2'), modelUsed: 'test-model' }
        return { data: { reply: '一次性车道的最终结论' }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })

    const text = '查一下现状再给结论'
    const preBundle = buildManagerPrompt({ store, projectId, text })
    const { result } = await runner.run({ projectId, text, binding: BINDING })
    expect(result.reply).toBe('一次性车道的最终结论')
    expect(prompts).toHaveLength(4)
    expect(prompts.every((prompt) => !prompt.includes('【相关记录'))).toBe(true)

    // 第 1 次：[bundle.prompt, 调用序号] —— 基线公式逐字相同
    expect(prompts[0]).toBe(
      [preBundle.prompt, '【本回合第 1 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。'].join('\n\n')
    )
    // 修复那一次：buildRepairPrompt（原提示词在前）逐字相同
    expect(prompts[1]).toBe(
      buildRepairPrompt(prompts[0]!, collectRepairIssues(firstError), rawOutput)
    )
    // 第 2、3 次：整包 + 历史段 + 调用序号（历史段里能看到上一步的回执）
    for (const [index, prompt] of [prompts[2]!, prompts[3]!].entries()) {
      expect(prompt.startsWith(preBundle.prompt + '\n\n【已完成步骤与真实回执】')).toBe(true)
      expect(prompt.endsWith(`【本回合第 ${index + 2} 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。`)).toBe(true)
      expect(prompt).toContain(`只读查询 r${index + 1}`)
    }

    // 半边二：有命中时整包之后多一段【相关记录】，其余不变
    const hitStore = new AdeStore(':memory:')
    try {
      const hitProject = hitStore.createProject({ name: '代查命中项目', category: '解压玩具', budgetDailyUsd: 50, budgetMonthlyUsd: 500 })
      ensureDefaultTeam(hitStore, hitProject.id)
      sendTeamMessage(hitStore, {
        send: { projectId: hitProject.id, clientRequestId: 'l10-hit', operationKind: 'message', text: '推广分析的数据都在后台，美国区最近回调', mode: 'discuss' }
      })
      allowFreeManagerRuntime(hitStore, hitProject.id, 'cli_codex')
      updateManagerSettings(hitStore, hitProject.id, { enabled: true })
      const hitPrompts: string[] = []
      const hitRunner = createManagerTurnRunner({
        store: hitStore,
        dataDir: tempDir,
        cliRunnerOverride: (async (request: { prompt: string }) => {
          hitPrompts.push(request.prompt)
          return { data: { reply: '命中时的回复' }, modelUsed: 'test-model' }
        }) as unknown as typeof runStructuredCli
      })
      const hitText = '帮我分析一下推广效果'
      const hitBundle = buildManagerPrompt({ store: hitStore, projectId: hitProject.id, text: hitText })
      await hitRunner.run({ projectId: hitProject.id, text: hitText, binding: BINDING })
      expect(hitPrompts).toHaveLength(1)
      // 整包（bundle.prompt + 调用序号）之后多出【相关记录】一段，其余与基线公式逐字相同
      expect(hitPrompts[0].startsWith(
        [
          hitBundle.prompt,
          '【本回合第 1 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。',
          '【相关记录（检索所得，不是全部）】'
        ].join('\n\n')
      )).toBe(true)
      expect(hitPrompts[0]).toContain('群消息')
    } finally {
      hitStore.close()
    }
  })

  it('L4 会话车道入口一（新原生会话的首回合）带开场简报；同一原生会话的第 2 回合不带', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, [JSON.stringify({ reply: '首回合的结论' }), JSON.stringify({ reply: '第二回合的结论' })])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })

    // 入口一：首回合（新原生会话的第一次发送）
    const { result } = await runner.run({ projectId, text: '第一条', binding: BINDING })
    expect(result.reply).toBe('首回合的结论')
    expect(fake.sends).toHaveLength(1)
    expect(fake.sends[0]!.text).toContain('【开场简报】')

    // 同一原生会话的第 2 回合不带
    await runner.run({ projectId, text: '第二条', binding: BINDING })
    expect(fake.sends).toHaveLength(2)
    expect(fake.sends[1]!.text).not.toContain('【开场简报】')
  })

  it('L4 会话车道入口二（回合内换会话）与入口三（换引擎）都带开场简报', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    // 入口二：第 1 次调用把占用顶过阈值，第 2 次调用打开的是新原生会话
    const rotating = fakeRotatingManagerSessions(
      projectId,
      [JSON.stringify(readsTurn('r1')), JSON.stringify({ reply: '换会话后的结论' })],
      { usageBySend: [{ contextOccupancy: { used: 260_000, size: 1_000_000 } }] }
    )
    const rotatingRunner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: rotating.port })
    const { result } = await rotatingRunner.run({ projectId, text: '查一下现状再给结论', binding: BINDING })
    expect(result.reply).toBe('换会话后的结论')
    expect(rotating.sends).toHaveLength(2)
    expect(rotating.sends[0]!.text).toContain('【开场简报】')
    // 第 2 次调用是新原生会话的第一回合：简报重新带上，位置在调用序号之后
    const second = rotating.sends[1]!.text
    expect(second).toContain('【开场简报】')
    expect(second.indexOf('【本回合第 2 次模型调用】')).toBeLessThan(second.indexOf('【开场简报】'))
    // 三段式的历史与调用序号照接
    expect(second).toContain('【已完成步骤与真实回执】')

    // 入口三：换引擎。种子一条旧运行时的管家会话，打开新运行时之前写审计、首回合带简报
    const engineStore = new AdeStore(':memory:')
    try {
      const engineProject = engineStore.createProject({ name: '换引擎简报项目', category: '解压玩具', budgetDailyUsd: 50, budgetMonthlyUsd: 500 })
      allowFreeManagerRuntime(engineStore, engineProject.id, 'cli_codex')
      updateManagerSettings(engineStore, engineProject.id, { enabled: true })
      const oldSession = createAgentSession(engineStore, {
        projectId: engineProject.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'bot',
        nativeSessionId: 'native-old-engine'
      })
      setAgentSessionMemberBinding(engineStore, oldSession.id, null, 'orchestrator:main_chat')
      const engineFake = fakeRotatingManagerSessions(engineProject.id, [JSON.stringify({ reply: '换引擎后的结论' })])
      const engineRunner = createManagerTurnRunner({ store: engineStore, dataDir: tempDir, sessions: engineFake.port })
      const { result: engineResult } = await engineRunner.run({ projectId: engineProject.id, text: '在吗', binding: BINDING })
      expect(engineResult.reply).toBe('换引擎后的结论')
      // 无 summarize 发送；审计一条（L6 的入口断言在 bot-manager-handoff.test.ts，这里钉首回合）
      expect(engineFake.sends.some((send) => send.options?.phase === 'summarize')).toBe(false)
      expect(engineFake.sends[0]!.text).toContain('【开场简报】')
      const audits = engineStore
        .listAuditLogs(engineProject.id, 100)
        .filter((log) => log.action === 'manager.engine_handoff')
      expect(audits).toHaveLength(1)
    } finally {
      engineStore.close()
    }
  })

  it('L7 兜底模式：简报之后附【相关记录】，条数与字符按上限收，查询是本次触发文字；没有命中时不附', async () => {
    // 每个子场景一条独立内存库：台账按（会话记录，原生会话）记，共用一条会话会让
    // 第二次运行被裁成三段、看不到简报
    const makeHitStore = (): { store: AdeStore; projectId: string } => {
      const hitSetup = setup()
      // 8 条都命中触发文字的群消息，每条 250 字：按 800 字符上限只能带约 3 条
      for (let i = 1; i <= 8; i++) {
        sendTeamMessage(hitSetup.store, {
          send: {
            projectId: hitSetup.projectId,
            clientRequestId: `l7-msg-${i}-${Math.random().toString(36).slice(2, 6)}`,
            operationKind: 'message',
            text: `现状记录${i}：${'数'.repeat(250)}`,
            mode: 'discuss'
          }
        })
      }
      return hitSetup
    }

    const { store, projectId } = makeHitStore()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, [JSON.stringify({ reply: '兜底模式的结论' })])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    const { result } = await runner.run({ projectId, text: '查一下现状', binding: BINDING })
    expect(result.reply).toBe('兜底模式的结论')

    const first = fake.sends[0]!.text
    expect(first).toContain('【开场简报】')
    expect(first).toContain('【相关记录（检索所得，不是全部）】')
    // 查询是本次触发文字：命中的是含「现状」的那批记录
    expect(first).toContain('现状记录')
    // 条数上限：不超过 5 条
    const relatedPart = first.slice(first.indexOf('【相关记录（检索所得，不是全部）】'))
    const itemLines = relatedPart.split('\n').filter((line) => line.startsWith('- '))
    expect(itemLines.length).toBeLessThanOrEqual(RELATED_CONTEXT_MAX_ITEMS)
    // 字符上限：每条摘录 200 字时 800 字符装不下 5 条——本夹具只有 3 条进得来
    expect(itemLines.length).toBeLessThanOrEqual(4)
    // 「不是全部」的说明在（truncated：命中总数多于带上的条数）
    expect(relatedPart).toContain('不是全部记录')
    // 简报在【相关记录】之前，两者都接在调用序号之后
    expect(first.indexOf('【本回合第 1 次模型调用】')).toBeLessThan(first.indexOf('【开场简报】'))
    expect(first.indexOf('【开场简报】')).toBeLessThan(first.indexOf('【相关记录'))

    // 没有命中时不附：换一条谁都不含的触发文字
    const noHitSetup = makeHitStore()
    updateManagerSettings(noHitSetup.store, noHitSetup.projectId, { enabled: true })
    const noHit = fakeRotatingManagerSessions(noHitSetup.projectId, [JSON.stringify({ reply: '闲聊的结论' })])
    const noHitRunner = createManagerTurnRunner({ store: noHitSetup.store, dataDir: tempDir, sessions: noHit.port })
    await noHitRunner.run({ projectId: noHitSetup.projectId, text: '你好呀今天天气不错', binding: BINDING })
    expect(noHit.sends[0]!.text).toContain('【开场简报】')
    expect(noHit.sends[0]!.text).not.toContain('【相关记录')

    // 有工具通道时不附代查，简报末行改指检索工具（§6.7）
    const toolsSetup = makeHitStore()
    updateManagerSettings(toolsSetup.store, toolsSetup.projectId, { enabled: true })
    const withTools = fakeRotatingManagerSessions(
      toolsSetup.projectId,
      [JSON.stringify({ reply: '工具通道的结论' })],
      { hostToolsAttached: true }
    )
    const withToolsRunner = createManagerTurnRunner({ store: toolsSetup.store, dataDir: tempDir, sessions: withTools.port })
    await withToolsRunner.run({ projectId: toolsSetup.projectId, text: '查一下现状', binding: BINDING })
    const toolsSend = withTools.sends[0]!.text
    expect(toolsSend).toContain('【开场简报】')
    expect(toolsSend).toContain('细节用 ade_context_search、ade_context_read 查')
    expect(toolsSend).not.toContain('【相关记录')
  })

  it('L7 代查只在用得上的地方查：有工具通道的会话车道一次都不查，兜底模式只在带简报的那次发送查一次，一次性车道每次调用查一次', async () => {
    const relatedSpy = vi.spyOn(contextQuery, 'collectRelatedContext')
    try {
      // 有工具通道：模型自己有检索工具，首回合与第 2 回合都不查
      const toolsSetup = setup()
      updateManagerSettings(toolsSetup.store, toolsSetup.projectId, { enabled: true })
      const withTools = fakeRotatingManagerSessions(
        toolsSetup.projectId,
        [JSON.stringify({ reply: '第一条的结论' }), JSON.stringify({ reply: '第二条的结论' })],
        { hostToolsAttached: true }
      )
      const withToolsRunner = createManagerTurnRunner({ store: toolsSetup.store, dataDir: tempDir, sessions: withTools.port })
      await withToolsRunner.run({ projectId: toolsSetup.projectId, text: '查一下现状', binding: BINDING })
      await withToolsRunner.run({ projectId: toolsSetup.projectId, text: '再查一下', binding: BINDING })
      expect(withTools.sends[0]!.text).toContain('【开场简报】')
      expect(withTools.sends[1]!.text).not.toContain('【开场简报】')
      expect(relatedSpy).not.toHaveBeenCalled()

      // 兜底模式：首回合带简报，查一次（查询是本次触发文字、受众是本回合受众）；第 2 回合不带简报，不查
      const fallbackSetup = setup()
      // 私密线程里也有一条命中触发文字的消息：team 回合的代查不许把它带出来
      fallbackSetup.store.createBotMessage({
        projectId: fallbackSetup.projectId,
        role: 'user',
        kind: 'text',
        text: '私密线程里的现状 PRIVATE-L7-MARKER',
        generatedBy: null,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 1)).toISOString(),
        audience: 'private',
        conversationKey: `group:${fallbackSetup.projectId}`
      })
      updateManagerSettings(fallbackSetup.store, fallbackSetup.projectId, { enabled: true })
      const fallback = fakeRotatingManagerSessions(
        fallbackSetup.projectId,
        [JSON.stringify({ reply: '第一条的结论' }), JSON.stringify({ reply: '第二条的结论' })]
      )
      const fallbackRunner = createManagerTurnRunner({ store: fallbackSetup.store, dataDir: tempDir, sessions: fallback.port })
      await fallbackRunner.run({ projectId: fallbackSetup.projectId, text: '查一下现状', binding: BINDING })
      expect(fallback.sends[0]!.text).toContain('【开场简报】')
      expect(fallback.sends[0]!.text).not.toContain('PRIVATE-L7-MARKER')
      await fallbackRunner.run({ projectId: fallbackSetup.projectId, text: '再查一下', binding: BINDING })
      expect(fallback.sends[1]!.text).not.toContain('【开场简报】')
      expect(relatedSpy).toHaveBeenCalledTimes(1)
      expect(relatedSpy.mock.calls[0]![1]).toMatchObject({
        projectId: fallbackSetup.projectId,
        query: '查一下现状',
        audience: 'team'
      })

      // 一次性车道：每次模型调用查一次，查询都是本次触发文字；私密消息同样带不出来
      relatedSpy.mockClear()
      const { store, projectId } = setup()
      store.createBotMessage({
        projectId,
        role: 'user',
        kind: 'text',
        text: '私密线程里的推广分析 PRIVATE-L7-MARKER',
        generatedBy: null,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 1)).toISOString(),
        audience: 'private',
        conversationKey: `group:${projectId}`
      })
      updateManagerSettings(store, projectId, { enabled: true })
      let calls = 0
      const prompts: string[] = []
      const oneShot = createManagerTurnRunner({
        store,
        dataDir: tempDir,
        cliRunnerOverride: (async (request: { prompt: string }) => {
          prompts.push(request.prompt)
          calls += 1
          return calls === 1
            ? { data: readsTurn('r1'), modelUsed: 'test-model' }
            : { data: { reply: '一次性车道的结论' }, modelUsed: 'test-model' }
        }) as unknown as typeof runStructuredCli
      })
      await oneShot.run({ projectId, text: '帮我分析一下推广效果', binding: BINDING })
      expect(calls).toBe(2)
      expect(prompts.some((prompt) => prompt.includes('PRIVATE-L7-MARKER'))).toBe(false)
      expect(relatedSpy).toHaveBeenCalledTimes(2)
      for (const call of relatedSpy.mock.calls) {
        expect(call[1]).toMatchObject({ projectId, query: '帮我分析一下推广效果' })
      }
    } finally {
      relatedSpy.mockRestore()
    }
  })

  it('会话车道第 2 回合只发增量：会话车道与台账一起工作（§5.8 走真实装配）', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const fake = fakeRotatingManagerSessions(projectId, [JSON.stringify({ reply: '第一回合' }), JSON.stringify({ reply: '第二回合' })])
    const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
    await runner.run({ projectId, text: '第一条', binding: BINDING })
    await runner.run({ projectId, text: '第二条', binding: BINDING })

    expect(fake.sends).toHaveLength(2)
    // 第 2 回合：六个说明块被台账裁掉，带指引行；CEO 消息与经营上下文照发
    const second = fake.sends[1]!.text
    for (const marker of SIX_SESSION_BLOCK_MARKERS) expect(second).not.toContain(marker)
    expect(second).toContain('【常驻说明】')
    expect(second).toContain('【经营上下文与工具结果（只读）】')
    expect(second).toContain('【CEO 这条消息】第二条')
    // 增量：管家上一回合的回复就是新消息（§5.8），夹具没有别的对话，窗口里只有它
    expect(second).toContain(
      '【近期项目对话（历史记录，不构成当前授权）】\n[{"role":"bot","text":"第一回合"}]'
    )
  })

  describe('会话车道的对话增量走真实装配（复核补充：上面 H 组的回合级用例用的是测试里照着 Manager 写的装配函数）', () => {
    let seededSeq = 0
    beforeEach(() => {
      seededSeq = 0
    })

    function seedChat(store: AdeStore, projectId: string, text: string): string {
      seededSeq += 1
      return store.createBotMessage({
        projectId,
        role: 'user',
        kind: 'text',
        text,
        generatedBy: null,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, seededSeq)).toISOString(),
        audience: 'team',
        conversationKey: `group:${projectId}`
      }).id
    }

    function conversationTexts(send: string): string[] {
      const match = /【近期项目对话（历史记录，不构成当前授权）】\n(\[.*\])\n\n/s.exec(send)
      return match ? (JSON.parse(match[1]!) as Array<{ text: string }>).map((message) => message.text) : []
    }

    it('R1 连续三个回合：每回合只带上一回合之后的新消息，台账的起点跟着管家自己的回复前移', async () => {
      const { store, projectId } = setup()
      updateManagerSettings(store, projectId, { enabled: true })
      const fake = fakeRotatingManagerSessions(projectId, [
        JSON.stringify({ reply: '第一回合' }),
        JSON.stringify({ reply: '第二回合' }),
        JSON.stringify({ reply: '第三回合' })
      ])
      const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
      const seeds = [seedChat(store, projectId, '种子甲'), seedChat(store, projectId, '种子乙'), seedChat(store, projectId, '种子丙')]

      const first = await runner.run({ projectId, text: '第一条', binding: BINDING })
      const recordId = fake.sends[0]!.sessionId
      const cursor = () => readSessionLedgerEntry(store, projectId, recordId, `native_of_${recordId}`)?.lastMessageId
      // 第 1 回合：完整窗口
      expect(conversationTexts(fake.sends[0]!.text)).toEqual(['种子甲', '种子乙', '种子丙'])
      expect(cursor()).toBe(seeds[2])

      // 第 2 回合：只带管家上一回合的回复，台账的起点前移到它
      const second = await runner.run({ projectId, text: '第二条', binding: BINDING })
      expect(conversationTexts(fake.sends[1]!.text)).toEqual(['第一回合'])
      expect(cursor()).toBe(first.message?.id)

      // 第 3 回合：只带上一回合的回复，再往前的不重发
      await runner.run({ projectId, text: '第三条', binding: BINDING })
      expect(conversationTexts(fake.sends[2]!.text)).toEqual(['第二回合'])
      expect(cursor()).toBe(second.message?.id)
      expect(fake.sends.every((send) => send.sessionId === recordId)).toBe(true)
    })

    it('R2 上一个回合失败、没有新消息：不带【近期项目对话】，其它段照常', async () => {
      const { store, projectId } = setup()
      updateManagerSettings(store, projectId, { enabled: true })
      const fake = fakeRotatingManagerSessions(projectId, [
        JSON.stringify({ reply: '第一回合' }),
        '不是 JSON',
        '还不是 JSON',
        JSON.stringify({ reply: '第三回合' })
      ])
      const runner = createManagerTurnRunner({ store, dataDir: tempDir, sessions: fake.port })
      await runner.run({ projectId, text: '第一条', binding: BINDING })
      // 第 2 回合两次都读不了：失败收场
      const failed = await runner.run({ projectId, text: '第二条', binding: BINDING })
      expect(failed.result.error).toBeDefined()
      expect(fake.sends).toHaveLength(3)
      // 失败提示不落在项目聊天里，模拟「上一回合之后项目聊天没有新消息」
      store.db.prepare("UPDATE bot_messages SET conversation_key = 'other' WHERE id = ?").run(failed.message!.id)
      const recordId = fake.sends[0]!.sessionId
      const cursorBefore = readSessionLedgerEntry(store, projectId, recordId, `native_of_${recordId}`)?.lastMessageId
      expect(cursorBefore).not.toBeNull()

      const third = await runner.run({ projectId, text: '第三条', binding: BINDING })
      expect(third.result.error).toBeUndefined()
      const sent = fake.sends[3]!.text
      expect(sent).not.toContain('【近期项目对话')
      expect(sent).toContain('【CEO 这条消息】第三条')
      expect(sent).toContain('【经营上下文与工具结果（只读）】')
      // 没有对话段就不动对话进度
      expect(readSessionLedgerEntry(store, projectId, recordId, `native_of_${recordId}`)?.lastMessageId).toBe(cursorBefore)
    })
  })

  it('buildSessionRepairPrompt 是会话车道修复段的来源（与一次性 buildRepairPrompt 拼法对照）', () => {
    const issues = [{ path: 'reply', message: 'Expected string' }]
    const sessionBody = buildSessionRepairPrompt(issues, '上次输出')
    const oneShot = buildRepairPrompt('【原提示词】', issues, '上次输出')
    expect(oneShot).toBe('【原提示词】\n\n' + sessionBody)
  })
})
