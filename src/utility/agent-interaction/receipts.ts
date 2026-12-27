import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DurableEventRecord } from './event-bridge'

// Store only routing facts and a content digest. Never persist raw tool inputs or model text here.
export function receiptWriter(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT INTO agent_interaction_receipts
      (session_id, generation, event_id, seq, attempt_id, runtime_id, kind, event_digest)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM agent_interaction_receipts
      WHERE session_id = ? AND generation = ? AND seq >= ?
    )
    ON CONFLICT DO NOTHING
  `)
  const lookup = db.prepare(`
    SELECT host_seq FROM agent_interaction_receipts
    WHERE session_id = ? AND generation = ? AND event_id = ? AND seq = ? AND event_digest = ?
  `)
  return ({ sessionId, generation, eventId, seq, event }: Omit<DurableEventRecord, 'hostSeq'>, replayOnly = false) => {
    // A nested write could otherwise be acknowledged before its outer transaction rolls back.
    if ((db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false) throw new Error('cannot acknowledge within an open transaction')
    const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex')
    const result = !replayOnly && insert.run(sessionId, generation, eventId, seq, event.attemptId ?? null,
      event.runtimeId, event.kind, digest, sessionId, generation, seq)
    if (result && result.changes) return { hostSeq: Number(result.lastInsertRowid), deduplicated: false }
    const prior = lookup.get(sessionId, generation, eventId, seq, digest)
    if (!prior) throw new Error('conflicting or stale sidecar event')
    return { hostSeq: Number(prior.host_seq), deduplicated: true }
  }
}
