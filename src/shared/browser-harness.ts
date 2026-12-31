/**
 * TK-Money Browser Harness — shared contracts for the host-issued research grant,
 * lease lifecycle, navigation receipts and bounded observations.
 *
 * These types are the single source of truth for the Main-process harness and
 * the Utility-process tool dispatcher. Model output is never trusted to create
 * a grant: grants are only issued by host code (see src/main/browser/browser-harness.ts).
 */

export type BrowserReadCapability = 'open' | 'navigate' | 'observe' | 'screenshot' | 'close'
/**
 * Interaction capabilities are separate from the legacy research set. They are
 * never granted by omission: a caller must spell each one out in the request.
 */
export type BrowserInteractionCapability = 'click' | 'fill' | 'wait'
export type BrowserCapability = BrowserReadCapability | BrowserInteractionCapability

/** The legacy five read-only capabilities. Kept as the default for old callers. */
export const BROWSER_CAPABILITIES: readonly BrowserReadCapability[] = [
  'open',
  'navigate',
  'observe',
  'screenshot',
  'close'
]

export const RESEARCH_BROWSER_CAPABILITIES: readonly BrowserCapability[] = [...BROWSER_CAPABILITIES]

export const BROWSER_INTERACTION_CAPABILITIES: readonly BrowserInteractionCapability[] = [
  'click',
  'fill',
  'wait'
]

export const ALL_BROWSER_CAPABILITIES: readonly BrowserCapability[] = [
  ...BROWSER_CAPABILITIES,
  ...BROWSER_INTERACTION_CAPABILITIES
]

export type BrowserNavigationStatus = 'loaded' | 'failed' | 'cancelled' | 'blocked'

/** Structured result of one navigation request. Never claims loaded for a failed load. */
export interface NavigationReceipt {
  requestId: string
  sessionId: string
  contextId?: string
  tabId?: string
  workerId?: string
  scopeId?: string
  controlEpoch?: number
  leaseId?: string
  status: BrowserNavigationStatus
  requestedUrl: string
  finalUrl?: string
  pageRevision?: string
  capturedAt: string
  errorCode?: string
  reason?: string
}

/** Host-issued authorization record. Never created from model output. */
export interface BrowserGrant {
  id: string
  kind: 'research'
  projectId: string
  taskId: string
  runId: string
  sessionId: string
  /**
   * Host-only collaboration scope key. When absent, `sessionId` is unique to
   * this Grant; when present, Grants with the same key share a Context.
   */
  contextScopeId?: string
  /** Host-derived Worker identity. Never accepted from model tool input. */
  workerId?: string
  /** Host WorkerScope id; present only for collaboration-mode Grants. */
  scopeId?: string
  /** Host-computed WorkOrder origin ceiling (never model-supplied). */
  contextAllowedOrigins?: string[]
  accountTrackId?: string
  allowedOrigins: string[]
  allowedCapabilities: BrowserCapability[]
  expiresAt: string
  policyVersion: string
}

export interface BrowserLease {
  leaseId: string
  grantId: string
  sessionId: string
  contextId: string
  tabId: string
  workerId: string
  scopeId?: string
  controlEpoch?: number
  projectId: string
  taskId: string
  runId: string
  state: 'active' | 'released' | 'expired'
  createdAt: string
  expiresAt: string
  pageRevision?: string | null
  url?: string | null
}

export interface BrowserSnapshotLink {
  text: string
  href: string
}

export interface BrowserSnapshotHeading {
  level: number
  text: string
}

/** Bounded, source-marked observation of the currently loaded page. */
export interface BrowserSnapshot {
  leaseId: string
  sessionId: string
  contextId?: string
  tabId?: string
  workerId?: string
  scopeId?: string
  controlEpoch?: number
  pageRevision: string
  url: string
  title: string
  capturedAt: string
  /** Host-extracted page text, sliced by offset / maxChars. */
  text: string
  offset: number
  totalChars: number
  nextOffset: number | null
  truncated: boolean
  links: BrowserSnapshotLink[]
  headings: BrowserSnapshotHeading[]
  source: 'host_dom'
  /** Fixed host selector (main, role=main, article), never model-supplied. Only offset=0. */
  mainText?: string
  mainTextTruncated?: boolean
  /**
   * Playwright ARIA observation, when the optional semantic adapter is
   * available. Legacy text/link fields above remain the compatibility contract.
   */
  semantic?: BrowserSemanticSnapshot
  /** Safe, non-page-derived error code when semantic observation was unavailable. */
  semanticError?: string
}

export interface BrowserSemanticElement {
  /** Opaque, host-issued reference valid only for the latest snapshot. */
  ref: string
  role: string
  name: string
}

/** Version-bound semantic observation of the main frame only (v0.1). */
export interface BrowserSemanticSnapshot {
  contextId?: string
  tabId?: string
  workerId?: string
  scopeId?: string
  controlEpoch?: number
  pageRevision: string
  url: string
  title: string
  ariaTree: string
  elements: BrowserSemanticElement[]
  truncated: boolean
  iframesOmitted: number
  source: 'zcode_playwright_aria'
}

export interface BrowserScreenshotReceipt {
  screenshotId: string
  leaseId: string
  sessionId: string
  contextId?: string
  tabId?: string
  workerId?: string
  scopeId?: string
  controlEpoch?: number
  pageRevision: string
  url: string
  capturedAt: string
  path: string
  sha256: string
  width: number
  height: number
  bytes: number
  source: 'host_capture'
}

export interface BrowserCloseReceipt {
  leaseId: string
  sessionId: string
  released: boolean
  alreadyReleased: boolean
  releasedAt: string
  reason?: string
}

export interface BrowserLeaseState {
  lease: BrowserLease
  activeLeases: number
}

export type BrowserProxyState = 'direct' | 'configured' | 'applied' | 'verified' | 'failed'

/** Distinguishes "configured in DB" from "applied via setProxy" and "actually connected". */
export interface BrowserProxyStatus {
  configured: boolean
  state: BrowserProxyState
  /** Sanitized proxy rules (never contains credentials). */
  proxyRules: string | null
  updatedAt: string
  verifiedAt?: string | null
  lastError?: string | null
}

export type BrowserToolName =
  | 'browser_open'
  | 'browser_navigate'
  | 'browser_snapshot'
  | 'browser_screenshot'
  | 'browser_close'
  | 'browser_click'
  | 'browser_fill'
  | 'browser_wait'
  | 'browser_list_tabs'
  | 'browser_attach'
  | 'browser_release'

export const BROWSER_TOOL_NAMES: readonly BrowserToolName[] = [
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_close'
]

/** Interaction tools. They are never part of the legacy read-only offering. */
export const BROWSER_INTERACTION_TOOL_NAMES: readonly BrowserToolName[] = [
  'browser_click',
  'browser_fill',
  'browser_wait'
]

export const BROWSER_TAB_TOOL_NAMES: readonly BrowserToolName[] = [
  'browser_list_tabs',
  'browser_attach',
  'browser_release'
]

export const BROWSER_ALL_TOOL_NAMES: readonly BrowserToolName[] = [
  ...BROWSER_TOOL_NAMES,
  ...BROWSER_INTERACTION_TOOL_NAMES,
  ...BROWSER_TAB_TOOL_NAMES
]

export type BrowserActionKind = 'click' | 'fill' | 'wait'
export type BrowserActionStatus = 'applied' | 'blocked' | 'failed' | 'unknown'

/** Host-side result of one bounded browser interaction. Never contains fill values. */
export interface BrowserActionResultReceipt {
  operationId: string
  kind: BrowserActionKind
  grantId: string
  leaseId: string
  sessionId: string
  contextId?: string
  tabId?: string
  workerId?: string
  scopeId?: string
  controlEpoch?: number
  projectId: string
  taskId: string
  runId: string
  targetRef: string | null
  beforeUrl: string
  afterUrl: string | null
  beforeRevision: string
  afterRevision: string | null
  status: BrowserActionStatus
  capturedAt: string
  evidenceRefs: string[]
  errorCode?: string
  reason?: string
}

export interface BrowserToolError {
  ok: false
  code: string
  message: string
  remediation?: string
}

export interface BrowserToolOk<T> {
  ok: true
  result: T
}

export type BrowserToolEnvelope<T = unknown> = BrowserToolOk<T> | BrowserToolError

export const BROWSER_POLICY_VERSION = 'browser-harness-v0.1'

/**
 * REL-05: which persisted task executions may obtain a host-issued read-only
 * BrowserHarness Grant. Native sessions reuse the same contract gate as the
 * controlled workspace runtime; other executors are rejected by Main.
 */
export function browserGrantTaskExecutionAllowed(
  execution: { executorId?: string | null; runtimeMode?: string | null } | null | undefined
): boolean {
  if (!execution || execution.executorId !== 'generic_agent') return false
  return execution.runtimeMode === 'workspace' || execution.runtimeMode === 'native_session'
}

/** Methods used over the Utility -> Main RPC channel. */
export const BROWSER_MAIN_RPC_METHODS = {
  CREATE_GRANT: 'browser.harness.createGrant',
  REVOKE_GRANT: 'browser.harness.revokeGrant',
  TOOL: 'browser.harness.tool',
  LIST_GRANTS: 'browser.harness.listGrants',
  REQUIRE_GRANT: 'browser.harness.requireGrant',
  WORKER_ENDED: 'browser.harness.workerEnded',
  CLOSE_CONTEXT: 'browser.harness.closeContext'
} as const

export type BrowserInteractionMode = 'local_test' | 'project_approved'

export interface CreateBrowserGrantRequest {
  projectId: string
  taskId: string
  runId: string
  allowedOrigins: string[]
  allowedCapabilities?: BrowserCapability[]
  ttlMs?: number
  accountTrackId?: string
  contextScopeId?: string
  workerId?: string
  scopeId?: string
  contextAllowedOrigins?: string[]
  /**
   * 交互能力（click/fill/wait）的授权模式：
   * - local_test：默认的旧本地测试模式，只允许显式开启的环回/私网来源；
   * - project_approved：宿主已核对项目级 CEO 批准的来源授权后使用，允许在已批准来源上交互。
   */
  interactionMode?: BrowserInteractionMode
}

export interface BrowserHarnessRequest {
  method: string
  params?: unknown
}

// ---------------------------------------------------------------------------
// URL / origin validation (pure, shared by host request validation and tests)
// ---------------------------------------------------------------------------

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false
  const octets = parts.map(Number)
  if (octets.some((n) => n < 0 || n > 255)) return false
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

/**
 * Local / loopback / private / link-local hosts must never become research
 * targets through a grant. (Explicit test environments can opt in separately.)
 */
export function isPrivateBrowserHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  if (isPrivateIpv4(host)) return true
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  if (host.startsWith('::ffff:')) return isPrivateIpv4(host.slice('::ffff:'.length))
  return false
}

export type BrowserUrlValidation =
  | { ok: true; url: string; origin: string }
  | { ok: false; errorCode: string; reason: string }

export function normalizeBrowserUrl(raw: string): BrowserUrlValidation {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    return { ok: false, errorCode: 'INVALID_URL', reason: '导航 URL 为空' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, errorCode: 'INVALID_URL', reason: '导航 URL 不是绝对地址，需包含 http(s) 协议' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      errorCode: 'URL_SCHEME_BLOCKED',
      reason: `只允许 http/https 导航，收到 ${parsed.protocol}`
    }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, errorCode: 'URL_CREDENTIALS_BLOCKED', reason: 'URL 中不能携带凭据' }
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin }
}

export function normalizeBrowserOrigin(raw: string): string | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    return parsed.origin
  } catch {
    return null
  }
}

export interface NormalizedOrigins {
  origins: string[]
  rejected: Array<{ raw: string; reason: string }>
}

export function normalizeResearchOrigins(
  rawOrigins: readonly string[],
  options: { allowPrivateOrigins?: boolean } = {}
): NormalizedOrigins {
  const origins: string[] = []
  const rejected: Array<{ raw: string; reason: string }> = []
  for (const raw of rawOrigins ?? []) {
    const origin = normalizeBrowserOrigin(raw)
    if (!origin) {
      rejected.push({ raw: String(raw), reason: '不是合法的 http(s) origin' })
      continue
    }
    const parsed = new URL(origin)
    if (!options.allowPrivateOrigins && isPrivateBrowserHost(parsed.hostname)) {
      rejected.push({ raw: String(raw), reason: '不得授权环回/内网/本地地址' })
      continue
    }
    if (!origins.includes(origin)) origins.push(origin)
  }
  return { origins, rejected }
}

/**
 * Interaction testing is deliberately narrower than research: only loopback /
 * private test origins are eligible. The public-entry parser still needs an
 * explicit host test switch before it permits these origins at all.
 */
export function normalizeBrowserInteractionTestOrigins(rawOrigins: readonly string[]): NormalizedOrigins {
  const normalized = normalizeResearchOrigins(rawOrigins, { allowPrivateOrigins: true })
  const rejected = [...normalized.rejected]
  const origins: string[] = []
  for (const origin of normalized.origins) {
    if (!isPrivateBrowserHost(new URL(origin).hostname)) {
      rejected.push({
        raw: origin,
        reason: '浏览器交互测试只允许环回或私网测试站点，不能授权公开站点'
      })
      continue
    }
    origins.push(origin)
  }
  return { origins, rejected }
}

export function isUrlAllowedByOrigins(url: string, allowedOrigins: readonly string[]): boolean {
  const normalized = normalizeBrowserUrl(url)
  if (!normalized.ok) return false
  return allowedOrigins.includes(normalized.origin)
}

export function normalizeAllowedCapabilities(
  raw: readonly BrowserCapability[] | undefined
): BrowserCapability[] {
  if (!raw) return [...BROWSER_CAPABILITIES]
  const allowed = new Set(ALL_BROWSER_CAPABILITIES)
  return [...new Set(raw)].filter((cap) => allowed.has(cap))
}
