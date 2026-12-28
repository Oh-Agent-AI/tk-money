import type {
  ConversationReadOptions,
  ConversationRef
} from '../../shared/chat/contracts'
import type { TaskTimelineFilter } from '../../shared/team-contracts'

export interface ParsedConversationReadInput {
  conversation: ConversationRef
  options: ConversationReadOptions
}

const TASK_FILTERS: ReadonlySet<string> = new Set([
  'all',
  'discuss',
  'changes',
  'quality',
  'handoff',
  'brief'
])

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`CONVERSATION_READ_INVALID: ${field} 必须是非空字符串`)
  }
  return value.trim()
}

export function parseConversationReadIpcInput(raw: unknown): ParsedConversationReadInput {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const conv = input.conversation && typeof input.conversation === 'object' && !Array.isArray(input.conversation)
    ? (input.conversation as Record<string, unknown>)
    : null
  if (!conv) {
    throw new Error('CONVERSATION_READ_INVALID: 缺少 conversation')
  }
  const projectId = requireNonEmptyString(conv.projectId, 'projectId')
  let conversation: ConversationRef
  if (conv.kind === 'project_group') {
    conversation = { kind: 'project_group', projectId, conversationId: `group:${projectId}` }
  } else if (conv.kind === 'member_direct') {
    const memberId = requireNonEmptyString(conv.memberId, 'memberId')
    const explicitSessionId =
      conv.explicitSessionId == null || conv.explicitSessionId === ''
        ? null
        : requireNonEmptyString(conv.explicitSessionId, 'explicitSessionId')
    conversation = {
      kind: 'member_direct',
      projectId,
      memberId,
      conversationId: `direct:${projectId}:${memberId}`,
      ...(explicitSessionId ? { explicitSessionId } : {})
    }
  } else if (conv.kind === 'task_discussion') {
    const taskId = requireNonEmptyString(conv.taskId, 'taskId')
    conversation = {
      kind: 'task_discussion',
      projectId,
      taskId,
      conversationId: `task:${projectId}:${taskId}`
    }
  } else {
    throw new Error(`CONVERSATION_READ_INVALID: 未知会话类型 ${String(conv.kind)}`)
  }

  const rawOptions = input.options && typeof input.options === 'object' && !Array.isArray(input.options)
    ? (input.options as Record<string, unknown>)
    : {}
  const options: ConversationReadOptions = {
    // 桌面聊天入口的查看者固定为宿主人类操作者，拒绝 renderer 传入伪造的 viewer 成员身份
    viewer: { memberId: null }
  }
  if (rawOptions.memberWork !== undefined) {
    const work = rawOptions.memberWork as { limit?: unknown; focusId?: unknown } | null
    if (conversation.kind !== 'member_direct' || !work || typeof work.limit !== 'number' ||
        !Number.isSafeInteger(work.limit) || work.limit < 1 || work.limit > 200 ||
        (work.focusId !== undefined && typeof work.focusId !== 'string')) {
      throw new Error('CONVERSATION_READ_INVALID: 成员工作查询参数无效')
    }
    options.memberWork = { limit: work.limit, ...(work.focusId ? { focusId: work.focusId } : {}) }
  }
  if (rawOptions.cursor !== undefined) {
    if (rawOptions.cursor !== null && typeof rawOptions.cursor !== 'string') {
      throw new Error('CONVERSATION_READ_INVALID: cursor 类型无效')
    }
    options.cursor = rawOptions.cursor as string | null
  }
  if (rawOptions.limit !== undefined) {
    if (typeof rawOptions.limit !== 'number' || !Number.isFinite(rawOptions.limit)) {
      throw new Error('CONVERSATION_READ_INVALID: limit 类型无效')
    }
    options.limit = rawOptions.limit
  }
  if (typeof rawOptions.latest === 'boolean') options.latest = rawOptions.latest
  if (rawOptions.sinceSeq !== undefined) {
    if (rawOptions.sinceSeq !== null && (typeof rawOptions.sinceSeq !== 'number' || !Number.isFinite(rawOptions.sinceSeq))) {
      throw new Error('CONVERSATION_READ_INVALID: sinceSeq 类型无效')
    }
    options.sinceSeq = rawOptions.sinceSeq as number | null
  }
  if (rawOptions.sessionId !== undefined) {
    if (rawOptions.sessionId !== null && (typeof rawOptions.sessionId !== 'string' || !rawOptions.sessionId.trim())) {
      throw new Error('CONVERSATION_READ_INVALID: sessionId 类型无效')
    }
    options.sessionId = rawOptions.sessionId === null ? null : rawOptions.sessionId.trim()
  }
  if (rawOptions.taskFilter !== undefined) {
    if (typeof rawOptions.taskFilter !== 'string' || !TASK_FILTERS.has(rawOptions.taskFilter)) {
      throw new Error('CONVERSATION_READ_INVALID: taskFilter 无效')
    }
    options.taskFilter = rawOptions.taskFilter as TaskTimelineFilter
  }
  return { conversation, options }
}
