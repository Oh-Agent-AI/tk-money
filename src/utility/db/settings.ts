import { DEFAULT_APP_SETTINGS, type AppSettings } from '../../shared/contracts'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

// ==================== 应用设置（app_settings 表） ====================
//
// 存应用级开关（Agent 自动起名、换会话前整理对话摘要），缺省值均为 true。

const SETTING_KEYS: ReadonlyArray<keyof AppSettings> = ['agentAutoName', 'botSummarize']

function parseBooleanSetting(raw: unknown, fallback: boolean): boolean {
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1') return true
  if (normalized === 'false' || normalized === '0') return false
  return fallback
}

export function getAppSettings(store: AdeStore): AppSettings {
  const rows = store.db.prepare('SELECT key, value FROM app_settings').all() as SqlRow[]
  const map = new Map<string, unknown>()
  for (const row of rows) {
    map.set(String(row.key), row.value)
  }
  return {
    agentAutoName: parseBooleanSetting(
      map.get('agentAutoName'),
      DEFAULT_APP_SETTINGS.agentAutoName
    ),
    botSummarize: parseBooleanSetting(
      map.get('botSummarize'),
      DEFAULT_APP_SETTINGS.botSummarize
    )
  }
}

export function updateAppSettings(
  store: AdeStore,
  patch: Partial<AppSettings>
): AppSettings {
  const now = nowIso()
  withTransaction(store, () => {
    const stmt = store.db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    for (const key of SETTING_KEYS) {
      const value = patch[key]
      if (typeof value === 'boolean') {
        stmt.run(key, value ? 'true' : 'false', now)
      }
    }
  })
  return getAppSettings(store)
}
