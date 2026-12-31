import { resolveCliCommand } from '../runtime/cli-detector'
import { windowsCodexExecutable } from './windows-codex'
import { codexHomeDir } from '../agent-session/codex-host-tools'
import { readCodexAccountMetadata } from '../runtime/model-probes/codex-model-probe'
import type { RuntimeSetupView } from '../../shared/runtime-setup-contracts'
import { AgentInteractionRpcError } from './client'
import { productionSidecarOptions } from './process-manager'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import { aieWireRuntimeId, externalDshCredentials } from '../runtime/dsh-engine-routing'
import { resolveDshProvisionedCredentials } from '../runtime/dsh-credentials'
import type { RuntimeModelListOptions } from '../runtime/model-list'
import { buildAieZcodeRuntimeLaunch, resolveAcpSidecarLaunch } from './acp-launch'
import { AgentInteractionRuntimeHost } from './runtime-host'
import { AGENT_INTERACTION_PROTOCOL_SOURCE } from '../../shared/agent-interaction-contracts'

const capability = z.object({ capabilities: z.object({ models: z.boolean() }) })

function codexDiscoveryHost() {
  const command = resolveCliCommand('cli_codex')
  if (!command || (process.platform !== 'win32' && command.prefixArgs.length)) return null
  const options = productionSidecarOptions()
  return new AgentInteractionRuntimeHost({
    processManagerOptions: {
      ...options,
      extraEnv: { ...options.extraEnv, CODEX_HOME: codexHomeDir() },
      codexExecutable: process.platform === 'win32' ? windowsCodexExecutable(command) : command.executable
    }
  })
}

export async function probeCodexAccount(cwd: string): Promise<NonNullable<RuntimeSetupView['accountObservation']>> {
  let host: AgentInteractionRuntimeHost | null = null
  try {
    // The locked sidecar predates account/read. Reuse the bounded, read-only
    // model metadata launcher until TK-Money ships a supporting release.
    if (AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion === '0.7.6') {
      return await readCodexAccountMetadata({ workDir: cwd })
    }
    host = codexDiscoveryHost()
    if (!host) return await readCodexAccountMetadata({ workDir: cwd })
    const client = await host.getClient()
    return await client.readCodexAccount(cwd)
  } catch (error) {
    const expired = error instanceof AgentInteractionRpcError && error.failureKind === 'auth_required'
    return {
      accountPresent: null, authStatus: expired ? 'expired' : 'unknown', quotaStatus: 'unknown',
      checkedAt: new Date().toISOString(), ...(expired ? {} : { detail: 'Codex 账户探测失败，请检查 CLI 是否可启动或稍后重试。' })
    }
  } finally {
    await host?.stop()
  }
}

export async function probeAieAcpModels(runtimeId: DshAcpRuntimeId | 'cli_codex' | 'cli_zcode', options: RuntimeModelListOptions) {
  // The 0.6.9 release does not implement runtime/models. Avoid launching it merely to confirm that.
  if (AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion === '0.6.9') return null
  if (runtimeId === 'cli_codex') {
    const host = codexDiscoveryHost()
    if (!host) return null
    try {
      const client = await host.getClient()
      if (!capability.parse(await client.runtimeCapabilities(aieWireRuntimeId(runtimeId))).capabilities.models) return null
      return await client.runtimeModels({ runtimeId, cwd: options.workDir ?? tmpdir() }, options.timeoutMs ?? 20_000)
    } finally {
      await host.stop()
    }
  }
  const launch = runtimeId === 'cli_zcode'
    ? await buildAieZcodeRuntimeLaunch({ dataDir: options.dataDir })
    : await resolveAcpSidecarLaunch(runtimeId, options.dataDir, options.commandOverride)
  if (!launch) throw new Error(`${runtimeId} ACP 启动命令不可用`)
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      ...productionSidecarOptions(),
      extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ [aieWireRuntimeId(runtimeId)]: launch }) }
    }
  })
  try {
    const client = await host.getClient()
    const descriptor = capability.parse(await client.runtimeCapabilities(aieWireRuntimeId(runtimeId)))
    if (!descriptor.capabilities.models) return null
    const credentials = runtimeId === 'cli_dsh' ? await resolveDshProvisionedCredentials() : runtimeId === 'cli_dsh_external' ? externalDshCredentials() : {}
    return await client.runtimeModels({
      runtimeId: aieWireRuntimeId(runtimeId),
      cwd: options.workDir ?? tmpdir(),
      ...(Object.keys(credentials).length ? { dshCredentials: credentials } : {})
    }, options.timeoutMs ?? launch.startupTimeoutMs + 15_000)
  } finally {
    await host.stop()
  }
}
