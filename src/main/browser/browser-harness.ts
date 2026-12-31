import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { session as electronSession, WebContentsView } from 'electron'
import type { BrowserWindow, Session } from 'electron'
import {
  BROWSER_CAPABILITIES,
  BROWSER_POLICY_VERSION,
  isPrivateBrowserHost,
  normalizeAllowedCapabilities,
  normalizeBrowserUrl,
  normalizeResearchOrigins,
  type BrowserCapability,
  type BrowserActionKind,
  type BrowserActionResultReceipt,
  type BrowserActionStatus,
  type BrowserCloseReceipt,
  type BrowserGrant,
  type BrowserLease,
  type BrowserScreenshotReceipt,
  type BrowserSemanticSnapshot,
  type BrowserSnapshot,
  type BrowserToolEnvelope,
  type BrowserToolName,
  type CreateBrowserGrantRequest,
  type NavigationReceipt
} from '../../shared/browser-harness'
import {
  checkResearchRequestUrl,
  installBrowserSessionPolicy,
  installWebContentsNavigationPolicy,
  type BrowserPolicyBlock,
  type BrowserSessionPolicyHandle
} from './session-policy'
import { acquireElectronDebugger, type ElectronDebuggerLease } from './cdp-lease'
import {
  captureSemanticSnapshot,
  createZCodeControlledView,
  executeSemanticLocatorAction,
  type BrowserPlaywrightLocatorAction,
  type SemanticElementDraft
} from './semantic-adapter'

const DEFAULT_GRANT_TTL_MS = 30 * 60_000
const MAX_GRANT_TTL_MS = 2 * 60 * 60_000
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000
const DEFAULT_SNAPSHOT_CHARS = 8_000
const MAX_SNAPSHOT_CHARS = 20_000
const MAX_SNAPSHOT_TEXT = 60_000
const MAX_AUDIT_EVENTS = 500
const DEFAULT_ACTION_TIMEOUT_MS = 5_000
const MAX_WAIT_TIMEOUT_MS = 10_000
const ACTION_SETTLE_MS = 75
const ACTION_NAVIGATION_WAIT_MS = 1_500
const MAX_ACTION_REASON_CHARS = 500
const MAX_FILL_VALUE_BYTES = 10_000
const SEMANTIC_VIEWPORT = { width: 1280, height: 900 } as const
const DEFAULT_MAX_TABS_PER_CONTEXT = 4
const DEFAULT_IDLE_TAB_TTL_MS = 10 * 60_000
const DEFAULT_IDLE_CONTEXT_TTL_MS = 30 * 60_000

interface SemanticRefBinding extends SemanticElementDraft {
  revision: string
  used: boolean
}

type MutableActionReceipt = BrowserActionResultReceipt

export class BrowserHarnessError extends Error {
  readonly code: string
  readonly remediation?: string

  constructor(code: string, message: string, remediation?: string) {
    super(message)
    this.name = 'BrowserHarnessError'
    this.code = code
    this.remediation = remediation
  }
}

export interface BrowserHarnessAuditEvent {
  at: string
  type:
    | 'grant.created'
    | 'grant.revoked'
    | 'lease.opened'
    | 'lease.attached'
    | 'lease.released'
    | 'navigation'
    | 'snapshot'
    | 'screenshot'
    | 'policy.blocked'
    | 'action'
  grantId?: string
  leaseId?: string
  sessionId?: string
  tabId?: string
  contextId?: string
  workerId?: string
  taskId?: string
  runId?: string
  url?: string
  status?: string
  code?: string
  pageRevision?: string | null
  sha256?: string
  reason?: string
  operationId?: string
  action?: BrowserActionKind
}

interface GrantRecord extends BrowserGrant {
  revokedAt?: string
  revokedReason?: string
}

interface LeaseRecord {
  lease: BrowserLease
  releasedAt?: string
  releaseReason?: string
}

/** One WebContentsView and all state that belongs to that page only. */
interface BrowserTabRecord {
  tabId: string
  contextId: string
  workerId: string
  sessionId: string
  grantId: string
  partitionId: string
  session: Session
  view: WebContentsView
  policy: BrowserSessionPolicyHandle
  uninstallWcPolicy: () => void
  activeLeases: Set<string>
  pageRevision: string | null
  currentUrl: string
  currentTitle: string
  lastNavigation: NavigationReceipt | null
  lastBlock: BrowserPolicyBlock | null
  inFlight: { requestId: string; cancelReason: string | null } | null
  cdpLease: ElectronDebuggerLease | null
  semanticRefs: Map<string, SemanticRefBinding>
  semanticRevision: string | null
  actionAbort: AbortController | null
  actionTail: Promise<void>
  semanticHostWindow: BrowserWindow | null
  controlEpoch: number
  lastLeaseReleasedAt: number | null
  destroyed: boolean
}

/** One Electron Session shared by tabs in the same in-memory context. */
interface BrowserContextRecord {
  contextId: string
  grantId: string
  partitionId: string
  session: Session
  policy: BrowserSessionPolicyHandle
  allowedOrigins: string[]
  tabIds: Set<string>
  grantIds: Set<string>
  lastActivityAt: number
  destroyed: boolean
}

export interface BrowserHarnessOptions {
  /** Where screenshot evidence files are stored. */
  dataDir: string
  now?: () => number
  newId?: (prefix: string) => string
  defaultGrantTtlMs?: number
  navigationTimeoutMs?: number
  policyVersion?: string
  /**
   * Only an isolated test environment may grant loopback/private origins.
   * Planner/model output can never turn this on.
   */
  allowPrivateOrigins?: boolean
  /**
   * Creates an isolated hidden host window for the semantic browser view.
   * Never attach the research WebContentsView to the visible app window.
   */
  createSemanticHostWindow?: () => BrowserWindow
  /** Maximum live Tabs (including leased Tabs) in one Context. */
  maxTabsPerContext?: number
  /** Close a Tab that has had no active Lease for this long. */
  idleTabTtlMs?: number
  /** Close a whole idle Context (when no Tab has an active Lease) after this long. */
  idleContextTtlMs?: number
}

function defaultId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function errorCodeFrom(error: unknown): string {
  const raw = (error as { code?: unknown } | null)?.code
  if (typeof raw === 'string' && raw.trim()) return raw
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 120) || 'NAVIGATION_ERROR'
}

/** Fixed, host-owned DOM observation script. No model-supplied JavaScript is ever executed. */
const SNAPSHOT_SCRIPT = `(() => {
  const clean = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  const bodyText = document.body ? String(document.body.innerText || '') : ''
  const main = document.querySelector('main, [role=main], article')
  const mainText = main ? String(main.innerText || '') : ''
  const links = []
  for (const a of Array.from(document.querySelectorAll('a[href]')).slice(0, 200)) {
    const href = String(a.href || '')
    if (!/^https?:/i.test(href)) continue
    links.push({ text: clean(a.innerText || a.getAttribute('aria-label') || '').slice(0, 200), href })
  }
  const headings = []
  for (const h of Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).slice(0, 100)) {
    headings.push({ level: Number(h.tagName.slice(1)) || 0, text: clean(h.textContent || '').slice(0, 300) })
  }
  return {
    title: String(document.title || ''),
    url: String(location.href || ''),
    text: bodyText.slice(0, ${MAX_SNAPSHOT_TEXT}),
    textTruncated: bodyText.length > ${MAX_SNAPSHOT_TEXT},
    mainText: mainText.slice(0, ${MAX_SNAPSHOT_TEXT}),
    mainTextTruncated: mainText.length > ${MAX_SNAPSHOT_TEXT},
    links,
    headings
  }
})()`

interface ExtractedDom {
  title?: unknown
  url?: unknown
  text?: unknown
  textTruncated?: unknown
  mainText?: unknown
  mainTextTruncated?: unknown
  links?: unknown
  headings?: unknown
}

function normalizeExtractedDom(raw: unknown): {
  title: string
  url: string
  text: string
  textTruncated: boolean
  mainText: string
  mainTextTruncated: boolean
  links: Array<{ text: string; href: string }>
  headings: Array<{ level: number; text: string }>
} {
  const record = (raw && typeof raw === 'object' ? raw : {}) as ExtractedDom
  const links = Array.isArray(record.links)
    ? record.links
        .filter((item): item is { text?: unknown; href?: unknown } => Boolean(item) && typeof item === 'object')
        .map((item) => ({ text: String(item.text ?? '').slice(0, 200), href: String(item.href ?? '') }))
        .filter((item) => /^https?:/i.test(item.href))
        .slice(0, 200)
    : []
  const headings = Array.isArray(record.headings)
    ? record.headings
        .filter((item): item is { level?: unknown; text?: unknown } => Boolean(item) && typeof item === 'object')
        .map((item) => ({ level: Number(item.level) || 0, text: String(item.text ?? '').slice(0, 300) }))
        .slice(0, 100)
    : []
  return {
    title: String(record.title ?? '').slice(0, 1000),
    url: String(record.url ?? '').slice(0, 4000),
    text: typeof record.text === 'string' ? record.text : String(record.text ?? ''),
    textTruncated: record.textTruncated === true,
    mainText: typeof record.mainText === 'string' ? record.mainText : '',
    mainTextTruncated: record.mainTextTruncated === true,
    links,
    headings
  }
}

/**
 * Main-process owner of anonymous, read-only research browsing.
 *
 * Lifecycle separation:
 *  - BrowserGrant: host-issued, task/run-bound, origin-scoped, short-lived.
 *  - BrowserSession: ephemeral in-memory partition, one per grant.
 *  - BrowserLease: one handle per browser_open; closing it releases the session
 *    only when no other lease is active.
 *  - View: hidden WebContentsView; never attached to the app window.
 */
export class BrowserHarness {
  private readonly dataDir: string
  private readonly now: () => number
  private readonly id: (prefix: string) => string
  private readonly defaultGrantTtlMs: number
  private readonly navigationTimeoutMs: number
  private readonly policyVersion: string
  private readonly allowPrivateOrigins: boolean
  private readonly createSemanticHostWindow?: () => BrowserWindow
  private readonly maxTabsPerContext: number
  private readonly idleTabTtlMs: number
  private readonly idleContextTtlMs: number

  private readonly grants = new Map<string, GrantRecord>()
  private readonly leases = new Map<string, LeaseRecord>()
  private readonly contexts = new Map<string, BrowserContextRecord>()
  private readonly tabs = new Map<string, BrowserTabRecord>()
  private readonly auditEvents: BrowserHarnessAuditEvent[] = []

  constructor(options: BrowserHarnessOptions) {
    this.dataDir = options.dataDir
    this.now = options.now ?? (() => Date.now())
    this.id = options.newId ?? defaultId
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? DEFAULT_GRANT_TTL_MS
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    this.policyVersion = options.policyVersion ?? BROWSER_POLICY_VERSION
    this.allowPrivateOrigins = options.allowPrivateOrigins === true
    this.createSemanticHostWindow = options.createSemanticHostWindow
    this.maxTabsPerContext = typeof options.maxTabsPerContext === 'number' &&
      Number.isFinite(options.maxTabsPerContext)
      ? Math.max(1, Math.floor(options.maxTabsPerContext))
      : DEFAULT_MAX_TABS_PER_CONTEXT
    this.idleTabTtlMs = typeof options.idleTabTtlMs === 'number' &&
      Number.isFinite(options.idleTabTtlMs)
      ? Math.max(1, Math.floor(options.idleTabTtlMs))
      : DEFAULT_IDLE_TAB_TTL_MS
    this.idleContextTtlMs = typeof options.idleContextTtlMs === 'number' &&
      Number.isFinite(options.idleContextTtlMs)
      ? Math.max(1, Math.floor(options.idleContextTtlMs))
      : DEFAULT_IDLE_CONTEXT_TTL_MS
  }

  // -----------------------------------------------------------------------
  // Grants
  // -----------------------------------------------------------------------

  createResearchGrant(request: CreateBrowserGrantRequest): BrowserGrant {
    if (!request || typeof request !== 'object') {
      throw new BrowserHarnessError('BROWSER_GRANT_INVALID', '缺少浏览器研究 Grant 请求')
    }
    const projectId = String(request.projectId ?? '').trim()
    const taskId = String(request.taskId ?? '').trim()
    const runId = String(request.runId ?? '').trim()
    if (!projectId || !taskId || !runId) {
      throw new BrowserHarnessError('BROWSER_GRANT_INVALID', 'Grant 必须绑定项目、任务与 Run')
    }
    const contextScopeId = request.contextScopeId?.trim() || undefined
    let contextAllowedOrigins: string[] | undefined
    if (contextScopeId) {
      if (!Array.isArray(request.contextAllowedOrigins) || request.contextAllowedOrigins.length === 0) {
        throw new BrowserHarnessError(
          'BROWSER_CONTEXT_POLICY_REQUIRED',
          '共享 Context 缺少 WorkOrder 级来源上限',
          '由宿主从该 WorkOrder 已确认任务契约计算 allowedOrigins 并随 Grant 传入'
        )
      }
      const policy = normalizeResearchOrigins(request.contextAllowedOrigins, {
        allowPrivateOrigins: this.allowPrivateOrigins
      })
      if (policy.rejected.length > 0) {
        const detail = policy.rejected
          .slice(0, 5)
          .map((item) => `${item.raw}（${item.reason}）`)
          .join('；')
        throw new BrowserHarnessError('BROWSER_ORIGIN_INVALID', `WorkOrder 来源上限不合法：${detail}`)
      }
      if (policy.origins.length === 0) {
        throw new BrowserHarnessError('BROWSER_CONTEXT_POLICY_REQUIRED', 'WorkOrder 来源上限不能为空')
      }
      contextAllowedOrigins = policy.origins
    }
    const normalized = normalizeResearchOrigins(request.allowedOrigins ?? [], {
      allowPrivateOrigins: this.allowPrivateOrigins
    })
    if (normalized.rejected.length > 0) {
      const detail = normalized.rejected
        .slice(0, 5)
        .map((item) => `${item.raw}（${item.reason}）`)
        .join('；')
      throw new BrowserHarnessError(
        'BROWSER_ORIGIN_INVALID',
        `授权来源不合法：${detail}`,
        '只填写用户明确许可的公开 http(s) 来源 origin；不得授权本地文件、环回或内网地址'
      )
    }
    if (normalized.origins.length === 0) {
      throw new BrowserHarnessError(
        'BROWSER_ORIGIN_REQUIRED',
        '研究 Grant 至少需要一个明确允许的公开来源 origin',
        '由用户确认来源后重新规划，不要由模型自行猜测或扩大授权'
      )
    }
    if (contextAllowedOrigins &&
        normalized.origins.some((origin) => !contextAllowedOrigins!.includes(origin))) {
      throw new BrowserHarnessError(
        'BROWSER_ORIGIN_NOT_ALLOWED',
        '该 Grant 的来源不在所属 WorkOrder 的来源上限内',
        '只允许使用 WorkOrder 内已确认任务契约的显式来源；不要自行扩大授权'
      )
    }
    const capabilities = normalizeAllowedCapabilities(request.allowedCapabilities)
    if (capabilities.length === 0) {
      throw new BrowserHarnessError('BROWSER_GRANT_INVALID', 'Grant 未包含任何浏览器能力')
    }
    if (capabilities.some((capacity) => capacity === 'click' || capacity === 'fill' || capacity === 'wait')) {
      const interactionMode = request.interactionMode ?? 'local_test'
      if (interactionMode === 'project_approved') {
        // 管家交互路径：Utility 已核对项目级 CEO 来源授权后才签发；这里只要求来源合法。
      } else if (interactionMode === 'local_test') {
        if (!this.allowPrivateOrigins ||
            normalized.origins.some((origin) => !isPrivateBrowserHost(new URL(origin).hostname))) {
          throw new BrowserHarnessError(
            'BROWSER_INTERACTION_TEST_ORIGINS_ONLY',
            '浏览器交互能力只允许在显式开启的环回/私网测试环境中签发',
            '由宿主设置 ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1 并使用本地测试站点；不要对公开或生产站点授权交互'
          )
        }
      } else {
        throw new BrowserHarnessError(
          'BROWSER_INTERACTION_MODE_INVALID',
          '浏览器交互授权模式无效'
        )
      }
    }
    const ttl = Math.max(
      1_000,
      Math.min(
        typeof request.ttlMs === 'number' && Number.isFinite(request.ttlMs)
          ? request.ttlMs
          : this.defaultGrantTtlMs,
        MAX_GRANT_TTL_MS
      )
    )
    const created = this.now()
    const workerId = request.workerId?.trim() || `run:${runId}`
    const scopeId = request.scopeId?.trim() || undefined
    // Collaboration-mode Grants share one deterministic Context id. Ordinary
    // research Grants without a host scope keep the legacy random sessionId.
    const sessionId = contextScopeId
      ? this.contextIdForScope(projectId, contextScopeId)
      : this.id('brs')
    if (contextScopeId && contextAllowedOrigins) {
      const existingContext = this.contexts.get(sessionId)
      if (existingContext) {
        const samePolicy = existingContext.allowedOrigins.length === contextAllowedOrigins.length &&
          existingContext.allowedOrigins.every((origin) => contextAllowedOrigins!.includes(origin))
        if (!samePolicy) {
          throw new BrowserHarnessError(
            'BROWSER_CONTEXT_POLICY_MISMATCH',
            '该 WorkOrder 的来源上限与已创建 Context 的固定策略不一致',
            '由宿主显式关闭旧 Context 后再按新的 WorkOrder 来源策略重建'
          )
        }
      }
    }
    const grant: GrantRecord = {
      id: this.id('bgr'),
      kind: 'research',
      projectId,
      taskId,
      runId,
      sessionId,
      ...(contextScopeId ? { contextScopeId } : {}),
      workerId,
      ...(scopeId ? { scopeId } : {}),
      ...(contextAllowedOrigins ? { contextAllowedOrigins } : {}),
      ...(request.accountTrackId ? { accountTrackId: String(request.accountTrackId) } : {}),
      allowedOrigins: normalized.origins,
      allowedCapabilities: capabilities,
      expiresAt: iso(created + ttl),
      policyVersion: this.policyVersion
    }
    this.grants.set(grant.id, grant)
    this.audit({
      type: 'grant.created',
      grantId: grant.id,
      sessionId,
      taskId,
      runId,
      reason: `origins=${normalized.origins.join(',')}`
    })
    return this.publicGrant(grant)
  }

  private contextIdForScope(projectId: string, contextScopeId: string): string {
    return `ctx_${sha256(`${projectId}\n${contextScopeId}`).slice(0, 20)}`
  }

  /**
   * Host-only escape hatch after a WorkOrder's origin policy changed (or the
   * host otherwise wants to drop a collaboration Context). Closes every Tab
   * and revokes every Grant scoped to this project/contextScopeId.
   */
  closeContextForScope(projectId: string, contextScopeId: string, reason = 'host_close_context'): {
    contextId: string
    closed: boolean
    closedTabs: number
    revokedGrantIds: string[]
  } {
    const cleanProjectId = String(projectId ?? '').trim()
    const cleanScopeId = String(contextScopeId ?? '').trim()
    if (!cleanProjectId || !cleanScopeId) {
      return { contextId: '', closed: false, closedTabs: 0, revokedGrantIds: [] }
    }
    const contextId = this.contextIdForScope(cleanProjectId, cleanScopeId)
    const context = this.contexts.get(contextId)
    const revokedGrantIds: string[] = []
    const revokedGrants = new Set<string>()
    for (const grant of this.grants.values()) {
      if (grant.projectId !== cleanProjectId || grant.contextScopeId !== cleanScopeId) continue
      if (!grant.revokedAt) {
        grant.revokedAt = iso(this.now())
        grant.revokedReason = reason
      }
      revokedGrantIds.push(grant.id)
      revokedGrants.add(grant.id)
    }
    const closedTabs = context?.tabIds.size ?? 0
    if (context) this.destroyContext(context, reason)
    for (const record of this.leases.values()) {
      if (!revokedGrants.has(record.lease.grantId) || record.lease.state !== 'active') continue
      record.lease.state = 'released'
      record.releasedAt = iso(this.now())
      record.releaseReason = reason
    }
    return { contextId, closed: Boolean(context), closedTabs, revokedGrantIds }
  }

  revokeGrant(grantId: string, reason = 'grant_revoked'): { grantId: string; revoked: boolean; releasedLeases: number } {
    const grant = this.grants.get(grantId)
    if (!grant) return { grantId, revoked: false, releasedLeases: 0 }
    if (!grant.revokedAt) {
      grant.revokedAt = iso(this.now())
      grant.revokedReason = reason
    }
    let releasedLeases = 0
    for (const record of [...this.leases.values()]) {
      if (record.lease.grantId !== grantId) continue
      if (record.lease.state === 'active') {
        record.lease.state = 'released'
        record.releasedAt = iso(this.now())
        record.releaseReason = reason
        releasedLeases += 1
        const tab = this.tabs.get(record.lease.tabId)
        if (tab) {
          tab.activeLeases.delete(record.lease.leaseId)
          if (tab.activeLeases.size === 0) tab.lastLeaseReleasedAt = this.now()
          tab.actionAbort?.abort()
          this.cancelInFlightNavigation(tab, reason)
          this.invalidateSemantics(tab)
          tab.controlEpoch += 1
          this.syncLeaseViews(tab)
        }
      }
    }
    const context = this.contexts.get(grant.sessionId)
    if (context) {
      context.grantIds.delete(grantId)
      if (context.grantIds.size === 0) this.destroyContext(context, reason)
      else context.lastActivityAt = this.now()
    }
    this.audit({ type: 'grant.revoked', grantId, reason, code: 'BROWSER_GRANT_REVOKED' })
    return { grantId, revoked: true, releasedLeases }
  }

  listGrants(): BrowserGrant[] {
    for (const grant of [...this.grants.values()]) this.expireGrantIfNeeded(grant)
    return [...this.grants.values()].map((grant) => this.publicGrant(grant))
  }

  listAuditEvents(): BrowserHarnessAuditEvent[] {
    return [...this.auditEvents]
  }

  requireGrant(grantId: string): BrowserGrant {
    const grant = this.grants.get(grantId)
    if (!grant) {
      throw new BrowserHarnessError(
        'BROWSER_GRANT_REQUIRED',
        '没有找到该浏览器研究 Grant；请先由宿主为当前任务签发授权',
        '不要自行构造 grantId；重新规划任务并让宿主签发研究 Grant'
      )
    }
    this.expireGrantIfNeeded(grant)
    if (grant.revokedAt) {
      throw new BrowserHarnessError(
        'BROWSER_GRANT_REVOKED',
        '该浏览器研究 Grant 已被撤销或过期',
        '请求宿主重新签发授权，或转人工处理'
      )
    }
    return this.publicGrant(grant)
  }

  // -----------------------------------------------------------------------
  // Leases and sessions
  // -----------------------------------------------------------------------

  async open(grantId: string): Promise<BrowserLease> {
    const grant = this.requireGrant(grantId)
    this.assertCapability(grant, 'open')
    this.sweepExpiredContexts()
    this.sweepIdleTabs()
    const record = this.ensureSession(grant)
    const lease: BrowserLease = {
      leaseId: this.id('ble'),
      grantId: grant.id,
      sessionId: grant.sessionId,
      contextId: record.contextId,
      tabId: record.tabId,
      workerId: record.workerId,
      ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
      controlEpoch: record.controlEpoch,
      projectId: grant.projectId,
      taskId: grant.taskId,
      runId: grant.runId,
      state: 'active',
      createdAt: iso(this.now()),
      expiresAt: grant.expiresAt,
      pageRevision: record.pageRevision,
      url: record.currentUrl || null
    }
    this.leases.set(lease.leaseId, { lease })
    record.activeLeases.add(lease.leaseId)
    const openedContext = this.contexts.get(record.contextId)
    if (openedContext) openedContext.lastActivityAt = this.now()
    this.audit({
      type: 'lease.opened',
      grantId: grant.id,
      leaseId: lease.leaseId,
      sessionId: grant.sessionId,
      taskId: grant.taskId,
      runId: grant.runId
    })
    return { ...lease }
  }

  getLease(leaseId: string): BrowserLease | null {
    const record = this.leases.get(leaseId)
    return record ? { ...record.lease } : null
  }

  listLeases(): BrowserLease[] {
    return [...this.leases.values()].map((record) => ({ ...record.lease }))
  }

  /**
   * Release control of a Tab without closing the page. The Task keeps its
   * Context and can later be attached again (subject to Grant/origin checks).
   */
  release(leaseId: string, reason = 'released_by_agent'): {
    leaseId: string
    tabId: string
    contextId: string
    released: boolean
    alreadyReleased: boolean
    releasedAt: string
    reason?: string
  } {
    const leaseRecord = this.leases.get(leaseId)
    if (!leaseRecord) {
      throw new BrowserHarnessError(
        'BROWSER_LEASE_NOT_FOUND',
        '没有找到该浏览器 Lease',
        '使用当前会话返回的 leaseId；不要自行构造'
      )
    }
    const lease = leaseRecord.lease
    if (lease.state !== 'active') {
      return {
        leaseId,
        tabId: lease.tabId,
        contextId: lease.contextId,
        released: false,
        alreadyReleased: true,
        releasedAt: leaseRecord.releasedAt ?? iso(this.now()),
        reason: leaseRecord.releaseReason
      }
    }
    lease.state = 'released'
    leaseRecord.releasedAt = iso(this.now())
    leaseRecord.releaseReason = reason
    const tab = this.tabs.get(lease.tabId)
    if (tab) {
      tab.actionAbort?.abort()
      this.cancelInFlightNavigation(tab, 'lease_released')
      tab.activeLeases.delete(leaseId)
      tab.lastLeaseReleasedAt = this.now()
      this.invalidateSemantics(tab)
      tab.controlEpoch += 1
      this.syncLeaseViews(tab)
    }
    const releasedContext = this.contexts.get(lease.contextId)
    if (releasedContext) releasedContext.lastActivityAt = this.now()
    this.audit({
      type: 'lease.released',
      grantId: lease.grantId,
      leaseId,
      sessionId: lease.sessionId,
      tabId: lease.tabId,
      contextId: lease.contextId,
      workerId: lease.workerId,
      taskId: lease.taskId,
      runId: lease.runId,
      reason
    })
    return {
      leaseId,
      tabId: lease.tabId,
      contextId: lease.contextId,
      released: true,
      alreadyReleased: false,
      releasedAt: leaseRecord.releasedAt,
      reason
    }
  }

  /**
   * Attach a new Lease to a released Tab in a Context shared by Grants with
   * the same host-issued contextScopeId. Worker Collaboration fencing is
   * layered on top by the host; this layer enforces Grant/origin/exclusivity.
   */
  async attach(grantId: string, tabId: string): Promise<BrowserLease> {
    const grant = this.requireGrant(grantId)
    this.assertCapability(grant, 'open')
    const context = this.contexts.get(grant.sessionId)
    const tab = this.tabs.get(tabId)
    if (!context || context.destroyed || !tab || tab.contextId !== context.contextId || tab.destroyed) {
      throw new BrowserHarnessError(
        'BROWSER_TAB_NOT_FOUND',
        '当前授权范围内没有该浏览器 Tab',
        '使用 browser_list_tabs 获取当前运行仍存活的 Tab'
      )
    }
    // Wait for any operation started under the previous Lease to settle before
    // transferring control. The release itself has already invalidated that
    // Lease and cancelled an in-flight navigation; this barrier guarantees no
    // old operation can mutate the Tab after the new Lease is installed.
    return this.withActionLock(tab, async () => {
      const currentGrant = this.requireGrant(grantId)
      this.assertCapability(currentGrant, 'open')
      const currentContext = this.contexts.get(currentGrant.sessionId)
      const currentTab = this.tabs.get(tabId)
      if (!currentContext || currentContext.destroyed || !currentTab ||
          currentTab.contextId !== currentContext.contextId || currentTab.destroyed) {
        throw new BrowserHarnessError(
          'BROWSER_TAB_NOT_FOUND',
          '当前授权范围内没有该浏览器 Tab',
          '使用 browser_list_tabs 获取当前运行仍存活的 Tab'
        )
      }
      if ([...currentTab.activeLeases].some((activeLeaseId) =>
        this.leases.get(activeLeaseId)?.lease.state === 'active')) {
        throw new BrowserHarnessError(
          'BROWSER_TAB_BUSY',
          '该 Tab 当前仍被另一个 Lease 控制',
          '等待当前持有者释放 Lease 后再 attach；不允许同时修改同一页面'
        )
      }
      if (currentTab.currentUrl) {
        try {
          const origin = new URL(currentTab.currentUrl).origin
          if ((currentTab.currentUrl.startsWith('http://') || currentTab.currentUrl.startsWith('https://')) &&
              !currentGrant.allowedOrigins.includes(origin)) {
            throw new BrowserHarnessError(
              'BROWSER_TAB_ORIGIN_NOT_ALLOWED',
              '该 Tab 当前页面不在当前 Grant 允许的来源内',
              '不要 attach 超出此次授权来源的页面'
            )
          }
        } catch (error) {
          if (error instanceof BrowserHarnessError) throw error
          throw new BrowserHarnessError('BROWSER_TAB_ORIGIN_NOT_ALLOWED', '无法确认该 Tab 当前来源')
        }
      }
      // Only register the Grant after all validation has passed, so a failed
      // busy/origin attach cannot extend Context lifetime or origin policy.
      if (!currentContext.grantIds.has(currentGrant.id)) {
        if (currentGrant.allowedOrigins.some((origin) => !currentContext.allowedOrigins.includes(origin))) {
          throw new BrowserHarnessError(
            'BROWSER_ORIGIN_NOT_ALLOWED',
            '该 Grant 的来源不在所属 Context 的固定 WorkOrder 来源上限内'
          )
        }
        currentContext.grantIds.add(currentGrant.id)
      }
      // The previous holder may have had a different Grant origin set. The
      // physical WebContents navigation guard must follow the new controller.
      try {
        currentTab.uninstallWcPolicy()
      } catch {
        // The previous Tab may already be shutting down; install below decides.
      }
      currentTab.uninstallWcPolicy = installWebContentsNavigationPolicy(currentTab.view.webContents, {
        kind: 'research',
        allowedOrigins: currentGrant.allowedOrigins,
        allowPrivateOrigins: this.allowPrivateOrigins,
        onBlock: (block) => this.notePolicyBlock(currentGrant, block)
      })
      const workerId = currentGrant.workerId ?? `run:${currentGrant.runId}`
      const lease: BrowserLease = {
        leaseId: this.id('ble'),
        grantId: currentGrant.id,
        sessionId: currentGrant.sessionId,
        contextId: currentContext.contextId,
        tabId: currentTab.tabId,
        workerId,
        ...(currentGrant.scopeId ? { scopeId: currentGrant.scopeId } : {}),
        controlEpoch: currentTab.controlEpoch,
        projectId: currentGrant.projectId,
        taskId: currentGrant.taskId,
        runId: currentGrant.runId,
        state: 'active',
        createdAt: iso(this.now()),
        expiresAt: currentGrant.expiresAt,
        pageRevision: currentTab.pageRevision,
        url: currentTab.currentUrl || null
      }
      this.leases.set(lease.leaseId, { lease })
      currentTab.activeLeases.add(lease.leaseId)
      currentTab.workerId = workerId
      currentTab.lastLeaseReleasedAt = null
      currentContext.lastActivityAt = this.now()
      this.invalidateSemantics(currentTab)
      currentTab.controlEpoch += 1
      lease.controlEpoch = currentTab.controlEpoch
      this.syncLeaseViews(currentTab)
      this.audit({
        type: 'lease.attached',
        grantId: currentGrant.id,
        leaseId: lease.leaseId,
        sessionId: currentGrant.sessionId,
        tabId: currentTab.tabId,
        contextId: currentContext.contextId,
        workerId,
        taskId: currentGrant.taskId,
        runId: currentGrant.runId,
        pageRevision: currentTab.pageRevision
      })
      return { ...lease }
    })
  }

  listTabs(grantId: string): Array<{
    tabId: string
    contextId: string
    workerId: string
    status: 'active'
    url: string
    title: string
    pageRevision: string | null
    hasActiveLease: boolean
  }> {
    const grant = this.requireGrant(grantId)
    this.assertCapability(grant, 'observe')
    this.sweepExpiredContexts()
    this.sweepIdleTabs()
    const context = this.contexts.get(grant.sessionId)
    if (!context) return []
    const tabs: Array<{
      tabId: string
      contextId: string
      workerId: string
      status: 'active'
      url: string
      title: string
      pageRevision: string | null
      hasActiveLease: boolean
    }> = []
    for (const tabId of context.tabIds) {
      const tab = this.tabs.get(tabId)
      if (!tab || tab.destroyed) continue
      if (tab.currentUrl.startsWith('http://') || tab.currentUrl.startsWith('https://')) {
        try {
          if (!grant.allowedOrigins.includes(new URL(tab.currentUrl).origin)) continue
        } catch {
          continue
        }
      }
      const activeLease = [...tab.activeLeases]
        .map((id) => this.leases.get(id)?.lease)
        .find((lease) => lease?.state === 'active')
      tabs.push({
        tabId: tab.tabId,
        contextId: tab.contextId,
        workerId: activeLease?.workerId ?? tab.workerId,
        status: 'active',
        url: tab.currentUrl,
        title: tab.currentTitle,
        pageRevision: tab.pageRevision,
        hasActiveLease: Boolean(activeLease)
      })
    }
    return tabs
  }

  private requireLease(leaseId: string): { record: LeaseRecord; session: BrowserTabRecord } {
    const record = this.leases.get(leaseId)
    if (!record) {
      throw new BrowserHarnessError(
        'BROWSER_LEASE_NOT_FOUND',
        '没有找到该浏览器 Lease；请先通过 browser_open 获取 leaseId',
        '调用 browser_open 获取新的 lease 后再执行导航或观察'
      )
    }
    if (record.lease.state !== 'active') {
      throw new BrowserHarnessError(
        'BROWSER_LEASE_RELEASED',
        '该浏览器 Lease 已释放，不能继续调用',
        '如需继续研究，请在当前 Grant 未过期时重新 browser_open'
      )
    }
    if (Date.parse(record.lease.expiresAt) <= this.now()) {
      record.lease.state = 'expired'
      record.releasedAt = iso(this.now())
      record.releaseReason = 'lease_expired'
      throw new BrowserHarnessError(
        'BROWSER_LEASE_EXPIRED',
        '该浏览器 Lease 已过期',
        '重新规划或请求宿主签发新的研究 Grant'
      )
    }
    const grant = this.grants.get(record.lease.grantId)
    if (!grant || grant.revokedAt || Date.parse(grant.expiresAt) <= this.now()) {
      if (grant) this.expireGrantIfNeeded(grant)
      throw new BrowserHarnessError(
        'BROWSER_GRANT_REVOKED',
        '该浏览器 Lease 对应的授权已过期或被撤销',
        '请求宿主重新签发授权，或转人工处理'
      )
    }
    const session = this.tabs.get(record.lease.tabId)
    if (!session || session.destroyed || session.view.webContents.isDestroyed()) {
      throw new BrowserHarnessError(
        'BROWSER_SESSION_CLOSED',
        '该浏览器 Tab 已关闭，不能继续调用',
        '请在 Grant 有效时重新 browser_open 或 browser_attach'
      )
    }
    return { record, session }
  }

  private assertCapability(grant: BrowserGrant, capability: BrowserCapability): void {
    if (!grant.allowedCapabilities.includes(capability)) {
      throw new BrowserHarnessError(
        'BROWSER_CAPABILITY_DENIED',
        `该 Grant 未授权浏览器能力：${capability}`,
        '交互能力必须由宿主在签发 Grant 时逐项显式加入；旧只读 Grant 不会自动升级'
      )
    }
  }

  private ensureSession(grant: BrowserGrant): BrowserTabRecord {
    let context = this.contexts.get(grant.sessionId)
    if (!context || context.destroyed) {
      const partitionId = `research-${grant.sessionId}`
      const sess = electronSession.fromPartition(partitionId)
      const scopeOrigins = grant.contextAllowedOrigins ?? grant.allowedOrigins
      const policy = installBrowserSessionPolicy({
        session: sess,
        kind: 'research',
        allowedOrigins: scopeOrigins,
        allowPrivateOrigins: this.allowPrivateOrigins,
        onBlock: (block) => this.notePolicyBlock(grant, block)
      })
      context = {
        contextId: grant.sessionId,
        grantId: grant.id,
        partitionId,
        session: sess,
        policy,
        allowedOrigins: [...scopeOrigins],
        tabIds: new Set(),
        grantIds: new Set([grant.id]),
        lastActivityAt: this.now(),
        destroyed: false
      }
      this.contexts.set(context.contextId, context)
    }
    const tabId = this.id('tab')
    if (context.tabIds.size >= this.maxTabsPerContext) {
      throw new BrowserHarnessError(
        'BROWSER_TAB_LIMIT',
        `当前浏览器 Context 已达到 ${this.maxTabsPerContext} 个 Tab 的上限`,
        '先关闭不再使用的 Tab，或在明确释放后重试'
      )
    }
    if (!context.grantIds.has(grant.id)) {
      if (grant.allowedOrigins.some((origin) => !context.allowedOrigins.includes(origin))) {
        throw new BrowserHarnessError(
          'BROWSER_ORIGIN_NOT_ALLOWED',
          '该 Grant 的来源不在所属 Context 的固定 WorkOrder 来源上限内'
        )
      }
      context.grantIds.add(grant.id)
    }
    const partitionId = context.partitionId
    const sess = context.session
    const policy = context.policy
    const view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        // The session is intentionally not attached to a visible window. Keep
        // layout/rAF alive so Playwright actionability checks are not frozen.
        backgroundThrottling: false
      }
    })
    view.setBounds({ x: 0, y: 0, width: 1280, height: 900 })
    const uninstallWcPolicy = installWebContentsNavigationPolicy(view.webContents, {
      kind: 'research',
      allowedOrigins: grant.allowedOrigins,
      allowPrivateOrigins: this.allowPrivateOrigins,
      onBlock: (block) => this.notePolicyBlock(grant, block)
    })
    const record: BrowserTabRecord = {
      tabId,
      contextId: context.contextId,
      workerId: grant.workerId ?? `run:${grant.runId}`,
      sessionId: context.contextId,
      grantId: grant.id,
      partitionId,
      session: sess,
      view,
      policy,
      uninstallWcPolicy,
      activeLeases: new Set(),
      pageRevision: null,
      currentUrl: '',
      currentTitle: '',
      lastNavigation: null,
      lastBlock: null,
      inFlight: null,
      cdpLease: null,
      semanticRefs: new Map(),
      semanticRevision: null,
      actionAbort: null,
      actionTail: Promise.resolve(),
      semanticHostWindow: null,
      controlEpoch: 0,
      lastLeaseReleasedAt: null,
      destroyed: false
    }
    try {
      view.webContents.setAudioMuted?.(true)
    } catch {
      // optional nicety
    }
    view.webContents.on('did-navigate', (_event, url) => {
      record.currentUrl = String(url ?? '')
    })
    view.webContents.on('did-navigate-in-page', (_event, url) => {
      record.currentUrl = String(url ?? '')
      record.pageRevision = this.computeRevision(record.currentUrl, record.currentTitle)
      this.invalidateSemantics(record)
    })
    view.webContents.on('page-title-updated', (_event, title) => {
      record.currentTitle = String(title ?? '')
    })
    view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame) {
        record.lastBlock = record.lastBlock ?? null
        record.currentUrl = record.currentUrl || String(validatedURL ?? '')
      }
    })
    view.webContents.on('render-process-gone', () => {
      record.destroyed = true
      record.actionAbort?.abort()
      this.invalidateSemantics(record)
    })
    view.webContents.on('destroyed', () => {
      record.destroyed = true
      record.actionAbort?.abort()
      this.invalidateSemantics(record)
    })
    view.webContents.on('did-start-navigation', (details, _url, isInPlace, legacyMainFrame) => {
      const isMainFrame = typeof details.isMainFrame === 'boolean'
        ? details.isMainFrame
        : legacyMainFrame === true
      const sameDocument = typeof details.isSameDocument === 'boolean'
        ? details.isSameDocument
        : isInPlace === true
      if (isMainFrame && !sameDocument) {
        record.pageRevision = null
        this.invalidateSemantics(record)
      }
    })
    view.webContents.on('did-finish-load', () => {
      if (record.destroyed || record.view.webContents.isDestroyed()) return
      try {
        record.currentUrl = record.view.webContents.getURL() || record.currentUrl
        record.currentTitle = record.view.webContents.getTitle() || record.currentTitle
        record.pageRevision = this.computeRevision(record.currentUrl, record.currentTitle)
        record.semanticRefs.clear()
        record.semanticRevision = null
        this.syncLeaseViews(record)
      } catch {
        // The navigation activity's own receipt checks whether state is usable.
      }
    })
    context.tabIds.add(tabId)
    this.tabs.set(tabId, record)
    return record
  }

  private notePolicyBlock(grant: GrantRecord, block: BrowserPolicyBlock): void {
    const context = this.contexts.get(grant.sessionId)
    if (context) {
      for (const tabId of context.tabIds) {
        const tab = this.tabs.get(tabId)
        if (tab) tab.lastBlock = block
      }
    }
    this.audit({
      type: 'policy.blocked',
      grantId: grant.id,
      sessionId: grant.sessionId,
      taskId: grant.taskId,
      runId: grant.runId,
      code: block.code,
      url: block.url,
      reason: block.reason
    })
  }

  private destroyTab(record: BrowserTabRecord, reason: string): void {
    record.actionAbort?.abort()
    this.cancelInFlightNavigation(record, reason)
    this.invalidateSemantics(record)
    const semanticHostWindow = record.semanticHostWindow
    record.semanticHostWindow = null
    try {
      record.cdpLease?.release()
    } catch {
      // ignore
    }
    record.cdpLease = null
    this.tabs.delete(record.tabId)
    const context = this.contexts.get(record.contextId)
    context?.tabIds.delete(record.tabId)
    if (context && !context.destroyed) context.lastActivityAt = this.now()
    for (const leaseId of record.activeLeases) {
      const leaseRecord = this.leases.get(leaseId)
      if (leaseRecord && leaseRecord.lease.state === 'active') {
        leaseRecord.lease.state = 'released'
        leaseRecord.releasedAt = iso(this.now())
        leaseRecord.releaseReason = reason
      }
    }
    record.activeLeases.clear()
    if (record.destroyed) {
      try {
        if (semanticHostWindow && !semanticHostWindow.isDestroyed()) semanticHostWindow.close()
      } catch {
        // ignore
      }
      return
    }
    record.destroyed = true
    try {
      record.uninstallWcPolicy()
    } catch {
      // ignore
    }
    try {
      if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
    } catch {
      // ignore
    }
    try {
      if (semanticHostWindow && !semanticHostWindow.isDestroyed()) semanticHostWindow.close()
    } catch {
      // ignore
    }
    this.audit({ type: 'lease.released', sessionId: record.contextId, reason, code: 'TAB_CLOSED' })
  }

  private destroyContext(context: BrowserContextRecord, reason: string): void {
    if (context.destroyed) return
    context.destroyed = true
    for (const tabId of [...context.tabIds]) {
      const tab = this.tabs.get(tabId)
      if (tab) this.destroyTab(tab, reason)
    }
    try {
      context.policy.uninstall()
    } catch {
      // ignore
    }
    try {
      const perhapsPromise = (context.session as unknown as { clearStorageData?: () => Promise<void> }).clearStorageData?.()
      if (perhapsPromise && typeof perhapsPromise.catch === 'function') perhapsPromise.catch(() => undefined)
    } catch {
      // ignore
    }
    this.contexts.delete(context.contextId)
    this.audit({ type: 'lease.released', sessionId: context.contextId, reason, code: 'CONTEXT_CLOSED' })
  }

  // -----------------------------------------------------------------------
  // Navigation & observation
  // -----------------------------------------------------------------------

  async navigate(leaseId: string, rawUrl: string): Promise<NavigationReceipt> {
    const active = this.requireLease(leaseId)
    return this.withActionLock(active.session, () => this.navigateUnlocked(leaseId, rawUrl))
  }

  private async navigateUnlocked(leaseId: string, rawUrl: string): Promise<NavigationReceipt> {
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'navigate')
    const controlEpoch = record.controlEpoch
    const requestId = this.id('bnav')
    const requestedUrl = String(rawUrl ?? '')
    const capturedAt = iso(this.now())

    const blocked = (code: string, reason: string): NavigationReceipt => {
      const receipt: NavigationReceipt = {
        requestId,
        sessionId: record.sessionId,
        contextId: record.contextId,
        tabId: record.tabId,
        workerId: record.workerId,
        ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
        controlEpoch: record.controlEpoch,
        leaseId,
        status: 'blocked',
        requestedUrl,
        capturedAt,
        errorCode: code,
        reason
      }
      record.lastNavigation = receipt
      this.audit({
        type: 'navigation', grantId: grant.id, leaseId, sessionId: record.sessionId,
        taskId: grant.taskId, runId: grant.runId, status: 'blocked', code, url: requestedUrl, reason
      })
      return receipt
    }

    const decision = checkResearchRequestUrl(requestedUrl, {
      allowedOrigins: grant.allowedOrigins,
      isMainFrame: true,
      allowPrivateOrigins: this.allowPrivateOrigins
    })
    if (!decision.allowed) return blocked(decision.code, decision.reason)
    const normalized = normalizeBrowserUrl(requestedUrl)
    if (!normalized.ok) return blocked(normalized.errorCode, normalized.reason)

    if (record.inFlight) {
      const receipt = blocked('NAVIGATION_IN_FLIGHT', '该用户会话已有正在进行的导航，请等待其回执后再发起下一次导航')
      record.lastNavigation = receipt
      return receipt
    }

    record.lastBlock = null
    // Any navigation attempt invalidates the old page revision until load succeeds.
    record.pageRevision = null
    this.invalidateSemantics(record)
    const epochMarker = { requestId, cancelReason: null as string | null }
    record.inFlight = epochMarker
    const wc = record.view.webContents
    const startedAt = this.now()
    let timeoutHandle: NodeJS.Timeout | undefined

    try {
      const result = await new Promise<{
        status: 'loaded' | 'failed' | 'cancelled' | 'blocked'
        errorCode?: string
        reason?: string
      }>((resolve) => {
        let settled = false
        const finish = (value: {
          status: 'loaded' | 'failed' | 'cancelled' | 'blocked'
          errorCode?: string
          reason?: string
        }): void => {
          if (settled) return
          settled = true
          if (timeoutHandle) clearTimeout(timeoutHandle)
          resolve(value)
        }

        timeoutHandle = setTimeout(() => {
          epochMarker.cancelReason = epochMarker.cancelReason ?? 'navigation_timeout'
          try {
            wc.stop()
          } catch {
            // ignore
          }
          finish({
            status: 'failed',
            errorCode: 'NAVIGATION_TIMEOUT',
            reason: `页面在 ${this.navigationTimeoutMs}ms 内未完成加载，已停止；可重试已授权来源或转人工`
          })
        }, this.navigationTimeoutMs)

        let loadPromise: Promise<void>
        try {
          loadPromise = Promise.resolve(wc.loadURL(normalized.url)) as Promise<void>
        } catch (error) {
          finish({ status: 'failed', errorCode: errorCodeFrom(error), reason: String((error as Error)?.message ?? error) })
          return
        }
        loadPromise.then(
          () => {
            const blockedEvent = record.lastBlock
            if (blockedEvent && Date.parse(blockedEvent.at) >= startedAt) {
              finish({ status: 'blocked', errorCode: blockedEvent.code, reason: blockedEvent.reason })
              return
            }
            const finalUrl = wc.getURL() || normalized.url
            const finalCheck = checkResearchRequestUrl(finalUrl, {
              allowedOrigins: grant.allowedOrigins,
              isMainFrame: true,
              allowPrivateOrigins: this.allowPrivateOrigins
            })
            if (!finalCheck.allowed) {
              finish({ status: 'blocked', errorCode: finalCheck.code, reason: finalCheck.reason })
              return
            }
            finish({ status: 'loaded' })
          },
          (error) => {
            const code = errorCodeFrom(error)
            const blockedEvent = record.lastBlock
            if (blockedEvent && Date.parse(blockedEvent.at) >= startedAt) {
              finish({ status: 'blocked', errorCode: blockedEvent.code, reason: blockedEvent.reason })
              return
            }
            if (epochMarker.cancelReason === 'navigation_timeout') return
            if (epochMarker.cancelReason || code === 'ERR_ABORTED' || code.includes('ABORTED')) {
              finish({
                status: 'cancelled',
                errorCode: code || 'NAVIGATION_CANCELLED',
                reason: epochMarker.cancelReason
                  ? `导航被取消（${epochMarker.cancelReason}）`
                  : '导航被中断或取消，未确认加载成功'
              })
              return
            }
            finish({
              status: 'failed',
              errorCode: code,
              reason: `页面加载失败：${error instanceof Error ? error.message : String(error)}`
            })
          }
        )
      })

      // release/revoke cancels the in-flight navigation and bumps controlEpoch;
      // never let the old holder publish state or a success receipt after that.
      this.assertLeaseStillActive(leaseId, record, controlEpoch)
      const nowMs = this.now()
      const receipt: NavigationReceipt = {
        requestId,
        sessionId: record.sessionId,
        contextId: record.contextId,
        tabId: record.tabId,
        workerId: record.workerId,
        ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
        controlEpoch: record.controlEpoch,
        leaseId,
        status: result.status,
        requestedUrl,
        capturedAt: iso(nowMs),
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.reason ? { reason: result.reason } : {})
      }
      if (result.status === 'loaded') {
        try {
          const finalUrl = wc.getURL() || normalized.url
          const title = typeof wc.getTitle === 'function' ? wc.getTitle() : ''
          record.currentUrl = finalUrl
          record.currentTitle = title
          record.pageRevision = this.computeRevision(finalUrl, title)
          receipt.finalUrl = finalUrl
          receipt.pageRevision = record.pageRevision
        } catch {
          receipt.status = 'failed'
          receipt.errorCode = 'PAGE_STATE_UNAVAILABLE'
          receipt.reason = '页面已返回但无法读取最终 URL，不能确认加载成功'
        }
      }
      record.lastNavigation = receipt
      this.audit({
        type: 'navigation',
        grantId: grant.id,
        leaseId,
        sessionId: record.sessionId,
        taskId: grant.taskId,
        runId: grant.runId,
        status: receipt.status,
        code: receipt.errorCode,
        url: receipt.finalUrl ?? requestedUrl,
        pageRevision: receipt.pageRevision
      })
      return receipt
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      record.inFlight = null
      leaseRecord.lease.pageRevision = record.pageRevision
      leaseRecord.lease.url = record.currentUrl || null
    }
  }

  async snapshot(
    leaseId: string,
    options: { offset?: number; maxChars?: number; expectedRevision?: string } = {}
  ): Promise<BrowserSnapshot> {
    const active = this.requireLease(leaseId)
    return this.withActionLock(active.session, () => this.snapshotUnlocked(leaseId, options))
  }

  private async snapshotUnlocked(
    leaseId: string,
    options: { offset?: number; maxChars?: number; expectedRevision?: string } = {}
  ): Promise<BrowserSnapshot> {
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'observe')
    const controlEpoch = record.controlEpoch
    if (!record.pageRevision) {
      throw new BrowserHarnessError(
        'BROWSER_NO_PAGE',
        '当前会话尚未成功加载页面，无内容可观察',
        '先调用 browser_navigate 并确认回执为 loaded 再调用 browser_snapshot'
      )
    }
    if (options.expectedRevision && options.expectedRevision !== record.pageRevision) {
      throw new BrowserHarnessError(
        'BROWSER_STALE_REVISION',
        '页面已变化，expectedRevision 与当前页面 revision 不一致',
        '重新调用 browser_snapshot 获取最新 pageRevision 后再引用'
      )
    }
    const before = record.pageRevision
    let raw: unknown
    try {
      raw = await record.view.webContents.executeJavaScript(SNAPSHOT_SCRIPT, false)
    } catch (error) {
      throw new BrowserHarnessError(
        'BROWSER_SNAPSHOT_FAILED',
        `读取页面文本失败：${error instanceof Error ? error.message : String(error)}`,
        '页面可能已跳转或不支持脚本读取；重新导航到已授权来源后重试'
      )
    }
    this.assertLeaseStillActive(leaseId, record, controlEpoch)
    if (record.pageRevision !== before) {
      throw new BrowserHarnessError(
        'BROWSER_STALE_REVISION',
        '观察期间页面发生变化，本次快照作废',
        '重新调用 browser_snapshot 获取最新 pageRevision'
      )
    }
    const extracted = normalizeExtractedDom(raw)
    let semantic: BrowserSemanticSnapshot | undefined
    let semanticError: string | undefined
    this.invalidateSemantics(record)
    try {
      if (!record.cdpLease) {
        record.cdpLease = acquireElectronDebugger(record.view.webContents)
      }
      const view = createZCodeControlledView(record.view.webContents, record.cdpLease)
      const captured = await captureSemanticSnapshot(view)
      this.assertLeaseStillActive(leaseId, record, controlEpoch)
      if (record.destroyed || record.pageRevision !== before) {
        throw new BrowserHarnessError(
          'BROWSER_STALE_REVISION',
          '观察期间页面已导航或关闭，本次快照作废',
          '等待页面稳定后重新调用 browser_snapshot'
        )
      }
      const elements = this.recordBoundElements(record, captured.elements, before)
      semantic = {
        contextId: record.contextId,
        tabId: record.tabId,
        workerId: record.workerId,
        ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
        controlEpoch,
        pageRevision: before,
        url: extracted.url || record.currentUrl,
        title: extracted.title || record.currentTitle,
        ariaTree: captured.ariaTree,
        elements,
        truncated: captured.truncated,
        iframesOmitted: captured.iframesOmitted,
        source: 'zcode_playwright_aria'
      }
    } catch (error) {
      this.invalidateSemantics(record)
      if (error instanceof BrowserHarnessError &&
          (error.code === 'BROWSER_STALE_REVISION' ||
           error.code === 'BROWSER_LEASE_RELEASED' ||
           error.code === 'BROWSER_LEASE_EXPIRED' ||
           error.code === 'BROWSER_LEASE_NOT_FOUND' ||
           error.code === 'BROWSER_GRANT_REVOKED' ||
           error.code === 'BROWSER_SESSION_CLOSED')) throw error
      if (record.destroyed || record.pageRevision !== before) {
        throw new BrowserHarnessError(
          'BROWSER_STALE_REVISION',
          '观察期间页面已导航或关闭，本次快照作废',
          '等待页面稳定后重新调用 browser_snapshot'
        )
      }
      semanticError = 'BROWSER_SEMANTIC_SNAPSHOT_FAILED'
      try {
        record.cdpLease?.release()
      } catch {
        // ignore
      }
      record.cdpLease = null
    }
    const offset = Math.max(0, Math.floor(Number(options.offset ?? 0)) || 0)
    const requestedMax = Math.floor(Number(options.maxChars ?? DEFAULT_SNAPSHOT_CHARS)) || DEFAULT_SNAPSHOT_CHARS
    const maxChars = Math.max(1, Math.min(requestedMax, MAX_SNAPSHOT_CHARS))
    const allText = extracted.text
    const slice = offset >= allText.length ? '' : allText.slice(offset, offset + maxChars)
    const nextOffset = offset + slice.length < allText.length ? offset + slice.length : null
    const snapshot: BrowserSnapshot = {
      leaseId,
      sessionId: record.sessionId,
      contextId: record.contextId,
      tabId: record.tabId,
      workerId: record.workerId,
      ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
      controlEpoch: record.controlEpoch,
      pageRevision: before,
      url: extracted.url || record.currentUrl,
      title: extracted.title || record.currentTitle,
      capturedAt: iso(this.now()),
      text: slice,
      offset,
      totalChars: allText.length,
      nextOffset,
      truncated: extracted.textTruncated || nextOffset !== null,
      links: extracted.links,
      headings: extracted.headings,
      source: 'host_dom',
      ...(offset === 0 && extracted.mainText ? { mainText: extracted.mainText.slice(0, maxChars), mainTextTruncated: extracted.mainTextTruncated || extracted.mainText.length > maxChars } : {}),
      ...(semantic ? { semantic } : {}),
      ...(semanticError ? { semanticError } : {})
    }
    this.audit({
      type: 'snapshot',
      grantId: grant.id,
      leaseId,
      sessionId: record.sessionId,
      taskId: grant.taskId,
      runId: grant.runId,
      url: snapshot.url,
      pageRevision: before,
      reason: `offset=${offset} chars=${slice.length}/${allText.length} semantic=${semantic ? 'ok' : semanticError ?? 'skipped'}`
    })
    return snapshot
  }

  /** Serialize model-driven actions on one browser session. */
  private async withActionLock<T>(record: BrowserTabRecord, run: () => Promise<T>): Promise<T> {
    const previous = record.actionTail
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    record.actionTail = current
    await previous
    try {
      return await run()
    } finally {
      release()
    }
  }

  /**
   * A control transfer must not let an old Worker's in-flight navigation finish
   * into the new holder's page. Stop it and make its pending receipt fail the
   * post-await Lease check.
   */
  private cancelInFlightNavigation(record: BrowserTabRecord, reason: string): void {
    if (!record.inFlight) return
    record.inFlight.cancelReason = record.inFlight.cancelReason ?? reason
    try {
      if (!record.view.webContents.isDestroyed()) record.view.webContents.stop()
    } catch {
      // The WebContents may be tearing down already.
    }
  }

  /** Re-check the exact Lease epoch after an await before publishing any state. */
  private assertLeaseStillActive(
    leaseId: string,
    record: BrowserTabRecord,
    expectedControlEpoch: number
  ): void {
    this.requireLease(leaseId)
    if (record.destroyed || record.controlEpoch !== expectedControlEpoch) {
      throw new BrowserHarnessError(
        'BROWSER_LEASE_RELEASED',
        '该浏览器 Lease 在操作期间已释放或被接管，本次操作作废',
        '重新通过 browser_open 或 browser_attach 获取 Lease，并重新观察页面'
      )
    }
  }

  private sweepIdleTabs(): void {
    const cutoff = this.now() - this.idleTabTtlMs
    for (const tab of [...this.tabs.values()]) {
      if (tab.destroyed) continue
      const leased = [...tab.activeLeases].some((id) => this.leases.get(id)?.lease.state === 'active')
      if (leased) {
        tab.lastLeaseReleasedAt = null
        continue
      }
      if (tab.lastLeaseReleasedAt !== null && tab.lastLeaseReleasedAt <= cutoff) {
        this.destroyTab(tab, 'tab_idle_timeout')
      }
    }
  }

  private sweepExpiredContexts(): void {
    const cutoff = this.now() - this.idleContextTtlMs
    for (const context of [...this.contexts.values()]) {
      if (context.destroyed) continue
      const leased = [...context.tabIds].some((tabId) => {
        const tab = this.tabs.get(tabId)
        return tab !== undefined &&
          [...tab.activeLeases].some((leaseId) => this.leases.get(leaseId)?.lease.state === 'active')
      })
      if (leased) continue
      if (context.lastActivityAt <= cutoff) this.destroyContext(context, 'context_idle_timeout')
    }
  }

  private invalidateSemantics(record: BrowserTabRecord): void {
    record.semanticRefs.clear()
    record.semanticRevision = null
  }

  private ensureSemanticHostWindow(record: BrowserTabRecord): boolean {
    if (record.semanticHostWindow && !record.semanticHostWindow.isDestroyed()) return true
    record.semanticHostWindow = null
    if (!this.createSemanticHostWindow) return false
    let host: BrowserWindow | null = null
    try {
      host = this.createSemanticHostWindow()
      host.contentView.addChildView(record.view)
      record.view.setBounds({
        x: 0,
        y: 0,
        width: SEMANTIC_VIEWPORT.width,
        height: SEMANTIC_VIEWPORT.height
      })
      record.semanticHostWindow = host
      if (!host.isVisible()) {
        // Chromium only delivers CDP pointer input to a visible, composited
        // renderer. The factory makes the window transparent, unfocusable and
        // absent from the taskbar; showInactive does not steal user focus.
        host.showInactive()
      }
      try {
        record.view.webContents.focus()
      } catch {
        // Focus is best-effort; CDP input still targets the specific view.
      }
      return true
    } catch {
      try {
        if (host && !host.isDestroyed()) host.close()
      } catch {
        // ignore
      }
      throw new BrowserHarnessError(
        'BROWSER_SEMANTIC_HOST_UNAVAILABLE',
        '无法创建隔离的隐藏浏览器宿主窗口，语义观察/动作保持关闭',
        '让任务转人工，或在可用的桌面环境重试'
      )
    }
  }

  private syncLeaseViews(record: BrowserTabRecord): void {
    for (const leaseId of record.activeLeases) {
      const recordLease = this.leases.get(leaseId)
      if (!recordLease) continue
      recordLease.lease.pageRevision = record.pageRevision
      recordLease.lease.url = record.currentUrl || null
    }
  }

  private actionEvidenceDir(sessionId: string): string {
    return join(this.dataDir, 'browser-evidence', sessionId, 'actions')
  }

  private writeActionReceipt(
    record: BrowserTabRecord,
    receipt: MutableActionReceipt,
    mode: 'intent' | 'final' = 'final'
  ): void {
    const dir = this.actionEvidenceDir(record.sessionId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, `${receipt.operationId}.json`)
    const body = JSON.stringify(receipt, null, 2)
    if (mode === 'intent') {
      writeFileSync(target, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return
    }
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, target)
  }

  private finishAction(
    record: BrowserTabRecord,
    receipt: MutableActionReceipt,
    status: BrowserActionStatus,
    fields: { errorCode?: string; reason?: string } = {}
  ): MutableActionReceipt {
    receipt.status = status
    receipt.capturedAt = iso(this.now())
    if (fields.errorCode) receipt.errorCode = fields.errorCode
    if (fields.reason) receipt.reason = fields.reason.slice(0, MAX_ACTION_REASON_CHARS)
    try {
      this.writeActionReceipt(record, receipt, 'final')
    } catch {
      // The pre-dispatch journal is already on disk. Never turn an action that
      // may have been applied into a thrown failure that invites a blind retry.
    }
    return receipt
  }

  private recordBoundElements(
    record: BrowserTabRecord,
    elements: SemanticElementDraft[],
    revision: string
  ): Array<{ ref: string; role: string; name: string }> {
    record.semanticRefs.clear()
    record.semanticRevision = revision
    return elements.map((element) => {
      const ref = this.id('bref')
      record.semanticRefs.set(ref, {
        internalRef: element.internalRef,
        role: element.role,
        name: element.name,
        revision,
        used: false
      })
      return { ref, role: element.role, name: element.name }
    })
  }

  async click(
    leaseId: string,
    ref: string,
    expectedRevision: string
  ): Promise<BrowserActionResultReceipt> {
    return this.performAction({ kind: 'click', leaseId, ref, expectedRevision })
  }

  async fill(
    leaseId: string,
    ref: string,
    value: string,
    expectedRevision: string
  ): Promise<BrowserActionResultReceipt> {
    return this.performAction({ kind: 'fill', leaseId, ref, value, expectedRevision })
  }

  async wait(
    leaseId: string,
    ref: string,
    condition: 'visible' | 'hidden',
    timeoutMs: number,
    expectedRevision?: string
  ): Promise<BrowserActionResultReceipt> {
    return this.performAction({
      kind: 'wait',
      leaseId,
      ref,
      condition,
      timeoutMs,
      ...(expectedRevision ? { expectedRevision } : {})
    })
  }

  private async performAction(input: {
    kind: BrowserActionKind
    leaseId: string
    ref: string
    expectedRevision?: string
    value?: string
    condition?: 'visible' | 'hidden'
    timeoutMs?: number
  }): Promise<BrowserActionResultReceipt> {
    const initial = this.requireLease(input.leaseId)
    const initialGrant = this.grants.get(initial.record.lease.grantId)!
    this.assertCapability(initialGrant, input.kind)

    return this.withActionLock(initial.session, async () => {
      const { record: leaseRecord, session: record } = this.requireLease(input.leaseId)
      const grant = this.grants.get(leaseRecord.lease.grantId)!
      this.assertCapability(grant, input.kind)
      const controlEpoch = record.controlEpoch
      if (!record.pageRevision) {
        throw new BrowserHarnessError(
          'BROWSER_NO_PAGE',
          '当前会话没有可操作的已加载页面',
          '先通过 browser_navigate 获取 loaded 回执，再调用 browser_snapshot'
        )
      }
      if (input.kind !== 'wait' && !input.expectedRevision) {
        throw new BrowserHarnessError('BROWSER_STALE_REVISION', '该动作必须携带最新快照的 expectedRevision')
      }
      if (input.expectedRevision && input.expectedRevision !== record.pageRevision) {
        throw new BrowserHarnessError(
          'BROWSER_STALE_REVISION',
          '页面已变化，expectedRevision 与当前 pageRevision 不一致',
          '重新调用 browser_snapshot，使用新 revision 和新 ref；不要重放旧动作'
        )
      }
      if (record.semanticRevision !== record.pageRevision) {
        throw new BrowserHarnessError(
          'BROWSER_SEMANTIC_SNAPSHOT_REQUIRED',
          '缺少与当前页面 revision 绑定的语义快照',
          '先成功调用支持语义快照的 browser_snapshot，再使用其中的 ref'
        )
      }
      const binding = record.semanticRefs.get(input.ref)
      if (!binding || binding.revision !== record.pageRevision) {
        throw new BrowserHarnessError(
          'BROWSER_STALE_REF',
          '引用的元素不属于当前有效语义快照',
          '重新调用 browser_snapshot 获取新的 ref'
        )
      }
      if (binding.used) {
        throw new BrowserHarnessError(
          'BROWSER_REF_USED',
          '该元素引用已经被使用；一个 ref 只能触发一次动作',
          '重新调用 browser_snapshot 后再选择动作'
        )
      }

      if (!record.cdpLease) {
        try {
          record.cdpLease = acquireElectronDebugger(record.view.webContents)
        } catch (error) {
          throw new BrowserHarnessError(
            'BROWSER_SEMANTIC_UNAVAILABLE',
            '无法连接 Electron 的 CDP debugger，拒绝执行未经验证的浏览器动作',
            '让任务转人工或在可用的受控桌面环境重试'
          )
        }
      }
      if (input.kind === 'click' && !this.ensureSemanticHostWindow(record)) {
        throw new BrowserHarnessError(
          'BROWSER_SEMANTIC_HOST_UNAVAILABLE',
          '当前宿主没有可用的隔离浏览器窗口，拒绝执行受控交互',
          '仅宿主装配隐藏窗口后才能使用语义交互；普通匿名研究仍保持只读'
        )
      }

      const beforeUrl = record.currentUrl || record.view.webContents.getURL()
      const beforeRevision = record.pageRevision
      const operationId = this.id('bact')
      const receipt: MutableActionReceipt = {
        operationId,
        kind: input.kind,
        grantId: grant.id,
        leaseId: input.leaseId,
        sessionId: record.sessionId,
        contextId: record.contextId,
        tabId: record.tabId,
        workerId: record.workerId,
        ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
        controlEpoch,
        projectId: grant.projectId,
        taskId: grant.taskId,
        runId: grant.runId,
        targetRef: input.ref,
        beforeUrl,
        afterUrl: null,
        beforeRevision,
        afterRevision: null,
        status: 'unknown',
        capturedAt: iso(this.now()),
        evidenceRefs: [operationId]
      }
      // Write the uncertain state before dispatch. A crash leaves an explicit
      // unknown receipt instead of silently losing the action.
      this.writeActionReceipt(record, receipt, 'intent')

      binding.used = true
      const controller = new AbortController()
      record.actionAbort = controller
      const selector = `aria-ref=${binding.internalRef}`
      const action: BrowserPlaywrightLocatorAction = input.kind === 'click'
        ? { name: 'locator', operation: 'click', selector }
        : input.kind === 'fill'
          ? { name: 'locator', operation: 'fill', selector, value: input.value ?? '', replace: true }
          : {
              name: 'locator',
              operation: 'waitFor',
              selector,
              state: input.condition ?? 'visible'
            }
      const timeoutMs = input.kind === 'wait'
        ? Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(input.timeoutMs ?? 3_000)))
        : DEFAULT_ACTION_TIMEOUT_MS
      const view = createZCodeControlledView(record.view.webContents, record.cdpLease)

      try {
        let result
        try {
          result = await executeSemanticLocatorAction(view, action, timeoutMs, controller.signal)
        } catch {
          const finalReceipt = this.finishAction(record, receipt, 'unknown', {
            errorCode: 'BROWSER_ACTION_OUTCOME_UNKNOWN',
            // Never echo page exception text: a page handler for a filled field
            // could include the secret input in its thrown message.
            reason: input.kind === 'fill'
              ? '填写动作异常，结果未知；回执不记录输入内容'
              : '浏览器动作异常，结果未知'
          })
          this.auditAction(finalReceipt, record)
          return finalReceipt
        }

        if (result.kind === 'cancelled') {
          const finalReceipt = this.finishAction(record, receipt, 'blocked', {
            errorCode: 'BROWSER_ACTION_CANCELLED',
            reason: '浏览器动作在执行前或执行过程中被取消'
          })
          this.auditAction(finalReceipt, record)
          return finalReceipt
        }
        if (result.kind === 'timeout') {
          const finalReceipt = this.finishAction(record, receipt, 'failed', {
            errorCode: 'BROWSER_ACTION_TIMEOUT',
            reason: result.reason
          })
          this.auditAction(finalReceipt, record)
          return finalReceipt
        }

        await new Promise((resolve) => setTimeout(resolve, ACTION_SETTLE_MS))
        this.assertLeaseStillActive(input.leaseId, record, controlEpoch)
        if (record.destroyed) {
          const finalReceipt = this.finishAction(record, receipt, 'unknown', {
            errorCode: 'BROWSER_SESSION_CLOSED',
            reason: '动作派发后浏览器会话关闭，无法确认动作结果'
          })
          this.auditAction(finalReceipt, record)
          return finalReceipt
        }
        // If the action began a document navigation, wait briefly for its
        // did-finish-load revision instead of reporting the old page revision.
        const deadline = Date.now() + ACTION_NAVIGATION_WAIT_MS
        while (!record.pageRevision && !record.destroyed && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        this.assertLeaseStillActive(input.leaseId, record, controlEpoch)
        const wc = record.view.webContents
        if (!record.destroyed && !wc.isDestroyed()) {
          try {
            record.currentUrl = wc.getURL() || record.currentUrl
            record.currentTitle = wc.getTitle() || record.currentTitle
          } catch {
            // The revision remains whatever the navigation events last set.
          }
        }
        if (record.pageRevision) {
          // A successful model action advances the host epoch. Even when the
          // URL did not change (React re-render, form fill), old refs are dead.
          if (record.pageRevision === beforeRevision) {
            record.pageRevision = this.computeRevision(record.currentUrl, record.currentTitle)
          }
          this.invalidateSemantics(record)
          this.syncLeaseViews(record)
        }
        receipt.afterUrl = record.currentUrl || null
        receipt.afterRevision = record.pageRevision
        const finalReceipt = this.finishAction(record, receipt, 'applied')
        this.auditAction(finalReceipt, record)
        return finalReceipt
      } finally {
        if (record.actionAbort === controller) record.actionAbort = null
      }
    })
  }

  private auditAction(receipt: MutableActionReceipt, record: BrowserTabRecord): void {
    this.audit({
      type: 'action',
      operationId: receipt.operationId,
      action: receipt.kind,
      grantId: receipt.grantId,
      leaseId: receipt.leaseId,
      sessionId: receipt.sessionId,
      taskId: receipt.taskId,
      runId: receipt.runId,
      url: receipt.afterUrl ?? receipt.beforeUrl,
      status: receipt.status,
      code: receipt.errorCode,
      pageRevision: receipt.afterRevision ?? receipt.beforeRevision,
      reason: receipt.reason
    })
    void record
  }

  async screenshot(leaseId: string, expectedRevision?: string): Promise<BrowserScreenshotReceipt> {
    const active = this.requireLease(leaseId)
    return this.withActionLock(active.session, () => this.screenshotUnlocked(leaseId, expectedRevision))
  }

  private async screenshotUnlocked(leaseId: string, expectedRevision?: string): Promise<BrowserScreenshotReceipt> {
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'screenshot')
    const controlEpoch = record.controlEpoch
    if (!record.pageRevision) {
      throw new BrowserHarnessError(
        'BROWSER_NO_PAGE',
        '当前会话尚未成功加载页面，无截图可采',
        '先调用 browser_navigate 并确认回执为 loaded 再调用 browser_screenshot'
      )
    }
    if (expectedRevision && expectedRevision !== record.pageRevision) {
      throw new BrowserHarnessError(
        'BROWSER_STALE_REVISION',
        '页面已变化，expectedRevision 与当前页面 revision 不一致',
        '重新调用 browser_snapshot 获取最新 pageRevision 后再截图'
      )
    }
    const pageRevision = record.pageRevision
    const image = await record.view.webContents.capturePage()
    this.assertLeaseStillActive(leaseId, record, controlEpoch)
    const png = image.toPNG()
    const size = typeof image.getSize === 'function' ? image.getSize() : { width: 0, height: 0 }
    if (png.length === 0 || !Number.isFinite(size.width) || !Number.isFinite(size.height) ||
      size.width <= 0 || size.height <= 0) {
      throw new BrowserHarnessError(
        'BROWSER_SCREENSHOT_EMPTY',
        '浏览器截图为空或尺寸无效，未生成证据回执',
        '检查桌面渲染状态后重试截图；不要将空文件当作页面证据'
      )
    }
    const screenshotId = this.id('bshot')
    const capturedAt = iso(this.now())
    const dir = join(this.dataDir, 'browser-evidence', record.sessionId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const filePath = join(dir, `${screenshotId}.png`)
    writeFileSync(filePath, png, { flag: 'wx', mode: 0o600 })
    const receipt: BrowserScreenshotReceipt = {
      screenshotId,
      leaseId,
      sessionId: record.sessionId,
      contextId: record.contextId,
      tabId: record.tabId,
      workerId: record.workerId,
      ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
      controlEpoch,
      pageRevision,
      url: record.currentUrl,
      capturedAt,
      path: filePath,
      sha256: sha256(png),
      width: size.width,
      height: size.height,
      bytes: png.length,
      source: 'host_capture'
    }
    this.audit({
      type: 'screenshot',
      grantId: grant.id,
      leaseId,
      sessionId: record.sessionId,
      taskId: grant.taskId,
      runId: grant.runId,
      url: receipt.url,
      pageRevision,
      sha256: receipt.sha256,
      reason: screenshotId
    })
    return receipt
  }

  async close(leaseId: string, reason = 'closed_by_agent'): Promise<BrowserCloseReceipt> {
    const record = this.leases.get(leaseId)
    if (!record) {
      return {
        leaseId,
        sessionId: '',
        released: false,
        alreadyReleased: true,
        releasedAt: iso(this.now()),
        reason: 'lease_not_found'
      }
    }
    if (record.lease.state !== 'active') {
      return {
        leaseId,
        sessionId: record.lease.sessionId,
        released: false,
        alreadyReleased: true,
        releasedAt: record.releasedAt ?? iso(this.now()),
        reason: record.releaseReason
      }
    }
    record.lease.state = 'released'
    record.releasedAt = iso(this.now())
    record.releaseReason = reason
    const tab = this.tabs.get(record.lease.tabId)
    if (tab) this.destroyTab(tab, reason)
    this.audit({
      type: 'lease.released',
      grantId: record.lease.grantId,
      leaseId,
      sessionId: record.lease.sessionId,
      taskId: record.lease.taskId,
      runId: record.lease.runId,
      reason
    })
    return {
      leaseId,
      sessionId: record.lease.sessionId,
      released: true,
      alreadyReleased: false,
      releasedAt: record.releasedAt,
      reason
    }
  }

  cancelNavigation(leaseId: string, reason = 'cancelled'): boolean {
    const record = this.leases.get(leaseId)
    if (!record || record.lease.state !== 'active') return false
    const session = this.tabs.get(record.lease.tabId)
    if (!session || !session.inFlight) return false
    session.inFlight.cancelReason = reason
    try {
      if (!session.view.webContents.isDestroyed()) session.view.webContents.stop()
    } catch {
      // ignore
    }
    return true
  }

  dispose(): void {
    for (const grant of this.grants.values()) {
      if (!grant.revokedAt) {
        grant.revokedAt = iso(this.now())
        grant.revokedReason = 'app_shutdown'
      }
    }
    for (const context of [...this.contexts.values()]) this.destroyContext(context, 'app_shutdown')
    for (const record of this.leases.values()) {
      if (record.lease.state === 'active') record.lease.state = 'released'
    }
    this.tabs.clear()
    this.contexts.clear()
  }

  // -----------------------------------------------------------------------
  // Tool envelope helpers (used by the Utility -> Main RPC bridge)
  // -----------------------------------------------------------------------

  async executeTool(tool: BrowserToolName, args: Record<string, unknown>): Promise<BrowserToolEnvelope> {
    try {
      switch (tool) {
        case 'browser_open': {
          const grantId = String(args.grantId ?? '').trim()
          if (!grantId) throw new BrowserHarnessError('BROWSER_GRANT_REQUIRED', 'browser_open 需要宿主签发的 grantId')
          const lease = await this.open(grantId)
          return { ok: true, result: { lease } }
        }
        case 'browser_navigate': {
          const leaseId = String(args.leaseId ?? '').trim()
          const url = String(args.url ?? '')
          if (!leaseId) throw new BrowserHarnessError('BROWSER_LEASE_NOT_FOUND', 'browser_navigate 需要 leaseId')
          const receipt = await this.navigate(leaseId, url)
          return { ok: true, result: { receipt } }
        }
        case 'browser_snapshot': {
          const leaseId = String(args.leaseId ?? '').trim()
          const snapshot = await this.snapshot(leaseId, {
            offset: typeof args.offset === 'number' ? args.offset : undefined,
            maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined,
            expectedRevision: typeof args.expectedRevision === 'string' ? args.expectedRevision : undefined
          })
          return { ok: true, result: { snapshot } }
        }
        case 'browser_screenshot': {
          const leaseId = String(args.leaseId ?? '').trim()
          const receipt = await this.screenshot(
            leaseId,
            typeof args.expectedRevision === 'string' ? args.expectedRevision : undefined
          )
          return { ok: true, result: { receipt } }
        }
        case 'browser_close': {
          const leaseId = String(args.leaseId ?? '').trim()
          const receipt = await this.close(leaseId, typeof args.reason === 'string' ? args.reason : undefined)
          return { ok: true, result: { receipt } }
        }
        case 'browser_click': {
          const leaseId = String(args.leaseId ?? '').trim()
          const ref = String(args.ref ?? '').trim()
          const expectedRevision = String(args.expectedRevision ?? '').trim()
          if (!leaseId || !ref || !expectedRevision) {
            throw new BrowserHarnessError(
              'BROWSER_ACTION_INVALID_INPUT',
              'browser_click 需要 leaseId、ref 和 expectedRevision'
            )
          }
          const receipt = await this.click(leaseId, ref, expectedRevision)
          return { ok: true, result: { receipt } }
        }
        case 'browser_fill': {
          const leaseId = String(args.leaseId ?? '').trim()
          const ref = String(args.ref ?? '').trim()
          const expectedRevision = String(args.expectedRevision ?? '').trim()
          if (!leaseId || !ref || !expectedRevision || typeof args.value !== 'string') {
            throw new BrowserHarnessError(
              'BROWSER_ACTION_INVALID_INPUT',
              'browser_fill 需要 leaseId、ref、value 和 expectedRevision'
            )
          }
          if (Buffer.byteLength(args.value, 'utf8') > MAX_FILL_VALUE_BYTES) {
            throw new BrowserHarnessError(
              'BROWSER_FILL_VALUE_TOO_LARGE',
              `browser_fill 的 value 超过 ${MAX_FILL_VALUE_BYTES} 字节上限`
            )
          }
          const receipt = await this.fill(leaseId, ref, args.value, expectedRevision)
          return { ok: true, result: { receipt } }
        }
        case 'browser_wait': {
          const leaseId = String(args.leaseId ?? '').trim()
          const ref = String(args.ref ?? '').trim()
          if (!leaseId || !ref) {
            throw new BrowserHarnessError('BROWSER_ACTION_INVALID_INPUT', 'browser_wait 需要 leaseId 和 ref')
          }
          if (args.condition !== 'visible' && args.condition !== 'hidden') {
            throw new BrowserHarnessError(
              'BROWSER_ACTION_INVALID_INPUT',
              'browser_wait 的 condition 只能是 visible 或 hidden'
            )
          }
          const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? args.timeoutMs
            : 3_000
          const receipt = await this.wait(
            leaseId,
            ref,
            args.condition,
            timeoutMs,
            typeof args.expectedRevision === 'string' ? args.expectedRevision : undefined
          )
          return { ok: true, result: { receipt } }
        }
        case 'browser_list_tabs': {
          const grantId = String(args.grantId ?? '').trim()
          if (!grantId) throw new BrowserHarnessError('BROWSER_GRANT_REQUIRED', 'browser_list_tabs 需要宿主签发的 grantId')
          return { ok: true, result: { tabs: this.listTabs(grantId) } }
        }
        case 'browser_attach': {
          const grantId = String(args.grantId ?? '').trim()
          const tabId = String(args.tabId ?? '').trim()
          if (!grantId || !tabId) {
            throw new BrowserHarnessError('BROWSER_ACTION_INVALID_INPUT', 'browser_attach 需要 grantId 和 tabId')
          }
          const lease = await this.attach(grantId, tabId)
          return { ok: true, result: { lease, snapshotRequired: true } }
        }
        case 'browser_release': {
          const leaseId = String(args.leaseId ?? '').trim()
          if (!leaseId) throw new BrowserHarnessError('BROWSER_ACTION_INVALID_INPUT', 'browser_release 需要 leaseId')
          const receipt = this.release(leaseId, typeof args.reason === 'string' ? args.reason : undefined)
          return { ok: true, result: { receipt } }
        }
        default:
          return { ok: false, code: 'BROWSER_TOOL_UNKNOWN', message: `没有该浏览器工具：${String(tool)}` }
      }
    } catch (error) {
      if (error instanceof BrowserHarnessError) {
        return { ok: false, code: error.code, message: error.message, remediation: error.remediation }
      }
      return {
        ok: false,
        code: 'BROWSER_HARNESS_ERROR',
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private expireGrantIfNeeded(grant: GrantRecord): void {
    if (grant.revokedAt) {
      // Revocation already detached this Grant from its Context. Never destroy
      // a Still-active shared Context merely because a revoked Grant is listed.
      return
    }
    if (Date.parse(grant.expiresAt) > this.now()) return
    grant.revokedAt = iso(this.now())
    grant.revokedReason = 'grant_expired'
    for (const record of this.leases.values()) {
      if (record.lease.grantId !== grant.id || record.lease.state !== 'active') continue
      record.lease.state = 'expired'
      record.releasedAt = iso(this.now())
      record.releaseReason = 'grant_expired'
      const tab = this.tabs.get(record.lease.tabId)
      if (tab) {
        tab.activeLeases.delete(record.lease.leaseId)
        if (tab.activeLeases.size === 0) tab.lastLeaseReleasedAt = this.now()
        tab.actionAbort?.abort()
        this.cancelInFlightNavigation(tab, 'grant_expired')
        this.invalidateSemantics(tab)
        tab.controlEpoch += 1
        this.syncLeaseViews(tab)
      }
    }
    const context = this.contexts.get(grant.sessionId)
    if (context) {
      context.grantIds.delete(grant.id)
      if (context.grantIds.size === 0) this.destroyContext(context, 'grant_expired')
      else context.lastActivityAt = this.now()
    }
    this.audit({ type: 'grant.revoked', grantId: grant.id, reason: 'grant_expired' })
  }

  private computeRevision(url: string, title: string): string {
    return sha256(`${url}\n${title}\n${this.now()}\n${Math.random()}`).slice(0, 24)
  }

  private publicGrant(grant: GrantRecord): BrowserGrant {
    return {
      id: grant.id,
      kind: grant.kind,
      projectId: grant.projectId,
      taskId: grant.taskId,
      runId: grant.runId,
      sessionId: grant.sessionId,
      ...(grant.contextScopeId ? { contextScopeId: grant.contextScopeId } : {}),
      ...(grant.workerId ? { workerId: grant.workerId } : {}),
      ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
      ...(grant.contextAllowedOrigins
        ? { contextAllowedOrigins: [...grant.contextAllowedOrigins] }
        : {}),
      ...(grant.accountTrackId ? { accountTrackId: grant.accountTrackId } : {}),
      allowedOrigins: [...grant.allowedOrigins],
      allowedCapabilities: [...grant.allowedCapabilities],
      expiresAt: grant.expiresAt,
      policyVersion: grant.policyVersion
    }
  }

  private audit(event: Omit<BrowserHarnessAuditEvent, 'at'>): void {
    this.auditEvents.push({ at: iso(this.now()), ...event })
    if (this.auditEvents.length > MAX_AUDIT_EVENTS) {
      this.auditEvents.splice(0, this.auditEvents.length - MAX_AUDIT_EVENTS)
    }
  }
}

export { BROWSER_CAPABILITIES }
