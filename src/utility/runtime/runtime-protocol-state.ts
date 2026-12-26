import { MIN_CODEX_CLI_VERSION, parseCodexVersionFromUserAgent, formatCodexVersion, isCodexVersionAtLeast } from './codex-version'
/**
 * 协议握手状态的共用判定（V1.5 运行时能力档案 §2.1 抽出的纯函数）。
 *
 * 「引擎身份变了按记录过期处理」的判法原来写死在 RuntimeSetupService.protocolState 里，
 * 现在抽到这里让设置服务与能力档案用同一份，不要抄第二份。「这个引擎需不需要握手」
 * 与服务在用的 protocolRequired(descriptor.driverKind) 同源。
 *
 * V1.5 管家自主运营 §5.2：身份改用 engineIdentityKey（不含应用包路径）；旧记录没有该字段、
 * 或当前身份解析不出来时一律按记录过期（fail-closed）。
 */
import type { RuntimeSetupBinaryState, RuntimeSetupProtocolState } from '../../shared/runtime-setup-contracts'

export function protocolRequired(driverKind: string): boolean {
  return driverKind === 'acp' || driverKind === 'codex_app_server'
}

/**
 * 记录里存的引擎身份（engineIdentityKey）与当前身份是否已经对不上。
 * 旧记录没有该字段（undefined）或当前身份缺失时也算对不上（fail-closed）。
 */
export function runtimeEngineIdentityChanged(
  stored: { engineIdentityKey?: string | null } | null | undefined,
  currentIdentityKey: string | null | undefined
): boolean {
  if (!stored) return false
  if (typeof currentIdentityKey !== 'string' || currentIdentityKey.length === 0) return true
  return stored.engineIdentityKey !== currentIdentityKey
}

/** 服务与档案共用的握手状态判法；stored 是已读出的观测（可能没有），引擎身份由调用方解析。 */
export function resolveRuntimeProtocolState(input: {
  driverKind: string
  binary: Pick<RuntimeSetupBinaryState, 'resolvedPath' | 'version' | 'engineIdentityKey'>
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
  if (driverKind === 'codex_app_server') {
    const version = parseCodexVersionFromUserAgent(binary.version)
    if (version && !isCodexVersionAtLeast(version, MIN_CODEX_CLI_VERSION)) {
      return {
        status: 'failed',
        detail: `Codex 常驻会话需要 CLI >= ${formatCodexVersion(MIN_CODEX_CLI_VERSION)}，当前为 ${formatCodexVersion(version)}。请升级或选择新版可执行文件后验证连接。单次推理可独立实测。`,
        verifiedAt: null
      }
    }
  }
  if (runtimeEngineIdentityChanged(stored, binary.engineIdentityKey ?? null)) {
    return {
      status: 'unverified',
      detail: '引擎身份已变化，记录过期，需要重新握手验证。',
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
