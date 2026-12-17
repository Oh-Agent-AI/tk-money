/**
 * Real Electron UtilityProcess boundary spike for the browser_page broker.
 *
 * The Main test process creates a WorkerScope-backed WorkOrder, forks the
 * bundled Utility entry, then exercises the same host-only IPC methods Main
 * uses for WorkerScope verification, claim/assert/release and fence takeover.
 */
import { app } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { IPC_CHANNELS } from '../src/shared/ipc'
import { BROWSER_MAIN_RPC_METHODS } from '../src/shared/browser-harness'
import type { Task } from '../src/shared/contracts'
import type { WorkOrderProposalContent } from '../src/shared/work-order-contracts'
import { UtilityBridge } from '../src/main/utility-bridge'
import { AdeStore } from '../src/utility/db/store'
import { createWorkerScope } from '../src/utility/db/worker-collaboration'
import {
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  linkTask,
  submitWorkOrderProposal
} from '../src/utility/db/work-orders'

interface WorkerScopeSeed {
  id: string
  workerId: string
}

interface ScopeVerification {
  ok: boolean
  code?: string
  scopeId?: string
  orderId?: string
  allowedOrigins?: string[]
}

interface LeaseClaimResponse {
  acquired: boolean
  code?: string
  lease?: {
    resourceLeaseId: string
    leaseToken: string
    fence: number
  }
}

interface LeaseAssertResponse {
  ok: boolean
  code?: string
}

const originA = 'https://example.com'
const originB = 'https://docs.example.org'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('UTILITY_BOUNDARY_ASSERT_FAILED: ' + message)
}

function makeOrder(store: AdeStore, projectId: string): { orderId: string; taskA: Task; taskB: Task } {
  const content: WorkOrderProposalContent = {
    title: 'Browser broker UtilityProcess boundary',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '两个 Worker 在同一工单范围内交接浏览器 Tab。' },
    intent: { summary: '验证 WorkerScope 与 browser_page 资源租约的真实 UtilityProcess 边界', expectedOutcome: '宿主校验与租约 IPC 全部通过' },
    constraints: [],
    criteria: [{
      id: 'report',
      statement: '提交一份可核验的报告',
      required: true,
      method: '本地研究',
      scope: '本工单',
      source: '任务交付',
      target: { kind: 'artifact', deliverable: 'report.md' },
      window: null,
      verifier: 'ceo'
    }],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
  const created = createWorkOrderProposal(store, { projectId, content })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'utility-boundary-init'
  })
  const taskA = store.createTask({ projectId, title: 'Boundary task A', agentRole: 'coordinator' })
  const taskB = store.createTask({ projectId, title: 'Boundary task B', agentRole: 'coordinator' })
  linkTask(store, { taskId: taskA.id, orderId: created.order.id, purpose: 'direct', criterionIds: ['report'] })
  linkTask(store, { taskId: taskB.id, orderId: created.order.id, purpose: 'direct', criterionIds: ['report'] })
  return { orderId: created.order.id, taskA, taskB }
}

function setBrowserOrigins(store: AdeStore, taskId: string, origins: string[]): void {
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

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-money-browser-boundary-'))
  const dbPath = join(dataDir, 'ade.sqlite')
  const utilityPath = resolve(process.cwd(), 'out/main/utility.js')
  assert(existsSync(utilityPath), `built utility entry missing: ${utilityPath}`)
  let bridge: UtilityBridge | null = null
  const report: Record<string, unknown> = {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    utilityPath
  }
  try {
    mkdirSync(join(dataDir, 'workers'), { recursive: true })
    const store = new AdeStore(dbPath, dataDir)
    const project = store.createProject({ name: 'Browser boundary project', category: 'SaaS' })
    const { orderId, taskA, taskB } = makeOrder(store, project.id)
    setBrowserOrigins(store, taskA.id, [originA])
    setBrowserOrigins(store, taskB.id, [originB])
    const runA = store.createAgentRun({
      taskId: taskA.id, projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    const runB = store.createAgentRun({
      taskId: taskB.id, projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex', status: 'running'
    })
    const scopeA = createWorkerScope(store, {
      orderId, taskId: taskA.id, runId: runA.id, workerId: 'boundary-worker-a',
      workspaceDir: join(dataDir, 'workers', 'boundary-a')
    }) as WorkerScopeSeed
    const scopeB = createWorkerScope(store, {
      orderId, taskId: taskB.id, runId: runB.id, workerId: 'boundary-worker-b',
      workspaceDir: join(dataDir, 'workers', 'boundary-b')
    }) as WorkerScopeSeed
    const orderRevision = getWorkOrder(store, orderId)!.revision
    store.close()

    let runningResolve!: () => void
    let runningReject!: (error: Error) => void
    const running = new Promise<void>((resolvePromise, rejectPromise) => {
      runningResolve = resolvePromise
      runningReject = rejectPromise
    })
    const mainRpcCalls: Array<{ method: string; params: unknown }> = []
    let closeContextSeenResolve!: (params: Record<string, unknown>) => void
    const closeContextSeen = new Promise<Record<string, unknown>>((resolvePromise) => {
      closeContextSeenResolve = resolvePromise
    })
    bridge = new UtilityBridge({
      utilityPath,
      dataDir,
      skillsDir: resolve(process.cwd(), 'skills'),
      requestTimeoutMs: 20_000,
      maxRestarts: 0,
      onMainRpc: async (method, params) => {
        mainRpcCalls.push({ method, params })
        if (method === BROWSER_MAIN_RPC_METHODS.CLOSE_CONTEXT) {
          closeContextSeenResolve(params as Record<string, unknown>)
          return { contextId: '', closed: false, closedTabs: 0, revokedGrantIds: [] }
        }
        throw new Error('unexpected Main RPC from boundary Utility: ' + method)
      },
      onStatusChange: (status) => {
        if (status.state === 'running') runningResolve()
        if (status.state === 'failed') runningReject(new Error(status.error ?? 'utility process failed'))
      }
    })
    bridge.start()
    await Promise.race([
      running,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('utility spawn timeout')), 20_000))
    ])
    report.utilityProcessStarted = true

    const contextScopeId = `work_order:${orderId}`
    const verifyParams = {
      scopeId: scopeA.id,
      workerId: scopeA.workerId,
      contextScopeId,
      taskId: taskA.id,
      runId: runA.id,
      projectId: project.id
    }
    const verified = await bridge.call<ScopeVerification>(IPC_CHANNELS.BROWSER_WORKER_SCOPE_VERIFY, verifyParams)
    assert(verified.ok, 'WorkerScope verification succeeds')
    assert(verified.scopeId === scopeA.id && verified.orderId === orderId, 'verified identity is returned')
    assert(
      JSON.stringify(verified.allowedOrigins) === JSON.stringify([originB, originA]),
      `WorkOrder allowedOrigins union is fixed: ${JSON.stringify(verified.allowedOrigins)}`
    )
    const wrongWorker = await bridge.call<ScopeVerification>(
      IPC_CHANNELS.BROWSER_WORKER_SCOPE_VERIFY,
      { ...verifyParams, workerId: 'someone-else' }
    )
    assert(!wrongWorker.ok && wrongWorker.code === 'WORKER_SCOPE_IDENTITY_MISMATCH', 'wrong workerId is rejected by Utility')

    const tabId = 'boundary-tab-1'
    const claimedA = await bridge.call<LeaseClaimResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM, {
      scopeId: scopeA.id, workerId: scopeA.workerId, contextScopeId, tabId
    })
    assert(claimedA.acquired && claimedA.lease, 'Worker A claims browser_page over real UtilityProcess IPC')
    const busyB = await bridge.call<LeaseClaimResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM, {
      scopeId: scopeB.id, workerId: scopeB.workerId, contextScopeId, tabId
    })
    assert(!busyB.acquired && busyB.code === 'WORKER_LEASE_FENCE_CONFLICT', 'Worker B sees a fence conflict while A holds')
    const assertedA = await bridge.call<LeaseAssertResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT, {
      resourceLeaseId: claimedA.lease.resourceLeaseId, leaseToken: claimedA.lease.leaseToken
    })
    assert(assertedA.ok, 'Worker A assert/renew succeeds')
    const releasedA = await bridge.call<{ released: boolean }>(IPC_CHANNELS.BROWSER_PAGE_LEASE_RELEASE, {
      resourceLeaseId: claimedA.lease.resourceLeaseId, leaseToken: claimedA.lease.leaseToken
    })
    assert(releasedA.released, 'Worker A releases its browser_page lease')
    const staleA = await bridge.call<LeaseAssertResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT, {
      resourceLeaseId: claimedA.lease.resourceLeaseId, leaseToken: claimedA.lease.leaseToken
    })
    assert(!staleA.ok, 'old token cannot assert after release')
    const claimedB = await bridge.call<LeaseClaimResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM, {
      scopeId: scopeB.id, workerId: scopeB.workerId, contextScopeId, tabId
    })
    assert(claimedB.acquired && claimedB.lease, 'Worker B claims after A release')
    assert(claimedB.lease.fence === claimedA.lease.fence + 1, 'fence increases by one on takeover')
    const assertedB = await bridge.call<LeaseAssertResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT, {
      resourceLeaseId: claimedB.lease.resourceLeaseId, leaseToken: claimedB.lease.leaseToken
    })
    assert(assertedB.ok, 'Worker B assert succeeds')
    await bridge.call(IPC_CHANNELS.BROWSER_PAGE_LEASE_RELEASE, {
      resourceLeaseId: claimedB.lease.resourceLeaseId, leaseToken: claimedB.lease.leaseToken
    })

    await bridge.call(IPC_CHANNELS.WORK_ORDERS_TRANSITION, {
      projectId: project.id,
      orderId,
      expectedRevision: orderRevision,
      action: 'cancel',
      reason: 'UtilityProcess boundary test terminal context cleanup'
    })
    const closeParams = await Promise.race([
      closeContextSeen,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('terminal WorkOrder did not call browser.harness.closeContext')), 5_000
      ))
    ])
    assert(closeParams.projectId === project.id &&
      closeParams.contextScopeId === contextScopeId &&
      closeParams.reason === 'work_order_cancelled' &&
      mainRpcCalls.some((call) => call.method === BROWSER_MAIN_RPC_METHODS.CLOSE_CONTEXT),
      'cancelling the WorkOrder sends the host closeContext RPC')
    report.workerScopeVerified = true
    report.allowedOrigins = verified.allowedOrigins
    report.fenceTakeover = { from: claimedA.lease.fence, to: claimedB.lease.fence }
    report.staleAssertRejected = !staleA.ok
    report.terminalCloseContext = { called: true, reason: closeParams.reason }
    report.ok = true
    console.log(`UTILITY_BOUNDARY_SPIKE ${JSON.stringify(report)}`)
  } finally {
    bridge?.dispose()
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 250))
    try {
      // On Windows the killed Utility process may still hold the SQLite file
      // for a few moments. Cleanup is best-effort; it must not turn a passed
      // assertion run into a non-zero exit.
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    } catch (error) {
      console.warn('UTILITY_BOUNDARY_SPIKE_CLEANUP_WARNING',
        error instanceof Error ? error.message : String(error))
    }
    app.exit(report.ok === true ? 0 : 1)
  }
}

app.whenReady().then(main).catch((error) => {
  console.error('UTILITY_BOUNDARY_SPIKE_FAILED', error instanceof Error ? error.stack ?? error.message : String(error))
  app.exit(1)
})
