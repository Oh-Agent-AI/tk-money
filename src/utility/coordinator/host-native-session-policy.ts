/**
 * REL-06 host policy switches (configuration bits, no product default change).
 *
 * - ADE_NATIVE_SESSION_HOST_SELECTION=when_verified activates host-side
 *   native_session selection for tasks whose explicit contract needs it; any
 *   other value (including unset) keeps the conservative default off.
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
    selection: env.ADE_NATIVE_SESSION_HOST_SELECTION === 'when_verified' ? 'when_verified' : 'off',
    allowPaidAutomation: env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION === '1'
  }
}
