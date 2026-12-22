import type { AgentSession, BotMessage } from '../contracts'
import type { TaskHandoffRecordView } from '../d5d-handoff-contracts'
import type { TeamContinuityRecord } from '../team-context-contracts'
import type { WorkerMessageArtifactRef } from '../worker-collaboration-contracts'

export type ConversationRef =
  | {
      kind: 'project_group'
      projectId: string
      conversationId: `group:${string}`
    }
  | {
      kind: 'member_direct'
      projectId: string
      conversationId: `direct:${string}:${string}`
      memberId: string
      explicitSessionId?: string | null
    }
  | {
      kind: 'task_discussion'
      projectId: string
      conversationId: `task:${string}:${string}`
      taskId: string
    }

export interface DirectConversationBinding {
  projectId: string
  conversationId: string
  memberId: string
  backend: 'bot' | 'agent_session'
  contextKey: 'direct'
  sessionId: string | null
  nativeSessionId: string | null
  continuity: 'live' | 'resumed' | 'rebuilt' | 'evidence_only' | 'blocked'
  reason: string | null
}

export interface MemberContextSessionView {
  session: AgentSession | null
  continuity: TeamContinuityRecord
  summaryRef: string | null
  summaryText: string | null
}

export interface AuthorSnapshot {
  memberId: string | null
  kind: 'user' | 'manager' | 'agent'
  displayName: string
}

export type MessageAuthor =
  | {
      kind: 'user' | 'manager' | 'agent'
      memberId: string | null
      displayName: string
      currentDisplayName?: string | null
      canInspectProfile: boolean
    }
  | {
      kind: 'system'
      displayName: '系统'
    }

export interface QuotedMessageRef {
  sourceKind: 'team_message'
  messageId: string
  projectId: string
}

export interface QuotedMessageRefView {
  messageId: string
  authorized: boolean
  authorLabel: string | null
  excerpt: string | null
  taskId: string | null
}

export type ChatBlock =
  | { kind: 'text'; text: string; format: 'plain' | 'markdown' }
  | { kind: 'thought'; text: string; collapsedByDefault: true }
  | { kind: 'plan'; sourceMessageId: string }
  | { kind: 'approval'; sourceMessageId: string }
  | {
      kind: 'runtime_permission'
      sessionId: string
      requestId: string
      title: string
      summary: string | null
      state: 'pending' | 'answered' | 'expired' | 'cancelled'
      decision?: string | null
    }
  | { kind: 'progress'; sourceMessageId: string }
  | { kind: 'report'; sourceMessageId: string }
  | { kind: 'retrospective'; sourceMessageId: string }
  | { kind: 'summary'; sourceMessageId: string }
  | { kind: 'artifact_refs'; refs: WorkerMessageArtifactRef[] }
  | { kind: 'handoff'; handoffId: string }
  | {
      kind: 'tool_activity'
      sourceKind: 'bot_message' | 'agent_session'
      sourceId: string
      toolId: string
      label: string
      status: string | null
      detail?: string | null
    }
  | {
      kind: 'timeline_event'
      eventKind: 'change' | 'quality'
      sourceKey: string
      summary: string
    }
  | { kind: 'quoted_message'; quote: QuotedMessageRefView }
  | { kind: 'status'; text: string }

export interface ChatMessage {
  id: string
  projectId: string
  conversationId: string
  seq: number | null
  orderKey: string
  revision: number
  author: MessageAuthor
  createdAt: string
  replyToId: string | null
  quotedRef: QuotedMessageRefView | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  blocks: ChatBlock[]
  source: {
    kind: 'team_message' | 'bot_message' | 'agent_session' | 'task_event'
    id: string
  }
}

export interface ConversationPageResult {
  items: ChatMessage[]
  linkedBotMessages: Record<string, BotMessage>
  linkedHandoffs: Record<string, TaskHandoffRecordView>
  nextCursor?: string
  latestChangeSeq?: number
  hasMore: boolean
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled chat contract variant: ${JSON.stringify(value)}`)
}

export type { SendState } from './send-contract'
