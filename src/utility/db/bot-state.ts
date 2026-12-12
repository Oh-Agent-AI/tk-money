import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export interface BotStateRecord {
  projectId: string
  paused: boolean
  pendingPlanToken: string | null
  updatedAt: string
}

function rowToBotState(row: SqlRow): BotStateRecord {
  return {
    projectId: String(row.project_id),
    paused: Boolean(row.paused),
    pendingPlanToken: row.pending_plan_token == null ? null : String(row.pending_plan_token),
    updatedAt: String(row.updated_at)
  }
}

export function getBotState(store: AdeStore, projectId: string): BotStateRecord | null {
  const row = store.db
    .prepare('SELECT * FROM bot_state WHERE project_id = ?')
    .get(projectId) as SqlRow | undefined
  return row ? rowToBotState(row) : null
}

export function ensureBotState(store: AdeStore, projectId: string): BotStateRecord {
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO bot_state (project_id, paused, pending_plan_token, updated_at)
       VALUES (?, 0, NULL, ?)
       ON CONFLICT(project_id) DO NOTHING`
    )
    .run(projectId, now)
  return getBotState(store, projectId)!
}

export function setBotPaused(store: AdeStore, projectId: string, paused: boolean): BotStateRecord {
  ensureBotState(store, projectId)
  store.db
    .prepare('UPDATE bot_state SET paused = ?, updated_at = ? WHERE project_id = ?')
    .run(paused ? 1 : 0, nowIso(), projectId)
  return getBotState(store, projectId)!
}

export function setBotPendingPlanToken(
  store: AdeStore,
  projectId: string,
  token: string | null
): BotStateRecord {
  ensureBotState(store, projectId)
  store.db
    .prepare('UPDATE bot_state SET pending_plan_token = ?, updated_at = ? WHERE project_id = ?')
    .run(token, nowIso(), projectId)
  return getBotState(store, projectId)!
}
