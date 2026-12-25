/**
 * REL-06 host policy switches (V1.5 host policy defaults, spec
 * docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md §2.1).
 *
 * - ADE_NATIVE_SESSION_HOST_SELECTION selects whether the host may stamp
 *   native_session for tasks whose explicit contract needs it. Product default
 *   (capability-unlock phase, user decision 2026-12-25): unset or empty means
 *   `when_verified`. Setting `off` (or any unknown value, which stays closed)
 *   restores the previous conservative behavior verbatim — plan validation does
 *   not stamp native_session and session adapter verification is skipped
 *   (skipped_policy_off).
 * - ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION=1 is reserved for the pending D-03
 *   decision; default off so paid automations are never auto-selected onto the
 *   native session lane while budget scope is undecided.
 */
import type { HostNativeSessionSelectionPolicy } from '../../shared/execution-routing'

export interface HostNativeSessionPolicy {
  selection: HostNativeSessionSelectionPolicy
  allowPaidAutomation: boolean
}

export function hostNativeSessionPolicy(env: NodeJS.ProcessEnv = process.env): HostNativeSessionPolicy {
  return {
    selection: hostSelectionPolicy(env.ADE_NATIVE_SESSION_HOST_SELECTION),
    allowPaidAutomation: env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION === '1'
  }
}

/**
 * 未设置或空串 = 产品默认 `when_verified`；显式 `when_verified` 同样打开；
 * `off` 与未知取值一律按 off，不做宽松解析。
 */
function hostSelectionPolicy(value: string | undefined): HostNativeSessionSelectionPolicy {
  if (value === undefined || value === '') return 'when_verified'
  return value === 'when_verified' ? 'when_verified' : 'off'
}
