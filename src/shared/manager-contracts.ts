import type { ConfigurationPatch } from './project-configuration'
/**
 * 经营型 Manager Agent 契约（SPEC V1.1 §5 / §7 / §9 / §10）。
 *
 * 约定：
 * - 本文件只放类型、常量与纯函数，不依赖 node 内置模块，也不依赖 zod：
 *   tsconfig.node.json 与 tsconfig.web.json 都会编译 src/shared。
 * - zod schema 由各实现模块在 src/utility 下按需定义，类型一律以本文件为准。
 * - 模型提交的动作提案不含 projectId；宿主补齐后才成为可信动作（ManagerActionEnvelope）。
 */
import type { OkrDraftKr, PlanLearning, PlanPreviewItem, TaskPriority } from './contracts'
import type { AgentRole, RuntimeBinding, RuntimeInfo } from './contracts'
import type { CostAuthorization, CostBillingMode } from './cost-authorization'
import type { RequestApprovalPayload, RequestDecisionPayload } from './manager-decision-contracts'
export type {
  ManagerApprovalProposal,
  ManagerDecisionOption,
  RequestApprovalPayload,
  RequestDecisionPayload
} from './manager-decision-contracts'

// ==================== §7.1 数字分类 ====================

/**
 * 数字五分类：禁止编造事实，不等于禁止预测、估算与制定目标。
 * observed 不得编造；derived 必须可复算；estimated / assumption 必须标注依据；target 必须待确认。
 */
export type ManagerNumberKind = 'observed' | 'derived' | 'estimated' | 'assumption' | 'target'

export interface ManagerNumberClaim {
  kind: ManagerNumberKind
  /** 这个数字说的是什么 */
  label: string
  value: number
  unit?: string
  /** observed 必填：数据来源引用（工具调用 id 或上下文字段） */
  sourceRef?: string
  /** derived 必填：可复算的口径说明 */
  formula?: string
  /** estimated / assumption 必填：依据 */
  basis?: string
  /** target 必填且必须为 true：待 CEO 确认 */
  pendingConfirmation?: boolean
}

export interface ManagerContractFailure {
  ok: false
  code: string
  reason: string
}

export interface ManagerContractSuccess {
  ok: true
}

export type ManagerContractResult = ManagerContractSuccess | ManagerContractFailure

export const MANAGER_ERROR_CODES = {
  ACTION_KIND_UNKNOWN: 'MANAGER_ACTION_KIND_UNKNOWN',
  ACTION_NOT_AUTHORIZED: 'MANAGER_ACTION_NOT_AUTHORIZED',
  ACTION_STALE_VERSION: 'MANAGER_ACTION_STALE_VERSION',
  ACTION_DUPLICATE: 'MANAGER_ACTION_DUPLICATE',
  ACTION_DEPENDENCY_UNMET: 'MANAGER_ACTION_DEPENDENCY_UNMET',
  ACTION_TARGET_INVALID: 'MANAGER_ACTION_TARGET_INVALID',
  NUMBER_CLAIM_INVALID: 'MANAGER_NUMBER_CLAIM_INVALID',
  KR_PROPOSAL_INVALID: 'MANAGER_KR_PROPOSAL_INVALID',
  GOAL_REF_UNRESOLVED: 'MANAGER_GOAL_REF_UNRESOLVED',
  PLAN_PATCH_REJECTED: 'MANAGER_PLAN_PATCH_REJECTED',
  BUDGET_EXHAUSTED: 'MANAGER_BUDGET_EXHAUSTED',
  CAPABILITY_UNAVAILABLE: 'MANAGER_CAPABILITY_UNAVAILABLE',
  /** 费用门禁拒绝发起调用：计费方式待确认、授权被撤销、上限为零或不足（INT-16） */
  COST_NOT_AUTHORIZED: 'MANAGER_COST_NOT_AUTHORIZED'
} as const

export type ManagerErrorCode = (typeof MANAGER_ERROR_CODES)[keyof typeof MANAGER_ERROR_CODES]

/** 校验一条数字声明是否满足该类型的硬约束 */
export function validateNumberClaim(claim: ManagerNumberClaim): ManagerContractResult {
  const code = MANAGER_ERROR_CODES.NUMBER_CLAIM_INVALID
  if (!Number.isFinite(claim.value)) {
    return { ok: false, code, reason: '数值必须是有限数字' }
  }
  if (!claim.label?.trim()) {
    return { ok: false, code, reason: '数字必须说明它指的是什么' }
  }
  switch (claim.kind) {
    case 'observed':
      return claim.sourceRef?.trim()
        ? { ok: true }
        : { ok: false, code, reason: 'observed 数字必须给出来源引用，不得编造' }
    case 'derived':
      return claim.formula?.trim()
        ? { ok: true }
        : { ok: false, code, reason: 'derived 数字必须给出可复算的口径' }
    case 'estimated':
    case 'assumption':
      return claim.basis?.trim()
        ? { ok: true }
        : { ok: false, code, reason: `${claim.kind} 数字必须标注依据` }
    case 'target':
      return claim.pendingConfirmation === true
        ? { ok: true }
        : { ok: false, code, reason: 'target 数字必须标记为待 CEO 确认' }
    default:
      return { ok: false, code, reason: '未知的数字类型' }
  }
}

// ==================== §7.2 管理动作与回执 ====================

export type ManagerAction =
  | { kind: 'propose_configuration_patch'; payload: ConfigurationPatch }
  | { kind: 'propose_plan'; payload: ManagerPlanProposal }
  | { kind: 'propose_plan_patch'; payload: PlanPatch }
  | { kind: 'dispatch_task'; payload: { taskId: string } }
  | {
      kind: 'review_delivery'
      payload: {
        taskId: string
        decision: 'accept' | 'rework'
        feedback: string
        candidateArtifactId?: string
        candidateVersionNo?: number
      }
    }
  | {
      kind: 'resolve_blocker'
      payload: { taskId: string; strategy: 'retry' | 'replan' | 'escalate' }
    }
  | { kind: 'request_approval'; payload: RequestApprovalPayload }
  | { kind: 'request_decision'; payload: RequestDecisionPayload }
  | { kind: 'propose_memory'; payload: { content: string; rationale: string } }
  | { kind: 'team_member_invite'; payload: TeamMemberInvitePayload }
  | { kind: 'team_member_deactivate'; payload: TeamMemberDeactivatePayload }
  | { kind: 'propose_work_order'; payload: ProposeWorkOrderPayload }
  | { kind: 'link_work_order_task'; payload: LinkWorkOrderTaskPayload }
  | { kind: 'record_metrics'; payload: RecordMetricsPayload }
  | { kind: 'assign_member_work'; payload: AssignMemberWorkPayload }
  | { kind: 'delegate_member_work'; payload: DelegateMemberWorkPayload }
  | { kind: 'pause_member_work'; payload: MemberWorkControlPayload }
  | { kind: 'start_member_work'; payload: MemberWorkControlPayload }
  | { kind: 'continue_member_work'; payload: MemberWorkControlPayload }
  | { kind: 'reassign_task'; payload: ReassignTaskPayload }
  | { kind: 'cancel_task'; payload: CancelTaskPayload }
  | { kind: 'answer_member_question'; payload: { questionId: string; answer: string } }
  | { kind: 'send_member_note'; payload: { memberId: string; text: string; deliver: 'steer' | 'next_turn'; turnId?: string } }

export interface ProposeWorkOrderPayload {
  content?: Record<string, unknown>
  title?: string
  ownerId?: string
  planId?: string | null
  originalRef?: Record<string, unknown>
  intent?: Record<string, unknown>
  constraints?: unknown[]
  criteria?: unknown[]
  deadline?: string | null
  timezone?: string | null
  pendingAuthorizations?: string[]
  notes?: string | null
}

export interface LinkWorkOrderTaskPayload {
  orderId: string
  taskId: string
  purpose: 'direct' | 'support' | 'exploration'
  criterionIds?: string[]
  supports?: string[]
  purposeNote?: string
  question?: string | null
  stopCondition?: string | null
  reviewAt?: string | null
  resourceLimit?: string | null
}

export interface AssignMemberWorkPayload {
  memberId: string
  title: string
  instruction: string
  kind: 'task' | 'inquiry'
  taskId?: string | null
}

export interface LightweightTaskDraft {
  title: string
  description?: string
  deliverable: string
  acceptanceCriteria: string[]
  taskType?: 'content' | 'research' | 'general' | 'compliance'
  priority?: TaskPriority
  expectedOutputs: Array<{
    key: string
    kind: 'document' | 'text'
    label?: string
    required?: boolean
  }>
  skuId?: string | null
  accountTrackId?: string | null
  objectiveId?: string | null
  contributesTo?: string | null
}

/**
 * V1.5 管家自主运营（规格 §5.4）：真实委派。宿主在同一事务校验成员与引擎、绑任务执行人、
 * 建成员回合、发布由宿主模板渲染的 @ 成员群消息，并挂到 CEO 请求义务上。
 */
export interface DelegateMemberWorkPayload {
  memberId: string
  /** CEO 原消息 id；缺省取本回合 ceo_request 事件的 ref（有义务时）；两者都没有就拒绝 */
  sourceMessageId?: string
  /** 有：任务型委派（同 assign_member_work 任务口径）；无：问询型委派 */
  taskId?: string
  /** PEU V0.2 方案 A：单交付物轻量正式任务草案（与 taskId / retryOfTurnId / independentInquiry / temporaryRuntimeId 互斥）。 */
  taskDraft?: LightweightTaskDraft
  instruction: string
  expectedResult: string
  /** 重新接手同一 CEO 请求下失败的问询。 */
  retryOfTurnId?: string
  /** 同一请求下另开独立问询，不接手也不关闭已有失败。 */
  independentInquiry?: boolean
  /** 单次问询显式选择已授权的会话引擎，不修改成员绑定。 */
  temporaryRuntimeId?: RuntimeInfo['id']
  /** 缺省 true：成员回合收口后由宿主把成员回复写回群聊 */
  replyToConversation?: boolean
}

export interface MemberWorkControlPayload {
  memberId: string
  taskId?: string | null
  turnId?: string | null
}

/** V1.5 任务级运行控制：把任务改派给另一个 active 的 Agent 成员（进行中的任务先登记、后停旧运行） */
export interface ReassignTaskPayload {
  taskId: string
  toMemberId: string
  reason: string
  /** 可选交接说明，随改派事实留给新成员与 CEO */
  handoffNote?: string
}

/** V1.5 任务级运行控制：取消任务（进行中的任务先停运行，停止确认后才取消） */
export interface CancelTaskPayload {
  taskId: string
  reason: string
}

export interface RecordMetricsPayload {
  csvText?: string
  fileName?: string
  timezone?: string
  observation?: Record<string, unknown>
  rows?: Record<string, unknown>[]
}

export type TeamMemberInviteMode = 'discuss' | 'work'
export type TeamMemberDeactivationStrategy = 'wait' | 'handoff' | 'cancel'

/** D5-E E3 组队邀请载荷（模型提案不含 projectId，宿主绑定后由 projectId 限定项目）。 */
export interface TeamMemberInvitePayload {
  displayName: string
  role?: string
  responsibility?: string
  runtimeId?: string
  scope?: string
  reason?: string
  mode?: TeamMemberInviteMode
  discussOnly?: boolean
  reuseExisting?: boolean
  separateIdentity?: boolean
  parallelReason?: string
  requestId?: string
  tools?: string[]
  estimatedCostUsd?: number
}

export interface TeamMemberDeactivatePayload {
  memberId: string
  strategy: TeamMemberDeactivationStrategy
  handoffToMemberId?: string
  reason?: string
  requestId?: string
}

export type TeamMemberManualRouteAction =
  | 'manual_invite'
  | 'team_discussion'
  | 'confirm_plan'
  | 'configure_runtime'
  | 'approve_budget'
  | 'manual_assign'

export interface TeamMemberManualRoute {
  action: TeamMemberManualRouteAction
  label: string
  detail: string
}

export interface TeamMemberSummary {
  memberId: string
  shortId: string
  displayName: string
  role: string
  responsibility: string
  runtimeId: string
  scope: string
  status: 'active' | 'inactive'
  mentionLabel: string
}

/**
 * 邀请成员时引擎的来源（V1.5 按档案给成员选引擎 §2.1）：
 * 任务契约钉的是角色绑定的引擎，成员偏好排在契约之后，这里的来源只描述新建成员绑定哪个引擎。
 */
export type TeamMemberRuntimePickSource =
  /** 调用方给了引擎 */
  | 'explicit'
  /** 角色绑定的引擎对成员可用 */
  | 'role_binding'
  /** 角色绑定的引擎不可用或降级，按档案另选了一个成员结论为可用的 */
  | 'profile_pick'
  /** 角色绑定的引擎不可用或降级，且没有别的可用引擎 */
  | 'role_binding_fallback'

export interface TeamMemberInviteResult {
  kind: 'team_member_invite'
  memberId: string
  shortId: string
  displayName: string
  role: string
  responsibility: string
  runtimeId: string
  scope: string
  /** 邀请或复用的原因 */
  reason: string
  estimatedCostUsd: number
  costPossibility: string
  billingMode: CostBillingMode | null
  disposition: 'created' | 'reused' | 'replayed'
  created: boolean
  reused: boolean
  replayed: boolean
  status: 'active' | 'inactive'
  mode: TeamMemberInviteMode
  discussOnly: boolean
  tools: string[]
  readiness: 'ready' | 'discussion_only' | 'pending_runtime' | 'pending_budget'
  readinessReason: string
  runtimeStatus: 'ready' | 'unavailable'
  /** 引擎是哪来的（V1.5 按档案给成员选引擎 §2.3）：给了 / 角色绑定 / 按档案改选 / 退回角色绑定 */
  runtimeSource?: TeamMemberRuntimePickSource
  /** 选引擎与可用性降级的说明；没有要说明的为空 */
  runtimeNotes?: string[]
  budgetStatus: 'ok' | 'unconfirmed' | 'insufficient'
  managerEnabled: boolean
  autoExecutionAllowed: boolean
  reasonCode: string | null
  notices: string[]
  manualRoutes: TeamMemberManualRoute[]
  mentionLabel: string
  sameNameMembers: TeamMemberSummary[]
  effects: {
    inferenceCalls: number
    processesStarted: number
    scopesCreated: number
    leasesAcquired: number
    browserTabsAssigned: number
  }
  createdAt: string
}

export interface TeamMemberDeactivationResult {
  kind: 'team_member_deactivate'
  memberId: string
  shortId: string
  displayName: string
  responsibility: string
  strategy: TeamMemberDeactivationStrategy
  outcome: 'deactivated' | 'waiting' | 'already_inactive'
  status: 'active' | 'inactive'
  alreadyInactive: boolean
  deactivated: boolean
  handoffToMemberId: string | null
  reason: string
  strategyReason: string
  inFlight: {
    tasks: Array<{ taskId: string; title: string; status: string }>
    runs: Array<{ runId: string; taskId: string; status: string }>
    scopeIds: string[]
    leaseIds: string[]
  }
  resolved: {
    cancelledTaskIds: string[]
    reassignedTaskIds: string[]
    cancelledRunIds: string[]
    closedScopeIds: string[]
    releasedLeaseIds: string[]
    remainingHeldLeaseIds: string[]
  }
  historicalMessagesPreserved: boolean
  mentionLabel: string
  createdAt: string
}

export type ManagerActionKind = ManagerAction['kind']

/** 模型提交的原始动作提案：不含 projectId，宿主不信任模型提供的项目归属 */
export interface ManagerActionProposal {
  /** 幂等与去重 */
  actionId: string
  /** 实际操作对象（任务 id、计划 id 等） */
  targetRef: string
  /** 防过期操作：由宿主当前状态版本校验 */
  expectedVersion: number
  reason: string
  /** 依赖的其他 actionId；依赖未完成时整条拒绝 */
  dependencies?: string[]
  action: ManagerAction
}

/** 宿主补齐 projectId 后的可信动作 */
export interface ManagerActionEnvelope extends ManagerActionProposal {
  projectId: string
}

export type ManagerActionStatus = 'applied' | 'approval_required' | 'rejected' | 'conflict'

/**
 * 宿主校验拒绝一个提案类动作时的字段级问题（INT-13）：
 * 错误码、任务键、字段路径、原因、修复建议，以及补资源或补授权后原样重试能否通过。
 */
export interface ManagerActionIssue {
  code: string
  /** 字段路径，例如 execution.executorId、accountTrackId */
  field: string
  taskKey?: string
  reason: string
  /** 给模型或用户的修复建议 */
  resolution: string
  /** 补资源或补授权后，同一份提案原样重试是否可能通过 */
  retryable: boolean
}

/** 宿主回执：Manager 必须据此知道决策是否真正生效 */
export interface ManagerActionReceipt {
  actionId: string
  status: ManagerActionStatus
  reason?: string
  /** 因宿主校验被拒绝时的字段级问题；其余情况省略 */
  issues?: ManagerActionIssue[]
  /** 宿主执行器返回的结构化结果（如组队/停用回执），随账本持久化并在重放时原样返回 */
  data?: unknown
}

/** 只读查询可调用的工具（宿主执行；与有副作用的 ManagerAction 分开） */
export const MANAGER_READ_TOOL_IDS = [
  'get_project_state',
  'query_metrics',
  'search_resources',
  'read_artifact',
  'get_task_briefs',
  // V1.5 管家团队名册：按需查询团队名册与成员在办任务（只进信封，不进 MCP 工具面）
  'get_team',
  'get_task_discussion',
  'get_runtime_capabilities',
  'read_management_skill',
  'get_member_progress',
  'get_feature_map',
  'get_learning_candidates',
  'get_project_configuration',
  'get_pack_candidate_status'
] as const

export type ManagerReadToolId = (typeof MANAGER_READ_TOOL_IDS)[number]

/** 模型发起的只读查询调用；input 由宿主用既有 management-tools schema 校验 */
export interface ManagerReadCall {
  callId: string
  tool: ManagerReadToolId
  input: unknown
}

/** 只读查询回执：结果回喂下一次模型调用，不写状态、不进幂等账本 */
export interface ManagerReadReceipt {
  callId: string
  tool: ManagerReadToolId
  status: 'ok' | 'rejected'
  result?: unknown
  code?: string
  reason?: string
}

/** 一次管理回合的模型输出 */
export interface ManagerTurn {
  reply: string | null
  actions?: ManagerActionProposal[]
  /** 需要更多数据时的只读查询；宿主执行后把回执带回下一轮 */
  reads?: ManagerReadCall[]
  questions?: string[]
  claims?: ManagerNumberClaim[]
}

// ==================== §5 授权模型 ====================

export interface ManagerPolicy {
  autoDispatchApprovedTasks: boolean
  autoReprioritizePendingTasks: boolean
  autoReviewInternalDeliveries: boolean
  autoRecoverFailedTasks: boolean
  maxRecoveryAttempts: number
  maxAdditionalTasks: number
  /** D5-E E3：是否允许受控 Manager 自动组队/停用成员；可选字段兼容旧设置，缺省视为关闭 */
  autoTeamMemberLifecycle?: boolean
  /**
   * V1.5 计划自动确认：是否允许宿主在管家提交纯任务计划后立即确认（确认人 manager）。
   * 可选字段兼容旧设置；持久化记录缺这个键读作产品默认（true），
   * 记录损坏按最小权限回落（false）。带新周期目标的计划不受这个开关影响，始终等 CEO。
   */
  autoConfirmPlan?: boolean
  /**
   * V1.5 任务级运行控制：是否允许 Manager 改派任务（reassign_task）。
   * 可选字段兼容旧设置；持久化记录缺这个键读作产品默认（true），
   * 记录损坏按最小权限回落（false）。关闭时由 CEO 在任务卡上手动指派。
   */
  autoReassignTasks?: boolean
  /**
   * V1.5 任务级运行控制：是否允许 Manager 取消任务（cancel_task）。
   * 可选字段兼容旧设置；持久化记录缺这个键读作产品默认（true），
   * 记录损坏按最小权限回落（false）。必需质检与发布类任务也可取消，回执会标出移除的门禁。
   */
  autoCancelTasks?: boolean
  /**
   * V1.5 管家写记忆：是否允许 Manager 把 propose_memory 直接写入项目记忆（来源 manager）。
   * 可选字段兼容旧设置；持久化记录缺这个键读作产品默认（true），
   * 记录损坏按最小权限回落（false）。关闭时退回只发一条待办消息，与改动前逐字一致；
   * 管家仍然没有修改或删除记忆的动作。
   */
  autoWriteMemory?: boolean
  /**
   * PEU V0.2：首轮对现有项目和新项目一律默认关闭（false），仅试点项目显式开启。
   * 关闭时 delegate_member_work.taskDraft 先创建待确认任务与确认卡，CEO 确认复验后才授予执行授权。
   */
  autoCreateLightweightTasks?: boolean
  /**
   * V1.5 蜂群调度（包 B）：Project Loop 同时执行的正式任务数上限。
   * 可选字段兼容旧设置；持久化记录缺这个键读作产品默认（2），
   * 记录损坏、项目归属无效按最小权限回落（1）。读取时取整并夹到 1–8，
   * 夹取规则见 db/manager-policy.ts 的 normalizeMaxConcurrentTaskRuns。
   */
  maxConcurrentTaskRuns?: number
}

/**
 * 最小权限基底：项目归属无效、记录损坏、策略缺省合并时的兜底（全关、上限 0）。
 * 产品默认（没有设置记录的项目）是能力解锁，见 db/manager-policy.ts 的
 * defaultManagerPolicy() / DEFAULT_MANAGER_ENABLED；不要把解锁后的值写进这里。
 */
export const DEFAULT_MANAGER_POLICY: ManagerPolicy = {
  autoDispatchApprovedTasks: false,
  autoReprioritizePendingTasks: false,
  autoReviewInternalDeliveries: false,
  autoRecoverFailedTasks: false,
  maxRecoveryAttempts: 0,
  maxAdditionalTasks: 0,
  // 蜂群调度包 B：最小权限基底按今天的逐个执行回落（产品默认 2 在 db/manager-policy.ts 的 defaultManagerPolicy）
  maxConcurrentTaskRuns: 1
}

export type ManagerAuthorizationTier = 'auto' | 'pre_authorized' | 'ceo_confirm' | 'host_gate'

/**
 * 动作的粗粒度档位。预授权档位仍需按 ManagerPolicy 做细粒度校验
 * （开关、上限、目标状态）；发布、扣费、预算与目标变更永远不在预授权范围内。
 */
export const MANAGER_ACTION_TIER: Record<ManagerActionKind, ManagerAuthorizationTier> = {
  propose_configuration_patch: 'auto', // Only creates a sealed pending user decision; never applies configuration.
  propose_plan: 'auto',
  propose_plan_patch: 'pre_authorized',
  dispatch_task: 'pre_authorized',
  review_delivery: 'pre_authorized',
  resolve_blocker: 'pre_authorized',
  request_approval: 'auto',
  request_decision: 'auto',
  propose_memory: 'auto',
  team_member_invite: 'pre_authorized',
  team_member_deactivate: 'pre_authorized',
  propose_work_order: 'auto',
  link_work_order_task: 'auto',
  record_metrics: 'auto',
  assign_member_work: 'pre_authorized',
  delegate_member_work: 'pre_authorized',
  pause_member_work: 'pre_authorized',
  start_member_work: 'pre_authorized',
  continue_member_work: 'pre_authorized',
  reassign_task: 'pre_authorized',
  cancel_task: 'pre_authorized',
  answer_member_question: 'auto',
  send_member_note: 'auto'
}

/** Action identity comes from the authority tier contract, not another enum. */
export const MANAGER_ACTION_KINDS: readonly ManagerActionKind[] = Object.freeze(Object.keys(MANAGER_ACTION_TIER) as ManagerActionKind[])

// ==================== §7.3 目标 / KR / 任务联合提案 ====================

/** 提案阶段的局部引用：确认时在事务内映射为真实数据库 ID */
export type GoalRef = { kind: 'existing_kr'; id: string } | { kind: 'proposed_kr'; key: string }

export type KrGranularity = 'account' | 'content' | 'project'

/** 扩展既有 OkrDraftKr，不新建第二套 KR 契约 */
export interface ManagerKeyResultProposal extends OkrDraftKr {
  /** 提案内局部引用键 */
  key: string
  measurementWindow?: string
  granularity?: KrGranularity
}

export interface ObjectiveProposal {
  title: string
  cycleDays: number
  /** 目标或数字尚未确认时，确认计划不得创建任务或派工 */
  needsConfirmation?: boolean
  confirmationPrompt?: string | null
}

export interface ManagerPlanItem extends PlanPreviewItem {
  /** 这项任务为什么存在 */
  objective?: string
  /** 贡献的 KR / 目标引用（可为提案内的局部 key） */
  contributesTo?: GoalRef[]
  priority?: TaskPriority
  /** 已有资料与上游交付 */
  inputRefs?: string[]
  requiredCapabilities?: string[]
}

export interface ManagerPlanProposal {
  summary: string
  objectiveProposal?: ObjectiveProposal
  keyResultProposals?: ManagerKeyResultProposal[]
  strategy?: string
  hypotheses?: string[]
  assumptions?: string[]
  items: ManagerPlanItem[]
  learning?: PlanLearning
}

// ==================== §7.4 Plan Patch ====================

/** 未启动任务允许修改的字段白名单；不在此列表的字段一律拒绝 */
export interface PendingTaskPatch {
  title?: string
  deliverable?: string
  description?: string
  acceptanceCriteria?: string[]
  priority?: TaskPriority
  inputRefs?: string[]
}

export type PlanChange =
  | { type: 'add_task'; item: ManagerPlanItem }
  | { type: 'update_pending_task'; taskKey: string; patch: PendingTaskPatch }
  | { type: 'update_priority'; taskKey: string; priority: TaskPriority }
  | { type: 'update_dependencies'; taskKey: string; dependsOnKeys: string[] }
  | {
      type: 'update_bindings'
      taskKey: string
      artifactBindings?: NonNullable<ManagerPlanItem['artifactBindings']>
      removePorts?: string[]
    }
  | { type: 'cancel_pending_task'; taskKey: string; reason: string }

export interface PlanPatch {
  planId: string
  /** 计划版本计数，不是任务摘要 */
  expectedVersion: number
  reason: string
  changes: PlanChange[]
  expectedImpact?: string
}

// ==================== §7.5 能力目录 ====================

export interface CapabilitySpec {
  capabilityId: string
  label: string
  tools: string[]
  inputKinds: string[]
  outputKinds: string[]
  runtimeIds: string[]
  requiresHuman: boolean
  riskLevel: 'read' | 'write' | 'publish' | 'spend'
  requiresApproval: boolean
  /** planned / unavailable 不得作为可执行能力返回给模型 */
  status: 'available' | 'planned' | 'unavailable'
  estCostUsd: number
}

// ==================== §9 回合预算 ====================

export interface ManagerTurnBudget {
  maxModelCalls: number
  maxToolActions: number
  maxWallClockMs: number
  /**
   * 本回合的费用上限（USD）：已知的实际费用加上已预占的单次上限。0 表示不按费用限制。
   * 实际费用未知时只按预占金额判断，不把未知当成零。
   */
  maxCostUsd: number
}

export const DEFAULT_MANAGER_TURN_BUDGET: ManagerTurnBudget = {
  // V1.5 宿主策略默认解锁（规格 §2.4）：从 4 / 6 / 120 秒调大到 8 / 12 / 240 秒。
  // 额度只是上限，`MANAGER_BUDGET_EXHAUSTED` 时的交代与续跑语义不变；maxCostUsd 仍为 0（不按费用限制）。
  maxModelCalls: 8,
  maxToolActions: 12,
  maxWallClockMs: 240_000,
  maxCostUsd: 0
}

export interface ManagerBudgetState {
  modelCalls: number
  toolActions: number
  /** null 表示费用未知：禁止按 0 处理，也不得参与「预算已用完」的判断 */
  costUsd: number | null
  /** 本回合按量付费调用已经预占的额度合计（USD）；旧的状态对象没有这一项，按 0 处理 */
  reservedCostUsd?: number
  startedAtMs: number
}

export type ManagerBudgetStopReason = 'model_calls' | 'tool_actions' | 'wall_clock' | 'cost' | null

/** 预算是否耗尽；返回耗尽原因，未耗尽返回 null */
export function budgetStopReason(
  budget: ManagerTurnBudget,
  state: ManagerBudgetState,
  nowMs: number
): ManagerBudgetStopReason {
  if (state.modelCalls >= budget.maxModelCalls) return 'model_calls'
  if (state.toolActions >= budget.maxToolActions) return 'tool_actions'
  if (nowMs - state.startedAtMs >= budget.maxWallClockMs) return 'wall_clock'
  if (budget.maxCostUsd > 0) {
    // 费用未知时不按实际费用判断，避免把未知当成零或当成已花完；预占的额度是确定的，照常计入
    const known = (state.costUsd ?? 0) + (state.reservedCostUsd ?? 0)
    if (known >= budget.maxCostUsd) return 'cost'
  }
  return null
}

// ==================== §10 事件 ====================

export type ManagerEventType =
  | 'ceo_request'
  | 'task_failed'
  | 'task_review_ready'
  | 'task_accepted'
  | 'project_idle'
  | 'metric_updated'
  | 'work_order_recheck'
  | 'scheduled_check'
  | 'member_turn_finished'
  /** V1.5 任务卡评论可达性 §2.2：用户在任务卡上发评论后唤醒管家（成员留言与投影行不产生） */
  | 'task_comment_added'
  /** 管家决策卡/审批请求被 CEO 选择后，把选择与宿主执行结果交还管家 */
  | 'decision_resolved'
  /** V1.5 蜂群调度 §4.4：上游被取消，下游留在待办等着管家改依赖、补任务或明确取消（ref 是下游任务） */
  | 'task_blocked'
  | 'member_question'
  | 'waiting_external_due'

export interface ManagerEvent {
  eventId: string
  type: ManagerEventType
  /** 任务 / 目标 / 指标引用 */
  ref: string
  occurredAt: string
  stateVersion: number
}

// ==================== V1.3 INT-11 Manager 设置与授权视图 ====================

/** 项目级 Manager 设置（持久化形状）；revision 每次写入递增，旧数据缺省为 0 / 空串。 */
export interface ManagerSettingsState {
  enabled: boolean
  policy: ManagerPolicy
  revision: number
  updatedAt: string
}

/** Manager 设置补丁：只包含要修改的字段。 */
export interface ManagerSettingsPatch {
  enabled?: boolean
  policy?: Partial<ManagerPolicy>
}

/** 设置更新 IPC 入参；expectedRevision 与当前版本不一致时宿主拒绝且不写入。 */
export interface ManagerSettingsUpdateInput {
  projectId: string
  expectedRevision: number
  patch: ManagerSettingsPatch
}

/** 各角色的运行时绑定 + 最近一次探测结果（只读缓存，不触发新探测）。 */
export interface ManagerRuntimeBindingView {
  binding: RuntimeBinding
  /** 该绑定运行时的最近一次探测结果；没有缓存时为 null */
  probe: RuntimeInfo | null
  /** 最近一次探测完成时间（ISO）；没有缓存时为空串 */
  probedAt: string
  lastRealRun: RuntimeInfo['lastRealRun'] | null
}

/** 待人工恢复（needs_manual）的 Manager 事件，供项目设置页展示与人工恢复。 */
export interface ManagerManualEventView {
  eventId: string
  type: ManagerEventType
  ref: string
  attemptCount: number
  maxAttempts: number
  lastError: string | null
  occurredAt: string
  receivedAt: string
  nextAttemptAt: string | null
  /** 最近一次尝试的时间（ISO）；还没有尝试记录时为 null */
  latestAttemptAt: string | null
}

/** 自动化费用占用摘要：已结算、预占、待对账与订阅当日调用数。 */
export interface ManagerCostSpendView {
  committedUsd: number
  reservedUsd: number
  settledUsd: number
  /** 超过有效期仍未对账的自动化预占条数 */
  expiredCount: number
  /** 今天按订阅额度发起的调用次数 */
  subscriptionCallsToday: number
}

/** Manager 设置页一次读取的全部服务端快照。 */
export interface ManagerSettingsView {
  projectId: string
  settings: ManagerSettingsState
  revision: number
  updatedAt: string
  /** 最近一次设置审计的操作者；没有修改记录时为 null */
  lastModifiedBy: string | null
  costAuthorization: CostAuthorization
  costSpend: ManagerCostSpendView
  runtimeBindings: ManagerRuntimeBindingView[]
  /** 最近一次运行时探测缓存（全部 CLI）；没有缓存时为空数组，reading 不会触发探测 */
  runtimes: RuntimeInfo[]
  /** 最近一次探测完成时间（ISO）；没有缓存时为空串 */
  runtimesProbedAt: string
  /** 仍待人工恢复的 Manager 事件 */
  needsManualEvents: ManagerManualEventView[]
}

export interface ManagerEventRetryInput {
  projectId: string
  eventId: string
}

export type ManagerEventDrainStatusView = 'empty' | 'rate_limited' | 'processed' | 'failed'

/** 人工恢复事件的队列回执；不把列表消失当成成功。 */
export interface ManagerEventRetryResult {
  /** 事件确实从 needs_manual 回到了 pending */
  retried: boolean
  eventId: string
  /** 恢复后立即尝试处理的回执；未恢复时为 null */
  drainStatus: ManagerEventDrainStatusView | null
  error: string | null
  remainingPending: number
}

/** Manager 与各 Worker 角色的展示名（只在界面层使用）。 */
export type ManagerRuntimeRole = AgentRole
