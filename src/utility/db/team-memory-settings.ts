/**
 * D5-E E7-09 团队记忆设置（§7A.5）：存于既有 app_settings，不新增迁移。
 * 额外提炼、外发提炼、后台合并默认关闭；useLearnedMemory 可关闭且不关闭正式事实。
 */
import {
  TEAM_MEMORY_SETTINGS_DEFAULTS,
  type TeamMemorySettings
} from '../../shared/team-memory-contracts'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

const SETTINGS_KEY_PREFIX = 'team_memory_settings:'

function settingsKey(projectId: string): string {
  return `${SETTINGS_KEY_PREFIX}${projectId}`
}

function readRaw(store: AdeStore, key: string): Record<string, unknown> {
  const row = store.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | Pick<SqlRow, 'value'>
    | undefined
  if (!row || typeof row.value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(row.value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function writeRaw(store: AdeStore, key: string, value: unknown, now = nowIso()): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(key, JSON.stringify(value), now)
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function positiveIntOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback
}

export function normalizeTeamMemorySettings(raw: Partial<TeamMemorySettings> | Record<string, unknown>): TeamMemorySettings {
  const d = TEAM_MEMORY_SETTINGS_DEFAULTS
  const daily = raw.dailyModelCallLimit
  return {
    generateLearnedMemory: boolOr(raw.generateLearnedMemory, d.generateLearnedMemory),
    allowExternalExtraction: boolOr(raw.allowExternalExtraction, d.allowExternalExtraction),
    backgroundConsolidation: boolOr(raw.backgroundConsolidation, d.backgroundConsolidation),
    useLearnedMemory: boolOr(raw.useLearnedMemory, d.useLearnedMemory),
    paused: boolOr(raw.paused, d.paused),
    chatThresholdCount: positiveIntOr(raw.chatThresholdCount, d.chatThresholdCount),
    chatIdleMs: positiveIntOr(raw.chatIdleMs, d.chatIdleMs),
    dailyModelCallLimit:
      daily === null
        ? null
        : typeof daily === 'number' && Number.isFinite(daily) && daily >= 1
          ? Math.floor(daily)
          : d.dailyModelCallLimit,
    maxLearnedItems: positiveIntOr(raw.maxLearnedItems, d.maxLearnedItems),
    maxLearnedChars: positiveIntOr(raw.maxLearnedChars, d.maxLearnedChars),
    modelTimeoutMs: positiveIntOr(raw.modelTimeoutMs, d.modelTimeoutMs)
  }
}

export function getTeamMemorySettings(store: AdeStore, projectId: string): TeamMemorySettings {
  return normalizeTeamMemorySettings(readRaw(store, settingsKey(projectId)))
}

export function setTeamMemorySettings(
  store: AdeStore,
  projectId: string,
  patch: Partial<TeamMemorySettings>,
  now?: string
): TeamMemorySettings {
  if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
  const next = normalizeTeamMemorySettings({ ...getTeamMemorySettings(store, projectId), ...patch })
  writeRaw(store, settingsKey(projectId), next, now)
  return next
}

export function isTeamMemoryPaused(
  store: AdeStore,
  projectId: string,
  settings: TeamMemorySettings = getTeamMemorySettings(store, projectId)
): boolean {
  if (settings.paused) return true
  try {
    return store.getBotState(projectId)?.paused === true
  } catch {
    return false
  }
}

export { readRaw as readTeamMemoryAppJson, writeRaw as writeTeamMemoryAppJson }
