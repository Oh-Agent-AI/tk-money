/**
 * V1.5-05C（C4 / AT09）· 在调用进行时暂停、取消并模拟迟到回执（05 规格「本轮验收」）。
 *
 * 「不再派工，迟到证据可对账，不覆盖新状态。」在协调器 + 真实委派端口（假驱动）的层面做，
 * 沿用 v15-05a-coordinator-integration 的装配。三组时序：
 * - 调用进行时取消：在途调用返回后，后续步骤与新的委派都不发生；迟到的意图、停止阻断与
 *   费用凭证都留在账上可查，不是被静默丢弃；对账之前不能派生修订另起一笔；
 * - 「暂停」的对应物是停在审批：停靠后没有任何派工，过期候选的决定被拒时也不派工；
 * - 取消后派生新修订并推进，旧修订的那笔迟到回执这时才到：不覆盖新修订的条目状态、
 *   批次状态与产物登记（按 operationKey 与修订号隔离）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { clearAgentRunStopBlock } from '../db/agent-runs'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { listActualCosts, listProductionReservations, releaseReservation, setProductionBudget } from '../db/actual-costs'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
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

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type FakeReply = (
  text: string,
  options: AgentPromptOptions,
  driverIndex: number
) => AgentPromptResult | Promise<AgentPromptResult>

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly reply: FakeReply,
    private readonly index: number
  ) {}

  get sessionId(): string {
    return `native-05c-at09-${FakeDriver.sequence++}`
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
    return await this.reply(text, options, this.index)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function singleAgentKit(): WorkflowKit {
  return {
    id: 'at09-single',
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

/** 两个先后依赖的 agent 步骤：取消发生时能证明「后续步骤不再派工」。 */
function twoAgentKit(): WorkflowKit {
  return {
    id: 'at09-two-step',
    version: '0.1.0',
    inputs: {},
    steps: [
      {
        id: 'first',
        type: 'agent',
        in: {},
        goal: '第一步：只读摘要',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { report: 'string' }
      },
      {
        id: 'second',
        type: 'agent',
        in: { prior: 'first.report' },
        goal: '第二步：接着摘要再确认',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { final: 'string' }
      }
    ],
    outputs: { answer: 'second.final' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

/** agent → review → agent：审批决定提交之前第二步不得派工。 */
function pausingKit(): WorkflowKit {
  return {
    id: 'at09-pausing',
    version: '0.1.0',
    inputs: {},
    steps: [
      {
        id: 'first',
        type: 'agent',
        in: {},
        goal: '第一步：只读摘要',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { report: 'string' }
      },
      {
        id: 'gate',
        type: 'review',
        candidate: 'first.report',
        actions: ['approve', 'reject'],
        in: {},
        out: { decision: 'review.decision.v1' }
      },
      {
        id: 'second',
        type: 'agent',
        in: { prior: 'first.report', decision: 'gate.decision' },
        goal: '第二步：接着摘要再确认',
        requires: ['agent_session_execution'],
        runtime: 'cli_codex',
        out: { final: 'string' }
      }
    ],
    outputs: { answer: 'second.final' },
    acceptance: { required: ['answer'], mustPass: [] }
  } as WorkflowKit
}

interface Fixture {
  readonly store: AdeStore
  readonly service: AgentSessionService
  readonly port: WorkflowAgentDelegationPort
  readonly drivers: FakeDriver[]
  readonly receiptStore: ReceiptStore
  readonly artifacts: ProjectArtifactStore
  readonly projectId: string
  readonly taskId: string
  readonly registry: ReturnType<typeof createFixtureRegistry>['registry']
  readonly coordinator: WorkflowRunCoordinator
  readonly dispose: () => void
}

/**
 * 05A 的端到端装配：真实端口 + 真实 AgentSessionService + 假驱动。reply 按提示词内容
 * 决定回合结果；测试用 gates 控制哪一步停在半空。
 */
function setup(reply: FakeReply, billing: 'free' | 'pay_as_you_go' = 'free'): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05c-at09-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, reply, drivers.length)
      drivers.push(driver)
      return driver
    }
  })
  const port = new WorkflowAgentDelegationPort(store, service, dir)
  const project = store.createProject({ name: 'AT09 取消时序', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    taskType: 'research',
    title: 'AT09 的归属 Task',
    description: '协调器经真实端口委派。',
    agentRole: 'research'
  })
  const receiptStore = new ReceiptStore()
  const artifacts = new ProjectArtifactStore(project.id)
  const registry = createFixtureRegistry({}).registry
  const coordinator = new WorkflowRunCoordinator({
    registry,
    grant: new AuthorityGrant(project.id, {
      executors: ['shot.plan@1.0.0'],
      capabilities: ['agent_session_execution']
    }),
    port,
    store,
    artifacts,
    receiptStore
  })
  if (billing === 'pay_as_you_go') {
    // 按量付费：调用发出之前按单次可信上限预占；预占要求项目先有明确的日 / 月预算
    setProductionBudget(store, { projectId: project.id, dailyUsd: 50, monthlyUsd: 500 })
    confirmCostAuthorization(store, {
      projectId: project.id,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 5,
      perCallCapUsd: 1,
      perCallCapEvidenceRef: 'evidence:at09'
    })
  } else {
    confirmCostAuthorization(store, {
      projectId: project.id,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0
    })
  }
  const fingerprint = service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('cli_codex 不是会话驱动')
  recordRuntimeAdapterObservation(store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt: new Date().toISOString(),
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  }
  return {
    store,
    service,
    port,
    drivers,
    receiptStore,
    artifacts,
    projectId: project.id,
    taskId: task.id,
    registry,
    coordinator,
    dispose
  }
}

function startRun(
  fx: Fixture,
  kit: WorkflowKit,
  requestId: string,
  items: readonly { itemId: string; input: Record<string, unknown> }[] = [{ itemId: 'only', input: {} }]
): ReturnType<WorkflowRunCoordinator['startRun']> {
  const { confirmed } = planAndConfirm(fx.registry, kit, items)
  return fx.coordinator.startRun({
    projectId: fx.projectId,
    requestId,
    taskId: fx.taskId,
    kit,
    confirmed,
    items,
    modelConfig: RUN_DEFAULTS.modelConfig,
    budget: RUN_DEFAULTS.budget,
    goal: RUN_DEFAULTS.goal
  })
}

describe('V1.5-05C AT09 · 调用进行时取消：不再派工，迟到证据可对账', () => {
  it('在途调用返回后：后续步骤与新的委派都不发生；意图、停止阻断与费用凭证留在账上；派生被挡到对账之后', { timeout: 30_000 }, async () => {
    const gate = deferred<AgentPromptResult>()
    const fx = setup((text) => (text.includes('第一步') ? gate.promise : { stopReason: 'end_turn', text: '{"final":"不应发生"}' }))
    try {
      const assoc = startRun(fx, twoAgentKit(), 'at09-nodispatch')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      expect(fx.coordinator.status(assoc.runId).batchStatus).toBe('running')

      // 取消意图已落库、信号已发给端口：在途调用还在，批次是 cancelling
      fx.coordinator.cancelRun(assoc.runId)
      await waitFor(() => Boolean(fx.store.listAgentRuns(fx.taskId)[0]?.stopBlockedReason))
      expect(fx.coordinator.status(assoc.runId).batchStatus).toBe('cancelling')

      // 在途调用返回：回执按取消语义写完，条目停在 cancelled
      gate.resolve({ stopReason: 'end_turn', text: '{"report":"迟到的摘要"}' })
      await fx.coordinator.waitUntilQuiescent(assoc.runId)
      const status = fx.coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('cancelled')
      expect(status.items[0]!.state).toBe('cancelled')

      // 不再派工：第二步的委派与任何新调用都没有发生（Kit 有两个先后步骤，只发过一次提示词）
      expect(fx.drivers).toHaveLength(1)
      expect(fx.drivers[0]!.promptCalls).toHaveLength(1)

      // 迟到证据可对账：这笔调用只有意图没有回执，账本里查得到；对账之前不能派生修订另起一笔
      expect(status.items[0]!.unresolvedCalls).toHaveLength(1)
      const intentKey = status.items[0]!.unresolvedCalls![0]!
      expect(fx.receiptStore.lookup(intentKey).status).toBe('intent_only')
      const intents = fx.receiptStore.listIntents().filter((intent) => intent.runId === assoc.runId)
      expect(intents).toHaveLength(1)
      expect(intents[0]!.operationKey).toBe(intentKey)
      expect(() => fx.coordinator.deriveRun(assoc.runId, 'at09-nodispatch-rev2')).toThrow(
        /只有意图没有回执.*先对账再派生修订/
      )

      // 停止阻断与费用凭证都在账上可查：agent run 带着停止结果未核实的阻断；
      // 免费计费的委派也留了一笔 0 元凭证，evidenceRef 就是那笔 operationKey
      const delegatedRun = fx.store.listAgentRuns(fx.taskId)[0]!
      expect(delegatedRun.stopBlockedReason).toBeTruthy()
      expect(delegatedRun.status).not.toBe('succeeded')
      const costEntries = listActualCosts(fx.store, fx.projectId).filter((entry) => entry.evidenceRef === intentKey)
      expect(costEntries).toHaveLength(1)
      expect(costEntries[0]!.amount).toBe(0)
    } finally {
      fx.dispose()
    }
  })

  it('按量付费下调用进行时取消：预占保留待对账、不被释放；迟到的回执到达后绑定金额未知的凭证，仍然待对账', { timeout: 30_000 }, async () => {
    const gate = deferred<AgentPromptResult>()
    const fx = setup(() => gate.promise, 'pay_as_you_go')
    try {
      const assoc = startRun(fx, singleAgentKit(), 'at09-reserved')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      // 调用发出之前按单次上限预占
      const reserved = listProductionReservations(fx.store, fx.projectId)
      expect(reserved).toHaveLength(1)
      expect(reserved[0]).toMatchObject({ status: 'reserved', receiptId: null })

      fx.coordinator.cancelRun(assoc.runId)
      await waitFor(() => Boolean(fx.store.listAgentRuns(fx.taskId)[0]?.stopBlockedReason))
      // 取消不等于供应商没执行：预占原样保留，没有按「未扣费」释放
      expect(listProductionReservations(fx.store, fx.projectId)[0]!.status).toBe('reserved')

      gate.resolve({ stopReason: 'end_turn', text: '{"report":"迟到的摘要"}' })
      await fx.coordinator.waitUntilQuiescent(assoc.runId)
      const status = fx.coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('cancelled')
      const intentKey = status.items[0]!.unresolvedCalls![0]!
      // 费用预占的去向：同一笔操作键的预占留在账上等对账，没有结算，也没有第二笔预占。
      // 取消后的处置给这笔调用记了一张金额未知的凭证并绑到预占上：供应商可能执行过，
      // 预占不能再按「未扣费」释放，只能核实后按实际金额结算
      const after = listProductionReservations(fx.store, fx.projectId)
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({ status: 'reserved', operationKey: intentKey })
      expect(after[0]!.receiptId).toEqual(expect.any(String))
      const bound = listActualCosts(fx.store, fx.projectId).find((entry) => entry.id === after[0]!.receiptId)
      expect(bound).toMatchObject({ amountUsd: null, reservationId: after[0]!.id, evidenceRef: intentKey })
      expect(() => releaseReservation(fx.store, after[0]!.id, '声称未扣费')).toThrow(/凭证/)
    } finally {
      gate.resolve({ stopReason: 'end_turn', text: '{"report":"兜底放行"}' })
      fx.dispose()
    }
  })
})

describe('V1.5-05C AT09 · 派生的修订沿用归属 Task', () => {
  it('deriveRun 派生的修订挂在父运行的 Task 下：运行行带 task_id，agent 节点在同一个 Task 名下建子运行', async () => {
    const fx = setup(() => ({ stopReason: 'end_turn', text: '{"report":"摘要"}' }))
    try {
      const first = startRun(fx, singleAgentKit(), 'at09-derive-r1')
      await fx.coordinator.waitUntilQuiescent(first.runId)
      expect(fx.coordinator.status(first.runId).batchStatus).toBe('succeeded')

      const derived = fx.coordinator.deriveRun(first.runId, 'at09-derive-r2')
      expect(derived.revision).toBe(2)
      await fx.coordinator.waitUntilQuiescent(derived.runId)
      // 真实端口要求归属 Task 是真实存在的：派生的修订带着同一个 Task，委派才发得出去
      expect(fx.coordinator.status(derived.runId).batchStatus).toBe('succeeded')
      expect(fx.store.getWorkflowRun(derived.runId)?.taskId).toBe(fx.taskId)
      const delegated = fx.store.listAgentRuns(fx.taskId)
      expect(delegated).toHaveLength(2)
      expect(delegated.every((run) => run.status === 'succeeded')).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('父运行没有挂载 Task 时，派生的修订同样没有归属 Task', async () => {
    const fx = setup(() => ({ stopReason: 'end_turn', text: '{"report":"摘要"}' }))
    try {
      const kit = singleAgentKit()
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(fx.registry, kit, items)
      const parent = fx.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'at09-derive-unbound-r1',
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      // 没有归属 Task：真实端口在调用发出之前拒绝，条目失败
      await fx.coordinator.waitUntilQuiescent(parent.runId)
      expect(fx.coordinator.status(parent.runId).items[0]!.state).toBe('failed')

      const derived = fx.coordinator.deriveRun(parent.runId, 'at09-derive-unbound-r2')
      expect(derived.revision).toBe(2)
      await fx.coordinator.waitUntilQuiescent(derived.runId)
      expect(fx.store.getWorkflowRun(derived.runId)?.taskId).toBeNull()
      expect(fx.coordinator.status(derived.runId).items[0]!.state).toBe('failed')
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })
})

describe('V1.5-05C AT09 · 暂停（停在审批）不派工', () => {
  it('停在审批的运行没有任何派工；过期候选的决定被拒时也不派工；决定提交后才继续', async () => {
    const fx = setup((text) => ({
      stopReason: 'end_turn',
      text: text.includes('第二步') ? '{"final":"终稿摘要"}' : '{"report":"停靠前摘要"}'
    }))
    try {
      const assoc = startRun(fx, pausingKit(), 'at09-paused')
      // 第一步完成、条目停在审批：只有一次委派
      await fx.coordinator.waitUntilQuiescent(assoc.runId)
      const paused = fx.coordinator.status(assoc.runId)
      expect(paused.batchStatus).toBe('paused')
      expect(paused.items[0]!.state).toBe('waiting_review')
      expect(fx.drivers).toHaveLength(1)
      const digest = paused.items[0]!.pendingReview!.candidateDigest

      // 过期候选：决定被拒，仍然不派工
      const stale = fx.coordinator.submitDecision(assoc.runId, 'only', {
        action: 'approve',
        digest: 'stale-candidate-digest'
      })
      if (stale.status !== 'rejected') throw new Error(`过期候选应当被拒，实际 ${stale.status}`)
      expect(stale.reason).toBe('stale_candidate')
      await fx.coordinator.waitUntilQuiescent(assoc.runId)
      expect(fx.coordinator.status(assoc.runId).batchStatus).toBe('paused')
      expect(fx.drivers).toHaveLength(1)

      // 决定提交才继续：第二步开始委派并完成
      const accepted = fx.coordinator.submitDecision(assoc.runId, 'only', { action: 'approve', digest })
      expect(accepted.status).toBe('accepted')
      await waitFor(() => fx.drivers.length === 2)
      await fx.coordinator.waitUntilQuiescent(assoc.runId)
      expect(fx.coordinator.status(assoc.runId).batchStatus).toBe('succeeded')
    } finally {
      fx.dispose()
    }
  })
})

describe('V1.5-05C AT09 · 迟到回执不覆盖新修订', () => {
  it('取消后对账并派生新修订：旧修订的迟到回执在新修订推进中到达，不改动新修订的任何状态与产物', { timeout: 60_000 }, async () => {
    const gates = [deferred<AgentPromptResult>(), deferred<AgentPromptResult>()]
    // 按驱动序号路由：driver 0 是旧修订（r1）的委派，driver 1 是新修订（r2）的委派。
    // 两个修订共用同一份 Kit，提示词文字相同，不能按文字区分。
    const fx = setup((text, options, index) => (index === 0 ? gates[0].promise : gates[1].promise))
    try {
      // 旧修订（r1）：调用进行时取消
      const oldRun = startRun(fx, singleAgentKit(), 'at09-late-r1')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      const oldDelegatedId = fx.store.listAgentRuns(fx.taskId)[0]!.id
      fx.coordinator.cancelRun(oldRun.runId)
      await waitFor(() => Boolean(fx.store.getAgentRun(oldDelegatedId)?.stopBlockedReason))
      const oldStatus = fx.coordinator.status(oldRun.runId)
      expect(oldStatus.items[0]!.unresolvedCalls).toHaveLength(1)
      const oldKey = oldStatus.items[0]!.unresolvedCalls![0]!

      // 宿主对账：结论落回账本（这笔调用有了结论，不再是结果未明）
      fx.receiptStore.resolveIntent(oldKey, {
        note: '人工对账：取消后核实的结论，证据保留待查',
        resolvedAt: Date.now()
      })
      expect(fx.receiptStore.lookup(oldKey).status).toBe('not_executed')

      // REL-10：停止结果未核实的阻断解决前，同一归属 Task 拒绝新的委派——
      // 挂在同一 Task 上的新修订不会派工（AT34 的同一条规则在这里守住重派）
      const kit = singleAgentKit()
      const items = [{ itemId: 'only', input: {} }]
      const { confirmed } = planAndConfirm(fx.registry, kit, items)
      const blockedRevision = fx.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'at09-late-blocked',
        taskId: fx.taskId,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal,
        parent: { runId: oldRun.runId, revision: 1 }
      })
      expect(blockedRevision.revision).toBe(2)
      await fx.coordinator.waitUntilQuiescent(blockedRevision.runId)
      const blockedItem = fx.coordinator.status(blockedRevision.runId).items[0]!
      expect(blockedItem.state).toBe('failed')
      expect(blockedItem.error).toContain('[STOP_BLOCK_UNRESOLVED]')
      expect(fx.drivers).toHaveLength(1)

      // 新修订挂在另一个已验证承载 Task 上开始推进：第二个委派在途，「新的在跑」
      const freshTask = fx.store.createTask({
        projectId: fx.projectId,
        taskType: 'research',
        title: 'AT09 新修订的承载 Task',
        agentRole: 'research'
      })
      const newRun = fx.coordinator.startRun({
        projectId: fx.projectId,
        requestId: 'at09-late-r2',
        taskId: freshTask.id,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal,
        parent: { runId: oldRun.runId, revision: 1 }
      })
      expect(newRun.revision).toBe(2)
      expect(newRun.parentRunId).toBe(oldRun.runId)
      expect(newRun.runId).not.toBe(oldRun.runId)
      await waitFor(() => fx.drivers.length === 2 && fx.drivers[1]!.promptCalls.length === 1)
      expect(fx.coordinator.status(newRun.runId).batchStatus).toBe('running')

      // 旧修订的那笔迟到回执这时才到：端口按停止结果未核实处置，不作为成功登记
      gates[0].resolve({ stopReason: 'end_turn', text: '{"report":"旧修订迟到的回执"}' })
      await fx.coordinator.waitUntilQuiescent(oldRun.runId)

      // 旧修订：条目仍是取消，运行行不虚报成功，停止阻断保留，对账结论没有被改写
      const afterLate = fx.coordinator.status(oldRun.runId)
      expect(afterLate.batchStatus).toBe('cancelled')
      expect(afterLate.items[0]!.state).toBe('cancelled')
      expect(afterLate.items[0]!.artifactRefs).toBeUndefined()
      const oldDelegated = fx.store.getAgentRun(oldDelegatedId)!
      expect(oldDelegated.stopBlockedReason).toBeTruthy()
      expect(oldDelegated.status).not.toBe('succeeded')
      expect(fx.receiptStore.lookup(oldKey).status).toBe('not_executed')

      // 新修订推进中：批次还在 running，条目没有被旧修订的迟到回执改写
      const newStatusMidFlight = fx.coordinator.status(newRun.runId)
      expect(newStatusMidFlight.batchStatus).toBe('running')
      expect(newStatusMidFlight.items[0]!.state).toBe('running')

      // 新修订自己的委派完成：产物登记属于新修订，键与旧修订隔离
      gates[1].resolve({ stopReason: 'end_turn', text: '{"report":"新修订的摘要"}' })
      await fx.coordinator.waitUntilQuiescent(newRun.runId)
      const newStatus = fx.coordinator.status(newRun.runId)
      expect(newStatus.batchStatus).toBe('succeeded')
      expect(newStatus.items[0]!.state).toBe('completed')
      expect(newStatus.items[0]!.outputs).toEqual({ answer: '新修订的摘要' })
      expect(newStatus.items[0]!.artifactRefs!.length).toBe(1)
      const newKey = newStatus.items[0]!.receiptRefs!['delegate']!
      expect(newKey).not.toBe(oldKey)
      expect(fx.receiptStore.lookup(newKey).status).toBe('recorded')

      // 新修订的委派运行没有沾上旧修订的停止阻断
      const newDelegated = fx.store.listAgentRuns(freshTask.id)[0]!
      expect(newDelegated.stopBlockedReason ?? null).toBeNull()
      expect(newDelegated.status).toBe('succeeded')

      // 签收按各自 Task 上最近的一次运行判断：旧修订的迟到回执没有让它的 Task 变得可签收，
      // 新修订所在的 Task 以新修订为准
      expect(workflowAcceptanceRejectionReason(fx.store, fx.store.getTask(fx.taskId)!)).toMatch(
        new RegExp(`运行 ${blockedRevision.runId}（修订 r2）的批次状态是 failed`)
      )
      expect(workflowAcceptanceRejectionReason(fx.store, fx.store.getTask(freshTask.id)!)).toBeNull()
    } finally {
      gates[0].resolve({ stopReason: 'end_turn', text: '{"report":"兜底放行"}' })
      gates[1].resolve({ stopReason: 'end_turn', text: '{"report":"兜底放行"}' })
      fx.dispose()
    }
  })
})

describe('V1.5-05C AT09 / AT38 · 同一个 Task 上的修订替换', () => {
  it('旧修订取消、解除停止阻断后在同一个 Task 上派生新修订：旧修订的迟到回执不改写新修订，签收以新修订为准', { timeout: 60_000 }, async () => {
    const gates = [deferred<AgentPromptResult>(), deferred<AgentPromptResult>()]
    // 驱动 0 是旧修订（r1）的委派，驱动 1 是新修订（r2）的委派
    const fx = setup((text, options, index) => (index === 0 ? gates[0].promise : gates[1].promise))
    try {
      // 旧修订（r1）：调用进行时取消，运行时停没停下来确认不了 → 停止阻断
      const oldRun = startRun(fx, singleAgentKit(), 'at09-same-task-r1')
      await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
      const oldDelegatedId = fx.store.listAgentRuns(fx.taskId)[0]!.id
      fx.coordinator.cancelRun(oldRun.runId)
      await waitFor(() => Boolean(fx.store.getAgentRun(oldDelegatedId)?.stopBlockedReason))
      const oldKey = fx.coordinator.status(oldRun.runId).items[0]!.unresolvedCalls![0]!

      // 对账：这笔调用有了结论；人工核实运行时已经停手，解除停止阻断
      fx.receiptStore.resolveIntent(oldKey, { note: '对账：确认运行时已停止', resolvedAt: Date.now() })
      clearAgentRunStopBlock(fx.store, oldDelegatedId)
      expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(fx.taskId)!)).toBeNull()

      // 派生的修订挂在同一个 Task 上，这次派得出去：第二个委派在途
      const newRun = fx.coordinator.deriveRun(oldRun.runId, 'at09-same-task-r2')
      expect(newRun.revision).toBe(2)
      expect(fx.store.getWorkflowRun(newRun.runId)?.taskId).toBe(fx.taskId)
      await waitFor(() => fx.drivers.length === 2 && fx.drivers[1]!.promptCalls.length === 1)
      expect(fx.coordinator.status(newRun.runId).batchStatus).toBe('running')

      // 旧修订的迟到回执这时才到：旧修订仍是取消，新修订还在推进
      gates[0].resolve({ stopReason: 'end_turn', text: '{"report":"旧修订迟到的回执"}' })
      await fx.coordinator.waitUntilQuiescent(oldRun.runId)
      expect(fx.coordinator.status(oldRun.runId).batchStatus).toBe('cancelled')
      expect(fx.coordinator.status(newRun.runId).batchStatus).toBe('running')

      // 新修订完成：产物是新修订的
      gates[1].resolve({ stopReason: 'end_turn', text: '{"report":"新修订的摘要"}' })
      await fx.coordinator.waitUntilQuiescent(newRun.runId)
      const final = fx.coordinator.status(newRun.runId)
      expect(final.batchStatus).toBe('succeeded')
      expect(final.items[0]!.outputs).toEqual({ answer: '新修订的摘要' })
      expect(final.items[0]!.artifactRefs!.length).toBe(1)
      const old = fx.coordinator.status(oldRun.runId)
      expect(old.items[0]!.state).toBe('cancelled')
      expect(old.items[0]!.artifactRefs ?? []).toHaveLength(0)
      // 那次委派本身确实跑完了（迟到的回执到了、运行时也确认停手）：ADE 的账上如实记为 succeeded，
      // 但 Workflow 层的旧修订仍是取消、不登记产物——旧修订的结果没有被用上
      expect(fx.store.getAgentRun(oldDelegatedId)?.status).toBe('succeeded')
      expect(fx.store.getAgentRun(oldDelegatedId)?.stopBlockedReason ?? null).toBeNull()

      // 签收：同一个 Task 上两次运行，以最近的这一次（新修订）为准；旧修订已被取代，不单独拦
      expect(workflowAcceptanceRejectionReason(fx.store, fx.store.getTask(fx.taskId)!)).toBeNull()
    } finally {
      gates[0].resolve({ stopReason: 'end_turn', text: '{"report":"兜底放行"}' })
      gates[1].resolve({ stopReason: 'end_turn', text: '{"report":"兜底放行"}' })
      fx.dispose()
    }
  })
})
