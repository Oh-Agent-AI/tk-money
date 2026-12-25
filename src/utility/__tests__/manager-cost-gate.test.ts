import { StructuredCliNotStartedError } from '../runtime/cli-runner'
/**
 * INT-16 Manager 费用门禁：每次对外部运行时的模型调用先过授权，再调用。
 * 用真实的 Manager 回合与真实记账（预占、凭证、对账），只把模型换成桩。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { COST_GATE_CODES, type CostAuthorization } from '../../shared/cost-authorization'
import { IPC_CHANNELS } from '../../shared/ipc'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  type ManagerTurn
} from '../../shared/manager-contracts'
import {
  authorizeManagerModelCall,
  automationSpendSummary,
  ManagerCostDeniedError,
  MANAGER_MODEL_CALL_TOOL_NAME
} from '../bot/manager-cost-gate'
import { createBotRuntime } from '../bot/runtime'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { runManagerTurn } from '../bot/manager-turn'
import {
  hasUnreconciledProductionCost,
  listActualCosts,
  settleReservation
} from '../db/actual-costs'
import {
  confirmCostAuthorization,
  getCostAuthorization,
  revokeCostAuthorization
} from '../db/cost-authorization'
import { enqueueManagerEvent, getManagerEvent } from '../db/manager-events'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { createUtilityRuntime } from '../index'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-cost-gate-'))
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

const REPLY: ManagerTurn = { reply: '已评估，暂无需要执行的动作。', actions: [] }

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'Manager 费用门禁测试', category: 'SaaS' })
  return { store, projectId: project.id }
}

/** 模型桩：记下每次提示；按脚本返回，脚本里是 Error 就抛出。 */
function cliScript(script: Array<ManagerTurn | Error>, prompts: string[]): typeof runStructuredCli {
  let index = 0
  return (async (request: { prompt: string }) => {
    prompts.push(request.prompt)
    const step = script[Math.min(index, script.length - 1)]
    index += 1
    if (step instanceof Error) throw step
    return { data: step, modelUsed: 'stub-model' }
  }) as unknown as typeof runStructuredCli
}

function runnerFor(store: AdeStore, cliRunner: typeof runStructuredCli, turnId: string, text = '看看今天的情况') {
  return createManagerTurnRunner({ store, dataDir: tempDir, cliRunnerOverride: cliRunner })
    .run({ projectId: store.listProjects()[0]!.id, text, binding: BINDING, turnId })
}

function free(store: AdeStore, projectId: string, ...runtimeIds: string[]): CostAuthorization {
  return confirmCostAuthorization(store, {
    projectId, billingMode: 'free', allowedRuntimeIds: runtimeIds, extraSpendCapUsd: 0
  })
}

function payAsYouGo(store: AdeStore, projectId: string, cap: number, perCall: number): CostAuthorization {
  return confirmCostAuthorization(store, {
    projectId,
    billingMode: 'pay_as_you_go',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: cap,
    perCallCapUsd: perCall,
    perCallCapEvidenceRef: '供应商后台设置的硬性消费上限'
  })
}

function deniedBy(store: AdeStore, projectId: string, turnId: string, iteration: number): ManagerCostDeniedError {
  try {
    authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId, iteration })
  } catch (err) {
    if (err instanceof ManagerCostDeniedError) return err
    throw err
  }
  throw new Error('预期被费用门禁拒绝，却放行了')
}


describe('INT-16 授权被撤销：一次调用都不发（V1.5 默认放开后，未确认计费方式不再是拒绝态，拒绝夹具改为显式撤销）', () => {
  it('Manager 回合在调用模型之前被拦下，错误码与补救说明都给到用户，账上没有任何记录', async () => {
    const { store, projectId } = setup()
    try {
      // 默认放开后新项目读取为默认授权（放行）；被拒绝的前提改为 CEO 显式撤销
      revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')
      const prompts: string[] = []
      const { result, message } = await runnerFor(store, cliScript([REPLY], prompts), 'turn-u')
      expect(prompts).toEqual([])
      expect(result.error?.code).toBe(MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED)
      expect(result.error?.reason).toContain('费用授权已撤销')
      expect(result.error?.reason).toContain('重新确认计费方式与上限')
      expect(message.text).toContain(MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED)
      expect(message.text).toContain('费用授权已撤销')
      expect(listActualCosts(store, projectId)).toEqual([])
      expect(store.listProductionReservations(projectId)).toEqual([])
      const audit = store.listAuditLogs(projectId).find((entry) => entry.action === 'cost.manager_call_denied')
      expect(audit).toMatchObject({ actor: 'manager', decision: 'blocked' })
      expect(audit?.reason).toContain(COST_GATE_CODES.AUTHORIZATION_REVOKED)
    } finally {
      store.close()
    }
  })

  it('后台事件与 CEO 请求被拒后都直接转人工并给待办；确认计费方式后可人工恢复', async () => {
    const { store, projectId } = setup()
    try {
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      updateManagerSettings(store, projectId, { enabled: true })
      // 默认放开后新项目会放行；被拒前提改为 CEO 显式撤销
      revokeCostAuthorization(store, projectId, 'CEO 暂停自动化')
      const prompts: string[] = []
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliScript([REPLY], prompts)
      })

      // 后台事件
      enqueueManagerEvent(store, projectId, {
        eventId: 'cost-ev', type: 'task_failed', ref: 'task-1',
        occurredAt: new Date().toISOString(), stateVersion: 1
      })
      const drained = await bot.processManagerEvents(projectId)
      expect(drained).toMatchObject({
        status: 'failed',
        failureKind: 'manual',
        needsManualEventIds: ['cost-ev'],
        retryScheduled: []
      })
      expect(getManagerEvent(store, 'cost-ev')).toMatchObject({ status: 'needs_manual', attemptCount: 1 })
      expect(drained.error).toContain('费用授权已撤销')

      // CEO 请求
      const [userMessage, reply] = await bot.send(projectId, '帮我安排这周的事')
      expect(prompts).toEqual([])
      expect(reply!.text).toContain('费用授权已撤销')
      const eventId = `ceo_request:${userMessage!.id}`
      expect(getManagerEvent(store, eventId)).toMatchObject({ status: 'needs_manual', attemptCount: 1 })

      const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
      expect(cards).toHaveLength(2)
      for (const card of cards) {
        expect(card.text).toContain('已自动尝试 1 次')
        expect(card.text).toContain('费用授权已撤销')
      }

      // CEO 确认这个运行时免费后，两条都能继续
      free(store, projectId, 'cli_codex')
      expect(bot.retryBlockedManagerEvent(projectId, eventId)).toBe(true)
      expect(bot.retryBlockedManagerEvent(projectId, 'cost-ev')).toBe(true)
      expect((await bot.processManagerEvents(projectId, { force: true })).status).toBe('processed')
      // 两条事件在同一批回合里处理：一次模型调用
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('cost-ev')
      expect(prompts[0]).toContain(eventId)
      expect(getManagerEvent(store, eventId)?.status).toBe('processed')
      expect(getManagerEvent(store, 'cost-ev')?.status).toBe('processed')
    } finally {
      store.close()
    }
  })
})

describe('INT-16 三种计费方式下的记账', () => {
  it('免费：CEO 确认无外部扣费才记 0，凭证带费用来源与授权 ID', async () => {
    const { store, projectId } = setup()
    try {
      const authorization = free(store, projectId, 'cli_codex')
      const prompts: string[] = []
      const { result } = await runnerFor(store, cliScript([REPLY], prompts), 'turn-f')
      expect(prompts).toHaveLength(1)
      expect(result.error).toBeUndefined()
      expect(result.budgetState).toMatchObject({ costUsd: 0, reservedCostUsd: 0 })
      expect(listActualCosts(store, projectId)).toEqual([
        expect.objectContaining({
          source: 'automation',
          costSource: 'free',
          amountUsd: 0,
          currency: 'USD',
          provider: 'cli_codex',
          evidenceRef: 'manager_model_call:turn-f:1',
          authorizationId: authorization.authorizationId,
          category: 'production'
        })
      ])
      // 免费调用不占预占
      expect(store.listProductionReservations(projectId)).toEqual([])
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(0)
    } finally {
      store.close()
    }
  })

  it('订阅：费用无法分摊，保持未知；按每日次数限制，且不会挡住项目里别的付费执行', () => {
    const { store, projectId } = setup()
    try {
      confirmCostAuthorization(store, {
        projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        subscriptionSource: 'ChatGPT Plus 订阅',
        subscriptionDailyCallLimit: 2
      })
      const first = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-s', iteration: 1 })
      const second = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-s', iteration: 2 })
      expect([first.mode, first.reservationId, first.reserveUsd]).toEqual(['subscription', null, 0])
      expect(second.mode).toBe('subscription')
      expect(deniedBy(store, projectId, 'turn-s', 3).code).toBe(COST_GATE_CODES.SUBSCRIPTION_QUOTA_EXHAUSTED)

      const entries = listActualCosts(store, projectId)
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry).toMatchObject({
          source: 'automation',
          costSource: 'subscription',
          amountUsd: null,
          amount: null,
          currency: null
        })
      }
      // 未知金额的订阅凭证不算「须先对账」：否则会一直挡住 Worker 的付费工具
      expect(hasUnreconciledProductionCost(store, projectId)).toBe(false)
      expect(automationSpendSummary(store, projectId)).toMatchObject({
        committedUsd: 0,
        subscriptionCallsToday: 2
      })
    } finally {
      store.close()
    }
  })

  it('按量付费且额外支出上限为零：禁止新增扣费，不发', async () => {
    const { store, projectId } = setup()
    try {
      payAsYouGo(store, projectId, 0, 3)
      const prompts: string[] = []
      const { result } = await runnerFor(store, cliScript([REPLY], prompts), 'turn-zero')
      expect(prompts).toEqual([])
      expect(result.error?.reason).toContain('额外支出上限为零')
      expect(store.listProductionReservations(projectId)).toEqual([])
    } finally {
      store.close()
    }
  })
})

describe('INT-16 按量付费：先原子预占，再调用', () => {
  it('五个回合同时发起、合计超过上限：只有额度内的三个发出，预占带着授权 ID', async () => {
    const { store, projectId } = setup()
    try {
      const authorization = payAsYouGo(store, projectId, 10, 3)
      const prompts: string[] = []
      const cliRunner = cliScript([REPLY], prompts)
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          runnerFor(store, cliRunner, `turn-c${index}`, `问题 ${index}`)
        )
      )
      // 上限 10、单次 3：只有三次放得下
      expect(prompts).toHaveLength(3)
      const allowed = results.filter((entry) => entry.result.error === undefined)
      const denied = results.filter((entry) => entry.result.error !== undefined)
      expect(allowed).toHaveLength(3)
      expect(denied).toHaveLength(2)
      for (const entry of denied) {
        expect(entry.result.error?.code).toBe(MANAGER_ERROR_CODES.COST_NOT_AUTHORIZED)
        expect(entry.result.error?.reason).toContain('额外支出上限不足')
        expect(entry.result.error?.reason).toContain('$9.00')
      }
      expect(automationSpendSummary(store, projectId)).toEqual({
        committedUsd: 9,
        reservedUsd: 9,
        settledUsd: 0,
        expiredCount: 0,
        subscriptionCallsToday: 0
      })

      const reservations = store.listProductionReservations(projectId)
      expect(reservations).toHaveLength(3)
      expect(new Set(reservations.map((reservation) => reservation.id)).size).toBe(3)
      for (const reservation of reservations) {
        expect(reservation).toMatchObject({
          toolName: MANAGER_MODEL_CALL_TOOL_NAME,
          provider: 'cli_codex',
          maxUsd: 3,
          status: 'reserved',
          taskId: null,
          runId: null,
          authorizationId: authorization.authorizationId,
          capEvidenceRef: `authorization:${authorization.authorizationId}:per_call_cap`
        })
        expect(reservation.operationKey).toMatch(/^manager_model_call:turn-c\d:1$/)
        // 正常返回但 CLI 不报费用：凭证金额未知，留在待对账
        expect(reservation.receipt).toMatchObject({ amountUsd: null })
      }
      // 放行的回合如实报告：实际费用未知（不是 0），预占了 3
      for (const entry of allowed) {
        expect(entry.result.budgetState).toMatchObject({ costUsd: null, reservedCostUsd: 3 })
      }
    } finally {
      store.close()
    }
  })

  it('调用结果：正常返回留在待对账；确认未扣费按 0 结算并释放额度；结果不明继续占着额度', async () => {
    const { store, projectId } = setup()
    try {
      payAsYouGo(store, projectId, 10, 3)

      // 正常返回
      const returned = await runnerFor(store, cliScript([REPLY], []), 'turn-ok')
      expect(returned.result.error).toBeUndefined()
      const pending = store.listProductionReservations(projectId).find(
        (reservation) => reservation.operationKey === 'manager_model_call:turn-ok:1'
      )!
      expect(pending).toMatchObject({ status: 'reserved', maxUsd: 3 })
      expect(pending.receipt).toMatchObject({ amountUsd: null, evidenceRef: 'manager_model_call:turn-ok:1' })
      expect(listActualCosts(store, projectId).find((entry) => entry.evidenceRef === 'manager_model_call:turn-ok:1'))
        .toMatchObject({ source: 'automation', costSource: 'pay_as_you_go', amountUsd: null, reconciliationStatus: 'pending' })
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(3)

      // 运行时没装上：请求根本没发出去，确认未扣费
      const missing = await runnerFor(
        store,
        cliScript([new StructuredCliNotStartedError('CLI runtime "cli_codex" is not installed or could not be resolved')], []),
        'turn-missing'
      )
      expect(missing.result.error?.code).toBe(MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
      const released = store.listProductionReservations(projectId).find(
        (reservation) => reservation.operationKey === 'manager_model_call:turn-missing:1'
      )!
      expect(released.status).toBe('settled')
      expect(released.receipt?.amountUsd).toBe(0)
      expect(listActualCosts(store, projectId).find((entry) => entry.evidenceRef === 'manager_model_call:turn-missing:1'))
        .toMatchObject({ amountUsd: 0, reconciliationStatus: 'reconciled', reason: expect.stringContaining('确认未扣费') })
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(3)

      // 超时：请求可能已经到了对方那里，结果不明
      const timedOut = await runnerFor(
        store,
        cliScript([new Error('CLI runtime "cli_codex" timed out after 120000ms')], []),
        'turn-timeout'
      )
      expect(timedOut.result.error?.code).toBe(MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
      expect(timedOut.result.error?.reason).toContain('timed out')
      expect(automationSpendSummary(store, projectId)).toMatchObject({ committedUsd: 6, reservedUsd: 6 })

      // 对账：按供应商账单把第一笔结算为 1.2，占用的额度随之变成实际费用
      settleReservation(store, pending.id, { amountUsd: 1.2, reason: '按供应商账单结算' })
      expect(automationSpendSummary(store, projectId)).toMatchObject({ committedUsd: 4.2, reservedUsd: 3, settledUsd: 1.2 })
    } finally {
      store.close()
    }
  })

  it('超过有效期仍没对账的预占挡住新的付费调用；对账后恢复', () => {
    const { store, projectId } = setup()
    try {
      payAsYouGo(store, projectId, 10, 3)
      authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-r', iteration: 1 })
      // 应用重启后过了有效期（比如离线一天）：这笔调用有没有扣费没人知道
      store.db
        .prepare('UPDATE production_cost_reservations SET expires_at = ?')
        .run(new Date(Date.now() - 60_000).toISOString())

      const denied = deniedBy(store, projectId, 'turn-r', 2)
      expect(denied.code).toBe(COST_GATE_CODES.NEEDS_RECONCILIATION)
      expect(denied.message).toContain('须先对账')
      const expired = store.listProductionReservations(projectId)[0]!
      expect(expired.status).toBe('expired')
      expect(automationSpendSummary(store, projectId).expiredCount).toBe(1)
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(0)

      // 对账之后恢复：实际 0.8 + 下一次预占 3
      settleReservation(store, expired.id, { amountUsd: 0.8, reason: '迟到的账单' })
      const next = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-r', iteration: 2 })
      expect(next.reserveUsd).toBe(3)
      expect(automationSpendSummary(store, projectId)).toMatchObject({ committedUsd: 3.8, expiredCount: 0 })
    } finally {
      store.close()
    }
  })

  it('同一次调用重复进入不重复预占；撤销授权后不再发出，已有的预占保留待对账', () => {
    const { store, projectId } = setup()
    try {
      payAsYouGo(store, projectId, 10, 3)
      const first = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-d', iteration: 1 })
      const again = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-d', iteration: 1 })
      expect(again.reservationId).toBe(first.reservationId)
      expect(store.listProductionReservations(projectId)).toHaveLength(1)
      expect(listActualCosts(store, projectId)).toHaveLength(1)
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(3)

      const revoked = revokeCostAuthorization(store, projectId, '换成别的运行时了')
      expect(revoked.status).toBe('revoked')
      expect(deniedBy(store, projectId, 'turn-d', 2).code).toBe(COST_GATE_CODES.AUTHORIZATION_REVOKED)
      // 重新确认时只放行另一个运行时：原来的 cli_codex 仍不发
      confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_dsh'], extraSpendCapUsd: 0
      })
      const stranger = deniedBy(store, projectId, 'turn-x', 1)
      expect(stranger.code).toBe(COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED)
      // 之前按量付费留下的预占还在，等对账
      expect(store.listProductionReservations(projectId).map((reservation) => reservation.status)).toEqual(['reserved'])
    } finally {
      store.close()
    }
  })
})

describe('INT-16 回合费用预算', () => {
  it('在第二次调用预占会超过回合上限时保留首笔预占并阻止调用', async () => {
    const { store, projectId } = setup()
    try {
      payAsYouGo(store, projectId, 20, 3)
      const prompts: string[] = []
      const first: ManagerTurn = {
        reply: '我先查询项目状态。',
        actions: [],
        reads: [{ callId: 'state', tool: 'get_project_state', input: { includeText: false } }]
      }
      const runner = createManagerTurnRunner({
        store,
        dataDir: tempDir,
        cliRunnerOverride: cliScript([first, REPLY], prompts),
        budget: { ...DEFAULT_MANAGER_TURN_BUDGET, maxCostUsd: 5 }
      })
      const { result } = await runner.run({ projectId, text: '检查现状', binding: BINDING, turnId: 'turn-cap' })
      expect(prompts).toHaveLength(1)
      expect(result.budgetState).toMatchObject({ modelCalls: 1, reservedCostUsd: 3 })
      expect(result.stopReason).toBe('cost')
      expect(result.continuation?.reason).toBe('cost')
      expect(store.listProductionReservations(projectId)).toHaveLength(1)
      expect(automationSpendSummary(store, projectId).committedUsd).toBe(3)
    } finally {
      store.close()
    }
  })

  it('预占的额度计入费用预算：达到上限就不再发起下一次模型调用', async () => {
    const { store, projectId } = setup()
    try {
      let calls = 0
      const run = (maxCostUsd: number) =>
        runManagerTurn({
          store,
          projectId,
          text: '继续推进',
          callModel: async () => {
            calls += 1
            return {
              output: {
                reply: '继续',
                actions: [{ actionId: `a-${calls}`, targetRef: projectId, expectedVersion: 0, reason: '推进', action: { kind: 'propose_memory', payload: { content: '记忆', rationale: '测试' } } }]
              },
              reservedCostUsd: 3
            }
          },
          tools: [{
            kinds: ['propose_memory'],
            execute: (envelope) => ({ actionId: envelope.actionId, status: 'applied' })
          }],
          budget: { ...DEFAULT_MANAGER_TURN_BUDGET, maxCostUsd }
        })
      const capped = await run(3)
      expect(capped.budgetState).toMatchObject({ modelCalls: 1, reservedCostUsd: 3, costUsd: null })
      expect(capped.stopReason).toBe('cost')
      expect(capped.continuation?.reason).toBe('cost')

      // 不按费用限制时照常继续到模型不再提交动作
      const unlimited = await run(0)
      expect(unlimited.budgetState.modelCalls).toBeGreaterThan(1)
      expect(unlimited.stopReason).not.toBe('cost')
    } finally {
      store.close()
    }
  })
})

describe('INT-16 授权 RPC', () => {
  it('get / confirm / revoke 通道可用；没有决定过的项目返回默认授权', async () => {
    const runtime = createUtilityRuntime({
      dataDir: tempDir,
      dbPath: join(tempDir, 'ade.sqlite'),
      skillsDir: join(tempDir, 'skills')
    })
    try {
      const projectId = runtime.store.createProject({ name: 'RPC 授权项目', category: 'SaaS' }).id
      const got = await runtime.handleRequest({ id: '1', method: IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_GET, params: { projectId } })
      expect(got.ok).toBe(true)
      expect(got.result).toMatchObject({
        projectId,
        status: 'active',
        billingMode: 'subscription',
        origin: 'default',
        authorizationId: `default:${projectId}`
      })

      const confirmed = await runtime.handleRequest({
        id: '2',
        method: IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM,
        params: { projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0 }
      })
      expect(confirmed.ok).toBe(true)
      expect(confirmed.result).toMatchObject({ status: 'active', billingMode: 'free' })

      const invalid = await runtime.handleRequest({
        id: '3',
        method: IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM,
        params: { projectId, billingMode: 'pay_as_you_go', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 10 }
      })
      expect(invalid.ok).toBe(false)
      expect(invalid.error).toContain('单次调用上限')

      const revoked = await runtime.handleRequest({
        id: '4',
        method: IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_REVOKE,
        params: { projectId, reason: '暂停自动化' }
      })
      expect(revoked.ok).toBe(true)
      expect(revoked.result).toMatchObject({ status: 'revoked' })
      expect(getCostAuthorization(runtime.store, projectId).status).toBe('revoked')
    } finally {
      runtime.store.close()
    }
  })
})
