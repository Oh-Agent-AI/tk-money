import type { EngineFailureKind } from './engine-failure'

export interface ModelReadiness {
  status: 'available' | 'unavailable' | 'unknown'
  /** A successful conversation is weaker evidence than a verified delivery. */
  evidence: 'turn' | 'delivery' | 'failure' | null
  checkedAt: string | null
  expiresAt: string | null
  failureKind: EngineFailureKind | null
  failureHint?: 'invalid_api_key' | 'handshake_timeout' | 'session_open_timeout' | 'response_timeout'
  rateLimit?: {
    window: string | null
    usedPercent: number | null
    resetsAt: string | null
    retryAfterSec: number | null
    source: 'turn_response' | 'stderr'
  } | null
  /** Temporary rate limit with a reset is distinct from hard unavailability. */
  availabilityKind?: 'temporary_rate_limit' | 'hard_unavailable' | null
}
