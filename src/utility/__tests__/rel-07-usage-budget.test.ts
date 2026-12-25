/**
 * REL-07 预算、计量与可靠恢复（WP-06 / D1+D2+D3）回归。
 *
 * 全部为确定性测试：临时 SQLite、fake AgentSessionDriver、fake cliRunner，不调用真实模型/供应商。
 * 证明：
 * - 一个账本区分 host_request 与真实用量；未知不记零；usage_update 只落上下文占用；
 * - Worker scope 账本去重记宿主请求、保留未知成本/工具数口径元数据；
 * - 预算拒绝时补记已发生用量，不丢账；
 * - 取消后保留实际用量，生产费用预占不自动全退，须回执对账；
 * - 工单级用量/成本聚合只读现有 scope/预留/实际凭证；
 * - D3：费用未知阻断续跑；对账并重新授权后放行；重启后账本一致；新 Run 默认不续接旧原生会话；
 * - D2：ACP 能力声明如实标注 usage.tree / usage.cost 不支持，不能宣称硬上限。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAgentCapability } from '../../shared/agent-capabilities'
import type { Task, ToolSpec } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { normalizeAgentTurnUsage, worstAgentUsageCoverage } from '../../shared/usage-ledger'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { pendingProductionUsd, recordActualCost, setProductionBudget } from '../db/actual-costs'
import { evaluateRunCheckpointResume, listRunCheckpoints } from '../db/run-checkpoints'
import { AdeStore } from '../db/store'
import { aggregateWorkOrderUsage } from '../db/work-order-usage'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { createWorkerScope, listWorkerScopes } from '../db/worker-collaboration'
import {
  beginExecutorWorkerCollaboration,
  finishExecutorWorkerCollaboration,
  syncExecutorWorkerCollaborationUsage,
  type ExecutorWorkerCollaboration,
  type ExecutorWorkerUsageUpdate
} from '../db/worker-collaboration-wiring'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { dshAcpSessionCapabilitySnapshot } from '../runtime/dsh-acp-client'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

interface FakeBehavior {
  prompt?: (context: {
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriverSession implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {}

  get sessionId(): string {
    return 'rel07-native-session'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'rel07-fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ text, options, emit })
    return { stopReason: 'end_turn', text: '{}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Env {
  dir: string
  dbPath: string
  store: AdeStore
  guardrails: GuardrailEngine
  service: AgentSessionService
  drivers: FakeDriverSession[]
  projectId: string
  orderId: string
}

const tempDirs: string[] = []
const envs: Env[] = []

afterEach(() => {
  for (const env of envs.splice(0)) {
    try {
      env.service.closeAll()
    } catch {
      // already closed
    }
    try {
      env.store.close()
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: 'REL-07 用量与预算保护验收' },
    intent: { summary: '验证一个账本区分宿主调用与实际消耗', expectedOutcome: '可核对的账本与续跑闸门' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交一份可核验的报告',
        required: true,
        method: '本地研究与写作',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'delivery.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

function createOrder(store: AdeStore, projectId: string, suffix: string): string {
  const created = createWorkOrderProposal(store, {
    projectId,
    content: orderContent('REL-07 工单 ' + suffix)
  })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'rel07-confirm-' + suffix
  })
  return created.order.id
}

function setup(behavior: FakeBehavior = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-rel07-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  // REL-06：原生会话准入消费宿主验证记录（未验证默认不放行），夹具通过宿主 API 登记核验。
  seedVerifiedSessionObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const drivers: FakeDriverSession[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriverSession(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: 'REL-07 预算与计量', category: 'SaaS' }).id
  const orderId = createOrder(store, projectId, 'main')
  const env: Env = { dir, dbPath, store, guardrails, service, drivers, projectId, orderId }
  envs.push(env)
  return env
}

function createLinkedTask(
  env: Env,
  title: string,
  execution: NonNullable<Task['execution']> = genericDocumentExecution()
): Task {
  const task = env.store.createTask({
    projectId: env.projectId,
    title,
    taskType: 'content',
    agentRole: 'coordinator',
    execution
  })
  linkTask(env.store, {
    taskId: task.id,
    orderId: env.orderId,
    purpose: 'direct',
    criterionIds: ['report']
  })
  return env.store.getTask(task.id)!
}

function zeroCollaboration(scope: ReturnType<typeof createWorkerScope>): ExecutorWorkerCollaboration {
  return {
    scope,
    lease: null,
    leaseTtlMs: 5_000,
    chargedUsage: { costUsd: 0, modelCalls: 0, toolActions: 0, wallClockMs: 0 }
  }
}

function hostRequestUsage(over: Partial<ExecutorWorkerUsageUpdate> = {}): ExecutorWorkerUsageUpdate {
  return {
    modelCalls: 1,
    toolCallsUsed: null,
    toolActions: null,
    wallClockMs: 10,
    costUsd: null,
    usageSource: 'host_request',
    usageCoverage: 'unknown',
    costStatus: 'unknown',
    hostRequests: 1,
    ...over
  }
}

const NATIVE_DELIVERY = JSON.stringify({
  summary: 'REL-07 原生会话完成',
  body: 'REL-07 原生会话交付正文',
  outputs: []
})

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是交付 / 停止 / 账本机制本身（桩驱动没有实现探测协议），显式 off 恢复改动前路径，
// 验证记录沿用夹具里手工种下的那条。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('REL-07 用量归一化口径', () => {
  it('usage_update {used,size} 只进 contextOccupancy；token 覆盖范围与成本可知性按事实标注', () => {
    const occupancy = normalizeAgentTurnUsage({
      sessionUpdate: 'usage_update',
      used: 1200,
      size: 204800,
      cost: { amount: 0.02, currency: 'CNY' }
    })
    expect(occupancy).toEqual({
      contextOccupancy: { used: 1200, size: 204800 },
      source: 'root_turn',
      coverage: 'unknown',
      costStatus: 'unknown',
      costUsd: null
    })
    expect(occupancy.inputTokens).toBeUndefined()
    expect(occupancy.outputTokens).toBeUndefined()
    expect(occupancy.totalTokens).toBeUndefined()

    const complete = normalizeAgentTurnUsage({
      inputTokens: 100,
      outputTokens: 20,
      cachedReadTokens: 30,
      modelContextWindow: 1000
    })
    expect(complete).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 30,
      contextWindow: 1000,
      source: 'root_turn',
      coverage: 'complete',
      costStatus: 'unknown',
      costUsd: null
    })

    const partial = normalizeAgentTurnUsage({ inputTokens: 100, costUsd: 0.5 })
    expect(partial).toEqual({
      inputTokens: 100,
      source: 'root_turn',
      coverage: 'partial',
      costStatus: 'known',
      costUsd: 0.5
    })

    // 明确标 unknown 时，即使有数字也不能当成已知成本
    const unknownCost = normalizeAgentTurnUsage({
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 2,
      costStatus: 'unknown'
    })
    expect(unknownCost.costStatus).toBe('unknown')
    expect(unknownCost.costUsd).toBeNull()

    // Codex { last, total }：last 才是本回合
    const codex = normalizeAgentTurnUsage({
      last: { inputTokens: 3, outputTokens: 4 },
      total: { inputTokens: 30, outputTokens: 40 },
      modelContextWindow: 2000
    })
    expect(codex).toMatchObject({
      inputTokens: 3,
      outputTokens: 4,
      contextWindow: 2000,
      coverage: 'complete',
      source: 'root_turn'
    })

    expect(worstAgentUsageCoverage('complete', 'partial')).toBe('partial')
    expect(worstAgentUsageCoverage('complete', 'unknown')).toBe('unknown')
    expect(worstAgentUsageCoverage('partial', 'unknown')).toBe('unknown')
  })

  it('会话服务把 usage_update 事件归一为上下文占用，不产生 token 用量', async () => {
    const env = setup({
      prompt: async ({ emit }) => {
        emit({
          type: 'usage',
          usage: {
            sessionUpdate: 'usage_update',
            used: 1200,
            size: 204800,
            cost: { amount: 0.02, currency: 'CNY' }
          }
        })
        return { stopReason: 'end_turn', text: 'ok' }
      }
    })
    const session = await env.service.open({ projectId: env.projectId, agentRole: 'coordinator' })
    const result = await env.service.send(session.id, 'hi')
    expect(result.usage).toEqual({
      contextOccupancy: { used: 1200, size: 204800 },
      source: 'root_turn',
      coverage: 'unknown',
      costStatus: 'unknown',
      costUsd: null
    })
    expect(result.usage?.inputTokens).toBeUndefined()
    expect(result.usage?.outputTokens).toBeUndefined()
    expect(env.service.listEvents(session.id).some((event) => event.type === 'usage')).toBe(true)
  })
})

describe('REL-07 原生执行账本口径与预算保护', () => {
  it('原生任务只把一次宿主请求记入账本：modelCalls/hostRequests 分离，内部工具和成本保持未知', async () => {
    const env = setup({
      prompt: async ({ emit }) => {
        emit({
          type: 'usage',
          usage: {
            sessionUpdate: 'usage_update',
            used: 1200,
            size: 204800,
            cost: { amount: 0.02, currency: 'CNY' }
          }
        })
        return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
      }
    })
    const task = createLinkedTask(env, 'REL-07 原生任务', {
      ...genericDocumentExecution([]),
      runtimeMode: 'native_session'
    })
    let cliRunnerCalls = 0
    const result = await runTaskExecutor({
      store: env.store,
      guardrails: env.guardrails,
      dataDir: join(env.dir, 'data'),
      taskId: task.id,
      agentSessions: env.service,
      cliRunnerOverride: (async () => {
        cliRunnerCalls += 1
        throw new Error('native_session must not call the one-shot cliRunner')
      }) as never
    })

    expect(cliRunnerCalls).toBe(0)
    expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
    expect(result.task.status).toBe('review')

    const scopes = listWorkerScopes(env.store, { taskId: task.id })
    expect(scopes).toHaveLength(1)
    expect(scopes[0].status).toBe('completed')
    expect(scopes[0].usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      toolActions: 0,
      toolActionsKnown: false,
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      costStatus: 'unknown',
      modelCallsAreHostRequests: true
    })

    const checkpoints = listRunCheckpoints(env.store, { taskId: task.id, scope: 'worker_workspace' })
    expect(checkpoints).toHaveLength(1)
    const checkpoint = checkpoints[0]
    expect(checkpoint.status).toBe('completed')
    expect(checkpoint.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      turnsUsed: 1,
      toolCallsUsed: null,
      toolActions: null,
      costUsd: null,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown'
    })
    expect(checkpoint.usage.reportedUsage).toEqual({
      contextOccupancy: { used: 1200, size: 204800 },
      source: 'root_turn',
      coverage: 'unknown',
      costStatus: 'unknown',
      costUsd: null
    })
    expect(checkpoint.usage.reportedUsage).not.toHaveProperty('inputTokens')
    expect(checkpoint.usage.reportedUsage).not.toHaveProperty('outputTokens')
    expect(checkpoint.usage.reportedUsage).not.toHaveProperty('totalTokens')

    const aggregate = aggregateWorkOrderUsage(env.store, env.orderId)
    expect(aggregate.taskIds).toEqual([task.id])
    expect(aggregate.scopes).toHaveLength(1)
    expect(aggregate.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      toolActions: 0,
      toolActionsKnown: false,
      costUsdKnown: 0,
      costKnown: false,
      costStatus: 'unknown',
      coverage: 'unknown',
      sources: ['host_request']
    })
    expect(aggregate.reservations.pendingReconciliation).toBe(0)
    expect(aggregate.actualCosts.count).toBe(0)
  })

  it('重复同步不重复累加宿主请求；预算拒绝先补记已发生的用量与口径元数据', () => {
    const env = setup()
    const task = createLinkedTask(env, 'REL-07 预算补记')
    const scope = createWorkerScope(env.store, {
      orderId: env.orderId,
      taskId: task.id,
      workerId: 'worker-budget',
      workspaceDir: join(env.dir, 'workers', 'budget'),
      budget: { maxModelCalls: 1, maxToolActions: 2, maxCostUsd: null, maxWallClockMs: null }
    })
    const collaboration = zeroCollaboration(scope)

    syncExecutorWorkerCollaborationUsage(env.store, collaboration, hostRequestUsage({ wallClockMs: 5 }), 1000)
    expect(collaboration.scope.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      toolActions: 0,
      toolActionsKnown: false,
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      costStatus: 'unknown',
      modelCallsAreHostRequests: true
    })

    // 同一快照重复回传：不重复累加 hostRequests / modelCalls
    syncExecutorWorkerCollaborationUsage(env.store, collaboration, hostRequestUsage({ wallClockMs: 5 }), 1000)
    expect(collaboration.scope.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1
    })

    // 第二笔请求超出 maxModelCalls=1：拒绝，但已发生的用量与元数据必须补记
    expect(() =>
      syncExecutorWorkerCollaborationUsage(
        env.store,
        collaboration,
        hostRequestUsage({ modelCalls: 2, hostRequests: 2, wallClockMs: 15 }),
        2000
      )
    ).toThrow(/超出 Worker scope 预算/)
    const stored = listWorkerScopes(env.store, { taskId: task.id })[0]
    expect(stored.usage).toMatchObject({
      modelCalls: 2,
      hostRequests: 2,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      modelCallsAreHostRequests: true,
      toolActionsKnown: false
    })
    expect(stored.status).toBe('active')
  })

  it('D2：ACP 能力声明不把根上下文用量当成整树或成本硬上限', () => {
    const snapshot = dshAcpSessionCapabilitySnapshot('cli_dsh')
    expect(resolveAgentCapability(snapshot, 'usage.tree').state).toBe('unsupported')
    expect(resolveAgentCapability(snapshot, 'usage.cost').state).toBe('unsupported')
    expect(resolveAgentCapability(snapshot, 'usage.turn').state).toBe('unverified')
    expect(snapshot.claims.some((claim) => claim.state === 'verified')).toBe(false)
  })
})

describe('REL-07 工单级聚合、预留分离与取消对账', () => {
  it('多个 Run 的 scope 用量按工单聚合；预占复用不重复计费，结算与未知成本分开', () => {
    const env = setup()
    const taskA = createLinkedTask(env, 'REL-07 聚合 A')
    const taskB = createLinkedTask(env, 'REL-07 聚合 B')
    const scopeA = createWorkerScope(env.store, {
      orderId: env.orderId,
      taskId: taskA.id,
      workerId: 'worker-a',
      workspaceDir: join(env.dir, 'workers', 'a'),
      budget: { maxCostUsd: null, maxModelCalls: null, maxToolActions: null, maxWallClockMs: null }
    })
    const scopeB = createWorkerScope(env.store, {
      orderId: env.orderId,
      taskId: taskB.id,
      workerId: 'worker-b',
      workspaceDir: join(env.dir, 'workers', 'b'),
      budget: { maxCostUsd: null, maxModelCalls: null, maxToolActions: null, maxWallClockMs: null }
    })

    syncExecutorWorkerCollaborationUsage(
      env.store,
      zeroCollaboration(scopeA),
      {
        modelCalls: 1,
        toolCallsUsed: 2,
        toolActions: 2,
        wallClockMs: 100,
        costUsd: 0.3,
        usageSource: 'root_turn',
        usageCoverage: 'complete',
        costStatus: 'known'
      },
      1000
    )
    const storedA = listWorkerScopes(env.store, { taskId: taskA.id })[0]
    expect(storedA.usage).toMatchObject({
      modelCalls: 1,
      toolActions: 2,
      usageSource: 'root_turn',
      usageCoverage: 'complete',
      costStatus: 'known'
    })
    expect(storedA.usage.costUsd).toBeCloseTo(0.3)

    const collabB = zeroCollaboration(scopeB)
    syncExecutorWorkerCollaborationUsage(env.store, collabB, hostRequestUsage({ wallClockMs: 50 }), 1000)
    syncExecutorWorkerCollaborationUsage(env.store, collabB, hostRequestUsage({ wallClockMs: 50 }), 1000)

    setProductionBudget(env.store, { projectId: env.projectId, dailyUsd: 100, monthlyUsd: 500 })
    const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'rel07_charged_fixture' }
    const guard = new GuardrailEngine(env.store, (name) =>
      name === tool.name ? tool : getToolSpec(name)
    )
    const reserve = (operationKey: string, maxUsd: number, taskId: string) =>
      guard.reserveProduction(
        {
          projectId: env.projectId,
          taskId,
          agentRole: 'coordinator',
          toolName: tool.name,
          estimatedCostUsd: 0.05,
          productionCharge: { maxUsd }
        },
        { provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap' }
      )

    const first = reserve('op-1', 1, taskA.id)
    expect(first).toMatchObject({ allowed: true, reservationId: expect.any(String), reservationReused: false })
    const reused = reserve('op-1', 1, taskA.id)
    expect(reused).toMatchObject({
      allowed: true,
      reservationId: first.reservationId,
      reservationReused: true
    })
    expect(env.store.listProductionReservations(env.projectId)).toHaveLength(1)
    const second = reserve('op-2', 2, taskB.id)
    expect(second).toMatchObject({ allowed: true, reservationId: expect.any(String) })
    expect(env.store.listProductionReservations(env.projectId)).toHaveLength(2)

    const settled = recordActualCost(env.store, {
      projectId: env.projectId,
      taskId: taskA.id,
      provider: '供应商',
      category: 'production',
      amount: 0.12,
      currency: 'USD',
      source: 'manual',
      occurredAt: new Date(Date.now() - 1000).toISOString(),
      evidenceRef: 'rel07-receipt-1',
      reservationId: first.reservationId
    })
    expect(settled).toMatchObject({ reconciliationStatus: 'reconciled' })
    // 一笔无法确认金额的实际生产成本：保持 unknown，不按 0 计入
    recordActualCost(env.store, {
      projectId: env.projectId,
      taskId: taskB.id,
      provider: '供应商',
      category: 'production',
      amount: null,
      currency: undefined,
      source: 'manual',
      occurredAt: new Date(Date.now() - 500).toISOString(),
      evidenceRef: 'rel07-pending-2',
      reason: '账单未出'
    })

    const aggregate = aggregateWorkOrderUsage(env.store, env.orderId)
    expect(aggregate.taskIds).toHaveLength(2)
    expect(aggregate.taskIds).toEqual(expect.arrayContaining([taskA.id, taskB.id]))
    expect(aggregate.scopes).toHaveLength(2)
    expect(aggregate.usage).toMatchObject({
      modelCalls: 2,
      hostRequests: 1,
      toolActions: 2,
      toolActionsKnown: false,
      wallClockMs: 150,
      costStatus: 'unknown',
      costKnown: false,
      coverage: 'unknown'
    })
    expect(aggregate.usage.costUsdKnown).toBeCloseTo(0.3)
    expect(aggregate.usage.sources).toEqual(expect.arrayContaining(['root_turn', 'host_request']))
    expect(aggregate.reservations).toMatchObject({
      activeReservedUsd: 2,
      settledUsd: 0.12,
      releasedUsd: 0,
      expiredUsd: 0,
      pendingReconciliation: 1
    })
    expect(aggregate.actualCosts).toMatchObject({
      count: 2,
      unknownCount: 1
    })
    expect(aggregate.actualCosts.knownUsd).toBeCloseTo(0.12)
  })

  it('取消后保留已发生用量，生产费用预占不自动全退；回执对账后实际消耗替代预占', () => {
    const env = setup()
    const task = createLinkedTask(env, 'REL-07 取消对账')
    const run = env.store.createAgentRun({
      taskId: task.id,
      projectId: env.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      status: 'running'
    })
    const started = beginExecutorWorkerCollaboration(env.store, {
      task,
      run,
      workspaceDir: join(env.dir, 'workers', 'cancel')
    })
    expect(started.kind).toBe('started')
    if (started.kind !== 'started') return
    const collaboration = started.collaboration

    setProductionBudget(env.store, { projectId: env.projectId, dailyUsd: 100, monthlyUsd: 500 })
    const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'rel07_cancel_fixture' }
    const guard = new GuardrailEngine(env.store, (name) =>
      name === tool.name ? tool : getToolSpec(name)
    )
    const reservation = guard.reserveProduction(
      {
        projectId: env.projectId,
        taskId: task.id,
        agentRole: 'coordinator',
        toolName: tool.name,
        estimatedCostUsd: 0.3,
        productionCharge: { maxUsd: 3 }
      },
      { provider: '供应商', operationKey: 'cancel-op', capEvidenceRef: 'fixture-cap' }
    )
    expect(reservation).toMatchObject({ allowed: true, reservationId: expect.any(String) })

    syncExecutorWorkerCollaborationUsage(
      env.store,
      collaboration,
      hostRequestUsage({ wallClockMs: 20 }),
      1000
    )
    const closed = finishExecutorWorkerCollaboration(env.store, collaboration, {
      outcome: 'cancelled',
      nowMs: 2000
    })
    expect(closed.status).toBe('cancelled')
    expect(closed.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      toolActionsKnown: false,
      modelCallsAreHostRequests: true
    })

    // 取消不会自动把未确认费用的预占全部释放
    const reservations = env.store.listProductionReservations(env.projectId)
    expect(reservations).toHaveLength(1)
    expect(reservations[0].status).toBe('reserved')
    expect(pendingProductionUsd(env.store, { projectId: env.projectId })).toBe(3)

    const beforeReceipt = aggregateWorkOrderUsage(env.store, env.orderId)
    expect(beforeReceipt.reservations).toMatchObject({
      activeReservedUsd: 3,
      pendingReconciliation: 1
    })
    expect(beforeReceipt.usage.costKnown).toBe(false)

    // 人工拿到真实回执并对账：实际消耗替代预占，但 scope 账本仍不把成本猜成已知
    recordActualCost(env.store, {
      projectId: env.projectId,
      taskId: task.id,
      provider: '供应商',
      category: 'production',
      amount: 1.1,
      currency: 'USD',
      source: 'manual',
      occurredAt: new Date(Date.now() - 1000).toISOString(),
      evidenceRef: 'rel07-cancel-receipt',
      reservationId: reservation.reservationId
    })
    const afterReceipt = aggregateWorkOrderUsage(env.store, env.orderId)
    expect(afterReceipt.reservations).toMatchObject({
      activeReservedUsd: 0,
      settledUsd: 1.1,
      pendingReconciliation: 0
    })
    expect(afterReceipt.actualCosts).toMatchObject({ count: 1, unknownCount: 0 })
    expect(afterReceipt.usage.costKnown).toBe(false)
  })
})

describe('REL-07 D3 恢复与未知结果', () => {
  it('原生失败后费用未知阻断续跑；重启后账本一致；对账并重新授权后才放行', async () => {
    const env = setup({
      prompt: async () => {
        throw new Error('simulated provider failure')
      }
    })
    const task = createLinkedTask(env, 'REL-07 失败续跑', {
      ...genericDocumentExecution([]),
      runtimeMode: 'native_session'
    })
    const result = await runTaskExecutor({
      store: env.store,
      guardrails: env.guardrails,
      dataDir: join(env.dir, 'data'),
      taskId: task.id,
      agentSessions: env.service
    })
    expect(result.run.status).toBe('failed')
    expect(result.run.errorMessage).toContain('simulated provider failure')

    const before = listRunCheckpoints(env.store, { taskId: task.id, scope: 'worker_workspace' })
    expect(before).toHaveLength(1)
    expect(before[0].status).toBe('waiting')
    expect(before[0].usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      toolCallsUsed: null,
      toolActions: null,
      costUsd: null,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      reportedUsage: null
    })
    const scopeBefore = listWorkerScopes(env.store, { taskId: task.id })[0]
    expect(scopeBefore.status).toBe('cancelled')
    expect(scopeBefore.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      toolActionsKnown: false,
      modelCallsAreHostRequests: true
    })

    // 模拟重启：关闭后从同一 SQLite 重新打开
    env.service.closeAll()
    env.store.close()
    env.store = new AdeStore(env.dbPath)

    const reopenedCheckpoints = listRunCheckpoints(env.store, {
      taskId: task.id,
      scope: 'worker_workspace'
    })
    expect(reopenedCheckpoints).toHaveLength(1)
    const checkpoint = reopenedCheckpoints[0]
    expect(checkpoint.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      toolCallsUsed: null,
      toolActions: null,
      costUsd: null,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown'
    })
    const scopeAfterReopen = listWorkerScopes(env.store, { taskId: task.id })[0]
    expect(scopeAfterReopen.usage).toMatchObject({
      modelCalls: 1,
      hostRequests: 1,
      costStatus: 'unknown',
      usageSource: 'host_request',
      usageCoverage: 'unknown',
      toolActionsKnown: false,
      modelCallsAreHostRequests: true
    })

    const nowMs = Date.now() + 60_000
    const costBlocked = evaluateRunCheckpointResume(checkpoint, {
      nowMs,
      newProgress: ['manual:receipt-1']
    })
    expect(costBlocked).toMatchObject({ allowed: false, code: 'COST_UNKNOWN' })

    // 对账确认费用后，原授权只有 1 次模型调用且已用尽：不能自动续跑
    const quotaBlocked = evaluateRunCheckpointResume(checkpoint, {
      nowMs,
      newProgress: ['manual:receipt-1'],
      reconciledCostUsd: 0.25
    })
    expect(quotaBlocked).toMatchObject({ allowed: false, code: 'QUOTA_EXHAUSTED' })

    // 重新授权（maxModelCalls=2）后放行，对账费用为 known
    const allowed = evaluateRunCheckpointResume(checkpoint, {
      nowMs,
      newProgress: ['manual:receipt-1'],
      reconciledCostUsd: 0.25,
      budget: { ...checkpoint.budget, maxModelCalls: 2 }
    })
    expect(allowed).toMatchObject({ allowed: true })
    if (allowed.allowed) {
      expect(allowed.usage.costUsd).toBe(0.25)
      expect(allowed.usage.costStatus).toBe('known')
      expect(allowed.remaining.modelCalls).toBe(1)
    }
  })

  it('新 Run 默认创建新的原生会话，不静默续接旧 Run 的原生会话', async () => {
    const env = setup()
    const task = createLinkedTask(env, 'REL-07 不默认续接')
    const workDir = join(env.dir, 'runs')
    mkdirSync(workDir, { recursive: true })
    const runA = env.store.createAgentRun({
      taskId: task.id,
      projectId: env.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      status: 'running'
    })
    const runB = env.store.createAgentRun({
      taskId: task.id,
      projectId: env.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      status: 'running'
    })
    const sessionA = await env.service.openForRun({
      runId: runA.id,
      inputVersion: 'v1',
      configurationFingerprint: 'cfg-1',
      workDir
    })
    const sessionB = await env.service.openForRun({
      runId: runB.id,
      inputVersion: 'v1',
      configurationFingerprint: 'cfg-1',
      workDir
    })
    expect(sessionB.id).not.toBe(sessionA.id)
    expect(env.store.getAgentSessionRunLink(runA.id)?.sessionId).toBe(sessionA.id)
    expect(env.store.getAgentSessionRunLink(runB.id)?.sessionId).toBe(sessionB.id)
    expect(env.store.getAgentSessionRunLink(runB.id)?.sessionId).not.toBe(sessionA.id)
  })
})
