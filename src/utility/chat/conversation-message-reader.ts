import { displayManagerName } from '../../shared/bot-profile'
import type { AgentSessionEvent, BotMessage } from '../../shared/contracts'
import type {
  ChatMessage,
  ChatViewerContext,
  ConversationPageResult,
  ConversationReadOptions,
  ConversationRef,
  QuotedMessageRef,
  QuotedMessageRefView
} from '../../shared/chat/contracts'
import type { TaskHandoffRecordView } from '../../shared/d5d-handoff-contracts'
import type { TaskTimelineFilter, TaskTimelineItemView } from '../../shared/team-contracts'
import type { WorkerMessageArtifactRef } from '../../shared/worker-collaboration-contracts'
import { listAgentSessionRunLinks } from '../db/agent-sessions'
import { getBotState } from '../db/bot-state'
import { rowToBotMessage } from '../db/bot-messages'
import { listBotMessageQuotedRefs } from '../db/bot-message-quotes'
import { rowToAgentSessionEvent } from '../db/rows'
import {
  evaluateArtifactAudience,
  getTeamWelcome,
  isRowAllowedForMemberAudience,
  isRowAllowedInProjectAudience,
  latestProjectChangeSeq
} from '../db/team-collaboration'
import {
  getMemberAuthorizedTaskIds,
  getMemberGrantedRestrictedTaskIds
} from '../db/team-deliveries'
import { getAgentSessionMemberBinding, getTeamContext } from '../db/team-contexts'
import { rowToTaskHandoffRecord } from '../db/task-handoffs'
import { type SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { getWorkOrderTaskLink } from '../db/work-orders'
import { parseMessageAudience } from '../../shared/orchestrator-audience'
import { parseWorkBrief } from '../../shared/work-brief'
import { matchesTaskTimelineFilter, taskAuditKind } from '../task-audit-kind'
import { getCostAuthorization } from '../db/cost-authorization'
import { readMemberWork } from './member-workspace-reader'
import { redactFailureDetail } from '../../shared/chat/engine-failure-copy'
import {
  attachPresentationAnchors,
  applyDeliveryDeduplication,
  buildTurnFailureSummary,
  isCostGateBlockText,
  memberTurnIdFromSourceId,
  parseStoredFailureSummary,
  resolveBudgetAttention,
  type PresentationBatchFacts,
  type PresentationTurnFact,
  type TeamRowAnchorHint
} from './conversation-presentation-enrichment'

const GROUP_TIMELINE_SQL = `(
  (visibility = 'project' AND published_to_project_at IS NOT NULL)
  OR (visibility = 'restricted' AND task_id IS NULL AND audience IN ('control', 'private'))
)`

function pendingPlanTokenForViewer(
  store: AdeStore,
  projectId: string,
  viewer: ResolvedIdentity
): string | null {
  const token = getBotState(store, projectId)?.pendingPlanToken ?? null
  if (!token) return null
  if (viewer.kind !== 'agent') return token
  const rows = store.db.prepare(`
    SELECT audience, conversation_key, plan_json
      FROM bot_messages
     WHERE project_id = ? AND kind = 'plan'
  `).all(projectId) as Array<{ audience?: string; conversation_key?: string | null; plan_json?: string | null }>
  const visible = rows.some((row) => {
    if (row.conversation_key == null) return false
    if (parseMessageAudience(row.audience, 'private') !== 'team') return false
    if (!row.plan_json) return false
    try {
      const parsed = JSON.parse(row.plan_json) as unknown
      return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { previewToken?: unknown }).previewToken === token)
    } catch {
      return false
    }
  })
  return visible ? token : null
}

function isUserControlOrPrivateRow(row: SqlRow): boolean {
  const audience = parseMessageAudience(row.audience, 'team')
  return (
    (audience === 'control' || audience === 'private') &&
    String(row.visibility) === 'restricted' &&
    row.task_id == null
  )
}
import {
  ChatMessageProjector,
  parseQuotedMessageRef,
  runtimePermissionKey,
  sanitizePublicLabel,
  unauthorizedQuotedView,
  type ProjectorContext,
  type ProjectorMemberInfo,
  type RuntimePermissionMeta,
  type TeamMessageFact
} from './chat-message-projector'

export const CONVERSATION_PAGE_DEFAULT_LIMIT = 50
export const CONVERSATION_PAGE_MAX_LIMIT = 200
const SQL_IN_CHUNK = 200
const QUOTE_EXCERPT_MAX_CHARS = 160

export class ConversationReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'ConversationReadError'
  }
}

export type QuoteAudience = 'project_group' | 'task_discussion' | 'member_direct'

export interface ResolveQuoteOptions {
  projectId: string
  audience?: QuoteAudience
  discussionTaskId?: string | null
  viewer?: ChatViewerContext
  /** 私聊目标成员 ID：非空时要求该成员与查看者双方实时有权（群转私聊双向鉴权）。 */
  targetMemberId?: string | null
  /** 查看者（或目标成员）为受限工单 scope 绑定时传入绑定任务。 */
  boundTaskId?: string | null
}

export interface QuotedPromptExcerptInput {
  projectId: string
  quotedMessageRef: unknown
  targetMemberId: string
  viewer?: ChatViewerContext
}

interface ResolvedIdentity {
  memberId: string | null
  kind: 'user' | 'manager' | 'agent' | null
  status: string | null
  boundTaskId: string | null
  grantedTaskIds: string[]
  grantedRestrictedTaskIds: string[]
}

interface ReadEnv {
  store: AdeStore
  projectId: string
  viewer: ResolvedIdentity
  members: Record<string, ProjectorMemberInfo>
  defaultUserMemberId: string | null
  managerMemberId: string | null
  taskExistsCache: Map<string, boolean>
}

interface AgentPermissionSummary {
  runtimePermissions: Record<string, RuntimePermissionMeta>
  permissionTitles: Record<string, string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseJsonValue(raw: unknown): unknown {
  if (raw == null) return null
  if (typeof raw !== 'string') return raw
  if (!raw.trim()) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function parseStringArray(raw: unknown): string[] {
  const parsed = parseJsonValue(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === 'string')
}

function parseArtifactRefs(raw: unknown): WorkerMessageArtifactRef[] {
  const parsed = parseJsonValue(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (item): item is WorkerMessageArtifactRef =>
      isRecord(item) &&
      typeof item.artifactId === 'string' &&
      typeof item.versionNo === 'number' &&
      typeof item.sha256 === 'string' &&
      (item.shareId === null || typeof item.shareId === 'string')
  )
}

function clampLimit(limit: number | undefined, fallback = CONVERSATION_PAGE_DEFAULT_LIMIT): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback
  return Math.max(1, Math.min(CONVERSATION_PAGE_MAX_LIMIT, Math.floor(limit)))
}

function chunk<T>(items: readonly T[], size = SQL_IN_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function encodePart(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function decodePart(value: string): string {
  try {
    return Buffer.from(value, 'base64url').toString('utf8')
  } catch {
    throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', '无法解析分页游标')
  }
}

function padSeqLocal(seq: number): string {
  return String(seq).padStart(12, '0')
}

function numericCursorParts(cursor: string | null | undefined): { mode: 'before' | 'after'; value: number } | null {
  if (cursor == null || cursor === '') return null
  if (cursor.startsWith('before:')) {
    const value = Number(cursor.slice('before:'.length))
    if (Number.isInteger(value) && value >= 1) return { mode: 'before', value }
    throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', `无效游标：${cursor}`)
  }
  if (cursor.startsWith('after:')) {
    const value = Number(cursor.slice('after:'.length))
    if (Number.isInteger(value) && value >= 0) return { mode: 'after', value }
    throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', `无效游标：${cursor}`)
  }
  const plain = Number(cursor)
  if (Number.isInteger(plain) && plain >= 0) return { mode: 'after', value: plain }
  throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', `无效游标：${cursor}`)
}

function extractTeamQuotedRef(row: SqlRow, projectId: string): QuotedMessageRef | null {
  const candidates: unknown[] = [
    parseJsonValue(row.quoted_message_ref_json),
    parseJsonValue(row.quoted_ref_json),
    row.quoted_message_ref,
    row.quoted_ref
  ]
  const metadata = parseJsonValue(row.metadata_json)
  if (isRecord(metadata)) {
    candidates.push(metadata.quotedMessageRef, metadata.quotedRef)
  }
  for (const candidate of candidates) {
    const ref = parseQuotedMessageRef(candidate)
    if (ref) return ref
  }
  if (String(row.source_kind) === 'quote' && row.source_id != null && String(row.source_id)) {
    return { sourceKind: 'team_message', messageId: String(row.source_id), projectId }
  }
  return null
}

function extractAgentEventQuotedRef(event: AgentSessionEvent): QuotedMessageRef | null {
  if (!isRecord(event.payload)) return null
  return (
    parseQuotedMessageRef(event.payload.quotedMessageRef) ??
    parseQuotedMessageRef(event.payload.quotedRef) ??
    (isRecord(event.payload.metadata) ? parseQuotedMessageRef(event.payload.metadata.quotedMessageRef) : null)
  )
}

function extractTeamHandoffId(row: SqlRow): string | null {
  if (typeof row.handoff_id === 'string' && row.handoff_id.trim()) return row.handoff_id.trim()
  if (String(row.source_kind) === 'handoff' && row.source_id != null && String(row.source_id)) {
    return String(row.source_id)
  }
  const metadata = parseJsonValue(row.metadata_json)
  if (isRecord(metadata) && typeof metadata.handoffId === 'string' && metadata.handoffId.trim()) {
    return metadata.handoffId.trim()
  }
  return null
}

function teamTimelineKind(row: SqlRow): TaskTimelineItemView['kind'] {
  if (String(row.source_kind) !== 'message') return 'system'
  if (String(row.mode) === 'ask') return 'ask'
  return row.reply_to_id != null ? 'reply' : 'comment'
}

export class ConversationMessageReader {
  private readonly projector: ChatMessageProjector

  constructor(
    private readonly store: AdeStore,
    projector?: ChatMessageProjector
  ) {
    this.projector = projector ?? new ChatMessageProjector()
  }

  read(conversation: ConversationRef, options: ConversationReadOptions = {}): ConversationPageResult {
    const projectId = conversation.projectId
    if (!this.store.getProject(projectId)) {
      throw new ConversationReadError('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
    }
    const env = this.createEnv(projectId, options.viewer)
    const latestChangeSeq = latestProjectChangeSeq(this.store, projectId)

    let page: ConversationPageResult
    switch (conversation.kind) {
      case 'project_group':
        page = this.readProjectGroup(env, conversation, options, latestChangeSeq)
        break
      case 'member_direct':
        page = this.readMemberDirect(env, conversation, options, latestChangeSeq)
        break
      case 'task_discussion':
        page = this.readTaskDiscussion(env, conversation, options, latestChangeSeq)
        break
    }
    return { ...page, budgetAttention: this.computeBudgetAttention(env, page.items) }
  }

  private computeBudgetAttention(
    env: ReadEnv,
    items: readonly ChatMessage[]
  ): import('../../shared/chat/contracts').ConversationBudgetAttention {
    const project = this.store.getProject(env.projectId)
    const budgetConfirmed = Boolean(project?.productionBudgetConfirmed)
    const costAuth = getCostAuthorization(this.store, env.projectId)
    // 只有有效费用授权的决定时间能覆盖旧阻断。生产预算和普通项目更新均不代表费用授权。
    const lastAuthorizedAt = costAuth.status === 'active' ? costAuth.decidedAt || null : null

    // 先按群时间线的受众规则核对每个候选，再选择最新可见卡片，避免私密记录挤掉公开记录。
    const candidates = this.store.db.prepare(`
      SELECT tm.*, bm.kind AS bot_kind, bm.created_at AS blocked_at
        FROM team_messages tm
        JOIN bot_messages bm ON bm.id = tm.source_id AND bm.project_id = tm.project_id
       WHERE tm.project_id = ? AND tm.source_kind = 'bot_message'
         AND bm.role != 'user'
         AND ((bm.kind = 'needs_you' AND bm.acted_at IS NULL) OR bm.kind = 'text')
         AND bm.created_at > ?
         AND (instr(bm.text, 'MANAGER_COST_NOT_AUTHORIZED') > 0
           OR instr(bm.text, 'COST_AUTHORIZATION_REVOKED') > 0
           OR instr(bm.text, 'SCHEDULER_COST_NOT_AUTHORIZED') > 0)
       ORDER BY tm.seq DESC
    `).iterate(env.projectId, lastAuthorizedAt ?? '')
    let pendingCostApprovalId: string | null = null
    let latestCostBlockedAt: string | null = null
    for (const row of candidates) {
      if (!this.groupRowAllowed(env, row)) continue
      if (row.bot_kind === 'needs_you') {
        pendingCostApprovalId = String(row.source_id)
        break
      }
      latestCostBlockedAt ??= String(row.blocked_at)
    }

    for (const item of items) {
      if (item.source.kind === 'bot_message' || !item.createdAt) continue
      if (item.blocks.some((block) =>
        block.kind === 'failure_notice' && isCostGateBlockText(block.failure.detail ?? '')
      ) && (!latestCostBlockedAt || item.createdAt > latestCostBlockedAt)) {
        latestCostBlockedAt = item.createdAt
      }
    }

    return resolveBudgetAttention({
      budgetConfirmed,
      pendingCostApprovalId,
      latestCostBlockedAt,
      lastAuthorizedAt
    })
  }

  private loadTeamPresentationFacts(
    env: ReadEnv,
    facts: readonly TeamMessageFact[]
  ): {
    contextFailureMap: Record<string, import('../../shared/engine-failure').EngineFailureSummary>
    batchFacts: PresentationBatchFacts
    hintByItemId: Map<string, TeamRowAnchorHint>
  } {
    const hintByItemId = new Map<string, TeamRowAnchorHint>()
    const batchFacts: PresentationBatchFacts = {
      obligationBySourceMessageId: new Map(),
      obligationByDelegationMessageId: new Map(),
      obligationByMemberTurnId: new Map(),
      turnById: new Map(),
      turnsByDelegationMessageId: new Map()
    }
    const contextFailureMap: Record<string, import('../../shared/engine-failure').EngineFailureSummary> = {}
    if (facts.length === 0) return { contextFailureMap, batchFacts, hintByItemId }

    const rowIds = facts.map((fact) => fact.id)
    const replyToIds = facts.map((fact) => fact.replyToId).filter((id): id is string => Boolean(id))
    const turnIdsFromSource = facts
      .map((fact) => memberTurnIdFromSourceId(fact.sourceId))
      .filter((id): id is string => Boolean(id))
    const messageCandidates = [...rowIds, ...replyToIds]
    const delegationTurnIds = facts
      .filter((fact) => fact.sourceKind === 'delegation_failed')
      .map((fact) => memberTurnIdFromSourceId(fact.sourceId))
      .filter((id): id is string => Boolean(id))
    const turnCandidates = [...turnIdsFromSource, ...delegationTurnIds]

    const obRows = this.queryBatchRows(
      'SELECT id, source_message_id FROM manager_request_obligations WHERE project_id = ? AND source_message_id',
      env.projectId,
      messageCandidates
    )
    for (const row of obRows) {
      batchFacts.obligationBySourceMessageId.set(String(row.source_message_id), String(row.id))
    }

    const linkDelegationRows = this.queryBatchRows(
      "SELECT obligation_id, link_ref FROM manager_obligation_links WHERE project_id = ? AND link_kind = 'delegation_message' AND link_ref",
      env.projectId,
      messageCandidates
    )
    for (const row of linkDelegationRows) {
      const linkRef = String(row.link_ref)
      if (!batchFacts.obligationByDelegationMessageId.has(linkRef)) {
        batchFacts.obligationByDelegationMessageId.set(linkRef, String(row.obligation_id))
      }
    }

    const linkTurnRows = this.queryBatchRows(
      "SELECT obligation_id, link_ref FROM manager_obligation_links WHERE project_id = ? AND link_kind = 'member_turn' AND link_ref",
      env.projectId,
      turnCandidates
    )
    for (const row of linkTurnRows) {
      batchFacts.obligationByMemberTurnId.set(String(row.link_ref), String(row.obligation_id))
      turnCandidates.push(String(row.link_ref))
    }

    const turnRows: SqlRow[] = []
    const combinedTurnCandidates = [...new Set(turnCandidates)]
    for (const part of chunk(combinedTurnCandidates)) {
      const ph = part.map(() => '?').join(', ')
      turnRows.push(
        ...(this.store.db
          .prepare(`
            SELECT w.id, w.status, w.blocker_text, w.result_summary, w.obligation_id, w.delegation_message_id,
                   w.source_message_id, w.member_id, w.task_id, w.finished_at, prev.id AS retry_of
              FROM member_work_turns w
              LEFT JOIN manager_action_ledger a ON a.project_id = w.project_id AND a.action_id = w.manager_action_id
                AND a.action_kind = 'delegate_member_work' AND w.kind = 'inquiry'
              LEFT JOIN member_work_turns prev ON prev.project_id = w.project_id AND prev.kind = 'inquiry'
                AND prev.obligation_id = w.obligation_id AND prev.source_message_id = w.source_message_id
                AND prev.status = 'failed' AND prev.id = CASE WHEN json_valid(a.envelope_json)
                  THEN json_extract(a.envelope_json, '$.action.payload.retryOfTurnId') END
             WHERE w.project_id = ? AND (w.id IN (${ph}) OR w.delegation_message_id IN (${ph}))
          `)
          .all(env.projectId, ...part, ...part) as SqlRow[])
      )
    }

    interface TurnDetail extends PresentationTurnFact {
      blockerText: string | null
      resultSummary: string | null
    }
    const turnDetailById = new Map<string, TurnDetail>()
    for (const row of turnRows) {
      const id = String(row.id)
      if (turnDetailById.has(id)) continue
      const detail: TurnDetail = {
        work: {
          id, status: String(row.status), memberId: String(row.member_id),
          taskId: row.task_id == null ? null : String(row.task_id),
          retryOfTurnId: row.retry_of == null ? null : String(row.retry_of),
          finishedAt: row.finished_at == null ? null : String(row.finished_at),
          hasResult: Boolean(String(row.result_summary ?? '').trim())
        },
        id,
        status: String(row.status ?? ''),
        obligationId: row.obligation_id == null ? null : String(row.obligation_id),
        delegationMessageId: row.delegation_message_id == null ? null : String(row.delegation_message_id),
        sourceMessageId: row.source_message_id == null ? null : String(row.source_message_id),
        blockerText: row.blocker_text == null ? null : String(row.blocker_text),
        resultSummary: row.result_summary == null ? null : String(row.result_summary)
      }
      turnDetailById.set(id, detail)
      batchFacts.turnById.set(id, detail)
      if (detail.obligationId && !batchFacts.obligationByMemberTurnId.has(id)) {
        batchFacts.obligationByMemberTurnId.set(id, detail.obligationId)
      }
      if (detail.delegationMessageId) {
        const list = batchFacts.turnsByDelegationMessageId.get(detail.delegationMessageId) ?? []
        if (!list.some((turn) => turn.id === id)) list.push(detail)
        batchFacts.turnsByDelegationMessageId.set(detail.delegationMessageId, list)
        if (detail.obligationId && !batchFacts.obligationByDelegationMessageId.has(detail.delegationMessageId)) {
          batchFacts.obligationByDelegationMessageId.set(detail.delegationMessageId, detail.obligationId)
        }
      }
    }

    const eventFailureByTurnId = new Map<string, NonNullable<ReturnType<typeof parseStoredFailureSummary>>>()
    for (const row of this.queryBatchRows(
      "SELECT ref, payload_json FROM manager_events WHERE project_id = ? AND type = 'member_turn_finished' AND ref",
      env.projectId,
      delegationTurnIds
    )) {
      const parsed = parseStoredFailureSummary(parseJsonValue(row.payload_json))
      if (parsed && !eventFailureByTurnId.has(String(row.ref))) {
        eventFailureByTurnId.set(String(row.ref), parsed)
      }
    }

    for (const fact of facts) {
      hintByItemId.set(fact.id, {
        id: fact.id,
        sourceKind: fact.sourceKind,
        sourceId: fact.sourceId,
        replyToId: fact.replyToId
      })
      if (fact.sourceKind !== 'delegation_failed') continue
      let turnId = memberTurnIdFromSourceId(fact.sourceId)
      if (!turnId && fact.replyToId) {
        const candidates = batchFacts.turnsByDelegationMessageId.get(fact.replyToId) ?? []
        const ids = [...new Set(candidates.map((turn) => turn.id))]
        if (ids.length === 1) turnId = ids[0]!
      }
      const fromEvent = turnId ? eventFailureByTurnId.get(turnId) : undefined
      const detail = turnId ? turnDetailById.get(turnId) : undefined
      contextFailureMap[fact.id] =
        fromEvent ??
        (detail
          ? buildTurnFailureSummary(detail)
          : buildTurnFailureSummary({
              status: 'failed',
              blockerText: fact.body,
              resultSummary: null
            }))
    }

    return { contextFailureMap, batchFacts, hintByItemId }
  }

  private queryBatchRows(sqlHead: string, projectId: string, values: readonly string[]): SqlRow[] {
    const unique = [...new Set(values.filter((value) => Boolean(value)))]
    const out: SqlRow[] = []
    for (const part of chunk(unique)) {
      const placeholders = part.map(() => '?').join(', ')
      out.push(
        ...(this.store.db
          .prepare(`${sqlHead} IN (${placeholders})`)
          .all(projectId, ...part) as SqlRow[])
      )
    }
    return out
  }

  resolveQuotedMessageRef(ref: unknown, options: ResolveQuoteOptions): QuotedMessageRefView {
    const parsed = parseQuotedMessageRef(ref)
    if (!parsed) return unauthorizedQuotedView(isRecord(ref) && typeof ref.messageId === 'string' ? ref.messageId : '')
    const map = this.resolveQuotedMessageRefs([parsed], options)
    return map[parsed.messageId] ?? unauthorizedQuotedView(parsed.messageId)
  }

  resolveQuotedMessageRefs(
    refs: readonly QuotedMessageRef[],
    options: ResolveQuoteOptions
  ): Record<string, QuotedMessageRefView> {
    const projectId = options.projectId
    const result: Record<string, QuotedMessageRefView> = {}
    const validRefs = new Map<string, QuotedMessageRef>()

    for (const raw of refs) {
      const ref = parseQuotedMessageRef(raw)
      if (!ref) continue
      if (!result[ref.messageId] || result[ref.messageId]!.authorized) {
        result[ref.messageId] = unauthorizedQuotedView(ref.messageId)
      }
      if (ref.projectId === projectId) {
        validRefs.set(`${ref.projectId}::${ref.messageId}`, ref)
      }
    }

    const uniqueMessageIds = [...new Set([...validRefs.values()].map((r) => r.messageId))]
    if (uniqueMessageIds.length === 0) return result

    const audience = options.audience ?? 'member_direct'
    const discussionTaskId = options.discussionTaskId ?? null
    let env: ReadEnv
    let targetIdentity: ResolvedIdentity | null = null
    try {
      env = this.createEnv(projectId, options.viewer)
      targetIdentity = options.targetMemberId
        ? this.resolveIdentity(projectId, options.targetMemberId, options.boundTaskId ?? null)
        : null
    } catch {
      return result
    }

    const rowsById = new Map<string, SqlRow>()
    for (const ids of chunk(uniqueMessageIds)) {
      const placeholders = ids.map(() => '?').join(', ')
      const rows = this.store.db
        .prepare(`SELECT * FROM team_messages WHERE project_id = ? AND id IN (${placeholders})`)
        .all(projectId, ...ids) as SqlRow[]
      for (const row of rows) rowsById.set(String(row.id), row)
    }

    const botIds = new Set<string>()
    for (const row of rowsById.values()) {
      if (String(row.source_kind) === 'bot_message' && row.source_id != null) botIds.add(String(row.source_id))
    }
    const botById = this.batchBotMessages(projectId, [...botIds])
    const members = this.loadMembersMap(projectId)

    for (const row of rowsById.values()) {
      const messageId = String(row.id)
      if (audience === 'project_group' && !this.groupRowAllowed(env, row)) continue
      const viewerOk = this.isRowVisibleToIdentity(env, row, env.viewer)
      const targetOk = targetIdentity ? this.isRowVisibleToIdentity(env, row, targetIdentity) : true
      if (!viewerOk || !targetOk) continue
      if (audience === 'task_discussion' && !this.taskDiscussionQuoteAllowed(row, discussionTaskId)) continue

      const bot = String(row.source_kind) === 'bot_message' && row.source_id != null
        ? botById[String(row.source_id)]
        : undefined
      const rawText = bot ? bot.text : row.body == null ? '' : String(row.body)
      const excerpt = this.buildExcerpt(rawText)
      if (!excerpt) continue

      const authorMemberId = row.author_member_id == null ? null : String(row.author_member_id)
      const snapshotName = String(row.author_name_snapshot ?? '').trim()
      const authorName = snapshotName
        ? snapshotName
        : authorMemberId
          ? members[authorMemberId]?.displayName ?? null
          : bot
            ? bot.role === 'user' ? '用户' : '管家'
            : null
      result[messageId] = {
        messageId,
        authorized: true,
        authorLabel: authorName,
        excerpt,
        taskId: row.task_id == null ? null : String(row.task_id)
      }
    }
    return result
  }

  /**
   * 供发送链路在调用 AgentSession.send 前使用：只在目标成员与查看者双方当前均有权时返回可注入摘要，
   * 无权/已撤权返回 null（绝不回退正文）。
   */
  buildQuotedMessagePromptExcerpt(input: QuotedPromptExcerptInput): string | null {
    const ref = parseQuotedMessageRef(input.quotedMessageRef)
    if (!ref || ref.projectId !== input.projectId) return null
    const view = this.resolveQuotedMessageRef(ref, {
      projectId: input.projectId,
      audience: 'member_direct',
      viewer: input.viewer,
      targetMemberId: input.targetMemberId
    })
    if (!view.authorized || !view.excerpt) return null
    return `引用消息摘要（来自 ${view.authorLabel ?? '成员'}）：${view.excerpt}`
  }

  private createEnv(projectId: string, viewer?: ChatViewerContext): ReadEnv {
    const identity = this.resolveIdentity(projectId, viewer?.memberId ?? null, viewer?.boundTaskId ?? null)
    const members = this.loadMembersMap(projectId)
    const defaultUserMemberId =
      Object.entries(members).find(([, info]) => info.kind === 'user')?.[0] ?? null
    const managerMemberId =
      Object.entries(members).find(([, info]) => info.kind === 'manager')?.[0] ?? null
    return {
      store: this.store,
      projectId,
      viewer: identity,
      members,
      defaultUserMemberId,
      managerMemberId,
      taskExistsCache: new Map()
    }
  }

  private resolveIdentity(projectId: string, memberId: string | null, boundTaskId: string | null): ResolvedIdentity {
    if (memberId === null) {
      return {
        memberId: null,
        kind: null,
        status: null,
        boundTaskId,
        grantedTaskIds: [],
        grantedRestrictedTaskIds: []
      }
    }
    const row = this.store.db
      .prepare('SELECT id, kind, status, project_id FROM team_members WHERE id = ?')
      .get(memberId) as SqlRow | undefined
    if (!row || String(row.project_id) !== projectId) {
      throw new ConversationReadError('VIEWER_NOT_FOUND', `查看者成员不存在或不属于当前项目：${memberId}`)
    }
    const kind = String(row.kind) as ResolvedIdentity['kind']
    const status = String(row.status ?? 'inactive')
    if (kind === 'user') {
      return {
        memberId,
        kind,
        status,
        boundTaskId,
        grantedTaskIds: [],
        grantedRestrictedTaskIds: []
      }
    }
    return {
      memberId,
      kind,
      status,
      boundTaskId,
      grantedTaskIds: [...getMemberAuthorizedTaskIds(this.store, projectId, memberId)],
      grantedRestrictedTaskIds: getMemberGrantedRestrictedTaskIds(this.store, projectId, memberId)
    }
  }

  private loadMembersMap(projectId: string): Record<string, ProjectorMemberInfo> {
    const rows = this.store.db
      .prepare('SELECT id, kind, display_name, status FROM team_members WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as SqlRow[]
    const map: Record<string, ProjectorMemberInfo> = {}
    for (const row of rows) {
      map[String(row.id)] = {
        kind: String(row.kind) as ProjectorMemberInfo['kind'],
        displayName: String(row.kind) === 'manager'
          ? displayManagerName(String(row.display_name ?? ''))
          : String(row.display_name ?? ''),
        status: row.status == null ? undefined : String(row.status)
      }
    }
    return map
  }

  private isTaskInProject(env: ReadEnv, taskId: string | null): boolean {
    if (!taskId) return false
    const cached = env.taskExistsCache.get(taskId)
    if (cached !== undefined) return cached
    const task = this.store.getTask(taskId)
    const ok = Boolean(task && task.projectId === env.projectId)
    env.taskExistsCache.set(taskId, ok)
    return ok
  }

  private rowArtifactRefsTaskAllowed(env: ReadEnv, row: SqlRow): boolean {
    const refs = parseArtifactRefs(row.artifact_refs_json)
    if (refs.length === 0) return true
    const taskId = row.task_id == null ? null : String(row.task_id)
    const principalId = String(row.principal_id ?? '')
    return refs.every(
      (ref) =>
        evaluateArtifactAudience(this.store, {
          projectId: env.projectId,
          taskId,
          ref,
          actor: { principalId, scope: null, hasScopeIdentity: false, memberActive: true },
          checkActorScope: false
        }).taskAllowed
    )
  }

  private filterRowArtifactRefs(env: ReadEnv, row: SqlRow): WorkerMessageArtifactRef[] {
    const refs = parseArtifactRefs(row.artifact_refs_json)
    if (refs.length === 0) return []
    const taskId = row.task_id == null ? null : String(row.task_id)
    const principalId = String(row.principal_id ?? '')
    return refs.filter(
      (ref) =>
        evaluateArtifactAudience(this.store, {
          projectId: env.projectId,
          taskId,
          ref,
          actor: { principalId, scope: null, hasScopeIdentity: false, memberActive: true },
          checkActorScope: false
        }).taskAllowed
    )
  }

  private isRowVisibleToIdentity(env: ReadEnv, row: SqlRow, identity: ResolvedIdentity): boolean {
    if (String(row.project_id) !== env.projectId) return false
    if (identity.memberId !== null && identity.status !== 'active') return false
    if (!this.rowArtifactRefsTaskAllowed(env, row)) return false

    if (identity.memberId !== null && identity.kind !== 'user') {
      return isRowAllowedForMemberAudience(
        this.store,
        row,
        identity.memberId,
        identity.grantedTaskIds,
        identity.grantedRestrictedTaskIds,
        identity.boundTaskId
      )
    }

    const taskId = row.task_id == null ? null : String(row.task_id)
    if (String(row.visibility) === 'project' && row.published_to_project_at != null) {
      return isRowAllowedInProjectAudience(this.store, row)
    }
    if (isUserControlOrPrivateRow(row)) return true
    if (String(row.visibility) === 'task' || String(row.visibility) === 'restricted') {
      return taskId !== null && this.isTaskInProject(env, taskId)
    }
    return false
  }

  private canViewHandoff(env: ReadEnv, handoff: TaskHandoffRecordView, identity: ResolvedIdentity): boolean {
    if (handoff.projectId !== env.projectId || !this.isTaskInProject(env, handoff.taskId)) return false
    if (identity.memberId !== null && identity.status !== 'active') return false
    if (identity.memberId !== null && identity.kind !== 'user') {
      if (identity.grantedTaskIds.includes(handoff.taskId)) {
        // 已授权任务继续核对产物引用快照/Share 状态
      } else if (identity.grantedRestrictedTaskIds.includes(handoff.taskId)) {
        // 受限工单授权成员
      } else {
        return false
      }
    }
    for (const item of handoff.completed) {
      if (item.kind !== 'artifact') continue
      if (item.artifactRef) {
        const ok = evaluateArtifactAudience(this.store, {
          projectId: env.projectId,
          taskId: handoff.taskId,
          ref: item.artifactRef,
          actor: { principalId: identity.memberId ?? 'user', scope: null, hasScopeIdentity: false, memberActive: true },
          checkActorScope: false
        }).taskAllowed
        if (!ok) return false
      }
    }
    return true
  }

  private batchBotMessages(projectId: string, ids: readonly string[]): Record<string, BotMessage> {
    const out: Record<string, BotMessage> = {}
    const unique = [...new Set(ids.filter(Boolean))]
    for (const part of chunk(unique)) {
      const placeholders = part.map(() => '?').join(', ')
      const rows = this.store.db
        .prepare(`SELECT * FROM bot_messages WHERE project_id = ? AND id IN (${placeholders})`)
        .all(projectId, ...part) as SqlRow[]
      for (const row of rows) {
        const bot = rowToBotMessage(row)
        if (bot.projectId === projectId) out[bot.id] = bot
      }
    }
    return out
  }

  private batchHandoffs(
    env: ReadEnv,
    ids: readonly string[],
    identity: ResolvedIdentity
  ): Record<string, TaskHandoffRecordView> {
    const out: Record<string, TaskHandoffRecordView> = {}
    const unique = [...new Set(ids.filter(Boolean))]
    for (const part of chunk(unique)) {
      const placeholders = part.map(() => '?').join(', ')
      const rows = this.store.db
        .prepare(`SELECT * FROM task_handoffs WHERE project_id = ? AND id IN (${placeholders})`)
        .all(env.projectId, ...part) as SqlRow[]
      for (const row of rows) {
        const record = rowToTaskHandoffRecord(this.store, row)
        if (this.canViewHandoff(env, record, identity)) out[record.id] = record
      }
    }
    return out
  }

  private rowToTeamFact(env: ReadEnv, row: SqlRow, handoffId: string | null = null): TeamMessageFact {
    return {
      id: String(row.id),
      seq: Number(row.seq),
      revision: Number(row.revision),
      createdAt: String(row.created_at),
      body: row.body == null ? null : String(row.body),
      sourceKind: String(row.source_kind),
      sourceId: row.source_id == null ? null : String(row.source_id),
      mode: String(row.mode),
      originSurface: String(row.origin_surface),
      authorMemberId: row.author_member_id == null ? null : String(row.author_member_id),
      authorKindSnapshot: row.author_kind == null ? null : String(row.author_kind),
      authorNameSnapshot: row.author_name_snapshot == null ? null : String(row.author_name_snapshot),
      audience: parseMessageAudience(row.audience, 'team'),
      replyToId: row.reply_to_id == null ? null : String(row.reply_to_id),
      mentionIds: parseStringArray(row.mention_ids_json),
      taskId: row.task_id == null ? null : String(row.task_id),
      runId: row.run_id == null ? null : String(row.run_id),
      artifactRefs: this.filterRowArtifactRefs(env, row),
      quotedMessageRef: extractTeamQuotedRef(row, env.projectId),
      handoffId
    }
  }

  private taskDiscussionQuoteAllowed(row: SqlRow, discussionTaskId: string | null): boolean {
    const rowTaskId = row.task_id == null ? null : String(row.task_id)
    if (discussionTaskId !== null && rowTaskId === discussionTaskId) return true
    return isRowAllowedInProjectAudience(this.store, row)
  }

  private projectTeamRowsBatch(
    env: ReadEnv,
    rows: readonly SqlRow[],
    conversationId: string,
    quoteTargetMemberId: string | null,
    quoteAudience: QuoteAudience,
    summaryWindow?: { lowerTime: string | null; maxTime: string },
    discussionTaskId: string | null = null
  ): {
    items: ChatMessage[]
    linkedBotMessages: Record<string, BotMessage>
    linkedHandoffs: Record<string, TaskHandoffRecordView>
    quotes: Record<string, QuotedMessageRefView>
    unlinkedSummaries?: BotMessage[]
  } {
    const botIds: string[] = []
    const handoffIds: string[] = []
    const quoteRefs: QuotedMessageRef[] = []
    for (const row of rows) {
      if (String(row.source_kind) === 'bot_message' && row.source_id != null) botIds.push(String(row.source_id))
      const handoffId = extractTeamHandoffId(row)
      if (handoffId) handoffIds.push(handoffId)
      const quote = extractTeamQuotedRef(row, env.projectId)
      if (quote) quoteRefs.push(quote)
    }

    let linkedBotMessages: Record<string, BotMessage> = {}
    let unlinkedSummaries: BotMessage[] = []
    if (summaryWindow) {
      const uniqueBotIds = [...new Set(botIds.filter(Boolean))]
      const idSet = new Set(uniqueBotIds)
      const summaryCond = summaryWindow.lowerTime !== null
        ? 'kind = \'summary\' AND created_at >= ? AND created_at <= ?'
        : 'kind = \'summary\' AND created_at <= ?'
      const summaryParams = summaryWindow.lowerTime !== null
        ? [summaryWindow.lowerTime, summaryWindow.maxTime]
        : [summaryWindow.maxTime]
      const fetched: Record<string, BotMessage> = {}
      if (uniqueBotIds.length > 0) {
        for (const part of chunk(uniqueBotIds)) {
          const ph = part.map(() => '?').join(', ')
          const rows = this.store.db
            .prepare(`SELECT * FROM bot_messages WHERE project_id = ? AND (id IN (${ph}) OR (${summaryCond}))`)
            .all(env.projectId, ...part, ...summaryParams) as SqlRow[]
          for (const row of rows) {
            const bot = rowToBotMessage(row)
            if (bot.projectId === env.projectId) fetched[bot.id] = bot
          }
        }
      } else {
        const rows = this.store.db
          .prepare(`SELECT * FROM bot_messages WHERE project_id = ? AND ${summaryCond}`)
          .all(env.projectId, ...summaryParams) as SqlRow[]
        for (const row of rows) {
          const bot = rowToBotMessage(row)
          if (bot.projectId === env.projectId) fetched[bot.id] = bot
        }
      }
      for (const id of uniqueBotIds) {
        if (fetched[id]) linkedBotMessages[id] = fetched[id]
      }
      unlinkedSummaries = Object.values(fetched).filter(
        (bot) => bot.kind === 'summary' && !idSet.has(bot.id) && !linkedBotMessages[bot.id]
      )
    } else {
      linkedBotMessages = this.batchBotMessages(env.projectId, botIds)
    }
    const linkedHandoffs = this.batchHandoffs(env, handoffIds, env.viewer)
    const quotes = this.resolveQuotedMessageRefs(quoteRefs, {
      projectId: env.projectId,
      audience: quoteAudience,
      discussionTaskId,
      viewer: { memberId: env.viewer.memberId, boundTaskId: env.viewer.boundTaskId },
      targetMemberId: quoteTargetMemberId
    })

    const teamFacts = rows.map((row) =>
      this.rowToTeamFact(env, row, extractTeamHandoffId(row))
    )
    const { contextFailureMap, batchFacts, hintByItemId } = this.loadTeamPresentationFacts(env, teamFacts)
    const context: ProjectorContext = {
      projectId: env.projectId,
      conversationId,
      linkedBotMessages,
      linkedHandoffs,
      quotes,
      members: env.members,
      defaultUserMemberId: env.defaultUserMemberId,
      managerMemberId: env.managerMemberId,
      teamFailureByMessageId: contextFailureMap
    }
    const items = teamFacts.map((fact) => {
      try {
        return this.projector.projectTeamMessage(fact, context)
      } catch (error) {
        const reason = redactFailureDetail(String((error as Error)?.message ?? error), 200)
        console.warn(`[chat-projector] 单条团队消息投影异常已回退原文 id=${fact.id} reason=${reason}`)
        const originalBot = fact.sourceKind === 'bot_message' && fact.sourceId
          ? linkedBotMessages[fact.sourceId]
          : undefined
        const fallbackText = fact.body ?? originalBot?.text ?? ''
        const snapshotKind = fact.authorKindSnapshot
        const fallbackAuthor: ChatMessage['author'] =
          snapshotKind === 'user'
            ? { kind: 'user', memberId: fact.authorMemberId, displayName: '用户', canInspectProfile: false }
            : snapshotKind === 'manager'
              ? { kind: 'manager', memberId: fact.authorMemberId, displayName: '管家', canInspectProfile: false }
              : snapshotKind === 'agent'
                ? { kind: 'agent', memberId: fact.authorMemberId, displayName: '成员', canInspectProfile: false }
                : { kind: 'system', displayName: '系统' }
        return {
          id: fact.id,
          projectId: env.projectId,
          conversationId,
          seq: fact.seq,
          orderKey: `${fact.createdAt}|seq:${padSeqLocal(fact.seq)}|${fact.id}`,
          revision: fact.revision,
          author: fallbackAuthor,
          createdAt: fact.createdAt,
          replyToId: fact.replyToId,
          audience: fact.audience,
          quotedRef: null,
          mentionIds: [...fact.mentionIds],
          taskId: fact.taskId,
          runId: fact.runId,
          blocks: [{ kind: 'text' as const, text: fallbackText || '（该条消息原记录暂不可见）', format: 'plain' as const }],
          source: { kind: 'team_message' as const, id: fact.id }
        }
      }
    })
    for (const item of items) {
      const hint = hintByItemId.get(item.id)
      const turnId = memberTurnIdFromSourceId(hint?.sourceId ?? null)
      const turn = turnId ? batchFacts.turnById.get(turnId) : undefined
      if (hint?.sourceKind === 'manager_delegation' && turn?.delegationMessageId === item.id &&
          turn.work && item.mentionIds.includes(turn.work.memberId)) item.delegatedWork = turn.work
      if (hint?.sourceKind === 'delegation_failed' && turn?.status === 'failed') item.failedTurnId = turn.id
    }
    attachPresentationAnchors(items, hintByItemId, batchFacts)
    applyDeliveryDeduplication(items)
    return { items, linkedBotMessages, linkedHandoffs, quotes, unlinkedSummaries }
  }

  private emptyPage(env: ReadEnv, latestChangeSeq: number): ConversationPageResult {
    return {
      items: [],
      linkedBotMessages: {},
      linkedHandoffs: {},
      pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
      latestChangeSeq,
      hasMore: false
    }
  }

  private readProjectGroup(
    env: ReadEnv,
    ref: Extract<ConversationRef, { kind: 'project_group' }>,
    options: ConversationReadOptions,
    latestChangeSeq: number
  ): ConversationPageResult {
    const limit = clampLimit(options.limit)
    const cursorInfo = numericCursorParts(options.cursor)
    const forward = options.sinceSeq != null || cursorInfo?.mode === 'after' || (options.sinceSeq == null && cursorInfo === null && options.latest === false)
    const startAfter = options.sinceSeq != null ? Math.max(0, Math.floor(options.sinceSeq)) : cursorInfo?.mode === 'after' ? cursorInfo.value : 0
    let beforeBound = cursorInfo?.mode === 'before' ? cursorInfo.value : null
    const batchSize = Math.max(100, (limit + 1) * 2)
    const selectedDesc: SqlRow[] = []
    const selectedAsc: SqlRow[] = []

    if (forward) {
      let cursorSeq = startAfter
      while (selectedAsc.length < limit + 1) {
        const rows = this.store.db
          .prepare(`
            SELECT * FROM team_messages
             WHERE project_id = ? AND ${GROUP_TIMELINE_SQL} AND seq > ?
             ORDER BY seq ASC LIMIT ?
          `)
          .all(env.projectId, cursorSeq, batchSize) as SqlRow[]
        if (rows.length === 0) break
        for (const row of rows) {
          if (!this.groupRowAllowed(env, row)) continue
          selectedAsc.push(row)
          if (selectedAsc.length >= limit + 1) break
        }
        cursorSeq = Number(rows[rows.length - 1]!.seq)
        if (rows.length < batchSize) break
      }
      const hasMore = selectedAsc.length > limit
      const welcomeRow = startAfter <= 0 ? this.groupWelcomeRow(env) : null
      const pageRows = welcomeRow
        ? [welcomeRow, ...selectedAsc.slice(0, limit)]
        : selectedAsc.slice(0, limit)
      const projected = this.projectTeamRowsBatch(
        env, pageRows, ref.conversationId, null, 'project_group', this.groupSummaryWindow(env.projectId, pageRows)
      )
      const withSummaries = this.mergeGroupSummaryDividers(env, ref.conversationId, projected)
      return {
        items: withSummaries.items,
        linkedBotMessages: withSummaries.linkedBotMessages,
        linkedHandoffs: projected.linkedHandoffs,
        pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
        latestChangeSeq,
        hasMore,
        ...(hasMore && pageRows.length > 0 ? { nextCursor: `after:${Number(pageRows[pageRows.length - 1]!.seq)}` } : {})
      }
    }

    while (selectedDesc.length < limit + 1) {
      const rows = beforeBound === null
        ? (this.store.db
            .prepare(`
              SELECT * FROM team_messages
               WHERE project_id = ? AND ${GROUP_TIMELINE_SQL}
               ORDER BY seq DESC LIMIT ?
            `)
            .all(env.projectId, batchSize) as SqlRow[])
        : (this.store.db
            .prepare(`
              SELECT * FROM team_messages
               WHERE project_id = ? AND ${GROUP_TIMELINE_SQL} AND seq < ?
               ORDER BY seq DESC LIMIT ?
            `)
            .all(env.projectId, beforeBound, batchSize) as SqlRow[])
      if (rows.length === 0) break
      for (const row of rows) {
        if (!this.groupRowAllowed(env, row)) continue
        selectedDesc.push(row)
        if (selectedDesc.length >= limit + 1) break
      }
      beforeBound = Number(rows[rows.length - 1]!.seq)
      if (rows.length < batchSize || beforeBound <= 1) break
    }

    const hasMore = selectedDesc.length > limit
    const basePageRows = selectedDesc.slice(0, limit).reverse()
    const welcomeRow = !hasMore ? this.groupWelcomeRow(env) : null
    const pageRows = welcomeRow ? [welcomeRow, ...basePageRows] : basePageRows
    const projected = this.projectTeamRowsBatch(
      env, pageRows, ref.conversationId, null, 'project_group', this.groupSummaryWindow(env.projectId, pageRows)
    )
    const withSummaries = this.mergeGroupSummaryDividers(env, ref.conversationId, projected)
    return {
      items: withSummaries.items,
      linkedBotMessages: withSummaries.linkedBotMessages,
      linkedHandoffs: projected.linkedHandoffs,
      pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
      latestChangeSeq,
      hasMore,
      ...(hasMore && basePageRows.length > 0 ? { nextCursor: `before:${Number(basePageRows[0]!.seq)}` } : {})
    }
  }

  private groupRowAllowed(env: ReadEnv, row: SqlRow): boolean {
    if (isUserControlOrPrivateRow(row)) {
      const viewer = env.viewer
      const userViewer = viewer.memberId === null || viewer.kind === 'user'
      return userViewer && this.isRowVisibleToIdentity(env, row, viewer)
    }
    if (!isRowAllowedInProjectAudience(this.store, row)) return false
    return this.isRowVisibleToIdentity(env, row, env.viewer)
  }

  private groupWelcomeRow(env: ReadEnv): SqlRow | null {
    const welcome = getTeamWelcome(this.store, env.projectId)
    const row: SqlRow = {
      id: welcome.id,
      project_id: welcome.projectId,
      seq: welcome.seq,
      revision: welcome.revision,
      created_at: welcome.createdAt,
      updated_at: welcome.createdAt,
      body: welcome.body,
      source_kind: welcome.sourceKind,
      source_id: welcome.sourceId,
      mode: welcome.mode,
      origin_surface: welcome.originSurface,
      author_member_id: welcome.authorMemberId,
      author_kind: welcome.authorKind,
      author_name_snapshot: welcome.authorName,
      reply_to_id: welcome.replyToId,
      mention_ids_json: JSON.stringify(welcome.mentionIds),
      task_id: welcome.taskId,
      run_id: welcome.runId,
      artifact_refs_json: JSON.stringify(welcome.artifactRefs),
      visibility: welcome.visibility,
      audience: welcome.audience ?? 'team',
      published_to_project_at: welcome.publishedToProjectAt,
      principal_id: welcome.authorMemberId ?? ''
    }
    return this.groupRowAllowed(env, row) ? row : null
  }

  /**
   * 群摘要分隔行的只读投影：不写 team_messages 关联行（避免二次落库/正文重复），
   * 且不公开 bot 会话摘要原文（管家 Bot 会话混有私聊上下文），群内 linkedBotMessages 只放安全标签。
   */
  private groupSummaryWindow(
    projectId: string,
    pageRows: readonly SqlRow[]
  ): { lowerTime: string | null; maxTime: string } | undefined {
    if (pageRows.length === 0) return undefined
    const firstSeq = Number(pageRows[0]!.seq)
    const maxTime = pageRows.map((row) => String(row.created_at)).sort().pop()!
    const prevRow = this.store.db
      .prepare('SELECT created_at FROM team_messages WHERE project_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1')
      .get(projectId, firstSeq) as { created_at?: string } | undefined
    return { lowerTime: prevRow?.created_at ? String(prevRow.created_at) : null, maxTime }
  }

  private mergeGroupSummaryDividers(
    env: ReadEnv,
    conversationId: string,
    projected: {
      items: ChatMessage[]
      linkedBotMessages: Record<string, BotMessage>
      linkedHandoffs: Record<string, TaskHandoffRecordView>
      quotes: Record<string, QuotedMessageRefView>
      unlinkedSummaries?: BotMessage[]
    }
  ): { items: ChatMessage[]; linkedBotMessages: Record<string, BotMessage> } {
    const summaries = projected.unlinkedSummaries ?? []
    if (summaries.length === 0) return projected

    const extraBots: Record<string, BotMessage> = {}
    const extraItems: ChatMessage[] = []
    const contextBase: ProjectorContext = {
      projectId: env.projectId,
      conversationId,
      linkedBotMessages: projected.linkedBotMessages,
      linkedHandoffs: projected.linkedHandoffs,
      quotes: projected.quotes,
      members: env.members,
      defaultUserMemberId: env.defaultUserMemberId,
      managerMemberId: env.managerMemberId
    }
    for (const bot of summaries) {
      if (bot.kind !== 'summary' || projected.linkedBotMessages[bot.id] || extraBots[bot.id]) continue
      const linked = this.store.db
        .prepare("SELECT 1 FROM team_messages WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ? LIMIT 1")
        .get(env.projectId, bot.id)
      if (linked) continue
      const safeBot: BotMessage = {
        ...bot,
        text: bot.generatedBy ? '以上对话已整理为摘要' : '本段对话未生成摘要（详情见管家会话）'
      }
      extraBots[bot.id] = safeBot
      const item = this.projector.projectBotMessage(safeBot, {
        ...contextBase,
        linkedBotMessages: { ...contextBase.linkedBotMessages, ...extraBots }
      })
      item.orderKey = `${bot.createdAt}|summary:${bot.id}`
      extraItems.push(item)
    }
    if (extraItems.length === 0) return projected
    const linkedBotMessages = { ...projected.linkedBotMessages, ...extraBots }
    const items = [...projected.items, ...extraItems].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.orderKey.localeCompare(b.orderKey)
    )
    return { items, linkedBotMessages }
  }

  private readMemberDirect(
    env: ReadEnv,
    ref: Extract<ConversationRef, { kind: 'member_direct' }>,
    options: ConversationReadOptions,
    latestChangeSeq: number
  ): ConversationPageResult {
    const memberRow = this.store.db
      .prepare('SELECT id, kind, display_name, status FROM team_members WHERE id = ? AND project_id = ?')
      .get(ref.memberId, env.projectId) as SqlRow | undefined
    if (!memberRow) {
      throw new ConversationReadError('MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${ref.memberId}`)
    }
    if (
      env.viewer.memberId !== null &&
      env.viewer.kind !== 'user' &&
      env.viewer.memberId !== ref.memberId
    ) {
      throw new ConversationReadError('CONVERSATION_FORBIDDEN', '成员无权读取其他成员的私聊会话')
    }

    if (options.memberWork) {
      if (env.viewer.memberId !== null || memberRow.kind !== 'agent') {
        throw new ConversationReadError('CONVERSATION_FORBIDDEN', '仅项目操作者可查看成员工作记录')
      }
      return {
        ...this.emptyPage(env, latestChangeSeq),
        memberWork: readMemberWork(this.store, env.projectId, ref.memberId, options.memberWork)
      }
    }

    if (options.sessionId) {
      if (env.viewer.memberId !== null && env.viewer.kind !== 'user') {
        throw new ConversationReadError('CONVERSATION_FORBIDDEN', '成员无权按 sessionId 回看其他会话')
      }
      const targetRow = this.store.db
        .prepare('SELECT id FROM agent_sessions WHERE id = ? AND project_id = ?')
        .get(options.sessionId, env.projectId) as SqlRow | undefined
      if (!targetRow) {
        throw new ConversationReadError('CONVERSATION_FORBIDDEN', '指定会话不属于当前项目')
      }
      return this.readAgentMemberDirect(env, ref, String(memberRow.display_name), options, latestChangeSeq, options.sessionId)
    }

    if (String(memberRow.kind) === 'manager') {
      return this.readManagerBotDirect(env, ref, options, latestChangeSeq)
    }
    return this.readAgentMemberDirect(env, ref, String(memberRow.display_name), options, latestChangeSeq)
  }

  private readManagerBotDirect(
    env: ReadEnv,
    ref: Extract<ConversationRef, { kind: 'member_direct' }>,
    options: ConversationReadOptions,
    latestChangeSeq: number
  ): ConversationPageResult {
    const limit = clampLimit(options.limit)
    let afterKey: { createdAt: string; rowid: number } | null = null
    let beforeKey: { createdAt: string; rowid: number } | null = null
    if (options.cursor && options.cursor.startsWith('bot-after:')) {
      afterKey = this.decodeBotCursor(options.cursor.slice('bot-after:'.length))
    } else if (options.cursor && options.cursor.startsWith('bot-before:')) {
      beforeKey = this.decodeBotCursor(options.cursor.slice('bot-before:'.length))
    } else if (options.cursor) {
      throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', `无效游标：${options.cursor}`)
    }
    const forward = afterKey !== null || (beforeKey === null && options.latest === false)

    if (forward) {
      const rows = afterKey
        ? (this.store.db
            .prepare(`
              SELECT rowid AS _rowid, * FROM bot_messages
               WHERE project_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?))
               ORDER BY created_at ASC, rowid ASC LIMIT ?
            `)
            .all(env.projectId, afterKey.createdAt, afterKey.createdAt, afterKey.rowid, limit + 1) as SqlRow[])
        : (this.store.db
            .prepare(`
              SELECT rowid AS _rowid, * FROM bot_messages
               WHERE project_id = ?
               ORDER BY created_at ASC, rowid ASC LIMIT ?
            `)
            .all(env.projectId, limit + 1) as SqlRow[])
      const hasMore = rows.length > limit
      const pageRows = rows.slice(0, limit)
      const projected = this.projectBotRowsBatch(env, pageRows, ref)
      return {
        ...projected,
        pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
        latestChangeSeq,
        hasMore,
        ...(hasMore && pageRows.length > 0 ? { nextCursor: `bot-after:${this.encodeBotCursor(pageRows[pageRows.length - 1]!)}` } : {})
      }
    }

    const rows = beforeKey
      ? (this.store.db
          .prepare(`
            SELECT rowid AS _rowid, * FROM bot_messages
             WHERE project_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?))
             ORDER BY created_at DESC, rowid DESC LIMIT ?
          `)
          .all(env.projectId, beforeKey.createdAt, beforeKey.createdAt, beforeKey.rowid, limit + 1) as SqlRow[])
      : (this.store.db
          .prepare(`
            SELECT rowid AS _rowid, * FROM bot_messages
             WHERE project_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
          `)
          .all(env.projectId, limit + 1) as SqlRow[])
    const hasMore = rows.length > limit
    const pageRows = rows.slice(0, limit).reverse()
    const projected = this.projectBotRowsBatch(env, pageRows, ref)
    return {
      ...projected,
      pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
      latestChangeSeq,
      hasMore,
      ...(hasMore && pageRows.length > 0 ? { nextCursor: `bot-before:${this.encodeBotCursor(pageRows[0]!)}` } : {})
    }
  }

  private projectBotRowsBatch(
    env: ReadEnv,
    pageRows: readonly SqlRow[],
    ref: Extract<ConversationRef, { kind: 'member_direct' }>
  ): Pick<ConversationPageResult, 'items' | 'linkedBotMessages' | 'linkedHandoffs'> {
    const bots = pageRows.map((row) => rowToBotMessage(row))
    const linkedBotMessages: Record<string, BotMessage> = {}
    for (const bot of bots) linkedBotMessages[bot.id] = bot
    const storedQuotes = listBotMessageQuotedRefs(this.store, bots.map((bot) => bot.id))
    const botQuotedRefs: Record<string, QuotedMessageRef> = {}
    const quoteRefs: QuotedMessageRef[] = []
    for (const [botMessageId, stored] of storedQuotes) {
      botQuotedRefs[botMessageId] = stored.quotedMessageRef
      quoteRefs.push(stored.quotedMessageRef)
    }
    const quotes = this.resolveQuotedMessageRefs(quoteRefs, {
      projectId: env.projectId,
      audience: 'member_direct',
      viewer: { memberId: env.viewer.memberId, boundTaskId: env.viewer.boundTaskId },
      targetMemberId: ref.memberId
    })
    const context: ProjectorContext = {
      projectId: env.projectId,
      conversationId: ref.conversationId,
      linkedBotMessages,
      linkedHandoffs: {},
      quotes,
      botQuotedRefs,
      members: env.members,
      defaultUserMemberId: env.defaultUserMemberId,
      managerMemberId: ref.memberId
    }
    return {
      items: bots.map((bot) => this.projector.projectBotMessage(bot, context)),
      linkedBotMessages,
      linkedHandoffs: {}
    }
  }

  private encodeBotCursor(row: SqlRow): string {
    return encodePart(JSON.stringify({ c: String(row.created_at), r: Number(row._rowid) }))
  }

  private decodeBotCursor(encoded: string): { createdAt: string; rowid: number } {
    const parsed = parseJsonValue(decodePart(encoded))
    if (!isRecord(parsed) || typeof parsed.c !== 'string' || typeof parsed.r !== 'number') {
      throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', '无效的管家私聊分页游标')
    }
    return { createdAt: parsed.c, rowid: parsed.r }
  }

  private readAgentMemberDirect(
    env: ReadEnv,
    ref: Extract<ConversationRef, { kind: 'member_direct' }>,
    memberDisplayName: string,
    options: ConversationReadOptions,
    latestChangeSeq: number,
    overrideSessionId?: string
  ): ConversationPageResult {
    const sessionRow = overrideSessionId
      ? (this.store.db
          .prepare('SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?')
          .get(overrideSessionId, env.projectId) as SqlRow | undefined) ?? null
      : this.resolveDirectSessionRow(env.projectId, ref.memberId, ref.explicitSessionId ?? null)
    if (!sessionRow) return this.emptyPage(env, latestChangeSeq)

    const sessionId = String(sessionRow.id)
    const boundMemberId =
      sessionRow.member_id != null
        ? String(sessionRow.member_id)
        : (getAgentSessionMemberBinding(this.store, sessionId)?.memberId ?? null)
    const effectiveMemberId = boundMemberId ?? (overrideSessionId ? null : ref.memberId)
    const effectiveDisplayName = effectiveMemberId && env.members[effectiveMemberId]
      ? env.members[effectiveMemberId]!.displayName
      : (String(sessionRow.title ?? '').trim() || (effectiveMemberId === ref.memberId ? memberDisplayName : '') || 'Agent')
    const limit = clampLimit(options.limit)
    const cursorInfo = numericCursorParts(options.cursor)
    const forward = options.sinceSeq != null || cursorInfo?.mode === 'after' || (options.sinceSeq == null && cursorInfo === null && options.latest === false)
    let rowsDesc: SqlRow[] = []
    let rowsAsc: SqlRow[] = []
    let hasMore = false

    if (forward) {
      const afterSeq = options.sinceSeq != null ? Math.max(0, Math.floor(options.sinceSeq)) : cursorInfo?.mode === 'after' ? cursorInfo.value : 0
      const rows = this.store.db
        .prepare(`
          SELECT * FROM agent_session_events
           WHERE session_id = ? AND seq > ? AND seq >= 1
           ORDER BY seq ASC LIMIT ?
        `)
        .all(sessionId, afterSeq, limit + 1) as SqlRow[]
      hasMore = rows.length > limit
      rowsAsc = rows.slice(0, limit)
    } else {
      const before = cursorInfo?.mode === 'before' ? cursorInfo.value : null
      const rows = before !== null
        ? (this.store.db
            .prepare(`
              SELECT * FROM agent_session_events
               WHERE session_id = ? AND seq < ? AND seq >= 1
               ORDER BY seq DESC LIMIT ?
            `)
            .all(sessionId, before, limit + 1) as SqlRow[])
        : (this.store.db
            .prepare(`
              SELECT * FROM agent_session_events
               WHERE session_id = ? AND seq >= 1
               ORDER BY seq DESC LIMIT ?
            `)
            .all(sessionId, limit + 1) as SqlRow[])
      hasMore = rows.length > limit
      rowsDesc = rows.slice(0, limit).reverse()
      rowsAsc = rowsDesc
    }

    const events = rowsAsc.map((row) => rowToAgentSessionEvent(row)).filter((event) => event.seq >= 1)
    const runLinks = listAgentSessionRunLinks(this.store, sessionId)
    const latestRunLink = runLinks.length > 0 ? runLinks[runLinks.length - 1]! : null
    const permissionSummary = this.summarizeAgentPermissions(sessionId, String(sessionRow.status))
    const linkedBotMessages: Record<string, BotMessage> = {}
    const linkedHandoffs: Record<string, TaskHandoffRecordView> = {}
    const quotes = this.resolveQuotedMessageRefs(
      events.map((event) => extractAgentEventQuotedRef(event)).filter((r): r is QuotedMessageRef => r !== null),
      {
        projectId: env.projectId,
        audience: 'member_direct',
        viewer: { memberId: env.viewer.memberId, boundTaskId: env.viewer.boundTaskId },
        targetMemberId: effectiveMemberId
      }
    )

    const context: ProjectorContext = {
      projectId: env.projectId,
      conversationId: ref.conversationId,
      linkedBotMessages,
      linkedHandoffs,
      quotes,
      members: env.members,
      defaultUserMemberId: env.defaultUserMemberId,
      session: {
        memberId: effectiveMemberId,
        displayName: effectiveDisplayName,
        status: String(sessionRow.status),
        taskId: latestRunLink?.taskId ?? null,
        runId: latestRunLink?.runId ?? null
      },
      runtimePermissions: permissionSummary.runtimePermissions,
      permissionTitles: permissionSummary.permissionTitles
    }
    const items = this.projector.projectAgentSessionEvents(events, context)

    let nextCursor: string | undefined
    if (hasMore && events.length > 0) {
      nextCursor = forward ? `after:${events[events.length - 1]!.seq}` : `before:${events[0]!.seq}`
    }

    return {
      items,
      linkedBotMessages,
      linkedHandoffs,
      pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
      latestChangeSeq,
      hasMore,
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  private resolveDirectSessionRow(projectId: string, memberId: string, explicitSessionId: string | null): SqlRow | null {
    const isBoundToMember = (row: SqlRow): boolean => {
      if (row.member_id != null) return String(row.member_id) === memberId
      const ctx = this.store.db
        .prepare('SELECT id FROM team_contexts WHERE project_id = ? AND member_id = ? AND ade_session_id = ? LIMIT 1')
        .get(projectId, memberId, String(row.id))
      return Boolean(ctx)
    };

    if (explicitSessionId) {
      const row = this.store.db
        .prepare('SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?')
        .get(explicitSessionId, projectId) as SqlRow | undefined
      if (!row || !isBoundToMember(row)) {
        throw new ConversationReadError('CONVERSATION_FORBIDDEN', '指定会话不属于该成员或当前项目')
      }
      return row
    }

    const directCtx = getTeamContext(this.store, projectId, memberId, 'direct')
    if (directCtx?.adeSessionId) {
      const row = this.store.db
        .prepare('SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?')
        .get(directCtx.adeSessionId, projectId) as SqlRow | undefined
      if (row && isBoundToMember(row)) return row
    }

    const fallback = this.store.db
      .prepare(`
        SELECT * FROM agent_sessions
         WHERE project_id = ? AND member_id = ? AND context_key = 'direct'
         ORDER BY last_active_at DESC, created_at DESC LIMIT 1
      `)
      .get(projectId, memberId) as SqlRow | undefined
    return fallback ?? null
  }

  private summarizeAgentPermissions(sessionId: string, sessionStatus: string): AgentPermissionSummary {
    const rows = this.store.db
      .prepare(`
        SELECT seq, type, payload_json FROM agent_session_events
         WHERE session_id = ? AND type IN ('permission', 'permission-answer', 'turn-end')
         ORDER BY seq ASC
      `)
      .all(sessionId) as Array<{ seq?: number | bigint; type?: string; payload_json?: string }>

    const permissions: Array<{ key: string; requestId: string; seq: number; title: string }> = []
    const answers = new Map<string, Array<{ seq: number; optionId: string | null }>>()
    const turnEnds: Array<{ seq: number; stopReason: string | null }> = []

    for (const row of rows) {
      const seq = Number(row.seq)
      const payload = parseJsonValue(row.payload_json)
      const record = isRecord(payload) ? payload : {}
      if (row.type === 'permission') {
        const request = isRecord(record.request) ? record.request : record
        if (request.requestId === undefined || request.requestId === null) continue
        const requestId = String(request.requestId)
        permissions.push({
          key: runtimePermissionKey(sessionId, requestId),
          requestId,
          seq,
          title: sanitizePublicLabel(request.title, '运行时权限请求')
        })
      } else if (row.type === 'permission-answer') {
        if (record.requestId === undefined || record.requestId === null) continue
        const requestId = String(record.requestId)
        const list = answers.get(requestId) ?? []
        list.push({ seq, optionId: record.optionId == null ? null : String(record.optionId) })
        answers.set(requestId, list)
      } else if (row.type === 'turn-end') {
        turnEnds.push({ seq, stopReason: typeof record.stopReason === 'string' ? record.stopReason : null })
      }
    }

    const runtimePermissions: Record<string, RuntimePermissionMeta> = {}
    const permissionTitles: Record<string, string> = {}
    for (const perm of permissions) {
      permissionTitles[perm.key] = perm.title
      const answer = (answers.get(perm.requestId) ?? []).find((a) => a.seq > perm.seq)
      if (answer) {
        runtimePermissions[perm.key] = {
          state: 'answered',
          decision: answer.optionId ?? 'rejected'
        }
        continue
      }
      const end = turnEnds.find((t) => t.seq > perm.seq)
      if (end) {
        runtimePermissions[perm.key] = {
          state: end.stopReason === 'cancelled' ? 'cancelled' : 'expired',
          decision: null
        }
      } else if (sessionStatus !== 'active') {
        runtimePermissions[perm.key] = { state: 'expired', decision: null }
      } else {
        runtimePermissions[perm.key] = { state: 'pending', decision: null }
      }
    }
    for (const [requestId, list] of answers) {
      const key = runtimePermissionKey(sessionId, requestId)
      if (!runtimePermissions[key] && list.length > 0) {
        const last = list[list.length - 1]!
        runtimePermissions[key] = { state: 'answered', decision: last.optionId ?? 'rejected' }
      }
    }
    return { runtimePermissions, permissionTitles }
  }

  private readTaskDiscussion(
    env: ReadEnv,
    ref: Extract<ConversationRef, { kind: 'task_discussion' }>,
    options: ConversationReadOptions,
    latestChangeSeq: number
  ): ConversationPageResult {
    const task = this.store.getTask(ref.taskId)
    if (!task || task.projectId !== env.projectId) {
      throw new ConversationReadError('TASK_NOT_FOUND', `任务不存在或不属于当前项目：${ref.taskId}`)
    }
    const filter: TaskTimelineFilter = options.taskFilter ?? 'all'
    const limit = clampLimit(options.limit)

    interface Candidate {
      orderKey: string
      kind: 'team' | 'timeline'
      teamRow?: SqlRow
      item?: TaskTimelineItemView
    }

    const candidates: Candidate[] = []
    const teamRows = this.store.db
      .prepare('SELECT * FROM team_messages WHERE project_id = ? AND task_id = ? ORDER BY created_at ASC, seq ASC')
      .all(env.projectId, ref.taskId) as SqlRow[]
    for (const row of teamRows) {
      if (!this.isRowVisibleToIdentity(env, row, env.viewer)) continue
      if (!matchesTaskTimelineFilter(teamTimelineKind(row), filter)) continue
      const createdAt = String(row.created_at)
      const seq = Number(row.seq)
      candidates.push({
        orderKey: `${createdAt}|seq:${String(seq).padStart(12, '0')}|${String(row.id)}`,
        kind: 'team',
        teamRow: row
      })
    }

    const auditRows = this.store.db
      .prepare('SELECT * FROM audit_logs WHERE project_id = ? AND task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(env.projectId, ref.taskId) as SqlRow[]
    const viewerCanSeeTaskAudit =
      env.viewer.memberId === null ||
      env.viewer.kind === 'user' ||
      env.viewer.grantedTaskIds.includes(ref.taskId) ||
      env.viewer.grantedRestrictedTaskIds.includes(ref.taskId)
    if (viewerCanSeeTaskAudit) {
      for (const audit of auditRows) {
        const action = String(audit.action)
        const kind = taskAuditKind(action)
        if (!matchesTaskTimelineFilter(kind, filter)) continue
        const timestamp = String(audit.created_at)
        const sourceKey = `audit:${String(audit.id)}`
        const body = (audit.reason == null ? '' : String(audit.reason).trim()) || action
        candidates.push({
          orderKey: `${timestamp}|source:${sourceKey}`,
          kind: 'timeline',
          item: {
            sourceKey,
            kind,
            timestamp,
            authorLabel: audit.actor === 'manager' ? '管家' : audit.actor === 'host' ? '系统' : String(audit.actor),
            authorMemberId: null,
            body,
            taskId: ref.taskId,
            messageId: null,
            replyToId: null,
            originSurface: 'activity',
            sourceKind: action,
            sourceId: String(audit.id),
            artifactRefs: []
          }
        })
      }

      if (filter === 'all' || filter === 'handoff') {
        const handoffRows = this.store.db
          .prepare('SELECT * FROM task_handoffs WHERE project_id = ? AND task_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(env.projectId, ref.taskId) as SqlRow[]
        for (const handoffRow of handoffRows) {
          const record = rowToTaskHandoffRecord(this.store, handoffRow)
          if (!this.canViewHandoff(env, record, env.viewer)) continue
          const sourceKey = `handoff:${record.id}`
          candidates.push({
            orderKey: `${record.createdAt}|source:${sourceKey}`,
            kind: 'timeline',
            item: {
              sourceKey,
              kind: 'handoff',
              timestamp: record.createdAt,
              authorLabel: '系统',
              authorMemberId: null,
              body: '工作交接',
              taskId: ref.taskId,
              messageId: null,
              replyToId: null,
              originSurface: 'activity',
              sourceKind: 'task_handoff',
              sourceId: record.id,
              artifactRefs: []
            }
          })
        }
      }

      // V1.5 工作简报：member_work_turns 里 brief_json 非空的行与评论、审计、交接一起按时间排序。
      // 旧回合 brief_json 为 NULL，不产生条目；简报里只有事实与清洗过的自述，不含回合指令原文。
      if (filter === 'all' || filter === 'brief') {
        const briefRows = this.store.db
          .prepare(
            `SELECT t.id, t.member_id, t.finished_at, t.created_at, t.brief_json, m.display_name AS member_display_name
              FROM member_work_turns t
              LEFT JOIN team_members m ON m.id = t.member_id
              WHERE t.project_id = ? AND t.task_id = ? AND t.brief_json IS NOT NULL
              ORDER BY t.finished_at ASC, t.created_at ASC, t.id ASC`
          )
          .all(env.projectId, ref.taskId) as SqlRow[]
        for (const briefRow of briefRows) {
          const timestamp = String(briefRow.finished_at ?? briefRow.created_at)
          const sourceKey = `brief:${String(briefRow.id)}`
          const brief = parseWorkBrief(briefRow.brief_json == null ? null : String(briefRow.brief_json))
          candidates.push({
            orderKey: `${timestamp}|source:${sourceKey}`,
            kind: 'timeline',
            item: {
              sourceKey,
              kind: 'brief',
              timestamp,
              authorLabel: briefRow.member_display_name == null ? '成员' : String(briefRow.member_display_name),
              authorMemberId: String(briefRow.member_id),
              body: brief ? `工作简报：${brief.outcome}` : '工作简报',
              taskId: ref.taskId,
              messageId: null,
              replyToId: null,
              originSurface: 'activity',
              sourceKind: 'member_work_brief',
              sourceId: String(briefRow.id),
              artifactRefs: [],
              workBrief: brief
            }
          })
        }
      }
    }

    candidates.sort((a, b) => a.orderKey.localeCompare(b.orderKey))

    let pageCandidates: Candidate[]
    let hasMore = false
    let nextCursor: string | undefined
    const cursor = options.cursor ?? null
    if (cursor && cursor.startsWith('task-after:')) {
      const afterKey = decodePart(cursor.slice('task-after:'.length))
      const filtered = candidates.filter((c) => c.orderKey > afterKey)
      hasMore = filtered.length > limit
      pageCandidates = filtered.slice(0, limit)
      if (hasMore && pageCandidates.length > 0) {
        nextCursor = `task-after:${encodePart(pageCandidates[pageCandidates.length - 1]!.orderKey)}`
      }
    } else if (cursor && cursor.startsWith('task-before:')) {
      const beforeKey = decodePart(cursor.slice('task-before:'.length))
      const filtered = candidates.filter((c) => c.orderKey < beforeKey)
      hasMore = filtered.length > limit
      pageCandidates = filtered.slice(Math.max(0, filtered.length - limit))
      if (hasMore && pageCandidates.length > 0) {
        nextCursor = `task-before:${encodePart(pageCandidates[0]!.orderKey)}`
      }
    } else if (cursor) {
      throw new ConversationReadError('CONVERSATION_CURSOR_INVALID', `无效任务时间线游标：${cursor}`)
    } else if (options.latest === false) {
      hasMore = candidates.length > limit
      pageCandidates = candidates.slice(0, limit)
      if (hasMore && pageCandidates.length > 0) {
        nextCursor = `task-after:${encodePart(pageCandidates[pageCandidates.length - 1]!.orderKey)}`
      }
    } else {
      hasMore = candidates.length > limit
      pageCandidates = candidates.slice(Math.max(0, candidates.length - limit))
      if (hasMore && pageCandidates.length > 0) {
        nextCursor = `task-before:${encodePart(pageCandidates[0]!.orderKey)}`
      }
    }

    const selectedTeamRows = pageCandidates.flatMap((c) => (c.teamRow ? [c.teamRow] : []))
    const teamProjected = this.projectTeamRowsBatch(
      env, selectedTeamRows, ref.conversationId, null, 'task_discussion', undefined, ref.taskId
    )
    const timelineCandidates = pageCandidates.flatMap((c) => (c.item ? [c.item] : []))
    const handoffIds = timelineCandidates
      .filter((item) => item.kind === 'handoff' && item.sourceId)
      .map((item) => item.sourceId!)
    const extraHandoffs = this.batchHandoffs(env, handoffIds, env.viewer)
    const linkedHandoffs: Record<string, TaskHandoffRecordView> = {
      ...teamProjected.linkedHandoffs,
      ...extraHandoffs
    }
    const linkedBotMessages = { ...teamProjected.linkedBotMessages }
    const context: ProjectorContext = {
      projectId: env.projectId,
      conversationId: ref.conversationId,
      linkedBotMessages,
      linkedHandoffs,
      quotes: teamProjected.quotes,
      members: env.members,
      defaultUserMemberId: env.defaultUserMemberId
    }
    const timelineMessages = timelineCandidates.map((item) =>
      this.projector.projectTaskTimelineItem(item, context)
    )

    const items = [...teamProjected.items, ...timelineMessages].sort((a, b) => a.orderKey.localeCompare(b.orderKey))
    return {
      items,
      linkedBotMessages,
      linkedHandoffs,
      pendingPlanPreviewToken: pendingPlanTokenForViewer(this.store, env.projectId, env.viewer),
      latestChangeSeq,
      hasMore,
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  private buildExcerpt(raw: string): string {
    const normalized = raw.replace(/\s+/g, ' ').trim()
    if (!normalized) return ''
    const chars = Array.from(normalized)
    return chars.length > QUOTE_EXCERPT_MAX_CHARS
      ? `${chars.slice(0, QUOTE_EXCERPT_MAX_CHARS).join('')}…`
      : chars.join('')
  }
}
