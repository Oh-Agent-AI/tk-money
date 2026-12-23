import type { DatabaseSync } from 'node:sqlite'
import { newId, nowIso, type SqlRow } from './store-shared'

export const CHAT_SEND_LEDGER_STATES = [
  'pending',
  'dispatched',
  'completed',
  'failed',
  'uncertain'
] as const

export type ChatSendLedgerState = (typeof CHAT_SEND_LEDGER_STATES)[number]

export interface ChatSendRequestRecord {
  id: string
  channel: string
  scope: string
  projectId: string
  clientRequestId: string
  payloadHash: string
  state: ChatSendLedgerState
  dispatchedAt: string | null
  turnId: string | null
  userRefId: string | null
  resultJson: string | null
  error: string | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface ChatSendRequestKey {
  channel: string
  scope: string
  projectId: string
  clientRequestId: string
}

export interface CreateChatSendRequestInput extends ChatSendRequestKey {
  payloadHash: string
  turnId?: string | null
  userRefId?: string | null
  now?: string
}

function rowToRecord(row: SqlRow): ChatSendRequestRecord {
  return {
    id: String(row.id),
    channel: String(row.channel),
    scope: String(row.scope),
    projectId: String(row.project_id),
    clientRequestId: String(row.client_request_id),
    payloadHash: String(row.payload_hash),
    state: String(row.state) as ChatSendLedgerState,
    dispatchedAt: row.dispatched_at == null ? null : String(row.dispatched_at),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    userRefId: row.user_ref_id == null ? null : String(row.user_ref_id),
    resultJson: row.result_json == null ? null : String(row.result_json),
    error: row.error == null ? null : String(row.error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at == null ? null : String(row.completed_at)
  }
}

export function getChatSendRequest(
  db: DatabaseSync,
  key: ChatSendRequestKey
): ChatSendRequestRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM chat_send_requests
       WHERE channel = ? AND scope = ? AND project_id = ? AND client_request_id = ?`
    )
    .get(key.channel, key.scope, key.projectId, key.clientRequestId) as SqlRow | undefined
  return row ? rowToRecord(row) : null
}

export function getChatSendRequestById(db: DatabaseSync, id: string): ChatSendRequestRecord | null {
  const row = db
    .prepare('SELECT * FROM chat_send_requests WHERE id = ?')
    .get(id) as SqlRow | undefined
  return row ? rowToRecord(row) : null
}

export function insertChatSendRequest(
  db: DatabaseSync,
  input: CreateChatSendRequestInput
): ChatSendRequestRecord {
  const id = newId('csr')
  const now = input.now ?? nowIso()
  db.prepare(
    `INSERT INTO chat_send_requests (
       id, channel, scope, project_id, client_request_id, payload_hash,
       state, dispatched_at, turn_id, user_ref_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`
  ).run(
    id,
    input.channel,
    input.scope,
    input.projectId,
    input.clientRequestId,
    input.payloadHash,
    input.turnId ?? null,
    input.userRefId ?? null,
    now,
    now
  )
  return getChatSendRequestById(db, id)!
}

export function resetChatSendRequestForRetry(db: DatabaseSync, id: string, now = nowIso()): void {
  db.prepare(
    `UPDATE chat_send_requests
     SET state = 'pending', error = NULL, updated_at = ?
     WHERE id = ? AND dispatched_at IS NULL AND state IN ('pending', 'failed')`
  ).run(now, id)
}

export function setChatSendRequestUserRef(
  db: DatabaseSync,
  id: string,
  userRefId: string,
  now = nowIso()
): void {
  db.prepare('UPDATE chat_send_requests SET user_ref_id = ?, updated_at = ? WHERE id = ?')
    .run(userRefId, now, id)
}

export function markChatSendRequestDispatched(
  db: DatabaseSync,
  id: string,
  now = nowIso()
): boolean {
  const result = db.prepare(
    `UPDATE chat_send_requests
     SET state = 'dispatched', dispatched_at = ?, updated_at = ?
     WHERE id = ? AND dispatched_at IS NULL AND state IN ('pending', 'failed')`
  ).run(now, now, id)
  return Number(result.changes) === 1
}

export function completeChatSendRequest(
  db: DatabaseSync,
  id: string,
  resultJson: string,
  now = nowIso()
): void {
  const result = db.prepare(
    `UPDATE chat_send_requests
     SET state = 'completed', result_json = ?, error = NULL, completed_at = ?, updated_at = ?
     WHERE id = ? AND state IN ('pending', 'dispatched', 'uncertain')`
  ).run(resultJson, now, now, id)
  if (Number(result.changes) !== 1) {
    throw new Error(`CHAT_SEND_COMPLETE_CONFLICT: chat send request ${id} is no longer active`)
  }
}

export function failChatSendRequestBeforeDispatch(
  db: DatabaseSync,
  id: string,
  error: string,
  now = nowIso()
): void {
  db.prepare(
    `UPDATE chat_send_requests
     SET state = 'failed', error = ?, updated_at = ?
     WHERE id = ? AND dispatched_at IS NULL AND state IN ('pending', 'failed')`
  ).run(error, now, id)
}

export function markChatSendRequestUncertain(
  db: DatabaseSync,
  id: string,
  error: string,
  now = nowIso()
): void {
  db.prepare(
    `UPDATE chat_send_requests
     SET state = 'uncertain', error = ?, updated_at = ?
     WHERE id = ? AND state != 'completed'`
  ).run(error, now, id)
}
