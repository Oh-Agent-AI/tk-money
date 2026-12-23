import type { AgentRole, AgentSessionSurface, RuntimeProviderId } from './contracts'
import type { TeamMessageView, TeamMemberView } from './team-contracts'
import type { TeamSourceRef } from './team-memory-contracts'

export const TEAM_DEFAULT_CONTEXT_KEY = 'default'
export const TEAM_CONTEXT_SUMMARY_TOPIC = 'member-work'
export const TEAM_CONTEXT_DEFAULT_MAX_ITEMS = 20
export const TEAM_CONTEXT_DEFAULT_MAX_CHARS = 6_000
export const TEAM_CONTEXT_DEFAULT_MAX_CHANGES = 200
export const TEAM_WORK_DIGEST_POLICY_VERSION = 'e7-host-facts-v1'

export const TEAM_CONTINUITY_MODES = ['live', 'resumed', 'rebuilt', 'evidence_only', 'blocked'] as const
export type TeamContinuityMode = (typeof TEAM_CONTINUITY_MODES)[number]

export interface TeamContextRecord {
  id: string
  projectId: string
  memberId: string
  contextKey: string
  taskId: string | null
  runId: string | null
  adeSessionId: string | null
  lastAppliedChangeSeq: number
  planVersion: number
  summaryRef: string | null
  createdAt: string
  updatedAt: string
}

export interface UpsertTeamContextInput {
  projectId: string
  memberId: string
  contextKey: string
  taskId?: string | null
  runId?: string | null
  adeSessionId?: string | null
  planVersion?: number
  summaryRef?: string | null
  lastAppliedChangeSeq?: number
}

export interface TeamContextVisibility {
  principalId?: string
  authorizationVersion?: string
  grantedTaskIds?: readonly string[]
  grantedRestrictedTaskIds?: readonly string[]
}

export interface TeamContextBudget {
  maxRecentItems?: number
  maxChars?: number
  maxChanges?: number
}

export interface TeamWorkRef {
  taskId?: string | null
  runId?: string | null
}

export interface BuildTeamContextInput {
  member: string | Pick<TeamMemberView, 'id'> | TeamMemberView
  contextKey?: string
  workRef?: TeamWorkRef
  visibility?: TeamContextVisibility
  cursor?: { afterChangeSeq?: number }
  budget?: TeamContextBudget
}

export type TeamContextEvidenceRef = {
  kind: 'task' | 'run' | 'checkpoint' | 'artifact' | 'message' | 'session' | 'digest' | 'context'
  id: string
  version?: number
}

export interface TeamContextItem {
  key: string
  kind: 'question' | 'formal_change' | 'input' | 'discussion' | 'reply' | 'invalidated' | 'suggestion'
  text: string | null
  authorMemberId: string | null
  authorName: string
  seq: number | null
  changeSeq: number | null
  messageId: string | null
  taskId: string | null
  runId: string | null
  artifactRefs: TeamMessageView['artifactRefs']
  createdAt: string
  isDirected: boolean
  answered: boolean
}

export interface TeamContextConstraints {
  project: { id: string; name: string; status: string }
  goal: { objectives: Array<{ id: string; title: string }>; planVersion: number; confirmedPlanPreviewToken: string | null }
  budget: {
    budgetDailyUsd: number
    budgetMonthlyUsd: number
    authorizationStatus: string
    extraSpendCapUsd: number
    currency: string
    allowedRuntimeIds: string[]
  }
  rules: string[]
  task: {
    id: string
    title: string
    description: string
    acceptanceCriteria: string[]
    status: string
    reviewFeedback: string | null
  } | null
}

export interface TeamContextRunFact {
  id: string
  taskId: string
  status: string
  summary: string | null
  errorMessage: string | null
  inputVersion: string | null
  artifactIds: string[]
  startedAt: string
  finishedAt: string | null
  stopBlockedReason: string | null
  costUsd: number | null
}

export interface TeamContextArtifactFact {
  id: string
  taskId: string | null
  runId: string | null
  versionNo: number
  kind: string
  outputLabel: string | null
  sha256: string
  verificationStatus: string
}

export interface TeamContextCheckpointFact {
  id: string
  runId: string | null
  taskId: string | null
  status: string
  seq: number
  nextAction: string | null
  reason: string | null
  pendingActions: Array<{ id: string; kind: string; reason?: string }>
  progressEvidence: string[]
  updatedAt: string
}

export interface TeamContextDigestSummary {
  id: string
  revision: number
  origin: string
  facts: string[]
  suggestions: string[]
  openQuestions: string[]
  nextActions: string[]
  updatedAt: string
}

export interface TeamMyWorkGroup {
  task: TeamContextConstraints['task'] | null
  isTaskCompleted: boolean
  runs: TeamContextRunFact[]
  lastCheckpoint: TeamContextCheckpointFact | null
  artifacts: TeamContextArtifactFact[]
  openQuestions: string[]
  digest: TeamContextDigestSummary | null
}

export interface TeamContextBundle {
  projectId: string
  memberId: string
  contextKey: string
  context: TeamContextRecord
  workRef: { taskId: string | null; runId: string | null }
  cursor: { fromChangeSeq: number; frozenThroughChangeSeq: number }
  constraints: TeamContextConstraints
  myWork: TeamMyWorkGroup
  teamDelta: TeamContextItem[]
  pendingDiscussion: TeamContextItem[]
  historyRetrieval: { items: TeamContextItem[]; hasMore: boolean; nextAfterSeq?: number; omittedCount: number }
  unansweredDirected: TeamContextItem[]
  stats: { deltaChars: number; budgetChars: number; truncated: boolean }
  consumption: { fromChangeSeq: number; throughChangeSeq: number }
}

export interface ConsumeTeamContextInput {
  projectId: string
  memberId: string
  contextKey: string
  throughChangeSeq: number
  processedMessageIds?: string[]
  receiptKey?: string
}

export interface ConsumeTeamContextResult {
  context: TeamContextRecord
  fromChangeSeq: number
  appliedChangeSeq: number
  advanced: boolean
  blockedByDirectedMessageId: string | null
  receiptId: string
  replayed: boolean
}

export interface RecordTeamContinuityInput {
  projectId: string
  memberId: string
  contextKey: string
  continuityMode: TeamContinuityMode
  reason: string
  adeSessionId?: string | null
  beforeNativeSessionId?: string | null
  afterNativeSessionId?: string | null
  lastAppliedChangeSeq?: number
  evidenceRefs?: TeamContextEvidenceRef[]
  summaryRef?: string | null
  summaryIncluded?: boolean
  nextAction?: string | null
  createdAt?: string
}

export interface TeamContinuityRecord {
  id: string
  projectId: string
  memberId: string
  contextKey: string
  continuityMode: TeamContinuityMode
  reason: string
  adeSessionId: string | null
  beforeNativeFingerprint: string | null
  afterNativeFingerprint: string | null
  lastAppliedChangeSeq: number
  evidenceRefs: TeamContextEvidenceRef[]
  summaryRef: string | null
  summaryIncluded: boolean
  nextAction: string | null
  createdAt: string
}

export interface ResolveTeamWorkInput {
  projectId: string
  memberId: string
  contextKey?: string
  messageId?: string
  replyToId?: string
  taskId?: string
  runId?: string
  text?: string
}

export interface TeamWorkCandidate {
  contextKey: string
  taskId: string
  runId: string | null
  title: string
}

export type ResolveTeamWorkResult =
  | {
      status: 'resolved'
      taskId: string | null
      runId: string | null
      contextKey: string
      source: 'explicit' | 'reply_chain' | 'context_binding' | 'unique_match'
      candidates: TeamWorkCandidate[]
    }
  | {
      status: 'needs_selection' | 'not_found' | 'forbidden'
      taskId: null
      runId: null
      contextKey: string | null
      reason: string
      candidates: TeamWorkCandidate[]
    }

export interface OpenMemberContextSessionInput {
  projectId: string
  memberId: string
  contextKey?: string
  agentRole?: AgentRole
  runtimeId?: RuntimeProviderId
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  surface?: AgentSessionSurface
  taskId?: string | null
  runId?: string | null
  fresh?: boolean
  inputVersion?: string | null
  configurationFingerprint?: string | null
  workDir?: string | null
}

export interface MemberRunInquiryInput {
  projectId: string
  memberId: string
  contextKey?: string
  messageId?: string
  replyToId?: string
  taskId?: string
  runId?: string
  question?: string
  intent?: 'query' | 'modify'
  newRunId?: string
  canModify?: boolean
  workDir?: string | null
  inputVersion?: string | null
  configurationFingerprint?: string | null
}
