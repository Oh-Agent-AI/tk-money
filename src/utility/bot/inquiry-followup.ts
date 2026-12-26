import type { AdeStore } from '../db/store'
import { enqueueManagerEvent } from '../db/manager-events'
import { canRetryInquiry, getObligationById, hasPendingDecision, obligationHasOpenWork } from '../db/manager-obligations'
import { getManagerSettings } from '../db/manager-policy'

const FOLLOWUP_DELAY = 15 * 60_000
export const INQUIRY_FOLLOWUP_PREFIX = 'inquiry_followup:'

export function inquiryFollowupCurrent(store: AdeStore, projectId: string, obligationId: string, turnId: string): boolean {
  const obligation = getObligationById(store, obligationId)
  return Boolean(obligation && obligation.projectId === projectId && obligation.state === 'needs_followup' &&
    !hasPendingDecision(store, obligation) && !obligationHasOpenWork(store, projectId, obligationId) &&
    canRetryInquiry(store, projectId, obligation.sourceMessageId, turnId))
}

/** 复用管家的周期扫描与事件收件箱。每个请求最多一次补提醒，不自动重发工作。 */
export function enqueueDueInquiryFollowups(store: AdeStore, projectId: string, nowMs = Date.now()): number {
  if (!getManagerSettings(store, projectId).enabled || store.getBotState(projectId)?.paused ||
    store.getProject(projectId)?.status === 'archived') return 0
  const cutoff = new Date(nowMs - FOLLOWUP_DELAY).toISOString()
  const rows = store.db.prepare(`
    SELECT o.id, w.id AS turnId, o.source_message_id AS sourceId, w.member_id AS memberId
    FROM manager_request_obligations o
    JOIN member_work_turns w ON w.project_id = o.project_id AND w.obligation_id = o.id
    JOIN manager_events e ON e.project_id = o.project_id AND e.event_id = 'member_turn_finished:' || w.id
    WHERE o.project_id = ? AND o.state = 'needs_followup' AND o.updated_at <= ?
      AND w.kind = 'inquiry' AND w.status = 'failed' AND e.status = 'processed' AND e.processed_at <= ?
      AND NOT EXISTS (SELECT 1 FROM manager_events prior WHERE prior.event_id = ? || o.id)
    ORDER BY o.updated_at, w.rowid DESC
  `).all(projectId, cutoff, cutoff, INQUIRY_FOLLOWUP_PREFIX) as Array<{
    id: string; turnId: string; sourceId: string; memberId: string
  }>
  const at = new Date(nowMs).toISOString()
  let count = 0
  for (const row of rows) {
    if (!inquiryFollowupCurrent(store, projectId, row.id, row.turnId)) continue
    const result = enqueueManagerEvent(store, projectId, {
      type: 'member_turn_finished', eventId: INQUIRY_FOLLOWUP_PREFIX + row.id,
      ref: row.turnId, occurredAt: at, stateVersion: 0
    }, {
      followup: true, obligationId: row.id, sourceMessageId: row.sourceId,
      turnId: row.turnId, memberId: row.memberId, kind: 'inquiry', outcome: 'failed'
    }, at)
    if (result.inserted) count++
  }
  return count
}
