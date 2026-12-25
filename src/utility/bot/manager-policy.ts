/**
 * 经营型 Manager Agent 授权模型（SPEC V1.1 §5）。
 *
 * 约定：
 * - DEFAULT_MANAGER_POLICY 是最小权限基底（项目归属无效、记录损坏、策略缺省时使用）；
 *   产品默认（没有设置记录的项目）是能力解锁，见 db/manager-policy.ts 的 defaultManagerPolicy()。
 * - 项目级设置的持久化在 db/manager-policy.ts（app_settings）；本模块只做纯策略判定，
 *   resolveManagerPolicy 的 override 仅用于显式单测/宿主注入，不是已持久化授权来源。
 * - 对外发布、实际扣费、预算变更、主要经营目标变更永远不得被自动/预授权：
 *   宿主通过 ManagerAuthorizationContext.protectedOperations 标注实际动作效果后，
 *   无论档位与开关如何都拒绝。
 * - pre_authorized 档位必须同时满足对应开关与上限（maxRecoveryAttempts、maxAdditionalTasks）。
 * - ceo_confirm 与 host_gate 档位一律返回 approval_required（allowed=false）。
 */
import {
  DEFAULT_MANAGER_POLICY,
  MANAGER_ACTION_TIER,
  MANAGER_ERROR_CODES,
  type ManagerActionEnvelope,
  type ManagerActionKind,
  type ManagerAuthorizationTier,
  type ManagerErrorCode,
  type ManagerPolicy
} from '../../shared/manager-contracts'
import { defaultManagerPolicy } from '../db/manager-policy'
import type { AdeStore } from '../db/store'

// ==================== 受保护操作（永远不自动授权） ====================

export type ManagerProtectedOperation = 'publish' | 'spend' | 'budget_change' | 'goal_change'

export const MANAGER_PROTECTED_OPERATIONS: readonly ManagerProtectedOperation[] = [
  'publish',
  'spend',
  'budget_change',
  'goal_change'
]

export const MANAGER_PROTECTED_OPERATION_LABEL: Record<ManagerProtectedOperation, string> = {
  publish: '对外发布',
  spend: '实际扣费',
  budget_change: '预算变更',
  goal_change: '主要经营目标变更'
}

// ==================== 策略解析 ====================

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function mergePolicy(override?: Partial<ManagerPolicy>): ManagerPolicy {
  // 合并基底是产品默认（能力解锁）；autoTeamMemberLifecycle 显式补齐，输出形状与持久化读取一致
  const defaults = defaultManagerPolicy()
  return {
    autoDispatchApprovedTasks:
      override?.autoDispatchApprovedTasks === undefined
        ? defaults.autoDispatchApprovedTasks
        : override.autoDispatchApprovedTasks === true,
    autoReprioritizePendingTasks:
      override?.autoReprioritizePendingTasks === undefined
        ? defaults.autoReprioritizePendingTasks
        : override.autoReprioritizePendingTasks === true,
    autoReviewInternalDeliveries:
      override?.autoReviewInternalDeliveries === undefined
        ? defaults.autoReviewInternalDeliveries
        : override.autoReviewInternalDeliveries === true,
    autoRecoverFailedTasks:
      override?.autoRecoverFailedTasks === undefined
        ? defaults.autoRecoverFailedTasks
        : override.autoRecoverFailedTasks === true,
    maxRecoveryAttempts: normalizeLimit(override?.maxRecoveryAttempts, defaults.maxRecoveryAttempts),
    maxAdditionalTasks: normalizeLimit(override?.maxAdditionalTasks, defaults.maxAdditionalTasks),
    autoTeamMemberLifecycle:
      override?.autoTeamMemberLifecycle === undefined
        ? defaults.autoTeamMemberLifecycle
        : override.autoTeamMemberLifecycle === true,
    autoConfirmPlan:
      override?.autoConfirmPlan === undefined
        ? defaults.autoConfirmPlan
        : override.autoConfirmPlan === true
  }
}

/**
 * 解析项目的 Manager 授权策略。
 *
 * 本函数不读写数据库。项目不存在或 projectId 为空时忽略任何 override，
 * 固定返回 DEFAULT_MANAGER_POLICY（最小权限）；项目存在时返回产品默认（能力解锁）
 * 合并显式 override。调用方不得把 override 当作已持久化的授权来源。
 */
export function resolveManagerPolicy(
  store: AdeStore,
  projectId: string,
  override?: Partial<ManagerPolicy>
): ManagerPolicy {
  const normalizedProjectId = projectId.trim()
  const project = normalizedProjectId.length > 0 ? store.getProject(normalizedProjectId) : null
  if (!project) {
    // 项目归属无效时连显式放宽也不接受，避免把权限配置到不存在的项目上
    return { ...DEFAULT_MANAGER_POLICY }
  }
  return mergePolicy(override)
}

// ==================== 授权判定 ====================

/** 宿主注入的授权上下文：不信任模型，由宿主标注实际用量与受保护操作 */
export interface ManagerAuthorizationContext {
  /** 已用掉的自动恢复次数（对照 maxRecoveryAttempts） */
  recoveryAttemptsUsed?: number
  /** 已额外增加的任务数（对照 maxAdditionalTasks） */
  additionalTasksUsed?: number
  /** 本次动作实际涉及的受保护操作（宿主识别）；任何一项存在都不得自动/预授权 */
  protectedOperations?: ManagerProtectedOperation[]
  /** 单数便捷字段，与 protectedOperations 合并 */
  protectedOperation?: ManagerProtectedOperation
  /** 宿主比较补丁与当前任务后给出的约束削弱、成本或能力范围扩大原因 */
  planPatchApprovalReason?: string
}

export type ManagerAuthorizationOutcome = 'allowed' | 'approval_required' | 'denied'

export interface ManagerAuthorizationDecision {
  tier: ManagerAuthorizationTier
  allowed: boolean
  /** allowed / approval_required / denied；approval_required 时 allowed 恒为 false */
  outcome: ManagerAuthorizationOutcome
  code?: ManagerErrorCode
  reason?: string
}

function isProtectedOperation(value: unknown): value is ManagerProtectedOperation {
  return typeof value === 'string' && value in MANAGER_PROTECTED_OPERATION_LABEL
}

function collectProtectedOperations(ctx: ManagerAuthorizationContext): ManagerProtectedOperation[] {
  const found = new Set<ManagerProtectedOperation>()
  if (isProtectedOperation(ctx.protectedOperation)) {
    found.add(ctx.protectedOperation)
  }
  for (const op of ctx.protectedOperations ?? []) {
    if (isProtectedOperation(op)) found.add(op)
  }
  return [...found]
}

/**
 * pre_authorized 档位的细粒度校验：开关与上限必须同时满足。
 * 返回 null 表示允许，否则返回拒绝原因。
 */
function preAuthorizedDenial(
  policy: ManagerPolicy,
  envelope: ManagerActionEnvelope,
  ctx: ManagerAuthorizationContext
): string | null {
  const { action } = envelope
  switch (action.kind) {
    case 'dispatch_task':
      return policy.autoDispatchApprovedTasks
        ? null
        : '未授权自动派发已批准任务（autoDispatchApprovedTasks 关闭）'
    case 'assign_member_work':
      if (action.payload.kind === 'task' || action.payload.taskId) {
        return policy.autoDispatchApprovedTasks
          ? null
          : '未授权自动派发已批准任务（autoDispatchApprovedTasks 关闭）'
      }
      return null
    case 'pause_member_work':
      return null
    case 'start_member_work':
    case 'continue_member_work':
      if (action.payload.taskId) {
        return policy.autoDispatchApprovedTasks
          ? null
          : '未授权自动派发已批准任务（autoDispatchApprovedTasks 关闭）'
      }
      return null
    case 'review_delivery':
      return policy.autoReviewInternalDeliveries
        ? null
        : '未授权自动验收内部交付（autoReviewInternalDeliveries 关闭）'
    case 'resolve_blocker': {
      if (!policy.autoRecoverFailedTasks) {
        return '未授权自动恢复失败任务（autoRecoverFailedTasks 关闭）'
      }
      const used = Math.max(0, Math.floor(ctx.recoveryAttemptsUsed ?? 0))
      if (used >= policy.maxRecoveryAttempts) {
        return `自动恢复次数已达上限（已用 ${used} / 上限 ${policy.maxRecoveryAttempts}）`
      }
      return null
    }
    case 'propose_plan_patch': {
      if (!policy.autoReprioritizePendingTasks) {
        return '未授权自动调整待处理计划（autoReprioritizePendingTasks 关闭）'
      }
      const addCount = action.payload.changes.filter((change) => change.type === 'add_task').length
      if (addCount > 0) {
        const used = Math.max(0, Math.floor(ctx.additionalTasksUsed ?? 0))
        if (used + addCount > policy.maxAdditionalTasks) {
          return `新增任务数超过上限（本次 +${addCount}，已用 ${used} / 上限 ${policy.maxAdditionalTasks}）`
        }
      }
      return null
    }
    case 'team_member_invite':
      return policy.autoTeamMemberLifecycle === true
        ? null
        : '未授权 Manager 自动组队增员（autoTeamMemberLifecycle 关闭）；禁止自动扩员，用户仍可手工增员与群内讨论'
    case 'team_member_deactivate':
      return policy.autoTeamMemberLifecycle === true
        ? null
        : '未授权 Manager 自动停用成员（autoTeamMemberLifecycle 关闭），请由用户手工处理成员状态'
    default:
      return null
  }
}

/**
 * 按指定档位判定。单独导出便于测试 ceo_confirm / host_gate 等后续新增档位，
 * 常规调用请使用 authorizeManagerAction。
 */
export function authorizeManagerActionForTier(
  tier: ManagerAuthorizationTier,
  policy: ManagerPolicy,
  envelope: ManagerActionEnvelope,
  ctx: ManagerAuthorizationContext = {}
): ManagerAuthorizationDecision {
  // ceo_confirm 与 host_gate 一律要求审批，不做任何自动放行
  if (tier === 'ceo_confirm' || tier === 'host_gate') {
    return {
      tier,
      allowed: false,
      outcome: 'approval_required',
      code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
      reason:
        tier === 'ceo_confirm'
          ? '该动作需要 CEO 明确确认，不得自动执行'
          : '该动作必须经过宿主门禁审批，不得自动执行'
    }
  }

  // 受保护操作永远不自动/预授权；request_approval 只是登记审批请求，不是执行受保护操作本身
  const protectedOps = collectProtectedOperations(ctx)
  if (protectedOps.length > 0 && envelope.action.kind !== 'request_approval') {
    return {
      tier,
      allowed: false,
      outcome: 'denied',
      code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
      reason: `受保护操作（${protectedOps
        .map((op) => MANAGER_PROTECTED_OPERATION_LABEL[op])
        .join('、')}）永远不在自动/预授权范围内，需要 CEO 明确批准`
    }
  }

  if (tier === 'auto') {
    return { tier, allowed: true, outcome: 'allowed' }
  }

  if (tier === 'pre_authorized') {
    const denial = preAuthorizedDenial(policy, envelope, ctx)
    if (denial !== null) {
      return {
        tier,
        allowed: false,
        outcome: 'denied',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: denial
      }
    }
    if (envelope.action.kind === 'propose_plan_patch' && ctx.planPatchApprovalReason) {
      return {
        tier,
        allowed: false,
        outcome: 'approval_required',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: ctx.planPatchApprovalReason
      }
    }
    return { tier, allowed: true, outcome: 'allowed' }
  }

  // 未知档位按最严格处理
  return {
    tier,
    allowed: false,
    outcome: 'approval_required',
    code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
    reason: `未知授权档位（${String(tier)}），一律要求人工确认`
  }
}

/** 判定一个管理动作在当前策略下是否允许自动执行 */
export function authorizeManagerAction(
  policy: ManagerPolicy,
  envelope: ManagerActionEnvelope,
  ctx: ManagerAuthorizationContext = {}
): ManagerAuthorizationDecision {
  const kind = envelope.action.kind as ManagerActionKind
  // 契约外的未知动作按 host_gate 处理：一律要求人工门禁
  const tier: ManagerAuthorizationTier = MANAGER_ACTION_TIER[kind] ?? 'host_gate'
  return authorizeManagerActionForTier(tier, policy, envelope, ctx)
}
