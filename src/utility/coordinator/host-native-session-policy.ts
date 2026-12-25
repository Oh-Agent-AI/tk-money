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
 * - ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION: product default (user decision
 *   2026-12-25, closing D-03) is on — unset or empty means paid tasks may be
 *   auto-selected onto the native session lane once the capability passport
 *   verifies. Setting `0` (or any unknown value) restores the previous block.
 *   This switch only widens the lane-selection check; every cost gate (project
 *   cost authorization, budget, pay-as-you-go reservation and reconciliation)
 *   still runs on the delegation and execution paths.
 */
import { enabledByDefault } from './workflow-kit-policy'
import type { HostNativeSessionSelectionPolicy } from '../../shared/execution-routing'

export interface HostNativeSessionPolicy {
  selection: HostNativeSessionSelectionPolicy
  allowPaidAutomation: boolean
}

export function hostNativeSessionPolicy(env: NodeJS.ProcessEnv = process.env): HostNativeSessionPolicy {
  return {
    selection: hostSelectionPolicy(env.ADE_NATIVE_SESSION_HOST_SELECTION),
    allowPaidAutomation: enabledByDefault(env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION)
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
