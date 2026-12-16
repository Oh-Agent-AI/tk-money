/**
 * ADE-13/14 消费前门禁：版本、授权、依赖、预算、关闭状态。
 *
 * 每次从候选检查进入 manager_events 之前（以及 manager_event 被领取前的最后复核）
 * 都按当前状态重新读一遍，不相信候选创建时的快照。
 * - waiting=true：条件以后可能恢复（Manager 未启用、授权/预算/依赖暂缺），候选保留。
 * - waiting=false：终态阻塞（调度已停用、规则版本过期、工单关闭/版本过期等）。
 */
import { decideAutomationCost } from '../../shared/cost-authorization'
import { SCHEDULER_ALLOWED_SCOPES, type SchedulerCheckRecord } from '../../shared/scheduler-contracts'
import { getCostAuthorization } from '../db/cost-authorization'
import { getManagerSettings } from '../db/manager-policy'
import { getSchedule } from '../db/scheduler'
import { getWorkOrder } from '../db/work-orders'
import { automationSpendSummary } from '../bot/manager-cost-gate'
import type { AdeStore } from '../db/store'

export const SCHEDULER_GATE_CODES = {
  CHECK_NOT_ELIGIBLE: 'SCHEDULER_CHECK_NOT_ELIGIBLE',
  SCHEDULE_MISSING: 'SCHEDULER_SCHEDULE_MISSING',
  SCHEDULE_DISABLED: 'SCHEDULER_SCHEDULE_DISABLED',
  RULE_VERSION_STALE: 'SCHEDULER_RULE_VERSION_STALE',
  AUTHORIZATION_REVOKED: 'SCHEDULER_AUTHORIZATION_REVOKED',
  DEPENDENCY_UNMET: 'SCHEDULER_DEPENDENCY_UNMET',
  MANAGER_DISABLED: 'SCHEDULER_MANAGER_DISABLED',
  PROJECT_CLOSED: 'SCHEDULER_PROJECT_CLOSED',
  TARGET_MISSING: 'SCHEDULER_TARGET_MISSING',
  TARGET_CLOSED: 'SCHEDULER_TARGET_CLOSED',
  TARGET_VERSION_STALE: 'SCHEDULER_TARGET_VERSION_STALE',
  COST_NOT_AUTHORIZED: 'SCHEDULER_COST_NOT_AUTHORIZED',
  BUDGET_LIMIT_EXCEEDED: 'SCHEDULER_BUDGET_LIMIT_EXCEEDED',
  RUNTIME_NOT_BOUND: 'SCHEDULER_RUNTIME_NOT_BOUND'
} as const

export type SchedulerGateCode = (typeof SCHEDULER_GATE_CODES)[keyof typeof SCHEDULER_GATE_CODES]

export type SchedulerGateDecision =
  | { allowed: true; waiting: false; code: null; reason: null }
  | { allowed: false; waiting: boolean; code: SchedulerGateCode; reason: string }

function block(code: SchedulerGateCode, reason: string, waiting: boolean): SchedulerGateDecision {
  return { allowed: false, waiting, code, reason }
}

const ALLOWED_SCOPE_SET = new Set<string>(SCHEDULER_ALLOWED_SCOPES)

export function evaluateSchedulerCheckGate(
  store: AdeStore,
  check: SchedulerCheckRecord,
  nowMs: number = Date.now()
): SchedulerGateDecision {
  if (check.status !== 'candidate' && check.status !== 'queued') {
    return block(SCHEDULER_GATE_CODES.CHECK_NOT_ELIGIBLE, '检查状态不是 candidate/queued: ' + check.status, false)
  }
  if (!check.requiredScopes || check.requiredScopes.length === 0) {
    return block(SCHEDULER_GATE_CODES.AUTHORIZATION_REVOKED, '检查没有最小授权范围', false)
  }
  for (const scope of check.requiredScopes) {
    if (!ALLOWED_SCOPE_SET.has(scope)) {
      return block(SCHEDULER_GATE_CODES.AUTHORIZATION_REVOKED, '最小授权超出宿主白名单: ' + scope, false)
    }
  }

  const scheduleSources = check.sources.filter((source) => source.kind === 'schedule')
  let costLimitUsd: number | null = null
  for (const source of scheduleSources) {
    const schedule = getSchedule(store, source.sourceId)
    if (!schedule) {
      return block(SCHEDULER_GATE_CODES.SCHEDULE_MISSING, '调度已不存在: ' + source.sourceId, false)
    }
    if (!schedule.enabled) {
      return block(SCHEDULER_GATE_CODES.SCHEDULE_DISABLED, '调度已停用: ' + schedule.name, false)
    }
    if (source.ruleVersion !== undefined && source.ruleVersion !== schedule.ruleVersion) {
      return block(
        SCHEDULER_GATE_CODES.RULE_VERSION_STALE,
        `调度规则版本已从 ${source.ruleVersion} 变为 ${schedule.ruleVersion}，旧候选作废`,
        false
      )
    }
    if (check.ruleVersion !== schedule.ruleVersion && check.ruleVersion !== 0) {
      return block(
        SCHEDULER_GATE_CODES.RULE_VERSION_STALE,
        `检查记录的规则版本 ${check.ruleVersion} 与当前 ${schedule.ruleVersion} 不一致`,
        false
      )
    }
    // 最小授权只能缩小：当前调度必须有检查需要的全部 scope。
    for (const scope of check.requiredScopes) {
      if (!schedule.requiredScopes.includes(scope)) {
        return block(
          SCHEDULER_GATE_CODES.AUTHORIZATION_REVOKED,
          '调度的最小授权已撤销: ' + scope,
          false
        )
      }
    }
    costLimitUsd = costLimitUsd === null ? schedule.costLimitUsd : Math.min(costLimitUsd, schedule.costLimitUsd)
    for (const dependencyId of schedule.dependsOnScheduleIds) {
      const dependency = getSchedule(store, dependencyId)
      if (!dependency) {
        return block(SCHEDULER_GATE_CODES.DEPENDENCY_UNMET, '依赖的调度不存在: ' + dependencyId, true)
      }
      if (!dependency.enabled) {
        return block(SCHEDULER_GATE_CODES.DEPENDENCY_UNMET, '依赖的调度已停用: ' + dependency.name, true)
      }
      if (dependency.lastReceipt?.status !== 'consumed') {
        return block(
          SCHEDULER_GATE_CODES.DEPENDENCY_UNMET,
          `依赖调度尚未完成最近一次检查: ${dependency.name}（${dependency.lastReceipt?.status ?? '无回执'}）`,
          true
        )
      }
    }
  }

  const settings = getManagerSettings(store, check.projectId)
  if (!settings.enabled) {
    return block(SCHEDULER_GATE_CODES.MANAGER_DISABLED, 'Manager 未启用：候选保留为待办，不自动发起调用', true)
  }

  const project = store.getProject(check.projectId)
  if (!project) return block(SCHEDULER_GATE_CODES.PROJECT_CLOSED, '项目不存在', false)
  if (project.status === 'archived') {
    return block(SCHEDULER_GATE_CODES.PROJECT_CLOSED, '项目已归档，不再派工', false)
  }

  if (check.orderId !== null) {
    const order = getWorkOrder(store, check.orderId)
    if (!order) return block(SCHEDULER_GATE_CODES.TARGET_MISSING, '工单不存在: ' + check.orderId, false)
    if (order.projectId !== check.projectId) {
      return block(SCHEDULER_GATE_CODES.TARGET_MISSING, '工单不属于该项目', false)
    }
    if (order.state === 'closed' || order.state === 'cancelled') {
      return block(SCHEDULER_GATE_CODES.TARGET_CLOSED, '工单已关闭/取消: ' + order.state, false)
    }
    if (order.revision !== check.orderVersion) {
      return block(
        SCHEDULER_GATE_CODES.TARGET_VERSION_STALE,
        `工单版本已从 ${check.orderVersion} 变为 ${order.revision}，旧候选作废`,
        false
      )
    }
  }

  // 预算 / 授权：复用 Manager 模型调用的同一套费用授权规则，绝不在未确认计费方式时放行。
  const authorization = getCostAuthorization(store, check.projectId)
  const binding = store.getRuntimeBinding('coordinator', check.projectId)
  if (!binding || !binding.runtimeId) {
    return block(SCHEDULER_GATE_CODES.RUNTIME_NOT_BOUND, '没有可用的 Manager 运行时绑定', true)
  }
  const spend = automationSpendSummary(store, check.projectId)
  const decision = decideAutomationCost({
    authorization,
    runtimeId: binding.runtimeId,
    currency: authorization.currency,
    committedUsd: spend.committedUsd,
    needsReconciliation: spend.expiredCount > 0,
    subscriptionCallsToday: spend.subscriptionCallsToday
  })
  if (!decision.allowed) {
    return block(
      SCHEDULER_GATE_CODES.COST_NOT_AUTHORIZED,
      `费用门禁拒绝（${decision.code}）：${decision.reason}`,
      true
    )
  }
  const limit = costLimitUsd ?? 0
  if (decision.reserveUsd > limit) {
    return block(
      SCHEDULER_GATE_CODES.BUDGET_LIMIT_EXCEEDED,
      `本次调用需预占 $${decision.reserveUsd.toFixed(2)}，超过调度费用限制 $${limit.toFixed(2)}`,
      true
    )
  }

  return { allowed: true, waiting: false, code: null, reason: null }
}

export interface WorkOrderRecheckGateEvent {
  eventId: string
  projectId: string
  type: string
  ref: string
  stateVersion: number
}

/**
 * M5-E：状态触发的 work_order_recheck 事件在领取前的复核。
 * 复用 scheduler candidate 门禁的同一批当前状态检查：Manager 启用 / 项目未归档 / 工单未关闭 /
 * 运行时绑定存在 / 费用授权与上限（decideAutomationCost）。没有调度来源，所以没有
 * requiredScopes 白名单与 costLimitUsd；事件不是调度快照，也不按 orderVersion 做相等判定
 * （revision 变化后仍可处理；是否需要处理由确定性计划与 Manager 当前读取决定）。
 */
export function evaluateWorkOrderRecheckGate(
  store: AdeStore,
  event: WorkOrderRecheckGateEvent,
  _nowMs: number = Date.now()
): SchedulerGateDecision {
  if (event.type !== 'work_order_recheck') return { allowed: true, waiting: false, code: null, reason: null }
  const settings = getManagerSettings(store, event.projectId)
  if (!settings.enabled) {
    return block(SCHEDULER_GATE_CODES.MANAGER_DISABLED, 'Manager 未启用：事件保持 pending，不自动发起调用', true)
  }
  const project = store.getProject(event.projectId)
  if (!project) return block(SCHEDULER_GATE_CODES.PROJECT_CLOSED, '项目不存在', false)
  if (project.status === 'archived') {
    return block(SCHEDULER_GATE_CODES.PROJECT_CLOSED, '项目已归档，不再派工', false)
  }
  const order = getWorkOrder(store, event.ref)
  if (!order) return block(SCHEDULER_GATE_CODES.TARGET_MISSING, '工单不存在: ' + event.ref, false)
  if (order.projectId !== event.projectId) {
    return block(SCHEDULER_GATE_CODES.TARGET_MISSING, '工单不属于该项目', false)
  }
  if (order.state === 'closed' || order.state === 'cancelled') {
    return block(SCHEDULER_GATE_CODES.TARGET_CLOSED, '工单已关闭/取消: ' + order.state, false)
  }
  const authorization = getCostAuthorization(store, event.projectId)
  const binding = store.getRuntimeBinding('coordinator', event.projectId)
  if (!binding || !binding.runtimeId) {
    return block(SCHEDULER_GATE_CODES.RUNTIME_NOT_BOUND, '没有可用的 Manager 运行时绑定', true)
  }
  const spend = automationSpendSummary(store, event.projectId)
  const decision = decideAutomationCost({
    authorization,
    runtimeId: binding.runtimeId,
    currency: authorization.currency,
    committedUsd: spend.committedUsd,
    needsReconciliation: spend.expiredCount > 0,
    subscriptionCallsToday: spend.subscriptionCallsToday
  })
  if (!decision.allowed) {
    return block(
      SCHEDULER_GATE_CODES.COST_NOT_AUTHORIZED,
      `费用门禁拒绝（${decision.code}）：${decision.reason}`,
      true
    )
  }
  return { allowed: true, waiting: false, code: null, reason: null }
}
