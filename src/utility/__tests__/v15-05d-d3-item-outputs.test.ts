/**
 * 05D D3 · D3-1：条目输出落库（05D 规格 §9「运行交付」）。
 *
 * 协调器结算条目时，把 Kit outputs 声明的输出（输出名、端口 Schema、内容摘要、字节数、规范化值）
 * 与条目状态在同一个事务里写进 workflow_item_outputs（迁移 42）：
 * - 输出内容不再只存在于推进实例的内存里——D3-2 的资产登记从这份落库数据幂等重试，不重跑付费节点；
 * - 同一（运行、条目、输出键）只写一行，同键不同摘要报冲突；
 * - 状态写不进去时输出也不落库（同一事务回滚），条目按失败处置；
 * - 没有注入 ProjectArtifactStore 的装配（生产现状）既有行为不变：状态投影照旧，输出落库是新增副作用。
 * 全程假驱动，零真实调用。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { parseProposedExecution } from '../../shared/execution'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import {
  listWorkflowItemOutputs,
  listWorkflowItemOutputsOfItem,
  persistWorkflowItemOutputs,
  registerWorkflowRun
} from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { disposeProjectWorkflowHost, getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { buildWorkflowRunPlan, type WorkflowRunPlan } from '../executor/workflow-kit-service'
import { workflowAuthorityFor } from '../executor/workflow-start'
import { canonicalJson, digestOf } from '../workflow/canonical'
import { confirmPlan, type ConfirmedPlan, type RunItemSpec } from '../workflow/confirmation'

const tempDirs: string[] = []

async function waitFor(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Reply = (text: string, options: AgentPromptOptions) => AgentPromptResult | Promise<AgentPromptResult>

function isExtractPrompt(text: string): boolean {
  return text.includes('提取事实')
}

const REPORT = '简报：「样本组共 20 人」，出处见材料 A 第 1 页。'

function stepReply(text: string): AgentPromptResult {
  const body = isExtractPrompt(text)
    ? { facts: '样本组共 20 人（材料 A 第 1 页）' }
    // compose 的 report 在登记交付时执行 Kit 的输出检查（引用要在输入材料里找得到）：
    // 假驱动的回话带上材料里原样可找到的引用
    : { report: REPORT }
  return { stopReason: 'end_turn', text: JSON.stringify(body) }
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: Reply
  ) {}

  get sessionId(): string {
    return `d3-${FakeDriver.sequence++}`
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
  readonly drivers: FakeDriver[]
  readonly dataDir: string
  readonly projectId: string
  readonly deps: WorkflowHostDeps
  readonly dispose: () => void
}

function setup(reply: Reply = stepReply): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d3-outputs-'))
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
  const project = store.createProject({ name: '05D D3 输出落库', category: 'SaaS' })
  const deps: WorkflowHostDeps = {
    registry: new ExecutorRegistry(),
    sessions: service,
    dataDir: dir,
    authorityFor: (projectId) => workflowAuthorityFor(store, projectId)
  }
  return {
    store,
    service,
    drivers,
    dataDir: dir,
    projectId: project.id,
    deps,
    dispose: () => {
      disposeProjectWorkflowHost(store)
      service.closeAll()
      store.close()
    }
  }
}

function readyRuntime(fx: Fixture): void {
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
  const fingerprint = fx.service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('cli_codex 不是会话驱动')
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

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'

function workflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: LITERAL } },
      selectionReason: '用户明确要求复用双步骤简报流程'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function workflowTask(fx: Fixture, title = '输出落库'): Task {
  return fx.store.createTask({
    projectId: fx.projectId,
    title,
    taskType: 'general',
    agentRole: 'research',
    execution: workflowExecution()
  })
}

/** 启动用的三件套：Kit 原文、冻结条目清单与确认快照（与启动路径同一套函数算出来）。 */
interface PreparedStart {
  readonly kit: WorkflowRunPlan['kit']
  readonly items: WorkflowRunPlan['items']
  readonly confirmed: ConfirmedPlan
}

function preparedOf(fx: Fixture, task: Task): PreparedStart {
  const plan = buildWorkflowRunPlan(fx.store, fx.projectId, task.execution!, task.title)
  return { kit: plan.kit, items: plan.items, confirmed: confirmPlan(plan.trial) }
}

/** 摆一行已登记的运行（不经协调器），供纯落库函数的用例使用。 */
function craftRun(
  fx: Fixture,
  task: Task,
  options: { runTag?: string } = {}
): { runId: string; itemIds: string[] } {
  const plan = buildWorkflowRunPlan(fx.store, fx.projectId, task.execution!, task.title)
  const confirmed = confirmPlan(plan.trial)
  const runId = `${fx.projectId}:research-report:${task.id}:${options.runTag ?? 'run'}`
  const registered = registerWorkflowRun(fx.store, {
    id: runId,
    projectId: fx.projectId,
    taskId: task.id,
    requestId: `${runId}:req`,
    requestDigest: `digest-${runId}`,
    kitId: plan.kit.id,
    kitVersion: plan.kit.version,
    planHash: confirmed.planHash,
    revision: 1,
    leaseOwner: 'd3-test',
    kit: plan.kit,
    items: plan.items,
    modelConfig: null,
    budget: null,
    confirmed,
    goal: task.title
  })
  if (!registered.ok) throw new Error('运行应当能登记')
  return { runId, itemIds: plan.items.map((item) => item.itemId) }
}

describe('05D D3 · D3-1 条目输出落库', () => {
  beforeEach(() => {
    process.env[WORKFLOW_KIT_START_ENV] = '1'
  })

  afterEach(() => {
    delete process.env[WORKFLOW_KIT_START_ENV]
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })

  it('真实运行的条目结算：输出（名、Schema、摘要、字节数、值）与状态一起落库，没有注入产物登记处也一样', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const task = workflowTask(fx)
      // 生产装配没有 artifactsFor：协调器不注入 ProjectArtifactStore，输出落库不依赖它
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      const prepared = preparedOf(fx, task)
      const association = host.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'd3-outputs-1',
        kit: prepared.kit,
        confirmed: prepared.confirmed,
        items: prepared.items,
        goal: task.title,
        taskId: task.id
      })
      await waitFor(() => {
        const batch = host.coordinator.status(association.runId).batchStatus
        return batch === 'succeeded' || batch === 'failed'
      })
      const status = host.coordinator.status(association.runId)
      expect(status.batchStatus).toBe('succeeded')
      expect(fx.drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(2)

      // 落库的输出：只有 Kit outputs 声明的那份，值、Schema、摘要、字节数都在
      const rows = listWorkflowItemOutputs(fx.store, association.runId)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        runId: association.runId,
        revision: 1,
        itemId: status.items[0]!.itemId,
        outputKey: 'report',
        portSchema: 'string',
        assetId: null,
        assetVersion: null
      })
      expect(rows[0]!.sha256).toBe(digestOf(REPORT))
      expect(rows[0]!.byteLength).toBe(canonicalJson(REPORT).length)
      expect(JSON.parse(rows[0]!.valueJson)).toBe(REPORT)
      // 条目状态与输出是同一事务写进来的两面：状态已完成
      expect(fx.store.listWorkflowItems(association.runId).map((item) => item.state)).toEqual(['completed'])
    } finally {
      fx.dispose()
    }
  })

  it('同一事务：条目行被丢掉时状态写不进去，输出也不落库（整体回滚），条目按失败处置且重试不再发起调用', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup(async (text) => {
      if (isExtractPrompt(text)) await gate
      return stepReply(text)
    })
    try {
      readyRuntime(fx)
      const task = workflowTask(fx, '事务回滚')
      const host = getProjectWorkflowHost(fx.store, fx.projectId, fx.deps)
      const prepared = preparedOf(fx, task)
      const association = host.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'd3-outputs-rollback',
        kit: prepared.kit,
        confirmed: prepared.confirmed,
        items: prepared.items,
        goal: task.title,
        taskId: task.id
      })
      // 第一步调用进行中时把条目行从库里删掉（只可能来自直接改库的异常）
      await waitFor(() => fx.drivers.flatMap((driver) => driver.promptCalls).length === 1)
      fx.store.db.prepare('DELETE FROM workflow_items WHERE run_id = ?').run(association.runId)
      release()
      await waitFor(() => host.coordinator.status(association.runId).batchStatus !== 'running')
      const status = host.coordinator.status(association.runId)
      expect(status.batchStatus).toBe('failed')
      expect(status.items[0]!.state).toBe('failed')
      expect(status.items[0]!.error).toContain('写不进去')
      // 输出与状态同事务：状态写不进去，输出一行都不留
      expect(listWorkflowItemOutputs(fx.store, association.runId)).toHaveLength(0)
      // 失败条目重试：投影行不在，重试在派发前就被同一个事实拦下——不发起新的 Agent 调用，输出也不落
      const callsBefore = fx.drivers.flatMap((driver) => driver.promptCalls).length
      expect(() => host.coordinator.retryItem(association.runId, status.items[0]!.itemId))
        .toThrow(/写不进去/)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fx.drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(callsBefore)
      expect(listWorkflowItemOutputs(fx.store, association.runId)).toHaveLength(0)
    } finally {
      release()
      fx.dispose()
    }
  })

  it('落库写入本身幂等：同一候选重放只写一次，同键不同摘要报冲突并定位条目与输出键', () => {
    const fx = setup(() => {
      throw new Error('这一组用例不需要驱动')
    })
    try {
      const task = workflowTask(fx)
      const crafted = craftRun(fx, task)
      const itemId = crafted.itemIds[0]!
      const record = {
        outputKey: 'report',
        portSchema: 'string',
        sha256: digestOf(REPORT),
        byteLength: canonicalJson(REPORT).length,
        valueJson: canonicalJson(REPORT)
      }
      expect(persistWorkflowItemOutputs(fx.store, crafted.runId, 1, itemId, [record])).toEqual({
        written: ['report'],
        unchanged: []
      })
      // 重放：内容一致 → unchanged，不写第二行
      expect(persistWorkflowItemOutputs(fx.store, crafted.runId, 1, itemId, [record])).toEqual({
        written: [],
        unchanged: ['report']
      })
      expect(listWorkflowItemOutputsOfItem(fx.store, crafted.runId, itemId)).toHaveLength(1)
      // 同键不同摘要：冲突，原因带条目与输出键
      expect(() =>
        persistWorkflowItemOutputs(fx.store, crafted.runId, 1, itemId, [
          { ...record, sha256: digestOf('别的报告'), byteLength: canonicalJson('别的报告').length, valueJson: canonicalJson('别的报告') }
        ])
      ).toThrow(new RegExp(`条目 ${itemId} 输出「report」`))
      // 另一个条目写同名输出：不冲突（条目是候选身份的一部分）
      expect(persistWorkflowItemOutputs(fx.store, crafted.runId, 1, 'item-other', [record]).written).toEqual(['report'])
    } finally {
      fx.dispose()
    }
  })
})
