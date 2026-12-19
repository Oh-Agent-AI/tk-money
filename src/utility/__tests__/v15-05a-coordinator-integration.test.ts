/**
 * V1.5-05A：真实委派端口注入 WorkflowRunCoordinator 的端到端回归。
 *
 * 用 createRunFixture 的装配思路：03 夹具的模拟执行器注册表 + 真实端口（经真实
 * AgentSessionService、假驱动）+ 真实归属 Task。协调器把 agent 步骤经端口委派一次，
 * 验证产物交接、回执执行引用与拒绝场景下的 intent_only 账本缺口（run.ts 的账本处理
 * 由主控在合并时接上，这里只确认观察到了缺口）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import { AgentSessionService } from '../agent-session/service'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { AdeStore } from '../db/store'
import { WorkflowAgentDelegationPort } from '../executor/workflow-agent-delegation'
import { AuthorityGrant } from '../workflow/authority'
import { WorkflowRunCoordinator } from '../workflow/run'
import { ReceiptStore } from '../workflow/receipts'
import { createFixtureRegistry } from './helpers/workflow-kit-fixture'
import { planAndConfirm, RUN_DEFAULTS } from './helpers/workflow-run-fixture'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(readonly driverOptions: SessionDriverOptions) {}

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
    return { stopReason: 'end_turn', text: '{"report":"端到端摘要"}' }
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
  readonly dispose: () => void
}

function setup(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05a-e2e-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions)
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
  return { store, service, port, drivers, receiptStore: new ReceiptStore(), projectId: project.id, taskId: task.id, dispose }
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

/** 只含一个 agent 步骤的最小 Kit：能力是端口唯一支撑的 agent_session_execution。 */
function delegationKit(runtime: string | undefined): WorkflowKit {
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
        ...(runtime ? { runtime } : {}),
        out: { report: 'string' }
      }
    ],
    outputs: { answer: 'delegate.report' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}


/** tasks 表对自身有外键（parent_task_id）：改名前临时关闭连接级外键检查，仅用于装配夹具。 */
function renameTaskId(store: AdeStore, from: string, to: string): void {
  store.db.exec('PRAGMA foreign_keys = OFF')
  try {
    store.db.prepare('UPDATE tasks SET id = ? WHERE id = ?').run(to, from)
  } finally {
    store.db.exec('PRAGMA foreign_keys = ON')
  }
}

describe('V1.5-05A · 真实端口注入 WorkflowRunCoordinator（端到端）', () => {
  it('一个 agent 节点经真实端口执行完成：产物、回执执行引用与运行行都可追溯', async () => {
    const fx = setup()
    try {
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0
      })
      seedVerified(fx, 'cli_codex')
      const requestId = 'req-e2e-1'
      // 协调器当前把归属 Task 定为「<项目>:task:<requestId>」占位（run.ts，主控合并时接真实 Task）。
      // 端到端验证把真实 Task 的 id 改成该占位值：端口收到的就是协调器原样传来的 taskId。
      const placeholder = `${fx.projectId}:task:${requestId}`
      renameTaskId(fx.store, fx.taskId, placeholder)
      const taskId = placeholder

      const registry = createFixtureRegistry({}).registry
      const kit = delegationKit('cli_codex')
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(registry, kit, items)
      const grant = new AuthorityGrant(fx.projectId, {
        executors: ['shot.plan@1.0.0'],
        capabilities: ['agent_session_execution']
      })
      const coordinator = new WorkflowRunCoordinator({
        registry,
        grant,
        port: fx.port,
        receiptStore: fx.receiptStore
      })
      const assoc = coordinator.startRun({
        projectId: fx.projectId,
        requestId,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      expect(assoc.taskId).toBe(taskId)
      await coordinator.waitUntilQuiescent(assoc.runId)

      const status = coordinator.status(assoc.runId)
      expect(status.items[0]!.state).toBe('completed')
      expect(status.items[0]!.outputs).toEqual({ answer: '端到端摘要' })
      // 回执引用 → operationKey → 回执里保存执行引用（agent run id）
      const receiptKey = status.items[0]!.receiptRefs?.['delegate']
      expect(receiptKey).toBeTruthy()
      const receipt = fx.receiptStore.lookup(receiptKey!)
      expect(receipt.status).toBe('recorded')
      expect(receipt.status === 'recorded' ? receipt.receipt.executionRef : undefined).toBeTruthy()
      const executionRef = receipt.status === 'recorded' ? receipt.receipt.executionRef! : ''
      const run = fx.store.getAgentRun(executionRef)
      expect(run?.status).toBe('succeeded')
      expect(run?.runtimeId).toBe('cli_codex')
      expect(run?.taskId).toBe(taskId)
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls[0]!.text).toContain('读输入并返回一句只读摘要')
    } finally {
      fx.dispose()
    }
  })

  it('拒绝场景：端口调用前拒绝后，协调器留下一笔 intent_only（已知集成缺口，run.ts 由主控接手）', async () => {
    const fx = setup()
    try {
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0
      })
      seedVerified(fx, 'cli_codex')
      const requestId = 'req-e2e-2'
      const placeholder = `${fx.projectId}:task:${requestId}`
      renameTaskId(fx.store, fx.taskId, placeholder)

      const registry = createFixtureRegistry({}).registry
      const kit = delegationKit('cli_codex')
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(registry, kit, items)
      const grant = new AuthorityGrant(fx.projectId, {
        executors: ['shot.plan@1.0.0'],
        capabilities: ['agent_session_execution']
      })
      const coordinator = new WorkflowRunCoordinator({
        registry,
        grant,
        port: fx.port,
        receiptStore: fx.receiptStore
      })
      // 运行启动之后撤销费用授权：端口在真正调用前拒绝
      const assoc = coordinator.startRun({
        projectId: fx.projectId,
        requestId,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      // startRun 返回后、图的微任务真正调用端口之前同步撤销授权：端口在调用发出之前拒绝
      revokeCostAuthorization(fx.store, fx.projectId, '测试撤权')
      await coordinator.waitUntilQuiescent(assoc.runId)

      const status = coordinator.status(assoc.runId)
      expect(status.items[0]!.state).toBe('failed')
      expect(status.items[0]!.error).toContain('COST_AUTHORIZATION_REVOKED')
      // 已知集成缺口：意图已落、回执没有回——留下一笔 intent_only，宿主（run.ts）需在对账路径处理
      const intents = fx.receiptStore.listIntents().filter((intent) => intent.runId === assoc.runId)
      expect(intents.length).toBe(1)
      expect(fx.receiptStore.lookup(intents[0]!.operationKey).status).toBe('intent_only')
      expect(status.items[0]!.unresolvedCalls).toEqual([intents[0]!.operationKey])
      // 端口侧没有开会话、没有留运行
      expect(fx.drivers).toHaveLength(0)
      expect(fx.store.listAgentRuns(placeholder)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })
})
