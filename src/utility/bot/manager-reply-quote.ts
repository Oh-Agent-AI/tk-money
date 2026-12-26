import type { ManagerEventRecord } from '../db/manager-events'
import { findManagerActionRecord } from '../db/manager-state'
import { getMemberWorkTurn } from '../db/member-work-turns'
import type { AdeStore } from '../db/store'

function teamMessageExists(store: AdeStore, projectId: string, messageId: string): boolean {
  const row = store.db
    .prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?')
    .get(messageId, projectId) as { id?: string } | undefined
  return Boolean(row?.id)
}

function teamMessageIdForBotUser(store: AdeStore, projectId: string, botUserMessageId: string): string | null {
  const row = store.db
    .prepare(
      `SELECT id FROM team_messages
        WHERE project_id = ? AND source_id = ? AND source_kind = 'message'
        ORDER BY seq ASC LIMIT 1`
    )
    .get(projectId, botUserMessageId) as { id?: string } | undefined
  return row?.id ? String(row.id) : null
}

function teamMessageIdFromCeoTurn(store: AdeStore, projectId: string, turnId: string | null): string | null {
  if (!turnId || !turnId.startsWith('mgr_ceo_')) return null
  const botUserMessageId = turnId.slice('mgr_ceo_'.length).trim()
  if (!botUserMessageId) return null
  return teamMessageIdForBotUser(store, projectId, botUserMessageId)
}

function quoteFromMemberWorkTurn(store: AdeStore, projectId: string, turnId: string): string | null {
  const turn = getMemberWorkTurn(store, turnId)
  if (!turn || turn.projectId !== projectId || !turn.managerActionId) return null
  const record = findManagerActionRecord(store, projectId, turn.managerActionId)
  return teamMessageIdFromCeoTurn(store, projectId, record?.turnId ?? null)
}

function quoteFromTask(store: AdeStore, projectId: string, taskId: string): string | null {
  const rows = store.db
    .prepare(
      `SELECT manager_action_id FROM member_work_turns
        WHERE project_id = ? AND task_id = ? AND manager_action_id IS NOT NULL
        ORDER BY created_at ASC`
    )
    .all(projectId, taskId) as Array<{ manager_action_id?: string | null }>
  for (const row of rows) {
    const actionId = row.manager_action_id ? String(row.manager_action_id) : ''
    if (!actionId) continue
    const record = findManagerActionRecord(store, projectId, actionId)
    const quoted = teamMessageIdFromCeoTurn(store, projectId, record?.turnId ?? null)
    if (quoted) return quoted
  }
  const ledger = store.db
    .prepare(
      `SELECT turn_id FROM manager_action_ledger
        WHERE project_id = ? AND target_ref = ?
          AND action_kind IN ('dispatch_task', 'assign_member_work', 'delegate_member_work', 'review_delivery',
            'resolve_blocker', 'reassign_task', 'cancel_task')
        ORDER BY created_at ASC`
    )
    .all(projectId, taskId) as Array<{ turn_id?: string | null }>
  for (const row of ledger) {
    const quoted = teamMessageIdFromCeoTurn(store, projectId, row.turn_id == null ? null : String(row.turn_id))
    if (quoted) return quoted
  }
  return null
}

/** 解析 Manager 本回合应引用的用户群消息：CEO 请求用当前源消息，结果汇报追溯到原请求。 */
export function resolveManagerReplyQuoteId(
  store: AdeStore,
  projectId: string,
  input: {
    teamSourceMessageId?: string | null
    events?: readonly Pick<ManagerEventRecord, 'type' | 'ref'>[]
  } = {}
): string | null {
  const sourceId = input.teamSourceMessageId?.trim() || null
  if (sourceId && teamMessageExists(store, projectId, sourceId)) return sourceId

  for (const event of input.events ?? []) {
    if (event.type === 'ceo_request') {
      const quoted = teamMessageIdForBotUser(store, projectId, event.ref)
      if (quoted) return quoted
    }
    if (event.type === 'member_turn_finished') {
      const quoted = quoteFromMemberWorkTurn(store, projectId, event.ref)
      if (quoted) return quoted
    }
    if (
      event.type === 'task_review_ready' ||
      event.type === 'task_failed' ||
      event.type === 'task_accepted'
    ) {
      const quoted = quoteFromTask(store, projectId, event.ref)
      if (quoted) return quoted
    }
  }
  return null
}
