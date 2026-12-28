import { ACP_LAUNCH_PROFILES, type DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import { resolveCliCommand, toSpawnableCommand, type ResolvedCommand } from '../runtime/cli-detector'
import { buildBundledDshEnv, resolveDshStartTimeoutPolicy } from '../runtime/dsh-runtime'

export function isAieAcpRuntime(runtimeId: string): runtimeId is DshAcpRuntimeId {
  return Object.hasOwn(ACP_LAUNCH_PROFILES, runtimeId)
}

export async function resolveAcpSidecarLaunch(runtimeId: DshAcpRuntimeId, dataDir?: string, commandOverride?: ResolvedCommand) {
  const profile = ACP_LAUNCH_PROFILES[runtimeId]
  const command = commandOverride ?? await toSpawnableCommand(resolveCliCommand(profile.resolveId))
  if (!command) return null
  const env = Object.fromEntries(
    Object.entries(buildBundledDshEnv(command.env ?? {}))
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
