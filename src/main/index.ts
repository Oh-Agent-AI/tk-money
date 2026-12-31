import { FEISHU_SECRET_RPC, feishuSecretKey, readFeishuConfig } from '../utility/feishu/config'
import { isAbsolute, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import type {
  AccountTrack,
  AgentRun,
  Asset,
  Benchmark,
  BrowserBounds,
  CloneRunResult,
  CreateAccountTrackInput,
  Project,
  StoryboardBlueprint,
  Task
} from '@shared/contracts'
import { IPC_CHANNELS, type FilePickerOptions, type UtilityStatusEvent, type WindowChromeState } from '@shared/ipc'
import { AccountBrowserManager } from './browser/account-browser-manager'
import { BrowserHarness, BrowserHarnessError } from './browser/browser-harness'
import {
  assertBrowserPageLease,
  claimBrowserPageLease,
  releaseBrowserPageLease,
  type BrowserPageResourceLeaseBinding
} from './browser/browser-page-lease-client'
import {
  proxyCredentialKey,
  readProxyCredential,
  sanitizeProxyForStorage,
  saveProxyCredential
} from './browser/proxy-credentials'
import {
  BROWSER_MAIN_RPC_METHODS,
  browserGrantTaskExecutionAllowed,
  BROWSER_INTERACTION_CAPABILITIES,
  RESEARCH_BROWSER_CAPABILITIES,
  type BrowserGrant,
  type BrowserLease,
  type BrowserToolName,
  type CreateBrowserGrantRequest
} from '@shared/browser-harness'
import {
  allowMediaPath,
  installMediaProtocolHandler,
  registerMediaScheme,
  setAllowedMediaRoots,
  validateShellOpenPath
} from './media-protocol'
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  DSH_CREDENTIAL_RPC_METHOD,
  normalizeDshBaseUrl
} from '@shared/dsh-credentials'
import { collectDshProvisionedCredentials } from './dsh-credentials'
import { EMPTY_DSH_MODEL_CAPABILITIES, validateDshModelCapabilities } from '@shared/dsh-model-capabilities'
import { readDshCapabilityFile, writeDshCapabilityFile } from '../utility/runtime/dsh-capability-file'
import { SecretsStore } from './secrets'
import { UtilityBridge } from './utility-bridge'

registerMediaScheme()

let mainWindow: BrowserWindow | null = null
let utilityBridge: UtilityBridge | null = null
let browserManager: AccountBrowserManager | null = null
let secretsStore: SecretsStore | null = null
let browserHarness: BrowserHarness | null = null

/** Main-side execution handles linked 1:1 to Utility-owned collab_resource_leases rows. */
const browserPageLeases = new Map<string, BrowserPageResourceLeaseBinding>()

async function releaseBrowserPageLeasesForGrant(grantId: string): Promise<void> {
  for (const [browserLeaseId, binding] of [...browserPageLeases.entries()]) {
    if (binding.grantId !== grantId) continue
    if (await releaseBrowserPageLease(utilityBridge, binding)) browserPageLeases.delete(browserLeaseId)
  }
}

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

function sendTeamChanged(hint: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return
  }
  mainWindow.webContents.send(IPC_CHANNELS.TEAM_CHANGED, hint)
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

function isTrustedRendererUrl(url: string): boolean {
  if (!url) return false
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl && url.startsWith(devUrl)) return true
  return url.startsWith('file://')
}

/** Every main-owned IPC handler goes through this check (sender + top frame). */
function assertTrustedIpcSender(event: Electron.IpcMainInvokeEvent): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error('IPC blocked: sender is not the app main window')
  }
  const frame = event.senderFrame
  if (!frame || !isTrustedRendererUrl(frame.url)) {
    throw new Error('IPC blocked: untrusted renderer frame')
  }
  const top = (frame as unknown as { top?: unknown }).top
  if (top && top !== frame) {
    throw new Error('IPC blocked: IPC from a subframe is not allowed')
  }
}

function handleIpc(
  channel: string,
  listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(event)
    return listener(event, ...args)
  })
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
    minWidth: 800,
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
      // Semantic browser views live in separate transparent host windows.
      // Revoke and close them with the app's only visible window so they do
      // not keep the app alive invisibly (especially on Windows).
      browserHarness?.dispose()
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
    IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_GET,
    IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_UPDATE,
    IPC_CHANNELS.PROJECT_ORCHESTRATOR_CONFIG_RESET,
    IPC_CHANNELS.PROJECT_NIGHT_SHIFT_GET,
    IPC_CHANNELS.PROJECT_NIGHT_SHIFT_SAVE,
    IPC_CHANNELS.PROJECT_MANAGER_ENABLED_GET,
    IPC_CHANNELS.PROJECT_MANAGER_ENABLED_SET,
    IPC_CHANNELS.PROJECT_MANAGER_EVENTS_BLOCKED,
    IPC_CHANNELS.PROJECT_MANAGER_EVENTS_RETRY,
    IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_GET,
    IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_CONFIRM,
    IPC_CHANNELS.PROJECT_COST_AUTHORIZATION_REVOKE,
    IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_GET,
    IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_SET,
    IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST,
    IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST,
    IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT,
    IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE,
    IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REJECT,
    IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE,
    IPC_CHANNELS.MANAGER_SETTINGS_GET,
    IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
    IPC_CHANNELS.MANAGER_EVENTS_LIST_MANUAL,
    IPC_CHANNELS.MANAGER_EVENT_RETRY,
    IPC_CHANNELS.PROJECTS_SET_PRODUCTION_BUDGET,
    IPC_CHANNELS.PROJECTS_CREATE,
    IPC_CHANNELS.PROJECTS_SET_DIRECTORY,
    IPC_CHANNELS.PROJECTS_GET_FEATURE_MAP,
    IPC_CHANNELS.SKUS_LIST,
    IPC_CHANNELS.SKUS_CREATE,
    IPC_CHANNELS.ACCOUNTS_UPDATE_STAGE,
    IPC_CHANNELS.TASKS_LIST,
    IPC_CHANNELS.TASKS_CREATE,
    IPC_CHANNELS.TASKS_UPDATE,
    IPC_CHANNELS.TASKS_UPDATE_STATUS,
    IPC_CHANNELS.TASKS_TRANSITION,
    IPC_CHANNELS.TASKS_REVIEW,
    IPC_CHANNELS.TASKS_SUBMIT_CANDIDATE,
    IPC_CHANNELS.TASKS_ASSEMBLE_CONTENT_PACKAGE,
    IPC_CHANNELS.TASKS_ASSEMBLE_ARTICLE_PACKAGE,
    IPC_CHANNELS.TASKS_READ_CONTENT_PACKAGE,
    IPC_CHANNELS.TASKS_RUN_EXECUTOR,
    IPC_CHANNELS.TASKS_CANCEL_RUN,
    IPC_CHANNELS.TASKS_RECONCILE_STOP,
    IPC_CHANNELS.TASKS_GET_RUN_LOG,
    IPC_CHANNELS.TASKS_LIST_RUNS,
    IPC_CHANNELS.TASKS_COLLABORATION_SUMMARY,
    IPC_CHANNELS.TASKS_STOP_SUMMARIES,
    IPC_CHANNELS.TASKS_CANDIDATE_CHECK_SUMMARIES,
    IPC_CHANNELS.TASKS_BOARD_SUMMARIES,
    IPC_CHANNELS.TASKS_WORK_CONTEXT,
    IPC_CHANNELS.TASKS_PLAN_CHANGE_HISTORY,
    IPC_CHANNELS.TASKS_TIMELINE,
    IPC_CHANNELS.TASKS_HANDOFF,
    IPC_CHANNELS.TEAM_MEMBERS,
    IPC_CHANNELS.TEAM_LIST,
    IPC_CHANNELS.TEAM_DELEGATION_OVERVIEW,
    IPC_CHANNELS.TEAM_PROMOTE_DELEGATION_TO_TASK,
    IPC_CHANNELS.ASSETS_SAVE_MESSAGE_DRAFT,
    IPC_CHANNELS.TEAM_SEND,
    IPC_CHANNELS.TEAM_QUEUE_LIST,
    IPC_CHANNELS.TEAM_QUEUE_CANCEL,
    IPC_CHANNELS.TEAM_CHANGES,
    IPC_CHANNELS.TEAM_INCREMENTAL,
    IPC_CHANNELS.TEAM_PUBLISH_REFERENCE,
    IPC_CHANNELS.TEAM_DELIVERIES,
    IPC_CHANNELS.TEAM_DELIVERIES_PUMP,
    IPC_CHANNELS.TEAM_DELIVERIES_RECOVER,
    IPC_CHANNELS.TEAM_DELIVERY_RECONCILE,
    IPC_CHANNELS.GROUP_READ,
    IPC_CHANNELS.GROUP_EDIT,
    IPC_CHANNELS.TEAM_MEMBER_INVITE,
    IPC_CHANNELS.TEAM_MEMBER_DEACTIVATE,
    IPC_CHANNELS.SESSION_ASSOCIATION_LIST,
    IPC_CHANNELS.SESSION_ASSOCIATION_CREATE,
    IPC_CHANNELS.SESSION_ASSOCIATION_REVOKE,
    IPC_CHANNELS.SESSION_ASSOCIATION_READ,
    IPC_CHANNELS.SESSION_ASSOCIATION_EXPORT,
    IPC_CHANNELS.MEMBER_PROFILE_LIST,
    IPC_CHANNELS.MEMBER_PROFILE_GET,
    IPC_CHANNELS.MEMBER_PROFILE_SAVE,
    IPC_CHANNELS.MEMBER_RUNTIME_SAVE,
    IPC_CHANNELS.TEAM_MESSAGE_MEMBER_RECEIPTS,
    IPC_CHANNELS.TEAM_MEMORY_SETTINGS_GET,
    IPC_CHANNELS.TEAM_MEMORY_SETTINGS_UPDATE,
    IPC_CHANNELS.TEAM_MEMBER_PENDING,
    IPC_CHANNELS.TASKS_WORKFLOW_STATUS,
    IPC_CHANNELS.TASKS_WORKFLOW_ACTION,
    IPC_CHANNELS.EXECUTOR_CAPABILITIES,
    IPC_CHANNELS.RUNTIMES_DETECT,
    IPC_CHANNELS.RUNTIMES_GET_BINDINGS,
    IPC_CHANNELS.RUNTIMES_SET_BINDING,
    IPC_CHANNELS.RUNTIMES_SETUP_LIST,
    IPC_CHANNELS.RUNTIMES_SETUP_GET,
    IPC_CHANNELS.RUNTIMES_SETUP_REFRESH,
    IPC_CHANNELS.RUNTIMES_CHECK_ENV_READINESS,
    IPC_CHANNELS.RUNTIMES_SETUP_SET_BINARY_PATH,
    IPC_CHANNELS.RUNTIMES_SETUP_PREPARE_INSTALL,
    IPC_CHANNELS.RUNTIMES_SETUP_START_INSTALL,
    IPC_CHANNELS.RUNTIMES_SETUP_CANCEL_INSTALL,
    IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_STATE,
    IPC_CHANNELS.RUNTIMES_SETUP_INSTALL_LOGS,
    IPC_CHANNELS.RUNTIMES_SETUP_VERIFY,
    IPC_CHANNELS.RUNTIMES_SETUP_REAL_PROBE,
    IPC_CHANNELS.RUNTIMES_SETUP_AUTH_PREPARE,
    IPC_CHANNELS.RUNTIMES_SETUP_AUTH_RESPOND,
    IPC_CHANNELS.RUNTIMES_SETUP_AUTH_VERIFY,
    IPC_CHANNELS.RUNTIMES_SETUP_AUTH_CANCEL,
    IPC_CHANNELS.RUNTIMES_ONBOARDING_GET,
    IPC_CHANNELS.RUNTIMES_ONBOARDING_START,
    IPC_CHANNELS.RUNTIMES_ONBOARDING_SKIP,
    IPC_CHANNELS.RUNTIMES_ONBOARDING_RESUME,
    IPC_CHANNELS.RUNTIMES_ONBOARDING_COMPLETE,
    IPC_CHANNELS.SPRINTS_LIST,
    IPC_CHANNELS.SPRINTS_CREATE,
    IPC_CHANNELS.SPRINTS_CLOSE,
    IPC_CHANNELS.SPRINTS_SNAPSHOTS,
    IPC_CHANNELS.PUBLISH_LIST,
    IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL,
    IPC_CHANNELS.PUBLISH_REGISTER,
    IPC_CHANNELS.PUBLISH_CONFIGURE_TARGET,
    IPC_CHANNELS.PUBLISH_SET_CREDENTIAL,
    IPC_CHANNELS.PUBLISH_HAS_CREDENTIAL,
    IPC_CHANNELS.PUBLISH_GET_TARGET,
    IPC_CHANNELS.PUBLISH_EXECUTE,
    IPC_CHANNELS.PUBLISH_RECONCILE,
    IPC_CHANNELS.PUBLISH_LIST_OPERATIONS,
    IPC_CHANNELS.WORKBENCH_SUMMARY,
    IPC_CHANNELS.WORK_ORDERS_LIST,
    IPC_CHANNELS.WORK_ORDERS_DETAIL,
    IPC_CHANNELS.WORK_ORDERS_ACCEPTANCE,
    IPC_CHANNELS.WORK_ORDERS_SUBMIT_EVIDENCE,
    IPC_CHANNELS.WORK_ORDERS_CONFIRM,
    IPC_CHANNELS.WORK_ORDERS_CLOSE,
    IPC_CHANNELS.WORK_ORDERS_TRANSITION,
    IPC_CHANNELS.WORK_ORDERS_RESOLVE_BLOCKER,
    IPC_CHANNELS.WORK_ORDERS_LINK_TASK,
    IPC_CHANNELS.WORK_ORDERS_INBOX,
    IPC_CHANNELS.WORK_ORDERS_INBOX_MARK_READ,
    IPC_CHANNELS.NEEDS_YOU_STATE_GET,
    IPC_CHANNELS.NEEDS_YOU_MARK_READ,
    IPC_CHANNELS.NEEDS_YOU_SET_PROJECT_MUTE,
    IPC_CHANNELS.MEMORY_UPKEEP_PREVIEW,
    IPC_CHANNELS.MEMORY_UPKEEP_APPLY,
    IPC_CHANNELS.MEMORY_UPKEEP_UNDO,
    IPC_CHANNELS.PROJECT_LOOK_AROUND,
    IPC_CHANNELS.APPROVALS_LIST,
    IPC_CHANNELS.APPROVALS_RESOLVE,
    IPC_CHANNELS.GUARDRAILS_CHECK,
    IPC_CHANNELS.AUDIT_LIST,
    IPC_CHANNELS.SKILLS_LIST,
    IPC_CHANNELS.TOOLS_LIST,
    IPC_CHANNELS.COORDINATOR_PLAN,
    IPC_CHANNELS.COORDINATOR_PREVIEW,
    IPC_CHANNELS.COORDINATOR_CONFIRM,
    IPC_CHANNELS.COORDINATOR_PREVIEW_STATE,
    IPC_CHANNELS.COORDINATOR_RETRY_DISPATCH,
    IPC_CHANNELS.BOT_SEND,
    IPC_CHANNELS.BOT_ACT,
    IPC_CHANNELS.BOT_REGENERATE_PLAN,
    IPC_CHANNELS.BOT_MESSAGES_LIST,
    IPC_CHANNELS.BOT_STATUS,
    IPC_CHANNELS.BOT_PAUSE,
    IPC_CHANNELS.BOT_PROFILE_GET,
    IPC_CHANNELS.BOT_PROFILE_UPDATE,
    IPC_CHANNELS.BOT_QUEUE_LIST,
    IPC_CHANNELS.BOT_QUEUE_CANCEL,
    IPC_CHANNELS.RUNTIMES_CLEAR_PROJECT_BINDING,
    IPC_CHANNELS.CONVERSATION_READ,
    IPC_CHANNELS.AGENT_SESSION_OPEN,
    IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT,
    IPC_CHANNELS.AGENT_SESSION_SEND,
    IPC_CHANNELS.AGENT_SESSION_CANCEL_TURN,
    IPC_CHANNELS.AGENT_SESSION_ANSWER_PERMISSION,
    IPC_CHANNELS.AGENT_SESSION_CLOSE,
    IPC_CHANNELS.AGENT_SESSION_LIST,
    IPC_CHANNELS.AGENT_SESSION_EVENTS,
    IPC_CHANNELS.AGENT_SESSION_SUMMARIES,
    IPC_CHANNELS.AGENT_SESSION_RESUME,
    IPC_CHANNELS.AGENT_SESSION_REMOVE,
    IPC_CHANNELS.AGENT_SESSION_RENAME,
    IPC_CHANNELS.AGENT_SESSION_QUEUE_LIST,
    IPC_CHANNELS.AGENT_SESSION_QUEUE_CANCEL,
    IPC_CHANNELS.AGENT_SESSION_ENQUEUE_INPUT,
    IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS,
    IPC_CHANNELS.MEMORY_LIST,
    IPC_CHANNELS.MEMORY_ADD,
    IPC_CHANNELS.MEMORY_UPDATE,
    IPC_CHANNELS.MEMORY_REMOVE,
    IPC_CHANNELS.MEMORY_RECONFIRM,
    IPC_CHANNELS.MEMORY_LEARNING_LIST,
    IPC_CHANNELS.MEMORY_LEARNING_COLLECT,
    IPC_CHANNELS.MEMORY_LEARNING_APPROVE,
    IPC_CHANNELS.MEMORY_LEARNING_REJECT,
    IPC_CHANNELS.MEMORY_LEARNING_REVOKE,
    IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET,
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
    // openMemberContext 可能冷启动或重建原生会话，沿用 RESUME 的冷启动超时预算
    [IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT]: 200_000,
    // Bot 一条消息最多两个回合（理解 45 秒 + 计划 180 秒），再加常驻会话的首次启动
    // （MiniMax Code 冷启动最慢，上限 90 秒）
    [IPC_CHANNELS.BOT_SEND]: 330_000,
    [IPC_CHANNELS.TEAM_SEND]: 340_000
  }

  for (const channel of forwardedChannels) {
    const channelTimeout = longRunningTimeouts[channel]
    handleIpc(channel, (_event, payload) => bridge.call(channel, payload, channelTimeout))
  }

  const augmentAccount = (account: AccountTrack): AccountTrack => {
    const key = proxyCredentialKey(account.id)
    return { ...account, proxyCredentialRef: secrets.has(key) ? key : null }
  }

  // Account reads: encrypted proxy credentials never leave the Secrets Store; only a reference.
  handleIpc(IPC_CHANNELS.ACCOUNTS_LIST, async (_event, payload) => {
    const accounts = await bridge.call<AccountTrack[]>(IPC_CHANNELS.ACCOUNTS_LIST, payload)
    return Array.isArray(accounts) ? accounts.map((account) => augmentAccount(account)) : accounts
  })

  // Account creation with proxy credentials: split before the SQLite write.
  handleIpc(IPC_CHANNELS.ACCOUNTS_CREATE, async (_event, payload: CreateAccountTrackInput) => {
    const input = payload ?? ({} as CreateAccountTrackInput)
    const sanitized = sanitizeProxyForStorage(input.proxyUrl ?? null)
    const created = await bridge.call<AccountTrack>(IPC_CHANNELS.ACCOUNTS_CREATE, {
      ...input,
      proxyUrl: sanitized.proxyUrl
    })
    if (sanitized.auth) {
      try {
        saveProxyCredential(secrets, created.id, sanitized.auth)
      } catch (error) {
        // Keep the ordinary URL field consistent if the encrypted secret could not be stored.
        try {
          await bridge.call(IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY, { accountId: created.id, proxyUrl: null })
        } catch {
          // best effort rollback
        }
        throw error
      }
    }
    return augmentAccount(created)
  })

  // Media-bearing utility RPCs: register returned/imported local paths in ade-media:// allowlist
  handleIpc(IPC_CHANNELS.ASSETS_LIST, async (_event, payload) => {
    const assets = await bridge.call<Asset[]>(IPC_CHANNELS.ASSETS_LIST, payload)
    if (Array.isArray(assets)) {
      for (const asset of assets) {
        allowLocalMediaIfAbsolute(asset?.filePath)
      }
    }
    return assets
  })

  handleIpc(IPC_CHANNELS.ASSETS_IMPORT, async (_event, payload) => {
    const asset = await bridge.call<Asset>(IPC_CHANNELS.ASSETS_IMPORT, payload)
    allowLocalMediaIfAbsolute(asset?.filePath)
    return asset
  })

  handleIpc(IPC_CHANNELS.BENCHMARKS_LIST, async (_event, payload) => {
    const benchmarks = await bridge.call<Benchmark[]>(IPC_CHANNELS.BENCHMARKS_LIST, payload)
    if (Array.isArray(benchmarks)) {
      for (const bm of benchmarks) {
        registerBenchmarkMediaPaths(bm)
      }
    }
    return benchmarks
  })

  handleIpc(IPC_CHANNELS.BENCHMARKS_ANALYZE, async (_event, payload) => {
    const result = await bridge.call<{ benchmark: Benchmark; blueprint: StoryboardBlueprint }>(
      IPC_CHANNELS.BENCHMARKS_ANALYZE,
      payload
    )
    registerBenchmarkMediaPaths(result?.benchmark, result?.blueprint)
    return result
  })

  handleIpc(IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT, async (_event, payload) => {
    const updated = await bridge.call<Benchmark>(IPC_CHANNELS.BENCHMARKS_UPDATE_BLUEPRINT, payload)
    registerBenchmarkMediaPaths(updated)
    return updated
  })

  handleIpc(IPC_CHANNELS.REPLICATION_RUN, async (_event, payload) => {
    const result = await bridge.call<CloneRunResult>(IPC_CHANNELS.REPLICATION_RUN, payload, 660_000)
    allowLocalMediaIfAbsolute(result?.mp4Path)
    allowLocalMediaIfAbsolute(result?.jianyingDraftDir)
    return result
  })

  // Proxy update: credentials go to the encrypted Secrets Store, never to the DB/UI.
  handleIpc(
    IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY,
    async (_event, payload: { accountId: string; proxyUrl: string | null }) => {
      const accountId = String(payload?.accountId ?? '')
      if (!accountId) throw new Error('缺少 accountId')
      const existing = await findAccountTrackFromUtility(bridge, accountId)
      const sanitized = sanitizeProxyForStorage(payload?.proxyUrl ?? null)
      const previousCredential = readProxyCredential(secrets, accountId)
      let nextCredential = sanitized.auth
      if (!sanitized.hasCredential) {
        // Keep the old credential only when the credential-free URL is unchanged.
        nextCredential =
          previousCredential && sanitized.proxyUrl === (existing.proxyUrl?.trim() || null)
            ? previousCredential
            : null
      }
      try {
        saveProxyCredential(secrets, accountId, nextCredential)
        const updated = await bridge.call<AccountTrack>(IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY, {
          accountId,
          proxyUrl: sanitized.proxyUrl
        })
        await manager.updateProxy(updated.id, updated.partitionId, updated.proxyUrl, nextCredential)
        return augmentAccount(updated)
      } catch (error) {
        // Never leave a credential mismatched with a rejected URL change.
        try {
          saveProxyCredential(secrets, accountId, previousCredential)
        } catch {
          // ignore restoration failure
        }
        throw error
      }
    }
  )

  // 2. Main-owned browser sandbox controls
  handleIpc(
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

  handleIpc(IPC_CHANNELS.BROWSER_HIDE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      manager.hide(mainWindow)
    }
  })

  handleIpc(IPC_CHANNELS.BROWSER_RESIZE, (_event, bounds: BrowserBounds) => {
    manager.resize(bounds)
  })

  handleIpc(
    IPC_CHANNELS.BROWSER_NAVIGATE,
    (_event, payload: { accountTrackId: string; url: string }) => {
      return manager.navigate(payload.accountTrackId, payload.url)
    }
  )

  handleIpc(IPC_CHANNELS.BROWSER_GO_BACK, (_event, payload: { accountTrackId: string }) => {
    manager.goBack(payload.accountTrackId)
  })

  handleIpc(IPC_CHANNELS.BROWSER_RELOAD, (_event, payload: { accountTrackId: string }) => {
    manager.reload(payload.accountTrackId)
  })

  handleIpc(IPC_CHANNELS.BROWSER_GET_STATE, (_event, payload: { accountTrackId: string }) => {
    return manager.getState(payload.accountTrackId)
  })

  handleIpc(
    IPC_CHANNELS.BROWSER_CAPTURE_SCREENSHOT,
    (_event, payload: { accountTrackId: string }) => {
      return manager.captureScreenshot(payload.accountTrackId)
    }
  )

  handleIpc(
    IPC_CHANNELS.BROWSER_VERIFY_PROXY,
    (_event, payload: { accountTrackId: string }) => {
      return manager.verifyProxyConnectivity(String(payload?.accountTrackId ?? ''))
    }
  )

  // 3. Main-owned native dialogs & shell helpers
  handleIpc(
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

  handleIpc(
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
  handleIpc(
    IPC_CHANNELS.SECRETS_SET,
    (_event, payload: { key: string; plaintext: string }) => {
      const key = payload.key.trim()
      if (key.startsWith('FEISHU_APP_SECRET:')) {
        const config = readFeishuConfig(join(app.getPath('userData'), 'ade-data'))
        if (!config || key !== feishuSecretKey(config.appId) ||
          typeof payload.plaintext !== 'string' || !/^[!-~]{1,512}$/.test(payload.plaintext)) {
          throw new Error('飞书 App ID 或密钥与当前本地配置不匹配')
        }
        secrets.set(key, payload.plaintext, true)
        return
      }
      secrets.set(key, payload.plaintext)
    }
  )

  handleIpc(IPC_CHANNELS.SECRETS_HAS, (_event, payload: { key: string }) => {
    return secrets.has(payload.key)
  })

  handleIpc(IPC_CHANNELS.SECRETS_DELETE, (_event, payload: { key: string }) => {
    secrets.delete(payload.key)
  })

  handleIpc(IPC_CHANNELS.SECRETS_LIST_KEYS, () => {
    return secrets.listKeys()
  })

  const dshDataDir = join(app.getPath('userData'), 'ade-data')
  const readDshBaseUrl = () => {
    const raw = secrets.has('DEEPSEEK_BASE_URL') ? secrets.getPlaintext('DEEPSEEK_BASE_URL') ?? '' : ''
    const normalized = normalizeDshBaseUrl(raw)
    if (!normalized.ok) throw new Error(normalized.error)
    return normalized.value === DEEPSEEK_DEFAULT_BASE_URL ? '' : normalized.value
  }
  const readDshProviderConfig = () => {
    const baseUrl = readDshBaseUrl()
    const saved = readDshCapabilityFile(dshDataDir)
    if (saved?.capability.models.length && saved.baseUrl !== (baseUrl || DEEPSEEK_DEFAULT_BASE_URL)) {
      throw new Error('模型配置与 API 地址不一致，请重新保存配置')
    }
    return { baseUrl, defaultBaseUrl: DEEPSEEK_DEFAULT_BASE_URL,
      ...(saved?.capability ?? EMPTY_DSH_MODEL_CAPABILITIES) }
  }
  handleIpc(IPC_CHANNELS.DSH_PROVIDER_CONFIG_GET, () => readDshProviderConfig())
  handleIpc(IPC_CHANNELS.DSH_PROVIDER_CONFIG_UPDATE, (_event, payload: { baseUrl?: string; capabilities?: unknown }) => {
    if (typeof payload?.baseUrl !== 'string') throw new Error('必须提供 API 地址')
    const normalized = normalizeDshBaseUrl(payload.baseUrl)
    if (!normalized.ok) throw new Error(normalized.error)
    const baseUrl = normalized.value === DEEPSEEK_DEFAULT_BASE_URL ? '' : normalized.value
    const previousBaseUrl = readDshBaseUrl()
    // Editing an endpoint cannot accidentally reuse the old endpoint's model table.
    const capabilities = payload.capabilities !== undefined
      ? validateDshModelCapabilities(payload.capabilities)
      : previousBaseUrl === baseUrl
        ? (readDshCapabilityFile(dshDataDir)?.capability ?? EMPTY_DSH_MODEL_CAPABILITIES)
        : EMPTY_DSH_MODEL_CAPABILITIES
    if (previousBaseUrl !== baseUrl) {
      // Clear stale route metadata before changing the credential destination.
      writeDshCapabilityFile(dshDataDir, '', EMPTY_DSH_MODEL_CAPABILITIES)
      if (baseUrl) secrets.set('DEEPSEEK_BASE_URL', baseUrl)
      else secrets.delete('DEEPSEEK_BASE_URL')
    }
    writeDshCapabilityFile(dshDataDir, baseUrl, capabilities)
    return readDshProviderConfig()
  })

  // 5. Main-owned frameless window controls
  handleIpc(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize()
    }
  })

  handleIpc(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize()
      } else {
        mainWindow.maximize()
      }
    }
    return getWindowChromeState(mainWindow)
  })

  handleIpc(IPC_CHANNELS.WINDOW_CLOSE, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close()
    }
  })

  handleIpc(IPC_CHANNELS.WINDOW_GET_STATE, () => {
    return getWindowChromeState(mainWindow)
  })
}

async function handleBrowserMainRpc(method: string, params: unknown): Promise<unknown> {
  // DSH 凭据供给：只按白名单读取主进程安全配置，不依赖浏览器 Harness；值不写日志。
  if (method === DSH_CREDENTIAL_RPC_METHOD) {
    const secrets = secretsStore
    if (!secrets) throw new Error('Secrets store is not ready')
    const provisioned = collectDshProvisionedCredentials(secrets)
    const modelConfig = readDshCapabilityFile(join(app.getPath('userData'), 'ade-data'))
    if (modelConfig?.capability.models.length &&
        modelConfig.baseUrl !== (provisioned.DEEPSEEK_BASE_URL || DEEPSEEK_DEFAULT_BASE_URL)) {
      throw new Error('DSH 模型配置与凭据地址不一致，请重新保存配置')
    }
    return provisioned
  }
  const harness = browserHarness
  if (!harness) throw new Error('Browser harness is not ready')
  const rec = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
  switch (method) {
    case BROWSER_MAIN_RPC_METHODS.CREATE_GRANT: {
      const request = rec as unknown as CreateBrowserGrantRequest
      const bridge = utilityBridge
      if (!bridge) throw new Error('BROWSER_GRANT_INVALID: utility bridge is not ready')
      // Verify the grant request against persisted task/run records owned by the Utility DB.
      const tasks = await bridge.call<Task[]>(IPC_CHANNELS.TASKS_LIST, { projectId: request.projectId })
      const task = Array.isArray(tasks) ? tasks.find((item) => item.id === request.taskId) : undefined
      if (!task || task.projectId !== request.projectId) {
        throw new Error('BROWSER_GRANT_INVALID: task not found in this project')
      }
      if (!browserGrantTaskExecutionAllowed(task.execution)) {
        throw new Error('BROWSER_GRANT_INVALID: browser research requires generic_agent + workspace or native_session runtime mode')
      }
      const contractOrigins = task.execution?.browserResearch?.allowedOrigins
      if (!contractOrigins || contractOrigins.length === 0) {
        throw new Error('BROWSER_GRANT_INVALID: task execution contract has no browserResearch.allowedOrigins')
      }
      const interactionTest = task.execution?.browserResearch?.allowInteractionTest === true
      if (interactionTest && process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE !== '1') {
        throw new Error('BROWSER_GRANT_INVALID: interaction test mode requires ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1')
      }
      const allowedCapabilities = new Set([
        ...RESEARCH_BROWSER_CAPABILITIES,
        ...(interactionTest ? BROWSER_INTERACTION_CAPABILITIES : [])
      ])
      if (request.allowedCapabilities?.some((capability) => !allowedCapabilities.has(capability))) {
        throw new Error('BROWSER_GRANT_INVALID: requested capability is not authorized by the persisted task contract')
      }
      const runs = await bridge.call<AgentRun[]>(IPC_CHANNELS.TASKS_LIST_RUNS, request.taskId)
      const run = Array.isArray(runs) ? runs.find((item) => item.id === request.runId) : undefined
      if (!run || run.taskId !== request.taskId || run.projectId !== request.projectId) {
        throw new Error('BROWSER_GRANT_INVALID: run does not belong to this task')
      }
      if (run.status !== 'running') {
        throw new Error('BROWSER_GRANT_INVALID: run is not active')
      }
      const contextScopeId = typeof request.contextScopeId === 'string' ? request.contextScopeId.trim() : ''
      const workerId = typeof request.workerId === 'string' ? request.workerId.trim() : ''
      const scopeId = typeof request.scopeId === 'string' ? request.scopeId.trim() : ''
      const hasCollaborationIdentity = Boolean(contextScopeId || workerId || scopeId)
      let contextAllowedOrigins: string[] | undefined
      if (hasCollaborationIdentity) {
        if (!contextScopeId || !workerId || !scopeId) {
          throw new Error('BROWSER_GRANT_INVALID: collaboration identity requires contextScopeId, workerId and scopeId')
        }
        const verified = await bridge.call<{
          ok: boolean
          code?: string
          allowedOrigins?: string[]
        }>(IPC_CHANNELS.BROWSER_WORKER_SCOPE_VERIFY, {
          scopeId,
          workerId,
          contextScopeId,
          taskId: task.id,
          runId: run.id,
          projectId: task.projectId,
          allowPrivateOrigins: process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE === '1'
        })
        if (!verified?.ok || !Array.isArray(verified.allowedOrigins)) {
          throw new Error(
            `BROWSER_GRANT_INVALID: worker scope does not match this run (${verified?.code ?? 'VERIFY_FAILED'})`
          )
        }
        contextAllowedOrigins = verified.allowedOrigins
      }
      // Host truth: use the persisted contract origins, not caller-supplied values.
      return harness.createResearchGrant({
        projectId: task.projectId,
        taskId: task.id,
        runId: run.id,
        ...(task.reviewTarget?.featureMap && task.accountTrackId ? { accountTrackId: task.accountTrackId } : {}),
        allowedOrigins: contractOrigins,
        ...(request.allowedCapabilities ? { allowedCapabilities: request.allowedCapabilities } : {}),
        ...(typeof request.ttlMs === 'number' ? { ttlMs: request.ttlMs } : {}),
        ...(hasCollaborationIdentity
          ? { contextScopeId, workerId, scopeId, contextAllowedOrigins }
          : {})
      })
    }
    case BROWSER_MAIN_RPC_METHODS.REVOKE_GRANT: {
      const grantId = String(rec.grantId ?? '')
      await releaseBrowserPageLeasesForGrant(grantId)
      return harness.revokeGrant(grantId, rec.reason ? String(rec.reason) : undefined)
    }
    case BROWSER_MAIN_RPC_METHODS.LIST_GRANTS:
      return harness.listGrants()
    case BROWSER_MAIN_RPC_METHODS.REQUIRE_GRANT:
      return harness.requireGrant(String(rec.grantId ?? ''))
    case BROWSER_MAIN_RPC_METHODS.WORKER_ENDED: {
      const workerScopeId = String(rec.workerScopeId ?? '').trim()
      let released = 0
      for (const [browserLeaseId, binding] of [...browserPageLeases.entries()]) {
        if (!workerScopeId || binding.workerScopeId !== workerScopeId) continue
        browserPageLeases.delete(browserLeaseId)
        try {
          const receipt = harness.release(browserLeaseId, 'worker_scope_ended')
          if (receipt.released) released += 1
        } catch {
          // Run end/Grant revoke may already have released this in-memory Lease.
        }
      }
      return { released }
    }
    case BROWSER_MAIN_RPC_METHODS.CLOSE_CONTEXT: {
      const result = harness.closeContextForScope(
        String(rec.projectId ?? ''),
        String(rec.contextScopeId ?? ''),
        typeof rec.reason === 'string' && rec.reason ? rec.reason : 'host_close_context'
      )
      for (const grantId of result.revokedGrantIds) await releaseBrowserPageLeasesForGrant(grantId)
      return result
    }
    case BROWSER_MAIN_RPC_METHODS.TOOL: {
      const toolName = String(rec.tool ?? '')
      const args = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : {}
      // Re-check task/run liveness on every call (in addition to harness lease/origin checks).
      let grantId: string | null = null
      if (toolName === 'browser_open' || toolName === 'browser_attach' || toolName === 'browser_list_tabs') {
        grantId = String(args.grantId ?? '')
      }
      else if (typeof args.leaseId === 'string') grantId = harness.getLease(args.leaseId)?.grantId ?? null
      let grant: BrowserGrant | null = null
      if (grantId) {
        try {
          const requiredGrant = harness.requireGrant(grantId)
          grant = requiredGrant
          const bridge = utilityBridge
          if (bridge) {
            const runs = await bridge.call<AgentRun[]>(IPC_CHANNELS.TASKS_LIST_RUNS, requiredGrant.taskId)
            const run = Array.isArray(runs) ? runs.find((item) => item.id === requiredGrant.runId) : undefined
            if (!run || run.status !== 'running') {
              await releaseBrowserPageLeasesForGrant(grantId)
              harness.revokeGrant(grantId, 'run_not_active')
              return {
                ok: false,
                code: 'BROWSER_GRANT_REVOKED',
                message: '该浏览器研究 Grant 对应的 Run 已不再运行，已撤销授权',
                remediation: '重新规划或转人工处理；不能继续使用已撤销的 Grant'
              }
            }
          }
        } catch (error) {
          if (error instanceof BrowserHarnessError) {
            return { ok: false, code: error.code, message: error.message, remediation: error.remediation }
          }
          throw error
        }
      }
      const leaseId = typeof args.leaseId === 'string' ? args.leaseId : ''
      const workerScopeId = typeof args.workerScopeId === 'string' ? args.workerScopeId.trim() : ''
      const hostBridge = utilityBridge
      let preclaimed: Omit<BrowserPageResourceLeaseBinding, 'browserLeaseId'> | null = null
      if (hostBridge && grant && workerScopeId && toolName === 'browser_attach') {
        const tabId = String(args.tabId ?? '').trim()
        const claim = await claimBrowserPageLease(hostBridge, {
          workerScopeId,
          workerId: grant.workerId ?? '',
          contextScopeId: grant.contextScopeId ?? '',
          grantId: grant.id,
          tabId
        })
        if (!claim.acquired) {
          return {
            ok: false,
            code: claim.code === 'WORKER_LEASE_FENCE_CONFLICT' ? 'BROWSER_TAB_BUSY' : 'BROWSER_WORKER_LEASE_UNAVAILABLE',
            message: '该 Tab 的 Worker 资源租约当前不可领取',
            remediation: '等待当前 Worker 释放该 Tab，或重新查看可接管的 Tab'
          }
        }
        preclaimed = claim.binding
      } else if (hostBridge && workerScopeId && grant && toolName !== 'browser_open' && toolName !== 'browser_list_tabs') {
        const binding = leaseId ? browserPageLeases.get(leaseId) : undefined
        if (!binding) {
          // Fail closed for a still-active collaborative Lease. A released
          // Lease may proceed so release/close remains idempotent.
          if (leaseId && harness.getLease(leaseId)?.state === 'active') {
            return {
              ok: false,
              code: 'BROWSER_WORKER_LEASE_UNAVAILABLE',
              message: '当前浏览器 Lease 缺少可校验的 Worker 资源租约，拒绝操作',
              remediation: '重新使用 browser_list_tabs 与 browser_attach 获取有效 Lease'
            }
          }
        } else {
          const asserted = await assertBrowserPageLease(hostBridge, binding)
          if (!asserted) {
            browserPageLeases.delete(leaseId)
            try {
              harness.release(leaseId, 'worker_lease_lost')
            } catch {
              // The in-memory Lease may already be gone.
            }
            return {
              ok: false,
              code: 'BROWSER_WORKER_LEASE_LOST',
              message: '当前 Worker 不再持有该 Tab 的协作资源租约，拒绝操作',
              remediation: '不要重试旧 leaseId；使用 browser_list_tabs 重新观察并 attach'
            }
          }
        }
      }
      const envelope = await harness.executeTool(toolName as BrowserToolName, args)
      if (preclaimed) {
        if (!envelope.ok) {
          await releaseBrowserPageLease(hostBridge, preclaimed)
          return envelope
        }
        const resultLease = (envelope.result as { lease?: BrowserLease } | undefined)?.lease
        if (!resultLease?.leaseId) {
          await releaseBrowserPageLease(hostBridge, preclaimed)
          return { ok: false, code: 'BROWSER_WORKER_LEASE_UNAVAILABLE', message: '接管成功但缺少 Lease 回执' }
        }
        browserPageLeases.set(resultLease.leaseId, { ...preclaimed, browserLeaseId: resultLease.leaseId })
      } else if (hostBridge && grant && workerScopeId && envelope.ok) {
        const result = envelope.result as {
          lease?: BrowserLease
          receipt?: { leaseId?: string }
        } | undefined
        if (toolName === 'browser_open' && result?.lease) {
          let claim: Awaited<ReturnType<typeof claimBrowserPageLease>>
          try {
            claim = await claimBrowserPageLease(hostBridge, {
              workerScopeId,
              workerId: grant.workerId ?? '',
              contextScopeId: grant.contextScopeId ?? '',
              grantId: grant.id,
              tabId: result.lease.tabId
            })
          } catch {
            await harness.close(result.lease.leaseId, 'resource_lease_claim_failed')
            return { ok: false, code: 'BROWSER_WORKER_LEASE_UNAVAILABLE', message: '新建 Tab 的 Worker 资源租约领取失败，已关闭未托管的 Tab' }
          }
          if (!claim.acquired) {
            await harness.close(result.lease.leaseId, 'resource_lease_claim_failed')
            return { ok: false, code: 'BROWSER_WORKER_LEASE_UNAVAILABLE', message: '新建 Tab 的 Worker 资源租约领取失败' }
          }
          browserPageLeases.set(result.lease.leaseId, { ...claim.binding, browserLeaseId: result.lease.leaseId })
        } else if ((toolName === 'browser_release' || toolName === 'browser_close') && leaseId) {
          const binding = browserPageLeases.get(leaseId)
          if (binding) {
            const released = await releaseBrowserPageLease(hostBridge, binding)
            if (released) browserPageLeases.delete(leaseId)
            else if (envelope.ok) {
              return {
                ok: false,
                code: 'BROWSER_WORKER_LEASE_RELEASE_FAILED',
                message: '浏览器 Tab 控制已释放，但协作资源租约释放失败，请重试同一操作',
                remediation: '再次调用 browser_release 或 browser_close；WorkerScope 结束时也会释放资源租约'
              }
            }
          }
        }
      }
      return envelope
    }
    default:
      throw new Error(`Unknown browser harness RPC: ${method}`)
  }
}

/**
 * Old builds persisted proxy URL userinfo directly in account_tracks.proxy_url.
 * Move it to the Secrets Store once at startup and keep only the sanitized URL.
 */
async function migrateLegacyProxyCredentials(
  bridge: UtilityBridge,
  secrets: SecretsStore,
  manager: AccountBrowserManager
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const projects = await bridge.call<Project[]>(IPC_CHANNELS.PROJECTS_LIST)
      if (!Array.isArray(projects)) return
      for (const project of projects) {
        const accounts = await bridge.call<AccountTrack[]>(IPC_CHANNELS.ACCOUNTS_LIST, {
          projectId: project.id
        })
        for (const account of accounts ?? []) {
          if (!account.proxyUrl) continue
          let sanitized
          try {
            sanitized = sanitizeProxyForStorage(account.proxyUrl)
          } catch {
            continue
          }
          if (!sanitized.hasCredential || !sanitized.auth) continue
          try {
            saveProxyCredential(secrets, account.id, sanitized.auth)
            await bridge.call(IPC_CHANNELS.ACCOUNTS_UPDATE_PROXY, {
              accountId: account.id,
              proxyUrl: sanitized.proxyUrl
            })
            await manager.updateProxy(account.id, account.partitionId, sanitized.proxyUrl, sanitized.auth)
            console.warn(`[browser] migrated legacy proxy credentials for account ${account.id}`)
          } catch (error) {
            console.error('[browser] legacy proxy credential migration failed for account', account.id, error)
          }
        }
      }
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  console.error('[browser] legacy proxy credential migration did not complete (utility unavailable)')
}

// macOS：窗口被遮挡时 Chromium 默认暂停渲染（MacWebContentsOcclusion），
// 可访问性树随之消失、合成点击被吞——屏幕阅读器与自动化工具在遮挡场景全部失效。
// 在应用就绪前禁用该特性，让窗口保持绘制与可访问性树（真机 2026-12-26：
// 管家回合与遮挡期间 AX 树 7 次不可读，自动化验收被迫中断）。
app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

void app.whenReady().then(() => {
  const dataDir = join(app.getPath('userData'), 'ade-data')
  const utilityPath = join(__dirname, 'utility.js')
  const skillsDir = join(app.getAppPath(), 'skills')
  const resourcesDir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const dshRuntimeDir = join(resourcesDir, 'dsh-runtime')
  const dshNodeExecutable = join(
    resourcesDir,
    'node',
    ...(process.platform === 'win32' ? ['bin', 'node.exe'] : ['bin', 'node'])
  )

  setAllowedMediaRoots([dataDir])
  installMediaProtocolHandler()

  secretsStore = new SecretsStore(join(dataDir, 'secrets.json'))
  // Existing AIE launch descriptors keep a stable patch path. A fresh DSH process
  // reads the latest managed overlay; old sessions retain their own generation.
  try {
    if (!readDshCapabilityFile(dataDir)) writeDshCapabilityFile(dataDir, '', EMPTY_DSH_MODEL_CAPABILITIES)
  } catch {
    console.warn('[dsh] Invalid managed model capability configuration; repair via Settings')
  }
  browserHarness = new BrowserHarness({
    dataDir,
    // Explicitly isolated test environments only; never set from planner/model output.
    allowPrivateOrigins: process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE === '1',
    // Research views stay off the visible app window. Semantic snapshots and
    // controlled actions need a real compositor/input surface in a separate
    // hidden host window; without one those capabilities fail closed.
    createSemanticHostWindow: () => new BrowserWindow({
      show: false,
      opacity: 0,
      width: 1280,
      height: 900,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    })
  })
  browserManager = new AccountBrowserManager(4, {
    resolveProxyAuth: (account) =>
      secretsStore ? readProxyCredential(secretsStore, account.id) : null
  })
  utilityBridge = new UtilityBridge({
    utilityPath,
    dataDir,
    skillsDir,
    dshRuntimeDir,
    dshNodeExecutable,
    packagedResources: resourcesDir,
    onStatusChange: (status) => {
      sendUtilityStatus(status)
    },
    onAgentSessionEvent: (record) => {
      sendAgentSessionEvent(record)
    },
    onAgentSessionStatus: (record) => {
      sendAgentSessionStatus(record)
    },
    onTeamChanged: (hint) => {
      sendTeamChanged(hint)
    },
    onMainRpc: (method, params) => {
      if (method === FEISHU_SECRET_RPC) {
        const config = readFeishuConfig(dataDir)
        if (!config || !params || typeof params !== 'object' || !('appId' in params) ||
          params.appId !== config.appId) return null
        return secretsStore?.getEncryptedPlaintext(feishuSecretKey(config.appId)) ?? null
      }
      return handleBrowserMainRpc(method, params)
    }
  })

  registerIpcHandlers(utilityBridge, browserManager, secretsStore)
  utilityBridge.start()
  void migrateLegacyProxyCredentials(utilityBridge, secretsStore, browserManager)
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
  browserHarness?.dispose()
  browserManager?.destroyAll()
  utilityBridge?.dispose()
})
