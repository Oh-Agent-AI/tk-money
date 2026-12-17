import type { AdeStore } from './store'
import {
  claimWorkerResourceLease,
  getWorkerScope,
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
  | { acquired: false; code: string; holder?: unknown }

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
