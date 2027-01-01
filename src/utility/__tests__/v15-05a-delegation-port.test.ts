/**
 * V1.5-05A 真实委派端口的端口层回归（AT16 / AT34 / AT36 的端口部分 + 费用闸门与输出校验）。
 *
 * 全部用例走真实的 AgentSessionService（只有驱动是假注入），验证记录经宿主 API 登记，
 * 费用授权走真实账本；不放宽任何准入或授权检查。每条用例都在证明行为缺失时会失败：
 * 变异检查记录见 docs/TK_MONEY_V1.5_05A_DELEGATION_PORT_EVIDENCE.md。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { SESSION_ADAPTER_VERIFICATION_TTL_MS } from '../agent-session/session-adapter-verification'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentDriverEvent,
} from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { AgentStopResult } from '../agent-session/stop-result'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { clearAgentRunStopBlock } from '../db/agent-runs'
import { listActualCosts, listProductionReservations, releaseReservation, settleReservation, setProductionBudget } from '../db/actual-costs'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { recordActualCost } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import {
  AGENT_SESSION_EXECUTION_CAPABILITY,
  WORKFLOW_DELEGATION_TRIGGERED_BY,
  WorkflowAgentDelegationPort,
  type DelegationAgentSessions
} from '../executor/workflow-agent-delegation'
import { DelegationRefusedError } from '../workflow/ade-execution-port'
import type { AgentDelegationRequest } from '../workflow/ade-execution-port'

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

interface FakeBehavior {
  /** 下一次 prompt 的返回；缺省返回一份符合 { report: string } 声明的 JSON。 */
  reply?: (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {
    if (behavior.closeSession) this.closeSession = behavior.closeSession
  }

  get sessionId(): string {
    return `native-${this.driverOptions.workDir.length}-${FakeDriver.sequence++}`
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
    if (this.behavior.reply) return await this.behavior.reply(text, options)
    return { stopReason: 'end_turn', text: '{"report":"默认报告"}' }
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
  readonly projectId: string
  readonly taskId: string
  readonly dataDir: string
  readonly dispose: () => void
}

function setup(behavior: FakeBehavior = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05a-delegation-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  const port = new WorkflowAgentDelegationPort(store, service, dir)
  const project = store.createProject({ name: '委派端口测试', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: '委派承载任务',
    description: '真实委派端口的归属 Task。',
    agentRole: 'research'
  })
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  }
  return { store, service, port, drivers, projectId: project.id, taskId: task.id, dataDir: dir, dispose }
}

/** 用宿主 API 按服务当前指纹登记一条新鲜的已验证记录。 */
function seedVerified(fx: Fixture, runtimeId: string, overrides: { verifiedAt?: string; configDigest?: string } = {}): void {
  const fingerprint = fx.service.sessionAdapterFingerprint(runtimeId)
  if (!fingerprint) throw new Error(`${runtimeId} 不是会话驱动，无法登记验证记录`)
  recordRuntimeAdapterObservation(fx.store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: overrides.configDigest ?? fingerprint.configDigest,
    verifiedAt: overrides.verifiedAt ?? new Date().toISOString(),
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
}

function confirmFreeAuth(fx: Fixture, runtimes: readonly string[]): void {
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'free',
    allowedRuntimeIds: [...runtimes],
    extraSpendCapUsd: 0
  })
}

function delegationRequest(
  fx: Fixture,
  overrides: Partial<AgentDelegationRequest> = {}
): AgentDelegationRequest {
  return {
    projectId: fx.projectId,
    taskId: fx.taskId,
    workflowRunId: 'wf-run-1',
    itemId: 'item-1',
    nodeId: 'step-1',
    goal: '读输入并返回只读摘要',
    requires: [AGENT_SESSION_EXECUTION_CAPABILITY],
    skills: [],
    acceptance: ['摘要可读'],
    inputs: { topic: 'demo' },
    outputs: { report: 'string' },
    revision: 1,
    // 协调器生成并传入的操作键；这里按节点给一个稳定的键，重试同一节点时仍然是同一个键
    operationKey: `test-op:${(overrides.nodeId ?? 'step-1') as string}`,
    ...overrides
  }
}

describe('V1.5-05A · 真实委派端口（端口层）', () => {
  it('指定单个 Runtime：经真实 AgentSessionService 执行完成，运行行与凭证可追溯', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const result = await fx.port.executeAgent(
        delegationRequest(fx, { runtime: 'cli_codex', timeoutMs: 45_678 })
      )
      expect(result.executionRef).toBeTruthy()
      expect(result.output).toEqual({ report: '默认报告' })
      expect(result.usage).toEqual({ costStatus: 'unknown', costUsd: null, model: 'fake-model' })

      const run = fx.store.getAgentRun(result.executionRef)
      expect(run?.status).toBe('succeeded')
      expect(run?.triggeredBy).toBe(WORKFLOW_DELEGATION_TRIGGERED_BY)
      expect(run?.runtimeId).toBe('cli_codex')
      // timeoutMs 生效：传到了会话服务的发送选项
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls[0]!.options.timeoutMs).toBe(45_678)
      expect(fx.drivers[0]!.promptCalls[0]!.text).toContain('读输入并返回只读摘要')
      expect(fx.drivers[0]!.promptCalls[0]!.text).not.toContain('Host-verified output JSON Schema')
      const link = fx.store.getAgentSessionRunLink(result.executionRef)
      expect(link?.sessionId).toBeTruthy()
      expect(fx.store.getAgentSession(link!.sessionId!)?.purpose).toBe('task_run')
      // 免费授权：凭证按已知 0 记账（不是未知，也不是缺失）
      const receipts = listActualCosts(fx.store, fx.projectId)
      expect(receipts).toHaveLength(1)
      expect(receipts[0]!.amountUsd).toBe(0)
      expect(receipts[0]!.costSource).toBe('free')
      // 回合正常结束：会话用完即关，不留一个驻留驱动等空闲回收
      expect(fx.drivers[0]!.isClosed).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('返回值不符合节点声明：委派失败、运行行落 failed、不发后续调用', async () => {
    const fx = setup({
      reply: () => ({ stopReason: 'end_turn', text: '{"wrong":"形状不对"}' })
    })
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      let caught: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      // 调用已发出：不是 DelegationRefusedError（否则协调器会把结果未知误判为什么都没发生）
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(DelegationRefusedError)
      expect((caught as Error).message).toContain('report')
      const runs = fx.store.listAgentRuns(fx.taskId)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.status).toBe('failed')
      expect(runs[0]!.errorMessage).toContain('report')
      expect(fx.drivers).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('占位符、其他项目、已取消与已完结的归属 Task 一律调用前拒绝，且不创建任何 Task', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const otherProject = fx.store.createProject({ name: '另一个项目', category: 'SaaS' })
      const foreignTask = fx.store.createTask({
        projectId: otherProject.id,
        taskType: 'research',
        title: '别人的任务',
        agentRole: 'research'
      })
      fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'cancelled', actor: 'user' })
      const failedTask = fx.store.createTask({
        projectId: fx.projectId,
        taskType: 'research',
        title: '失败任务',
        agentRole: 'research'
      })
      fx.store.transitionTask({ taskId: failedTask.id, toStatus: 'failed', actor: 'user', reason: '测试用失败态' })

      const taskCount = fx.store.listTasks(fx.projectId).length
      const cases: Array<{ request: AgentDelegationRequest; code: string }> = [
        {
          request: delegationRequest(fx, { taskId: `${fx.projectId}:task:req-1` }),
          code: 'TASK_NOT_FOUND'
        },
        {
          request: delegationRequest(fx, { taskId: foreignTask.id }),
          code: 'TASK_PROJECT_MISMATCH'
        },
        { request: delegationRequest(fx), code: 'TASK_NOT_DISPATCHABLE' },
        {
          request: delegationRequest(fx, { taskId: failedTask.id }),
          code: 'TASK_NOT_DISPATCHABLE'
        }
      ]
      for (const { request, code } of cases) {
        let caught: unknown
        try {
          await fx.port.executeAgent(request)
        } catch (error) {
          caught = error
        }
        expect(caught, code).toBeInstanceOf(DelegationRefusedError)
        expect((caught as DelegationRefusedError).code).toBe(code)
        expect((caught as DelegationRefusedError).dispatched).toBe(false)
      }
      // 没有打开任何会话，没有留下任何运行，也没有创建任何 Task
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
      expect(fx.store.listTasks(fx.projectId).length).toBe(taskCount)
    } finally {
      fx.dispose()
    }
  })

  it('AT16：委派排队后撤销费用授权——调用前拒绝，不开会话、不留运行、不退回别的 Runtime', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex')
      seedVerified(fx, 'cli_dsh')
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      let caught: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_AUTHORIZATION_REVOKED')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('AT16：授权撤销时即使节点声明了 fallback 也不退回其他 Runtime', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex')
      seedVerified(fx, 'cli_dsh')
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      let caught: unknown
      try {
        await fx.port.executeAgent(
          delegationRequest(fx, { runtime: { preferred: ['cli_codex'], fallback: ['cli_dsh'] } })
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_AUTHORIZATION_REVOKED')
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('AT16：会话适配器验证记录过期或指纹变化——调用前拒绝，不退回别的 Runtime', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex', { verifiedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() })
      seedVerified(fx, 'cli_dsh')
      let caught: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('SESSION_ADAPTER_NOT_VERIFIED')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)

      // 指纹变化：同一条 Runtime 的最新验证记录不再是宿主当前期望的指纹
      const fingerprint = fx.service.sessionAdapterFingerprint('cli_dsh')!
      recordRuntimeAdapterObservation(fx.store, {
        runtime: fingerprint.runtime,
        adapterVersion: fingerprint.adapterVersion,
        os: fingerprint.os,
        configDigest: 'sha256:changed-config-digest',
        verifiedAt: new Date().toISOString(),
        result: 'verified',
        source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
      })
      let fingerprintChanged: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_dsh' }))
      } catch (error) {
        fingerprintChanged = error
      }
      expect(fingerprintChanged).toBeInstanceOf(DelegationRefusedError)
      expect((fingerprintChanged as DelegationRefusedError).code).toBe('SESSION_ADAPTER_NOT_VERIFIED')
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('省略 runtime 时按登记表顺序在已验证且已授权的候选里确定性地选一个', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex')
      seedVerified(fx, 'cli_dsh')
      const result = await fx.port.executeAgent(delegationRequest(fx))
      // 两个候选都合格：选择落在登记表顺序里最前面的 cli_dsh，且是确定性的
      expect(result.executionRef).toBeTruthy()
      expect(fx.store.getAgentRun(result.executionRef)?.runtimeId).toBe('cli_dsh')
      expect(fx.drivers).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('requires 里出现没有任何验证记录能支撑的能力名：明确拒绝并指出缺口', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      let caught: unknown
      try {
        await fx.port.executeAgent(
          delegationRequest(fx, { runtime: 'cli_codex', requires: [AGENT_SESSION_EXECUTION_CAPABILITY, 'structured_generation'] })
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('CAPABILITY_UNSUPPORTED')
      expect((caught as DelegationRefusedError).message).toContain('structured_generation')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('只给 requires 而没有任何已验证候选：拒绝并说明缺口，不凭 Runtime 名字放行', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      let caught: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      const refusal = caught as DelegationRefusedError
      expect(refusal.dispatched).toBe(false)
      expect(refusal.message).toContain('cli_codex')
      expect(refusal.message).toContain('cli_dsh')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('preferred 在调用发出之前被拒才用 fallback；调用发出后失败不切换', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex') // 只有 codex 有验证记录
      const result = await fx.port.executeAgent(
        delegationRequest(fx, { runtime: { preferred: ['cli_dsh'], fallback: ['cli_codex'] } })
      )
      // preferred（dsh，无验证记录）被调用前拒绝 → fallback（codex）承接
      expect(fx.store.getAgentRun(result.executionRef)?.runtimeId).toBe('cli_codex')
      expect(fx.drivers).toHaveLength(1)
    } finally {
      fx.dispose()
    }

    const fx2 = setup({
      reply: () => {
        throw Object.assign(new Error('驱动回合在 5s 内未完成'), { name: 'TimeoutError' })
      }
    })
    try {
      confirmFreeAuth(fx2, ['cli_codex', 'cli_dsh'])
      seedVerified(fx2, 'cli_codex')
      seedVerified(fx2, 'cli_dsh')
      let caught: unknown
      try {
        await fx2.port.executeAgent(
          delegationRequest(fx2, { runtime: { preferred: ['cli_codex'], fallback: ['cli_dsh'] } })
        )
      } catch (error) {
        caught = error
      }
      // 调用已发出（codex 的 prompt 已经被调用）之后失败：不切换到 fallback，结果交对账
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(DelegationRefusedError)
      expect(fx2.drivers).toHaveLength(1)
      expect(fx2.drivers[0]!.promptCalls).toHaveLength(1)
      const runs = fx2.store.listAgentRuns(fx2.taskId)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.status).toBe('failed')
    } finally {
      fx2.dispose()
    }
  })

  it('费用闸门：授权撤销、Runtime 未授权、上限为零、订阅日额度用尽各自拒绝（V1.5 默认放开后，未确认计费方式不再拒绝，拒绝夹具改为显式撤销）', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      seedVerified(fx, 'cli_dsh')

      // 授权被撤销（V1.5 默认放开后，无记录项目读取为默认授权并放行；被拒前提改为显式撤销）
      revokeCostAuthorization(fx.store, fx.projectId, 'CEO 暂停自动化')
      let revoked: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        revoked = error
      }
      expect(revoked).toBeInstanceOf(DelegationRefusedError)
      expect((revoked as DelegationRefusedError).code).toBe('COST_AUTHORIZATION_REVOKED')

      // 按量付费但 Runtime 不在授权名单：拒绝且不退回别的 Runtime
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_dsh'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      let notAuthorized: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        notAuthorized = error
      }
      expect(notAuthorized).toBeInstanceOf(DelegationRefusedError)
      expect((notAuthorized as DelegationRefusedError).code).toBe('COST_RUNTIME_NOT_AUTHORIZED')

      // 额外支出上限为零：禁止新增扣费
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      let capZero: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        capZero = error
      }
      expect(capZero).toBeInstanceOf(DelegationRefusedError)
      expect((capZero as DelegationRefusedError).code).toBe('COST_CAP_ZERO')

      // 订阅日额度用尽：今天已有一次订阅调用
      confirmFreeAuth(fx, ['cli_codex'])
      fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'todo', actor: 'user' })
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        subscriptionSource: 'seat-plan',
        subscriptionDailyCallLimit: 1
      })
      recordActualCost(fx.store, {
        projectId: fx.projectId,
        provider: 'cli_codex',
        category: 'production',
        occurredAt: new Date().toISOString(),
        source: 'automation',
        evidenceRef: 'prior-subscription-call',
        amount: null,
        reason: '订阅额度内的既有调用',
        costSource: 'subscription'
      })
      let quotaExhausted: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        quotaExhausted = error
      }
      expect(quotaExhausted).toBeInstanceOf(DelegationRefusedError)
      expect((quotaExhausted as DelegationRefusedError).code).toBe('COST_SUBSCRIPTION_QUOTA_EXHAUSTED')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('节点 budget 无法保证时拒绝：按量付费的单次上限高于预算、订阅计费声明了美元预算', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      let overBudget: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', budget: 0.5 }))
      } catch (error) {
        overBudget = error
      }
      expect(overBudget).toBeInstanceOf(DelegationRefusedError)
      expect((overBudget as DelegationRefusedError).code).toBe('BUDGET_NOT_GUARANTEED')

      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        subscriptionSource: 'seat-plan'
      })
      let subscriptionBudget: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', budget: 1 }))
      } catch (error) {
        subscriptionBudget = error
      }
      expect(subscriptionBudget).toBeInstanceOf(DelegationRefusedError)
      expect((subscriptionBudget as DelegationRefusedError).code).toBe('BUDGET_NOT_GUARANTEED')
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('按量付费：调用前预占按单次上限落库，完成后按会话用量结算或保持待对账', async () => {
    const fx = setup({
      reply: () => ({
        stopReason: 'end_turn',
        text: '{"report":"已知费用报告"}',
        usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.12 }
      })
    })
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      // 按量付费要求生产预算已确认（护栏的既有规则）
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(result.usage).toEqual({ costStatus: 'known', costUsd: 0.12, model: 'fake-model' })
      const reservations = listProductionReservations(fx.store, fx.projectId)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]!.maxUsd).toBe(1)
      expect(reservations[0]!.runId).toBe(result.executionRef)
      // 用量已知：预占按实际 0.12 结算，运行行记下成本
      expect(reservations[0]!.status).toBe('settled')
      const run = fx.store.getAgentRun(result.executionRef)
      expect(run?.status).toBe('succeeded')
      expect(run?.costUsd).toBeCloseTo(0.12, 6)
    } finally {
      fx.dispose()
    }

    const fx2 = setup()
    try {
      seedVerified(fx2, 'cli_codex')
      confirmCostAuthorization(fx2.store, {
        projectId: fx2.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx2.store, { projectId: fx2.projectId, dailyUsd: 50, monthlyUsd: 500 })
      const result = await fx2.port.executeAgent(delegationRequest(fx2, { runtime: 'cli_codex' }))
      const reservations = listProductionReservations(fx2.store, fx2.projectId)
      expect(reservations).toHaveLength(1)
      // 用量未知：不记 0，凭证金额未知、预占保持待对账
      expect(result.usage?.costStatus).toBe('unknown')
      expect(result.usage?.costUsd).toBeNull()
      expect(reservations[0]!.status).toBe('reserved')
      expect(reservations[0]!.receiptId).toBeTruthy()
    } finally {
      fx2.dispose()
    }
  })

  it('按量付费：调用发出之前失败释放预占，结果未知时原样保留待对账', async () => {
    // 会话打不开（驱动启动失败）：请求没有发出 → 明确未扣费 → 释放
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
      // 直接在会话服务上动手脚：openForRun 走到 ensureSession 时驱动 start 抛错
      const brokenPort = new WorkflowAgentDelegationPort(fx.store, {
        openForRun: async () => {
          throw new Error('驱动进程启动失败')
        },
        send: async () => {
          throw new Error('不应被调用')
        },
        cancelRun: () => false,
        stopRun: async () => {
          throw new Error('不应被调用')
        },
        sessionAdapterFingerprint: (id) => fx.service.sessionAdapterFingerprint(id),
        // 会话根本没打开：不该有东西要关
        close: () => {
          throw new Error('不应被调用')
        }
      }, '/tmp/tk-05a-unused')
      let caught: unknown
      try {
        await brokenPort.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('SESSION_OPEN_FAILED')
      const reservations = listProductionReservations(fx.store, fx.projectId)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]!.status).toBe('released')
      const runs = fx.store.listAgentRuns(fx.taskId)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.status).toBe('failed')
    } finally {
      fx.dispose()
    }

    // 回合超时：请求可能已经到达供应商 → 结果未知 → 预占保留且未绑定凭证
    const timedOut = (): FakeBehavior => ({
      reply: () => {
        throw Object.assign(new Error('回合在时限内未完成'), { name: 'TimeoutError' })
      }
    })
    const confirmPayAsYouGo = (fx: Fixture): void => {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
    }

    // 情形一：超时之后停手得到确认（这个驱动的回合已经结束，没有在途的东西）——不落阻断
    const fx2 = setup(timedOut())
    try {
      confirmPayAsYouGo(fx2)
      let caught: unknown
      try {
        await fx2.port.executeAgent(delegationRequest(fx2, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(DelegationRefusedError)
      const reservations = listProductionReservations(fx2.store, fx2.projectId)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]!.status).toBe('reserved')
      expect(reservations[0]!.receiptId).toBeNull()
      const run = fx2.store.listAgentRuns(fx2.taskId)[0]!
      expect(run.status).toBe('failed')
      // 调用发出之后没有正常收尾：端口取了 REL-10 的停止处置并如实写进运行行
      expect(run.errorMessage).toContain('回合在时限内未完成')
      expect(run.errorMessage).toContain('停止处置 confirmed')
      expect(run.errorMessage).toContain('按量付费预占保留待对账')
      expect(run.stopBlockedReason).toBeNull()
      expect(fx2.drivers[0]!.isClosed).toBe(true)
    } finally {
      fx2.dispose()
    }

    // 情形二：超时了，但确认不了运行时已经停手——落停止阻断，阻断解决前同一归属 Task 不接受新委派
    const fx3 = setup({
      ...timedOut(),
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown',
        processExited: false,
        detail: 'session/close timed out waiting for peer'
      })
    })
    try {
      confirmPayAsYouGo(fx3)
      let caught: unknown
      try {
        await fx3.port.executeAgent(delegationRequest(fx3, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).not.toBeInstanceOf(DelegationRefusedError)
      const run = fx3.store.listAgentRuns(fx3.taskId)[0]!
      expect(run.status).toBe('failed')
      expect(run.errorMessage).toContain('停止处置 unconfirmed')
      expect(run.stopBlockedReason).toBeTruthy()
      expect(listProductionReservations(fx3.store, fx3.projectId)[0]!.status).toBe('reserved')
      // 不能让下一笔调用去赌上一笔已经停了
      let again: unknown = null
      try {
        await fx3.port.executeAgent(delegationRequest(fx3, { runtime: 'cli_codex' }))
      } catch (error) {
        again = error
      }
      expect(again).toBeInstanceOf(DelegationRefusedError)
      expect((again as DelegationRefusedError).code).toBe('STOP_BLOCK_UNRESOLVED')
      expect(fx3.drivers).toHaveLength(1)
    } finally {
      fx3.dispose()
    }
  })

  it('AT16：打开会话的握手期间授权被撤销——派发前再过一次闸门，提示词不发出，预占释放', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 5,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
      // 真实会话服务，只在「会话打开之后、返回之前」这一刻撤销授权：模拟握手那几秒里 CEO 撤了权
      const service = fx.service
      const revoking = {
        openForRun: async (input: Parameters<AgentSessionService['openForRun']>[0]) => {
          const session = await service.openForRun(input)
          revokeCostAuthorization(fx.store, fx.projectId, '握手期间撤权')
          return session
        },
        send: (id: string, text: string, options?: Parameters<AgentSessionService['send']>[2]) =>
          service.send(id, text, options),
        cancelRun: (id: string) => service.cancelRun(id),
        stopRun: async (id: string, options?: { timeoutMs?: number; settleTimeoutMs?: number }) =>
          service.stopRun(id, options),
        sessionAdapterFingerprint: (id: string) => service.sessionAdapterFingerprint(id),
        close: (id: string) => service.close(id)
      }
      const port = new WorkflowAgentDelegationPort(fx.store, revoking, fx.drivers[0]?.driverOptions.workDir ?? '')
      let caught: unknown
      try {
        await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_AUTHORIZATION_REVOKED')
      // 会话打开了，但提示词没有发出
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      // 明确未扣费：预占释放，运行行落 failed
      const reservations = listProductionReservations(fx.store, fx.projectId)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]!.status).toBe('released')
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('按量付费：上限刚好够这一笔时，派发前的第二次核对不会被自己的预占挤掉', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 1,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
      // 假驱动不带用量：这笔委派完成后费用保持未知，预占保留待对账（不是 0，也不是已结算）
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(result.output).toEqual({ report: '默认报告' })
      expect(result.usage).toEqual({ costStatus: 'unknown', costUsd: null, model: 'fake-model' })
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
    } finally {
      fx.dispose()
    }
  })

  it('按量付费的预占计入项目上限：上限只够一笔时，第二笔在打开会话之前被拒', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 1,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'evidence:test'
      })
      setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
      await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', nodeId: 'step-1' }))
      // 第一笔完成后费用仍未知：预占保留，仍占着项目的额外支出上限
      expect(listProductionReservations(fx.store, fx.projectId)[0]!.status).toBe('reserved')
      let caught: unknown = null
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', nodeId: 'step-2' }))
      } catch (error) {
        caught = error
      }
      // 预占不带授权 ID 时，它在费用闸门的已占用统计里是不存在的：第二笔会被放行，上限形同虚设
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_CAP_EXCEEDED')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(1)
      expect(listProductionReservations(fx.store, fx.projectId)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('订阅计费按调用次数限额：在途的那一笔也计数，并行的一笔在发出前被拒', async () => {
    const fx = setup({
      reply: () =>
        new Promise<AgentPromptResult>(() => {
          // 第一笔一直不返回：它已经发出、还没完成
        })
    })
    try {
      seedVerified(fx, 'cli_codex')
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        subscriptionSource: 'ChatGPT 订阅',
        subscriptionDailyCallLimit: 1
      })
      const pending = fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', nodeId: 'step-1' }))
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      // 完成后再计数的话，这时账上是 0 次：第二笔会被放行，每日上限 1 次形同虚设
      let caught: unknown = null
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex', nodeId: 'step-2' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_SUBSCRIPTION_QUOTA_EXHAUSTED')
      expect(fx.drivers).toHaveLength(1)
      // 账上只有已发出的那一笔：金额未知，不是 0
      const receipts = listActualCosts(fx.store, fx.projectId)
      expect(receipts).toHaveLength(1)
      expect(receipts[0]!.costSource).toBe('subscription')
      expect(receipts[0]!.amountUsd).toBeNull()
      void pending
    } finally {
      fx.dispose()
    }
  })

  it('委派请求没有带操作键：调用前拒绝，不建运行、不开会话', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      let caught: unknown = null
      try {
        await fx.port.executeAgent({ ...delegationRequest(fx, { runtime: 'cli_codex' }), operationKey: '  ' })
      } catch (error) {
        caught = error
      }
      // 端口不再自己推导操作键：没有键，费用预占 / 凭证与图内回执就对不上
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('OPERATION_KEY_REQUIRED')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('归属 Task 自身带着未核实的停止阻断：即使没有任何子运行被阻断，也拒绝新的委派', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      // 任务执行器的停止闸门把未核实的停止写在 Task 上；这里没有任何 workflow 委派运行
      fx.store.updateTask({ taskId: fx.taskId, blockedReason: '停止未确认（别的执行入口留下的阻断）' })
      let caught: unknown = null
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('STOP_BLOCK_UNRESOLVED')
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('AT34：取消在途委派——处置 in_flight、停止阻断落库、同 Task 新委派被拒、运行行不虚报成功', async () => {
    // 用对象持有释放函数：闭包里的赋值不参与 TS 的控制流收窄
    const releasePrompt: { fn: (() => void) | null } = { fn: null }
    const fx = setup({
      reply: () =>
        new Promise<AgentPromptResult>((resolve) => {
          // 假驱动不响应取消信号也不退出：模拟停止无法确认结算的在途回合
          releasePrompt.fn = () => resolve({ stopReason: 'end_turn', text: '{"report":"迟到的回执"}' })
        })
    })
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const pending = fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      await waitFor(() => {
        const run = fx.store.listAgentRuns(fx.taskId).find((entry) => entry.status === 'running')
        return Boolean(run && fx.store.getAgentSessionRunLink(run.id) && fx.drivers.length === 1)
      })
      const runId = fx.store.listAgentRuns(fx.taskId).find((entry) => entry.status === 'running')!.id

      const report = await fx.port.cancelAgent(runId)
      expect(report).not.toBeNull()
      // 假驱动不退出：在途回合未结算 → in_flight，不得报告已停止
      expect(report!.disposition).toBe('in_flight')
      expect(report!.executionRef).toBe(runId)
      const blocked = fx.store.getAgentRun(runId)
      expect(blocked?.stopBlockedReason).toBeTruthy()
      expect(blocked?.status).not.toBe('succeeded')
      // 引用可查：状态如实展示停止阻断
      const inspection = await fx.port.inspectAgent(runId)
      expect(inspection?.state).toBe('running')
      expect(inspection?.stopBlocked).toBe(true)

      // 阻断解决前，同一归属 Task 的新委派被拒
      let refused: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        refused = error
      }
      expect(refused).toBeInstanceOf(DelegationRefusedError)
      expect((refused as DelegationRefusedError).code).toBe('STOP_BLOCK_UNRESOLVED')
      expect(fx.drivers).toHaveLength(1)

      releasePrompt.fn?.()
      await expect(pending).rejects.toThrow()
    } finally {
      fx.dispose()
    }
  })

  it('停止已确认时不落阻断，事后取消已完成的委派不会改写成功结果', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      const report = await fx.port.cancelAgent(result.executionRef)
      // 运行已经正常结束：没有可停止的在途执行，处置 confirmed，不落停止阻断
      expect(report?.disposition).toBe('confirmed')
      expect(fx.store.getAgentRun(result.executionRef)?.stopBlockedReason).toBeNull()
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('AT36（端口层）：两个 Runtime 的委派经同一端口交接，executionRef 可追溯到运行；跨项目读取被拒', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex', 'cli_dsh'])
      seedVerified(fx, 'cli_codex')
      seedVerified(fx, 'cli_dsh')
      const first = await fx.port.executeAgent(
        delegationRequest(fx, { runtime: 'cli_codex', nodeId: 'step-a' })
      )
      const second = await fx.port.executeAgent(
        delegationRequest(fx, {
          runtime: 'cli_dsh',
          nodeId: 'step-b',
          inputs: { upstream: first.output },
          workflowRunId: 'wf-run-1'
        })
      )
      // executionRef → 运行行 → Runtime 与状态都可追踪；两个节点落在不同 Runtime 上
      const runA = fx.store.getAgentRun(first.executionRef)
      const runB = fx.store.getAgentRun(second.executionRef)
      expect(runA?.status).toBe('succeeded')
      expect(runA?.runtimeId).toBe('cli_codex')
      expect(runB?.status).toBe('succeeded')
      expect(runB?.runtimeId).toBe('cli_dsh')
      expect(runA?.inputVersion).not.toBe(runB?.inputVersion)
      expect(second.output).toEqual({ report: '默认报告' })

      // 跨项目读取被拒：归属 Task 属于别的项目
      const otherProject = fx.store.createProject({ name: '另一个项目', category: 'SaaS' })
      const foreignTask = fx.store.createTask({
        projectId: otherProject.id,
        taskType: 'research',
        title: '别人的任务',
        agentRole: 'research'
      })
      let refused: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, { taskId: foreignTask.id }))
      } catch (error) {
        refused = error
      }
      expect(refused).toBeInstanceOf(DelegationRefusedError)
      expect((refused as DelegationRefusedError).code).toBe('TASK_PROJECT_MISMATCH')
    } finally {
      fx.dispose()
    }
  })

  it('生命周期入口对陌生引用与别的入口创建的运行返回 null，不冒充本端口的执行', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      // 不存在的引用
      expect(await fx.port.inspectAgent('run-not-ours')).toBeNull()
      expect(await fx.port.cancelAgent('run-not-ours')).toBeNull()
      // 存在、但不是本端口创建的运行（triggeredBy 不是 workflow_delegation）
      const foreignRun = fx.store.createAgentRun({
        taskId: fx.taskId,
        projectId: fx.projectId,
        agentRole: 'research',
        runtimeId: 'cli_codex',
        triggeredBy: 'user',
        status: 'running'
      })
      expect(await fx.port.inspectAgent(foreignRun.id)).toBeNull()
      expect(await fx.port.cancelAgent(foreignRun.id)).toBeNull()
      expect((await fx.port.inspectAgent(result.executionRef))?.state).toBe('succeeded')
    } finally {
      fx.dispose()
    }
  })
})

/**
 * 真实会话服务外面套一层：在「会话已经打开、还没返回给端口」这一刻执行 duringOpen，
 * 模拟握手那几秒里世界变了（计费方式改了、授权撤了）。
 */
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

describe('V1.5-05A · 复审修正 WF-09 / WF-10（打开会话的等待期间世界变了）', () => {
  const payAsYouGo = (fx: Fixture): void => {
    setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      perCallCapUsd: 1,
      perCallCapEvidenceRef: 'evidence:test'
    })
  }

  it('WF-09：握手期间计费方式从免费改成按量付费——不带着旧的免费决策发出提示词；重新执行时按新决策先预占再发', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmFreeAuth(fx, ['cli_codex'])
      const port = new WorkflowAgentDelegationPort(fx.store, withHandshakeHook(fx, () => payAsYouGo(fx)), fx.dataDir)
      let caught: unknown
      try {
        await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_DECISION_CHANGED')
      // 提示词没有发出；按旧的免费决策没有做过预占，此刻账上也没有预占
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(listProductionReservations(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // 重新执行（同一个操作键）：按现在的按量付费决策走完整流程——先预占，再发提示词，只发一次
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(result.executionRef).toEqual(expect.any(String))
      const reservations = listProductionReservations(fx.store, fx.projectId)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]!.operationKey).toBe(delegationRequest(fx).operationKey)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-09：握手期间计费方式从免费改成订阅——提示词不发出、不计数；重新执行时先计数再发', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmFreeAuth(fx, ['cli_codex'])
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          confirmCostAuthorization(fx.store, {
            projectId: fx.projectId,
            billingMode: 'subscription',
            allowedRuntimeIds: ['cli_codex'],
            extraSpendCapUsd: 0,
            subscriptionSource: 'ChatGPT 订阅',
            subscriptionDailyCallLimit: 5
          })
        }),
        fx.dataDir
      )
      let caught: unknown
      try {
        await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_DECISION_CHANGED')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      // 订阅调用按「发出即计数」：没有发出，账上一笔也没有
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)

      await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      const receipts = listActualCosts(fx.store, fx.projectId)
      expect(receipts).toHaveLength(1)
      expect(receipts[0]!.costSource).toBe('subscription')
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-09：握手期间计费方式没变、单次上限变了——已做的预占对不上现在的决策，同样不发出提示词', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      payAsYouGo(fx)
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          // 仍是按量付费，但重新确认了授权：单次上限从 $1 降到 $0.5（换了一份授权记录）
          confirmCostAuthorization(fx.store, {
            projectId: fx.projectId,
            billingMode: 'pay_as_you_go',
            allowedRuntimeIds: ['cli_codex'],
            extraSpendCapUsd: 5,
            perCallCapUsd: 0.5,
            perCallCapEvidenceRef: 'evidence:test'
          })
        }),
        fx.dataDir
      )
      let caught: unknown
      try {
        await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('COST_DECISION_CHANGED')
      // 拒绝理由把前后两次决策都写出来
      expect((caught as Error).message).toContain('预占 $1.00')
      expect((caught as Error).message).toContain('预占 $0.50')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      // 按旧上限做的那笔预占已经释放，账上没有悬着的预占
      expect(listProductionReservations(fx.store, fx.projectId).map((entry) => entry.status)).toEqual(['released'])

      // 重新执行：按现在的单次上限预占，提示词只发一次
      await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(
        listProductionReservations(fx.store, fx.projectId).map((entry) => entry.status).sort()
      ).toEqual(['released', 'reserved'])
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-10（端口层）：提示词发出之前的最后一次核对不通过——按调用前拒绝处理，预占释放、会话关闭、提示词不发出', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      payAsYouGo(fx)
      let caught: unknown
      try {
        await fx.port.executeAgent(delegationRequest(fx, {
          runtime: 'cli_codex',
          beforeSend: () => {
            throw new Error('[AUTHORITY_REVOKED] 能力「agent_session_execution」的授权已被撤销')
          }
        }))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DelegationRefusedError)
      expect((caught as DelegationRefusedError).code).toBe('PRE_DISPATCH_REJECTED')
      expect((caught as Error).message).toContain('[AUTHORITY_REVOKED]')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(listProductionReservations(fx.store, fx.projectId)[0]!.status).toBe('released')
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')
    } finally {
      fx.dispose()
    }
  })

  it('核对通过时照常发出：最后一次核对发生在会话打开之后、提示词发出之前，每次委派只核对一次', async () => {
    const fx = setup()
    try {
      seedVerified(fx, 'cli_codex')
      confirmFreeAuth(fx, ['cli_codex'])
      const seen: Array<{ drivers: number; prompts: number }> = []
      await fx.port.executeAgent(delegationRequest(fx, {
        runtime: 'cli_codex',
        beforeSend: () => {
          seen.push({ drivers: fx.drivers.length, prompts: fx.drivers[0]?.promptCalls.length ?? -1 })
        }
      }))
      expect(seen).toEqual([{ drivers: 1, prompts: 0 }])
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })
})

/** 按量付费授权（额外支出上限可调，单次上限 $1），并给项目设生产预算——预占要求有预算。 */
function confirmPayAsYouGo(fx: Fixture, limits: { extraSpendCapUsd?: number } = {}): void {
  seedVerified(fx, 'cli_codex')
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'pay_as_you_go',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: limits.extraSpendCapUsd ?? 5,
    perCallCapUsd: 1,
    perCallCapEvidenceRef: 'evidence:test'
  })
  setProductionBudget(fx.store, { projectId: fx.projectId, dailyUsd: 50, monthlyUsd: 500 })
}

/** 握手这一刻端口刚做的那笔在途预占：项目里应当正好只有这一笔。 */
function heldReservation(fx: Fixture) {
  const held = listProductionReservations(fx.store, fx.projectId).filter((entry) => entry.status === 'reserved')
  if (held.length !== 1) throw new Error(`夹具：应当正好有一笔在途预占，实际 ${held.length} 笔`)
  return held[0]!
}

async function refuseOnce(
  port: WorkflowAgentDelegationPort,
  request: AgentDelegationRequest
): Promise<DelegationRefusedError> {
  let caught: unknown
  try {
    await port.executeAgent(request)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(DelegationRefusedError)
  return caught as DelegationRefusedError
}

const statusesOf = (fx: Fixture): string[] =>
  listProductionReservations(fx.store, fx.projectId).map((entry) => entry.status).sort()

/**
 * 第六轮复审修正 WF-13 / WF-14 / WF-15：会话打开之后、提示词发出之前的核对收拢成一处。
 * WF-01 / 07 / 09 / 10 / 13 / 14 都出在同一个间隙——等外部握手的那几秒里世界变了。
 * 归属 Task 的状态与按量付费的预占在这之前都没有人复查。
 */
describe('V1.5-05A · 复审修正 WF-13 / WF-14 / WF-15（派发前核对）', () => {
  it('WF-13：握手期间归属 Task 被取消——提示词不发出、预占释放；Task 重新打开后重试只发一次', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'cancelled', actor: 'user' })
        }),
        fx.dataDir
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('TASK_NOT_DISPATCHABLE')
      expect(refused.message).toContain('cancelled')
      // 会话打开了，但提示词没有发出；按量付费的预占释放，没有凭证
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(statusesOf(fx)).toEqual(['released'])
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // Task 还是取消状态：重试在打开会话之前就被拒，不开第二个会话
      const again = await refuseOnce(fx.port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(again.code).toBe('TASK_NOT_DISPATCHABLE')
      expect(fx.drivers).toHaveLength(1)

      // 人工把 Task 重新打开：同一个操作键重试，先预占再发，只发一次
      fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'todo', actor: 'user' })
      const result = await fx.port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
      expect(statusesOf(fx)).toEqual(['released', 'reserved'])
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-13：握手期间归属 Task 进入待验收或等待人工——同样不发出提示词', async () => {
    // 研究任务没有产物进不了待验收：待验收用一个 general 任务验，等待人工用夹具里的研究任务验
    const cases = [
      { title: '待验收', taskType: 'general' as const, toStatus: 'review' as const },
      { title: '等待人工', taskType: 'research' as const, toStatus: 'needs_you' as const }
    ]
    for (const entry of cases) {
      const fx = setup()
      try {
        confirmFreeAuth(fx, ['cli_codex'])
        seedVerified(fx, 'cli_codex')
        const owning =
          entry.taskType === 'general'
            ? fx.store.createTask({
                projectId: fx.projectId,
                taskType: 'general',
                title: '待验收的归属 Task',
                agentRole: 'coordinator'
              })
            : fx.store.getTask(fx.taskId)!
        const port = new WorkflowAgentDelegationPort(
          fx.store,
          withHandshakeHook(fx, () => {
            fx.store.transitionTask({
              taskId: owning.id,
              toStatus: entry.toStatus,
              actor: 'user',
              reason: '握手期间提交人工处理'
            })
          }),
          fx.dataDir
        )
        const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex', taskId: owning.id }))
        expect(refused.code, entry.title).toBe('TASK_NOT_DISPATCHABLE')
        expect(refused.message, entry.title).toContain(entry.toStatus)
        expect(fx.drivers[0]!.promptCalls, entry.title).toHaveLength(0)
        expect(fx.drivers[0]!.isClosed, entry.title).toBe(true)
        expect(fx.store.listAgentRuns(owning.id)[0]!.status, entry.title).toBe('failed')
      } finally {
        fx.dispose()
      }
    }
  })

  it('WF-13：握手期间归属 Task 新增了未核实的停止阻断——不发出提示词', async () => {
    const fx = setup()
    try {
      confirmFreeAuth(fx, ['cli_codex'])
      seedVerified(fx, 'cli_codex')
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          // 别的执行入口在握手期间留下了未核实的停止
          fx.store.updateTask({ taskId: fx.taskId, blockedReason: '停止未确认（握手期间新增的阻断）' })
        }),
        fx.dataDir
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('STOP_BLOCK_UNRESOLVED')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')
    } finally {
      fx.dispose()
    }
  })

  it('WF-14：握手期间这笔按量付费预占被人工释放——提示词不发出、不产生凭证；重新执行时重新预占、只发一次', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      let releaseOnOpen = true
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          if (releaseOnOpen) releaseReservation(fx.store, heldReservation(fx).id, '费用管理里人工释放', 'user')
        }),
        fx.dataDir
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('COST_RESERVATION_LOST')
      expect(refused.message).toContain('released')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      // 调用没有发出：这笔预占不会再绑上一张金额未知的凭证、回到待对账
      const [reservation] = listProductionReservations(fx.store, fx.projectId)
      expect(reservation!.status).toBe('released')
      expect(reservation!.receiptId).toBeNull()
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // 重新执行（同一个操作键）：重新预占，提示词只发一次
      releaseOnOpen = false
      const result = await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
      expect(statusesOf(fx)).toEqual(['released', 'reserved'])
      expect(fx.drivers).toHaveLength(2)
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-14：握手期间这笔预占过了有效期——提示词不发出；没发出去的调用明确未扣费，过期的预占释放而不是挂着待对账', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      let expireOnOpen = true
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          if (!expireOnOpen) return
          fx.store.db
            .prepare('UPDATE production_cost_reservations SET expires_at = ? WHERE id = ?')
            .run(new Date(Date.now() - 60_000).toISOString(), heldReservation(fx).id)
        }),
        fx.dataDir
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('COST_RESERVATION_LOST')
      expect(refused.message).toContain('过期')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      const reservation = listProductionReservations(fx.store, fx.projectId)[0]!
      expect(reservation.status).toBe('released')
      expect(reservation.receiptId).toBeNull()
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')

      // 过期的预占如果不释放，同一操作键不能再预占、整个项目的付费调用都会被「待对账」挡住；
      // 这一笔没发出去，释放之后同一个操作键可以重走一遍
      expireOnOpen = false
      const result = await port.executeAgent(delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
      expect(statusesOf(fx)).toEqual(['released', 'reserved'])
      expect(fx.drivers[1]!.promptCalls).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('WF-14：在途的那笔预占必须就是这一笔——项目、操作键、供应商、金额、运行或 Task 任一对不上都不发出提示词', async () => {
    // project_id / run_id / task_id 有外键：换成库里真实存在的另一行
    const columns: Array<{ column: string; label: string; value: (fx: Fixture) => string }> = [
      {
        column: 'project_id',
        label: '项目',
        value: (fx) => fx.store.createProject({ name: '另一个项目', category: 'SaaS' }).id
      },
      { column: 'operation_key', label: '操作键', value: () => 'op:somebody_else' },
      { column: 'provider', label: '供应商', value: () => 'cli_zcode' },
      { column: 'max_usd', label: '金额', value: () => '0.5' },
      {
        column: 'run_id',
        label: '运行',
        value: (fx) =>
          fx.store.createAgentRun({
            taskId: fx.taskId,
            projectId: fx.projectId,
            agentRole: 'research',
            runtimeId: 'cli_codex',
            triggeredBy: 'test',
            status: 'failed',
            inputVersion: 'test'
          }).id
      },
      {
        column: 'task_id',
        label: 'Task',
        value: (fx) =>
          fx.store.createTask({
            projectId: fx.projectId,
            taskType: 'research',
            title: '同一个项目里的另一个 Task',
            agentRole: 'research'
          }).id
      }
    ]
    for (const entry of columns) {
      const fx = setup()
      try {
        confirmPayAsYouGo(fx)
        const port = new WorkflowAgentDelegationPort(
          fx.store,
          withHandshakeHook(fx, () => {
            fx.store.db
              .prepare(`UPDATE production_cost_reservations SET ${entry.column} = ? WHERE id = ?`)
              .run(entry.value(fx), heldReservation(fx).id)
          }),
          fx.dataDir
        )
        const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
        expect(refused.code, entry.label).toBe('COST_RESERVATION_LOST')
        expect(fx.drivers[0]!.promptCalls, entry.label).toHaveLength(0)
      } finally {
        fx.dispose()
      }
    }
  })

  it('组合：握手期间 Task 被取消、预占同时被释放——按最先不通过的一项（归属 Task）拒绝，两样都清干净', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          releaseReservation(fx.store, heldReservation(fx).id, '人工释放', 'user')
          fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'cancelled', actor: 'user' })
        }),
        fx.dataDir
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('TASK_NOT_DISPATCHABLE')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(statusesOf(fx)).toEqual(['released'])
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')
    } finally {
      fx.dispose()
    }
  })

  it('派发前核对的第一项：取消信号在握手期间才到——提示词不发出，运行落 cancelled（不是 failed），预占释放', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      const controller = new AbortController()
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => controller.abort()),
        fx.dataDir
      )
      const refused = await refuseOnce(
        port,
        delegationRequest(fx, { runtime: 'cli_codex', signal: controller.signal })
      )
      expect(refused.code).toBe('CANCELLED_BEFORE_DISPATCH')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(statusesOf(fx)).toEqual(['released'])
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('cancelled')
    } finally {
      fx.dispose()
    }
  })

  it('WF-15：握手期间 Runtime 的验证记录过了有效期——不发出提示词，预占释放', async () => {
    const fx = setup()
    try {
      confirmPayAsYouGo(fx)
      let clock = Date.now()
      const port = new WorkflowAgentDelegationPort(
        fx.store,
        withHandshakeHook(fx, () => {
          clock += SESSION_ADAPTER_VERIFICATION_TTL_MS + 1_000
        }),
        fx.dataDir,
        { now: () => clock }
      )
      const refused = await refuseOnce(port, delegationRequest(fx, { runtime: 'cli_codex' }))
      expect(refused.code).toBe('SESSION_ADAPTER_NOT_VERIFIED')
      expect(fx.drivers[0]!.promptCalls).toHaveLength(0)
      expect(fx.drivers[0]!.isClosed).toBe(true)
      expect(statusesOf(fx)).toEqual(['released'])
      expect(fx.store.listAgentRuns(fx.taskId)[0]!.status).toBe('failed')
    } finally {
      fx.dispose()
    }
  })
})

/**
 * 让驱动的回合停住，直到测试放行：用来把一笔委派摆在「提示词已经发出、结果还没回来」的在途状态。
 * 假驱动的行为是整个夹具共用的，所以被拒的那几笔不能走到提示词这一步——它们本来就不该走到。
 */
function heldTurn(): { behavior: FakeBehavior; untilReleased: () => Promise<AgentPromptResult>; release: () => void } {
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    behavior: {
      reply: async () => {
        await gate
        return { stopReason: 'end_turn', text: '{"report":"在途的那一笔"}' }
      }
    },
    untilReleased: () => gate.then(() => ({ stopReason: 'end_turn' as const, text: '{"report":"在途的那一笔"}' })),
    release: () => release()
  }
}

/** 等到第 n 个驱动收到提示词（即第 n 笔委派真的发出了调用）。 */
async function waitForPrompt(fx: Fixture, index: number): Promise<void> {
  await waitFor(() => fx.drivers[index]?.promptCalls.length === 1)
}

/**
 * 第七轮复审修正 WF-16：同一业务键（Task、操作键、Runtime 都相同）的另一笔委派不能动在途那笔的预占。
 * 护栏对同一业务键的活跃预占是「参数一致就复用」；端口原来只取 reservationId、不看是不是复用来的，
 * 派发前核对发现运行对不上就把它释放——释放的是在途那笔的预占，之后同一笔逻辑操作还能再发一次。
 */
describe('V1.5-05A · 复审修正 WF-16（同一业务键的预占归属）', () => {
  const request = (fx: Fixture) => delegationRequest(fx, { runtime: 'cli_codex' })

  it('同一业务键并发委派：在途的那一笔照常完成，后来的一笔在预占时就被拒——不开会话、只发生一次真实调用', async () => {
    const turn = heldTurn()
    const fx = setup(turn.behavior)
    try {
      confirmPayAsYouGo(fx)
      const inFlight = fx.port.executeAgent(request(fx))
      await waitForPrompt(fx, 0)
      const holder = heldReservation(fx)

      // 同一个 Task、同一个操作键、同一个 Runtime 的第二笔：护栏返回的是第一笔正在用的预占
      const refused = await refuseOnce(fx.port, request(fx))
      expect(refused.code).toBe('COST_RESERVATION_IN_USE')
      expect(refused.message).toContain(holder.id)
      // 没有第二个会话：后来的一笔在打开会话之前就被拒
      expect(fx.drivers).toHaveLength(1)
      expect(listProductionReservations(fx.store, fx.projectId)).toHaveLength(1)
      expect(fx.store.listAgentRuns(fx.taskId).map((run) => run.status).sort()).toEqual(['failed', 'running'])

      turn.release()
      const result = await inFlight
      expect(fx.store.getAgentRun(result.executionRef)?.status).toBe('succeeded')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
    } finally {
      turn.release()
      fx.dispose()
    }
  })

  it('后来的一笔被拒时，在途那笔的预占原样保留：状态仍是 reserved，运行与金额都没变', async () => {
    const turn = heldTurn()
    const fx = setup(turn.behavior)
    try {
      confirmPayAsYouGo(fx)
      const inFlight = fx.port.executeAgent(request(fx))
      await waitForPrompt(fx, 0)
      const before = heldReservation(fx)

      await refuseOnce(fx.port, request(fx))
      const after = heldReservation(fx)
      expect(after.id).toBe(before.id)
      expect(after.status).toBe('reserved')
      expect(after.runId).toBe(before.runId)
      expect(after.maxUsd).toBe(before.maxUsd)
      expect(after.receiptId).toBeNull()
      // 账上没有多出释放的记录，也没有凭证
      expect(
        fx.store.listAuditLogs(fx.projectId, 300).filter((log) => log.eventType === 'production_cost_reservation_released')
      ).toHaveLength(0)
      expect(listActualCosts(fx.store, fx.projectId)).toHaveLength(0)

      turn.release()
      await inFlight
    } finally {
      turn.release()
      fx.dispose()
    }
  })

  it('在途那笔完成之后再来一笔：结果未知（费用未出）时同样不重复调用，预占等对账', async () => {
    const turn = heldTurn()
    const fx = setup(turn.behavior)
    try {
      confirmPayAsYouGo(fx)
      const inFlight = fx.port.executeAgent(request(fx))
      await waitForPrompt(fx, 0)
      await refuseOnce(fx.port, request(fx))
      turn.release()
      await inFlight

      // 假驱动不带用量：这笔调用的费用保持未知，预占绑着一张金额未知的凭证、仍是 reserved
      const held = heldReservation(fx)
      expect(held.receiptId).toBeTruthy()
      // 第三笔用同一个操作键：护栏复用这笔活跃预占，端口拒绝——不重复发出，不动这笔预占
      const refused = await refuseOnce(fx.port, request(fx))
      expect(refused.code).toBe('COST_RESERVATION_IN_USE')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
      expect(heldReservation(fx).id).toBe(held.id)
      expect(heldReservation(fx).receiptId).toBe(held.receiptId)
    } finally {
      turn.release()
      fx.dispose()
    }
  })

  it('在途那笔被打断、预占留着待对账之后重试同一个操作键——不动那笔预占，不重复调用', async () => {
    // 用对象持有结束函数：闭包里的赋值不参与 TS 的控制流收窄
    const endTurn: { fn: (() => void) | null } = { fn: null }
    const fx = setup({
      // 假驱动不响应取消信号：回合一直挂着，直到测试放行——调用发出之后被打断，结果未知
      reply: () =>
        new Promise<AgentPromptResult>((resolve) => {
          endTurn.fn = () => resolve({ stopReason: 'end_turn', text: '{"report":"迟到的回执"}' })
        })
    })
    try {
      confirmPayAsYouGo(fx)
      const controller = new AbortController()
      const inFlight = fx.port.executeAgent({ ...request(fx), signal: controller.signal })
      await waitForPrompt(fx, 0)
      controller.abort()
      // 运行在等停止确认（在途回合没结算）：这时候它名下的预占是留着待对账的
      await waitFor(() => fx.store.listAgentRuns(fx.taskId).some((run) => run.stopBlockedReason))
      const pending = listProductionReservations(fx.store, fx.projectId)
      expect(pending.map((entry) => entry.status)).toEqual(['reserved'])
      const held = pending[0]!

      // 重试：归属 Task 带着未核实的停止阻断，先被它自己的那道门挡下（比预占归属更靠前）
      const blocked = await refuseOnce(fx.port, request(fx))
      expect(blocked.code).toBe('STOP_BLOCK_UNRESOLVED')
      expect(fx.drivers).toHaveLength(1)

      // 迟到的回执到了：停止结果未核实，这笔调用不作为成功登记；预占仍然留着待对账
      endTurn.fn?.()
      await expect(inFlight).rejects.toThrow()
      const heldAfter = listProductionReservations(fx.store, fx.projectId)[0]!
      expect(heldAfter.id).toBe(held.id)
      expect(heldAfter.status).toBe('reserved')
      expect(heldAfter.receiptId).toBeTruthy()

      // 人工核实停止结果、解除阻断，但费用还没对账：同一个操作键重试，护栏复用那笔预占，端口拒绝——
      // 不发出第二次调用，那笔绑着未知金额凭证的预占原样不动
      clearAgentRunStopBlock(fx.store, held.runId!)
      const refused = await refuseOnce(fx.port, request(fx))
      expect(refused.code).toBe('COST_RESERVATION_IN_USE')
      expect(listProductionReservations(fx.store, fx.projectId).map((entry) => [entry.id, entry.status, entry.receiptId])).toEqual([
        [held.id, 'reserved', heldAfter.receiptId]
      ])
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)

      // 费用对完账（按实际金额结算）之后，同一个操作键也不能再发：护栏拒绝已结算的业务键
      settleReservation(fx.store, held.id, { amountUsd: 0, reason: '人工核实：取消时供应商没有执行、没有扣费', actor: 'user' })
      const settled = await refuseOnce(fx.port, request(fx))
      expect(settled.code).toBe('COST_RESERVATION_FAILED')
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
    } finally {
      endTurn.fn?.()
      fx.dispose()
    }
  })
})
