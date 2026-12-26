/**
 * V1.5 管家自主运营 §5.2：真实成功刷新。
 *
 * 一次正常结束（stopReason === 'end_turn'）的会话回合后，若运行时需要协议，把当前身份的
 * 协议记录刷新为 verified（详情「真实会话成功自动刷新」）；失败 / 取消 / 超时不刷新。
 * 只在记录不是「已 verified 且身份一致」时才写库，避免每次回合都写。
 */
import type { RuntimeProviderId } from '../../shared/contracts'
import { RUNTIME_CLI_IDS, type RuntimeCliId } from '../../shared/runtime-cli-descriptors'
import { RUNTIME_DESCRIPTORS } from '../../shared/runtime-descriptors'
import type { AdeStore } from '../db/store'
import {
  listRuntimeProtocolObservations,
  saveRuntimeProtocolObservation
} from '../db/runtime-setup'
import { currentEngineIdentityForRuntime } from './runtime-engine-identity'
import { protocolRequired } from './runtime-protocol-state'

export function refreshRuntimeProtocolRecordAfterSuccessfulTurn(input: {
  store: AdeStore
  runtimeId: RuntimeProviderId
  now?: Date
}): boolean {
  const { store, runtimeId } = input
  const descriptor = RUNTIME_DESCRIPTORS[runtimeId]
  if (!descriptor || !protocolRequired(descriptor.driverKind)) return false
  if (!(RUNTIME_CLI_IDS as readonly string[]).includes(runtimeId)) return false
  const identity = currentEngineIdentityForRuntime(runtimeId)
  // 当前身份解析不出来（本进程未探测到该引擎）时不写记录，避免写入无法核对的伪身份
  if (!identity.resolved) return false
  const stored = listRuntimeProtocolObservations(store)[runtimeId as RuntimeCliId]
  if (stored && stored.status === 'verified' && stored.engineIdentityKey === identity.identityKey) {
    return false
  }
  saveRuntimeProtocolObservation(store, runtimeId as RuntimeCliId, {
    status: 'verified',
    detail: '真实会话成功自动刷新',
    verifiedAt: (input.now ?? new Date()).toISOString(),
    binaryPath: identity.resolvedPath,
    version: identity.version,
    engineIdentityKey: identity.identityKey
  })
  store.recordActivity({
    actor: 'host',
    action: 'runtime.protocol_refreshed_after_success',
    eventType: 'runtime_setup',
    decision: 'allowed',
    reason: '真实会话成功，自动刷新协议记录为当前身份',
    metadata: { runtimeId, engineIdentityKey: identity.identityKey }
  })
  return true
}
