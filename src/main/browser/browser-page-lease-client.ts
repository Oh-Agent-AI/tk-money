import { IPC_CHANNELS } from '../../shared/ipc'

/** Main-side execution handle linked 1:1 to a Utility-owned browser_page resource row. */
export interface BrowserPageResourceLeaseBinding {
  resourceLeaseId: string
  leaseToken: string
  fence: number
  workerScopeId: string
  grantId: string
  browserLeaseId: string
}

export interface BrowserPageLeaseGateway {
  call<T = unknown>(method: string, params?: unknown): Promise<T>
}

interface UtilityLeaseView {
  resourceLeaseId: string
  leaseToken: string
  fence: number
}

interface ClaimResponse {
  acquired: boolean
  code?: string
  lease?: UtilityLeaseView
}

export interface ClaimBrowserPageLeaseInput {
  workerScopeId: string
  workerId: string
  contextScopeId: string
  grantId: string
  tabId: string
}

export async function claimBrowserPageLease(
  gateway: BrowserPageLeaseGateway,
  input: ClaimBrowserPageLeaseInput
): Promise<{ acquired: true; binding: Omit<BrowserPageResourceLeaseBinding, 'browserLeaseId'> } | { acquired: false; code?: string }> {
  const claim = await gateway.call<ClaimResponse>(IPC_CHANNELS.BROWSER_PAGE_LEASE_CLAIM, {
    scopeId: input.workerScopeId,
    workerId: input.workerId,
    contextScopeId: input.contextScopeId,
    tabId: input.tabId
  })
  if (!claim?.acquired || !claim.lease) return { acquired: false, code: claim?.code }
  return {
    acquired: true,
    binding: {
      ...claim.lease,
      workerScopeId: input.workerScopeId,
      grantId: input.grantId
    }
  }
}

export async function assertBrowserPageLease(
  gateway: BrowserPageLeaseGateway,
  binding: Pick<BrowserPageResourceLeaseBinding, 'resourceLeaseId' | 'leaseToken'>
): Promise<boolean> {
  const asserted = await gateway.call<{ ok?: boolean }>(IPC_CHANNELS.BROWSER_PAGE_LEASE_ASSERT, {
    resourceLeaseId: binding.resourceLeaseId,
    leaseToken: binding.leaseToken
  })
  return asserted?.ok === true
}

export async function releaseBrowserPageLease(
  gateway: BrowserPageLeaseGateway | null,
  binding: Pick<BrowserPageResourceLeaseBinding, 'resourceLeaseId' | 'leaseToken'>
): Promise<boolean> {
  if (!gateway) return false
  try {
    await gateway.call(IPC_CHANNELS.BROWSER_PAGE_LEASE_RELEASE, {
      resourceLeaseId: binding.resourceLeaseId,
      leaseToken: binding.leaseToken
    })
    return true
  } catch {
    // WorkerScope.closeWorkerScope may already have released the row.
    return false
  }
}
