import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
    permissionRequestHandler: ((...args: any[]) => void) | null = null
    permissionCheckHandler: ((...args: any[]) => boolean) | null = null
    devicePermissionHandler: (() => boolean) | null = null
    beforeRequestListener: ((details: any, cb: (response: any) => void) => void) | null = null
    clearStorageData = vi.fn(async () => undefined)
    setPermissionRequestHandler(handler: any): void { this.permissionRequestHandler = handler }
    setPermissionCheckHandler(handler: any): void { this.permissionCheckHandler = handler }
    setDevicePermissionHandler(handler: any): void { this.devicePermissionHandler = handler }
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
      session = new MockSession()
      sessions.set(partitionId, session)
    }
    return session
  }

  class MockDebugger extends Emitter {
    attached = false
    isAttached(): boolean { return this.attached }
    attach(): void { this.attached = true }
    detach(): void {
      this.attached = false
      this.emit('detach')
    }
    async sendCommand(method: string, params?: unknown, sessionId?: string): Promise<unknown> {
      return { method, params, sessionId }
    }
  }

  let actionImpl: (action: any, timeoutMs: number, signal: AbortSignal) => Promise<any> = async () => ({
    kind: 'done',
    value: null
  })
  const executeCalls: Array<{ action: any; timeoutMs: number; signal: AbortSignal }> = []
  let hostWindowCount = 0

  class MockWC extends Emitter {
    readonly session: MockSession
    readonly debugger = new MockDebugger()
    url = ''
    title = ''
    destroyed = false
    executeJavaScript = vi.fn(async () => ({
      title: 'Mock page',
      url: 'https://example.com/page',
      text: 'Mock legacy text',
      textTruncated: false,
      links: [],
      headings: [{ level: 1, text: 'Mock' }]
    }))
    capturePage = vi.fn(async () => ({
      toPNG: () => Buffer.from('fake-png-bytes'),
      getSize: () => ({ width: 640, height: 480 })
    }))
    stop = vi.fn()
    focus = vi.fn()
    setAudioMuted = vi.fn()
    close = vi.fn(() => {
      this.destroyed = true
      this.emit('destroyed')
    })
    constructor(session: MockSession) {
      super()
      this.session = session
    }
    isDestroyed(): boolean { return this.destroyed }
    isCrashed(): boolean { return false }
    getURL(): string { return this.url }
    getTitle(): string { return this.title }
    async loadURL(url: string): Promise<void> {
      this.url = url
      this.title = 'Mock page'
    }
  }

  class MockView {
    readonly webContents: MockWC
    setBounds = vi.fn()
    constructor(options: any) {
      this.webContents = new MockWC(options?.webPreferences?.session)
    }
  }

  class MockHostWindow {
    destroyed = false
    visible = false
    readonly contentView = { addChildView: vi.fn() }
    isDestroyed(): boolean { return this.destroyed }
    isVisible(): boolean { return this.visible }
    showInactive(): void { this.visible = true }
    close(): void { this.destroyed = true }
  }

  return {
    sessions,
    getSession,
    MockView,
    reset() {
      sessions.clear()
      executeCalls.length = 0
      hostWindowCount = 0
      actionImpl = async () => ({ kind: 'done', value: null })
    },
    setActionImpl(impl: (action: any, timeoutMs: number, signal: AbortSignal) => Promise<any>) {
      actionImpl = impl
    },
    executeCalls,
    get hostWindowCount() { return hostWindowCount },
    async captureSemantic() {
      return {
        ariaTree: '- button "Go"\n- textbox "Query"',
        elements: [
          { internalRef: 'e1', role: 'button', name: 'Go' },
          { internalRef: 'e2', role: 'textbox', name: 'Query' }
        ],
        truncated: false,
        iframesOmitted: 0
      }
    },
    async executeSemantic(action: any, timeoutMs: number, signal: AbortSignal) {
      executeCalls.push({ action, timeoutMs, signal })
      return actionImpl(action, timeoutMs, signal)
    },
    createControlledView: () => ({}),
    newHostWindow: () => {
      hostWindowCount += 1
      return new MockHostWindow()
    }
  }
})

vi.mock('electron', () => ({
  session: { fromPartition: (partitionId: string) => mockState.getSession(partitionId) },
  WebContentsView: mockState.MockView
}))

vi.mock('../browser/semantic-adapter', () => ({
  createZCodeControlledView: () => mockState.createControlledView(),
  captureSemanticSnapshot: () => mockState.captureSemantic(),
  executeSemanticLocatorAction: (_view: unknown, action: any, timeoutMs: number, signal: AbortSignal) =>
    mockState.executeSemantic(action, timeoutMs, signal)
}))

import { BrowserHarness, BrowserHarnessError } from '../browser/browser-harness'
import {
  BROWSER_INTERACTION_CAPABILITIES,
  BROWSER_INTERACTION_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  RESEARCH_BROWSER_CAPABILITIES,
  normalizeAllowedCapabilities
} from '../../shared/browser-harness'

let dataDir = ''
let harness: BrowserHarness

function makeHarness(): BrowserHarness {
  return new BrowserHarness({
    dataDir,
    allowPrivateOrigins: true,
    createSemanticHostWindow: () => mockState.newHostWindow() as any
  })
}

async function setup(capabilities: readonly any[] = [...RESEARCH_BROWSER_CAPABILITIES, 'click', 'fill', 'wait']) {
  harness = makeHarness()
  const grant = harness.createResearchGrant({
    projectId: 'p',
    taskId: 't',
    runId: 'r',
    allowedOrigins: ['http://127.0.0.1:3000'],
    allowedCapabilities: [...capabilities]
  })
  const lease = await harness.open(grant.id)
  const nav = await harness.navigate(lease.leaseId, 'http://127.0.0.1:3000/page')
  expect(nav.status).toBe('loaded')
  const snapshot = await harness.snapshot(lease.leaseId)
  expect(snapshot.semantic?.elements.map((item) => item.role)).toEqual(['button', 'textbox'])
  return { grant, lease, snapshot }
}

beforeEach(() => {
  mockState.reset()
  dataDir = mkdtempSync(join(tmpdir(), 'ade-browser-action-'))
})

afterEach(() => {
  harness?.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('browser capability and tool separation', () => {
  it('keeps legacy defaults read-only and requires explicit interaction capabilities', () => {
    expect(normalizeAllowedCapabilities(undefined)).toEqual([...RESEARCH_BROWSER_CAPABILITIES])
    expect(normalizeAllowedCapabilities(undefined)).not.toContain('click')
    expect(normalizeAllowedCapabilities(['click'])).toEqual(['click'])
    expect(normalizeAllowedCapabilities(['click', 'made-up' as any])).toEqual(['click'])
    expect(BROWSER_INTERACTION_CAPABILITIES).toEqual(['click', 'fill', 'wait'])
    for (const name of BROWSER_INTERACTION_TOOL_NAMES) {
      expect(BROWSER_TOOL_NAMES).not.toContain(name)
    }
  })

  it('rejects an interaction on a legacy read-only Grant while semantic observation remains available', async () => {
    const { snapshot, lease } = await setup(RESEARCH_BROWSER_CAPABILITIES)
    const ref = snapshot.semantic!.elements[0].ref
    await expect(harness.click(lease.leaseId, ref, snapshot.pageRevision)).rejects.toMatchObject({
      code: 'BROWSER_CAPABILITY_DENIED'
    })
    expect(mockState.executeCalls).toHaveLength(0)
  })

  it('keeps read-only semantic observation windowless and creates the hidden host only for click', async () => {
    const { snapshot, lease } = await setup()
    expect(snapshot.semantic?.elements.length).toBe(2)
    expect(mockState.hostWindowCount).toBe(0)
    const clicked = await harness.click(lease.leaseId, snapshot.semantic!.elements[0].ref, snapshot.pageRevision)
    expect(clicked.status).toBe('applied')
    expect(mockState.hostWindowCount).toBe(1)
  })
})

describe('bounded actions and evidence', () => {
  it('fills only a host-issued ref, advances the revision, invalidates the ref, and keeps the value out of the receipt', async () => {
    const { lease, snapshot } = await setup()
    const secret = 'verified-secret-value'
    const ref = snapshot.semantic!.elements[1].ref
    const receipt = await harness.fill(lease.leaseId, ref, secret, snapshot.pageRevision)
    expect(receipt.status).toBe('applied')
    expect(receipt.kind).toBe('fill')
    expect(receipt.afterRevision).not.toBe(snapshot.pageRevision)
    expect(JSON.stringify(receipt)).not.toContain(secret)

    expect(mockState.executeCalls).toHaveLength(1)
    expect(mockState.executeCalls[0].action).toMatchObject({
      operation: 'fill',
      selector: 'aria-ref=e2',
      value: secret,
      replace: true
    })

    const journal = join(dataDir, 'browser-evidence', receipt.sessionId, 'actions', `${receipt.operationId}.json`)
    expect(existsSync(journal)).toBe(true)
    const saved = readFileSync(journal, 'utf8')
    expect(saved).toContain('"status": "applied"')
    expect(saved).not.toContain(secret)

    await expect(harness.click(lease.leaseId, ref, snapshot.pageRevision)).rejects.toMatchObject({
      code: 'BROWSER_STALE_REVISION'
    })
    await expect(harness.click(lease.leaseId, ref, receipt.afterRevision!)).rejects.toMatchObject({
      code: 'BROWSER_SEMANTIC_SNAPSHOT_REQUIRED'
    })
    const next = await harness.snapshot(lease.leaseId)
    expect(next.pageRevision).toBe(receipt.afterRevision)
    expect(next.semantic?.elements.length).toBeGreaterThan(0)
  })

  it('returns failed for an actionability timeout and does not advance the page revision', async () => {
    const { lease, snapshot } = await setup()
    mockState.setActionImpl(async () => ({ kind: 'timeout', reason: 'locator aria-ref=e1' }))
    const ref = snapshot.semantic!.elements[0].ref
    const receipt = await harness.click(lease.leaseId, ref, snapshot.pageRevision)
    expect(receipt.status).toBe('failed')
    expect(receipt.errorCode).toBe('BROWSER_ACTION_TIMEOUT')
    expect(receipt.afterRevision).toBeNull()
    expect(harness.getLease(lease.leaseId)?.pageRevision).toBe(snapshot.pageRevision)
    await expect(harness.click(lease.leaseId, ref, snapshot.pageRevision)).rejects.toMatchObject({
      code: 'BROWSER_REF_USED'
    })
  })

  it('distinguishes cancellation from an unknown outcome after an exception', async () => {
    const { lease, snapshot } = await setup()
    const ref = snapshot.semantic!.elements[0].ref
    mockState.setActionImpl(async (_action, _timeout, signal) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      expect(signal.aborted).toBe(false)
      return { kind: 'cancelled' }
    })
    const cancelled = await harness.click(lease.leaseId, ref, snapshot.pageRevision)
    expect(cancelled.status).toBe('blocked')
    expect(cancelled.errorCode).toBe('BROWSER_ACTION_CANCELLED')

    harness.dispose()
    mockState.reset()
    const second = await setup()
    const secondRef = second.snapshot.semantic!.elements[0].ref
    mockState.setActionImpl(async () => {
      throw new Error('CDP connection closed after dispatch')
    })
    const unknown = await harness.click(second.lease.leaseId, secondRef, second.snapshot.pageRevision)
    expect(unknown.status).toBe('unknown')
    expect(unknown.errorCode).toBe('BROWSER_ACTION_OUTCOME_UNKNOWN')
    expect(unknown.afterRevision).toBeNull()
  })

  it('serializes concurrent actions and lets only the first consume the snapshot', async () => {
    const { lease, snapshot } = await setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    mockState.setActionImpl(async () => {
      await gate
      return { kind: 'done', value: null }
    })
    const ref = snapshot.semantic!.elements[0].ref
    const first = harness.click(lease.leaseId, ref, snapshot.pageRevision)
    const second = harness.click(lease.leaseId, ref, snapshot.pageRevision)
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    const results = await Promise.allSettled([first, second])
    expect(results[0].status).toBe('fulfilled')
    if (results[0].status === 'fulfilled') expect(results[0].value.status).toBe('applied')
    expect(results[1].status).toBe('rejected')
    if (results[1].status === 'rejected') {
      expect(results[1].reason).toBeInstanceOf(BrowserHarnessError)
      expect(['BROWSER_STALE_REVISION', 'BROWSER_SEMANTIC_SNAPSHOT_REQUIRED', 'BROWSER_REF_USED'])
        .toContain((results[1].reason as BrowserHarnessError).code)
    }
    expect(mockState.executeCalls).toHaveLength(1)
  })

  it('release keeps the Tab; attach clears semantic refs and requires a fresh snapshot before another click', async () => {
    const { grant, lease, snapshot } = await setup()
    const oldRef = snapshot.semantic!.elements[0].ref
    const released = harness.release(lease.leaseId)
    expect(released).toMatchObject({ released: true, tabId: lease.tabId, contextId: lease.contextId })
    expect(harness.listTabs(grant.id)).toHaveLength(1)
    expect(harness.listTabs(grant.id)[0]).toMatchObject({ tabId: lease.tabId, hasActiveLease: false })
    await expect(harness.click(lease.leaseId, oldRef, snapshot.pageRevision)).rejects.toMatchObject({ code: 'BROWSER_LEASE_RELEASED' })

    const attached = await harness.attach(grant.id, lease.tabId)
    expect(attached.tabId).toBe(lease.tabId)
    await expect(harness.click(attached.leaseId, oldRef, snapshot.pageRevision)).rejects.toMatchObject({
      code: 'BROWSER_SEMANTIC_SNAPSHOT_REQUIRED'
    })
    const refreshed = await harness.snapshot(attached.leaseId)
    expect(refreshed.semantic?.elements.length).toBe(2)
    const freshRef = refreshed.semantic!.elements[0].ref
    const clicked = await harness.click(attached.leaseId, freshRef, refreshed.pageRevision)
    expect(clicked.status).toBe('applied')
  })

  it('sends waitFor with a bounded timeout and leaves the page revision unusable after success', async () => {
    const { lease, snapshot } = await setup()
    const ref = snapshot.semantic!.elements[0].ref
    const receipt = await harness.wait(lease.leaseId, ref, 'hidden', 99_999, snapshot.pageRevision)
    expect(receipt.status).toBe('applied')
    expect(mockState.executeCalls.at(-1)?.timeoutMs).toBe(10_000)
    expect(mockState.executeCalls.at(-1)?.action).toMatchObject({
      operation: 'waitFor',
      state: 'hidden',
      selector: 'aria-ref=e1'
    })
  })
})
