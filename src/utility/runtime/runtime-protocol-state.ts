/**
 * 协议握手状态的共用判定（V1.5 运行时能力档案 §2.1 抽出的纯函数）。
 *
 * 「路径或版本变了按未验证处理」的判法原来写死在 RuntimeSetupService.protocolState 里，
 * 现在抽到这里让设置服务与能力档案用同一份，不要抄第二份。「这个引擎需不需要握手」
 * 与服务在用的 protocolRequired(descriptor.driverKind) 同源。
 */
import type { RuntimeSetupBinaryState, RuntimeSetupProtocolState } from '../../shared/runtime-setup-contracts'

export function protocolRequired(driverKind: string): boolean {
  return driverKind === 'acp' || driverKind === 'codex_app_server'
}

/**
 * 记录里存的二进制身份（握手或实测记录的 binaryPath/version）与当前解析到的身份
 * 是否已经对不上：路径或版本任一变化都算对不上，旧记录按失效处理。undefined 与
 * null 不相等——老记录没存身份字段时也算对不上（fail-closed）。
 */
export function runtimeBinaryIdentityChanged(
  stored: { binaryPath?: string | null; version?: string | null } | null | undefined,
  current: Pick<RuntimeSetupBinaryState, 'resolvedPath' | 'version'>
): boolean {
  if (!stored) return false
  return (
    stored.binaryPath !== (current.resolvedPath ?? null) ||
    stored.version !== current.version
  )
}

/** 服务与档案共用的握手状态判法；stored 是已读出的观测（可能没有），二进制身份由调用方解析。 */
export function resolveRuntimeProtocolState(input: {
  driverKind: string
  binary: Pick<RuntimeSetupBinaryState, 'resolvedPath' | 'version'>
  stored: RuntimeSetupProtocolState | undefined
}): RuntimeSetupProtocolState {
  const { driverKind, binary, stored } = input
  if (!protocolRequired(driverKind)) {
    return {
      status: 'not_applicable',
      detail: '该 Runtime 不通过常驻会话协议运行，无需 ACP/app-server 握手。',
      verifiedAt: null
    }
  }
  if (runtimeBinaryIdentityChanged(stored, binary)) {
    return {
      status: 'unverified',
      detail: 'Runtime 路径或版本已变化，需要重新握手验证。',
      verifiedAt: null
    }
  }
  if (stored) return stored
  return {
    status: 'unverified',
    detail: '尚未执行零提示词协议握手。',
    verifiedAt: null
  }
}
