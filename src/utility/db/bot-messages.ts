import type {
  BotAction,
  BotMessage,
  BotMessageKind,
  BotMessageRole,
  BotPreFlightIssue,
  PlanPreview
} from '../../shared/contracts'
import { parseMessageAudience, type MessageAudience } from '../../shared/orchestrator-audience'
import { newId, nowIso, parseJsonArray, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { syncContextIndexForBotMessageRow } from '../search/context-index'

export function rowToBotMessage(row: SqlRow): BotMessage {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    role: String(row.role) as BotMessageRole,
    kind: String(row.kind) as BotMessageKind,
    text: String(row.text),
    plan: parsePlanJson(row.plan_json),
    preFlight: parseJsonArray<BotPreFlightIssue>(row.pre_flight_json),
    actions: parseJsonArray<BotAction>(row.actions_json),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    createdAt: String(row.created_at),
    actedAt: row.acted_at == null ? null : String(row.acted_at),
    retrospectiveId: row.retro_id == null ? null : String(row.retro_id),
    generatedBy: row.generated_by == null ? null : String(row.generated_by),
    conversationKey: row.conversation_key == null ? null : String(row.conversation_key),
    audience: parseMessageAudience(row.audience, 'private')
  } satisfies BotMessage
}

function parsePlanJson(raw: unknown): PlanPreview | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return JSON.parse(raw) as PlanPreview
  } catch {
    return null
  }
}

export interface CreateBotMessageInput {
  projectId: string
  role: BotMessageRole
  kind: BotMessageKind
  text?: string
  plan?: PlanPreview | null
  preFlight?: BotPreFlightIssue[]
  actions?: BotAction[]
  taskId?: string | null
  runId?: string | null
  /** kind === 'retro' 时指向对应的复盘报告 */
  retrospectiveId?: string | null
  /** 由外部 Agent 生成时写“Agent · 模型”；内置规则生成的消息不传（null） */
  generatedBy?: string | null
  createdAt?: string
  /** 缺省 private 且不进入当前会话，避免漏标被当成公开内容。业务写入走 appendManagerMessage。 */
  audience?: MessageAudience
  conversationKey?: string | null
}

export function createBotMessage(store: AdeStore, input: CreateBotMessageInput): BotMessage {
  const id = newId('msg')
  const createdAt = input.createdAt ?? nowIso()
  const audience = input.audience ?? 'private'
  const conversationKey = input.conversationKey === undefined ? null : input.conversationKey

  // 消息与检索索引同事务写入（规格 §6.8）；只索引项目聊天里的行（sync 内部判定）
  const created = withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO bot_messages (
          id, project_id, role, kind, text, plan_json, pre_flight_json,
          actions_json, task_id, run_id, retro_id, generated_by, created_at,
          conversation_key, audience
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.role,
        input.kind,
        input.text ?? '',
        input.plan ? JSON.stringify(input.plan) : null,
        input.preFlight && input.preFlight.length > 0 ? JSON.stringify(input.preFlight) : null,
        input.actions && input.actions.length > 0 ? JSON.stringify(input.actions) : null,
        input.taskId ?? null,
        input.runId ?? null,
        input.retrospectiveId ?? null,
        input.generatedBy ?? null,
        createdAt,
        conversationKey,
        audience
      )
    const message = getBotMessage(store, id)!
    syncContextIndexForBotMessageRow(store, {
      id: message.id,
      project_id: message.projectId,
      text: message.text,
      audience: message.audience,
      created_at: message.createdAt,
      task_id: message.taskId,
      conversation_key: conversationKey
    })
    return message
  })
  return created
}

export function getBotMessage(store: AdeStore, messageId: string): BotMessage | null {
  const row = store.db
    .prepare('SELECT * FROM bot_messages WHERE id = ?')
    .get(messageId) as SqlRow | undefined
  return row ? rowToBotMessage(row) : null
}

/**
 * 项目的对话记录。
 * - limit 缺省：全部，按时间正序。
 * - limit 给定：最新的 limit 条，按时间正序（rows 按 created_at DESC 取出后反转）。
 * - offset 给定：从最新往前跳过 offset 条再取 limit 条——按页从新往旧翻历史用
 *   （第 0 页是最新一页，第 1 页是再往前一页）。翻页必须用 offset，不能扩大 limit
 *   再切片：那样新增的旧消息在数组前端，切片会重复读到最新的消息（2026-12-14 审查发现的分页错误）。
 */
export function listBotMessages(
  store: AdeStore,
  projectId: string,
  limit?: number,
  offset = 0
): BotMessage[] {
  if (limit != null) {
    const safeLimit = Math.max(1, Math.floor(limit))
    const safeOffset = Math.max(0, Math.floor(offset))
    const rows = store.db
      .prepare(
        `SELECT * FROM bot_messages
         WHERE project_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`
      )
      .all(projectId, safeLimit, safeOffset) as SqlRow[]
    return rows.map(rowToBotMessage).reverse()
  }

  const rows = store.db
    .prepare(
      `SELECT * FROM bot_messages
       WHERE project_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToBotMessage)
}

// 只在未处理过时写入，重复调用不会改写第一次处理的时间
export function markBotMessageActed(store: AdeStore, messageId: string): void {
  store.db
    .prepare('UPDATE bot_messages SET acted_at = ? WHERE id = ? AND acted_at IS NULL')
    .run(nowIso(), messageId)
}

export function getLatestBotMessage(store: AdeStore, projectId: string): BotMessage | null {
  const row = store.db
    .prepare(
      `SELECT * FROM bot_messages
       WHERE project_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(projectId) as SqlRow | undefined
  return row ? rowToBotMessage(row) : null
}
