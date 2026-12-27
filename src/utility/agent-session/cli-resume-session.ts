import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveCliCommand, toSpawnableCommand } from '../runtime/cli-detector'
import {
  buildZcodeProviderSpawnEnv,
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  type ZcodeModelSelection,
  type ZcodeProviderSpawnEnv
} from '../runtime/zcode-provider-runtime'
import type { DshSessionEvent } from '../runtime/dsh-acp-client'
import {
  captureProcessTreeAsync,
  killProcessTree,
  mergeProcessTreeSnapshots,
  startProcessTreeTracker,
  waitForProcessTreeExit,
  type ProcessTreeSnapshot,
  type ProcessTreeTracker
} from '../runtime/run-controller'
import {
  createAgentDriverCapabilitySnapshot,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import type { AgentPromptOptions, AgentSessionHandle, SessionPersistenceMode } from './session-handle'
import { createStopTimeoutError, type AgentStopResult } from './stop-result'

/**
 * Legacy（不在生产路径实例化）：按消息一进程的 resume 型会话适配器。
 * 生产 `cli_zcode` 由常驻 `ZCodeAppServerSession`（`zcode app-server`）承载；
 * 本类保留仅为其独立单测与共享 `CliResumeSessionOptions` 类型来源。
 *
 * 原 resume 语义：没有常驻进程，每条消息 spawn 一次 CLI，
 * 用 CLI 自己的会话机制延续上下文：
 * - zcode：`zcode -p <text> --json --resume <sess_...>`（实测 0.18.4 支持 --resume）
 *
 * 与架构调研文档 §13.3 P3.2 的定位一致：「多轮但每轮一个进程」，
 * 能力上没有流式增量、工具卡与权限审批——事件只有 text / turn-end。
 *
 * 模型选择（2026-12-19 按 0.18.4 zcode.cjs 反查）：CLI 没有 --model 参数，headless
 * 会话的模型来自 Provider Registry 的 defaultModelSelection / 会话持久化选择，
 * 由 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE + ZCODE_PERSONAL_PROVIDER_CONFIG_FILE 两个
 * 环境变量指定来源（ZCode 自己支持的机制，见 zcode-provider-runtime.ts）。边界：
 * 模型不能按单次调用指定；每条消息消耗用户的 ZCode 套餐额度；会在用户 ZCode 历史
 * 里留下会话；不支持根回合取消。
 */
/**
 * CLEANUP-07：resumable CLI Runtime 列表由共享描述表派生，只剩 cli_zcode。
 * 旧 MCode `--session` resume 分支已退役：mcode 现走 ACP 常驻驱动。exec 时代留下的会话
 * 与 ACP 会话的 id 同为 mvs_ 前缀（2026-12-18 实测），宿主分不出来，所以照常交给
 * ACP 的 session/resume，不在宿主按前缀拦截。
 */
export type CliResumeRuntimeId = 'cli_zcode'

export { CLI_RESUME_RUNTIMES } from '../../shared/runtime-descriptors'

/** 宿主适配器契约版本（不是 Agent CLI 的 semver）。 */
export const CLI_RESUME_SESSION_ADAPTER_VERSION = 'cli-resume-session/v1'

/**
 * CLI Resume 驱动（zcode，每条消息一个进程）的能力声明。
 *
 * 代码只解析进程退出后的最终 JSON，没有增量事件、AbortSignal 取消、用量或
 * 结构化输出；对应能力是 `unsupported`（旧布尔值 streams=false /
 * structuredOutput=false 是同一个自报，不是验证记录）。native_session 和
 * session.resume 走的是 CLI 自己的 `--resume`；REL-06 的 resumable CLI 验证探针
 * 已实现（AgentSessionService.verifyCliResumeAdapter），但当前指纹下的真实探针
 * 还没有跑通过——独立 CLI 的账号 provider 需要 `zcode login bigmodel` 后才有
 * 授权态（2026-12-19 实测），所以只能保持 `unverified`，不写静态已验证记录。
 */
export function cliResumeSessionCapabilitySnapshot(
  runtimeId: CliResumeRuntimeId
): AgentCapabilitySnapshot {
  return createAgentDriverCapabilitySnapshot({
    runtimeId,
    adapterVersion: CLI_RESUME_SESSION_ADAPTER_VERSION,
    claims: [
      { key: 'structured_output', state: 'unsupported' },
      { key: 'native_session', state: 'unverified' },
      { key: 'session.resume', state: 'unverified' },
      { key: 'events.stream', state: 'unsupported' },
      { key: 'cancel.turn', state: 'unsupported' },
      { key: 'cancel.descendants', state: 'unsupported' },
      { key: 'usage.turn', state: 'unsupported' },
      { key: 'usage.tree', state: 'unsupported' },
      { key: 'usage.cost', state: 'unsupported' },
      { key: 'mcp.stdio', state: 'unsupported' },
      { key: 'mcp.http', state: 'unsupported' },
      { key: 'tools.workspace', state: 'unverified' },
      { key: 'attachments.image', state: 'unsupported' }
    ]
  })
}

const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024

/** 共享会话构造选项；名字保留兼容，ZCode 生产驱动 `ZCodeAppServerSession` 也使用它（别名 CliSessionOptions） */
export interface CliResumeSessionOptions {
  runtimeId: CliResumeRuntimeId
  workDir: string
  /** 已落库的原生会话 id（zcode sess_...）；有则按消息续接 */
  resumeSessionId?: string | null
  /** 通用宿主持久化策略（由 AgentSessionService.resolveSessionPersistence 统一裁决）；默认 ephemeral */
  sessionPersistence?: SessionPersistenceMode
  logPath: string
  onEvent?: (event: DshSessionEvent) => void
  /**
   * 宿主可配置的模型选择（ZCode Personal Provider Config 的 defaultModelSelection）。
   * 不传时用 DEFAULT_CLI_ZCODE_MODEL_SELECTION（桌面版当前在用的账号模型）。
   * CLI 没有 --model 参数；模型按这条链路进入会话，不能按单次调用指定。
   */
  modelSelection?: ZcodeModelSelection
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
  /** 测试注入：跳过真实的 Provider 环境解析/写文件（null = 显式不注入环境；undefined = 真实解析） */
  providerEnvOverride?: ZcodeProviderSpawnEnv | null
}

export type CliSessionOptions = CliResumeSessionOptions

export interface CliResumePromptResult {
  stopReason: string
  text: string
}

function safeAppendLog(logPath: string, chunk: string): void {
  try {
    appendFileSync(logPath, chunk, 'utf-8')
  } catch {
    // 日志失败不能影响会话
  }
}

function buildPromptArgs(
  opts: CliResumeSessionOptions,
  text: string,
  sessionId: string | null
): string[] {
  return [
    '-p',
    text,
    '--json',
    // headless 默认权限是 yolo，聊天会话必须只读
    '--mode',
    'plan',
    '--no-color',
    '--cwd',
    opts.workDir,
    // CLI 没有 --model 参数（0.18.4 实测）：模型经环境变量指向的 Provider Config
    // defaultModelSelection 进入会话（见 zcode-provider-runtime.ts），不能按调用指定
    ...(sessionId ? ['--resume', sessionId] : [])
  ]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 整体解析失败时从末尾往前找最后一行可解析的 JSON 对象 */
function extractLastJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const direct = asRecord(JSON.parse(trimmed))
    if (direct) return direct
  } catch {
    // fall through to per-line scan
  }
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim()
    if (!line.startsWith('{')) continue
    try {
      const rec = asRecord(JSON.parse(line))
      if (rec) return rec
    } catch {
      // keep scanning upwards
    }
  }
  return null
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

interface CliRunOutcome {
  sessionId: string | null
  text: string
  stopReason: string
  modelUsed: string | null
}

const FAILURE_STATUSES = new Set(['failed', 'error', 'timeout', 'cancelled', 'aborted'])

/** 把 CLI 的 JSON 输出映射为统一结果；失败状态直接抛错 */
function outcomeFromPayload(
  runtimeId: CliResumeRuntimeId,
  rec: Record<string, unknown>
): CliRunOutcome {
  const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : null
  const isError =
    rec.is_error === true ||
    rec.type === 'error' ||
    (status !== null && FAILURE_STATUSES.has(status))

  const text = firstString(rec.output, rec.result, rec.text, rec.message) ?? ''
  if (isError) {
    const detail = firstString(rec.error, rec.message) ?? text
    throw new Error(
      detail
        ? `${runtimeId} 返回错误：${detail}`
        : `${runtimeId} 运行失败（status=${status ?? 'unknown'}）`
    )
  }

  let modelUsed: string | null = null
  if (typeof rec.model === 'string' && rec.model.trim()) {
    modelUsed = rec.model.trim()
  } else {
    const modelRec = asRecord(rec.model)
    if (modelRec) {
      const provider = typeof modelRec.providerId === 'string' ? modelRec.providerId : null
      const modelId = typeof modelRec.modelId === 'string' ? modelRec.modelId : null
      if (provider && modelId) modelUsed = `${provider}/${modelId}`
      else modelUsed = modelId
    }
  }

  const stopReason = status
    ? status === 'succeeded' || status === 'completed' || status === 'ok'
      ? 'end_turn'
      : status
    : 'end_turn'

  return {
    sessionId: firstString(rec.sessionId, rec.session_id),
    text,
    stopReason,
    modelUsed
  }
}

interface RunProcessResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

/** 本适配器自己 spawn 的宿主自有 CLI 进程；Stop Run 只回收这个句柄，不碰用户外部进程 */
interface CliTrackedProcess {
  child: ChildProcess
  isExited: () => boolean
  kill: () => void
  exited: Promise<void>
  treeSnapshot: ProcessTreeSnapshot | null
  /** 终止触发后的补拍快照；终止前为 null */
  postKillCapture: Promise<ProcessTreeSnapshot> | null
  /** 后台持续拍快照的 tracker；进程没有 PID 时为 null */
  treeTracker: ProcessTreeTracker | null
}

function runProcess(
  runtimeId: CliResumeRuntimeId,
  resolved: ResolvedCommand,
  args: string[],
  workDir: string,
  timeoutMs: number,
  onProcess?: (proc: CliTrackedProcess) => void,
  extraEnv?: Record<string, string>
): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let settled = false
    let timedOut = false

    const child = spawn(resolved.executable, [...resolved.prefixArgs, ...args], {
      cwd: workDir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {})
    })
    let exited = false
    let resolveExited!: () => void
    const exitedPromise = new Promise<void>((resolveExit) => {
      resolveExited = resolveExit
    })
    const markExited = (): void => {
      exited = true
      resolveExited()
    }
    // spawn 后就在后台持续拍进程树快照（非阻塞）；同步触发终止时直接复用最近快照，不再同步枚举
    const treeTracker = child.pid ? startProcessTreeTracker(child.pid) : null
    const proc: CliTrackedProcess = {
      child,
      exited: exitedPromise,
      isExited: () => exited || child.exitCode !== null || child.signalCode !== null,
      treeSnapshot: null,
      postKillCapture: null,
      treeTracker,
      kill: () => {
        if (child.pid) {
          // 终止立即执行，不等快照：先用后台已拍好的最近快照（还没有就只留根 PID 占位，fail-closed）
          if (!proc.treeSnapshot) {
            proc.treeSnapshot = treeTracker?.snapshot() ?? {
              rootPid: child.pid,
              pids: [child.pid],
              complete: false
            }
          }
          treeTracker?.stop()
          killProcessTree(child.pid)
          // 杀完再补拍一张：Windows 上父进程退出后后代的 ParentProcessId 仍指向原父 PID，按根向下仍能找全
          proc.postKillCapture ??= captureProcessTreeAsync(child.pid)
        } else {
          try {
            child.kill()
          } catch {
            // already exited
          }
        }
      }
    }
    child.once('exit', markExited)
    child.once('close', markExited)
    onProcess?.(proc)

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      treeTracker?.stop()
    }
    const settleResolve = (value: RunProcessResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      proc.kill()
      // 给进程树一点退出时间；仍未退出也按超时返回（TimeoutError，不混同 cancelled）
      const grace = setTimeout(() => {
        void (async () => {
          // 补拍合并后再确认；补拍没完成时合并不出完整快照，按「无法确认」处理（fail-closed）
          const recapture = proc.postKillCapture ? await proc.postKillCapture : null
          const snapshot = mergeProcessTreeSnapshots(proc.treeSnapshot, recapture)
          if (snapshot) await waitForProcessTreeExit(snapshot, 500)
          settleReject(
            createStopTimeoutError(`${runtimeId} 在 ${timeoutMs}ms 内未完成（超时 timeout），已终止进程树`)
          )
        })()
      }, 1_500)
      grace.unref()
    }, timeoutMs)
    timeoutTimer.unref()

    child.stdin.on('error', () => {
      // 子进程可能不读 stdin
    })
    child.stdin.end()

    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      if (stdoutBuf.length < MAX_CAPTURE_BYTES) stdoutBuf += text
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      if (stderrBuf.length < MAX_CAPTURE_BYTES) stderrBuf += text
    })

    child.on('error', (err) => {
      settleReject(err)
    })

    child.on('close', (code) => {
      if (timedOut) return // 超时路径已经/将要 reject
      if (code !== 0) {
        const detail = (stderrBuf.trim() || stdoutBuf.trim() || `exit=${code ?? 'null'}`).slice(
          -600
        )
        settleReject(new Error(`${runtimeId} 退出码 ${code ?? 'null'}：${detail}`))
        return
      }
      settleResolve({ stdout: stdoutBuf, stderr: stderrBuf, exitCode: code })
    })
  })
}

export class CliResumeSession implements AgentSessionHandle {
  private currentSessionId: string | null
  private closed = false
  private warnedMissingSessionId = false
  /** 当前回合自 spawn 的 CLI 进程（只用于宿主自有的 Stop Run 隔离） */
  private activeProcess: CliTrackedProcess | null = null
  /** 生效的模型选择：宿主显式配置优先，否则用桌面版当前模型的默认值 */
  readonly modelSelection: ZcodeModelSelection
  readonly capabilities = { streams: false, structuredOutput: false } as const
  /** SPEC V0.1 capability passport: driver declaration only (no verified claims). */
  readonly capabilityPassport: AgentCapabilitySnapshot

  constructor(private readonly opts: CliResumeSessionOptions) {
    this.currentSessionId = opts.resumeSessionId ?? null
    this.modelSelection = opts.modelSelection ?? DEFAULT_CLI_ZCODE_MODEL_SELECTION
    this.capabilityPassport = cliResumeSessionCapabilitySnapshot(opts.runtimeId)
  }

  /**
   * 一次 spawn 的 Provider 运行时环境。测试注入优先；否则真实解析——
   * Built-in 路径解析不出来时返回 null（不注入任何 Provider 环境变量，
   * 让 CLI 自己报出明确错误，而不是只注入一半触发成对校验错误）。
   */
  private resolveProviderEnv(): ZcodeProviderSpawnEnv | null {
    if (this.opts.providerEnvOverride !== undefined) return this.opts.providerEnvOverride
    // Personal Provider Config 放宿主自己的会话日志目录，不放 Agent 工作区
    return buildZcodeProviderSpawnEnv(dirname(this.opts.logPath), this.modelSelection)
  }

  get sessionId(): string {
    return this.currentSessionId ?? ''
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** resume 型没有常驻进程可启动；只确认初始会话 id（可能为空串） */
  async start(): Promise<{ sessionId: string }> {
    if (this.closed) {
      throw new Error('CLI resume session already closed')
    }
    return { sessionId: this.currentSessionId ?? '' }
  }

  async prompt(
    text: string,
    options: AgentPromptOptions = {}
  ): Promise<CliResumePromptResult> {
    if (this.closed) {
      throw new Error('CLI resume session already closed')
    }
    const trimmed = text.trim()
    if (!trimmed) {
      throw new Error('消息内容不能为空')
    }

    const resolved =
      this.opts.commandOverride ??
      (await toSpawnableCommand(resolveCliCommand(this.opts.runtimeId)))
    if (!resolved) {
      throw new Error(
        `CLI runtime "${this.opts.runtimeId}" 未安装或无法解析，无法发送会话消息`
      )
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    const args = buildPromptArgs(this.opts, trimmed, this.currentSessionId)
    const providerEnv = this.resolveProviderEnv()
    const selectionLabel = `${this.modelSelection.providerId}/${this.modelSelection.modelId}${this.modelSelection.reasoningLevel ? `@${this.modelSelection.reasoningLevel}` : ''}`
    safeAppendLog(
      this.opts.logPath,
      `[${new Date().toISOString()}] [start] runtime=${this.opts.runtimeId} resume=${this.currentSessionId ?? 'none'} persistence=${this.opts.sessionPersistence ?? 'ephemeral'} timeoutMs=${timeoutMs} model=${selectionLabel} providerEnv=${providerEnv?.personalProviderConfigPath ?? 'none'}\n`
    )

    let procRef: CliTrackedProcess | null = null
    let stdout: string
    let stderr: string
    try {
      const result = await runProcess(
        this.opts.runtimeId,
        resolved,
        args,
        this.opts.workDir,
        timeoutMs,
        (proc) => {
          procRef = proc
          this.activeProcess = proc
        },
        providerEnv?.env
      )
      stdout = result.stdout
      stderr = result.stderr
    } finally {
      if (procRef && this.activeProcess === procRef) this.activeProcess = null
    }
    safeAppendLog(
      this.opts.logPath,
      `\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}\n`
    )

    const rec = extractLastJsonObject(stdout)
    if (!rec) {
      throw new Error(
        `无法解析 ${this.opts.runtimeId} 的 JSON 输出：${stdout.trim().slice(-300) || '(空)'}`
      )
    }

    const outcome = outcomeFromPayload(this.opts.runtimeId, rec)

    if (outcome.sessionId && outcome.sessionId !== this.currentSessionId) {
      this.currentSessionId = outcome.sessionId
    } else if (!outcome.sessionId && !this.warnedMissingSessionId) {
      // 首条消息拿不到会话 id 意味着后续无法续接，必须让用户看见
      this.warnedMissingSessionId = true
      const message = `未能从 ${this.opts.runtimeId} 的输出中提取会话 id，后续消息将无法延续上下文（CLI 版本可能需要更新）`
      safeAppendLog(this.opts.logPath, `[warn] ${message}\n`)
      this.opts.onEvent?.({
        type: 'closed',
        error: message,
        ...(options.attemptId ? { attemptId: options.attemptId } : {})
      })
    }

    safeAppendLog(
      this.opts.logPath,
      `[${new Date().toISOString()}] [done] stopReason=${outcome.stopReason} session=${this.currentSessionId ?? 'none'} model=${outcome.modelUsed ?? 'default'}\n`
    )
    this.opts.onEvent?.({
      type: 'text',
      text: outcome.text,
      ...(options.attemptId ? { attemptId: options.attemptId } : {})
    })
    this.opts.onEvent?.({
      type: 'turn-end',
      stopReason: outcome.stopReason,
      ...(options.attemptId ? { attemptId: options.attemptId } : {})
    })
    return { stopReason: outcome.stopReason, text: outcome.text }
  }

  /** 没有常驻进程；标记关闭并结束本适配器当前 spawn 的子进程（不碰外部进程） */
  close(): void {
    this.closed = true
    this.activeProcess?.kill()
  }

  async waitForExitConfirmed(timeoutMs = 3_000): Promise<boolean> {
    const proc = this.activeProcess
    if (!proc) return true
    const startedAt = Date.now()
    if (!proc.isExited()) {
      const rootExited = await new Promise<boolean>((resolve) => {
        let done = false
        const finish = (value: boolean): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        }
        const timer = setTimeout(() => finish(proc.isExited()), timeoutMs)
        timer.unref()
        void proc.exited.then(() => finish(true))
      })
      if (!rootExited) return false
    }
    if (!proc.treeSnapshot) return true
    // 终止过才走到这里：等补拍完成后与最近快照合并，再确认整棵树退出；
    // 补拍没完成时合并不出完整快照，按「无法确认」处理（fail-closed）
    const recapture = proc.postKillCapture ? await proc.postKillCapture : null
    const snapshot = mergeProcessTreeSnapshots(proc.treeSnapshot, recapture)
    if (!snapshot) return true
    return await waitForProcessTreeExit(snapshot, Math.max(0, timeoutMs - (Date.now() - startedAt)))
  }

  async waitForExit(timeoutMs = 3_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  /**
   * zcode 等 resume 适配器不支持根回合取消（Cancel Turn 如实返回 false），
   * 但业务 Stop Run 可以结束本适配器自己 spawn 的 CLI 进程树并等待退出确认。
   */
  async stopOwnedProcess(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? 3_000
    const proc = this.activeProcess
    if (!proc || proc.isExited()) {
      return {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'not_verified',
        processExited: true,
        detail: 'no active CLI resume process to stop'
      }
    }
    proc.kill()
    const processExited = await this.waitForExitConfirmed(timeoutMs)
    if (processExited) {
      return {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'isolated',
        processExited: true
      }
    }
    return {
      outcome: 'timeout',
      scope: 'process',
      confirmed: false,
      mechanism: 'process_tree',
      descendants: 'unknown',
      processExited: false,
      detail: `host-owned CLI resume process did not exit within ${timeoutMs}ms`
    }
  }
}
