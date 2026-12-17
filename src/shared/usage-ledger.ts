/**
 * REL-07：用量归一化与账本辅助（共享纯函数，不依赖 node 内置模块）。
 *
 * 口径：
 * - 一个账本区分宿主调用与真实消耗：host_request 只表示宿主发起一次请求；
 * - 未知不记零：没有可信测量时 coverage=unknown、costUsd=null、costStatus=unknown；
 * - ACP `usage_update {used,size}` 只是根上下文占用，不是 token 消耗；
 * - 成本只接受明确的 USD 数字；不把其他币种或 `cost` 对象猜成已知成本。
 */
import type {
  AgentCostStatus,
  AgentTurnUsage,
  AgentUsageCoverage,
  AgentUsageSource
} from './contracts'

const TOKEN_KEYS = [
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  'totalTokens'
] as const

export function isAgentUsageSource(value: unknown): value is AgentUsageSource {
  return value === 'host_request' || value === 'root_turn' || value === 'tree'
}

export function isAgentUsageCoverage(value: unknown): value is AgentUsageCoverage {
  return value === 'complete' || value === 'partial' || value === 'unknown'
}

export function isAgentCostStatus(value: unknown): value is AgentCostStatus {
  return value === 'known' || value === 'unknown'
}

/** 合并覆盖范围：unknown 优先于 partial，partial 优先于 complete。 */
export function worstAgentUsageCoverage(
  left: AgentUsageCoverage | undefined,
  right: AgentUsageCoverage | undefined
): AgentUsageCoverage | undefined {
  if (!left) return right
  if (!right) return left
  const rank: Record<AgentUsageCoverage, number> = { complete: 0, partial: 1, unknown: 2 }
  return rank[left] >= rank[right] ? left : right
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 把驱动/事件里的原始用量归一成 AgentTurnUsage。
 *
 * 兼容两种既有驱动形状：
 * - Codex `{ last, total, modelContextWindow }`，last 才是本回合；
 * - ACP 平铺字段，缓存命中叫 cachedReadTokens。
 *
 * usage_update {used,size} 只进入 contextOccupancy；绝不写 token 字段。
 */
export function normalizeAgentTurnUsage(
  raw: Record<string, unknown> | null | undefined,
  options: { source?: AgentUsageSource } = {}
): AgentTurnUsage {
  const record = asRecord(raw) ?? {}
  const last = asRecord(record.last)
  const sourceRecord = last ?? record
  const usage: AgentTurnUsage = {}
  let hasTokens = false

  for (const key of TOKEN_KEYS) {
    const value = sourceRecord[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      usage[key] = value
      hasTokens = true
    }
  }
  if (
    usage.cachedInputTokens === undefined &&
    typeof sourceRecord.cachedReadTokens === 'number' &&
    Number.isFinite(sourceRecord.cachedReadTokens)
  ) {
    usage.cachedInputTokens = sourceRecord.cachedReadTokens
    hasTokens = true
  }

  const contextWindow =
    typeof record.modelContextWindow === 'number' && Number.isFinite(record.modelContextWindow)
      ? record.modelContextWindow
      : typeof record.contextWindow === 'number' && Number.isFinite(record.contextWindow)
        ? record.contextWindow
        : undefined
  if (contextWindow !== undefined) {
    usage.contextWindow = contextWindow
    hasTokens = true
  }

  // ACP usage_update {used,size}：仅上下文占用，不是 token 消耗。
  const occupancyRecord = asRecord(record.contextOccupancy)
  const used = finiteNonNegative(record.used ?? occupancyRecord?.used)
  const size = finiteNonNegative(record.size ?? occupancyRecord?.size)
  if (used !== undefined && size !== undefined) {
    usage.contextOccupancy = { used, size }
  }

  usage.source = isAgentUsageSource(record.source)
    ? record.source
    : options.source ?? 'root_turn'

  const derivedCoverage: AgentUsageCoverage = !hasTokens
    ? 'unknown'
    : typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number'
      ? 'complete'
      : 'partial'
  usage.coverage = isAgentUsageCoverage(record.coverage) ? record.coverage : derivedCoverage

  const explicitCost = finiteNonNegative(record.costUsd)
  const costStatus = isAgentCostStatus(record.costStatus)
    ? record.costStatus
    : explicitCost !== undefined
      ? 'known'
      : 'unknown'
  usage.costStatus = costStatus
  usage.costUsd = costStatus === 'known' && explicitCost !== undefined ? explicitCost : null

  return usage
}

/** 归一化一个已经带类型的 AgentTurnUsage（结果/事件可能来自旧驱动或测试桩）。 */
export function enrichAgentTurnUsage(
  usage: AgentTurnUsage | null | undefined,
  options: { source?: AgentUsageSource } = {}
): AgentTurnUsage | null {
  if (!usage) return null
  return normalizeAgentTurnUsage({ ...usage } as Record<string, unknown>, options)
}
