import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentSession, OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import type { ManagerTurn } from '../../shared/manager-contracts'
import { buildManagerPrompt, createManagerTurnRunner } from '../bot/manager-runtime'
import { createBotRuntime } from '../bot/runtime'
import {
  defaultManagerPolicy,
  getManagerSettings,
  managerSettingsKey,
  updateManagerSettings
} from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runStructuredCli } from '../runtime/cli-runner'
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
    expect(bundle.skillTraces.length).toBe(4)
    expect(bundle.skillDiagnostics).toEqual([])
    expect(bundle.toolReceipts.length).toBe(3)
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
