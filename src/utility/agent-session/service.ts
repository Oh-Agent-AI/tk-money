import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventType,
  AgentSessionPhase,
  AgentSessionSendResult,
  AgentSessionStatusRecord,
  AgentSessionSummary,
  AgentSessionSurface,
  AgentTurnUsage,
  OpenAgentSessionInput,
  AgentSessionEventRecord
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import {
  CliResumeSession,
  type CliResumeRuntimeId,
  type CliResumeSessionOptions
} from './cli-resume-session'
import {
  createSessionDriver,
  isSessionDriverRuntime,
  SESSION_DRIVER_RUNTIMES,
  type SessionDriverOptions
} from './driver-factory'
import type { AgentDriverEvent, AgentDriverStage, DshPermissionRequest } from './driver-events'
import { DshSessionManager } from './session-manager'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from './session-handle'

export type { OpenAgentSessionInput, AgentSessionEventRecord } from '../../shared/contracts'

export type AgentSessionEventListener = (record: AgentSessionEventRecord) => void

/** 阶段变化（已提交、思考中、输出中）的订阅者；这类记录不落库 */
export type AgentSessionStatusListener = (record: AgentSessionStatusRecord) => void

/** 支持常驻 Agent 会话的运行时：dsh/mcode/codex 走常驻驱动（mcode 已归 ACP），zcode 走 resume 适配器 */
export const AGENT_SESSION_RUNTIMES = [...SESSION_DRIVER_RUNTIMES, 'cli_zcode'] as const

export interface AgentSessionServiceOptions {
  dataDir: string
  idleTimeoutMs?: number
  /** 测试注入（常驻驱动：ACP 与 Codex app-server 两条路径都从这里过） */
  createSession?: (options: SessionDriverOptions) => AgentSessionHandle
  /** 测试注入（zcode resume 适配器） */
  createCliSession?: (options: CliResumeSessionOptions) => CliResumeSession
  /** 时间来源：合并落库与 status 时间戳用；测试可注入虚拟时钟 */
  now?: () => number
}

export interface AgentSendOptions {
  timeoutMs?: number
  outputSchema?: Record<string, unknown>
  onEvent?: (event: AgentDriverEvent) => void
  /** Bot 回合所处的阶段；面板会话不传 */
  phase?: AgentSessionPhase
}

const PERMISSION_TIMEOUT_MS = 5 * 60_000

/** thought / text 增量的合并落库节奏：每 300 毫秒或每 2 KB 写一行（设计 §4.6） */
const MERGE_INTERVAL_MS = 300
const MERGE_MAX_BYTES = 2 * 1024

function eventTypeOf(event: AgentDriverEvent): AgentSessionEventType | null {
  switch (event.type) {
    case 'text':
    case 'thought':
    case 'tool':
    case 'plan':
    case 'usage':
    case 'turn-end':
      return event.type
    case 'permission':
      return null // onPermission 里单独落库，避免重复
    case 'closed':
      return event.error ? 'error' : null
    case 'status':
      return null // 阶段提示只推给界面，不落库
  }
}

/** thought 或 text 的合并缓冲；到点、超限或回合结束时写一行 */
interface StreamBuffer {
  pending: string
  lastFlushAt: number
  timer: NodeJS.Timeout | null
}

/** 一个「当前回合」的上下文：事件记录要用的 phase、usage 事件里记住的用量、合并缓冲 */
interface TurnContext {
  phase: AgentSessionPhase | null
  usage: AgentTurnUsage | null
  thought: StreamBuffer
  text: StreamBuffer
}

function emptyBuffer(now: number): StreamBuffer {
  return { pending: '', lastFlushAt: now, timer: null }
}

/**
 * 把用量事件归一成 AgentTurnUsage。各驱动的形状不一样：
 * - Codex 是 { last, total, modelContextWindow }，last 才是本回合；
 * - ACP 是平铺的字段，缓存命中叫 cachedReadTokens。
 */
function normalizeUsage(raw: Record<string, unknown>): AgentTurnUsage {
  const last = raw.last
  const source =
    last && typeof last === 'object' && !Array.isArray(last)
      ? (last as Record<string, unknown>)
      : raw
  const usage: AgentTurnUsage = {}
  for (const key of [
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'reasoningOutputTokens',
    'totalTokens'
  ] as const) {
    if (typeof source[key] === 'number') usage[key] = source[key]
  }
  if (usage.cachedInputTokens === undefined && typeof source.cachedReadTokens === 'number') {
    usage.cachedInputTokens = source.cachedReadTokens
  }
  if (typeof raw.modelContextWindow === 'number') {
    usage.contextWindow = raw.modelContextWindow
  } else if (typeof raw.contextWindow === 'number') {
    usage.contextWindow = raw.contextWindow
  }
  return usage
}

/**
 * 会话服务：DB 会话记录 + 常驻驱动（或 resume 型适配器）+ 事件落库 + 权限审批。
 *
 * 职责边界：
 * - 进程与多轮由常驻驱动（dsh/mcode 走 ACP，codex 走 app-server，见 driver-factory）
 *   或 `CliResumeSession`（按消息一进程）负责，复用与空闲回收由 `DshSessionManager` 负责；
 * - 持久化与重放由 `AdeStore` 负责；
 * - 同一会话的发送在这里排队，thought/text 增量在这里合并后落库；
 * - IPC / UI 只订阅 `onEvent` / `onStatus` 并调用 `answerPermission`。
 */
export class AgentSessionService {
  private readonly manager: DshSessionManager
  private readonly now: () => number
  private readonly listeners = new Set<AgentSessionEventListener>()
  private readonly statusListeners = new Set<AgentSessionStatusListener>()
  private readonly permissionResolvers = new Map<
    string,
    (optionId: string | null) => void
  >()
  /** sessionId → 会话记录；事件记录和 status 推送都要带 projectId / surface */
  private readonly sessionsById = new Map<string, AgentSession>()
  /** sessionId → 当前回合上下文；回合结束清掉 */
  private readonly turns = new Map<string, TurnContext>()
  /** sessionId → 发送链尾；同一会话的 send 依次排队，不同会话互不阻塞 */
  private readonly sendQueues = new Map<string, Promise<void>>()
  /** sessionId → 驱动启动时报告的模型；send 返回值里 modelUsed 的来源 */
  private readonly models = new Map<string, string | null>()
  /** 推给订阅者的流式片段不落库，用递减的负数 seq 标记「未持久化」 */
  private syntheticSeq = 0

  constructor(
    private readonly store: AdeStore,
    private readonly options: AgentSessionServiceOptions
  ) {
    this.manager = new DshSessionManager(options.idleTimeoutMs ?? 10 * 60_000)
    this.now = options.now ?? Date.now
    // 进程不会跨应用重启存活：上次留下的 active 记录没有进程对应，启动时统一关掉
    this.store.closeActiveAgentSessions()
    this.sweepOrphanSessionDirs()
  }

  /**
   * 工作目录还在、会话记录已经删掉的目录，启动时补删。
   * 删除会话时进程未必已经退干净（Windows 上它的 cwd 还占着目录），当时删不掉的留到这里。
   */
  private sweepOrphanSessionDirs(): void {
    const root = join(this.options.dataDir, 'agent-sessions')
    let entries: Dirent[]
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || this.store.getAgentSession(entry.name)) continue
      try {
        rmSync(join(root, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // 还被占用的下次启动再试
      }
    }
  }

  onEvent(listener: AgentSessionEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onStatus(listener: AgentSessionStatusListener): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  listSessions(projectId: string): AgentSession[] {
    return this.store.listAgentSessions(projectId)
  }

  /** 会话列表：只列给某个界面用的会话（面板不看 Bot 的对话回合），标题取第一条用户消息 */
  listSessionSummaries(projectId: string, surface: AgentSessionSurface = 'panel'): AgentSessionSummary[] {
    return this.store.listAgentSessionSummaries(projectId, surface).map((summary) => ({
      ...summary,
      resident: this.manager.get(summary.id) !== null
    }))
  }

  /**
   * 续接一个已结束的会话：记录改回 active，并按原生会话 id 把进程拉起来。
   * 应用重启后所有会话记录都是 closed，「点开旧会话继续聊」走的就是这里。
   */
  async resume(sessionId: string): Promise<AgentSession> {
    const record = this.store.getAgentSession(sessionId)
    if (!record) {
      throw new Error(`Agent session not found: ${sessionId}`)
    }
    if (record.status !== 'active') {
      this.store.updateAgentSession(sessionId, { status: 'active' })
    }
    await this.ensureSession(record)
    const fresh = this.store.getAgentSession(sessionId)!
    this.sessionsById.set(fresh.id, fresh)
    return fresh
  }

  /**
   * 删除一条会话：进程收掉，会话和它的对话记录一起从库里移除，工作目录也清掉。
   * 回合进行中不删（缓冲里还有没落库的内容）：先结束会话再删。
   */
  async remove(sessionId: string): Promise<void> {
    const record = this.store.getAgentSession(sessionId)
    if (!record) {
      throw new Error(`Agent session not found: ${sessionId}`)
    }
    if (this.sendQueues.has(sessionId)) {
      throw new Error('这条会话还在回合中：先结束会话，再删除')
    }
    // 先等进程退出再删目录：它是进程的 cwd，没退干净时 Windows 上删不掉
    await this.closeAndWait(sessionId)
    this.store.deleteAgentSession(sessionId)
    try {
      rmSync(join(this.options.dataDir, 'agent-sessions', sessionId), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200
      })
    } catch {
      // 仍被占用就留着：下次启动时按「记录已不在」补删
    }
  }

  listEvents(sessionId: string, afterSeq = 0): AgentSessionEvent[] {
    return this.store.listAgentSessionEvents(sessionId, afterSeq)
  }

  /** 打开（或复用）一个项目/角色/界面的会话；有 nativeSessionId 时优先 resume。 */
  async open(input: OpenAgentSessionInput): Promise<AgentSession> {
    const runtimeId = input.runtimeId ?? 'cli_dsh'
    if (!AGENT_SESSION_RUNTIMES.includes(runtimeId as (typeof AGENT_SESSION_RUNTIMES)[number])) {
      throw new Error(
        `运行时 ${runtimeId} 暂不支持常驻 Agent 会话；当前支持：${AGENT_SESSION_RUNTIMES.join(', ')}`
      )
    }
    const surface = input.surface ?? 'panel'
    // 复用判定要带上 surface：同一个项目、角色、运行时，bot 和 panel 是两个原生会话，
    // 否则 Bot 的 JSON 回合和面板的自由对话会混进同一个会话（设计 §4.6）
    let existing = this.store
      .listAgentSessions(input.projectId)
      .find(
        (session) =>
          session.agentRole === input.agentRole &&
          session.runtimeId === runtimeId &&
          session.surface === surface &&
          session.status === 'active'
      )
    // 新建：同引擎已经在线的会话先结束（它仍留在列表里，之后可以续接），否则下面会直接复用它。
    // 那个会话还在回合中时拒绝新建：明说要新会话，就不能悄悄把话送进另一段对话。
    if (existing && input.fresh) {
      if (this.sendQueues.has(existing.id)) {
        throw new Error(`${runtimeId} 的会话「${existing.id}」还在回合中：等它结束再新建，或换一个引擎`)
      }
      this.close(existing.id)
      existing = undefined
    }
    // 绑定的模型或强度变了：常驻驱动在启动时就定下了这两项，继续复用会一直用旧值。
    // 关掉旧会话、下面新开一个（回合的上下文每次都重建，不丢事实）；回合进行中不动它。
    if (existing && !this.sendQueues.has(existing.id) && this.hasBindingChanged(existing, input)) {
      this.close(existing.id)
      existing = undefined
    }

    const record =
      existing ??
      this.store.createAgentSession({
        projectId: input.projectId,
        agentRole: input.agentRole,
        runtimeId,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null,
        surface
      })

    await this.ensureSession(
      record,
      input.modelOverride ?? record.modelOverride,
      input.effort ?? record.effort
    )
    const fresh = this.store.getAgentSession(record.id)!
    this.sessionsById.set(fresh.id, fresh)
    return fresh
  }

  /** 调用方指定了模型或强度，且和会话记录里的不一样（空串和 null 都算「用默认」） */
  private hasBindingChanged(record: AgentSession, input: OpenAgentSessionInput): boolean {
    if (input.modelOverride !== undefined && (input.modelOverride || null) !== (record.modelOverride || null)) {
      return true
    }
    return input.effort !== undefined && (input.effort || null) !== (record.effort || null)
  }

  /**
   * 发一条消息。同一个会话的多次 send 按调用顺序排队（驱动遇到并发会抛 busy），
   * 不同会话互不阻塞。
   */
  async send(
    sessionId: string,
    text: string,
    options: AgentSendOptions = {}
  ): Promise<AgentSessionSendResult> {
    const record = this.store.getAgentSession(sessionId)
    if (!record) {
      throw new Error(`Agent session not found: ${sessionId}`)
    }
    this.sessionsById.set(sessionId, record)
    const session = this.manager.get(sessionId) ?? (await this.ensureSession(record))
    const previous = this.sendQueues.get(sessionId) ?? Promise.resolve()
    const result = previous
      .catch(() => undefined) // 前一回合失败不能卡住后面的排队
      .then(() => this.runTurn(record, session, text, options))
    const tail = result.then(
      () => undefined,
      () => undefined
    )
    this.sendQueues.set(sessionId, tail)
    void tail.then(() => {
      // 没有下一个等待者时清掉链尾，避免 Map 无限增长
      if (this.sendQueues.get(sessionId) === tail) this.sendQueues.delete(sessionId)
    })
    return result
  }

  /** 一个回合：user 事件入流 → prompt → 事件走合并/用量记录 → 结束时清理 */
  private async runTurn(
    record: AgentSession,
    session: AgentSessionHandle,
    text: string,
    options: AgentSendOptions
  ): Promise<AgentSessionSendResult> {
    const sessionId = record.id
    const turn: TurnContext = {
      phase: options.phase ?? null,
      usage: null,
      thought: emptyBuffer(this.now()),
      text: emptyBuffer(this.now())
    }
    this.turns.set(sessionId, turn)
    // G6：用户自己说的话也进事件流，面板重开后能看到自己发过什么
    this.recordEvent(sessionId, 'user', { text })
    try {
      const promptOptions: AgentPromptOptions = {
        timeoutMs: options.timeoutMs,
        outputSchema: options.outputSchema,
        onEvent: options.onEvent
      }
      const result: AgentPromptResult = await session.prompt(text, promptOptions)
      // resume 型适配器在首条消息后才知道原生会话 id，落库供下次 resume
      const nativeSessionId = session.sessionId
      if (
        nativeSessionId &&
        nativeSessionId !== (record.nativeSessionId ?? '') &&
        record.status === 'active'
      ) {
        this.store.updateAgentSession(sessionId, { nativeSessionId })
      }
      // 驱动返回值里有用量用返回值的；没有就用 usage 事件里记住的那份（G8）
      const usage = result.usage ?? turn.usage
      return {
        stopReason: result.stopReason,
        text: result.text,
        usage: usage ?? null,
        modelUsed: this.models.get(sessionId) ?? null
      }
    } finally {
      this.endTurn(sessionId)
    }
  }

  /** 回合结束（含发送失败）：把合并缓冲冲掉、清掉回合上下文 */
  private endTurn(sessionId: string): void {
    this.flushBuffered('thought', sessionId)
    this.flushBuffered('text', sessionId)
    this.turns.delete(sessionId)
  }

  answerPermission(
    sessionId: string,
    requestId: number | string,
    optionId: string | null
  ): boolean {
    const key = `${sessionId}:${String(requestId)}`
    const resolve = this.permissionResolvers.get(key)
    if (!resolve) return false
    this.permissionResolvers.delete(key)
    this.recordEvent(sessionId, 'permission-answer', { requestId, optionId })
    resolve(optionId)
    return true
  }

  close(sessionId: string): void {
    this.manager.close(sessionId)
    // 回合中途关闭：缓冲里还没落库的增量先写进去
    this.flushBuffered('thought', sessionId)
    this.flushBuffered('text', sessionId)
    this.turns.delete(sessionId)
    this.models.delete(sessionId)
    this.sessionsById.delete(sessionId)
    const record = this.store.getAgentSession(sessionId)
    if (record && record.status !== 'closed') {
      this.store.updateAgentSession(sessionId, { status: 'closed' })
    }
  }

  async closeAndWait(sessionId: string, timeoutMs = 3_000): Promise<void> {
    const session = this.manager.get(sessionId)
    this.close(sessionId)
    await session?.waitForExit(timeoutMs)
  }

  closeAll(): void {
    this.manager.closeAll()
  }

  async closeAllAndWait(timeoutMs = 3_000): Promise<void> {
    await this.manager.closeAllAndWait(timeoutMs)
  }

  private async ensureSession(
    record: AgentSession,
    modelOverride: string | null = record.modelOverride,
    effort: string | null = record.effort
  ): Promise<AgentSessionHandle> {
    return this.manager.acquire(record.id, async () => {
      const workDir = join(this.options.dataDir, 'agent-sessions', record.id)
      mkdirSync(workDir, { recursive: true })
      const logPath = join(workDir, 'session.log')
      const onEvent = (event: AgentDriverEvent): void => this.handleSessionEvent(record.id, event)
      // bot 会话不传 onPermission：权限请求一律 cancelled；面板会话保持人工审批
      const onPermission =
        record.surface === 'bot'
          ? undefined
          : (request: DshPermissionRequest) => this.handlePermission(record.id, request)

      let session: AgentSessionHandle
      if (isSessionDriverRuntime(record.runtimeId)) {
        // 常驻驱动：dsh/mcode 走 ACP，codex 走 app-server，归哪种驱动只在 factory 决定
        const driverOptions: SessionDriverOptions = {
          workDir,
          modelOverride,
          effort,
          resumeSessionId: record.nativeSessionId,
          logPath,
          onEvent,
          onPermission
        }
        session = this.options.createSession
          ? this.options.createSession(driverOptions)
          : createSessionDriver(record.runtimeId, driverOptions)
      } else {
        const create =
          this.options.createCliSession ??
          ((sessionOptions: CliResumeSessionOptions) => new CliResumeSession(sessionOptions))
        session = create({
          runtimeId: record.runtimeId as CliResumeRuntimeId,
          workDir,
          resumeSessionId: record.nativeSessionId,
          modelOverride,
          effort,
          logPath,
          onEvent
        })
      }
      try {
        const started = await session.start()
        // 驱动启动时报告的模型记下来，作为 send 返回值里 modelUsed 的来源
        this.models.set(record.id, started.modelUsed ?? null)
        // resume 型适配器在无历史会话时返回空串，此时不要把空串写进库
        if (started.sessionId && started.sessionId !== record.nativeSessionId) {
          this.store.updateAgentSession(record.id, {
            nativeSessionId: started.sessionId,
            modelOverride,
            effort,
            status: 'active'
          })
        }
        return session
      } catch (error) {
        this.recordEvent(record.id, 'error', {
          message: error instanceof Error ? error.message : String(error)
        })
        this.store.updateAgentSession(record.id, { status: 'failed' })
        throw error
      }
    })
  }

  private handleSessionEvent(sessionId: string, event: AgentDriverEvent): void {
    // 阶段提示：不落库、不进 onEvent，转成 status 记录推给订阅者
    if (event.type === 'status') {
      this.pushStatus(sessionId, event.stage)
      return
    }
    const type = eventTypeOf(event)
    if (!type) return
    if (event.type === 'thought' || event.type === 'text') {
      const turn = this.turns.get(sessionId)
      if (!turn) {
        // 没有回合上下文（理论上不会发生）：退回逐片落库
        this.recordEvent(sessionId, type, event)
        return
      }
      // 界面要实时显示：推给订阅者仍然逐片；落库走合并缓冲（设计 §4.6）
      this.pushEvent(sessionId, type, event)
      this.appendBuffered(event.type, sessionId, event.text)
      return
    }
    if (event.type === 'usage') {
      // G8：用量事件照旧落库；当前回合记住它，回合结束放进返回值
      const turn = this.turns.get(sessionId)
      if (turn) turn.usage = normalizeUsage(event.usage)
    } else if (event.type === 'turn-end') {
      // 内容行要排在 turn-end 行之前：先冲缓冲，再落 turn-end
      this.flushBuffered('thought', sessionId)
      this.flushBuffered('text', sessionId)
    } else if (type === 'error' || event.type === 'closed') {
      // closed / error 也可能意味着回合中断：把缓冲冲掉（回合上下文由 send 的 finally 清）
      this.flushBuffered('thought', sessionId)
      this.flushBuffered('text', sessionId)
    }
    this.recordEvent(sessionId, type, event)
    if (event.type === 'turn-end') {
      // 推送完再清回合上下文，turn-end 这条记录才带得上阶段
      this.turns.delete(sessionId)
    }
  }

  /** 按 sessionId 找会话记录；内存 Map 没有就查库（close 之后的事件走这条路） */
  private recordOf(sessionId: string): AgentSession | null {
    return this.sessionsById.get(sessionId) ?? this.store.getAgentSession(sessionId)
  }

  private pushStatus(sessionId: string, stage: AgentDriverStage): void {
    if (this.statusListeners.size === 0) return
    const record = this.recordOf(sessionId)
    if (!record) return
    const status: AgentSessionStatusRecord = {
      sessionId,
      projectId: record.projectId,
      surface: record.surface,
      phase: this.turns.get(sessionId)?.phase ?? null,
      stage,
      at: this.now()
    }
    for (const listener of this.statusListeners) {
      try {
        listener(status)
      } catch {
        // 订阅方失败不能打断会话
      }
    }
  }

  /** 流式片段只推不落（落库走合并缓冲）；事件用递减的负数 seq 标记「未持久化」 */
  private pushEvent(sessionId: string, type: AgentSessionEventType, payload: unknown): void {
    if (this.listeners.size === 0) return
    const record = this.recordOf(sessionId)
    if (!record) return
    this.syntheticSeq -= 1
    const event: AgentSessionEvent = {
      id: '',
      sessionId,
      seq: this.syntheticSeq,
      type,
      payload,
      createdAt: new Date(this.now()).toISOString()
    }
    this.notify(sessionId, record, event)
  }

  private recordEvent(sessionId: string, type: AgentSessionEventType, payload: unknown): void {
    const event = this.store.appendAgentSessionEvent(sessionId, type, payload)
    const record = this.recordOf(sessionId)
    if (record) this.notify(sessionId, record, event)
  }

  private notify(sessionId: string, record: AgentSession, event: AgentSessionEvent): void {
    const phase = this.turns.get(sessionId)?.phase ?? null
    for (const listener of this.listeners) {
      try {
        listener({ sessionId, event, projectId: record.projectId, surface: record.surface, phase })
      } catch {
        // 订阅方失败不能打断会话
      }
    }
  }

  /** 追加一片增量；满 2 KB 或距上次落库超过 300 毫秒就写一行 */
  private appendBuffered(kind: 'thought' | 'text', sessionId: string, chunk: string): void {
    const turn = this.turns.get(sessionId)
    if (!turn) return
    const buffer = kind === 'thought' ? turn.thought : turn.text
    buffer.pending += chunk
    const elapsed = this.now() - buffer.lastFlushAt
    if (
      Buffer.byteLength(buffer.pending, 'utf-8') >= MERGE_MAX_BYTES ||
      elapsed >= MERGE_INTERVAL_MS
    ) {
      this.flushBuffered(kind, sessionId)
      return
    }
    if (!buffer.timer) {
      // 到点冲一次，避免长时间只有零星增量时内容一直压在内存里
      const timer = setTimeout(
        () => {
          buffer.timer = null
          this.flushBuffered(kind, sessionId)
        },
        Math.max(MERGE_INTERVAL_MS - elapsed, 1)
      )
      timer.unref()
      buffer.timer = timer
    }
  }

  /** 把缓冲写成一行 { text }；订阅者已经逐片收过，这里只落库不推送 */
  private flushBuffered(kind: 'thought' | 'text', sessionId: string): void {
    const turn = this.turns.get(sessionId)
    const buffer = turn ? (kind === 'thought' ? turn.thought : turn.text) : null
    if (!buffer) return
    if (buffer.timer) {
      clearTimeout(buffer.timer)
      buffer.timer = null
    }
    buffer.lastFlushAt = this.now()
    const text = buffer.pending
    if (!text) return
    buffer.pending = ''
    // seq 由 appendAgentSessionEvent 在事务里按会话递增；这里都是同步写，顺序不会乱
    this.store.appendAgentSessionEvent(sessionId, kind, { text })
  }

  private handlePermission(
    sessionId: string,
    request: DshPermissionRequest
  ): Promise<{ decision: 'allow'; optionId: string } | null> {
    this.recordEvent(sessionId, 'permission', request)
    return new Promise((resolve) => {
      const key = `${sessionId}:${String(request.requestId)}`
      const timer = setTimeout(() => {
        this.permissionResolvers.delete(key)
        resolve(null)
      }, PERMISSION_TIMEOUT_MS)
      timer.unref()
      this.permissionResolvers.set(key, (optionId) => {
        clearTimeout(timer)
        if (!optionId) {
          resolve(null)
          return
        }
        resolve({ decision: 'allow', optionId })
      })
    })
  }
}
