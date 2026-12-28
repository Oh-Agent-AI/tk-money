import { tmpdir } from 'node:os'
import type {
  AgentInteractionRuntimeModelsResult
} from '../../shared/agent-interaction-contracts'
import type { DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import { resolveDshProvisionedCredentials } from '../runtime/dsh-credentials'
import { ACP_LAUNCH_PROFILES } from '../runtime/dsh-acp-client'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { buildAieAcpRuntimeLaunch } from './acp-launch'
import { AgentInteractionRuntimeHost } from './runtime-host'

const AIE_ACP_MODEL_RUNTIMES: ReadonlySet<string> = new Set(['cli_dsh', 'cli_kimi', 'cli_mcode', 'cli_agy'])

export function isAieAcpModelRuntime(runtimeId: string): runtimeId is DshAcpRuntimeId {
  return AIE_ACP_MODEL_RUNTIMES.has(runtimeId)
}

function launchFromCommand(runtimeId: DshAcpRuntimeId, command: ResolvedCommand) {
  return {
    executable: command.executable,
    args: [...command.prefixArgs, ...ACP_LAUNCH_PROFILES[runtimeId].extraArgs],
    ...(command.env && Object.keys(command.env).length > 0 ? { env: { ...command.env } } : {}),
    envPolicy: command.envPolicy ?? 'inherit' as const
  }
}

/** 通过 AIE sidecar 的 runtime/models 读取模型目录；引擎不支持时返回 null。 */
export async function probeAieAcpModels(
  runtimeId: string,
  options: {
    dataDir?: string
    workDir?: string
    timeoutMs?: number
    commandOverride?: ResolvedCommand
  } = {}
): Promise<AgentInteractionRuntimeModelsResult | null> {
  if (!isAieAcpModelRuntime(runtimeId)) return null
  const launch = options.commandOverride
    ? launchFromCommand(runtimeId, options.commandOverride)
    : await buildAieAcpRuntimeLaunch(runtimeId)
  if (!launch) return null
  const timeoutMs = Math.max(5_000, Math.min(options.timeoutMs ?? 30_000, 60_000))
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ [runtimeId]: launch }) }
    }
  })
  try {
    const client = await host.getClient()
    const capabilities = await client.runtimeCapabilities(runtimeId)
    const models = capabilities && typeof capabilities === 'object'
      ? (capabilities as { capabilities?: { models?: unknown } }).capabilities?.models
      : undefined
    if (models !== true) return null
    const credentials = runtimeId === 'cli_dsh' ? await resolveDshProvisionedCredentials() : {}
    return await client.runtimeModels({
      runtimeId,
      cwd: options.workDir ?? tmpdir(),
      ...(Object.keys(credentials).length > 0 ? { dshCredentials: credentials } : {})
    }, timeoutMs)
  } finally {
    await host.stop().catch(() => undefined)
  }
}
