import { redactEngineFailureText, redactRuntimeLog } from '../runtime/engine-failure-observer'
import { codexContractPrompt, requiresPromptSchema } from '../runtime/codex-output'
import { codexQuotaExceededError, isCodexQuotaExceededMessage } from '../runtime/codex-errors'
import { createSessionProcessSupervisor, supervisorVerdictToAgentStopResult, type SessionProcessSupervisor } from '../runtime/process-supervisor'
import {
  attachEngineFailure,
  classifyEngineFailure,
  ensureEngineFailureAttached
} from '../../shared/engine-failure'

function codexSessionAttachedError(error: Error): Error {
  return attachEngineFailure(
    error,
    classifyEngineFailure({ runtime: 'cli_codex', error, source: 'codex_session' })
  )
}

function codexSessionTurnError(rawMessage: string | null | undefined, fallback: string): Error {
  const detail = redactEngineFailureText(rawMessage ?? fallback, 800)
  if (isCodexQuotaExceededMessage(detail)) {
    return codexQuotaExceededError(detail, { runtime: 'cli_codex', source: 'codex_session' })
  }
  return codexSessionAttachedError(new Error(detail))
}
import { MIN_CODEX_CLI_VERSION, parseCodexVersionFromUserAgent, formatCodexVersion, isCodexVersionAtLeast } from '../runtime/codex-version'
export { parseCodexVersionFromUserAgent } from '../runtime/codex-version'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { resolveCliCommand, toSpawnableCommand, type ResolvedCommand } from '../runtime/cli-detector'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import {
  captureProcessTree,
  captureProcessTreeAsync,
  createAbortError,
  killProcessTree,
  waitForProcessTreeExit,
  type CaptureProcessTreeAsyncOptions,
  type ProcessTreeSnapshot
} from '../runtime/run-controller'
import {
  createStopTimeoutError,
  type AgentStopResult
} from './stop-result'
import type { AgentTurnUsage } from '../../shared/contracts'
import { normalizeAgentTurnUsage } from '../../shared/usage-ledger'
import {
  createAgentDriverCapabilitySnapshot,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import { ADE_MCP_SERVER_NAME } from '../mcp/ade-mcp-credentials'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionOption, DshPermissionRequest } from './driver-events'
import { driverPermissionBindingFromCodexApproval } from './permission-binding'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle, HostMcpAttachState, SessionPersistenceMode } from './session-handle'
import {
  codexHostMcpStateOf,
  codexHostMcpStatusEntryOf,
  codexHostMcpVerdictOf,
  codexHostToolsThreadConfig,
  codexMcpToolCountOf
} from './codex-host-tools'
import {
  asRecord,
  asString,
  toolEventOfItem,
  type CodexApprovalMethod,
  type CodexThreadItem,
  type CodexTokenUsage,
  type CodexTurnPlanStep,
  type JsonRpcMessage
} from './codex-app-server-protocol'

/**
 * Codex 的常驻会话驱动：一个 `codex app-server` 进程对应一个线程（thread），
 * 每条消息一次 `turn/start`，事件走 JSON-RPC 通知（stdio，一行一条）。
 *
 * 权限固定为 `approvalPolicy: 'never'` + 只读沙箱；服务器发来的审批请求一律拒绝。
 *
 * 宿主工具（规格 §7.2/§7.3）：调用方交来的宿主签发 HTTP MCP 声明（hostMcpServer）写进
 * `thread/start` 和 `thread/resume` 的线程配置（`mcp_servers.<名字>.url/.http_headers`），
 * 只对这条线程可见，不改用户 config.toml。2026-12-19 真机实测：续接带 config 会生效
 * （MCP 服务收到新令牌），所以每次新建/续接都随构建重签一份新令牌，与 ACP 同路径。
 * 令牌只存在于内存里的这份配置，不写日志、不落库。线程建立后有界核实挂载结果
 * （通知或 mcpServerStatus/list 轮询，不发提示词）；核实失败保持 pending/failed，start() 照常返回。
 *
 * 协议事实（2026-12-13 本机 Codex CLI 0.175.0 实测，字段名可用
 * `codex app-server generate-json-schema` 导出核对）：
 * - 握手 `initialize`（带 clientInfo 与能力声明）→ 解析 userAgent 里的 CLI 版本做门槛 → 发 `initialized` 通知；
 * - `thread/start`（ephemeral 不落盘）或 `thread/resume`（带 excludeTurns: true，失败退回新开）；
 * - 每条消息 `turn/start`，以 `turn/completed` 结束；取消用 `turn/interrupt`（带 id 的请求）。
 */

const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const DEFAULT_START_TIMEOUT_MS = 30_000
/**
 * 线程建立后等宿主 MCP 就绪的总上限与单次轮询时限（不发提示词）。
 * 2026-12-19 真机实测（Codex 0.175.0，用户真实配置）：宿主服务约 0.2 秒就绪，
 * 但同一线程里别的 MCP 服务也在启动，mcpServerStatus/list 要 1.1 秒左右才回——
 * 单次轮询时限必须比它宽，否则工具数读不到；轮询时限再被总上限的剩余时间截短。
 */
const HOST_MCP_SETTLE_TIMEOUT_MS = 8_000
const HOST_MCP_POLL_TIMEOUT_MS = 5_000
const HOST_MCP_POLL_INTERVAL_MS = 100

/**
 * 裁剪 Codex 自带的 MCP servers / apps（2026-12-19 本机 codex-cli 0.178.0 + darwin-x64 实测）：
 * 不带这两个覆盖时每次 `thread/start` 约 1.1 秒（MCP/插件/应用注册），带上后约 60ms；
 * 每回合固定输入 token 约 16.0k → 13.4k。本驱动只承载只读会话（approvalPolicy never +
 * 只读沙箱），用不到这些；将来若接入需要 MCP/apps 的会话类型，须按会话类型关闭此裁剪。
 */
const CODEX_TRIM_BUNDLED_TOOLS_ARGS = ['-c', 'mcp_servers={}', '-c', 'features.apps=false']

/** 握手时退订本驱动用不到的通知流（schema: ClientCapabilities.optOutNotificationMethods，T3 Code 同款做法） */
const CODEX_OPT_OUT_NOTIFICATION_METHODS = ['turn/diff/updated']

function codexStructuredOutputText(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? null
  } catch {
    return null
  }
}

function codexStructuredOutputFrom(value: unknown): string | null {
  const record = asRecord(value)
  if (!record) return null
  const direct = codexStructuredOutputText(record.structured_output ?? record.structuredOutput)
  if (direct !== null) return direct
  const result = asRecord(record.result)
  return codexStructuredOutputText(result?.structured_output ?? result?.structuredOutput)
}

/** 一个进行中的回合；通知都按 threadId / turnId 对到这里 */
interface CodexActiveTurn {
  turnId: string | null
  /** agentMessage 增量的拼接（服务端没给完整文字时的兜底） */
  chunks: string[]
  /** 原生 outputSchema 的结构化结果，序列化后优先于普通 agentMessage 文本 */
  structuredOutputText: string | null
  /** 收到过 agentMessage 的 item/completed 时，以它的 item.text 为准 */
  agentMessageText: string | null
  usage: AgentTurnUsage | null
  onEvent?: (event: AgentDriverEvent) => void
  settle: (result: AgentPromptResult) => void
  fail: (error: Error) => void
  settled: boolean
  /** 收到取消/超时请求；需要发 turn/interrupt（turnId 未知时等 turn/start 响应/通知补发） */
  interruptReason: 'cancel' | 'timeout' | null
  /** 已经为哪个 turnId 发过 turn/interrupt，避免重复发送 */
  interruptSentForTurnId: string | null
}

/** 线程要不要写进用户自己的 Codex 会话目录；不写就不能续接（通用 SessionPersistenceMode 的别名） */
export type CodexThreadPersistence = SessionPersistenceMode

/**
 * 宿主适配器契约版本（不是 Codex CLI 的 semver）。
 * v3：读取原生 structured_output，进程树停止采用完整 supervisor 判决；
 * 旧 Codex 会话验证记录按新指纹重新握手。
 */
export const CODEX_APP_SERVER_SESSION_ADAPTER_VERSION = 'codex-app-server-session/v3'

/**
 * Codex app-server 驱动（常驻 thread/turn）的能力声明。
 *
 * 代码实现了 events/turn-interrupt/resume/outputSchema 等路径，但还没有
 * 针对该 app-server 适配器指纹的宿主验证记录，所以都不能写成 verified。
 * 尤其不要把 HC-16 的 `VERIFIED_CODEX_WORKSPACE_ADAPTER`（那是 cli-runner
 * 的 `codex-host-tools-allowlist/v1` 结构化工作区适配器）套到这个只读
 * app-server 会话驱动上。本驱动固定 `approvalPolicy: never` + `read-only`
 * 沙箱，也没有附件输入。
 *
 * MCP：v2 起经线程配置挂宿主签发的 HTTP MCP。挂上时 `mcp.http` 是
 * `unverified`（路径已实现，还没有宿主验证记录，不许写 verified）；
 * 没挂（同名冲突退让或未启用）保持 `unsupported`。stdio 仍不支持。
 */
export function codexAppServerSessionCapabilitySnapshot(
  options: { hostMcpAttached?: boolean } = {}
): AgentCapabilitySnapshot {
  const hostMcpAttached = options.hostMcpAttached === true
  return createAgentDriverCapabilitySnapshot({
    runtimeId: 'cli_codex',
    adapterVersion: CODEX_APP_SERVER_SESSION_ADAPTER_VERSION,
    claims: [
      { key: 'structured_output', state: 'unverified' },
      { key: 'native_session', state: 'unverified' },
      { key: 'session.resume', state: 'unverified' },
      { key: 'events.stream', state: 'unverified' },
      { key: 'cancel.turn', state: 'unverified', scope: 'turn' },
      { key: 'cancel.descendants', state: 'unsupported' },
      { key: 'usage.turn', state: 'unverified' },
      { key: 'usage.tree', state: 'unsupported' },
      { key: 'usage.cost', state: 'unsupported' },
      { key: 'mcp.stdio', state: 'unsupported' },
      { key: 'mcp.http', state: hostMcpAttached ? 'unverified' : 'unsupported' },
      { key: 'tools.workspace', state: 'unverified' },
      { key: 'attachments.image', state: 'unsupported' }
    ]
  })
}

export interface CodexAppServerSessionOptions {
  workDir: string
  modelOverride?: string | null
  effort?: string | null
  /** 已落库的 thread id；有则先 thread/resume，失败再新开 */
  resumeSessionId?: string | null
  logPath: string
  onEvent?: (event: AgentDriverEvent) => void
  onPermission?: (
    request: DshPermissionRequest
  ) => Promise<DshPermissionDecision> | DshPermissionDecision
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
  /** 通用宿主持久化策略；默认 ephemeral */
  sessionPersistence?: SessionPersistenceMode
  /** 兼容别名（优先读取 sessionPersistence）；默认 ephemeral */
  threadPersistence?: CodexThreadPersistence
  /**
   * 宿主签发的 HTTP MCP 声明（规格 §7.2）：thread/start 和 thread/resume 都写进线程配置
   * （2026-12-19 真机实测：续接带 config 会生效，MCP 服务收到新令牌，与 ACP 同路径）。
   * 令牌只存在于内存里的这份配置；undefined = 不挂（同名冲突退让或未启用）。
   */
  hostMcpServer?: AcpMcpHttpServer | null
  /**
   * 线程建立后等宿主 MCP 就绪的上限（默认 8 秒；测试可注入更短值）。到上限仍在
   * starting 时保持 pending——挂载失败不让 start 失败（规格 §8.4：不换通道，退信封模式）。
   */
  hostMcpSettleTimeoutMs?: number
}

export class CodexAppServerSession implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  /** SPEC V0.1 capability passport: driver declaration only (no verified claims). */
  readonly capabilityPassport: AgentCapabilitySnapshot
  /** prompt 的 signal 会发 turn/interrupt 并中止当前根回合 */
  readonly supportsTurnCancel = true

  private readonly log: (line: string) => void
  private child: ChildProcessWithoutNullStreams | null = null
  private supervisor: SessionProcessSupervisor | null = null
  private stopTreeSnapshot: ProcessTreeSnapshot | null = null
  private rl: ReturnType<typeof createInterface> | null = null
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private nextId = 1
  resumedNativeSession = false
  private started = false
  private closed = false
  private failure: Error | null = null
  private stderrTail = ''
  private readonly earlyHostStates = new Map<string, HostMcpAttachState>()
  private sessionIdValue = ''
  private modelUsedValue: string | null = null
  private activeTurn: CodexActiveTurn | null = null
  private cancelPrompt: (() => void) | null = null
  /** 本次 prompt 派发的宿主 attemptId；事件回填用于服务端过滤迟到事件 */
  private activeAttemptId: string | null = null
  private lastAttemptId: string | null = null
  /** 已经结束（完成/失败/被打断）的 turnId；用来识别迟到的新回合消息 */
  private endedTurnIds = new Set<string>()
  /** 取消/超时时还不知道 turnId 的回合；等 turn/start 响应或 turn/started 通知补发 interrupt */
  private pendingInterruptTurns: CodexActiveTurn[] = []
  /** 最近一次取消/超时/中断尝试的诊断 */
  private lastStopDiagnostic: AgentStopResult | null = null
  /** 宿主 MCP 挂载状态：配置交出去时记 pending，之后只按协议通知/轮询结果更新 */
  private hostMcpStatusValue: HostMcpAttachState | null = null
  /** 线程建立后的就绪核实进行中：通知只更新状态不写日志，由核实结束统一写一行结算日志 */
  private hostMcpSettling = false

  constructor(private readonly opts: CodexAppServerSessionOptions) {
    mkdirSync(dirname(opts.logPath), { recursive: true })
    this.capabilityPassport = codexAppServerSessionCapabilitySnapshot({
      hostMcpAttached: this.opts.hostMcpServer != null
    })
    this.hostMcpStatusValue = this.opts.hostMcpServer != null ? 'pending' : null
    this.log = (line: string): void => {
      try {
        appendFileSync(opts.logPath, redactRuntimeLog(line), 'utf-8')
      } catch {
        // 日志失败不影响主流程
      }
    }
  }

  get sessionId(): string {
    return this.sessionIdValue
  }

  get modelUsed(): string | null {
    return this.modelUsedValue
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 宿主 MCP（ADE）挂载状态；没挂时恒为 null。形状认不出的通知不更新它 */
  get hostMcpStatus(): HostMcpAttachState | null {
    return this.hostMcpStatusValue
  }

  /** 事件两个通道都发：会话级的 opts.onEvent 和本回合的 options.onEvent */
  private emit(event: AgentDriverEvent): void {
    const active = this.activeTurn
    const attemptId = this.activeAttemptId ?? this.lastAttemptId
    const stamped: AgentDriverEvent =
      event.attemptId === undefined && attemptId ? { ...event, attemptId } : event
    try {
      this.opts.onEvent?.(stamped)
    } catch {
      // 事件消费者失败不能打断会话
    }
    if (active?.onEvent) {
      try {
        active.onEvent(stamped)
      } catch {
        // 同上
      }
    }
  }

  private fail(error: Error): void {
    if (this.failure) return
    ensureEngineFailureAttached(error, { runtime: 'cli_codex', source: 'codex_session' })
    this.failure = error
    this.closed = true
    for (const entry of this.pending.values()) {
      entry.reject(error)
    }
    this.pending.clear()
    const active = this.activeTurn
    this.activeTurn = null
    // 没结束的回合要失败掉，不能悬着
    active?.fail(error)
    this.emit({ type: 'closed', error: error.message })
  }

  private write(message: JsonRpcMessage): void {
    if (this.closed || !this.child) return
    if (message.method) {
      this.log(`[${new Date().toISOString()}] [sent] ${message.method}\n`)
    }
    try {
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, 'utf-8')
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error('Codex app-server session closed'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  private reply(id: number | string, result: unknown): void {
    this.write({ id, result })
  }

  private replyError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } })
  }

  async start(): Promise<{ sessionId: string; modelUsed: string | null }> {
    if (this.started) {
      return { sessionId: this.sessionIdValue, modelUsed: this.modelUsedValue }
    }
    // Codex 在本机是 npm 安装的脚本型 CLI：必须经过 toSpawnableCommand，
    // 否则在 Electron 里会弹出命令行窗口
    const resolved =
      this.opts.commandOverride ?? (await toSpawnableCommand(resolveCliCommand('cli_codex')))
    if (!resolved) {
      throw codexSessionAttachedError(new Error('Codex CLI (codex) is not installed or could not be resolved'))
    }

    this.log(
      `[${new Date().toISOString()}] [start] runtime=cli_codex transport=app-server exec=${resolved.executable} model=${this.opts.modelOverride ?? 'default'} effort=${this.opts.effort ?? 'default'}\n`
    )

    this.child = spawn(resolved.executable, [...resolved.prefixArgs, 'app-server', ...CODEX_TRIM_BUNDLED_TOOLS_ARGS], {
      cwd: this.opts.workDir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(resolved.env ?? {}) }
    })
    this.supervisor = createSessionProcessSupervisor(this.child, { label: 'codex-app-server', gracefulMs: 1500 })

    this.child.on('error', (err) => {
      this.log(`\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
      this.fail(err)
    })

    // 子进程退出中途若仍有写入（如关闭时刚发出起名请求），吞掉管道 EPIPE 避免未捕获异常
    this.child.stdin?.on('error', () => {
      // close 事件会接管状态收尾
    })

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      this.stderrTail = (this.stderrTail + text).slice(-4000)
      // Keep stderr in memory only.
    })

    this.rl = createInterface({ input: this.child.stdout })
    this.rl.on('line', (line) => this.handleLine(line))

    this.child.on('close', (code, signal) => {
      if (this.closed) return
      const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' / ')
      this.fail(
        new Error(
          `Codex app-server closed early (code=${code ?? 'null'} signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`
        )
      )
    })

    const timer = setTimeout(() => {
      this.fail(new Error(`Codex app-server start timed out after ${DEFAULT_START_TIMEOUT_MS}ms`))
      this.killChild()
    }, DEFAULT_START_TIMEOUT_MS)
    timer.unref()

    try {
      const initResult = asRecord(
        await this.request('initialize', {
          clientInfo: { name: 'tk-money', version: '1' },
          clientCapabilities: { optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATION_METHODS] }
        })
      )
      const version = parseCodexVersionFromUserAgent(initResult?.userAgent)
      if (!version || !isCodexVersionAtLeast(version, MIN_CODEX_CLI_VERSION)) {
        const required = `需要 >= ${formatCodexVersion(MIN_CODEX_CLI_VERSION)}（thread/turn v2 协议自 0.175.0 起稳定）`
        const found = version
          ? `读到 ${formatCodexVersion(version)}`
          : `userAgent「${asString(initResult?.userAgent) ?? '缺失'}」里没有版本号`
        throw new Error(`Codex CLI 版本不符合要求：${found}，${required}`)
      }
      this.write({ method: 'initialized' })

      const persistence: SessionPersistenceMode =
        this.opts.sessionPersistence ?? this.opts.threadPersistence ?? 'ephemeral'
      const ephemeral = persistence !== 'persistent'
      // 2026-12-19 真机实测：thread/resume 带 config 会生效（MCP 服务收到新令牌），
      // 所以新建和续接都带同一份本次签发的声明；续接失败退回新开也用它。
      const hostMcpServer: AcpMcpHttpServer | null = this.opts.hostMcpServer ?? null
      let threadResult: Record<string, unknown> | null
      if (this.opts.resumeSessionId) {
        try {
          threadResult = asRecord(
            await this.request('thread/resume', {
              threadId: this.opts.resumeSessionId,
              cwd: this.opts.workDir,
              approvalPolicy: 'never',
              sandbox: 'read-only',
              excludeTurns: true,
              ...(hostMcpServer ? { config: codexHostToolsThreadConfig(hostMcpServer) } : {})
            })
          )
          this.resumedNativeSession = true
        } catch (error) {
          // 会话已失效/ephemeral 线程不能续接：退回新开，不阻塞聊天
          this.log(
            `[${new Date().toISOString()}] [resume] failed: ${
              error instanceof Error ? error.message : String(error)
            }; starting a new thread\n`
          )
          threadResult = asRecord(
            await this.request('thread/start', this.threadStartParams(ephemeral, hostMcpServer))
          )
        }
      } else {
        threadResult = asRecord(
          await this.request('thread/start', this.threadStartParams(ephemeral, hostMcpServer))
        )
      }
      const threadId = asString(asRecord(threadResult?.thread)?.id) ?? ''
      if (!threadId) {
        throw new Error('Codex thread/start did not return a thread id')
      }
      this.sessionIdValue = threadId
      this.hostMcpStatusValue = this.earlyHostStates.get(threadId) ?? this.hostMcpStatusValue
      this.earlyHostStates.clear()
      this.modelUsedValue = asString(threadResult?.model)
      // mcp=yes 只说明配置交给了这条线程；日志不带地址和令牌
      this.log(
        `[${new Date().toISOString()}] [thread] id=${threadId} model=${this.modelUsedValue ?? 'default'} ephemeral=${ephemeral} mcp=${hostMcpServer ? 'yes' : 'no'}\n`
      )

      // 挂上了就核实一次（不发提示词）：等通知或轮询 mcpServerStatus/list，有上限；
      // 挂载失败不抛错——这条会话留在常驻通道上退信封模式（规格 §8.4）
      if (hostMcpServer) {
        await this.waitForHostMcpSettled(threadId)
      }

      this.started = true
      return { sessionId: threadId, modelUsed: this.modelUsedValue }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.fail(error)
      this.killChild()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * thread/start 的参数：审批永不询问、只读沙箱、ephemeral 按设置、有覆盖才带 model；
   * 宿主 MCP 声明写进线程配置（config），令牌不出现在日志（write 只记方法名）。
   */
  private threadStartParams(
    ephemeral: boolean,
    hostMcpServer: AcpMcpHttpServer | null
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {
      cwd: this.opts.workDir,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral
    }
    const model = this.opts.modelOverride?.trim()
    if (model) params.model = model
    if (hostMcpServer) {
      params.config = codexHostToolsThreadConfig(hostMcpServer)
    }
    return params
  }

  /** turn/start 的参数：稳定字段只有这些；可选字段有值才带 */
  private turnStartParams(text: string, options: AgentPromptOptions): Record<string, unknown> {
    const schema = options.outputSchema
    const promptSchema = schema && requiresPromptSchema(schema)
    const params: Record<string, unknown> = {
      threadId: this.sessionIdValue,
      input: [{ type: 'text', text: promptSchema ? codexContractPrompt(text, schema) : text, text_elements: [] }],
      cwd: this.opts.workDir,
      summary: 'auto'
    }
    const model = this.opts.modelOverride?.trim()
    if (model) params.model = model
    const effort = this.opts.effort?.trim()
    if (effort) params.effort = effort
    if (schema && !promptSchema) params.outputSchema = schema
    return params
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    if (options.signal?.aborted) {
      throw codexSessionAttachedError(createAbortError('Codex app-server prompt cancelled before dispatch'))
    }
    if (!this.started) {
      throw codexSessionAttachedError(new Error('Codex app-server session has not started'))
    }
    if (this.closed) {
      throw codexSessionAttachedError(new Error('Codex app-server session closed'))
    }
    if (this.activeTurn) {
      throw codexSessionAttachedError(new Error('Codex app-server session is busy with another prompt'))
    }
    if (this.pendingInterruptTurns.some((turn) => turn.turnId === null)) {
      // 上一回合取消了但还没拿到 turnId：打断还没送达，不能把它当空闲开新回合
      throw codexSessionAttachedError(new Error('Codex app-server session is busy with another prompt'))
    }
    const run = this.runPrompt(text, options)
    try {
      return await run
    } finally {
      this.activeTurn = null
      this.cancelPrompt = null
    }
  }

  private async runPrompt(text: string, options: AgentPromptOptions): Promise<AgentPromptResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    this.lastStopDiagnostic = null
    let settle: ((result: AgentPromptResult) => void) | null = null
    let fail: ((error: Error) => void) | null = null
    const active: CodexActiveTurn = {
      turnId: null,
      chunks: [],
      structuredOutputText: null,
      agentMessageText: null,
      usage: null,
      onEvent: options.onEvent,
      settled: false,
      interruptReason: null,
      interruptSentForTurnId: null,
      settle: (result) => {
        if (active.settled) return
        active.settled = true
        settle?.(result)
      },
      fail: (error) => {
        if (active.settled) return
        active.settled = true
        fail?.(error)
      }
    }
    const done = new Promise<AgentPromptResult>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    this.activeTurn = active
    const attemptId = options.attemptId ?? null
    this.activeAttemptId = attemptId
    if (attemptId) this.lastAttemptId = attemptId

    // 发出前先报「已提交」，两个事件通道都收得到
    this.emit({ type: 'status', stage: 'submitted' })
    this.log(
      `[${new Date().toISOString()}] [turn] chars=${text.length}${options.outputSchema ? ' schema=yes' : ''}\n`
    )

    const controller = new AbortController()
    this.cancelPrompt = () => {
      // 先安排 turn/interrupt（带 id 的请求），本回合以 abort 错误收尾；
      // 尚无 turnId 时记为待打断，等 turn/start 响应/通知到达后补发。
      active.interruptReason = 'cancel'
      this.lastStopDiagnostic = {
        outcome: 'cancelled',
        scope: 'root_turn',
        confirmed: false,
        mechanism: 'turn_cancel',
        descendants: 'not_verified',
        detail: 'turn/interrupt requested; root turn not yet confirmed and descendants are not covered'
      }
      this.maybeInterruptActiveTurn(active)
      controller.abort(codexSessionAttachedError(createAbortError('Codex app-server prompt cancelled')))
    }
    const onAbort = (): void => this.cancelPrompt?.()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      // 超时和 signal 取消的报错要区分开：超时用 TimeoutError，不误报 cancelled
      active.interruptReason = 'timeout'
      this.lastStopDiagnostic = {
        outcome: 'timeout',
        scope: 'root_turn',
        confirmed: false,
        mechanism: 'turn_cancel',
        descendants: 'not_verified',
        detail: `turn/interrupt requested after timeout ${timeoutMs}ms`
      }
      this.maybeInterruptActiveTurn(active)
      controller.abort(codexSessionAttachedError(createStopTimeoutError(`Codex app-server prompt timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    timer.unref()

    // done / abort 的 handler 要立刻挂上：turn/start 还没回的时候回合就可能失败
    const settled = Promise.race([
      done,
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
          once: true
        })
      })
    ])

    try {
      const turnStartRequest = this.request('turn/start', this.turnStartParams(text, options))
      // turn/start 的响应可能晚于本地取消到达：响应里带 turn.id 时仍要补发 turn/interrupt，
      // 不能因为本地已 reject 就丢掉远端回合。
      turnStartRequest.then(
        (result) => {
          const startedTurn = asRecord(result)
          const turnId = asString(asRecord(startedTurn?.turn)?.id)
          if (turnId) this.adoptTurnId(active, turnId)
        },
        () => undefined
      )
      await Promise.race([turnStartRequest, settled])
      return await settled
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (this.activeTurn === active) this.activeTurn = null
      this.cancelPrompt = null
      if (this.activeAttemptId === attemptId) this.activeAttemptId = null
    }
  }

  private adoptTurnId(active: CodexActiveTurn, turnId: string): void {
    if (active.turnId === null) active.turnId = turnId
    if (active.turnId !== turnId) return
    if (active.interruptReason !== null) this.maybeInterruptActiveTurn(active)
  }

  /** 发送 turn/interrupt；无 turnId 时排队，等 turn/start 响应/通知补发。失败不再静默忽略。 */
  private maybeInterruptActiveTurn(active: CodexActiveTurn): void {
    if (this.closed || !this.child) return
    if (active.interruptReason === null) return
    const turnId = active.turnId
    if (!turnId) {
      if (!this.pendingInterruptTurns.includes(active)) this.pendingInterruptTurns.push(active)
      this.log(`[${new Date().toISOString()}] [cancel] turn/interrupt deferred until turnId is known\n`)
      return
    }
    if (active.interruptSentForTurnId === turnId) return
    active.interruptSentForTurnId = turnId
    this.endedTurnIds.add(turnId)
    const pendingIndex = this.pendingInterruptTurns.indexOf(active)
    if (pendingIndex >= 0) this.pendingInterruptTurns.splice(pendingIndex, 1)
    this.log(`[${new Date().toISOString()}] [cancel] turn/interrupt turn=${turnId}\n`)
    this.request('turn/interrupt', { threadId: this.sessionIdValue, turnId }).then(
      () => {
        if (active.interruptReason === 'timeout') return
        // 请求被接受不等于回合已实际结束：等待 turn/completed 再确认
        this.lastStopDiagnostic = {
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: `turn/interrupt accepted for ${turnId}; waiting for turn/completed`
        }
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.log(`[${new Date().toISOString()}] [cancel] turn/interrupt failed: ${message}\n`)
        const outcome = active.interruptReason === 'timeout' ? 'timeout' : 'failed'
        const previous = this.lastStopDiagnostic?.detail
        this.lastStopDiagnostic = {
          outcome,
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: `turn/interrupt failed for ${turnId}: ${message}${previous ? ` (${previous})` : ''}`
        }
      }
    )
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.lastStopDiagnostic
  }

  async cancel(): Promise<void> {
    if (!this.started || this.closed) return
    this.cancelPrompt?.()
  }

  /**
   * 通知只处理 threadId 等于本线程、turnId 等于本回合的。
   *
   * 有个时序坑：服务器把 turn/start 的响应和回合通知一起写出来时，客户端的 readline
   * 会在同一个宏任务里按顺序处理完，runPrompt 里「响应里拿 turnId」的延续要等微任务，
   * 所以处理通知时 active.turnId 可能还没立上。这时不能靠「turnId 不同就丢」——
   * 只丢明确属于已结束回合（打断/完成过）的通知，其余的当作本回合的收下。
   */
  private turnFor(params: Record<string, unknown> | null): CodexActiveTurn | null {
    const active = this.activeTurn
    if (!active) return null
    const threadId = asString(params?.threadId)
    if (threadId && threadId !== this.sessionIdValue) return null
    const turnId = asString(params?.turnId)
    if (turnId && turnId !== active.turnId && (active.turnId !== null || this.endedTurnIds.has(turnId))) return null
    return active
  }

  private handleNotification(message: JsonRpcMessage): void {
    const method = message.method ?? ''
    const params = asRecord(message.params)
    switch (method) {
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        if (!this.turnFor(params)) return
        const delta = asString(params?.delta)
        if (delta) this.emit({ type: 'thought', text: delta })
        return
      }
      case 'item/agentMessage/delta': {
        const active = this.turnFor(params)
        if (!active) return
        const delta = asString(params?.delta)
        if (delta) {
          active.chunks.push(delta)
          this.emit({ type: 'text', text: delta })
        }
        return
      }
      case 'item/plan/delta': {
        if (!this.turnFor(params)) return
        const delta = asString(params?.delta)
        if (delta) this.emit({ type: 'plan', text: delta })
        return
      }
      case 'turn/plan/updated': {
        if (!this.turnFor(params)) return
        const plan = asRecord(params?.plan)
        const items = Array.isArray(plan?.items) ? (plan.items as CodexTurnPlanStep[]) : []
        const text = items
          .map((entry) => {
            const item = asRecord(entry)
            if (!item) return ''
            const mark =
              item.status === 'completed' ? '[x]' : item.status === 'inProgress' ? '[~]' : '[ ]'
            return `${mark} ${asString(item.step) ?? ''}`
          })
          .filter(Boolean)
          .join('\n')
        if (text) this.emit({ type: 'plan', text })
        return
      }
      case 'item/started': {
        const active = this.turnFor(params)
        if (!active) return
        const item = asRecord(params?.item) as CodexThreadItem | null
        if (!item) return
        if (item.type === 'reasoning') {
          this.emit({ type: 'status', stage: 'thinking' })
          return
        }
        if (item.type === 'agentMessage') {
          this.emit({ type: 'status', stage: 'writing' })
          return
        }
        const tool = toolEventOfItem(item)
        if (tool) this.emit(tool)
        return
      }
      case 'item/completed': {
        const active = this.turnFor(params)
        if (!active) return
        const item = asRecord(params?.item) as CodexThreadItem | null
        if (!item) return
        if (item.type === 'agentMessage') {
          const structured = codexStructuredOutputFrom(item)
          if (structured !== null) active.structuredOutputText = structured
          if (typeof item.text === 'string') active.agentMessageText = item.text
          if (structured !== null || typeof item.text === 'string') return
        }
        const tool = toolEventOfItem(item)
        if (tool) this.emit(tool)
        return
      }
      case 'thread/tokenUsage/updated': {
        const active = this.turnFor(params)
        if (!active) return
        const tokenUsage = asRecord(params?.tokenUsage) as CodexTokenUsage | null
        if (!tokenUsage) return
        active.usage = codexUsageOf(tokenUsage)
        this.emit({ type: 'usage', usage: tokenUsage as Record<string, unknown> })
        return
      }
      case 'turn/started': {
        // turn/started 是回合通知里最早到的，负责把 turnId 立到本回合上
        const threadId = asString(params?.threadId)
        if (threadId && threadId !== this.sessionIdValue) return
        const turnId = asString(asRecord(params?.turn)?.id)
        if (!turnId || this.endedTurnIds.has(turnId)) return
        const active = this.activeTurn
        if (active && (active.turnId === null || active.turnId === turnId)) {
          this.adoptTurnId(active, turnId)
          return
        }
        // 本地已结算但取消时还没拿到 turnId 的回合：把 turnId 交给它并补发打断
        const pending = this.pendingInterruptTurns.find((entry) => entry.turnId === null)
        if (pending) this.adoptTurnId(pending, turnId)
        return
      }
      case 'turn/completed': {
        const turn = asRecord(params?.turn)
        // turn/completed 的 turnId 在 params.turn.id 里（没有顶层 turnId 字段）
        const turnId = asString(turn?.id)
        if (!turnId) return
        const active = this.turnFor(params)
        if (!active) {
          if (this.endedTurnIds.has(turnId)) {
            // 取消/超时后的迟到完成：只用于更新停止诊断，不影响当前新回合
            const status = asString(turn?.status) ?? ''
            if (
              this.lastStopDiagnostic &&
              this.lastStopDiagnostic.outcome === 'cancelled' &&
              !this.lastStopDiagnostic.confirmed
            ) {
              this.lastStopDiagnostic = {
                ...this.lastStopDiagnostic,
                confirmed: status === 'interrupted' || status === 'completed' || status === 'failed',
                detail: `turn/completed(${status || 'unknown'}) for ${turnId}; descendants are not verified`
              }
            }
            this.pendingInterruptTurns = this.pendingInterruptTurns.filter(
              (entry) => entry.turnId !== turnId
            )
          }
          return
        }
        // turnId 已立好时对不上、还没立好但属于已结束回合的，都是迟到的旧消息
        if (active.turnId ? turnId !== active.turnId : this.endedTurnIds.has(turnId)) return
        this.endedTurnIds.add(turnId)
        const status = asString(turn?.status) ?? ''
        if (active.interruptReason === 'cancel' && this.lastStopDiagnostic?.outcome === 'cancelled') {
          this.lastStopDiagnostic = {
            ...this.lastStopDiagnostic,
            confirmed: status === 'interrupted',
            detail: `turn/completed(${status || 'unknown'}) for ${turnId}; descendants are not verified`
          }
        } else if (active.interruptReason === 'timeout' && this.lastStopDiagnostic?.outcome === 'timeout') {
          this.lastStopDiagnostic = {
            ...this.lastStopDiagnostic,
            confirmed: false,
            detail: `turn/completed(${status || 'unknown'}) after timeout; outcome remains timeout`
          }
        }
        const structured = codexStructuredOutputFrom(params) ?? codexStructuredOutputFrom(turn)
        if (structured !== null) active.structuredOutputText = structured
        this.settleTurnFromCompleted(active, turn)
        return
      }
      case 'error': {
        const active = this.turnFor(params)
        if (!active) return
        const detail = asString(asRecord(params?.error)?.message) ?? 'Codex app-server error'
        if (params?.willRetry === true) {
          // 服务器会重试：只记日志，不打断回合
          this.log(`[${new Date().toISOString()}] [error] retrying: ${detail}\n`)
          return
        }
        const turnId = asString(params?.turnId)
        if (turnId) this.endedTurnIds.add(turnId)
        active.fail(codexSessionTurnError(detail, 'Codex app-server error'))
        return
      }
      case 'turn.failed': {
        const active = this.turnFor(params)
        if (!active) return
        const rawDetail =
          asString(asRecord(params?.error)?.message) ??
          asString(asRecord(asRecord(params?.turn)?.error)?.message) ??
          asString(params?.message)
        const turnId = asString(params?.turnId) ?? asString(asRecord(params?.turn)?.id)
        if (turnId) this.endedTurnIds.add(turnId)
        active.fail(codexSessionTurnError(rawDetail, 'Codex turn failed'))
        return
      }
      default: {
        if (method.startsWith('mcpServer/')) {
          this.handleHostMcpServerNotification(params)
          return
        }
        // thread/started、thread/status/changed、hook/* 等与本回合无关
        return
      }
    }
  }

  /**
   * 宿主这个 MCP 服务（tk-money-ade）的状态通知（2026-12-19 真机实测：
   * `mcpServer/startupStatus/updated`，params 是 { threadId, name, status: starting|ready|
   * failed|cancelled, durationMs, error, failureReason }；name/status/state 都试一下，
   * 认不出的保持原状，不猜）。日志只写状态字符串，不带地址和令牌。
   */
  private handleHostMcpServerNotification(params: Record<string, unknown> | null): void {
    if (!this.opts.hostMcpServer) return
    const threadId = asString(params?.threadId)
    const name = asString(params?.name)
    if (name && name !== ADE_MCP_SERVER_NAME) return
    const state = codexHostMcpStateOf(asString(params?.status) ?? asString(params?.state))
    if (!state) return
    // readline may dispatch this notification before await thread/start resumes.
    if (threadId && threadId !== this.sessionIdValue) {
      if (!this.sessionIdValue && this.earlyHostStates.size < 32) this.earlyHostStates.set(threadId, state)
      return
    }
    this.hostMcpStatusValue = state
    if (this.hostMcpSettling) return
    this.log(`[${new Date().toISOString()}] [mcp] ${ADE_MCP_SERVER_NAME} state=${state}\n`)
  }

  /**
   * 线程建立后不发提示词地核实宿主挂载（2026-12-19 真机实测就绪约 0.2s）：等
   * `mcpServer/startupStatus/updated` 通知，或轮询 `mcpServerStatus/list { threadId }`；
   * 有总上限，到上限仍在 starting 就保持 pending。挂载失败不抛错（规格 §8.4：
   * 不换通道，这条会话退信封模式），start() 照常返回。结算写一行
   * `[mcp] tk-money-ade state=… tools=N`，不带地址和令牌。
   */
  private async waitForHostMcpSettled(threadId: string): Promise<void> {
    const timeoutMs = this.opts.hostMcpSettleTimeoutMs ?? HOST_MCP_SETTLE_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    let toolsCount: number | null = null
    this.hostMcpSettling = true
    try {
      while (Date.now() < deadline) {
        // 通知已给定论（ready/failed）就直接收；否则轮询一次列表（不超过总上限的剩余时间）
        if (this.hostMcpStatusValue === 'ready' || this.hostMcpStatusValue === 'failed') break
        const entry = await this.pollHostMcpStatus(threadId, deadline - Date.now())
        if (entry) {
          toolsCount = codexMcpToolCountOf(entry.tools)
          const verdict = codexHostMcpVerdictOf(entry)
          if (verdict) {
            this.hostMcpStatusValue = verdict
            break
          }
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, HOST_MCP_POLL_INTERVAL_MS)
          timer.unref()
        })
      }
      if (toolsCount === null) {
        // 结算前尽力补一次工具数（通知先定论时列表还没问过）
        const entry = await this.pollHostMcpStatus(threadId)
        if (entry) toolsCount = codexMcpToolCountOf(entry.tools)
      }
    } finally {
      this.hostMcpSettling = false
    }
    const state = this.hostMcpStatusValue ?? 'pending'
    this.log(
      `[${new Date().toISOString()}] [mcp] ${ADE_MCP_SERVER_NAME} state=${state} tools=${toolsCount ?? '?'}\n`
    )
  }

  /**
   * 轮询一次 `mcpServerStatus/list`；请求失败/超时按还没就绪处理（返回 null，不抛错）。
   * timeoutMs 是这一次最多等多久（不超过总上限的剩余时间），缺省用单次轮询时限。
   */
  private async pollHostMcpStatus(
    threadId: string,
    timeoutMs: number = HOST_MCP_POLL_TIMEOUT_MS
  ): Promise<ReturnType<typeof codexHostMcpStatusEntryOf>> {
    const waitMs = Math.min(HOST_MCP_POLL_TIMEOUT_MS, timeoutMs)
    if (!(waitMs > 0)) return null
    try {
      const answer = await Promise.race([
        this.request('mcpServerStatus/list', { threadId }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('mcpServerStatus/list timed out')), waitMs)
          timer.unref()
        })
      ])
      return codexHostMcpStatusEntryOf(answer, ADE_MCP_SERVER_NAME)
    } catch {
      return null
    }
  }

  private settleTurnFromCompleted(active: CodexActiveTurn, turn: Record<string, unknown> | null): void {
    const status = asString(turn?.status) ?? ''
    if (status === 'failed') {
      const rawDetail =
        asString(asRecord(turn?.error)?.message) ??
        (typeof turn?.error === 'string' ? turn.error : undefined)
      active.fail(codexSessionTurnError(rawDetail, 'Codex turn failed'))
      return
    }
    const stopReason = status === 'interrupted' ? 'cancelled' : 'end_turn'
    const result: AgentPromptResult = {
      stopReason,
      text: active.structuredOutputText ?? active.agentMessageText ?? active.chunks.join(''),
      usage: active.usage
    }
    this.log(
      `\n[${new Date().toISOString()}] [turn-end] stop=${stopReason} chars=${result.text.length}\n`
    )
    this.emit({ type: 'turn-end', stopReason })
    active.settle(result)
  }

  private async handleServerRequest(message: JsonRpcMessage): Promise<void> {
    const method = message.method ?? ''
    const id = message.id as number | string
    const params = asRecord(message.params)
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval':
      case 'item/tool/requestUserInput':
      case 'mcpServer/elicitation/request':
        await this.handleApprovalRequest(method as CodexApprovalMethod, id, params)
        return
      default:
        // item/tool/call 等客户端能力本驱动一律不提供
        this.replyError(id, -32601, `Method not supported by tk-money client: ${method}`)
    }
  }

  private async handleApprovalRequest(
    method: CodexApprovalMethod,
    id: number | string,
    params: Record<string, unknown> | null
  ): Promise<void> {
    const request = approvalRequestOf(method, id, params, this.sessionIdValue)
    this.emit({ type: 'permission', request })
    let decision: DshPermissionDecision = null
    if (this.opts.onPermission) {
      try {
        decision = await this.opts.onPermission(request)
      } catch {
        decision = null
      }
    }
    // 只接受 Agent 真的提供过的 optionId（没有选项列表的审批按「接受即 accept」处理）
    const allowed =
      decision?.decision === 'allow' &&
      (request.options.length === 0 ||
        request.options.some((option) => option.optionId === decision.optionId))
    if (allowed && decision?.decision === 'allow') {
      this.log(
        `[${new Date().toISOString()}] [permission] accept ${decision.optionId || method} for ${request.title}\n`
      )
      this.reply(id, approvalAcceptResponseOf(method, params, decision.optionId))
      return
    }
    this.log(`[${new Date().toISOString()}] [permission] decline for ${request.title}\n`)
    this.reply(id, approvalDeclineResponseOf(method))
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    this.log(`${line}\n`)
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }

    // 服务器发来的反向请求（审批/询问等，必须回应）
    if (message.method && message.id !== undefined && message.id !== null) {
      void this.handleServerRequest(message)
      return
    }

    if (message.id !== undefined && message.id !== null) {
      const entry = this.pending.get(Number(message.id))
      if (!entry) return
      this.pending.delete(Number(message.id))
      if (message.error) {
        const detail = typeof message.error.message === 'string' ? message.error.message : 'Codex app-server error'
        const data =
          message.error.data === undefined ? '' : ` (${JSON.stringify(message.error.data)})`
        entry.reject(codexSessionTurnError(`${detail}${data}`, 'Codex app-server error'))
      } else {
        entry.resolve(message.result)
      }
      return
    }

    this.handleNotification(message)
  }

  private killChild(): void {
    if (this.child?.pid) {
      if (!this.stopTreeSnapshot) this.stopTreeSnapshot = captureProcessTree(this.child.pid)
      killProcessTree(this.child.pid)
    }
  }

  /**
   * 异步的停止/关闭路径在回收进程前调用：趁进程树还在，用非阻塞枚举拍下退出确认要用的快照。
   * 有了它，close()/killChild() 就不必再同步枚举（同步 PowerShell 会卡事件循环，繁忙时 5s 超时即 fail-closed）。
   */
  async prepareStopTreeSnapshot(options: CaptureProcessTreeAsyncOptions = {}): Promise<void> {
    const pid = this.child?.pid
    if (!pid || this.stopTreeSnapshot) return
    this.stopTreeSnapshot = await captureProcessTreeAsync(pid, options)
  }

  /** 等待子进程真正退出（Windows 上 close() 的 taskkill 是异步的） */
  async waitForExit(timeoutMs = 3_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  async waitForExitConfirmed(timeoutMs = 3_000): Promise<boolean> {
    const child = this.child
    if (!child) return true
    const startedAt = Date.now()
    if (child.exitCode === null && child.signalCode === null) {
      const rootExited = await new Promise<boolean>((resolve) => {
        let done = false
        const finish = (value: boolean): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        }
        const timer = setTimeout(() => {
          finish(child.exitCode !== null || child.signalCode !== null)
        }, timeoutMs)
        timer.unref()
        child.once('exit', () => finish(true))
      })
      if (!rootExited) return false
    }
    if (!this.stopTreeSnapshot) return true
    return await waitForProcessTreeExit(this.stopTreeSnapshot, Math.max(0, timeoutMs - (Date.now() - startedAt)))
  }

  /**
   * 只回收本句柄 spawn 的 Codex app-server 进程并确认退出；不触碰用户外部其他进程。
   * Codex 协议没有原生 session/close，可靠隔离以宿主自有进程树退出为准。
   */
  async stopOwnedProcess(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? 5_000
    const child = this.child
    if (!child) {
      this.close()
      return {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'not_verified',
        processExited: true,
        detail: 'no host-owned Codex process to stop'
      }
    }
    if (!this.closed) {
      // 快照先在后台拍好，再回收进程树
      await this.prepareStopTreeSnapshot()
      this.close()
    }
    if (this.supervisor) {
      const result = supervisorVerdictToAgentStopResult(await this.supervisor.stop('stopOwnedProcess'))
      this.lastStopDiagnostic = result
      return result
    }
    const processExited = await this.waitForExitConfirmed(timeoutMs)
    if (processExited) {
      const result: AgentStopResult = {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'isolated',
        processExited: true
      }
      this.lastStopDiagnostic = result
      return result
    }
    return {
      outcome: 'timeout',
      scope: 'process',
      confirmed: false,
      mechanism: 'process_tree',
      descendants: 'unknown',
      processExited: false,
      detail: `host-owned Codex process did not exit within ${timeoutMs}ms`
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.child?.stdin?.end()
    } catch {
      // ignore
    }
    this.rl?.close()
    if (this.child?.pid && !this.stopTreeSnapshot) {
      this.stopTreeSnapshot = captureProcessTree(this.child.pid)
    }
    try {
      // 先直接结束直属子进程，taskkill 作为兜底；Windows 上能让 cwd 更快释放
      this.child?.kill()
    } catch {
      // ignore
    }
    this.killChild()
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Codex app-server session closed'))
    }
    this.pending.clear()
    const active = this.activeTurn
    this.activeTurn = null
    // 没结束的回合要失败掉，不能悬着
    active?.fail(new Error('Codex app-server session closed'))
    this.emit({ type: 'closed' })
    this.log(`\n[${new Date().toISOString()}] [closed] runtime=cli_codex\n`)
  }
}

// ==================== 审批请求的映射 ====================
//
// 响应格式以导出的协议定义为准（0.175.0）：
// - commandExecution / fileChange：{ decision: 'accept' | 'decline' }（decline 打断回合的是 cancel）；
// - permissions：{ permissions: <授予的 profile>, scope? }，拒绝就是什么都不授予；
// - tool/requestUserInput：{ answers: { [questionId]: { answers: string[] } } }；
// - mcpServer/elicitation/request：{ action: 'accept' | 'decline' | 'cancel', content? }。

function approvalRequestOf(
  method: CodexApprovalMethod,
  id: number | string,
  params: Record<string, unknown> | null,
  fallbackThreadId: string
): DshPermissionRequest {
  const threadId = asString(params?.threadId) ?? fallbackThreadId
  const itemId = asString(params?.itemId) ?? undefined
  const options = approvalOptionsOf(method, params)
  return {
    requestId: id,
    sessionId: threadId,
    title: approvalTitleOf(method, params),
    ...(itemId ? { toolCallId: itemId } : {}),
    options,
    binding: driverPermissionBindingFromCodexApproval(method, params)
  }
}

function approvalTitleOf(method: CodexApprovalMethod, params: Record<string, unknown> | null): string {
  const reason = asString(params?.reason)?.trim()
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return asString(params?.command)?.trim() || reason || '命令执行'
    case 'item/fileChange/requestApproval':
      return reason || '文件修改'
    case 'item/permissions/requestApproval':
      return reason || '权限请求'
    case 'item/tool/requestUserInput': {
      const questions = Array.isArray(params?.questions) ? params.questions : []
      const first = asRecord(questions[0])
      return asString(first?.question) ?? asString(first?.header) ?? '用户输入'
    }
    case 'mcpServer/elicitation/request':
      return asString(params?.serverName)?.trim() || 'MCP 询问'
    default:
      return '权限请求'
  }
}

/** requestUserInput 的问题选项映射成权限选项（label 当 optionId），其余审批没有选项列表 */
function approvalOptionsOf(
  method: CodexApprovalMethod,
  params: Record<string, unknown> | null
): DshPermissionOption[] {
  if (method !== 'item/tool/requestUserInput') return []
  const questions = Array.isArray(params?.questions) ? params.questions : []
  const options: DshPermissionOption[] = []
  for (const raw of questions) {
    const question = asRecord(raw)
    const choices = Array.isArray(question?.options) ? question.options : []
    for (const choiceRaw of choices) {
      const choice = asRecord(choiceRaw)
      const label = asString(choice?.label)
      if (!label) continue
      const description = asString(choice?.description)
      options.push({
        optionId: label,
        name: label,
        ...(description ? { kind: description } : {})
      })
    }
  }
  return options
}

function approvalAcceptResponseOf(
  method: CodexApprovalMethod,
  params: Record<string, unknown> | null,
  optionId: string
): Record<string, unknown> {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'accept' }
    case 'item/permissions/requestApproval':
      // 接受 = 原样授予它请求的权限（只在本回合生效）
      return { permissions: asRecord(params?.permissions) ?? {}, scope: 'turn' }
    case 'item/tool/requestUserInput': {
      // answers 按 questionId 归组，值是选中的 label 数组
      const questions = Array.isArray(params?.questions) ? params.questions : []
      const answers: Record<string, unknown> = {}
      for (const raw of questions) {
        const question = asRecord(raw)
        const questionId = asString(question?.id)
        const choices = Array.isArray(question?.options) ? question.options : []
        if (!questionId) continue
        if (choices.some((choiceRaw) => asRecord(choiceRaw)?.label === optionId)) {
          answers[questionId] = { answers: [optionId] }
        }
      }
      return { answers }
    }
    case 'mcpServer/elicitation/request':
      return { action: 'accept' }
    default:
      return {}
  }
}

function approvalDeclineResponseOf(method: CodexApprovalMethod): Record<string, unknown> {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'item/permissions/requestApproval':
      return { permissions: {} }
    case 'item/tool/requestUserInput':
      return { answers: {} }
    case 'mcpServer/elicitation/request':
      return { action: 'decline' }
    default:
      return {}
  }
}

// ==================== 用量映射 ====================

/**
 * tokenUsage.last 映射成 AgentTurnUsage，contextWindow 取 modelContextWindow。
 * REL-07：走共享归一化，标注来源 root_turn、覆盖范围与成本可知性（未知保持 null）。
 */
function codexUsageOf(tokenUsage: CodexTokenUsage): AgentTurnUsage | null {
  const last = asRecord(tokenUsage.last)
  if (!last) return null
  return normalizeAgentTurnUsage(tokenUsage as unknown as Record<string, unknown>, {
    source: 'root_turn'
  })
}
