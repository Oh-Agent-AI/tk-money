import type {
  MemberRouteReceipt,
  MemberRouteReceiptStatus,
  ProjectMemberKind
} from '../../shared/member-contracts'
import type { TeamDeliveryState } from '../../shared/team-contracts'
import { displayManagerName } from '../../shared/bot-profile'
import type { AdeStore } from '../db/store'
import type { SqlRow } from '../db/store-shared'

export function mapDeliveryStateToReceiptStatus(state: TeamDeliveryState | string): MemberRouteReceiptStatus {
  switch (state) {
    case 'queued': return 'queued'
    case 'processing': return 'processing'
    case 'processed': return 'completed'
    case 'deferred': return 'deferred'
    case 'blocked': return 'blocked'
    case 'uncertain': return 'uncertain'
    case 'cancelled': return 'cancelled'
    default: return 'stored'
  }
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function findStoredManagerItemInResult(resultJson: unknown, messageId: string): MemberRouteReceipt | null {
  const parsed = parseJson(resultJson)
  if (!parsed || typeof parsed !== 'object') return null
  const rec = parsed as { messageId?: unknown; memberReceipts?: unknown }
  if (rec.messageId !== messageId || !Array.isArray(rec.memberReceipts)) return null
  const found = rec.memberReceipts.find((item) =>
    item && typeof item === 'object' && (item as { route?: unknown }).route === 'manager_bot'
  ) as MemberRouteReceipt | undefined
  return found ?? null
}

function buildLedgerManagerItem(
  ledger: SqlRow,
  messageId: string
): Omit<MemberRouteReceipt, 'memberId' | 'kind' | 'displayName'> {
  const state = String(ledger.state)
  if (state === 'completed') {
    const stored = findStoredManagerItemInResult(ledger.result_json, messageId)
    return {
      route: 'manager_bot',
      status: stored?.status ?? 'completed',
      deliveryId: stored?.deliveryId ?? null,
      reasonCode: stored?.reasonCode ?? null,
      reason: stored?.reason ?? null,
      replyMessageId: stored?.replyMessageId ?? null
    }
  }
  if (state === 'uncertain') {
    return {
      route: 'manager_bot',
      status: 'uncertain',
      deliveryId: null,
      reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
      reason: ledger.error != null ? String(ledger.error) : '群管家请求已越过派发边界但回执未确认',
      replyMessageId: null
    }
  }
  if (state === 'failed') {
    return {
      route: 'manager_bot',
      status: 'blocked',
      deliveryId: null,
      reasonCode: 'MANAGER_SEND_FAILED',
      reason: ledger.error != null ? String(ledger.error) : '管家发送失败',
      replyMessageId: null
    }
  }
  if (state === 'dispatched') {
    return {
      route: 'manager_bot',
      status: 'processing',
      deliveryId: null,
      reasonCode: null,
      reason: ledger.error != null ? String(ledger.error) : null,
      replyMessageId: null
    }
  }
  return {
    route: 'manager_bot',
    status: 'queued',
    deliveryId: null,
    reasonCode: null,
    reason: ledger.error != null ? String(ledger.error) : null,
    replyMessageId: null
  }
}

/** 实时读取一条群消息对应各成员的投递状态：每个成员独立成行，状态互不累加覆盖。 */
export function listMemberRouteReceipts(
  store: AdeStore,
  projectId: string,
  messageId: string
): MemberRouteReceipt[] {
  const message = store.db
    .prepare(`
      SELECT id, client_request_id, operation_kind, principal_id, mention_ids_json, created_at
        FROM team_messages WHERE id = ? AND project_id = ?
    `)
    .get(messageId, projectId) as SqlRow | undefined
  if (!message) return []

  const managerRow = store.db
    .prepare("SELECT id, display_name FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC, rowid ASC LIMIT 1")
    .get(projectId) as { id?: string; display_name?: string } | undefined
  const managerId = managerRow?.id ? String(managerRow.id) : null
  const managerDisplayName = displayManagerName(managerRow?.display_name ? String(managerRow.display_name) : '管家')

  const items: MemberRouteReceipt[] = []
  if (managerId && message.client_request_id != null && String(message.client_request_id)) {
    const expectedScope = `${String(message.operation_kind)}:${String(message.principal_id ?? '')}`
    const ledgers = store.db
      .prepare("SELECT * FROM chat_send_requests WHERE channel = 'team' AND project_id = ? AND client_request_id = ?")
      .all(projectId, String(message.client_request_id)) as SqlRow[]
    const ledger = ledgers.find((row) => String(row.scope) === expectedScope)
    if (ledger) {
      items.push({
        ...buildLedgerManagerItem(ledger, messageId),
        memberId: managerId,
        kind: 'manager',
        displayName: managerDisplayName
      })
    }
  }

  const deliveries = store.db
    .prepare('SELECT * FROM team_deliveries WHERE message_id = ? AND project_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(messageId, projectId) as SqlRow[]
  for (const row of deliveries) {
    const recipientId = String(row.recipient_member_id)
    const member = store.db
      .prepare('SELECT kind, display_name FROM team_members WHERE id = ? AND project_id = ?')
      .get(recipientId, projectId) as { kind?: string; display_name?: string } | undefined
    items.push({
      memberId: recipientId,
      kind: (member?.kind ?? 'agent') as ProjectMemberKind,
      displayName: member?.display_name ?? recipientId,
      route: 'team_delivery',
      status: mapDeliveryStateToReceiptStatus(String(row.state)),
      deliveryId: String(row.id),
      reasonCode: row.reason_code == null ? null : String(row.reason_code),
      reason: row.last_error == null ? (row.reason_code == null ? null : String(row.reason_code)) : String(row.last_error),
      replyMessageId: row.reply_message_id == null ? null : String(row.reply_message_id)
    })
  }

  if (
    managerId &&
    !items.some((item) => item.memberId === managerId)
  ) {
    const rawMentions = parseJson(message.mention_ids_json)
    const mentions = Array.isArray(rawMentions) ? rawMentions.filter((id): id is string => typeof id === 'string') : []
    if (mentions.length > 0 && mentions.every((id) => id === managerId)) {
      const botReply = store.db
        .prepare("SELECT id FROM team_messages WHERE project_id = ? AND reply_to_id = ? AND source_kind = 'bot_message' LIMIT 1")
        .get(messageId, messageId) as { id?: string } | undefined
      items.push({
        memberId: managerId,
        kind: 'manager',
        displayName: managerDisplayName,
        route: 'manager_bot',
        status: botReply ? 'completed' : 'stored',
        deliveryId: null,
        reasonCode: null,
        reason: null,
        replyMessageId: botReply?.id ? String(botReply.id) : null
      })
    }
  }

  return items
}

export function buildManagerRouteReceiptItem(
  store: AdeStore,
  projectId: string,
  input: {
    status: MemberRouteReceiptStatus
    reasonCode?: string | null
    reason?: string | null
  }
): MemberRouteReceipt {
  const manager = store.db
    .prepare("SELECT id, display_name FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC, rowid ASC LIMIT 1")
    .get(projectId) as { id?: string; display_name?: string } | undefined
  const memberId = manager?.id ?? ''
  return {
    memberId,
    kind: 'manager',
    displayName: displayManagerName(manager?.display_name ?? '管家'),
    route: 'manager_bot',
    status: input.status,
    deliveryId: null,
    reasonCode: input.reasonCode ?? null,
    reason: input.reason ?? null,
    replyMessageId: null
  }
}
