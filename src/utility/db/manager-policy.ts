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
  /** 设置版本：每次写入加一；旧数据没有该字段时按 0 读 */
  revision: number
  /** 最后写入时间（ISO）；旧数据没有该字段时为空串 */
  updatedAt: string
}

const KEY_PREFIX = 'manager_settings:'

export function managerSettingsKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId.trim()}`
}

function defaultSettings(): ManagerSettings {
  return { enabled: false, policy: defaultPolicy(), revision: 0, updatedAt: '' }
}

/**
 * 持久化视角的默认策略：DEFAULT_MANAGER_POLICY 里的 autoTeamMemberLifecycle 是可选键
 * （兼容旧设置，缺省视为关闭），落库与读取统一补成显式 false，缺省语义不变。
 */
function defaultPolicy(): ManagerPolicy {
  return { ...DEFAULT_MANAGER_POLICY, autoTeamMemberLifecycle: false }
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
    revision: asRevision(record.revision),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    policy: {
      autoDispatchApprovedTasks: asBoolean(policyRaw.autoDispatchApprovedTasks),
      autoReprioritizePendingTasks: asBoolean(policyRaw.autoReprioritizePendingTasks),
      autoReviewInternalDeliveries: asBoolean(policyRaw.autoReviewInternalDeliveries),
      autoRecoverFailedTasks: asBoolean(policyRaw.autoRecoverFailedTasks),
      maxRecoveryAttempts: asLimit(policyRaw.maxRecoveryAttempts),
      maxAdditionalTasks: asLimit(policyRaw.maxAdditionalTasks),
      autoTeamMemberLifecycle: asBoolean(policyRaw.autoTeamMemberLifecycle)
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
      autoTeamMemberLifecycle: mergedPolicy.autoTeamMemberLifecycle === true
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
