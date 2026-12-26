/**
 * V1.5 引擎身份（管家自主运营 §5.2）：不再用应用包绝对路径判断协议 / 实测记录是否作废。
 *
 * - 内置引擎（随包分发的 DSH）：引擎自身版本 + 打包入口 / 清单内容哈希；重打包只改路径不影响身份，
 *   版本或内容变化才失效。
 * - 外部 CLI：解析后的可执行路径 + 版本。
 *
 * 所有比较一律走 engineIdentityKey 字符串；旧记录没有该字段按过期处理（fail-closed）。
 * 当前身份只从只读探测缓存取（不触发探测）；没有缓存项时得到 `unresolved:<runtimeId>`。
 */
import type { RuntimeSource } from '../../shared/contracts'
import { getCachedRuntimeDetection } from './cli-detector'

export interface EngineIdentityInput {
  runtimeId: string
  source?: RuntimeSource | null
  resolvedPath?: string | null
  version?: string | null
  contentHash?: string | null
}

export interface EngineIdentity {
  identityKey: string
  /** 能否从当前解析结果构造出可用于写记录的身份（未探测 / 缺内容哈希时为 false） */
  resolved: boolean
  source: RuntimeSource | null
  resolvedPath: string | null
  version: string | null
  contentHash: string | null
}

export function resolveEngineIdentity(input: EngineIdentityInput): EngineIdentity {
  const source = input.source ?? null
  const resolvedPath = input.resolvedPath?.trim() || null
  const version = input.version?.trim() || null
  const contentHash = input.contentHash?.trim() || null
  if (input.runtimeId === 'cli_dsh' && source === 'bundled') {
    return {
      identityKey: `bundled:dsh:${version ?? 'unknown'}:${contentHash ?? 'unknown'}`,
      resolved: Boolean(version && contentHash),
      source,
      resolvedPath,
      version,
      contentHash
    }
  }
  if (!resolvedPath) {
    return {
      identityKey: `unresolved:${input.runtimeId}`,
      resolved: false,
      source,
      resolvedPath: null,
      version,
      contentHash
    }
  }
  return {
    identityKey: `external:${input.runtimeId}:${resolvedPath}@${version ?? 'unknown'}`,
    resolved: true,
    source,
    resolvedPath,
    version,
    contentHash
  }
}

export function computeEngineIdentityKey(input: EngineIdentityInput): string {
  return resolveEngineIdentity(input).identityKey
}

/** 从只读探测缓存取当前身份（不触发探测）。没有缓存项时得到 unresolved:<runtimeId>。 */
export function currentEngineIdentityForRuntime(runtimeId: string): EngineIdentity {
  const cacheInfo = getCachedRuntimeDetection()?.runtimes.find((item) => item.id === runtimeId)
  if (!cacheInfo) return resolveEngineIdentity({ runtimeId })
  return resolveEngineIdentity({
    runtimeId,
    source: cacheInfo.source ?? null,
    resolvedPath: cacheInfo.resolvedPath,
    version: cacheInfo.version,
    contentHash: cacheInfo.engineContentHash ?? null
  })
}
