import type { ResolvedCommand } from '../runtime/cli-detector'
import { buildBundledDshEnv, resolveDshStartTimeoutPolicy } from '../runtime/dsh-runtime'
import { resolveCliCommand, resolveCliDshRuntime, toSpawnableCommand } from '../runtime/cli-detector'
import { ACP_LAUNCH_PROFILES, type DshAcpRuntimeId } from '../runtime/dsh-acp-client'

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
  const base = runtimeId === 'cli_dsh' ? resolveDsh().command : resolveCommand(runtimeId)
  const spawnable = await toSpawnable(base)
  if (!spawnable) return null
  return resolveAcpSidecarLaunch(runtimeId, deps.dataDir, spawnable)
}

export async function buildDefaultAieAcpLaunches(
  deps: AieAcpLaunchResolveDeps = {}
): Promise<Record<string, AieAcpLaunchSpec>> {
  const out: Record<string, AieAcpLaunchSpec> = {}
  for (const runtimeId of Object.keys(ACP_LAUNCH_PROFILES) as DshAcpRuntimeId[]) {
    const spec = await buildAieAcpRuntimeLaunch(runtimeId, deps)
    if (spec) out[runtimeId] = spec
  }
  return out
}

export function isAieAcpRuntime(runtimeId: string): runtimeId is DshAcpRuntimeId {
  return Object.hasOwn(ACP_LAUNCH_PROFILES, runtimeId)
}

export async function resolveAcpSidecarLaunch(runtimeId: DshAcpRuntimeId, dataDir?: string, commandOverride?: ResolvedCommand) {
  const profile = ACP_LAUNCH_PROFILES[runtimeId]
  const command = commandOverride ?? await toSpawnableCommand(runtimeId === 'cli_dsh' ? resolveCliDshRuntime().command : resolveCliCommand(profile.resolveId))
  if (!command) return null
  const inheritedPaths = Object.fromEntries(
    ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
      ...(runtimeId === 'cli_dsh' && command.envPolicy !== 'isolated' ? ['DSH_HOME', 'DSH_AGENTS_HOME'] : [])]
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
  return {
    executable: command.executable,
    args: [...command.prefixArgs, ...profile.extraArgs],
    startupTimeoutMs: resolveDshStartTimeoutPolicy({
      runtimeId, source: command.dshSource, defaultTimeoutMs: profile.startTimeoutMs, dataDir
    }).timeoutMs,
    env,
    envPolicy: 'isolated' as const
  }
}
