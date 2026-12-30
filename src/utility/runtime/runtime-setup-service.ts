import { probeCodexAccount } from '../agent-interaction/acp-model-discovery'
import { modelReadiness } from './model-readiness'
import { needsCodexLogin, CODEX_AUTH_REQUIRED } from './codex-auth'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { RuntimeInfo } from '../../shared/contracts'
import {
  getRuntimeCliDescriptor,
  RUNTIME_CLI_IDS,
  type RuntimeCliId
} from '../../shared/runtime-cli-descriptors'
import type {
  RuntimeAuthState,
  RuntimeInstallLogs,
  RuntimeInstallPlan,
  RuntimeInstallState,
  RuntimeOnboardingOrigin,
  RuntimeOnboardingState,
  RuntimeSetupAuthState,
  RuntimeSetupBinaryState,
  RuntimeSetupLiveTestState,
  RuntimeSetupProtocolState,
  RuntimeSetupStatus,
  RuntimeSetupView
} from '../../shared/runtime-setup-contracts'
import type { RuntimeProviderId } from '../../shared/runtime-descriptors'
import type { RuntimeTestResult } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import {
  clearRuntimeProtocolObservation,
  getRuntimeCliOverrides,
  getRuntimeOnboardingState,
  listRuntimeInstallOperations,
  listRuntimeLiveTestObservations,
  listRuntimeProtocolObservations,
  saveRuntimeInstallOperations,
  saveRuntimeLiveTestObservation,
  saveRuntimeOnboardingState,
  saveRuntimeProtocolObservation,
  setRuntimeCliOverride
} from '../db/runtime-setup'
import {
  detectInstalledRuntimes,
  getCachedRuntimeDetection,
  refreshRuntimeSearchEnvironment,
  resolveRuntimeCliDetailed,
  updateRuntimeCliOverrides
} from './cli-detector'
import { protocolRequired, resolveRuntimeProtocolState, runtimeEngineIdentityChanged } from './runtime-protocol-state'
import { computeEngineIdentityKey } from './runtime-engine-identity'
import { runMemberDeliveryLiveTest } from './member-delivery-live-test'
import { killProcessTree } from './run-controller'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'

const PLAN_TTL_MS = 10 * 60_000
const INSTALL_TIMEOUT_MS = 15 * 60_000
const MAX_LOG_BYTES = 64 * 1024
const MAX_ACTIVE_LOG_CAPTURE = 2 * 1024 * 1024
const INSTALL_LOG_DIR = 'runtime-cli-logs'

const InstallPlanSchema = z.object({
  planId: z.string().min(1).max(128),
  runtimeId: z.enum(RUNTIME_CLI_IDS as [RuntimeCliId, ...RuntimeCliId[]]),
  strategy: z.literal('official_script'),
  platform: z.string(),
  arch: z.string(),
  sourceUrl: z.string().url().startsWith('https://'),
  documentationUrl: z.string().url().startsWith('https://'),
  displayCommand: z.string().min(1).max(8_192),
  installDir: z.string().min(1).max(4_096),
  modifiesShellProfile: z.literal(false),
  requiresNetwork: z.literal(true),
  usesSudo: z.literal(false),
  timeoutMs: z.number().int().positive(),
  createdAt: z.string(),
  expiresAt: z.string(),
  planHash: z.string()
})

export interface RuntimeInstallRunInput {
  command: string
  runtimeId: RuntimeCliId
  sourceUrl: string
  timeoutMs: number
  signal: AbortSignal
  onOutput: (chunk: string) => void
}

export interface RuntimeInstallRunResult {
  exitCode: number | null
  spawned: boolean
  error: string | null
}

export type RuntimeInstallRunner = (input: RuntimeInstallRunInput) => Promise<RuntimeInstallRunResult>

export type RuntimeProtocolVerifier = (
  runtimeId: RuntimeCliId
) => Promise<{ ok: boolean; detail: string }>

/** 真实实测执行器；与 testRuntimeConnectivity 同型，测试注入替身避免真的跑模型推理。 */
export type RuntimeRealProbeRunner = (
  runtimeId: RuntimeProviderId
) => Promise<RuntimeTestResult>

export interface RuntimeSetupServiceOptions {
  store: AdeStore
  dataDir: string
  installRunner?: RuntimeInstallRunner
  verifyProtocol?: RuntimeProtocolVerifier
  realProbeRunner?: RuntimeRealProbeRunner
  homeDir?: string
  now?: () => Date
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 失败原因等长文本截断，去掉空白后为空则给 null。 */
function truncateDetail(text: string, max: number): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function parseSemver(value: string | null | undefined): [number, number, number] | null {
  if (!value) return null
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(value)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

function isVersionBelow(version: string | null, minimum: string | null): boolean {
  if (!version || !minimum) return false
  const actual = parseSemver(version)
  const required = parseSemver(minimum)
  if (!actual || !required) return false
  for (let i = 0; i < 3; i++) {
    if (actual[i]! > required[i]!) return false
    if (actual[i]! < required[i]!) return true
  }
  return false
}

function expandHome(raw: string): string {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return raw
}

function redactInstallOutput(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, '[REDACTED]')
    .replace(/\b(token|api[_-]?key|authorization|oauth[_-]?code)=([^\s&]+)/gi, '$1=[REDACTED]')
}

function shellQuoteForDisplay(url: string): string {
  return `'${url.replace(/'/g, `'\"'\"'`)}'`
}

function planHashFor(plan: Omit<RuntimeInstallPlan, 'planHash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        planId: plan.planId,
        runtimeId: plan.runtimeId,
        strategy: plan.strategy,
        platform: plan.platform,
        arch: plan.arch,
        sourceUrl: plan.sourceUrl,
        displayCommand: plan.displayCommand,
        installDir: plan.installDir,
        timeoutMs: plan.timeoutMs,
        expiresAt: plan.expiresAt
      }),
      'utf-8'
    )
    .digest('hex')
}

function buildInstallDisplayCommand(
  platform: NodeJS.Platform,
  url: string
): string {
  if (platform === 'win32') {
    return `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing ${JSON.stringify(url)}).Content))"`
  }
  return `curl -fsSL ${shellQuoteForDisplay(url)} | sh`
}

function defaultInstallRunner(input: RuntimeInstallRunInput): Promise<RuntimeInstallRunResult> {
  return new Promise((resolveRun) => {
    let spawned = false
    let settled = false
    let stdout = ''
    let stderr = ''
    let killFallback: NodeJS.Timeout | null = null
    const finish = (result: RuntimeInstallRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killFallback) clearTimeout(killFallback)
      input.signal.removeEventListener('abort', onAbort)
      resolveRun(result)
    }
    const command =
      process.platform === 'win32'
        ? 'powershell.exe'
        : '/bin/sh'
    const args =
      process.platform === 'win32'
        ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', input.command.replace(/^powershell\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-Command\s+/, '')]
        : ['-c', input.command]
    const child = spawn(command, args, {
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env }
    })
    const onAbort = () => {
      if (child.pid) killProcessTree(child.pid)
      killFallback = setTimeout(() => finish({ exitCode: null, spawned, error: '安装已取消' }), 2_000)
      killFallback.unref()
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      if (child.pid) killProcessTree(child.pid)
      finish({ exitCode: null, spawned, error: `安装超过 ${input.timeoutMs}ms` })
    }, input.timeoutMs)
    timer.unref()
    child.on('spawn', () => {
      spawned = true
    })
    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      if (stdout.length < MAX_ACTIVE_LOG_CAPTURE) stdout += text
      input.onOutput(text)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      if (stderr.length < MAX_ACTIVE_LOG_CAPTURE) stderr += text
      input.onOutput(text)
    })
    child.on('error', (error) => {
      finish({ exitCode: null, spawned, error: error.message })
    })
    child.on('close', (code) => {
      if (input.signal.aborted) {
        finish({ exitCode: code, spawned, error: '安装已取消' })
        return
      }
      const failingOutput = (stderr.trim() || stdout.trim()).slice(-800)
      finish({
        exitCode: code,
        spawned,
        error: code === 0 ? null : failingOutput || `安装器退出码 ${code ?? 'unknown'}`
      })
    })
  })
}

function runtimeForId(id: string): RuntimeCliId | null {
  return (RUNTIME_CLI_IDS as readonly string[]).includes(id) ? (id as RuntimeCliId) : null
}

function setupConnection(driverKind: string, kind: 'agent' | 'media'): string {
  if (kind === 'media') return '独立媒体 CLI'
  if (driverKind === 'acp') return 'ACP over stdio'
  if (driverKind === 'codex_app_server') return 'Codex app-server'
  if (driverKind === 'zcode_app_server') return 'ZCode app-server'
  if (driverKind === 'structured_cli') return 'Structured CLI'
  return driverKind
}

export class RuntimeSetupService {
  private readonly store: AdeStore
  private readonly dataDir: string
  private readonly installRunner: RuntimeInstallRunner
  private readonly verifyProtocol?: RuntimeProtocolVerifier
  private readonly realProbeRunner: RuntimeRealProbeRunner
  private readonly homeDir: string
  private readonly now: () => Date
  private readonly plans = new Map<string, RuntimeInstallPlan>()
  private readonly activeInstallers = new Map<string, AbortController>()
  private readonly activeAuth = new Map<RuntimeCliId, RuntimeAuthState>()
  private operations: RuntimeInstallState[]

  constructor(options: RuntimeSetupServiceOptions) {
    this.store = options.store
    this.dataDir = options.dataDir
    this.installRunner = options.installRunner ?? defaultInstallRunner
    this.verifyProtocol = options.verifyProtocol
    // 默认真实实测是「最小成员式交付」（§5.3）；testRuntimeConnectivity 保留供连接性检查
    this.realProbeRunner = options.realProbeRunner ?? ((runtimeId) => runMemberDeliveryLiveTest(this.store, runtimeId))
    this.homeDir = options.homeDir ?? homedir()
    this.now = options.now ?? (() => new Date())
    let reconciled = false
    this.operations = listRuntimeInstallOperations(this.store).map((operation) => {
      if (operation.status !== 'running') return operation
      reconciled = true
      return {
        ...operation,
        status: 'uncertain',
        error: '应用在安装完成前退出，需要先检查二进制并重新检测。',
        finishedAt: operation.finishedAt ?? this.now().toISOString()
      }
    })
    if (reconciled) this.persistOperations()
  }

  private persistOperations(): void {
    saveRuntimeInstallOperations(this.store, this.operations)
  }

  private isoNow(): string {
    return this.now().toISOString()
  }

  private audit(
    action: string,
    runtimeId: RuntimeCliId | null,
    detail: Record<string, unknown>,
    reason: string | null = null
  ): void {
    this.store.recordActivity({
      actor: 'host',
      action,
      eventType: 'runtime_setup',
      decision: 'allowed',
      reason,
      metadata: { ...(runtimeId ? { runtimeId } : {}), ...detail }
    })
  }

  private logDirectory(): string {
    return join(this.dataDir, INSTALL_LOG_DIR)
  }

  private logPath(operationId: string): string {
    return join(this.logDirectory(), `${operationId}.log`)
  }

  private appendLog(operationId: string, chunk: string): void {
    try {
      mkdirSync(this.logDirectory(), { recursive: true, mode: 0o700 })
      const sanitized = redactInstallOutput(chunk)
      if (!sanitized) return
      const path = this.logPath(operationId)
      appendFileSync(path, sanitized, { encoding: 'utf-8', mode: 0o600 })
      const size = statSync(path).size
      if (size > MAX_LOG_BYTES * 2) {
        const fd = openSync(path, 'r')
        try {
          const start = size - MAX_LOG_BYTES
          const buffer = Buffer.alloc(MAX_LOG_BYTES)
          const bytes = readSync(fd, buffer, 0, MAX_LOG_BYTES, start)
          const temp = `${path}.tmp`
          writeFileSync(temp, buffer.subarray(0, bytes), { mode: 0o600 })
          renameSync(temp, path)
        } finally {
          closeSync(fd)
        }
      }
    } catch {
      // Logging is best effort; install state still records failure.
    }
  }

  private activeOperationFor(runtimeId: RuntimeCliId): RuntimeInstallState | null {
    for (let i = this.operations.length - 1; i >= 0; i--) {
      const operation = this.operations[i]!
      if (operation.runtimeId === runtimeId && operation.status === 'running') return operation
    }
    return null
  }

  private latestOperationFor(runtimeId: RuntimeCliId): RuntimeInstallState | null {
    for (let i = this.operations.length - 1; i >= 0; i--) {
      const operation = this.operations[i]!
      if (operation.runtimeId === runtimeId) return operation
    }
    return null
  }

  private binaryState(
    runtimeId: RuntimeCliId,
    info: RuntimeInfo | undefined
  ): RuntimeSetupBinaryState {
    const descriptor = getRuntimeCliDescriptor(runtimeId)
    const resolution = resolveRuntimeCliDetailed(runtimeId)
    const overridePath = getRuntimeCliOverrides(this.store)[runtimeId] ?? null
    const command = resolution.command
    const version = info?.version ?? null
    const minimumVersion = descriptor.version.minimum ?? null
    const source = info?.source ?? (command ? 'external' : null)
    const resolvedPath = resolution.command?.resolvedPath ?? info?.resolvedPath ?? null
    const engineIdentityKey = computeEngineIdentityKey({
      runtimeId,
      source,
      resolvedPath,
      version,
      contentHash: info?.engineContentHash ?? null
    })

    if (!command) {
      return {
        status: overridePath ? 'invalid_path' : 'not_installed',
        resolvedPath: null,
        version,
        minimumVersion,
        overridePath,
        source,
        engineIdentityKey,
        reason: resolution.error ?? info?.note ?? '未找到可执行文件'
      }
    }
    if (isVersionBelow(version, minimumVersion)) {
      return {
        status: 'unsupported',
        resolvedPath,
        version,
        minimumVersion,
        overridePath,
        source,
        engineIdentityKey,
        reason: `版本低于最低要求 ${minimumVersion}`
      }
    }
    if (!version) {
      return {
        status: 'version_unknown',
        resolvedPath,
        version: null,
        minimumVersion,
        overridePath,
        source,
        engineIdentityKey,
        reason: info?.note ?? '可执行文件存在，但未能解析版本'
      }
    }
    return {
      status: 'installed',
      resolvedPath,
      version,
      minimumVersion,
      overridePath,
      source,
      engineIdentityKey,
      reason: null
    }
  }

  private authState(runtimeId: RuntimeCliId, info: RuntimeInfo | undefined): RuntimeSetupAuthState {
    const descriptor = getRuntimeCliDescriptor(runtimeId)
    return {
      status: info?.authStatus ?? 'unknown',
      detail: info?.authStatus === 'missing_auth' ? info.note : null,
      methods: descriptor.auth.methods,
      documentationUrl: descriptor.auth.documentationUrl
    }
  }

  private protocolState(
    runtimeId: RuntimeCliId,
    binary: RuntimeSetupBinaryState
  ): RuntimeSetupProtocolState {
    // 判法抽在 runtime-protocol-state.ts，能力档案（runtime-capability-profile.ts）用同一份
    return resolveRuntimeProtocolState({
      driverKind: getRuntimeCliDescriptor(runtimeId).driverKind,
      binary,
      stored: listRuntimeProtocolObservations(this.store)[runtimeId]
    })
  }

  /** 落库的实测记录；引擎身份或交付契约版本对不上按 not_run 返回（旧结果作废）。 */
  private liveTestState(
    runtimeId: RuntimeCliId,
    binary: RuntimeSetupBinaryState
  ): RuntimeSetupLiveTestState {
    const stored = listRuntimeLiveTestObservations(this.store)[runtimeId]
    if (
      !stored ||
      runtimeEngineIdentityChanged(stored, binary.engineIdentityKey ?? null) ||
      stored.contractVersion !== MEMBER_DELIVERY_CONTRACT_VERSION
    ) {
      return { status: 'not_run', at: null, detail: null }
    }
    return { status: stored.status, at: stored.at, detail: stored.detail }
  }

  private deriveStatus(
    runtimeId: RuntimeCliId,
    binary: RuntimeSetupBinaryState,
    auth: RuntimeSetupAuthState,
    protocol: RuntimeSetupProtocolState,
    activeInstall: RuntimeInstallState | null,
    latestInstall: RuntimeInstallState | null,
    realRun: RuntimeSetupView['realRun']
  ): RuntimeSetupStatus {
    if (activeInstall) return 'installing'
    if (latestInstall?.status === 'uncertain') return 'uncertain'
    if (binary.status === 'invalid_path' || binary.status === 'not_installed') return binary.status
    if (binary.status === 'version_unknown' || binary.status === 'unsupported') return binary.status
    if (auth.status === 'missing_auth') return 'auth_missing'
    if (protocolRequired(getRuntimeCliDescriptor(runtimeId).driverKind) && protocol.status !== 'verified') {
      return 'protocol_unverified'
    }
    if (realRun && !realRun.ok) return 'last_real_run_failed'
    return 'ready'
  }

  private toView(runtimeId: RuntimeCliId, runtimeInfos: readonly RuntimeInfo[]): RuntimeSetupView {
    const descriptor = getRuntimeCliDescriptor(runtimeId)
    const info = runtimeInfos.find((item) => item.id === runtimeId)
    const binary = this.binaryState(runtimeId, info)
    const auth = this.authState(runtimeId, info)
    const protocol = this.protocolState(runtimeId, binary)
    const activeInstall = this.activeOperationFor(runtimeId)
    const latestInstall = this.latestOperationFor(runtimeId)
    const realRun = info?.lastRealRun ?? null
    const liveTest = this.liveTestState(runtimeId, binary)
    if (runtimeId === 'cli_codex' && needsCodexLogin(realRun, liveTest)) {
      auth.status = 'missing_auth'
      auth.detail = CODEX_AUTH_REQUIRED
    }
    const sourceUrl = this.installSourceUrl(runtimeId)
    const installReason =
      getRuntimeCliOverrides(this.store)[runtimeId]
        ? '已设置自定义 Binary Path，安装和更新入口已禁用。'
        : !descriptor.installer
          ? '该 Runtime 首版只提供手动安装说明。'
          : !sourceUrl
            ? '当前平台暂未登记官方安装脚本。'
            : null
    return {
      runtimeId,
      label: descriptor.label,
      kind: descriptor.kind,
      driverKind: descriptor.driverKind,
      connection: setupConnection(descriptor.driverKind, descriptor.kind),
      binary,
      auth,
      protocol,
      status: this.deriveStatus(runtimeId, binary, auth, protocol, activeInstall, latestInstall, realRun),
      realRun,
      modelReadiness: modelReadiness(this.store, { runtimeId }),
      liveTest,
      install: {
        available: installReason === null,
        sourceUrl,
        documentationUrl: descriptor.installer?.documentationUrl ?? descriptor.manualInstall.documentationUrl,
        reason: installReason
      },
      manualInstall: {
        commands: descriptor.manualInstall.commands[process.platform] ?? [],
        documentationUrl: descriptor.manualInstall.documentationUrl
      },
      activeInstall,
      updatedAt: this.isoNow()
    }
  }

  private installSourceUrl(runtimeId: RuntimeCliId): string | null {
    const installer = getRuntimeCliDescriptor(runtimeId).installer
    if (!installer) return null
    if (process.platform === 'win32') return installer.windowsUrl ?? null
    return installer.posixUrl ?? null
  }

  async listStates(options: { refresh?: boolean; forceShell?: boolean } = {}): Promise<RuntimeSetupView[]> {
    if (options.refresh !== false) {
      await refreshRuntimeSearchEnvironment({ force: options.forceShell === true })
    }
    const infos = await detectInstalledRuntimes({ force: options.refresh === true })
    return RUNTIME_CLI_IDS.map((id) => this.toView(id, infos))
  }

  async getState(runtimeId: RuntimeProviderId): Promise<RuntimeSetupView> {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    const states = await this.listStates({ refresh: false })
    return states.find((state) => state.runtimeId === id)!
  }

  private reconcileUncertainOperations(
    infos: readonly RuntimeInfo[],
    targetId?: RuntimeCliId
  ): void {
    let changed = false
    for (const id of targetId ? [targetId] : RUNTIME_CLI_IDS) {
      const latest = this.latestOperationFor(id)
      if (!latest || latest.status !== 'uncertain') continue
      const info = infos.find((item) => item.id === id)
      const binary = this.binaryState(id, info)
      if (binary.status === 'installed' || binary.status === 'version_unknown') {
        latest.status = 'succeeded'
        latest.error = null
        latest.finishedAt = latest.finishedAt ?? this.isoNow()
      } else {
        latest.status = 'failed'
        latest.error = '重新检测后仍未发现可执行文件，请重试安装或填写自定义 Binary Path。'
        latest.finishedAt = latest.finishedAt ?? this.isoNow()
      }
      changed = true
      this.audit('runtime.install_reconciled', id, {
        operationId: latest.operationId,
        reconciledStatus: latest.status
      })
    }
    if (changed) this.persistOperations()
  }

  async refresh(input: { runtimeId?: RuntimeProviderId; forceShell?: boolean } = {}): Promise<RuntimeSetupView[]> {
    await refreshRuntimeSearchEnvironment({ force: input.forceShell === true })
    const infos = await detectInstalledRuntimes({ force: true })
    const targetId = input.runtimeId ? runtimeForId(input.runtimeId) ?? undefined : undefined
    this.reconcileUncertainOperations(infos, targetId)
    const states = RUNTIME_CLI_IDS.map((id) => this.toView(id, infos))
    return input.runtimeId ? states.filter((state) => state.runtimeId === input.runtimeId) : states
  }

  async setBinaryPath(input: {
    runtimeId: RuntimeProviderId
    binaryPath: string | null
  }): Promise<RuntimeSetupView> {
    const id = runtimeForId(input.runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${input.runtimeId}`)
    const raw = input.binaryPath?.trim() ?? ''
    if (raw) {
      if (raw.length > 4_096 || /[\0\r\n]/.test(raw)) {
        throw new Error('Binary Path 格式无效。')
      }
      const isBare = !raw.includes('/') && !raw.includes('\\')
      if (isBare && (!/^[A-Za-z0-9._-]+$/.test(raw) || raw.includes('='))) {
        throw new Error('命令名或绝对路径格式无效，不接受 shell 片段或环境变量赋值。')
      }
    }
    const values = setRuntimeCliOverride(this.store, id, raw || null)
    updateRuntimeCliOverrides(values)
    clearRuntimeProtocolObservation(this.store, id)
    this.audit(raw ? 'runtime.binary_path_set' : 'runtime.binary_path_cleared', id, {
      binaryPath: raw || null
    })
    const states = await this.refresh({ runtimeId: id })
    return states[0]!
  }

  prepareInstall(runtimeId: RuntimeProviderId): RuntimeInstallPlan {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    if (getRuntimeCliOverrides(this.store)[id]) {
      throw new Error('已设置自定义 Binary Path，不能覆盖安装。先清除自定义路径。')
    }
    const descriptor = getRuntimeCliDescriptor(id)
    const sourceUrl = this.installSourceUrl(id)
    if (!descriptor.installer || !sourceUrl) {
      throw new Error('当前 Runtime 或平台没有可用的官方安装计划。')
    }
    const createdAt = this.now()
    const expiresAt = new Date(createdAt.getTime() + PLAN_TTL_MS)
    const rawInstallDir =
      descriptor.defaultInstallDirs[process.platform]?.[0] ?? '~/.local/bin'
    const installDir =
      rawInstallDir === '~'
        ? this.homeDir
        : rawInstallDir.startsWith('~/')
          ? join(this.homeDir, rawInstallDir.slice(2))
          : expandHome(rawInstallDir)
    const base: Omit<RuntimeInstallPlan, 'planHash'> = {
      planId: `rip_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      runtimeId: id,
      strategy: 'official_script',
      platform: process.platform,
      arch: process.arch,
      sourceUrl,
      documentationUrl: descriptor.installer.documentationUrl,
      displayCommand: buildInstallDisplayCommand(process.platform, sourceUrl),
      installDir,
      modifiesShellProfile: false,
      requiresNetwork: true,
      usesSudo: false,
      timeoutMs: Math.min(descriptor.installer.timeoutMs ?? INSTALL_TIMEOUT_MS, INSTALL_TIMEOUT_MS),
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    }
    const plan = InstallPlanSchema.parse({ ...base, planHash: planHashFor(base) }) as RuntimeInstallPlan
    this.plans.set(plan.planId, plan)
    this.audit('runtime.install_plan_prepared', id, {
      planId: plan.planId,
      sourceUrl: plan.sourceUrl,
      platform: plan.platform,
      arch: plan.arch
    })
    return { ...plan }
  }

  async startInstall(input: { planId: string; planHash: string }): Promise<RuntimeInstallState> {
    const parsedId = z.string().min(1).max(128).safeParse(input?.planId)
    const parsedHash = z.string().min(1).max(128).safeParse(input?.planHash)
    if (!parsedId.success || !parsedHash.success) throw new Error('安装计划参数无效。')
    const plan = this.plans.get(parsedId.data)
    if (!plan || plan.planId !== parsedId.data) throw new Error('安装计划不存在或已失效，请重新生成。')
    if (plan.planHash !== parsedHash.data) throw new Error('安装计划校验失败：planHash 不匹配。')
    if (PlanHashForPlan(plan) !== plan.planHash) throw new Error('安装计划内容已被修改，拒绝执行。')
    const activeBeforeStart = this.activeOperationFor(plan.runtimeId)
    if (activeBeforeStart) return { ...activeBeforeStart }
    if (Date.parse(plan.expiresAt) <= this.now().getTime()) throw new Error('安装计划已过期，请重新确认。')
    if (getRuntimeCliOverrides(this.store)[plan.runtimeId]) {
      throw new Error('自定义 Binary Path 已生效，拒绝覆盖安装。')
    }

    const operation: RuntimeInstallState = {
      operationId: `rio_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      runtimeId: plan.runtimeId,
      planId: plan.planId,
      planHash: plan.planHash,
      status: 'running',
      startedAt: this.isoNow(),
      finishedAt: null,
      exitCode: null,
      error: null,
      logAvailable: true
    }
    this.operations.push(operation)
    this.persistOperations()
    const controller = new AbortController()
    this.activeInstallers.set(operation.operationId, controller)
    this.audit('runtime.install_started', plan.runtimeId, {
      operationId: operation.operationId,
      planId: plan.planId
    })
    void this.executeInstall(plan, operation, controller).catch((error) => {
      this.finishOperation(operation.operationId, 'failed', null, errorText(error))
    })
    return { ...operation }
  }

  private finishOperation(
    operationId: string,
    status: RuntimeInstallState['status'],
    exitCode: number | null,
    error: string | null
  ): void {
    const operation = this.operations.find((item) => item.operationId === operationId)
    if (!operation || operation.status !== 'running') return
    operation.status = status
    operation.exitCode = exitCode
    operation.error = error
    operation.finishedAt = this.isoNow()
    operation.logAvailable = existsSync(this.logPath(operationId))
    this.plans.delete(operation.planId)
    this.activeInstallers.delete(operationId)
    this.persistOperations()
    this.audit(
      status === 'succeeded' ? 'runtime.install_succeeded' : `runtime.install_${status}`,
      operation.runtimeId,
      { operationId, exitCode },
      error
    )
  }

  private async executeInstall(
    plan: RuntimeInstallPlan,
    operation: RuntimeInstallState,
    controller: AbortController
  ): Promise<void> {
    clearRuntimeProtocolObservation(this.store, plan.runtimeId)
    let result: RuntimeInstallRunResult
    try {
      result = await this.installRunner({
        command: plan.displayCommand,
        runtimeId: plan.runtimeId,
        sourceUrl: plan.sourceUrl,
        timeoutMs: plan.timeoutMs,
        signal: controller.signal,
        onOutput: (chunk) => this.appendLog(operation.operationId, chunk)
      })
    } catch (error) {
      if (controller.signal.aborted) {
        this.finishOperation(operation.operationId, 'cancelled', null, '安装已取消')
      } else {
        this.finishOperation(operation.operationId, 'failed', null, errorText(error))
      }
      return
    }
    if (controller.signal.aborted) {
      this.finishOperation(operation.operationId, 'cancelled', result.exitCode, '安装已取消')
      return
    }
    if (result.exitCode !== 0 || result.error) {
      this.finishOperation(
        operation.operationId,
        result.spawned && result.exitCode === null ? 'uncertain' : 'failed',
        result.exitCode,
        result.error ?? '安装器失败'
      )
      return
    }
    const fresh = await detectInstalledRuntimes({ force: true })
    const info = fresh.find((item) => item.id === plan.runtimeId)
    if (!info?.available || !resolveRuntimeCliDetailed(plan.runtimeId).command) {
      this.finishOperation(
        operation.operationId,
        'uncertain',
        result.exitCode,
        '安装器已退出，但尚未解析到可执行文件或版本验证失败，请先重新检测。'
      )
      return
    }
    this.finishOperation(operation.operationId, 'succeeded', result.exitCode, null)
  }

  cancelInstall(operationId: string): RuntimeInstallState {
    const operation = this.operations.find((item) => item.operationId === operationId)
    if (!operation) throw new Error('安装操作不存在。')
    if (operation.status !== 'running') return { ...operation }
    const controller = this.activeInstallers.get(operationId)
    controller?.abort()
    this.audit('runtime.install_cancel_requested', operation.runtimeId, { operationId })
    return { ...operation }
  }

  getInstallState(operationId: string): RuntimeInstallState {
    const operation = this.operations.find((item) => item.operationId === operationId)
    if (!operation) throw new Error('安装操作不存在。')
    return { ...operation }
  }

  getInstallLogs(operationId: string): RuntimeInstallLogs {
    const operation = this.operations.find((item) => item.operationId === operationId)
    if (!operation) throw new Error('安装操作不存在。')
    const path = this.logPath(operation.operationId)
    if (!existsSync(path)) return { operationId, text: '', truncated: false }
    const size = statSync(path).size
    const start = Math.max(0, size - MAX_LOG_BYTES)
    const truncated = start > 0
    const fd = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(size, MAX_LOG_BYTES))
      const bytes = readSync(fd, buffer, 0, buffer.length, start)
      return { operationId, text: buffer.subarray(0, bytes).toString('utf-8'), truncated }
    } finally {
      closeSync(fd)
    }
  }

  async verify(runtimeId: RuntimeProviderId, level: 'binary' | 'protocol' | 'auth'): Promise<RuntimeSetupView> {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    if (level === 'binary') return this.getState(id)
    if (level === 'auth') {
      if (id !== 'cli_codex') {
        const states = await this.listStates({ refresh: true })
        return states.find((state) => state.runtimeId === id)!
      }
      const accountObservation = await probeCodexAccount(this.dataDir)
      return {
        ...this.toView(id, getCachedRuntimeDetection()?.runtimes ?? []),
        accountObservation
      }
    }
    const infos = await detectInstalledRuntimes()
    const binary = this.binaryState(id, infos.find((item) => item.id === id))
    const descriptor = getRuntimeCliDescriptor(id)
    if (!protocolRequired(descriptor.driverKind)) {
      saveRuntimeProtocolObservation(this.store, id, {
        status: 'not_applicable',
        detail: '该 Runtime 不通过常驻会话协议运行，无需 ACP/app-server 握手。',
        verifiedAt: this.isoNow(),
        binaryPath: binary.resolvedPath,
        version: binary.version,
        engineIdentityKey: binary.engineIdentityKey ?? null
      })
      return this.getState(id)
    }
    if (!this.verifyProtocol) {
      saveRuntimeProtocolObservation(this.store, id, {
        status: 'failed',
        detail: '宿主未配置协议验证器。',
        verifiedAt: this.isoNow(),
        binaryPath: binary.resolvedPath,
        version: binary.version,
        engineIdentityKey: binary.engineIdentityKey ?? null
      })
      return this.getState(id)
    }
    if (binary.status !== 'installed' && binary.status !== 'version_unknown') {
      throw new Error('Binary 尚未就绪，不能验证协议。')
    }
    const result = await this.verifyProtocol(id)
    saveRuntimeProtocolObservation(this.store, id, {
      status: result.ok ? 'verified' : 'failed',
      detail: result.detail,
      verifiedAt: this.isoNow(),
      binaryPath: binary.resolvedPath,
      version: binary.version,
      engineIdentityKey: binary.engineIdentityKey ?? null
    })
    this.audit(
      result.ok ? 'runtime.protocol_verified' : 'runtime.protocol_verification_failed',
      id,
      {},
      result.ok ? null : result.detail
    )
    return this.getState(id)
  }

  async runRealProbe(runtimeId: RuntimeProviderId, approved: true, modelOverride?: string): Promise<RuntimeSetupView> {
    if (approved !== true) throw new Error('真实调用需要用户明确确认。')
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    // 实测当时的二进制身份先取好，落库后由读取方与当前身份比对（随版本作废）。
    // 没跑起来（未获批准、Runtime 不支持，执行器抛错）不写记录。
    if (modelOverride !== undefined) {
      const model = modelOverride.trim()
      if (!model || model.length > 256 || /^-|[\x00-\x1F]/.test(model)) throw new Error('模型 ID 无效')
      const result = await runMemberDeliveryLiveTest(this.store, id, { modelOverride: model })
      if (!result.ok) throw new Error(result.error || '指定模型交付实测失败')
      return { ...await this.getState(id), modelReadiness: modelReadiness(this.store, {runtimeId:id, modelOverride:model}) }
    }
    const before = await this.getState(id)
    const result = await this.realProbeRunner(id)
    saveRuntimeLiveTestObservation(this.store, id, {
      status: result.ok ? 'passed' : 'failed',
      at: this.isoNow(),
      detail: result.ok ? null : truncateDetail(result.error ?? result.output ?? '', 300),
      binaryPath: before.binary.resolvedPath,
      version: before.binary.version,
      engineIdentityKey: before.binary.engineIdentityKey ?? null,
      contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
    })
    return this.getState(id)
  }

  prepareAuth(runtimeId: RuntimeProviderId): RuntimeAuthState {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    const descriptor = getRuntimeCliDescriptor(id)
    const existing = this.activeAuth.get(id)
    if (existing && (existing.phase === 'starting' || existing.phase === 'waiting_user' || existing.phase === 'verifying')) {
      return { ...existing }
    }
    const now = this.isoNow()
    const state: RuntimeAuthState = {
      operationId: `ria_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      runtimeId: id,
      phase: 'waiting_user',
      interaction: {
        kind: 'terminal',
        message: `请在本机完成 ${descriptor.label} 的登录（${descriptor.auth.documentationUrl}），完成后点击“我已登录”重新检测。`,
        acceptsInput: false
      },
      error: null,
      startedAt: now,
      finishedAt: null
    }
    this.activeAuth.set(id, state)
    this.audit('runtime.auth_waiting_user', id, { operationId: state.operationId })
    return { ...state }
  }

  respondAuth(input: { operationId: string; response: string }): RuntimeAuthState {
    const state = [...this.activeAuth.values()].find((item) => item.operationId === input.operationId)
    if (!state) throw new Error('登录操作不存在。')
    if (state.phase !== 'waiting_user') return { ...state }
    if (typeof input.response !== 'string' || input.response.length > 4_096) {
      throw new Error('登录确认参数无效。')
    }
    state.phase = 'verifying'
    this.audit('runtime.auth_verify_requested', state.runtimeId, { operationId: state.operationId })
    return { ...state }
  }

  async verifyAuthResult(runtimeId: RuntimeProviderId): Promise<RuntimeAuthState> {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    const existing = this.activeAuth.get(id)
    if (!existing) {
      return {
        operationId: null,
        runtimeId: id,
        phase: 'idle',
        interaction: null,
        error: null,
        startedAt: null,
        finishedAt: null
      }
    }
    if (existing.phase === 'cancelled' || existing.phase === 'succeeded') return { ...existing }
    const states = await this.listStates({ refresh: true })
    const state = states.find((item) => item.runtimeId === id)!
    if (state.auth.status === 'ready') {
      existing.phase = 'succeeded'
      existing.interaction = null
      existing.error = null
      existing.finishedAt = this.isoNow()
    } else if (state.auth.status === 'unknown') {
      // 该 CLI 不支持只读登录状态探测：按用户确认放行，后续由协议握手或实际运行核验凭据
      existing.phase = 'succeeded'
      existing.interaction = null
      existing.error = null
      existing.finishedAt = this.isoNow()
    } else {
      existing.phase = 'failed'
      existing.error = state.auth.detail === CODEX_AUTH_REQUIRED
        ? CODEX_AUTH_REQUIRED
        : '尚未检测到已登录凭据。请先在终端完成登录，再重新检测。'
      existing.finishedAt = this.isoNow()
    }
    this.audit(
      existing.phase === 'succeeded' ? 'runtime.auth_succeeded' : 'runtime.auth_failed',
      id,
      { operationId: existing.operationId },
      existing.error
    )
    return { ...existing }
  }

  cancelAuth(operationId: string): RuntimeAuthState {
    const state = [...this.activeAuth.values()].find((item) => item.operationId === operationId)
    if (!state) throw new Error('登录操作不存在。')
    if (state.phase === 'succeeded' || state.phase === 'failed' || state.phase === 'cancelled') return { ...state }
    state.phase = 'cancelled'
    state.interaction = null
    state.finishedAt = this.isoNow()
    this.audit('runtime.auth_cancelled', state.runtimeId, { operationId })
    return { ...state }
  }

  getOnboarding(): RuntimeOnboardingState {
    const stored = getRuntimeOnboardingState(this.store)
    if (stored) return stored
    return {
      schemaVersion: 1,
      status: 'not_started',
      projectId: null,
      activeRuntimeId: null,
      step: this.store.listProjects().length === 0 ? 'create_project' : 'discover',
      origin: { kind: 'global_board' },
      updatedAt: this.isoNow(),
      skippedAt: null,
      completedAt: null
    }
  }

  startOnboarding(projectId: string, origin: RuntimeOnboardingOrigin): RuntimeOnboardingState {
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('项目不存在。')
    this.validateOrigin(origin, projectId)
    const existing = getRuntimeOnboardingState(this.store)
    if (existing && (existing.status === 'completed' || existing.status === 'skipped')) {
      return existing
    }
    const state: RuntimeOnboardingState = {
      schemaVersion: 1,
      status: 'in_progress',
      projectId,
      activeRuntimeId: existing?.projectId === projectId ? existing.activeRuntimeId : null,
      step: 'discover',
      origin,
      updatedAt: this.isoNow(),
      skippedAt: existing?.skippedAt ?? null,
      completedAt: null
    }
    saveRuntimeOnboardingState(this.store, state)
    this.audit('runtime.onboarding_started', null, { projectId, originKind: origin.kind })
    return state
  }

  private validateOrigin(origin: RuntimeOnboardingOrigin, projectId: string): void {
    if (!origin || typeof origin !== 'object') throw new Error('冷启动入口无效。')
    if (origin.kind === 'global_board') return
    if (origin.projectId !== projectId) throw new Error('冷启动入口与项目不匹配。')
    if (origin.kind === 'task_runtime_gate') {
      const task = this.store.getTask(origin.taskId)
      if (!task || task.projectId !== projectId) throw new Error('任务入口无效。')
    }
  }

  skipOnboarding(projectId: string): RuntimeOnboardingState {
    if (!projectId) {
      const skipped: RuntimeOnboardingState = {
        schemaVersion: 1,
        status: 'skipped',
        projectId: null,
        activeRuntimeId: null,
        step: 'complete',
        origin: { kind: 'global_board' },
        updatedAt: this.isoNow(),
        skippedAt: this.isoNow(),
        completedAt: null
      }
      saveRuntimeOnboardingState(this.store, skipped)
      this.audit('runtime.onboarding_skipped', null, { projectId: null })
      return skipped
    }
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('项目不存在。')
    const existing = getRuntimeOnboardingState(this.store)
    if (existing?.projectId !== projectId) {
      if (existing && existing.status === 'completed') return existing
      const skipped: RuntimeOnboardingState = {
        schemaVersion: 1,
        status: 'skipped',
        projectId,
        activeRuntimeId: null,
        step: 'complete',
        origin: { kind: 'project_team', projectId },
        updatedAt: this.isoNow(),
        skippedAt: this.isoNow(),
        completedAt: null
      }
      saveRuntimeOnboardingState(this.store, skipped)
      this.audit('runtime.onboarding_skipped', null, { projectId })
      return skipped
    }
    if (existing.status === 'completed') return existing
    const next: RuntimeOnboardingState = {
      ...existing,
      status: 'skipped',
      step: 'complete',
      skippedAt: this.isoNow(),
      updatedAt: this.isoNow()
    }
    saveRuntimeOnboardingState(this.store, next)
    this.audit('runtime.onboarding_skipped', null, { projectId })
    return next
  }

  resumeOnboarding(projectId: string): RuntimeOnboardingState {
    const existing = getRuntimeOnboardingState(this.store)
    if (!existing || existing.projectId !== projectId) {
      const project = this.store.getProject(projectId)
      if (!project) throw new Error('项目不存在。')
      const state: RuntimeOnboardingState = {
        schemaVersion: 1,
        status: 'in_progress',
        projectId,
        activeRuntimeId: null,
        step: 'discover',
        origin: { kind: 'project_team', projectId },
        updatedAt: this.isoNow(),
        skippedAt: null,
        completedAt: null
      }
      saveRuntimeOnboardingState(this.store, state)
      this.audit('runtime.onboarding_started', null, { projectId, originKind: 'project_team' })
      return state
    }
    if (existing.status === 'completed') return existing
    const next: RuntimeOnboardingState = {
      ...existing,
      status: 'in_progress',
      step: 'discover',
      updatedAt: this.isoNow()
    }
    saveRuntimeOnboardingState(this.store, next)
    this.audit('runtime.onboarding_resumed', null, { projectId })
    return next
  }

  async completeOnboarding(
    projectId: string,
    runtimeId: RuntimeProviderId
  ): Promise<RuntimeOnboardingState> {
    const id = runtimeForId(runtimeId)
    if (!id) throw new Error(`不支持的 Runtime：${runtimeId}`)
    if (getRuntimeCliDescriptor(id).kind !== 'agent') {
      throw new Error('媒体 CLI 不能作为项目管家 Runtime，请选择 Agent Runtime。')
    }
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('项目不存在。')
    const existing = getRuntimeOnboardingState(this.store)
    if (!existing || existing.projectId !== projectId) throw new Error('当前项目没有可完成的冷启动向导。')
    if (existing.status === 'completed') return existing
    const bindings = this.store.listRuntimeBindings(projectId)
    const manager = bindings.find((binding) => binding.agentRole === 'coordinator')
    if (!manager || manager.runtimeId !== id || manager.scope !== 'project') {
      throw new Error('请先将所选 Runtime 保存为当前项目的管家绑定。')
    }
    const state: RuntimeOnboardingState = {
      ...existing,
      status: 'completed',
      step: 'complete',
      activeRuntimeId: id,
      updatedAt: this.isoNow(),
      skippedAt: null,
      completedAt: this.isoNow()
    }
    saveRuntimeOnboardingState(this.store, state)
    this.audit('runtime.onboarding_completed', id, { projectId })
    return state
  }
}

function PlanHashForPlan(plan: RuntimeInstallPlan): string {
  const { planHash: _hash, ...rest } = plan
  return planHashFor(rest)
}
