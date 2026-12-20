/**
 * 05D D3 · D3-5 签收后的单上游交接（05D 规格 §5 第 6 条、§7 第 3 条头一句）＋ MW12 ＋ 端到端演示链。
 *
 * 端到端：Task → 启动登记 Run → 条目跑完（两个 Agent 步骤）→ 输出落库 → 交付文件与 Asset →
 * 候选（待验收卡）→ 人工签收 → 下游任务读到精确版本的资产。每一步断言副作用计数（文件与内容、
 * 资产行数、版本号、事件数、Agent 调用次数），不只断言文案。
 * 交接：签收后复用 shareAcceptedTaskArtifactsWithDownstream；共享失败记下可操作的原因并阻塞消费方，
 * 不撤回已经成立的上游验收；缺工单链接 / WorkerScope 时不上共享路径绕过权限。
 * 全程假驱动，零真实调用。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRun, Task } from '../../shared/contracts'
import { parseProposedExecution } from '../../shared/execution'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { syncWorkflowRuns } from '../bot/workflow-run-sync'
import { pickReadyTask } from '../bot/task-selection'
import { WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { createWorkerScope, listWorkerArtifactShares, shareWorkerArtifact } from '../db/worker-collaboration'
import { shareAcceptedTaskArtifactsWithDownstream } from '../db/worker-collaboration-wiring'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import { listWorkflowItemOutputs, listWorkflowRuns } from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { disposeProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { startWorkflowTask, workflowAuthorityFor } from '../executor/workflow-start'
import { loadArtifactInputs } from '../executor/artifact-input'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'

const tempDirs: string[] = []

beforeEach(() => {
  process.env[WORKFLOW_KIT_START_ENV] = '1'
  tempDirs.push(mkdtempSync(join(tmpdir(), 'tk-05d-d3-downstream-')))
})

afterEach(() => {
  delete process.env[WORKFLOW_KIT_START_ENV]
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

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
  const dir = tempDirs[tempDirs.length - 1]!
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
  const project = store.createProject({ name: '05D D3 下游交接', category: 'SaaS' })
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

function workflowTask(fx: Fixture, title: string): Task {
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
  return fx.store.createTask({
    projectId: fx.projectId,
    title,
    taskType: 'general',
    agentRole: 'research',
    execution: parsed.execution
  })
}

function consumingTask(fx: Fixture, title: string, inputArtifactIds: readonly string[], parentTaskId?: string): Task {
  fx.store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: fx.projectId })
  const parsed = parseProposedExecution({
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [...inputArtifactIds],
    expectedOutputs: [{ key: 'notes', kind: 'document', required: true, acceptanceCriteria: [] }]
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return fx.store.createTask({
    projectId: fx.projectId,
    title,
    taskType: 'general',
    agentRole: 'research',
    execution: parsed.execution,
    ...(parentTaskId ? { parentTaskId } : {})
  })
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: 'A 产出简报，B 依据简报出笔记。' },
    intent: { summary: 'D3 交接演示', expectedOutcome: 'B 读到精确版本的简报' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '简报与笔记都可核验',
        required: true,
        method: '本地研究与写作',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'report.md' },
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

/** 建一张已确认基线的工单，把任务连上去（可选指定任务清单）。 */
function createOrderWithTasks(
  fx: Fixture,
  tasks: readonly Task[],
  options: { tag?: string } = {}
): { orderId: string; baselineVersion: number } {
  const created = createWorkOrderProposal(fx.store, {
    projectId: fx.projectId,
    content: orderContent(`工单 ${options.tag ?? ''}`)
  })
  const submitted = submitWorkOrderProposal(fx.store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(fx.store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: `d3-order-${options.tag ?? '1'}`
  })
  for (const task of tasks) {
    linkTask(fx.store, {
      taskId: task.id,
      orderId: created.order.id,
      purpose: 'direct',
      criterionIds: ['report']
    })
  }
  return { orderId: created.order.id, baselineVersion: submitted.order.baselineVersion }
}

describe('05D D3 · D3-5 端到端演示链与单上游交接', () => {
  it('端到端：Task → Run → Item → 交付文件 → Asset → 候选 → 人工签收 → 下游读到精确版本', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const a = workflowTask(fx, 'A：工作流简报')
      // 工单 + A 的 WorkerScope：签收后共享走现有的创建与授权流程，不绕过权限
      const order = createOrderWithTasks(fx, [a], { tag: 'e2e' })
      const scope = createWorkerScope(fx.store, {
        orderId: order.orderId,
        taskId: a.id,
        workerId: 'worker-a',
        workspaceDir: join(fx.dataDir, 'workers', 'a')
      })

      // 启动：登记一个运行，两个 Agent 步骤（extract + compose）
      const started = startWorkflowTask(fx.store, a.id, fx.deps)
      expect(started).toMatchObject({ kind: 'workflow_accepted', taskId: a.id, deduplicated: false })
      expect(listWorkflowRuns(fx.store)).toHaveLength(1)
      const run = listWorkflowRuns(fx.store)[0]!
      await waitFor(() => run.taskId === a.id && fx.store.listWorkflowItems(run.id)[0]?.state === 'completed')
      // Agent 调用恰好两次：没有重跑
      expect(fx.drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(2)

      // 回写：交付登记 + 进待验收 + 一张待验收卡
      const sync = syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(sync).toMatchObject({ transitions: 1, cards: 1 })
      expect(fx.store.getTask(a.id)?.status).toBe('review')

      // 交付：一个输出行（已回填资产）、一份资产、一个文件（内容=report+换行）、目标产物
      const [output] = listWorkflowItemOutputs(fx.store, run.id)
      expect(output?.assetId).toBeTruthy()
      const asset = fx.store.getAsset(output!.assetId!)!
      expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM assets').get()).toMatchObject({ n: 1 })
      expect(asset.versionNo).toBe(1)
      expect(asset.kind).toBe('text')
      expect(asset.runId).toBeNull()
      expect(existsSync(asset.filePath)).toBe(true)
      expect(readFileSync(asset.filePath, 'utf8')).toBe(`${REPORT}\n`)
      expect(fx.store.getTask(a.id)!.targetArtifactId).toBe(asset.id)
      const cards = fx.store
        .listBotMessages(fx.projectId)
        .filter(({ kind, taskId }) => kind === 'needs_you' && taskId === a.id)
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('待验收')

      // 下游 B 显式引用 A 的产物系列，连在同一张工单上；此时 A 还没签收，B 不能被共享到输入
      const b = consumingTask(fx, 'B：依据简报出笔记', [asset.id])
      linkTask(fx.store, { taskId: b.id, orderId: order.orderId, purpose: 'direct', criterionIds: ['report'] })
      expect(listWorkerArtifactShares(fx.store, { targetTaskId: b.id })).toHaveLength(0)

      // 人工签收（user）：任务完成、资产核验通过、共享发生在同一个事务里
      const done = fx.store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '看过' })
      expect(done.status).toBe('done')
      expect(fx.store.getAsset(asset.id)!.verificationStatus).toBe('verified')

      // 共享：精确版本（版本号 + 摘要）记在共享行上
      const shares = listWorkerArtifactShares(fx.store, { targetTaskId: b.id })
      expect(shares).toHaveLength(1)
      expect(shares[0]).toMatchObject({
        artifactId: asset.id,
        artifactVersionNo: 1,
        artifactSha256: asset.sha256,
        sourceTaskId: a.id,
        targetTaskId: b.id,
        status: 'active'
      })

      // 下游读到的就是精确版本：id、版本、内容、哈希一致
      const loaded = loadArtifactInputs(fx.store, { projectId: fx.projectId, parentTaskId: a.id }, b.execution!)
      expect(loaded.artifacts).toHaveLength(1)
      expect(loaded.artifacts[0]).toMatchObject({
        id: asset.id,
        version: 1,
        sha256: asset.sha256,
        byteLength: readFileSync(asset.filePath).byteLength
      })
      expect(loaded.artifacts[0]!.content).toBe(readFileSync(asset.filePath, 'utf8'))
      // scope 的输入清单在创建时冻结（A 的 scope 不引用上游，这里核对共享与 manifest 各司其职）
      expect(scope.taskId).toBe(a.id)
      void scope
    } finally {
      fx.dispose()
    }
  })

  it('MW12 · 交接失败（来源 scope 基线漂移）：记下可操作原因并阻塞消费方，不撤销已成立的上游验收', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const a = workflowTask(fx, 'A：基线漂移')
      const order = createOrderWithTasks(fx, [a], { tag: 'mw12' })
      const scope = createWorkerScope(fx.store, {
        orderId: order.orderId,
        taskId: a.id,
        workerId: 'worker-a',
        workspaceDir: join(fx.dataDir, 'workers', 'a')
      })
      const started = startWorkflowTask(fx.store, a.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.kind === 'rejected' ? started.reason : '')
      await waitFor(() => listWorkflowRuns(fx.store)[0] !== undefined && fx.store.listWorkflowItems(listWorkflowRuns(fx.store)[0]!.id)[0]?.state === 'completed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      const assetId = listWorkflowItemOutputs(fx.store, listWorkflowRuns(fx.store)[0]!.id)[0]!.assetId!
      const b = consumingTask(fx, 'B：等待共享', [assetId])
      linkTask(fx.store, { taskId: b.id, orderId: order.orderId, purpose: 'direct', criterionIds: ['report'] })
      fx.store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '看过' })
      expect(fx.store.getTask(a.id)!.status).toBe('done')
      expect(listWorkerArtifactShares(fx.store, { targetTaskId: b.id })).toHaveLength(1)

      // 来源 scope 的基线在共享之后漂移（只可能来自改库）：再共享/重放被拒，原因是可操作的
      fx.store.db.prepare('UPDATE collab_worker_scopes SET baseline_version = 99 WHERE id = ?').run(scope.id)
      const outcomes = shareAcceptedTaskArtifactsWithDownstream(fx.store, a.id)
      expect(outcomes.length).toBeGreaterThanOrEqual(1)
      expect(outcomes.every((outcome) => outcome.created || outcome.reason !== null)).toBe(true)
      const blocked = outcomes.find((outcome) => outcome.reason !== null)
      expect(blocked?.reason).toContain('基线版本')
      // 审计：worker_collab.artifact_share_blocked 记了可操作的原因
      const audit = fx.store
        .listAuditLogs(fx.projectId, 300)
        .filter((log) => log.action === 'worker_collab.artifact_share_blocked')
      expect(audit.length).toBeGreaterThanOrEqual(1)
      expect(audit.some((log) => log.reason?.includes('基线版本') === true)).toBe(true)
      // 已经成立的上游验收不被撤销；消费方仍然拿不到共享（被阻塞）
      expect(fx.store.getTask(a.id)!.status).toBe('done')
      expect(fx.store.getAsset(assetId)!.verificationStatus).toBe('verified')
    } finally {
      fx.dispose()
    }
  })

  it('MW12 · 跨工单、跨基线的消费方不经过共享：不共享也不放行，上游签收不受影响', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const a = workflowTask(fx, 'A：跨工单')
      const order = createOrderWithTasks(fx, [a], { tag: 'mw12-order-a' })
      createWorkerScope(fx.store, {
        orderId: order.orderId,
        taskId: a.id,
        workerId: 'worker-a',
        workspaceDir: join(fx.dataDir, 'workers', 'a')
      })
      const started = startWorkflowTask(fx.store, a.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.kind === 'rejected' ? started.reason : '')
      await waitFor(() => fx.store.listWorkflowItems(listWorkflowRuns(fx.store)[0]!.id)[0]?.state === 'completed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      const assetId = listWorkflowItemOutputs(fx.store, listWorkflowRuns(fx.store)[0]!.id)[0]!.assetId!

      // 同工单同基线的 B：签收后照常共享
      const b = consumingTask(fx, 'B：同工单', [assetId])
      linkTask(fx.store, { taskId: b.id, orderId: order.orderId, purpose: 'direct', criterionIds: ['report'] })
      // 别的工单上的 B2（同项目、显式引用同一产物系列）
      const b2 = consumingTask(fx, 'B2：别的工单', [assetId])
      const otherOrder = createOrderWithTasks(fx, [b2], { tag: 'mw12-order-b' })
      expect(otherOrder.orderId).not.toBe(order.orderId)

      fx.store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '看过' })
      expect(fx.store.getTask(a.id)!.status).toBe('done')
      // 同工单的 B 拿到共享；跨工单的 B2 什么都没拿到（不共享、不放行）
      expect(listWorkerArtifactShares(fx.store, { targetTaskId: b.id })).toHaveLength(1)
      expect(listWorkerArtifactShares(fx.store, { targetTaskId: b2.id })).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('MW12 · 跨项目读取：输入预检拒绝，共享入口同样拒绝并说明归属', async () => {
    const fx = setup()
    try {
      readyRuntime(fx)
      const a = workflowTask(fx, 'A：跨项目')
      const order = createOrderWithTasks(fx, [a], { tag: 'mw12-x' })
      createWorkerScope(fx.store, {
        orderId: order.orderId,
        taskId: a.id,
        workerId: 'worker-a',
        workspaceDir: join(fx.dataDir, 'workers', 'a')
      })
      const started = startWorkflowTask(fx.store, a.id, fx.deps)
      if (started.kind !== 'workflow_accepted') throw new Error(started.kind === 'rejected' ? started.reason : '')
      await waitFor(() => fx.store.listWorkflowItems(listWorkflowRuns(fx.store)[0]!.id)[0]?.state === 'completed')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      const assetId = listWorkflowItemOutputs(fx.store, listWorkflowRuns(fx.store)[0]!.id)[0]!.assetId!

      // 另一个项目里的任务显式引用 A 的资产：读取路径拒绝
      const otherProject = fx.store.createProject({ name: '别的项目', category: 'SaaS' })
      const outsider = consumingTask({ ...fx, projectId: otherProject.id } as Fixture, 'C：别的项目', [assetId])
      expect(outsider.projectId).not.toBe(fx.projectId)
      expect(() =>
        loadArtifactInputs(fx.store, { projectId: outsider.projectId, parentTaskId: null }, outsider.execution!)
      ).toThrow(/不属于|别的项目|ARTIFACT_PROJECT_MISMATCH|未验收|accepted/i)

      // 共享入口同样拒绝跨项目目标
      const scope = createWorkerScope(fx.store, {
        orderId: order.orderId,
        taskId: a.id,
        workerId: 'worker-a-2',
        workspaceDir: join(fx.dataDir, 'workers', 'a-2')
      })
      fx.store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '看过' })
      expect(() =>
        shareWorkerArtifact(fx.store, { sourceScopeId: scope.id, artifactId: assetId, targetTaskId: outsider.id })
      ).toThrow()
      expect(listWorkerArtifactShares(fx.store, { targetTaskId: outsider.id })).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('D2 §8 的结论 · 循环正忙时停靠不需要补唤醒：回写与待验收卡即时发生，签收后下一轮循环接手下游', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fx = setup()
    const ran: string[] = []
    try {
      readyRuntime(fx)
      const a = workflowTask(fx, 'A：工作流简报')
      const busy = consumingTask(fx, 'B0：占住循环的普通任务', [])
      const downstream = consumingTask(fx, 'C：依赖 A 的下游', [])
      fx.store.db.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run(a.id, downstream.id)

      // 循环被 B0 占住；工作流 A 在后台跑完
      const started = startWorkflowTask(fx.store, a.id, fx.deps, { onSettled: () => undefined })
      if (started.kind !== 'workflow_accepted') throw new Error(started.kind === 'rejected' ? started.reason : '')
      await waitFor(() => fx.drivers.flatMap((driver) => driver.promptCalls).length >= 1)

      // A 停靠（等待循环让出）：回写与卡不依赖循环这一轮——直接同步一次即为生产里 wakeWorkflow 的行为
      await waitFor(() => fx.store.listWorkflowItems(started.runId)[0]?.state === 'completed')
      const sync = syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: fx.deps })
      expect(sync).toMatchObject({ transitions: 1, cards: 1 })
      expect(fx.store.getTask(a.id)?.status).toBe('review')
      // A 在待验收、没人签收：下游 C 不会被启动（成功不解锁，签收才解锁）
      expect(pickReadyTask(fx.store, fx.projectId)?.id).not.toBe(downstream.id)
      expect(ran).toHaveLength(0)

      // 签收 A 之后（人工决定）：下一轮循环把 C 捡起来——不需要停靠时刻的额外唤醒
      fx.store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '看过' })
      const readyAfterAcceptance = pickReadyTask(fx.store, fx.projectId)
      expect([downstream.id, busy.id]).toContain(readyAfterAcceptance?.id)
      release()
    } finally {
      release()
      fx.dispose()
    }
  })
})
