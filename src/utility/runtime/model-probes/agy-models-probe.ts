import { tmpdir } from 'node:os'
import { resolveCliCommand, toSpawnableCommand } from '../cli-detector'
import {
  abortReasonError,
  clampProbeTimeout,
  spawnProbeProcess,
  type ProbeChildHandle
} from './probe-process'
import type { ModelProbeOptions } from './types'

export interface AgyCliModel {
  id: string
  label: string
}

export const AGY_MODELS_CLI_DEFAULT_TIMEOUT_MS = 15_000
const MAX_STDOUT_BYTES = 8 * 1024 * 1024

/**
 * `agy models` 输出纯解析。
 * 本机 agy 1.6.4 实测：stderr 打 `Fetching available models...`，stdout 每行 `<modelId>\t<显示名>`。
 * 兼容 Orca parseAntigravityModels：旧版本只有 `Display (Low|Medium|High|Thinking)` 单列时也接受。
 */
export function parseAgyModelsOutput(stdout: string): AgyCliModel[] {
  const out: AgyCliModel[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line === 'Fetching available models...') continue
    const separator = line.indexOf('\t')
    const id = (separator === -1 ? line : line.slice(0, separator)).trim()
    const label = separator === -1 ? id : line.slice(separator + 1).trim()
    if (
      !id ||
      !label ||
      (separator === -1 && !/^.+ \((?:low|medium|high|thinking)\)$/i.test(id)) ||
      (separator !== -1 && (/\s/.test(id) || /^(?:id|model)$/i.test(id)))
    ) {
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, label })
  }
  return out
}

function runAgyModelsProcess(
  handle: ProbeChildHandle,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ code: number | null; stdout: string }> {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    let stdout = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let onAbort: (() => void) | null = null

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }

    const finish = (value: { code: number | null; stdout: string }): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    handle.onLine((line) => {
      stdout += `${line}\n`
      if (stdout.length > MAX_STDOUT_BYTES) {
        fail(new Error('agy models 输出超过大小上限'))
      }
    })
    timer = setTimeout(() => {
      fail(new Error(`agy models 探测超时（${timeoutMs}ms 内未退出）`))
    }, timeoutMs)
    timer.unref()

    if (signal) {
      if (signal.aborted) {
        fail(abortReasonError(signal.reason))
        return
      }
      onAbort = () => fail(abortReasonError(signal.reason))
      signal.addEventListener('abort', onAbort, { once: true })
    }

    handle.exitPromise.then((info) => {
      if (info.error) fail(info.error)
      else finish({ code: info.code, stdout })
    })
  })
}

/**
 * `agy models` CLI 模型目录探测（本机 agy 1.6.4 实测可用）。
 * 非零退出或空列表抛错；超时/结束后在 finally 中回收整个子进程树。
 */
export async function probeAgyModelsCli(
  options: ModelProbeOptions = {}
): Promise<AgyCliModel[]> {
  const timeoutMs = clampProbeTimeout(
    options.timeoutMs,
    AGY_MODELS_CLI_DEFAULT_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const resolved = options.commandOverride
    ? options.commandOverride
    : await toSpawnableCommand(resolveCliCommand('cli_agy'))
  if (!resolved) {
    throw new Error('Antigravity CLI (agy) is not installed or could not be resolved')
  }

  const handle = spawnProbeProcess({
    command: resolved,
    args: ['models'],
    cwd: workDir
  })
  try {
    const collected = await runAgyModelsProcess(handle, timeoutMs, options.signal)
    if (collected.code !== 0) {
      const stderrLine = handle
        .stderrTail()
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-1)[0]
      throw new Error(
        `agy models 退出码 ${collected.code ?? 'null'}${stderrLine ? `：${stderrLine.slice(0, 300)}` : ''}`
      )
    }
    const models = parseAgyModelsOutput(collected.stdout)
    if (models.length === 0) {
      throw new Error('agy models 未返回可解析的模型列表')
    }
    return models
  } finally {
    await handle.stop({ eofGraceMs: 0, termGraceMs: 500 })
  }
}
