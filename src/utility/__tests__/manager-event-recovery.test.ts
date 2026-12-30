/**
 * INT-15 中断恢复与有界重试（TK-Money V1.3 §06）。
 *
 * 验收原文：在领取后、模型返回后、动作落库后分别终止进程。重启后事件可追踪、已成功动作只生效一次；
 * 人工阻塞可恢复。CEO 请求与后台事件使用同一完成判定。
 *
 * 「终止进程」在测试里的做法：直接走到那个点，然后不再提交事件（真实进程退出后也不会有人提交），
 * 再调用启动时的恢复检查。动作本身用真实的 Manager 回合与真实执行器跑，不用桩代替。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'
import type { BotMessage, RuntimeBinding, Task } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  type ManagerEvent,
  type ManagerTurn
} from '../../shared/manager-contracts'
import {
  createManagerEventDispatcher,
  commitFailedManagerTurn,
  managerTurnOutcome,
  ManagerTurnGate,
  recoverManagerEvents,
  renderManagerEventBatch,
  thrownManagerTurnOutcome,
  type ManagerEventTurnResult
} from '../bot/manager-events'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import type { ManagerTurnResult } from '../bot/manager-turn'
import { createBotRuntime } from '../bot/runtime'
import { DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET, DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET } from '../bot/manager-longrun'
import {
  claimManagerEvents,
  completeManagerEvents,
  DEFAULT_MANAGER_EVENT_LEASE_MS,
  enqueueManagerEvent,
  failManagerEvents,
  getManagerEvent,
  listManagerEventAttempts,
  listManagerEventsNeedingManual,
  MANAGER_EVENT_BACKOFF_MS,
  recoverExpiredManagerEventLeases,
  retryManagerEvent
} from '../db/manager-events'
import { listManagerActionsByTurns } from '../db/manager-state'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { unregisteredCapabilityReason } from '../coordinator/plan-validation'
import { cliFailureWasNotCharged } from '../bot/manager-cost-gate'
import { getToolSpec } from '../tools/tool-registry'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-recovery-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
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

const T0 = Date.parse('2026-12-15T10:00:00.000Z')
const LEASE = DEFAULT_MANAGER_EVENT_LEASE_MS
const MINUTE = 60_000
const iso = (ms: number): string => new Date(ms).toISOString()

function event(partial: Partial<ManagerEvent> & Pick<ManagerEvent, 'eventId' | 'type' | 'ref'>): ManagerEvent {
  return { occurredAt: iso(T0), stateVersion: 1, ...partial }
}

function turnResult(): ManagerEventTurnResult {
  return {
    result: {
      projectId: '',
      reply: null,
      receipts: [],
      readReceipts: [],
      questions: [],
      claims: [],
      rejectedClaims: [],
      warnings: [],
      continuation: null,
      complete: true,
      stopReason: null,
      budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
      steps: []
    },
    message: {} as BotMessage
  }
}

/** 一次验收动作：对 review 状态的任务真实执行 accept。 */
function acceptTurn(actions: Array<{ actionId: string; taskId: string; version: number }>): ManagerTurn {
  return {
    reply: '交付符合要求，已验收。',
    actions: actions.map(({ actionId, taskId, version }) => ({
      actionId,
      targetRef: taskId,
      expectedVersion: version,
      reason: '交付符合验收标准',
      action: { kind: 'review_delivery' as const, payload: { taskId, decision: 'accept' as const, feedback: '符合要求' } }
    }))
  }
}

/** 模型收尾：不再提交动作。 */
const DONE: ManagerTurn = { reply: '这批事件已处理完。', actions: [] }

/**
 * 真实的 Manager 回合（真实动作执行器 + 账本），只把模型换成按脚本返回的桩；
 * 每次调用都是一个新回合，脚本按模型调用顺序使用，最后一项重复。
 */
function realTurn(
  store: AdeStore,
  script: readonly ManagerTurn[],
  prompts: string[],
  budget = DEFAULT_MANAGER_TURN_BUDGET,
  now: () => number = () => T0
): (input: { projectId: string; text: string; turnId: string }) => Promise<ManagerEventTurnResult> {
  return ({ projectId, text, turnId }) => {
    // 每个回合从头走一遍脚本
    let index = 0
    const cliRunner = (async (request: { prompt: string }) => {
      prompts.push(request.prompt)
      const turn = script[Math.min(index, script.length - 1)]
      index += 1
      return { data: turn, modelUsed: 'stub' }
    }) as unknown as typeof runStructuredCli
    return createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliRunner,
      budget,
      now
    }).run({
      projectId,
      text,
      binding: BINDING,
      trigger: 'event',
      turnId
    })
  }
}

function setup(taskCount = 1): { store: AdeStore; projectId: string; tasks: Task[] } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'Manager 事件恢复测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  updateManagerSettings(store, project.id, {
    enabled: true,
    policy: { autoReviewInternalDeliveries: true }
  })
  const tasks = Array.from({ length: taskCount }, (_, index) => {
    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'coordinator',
      title: `待验收交付 ${index + 1}`
    })
    return store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot' })
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id, tasks }
}

function auditActions(store: AdeStore, projectId: string, action: string): string[] {
  // 审计按时间倒序返回；这里按发生顺序给出
  return store
    .listAuditLogs(projectId, 500)
    .filter((entry) => entry.action === action)
    .map((entry) => entry.decision)
    .reverse()
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('INT-15 三处终止点：重启后事件可追踪，已成功动作只生效一次', () => {
  it('领取后终止（模型还没被调用）：处理中的租约不被抢；过期后恢复并排定重试，到期后重新处理', async () => {
    const { store, projectId, tasks } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'after-claim', type: 'task_review_ready', ref: tasks[0]!.id }))
      const [claim] = claimManagerEvents(store, projectId, ['after-claim'], 'turn-a', { at: iso(T0) })
      expect(claim).toMatchObject({ eventId: 'after-claim', leaseVersion: 1, priorTurnIds: [] })
      expect(claim!.turnId).toBe('turn-a')
      expect(claim!.event).toMatchObject({ status: 'processing', attemptCount: 1, leaseExpiresAt: iso(T0 + LEASE) })

      // 还在租约内：即使别的检查跑过，也不能把处理者正在处理的事件收走
      expect(recoverManagerEvents(store, { nowMs: T0 + LEASE - 1 })).toEqual([])
      expect(getManagerEvent(store, 'after-claim')?.status).toBe('processing')

      // 应用在租约过期后才被重新打开：按过期租约恢复，留下审计，回合号保留以便追踪
      const recovered = recoverManagerEvents(store, { nowMs: T0 + LEASE + 1 })
      expect(recovered.map((item) => [item.event.eventId, item.outcome, item.crashedTurnId, item.nextAttemptAt])).toEqual([
        ['after-claim', 'rescheduled', 'turn-a', iso(T0 + LEASE + 1 + MANAGER_EVENT_BACKOFF_MS[0]!)]
      ])
      expect(getManagerEvent(store, 'after-claim')).toMatchObject({
        status: 'pending',
        attemptCount: 1,
        leaseVersion: 1,
        leaseExpiresAt: null,
        turnId: 'turn-a',
        nextAttemptAt: iso(T0 + LEASE + 1 + MINUTE),
        lastError: expect.stringContaining('过期租约')
      })
      expect(auditActions(store, projectId, 'manager.event_recovered')).toEqual(['allowed'])
      // 同一条事件不会被恢复两次
      expect(recoverManagerEvents(store, { nowMs: T0 + LEASE + 2 })).toEqual([])
      // 待办卡片只在自动重试用完时才发
      expect(store.listBotMessages(projectId).some((message) => message.kind === 'needs_you')).toBe(false)

      // 重启后的应用：退避没到不领，到了就重新处理
      const prompts: string[] = []
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        leaseMs: LEASE,
        runTurn: realTurn(store, [
          acceptTurn([{ actionId: 'review-1', taskId: tasks[0]!.id, version: managerTaskStateVersion(tasks[0]!) }]),
          DONE
        ], prompts)
      })
      const early = await dispatcher.drain(projectId, { nowMs: T0 + LEASE + MINUTE })
      expect(early).toEqual({ status: 'empty', eventIds: [], remainingPending: 1 })
      expect(prompts).toEqual([])

      const retried = await dispatcher.drain(projectId, { nowMs: T0 + LEASE + 1 + MINUTE })
      expect(retried.status).toBe('processed')
      expect(retried.eventIds).toEqual(['after-claim'])
      expect(prompts[0]).toContain('【重试】')
      // 上一个回合什么都没来得及做：没有已生效的动作要交代
      expect(prompts[0]).not.toContain('【本批事件此前已经生效的动作】')
      expect(retried.result?.receipts).toEqual([
        expect.objectContaining({ actionId: 'review-1', status: 'applied' })
      ])
      expect(store.getTask(tasks[0]!.id)?.status).toBe('done')
      const done = getManagerEvent(store, 'after-claim')!
      expect(done).toMatchObject({
        status: 'processed',
        attemptCount: 2,
        processedAt: iso(T0 + LEASE + 1 + MINUTE)
      })
      expect(done.turnId).not.toBe('turn-a')
      // 崩溃的那个回合什么都没应用；验收动作记在重试回合名下
      expect(listManagerActionsByTurns(store, projectId, ['turn-a'])).toEqual([])
      expect(listManagerActionsByTurns(store, projectId, [done.turnId]).map((record) => record.actionId))
        .toEqual(['review-1'])
    } finally {
      store.close()
    }
  })

  it('模型返回后、动作落库前终止：输出随进程丢失，重试时动作只生效一次', async () => {
    const { store, projectId, tasks } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'after-model', type: 'task_review_ready', ref: tasks[0]!.id }))
      const [claim] = claimManagerEvents(store, projectId, ['after-model'], 'turn-b', { at: iso(T0) })
      // 模型已经给出验收动作，但进程在执行器落库前退出：输出随进程丢失，任务与账本都没变
      expect(store.getTask(tasks[0]!.id)?.status).toBe('review')
      expect(listManagerActionsByTurns(store, projectId, ['turn-b'])).toEqual([])
      expect(getManagerEvent(store, 'after-model')?.status).toBe('processing')

      const recovered = recoverManagerEvents(store, { nowMs: T0 + LEASE + 1 })
      expect(recovered.map((item) => item.outcome)).toEqual(['rescheduled'])

      const prompts: string[] = []
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        leaseMs: LEASE,
        runTurn: realTurn(store, [
          acceptTurn([{ actionId: 'review-2', taskId: tasks[0]!.id, version: managerTaskStateVersion(tasks[0]!) }]),
          DONE
        ], prompts)
      })
      const retried = await dispatcher.drain(projectId, { nowMs: T0 + LEASE + 1 + MINUTE })
      expect(retried.status).toBe('processed')
      expect(prompts[0]).not.toContain('【本批事件此前已经生效的动作】')
      expect(retried.result?.receipts).toEqual([
        expect.objectContaining({ actionId: 'review-2', status: 'applied' })
      ])
      expect(store.getTask(tasks[0]!.id)?.status).toBe('done')
      const done = getManagerEvent(store, 'after-model')!
      expect(done).toMatchObject({ status: 'processed', attemptCount: 2 })
      expect(listManagerActionsByTurns(store, projectId, [done.turnId]).map((record) => record.actionId)).toEqual(['review-2'])
      expect(listManagerActionsByTurns(store, projectId, ['turn-b'])).toEqual([])
    } finally {
      store.close()
    }
  })

  it('动作落库后、事件提交前终止：重试时把已生效的回执交给模型，重复提交的动作被账本挡下', async () => {
    const { store, projectId, tasks } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'after-commit', type: 'task_review_ready', ref: tasks[0]!.id }))
      const [claim] = claimManagerEvents(store, projectId, ['after-commit'], 'turn-c', { at: iso(T0) })
      // 回合真的跑完并落库：任务已验收、账本已记下是哪个回合应用的
      const crashedPrompts: string[] = []
      const crashed = await realTurn(store, [
        acceptTurn([{ actionId: 'review-3', taskId: tasks[0]!.id, version: managerTaskStateVersion(tasks[0]!) }]),
        DONE
      ], crashedPrompts)({
        projectId,
        text: renderManagerEventBatch([claim!.event]),
        turnId: 'turn-c'
      })
      expect(crashed.result.receipts).toEqual([expect.objectContaining({ actionId: 'review-3', status: 'applied' })])
      expect(store.getTask(tasks[0]!.id)?.status).toBe('done')
      expect(listManagerActionsByTurns(store, projectId, ['turn-c']).map((record) => record.actionId)).toEqual(['review-3'])
      // 进程在提交事件前退出
      expect(getManagerEvent(store, 'after-commit')).toMatchObject({ status: 'processing', attemptCount: 1 })

      const recovered = recoverManagerEvents(store, { nowMs: T0 + LEASE + 1 })
      expect(recovered.map((item) => [item.outcome, item.crashedTurnId])).toEqual([['rescheduled', 'turn-c']])

      // 重试：模型看不到进程退出，又提交了同一个动作
      const prompts: string[] = []
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        leaseMs: LEASE,
        runTurn: realTurn(store, [
          acceptTurn([{ actionId: 'review-3', taskId: tasks[0]!.id, version: managerTaskStateVersion(tasks[0]!) }]),
          DONE
        ], prompts)
      })
      const retried = await dispatcher.drain(projectId, { nowMs: T0 + LEASE + 1 + MINUTE })
      expect(retried.status).toBe('processed')
      expect(prompts[0]).toContain('【本批事件此前已经生效的动作】')
      expect(prompts[0]).toContain('review-3（review_delivery → ' + tasks[0]!.id + '）：已验收任务「待验收交付 1」')
      expect(prompts[0]).toContain('【重试】')
      expect(retried.result?.receipts).toEqual([
        expect.objectContaining({ actionId: 'review-3', status: 'applied', reason: '已验收任务「待验收交付 1」' })
      ])
      // 动作只生效一次：任务仍是 done，账本只有一条
      expect(store.getTask(tasks[0]!.id)?.status).toBe('done')
      expect(listManagerActionsByTurns(store, projectId, ['turn-c', getManagerEvent(store, 'after-commit')!.turnId!]).map((record) => [record.actionId, record.turnId]))
        .toEqual([['review-3', 'turn-c']])
      expect(getManagerEvent(store, 'after-commit')).toMatchObject({
        status: 'processed',
        attemptCount: 2,
        processedAt: iso(T0 + LEASE + 1 + MINUTE)
      })
    } finally {
      store.close()
    }
  })
})

describe('INT-15 有界重试与人工阻塞', () => {
  it('临时错误按 1、5、15 分钟退避，最多 3 次；用完后转人工并给可操作的待办卡片，人工可恢复', async () => {
    const { store, projectId, tasks } = setup()
    try {
      let clock = T0
      let failing = true
      const attempts: string[][] = []
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        now: () => clock,
        runTurn: async ({ events }) => {
          attempts.push(events.map((entry) => entry.eventId))
          if (failing) throw new Error('临时 upstream 故障')
          return turnResult()
        }
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'flaky', type: 'task_failed', ref: tasks[0]!.id }))

      const first = await dispatcher.drain(projectId, { nowMs: clock })
      expect(first).toMatchObject({
        status: 'failed',
        eventIds: ['flaky'],
        error: '临时 upstream 故障',
        failureKind: 'retryable',
        needsManualEventIds: [],
        retryScheduled: [{ eventId: 'flaky', attemptCount: 1, nextAttemptAt: iso(T0 + MINUTE) }]
      })
      const firstEvent = getManagerEvent(store, 'flaky')!
      expect(firstEvent).toMatchObject({
        status: 'pending',
        attemptCount: 1,
        leaseVersion: 1,
        leaseExpiresAt: null,
        processedAt: null,
        nextAttemptAt: iso(T0 + MINUTE),
        lastError: '临时 upstream 故障'
      })
      expect(firstEvent.turnId).toMatch(/^mgr_event_/)

      // 第 1 档退避 1 分钟：不到时间不领
      clock = T0 + MINUTE - 1_000
      expect(await dispatcher.drain(projectId, { nowMs: clock })).toEqual({ status: 'empty', eventIds: [], remainingPending: 1 })
      clock = T0 + MINUTE
      const second = await dispatcher.drain(projectId, { nowMs: clock })
      expect(second).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(second.retryScheduled).toEqual([
        { eventId: 'flaky', attemptCount: 2, nextAttemptAt: iso(T0 + MINUTE + 5 * MINUTE) }
      ])

      // 第 2 档 5 分钟；第 3 次失败后用完额度
      clock = T0 + MINUTE + 5 * MINUTE
      const third = await dispatcher.drain(projectId, { nowMs: clock })
      expect(third).toMatchObject({ status: 'failed', failureKind: 'retryable', retryScheduled: [] })
      expect(third.needsManualEventIds).toEqual(['flaky'])
      expect(attempts).toEqual([['flaky'], ['flaky'], ['flaky']])
      expect(MANAGER_EVENT_BACKOFF_MS).toEqual([MINUTE, 5 * MINUTE, 15 * MINUTE])

      const blocked = getManagerEvent(store, 'flaky')!
      expect(blocked).toMatchObject({ status: 'needs_manual', attemptCount: 3, nextAttemptAt: null, processedAt: null })
      expect(blocked.lastError).toContain('临时 upstream 故障')
      expect(listManagerEventsNeedingManual(store, projectId).map((entry) => entry.eventId)).toEqual(['flaky'])
      expect(dispatcher.pendingCount(projectId)).toBe(0)
      expect(auditActions(store, projectId, 'manager.event_turn_failed')).toEqual(['blocked', 'blocked', 'needs_you'])

      // 待办卡片说清卡在哪条事件、为什么、试了几次，并能直接打开关联任务
      const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('flaky')
      expect(cards[0]!.text).toContain('临时 upstream 故障')
      expect(cards[0]!.text).toContain('已自动尝试 3 次')
      expect(cards[0]!.taskId).toBe(tasks[0]!.id)
      expect(cards[0]!.actions.some((action) => action.type === 'open_task')).toBe(true)

      // 人工阻塞的事件不会再被自动领取，哪怕过了很久
      clock = T0 + 24 * 60 * MINUTE
      expect(await dispatcher.drain(projectId, { nowMs: clock })).toEqual({ status: 'empty', eventIds: [], remainingPending: 0 })

      // 人工恢复：放回待处理、立即允许领取、重新给满重试额度，并留审计
      expect(retryManagerEvent(store, projectId, 'flaky')).toMatchObject({
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: null,
        lastError: null
      })
      expect(auditActions(store, projectId, 'manager.event_retry')).toEqual(['allowed'])
      // 不是人工阻塞的事件不会被这个入口改动
      expect(retryManagerEvent(store, projectId, 'flaky')).toBeNull()
      expect(retryManagerEvent(store, projectId, 'missing')).toBeNull()
      expect(getManagerEvent(store, 'flaky')?.status).toBe('pending')

      failing = false
      clock = T0 + 24 * 60 * MINUTE + 1_000
      const recovered = await dispatcher.drain(projectId, { nowMs: clock })
      expect(recovered.status).toBe('processed')
      expect(recovered.eventIds).toEqual(['flaky'])
      expect(getManagerEvent(store, 'flaky')).toMatchObject({
        status: 'processed',
        attemptCount: 1,
        processedAt: iso(clock)
      })
      // 每次处理都留有记录：哪个回合、第几次、怎么结束的
      const history = listManagerEventAttempts(store, 'flaky')
      expect(history.map((attempt) => [attempt.attemptCount, attempt.outcome])).toEqual([
        [1, 'rescheduled'],
        [2, 'rescheduled'],
        [3, 'needs_manual'],
        [1, 'processed']
      ])
      expect(history.map((attempt) => attempt.turnId)).toEqual([
        firstEvent.turnId,
        expect.stringMatching(/^mgr_event_/),
        expect.stringMatching(/^mgr_event_/),
        expect.stringMatching(/^mgr_event_/)
      ])
      expect(new Set(history.map((attempt) => attempt.turnId)).size).toBe(4)
      expect(history.map((attempt) => attempt.error)).toEqual([
        '临时 upstream 故障',
        '临时 upstream 故障',
        '临时 upstream 故障',
        null
      ])
      expect(history.every((attempt) => attempt.endedAt !== null)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('必须由人处理的失败（登录失效、额度用完、运行时未绑定）第一次就转人工，不白跑重试', async () => {
    const { store, projectId, tasks } = setup()
    try {
      const reasons = [
        '模型调用失败：HTTP 401 Unauthorized，请重新 login',
        '模型调用失败：quota exceeded for this account',
        'Manager 事件唤醒需要可用的主 Agent 绑定'
      ]
      let index = 0
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        runTurn: async () => {
          throw new Error(reasons[index]!)
        }
      })
      for (const [position, reason] of reasons.entries()) {
        index = position
        const eventId = `manual-${position}`
        enqueueManagerEvent(store, projectId, event({ eventId, type: 'task_failed', ref: tasks[0]!.id }))
        const drained = await dispatcher.drain(projectId)
        expect(drained).toMatchObject({
          status: 'failed',
          error: reason,
          failureKind: 'manual',
          retryScheduled: [],
          needsManualEventIds: [eventId]
        })
        expect(getManagerEvent(store, eventId)).toMatchObject({ status: 'needs_manual', attemptCount: 1, nextAttemptAt: null })
      }
      const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
      expect(cards).toHaveLength(3)
      expect(auditActions(store, projectId, 'manager.event_turn_failed')).toEqual(['needs_you', 'needs_you', 'needs_you'])
    } finally {
      store.close()
    }
  })

  it('处理者在租约过期后才提交（迟到回执）：不生效、只进审计；恢复后重新领取的处理者照常提交', async () => {
    const { store, projectId, tasks } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'late-1', type: 'task_failed', ref: tasks[0]!.id }))
      // 处理者 A 领取后卡住，租约过期
      const [holderA] = claimManagerEvents(store, projectId, ['late-1'], 'turn-a', { at: iso(T0) })
      expect(recoverExpiredManagerEventLeases(store, { nowMs: T0 + LEASE + 1 }).map((item) => item.outcome))
        .toEqual(['rescheduled'])
      // 处理者 B 重新领取：租约版本变成 2
      const [holderB] = claimManagerEvents(store, projectId, ['late-1'], 'turn-b', {
        at: iso(T0 + LEASE + 1 + MINUTE)
      })
      expect(holderB).toMatchObject({ leaseVersion: 2, priorTurnIds: ['turn-a'] })

      // A 迟到的「成功」与「失败」提交都对不上租约版本：一律不生效
      expect(completeManagerEvents(store, projectId, [holderA!])).toEqual({ applied: [], stale: ['late-1'] })
      expect(failManagerEvents(store, projectId, [holderA!], { error: '迟到的失败' })).toEqual({
        rescheduled: [],
        needsManual: [],
        stale: ['late-1']
      })
      expect(getManagerEvent(store, 'late-1')).toMatchObject({
        status: 'processing',
        leaseVersion: 2,
        turnId: 'turn-b',
        // 迟到的失败没有覆盖原因：记录的仍是恢复时写下的说明
        lastError: expect.stringContaining('过期租约')
      })

      // B 正常提交
      expect(completeManagerEvents(store, projectId, [holderB!], iso(T0 + LEASE + 2 * MINUTE))).toEqual({
        applied: ['late-1'],
        stale: []
      })
      expect(getManagerEvent(store, 'late-1')).toMatchObject({
        status: 'processed',
        leaseVersion: 2,
        turnId: 'turn-b',
        processedAt: iso(T0 + LEASE + 2 * MINUTE)
      })
    } finally {
      store.close()
    }
  })

  it('分发器层面：被恢复并重新处理的事件，旧回合结束时的提交只记审计，结果里如实标出', async () => {
    const { store, projectId, tasks } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'late-2', type: 'task_failed', ref: tasks[0]!.id }))
      let release: (() => void) | undefined
      let turnId = ''
      // 进程甲：领到事件后卡在回合里（自己的闸门，模拟另一个进程）
      const stuck = createManagerEventDispatcher({
        store,
        gate: new ManagerTurnGate(),
        windowMs: 0,
        leaseMs: LEASE,
        now: () => T0,
        runTurn: async ({ turnId: claimedTurnId }) =>
          new Promise<ManagerEventTurnResult>((resolve) => {
            turnId = claimedTurnId
            release = () => resolve(turnResult())
          })
      })
      // 进程乙：恢复过期租约后把事件处理完
      const other = createManagerEventDispatcher({
        store,
        gate: new ManagerTurnGate(),
        windowMs: 0,
        leaseMs: LEASE,
        runTurn: async () => turnResult()
      })
      const stuckDrain = stuck.drain(projectId, { nowMs: T0 })
      await waitFor(() => getManagerEvent(store, 'late-2')?.status === 'processing')
      expect(getManagerEvent(store, 'late-2')).toMatchObject({ attemptCount: 1, leaseVersion: 1, turnId })

      const recovered = recoverManagerEvents(store, { nowMs: T0 + LEASE + 1 })
      expect(recovered.map((item) => item.outcome)).toEqual(['rescheduled'])
      const otherDrain = await other.drain(projectId, { nowMs: T0 + LEASE + 1 + MINUTE })
      expect(otherDrain.status).toBe('processed')
      expect(otherDrain.eventIds).toEqual(['late-2'])

      // 甲的回合这时才结束：提交不生效
      release!()
      const late = await stuckDrain
      expect(late).toMatchObject({ status: 'processed', eventIds: [], staleEventIds: ['late-2'] })
      const done = getManagerEvent(store, 'late-2')!
      expect(done).toMatchObject({ status: 'processed', attemptCount: 2, leaseVersion: 2 })
      expect(done.turnId).not.toBe(turnId)
      expect(auditActions(store, projectId, 'manager.event_stale_receipt')).toEqual(['blocked'])
      expect(JSON.parse(store.listAuditLogs(projectId).find((entry) => entry.action === 'manager.event_stale_receipt')!.metadataJson))
        .toEqual({ turnId, eventIds: ['late-2'] })
      // 处理记录如实写着：第一个回合的提交没有生效
      expect(listManagerEventAttempts(store, 'late-2').map((attempt) => [attempt.turnId === turnId, attempt.outcome])).toEqual([
        [true, 'stale'],
        [false, 'processed']
      ])
    } finally {
      store.close()
    }
  })

  it('回合比租约久：持有期间自动续期，不会被过期检查收回', async () => {
    const { store, projectId, tasks } = setup()
    try {
      const leaseMs = 300
      let leaseAtStart = ''
      let leaseAfterRenewal = ''
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        leaseMs,
        runTurn: async ({ events }) => {
          const current = () => getManagerEvent(store, events[0]!.eventId)!
          leaseAtStart = current().leaseExpiresAt!
          // 回合跑过租约时长：期间每 leaseMs/3 续期一次，按真实时钟做的过期检查不该收回它
          await waitFor(() => current().leaseExpiresAt !== leaseAtStart)
          leaseAfterRenewal = current().leaseExpiresAt!
          expect(recoverExpiredManagerEventLeases(store)).toEqual([])
          await new Promise((resolve) => setTimeout(resolve, leaseMs))
          expect(recoverExpiredManagerEventLeases(store)).toEqual([])
          expect(current().status).toBe('processing')
          return turnResult()
        }
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'slow-turn', type: 'task_failed', ref: tasks[0]!.id }))
      const drained = await dispatcher.drain(projectId)
      expect(drained).toMatchObject({ status: 'processed', eventIds: ['slow-turn'] })
      // 第一次续期在 leaseMs/3 之后：过期时间至少被推后这么多
      expect(Date.parse(leaseAfterRenewal) - Date.parse(leaseAtStart)).toBeGreaterThanOrEqual(leaseMs / 3 - 10)
      expect(getManagerEvent(store, 'slow-turn')).toMatchObject({ status: 'processed', leaseExpiresAt: null })
    } finally {
      store.close()
    }
  })
})

describe('INT-15 完成判定与部分完成', () => {
  it('managerTurnOutcome：仅完成的回合标记为完成，预算中断可重试', () => {
    const base = turnResult().result
    expect(managerTurnOutcome(base)).toEqual({ kind: 'completed' })

    const timeout = { ...base, error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason: '模型调用失败：CLI 超时' } }
    expect(managerTurnOutcome(timeout)).toEqual({
      kind: 'retryable',
      reason: `${MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE}: 模型调用失败：CLI 超时`,
      failure: {
        runtime: null,
        kind: 'timeout',
        code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        retryable: true,
        message: `${MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE}: 模型调用失败：CLI 超时`
      }
    })
    expect(managerTurnOutcome({ ...base, error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason: '模型调用失败：运行时 cli_codex 未安装' } }).kind)
      .toBe('manual')
    expect(managerTurnOutcome({ ...base, error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason: '输出不是合法 JSON' } }).kind)
      .toBe('retryable')
    // 抛出的异常用同一个分类
    expect(thrownManagerTurnOutcome(new Error('运行时 cli_codex 不是外部推理 CLI，无法执行管理回合'))).toEqual({
      kind: 'manual',
      reason: '运行时 cli_codex 不是外部推理 CLI，无法执行管理回合',
      failure: {
        runtime: null,
        kind: 'engine_unavailable',
        code: null,
        retryable: false,
        message: '运行时 cli_codex 不是外部推理 CLI，无法执行管理回合'
      }
    })
    expect(thrownManagerTurnOutcome('ECONNRESET')).toEqual({
      kind: 'manual',
      reason: 'ECONNRESET',
      failure: {
        runtime: null,
        kind: 'engine_unavailable',
        code: null,
        retryable: false,
        message: 'ECONNRESET'
      }
    })

    expect(thrownManagerTurnOutcome(new Error('请求已发出但回执未确认，请先核对结果，不要直接重发'))).toMatchObject({
      kind: 'manual',
      failure: { kind: 'result_unknown', retryable: false }
    })

    // 被预算拦下的动作只要还有，就不算完成——哪怕模型随后收尾、没有留下续接说明
    const continuation = { reason: 'tool_actions' as const, conclusions: ['已应用 1 条管理动作：a-1'], openQuestions: [], nextSteps: [] }
    expect(managerTurnOutcome({ ...base, continuation, complete: false, stopReason: 'tool_actions' }).kind).toBe('retryable')
    const cutShort = {
      ...base,
      continuation,
      complete: false,
      stopReason: 'tool_actions' as const,
      receipts: [
        { actionId: 'a-1', status: 'applied' as const },
        { actionId: 'a-2', status: 'rejected' as const, reason: `预算耗尽，未执行该动作（${MANAGER_ERROR_CODES.BUDGET_EXHAUSTED}）` }
      ]
    }
    expect(managerTurnOutcome(cutShort)).toEqual({
      kind: 'retryable',
      reason: '回合尚未完成（tool_actions），未执行的调用：a-2'
    })
    expect(managerTurnOutcome({ ...cutShort, continuation: null, complete: true, stopReason: null })).toEqual({
      kind: 'retryable',
      reason: '回合尚未完成，未执行的调用：a-2'
    })
    // 已生效的动作、因其他原因被拒的动作都不算未完成
    expect(managerTurnOutcome({
      ...base,
      receipts: [
        { actionId: 'a-1', status: 'applied' as const },
        { actionId: 'a-2', status: 'rejected' as const, reason: '业务状态不允许，未执行' },
        { actionId: 'a-3', status: 'approval_required' as const }
      ]
    })).toEqual({ kind: 'completed' })
  })

  it('结构化恢复策略禁止结果未知自动重跑，并采用引擎 retryAfterMs', () => {
    const { store, projectId, tasks } = setup(1)
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'unknown-receipt', type: 'task_failed', ref: tasks[0]!.id }))
      const unknownClaims = claimManagerEvents(store, projectId, ['unknown-receipt'], 'unknown-turn', { at: iso(T0) })
      const unknown = thrownManagerTurnOutcome(new Error('请求已发出但回执未确认，请先核对结果，不要直接重发'))
      expect(commitFailedManagerTurn(store, projectId, unknownClaims, unknown, {
        turnId: 'unknown-turn',
        at: iso(T0)
      }).needsManual).toEqual(['unknown-receipt'])
      expect(getManagerEvent(store, 'unknown-receipt')).toMatchObject({ status: 'needs_manual', nextAttemptAt: null })

      enqueueManagerEvent(store, projectId, event({ eventId: 'rate-limit', type: 'task_failed', ref: tasks[0]!.id }))
      const rateClaims = claimManagerEvents(store, projectId, ['rate-limit'], 'rate-turn', { at: iso(T0) })
      const rate = commitFailedManagerTurn(store, projectId, rateClaims, {
        kind: 'retryable',
        reason: 'HTTP 429',
        failure: {
          runtime: 'cli_codex',
          kind: 'rate_limited',
          code: '429',
          retryable: true,
          retryAfterMs: 42_000,
          message: 'HTTP 429'
        }
      }, { turnId: 'rate-turn', at: iso(T0) })
      expect(rate.rescheduled[0]).toMatchObject({
        eventId: 'rate-limit',
        nextAttemptAt: iso(T0 + 42_000)
      })
    } finally {
      store.close()
    }
  })

  it('单次策略重试只补跑一次，随后转为待处理而不无限循环', () => {
    const { store, projectId, tasks } = setup(1)
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'timeout-once', type: 'task_failed', ref: tasks[0]!.id }))
      const firstClaims = claimManagerEvents(store, projectId, ['timeout-once'], 'timeout-turn-1', { at: iso(T0) })
      const failure = thrownManagerTurnOutcome(new Error('CLI 超时'))
      const first = commitFailedManagerTurn(store, projectId, firstClaims, failure, {
        turnId: 'timeout-turn-1',
        at: iso(T0)
      })
      expect(first.rescheduled[0]?.nextAttemptAt).toBe(iso(T0 + MINUTE))
      const secondClaims = claimManagerEvents(store, projectId, ['timeout-once'], 'timeout-turn-2', {
        at: iso(T0 + MINUTE)
      })
      const second = commitFailedManagerTurn(store, projectId, secondClaims, failure, {
        turnId: 'timeout-turn-2',
        at: iso(T0 + MINUTE)
      })
      expect(second.needsManual).toEqual(['timeout-once'])
    } finally {
      store.close()
    }
  })

  it('预算耗尽、部分动作成功：保留已完成回执，重试只继续未完成的部分，不重复派工', async () => {
    const { store, projectId, tasks } = setup(3)
    try {
      const ids = ['review-x', 'review-y', 'review-z']
      const prompts: string[] = []
      let clock = T0
      // 每回合最多 1 个工具动作；模型每次都把三个动作原样再提一遍
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        leaseMs: LEASE,
        maxAttempts: 4,
        now: () => clock,
        runTurn: realTurn(
          store,
          [
            acceptTurn(tasks.map((task, index) => ({ actionId: ids[index]!, taskId: task.id, version: managerTaskStateVersion(task) }))),
            DONE
          ],
          prompts,
          { ...DEFAULT_MANAGER_TURN_BUDGET, maxToolActions: 1 },
          () => clock
        )
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'partial', type: 'task_review_ready', ref: tasks[0]!.id }))
      const taskStatuses = () => tasks.map((task) => store.getTask(task.id)?.status)
      const receiptStatuses = (drained: { result?: ManagerTurnResult }) =>
        drained.result?.receipts.map((receipt) => [receipt.actionId, receipt.status])

      const first = await dispatcher.drain(projectId, { nowMs: clock })
      expect(first).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(first.error).toContain('未执行的调用：review-y、review-z')
      expect(receiptStatuses(first)).toEqual([
        ['review-x', 'applied'],
        ['review-y', 'rejected'],
        ['review-z', 'rejected']
      ])
      expect(taskStatuses()).toEqual(['done', 'review', 'review'])

      // 重试的提示里只有上一回合真正生效的动作
      clock = T0 + MINUTE
      const secondStart = prompts.length
      const second = await dispatcher.drain(projectId, { nowMs: clock })
      expect(second).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(second.error).toContain('未执行的调用：review-z')
      expect(prompts[secondStart]).toContain('【本批事件此前已经生效的动作】')
      expect(prompts[secondStart]).toContain('review-x（review_delivery')
      expect(prompts[secondStart]).not.toContain('review-y（review_delivery')
      // 重复提交的 review-x 不占工具预算：这一回合仅有的 1 次工具动作用在了 review-y 上
      expect(receiptStatuses(second)).toEqual([
        ['review-x', 'applied'],
        ['review-y', 'applied'],
        ['review-z', 'rejected']
      ])
      expect(second.result?.receipts[0]?.reason).toContain('已验收任务')
      expect(second.result?.budgetState.toolActions).toBe(1)
      expect(taskStatuses()).toEqual(['done', 'done', 'review'])

      clock = T0 + MINUTE + 5 * MINUTE
      const thirdStart = prompts.length
      const third = await dispatcher.drain(projectId, { nowMs: clock })
      expect(third).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(prompts[thirdStart]).toContain('review-x（review_delivery')
      expect(prompts[thirdStart]).toContain('review-y（review_delivery')
      expect(prompts[thirdStart]).not.toContain('review-z（review_delivery')
      expect(receiptStatuses(third)).toEqual([
        ['review-x', 'applied'],
        ['review-y', 'applied'],
        ['review-z', 'applied']
      ])
      expect(taskStatuses()).toEqual(['done', 'done', 'done'])
      // 工具计数达到上限时模型还没读到最后的回执，下一回合只收尾。
      clock += 15 * MINUTE
      const final = await dispatcher.drain(projectId, { nowMs: clock })
      expect(final).toMatchObject({ status: 'processed' })
      expect(final.eventIds?.[0]).toBe('partial')
      expect(final.eventIds?.slice(1).every((id) => id.startsWith('task_accepted:'))).toBe(true)
      expect(getManagerEvent(store, 'partial')).toMatchObject({ status: 'processed', attemptCount: 4 })
      // 每个动作在账本里只有一条
      const ledger = store.db
        .prepare('SELECT action_id FROM manager_action_ledger WHERE project_id = ? ORDER BY action_id ASC')
        .all(projectId) as Array<{ action_id: string }>
      expect(ledger.map((row) => row.action_id)).toEqual(ids)
    } finally {
      store.close()
    }
  })
})

describe('INT-15 CEO 请求与后台事件使用同一完成判定', () => {
  function botSetup(cliRunner: typeof runStructuredCli): { store: AdeStore; projectId: string; bot: ReturnType<typeof createBotRuntime> } {
    const store = new AdeStore(':memory:')
    const project = store.createProject({
      name: 'CEO 请求恢复测试',
      category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
    updateManagerSettings(store, project.id, { enabled: true })
    allowFreeManagerRuntime(store, project.id, 'cli_codex')
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => [],
      cliRunnerOverride: cliRunner
    })
    return { store, projectId: project.id, bot }
  }

  it('CEO 请求回合失败后回到待处理，到期后由事件检查按同一规则重新处理', async () => {
    const prompts: string[] = []
    let calls = 0
    const cliRunner = (async (request: { prompt: string }) => {
      prompts.push(request.prompt)
      calls += 1
      if (calls === 1) throw new Error('临时 upstream 故障')
      return { data: { reply: '已评估：这次失败是环境问题，已记录。', actions: [] }, modelUsed: 'stub' }
    }) as unknown as typeof runStructuredCli
    const { store, projectId, bot } = botSetup(cliRunner)
    try {
      const [userMessage, reply] = await bot.send(projectId, '任务为什么失败了？')
      expect(reply!.text).toContain('【回合中止】')
      expect(reply!.text).toContain('临时 upstream 故障')
      const eventId = `ceo_request:${userMessage!.id}`
      const failed = getManagerEvent(store, eventId)!
      expect(failed).toMatchObject({
        type: 'ceo_request',
        status: 'pending',
        attemptCount: 1,
        leaseExpiresAt: null,
        processedAt: null
      })
      // V1.5 包 D §5.6：ceo_request 入队同流程建义务，事件 payload 在 { text } 之外带 obligationId
      expect(JSON.parse(failed.payloadJson)).toEqual({
        text: '任务为什么失败了？',
        obligationId: expect.any(String)
      })
      expect(Date.parse(failed.nextAttemptAt!) - Date.now()).toBeGreaterThan(30_000)

      // 和后台事件同一条路：到期后由事件检查领取，提示里带着原话与重试说明
      const retried = await bot.processManagerEvents(projectId, { force: true })
      expect(retried.status).toBe('processed')
      expect(retried.eventIds).toEqual([eventId])
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain('【重试】')
      expect(prompts[1]).toContain('任务为什么失败了？')
      expect(prompts[1]).toContain('"type":"ceo_request"')
      expect(getManagerEvent(store, eventId)).toMatchObject({ status: 'processed', attemptCount: 2 })
    } finally {
      store.close()
    }
  })

  it('CEO 请求遇到必须人工处理的失败：第一次就转人工并给待办，人工恢复后可继续', async () => {
    const prompts: string[] = []
    let calls = 0
    const cliRunner = (async (request: { prompt: string }) => {
      prompts.push(request.prompt)
      calls += 1
      if (calls === 1) throw new Error('HTTP 401 Unauthorized：登录已失效')
      return { data: { reply: '已重新评估。', actions: [] }, modelUsed: 'stub' }
    }) as unknown as typeof runStructuredCli
    const { store, projectId, bot } = botSetup(cliRunner)
    try {
      const [userMessage, reply] = await bot.send(projectId, '帮我看看今天的经营状况')
      expect(reply!.text).toContain('401')
      const eventId = `ceo_request:${userMessage!.id}`
      expect(getManagerEvent(store, eventId)).toMatchObject({ status: 'needs_manual', attemptCount: 1, nextAttemptAt: null })
      const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain(eventId)
      // 人工阻塞期间事件检查不会碰它
      expect((await bot.processManagerEvents(projectId, { force: true })).status).toBe('empty')

      expect(bot.retryBlockedManagerEvent(projectId, eventId)).toBe(true)
      expect(bot.retryBlockedManagerEvent(projectId, eventId)).toBe(false)
      const retried = await bot.processManagerEvents(projectId)
      expect(retried.status).toBe('processed')
      expect(prompts).toHaveLength(2)
      expect(getManagerEvent(store, eventId)).toMatchObject({ status: 'processed', attemptCount: 1 })
    } finally {
      store.close()
    }
  })

  it('定时检查先恢复过期租约，再处理到期的事件（processManagerEventsForAllProjects）', async () => {
    const { store, projectId, tasks } = setup()
    try {
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      // 上一次运行在处理中退出：留下一条租约已过期的 processing 事件
      enqueueManagerEvent(store, projectId, event({ eventId: 'orphan', type: 'task_failed', ref: tasks[0]!.id }))
      claimManagerEvents(store, projectId, ['orphan'], 'turn-orphan', { at: iso(Date.now() - LEASE - 1) })
      expect(getManagerEvent(store, 'orphan')?.status).toBe('processing')
      // 另一条到期的事件正常等待处理
      enqueueManagerEvent(store, projectId, event({ eventId: 'due', type: 'task_failed', ref: tasks[0]!.id }))

      const prompts: string[] = []
      const cliRunner = (async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        return { data: { reply: '已逐条评估事件。', actions: [] }, modelUsed: 'stub' }
      }) as unknown as typeof runStructuredCli
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliRunner
      })
      const results = await bot.processManagerEventsForAllProjects()

      // 恢复的那条按退避等待，不在这轮被领取；到期的那条被处理
      expect(results).toEqual([
        { projectId, result: expect.objectContaining({ status: 'processed', eventIds: ['due'] }) }
      ])
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).not.toContain('orphan')
      const orphan = getManagerEvent(store, 'orphan')!
      expect(orphan).toMatchObject({ status: 'pending', attemptCount: 1, turnId: 'turn-orphan' })
      expect(orphan.lastError).toContain('过期租约')
      expect(Date.parse(orphan.nextAttemptAt!) - Date.now()).toBeGreaterThan(30_000)
      expect(auditActions(store, projectId, 'manager.event_recovered')).toEqual(['allowed'])
      expect(getManagerEvent(store, 'due')?.status).toBe('processed')
    } finally {
      store.close()
    }
  })

  it('CEO 回复回合用长程预算：超过 12 次工具动作的重度开局不被截断（Fix 3 回归）', async () => {
    // 旧预算硬顶 maxToolActions=12：重度战略开局恰好用满 12 次后落 needs_manual 暂停卡。
    // 长程预算（maxToolActions=36）应让 13 个验收动作全部执行；若仍被 12 截断，第 13 个
    // 会被预算拒绝、对应任务停在 review，本断言即失败。
    const ACTION_COUNT = 13 // > 12：旧预算会拒掉第 13 个，新预算应全部通过
    let tasks: Task[] = []
    let calls = 0
    const cliRunner = (async (request: { prompt: string }) => {
      calls += 1
      if (calls === 1) {
        // 第一次模型调用：提交覆盖全部待验收任务的验收动作
        const actions = tasks.map((task, index) => ({
          actionId: `ceo-accept-${index}`,
          targetRef: task.id,
          expectedVersion: managerTaskStateVersion(task),
          reason: '交付符合验收标准',
          action: {
            kind: 'review_delivery' as const,
            payload: { taskId: task.id, decision: 'accept' as const, feedback: '符合要求' }
          }
        }))
        return { data: { reply: '这批交付都符合验收标准，逐一验收。', actions }, modelUsed: 'stub' }
      }
      return { data: { reply: '验收完成。', actions: [] }, modelUsed: 'stub' }
    }) as unknown as typeof runStructuredCli
    const { store, projectId, bot } = botSetup(cliRunner)
    try {
      tasks = Array.from({ length: ACTION_COUNT }, (_, index) => {
        const task = store.createTask({
          projectId,
          taskType: 'general',
          agentRole: 'coordinator',
          title: `待验收交付 ${index + 1}`
        })
        return store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot' })
      })
      await bot.send(projectId, '请把这批交付都验收掉')
      // 13 个动作全部执行（旧预算 12 会拒掉第 13 个，使其停在 review）
      const statuses = tasks.map((task) => store.getTask(task.id)?.status)
      expect(statuses.every((status) => status === 'done')).toBe(true)
      expect(calls).toBeGreaterThanOrEqual(1)
      // 同步 CEO 回复预算放宽工具动作与模型调用，但墙钟上限不超主进程 BOT_SEND(330s) IPC 桥超时
      expect(DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET.maxToolActions).toBe(DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET.maxToolActions)
      expect(DEFAULT_MANAGER_CEO_SYNC_TURN_BUDGET.maxWallClockMs).toBeLessThan(330_000)
    } finally {
      store.close()
    }
  })
})


it('accepts registered executor IDs', () => {
  expect(unregisteredCapabilityReason('generic_agent')).toBeNull()
})

it('retains reservation on nonzero CLI exit with ambiguous diagnostics', () => {
  const err = new Error('CLI runtime "cli_codex" exited with code 1: secondary tool is not installed or could not be resolved')
  expect(cliFailureWasNotCharged(err)).toBe(false)
})

it('starts backoff when the failed call ends', async () => {
  const { store, projectId, tasks } = setup()
  try {
    let clock = T0
    const dispatcher = createManagerEventDispatcher({
      store, windowMs: 0, now: () => clock,
      runTurn: async () => {
        clock += 90000
        throw new Error('timeout')
      }
    })
    enqueueManagerEvent(store, projectId, event({ eventId: 'flaky', type: 'task_failed', ref: tasks[0]!.id }))
    await dispatcher.drain(projectId)
    expect(getManagerEvent(store, 'flaky')?.nextAttemptAt).toBe(iso(clock + MINUTE))
  } finally {
    store.close()
  }
})

it('reschedules pending retry automatically when nextAttemptAt arrives', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  const { store, projectId, tasks } = setup()
  try {
    let attempts = 0
    const dispatcher = createManagerEventDispatcher({
      store,
      windowMs: 0,
      now: () => Date.now(),
      runTurn: async () => {
        attempts += 1
        if (attempts === 1) {
          const timeout = new Error('prompt timed out after 60000ms')
          timeout.name = 'TimeoutError'
          throw timeout
        }
        return turnResult()
      }
    })
    enqueueManagerEvent(store, projectId, event({ eventId: 'auto-retry', type: 'task_failed', ref: tasks[0]!.id }))
    const first = await dispatcher.drain(projectId)
    expect(first).toMatchObject({ status: 'failed', failureKind: 'retryable' })
    expect(first.retryScheduled?.[0]).toMatchObject({ eventId: 'auto-retry', attemptCount: 1 })
    expect(getManagerEvent(store, 'auto-retry')?.status).toBe('pending')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(attempts).toBe(2)
    expect(getManagerEvent(store, 'auto-retry')?.status).toBe('processed')
  } finally {
    store.close()
    vi.useRealTimers()
  }
})

it('retries an unfinished read after tool exhaustion', async () => {
  const { store, projectId } = setup()
  try {
    const turn = realTurn(store, [{
      reply: '检查中', actions: [],
      reads: ['q1', 'q2'].map(callId => ({ callId, tool: 'get_project_state' as const, input: { includeText: false } }))
    }], [], { ...DEFAULT_MANAGER_TURN_BUDGET, maxToolActions: 1 })
    const { result } = await turn({ projectId, text: '查询状态', turnId: 'read-turn' })
    expect(result.complete).toBe(false)
    expect(result.readReceipts[1]?.code).toBe(MANAGER_ERROR_CODES.BUDGET_EXHAUSTED)
    expect(managerTurnOutcome(result).kind).toBe('retryable')
  } finally {
    store.close()
  }
})


it('exposes project-scoped Manager activation, fee authorization, and event recovery over IPC', async () => {
  const runtime = createUtilityRuntime({ dataDir: tempDir, dbPath: ':memory:' })
  const { store } = runtime
  const rpc = (method: string, params: unknown) => runtime.handleRequest({ id: method, method, params })
  try {
    const projectId = store.listProjects()[0].id
    const otherId = store.createProject({ name: '另一个项目', category: 'SaaS' }).id
    // 「未启用时人工恢复被拒」只在显式关闭时成立（默认解锁后 enabled 默认 true，§2.6）
    updateManagerSettings(store, projectId, { enabled: false })
    const eventId = 'ipc-blocked'
    enqueueManagerEvent(store, projectId, event({ eventId, type: 'ceo_request', ref: 'msg-1' }))
    const claims = claimManagerEvents(store, projectId, [eventId], 'ipc-turn')
    failManagerEvents(store, projectId, claims, { error: '授权缺失', manual: true })
    expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_BLOCKED, { projectId }))
      .toMatchObject({ ok: true, result: [{ eventId, lastError: '授权缺失' }] })
    expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_BLOCKED, { projectId: otherId }))
      .toMatchObject({ ok: true, result: [] })
    expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY, { projectId, eventId }))
      .toMatchObject({ ok: false })

    expect(await rpc(IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM, {
      projectId, allowedRuntimeIds: ['cli_codex'], billingMode: 'free', extraSpendCapUsd: 0
    })).toMatchObject({ ok: true, result: { status: 'active' } })
    expect(await rpc(IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_REVOKE, { projectId }))
      .toMatchObject({ ok: true, result: { status: 'revoked' } })
    for (const id of [projectId, otherId]) {
      expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_ENABLED_SET, { projectId: id, enabled: true }))
        .toMatchObject({ ok: true, result: true })
    }
    expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY, { projectId: otherId, eventId }))
      .toMatchObject({ ok: true, result: false })
    expect(getManagerEvent(store, eventId)?.status).toBe('needs_manual')
    expect(await rpc(IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY, { projectId, eventId }))
      .toMatchObject({ ok: true, result: true })
    await vi.waitFor(() => {
      expect(listManagerEventAttempts(store, eventId)).toHaveLength(2)
      expect(getManagerEvent(store, eventId)?.status).toBe('needs_manual')
    })
  } finally {
    store.close()
  }
})
