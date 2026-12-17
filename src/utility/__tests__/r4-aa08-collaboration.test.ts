/**
 * AA-08 多 Worker 独立任务并行与跨任务产物/消息交接（store 级）。
 *
 * 这些测试证明的是持久化 + 纯判定 + SQLite 原子约束：
 * - 两个 Worker scope 可以同时 active，目录、预算、输入版本互相隔离；
 * - 资源租约同一资源只有一个持有者，过期后可接管且旧 token 失效；
 * - 协作消息按 requestId 幂等，处理一次；
 * - 产物共享只能在同项目同工单的已验收产物与目标任务之间建立，
 *   读取要记录实际版本/哈希，新版本与撤销后旧依据过期。
 * 未接入真实 Worker 执行循环，因此不能签收 AT-40 / AT-46。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import {
  assertBrowserPageLease,
  claimBrowserPageLease,
  releaseBrowserPageLease
} from '../../main/browser/browser-page-lease-client'
import {
  assertBrowserPageResourceLease,
  claimBrowserPageResourceLease,
  releaseBrowserPageResourceLease,
  verifyBrowserWorkerScopePolicy
} from '../db/browser-page-resource-lease'
import type { Asset, Task } from '../../shared/contracts'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import {
  WORKER_COLLABORATION_ERROR_CODES as E,
  WorkerCollaborationError,
  evaluateWorkerArtifactReadReference,
  evaluateWorkerArtifactShareState,
  evaluateWorkerBudgetCharge
} from '../../shared/worker-collaboration-contracts'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import {
  checkWorkerScopeInputVersion,
  chargeWorkerScopeBudget,
  claimWorkerResourceLease,
  closeWorkerScope,
  completeWorkerMessage,
  createWorkerScope,
  getWorkerArtifactShare,
  getWorkerCollaborationOverview,
  getWorkerResourceLease,
  getWorkerScope,
  listWorkerArtifactReads,
  listWorkerArtifactShares,
  listWorkerInbox,
  listWorkerResourceLeases,
  listWorkerScopes,
  markWorkerMessageRead,
  readWorkerScopedFile,
  readWorkerSharedArtifact,
  recordWorkerScopeUsage,
  releaseWorkerResourceLease,
  renewWorkerResourceLease,
  revokeWorkerArtifactShare,
  sendWorkerMessage,
  shareWorkerArtifact,
  writeWorkerScopedFile
} from '../db/worker-collaboration'

let dir: string
let dbPath: string
let store: AdeStore
let projectId: string
let otherProjectId: string
let orderId: string
let taskA: Task
let taskB: Task
let requestSeq = 0

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '两名 Worker 各自写一份同名报告，必要时交接。' },
    intent: { summary: '验证同一工单下独立并行与跨任务交接', expectedOutcome: '两份报告与可核验的交接记录' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交一份可核验的报告',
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

function createOrderEnv(projectIdValue: string, suffix: string): { orderId: string; taskA: Task; taskB: Task } {
  const created = createWorkOrderProposal(store, {
    projectId: projectIdValue,
    content: orderContent('AA-08 工单 ' + suffix)
  })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'aa08-init-' + suffix
  })
  const taskOne = store.createTask({
    projectId: projectIdValue,
    title: '独立任务 A ' + suffix,
    agentRole: 'coordinator'
  })
  const taskTwo = store.createTask({
    projectId: projectIdValue,
    title: '独立任务 B ' + suffix,
    agentRole: 'coordinator'
  })
  linkTask(store, { taskId: taskOne.id, orderId: created.order.id, purpose: 'direct', criterionIds: ['report'] })
  linkTask(store, { taskId: taskTwo.id, orderId: created.order.id, purpose: 'direct', criterionIds: ['report'] })
  return { orderId: created.order.id, taskA: taskOne, taskB: taskTwo }
}

function makeScope(task: Task, workerId: string, extra: Record<string, unknown> = {}) {
  return createWorkerScope(store, {
    orderId,
    taskId: task.id,
    workerId,
    workspaceDir: join(dir, 'workers', workerId),
    ...extra
  })
}

function addAcceptedArtifact(task: Task, label: string, content: string, versionNo: number): Asset {
  const artifactDir = join(dir, 'artifacts')
  mkdirSync(artifactDir, { recursive: true })
  const filePath = join(artifactDir, task.id + '-' + label.replace(/[^a-zA-Z0-9._-]/g, '_') + '-v' + versionNo + '.md')
  writeFileSync(filePath, content, 'utf8')
  const asset = store.createAsset({
    projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: sha256(content),
    versionNo,
    outputLabel: label,
    verificationStatus: 'verified'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
  const current = store.getTask(task.id)!
  if (current.status !== 'done') store.updateTaskStatus(task.id, 'done')
  return asset
}

function expectWorkerError(fn: () => unknown): WorkerCollaborationError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(WorkerCollaborationError)
    return error as WorkerCollaborationError
  }
  throw new Error('expected WorkerCollaborationError but the call succeeded')
}

beforeEach(() => {
  requestSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'tk-money-aa08-collab-'))
  dbPath = join(dir, 'ade.sqlite')
  store = new AdeStore(dbPath)
  projectId = store.createProject({ name: 'AA-08 主项目', category: 'SaaS' }).id
  otherProjectId = store.createProject({ name: 'AA-08 其他项目', category: 'SaaS' }).id
  const env = createOrderEnv(projectId, 'main')
  orderId = env.orderId
  taskA = env.taskA
  taskB = env.taskB
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // 已经关闭
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

describe('AA-08 Worker 独立 scope、输入版本与隔离目录', () => {
  it('同一工单两个独立 Worker scope 同时 active，各自冻结输入版本并可写同名文件', () => {
    store.updateTask({ taskId: taskA.id, inputRefs: ['brief-v1'] })
    const a = createWorkerScope(store, {
      orderId,
      taskId: taskA.id,
      workerId: 'worker-a',
      workspaceDir: join(dir, 'workers', 'a'),
      now: '2026-12-17T01:00:00.000Z'
    })
    const b = createWorkerScope(store, {
      orderId,
      taskId: taskB.id,
      workerId: 'worker-b',
      workspaceDir: join(dir, 'workers', 'b'),
      now: '2026-12-17T01:00:01.000Z'
    })

    expect(a.id).not.toBe(b.id)
    expect(a.status).toBe('active')
    expect(b.status).toBe('active')
    expect(listWorkerScopes(store, { orderId, status: 'active' }).map((scope) => scope.id).sort()).toEqual(
      [a.id, b.id].sort()
    )
    expect(a.taskId).toBe(taskA.id)
    expect(a.workerId).toBe('worker-a')
    expect(a.baselineVersion).toBe(1)
    expect(a.inputHash).not.toBe(b.inputHash)
    expect(a.inputVersion).toBe('in_' + a.inputHash.slice(0, 24))
    expect(a.inputManifest.taskInputRefs).toEqual(['brief-v1'])
    expect(b.inputManifest.taskInputRefs).toEqual([])
    expect(checkWorkerScopeInputVersion(store, a.id).current).toBe(true)
    expect(checkWorkerScopeInputVersion(store, b.id).current).toBe(true)

    const writeA = writeWorkerScopedFile(store, { scopeId: a.id, relativePath: 'report.md', content: '报告 A v1' })
    const writeB = writeWorkerScopedFile(store, { scopeId: b.id, relativePath: 'report.md', content: '报告 B v1' })
    expect(writeA.relativePath).toBe('report.md')
    expect(writeB.relativePath).toBe('report.md')
    expect(writeA.path).not.toBe(writeB.path)
    expect(writeA.sha256).not.toBe(writeB.sha256)
    expect(existsSync(writeA.path)).toBe(true)
    expect(existsSync(writeB.path)).toBe(true)
    expect(readFileSync(writeA.path, 'utf8')).toBe('报告 A v1')
    expect(readFileSync(writeB.path, 'utf8')).toBe('报告 B v1')
    expect(readWorkerScopedFile(store, { scopeId: a.id, relativePath: 'report.md' }).sha256).toBe(writeA.sha256)

    // 两个活跃区间重叠：a 起 → b 起 → a 止 → b 止。
    const closedA = closeWorkerScope(store, { scopeId: a.id, now: '2026-12-17T01:00:10.000Z' })
    const bStillActive = getWorkerScope(store, b.id)!
    expect(closedA.status).toBe('completed')
    expect(bStillActive.status).toBe('active')
    expect(Date.parse(closedA.closedAt!)).toBeGreaterThan(Date.parse(b.createdAt))
    const closedB = closeWorkerScope(store, { scopeId: b.id, now: '2026-12-17T01:00:20.000Z' })
    expect(Date.parse(closedB.closedAt!)).toBeGreaterThan(Date.parse(closedA.closedAt!))

    // 输入版本漂移只影响被替换输入的任务 scope。
    store.updateTask({ taskId: taskA.id, inputRefs: ['brief-v2'] })
    const driftA = checkWorkerScopeInputVersion(store, a.id)
    expect(driftA.current).toBe(false)
    expect(driftA.currentHash).not.toBe(driftA.frozenHash)
    expect(checkWorkerScopeInputVersion(store, b.id).current).toBe(true)
  })

  it('workspace 重叠被拒绝；越界相对路径与绝对路径被拒绝且不能读到其他 Worker 的文件', () => {
    const a = makeScope(taskA, 'worker-a')
    const conflict = expectWorkerError(() =>
      createWorkerScope(store, {
        orderId,
        taskId: taskB.id,
        workerId: 'worker-a-dup',
        workspaceDir: a.workspaceDir
      })
    )
    expect(conflict.code).toBe(E.WORKSPACE_CONFLICT)

    const nested = expectWorkerError(() =>
      createWorkerScope(store, {
        orderId,
        taskId: taskB.id,
        workerId: 'worker-a-nested',
        workspaceDir: join(a.workspaceDir, 'nested')
      })
    )
    expect(nested.code).toBe(E.WORKSPACE_CONFLICT)
    expect(existsSync(join(a.workspaceDir, 'nested'))).toBe(false)

    writeWorkerScopedFile(store, { scopeId: a.id, relativePath: 'report.md', content: 'A only' })
    const b = makeScope(taskB, 'worker-b')
    writeWorkerScopedFile(store, { scopeId: b.id, relativePath: 'report.md', content: 'B only' })

    const traversal = expectWorkerError(() =>
      writeWorkerScopedFile(store, { scopeId: a.id, relativePath: '../worker-b/report.md', content: 'hacked' })
    )
    expect(traversal.code).toBe(E.WORKSPACE_ESCAPE)
    const absolute = expectWorkerError(() =>
      writeWorkerScopedFile(store, { scopeId: a.id, relativePath: join(dir, 'outside.md'), content: 'hacked' })
    )
    expect(absolute.code).toBe(E.WORKSPACE_ESCAPE)
    expect(existsSync(join(dir, 'outside.md'))).toBe(false)

    const crossRead = expectWorkerError(() =>
      readWorkerScopedFile(store, { scopeId: a.id, relativePath: '../worker-b/report.md' })
    )
    expect(crossRead.code).toBe(E.WORKSPACE_ESCAPE)
    expect(readFileSync(join(b.workspaceDir, 'report.md'), 'utf8')).toBe('B only')
    expect(readFileSync(join(a.workspaceDir, 'report.md'), 'utf8')).toBe('A only')
  })

  it('预算按 scope 独立累计：用尽或拒绝不会动到另一个 Worker 的同额度', () => {
    const a = makeScope(taskA, 'worker-a', { budget: { maxModelCalls: 1, maxCostUsd: 0.5 } })
    const b = makeScope(taskB, 'worker-b', { budget: { maxModelCalls: 2 } })

    const first = chargeWorkerScopeBudget(store, { scopeId: a.id, modelCalls: 1, costUsd: 0.25 })
    expect(first.ok).toBe(true)
    expect(getWorkerScope(store, a.id)!.usage).toMatchObject({ modelCalls: 1, costUsd: 0.25 })

    const blocked = chargeWorkerScopeBudget(store, { scopeId: a.id, modelCalls: 1 })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.code).toBe(E.BUDGET_EXHAUSTED)
      expect(blocked.limit).toBe('modelCalls')
      expect(blocked.limitValue).toBe(1)
      expect(blocked.used).toBe(1)
      expect(blocked.requested).toBe(1)
    }
    expect(getWorkerScope(store, a.id)!.usage.modelCalls).toBe(1)

    const bCharged = chargeWorkerScopeBudget(store, { scopeId: b.id, modelCalls: 2 })
    expect(bCharged.ok).toBe(true)
    expect(getWorkerScope(store, b.id)!.usage.modelCalls).toBe(2)

    expect(chargeWorkerScopeBudget(store, { scopeId: a.id, costUsd: 0.25 }).ok).toBe(true)
    const costBlocked = chargeWorkerScopeBudget(store, { scopeId: a.id, costUsd: 0.01 })
    expect(costBlocked.ok).toBe(false)
    if (!costBlocked.ok) expect(costBlocked.limit).toBe('costUsd')

    const pureBlock = evaluateWorkerBudgetCharge(
      { costUsd: 0, modelCalls: 0, toolActions: 0, wallClockMs: 0 },
      { maxCostUsd: null, maxModelCalls: 1, maxToolActions: null, maxWallClockMs: null },
      { modelCalls: 2 }
    )
    expect(pureBlock.allowed).toBe(false)

    closeWorkerScope(store, { scopeId: a.id })
    expect(expectWorkerError(() => chargeWorkerScopeBudget(store, { scopeId: a.id, modelCalls: 1 })).code).toBe(
      E.SCOPE_NOT_ACTIVE
    )
  })

  it('预算拒绝后 recordWorkerScopeUsage 补记已发生用量：允许超过上限，后续扣账仍被拒', () => {
    const a = makeScope(taskA, 'worker-a', { budget: { maxModelCalls: 2, maxCostUsd: null, maxToolActions: 3, maxWallClockMs: null } })

    expect(chargeWorkerScopeBudget(store, { scopeId: a.id, modelCalls: 2 }).ok).toBe(true)

    // 已发生但被整单拒掉的用量：拒绝时一起丢弃会让账本少记，补记后允许 usage 越过上限。
    const reconciled = recordWorkerScopeUsage(store, {
      scopeId: a.id, modelCalls: 1, toolActions: 4, costUsd: 0.2, now: '2026-12-17T01:05:00.000Z'
    })
    expect(reconciled.usage).toMatchObject({ modelCalls: 3, toolActions: 4, costUsd: 0.2 })

    const further = chargeWorkerScopeBudget(store, { scopeId: a.id, modelCalls: 1 })
    expect(further.ok).toBe(false)
    if (!further.ok) {
      expect(further.code).toBe(E.BUDGET_EXHAUSTED)
      expect(further.limit).toBe('modelCalls')
      expect(further.used).toBe(3)
    }

    closeWorkerScope(store, { scopeId: a.id })
    expect(expectWorkerError(() => recordWorkerScopeUsage(store, { scopeId: a.id, modelCalls: 1 })).code).toBe(
      E.SCOPE_NOT_ACTIVE
    )
  })

  it('账号租约同一时刻只有一个持有者；过期可被接管且旧 token 失效；同名文件租约按绝对路径区分', () => {
    const account = store.createAccountTrack({
      projectId,
      name: 'AA-08 共享账号',
      platform: 'tiktok',
      accountKind: 'tiktok_official'
    })
    const otherAccount = store.createAccountTrack({
      projectId: otherProjectId,
      name: '其他项目账号',
      platform: 'tiktok',
      accountKind: 'tiktok_official'
    })
    const a = makeScope(taskA, 'worker-a')
    const b = makeScope(taskB, 'worker-b')
    const t0 = '2026-12-17T02:00:00.000Z'

    const claimA = claimWorkerResourceLease(store, {
      scopeId: a.id,
      resourceKind: 'account',
      resourceKey: account.id,
      ttlMs: 1000,
      now: t0
    })
    expect(claimA.acquired).toBe(true)
    if (!claimA.acquired) throw new Error('expected A to acquire the account lease')
    expect(claimA.reused).toBe(false)
    expect(claimA.lease.fence).toBe(1)

    // 另开一条 SQLite 连接也读得到同一租约，因此互斥不是内存里的假状态。
    const secondConnection = new AdeStore(dbPath)
    try {
      const viaOtherConnection = claimWorkerResourceLease(secondConnection, {
        scopeId: b.id,
        resourceKind: 'account',
        resourceKey: account.id,
        ttlMs: 1000,
        now: t0
      })
      expect(viaOtherConnection.acquired).toBe(false)
      if (!viaOtherConnection.acquired) expect(viaOtherConnection.holder.leaseId).toBe(claimA.lease.id)
    } finally {
      secondConnection.close()
    }

    const claimB = claimWorkerResourceLease(store, {
      scopeId: b.id,
      resourceKind: 'account',
      resourceKey: account.id,
      ttlMs: 1000,
      now: t0
    })
    expect(claimB.acquired).toBe(false)
    if (!claimB.acquired) {
      expect(claimB.code).toBe(E.LEASE_FENCE_CONFLICT)
      expect(claimB.holder.scopeId).toBe(a.id)
      expect(claimB.holder.leaseId).toBe(claimA.lease.id)
      expect(claimB.holder.fence).toBe(1)
    }

    const reentrant = claimWorkerResourceLease(store, {
      scopeId: a.id,
      resourceKind: 'account',
      resourceKey: account.id,
      ttlMs: 1000,
      now: t0
    })
    expect(reentrant.acquired).toBe(true)
    if (reentrant.acquired) {
      expect(reentrant.reused).toBe(true)
      expect(reentrant.lease.id).toBe(claimA.lease.id)
    }

    const afterExpiry = new Date(Date.parse(t0) + 1001).toISOString()
    const takeover = claimWorkerResourceLease(store, {
      scopeId: b.id,
      resourceKind: 'account',
      resourceKey: account.id,
      ttlMs: 1000,
      now: afterExpiry
    })
    expect(takeover.acquired).toBe(true)
    if (!takeover.acquired) throw new Error('expected B to take over the expired lease')
    expect(takeover.reused).toBe(false)
    expect(takeover.lease.fence).toBe(2)
    expect(getWorkerResourceLease(store, claimA.lease.id)?.status).toBe('expired')

    const staleRenew = renewWorkerResourceLease(store, {
      leaseId: claimA.lease.id,
      leaseToken: claimA.lease.leaseToken,
      now: afterExpiry
    })
    expect(staleRenew.renewed).toBe(false)
    expect(
      releaseWorkerResourceLease(store, {
        leaseId: claimA.lease.id,
        leaseToken: claimA.lease.leaseToken,
        now: afterExpiry
      })
    ).toBe(false)

    const renewed = renewWorkerResourceLease(store, {
      leaseId: takeover.lease.id,
      leaseToken: takeover.lease.leaseToken,
      ttlMs: 1000,
      now: afterExpiry
    })
    expect(renewed.renewed).toBe(true)
    expect(
      releaseWorkerResourceLease(store, {
        leaseId: takeover.lease.id,
        leaseToken: takeover.lease.leaseToken,
        now: afterExpiry
      })
    ).toBe(true)
    expect(listWorkerResourceLeases(store, { scopeId: b.id, status: 'held' })).toEqual([])

    // 同名文件在不同隔离目录内是两个不同 resourceKey，各自可以持有。
    const fileA = claimWorkerResourceLease(store, { scopeId: a.id, resourceKind: 'file_write', resourceKey: 'report.md' })
    const fileB = claimWorkerResourceLease(store, { scopeId: b.id, resourceKind: 'file_write', resourceKey: 'report.md' })
    expect(fileA.acquired).toBe(true)
    expect(fileB.acquired).toBe(true)
    if (fileA.acquired && fileB.acquired) {
      expect(fileA.lease.resourceKey).not.toBe(fileB.lease.resourceKey)
      expect(fileA.lease.resourceKey).toBe(join(a.workspaceDir, 'report.md'))
      expect(fileB.lease.resourceKey).toBe(join(b.workspaceDir, 'report.md'))
    }

    const crossAccount = expectWorkerError(() =>
      claimWorkerResourceLease(store, {
        scopeId: a.id,
        resourceKind: 'account',
        resourceKey: otherAccount.id
      })
    )
    expect(crossAccount.code).toBe(E.CROSS_PROJECT_REFERENCE)
  })
})

describe('AA-08 协作消息与产物交接', () => {
  it('消息按 requestId 幂等、seq 递增、未读可见，处理结果只能提交一次', () => {
    const a = makeScope(taskA, 'worker-a')
    const b = makeScope(taskB, 'worker-b')

    const sent = sendWorkerMessage(store, {
      requestId: 'req-downstream-1',
      sourceScopeId: b.id,
      targetScopeId: a.id,
      question: '请提供报告当前版本',
      now: '2026-12-17T03:00:00.000Z'
    })
    expect(sent.inserted).toBe(true)
    expect(sent.message.seq).toBe(1)
    expect(sent.message.status).toBe('unread')
    expect(sent.message.sourceTaskId).toBe(taskB.id)
    expect(sent.message.targetScopeId).toBe(a.id)
    expect(sent.message.targetTaskId).toBe(taskA.id)
    expect(sent.message.baselineVersion).toBe(1)
    expect(sent.message.messageVersion).toBe(1)

    const replay = sendWorkerMessage(store, {
      requestId: 'req-downstream-1',
      sourceScopeId: b.id,
      targetScopeId: a.id,
      question: '请提供报告当前版本'
    })
    expect(replay.inserted).toBe(false)
    expect(replay.message).toEqual(sent.message)

    const conflict = expectWorkerError(() =>
      sendWorkerMessage(store, {
        requestId: 'req-downstream-1',
        sourceScopeId: b.id,
        targetScopeId: a.id,
        question: '内容不同的重复投递'
      })
    )
    expect(conflict.code).toBe(E.MESSAGE_REQUEST_CONFLICT)

    const sent2 = sendWorkerMessage(store, {
      requestId: 'req-downstream-2',
      sourceScopeId: b.id,
      targetScopeId: a.id,
      question: '补充：需要最新版本'
    })
    expect(sent2.inserted).toBe(true)
    expect(sent2.message.seq).toBe(2)

    expect(listWorkerInbox(store, a.id).map((message) => message.requestId)).toEqual([
      'req-downstream-1',
      'req-downstream-2'
    ])
    expect(getWorkerCollaborationOverview(store, a.id).unreadCount).toBe(2)

    const read = markWorkerMessageRead(store, { messageId: sent.message.id, scopeId: a.id })
    expect(read.changed).toBe(true)
    expect(read.message.status).toBe('read')
    expect(markWorkerMessageRead(store, { messageId: sent.message.id, scopeId: a.id }).changed).toBe(false)

    const completed = completeWorkerMessage(store, {
      messageId: sent.message.id,
      scopeId: a.id,
      result: '已提供报告 v1 的共享引用。',
      resultJson: { shareId: 'placeholder-share-id' }
    })
    expect(completed.completed).toBe(true)
    expect(completed.message.status).toBe('completed')
    const again = completeWorkerMessage(store, {
      messageId: sent.message.id,
      scopeId: a.id,
      result: '已提供报告 v1 的共享引用。',
      resultJson: { shareId: 'placeholder-share-id' }
    })
    expect(again.completed).toBe(false)

    const rewrite = expectWorkerError(() =>
      completeWorkerMessage(store, { messageId: sent.message.id, scopeId: a.id, result: '改写结果' })
    )
    expect(rewrite.code).toBe(E.MESSAGE_ALREADY_COMPLETED)
    const forbidden = expectWorkerError(() =>
      completeWorkerMessage(store, { messageId: sent.message.id, scopeId: b.id, result: '越权处理' })
    )
    expect(forbidden.code).toBe(E.MESSAGE_FORBIDDEN)

    expect(getWorkerCollaborationOverview(store, a.id).unreadCount).toBe(1)
    expect(getWorkerCollaborationOverview(store, a.id).unreadMessages[0].requestId).toBe('req-downstream-2')
  })

  it('已验收上游产物才能共享给同工单目标任务；读取记录实际版本/哈希，新版本与撤销后旧依据过期', () => {
    const a = makeScope(taskA, 'worker-a')
    const b = makeScope(taskB, 'worker-b')
    const v1 = addAcceptedArtifact(taskA, 'report.md', 'report v1', 1)
    const shared = shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: v1.id, targetTaskId: taskB.id })
    expect(shared.created).toBe(true)
    expect(shared.share.state).toBe('active')
    expect(shared.share.stateCode).toBe('OK')
    expect(shared.share.artifactVersionNo).toBe(1)
    expect(shared.share.artifactSha256).toBe(v1.sha256)

    const message = sendWorkerMessage(store, {
      requestId: 'req-share-ref',
      sourceScopeId: b.id,
      targetScopeId: a.id,
      question: '请交接已验收的报告',
      artifactRefs: [{ artifactId: v1.id, shareId: shared.share.id }]
    })
    expect(message.message.artifactRefs).toEqual([
      { artifactId: v1.id, versionNo: 1, sha256: v1.sha256, shareId: shared.share.id }
    ])

    const wrongReader = expectWorkerError(() =>
      readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: a.id })
    )
    expect(wrongReader.code).toBe(E.SHARE_FORBIDDEN)

    const first = readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: b.id })
    expect(first.ok).toBe(true)
    if (first.ok) {
      expect(first.content).toBe('report v1')
      expect(first.read.artifactVersionNo).toBe(1)
      expect(first.read.sha256).toBe(v1.sha256)
      expect(first.read.observedSha256).toBe(v1.sha256)
      expect(first.read.status).toBe('valid')
      expect(first.read.currentStatus).toBe('valid')
    }
    expect(listWorkerArtifactReads(store, { readerScopeId: b.id })[0].currentStatus).toBe('valid')

    const v2 = addAcceptedArtifact(taskA, 'report.md', 'report v2', 2)
    const stale = getWorkerArtifactShare(store, shared.share.id)!
    expect(stale.state).toBe('stale')
    expect(stale.stateCode).toBe('NEWER_VERSION')
    expect(stale.latestVersionNo).toBe(2)
    expect(stale.latestArtifactId).toBe(v2.id)

    const afterNewVersion = readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: b.id })
    expect(afterNewVersion.ok).toBe(false)
    if (!afterNewVersion.ok) {
      expect(afterNewVersion.code).toBe(E.SHARE_STALE)
      expect(afterNewVersion.read.status).toBe('stale')
    }
    expect(listWorkerArtifactReads(store, { readerScopeId: b.id }).every((read) => read.currentStatus === 'stale')).toBe(true)
    expect(getWorkerCollaborationOverview(store, b.id).staleReads.length).toBeGreaterThan(0)

    const revoked = revokeWorkerArtifactShare(store, {
      shareId: shared.share.id,
      actor: 'ceo',
      reason: '撤销该报告的共享',
      now: '2026-12-17T04:00:00.000Z'
    })
    expect(revoked.state).toBe('revoked')
    expect(revoked.stateCode).toBe('SHARE_REVOKED')
    const afterRevoke = readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: b.id })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) expect(afterRevoke.code).toBe(E.SHARE_REVOKED)
    expect(listWorkerArtifactReads(store, { readerScopeId: b.id }).every((read) => read.currentStatus === 'revoked')).toBe(true)
    expect(getWorkerCollaborationOverview(store, b.id).revokedReads.length).toBeGreaterThan(0)

    const reshared = shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: v2.id, targetTaskId: taskB.id })
    expect(reshared.created).toBe(true)
    expect(reshared.share.id).not.toBe(shared.share.id)
    const fresh = readWorkerSharedArtifact(store, { shareId: reshared.share.id, readerScopeId: b.id })
    expect(fresh.ok).toBe(true)
    if (fresh.ok) {
      expect(fresh.content).toBe('report v2')
      expect(fresh.read.artifactVersionNo).toBe(2)
      expect(fresh.read.observedSha256).toBe(v2.sha256)
    }
  })

  it('未验收或非本任务产物不能共享；跨项目读取、跨项目消息与目标任务越权被拒', () => {
    const a = makeScope(taskA, 'worker-a')
    const b = makeScope(taskB, 'worker-b')

    const pendingFile = join(dir, 'pending.md')
    writeFileSync(pendingFile, 'pending content', 'utf8')
    const pending = store.createAsset({
      projectId,
      taskId: taskA.id,
      kind: 'document',
      filePath: pendingFile,
      sha256: sha256('pending content'),
      outputLabel: 'report.md',
      verificationStatus: 'pending_verification'
    })
    const notAccepted = expectWorkerError(() =>
      shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: pending.id, targetTaskId: taskB.id })
    )
    expect(notAccepted.code).toBe(E.ARTIFACT_NOT_ACCEPTED)

    const v1 = addAcceptedArtifact(taskA, 'report.md', 'accepted report', 1)
    const wrongOwner = expectWorkerError(() =>
      shareWorkerArtifact(store, { sourceScopeId: b.id, artifactId: v1.id, targetTaskId: taskA.id })
    )
    expect(wrongOwner.code).toBe(E.ARTIFACT_NOT_OWNED)

    const other = createOrderEnv(otherProjectId, 'other')
    const crossTarget = expectWorkerError(() =>
      shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: v1.id, targetTaskId: other.taskB.id })
    )
    expect(crossTarget.code).toBe(E.CROSS_PROJECT_REFERENCE)

    const otherScope = createWorkerScope(store, {
      orderId: other.orderId,
      taskId: other.taskA.id,
      workerId: 'other-worker-a',
      workspaceDir: join(dir, 'workers', 'other-a')
    })
    const shared = shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: v1.id, targetTaskId: taskB.id })
    expect(shared.created).toBe(true)
    const crossRead = expectWorkerError(() =>
      readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: otherScope.id })
    )
    expect(crossRead.code).toBe(E.CROSS_PROJECT_REFERENCE)

    const crossMessage = expectWorkerError(() =>
      sendWorkerMessage(store, {
        requestId: 'req-cross-project',
        sourceScopeId: b.id,
        targetScopeId: otherScope.id,
        question: '跨项目消息'
      })
    )
    expect(crossMessage.code).toBe(E.CROSS_PROJECT_REFERENCE)
    const crossMessageTask = expectWorkerError(() =>
      sendWorkerMessage(store, {
        requestId: 'req-cross-project-task',
        sourceScopeId: b.id,
        targetTaskId: other.taskA.id,
        question: '跨项目目标任务消息'
      })
    )
    expect(crossMessageTask.code).toBe(E.CROSS_PROJECT_REFERENCE)
  })

  it('scope、消息、共享与读取在关闭并重新打开 SQLite 后仍保留', () => {
    const a = makeScope(taskA, 'worker-a')
    const b = makeScope(taskB, 'worker-b')
    writeWorkerScopedFile(store, { scopeId: a.id, relativePath: 'report.md', content: 'persisted report' })
    const artifact = addAcceptedArtifact(taskA, 'report.md', 'persisted report', 1)
    const shared = shareWorkerArtifact(store, { sourceScopeId: a.id, artifactId: artifact.id, targetTaskId: taskB.id })
    const read = readWorkerSharedArtifact(store, { shareId: shared.share.id, readerScopeId: b.id })
    expect(read.ok).toBe(true)
    sendWorkerMessage(store, {
      requestId: 'req-persist',
      sourceScopeId: b.id,
      targetScopeId: a.id,
      question: '重启前投递'
    })

    store.close()
    store = new AdeStore(dbPath)
    expect(getWorkerScope(store, a.id)?.status).toBe('active')
    expect(getWorkerScope(store, a.id)?.workspaceDir).toBe(a.workspaceDir)
    expect(readWorkerScopedFile(store, { scopeId: a.id, relativePath: 'report.md' }).content).toBe('persisted report')
    expect(getWorkerArtifactShare(store, shared.share.id)?.state).toBe('active')
    expect(listWorkerArtifactReads(store, { readerScopeId: b.id })[0]?.currentStatus).toBe('valid')
    expect(listWorkerInbox(store, a.id).map((message) => message.requestId)).toEqual(['req-persist'])
    expect(listWorkerArtifactShares(store, { targetTaskId: taskB.id })).toHaveLength(1)
  })

  it('纯判定：分享状态与读取依据过期不依赖持久层也能得到同一结果', () => {
    const active = evaluateWorkerArtifactShareState({
      revoked: false,
      shareProjectId: 'p',
      shareTaskId: 't',
      shareArtifactVersionNo: 1,
      shareArtifactSha256: 'h1',
      snapshot: { projectId: 'p', taskId: 't', versionNo: 1, sha256: 'h1' },
      snapshotAccepted: true,
      latest: { artifactId: 'a1', versionNo: 1, sha256: 'h1' }
    })
    expect(active.state).toBe('active')
    expect(active.code).toBe('OK')

    const stale = evaluateWorkerArtifactShareState({
      revoked: false,
      shareProjectId: 'p',
      shareTaskId: 't',
      shareArtifactVersionNo: 1,
      shareArtifactSha256: 'h1',
      snapshot: { projectId: 'p', taskId: 't', versionNo: 1, sha256: 'h1' },
      snapshotAccepted: false,
      latest: { artifactId: 'a2', versionNo: 2, sha256: 'h2' }
    })
    expect(stale).toMatchObject({ state: 'stale', code: 'NEWER_VERSION' })

    const revoked = evaluateWorkerArtifactShareState({
      revoked: true,
      shareProjectId: 'p',
      shareTaskId: 't',
      shareArtifactVersionNo: 1,
      shareArtifactSha256: 'h1',
      snapshot: null,
      snapshotAccepted: false,
      latest: null
    })
    expect(revoked.state).toBe('revoked')

    const validBasis = evaluateWorkerArtifactReadReference({
      shareState: 'active',
      shareArtifactVersionNo: 1,
      shareArtifactSha256: 'h1',
      readStatus: 'valid',
      readArtifactVersionNo: 1,
      readSha256: 'h1'
    })
    expect(validBasis).toBe('valid')
    expect(
      evaluateWorkerArtifactReadReference({
        shareState: 'active',
        shareArtifactVersionNo: 2,
        shareArtifactSha256: 'h2',
        readStatus: 'valid',
        readArtifactVersionNo: 1,
        readSha256: 'h1'
      })
    ).toBe('stale')
    expect(
      evaluateWorkerArtifactReadReference({
        shareState: 'revoked',
        shareArtifactVersionNo: 1,
        shareArtifactSha256: 'h1',
        readStatus: 'valid',
        readArtifactVersionNo: 1,
        readSha256: 'h1'
      })
    ).toBe('revoked')
  })
})

describe('browser_page collaboration resource lease', () => {
  it('enforces one holder per browser-tab key, releases on WorkerScope close, and fences takeover', () => {
    const scopeA = makeScope(taskA, 'browser-worker-a')
    const scopeB = makeScope(taskB, 'browser-worker-b')
    const resourceKey = 'browser-tab:tab_contract_test'
    const first = claimWorkerResourceLease(store, {
      scopeId: scopeA.id, resourceKind: 'browser_page', resourceKey
    })
    expect(first.acquired).toBe(true)
    if (!first.acquired) return

    const busy = claimWorkerResourceLease(store, {
      scopeId: scopeB.id, resourceKind: 'browser_page', resourceKey
    })
    expect(busy.acquired).toBe(false)
    if (!busy.acquired) expect(busy.holder.scopeId).toBe(scopeA.id)

    expect(releaseWorkerResourceLease(store, {
      leaseId: first.lease.id, leaseToken: first.lease.leaseToken
    })).toBe(true)
    const second = claimWorkerResourceLease(store, {
      scopeId: scopeB.id, resourceKind: 'browser_page', resourceKey
    })
    expect(second.acquired).toBe(true)
    if (!second.acquired) return
    expect(second.lease.fence).toBe(first.lease.fence + 1)
    expect(second.lease.id).not.toBe(first.lease.id)

    closeWorkerScope(store, { scopeId: scopeB.id, status: 'completed' })
    expect(getWorkerResourceLease(store, second.lease.id)?.status).toBe('released')
    expect(listWorkerResourceLeases(store, {
      resourceKind: 'browser_page', resourceKey, status: 'held'
    })).toEqual([])
  })

  it('round-trips the Main broker payload contract through the Utility browser_page handlers', async () => {
    const scopeA = makeScope(taskA, 'broker-worker-a')
    const scopeB = makeScope(taskB, 'broker-worker-b')
    const gateway = {
      async call(method: string, params?: unknown): Promise<any> {
        switch (method) {
          case IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM:
            return claimBrowserPageResourceLease(store, params as any)
          case IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT:
            return assertBrowserPageResourceLease(store, params as any)
          case IPC_CHANNELS.BROWSER_PAGE_LEASE_RELEASE:
            return releaseBrowserPageResourceLease(store, params as any)
          default:
            throw new Error('unexpected method ' + method)
        }
      }
    }
    const scopeKeyA = { workerScopeId: scopeA.id, workerId: scopeA.workerId, contextScopeId: `work_order:${orderId}` }
    const first = await claimBrowserPageLease(gateway, {
      ...scopeKeyA, grantId: 'g-a', tabId: 'tab_broker_1'
    })
    expect(first.acquired).toBe(true)
    if (!first.acquired) return
    expect(first.binding).toMatchObject({ workerScopeId: scopeA.id, grantId: 'g-a', fence: 1 })
    expect(await assertBrowserPageLease(gateway, first.binding)).toBe(true)
    const busy = await claimBrowserPageLease(gateway, {
      workerScopeId: scopeB.id, workerId: scopeB.workerId, contextScopeId: `work_order:${orderId}`,
      grantId: 'g-b', tabId: 'tab_broker_1'
    })
    expect(busy.acquired).toBe(false)
    if (!busy.acquired) expect(busy.code).toBe('WORKER_LEASE_FENCE_CONFLICT')

    expect(await releaseBrowserPageLease(gateway, first.binding)).toBe(true)
    expect(await releaseBrowserPageLease({
      async call() { throw new Error('utility rpc down') }
    }, first.binding)).toBe(false)
    expect(await assertBrowserPageLease(gateway, first.binding)).toBe(false)
    const second = await claimBrowserPageLease(gateway, {
      workerScopeId: scopeB.id, workerId: scopeB.workerId, contextScopeId: `work_order:${orderId}`,
      grantId: 'g-b', tabId: 'tab_broker_1'
    })
    expect(second.acquired).toBe(true)
    if (!second.acquired) return
    expect(second.binding.fence).toBe(first.binding.fence + 1)
    expect(second.binding.resourceLeaseId).not.toBe(first.binding.resourceLeaseId)
    closeWorkerScope(store, { scopeId: scopeB.id, status: 'cancelled' })
    expect(await assertBrowserPageLease(gateway, second.binding)).toBe(false)

    const wrong = await claimBrowserPageLease(gateway, {
      workerScopeId: scopeA.id, workerId: 'not-the-owner', contextScopeId: `work_order:${orderId}`,
      grantId: 'g-a', tabId: 'tab_broker_2'
    })
    expect(wrong).toEqual({ acquired: false, code: 'WORKER_SCOPE_MISMATCH' })
  })

  it('verifies WorkerScope identity against the run and computes the fixed WorkOrder origin union', () => {
    const setOrigins = (taskId: string, origins: string[]) => {
      store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?').run(
        JSON.stringify({
          mode: 'agent',
          executorId: 'generic_agent',
          runtimeMode: 'workspace',
          runtimeId: 'cli_codex',
          inputArtifactIds: [],
          expectedOutputs: [{
            key: 'report', kind: 'document', required: true, acceptanceCriteria: ['引用可追溯的来源']
          }],
          browserResearch: { allowedOrigins: origins }
        }),
        taskId
      )
    }
    setOrigins(taskA.id, ['https://example.com'])
    setOrigins(taskB.id, ['https://docs.example.org'])
    const runA = store.createAgentRun({
      taskId: taskA.id, projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    const runB = store.createAgentRun({
      taskId: taskB.id, projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    const scopeA = createWorkerScope(store, {
      orderId, taskId: taskA.id, runId: runA.id, workerId: 'verify-worker-a',
      workspaceDir: join(dir, 'workers', 'verify-worker-a')
    })
    const scopeB = createWorkerScope(store, {
      orderId, taskId: taskB.id, runId: runB.id, workerId: 'verify-worker-b',
      workspaceDir: join(dir, 'workers', 'verify-worker-b')
    })
    const input = {
      scopeId: scopeA.id,
      workerId: scopeA.workerId,
      contextScopeId: `work_order:${orderId}`,
      taskId: taskA.id,
      runId: runA.id,
      projectId
    }
    const verified = verifyBrowserWorkerScopePolicy(store, input)
    expect(verified).toMatchObject({
      ok: true,
      scopeId: scopeA.id,
      orderId,
      taskId: taskA.id,
      runId: runA.id,
      workerId: 'verify-worker-a',
      allowedOrigins: ['https://docs.example.org', 'https://example.com']
    })
    expect(verifyBrowserWorkerScopePolicy(store, { ...input, workerId: 'someone-else' }))
      .toEqual({ ok: false, code: 'WORKER_SCOPE_IDENTITY_MISMATCH' })
    expect(verifyBrowserWorkerScopePolicy(store, { ...input, runId: runB.id }))
      .toEqual({ ok: false, code: 'WORKER_SCOPE_RUN_MISMATCH' })
    expect(verifyBrowserWorkerScopePolicy(store, { ...input, contextScopeId: 'work_order:other' }))
      .toEqual({ ok: false, code: 'WORKER_SCOPE_ORDER_MISMATCH' })
    expect(verifyBrowserWorkerScopePolicy(store, { ...input, scopeId: scopeB.id, workerId: scopeB.workerId,
      taskId: taskB.id, runId: runB.id }).ok).toBe(true)
    closeWorkerScope(store, { scopeId: scopeA.id, status: 'completed' })
    expect(verifyBrowserWorkerScopePolicy(store, input))
      .toEqual({ ok: false, code: 'WORKER_SCOPE_NOT_ACTIVE' })
  })
})
