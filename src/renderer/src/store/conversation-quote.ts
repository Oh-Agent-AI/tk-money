import { create } from 'zustand'
import type {
  QuotedMessageRef,
  QuotedMessageRefView,
  ChatMessage
} from '@shared/chat/contracts'
import type { TeamMemberView } from '@shared/team-contracts'

export interface StagedConversationQuote {
  projectId: string
  targetMemberId: string
  conversationId: `direct:${string}:${string}`
  pointer: QuotedMessageRef
  preview: QuotedMessageRefView
}

interface ConversationQuoteState {
  byConversationId: Record<string, StagedConversationQuote>
  stage: (entry: StagedConversationQuote) => void
  clear: (conversationId: string, messageId?: string) => void
  reset: () => void
}

export const useConversationQuoteStore = create<ConversationQuoteState>((set) => ({
  byConversationId: {},
  stage: (entry) =>
    set((state) => ({
      byConversationId: { ...state.byConversationId, [entry.conversationId]: entry }
    })),
  clear: (conversationId, messageId) =>
    set((state) => {
      const current = state.byConversationId[conversationId]
      if (!current) return state
      if (messageId && current.pointer.messageId !== messageId) return state
      const next = { ...state.byConversationId }
      delete next[conversationId]
      return { byConversationId: next }
    }),
  reset: () => set({ byConversationId: {} })
}))

export function directConversationId(projectId: string, memberId: string): `direct:${string}:${string}` {
  return `direct:${projectId}:${memberId}`
}

export function buildChatMessageExcerpt(message: Pick<ChatMessage, 'blocks'>, maxChars = 160): string {
  const raw = message.blocks
    .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(raw)
  if (chars.length === 0) return '非文本消息'
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('')
}

export function buildStagedConversationQuote(input: {
  message: ChatMessage
  targetMemberId: string
}): StagedConversationQuote | null {
  const { message, targetMemberId } = input
  if (!targetMemberId || message.source.kind !== 'team_message') return null
  const pointer: QuotedMessageRef = {
    sourceKind: 'team_message',
    projectId: message.projectId,
    messageId: message.source.id
  }
  return {
    projectId: message.projectId,
    targetMemberId,
    conversationId: directConversationId(message.projectId, targetMemberId),
    pointer,
    preview: {
      messageId: pointer.messageId,
      authorized: true,
      authorLabel: message.author.displayName,
      excerpt: buildChatMessageExcerpt(message),
      taskId: message.taskId
    }
  }
}

export function pickDefaultQuoteTargetMemberId(
  message: ChatMessage,
  members: readonly Pick<TeamMemberView, 'id' | 'kind' | 'status'>[],
  explicitTargetMemberId?: string
): string | null {
  const activeTargets = members.filter(
    (m) => (m.kind === 'agent' || m.kind === 'manager') && m.status === 'active'
  )
  const activeAgents = activeTargets.filter((m) => m.kind === 'agent')
  if (explicitTargetMemberId) {
    const explicit = activeTargets.find((m) => m.id === explicitTargetMemberId)
    if (explicit) return explicit.id
  }
  if (message.author.kind === 'agent' || message.author.kind === 'manager') {
    const authorMemberId = message.author.memberId
    if (authorMemberId) {
      const author = activeTargets.find((m) => m.id === authorMemberId)
      if (author) return author.id
    }
    if (message.author.kind === 'manager') {
      const manager = activeTargets.find((m) => m.kind === 'manager')
      if (manager) return manager.id
    }
  }
  return activeAgents[0]?.id ?? activeTargets[0]?.id ?? null
}

export function buildMemberChatTargetFromMember(member: TeamMemberView) {
  return {
    projectId: member.projectId,
    memberId: member.id,
    displayName: member.displayName,
    role: member.role || 'agent',
    runtimeId: member.runtimeBindingRef || 'cli_dsh'
  }
}
