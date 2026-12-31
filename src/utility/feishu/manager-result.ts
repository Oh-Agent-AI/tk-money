import { redactFailureDetail } from '../../shared/chat/engine-failure-copy'
import type { BotMessage } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { redactRuntimeLog } from '../runtime/engine-failure-observer'

/** Only the canonical direct-response call sites may register results. History is never searched. */
export function recordFeishuManagerResult(store: AdeStore, sourceId: string | null | undefined,
  message: BotMessage, directText: string): void {
  if (!sourceId || !directText.trim() || message.kind !== 'text' || message.role !== 'bot') return
  // Drop diagnostic and structured machine output. Redact the whole reply before applying the size cap.
  if (/[`]{3}|-----BEGIN |(?:^|\n)\s*(?:Traceback|at \S+ \(|\{\s*")/i.test(directText)) return
  const text = redactFailureDetail(redactRuntimeLog(directText), 2_000)
    .replace(/<\/?at\b[^>]*>/gi, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
  if (!text) return
  store.db.prepare(`
    INSERT INTO feishu_manager_results (request_id, canonical_message_id, bot_message_id, text)
    SELECT r.request_id, u.id, b.id, ?
    FROM feishu_channel_receipts r
      JOIN team_messages u ON u.client_request_id = r.request_id AND u.project_id = r.project_id
      JOIN bot_messages b ON b.id = ? AND b.project_id = u.project_id AND b.audience = u.audience
      JOIN team_messages p ON p.source_kind = 'bot_message' AND p.source_id = b.id
        AND p.project_id = u.project_id AND p.reply_to_id = u.id AND p.audience = b.audience
    WHERE u.id = ? AND u.source_kind = 'message' AND r.state IN ('processing', 'processed')
      AND ((r.chat_type = 'group' AND b.audience = 'team' AND p.visibility = 'project'
        AND p.published_to_project_at IS NOT NULL)
        OR (r.chat_type = 'p2p' AND b.audience = 'private' AND p.visibility = 'restricted'))
    ON CONFLICT(request_id) DO NOTHING
  `).run(text, message.id, sourceId)
}
