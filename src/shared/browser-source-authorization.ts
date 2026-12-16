import { normalizeBrowserOrigin } from './browser-harness'

/**
 * HC-08 / V1.4 R2 §11：结构化的浏览器研究来源授权。
 *
 * 授权由宿主在 CEO 明确同意后登记，带项目/任务范围、用途和到期时间；
 * 模型提案里的 allowedOrigins 只有命中有效授权才被接受。授权记录本身可复验
 * （来源证据哈希、决定人、决定时间、到期与撤销）。网页内容和模型输出都不是授权。
 */
export type BrowserSourceAuthorizationStatus = 'pending' | 'active' | 'rejected' | 'revoked'
export type BrowserSourceAuthorizationBasis = 'ceo_request' | 'ceo_approval'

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

export function isBrowserSourceAuthorizationActive(
  authorization: BrowserSourceAuthorization,
  now: Date
): boolean {
  if (authorization.status !== 'active') return false
  const expiresAt = Date.parse(authorization.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt > now.getTime()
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
