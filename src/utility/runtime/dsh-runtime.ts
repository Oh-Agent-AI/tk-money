import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { dshCapabilityPatchPath, readDshCapabilityFile } from './dsh-capability-file'
import type { RuntimeSource } from '../../shared/contracts'
import { DSH_PROVISIONED_CREDENTIAL_KEYS } from '../../shared/dsh-credentials'
import type { ResolvedCommand } from './cli-detector'

/**
 * DSH-01：DeepSeek Harness（DSH）来源解析。
 *
 * TK-Money 的 cli_dsh 有且只有两种来源：
 * - bundled：TK-Money 自己暂存/随包分发的固定版本 DSH（本文件约定 manifest 与目录）；
 * - external：本机已安装的 DeepSeek Harness 桌面版或 PATH / npm 中的 dsh（历史路径）。
 *
 * 这里刻意把“已安装的外部桌面版”保留为 external，不再把它称为 bundled。
 * 当前仓库还没有完整安装器/打包流程，因此默认 auto 只在**完全没有暂存内置候选**时
 * 才使用外部 DSH（并在 RuntimeInfo 与日志里标明 source=external）。
 * 只要内置候选目录存在但 manifest/入口校验不通过，就返回不可用，绝不回退到外部版本。
 */

export type DshRuntimeSource = RuntimeSource
/** auto：优先内置；无内置候选时才显式呈现为 external。bundled/external：只用该来源。 */
export type DshSourcePreference = 'auto' | 'bundled' | 'external'

/** 选择来源：auto（默认）| bundled | external。空值按 auto 处理。 */
export const DSH_SOURCE_ENV = 'TK_MONEY_DSH_SOURCE'
/** 主进程/测试注入的内置 runtime 暂存根目录；未设置时按 resourcesPath / cwd 约定推断。 */
export const DSH_BUNDLED_DIR_ENV = 'ADE_DSH_RUNTIME_DIR'
/** 宿主注入 ADE 共享 Node 可执行文件绝对路径的环境变量（manifest nodeSource='shared' 时使用）。 */
export const DSH_SHARED_NODE_EXECUTABLE_ENV = 'ADE_DSH_NODE_EXECUTABLE'
/** 共享 Node 在 manifest 中的固定标记：nodeSource='shared' 且 nodeExecutable='shared'。 */
export const BUNDLED_DSH_NODE_SOURCE_SHARED = 'shared'

export const BUNDLED_DSH_DIR_NAME = 'dsh-runtime'
export const BUNDLED_DSH_MANIFEST_FILENAME = 'manifest.json'
export const BUNDLED_DSH_MANIFEST_SCHEMA_VERSION = 1

/** 固定版本：不是 latest，也不是“本机装了什么就用什么”。升级必须同时改 manifest 与真实回归。 */
export const BUNDLED_DSH_PACKAGE = '@deepseek-ai/dsh'
export const BUNDLED_DSH_VERSION = '0.3.0-rc.3'
/** 官方 @deepseek-ai/dsh@0.3.0-rc.3 的 engines.node；Electron 35 自带的 Node 22 不满足。 */
export const BUNDLED_DSH_NODE_RANGE = '^24.22.3 || >=26.13.1'
/** 当前最小打包路径选定的独立 Node 运行时版本（官方 Windows x64 发行包里的版本）。 */
export const BUNDLED_DSH_NODE_VERSION = '24.22.3'

/** 内置 DSH 的数据目录（相对 ADE_DATA_DIR）：DSH_HOME 与共享 agents 根都收在这里。 */
export const BUNDLED_DSH_DATA_SUBDIR = 'dsh'
export const BUNDLED_DSH_HOME_SUBDIR = 'home'
export const BUNDLED_DSH_AGENTS_SUBDIR = 'agents'

/**
 * 内置 DSH 首次启动的一次性有界冷启动时限。
 *
 * 实测（2026-12-18，本机，官方 @deepseek-ai/dsh@0.3.0-rc.3 + Node 24.22.3 暂存件）：
 * - 全新 DSH_HOME + 首次读取暂存运行时：ACP initialize 响应 53.7s（超过默认 30s → 超时）；
 * - 同一运行时已被系统读取过之后，另一个全新 DSH_HOME：initialize 5.9s；
 * - 同一 DSH_HOME 热启动：initialize 8.7s。
 * 即冷启动超时来自首次读取 ~780MB/43k 文件时的文件系统/杀软扫描，而不是 profile 初始化本身。
 * 因此只对「尚未记录成功启动的本版本内置运行时」给一次性 120s 有界时限；成功后写入
 * 预热标记，后续回到默认 30s。版本/平台/Node 变化会使标记失效。不是无限延长 timeout。
 */
export const BUNDLED_DSH_COLD_START_TIMEOUT_MS = 120_000
/** 标记内置 DSH 当前版本至少成功启动过一次（位于 ADE_DATA_DIR/dsh/ 下，不含任何凭据）。 */
export const BUNDLED_DSH_WARM_MARKER_FILENAME = 'runtime-warm.json'

export interface BundledDshManifest {
  schemaVersion: number
  package: string
  version: string
  /** 独立 Node 运行时的版本，必须满足 BUNDLED_DSH_NODE_RANGE。 */
  node: string
  /** `${process.platform}-${process.arch}`，例如 win32-x64。 */
  platform: string
  /** 相对内置根目录的 DSH CLI JS 入口（@deepseek-ai/dsh/lib/bin.js）。 */
  entry: string
  /**
   * 旧版私有 Node：相对内置根目录的独立 Node 可执行文件（nodeSource 省略）。
   * 共享 Node：固定字符串 'shared'，且必须同时声明 nodeSource='shared'。
   */
  nodeExecutable: string
  /** 省略或 'private' 表示 runtime 内私有 Node；'shared' 表示使用宿主注入的 ADE 共享 Node。 */
  nodeSource?: typeof BUNDLED_DSH_NODE_SOURCE_SHARED | 'private'
}

export interface BundledDshInspection {
  ok: boolean
  root: string
  manifestPath: string
  /** manifest 中可读到的版本（即使其它字段无效）。 */
  version: string | null
  entry: string | null
  nodeExecutable: string | null
  error: string | null
}

/**
 * 内置 DSH 的内容哈希（V1.5 引擎身份 §5.2）：只哈希 manifest 与入口文件内容，
 * 不含应用包绝对路径，因此重打包不改变身份；内容或版本变化才改变身份。
 */
export function bundledDshContentHash(input: {
  manifestPath: string | null
  entryPath: string | null
}): string | null {
  if (!input.manifestPath || !input.entryPath) return null
  try {
    const hash = createHash('sha256')
    hash.update(readFileSync(input.manifestPath))
    hash.update('\0')
    hash.update(readFileSync(input.entryPath))
    return hash.digest('hex')
  } catch {
    return null
  }
}

export interface DshRuntimeResolution {
  /** 解析采用的偏好；来源配置值无效时为 null。 */
  preference: DshSourcePreference | null
  /** 本轮实际尝试/采用的来源；来源配置值无效时为 null。 */
  source: DshRuntimeSource | null
  /** 仅 bundled 有固定版本；external 的版本由 RuntimeInfo 的 --version 探测得出。 */
  version: string | null
  command: ResolvedCommand | null
  /** command 为 null 时的原因；成功时为 null。 */
  error: string | null
  /** 可直接展示/写日志的来源说明。 */
  note: string
  /** auto 在完全没有内置候选时退到外部来源（必须在 UI/日志中可见）。 */
  autoFallbackToExternal: boolean
  bundledRoot: string
  manifestPath: string | null
}

export interface ResolveDshRuntimeOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  cwd?: string
  /** 默认读取 Electron 的 process.resourcesPath；测试可显式传入。 */
  resourcesPath?: string | null
  /** 显式偏好（优先于 env）；仍会经过合法值校验。 */
  preference?: string
  /** 覆盖内置暂存根目录；默认按 DSH_BUNDLED_DIR_ENV / resourcesPath / cwd 约定解析。 */
  bundledRoot?: string
  /** 覆盖应用数据根；默认 ADE_DATA_DIR，再退到 <cwd>/.ade-data。 */
  dataDir?: string
  /** 外部 DSH 查找（桌面版 / PATH / npm），由 cli-detector 注入以免循环依赖。 */
  findExternal: () => ResolvedCommand | null
  /** 宿主提供的共享 Node 绝对路径（优先于 env.ADE_DSH_NODE_EXECUTABLE）。 */
  sharedNodeExecutable?: string
}

export interface InspectBundledDshOptions {
  env?: NodeJS.ProcessEnv
  /** 宿主提供的共享 Node 绝对路径（优先于 env.ADE_DSH_NODE_EXECUTABLE）。 */
  sharedNodeExecutable?: string
}

export function dshPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  return `${platform}-${arch}`
}

function parseSemver(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 按 @deepseek-ai/dsh@0.3.0-rc.3 的 engines.node（`^24.22.3 || >=26.13.1`）判断。 */
export function satisfiesBundledDshNodeRange(version: string): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  const [major, minor, patch] = parsed
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3)
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
  return major > 26
}

function electronResourcesPath(): string | undefined {
  const value = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * 内置 DSH 暂存根目录约定：
 * 1) ADE_DSH_RUNTIME_DIR（主进程在 dev 指 <appPath>/resources/dsh-runtime，打包后指 process.resourcesPath/dsh-runtime）；
 * 2) 否则 <process.resourcesPath>/dsh-runtime（Electron 打包位置）；
 * 3) 否则 <cwd>/resources/dsh-runtime（Node 直接运行/测试）。
 */
export function defaultBundledDshRoot(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; resourcesPath?: string | null } = {}
): string {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const configured = env[DSH_BUNDLED_DIR_ENV]?.trim()
  if (configured) return resolve(cwd, configured)
  const resources =
    options.resourcesPath === undefined ? electronResourcesPath() : options.resourcesPath ?? undefined
  if (resources) return resolve(resources, BUNDLED_DSH_DIR_NAME)
  return resolve(cwd, 'resources', BUNDLED_DSH_DIR_NAME)
}

export function resolveBundledDshDataDirs(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; dataDir?: string } = {}
): { dataDir: string; home: string; agentsHome: string } {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const configured = options.dataDir?.trim() || env.ADE_DATA_DIR?.trim() || join(cwd, '.ade-data')
  const dataDir = resolve(cwd, configured)
  const dshDir = join(dataDir, BUNDLED_DSH_DATA_SUBDIR)
  return {
    dataDir,
    home: join(dshDir, BUNDLED_DSH_HOME_SUBDIR),
    agentsHome: join(dshDir, BUNDLED_DSH_AGENTS_SUBDIR)
  }
}

export interface DshWarmMarker {
  schemaVersion: 1
  package: string
  version: string
  node: string
  platform: string
  warmedAt: string
}

export interface DshStartTimeoutPolicy {
  /** 本次启动允许的握手+开会话总时限。 */
  timeoutMs: number
  /** 是否按一次性内置冷启动处理。 */
  coldStart: boolean
  /** 是否已有匹配当前版本/平台/Node 的成功启动标记。 */
  warmed: boolean
  markerPath: string
  reason: string
}

/** 预热标记文件路径：<dataDir>/dsh/runtime-warm.json（遵循 resolveBundledDshDataDirs 约定）。 */
export function bundledDshWarmMarkerPath(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; dataDir?: string } = {}
): string {
  const dirs = resolveBundledDshDataDirs(options)
  return join(dirs.dataDir, BUNDLED_DSH_DATA_SUBDIR, BUNDLED_DSH_WARM_MARKER_FILENAME)
}

/** 标记是否与当前固定版本、独立 Node 版本和平台匹配；损坏/不匹配一律按未预热处理。 */
export function isBundledDshWarmMarkerValid(options: {
  markerPath: string
  platform?: NodeJS.Platform
  arch?: string
}): boolean {
  try {
    const parsed = JSON.parse(readFileSync(options.markerPath, 'utf-8')) as Partial<DshWarmMarker>
    return (
      parsed.schemaVersion === 1 &&
      parsed.package === BUNDLED_DSH_PACKAGE &&
      parsed.version === BUNDLED_DSH_VERSION &&
      parsed.node === BUNDLED_DSH_NODE_VERSION &&
      parsed.platform === dshPlatformKey(options.platform, options.arch)
    )
  } catch {
    return false
  }
}

/** 成功完成一次内置 DSH 握手后写入/刷新预热标记（原子写，不含凭据）。 */
export function markBundledDshWarmed(
  options: {
    env?: NodeJS.ProcessEnv
    cwd?: string
    dataDir?: string
    platform?: NodeJS.Platform
    arch?: string
    now?: Date
  } = {}
): string {
  const markerPath = bundledDshWarmMarkerPath(options)
  const payload: DshWarmMarker = {
    schemaVersion: 1,
    package: BUNDLED_DSH_PACKAGE,
    version: BUNDLED_DSH_VERSION,
    node: BUNDLED_DSH_NODE_VERSION,
    platform: dshPlatformKey(options.platform, options.arch),
    warmedAt: (options.now ?? new Date()).toISOString()
  }
  mkdirSync(dirname(markerPath), { recursive: true })
  const tmpPath = `${markerPath}.tmp-${process.pid}`
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8')
  renameSync(tmpPath, markerPath)
  return markerPath
}

/**
 * 计算一次 ACP 启动的时限策略：
 * - 仅 cli_dsh + source=bundled 且没有匹配预热标记时，使用一次性的 120s 冷启动时限；
 * - 其它情况（external、cli_mcode、已预热的内置 DSH）沿默认时限；
 * - 默认时限若被显式配置得更大，则取较大值。
 */
export function resolveDshStartTimeoutPolicy(options: {
  runtimeId: string
  source: DshRuntimeSource | null | undefined
  defaultTimeoutMs: number
  env?: NodeJS.ProcessEnv
  cwd?: string
  dataDir?: string
  platform?: NodeJS.Platform
  arch?: string
}): DshStartTimeoutPolicy {
  const markerPath = bundledDshWarmMarkerPath({
    env: options.env,
    cwd: options.cwd,
    dataDir: options.dataDir
  })
  const bundledDsh = options.runtimeId === 'cli_dsh' && options.source === 'bundled'
  if (!bundledDsh) {
    return {
      timeoutMs: options.defaultTimeoutMs,
      coldStart: false,
      warmed: true,
      markerPath,
      reason: '非内置 DSH，沿用默认启动时限'
    }
  }
  const warmed = isBundledDshWarmMarkerValid({
    markerPath,
    platform: options.platform,
    arch: options.arch
  })
  if (warmed) {
    return {
      timeoutMs: options.defaultTimeoutMs,
      coldStart: false,
      warmed: true,
      markerPath,
      reason: '内置 DSH 已有本版本成功启动标记，沿用默认启动时限'
    }
  }
  return {
    timeoutMs: Math.max(options.defaultTimeoutMs, BUNDLED_DSH_COLD_START_TIMEOUT_MS),
    coldStart: true,
    warmed: false,
    markerPath,
    reason: `内置 DSH ${BUNDLED_DSH_VERSION} 首次启动（全新 DSH_HOME/运行时首次读取可能超过默认时限）；使用一次性有界冷启动时限`
  }
}

/**
 * 把主进程安全配置供给的 DSH 凭据合并进子进程环境（只认白名单键）；
 * 不修改入参，未提供时原样返回。内置与外置 DSH 共用同一函数。
 */
export function mergeProvisionedDshCredentials(
  baseEnv: NodeJS.ProcessEnv,
  credentials: Partial<Record<string, string>> | null | undefined
): NodeJS.ProcessEnv {
  if (!credentials) return baseEnv
  const allowed = new Set<string>(DSH_PROVISIONED_CREDENTIAL_KEYS)
  let changed = false
  const out: NodeJS.ProcessEnv = { ...baseEnv }
  for (const [key, value] of Object.entries(credentials)) {
    if (!allowed.has(key)) continue
    if (typeof value !== 'string' || !value.trim()) continue
    out[key] = value.trim()
    changed = true
  }
  return changed ? out : baseEnv
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** 把 manifest 中的相对路径限制在内置根目录内，拒绝绝对路径与 `..` 逃逸。 */
function resolveInsideRoot(root: string, relativePath: string): string | null {
  if (!relativePath || isAbsolute(relativePath)) return null
  const full = resolve(root, relativePath)
  const back = relative(root, full)
  if (!back || back.startsWith('..') || isAbsolute(back)) return null
  return full
}

/**
 * 校验宿主注入的共享 Node 路径。版本与哈希由 staging/packaging 层固定；
 * 运行时这里只接受显式提供的绝对路径，并核对普通文件存在与 POSIX 执行权限。
 */
function resolveSharedNodePath(
  platform: NodeJS.Platform,
  options: InspectBundledDshOptions
): { path: string | null; error: string | null } {
  const env = options.env ?? process.env
  const raw =
    options.sharedNodeExecutable !== undefined
      ? options.sharedNodeExecutable
      : env[DSH_SHARED_NODE_EXECUTABLE_ENV]
  const candidate = typeof raw === 'string' ? raw.trim() : ''
  if (!candidate) {
    return {
      path: null,
      error: `TK-Money 内置 DSH 声明共享 Node（nodeSource=shared），但宿主未提供共享 Node 可执行文件（请通过 sharedNodeExecutable 或环境变量 ${DSH_SHARED_NODE_EXECUTABLE_ENV} 提供绝对路径）`
    }
  }
  if (!isAbsolute(candidate)) {
    return { path: null, error: `共享 Node 可执行文件必须是绝对路径，拒绝相对路径：${candidate}` }
  }
  const nodePath = resolve(candidate)
  if (!isFile(nodePath)) {
    return { path: null, error: `共享 Node 可执行文件不存在或不是普通文件：${nodePath}` }
  }
  if (platform !== 'win32') {
    try {
      accessSync(nodePath, constants.X_OK)
    } catch {
      return { path: null, error: `共享 Node 可执行文件不可执行（缺少执行权限）：${nodePath}` }
    }
  }
  return { path: nodePath, error: null }
}

/**
 * 校验一个暂存的内置 DSH 候选。纯读取，不启动任何进程、不改目录。
 * 任一必需字段/文件不满足都返回 ok:false；调用方必须把它当作 fail-closed。
 */
export function inspectBundledDsh(
  root: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  options: InspectBundledDshOptions = {}
): BundledDshInspection {
  const manifestPath = join(root, BUNDLED_DSH_MANIFEST_FILENAME)
  const fail = (error: string, version: string | null = null): BundledDshInspection => ({
    ok: false,
    root,
    manifestPath,
    version,
    entry: null,
    nodeExecutable: null,
    error
  })

  if (!existsSync(root) || !isDirectory(root)) {
    return fail(`未暂存 TK-Money 内置 DSH：找不到候选目录 ${root}`)
  }
  if (!isFile(manifestPath)) {
    return fail(`TK-Money 内置 DSH 候选缺少 manifest：${manifestPath}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  } catch {
    return fail(`TK-Money 内置 DSH manifest 不是合法 JSON：${manifestPath}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail(`TK-Money 内置 DSH manifest 顶层必须是对象：${manifestPath}`)
  }
  const manifest = parsed as Record<string, unknown>
  const version = typeof manifest.version === 'string' ? manifest.version.trim() : null

  if (manifest.schemaVersion !== BUNDLED_DSH_MANIFEST_SCHEMA_VERSION) {
    return fail(
      `TK-Money 内置 DSH manifest schemaVersion 必须为 ${BUNDLED_DSH_MANIFEST_SCHEMA_VERSION}`,
      version
    )
  }
  if (manifest.package !== BUNDLED_DSH_PACKAGE) {
    return fail(`TK-Money 内置 DSH manifest package 必须为 ${BUNDLED_DSH_PACKAGE}`, version)
  }
  if (version !== BUNDLED_DSH_VERSION) {
    return fail(
      `TK-Money 内置 DSH 版本不匹配：manifest=${version ?? '缺失'}，要求固定 ${BUNDLED_DSH_VERSION}`,
      version
    )
  }
  const node = typeof manifest.node === 'string' ? manifest.node.trim() : ''
  if (!satisfiesBundledDshNodeRange(node)) {
    return fail(
      `TK-Money 内置 DSH manifest node=${node || '缺失'} 不满足 engines.node ${BUNDLED_DSH_NODE_RANGE}`,
      version
    )
  }
  const expectedPlatform = dshPlatformKey(platform, arch)
  const manifestPlatform = typeof manifest.platform === 'string' ? manifest.platform.trim() : ''
  if (manifestPlatform !== expectedPlatform) {
    return fail(
      `TK-Money 内置 DSH 平台不匹配：manifest=${manifestPlatform || '缺失'}，当前=${expectedPlatform}`,
      version
    )
  }
  const entryRaw = typeof manifest.entry === 'string' ? manifest.entry.trim() : ''
  const nodeRaw = typeof manifest.nodeExecutable === 'string' ? manifest.nodeExecutable.trim() : ''
  const entry = resolveInsideRoot(root, entryRaw)
  if (!entry) {
    return fail(`TK-Money 内置 DSH manifest entry 无效（必须是根目录内的相对路径）：${entryRaw || '缺失'}`, version)
  }
  if (!isFile(entry)) {
    return fail(`TK-Money 内置 DSH 入口不存在：${entry}`, version)
  }

  let nodeExecutable: string | null = null
  if (manifest.nodeSource === BUNDLED_DSH_NODE_SOURCE_SHARED) {
    if (nodeRaw !== BUNDLED_DSH_NODE_SOURCE_SHARED) {
      return fail(
        `TK-Money 内置 DSH manifest nodeSource=${BUNDLED_DSH_NODE_SOURCE_SHARED} 时 nodeExecutable 必须固定为 '${BUNDLED_DSH_NODE_SOURCE_SHARED}'：${nodeRaw || '缺失'}`,
        version
      )
    }
    const shared = resolveSharedNodePath(platform, options)
    if (!shared.path) return fail(shared.error ?? '共享 Node 路径校验失败', version)
    nodeExecutable = shared.path
  } else {
    if (manifest.nodeSource !== undefined && manifest.nodeSource !== 'private') {
      return fail(
        `TK-Money 内置 DSH manifest nodeSource 无效（只能是省略、'private' 或 '${BUNDLED_DSH_NODE_SOURCE_SHARED}'）：${String(manifest.nodeSource)}`,
        version
      )
    }
    if (nodeRaw === BUNDLED_DSH_NODE_SOURCE_SHARED) {
      return fail(
        `TK-Money 内置 DSH manifest nodeExecutable='${BUNDLED_DSH_NODE_SOURCE_SHARED}' 必须同时声明 nodeSource='${BUNDLED_DSH_NODE_SOURCE_SHARED}'`,
        version
      )
    }
    nodeExecutable = resolveInsideRoot(root, nodeRaw)
    if (!nodeExecutable) {
      return fail(
        `TK-Money 内置 DSH manifest nodeExecutable 无效（必须是根目录内的相对路径）：${nodeRaw || '缺失'}`,
        version
      )
    }
    if (!isFile(nodeExecutable)) {
      return fail(`TK-Money 内置 DSH 的 Node 可执行文件不存在：${nodeExecutable}`, version)
    }
  }

  return { ok: true, root, manifestPath, version, entry, nodeExecutable, error: null }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

export function parseDshSourcePreference(raw: string | undefined): DshSourcePreference | null {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return 'auto'
  if (value === 'auto' || value === 'bundled' || value === 'external') return value
  return null
}

/**
 * 解析 cli_dsh 当前应使用的命令与来源。无副作用（不启动进程、不建目录）。
 *
 * - auto：内置候选目录存在 → 只校验/使用内置；校验失败或未通过即不可用（不回退）。
 *         内置候选目录完全不存在 → 走外部查找，并把 autoFallbackToExternal 标为 true。
 * - bundled：只允许内置；缺候选也直接失败。
 * - external：显式跳过内置（即使内置可用），保留旧的外部 DSH 路径。
 */
export function resolveDshRuntime(options: ResolveDshRuntimeOptions): DshRuntimeResolution {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const bundledRoot = options.bundledRoot
    ? resolve(cwd, options.bundledRoot)
    : defaultBundledDshRoot({ env, cwd, resourcesPath: options.resourcesPath })
  const manifestPath = join(bundledRoot, BUNDLED_DSH_MANIFEST_FILENAME)
  const rawPreference = options.preference ?? env[DSH_SOURCE_ENV]
  const preference = parseDshSourcePreference(rawPreference)

  const base = {
    bundledRoot,
    manifestPath: null as string | null,
    version: null as string | null,
    command: null as ResolvedCommand | null,
    autoFallbackToExternal: false
  }

  if (!preference) {
    const message = `环境变量 ${DSH_SOURCE_ENV} 的值无效（只能是 auto / bundled / external）：${String(rawPreference)}`
    return { ...base, preference: null, source: null, error: message, note: message }
  }

  if (preference === 'bundled' || preference === 'auto') {
    if (existsSync(bundledRoot)) {
      const inspected = inspectBundledDsh(bundledRoot, platform, arch, {
        env,
        sharedNodeExecutable: options.sharedNodeExecutable
      })
      if (!inspected.ok || !inspected.entry || !inspected.nodeExecutable) {
        const message = `${inspected.error ?? 'TK-Money 内置 DSH 候选校验失败'}；不会回退到外部 DSH`
        return {
          ...base,
          manifestPath,
          preference,
          source: 'bundled',
          error: message,
          note: message
        }
      }
      const data = resolveBundledDshDataDirs({ env, cwd, dataDir: options.dataDir })
      let capabilityPatch: string[] = []
      try {
        // A fixed managed overlay is also part of model-probe cache identity.
        if (readDshCapabilityFile(data.dataDir)) capabilityPatch = ['--patch', dshCapabilityPatchPath(data.dataDir)]
      } catch {
        const message = '内置 DSH 模型配置无效，请在设置中重新保存；不会回退到外部 DSH'
        return { ...base, preference, source: 'bundled', manifestPath, error: message, note: message }
      }
      const command: ResolvedCommand = {
        executable: inspected.nodeExecutable,
        prefixArgs: [inspected.entry, ...capabilityPatch],
        resolvedPath: inspected.entry,
        env: {
          DSH_HOME: data.home,
          DSH_AGENTS_HOME: data.agentsHome
        },
        envPolicy: 'isolated',
        dshSource: 'bundled',
        dshVersion: BUNDLED_DSH_VERSION
      }
      const note = `TK-Money 内置 DSH ${BUNDLED_DSH_VERSION}（固定版本；独立数据目录 ${data.home}）`
      return {
        ...base,
        manifestPath,
        preference,
        source: 'bundled',
        version: BUNDLED_DSH_VERSION,
        command,
        error: null,
        note
      }
    }
    if (preference === 'bundled') {
      const message = `未暂存 TK-Money 内置 DSH：找不到候选目录 ${bundledRoot}（需要 ${BUNDLED_DSH_MANIFEST_FILENAME}）`
      return { ...base, preference, source: 'bundled', error: message, note: message }
    }
  }

  const external = options.findExternal()
  if (!external) {
    const fallbackNote = preference === 'auto' ? '未暂存 TK-Money 内置 DSH；' : ''
    const message = `${fallbackNote}未找到本机外部 DSH（DeepSeek Harness 桌面版或 PATH/npm 中的 dsh）`
    return {
      ...base,
      preference,
      source: 'external',
      error: message,
      note: message,
      autoFallbackToExternal: preference === 'auto'
    }
  }
  const command: ResolvedCommand = { ...external, dshSource: 'external' }
  const autoFallbackToExternal = preference === 'auto'
  const note = autoFallbackToExternal
    ? `未暂存 TK-Money 内置 DSH（固定 ${BUNDLED_DSH_VERSION}）；当前使用本机外部 DSH（可设 ${DSH_SOURCE_ENV}=external 固定该来源）`
    : `已通过 ${DSH_SOURCE_ENV}=external 明确选择本机外部 DSH`
  return {
    ...base,
    preference,
    source: 'external',
    command,
    error: null,
    note,
    autoFallbackToExternal
  }
}

// ==================== 内置 DSH 启动环境白名单 ====================
//
// 内置 DSH 不应继承 Electron utility 进程的全部宿主环境（ADE_DATA_DIR、数据库路径、
// 其它 provider 的 API Key、NODE_OPTIONS 等）。只放行启动一个 Node/DSH 进程所需的
// 系统变量与官方 DSH 文档认可的代理/TLS 配置，然后覆盖我们自己的 DSH_HOME/DSH_AGENTS_HOME。
// 注意：代理 URL 可能自带凭据（官方文档如此支持）；这是有意转发的网络配置，不是通用秘密透传。
// 外部 DSH 继续沿用旧行为（继承 process.env，再合并 command.env），避免改变已有安装。

const POSIX_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'NODE_USE_ENV_PROXY',
  'DSH_TELEMETRY_DISABLED'
])

const WINDOWS_ENV_ALLOWLIST = new Set([
  'path',
  'systemroot',
  'windir',
  'systemdrive',
  'comspec',
  'pathext',
  'temp',
  'tmp',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programfiles',
  'programfiles(x86)',
  'programdata',
  'number_of_processors',
  'processor_architecture',
  'os',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'node_extra_ca_certs',
  'ssl_cert_file',
  'node_use_env_proxy',
  'dsh_telemetry_disabled'
])

/** 用白名单宿主环境 + 受控覆盖项构造内置 DSH 的子进程环境（不自动注入 ELECTRON_RUN_AS_NODE）。 */
export function buildBundledDshEnv(
  overrides: Readonly<Record<string, string>>,
  hostEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const allowlist = platform === 'win32' ? WINDOWS_ENV_ALLOWLIST : POSIX_ENV_ALLOWLIST
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue
    const normalized = platform === 'win32' ? key.toLowerCase() : key
    if (allowlist.has(normalized)) out[key] = value
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key.toLowerCase() === 'electron_run_as_node') continue
    out[key] = value
  }
  return out
}
