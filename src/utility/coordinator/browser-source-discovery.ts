/**
 * HC-08：当一份计划提案引用了当前没有有效结构化授权的浏览器来源时，
 * 宿主把这些来源登记为 pending 候选，供 CEO 在项目设置里明确批准或拒绝。
 * 这里只做候选发现，绝不把提案或自由文本里的网址直接变成授权。
 */
import { createHash } from 'node:crypto'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import type {
  BrowserSourceCandidateDiscoveryResult,
  BrowserSourceRequesterKind
} from '../../shared/browser-source-authorization'
import { submitBrowserSourceCandidate } from '../db/browser-source-authorizations'
import type { AdeStore } from '../db/store'

interface PlanLikeItem {
  title?: unknown
  description?: unknown
  execution?: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 读取提案条目里声明的 browserResearch.allowedOrigins（只用于候选发现，不是授权）。 */
export function browserResearchOriginsInPlanItem(item: unknown): string[] {
  const record = asRecord(item) as PlanLikeItem | null
  const execution = asRecord(record?.execution)
  const browser = asRecord(execution?.browserResearch)
  if (browser?.allowInteractionTest === true) return []
  const allowed = browser?.allowedOrigins
  if (!Array.isArray(allowed)) return []
  return allowed.filter((origin): origin is string => typeof origin === 'string')
}

export interface ProposeBrowserSourceCandidatesFromPlanInput {
  store: AdeStore
  projectId: string
  items: readonly unknown[]
  summary?: string | null
  requestedByKind?: BrowserSourceRequesterKind
  requestedById?: string
  /** 原始提案文本；宿主对其做 SHA-256 作为来源证据哈希。 */
  evidenceText?: string
  now?: Date
}

export function proposeBrowserSourceCandidatesFromPlan(
  input: ProposeBrowserSourceCandidatesFromPlanInput
): BrowserSourceCandidateDiscoveryResult | null {
  const origins: string[] = []
  const titles: string[] = []
  for (const item of input.items) {
    const itemOrigins = browserResearchOriginsInPlanItem(item)
    if (itemOrigins.length === 0) continue
    for (const origin of itemOrigins) if (!origins.includes(origin)) origins.push(origin)
    const record = asRecord(item)
    const title = typeof record?.title === 'string' ? record.title.trim() : ''
    if (title && !titles.includes(title)) titles.push(title)
  }
  if (origins.length === 0) return null
  const normalized = normalizeResearchOrigins(origins)
  if (normalized.origins.length === 0) return null
  const evidenceText = (input.evidenceText ?? '').trim() ||
    JSON.stringify({ summary: input.summary ?? '', items: input.items })
  const evidenceHash = createHash('sha256').update(evidenceText, 'utf8').digest('hex')
  const summary = (input.summary ?? '').trim().slice(0, 120) || '未命名计划提案'
  const purpose = (`只读浏览器研究：${titles.join('、') || '提案申请的公开来源'}`).slice(0, 300)
  const requestReason = (`计划提案「${summary}」的只读浏览器研究申请访问这些公开来源；须经 CEO 明确批准后才可使用。`).slice(0, 2000)
  try {
    return submitBrowserSourceCandidate(
      input.store,
      {
        projectId: input.projectId,
        origins: normalized.origins,
        purpose,
        requestReason,
        requestedByKind: input.requestedByKind ?? 'model',
        requestedById: input.requestedById ?? 'planner',
        evidenceRef: `plan-proposal:${evidenceHash.slice(0, 16)}`,
        evidenceText
      },
      { ...(input.now ? { now: input.now } : {}) }
    )
  } catch {
    // 候选发现是计划校验失败后的附带动作；它自身失败不能覆盖真正的计划校验问题。
    return null
  }
}
