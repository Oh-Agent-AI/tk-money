import { spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { z } from 'zod'
import type { RuntimeProviderId } from '../../shared/contracts'
import { resolveCliCommand, toSpawnableCommand, type ResolvedCommand } from './cli-detector'
import { runDshAcp } from './dsh-acp-client'
import { createAbortError, killProcessTree } from './run-controller'

export type BrainCliRuntimeId = Exclude<RuntimeProviderId, 'local_builtin' | 'cli_mmx'>

export interface StructuredCliRequest<T> {
  runtimeId: BrainCliRuntimeId
  prompt: string
  jsonSchema: Record<string, unknown>
  zodSchema: z.ZodType<T>
  workDir: string
  addDirs?: string[]
  imagePaths?: string[]
  modelOverride?: string | null
  /** 推理强度（仅支持的 CLI 使用；null/空 = 交给 CLI 默认） */
  effort?: string | null
  timeoutMs?: number
  logPath: string
  signal?: AbortSignal
  hostToolsOnly?: boolean
  commandOverride?: ResolvedCommand
}

export interface StructuredCliResult<T> {
  data: T
  rawOutput: string
  modelUsed: string | null
  durationMs: number
}

export interface BuildCliInvocationOptions {
  runtimeId: BrainCliRuntimeId
  resolved: ResolvedCommand
  schemaFilePath: string
  schemaJsonCompact: string
  outputFilePath: string
  workDir: string
  addDirs?: string[]
  imagePaths?: string[]
  modelOverride?: string | null
  effort?: string | null
  /** 只能通过 argv 传 prompt 的 CLI（如 zcode -p）需要它 */
  prompt?: string
  hostToolsOnly?: boolean
  timeoutSec: number
}

export interface BuiltCliInvocation {
  executable: string
  args: string[]
  outputFilePath: string | null
}

export const DEFAULT_TIMEOUT_MS = 180_000
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024

// ==================== 最近一次真实调用登记（C2） ====================
//
// 「可用」只代表命令存在；这里记录每个运行时最近一次完整真实调用
// （结构化推理）的成败，探测（--version）与取消不算。渲染层通过
// RuntimeInfo.lastRealRun 把「已安装」和「实测通过/失败」分开呈现。

export interface RuntimeRealRunRecord {
  ok: boolean
  at: string
  error: string | null
}

const realRunRecords = new Map<RuntimeProviderId, RuntimeRealRunRecord>()

/** 只读快照：runtimeId → 最近一次真实调用结果；从没跑过的不在 Map 里 */
export function getRuntimeRealRuns(): ReadonlyMap<RuntimeProviderId, RuntimeRealRunRecord> {
  return new Map(realRunRecords)
}

/** 测试用：清空真实调用登记，避免用例之间互相污染 */
export function resetRuntimeRealRunsForTests(): void {
  realRunRecords.clear()
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

/** 一行式的失败摘要：挤掉换行、截断，别把整段 zod JSON 塞进徽标提示 */
function summarizeRealRunError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  return oneLine.length > 300 ? `${oneLine.slice(0, 300)}…` : oneLine
}

export function buildCliInvocation(opts: BuildCliInvocationOptions): BuiltCliInvocation {
  const addDirs = (opts.addDirs ?? []).map((d) => d.trim()).filter(Boolean)
  const imagePaths = (opts.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)
  const modelOverride = opts.modelOverride?.trim() || null
  const effort = opts.effort?.trim() || null
  const timeoutSec = Math.max(1, Math.ceil(opts.timeoutSec))

  let cliArgs: string[]
  let outputFilePath: string | null = null

  switch (opts.runtimeId) {
    case 'cli_agy':
      // 实测（2026-12-12，agy 1.5.29）：--print 是必带值的开关，会把下一个参数当成提示词，
      // 真实报错为「Error: --print took "--output-format" as its prompt, so the intended
      // prompt was left as an argument and ignored」。长提示词必须走 stdin，而 text 模式
      // 不读 stdin，所以用 --input-format stream-json：stdin 每行一个 NDJSON 用户事件
      // （{"event":"user","message":{"content":…}}，见 frameStdinPayload），输出仍是
      // stream-json 事件流，--json-schema 的结构化结果挂在 result 事件的 structured_output 上。
      cliArgs = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--json-schema',
        opts.schemaFilePath,
        '--mode',
        'plan',
        '--sandbox',
        '--print-timeout',
        `${timeoutSec}s`,
        ...addDirs.flatMap((d) => ['--add-dir', d]),
        ...(modelOverride ? ['--model', modelOverride] : [])
      ]
      break

    case 'cli_codex':
      cliArgs = [
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        ...(opts.hostToolsOnly ? [
          '--ignore-user-config', '--ignore-rules', '--ephemeral',
          '--disable', 'shell_tool', '--disable', 'unified_exec',
          '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
          '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
          '--disable', 'browser_use', '--disable', 'in_app_browser',
          '--disable', 'image_generation', '--disable', 'view_image',
          '-c', 'web_search="disabled"', '-c', 'approval_policy="never"', '-c', 'mcp_servers={}'
        ] : []),
        '-C',
        opts.workDir,
        '--output-schema',
        opts.schemaFilePath,
        '-o',
        opts.outputFilePath,
        '--json',
        ...imagePaths.flatMap((p) => ['-i', p]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        // codex 的推理强度是 config 键，不是独立 flag（对齐 Orca：-c model_reasoning_effort=...）
        ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
        '-'
      ]
      outputFilePath = opts.outputFilePath
      break

    case 'cli_claude': {
      // Spec (spec-sprint4-agent-runtime.md): disable external tools for pure
      // inference, but when local images/dirs must be read, enable a controlled
      // Read tool plus --add-dir so keyframe paths in the prompt are readable.
      const claudeDirs = new Set(addDirs)
      for (const img of imagePaths) {
        claudeDirs.add(dirname(img))
      }
      const needsFileAccess = claudeDirs.size > 0
      cliArgs = [
        '-p',
        '--output-format',
        'json',
        '--json-schema',
        opts.schemaJsonCompact,
        '--no-session-persistence',
        '--permission-mode',
        'plan',
        '--tools',
        needsFileAccess ? 'Read' : '',
        ...[...claudeDirs].flatMap((d) => ['--add-dir', d]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        // Claude Code 的推理强度是独立 flag（对齐 Orca：--effort high）
        ...(effort ? ['--effort', effort] : [])
      ]
      break
    }

    case 'cli_gemini':
      cliArgs = [
        '-o',
        'json',
        '--approval-mode',
        'default',
        ...(modelOverride ? ['-m', modelOverride] : [])
      ]
      break

    case 'cli_dsh':
      // DSH 不走 CLI 参数：它由 runStructuredCli 分支交给 ACP 客户端处理
      throw new Error('cli_dsh runs over ACP, not CLI arguments')

    case 'cli_mcode':
      // MiniMax Code 的 headless 入口：prompt 走 stdin（--input -），结构化结果写 -o 文件
      cliArgs = [
        'exec',
        '--input',
        '-',
        '--output-format',
        'json',
        '--output-schema',
        opts.schemaFilePath,
        '-o',
        opts.outputFilePath,
        '--cwd',
        opts.workDir,
        // smart = 常规自动批准 + 危险操作仍询问；不要用 off（无护栏）
        '--permission',
        'smart',
        ...imagePaths.flatMap((p) => ['--file', p]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        ...(effort ? ['--effort', effort] : [])
      ]
      outputFilePath = opts.outputFilePath
      break

    case 'cli_zcode':
      // ZCode 只有 -p 一种 headless 传 prompt 的方式；默认权限是 yolo，必须显式 plan
      cliArgs = [
        '-p',
        opts.prompt ?? '',
        '--json',
        '--mode',
        'plan',
        '--no-color',
        '--cwd',
        opts.workDir,
        ...imagePaths.flatMap((p) => ['--attach', p])
      ]
      break
  }

  return {
    executable: opts.resolved.executable,
    args: [...opts.resolved.prefixArgs, ...cliArgs],
    outputFilePath
  }
}

function safeAppendLog(logPath: string, chunk: string): void {
  try {
    appendFileSync(logPath, chunk, 'utf-8')
  } catch {
    // Ignore transient log append errors
  }
}

// cli_codex 有原生图片参数（-i）；mcode/zcode 也有（--file / --attach）。
// 其它运行时只能靠模型的读文件能力，所以把路径写进 prompt 明确要求读取。
function runtimeHandlesImagesNatively(runtimeId: BrainCliRuntimeId): boolean {
  return runtimeId === 'cli_codex' || runtimeId === 'cli_mcode' || runtimeId === 'cli_zcode'
}

function augmentPromptWithImages(
  runtimeId: BrainCliRuntimeId,
  prompt: string,
  imagePaths: string[]
): string {
  if (runtimeHandlesImagesNatively(runtimeId) || imagePaths.length === 0) {
    return prompt
  }
  const listing = imagePaths.map((p, idx) => `${idx + 1}. ${p}`).join('\n')
  return `${prompt}\n\n[IMAGE INPUTS]\nYou must visually analyze the following local image files before answering. Read each of them with your file/image reading capability:\n${listing}\n`
}

// cli_agy 的 stream-json 输入模式要求 stdin 是 NDJSON 事件流，每行一个用户事件；
// 其余 CLI 的 stdin 就是裸提示词文本。实测格式来自 agy 1.5.29 官方 headless 文档
// （antigravity.google/docs/cli/headless）与真实运行验证。
function frameStdinPayload(runtimeId: BrainCliRuntimeId, prompt: string): string {
  if (runtimeId === 'cli_agy') {
    return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
  }
  return prompt
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function extractBalancedJsonSlices(text: string): string[] {
  const slices: string[] = []
  const stack: string[] = []
  let startIdx = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }

    if (ch === '{' || ch === '[') {
      if (stack.length === 0) {
        startIdx = i
      }
      stack.push(ch === '{' ? '}' : ']')
      continue
    }

    if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop()
        if (stack.length === 0 && startIdx >= 0) {
          slices.push(text.slice(startIdx, i + 1))
          startIdx = -1
        }
      } else {
        stack.length = 0
        startIdx = -1
      }
    }
  }

  return slices
}

/** 从模型输出里提取 JSON 值；bot/turn.ts 的会话回合复用同一套约定（导出共用，行为不变） */
export class StructuredCliJsonError extends Error {}

export function extractJsonValue(rawText: string): unknown {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new StructuredCliJsonError('CLI returned empty output; expected JSON payload')
  }

  // 1. Direct JSON parse
  try {
    return JSON.parse(trimmed)
  } catch {
    // try fenced blocks and balanced slices below
  }

  // 2. Markdown ```json ... ``` fenced blocks (prefer last valid block)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi
  const fencedCandidates: string[] = []
  for (const match of trimmed.matchAll(fenceRegex)) {
    const body = match[1]?.trim()
    if (body) fencedCandidates.push(body)
  }
  for (let i = fencedCandidates.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fencedCandidates[i])
    } catch {
      // keep trying
    }
  }

  // 3. Balanced JSON object/array slices (prefer last valid slice)
  const slices = extractBalancedJsonSlices(trimmed)
  for (let i = slices.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(slices[i])
    } catch {
      // keep trying
    }
  }

  throw new StructuredCliJsonError(`Failed to extract valid JSON from CLI output: ${trimmed.slice(0, 240)}`)
}

/** 逐行解析 NDJSON 事件；导出供会话侧共用（行为不变） */
export function parseNdjsonObjects(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      const rec = asRecord(parsed)
      if (rec) events.push(rec)
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return events
}

function unwrapMaybeJson(value: unknown): unknown {
  if (typeof value === 'string') {
    return extractJsonValue(value)
  }
  return value
}

function extractTextFromContentArray(content: unknown): string | null {
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (!rec) continue
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : null
}

function findModelInEvents(events: Record<string, unknown>[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    // agy 的 stream-json 只在 --model 覆写时于 init 事件里带模型名
    const initRec = asRecord(ev.init)
    if (initRec && typeof initRec.model === 'string' && initRec.model.trim()) {
      return initRec.model.trim()
    }
    if (typeof ev.model === 'string' && ev.model.trim()) return ev.model.trim()
    if (typeof ev.modelUsed === 'string' && ev.modelUsed.trim()) return ev.modelUsed.trim()
    const msg = asRecord(ev.message)
    if (msg && typeof msg.model === 'string' && msg.model.trim()) return msg.model.trim()
    const usage = asRecord(ev.usage)
    if (usage && typeof usage.model === 'string' && usage.model.trim()) return usage.model.trim()
    const response = asRecord(ev.response)
    if (response && typeof response.model === 'string' && response.model.trim()) {
      return response.model.trim()
    }
    const modelUsage = asRecord(ev.modelUsage)
    if (modelUsage) {
      const firstKey = Object.keys(modelUsage)[0]
      if (firstKey) return firstKey
    }
  }
  return null
}

function extractRuntimePayload(opts: {
  runtimeId: BrainCliRuntimeId
  stdout: string
  outputFilePath: string | null
  modelOverride: string | null
}): { payload: unknown; rawOutput: string; modelUsed: string | null } {
  const { runtimeId, stdout, outputFilePath, modelOverride } = opts

  if (runtimeId === 'cli_codex') {
    const events = parseNdjsonObjects(stdout)
    const modelUsed = findModelInEvents(events) ?? modelOverride

    if (outputFilePath && existsSync(outputFilePath)) {
      const fileContent = readFileSync(outputFilePath, 'utf-8').trim()
      if (fileContent) {
        return {
          payload: extractJsonValue(fileContent),
          rawOutput: fileContent,
          modelUsed
        }
      }
    }

    // Fallback: inspect codex JSONL events for final agent message or raw JSON
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.structured_output !== undefined && ev.structured_output !== null) {
        return { payload: ev.structured_output, rawOutput: stdout, modelUsed }
      }
      const item = asRecord(ev.item)
      if (item && typeof item.text === 'string' && item.text.trim()) {
        try {
          return { payload: extractJsonValue(item.text), rawOutput: stdout, modelUsed }
        } catch {
          // continue scanning
        }
      }
      if (typeof ev.result === 'string' || asRecord(ev.result)) {
        try {
          return { payload: unwrapMaybeJson(ev.result), rawOutput: stdout, modelUsed }
        } catch {
          // continue scanning
        }
      }
    }

    return {
      payload: extractJsonValue(stdout),
      rawOutput: stdout,
      modelUsed
    }
  }

  if (runtimeId === 'cli_agy') {
    const events = parseNdjsonObjects(stdout)
    const modelUsed = findModelInEvents(events) ?? modelOverride

    // 实测（agy 1.5.29，--output-format stream-json）事件类型：init / step_update / result，
    // 每个事件带 event 字段（旧 fixture 用 type 字段，两者都认）。
    // 注意：输入解码或推理失败时进程仍以 exit code 0 结束，
    // 失败信息在 result 事件的 status:"ERROR" + error 字段里，必须在这里判失败。
    const nonFinalEventTypes = new Set([
      'init',
      'step_update',
      'system',
      'status',
      'progress',
      'thinking',
      'tool_use',
      'tool_result',
      'delta',
      'user'
    ])

    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      const evType =
        typeof ev.event === 'string' ? ev.event : typeof ev.type === 'string' ? ev.type : null

      if (ev.is_error === true || evType === 'error') {
        const errMsg =
          typeof ev.error === 'string' && ev.error.trim()
            ? ev.error
            : typeof ev.message === 'string' && ev.message.trim()
              ? ev.message
              : 'Antigravity CLI returned an error event'
        throw new Error(errMsg)
      }

      if (evType === 'result' || evType === 'final' || evType === 'done') {
        const resultRec = asRecord(ev.result)
        if (resultRec && typeof resultRec.status === 'string' && resultRec.status !== 'SUCCESS') {
          throw new Error(
            typeof resultRec.error === 'string' && resultRec.error.trim()
              ? resultRec.error
              : `Antigravity CLI result status=${resultRec.status}`
          )
        }

        // 实测：--json-schema 强制的结构化输出在 result.structured_output；
        // response 文本可能包含多轮拼接（如 "{"ok": true}\n{"ok":true}"），不能直接当 payload。
        const structured = ev.structured_output ?? resultRec?.structured_output
        if (structured !== undefined && structured !== null) {
          return { payload: structured, rawOutput: stdout, modelUsed }
        }

        const source: Record<string, unknown> = resultRec ?? ev
        for (const key of ['result', 'output', 'response', 'data'] as const) {
          const value = source[key]
          if (value !== undefined && value !== null) {
            try {
              return { payload: unwrapMaybeJson(value), rawOutput: stdout, modelUsed }
            } catch {
              // response 可能是带前后缀的文本，解不出 JSON 就试下一个字段
            }
          }
        }
        const contentText = extractTextFromContentArray(source.content)
        if (contentText) {
          try {
            return { payload: extractJsonValue(contentText), rawOutput: stdout, modelUsed }
          } catch {
            // continue scanning
          }
        }
        // result 事件解析不出负载（例如只有 usage）：继续向前扫其它事件
        continue
      }

      if (ev.structured_output !== undefined && ev.structured_output !== null) {
        return { payload: ev.structured_output, rawOutput: stdout, modelUsed }
      }

      // 兼容旧 fixture：type 不在已知非终态清单里的事件才按结果处理
      if (!evType || !nonFinalEventTypes.has(evType)) {
        const msg = asRecord(ev.message)
        if (msg) {
          const msgText =
            typeof msg.text === 'string' ? msg.text : extractTextFromContentArray(msg.content)
          if (msgText) {
            try {
              return { payload: extractJsonValue(msgText), rawOutput: stdout, modelUsed }
            } catch {
              // continue scanning
            }
          }
        }
        if (ev.result !== undefined && ev.result !== null) {
          try {
            return { payload: unwrapMaybeJson(ev.result), rawOutput: stdout, modelUsed }
          } catch {
            // continue
          }
        }
        if (!evType) {
          return { payload: ev, rawOutput: stdout, modelUsed }
        }
      }
    }

    return {
      payload: extractJsonValue(stdout),
      rawOutput: stdout,
      modelUsed
    }
  }

  if (runtimeId === 'cli_claude') {
    const parsed = extractJsonValue(stdout)
    const rec = asRecord(parsed)
    if (!rec) {
      return { payload: parsed, rawOutput: stdout, modelUsed: modelOverride }
    }

    if (rec.is_error === true) {
      const errMsg =
        typeof rec.result === 'string'
          ? rec.result
          : typeof rec.error === 'string'
            ? rec.error
            : 'Claude CLI returned an error result'
      throw new Error(errMsg)
    }

    const modelUsage = asRecord(rec.modelUsage)
    const modelFromUsage = modelUsage ? Object.keys(modelUsage)[0] ?? null : null
    const modelUsed =
      (typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null) ??
      modelFromUsage ??
      modelOverride

    if (rec.structured_output !== undefined && rec.structured_output !== null) {
      return { payload: rec.structured_output, rawOutput: stdout, modelUsed }
    }

    if (rec.result !== undefined && rec.result !== null) {
      return { payload: unwrapMaybeJson(rec.result), rawOutput: stdout, modelUsed }
    }

    return { payload: rec, rawOutput: stdout, modelUsed }
  }

  if (runtimeId === 'cli_mcode') {
    const modelUsed = modelOverride
    if (outputFilePath && existsSync(outputFilePath)) {
      const fileContent = readFileSync(outputFilePath, 'utf-8').trim()
      if (fileContent) {
        return { payload: extractJsonValue(fileContent), rawOutput: fileContent, modelUsed }
      }
    }
    const parsed = extractJsonValue(stdout)
    const rec = asRecord(parsed)
    if (!rec) {
      return { payload: parsed, rawOutput: stdout, modelUsed }
    }
    if (rec.is_error === true) {
      const errMsg = typeof rec.error === 'string' ? rec.error : 'MiniMax Code returned an error'
      throw new Error(errMsg)
    }
    if (rec.result !== undefined && rec.result !== null) {
      return { payload: unwrapMaybeJson(rec.result), rawOutput: stdout, modelUsed }
    }
    if (typeof rec.text === 'string' && rec.text.trim()) {
      return { payload: extractJsonValue(rec.text), rawOutput: stdout, modelUsed }
    }
    return { payload: rec, rawOutput: stdout, modelUsed }
  }

  if (runtimeId === 'cli_zcode') {
    const parsed = extractJsonValue(stdout)
    const rec = asRecord(parsed)
    if (!rec) {
      return { payload: parsed, rawOutput: stdout, modelUsed: null }
    }
    const modelUsed =
      typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null
    if (rec.is_error === true || rec.type === 'error') {
      const errMsg =
        typeof rec.error === 'string'
          ? rec.error
          : typeof rec.message === 'string'
            ? rec.message
            : 'ZCode CLI returned an error'
      throw new Error(errMsg)
    }
    for (const key of ['result', 'response', 'text', 'message'] as const) {
      const value = rec[key]
      if (value !== undefined && value !== null) {
        return {
          payload: typeof value === 'string' ? unwrapMaybeJson(value) : value,
          rawOutput: stdout,
          modelUsed
        }
      }
    }
    return { payload: rec, rawOutput: stdout, modelUsed }
  }

  // cli_gemini
  const parsed = extractJsonValue(stdout)
  const rec = asRecord(parsed)
  if (!rec) {
    return { payload: parsed, rawOutput: stdout, modelUsed: modelOverride }
  }

  if (rec.error !== undefined && rec.error !== null) {
    const errRec = asRecord(rec.error)
    const errMsg =
      typeof rec.error === 'string'
        ? rec.error
        : errRec && typeof errRec.message === 'string'
          ? errRec.message
          : JSON.stringify(rec.error)
    throw new Error(`Gemini CLI error: ${errMsg}`)
  }

  const stats = asRecord(rec.stats)
  const statsModels = stats ? asRecord(stats.models) : null
  const modelFromStats = statsModels ? Object.keys(statsModels)[0] ?? null : null
  const modelUsed =
    (typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null) ??
    modelFromStats ??
    modelOverride

  if (rec.response !== undefined && rec.response !== null) {
    return { payload: unwrapMaybeJson(rec.response), rawOutput: stdout, modelUsed }
  }

  return { payload: rec, rawOutput: stdout, modelUsed }
}

/**
 * 真实结构化调用入口：执行一次并在结束时把结果登记进 realRunRecords（C2）。
 * 成功 → ok: true；失败（非零退出、超时、spawn 错误、解析失败、schema 校验不过）→ ok: false。
 * 取消/中止不算调用结果，不覆盖上一次的记录。
 */
export async function runStructuredCli<T>(
  req: StructuredCliRequest<T>
): Promise<StructuredCliResult<T>> {
  try {
    const result = await executeStructuredCli(req)
    realRunRecords.set(req.runtimeId, {
      ok: true,
      at: new Date().toISOString(),
      error: null
    })
    return result
  } catch (err) {
    if (!isAbortError(err)) {
      realRunRecords.set(req.runtimeId, {
        ok: false,
        at: new Date().toISOString(),
        error: summarizeRealRunError(err)
      })
    }
    throw err
  }
}

async function executeStructuredCli<T>(
  req: StructuredCliRequest<T>
): Promise<StructuredCliResult<T>> {
  const startedAt = Date.now()

  if (req.signal?.aborted) {
    throw createAbortError(`CLI run for ${req.runtimeId} was aborted before start`)
  }

  if (req.hostToolsOnly && (req.runtimeId !== 'cli_codex' ||
      (req.addDirs?.length ?? 0) > 0 || (req.imagePaths?.length ?? 0) > 0)) {
    throw new Error('此 Runtime 或调用参数不支持宿主工具专用模式')
  }

  const resolved =
    req.commandOverride ?? (await toSpawnableCommand(resolveCliCommand(req.runtimeId)))
  if (!resolved) {
    throw new Error(`CLI runtime "${req.runtimeId}" is not installed or could not be resolved`)
  }

  mkdirSync(req.workDir, { recursive: true })
  mkdirSync(dirname(req.logPath), { recursive: true })

  const schemaFilePath = join(req.workDir, 'schema.json')
  const outputFilePath = join(req.workDir, 'output.json')
  const schemaJsonCompact = JSON.stringify(req.jsonSchema)

  writeFileSync(schemaFilePath, JSON.stringify(req.jsonSchema, null, 2), 'utf-8')
  if (existsSync(outputFilePath)) {
    try {
      unlinkSync(outputFilePath)
    } catch {
      // ignore stale output cleanup failure
    }
  }

  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000))

  // DSH 没有「一次 prompt 出结构化结果」的 CLI 入口：交给 ACP 会话，答案仍按同一套 Zod 校验。
  if (req.runtimeId === 'cli_dsh') {
    const dshPrompt = [
      req.prompt,
      '',
      '[OUTPUT CONTRACT]',
      '只输出一个 JSON 对象（不要 Markdown 代码块、不要解释），必须符合以下 JSON Schema：',
      schemaJsonCompact
    ].join('\n')
    try {
      const dsh = await runDshAcp({
        prompt: dshPrompt,
        workDir: req.workDir,
        modelOverride: req.modelOverride ?? null,
        effort: req.effort ?? null,
        timeoutMs,
        logPath: req.logPath,
        signal: req.signal
      })
      const payload = extractJsonValue(dsh.text)
      const validated = req.zodSchema.parse(payload)
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [done] runtime=cli_dsh transport=acp durationMs=${dsh.durationMs} chars=${dsh.text.length}\n`
      )
      return {
        data: validated,
        rawOutput: dsh.rawOutput,
        modelUsed: dsh.modelUsed,
        durationMs: dsh.durationMs
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [failed] runtime=cli_dsh transport=acp ${msg}\n`
      )
      throw err
    }
  }

  const imagePaths = (req.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)
  const effectivePrompt = augmentPromptWithImages(req.runtimeId, req.prompt, imagePaths)
  if (imagePaths.length > 0 && !runtimeHandlesImagesNatively(req.runtimeId)) {
    safeAppendLog(
      req.logPath,
      `[${new Date().toISOString()}] [image-input] runtime=${req.runtimeId} images=${imagePaths.length} passed via prompt + file tools (no native image flags)\n`
    )
  }
  const invocation = buildCliInvocation({
    runtimeId: req.runtimeId,
    resolved,
    schemaFilePath,
    schemaJsonCompact,
    outputFilePath,
    workDir: req.workDir,
    addDirs: req.addDirs,
    imagePaths: req.imagePaths,
    modelOverride: req.modelOverride ?? null,
    effort: req.effort ?? null,
    prompt: effectivePrompt,
    hostToolsOnly: req.hostToolsOnly,
    timeoutSec
  })

  safeAppendLog(
    req.logPath,
    `[${new Date().toISOString()}] [start] runtime=${req.runtimeId} exec=${invocation.executable} timeoutMs=${timeoutMs}\n`
  )

  const env: NodeJS.ProcessEnv = { ...process.env, ...(resolved.env ?? {}) }
  if (process.versions.electron && invocation.executable === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }

  const { stdout, stderr, exitCode, exitSignal } = await new Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    exitSignal: NodeJS.Signals | null
  }>((resolveRun, rejectRun) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let aborted = false
    let timedOut = false
    let settled = false
    let killFallbackTimer: NodeJS.Timeout | null = null

    const child = spawn(invocation.executable, invocation.args, {
      cwd: req.workDir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    })

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killFallbackTimer) clearTimeout(killFallbackTimer)
      req.signal?.removeEventListener('abort', onAbort)
    }

    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectRun(err)
    }

    const settleResolve = (val: {
      stdout: string
      stderr: string
      exitCode: number | null
      exitSignal: NodeJS.Signals | null
    }) => {
      if (settled) return
      settled = true
      cleanup()
      resolveRun(val)
    }

    const triggerKillWithFallback = (reasonErr: Error) => {
      if (child.pid) {
        killProcessTree(child.pid)
      } else {
        try {
          child.kill()
        } catch {
          // already exited
        }
      }
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          settleReject(reasonErr)
        }, 1_500)
        killFallbackTimer.unref()
      }
    }

    const onAbort = () => {
      if (aborted || settled) return
      aborted = true
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [cancelled] Abort signal received; terminating process tree\n`
      )
      triggerKillWithFallback(createAbortError(`CLI run for ${req.runtimeId} cancelled`))
    }

    if (req.signal) {
      if (req.signal.aborted) {
        onAbort()
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const timeoutTimer = setTimeout(() => {
      if (timedOut || aborted || settled) return
      timedOut = true
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [timeout] Exceeded ${timeoutMs}ms; terminating process tree\n`
      )
      triggerKillWithFallback(
        new Error(`CLI runtime "${req.runtimeId}" timed out after ${timeoutMs}ms`)
      )
    }, timeoutMs)
    timeoutTimer.unref()

    child.stdin.on('error', () => {
      // Child may exit before consuming full stdin
    })
    child.stdin.write(frameStdinPayload(req.runtimeId, effectivePrompt), 'utf-8')
    child.stdin.end()

    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      if (stdoutBuf.length < MAX_CAPTURE_BYTES) {
        stdoutBuf += text
      }
      safeAppendLog(req.logPath, text)
    })

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      if (stderrBuf.length < MAX_CAPTURE_BYTES) {
        stderrBuf += text
      }
      safeAppendLog(req.logPath, text)
    })

    child.on('error', (err) => {
      safeAppendLog(req.logPath, `\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
      settleReject(
        aborted ? createAbortError(`CLI run for ${req.runtimeId} cancelled`) : err
      )
    })

    child.on('close', (code, sig) => {
      if (aborted) {
        settleReject(createAbortError(`CLI run for ${req.runtimeId} cancelled`))
        return
      }
      if (timedOut) {
        settleReject(new Error(`CLI runtime "${req.runtimeId}" timed out after ${timeoutMs}ms`))
        return
      }
      settleResolve({
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode: code,
        exitSignal: sig
      })
    })
  })

  if (exitCode !== 0) {
    const detail = (stderr.trim() || stdout.trim() || `signal=${exitSignal ?? 'none'}`).slice(-800)
    safeAppendLog(
      req.logPath,
      `\n[${new Date().toISOString()}] [failed] exitCode=${exitCode ?? 'null'} signal=${exitSignal ?? 'null'}\n`
    )
    throw new Error(
      `CLI runtime "${req.runtimeId}" exited with code ${exitCode ?? 'null'}: ${detail}`
    )
  }

  let extracted: { payload: unknown; rawOutput: string; modelUsed: string | null }
  try {
    extracted = extractRuntimePayload({
      runtimeId: req.runtimeId,
      stdout,
      outputFilePath: invocation.outputFilePath,
      modelOverride: req.modelOverride?.trim() || null
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    safeAppendLog(req.logPath, `\n[${new Date().toISOString()}] [parse-error] ${msg}\n`)
    throw err
  }

  let validated: T
  try {
    validated = req.zodSchema.parse(extracted.payload)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    safeAppendLog(req.logPath, `\n[${new Date().toISOString()}] [schema-error] ${msg}\n`)
    throw err
  }

  const durationMs = Date.now() - startedAt
  safeAppendLog(
    req.logPath,
    `\n[${new Date().toISOString()}] [done] runtime=${req.runtimeId} durationMs=${durationMs}\n`
  )

  return {
    data: validated,
    rawOutput: extracted.rawOutput,
    modelUsed: extracted.modelUsed,
    durationMs
  }
}

export function readRunLogTail(logPath: string | null, maxBytes = 12_000): string {
  if (!logPath || !existsSync(logPath)) {
    return ''
  }

  try {
    const stat = statSync(logPath)
    if (!stat.isFile() || stat.size === 0) {
      return ''
    }

    const safeMaxBytes = Math.max(1, Math.floor(maxBytes))
    if (stat.size <= safeMaxBytes) {
      return readFileSync(logPath, 'utf-8')
    }

    const fd = openSync(logPath, 'r')
    try {
      const buffer = Buffer.alloc(safeMaxBytes)
      const bytesRead = readSync(fd, buffer, 0, safeMaxBytes, stat.size - safeMaxBytes)
      const slice = buffer.subarray(0, bytesRead)

      // Skip up to 3 leading UTF-8 continuation bytes so we don't emit a broken code point
      let start = 0
      while (start < slice.length && start < 3 && (slice[start] & 0xc0) === 0x80) {
        start++
      }
      return slice.subarray(start).toString('utf-8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}
