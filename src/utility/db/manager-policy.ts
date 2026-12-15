/**
 * Manager 项目级设置持久化（SPEC V1.1 §5）。
 *
 * 复用既有 app_settings 表，按项目存一条 JSON：key = manager_settings:<projectId>。
 * 默认 enabled=false、策略全关（最小权限）。任何解析失败或非法字段都退回最严格取值，
 * 绝不放宽权限。
 */
import { DEFAULT_MANAGER_POLICY, type ManagerPolicy } from '../../shared/manager-contracts'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export interface ManagerSettings {
  /** 是否让对话回合走 Manager 路径；关闭时保持既有意图分类路径 */
  enabled: boolean
  policy: ManagerPolicy
}

const KEY_PREFIX = 'manager_settings:'

export function managerSettingsKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId.trim()}`
}

function defaultSettings(): ManagerSettings {
  return { enabled: false, policy: { ...DEFAULT_MANAGER_POLICY } }
}

function asBoolean(value: unknown): boolean {
  return value === true
}

function asLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function parseSettings(raw: unknown): ManagerSettings {
  if (typeof raw !== 'string' || raw.trim() === '') return defaultSettings()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaultSettings()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return defaultSettings()
  const record = parsed as Record<string, unknown>
  const policyRaw =
    typeof record.policy === 'object' && record.policy !== null && !Array.isArray(record.policy)
      ? (record.policy as Record<string, unknown>)
      : {}
  return {
    enabled: asBoolean(record.enabled),
    policy: {
      autoDispatchApprovedTasks: asBoolean(policyRaw.autoDispatchApprovedTasks),
      autoReprioritizePendingTasks: asBoolean(policyRaw.autoReprioritizePendingTasks),
      autoReviewInternalDeliveries: asBoolean(policyRaw.autoReviewInternalDeliveries),
      autoRecoverFailedTasks: asBoolean(policyRaw.autoRecoverFailedTasks),
      maxRecoveryAttempts: asLimit(policyRaw.maxRecoveryAttempts),
      maxAdditionalTasks: asLimit(policyRaw.maxAdditionalTasks)
    }
  }
}

/** 读取项目级 Manager 设置；未配置或非法时返回默认最小权限 */
export function getManagerSettings(store: AdeStore, projectId: string): ManagerSettings {
  const id = projectId.trim()
  if (!id) return defaultSettings()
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
  patch: ManagerSettingsPatch
): ManagerSettings {
  const id = projectId.trim()
  if (!id) throw new Error('项目 id 不能为空')
  if (!store.getProject(id)) throw new Error(`项目不存在: ${id}`)

  const current = getManagerSettings(store, id)
  const mergedPolicy: ManagerPolicy = { ...current.policy, ...(patch.policy ?? {}) }
  const next: ManagerSettings = {
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    policy: {
      autoDispatchApprovedTasks: mergedPolicy.autoDispatchApprovedTasks === true,
      autoReprioritizePendingTasks: mergedPolicy.autoReprioritizePendingTasks === true,
      autoReviewInternalDeliveries: mergedPolicy.autoReviewInternalDeliveries === true,
      autoRecoverFailedTasks: mergedPolicy.autoRecoverFailedTasks === true,
      maxRecoveryAttempts: asLimit(mergedPolicy.maxRecoveryAttempts),
      maxAdditionalTasks: asLimit(mergedPolicy.maxAdditionalTasks)
    }
  }

  withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(managerSettingsKey(id), JSON.stringify(next), nowIso())
  })

  store.recordAudit({
    projectId: id,
    actor: 'ceo',
    action: 'manager.settings_updated',
    eventType: 'manager',
    decision: 'allowed',
    reason: `Manager 设置更新：enabled=${next.enabled}`,
    metadataJson: JSON.stringify(next)
  })

  return next
}
