import type { AgentSession, AgentSessionEvent } from '@shared/contracts'
import type { OpenMemberContextSessionInput, TeamContinuityMode } from '@shared/team-context-contracts'
import type { ConversationRef, MemberContextSessionView, QuotedMessageRef } from '@shared/chat/contracts'
import type { AgentSessionSendResponse, SendState } from '@shared/chat/send-contract'
import type { QueuedInputReceipt } from '@shared/chat/input-queue'
import { ChatSendAttemptRegistry } from '@renderer/store/chat-send-attempts'

export const DIRECT_CONTEXT_KEY = 'direct' as const

export interface DirectMemberTarget {
  projectId: string
  memberId: string
  displayName: string
  role: string
  runtimeId: string
}

export type DirectSessionStatus = 'idle' | 'opening' | 'ready' | 'blocked'

export interface DirectChatState {
  generation: number
  target: DirectMemberTarget | null
  targetKey: string | null
  status: DirectSessionStatus
  session: AgentSession | null
  continuity: TeamContinuityMode | null
  notice: string | null
  error: string | null
  draft: string
  sending: boolean
  sendState: SendState
}

/** 预留给宿主二次核验与后续 clientRequestId 幂等接入的发送目标/generation 上下文 */
export interface DirectSendContext {
  projectId: string
  memberId: string
  sessionId: string
  targetKey: string
  generation: number
  clientRequestId: string
  quotedMessageRef?: QuotedMessageRef | null
  replyToId?: string | null
}

export interface DirectChatControllerDeps {
  openMemberContext: (input: OpenMemberContextSessionInput) => Promise<MemberContextSessionView>
  events: (sessionId: string) => Promise<AgentSessionEvent[]>
  send: (sessionId: string, text: string, context: DirectSendContext) => Promise<AgentSessionSendResponse>
  /** 非阻塞入队：会话已有在途回合时把输入交给宿主队列，立即返回回执 */
  enqueue?: (sessionId: string, text: string, context: DirectSendContext) => Promise<QueuedInputReceipt>
  onHistory?: (sessionId: string, history: AgentSessionEvent[]) => void
  onTranscriptReset?: () => void
  onSendPhase?: (sessionId: string, phase: 'start' | 'end') => void
}

export type DirectOpenResolution =
  | { ok: true; session: AgentSession; continuity: TeamContinuityMode; notice: string | null; summaryText: string | null }
  | { ok: false; continuity: 'blocked'; error: string }

export type DirectSendResult =
  | { sent: true }
  | { sent: false; reason: 'not_ready' | 'target_mismatch' | 'empty' | 'failed' | 'uncertain'; error?: string }

export type DirectEnqueueResult =
  | { enqueued: true; receipt: QueuedInputReceipt }
  | { enqueued: false; reason: 'not_ready' | 'target_mismatch' | 'empty' | 'failed' | 'uncertain'; error?: string }

export function directTargetKey(target: { projectId: string; memberId: string } | null | undefined): string | null {
  if (!target || !target.projectId || !target.memberId) return null
  return `direct:${target.projectId}:${target.memberId}`
}

export function buildDirectPanelConversation(
  target: DirectMemberTarget | null,
  session: AgentSession | null
): ConversationRef | null {
  if (!target) return null
  return {
    kind: 'member_direct',
    projectId: target.projectId,
    memberId: target.memberId,
    conversationId: `direct:${target.projectId}:${target.memberId}`,
    ...(session ? { explicitSessionId: session.id } : {})
  }
}

export function resolveDirectTarget(
  memberChat: DirectMemberTarget | null,
  projectId: string | null
): DirectMemberTarget | null {
  if (!memberChat || !projectId || memberChat.projectId !== projectId) return null
  return memberChat
}

/** 默认恢复绝不携带 fresh；只有用户在私聊界面显式新建时才传 fresh: true */
export function buildOpenMemberContextInput(
  target: DirectMemberTarget,
  options?: { fresh?: boolean }
): OpenMemberContextSessionInput {
  const base = {
    projectId: target.projectId,
    memberId: target.memberId,
    contextKey: DIRECT_CONTEXT_KEY
  }
  return options?.fresh === true ? { ...base, fresh: true } : base
}

export function interpretDirectOpenResult(
  result: MemberContextSessionView,
  target: DirectMemberTarget
): DirectOpenResolution {
  if (result.continuity.continuityMode === 'blocked' || !result.session) {
    const reason = result.continuity.reason || ''
    const message = reason === 'PROJECT_PAUSED'
      ? '项目已暂停，历史记录仍可查阅，恢复项目后可继续对话'
      : reason === 'PROJECT_ARCHIVED'
        ? '项目已归档，仅可查阅历史记录'
        : reason === 'MEMBER_INVALID_OR_INACTIVE'
          ? '该成员已停用或不可用，仅可查阅历史记录'
          : result.continuity.nextAction || '当前暂时无法继续该私聊'
    return { ok: false, continuity: 'blocked', error: `无法打开与 ${target.displayName} 的私聊：${message}` }
  }
  const session = result.session
  if (session.projectId !== target.projectId || session.purpose !== 'interactive') {
    return {
      ok: false,
      continuity: 'blocked',
      error: `无法打开与 ${target.displayName} 的私聊：返回会话不属于当前项目私聊上下文，已拒绝接入任务 Run 会话`
    }
  }
  const continuity = result.continuity.continuityMode
  const notice =
    continuity === 'rebuilt'
      ? `已按工作摘要重建上下文（rebuilt）：与 ${target.displayName} 的原生线程未能直接恢复，新回合将附带当前来源摘要。`
      : null
  return {
    ok: true,
    session,
    continuity,
    notice,
    summaryText: result.summaryText
  }
}

export function directContinuityLabel(continuity: TeamContinuityMode | null, status: DirectSessionStatus): string {
  if (status === 'opening') return '正在恢复…'
  if (status === 'blocked' || continuity === 'blocked') return '已阻塞'
  switch (continuity) {
    case 'live':
      return '在线私聊'
    case 'resumed':
      return '已续接原会话'
    case 'rebuilt':
      return '已按摘要重建'
    case 'evidence_only':
      return '仅历史可查'
    default:
      return '未连接'
  }
}

export function directErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

export function createInitialDirectChatState(generation = 0): DirectChatState {
  return {
    generation,
    target: null,
    targetKey: null,
    status: 'idle',
    session: null,
    continuity: null,
    notice: null,
    error: null,
    draft: '',
    sending: false,
    sendState: 'draft'
  }
}

/**
 * 成员私聊绑定控制器（纯 TS，供 AgentSessionPanel 与纯函数测试共用）：
 * - open 默认 openMemberContext(contextKey='direct')，绝不 fresh:true；显式 fresh 才传 fresh:true；
 * - generation + targetKey 双重校验：open/events/send 的迟到响应不会覆盖新目标；
 * - 切换成员立即清空当前 session（阻断向旧成员会话误投），草稿按 direct target 键隔离保存；
 * - blocked / rebuilt 原样转为可见 error / notice，绝不回退到 task_run 或其他会话。
 */
export class DirectChatSessionController {
  private state: DirectChatState = createInitialDirectChatState()
  private generationSeq = 0
  private readonly drafts = new Map<string, string>()
  private readonly sendAttempts = new ChatSendAttemptRegistry()
  private lastAttemptPayload: { text: string; quotedMessageRef: QuotedMessageRef | null; replyToId: string | null } | null = null
  private readonly listeners = new Set<(state: DirectChatState) => void>()
  private disposed = false

  constructor(private readonly deps: DirectChatControllerDeps) {}

  getState(): DirectChatState {
    return this.state
  }

  subscribe(listener: (state: DirectChatState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.disposed = true
    this.generationSeq += 1
    this.listeners.clear()
  }

  /** React StrictMode 会先卸再挂同一控制器；重新挂载后必须恢复，否则跟进会停在正在启动。 */
  revive(): void {
    this.disposed = false
  }

  /** 离开 direct 模式或显式打开其他会话时调用：立即使所有在途 direct 请求失效 */
  reset(): void {
    this.generationSeq += 1
    if (this.disposed) return
    this.emit(createInitialDirectChatState(this.generationSeq))
  }

  private isCurrent(generation: number, key: string): boolean {
    return (
      !this.disposed &&
      this.generationSeq === generation &&
      this.state.generation === generation &&
      this.state.targetKey === key
    )
  }

  private emit(next: DirectChatState): void {
    if (this.disposed) return
    this.state = next
    for (const listener of [...this.listeners]) listener(next)
  }

  private patch(patch: Partial<DirectChatState>): void {
    this.emit({ ...this.state, ...patch })
  }

  setDraft(value: string): void {
    if (this.disposed) return
    const key = this.state.targetKey
    if (!key) return
    this.drafts.set(key, value)
    if (this.state.draft !== value) {
      this.patch({
        draft: value,
        ...(this.state.sendState === 'uncertain' || this.state.sendState === 'completed'
          ? { sendState: 'draft' as const, error: null }
          : {})
      })
    }
  }

  /** 宿主侧改名/结束会话后同步当前 direct 会话记录，不触发重新 open */
  updateSession(next: AgentSession): void {
    if (this.disposed || this.state.session?.id !== next.id) return
    this.patch({ session: next })
  }

  async open(target: DirectMemberTarget, options?: { fresh?: boolean; historyOnly?: boolean }): Promise<void> {
    if (this.disposed) return
    const key = directTargetKey(target)
    if (!key) return

    const prevKey = this.state.targetKey
    if (prevKey) this.drafts.set(prevKey, this.state.draft)
    const generation = ++this.generationSeq
    const nextDraft = this.drafts.get(key) ?? ''

    // 同步清空 session：新会话就绪前 send 一律拒绝，不会落到上一个成员 sessionId
    this.emit({
      generation,
      target,
      targetKey: key,
      status: options?.historyOnly ? 'idle' : 'opening',
      session: null,
      continuity: null,
      notice: null,
      error: null,
      draft: nextDraft,
      sending: false,
      sendState: 'draft'
    })
    this.deps.onTranscriptReset?.()

    if (options?.historyOnly) return

    let result: MemberContextSessionView
    try {
      result = await this.deps.openMemberContext(buildOpenMemberContextInput(target, options))
    } catch (err) {
      if (!this.isCurrent(generation, key)) return
      this.patch({
        status: 'blocked',
        session: null,
        continuity: 'blocked',
        error: `无法打开与 ${target.displayName} 的私聊：${directErrorMessage(err)}`,
        sending: false
      })
      return
    }
    if (!this.isCurrent(generation, key)) return

    const resolved = interpretDirectOpenResult(result, target)
    if (!resolved.ok) {
      this.patch({
        status: 'blocked',
        session: null,
        continuity: resolved.continuity,
        notice: null,
        error: resolved.error,
        sending: false
      })
      return
    }

    this.patch({
      status: 'ready',
      session: resolved.session,
      continuity: resolved.continuity,
      notice: resolved.notice,
      error: null,
      sending: false
    })

    const sessionId = resolved.session.id
    try {
      const history = await this.deps.events(sessionId)
      if (!this.isCurrent(generation, key) || this.state.session?.id !== sessionId) return
      this.deps.onHistory?.(sessionId, history)
    } catch (err) {
      if (!this.isCurrent(generation, key) || this.state.session?.id !== sessionId) return
      this.patch({ error: directErrorMessage(err) })
    }
  }

  /**
   * 非阻塞入队：会话已有在途回合时调用，把输入交给宿主队列并立即返回回执。
   * 草稿只在拿到回执后清空；幂等键沿用 ChatSendAttemptRegistry，入队成功即退休。
   */
  async enqueueInput(quotedMessageRef?: QuotedMessageRef | null, replyToId?: string | null): Promise<DirectEnqueueResult> {
    const state = this.state
    const target = state.target
    const session = state.session
    const key = state.targetKey
    if (this.disposed || !target || !session || !key || state.status !== 'ready') {
      return { enqueued: false, reason: 'not_ready' }
    }
    if (state.sendState === 'uncertain') {
      return { enqueued: false, reason: 'uncertain', error: state.error ?? undefined }
    }
    if (session.purpose !== 'interactive' || session.projectId !== target.projectId) {
      return { enqueued: false, reason: 'target_mismatch' }
    }
    const text = state.draft.trim()
    if (!text) return { enqueued: false, reason: 'empty' }
    if (!this.deps.enqueue) {
      return { enqueued: false, reason: 'failed', error: '当前宿主不支持排队输入' }
    }
    const activeQuote = quotedMessageRef ?? null
    const activeReplyToId = replyToId ?? null
    const fingerprint = JSON.stringify({ text, quotedMessageRef: activeQuote, replyToId: activeReplyToId })
    const attempt = this.sendAttempts.resolve(key, fingerprint, 'agent')
    const context: DirectSendContext = {
      projectId: target.projectId,
      memberId: target.memberId,
      sessionId: session.id,
      targetKey: key,
      generation: state.generation,
      clientRequestId: attempt.clientRequestId,
      ...(activeQuote ? { quotedMessageRef: activeQuote } : {}),
      ...(activeReplyToId ? { replyToId: activeReplyToId } : {})
    }
    try {
      const receipt = await this.deps.enqueue(session.id, text, context)
      this.sendAttempts.complete(key, attempt.clientRequestId)
      const bucketDraft = this.drafts.get(key) ?? ''
      const remaining =
        bucketDraft.trim() === text
          ? ''
          : bucketDraft.startsWith(text)
            ? bucketDraft.slice(text.length).replace(/^\n/, '')
            : bucketDraft
      this.drafts.set(key, remaining)
      if (this.isCurrent(state.generation, key)) {
        this.patch({ draft: remaining, error: null })
      }
      return { enqueued: true, receipt }
    } catch (err) {
      const message = directErrorMessage(err)
      if (this.isCurrent(state.generation, key)) this.patch({ error: message })
      return { enqueued: false, reason: 'failed', error: message }
    }
  }

  async send(reconcile = false, quotedMessageRef?: QuotedMessageRef | null, replyToId?: string | null): Promise<DirectSendResult> {
    const initial = this.state
    if (!reconcile && initial.target && initial.status === 'idle' && initial.draft.trim()) {
      const opening = this.open(initial.target)
      const generation = this.state.generation
      await opening
      if (this.state.generation !== generation || this.state.draft !== initial.draft) {
        return { sent: false, reason: 'not_ready' }
      }
    }
    const state = this.state
    const target = state.target
    const session = state.session
    const key = state.targetKey
    const generation = state.generation
    if (this.disposed || !target || !session || !key || state.status !== 'ready' || state.sending) {
      return { sent: false, reason: 'not_ready' }
    }
    if (state.sendState === 'uncertain' && !reconcile) {
      return { sent: false, reason: 'uncertain', error: state.error ?? undefined }
    }
    if (session.purpose !== 'interactive' || session.projectId !== target.projectId) {
      return { sent: false, reason: 'target_mismatch' }
    }
    const existingAttempt = reconcile ? this.sendAttempts.get(key) : null
    if (reconcile && (!existingAttempt || !this.lastAttemptPayload || state.sendState !== 'uncertain')) {
      return { sent: false, reason: 'failed', error: '没有可核对的未确认请求' }
    }
    const activeQuote = existingAttempt ? (this.lastAttemptPayload?.quotedMessageRef ?? null) : (quotedMessageRef ?? null)
    const activeReplyToId = existingAttempt ? (this.lastAttemptPayload?.replyToId ?? null) : (replyToId ?? null)
    const text = existingAttempt ? (this.lastAttemptPayload?.text ?? '') : state.draft.trim()
    if (!text) return { sent: false, reason: 'empty' }

    const fingerprint = JSON.stringify({ text, quotedMessageRef: activeQuote, replyToId: activeReplyToId })
    const attempt = existingAttempt ?? this.sendAttempts.resolve(key, fingerprint, 'agent')
    if (!existingAttempt) this.lastAttemptPayload = { text, quotedMessageRef: activeQuote, replyToId: activeReplyToId }
    if (!reconcile) {
      this.drafts.set(key, '')
      this.patch({ draft: '', sending: true, sendState: 'sending', error: null })
    } else {
      this.patch({ sending: true, sendState: 'sending', error: null })
    }
    const context: DirectSendContext = {
      projectId: target.projectId,
      memberId: target.memberId,
      sessionId: session.id,
      targetKey: key,
      generation,
      clientRequestId: attempt.clientRequestId,
      ...(activeQuote ? { quotedMessageRef: activeQuote } : {}),
      ...(activeReplyToId ? { replyToId: activeReplyToId } : {})
    }
    const restoreDraft = (error: string, sendState: SendState): void => {
      if (reconcile) {
        if (this.isCurrent(generation, key)) this.patch({ sending: false, error, sendState })
        return
      }
      const bucketDraft = this.drafts.get(key) ?? ''
      const restored = bucketDraft.trim() ? `${text}\n${bucketDraft}` : text
      this.drafts.set(key, restored)
      if (this.isCurrent(generation, key)) {
        this.patch({ sending: false, draft: restored, error, sendState })
      }
    }
    this.deps.onSendPhase?.(session.id, 'start')
    try {
      const response = await this.deps.send(session.id, text, context)
      if (response.sendState === 'uncertain') {
        try {
          const history = await this.deps.events(session.id)
          if (this.isCurrent(generation, key)) this.deps.onHistory?.(session.id, history)
        } catch {
          // 原请求仍未确认时保留 uncertain；历史刷新失败不改变请求账本状态。
        }
        restoreDraft(response.message, 'uncertain')
        return { sent: false, reason: 'uncertain', error: response.message }
      }
      this.sendAttempts.complete(key, attempt.clientRequestId)
      if (reconcile) {
        const currentDraft = this.drafts.get(key) ?? ''
        const remaining = currentDraft.startsWith(text)
          ? currentDraft.slice(text.length).replace(/^\n/, '')
          : currentDraft
        this.drafts.set(key, remaining)
        if (this.isCurrent(generation, key)) {
          this.patch({ sending: false, sendState: 'completed', draft: remaining })
        }
      } else if (this.isCurrent(generation, key)) {
        this.patch({ sending: false, sendState: 'completed' })
      }
      return { sent: true }
    } catch (err) {
      const message = directErrorMessage(err)
      restoreDraft(message, 'failed')
      return { sent: false, reason: 'failed', error: message }
    } finally {
      this.deps.onSendPhase?.(session.id, 'end')
    }
  }
}
