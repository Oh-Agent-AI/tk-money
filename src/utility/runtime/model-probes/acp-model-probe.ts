import { tmpdir } from 'node:os'
import type { RuntimeProviderId } from '../../../shared/contracts'
import {
  resolveCliCommand,
  resolveCliDshRuntime,
  toSpawnableCommand,
  type ResolvedCommand
} from '../cli-detector'
import {
  parseAcpSessionModelDiscovery,
  type AcpDiscoveredModel
} from './acp-model-offers'
import {
  clampProbeTimeout,
  ProbeJsonRpcClient,
  spawnProbeProcess,
  withProbeTimeout
} from './probe-process'
import type { ModelProbeOptions } from './types'

export type AcpProbeRuntimeId = 'cli_dsh' | 'cli_dsh_external' | 'cli_kimi' | 'cli_mcode' | 'cli_agy'

interface AcpProbeLaunchProfile {
  /** 与 dsh-acp-client.ts ACP_LAUNCH_PROFILES 的 resolveId 一一对应 */
  resolveId: RuntimeProviderId
  /** 与 dsh-acp-client.ts ACP_LAUNCH_PROFILES 的 extraArgs 保持一致（dsh --profile acp，其余 acp） */
  extraArgs: string[]
  label: string
  missingMessage: string
}

/**
 * 与 src/utility/runtime/dsh-acp-client.ts 的 ACP_LAUNCH_PROFILES 对应（此处独立维护，避免为读表改动该主文件）：
 * - cli_dsh: resolveId cli_dsh, extraArgs ['--profile', 'acp']
 * - cli_mcode: resolveId cli_mcode, extraArgs ['acp']
 * - cli_agy: resolveId cli_agy, extraArgs ['acp']
 * - cli_kimi: resolveId cli_kimi, extraArgs ['acp']
 */
export const ACP_MODEL_PROBE_PROFILES: Record<AcpProbeRuntimeId, AcpProbeLaunchProfile> = {
  cli_dsh: {
    resolveId: 'cli_dsh',
    extraArgs: ['--profile', 'acp'],
    label: 'DSH',
    missingMessage: 'DeepSeek Harness CLI (dsh) is not installed or could not be resolved'
  },
  cli_dsh_external: {
    resolveId: 'cli_dsh_external', extraArgs: ['--profile','acp'], label: 'DSH · 外置', missingMessage: '未检测到外置 DSH'
  },
  cli_mcode: {
    resolveId: 'cli_mcode',
    extraArgs: ['acp'],
    label: 'MiniMax Code',
    missingMessage: 'MiniMax Code CLI (mcode) is not installed or could not be resolved'
  },
  cli_agy: {
    resolveId: 'cli_agy',
    extraArgs: ['acp'],
    label: 'Antigravity',
    missingMessage: 'Antigravity CLI (agy) is not installed or could not be resolved'
  },
  cli_kimi: {
    resolveId: 'cli_kimi',
    extraArgs: ['acp'],
    label: 'Kimi Code',
    missingMessage: 'Kimi Code CLI (kimi) is not installed or could not be resolved'
  }
}

const ACP_PROTOCOL_VERSION = 1
export const ACP_MODEL_PROBE_DEFAULT_TIMEOUT_MS = 20_000

export interface AcpModelProbeResult {
  models: AcpDiscoveredModel[]
  currentModelId: string | null
  effortOptions: string[]
  currentEffort: string | null
  sessionId: string | null
}

async function resolveAcpProbeCommand(
  runtimeId: AcpProbeRuntimeId,
  override?: ResolvedCommand
): Promise<ResolvedCommand | null> {
  if (override) return override
  const profile = ACP_MODEL_PROBE_PROFILES[runtimeId]
  if (profile.resolveId === 'cli_dsh') {
    const resolution = resolveCliDshRuntime({ preference: 'bundled' })
    return toSpawnableCommand(resolution.command)
  }
  return toSpawnableCommand(resolveCliCommand(profile.resolveId))
}

/**
 * 独立轻量 ACP 模型探测：spawn ACP 入口 → initialize → session/new(mcpServers: []) →
 * 只读取 session/new 宣告的模型与强度选项 → 立即关闭回收子进程。
 * 绝不发送 session/set_config_option / session/set_model，不改用户默认模型配置。
 */
export async function probeAcpModelList(
  runtimeId: AcpProbeRuntimeId,
  options: ModelProbeOptions = {}
): Promise<AcpModelProbeResult> {
  const profile = ACP_MODEL_PROBE_PROFILES[runtimeId]
  const timeoutMs = clampProbeTimeout(
    options.timeoutMs,
    ACP_MODEL_PROBE_DEFAULT_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const resolved = await resolveAcpProbeCommand(runtimeId, options.commandOverride)
  if (!resolved) throw new Error(profile.missingMessage)

  const handle = spawnProbeProcess({
    command: resolved,
    args: profile.extraArgs,
    cwd: workDir,
    ...(runtimeId === 'cli_kimi' ? { extraEnv: { KIMI_CODE_NO_AUTO_UPDATE: '1' } } : {})
  })
  const client = new ProbeJsonRpcClient(handle)
  try {
    const result = await withProbeTimeout(
      async () => {
        await client.request('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false
          },
          clientInfo: { name: 'tk-money-model-probe', version: '1' }
        })
        const session = (await client.request('session/new', {
          cwd: workDir,
          mcpServers: []
        })) as Record<string, unknown> | null
        const discovery = parseAcpSessionModelDiscovery(session)
        if (discovery.models.length === 0) {
          throw new Error(
            `${profile.label} ACP session/new 没有宣告可选模型（configOptions model 项与 models.availableModels 均为空）`
          )
        }
        const sessionId =
          session && typeof session.sessionId === 'string' && session.sessionId.trim()
            ? session.sessionId
            : null
        return { ...discovery, sessionId }
      },
      timeoutMs,
      `${profile.label} ACP 模型列表探测超时（${timeoutMs}ms 内未完成握手）`,
      options.signal
    )
    return result
  } catch (error) {
    client.failAll(error instanceof Error ? error : new Error(String(error)))
    throw error
  } finally {
    try {
      handle.endStdin()
    } catch {
      // ignore
    }
    await handle.stop({ eofGraceMs: 150, termGraceMs: 800 })
  }
}
