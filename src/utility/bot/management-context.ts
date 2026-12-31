import { modelReadiness } from '../runtime/model-readiness'
import type {
  AccountCapabilities,
  AccountStage,
  AccountTrack,
  Approval,
  Asset,
  AssetVerificationStatus,
  CostEntry,
  KeyResult,
  KrDirection,
  KrEvaluation,
  KrMetricSpec,
  MetricSnapshot,
  Objective,
  ObjectiveScore,
  Platform,
  PlatformProfile,
  ProductionReservation,
  PublishRecord,
  RuntimeBinding,
  Sku,
  Sprint,
  Task,
  TaskPriority,
  TaskStatus,
  TaskType,
  AgentRole
} from '../../shared/contracts'
import { getPlatformProfile, listOpenedPlatforms } from '../../shared/platform-registry'
import {
  parseWorkBrief,
  WORK_BRIEF_ISSUE_TYPE_LABELS,
  WORK_BRIEF_OUTCOME_LABELS,
  type WorkBrief,
  type WorkBriefIssueType,
  type WorkBriefOutcome
} from '../../shared/work-brief'
import { getManagerAuthorityBotProfile } from '../members/identity'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import type { AdeStore } from '../db/store'
import { getLatestPlanConfirmation } from '../db/analytics'
import type { PlanConfirmationRecord } from '../db/store-shared'
import { listProjectTaskCommentRows } from '../db/team-collaboration'
import { managerTaskStateVersion } from './manager-versions'
import { listActualCosts } from '../db/actual-costs'
import { listOpenMemberWorkTurnsForMember } from '../db/member-work-turns'
import {
  listUnfinishedObligationViews,
  OBLIGATION_PROMPT_LIMIT
} from '../db/manager-obligations'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import { currentTurnAudience } from './turn-audience'
import type { TeamMemberSummary } from '../../shared/manager-contracts'
import { listTeamMembersReadOnly } from '../db/team-collaboration'
import { listTeamMemberDirectoryReadOnly } from '../db/team-member-lifecycle'
import {
  getWorkOrderBaseline,
  getWorkOrderTaskLink,
  listWorkOrderCriteria,
  listWorkOrderTaskLinks,
  listWorkOrders
} from '../db/work-orders'
import {
  acceptedArtifactRejectionReason,
  isAcceptedArtifact,
  isImportedArtifact
} from '../acceptance/accepted-artifact'
import { plannerExecutionCapabilities, type PlannerExecutionCapability } from '../coordinator/planner'
import { workflowKitCatalogListing, type WorkflowKitListing } from '../executor/workflow-kit-service'
import { workflowCapacity } from '../executor/workflow-capacity'
import { TEXT_INPUT_KINDS } from '../executor/artifact-input'
import { countMemoryChars, selectMemoryForPrompt, withMemoryApproval } from '../memory/prompt-memory'
import { isLearningPromotionCurrent } from '../memory/organization-learning'
import { contextQueryTerms, tokenize } from '../search/tokenize'
import { scoreKeyResults } from '../okr/scoring'
import { listBuiltinTools } from '../tools/tool-registry'
import {
  buildRuntimeCapabilityProfile,
  formatRuntimeCapabilityVerdictSuffix,
  type RuntimeCapabilityProfile,
  type RuntimeCapabilityVerdict
} from '../runtime/runtime-capability-profile'

// ==================== 经营型 Manager 管理上下文（SPEC V1.1 §8） ====================
//
// 每回合一次性、只读地装配经营上下文：
// business / objective / delivery / resource / team / finance / growth / learning / constraint。
// 团队层（V1.5 管家团队名册）是后来加的只读事实层，排在资源层之后；八个既有层的标题与顺序不变。
// 索引类（账号、SKU、任务、阻塞、Sprint、产物、指标、发布、费用、经验、待审批、成员）
// 全部有上限；超限时标记 truncated，并写明「更早的没有带」。
// 数据一律来自既有 store / 领域模块，不在这里计算新事实。

/** 每个索引在上下文里的默认条数上限（最近优先） */
export const MANAGEMENT_CONTEXT_LIMITS = {
  accounts: 20,
  skus: 30,
  tasks: 30,
  artifacts: 20,
  metrics: 20,
  publishes: 20,
  costs: 20,
  memories: 20,
  approvals: 20,
  sprints: 20,
  members: 50
} as const

/**
 * 记忆代查的上限（V1.5 会话上下文期二 §6.6）：被条数上限挡在外面的「已批准经验」里，
 * 按触发文字的查询词命中数最多附 3 条；每条内容按码点计不超过 200 字（截断补的省略号算在内），
 * 合计不超过 800 字符。
 */
export const RELATED_MEMORY_LIMITS = {
  count: 3,
  entryChars: 200,
  totalChars: 800
} as const

export interface BuildManagementContextOptions {
  accountLimit?: number
  skuLimit?: number
  taskLimit?: number
  artifactLimit?: number
  metricLimit?: number
  publishLimit?: number
  costLimit?: number
  memoryLimit?: number
  approvalLimit?: number
  sprintLimit?: number
  memberLimit?: number
  /**
   * 本回合的触发文字（CEO 消息或事件说明，规格 V1.5 会话上下文期二 §6.6）。
   * 只由宿主装配时传进来：模型经 reads 再查 get_project_state 时没有它，自然不带代查。
   */
  relatedQuery?: string
  /**
   * 本回合受众（V1.5 §5.6）：未完成的 CEO 请求只列该受众可读的来源消息。
   * 缺省读当前回合受众（currentTurnAudience），没有时按 team 过滤。
   */
  turnAudience?: MessageAudience
}

export interface ManagementLayerBase {
  truncated: boolean
  truncationNote: string | null
}

export interface ManagementIndex<T> {
  items: T[]
  total: number
  limit: number
  truncated: boolean
  truncationNote: string | null
}

function resolveLimit(value: number | undefined, fallback: number): number {
  if (value == null) return fallback
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`上下文索引上限必须是正整数：${String(value)}`)
  }
  return Math.max(1, Math.floor(value))
}

function buildIndex<T>(label: string, all: readonly T[], limit: number): ManagementIndex<T> {
  const truncated = all.length > limit
  return {
    items: all.slice(0, limit),
    total: all.length,
    limit,
    truncated,
    truncationNote: truncated
      ? `${label}共 ${all.length} 条，这里只带最近 ${limit} 条，更早的没有带`
      : null
  }
}

function layerMeta(indices: readonly ManagementIndex<unknown>[]): ManagementLayerBase {
  const notes = indices
    .map((index) => index.truncationNote)
    .filter((note): note is string => Boolean(note))
  return {
    truncated: notes.length > 0,
    truncationNote: notes.length > 0 ? notes.join('；') : null
  }
}

// ==================== 上下文层结构 ====================

export interface ManagementAccountSummary {
  id: string
  name: string
  platform: Platform
  accountKind: AccountTrack['accountKind']
  stage: AccountStage
  objectiveTitle: string
  objectiveTarget: number
  objectiveCurrent: number
  objectiveUnit: string
  dailyPublishLimit: number
  minPublishIntervalMin: number
  dailyBudgetUsd: number
  statusLight: AccountTrack['statusLight']
}

export interface ManagementSkuSummary {
  id: string
  code: string
  name: string
  category: string
  tier: Sku['tier']
  grossMarginRate: number
  sellingPoints: string[]
  budgetDailyUsd: number
}

export interface BusinessLayer extends ManagementLayerBase {
  project: {
    id: string
    name: string
    market: Project['market']
    category: string
    domain: Project['businessProfile']['domain']
    goal: Project['businessProfile']['goal']
    purpose: Project['businessProfile']['purpose']
  }
  botProfile: {
    name: string
    tagline: string
  }
  accounts: ManagementIndex<ManagementAccountSummary>
  skus: ManagementIndex<ManagementSkuSummary>
}

type Project = NonNullable<ReturnType<AdeStore['getProject']>>

export interface ManagementKeyResultSummary {
  id: string
  title: string
  metric: KrMetricSpec
  direction: KrDirection
  baseline: number
  target: number
  unit: string
  weight: number
  dataSource: string
  latestEvaluation: Pick<KrEvaluation, 'actual' | 'score' | 'evaluatedAt' | 'kind'> | null
}

export interface ManagementWorkOrderSummary {
  id: string
  title: string
  state: string
  baselineVersion: number
  revision: number
  confirmedAt: string | null
  criteria: Array<{ id: string; statement: string; required: boolean }>
  linkedTaskIds: string[]
}

export interface ObjectiveLayer extends ManagementLayerBase {
  objective: Pick<
    Objective,
    'id' | 'title' | 'cycleStart' | 'cycleEnd' | 'status' | 'source'
  > | null
  keyResults: ManagementKeyResultSummary[]
  score: ObjectiveScore | null
  workOrders?: ManagementWorkOrderSummary[]
}

export interface ManagementTaskSummary {
  id: string
  /** 当前状态版本；管理动作的 expectedVersion 从上下文原样回传。 */
  stateVersion: number
  title: string
  status: TaskStatus
  priority: TaskPriority
  taskType: TaskType
  agentRole: AgentRole
  accountTrackId: string | null
  skuId: string | null
  sprintId: string | null
  deliverable: string
  blockedReason: string | null
  errorMessage: string | null
  retryCount: number
  estimatedCostUsd: number
  actualCostUsd: number
  targetArtifactId: string | null
  /** 任务当前的执行成员（V1.5 第二包 §2.2）；没有为 null */
  assigneeMemberId: string | null
  /** 执行成员的显示名（V1.5 管家团队名册 §2.2）；执行人不在名册（如已删除）时为 null，任务行退回只写 id */
  assigneeName: string | null
  /** 这个任务最新一条工作简报的摘要（V1.5 第二包 §2.2）；没有简报为 null */
  latestBrief: WorkBriefSummary | null
  /** 任务卡上的评论数（用户与成员的 message 行，不含 bot 投影与系统行；V1.5 任务卡评论可达性 §2.3） */
  commentCount: number
  /** seq 最大的一条评论摘录；没有评论为 null。text 截到 120 字 */
  latestComment: { text: string; createdAt: string; synced: boolean } | null
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

/**
 * 最新简报的摘要（V1.5 第二包 §2.2）。这份摘要每回合都会预取进管家的提示词，所以字段要短：
 * 自述每项截到 120 字、问题最多 3 条、不带 nextStep（要看全文用 get_task_briefs）。
 * 「成员自述」的三项（done / remaining / needsDecision / issues）是成员的说法，渲染时必须带出处标注。
 */
export interface WorkBriefSummary {
  turnId: string
  outcome: WorkBriefOutcome
  finishedAt: string | null
  /** 下面每项最多 120 字，超出截断 */
  done: string | null
  remaining: string | null
  needsDecision: string | null
  stopReason: string | null
  hostNote: string | null
  /** 最多 3 条，每条说明最多 120 字 */
  issues: Array<{ type: WorkBriefIssueType; text: string }>
  /** 问题或「需要决定」不为空 */
  hasOpenIssues: boolean
  /** 这个任务一共有几条简报 */
  briefCount: number
}

/** 简报摘要的自述文本上限（规格 §2.2：每项最多 120 字） */
const WORK_BRIEF_SUMMARY_TEXT_LIMIT = 120
/** 简报摘要的问题条数上限（规格 §2.2：最多 3 条） */
const WORK_BRIEF_SUMMARY_ISSUE_LIMIT = 3
/** 任务摘要里最近一条评论的摘录上限（V1.5 任务卡评论可达性 §2.3：截到 120 字） */
const TASK_COMMENT_SUMMARY_TEXT_LIMIT = 120

export interface ManagementBlockerSummary {
  taskId: string
  stateVersion: number
  title: string
  status: TaskStatus
  priority: TaskPriority
  blockedReason: string | null
  errorMessage: string | null
}

export interface ManagementSprintSummary {
  id: string
  name: string
  goal: string
  startDate: string
  endDate: string
  status: Sprint['status']
  closedAt: string | null
}

export interface ManagementPlanSummary {
  planId: string
  version: number
  taskCount: number
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
}

export interface ManagementArtifactSummary {
  id: string
  kind: Asset['kind']
  versionNo: number
  outputLabel: string | null
  verificationStatus: AssetVerificationStatus
  taskId: string | null
  runId: string | null
  skuId: string | null
  sha256: string
  durationMs: number | null
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
  /** 是否为已验收产物（复用 acceptance/accepted-artifact.ts 的单一判定） */
  isAccepted: boolean
  rejectionReason: string | null
  origin: 'task_output' | 'imported_asset'
  /** 媒体类产物只能给出宿主证据引用，不返回可伪造的正文 */
  media: boolean
}

export interface DeliveryLayer extends ManagementLayerBase {
  activeSprint: ManagementSprintSummary | null
  /** 最近确认的计划（PlanPatch 的 planId / expectedVersion 真值来源） */
  activePlan: ManagementPlanSummary | null
  sprints: ManagementIndex<ManagementSprintSummary>
  taskStatusCounts: Record<TaskStatus, number>
  tasks: ManagementIndex<ManagementTaskSummary>
  blockers: ManagementIndex<ManagementBlockerSummary>
  artifacts: ManagementIndex<ManagementArtifactSummary>
}

export interface ManagementToolSummary {
  name: string
  description: string
  riskLevel: string
  allowedRoles: AgentRole[]
  requiredCapability?: string
  estimatedCostUsd?: number
  source?: string
  status?: string
}

/** 绑定行带上的档案结论（V1.5 运行时能力档案 §2.2）：宿主确定性算出，只读、不构成授权。 */
export interface ManagementRuntimeCapabilityVerdict {
  manager: RuntimeCapabilityVerdict
  member: RuntimeCapabilityVerdict
  reasons: string[]
}

/** Read-only host admission snapshot. Never a grant, GPU semaphore or cross-project context leak. */
export interface ManagementWorkflowCapacitySummary {
  scope:'single_utility_db_workflow_only'
  projectLimit:number
  projectOccupied:number
  storeLimit:number
  storeOccupied:number
  availableStartSlots:number
  projectReasons:Record<string,number>
  pausedRetainsSlot:true
  unknownRetainsSlot:true
  ordinaryNativeIncluded:false
}

export interface ResourceLayer extends ManagementLayerBase {
  workflowStartCapacity?: ManagementWorkflowCapacitySummary
  capabilities: PlannerExecutionCapability[]
  /** 工作流 Kit 目录（05D D1）：宿主开关关闭时 enabled=false 且不列 Kit */
  workflowKits: {
    enabled: boolean
    kits: readonly WorkflowKitListing[]
  }
  tools: ManagementToolSummary[]
  runtimeBindings: Array<Pick<
    RuntimeBinding,
    'agentRole' | 'runtimeId' | 'modelOverride' | 'mediaRuntimeId' | 'enableAiMediaGen' | 'scope'
  > & {
    /** 该绑定引擎的档案结论；档案构建意外失败时为 null，绑定行保持原样 */
    capability: ManagementRuntimeCapabilityVerdict | null
  }>
}

/**
 * 团队名册里一个成员的只读事实摘要（V1.5 管家团队名册 §2.1）：
 * 谁、什么角色、绑哪个引擎、手上有多少活。不做排序建议、不打分——选谁由模型判断。
 */
export interface ManagementMemberSummary {
  memberId: string
  shortId: string
  displayName: string
  /** agent 是执行成员，user 是项目负责人；管家自己不列 */
  kind: 'agent' | 'user'
  role: string | null
  responsibility: string | null
  status: 'active' | 'inactive'
  runtimeId: string | null
  /** 按成员规则解析出的模型覆盖值；null 表示使用 runtime 默认模型 */
  modelOverride: string | null
  modelReadiness?: import('../../shared/model-readiness').ModelReadiness
  /** 未到终态（todo / running / needs_you / review）且归属这个成员的任务数 */
  openTasks: number
  /** queued 与 running 的回合数 */
  openTurns: number
  /** 这个成员名下任务最新的一条简报；没有为 null */
  latestBrief: WorkBriefSummary | null
}

export interface ManagementTeamLayer extends ManagementLayerBase {
  members: ManagementIndex<ManagementMemberSummary>
}

export interface ManagementCostSummary {
  id: string
  category: CostEntry['category']
  provider: string
  model: string
  amountUsd: number | null
  amount: number | null
  currency: string | null
  source: CostEntry['source']
  evidenceRef: string | null
  occurredAt: string
  taskId: string | null
  runId: string | null
  accountTrackId: string | null
  skuId: string | null
  reservationId: string | null
  reconciliationStatus: CostEntry['reconciliationStatus'] | null
}

export interface ManagementReservationSummary {
  id: string
  taskId: string | null
  runId: string | null
  accountTrackId: string | null
  skuId: string | null
  toolName: string
  provider: string
  operationKey: string
  maxUsd: number
  estimateUsd: number | null
  capEvidenceRef: string
  status: ProductionReservation['status']
  expiresAt: string
  resolvedAt: string | null
  releaseReason: string | null
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
  receiptAmountUsd: number | null
}

export interface FinanceLayer extends ManagementLayerBase {
  budget: {
    dailyLimitUsd: number
    monthlyLimitUsd: number
    productionBudgetConfirmed: boolean
    dailySpentUsd: number
    monthlySpentUsd: number
    dailyPendingUsd: number
    monthlyPendingUsd: number
  }
  actualCosts: ManagementIndex<ManagementCostSummary>
  reservations: ManagementIndex<ManagementReservationSummary>
}

export interface ManagementMetricSummary extends MetricSnapshot {
  accountName: string | null
}

export interface ManagementPublishSummary {
  id: string
  taskId: string
  accountTrackId: string
  artifactId: string | null
  platform: Platform
  platformContentId: string
  publishedUrl: string | null
  source: PublishRecord['source']
  publishedAt: string
}

export interface GrowthLayer extends ManagementLayerBase {
  metrics: ManagementIndex<ManagementMetricSummary>
  publishes: ManagementIndex<ManagementPublishSummary>
}

export interface ManagementMemorySummary {
  id: string
  kind: 'ceo_instruction' | 'approved_retro'
  source: 'ceo' | 'retro'
  content: string
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
  sourceRetrospectiveId: string | null
  approvedContentHash: string | null
}

/**
 * 记忆代查结果（V1.5 会话上下文期二 §6.6）：从被条数上限挡在外面的「已批准经验」里挑出的、
 * 与触发文字最相关的几条。没有触发文字、没超窗或一条都不命中时 items 是空数组。
 */
export interface ManagementRelatedMemories {
  items: ManagementMemorySummary[]
  /** 附上代查之后仍未带出的条数 */
  remainingCount: number
}

export interface LearningLayer extends ManagementLayerBase {
  memories: ManagementIndex<ManagementMemorySummary>
  /** 代查只增不改：已列出的不重复出现，选取与渲染都不动 memories 本身 */
  relatedMemories: ManagementRelatedMemories
}

export interface ConstraintAccountCapability {
  accountId: string
  accountName: string
  platform: Platform
  capabilities: AccountCapabilities
  dailyPublishLimit: number
  minPublishIntervalMin: number
  dailyBudgetUsd: number
  landingUrl: string | null
}

export interface ConstraintApprovalSummary {
  id: string
  kind: Approval['kind']
  title: string
  detail: string
  status: Approval['status']
  taskId: string | null
  accountTrackId: string | null
  artifactId: string | null
  /** 任务当前关联的工单 ID（未关联时为 null）。 */
  workOrderId?: string | null
  createdAt: string
}

export interface ConstraintLayer extends ManagementLayerBase {
  accountCapabilities: ConstraintAccountCapability[]
  platformProfiles: PlatformProfile[]
  budgetLimits: FinanceLayer['budget']
  pendingApprovals: ManagementIndex<ConstraintApprovalSummary>
}

/** 未完成的 CEO 请求（宿主记录，V1.5 §5.6）：只列本回合受众可读的来源消息。 */
export interface ManagementUnfinishedRequestSummary {
  id: string
  state: string
  sourceMessageId: string
  excerpt: string | null
  designatedMemberName: string | null
  tasks: Array<{ id: string; title: string; status: string }>
  lastFailureReason: string | null
  updatedAt: string
}

export interface ManagementContext {
  projectId: string
  generatedAt: string
  business: BusinessLayer
  objective: ObjectiveLayer
  delivery: DeliveryLayer
  resource: ResourceLayer
  /** 团队名册（V1.5 管家团队名册 §2.1）：只读事实层，管家自己那一行不列 */
  team: ManagementTeamLayer
  finance: FinanceLayer
  growth: GrowthLayer
  learning: LearningLayer
  constraint: ConstraintLayer
  /** V1.5 §5.6：未完成的 CEO 请求（可选，旧夹具缺省时渲染不输出该节） */
  unfinishedRequests?: ManagementUnfinishedRequestSummary[]
}

// ==================== 装配 ====================

const TASK_STATUSES: TaskStatus[] = [
  'todo',
  'running',
  'needs_you',
  'review',
  'done',
  'failed',
  'cancelled'
]

function emptyTaskStatusCounts(): Record<TaskStatus, number> {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>
}

function summarizeAccount(account: AccountTrack): ManagementAccountSummary {
  return {
    id: account.id,
    name: account.name,
    platform: account.platform,
    accountKind: account.accountKind,
    stage: account.stage,
    objectiveTitle: account.objectiveTitle,
    objectiveTarget: account.objectiveTarget,
    objectiveCurrent: account.objectiveCurrent,
    objectiveUnit: account.objectiveUnit,
    dailyPublishLimit: account.dailyPublishLimit,
    minPublishIntervalMin: account.minPublishIntervalMin,
    dailyBudgetUsd: account.dailyBudgetUsd,
    statusLight: account.statusLight
  }
}

function summarizeSku(sku: Sku): ManagementSkuSummary {
  return {
    id: sku.id,
    code: sku.code,
    name: sku.name,
    category: sku.category,
    tier: sku.tier,
    grossMarginRate: sku.grossMarginRate,
    sellingPoints: [...sku.sellingPoints],
    budgetDailyUsd: sku.budgetDailyUsd
  }
}

function summarizeSprint(sprint: Sprint): ManagementSprintSummary {
  return {
    id: sprint.id,
    name: sprint.name,
    goal: sprint.goal,
    startDate: sprint.startDate,
    endDate: sprint.endDate,
    status: sprint.status,
    closedAt: sprint.closedAt
  }
}

function truncateBriefText(text: string | null | undefined): string | null {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed) return null
  return trimmed.length > WORK_BRIEF_SUMMARY_TEXT_LIMIT
    ? trimmed.slice(0, WORK_BRIEF_SUMMARY_TEXT_LIMIT)
    : trimmed
}

/** 最新一条简报的摘要（V1.5 第二包 §2.2）；briefCount 是任务名下简报总数。 */
export function summarizeWorkBrief(brief: WorkBrief, briefCount: number): WorkBriefSummary {
  const report = brief.selfReport
  const issues = (report?.issues ?? [])
    .slice(0, WORK_BRIEF_SUMMARY_ISSUE_LIMIT)
    .map((issue) => ({
      type: issue.type,
      text: truncateBriefText(issue.text) ?? ''
    }))
    .filter((issue) => issue.text !== '')
  const needsDecision = truncateBriefText(report?.needsDecision)
  return {
    turnId: brief.turnId,
    outcome: brief.outcome,
    finishedAt: brief.facts.finishedAt,
    done: truncateBriefText(report?.done),
    remaining: truncateBriefText(report?.remaining),
    needsDecision,
    stopReason: truncateBriefText(brief.facts.stopReason),
    hostNote: truncateBriefText(brief.facts.hostNote),
    issues,
    hasOpenIssues: issues.length > 0 || needsDecision !== null,
    briefCount
  }
}

/**
 * 一批任务的最新简报摘要（V1.5 第二包 §2.2）：两条查询拿完全部数据——总数按任务分组，
 * 最新一条按接手提示词与时间线同一的取行口径（finished_at / created_at / id 从新到旧）取每任务第一行。
 * 损坏的 brief_json 按没有简报处理，不报错（不变量 7：旧数据兼容）。
 */
function latestBriefSummaries(store: AdeStore, taskIds: readonly string[]): Map<string, WorkBriefSummary> {
  const map = new Map<string, WorkBriefSummary>()
  if (taskIds.length === 0) return map
  const placeholders = taskIds.map(() => '?').join(', ')
  const countRows = store.db
    .prepare(
      `SELECT task_id, COUNT(*) AS total FROM member_work_turns
        WHERE brief_json IS NOT NULL AND task_id IN (${placeholders})
        GROUP BY task_id`
    )
    .all(...taskIds) as Array<{ task_id?: unknown; total?: unknown }>
  const countByTask = new Map(countRows.map((row) => [String(row.task_id), Number(row.total)]))
  const rows = store.db
    .prepare(
      `SELECT task_id, brief_json FROM member_work_turns
        WHERE brief_json IS NOT NULL AND task_id IN (${placeholders})
        ORDER BY finished_at DESC, created_at DESC, id DESC`
    )
    .all(...taskIds) as Array<{ task_id?: unknown; brief_json?: unknown }>
  const seen = new Set<string>()
  for (const row of rows) {
    const taskId = String(row.task_id)
    if (seen.has(taskId)) continue
    seen.add(taskId)
    const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    if (!brief) continue
    map.set(taskId, summarizeWorkBrief(brief, countByTask.get(taskId) ?? 1))
  }
  return map
}

/** 任务卡评论的摘要：条数与最近一条的 120 字摘录；没有评论时 commentCount 为 0、latestComment 为 null */
interface TaskCommentSummary {
  commentCount: number
  latestComment: ManagementTaskSummary['latestComment']
}

const NO_TASK_COMMENTS: TaskCommentSummary = { commentCount: 0, latestComment: null }

/**
 * 任务卡评论的摘要（V1.5 任务卡评论可达性 §2.3）：项目里全部评论行一次取齐
 * （listProjectTaskCommentRows，判定条件与按任务取的那份查询相同），在内存里按任务归并——
 * 这份摘要每回合都预取，不能在每个任务上各查一次。行按 seq 升序，每个任务最后见到的那条就是最近一条。
 * 只带条数与摘录；要看全用 get_task_discussion。
 */
function taskCommentSummaries(store: AdeStore, projectId: string, tasks: readonly Task[]): Map<string, TaskCommentSummary> {
  const summaries = new Map<string, TaskCommentSummary>()
  for (const task of tasks) summaries.set(task.id, { commentCount: 0, latestComment: null })
  for (const row of listProjectTaskCommentRows(store, projectId)) {
    const summary = summaries.get(String(row.task_id))
    if (!summary) continue
    summary.commentCount += 1
    const body = String(row.body ?? '').trim()
    summary.latestComment = {
      text: body.length > TASK_COMMENT_SUMMARY_TEXT_LIMIT
        ? body.slice(0, TASK_COMMENT_SUMMARY_TEXT_LIMIT)
        : body,
      createdAt: String(row.created_at),
      synced: row.published_to_project_at != null
    }
  }
  return summaries
}

function summarizeTask(
  task: Task,
  latestBrief: WorkBriefSummary | null = null,
  assigneeName: string | null = null,
  comments: TaskCommentSummary = NO_TASK_COMMENTS,
  workOrderId: string | null = null
): ManagementTaskSummary {
  return {
    id: task.id,
    stateVersion: managerTaskStateVersion(task),
    title: task.title,
    status: task.status,
    priority: task.priority,
    taskType: task.taskType,
    agentRole: task.agentRole,
    accountTrackId: task.accountTrackId,
    skuId: task.skuId,
    sprintId: task.sprintId,
    deliverable: task.deliverable,
    blockedReason: task.blockedReason,
    errorMessage: task.errorMessage,
    retryCount: task.retryCount,
    estimatedCostUsd: task.estimatedCostUsd,
    actualCostUsd: task.actualCostUsd,
    targetArtifactId: task.targetArtifactId,
    assigneeMemberId: task.assigneeMemberId ?? null,
    assigneeName,
    latestBrief,
    commentCount: comments.commentCount,
    latestComment: comments.latestComment,
    ...(workOrderId ? { workOrderId } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt
  }
}

function isBlockedTask(task: Task): boolean {
  return (
    task.status === 'needs_you' ||
    task.status === 'failed' ||
    task.status === 'review' ||
    Boolean(task.blockedReason)
  )
}

function summarizeArtifact(store: AdeStore, projectId: string, asset: Asset): ManagementArtifactSummary {
  const accepted = isAcceptedArtifact(store, projectId, asset)
  return {
    id: asset.id,
    kind: asset.kind,
    versionNo: asset.versionNo,
    outputLabel: asset.outputLabel,
    verificationStatus: asset.verificationStatus,
    taskId: asset.taskId,
    runId: asset.runId,
    skuId: asset.skuId,
    sha256: asset.sha256,
    durationMs: asset.durationMs,
    createdAt: asset.createdAt,
    isAccepted: accepted,
    rejectionReason: accepted ? null : acceptedArtifactRejectionReason(store, projectId, asset),
    origin: isImportedArtifact(asset) ? 'imported_asset' : 'task_output',
    media: !TEXT_INPUT_KINDS.has(asset.kind)
  }
}

function summarizeReservation(reservation: ProductionReservation): ManagementReservationSummary {
  return {
    id: reservation.id,
    taskId: reservation.taskId,
    runId: reservation.runId,
    accountTrackId: reservation.accountTrackId,
    skuId: reservation.skuId,
    toolName: reservation.toolName,
    provider: reservation.provider,
    operationKey: reservation.operationKey,
    maxUsd: reservation.maxUsd,
    estimateUsd: reservation.estimateUsd,
    capEvidenceRef: reservation.capEvidenceRef,
    status: reservation.status,
    expiresAt: reservation.expiresAt,
    resolvedAt: reservation.resolvedAt,
    releaseReason: reservation.releaseReason,
    createdAt: reservation.createdAt,
    receiptAmountUsd: reservation.receipt?.amountUsd ?? null
  }
}

function compareIsoDesc(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (!a) return 1
  if (!b) return -1
  return a < b ? 1 : -1
}

// ==================== 团队名册（V1.5 管家团队名册 §2.1） ====================

/** 在办任务的状态口径：团队层与只读工具 get_team 共用，只认归属（assigneeMemberId）到这个成员的任务。 */
export const MANAGEMENT_MEMBER_OPEN_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'todo',
  'running',
  'needs_you',
  'review'
])

export interface ManagementTeamRoster {
  /** 排序并按上限截断后的名册索引（团队层用） */
  members: ManagementIndex<ManagementMemberSummary>
  /** 排序后、未截断的全量名册（get_team 按成员 id 查单个成员用，避免被上限挡住真实成员） */
  all: ManagementMemberSummary[]
  /** 成员 id → 显示名，供任务摘要标注执行人名字 */
  nameById: Map<string, string>
}

function summarizeRosterMember(
  entry: TeamMemberSummary,
  kind: 'agent' | 'user',
  tasks: readonly Task[],
  store: AdeStore,
  projectId: string
): ManagementMemberSummary {
  const openTasks = tasks.filter(
    (task) => task.assigneeMemberId === entry.memberId && MANAGEMENT_MEMBER_OPEN_TASK_STATUSES.has(task.status)
  )
  const openTurns = listOpenMemberWorkTurnsForMember(store, projectId, entry.memberId).length
  // 最近简报复用任务摘要的 latestBriefSummaries（同一取行口径：finished_at / created_at / id 从新到旧）。
  // map 按这个顺序插入，第一个值就是这个成员在办任务里最新的一条；没有为 null。
  const latestBrief = latestBriefSummaries(store, openTasks.map((task) => task.id)).values().next().value ?? null
  const resolvedRuntime = kind === 'agent'
    ? resolveMemberRuntimeForMember(store, { projectId, memberId: entry.memberId })
    : null
  return {
    memberId: entry.memberId,
    shortId: entry.shortId,
    displayName: entry.displayName,
    kind,
    role: entry.role || null,
    responsibility: entry.responsibility || null,
    status: entry.status,
    runtimeId: entry.runtimeId || null,
    modelOverride: resolvedRuntime?.modelOverride ?? null,
    ...(resolvedRuntime?.runtimeId ? { modelReadiness: modelReadiness(store, {
      runtimeId: resolvedRuntime.runtimeId, modelOverride: resolvedRuntime.modelOverride, endpointId: resolvedRuntime.endpointId
    }) } : {}),
    openTasks: openTasks.length,
    openTurns,
    latestBrief
  }
}

/**
 * 团队名册的唯一装配路径（团队层与 get_team 共用）：数据只来自既有函数，不在这里算新事实。
 * 名册来自只读目录（不补建默认团队——这条路径每回合都被预取，读路径不能写库），
 * 去掉管家那一行（管家是读这份状态的人）；负责人排最前，其余按显示名。
 */
export function buildManagementTeamRoster(store: AdeStore, projectId: string, limit: number): ManagementTeamRoster {
  const views = listTeamMembersReadOnly(store, projectId)
  const directory = listTeamMemberDirectoryReadOnly(store, projectId)
  // 目录摘要不带 kind，用同一名册的成员视图对齐
  const kindById = new Map(views.map((view) => [view.id, view.kind]))
  const tasks = store.listTasks(projectId)
  const all = directory
    .flatMap((entry) => {
      const kind = kindById.get(entry.memberId)
      return kind === 'agent' || kind === 'user' ? [{ entry, kind }] : []
    })
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1
      const byName = a.entry.displayName.localeCompare(b.entry.displayName)
      if (byName !== 0) return byName
      return a.entry.memberId.localeCompare(b.entry.memberId)
    })
    .map(({ entry, kind }) => summarizeRosterMember(entry, kind, tasks, store, projectId))
  return {
    members: buildIndex('成员', all, limit),
    all,
    nameById: new Map(all.map((member) => [member.memberId, member.displayName]))
  }
}

/** 按码点截断到 maxChars；需要截断时补省略号，省略号算在 maxChars 里 */
function takeWithinChars(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return chars.slice(0, maxChars - 1).join('') + '…'
}

/**
 * 记忆代查（V1.5 会话上下文期二 §6.6）：只在「已批准经验」真的有记忆被条数上限挡在外面时才查。
 * 查询端与检索层用同一个切词（contextQueryTerms）；记忆侧用入库端同一切词（tokenize）后按空格
 * 切成集合，数命中查询词的个数。命中多的在前，一样多时新的在前；没有触发文字或一条都不命中时
 * 不附（空数组），上下文其余部分一概不动。
 */
function selectRelatedMemories(
  heldOut: readonly ManagementMemorySummary[],
  relatedQuery: string | undefined
): ManagementRelatedMemories {
  const notCarried: ManagementRelatedMemories = { items: [], remainingCount: heldOut.length }
  const query = relatedQuery?.trim()
  if (!query || heldOut.length === 0) return notCarried
  const terms = contextQueryTerms(query)
  if (terms.length === 0) return notCarried
  const ranked = heldOut
    .map((memory) => {
      const tokens = new Set(tokenize(memory.content).split(/\s+/).filter(Boolean))
      return { memory, hits: terms.filter((term) => tokens.has(term)).length }
    })
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => {
      if (a.hits !== b.hits) return b.hits - a.hits
      return compareIsoDesc(a.memory.createdAt, b.memory.createdAt)
    })
  const items: ManagementMemorySummary[] = []
  let usedChars = 0
  for (const { memory } of ranked) {
    if (items.length >= RELATED_MEMORY_LIMITS.count) break
    const allowance = Math.min(
      RELATED_MEMORY_LIMITS.entryChars,
      RELATED_MEMORY_LIMITS.totalChars - usedChars
    )
    if (allowance <= 0) break
    const content = takeWithinChars(memory.content, allowance)
    usedChars += countMemoryChars(content)
    items.push({ ...memory, content })
  }
  return { items, remainingCount: heldOut.length - items.length }
}

export function buildManagementContext(
  store: AdeStore,
  projectId: string,
  options?: BuildManagementContextOptions
): ManagementContext {
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`Project not found: ${projectId}`)
  }

  const limits = {
    accounts: resolveLimit(options?.accountLimit, MANAGEMENT_CONTEXT_LIMITS.accounts),
    skus: resolveLimit(options?.skuLimit, MANAGEMENT_CONTEXT_LIMITS.skus),
    tasks: resolveLimit(options?.taskLimit, MANAGEMENT_CONTEXT_LIMITS.tasks),
    artifacts: resolveLimit(options?.artifactLimit, MANAGEMENT_CONTEXT_LIMITS.artifacts),
    metrics: resolveLimit(options?.metricLimit, MANAGEMENT_CONTEXT_LIMITS.metrics),
    publishes: resolveLimit(options?.publishLimit, MANAGEMENT_CONTEXT_LIMITS.publishes),
    costs: resolveLimit(options?.costLimit, MANAGEMENT_CONTEXT_LIMITS.costs),
    memories: resolveLimit(options?.memoryLimit, MANAGEMENT_CONTEXT_LIMITS.memories),
    approvals: resolveLimit(options?.approvalLimit, MANAGEMENT_CONTEXT_LIMITS.approvals),
    sprints: resolveLimit(options?.sprintLimit, MANAGEMENT_CONTEXT_LIMITS.sprints),
    members: resolveLimit(options?.memberLimit, MANAGEMENT_CONTEXT_LIMITS.members)
  }

  // ---------- business ----------
  const profile = getManagerAuthorityBotProfile(store, projectId)
  const accountTracks = store.listAccountTracks(projectId)
  const skus = store.listSkus(projectId)
  const accountsIndex = buildIndex(
    '账号',
    [...accountTracks]
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
      .map(summarizeAccount),
    limits.accounts
  )
  const skusIndex = buildIndex(
    'SKU',
    [...skus].sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt)).map(summarizeSku),
    limits.skus
  )
  const business: BusinessLayer = {
    ...layerMeta([accountsIndex, skusIndex]),
    project: {
      id: project.id,
      name: project.name,
      market: project.market,
      category: project.category,
      domain: project.businessProfile.domain,
      goal: project.businessProfile.goal,
      purpose: project.businessProfile.purpose
    },
    botProfile: {
      name: profile.name,
      tagline: profile.tagline
    },
    accounts: accountsIndex,
    skus: skusIndex
  }

  // ---------- objective ----------
  const objective = store.getActiveObjective(projectId)
  const keyResults = objective ? store.listKeyResults(objective.id) : []
  const latestEvaluations = objective ? store.getLatestKrEvaluations(objective.id) : []
  const evaluationByKr = new Map(latestEvaluations.map((evaluation) => [evaluation.keyResultId, evaluation]))
  const score =
    objective && latestEvaluations.length > 0
      ? scoreKeyResults(
          keyResults,
          new Map(latestEvaluations.map((evaluation) => [evaluation.keyResultId, evaluation.score]))
        )
      : null
  const projectWorkOrders: ManagementWorkOrderSummary[] = listWorkOrders(store, projectId).map((order) => {
    const baseline = order.baselineVersion >= 1 ? getWorkOrderBaseline(store, order.id, order.baselineVersion) : null
    const criteria = order.baselineVersion >= 1
      ? listWorkOrderCriteria(store, order.id, order.baselineVersion)
      : []
    const links = order.baselineVersion >= 1
      ? listWorkOrderTaskLinks(store, order.id, order.baselineVersion)
      : []
    return {
      id: order.id,
      title: order.title,
      state: order.state,
      baselineVersion: order.baselineVersion,
      revision: order.revision,
      confirmedAt: baseline?.approvedAt ?? null,
      criteria: criteria.map((criterion) => ({
        id: criterion.id,
        statement: criterion.statement,
        required: criterion.required
      })),
      linkedTaskIds: links.map((link) => link.taskId)
    }
  })
  const objectiveLayer: ObjectiveLayer = {
    truncated: false,
    truncationNote: null,
    objective: objective
      ? {
          id: objective.id,
          title: objective.title,
          cycleStart: objective.cycleStart,
          cycleEnd: objective.cycleEnd,
          status: objective.status,
          source: objective.source
        }
      : null,
    keyResults: keyResults.map((kr): ManagementKeyResultSummary => {
      const evaluation = evaluationByKr.get(kr.id)
      return {
        id: kr.id,
        title: kr.title,
        metric: kr.metric,
        direction: kr.direction,
        baseline: kr.baseline,
        target: kr.target,
        unit: kr.unit,
        weight: kr.weight,
        dataSource: kr.dataSource,
        latestEvaluation: evaluation
          ? {
              actual: evaluation.actual,
              score: evaluation.score,
              evaluatedAt: evaluation.evaluatedAt,
              kind: evaluation.kind
            }
          : null
      }
    }),
    score,
    ...(projectWorkOrders.length > 0 ? { workOrders: projectWorkOrders } : {})
  }

  // ---------- delivery ----------
  // 团队名册先于交付层装配：任务摘要的执行人名字来自这份名册（V1.5 管家团队名册 §2.2）。
  const teamRoster = buildManagementTeamRoster(store, projectId, limits.members)
  const tasks = store.listTasks(projectId)
  const taskStatusCounts = emptyTaskStatusCounts()
  for (const task of tasks) {
    taskStatusCounts[task.status] = (taskStatusCounts[task.status] ?? 0) + 1
  }
  const sprints = store.listSprints(projectId)
  const activeSprint = store.getActiveSprint(projectId)
  const sprintsIndex = buildIndex('Sprint', sprints.map(summarizeSprint), limits.sprints)
  const briefSummaries = latestBriefSummaries(store, tasks.map((task) => task.id))
  const commentSummaries = taskCommentSummaries(store, projectId, tasks)
  const tasksIndex = buildIndex(
    '任务',
    tasks.map((task) =>
      summarizeTask(
        task,
        briefSummaries.get(task.id) ?? null,
        task.assigneeMemberId ? teamRoster.nameById.get(task.assigneeMemberId) ?? null : null,
        commentSummaries.get(task.id) ?? NO_TASK_COMMENTS,
        getWorkOrderTaskLink(store, task.id)?.orderId ?? null
      )
    ),
    limits.tasks
  )
  const blockers = tasks.filter(isBlockedTask)
  const summarizePlan = (plan: PlanConfirmationRecord | null): ManagementPlanSummary | null =>
    plan
      ? {
          planId: plan.previewToken,
          version: plan.version,
          taskCount: plan.taskIds.length,
          createdAt: plan.createdAt
        }
      : null
  const latestPlan = getLatestPlanConfirmation(store, projectId)
  const blockersIndex = buildIndex(
    '阻塞任务',
    blockers.map((task): ManagementBlockerSummary => ({
      taskId: task.id,
      stateVersion: managerTaskStateVersion(task),
      title: task.title,
      status: task.status,
      priority: task.priority,
      blockedReason: task.blockedReason,
      errorMessage: task.errorMessage
    })),
    limits.tasks
  )
  const assets = store.listAssets(projectId)
  const artifactsIndex = buildIndex(
    '产物',
    assets.map((asset) => summarizeArtifact(store, projectId, asset)),
    limits.artifacts
  )
  const delivery: DeliveryLayer = {
    ...layerMeta([sprintsIndex, tasksIndex, blockersIndex, artifactsIndex]),
    activeSprint: activeSprint ? summarizeSprint(activeSprint) : null,
    activePlan: summarizePlan(latestPlan),
    sprints: sprintsIndex,
    taskStatusCounts,
    tasks: tasksIndex,
    blockers: blockersIndex,
    artifacts: artifactsIndex
  }

  // ---------- resource ----------
  // 绑定行的结论来自 §2.1 的只读档案；同一引擎只算一次，失败时该行不带结论（null）
  const capabilityCache = new Map<string, ManagementRuntimeCapabilityVerdict | null>()
  const capabilityFor = (runtimeId: string): ManagementRuntimeCapabilityVerdict | null => {
    const cached = capabilityCache.get(runtimeId)
    if (cached !== undefined) return cached
    let verdict: ManagementRuntimeCapabilityVerdict | null = null
    try {
      const profile: RuntimeCapabilityProfile = buildRuntimeCapabilityProfile(store, runtimeId)
      verdict = { manager: profile.verdict.manager, member: profile.verdict.member, reasons: [...profile.verdict.reasons] }
    } catch {
      verdict = null
    }
    capabilityCache.set(runtimeId, verdict)
    return verdict
  }
  const runtimeBindings = store.listRuntimeBindings(projectId).map((binding) => ({
    agentRole: binding.agentRole,
    runtimeId: binding.runtimeId,
    modelOverride: binding.modelOverride,
    mediaRuntimeId: binding.mediaRuntimeId,
    enableAiMediaGen: binding.enableAiMediaGen,
    scope: binding.scope,
    capability: capabilityFor(binding.runtimeId)
  }))
  // Noodle-like deterministic capacity snapshot, scoped to project; cross-project occupancy is aggregate only.
  const workflowAdmission = workflowCapacity(store,projectId)
  const projectReasons:Record<string,number> = {}
  for(const occupant of workflowAdmission.occupants) {
    if(occupant.projectId===projectId)projectReasons[occupant.reason]=(projectReasons[occupant.reason]??0)+1
  }
  const resource: ResourceLayer = {
    workflowStartCapacity:{scope:'single_utility_db_workflow_only',projectLimit:workflowAdmission.projectLimit,projectOccupied:workflowAdmission.projectOccupied,storeLimit:workflowAdmission.deviceLimit,storeOccupied:workflowAdmission.deviceOccupied,availableStartSlots:Math.max(0,Math.min(workflowAdmission.projectLimit-workflowAdmission.projectOccupied,workflowAdmission.deviceLimit-workflowAdmission.deviceOccupied)),projectReasons,pausedRetainsSlot:true,unknownRetainsSlot:true,ordinaryNativeIncluded:false},
    truncated: false,
    truncationNote: null,
    capabilities: plannerExecutionCapabilities(),
    workflowKits: workflowKitCatalogListing(),
    tools: listBuiltinTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      riskLevel: tool.riskLevel,
      allowedRoles: [...tool.allowedRoles],
      ...(tool.requiredCapability ? { requiredCapability: tool.requiredCapability } : {}),
      estimatedCostUsd: tool.estimatedCostUsd,
      source: tool.source,
      status: tool.status
    })),
    runtimeBindings
  }

  // ---------- team（V1.5 管家团队名册 §2.1）：只读事实层，位置在资源层之后 ----------
  const team: ManagementTeamLayer = {
    ...layerMeta([teamRoster.members]),
    members: teamRoster.members
  }

  // ---------- finance ----------
  const budget = {
    dailyLimitUsd: project.budgetDailyUsd,
    monthlyLimitUsd: project.budgetMonthlyUsd,
    productionBudgetConfirmed: project.productionBudgetConfirmed === true,
    dailySpentUsd: store.getDailySpend({ projectId }),
    monthlySpentUsd: store.getMonthlySpend({ projectId }),
    dailyPendingUsd: store.pendingProductionUsd({ projectId }, 'day'),
    monthlyPendingUsd: store.pendingProductionUsd({ projectId }, 'month')
  }
  const actualCosts = listActualCosts(store, projectId).map((entry): ManagementCostSummary => ({
    id: entry.id,
    category: entry.category,
    provider: entry.provider,
    model: entry.model,
    amountUsd: entry.amountUsd,
    amount: entry.amount,
    currency: entry.currency,
    source: entry.source,
    evidenceRef: entry.evidenceRef,
    occurredAt: entry.occurredAt,
    taskId: entry.taskId,
    runId: entry.taskRunId ?? null,
    accountTrackId: entry.accountTrackId,
    skuId: entry.skuId,
    reservationId: entry.reservationId ?? null,
    reconciliationStatus: entry.reconciliationStatus ?? null
  }))
  const costsIndex = buildIndex('实际费用', actualCosts, limits.costs)
  const reservations = store
    .listProductionReservations(projectId)
    .map(summarizeReservation)
    .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
  const reservationsIndex = buildIndex('费用预占', reservations, limits.costs)
  const finance: FinanceLayer = {
    ...layerMeta([costsIndex, reservationsIndex]),
    budget,
    actualCosts: costsIndex,
    reservations: reservationsIndex
  }

  // ---------- growth ----------
  const accountNameById = new Map(accountTracks.map((account) => [account.id, account.name]))
  const metricSnapshots = store
    .listMetricSnapshots({ accountTrackIds: accountTracks.map((account) => account.id) })
    .map((snapshot): ManagementMetricSummary => ({
      ...snapshot,
      accountName: accountNameById.get(snapshot.accountTrackId) ?? null
    }))
    .sort((a, b) => {
      const byDate = compareIsoDesc(a.observedDate, b.observedDate)
      if (byDate !== 0) return byDate
      return compareIsoDesc(a.capturedAt, b.capturedAt)
    })
  const metricsIndex = buildIndex('指标快照', metricSnapshots, limits.metrics)
  const publishes = store
    .listPublishRecords(projectId)
    .map((record): ManagementPublishSummary => ({
      id: record.id,
      taskId: record.taskId,
      accountTrackId: record.accountTrackId,
      artifactId: record.artifactId,
      platform: record.platform,
      platformContentId: record.platformContentId,
      publishedUrl: record.publishedUrl,
      source: record.source,
      publishedAt: record.publishedAt
    }))
    .sort((a, b) => compareIsoDesc(a.publishedAt, b.publishedAt))
  const publishesIndex = buildIndex('已登记发布内容', publishes, limits.publishes)
  const growth: GrowthLayer = {
    ...layerMeta([metricsIndex, publishesIndex]),
    metrics: metricsIndex,
    publishes: publishesIndex
  }

  // ---------- learning ----------
  // 只带已确认的来源：CEO 交代，以及经过批准且内容哈希匹配的复盘经验。
  // 管家记录（V1.5 管家写记忆）不是 CEO 的确认，也不进这里（规格 §2.3 的既有收录范围不变）。
  const promptMemories = withMemoryApproval(
    store,
    selectMemoryForPrompt(store.listProjectMemory(projectId))
  )
  const approvedMemories = promptMemories
    .filter(
      (entry) =>
        entry.source === 'ceo' ||
        (entry.source === 'retro' && entry.approvedRetro && isLearningPromotionCurrent(store, projectId, entry))
    )
    .map((entry): ManagementMemorySummary => ({
      id: entry.id,
      kind: entry.source === 'ceo' ? 'ceo_instruction' : 'approved_retro',
      source: entry.source === 'ceo' ? 'ceo' : 'retro',
      content: entry.content,
      createdAt: entry.createdAt,
      sourceRetrospectiveId: entry.sourceRetrospectiveId,
      approvedContentHash: entry.approvedContentHash ?? null
    }))
  const memoriesIndex = buildIndex('已批准经验', approvedMemories, limits.memories)
  // 代查只从被条数上限挡在外面的那部分选；selectMemoryForPrompt 没选进来的那一层是既有行为，不在这里补
  const heldOutMemories = approvedMemories.slice(memoriesIndex.items.length)
  const learning: LearningLayer = {
    ...layerMeta([memoriesIndex]),
    memories: memoriesIndex,
    relatedMemories: selectRelatedMemories(heldOutMemories, options?.relatedQuery)
  }

  // ---------- constraint ----------
  const usedPlatforms = Array.from(new Set(accountTracks.map((account) => account.platform)))
  const platformProfiles =
    usedPlatforms.length > 0
      ? usedPlatforms
          .map((platform) => getPlatformProfile(platform))
          .filter((profile): profile is PlatformProfile => profile !== null)
      : listOpenedPlatforms()
  const pendingApprovals = store
    .listApprovals(projectId)
    .filter((approval) => approval.status === 'pending')
    .map((approval): ConstraintApprovalSummary => ({
      id: approval.id,
      kind: approval.kind,
      title: approval.title,
      detail: approval.detail,
      status: approval.status,
      taskId: approval.taskId,
      accountTrackId: approval.accountTrackId,
      artifactId: approval.artifactId,
      createdAt: approval.createdAt
    }))
    .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
  const approvalsIndex = buildIndex('待审批', pendingApprovals, limits.approvals)
  const constraint: ConstraintLayer = {
    ...layerMeta([approvalsIndex]),
    accountCapabilities: accountTracks.map((account) => ({
      accountId: account.id,
      accountName: account.name,
      platform: account.platform,
      capabilities: { ...account.capabilities },
      dailyPublishLimit: account.dailyPublishLimit,
      minPublishIntervalMin: account.minPublishIntervalMin,
      dailyBudgetUsd: account.dailyBudgetUsd,
      landingUrl: account.landingUrlOverride
    })),
    platformProfiles: platformProfiles.map((profile) => ({
      ...profile,
      contentTypes: [...profile.contentTypes],
      supportedMetrics: [...profile.supportedMetrics],
      skillIds: [...profile.skillIds],
      accountKinds: [...profile.accountKinds]
    })),
    budgetLimits: { ...budget },
    pendingApprovals: approvalsIndex
  }

  // ---------- unfinished CEO requests (V1.5 §5.6) ----------
  const turnAudience = options?.turnAudience ?? currentTurnAudience(projectId) ?? 'team'
  const unfinishedRequests = listUnfinishedObligationViews(store, projectId, {
    turnAudience,
    limit: OBLIGATION_PROMPT_LIMIT
  }).map(
    (view): ManagementUnfinishedRequestSummary => ({
      id: view.obligation.id,
      state: view.obligation.state,
      sourceMessageId: view.obligation.sourceMessageId,
      excerpt: view.excerpt,
      designatedMemberName: view.designatedMemberName,
      tasks: view.tasks.map((task) => ({ id: task.id, title: task.title, status: task.status })),
      lastFailureReason: view.lastFailureReason,
      updatedAt: view.obligation.updatedAt
    })
  )

  return {
    projectId,
    generatedAt: new Date().toISOString(),
    business,
    objective: objectiveLayer,
    delivery,
    resource,
    team,
    finance,
    growth,
    learning,
    constraint,
    unfinishedRequests
  }
}

// ==================== 中文提示词渲染 ====================

function pushTruncation(lines: string[], layer: ManagementLayerBase): void {
  if (!layer.truncated) return
  lines.push(`[已截断] ${layer.truncationNote ?? '部分内容没有带'}`)
}

function yn(value: boolean): string {
  return value ? '是' : '否'
}

function fmtNumber(value: number | null | undefined): string {
  return value == null ? '无数据' : String(value)
}

function fmtMoney(value: number | null | undefined): string {
  return value == null ? '无数据' : `$${value}`
}

function renderMetricValues(metric: MetricSnapshot): string {
  const parts: string[] = []
  if (metric.followers != null) parts.push(`粉丝 ${metric.followers}`)
  if (metric.views != null) parts.push(`播放 ${metric.views}`)
  if (metric.completionRate != null) parts.push(`完播率 ${metric.completionRate}`)
  if (metric.completedViews != null) parts.push(`完播次数 ${metric.completedViews}`)
  if (metric.completionViews != null) parts.push(`完播统计播放 ${metric.completionViews}`)
  if (metric.clicks != null) parts.push(`点击 ${metric.clicks}`)
  if (metric.organicGmvUsd != null) parts.push(`自然 GMV ${fmtMoney(metric.organicGmvUsd)}`)
  if (metric.paidGmvUsd != null) parts.push(`付费 GMV ${fmtMoney(metric.paidGmvUsd)}`)
  if (metric.adSpendUsd != null) parts.push(`广告花费 ${fmtMoney(metric.adSpendUsd)}`)
  return parts.length > 0 ? parts.join('，') : '无指标值'
}

function renderAccountCapability(capability: AccountCapabilities): string {
  return `浏览 ${yn(capability.canBrowse)}，发布 ${yn(capability.canPublish)}，挂商品 ${yn(capability.canAttachProduct)}，自动发布 ${yn(capability.canAutoPublish)}，广告花费 ${yn(capability.canSpendAds)}`
}

/**
 * 任务行里的最新简报段（V1.5 第二包 §2.2）。事实段与成员自述段分开标注——自述三项必须
 * 带「成员自述」出处，不能混写成宿主事实。没有简报时这段不进 extra，任务行与改动前逐字一致。
 */
function renderTaskBriefInline(brief: WorkBriefSummary): string {
  const parts: string[] = []
  const facts: string[] = []
  if (brief.stopReason) facts.push(`停止原因：${brief.stopReason}`)
  if (brief.hostNote) facts.push(`宿主说明：${brief.hostNote}`)
  if (facts.length > 0) parts.push(`事实：${facts.join('；')}`)
  const report: string[] = []
  if (brief.done) report.push(`做成了什么：${brief.done}`)
  if (brief.remaining) report.push(`没做完：${brief.remaining}`)
  for (const issue of brief.issues) {
    report.push(`问题[${WORK_BRIEF_ISSUE_TYPE_LABELS[issue.type]}]：${issue.text}`)
  }
  if (brief.needsDecision) report.push(`需要决定：${brief.needsDecision}`)
  if (report.length > 0) {
    parts.push(`成员自述：${report.join('；')}`)
  } else {
    parts.push('成员自述：这一轮成员没有留下自述')
  }
  return `最新简报（第 ${brief.briefCount} 轮 · ${WORK_BRIEF_OUTCOME_LABELS[brief.outcome]}）：${parts.join('｜')}`
}

/** 把管理上下文渲染成放进提示词的中文文本；只使用上下文中已有的数字与结论 */
export function renderManagementContextAsText(ctx: ManagementContext): string {
  const lines: string[] = []

  // 1. business
  lines.push('【业务】')
  pushTruncation(lines, ctx.business)
  const project = ctx.business.project
  lines.push(
    `项目：${project.name}（id=${project.id}，市场：${project.market}，品类：${project.category}，业务领域：${project.domain}，经营目标：${project.goal ?? '未确认'}，用途：${project.purpose}）`
  )
  lines.push(`管家介绍：${ctx.business.botProfile.name}（${ctx.business.botProfile.tagline}）`)
  lines.push(`账号（共 ${ctx.business.accounts.total} 个）：`)
  if (ctx.business.accounts.items.length > 0) {
    for (const account of ctx.business.accounts.items) {
      lines.push(
        `- ${account.name}（${account.platform}，${account.accountKind}，阶段 ${account.stage}，阶段目标：${account.objectiveTitle} ${account.objectiveCurrent}/${account.objectiveTarget}${account.objectiveUnit ? ` ${account.objectiveUnit}` : ''}，日发布上限 ${account.dailyPublishLimit}，最短发布间隔 ${account.minPublishIntervalMin} 分钟，日预算 ${fmtMoney(account.dailyBudgetUsd)}）`
      )
    }
  } else {
    lines.push('- （暂无账号）')
  }
  lines.push(`SKU（共 ${ctx.business.skus.total} 个）：`)
  if (ctx.business.skus.items.length > 0) {
    for (const sku of ctx.business.skus.items) {
      lines.push(
        `- ${sku.code} ${sku.name}（${sku.tier} 级，品类 ${sku.category}，毛利率 ${sku.grossMarginRate}，日预算 ${fmtMoney(sku.budgetDailyUsd)}，卖点：${sku.sellingPoints.length > 0 ? sku.sellingPoints.join('、') : '暂无'}）`
      )
    }
  } else {
    lines.push('- （暂无 SKU）')
  }

  // 2. objective
  lines.push('【目标】')
  if (ctx.objective.objective) {
    const objective = ctx.objective.objective
    lines.push(
      `当前周期：${objective.cycleStart} 至 ${objective.cycleEnd}（${objective.status}，来源 ${objective.source}）：${objective.title}`
    )
    if (ctx.objective.keyResults.length > 0) {
      for (const kr of ctx.objective.keyResults) {
        const evaluation = kr.latestEvaluation
        const actual =
          evaluation?.actual != null
            ? `${evaluation.actual}${kr.unit ? ` ${kr.unit}` : ''}`
            : '暂无数据'
        const scoreText =
          evaluation?.score != null ? `${evaluation.score}` : '未评分'
        lines.push(
          `- ${kr.title}：目标 ${kr.target}${kr.unit ? ` ${kr.unit}` : ''}，基线 ${kr.baseline}，方向 ${kr.direction}，权重 ${kr.weight}，当前 ${actual}，评分 ${scoreText}，数据来源：${kr.dataSource}`
        )
      }
    } else {
      lines.push('- （暂无关键结果）')
    }
    if (ctx.objective.score) {
      lines.push(
        `目标得分：${ctx.objective.score.score ?? '无数据'}（${ctx.objective.score.verdict}，已评 ${ctx.objective.score.evaluatedCount} 条，缺数据 ${ctx.objective.score.missingDataCount} 条）`
      )
    } else {
      lines.push('目标得分：暂无评分')
    }
  } else {
    lines.push('当前没有进行中的周期目标。')
  }
  if (ctx.objective.workOrders && ctx.objective.workOrders.length > 0) {
    lines.push(`经营工单（共 ${ctx.objective.workOrders.length} 条）：`)
    for (const wo of ctx.objective.workOrders) {
      const criteriaText = wo.criteria.length > 0
        ? wo.criteria.map((c) => `${c.id}${c.required ? '(必需)' : '(可选)'}`).join('、')
        : '无已确认条件'
      const confirmedText = wo.confirmedAt ? `，确认于 ${wo.confirmedAt}` : ''
      lines.push(
        `- ${wo.id}「${wo.title}」状态=${wo.state}，基线=v${wo.baselineVersion}（r${wo.revision}${confirmedText}），条件=[${criteriaText}]，已关联任务=${wo.linkedTaskIds.length}项`
      )
    }
  }

  // 3. delivery
  lines.push('【交付】')
  pushTruncation(lines, ctx.delivery)
  if (ctx.delivery.activeSprint) {
    const sprint = ctx.delivery.activeSprint
    lines.push(
      `当前 Sprint：${sprint.name}（${sprint.startDate} 至 ${sprint.endDate}，${sprint.status}）：${sprint.goal}`
    )
  } else {
    lines.push('当前 Sprint：无')
  }
  if (ctx.delivery.activePlan) {
    const plan = ctx.delivery.activePlan
    lines.push(
      `最近确认的计划：planId=${plan.planId}，version=${plan.version}，覆盖任务 ${plan.taskCount} 项，确认于 ${plan.createdAt}`
    )
  } else {
    lines.push('最近确认的计划：无')
  }
  lines.push(`历史 Sprint（共 ${ctx.delivery.sprints.total} 个）：${ctx.delivery.sprints.items.length > 0 ? ctx.delivery.sprints.items.map((sprint) => `${sprint.name}（${sprint.status}）`).join('；') : '暂无'}`)
  lines.push(
    `任务状态统计：todo ${ctx.delivery.taskStatusCounts.todo}，running ${ctx.delivery.taskStatusCounts.running}，needs_you ${ctx.delivery.taskStatusCounts.needs_you}，review ${ctx.delivery.taskStatusCounts.review}，done ${ctx.delivery.taskStatusCounts.done}，failed ${ctx.delivery.taskStatusCounts.failed}，cancelled ${ctx.delivery.taskStatusCounts.cancelled}`
  )
  lines.push(`任务（共 ${ctx.delivery.tasks.total} 条）：`)
  if (ctx.delivery.tasks.items.length > 0) {
    for (const task of ctx.delivery.tasks.items) {
      const extra = [
        // 执行人带显示名（V1.5 管家团队名册 §2.2）；按 assigneeMemberId 找不到名册成员（如已删除）时退回只写 id
        task.assigneeMemberId
          ? `执行人 ${task.assigneeName ? `${task.assigneeName}（${task.assigneeMemberId}）` : task.assigneeMemberId}`
          : '',
        task.blockedReason ? `阻塞：${task.blockedReason}` : '',
        task.errorMessage ? `错误：${task.errorMessage}` : '',
        `重试 ${task.retryCount}`,
        `预估费用 ${fmtMoney(task.estimatedCostUsd)}`,
        `实际费用 ${fmtMoney(task.actualCostUsd)}`,
        task.latestBrief ? renderTaskBriefInline(task.latestBrief) : '',
        // V1.5 任务卡评论可达性 §2.3：没有评论时这一项为空，任务行与改动前逐字一致
        task.commentCount > 0 && task.latestComment
          ? `评论 ${task.commentCount} 条，最近：${task.latestComment.text}`
          : ''
      ].filter(Boolean)
      lines.push(
        `- [${task.status}] ${task.title}（id=${task.id}，stateVersion=${task.stateVersion}，${task.priority}，${task.taskType}，角色 ${task.agentRole}，${extra.join('，')}）`
      )
    }
  } else {
    lines.push('- （暂无任务）')
  }
  lines.push(`阻塞与待关注（共 ${ctx.delivery.blockers.total} 条）：`)
  if (ctx.delivery.blockers.items.length > 0) {
    for (const blocker of ctx.delivery.blockers.items) {
      const reason = blocker.blockedReason ?? blocker.errorMessage ?? ''
      lines.push(
        `- [${blocker.status}] ${blocker.title}（id=${blocker.taskId}，stateVersion=${blocker.stateVersion}，${blocker.priority}）${reason ? `：${reason}` : ''}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  lines.push(`产物（共 ${ctx.delivery.artifacts.total} 条）：`)
  if (ctx.delivery.artifacts.items.length > 0) {
    for (const artifact of ctx.delivery.artifacts.items) {
      const originText = artifact.origin === 'imported_asset' ? '导入素材' : '任务产出'
      lines.push(
        `- [${artifact.isAccepted ? '已验收' : '未验收'}] ${artifact.id}（${artifact.kind} v${artifact.versionNo}，${originText}，核验状态 ${artifact.verificationStatus}${artifact.rejectionReason ? `，拒绝原因 ${artifact.rejectionReason}` : ''}${artifact.outputLabel ? `，标签 ${artifact.outputLabel}` : ''}）`
      )
    }
  } else {
    lines.push('- （暂无产物）')
  }

  // 4. resource
  lines.push('【资源】')
  const workflowCapacityFacts=ctx.resource.workflowStartCapacity
  if(workflowCapacityFacts){
    lines.push(`工作流启动容量（只读，本Utility库，仅workflow，不含普通/native Agent）：项目 ${workflowCapacityFacts.projectOccupied}/${workflowCapacityFacts.projectLimit}，共享库 ${workflowCapacityFacts.storeOccupied}/${workflowCapacityFacts.storeLimit}，当前可新增 ${workflowCapacityFacts.availableStartSlots} 个；暂停/待处理及停止未核实仍占位。其他项目只显示总数。`)
    lines.push('占位原因：'+(Object.entries(workflowCapacityFacts.projectReasons).map(([reason,count])=>reason+'='+count).join('、')||'无')+'。容量不是授权；为0时保留就绪任务排队，不能扩大并发或换执行路径绕过。')
  }
  lines.push('执行能力：')
  if (ctx.resource.capabilities.length > 0) {
    for (const capability of ctx.resource.capabilities) {
      lines.push(
        `- ${capability.executorId}：入口工具 ${capability.entryTool}（状态 ${capability.entryToolStatus}），可用角色 ${capability.allowedRoles.length > 0 ? capability.allowedRoles.join('、') : '无'}，接受输入产物 ${yn(capability.acceptsInputArtifactIds)}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  // 工作流 Kit 目录（05D D1）：只列 Kit 自身的描述；开关关闭时明确告知不要提工作流任务
  lines.push('工作流 Kit 目录：')
  if (!ctx.resource.workflowKits.enabled) {
    lines.push('- 未启用（宿主开关关闭）：不要提交 executorId=workflow_kit 的任务，按普通任务规划。')
  } else if (ctx.resource.workflowKits.kits.length === 0) {
    lines.push('- （无）：没有可用的 Kit，按普通任务规划。')
  } else {
    for (const kit of ctx.resource.workflowKits.kits) {
      const ports = Object.entries(kit.inputs).map(([name, schema]) => `${name}:${schema}`).join('、')
      const detail = `${kit.id}@${kit.version}：${kit.description || '（无描述）'}；输入 ${ports || '（无）'}；输出 ${kit.outputs.join('、') || '（无）'}；必需能力 ${kit.capabilities.join('、') || '（无）'}；审批点 ${kit.approvalPoints.join('、') || '（无）'}`
      lines.push(
        kit.available
          ? `- ${detail}`
          : `- ${detail}（不可用：${kit.unavailableReason ?? '未说明'}；不要选用，按普通任务规划）`
      )
    }
  }
  lines.push('工具注册表：')
  if (ctx.resource.tools.length > 0) {
    for (const tool of ctx.resource.tools) {
      lines.push(
        `- ${tool.name}（状态 ${tool.status ?? '未知'}，风险 ${tool.riskLevel}，来源 ${tool.source ?? '未知'}，角色 ${tool.allowedRoles.join('、')}，预估费用 ${fmtMoney(tool.estimatedCostUsd)}${tool.requiredCapability ? `，需要能力 ${tool.requiredCapability}` : ''}）：${tool.description}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  lines.push('运行时绑定：')
  if (ctx.resource.runtimeBindings.length > 0) {
    for (const binding of ctx.resource.runtimeBindings) {
      const capabilitySuffix = binding.capability
        ? formatRuntimeCapabilityVerdictSuffix(binding.capability)
        : ''
      lines.push(
        `- ${binding.agentRole} → ${binding.runtimeId}（模型：${binding.modelOverride ?? '默认'}，媒体运行时：${binding.mediaRuntimeId ?? '无'}，启用 AI 媒体生成 ${yn(binding.enableAiMediaGen)}，来源 ${binding.scope}）${capabilitySuffix}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }

  // team（V1.5 管家团队名册 §2.2）：【团队】在【资源】之后、【财务】之前。
  // team 在类型上是必需层；这里仍按可缺省处理——旧形状（没有 team）不抛错、也不出这一段（规格 §3 B5）。
  if (ctx.team) {
    lines.push('【团队】')
    pushTruncation(lines, ctx.team)
    if (ctx.team.members.items.length > 0) {
      for (const member of ctx.team.members.items) {
        const parts = [
          `id=${member.memberId}`,
          `#${member.shortId}`,
          member.kind === 'user' ? '负责人' : 'agent',
          member.role ? `角色 ${member.role}` : '',
          `状态 ${member.status}`,
          member.runtimeId ? `引擎 ${member.runtimeId}` : '',
          member.modelReadiness ? `当前模型实测 ${member.modelReadiness.status} ${member.modelReadiness.failureKind ?? ''}` : '',
          member.kind === 'agent' && member.runtimeId ? `模型覆盖 ${member.modelOverride ?? '默认'}` : '',
          `在办任务 ${member.openTasks}`,
          `进行中回合 ${member.openTurns}`,
          // 结果用 shared 的同一份标签（唤醒渲染、任务摘要行共用），不带自述正文
          `最近简报 ${member.latestBrief ? WORK_BRIEF_OUTCOME_LABELS[member.latestBrief.outcome] : '无'}`
        ]
        lines.push(
          `- ${member.displayName}（${parts.filter(Boolean).join('，')}）${member.responsibility ? `：${member.responsibility}` : ''}`
        )
      }
    } else {
      lines.push('- （暂无）')
    }
  }

  // 5. finance
  lines.push('【财务】')
  pushTruncation(lines, ctx.finance)
  const budget = ctx.finance.budget
  lines.push(
    `预算上限：日 ${fmtMoney(budget.dailyLimitUsd)}，月 ${fmtMoney(budget.monthlyLimitUsd)}（生产预算已确认 ${yn(budget.productionBudgetConfirmed)}）`
  )
  lines.push(
    `已花费：日 ${fmtMoney(budget.dailySpentUsd)}，月 ${fmtMoney(budget.monthlySpentUsd)}；预占：日 ${fmtMoney(budget.dailyPendingUsd)}，月 ${fmtMoney(budget.monthlyPendingUsd)}`
  )
  lines.push(`实际费用（共 ${ctx.finance.actualCosts.total} 条）：`)
  if (ctx.finance.actualCosts.items.length > 0) {
    for (const cost of ctx.finance.actualCosts.items) {
      lines.push(
        `- ${cost.occurredAt} ${cost.category} ${cost.provider}${cost.model ? `/${cost.model}` : ''}：${fmtMoney(cost.amountUsd)}（来源 ${cost.source}${cost.evidenceRef ? `，凭证 ${cost.evidenceRef}` : ''}）`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  lines.push(`费用预占（共 ${ctx.finance.reservations.total} 条）：`)
  if (ctx.finance.reservations.items.length > 0) {
    for (const reservation of ctx.finance.reservations.items) {
      lines.push(
        `- [${reservation.status}] ${reservation.toolName}（${reservation.provider}，上限 ${fmtMoney(reservation.maxUsd)}，预估 ${fmtMoney(reservation.estimateUsd)}，凭证金额 ${fmtMoney(reservation.receiptAmountUsd)}，到期 ${reservation.expiresAt}）`
      )
    }
  } else {
    lines.push('- （暂无）')
  }

  // 6. growth
  lines.push('【增长】')
  pushTruncation(lines, ctx.growth)
  lines.push(`指标快照（共 ${ctx.growth.metrics.total} 条）：`)
  if (ctx.growth.metrics.items.length > 0) {
    for (const metric of ctx.growth.metrics.items) {
      const account = metric.accountName ? `${metric.accountName}（${metric.accountTrackId}）` : metric.accountTrackId
      const video = metric.platformVideoId ? `，内容 ${metric.platformVideoId}` : ''
      lines.push(
        `- ${metric.observedDate} ${account} ${metric.scope}（${metric.valueType}，来源 ${metric.source}，采集 ${metric.capturedAt}）${metric.periodStart && metric.periodEnd ? `，周期 ${metric.periodStart} 至 ${metric.periodEnd}` : ''}${video}${metric.evidenceRef ? `，证据 ${metric.evidenceRef}` : ''}：${renderMetricValues(metric)}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  lines.push(`已登记发布内容（共 ${ctx.growth.publishes.total} 条）：`)
  if (ctx.growth.publishes.items.length > 0) {
    for (const publish of ctx.growth.publishes.items) {
      lines.push(
        `- ${publish.platform} ${publish.platformContentId}（账号 ${publish.accountTrackId}，任务 ${publish.taskId}，发布时间 ${publish.publishedAt}，来源 ${publish.source}）${publish.publishedUrl ? `：${publish.publishedUrl}` : ''}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }

  // 7. learning
  lines.push('【学习】')
  pushTruncation(lines, ctx.learning)
  lines.push(`已批准经验（共 ${ctx.learning.memories.total} 条）：`)
  if (ctx.learning.memories.items.length > 0) {
    for (const memory of ctx.learning.memories.items) {
      const label = memory.kind === 'ceo_instruction' ? 'CEO 交代' : '复盘经验'
      lines.push(`- （${label}，${memory.createdAt}）${memory.content}`)
    }
  } else {
    lines.push('- （暂无）')
  }
  // 记忆代查（V1.5 会话上下文期二 §6.6）：只在真的有记忆被挡在外面且命中触发文字时才附这一段。
  // 还有没带出来的就写明剩几条；被挡在外面的全部附上了就不写「另有 0 条」。
  const related = ctx.learning.relatedMemories
  if (related.items.length > 0) {
    lines.push(
      related.remainingCount > 0
        ? `另有 ${related.remainingCount} 条更早的记忆没有带，与这条消息最相关的 ${related.items.length} 条如下：`
        : `更早的记忆共 ${related.items.length} 条，都与这条消息相关，一并列在下面：`
    )
    for (const memory of related.items) {
      const label = memory.kind === 'ceo_instruction' ? 'CEO 交代' : '复盘经验'
      lines.push(`- （${label}，${memory.createdAt}）${memory.content}`)
    }
  }

  // 8. constraint
  lines.push('【约束】')
  pushTruncation(lines, ctx.constraint)
  lines.push('账号能力：')
  if (ctx.constraint.accountCapabilities.length > 0) {
    for (const item of ctx.constraint.accountCapabilities) {
      lines.push(
        `- ${item.accountName}（${item.platform}）：${renderAccountCapability(item.capabilities)}；日发布上限 ${item.dailyPublishLimit}，最短发布间隔 ${item.minPublishIntervalMin} 分钟，日预算 ${fmtMoney(item.dailyBudgetUsd)}，落地页 ${item.landingUrl ?? '未设置'}`
      )
    }
  } else {
    lines.push('- （暂无账号）')
  }
  lines.push('平台画像：')
  if (ctx.constraint.platformProfiles.length > 0) {
    for (const profile of ctx.constraint.platformProfiles) {
      lines.push(
        `- ${profile.label}（${profile.id}，${profile.opened ? '已开放' : '未开放'}）：内容类型 ${profile.contentTypes.join('、')}，支持指标 ${profile.supportedMetrics.join('、')}，支持账号类型 ${profile.accountKinds.join('、')}，发布角色 ${profile.publishRole ?? '无'}，支持挂商品 ${yn(profile.supportsProductAttachment)}，广告花费开放 ${yn(profile.adsSpendEnabled)}`
      )
    }
  } else {
    lines.push('- （暂无）')
  }
  lines.push(
    `预算上限：日 ${fmtMoney(ctx.constraint.budgetLimits.dailyLimitUsd)}，月 ${fmtMoney(ctx.constraint.budgetLimits.monthlyLimitUsd)}（生产预算已确认 ${yn(ctx.constraint.budgetLimits.productionBudgetConfirmed)}）`
  )
  lines.push(`待审批（共 ${ctx.constraint.pendingApprovals.total} 条）：`)
  if (ctx.constraint.pendingApprovals.items.length > 0) {
    for (const approval of ctx.constraint.pendingApprovals.items) {
      lines.push(`- ${approval.title}（${approval.kind}）：${approval.detail}`)
    }
  } else {
    lines.push('- （暂无）')
  }

  // 9. unfinished CEO requests (V1.5 §5.6)
  const unfinishedRequests = ctx.unfinishedRequests ?? []
  if (unfinishedRequests.length > 0) {
    lines.push('【未完成的 CEO 请求（宿主记录）】')
    for (const item of unfinishedRequests) {
      const excerpt = item.excerpt ?? '（来源消息缺失）'
      const memberName = item.designatedMemberName ?? '无'
      const taskText =
        item.tasks.length > 0
          ? item.tasks.map((task) => `${task.title}（${task.status}）`).join('、')
          : '无'
      const reasonText = item.lastFailureReason ? `；最近失败原因：${item.lastFailureReason}` : ''
      lines.push(
        `- [${item.state}] 来源消息 ${item.sourceMessageId}：「${excerpt}」；指定成员：${memberName}；关联任务：${taskText}${reasonText}`
      )
    }
    lines.push(
      '按管理技能继续跟进：查看 `get_task_briefs` 的简报后恢复、改派、换人或重新委派；确实无可行方案再请求 CEO。'
    )
  }

  return lines.join('\n')
}
