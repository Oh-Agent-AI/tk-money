import { isAbsolute, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import type {
  AccountTrack,
  Asset,
  Benchmark,
  BrowserBounds,
  CloneRunResult,
  Project,
  StoryboardBlueprint
} from '@shared/contracts'
import { IPC_CHANNELS, type FilePickerOptions, type WindowChromeState } from '@shared/ipc'
import { AccountBrowserManager, parseAndValidateProxy } from './browser/account-browser-manager'
import {
  allowMediaPath,
  installMediaProtocolHandler,
  registerMediaScheme,
  setAllowedMediaRoots,
  validateShellOpenPath
} from './media-protocol'
import { SecretsStore } from './secrets'
import { UtilityBridge, type UtilityStatusEvent } from './utility-bridge'

registerMediaScheme()

let mainWindow: BrowserWindow | null = null
let utilityBridge: UtilityBridge | null = null
let browserManager: AccountBrowserManager | null = null
let secretsStore: SecretsStore | null = null

function sendUtilityStatus(status: UtilityStatusEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return
  }
  mainWindow.webContents.send(IPC_CHANNELS.EVENT_UTILITY_STATUS, status)
}

function sendAgentSessionEvent(record: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return
  }
  mainWindow.webContents.send(IPC_CHANNELS.EVENT_AGENT_SESSION, record)
}

function sendAgentSessionStatus(record: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return
  }
  mainWindow.webContents.send(IPC_CHANNELS.EVENT_AGENT_SESSION_STATUS, record)
}

// Only the app's own origin may navigate the main window. The preload re-runs
// on every navigation, so a stray navigation to remote content would hand the
// full `window.ade` privileged IPC surface to that page.
function isAllowedMainWindowUrl(url: string): boolean {
  if (url === 'about:blank' || url.startsWith('devtools://')) {
    return true
  }
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl && url.startsWith(devUrl)) {
    return true
  }
  return url.startsWith('file://')
}

function getWindowChromeState(win: BrowserWindow | null): WindowChromeState {
  return {
    isMaximized: Boolean(win && !win.isDestroyed() && (win.isMaximized() || win.isFullScreen())),
    platform: process.platform
  }
}

function sendWindowChromeState(win: BrowserWindow): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) {
    return
  }
  win.webContents.send(IPC_CHANNELS.EVENT_WINDOW_STATE, getWindowChromeState(win))
}

function createMainWindow(): BrowserWindow {
  const isMac = process.platform === 'darwin'
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const }
      : { frame: false, thickFrame: true }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // Explicit subscriptions: the per-event-name overloads of `win.on` do not
  // accept a union of event names.
  const onWindowStateChange = (): void => sendWindowChromeState(win)
  win.on('maximize', onWindowStateChange)
  win.on('unmaximize', onWindowStateChange)
  win.on('enter-full-screen', onWindowStateChange)
  win.on('leave-full-screen', onWindowStateChange)

  win.once('ready-to-show', () => {
    win.show()
  })

  // Child windows would inherit these privileged webPreferences; the app has
  // no legitimate window.open use, so deny and keep everything in-window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    console.warn('[main] Blocked window.open attempt:', url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedMainWindowUrl(url)) {
      event.preventDefault()
      console.warn('[main] Blocked navigation attempt:', url)
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const loadPromise = devUrl
    ? win.loadURL(devUrl)
    : win.loadFile(join(__dirname, '../renderer/index.html'))
  loadPromise.catch((err: unknown) => {
    console.error('[main] Failed to load renderer window:', err)
  })

  return win
}

async function findAccountTrackFromUtility(
  bridge: UtilityBridge,
  accountTrackId: string
): Promise<AccountTrack> {
  // Try listing accounts directly first (if utility supports optional projectId)
  try {
    const directList = await bridge.call<AccountTrack[]>(IPC_CHANNELS.ACCOUNTS_LIST, {})
    if (Array.isArray(directList)) {
      const found = directList.find((item) => item.id === accountTrackId)
      if (found) {
        return found
      }
    }
  } catch {
    // Utility may require projectId; fall back to scanning projects below
  }

  const projects = await bridge.call<Project[]>(IPC_CHANNELS.PROJECTS_LIST)
  for (const project of projects) {
    const accounts = await bridge.call<AccountTrack[]>(IPC_CHANNELS.ACCOUNTS_LIST, {
      projectId: project.id
    })
    const found = accounts.find((item) => item.id === accountTrackId)
    if (found) {
      return found
    }
  }

  throw new Error(`AccountTrack not found: ${accountTrackId}`)
}

function allowLocalMediaIfAbsolute(candidate: unknown): void {
  if (typeof candidate !== 'string') {
    return
  }
  const trimmed = candidate.trim()
  if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return
  }
  if (isAbsolute(trimmed)) {
    allowMediaPath(trimmed)
  }
}

function registerBlueprintMediaPaths(blueprint: StoryboardBlueprint | null | undefined): void {
  if (!blueprint || !Array.isArray(blueprint.shots)) {
    return
  }
  for (const shot of blueprint.shots) {
    allowLocalMediaIfAbsolute(shot?.keyframePath)
    allowLocalMediaIfAbsolute(shot?.boundAssetPath)
  }
}

function registerBenchmarkMediaPaths(
  benchmark: Benchmark | null | undefined,
  blueprint?: StoryboardBlueprint | null
): void {
  if (benchmark) {
    allowLocalMediaIfAbsolute(benchmark.sourceUrl)
    if (benchmark.blueprintJson) {
      try {
        const parsed = JSON.parse(benchmark.blueprintJson) as StoryboardBlueprint
        registerBlueprintMediaPaths(parsed)
      } catch {
        // Ignore malformed blueprint JSON
      }
    }
  }
  if (blueprint) {
    registerBlueprintMediaPaths(blueprint)
  }
}

function registerIpcHandlers(
  bridge: UtilityBridge,
  manager: AccountBrowserManager,
  secrets: SecretsStore
): void {
  // 1. Utility-backed domain RPCs (forwarded directly to UtilityBridge)
  const forwardedChannels = [
    IPC_CHANNELS.PROJECTS_LIST,
    IPC_CHANNELS.PROJECT_COSTS_LIST,
    IPC_CHANNELS.PROJECT_COSTS_RECORD,
    IPC_CHANNELS.PROJECT_COSTS_RESERVATIONS_LIST,
    IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE,
    IPC_CHANNELS.PROJECT_COSTS_RESERVATION_SETTLE,
    IPC_CHANNELS.PROJECTS_SET_PRODUCTION_BUDGET,
    IPC_CHANNELS.PROJECTS_CREATE,
    IPC_CHANNELS.PROJECTS_SET_DIRECTORY,
    IPC_CHANNELS.SKUS_LIST,
    IPC_CHANNELS.SKUS_CREATE,
    IPC_CHANNELS.ACCOUNTS_LIST,
    IPC_CHANNELS.ACCOUNTS_CREATE,
    IPC_CHANNELS.ACCOUNTS_UPDATE_STAGE,
    IPC_CHANNELS.TASKS_LIST,
    IPC_CHANNELS.TASKS_CREATE,
    IPC_CHANNELS.TASKS_UPDATE,
    IPC_CHANNELS.TASKS_UPDATE_STATUS,
    IPC_CHANNELS.TASKS_TRANSITION,
    IPC_CHANNELS.TASKS_REVIEW,
    IPC_CHANNELS.TASKS_ASSEMBLE_CONTENT_PACKAGE,
    IPC_CHANNELS.TASKS_READ_CONTENT_PACKAGE,
    IPC_CHANNELS.TASKS_RUN_EXECUTOR,
    IPC_CHANNELS.TASKS_CANCEL_RUN,
    IPC_CHANNELS.TASKS_GET_RUN_LOG,
    IPC_CHANNELS.TASKS_LIST_RUNS,
    IPC_CHANNELS.EXECUTOR_CAPABILITIES,
    IPC_CHANNELS.RUNTIMES_DETECT,
    IPC_CHANNELS.RUNTIMES_GET_BINDINGS,
    IPC_CHANNELS.RUNTIMES_SET_BINDING,
    IPC_CHANNELS.RUNTIMES_TEST,
    IPC_CHANNELS.SPRINTS_LIST,
    IPC_CHANNELS.SPRINTS_CREATE,
    IPC_CHANNELS.SPRINTS_CLOSE,
    IPC_CHANNELS.SPRINTS_SNAPSHOTS,
    IPC_CHANNELS.PUBLISH_LIST,
    IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL,
    IPC_CHANNELS.PUBLISH_REGISTER,
    IPC_CHANNELS.WORKBENCH_SUMMARY,
    IPC_CHANNELS.APPROVALS_LIST,
    IPC_CHANNELS.APPROVALS_RESOLVE,
    IPC_CHANNELS.GUARDRAILS_CHECK,
    IPC_CHANNELS.AUDIT_LIST,
    IPC_CHANNELS.SKILLS_LIST,
    IPC_CHANNELS.TOOLS_LIST,
    IPC_CHANNELS.COORDINATOR_PLAN,
    IPC_CHANNELS.COORDINATOR_PREVIEW,
    IPC_CHANNELS.COORDINATOR_CONFIRM,
    IPC_CHANNELS.BOT_SEND,
    IPC_CHANNELS.BOT_ACT,
    IPC_CHANNELS.BOT_MESSAGES_LIST,
    IPC_CHANNELS.BOT_STATUS,
    IPC_CHANNELS.BOT_PAUSE,
    IPC_CHANNELS.BOT_PROFILE_GET,
    IPC_CHANNELS.BOT_PROFILE_UPDATE,
    IPC_CHANNELS.RUNTIMES_CLEAR_PROJECT_BINDING,
    IPC_CHANNELS.AGENT_SESSION_OPEN,
    IPC_CHANNELS.AGENT_SESSION_SEND,
    IPC_CHANNELS.AGENT_SESSION_ANSWER_PERMISSION,
    IPC_CHANNELS.AGENT_SESSION_CLOSE,
    IPC_CHANNELS.AGENT_SESSION_LIST,
    IPC_CHANNELS.AGENT_SESSION_EVENTS,
    IPC_CHANNELS.AGENT_SESSION_SUMMARIES,
    IPC_CHANNELS.AGENT_SESSION_RESUME,
    IPC_CHANNELS.AGENT_SESSION_REMOVE,
    IPC_CHANNELS.AGENT_SESSION_RENAME,
    IPC_CHANNELS.MEMORY_LIST,
    IPC_CHANNELS.MEMORY_ADD,
    IPC_CHANNELS.MEMORY_UPDATE,
    IPC_CHANNELS.MEMORY_REMOVE,
    IPC_CHANNELS.MEMORY_RECONFIRM,
    IPC_CHANNELS.SETTINGS_GET,
    IPC_CHANNELS.SETTINGS_UPDATE,
    IPC_CHANNELS.OKR_OVERVIEW,
    IPC_CHANNELS.OKR_SET_OBJECTIVE,
    IPC_CHANNELS.OKR_RECORD_METRIC,
    IPC_CHANNELS.OKR_EVALUATE,
    IPC_CHANNELS.OKR_UPDATE_KR,
    IPC_CHANNELS.OKR_CLOSE_CYCLE,
    IPC_CHANNELS.UTILITY_HEALTH
  ] as const

  const longRunningTimeouts: Partial<Record<string, number>> = {
    [IPC_CHANNELS.TASKS_RUN_EXECUTOR]: 660_000,
    [IPC_CHANNELS.COORDINATOR_PREVIEW]: 210_000,
    // 会话驱动的回合超时是 180 秒，桥多给 10 秒：界面不再先于会话报超时
    [IPC_CHANNELS.AGENT_SESSION_SEND]: 190_000,
    // 续接旧会话要把常驻进程重新拉起来（MiniMax Code 冷启动最慢，上限 90 秒）
    [IPC_CHANNELS.AGENT_SESSION_RESUME]: 120_000,
    // Bot 一条消息最多两个回合（理解 45 秒 + 计划 180 秒），再加常驻会话的首次启动
    // （MiniMax Code 冷启动最慢，上限 90 秒）
    [IPC_CHANNELS.BOT_SEND]: 330_000
  }

  for (const channel of forwardedChannels) {
    const channelTimeout = longRunningTimeouts[channel]
    ipcMain.handle(channel, (_event, payload) => bridge.call(channel, payload, channelTimeout))
  }

  // Media-bearing utility RPCs: register returned/imported local paths in ade-media:// allowlist
  ipcMain.handle(IPC_CHANNELS.ASSETS_LIST, async (_event, payload) => {
    const assets = await bridge.call<Asset[]>(IPC_CHANNELS.ASSETS_LIST, payload)
    if (Array.isArray(assets)) {
      for (const asset of assets) {
        allowLocalMediaIfAbsolute(asset?.filePath)
      }
    }
    return assets
  })

  ipcMain.handle(IPC_CHANNELS.ASSETS_IMPORT, async (_event, payload) => {
    const asset = await bridge.call<Asset>(IPC_CHANNELS.ASSETS_IMPORT, payload)
    allowLocalMediaIfAbsolute(asset?.filePath)
    return asset
  })

  ipcMain.handle(IPC_CHANNELS.BENCHMARKS_LIST, async (_event, payload) => {
    const benchmarks = await bridge.call<Benchmark[]>(IPC_CHANNELS.BENCHMARKS_LIST, payload)
    if (Array.isArray(benchmarks)) {
      for (const bm of benchmarks) {
        registerBenchmarkMediaPaths(bm)
      }
    }
    return benchmarks
  })

  ipcMain.handle(IPC_CHANNELS.BENCHMARKS_ANALYZE, async (_event, payload) => {
    const result = await bridge.call<{ benchmark: Benchmark; blueprint: StoryboardBlueprint }>(
      IPC_CHANNELS.BENCHMARKS_ANALYZE,
      payload
    )
    registerBenchmarkMediaPaths(result?.benchmark, result?.blueprint)
    return result
  })

  ipcMain.handle(IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT, async (_event, payload) => {
    const updated = await bridge.call<Benchmark>(IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT, payload)
    registerBenchmarkMediaPaths(updated)
    return updated
  })

  ipcMain.handle(IPC_CHANNELS.REPLICATION_RUN, async (_event, payload) => {
    const result = await bridge.call<CloneRunResult>(IPC_CHANNELS.REPLICATION_RUN, payload, 660_000)
    allowLocalMediaIfAbsolute(result?.mp4Path)
    allowLocalMediaIfAbsolute(result?.jianyingDraftDir)
    return result
  })

  // Proxy update: validate, persist in utility DB, and immediately re-apply to browser partition + WebRTC policy
  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY,
    async (_event, payload: { accountId: string; proxyUrl: string | null }) => {
      parseAndValidateProxy(payload?.proxyUrl ?? null)
      const updated = await bridge.call<AccountTrack>(IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY, payload)
      await manager.updateProxy(updated.id, updated.partitionId, updated.proxyUrl)
      return updated
    }
  )

  // 2. Main-owned browser sandbox controls
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_ATTACH,
    async (
      _event,
      payload: { accountTrackId: string; bounds: BrowserBounds; initialUrl?: string }
    ) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error('Main window is not available')
      }
      // Always fetch AccountTrack from trusted utility DB so partitionId & proxyUrl cannot be spoofed
      const account = await findAccountTrackFromUtility(bridge, payload.accountTrackId)
      return manager.attach(mainWindow, account, payload.bounds, payload.initialUrl)
    }
  )

  ipcMain.handle(IPC_CHANNELS.BROWSER_HIDE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      manager.hide(mainWindow)
    }
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_RESIZE, (_event, bounds: BrowserBounds) => {
    manager.resize(bounds)
  })

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_NAVIGATE,
    (_event, payload: { accountTrackId: string; url: string }) => {
      return manager.navigate(payload.accountTrackId, payload.url)
    }
  )

  ipcMain.handle(IPC_CHANNELS.BROWSER_GO_BACK, (_event, payload: { accountTrackId: string }) => {
    manager.goBack(payload.accountTrackId)
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_RELOAD, (_event, payload: { accountTrackId: string }) => {
    manager.reload(payload.accountTrackId)
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_GET_STATE, (_event, payload: { accountTrackId: string }) => {
    return manager.getState(payload.accountTrackId)
  })

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_CAPTURE_SCREENSHOT,
    (_event, payload: { accountTrackId: string }) => {
      return manager.captureScreenshot(payload.accountTrackId)
    }
  )

  // 3. Main-owned native dialogs & shell helpers
  ipcMain.handle(
    IPC_CHANNELS.DIALOG_PICK_FILES,
    async (_event, options?: FilePickerOptions): Promise<string[]> => {
      const isDirectory = Boolean(options?.directory)
      const properties: OpenDialogOptions['properties'] = isDirectory
        ? ['openDirectory', 'createDirectory']
        : ['openFile']
      if (options?.multiSelections) {
        properties.push('multiSelections')
      }
      const dialogOptions: OpenDialogOptions = {
        title: options?.title,
        filters: isDirectory ? undefined : options?.filters,
        properties
      }
      const result =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showOpenDialog(mainWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions)
      const filePaths = result.canceled ? [] : result.filePaths
      // 选目录时不加入媒体允许列表，避免把整棵任意目录暴露给 ade-media://
      if (!isDirectory) {
        for (const p of filePaths) {
          allowMediaPath(p)
        }
      }
      return filePaths
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.SHELL_OPEN_PATH,
    async (_event, payload: { targetPath: string; revealInFolder?: boolean }): Promise<void> => {
      const revealInFolder = Boolean(payload?.revealInFolder)
      validateShellOpenPath(payload?.targetPath ?? '', revealInFolder)
      if (revealInFolder) {
        shell.showItemInFolder(payload.targetPath)
        return
      }
      const errorMessage = await shell.openPath(payload.targetPath)
      if (errorMessage) {
        throw new Error(errorMessage)
      }
    }
  )

  // 4. Main-owned secrets (safeStorage - plaintext is NEVER exposed over IPC)
  ipcMain.handle(
    IPC_CHANNELS.SECRETS_SET,
    (_event, payload: { key: string; plaintext: string }) => {
      secrets.set(payload.key, payload.plaintext)
    }
  )

  ipcMain.handle(IPC_CHANNELS.SECRETS_HAS, (_event, payload: { key: string }) => {
    return secrets.has(payload.key)
  })

  ipcMain.handle(IPC_CHANNELS.SECRETS_DELETE, (_event, payload: { key: string }) => {
    secrets.delete(payload.key)
  })

  ipcMain.handle(IPC_CHANNELS.SECRETS_LIST_KEYS, () => {
    return secrets.listKeys()
  })

  // 5. Main-owned frameless window controls
  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize()
    }
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize()
      } else {
        mainWindow.maximize()
      }
    }
    return getWindowChromeState(mainWindow)
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close()
    }
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_GET_STATE, () => {
    return getWindowChromeState(mainWindow)
  })
}

void app.whenReady().then(() => {
  const dataDir = join(app.getPath('userData'), 'ade-data')
  const utilityPath = join(__dirname, 'utility.js')
  const skillsDir = join(app.getAppPath(), 'skills')

  setAllowedMediaRoots([dataDir])
  installMediaProtocolHandler()

  secretsStore = new SecretsStore(join(dataDir, 'secrets.json'))
  browserManager = new AccountBrowserManager()
  utilityBridge = new UtilityBridge({
    utilityPath,
    dataDir,
    skillsDir,
    onStatusChange: (status) => {
      sendUtilityStatus(status)
    },
    onAgentSessionEvent: (record) => {
      sendAgentSessionEvent(record)
    },
    onAgentSessionStatus: (record) => {
      sendAgentSessionStatus(record)
    }
  })

  registerIpcHandlers(utilityBridge, browserManager, secretsStore)
  utilityBridge.start()
  mainWindow = createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  browserManager?.destroyAll()
  utilityBridge?.dispose()
})
