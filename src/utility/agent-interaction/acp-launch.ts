import { AGENT_INTERACTION_PROTOCOL_SOURCE } from '../../shared/agent-interaction-contracts'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { buildBundledDshEnv, resolveDshStartTimeoutPolicy } from '../runtime/dsh-runtime'
import { resolveCliCommand, resolveCliDshRuntime, toSpawnableCommand } from '../runtime/cli-detector'
import { ACP_LAUNCH_PROFILES, type DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import { existsSync } from 'node:fs'
import { join, win32 } from 'node:path'
import {
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  readUserZcodePersonalProviderConfig,
  resolveZcodeBuiltinProviderConfigPath,
  resolveZcodeModelSelectionFromEnv,
  type ZcodeModelSelection
} from '../runtime/zcode-provider-runtime'

/**
 * 交给 AIE sidecar 的受信启动描述（H1：只经 AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON 下发，
 * 会话参数不携带 executable / launchSpec）。
 */
export interface AieAcpLaunchSpec {
  executable: string
  args: string[]
  startupTimeoutMs: number
  env?: Record<string, string>
  envPolicy: 'inherit' | 'isolated'
  electronRunAsNode?: boolean
}

export interface AieAcpLaunchResolveDeps {
  dataDir?: string
  resolveDsh?: typeof resolveCliDshRuntime
  resolveCommand?: typeof resolveCliCommand
  toSpawnable?: typeof toSpawnableCommand
}

/**
 * 为单个 ACP runtime 组装 AIE 启动描述，与 legacy DshAcpSession.start() 同源：
 * - cli_dsh 走 resolveCliDshRuntime（内置候选失败不回退外部版本），再经 toSpawnableCommand；
 * - 其余 ACP 走 resolveCliCommand + toSpawnableCommand（Windows Electron-as-node shim 转真实 Node）；
 * - 保留解析出的 env（如内置 DSH 的 DSH_HOME / DSH_AGENTS_HOME）与 envPolicy，不再退化为 inherit 丢 env。
 */
export async function buildAieAcpRuntimeLaunch(
  runtimeId: DshAcpRuntimeId,
  deps: AieAcpLaunchResolveDeps = {}
): Promise<AieAcpLaunchSpec | null> {
  const resolveDsh = deps.resolveDsh ?? resolveCliDshRuntime
  const resolveCommand = deps.resolveCommand ?? resolveCliCommand
  const toSpawnable = deps.toSpawnable ?? toSpawnableCommand
  const base = runtimeId === 'cli_dsh' ? resolveDsh({ preference: 'bundled' }).command : resolveCommand(runtimeId)
  const spawnable = await toSpawnable(base)
  if (!spawnable) return null
  return resolveAcpSidecarLaunch(runtimeId, deps.dataDir, spawnable)
}

export async function buildDefaultAieAcpLaunches(
  deps: AieAcpLaunchResolveDeps = {}
): Promise<Record<string, AieAcpLaunchSpec>> {
  const out: Record<string, AieAcpLaunchSpec> = {}
  for (const runtimeId of Object.keys(ACP_LAUNCH_PROFILES) as DshAcpRuntimeId[]) {
    // External DSH has its own AIE host with a separate wire cli_dsh route.
    if (runtimeId === 'cli_dsh_external') continue
    const spec = await buildAieAcpRuntimeLaunch(runtimeId, deps)
    if (spec) out[runtimeId] = spec
  }
  return out
}

export interface AieZcodeLaunchResolveDeps extends AieAcpLaunchResolveDeps {
  selection?: ZcodeModelSelection
  env?: NodeJS.ProcessEnv
  commandOverride?: ResolvedCommand
}

/**
 * cli_zcode（ZCode app-server）交给 AIE sidecar 的受信启动描述：
 * 启动参数固定 `app-server`，默认模型选择与状态目录只经受信 env 下发；
 * 每会话 Personal Provider Config 由 sidecar 在状态目录下按会话哈希隔离生成。
 */
export async function buildAieZcodeRuntimeLaunch(
  deps: AieZcodeLaunchResolveDeps = {}
): Promise<AieAcpLaunchSpec | null> {
  const resolveCommand = deps.resolveCommand ?? resolveCliCommand
  const toSpawnable = deps.toSpawnable ?? toSpawnableCommand
  const spawnable = deps.commandOverride ?? await toSpawnable(resolveCommand('cli_zcode'))
  if (!spawnable) return null
  const selection = deps.selection ?? resolveZcodeModelSelectionFromEnv(deps.env ?? process.env) ?? DEFAULT_CLI_ZCODE_MODEL_SELECTION
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(spawnable.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)
    ),
    AGENT_INTERACTION_ZCODE_STATE_DIR: join(deps.dataDir ?? process.cwd(), 'agent-interaction', 'zcode'),
    AGENT_INTERACTION_ZCODE_DEFAULT_PROVIDER_ID: selection.providerId,
    AGENT_INTERACTION_ZCODE_DEFAULT_MODEL_ID: selection.modelId,
    ...(selection.reasoningLevel
      ? { AGENT_INTERACTION_ZCODE_DEFAULT_REASONING_LEVEL: selection.reasoningLevel }
      : {})
  }
  const resolvedEnv = deps.env ?? process.env
  const builtin = resolveZcodeBuiltinProviderConfigPath(resolvedEnv)
  if (builtin) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin
  // 用户自定义 Provider 规则（如 deepseek api-key 规则）只经受信启动 env 下发，
  // 由 sidecar 写入每会话隔离的 0600 Personal Provider Config；默认模型仍由宿主覆盖。
  const userConfig = readUserZcodePersonalProviderConfig(resolvedEnv)
  const userSection = userConfig && typeof userConfig.config === 'object' && !Array.isArray(userConfig.config)
    ? userConfig.config as Record<string, unknown>
    : null
  if (userSection) {
    const rules: Record<string, unknown> = {}
    if (userSection.providerConfigRules && typeof userSection.providerConfigRules === 'object') {
      rules.providerConfigRules = userSection.providerConfigRules
    }
    if (userSection.modelConfigRules && typeof userSection.modelConfigRules === 'object') {
      rules.modelConfigRules = userSection.modelConfigRules
    }
    if (Object.keys(rules).length > 0) {
      env.AGENT_INTERACTION_ZCODE_PROVIDER_RULES_JSON = JSON.stringify(rules)
    }
  }
  if ((process.versions.electron && spawnable.executable === process.execPath) ||
      spawnable.env?.ELECTRON_RUN_AS_NODE === '1') {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return {
    executable: spawnable.executable,
    args: [...spawnable.prefixArgs, 'app-server'],
    startupTimeoutMs: 90_000,
    env,
    envPolicy: 'isolated' as const
  }
}

export function isAieAcpRuntime(runtimeId: string): runtimeId is DshAcpRuntimeId {
  return Object.hasOwn(ACP_LAUNCH_PROFILES, runtimeId)
}

export function windowsDshDesktopShim(
  command: ResolvedCommand,
  systemRoot = process.env.SystemRoot || 'C:\\Windows',
  exists: (path: string) => boolean = existsSync
): Pick<AieAcpLaunchSpec, 'executable' | 'args'> | null {
  const shim = command.resolvedPath
  if (!win32.isAbsolute(shim) || win32.basename(shim).toLowerCase() !== 'dsh.cmd' ||
      /[%!^&|<>"()\x00-\x1f]/.test(shim) || !exists(shim)) return null
  return {
    executable: win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/c', 'call', shim, ...ACP_LAUNCH_PROFILES.cli_dsh.extraArgs]
  }
}

export async function resolveAcpSidecarLaunch(runtimeId: DshAcpRuntimeId, dataDir?: string, commandOverride?: ResolvedCommand) {
  const profile = ACP_LAUNCH_PROFILES[runtimeId]
  const command = commandOverride ?? await toSpawnableCommand(runtimeId === 'cli_dsh' ? resolveCliDshRuntime({ preference: 'bundled' }).command : resolveCliCommand(profile.resolveId))
  if (!command) return null
  const inheritedPaths = Object.fromEntries(
    ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
      ...(runtimeId === 'cli_dsh_external' ? ['DSH_HOME', 'DSH_AGENTS_HOME'] : [])]
      .flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])
  )
  const env = Object.fromEntries(
    Object.entries(buildBundledDshEnv({ ...inheritedPaths, ...command.env }))
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
  if ((process.versions.electron && command.executable === process.execPath) ||
      command.env?.ELECTRON_RUN_AS_NODE === '1') {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  let executable = command.executable
  let args = [...command.prefixArgs, ...profile.extraArgs]
  const needsElectronNodeMode = env.ELECTRON_RUN_AS_NODE === '1'
  const legacySidecar = AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion === '0.7.6'
  if (needsElectronNodeMode) delete env.ELECTRON_RUN_AS_NODE
  if (legacySidecar && needsElectronNodeMode && (runtimeId === 'cli_dsh' || runtimeId === 'cli_dsh_external') && process.platform === 'win32' &&
      win32.basename(command.executable).toLowerCase() === 'deepseek harness.exe') {
    // The 0.7.6 sidecar predates the trusted Node-mode flag.
    const shim = windowsDshDesktopShim(command)
    if (!shim) return null
    executable = shim.executable
    args = shim.args
  }
  return {
    executable,
    args,
    ...(!legacySidecar && needsElectronNodeMode ? { electronRunAsNode: true } : {}),
    startupTimeoutMs: resolveDshStartTimeoutPolicy({
      runtimeId, source: command.dshSource, defaultTimeoutMs: profile.startTimeoutMs, dataDir
    }).timeoutMs,
    env,
    envPolicy: 'isolated' as const
  }
}
