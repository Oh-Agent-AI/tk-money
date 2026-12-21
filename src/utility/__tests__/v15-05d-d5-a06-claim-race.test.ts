import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Task, TaskExecution, TaskStatus } from '../../shared/contracts'
import { genericDocumentExecution, parseProposedExecution } from '../../shared/execution'
import type { PlanPatch } from '../../shared/manager-contracts'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { runWorkflowLoop } from '../bot/workflow'
import { applyPlanPatch, PlanPatchError } from '../coordinator/plan-patch'
import { WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'
import { newId } from '../db/store-shared'
import { insertWorkflowTaskStart, getWorkflowTaskStart } from '../db/workflow-task-starts'
import { runTaskExecutor } from '../executor/task-executor'
import { buildWorkflowRunPlan } from '../executor/workflow-kit-service'
import {
  resumeWorkflowTaskStarts,
  startWorkflowTask,
  workflowAuthorityFor
} from '../executor/workflow-start'
import {
  disposeProjectWorkflowHost,
  type WorkflowHostDeps
} from '../executor/workflow-host'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { confirmPlan, runRequestDigest } from '../workflow/confirmation'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const tempDirs: string[] = []
const stores: AdeStore[] = []
const cleanups: Array<() => void> = []
const originalWorkflowStart = process.env[WORKFLOW_KIT_START_ENV]

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  for (const store of stores.splice(0).reverse()) {
    try {
      store.close()
    } catch {
      // Already closed by the fixture cleanup.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (originalWorkflowStart === undefined) delete process.env[WORKFLOW_KIT_START_ENV]
  else process.env[WORKFLOW_KIT_START_ENV] = originalWorkflowStart
})

function workflowExecution(): TaskExecution {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: 'A06 测试材料：样本组共 20 人。' } },
      selectionReason: 'D5 A06 Workflow 原子领取'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

interface Fixture {
  readonly store: AdeStore
  readonly second: AdeStore
  readonly projectId: string
  readonly planId: string
  readonly dataDir: string
  readonly tasks: { readonly A: Task; readonly B: Task; readonly X: Task }
}

let fixtureSequence = 0

function setup(execution: TaskExecution = genericDocumentExecution(), status: TaskStatus = 'todo'): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-d5-a06-'))
  tempDirs.push(dataDir)
  const store = new AdeStore(join(dataDir, 'ade.sqlite'))
  stores.push(store)
  const project = store.createProject({
    name: 'D5 A06 原子领取',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  seedVerifiedCodexObservation(store)
  const A = store.createTask({
    projectId: project.id,
    title: 'A：已完成上游',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  store.transitionTask({ taskId: A.id, toStatus: 'done', actor: 'user', reason: 'A06 已完成上游' })
  const X = store.createTask({
    projectId: project.id,
    title: 'X：补丁新增未完成上游',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const B = store.createTask({
    projectId: project.id,
    title: 'B：竞争领取',
    taskType: 'general',
    agentRole: 'coordinator',
    dependsOnTaskIds: [A.id],
    execution
  })
  if (status !== 'todo') {
    store.transitionTask({ taskId: B.id, toStatus: status, actor: 'user', reason: `A06 历史状态 ${status}` })
  }
  const planId = `d5-a06-${fixtureSequence++}`
  savePlanConfirmation(store, planId, project.id, [A.id, B.id, X.id])
  savePlanTaskKeys(store, planId, [
    { taskKey: 'A', taskId: A.id },
    { taskKey: 'B', taskId: B.id },
    { taskKey: 'X', taskId: X.id }
  ])
  const second = new AdeStore(store.dbPath)
  stores.push(second)
  return { store, second, projectId: project.id, planId, dataDir, tasks: { A, B: store.getTask(B.id)!, X } }
}

function addBlockingDependency(fx: Fixture, store = fx.second): PlanPatch {
  const patch: PlanPatch = {
    planId: fx.planId,
    expectedVersion: 1,
    reason: 'A06：领取前加入新的阻塞上游',
    changes: [{ type: 'update_dependencies', taskKey: 'B', dependsOnKeys: ['A', 'X'] }]
  }
  applyPlanPatch(store, fx.projectId, patch)
  return patch
}

function addBlockingDependencyDirectly(fx: Fixture): void {
  fx.second.replaceTaskDependencies({
    projectId: fx.projectId,
    taskId: fx.tasks.B.id,
    dependencies: [
      { upstreamTaskId: fx.tasks.A.id, sourceMask: 1 },
      { upstreamTaskId: fx.tasks.X.id, sourceMask: 1 }
    ]
  })
}

type ContentField = 'description' | 'deliverable' | 'acceptanceCriteria'
const CONTENT_FIELDS: readonly ContentField[] = ['description', 'deliverable', 'acceptanceCriteria']

function changedContent(field: ContentField): string | string[] {
  return field === 'acceptanceCriteria'
    ? ['A06 新验收条件：必须引用锁定后的契约']
    : `A06 新${field === 'description' ? '描述' : '交付要求'}：不得执行旧内容`
}

function updatePendingContent(fx: Fixture, field: ContentField): void {
  applyPlanPatch(fx.second, fx.projectId, {
    planId: fx.planId,
    expectedVersion: 1,
    reason: `A06 只修改 ${field}，不改依赖边`,
    changes: [{
      type: 'update_pending_task',
      taskKey: 'B',
      patch: { [field]: changedContent(field) }
    }]
  })
}

function expectContentPatchRejectedAfterClaim(fx: Fixture, field: ContentField): PlanPatchError {
  let rejection: unknown
  try {
    updatePendingContent(fx, field)
  } catch (error) {
    rejection = error
  }
  expect(rejection).toBeInstanceOf(PlanPatchError)
  expect((rejection as PlanPatchError).code).toMatch(/PLAN_PATCH_TASK_(NOT_PENDING|ALREADY_STARTED|ALREADY_CLAIMED)/)
  expect(getPlanConfirmation(fx.second, fx.planId)?.version).toBe(1)
  expect(fx.second.listTaskDependencies(fx.tasks.B.id).map((dep) => dep.upstreamTaskId)).toEqual([fx.tasks.A.id])
  return rejection as PlanPatchError
}

function successfulCli(calls: () => void, beforeReply?: () => void): typeof runStructuredCli {
  return async <T>(req: StructuredCliRequest<T>): Promise<StructuredCliResult<T>> => {
    calls()
    beforeReply?.()
    const data = req.zodSchema.parse({ summary: 'A06 假执行器完成', body: 'A06 真实测试交付正文' })
    return {
      data,
      rawOutput: 'A06 真实测试交付正文',
      modelUsed: 'a06-fake-model',
      durationMs: 1
    }
  }
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: string[] = []
  private closed = false

  constructor(readonly driverOptions: unknown, readonly sessionId: string) {}

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'a06-fake-model' }
  }

  async prompt(text: string): Promise<AgentPromptResult> {
    this.promptCalls.push(text)
    const body = text.includes('提取事实')
      ? { facts: '样本组共 20 人' }
      : { report: '简报：样本组共 20 人，出处见 A06 测试材料。' }
    return { stopReason: 'end_turn', text: JSON.stringify(body) }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function workflowDeps(fx: Fixture): { deps: WorkflowHostDeps; drivers: FakeDriver[] } {
  process.env[WORKFLOW_KIT_START_ENV] = '1'
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(fx.store, {
    dataDir: fx.dataDir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, `a06-session-${drivers.length}`)
      drivers.push(driver)
      return driver
    }
  })
  confirmCostAuthorization(fx.store, {
    projectId: fx.projectId,
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0
  })
  const fingerprint = service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('A06 需要 cli_codex 会话适配器指纹')
  recordRuntimeAdapterObservation(fx.store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt: new Date().toISOString(),
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
  cleanups.push(() => {
    disposeProjectWorkflowHost(fx.store)
    service.closeAll()
  })
  return {
    deps: {
      registry: new ExecutorRegistry(),
      sessions: service,
      dataDir: fx.dataDir,
      authorityFor: (projectId) => workflowAuthorityFor(fx.store, projectId)
    },
    drivers
  }
}

function expectPatchRejectedAfterClaim(fx: Fixture): PlanPatchError {
  let rejection: unknown
  try {
    addBlockingDependency(fx)
  } catch (error) {
    rejection = error
  }
  expect(rejection).toBeInstanceOf(PlanPatchError)
  expect((rejection as PlanPatchError).code).toMatch(/PLAN_PATCH_TASK_(NOT_PENDING|ALREADY_STARTED|ALREADY_CLAIMED)/)
  expect(getPlanConfirmation(fx.second, fx.planId)?.version).toBe(1)
  expect(fx.second.listTaskDependencies(fx.tasks.B.id).map((dep) => dep.upstreamTaskId)).toEqual([fx.tasks.A.id])
  return rejection as PlanPatchError
}

describe('D5 A06 · 改边与真实宿主领取双向竞争', () => {
  it('普通手动领取：先改边则旧快照不能创建活动 Run 或调用模型', async () => {
    const fx = setup()
    let calls = 0
    let patches = 0
    await expect(runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 }),
      beforeClaim: () => {
        patches += 1
        addBlockingDependency(fx)
      }
    })).rejects.toThrow(/TASK_CLAIM_STALE/)

    expect(patches).toBe(1)
    expect(calls).toBe(0)
    expect(fx.store.getTask(fx.tasks.B.id)?.status).toBe('todo')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(0)
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
  })

  it('普通执行器保留 failed 历史状态入口：无竞争时仍可重试并完成', async () => {
    const fx = setup(genericDocumentExecution(), 'failed')
    let calls = 0
    const result = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 })
    })

    expect(calls).toBe(1)
    expect(result.run.status).toBe('succeeded')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(1)
  })

  it('显式重试共享最终门禁：已有失败账后改边，不创建第二次活动执行', async () => {
    const fx = setup()
    const previous = fx.store.createAgentRun({
      taskId: fx.tasks.B.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'user',
      status: 'failed',
      errorMessage: 'A06 上一次明确失败',
      costUsd: 0
    })
    let calls = 0

    await expect(runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      retryOfRunId: previous.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 }),
      beforeClaim: () => addBlockingDependencyDirectly(fx)
    })).rejects.toThrow(/TASK_CLAIM_STALE/)

    expect(calls).toBe(0)
    expect(fx.store.listAgentRuns(fx.tasks.B.id).map((run) => run.id)).toEqual([previous.id])
    expect(fx.store.listAgentRuns(fx.tasks.B.id).some((run) => run.status === 'running')).toBe(false)
    expect(fx.store.getTask(fx.tasks.B.id)?.status).toBe('todo')
  })

  it('自动 Project Loop 领取：先改边则旧领取失败，不调用模型也不留下活动 Run', async () => {
    const fx = setup()
    fx.store.transitionTask({
      taskId: fx.tasks.X.id,
      toStatus: 'needs_you',
      actor: 'user',
      reason: 'A06：让自动循环只选择 B'
    })
    let calls = 0
    const result = await runWorkflowLoop({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      projectId: fx.projectId,
      runTask: async (options) => runTaskExecutor({
        ...options,
        cliRunnerOverride: successfulCli(() => { calls += 1 }),
        beforeClaim: () => addBlockingDependency(fx)
      }),
      isCancelled: () => false,
      failureCounts: new Map()
    })

    expect(result.waitingOnHuman).toBe(true)
    expect(calls).toBe(0)
    expect(fx.store.getTask(fx.tasks.B.id)?.status).toBe('todo')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(0)
    expect(fx.store.listAgentRuns(fx.tasks.B.id).some((run) => run.status === 'running')).toBe(false)
  })

  it('自动 Project Loop 先领取：补丁被活动 Run 拒绝，当前运行仍只执行一次', async () => {
    const fx = setup()
    fx.store.transitionTask({
      taskId: fx.tasks.X.id,
      toStatus: 'needs_you',
      actor: 'user',
      reason: 'A06：让自动循环只选择 B'
    })
    let calls = 0
    let rejection: PlanPatchError | null = null
    const result = await runWorkflowLoop({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      projectId: fx.projectId,
      runTask: async (options) => runTaskExecutor({
        ...options,
        cliRunnerOverride: successfulCli(() => { calls += 1 }, () => {
          rejection = expectPatchRejectedAfterClaim(fx)
        })
      }),
      isCancelled: () => false,
      failureCounts: new Map()
    })

    expect(result.waitingOnHuman).toBe(true)
    expect(calls).toBe(1)
    expect(rejection).toBeInstanceOf(PlanPatchError)
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(1)
    expect(fx.store.listAgentRuns(fx.tasks.B.id)[0]?.status).toBe('succeeded')
  })

  it('原始 transitionTask 进入 running：最终事务重读新边并保留阻塞审计', () => {
    const fx = setup()
    const originalGetTask = fx.store.getTask.bind(fx.store)
    let patched = false
    fx.store.getTask = (taskId: string): Task | null => {
      const task = originalGetTask(taskId)
      if (taskId === fx.tasks.B.id && !patched) {
        patched = true
        addBlockingDependency(fx)
      }
      return task
    }

    expect(() => fx.store.transitionTask({
      taskId: fx.tasks.B.id,
      toStatus: 'running',
      actor: 'user',
      reason: 'A06 原始状态入口'
    })).toThrow(/等待上游任务|TASK_CLAIM_STALE/)

    expect(patched).toBe(true)
    expect(fx.store.getTask(fx.tasks.B.id)?.status).toBe('todo')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(0)
    expect(fx.store.listAuditLogs(fx.projectId, 50, fx.tasks.B.id)
      .some((log) => log.action === 'task.transition_blocked')).toBe(true)
  })

  it('Workflow 启动：先改边则旧 todo 领取被拒，启动记录、运行与模型调用都为零', () => {
    const fx = setup(workflowExecution())
    const { deps, drivers } = workflowDeps(fx)
    const outcome = startWorkflowTask(fx.store, fx.tasks.B.id, deps, {
      beforeClaim: () => addBlockingDependency(fx)
    })

    expect(outcome).toMatchObject({ kind: 'rejected' })
    expect(fx.store.getTask(fx.tasks.B.id)?.status).toBe('todo')
    expect(fx.store.listWorkflowRuns({ taskId: fx.tasks.B.id })).toHaveLength(0)
    expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts WHERE task_id = ?')
      .get(fx.tasks.B.id)).toMatchObject({ n: 0 })
    expect(drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(0)
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
  })

  it('普通执行器先领取：活动 Run 已成为围栏，补丁拒绝且本次只执行一次', async () => {
    const fx = setup()
    let calls = 0
    let rejection: PlanPatchError | null = null
    const result = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 }, () => {
        rejection = expectPatchRejectedAfterClaim(fx)
      })
    })

    expect(calls).toBe(1)
    expect(rejection).toBeInstanceOf(PlanPatchError)
    expect(result.run.status).toBe('succeeded')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(1)
  })

  it('Workflow 先领取：启动记录与运行已存在，后续补丁拒绝且不重复启动', () => {
    const fx = setup(workflowExecution())
    const { deps } = workflowDeps(fx)
    const started = startWorkflowTask(fx.store, fx.tasks.B.id, deps)
    expect(started, JSON.stringify(started)).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })

    expectPatchRejectedAfterClaim(fx)
    expect(fx.store.listWorkflowRuns({ taskId: fx.tasks.B.id })).toHaveLength(1)
    expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts WHERE task_id = ?')
      .get(fx.tasks.B.id)).toMatchObject({ n: 1 })
  })

  it.each(CONTENT_FIELDS)('普通领取只改 %s 不改边：旧提示词与活动 Run 都不能发出', async (field) => {
    const fx = setup()
    let calls = 0
    const original = fx.tasks.B[field]
    await expect(runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 }),
      beforeClaim: () => updatePendingContent(fx, field)
    })).rejects.toThrow(/TASK_CLAIM_STALE/)

    expect(calls).toBe(0)
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(0)
    expect(fx.store.listTaskArtifacts(fx.tasks.B.id)).toHaveLength(0)
    expect(fx.store.getTask(fx.tasks.B.id)?.[field]).not.toEqual(original)
    expect(fx.store.listTaskDependencies(fx.tasks.B.id).map((dep) => dep.upstreamTaskId)).toEqual([fx.tasks.A.id])
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
  })

  it.each(CONTENT_FIELDS)('Workflow 领取只改 %s 不改边：旧 requestDigest 不登记且零提示词', (field) => {
    const fx = setup(workflowExecution())
    const { deps, drivers } = workflowDeps(fx)
    const original = fx.tasks.B[field]
    const outcome = startWorkflowTask(fx.store, fx.tasks.B.id, deps, {
      beforeClaim: () => updatePendingContent(fx, field)
    })

    expect(outcome).toMatchObject({ kind: 'rejected' })
    expect(outcome.kind === 'rejected' ? outcome.reason : '').toContain('TASK_CLAIM_STALE')
    expect(fx.store.getTask(fx.tasks.B.id)?.[field]).not.toEqual(original)
    expect(fx.store.listWorkflowRuns({ taskId: fx.tasks.B.id })).toHaveLength(0)
    expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts WHERE task_id = ?')
      .get(fx.tasks.B.id)).toMatchObject({ n: 0 })
    expect(drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(0)
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
  })

  it.each(CONTENT_FIELDS)('普通先领取后只改 %s：补丁拒绝且不重复交付', async (field) => {
    const fx = setup()
    let calls = 0
    let rejection: PlanPatchError | null = null
    const result = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dataDir,
      taskId: fx.tasks.B.id,
      cliRunnerOverride: successfulCli(() => { calls += 1 }, () => {
        rejection = expectContentPatchRejectedAfterClaim(fx, field)
      })
    })

    expect(calls).toBe(1)
    expect(rejection).toBeInstanceOf(PlanPatchError)
    expect(result.run.status).toBe('succeeded')
    expect(fx.store.listAgentRuns(fx.tasks.B.id)).toHaveLength(1)
    expect(fx.store.listTaskArtifacts(fx.tasks.B.id)).toHaveLength(1)
    expect(fx.store.getTask(fx.tasks.B.id)?.[field]).toEqual(fx.tasks.B[field])
  })

  it.each(CONTENT_FIELDS)('Workflow 先领取后只改 %s：补丁拒绝且运行/启动记录不重复', (field) => {
    const fx = setup(workflowExecution())
    const { deps } = workflowDeps(fx)
    const started = startWorkflowTask(fx.store, fx.tasks.B.id, deps)
    expect(started).toMatchObject({ kind: 'workflow_accepted', deduplicated: false })

    expectContentPatchRejectedAfterClaim(fx, field)
    expect(fx.store.listWorkflowRuns({ taskId: fx.tasks.B.id })).toHaveLength(1)
    expect(fx.store.db.prepare('SELECT COUNT(*) AS n FROM workflow_task_starts WHERE task_id = ?')
      .get(fx.tasks.B.id)).toMatchObject({ n: 1 })
    expect(fx.store.getTask(fx.tasks.B.id)?.[field]).toEqual(fx.tasks.B[field])
  })

  it('Workflow claiming 恢复共享最终门禁：预检后改边不会登记旧运行', () => {
    const fx = setup(workflowExecution())
    const { deps, drivers } = workflowDeps(fx)
    const task = fx.store.getTask(fx.tasks.B.id)!
    const plan = buildWorkflowRunPlan(fx.store, fx.projectId, task.execution!, task.title)
    const confirmed = confirmPlan(plan.trial)
    const recordId = newId('wfstart')
    const inserted = insertWorkflowTaskStart(fx.store, {
      id: recordId,
      projectId: fx.projectId,
      taskId: task.id,
      requestDigest: runRequestDigest({
        kit: plan.kit,
        items: plan.items,
        modelConfig: null,
        budget: null,
        goal: task.title,
        taskId: task.id
      }),
      attempt: 1,
      kitId: plan.kit.id,
      kitVersion: plan.kit.version,
      planHash: confirmed.planHash,
      confirmed,
      goal: task.title
    })
    if (!inserted.ok) throw new Error('A06 恢复夹具应插入新启动记录')
    fx.store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'bot', reason: 'A06 认领后中断' })

    const result = resumeWorkflowTaskStarts(fx.store, fx.projectId, deps, {
      beforeClaim: () => addBlockingDependencyDirectly(fx)
    })

    expect(result).toEqual({ registered: 0, retried: 0, failed: 1 })
    expect(fx.store.getTask(task.id)?.status).toBe('needs_you')
    expect(getWorkflowTaskStart(fx.store, recordId)?.state).toBe('failed')
    expect(fx.store.listWorkflowRuns({ taskId: task.id })).toHaveLength(0)
    expect(drivers.flatMap((driver) => driver.promptCalls)).toHaveLength(0)
  })
})
