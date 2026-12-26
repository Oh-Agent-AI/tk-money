import { isSessionCapableRuntime, type RuntimeProviderId } from '../../shared/runtime-descriptors'
import { getCostAuthorization } from '../db/cost-authorization'
import type { AdeStore } from '../db/store'
import { buildRuntimeCapabilityProfile } from '../runtime/runtime-capability-profile'

/** 单次问询不能开启新计费来源，也不沿用成员在其他供应商下的模型、端点和会话。 */
export function inquiryRuntimeAllowed(store: AdeStore, projectId: string, runtimeId: RuntimeProviderId): boolean {
  const cost = getCostAuthorization(store, projectId)
  if (cost.status !== 'active' || cost.origin !== 'ceo' ||
    (cost.billingMode !== 'free' && cost.billingMode !== 'subscription') ||
    !cost.allowedRuntimeIds.includes(runtimeId) || !isSessionCapableRuntime(runtimeId)) return false
  const profile = buildRuntimeCapabilityProfile(store, runtimeId)
  return profile.install.status === 'installed' && profile.auth.status === 'ready' &&
    profile.verdict.member !== 'unavailable' && profile.recent.consecutiveFailures < 3 &&
    (profile.protocol.status === 'verified' || profile.protocol.status === 'not_applicable') &&
    (profile.liveTest.status === 'passed' ||
      (profile.liveTest.status === 'not_run' && profile.protocol.status === 'verified' && profile.memberModes.nativeSession))
}
