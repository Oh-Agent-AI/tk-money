import type { BotMessage } from '@shared/contracts'

// ==================== 发送时的临时用户消息（乐观更新） ====================
//
// 绑定外部 Agent 时后端最长要等 45 秒才一次性返回本轮消息，
// 所以 send 开始时先放一条临时的用户消息让用户立刻看到自己的话：
// 成功后移除临时消息、合并后端返回；失败时移除临时消息并显示错误。
// 全部逻辑写成纯函数，方便单测；store 只负责调用。

/** 临时消息的 id 前缀：凭这个识别「还没被后端确认」的用户消息 */
export const PENDING_MESSAGE_ID_PREFIX = '__pending_user__'

/**
 * 后端返回的真实消息按 createdAt 升序排；临时消息用一个远未来的固定时间，
 * 保证它排在现有消息之后（列表末尾），不需要改 mergeMessages 的排序规则。
 */
const PENDING_CREATED_AT = '9999-12-31T23:59:59.999Z'

/** 是不是一条还没被后端确认的临时用户消息 */
export function isPendingMessage(message: BotMessage): boolean {
  return message.id.startsWith(PENDING_MESSAGE_ID_PREFIX)
}

/** 组装一条临时的用户消息：样式与真实用户消息一致（role/kind 相同，其余字段留空） */
export function createPendingUserMessage(projectId: string, text: string): BotMessage {
  return {
    id: `${PENDING_MESSAGE_ID_PREFIX}${Date.now()}`,
    projectId,
    role: 'user',
    kind: 'text',
    text,
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    createdAt: PENDING_CREATED_AT,
    actedAt: null,
    retrospectiveId: null,
    generatedBy: null
  }
}

/** 追加临时消息：先清掉可能残留的旧临时消息（幂等），再放到列表末尾，不重排现有顺序 */
export function appendPendingUserMessage(
  messages: BotMessage[],
  pending: BotMessage
): BotMessage[] {
  return [...messages.filter((m) => !isPendingMessage(m)), pending]
}

/** 直接移除临时消息（发送失败、或项目切换时用） */
export function removePendingUserMessages(messages: BotMessage[]): BotMessage[] {
  return messages.filter((m) => !isPendingMessage(m))
}

/**
 * 发送成功：移除临时消息后合并后端返回的真实消息。
 * 合并沿用 bot-sync 的 mergeMessages 规则（按 id 去重、按 createdAt 升序）。
 */
export function settlePendingUserMessages(
  messages: BotMessage[],
  incoming: BotMessage[]
): BotMessage[] {
  const byId = new Map<string, BotMessage>()
  for (const message of messages) {
    if (isPendingMessage(message)) continue
    byId.set(message.id, message)
  }
  for (const message of incoming) byId.set(message.id, message)
  return Array.from(byId.values()).sort((a, b) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)
  )
}

/**
 * 等待后端回复期间轮询可能拉到最新消息列表：服务端一旦已经落库了这条用户消息，
 * 就不再显示临时气泡（避免重复）；否则把临时消息接到列表末尾继续等。
 */
export function reconcilePendingAfterFetch(
  serverMessages: BotMessage[],
  pending: BotMessage | null
): BotMessage[] {
  if (!pending) return serverMessages
  const confirmed = serverMessages.some(
    (m) => m.role === 'user' && m.text === pending.text && !isPendingMessage(m)
  )
  if (confirmed) return removePendingUserMessages(serverMessages)
  return appendPendingUserMessage(serverMessages, pending)
}
