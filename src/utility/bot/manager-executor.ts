import { prepareConfigurationPatch,configurationProposalDetail,sealConfigurationProposal } from './project-configuration-service'
/**
 * Manager 管理动作的真实执行器（SPEC V1.1 §5 / §7.2）。
 *
 * 与 manager-turn 的分工：
 * - manager-turn 负责有界循环与预算；它先按 policy 粗判一次。
 * - 本模块做宿主校验（项目归属、状态版本、依赖、跨回合幂等）、再判授权、执行真实业务，
 *   并把 applied 动作与业务副作用放在同一个事务里记账、留审计。
 * - 发布/扣费/预算/目标变更等受保护操作由 buildManagerAuthorizationContext 标注，
 *   即使策略开关全开也会被 authorizeManagerAction 拒绝。
 */
import { modelReadiness } from '../runtime/model-readiness'
import { createHash } from 'node:crypto'
import type { RuntimeProviderId, RuntimeTestResult, SkillMeta, Task, TaskStatus } from '../../shared/contracts'
import {
  MANAGER_ACTION_TIER,
  MANAGER_ERROR_CODES,
  type CancelTaskPayload,
  type ManagerActionEnvelope,
  type ManagerActionKind,
  type ManagerActionReceipt,
  type ManagerPolicy,
  type PlanPatch,
  type ReassignTaskPayload,
  type TeamMemberInviteResult
} from '../../shared/manager-contracts'
import { nonAutomaticReason } from '../../shared/execution'
import { genericDocumentExecution } from '../../shared/execution'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction } from '../db/store-shared'
import { getPlanConfirmation } from '../db/analytics'
import {
  findManagerActionRecord,
  isManagerActionRecorded,
  readManagerActionUsage,
  recordManagerActionApplied,
  resolvePlanTaskKey
} from '../db/manager-state'
import { isTaskAuthorizedForManagerDispatch } from '../db/task-execution-authorizations'
import { TASK_DEPENDENCY_SOURCE_EXPLICIT } from '../db/task-dependencies'
import { declaresWorkflowExecution, requiresHumanArtifactReview } from '../db/task-lifecycle'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { isTaskExecutionPaused } from '../db/member-execution-pause-query'
import { recordTaskHandoff } from '../db/task-handoffs'
import { activeRunOfTask, stopTaskWorkAndWait, type TaskStopSettlement } from '../db/task-stop-control'
import { listProductionReservations } from '../db/actual-costs'
import { evaluateDependency, resolveTaskDependencies } from './dependency-gate'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { applyPlanPatch, PlanPatchError } from '../coordinator/plan-patch'
import { PlanInputError } from '../coordinator/plan-errors'
import { PlanValidationError } from '../coordinator/plan-graph'
import {
  formatPlanIssues,
  unregisteredCapabilityReason,
  type PlanIssue
} from '../coordinator/plan-validation'
import { appendBotMessage, appendNeedsYou, confirmPlanAction, openTaskAction } from './messages'
import {
  createManagerDecisionCard,
  describeRoleBindingProposal,
  isLightweightRuntimeCostAllowed
} from './manager-decisions'
import type { ManagerDecisionOption } from '../../shared/manager-decision-contracts'
import { confirmPlan } from '../coordinator/planner'
import type { ConfirmPlanResult } from '../../shared/contracts'
import { planConfirmIssuesFromError, recordFailedConfirmAttempt } from './actions'
import { proposeWorkOrder, recordMetrics } from './operating-tools'
import { linkWorkOrderTaskAction } from '../db/work-order-actions'
import { qualityReworkLimitReason } from '../db/task-quality'
import { computePreFlightIssues } from './preflight'
import { managerTaskStateVersion } from './manager-versions'
import {
  authorizeManagerAction,
  type ManagerAuthorizationContext,
  type ManagerAuthorizationDecision,
  type ManagerProtectedOperation
} from './manager-policy'
import {
  managerActionReplayReceipt,
  validateManagerActionForHost,
  type ManagerActionHost
} from './manager-actions'
import { automaticRunAllowed } from './task-selection'
import { BROWSER_TOOL_NAMES } from '../../shared/browser-harness'
import { isUsableAgentRuntime, workspaceRuntimeCapability } from '../../shared/execution'
import { COST_RUNTIME_WILDCARD, isRuntimeAllowedByList } from '../../shared/cost-authorization'
import { isSessionCapableRuntime } from '../../shared/runtime-descriptors'
import { probeInquiryProtocol } from '../runtime/protocol-reverify'
import { inquiryRuntimeAllowed } from '../members/inquiry-runtime'
import { getCostAuthorization } from '../db/cost-authorization'
import { createProjectMemory } from '../db/okr'
import { getManagerSettings } from '../db/manager-policy'
import { writeMemoryFile } from '../memory/memory-file'
import {
  createMemberWorkTurn,
  finishMemberWorkTurn,
  listOpenMemberWorkTurnsForTask,
  pumpMemberWorkInquiries,
  setMemberWorkTurnDelegationMessage
} from '../db/member-work-turns'
import {
  continueMemberExecution,
  pauseMemberExecution,
  startMemberExecution,
  type MemberExecutionPorts
} from '../db/member-execution-control'
import { listActiveBrowserSourceAuthorizations } from '../db/browser-source-authorizations'
import {
  answerMemberQuestion,
  escalateMemberQuestion,
  queueMemberNote
} from '../db/member-collab'
import { trySteerMemberSession } from '../agent-interaction/live-steer'
import { listOpenMemberWorkTurnsForMember } from '../db/member-work-turns'
import { taskIsWaitingExternal } from '../db/member-collab'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import {
  TeamMemberLifecycleError,
  assignTeamMemberTask,
  buildTeamMemberManualRoutes,
  deactivateTeamMember,
  evaluateMemberEngineDeliveryVerification,
  evaluateTeamMemberBudgetAvailability,
  evaluateTeamMemberRuntimeAvailability,
  getTeamMemberById,
  getTeamMemberRow,
  inviteTeamMember,
  listTeamMemberDirectory,
  pickTeamMemberRuntime,
  teamMemberVersion,
  validateTeamMemberTools,
  type TeamMemberLifecyclePorts
} from '../db/team-member-lifecycle'
import { isProjectMessageReadable, ensureDefaultTeam, listTeamMembers, recordManagerDelegationMessage, recordTeamSystemEvent } from '../db/team-collaboration'
import {
  addObligationLink,
  unresolvedInquiryIds,
  ensureDeliveryFollowupObligation,
  ensureObligationForSourceMessage,
  findObligationForCeoEvent,
  getObligationById,
  markObligationInProgress
} from '../db/manager-obligations'
import {
  taskProposalDigest,
  createAuthorizedTaskExecutionAuthorization,
  createPendingTaskExecutionAuthorization
} from '../db/task-execution-authorizations'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { buildRuntimeCapabilityProfile } from '../runtime/runtime-capability-profile'
import {
  ManagerCostDeniedError,
  ManagerTurnCostBudgetError,
  authorizeManagerModelCall,
  recordManagerModelCallResult
} from './manager-cost-gate'
import { runMemberDeliveryLiveTest } from '../runtime/member-delivery-live-test'

export const MANAGER_ACTION_KINDS: readonly ManagerActionKind[] = [
  'propose_configuration_patch',
  'propose_plan',
  'propose_plan_patch',
  'dispatch_task',
  'review_delivery',
  'resolve_blocker',
  'request_approval',
  'request_decision',
  'propose_memory',
  'team_member_invite',
  'team_member_deactivate',
  'propose_work_order',
  'link_work_order_task',
  'record_metrics',
  'assign_member_work',
  'delegate_member_work',
  'pause_member_work',
  'start_member_work',
  'continue_member_work',
  'reassign_task',
  'cancel_task',
  'answer_member_question',
  'send_member_note'
]

export interface ManagerLiveAuthorization {
  policy: ManagerPolicy
  paused: boolean
  revision: number
  enabled: boolean
}

export interface ManagerActionToolOptions {
  store: AdeStore
  projectId: string
  policy: ManagerPolicy
  /**
   * 生产接线：在最终写入事务内重新读取当前持久化的 Manager 设置、项目暂停态与授权版本。
   * 未提供时保留本回合快照（仅用于直接构造工具的单测）。
   */
  liveAuthorization?: () => ManagerLiveAuthorization
  /** 本回合开始时的设置版本；事务内版本变化时拒绝旧授权下的提交。 */
  authorizationRevision?: number
  /** 本回合的 CEO 消息（propose_plan 的 prompt 元数据） */
  text?: string
  /** 宿主数据目录（用于在任务完成后补建工单关联时回填 WorkerScope 工作区路径） */
  dataDir?: string
  /** 已加载的技能目录；提供后计划提案与补丁会按统一规则校验技能范围 */
  skills?: readonly SkillMeta[]
  /** 本回合 ID：已生效的动作记进幂等账本时带上它，回合中断后重试可据此只继续未完成的部分（INT-15） */
  turnId?: string
  startWorkflow?: (projectId: string) => void
  resetTaskFailures?: (taskId: string) => void
  /** 项目已暂停（INT-11A）：非 ceo_confirm 档位的动作一律不执行，回执为 approval_required */
  paused?: boolean
  /** 同步竞态测试钩子：首次授权通过后、写事务开始前 */
  afterPlanPatchAuthorization?: () => void
  /** 同步竞态测试钩子：最终图校验后、首次条件写取得锁之前 */
  afterPlanPatchGraphValidation?: () => void
  /** D5-E E3：组队生命周期 Runtime/预算只读预检端口（生产默认走真实 Runtime 探测缓存与费用授权） */
  teamMemberLifecyclePorts?: TeamMemberLifecyclePorts
  /** 测试注入：team_member_invite 的成员交付实测执行器（默认走真实 runMemberDeliveryLiveTest） */
  memberDeliveryLiveTestRunner?: (runtimeId: RuntimeProviderId) => Promise<RuntimeTestResult>
  memberExecutionPorts?: import('../db/member-execution-control').MemberExecutionPorts
  /** Set by the async action tool after a live steer attempt. Missing means queued_next_turn. */
  pendingSteerReceipt?: 'steered' | 'queued_next_turn'
}

function actionTaskId(envelope: ManagerActionEnvelope): string | null {
  const action = envelope.action
  if (action.kind === 'dispatch_task' || action.kind === 'review_delivery' || action.kind === 'resolve_blocker' || action.kind === 'link_work_order_task') {
    return action.payload.taskId
  }
  if (action.kind === 'reassign_task' || action.kind === 'cancel_task') {
    return action.payload.taskId
  }
  if (action.kind === 'delegate_member_work') {
    return action.payload.taskId ?? null
  }
  return null
}

class ManagerActionAuthorizationError extends Error {
  constructor(readonly decision: ManagerAuthorizationDecision) {
    super(decision.reason ?? '动作未获授权')
  }
}

function authorizationReceipt(
  actionId: string,
  decision: ManagerAuthorizationDecision
): ManagerActionReceipt {
  if (decision.outcome === 'approval_required') {
    return {
      actionId,
      status: 'approval_required',
      ...(decision.reason ? { reason: decision.reason } : {})
    }
  }
  return {
    actionId,
    status: 'rejected',
    reason: withCode(
      decision.reason ?? '动作未获授权',
      decision.code ?? MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED
    )
  }
}

const WORKSPACE_CAPABILITY_IDS = [
  'agent_read_input',
  'agent_capture_frame',
  'agent_write_delivery',
  'agent_read_delivery',
  'generic_text_delivery'
] as const

/**
 * 只从真实持久授权记录推导可自动复用的能力，不把任务声明当成授权：
 * - 费用授权必须处于 active；名单内运行时及其已验证工作区适配器才算授权，
 *   默认授权（通配名单）下已绑定的运行时与工作区能力同样算授权（V1.5 默认放开）；
 * - 浏览器工具必须同时有当前有效的项目级浏览器来源授权（过期/撤销不算）；
 * - 撤销的费用授权下不自动复用任何能力。
 */
function projectAuthorizedCapabilityIds(
  store: AdeStore,
  projectId: string,
  now: Date = new Date()
): Set<string> {
  const authorized = new Set<string>()
  const cost = getCostAuthorization(store, projectId)
  if (cost.status !== 'active') return authorized
  const allowedRuntimes = new Set(cost.allowedRuntimeIds)
  const allowAnyRuntime = allowedRuntimes.has(COST_RUNTIME_WILDCARD)
  // 通配名单不落成能力 ID：'*' 不是运行时，授权的运行时按绑定推导
  if (!allowAnyRuntime) for (const runtimeId of allowedRuntimes) authorized.add(runtimeId)
  let workspaceAuthorized = false
  for (const binding of store.listRuntimeBindings(projectId)) {
    if (!isRuntimeAllowedByList(cost.allowedRuntimeIds, binding.runtimeId)) continue
    if (allowAnyRuntime) authorized.add(binding.runtimeId)
    if (isUsableAgentRuntime(binding.runtimeId)) authorized.add('generic_agent')
    const capability = workspaceRuntimeCapability(
      binding.runtimeId,
      hostRuntimeAdapterCapabilityOptions(store, binding.runtimeId)
    )
    if (capability.supportsWorkspace && capability.nativeToolIsolation === 'allowlist') {
      workspaceAuthorized = true
    }
  }
  if (workspaceAuthorized) {
    for (const capability of WORKSPACE_CAPABILITY_IDS) authorized.add(capability)
  }
  const activeBrowserAuthorizations = listActiveBrowserSourceAuthorizations(store, projectId, now)
    .filter((authorization) => authorization.taskId === null && authorization.origins.length > 0)
  if (activeBrowserAuthorizations.length > 0) {
    for (const tool of BROWSER_TOOL_NAMES) authorized.add(tool)
  }
  return authorized
}

function managerPlanPatchApprovalReason(
  store: AdeStore,
  projectId: string,
  patch: PlanPatch
): string | undefined {
  const plan = getPlanConfirmation(store, patch.planId)
  if (!plan || plan.projectId !== projectId) return undefined
  const project = store.getProject(projectId)
  const authorizedCapabilities = projectAuthorizedCapabilityIds(store, projectId)
  const dailySpent = store.getDailySpend({ projectId }) +
    store.pendingProductionUsd({ projectId }, 'day')
  const monthlySpent = store.getMonthlySpend({ projectId }) +
    store.pendingProductionUsd({ projectId }, 'month')
  // 只统计尚未执行的 todo 任务预计费用；已完成/已执行任务的实际费用只来自费用账本，避免重复扣减。
  const pendingPlannedCost = store.listTasks(projectId)
    .filter((task) => task.status === 'todo')
    .reduce((sum, task) => sum + Math.max(0, task.estimatedCostUsd), 0)
  let addedCost = 0

  const resolveTask = (taskKey: string): Task | null => {
    const taskId = resolvePlanTaskKey(store, patch.planId, taskKey, plan.taskIds)
    const task = taskId ? store.getTask(taskId) : null
    return task && task.projectId === projectId ? task : null
  }
  const cancellations = new Map<string, Task>()
  const finalDependencies = new Map<string, string[]>()
  const finalAcceptanceCriteria = new Map<string, string[]>()
  const reasons: string[] = []

  for (const change of patch.changes) {
    if (change.type === 'add_task') {
      addedCost += Math.max(0, change.item.estimatedCostUsd)
      const newCapabilities = (change.item.requiredCapabilities ?? [])
        .filter((capability) => !authorizedCapabilities.has(capability))
      if (newCapabilities.length > 0) {
        reasons.push(`新增任务「${change.item.title}」声明了新的能力范围：${newCapabilities.join('、')}`)
      }
      continue
    }
    const task = resolveTask(change.taskKey)
    if (!task) continue
    if (change.type === 'cancel_pending_task') {
      cancellations.set(task.id, task)
    } else if (change.type === 'update_dependencies') {
      finalDependencies.set(task.id, change.dependsOnKeys)
    } else if (change.type === 'update_bindings') {
      reasons.push(`任务「${task.title}」会修改输入端口绑定`)
    } else if (change.type === 'update_pending_task' && change.patch.acceptanceCriteria !== undefined) {
      finalAcceptanceCriteria.set(task.id, change.patch.acceptanceCriteria)
    }
  }

  if (addedCost > 0 && project) {
    const remainingDaily = project.budgetDailyUsd - dailySpent - pendingPlannedCost
    const remainingMonthly = project.budgetMonthlyUsd - monthlySpent - pendingPlannedCost
    const exceedsMonthly = project.budgetMonthlyUsd <= 0 || addedCost > remainingMonthly
    const exceedsDaily = project.budgetDailyUsd > 0 && addedCost > remainingDaily
    if (exceedsMonthly || exceedsDaily) {
      reasons.push(
        `新增任务预估费用 $${addedCost.toFixed(2)} 超出项目已授权预算范围` +
        `（日预算 $${project.budgetDailyUsd.toFixed(2)}，当月已结算/预占 $${monthlySpent.toFixed(2)}；` +
        `月预算 $${project.budgetMonthlyUsd.toFixed(2)}，待执行任务预估 $${pendingPlannedCost.toFixed(2)}）`
      )
    }
  }
  for (const task of cancellations.values()) {
    reasons.push(`取消任务「${task.title}」可能移除发布门禁或必需环节`)
  }
  for (const [taskId, dependencyKeys] of finalDependencies) {
    const task = store.getTask(taskId)
    if (!task) continue
    const finalIds = new Set(dependencyKeys.map((key) =>
      resolvePlanTaskKey(store, patch.planId, key, plan.taskIds) ?? `new:${key}`
    ))
    const removed = store.listTaskDependencies(taskId).filter((dependency) =>
      (dependency.sourceMask & TASK_DEPENDENCY_SOURCE_EXPLICIT) !== 0 && !finalIds.has(dependency.upstreamTaskId)
    )
    if (removed.length > 0) {
      reasons.push(`任务「${task.title}」会删除 ${removed.length} 项既有依赖`)
    }
  }
  for (const [taskId, criteria] of finalAcceptanceCriteria) {
    const task = store.getTask(taskId)
    if (!task) continue
    const finalCriteria = new Set(criteria)
    const removed = task.acceptanceCriteria.filter((criterion) => !finalCriteria.has(criterion))
    if (removed.length > 0) {
      reasons.push(`任务「${task.title}」会删除或改写 ${removed.length} 项既有验收标准`)
    }
  }
  return reasons.length > 0 ? `计划补丁${reasons.join('；')}，需要人工确认` : undefined
}

/**
 * 当前动作的授权上下文：跨回合已用恢复/新增任务次数从持久账本读，
 * 受保护操作由宿主按目标任务的真实状态标注，绝不由模型声明。
 */
export function buildManagerAuthorizationContext(
  store: AdeStore,
  projectId: string,
  envelope: ManagerActionEnvelope
): ManagerAuthorizationContext {
  const usage = readManagerActionUsage(store, projectId)
  const protectedOperations: ManagerProtectedOperation[] = []
  const action = envelope.action
  if (action.kind === 'review_delivery' || action.kind === 'resolve_blocker') {
    const task = store.getTask(action.payload.taskId)
    if (task && task.projectId === projectId && task.taskType === 'publish') {
      // 对外发布永远不在 Manager 的自动/预授权范围内。
      protectedOperations.push('publish')
    }
  }
  const planPatchApprovalReason = action.kind === 'propose_plan_patch'
    ? managerPlanPatchApprovalReason(store, projectId, action.payload)
    : undefined
  return {
    ...usage,
    ...(protectedOperations.length > 0 ? { protectedOperations } : {}),
    ...(planPatchApprovalReason ? { planPatchApprovalReason } : {})
  }
}

function withCode(reason: string, code?: string): string {
  if (!code) return reason
  return reason.includes(code) ? reason : `${reason}（${code}）`
}

function invalidPlanPatchCapabilityReceipt(
  envelope: ManagerActionEnvelope
): ManagerActionReceipt | null {
  if (envelope.action.kind !== 'propose_plan_patch') return null
  for (const change of envelope.action.payload.changes) {
    if (change.type !== 'add_task') continue
    for (const capabilityId of change.item.requiredCapabilities ?? []) {
      const reason = unregisteredCapabilityReason(capabilityId)
      if (reason) {
        return {
          actionId: envelope.actionId,
          status: 'rejected',
          reason: withCode(reason, 'CAPABILITY_UNREGISTERED'),
          issues: [{
            code: 'CAPABILITY_UNREGISTERED',
            field: 'requiredCapabilities',
            reason,
            resolution: '只声明已登记的执行器或工具；需要新增合法能力时再走人工确认。',
            retryable: false
          }]
        }
      }
    }
  }
  return null
}

/** 宿主校验拒绝的回执：错误码 + 逐字段的问题与修复建议；没有字段级问题时退回原始说明。 */
function rejectedByHost(
  actionId: string,
  code: string,
  detail: string,
  issues: readonly PlanIssue[]
): ManagerActionReceipt {
  const body = issues.length > 0 ? formatPlanIssues(issues, issues.length) : detail
  return {
    actionId,
    status: 'rejected',
    reason: withCode(`提案未通过宿主校验：${body}`, code),
    ...(issues.length > 0 ? { issues: issues.map(({ severity: _severity, ...issue }) => issue) } : {})
  }
}

function taskForAction(
  store: AdeStore,
  projectId: string,
  envelope: ManagerActionEnvelope
): Task {
  const taskId = actionTaskId(envelope)
  if (!taskId) throw new Error('该动作没有任务目标')
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  return task
}

function assertExpectedVersion(
  store: AdeStore,
  projectId: string,
  envelope: ManagerActionEnvelope,
  expected: number | null
): void {
  if (expected === null) {
    throw new Error(`无法读取动作目标 ${envelope.targetRef} 的当前状态版本`)
  }
  if (expected !== envelope.expectedVersion) {
    throw new Error(
      withCode(
        `状态版本冲突：预期 ${envelope.expectedVersion}，当前 ${expected}`,
        MANAGER_ERROR_CODES.ACTION_STALE_VERSION
      )
    )
  }
  void store
  void projectId
}

function createActionHost(options: ManagerActionToolOptions): ManagerActionHost {
  const { store, projectId, policy } = options
  const resolveTask = (taskId: string): Task | null => {
    const task = store.getTask(taskId)
    return task && task.projectId === projectId ? task : null
  }
  return {
    authorize: (envelope) =>
      authorizeManagerAction(policy, envelope, buildManagerAuthorizationContext(store, projectId, envelope)),
    resolveTargetProjectId: (targetRef, action) => {
      switch (action.kind) {
        case 'dispatch_task':
        case 'review_delivery':
        case 'resolve_blocker':
        case 'link_work_order_task': {
          if (targetRef !== action.payload.taskId) return null
          return resolveTask(action.payload.taskId)?.projectId ?? null
        }
        case 'propose_plan_patch': {
          if (targetRef !== action.payload.planId) return null
          const plan = getPlanConfirmation(store, action.payload.planId)
          return plan && plan.projectId === projectId ? plan.projectId : null
        }
        case 'propose_configuration_patch':
        case 'propose_plan':
        case 'propose_work_order':
        case 'record_metrics':
          return targetRef === projectId ? projectId : null
        case 'team_member_invite':
          return targetRef === projectId ? projectId : null
        case 'team_member_deactivate': {
          if (targetRef !== action.payload.memberId) return null
          return getTeamMemberById(store, action.payload.memberId)?.projectId ?? null
        }
        case 'assign_member_work':
        case 'delegate_member_work': {
          if (action.payload.taskId) {
            if (targetRef !== action.payload.taskId) return null
            return resolveTask(action.payload.taskId)?.projectId ?? null
          }
          if (targetRef !== action.payload.memberId) return null
          return getTeamMemberById(store, action.payload.memberId)?.projectId ?? null
        }
        case 'pause_member_work':
        case 'start_member_work':
        case 'continue_member_work': {
          if (targetRef !== action.payload.memberId) return null
          return getTeamMemberById(store, action.payload.memberId)?.projectId ?? null
        }
        // 改派 / 取消的预检口径同 dispatch_task：targetRef 用 taskId，归属看任务所属项目
        case 'reassign_task':
        case 'cancel_task': {
          if (targetRef !== action.payload.taskId) return null
          return resolveTask(action.payload.taskId)?.projectId ?? null
        }
        case 'answer_member_question': {
          if (targetRef !== action.payload.questionId) return null
          return projectId
        }
        case 'send_member_note': {
          if (targetRef !== action.payload.memberId) return null
          return getTeamMemberById(store, action.payload.memberId)?.projectId ?? null
        }
        case 'request_approval':
        case 'request_decision':
        case 'propose_memory': {
          if (targetRef === projectId) return projectId
          return resolveTask(targetRef)?.projectId ?? null
        }
        default:
          return null
      }
    },
    resolveCurrentVersion: (targetRef, action) => {
      switch (action.kind) {
        case 'dispatch_task':
        case 'review_delivery':
        case 'resolve_blocker':
        case 'link_work_order_task': {
          const task = resolveTask(action.payload.taskId)
          return task ? managerTaskStateVersion(task) : null
        }
        case 'propose_plan_patch':
          return getPlanConfirmation(store, action.payload.planId)?.version ?? null
        case 'propose_configuration_patch':
        case 'propose_plan':
        case 'propose_work_order':
        case 'record_metrics':
          return targetRef === projectId ? 0 : null
        case 'team_member_invite':
          return targetRef === projectId ? 0 : null
        case 'team_member_deactivate': {
          const member = getTeamMemberById(store, action.payload.memberId)
          return member && member.projectId === projectId && targetRef === member.id
            ? teamMemberVersion(member)
            : null
        }
        case 'assign_member_work':
        case 'delegate_member_work': {
          if (action.payload.taskId) {
            const task = resolveTask(action.payload.taskId)
            return task ? managerTaskStateVersion(task) : null
          }
          const member = getTeamMemberById(store, action.payload.memberId)
          return member && member.projectId === projectId && targetRef === member.id
            ? teamMemberVersion(member)
            : null
        }
        case 'pause_member_work':
        case 'start_member_work':
        case 'continue_member_work': {
          const member = getTeamMemberById(store, action.payload.memberId)
          return member && member.projectId === projectId && targetRef === member.id
            ? teamMemberVersion(member)
            : null
        }
        // 改派 / 取消的版本口径同 dispatch_task：expectedVersion 用该任务 stateVersion
        case 'reassign_task':
        case 'cancel_task': {
          const task = resolveTask(action.payload.taskId)
          return task ? managerTaskStateVersion(task) : null
        }
        case 'answer_member_question':
          return targetRef === action.payload.questionId ? 0 : null
        case 'send_member_note': {
          const member = getTeamMemberById(store, action.payload.memberId)
          return member && member.projectId === projectId && targetRef === member.id
            ? teamMemberVersion(member)
            : null
        }
        case 'request_approval':
        case 'request_decision':
        case 'propose_memory': {
          if (targetRef === projectId) return 0
          const task = resolveTask(targetRef)
          return task ? managerTaskStateVersion(task) : null
        }
        default:
          return null
      }
    },
    findActionRecord: (actionId) => findManagerActionRecord(store, projectId, actionId),
    isDependencySatisfied: (actionId) => isManagerActionRecorded(store, projectId, actionId)
  }
}

function findLastTaskId(store: AdeStore, projectId: string, targetRef: string): string | null {
  if (targetRef === projectId) return null
  const task = store.getTask(targetRef)
  return task && task.projectId === projectId ? task.id : null
}

function inviteResultSummaryText(result: TeamMemberInviteResult): string {
  // V1.5 按档案给成员选引擎：另选了引擎时在摘要末尾说明，其它来源不加这句
  const pickSuffix = result.runtimeSource === 'profile_pick' ? '（引擎按能力档案选择）' : ''
  return (
    `成员「${result.displayName}」（#${result.shortId}，ID ${result.memberId}）：` +
    `disposition=${result.disposition}，Runtime=${result.runtimeId}，职责=${result.responsibility}，` +
    `范围=${result.scope}，原因=${result.reason}；费用可能=${result.costPossibility}；` +
    `readiness=${result.readiness}（${result.readinessReason}）${pickSuffix}`
  )
}

function recordTeamActionBlockedAudit(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  status: 'approval_required' | 'rejected',
  code: string,
  reason: string,
  data: Record<string, unknown>
): ManagerActionReceipt {
  const receipt: ManagerActionReceipt = {
    actionId: envelope.actionId,
    status,
    reason: withCode(reason, code),
    data: { code, reasonCode: code, ...data }
  }
  options.store.recordAudit({
    projectId: envelope.projectId,
    actor: 'manager',
    action: `manager.action.${envelope.action.kind}.blocked`,
    eventType: envelope.action.kind,
    decision: status === 'approval_required' ? 'needs_you' : 'blocked',
    reason: receipt.reason ?? reason,
    metadataJson: JSON.stringify({ actionId: envelope.actionId, targetRef: envelope.targetRef, ...data })
  })
  return receipt
}

/**
 * V1.5 群聊动态（规格 §5.5）：团队成员真实生效后在群聊写系统消息，正文由宿主渲染、不取模型自由文本。
 * 只在回执 applied 之后调用；失败不影响已生效的管理动作回执。
 */
function recordMemberLifecycleNotice(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  receipt: ManagerActionReceipt
): void {
  if (receipt.status !== 'applied') return
  const data = receipt.data as
    | {
        kind?: unknown
        memberId?: unknown
        displayName?: unknown
        created?: unknown
        status?: unknown
      }
    | undefined
  if (!data?.memberId) return
  const memberId = String(data.memberId)
  const displayName = String(data.displayName ?? '').trim()
  try {
    if (envelope.action.kind === 'team_member_invite' && data.created === true) {
      recordTeamSystemEvent(options.store, {
        projectId: options.projectId,
        sourceKind: 'team_member_joined',
        sourceId: memberId,
        revision: 1,
        body: `项目管家邀请了「${displayName || '新成员'}」加入项目`
      })
      return
    }
    if (envelope.action.kind === 'team_member_deactivate' && data.status === 'inactive') {
      recordTeamSystemEvent(options.store, {
        projectId: options.projectId,
        sourceKind: 'team_member_deactivated',
        sourceId: memberId,
        revision: 1,
        body: `「${displayName || '成员'}」已停用`
      })
    }
  } catch {
    // 群动态写入失败不回滚已生效的成员动作，也不改变动作回执
  }
}

const OPEN_MEMBER_TASK_STATUSES: ReadonlySet<string> = new Set(['todo', 'running', 'needs_you', 'review'])

interface DuplicateMemberCandidate {
  memberId: string
  shortId: string | null
  displayName: string
  role: string
  runtimeId: string | null
  status: string
  openTasks: number
}

/** 同项目 active agent 中同 display_name（忽略大小写与首尾空白）或同 role 的成员（V1.5 §5.3 去重）。 */
function findDuplicateMemberCandidates(
  store: AdeStore,
  projectId: string,
  displayName: string,
  role: string | undefined
): DuplicateMemberCandidate[] {
  const normalizedName = displayName.trim().toLowerCase()
  const normalizedRole = (role?.trim() || 'general').toLowerCase()
  const directory = listTeamMemberDirectory(store, projectId)
  const tasks = store.listTasks(projectId)
  return listTeamMembers(store, projectId)
    .filter(
      (member) =>
        member.kind === 'agent' &&
        member.status === 'active' &&
        (member.displayName.trim().toLowerCase() === normalizedName ||
          (member.role || 'general').trim().toLowerCase() === normalizedRole)
    )
    .map((member) => {
      const summary = directory.find((entry) => entry.memberId === member.id)
      return {
        memberId: member.id,
        shortId: summary?.shortId ?? null,
        displayName: member.displayName,
        role: member.role,
        runtimeId: summary?.runtimeId ?? member.runtimeBindingRef ?? null,
        status: member.status,
        openTasks: tasks.filter(
          (task) => task.assigneeMemberId === member.id && OPEN_MEMBER_TASK_STATUSES.has(task.status)
        ).length
      }
    })
}

interface TeamMemberInviteReadinessContext {
  runtimePick: ReturnType<typeof pickTeamMemberRuntime>
  runtimeId: string
  runtimeCheck: ReturnType<typeof evaluateTeamMemberRuntimeAvailability>
  budget: ReturnType<typeof evaluateTeamMemberBudgetAvailability>
  managerEnabled: boolean
  manualRoutes: ReturnType<typeof buildTeamMemberManualRoutes>
  readinessData: Record<string, unknown>
}

type TeamMemberInviteReadinessResult =
  | { blocked: ManagerActionReceipt; ctx?: undefined }
  | { blocked: null; ctx: TeamMemberInviteReadinessContext }

/** team_member_invite 的同步只读预检（manager 开关 / Runtime / 预算 / 去重 / 工具授权）；阻塞时回执已记账。 */
function prepareTeamMemberInviteReadiness(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'team_member_invite' }>['payload']
): TeamMemberInviteReadinessResult {
  const { store, projectId } = options
  const ports = options.teamMemberLifecyclePorts
  // 没指定引擎时按能力档案选（§2.1）；给了就按给的。readinessData 带上来源与说明（§2.3）
  const runtimePick = pickTeamMemberRuntime(store, projectId, payload.role ?? 'general', payload.runtimeId)
  const runtimeId = runtimePick.runtimeId
  const runtimeCheck = evaluateTeamMemberRuntimeAvailability(store, runtimeId, projectId, ports)
  const budget = evaluateTeamMemberBudgetAvailability(store, projectId, runtimeId, payload.estimatedCostUsd ?? 0, ports)
  const managerEnabled = getManagerSettings(store, projectId).enabled
  const manualRoutes = buildTeamMemberManualRoutes({
    managerEnabled,
    runtimeStatus: runtimeCheck.available ? 'ready' : 'unavailable',
    budgetStatus: budget.status
  })
  const readinessData = {
    runtimeId,
    runtimeSource: runtimePick.source,
    runtimeNotes: [...runtimePick.notes, ...(runtimeCheck.notes ?? [])],
    runtimeStatus: runtimeCheck.available ? 'ready' : 'unavailable',
    runtimeReason: runtimeCheck.reason ?? null,
    budgetStatus: budget.status,
    budgetReasonCode: budget.reasonCode,
    budgetReason: budget.reason,
    managerEnabled,
    manualRoutes
  }

  try {
    validateTeamMemberTools(payload.tools)
  } catch (err) {
    if (err instanceof TeamMemberLifecycleError) {
      return {
        blocked: recordTeamActionBlockedAudit(
          options,
          envelope,
          'rejected',
          err.code,
          `超授权工具被拒绝，未创建成员：${err.message}。用户仍可手工增员或群内讨论。`,
          { ...readinessData, manualRoutes }
        )
      }
    }
    throw err
  }

  if (!managerEnabled) {
    return {
      blocked: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        'TEAM_MANAGER_AUTO_DISABLED',
        'Manager 自动执行已关闭：禁止自动扩员与后台推理，未创建成员。用户仍可手工增员、群内讨论或确认计划。' +
          (runtimeCheck.available ? '' : `另需注意 Runtime 待配置：${runtimeCheck.reason ?? ''}`) +
          (budget.status !== 'ok' ? `另需注意预算/额度：${budget.reason ?? ''}` : ''),
        readinessData
      )
    }
  }
  if (!runtimeCheck.available) {
    return {
      blocked: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        'TEAM_RUNTIME_UNAVAILABLE',
        `Runtime 待配置：${runtimeCheck.reason ?? `Runtime ${runtimeId} 不可用`}。未自动扩员或启动推理；用户仍可手工增员或群内讨论。`,
        readinessData
      )
    }
  }
  if (budget.status !== 'ok') {
    const code = budget.reasonCode ?? 'BUDGET_INSUFFICIENT'
    return {
      blocked: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        code,
        `预算/额度待批准或计费授权待确认：${budget.reason ?? '预算不足'}。未自动扩员或启动推理；用户仍可手工增员或群内讨论。`,
        readinessData
      )
    }
  }

  // V1.5 管家自主运营 §5.3 去重：同名或同角色已有 active 成员时，未声明复用或并行理由就拒绝并列出候选。
  const duplicateCandidates = findDuplicateMemberCandidates(store, projectId, payload.displayName, payload.role)
  const wantsReuse = payload.reuseExisting === true
  const wantsParallel = payload.separateIdentity === true && Boolean(payload.parallelReason?.trim())
  if (duplicateCandidates.length > 0 && !wantsReuse && !wantsParallel) {
    const candidateList = duplicateCandidates
      .map(
        (candidate) =>
          `「${candidate.displayName}」(#${candidate.shortId ?? '?'}，id=${candidate.memberId}，角色 ${candidate.role || '未标'}，引擎 ${candidate.runtimeId ?? '未绑'}，状态 ${candidate.status}，在办任务 ${candidate.openTasks})`
      )
      .join('；')
    return {
      blocked: recordTeamActionBlockedAudit(
        options,
        envelope,
        'rejected',
        'TEAM_MEMBER_DUPLICATE',
        `已有同名或同角色的 active 成员：${candidateList}。未创建新成员；如要复用请传 reuseExisting: true，确需并行独立身份请同时传 separateIdentity: true 与 parallelReason，否则请先查看 get_team`,
        { ...readinessData, candidates: duplicateCandidates, suggestion: 'reuseExisting' }
      )
    }
  }

  return {
    blocked: null,
    ctx: { runtimePick, runtimeId, runtimeCheck, budget, managerEnabled, manualRoutes, readinessData }
  }
}

/**
 * V1.5 管家自主运营 §5.3 绑定门 + §12 第 1 项：引擎没有当前身份与契约版本的 passed 交付实测时，
 * 宿主在已有预算与授权内自动跑一次交付实测（算模型调用，占预算）；超预算 / 未授权 → approval_required + 待办卡。
 * 在事务之外异步执行（真实模型调用不应持有数据库写事务）；通过后返回 null，由正常事务完成建成员。
 */
async function prepareTeamMemberInviteExecution(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'team_member_invite' }>['payload']
): Promise<ManagerActionReceipt | null> {
  const prepared = prepareTeamMemberInviteReadiness(options, envelope, payload)
  if (prepared.blocked) return prepared.blocked
  const { ctx } = prepared
  const { store, projectId } = options
  const { runtimeId, readinessData } = ctx
  let delivery = evaluateMemberEngineDeliveryVerification(store, runtimeId)
  if (delivery.verified) return null

  let spend: ReturnType<typeof authorizeManagerModelCall>
  try {
    spend = authorizeManagerModelCall(store, {
      projectId,
      runtimeId,
      turnId: `member_delivery_live_test:${envelope.actionId}`,
      iteration: 1
    })
  } catch (err) {
    if (err instanceof ManagerCostDeniedError || err instanceof ManagerTurnCostBudgetError) {
      const message =
        `管家为邀请成员「${payload.displayName}」自动实测引擎 ${runtimeId} 的交付能力需要 CEO 批准：${err.message}。` +
        '未执行实测，也未创建成员；批准预算或计费授权后可重试。'
      appendNeedsYou(store, projectId, { text: message })
      return recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        'TEAM_DELIVERY_TEST_APPROVAL_REQUIRED',
        message,
        {
          ...readinessData,
          deliveryTest: { runtimeId, status: 'not_run', approvalRequired: true, reason: err.message }
        }
      )
    }
    throw err
  }
  let probeResult: RuntimeTestResult
  try {
    const runner =
      options.memberDeliveryLiveTestRunner ??
      ((id: RuntimeProviderId) => runMemberDeliveryLiveTest(store, id))
    probeResult = await runner(runtimeId as RuntimeProviderId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    probeResult = {
      runtimeId: runtimeId as RuntimeProviderId,
      ok: false,
      durationMs: 0,
      version: null,
      output: `实测失败：${message}`,
      error: message
    }
  }
  recordManagerModelCallResult(store, spend, {
    outcome: 'returned',
    ...(probeResult.error ? { error: probeResult.error } : {})
  })
  delivery = evaluateMemberEngineDeliveryVerification(store, runtimeId)
  if (!probeResult.ok || !delivery.verified) {
    const failureReason = probeResult.error ?? delivery.reason ?? '交付实测未通过'
    return recordTeamActionBlockedAudit(
      options,
      envelope,
      'rejected',
      'MEMBER_RUNTIME_NOT_VERIFIED',
      `引擎 ${runtimeId} 未通过成员交付实测，未创建成员：${failureReason}。${delivery.resolution ?? '请换用已通过实测的引擎或先完成实测。'}`,
      {
        ...readinessData,
        deliveryTest: {
          runtimeId,
          status: probeResult.ok ? delivery.liveTestStatus : 'failed',
          attempted: true,
          reason: failureReason
        }
      }
    )
  }
  return null
}

function performTeamMemberInvite(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'team_member_invite' }>['payload']
): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } {
  const prepared = prepareTeamMemberInviteReadiness(options, envelope, payload)
  if (prepared.blocked) {
    return { receipt: prepared.blocked, wakeWorkflow: false }
  }
  const { ctx } = prepared
  const { store, projectId } = options
  const ports = options.teamMemberLifecyclePorts
  const { runtimeId, readinessData } = ctx
  const delivery = evaluateMemberEngineDeliveryVerification(store, runtimeId)
  if (!delivery.verified) {
    return {
      receipt: recordTeamActionBlockedAudit(
        options,
        envelope,
        'rejected',
        'MEMBER_RUNTIME_NOT_VERIFIED',
        `引擎 ${runtimeId} 未通过成员交付实测，未创建成员：${delivery.reason ?? '交付实测未通过'}。${delivery.resolution ?? ''}`,
        {
          ...readinessData,
          deliveryTest: {
            runtimeId,
            status: delivery.liveTestStatus,
            verified: false,
            reason: delivery.reason
          }
        }
      ),
      wakeWorkflow: false
    }
  }

  const result = inviteTeamMember(
    store,
    {
      projectId,
      displayName: payload.displayName,
      ...(payload.role !== undefined ? { role: payload.role } : {}),
      ...(payload.responsibility !== undefined ? { responsibility: payload.responsibility } : {}),
      // 管家没给引擎时不传解析结果：inviteTeamMember 自己按档案选（同库同缓存选到同一个引擎），
      // 回执的 runtimeSource 才能如实记成 profile_pick / role_binding，而不是 explicit
      ...(payload.runtimeId !== undefined ? { runtimeId: payload.runtimeId } : {}),
      ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
      reason: payload.reason?.trim() || envelope.reason,
      ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
      ...(payload.discussOnly !== undefined ? { discussOnly: payload.discussOnly } : {}),
      ...(payload.reuseExisting !== undefined ? { reuseExisting: payload.reuseExisting } : {}),
      ...(payload.separateIdentity !== undefined ? { separateIdentity: payload.separateIdentity } : {}),
      ...(payload.parallelReason !== undefined ? { parallelReason: payload.parallelReason } : {}),
      requestId: payload.requestId ?? envelope.actionId,
      ...(payload.tools !== undefined ? { tools: payload.tools } : {}),
      ...(payload.estimatedCostUsd !== undefined ? { estimatedCostUsd: payload.estimatedCostUsd } : {})
    },
    {
      actor: 'manager',
      origin: 'manager_action',
      ...(ports ? { ports } : {})
    }
  )
  return {
    receipt: {
      actionId: envelope.actionId,
      status: 'applied',
      reason: inviteResultSummaryText(result),
      data: {
        ...result,
        deliveryTest: {
          runtimeId,
          status: delivery.liveTestStatus,
          verified: delivery.verified,
          attempted: true
        }
      }
    },
    wakeWorkflow: false
  }
}

function performTeamMemberDeactivate(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'team_member_deactivate' }>['payload']
): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } {
  const { store, projectId } = options
  const member = getTeamMemberRow(store, projectId, payload.memberId)
  if (!member || envelope.targetRef !== payload.memberId) {
    return {
      receipt: {
        actionId: envelope.actionId,
        status: 'rejected',
        reason: withCode('停用目标成员不存在或不属于当前项目', MANAGER_ERROR_CODES.ACTION_TARGET_INVALID),
        data: { reasonCode: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID }
      },
      wakeWorkflow: false
    }
  }
  const currentVersion = teamMemberVersion(member)
  if (currentVersion !== envelope.expectedVersion) {
    return {
      receipt: {
        actionId: envelope.actionId,
        status: 'conflict',
        reason: withCode(
          `成员状态版本冲突：预期 ${envelope.expectedVersion}，当前 ${currentVersion}`,
          MANAGER_ERROR_CODES.ACTION_STALE_VERSION
        )
      },
      wakeWorkflow: false
    }
  }

  try {
    const result = deactivateTeamMember(
      store,
      {
        projectId,
        memberId: member.id,
        strategy: payload.strategy,
        ...(payload.handoffToMemberId !== undefined ? { handoffToMemberId: payload.handoffToMemberId } : {}),
        reason: payload.reason?.trim() || envelope.reason,
        requestId: payload.requestId ?? envelope.actionId
      },
      { actor: 'manager' }
    )
    return {
      receipt: {
        actionId: envelope.actionId,
        status: 'applied',
        reason:
          `成员「${result.displayName}」（#${result.shortId}，ID ${result.memberId}）停用处理=${result.outcome}，` +
          `当前 status=${result.status}，策略=${result.strategy}：${result.strategyReason}`,
        data: result
      },
      wakeWorkflow: false
    }
  } catch (err) {
    if (err instanceof TeamMemberLifecycleError) {
      return {
        receipt: recordTeamActionBlockedAudit(
          options,
          envelope,
          'rejected',
          err.code,
          err.message,
          { memberId: member.id, strategy: payload.strategy }
        ),
        wakeWorkflow: false
      }
    }
    throw err
  }
}

// ==================== V1.5 管家自主运营：真实委派 delegate_member_work ====================

function delegationTitleFromInstruction(instruction: string): string {
  const firstLine = instruction
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return '委派指令'
  return firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine
}

/**
 * 委派来源 CEO 消息：显式给了就校验是本项目团队消息；没给就取本回合 ceo_request 事件的 ref。
 * ceo_request 的 ref 通常是 bot 用户消息 id（团队消息落库后 source_id 指向它），
 * 所以先按团队消息 id 直接匹配，再按 source_id 映射回团队消息 id（与 manager-reply-quote 同口径）。
 */
function resolveDelegateSourceMessageId(
  store: AdeStore,
  projectId: string,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'delegate_member_work' }>['payload'],
  turnId: string | undefined,
  task: Task | null = null
): { ok: true; sourceMessageId: string | null } | { ok: false; code: string; reason: string } {
  const teamMessageExists = (id: string): boolean =>
    Boolean(store.db.prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?').get(id, projectId))
  // 显式传参也可能是 ceo_request.ref（bot 消息 id）：与省略 sourceMessageId 的回退分支同口径按 source_id 映射
  const findTeamMessageIdByIdOrSource = (idOrSource: string): string | null => {
    if (teamMessageExists(idOrSource)) return idOrSource
    const row = store.db
      .prepare(
        `SELECT id FROM team_messages
          WHERE project_id = ? AND source_id = ? AND source_kind IN ('message', 'bot_message')
          ORDER BY CASE WHEN source_kind = 'message' THEN 0 ELSE 1 END ASC, seq ASC LIMIT 1`
      )
      .get(projectId, idOrSource) as { id?: string } | undefined
    if (row?.id) return String(row.id)
    // 回合进行中 bot.send 尚未回填 team_messages.source_id：经义务 source_event_id（ceo_request:<botMsgId>）反查
    const obligationRow = store.db
      .prepare(
        `SELECT source_message_id AS id FROM manager_request_obligations
          WHERE project_id = ? AND source_event_id IN (?, ?)
          ORDER BY created_at DESC LIMIT 1`
      )
      .get(projectId, idOrSource, `ceo_request:${idOrSource}`) as { id?: string | null } | undefined
    if (obligationRow?.id && teamMessageExists(String(obligationRow.id))) return String(obligationRow.id)
    return null
  }
  const resolveSourceMessageIdFromCeoTurn = (candidateTurnId: string): string | null => {
    const event = store.db
      .prepare(
        `SELECT ref, payload_json FROM manager_events
          WHERE project_id = ? AND turn_id = ? AND type = 'ceo_request'
          ORDER BY received_at ASC, rowid ASC LIMIT 1`
      )
      .get(projectId, candidateTurnId) as { ref?: string | null; payload_json?: string | null } | undefined
    // V1.5 §5.6：ceo_request 入队时已建义务（payload 带 obligationId）。群聊发言的团队消息
    // source_id 在 bot.send 返回后才回填，回合进行中只能经义务拿到团队消息 id。
    if (event) {
      const obligation = findObligationForCeoEvent(
        store,
        projectId,
        { ref: event.ref ?? null, payloadJson: event.payload_json ?? null },
        {}
      )
      if (obligation && teamMessageExists(obligation.sourceMessageId)) {
        return obligation.sourceMessageId
      }
    }
    const ref = event?.ref ? String(event.ref).trim() : ''
    if (ref) {
      if (teamMessageExists(ref)) return ref
      const mapped = store.db
        .prepare(
          `SELECT id FROM team_messages
            WHERE project_id = ? AND source_id = ? AND source_kind = 'message'
            ORDER BY seq ASC LIMIT 1`
        )
        .get(projectId, ref) as { id?: string } | undefined
      if (mapped?.id) return String(mapped.id)
      const projected = store.db
        .prepare(
          `SELECT id FROM team_messages
            WHERE project_id = ? AND source_id = ? AND source_kind = 'bot_message'
            ORDER BY seq ASC LIMIT 1`
        )
        .get(projectId, ref) as { id?: string } | undefined
      if (projected?.id) return String(projected.id)
    }
    return null
  }
  if (payload.sourceMessageId !== undefined) {
    const given = payload.sourceMessageId.trim()
    if (!given) {
      return {
        ok: false,
        code: 'SOURCE_MESSAGE_REQUIRED',
        reason: '缺少来源 CEO 消息：sourceMessageId 为空，且本回合没有可用的 ceo_request 来源消息'
      }
    }
    const resolvedId = findTeamMessageIdByIdOrSource(given)
    if (!resolvedId) {
      return {
        ok: false,
        code: 'SOURCE_MESSAGE_NOT_FOUND',
        reason: `来源消息不存在或不属于当前项目：${given}`
      }
    }
    return { ok: true, sourceMessageId: resolvedId }
  }
  if (turnId) {
    const fromCurrentTurn = resolveSourceMessageIdFromCeoTurn(turnId)
    if (fromCurrentTurn) return { ok: true, sourceMessageId: fromCurrentTurn }
  }
  // 已有任务在后台事件回合（如 task_failed）中接续换人：沿任务自身/义务/所属计划发起回合溯源；
  // 仍无来源消息的非轻量计划任务允许 sourceMessageId=null 完成接续，不伪造无关 CEO 义务。
  if (task) {
    if (task.sourceMessageId) {
      const fromTask = findTeamMessageIdByIdOrSource(task.sourceMessageId)
      if (fromTask) return { ok: true, sourceMessageId: fromTask }
    }
    if (task.obligationId) {
      const taskObligation = getObligationById(store, task.obligationId)
      if (
        taskObligation &&
        taskObligation.projectId === projectId &&
        teamMessageExists(taskObligation.sourceMessageId)
      ) {
        return { ok: true, sourceMessageId: taskObligation.sourceMessageId }
      }
    }
    const linkedObligation = store.db
      .prepare(
        `SELECT o.source_message_id AS id
           FROM manager_obligation_links l
           JOIN manager_request_obligations o ON o.id = l.obligation_id
          WHERE l.project_id = ? AND l.link_kind = 'task' AND l.link_ref = ?
          ORDER BY l.created_at DESC LIMIT 1`
      )
      .get(projectId, task.id) as { id?: string | null } | undefined
    if (linkedObligation?.id && teamMessageExists(String(linkedObligation.id))) {
      return { ok: true, sourceMessageId: String(linkedObligation.id) }
    }
    const planRow = store.db
      .prepare('SELECT plan_id FROM manager_plan_tasks WHERE task_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(task.id) as { plan_id?: string | null } | undefined
    if (planRow?.plan_id) {
      const ledgerRows = store.db
        .prepare(
          `SELECT turn_id, receipt_json FROM manager_action_ledger
            WHERE project_id = ? AND action_kind IN ('propose_plan', 'propose_plan_patch') AND turn_id IS NOT NULL
            ORDER BY created_at DESC LIMIT 20`
        )
        .all(projectId) as Array<{ turn_id?: string | null; receipt_json?: string | null }>
      const matchingLedger = ledgerRows.find(
        (row) => typeof row.receipt_json === 'string' && row.receipt_json.includes(String(planRow.plan_id))
      )
      const originTurnId = matchingLedger?.turn_id ? String(matchingLedger.turn_id) : null
      if (originTurnId) {
        const fromPlanTurn = resolveSourceMessageIdFromCeoTurn(originTurnId)
        if (fromPlanTurn) return { ok: true, sourceMessageId: fromPlanTurn }
      }
    }
    if (!isLightweightOriginTask(task)) {
      return { ok: true, sourceMessageId: null }
    }
  }
  return {
    ok: false,
    code: 'SOURCE_MESSAGE_REQUIRED',
    reason: '缺少来源 CEO 消息：请提供 sourceMessageId，或在本回合 ceo_request 对应的 CEO 消息上发起委派'
  }
}

function delegateRuntimeGate(
  store: AdeStore,
  projectId: string,
  member: NonNullable<ReturnType<typeof getTeamMemberRow>>,
  explicitRuntimeId?: string | null,
  sessionOnly = false
):
  | { ok: true; runtimeId: string; profile: ReturnType<typeof buildRuntimeCapabilityProfile> }
  | { ok: false; code: 'MEMBER_RUNTIME_UNAVAILABLE' | 'MEMBER_RUNTIME_NOT_VERIFIED'; reason: string; data: Record<string, unknown> } {
  const repairSuggestions = ['验证引擎', '换引擎', '换成员', '新建可用成员']
  const resolved = resolveMemberRuntimeForMember(store, { projectId, memberId: member.id })
  const runtimeId = explicitRuntimeId ?? resolved.runtimeId
  if (!runtimeId) {
    return {
      ok: false,
      code: 'MEMBER_RUNTIME_UNAVAILABLE',
      reason:
        `成员「${member.displayName}」还没有可用的推理引擎。修复建议：验证引擎、换引擎、换成员或新建可用成员后再委派`,
      data: { runtimeId: null, verdict: 'unavailable', liveTestStatus: 'not_run', repairSuggestions }
    }
  }
  const readiness = modelReadiness(store, {
    runtimeId,
    modelOverride: runtimeId === resolved.runtimeId ? resolved.modelOverride : null,
    endpointId: runtimeId === resolved.runtimeId ? resolved.endpointId : null
  })
  if (readiness.status === 'unavailable') {
    return {
      ok: false, code: 'MEMBER_RUNTIME_UNAVAILABLE',
      reason: `当前模型配置最近调用失败（${readiness.failureKind}），请重新验证或选择其他已授权配置`,
      data: { runtimeId, failureKind: readiness.failureKind, modelReadiness: readiness, repairSuggestions }
    }
  }
  const profile = buildRuntimeCapabilityProfile(store, runtimeId)
  if (profile.verdict.member === 'unavailable') {
    const why = profile.verdict.reasons.join('；') || '引擎不可用'
    return {
      ok: false,
      code: 'MEMBER_RUNTIME_UNAVAILABLE',
      reason:
        `成员「${member.displayName}」的引擎 ${runtimeId} 不可用：${why}。` +
        `修复建议：验证引擎、换引擎、换成员或新建可用成员后再委派`,
      data: {
        runtimeId,
        verdict: profile.verdict.member,
        liveTestStatus: profile.liveTest.status,
        reasons: profile.verdict.reasons,
        repairSuggestions
      }
    }
  }
  if (!sessionOnly && profile.liveTest.status !== 'passed') {
    const detail = profile.liveTest.detail ? `（${profile.liveTest.detail}）` : ''
    return {
      ok: false,
      code: 'MEMBER_RUNTIME_NOT_VERIFIED',
      reason:
        `成员「${member.displayName}」的引擎 ${runtimeId} 尚未通过有效的交付实测` +
        `（liveTest=${profile.liveTest.status}${detail}）。修复建议：验证引擎、换引擎、换成员或新建可用成员后再委派`,
      data: {
        runtimeId,
        verdict: profile.verdict.member,
        liveTestStatus: profile.liveTest.status,
        liveTestDetail: profile.liveTest.detail,
        repairSuggestions
      }
    }
  }
  return { ok: true, runtimeId, profile }
}

function assertTaskDependencySatisfiedForDispatch(store: AdeStore, task: Task): void {
  const decision = evaluateDependency(store, task)
  if (decision.satisfied) return
  const detail = decision.detail?.trim()
  if (decision.blockedReason === '等待上游任务完成' || !detail) {
    throw new Error(`任务「${task.title}」的上游任务尚未完成，不能提前派发`)
  }
  throw new Error(`任务「${task.title}」前置依赖未满足，不能提前派发：${detail}`)
}

function assertDispatchableTask(store: AdeStore, projectId: string, envelope: ManagerActionEnvelope, task: Task): void {
  assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
  if (task.status !== 'todo') {
    throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 todo 任务可以派发`)
  }
  if (!isTaskAuthorizedForManagerDispatch(store, projectId, task)) {
    throw new Error(`任务「${task.title}」不在任何已确认计划中，且没有有效执行授权，不能自动派发`)
  }
  assertTaskDependencySatisfiedForDispatch(store, task)
  if (!automaticRunAllowed(store, task)) {
    throw new Error(`任务「${task.title}」当前不满足自动执行条件：${nonAutomaticReason(task)}`)
  }
}

function isLightweightOriginTask(task: Task): boolean {
  return task.originKind === 'lightweight_delegation' || task.originKind === 'chat_promotion'
}

function assertRecoveredTaskDispatchable(store: AdeStore, projectId: string, task: Task): void {
  if (task.status !== 'todo') {
    throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 todo 任务可以派发`)
  }
  if (!isTaskAuthorizedForManagerDispatch(store, projectId, task)) {
    throw new Error(`任务「${task.title}」不在任何已确认计划中，且没有有效执行授权，不能自动派发`)
  }
  assertTaskDependencySatisfiedForDispatch(store, task)
  if (!automaticRunAllowed(store, task)) {
    throw new Error(`任务「${task.title}」当前不满足自动执行条件：${nonAutomaticReason(task)}`)
  }
}

function resolveDelegateObligation(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string,
  memberId: string,
  task: Task | null
) {
  if (task?.obligationId) {
    const existing = getObligationById(store, task.obligationId)
    if (
      existing &&
      existing.projectId === projectId &&
      existing.state !== 'satisfied' &&
      existing.state !== 'closed'
    ) {
      return existing
    }
  }
  if (task && isLightweightOriginTask(task)) {
    const { target } = ensureDeliveryFollowupObligation(store, {
      projectId,
      sourceMessageId,
      designatedMemberId: memberId,
      initialState: 'in_progress'
    })
    if (!task.obligationId) {
      store.db
        .prepare('UPDATE tasks SET obligation_id = ? WHERE id = ? AND obligation_id IS NULL')
        .run(target.id, task.id)
    }
    return target
  }
  return ensureObligationForSourceMessage(store, {
    projectId,
    sourceMessageId,
    initialState: 'in_progress'
  })
}

/**
 * delegate_member_work 的执行（规格 §5.4，全部在同事务内）：校验成员与引擎 → 校验来源消息 →
 * 任务型校验并设任务执行人 → 建成员回合 → 宿主渲染 @ 群消息 → 义务关联 → 回执。
 * 任何校验失败都不写群消息、不建成员回合、不建义务。
 */
function performDelegateMemberWork(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'delegate_member_work' }>['payload']
): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } {
  const { store, projectId } = options
  const blocked = (
    code: string,
    reason: string,
    data: Record<string, unknown> = {}
  ): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } => ({
    receipt: recordTeamActionBlockedAudit(options, envelope, 'rejected', code, reason, data),
    wakeWorkflow: false
  })

  const instruction = payload.instruction.trim()
  const expectedResult = payload.expectedResult.trim()
  if (!instruction || !expectedResult) {
    return blocked(
      'DELEGATION_PAYLOAD_INVALID',
      `委派内容不能为空：instruction 与 expectedResult 都必须填写（当前 instruction=${instruction ? '已填' : '空'}，expectedResult=${expectedResult ? '已填' : '空'}）`,
      { memberId: payload.memberId }
    )
  }

  const member = getTeamMemberRow(store, projectId, payload.memberId)
  if (!member || member.status !== 'active' || member.kind !== 'agent') {
    return blocked('DELEGATION_MEMBER_INVALID', '目标成员不存在、已停用或不属于当前项目的 Agent 成员', {
      memberId: payload.memberId
    })
  }

  const temporary = payload.temporaryRuntimeId
  if (temporary && (payload.taskId || !inquiryRuntimeAllowed(store, projectId, temporary))) {
    return blocked('INQUIRY_RUNTIME_NOT_ALLOWED', '临时引擎仅限已授权、可用的免费或订阅问询会话', { runtimeId: temporary })
  }
  const taskId = payload.taskId ?? null
  const task = taskId ? store.getTask(taskId) : null
  if (taskId && (!task || task.projectId !== projectId)) {
    throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  }
  const explicit = task && isLightweightOriginTask(task)
    ? temporary
    : (task?.execution?.runtimeId ?? temporary)
  const runtimeGate = delegateRuntimeGate(store, projectId, member, explicit, Boolean(temporary))
  if (!runtimeGate.ok) {
    const authorized = getCostAuthorization(store, projectId).allowedRuntimeIds
    const inquiryRuntimeIds = authorized.filter(id => isSessionCapableRuntime(id) &&
      inquiryRuntimeAllowed(store, projectId, id))
    return blocked(runtimeGate.code, runtimeGate.reason, {
      memberId: member.id, ...runtimeGate.data, inquiryRuntimeIds,
      requiredCapability: payload.taskId ? 'delivery' : 'session'
    })
  }

  const source = resolveDelegateSourceMessageId(store, projectId, payload, options.turnId, task)
  if (!source.ok) {
    return blocked(source.code, source.reason, { memberId: member.id })
  }

  // PEU V0.2 方案 A：单交付物轻量正式任务草案（与 taskId / retry / independentInquiry / temporaryRuntimeId 互斥）。
  if (payload.taskDraft) {
    if (taskId || payload.retryOfTurnId || payload.independentInquiry || temporary) {
      return blocked(
        'DELEGATION_PAYLOAD_INVALID',
        'taskDraft 不能与 taskId / retryOfTurnId / independentInquiry / temporaryRuntimeId 同时使用'
      )
    }
    if (!source.sourceMessageId) {
      return blocked(
        'SOURCE_MESSAGE_REQUIRED',
        '缺少来源 CEO 消息：创建轻量任务草案必须绑定来源 CEO 消息'
      )
    }
    const draftSourceMessageId = source.sourceMessageId
    if (!isProjectMessageReadable(store, projectId, draftSourceMessageId)) {
      return blocked('DELEGATION_AUDIENCE_RESTRICTED', '受限或私密消息首期禁止创建公开正式任务')
    }
    const activeExisting = store.db
      .prepare(
        `SELECT id, title, status FROM tasks
          WHERE project_id = ?
            AND source_message_id = ?
            AND origin_kind IN ('lightweight_delegation', 'chat_promotion')
            AND status <> 'cancelled'
          LIMIT 1`
      )
      .get(projectId, draftSourceMessageId) as { id?: string; title?: string; status?: string } | undefined
    if (activeExisting?.id) {
      return blocked(
        'LIGHTWEIGHT_TASK_ALREADY_EXISTS',
        `该消息已存在活跃正式任务「${activeExisting.title}」（${activeExisting.id}，${activeExisting.status}），请改用 taskId 关联或升级为计划`,
        { existingTaskId: String(activeExisting.id) }
      )
    }

    const draft = payload.taskDraft
    const latestPolicy = getManagerSettings(store, projectId).policy
    const usage = readManagerActionUsage(store, projectId)
    const costAllowed = isLightweightRuntimeCostAllowed(store, projectId, runtimeGate.runtimeId)
    const autoEligible =
      options.policy.autoCreateLightweightTasks === true &&
      latestPolicy.autoCreateLightweightTasks === true &&
      options.policy.autoDispatchApprovedTasks === true &&
      latestPolicy.autoDispatchApprovedTasks === true &&
      usage.additionalTasksUsed < Math.min(options.policy.maxAdditionalTasks, latestPolicy.maxAdditionalTasks) &&
      costAllowed

    const baseExecution = genericDocumentExecution([], draft.acceptanceCriteria)
    const execution = {
      ...baseExecution,
      expectedOutputs: draft.expectedOutputs.map((out) => ({
        key: out.key,
        kind: out.kind,
        label: out.label ?? draft.deliverable,
        required: out.required !== false,
        acceptanceCriteria: draft.acceptanceCriteria
      }))
    }
    const roleForTask = (
      ['coordinator', 'research', 'creative', 'compliance', 'growth_analyst', 'channel_tiktok', 'channel_youtube', 'channel_x', 'channel_xiaohongshu', 'channel_discourse'].includes(member.role)
        ? member.role
        : 'creative'
    ) as Task['agentRole']

    const { target: obligation } = ensureDeliveryFollowupObligation(store, {
      projectId,
      sourceMessageId: source.sourceMessageId,
      designatedMemberId: member.id,
      initialState: autoEligible ? 'in_progress' : 'waiting_ceo'
    })

    const createdTask = store.createTask({
      projectId,
      title: draft.title,
      description: draft.description ?? instruction,
      deliverable: draft.deliverable,
      acceptanceCriteria: draft.acceptanceCriteria,
      taskType: draft.taskType ?? 'content',
      priority: draft.priority ?? 'P1',
      agentRole: roleForTask,
      assignee: member.displayName,
      assigneeMemberId: member.id,
      execution,
      skuId: draft.skuId ?? null,
      accountTrackId: draft.accountTrackId ?? null,
      objectiveId: draft.objectiveId ?? null,
      blockedReason: autoEligible ? null : '待 CEO 确认任务执行授权',
      originKind: 'lightweight_delegation',
      sourceMessageId: source.sourceMessageId,
      obligationId: obligation.id
    })

    const proposalHash = taskProposalDigest(createdTask)
    const expectedVersion = managerTaskStateVersion(createdTask)

    addObligationLink(store, {
      projectId,
      obligationId: obligation.id,
      linkKind: 'task',
      linkRef: createdTask.id
    })

    if (!autoEligible) {
      const pendingAuth = createPendingTaskExecutionAuthorization(store, {
        projectId,
        taskId: createdTask.id,
        proposalHash,
        expectedVersion,
        requestId: envelope.actionId,
        reason: '待 CEO 确认轻量正式任务执行授权',
        payloadJson: JSON.stringify({
          memberId: member.id,
          sourceMessageId: source.sourceMessageId,
          instruction,
          expectedResult,
          obligationId: obligation.id,
          managerActionId: envelope.actionId,
          replyToConversation: payload.replyToConversation !== false
        })
      })
      const card = createManagerDecisionCard({
        store,
        projectId,
        taskId: createdTask.id,
        obligationId: obligation.id,
        decisionKind: 'request_approval',
        subject: `确认创建正式任务：${createdTask.title}`,
        detail: `执行成员：${member.displayName}\n交付物：${draft.deliverable}\n验收标准：${draft.acceptanceCriteria.join('；')}\n预期结果：${expectedResult}`,
        reason: costAllowed
          ? '项目当前未开启低风险轻量任务自动建单，需要 CEO 确认后才能启动执行。'
          : '目标执行引擎当前未获项目费用授权，请确认预算后重试或改为仅回复。',
        managerActionId: envelope.actionId,
        options: [
          {
            key: 'confirm_task',
            label: '确认并开始执行',
            detail: '复验成员、引擎、能力与费用后，正式授权并派发该任务。',
            recommended: true,
            proposal: {
              kind: 'confirm_lightweight_task',
              taskId: createdTask.id,
              authorizationId: pendingAuth.id,
              proposalHash,
              expectedVersion
            }
          },
          {
            key: 'reply_only',
            label: '仅在群聊回复',
            detail: '取消该正式任务提案，改为仅在群聊中进行问答。',
            proposal: {
              kind: 'reject_lightweight_task',
              taskId: createdTask.id,
              authorizationId: pendingAuth.id,
              mode: 'reply_only'
            }
          },
          {
            key: 'cancel_task',
            label: '暂不处理',
            detail: '取消并关闭该正式任务提案。',
            proposal: {
              kind: 'reject_lightweight_task',
              taskId: createdTask.id,
              authorizationId: pendingAuth.id,
              mode: 'cancel'
            }
          }
        ]
      })
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已创建待确认正式任务「${createdTask.title}」（${createdTask.id}），确认卡 ${card.approval.id} 等待 CEO 裁决后才会启动执行`,
          data: {
            taskId: createdTask.id,
            authorizationId: pendingAuth.id,
            approvalId: card.approval.id,
            obligationId: obligation.id,
            pendingConfirmation: true
          }
        },
        wakeWorkflow: false
      }
    }

    const auth = createAuthorizedTaskExecutionAuthorization(store, {
      projectId,
      taskId: createdTask.id,
      proposalHash,
      expectedVersion,
      grantedBy: 'manager_policy',
      requestId: envelope.actionId,
      reason: '试点项目开启 autoCreateLightweightTasks 且通过门禁校验',
      payloadJson: JSON.stringify({
        memberId: member.id,
        sourceMessageId: source.sourceMessageId,
        instruction,
        expectedResult,
        obligationId: obligation.id
      })
    })
    const team = ensureDefaultTeam(store, projectId)
    const replyToConversation = payload.replyToConversation !== false
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId: member.id,
      managerActionId: envelope.actionId,
      kind: 'task',
      taskId: createdTask.id,
      title: createdTask.title,
      instructionText: instruction,
      sourceMessageId: source.sourceMessageId,
      expectedResult,
      replyToConversation,
      obligationId: obligation.id,
      delegationMessageId: null
    })
    const message = recordManagerDelegationMessage(store, {
      projectId,
      managerMemberId: team.manager.id,
      targetMemberId: member.id,
      sourceId: `member_work_turn:${turn.id}`,
      instruction,
      expectedResult,
      replyToId: source.sourceMessageId,
      taskId: createdTask.id
    })
    setMemberWorkTurnDelegationMessage(store, turn.id, message.id)
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'delegation_message', linkRef: message.id })
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'member_turn', linkRef: turn.id })
    markObligationInProgress(store, obligation.id)

    return {
      receipt: {
        actionId: envelope.actionId,
        status: 'applied',
        reason: `已创建并委派轻量正式任务「${createdTask.title}」（${createdTask.id}，回合 ${turn.id}，群消息 ${message.id}）`,
        data: {
          taskId: createdTask.id,
          authorizationId: auth.id,
          turnId: turn.id,
          messageId: message.id,
          obligationId: obligation.id,
          memberId: member.id,
          pendingConfirmation: false
        }
      },
      wakeWorkflow: true
    }
  }

  if (payload.independentInquiry && (taskId || payload.retryOfTurnId)) {
    return blocked('INVALID_INQUIRY_RETRY', '独立问询不能同时接手失败回合或委派任务')
  }
  const retryCandidates = taskId || !source.sourceMessageId ? [] : unresolvedInquiryIds(store, projectId, source.sourceMessageId)
  if (!payload.retryOfTurnId && !payload.independentInquiry && retryCandidates.length) {
    return blocked('INQUIRY_RETRY_REQUIRED', '请指定接手的 retryOfTurnId。另开独立问询需显式设置 independentInquiry=true，原失败仍需跟进。',
      { sourceMessageId: source.sourceMessageId, retryCandidates })
  }
  if (payload.retryOfTurnId && !retryCandidates.includes(payload.retryOfTurnId)) {
    return blocked('INVALID_INQUIRY_RETRY', '只能接手同一请求下尚未被接手的失败问询', { retryOfTurnId: payload.retryOfTurnId })
  }
  if (task && taskId) {
    // 委派已有负责人的任务也属于改派，执行时同时核对回合授权与最新项目策略。
    if (task.assigneeMemberId && task.assigneeMemberId !== member.id &&
      (!options.policy.autoReassignTasks || !getManagerSettings(store, projectId).policy.autoReassignTasks)) {
      return {
        receipt: recordTeamActionBlockedAudit(options, envelope, 'approval_required',
          'TEAM_REASSIGN_NOT_AUTHORIZED', '未授权 Manager 改派任务（autoReassignTasks 关闭），请由 CEO 手动改派',
          { taskId, memberId: member.id }),
        wakeWorkflow: false
      }
    }
    if (task.status === 'failed') {
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      if (task.taskType === 'publish') {
        throw new Error('发布任务必须走发布门禁，Manager 不得自动重试或改派发布任务')
      }
      assertTaskControlCommonPrecheck(store, projectId, task.id, '接续委派')
      const limit = Math.min(options.policy.maxRecoveryAttempts, getManagerSettings(store, projectId).policy.maxRecoveryAttempts)
      if (readManagerActionUsage(store, projectId).recoveryAttemptsUsed >= limit) {
        return blocked('TASK_RECOVERY_LIMIT', '自动恢复次数已用尽，请由 CEO 处理', { taskId })
      }
      if (
        (!task.assigneeMemberId || task.assigneeMemberId === member.id) &&
        (!options.policy.autoRecoverFailedTasks || !getManagerSettings(store, projectId).policy.autoRecoverFailedTasks)
      ) {
        return {
          receipt: recordTeamActionBlockedAudit(
            options,
            envelope,
            'approval_required',
            'TASK_RETRY_NOT_AUTHORIZED',
            '未授权 Manager 自动恢复失败任务（autoRecoverFailedTasks 关闭），请由 CEO 处理',
            { taskId, memberId: member.id }
          ),
          wakeWorkflow: false
        }
      }
    } else {
      assertDispatchableTask(store, projectId, envelope, { ...task, assigneeMemberId: member.id })
    }
  }

  // ---- 以下开始写库（在同一事务内，任何一步失败整体回滚）----
  const team = ensureDefaultTeam(store, projectId)
  let activeTask = task
  if (activeTask && taskId && activeTask.status === 'failed') {
    activeTask = store.transitionTask({
      taskId: activeTask.id,
      toStatus: 'todo',
      actor: 'manager',
      reason: `Manager 委派「${member.displayName}」接续失败任务：${envelope.reason}`
    })
    options.resetTaskFailures?.(activeTask.id)
    assertRecoveredTaskDispatchable(store, projectId, { ...activeTask, assigneeMemberId: member.id })
  }
  const obligation = source.sourceMessageId
    ? resolveDelegateObligation(
        store,
        projectId,
        source.sourceMessageId,
        member.id,
        activeTask
      )
    : null
  if (activeTask && taskId) {
    // 执行器按 tasks.assignee_member_id 解析成员（resolveTaskAgentMember）；已归属该成员时不重复写归属
    if (activeTask.assigneeMemberId && activeTask.assigneeMemberId !== member.id) {
      registerTaskReassignment(store, projectId, envelope, {
        taskId, toMemberId: member.id, reason: envelope.reason
      })
    } else if (!activeTask.assigneeMemberId) {
      assignTeamMemberTask(store, { projectId, taskId, memberId: member.id, actor: 'manager' })
    }
  }
  const replyToConversation = payload.replyToConversation !== false
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId: member.id,
    managerActionId: envelope.actionId,
    kind: taskId ? 'task' : 'inquiry',
    taskId,
    title: task ? task.title : delegationTitleFromInstruction(instruction),
    instructionText: instruction,
    sourceMessageId: source.sourceMessageId,
    expectedResult,
    replyToConversation,
    obligationId: obligation?.id ?? null,
    delegationMessageId: null
  })
  const message = recordManagerDelegationMessage(store, {
    projectId,
    managerMemberId: team.manager.id,
    targetMemberId: member.id,
    sourceId: `member_work_turn:${turn.id}`,
    instruction,
    expectedResult,
    replyToId: source.sourceMessageId,
    taskId
  })
  setMemberWorkTurnDelegationMessage(store, turn.id, message.id)
  if (obligation) {
    addObligationLink(store, {
      projectId,
      obligationId: obligation.id,
      linkKind: 'delegation_message',
      linkRef: message.id
    })
    addObligationLink(store, {
      projectId,
      obligationId: obligation.id,
      linkKind: 'member_turn',
      linkRef: turn.id
    })
    if (taskId) {
      addObligationLink(store, {
        projectId,
        obligationId: obligation.id,
        linkKind: 'task',
        linkRef: taskId
      })
    }
    markObligationInProgress(store, obligation.id)
  }

  const engine = {
    runtimeId: runtimeGate.runtimeId,
    ...(temporary ? { temporary: true } : {}),
    verdict: runtimeGate.profile.verdict.member,
    liveTestStatus: runtimeGate.profile.liveTest.status
  }
  const reason = task
    ? `已委派「${member.displayName}」执行任务「${task.title}」（回合 ${turn.id}，群消息 ${message.id}），启动顺序由调度器决定`
    : `已向「${member.displayName}」发出问询委派 ${turn.id}（群消息 ${message.id}）。问询不能改执行状态、发布或花费。`
  return {
    receipt: {
      actionId: envelope.actionId,
      status: 'applied',
      reason,
      data: {
        turnId: turn.id,
        messageId: message.id,
        taskId,
        recoveredFailedTask: task?.status === 'failed',
        obligationId: obligation?.id ?? null,
        memberId: member.id,
        engine
      }
    },
    wakeWorkflow: task !== null
  }
}

// ==================== V1.5 任务级运行控制：改派与取消 ====================

/** cancel_task 登记时可取消的状态（规格 §2.3）：review 先验收或退回，done / cancelled 无可取消 */
const TASK_CANCEL_REGISTRATION_STATUSES: readonly TaskStatus[] = ['todo', 'running', 'failed', 'needs_you']

/** 改派 / 取消共用的门禁预检：停止阻断、Manager 暂停与工作流任务（规格 §2.2 / §2.3，零变更拒绝） */
function assertTaskControlCommonPrecheck(
  store: AdeStore,
  projectId: string,
  taskId: string,
  actionLabel: string
): Task {
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) {
    throw new Error(`任务不存在或不属于当前项目：${taskId}`)
  }
  const stopBlock = getTaskUnresolvedStopBlockReason(store, task)
  if (stopBlock) {
    throw new Error(
      `任务存在未核实的停止结果（${stopBlock}），${actionLabel}被阻断；请先人工核实执行已停止并完成对账`
    )
  }
  if (isTaskExecutionPaused(store, task)) {
    throw new Error(
      `任务处于 Manager 暂停中，不能${actionLabel}；请先用 continue_member_work 继续该工作或由 CEO 处理，不得绕过既有暂停语义`
    )
  }
  if (declaresWorkflowExecution(store, task)) {
    throw new Error(
      `任务「${task.title}」由工作流执行，不能由 Manager ${actionLabel}；请在任务卡上手动处理`
    )
  }
  return task
}

function assertTaskReassignPrecheck(
  store: AdeStore,
  projectId: string,
  taskId: string,
  toMemberId: string
): { task: Task; toMemberName: string } {
  const task = assertTaskControlCommonPrecheck(store, projectId, taskId, '改派')
  if (task.status !== 'todo' && task.status !== 'running') {
    const guidance =
      task.status === 'review'
        ? '待验收任务请先验收或退回后再改派'
        : task.status === 'failed'
          ? '失败任务请先恢复或人工处理后再改派'
          : task.status === 'needs_you'
            ? '任务等待你处理，请先处理（对账、恢复或取消）后再改派'
            : `任务已是 ${task.status}，不能改派`
    throw new Error(`任务「${task.title}」当前为 ${task.status}，不能改派：${guidance}`)
  }
  const member = getTeamMemberRow(store, projectId, toMemberId)
  if (!member || member.kind !== 'agent' || member.status !== 'active') {
    throw new Error(`目标成员不存在、已停用或不是本项目的 Agent 成员：${toMemberId}`)
  }
  if (task.assigneeMemberId === toMemberId) {
    throw new Error(`任务「${task.title}」已归属成员「${member.displayName}」，不能改派给同一成员`)
  }
  return { task, toMemberName: member.displayName }
}

function assertTaskCancelPrecheck(store: AdeStore, projectId: string, taskId: string): Task {
  const task = assertTaskControlCommonPrecheck(store, projectId, taskId, '取消')
  if (task.status === 'review') {
    throw new Error(`任务「${task.title}」待验收，请先验收或退回后再取消`)
  }
  if (!TASK_CANCEL_REGISTRATION_STATUSES.includes(task.status)) {
    throw new Error(`任务「${task.title}」当前为 ${task.status}，不能取消`)
  }
  return task
}

/** 依赖目标任务且自身未到终态的下游任务：取消后它们不会自动执行（规格 §2.3 回执要点） */
function listOpenDependentTaskIds(store: AdeStore, projectId: string, taskId: string): string[] {
  return store
    .listTasks(projectId)
    .filter(
      (candidate) =>
        candidate.id !== taskId &&
        candidate.status !== 'done' &&
        candidate.status !== 'cancelled' &&
        resolveTaskDependencies(store, candidate).some((dependency) => dependency.upstreamTaskId === taskId)
    )
    .map((candidate) => candidate.id)
}

/** 仍处于 reserved 状态的费用预占笔数：取消任务不释放它们，留给 CEO 对账（规格 §2.3） */
function reservedReservationCount(store: AdeStore, projectId: string, taskId: string): number {
  return listProductionReservations(store, projectId, { taskId, status: 'reserved' }).length
}

/** 取消移除的门禁标记：必需质检（本任务是 required 的质检任务）或发布类（规格 §2.3 / §2.6 第 5 条） */
function removedGateOf(task: Task): 'required_review' | 'publish' | null {
  if (task.taskType === 'publish') return 'publish'
  if (task.reviewTarget?.required === true) return 'required_review'
  return null
}

function gateRemovedNotice(removedGate: 'required_review' | 'publish' | null): string {
  if (removedGate === 'required_review') return '该任务是必需质检任务，取消后对应门禁不再存在'
  if (removedGate === 'publish') return '该任务是发布类任务，取消后对应门禁不再存在'
  return ''
}

function registerTaskReassignment(
  store: AdeStore,
  projectId: string,
  envelope: ManagerActionEnvelope,
  payload: ReassignTaskPayload
) {
  const precheck = assertTaskReassignPrecheck(store, projectId, payload.taskId, payload.toMemberId)

  // ---- 事务一：登记改派（先交接快照，再换归属，再收口旧回合，最后审计）----
  return withTransaction(store, () => {
    const fromMemberId = precheck.task.assigneeMemberId ?? null
    // 1) 交接快照先于归属变更：快照才是「交接时点」的事实
    recordTaskHandoff(store, {
      projectId,
      taskId: precheck.task.id,
      eventId: `manager-reassign:${envelope.actionId}`
    })
    // 2) 换归属：assignee / grants 与审计都由它完成，归属只经 assignTeamMemberTask
    assignTeamMemberTask(store, {
      projectId,
      taskId: precheck.task.id,
      memberId: payload.toMemberId,
      actor: 'manager'
    })
    // 3) 收口旧回合：assignedTaskPromptSuffix 取第一条未结束回合，不收口的话新成员的提示词会被拼上旧回合的指令。
    //    简报：hostNote 记改派去向，管家的 handoffNote 原文进 managerNote（规格 §2.3 改派行）。
    for (const turn of listOpenMemberWorkTurnsForTask(store, precheck.task.id)) {
      finishMemberWorkTurn(store, turn.id, {
        status: 'cancelled',
        resultSummary: `任务已改派给 ${precheck.toMemberName}：${payload.reason}`,
        hostNote: `任务已改派给「${precheck.toMemberName}」：${payload.reason}`,
        managerNote: payload.handoffNote ?? null
      })
    }
    store.recordAudit({
      projectId,
      taskId: precheck.task.id,
      actor: 'manager',
      action: 'manager.task_reassigned',
      eventType: 'manager_action',
      decision: 'allowed',
      reason: `Manager 改派任务「${precheck.task.title}」给「${precheck.toMemberName}」：${envelope.reason}`,
      metadataJson: JSON.stringify({
        actionId: envelope.actionId,
        fromMemberId,
        toMemberId: payload.toMemberId,
        statusAtRegistration: precheck.task.status
      })
    })
    const fromName = fromMemberId ? (getTeamMemberRow(store, projectId, fromMemberId)?.displayName ?? null) : null
    const fromClause = fromName ? `由「${fromName}」` : ''
    recordTeamSystemEvent(store, {
      projectId,
      taskId: precheck.task.id,
      sourceKind: 'task_reassigned',
      sourceId: `manager_reassign:${envelope.actionId}`,
      revision: 1,
      body: `项目管家将任务「${precheck.task.title}」${fromClause}改派给「${precheck.toMemberName}」接手：${payload.reason}`
    })
    return { fromMemberId, toMemberName: precheck.toMemberName, statusAtRegistration: precheck.task.status }
  })
}

/**
 * reassign_task 的执行（规格 §2.2）：顺序固定为「事务一登记改派（交接快照 → 换归属 → 收口旧回合
 * → 审计）→ 需要时 stopTaskWorkAndWait → 重新读取后写回执」。
 * 为什么先登记、后停：执行器在停止确认后把任务退回 todo；先停后登记的话，从「退回待办」到
 * 「改派落库」之间执行循环可能已按旧归属重新派发。先登记就没有这个窗口：旧运行终止前任务仍是
 * running，不会被重新派发（单任务单运行）；终止后的第一次派发就是新成员——执行者每次派发都按
 * assigneeMemberId 现场解析。
 */
async function performTaskReassign(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: ReassignTaskPayload,
  ports: MemberExecutionPorts
): Promise<{ receipt: ManagerActionReceipt; wakeWorkflow: boolean }> {
  const { store, projectId } = options
  const registration = registerTaskReassignment(store, projectId, envelope, payload)

  // ---- 2. 登记时任务是 running → 停旧运行并等收尾；待办任务跳过 ----
  let stop: TaskStopSettlement = 'no_active_run'
  let stopRunId: string | null = null
  if (registration.statusAtRegistration === 'running') {
    const settled = await stopTaskWorkAndWait(store, payload.taskId, ports)
    stop = settled.settlement
    stopRunId = settled.runId
    if (stop === 'unconfirmed' || stop === 'timeout') {
      store.recordAudit({
        projectId,
        taskId: payload.taskId,
        actor: 'manager',
        action: 'manager.reassign_stop_unconfirmed',
        eventType: 'manager_action',
        decision: 'blocked',
        reason: '改派已登记，但原执行的停止结果在时限内未确认；任务进入需要你处理，请先对账',
        metadataJson: JSON.stringify({
          actionId: envelope.actionId,
          fromMemberId: registration.fromMemberId,
          toMemberId: payload.toMemberId,
          settlement: stop,
          runId: stopRunId
        })
      })
    }
  }

  // ---- 3. 等待之后重新读取任务与归属，再写回执。回执只能说重新读到的事实 ----
  const latestTask = store.getTask(payload.taskId)
  const taskStatus = latestTask?.status ?? 'unknown'
  const fromMemberId = registration.fromMemberId
  const data = {
    kind: 'task_reassign' as const,
    taskId: payload.taskId,
    fromMemberId,
    toMemberId: payload.toMemberId,
    stop,
    taskStatus,
    runId: stopRunId
  }
  const reassignedTo = registration.toMemberName
  let reason: string
  let warning: string | null = null
  switch (stop) {
    case 'no_active_run':
      reason = `已改派给「${reassignedTo}」；任务在待办，需要立即开始时调用 dispatch_task`
      break
    case 'stopped':
      reason = `已改派给「${reassignedTo}」；原执行已停止，任务回到待办，将由新成员执行`
      break
    case 'unconfirmed':
      reason = `归属已改为「${reassignedTo}」；但原执行停止未确认，任务进入「需要你处理」，请 CEO 对账后再继续`
      warning = reason
      break
    case 'timeout':
      reason = `归属已改为「${reassignedTo}」；原执行的停止请求已发出，结果尚未确认`
      warning = reason
      break
    case 'task_changed':
      reason = `归属已改为「${reassignedTo}」；等待期间任务变为 ${taskStatus}，未做其它处理`
      warning = reason
      break
  }
  return {
    receipt: {
      actionId: envelope.actionId,
      status: 'applied',
      reason: warning ? `${reason}（需要关注）` : reason,
      data
    },
    // 改派登记后任务可能回到 todo：唤醒调度器让新成员接手（unconfirmed 时任务在 needs_you，唤醒无害）
    wakeWorkflow: true
  }
}

/**
 * cancel_task 的执行（规格 §2.3）：先停运行，停止确认后才 transitionTask(cancelled)；
 * 停止未确认或超时不取消，任务留在需要你处理等对账。取消的收口（工作流 teardown、
 * 发布审批失效、工单复查、成员回合收口）全部由 transitionTask 完成，这里不另写。
 */
async function performTaskCancel(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: CancelTaskPayload,
  ports: MemberExecutionPorts
): Promise<{ receipt: ManagerActionReceipt; wakeWorkflow: boolean }> {
  const { store, projectId } = options
  const registeredTask = assertTaskCancelPrecheck(store, projectId, payload.taskId)
  const removedGate = removedGateOf(registeredTask)
  const dependentTaskIds = listOpenDependentTaskIds(store, projectId, registeredTask.id)
  const reservedCount = reservedReservationCount(store, projectId, registeredTask.id)
  const data = {
    kind: 'task_cancel' as const,
    taskId: payload.taskId,
    stop: 'no_active_run' as TaskStopSettlement,
    removedGate,
    dependentTaskIds,
    reservedReservationCount: reservedCount
  }

  // ---- 1. 登记时任务是 running（或有进行中运行）→ 先停并等收尾 ----
  if (registeredTask.status === 'running' || activeRunOfTask(store, registeredTask.id)) {
    const settled = await stopTaskWorkAndWait(store, payload.taskId, ports)
    data.stop = settled.settlement
    if (settled.settlement === 'unconfirmed' || settled.settlement === 'timeout') {
      // 停止未确认：不取消，不改 stop_blocked_reason，不释放租约与预占
      store.recordAudit({
        projectId,
        taskId: payload.taskId,
        actor: 'manager',
        action: 'manager.cancel_stop_unconfirmed',
        eventType: 'manager_action',
        decision: 'blocked',
        reason: '取消已请求，但停止结果在时限内未确认；任务未取消，保留待对账',
        metadataJson: JSON.stringify({
          actionId: envelope.actionId,
          settlement: settled.settlement,
          runId: settled.runId
        })
      })
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'rejected',
          reason:
            settled.settlement === 'unconfirmed'
              ? '停止未确认，未取消；任务进入「需要你处理」，请 CEO 对账后再处理'
              : '停止请求已发出但结果尚未确认，未取消；请稍后核对任务状态或人工处理',
          data: { ...data, cancelled: false }
        },
        wakeWorkflow: false
      }
    }
    if (settled.settlement === 'task_changed') {
      // 等待期间世界变了：按重读的事实回执，不做任何变更
      const latest = store.getTask(payload.taskId)
      const latestStatus = latest?.status ?? 'unknown'
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'rejected',
          reason:
            latestStatus === 'cancelled'
              ? '任务已在停止等待期间被取消（非本动作），未重复流转'
              : `等待期间任务变为 ${latestStatus}，未取消，未做任何变更`,
          data: { ...data, taskStatus: latestStatus, cancelled: false }
        },
        wakeWorkflow: false
      }
    }
  }

  // ---- 2. 事务：重新读取任务，仍是可取消的状态才流转；取消收口全部由 transitionTask 完成 ----
  const outcome = withTransaction(store, () => {
    const current = store.getTask(payload.taskId)
    if (!current || current.projectId !== projectId) {
      return { cancelled: false, status: 'unknown' as const, note: '任务不存在或不属于当前项目' }
    }
    if (!TASK_CANCEL_REGISTRATION_STATUSES.includes(current.status)) {
      return {
        cancelled: false,
        status: current.status,
        note: `重新读取后任务为 ${current.status}，未由本动作取消`
      }
    }
    const gate = removedGateOf(current)
    const cancelled = store.transitionTask({
      taskId: current.id,
      toStatus: 'cancelled',
      actor: 'manager',
      reason: `Manager 取消任务：${payload.reason}`
    })
    store.recordAudit({
      projectId,
      taskId: current.id,
      actor: 'manager',
      action: 'manager.task_cancelled',
      eventType: 'manager_action',
      decision: 'allowed',
      reason: `Manager 取消任务「${current.title}」：${envelope.reason}`,
      metadataJson: JSON.stringify({
        actionId: envelope.actionId,
        removedGate: gate,
        dependentTaskIds,
        reservedReservationCount: reservedCount,
        previousStatus: current.status
      })
    })
    return { cancelled: true, status: cancelled.status, note: '' }
  })

  if (!outcome.cancelled) {
    return {
      receipt: {
        actionId: envelope.actionId,
        status: 'rejected',
        reason: outcome.note,
        data: { ...data, taskStatus: outcome.status, cancelled: false }
      },
      wakeWorkflow: false
    }
  }

  const gateNotice = gateRemovedNotice(removedGate)
  const dependentsNotice =
    dependentTaskIds.length > 0
      ? `依赖它的 ${dependentTaskIds.length} 个任务（${dependentTaskIds.join('、')}）不会自动执行，需要时请重新规划`
      : ''
  const reservedNotice =
    reservedCount > 0 ? `该任务有 ${reservedCount} 笔费用预占待对账，取消不会释放它们` : ''
  const reason = ['任务已取消', gateNotice, dependentsNotice, reservedNotice].filter(Boolean).join('；')
  return {
    receipt: {
      actionId: envelope.actionId,
      status: 'applied',
      reason,
      data: { ...data, taskStatus: 'cancelled', cancelled: true }
    },
    wakeWorkflow: false
  }
}

/**
 * 在调用方事务内执行一条已通过宿主校验/授权且版本匹配的管理动作。
 * 返回动作回执与是否需要在该事务提交后唤醒执行循环。
 */
function performManagerAction(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  authorizeForWrite: (envelope: ManagerActionEnvelope) => void
): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } {
  const { store, projectId } = options
  const action = envelope.action
  const applied = (reason: string, wakeWorkflow = false): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } => ({
    receipt: { actionId: envelope.actionId, status: 'applied', reason },
    wakeWorkflow
  })

  switch (action.kind) {
    case 'propose_plan': {
      const preview = buildPlanPreviewFromManagerProposal({
        store,
        projectId,
        proposal: action.payload,
        prompt: options.text,
        ...(options.skills ? { skills: options.skills } : {})
      })
      // 开关在执行事务内重新读取（与组队动作的 settings 读取同一口径）；
      // 带新周期目标的计划绝不自动确认：confirmPlan 会在同一事务里创建目标与 KR，定目标留给 CEO。
      const autoConfirmEnabled = getManagerSettings(store, projectId).policy.autoConfirmPlan === true
      const preFlight = computePreFlightIssues(store, preview)
      const postPlanCard = (withConfirmAction: boolean) =>
        appendBotMessage(store, {
          projectId,
          kind: 'plan',
          text: preview.summary,
          plan: preview,
          preFlight,
          actions: withConfirmAction ? [confirmPlanAction()] : []
        })
      const planProposedData = (
        extra: Record<string, unknown>
      ): Record<string, unknown> => ({
        kind: 'plan_proposed',
        previewToken: preview.previewToken,
        ...extra
      })

      // 开关关闭：消息、令牌、回执文案与改动前逐字一致（规格 §2.7.3）
      if (!autoConfirmEnabled) {
        const message = postPlanCard(true)
        store.setBotPendingPlanToken(projectId, preview.previewToken)
        return {
          receipt: {
            actionId: envelope.actionId,
            status: 'applied',
            reason: `已生成计划预览 ${preview.previewToken}（消息 ${message.id}），创建时等待 CEO 确认，当前状态请查看计划卡片`,
            data: planProposedData({ messageId: message.id, autoConfirmed: false, blockedBy: 'switch_off' })
          },
          wakeWorkflow: false
        }
      }

      // 带目标提案：仍走卡片等 CEO 确认
      if (preview.objectiveProposal) {
        const message = postPlanCard(true)
        store.setBotPendingPlanToken(projectId, preview.previewToken)
        return {
          receipt: {
            actionId: envelope.actionId,
            status: 'applied',
            reason: `已生成计划预览 ${preview.previewToken}（消息 ${message.id}）；计划包含新的周期目标，需要 CEO 确认后才会创建目标、关键结果与任务`,
            data: planProposedData({ messageId: message.id, autoConfirmed: false, blockedBy: 'objective_proposal' })
          },
          wakeWorkflow: false
        }
      }

      // 自动确认：先做确认尝试，后发消息（卡片带不带按钮取决于真实结果）。
      // confirmPlan 自己开嵌套保存点，抛错只回滚确认，预览保持待确认。
      let confirmed: ConfirmPlanResult | null = null
      let confirmError: unknown = null
      try {
        confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId, actor: 'manager' })
      } catch (err) {
        confirmError = err
      }

      if (confirmed) {
        // 本次提案已把同项目更早的待确认预览全部替代，项目里不再有待确认计划
        store.setBotPendingPlanToken(projectId, null)
        const message = postPlanCard(false)
        const createdCount = confirmed.createdTasks.length
        const skippedCount = confirmed.skipped.length
        if (createdCount === 0) {
          return {
            receipt: {
              actionId: envelope.actionId,
              status: 'applied',
              reason: `计划已自动确认，但没有创建任务：${skippedCount} 项被跳过，未派工。可在计划卡片上查看跳过原因`,
              data: planProposedData({
                messageId: message.id,
                autoConfirmed: true,
                outcome: confirmed.outcome,
                createdTaskCount: 0,
                skippedCount
              })
            },
            wakeWorkflow: false
          }
        }
        const adjusted = confirmed.warnings.length > 0
        const reason =
          `计划已自动确认并开始执行：预览 ${preview.previewToken}（消息 ${message.id}），创建 ${createdCount} 个任务` +
          (skippedCount > 0 ? `，跳过 ${skippedCount} 项` : '') +
          (adjusted ? '；确认时按当前状态做了调整，见计划卡片' : '') +
          '。CEO 可随时查看计划或在任务卡上取消'
        return {
          receipt: {
            actionId: envelope.actionId,
            status: 'applied',
            reason,
            data: planProposedData({
              messageId: message.id,
              autoConfirmed: true,
              outcome: confirmed.outcome,
              createdTaskCount: createdCount,
              skippedCount
            })
          },
          // 与 dispatch_task 同一机制：合并唤醒，没有同步的调度回执
          wakeWorkflow: true
        }
      }

      // 自动确认被拒：回退到今天的卡片流程，失败尝试与卡片路径同一个函数
      const errMsg = confirmError instanceof Error ? confirmError.message : String(confirmError)
      const issues = planConfirmIssuesFromError(confirmError, errMsg)
      recordFailedConfirmAttempt(store, preview.previewToken, issues)
      const message = postPlanCard(true)
      store.setBotPendingPlanToken(projectId, preview.previewToken)
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason:
            `计划未能自动确认（${issues.length > 0 ? formatPlanIssues(issues, issues.length) : errMsg}）：没有创建任务，也没有派工。` +
            `计划卡片（消息 ${message.id}）等待 CEO 处理；可修正后重新提交计划`,
          data: planProposedData({
            messageId: message.id,
            autoConfirmed: false,
            blockedBy: 'confirm_rejected',
            issueCodes: issues.map((issue) => issue.code)
          })
        },
        wakeWorkflow: false
      }
    }

    case 'propose_plan_patch': {
      let result
      try {
        result = applyPlanPatch(store, projectId, action.payload, {
          ...(options.skills ? { skills: options.skills } : {}),
          ...(options.afterPlanPatchGraphValidation
            ? { afterGraphValidation: options.afterPlanPatchGraphValidation }
            : {}),
          beforeWrite: () => {
            if (options.liveAuthorization) {
              authorizeForWrite(envelope)
              return
            }
            const freshDecision = authorizeManagerAction(
              options.policy,
              envelope,
              buildManagerAuthorizationContext(store, projectId, envelope)
            )
            if (!freshDecision.allowed) throw new ManagerActionAuthorizationError(freshDecision)
          }
        })
      } catch (err) {
        if (err instanceof PlanPatchError && (
          err.code === 'PLAN_PATCH_STALE_VERSION' || err.code === 'PLAN_PATCH_TASK_SNAPSHOT_CONFLICT'
        )) {
          const receipt: ManagerActionReceipt = {
            actionId: envelope.actionId,
            status: 'conflict',
            reason: err.message
          }
          return { receipt, wakeWorkflow: false }
        }
        throw err
      }
      return applied(
        `计划 ${result.planId} 已更新：版本 ${result.previousVersion} → ${result.version}，` +
          `影响 ${result.changedTaskIds.length} 项任务`,
        true
      )
    }

    case 'dispatch_task': {
      const task = taskForAction(store, projectId, envelope)
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      if (task.status !== 'todo') {
        throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 todo 任务可以派发`)
      }
      if (!isTaskAuthorizedForManagerDispatch(store, projectId, task)) {
        throw new Error(`任务「${task.title}」不在任何已确认计划中，且没有有效执行授权，不能自动派发`)
      }
      assertTaskDependencySatisfiedForDispatch(store, task)
      if (!automaticRunAllowed(store, task)) {
        const reason = nonAutomaticReason(task)
        throw new Error(`任务「${task.title}」当前不满足自动执行条件：${reason}`)
      }
      return applied(`任务「${task.title}」符合自动执行条件，已请求唤醒项目调度器。启动顺序由调度器决定`, true)
    }

    case 'review_delivery': {
      const task = taskForAction(store, projectId, envelope)
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      if (task.status !== 'review') {
        throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 review 任务可以验收`)
      }
      if (task.taskType === 'publish') {
        throw new Error('发布任务必须走发布门禁，Manager 不得自动验收或退回发布审批')
      }
      if (requiresHumanArtifactReview(store, task)) {
        throw new Error('该交付需要 CEO 人工验收，Manager 不得自动验收')
      }
      const decision = action.payload.decision === 'accept' ? 'approve' : 'reject'
      if (decision === 'approve' && taskIsWaitingExternal(store, task.id)) {
        throw new Error('任务的外部结果尚待核实，不能验收')
      }
      const reworkLimit = decision === 'reject'
        ? qualityReworkLimitReason(store, task.id, options.policy.maxRecoveryAttempts)
        : null
      if (reworkLimit) {
        const blocked = store.transitionTask({
          taskId: task.id,
          toStatus: 'needs_you',
          actor: 'manager',
          reason: reworkLimit,
          summary: reworkLimit
        })
        appendNeedsYou(store, projectId, {
          text: `${reworkLimit}。请查看质检报告，决定人工返工、调整验收标准或停止项目。`,
          actions: [openTaskAction(task.id)],
          taskId: task.id
        })
        return applied(`已停止任务「${blocked.title}」的自动返工并升级人工：${reworkLimit}`)
      }
      const reviewed = store.reviewTask({
        taskId: task.id,
        decision,
        feedback: action.payload.feedback,
        actor: 'manager',
        candidateArtifactId: action.payload.candidateArtifactId ?? task.targetArtifactId,
        ...(action.payload.candidateVersionNo !== undefined
          ? { candidateVersionNo: action.payload.candidateVersionNo }
          : {})
      })
      if (decision === 'reject') {
        return applied(`已退回任务「${task.title}」返工：${action.payload.feedback}`, true)
      }
      const candidate = reviewed.targetArtifactId ? store.getAsset(reviewed.targetArtifactId) : null
      const versionLabel = candidate ? `（v${candidate.versionNo}）` : ''
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已验收任务「${reviewed.title}」${versionLabel}`,
          data: {
            kind: 'delivery_accepted',
            taskId: reviewed.id,
            taskStatus: reviewed.status,
            candidateArtifactId: candidate?.id ?? null,
            candidateVersionNo: candidate?.versionNo ?? null
          }
        },
        wakeWorkflow: true
      }
    }

    case 'resolve_blocker': {
      const task = taskForAction(store, projectId, envelope)
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      const blockedTodo = task.status === 'todo' && action.payload.strategy === 'escalate' &&
        resolveTaskDependencies(store, task).some(dep => store.getTask(dep.upstreamTaskId)?.status === 'cancelled')
      if (!blockedTodo && task.status !== 'failed' && task.status !== 'needs_you') {
        throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 failed / needs_you 任务可以恢复`)
      }
      if (task.taskType === 'publish') {
        throw new Error('发布任务必须走发布门禁，Manager 不得自动重试发布步骤')
      }
      const strategy = action.payload.strategy
      if (strategy === 'replan') {
        throw new Error('重规划需要先提交含新执行契约的替代任务，并交由 CEO 确认')
      }
      if (strategy === 'retry') {
        if (taskIsWaitingExternal(store, task.id)) {
          throw new Error(`任务「${task.title}」正在等待外部条件，不能盲目重试`)
        }
        store.transitionTask({
          taskId: task.id,
          toStatus: 'todo',
          actor: 'manager',
          reason: `Manager 自动重试：${envelope.reason}`
        })
        options.resetTaskFailures?.(task.id)
        return applied(`任务「${task.title}」已按原执行契约重新排队`, true)
      }
      // escalate：把阻塞交还 CEO；不改任务内容，只确保任务处于 needs_you 并落一条待办消息。
      if (task.status !== 'needs_you') {
        store.transitionTask({
          taskId: task.id,
          toStatus: 'needs_you',
          actor: 'manager',
          reason: `Manager 升级给 CEO：${envelope.reason}`
        })
      }
      appendNeedsYou(store, projectId, {
        text: `Manager 将任务「${task.title}」升级给你处理：${envelope.reason}`,
        actions: [openTaskAction(task.id)],
        taskId: task.id
      })
      return applied(`任务「${task.title}」已升级给 CEO`)
    }

    case 'request_approval': {
      // 兼容旧动作：二选一审批收敛成同一套决策记录与决策卡。
      const taskId = findLastTaskId(store, projectId, envelope.targetRef)
      const proposal = action.payload.proposal ?? null
      const approveOption: ManagerDecisionOption = {
        key: 'approve',
        label: proposal?.kind === 'role_binding' ? '批准并切换' : '批准',
        detail:
          proposal?.kind === 'role_binding'
            ? describeRoleBindingProposal(proposal)
            : '同意这个请求，管家会按该请求继续。',
        recommended: true,
        ...(proposal ? { proposal } : {})
      }
      const rejectOption: ManagerDecisionOption = {
        key: 'reject',
        label: '驳回',
        detail: '不采纳这个请求；可填写补充说明告诉管家原因。'
      }
      const decision = createManagerDecisionCard({
        store,
        projectId,
        taskId,
        decisionKind: 'request_approval',
        subject: action.payload.subject,
        detail: action.payload.detail,
        reason: envelope.reason,
        options: [approveOption, rejectOption],
        managerActionId: envelope.actionId
      })
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已向 CEO 提交审批请求：${action.payload.subject}`,
          data: {
            kind: 'decision_request',
            decisionKind: 'request_approval',
            approvalId: decision.approval.id,
            messageId: decision.message.id
          }
        },
        wakeWorkflow: false
      }
    }

    case 'propose_configuration_patch': {
      const p=prepareConfigurationPatch(store,projectId,envelope.actionId,action.payload)
      const decision=createManagerDecisionCard({
        store,projectId,taskId:null,decisionKind:'request_approval',subject:'确认项目配置：'+({night_shift:'定时经营',runtime_binding:'角色执行引擎',manager_policy:'Manager策略'}[p.patch.domain]),
        detail:configurationProposalDetail(p),reason:'仅 CEO 确认后的宿主复核可使配置生效',managerActionId:envelope.actionId,
        options:[
          {key:'approve',label:'确认并应用此配置',detail:'仅应用卡片中的明确版本与范围',proposal:{kind:'configuration_patch',proposalId:p.proposalId,digest:p.digest,decision:'approve'}},
          {key:'reject',label:'拒绝，保持原设置',proposal:{kind:'configuration_patch',proposalId:p.proposalId,digest:p.digest,decision:'reject'}}
        ]
      })
      sealConfigurationProposal(store,p,decision.approval.id)
      return {receipt:{actionId:envelope.actionId,status:'applied',reason:'配置提案已提交待 CEO 确认；没有修改真实设置',data:{kind:'configuration_proposal',approvalId:decision.approval.id,messageId:decision.message.id,proposalId:p.proposalId,digest:p.digest}},wakeWorkflow:false}
    }
    case 'request_decision': {
      const taskId = findLastTaskId(store, projectId, envelope.targetRef)
      const decision = createManagerDecisionCard({
        store,
        projectId,
        taskId,
        decisionKind: 'request_decision',
        subject: action.payload.subject,
        detail: action.payload.detail,
        reason: envelope.reason,
        options: action.payload.options,
        managerActionId: envelope.actionId
      })
      if (action.payload.questionId) {
        escalateMemberQuestion(store, {
          projectId,
          questionId: action.payload.questionId,
          decisionId: decision.approval.id
        })
      }
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已向 CEO 提交决策请求：${action.payload.subject}`,
          data: {
            kind: 'decision_request',
            decisionKind: 'request_decision',
            approvalId: decision.approval.id,
            messageId: decision.message.id
          }
        },
        wakeWorkflow: false
      }
    }

    case 'answer_member_question': {
      const answered = answerMemberQuestion(store, {
        projectId,
        questionId: action.payload.questionId,
        answer: action.payload.answer,
        answeredBy: 'manager'
      })
      return applied(
        `已回答成员提问 ${answered.id}；成员可在下一回合继续，检查点已保留`,
        false
      )
    }

    case 'send_member_note': {
      const member = getTeamMemberById(store, action.payload.memberId)
      if (!member || member.projectId !== projectId) {
        throw new Error(`成员 ${action.payload.memberId} 不属于当前项目`)
      }
      const openTurn = listOpenMemberWorkTurnsForMember(store, projectId, member.id)[0]
      const note = queueMemberNote(store, {
        projectId,
        memberId: member.id,
        text: action.payload.text,
        requestedDelivery: action.payload.deliver,
        receiptStatus: options.pendingSteerReceipt ?? 'queued_next_turn',
        turnId: action.payload.turnId ?? openTurn?.id ?? null
      })
      return applied(
        note.receiptStatus === 'steered'
          ? `已向成员 ${member.displayName} 实时送达指示`
          : `当前引擎不支持实时转向，指示已排队，将在下一回合送达（queued_next_turn）`,
        false
      )
    }

    case 'propose_memory': {
      // 开关在执行事务内重新读取（与 propose_plan 分支读 autoConfirmPlan 同一写法）。
      // 关闭时待办消息与回执与改动前逐字一致，不写入（V1.5 管家写记忆规格 §2.2 / §2.6 第 4 条）。
      if (getManagerSettings(store, projectId).policy.autoWriteMemory !== true) {
        appendNeedsYou(store, projectId, {
          text: `Manager 建议写入项目记忆：${action.payload.content}\n理由：${action.payload.rationale}`
        })
        return applied('已登记记忆提案，等待 CEO 确认')
      }
      // 与项目里已有条目（任何来源）去首尾空白后逐字相同：不重复写入，也不算失败（规格 §2.2 第 3 条）
      const trimmed = action.payload.content.trim()
      const duplicate = store
        .listProjectMemory(projectId)
        .find((entry) => entry.content.trim() === trimmed)
      if (duplicate) {
        return {
          receipt: {
            actionId: envelope.actionId,
            status: 'applied',
            reason: `这条记忆已在项目记忆中（${duplicate.id}），未重复写入`,
            data: { kind: 'memory_write', written: false, duplicateOf: duplicate.id }
          },
          wakeWorkflow: false
        }
      }
      // 写入前校验（去空白后为空、200 字上限）由 createProjectMemory 对管家与 CEO 来源按同一条口径强制：
      // 抛错即整单被拒、事务回滚、不写审计（规格 §2.2 第 1 / 2 条）。
      const created = createProjectMemory(store, {
        projectId,
        content: action.payload.content,
        source: 'manager'
      })
      // 审计写在本分支（createProjectMemory 本身不写审计）：带记忆 id、内容哈希、动作 id 与管家给的理由（规格 §2.2）
      store.recordAudit({
        projectId,
        actor: 'manager',
        action: 'memory.create',
        eventType: 'project_memory_created',
        decision: 'allowed',
        reason: action.payload.rationale,
        metadataJson: JSON.stringify({
          actionId: envelope.actionId,
          memoryId: created.id,
          contentHash: createHash('sha256').update(created.content).digest('hex'),
          source: 'manager'
        })
      })
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已写入项目记忆（${created.id}）；CEO 可在设置的记忆面板查看或删除`,
          data: { kind: 'memory_write', written: true, memoryId: created.id }
        },
        wakeWorkflow: false
      }
    }

    case 'propose_work_order': {
      const created = proposeWorkOrder(store, projectId, {
        content: action.payload.content ?? action.payload
      })
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已起草工单 ${created.orderId}，状态 ${created.state}，等待 CEO 确认`,
          data: created
        },
        wakeWorkflow: false
      }
    }

    case 'link_work_order_task': {
      const task = taskForAction(store, projectId, envelope)
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      const linked = linkWorkOrderTaskAction(
        store,
        {
          projectId,
          ...action.payload,
          actor: 'manager'
        },
        { ...(options.dataDir ? { dataDir: options.dataDir } : {}) }
      )
      const shareSuffix = linked.sharedIds.length > 0 ? `，已补建 ${linked.sharedIds.length} 条产物共享授权` : ''
      const scopeSuffix = linked.backfilledScopeId ? `，已为已完成任务回填 WorkerScope(${linked.backfilledScopeId})` : ''
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: linked.created
            ? `已将任务「${task.title}」关联到工单 ${linked.link.orderId} 基线 v${linked.link.baselineVersion}（purpose=${linked.link.purpose}）${scopeSuffix}${shareSuffix}`
            : `任务「${task.title}」已关联到工单 ${linked.link.orderId} 基线 v${linked.link.baselineVersion}${scopeSuffix}${shareSuffix}`,
          data: {
            linkId: linked.link.id,
            orderId: linked.link.orderId,
            baselineVersion: linked.link.baselineVersion,
            taskId: linked.link.taskId,
            purpose: linked.link.purpose,
            created: linked.created,
            backfilledScopeId: linked.backfilledScopeId,
            sharedIds: linked.sharedIds
          }
        },
        wakeWorkflow: true
      }
    }

    case 'record_metrics': {
      const recorded = recordMetrics(store, projectId, action.payload)
      return {
        receipt: {
          actionId: envelope.actionId,
          status: 'applied',
          reason: `已写入 ${recorded.imported} 条指标，未给字段保持未知`,
          data: recorded
        },
        wakeWorkflow: false
      }
    }

    case 'team_member_invite':
      return performTeamMemberInvite(options, envelope, action.payload)

    case 'team_member_deactivate':
      return performTeamMemberDeactivate(options, envelope, action.payload)

    case 'pause_member_work':
    case 'start_member_work':
    case 'continue_member_work':
      throw new Error('成员执行控制必须在事务外等待停止确认后执行')

    case 'reassign_task':
    case 'cancel_task':
      throw new Error('任务级改派与取消必须在事务外等待停止结果后执行')

    case 'assign_member_work': {
      const member = getTeamMemberById(store, action.payload.memberId)
      if (!member || member.projectId !== projectId || member.status !== 'active' || member.kind !== 'agent') {
        throw new Error('目标成员不存在、已停用或不属于当前项目')
      }
      if (action.payload.kind === 'task' || action.payload.taskId) {
        const taskId = action.payload.taskId
        if (!taskId) throw new Error('任务派发必须绑定已确认任务')
        const task = taskForAction(store, projectId, { ...envelope, action: { kind: 'dispatch_task', payload: { taskId } } })
        assertDispatchableTask(store, projectId, envelope, task)
        const turn = createMemberWorkTurn(store, {
          projectId,
          memberId: member.id,
          managerActionId: envelope.actionId,
          kind: 'task',
          taskId: task.id,
          title: action.payload.title || task.title,
          instructionText: action.payload.instruction
        })
        return applied(`已安排「${member.displayName}」执行任务「${task.title}」（回合 ${turn.id}），启动顺序由调度器决定`, true)
      }
      const turn = createMemberWorkTurn(store, {
        projectId,
        memberId: member.id,
        managerActionId: envelope.actionId,
        kind: 'inquiry',
        taskId: action.payload.taskId ?? null,
        title: action.payload.title,
        instructionText: action.payload.instruction
      })
      return applied(`已向「${member.displayName}」发出问询回合 ${turn.id}。问询不能改执行状态、发布或花费。`, false)
    }

    case 'delegate_member_work':
      return performDelegateMemberWork(options, envelope, action.payload)

    default: {
      const exhaustive: never = action
      throw new Error(`未知的管理动作类型：${JSON.stringify(exhaustive)}`)
    }
  }
}

/**
 * 管理动作工具：与 runManagerTurn 的 tools 接口一致。
 * 校验 → 授权 → 事务内业务执行 + 账本 + 审计 → 提交后唤醒执行循环。
 */
export function createManagerActionTool(options: ManagerActionToolOptions): {
  kinds: readonly ManagerActionKind[]
  label: string
  description: string
  execute(envelope: ManagerActionEnvelope): Promise<ManagerActionReceipt> | ManagerActionReceipt
} {
  const { store, projectId, policy } = options
  const host = createActionHost(options)

  const authorizeForWrite = (envelope: ManagerActionEnvelope): void => {
    const live = options.liveAuthorization?.()
    if (!live) return
    const tier = MANAGER_ACTION_TIER[envelope.action.kind] ?? 'host_gate'
    if (live.paused && tier !== 'ceo_confirm') {
      throw new ManagerActionAuthorizationError({
        tier,
        allowed: false,
        outcome: 'approval_required',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: '项目已暂停，自动动作已停止；恢复执行后可重新提交'
      })
    }
    if (!live.enabled && tier !== 'ceo_confirm') {
      throw new ManagerActionAuthorizationError({
        tier,
        allowed: false,
        outcome: 'approval_required',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: 'Manager 已关闭，自动动作已停止；启用后可重新提交'
      })
    }
    const decision = authorizeManagerAction(
      live.policy,
      envelope,
      buildManagerAuthorizationContext(store, projectId, envelope)
    )
    if (!decision.allowed) throw new ManagerActionAuthorizationError(decision)
    if (options.authorizationRevision !== undefined && live.revision !== options.authorizationRevision) {
      throw new ManagerActionAuthorizationError({
        tier,
        allowed: false,
        outcome: 'denied',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: `Manager 授权已更新（v${options.authorizationRevision} -> v${live.revision}），本次动作未执行，请按最新授权重新提交`
      })
    }
  }

  const authDeniedReceipt = (receipt: ManagerActionReceipt, envelope: ManagerActionEnvelope): ManagerActionReceipt => {
    if (envelope.action.kind !== 'team_member_invite') return receipt
    const managerEnabled = getManagerSettings(store, projectId).enabled
    const code = managerEnabled ? 'TEAM_MEMBER_POLICY_DENIED' : 'TEAM_MANAGER_AUTO_DISABLED'
    const hint = '用户仍可手工增员、群内讨论或确认计划；自动组队未被启用或授权。'
    const reason = `${receipt.reason ? `${receipt.reason}；` : ''}${hint}`
    const data = {
      reasonCode: code,
      manualRoutes: buildTeamMemberManualRoutes({
        managerEnabled,
        runtimeStatus: 'ready',
        budgetStatus: 'ok'
      }),
      hint
    }
    store.recordAudit({
      projectId,
      actor: 'manager',
      action: `manager.action.${envelope.action.kind}.blocked`,
      eventType: envelope.action.kind,
      decision: receipt.status === 'approval_required' ? 'needs_you' : 'blocked',
      reason,
      metadataJson: JSON.stringify({ actionId: envelope.actionId, ...data })
    })
    return { ...receipt, reason: withCode(reason, code), data: { ...data, code } }
  }

  return {
    kinds: MANAGER_ACTION_KINDS,
    label: '管理动作（真实执行器）',
    description:
      '宿主执行：propose_plan 生成计划卡片并默认自动确认开工（带新周期目标的计划等 CEO 确认）；' +
      '预授权动作按 ManagerPolicy 真实修改任务状态并记账；' +
      'team_member_invite 受控邀请/复用成员（只写成员记录，不分配浏览器 Tab、不建 scope/租约、不启动推理），' +
      'team_member_deactivate 按 wait/handoff/cancel 处理在途后停用成员。',
    async execute(envelope) {
      const validated = validateManagerActionForHost(projectId, envelope, host)
      if (!validated.ok) {
        return {
          actionId: envelope.actionId,
          status:
            validated.code === MANAGER_ERROR_CODES.ACTION_STALE_VERSION ? 'conflict' : 'rejected',
          reason: withCode(validated.reason, validated.code)
        }
      }
      const safeEnvelope = validated.envelope
      if (validated.replayReceipt) return validated.replayReceipt
      const invalidCapability = invalidPlanPatchCapabilityReceipt(safeEnvelope)
      if (invalidCapability) return invalidCapability
      if (options.paused === true && MANAGER_ACTION_TIER[safeEnvelope.action.kind] !== 'ceo_confirm') {
        return {
          actionId: safeEnvelope.actionId,
          status: 'approval_required',
          reason: '项目已暂停，自动动作已停止；恢复执行后可重新提交'
        }
      }
      const decision = authorizeManagerAction(
        policy,
        safeEnvelope,
        buildManagerAuthorizationContext(store, projectId, safeEnvelope)
      )
      if (!decision.allowed) {
        return authDeniedReceipt(authorizationReceipt(safeEnvelope.actionId, decision), safeEnvelope)
      }
      if (
        safeEnvelope.action.kind === 'pause_member_work' ||
        safeEnvelope.action.kind === 'start_member_work' ||
        safeEnvelope.action.kind === 'continue_member_work'
      ) {
        try {
          authorizeForWrite(safeEnvelope)
          const freshVersion = host.resolveCurrentVersion(safeEnvelope.targetRef, safeEnvelope.action)
          if (freshVersion === null) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'rejected',
              reason: withCode(
                `无法读取目标 ${safeEnvelope.targetRef} 的当前版本`,
                MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
              )
            }
          }
          if (freshVersion !== safeEnvelope.expectedVersion) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'conflict',
              reason: withCode(
                `版本冲突：预期 ${safeEnvelope.expectedVersion}，当前 ${freshVersion}`,
                MANAGER_ERROR_CODES.ACTION_STALE_VERSION
              )
            }
          }
          const ports = {
            ...(options.memberExecutionPorts ?? {}),
            startWorkflow: options.startWorkflow
          }
          const payload = safeEnvelope.action.payload
          let reason = ''
          let wakeWorkflow = false
          if (safeEnvelope.action.kind === 'pause_member_work') {
            const paused = await pauseMemberExecution(
              store,
              { projectId, ...payload, actionId: safeEnvelope.actionId },
              ports
            )
            reason = paused.notice
          } else if (safeEnvelope.action.kind === 'start_member_work') {
            const started = await startMemberExecution(store, { projectId, ...payload }, ports)
            reason = started.notice
            wakeWorkflow = started.wakeWorkflow
          } else {
            const continued = await continueMemberExecution(store, { projectId, ...payload }, ports)
            reason = continued.notice
            wakeWorkflow = continued.wakeWorkflow
          }
          const receipt: ManagerActionReceipt = {
            actionId: safeEnvelope.actionId,
            status: 'applied',
            reason
          }
          withTransaction(store, () => {
            recordManagerActionApplied(store, projectId, safeEnvelope, receipt, nowIso(), options.turnId ?? null)
            store.recordAudit({
              projectId,
              actor: 'manager',
              action: `manager.action.${safeEnvelope.action.kind}`,
              eventType: 'manager_action',
              decision: 'allowed',
              reason: `Manager 自动动作 ${safeEnvelope.action.kind}：${safeEnvelope.reason}（${reason}）`,
              metadataJson: JSON.stringify({
                actionId: safeEnvelope.actionId,
                targetRef: safeEnvelope.targetRef,
                expectedVersion: safeEnvelope.expectedVersion,
                envelope: safeEnvelope,
                receipt
              })
            })
          })
          if (wakeWorkflow) options.startWorkflow?.(projectId)
          return receipt
        } catch (err) {
          if (err instanceof ManagerActionAuthorizationError) {
            return authDeniedReceipt(authorizationReceipt(safeEnvelope.actionId, err.decision), safeEnvelope)
          }
          return {
            actionId: safeEnvelope.actionId,
            status: 'rejected',
            reason: '动作执行失败：' + (err instanceof Error ? err.message : String(err))
          }
        }
      }
      if (
        safeEnvelope.action.kind === 'reassign_task' ||
        safeEnvelope.action.kind === 'cancel_task'
      ) {
        try {
          authorizeForWrite(safeEnvelope)
          const freshVersion = host.resolveCurrentVersion(safeEnvelope.targetRef, safeEnvelope.action)
          if (freshVersion === null) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'rejected',
              reason: withCode(
                `无法读取目标 ${safeEnvelope.targetRef} 的当前版本`,
                MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
              )
            }
          }
          if (freshVersion !== safeEnvelope.expectedVersion) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'conflict',
              reason: withCode(
                `版本冲突：预期 ${safeEnvelope.expectedVersion}，当前 ${freshVersion}`,
                MANAGER_ERROR_CODES.ACTION_STALE_VERSION
              )
            }
          }
          const ports: MemberExecutionPorts = {
            ...(options.memberExecutionPorts ?? {}),
            startWorkflow: options.startWorkflow
          }
          const action = safeEnvelope.action
          const outcome = action.kind === 'reassign_task'
            ? await performTaskReassign(options, safeEnvelope, action.payload, ports)
            : await performTaskCancel(options, safeEnvelope, action.payload, ports)
          if (outcome.receipt.status === 'applied') {
            withTransaction(store, () => {
              recordManagerActionApplied(store, projectId, safeEnvelope, outcome.receipt, nowIso(), options.turnId ?? null)
              store.recordAudit({
                projectId,
                actor: 'manager',
                action: `manager.action.${safeEnvelope.action.kind}`,
                eventType: 'manager_action',
                decision: 'allowed',
                reason: `Manager 自动动作 ${safeEnvelope.action.kind}：${safeEnvelope.reason}（${outcome.receipt.reason}）`,
                metadataJson: JSON.stringify({
                  actionId: safeEnvelope.actionId,
                  targetRef: safeEnvelope.targetRef,
                  expectedVersion: safeEnvelope.expectedVersion,
                  envelope: safeEnvelope,
                  receipt: outcome.receipt
                })
              })
            })
          }
          if (outcome.wakeWorkflow) options.startWorkflow?.(projectId)
          return outcome.receipt
        } catch (err) {
          if (err instanceof ManagerActionAuthorizationError) {
            return authDeniedReceipt(authorizationReceipt(safeEnvelope.actionId, err.decision), safeEnvelope)
          }
          return {
            actionId: safeEnvelope.actionId,
            status: 'rejected',
            reason: '动作执行失败：' + (err instanceof Error ? err.message : String(err))
          }
        }
      }
      if (safeEnvelope.action.kind === 'team_member_invite') {
        // team_member_invite 的自动交付实测是真实模型调用（慢、要记账），必须在写事务之外先完成；
        // 通过后由下面的正常事务完成成员创建与账本（performTeamMemberInvite 内再次校验实测已通过）。
        try {
          authorizeForWrite(safeEnvelope)
          const freshVersion = host.resolveCurrentVersion(safeEnvelope.targetRef, safeEnvelope.action)
          if (freshVersion === null) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'rejected',
              reason: withCode(
                `无法读取目标 ${safeEnvelope.targetRef} 的当前版本`,
                MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
              )
            }
          }
          if (freshVersion !== safeEnvelope.expectedVersion) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'conflict',
              reason: withCode(
                `版本冲突：预期 ${safeEnvelope.expectedVersion}，当前 ${freshVersion}`,
                MANAGER_ERROR_CODES.ACTION_STALE_VERSION
              )
            }
          }
          const blockedReceipt = await prepareTeamMemberInviteExecution(
            options,
            safeEnvelope,
            safeEnvelope.action.payload
          )
          if (blockedReceipt) return blockedReceipt
        } catch (err) {
          if (err instanceof ManagerActionAuthorizationError) {
            return authDeniedReceipt(authorizationReceipt(safeEnvelope.actionId, err.decision), safeEnvelope)
          }
          return {
            actionId: safeEnvelope.actionId,
            status: 'rejected',
            reason: '动作执行失败：' + (err instanceof Error ? err.message : String(err))
          }
        }
      }
      if (safeEnvelope.action.kind === 'propose_plan_patch') {
        options.afterPlanPatchAuthorization?.()
      }

      let pendingSteerReceipt: 'steered' | 'queued_next_turn' | undefined
      if (safeEnvelope.action.kind === 'send_member_note' && safeEnvelope.action.payload.deliver === 'steer') {
        const openTurn = listOpenMemberWorkTurnsForMember(store, projectId, safeEnvelope.action.payload.memberId)[0]
        const steered = await trySteerMemberSession({
          projectId,
          memberId: safeEnvelope.action.payload.memberId,
          sessionId: openTurn?.sessionId ?? null,
          text: safeEnvelope.action.payload.text
        })
        pendingSteerReceipt = steered.delivered ? 'steered' : 'queued_next_turn'
      } else if (safeEnvelope.action.kind === 'send_member_note') {
        pendingSteerReceipt = 'queued_next_turn'
      }

      try {
        // 只允许已授权项目成员的问询在写事务外做零提示词握手。写入前重新校验版本与授权。
        if (safeEnvelope.action.kind === 'delegate_member_work' && !safeEnvelope.action.payload.taskId) {
          const payload = safeEnvelope.action.payload
          const member = getTeamMemberRow(store, projectId, payload.memberId)
          if (member?.kind === 'agent' && member.status === 'active' && getManagerSettings(store, projectId).enabled &&
            !store.getBotState(projectId)?.paused && resolveDelegateSourceMessageId(store, projectId, payload, options.turnId).ok &&
            host.resolveCurrentVersion(safeEnvelope.targetRef, safeEnvelope.action) === safeEnvelope.expectedVersion) {
            authorizeForWrite(safeEnvelope)
            const id = payload.temporaryRuntimeId ??
              resolveMemberRuntimeForMember(store, { projectId, memberId: member.id }).runtimeId
            const cost = getCostAuthorization(store, projectId)
            if (id && isSessionCapableRuntime(id) && cost.status === 'active' && isRuntimeAllowedByList(cost.allowedRuntimeIds, id)) {
              const profile = buildRuntimeCapabilityProfile(store, id)
              if (profile.install.status === 'installed' && profile.auth.status === 'ready' &&
                (profile.protocol.status === 'unverified' || profile.protocol.status === 'failed')) {
                await probeInquiryProtocol(store, id)
              }
            }
          }
        }
        let wakeWorkflow = false
        const receipt = withTransaction(store, (): ManagerActionReceipt => {
          // 事务内用同一判定再读首次记录：防止同回合并发/重入时重复执行或覆盖账本。
          const replayReceipt = managerActionReplayReceipt(
            safeEnvelope,
            findManagerActionRecord(store, projectId, safeEnvelope.actionId)
          )
          if (replayReceipt) return replayReceipt
          const invalidCapability = invalidPlanPatchCapabilityReceipt(safeEnvelope)
          if (invalidCapability) return invalidCapability
          // 最终写入前按当前持久化设置、暂停态、授权版本与剩余额度重新授权。
          authorizeForWrite(safeEnvelope)
          // 二次版本校验：从 validate 到事务之间目标可能已经被改变；语义与 manager-actions 一致。
          const freshVersion = host.resolveCurrentVersion(safeEnvelope.targetRef, safeEnvelope.action)
          if (freshVersion === null) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'rejected',
              reason: withCode(
                `无法读取目标 ${safeEnvelope.targetRef} 的当前版本`,
                MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
              )
            }
          }
          if (freshVersion !== safeEnvelope.expectedVersion) {
            return {
              actionId: safeEnvelope.actionId,
              status: 'conflict',
              reason: withCode(
                `版本冲突：预期 ${safeEnvelope.expectedVersion}，当前 ${freshVersion}`,
                MANAGER_ERROR_CODES.ACTION_STALE_VERSION
              )
            }
          }
          const outcome = performManagerAction(
            pendingSteerReceipt ? { ...options, pendingSteerReceipt } : options,
            safeEnvelope,
            authorizeForWrite
          )
          wakeWorkflow = outcome.wakeWorkflow
          if (outcome.receipt.status === 'applied') {
            recordManagerActionApplied(
              store,
              projectId,
              safeEnvelope,
              outcome.receipt,
              nowIso(),
              options.turnId ?? null
            )
            const taskId = actionTaskId(safeEnvelope)
            store.recordAudit({
              projectId,
              ...(taskId ? { taskId } : {}),
              actor: 'manager',
              action: `manager.action.${safeEnvelope.action.kind}`,
              eventType: 'manager_action',
              decision: 'allowed',
              reason:
                `Manager 自动动作 ${safeEnvelope.action.kind}：${safeEnvelope.reason}` +
                (outcome.receipt.reason ? `（${outcome.receipt.reason}）` : ''),
              metadataJson: JSON.stringify({
                actionId: safeEnvelope.actionId,
                targetRef: safeEnvelope.targetRef,
                expectedVersion: safeEnvelope.expectedVersion,
                envelope: safeEnvelope,
                receipt: outcome.receipt
              })
            })
          }
          return outcome.receipt
        })
        if (receipt.status === 'applied' && wakeWorkflow) {
          options.startWorkflow?.(projectId)
        }
        const inquiryAction =
          (safeEnvelope.action.kind === 'assign_member_work' && safeEnvelope.action.payload.kind === 'inquiry') ||
          (safeEnvelope.action.kind === 'delegate_member_work' && !safeEnvelope.action.payload.taskId)
        if (receipt.status === 'applied' && inquiryAction) {
          await pumpMemberWorkInquiries(store, projectId)
        }
        if (
          receipt.status === 'applied' &&
          (safeEnvelope.action.kind === 'team_member_invite' ||
            safeEnvelope.action.kind === 'team_member_deactivate')
        ) {
          recordMemberLifecycleNotice(options, safeEnvelope, receipt)
        }
        // 管家写入成功后重新导出记忆文件，与 CEO 手动添加走同一条路径（规格 §2.2）；
        // 事务已提交，导出在事务外执行；writeMemoryFile 写失败不抛错、不挡保存。
        if (
          receipt.status === 'applied' &&
          safeEnvelope.action.kind === 'propose_memory' &&
          (receipt.data as { written?: unknown } | undefined)?.written === true
        ) {
          await writeMemoryFile(store, projectId)
        }
        return receipt
      } catch (err) {
        if (err instanceof ManagerActionAuthorizationError) {
          return authDeniedReceipt(authorizationReceipt(safeEnvelope.actionId, err.decision), safeEnvelope)
        }
        // 宿主校验拒绝不是执行故障：回执带错误码与每个字段的问题，模型据此修正后用新的 actionId 重新提交
        if (err instanceof PlanInputError || err instanceof PlanPatchError || err instanceof PlanValidationError) {
          return rejectedByHost(safeEnvelope.actionId, err.issues[0]?.code ?? 'PLAN_PROPOSAL_INVALID', err.message, err.issues)
        }
        const message = err instanceof Error ? err.message : String(err)
        return {
          actionId: safeEnvelope.actionId,
          status: 'rejected',
          reason: '动作执行失败：' + message
        }
      }
    }
  }
}

/** 供其他模块（事件触发等）复用的源数据读取：当前计划/任务版本。 */
export { managerTaskStateVersion }
