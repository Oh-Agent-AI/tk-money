import type { AdeStore } from '../db/store'
import { listAuditLogs } from '../db/analytics'
import { isBudgetClassGuardrailBlock } from '../guardrails/guardrail-engine'
import { RUNTIME_UNAVAILABLE_ERROR_PREFIX } from '../executor/task-executor'

/**
 * 蜂群调度 V0.2 包 B §5.2：什么算「项目级」失败（停止派发新任务，在跑的跑完）。
 *
 * 普通失败只影响任务自己和依赖它的任务，无关任务继续派发；只有这三类项目级事件才停止新派工：
 * - 引擎不可用或缺登录授权（`RUNTIME_UNAVAILABLE` 开头的执行器抛错）；
 * - 费用闸的预算类拒绝（见 guardrail-engine 的 isBudgetClassGuardrailBlock）；
 * - 连败熔断：连续 MAX_CONSECUTIVE_FAILED_TASKS 个不同的任务失败、期间没有任务成功。
 * CEO 暂停（isCancelled）由循环自己处理，不在这里。
 */

/** 连败熔断阈值：连续 3 个不同的任务失败、期间没有任务成功。同一个任务只计一次，任何任务完成就清零。 */
export const MAX_CONSECUTIVE_FAILED_TASKS = 3

/** 执行器抛错的原因是否表示引擎不可用或缺登录授权（项目级）。 */
export function isRuntimeUnavailableFailure(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.trimStart().startsWith(RUNTIME_UNAVAILABLE_ERROR_PREFIX)
}

function parseAuditMetadata(metadataJson: string | null | undefined): Record<string, unknown> | null {
  if (!metadataJson) return null
  try {
    const parsed: unknown = JSON.parse(metadataJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * 读这个任务最新一条 `guardrail_check` 审计：是拒绝且属于预算类就返回拒绝理由，否则 null。
 * 费用闸每次检查都写一条审计（guardrail-engine.ts 的 finalize），metadata 里带 approvalKind。
 */
export function latestBudgetClassGuardrailBlock(
  store: AdeStore,
  projectId: string,
  taskId: string
): string | null {
  const latest = listAuditLogs(store, projectId, 50, taskId).find(
    (entry) => entry.eventType === 'guardrail_check'
  )
  if (!latest || (latest.decision !== 'blocked' && latest.decision !== 'needs_you')) return null
  const meta = parseAuditMetadata(latest.metadataJson)
  const approvalKind = typeof meta?.approvalKind === 'string' ? meta.approvalKind : null
  if (!isBudgetClassGuardrailBlock({ reason: latest.reason, approvalKind })) return null
  return latest.reason ?? '费用闸预算类拦截'
}

/** 连败熔断是否已触发（failedTaskIds 是自上次成功以来失败过的不同任务）。 */
export function isConsecutiveFailureTrip(failedTaskIds: ReadonlySet<string>): boolean {
  return failedTaskIds.size >= MAX_CONSECUTIVE_FAILED_TASKS
}
