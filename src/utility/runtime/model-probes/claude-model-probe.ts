import { tmpdir } from 'node:os'
import { resolveCliCommand, toSpawnableCommand } from '../cli-detector'
import {
  abortReasonError,
  clampProbeTimeout,
  isRecord,
  nonEmptyText,
  spawnProbeProcess,
  type ProbeChildHandle
} from './probe-process'
import type { ModelProbeOptions } from './types'

export interface ClaudeDiscoveredModel {
  id: string
  label: string
  description?: string
  effortOptions: string[]
  isDefault?: boolean
  resolvedModel?: string
  supportsFastMode?: boolean
  supportsAutoMode?: boolean
}

export const CLAUDE_MODEL_LIST_STDIN = `${JSON.stringify({
  type: 'control_request',
  request_id: 'tk-money-model-discovery',
  request: { subtype: 'list_models' }
})}\n`

export const CLAUDE_MODEL_LIST_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--settings',
  '{"disableAllHooks":true}'
] as const

export const CLAUDE_MODEL_PROBE_DEFAULT_TIMEOUT_MS = 20_000
const MAX_STDOUT_BYTES = 16 * 1024 * 1024

function withoutAnsiPrefix(line: string): string {
  // 去掉行首终端转义序列（OSC / CSI 色码）
  return line.replace(/^(?:\u001b\][^\u0007]*\u0007|\u001b\[[0-9;]*m)+/g, '')
}

function claudeCliLabel(displayName: string): string {
  return /^Claude [a-z]+ \d/i.test(displayName) ? displayName.replace(/^Claude /, '') : displayName
}

function claudeIdLabel(modelId: string): string {
  const cleaned = modelId.replace(/-\d{8}(?=$|\[)/, '')
  const bare = cleaned.replace(/^claude-/i, '').split('[')[0]
  return bare
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function aliasLabel(
  alias: string,
  preferred: string,
  listed: readonly { label: string }[]
): string {
  if (!listed.some((row) => row.label === preferred)) return preferred
  const candidate = claudeIdLabel(alias)
  if (!listed.some((row) => row.label === candidate)) return candidate
  return `${candidate} (${alias})`
}

function toListedBase(entry: unknown): Omit<
  ClaudeDiscoveredModel,
  'id' | 'isDefault' | 'resolvedModel'
> | null {
  if (!isRecord(entry)) return null
  const value = nonEmptyText(entry.value)
  if (!value || entry.disabled === true) return null
  const displayName = nonEmptyText(entry.displayName)
  const description = nonEmptyText(entry.description)
  const effortOptions =
    entry.supportsEffort === true && Array.isArray(entry.supportedEffortLevels)
      ? Array.from(
          new Set(
            entry.supportedEffortLevels
              .map((level) => nonEmptyText(level))
              .filter((level): level is string => Boolean(level))
          )
        )
      : []
  const base: Omit<ClaudeDiscoveredModel, 'id' | 'isDefault' | 'resolvedModel'> = {
    label: displayName ? claudeCliLabel(displayName) : value,
    effortOptions
  }
  if (description) base.description = description
  if (typeof entry.supportsFastMode === 'boolean') base.supportsFastMode = entry.supportsFastMode
  if (typeof entry.supportsAutoMode === 'boolean') base.supportsAutoMode = entry.supportsAutoMode
  return base
}

/**
 * 解析 Claude `-p --input-format stream-json` 的 control_response(list_models) 输出。
 * - 丢弃 disabled:true；value='default' 只用于标记哪个解析后模型是默认（不单独成重复项）；
 * - resolvedModel 优先作 id（去重），别名行在第二趟按别名 id 补入（别名标签冲突时消歧）；
 * - 找不到成功响应或空列表时返回 []（由 probe 决定是否报错回退）。
 */
export function parseClaudeModelList(stdout: string): ClaudeDiscoveredModel[] {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = withoutAnsiPrefix(rawLine.trim())
    if (!line.startsWith('{') || !line.includes('control_response')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed) || parsed.type !== 'control_response') continue
    const response = isRecord(parsed.response) ? parsed.response : null
    if (!response || response.subtype !== 'success') continue
    const inner = isRecord(response.response) ? response.response : null
    const rawModels = inner && Array.isArray(inner.models) ? inner.models : null
    if (!rawModels) continue

    const nonDefaultRows = rawModels.filter(
      (entry) => !(isRecord(entry) && entry.value === 'default')
    )
    const defaultEntry = rawModels.find(
      (entry) => isRecord(entry) && entry.value === 'default'
    )
    const defaultRuns = nonEmptyText(isRecord(defaultEntry) ? defaultEntry.resolvedModel : null)
    const listed: ClaudeDiscoveredModel[] = []

    const firstPass = [
      ...nonDefaultRows,
      ...rawModels.filter((entry) => !nonDefaultRows.includes(entry))
    ]
    for (const entry of firstPass) {
      const base = toListedBase(entry)
      if (!base) continue
      const rawValue = nonEmptyText(isRecord(entry) ? entry.value : null)
      const resolved = nonEmptyText(isRecord(entry) ? entry.resolvedModel : null)
      const id = resolved ?? rawValue
      if (!id || id === 'default' || listed.some((row) => row.id === id)) continue
      const model: ClaudeDiscoveredModel = { ...base, id }
      if (resolved) {
        model.resolvedModel = resolved
        if (resolved !== rawValue) model.label = claudeIdLabel(resolved)
      }
      if (defaultRuns !== null && id === defaultRuns) model.isDefault = true
      listed.push(model)
    }

    for (const entry of nonDefaultRows) {
      const base = toListedBase(entry)
      if (!base) continue
      const alias = nonEmptyText(isRecord(entry) ? entry.value : null)
      if (!alias || listed.some((row) => row.id === alias)) continue
      const resolved = nonEmptyText(isRecord(entry) ? entry.resolvedModel : null)
      const model: ClaudeDiscoveredModel = {
        ...base,
        id: alias,
        label: aliasLabel(alias, base.label, listed)
      }
      if (resolved) model.resolvedModel = resolved
      listed.push(model)
    }

    if (listed.length > 0) return listed
  }
  return []
}

interface ClaudeCollectResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  error?: Error
}

function collectClaudeProcess(
  handle: ProbeChildHandle,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ClaudeCollectResult> {
  return new Promise<ClaudeCollectResult>((resolve, reject) => {
    let stdout = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let onAbort: (() => void) | null = null

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }

    const finish = (result: ClaudeCollectResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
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
        fail(new Error('Claude list_models 输出超过大小上限'))
      }
    })

    timer = setTimeout(() => {
      fail(new Error(`Claude 模型列表探测超时（${timeoutMs}ms 内未完成 list_models）`))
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
      if (info.error) finish({ code: null, signal: null, stdout, error: info.error })
      else finish({ code: info.code, signal: info.signal, stdout })
    })
  })
}

/** 提取错误说明：优先 control_response error 的 message，其次 stderr 尾部 */
export function describeClaudeModelProbeFailure(result: {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  error?: Error
  stderrTail: string
}): string {
  let controlError: string | null = null
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (
        isRecord(parsed) &&
        parsed.type === 'control_response' &&
        isRecord(parsed.response) &&
        parsed.response.subtype === 'error'
      ) {
        controlError =
          nonEmptyText(parsed.response.error) ??
          nonEmptyText(parsed.response.message) ??
          'control_response subtype=error'
      }
    } catch {
      // ignore malformed lines
    }
  }
  if (result.error) return result.error.message
  if (controlError) return controlError
  const stderrLine = result.stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]
  if (result.code !== 0) {
    return `claude list_models 退出码 ${result.code ?? 'null'}${stderrLine ? `：${stderrLine.slice(0, 300)}` : ''}`
  }
  return stderrLine
    ? `claude list_models 未返回可用模型：${stderrLine.slice(0, 300)}`
    : 'claude list_models 未返回可用的 control_response.models'
}

/**
 * Claude list_models 探测（本机未装 claude，当前仅以假 CLI 夹具验证）：
 * 写一行 control_request 后关闭 stdin，等待 control_response 成功响应并回收进程。
 * 旧版 CLI 回 error 或 exit 0 但无 models 时抛错，由上层带 error 回退静态种子。
 */
export async function probeClaudeModelList(
  options: ModelProbeOptions = {}
): Promise<ClaudeDiscoveredModel[]> {
  const timeoutMs = clampProbeTimeout(
    options.timeoutMs,
    CLAUDE_MODEL_PROBE_DEFAULT_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const resolved = options.commandOverride
    ? options.commandOverride
    : await toSpawnableCommand(resolveCliCommand('cli_claude'))
  if (!resolved) {
    throw new Error('Claude Code CLI (claude) is not installed or could not be resolved')
  }

  const handle = spawnProbeProcess({
    command: resolved,
    args: [...CLAUDE_MODEL_LIST_ARGS],
    cwd: workDir
  })
  try {
    const collectPromise = collectClaudeProcess(handle, timeoutMs, options.signal)
    try {
      handle.child.stdin.write(CLAUDE_MODEL_LIST_STDIN, 'utf-8', () => {
        handle.endStdin()
      })
    } catch {
      handle.endStdin()
    }
    const collected = await collectPromise
    const models = parseClaudeModelList(collected.stdout)
    if (models.length > 0) return models
    throw new Error(describeClaudeModelProbeFailure({ ...collected, stderrTail: handle.stderrTail() }))
  } finally {
    await handle.stop({ eofGraceMs: 100, termGraceMs: 800 })
  }
}
