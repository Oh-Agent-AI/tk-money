import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type { BrowserGrant, BrowserLease, BrowserSnapshot, NavigationReceipt } from '../../shared/browser-harness'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import type { SourceEvidence } from '../../shared/contracts'

/** A host-owned, persisted policy snapshot. Never accept this object from a model, page or renderer. */
export interface ApprovedSourcePolicy {
  authorizationId: string
  revision: number
  projectId: string
  taskId: string
  runId: string
  exactUrl: string
  sourceId: string
  permission: 'public_authorized' | 'licensed' | 'own'
  permissionEvidenceRef: string
  expiresAt: string
}

/** Internal port only. The production adapter must re-read the current DB authorization and run. */
export interface ApprovedSourceCapturePort {
  revalidate(policy: ApprovedSourcePolicy): Promise<void>
  /** Must enforce public-only outbound networking across redirects/subresources and DNS rebinding, not merely preflight DNS. */
  assertPublicEgress(exactUrl: string): Promise<void>
  createGrant(policy: ApprovedSourcePolicy): Promise<BrowserGrant>
  open(grantId: string): Promise<BrowserLease>
  navigate(leaseId: string, url: string): Promise<NavigationReceipt>
  snapshot(leaseId: string, options: { offset: number; maxChars: number; expectedRevision: string }): Promise<BrowserSnapshot>
  revoke(grantId: string, reason: string): Promise<{ grantId: string; revoked: boolean; releasedLeases: number }>
}

const sha = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex')
const SOURCE_CAPABILITIES = ['open', 'navigate', 'observe', 'close'] as const

function canonicalPublicUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || url.search || isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0 || value !== url.href) {
    throw new Error('SOURCE_CAPTURE_URL_NOT_CANONICAL')
  }
  const normalized = normalizeResearchOrigins([url.origin])
  if (normalized.rejected.length || normalized.origins.length !== 1 || normalized.origins[0] !== url.origin) {
    throw new Error('SOURCE_CAPTURE_PUBLIC_ONLY')
  }
  return url
}

/** No model calls; exact URL + immutable evidence, and no writes until grant cleanup succeeds. */
export async function captureApprovedPublicSource(
  policy: ApprovedSourcePolicy,
  port: ApprovedSourceCapturePort,
  signal: AbortSignal,
  now = () => Date.now()
): Promise<{ sourceMaterial: string; sourceEvidence: SourceEvidence[]; rawSnapshot: string; rawSnapshotSha256: string; sourceMaterialSha256: string; navigation: NavigationReceipt }> {
  const url = canonicalPublicUrl(policy.exactUrl)
  if (!policy.authorizationId || !Number.isInteger(policy.revision) || policy.revision < 1 ||
      !policy.projectId || !policy.taskId || !policy.runId || !policy.sourceId || !policy.permissionEvidenceRef ||
      !['public_authorized', 'licensed', 'own'].includes(policy.permission)) throw new Error('SOURCE_CAPTURE_POLICY_INVALID')
  const check = async () => {
    if (signal.aborted) throw new Error('SOURCE_CAPTURE_CANCELLED')
    const expiry = Date.parse(policy.expiresAt)
    if (!Number.isFinite(expiry) || expiry <= now()) throw new Error('SOURCE_CAPTURE_POLICY_EXPIRED')
    await port.revalidate(policy)
    if (signal.aborted) throw new Error('SOURCE_CAPTURE_CANCELLED')
  }
  await check()
  await port.assertPublicEgress(url.href)
  await check()
  const grant = await port.createGrant(policy)
  let revocation: ReturnType<ApprovedSourceCapturePort['revoke']> | undefined
  const revoke = () => {
    revocation ??= port.revoke(grant.id, 'approved_source_capture_finished')
    return revocation
  }
  const abort = () => { void revoke().catch(() => { /* awaited in finally; never report success */ }) }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  let result: Awaited<ReturnType<typeof captureApprovedPublicSource>> | undefined
  try {
    if (grant.kind !== 'research' || grant.projectId !== policy.projectId || grant.taskId !== policy.taskId || grant.runId !== policy.runId ||
        grant.accountTrackId || grant.contextScopeId || (grant.workerId && grant.workerId !== `run:${policy.runId}`) || grant.scopeId || grant.allowedOrigins.length !== 1 || grant.allowedOrigins[0] !== url.origin ||
        grant.allowedCapabilities.length !== SOURCE_CAPABILITIES.length || !SOURCE_CAPABILITIES.every(c => grant.allowedCapabilities.includes(c)) ||
        !(Date.parse(grant.expiresAt) <= Date.parse(policy.expiresAt)) || Date.parse(grant.expiresAt) <= now()) {
      throw new Error('SOURCE_CAPTURE_GRANT_INVALID')
    }
    await check()
    const lease = await port.open(grant.id)
    if (lease.grantId !== grant.id || lease.projectId !== policy.projectId || lease.taskId !== policy.taskId || lease.runId !== policy.runId || lease.state !== 'active') {
      throw new Error('SOURCE_CAPTURE_LEASE_INVALID')
    }
    await check()
    const navigation = await port.navigate(lease.leaseId, url.href)
    if (navigation.status !== 'loaded' || navigation.requestedUrl !== url.href || navigation.finalUrl !== url.href || !navigation.pageRevision || navigation.leaseId !== lease.leaseId || navigation.sessionId !== lease.sessionId) {
      throw new Error('SOURCE_CAPTURE_NAVIGATION_NOT_EXACT')
    }
    await check()
    const snapshot = await port.snapshot(lease.leaseId, { offset: 0, maxChars: 12000, expectedRevision: navigation.pageRevision })
    const navigatedAt = Date.parse(navigation.capturedAt)
    const capturedAt = Date.parse(snapshot.capturedAt)
    if (snapshot.source !== 'host_dom' || snapshot.leaseId !== lease.leaseId || snapshot.sessionId !== lease.sessionId || snapshot.pageRevision !== navigation.pageRevision || snapshot.url !== url.href || snapshot.offset !== 0 ||
        !Number.isFinite(navigatedAt) || !Number.isFinite(capturedAt) || capturedAt < navigatedAt || capturedAt > now() || capturedAt >= Date.parse(policy.expiresAt) ||
        snapshot.truncated || !snapshot.text.trim() || !snapshot.mainText?.trim() || snapshot.mainTextTruncated || snapshot.mainText.length > 12000) {
      throw new Error('SOURCE_CAPTURE_SNAPSHOT_INVALID')
    }
    const sourceMaterial = snapshot.mainText
    const rawSnapshot = JSON.stringify(snapshot)
    const rawSnapshotSha256 = sha(rawSnapshot)
    result = { sourceMaterial, sourceEvidence: [{ sourceId: policy.sourceId, canonicalUrl: snapshot.url, retrievedAt: snapshot.capturedAt, evidenceHash: rawSnapshotSha256, permission: policy.permission,
      locator: `host_dom main/role=main/article, exact URL; permission evidence: ${policy.permissionEvidenceRef}` }], rawSnapshot, rawSnapshotSha256, sourceMaterialSha256: sha(sourceMaterial), navigation }
    await check()
  } finally {
    // Revokes the entire isolated grant and closes all its research leases. Failure is not success.
    signal.removeEventListener('abort', abort)
    const revoked = await revoke()
    if (revoked.grantId !== grant.id || !revoked.revoked) throw new Error('SOURCE_CAPTURE_REVOKE_UNCONFIRMED')
  }
  await check()
  if (!result) throw new Error('SOURCE_CAPTURE_RESULT_MISSING')
  return result
}
