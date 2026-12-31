import { codexLoginStatus, needsCodexLogin, CODEX_AUTH_REQUIRED } from './codex-auth'
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { z } from 'zod'
import type { RuntimeInfo, RuntimeProviderId, RuntimeTestResult } from '../../shared/contracts'
import {
  getRuntimeCliDescriptor,
  type RuntimeCliId
} from '../../shared/runtime-cli-descriptors'
import { getRuntimeRealRuns, runStructuredCli } from './cli-runner'
import {
  BUNDLED_DSH_VERSION,
  buildBundledDshEnv,
  bundledDshContentHash,
  resolveDshRuntime,
  type DshRuntimeResolution,
  type DshRuntimeSource,
  type ResolveDshRuntimeOptions
} from './dsh-runtime'
import { killProcessTree } from './run-controller'

export interface ResolvedCommand {
  executable: string
  prefixArgs: string[]
  resolvedPath: string
  /** 启动该命令必须附带的环境变量（如 DSH 桌面版要 ELECTRON_RUN_AS_NODE=1） */
  env?: Record<string, string>
  /**
   * 未设置/inherit：继承宿主 process.env 后合并 env（所有既有外部 CLI 的旧行为）。
   * isolated：只用 DSH 启动环境白名单 + env（TK-Money 内置 DSH 专用）。
   */
  envPolicy?: 'inherit' | 'isolated'
  /** cli_dsh 来源标记；由 resolveCliDshRuntime 填写，其他运行时缺省。 */
  dshSource?: DshRuntimeSource
  /** bundled DSH 的固定版本，写入启动日志便于核对。 */
  dshVersion?: string
}

interface ProbeOutput {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  error: string | null
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const CONNECTIVITY_TEST_TIMEOUT_MS = 15_000

// agy.exe 近 300MB，冷启动加载明显慢于 npm 系 CLI：5 秒默认探测曾在冷启动时超时，
// 探测超时又读不到 fallback package.json（agy 是独立二进制），导致 version 记成 null。
// 给 agy 更宽的超时并在超时后重试一次；其余 CLI 维持 5 秒。
const AGY_PROBE_TIMEOUT_MS = 12_000

function probeTimeoutMsFor(id: Exclude<RuntimeProviderId, 'local_builtin'>): number {
  return id === 'cli_agy' ? AGY_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS
}

const CLI_BINARY_NAMES: Record<Exclude<RuntimeProviderId, 'local_builtin'>, string> = {
  cli_agy: 'agy',
  cli_codex: 'codex',
  cli_claude: 'claude',
  cli_gemini: 'gemini',
  cli_dsh: 'dsh',
  cli_dsh_external: 'dsh',
  cli_mcode: 'mcode',
  cli_zcode: 'zcode',
  cli_kimi: 'kimi',
  cli_mmx: 'mmx'
}

export type RuntimeCliResolutionSource =
  | 'override'
  | 'path'
  | 'default_dir'
  | 'bundled'
  | 'none'

export interface RuntimeCliResolution {
  runtimeId: RuntimeProviderId
  command: ResolvedCommand | null
  source: RuntimeCliResolutionSource
  error: string | null
}

export interface RuntimeCliResolverConfig {
  overrides?: Partial<Record<RuntimeCliId, string>>
  includeDefaultDirs?: boolean
  homeDir?: string
}

const defaultDirsEnabledByRuntime =
  Boolean(process.versions.electron) || process.env.ADE_RUNTIME_DEFAULT_DIRS === '1'

let runtimeCliOverrides: Partial<Record<RuntimeCliId, string>> = {}
let includeDefaultSearchDirs = defaultDirsEnabledByRuntime
let resolverHomeDir = homedir()
let resolverGeneration = 0

function normalizeDshBinaryOverrides(input: Partial<Record<RuntimeCliId, string>>) {
  const result = { ...input }
  if (result.cli_dsh && !result.cli_dsh_external) result.cli_dsh_external = result.cli_dsh
  delete result.cli_dsh
  return result
}

export function configureRuntimeCliResolver(config: RuntimeCliResolverConfig = {}): void {
  runtimeCliOverrides = normalizeDshBinaryOverrides(config.overrides ?? {})
  includeDefaultSearchDirs = config.includeDefaultDirs ?? defaultDirsEnabledByRuntime
  resolverHomeDir = config.homeDir ?? homedir()
  resolverGeneration += 1
  invalidateRuntimeDetectionCache()
}

export function updateRuntimeCliOverrides(
  overrides: Partial<Record<RuntimeCliId, string>>
): void {
  runtimeCliOverrides = normalizeDshBinaryOverrides(overrides)
  resolverGeneration += 1
  invalidateRuntimeDetectionCache()
}

export function resetRuntimeCliResolverForTests(): void {
  configureRuntimeCliResolver({
    overrides: {},
    includeDefaultDirs: defaultDirsEnabledByRuntime,
    homeDir: homedir()
  })
}

export function getConfiguredRuntimeCliOverride(runtimeId: RuntimeCliId): string | null {
  return runtimeCliOverrides[runtimeId] ?? null
}

export function getRuntimeCliResolverGeneration(): number {
  return resolverGeneration
}

function expandConfiguredDir(rawDir: string): string {
  let expanded = rawDir.trim()
  if (expanded === '~') {
    expanded = resolverHomeDir
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(resolverHomeDir, expanded.slice(2))
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match)
  return expanded
}

function defaultSearchDirsFor(id: Exclude<RuntimeProviderId, 'local_builtin'>): string[] {
  if (!includeDefaultSearchDirs) return []
  const descriptor = getRuntimeCliDescriptor(id)
  const dirs = [...(descriptor.defaultInstallDirs[process.platform] ?? [])]
  if (process.platform === 'darwin') {
    dirs.push(join(resolverHomeDir, 'Library', 'pnpm'))
  } else if (process.platform === 'linux') {
    dirs.push(join(resolverHomeDir, '.local', 'share', 'pnpm'))
  }
  return dirs.map(expandConfiguredDir).filter(Boolean)
}

let loginShellPathLoaded = false
let loginShellRefreshInFlight: Promise<void> | null = null

function shouldRefreshLoginShellPath(force: boolean, explicitShell: boolean): boolean {
  if (process.platform === 'win32') return explicitShell && force
  if (force) return true
  return (
    loginShellPathLoaded === false &&
    (Boolean(process.versions.electron) || process.env.ADE_RUNTIME_FORCE_LOGIN_SHELL === '1')
  )
}

/** Bounded login-shell PATH refresh. Only PATH is imported; profile output is discarded. */
export async function refreshRuntimeSearchEnvironment(
  options: { force?: boolean; timeoutMs?: number; shell?: string } = {}
): Promise<{ refreshed: boolean; detail: string | null }> {
  const explicitShell = typeof options.shell === 'string' && options.shell.trim().length > 0
  if (!shouldRefreshLoginShellPath(options.force === true, explicitShell)) {
    return { refreshed: false, detail: null }
  }
  if (loginShellRefreshInFlight) {
    await loginShellRefreshInFlight
    return { refreshed: true, detail: null }
  }
  const shell =
    options.shell ??
    (process.env.SHELL && process.env.SHELL.startsWith('/') ? process.env.SHELL : '/bin/zsh')
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 10_000, 30_000))
  loginShellRefreshInFlight = new Promise<void>((done) => {
    execFile(
      shell,
      ['-ilc', 'printf "__TK_MONEY_PATH__%s\\n" "$PATH"'],
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        encoding: 'utf-8',
        windowsHide: true,
        ...(process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(shell) ? { shell: true } : {})
      },
      (error, stdout) => {
        loginShellPathLoaded = true
        loginShellRefreshInFlight = null
        if (error) {
          done()
          return
        }
        const line = String(stdout)
          .split(/\r?\n/)
          .find((item) => item.startsWith('__TK_MONEY_PATH__'))
        if (!line) {
          done()
          return
        }
        const shellDirs = line
          .slice('__TK_MONEY_PATH__'.length)
          .split(delimiter)
          .map((dir) => dir.trim())
          .filter((dir) => dir && !/[\0\r\n]/.test(dir))
          .slice(0, 128)
        const merged: string[] = []
        const seen = new Set<string>()
        for (const dir of [...pathEnvDirs(), ...shellDirs]) {
          const key = process.platform === 'win32' ? dir.toLowerCase() : dir
          if (!seen.has(key)) {
            seen.add(key)
            merged.push(dir)
          }
        }
        process.env.PATH = merged.join(delimiter)
        resolverGeneration += 1
        done()
      }
    )
  })
  await loginShellRefreshInFlight
  return { refreshed: true, detail: null }
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isExecutableFilePosix(filePath: string): boolean {
  if (!isExistingFile(filePath)) return false
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
}

function extractVersionLine(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`
  const lines = stripAnsi(combined)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return null
  return lines[0].slice(0, 120)
}

function readFallbackPackageVersion(cmd: ResolvedCommand): string | null {
  const entry = cmd.prefixArgs[0]
  if (!entry) return null
  let current = dirname(entry)
  for (let depth = 0; depth < 5; depth++) {
    const pkgPath = join(current, 'package.json')
    if (isExistingFile(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: unknown }
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim()
        }
      } catch {
        // ignore malformed package.json
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function isNodeBinaryPath(candidatePath: string): boolean {
  const name = basename(candidatePath).toLowerCase()
  return name === 'node.exe' || name === 'node'
}

export function resolveWindowsNpmShim(shimPath: string): ResolvedCommand | null {
  if (!shimPath) return null
  const absShimPath = resolve(shimPath)
  if (!isExistingFile(absShimPath)) {
    return null
  }

  const ext = extname(absShimPath).toLowerCase()
  if (ext === '.exe') {
    return {
      executable: absShimPath,
      prefixArgs: [],
      resolvedPath: absShimPath
    }
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return {
      executable: process.execPath,
      prefixArgs: [absShimPath],
      resolvedPath: absShimPath
    }
  }

  let content: string
  try {
    content = readFileSync(absShimPath, 'utf-8')
  } catch {
    return null
  }

  const baseDir = dirname(absShimPath)

  // 1. Prefer relative Node JS/MJS/CJS entrypoints referenced via %dp0%, %~dp0, or $basedir
  const relJsRegex = /(?:%dp0%|%~dp0|\$basedir)[\\/]?([^"'\r\n]+?\.(?:mjs|cjs|js))\b/gi
  for (const match of content.matchAll(relJsRegex)) {
    const relTarget = match[1]?.trim()
    if (!relTarget) continue
    const candidate = resolve(baseDir, relTarget.replace(/\\/g, '/'))
    if (isExistingFile(candidate)) {
      return {
        executable: process.execPath,
        prefixArgs: [candidate],
        resolvedPath: absShimPath
      }
    }
  }

  // 2. Native .exe referenced via %dp0%, %~dp0, or $basedir (e.g., claude.cmd -> claude.exe),
  //    explicitly excluding node.exe / node$exe runtime probes.
  const relExeRegex = /(?:%dp0%|%~dp0|\$basedir)[\\/]?([^"'\r\n]+?(?:\.exe|\$exe))(?=["'\s]|$)/gi
  for (const match of content.matchAll(relExeRegex)) {
    const rawRelTarget = match[1]?.trim()
    if (!rawRelTarget) continue
    const normalizedRel = rawRelTarget.replace(/\$exe$/i, '.exe').replace(/\\/g, '/')
    const candidate = resolve(baseDir, normalizedRel)
    if (isNodeBinaryPath(candidate)) {
      continue
    }
    if (isExistingFile(candidate)) {
      return {
        executable: candidate,
        prefixArgs: [],
        resolvedPath: candidate
      }
    }
  }

  // 3. Quoted absolute JS entrypoint or native .exe inside shim
  const absJsRegex = /["']([A-Za-z]:[\\/][^"'\r\n]+?\.(?:mjs|cjs|js))["']/gi
  for (const match of content.matchAll(absJsRegex)) {
    const candidate = match[1]?.trim()
    if (candidate && isExistingFile(candidate)) {
      return {
        executable: process.execPath,
        prefixArgs: [resolve(candidate)],
        resolvedPath: absShimPath
      }
    }
  }

  const absExeRegex = /["']([A-Za-z]:[\\/][^"'\r\n]+?\.exe)["']/gi
  for (const match of content.matchAll(absExeRegex)) {
    const candidate = match[1]?.trim()
    if (!candidate || isNodeBinaryPath(candidate)) continue
    if (isExistingFile(candidate)) {
      const resolvedExe = resolve(candidate)
      return {
        executable: resolvedExe,
        prefixArgs: [],
        resolvedPath: resolvedExe
      }
    }
  }

  return null
}

function pathEnvDirs(): string[] {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  return pathEnv
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

interface SearchDirEntry {
  dir: string
  source: 'path' | 'default_dir'
}

function getSearchDirEntries(id: Exclude<RuntimeProviderId, 'local_builtin'>): SearchDirEntry[] {
  const rawEntries: SearchDirEntry[] = pathEnvDirs().map((dir) => ({ dir, source: 'path' }))

  if (process.platform === 'win32' && id !== 'cli_agy' && process.env.APPDATA) {
    rawEntries.push({ dir: join(process.env.APPDATA, 'npm'), source: 'default_dir' })
  }
  for (const dir of defaultSearchDirsFor(id)) {
    rawEntries.push({ dir, source: 'default_dir' })
  }

  const seen = new Set<string>()
  const unique: SearchDirEntry[] = []
  for (const entry of rawEntries) {
    const key = process.platform === 'win32' ? entry.dir.toLowerCase() : entry.dir
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(entry)
    }
  }
  return unique
}

function getSearchDirs(id: Exclude<RuntimeProviderId, 'local_builtin'>): string[] {
  return getSearchDirEntries(id).map((entry) => entry.dir)
}

function resolveExplicitBinary(rawPath: string): ResolvedCommand | null {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4_096 || /[\0\r\n]/.test(trimmed)) return null

  let expanded = trimmed
  if (expanded === '~') {
    expanded = resolverHomeDir
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(resolverHomeDir, expanded.slice(2))
  }

  const looksLikePath =
    isAbsolute(expanded) ||
    expanded.includes('/') ||
    expanded.includes('\\') ||
    expanded.startsWith('.')
  if (!looksLikePath) {
    return null
  }

  const absolute = resolve(expanded)
  const ext = extname(absolute).toLowerCase()
  if (process.platform === 'win32') {
    if (ext === '.exe') {
      return isExistingFile(absolute)
        ? { executable: absolute, prefixArgs: [], resolvedPath: absolute }
        : null
    }
    if (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return isExistingFile(absolute) ? resolveWindowsNpmShim(absolute) : null
    }
    if (!ext) {
      for (const suffix of ['.exe', '.cmd', '.bat', '.ps1']) {
        const candidate = `${absolute}${suffix}`
        if (!isExistingFile(candidate)) continue
        if (suffix === '.exe') {
          return { executable: candidate, prefixArgs: [], resolvedPath: candidate }
        }
        const shim = resolveWindowsNpmShim(candidate)
        if (shim) return shim
      }
    }
  }
  if (isExecutableFilePosix(absolute)) {
    return { executable: absolute, prefixArgs: [], resolvedPath: absolute }
  }
  return null
}

// ==================== 脚本型 CLI 用哪个 Node 启动 ====================
//
// npm 的 .cmd shim 解析后是「Node + 脚本」。在 Electron 里 process.execPath 是 electron.exe：
// 它没有控制台，脚本再拉起的原生子进程（codex.js → codex.exe）拿不到可继承的控制台，
// 只能自己新开一个——系统默认终端是 Windows Terminal 时，那就是一个弹出来的窗口。
// 和 shim 在终端里的行为一致：先找 shim 同目录的 node.exe，再按 PATH 找。
// 版本比 Electron 自带的 Node 旧的不用；一个都找不到就保持原样。

export interface ScriptHostProbe {
  platform: NodeJS.Platform
  /** Electron 的进程里为 true；普通 Node 下 process.execPath 本身就是带控制台的 node */
  electron: boolean
  execPath: string
  /** Electron 自带 Node 的主版本号 */
  nodeMajor: number
  pathDirs: string[]
  isFile: (filePath: string) => boolean
  /** 跑一次 node --version，拿不到返回 null */
  nodeVersion: (nodePath: string) => Promise<string | null>
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).toLowerCase()
  return norm(a) === norm(b)
}

function majorOf(version: string): number | null {
  const match = /^v(\d+)\./.exec(version.trim())
  return match ? Number(match[1]) : null
}

export async function pickScriptHost(
  scriptDir: string,
  probe: ScriptHostProbe
): Promise<string | null> {
  const seen = new Set<string>()
  const candidates = [
    join(scriptDir, 'node.exe'),
    ...probe.pathDirs.map((dir) => join(dir, 'node.exe'))
  ]
  for (const candidate of candidates) {
    const key = resolve(candidate).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (samePath(candidate, probe.execPath) || !probe.isFile(candidate)) continue
    const version = await probe.nodeVersion(candidate)
    if (version && (majorOf(version) ?? 0) >= probe.nodeMajor) return candidate
  }
  return null
}

const nodeVersionChecks = new Map<string, Promise<string | null>>()

function defaultScriptHostProbe(): ScriptHostProbe {
  return {
    platform: process.platform,
    electron: Boolean(process.versions.electron),
    execPath: process.execPath,
    nodeMajor: majorOf(process.versions.node) ?? 0,
    pathDirs: pathEnvDirs(),
    isFile: isExistingFile,
    nodeVersion: (nodePath) => {
      const key = resolve(nodePath).toLowerCase()
      let check = nodeVersionChecks.get(key)
      if (!check) {
        check = new Promise<string | null>((done) => {
          execFile(
            nodePath,
            ['--version'],
            { timeout: 5_000, windowsHide: true, encoding: 'utf-8' },
            (err, out) => {
              const text = String(out).trim()
              done(err || majorOf(text) === null ? null : text)
            }
          )
        })
        nodeVersionChecks.set(key, check)
      }
      return check
    }
  }
}

/**
 * 解析结果变成可直接 spawn 的命令：脚本型 CLI 在 Electron 里换成用户自己装的 Node。
 * 原生 exe（claude.exe、agy.exe）和带专属运行时的（DSH 桌面版）原样返回。
 */
export async function toSpawnableCommand(
  cmd: ResolvedCommand | null,
  probe: ScriptHostProbe = defaultScriptHostProbe()
): Promise<ResolvedCommand | null> {
  if (!cmd || !cmd.prefixArgs.length) return cmd
  if (!probe.electron || probe.platform !== 'win32' || !samePath(cmd.executable, probe.execPath)) {
    return cmd
  }
  const node = await pickScriptHost(dirname(cmd.resolvedPath), probe)
  return node ? { ...cmd, executable: node } : cmd
}

function resolveBinaryInDir(dir: string, binaryName: string): ResolvedCommand | null {
  if (process.platform === 'win32') {
    const exePath = join(dir, `${binaryName}.exe`)
    if (isExistingFile(exePath)) {
      const resolvedExe = resolve(exePath)
      return { executable: resolvedExe, prefixArgs: [], resolvedPath: resolvedExe }
    }

    const cmdPath = join(dir, `${binaryName}.cmd`)
    if (isExistingFile(cmdPath)) {
      const resolvedShim = resolveWindowsNpmShim(cmdPath)
      if (resolvedShim) return resolvedShim
    }

    const ps1Path = join(dir, `${binaryName}.ps1`)
    if (isExistingFile(ps1Path)) {
      const resolvedShim = resolveWindowsNpmShim(ps1Path)
      if (resolvedShim) return resolvedShim
    }

    const barePath = join(dir, binaryName)
    if (isExistingFile(barePath)) {
      const resolvedShim = resolveWindowsNpmShim(barePath)
      if (resolvedShim) return resolvedShim
    }

    return null
  }

  const barePath = join(dir, binaryName)
  if (isExecutableFilePosix(barePath)) {
    const resolvedBin = resolve(barePath)
    return { executable: resolvedBin, prefixArgs: [], resolvedPath: resolvedBin }
  }
  return null
}

/**
 * 历史路径：Windows 上已安装的 DeepSeek Harness 桌面版。
 * 这是**外部** DSH，不是 TK-Money 自带的内置 runtime；这里保留原解析行为，
 * 只是把名不副实的旧名字改掉，避免把外部桌面版误称为 bundled。
 */
function resolveExternalDshDesktopCommand(): ResolvedCommand | null {
  if (process.platform !== 'win32') return null
  const localAppData = process.env.LOCALAPPDATA ?? ''
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const installs = [
    localAppData ? join(localAppData, 'Programs', 'DeepSeek Harness') : '',
    join(programFiles, 'DeepSeek Harness')
  ].filter(Boolean)

  for (const install of installs) {
    const exe = join(install, 'DeepSeek Harness.exe')
    if (!isExistingFile(exe)) continue
    // asar 里的脚本无法用 existsSync 校验，交给 Electron 的 asar 加载器解析；
    // 参数顺序与桌面版 bin\dsh.cmd 一致：--expose-internals <cli.js>
    const cliScript = join(
      install,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js'
    )
    const shim = join(install, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    return {
      executable: exe,
      prefixArgs: ['--expose-internals', cliScript],
      resolvedPath: isExistingFile(shim) ? shim : exe,
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
  }
  return null
}

function resolveExternalDshCommand(): ResolvedCommand | null {
  // DSH 桌面版自带 CLI，但它不在 PATH 上；bin\dsh.cmd 又是「先启动 Electron 再进 cli.js」的 shim，
  // 普通 shim 解析会只拿到 exe、丢掉 --expose-internals 和脚本参数，所以这里单独解析。
  const desktop = resolveExternalDshDesktopCommand()
  if (desktop) return desktop

  const dirs = getSearchDirs('cli_dsh')
  for (const dir of dirs) {
    const found = resolveBinaryInDir(dir, CLI_BINARY_NAMES.cli_dsh)
    if (found) return found
  }
  return null
}

/**
 * cli_dsh 的完整解析（来源 + 失败原因）：供检测与 ACP 启动共用。
 * 外部查找仍走原来的桌面版 → PATH/npm 顺序；内置候选校验失败不会调用它。
 */
export function resolveCliDshRuntime(
  options: Omit<ResolveDshRuntimeOptions, 'findExternal'> = {}
): DshRuntimeResolution {
  return resolveDshRuntime({ ...options, findExternal: resolveExternalDshCommand })
}

function resolveBareBinary(
  binaryName: string,
  dirs: readonly SearchDirEntry[]
): { command: ResolvedCommand; source: RuntimeCliResolutionSource } | null {
  if (!binaryName || binaryName.length > 128 || /[\0\r\n/\\\s]/.test(binaryName)) return null
  for (const entry of dirs) {
    const found = resolveBinaryInDir(entry.dir, binaryName)
    if (found) return { command: found, source: entry.source }
  }
  return null
}

export function resolveRuntimeCliDetailed(id: RuntimeProviderId): RuntimeCliResolution {
  if (id === 'local_builtin') {
    return { runtimeId: id, command: null, source: 'none', error: null }
  }

  const override = id === 'cli_dsh' ? undefined : runtimeCliOverrides[id]
  if (override) {
    const explicit = resolveExplicitBinary(override)
    if (explicit) {
      return { runtimeId: id, command: id === 'cli_dsh_external' ? { ...explicit, dshSource: 'external' } : explicit, source: 'override', error: null }
    }
    if (!override.includes('/') && !override.includes('\\') && !isAbsolute(override)) {
      const bare = resolveBareBinary(override.trim(), getSearchDirEntries(id))
      if (bare) {
        return { runtimeId: id, command: id === 'cli_dsh_external' ? { ...bare.command, dshSource: 'external' } : bare.command, source: 'override', error: null }
      }
    }
    return {
      runtimeId: id,
      command: null,
      source: 'override',
      error: '自定义 Binary Path 不存在、不可执行或格式无效。'
    }
  }

  if (id === 'cli_dsh' || id === 'cli_dsh_external') {
    const resolution = resolveCliDshRuntime({ preference: id === 'cli_dsh' ? 'bundled' : 'external' })
    return {
      runtimeId: id,
      command: resolution.command,
      source: resolution.command
        ? resolution.source === 'bundled'
          ? 'bundled'
          : 'path'
        : 'none',
      error: resolution.error
    }
  }

  const entries = getSearchDirEntries(id)
  for (const entry of entries) {
    for (const binaryName of getRuntimeCliDescriptor(id).binaryNames) {
      const found = resolveBinaryInDir(entry.dir, binaryName)
      if (found) {
        return { runtimeId: id, command: found, source: entry.source, error: null }
      }
    }
  }

  if (id === 'cli_agy') {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    if (localAppData) {
      const fallbackAgyExe = join(localAppData, 'agy', 'bin', 'agy.exe')
      if (isExistingFile(fallbackAgyExe)) {
        const resolvedExe = resolve(fallbackAgyExe)
        return {
          runtimeId: id,
          command: {
            executable: resolvedExe,
            prefixArgs: [],
            resolvedPath: resolvedExe
          },
          source: 'default_dir',
          error: null
        }
      }
    }
  }

  const descriptor = getRuntimeCliDescriptor(id)
  return {
    runtimeId: id,
    command: null,
    source: 'none',
    error: `未找到 ${descriptor.binaryNames.join(' / ')} 可执行文件。`
  }
}

export function resolveCliCommand(id: RuntimeProviderId): ResolvedCommand | null {
  return resolveRuntimeCliDetailed(id).command
}

/**
 * 所有 CLI 子进程共用的环境构造：
 * - 默认继承宿主环境并合并 cmd.env（既有外部 CLI 行为不变）；
 * - envPolicy=isolated（TK-Money 内置 DSH）时只放行白名单系统变量，再合并受控 env。
 */
export function buildCliSpawnEnv(
  cmd: ResolvedCommand,
  hostEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv =
    cmd.envPolicy === 'isolated'
      ? buildBundledDshEnv(cmd.env ?? {}, hostEnv)
      : { ...hostEnv, ...(cmd.env ?? {}) }
  if (process.versions.electron && cmd.executable === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function runProbeCommand(
  cmd: ResolvedCommand,
  args: string[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProbeOutput> {
  return new Promise<ProbeOutput>((resolvePromise) => {
    const fullArgs = [...cmd.prefixArgs, ...args]
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killFallbackTimer: NodeJS.Timeout | null = null

    let child
    try {
      child = spawn(cmd.executable, fullArgs, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildCliSpawnEnv(cmd)
      })
    } catch (err) {
      resolvePromise({
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err instanceof Error ? err.message : String(err)
      })
      return
    }

    const finish = (result: ProbeOutput) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killFallbackTimer) clearTimeout(killFallbackTimer)
      resolvePromise(result)
    }

    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) {
        killProcessTree(child.pid)
      }
      killFallbackTimer = setTimeout(() => {
        finish({
          ok: false,
          exitCode: null,
          stdout,
          stderr,
          timedOut: true,
          error: `Probe timed out after ${timeoutMs}ms`
        })
      }, 1_000)
      killFallbackTimer.unref()
    }, timeoutMs)
    timer.unref()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
    })

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        error: err.message
      })
    })

    child.on('close', (code) => {
      finish({
        ok: !timedOut && code === 0,
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        error: timedOut
          ? `Probe timed out after ${timeoutMs}ms`
          : code === 0
            ? null
            : (stderr.trim() || stdout.trim() || `Exited with code ${code ?? 'unknown'}`).slice(0, 400)
      })
    })
  })
}

/**
 * Host-side provenance for an already-resolved CLI: the first bounded line of
 * `--version` (or the package.json fallback). Probe failures return null and
 * never make a Runtime available; callers decide how to record that fact.
 */
export async function probeCliVersion(
  resolved: ResolvedCommand,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS
): Promise<string | null> {
  try {
    const probe = await runProbeCommand(resolved, ['--version'], timeoutMs)
    return extractVersionLine(probe.stdout, probe.stderr) ?? readFallbackPackageVersion(resolved)
  } catch {
    return null
  }
}

function parseMmxAuthStatus(probe: ProbeOutput): {
  authStatus: RuntimeInfo['authStatus']
  detail: string | null
} {
  const raw = probe.stdout.trim()
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const method = typeof parsed.method === 'string' ? parsed.method.trim() : ''
      const source = typeof parsed.source === 'string' ? parsed.source.trim() : ''
      const key = typeof parsed.key === 'string' ? parsed.key.trim() : ''
      const token = typeof parsed.token === 'string' ? parsed.token.trim() : ''
      const authenticated = parsed.authenticated

      if (authenticated === false || method.toLowerCase() === 'none') {
        return { authStatus: 'missing_auth', detail: '未登录 MiniMax CLI（请运行 mmx auth login）' }
      }
      if (authenticated === true || Boolean(key) || Boolean(token) || Boolean(method)) {
        const suffix = [method, source].filter(Boolean).join(' / ')
        return {
          authStatus: 'ready',
          detail: suffix ? `已鉴权（${suffix}）` : '已鉴权'
        }
      }
      return { authStatus: 'missing_auth', detail: '未检测到有效凭证' }
    } catch {
      // fall through to text heuristics
    }
  }

  const combined = `${probe.stdout}\n${probe.stderr}`.toLowerCase()
  if (
    combined.includes('not authenticated') ||
    combined.includes('not logged in') ||
    combined.includes('missing api key') ||
    combined.includes('no api key') ||
    combined.includes('unauthorized')
  ) {
    return { authStatus: 'missing_auth', detail: '未登录 MiniMax CLI（请运行 mmx auth login）' }
  }

  return { authStatus: 'unknown', detail: null }
}

export interface RuntimeStaticMeta {
  id: Exclude<RuntimeProviderId, 'local_builtin'>
  label: string
  category: 'brain' | 'media'
  supportsNativeVideo: boolean
  supportsStructuredSchema: boolean
  supportsMediaGen: boolean
  supportsCancel: boolean
  readyNote: string
  missingNote: string
}

const CLI_RUNTIME_META: readonly RuntimeStaticMeta[] = [
  {
    id: 'cli_agy',
    label: 'Antigravity CLI (agy)',
    category: 'brain',
    supportsNativeVideo: true,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '原生支持直看 .mp4 视频、结构化 JSON Schema 输出与只读沙箱模式',
    missingNote: '未在 PATH 或 %LOCALAPPDATA%\\agy\\bin 中检测到 agy.exe'
  },
  {
    id: 'cli_codex',
    label: 'Codex CLI (codex)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '支持只读沙箱、--output-schema 结构化输出与 -i 关键帧识图',
    missingNote: '未检测到 codex CLI（可通过 npm i -g @openai/codex 安装）'
  },
  {
    id: 'cli_claude',
    label: 'Claude Code (claude)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '支持 plan 权限模式、--json-schema 结构化输出与无持久化执行',
    missingNote: '未检测到 claude CLI（可通过 npm i -g @anthropic-ai/claude-code 安装）'
  },
  {
    id: 'cli_gemini',
    label: 'Gemini CLI (gemini)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '支持 -o json 非交互调用，业务结构由底座 Zod 严格校验',
    missingNote: '未检测到 gemini CLI（可通过 npm i -g @google/gemini-cli 安装）'
  },
  {
    id: 'cli_mcode',
    label: 'MiniMax Code (mcode)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: 'headless exec：--output-schema 结构化输出，-o 写最后一条消息，prompt 走 stdin',
    missingNote: '未检测到 mcode CLI（可通过 npm i -g @minimax-ai/code 安装）'
  },
  {
    id: 'cli_zcode',
    label: 'ZCode CLI (zcode)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: 'headless -p/--json，--mode plan 只读；结构化结果由底座 Zod 校验',
    missingNote: '未检测到 zcode CLI（安装 ZCode 桌面版，或 npm i -g @zcode/cli）'
  },
  {
    id: 'cli_kimi',
    label: 'Kimi Code CLI (kimi)',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '通过 ACP（kimi acp）对话；模型与权限由 Kimi Code 管理，结构化结果由底座 Zod 校验',
    missingNote: '未检测到 kimi CLI（安装 Kimi Code CLI，或 npm i -g @moonshot-ai/kimi-code）'
  },
  {
    id: 'cli_dsh',
    label: 'DSH · 内置',
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: '通过 ACP（dsh --profile acp）对话；模型与推理强度按会话下发，结构化结果由底座 Zod 校验',
    missingNote: '内置 DSH 未打包或校验失败；请更新或修复 Oh Agent Work 安装包。外置 DSH 请单独选择。'
  },
  {
    id: 'cli_dsh_external', label: 'DSH · 外置', category: 'brain',
    supportsNativeVideo: false, supportsStructuredSchema: false, supportsMediaGen: false, supportsCancel: true,
    readyNote: '使用用户本机安装的 DSH 与原生配置', missingNote: '未检测到本机外置 DSH；请安装或设置外置 Binary Path'
  },
  {
    id: 'cli_mmx',
    label: 'MiniMax CLI (mmx)',
    category: 'media',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: true,
    supportsCancel: true,
    readyNote: '支持海螺视频生成（T2V/I2V/SEF/S2V）与 speech-2.8-hd 多语言口播合成',
    missingNote: '未检测到 mmx CLI（可通过 npm i -g mmx-cli 安装）'
  }
]

function lastRealRunFor(id: RuntimeProviderId): RuntimeInfo['lastRealRun'] {
  if (id === 'local_builtin') return null
  return getRuntimeRealRuns().get(id) ?? null
}

function normalizeDshVersionLine(line: string | null): string | null {
  if (!line) return null
  const token = line.trim().split(/\s+/)[0] ?? ''
  return token.replace(/^v/i, '') || null
}

/**
 * DSH 的探测单独走来源解析：bundled 必须 manifest 固定版本与 --version 实际输出一致；
 * 外部来源保持原有语义，但 note 会标明这是 external（auto 回退时也说明未暂存内置）。
 */
export async function probeDshRuntime(meta: RuntimeStaticMeta, explicit = false): Promise<RuntimeInfo> {
  const external = meta.id === 'cli_dsh_external'
  let resolution = resolveCliDshRuntime(explicit || external ? { preference: external ? 'external' : 'bundled' } : {})
  const overrideId = external ? 'cli_dsh_external' : 'cli_dsh'
  if ((external || !explicit) && getConfiguredRuntimeCliOverride(overrideId)) {
    const detailed = resolveRuntimeCliDetailed(overrideId)
    resolution = {
      ...resolution,
      preference: null,
      source: detailed.command ? 'external' : null,
      version: null,
      command: detailed.command,
      error: detailed.error,
      note: detailed.command
        ? '使用用户配置的自定义 DSH Binary Path'
        : '自定义 DSH Binary Path 不可用，不回退到内置或其他来源',
      autoFallbackToExternal: false
    }
  }
  const base = {
    id: meta.id,
    label: meta.label,
    category: meta.category,
    supportsNativeVideo: meta.supportsNativeVideo,
    supportsStructuredSchema: meta.supportsStructuredSchema,
    supportsMediaGen: meta.supportsMediaGen,
    supportsCancel: meta.supportsCancel,
    authStatus: 'unknown' as const,
    lastRealRun: lastRealRunFor(meta.id),
    ...(resolution.source ? { source: resolution.source } : {}),
    ...(resolution.source === 'bundled'
      ? (() => {
          const contentHash = bundledDshContentHash({
            manifestPath: resolution.manifestPath,
            entryPath: resolution.command?.resolvedPath ?? null
          })
          return contentHash ? { engineContentHash: contentHash } : {}
        })()
      : {})
  }

  if (!resolution.command) {
    return {
      ...base,
      available: false,
      version: null,
      resolvedPath: null,
      note: resolution.error ?? meta.missingNote
    }
  }

  const resolved = await toSpawnableCommand(resolution.command)
  if (!resolved) {
    return {
      ...base,
      available: false,
      version: resolution.version,
      resolvedPath: null,
      note: resolution.error ?? `${meta.readyNote} · 无法构造 DSH 启动命令`
    }
  }
  const timeoutMs = probeTimeoutMsFor('cli_dsh')
  let versionProbe = await runProbeCommand(resolved, ['--version'], timeoutMs)
  if (versionProbe.timedOut) {
    versionProbe = await runProbeCommand(resolved, ['--version'], timeoutMs)
  }
  const reportedLine = extractVersionLine(versionProbe.stdout, versionProbe.stderr)
  const reported = normalizeDshVersionLine(reportedLine)

  if (resolution.source === 'bundled') {
    const pinned = resolution.version ?? BUNDLED_DSH_VERSION
    const sourceNote = `${meta.readyNote} · ${resolution.note}`
    if (versionProbe.timedOut) {
      return {
        ...base,
        available: false,
        version: pinned,
        resolvedPath: resolved.resolvedPath,
        note: `${sourceNote} · --version 探测超过 ${timeoutMs / 1000}s，固定版本无法确认，按不可用处理（未回退到外部 DSH）`
      }
    }
    if (!versionProbe.ok) {
      return {
        ...base,
        available: false,
        version: pinned,
        resolvedPath: resolved.resolvedPath,
        note: `TK-Money 内置 DSH ${pinned} 已通过 manifest 校验，但 --version 返回失败：${versionProbe.error ?? '未知错误'}（未回退到外部 DSH）`
      }
    }
    if (reported !== pinned) {
      return {
        ...base,
        available: false,
        version: pinned,
        resolvedPath: resolved.resolvedPath,
        note: `TK-Money 内置 DSH 版本不一致：manifest 固定 ${pinned}，--version 输出 ${reported ?? '空'}（未回退到外部 DSH）`
      }
    }
    return {
      ...base,
      available: true,
      version: pinned,
      resolvedPath: resolved.resolvedPath,
      note: sourceNote
    }
  }

  // external：保持原探测语义，只追加来源说明，避免“悄悄”使用外部版本。
  const fallbackVersion = readFallbackPackageVersion(resolved)
  const version = reportedLine ?? (versionProbe.timedOut ? fallbackVersion : null)
  const available = versionProbe.ok || (versionProbe.timedOut && Boolean(resolved.resolvedPath))
  let note = meta.readyNote
  if (versionProbe.timedOut) {
    note = `${meta.readyNote} · --version 探测超过 5s（冷启动较慢）`
  } else if (!versionProbe.ok) {
    note = `已找到外部 DSH 可执行文件，但 --version 返回失败：${versionProbe.error ?? '未知错误'}`
  }
  return {
    ...base,
    available,
    version,
    resolvedPath: resolved.resolvedPath,
    note: `${note} · ${resolution.note}`
  }
}

async function probeSingleRuntime(meta: RuntimeStaticMeta): Promise<RuntimeInfo> {
  if (meta.id === 'cli_dsh' || meta.id === 'cli_dsh_external') {
    return probeDshRuntime(meta, true)
  }
  const resolution = resolveRuntimeCliDetailed(meta.id)
  const resolved = await toSpawnableCommand(resolution.command)
  if (!resolved) {
    return {
      id: meta.id,
      label: meta.label,
      category: meta.category,
      available: false,
      version: null,
      resolvedPath: null,
      supportsNativeVideo: meta.supportsNativeVideo,
      supportsStructuredSchema: meta.supportsStructuredSchema,
      supportsMediaGen: meta.supportsMediaGen,
      supportsCancel: meta.supportsCancel,
      authStatus: 'unknown',
      note: resolution.error ?? meta.missingNote,
      lastRealRun: lastRealRunFor(meta.id)
    }
  }

  if (meta.id === 'cli_mmx') {
    const [versionProbe, authProbe] = await Promise.all([
      runProbeCommand(resolved, ['--version'], DEFAULT_PROBE_TIMEOUT_MS),
      runProbeCommand(
        resolved,
        ['auth', 'status', '--output', 'json', '--non-interactive'],
        DEFAULT_PROBE_TIMEOUT_MS
      )
    ])

    const version =
      extractVersionLine(versionProbe.stdout, versionProbe.stderr) ??
      readFallbackPackageVersion(resolved)
    const { authStatus, detail } = parseMmxAuthStatus(authProbe)
    const available = versionProbe.ok || versionProbe.timedOut
    const noteParts = [meta.readyNote]
    if (detail) noteParts.push(detail)
    if (versionProbe.timedOut) noteParts.push('--version 探测超时')

    return {
      id: meta.id,
      label: meta.label,
      category: meta.category,
      available,
      version,
      resolvedPath: resolved.resolvedPath,
      supportsNativeVideo: meta.supportsNativeVideo,
      supportsStructuredSchema: meta.supportsStructuredSchema,
      supportsMediaGen: meta.supportsMediaGen,
      supportsCancel: meta.supportsCancel,
      authStatus,
      note: noteParts.join(' · '),
      lastRealRun: lastRealRunFor(meta.id)
    }
  }

  let authStatus: RuntimeInfo['authStatus'] = 'unknown'
  if (meta.id === 'cli_codex') {
    const authProbe = await runProbeCommand(resolved, ['login', 'status'], DEFAULT_PROBE_TIMEOUT_MS)
    const authText = `${authProbe.stdout}\n${authProbe.stderr}`.toLowerCase()
    authStatus = codexLoginStatus(authProbe.ok, authText)
  }

  const probeTimeoutMs = probeTimeoutMsFor(meta.id)
  let versionProbe = await runProbeCommand(resolved, ['--version'], probeTimeoutMs)
  if (versionProbe.timedOut) {
    // 冷启动超时时再给一次机会（agy 实测冷启动可超过 5s，首次探测拿不到版本）
    versionProbe = await runProbeCommand(resolved, ['--version'], probeTimeoutMs)
  }
  const fallbackVersion = readFallbackPackageVersion(resolved)
  const version =
    extractVersionLine(versionProbe.stdout, versionProbe.stderr) ??
    (versionProbe.timedOut ? fallbackVersion : null)

  // If the binary exists on disk and --version only timed out due to slow cold start
  // (observed on gemini-cli 0.9.0), still surface it as installed with a clear note.
  const available = versionProbe.ok || (versionProbe.timedOut && Boolean(resolved.resolvedPath))
  let note = meta.readyNote
  if (versionProbe.timedOut) {
    note = `${meta.readyNote} · --version 探测超过 5s（冷启动较慢）`
  } else if (!versionProbe.ok) {
    note = `已找到可执行文件，但 --version 返回失败：${versionProbe.error ?? '未知错误'}`
  }

  return {
    id: meta.id,
    label: meta.label,
    category: meta.category,
    available,
    version,
    resolvedPath: resolved.resolvedPath,
    supportsNativeVideo: meta.supportsNativeVideo,
    supportsStructuredSchema: meta.supportsStructuredSchema,
    supportsMediaGen: meta.supportsMediaGen,
    supportsCancel: meta.supportsCancel,
    authStatus,
    note,
    lastRealRun: lastRealRunFor(meta.id)
  }
}

export function buildLocalBuiltinRuntimeInfo(): RuntimeInfo {
  return {
    id: 'local_builtin',
    label: '本地内置引擎 (Built-in)',
    category: 'builtin',
    available: true,
    version: 'builtin',
    resolvedPath: null,
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: false,
    authStatus: 'ready',
    note: '零依赖离线兜底引擎（本地规则、ffprobe/ffmpeg 与剪映草稿流水线）',
    lastRealRun: null
  }
}

// ==================== 探测结果缓存与在途去重 ====================
//
// 每轮探测会对全部 CLI 并发跑 --version（agy / DSH 桌面版冷启动要数秒），之前
// 每次调用都全量冷启动一遍。现在：
// - 结果缓存 10 分钟，有效期内直接返回缓存，不再拉起任何 CLI；
// - 探测进行中又有调用进来时，共用同一个在途 Promise（force: true 也共用，
//   因为它刚起步不久），不重复探测；
// - force: true 跳过未过期的缓存重新探测；
// - 一轮内同时在跑的探测不超过 concurrency 个（默认 2），避免 8 个 CLI 同时冷启动；
// - lastRealRun 来自 cli-runner 的真实调用登记，探测之后随时可能有新的真实调用，
//   所以缓存里不存这个字段，每次返回（含缓存命中）都按当前登记表重新填。

export interface DetectRuntimesOptions {
  /** 跳过未过期的缓存，强制重新探测 */
  force?: boolean
}

export interface RuntimeDetectorDeps {
  /** 单个运行时的探测（真实实现是 probeSingleRuntime，测试注入替身） */
  probe: (meta: RuntimeStaticMeta) => Promise<RuntimeInfo>
  /** 待探测的运行时静态元信息（真实实现是 CLI_RUNTIME_META） */
  metas: readonly RuntimeStaticMeta[]
  /** 时钟，默认 Date.now（测试注入以控制缓存过期） */
  now?: () => number
  /** 缓存有效期，默认 10 分钟 */
  ttlMs?: number
  /** 一轮探测的并发上限，默认 2 */
  concurrency?: number
  /** lastRealRun 的现填来源，默认读 cli-runner 的真实调用登记 */
  lastRealRun?: (id: RuntimeProviderId) => RuntimeInfo['lastRealRun']
}

const DEFAULT_DETECT_TTL_MS = 10 * 60_000
const DEFAULT_DETECT_CONCURRENCY = 2

export function createRuntimeDetector(deps: RuntimeDetectorDeps): {
  detect(options?: DetectRuntimesOptions): Promise<RuntimeInfo[]>
  /** 只读最近一次成功探测的缓存（含探测时间），不触发探测 */
  peek(): { at: number; runtimes: RuntimeInfo[] } | null
  /** 丢弃缓存；在途轮次自然结束后仍可写入，调用方随后 force 探测会共用该轮 */
  invalidate(): void
} {
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? DEFAULT_DETECT_TTL_MS
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_DETECT_CONCURRENCY)
  const fillLastRealRun = deps.lastRealRun ?? lastRealRunFor

  let cache: { at: number; runtimes: RuntimeInfo[] } | null = null
  let inFlight: Promise<RuntimeInfo[]> | null = null
  let roundSequence = 0

  // 返回值永远是新建的副本（含 lastRealRun 现填），调用方改动不会污染缓存
  const decorate = (runtimes: readonly RuntimeInfo[]): RuntimeInfo[] =>
    runtimes.map((info) => {
      const lastRealRun = fillLastRealRun(info.id)
      if (info.id === 'cli_codex' && (needsCodexLogin(lastRealRun) || info.authStatus === 'missing_auth')) {
        return { ...info, lastRealRun, authStatus: 'missing_auth' as const, note: CODEX_AUTH_REQUIRED }
      }
      return { ...info, lastRealRun }
    })

  function startRound(): Promise<RuntimeInfo[]> {
    const round = ++roundSequence
    let hadProbeError = false
    const results = new Array<RuntimeInfo>(deps.metas.length)
    let nextIndex = 0

    // 单项探测抛错不让整轮失败：降级成 available: false 的条目（旧实现会让
    // Promise.all 整体 reject）；这轮结果不写缓存，下一次调用重新探测，
    // 避免把瞬时故障冻住一个 TTL。
    const runOne = async (meta: RuntimeStaticMeta, index: number): Promise<void> => {
      try {
        results[index] = await deps.probe(meta)
      } catch (err) {
        hadProbeError = true
        const reason = err instanceof Error ? err.message : String(err)
        results[index] = {
          id: meta.id,
          label: meta.label,
          category: meta.category,
          available: false,
          version: null,
          resolvedPath: null,
          supportsNativeVideo: meta.supportsNativeVideo,
          supportsStructuredSchema: meta.supportsStructuredSchema,
          supportsMediaGen: meta.supportsMediaGen,
          supportsCancel: meta.supportsCancel,
          authStatus: 'unknown',
          note: `探测失败：${reason}`,
          lastRealRun: null
        }
      }
    }

    // 动态认领下一个下标的 worker：既限并发，又保证结果顺序与 metas 一致
    const worker = async (): Promise<void> => {
      while (nextIndex < deps.metas.length) {
        const index = nextIndex++
        await runOne(deps.metas[index]!, index)
      }
    }

    return Promise.all(
      Array.from({ length: Math.min(concurrency, deps.metas.length) }, () => worker())
    )
      .then(() => {
        const runtimes = [...results]
        if (!hadProbeError && round === roundSequence) {
          cache = { at: now(), runtimes }
        }
        return runtimes
      })
      // 整轮失败（理论上不会发生，runOne 已兜底）也不写缓存，并清掉在途标记
      .finally(() => {
        if (round === roundSequence) inFlight = null
      })
  }

  function detect(options?: DetectRuntimesOptions): Promise<RuntimeInfo[]> {
    const cached = cache
    if (options?.force !== true && cached && now() - cached.at < ttlMs) {
      return Promise.resolve(decorate(cached.runtimes))
    }
    // 在途去重：探测进行中的后续调用（含 force: true）共用同一轮结果
    if (!inFlight) {
      inFlight = startRound()
    }
    return inFlight.then(decorate)
  }

  function invalidate(): void {
    roundSequence += 1
    cache = null
    inFlight = null
  }

  return {
    detect,
    peek: () => (cache ? { at: cache.at, runtimes: decorate(cache.runtimes) } : null),
    invalidate
  }
}

const runtimeDetector = createRuntimeDetector({
  probe: probeSingleRuntime,
  metas: CLI_RUNTIME_META
})

export function invalidateRuntimeDetectionCache(): void {
  runtimeDetector.invalidate()
}

export async function detectInstalledRuntimes(options?: DetectRuntimesOptions): Promise<RuntimeInfo[]> {
  const cliRuntimes = await runtimeDetector.detect(options)
  return [...cliRuntimes, buildLocalBuiltinRuntimeInfo()]
}

/**
 * 只读探测缓存快照：读取 Manager 设置时用它展示「最近一次探测结果与时间」，
 * 缺缓存返回 null，绝不为此重新拉起任何 CLI。
 */
export function getCachedRuntimeDetection(): { probedAt: string; runtimes: RuntimeInfo[] } | null {
  const cached = runtimeDetector.peek()
  if (!cached) return null
  return { probedAt: new Date(cached.at).toISOString(), runtimes: cached.runtimes }
}

export interface TestRuntimeConnectivityOptions {
  /** 测试注入：替身结构化调用（与 executor 的 cliRunnerOverride 同型），替身不会写真实调用登记 */
  cliRunnerOverride?: typeof runStructuredCli
  /** 测试注入：替身命令解析（模拟未安装，或指向假可执行文件） */
  resolveOverride?: (id: RuntimeProviderId) => ResolvedCommand | null
}

// 连通性测试的真实推理：一次最小结构化调用（见 C3），提示词与 schema 都是定死的，
// 成败只看这次调用有没有跑通并通过 Zod 校验；--version 只是辅助信息。
const CONNECTIVITY_INFERENCE_TIMEOUT_MS = 75_000
const CONNECTIVITY_INFERENCE_PROMPT = '这是连通性测试，请只返回 {"ok": true}'
const CONNECTIVITY_INFERENCE_JSON_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false
}
const CONNECTIVITY_INFERENCE_ZOD = z
  .object({ ok: z.boolean() })
  .strict()

export async function testRuntimeConnectivity(
  id: RuntimeProviderId,
  options: TestRuntimeConnectivityOptions = {}
): Promise<RuntimeTestResult> {
  const startedAt = Date.now()

  if (id === 'local_builtin') {
    return {
      runtimeId: id,
      ok: true,
      durationMs: Date.now() - startedAt,
      version: 'builtin',
      output: '内置规则引擎：本地规则与流水线，不经过任何模型，无需也无法做真实推理实测。',
      error: null
    }
  }

  const resolved = (options.resolveOverride ?? resolveCliCommand)(id)
  if (!resolved) {
    if ((id === 'cli_dsh' || id === 'cli_dsh_external') && !options.resolveOverride) {
      const reason = resolveRuntimeCliDetailed(id).error ?? '未找到可用的 DSH'
      return {
        runtimeId: id,
        ok: false,
        durationMs: Date.now() - startedAt,
        version: null,
        output: `实测失败：${reason}`,
        error: reason
      }
    }
    const notInstalled = '本机没有找到该 CLI（未安装），无法实测。'
    return {
      runtimeId: id,
      ok: false,
      durationMs: Date.now() - startedAt,
      version: null,
      output: `实测失败：${notInstalled}`,
      error: `Runtime "${id}" executable not found in PATH or default install directories.`
    }
  }

  if (id === 'cli_mmx') {
    // mmx 保持不产生计费的探测：只看安装与鉴权，绝不触发视频/语音生成
    const [versionProbe, authProbe] = await Promise.all([
      runProbeCommand(resolved, ['--version'], CONNECTIVITY_TEST_TIMEOUT_MS),
      runProbeCommand(
        resolved,
        ['auth', 'status', '--output', 'json', '--non-interactive'],
        CONNECTIVITY_TEST_TIMEOUT_MS
      )
    ])

    const version = extractVersionLine(versionProbe.stdout, versionProbe.stderr)
    const { authStatus, detail } = parseMmxAuthStatus(authProbe)

    const ok = versionProbe.ok && authStatus !== 'missing_auth'
    const error = !versionProbe.ok
      ? versionProbe.error ?? 'mmx --version failed'
      : authStatus === 'missing_auth'
        ? detail ?? 'MiniMax CLI is not authenticated'
        : null

    const output = ok
      ? `已验证安装${version ? `（版本 ${version}）` : ''}与鉴权${detail ? `：${detail}` : ''}。未实测生成：视频/口播生成会产生真实费用，本次只做了不计费的安装与鉴权探测。`
      : `实测失败：${error ?? '安装或鉴权探测未通过'}（未触发生成，不会产生费用）`

    return {
      runtimeId: id,
      ok,
      durationMs: Date.now() - startedAt,
      version,
      output,
      error
    }
  }

  // 大脑类 CLI：真跑一次最小推理（会同时写入 cli-runner 的真实调用登记）
  const runner = options.cliRunnerOverride ?? runStructuredCli
  const workDir = mkdtempSync(join(tmpdir(), 'tk-money-connectivity-'))
  try {
    const [versionProbe, runResult] = await Promise.all([
      runProbeCommand(resolved, ['--version'], probeTimeoutMsFor(id)),
      runner({
        runtimeId: id,
        prompt: CONNECTIVITY_INFERENCE_PROMPT,
        jsonSchema: CONNECTIVITY_INFERENCE_JSON_SCHEMA,
        zodSchema: CONNECTIVITY_INFERENCE_ZOD,
        workDir,
        logPath: join(workDir, 'run.log'),
        timeoutMs: CONNECTIVITY_INFERENCE_TIMEOUT_MS
      })
    ])

    const version = extractVersionLine(versionProbe.stdout, versionProbe.stderr)
    const modelPart = runResult.modelUsed ? `，模型 ${runResult.modelUsed}` : ''
    return {
      runtimeId: id,
      ok: true,
      durationMs: Date.now() - startedAt,
      version,
      output: `实测通过：完成了一次真实推理（${runResult.durationMs} ms${modelPart}）`,
      error: null
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      runtimeId: id,
      ok: false,
      durationMs: Date.now() - startedAt,
      version: null,
      output: `实测失败：${reason}`,
      error: reason
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
