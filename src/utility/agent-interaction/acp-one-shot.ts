import { aieWireRuntimeId } from '../runtime/dsh-engine-routing'
import { productionSidecarOptions } from './process-manager'
import { randomUUID } from 'node:crypto'
import { attachLocalProcessStopEvidence } from '../agent-session/stop-result'
import type { AgentInteractionSessionDriver } from './session-driver'
import { createAbortError } from '../runtime/run-controller'
import type { DshAcpRunOptions, DshAcpRunResult } from '../runtime/dsh-acp-client'
import { isAieAcpRuntime, resolveAcpSidecarLaunch, buildAieZcodeRuntimeLaunch } from './acp-launch'
import { AgentInteractionRuntimeHost } from './runtime-host'
import { dirname, isAbsolute } from 'node:path'
import { access } from 'node:fs/promises'
import {
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  resolveZcodeModelSelection,
  resolveZcodeModelSelectionFromEnv
} from '../runtime/zcode-provider-runtime'

type AieOnceRuntimeId = DshAcpRunOptions['runtimeId'] | 'cli_zcode'

export async function runAieAcpOnce(
  options: Omit<DshAcpRunOptions, 'mcpServers' | 'runtimeId'> & { runtimeId?: AieOnceRuntimeId }
): Promise<DshAcpRunResult> {
  const { runtimeId = 'cli_dsh', signal } = options
  const isZcode = runtimeId === 'cli_zcode'
  if (!isZcode && !isAieAcpRuntime(runtimeId)) throw new Error(`Unsupported ACP runtime: ${runtimeId}`)
  attachLocalProcessStopEvidence(signal, {
    started: false, processExited: true, detail: 'ACP 尚未派发'
  })
  if (signal?.aborted) throw createAbortError('ACP cancelled before startup')
  const startedAt = Date.now()
  const zcodeSelection = isZcode
    ? resolveZcodeModelSelection(
        resolveZcodeModelSelectionFromEnv() ?? DEFAULT_CLI_ZCODE_MODEL_SELECTION,
        options.modelOverride,
        options.effort
      )
    : null
  const launch = isZcode
    ? await buildAieZcodeRuntimeLaunch({
        dataDir: dirname(options.logPath),
        commandOverride: options.commandOverride,
        ...(zcodeSelection ? { selection: zcodeSelection } : {})
      })
    : await resolveAcpSidecarLaunch(runtimeId, undefined, options.commandOverride)
  if (!launch) throw new Error(`${runtimeId} 启动命令不可用`)
  if (signal?.aborted) throw createAbortError('ACP cancelled before startup')
  // Preserve native ENOENT on a stale resolved path before the RPC boundary.
  // Bare executable names must still be resolved using the child launch PATH.
  if (isAbsolute(launch.executable)) await access(launch.executable)
  if (signal?.aborted) throw createAbortError('ACP cancelled before startup')
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      ...productionSidecarOptions(),
      extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ [aieWireRuntimeId(runtimeId)]: launch }) }
    }
  })
  let session: AgentInteractionSessionDriver | undefined
  try {
    session = await host.createDriver({
      hostSessionId: `once_${randomUUID()}`,
      generation: randomUUID(),
      runtimeId,
      workDir: options.workDir,
      modelOverride: zcodeSelection ? `${zcodeSelection.providerId}/${zcodeSelection.modelId}` : options.modelOverride,
      effort: options.effort,
      sessionPersistence: 'ephemeral',
      structuredOutput: false
    })
    if (signal?.aborted) throw createAbortError('ACP cancelled before session open')
    attachLocalProcessStopEvidence(signal, {
      started: true, processExited: false, detail: 'AIE 已开始建立 ACP 会话，等待原生进程退出确认'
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
          started: true, processExited: true, detail: 'AIE 已核实 ACP 进程树退出'
        })
      }
    } finally {
      await host.stop()
    }
  }
}
