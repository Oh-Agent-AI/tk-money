/**
 * OPT-4B：NeedsYouDrawer 持久化已读状态与按项目静音偏好。
 *
 * 复用 app_settings 持久化（与 CeoInboxPanel 的已读机制一致，不改写业务待办状态、不新增表迁移）。
 */
import type { AdeStore } from './store'
import { nowIso } from './store-shared'

const NEEDS_YOU_READ_KEY = 'needs_you_read_map'
const NEEDS_YOU_MUTED_PROJECTS_KEY = 'needs_you_muted_projects'
const MAX_READ_ENTRIES = 2000

export interface NeedsYouPreferences {
  /** key = `${projectId}:${itemId}` -> ISO 已读时间 */
  readMap: Record<string, string>
  /** 已静音的项目 ID 列表 */
  mutedProjectIds: string[]
}

function readAppSetting(store: AdeStore, key: string): string | null {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key) as { value?: string } | undefined
  return typeof row?.value === 'string' ? row.value : null
}

function writeAppSetting(store: AdeStore, key: string, value: string): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(key, value, nowIso())
}

export function getNeedsYouPreferences(store: AdeStore): NeedsYouPreferences {
  let readMap: Record<string, string> = {}
  const rawRead = readAppSetting(store, NEEDS_YOU_READ_KEY)
  if (rawRead) {
    try {
      const parsed = JSON.parse(rawRead) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
            readMap[k] = v
          }
        }
      }
    } catch {
      readMap = {}
    }
  }

  let mutedProjectIds: string[] = []
  const rawMuted = readAppSetting(store, NEEDS_YOU_MUTED_PROJECTS_KEY)
  if (rawMuted) {
    try {
      const parsed = JSON.parse(rawMuted) as unknown
      if (Array.isArray(parsed)) {
        mutedProjectIds = [...new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))]
      }
    } catch {
      mutedProjectIds = []
    }
  }

  return { readMap, mutedProjectIds }
}

/**
 * 标记一项或多项 NeedsYou 待办为已读；空数组也安全返回（幂等、不抛错）。
 */
export function markNeedsYouItemsRead(
  store: AdeStore,
  itemKeys: readonly string[],
  at: string = nowIso()
): NeedsYouPreferences {
  const current = getNeedsYouPreferences(store)
  const cleaned = itemKeys.map((k) => k.trim()).filter(Boolean)
  if (cleaned.length === 0) return current

  const nextMap: Record<string, string> = { ...current.readMap }
  for (const key of cleaned) {
    nextMap[key] = at
  }

  // 控制体量上限，按时间保留最新 MAX_READ_ENTRIES 条
  const entries = Object.entries(nextMap)
  const bounded =
    entries.length > MAX_READ_ENTRIES
      ? Object.fromEntries(
          entries
            .sort((a, b) => b[1].localeCompare(a[1]))
            .slice(0, MAX_READ_ENTRIES)
        )
      : nextMap

  writeAppSetting(store, NEEDS_YOU_READ_KEY, JSON.stringify(bounded))
  return { readMap: bounded, mutedProjectIds: current.mutedProjectIds }
}

/**
 * 切换按项目静音偏好；静音后抽屉默认折叠该项目条目，不改变底层待办状态。
 */
export function setNeedsYouProjectMuted(
  store: AdeStore,
  projectId: string,
  muted: boolean
): NeedsYouPreferences {
  const pid = projectId.trim()
  const current = getNeedsYouPreferences(store)
  if (!pid) return current

  const set = new Set(current.mutedProjectIds)
  if (muted) set.add(pid)
  else set.delete(pid)

  const mutedProjectIds = [...set].sort()
  writeAppSetting(store, NEEDS_YOU_MUTED_PROJECTS_KEY, JSON.stringify(mutedProjectIds))
  return { readMap: current.readMap, mutedProjectIds }
}
