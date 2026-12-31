/**
 * 工作包 B：组织学习（Organization Learning）最小完整纵向契约。
 *
 * 约定：
 * - 纯类型与常量，不依赖 node 内置模块或 zod（同时被 tsconfig.node.json 与 tsconfig.web.json 编译）。
 * - 复用现有 TeamDigest (kind='memory_candidate')、retrospectives + project_memory (approvedContentHash)
 *   与既有 Task 体系，不建第二套记忆或任务系统。
 */
import type {
  TeamDigestOrigin,
  TeamDigestPayload,
  TeamDigestState,
  TeamSourceRef
} from './team-memory-contracts'

export const LEARNING_CANDIDATE_TARGET_TYPES = [
  'knowledge',
  'skill_change',
  'regression_check'
] as const

export type LearningCandidateTargetType = (typeof LEARNING_CANDIDATE_TARGET_TYPES)[number]

export const LEARNING_CANDIDATE_TRIGGER_SOURCES = [
  'task_closure',
  'task_failed',
  'quality_review_changes_required',
  'model_extraction',
  'manual'
] as const

export type LearningCandidateTriggerSource = (typeof LEARNING_CANDIDATE_TRIGGER_SOURCES)[number]

export const LEARNING_CANDIDATE_GOVERNANCE_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'revoked',
  'stale',
  'superseded'
] as const

export type LearningCandidateGovernanceStatus =
  (typeof LEARNING_CANDIDATE_GOVERNANCE_STATUSES)[number]

export const LEARNING_CANDIDATE_CONTEXT_KEY = 'org_learning'
export const LEARNING_CANDIDATE_DEFAULT_POLICY_VERSION = 'org-learning-v1'
export const LEARNING_CANDIDATE_TEMPLATE_VERSION = 'org-learning-tpl-v1'

export const LEARNING_CANDIDATE_LIMITS = {
  maxCandidatesPerWindow: 20,
  rateLimitWindowMs: 3_600_000,
  repeatFailureThreshold: 2,
  maxLessonChars: 200,
  maxTextChars: 500
} as const

export interface LearningCandidateHostFact {
  text: string
  refs: number[]
  sourceKind: 'work_brief' | 'review_report' | 'task' | 'run' | 'artifact' | 'decision'
}

export interface LearningCandidateModelInference {
  text: string
  source: 'model' | 'member_self_report'
  verified: false
}

export interface LearningCandidateEvidenceSummary {
  taskIds: string[]
  runIds: string[]
  artifactIds: string[]
  decisionIds: string[]
  reviewInstanceId: string | null
  reviewReportArtifactId: string | null
  reviewEvidenceArtifactIds: string[]
  workBriefTurnIds: string[]
  failureSignature: string | null
  recurrenceCount: number
}

export interface LearningCandidateApprovalRecord {
  approvedRevision: number
  approvedInputHash: string
  approvedBy: string
  approvedAt: string
  note: string
  retrospectiveId: string | null
  memoryId: string | null
  memoryContentHash: string | null
  governanceTaskId: string | null
  governanceArtifactId: string | null
}

export interface LearningCandidateDecisionRecord {
  actorMemberId: string
  at: string
  reason: string
}

export interface LearningCandidateAuditEntry {
  at: string
  actor: string
  action: 'collected' | 'replayed' | 'approved' | 'rejected' | 'revoked' | 'expired' | 'rate_limited'
  revision: number
  inputHash: string
  note?: string
}

/** A bounded, host-observed terminal snapshot; proposed explanations are never facts or active rules. */
export interface TerminalLearningFeedback {
  sourceRunId: string
  outcome: 'succeeded' | 'failed'
  finishedAt: string
  stopBlocked: boolean
  phenomenon: string
  rootCause: string
  rootCauseStatus: 'unverified' | 'not_applicable'
  proposedFix: string
  verification: string
  suggestedRule: string
  ruleKind: 'hard_guard_proposal' | 'soft_guidance'
  riskScope: 'project'
  evidence: Array<{ artifactId: string; version: number; sha256: string }>
}
export interface LearningCandidateMeta {
  digestId: string
  logicalKey: string
  projectId: string
  revision: number
  inputHash: string
  dedupeFingerprint: string
  targetType: LearningCandidateTargetType
  triggerSource: LearningCandidateTriggerSource
  problem: string
  suggestion: string
  appliesWhen: string
  scope: 'project' | 'task'
  hostFacts: LearningCandidateHostFact[]
  modelInferences: LearningCandidateModelInference[]
  evidenceSummary: LearningCandidateEvidenceSummary
  terminalFeedback?: TerminalLearningFeedback
  /** Project learning governance policy. */
  policyVersion: string
  /** Absent on legacy model candidates whose governance policy is unknown. */
  governancePolicyVersion?: string
  planVersion: number | null
  governanceStatus: LearningCandidateGovernanceStatus
  approval: LearningCandidateApprovalRecord | null
  rejection: LearningCandidateDecisionRecord | null
  revocation: LearningCandidateDecisionRecord | null
  auditTrail: LearningCandidateAuditEntry[]
  createdAt: string
  updatedAt: string
}

export interface LearningCandidateView {
  id: string
  projectId: string
  kind: 'memory_candidate'
  topic: string
  contextKey: string
  audienceRef: string
  origin: TeamDigestOrigin
  state: TeamDigestState
  revision: number
  inputHash: string
  policyVersion: string | null
  planVersion: number | null
  sourceRefs: TeamSourceRef[]
  payload: TeamDigestPayload
  updatedAt: string
  targetType: LearningCandidateTargetType
  triggerSource: LearningCandidateTriggerSource
  problem: string
  suggestion: string
  appliesWhen: string
  scope: 'project' | 'task'
  hostFacts: LearningCandidateHostFact[]
  modelInferences: LearningCandidateModelInference[]
  evidenceSummary: LearningCandidateEvidenceSummary
  terminalFeedback?: TerminalLearningFeedback
  governanceStatus: LearningCandidateGovernanceStatus
  approval: LearningCandidateApprovalRecord | null
  rejection: LearningCandidateDecisionRecord | null
  revocation: LearningCandidateDecisionRecord | null
  auditTrail: LearningCandidateAuditEntry[]
  /** 是否仍满足当前规划/上下文召回条件（已批准、未过期、未撤权、哈希与来源一致）。 */
  isCurrentForRecall: boolean
  /** 不可召回或已失效时的明确原因码/说明；正常时为 null。 */
  stalenessReason: string | null
  canApprove: boolean
  canReject: boolean
  canRevoke: boolean
}

export interface LearningCandidateOverview {
  projectId: string
  policyVersion: string
  asOf: string
  items: LearningCandidateView[]
  deniedReason?: string
  withheldCount: number
  counts: {
    proposed: number
    approved: number
    stale: number
    rejected: number
    revoked: number
  }
  approvedKnowledgeCount: number
  governanceTaskCount: number
}

export interface ListLearningCandidatesInput {
  projectId: string
  includeDecided?: boolean
}

export interface CollectLearningCandidatesInput {
  projectId: string
  taskId?: string | null
  reviewInstanceId?: string | null
  turnId?: string | null
}

export interface CollectLearningCandidatesResult {
  projectId: string
  createdIds: string[]
  replayedIds: string[]
  skippedReasons: Array<{ ref: string; reason: string }>
  rateLimited: boolean
  candidates: LearningCandidateView[]
}

export interface ApproveLearningCandidateInput {
  projectId: string
  candidateId: string
  expectedRevision: number
  expectedInputHash: string
  note: string
  /** knowledge 类型审批时允许人工修订最终写入的经验原文（<= 200 字）。 */
  editedLesson?: string
}

export interface RejectLearningCandidateInput {
  projectId: string
  candidateId: string
  expectedRevision: number
  expectedInputHash: string
  reason: string
}

export interface RevokeLearningCandidateInput {
  projectId: string
  candidateId: string
  expectedRevision: number
  expectedInputHash: string
  reason: string
}

export interface SetLearningPolicyVersionInput {
  projectId: string
  policyVersion: string
  expectedPolicyVersion: string
  reason: string
}
