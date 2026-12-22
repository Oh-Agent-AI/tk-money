/**
 * TK-Money V1.4 R4 AA-08-X — 多 Worker scope / 资源租约 / 产物共享接到真实执行入口的接线测试。
 *
 * 只用 fake cliRunner，不启动真实 CLI：
 * - 两个并发 runner 各自拿到独立的 worker scope / 目录 / 输入版本 / 预算；
 * - 同一 account 租约互斥，冲突任务 needs_you，不调用模型；
 * - 租约过期可被接管，旧 Worker 失效并被 fence 拒绝提交；
 * - 失败会关闭 scope 并释放租约；跨项目 account 被拒；输入版本漂移被拒；
 * - 验收通过后自动写 collab_artifact_shares，新版本 stale，撤销后下游读取失败。
 *
 * 这些是确定性接线证据，不是真实并行计时或 72h 长跑，不能当作 AT-40 / AT-46 已通过。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { WORKER_COLLABORATION_ERROR_CODES as E } from '../../shared/worker-collaboration-contracts'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import {
  chargeWorkerScopeBudget,
  getWorkerArtifactShare,
  listWorkerArtifactReads,
  listWorkerArtifactShares,
  listWorkerResourceLeases,
  listWorkerScopes,
  readWorkerSharedArtifact,
  revokeWorkerArtifactShare,
  workerWorkspacePathsOverlap
} from '../db/worker-collaboration'
import {
  beginExecutorWorkerCollaboration,
  syncExecutorWorkerCollaborationUsage
} from '../db/worker-collaboration-wiring'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runStructuredCli, type StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

let tempDir = ''
let store: AdeStore
let guardrails: GuardrailEngine
let projectId = ''
let orderId = ''
let accountId = ''

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '两个 Worker 各自独立执行并可在验收后交接产物。' },
    intent: { summary: '验证 AA-08 执行入口接线', expectedOutcome: '独立报告与可核验的交接记录' },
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

function createOrder(suffix: string): string {
  const created = createWorkOrderProposal(store, { projectId, content: orderContent('AA-08-X 工单 ' + suffix) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'aa08x-confirm-' + suffix
  })
  return created.order.id
}

function createLinkedTask(
  title: string,
  overrides: Partial<Omit<CreateTaskInput, 'projectId' | 'title' | 'agentRole' | 'taskType'>> = {}
): Task {
  const task = store.createTask({
    projectId,
    title,
    agentRole: 'coordinator',
    taskType: 'general',
    execution: genericDocumentExecution(),
    ...overrides
  })
  linkTask(store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['report'] })
  return store.getTask(task.id)!
}

function textRunner(body: string): typeof runStructuredCli {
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

function workspaceActionsRunner(body: string): typeof runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({
      actions: [
        { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body } },
        { action: 'finish', summary: '交付已写好' }
      ]
    })
    return { data, rawOutput: '', modelUsed: 'fake-workspace-model', durationMs: 1 } as StructuredCliResult<typeof data>
  }
}

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

function workspaceExecution(maxToolTurns = 3, maxActionsPerRun = 6) {
  return { ...genericDocumentExecution(), runtimeMode: 'workspace' as const, maxToolTurns, maxActionsPerRun }
}

function pathInside(root: string, candidate: string): boolean {
  const canonicalRoot = realpathSync.native(root)
  const canonicalCandidate = realpathSync.native(candidate)
  const rel = relative(canonicalRoot, canonicalCandidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'tk-money-aa08-wiring-'))
  store = new AdeStore(':memory:')
  guardrails = new GuardrailEngine(store, getToolSpec)
  seedVerifiedCodexObservation(store)
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  projectId = store.createProject({ name: 'AA-08-X 执行入口项目', category: 'SaaS' }).id
  orderId = createOrder('main')
  accountId = store.createAccountTrack({
    projectId,
    name: 'AA-08-X 账号',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling'
  }).id
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

describe('AA-08-X runTaskExecutor 领取独立 worker scope', () => {
  it('两个并发 runner 各自 active 的 scope 互不共享目录/输入版本/预算，同名交付互不覆盖', async () => {
    const taskA = createLinkedTask('独立任务 A', { inputRefs: ['brief-a'], execution: workspaceExecution(3, 6) })
    const taskB = createLinkedTask('独立任务 B', { inputRefs: ['brief-b'], execution: workspaceExecution(4, 6) })
    const enteredA = deferredVoid()
    const enteredB = deferredVoid()
    const gate = deferredVoid()
    const runner = (entered: ReturnType<typeof deferredVoid>, body: string): typeof runStructuredCli =>
      async (req) => {
        entered.resolve()
        await gate.promise
        return workspaceActionsRunner(body)(req)
      }

    const runA = runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id,
      cliRunnerOverride: runner(enteredA, '独立报告 A')
    })
    const runB = runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id,
      cliRunnerOverride: runner(enteredB, '独立报告 B')
    })
    await Promise.all([enteredA.promise, enteredB.promise])
    const activeDuring = listWorkerScopes(store, { orderId, status: 'active' })
    expect(activeDuring.map((scope) => scope.taskId).sort()).toEqual([taskA.id, taskB.id].sort())
    gate.resolve()
    const [resultA, resultB] = await Promise.all([runA, runB])

    expect(resultA.run.status, resultA.run.errorMessage ?? undefined).toBe('succeeded')
    expect(resultB.run.status, resultB.run.errorMessage ?? undefined).toBe('succeeded')
    expect(resultA.task.status).toBe('review')
    expect(resultB.task.status).toBe('review')

    const scopes = listWorkerScopes(store, { orderId })
    const scopeA = scopes.find((scope) => scope.taskId === taskA.id)!
    const scopeB = scopes.find((scope) => scope.taskId === taskB.id)!
    expect(scopeA.id).not.toBe(scopeB.id)
    expect(scopeA.runId).toBe(resultA.run.id)
    expect(scopeB.runId).toBe(resultB.run.id)
    expect(scopeA.status).toBe('completed')
    expect(scopeB.status).toBe('completed')
    expect(scopeA.workspaceDir).not.toBe(scopeB.workspaceDir)
    expect(workerWorkspacePathsOverlap(scopeA.workspaceDir, scopeB.workspaceDir)).toBe(false)
    expect(existsSync(scopeA.workspaceDir)).toBe(true)
    expect(existsSync(scopeB.workspaceDir)).toBe(true)
    expect(scopeA.inputHash).not.toBe(scopeB.inputHash)
    expect(scopeA.inputVersion).not.toBe(scopeB.inputVersion)
    expect(scopeA.inputManifest.taskInputRefs).toEqual(['brief-a'])
    expect(scopeB.inputManifest.taskInputRefs).toEqual(['brief-b'])
    expect(scopeA.budget.maxModelCalls).toBe(3)
    expect(scopeB.budget.maxModelCalls).toBe(4)
    expect(scopeA.budget.maxToolActions).toBe(6)
    expect(scopeA.budget.maxWallClockMs).toBe(180000)
    expect(scopeA.usage.modelCalls).toBe(1)
    expect(scopeB.usage.modelCalls).toBe(1)
    expect(scopeA.usage.toolActions).toBe(1)
    expect(scopeB.usage.toolActions).toBe(1)
    expect(scopeA.usage.wallClockMs).toBeGreaterThanOrEqual(0)

    const artifactA = store.getAsset(resultA.run.artifactIds[0])!
    const artifactB = store.getAsset(resultB.run.artifactIds[0])!
    expect(artifactA.sha256).not.toBe(artifactB.sha256)
    expect(readFileSync(artifactA.filePath, 'utf8')).toContain('独立报告 A')
    expect(readFileSync(artifactB.filePath, 'utf8')).toContain('独立报告 B')
    expect(pathInside(scopeA.workspaceDir, artifactA.filePath)).toBe(true)
    expect(pathInside(scopeB.workspaceDir, artifactB.filePath)).toBe(true)
    expect(artifactA.filePath).not.toBe(artifactB.filePath)
  })

  it('未关联工单的任务保持旧路径：不创建 Worker scope，仍正常执行', async () => {
    const task = store.createTask({
      projectId, title: '未关联任务', agentRole: 'coordinator', taskType: 'general', execution: genericDocumentExecution()
    })
    const result = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: task.id, cliRunnerOverride: textRunner('旧路径交付')
    })
    expect(result.run.status).toBe('succeeded')
    expect(listWorkerScopes(store, { orderId })).toEqual([])
  })
})

describe('AA-08-X 资源租约守住真实执行入口', () => {
  it('同一 account 租约只有一个 holder；冲突任务 needs_you 且不调用模型，释放后重试成功', async () => {
    const taskA = createLinkedTask('账号任务 A', { accountTrackId: accountId })
    const taskB = createLinkedTask('账号任务 B', { accountTrackId: accountId })
    const enteredA = deferredVoid()
    const gateA = deferredVoid()
    const runA = runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id,
      cliRunnerOverride: async (req) => {
        enteredA.resolve()
        await gateA.promise
        return textRunner('A 的交付')(req)
      }
    })
    await enteredA.promise
    const held = listWorkerResourceLeases(store, { resourceKind: 'account', resourceKey: accountId, status: 'held' })
    expect(held).toHaveLength(1)
    const scopeA = listWorkerScopes(store, { taskId: taskA.id, status: 'active' })[0]
    expect(scopeA).toBeTruthy()
    expect(held[0].scopeId).toBe(scopeA.id)

    let bModelCalls = 0
    const blockedB = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id,
      cliRunnerOverride: async () => { bModelCalls += 1; throw new Error('conflict must not call the model') }
    })
    expect(bModelCalls).toBe(0)
    expect(blockedB.run.status).toBe('failed')
    expect(blockedB.run.errorMessage).toContain('WORKER_LEASE_BUSY')
    expect(blockedB.task.status).toBe('needs_you')
    expect(blockedB.task.blockedReason).toContain('WORKER_LEASE_BUSY')
    expect(blockedB.task.blockedReason).toContain(scopeA.id)
    expect(blockedB.run.artifactIds).toEqual([])
    expect(store.listTaskArtifacts(taskB.id)).toEqual([])
    const blockedScope = listWorkerScopes(store, { taskId: taskB.id })[0]
    expect(blockedScope?.status).toBe('cancelled')
    expect(blockedScope?.id).not.toBe(scopeA.id)
    const blockedActivity = store.listAuditLogs(projectId).filter((log) => log.action === 'worker_collab.lease_blocked')
    expect(blockedActivity).toHaveLength(1)
    expect(blockedActivity[0].decision).toBe('blocked')

    gateA.resolve()
    const resultA = await runA
    expect(resultA.run.status, resultA.run.errorMessage ?? undefined).toBe('succeeded')
    expect(resultA.task.status).toBe('review')
    expect(listWorkerScopes(store, { taskId: taskA.id })[0].status).toBe('completed')
    expect(listWorkerResourceLeases(store, { resourceKey: accountId })[0].status).toBe('released')

    const retryB = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id, cliRunnerOverride: textRunner('B 重试交付')
    })
    expect(bModelCalls).toBe(0)
    expect(retryB.run.status, retryB.run.errorMessage ?? undefined).toBe('succeeded')
    expect(retryB.task.status).toBe('review')
    const scopesB = listWorkerScopes(store, { taskId: taskB.id })
    expect(scopesB.filter((scope) => scope.status === 'completed')).toHaveLength(1)
    expect(scopesB.filter((scope) => scope.status === 'cancelled')).toHaveLength(1)
    expect(listWorkerResourceLeases(store, { resourceKey: accountId }).every((lease) => lease.status === 'released')).toBe(true)
  })

  it('租约过期可被接管（fence +1），旧 Worker 被拒绝登记产物', async () => {
    const taskA = createLinkedTask('过期任务 A', { accountTrackId: accountId })
    const taskB = createLinkedTask('接管任务 B', { accountTrackId: accountId })
    let clock = Date.parse('2026-12-17T01:00:00.000Z')
    const collaboration = { leaseTtlMs: 60_000, nowMs: () => clock }
    const enteredA = deferredVoid()
    const gateA = deferredVoid()
    const runA = runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id, collaboration,
      cliRunnerOverride: async (req) => {
        enteredA.resolve()
        await gateA.promise
        return textRunner('A 迟到的交付')(req)
      }
    })
    await enteredA.promise
    const scopeA = listWorkerScopes(store, { taskId: taskA.id, status: 'active' })[0]
    const leaseABefore = listWorkerResourceLeases(store, { resourceKey: accountId, status: 'held' })[0]
    expect(leaseABefore.fence).toBe(1)
    expect(leaseABefore.scopeId).toBe(scopeA.id)

    clock += 61_000
    const resultB = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id, collaboration,
      cliRunnerOverride: textRunner('B 接管后的交付')
    })
    expect(resultB.run.status, resultB.run.errorMessage ?? undefined).toBe('succeeded')
    const leases = listWorkerResourceLeases(store, { resourceKey: accountId })
    const leaseA = leases.find((lease) => lease.scopeId === scopeA.id)!
    const scopeB = listWorkerScopes(store, { taskId: taskB.id })[0]
    const leaseB = leases.find((lease) => lease.scopeId === scopeB.id)!
    expect(leaseA.status).toBe('expired')
    expect(leaseB.fence).toBe(2)
    expect(leaseB.status).toBe('released')

    gateA.resolve()
    const resultA = await runA
    expect(resultA.run.status).toBe('failed')
    expect(resultA.run.errorMessage).toContain('WORKER_LEASE_LOST')
    expect(resultA.task.status).toBe('failed')
    expect(resultA.run.artifactIds).toEqual([])
    expect(store.listTaskArtifacts(taskA.id)).toEqual([])
    expect(listWorkerScopes(store, { taskId: taskA.id })[0].status).toBe('cancelled')
    expect(resultB.run.artifactIds).toHaveLength(1)
  })

  it('失败会关闭 scope 并释放租约，随后同账号任务可以领取', async () => {
    const taskA = createLinkedTask('失败任务', { accountTrackId: accountId })
    const taskB = createLinkedTask('后续任务', { accountTrackId: accountId })
    const failed = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id,
      cliRunnerOverride: async () => { throw new Error('fake model failed') }
    })
    expect(failed.run.status).toBe('failed')
    expect(failed.task.status).toBe('failed')
    const failedScope = listWorkerScopes(store, { taskId: taskA.id })[0]
    expect(failedScope.status).toBe('cancelled')
    expect(failedScope.closedAt).not.toBeNull()
    const leases = listWorkerResourceLeases(store, { resourceKey: accountId })
    expect(leases).toHaveLength(1)
    expect(leases[0].status).toBe('released')
    expect(leases[0].scopeId).toBe(failedScope.id)

    const next = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id, cliRunnerOverride: textRunner('后续交付')
    })
    expect(next.run.status, next.run.errorMessage ?? undefined).toBe('succeeded')
  })

  it('跨项目 account 被原有预执行校验拒绝（不绕过授权），不调用模型、不建 scope', async () => {
    const otherProject = store.createProject({ name: 'AA-08-X 其他项目', category: 'SaaS' })
    const foreignAccount = store.createAccountTrack({
      projectId: otherProject.id, name: '别项目的账号', platform: 'tiktok', accountKind: 'tiktok_marketing'
    })
    const task = createLinkedTask('跨项目账号任务', { accountTrackId: foreignAccount.id })
    let called = 0
    const result = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: task.id,
      cliRunnerOverride: async () => { called += 1; throw new Error('must not run') }
    })
    expect(called).toBe(0)
    expect(result.run.status).toBe('failed')
    expect(result.run.errorMessage).toContain('ACCOUNT_OUT_OF_SCOPE')
    expect(result.run.errorMessage).toContain('不属于当前项目')
    expect(store.listTaskArtifacts(task.id)).toEqual([])
    expect(listWorkerScopes(store, { taskId: task.id })).toEqual([])
    expect(listWorkerResourceLeases(store, { resourceKey: foreignAccount.id })).toEqual([])
  })

  it('接线层领取跨项目 account 租约时返回 WORKER_CROSS_PROJECT_REFERENCE 并清理 scope', () => {
    const otherProject = store.createProject({ name: 'AA-08-X 其他项目 2', category: 'SaaS' })
    const foreignAccount = store.createAccountTrack({
      projectId: otherProject.id, name: '别项目的账号 2', platform: 'tiktok', accountKind: 'tiktok_marketing'
    })
    const task = createLinkedTask('跨项目账号接线任务', { accountTrackId: foreignAccount.id })
    const run = store.createAgentRun({
      taskId: task.id, projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    let code = ''
    try {
      beginExecutorWorkerCollaboration(store, {
        task, run, workspaceDir: join(tempDir, 'foreign-account-scope')
      })
    } catch (error) {
      code = (error as { code?: string }).code ?? ''
    }
    expect(code).toBe(E.CROSS_PROJECT_REFERENCE)
    const scopes = listWorkerScopes(store, { taskId: task.id })
    expect(scopes).toHaveLength(1)
    expect(scopes[0].status).toBe('cancelled')
    expect(listWorkerResourceLeases(store, { resourceKey: foreignAccount.id })).toEqual([])
  })

  it('模型返回时 scope 的工具额度已耗尽，写入动作和交付均被阻断', async () => {
    const task = createLinkedTask('额度耗尽', { execution: workspaceExecution() })
    const result = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: task.id,
      cliRunnerOverride: async (req) => {
        const scope = listWorkerScopes(store, { taskId: task.id })[0]!
        expect(chargeWorkerScopeBudget(store, { scopeId: scope.id, toolActions: 6 }).ok).toBe(true)
        return workspaceActionsRunner('不应写入')(req)
      }
    })
    expect(result.run.errorMessage).toContain(E.BUDGET_EXHAUSTED)
    expect(result.run.status).toBe('failed')
    expect(store.listTaskArtifacts(task.id)).toEqual([])
  })

  it('预算拒绝时先补记已发生的实际用量，再把拒绝抛回执行循环', () => {
    const task = createLinkedTask('预算对账任务', { execution: workspaceExecution(1, 2) })
    const run = store.createAgentRun({
      taskId: task.id, projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    const started = beginExecutorWorkerCollaboration(store, {
      task, run, workspaceDir: join(tempDir, 'budget-reconcile-scope')
    })
    expect(started.kind).toBe('started')
    if (started.kind !== 'started') return
    const collaboration = started.collaboration

    // 预算 maxModelCalls=1 / maxToolActions=2：第一笔在额度内；第二笔实际用量超出预算。
    syncExecutorWorkerCollaborationUsage(store, collaboration, { modelCalls: 1, toolActions: 1, wallClockMs: 5 }, Date.now())
    expect(() =>
      syncExecutorWorkerCollaborationUsage(store, collaboration, { modelCalls: 2, toolActions: 3, wallClockMs: 15 }, Date.now())
    ).toThrow(/超出 Worker scope 预算/)

    // 拒绝后账本保留已发生的真实用量（允许越过上限），不再少记。
    const scope = listWorkerScopes(store, { taskId: task.id })[0]!
    expect(scope.usage).toMatchObject({ modelCalls: 2, toolActions: 3, wallClockMs: 15 })
    expect(scope.status).toBe('active')
  })

  it('执行中冻结的输入版本漂移时拒绝提交产物', async () => {
    const task = createLinkedTask('输入版本任务', { inputRefs: ['brief-v1'] })
    const result = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: task.id,
      cliRunnerOverride: async (req) => {
        store.updateTask({ taskId: task.id, inputRefs: ['brief-changed'] })
        return textRunner('不应登记的交付')(req)
      }
    })
    expect(result.run.status).toBe('failed')
    expect(result.run.errorMessage).toContain('WORKER_INPUT_VERSION_CHANGED')
    expect(result.run.artifactIds).toEqual([])
    expect(store.listTaskArtifacts(task.id)).toEqual([])
    const scope = listWorkerScopes(store, { taskId: task.id })[0]
    expect(scope.status).toBe('cancelled')
  })
})

describe('AA-08-X 验收后产物共享接线', () => {
  it('验收通过后写 collab_artifact_shares；下游读取有效，新版本 stale，撤销后读取失败', async () => {
    const taskA = createLinkedTask('上游报告任务')
    const first = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id, cliRunnerOverride: textRunner('报告 v1 内容')
    })
    expect(first.run.status, first.run.errorMessage ?? undefined).toBe('succeeded')
    const artifactV1 = store.getAsset(first.run.artifactIds[0])!

    const taskB = store.createTask({
      projectId,
      title: '下游引用任务',
      agentRole: 'coordinator',
      taskType: 'general',
      execution: { ...genericDocumentExecution(), inputArtifactIds: [artifactV1.id] }
    })
    linkTask(store, { taskId: taskB.id, orderId, purpose: 'direct', criterionIds: ['report'] })

    store.reviewTask({ taskId: taskA.id, decision: 'approve' })
    const sharesAfterApprove = listWorkerArtifactShares(store, { sourceTaskId: taskA.id, targetTaskId: taskB.id })
    expect(sharesAfterApprove).toHaveLength(1)
    const shareV1 = sharesAfterApprove[0]
    expect(shareV1.state).toBe('active')
    expect(shareV1.artifactVersionNo).toBe(1)
    expect(shareV1.artifactSha256).toBe(artifactV1.sha256)
    const scopeA1 = listWorkerScopes(store, { taskId: taskA.id })[0]
    expect(shareV1.sourceScopeId).toBe(scopeA1.id)
    expect(store.listAuditLogs(projectId).some((log) => log.action === 'worker_collab.artifact_shared')).toBe(true)

    const readViaRun: Array<{ ok: boolean }> = []
    let downstreamReadText = ''
    const downstream = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskB.id,
      cliRunnerOverride: async (req) => {
        const scopeB = listWorkerScopes(store, { taskId: taskB.id, status: 'active' })[0]
        expect(scopeB).toBeTruthy()
        const read = readWorkerSharedArtifact(store, { shareId: shareV1.id, readerScopeId: scopeB.id })
        readViaRun.push(read)
        if (read.ok) downstreamReadText = read.content
        expect(read.ok).toBe(true)
        return textRunner('下游基于 v1 的交付')(req)
      }
    })
    expect(downstream.run.status, downstream.run.errorMessage ?? undefined).toBe('succeeded')
    expect(readViaRun[0]?.ok).toBe(true)
    expect(downstreamReadText).toContain('报告 v1 内容')
    const scopeB = listWorkerScopes(store, { taskId: taskB.id })[0]
    const readsV1 = listWorkerArtifactReads(store, { readerScopeId: scopeB.id })
    expect(readsV1).toHaveLength(1)
    expect(readsV1[0].currentStatus).toBe('valid')
    expect(readsV1[0].observedSha256).toBe(artifactV1.sha256)

    // 新版本：先回到 todo 再经真实执行入口产出 v2，再验收。
    store.transitionTask({ taskId: taskA.id, toStatus: 'todo', actor: 'user', reason: '修订上游报告' })
    expect(getWorkerArtifactShare(store, shareV1.id)?.state).toBe('stale')
    const second = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: taskA.id, cliRunnerOverride: textRunner('报告 v2 内容')
    })
    expect(second.run.status, second.run.errorMessage ?? undefined).toBe('succeeded')
    const artifactV2 = store.getAsset(second.run.artifactIds[0])!
    expect(artifactV2.versionNo).toBeGreaterThan(artifactV1.versionNo)
    store.reviewTask({ taskId: taskA.id, decision: 'approve' })

    const staleV1 = getWorkerArtifactShare(store, shareV1.id)!
    expect(staleV1.state).toBe('stale')
    expect(staleV1.stateCode).toBe('NEWER_VERSION')
    expect(staleV1.latestVersionNo).toBe(artifactV2.versionNo)
    const activeShares = listWorkerArtifactShares(store, { targetTaskId: taskB.id, state: 'active' })
    expect(activeShares).toHaveLength(1)
    const shareV2 = activeShares[0]
    expect(shareV2.artifactId).toBe(artifactV2.id)
    expect(shareV2.sourceScopeId).not.toBe(scopeA1.id)
    const afterNewVersion = readWorkerSharedArtifact(store, { shareId: shareV1.id, readerScopeId: scopeB.id })
    expect(afterNewVersion.ok).toBe(false)
    if (!afterNewVersion.ok) expect(afterNewVersion.code).toBe(E.SHARE_STALE)
    expect(listWorkerArtifactReads(store, { readerScopeId: scopeB.id }).every((read) => read.currentStatus === 'stale')).toBe(true)
    const fresh = readWorkerSharedArtifact(store, { shareId: shareV2.id, readerScopeId: scopeB.id })
    expect(fresh.ok).toBe(true)
    if (fresh.ok) expect(fresh.content).toContain('报告 v2 内容')

    revokeWorkerArtifactShare(store, { shareId: shareV2.id, actor: 'ceo', reason: '撤销共享' })
    const afterRevoke = readWorkerSharedArtifact(store, { shareId: shareV2.id, readerScopeId: scopeB.id })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) expect(afterRevoke.code).toBe(E.SHARE_REVOKED)
    expect(
      listWorkerArtifactReads(store, { readerScopeId: scopeB.id, shareId: shareV2.id })
        .every((read) => read.currentStatus === 'revoked')
    ).toBe(true)
  })

  it('未验收输出不写共享记录；未显式引用该产物的同工单任务也不会被广播', async () => {
    const source = createLinkedTask('共享边界来源任务')
    const other = createLinkedTask('未引用任务')
    const result = await runTaskExecutor({
      store, guardrails, dataDir: tempDir, taskId: source.id, cliRunnerOverride: textRunner('待验收交付')
    })
    expect(result.task.status).toBe('review')
    expect(listWorkerArtifactShares(store, { sourceTaskId: source.id })).toEqual([])
    store.reviewTask({ taskId: source.id, decision: 'approve' })
    expect(listWorkerArtifactShares(store, { sourceTaskId: source.id })).toEqual([])
    expect(listWorkerArtifactShares(store, { targetTaskId: other.id })).toEqual([])
  })
})
