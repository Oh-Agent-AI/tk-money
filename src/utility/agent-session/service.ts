import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentRole,
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventType,
  RuntimeProviderId
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import {
  DshAcpSession,
  type DshAcpSessionOptions,
  type DshPermissionRequest,
  type DshSessionEvent
} from '../runtime/dsh-acp-client'
import {
  CliResumeSession,
  CLI_RESUME_RUNTIMES,
  type CliResumeRuntimeId,
  type CliResumeSessionOptions
} from './cli-resume-session'
import { DshSessionManager } from './session-manager'
import type { AgentSessionHandle } from './session-handle'

export interface OpenAgentSessionInput {
  projectId: string
  agentRole: AgentRole
  runtimeId?: RuntimeProviderId
  modelOverride?: string | null
  effort?: string | null
}

export interface AgentSessionEventRecord {
  sessionId: string
  event: AgentSessionEvent
}

export type AgentSessionEventListener = (record: AgentSessionEventRecord) => void

/** 支持常驻 Agent 会话的运行时：DSH 走 ACP，zcode/mcode 走 CLI resume 适配器 */
export const AGENT_SESSION_RUNTIMES = ['cli_dsh', ...CLI_RESUME_RUNTIMES] as const

export interface AgentSessionServiceOptions {
  dataDir: string
  idleTimeoutMs?: number
  /** 测试注入（DSH ACP） */
  createSession?: (options: DshAcpSessionOptions) => DshAcpSession
  /** 测试注入（zcode/mcode resume 适配器） */
  createCliSession?: (options: CliResumeSessionOptions) => CliResumeSession
}

const PERMISSION_TIMEOUT_MS = 5 * 60_000

function eventTypeOf(event: DshSessionEvent): AgentSessionEventType | null {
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
  }
}

/**
 * 会话服务：DB 会话记录 + 常驻进程（或 resume 型适配器）+ 事件落库 + 权限审批。
 *
 * 职责边界：
 * - 进程与多轮由 `DshAcpSession`（ACP 常驻）/ `CliResumeSession`（按消息一进程）负责，
 *   复用与空闲回收由 `DshSessionManager` 负责；
 * - 持久化与重放由 `AdeStore` 负责；
 * - IPC / UI 只订阅 `onEvent` 并调用 `answerPermission`。
 */
export class AgentSessionService {
  private readonly manager: DshSessionManager
  private readonly listeners = new Set<AgentSessionEventListener>()
  private readonly permissionResolvers = new Map<
    string,
    (optionId: string | null) => void
  >()

  constructor(
    private readonly store: AdeStore,
    private readonly options: AgentSessionServiceOptions
  ) {
    this.manager = new DshSessionManager(options.idleTimeoutMs ?? 10 * 60_000)
  }

  onEvent(listener: AgentSessionEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  listSessions(projectId: string): AgentSession[] {
    return this.store.listAgentSessions(projectId)
  }

  listEvents(sessionId: string, afterSeq = 0): AgentSessionEvent[] {
    return this.store.listAgentSessionEvents(sessionId, afterSeq)
  }

  /** 打开（或复用）一个项目/角色的会话；有 nativeSessionId 时优先 resume。 */
  async open(input: OpenAgentSessionInput): Promise<AgentSession> {
    const runtimeId = input.runtimeId ?? 'cli_dsh'
    if (!AGENT_SESSION_RUNTIMES.includes(runtimeId as (typeof AGENT_SESSION_RUNTIMES)[number])) {
      throw new Error(
        `运行时 ${runtimeId} 暂不支持常驻 Agent 会话；当前支持：${AGENT_SESSION_RUNTIMES.join(', ')}`
      )
    }
    const existing = this.store
      .listAgentSessions(input.projectId)
      .find(
        (session) =>
          session.agentRole === input.agentRole &&
          session.runtimeId === runtimeId &&
          session.status === 'active'
      )

    const record =
      existing ??
      this.store.createAgentSession({
        projectId: input.projectId,
        agentRole: input.agentRole,
        runtimeId,
        modelOverride: input.modelOverride ?? null,
        effort: input.effort ?? null
      })

    await this.ensureSession(
      record,
      input.modelOverride ?? record.modelOverride,
      input.effort ?? record.effort
    )
    return this.store.getAgentSession(record.id)!
  }

  async send(
    sessionId: string,
    text: string,
    options: { timeoutMs?: number } = {}
  ): Promise<{ stopReason: string; text: string }> {
    const record = this.store.getAgentSession(sessionId)
    if (!record) {
      throw new Error(`Agent session not found: ${sessionId}`)
    }
    const session = this.manager.get(sessionId) ?? (await this.ensureSession(record))
    const result = await session.prompt(text, options)
    // resume 型适配器在首条消息后才知道原生会话 id，落库供下次 resume
    const nativeSessionId = session.sessionId
    if (
      nativeSessionId &&
      nativeSessionId !== (record.nativeSessionId ?? '') &&
      record.status === 'active'
    ) {
      this.store.updateAgentSession(sessionId, { nativeSessionId })
    }
    return result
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
      const onEvent = (event: DshSessionEvent): void => this.handleSessionEvent(record.id, event)

      let session: AgentSessionHandle
      if (record.runtimeId === 'cli_dsh') {
        const create =
          this.options.createSession ??
          ((sessionOptions: DshAcpSessionOptions) => new DshAcpSession(sessionOptions))
        session = create({
          workDir,
          modelOverride,
          effort,
          resumeSessionId: record.nativeSessionId,
          logPath,
          onEvent,
          onPermission: (request) => this.handlePermission(record.id, request)
        })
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

  private handleSessionEvent(sessionId: string, event: DshSessionEvent): void {
    const type = eventTypeOf(event)
    if (type) {
      this.recordEvent(sessionId, type, event)
    }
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

  private recordEvent(sessionId: string, type: AgentSessionEventType, payload: unknown): void {
    const event = this.store.appendAgentSessionEvent(sessionId, type, payload)
    for (const listener of this.listeners) {
      try {
        listener({ sessionId, event })
      } catch {
        // 订阅方失败不能打断会话
      }
    }
  }
}
