import type { AdeStore } from '../db/store'
import {
  UNKNOWN_RUNTIME_QUOTA,
  parseQuotaStatus,
  parseRateLimitObservation,
  type RateLimitObservation,
  type RuntimeQuotaSnapshot
} from '../../shared/aie-host-observation'

const observations = new WeakMap<AdeStore, Map<string, RuntimeQuotaSnapshot>>()

function bucket(store: AdeStore): Map<string, RuntimeQuotaSnapshot> {
  const existing = observations.get(store)
  if (existing) return existing
  const created = new Map<string, RuntimeQuotaSnapshot>()
  observations.set(store, created)
  return created
}

export function observeRuntimeQuota(
  store: AdeStore,
  runtimeId: string,
  snapshot: Partial<RuntimeQuotaSnapshot> & { status?: unknown; rateLimit?: unknown }
): RuntimeQuotaSnapshot {
  const rateLimit = parseRateLimitObservation(snapshot.rateLimit) ?? snapshot.rateLimit as RateLimitObservation | null ?? null
  const status = parseQuotaStatus(snapshot.status)
  const next: RuntimeQuotaSnapshot = {
    status: status === 'unknown' && rateLimit ? 'rate_limited' : status,
    rateLimit: rateLimit && typeof rateLimit === 'object' && 'source' in rateLimit ? rateLimit : null,
    checkedAt: snapshot.checkedAt ?? new Date().toISOString(),
    source: snapshot.source ?? null
  }
  // Missing evidence never becomes available or exhausted.
  if (next.status !== 'unknown' && next.status !== 'exhausted' && next.status !== 'available' && next.status !== 'rate_limited') {
    next.status = 'unknown'
  }
  if (!snapshot.status && !next.rateLimit) {
    bucket(store).set(runtimeId, { ...UNKNOWN_RUNTIME_QUOTA, checkedAt: next.checkedAt, source: next.source })
    return runtimeQuota(store, runtimeId)
  }
  bucket(store).set(runtimeId, next)
  return next
}

export function runtimeQuota(store: AdeStore, runtimeId: string): RuntimeQuotaSnapshot {
  return bucket(store).get(runtimeId) ?? UNKNOWN_RUNTIME_QUOTA
}

export function observePassiveRateLimit(
  store: AdeStore,
  runtimeId: string,
  rateLimit: unknown,
  failureKind?: string | null
): RuntimeQuotaSnapshot {
  const parsed = parseRateLimitObservation(rateLimit)
  if (!parsed && failureKind !== 'quota_exhausted' && failureKind !== 'rate_limited') {
    return runtimeQuota(store, runtimeId)
  }
  const status = failureKind === 'quota_exhausted'
    ? 'exhausted'
    : parsed
      ? 'rate_limited'
      : 'unknown'
  return observeRuntimeQuota(store, runtimeId, {
    status,
    rateLimit: parsed,
    checkedAt: new Date().toISOString(),
    source: 'turn'
  })
}
