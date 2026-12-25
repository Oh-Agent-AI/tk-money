/**
 * REL-10 停止与资源释放边界回归：
 * - 停止请求不等于停止成功；
 * - 停止成功但 inFlight 未结算不得当作安全释放；
 * - 停止未知时阻断重新派工与资源转交（含过期接管）；
 * - 重启后从持久化状态仍能拦住未确认停止的 Run；
 * - 人工显式对账后才释放租约。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { classifyAgentRunStop, isConfirmedStop, mustHoldResourcesForRunStop } from '../agent-session/stop-result'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentStopResult } from '../agent-session/stop-result'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import {
  listStopBlockedWorkerLeases,
  listWorkerResourceLeases,
  listWorkerScopes
} from '../db/worker-collaboration'
import { reconcileStopBlockedExecutorCollaboration } from '../db/worker-collaboration-wiring'
import { cancelTaskRun, runTaskExecutor, stopTaskRun } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import type { StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '停止未确认时不得转交账号资源。' },
    intent: { summary: '验证停止与资源释放边界', expectedOutcome: '资源在核实前保持阻断' },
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

function textRunner(body: string): typeof import('../runtime/cli-runner').runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({ summary: '已完成交付', body })
    return {
      data,
      rawOutput: body,
      modelUsed: 'fake-model',
      durationMs: 1
    } as StructuredCliResult<typeof data>
  }
}

interface DeferredPrompt {
  reject: (error: Error) => void
  resolve: (value: AgentPromptResult) => void
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: {
      closeSession?: () => Promise<AgentStopResult>
      prompt?: (context: { options: AgentPromptOptions; deferred: DeferredPrompt }) => Promise<AgentPromptResult>
    }
  ) {
    if (behavior.closeSession) this.closeSession = async () => behavior.closeSession!()
  }

  get sessionId(): string {
    return 'rel10-native-session'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'native-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    void emit
    if (this.behavior.prompt) {
      let resolve!: (value: AgentPromptResult) => void
      let reject!: (error: Error) => void
      const promise = new Promise<AgentPromptResult>((res, rej) => {
        resolve = res
        reject = rej
      })
      Promise.resolve(this.behavior.prompt({ options, deferred: { resolve, reject } })).then(
        resolve,
        reject
      )
      return await promise
    }
    return { stopReason: 'end_turn', text: '{}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function setup(options: {
  closeSession?: () => Promise<AgentStopResult>
  prompt?: (context: { options: AgentPromptOptions; deferred: DeferredPrompt }) => Promise<AgentPromptResult>
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-rel10-stop-boundary-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  seedVerifiedSessionObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, options)
      drivers.push(driver)
      return driver
    }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: 'REL-10 停止边界项目', category: 'SaaS' }).id
  const created = createWorkOrderProposal(store, { projectId, content: orderContent('REL-10 工单') })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'rel10-confirm'
  })
  const orderId = created.order.id
  const accountId = store.createAccountTrack({
    projectId,
    name: 'REL-10 账号',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling'
  }).id

  const createLinkedTask = (title: string, overrides: Partial<CreateTaskInput> = {}) => {
    const task = store.createTask({
      projectId,
      title,
      agentRole: 'coordinator',
      taskType: 'general',
      execution: genericDocumentExecution(),
      accountTrackId: accountId,
      ...overrides
    })
    linkTask(store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['report'] })
    return store.getTask(task.id)!
  }

  const dispose = (): void => {
    try {
      service.closeAll()
    } catch {
      // ignore
    }
    try {
      store.close()
    } catch {
      // ignore
    }
  }

  return { dir, dbPath, store, guardrails, service, drivers, projectId, orderId, accountId, createLinkedTask, dispose }
}

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是交付 / 停止 / 账本机制本身（桩驱动没有实现探测协议），显式 off 恢复改动前路径，
// 验证记录沿用夹具里手工种下的那条。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('REL-10 停止结果分类', () => {
  it('只有已确认停止/可靠隔离才可安全释放，停止未知与在途未结算都必须阻断', () => {
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'local_close',
      descendants: 'not_verified',
      inFlight: 'settled'
    })).toBe('confirmed')
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'process',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: true,
      inFlight: 'settled'
    })).toBe('isolated')
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'root_turn',
      confirmed: true,
      mechanism: 'turn_cancel',
      descendants: 'not_verified',
      inFlight: 'settled'
    })).toBe('unconfirmed')
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'not_verified',
      inFlight: 'settled'
    })).toBe('unconfirmed')
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'process',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: false,
      inFlight: 'settled'
    })).toBe('unconfirmed')
    expect(classifyAgentRunStop({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      inFlight: 'pending'
    })).toBe('in_flight')
    expect(isConfirmedStop({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      inFlight: 'pending'
    })).toBe(false)
    expect(mustHoldResourcesForRunStop({
      outcome: 'timeout',
      scope: 'session',
      confirmed: false,
      mechanism: 'session_close',
      descendants: 'unknown',
      inFlight: 'pending'
    })).toBe(true)
  })
})

describe('REL-10 停止与资源释放边界（执行器 + 持久化）', () => {
  it('停止未确认：不释放/转交租约、不重新派工；应用重启后仍阻断，人工对账后才释放', async () => {
    const fx = setup({
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown',
        processExited: false,
        detail: 'session/close timed out waiting for peer'
      }),
      prompt: async ({ options }) => {
        return await new Promise<AgentPromptResult>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(createAbortError('cancelled')), { once: true })
        })
      }
    })
    try {
      let clock = Date.parse('2026-12-18T01:00:00.000Z')
      const collaboration = { leaseTtlMs: 60_000, nowMs: () => clock }
      const taskA = fx.createLinkedTask('停止未确认任务 A', {
        execution: { ...genericDocumentExecution(), runtimeMode: 'native_session' }
      })
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: taskA.id,
        agentSessions: fx.service,
        collaboration
      })
      await waitFor(() => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1)
      const running = fx.store.listAgentRuns(taskA.id).find((run) => run.status === 'running')!
      const stopOutcome = await stopTaskRun(fx.store, running.id, {
        agentSessions: fx.service,
        timeoutMs: 100
      })
      expect(stopOutcome.stop).toMatchObject({ outcome: 'timeout', confirmed: false, stage: 'unknown' })
      const result = await pending
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('停止未确认（timeout）')
      expect(result.task.status).toBe('needs_you')
      expect(result.task.blockedReason ?? '').toContain('停止未确认')

      // 停止未确认：WorkerScope 保持 active，held 租约带释放阻断；不释放、不转交
      const scopeA = listWorkerScopes(fx.store, { taskId: taskA.id, status: 'active' })[0]
      expect(scopeA).toBeTruthy()
      expect(scopeA.closedAt).toBeNull()
      const leaseA = listWorkerResourceLeases(fx.store, { scopeId: scopeA.id, status: 'held' })[0]
      expect(leaseA).toBeTruthy()
      expect(leaseA.resourceKind).toBe('account')
      expect(leaseA.resourceKey).toBe(fx.accountId)
      expect(leaseA.releaseBlockedReason ?? '').toContain('停止未确认')
      expect(listStopBlockedWorkerLeases(fx.store, { taskId: taskA.id })).toHaveLength(1)

      // 同一任务不得重新派工
      await expect(runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: taskA.id,
        agentSessions: fx.service,
        collaboration
      })).rejects.toThrow(/阻断重新派工/)
      expect(fx.store.listAgentRuns(taskA.id)).toHaveLength(1)

      // 其它 Worker 即使等到原租约 TTL 过期也不能接管账号资源，也不调用模型
      clock += 120_000
      const taskB = fx.createLinkedTask('接管任务 B')
      let bModelCalls = 0
      const resultB = await runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: taskB.id,
        collaboration,
        cliRunnerOverride: (async () => {
          bModelCalls += 1
          throw new Error('blocked worker must not call the model')
        }) as never
      })
      expect(bModelCalls).toBe(0)
      expect(resultB.run.status).toBe('failed')
      expect(resultB.run.errorMessage ?? '').toContain('WORKER_LEASE_BUSY')
      expect(resultB.run.errorMessage ?? '').toContain('阻断释放')
      expect(resultB.task.status).toBe('needs_you')
      expect(listWorkerResourceLeases(fx.store, { scopeId: scopeA.id, status: 'held' })).toHaveLength(1)
      expect(listWorkerResourceLeases(fx.store, { resourceKey: fx.accountId, status: 'held' })).toHaveLength(1)

      // 模拟应用重启：关闭进程内服务与数据库，重新打开持久化库
      fx.dispose()
      const reopenedStore = new AdeStore(fx.dbPath)
      try {
        const reopenedTaskA = reopenedStore.getTask(taskA.id)!
        expect(reopenedTaskA.status).toBe('needs_you')
        expect(reopenedTaskA.blockedReason ?? '').toContain('停止未确认')
        const persistedScopes = listWorkerScopes(reopenedStore, { taskId: taskA.id, status: 'active' })
        expect(persistedScopes).toHaveLength(1)
        expect(listStopBlockedWorkerLeases(reopenedStore, { taskId: taskA.id })).toHaveLength(1)
        const reopenedGuardrails = new GuardrailEngine(reopenedStore, getToolSpec)
        // 重启后内存里的 stopBlockedSessions/服务实例都已丢失，仍必须拦截重新派工
        await expect(runTaskExecutor({
          store: reopenedStore,
          guardrails: reopenedGuardrails,
          dataDir: fx.dir,
          taskId: taskA.id,
          collaboration: { ...collaboration, nowMs: () => clock }
        })).rejects.toThrow(/阻断重新派工/)
        // 重启后另一个 Worker 仍无法接管该账号租赁（TTL 已过也不行）
        let reopenedBCalls = 0
        const reopenedB = await runTaskExecutor({
          store: reopenedStore,
          guardrails: reopenedGuardrails,
          dataDir: fx.dir,
          taskId: taskB.id,
          collaboration: { ...collaboration, nowMs: () => clock },
          cliRunnerOverride: (async () => {
            reopenedBCalls += 1
            throw new Error('restart must not release blocked lease')
          }) as never
        })
        expect(reopenedBCalls).toBe(0)
        expect(reopenedB.run.status).toBe('failed')
        expect(reopenedB.run.errorMessage ?? '').toContain('WORKER_LEASE_BUSY')
        // 普通关闭 scope 会被拒绝，必须人工显式对账
        expect(listWorkerResourceLeases(reopenedStore, { scopeId: scopeA.id, status: 'held' })).toHaveLength(1)
        const reconciled = reconcileStopBlockedExecutorCollaboration(reopenedStore, {
          scopeId: scopeA.id,
          actor: 'ceo',
          reason: '人工核实该 Run 已停止，允许释放账号租约',
          nowMs: clock
        })
        expect(reconciled.status).toBe('cancelled')
        expect(reconciled.closedAt).not.toBeNull()
        expect(listWorkerResourceLeases(reopenedStore, { scopeId: scopeA.id, status: 'held' })).toEqual([])
        expect(listWorkerResourceLeases(reopenedStore, { resourceKey: fx.accountId })[0].status).toBe('released')
        // 人工对账同时解除任务的停止阻断标记；此前该任务因 blockedReason 被持久化守卫拦截
        expect(reopenedStore.getTask(taskA.id)?.blockedReason).toBeNull()
        // 对账后其它 Worker 可以正常领取并执行
        const nextB = await runTaskExecutor({
          store: reopenedStore,
          guardrails: reopenedGuardrails,
          dataDir: fx.dir,
          taskId: taskB.id,
          collaboration: { ...collaboration, nowMs: () => clock },
          cliRunnerOverride: textRunner('B 对账后的交付')
        })
        expect(nextB.run.status, nextB.run.errorMessage ?? undefined).toBe('succeeded')
        expect(nextB.task.status).toBe('review')
      } finally {
        reopenedStore.close()
      }
    } finally {
      fx.dispose()
    }
  }, 30_000)

  it('停止已确认但 inFlight 未结算：按停止未结算阻断资源与重新派工，不当作安全释放', async () => {
    const closedSession: AgentStopResult = {
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      processExited: true
    }
    let deferred!: DeferredPrompt
    const fx = setup({
      closeSession: async () => closedSession,
      prompt: async ({ deferred: d }) => {
        deferred = d
        return await new Promise<AgentPromptResult>(() => undefined)
      }
    })
    try {
      const task = fx.createLinkedTask('在途未结算任务', {
        execution: { ...genericDocumentExecution(), runtimeMode: 'native_session' }
      })
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        agentSessions: fx.service
      })
      await waitFor(() => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1)
      const running = fx.store.listAgentRuns(task.id).find((run) => run.status === 'running')!
      const stop = await fx.service.stopRun(running.id, { timeoutMs: 100, settleTimeoutMs: 80 })
      expect(stop).toMatchObject({
        outcome: 'stopped',
        confirmed: true,
        mechanism: 'session_close',
        descendants: 'released',
        inFlight: 'pending'
      })
      expect(isConfirmedStop(stop)).toBe(false)
      cancelTaskRun(fx.store, running.id)
      deferred.reject(createAbortError('cancelled after stop settled pending'))
      const result = await pending
      expect(result.run.status).toBe('failed')
      expect(result.run.summary ?? '').toContain('在途操作未结算')
      expect(result.task.status).toBe('needs_you')
      expect(result.task.blockedReason ?? '').toContain('在途操作未结算')
      const scope = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })[0]
      expect(scope).toBeTruthy()
      const lease = listWorkerResourceLeases(fx.store, { scopeId: scope.id, status: 'held' })[0]
      expect(lease?.releaseBlockedReason ?? '').toContain('在途操作未结算')
      expect(listStopBlockedWorkerLeases(fx.store, { taskId: task.id })).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  }, 30_000)
})
