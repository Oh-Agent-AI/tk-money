import { productionSidecarOptions } from './process-manager'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import { resolveDshProvisionedCredentials } from '../runtime/dsh-credentials'
import type { RuntimeModelListOptions } from '../runtime/model-list'
import { resolveAcpSidecarLaunch } from './acp-launch'
import { AgentInteractionRuntimeHost } from './runtime-host'
import { AGENT_INTERACTION_PROTOCOL_SOURCE } from '../../shared/agent-interaction-contracts'

const capability = z.object({ capabilities: z.object({ models: z.boolean() }) })

export async function probeAieAcpModels(runtimeId: DshAcpRuntimeId, options: RuntimeModelListOptions) {
  // The 0.6.9 release does not implement runtime/models. Avoid launching it merely to confirm that.
  if (AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion === '0.6.9') return null
  const launch = await resolveAcpSidecarLaunch(runtimeId, options.dataDir, options.commandOverride)
  if (!launch) throw new Error(`${runtimeId} ACP 启动命令不可用`)
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      ...productionSidecarOptions(),
      extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ [runtimeId]: launch }) }
    }
  })
  try {
    const client = await host.getClient()
    const descriptor = capability.parse(await client.runtimeCapabilities(runtimeId))
    if (!descriptor.capabilities.models) return null
    const credentials = runtimeId === 'cli_dsh' ? await resolveDshProvisionedCredentials() : {}
    return await client.runtimeModels({
      runtimeId,
      cwd: options.workDir ?? tmpdir(),
      ...(Object.keys(credentials).length ? { dshCredentials: credentials } : {})
    }, options.timeoutMs ?? launch.startupTimeoutMs + 15_000)
  } finally {
    await host.stop()
  }
}
