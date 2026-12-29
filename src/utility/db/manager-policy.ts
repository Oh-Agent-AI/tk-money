/**
 * Manager 项目级设置持久化（SPEC V1.1 §5；V1.5 Manager 能力默认解锁规格 §2.1）。
 *
 * 复用既有 app_settings 表，按项目存一条 JSON：key = manager_settings:<projectId>。
 * 产品默认（没有设置记录的项目）是「能力解锁」：启用 Manager、自动动作全开、
 * 恢复 3 次 / 新增任务 20 个。保存过设置的项目严格按存值；记录损坏、项目归属无效、
 * 非法字段一律退回最小权限（全关、上限 0），绝不放宽权限。
 */
import { DEFAULT_MANAGER_POLICY, type ManagerPolicy } from '../../shared/manager-contracts'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

/** 产品默认：Manager 对新项目与从未保存过设置的项目默认启用（用户 2026-12-25 决定） */
export const DEFAULT_MANAGER_ENABLED = true
/** 产品默认的自动恢复次数上限：防失控护栏而不是权限限制，CEO 调成 0 即关闭自动恢复 */
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 3
/** 产品默认的计划补丁累计新增任务数上限：防失控护栏，CEO 调成 0 即不能新增任务 */
export const DEFAULT_MAX_ADDITIONAL_TASKS = 20
/** 产品默认的 Project Loop 并发上限（蜂群调度包 B）：同时执行的正式任务数，默认 2，真机实测后再调 */
export const DEFAULT_MAX_CONCURRENT_TASK_RUNS = 2
/** 并发上限的合法范围：超出夹到边界（0 → 1、10 → 8），不回默认值 */
export const MIN_MAX_CONCURRENT_TASK_RUNS = 1
export const MAX_MAX_CONCURRENT_TASK_RUNS = 8

/**
 * 并发上限的读取规则（蜂群调度包 B）：取整；不是有限数（含 NaN、Infinity、缺键）按产品默认；
 * 超出 1–8 夹到边界。最小权限回落不是在这里给 1，而是 minimalPermissionSettings 显式带 1。
 */
export function normalizeMaxConcurrentTaskRuns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_TASK_RUNS
  const floored = Math.floor(value)
  if (floored < MIN_MAX_CONCURRENT_TASK_RUNS) return MIN_MAX_CONCURRENT_TASK_RUNS
  if (floored > MAX_MAX_CONCURRENT_TASK_RUNS) return MAX_MAX_CONCURRENT_TASK_RUNS
  return floored
}

export interface ManagerSettings {
  /** 是否让对话回合走 Manager 路径；关闭时保持既有意图分类路径 */
  enabled: boolean
  policy: ManagerPolicy
  /** 设置版本：每次写入加一；旧数据没有该字段时按 0 读 */
  revision: number
  /** 最后写入时间（ISO）；旧数据没有该字段时为空串 */
  updatedAt: string
}

const KEY_PREFIX = 'manager_settings:'

export function managerSettingsKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId.trim()}`
}

/** 产品默认策略：自动动作开关全开（含计划自动确认与任务级改派/取消），上限取正数（规格 §2.1；并发上限默认 2 见蜂群调度包 B） */
export function defaultManagerPolicy(): ManagerPolicy {
  return {
    autoDispatchApprovedTasks: true,
    autoReprioritizePendingTasks: true,
    autoReviewInternalDeliveries: true,
    autoRecoverFailedTasks: true,
    maxRecoveryAttempts: DEFAULT_MAX_RECOVERY_ATTEMPTS,
    maxAdditionalTasks: DEFAULT_MAX_ADDITIONAL_TASKS,
    autoTeamMemberLifecycle: true,
    autoConfirmPlan: true,
    autoReassignTasks: true,
    autoCancelTasks: true,
    autoWriteMemory: true,
    autoCreateLightweightTasks: false,
    maxConcurrentTaskRuns: DEFAULT_MAX_CONCURRENT_TASK_RUNS
  }
}

function defaultSettings(): ManagerSettings {
  return { enabled: DEFAULT_MANAGER_ENABLED, policy: defaultManagerPolicy(), revision: 0, updatedAt: '' }
}

/**
 * 最小权限设置：记录损坏、项目归属无效时退回这里。不要改成调用 defaultSettings()——
 * 那是产品默认（能力解锁），损坏记录绝不放宽权限（规格 §2.1 / §2.4.6）。
 */
function minimalPermissionSettings(): ManagerSettings {
  return {
    enabled: false,
    policy: {
      ...DEFAULT_MANAGER_POLICY,
      autoTeamMemberLifecycle: false,
      autoConfirmPlan: false,
      autoReassignTasks: false,
      autoCancelTasks: false,
      autoWriteMemory: false,
      autoCreateLightweightTasks: false,
      // 蜂群调度包 B：记录损坏、项目归属无效时并发上限回到今天的逐个执行（基底缺键由这里显式给 1）
      maxConcurrentTaskRuns: 1
    },
    revision: 0,
    updatedAt: ''
  }
}

function asBoolean(value: unknown): boolean {
  return value === true
}

function asLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function asRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

function parseSettings(raw: unknown): ManagerSettings {
  if (typeof raw !== 'string' || raw.trim() === '') return minimalPermissionSettings()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return minimalPermissionSettings()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return minimalPermissionSettings()
  const record = parsed as Record<string, unknown>
  const policyRaw =
    typeof record.policy === 'object' && record.policy !== null && !Array.isArray(record.policy)
      ? (record.policy as Record<string, unknown>)
      : null
  const base = {
    enabled: asBoolean(record.enabled),
    revision: asRevision(record.revision),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : ''
  }
  if (!policyRaw) {
    // policy 容器非法（数组、字符串等）时整个策略按最小权限；enabled 仍按存值（规格 §2.1）
    return { ...base, policy: minimalPermissionSettings().policy }
  }
  return {
    ...base,
    policy: {
      // 保存过设置的项目严格按存值：布尔以外一律视为关闭、上限取 0（updateManagerSettings 每次写整行，旧记录这些键都有存值）
      autoDispatchApprovedTasks: asBoolean(policyRaw.autoDispatchApprovedTasks),
      autoReprioritizePendingTasks: asBoolean(policyRaw.autoReprioritizePendingTasks),
      autoReviewInternalDeliveries: asBoolean(policyRaw.autoReviewInternalDeliveries),
      autoRecoverFailedTasks: asBoolean(policyRaw.autoRecoverFailedTasks),
      maxRecoveryAttempts: asLimit(policyRaw.maxRecoveryAttempts),
      maxAdditionalTasks: asLimit(policyRaw.maxAdditionalTasks),
      // 组队包之前写不进记录，旧记录缺这个键只说明 CEO 当时没有机会表态：缺键读作开启（规格 §2.1）
      autoTeamMemberLifecycle:
        policyRaw.autoTeamMemberLifecycle === undefined
          ? true
          : asBoolean(policyRaw.autoTeamMemberLifecycle),
      // 计划自动确认（V1.5）：同理，旧记录缺这个键读作默认开启；损坏记录已在上面整体回落最小权限
      autoConfirmPlan:
        policyRaw.autoConfirmPlan === undefined ? true : asBoolean(policyRaw.autoConfirmPlan),
      // 任务级改派（V1.5 运行控制）：同理，旧记录缺这个键读作默认开启
      autoReassignTasks:
        policyRaw.autoReassignTasks === undefined ? true : asBoolean(policyRaw.autoReassignTasks),
      // 任务级取消（V1.5 运行控制）：同理，旧记录缺这个键读作默认开启
      autoCancelTasks:
        policyRaw.autoCancelTasks === undefined ? true : asBoolean(policyRaw.autoCancelTasks),
      // 管家写记忆（V1.5）：同理，旧记录缺这个键读作默认开启
      autoWriteMemory:
        policyRaw.autoWriteMemory === undefined ? true : asBoolean(policyRaw.autoWriteMemory),
      // PEU V0.2：首轮一律默认关闭（缺键读作 false，仅显式设为 true 的试点项目开启）
      autoCreateLightweightTasks:
        policyRaw.autoCreateLightweightTasks === undefined
          ? false
          : asBoolean(policyRaw.autoCreateLightweightTasks),
      // 蜂群调度包 B：同理，旧记录缺这个键读作产品默认 2；存值按夹取规则收进 1–8
      maxConcurrentTaskRuns:
        policyRaw.maxConcurrentTaskRuns === undefined
          ? DEFAULT_MAX_CONCURRENT_TASK_RUNS
          : normalizeMaxConcurrentTaskRuns(policyRaw.maxConcurrentTaskRuns)
    }
  }
}

/**
 * 读取项目级 Manager 设置。
 * 没有设置记录的项目返回产品默认（启用、全开、上限 3/20）；projectId 为空或项目不存在
 * 返回最小权限——归属无效时不给默认能力，保持既有门禁行为（规格 §2.1 / A7）。
 */
export function getManagerSettings(store: AdeStore, projectId: string): ManagerSettings {
  const id = projectId.trim()
  if (!id || !store.getProject(id)) return minimalPermissionSettings()
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(managerSettingsKey(id)) as SqlRow | undefined
  if (!row) return defaultSettings()
  return parseSettings(row.value)
}

export interface ManagerSettingsPatch {
  enabled?: boolean
  policy?: Partial<ManagerPolicy>
}

/** 更新项目级 Manager 设置（由 CEO 设置，Manager 不得自授） */
export function updateManagerSettings(
  store: AdeStore,
  projectId: string,
  patch: ManagerSettingsPatch,
  options?: { recordAudit?: boolean }
): ManagerSettings {
  const id = projectId.trim()
  if (!id) throw new Error('项目 id 不能为空')
  if (!store.getProject(id)) throw new Error(`项目不存在: ${id}`)

  const current = getManagerSettings(store, id)
  const mergedPolicy: ManagerPolicy = { ...current.policy, ...(patch.policy ?? {}) }
  const updatedAt = nowIso()
  const next: ManagerSettings = {
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    revision: current.revision + 1,
    updatedAt,
    policy: {
      autoDispatchApprovedTasks: mergedPolicy.autoDispatchApprovedTasks === true,
      autoReprioritizePendingTasks: mergedPolicy.autoReprioritizePendingTasks === true,
      autoReviewInternalDeliveries: mergedPolicy.autoReviewInternalDeliveries === true,
      autoRecoverFailedTasks: mergedPolicy.autoRecoverFailedTasks === true,
      maxRecoveryAttempts: asLimit(mergedPolicy.maxRecoveryAttempts),
      maxAdditionalTasks: asLimit(mergedPolicy.maxAdditionalTasks),
      autoTeamMemberLifecycle: mergedPolicy.autoTeamMemberLifecycle === true,
      autoConfirmPlan: mergedPolicy.autoConfirmPlan === true,
      autoReassignTasks: mergedPolicy.autoReassignTasks === true,
      autoCancelTasks: mergedPolicy.autoCancelTasks === true,
      autoWriteMemory: mergedPolicy.autoWriteMemory === true,
      autoCreateLightweightTasks: mergedPolicy.autoCreateLightweightTasks === true,
      maxConcurrentTaskRuns: normalizeMaxConcurrentTaskRuns(mergedPolicy.maxConcurrentTaskRuns)
    }
  }

  withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(managerSettingsKey(id), JSON.stringify(next), updatedAt)
  })

  if (options?.recordAudit !== false) {
    store.recordAudit({
      projectId: id,
      actor: 'ceo',
      action: 'manager.settings_updated',
      eventType: 'manager',
      decision: 'allowed',
      reason: `Manager 设置更新：enabled=${next.enabled}（v${next.revision}）`,
      metadataJson: JSON.stringify(next)
    })
  }

  return next
}
