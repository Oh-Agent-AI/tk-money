import engineLock from '../../../packaging/agent-interaction-lock.json'
import { createHash } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  AGENT_INTERACTION_PROTOCOL_VERSION,
  type AgentInteractionInitializeResult
} from '../../shared/agent-interaction-contracts'
import { AgentInteractionClient, type AgentInteractionClientHandlers, type AgentInteractionClientOptions } from './client'

export interface AgentInteractionLockArtifact {
  sha256: string
  sizeBytes: number
  mode?: string
}

export interface AgentInteractionLock {
  lockVersion: number
  protocolVersion: string
  implementation: string
  version: string
  coreVersion: string
  adapterVersion: string
  repository: string
  sourceCommit: string
  entryFile: string
  schemaFile: string
  artifacts: Record<string, AgentInteractionLockArtifact>
}

export type SidecarProcessState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed'

export class AgentInteractionSidecarError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AgentInteractionSidecarError'
    this.code = code
  }
}

export function sha256FileHex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function verifyLockFileIntegrity(filePath: string, expected: AgentInteractionLockArtifact): void {
  if (!existsSync(filePath)) {
    throw new AgentInteractionSidecarError('SIDECAR_ARTIFACT_MISSING', `sidecar artifact missing: ${basename(filePath)}`)
  }
  const st = lstatSync(filePath)
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new AgentInteractionSidecarError('SIDECAR_ARTIFACT_NOT_REGULAR_FILE', `sidecar artifact is not a regular file: ${basename(filePath)}`)
  }
  if (st.size !== expected.sizeBytes) {
    throw new AgentInteractionSidecarError('SIDECAR_ARTIFACT_SIZE_MISMATCH', `sidecar artifact size mismatch for ${basename(filePath)}`)
  }
  const actualSha = sha256FileHex(filePath)
  if (actualSha !== expected.sha256) {
    throw new AgentInteractionSidecarError('SIDECAR_ARTIFACT_HASH_MISMATCH', `sidecar artifact SHA-256 mismatch for ${basename(filePath)}`)
  }
}

// A release may contain another executable which the verified sidecar loads directly.
// The supervisor is part of the trust boundary: verify its locked bytes before any
// sidecar process starts. Old releases/fixtures without this artifact remain supported.
export function verifyExecutableLockArtifacts(entryPath: string, lock: AgentInteractionLock): void {
  const entry = lock.artifacts[lock.entryFile]
  if (!entry) throw new AgentInteractionSidecarError('SIDECAR_LOCK_INVALID', 'lock missing entryFile artifact hash')
  verifyLockFileIntegrity(entryPath, entry)
  const supervisor = lock.artifacts['windows-job.exe']
  if (supervisor) {
    verifyLockFileIntegrity(join(dirname(entryPath), 'windows-job.exe'), supervisor)
  }
}

export function defaultAgentInteractionLockPath(repoRoot = process.cwd()): string {
  return join(repoRoot, 'packaging', 'agent-interaction-lock.json')
}

export function loadAgentInteractionLock(lockPath = defaultAgentInteractionLockPath()): AgentInteractionLock {
  const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as AgentInteractionLock
  if (parsed.protocolVersion !== AGENT_INTERACTION_PROTOCOL_VERSION || !parsed.entryFile || !parsed.artifacts?.[parsed.entryFile]) {
    throw new AgentInteractionSidecarError('SIDECAR_LOCK_INVALID', 'agent-interaction-lock.json invalid or protocol mismatch')
  }
  return parsed
}

export interface AgentInteractionProcessManagerOptions {
  lock?: AgentInteractionLock
  lockPath?: string
  repoRoot?: string
  resourcesRoot?: string
  entryPath?: string
  binaryPath?: string
  nodeExecutable?: string
  codexExecutable?: string
  technicalCwd?: string
  extraEnv?: Record<string, string>
  env?: NodeJS.ProcessEnv
  allowEnvOverride?: boolean
  enforceHashForEntryPath?: boolean
  startupTimeoutMs?: number
  shutdownTimeoutMs?: number
  clientOptions?: Omit<AgentInteractionClientOptions, 'handlers'>
  handlers?: AgentInteractionClientHandlers
  onCrash?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
}

function redactStderr(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .slice(-16_384)
}

/**
 * Sidecar 进程生命周期宿主管理器（迁移规格 §8.1）：
 * - 每个实例管理一个长期驻留 sidecar；使用独立技术 cwd（不授予业务目录写权限）；
 * - staged 正式产物强制按 lock 校验 size + SHA-256；开发覆盖仅来自显式参数或受控环境变量；
 * - 崩溃后不自动重发在途请求、不自动重启恢复会话；正常退出走 `shutdown` → stdin EOF → SIGKILL 兜底。
 */
export class AgentInteractionProcessManager {
  private child: ChildProcessWithoutNullStreams | null = null
  private clientInstance: AgentInteractionClient | null = null
  private initResult: AgentInteractionInitializeResult | null = null
  private state: SidecarProcessState = 'stopped'
  private stderrTail = ''
  private ownedTechnicalCwd: string | null = null
  private stopPromise: Promise<void> | null = null
  private crashNotified = false

  constructor(private readonly options: AgentInteractionProcessManagerOptions = {}) {}

  get currentState(): SidecarProcessState {
    return this.state
  }

  get client(): AgentInteractionClient {
    if (!this.clientInstance || this.clientInstance.isClosed) {
      throw new AgentInteractionSidecarError('SIDECAR_NOT_RUNNING', 'agent-interaction sidecar is not running')
    }
    return this.clientInstance
  }

  get pid(): number | null {
    return this.child && this.child.exitCode === null && !this.child.killed ? this.child.pid ?? null : null
  }

  getStderrTail(): string {
    return redactStderr(this.stderrTail)
  }

  private get lock(): AgentInteractionLock {
    if (this.options.lock) return this.options.lock
    return loadAgentInteractionLock(this.options.lockPath ?? defaultAgentInteractionLockPath(this.options.repoRoot))
  }

  private resolveLaunchSpec(): { command: string; args: string[]; verified: boolean } {
    const lock = this.lock
    const env = this.options.env ?? process.env
    const allowEnv = this.options.allowEnvOverride !== false

    let entry: string | null = this.options.binaryPath ?? this.options.entryPath ?? null
    if (!entry && allowEnv) {
      entry = env.TK_MONEY_AGENT_INTERACTION_BINARY ?? env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY ?? null
    }

    if (entry) {
      const resolved = resolve(entry)
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        throw new AgentInteractionSidecarError('SIDECAR_ARTIFACT_MISSING', 'configured sidecar entry does not exist')
      }
      const mustVerify = this.options.enforceHashForEntryPath === true
      if (mustVerify) {
        verifyExecutableLockArtifacts(resolved, lock)
      }
      if (this.options.binaryPath || resolved.endsWith('.exe')) {
        return { command: resolved, args: [], verified: mustVerify }
      }
      return {
        command: this.options.nodeExecutable ?? process.execPath,
        args: [resolved],
        verified: mustVerify
      }
    }

    const resourcesRoot = this.options.resourcesRoot ?? join(this.options.repoRoot ?? process.cwd(), 'resources')
    const stagedPath = join(resourcesRoot, 'agent-interaction', lock.entryFile)
    verifyExecutableLockArtifacts(stagedPath, lock)
    return {
      command: this.options.nodeExecutable ?? process.execPath,
      args: [stagedPath],
      verified: true
    }
  }

  async start(): Promise<AgentInteractionInitializeResult> {
    if (this.state === 'running' && this.clientInstance && !this.clientInstance.isClosed && this.initResult) {
      return this.initResult
    }
    if (this.state === 'starting') {
      throw new AgentInteractionSidecarError('SIDECAR_START_IN_PROGRESS', 'sidecar start already in progress')
    }
    if (this.child && this.child.exitCode === null) {
      await this.stop()
    }

    this.state = 'starting'
    this.crashNotified = false
    this.stderrTail = ''

    let lock: AgentInteractionLock
    let launch: { command: string; args: string[]; verified: boolean }
    try {
      lock = this.lock
      launch = this.resolveLaunchSpec()
    } catch (err) {
      this.state = 'stopped'
      this.cleanupOwnedCwd()
      throw err
    }
    let cwd = this.options.technicalCwd
    if (!cwd) {
      cwd = mkdtempSync(join(tmpdir(), 'tk-ai-sidecar-'))
      try { chmodSync(cwd, 0o700) } catch { /* best effort */ }
      this.ownedTechnicalCwd = cwd
    } else {
      if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true, mode: 0o700 })
      this.ownedTechnicalCwd = null
    }

    const baseEnv = this.options.env ?? process.env
    const childEnv: NodeJS.ProcessEnv = {
      PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: baseEnv.LANG ?? 'en_US.UTF-8',
      ...(baseEnv.HOME ? { HOME: baseEnv.HOME } : {}),
      ...(baseEnv.TMPDIR ? { TMPDIR: baseEnv.TMPDIR } : {}),
      ELECTRON_RUN_AS_NODE: '1',
      ...this.options.extraEnv
    }
    if (this.options.codexExecutable) {
      childEnv.AGENT_INTERACTION_CODEX_BINARY = this.options.codexExecutable
    }

    const child = spawn(launch.command, launch.args, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child

    child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-65_536)
    })

    const client = new AgentInteractionClient(child.stdout, child.stdin, {
      ...this.options.clientOptions,
      handlers: this.options.handlers
    })
    this.clientInstance = client

    child.on('error', (err) => {
      client.terminate(new AgentInteractionSidecarError('SIDECAR_SPAWN_ERROR', redactStderr(err.message)), false)
      this.handleUnexpectedExit(null, null)
    })
    child.on('exit', (code, signal) => {
      client.terminate(
        new AgentInteractionSidecarError('SIDECAR_EXITED', `sidecar exited (code=${code}, signal=${signal})`),
        false
      )
      this.handleUnexpectedExit(code, signal)
    })

    try {
      const result = await client.initialize('tk-money-host', this.options.startupTimeoutMs ?? 15_000)
      if (result.protocolVersion !== lock.protocolVersion) {
        throw new AgentInteractionSidecarError('SIDECAR_PROTOCOL_MISMATCH', `protocol mismatch: ${result.protocolVersion}`)
      }
      if (launch.verified && (result.coreVersion !== lock.coreVersion || result.adapterVersion !== lock.adapterVersion)) {
        throw new AgentInteractionSidecarError(
          'SIDECAR_VERSION_MISMATCH',
          `sidecar version mismatch: core=${result.coreVersion} adapter=${result.adapterVersion}, lock expects core=${lock.coreVersion} adapter=${lock.adapterVersion}`
        )
      }
      this.initResult = result
      this.state = 'running'
      return result
    } catch (err) {
      this.state = 'stopped'
      client.close()
      await this.terminateChildProcess(child, 2_000)
      this.cleanupOwnedCwd()
      throw err
    }
  }

  private handleUnexpectedExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.state === 'stopping' || this.state === 'stopped') {
      if (this.state === 'stopping') this.state = 'stopped'
      return
    }
    this.state = 'crashed'
    this.initResult = null
    if (!this.crashNotified) {
      this.crashNotified = true
      this.options.onCrash?.({ code, signal, stderrTail: this.getStderrTail() })
    }
  }

  private async terminateChildProcess(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolveExit) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        resolveExit()
      }
      const onExit = (): void => finish()
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch { /* already gone */ }
        }
        const hardTimer = setTimeout(finish, 500)
        if (typeof hardTimer.unref === 'function') hardTimer.unref()
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      child.once('exit', onExit)
      try { child.stdin.end() } catch { /* ignore */ }
    })
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = this.doStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  private async doStop(): Promise<void> {
    const child = this.child
    const client = this.clientInstance
    this.state = 'stopping'
    if (child && child.exitCode === null && child.signalCode === null && client && !client.isClosed) {
      try {
        await client.shutdown(this.options.shutdownTimeoutMs ?? 5_000)
      } catch {
        // shutdown request timeout / sidecar busy — fall through to signal escalation
      }
    }
    client?.close()
    if (child) {
      await this.terminateChildProcess(child, this.options.shutdownTimeoutMs ?? 5_000)
    }
    this.child = null
    this.clientInstance = null
    this.initResult = null
    this.state = 'stopped'
    this.cleanupOwnedCwd()
  }

  private cleanupOwnedCwd(): void {
    if (this.ownedTechnicalCwd) {
      try {
        rmSync(this.ownedTechnicalCwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch (error) {
        console.warn('[agent-interaction] temporary directory cleanup failed:', (error as NodeJS.ErrnoException).code ?? 'unknown')
      }
      this.ownedTechnicalCwd = null
    }
  }
}

/** All production paths use the bundled lock, including model discovery and one-shot calls. */
export function productionSidecarOptions(env: NodeJS.ProcessEnv = process.env): AgentInteractionProcessManagerOptions {
  const resourcesRoot = env.ADE_PACKAGED_RESOURCES
  const extraEnv: Record<string, string> = {}
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    const value = env[name]
    if (!value) continue
    try {
      const url = new URL(value)
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
          !url.search && !url.hash && url.pathname === '/') extraEnv[name] = url.origin
    } catch { /* invalid proxy configuration is not a trusted launch parameter */ }
  }
  for (const name of ['NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'CODEX_PROXY_CERT', 'NODE_EXTRA_CA_CERTS']) {
    if (env[name]) extraEnv[name] = env[name]!
  }
  return {
    lock: engineLock,
    extraEnv,
    enforceHashForEntryPath: true,
    ...(resourcesRoot ? { resourcesRoot, allowEnvOverride: false } : {})
  }
}
