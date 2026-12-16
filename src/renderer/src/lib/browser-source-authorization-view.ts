import {
  browserSourceAuthorizationDisplayState,
  BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS,
  type BrowserSourceAuthorization,
  type BrowserSourceAuthorizationDisplayState
} from '@shared/browser-source-authorization'

export interface BrowserSourceAuthorizationGroups {
  pending: BrowserSourceAuthorization[]
  active: BrowserSourceAuthorization[]
  ended: BrowserSourceAuthorization[]
}

/** 把授权记录按「待 CEO 审批 / 有效 / 已结束（过期、拒绝、撤销）」分组；纯函数，界面不自己推断权限。 */
export function groupBrowserSourceAuthorizations(
  authorizations: readonly BrowserSourceAuthorization[],
  now: Date
): BrowserSourceAuthorizationGroups {
  const pending: BrowserSourceAuthorization[] = []
  const active: BrowserSourceAuthorization[] = []
  const ended: BrowserSourceAuthorization[] = []
  for (const authorization of authorizations) {
    const state = browserSourceAuthorizationDisplayState(authorization, now)
    if (state === 'pending') pending.push(authorization)
    else if (state === 'active') active.push(authorization)
    else ended.push(authorization)
  }
  pending.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
  active.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
  ended.sort((a, b) => (b.decidedAt ?? b.revokedAt ?? '').localeCompare(a.decidedAt ?? a.revokedAt ?? ''))
  return { pending, active, ended }
}

export const BROWSER_SOURCE_STATE_LABEL: Record<BrowserSourceAuthorizationDisplayState, string> = {
  pending: '待 CEO 审批',
  active: '有效',
  expired: '已过期',
  rejected: '已拒绝',
  revoked: '已撤销'
}

export function browserSourceStateLabel(
  authorization: BrowserSourceAuthorization,
  now: Date
): string {
  return BROWSER_SOURCE_STATE_LABEL[browserSourceAuthorizationDisplayState(authorization, now)]
}

export function browserSourceSourceLabel(authorization: BrowserSourceAuthorization): string {
  if (authorization.source === 'candidate_discovery') return '候选发现后经 CEO 批准'
  if (authorization.source === 'ceo_grant') return 'CEO 直接授予'
  return 'CEO 原话登记（历史记录）'
}

export function browserSourceScopeLabel(authorization: BrowserSourceAuthorization): string {
  return authorization.taskId ? `仅任务 ${authorization.taskId}` : '整个项目'
}

/** 候选发现表单的来源输入：按换行、逗号或空白分隔，去空并去重；规范化与合法性由宿主负责。 */
export function parseCandidateOriginsInput(text: string): string[] {
  const origins: string[] = []
  for (const part of String(text ?? '').split(/[\s,，;；]+/)) {
    const trimmed = part.trim()
    if (trimmed && !origins.includes(trimmed)) origins.push(trimmed)
  }
  return origins
}

/** 把绝对时间格式化为 datetime-local 输入框需要的本地时间字符串。 */
export function toLocalDateTimeInput(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function defaultBrowserSourceCandidateExpiry(now: Date): Date {
  return new Date(now.getTime() + BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS)
}

export function browserSourceEvidenceSummary(authorization: BrowserSourceAuthorization): string {
  const parts: string[] = []
  if (authorization.evidenceRef) parts.push(authorization.evidenceRef)
  if (authorization.evidenceHash) parts.push(`sha256 ${authorization.evidenceHash.slice(0, 12)}…`)
  return parts.length > 0 ? parts.join(' · ') : '未提供'
}
