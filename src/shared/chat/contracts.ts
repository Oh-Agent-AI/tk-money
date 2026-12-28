import type { AgentSession, AgentTurnAttribution, BotMessage } from '../contracts'
import type { EngineFailureKind } from '../engine-failure'
import type { TaskHandoffRecordView } from '../d5d-handoff-contracts'
import type { TaskTimelineFilter } from '../team-contracts'
import type { WorkBrief } from '../work-brief'
import type { TeamContinuityRecord } from '../team-context-contracts'
import type { WorkerMessageArtifactRef } from '../worker-collaboration-contracts'
import type { ChatCopy } from './copy'

export type { ChatCopy, ChatCopyId, ChatCopyValue } from './copy'

export type ChatActivityStatus = 'succeeded' | 'pending' | 'failed' | 'unknown'

export interface ChatActivityItem {
  key: string
  label: ChatCopy
  status: ChatActivityStatus
  summary: ChatCopy
  detail: string | null
  source: {
    kind: 'manager_action' | 'team_message' | 'member_turn'
    id: string
  }
}

export interface ChatFailurePresentation {
  failureKind: EngineFailureKind
  title: ChatCopy
  summary: ChatCopy
  nextAction: ChatCopy | null
  detail: string | null
}

export type ChatPresentationAnchor =
  | { kind: 'obligation'; id: string; role: 'request' | 'delegation' | 'reply' | 'review' | 'activity' }
  | { kind: 'turn'; id: string; role: 'delegation' | 'reply' | 'review' | 'activity' }

export type ConversationBudgetAttention =
  | { state: 'none' }
  | { state: 'informational'; copy: ChatCopy }
  | { state: 'action_required'; copy: ChatCopy; approvalId?: string }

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
  | { kind: 'work_order'; sourceMessageId: string }
  | {
      kind: 'runtime_permission'
      sessionId: string
      requestId: string
      title: string
      summary: string | null
      state: 'pending' | 'answered' | 'expired' | 'cancelled'
      decision?: string | null
      options?: Array<{ optionId: string; name: string }>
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
  | { kind: 'work_brief'; brief: WorkBrief }
  | { kind: 'status'; text: string }
  | {
      kind: 'activity_group'
      title: ChatCopy
      items: ChatActivityItem[]
      collapsedByDefault: true
    }
  | {
      kind: 'failure_notice'
      recovered?: boolean
      failure: ChatFailurePresentation
      diagnosticCollapsedByDefault: true
    }

/** 回合归属锚点：turnId 是权威身份，attemptId 定位同回合内的具体尝试，attribution 标明是否可核对 */
export interface ChatTurnAnchor {
  turnId: string | null
  attemptId: string | null
  attribution: AgentTurnAttribution
}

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
  /** 宿主判定后的实际受众；旧投影未提供时由 team store 兜底。 */
  audience?: import('../orchestrator-audience').MessageAudience
  quotedRef: QuotedMessageRefView | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  /** 回合归属锚点；仅 agent_session 投影填写，缺省/null 表示旧数据或无法核对 */
  turnAnchor?: ChatTurnAnchor | null
  /** 展示聚合锚点：只读内存/IPC 投影，不写回事实表 */
  delegatedWork?: {
    id: string
    status: string
    memberId: string
    taskId: string | null
    retryOfTurnId: string | null
    hasResult: boolean
    finishedAt: string | null
  }
  failedTurnId?: string
  presentationAnchor?: ChatPresentationAnchor | null
  /** 同义务逐字完整重复正文的展示替换提示；事实正文不变 */
  deliveryDeduplicated?: { copy: ChatCopy; targetMessageId: string } | null
  blocks: ChatBlock[]
  source: {
    kind: 'team_message' | 'bot_message' | 'agent_session' | 'task_event'
    id: string
  }
}

export interface ChatViewerContext {
  /** 查看者成员 ID；null 表示宿主人类操作者（项目群/任务/私聊面板的默认查看者）。 */
  memberId: string | null
  /** 查看者绑定任务（例如受限工单 scope）；仅用于成员视角的行可见性判定。 */
  boundTaskId?: string | null
}

export interface MemberWorkView {
  delegationMessageId: string | null
  id: string
  title: string
  taskId: string | null
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  instruction: string
  result: string
  blocker: string
  updatedAt: string
  activity: { type: 'user' | 'tool' | 'plan' | 'permission' | 'text' | 'error' | 'turn-end'; at: string }[]
}

export interface ConversationReadOptions {
  memberWork?: { focusId?: string; limit: number }
  cursor?: string | null
  limit?: number
  /** 无游标时是否取最新一页（默认 true，返回顺序始终按时间正序）。 */
  latest?: boolean
  /** 增量游标：只返回持久化 seq > sinceSeq 的记录，流式 seq<0 永不返回。 */
  sinceSeq?: number | null
  viewer?: ChatViewerContext
  /** task_discussion 的时间线筛选，缺省 'all'。 */
  taskFilter?: TaskTimelineFilter
  /** member_direct 下显式回看某条项目内会话（仅宿主人类操作者可用；作者归属取会话自身绑定成员）。 */
  sessionId?: string | null
}

export interface ConversationPageResult {
  memberWork?: MemberWorkView[]
  items: ChatMessage[]
  linkedBotMessages: Record<string, BotMessage>
  linkedHandoffs: Record<string, TaskHandoffRecordView>
  /** 当前项目的待确认计划 previewToken（原 PlanMessageCard 需要的宿主状态，单次随页附带）。 */
  pendingPlanPreviewToken?: string | null
  nextCursor?: string
  latestChangeSeq?: number
  hasMore: boolean
  budgetAttention?: ConversationBudgetAttention
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled chat contract variant: ${JSON.stringify(value)}`)
}

export type { SendState } from './send-contract'
