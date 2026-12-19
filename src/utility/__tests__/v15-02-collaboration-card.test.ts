/**
 * V1.5-02 AT44 — 双 Worker 协作卡片的宿主只读摘要。
 *
 * 用真实执行入口（fake cliRunner，不起真实 CLI）驱动两个 Worker scope：
 * - 两个 Worker 同时工作（同一工单两个任务），其中一个因资源租约冲突转人工等待；
 * - 责任人不丢失：needs_you 不改写 assignee，摘要里的主责人保持原值；
 * - 活跃数按实际证据更新：run 运行中才计活跃，结束后回落；
 * - 未授权内容不可见：每个 Worker 只列自己 run 产出且归属本任务的产物，
 *   授权输入只来自 inputManifest 快照，消息只含来源或目标为本任务的条目。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { getTaskCollaborationSummary } from '../db/task-collaboration-views'
import { listWorkerScopes, sendWorkerMessage } from '../db/worker-collaboration'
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

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '两个 Worker 各自独立执行并可在验收后交接产物。' },
    intent: { summary: '验证 V1.5-02 AT44 协作摘要', expectedOutcome: '独立报告与可核验的交接记录' },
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
  const created = createWorkOrderProposal(store, { projectId, content: orderContent('AT44 工单 ' + suffix) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'at44-confirm-' + suffix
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

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'tk-money-v15-02-at44-'))
  store = new AdeStore(':memory:')
  guardrails = new GuardrailEngine(store, getToolSpec)
  seedVerifiedCodexObservation(store)
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  projectId = store.createProject({ name: 'V1.5-02 AT44 协作项目', category: 'SaaS' }).id
  orderId = createOrder('main')
  accountId = store.createAccountTrack({
    projectId,
    name: 'AT44 账号',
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

describe('V1.5-02 AT44 任务协作摘要', () => {
  it('两个 Worker 同时工作、其中一个转人工等待：责任人不丢失，活跃数按实际证据更新，未授权内容不可见', async () => {
    const taskA = createLinkedTask('账号任务 A', { accountTrackId: accountId, assignee: '小陈' })
    const taskB = createLinkedTask('账号任务 B', { accountTrackId: accountId, assignee: '小周' })

    // Worker A 持有账号租约进入执行中
    const enteredA = deferredVoid()
    const gateA = deferredVoid()
    const runA = runTaskExecutor({
      store,
      guardrails,
      dataDir: tempDir,
      taskId: taskA.id,
      cliRunnerOverride: async (req) => {
        enteredA.resolve()
        await gateA.promise
        return textRunner('A 的独立报告')(req)
      }
    })
    await enteredA.promise

    // 活跃数按实际证据：A 的 run 正在运行 → 活跃协作者 1
    const summaryADuring = getTaskCollaborationSummary(store, taskA.id)
    expect(summaryADuring.owner).toBe('小陈')
    expect(summaryADuring.activeWorkerCount).toBe(1)
    expect(summaryADuring.workerCount).toBe(1)
    expect(summaryADuring.workers[0].active).toBe(true)
    expect(summaryADuring.workers[0].runtimeId).toBe('cli_codex')
    expect(summaryADuring.runtimeId).toBe('cli_codex')

    // Worker B 冲突转人工等待：needs_you 且不改写责任人
    let bModelCalls = 0
    const blockedB = await runTaskExecutor({
      store,
      guardrails,
      dataDir: tempDir,
      taskId: taskB.id,
      cliRunnerOverride: async () => {
        bModelCalls += 1
        throw new Error('conflict must not call the model')
      }
    })
    expect(bModelCalls).toBe(0)
    expect(blockedB.task.status).toBe('needs_you')
    expect(store.getTask(taskB.id)!.assignee).toBe('小周')

    const summaryBDuring = getTaskCollaborationSummary(store, taskB.id)
    expect(summaryBDuring.owner).toBe('小周')
    expect(summaryBDuring.ownerUnverified).toBe(false)
    expect(summaryBDuring.activeWorkerCount).toBe(0)
    expect(summaryBDuring.workers[0].active).toBe(false)
    expect(summaryBDuring.workers[0].scopeStatus).toBe('cancelled')
    expect(summaryBDuring.workers[0].waitingReason).toContain('WORKER_LEASE_BUSY')
    // 未授权内容不可见：等待中的 Worker 没有产物证据，摘要不编造
    expect(summaryBDuring.workers[0].artifactIds).toEqual([])
    expect(summaryBDuring.messages).toEqual([])

    // A 完成后：活跃数按证据回落为 0，产物按授权归属列出
    gateA.resolve()
    const resultA = await runA
    expect(resultA.run.status, resultA.run.errorMessage ?? undefined).toBe('succeeded')

    const summaryAAfter = getTaskCollaborationSummary(store, taskA.id)
    expect(summaryAAfter.activeWorkerCount).toBe(0)
    expect(summaryAAfter.workers[0].scopeStatus).toBe('completed')
    expect(summaryAAfter.workers[0].artifactIds).toEqual(resultA.run.artifactIds)
    expect(summaryAAfter.workers[0].inputArtifactIds).toEqual([])

    // A 的产物不进入 B 的摘要：每个 Worker 只看得到授权范围内的证据
    const summaryBAfter = getTaskCollaborationSummary(store, taskB.id)
    const bArtifacts = summaryBAfter.workers.flatMap((worker) => worker.artifactIds)
    for (const artifactId of resultA.run.artifactIds) {
      expect(bArtifacts).not.toContain(artifactId)
    }
    expect(summaryBAfter.workers[0].inputArtifactIds).toEqual([])
  })

  it('没有 Worker scope 的任务：角色名不算责任人显示未确认，协作者数为 0，运行观测缺失时 Runtime 未确认', () => {
    const task = store.createTask({
      projectId,
      title: '普通任务',
      agentRole: 'coordinator',
      taskType: 'general',
      assignee: 'coordinator'
    })
    const summary = getTaskCollaborationSummary(store, task.id)
    expect(summary.owner).toBeNull()
    expect(summary.ownerUnverified).toBe(true)
    expect(summary.runtimeId).toBeNull()
    expect(summary.activeWorkerCount).toBe(0)
    expect(summary.workerCount).toBe(0)
    expect(summary.messages).toEqual([])

    const named = store.createTask({
      projectId,
      title: '有主责人的任务',
      agentRole: 'coordinator',
      taskType: 'general',
      assignee: '小林'
    })
    const namedSummary = getTaskCollaborationSummary(store, named.id)
    expect(namedSummary.owner).toBe('小林')
    expect(namedSummary.ownerUnverified).toBe(false)
  })

  it('协作消息只出现在来源或目标任务的摘要里，第三个任务的摘要不可见', async () => {
    const taskA = createLinkedTask('消息来源任务', { assignee: '小陈' })
    const taskB = createLinkedTask('消息目标任务', { assignee: '小周' })
    const taskC = createLinkedTask('无关任务', { assignee: '小吴' })

    const resultA = await runTaskExecutor({
      store,
      guardrails,
      dataDir: tempDir,
      taskId: taskA.id,
      cliRunnerOverride: textRunner('A 的报告')
    })
    expect(resultA.task.status).toBe('review')

    // 已完成（非取消）的 scope 仍可发出协作消息；目标指向任务 B
    const scopeA = listWorkerScopes(store, { taskId: taskA.id })[0]
    expect(scopeA).toBeTruthy()
    const { message } = sendWorkerMessage(store, {
      requestId: 'at44-msg-1',
      sourceScopeId: scopeA!.id,
      kind: 'notice',
      targetTaskId: taskB.id,
      question: 'A 已交付，B 可参考其结构'
    })
    expect(message.sourceTaskId).toBe(taskA.id)

    const summaryA = getTaskCollaborationSummary(store, taskA.id)
    expect(summaryA.messages.map((m) => m.id)).toContain(message.id)
    const summaryB = getTaskCollaborationSummary(store, taskB.id)
    expect(summaryB.messages.map((m) => m.id)).toContain(message.id)
    const summaryC = getTaskCollaborationSummary(store, taskC.id)
    expect(summaryC.messages).toEqual([])
  })
})
