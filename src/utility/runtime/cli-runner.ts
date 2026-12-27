import { codexContractPrompt, requiresPromptSchema } from './codex-output'
import { appendOutputContractPrompt } from './output-contract'
import { codexQuotaExceededError, isCodexQuotaExceededMessage } from './codex-errors'
import {
  attachEngineFailure,
  classifyEngineFailure,
  ensureEngineFailureAttached,
  type EngineFailureKind
} from '../../shared/engine-failure'
import { codexAuthFailed, CODEX_AUTH_REQUIRED } from './codex-auth'
import { spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { z } from 'zod'
import type { RuntimeProviderId } from '../../shared/contracts'
import { resolveCliCommand, toSpawnableCommand, type ResolvedCommand } from './cli-detector'
import { runDshAcp } from './dsh-acp-client'
import { runZcodeAppServer } from '../agent-session/zcode-app-server-session'
import {
  buildZcodeProviderSpawnEnv,
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  resolveZcodeModelSelection
} from './zcode-provider-runtime'
import {
  captureProcessTreeAsync,
  createAbortError,
  killProcessTree,
  mergeProcessTreeSnapshots,
  startProcessTreeTracker,
  waitForProcessTreeExit,
  type ProcessTreeSnapshot
} from './run-controller'
import { attachLocalProcessStopEvidence, createStopTimeoutError } from '../agent-session/stop-result'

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
  codexPromptSchema?: boolean
  codexOmitRemovedFlag?: boolean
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
export const STRUCTURED_CLI_RAW_OUTPUT_LIMIT = 12_000

/**
 * Strengthened host-tool isolation flags for Codex. Feature names are checked
 * against the actual CLI (`features list`/`debug prompt-input`); a version that
 * does not recognize a flag fails the preflight probe closed.
 */
export const CODEX_HOST_TOOLS_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'unified_exec_tty',
  'apps',
  'plugins',
  'hooks',
  'multi_agent',
  'multi_agent_v2',
  'browser_use',
  'in_app_browser',
  'image_generation',
  'view_image',
  'computer_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'code_mode_host',
  'code_mode_host_output_truncation',
  'code_mode_interrupt',
  'incremental_tools',
  'incremental_tools_legacy',
  'incremental_tools_legacy_gcp',
  'tool_suggest',
  'skill_catalog_deltas',
  'js_repl',
  'js_repl_tools_only'
] as const

export const CODEX_HOST_TOOL_CONFIG_ARGS = [
  '-c', 'web_search="disabled"',
  '-c', 'approval_policy="never"',
  '-c', 'mcp_servers={}'
] as const

// Codex 0.180 移除旧 GCP 开关。只有隔离探测明确拒绝该开关且复测通过，才采用兼容参数。
function codexFeatureArgs(omitRemovedFlag = false): string[] {
  return CODEX_HOST_TOOLS_DISABLED_FEATURES
    .filter(feature => !omitRemovedFlag || feature !== 'incremental_tools_legacy_gcp')
    .flatMap(feature => ['--disable', feature])
}

function codexHostExecArgs(omitRemovedFlag = false) {
  return [
    '--ignore-user-config',
    '--ignore-rules',
    '--ephemeral',
    ...codexFeatureArgs(omitRemovedFlag),
    ...CODEX_HOST_TOOL_CONFIG_ARGS
  ] as const
}

export const CODEX_HOST_TOOL_EXEC_ARGS = codexHostExecArgs()

export const CODEX_HOST_TOOL_PROBE_ARGS = [
  ...codexFeatureArgs(),
  ...CODEX_HOST_TOOL_CONFIG_ARGS
] as const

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
        '--settings',
        '{"permissions":{"deny":["command(*)"]}}',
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
        ...(opts.hostToolsOnly ? codexHostExecArgs(opts.codexOmitRemovedFlag) : []),
        '-C',
        opts.workDir,
        ...(opts.codexPromptSchema ? [] : ['--output-schema', opts.schemaFilePath]),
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
      throw new StructuredCliNotStartedError('cli_dsh runs over ACP, not CLI arguments')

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

    case 'cli_kimi':
      throw new StructuredCliNotStartedError('cli_kimi runs over ACP, not CLI arguments')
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

/** 未触达模型的失败：宿主前置检查，或 CLI 明确在模型调用前拒绝。 */
export class StructuredCliNotStartedError extends Error {}

function attachCliRunnerFailure<E>(
  error: E,
  runtimeId: string,
  fallback?: { kind: EngineFailureKind; retryable: boolean }
): E {
  const classified = classifyEngineFailure({ runtime: runtimeId, error, source: 'cli_runner' })
  const failure =
    fallback && classified.kind === 'unknown'
      ? { ...classified, kind: fallback.kind, retryable: fallback.retryable }
      : classified
  return attachEngineFailure(error, failure)
}

export interface StructuredCliErrorDiagnostics {
  rawOutput: string
  rawOutputTruncated: boolean
  issues: unknown[]
}

/**
 * Attach bounded raw output and structured issues directly to the original
 * error object (normally a ZodError or StructuredCliJsonError). Planner reads
 * error.rawOutput / error.issues without depending on a wrapper class.
 */
export function attachStructuredCliDiagnostics<T extends Error>(
  error: T,
  rawOutput: string,
  issues?: unknown
): T & StructuredCliErrorDiagnostics {
  const truncated = rawOutput.length > STRUCTURED_CLI_RAW_OUTPUT_LIMIT
  const bounded = truncated ? rawOutput.slice(0, STRUCTURED_CLI_RAW_OUTPUT_LIMIT) : rawOutput
  try {
    Object.defineProperty(error, 'rawOutput', {
      value: bounded,
      writable: true,
      configurable: true,
      enumerable: true
    })
    Object.defineProperty(error, 'rawOutputTruncated', {
      value: truncated,
      writable: true,
      configurable: true,
      enumerable: true
    })
    const existingIssues = (error as { issues?: unknown }).issues
    const nextIssues = issues !== undefined
      ? issues
      : Array.isArray(existingIssues)
        ? existingIssues
        : [{
            code: 'invalid_json',
            path: [],
            message: error.message
          }]
    Object.defineProperty(error, 'issues', {
      value: nextIssues,
      writable: true,
      configurable: true,
      enumerable: true
    })
  } catch {
    // Error objects from other realms may be non-extensible; preserve the original error.
  }
  return error as T & StructuredCliErrorDiagnostics
}

export class WorkspaceToolIsolationError extends Error {
  readonly code: string
  readonly toolNames: string[]

  constructor(code: string, message: string, toolNames: string[] = []) {
    super(message)
    this.name = 'WorkspaceToolIsolationError'
    this.code = code
    this.toolNames = toolNames
  }
}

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

function collectCodexToolNames(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCodexToolNames(item, names)
    return
  }
  if (!value || typeof value !== 'object') return
  const rec = value as Record<string, unknown>
  if (typeof rec.type === 'string' && typeof rec.name === 'string') {
    const benign = new Set(['message', 'input_text', 'output_text', 'text', 'refusal'])
    if (!benign.has(rec.type)) names.add(`${rec.type}:${rec.name}`)
  }
  for (const child of Object.values(rec)) collectCodexToolNames(child, names)
}

/**
 * Real capability probe: ask the resolved Codex binary to render the actual
 * model-visible prompt input under the same isolation flags, with an empty
 * CODEX_HOME to avoid user config. Any model-visible tool definition fails
 * closed; argv-only assertions are not treated as evidence of isolation.
 */
export async function probeCodexWorkspaceToolIsolation(options: {
  resolved: ResolvedCommand
  workDir: string
  timeoutMs?: number
}): Promise<{ tools: string[]; rawOutput: string; omitRemovedFlag?: boolean }> {
  try {
    return await runIsolationProbe(options, false)
  } catch (error) {
    if (!(error instanceof WorkspaceToolIsolationError) ||
        !/Error: Unknown feature flag: incremental_tools_legacy_gcp\s*$/.test(error.message)) throw error
    return { ...await runIsolationProbe(options, true), omitRemovedFlag: true }
  }
}

async function runIsolationProbe(
  options: { resolved: ResolvedCommand; workDir: string; timeoutMs?: number },
  omitRemovedFlag: boolean
): Promise<{ tools: string[]; rawOutput: string }> {
  mkdirSync(options.workDir, { recursive: true })
  const hostDir = join(options.workDir, '.host')
  mkdirSync(hostDir, { recursive: true, mode: 0o700 })
  const probeHome = join(hostDir, 'codex-probe-home')
  mkdirSync(probeHome, { recursive: true, mode: 0o700 })
  const args = [
    ...(options.resolved.prefixArgs ?? []),
    'debug',
    'prompt-input',
    ...codexFeatureArgs(omitRemovedFlag),
    ...CODEX_HOST_TOOL_CONFIG_ARGS,
    'workspace tool isolation probe'
  ]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.resolved.env ?? {}),
    CODEX_HOME: probeHome
  }
  if (process.versions.electron && options.resolved.executable === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 15_000, 30_000))
  return new Promise((resolveProbe, rejectProbe) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const child = spawn(options.resolved.executable, args, {
      cwd: options.workDir,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    })
    const cleanup = () => clearTimeout(timer)
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectProbe(error)
    }
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) killProcessTree(child.pid)
      else {
        try {
          child.kill()
        } catch {
          // already exited
        }
      }
      fail(new WorkspaceToolIsolationError(
        'WORKSPACE_TOOL_ISOLATION_UNVERIFIED',
        `Codex 工具隔离探测超时（${timeoutMs}ms）；请升级/修复 Codex 或改用推理模式`
      ))
    }, timeoutMs)
    timer.unref()
    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString()
    })
    child.on('error', (error) => fail(new WorkspaceToolIsolationError(
      'WORKSPACE_TOOL_ISOLATION_UNVERIFIED',
      `无法执行 Codex 工具隔离探测：${error.message}`
    )))
    child.on('close', (code) => {
      if (settled) return
      if (timedOut) return
      if (code !== 0) {
        fail(new WorkspaceToolIsolationError(
          'WORKSPACE_TOOL_ISOLATION_UNVERIFIED',
          `Codex 工具隔离探测失败（exit=${code ?? 'null'}）：${(stderr || stdout).trim().slice(-600)}`
        ))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(stdout)
      } catch {
        const first = stdout.indexOf('[')
        const last = stdout.lastIndexOf(']')
        if (first >= 0 && last > first) {
          try {
            parsed = JSON.parse(stdout.slice(first, last + 1))
          } catch {
            parsed = undefined
          }
        }
      }
      if (parsed === undefined) {
        fail(new WorkspaceToolIsolationError(
          'WORKSPACE_TOOL_ISOLATION_UNVERIFIED',
          'Codex 工具隔离探测未返回可解析的 prompt-input 工具清单'
        ))
        return
      }
      const names = new Set<string>()
      collectCodexToolNames(parsed, names)
      settled = true
      cleanup()
      resolveProbe({ tools: [...names].sort(), rawOutput: stdout })
    })
  })
}

/**
 * Planning/confirmation friendly wrapper around the real prompt-input probe.
 * No model call or auth is needed; any unsupported flag, missing CLI, probe
 * failure, or remaining model-visible tool returns ok:false with remediation.
 */
export async function checkCodexWorkspaceIsolation(options: {
  commandOverride?: ResolvedCommand
  workDir?: string
  timeoutMs?: number
} = {}): Promise<{ ok: boolean; tools: string[]; reason: string | null }> {
  let resolved = options.commandOverride
  if (!resolved) {
    const raw = resolveCliCommand('cli_codex')
    if (!raw) {
      return { ok: false, tools: [], reason: '未检测到 Codex CLI；请安装/修复 Codex，或改用推理模式。' }
    }
    resolved = (await toSpawnableCommand(raw)) ?? undefined
    if (!resolved) {
      return { ok: false, tools: [], reason: '无法解析 Codex CLI 可执行文件；请检查安装或改用推理模式。' }
    }
  }
  let workDir = options.workDir
  let temporary = false
  if (!workDir) {
    workDir = mkdtempSync(join(tmpdir(), 'tk-money-codex-isolation-'))
    temporary = true
  }
  try {
    const probe = await probeCodexWorkspaceToolIsolation({
      resolved,
      workDir,
      timeoutMs: options.timeoutMs
    })
    if (probe.tools.length > 0) {
      return {
        ok: false,
        tools: probe.tools,
        reason: `Codex 仍暴露未授权的原生工具：${probe.tools.join('、')}。请升级 Codex、移除自定义工具/配置，或改用推理模式。`
      }
    }
    return { ok: true, tools: [], reason: null }
  } catch (error) {
    return {
      ok: false,
      tools: [],
      reason: `${error instanceof Error ? error.message : String(error)}。请升级/修复 Codex，或改用推理模式。`
    }
  } finally {
    if (temporary) {
      try {
        rmSync(workDir, { recursive: true, force: true })
      } catch {
        // Temporary probe dir cleanup is best effort.
      }
    }
  }
}

const CODEX_BENIGN_ITEM_TYPES = new Set([
  'agent_message',
  'reasoning',
  'todo_list',
  'error',
  'plan'
])

function codexUnauthorizedToolEvent(ev: Record<string, unknown>): string | null {
  const eventType = typeof ev.type === 'string' ? ev.type : ''
  if (eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') {
    const item = asRecord(ev.item)
    const itemType = item && typeof item.type === 'string' ? item.type : 'unknown'
    if (CODEX_BENIGN_ITEM_TYPES.has(itemType)) return null
    const name = item && typeof item.name === 'string' ? item.name : item && typeof item.tool_name === 'string' ? item.tool_name : ''
    return name ? `${itemType}:${name}` : itemType
  }
  if (eventType === 'response_item') {
    const payload = asRecord(ev.payload)
    const payloadType = payload && typeof payload.type === 'string' ? payload.type : 'unknown'
    if (CODEX_BENIGN_ITEM_TYPES.has(payloadType) || payloadType === 'message') return null
    const name = payload && typeof payload.name === 'string' ? payload.name : ''
    return name ? `${payloadType}:${name}` : payloadType
  }
  if (eventType === 'function_call' || eventType === 'custom_tool_call' ||
      eventType === 'local_shell_call' || eventType === 'tool_call' ||
      eventType === 'tool_result' || eventType === 'command_execution' ||
      eventType === 'mcp_tool_call' || eventType === 'web_search' ||
      eventType === 'computer_use' || eventType === 'browser_use' ||
      eventType === 'file_change') {
    return eventType
  }
  return null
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
    ensureEngineFailureAttached(err, { runtime: req.runtimeId, source: 'cli_runner' })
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
    attachLocalProcessStopEvidence(req.signal, {
      started: false,
      processExited: true,
      detail: '旧 CLI 在启动子进程前已收到取消请求'
    })
    throw attachCliRunnerFailure(createAbortError(`CLI run for ${req.runtimeId} was aborted before start`), req.runtimeId)
  }

  if (req.hostToolsOnly && (req.runtimeId !== 'cli_codex' ||
      (req.addDirs?.length ?? 0) > 0 || (req.imagePaths?.length ?? 0) > 0)) {
    throw new Error('此 Runtime 或调用参数不支持宿主工具专用模式')
  }

  const resolved =
    req.commandOverride ?? (await toSpawnableCommand(resolveCliCommand(req.runtimeId)))
  if (!resolved) {
    throw attachCliRunnerFailure(
      new StructuredCliNotStartedError(`CLI runtime "${req.runtimeId}" is not installed or could not be resolved`),
      req.runtimeId
    )
  }

  mkdirSync(req.workDir, { recursive: true })
  mkdirSync(dirname(req.logPath), { recursive: true })

  let codexOmitRemovedFlag = false
  if (req.runtimeId === 'cli_codex' && req.hostToolsOnly) {
    // Capability probe runs BEFORE any user prompt reaches the model. The
    // probe renders Codex's actual model-visible tools under the same feature
    // flags in an isolated CODEX_HOME; any remaining native tool fails closed.
    const probe = await probeCodexWorkspaceToolIsolation({
      resolved,
      workDir: req.workDir,
      timeoutMs: 15_000
    })
    codexOmitRemovedFlag = probe.omitRemovedFlag === true
    if (probe.tools.length > 0) {
      throw new WorkspaceToolIsolationError(
        'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE',
        `Codex 仍暴露未授权的原生工具：${probe.tools.join('、')}。已阻断本次工作区运行；请升级 Codex、移除自定义工具/配置，或改用推理模式。`,
        probe.tools
      )
    }
  }

  // Host-owned files never share the delivery-key namespace.
  const hostDir = join(req.workDir, '.host')
  mkdirSync(hostDir, { recursive: true, mode: 0o700 })
  const schemaFilePath = join(hostDir, 'schema.json')
  const outputFilePath = join(hostDir, 'output.json')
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

  // DSH / Kimi Code 没有「一次 prompt 出结构化结果」的 CLI 入口：交给 ACP 会话，答案仍按同一套 Zod 校验。
  if (req.runtimeId === 'cli_dsh' || req.runtimeId === 'cli_kimi') {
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
        runtimeId: req.runtimeId,
        modelOverride: req.modelOverride ?? null,
        effort: req.effort ?? null,
        timeoutMs,
        logPath: req.logPath,
        signal: req.signal
      })
      let validated: T
      try {
        const payload = extractJsonValue(dsh.text)
        validated = req.zodSchema.parse(payload)
      } catch (err) {
        if (err instanceof Error) {
          attachStructuredCliDiagnostics(err, dsh.rawOutput || dsh.text)
        }
        throw err
      }
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [done] runtime=${req.runtimeId} transport=acp durationMs=${dsh.durationMs} chars=${dsh.text.length}\n`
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
        `\n[${new Date().toISOString()}] [failed] runtime=${req.runtimeId} transport=acp ${msg}\n`
      )
      throw err
    }
  }

  if (req.runtimeId === 'cli_zcode' && process.env.ADE_ZCODE_TRANSPORT !== 'cli') {
    const zcodePrompt = [
      augmentPromptWithImages(req.runtimeId, req.prompt, (req.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)),
      '',
      '[OUTPUT CONTRACT]',
      '只输出一个 JSON 对象（不要 Markdown 代码块、不要解释），必须符合以下 JSON Schema：',
      schemaJsonCompact
    ].join('\n')
    try {
      const zcode = await runZcodeAppServer({
        prompt: zcodePrompt,
        workDir: req.workDir,
        logPath: req.logPath,
        timeoutMs,
        signal: req.signal,
        commandOverride: resolved,
        modelSelection: resolveZcodeModelSelection(
          DEFAULT_CLI_ZCODE_MODEL_SELECTION,
          req.modelOverride,
          req.effort
        )
      })
      let validated: T
      try {
        validated = req.zodSchema.parse(extractJsonValue(zcode.text))
      } catch (err) {
        if (err instanceof Error) {
          attachStructuredCliDiagnostics(err, zcode.rawOutput)
        }
        throw err
      }
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [done] runtime=cli_zcode transport=app-server durationMs=${zcode.durationMs} chars=${zcode.text.length}\n`
      )
      return {
        data: validated,
        rawOutput: zcode.rawOutput,
        modelUsed: zcode.modelUsed,
        durationMs: zcode.durationMs
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [failed] runtime=cli_zcode transport=app-server ${msg}\n`
      )
      if (
        msg.includes('Select a model') ||
        msg.includes('Provider Registry') ||
        msg.includes('没有可用模型')
      ) {
        throw new StructuredCliNotStartedError(
          `${msg}\n请先在终端运行 zcode login bigmodel 完成一次独立 CLI 登录，或在成员资料中改用其他已配置引擎。`
        )
      }
      throw err
    }
  }

  const imagePaths = (req.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)
  const codexPromptSchema = req.runtimeId === 'cli_codex' && requiresPromptSchema(req.jsonSchema)
  const cliPromptOnlySchema = req.runtimeId === 'cli_zcode' || req.runtimeId === 'cli_gemini'
  const text = augmentPromptWithImages(req.runtimeId, req.prompt, imagePaths)
  const effectivePrompt = codexPromptSchema
    ? codexContractPrompt(text, req.jsonSchema)
    : cliPromptOnlySchema
      ? appendOutputContractPrompt(text, req.jsonSchema)
      : text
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
    codexPromptSchema,
    codexOmitRemovedFlag,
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

  const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...(resolved.env ?? {}) }
  const zcodeProviderEnv = req.runtimeId === 'cli_zcode'
    ? buildZcodeProviderSpawnEnv(
        dirname(req.logPath),
        resolveZcodeModelSelection(DEFAULT_CLI_ZCODE_MODEL_SELECTION, req.modelOverride, req.effort),
        baseEnv
      )
    : null
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...(zcodeProviderEnv?.env ?? {}) }
  if (process.versions.electron && invocation.executable === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  if (req.signal?.aborted) {
    attachLocalProcessStopEvidence(req.signal, {
      started: false,
      processExited: true,
      detail: '旧 CLI 在启动子进程前已收到取消请求'
    })
    throw attachCliRunnerFailure(createAbortError(`CLI run for ${req.runtimeId} was aborted before start`), req.runtimeId)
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
    let treeSnapshot: ProcessTreeSnapshot | null = null
    let postKillCapture: Promise<ProcessTreeSnapshot> | null = null
    let violationError: Error | null = null
    let codexEventLineBuffer = ''
    const monitorCodexTools = req.runtimeId === 'cli_codex' && req.hostToolsOnly === true

    const child = spawn(invocation.executable, invocation.args, {
      cwd: req.workDir,
      shell: false,
      windowsHide: true,
      // POSIX 让 CLI 子进程自成一个进程组（detached 即 setsid，组长 PID = child.pid）：
      // 停止时向整组发信号一发覆盖全部后代，后代再 spawn 的孙进程默认继承同一组。
      // Windows 不需要这一层（taskkill /T 按父子关系整树展开），保持原语义不动。
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    })
    attachLocalProcessStopEvidence(req.signal, {
      started: true,
      processExited: false,
      detail: '旧 CLI 子进程已启动，尚未确认退出'
    })
    // spawn 后就在后台持续拍进程树快照（非阻塞）；同步触发终止时直接复用最近快照，不再同步枚举
    const treeTracker = child.pid ? startProcessTreeTracker(child.pid) : null

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killFallbackTimer) clearTimeout(killFallbackTimer)
      treeTracker?.stop()
      req.signal?.removeEventListener('abort', onAbort)
    }

    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectRun(attachCliRunnerFailure(err, req.runtimeId))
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

    const attachKillEvidence = async (waitMs: number, timeoutDetail: boolean): Promise<boolean> => {
      // 终止后补拍一张快照（非阻塞），与终止前的最近快照合并去重后再确认整棵树退出；
      // 补拍在自身超时内没完成时合并不出完整快照，按「无法确认」处理（fail-closed）
      const recapture = postKillCapture ? await postKillCapture : null
      const snapshot = mergeProcessTreeSnapshots(treeSnapshot, recapture)
      const treeExited = snapshot ? await waitForProcessTreeExit(snapshot, waitMs) : false
      attachLocalProcessStopEvidence(req.signal, {
        started: true,
        processExited: treeExited,
        ...(treeExited ? {} : { timedOut: true }),
        detail: treeExited
          ? '旧 CLI 子进程及后代进程树已确认退出'
          : timeoutDetail
            ? '终止进程树后仍未确认整棵进程树退出（含后代进程）'
            : '子进程已关闭但仍有后代进程存活或无法确认进程树退出'
      })
      return treeExited
    }

    const triggerKillWithFallback = (reasonErr: Error) => {
      if (child.pid) {
        // 终止立即执行，不等快照：先用后台已拍好的最近快照（还没有就只留根 PID 占位，fail-closed）
        if (!treeSnapshot) {
          treeSnapshot = treeTracker?.snapshot() ?? {
            rootPid: child.pid,
            pids: [child.pid],
            complete: false
          }
        }
        treeTracker?.stop()
        // 终止名单并入确认集合：终止前刚按进程表枚举过的成员（含换组后代）必须逐个确认退出；
        // 否则后台快照没赶上后代出生、补拍又因 POSIX reparent 找不到孤儿时，会漏掉真实存在过的后代
        const signaled = killProcessTree(child.pid)
        if (signaled.length > 0) {
          treeSnapshot = mergeProcessTreeSnapshots(treeSnapshot, {
            rootPid: child.pid,
            pids: signaled,
            complete: false
          })
        }
        // 杀完再补拍一张：Windows 上父进程退出后后代的 ParentProcessId 仍指向原父 PID，按根向下仍能找全；
        // POSIX 上后代被 reparent 后父链断了，靠快照里的 pgid 并集兜住仍在原组的孤儿
        postKillCapture ??= captureProcessTreeAsync(child.pid)
      } else {
        try {
          child.kill()
        } catch {
          // already exited
        }
      }
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          void (async () => {
            await attachKillEvidence(500, true)
            settleReject(reasonErr)
          })()
        }, 2_500)
        killFallbackTimer.unref()
      }
    }

    const inspectCodexEventLine = (rawLine: string) => {
      if (!monitorCodexTools || violationError) return
      const line = rawLine.trim()
      if (!line.startsWith('{')) return
      let event: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        event = asRecord(parsed) ?? {}
      } catch {
        return
      }
      if (Object.keys(event).length === 0) return
      const unauthorized = codexUnauthorizedToolEvent(event)
      if (!unauthorized) return
      violationError = new WorkspaceToolIsolationError(
        'WORKSPACE_NATIVE_TOOL_BLOCKED',
        `检测到未授权的 Codex 原生工具事件：${unauthorized}。已终止本次运行，不登记任何产物。`,
        [unauthorized]
      )
      safeAppendLog(
        req.logPath,
        `\n[${new Date().toISOString()}] [tool-isolation-blocked] ${unauthorized}\n`
      )
      triggerKillWithFallback(violationError)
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
        createStopTimeoutError(`CLI runtime "${req.runtimeId}" timed out after ${timeoutMs}ms`)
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
      if (monitorCodexTools && !violationError) {
        codexEventLineBuffer += text
        let newline = codexEventLineBuffer.indexOf('\n')
        while (newline >= 0 && !violationError) {
          const line = codexEventLineBuffer.slice(0, newline)
          codexEventLineBuffer = codexEventLineBuffer.slice(newline + 1)
          inspectCodexEventLine(line)
          newline = codexEventLineBuffer.indexOf('\n')
        }
      }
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
      attachLocalProcessStopEvidence(req.signal, {
        started: false,
        processExited: true,
        detail: '旧 CLI 子进程启动失败（没有残留进程）'
      })
      settleReject(
        aborted ? createAbortError(`CLI run for ${req.runtimeId} cancelled`) : err
      )
    })

    child.on('close', (code, sig) => {
      if (monitorCodexTools && !violationError && codexEventLineBuffer.trim()) {
        inspectCodexEventLine(codexEventLineBuffer)
        codexEventLineBuffer = ''
      }
      if (aborted || timedOut || violationError) {
        const reasonErr = aborted
          ? createAbortError(`CLI run for ${req.runtimeId} cancelled`)
          : violationError ??
            createStopTimeoutError(`CLI runtime "${req.runtimeId}" timed out after ${timeoutMs}ms`)
        void (async () => {
          await attachKillEvidence(2_000, Boolean(timedOut || violationError))
          settleReject(reasonErr)
        })()
        return
      }
      // 正常 close 只代表直属子进程已关闭，不直接宣称整棵进程树已退出。
      attachLocalProcessStopEvidence(req.signal, {
        started: true,
        processExited: false,
        detail: `旧 CLI 子进程已关闭（code=${code ?? 'null'} signal=${sig ?? 'null'}），尚未核实整棵进程树退出`
      })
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
    if (req.runtimeId === 'cli_codex' && codexAuthFailed(stdout, stderr)) {
      throw attachCliRunnerFailure(new Error(CODEX_AUTH_REQUIRED), req.runtimeId)
    }
    if (req.runtimeId === 'cli_codex') {
      const failed = parseNdjsonObjects(stdout).find(event => event.type === 'turn.failed')
      const message = (failed?.error as { message?: unknown } | undefined)?.message
      if (typeof message === 'string' && isCodexQuotaExceededMessage(message)) {
        throw codexQuotaExceededError(message, { source: 'cli_runner' })
      }
    }
    const baseMessage = `CLI runtime "${req.runtimeId}" exited with code ${exitCode ?? 'null'}: ${detail}`
    if (req.runtimeId === 'cli_zcode' && detail.includes('Select a model before sending a message')) {
      throw attachCliRunnerFailure(
        new StructuredCliNotStartedError(
          `${baseMessage}\n请先在终端运行 zcode login bigmodel 完成一次独立 CLI 登录，或在成员资料中改用其他已配置引擎。`
        ),
        req.runtimeId,
        { kind: 'model_unavailable', retryable: true }
      )
    }
    if (
      req.runtimeId === 'cli_zcode' &&
      (detail.includes('无法定位 CLI ZCode Built-in Provider Config') ||
        detail.includes('ZCode Built-in 与 Personal Provider Config 路径必须同时提供'))
    ) {
      throw attachCliRunnerFailure(new StructuredCliNotStartedError(baseMessage), req.runtimeId)
    }
    throw attachCliRunnerFailure(new Error(baseMessage), req.runtimeId, {
      kind: 'agent_execution_failed',
      retryable: true
    })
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
    if (err instanceof Error && err instanceof StructuredCliJsonError) {
      let rawForError = stdout
      if (invocation.outputFilePath && existsSync(invocation.outputFilePath)) {
        try {
          const fileContent = readFileSync(invocation.outputFilePath, 'utf-8').trim()
          if (fileContent) rawForError = fileContent
        } catch {
          // fall back to stdout
        }
      }
      attachStructuredCliDiagnostics(err, rawForError, [{
        code: 'invalid_json',
        path: [],
        message: msg
      }])
    }
    throw attachCliRunnerFailure(err, req.runtimeId, { kind: 'schema_incompatible', retryable: true })
  }

  let validated: T
  try {
    validated = req.zodSchema.parse(extracted.payload)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    safeAppendLog(req.logPath, `\n[${new Date().toISOString()}] [schema-error] ${msg}\n`)
    if (err instanceof Error) {
      const existingIssues = (err as { issues?: unknown }).issues
      attachStructuredCliDiagnostics(
        err,
        extracted.rawOutput,
        Array.isArray(existingIssues)
          ? existingIssues
          : [{ code: 'invalid_schema', path: [], message: msg }]
      )
    }
    throw attachCliRunnerFailure(err, req.runtimeId, { kind: 'schema_incompatible', retryable: true })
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
