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
import type { SkillMeta, Task } from '../../shared/contracts'
import {
  MANAGER_ACTION_TIER,
  MANAGER_ERROR_CODES,
  type ManagerActionEnvelope,
  type ManagerActionKind,
  type ManagerActionReceipt,
  type ManagerPolicy,
  type PlanPatch,
  type TeamMemberInviteResult
} from '../../shared/manager-contracts'
import { nonAutomaticReason } from '../../shared/execution'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction } from '../db/store-shared'
import { getPlanConfirmation } from '../db/analytics'
import {
  findConfirmedPlanForTask,
  findManagerActionRecord,
  isManagerActionRecorded,
  readManagerActionUsage,
  recordManagerActionApplied,
  resolvePlanTaskKey
} from '../db/manager-state'
import { TASK_DEPENDENCY_SOURCE_EXPLICIT } from '../db/task-dependencies'
import { requiresHumanArtifactReview } from '../db/task-lifecycle'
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
import { confirmPlan } from '../coordinator/planner'
import type { ConfirmPlanResult } from '../../shared/contracts'
import { planConfirmIssuesFromError, recordFailedConfirmAttempt } from './actions'
import { proposeWorkOrder, recordMetrics } from './operating-tools'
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
import { automaticRunAllowed, dependencySatisfied } from './task-selection'
import { BROWSER_TOOL_NAMES } from '../../shared/browser-harness'
import { isUsableAgentRuntime, workspaceRuntimeCapability } from '../../shared/execution'
import { COST_RUNTIME_WILDCARD, isRuntimeAllowedByList } from '../../shared/cost-authorization'
import { getCostAuthorization } from '../db/cost-authorization'
import { getManagerSettings } from '../db/manager-policy'
import {
  createMemberWorkTurn,
  pumpMemberWorkInquiries
} from '../db/member-work-turns'
import {
  continueMemberExecution,
  pauseMemberExecution,
  startMemberExecution
} from '../db/member-execution-control'
import { listActiveBrowserSourceAuthorizations } from '../db/browser-source-authorizations'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import {
  TeamMemberLifecycleError,
  buildTeamMemberManualRoutes,
  deactivateTeamMember,
  evaluateTeamMemberBudgetAvailability,
  evaluateTeamMemberRuntimeAvailability,
  getTeamMemberById,
  getTeamMemberRow,
  inviteTeamMember,
  resolveTeamMemberInviteRuntimeId,
  teamMemberVersion,
  validateTeamMemberTools,
  type TeamMemberLifecyclePorts
} from '../db/team-member-lifecycle'

export const MANAGER_ACTION_KINDS: readonly ManagerActionKind[] = [
  'propose_plan',
  'propose_plan_patch',
  'dispatch_task',
  'review_delivery',
  'resolve_blocker',
  'request_approval',
  'propose_memory',
  'team_member_invite',
  'team_member_deactivate',
  'propose_work_order',
  'record_metrics',
  'assign_member_work',
  'pause_member_work',
  'start_member_work',
  'continue_member_work'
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
  memberExecutionPorts?: import('../db/member-execution-control').MemberExecutionPorts
}

function actionTaskId(envelope: ManagerActionEnvelope): string | null {
  const action = envelope.action
  if (action.kind === 'dispatch_task' || action.kind === 'review_delivery' || action.kind === 'resolve_blocker') {
    return action.payload.taskId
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
  const body = issues.length > 0 ? formatPlanIssues(issues) : detail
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
        case 'resolve_blocker': {
          if (targetRef !== action.payload.taskId) return null
          return resolveTask(action.payload.taskId)?.projectId ?? null
        }
        case 'propose_plan_patch': {
          if (targetRef !== action.payload.planId) return null
          const plan = getPlanConfirmation(store, action.payload.planId)
          return plan && plan.projectId === projectId ? plan.projectId : null
        }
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
        case 'assign_member_work': {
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
        case 'request_approval':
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
        case 'resolve_blocker': {
          const task = resolveTask(action.payload.taskId)
          return task ? managerTaskStateVersion(task) : null
        }
        case 'propose_plan_patch':
          return getPlanConfirmation(store, action.payload.planId)?.version ?? null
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
        case 'assign_member_work': {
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
        case 'request_approval':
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
  return (
    `成员「${result.displayName}」（#${result.shortId}，ID ${result.memberId}）：` +
    `disposition=${result.disposition}，Runtime=${result.runtimeId}，职责=${result.responsibility}，` +
    `范围=${result.scope}，原因=${result.reason}；费用可能=${result.costPossibility}；` +
    `readiness=${result.readiness}（${result.readinessReason}）`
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

function performTeamMemberInvite(
  options: ManagerActionToolOptions,
  envelope: ManagerActionEnvelope,
  payload: Extract<ManagerActionEnvelope['action'], { kind: 'team_member_invite' }>['payload']
): { receipt: ManagerActionReceipt; wakeWorkflow: boolean } {
  const { store, projectId } = options
  const ports = options.teamMemberLifecyclePorts
  const runtimeId = resolveTeamMemberInviteRuntimeId(store, projectId, payload.role ?? 'general', payload.runtimeId)
  const runtimeCheck = evaluateTeamMemberRuntimeAvailability(runtimeId, projectId, ports)
  const budget = evaluateTeamMemberBudgetAvailability(store, projectId, runtimeId, payload.estimatedCostUsd ?? 0, ports)
  const managerEnabled = getManagerSettings(store, projectId).enabled
  const manualRoutes = buildTeamMemberManualRoutes({
    managerEnabled,
    runtimeStatus: runtimeCheck.available ? 'ready' : 'unavailable',
    budgetStatus: budget.status
  })
  const readinessData = {
    runtimeId,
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
        receipt: recordTeamActionBlockedAudit(
          options,
          envelope,
          'rejected',
          err.code,
          `超授权工具被拒绝，未创建成员：${err.message}。用户仍可手工增员或群内讨论。`,
          { ...readinessData, manualRoutes }
        ),
        wakeWorkflow: false
      }
    }
    throw err
  }

  if (!managerEnabled) {
    return {
      receipt: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        'TEAM_MANAGER_AUTO_DISABLED',
        'Manager 自动执行已关闭：禁止自动扩员与后台推理，未创建成员。用户仍可手工增员、群内讨论或确认计划。' +
          (runtimeCheck.available ? '' : `另需注意 Runtime 待配置：${runtimeCheck.reason ?? ''}`) +
          (budget.status !== 'ok' ? `另需注意预算/额度：${budget.reason ?? ''}` : ''),
        readinessData
      ),
      wakeWorkflow: false
    }
  }
  if (!runtimeCheck.available) {
    return {
      receipt: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        'TEAM_RUNTIME_UNAVAILABLE',
        `Runtime 待配置：${runtimeCheck.reason ?? `Runtime ${runtimeId} 不可用`}。未自动扩员或启动推理；用户仍可手工增员或群内讨论。`,
        readinessData
      ),
      wakeWorkflow: false
    }
  }
  if (budget.status !== 'ok') {
    const code = budget.reasonCode ?? 'BUDGET_INSUFFICIENT'
    return {
      receipt: recordTeamActionBlockedAudit(
        options,
        envelope,
        'approval_required',
        code,
        `预算/额度待批准或计费授权待确认：${budget.reason ?? '预算不足'}。未自动扩员或启动推理；用户仍可手工增员或群内讨论。`,
        readinessData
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
      runtimeId,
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
      data: result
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
            `计划未能自动确认（${issues[0]?.reason ?? errMsg}）：没有创建任务，也没有派工。` +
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
      if (!findConfirmedPlanForTask(store, projectId, task.id)) {
        throw new Error(`任务「${task.title}」不在任何已确认计划中，不能自动派发`)
      }
      if (!dependencySatisfied(store, task)) {
        throw new Error(`任务「${task.title}」的上游任务尚未完成，不能提前派发`)
      }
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
      store.reviewTask({
        taskId: task.id,
        decision,
        feedback: action.payload.feedback,
        actor: 'manager',
        candidateArtifactId: task.targetArtifactId
      })
      return decision === 'approve'
        ? applied(`已验收任务「${task.title}」`, true)
        : applied(`已退回任务「${task.title}」返工：${action.payload.feedback}`, true)
    }

    case 'resolve_blocker': {
      const task = taskForAction(store, projectId, envelope)
      assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
      if (task.status !== 'failed' && task.status !== 'needs_you') {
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
      const taskId = findLastTaskId(store, projectId, envelope.targetRef)
      appendNeedsYou(store, projectId, {
        text: `Manager 请求 CEO 审批：${action.payload.subject}\n${action.payload.detail}\n理由：${envelope.reason}`,
        ...(taskId ? { actions: [openTaskAction(taskId)], taskId } : {})
      })
      return applied(`已向 CEO 提交审批请求：${action.payload.subject}`)
    }

    case 'propose_memory': {
      appendNeedsYou(store, projectId, {
        text: `Manager 建议写入项目记忆：${action.payload.content}\n理由：${action.payload.rationale}`
      })
      return applied('已登记记忆提案，等待 CEO 确认')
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

    case 'assign_member_work': {
      const member = getTeamMemberById(store, action.payload.memberId)
      if (!member || member.projectId !== projectId || member.status !== 'active' || member.kind !== 'agent') {
        throw new Error('目标成员不存在、已停用或不属于当前项目')
      }
      if (action.payload.kind === 'task' || action.payload.taskId) {
        const taskId = action.payload.taskId
        if (!taskId) throw new Error('任务派发必须绑定已确认任务')
        const task = taskForAction(store, projectId, { ...envelope, action: { kind: 'dispatch_task', payload: { taskId } } })
        assertExpectedVersion(store, projectId, envelope, managerTaskStateVersion(task))
        if (task.status !== 'todo') {
          throw new Error(`任务「${task.title}」当前为 ${task.status}，只有 todo 任务可以派发`)
        }
        if (!findConfirmedPlanForTask(store, projectId, task.id)) {
          throw new Error(`任务「${task.title}」不在任何已确认计划中，不能自动派发`)
        }
        if (!dependencySatisfied(store, task)) {
          throw new Error(`任务「${task.title}」的上游任务尚未完成，不能提前派发`)
        }
        if (!automaticRunAllowed(store, task)) {
          throw new Error(`任务「${task.title}」当前不满足自动执行条件：${nonAutomaticReason(task)}`)
        }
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
      if (safeEnvelope.action.kind === 'propose_plan_patch') {
        options.afterPlanPatchAuthorization?.()
      }

      try {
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
          const outcome = performManagerAction(options, safeEnvelope, authorizeForWrite)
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
        if (receipt.status === 'applied' && safeEnvelope.action.kind === 'assign_member_work' && safeEnvelope.action.payload.kind === 'inquiry') {
          await pumpMemberWorkInquiries(store, projectId)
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
