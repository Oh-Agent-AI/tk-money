import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { session as electronSession, WebContentsView } from 'electron'
import type { Session } from 'electron'
import {
  BROWSER_CAPABILITIES,
  BROWSER_POLICY_VERSION,
  normalizeAllowedCapabilities,
  normalizeBrowserUrl,
  normalizeResearchOrigins,
  type BrowserCapability,
  type BrowserCloseReceipt,
  type BrowserGrant,
  type BrowserLease,
  type BrowserScreenshotReceipt,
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

const DEFAULT_GRANT_TTL_MS = 30 * 60_000
const MAX_GRANT_TTL_MS = 2 * 60 * 60_000
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000
const DEFAULT_SNAPSHOT_CHARS = 8_000
const MAX_SNAPSHOT_CHARS = 20_000
const MAX_SNAPSHOT_TEXT = 60_000
const MAX_AUDIT_EVENTS = 500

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
    | 'lease.released'
    | 'navigation'
    | 'snapshot'
    | 'screenshot'
    | 'policy.blocked'
  grantId?: string
  leaseId?: string
  sessionId?: string
  taskId?: string
  runId?: string
  url?: string
  status?: string
  code?: string
  pageRevision?: string
  sha256?: string
  reason?: string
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

interface ResearchSessionRecord {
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
    links,
    headings
  }
})()`

interface ExtractedDom {
  title?: unknown
  url?: unknown
  text?: unknown
  textTruncated?: unknown
  links?: unknown
  headings?: unknown
}

function normalizeExtractedDom(raw: unknown): {
  title: string
  url: string
  text: string
  textTruncated: boolean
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

  private readonly grants = new Map<string, GrantRecord>()
  private readonly leases = new Map<string, LeaseRecord>()
  private readonly sessions = new Map<string, ResearchSessionRecord>()
  private readonly auditEvents: BrowserHarnessAuditEvent[] = []

  constructor(options: BrowserHarnessOptions) {
    this.dataDir = options.dataDir
    this.now = options.now ?? (() => Date.now())
    this.id = options.newId ?? defaultId
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? DEFAULT_GRANT_TTL_MS
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    this.policyVersion = options.policyVersion ?? BROWSER_POLICY_VERSION
    this.allowPrivateOrigins = options.allowPrivateOrigins === true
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
    const capabilities = normalizeAllowedCapabilities(request.allowedCapabilities)
    if (capabilities.length === 0) {
      throw new BrowserHarnessError('BROWSER_GRANT_INVALID', 'Grant 未包含任何浏览器能力')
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
    const sessionId = this.id('brs')
    const grant: GrantRecord = {
      id: this.id('bgr'),
      kind: 'research',
      projectId,
      taskId,
      runId,
      sessionId,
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
      }
    }
    const sessionRecord = this.sessions.get(grant.sessionId)
    if (sessionRecord) {
      sessionRecord.inFlight = sessionRecord.inFlight
        ? { ...sessionRecord.inFlight, cancelReason: reason }
        : null
      try {
        if (!sessionRecord.view.webContents.isDestroyed()) sessionRecord.view.webContents.stop()
      } catch {
        // ignore
      }
      this.destroySession(sessionRecord, reason)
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
    const record = this.ensureSession(grant)
    const lease: BrowserLease = {
      leaseId: this.id('ble'),
      grantId: grant.id,
      sessionId: grant.sessionId,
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

  private requireLease(leaseId: string): { record: LeaseRecord; session: ResearchSessionRecord } {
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
    const session = this.sessions.get(record.lease.sessionId)
    if (!session || session.destroyed || session.view.webContents.isDestroyed()) {
      throw new BrowserHarnessError(
        'BROWSER_SESSION_CLOSED',
        '该浏览器会话已关闭，不能继续调用',
        '请在 Grant 有效时重新 browser_open'
      )
    }
    return { record, session }
  }

  private assertCapability(grant: BrowserGrant, capability: BrowserCapability): void {
    if (!grant.allowedCapabilities.includes(capability)) {
      throw new BrowserHarnessError(
        'BROWSER_CAPABILITY_DENIED',
        `该 Grant 未授权浏览器能力：${capability}`,
        '该项目首轮仅开放只读研究能力；不要尝试超出授权的动作'
      )
    }
  }

  private ensureSession(grant: BrowserGrant): ResearchSessionRecord {
    const existing = this.sessions.get(grant.sessionId)
    if (existing && !existing.destroyed && !existing.view.webContents.isDestroyed()) {
      return existing
    }
    const partitionId = `research-${grant.sessionId}`
    const sess = electronSession.fromPartition(partitionId)
    const policy = installBrowserSessionPolicy({
      session: sess,
      kind: 'research',
      allowedOrigins: grant.allowedOrigins,
      allowPrivateOrigins: this.allowPrivateOrigins,
      onBlock: (block) => this.notePolicyBlock(grant, block)
    })
    const view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false
      }
    })
    const uninstallWcPolicy = installWebContentsNavigationPolicy(view.webContents, {
      kind: 'research',
      allowedOrigins: grant.allowedOrigins,
      allowPrivateOrigins: this.allowPrivateOrigins,
      onBlock: (block) => this.notePolicyBlock(grant, block)
    })
    const record: ResearchSessionRecord = {
      sessionId: grant.sessionId,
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
    })
    view.webContents.on('destroyed', () => {
      record.destroyed = true
    })
    this.sessions.set(grant.sessionId, record)
    return record
  }

  private notePolicyBlock(grant: GrantRecord, block: BrowserPolicyBlock): void {
    const record = this.sessions.get(grant.sessionId)
    if (record) record.lastBlock = block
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

  private destroySession(record: ResearchSessionRecord, reason: string): void {
    if (record.destroyed) {
      this.sessions.delete(record.sessionId)
      return
    }
    record.destroyed = true
    this.sessions.delete(record.sessionId)
    try {
      record.uninstallWcPolicy()
    } catch {
      // ignore
    }
    try {
      record.policy.uninstall()
    } catch {
      // ignore
    }
    try {
      if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
    } catch {
      // ignore
    }
    try {
      const perhapsPromise = (record.session as unknown as { clearStorageData?: () => Promise<void> }).clearStorageData?.()
      if (perhapsPromise && typeof perhapsPromise.catch === 'function') perhapsPromise.catch(() => undefined)
    } catch {
      // ignore
    }
    this.audit({ type: 'lease.released', sessionId: record.sessionId, reason, code: 'SESSION_CLOSED' })
  }

  // -----------------------------------------------------------------------
  // Navigation & observation
  // -----------------------------------------------------------------------

  async navigate(leaseId: string, rawUrl: string): Promise<NavigationReceipt> {
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'navigate')
    const requestId = this.id('bnav')
    const requestedUrl = String(rawUrl ?? '')
    const capturedAt = iso(this.now())

    const blocked = (code: string, reason: string): NavigationReceipt => {
      const receipt: NavigationReceipt = {
        requestId,
        sessionId: record.sessionId,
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

      const nowMs = this.now()
      const receipt: NavigationReceipt = {
        requestId,
        sessionId: record.sessionId,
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
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'observe')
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
    if (record.pageRevision !== before) {
      throw new BrowserHarnessError(
        'BROWSER_STALE_REVISION',
        '观察期间页面发生变化，本次快照作废',
        '重新调用 browser_snapshot 获取最新 pageRevision'
      )
    }
    const extracted = normalizeExtractedDom(raw)
    const offset = Math.max(0, Math.floor(Number(options.offset ?? 0)) || 0)
    const requestedMax = Math.floor(Number(options.maxChars ?? DEFAULT_SNAPSHOT_CHARS)) || DEFAULT_SNAPSHOT_CHARS
    const maxChars = Math.max(1, Math.min(requestedMax, MAX_SNAPSHOT_CHARS))
    const allText = extracted.text
    const slice = offset >= allText.length ? '' : allText.slice(offset, offset + maxChars)
    const nextOffset = offset + slice.length < allText.length ? offset + slice.length : null
    const snapshot: BrowserSnapshot = {
      leaseId,
      sessionId: record.sessionId,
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
      source: 'host_dom'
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
      reason: `offset=${offset} chars=${slice.length}/${allText.length}`
    })
    return snapshot
  }

  async screenshot(leaseId: string, expectedRevision?: string): Promise<BrowserScreenshotReceipt> {
    const { record: leaseRecord, session: record } = this.requireLease(leaseId)
    const grant = this.grants.get(leaseRecord.lease.grantId)!
    this.assertCapability(grant, 'screenshot')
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
    const png = image.toPNG()
    const screenshotId = this.id('bshot')
    const capturedAt = iso(this.now())
    const dir = join(this.dataDir, 'browser-evidence', record.sessionId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const filePath = join(dir, `${screenshotId}.png`)
    writeFileSync(filePath, png, { flag: 'wx', mode: 0o600 })
    const size = typeof image.getSize === 'function' ? image.getSize() : { width: 0, height: 0 }
    const receipt: BrowserScreenshotReceipt = {
      screenshotId,
      leaseId,
      sessionId: record.sessionId,
      pageRevision,
      url: record.currentUrl,
      capturedAt,
      path: filePath,
      sha256: sha256(png),
      width: Number(size.width) || 0,
      height: Number(size.height) || 0,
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
    const session = this.sessions.get(record.lease.sessionId)
    if (session) {
      session.activeLeases.delete(leaseId)
      if (session.activeLeases.size === 0) this.destroySession(session, reason)
    }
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
    const session = this.sessions.get(record.lease.sessionId)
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
    for (const session of [...this.sessions.values()]) this.destroySession(session, 'app_shutdown')
    for (const record of this.leases.values()) {
      if (record.lease.state === 'active') record.lease.state = 'released'
    }
    this.sessions.clear()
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
      // Revoked grants are intentionally kept for audit until process shutdown.
      const session = this.sessions.get(grant.sessionId)
      if (session) this.destroySession(session, 'grant_revoked')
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
    }
    const session = this.sessions.get(grant.sessionId)
    if (session) {
      try {
        if (!session.view.webContents.isDestroyed()) session.view.webContents.stop()
      } catch {
        // ignore
      }
      this.destroySession(session, 'grant_expired')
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
