import type { QuotedMessageRef } from '../../shared/chat/contracts'
import { parseQuotedMessageRef } from '../chat/chat-message-projector'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export interface StoredBotMessageQuote {
  botMessageId: string
  quotedMessageRef: QuotedMessageRef
  targetMemberId: string | null
}

export function saveBotMessageQuotedRef(
  store: AdeStore,
  input: {
    botMessageId: string
    projectId: string
    quotedMessageRef: QuotedMessageRef
    targetMemberId?: string | null
  }
): void {
  const ref = parseQuotedMessageRef(input.quotedMessageRef)
  if (!ref || ref.projectId !== input.projectId) {
    throw new Error('QUOTED_MESSAGE_REF_INVALID: 引用消息指针格式无效或不属于当前项目')
  }
  store.db
    .prepare(
      `INSERT INTO bot_message_quoted_refs (
         bot_message_id, project_id, quoted_message_id, quoted_project_id, target_member_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_message_id) DO NOTHING`
    )
    .run(
      input.botMessageId,
      input.projectId,
      ref.messageId,
      ref.projectId,
      input.targetMemberId ?? null,
      nowIso()
    )
  const saved = store.db
    .prepare('SELECT * FROM bot_message_quoted_refs WHERE bot_message_id = ?')
    .get(input.botMessageId) as SqlRow | undefined
  if (
    !saved ||
    String(saved.project_id) !== input.projectId ||
    String(saved.quoted_message_id) !== ref.messageId ||
    String(saved.quoted_project_id) !== ref.projectId
  ) {
    throw new Error('REQUEST_CONFLICT: 该用户消息已绑定不同的引用指针')
  }
}

export function getBotMessageQuotedRef(
  store: AdeStore,
  botMessageId: string
): StoredBotMessageQuote | null {
  return listBotMessageQuotedRefs(store, [botMessageId]).get(botMessageId) ?? null
}

export function listBotMessageQuotedRefs(
  store: AdeStore,
  botMessageIds: readonly string[]
): Map<string, StoredBotMessageQuote> {
  const out = new Map<string, StoredBotMessageQuote>()
  const ids = [...new Set(botMessageIds.filter(Boolean))]
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200)
    const placeholders = part.map(() => '?').join(', ')
    const rows = store.db
      .prepare(`SELECT * FROM bot_message_quoted_refs WHERE bot_message_id IN (${placeholders})`)
      .all(...part) as SqlRow[]
    for (const row of rows) {
      const ref = parseQuotedMessageRef({
        sourceKind: 'team_message',
        messageId: row.quoted_message_id,
        projectId: row.quoted_project_id
      })
      if (!ref) continue
      const botMessageId = String(row.bot_message_id)
      out.set(botMessageId, {
        botMessageId,
        quotedMessageRef: ref,
        targetMemberId: row.target_member_id == null ? null : String(row.target_member_id)
      })
    }
  }
  return out
}
