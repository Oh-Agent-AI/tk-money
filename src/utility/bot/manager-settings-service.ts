/**
 * Manager 设置的读写视图、乐观并发与前后差异审计（TK-Money V1.3 INT-11A）。
 *
 * 持久化仍在 db/manager-policy.ts（app_settings 的 manager_settings:<projectId> JSON）。
 * 这里只做：按项目聚合视图（费用授权、运行时缓存、待人工恢复事件）、
 * expectedRevision 校验、以及写入时的一条 before/after 审计。
 */
import { z } from 'zod'
import type {
  ManagerCostSpendView,
  ManagerManualEventView,
  ManagerRuntimeBindingView,
  ManagerSettingsPatch,
  ManagerSettingsState,
  ManagerSettingsView
} from '../../shared/manager-contracts'
import { listRuntimeBindings } from '../db/agent-runs'
import { getCostAuthorization } from '../db/cost-authorization'
import {
  DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS,
  listManagerEventAttempts,
  listManagerEventsNeedingManual,
  type ManagerEventRecord
} from '../db/manager-events'
import { getManagerSettings, updateManagerSettings, type ManagerSettings } from '../db/manager-policy'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import { getCachedRuntimeDetection } from '../runtime/cli-detector'
import { automationSpendSummary } from './manager-cost-gate'

const booleanPatch = z.boolean().optional()
const limitPatch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()

/** Manager 策略补丁的 zod 校验（未知字段与非法取值一律拒绝）。 */
export const managerSettingsPolicyPatchSchema = z
  .object({
    autoDispatchApprovedTasks: booleanPatch,
    autoReprioritizePendingTasks: booleanPatch,
    autoReviewInternalDeliveries: booleanPatch,
    autoRecoverFailedTasks: booleanPatch,
    maxRecoveryAttempts: limitPatch,
    maxAdditionalTasks: limitPatch,
    autoTeamMemberLifecycle: booleanPatch,
    autoConfirmPlan: booleanPatch,
    autoReassignTasks: booleanPatch,
    autoCancelTasks: booleanPatch,
    autoWriteMemory: booleanPatch,
    autoCreateLightweightTasks: booleanPatch,
    // 蜂群调度包 B：并发上限 1–8；超出范围不在这里拒绝，读取方按夹取规则收进边界
    maxConcurrentTaskRuns: limitPatch
  })
  .strict()

export const managerSettingsPatchSchema = z
  .object({
    enabled: booleanPatch,
    policy: managerSettingsPolicyPatchSchema.optional()
  })
  .strict()

/** settings:update 的 IPC 入参校验。 */
export const managerSettingsUpdateSchema = z
  .object({
    projectId: z.string().trim().min(1).max(200),
    expectedRevision: z.number().int().nonnegative(),
    patch: managerSettingsPatchSchema
  })
  .strict()

/** 人工恢复事件的 IPC 入参校验。 */
export const managerEventRetrySchema = z
  .object({
    projectId: z.string().trim().min(1).max(200),
    eventId: z.string().trim().min(1).max(300)
  })
  .strict()

export type ManagerSettingsUpdateParsed = z.infer<typeof managerSettingsUpdateSchema>

/** 乐观并发失败：设置已被其他窗口修改，界面保留草稿并提示刷新。 */
export class ManagerSettingsRevisionConflictError extends Error {
  readonly code = 'MANAGER_SETTINGS_REVISION_CONFLICT'
  readonly expectedRevision: number
  readonly currentRevision: number

  constructor(expectedRevision: number, currentRevision: number) {
    super(
      `设置已被其他窗口修改，请刷新后重试（预期版本 ${expectedRevision}，当前版本 ${currentRevision}）`
    )
    this.name = 'ManagerSettingsRevisionConflictError'
    this.expectedRevision = expectedRevision
    this.currentRevision = currentRevision
  }
}

/** 一条设置的字段级差异（用于审计 metadata 与测试核对）。 */
export interface ManagerSettingsChange {
  field: string
  before: unknown
  after: unknown
}

export function toManagerSettingsState(settings: ManagerSettings): ManagerSettingsState {
  return {
    enabled: settings.enabled,
    policy: { ...settings.policy },
    revision: settings.revision,
    updatedAt: settings.updatedAt
  }
}

/** 前后差异：只列出真正变化的字段，before/after 保留原值。 */
export function diffManagerSettings(
  before: ManagerSettingsState,
  after: ManagerSettingsState
): ManagerSettingsChange[] {
  const changes: ManagerSettingsChange[] = []
  if (before.enabled !== after.enabled) {
    changes.push({ field: 'enabled', before: before.enabled, after: after.enabled })
  }
  const keys = Object.keys(after.policy) as Array<keyof typeof after.policy>
  for (const key of keys) {
    if (before.policy[key] !== after.policy[key]) {
      changes.push({
        field: `policy.${key}`,
        before: before.policy[key],
        after: after.policy[key]
      })
    }
  }
  return changes
}

function auditSnapshot(settings: ManagerSettingsState): Record<string, unknown> {
  return {
    revision: settings.revision,
    updatedAt: settings.updatedAt,
    enabled: settings.enabled,
    policy: { ...settings.policy }
  }
}

function describeChanges(changes: readonly ManagerSettingsChange[]): string {
  if (changes.length === 0) return '无字段变化'
  return changes.map((change) => `${change.field}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`).join('；')
}

function latestSettingsActor(store: AdeStore, projectId: string): string | null {
  const row = store.db
    .prepare(
      `SELECT actor FROM audit_logs
        WHERE project_id = ? AND action = 'manager.settings_updated'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(projectId) as { actor?: unknown } | undefined
  return row && typeof row.actor === 'string' && row.actor.trim() ? row.actor : null
}

export function toManagerManualEventView(store: AdeStore, record: ManagerEventRecord): ManagerManualEventView {
  const attempts = listManagerEventAttempts(store, record.eventId)
  const latest = attempts.length > 0 ? attempts[attempts.length - 1] : null
  return {
    eventId: record.eventId,
    type: record.type,
    ref: record.ref,
    attemptCount: record.attemptCount,
    maxAttempts: DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS,
    lastError: record.lastError,
    occurredAt: record.occurredAt,
    receivedAt: record.receivedAt,
    nextAttemptAt: record.nextAttemptAt,
    latestAttemptAt: latest ? (latest.endedAt ?? latest.startedAt) : null
  }
}

/** 当前项目所有仍需人工恢复（needs_manual）的 Manager 事件。 */
export function listManagerManualEvents(store: AdeStore, projectId: string): ManagerManualEventView[] {
  const id = projectId.trim()
  if (!id) throw new Error('项目 id 不能为空')
  if (!store.getProject(id)) throw new Error(`项目不存在: ${id}`)
  return listManagerEventsNeedingManual(store, id).map((record) => toManagerManualEventView(store, record))
}

function toRuntimeBindingViews(store: AdeStore, projectId: string): ManagerRuntimeBindingView[] {
  const cached = getCachedRuntimeDetection()
  const probeById = new Map(cached?.runtimes.map((runtime) => [runtime.id, runtime]) ?? [])
  return listRuntimeBindings(store, projectId).map((binding) => {
    const probe = probeById.get(binding.runtimeId) ?? null
    return {
      binding,
      probe,
      probedAt: cached?.probedAt ?? '',
      lastRealRun: probe?.lastRealRun ?? null
    }
  })
}

/**
 * 设置页一次读取的服务端快照。
 * 运行时信息只读 cli-detector 的探测缓存（不重新探测），费用占用只读不预占。
 */
export function readManagerSettingsView(store: AdeStore, projectId: string): ManagerSettingsView {
  const id = projectId.trim()
  if (!id) throw new Error('项目 id 不能为空')
  if (!store.getProject(id)) throw new Error(`项目不存在: ${id}`)
  const settings = getManagerSettings(store, id)
  const state = toManagerSettingsState(settings)
  const cached = getCachedRuntimeDetection()
  const spend = automationSpendSummary(store, id)
  const costSpend: ManagerCostSpendView = {
    committedUsd: spend.committedUsd,
    reservedUsd: spend.reservedUsd,
    settledUsd: spend.settledUsd,
    expiredCount: spend.expiredCount,
    subscriptionCallsToday: spend.subscriptionCallsToday
  }
  return {
    projectId: id,
    settings: state,
    revision: settings.revision,
    updatedAt: settings.updatedAt,
    lastModifiedBy: latestSettingsActor(store, id),
    costAuthorization: getCostAuthorization(store, id),
    costSpend,
    runtimeBindings: toRuntimeBindingViews(store, id),
    runtimes: cached?.runtimes ?? [],
    runtimesProbedAt: cached?.probedAt ?? '',
    needsManualEvents: listManagerEventsNeedingManual(store, id).map((record) =>
      toManagerManualEventView(store, record)
    )
  }
}

export interface UpdateManagerSettingsCheckedOptions {
  expectedRevision: number
  actor: string
}

/**
 * 带版本校验的设置更新：expectedRevision 不一致时抛错且不写入；
 * 一致时在同一事务内调用 updateManagerSettings（版本 +1）并写一条带 before/after 的审计。
 * 返回写入后的完整设置视图（供界面刷新版本与摘要）。
 */
export function updateManagerSettingsChecked(
  store: AdeStore,
  projectId: string,
  patch: ManagerSettingsPatch,
  options: UpdateManagerSettingsCheckedOptions
): ManagerSettingsView {
  const parsed = managerSettingsUpdateSchema.parse({
    projectId,
    expectedRevision: options?.expectedRevision,
    patch
  })
  const actor = typeof options?.actor === 'string' ? options.actor.trim() : ''
  if (!actor) throw new Error('修改人不能为空')
  if (actor.length > 80) throw new Error('修改人过长')

  return withTransaction(store, () => {
    if (!store.getProject(parsed.projectId)) throw new Error(`项目不存在: ${parsed.projectId}`)
    const before = toManagerSettingsState(getManagerSettings(store, parsed.projectId))
    if (before.revision !== parsed.expectedRevision) {
      throw new ManagerSettingsRevisionConflictError(parsed.expectedRevision, before.revision)
    }
    const updated = updateManagerSettings(store, parsed.projectId, parsed.patch, { recordAudit: false })
    const after = toManagerSettingsState(updated)
    const changes = diffManagerSettings(before, after)
    store.recordActivity({
      projectId: parsed.projectId,
      actor,
      action: 'manager.settings_updated',
      eventType: 'manager_settings',
      reason: `Manager 设置更新（v${after.revision}）：${describeChanges(changes)}`,
      before: auditSnapshot(before),
      after: auditSnapshot(after),
      metadata: {
        expectedRevision: parsed.expectedRevision,
        revision: after.revision,
        changes
      }
    })
    return readManagerSettingsView(store, parsed.projectId)
  })
}
