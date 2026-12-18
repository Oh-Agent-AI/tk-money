/**
 * Task blocked-reason prefixes written by the stop gate (REL-10 / ADE-01A). A task
 * carrying one stays blocked from re-dispatch, and its resource leases stay held,
 * until a human confirms the run really stopped and reconciles it. Shared so the
 * renderer can recognise and offer that action without importing utility code.
 */
export const UNRESOLVED_STOP_BLOCK_PREFIXES = ['停止未确认（', '在途操作未结算（'] as const

export function isUnresolvedStopBlockReason(reason: string | null | undefined): boolean {
  const text = reason ?? ''
  return UNRESOLVED_STOP_BLOCK_PREFIXES.some((prefix) => text.startsWith(prefix))
}
