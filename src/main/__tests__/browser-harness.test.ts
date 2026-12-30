import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Electron mock dedicated to the BrowserHarness lifecycle tests.
const mockState = vi.hoisted(() => {
  type Listener = (...args: any[]) => void

  class Emitter {
    readonly listeners = new Map<string, Set<Listener>>()
    on(event: string, listener: Listener): this {
      let set = this.listeners.get(event)
      if (!set) {
        set = new Set()
        this.listeners.set(event, set)
      }
      set.add(listener)
      return this
    }
    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args) => {
        this.removeListener(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    }
    removeListener(event: string, listener: Listener): this {
      this.listeners.get(event)?.delete(listener)
      return this
    }
    emit(event: string, ...args: any[]): boolean {
      const set = this.listeners.get(event)
      if (!set || set.size === 0) return false
      for (const listener of [...set]) listener(...args)
      return true
    }
  }

  class MockSession extends Emitter {
    partitionId: string
    permissionRequestHandler: ((...args: any[]) => void) | null = null
    permissionCheckHandler: ((...args: any[]) => boolean) | null = null
    devicePermissionHandler: (() => boolean) | null = null
    beforeRequestListener: ((details: any, cb: (response: any) => void) => void) | null = null
    clearStorageData = vi.fn(async () => undefined)

    constructor(partitionId: string) {
      super()
      this.partitionId = partitionId
    }
    setPermissionRequestHandler(handler: any): void {
      this.permissionRequestHandler = handler
    }
    setPermissionCheckHandler(handler: any): void {
      this.permissionCheckHandler = handler
    }
    setDevicePermissionHandler(handler: any): void {
      this.devicePermissionHandler = handler
    }
    get webRequest() {
      return {
        onBeforeRequest: (filterOrListener: any, listener?: any) => {
          if (typeof filterOrListener === 'function') this.beforeRequestListener = filterOrListener
          else if (typeof listener === 'function') this.beforeRequestListener = listener
          else this.beforeRequestListener = null
        }
      }
    }
  }

  const sessions = new Map<string, MockSession>()
  function getSession(partitionId: string): MockSession {
    let session = sessions.get(partitionId)
    if (!session) {
      session = new MockSession(partitionId)
      sessions.set(partitionId, session)
    }
    return session
  }

  let loadImpl: ((url: string, wc: MockWC) => Promise<void>) | null = null
  let snapshotPayload: unknown = {
    title: 'Example page',
    url: 'https://example.com/page',
    text: 'alpha beta gamma delta epsilon',
    textTruncated: false,
    links: [{ text: 'Next', href: 'https://example.com/next' }],
    headings: [{ level: 1, text: 'Example' }]
  }

  let capturePayload: { png: Buffer; width: number; height: number } = { png: Buffer.from('fake-png-bytes'), width: 640, height: 480 }
  class MockWC extends Emitter {
    readonly session: MockSession
    url = ''
    title = ''
    destroyed = false
    executeJavaScript = vi.fn(async () => snapshotPayload)
    capturePage = vi.fn(async () => ({
      toPNG: () => capturePayload.png,
      getSize: () => ({ width: capturePayload.width, height: capturePayload.height })
    }))
    stop = vi.fn()
    close = vi.fn(() => {
      this.destroyed = true
      this.emit('destroyed')
    })
    setAudioMuted = vi.fn()
    setWindowOpenHandler = vi.fn()
    setUserAgent = vi.fn()
    on(event: string, listener: Listener): this {
      return super.on(event, listener)
    }
    isDestroyed(): boolean {
      return this.destroyed
    }
    getURL(): string {
      return this.url
    }
    getTitle(): string {
      return this.title
    }
    async loadURL(url: string): Promise<void> {
      if (loadImpl) return loadImpl(url, this)
      this.url = url
      this.title = 'Mock page'
    }
    constructor(session: MockSession) {
      super()
      this.session = session
    }
  }

  class MockView {
    readonly webContents: MockWC
    setBounds = vi.fn()
    constructor(options: any) {
      this.webContents = new MockWC(options?.webPreferences?.session)
    }
  }

  return {
    sessions,
    getSession,
    MockView,
    setLoadImpl(fn: ((url: string, wc: MockWC) => Promise<void>) | null) {
      loadImpl = fn
    },
    setSnapshotPayload(payload: unknown) {
      snapshotPayload = payload
    },
    setCapturePayload(png: Buffer, width: number, height: number) {
      capturePayload = { png, width, height }
    },
    reset() {
      capturePayload = { png: Buffer.from('fake-png-bytes'), width: 640, height: 480 }
      sessions.clear()
      loadImpl = null
      snapshotPayload = {
        title: 'Example page',
        url: 'https://example.com/page',
        text: 'alpha beta gamma delta epsilon',
        textTruncated: false,
        links: [{ text: 'Next', href: 'https://example.com/next' }],
        headings: [{ level: 1, text: 'Example' }]
      }
    }
  }
})

vi.mock('electron', () => ({
  session: { fromPartition: (partitionId: string) => mockState.getSession(partitionId) },
  WebContentsView: mockState.MockView
}))

import { BrowserHarness, BrowserHarnessError } from '../browser/browser-harness'
import { captureApprovedPublicSource, type ApprovedSourcePolicy, type ApprovedSourceCapturePort } from '../browser/approved-source-capture'
import { createHash } from 'node:crypto'

let dataDir = ''

function makeHarness(extra?: {
  allowPrivateOrigins?: boolean
  now?: () => number
  maxTabsPerContext?: number
  idleTabTtlMs?: number
  idleContextTtlMs?: number
}) {
  return new BrowserHarness({
    dataDir,
    ...(extra?.now ? { now: extra.now } : {}),
    ...(extra?.allowPrivateOrigins ? { allowPrivateOrigins: true } : {}),
    ...(extra?.maxTabsPerContext ? { maxTabsPerContext: extra.maxTabsPerContext } : {}),
    ...(extra?.idleTabTtlMs ? { idleTabTtlMs: extra.idleTabTtlMs } : {}),
    ...(extra?.idleContextTtlMs ? { idleContextTtlMs: extra.idleContextTtlMs } : {})
  })
}

function makeGrant(harness: BrowserHarness) {
  return harness.createResearchGrant({
    projectId: 'proj_1',
    taskId: 'task_1',
    runId: 'run_1',
    allowedOrigins: ['https://example.com']
  })
}

beforeEach(() => {
  mockState.reset()
  dataDir = mkdtempSync(join(tmpdir(), 'ade-browser-harness-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

describe('BrowserHarness grants', () => {
  it('creates an origin-scoped, task/run-bound research grant and rejects invalid/private origins', () => {
    const harness = makeHarness()
    try {
      expect(() =>
        harness.createResearchGrant({
          projectId: 'p', taskId: 't', runId: 'r', allowedOrigins: ['javascript:alert(1)']
        })
      ).toThrow(BrowserHarnessError)
      expect(() =>
        harness.createResearchGrant({
          projectId: 'p', taskId: 't', runId: 'r', allowedOrigins: ['http://127.0.0.1:3000']
        })
      ).toThrow(/授权来源不合法|环回/)
      expect(() =>
        harness.createResearchGrant({ projectId: 'p', taskId: 't', runId: 'r', allowedOrigins: [] })
      ).toThrow(/至少需要一个/)

      const grant = harness.createResearchGrant({
        projectId: 'p', taskId: 't', runId: 'r',
        allowedOrigins: ['https://example.com/some/path', 'https://example.com/', 'https://docs.example.org']
      })
      expect(grant.allowedOrigins).toEqual(['https://example.com', 'https://docs.example.org'])
      expect(grant.allowedCapabilities).toEqual(['open', 'navigate', 'observe', 'screenshot', 'close'])
      expect(grant.projectId).toBe('p')
      expect(grant.taskId).toBe('t')
      expect(grant.runId).toBe('r')
      expect(grant.kind).toBe('research')
      expect(grant.expiresAt > new Date().toISOString()).toBe(true)
      expect(harness.requireGrant(grant.id).id).toBe(grant.id)
      expect(() => harness.requireGrant('made-up-grant')).toThrow(/BROWSER_GRANT_REQUIRED|Grant/)
    } finally {
      harness.dispose()
    }
  })

  it('allows host-approved public interaction only with project_approved mode; legacy local_test stays private-only', () => {
    const harness = makeHarness()
    try {
      expect(() =>
        harness.createResearchGrant({
          projectId: 'p', taskId: 't', runId: 'r',
          allowedOrigins: ['https://example.com'],
          allowedCapabilities: ['open', 'navigate', 'click', 'fill', 'wait']
        })
      ).toThrowError(expect.objectContaining({ code: 'BROWSER_INTERACTION_TEST_ORIGINS_ONLY' }))

      const grant = harness.createResearchGrant({
        projectId: 'p', taskId: 't', runId: 'r',
        allowedOrigins: ['https://example.com'],
        allowedCapabilities: ['open', 'navigate', 'click', 'fill', 'wait'],
        interactionMode: 'project_approved'
      })
      expect(grant.allowedOrigins).toEqual(['https://example.com'])
      expect(grant.allowedCapabilities).toEqual(['open', 'navigate', 'click', 'fill', 'wait'])
    } finally {
      harness.dispose()
    }
  })

  it('revokes a grant, closes its session and denies later calls', async () => {
    const harness = makeHarness()
    const grant = makeGrant(harness)
    const lease = await harness.open(grant.id)
    const result = harness.revokeGrant(grant.id, 'cancelled')
    expect(result.revoked).toBe(true)
    expect(result.releasedLeases).toBe(1)
    await expect(harness.navigate(lease.leaseId, 'https://example.com/x')).rejects.toThrow(/已释放|撤销|过期/)
    expect(() => harness.requireGrant(grant.id)).toThrow(/撤销/)
    expect(harness.getLease(lease.leaseId)?.state).toBe('released')
    harness.dispose()
  })

  it('expires grants and leases by the host clock', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z')
    const harness = makeHarness({ now: () => now })
    const grant = harness.createResearchGrant({
      projectId: 'p', taskId: 't', runId: 'r',
      allowedOrigins: ['https://example.com'], ttlMs: 1_000
    })
    const lease = await harness.open(grant.id)
    now += 2_000
    await expect(harness.navigate(lease.leaseId, 'https://example.com/')).rejects.toThrow(/过期|撤销/)
    expect(() => harness.requireGrant(grant.id)).toThrow()
    harness.dispose()
  })
})

describe('BrowserHarness navigation receipts and observation', () => {
  it.each([
    { png: Buffer.alloc(0), width: 640, height: 480 },
    { png: Buffer.from('nonempty'), width: 0, height: 480 },
    { png: Buffer.from('nonempty'), width: 640, height: 0 },
    { png: Buffer.from('nonempty'), width: NaN, height: 480 }
  ])('rejects an empty or invalid screenshot without writing a receipt file (%j)', async ({ png, width, height }) => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      const nav = await harness.navigate(lease.leaseId, 'https://example.com/page')
      expect(nav.status).toBe('loaded')
      mockState.setCapturePayload(png, width, height)
      await expect(harness.screenshot(lease.leaseId, nav.pageRevision)).rejects.toMatchObject({
        code: 'BROWSER_SCREENSHOT_EMPTY'
      })
      expect(existsSync(join(dataDir, 'browser-evidence'))).toBe(false)
    } finally { harness.dispose() }
  })

  it('returns loaded only after loadURL resolves and binds snapshots/screenshots to a page revision', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      expect(lease.state).toBe('active')
      expect(lease.sessionId).toBe(grant.sessionId)
      expect(mockState.getSession('research-' + grant.sessionId)).toBeTruthy()

      const receipt = await harness.navigate(lease.leaseId, 'https://example.com/page')
      expect(receipt.status).toBe('loaded')
      expect(receipt.requestedUrl).toBe('https://example.com/page')
      expect(receipt.finalUrl).toBe('https://example.com/page')
      expect(receipt.pageRevision).toBeTruthy()
      expect(receipt.errorCode).toBeUndefined()

      const snapshot = await harness.snapshot(lease.leaseId, { maxChars: 10 })
      expect(snapshot.pageRevision).toBe(receipt.pageRevision)
      expect(snapshot.text).toBe('alpha beta')
      expect(snapshot.totalChars).toBe(30)
      expect(snapshot.nextOffset).toBe(10)
      expect(snapshot.truncated).toBe(true)
      expect(snapshot.links).toEqual([{ text: 'Next', href: 'https://example.com/next' }])

      const next = await harness.snapshot(lease.leaseId, { offset: 10, maxChars: 100 })
      expect(next.text).toBe(' gamma delta epsilon')
      expect(next.nextOffset).toBeNull()
      expect(next.truncated).toBe(false)

      const shot = await harness.screenshot(lease.leaseId, receipt.pageRevision)
      expect(shot.pageRevision).toBe(receipt.pageRevision)
      expect(shot.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(shot.bytes).toBe(Buffer.from('fake-png-bytes').length)
      expect(shot.width).toBe(640)
      expect(shot.height).toBe(480)
      expect(existsSync(shot.path)).toBe(true)
      expect(readFileSync(shot.path).toString()).toBe('fake-png-bytes')

      await expect(harness.screenshot(lease.leaseId, 'stale-revision')).rejects.toThrow(/revision/)
      await expect(harness.snapshot(lease.leaseId, { expectedRevision: 'stale-revision' })).rejects.toThrow(/revision/)

      const closed = await harness.close(lease.leaseId)
      expect(closed.released).toBe(true)
      expect(closed.alreadyReleased).toBe(false)
      const again = await harness.close(lease.leaseId)
      expect(again.alreadyReleased).toBe(true)
      await expect(harness.navigate(lease.leaseId, 'https://example.com/next')).rejects.toThrow(/已释放/)
    } finally {
      harness.dispose()
    }
  })

  it('blocks an origin outside the grant without calling loadURL', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      const wc = mockState.getSession('research-' + grant.sessionId) ? undefined : undefined
      void wc
      const receipt = await harness.navigate(lease.leaseId, 'https://evil.example.net/steal')
      expect(receipt.status).toBe('blocked')
      expect(receipt.errorCode).toBe('ORIGIN_NOT_ALLOWED')
      expect(receipt.pageRevision).toBeUndefined()
      const snapshot = harness.snapshot(lease.leaseId)
      await expect(snapshot).rejects.toThrow(/尚未成功加载/)
    } finally {
      harness.dispose()
    }
  })

  it('never reports loaded for a failed load and exposes an actionable error code', async () => {
    mockState.setLoadImpl(async () => {
      const error = new Error('net::ERR_NAME_NOT_RESOLVED') as Error & { code?: string }
      error.code = 'ERR_NAME_NOT_RESOLVED'
      throw error
    })
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      const receipt = await harness.navigate(lease.leaseId, 'https://example.com/missing')
      expect(receipt.status).toBe('failed')
      expect(receipt.errorCode).toBe('ERR_NAME_NOT_RESOLVED')
      expect(receipt.pageRevision).toBeUndefined()
      await expect(harness.snapshot(lease.leaseId)).rejects.toThrow(/尚未成功加载/)
    } finally {
      harness.dispose()
    }
  })

  it('treats an interrupted load as cancelled, not loaded', async () => {
    mockState.setLoadImpl(async () => {
      const error = new Error('net::ERR_ABORTED') as Error & { code?: string }
      error.code = 'ERR_ABORTED'
      throw error
    })
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      const receipt = await harness.navigate(lease.leaseId, 'https://example.com/')
      expect(receipt.status).toBe('cancelled')
      expect(receipt.errorCode).toBe('ERR_ABORTED')
    } finally {
      harness.dispose()
    }
  })

  it('re-checks the final URL after the load (redirect outside the grant is blocked)', async () => {
    mockState.setLoadImpl(async (_url, wc) => {
      wc.url = 'https://tracker.example.net/redirected'
    })
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      const receipt = await harness.navigate(lease.leaseId, 'https://example.com/redirect')
      expect(receipt.status).toBe('blocked')
      expect(receipt.errorCode).toBe('ORIGIN_NOT_ALLOWED')
      expect(receipt.pageRevision).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  it('gives every open its own Tab while sharing the Context; closing a Tab keeps the Context until Grant revoke', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const first = await harness.open(grant.id)
      const second = await harness.open(grant.id)
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.contextId).toBe(first.contextId)
      expect(second.tabId).not.toBe(first.tabId)
      expect(second.leaseId).not.toBe(first.leaseId)
      const internal = harness as unknown as {
        tabs: Map<string, { view: { webContents: { close: any } } }>
        contexts: Map<string, { session: { clearStorageData: any } }>
      }
      const firstTab = internal.tabs.get(first.tabId)!
      const secondTab = internal.tabs.get(second.tabId)!
      expect(firstTab).not.toBe(secondTab)
      expect(firstTab.view).not.toBe(secondTab.view)
      await harness.close(first.leaseId)
      expect(firstTab.view.webContents.close).toHaveBeenCalledTimes(1)
      expect(secondTab.view.webContents.close).not.toHaveBeenCalled()
      expect(internal.tabs.has(first.tabId)).toBe(false)
      expect(internal.contexts.has(grant.sessionId)).toBe(true)
      await harness.close(second.leaseId)
      expect(secondTab.view.webContents.close).toHaveBeenCalledTimes(1)
      expect(internal.contexts.has(grant.sessionId)).toBe(true)
      harness.revokeGrant(grant.id, 'test_cleanup')
      expect(internal.contexts.has(grant.sessionId)).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('isolates page navigation by Tab and lets release → attach → close transfer control without closing siblings', async () => {
    mockState.setLoadImpl(async (url, wc) => {
      wc.url = url
      wc.title = `Title ${url}`
    })
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const first = await harness.open(grant.id)
      const second = await harness.open(grant.id)
      expect(second.contextId).toBe(first.contextId)
      expect(second.tabId).not.toBe(first.tabId)
      expect(first.workerId).toBe('run:run_1')
      expect(first.tabId).toBeTruthy()

      expect((await harness.navigate(first.leaseId, 'https://example.com/a')).status).toBe('loaded')
      expect((await harness.navigate(second.leaseId, 'https://example.com/b')).status).toBe('loaded')
      expect(harness.getLease(first.leaseId)?.url).toBe('https://example.com/a')
      expect(harness.getLease(second.leaseId)?.url).toBe('https://example.com/b')
      await harness.snapshot(first.leaseId)
      await harness.snapshot(second.leaseId)

      await expect(harness.attach(grant.id, first.tabId)).rejects.toMatchObject({ code: 'BROWSER_TAB_BUSY' })
      const released = harness.release(first.leaseId)
      expect(released).toMatchObject({ released: true, tabId: first.tabId, contextId: first.contextId })
      expect(harness.getLease(first.leaseId)?.state).toBe('released')
      await expect(harness.snapshot(first.leaseId)).rejects.toMatchObject({ code: 'BROWSER_LEASE_RELEASED' })
      const listed = harness.listTabs(grant.id)
      expect(listed.find((tab) => tab.tabId === first.tabId)).toMatchObject({ status: 'active', hasActiveLease: false, url: 'https://example.com/a' })
      expect(listed.find((tab) => tab.tabId === second.tabId)).toMatchObject({ hasActiveLease: true, url: 'https://example.com/b' })

      const attached = await harness.attach(grant.id, first.tabId)
      expect(attached).toMatchObject({ tabId: first.tabId, contextId: first.contextId, workerId: 'run:run_1', state: 'active' })
      expect(attached.leaseId).not.toBe(first.leaseId)
      expect(harness.getLease(attached.leaseId)?.url).toBe('https://example.com/a')
      await harness.snapshot(attached.leaseId)
      await harness.snapshot(second.leaseId)

      await harness.close(attached.leaseId)
      expect(harness.listTabs(grant.id).some((tab) => tab.tabId === first.tabId)).toBe(false)
      expect(harness.listTabs(grant.id).some((tab) => tab.tabId === second.tabId)).toBe(true)
      expect(harness.getLease(second.leaseId)?.state).toBe('active')
    } finally {
      harness.dispose()
    }
  })

  it('shares one Context across Grants with the same contextScopeId and lets Worker B attach after Worker A releases', async () => {
    mockState.setLoadImpl(async (url, wc) => {
      wc.url = url
      wc.title = `Title ${url}`
    })
    const harness = makeHarness()
    try {
      const workerA = harness.createResearchGrant({
        projectId: 'p', taskId: 'task_a', runId: 'run_a', workerId: 'worker-a',
        scopeId: 'scope-a',
        contextScopeId: 'work_order_42', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })
      const workerB = harness.createResearchGrant({
        projectId: 'p', taskId: 'task_b', runId: 'run_b', workerId: 'worker-b',
        scopeId: 'scope-b',
        contextScopeId: 'work_order_42', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })
      expect(workerB.sessionId).toBe(workerA.sessionId)
      const leaseA = await harness.open(workerA.id)
      expect(leaseA.workerId).toBe('worker-a')
      expect(leaseA.scopeId).toBe('scope-a')
      await harness.navigate(leaseA.leaseId, 'https://example.com/a')
      expect(harness.listTabs(workerB.id).some((tab) => tab.tabId === leaseA.tabId)).toBe(true)
      await expect(harness.attach(workerB.id, leaseA.tabId)).rejects.toMatchObject({ code: 'BROWSER_TAB_BUSY' })
      const contextView = harness as unknown as { contexts: Map<string, { grantIds: Set<string> }> }
      expect(contextView.contexts.get(workerA.sessionId)?.grantIds.has(workerB.id)).toBe(false)

      harness.release(leaseA.leaseId)
      const leaseB = await harness.attach(workerB.id, leaseA.tabId)
      expect(leaseB).toMatchObject({
        tabId: leaseA.tabId, contextId: leaseA.contextId, workerId: 'worker-b', scopeId: 'scope-b',
        state: 'active'
      })
      expect(harness.listTabs(workerB.id)[0]).toMatchObject({ workerId: 'worker-b', hasActiveLease: true })
      expect(contextView.contexts.get(workerA.sessionId)?.grantIds.has(workerB.id)).toBe(true)
      const snapshotB = await harness.snapshot(leaseB.leaseId)
      expect(snapshotB.workerId).toBe('worker-b')
      expect(snapshotB.scopeId).toBe('scope-b')
      expect(snapshotB.controlEpoch).toBe(leaseB.controlEpoch)

      // Revoking A's Grant only invalidates A's access; Worker B's shared Tab stays alive.
      harness.revokeGrant(workerA.id, 'worker_a_done')
      expect(harness.listTabs(workerB.id).some((tab) => tab.tabId === leaseA.tabId)).toBe(true)
      expect(harness.getLease(leaseB.leaseId)?.state).toBe('active')
      const navigationB = await harness.navigate(leaseB.leaseId, 'https://example.com/b')
      expect(navigationB.status).toBe('loaded')
      expect(navigationB.workerId).toBe('worker-b')
      expect(navigationB.scopeId).toBe('scope-b')

      // Grant B ends the last grant using the Context; all tabs and Context are disposed.
      harness.revokeGrant(workerB.id, 'worker_b_done')
      const internal = harness as unknown as { contexts: Map<string, unknown>; tabs: Map<string, unknown> }
      expect(internal.contexts.has(workerA.sessionId)).toBe(false)
      expect(internal.tabs.has(leaseA.tabId)).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('pins shared Context origins to the WorkOrder ceiling and rejects missing or drifting policy', async () => {
    const harness = makeHarness()
    try {
      const ceiling = ['https://example.com', 'https://docs.example.org']
      expect(() => harness.createResearchGrant({
        projectId: 'p', taskId: 'task_missing_policy', runId: 'run_missing_policy',
        contextScopeId: 'work_order_missing', allowedOrigins: ['https://example.com']
      })).toThrowError(expect.objectContaining({ code: 'BROWSER_CONTEXT_POLICY_REQUIRED' }))
      expect(() => harness.createResearchGrant({
        projectId: 'p', taskId: 'task_outside_policy', runId: 'run_outside_policy',
        contextScopeId: 'work_order_outside', allowedOrigins: ['https://outside.example'],
        contextAllowedOrigins: ceiling, workerId: 'worker-outside'
      })).toThrowError(expect.objectContaining({ code: 'BROWSER_ORIGIN_NOT_ALLOWED' }))

      const workerA = harness.createResearchGrant({
        projectId: 'p', taskId: 'task_policy_a', runId: 'run_policy_a', workerId: 'policy-a',
        contextScopeId: 'work_order_policy', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ceiling
      })
      const workerB = harness.createResearchGrant({
        projectId: 'p', taskId: 'task_policy_b', runId: 'run_policy_b', workerId: 'policy-b',
        contextScopeId: 'work_order_policy', allowedOrigins: ['https://docs.example.org'],
        contextAllowedOrigins: ceiling
      })
      const leaseA = await harness.open(workerA.id)
      const leaseB = await harness.open(workerB.id)
      const internal = harness as unknown as {
        contexts: Map<string, { allowedOrigins: string[]; grantIds: Set<string> }>
      }
      const context = internal.contexts.get(workerA.sessionId)!
      expect(context.allowedOrigins).toEqual(ceiling)

      harness.revokeGrant(workerA.id, 'policy_a_done')
      expect(internal.contexts.get(workerA.sessionId)?.allowedOrigins).toEqual(ceiling)
      expect((await harness.navigate(leaseB.leaseId, 'https://docs.example.org/still-allowed')).status).toBe('loaded')
      expect(() => harness.createResearchGrant({
        projectId: 'p', taskId: 'task_policy_drift', runId: 'run_policy_drift', workerId: 'policy-c',
        contextScopeId: 'work_order_policy', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })).toThrowError(expect.objectContaining({ code: 'BROWSER_CONTEXT_POLICY_MISMATCH' }))
      expect(harness.getLease(leaseB.leaseId)?.state).toBe('active')
      expect(leaseB.workerId).toBe('policy-b')

      const closed = harness.closeContextForScope('p', 'work_order_policy', 'policy_rebuild')
      expect(closed).toMatchObject({ closed: true, closedTabs: 2 })
      expect(closed.revokedGrantIds).toContain(workerB.id)
      expect(harness.getLease(leaseB.leaseId)?.state).toBe('released')
      expect(internal.contexts.has(workerA.sessionId)).toBe(false)
      const replacement = harness.createResearchGrant({
        projectId: 'p', taskId: 'task_policy_rebuild', runId: 'run_policy_rebuild', workerId: 'policy-rebuilt',
        contextScopeId: 'work_order_policy', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })
      const rebuiltLease = await harness.open(replacement.id)
      expect(rebuiltLease.contextId).toBe(workerA.sessionId)
      expect(internal.contexts.get(workerA.sessionId)?.allowedOrigins).toEqual(['https://example.com'])
    } finally {
      harness.dispose()
    }
  })

  it('queues snapshot behind an in-flight navigation on the same Tab instead of observing a half-navigated page', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      let releaseLoad!: () => void
      const gate = new Promise<void>((resolve) => { releaseLoad = resolve })
      mockState.setLoadImpl(async (url, wc) => {
        await gate
        wc.url = url
        wc.title = 'Slow page'
      })
      const navigation = harness.navigate(lease.leaseId, 'https://example.com/slow')
      const snapshot = harness.snapshot(lease.leaseId)
      releaseLoad()
      expect((await navigation).status).toBe('loaded')
      const observed = await snapshot
      expect(observed.pageRevision).toBe(harness.getLease(lease.leaseId)?.pageRevision)
      expect(observed.pageRevision).toBeTruthy()
    } finally {
      harness.dispose()
    }
  })

  it('release cancels an in-flight navigation and attach waits for the old operation to settle', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      let releaseLoad!: () => void
      let loadStarted!: () => void
      const gate = new Promise<void>((resolve) => { releaseLoad = resolve })
      const started = new Promise<void>((resolve) => { loadStarted = resolve })
      mockState.setLoadImpl(async (url, wc) => {
        loadStarted()
        await gate
        wc.url = url
        wc.title = 'Old worker page'
      })
      const internal = harness as unknown as {
        tabs: Map<string, { view: { webContents: { stop: ReturnType<typeof vi.fn> } }; pageRevision: string | null }>
      }
      const tabView = internal.tabs.get(lease.tabId)!
      const navigation = harness.navigate(lease.leaseId, 'https://example.com/slow')
      await started
      harness.release(lease.leaseId)
      expect(tabView.view.webContents.stop).toHaveBeenCalled()
      let attached = false
      const attaching = harness.attach(grant.id, lease.tabId).then((next) => {
        attached = true
        return next
      })
      await Promise.resolve()
      expect(attached).toBe(false)
      releaseLoad()
      await expect(navigation).rejects.toMatchObject({ code: 'BROWSER_LEASE_RELEASED' })
      const next = await attaching
      expect(next.workerId).toBe('run:run_1')
      expect(next.pageRevision).toBeNull()
      expect(tabView.pageRevision).toBeNull()
    } finally {
      harness.dispose()
    }
  })

  it('discards an in-flight snapshot after release instead of writing refs for the old Lease', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      await harness.navigate(lease.leaseId, 'https://example.com/start')
      const internal = harness as unknown as {
        tabs: Map<string, { view: { webContents: { executeJavaScript: ReturnType<typeof vi.fn> } }; semanticRefs: Map<string, unknown> }>
      }
      const tabRecord = internal.tabs.get(lease.tabId)!
      let releaseCapture!: (value: unknown) => void
      const captureGate = new Promise((resolve) => { releaseCapture = resolve })
      tabRecord.view.webContents.executeJavaScript = vi.fn(() => captureGate)
      const snapshot = harness.snapshot(lease.leaseId)
      await vi.waitFor(() => expect(tabRecord.view.webContents.executeJavaScript).toHaveBeenCalled())
      harness.release(lease.leaseId)
      releaseCapture({
        title: 'Old worker capture',
        url: 'https://example.com/start',
        text: 'stale text',
        textTruncated: false,
        links: [],
        headings: []
      })
      await expect(snapshot).rejects.toMatchObject({ code: 'BROWSER_LEASE_RELEASED' })
      expect(tabRecord.semanticRefs.size).toBe(0)
    } finally {
      harness.dispose()
    }
  })

  it('enforces maxTabsPerContext without creating extra Tabs and frees the slot after close', async () => {
    const harness = makeHarness({ maxTabsPerContext: 2 })
    try {
      const grant = makeGrant(harness)
      const first = await harness.open(grant.id)
      const second = await harness.open(grant.id)
      await expect(harness.open(grant.id)).rejects.toMatchObject({ code: 'BROWSER_TAB_LIMIT' })
      expect(harness.listTabs(grant.id)).toHaveLength(2)
      await harness.close(first.leaseId)
      const replacement = await harness.open(grant.id)
      expect(replacement.tabId).not.toBe(first.tabId)
      expect(replacement.tabId).not.toBe(second.tabId)
      expect(harness.listTabs(grant.id)).toHaveLength(2)
    } finally {
      harness.dispose()
    }
  })

  it('does not register a Grant into a shared Context when its open fails due to the Tab cap', async () => {
    const harness = makeHarness({ maxTabsPerContext: 1 })
    try {
      const firstGrant = harness.createResearchGrant({
        projectId: 'p', taskId: 'limit_a', runId: 'run_a', workerId: 'limit-a',
        contextScopeId: 'limit_scope', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })
      const secondGrant = harness.createResearchGrant({
        projectId: 'p', taskId: 'limit_b', runId: 'run_b', workerId: 'limit-b',
        contextScopeId: 'limit_scope', allowedOrigins: ['https://example.com'],
        contextAllowedOrigins: ['https://example.com']
      })
      await harness.open(firstGrant.id)
      await expect(harness.open(secondGrant.id)).rejects.toMatchObject({ code: 'BROWSER_TAB_LIMIT' })
      const internal = harness as unknown as { contexts: Map<string, { grantIds: Set<string> }> }
      expect(internal.contexts.get(firstGrant.sessionId)?.grantIds.has(secondGrant.id)).toBe(false)
      expect(internal.contexts.get(firstGrant.sessionId)?.grantIds.has(firstGrant.id)).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  it('reclaims only unleased Tabs after idleTabTtlMs and keeps a Context alive for a new Tab', async () => {
    let now = Date.parse('2026-01-01T00:00:00.000Z')
    const harness = makeHarness({ now: () => now, idleTabTtlMs: 1_000 })
    try {
      const grant = makeGrant(harness)
      const first = await harness.open(grant.id)
      harness.release(first.leaseId)
      now += 1_500
      const afterRelease = harness.listTabs(grant.id)
      expect(afterRelease.some((tab) => tab.tabId === first.tabId)).toBe(false)
      const internal = harness as unknown as { tabs: Map<string, unknown>; contexts: Map<string, unknown> }
      expect(internal.tabs.has(first.tabId)).toBe(false)
      expect(internal.contexts.has(grant.sessionId)).toBe(true)

      const active = await harness.open(grant.id)
      now += 5_000
      const withActive = harness.listTabs(grant.id)
      expect(withActive.some((tab) => tab.tabId === active.tabId && tab.hasActiveLease)).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  it('expires an idle Context after idleContextTtlMs and recreates it on the next open', async () => {
    let now = Date.parse('2026-01-01T00:00:00.000Z')
    const harness = makeHarness({ now: () => now, idleTabTtlMs: 60_000, idleContextTtlMs: 1_000 })
    try {
      const grant = makeGrant(harness)
      const lease = await harness.open(grant.id)
      harness.release(lease.leaseId)
      now += 1_500
      expect(harness.listTabs(grant.id)).toEqual([])
      const internal = harness as unknown as { contexts: Map<string, unknown> }
      expect(internal.contexts.has(grant.sessionId)).toBe(false)

      const reopened = await harness.open(grant.id)
      expect(reopened.contextId).toBe(grant.sessionId)
      expect(harness.listTabs(grant.id)).toHaveLength(1)
      now += 1_500
      expect(harness.listTabs(grant.id).some((tab) => tab.tabId === reopened.tabId && tab.hasActiveLease)).toBe(true)
      expect(internal.contexts.has(grant.sessionId)).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  it('installs default-deny session permissions and cancels disallowed request URLs', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      await harness.open(grant.id)
      const sess = mockState.getSession('research-' + grant.sessionId)
      expect(sess.permissionRequestHandler).toBeTypeOf('function')
      const callback = vi.fn()
      sess.permissionRequestHandler!(null, 'camera', callback)
      expect(callback).toHaveBeenCalledWith(false)
      expect(sess.permissionCheckHandler!(null, 'geolocation')).toBe(false)

      const requestCallback = vi.fn()
      sess.beforeRequestListener!(
        { url: 'https://example.com/app.js', resourceType: 'script' },
        requestCallback
      )
      expect(requestCallback).toHaveBeenCalledWith({})
      const blockedCallback = vi.fn()
      sess.beforeRequestListener!(
        { url: 'https://evil.example.net/x', resourceType: 'mainFrame' },
        blockedCallback
      )
      expect(blockedCallback).toHaveBeenCalledWith({ cancel: true })
    } finally {
      harness.dispose()
    }
  })
})

describe('Host approved deterministic source capture (synthetic Electron, no network)', () => {
  const policy = (): ApprovedSourcePolicy => ({ authorizationId: 'auth-1', revision: 2, projectId: 'p', taskId: 't', runId: 'r', exactUrl: 'https://www.gov.uk/schools-admissions/how-to-apply', sourceId: 'govuk', permission: 'public_authorized', permissionEvidenceRef: 'ceo-approved-ogl', expiresAt: new Date(Date.now() + 60_000).toISOString() })
  function fixture(harness: BrowserHarness): ApprovedSourceCapturePort {
    return {
      revalidate: vi.fn(async () => {}),
      // Synthetic test uses no sockets; this is not a production networking attestation.
      assertPublicEgress: vi.fn(async () => {}),
      createGrant: vi.fn(async p => harness.createResearchGrant({ projectId: p.projectId, taskId: p.taskId, runId: p.runId, allowedOrigins: [new URL(p.exactUrl).origin], allowedCapabilities: ['open','navigate','observe','close'], ttlMs: 5000 })),
      open: id => harness.open(id), navigate: (id, url) => harness.navigate(id, url), snapshot: (id, o) => harness.snapshot(id, o),
      revoke: vi.fn(async id => harness.revokeGrant(id))
    }
  }
  it('captures actual host snapshot fixture and derives matching evidence, releases grant', async () => {
    const harness = makeHarness()
    try {
      const p = policy(), port = fixture(harness)
      mockState.setSnapshotPayload({ title: 'School admissions', url: p.exactUrl, text: 'nav\nMain content\nfooter', mainText: 'Main content', mainTextTruncated: false })
      const result = await captureApprovedPublicSource(p, port, new AbortController().signal)
      expect(result.sourceMaterial).toBe('Main content')
      expect(result.rawSnapshotSha256).toBe(createHash('sha256').update(result.rawSnapshot).digest('hex'))
      expect(result.sourceEvidence[0]).toMatchObject({ canonicalUrl: p.exactUrl, evidenceHash: result.rawSnapshotSha256, permission: 'public_authorized' })
      expect(port.revoke).toHaveBeenCalledTimes(1)
      expect(() => harness.requireGrant(harness.listGrants()[0].id)).toThrow()
    } finally { harness.dispose() }
  })
  it.each(['http://www.gov.uk/test', 'https://127.0.0.1/test', 'https://8.8.8.8/test', 'https://user@www.gov.uk/test', 'https://www.gov.uk/test?token=secret', 'https://www.gov.uk/test#frag'])('rejects invalid public canonical URL before grant: %s', async exactUrl => {
    const harness = makeHarness()
    try { const p = {...policy(), exactUrl}, port = fixture(harness); await expect(captureApprovedPublicSource(p, port, new AbortController().signal)).rejects.toThrow(); expect(port.createGrant).not.toHaveBeenCalled() } finally { harness.dispose() }
  })
  it('fails closed when egress guard is unavailable before making grant', async () => {
    const harness = makeHarness()
    try { const port = fixture(harness); port.assertPublicEgress = async () => {throw Error('public egress unavailable')}; await expect(captureApprovedPublicSource(policy(), port, new AbortController().signal)).rejects.toThrow('public egress unavailable'); expect(port.createGrant).not.toHaveBeenCalled() } finally { harness.dispose() }
  })
  it('rejects missing main text and revokes grant', async () => {
    const harness = makeHarness()
    try { const p = policy(), port = fixture(harness); mockState.setSnapshotPayload({title:'fake',url:p.exactUrl,text:'body only'}); await expect(captureApprovedPublicSource(p,port,new AbortController().signal)).rejects.toThrow('SOURCE_CAPTURE_SNAPSHOT_INVALID'); expect(port.revoke).toHaveBeenCalledTimes(1) } finally { harness.dispose() }
  })
  it('rejects same-origin redirect unless exact URL remains approved', async () => {
    const harness = makeHarness()
    try { const p = policy(), port = fixture(harness); mockState.setLoadImpl(async (_url,wc) => { wc.url='https://www.gov.uk/other'; wc.title='Other' }); await expect(captureApprovedPublicSource(p,port,new AbortController().signal)).rejects.toThrow('SOURCE_CAPTURE_NAVIGATION_NOT_EXACT'); expect(port.revoke).toHaveBeenCalledTimes(1) } finally { harness.dispose() }
  })
  it('revokes when authorization changes after snapshot and does not return bytes', async () => {
    const harness = makeHarness()
    try { const p = policy(), port = fixture(harness); mockState.setSnapshotPayload({title:'Page',url:p.exactUrl,text:'main',mainText:'main'}); let checks=0; port.revalidate=async()=>{if(++checks>=6)throw Error('authorization revoked')}; await expect(captureApprovedPublicSource(p,port,new AbortController().signal)).rejects.toThrow('authorization revoked'); expect(port.revoke).toHaveBeenCalledTimes(1) } finally { harness.dispose() }
  })
  it('aborts during navigate, revokes grant exactly once, returns no material', async () => {
    const harness = makeHarness()
    try { const p = policy(), port = fixture(harness), controller = new AbortController(); const navigate=port.navigate; port.navigate=async(id,url)=>{controller.abort(); return navigate(id,url)}; await expect(captureApprovedPublicSource(p,port,controller.signal)).rejects.toThrow(); expect(port.revoke).toHaveBeenCalledTimes(1) } finally { harness.dispose() }
  })
  it('fails even after a valid snapshot if revoke is not confirmed', async () => {
    const harness = makeHarness()
    try { const p = policy(), port = fixture(harness); mockState.setSnapshotPayload({title:'Page',url:p.exactUrl,text:'main',mainText:'main'}); const revoke=port.revoke; port.revoke=async(id,reason)=>{const r=await revoke(id,reason);return {...r,revoked:false}}; await expect(captureApprovedPublicSource(p,port,new AbortController().signal)).rejects.toThrow('SOURCE_CAPTURE_REVOKE_UNCONFIRMED') } finally { harness.dispose() }
  })
})
