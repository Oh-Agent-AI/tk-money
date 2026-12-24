import { displayManagerName } from '../../shared/bot-profile'
import type { AgentSessionEvent, BotMessage, BotMessageKind } from '../../shared/contracts'
import {
  assertNever,
  type ChatBlock,
  type ChatMessage,
  type ChatTurnAnchor,
  type MessageAuthor,
  type QuotedMessageRef,
  type QuotedMessageRefView
} from '../../shared/chat/contracts'
import type { TaskHandoffRecordView } from '../../shared/d5d-handoff-contracts'
import type { TaskTimelineItemView } from '../../shared/team-contracts'
import type { WorkerMessageArtifactRef } from '../../shared/worker-collaboration-contracts'

export interface ProjectorMemberInfo {
  kind: 'user' | 'manager' | 'agent'
  displayName: string
  status?: string
}

export interface RuntimePermissionMeta {
  state: 'pending' | 'answered' | 'expired' | 'cancelled'
  decision: string | null
}

export interface ProjectorContext {
  projectId: string
  conversationId: string
  linkedBotMessages: Readonly<Record<string, BotMessage>>
  linkedHandoffs: Readonly<Record<string, TaskHandoffRecordView>>
  quotes?: Readonly<Record<string, QuotedMessageRefView>>
  botQuotedRefs?: Readonly<Record<string, QuotedMessageRef>>
  members?: Readonly<Record<string, ProjectorMemberInfo>>
  defaultUserMemberId?: string | null
  managerMemberId?: string | null
  session?: {
    memberId: string | null
    displayName?: string | null
    status?: string
    taskId?: string | null
    runId?: string | null
  }
  runtimePermissions?: Readonly<Record<string, RuntimePermissionMeta>>
  permissionTitles?: Readonly<Record<string, string>>
  handoffIdBySourceKey?: Readonly<Record<string, string>>
}

export interface TeamMessageFact {
  id: string
  seq: number
  revision: number
  createdAt: string
  body: string | null
  sourceKind: string
  sourceId: string | null
  mode: string
  originSurface: string
  authorMemberId: string | null
  authorKindSnapshot?: string | null
  authorNameSnapshot?: string | null
  audience?: import('../../shared/orchestrator-audience').MessageAudience
  replyToId: string | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  artifactRefs: WorkerMessageArtifactRef[]
  quotedMessageRef?: QuotedMessageRef | null
  handoffId?: string | null
}

export function runtimePermissionKey(sessionId: string, requestId: string | number): string {
  return `${sessionId}::${String(requestId)}`
}

export function parseQuotedMessageRef(value: unknown): QuotedMessageRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.sourceKind !== 'team_message') return null
  if (typeof raw.messageId !== 'string' || !raw.messageId.trim()) return null
  if (typeof raw.projectId !== 'string' || !raw.projectId.trim()) return null
  return { sourceKind: 'team_message', messageId: raw.messageId.trim(), projectId: raw.projectId.trim() }
}

export function unauthorizedQuotedView(messageId: string): QuotedMessageRefView {
  return {
    messageId,
    authorized: false,
    authorLabel: null,
    excerpt: null,
    taskId: null
  }
}

const BOT_CARD_FALLBACK_TEXT: Record<Exclude<BotMessageKind, 'text'>, string> = {
  plan: '计划卡片原记录不存在或当前不可见',
  progress: '进度卡片原记录不存在或当前不可见',
  needs_you: '待确认卡片原记录不存在或当前不可见',
  report: '报告原记录不存在或当前不可见',
  retro: '复盘原记录不存在或当前不可见',
  summary: '摘要原记录不存在或当前不可见',
  work_order: '工单确认卡原记录不存在或当前不可见'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function padSeq(seq: number): string {
  return String(seq).padStart(12, '0')
}

function textOfPayload(payload: unknown): string {
  if (!isRecord(payload)) return ''
  return typeof payload.text === 'string' ? payload.text : ''
}

export function sanitizePublicLabel(value: unknown, fallback: string, maxChars = 120): string {
  const raw = typeof value === 'string' ? value : fallback
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已脱敏]')
    .replace(/\b(api[_-]?key|access[_-]?token|token|secret|password)\s*[=:]\s*[^\s,;]+/gi, '$1=[已脱敏]')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(cleaned || fallback)
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('')
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/**
 * 从事件 payload 读取回合归属锚点。真实落库在无回合上下文时不写任何锚点字段，
 * 因此这里必须容忍完全缺失（返回 null），不能假定额外字段一定存在。
 */
function payloadTurnAnchor(payload: Record<string, unknown>): ChatTurnAnchor | null {
  const turnId = nonEmptyString(payload.turnId)
  const attemptId = nonEmptyString(payload.attemptId)
  const rawAttribution = payload.attribution
  const attribution: 'known' | 'unknown' | null =
    rawAttribution === 'known' || rawAttribution === 'unknown' ? rawAttribution : null
  if (!turnId && !attemptId && attribution === null) return null
  return {
    turnId,
    attemptId,
    attribution: attribution === 'known' ? 'known' : 'unknown'
  }
}

function snapshotKind(value: unknown): 'user' | 'manager' | 'agent' | null {
  return value === 'user' || value === 'manager' || value === 'agent' ? value : null
}

export class ChatMessageProjector {
  projectBotMessage(message: BotMessage, context: ProjectorContext): ChatMessage {
    const members = context.members ?? {}
    const userMemberId = context.defaultUserMemberId ?? null
    const author: MessageAuthor =
      message.role === 'user'
        ? (() => {
            const m = userMemberId ? members[userMemberId] : undefined
            return {
              kind: 'user' as const,
              memberId: userMemberId,
              displayName: m?.displayName || '用户',
              currentDisplayName: m?.displayName ?? null,
              canInspectProfile: Boolean(userMemberId && m)
            }
          })()
        : (() => {
            const managerId = context.managerMemberId !== undefined
              ? context.managerMemberId
              : (Object.keys(members).find((id) => members[id]?.kind === 'manager') ?? null)
            const m = managerId ? members[managerId] : undefined
            return {
              kind: 'manager' as const,
              memberId: m ? managerId : null,
              displayName: displayManagerName(m?.displayName),
              currentDisplayName: m ? displayManagerName(m.displayName) : null,
              canInspectProfile: Boolean(managerId && m)
            }
          })()

    const baseBlocks = context.linkedBotMessages[message.id]
      ? this.botBlocks(message.kind, message.id, message.text, context)
      : [{ kind: 'status', text: BOT_CARD_FALLBACK_TEXT[message.kind as Exclude<BotMessageKind, 'text'>] ?? '原消息当前不可见' } as ChatBlock]
    const quoteRef = context.botQuotedRefs?.[message.id] ?? null
    const quotedView = quoteRef ? this.resolveQuoteView(quoteRef, context) : null
    const blocks: ChatBlock[] = quotedView
      ? [{ kind: 'quoted_message', quote: quotedView }, ...baseBlocks]
      : baseBlocks

    return {
      id: message.id,
      projectId: message.projectId,
      conversationId: context.conversationId,
      seq: null,
      orderKey: `${message.createdAt}|bot:${message.id}`,
      revision: 1,
      author,
      createdAt: message.createdAt,
      replyToId: null,
      audience: message.audience,
      quotedRef: quotedView,
      mentionIds: [],
      taskId: message.taskId,
      runId: message.runId,
      blocks,
      source: { kind: 'bot_message', id: message.id }
    }
  }

  projectTeamMessage(fact: TeamMessageFact, context: ProjectorContext): ChatMessage {
    const author = this.resolveTeamAuthor(fact, context)
    const blocks: ChatBlock[] = []

    const quoteView = this.resolveQuoteView(fact.quotedMessageRef ?? null, context)
    if (quoteView) blocks.push({ kind: 'quoted_message', quote: quoteView })

    if (fact.sourceKind === 'bot_message' && fact.sourceId) {
      const original = context.linkedBotMessages[fact.sourceId]
      if (original && original.projectId === context.projectId) {
        blocks.push(...this.botBlocks(original.kind, original.id, original.text, context))
      } else if (fact.body) {
        blocks.push({ kind: 'text', text: fact.body, format: 'markdown' })
      } else {
        blocks.push({ kind: 'status', text: '原管家消息不存在或当前不可见' })
      }
    } else if (fact.sourceKind === 'message' || fact.sourceKind === 'quote') {
      if (fact.body && fact.body.length > 0) {
        blocks.push({ kind: 'text', text: fact.body, format: 'markdown' })
      }
    } else if (fact.handoffId || fact.sourceKind === 'handoff') {
      const handoffId = fact.handoffId ?? fact.sourceId ?? ''
      if (handoffId && context.linkedHandoffs[handoffId]) {
        blocks.push({ kind: 'handoff', handoffId })
      } else {
        blocks.push({ kind: 'status', text: fact.body || '交接卡片原记录不存在或当前不可见' })
      }
    } else if (fact.body) {
      blocks.push({ kind: 'status', text: fact.body })
    }

    if (fact.handoffId && !blocks.some((b) => b.kind === 'handoff')) {
      if (context.linkedHandoffs[fact.handoffId]) {
        blocks.push({ kind: 'handoff', handoffId: fact.handoffId })
      }
    }

    if (fact.artifactRefs.length > 0) {
      blocks.push({ kind: 'artifact_refs', refs: fact.artifactRefs })
    }

    if (blocks.length === 0) {
      blocks.push({ kind: 'status', text: '（无可见内容）' })
    }

    return {
      id: fact.id,
      projectId: context.projectId,
      conversationId: context.conversationId,
      seq: fact.seq,
      orderKey: `${fact.createdAt}|seq:${padSeq(fact.seq)}|${fact.id}`,
      revision: fact.revision,
      author,
      createdAt: fact.createdAt,
      replyToId: fact.replyToId,
      audience: fact.audience,
      quotedRef: quoteView,
      mentionIds: [...fact.mentionIds],
      taskId: fact.taskId,
      runId: fact.runId,
      blocks,
      source: { kind: 'team_message', id: fact.id }
    }
  }

  projectAgentSessionEvent(event: AgentSessionEvent, context: ProjectorContext): ChatMessage | null {
    if (!Number.isInteger(event.seq) || event.seq < 1) return null

    const payload = isRecord(event.payload) ? event.payload : {}
    const turnAnchor = payloadTurnAnchor(payload)
    const sessionMember = context.session?.memberId
      ? context.members?.[context.session.memberId]
      : undefined
    const sessionAuthor: MessageAuthor = {
      kind: sessionMember?.kind ?? (context.session?.memberId ? 'agent' : 'manager'),
      memberId: context.session?.memberId ?? null,
      displayName:
        sessionMember?.displayName ||
        context.session?.displayName ||
        (context.session?.memberId ? 'Agent' : '管家'),
      currentDisplayName: sessionMember?.displayName ?? null,
      canInspectProfile: Boolean(context.session?.memberId && sessionMember)
    }
    const systemAuthor: MessageAuthor = { kind: 'system', displayName: '系统' }
    const defaultUserMemberId = context.defaultUserMemberId ?? null
    const userMember = defaultUserMemberId ? context.members?.[defaultUserMemberId] : undefined
    const userAuthor: MessageAuthor = {
      kind: 'user',
      memberId: defaultUserMemberId,
      displayName: userMember?.displayName || '用户',
      currentDisplayName: userMember?.displayName ?? null,
      canInspectProfile: Boolean(defaultUserMemberId && userMember)
    }

    let author: MessageAuthor = sessionAuthor
    let blocks: ChatBlock[] = []
    let quotedView: QuotedMessageRefView | null = null

    switch (event.type) {
      case 'user': {
        author = userAuthor
        const ref = parseQuotedMessageRef(payload.quotedMessageRef) ??
          parseQuotedMessageRef(payload.quotedRef) ??
          parseQuotedMessageRef(isRecord(payload.metadata) ? payload.metadata.quotedMessageRef : null)
        quotedView = this.resolveQuoteView(ref, context)
        if (quotedView) blocks.push({ kind: 'quoted_message', quote: quotedView })
        const text = textOfPayload(payload)
        if (text) blocks.push({ kind: 'text', text, format: 'plain' })
        if (blocks.length === 0) return null
        break
      }
      case 'text': {
        const text = textOfPayload(payload)
        if (!text) return null
        blocks = [{ kind: 'text', text, format: 'markdown' }]
        break
      }
      case 'thought': {
        const text = textOfPayload(payload)
        if (!text) return null
        blocks = [{ kind: 'thought', text, collapsedByDefault: true }]
        break
      }
      case 'tool': {
        const toolId = nonEmptyString(payload.id) ?? nonEmptyString(payload.toolCallId) ?? event.id
        blocks = [{
          kind: 'tool_activity',
          sourceKind: 'agent_session',
          sourceId: event.id,
          toolId,
          label: sanitizePublicLabel(payload.title ?? payload.kind, '工具调用'),
          status: typeof payload.status === 'string' ? sanitizePublicLabel(payload.status, 'unknown', 40) : null
        }]
        break
      }
      case 'plan': {
        const text = textOfPayload(payload)
        if (!text) return null
        blocks = [{ kind: 'text', text, format: 'markdown' }]
        break
      }
      case 'permission': {
        const request = isRecord(payload.request) ? payload.request : payload
        const requestId = request.requestId !== undefined && request.requestId !== null
          ? String(request.requestId)
          : ''
        if (!requestId) {
          blocks = [{ kind: 'status', text: '收到一条无法识别的权限请求' }]
        } else {
          blocks = [this.runtimePermissionBlock(event.sessionId, requestId, request.title, request.summary, context, request.options)]
        }
        break
      }
      case 'permission-answer': {
        const requestId = payload.requestId !== undefined && payload.requestId !== null
          ? String(payload.requestId)
          : ''
        if (!requestId) return null
        blocks = [this.runtimePermissionBlock(event.sessionId, requestId, undefined, undefined, context)]
        break
      }
      case 'notice': {
        author = systemAuthor
        const text = payload.kind === 'native_session_replaced'
          ? '已在新会话中继续'
          : sanitizePublicLabel(payload.message ?? payload.text, '会话状态已更新')
        blocks = [{ kind: 'status', text }]
        break
      }
      case 'error': {
        author = systemAuthor
        blocks = [{ kind: 'status', text: `会话错误：${sanitizePublicLabel(payload.message, '未知错误', 160)}` }]
        break
      }
      case 'turn-end': {
        if (payload.stopReason !== 'cancelled') return null
        author = systemAuthor
        blocks = [{ kind: 'status', text: '已取消当前回合（会话未关闭）' }]
        break
      }
      case 'usage':
        return null
      default:
        return assertNever(event.type)
    }

    return {
      id: event.id,
      projectId: context.projectId,
      conversationId: context.conversationId,
      seq: event.seq,
      orderKey: `${event.createdAt}|seq:${padSeq(event.seq)}`,
      revision: 1,
      author,
      createdAt: event.createdAt,
      replyToId: typeof payload.replyToId === 'string' && payload.replyToId.trim() ? payload.replyToId.trim() : null,
      quotedRef: quotedView,
      mentionIds: [],
      taskId: context.session?.taskId ?? (typeof payload.taskId === 'string' ? payload.taskId : null),
      runId: context.session?.runId ?? (typeof payload.runId === 'string' ? payload.runId : null),
      turnAnchor,
      blocks,
      source: { kind: 'agent_session', id: event.id }
    }
  }

  projectAgentSessionEvents(
    events: readonly AgentSessionEvent[],
    context: ProjectorContext
  ): ChatMessage[] {
    const permissionSeqByRequestId = new Map<string, number>()
    for (const event of events) {
      if (event.type !== 'permission' || event.seq < 1) continue
      const payload = isRecord(event.payload) ? event.payload : {}
      const request = isRecord(payload.request) ? payload.request : payload
      if (request.requestId === undefined || request.requestId === null) continue
      const key = runtimePermissionKey(event.sessionId, request.requestId as string | number)
      if (!permissionSeqByRequestId.has(key)) permissionSeqByRequestId.set(key, event.seq)
    }

    const projected: ChatMessage[] = []
    let previousThought: { event: AgentSessionEvent; message: ChatMessage } | null = null
    const turnKeyOf = (event: AgentSessionEvent): string | null => {
      if (!isRecord(event.payload)) return null
      if (typeof event.payload.attemptId === 'string' && event.payload.attemptId) {
        return `attempt:${event.payload.attemptId}`
      }
      if (typeof event.payload.turnId === 'string' && event.payload.turnId) {
        return `turn:${event.payload.turnId}`
      }
      return null
    }
    const explicitUnknown = (event: AgentSessionEvent): boolean =>
      isRecord(event.payload) && event.payload.attribution === 'unknown'
    for (const event of events) {
      if (event.type === 'thought' && explicitUnknown(event)) {
        // 显式 unknown 的迟到思考只留库诊断，不挤进当前回合正文。
        previousThought = null
        continue
      }
      if (event.type === 'permission-answer') {
        const payload = isRecord(event.payload) ? event.payload : {}
        if (payload.requestId !== undefined && payload.requestId !== null) {
          const key = runtimePermissionKey(event.sessionId, payload.requestId as string | number)
          const permissionSeq = permissionSeqByRequestId.get(key)
          if (permissionSeq !== undefined && permissionSeq < event.seq) {
            continue
          }
        }
      }
      const item = this.projectAgentSessionEvent(event, context)
      if (!item) continue
      const isThought = event.type === 'thought' && item.blocks.length === 1 && item.blocks[0]?.kind === 'thought'
      if (!isThought) {
        previousThought = null
        projected.push(item)
        continue
      }
      const previousKey = previousThought ? turnKeyOf(previousThought.event) : null
      const currentKey = turnKeyOf(event)
      const sameTurn =
        previousKey === null || currentKey === null ? previousKey === currentKey : previousKey === currentKey
      const previousBlock = previousThought?.message.blocks[0]
      const currentBlock = item.blocks[0]
      if (
        previousThought &&
        previousBlock?.kind === 'thought' &&
        currentBlock?.kind === 'thought' &&
        sameTurn &&
        ('memberId' in previousThought.message.author ? previousThought.message.author.memberId : null) ===
          ('memberId' in item.author ? item.author.memberId : null)
      ) {
        previousThought.message.blocks = [{
          kind: 'thought',
          text: `${previousBlock.text}\n${currentBlock.text}`.trim(),
          collapsedByDefault: true
        }]
        previousThought.event = event
        continue
      }
      projected.push(item)
      previousThought = { event, message: item }
    }
    return projected
  }

  projectTaskTimelineItem(item: TaskTimelineItemView, context: ProjectorContext): ChatMessage {
    const members = context.members ?? {}
    const author: MessageAuthor =
      item.kind === 'system' || item.kind === 'change' || item.kind === 'quality' || item.kind === 'handoff'
        ? item.authorMemberId && members[item.authorMemberId]
          ? {
              kind: members[item.authorMemberId]!.kind,
              memberId: item.authorMemberId,
              displayName: members[item.authorMemberId]!.displayName,
              currentDisplayName: members[item.authorMemberId]!.displayName,
              canInspectProfile: true
            }
          : { kind: 'system', displayName: '系统' }
        : item.authorMemberId && members[item.authorMemberId]
          ? {
              kind: members[item.authorMemberId]!.kind,
              memberId: item.authorMemberId,
              displayName: members[item.authorMemberId]!.displayName,
              currentDisplayName: members[item.authorMemberId]!.displayName,
              canInspectProfile: true
            }
          : { kind: 'agent', memberId: null, displayName: item.authorLabel || '已移除成员', canInspectProfile: false }

    const blocks: ChatBlock[] = []
    if (item.kind === 'change' || item.kind === 'quality') {
      blocks.push({
        kind: 'timeline_event',
        eventKind: item.kind,
        sourceKey: item.sourceKey,
        summary: item.body
      })
    } else if (item.kind === 'handoff') {
      const handoffId =
        context.handoffIdBySourceKey?.[item.sourceKey] ??
        (item.sourceId && context.linkedHandoffs[item.sourceId] ? item.sourceId : null)
      if (handoffId && context.linkedHandoffs[handoffId]) {
        blocks.push({ kind: 'handoff', handoffId })
      } else {
        blocks.push({ kind: 'status', text: item.body || '交接记录不存在或当前不可见' })
      }
    } else if (item.body) {
      if (item.kind === 'system') {
        blocks.push({ kind: 'status', text: item.body })
      } else {
        blocks.push({ kind: 'text', text: item.body, format: 'markdown' })
      }
    }

    if (item.artifactRefs.length > 0 && !blocks.some((b) => b.kind === 'artifact_refs')) {
      blocks.push({ kind: 'artifact_refs', refs: [...item.artifactRefs] })
    }
    if (blocks.length === 0) blocks.push({ kind: 'status', text: '（无可见内容）' })

    return {
      id: item.sourceKey,
      projectId: context.projectId,
      conversationId: context.conversationId,
      seq: null,
      orderKey: `${item.timestamp}|source:${item.sourceKey}`,
      revision: 1,
      author,
      createdAt: item.timestamp,
      replyToId: item.replyToId,
      quotedRef: null,
      mentionIds: [],
      taskId: item.taskId,
      runId: null,
      blocks,
      source: { kind: item.messageId ? 'team_message' : 'task_event', id: item.messageId ?? item.sourceKey }
    }
  }

  private botBlocks(
    kind: BotMessageKind,
    sourceMessageId: string,
    text: string,
    context: ProjectorContext
  ): ChatBlock[] {
    switch (kind) {
      case 'text':
        return [{ kind: 'text', text, format: 'markdown' }]
      case 'plan':
        return [{ kind: 'plan', sourceMessageId }]
      case 'needs_you':
        return [{ kind: 'approval', sourceMessageId }]
      case 'work_order':
        return [{ kind: 'work_order', sourceMessageId }]
      case 'progress':
        return [{ kind: 'progress', sourceMessageId }]
      case 'report':
        return [{ kind: 'report', sourceMessageId }]
      case 'retro':
        return [{ kind: 'retrospective', sourceMessageId }]
      case 'summary':
        return [{ kind: 'summary', sourceMessageId }]
      default:
        return assertNever(kind)
    }
  }

  private runtimePermissionBlock(
    sessionId: string,
    requestId: string,
    rawTitle: unknown,
    rawSummary: unknown,
    context: ProjectorContext,
    rawOptions?: unknown
  ): ChatBlock {
    const key = runtimePermissionKey(sessionId, requestId)
    const meta = context.runtimePermissions?.[key]
    const options: Array<{ optionId: string; name: string }> = []
    if (Array.isArray(rawOptions)) {
      for (const item of rawOptions.slice(0, 12)) {
        if (!isRecord(item) || typeof item.optionId !== 'string' || !item.optionId.trim()) continue
        options.push({
          optionId: item.optionId.trim(),
          name: sanitizePublicLabel(item.name, item.optionId.trim(), 80)
        })
      }
    }
    return {
      kind: 'runtime_permission',
      sessionId,
      requestId,
      title: sanitizePublicLabel(rawTitle ?? context.permissionTitles?.[key], '运行时权限请求'),
      summary: rawSummary == null ? null : sanitizePublicLabel(rawSummary, '', 240) || null,
      state: meta?.state ?? 'pending',
      decision: meta?.decision ?? null,
      ...(options.length > 0 ? { options } : {})
    }
  }

  private resolveQuoteView(
    ref: QuotedMessageRef | null,
    context: ProjectorContext
  ): QuotedMessageRefView | null {
    if (!ref) return null
    if (ref.sourceKind !== 'team_message' || ref.projectId !== context.projectId) {
      return unauthorizedQuotedView(ref.messageId)
    }
    return context.quotes?.[ref.messageId] ?? unauthorizedQuotedView(ref.messageId)
  }

  private resolveTeamAuthor(fact: TeamMessageFact, context: ProjectorContext): MessageAuthor {
    const members = context.members ?? {}
    const member = fact.authorMemberId ? members[fact.authorMemberId] : undefined
    const isBotLink = fact.sourceKind === 'bot_message' && fact.sourceId
    const bot = isBotLink ? context.linkedBotMessages[fact.sourceId!] : undefined

    if (
      fact.authorMemberId === null &&
      fact.authorKindSnapshot !== 'user' &&
      fact.authorKindSnapshot !== 'manager' &&
      fact.authorKindSnapshot !== 'agent' &&
      fact.sourceKind !== 'message' &&
      fact.sourceKind !== 'bot_message' &&
      fact.sourceKind !== 'quote' &&
      fact.sourceKind !== 'handoff'
    ) {
      return { kind: 'system', displayName: '系统' }
    }

    let kind: 'user' | 'manager' | 'agent' = snapshotKind(fact.authorKindSnapshot) ?? member?.kind ?? 'agent'
    if (bot) kind = bot.role === 'user' ? 'user' : 'manager'
    const fallbackName = kind === 'user' ? '用户' : kind === 'manager' ? '管家' : '已移除成员'
    const rawDisplayName =
      nonEmptyString(fact.authorNameSnapshot) ||
      (bot && member ? member.displayName : null) ||
      member?.displayName ||
      (bot && bot.role === 'user' ? '用户' : bot ? '管家' : null) ||
      fallbackName
    const displayName = kind === 'manager' ? displayManagerName(rawDisplayName) : rawDisplayName
    const currentDisplayName = member
      ? (member.kind === 'manager' ? displayManagerName(member.displayName) : member.displayName)
      : null

    return {
      kind,
      memberId: member ? fact.authorMemberId : null,
      displayName: member && displayName === '已移除成员' ? member.displayName : displayName,
      currentDisplayName,
      canInspectProfile: Boolean(fact.authorMemberId && member)
    }
  }
}
