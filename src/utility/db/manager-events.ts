/**
 * Manager 事件收件箱（SPEC V1.1 §10）。
 *
 * - eventId 是主键：重复投递只保留第一条（去重）。
 * - pending 事件只被取走批处理；处理失败放回 pending，频控只延后不删除。
 * - 同项目并发由调用方（Manager 回合闸门）保证，表状态只是跨进程的投递记录。
 */
import type { ManagerEvent, ManagerEventType } from '../../shared/manager-contracts'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export type ManagerEventStatus = 'pending' | 'processing' | 'processed'

export interface ManagerEventRecord extends ManagerEvent {
  projectId: string
  payloadJson: string
  status: ManagerEventStatus
  turnId: string | null
  receivedAt: string
  processedAt: string | null
}

const MANAGER_EVENT_TYPES: ReadonlySet<string> = new Set([
  'ceo_request',
  'task_failed',
  'task_review_ready',
  'metric_updated'
])

function rowToManagerEvent(row: SqlRow): ManagerEventRecord {
  return {
    eventId: String(row.event_id),
    projectId: String(row.project_id),
    type: String(row.type) as ManagerEventType,
    ref: String(row.ref),
    occurredAt: String(row.occurred_at),
    stateVersion: Number(row.state_version),
    payloadJson: String(row.payload_json ?? '{}'),
    status: String(row.status) as ManagerEventStatus,
    turnId: row.turn_id == null ? null : String(row.turn_id),
    receivedAt: String(row.received_at),
    processedAt: row.processed_at == null ? null : String(row.processed_at)
  }
}

export function getManagerEvent(store: AdeStore, eventId: string): ManagerEventRecord | null {
  const row = store.db.prepare('SELECT * FROM manager_events WHERE event_id = ?').get(eventId) as
    | SqlRow
    | undefined
  return row ? rowToManagerEvent(row) : null
}

export interface EnqueueManagerEventResult {
  inserted: boolean
  duplicate: boolean
  record: ManagerEventRecord
}

/**
 * 投递一条事件。eventId 相同的重复投递不覆盖原记录，也不会重复唤醒。
 */
export function enqueueManagerEvent(
  store: AdeStore,
  projectId: string,
  event: ManagerEvent,
  payload?: unknown,
  at: string = nowIso()
): EnqueueManagerEventResult {
  if (!store.getProject(projectId)) {
    throw new Error(`项目不存在：${projectId}`)
  }
  if (!event.eventId || !event.eventId.trim()) throw new Error('事件缺少 eventId')
  if (!MANAGER_EVENT_TYPES.has(event.type)) throw new Error(`未知事件类型：${String(event.type)}`)
  if (!event.ref || !event.ref.trim()) throw new Error('事件缺少 ref')
  if (!Number.isFinite(event.stateVersion) || event.stateVersion < 0) {
    throw new Error('事件 stateVersion 必须是非负有限数字')
  }
  const existing = getManagerEvent(store, event.eventId)
  if (existing) {
    return { inserted: false, duplicate: true, record: existing }
  }
  store.db
    .prepare(
      `INSERT INTO manager_events (
         event_id, project_id, type, ref, occurred_at, state_version, payload_json,
         status, turn_id, received_at, processed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`
    )
    .run(
      event.eventId,
      projectId,
      event.type,
      event.ref,
      event.occurredAt,
      event.stateVersion,
      payload === undefined ? '{}' : JSON.stringify(payload),
      at
    )
  return { inserted: true, duplicate: false, record: getManagerEvent(store, event.eventId)! }
}

export function listPendingManagerEvents(
  store: AdeStore,
  projectId: string,
  limit: number = 100
): ManagerEventRecord[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const rows = store.db
    .prepare(
      `SELECT * FROM manager_events
        WHERE project_id = ? AND status = 'pending'
        ORDER BY occurred_at ASC, rowid ASC
        LIMIT ?`
    )
    .all(projectId, safeLimit) as SqlRow[]
  return rows.map(rowToManagerEvent)
}

export function countPendingManagerEvents(store: AdeStore, projectId: string): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM manager_events WHERE project_id = ? AND status = 'pending'")
    .get(projectId) as SqlRow
  return Number(row.n)
}

/** 最近一次成功批处理的完成时间，用于同项目唤醒频控（不是去重）。 */
export function getLastManagerEventProcessedAt(
  store: AdeStore,
  projectId: string
): string | null {
  const row = store.db
    .prepare(
      "SELECT MAX(processed_at) AS last_at FROM manager_events WHERE project_id = ? AND status = 'processed'"
    )
    .get(projectId) as SqlRow | undefined
  return row?.last_at == null ? null : String(row.last_at)
}

function updateEventStatuses(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[],
  sql: string,
  values: Array<string | number | null>
): void {
  if (eventIds.length === 0) return
  const statement = store.db.prepare(sql)
  for (const eventId of eventIds) {
    statement.run(...values, projectId, eventId)
  }
}

/** 把一批 pending 事件标记为 processing，并记录本次回合 id。 */
export function markManagerEventsProcessing(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[],
  turnId: string
): void {
  updateEventStatuses(
    store,
    projectId,
    eventIds,
    "UPDATE manager_events SET status = 'processing', turn_id = ?, processed_at = NULL WHERE project_id = ? AND event_id = ? AND status = 'pending'",
    [turnId]
  )
}

export function markManagerEventsProcessed(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[],
  at: string = nowIso()
): void {
  updateEventStatuses(
    store,
    projectId,
    eventIds,
    "UPDATE manager_events SET status = 'processed', processed_at = ? WHERE project_id = ? AND event_id = ? AND status = 'processing'",
    [at]
  )
}

export function resetManagerEventsToPending(
  store: AdeStore,
  projectId: string,
  eventIds: readonly string[]
): void {
  updateEventStatuses(
    store,
    projectId,
    eventIds,
    "UPDATE manager_events SET status = 'pending', turn_id = NULL WHERE project_id = ? AND event_id = ? AND status = 'processing'",
    []
  )
}
