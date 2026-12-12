import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path'
import type { RuntimeInfo, RuntimeProviderId, RuntimeTestResult } from '../../shared/contracts'
import { killProcessTree } from './run-controller'

export interface ResolvedCommand {
  executable: string
  prefixArgs: string[]
  resolvedPath: string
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

const CLI_BINARY_NAMES: Record<Exclude<RuntimeProviderId, 'local_builtin'>, string> = {
  cli_agy: 'agy',
  cli_codex: 'codex',
  cli_claude: 'claude',
  cli_gemini: 'gemini',
  cli_mmx: 'mmx'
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

function getSearchDirs(id: Exclude<RuntimeProviderId, 'local_builtin'>): string[] {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const rawDirs = pathEnv
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  if (process.platform === 'win32') {
    if (id !== 'cli_agy' && process.env.APPDATA) {
      rawDirs.push(join(process.env.APPDATA, 'npm'))
    }
  }

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of rawDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(dir)
    }
  }
  return unique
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

export function resolveCliCommand(id: RuntimeProviderId): ResolvedCommand | null {
  if (id === 'local_builtin') {
    return null
  }

  const binaryName = CLI_BINARY_NAMES[id]
  const dirs = getSearchDirs(id)

  for (const dir of dirs) {
    const found = resolveBinaryInDir(dir, binaryName)
    if (found) {
      return found
    }
  }

  if (id === 'cli_agy') {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    if (localAppData) {
      const fallbackAgyExe = join(localAppData, 'agy', 'bin', 'agy.exe')
      if (isExistingFile(fallbackAgyExe)) {
        const resolvedExe = resolve(fallbackAgyExe)
        return {
          executable: resolvedExe,
          prefixArgs: [],
          resolvedPath: resolvedExe
        }
      }
    }
  }

  return null
}

function buildSpawnEnv(executable: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (process.versions.electron && executable === process.execPath) {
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
        env: buildSpawnEnv(cmd.executable)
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

interface RuntimeStaticMeta {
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

async function probeSingleRuntime(meta: RuntimeStaticMeta): Promise<RuntimeInfo> {
  const resolved = resolveCliCommand(meta.id)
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
      note: meta.missingNote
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
      note: noteParts.join(' · ')
    }
  }

  const versionProbe = await runProbeCommand(resolved, ['--version'], DEFAULT_PROBE_TIMEOUT_MS)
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
    authStatus: 'unknown',
    note
  }
}

function buildLocalBuiltinRuntimeInfo(): RuntimeInfo {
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
    note: '零依赖离线兜底引擎（本地规则、ffprobe/ffmpeg 与剪映草稿流水线）'
  }
}

export async function detectInstalledRuntimes(): Promise<RuntimeInfo[]> {
  const cliResults = await Promise.all(CLI_RUNTIME_META.map((meta) => probeSingleRuntime(meta)))
  return [...cliResults, buildLocalBuiltinRuntimeInfo()]
}

export async function testRuntimeConnectivity(id: RuntimeProviderId): Promise<RuntimeTestResult> {
  const startedAt = Date.now()

  if (id === 'local_builtin') {
    return {
      runtimeId: 'local_builtin',
      ok: true,
      durationMs: Date.now() - startedAt,
      version: 'builtin',
      output: 'Built-in local engine is ready (offline, zero external dependencies).',
      error: null
    }
  }

  const resolved = resolveCliCommand(id)
  if (!resolved) {
    return {
      runtimeId: id,
      ok: false,
      durationMs: Date.now() - startedAt,
      version: null,
      output: '',
      error: `Runtime "${id}" executable not found in PATH or default install directories.`
    }
  }

  if (id === 'cli_mmx') {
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
    const outputChunks = [
      versionProbe.stdout.trim(),
      authProbe.stdout.trim() ? `auth: ${authProbe.stdout.trim()}` : ''
    ].filter(Boolean)

    const ok = versionProbe.ok && authStatus !== 'missing_auth'
    const error = !versionProbe.ok
      ? versionProbe.error ?? 'mmx --version failed'
      : authStatus === 'missing_auth'
        ? detail ?? 'MiniMax CLI is not authenticated'
        : null

    return {
      runtimeId: id,
      ok,
      durationMs: Date.now() - startedAt,
      version,
      output: outputChunks.join('\n'),
      error
    }
  }

  const probe = await runProbeCommand(resolved, ['--version'], CONNECTIVITY_TEST_TIMEOUT_MS)
  const version = extractVersionLine(probe.stdout, probe.stderr)
  const output = (probe.stdout.trim() || probe.stderr.trim()).slice(0, 1000)

  return {
    runtimeId: id,
    ok: probe.ok,
    durationMs: Date.now() - startedAt,
    version,
    output,
    error: probe.ok ? null : probe.error ?? 'CLI probe failed'
  }
}
