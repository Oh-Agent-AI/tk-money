/**
 * Host-side parsers for additive agent-interaction/v1 observation fields.
 * Missing fields stay unknown/unsupported. Never fabricate quota, steer, or launch receipts.
 */

export interface RateLimitObservation {
  window: string | null
  usedPercent: number | null
  resetsAt: string | null
  retryAfterSec: number | null
  source: 'turn_response' | 'stderr'
}

export interface LaunchSide {
  model: string | null
  effort: string | null
  argNames: string[]
}

export interface LaunchReceipt {
  requested: LaunchSide
  effective: LaunchSide
}

export type RuntimeQuotaStatus = 'unknown' | 'exhausted' | 'available' | 'rate_limited'

export interface RuntimeQuotaSnapshot {
  status: RuntimeQuotaStatus
  rateLimit: RateLimitObservation | null
  checkedAt: string | null
  source: 'turn' | 'account_read' | 'runtime_quota' | null
}

export const UNKNOWN_RUNTIME_QUOTA: RuntimeQuotaSnapshot = {
  status: 'unknown',
  rateLimit: null,
  checkedAt: null,
  source: null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : value === null ? null : null
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Parse a reported rateLimit object. Incomplete or missing evidence returns null. */
export function parseRateLimitObservation(value: unknown): RateLimitObservation | null {
  if (!isRecord(value)) return null
  const source = value.source
  if (source !== 'turn_response' && source !== 'stderr') return null
  return {
    window: nullableString(value.window),
    usedPercent: nullableNumber(value.usedPercent),
    resetsAt: nullableString(value.resetsAt),
    retryAfterSec: nullableNumber(value.retryAfterSec),
    source
  }
}

function parseLaunchSide(value: unknown): LaunchSide | null {
  if (!isRecord(value)) return null
  const argNames = Array.isArray(value.argNames)
    ? value.argNames.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
  return {
    model: nullableString(value.model),
    effort: nullableString(value.effort),
    argNames
  }
}

/** Parse session/open launch receipt. Missing receipt stays null; never copy requested into effective. */
export function parseLaunchReceipt(value: unknown): LaunchReceipt | null {
  if (!isRecord(value)) return null
  const requested = parseLaunchSide(value.requested)
  const effective = parseLaunchSide(value.effective)
  if (!requested || !effective) return null
  return { requested, effective }
}

export function launchModelsDiffer(receipt: LaunchReceipt | null | undefined): boolean {
  if (!receipt) return false
  const requested = receipt.requested.model
  const effective = receipt.effective.model
  if (!requested || !effective) return false
  return requested !== effective
}

export function launchMismatchNote(receipt: LaunchReceipt | null | undefined): string | null {
  if (!launchModelsDiffer(receipt) || !receipt) return null
  return `启动模型不一致：请求 ${receipt.requested.model}，实际生效 ${receipt.effective.model}`
}

/**
 * Steer is supported only when the runtime capability bit is exactly true.
 * Missing, false, or non-boolean values are unsupported.
 */
export function runtimeSteerSupported(
  capabilities: unknown
): boolean {
  return isRecord(capabilities) && capabilities.steer === true
}

export function runtimeSteerSupportedFromInitialize(
  initialize: unknown,
  runtimeId: string
): boolean {
  if (!isRecord(initialize) || !isRecord(initialize.capabilities)) return false
  const runtimes = initialize.capabilities.runtimes
  if (!Array.isArray(runtimes)) return false
  const match = runtimes.find((item) => isRecord(item) && item.runtimeId === runtimeId)
  if (!isRecord(match)) return false
  return runtimeSteerSupported(match.capabilities)
}

export function parseQuotaStatus(value: unknown): RuntimeQuotaStatus {
  if (value === 'exhausted' || value === 'available' || value === 'rate_limited' || value === 'unknown') {
    return value
  }
  return 'unknown'
}
