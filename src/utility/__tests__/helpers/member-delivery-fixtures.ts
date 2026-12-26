/**
 * V1.5 成员交付实测的测试夹具：在探测缓存为空（current identity 为 unresolved:<runtimeId>）的
 * 常规单测里，种一条与当前身份 / 契约版本一致的 passed 交付实测记录，使绑定门按「已验证」放行。
 * 只用于测试夹具；真实链路的身份来自探测缓存 / 内置内容哈希。
 */
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../../shared/execution-contract'
import type { RuntimeCliId } from '../../../shared/runtime-cli-descriptors'
import type { AdeStore } from '../../db/store'
import { saveRuntimeLiveTestObservation } from '../../db/runtime-setup'
import { computeEngineIdentityKey } from '../../runtime/runtime-engine-identity'

export function seedPassedMemberDeliveryTest(
  store: AdeStore,
  runtimeId: RuntimeCliId,
  overrides: { at?: string } = {}
): void {
  saveRuntimeLiveTestObservation(store, runtimeId, {
    status: 'passed',
    at: overrides.at ?? '2026-12-25T07:00:00.000Z',
    detail: null,
    binaryPath: null,
    version: null,
    engineIdentityKey: computeEngineIdentityKey({ runtimeId }),
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
}
