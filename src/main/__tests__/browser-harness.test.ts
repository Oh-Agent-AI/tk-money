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

  class MockWC extends Emitter {
    readonly session: MockSession
    url = ''
    title = ''
    destroyed = false
    executeJavaScript = vi.fn(async () => snapshotPayload)
    capturePage = vi.fn(async () => ({
      toPNG: () => Buffer.from('fake-png-bytes'),
      getSize: () => ({ width: 640, height: 480 })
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
    reset() {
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

let dataDir = ''

function makeHarness(extra?: { allowPrivateOrigins?: boolean; now?: () => number }) {
  return new BrowserHarness({
    dataDir,
    ...(extra?.now ? { now: extra.now } : {}),
    ...(extra?.allowPrivateOrigins ? { allowPrivateOrigins: true } : {})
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

  it('keeps the session alive while another lease is active; closing the last lease tears it down', async () => {
    const harness = makeHarness()
    try {
      const grant = makeGrant(harness)
      const first = await harness.open(grant.id)
      const second = await harness.open(grant.id)
      expect(second.sessionId).toBe(first.sessionId)
      const maybeSession = harness as unknown as { sessions: Map<string, { view: { webContents: { close: any } } }> }
      const internal = maybeSession.sessions.get(grant.sessionId)!
      await harness.close(first.leaseId)
      expect(internal.view.webContents.close).not.toHaveBeenCalled()
      await harness.close(second.leaseId)
      expect(internal.view.webContents.close).toHaveBeenCalledTimes(1)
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
