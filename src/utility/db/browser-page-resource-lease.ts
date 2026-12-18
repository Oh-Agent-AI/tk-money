import type { AdeStore } from './store'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import { getWorkOrder, listWorkOrderTaskLinks } from './work-orders'
import {
  claimWorkerResourceLease,
  getWorkerResourceLease,
  getWorkerScope,
  getWorkerScopeStopBlockReason,
  releaseWorkerResourceLease,
  renewWorkerResourceLease
} from './worker-collaboration'

export interface BrowserPageResourceLeaseView {
  resourceLeaseId: string
  leaseToken: string
  fence: number
  expiresAt: string
  status: string
  resourceKey: string
}

export type BrowserPageLeaseClaimResult =
  | { acquired: true; lease: BrowserPageResourceLeaseView }
  | { acquired: false; code: string; holder?: unknown; reason?: string }

/**
 * Claim the worker-resource control lease for one Browser Tab. Reuses the
 * existing collab_resource_leases browser_page kind; the host-only scope check
 * is deliberately applied before claim so a guessed tabId never grants access.
 */
export function claimBrowserPageResourceLease(
  store: AdeStore,
  input: { scopeId: string; workerId: string; contextScopeId: string; tabId: string }
): BrowserPageLeaseClaimResult {
  const scope = input.scopeId ? getWorkerScope(store, input.scopeId) : null
  if (!scope || scope.status !== 'active' || scope.workerId !== input.workerId ||
      input.contextScopeId !== `work_order:${scope.orderId}`) {
    return { acquired: false, code: 'WORKER_SCOPE_MISMATCH' }
  }
  const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
  if (stopBlockReason) {
    return {
      acquired: false,
      code: 'STOP_RECONCILIATION_REQUIRED',
      reason: 'Worker scope 处于停止结果未核实/在途未结算阻断状态，禁止发起新的浏览器操作：' + stopBlockReason
    }
  }
  if (!input.tabId) return { acquired: false, code: 'BROWSER_TAB_ID_REQUIRED' }
  const claim = claimWorkerResourceLease(store, {
    scopeId: input.scopeId,
    resourceKind: 'browser_page',
    resourceKey: `browser-tab:${input.tabId}`
  })
  if (!claim.acquired) {
    return { acquired: false, code: claim.code, holder: claim.holder }
  }
  return {
    acquired: true,
    lease: {
      resourceLeaseId: claim.lease.id,
      leaseToken: claim.lease.leaseToken,
      fence: claim.lease.fence,
      expiresAt: claim.lease.expiresAt,
      status: claim.lease.status,
      resourceKey: claim.lease.resourceKey
    }
  }
}

export function assertBrowserPageResourceLease(
  store: AdeStore,
  input: { resourceLeaseId: string; leaseToken: string }
): { ok: true; lease: BrowserPageResourceLeaseView } | { ok: false; code: string } {
  const current = getWorkerResourceLease(store, input.resourceLeaseId)
  if (current && getWorkerScopeStopBlockReason(store, current.scopeId)) {
    return { ok: false, code: 'STOP_RECONCILIATION_REQUIRED' }
  }
  const renewed = renewWorkerResourceLease(store, {
    leaseId: input.resourceLeaseId,
    leaseToken: input.leaseToken
  })
  if (!renewed.renewed) return { ok: false, code: renewed.code }
  return {
    ok: true,
    lease: {
      resourceLeaseId: renewed.lease.id,
      leaseToken: renewed.lease.leaseToken,
      fence: renewed.lease.fence,
      expiresAt: renewed.lease.expiresAt,
      status: renewed.lease.status,
      resourceKey: renewed.lease.resourceKey
    }
  }
}

export function releaseBrowserPageResourceLease(
  store: AdeStore,
  input: { resourceLeaseId: string; leaseToken: string }
): { released: boolean } {
  return {
    released: releaseWorkerResourceLease(store, {
      leaseId: input.resourceLeaseId,
      leaseToken: input.leaseToken
    })
  }
}

export type BrowserWorkerScopePolicyResult =
  | {
      ok: true
      scopeId: string
      projectId: string
      orderId: string
      taskId: string
      runId: string
      workerId: string
      /** Host-computed WorkOrder ceiling: union of confirmed linked task contracts. */
      allowedOrigins: string[]
    }
  | { ok: false; code: string }

/**
 * Main may not read Utility SQLite. This cheap host-only verification returns
 * the WorkerScope identity plus the fixed WorkOrder origin ceiling so a Grant
 * cannot widen a shared Context from untrusted request fields.
 */
export function verifyBrowserWorkerScopePolicy(
  store: AdeStore,
  input: {
    scopeId: string
    workerId: string
    contextScopeId: string
    taskId: string
    runId: string
    projectId: string
    allowPrivateOrigins?: boolean
  }
): BrowserWorkerScopePolicyResult {
  const scope = input.scopeId ? getWorkerScope(store, input.scopeId) : null
  if (!scope || scope.status !== 'active') return { ok: false, code: 'WORKER_SCOPE_NOT_ACTIVE' }
  if (getWorkerScopeStopBlockReason(store, scope.id)) {
    return { ok: false, code: 'WORKER_SCOPE_STOP_BLOCKED' }
  }
  if (scope.workerId !== input.workerId ||
      scope.taskId !== input.taskId ||
      scope.projectId !== input.projectId) {
    return { ok: false, code: 'WORKER_SCOPE_IDENTITY_MISMATCH' }
  }
  if (!scope.runId || scope.runId !== input.runId) {
    return { ok: false, code: 'WORKER_SCOPE_RUN_MISMATCH' }
  }
  if (input.contextScopeId !== `work_order:${scope.orderId}`) {
    return { ok: false, code: 'WORKER_SCOPE_ORDER_MISMATCH' }
  }
  const order = getWorkOrder(store, scope.orderId)
  if (!order || order.projectId !== scope.projectId || order.closedAt || order.cancelledAt ||
      order.state === 'closed' || order.state === 'cancelled') {
    return { ok: false, code: 'WORKER_SCOPE_ORDER_UNAVAILABLE' }
  }
  const links = listWorkOrderTaskLinks(
    store,
    scope.orderId,
    order.baselineVersion > 0 ? order.baselineVersion : undefined
  )
  const origins = new Set<string>()
  for (const link of links) {
    const task = store.getTask(link.taskId)
    const rawOrigins = task?.execution?.browserResearch?.allowedOrigins
    if (!rawOrigins || rawOrigins.length === 0) continue
    const normalized = normalizeResearchOrigins(rawOrigins, {
      allowPrivateOrigins: input.allowPrivateOrigins === true
    })
    if (normalized.rejected.length > 0) return { ok: false, code: 'TASK_BROWSER_ORIGIN_INVALID' }
    for (const origin of normalized.origins) origins.add(origin)
  }
  return {
    ok: true,
    scopeId: scope.id,
    projectId: scope.projectId,
    orderId: scope.orderId,
    taskId: scope.taskId,
    runId: scope.runId,
    workerId: scope.workerId,
    allowedOrigins: [...origins].sort()
  }
}
