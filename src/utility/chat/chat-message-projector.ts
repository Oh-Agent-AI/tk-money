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
import { classifyEngineFailure, type EngineFailureSummary } from '../../shared/engine-failure'
import { presentEngineFailure, redactFailureDetail } from '../../shared/chat/engine-failure-copy'
import { projectManagerTextBlocks } from './manager-turn-presentation'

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
  /** delegation_failed 等团队消息对应的结构化引擎失败摘要（按 team_message.id 批量装配） */
  teamFailureByMessageId?: Readonly<Record<string, EngineFailureSummary>>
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

function authorMemberIdOf(message: ChatMessage): string | null {
  return 'memberId' in message.author ? message.author.memberId : null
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
      ? this.botBlocks(message.kind, message.id, message.text, context, message.role)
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
    let author = this.resolveTeamAuthor(fact, context)
    const blocks: ChatBlock[] = []

    const quoteView = this.resolveQuoteView(fact.quotedMessageRef ?? null, context)
    if (quoteView) blocks.push({ kind: 'quoted_message', quote: quoteView })

    switch (fact.sourceKind) {
      case 'bot_message': {
        const original = fact.sourceId ? context.linkedBotMessages[fact.sourceId] : undefined
        if (original && original.projectId === context.projectId) {
          blocks.push(...this.botBlocks(original.kind, original.id, original.text, context, original.role))
        } else if (fact.body) {
          if (author.kind === 'manager') blocks.push(...projectManagerTextBlocks(fact.body))
          else blocks.push({ kind: 'text', text: fact.body, format: 'markdown' })
        } else {
          blocks.push({ kind: 'status', text: '原管家消息不存在或当前不可见' })
        }
        break
      }
      case 'message':
      case 'quote': {
        if (fact.body && fact.body.length > 0) {
          blocks.push({ kind: 'text', text: fact.body, format: 'markdown' })
        }
        break
      }
      case 'member_reply': {
        if (author.kind !== 'agent') {
          const member = fact.authorMemberId ? context.members?.[fact.authorMemberId] : undefined
          author = {
            kind: 'agent',
            memberId: fact.authorMemberId ?? null,
            displayName:
              member?.displayName ||
              nonEmptyString(fact.authorNameSnapshot) ||
              (author.kind === 'system' ? null : author.displayName) ||
              'Agent',
            currentDisplayName: member?.displayName ?? null,
            canInspectProfile: Boolean(fact.authorMemberId && member)
          }
        }
        if (fact.body && fact.body.length > 0) {
          blocks.push({ kind: 'text', text: fact.body, format: 'markdown' })
        }
        break
      }
      case 'manager_delegation': {
        const targetMemberId = fact.mentionIds[0] ?? null
        const targetName = targetMemberId ? context.members?.[targetMemberId]?.displayName : undefined
        const fallbackTarget = /^@(\S+)/.exec(fact.body?.trim() ?? '')?.[1]
        const resolvedTarget = (targetName && targetName.trim()) || fallbackTarget || ''
        const turnRef = fact.sourceId?.replace(/^member_work_turn:/, '') || fact.id
        blocks.push({
          kind: 'activity_group',
          title: { id: 'chat.activity.groupTitle' },
          collapsedByDefault: true,
          items: [{
            key: fact.id,
            label: { id: 'chat.activity.delegateWork.label' },
            status: 'succeeded',
            summary: resolvedTarget
              ? { id: 'chat.delegation.summary', values: { target: resolvedTarget } }
              : { id: 'chat.activity.delegateWork.applied' },
            detail: fact.body ? redactFailureDetail(fact.body, 4000) || null : null,
            source: { kind: 'member_turn', id: turnRef }
          }]
        })
        break
      }
      case 'team_member_joined':
      case 'team_member_deactivated': {
        if (fact.body) blocks.push({ kind: 'status', text: fact.body })
        break
      }
      case 'delegation_failed': {
        author = { kind: 'system', displayName: '系统' }
        const summary = context.teamFailureByMessageId?.[fact.id]
        if (summary) {
          blocks.push({
            kind: 'failure_notice',
            failure: presentEngineFailure(summary),
            diagnosticCollapsedByDefault: true
          })
        } else {
          const classified = classifyEngineFailure({
            message: fact.body ?? '',
            source: 'delegation_failed'
          })
          blocks.push({
            kind: 'failure_notice',
            failure: presentEngineFailure({
              kind: classified.kind,
              code: classified.code ?? null,
              retryable: classified.kind === 'result_unknown' ? false : classified.retryable,
              message: `${fact.body ?? ''}\n${classified.message}`
            }),
            diagnosticCollapsedByDefault: true
          })
        }
        break
      }
      default: {
        if (fact.handoffId || fact.sourceKind === 'handoff') {
          const handoffId = fact.handoffId ?? fact.sourceId ?? ''
          if (handoffId && context.linkedHandoffs[handoffId]) {
            blocks.push({ kind: 'handoff', handoffId })
          } else {
            blocks.push({ kind: 'status', text: fact.body || '交接卡片原记录不存在或当前不可见' })
          }
        } else if (fact.body) {
          blocks.push({ kind: 'status', text: fact.body })
        }
      }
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

    // 被任何事件当作回复目标引用的 event.id：这类碎片不能被吸收掉，否则引用预览会找不到父消息。
    const replyTargetIds = new Set<string>()
    for (const event of events) {
      if (!isRecord(event.payload)) continue
      const target = event.payload.replyToId
      if (typeof target === 'string' && target.trim()) replyTargetIds.add(target.trim())
    }

    const projected: ChatMessage[] = []
    // 当前仍可继续追加的开消息：同回合、同作者、可见内容未被打断时，正文碎片与思考块都并入它。
    let base: { event: AgentSessionEvent; message: ChatMessage } | null = null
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
    // 一条回答 = 一条消息：同一回合内的正文碎片与夹在中间的思考并入同一条消息。
    // 判据只认身份与边界，不认正文文本；相邻正文逐字拼接，不加分隔符、不 trim。
    const canAbsorb = (
      current: { event: AgentSessionEvent; message: ChatMessage },
      event: AgentSessionEvent,
      item: ChatMessage
    ): boolean => {
      if (explicitUnknown(current.event) || explicitUnknown(event)) return false
      if (turnKeyOf(current.event) !== turnKeyOf(event)) return false
      if (authorMemberIdOf(current.message) !== authorMemberIdOf(item)) return false
      return true
    }
    // 锚点补全：基线锚点缺失或 unknown、而并入的碎片已知时，采纳已知锚点。
    const adoptAnchor = (message: ChatMessage, item: ChatMessage): void => {
      const next = item.turnAnchor
      if (next?.attribution === 'known' && message.turnAnchor?.attribution !== 'known') {
        message.turnAnchor = next
      }
    }
    for (const event of events) {
      if (event.type === 'thought' && explicitUnknown(event)) {
        // 显式 unknown 的迟到思考只留库诊断，不挤进当前回合正文，也不打断正文段。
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
      // 不产生可见条目的事件（usage / 非取消 turn-end / 空正文 / 流式 seq<0）不打断正文段。
      if (!item) continue
      const block = item.blocks.length === 1 ? item.blocks[0] : undefined
      const isThoughtEvent = event.type === 'thought' && block?.kind === 'thought'
      const isTextEvent = event.type === 'text' && block?.kind === 'text'
      if (!isThoughtEvent && !isTextEvent) {
        // 任何其它可见条目（用户 / 工具 / 权限 / 计划 / 通知 / 错误 / 取消）都会打断正文段。
        base = null
        projected.push(item)
        continue
      }
      const current = base
      const absorbable =
        current !== null &&
        !replyTargetIds.has(event.id) &&
        canAbsorb(current, event, item) &&
        // 引用条只保留在合并后的那一条上：两侧都有引用且指向不同父消息时不合并；
        // 一侧缺失（思考不带引用）时允许合并，由合并后的那一条保留或采纳非空引用。
        (isThoughtEvent ||
          current.message.replyToId === null ||
          item.replyToId === null ||
          current.message.replyToId === item.replyToId)
      if (current && absorbable && block?.kind === 'thought') {
        const blocks = current.message.blocks
        const last = blocks[blocks.length - 1]
        // 相邻思考仍合并为一个折叠块；夹在正文中间的思考保留在同一条消息里。
        current.message.blocks = last?.kind === 'thought'
          ? [
              ...blocks.slice(0, -1),
              { kind: 'thought', text: `${last.text}\n${block.text}`.trim(), collapsedByDefault: true }
            ]
          : [...blocks, block]
        adoptAnchor(current.message, item)
        continue
      }
      if (current && absorbable && block?.kind === 'text') {
        const blocks = current.message.blocks
        const last = blocks[blocks.length - 1]
        // 相邻正文逐字拼接：不加分隔符、不 trim；合并后保留首片的身份与 source。
        current.message.blocks = last?.kind === 'text'
          ? [
              ...blocks.slice(0, -1),
              { kind: 'text', text: last.text + block.text, format: last.format }
            ]
          : [...blocks, block]
        if (!current.message.replyToId && item.replyToId) {
          // 基线（如先行的思考）没有引用时，采纳正文碎片的引用，引用条仍只出现一次。
          current.message.replyToId = item.replyToId
        }
        adoptAnchor(current.message, item)
        continue
      }
      projected.push(item)
      base = { event, message: item }
    }
    return projected
  }

  projectTaskTimelineItem(item: TaskTimelineItemView, context: ProjectorContext): ChatMessage {
    const members = context.members ?? {}
    const author: MessageAuthor =
      item.kind === 'system' || item.kind === 'change' || item.kind === 'quality' || item.kind === 'handoff' || item.kind === 'brief'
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
    } else if (item.kind === 'brief') {
      // 简报卡：结构化 WorkBrief（事实与自述分区）；brief_json 损坏时退回一行兜底文案
      if (item.workBrief) {
        blocks.push({ kind: 'work_brief', brief: item.workBrief })
      } else {
        blocks.push({ kind: 'status', text: item.body || '工作简报（记录损坏，无法展示）' })
      }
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
    context: ProjectorContext,
    role?: BotMessage['role']
  ): ChatBlock[] {
    switch (kind) {
      case 'text':
        if (role && role !== 'user') return projectManagerTextBlocks(text)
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
