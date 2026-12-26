import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountTrack, BrowserBounds } from '@shared/contracts'

// ---- Shared Electron mock state (hoisted before module imports) ----
const mockState = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void

  class SimpleEmitter {
    private readonly listeners = new Map<string, Set<Listener>>()

    on(event: string, listener: Listener): this {
      let set = this.listeners.get(event)
      if (!set) {
        set = new Set()
        this.listeners.set(event, set)
      }
      set.add(listener)
      return this
    }

    removeListener(event: string, listener: Listener): this {
      this.listeners.get(event)?.delete(listener)
      return this
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event)
      if (!set || set.size === 0) {
        return false
      }
      for (const listener of [...set]) {
        listener(...args)
      }
      return true
    }

    removeAllListeners(): this {
      this.listeners.clear()
      return this
    }

    listenerCount(event: string): number {
      return this.listeners.get(event)?.size ?? 0
    }
  }

  const appEmitter = new SimpleEmitter()
  const powerMonitorEmitter = new SimpleEmitter()

  type ProtocolHandler = (request: Request) => Response | Promise<Response>
  const protocolHandlers = new Map<string, ProtocolHandler>()

  interface MockSession {
    partitionId: string
    userAgent: string
    getUserAgent: () => string
    setUserAgent: (ua: string) => void
    setProxy: ReturnType<typeof vi.fn>
  }

  const sessions = new Map<string, MockSession>()
  let nextSetProxyImpl: ((config: unknown) => Promise<void>) | null = null

  function getOrCreateSession(partitionId: string): MockSession {
    let sess = sessions.get(partitionId)
    if (!sess) {
      sess = {
        partitionId,
        userAgent: 'Mozilla/5.0 Electron/35.0.2 tk-money-ade/0.1.0 Chrome/134.0.0.0',
        getUserAgent() {
          return this.userAgent
        },
        setUserAgent(ua: string) {
          this.userAgent = ua
        },
        setProxy: vi.fn(async (config: unknown) => {
          if (nextSetProxyImpl) {
            const impl = nextSetProxyImpl
            nextSetProxyImpl = null
            await impl(config)
          }
        })
      }
      sessions.set(partitionId, sess)
    }
    return sess
  }

  const safeStorage = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((plain: string) => Buffer.from(`enc:${plain}`, 'utf8')),
    decryptString: vi.fn((buf: Buffer) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('enc:')) {
        throw new Error('Invalid ciphertext')
      }
      return text.slice(4)
    })
  }

  const netFetch = vi.fn(async () => new Response('ok', { status: 200 }))

  let netRequestMode: 'ok' | 'error' = 'error'
  const netRequest = vi.fn((_options: unknown) => {
    const listeners: Record<string, (...args: any[]) => void> = {}
    const request: any = {
      on(event: string, listener: (...args: any[]) => void) {
        listeners[event] = listener
        return request
      },
      end() {
        if (netRequestMode === 'ok') {
          listeners.response?.({ statusCode: 204, on: () => undefined })
        } else {
          listeners.error?.(new Error('proxy connect failed'))
        }
      },
      abort() {}
    }
    return request
  })

  let nextLoadUrlImpl: ((url: string) => Promise<void>) | null = null
  const loadedUrls: string[] = []

  class MockWebContents extends SimpleEmitter {
    readonly session: MockSession
    private destroyed = false
    private currentUrl = ''
    private currentTitle = ''
    private loading = false
    private webrtcPolicy = 'default'
    readonly debugger = {
      isAttached: vi.fn(() => false),
      attach: vi.fn(),
      detach: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      sendCommand: vi.fn()
    }
    readonly navigationHistory = {
      canGoBack: vi.fn(() => false),
      canGoForward: vi.fn(() => false),
      goBack: vi.fn()
    }
    setUserAgent = vi.fn()
    setWindowOpenHandler = vi.fn()
    reload = vi.fn()
    capturePage = vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,' }))
    loadURL = vi.fn(async (url: string) => {
      loadedUrls.push(url)
      this.currentUrl = url
      if (nextLoadUrlImpl) {
        const impl = nextLoadUrlImpl
        nextLoadUrlImpl = null
        await impl(url)
      }
    })

    constructor(sess: MockSession) {
      super()
      this.session = sess
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    isCrashed(): boolean {
      return false
    }

    close(): void {
      this.destroyed = true
      this.emit('destroyed')
    }

    getURL(): string {
      return this.currentUrl
    }

    getTitle(): string {
      return this.currentTitle
    }

    isLoading(): boolean {
      return this.loading
    }

    setWebRTCIPHandlingPolicy(policy: string): void {
      this.webrtcPolicy = policy
    }

    getWebRTCIPHandlingPolicy(): string {
      return this.webrtcPolicy
    }
  }

  class MockWebContentsView {
    readonly webContents: MockWebContents
    setBounds = vi.fn()

    constructor(options?: { webPreferences?: { session?: MockSession } }) {
      const sess = options?.webPreferences?.session ?? getOrCreateSession('default')
      this.webContents = new MockWebContents(sess)
    }
  }

  return {
    appEmitter,
    powerMonitorEmitter,
    protocolHandlers,
    sessions,
    getOrCreateSession,
    setNextSetProxyImpl(fn: ((config: unknown) => Promise<void>) | null) {
      nextSetProxyImpl = fn
    },
    setNextLoadUrlImpl(fn: ((url: string) => Promise<void>) | null) {
      nextLoadUrlImpl = fn
    },
    safeStorage,
    netFetch,
    netRequest,
    setNetRequestMode(mode: 'ok' | 'error') { netRequestMode = mode },
    loadedUrls,
    MockWebContentsView,
    reset() {
      appEmitter.removeAllListeners()
      powerMonitorEmitter.removeAllListeners()
      protocolHandlers.clear()
      sessions.clear()
      nextSetProxyImpl = null
      nextLoadUrlImpl = null
      loadedUrls.length = 0
      safeStorage.isEncryptionAvailable.mockReset().mockReturnValue(true)
      safeStorage.encryptString
        .mockReset()
        .mockImplementation((plain: string) => Buffer.from(`enc:${plain}`, 'utf8'))
      safeStorage.decryptString.mockReset().mockImplementation((buf: Buffer) => {
        const text = buf.toString('utf8')
        if (!text.startsWith('enc:')) {
          throw new Error('Invalid ciphertext')
        }
        return text.slice(4)
      })
      netFetch.mockReset().mockResolvedValue(new Response('ok', { status: 200 }))
      netRequest.mockClear()
      netRequestMode = 'error'
    }
  }
})

vi.mock('electron', () => ({
  app: {
    getName: () => 'tk-money-ade',
    on: (event: string, listener: (...args: unknown[]) => void) =>
      mockState.appEmitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      mockState.appEmitter.removeListener(event, listener)
  },
  powerMonitor: {
    on: (event: string, listener: (...args: unknown[]) => void) =>
      mockState.powerMonitorEmitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      mockState.powerMonitorEmitter.removeListener(event, listener)
  },
  session: {
    fromPartition: (partitionId: string) => mockState.getOrCreateSession(partitionId)
  },
  WebContentsView: mockState.MockWebContentsView,
  safeStorage: mockState.safeStorage,
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: (scheme: string, handler: (request: Request) => Response | Promise<Response>) => {
      mockState.protocolHandlers.set(scheme, handler)
    }
  },
  net: {
    fetch: mockState.netFetch,
    request: mockState.netRequest
  }
}))

import type { BrowserWindow } from 'electron'
import {
  AccountBrowserManager,
  parseAndValidateProxy
} from '../browser/account-browser-manager'
import {
  MEDIA_SCHEME,
  allowMediaPath,
  clearAllowedMediaPathsForTest,
  installMediaProtocolHandler,
  isPathAllowedForMedia,
  setAllowedMediaRoots,
  validateShellOpenPath
} from '../media-protocol'
import { SecretsStore } from '../secrets'

function makeAccount(overrides: Partial<AccountTrack> = {}): AccountTrack {
  return {
    id: overrides.id ?? 'acc_1',
    projectId: overrides.projectId ?? 'proj_1',
    name: overrides.name ?? 'Test Account',
    platform: overrides.platform ?? 'tiktok',
    accountKind: overrides.accountKind ?? 'tiktok_official',
    partitionId: overrides.partitionId ?? 'persist:acc_1',
    proxyUrl: overrides.proxyUrl ?? null,
    stage: overrides.stage ?? 'warmup',
    objectiveTitle: 'Warmup',
    objectiveTarget: 10,
    objectiveCurrent: 0,
    objectiveUnit: 'posts',
    dailyPublishLimit: 3,
    minPublishIntervalMin: 60,
    dailyBudgetUsd: 0,
    capabilities: {
      canBrowse: true,
      canPublish: true,
      canAttachProduct: false,
      canAutoPublish: false,
      canSpendAds: false
    },
    statusLight: 'idle',
    landingUrlOverride: overrides.landingUrlOverride ?? null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  }
}

function makeMockWindow() {
  const attachedViews = new Set<unknown>()
  const addChildView = vi.fn((view: unknown) => {
    attachedViews.add(view)
  })
  const removeChildView = vi.fn((view: unknown) => {
    attachedViews.delete(view)
  })
  const send = vi.fn()
  const win = {
    isDestroyed: vi.fn(() => false),
    contentView: {
      addChildView,
      removeChildView
    },
    webContents: {
      isDestroyed: vi.fn(() => false),
      send
    }
  }
  return {
    win: win as unknown as BrowserWindow,
    addChildView,
    removeChildView,
    send,
    attachedViews
  }
}

const DEFAULT_BOUNDS: BrowserBounds = { x: 0, y: 0, width: 1200, height: 800 }

describe('Main Security & Browser Regression Suite', () => {
  const tempDirs: string[] = []
  const origFallbackEnv = process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK

  function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ade-sec-test-'))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    mockState.reset()
    clearAllowedMediaPathsForTest()
    delete process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK
  })

  afterEach(() => {
    clearAllowedMediaPathsForTest()
    if (origFallbackEnv === undefined) {
      delete process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK
    } else {
      process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK = origFallbackEnv
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('Bug 3a: ade-media:// allowlist boundary (isPathAllowedForMedia & protocol handler)', () => {
    it('allows files strictly inside allowed roots and blocks arbitrary files and sibling prefix traps', () => {
      const dataDir =
        process.platform === 'win32' ? 'C:\\ade-data' : '/tmp/ade-data'
      const siblingEvilDir =
        process.platform === 'win32' ? 'C:\\ade-data-evil' : '/tmp/ade-data-evil'
      const systemFile =
        process.platform === 'win32'
          ? 'C:\\Windows\\System32\\secret.mp4'
          : '/etc/secret.mp4'

      setAllowedMediaRoots([dataDir])

      expect(isPathAllowedForMedia(join(dataDir, 'clip.mp4'))).toBe(true)
      expect(isPathAllowedForMedia(join(dataDir, 'benchmarks', 'bm_1', 'frame.png'))).toBe(true)

      if (process.platform === 'win32') {
        expect(isPathAllowedForMedia('c:\\ADE-DATA\\Sub\\Clip.MP4')).toBe(true)
      }

      // Sibling prefix trap must be blocked!
      expect(isPathAllowedForMedia(join(siblingEvilDir, 'a.mp4'))).toBe(false)
      // Traversal out of root must be blocked!
      expect(isPathAllowedForMedia(join(dataDir, '..', 'ade-data-evil', 'a.mp4'))).toBe(false)
      // Arbitrary system file must be blocked!
      expect(isPathAllowedForMedia(systemFile)).toBe(false)
      // Root directory itself is not strictly inside
      expect(isPathAllowedForMedia(dataDir)).toBe(false)
      // Empty / relative paths blocked
      expect(isPathAllowedForMedia('')).toBe(false)
      expect(isPathAllowedForMedia('clip.mp4')).toBe(false)
    })

    it('allows explicitly permitted files outside allowed roots without exposing sibling files', () => {
      const pickedFile =
        process.platform === 'win32'
          ? 'D:\\user-footage\\shoot-01.mp4'
          : '/var/user-footage/shoot-01.mp4'
      const unpickedSibling =
        process.platform === 'win32'
          ? 'D:\\user-footage\\private-02.mp4'
          : '/var/user-footage/private-02.mp4'

      allowMediaPath(pickedFile)

      expect(isPathAllowedForMedia(pickedFile)).toBe(true)
      if (process.platform === 'win32') {
        expect(isPathAllowedForMedia(pickedFile.toUpperCase())).toBe(true)
      }
      expect(isPathAllowedForMedia(unpickedSibling)).toBe(false)
    })

    it('protocol handler returns 403 for existing media files outside allowlist and serves allowed ones', async () => {
      const rootDir = createTempDir()
      const outsideDir = createTempDir()
      const allowedVideo = join(rootDir, 'inside.mp4')
      const outsideVideo = join(outsideDir, 'outside.mp4')
      writeFileSync(allowedVideo, 'fake-mp4')
      writeFileSync(outsideVideo, 'fake-mp4')

      setAllowedMediaRoots([rootDir])
      installMediaProtocolHandler()

      const handler = mockState.protocolHandlers.get(MEDIA_SCHEME)
      expect(handler).toBeDefined()

      const blockedReq = new Request(
        `${MEDIA_SCHEME}://local?path=${encodeURIComponent(outsideVideo)}`
      )
      const blockedRes = await handler!(blockedReq)
      expect(blockedRes.status).toBe(403)
      expect(await blockedRes.text()).toContain('Media path outside allowed workspace/assets')
      expect(mockState.netFetch).not.toHaveBeenCalled()

      const allowedReq = new Request(
        `${MEDIA_SCHEME}://local?path=${encodeURIComponent(allowedVideo)}`
      )
      const allowedRes = await handler!(allowedReq)
      expect(allowedRes.status).toBe(200)
      expect(mockState.netFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('Bug 3b: validateShellOpenPath executable/script blocklist', () => {
    it('blocks dangerous executable and script extensions when revealInFolder is false', () => {
      const base = process.platform === 'win32' ? 'C:\\Downloads' : '/tmp/downloads'
      const blockedFiles = [
        'installer.exe',
        'RUN.EXE',
        'script.bat',
        'launch.cmd',
        'exploit.ps1',
        'payload.vbs',
        'setup.msi',
        'helper.sh',
        'shortcut.lnk',
        'evil.jar',
        'tricky.exe.'
      ]

      for (const fileName of blockedFiles) {
        expect(() => validateShellOpenPath(join(base, fileName), false)).toThrow(
          '安全策略禁止直接执行该类型文件，请改用「在文件夹中显示」'
        )
      }
    })

    it('allows media files, directories, and revealInFolder=true even for executables', () => {
      const base = process.platform === 'win32' ? 'C:\\Workspace' : '/tmp/workspace'

      expect(() => validateShellOpenPath(join(base, 'output.mp4'), false)).not.toThrow()
      expect(() => validateShellOpenPath(join(base, 'cover.png'), false)).not.toThrow()
      expect(() => validateShellOpenPath(join(base, 'jianying-draft'), false)).not.toThrow()

      // revealInFolder=true only opens file explorer, never executes
      expect(() => validateShellOpenPath(join(base, 'installer.exe'), true)).not.toThrow()
      expect(() => validateShellOpenPath(join(base, 'script.ps1'), true)).not.toThrow()
    })

    it('rejects empty and relative paths', () => {
      expect(() => validateShellOpenPath('', false)).toThrow()
      expect(() => validateShellOpenPath('   ', true)).toThrow()
      expect(() => validateShellOpenPath('relative/video.mp4', false)).toThrow()
      expect(() => validateShellOpenPath('relative/tool.exe', true)).toThrow()
    })
  })

  describe('Bug 4: SecretsStore refuses silent Base64 plaintext fallback', () => {
    it('throws and does NOT create or write secrets file when safeStorage encryption is unavailable', () => {
      const dir = createTempDir()
      const secretsFile = join(dir, 'secrets.json')
      mockState.safeStorage.isEncryptionAvailable.mockReturnValue(false)

      const store = new SecretsStore(secretsFile)

      expect(() => store.set('tiktok_api_key', 'super-secret-token')).toThrow(
        '系统钥匙串加密不可用（safeStorage 不可用），已拒绝以明文方式落盘保存密钥。'
      )
      expect(existsSync(secretsFile)).toBe(false)
      expect(store.has('tiktok_api_key')).toBe(false)
    })

    it('encrypts and persists when safeStorage encryption is available', () => {
      const dir = createTempDir()
      const secretsFile = join(dir, 'secrets.json')
      mockState.safeStorage.isEncryptionAvailable.mockReturnValue(true)

      const store = new SecretsStore(secretsFile)
      store.set('tiktok_api_key', 'super-secret-token')

      expect(mockState.safeStorage.encryptString).toHaveBeenCalledWith('super-secret-token')
      expect(existsSync(secretsFile)).toBe(true)

      const saved = JSON.parse(readFileSync(secretsFile, 'utf8')) as {
        entries: Record<string, { encrypted: boolean; value: string }>
      }
      expect(saved.entries.tiktok_api_key.encrypted).toBe(true)
      expect(store.getPlaintext('tiktok_api_key')).toBe('super-secret-token')
    })

    it('only allows plaintext fallback when ADE_ALLOW_INSECURE_SECRETS_FALLBACK=1 is explicitly set', () => {
      const dir = createTempDir()
      const secretsFile = join(dir, 'secrets.json')
      mockState.safeStorage.isEncryptionAvailable.mockReturnValue(false)
      process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK = '1'

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const store = new SecretsStore(secretsFile)
        store.set('dev_key', 'dev-secret')

        expect(existsSync(secretsFile)).toBe(true)
        expect(store.getPlaintext('dev_key')).toBe('dev-secret')
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('caches decrypted plaintext in memory so repeated reads hit safeStorage once per process', () => {
      const dir = createTempDir()
      const secretsFile = join(dir, 'secrets.json')
      mockState.safeStorage.isEncryptionAvailable.mockReturnValue(true)
      const writer = new SecretsStore(secretsFile)
      writer.set('DEEPSEEK_API_KEY', 'sk-test')
      mockState.safeStorage.decryptString.mockClear()

      // set() already has the plaintext in hand; reading back must not ask the keychain.
      expect(writer.getPlaintext('DEEPSEEK_API_KEY')).toBe('sk-test')
      expect(mockState.safeStorage.decryptString).not.toHaveBeenCalled()

      // A fresh instance simulates the next app run: the first read goes through
      // safeStorage once, later reads reuse the in-memory cache.
      const store = new SecretsStore(secretsFile)
      expect(store.getPlaintext('DEEPSEEK_API_KEY')).toBe('sk-test')
      expect(store.getPlaintext('DEEPSEEK_API_KEY')).toBe('sk-test')
      expect(store.getPlaintext('DEEPSEEK_API_KEY')).toBe('sk-test')
      expect(mockState.safeStorage.decryptString).toHaveBeenCalledTimes(1)
    })

    it('keeps the memory cache coherent across set/delete and does not cache decrypt failures', () => {
      const dir = createTempDir()
      const secretsFile = join(dir, 'secrets.json')
      mockState.safeStorage.isEncryptionAvailable.mockReturnValue(true)
      const store = new SecretsStore(secretsFile)
      store.set('DEEPSEEK_API_KEY', 'first')
      mockState.safeStorage.decryptString.mockClear()

      store.set('DEEPSEEK_API_KEY', 'second')
      expect(store.getPlaintext('DEEPSEEK_API_KEY')).toBe('second')
      expect(mockState.safeStorage.decryptString).not.toHaveBeenCalled()

      store.delete('DEEPSEEK_API_KEY')
      expect(store.getPlaintext('DEEPSEEK_API_KEY')).toBeNull()

      const seeded = new SecretsStore(secretsFile)
      seeded.set('OTHER_KEY', 'value')

      const reader = new SecretsStore(secretsFile)
      mockState.safeStorage.decryptString.mockClear()
      mockState.safeStorage.decryptString.mockImplementationOnce(() => {
        throw new Error('keychain prompt denied')
      })
      expect(() => reader.getPlaintext('OTHER_KEY')).toThrow('keychain prompt denied')
      expect(reader.getPlaintext('OTHER_KEY')).toBe('value')
      expect(mockState.safeStorage.decryptString).toHaveBeenCalledTimes(2)
    })
  })

  describe('Bug 5: AccountBrowserManager async attach() race condition', () => {
    it('never calls win.contentView.addChildView if hide() is called while setProxy is awaiting', async () => {
      let resolveSetProxy!: () => void
      const setProxyPromise = new Promise<void>((resolve) => {
        resolveSetProxy = resolve
      })
      mockState.setNextSetProxyImpl(() => setProxyPromise)

      const manager = new AccountBrowserManager()
      const { win, addChildView, attachedViews } = makeMockWindow()
      const account = makeAccount({ id: 'acc_race', partitionId: 'persist:acc_race' })

      try {
        const attachPromise = manager.attach(win, account, DEFAULT_BOUNDS)

        // User opens modal / switches tab and triggers hide() mid-flight before setProxy resolves
        manager.hide(win)

        resolveSetProxy()
        await attachPromise

        expect(addChildView).not.toHaveBeenCalled()
        expect(attachedViews.size).toBe(0)
      } finally {
        manager.destroyAll()
      }
    })

    it('keeps view detached if hide() is called while loadURL is awaiting', async () => {
      let resolveLoadUrl!: () => void
      let markLoadUrlStarted!: () => void
      const loadUrlStarted = new Promise<void>((resolve) => {
        markLoadUrlStarted = resolve
      })
      const loadUrlPromise = new Promise<void>((resolve) => {
        resolveLoadUrl = resolve
      })
      mockState.setNextLoadUrlImpl(() => {
        markLoadUrlStarted()
        return loadUrlPromise
      })

      const manager = new AccountBrowserManager()
      const { win, addChildView, removeChildView, send, attachedViews } = makeMockWindow()
      const account = makeAccount({ id: 'acc_load_race', partitionId: 'persist:acc_load_race' })

      try {
        const attachPromise = manager.attach(win, account, DEFAULT_BOUNDS, 'https://example.com')

        // Deterministically wait until view has been attached and loadURL has started
        await loadUrlStarted
        expect(addChildView).toHaveBeenCalledTimes(1)
        expect(attachedViews.size).toBe(1)

        manager.hide(win)

        resolveLoadUrl()
        await attachPromise

        expect(removeChildView).toHaveBeenCalledTimes(1)
        expect(attachedViews.size).toBe(0)
        expect(send).not.toHaveBeenCalled()
      } finally {
        manager.destroyAll()
      }
    })

    it('prevents an older slow attach() from stealing z-order from a newer attach()', async () => {
      let resolveSlowProxy!: () => void
      const slowProxyPromise = new Promise<void>((resolve) => {
        resolveSlowProxy = resolve
      })
      mockState.setNextSetProxyImpl(() => slowProxyPromise)

      const manager = new AccountBrowserManager()
      const { win, addChildView, attachedViews } = makeMockWindow()
      const accSlow = makeAccount({ id: 'acc_slow', partitionId: 'persist:acc_slow' })
      const accFast = makeAccount({ id: 'acc_fast', partitionId: 'persist:acc_fast' })

      try {
        const slowAttach = manager.attach(win, accSlow, DEFAULT_BOUNDS)
        const fastAttach = manager.attach(win, accFast, DEFAULT_BOUNDS)

        await fastAttach
        expect(addChildView).toHaveBeenCalledTimes(1)
        expect(attachedViews.size).toBe(1)
        const activeViewAfterFast = [...attachedViews][0]

        resolveSlowProxy()
        await slowAttach

        // Slow attach must not have added its view or replaced the fast account view
        expect(addChildView).toHaveBeenCalledTimes(1)
        expect([...attachedViews]).toEqual([activeViewAfterFast])
      } finally {
        manager.destroyAll()
      }
    })
  })

  describe('Landing URL scheme', () => {
    it('rejects javascript: and file: overrides before loadURL, and still loads http(s) and the empty default', async () => {
      const manager = new AccountBrowserManager()
      const { win } = makeMockWindow()
      try {
        await expect(
          manager.attach(
            win,
            makeAccount({
              id: 'acc_js',
              partitionId: 'persist:acc_js',
              platform: 'x',
              accountKind: 'x_profile',
              landingUrlOverride: 'javascript:alert(1)'
            }),
            DEFAULT_BOUNDS
          )
        ).rejects.toThrow(/仅允许 http\/https/)
        await expect(
          manager.attach(
            win,
            makeAccount({
              id: 'acc_file',
              partitionId: 'persist:acc_file',
              platform: 'xiaohongshu',
              accountKind: 'xiaohongshu_profile',
              landingUrlOverride: 'file:///etc/passwd'
            }),
            DEFAULT_BOUNDS
          )
        ).rejects.toThrow(/仅允许 http\/https/)
        expect(mockState.loadedUrls.some((url) => /^(javascript|file):/i.test(url))).toBe(false)

        mockState.loadedUrls.length = 0
        const httpsState = await manager.attach(
          win,
          makeAccount({
            id: 'acc_https',
            partitionId: 'persist:acc_https',
            platform: 'x',
            accountKind: 'x_profile',
            landingUrlOverride: 'https://example.com/owner-page'
          }),
          DEFAULT_BOUNDS
        )
        expect(mockState.loadedUrls).toEqual(['https://example.com/owner-page'])
        expect(httpsState.url).toBe('https://example.com/owner-page')

        mockState.loadedUrls.length = 0
        await manager.attach(
          win,
          makeAccount({
            id: 'acc_blank',
            partitionId: 'persist:acc_blank',
            platform: 'x',
            accountKind: 'x_profile',
            landingUrlOverride: null
          }),
          DEFAULT_BOUNDS
        )
        expect(mockState.loadedUrls).toEqual(['about:blank'])

        mockState.loadedUrls.length = 0
        await manager.attach(
          win,
          makeAccount({
            id: 'acc_tiktok_default',
            partitionId: 'persist:acc_tiktok_default',
            platform: 'tiktok',
            landingUrlOverride: '   '
          }),
          DEFAULT_BOUNDS
        )
        expect(mockState.loadedUrls).toEqual(['https://seller-id.tiktok.com'])
      } finally {
        manager.destroyAll()
      }
    })
  })

  describe('Bug 6: Proxy authentication handling (parseAndValidateProxy & app login event)', () => {
    it('rejects authenticated SOCKS proxies with a clear error message', () => {
      const expectedMsg =
        'Chromium/Electron 原生不支持带用户名密码的 SOCKS 代理，请改用 HTTP(S) 代理或配置本地无鉴权转发端口'

      expect(() => parseAndValidateProxy('socks5://user:pass@1.2.3.4:1080')).toThrow(expectedMsg)
      expect(() => parseAndValidateProxy('socks5h://user:pass@1.2.3.4:1080')).toThrow(expectedMsg)
      expect(() => parseAndValidateProxy('socks4://user@1.2.3.4:1080')).toThrow(expectedMsg)
      expect(() => parseAndValidateProxy('socks://user:pass@1.2.3.4:1080')).toThrow(expectedMsg)
    })

    it('strips credentials and extracts decoded username/password for HTTP(S) proxies', () => {
      expect(parseAndValidateProxy('http://alice:s3cr3t@1.2.3.4:8080')).toEqual({
        proxyRules: 'http://1.2.3.4:8080',
        auth: { username: 'alice', password: 's3cr3t' }
      })

      expect(parseAndValidateProxy('https://alice%40co:p%40ss%3A1@proxy.example.com:8443')).toEqual({
        proxyRules: 'https://proxy.example.com:8443',
        auth: { username: 'alice@co', password: 'p@ss:1' }
      })

      expect(parseAndValidateProxy('alice:s3cr3t@1.2.3.4:8080')).toEqual({
        proxyRules: 'http://1.2.3.4:8080',
        auth: { username: 'alice', password: 's3cr3t' }
      })
    })

    it('allows unauthenticated SOCKS/HTTP proxies and empty/null values', () => {
      expect(parseAndValidateProxy('socks5://127.0.0.1:7890')).toEqual({
        proxyRules: 'socks5://127.0.0.1:7890',
        auth: null
      })
      expect(parseAndValidateProxy('http://127.0.0.1:8080')).toEqual({
        proxyRules: 'http://127.0.0.1:8080',
        auth: null
      })
      expect(parseAndValidateProxy(null)).toEqual({ proxyRules: null, auth: null })
      expect(parseAndValidateProxy('   ')).toEqual({ proxyRules: null, auth: null })
    })

    it('strips credentials before setProxy and answers app login events for matching proxy partition', async () => {
      const manager = new AccountBrowserManager()
      const { win } = makeMockWindow()
      const account = makeAccount({
        id: 'acc_proxy',
        partitionId: 'persist:acc_proxy',
        proxyUrl: 'http://alice:s3cr3t@1.2.3.4:8080'
      })

      try {
        const state = await manager.attach(win, account, DEFAULT_BOUNDS)
        const sess = mockState.getOrCreateSession('persist:acc_proxy')

        expect(sess.setProxy).toHaveBeenCalledWith({ proxyRules: 'http://1.2.3.4:8080' })
        expect(state.proxyApplied).toBe('http://1.2.3.4:8080')

        // Simulate Electron 'login' event for proxy auth on this partition
        const event = { preventDefault: vi.fn() }
        const callback = vi.fn()
        const matchingWebContents = {
          session: sess,
          isDestroyed: () => false
        }
        mockState.appEmitter.emit('login', event, matchingWebContents, {}, { isProxy: true }, callback)

        expect(event.preventDefault).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith('alice', 's3cr3t')

        // Non-proxy login event must be ignored
        const nonProxyEvent = { preventDefault: vi.fn() }
        const nonProxyCallback = vi.fn()
        mockState.appEmitter.emit(
          'login',
          nonProxyEvent,
          matchingWebContents,
          {},
          { isProxy: false },
          nonProxyCallback
        )
        expect(nonProxyEvent.preventDefault).not.toHaveBeenCalled()
        expect(nonProxyCallback).not.toHaveBeenCalled()

        // Different partition session must be ignored
        const otherSessionEvent = { preventDefault: vi.fn() }
        const otherSessionCallback = vi.fn()
        mockState.appEmitter.emit(
          'login',
          otherSessionEvent,
          { session: mockState.getOrCreateSession('persist:other'), isDestroyed: () => false },
          {},
          { isProxy: true },
          otherSessionCallback
        )
        expect(otherSessionEvent.preventDefault).not.toHaveBeenCalled()
        expect(otherSessionCallback).not.toHaveBeenCalled()
      } finally {
        manager.destroyAll()
      }

      // After destroyAll(), the app 'login' listener must be removed
      expect(mockState.appEmitter.listenerCount('login')).toBe(0)
    })
  })
})

describe('BR-01/03 browser reliability, proxy status and account leases', () => {
  it('returns a failed navigation receipt (not a silent success) when loadURL rejects', async () => {
    mockState.setNextLoadUrlImpl(async () => {
      const err = new Error('net::ERR_NAME_NOT_RESOLVED') as Error & { code?: string }
      err.code = 'ERR_NAME_NOT_RESOLVED'
      throw err
    })
    const manager = new AccountBrowserManager()
    const { win } = makeMockWindow()
    try {
      const state = await manager.attach(
        win,
        makeAccount({ id: 'acc_nav_fail', partitionId: 'persist:acc_nav_fail' }),
        DEFAULT_BOUNDS,
        'https://missing.example.test/'
      )
      expect(state.navigation?.status).toBe('failed')
      expect(state.navigation?.errorCode).toBe('ERR_NAME_NOT_RESOLVED')
      expect(state.navigation?.pageRevision).toBeUndefined()
    } finally {
      manager.destroyAll()
    }
  })

  it('records a loaded receipt with final URL and page revision on success', async () => {
    const manager = new AccountBrowserManager()
    const { win } = makeMockWindow()
    try {
      const state = await manager.attach(
        win,
        makeAccount({ id: 'acc_nav_ok', partitionId: 'persist:acc_nav_ok' }),
        DEFAULT_BOUNDS,
        'https://example.com/home'
      )
      expect(state.navigation?.status).toBe('loaded')
      expect(state.navigation?.finalUrl).toBe('https://example.com/home')
      expect(state.navigation?.pageRevision).toBeTruthy()
    } finally {
      manager.destroyAll()
    }
  })

  it('reports proxy configured/applied state without pretending connectivity is verified', async () => {
    const manager = new AccountBrowserManager()
    const { win } = makeMockWindow()
    try {
      const account = makeAccount({
        id: 'acc_proxy_state',
        partitionId: 'persist:acc_proxy_state',
        proxyUrl: 'http://1.2.3.4:8080'
      })
      const state = await manager.attach(win, account, DEFAULT_BOUNDS)
      expect(state.proxyApplied).toBe('http://1.2.3.4:8080')
      expect(state.proxyStatus?.configured).toBe(true)
      expect(state.proxyStatus?.state).toBe('applied')
      expect(state.proxyStatus?.verifiedAt).toBeNull()
    } finally {
      manager.destroyAll()
    }
  })

  it('never evicts a leased account view and releases the lock only on releaseLease', async () => {
    const manager = new AccountBrowserManager(2)
    const { win } = makeMockWindow()
    try {
      const first = makeAccount({ id: 'acc_lease_1', partitionId: 'persist:acc_lease_1' })
      await manager.attach(win, first, DEFAULT_BOUNDS)
      const lease = manager.acquireLease(first.id, 60_000)
      expect(manager.hasActiveLease(first.id)).toBe(true)

      const second = makeAccount({ id: 'acc_lease_2', partitionId: 'persist:acc_lease_2' })
      await manager.attach(win, second, DEFAULT_BOUNDS)
      const third = makeAccount({ id: 'acc_lease_3', partitionId: 'persist:acc_lease_3' })
      await manager.attach(win, third, DEFAULT_BOUNDS)

      // The leased first view must survive LRU pressure.
      expect(manager.getState(first.id)).not.toBeNull()
      expect(manager.hasActiveLease(first.id)).toBe(true)

      const released = manager.releaseLease(lease.leaseId)
      expect(released.released).toBe(true)
      expect(manager.hasActiveLease(first.id)).toBe(false)
      expect(manager.releaseLease(lease.leaseId).alreadyReleased).toBe(true)
    } finally {
      manager.destroyAll()
    }
  })

  it('does not call an applied proxy verified until the probe succeeds (and reports failures)', async () => {
    const manager = new AccountBrowserManager()
    const { win } = makeMockWindow()
    try {
      const account = makeAccount({
        id: 'acc_proxy_verify',
        partitionId: 'persist:acc_proxy_verify',
        proxyUrl: 'http://1.2.3.4:8080'
      })
      await manager.attach(win, account, DEFAULT_BOUNDS)
      mockState.setNetRequestMode('error')
      const failed = await manager.verifyProxyConnectivity(account.id, { probeUrl: 'https://example.com/generate_204' })
      expect(failed?.proxyStatus?.state).toBe('failed')
      expect(failed?.proxyStatus?.lastError).toBeTruthy()

      mockState.setNetRequestMode('ok')
      const verified = await manager.verifyProxyConnectivity(account.id, { probeUrl: 'https://example.com/generate_204' })
      expect(verified?.proxyStatus?.state).toBe('verified')
      expect(verified?.proxyStatus?.verifiedAt).toBeTruthy()
    } finally {
      manager.destroyAll()
    }
  })

})
