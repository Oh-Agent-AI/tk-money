import { randomUUID } from 'node:crypto'
import { attachLocalProcessStopEvidence } from '../agent-session/stop-result'
import { createAbortError } from '../runtime/run-controller'
import { ACP_LAUNCH_PROFILES, type DshAcpRunOptions, type DshAcpRunResult, type DshAcpRuntimeId } from '../runtime/dsh-acp-client'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveDshProvisionedCredentials } from '../runtime/dsh-credentials'
import { buildAieAcpRuntimeLaunch, type AieAcpLaunchSpec } from './acp-launch'
import { AgentInteractionRuntimeHost } from './runtime-host'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION, type AgentInteractionSessionDriver } from './session-driver'

function isAieAcpRuntime(runtimeId: string): runtimeId is DshAcpRuntimeId {
  return Object.hasOwn(ACP_LAUNCH_PROFILES, runtimeId)
}

function launchFromCommand(runtimeId: DshAcpRuntimeId, command: ResolvedCommand): AieAcpLaunchSpec {
  return {
    executable: command.executable,
    args: [...command.prefixArgs, ...ACP_LAUNCH_PROFILES[runtimeId].extraArgs],
    ...(command.env && Object.keys(command.env).length > 0 ? { env: { ...command.env } } : {}),
    envPolicy: command.envPolicy ?? 'inherit'
  }
}

/** 一次性 ACP 调用也经 AIE sidecar，与常驻会话同一条协议与失败分类链路。 */
export async function runAieAcpOnce(options: Omit<DshAcpRunOptions, 'mcpServers'>): Promise<DshAcpRunResult> {
  const { runtimeId = 'cli_dsh', signal } = options
  if (!isAieAcpRuntime(runtimeId)) throw new Error(`Unsupported ACP runtime: ${runtimeId}`)
  attachLocalProcessStopEvidence(signal, {
    started: false,
    processExited: true,
    detail: 'ACP 尚未派发'
  })
  if (signal?.aborted) throw createAbortError('ACP cancelled before startup')
  const startedAt = Date.now()
  const launch = options.commandOverride
    ? launchFromCommand(runtimeId, options.commandOverride)
    : await buildAieAcpRuntimeLaunch(runtimeId)
  if (!launch) throw new Error(`${runtimeId} ACP 启动命令不可用`)
  if (signal?.aborted) throw createAbortError('ACP cancelled before startup')
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ [runtimeId]: launch }) }
    }
  })
  let session: AgentInteractionSessionDriver | undefined
  try {
    session = await host.createDriver({
      hostSessionId: `once_${randomUUID()}`,
      generation: randomUUID(),
      runtimeId,
      adapterVersion: AIE_SESSION_DRIVER_ADAPTER_VERSION,
      workDir: options.workDir,
      modelOverride: options.modelOverride ?? null,
      effort: options.effort ?? null,
      sessionPersistence: 'ephemeral',
      structuredOutput: false,
      ...(runtimeId === 'cli_dsh' ? { resolveDshCredentials: () => resolveDshProvisionedCredentials() } : {})
    })
    if (signal?.aborted) throw createAbortError('ACP cancelled before session open')
    attachLocalProcessStopEvidence(signal, {
      started: true,
      processExited: false,
      detail: 'AIE 已开始建立 ACP 会话，等待原生进程退出确认'
    })
    await session.start()
    const result = await session.prompt(options.prompt, { timeoutMs: options.timeoutMs, signal })
    if (signal?.aborted || result.stopReason === 'cancelled') throw createAbortError('ACP run cancelled')
    if (!result.text.trim()) throw new Error('ACP 没有返回可用正文')
    return {
      text: result.text,
      rawOutput: result.text,
      durationMs: Date.now() - startedAt,
      modelUsed: session.modelUsed
    }
  } finally {
    try {
      const stop = await session?.closeSession()
      if (stop?.confirmed && stop.processExited && (stop.descendants === 'isolated' || stop.descendants === 'released')) {
        attachLocalProcessStopEvidence(signal, {
          started: true,
          processExited: true,
          detail: 'AIE 已核实 ACP 进程树退出'
        })
      }
    } finally {
      await host.stop()
    }
  }
}
