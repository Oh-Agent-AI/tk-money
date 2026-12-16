import { normalizeBrowserOrigin } from './browser-harness'

/**
 * HC-08 / V1.4 R2 §11：结构化的浏览器研究来源授权。
 *
 * 授权由宿主在 CEO 明确同意后登记，带项目/任务范围、用途和到期时间；
 * 模型提案里的 allowedOrigins 只有命中有效授权才被接受。授权记录本身可复验
 * （来源证据哈希、决定人、决定时间、到期与撤销）。网页内容和模型输出都不是授权。
 *
 * 正式授权只有两条路：CEO 在桌面端明确批准一个 pending 候选（候选可由模型、
 * Worker 或运营提交），或 CEO 通过宿主管理接口显式授予。自由文本只用于发现候选，
 * 绝不能把原文里的网址自动当成本人同意。
 */
export type BrowserSourceAuthorizationStatus = 'pending' | 'active' | 'rejected' | 'revoked'
export type BrowserSourceAuthorizationBasis = 'ceo_request' | 'ceo_approval'
/** 授权来源（审计用）：历史 CEO 原话登记 / 候选发现后经 CEO 批准 / CEO 直接授予。 */
export type BrowserSourceAuthorizationSource = 'ceo_prompt' | 'candidate_discovery' | 'ceo_grant'
/** 展示状态：在记录状态之外单独标出已过期（active 但 expiresAt 已到）。 */
export type BrowserSourceAuthorizationDisplayState = BrowserSourceAuthorizationStatus | 'expired'
/** 允许提交候选来源的申请方类别。 */
export type BrowserSourceRequesterKind = 'model' | 'worker' | 'operator'

export const BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const BROWSER_SOURCE_REQUESTER_KINDS: readonly BrowserSourceRequesterKind[] = [
  'model',
  'worker',
  'operator'
]

export interface BrowserSourceAuthorization {
  id: string
  projectId: string
  /** null 表示项目范围；有值时只授权该任务。 */
  taskId: string | null
  origins: string[]
  purpose: string
  status: BrowserSourceAuthorizationStatus
  basis: BrowserSourceAuthorizationBasis
  requestedBy: string
  requestedAt: string
  decidedBy: string | null
  decidedAt: string | null
  expiresAt: string
  revokedAt: string | null
  revokedBy: string | null
  decisionNote: string | null
  /** 例：ceo-message:<sha256 前 16 位>，指向原始授权消息，便于复验。 */
  evidenceRef: string | null
  evidenceHash: string | null
  /** 记录修订号：创建为 1，每次 CEO 决定或撤销后 +1；用于拒绝过期界面的提交。 */
  revision: number
  /** 授权来源；与 basis 互补（basis 是授权依据，source 是哪条路径提出的）。 */
  source: BrowserSourceAuthorizationSource
  /** 来源候选的申请理由；CEO 原话登记与宿主直接授予为 null。 */
  requestReason: string | null
  /** 撤销原因；未撤销时为 null。 */
  revocationReason: string | null
}

export interface BrowserSourceAuthorizationScope {
  taskId?: string | null
}

/** 从 CEO 原文里取出明确给出的公开来源 origin；只是宿主的抽取输入，不等于授权记录。 */
export function browserOriginsInRequest(text: string): Set<string> {
  const origins = new Set<string>()
  for (const [candidate] of (text ?? '').matchAll(/https?:\/\/[^\s<>"'\x60，。；！？、）】]+/gi)) {
    const origin = normalizeBrowserOrigin(candidate.replace(/[),.;!?\]]+$/, ''))
    if (origin) origins.add(origin)
  }
  return origins
}

/** 展示状态：active 但已到期限的记录显示为 expired，不再充当有效授权。 */
export function browserSourceAuthorizationDisplayState(
  authorization: BrowserSourceAuthorization,
  now: Date
): BrowserSourceAuthorizationDisplayState {
  if (authorization.status === 'active' || authorization.status === 'pending') {
    const expiresAt = Date.parse(authorization.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return 'expired'
  }
  return authorization.status
}

export function isBrowserSourceAuthorizationActive(
  authorization: BrowserSourceAuthorization,
  now: Date
): boolean {
  return browserSourceAuthorizationDisplayState(authorization, now) === 'active'
}

export function browserSourceAuthorizationAppliesTo(
  authorization: BrowserSourceAuthorization,
  projectId: string,
  scope: BrowserSourceAuthorizationScope = {}
): boolean {
  if (authorization.projectId !== projectId) return false
  if (authorization.taskId !== null) {
    return typeof scope.taskId === 'string' && scope.taskId === authorization.taskId
  }
  return true
}

/** 当前有效授权覆盖的 origin 集合；过期、待审批、被拒或被撤销的记录不算。 */
export function activeBrowserSourceOrigins(
  authorizations: readonly BrowserSourceAuthorization[],
  projectId: string,
  now: Date,
  scope: BrowserSourceAuthorizationScope = {}
): Set<string> {
  const origins = new Set<string>()
  for (const authorization of authorizations) {
    if (!isBrowserSourceAuthorizationActive(authorization, now)) continue
    if (!browserSourceAuthorizationAppliesTo(authorization, projectId, scope)) continue
    for (const origin of authorization.origins) origins.add(origin)
  }
  return origins
}

export interface BrowserSourceCandidateInput {
  projectId: string
  origins: string[]
  purpose: string
  /** 申请理由：为什么需要这些公开来源。 */
  requestReason: string
  expiresAt?: string
  ttlMs?: number
  taskId?: string | null
  requestedByKind: BrowserSourceRequesterKind
  requestedById?: string | null
  /** 来源证据的引用/说明（例如搜索结果标题或外部记录 ID）。 */
  evidenceRef?: string | null
  /** 来源证据原文；宿主用其 SHA-256 作为 evidenceHash，不接受调用方自带哈希。 */
  evidenceText?: string | null
}

export interface BrowserSourceCandidateDiscoveryResult {
  created: boolean
  candidate: BrowserSourceAuthorization | null
  /** 因已有有效授权或待审批候选而被去重、未写入新候选的 origin。 */
  skippedOrigins: string[]
  /** 命中的已有有效授权或待审批候选。 */
  existingAuthorizations: BrowserSourceAuthorization[]
  message: string
}

export interface BrowserSourceApproveInput {
  projectId: string
  authorizationId: string
  expectedRevision?: number
  note?: string | null
  /** 省略时沿用候选提出的期限；CEO 可显式调整到更晚的未来时间。 */
  expiresAt?: string
  ttlMs?: number
}

export interface BrowserSourceRejectInput {
  projectId: string
  authorizationId: string
  expectedRevision?: number
  note?: string | null
}

export interface BrowserSourceRevokeInput {
  projectId: string
  authorizationId: string
  expectedRevision?: number
  reason?: string | null
}
