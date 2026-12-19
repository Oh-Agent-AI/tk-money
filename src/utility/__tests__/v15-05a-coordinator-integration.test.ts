/**
 * V1.5-05A：真实委派端口注入 WorkflowRunCoordinator 的端到端回归（合并 05B 之后）。
 *
 * 03 夹具的模拟执行器注册表 + 真实端口（经真实 AgentSessionService、假驱动）+ 真实归属 Task
 * + 宿主数据库里的运行关联（05B）。协调器把 agent 步骤经端口委派：验证产物交接、回执执行引用、
 * 协调器交给端口的键 / 归属 Task / 取消信号、端口调用前拒绝时意图当场结清、取消信号到达端口。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { listProductionReservations, releaseReservation, setProductionBudget } from '../db/actual-costs'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { listWorkflowRuns } from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import {
  WorkflowAgentDelegationPort,
  type DelegationAgentSessions
} from '../executor/workflow-agent-delegation'
import type { AdeExecutionPort, AgentDelegationRequest } from '../workflow/ade-execution-port'
import { DelegationRefusedError } from '../workflow/ade-execution-port'
import { AuthorityDeniedError, AuthorityGrant } from '../workflow/authority'
import { RequestConflictError, WorkflowRunCoordinator } from '../workflow/run'
import { ReceiptStore } from '../workflow/receipts'
import { createFixtureRegistry } from './helpers/workflow-kit-fixture'
import { planAndConfirm, RUN_DEFAULTS } from './helpers/workflow-run-fixture'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type FakeReply = (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>

const defaultReply: FakeReply = () => ({ stopReason: 'end_turn', text: '{"report":"端到端摘要"}' })

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: FakeReply
  ) {}

  get sessionId(): string {
    return `native-e2e-${FakeDriver.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  static sequence = 0

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    return await this.reply(text, options)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Fixture {
  readonly store: AdeStore
  readonly service: AgentSessionService
  readonly port: WorkflowAgentDelegationPort
  readonly drivers: FakeDriver[]
  readonly receiptStore: ReceiptStore
  readonly projectId: string
  readonly taskId: string
  readonly dataDir: string
  readonly dispose: () => void
}

function setup(reply: FakeReply = defaultReply): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05a-e2e-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, reply)
      drivers.push(driver)
      return driver
    }
  })
  const port = new WorkflowAgentDelegationPort(store, service, dir)
  const project = store.createProject({ name: '委派端到端测试', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '图运行的归属 Task',
    description: '协调器经真实端口委派一次 agent 节点。',
    agentRole: 'research'
  })
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  }
  return {
    store, service, port, drivers, receiptStore: new ReceiptStore(), projectId: project.id, taskId: task.id, dataDir: dir, dispose
  }
}

function seedVerified(fx: Fixture, runtimeId: string): void {
  const fingerprint = fx.service.sessionAdapterFingerprint(runtimeId)
  if (!fingerprint) throw new Error(`${runtimeId} 不是会话驱动`)
  recordRuntimeAdapterObservation(fx.store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt: new Date().toISOString(),
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
}

function confirmFreeCodex(fx: Fixture): void {
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
  seedVerified(fx, 'cli_codex')
}

/** 只含一个 agent 步骤的最小 Kit：能力是端口唯一支撑的 agent_session_execution。 */
function delegationKit(): WorkflowKit {
  return {
    id: 'delegation-e2e',
    version: '0.1.0',
    inputs: {},
    steps: [
      {
        id: 'delegate',
        type: 'agent',
        in: {},
        goal: '读输入并返回一句只读摘要',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { report: 'string' }
      }
    ],
    outputs: { answer: 'delegate.report' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

interface Assembled {
  readonly coordinator: WorkflowRunCoordinator
  readonly grant: AuthorityGrant
  readonly start: (requestId: string) => ReturnType<WorkflowRunCoordinator['startRun']>
  /** 在同一个项目里另建一个 Task 作为归属，返回它的 id。 */
  readonly newTask: () => string
  /** 用给定的归属 Task 启动，Kit、清单与确认快照与 start 相同。 */
  readonly startFor: (taskId: string, requestId: string) => ReturnType<WorkflowRunCoordinator['startRun']>
}

/** 用给定的端口装配协调器：运行关联落宿主库（05B 起 store 必填），归属 Task 传真实的那个。 */
function assemble(
  fx: Fixture,
  port: AdeExecutionPort = fx.port,
  grant: AuthorityGrant = new AuthorityGrant(fx.projectId, {
    executors: ['shot.plan@1.0.0'],
    capabilities: ['agent_session_execution']
  })
): Assembled {
  const registry = createFixtureRegistry({}).registry
  const kit = delegationKit()
  const items = [{ itemId: 'only', input: {} }]
  const { confirmed } = planAndConfirm(registry, kit, items)
  const coordinator = new WorkflowRunCoordinator({
    registry,
    grant,
    port,
    store: fx.store,
    receiptStore: fx.receiptStore
  })
  const startFor = (taskId: string, requestId: string) =>
    coordinator.startRun({
      projectId: fx.projectId,
      requestId,
      taskId,
      kit,
      confirmed,
      items,
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal
    })
  return {
    coordinator,
    grant,
    start: (requestId) => startFor(fx.taskId, requestId),
    newTask: () =>
      fx.store.createTask({
        projectId: fx.projectId,
        taskType: 'research',
        title: '另一个归属 Task',
        description: '同一个项目里的另一个 Task。',
        agentRole: 'research'
      }).id,
    startFor
  }
}

describe('V1.5-05 · 真实端口注入 WorkflowRunCoordinator（端到端）', () => {
  it('一个 agent 节点经真实端口执行完成：键、归属 Task 与取消信号都来自协调器，产物与回执可追溯', async () => {
    const fx = setup()
    try {
      confirmFreeCodex(fx)
      // 端口在 startRun 返回之后的微任务里才被调用：用一个记录请求的包装端口，
      // 拿到协调器真正交给端口的请求
      const seen: AgentDelegationRequest[] = []
      const recording: AdeExecutionPort = {
        executeAgent: (request) => {
          seen.push(request)
          return fx.port.executeAgent(request)
        }
      }
      const { coordinator, start } = assemble(fx, recording)
      const assoc = start('req-e2e-1')
      expect(assoc.taskId).toBe(fx.taskId)
      await coordinator.waitUntilQuiescent(assoc.runId)

      const status = coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('succeeded')
      expect(status.items[0]!.state).toBe('completed')
      expect(status.items[0]!.outputs).toEqual({ answer: '端到端摘要' })
      // 回执引用 → operationKey → 回执里保存执行引用（agent run id）与端口带出的费用可知性
      const receiptKey = status.items[0]!.receiptRefs?.['delegate']
      const receipt = fx.receiptStore.lookup(receiptKey!)
      expect(receipt.status).toBe('recorded')
      expect(receipt.status === 'recorded' ? receipt.receipt.executionRef : undefined).toBeTruthy()
      expect(receipt.status === 'recorded' ? receipt.receipt.costUnknown : undefined).toBe(true)
      const run = fx.store.getAgentRun(
        receipt.status === 'recorded' ? receipt.receipt.executionRef! : ''
      )
      expect(run?.status).toBe('succeeded')
      expect(run?.runtimeId).toBe('cli_codex')
      expect(run?.taskId).toBe(fx.taskId)
      // 协调器交给端口的键就是回执的键：端口的费用预占与这里的回执是同一笔逻辑操作，可以互查
      expect(seen).toHaveLength(1)
      expect(seen[0]!.taskId).toBe(fx.taskId)
      expect(seen[0]!.operationKey).toBe(receiptKey)
      expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
      expect(seen[0]!.signal?.aborted).toBe(false)
      // 运行关联落在宿主库，归属的就是这个真实 Task
      expect(fx.store.getWorkflowRun(assoc.runId)?.taskId).toBe(fx.taskId)
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls[0]!.text).toContain('读输入并返回一句只读摘要')
    } finally {
      fx.dispose()
    }
  })

  it('端口在调用发出之前拒绝：条目失败并带上拒绝码，那笔意图当场结清，不留待对账', async () => {
    const fx = setup()
    try {
      confirmFreeCodex(fx)
      const { coordinator, start } = assemble(fx)
      const assoc = start('req-e2e-2')
      // startRun 返回后、图的微任务真正调用端口之前同步撤销授权：端口在调用发出之前拒绝
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await coordinator.waitUntilQuiescent(assoc.runId)

      const status = coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('failed')
      expect(status.items[0]!.state).toBe('failed')
      expect(status.items[0]!.error).toContain('[COST_AUTHORIZATION_REVOKED]')
      // 外部什么都没发生：这笔意图有了结论，不再占着费用风险
      const intents = fx.receiptStore.listIntents().filter((intent) => intent.runId === assoc.runId)
      expect(intents).toHaveLength(1)
      expect(fx.receiptStore.lookup(intents[0]!.operationKey).status).toBe('not_executed')
      expect(status.items[0]!.unresolvedCalls).toEqual([])
      // 端口侧没有开会话、没有留运行
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('调用前被拒的委派在授权恢复后可以重试：同一笔逻辑操作，结清过的意图重新登记', async () => {
    const fx = setup()
    try {
      confirmFreeCodex(fx)
      const { coordinator, start } = assemble(fx)
      const assoc = start('req-e2e-4')
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await coordinator.waitUntilQuiescent(assoc.runId)
      expect(coordinator.status(assoc.runId).batchStatus).toBe('failed')

      // 授权恢复后人工重试：未执行只说明可以重发，重发沿用同一个键
      confirmFreeCodex(fx)
      coordinator.retryItem(assoc.runId, 'only')
      await coordinator.waitUntilQuiescent(assoc.runId)
      const status = coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('succeeded')
      expect(status.items[0]!.state).toBe('completed')
      expect(fx.receiptStore.lookup(status.items[0]!.receiptRefs!['delegate']!).status).toBe('recorded')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('取消信号经协调器到达真实端口：在途委派被停，意图保持待对账，没有新的委派', async () => {
    // 用对象持有释放函数：闭包里的赋值不参与 TS 的控制流收窄
    const release: { fn: (() => void) | null } = { fn: null }
    const fx = setup(
      () =>
        new Promise<AgentPromptResult>((resolve) => {
          // 假驱动不响应取消信号：模拟停止无法确认结算的在途回合
          release.fn = () => resolve({ stopReason: 'end_turn', text: '{"report":"迟到的回执"}' })
        })
    )
    try {
      confirmFreeCodex(fx)
      const { coordinator, start } = assemble(fx)
      const assoc = start('req-e2e-3')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      expect(coordinator.status(assoc.runId).batchStatus).toBe('running')

      coordinator.cancelRun(assoc.runId)
      // 取消信号到了端口：端口去取 REL-10 的停止处置，在途回合未结算 → 停止阻断落在委派运行上
      const until = Date.now() + 5_000
      while (!fx.store.listAgentRuns(fx.taskId)[0]?.stopBlockedReason && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(fx.store.listAgentRuns(fx.taskId)[0]?.stopBlockedReason).toBeTruthy()
      // 调用还在途：批次是 cancelling，不是 cancelled
      expect(coordinator.status(assoc.runId).batchStatus).toBe('cancelling')

      release.fn?.()
      await coordinator.waitUntilQuiescent(assoc.runId)
      const status = coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('cancelled')
      expect(status.items[0]!.state).toBe('cancelled')
      // 调用已经发出、没有正常收尾：意图保持待对账，费用风险不被掩盖
      expect(status.items[0]!.unresolvedCalls).toHaveLength(1)
      expect(fx.receiptStore.lookup(status.items[0]!.unresolvedCalls![0]!).status).toBe('intent_only')
      // 整个生命周期只有这一笔委派；运行行没有被虚报为成功
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
      expect(fx.store.listAgentRuns(fx.taskId)[0]?.status).not.toBe('succeeded')
    } finally {
      release.fn?.()
      fx.dispose()
    }
  })

  it('端口带出的费用可知性写进回执：未知保持未知，已知如实记录', async () => {
    const fx = setup()
    try {
      // 不经真实端口的模拟端口：只核对协调器怎样把 usage 写进回执
      const known: AdeExecutionPort = {
        executeAgent: () => ({
          executionRef: 'delegated-known',
          output: { report: '已知费用' },
          usage: { costStatus: 'known', costUsd: 0.02, model: 'fake-model' }
        })
      }
      const { coordinator, start } = assemble(fx, known)
      const assoc = start('req-e2e-5')
      await coordinator.waitUntilQuiescent(assoc.runId)
      const knownKey = coordinator.status(assoc.runId).items[0]!.receiptRefs!['delegate']!
      const knownReceipt = fx.receiptStore.lookup(knownKey)
      expect(knownReceipt.status).toBe('recorded')
      expect(knownReceipt.status === 'recorded' ? knownReceipt.receipt.costUnknown : undefined).toBe(false)
      expect(knownReceipt.status === 'recorded' ? knownReceipt.receipt.usage : undefined).toEqual({
        costStatus: 'known',
        costUsd: 0.02,
        model: 'fake-model'
      })
      // 未知的用量不记成 0：costStatus 仍是 unknown，costUsd 是 null
      const unknown: AdeExecutionPort = {
        executeAgent: () => ({
          executionRef: 'delegated-unknown',
          output: { report: '未知费用' },
          usage: { costStatus: 'unknown', costUsd: null }
        })
      }
      const second = assemble(fx, unknown)
      const assoc2 = second.start('req-e2e-6')
      await second.coordinator.waitUntilQuiescent(assoc2.runId)
      const unknownKey = second.coordinator.status(assoc2.runId).items[0]!.receiptRefs!['delegate']!
      const unknownReceipt = fx.receiptStore.lookup(unknownKey)
      expect(unknownReceipt.status === 'recorded' ? unknownReceipt.receipt.costUnknown : undefined).toBe(true)
      expect(unknownReceipt.status === 'recorded' ? unknownReceipt.receipt.usage : undefined).toEqual({
        costStatus: 'unknown',
        costUsd: null
      })
    } finally {
      fx.dispose()
    }
  })
})

/** 真实会话服务外面套一层：在「会话已经打开、还没返回给端口」这一刻执行 duringOpen，模拟握手那几秒里世界变了。 */
function withHandshakeHook(fx: Fixture, duringOpen: () => void): DelegationAgentSessions {
  const service = fx.service
  return {
    openForRun: async (input) => {
      const session = await service.openForRun(input)
      duringOpen()
      return session
    },
    send: (id, text, options) => service.send(id, text, options),
    cancelRun: (id) => service.cancelRun(id),
    stopRun: (id, options) => service.stopRun(id, options),
    sessionAdapterFingerprint: (id) => service.sessionAdapterFingerprint(id),
    close: (id) => service.close(id)
  }
}

/** 真实的授权清单只能撤销、不能恢复；这一份可以恢复，用来核对「授权恢复之后可以重试」。 */
class SwitchableGrant extends AuthorityGrant {
  private readonly switchedOff = new Set<string>()

  constructor(projectId: string) {
    super(projectId, { executors: [], capabilities: ['agent_session_execution'] })
  }

  switchOff(capability: string): void {
    this.switchedOff.add(capability)
  }

  switchOn(capability: string): void {
    this.switchedOff.delete(capability)
  }

  override allowsCapability(name: string) {
    return this.switchedOff.has(name)
      ? {
          allowed: false,
          denial: new AuthorityDeniedError('AUTHORITY_REVOKED', name, `[AUTHORITY_REVOKED] 能力「${name}」的授权已被撤销`)
        }
      : super.allowsCapability(name)
  }
}

describe('V1.5-05 · 复审修正 WF-10 / WF-12（协调器 + 真实端口）', () => {
  it('WF-10：打开会话的握手期间能力授权被撤销——提示词不发出，条目因撤权失败，意图已了结；授权恢复后重试只发一次', async () => {
    const fx = setup()
    try {
      confirmFreeCodex(fx)
      const grant = new SwitchableGrant(fx.projectId)
      let onOpened: () => void = () => undefined
      const port = new WorkflowAgentDelegationPort(fx.store, withHandshakeHook(fx, () => onOpened()), fx.dataDir)
      const assembled = assemble(fx, port, grant)
      // 握手那几秒里，这一步的能力授权被撤销：协调器进入端口之前的那次核对已经过了
      onOpened = () => grant.switchOff('agent_session_execution')

      const assoc = assembled.start('wf10-revoked-during-handshake')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      const item = assembled.coordinator.status(assoc.runId).items[0]!
      expect(item.state).toBe('failed')
      expect(item.error).toContain('[AUTHORITY_REVOKED]')
      // 提示词没有发出，会话已关，这笔调用按「调用发出之前被拒」当场了结
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(item.unresolvedCalls).toEqual([])
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // 授权恢复：重试走完整流程，提示词只发一次
      onOpened = () => undefined
      grant.switchOn('agent_session_execution')
      assembled.coordinator.retryItem(assoc.runId, 'only')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      expect(assembled.coordinator.status(assoc.runId).items[0]!.state).toBe('completed')
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-12：同一个项目里两个不同的 Task 用同一个 requestId 和相同内容——返回 REQUEST_CONFLICT，第二个 Task 不被关联到别人的运行', async () => {
    const fx = setup()
    try {
      confirmFreeCodex(fx)
      const assembled = assemble(fx)
      const first = assembled.start('same-request-id')
      await assembled.coordinator.waitUntilQuiescent(first.runId)
      expect(assembled.coordinator.status(first.runId).batchStatus).toBe('succeeded')

      // 另一个 Task（比如另一个投放任务）用同一份 Kit、同样的输入和同一个 requestId
      const otherTaskId = assembled.newTask()
      let caught: unknown = null
      try {
        assembled.startFor(otherTaskId, 'same-request-id')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(RequestConflictError)
      expect((caught as RequestConflictError).code).toBe('REQUEST_CONFLICT')
      expect((caught as Error).message).toContain('换一个新的 requestId')
      // 没有新登记运行；第二个 Task 名下没有任何运行，更不会被关联到第一个 Task 的运行上
      expect(listWorkflowRuns(fx.store, { projectId: fx.projectId })).toHaveLength(1)
      expect(listWorkflowRuns(fx.store, { taskId: otherTaskId })).toHaveLength(0)
      expect(listWorkflowRuns(fx.store, { taskId: fx.taskId }).map((run) => run.id)).toEqual([first.runId])
      // 换一个新的 requestId 照常启动
      const distinct = assembled.startFor(otherTaskId, 'same-request-id-task-b')
      expect(distinct.taskId).toBe(otherTaskId)
      await assembled.coordinator.waitUntilQuiescent(distinct.runId)
      expect(assembled.coordinator.status(distinct.runId).batchStatus).toBe('succeeded')

      // 重启后的新实例（内存里没有那次运行，只有库里的行）：同一个 Task 原样重发仍然拿回原运行，
      // 另一个 Task 用同一个 requestId 照样报冲突——裁决在库里，比的是落库的那份摘要
      const restarted = assemble(fx)
      const again = restarted.start('same-request-id')
      expect(again.status).toBe('deduplicated')
      expect(again.runId).toBe(first.runId)
      const thirdTaskId = restarted.newTask()
      let caughtOnRestart: unknown = null
      try {
        restarted.startFor(thirdTaskId, 'same-request-id')
      } catch (error) {
        caughtOnRestart = error
      }
      expect(caughtOnRestart).toBeInstanceOf(RequestConflictError)
      expect(listWorkflowRuns(fx.store, { taskId: thirdTaskId })).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })
})

/** 按量付费授权（单次上限 $1、额外支出上限 $5）加生产预算；Codex 的验证记录一并登记。 */
function confirmPayAsYouGoCodex(fx: Fixture): void {
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'pay_as_you_go',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 5,
    perCallCapUsd: 1,
    perCallCapEvidenceRef: 'evidence:test'
  })
  setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
  seedVerified(fx, 'cli_codex')
}

const reservationStatuses = (fx: Fixture): string[] =>
  listProductionReservations(fx.store, fx.projectId).map((entry) => entry.status).sort()

/** 握手这一刻端口刚做的那笔在途预占：项目里应当正好只有这一笔。 */
function heldReservation(fx: Fixture) {
  const held = listProductionReservations(fx.store, fx.projectId).filter((entry) => entry.status === 'reserved')
  if (held.length !== 1) throw new Error(`夹具：应当正好有一笔在途预占，实际 ${held.length} 笔`)
  return held[0]!
}

/** 第六轮复审修正 WF-13 / WF-14：握手期间归属 Task 或预占变了，协调器这边看到的是什么。 */
describe('V1.5-05 · 复审修正 WF-13 / WF-14（协调器 + 真实端口）', () => {
  it('WF-13：握手期间归属 Task 被取消——条目以 TASK_NOT_DISPATCHABLE 失败、意图当场了结、预占释放；Task 重新打开后重试只发一次', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGoCodex(fx)
      let cancelOnOpen = true
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          if (cancelOnOpen) fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'cancelled', actor: 'user' })
        }),
        fx.dataDir
      )
      const assembled = assemble(fx, port)
      const assoc = assembled.start('wf13-task-cancelled-during-handshake')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      const status = assembled.coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('failed')
      expect(status.items[0]!.state).toBe('failed')
      expect(status.items[0]!.error).toContain('[TASK_NOT_DISPATCHABLE]')
      // 调用发出之前被拒：这笔意图当场了结；提示词没有发出，预占释放
      expect(status.items[0]!.unresolvedCalls).toEqual([])
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(reservationStatuses(fx)).toEqual(['released'])
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // Task 还是取消状态：重试在打开会话之前就被拒，不开新会话
      cancelOnOpen = false
      assembled.coordinator.retryItem(assoc.runId, 'only')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      expect(assembled.coordinator.status(assoc.runId).items[0]!.state).toBe('failed')
      expect(fx.drivers).toHaveLength(1)

      // 人工把 Task 重新打开：重试完成，重新预占，提示词只发一次
      fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'todo', actor: 'user' })
      assembled.coordinator.retryItem(assoc.runId, 'only')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      expect(assembled.coordinator.status(assoc.runId).batchStatus).toBe('succeeded')
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
      expect(reservationStatuses(fx)).toEqual(['released', 'reserved'])
    } finally {
      fx.dispose()
    }
  })

  it('WF-14：握手期间按量付费的预占被人工释放——条目以 COST_RESERVATION_LOST 失败，不产生凭证；重试重新预占、只发一次', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGoCodex(fx)
      let releaseOnOpen = true
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          if (releaseOnOpen) releaseReservation(fx.store, heldReservation(fx).id, '费用管理里人工释放', 'user')
        }),
        fx.dataDir
      )
      const assembled = assemble(fx, port)
      const assoc = assembled.start('wf14-reservation-released-during-handshake')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      const status = assembled.coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('failed')
      expect(status.items[0]!.error).toContain('[COST_RESERVATION_LOST]')
      expect(status.items[0]!.unresolvedCalls).toEqual([])
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      // 这笔预占停在已释放：没有绑上金额未知的凭证、回到待对账
      expect(
        listProductionReservations(fx.store, fx.projectId).map((entry) => [entry.status, entry.receiptId])
      ).toEqual([['released', null]])

      releaseOnOpen = false
      assembled.coordinator.retryItem(assoc.runId, 'only')
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      expect(assembled.coordinator.status(assoc.runId).batchStatus).toBe('succeeded')
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
      expect(reservationStatuses(fx)).toEqual(['released', 'reserved'])
    } finally {
      fx.dispose()
    }
  })
})

/**
 * 第七轮复审修正 WF-16：协调器这边看到的「同一业务键已有在途预占」。
 * retryItem 不看条目上结果未明的调用：在途的那笔被打断、预占留着待对账时，重试同一个步骤会走到端口，
 * 护栏复用那笔预占——端口必须在打开会话之前拒绝，并且不动那笔预占。
 */
describe('V1.5-05 · 复审修正 WF-16（协调器 + 真实端口）', () => {
  it('调用在途时同一步骤又派了一次：第二次以 COST_RESERVATION_IN_USE 被拒、意图当场了结，在途那笔的预占不动', async () => {
    // 用对象持有结束函数：闭包里的赋值不参与 TS 的控制流收窄
    const endTurn: { fn: (() => void) | null } = { fn: null }
    const fx = setup(
      () =>
        new Promise<AgentPromptResult>((resolve) => {
          endTurn.fn = () => resolve({ stopReason: 'end_turn', text: '{"report":"在途的那一笔"}' })
        })
    )
    try {
      confirmPayAsYouGoCodex(fx)
      const assembled = assemble(fx)
      const assoc = assembled.start('wf16-same-operation-key-twice')
      // 第一个委派在途：提示词已发出，结果还没回来
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      const held = listProductionReservations(fx.store, fx.projectId)[0]!
      expect(held.status).toBe('reserved')

      // 同一个步骤、同一个操作键，经同一个端口再派一次（协调器生成的键与第一次相同）
      const first = assembled.coordinator.status(assoc.runId).items[0]!
      const key = first.receiptRefs?.['delegate'] ?? first.unresolvedCalls?.[0]
      expect(key).toBeTruthy()
      let caught: unknown = null
      try {
        await fx.port.executeAgent({
          projectId: fx.projectId,
          taskId: fx.taskId,
          workflowRunId: assoc.runId,
          itemId: 'only',
          nodeId: 'only',
          goal: '读输入并返回只读摘要',
          requires: ['agent_session_execution'],
          skills: [],
          acceptance: [],
          inputs: {},
          outputs: { report: 'string' },
          revision: 1,
          operationKey: key,
          runtime: 'cli_codex'
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_RESERVATION_IN_USE')
      // 没有第二个会话，在途那笔的预占原样不动
      expect(fx.drivers).toHaveLength(1)
      expect(
        listProductionReservations(fx.store, fx.projectId).map((entry) => [entry.id, entry.status, entry.runId])
      ).toEqual([[held.id, 'reserved', held.runId]])

      // 在途的那一笔照常完成：整条运行只发生一次真实调用
      endTurn.fn?.()
      await assembled.coordinator.waitUntilQuiescent(assoc.runId)
      expect(assembled.coordinator.status(assoc.runId).batchStatus).toBe('succeeded')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
    } finally {
      endTurn.fn?.()
      fx.dispose()
    }
  })
})
