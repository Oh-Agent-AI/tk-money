/**
 * PEU-01：项目看板「群聊委派」只读投影（基于既有 manager_request_obligations / links / member_work_turns / team_messages）。
 *
 * 约定：
 * - 不写库，不新建表，沿用当前 SCHEMA_VERSION。
 * - 无成员回合且无关联任务的纯问答不进入看板委派视图（留在聊天中）。
 * - 严格按 project_id 与 audienceReadableInTurn 过滤，不跨项目、不泄露受限消息。
 * - 问询重试链口径与 src/shared/chat/request-progress.ts 一致：仅依据已应用 delegate_member_work 的 retryOfTurnId
 *   指向同义务下失败问询链尾部且非 independentInquiry 时串联；并行与独立问询各自独立成链。
 */
import { rowVisibleOnUserProjectTimeline } from './team-collaboration'
import {
  audienceReadableInTurn,
  parseMessageAudience,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import type {
  BoardDelegationAttemptStatus,
  BoardDelegationAttemptView,
  BoardDelegationGroupView,
  BoardDelegationLinkedTaskView,
  BoardDelegationObligationState,
  BoardDelegationOverviewInput,
  BoardDelegationOverviewResult
} from '../../shared/team-contracts'
import type { AdeStore } from './store'
import type { SqlRow } from './store-shared'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const EXCERPT_MAX_CHARS = 180
const REPLY_PREVIEW_MAX_CHARS = 240

function clampText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 1)}…`
}

function clampLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(value)))
}

function resolveSourceMessage(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string
): { audience: MessageAudience; excerpt: string } | null {
  const teamRow = store.db
    .prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { body?: string | null; source_id?: string | null; audience?: string | null } | undefined
  if (teamRow) {
    if (!rowVisibleOnUserProjectTimeline(store, teamRow)) return null
    let body = teamRow.body == null ? '' : String(teamRow.body).trim()
    if (!body && teamRow.source_id) {
      const bot = store.db
        .prepare('SELECT text, audience FROM bot_messages WHERE id = ? AND project_id = ?')
        .get(String(teamRow.source_id), projectId) as { text?: string | null; audience?: string | null } | undefined
      if (bot && !audienceReadableInTurn(parseMessageAudience(bot.audience, 'private'), parseMessageAudience(teamRow.audience, 'team'))) return null
      body = bot?.text == null ? '' : String(bot.text).trim()
    }
    return {
      audience: parseMessageAudience(teamRow.audience, 'team'),
      excerpt: clampText(body || '（无正文摘要）', EXCERPT_MAX_CHARS)
    }
  }
  const botRow = store.db
    .prepare('SELECT text, audience FROM bot_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { text?: string | null; audience?: string | null } | undefined
  if (botRow) {
    return {
      audience: parseMessageAudience(botRow.audience, 'private'),
      excerpt: clampText(botRow.text == null ? '' : String(botRow.text).trim() || '（无正文摘要）', EXCERPT_MAX_CHARS)
    }
  }
  return null
}

function buildAttemptChains(attempts: readonly BoardDelegationAttemptView[]): BoardDelegationAttemptView[][] {
  const chains: BoardDelegationAttemptView[][] = []
  const chainByTurnId = new Map<string, BoardDelegationAttemptView[]>()
  const taskChainByTaskId = new Map<string, BoardDelegationAttemptView[]>()

  for (const attempt of attempts) {
    if (attempt.taskId) {
      const existing = taskChainByTaskId.get(attempt.taskId)
      if (existing) {
        existing.push(attempt)
      } else {
        const next = [attempt]
        taskChainByTaskId.set(attempt.taskId, next)
        chains.push(next)
      }
      chainByTurnId.set(attempt.turnId, taskChainByTaskId.get(attempt.taskId)!)
      continue
    }

    const parentChain =
      !attempt.independentInquiry && attempt.retryOfTurnId
        ? chainByTurnId.get(attempt.retryOfTurnId)
        : undefined
    const tail = parentChain?.at(-1)
    if (
      parentChain &&
      tail &&
      tail.turnId === attempt.retryOfTurnId &&
      tail.status === 'failed' &&
      tail.taskId === null
    ) {
      parentChain.push(attempt)
      chainByTurnId.set(attempt.turnId, parentChain)
    } else {
      const next = [attempt]
      chains.push(next)
      chainByTurnId.set(attempt.turnId, next)
    }
  }

  return chains
}

function loadLinkedTasks(
  store: AdeStore,
  projectId: string,
  obligationId: string
): BoardDelegationLinkedTaskView[] {
  const rows = store.db
    .prepare(
      `SELECT DISTINCT t.id, t.title, t.status, t.assignee, t.assignee_member_id,
              t.target_artifact_id, t.review_feedback,
              a.version_no AS target_version_no, a.output_label AS target_label, a.file_path AS target_path
         FROM manager_obligation_links l
         JOIN tasks t ON t.id = l.link_ref AND t.project_id = l.project_id
         LEFT JOIN assets a ON a.id = t.target_artifact_id AND a.project_id = t.project_id
        WHERE l.project_id = ? AND l.obligation_id = ? AND l.link_kind = 'task'
        ORDER BY t.created_at ASC, t.rowid ASC`
    )
    .all(projectId, obligationId) as SqlRow[]
  return rows.map((row) => {
    const filePath = row.target_path == null ? '' : String(row.target_path)
    const basename = filePath ? filePath.split(/[/\\]/).pop() ?? filePath : ''
    const label = (row.target_label == null ? '' : String(row.target_label).trim()) || basename || null
    return {
      taskId: String(row.id),
      title: String(row.title ?? ''),
      status: String(row.status ?? 'todo'),
      assignee: String(row.assignee ?? '未指派'),
      assigneeMemberId: row.assignee_member_id == null ? null : String(row.assignee_member_id),
      targetArtifactId: row.target_artifact_id == null ? null : String(row.target_artifact_id),
      targetArtifactVersionNo: row.target_version_no == null ? null : Number(row.target_version_no),
      targetArtifactLabel: label,
      reviewFeedback: row.review_feedback == null ? null : String(row.review_feedback).trim() || null
    }
  })
}

interface TurnRow extends SqlRow {
  id: string
  member_id: string
  member_name: string | null
  kind: string
  status: string
  task_id: string | null
  delegation_message_id: string | null
  result_summary: string | null
  blocker_text: string | null
  retry_of_turn_id: string | null
  independent_inquiry: number | null
  created_at: string
  finished_at: string | null
}

function loadTurnAttempts(
  store: AdeStore,
  projectId: string,
  obligationId: string,
  maxAudience: MessageAudience
): BoardDelegationAttemptView[] {
  const rows = store.db
    .prepare(
      `SELECT w.id, w.member_id, m.display_name AS member_name, w.kind, w.status, w.task_id,
              w.delegation_message_id, w.result_summary, w.blocker_text,
              json_extract(a.envelope_json, '$.action.payload.retryOfTurnId') AS retry_of_turn_id,
              json_extract(a.envelope_json, '$.action.payload.independentInquiry') AS independent_inquiry,
              w.created_at, w.finished_at, w.rowid AS sort_rowid
         FROM member_work_turns w
         LEFT JOIN team_members m ON m.id = w.member_id AND m.project_id = w.project_id
         LEFT JOIN manager_action_ledger a
           ON a.project_id = w.project_id
          AND a.action_id = w.manager_action_id
          AND a.action_kind = 'delegate_member_work'
        WHERE w.project_id = ?
          AND (
            w.obligation_id = ?
            OR EXISTS (
              SELECT 1 FROM manager_obligation_links l
               WHERE l.project_id = w.project_id
                 AND l.obligation_id = ?
                 AND l.link_kind = 'member_turn'
                 AND l.link_ref = w.id
            )
            OR (
              w.task_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM manager_obligation_links lt
                 WHERE lt.project_id = w.project_id
                   AND lt.obligation_id = ?
                   AND lt.link_kind = 'task'
                   AND lt.link_ref = w.task_id
              )
            )
          )
        ORDER BY w.created_at ASC, w.rowid ASC`
    )
    .all(projectId, obligationId, obligationId, obligationId) as TurnRow[]

  const seen = new Set<string>()
  const replyStmt = store.db.prepare(
    `SELECT * FROM team_messages
      WHERE project_id = ? AND source_kind = 'member_reply' AND source_id = ?
      ORDER BY seq DESC LIMIT 1`
  )

  const attempts: BoardDelegationAttemptView[] = []
  for (const row of rows) {
    const turnId = String(row.id)
    if (seen.has(turnId)) continue
    seen.add(turnId)

    const replyRow = replyStmt.get(projectId, `member_work_turn:${turnId}:reply`) as
      | { id?: string; body?: string | null; audience?: string | null }
      | undefined
    const replyVisible =
      replyRow && rowVisibleOnUserProjectTimeline(store, replyRow) && audienceReadableInTurn(parseMessageAudience(replyRow.audience, 'team'), maxAudience)
    const replyBody = replyVisible && replyRow?.body != null ? String(replyRow.body).trim() : ''
    const resultSummary = row.result_summary == null ? '' : String(row.result_summary).trim()
    const previewSource = replyRow && !replyVisible ? '' : replyBody || resultSummary

    attempts.push({
      turnId,
      memberId: String(row.member_id),
      memberName: row.member_name?.trim() || '未知成员',
      kind: row.kind === 'task' ? 'task' : 'inquiry',
      status: String(row.status) as BoardDelegationAttemptStatus,
      taskId: row.task_id == null ? null : String(row.task_id),
      retryOfTurnId:
        typeof row.retry_of_turn_id === 'string' && row.retry_of_turn_id.trim()
          ? row.retry_of_turn_id.trim()
          : null,
      independentInquiry: Boolean(row.independent_inquiry),
      delegationMessageId: row.delegation_message_id == null ? null : String(row.delegation_message_id),
      replyMessageId: replyVisible && replyRow?.id ? String(replyRow.id) : null,
      replyPreview: previewSource ? clampText(previewSource, REPLY_PREVIEW_MAX_CHARS) : null,
      blockerText: (replyRow && !replyVisible) || row.blocker_text == null ? null : String(row.blocker_text).trim() || null,
      hasResult: Boolean(previewSource),
      createdAt: String(row.created_at),
      finishedAt: row.finished_at == null ? null : String(row.finished_at)
    })
  }

  return attempts
}

export function listBoardDelegationOverview(
  store: AdeStore,
  input: BoardDelegationOverviewInput
): BoardDelegationOverviewResult {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  if (!projectId || !store.getProject(projectId)) {
    return { projectId, groups: [], totalGroups: 0, unlinkedInquiryGroups: 0 }
  }

  const limit = clampLimit(input.limit)
  const includeClosed = input.includeClosed === true
  const maxAudience: MessageAudience = input.maxAudience ?? 'private'

  const rows = (
    includeClosed
      ? store.db
          .prepare(
            `SELECT * FROM manager_request_obligations
              WHERE project_id = ?
              ORDER BY updated_at DESC, rowid DESC`
          )
          .all(projectId)
      : store.db
          .prepare(
            `SELECT * FROM manager_request_obligations
              WHERE project_id = ? AND state <> 'closed'
              ORDER BY updated_at DESC, rowid DESC`
          )
          .all(projectId)
  ) as SqlRow[]

  // 按 source_message_id 归组，使已 satisfied 的原问询与后续 delivery_followup 义务在同一卡片上展示推进关系。
  const bySourceMessage = new Map<string, SqlRow[]>()
  for (const row of rows) {
    const sourceMessageId = String(row.source_message_id)
    const bucket = bySourceMessage.get(sourceMessageId)
    if (bucket) {
      bucket.push(row)
    } else {
      bySourceMessage.set(sourceMessageId, [row])
    }
  }

  const groups: BoardDelegationGroupView[] = []
  for (const [sourceMessageId, bucket] of bySourceMessage.entries()) {
    const source = resolveSourceMessage(store, projectId, sourceMessageId)
    if (!source) continue
    if (!audienceReadableInTurn(source.audience, maxAudience)) continue

    const primaryRow =
      bucket.find((r) => String(r.obligation_kind ?? 'request') === 'request') ?? bucket[0]!
    const followupRows = bucket.filter(
      (r) => String(r.obligation_kind ?? 'request') === 'delivery_followup'
    )
    const latestFollowup = followupRows[0] ?? null

    const linkedTaskMap = new Map<string, BoardDelegationLinkedTaskView>()
    const attemptMap = new Map<string, BoardDelegationAttemptView>()
    for (const row of bucket) {
      const oblId = String(row.id)
      for (const t of loadLinkedTasks(store, projectId, oblId)) {
        if (!linkedTaskMap.has(t.taskId)) linkedTaskMap.set(t.taskId, t)
      }
      for (const a of loadTurnAttempts(store, projectId, oblId, maxAudience)) {
        if (!attemptMap.has(a.turnId)) attemptMap.set(a.turnId, a)
      }
    }
    const linkedTasks = [...linkedTaskMap.values()]
    const attempts = [...attemptMap.values()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.turnId.localeCompare(b.turnId)
    )

    // 纯问答（既无成员委派回合也无正式任务关联）只留在聊天，不进入看板委派页签。
    if (attempts.length === 0 && linkedTasks.length === 0) continue

    const primaryState = String(primaryRow.state) as BoardDelegationObligationState
    const followupState = latestFollowup
      ? (String(latestFollowup.state) as BoardDelegationObligationState)
      : null
    let progressionLabel: string | null = null
    if (primaryState === 'satisfied' && latestFollowup && followupState) {
      if (followupState === 'satisfied') {
        progressionLabel = '已回复 → 正式任务已交付'
      } else if (followupState === 'waiting_ceo') {
        progressionLabel = '已回复 → 待确认正式任务'
      } else {
        progressionLabel = '已回复 → 正式任务待交付'
      }
    }
    const latestUpdatedAt = bucket.reduce(
      (max, r) => (String(r.updated_at) > max ? String(r.updated_at) : max),
      String(primaryRow.updated_at)
    )

    groups.push({
      obligationId: String(primaryRow.id),
      sourceMessageId,
      sourceExcerpt: source.excerpt,
      audience: source.audience,
      state: primaryState,
      linkedTasks,
      attemptChains: buildAttemptChains(attempts),
      hasUnlinkedInquiry:
        linkedTasks.length === 0 &&
        attempts.some((attempt) => attempt.kind === 'inquiry' && !attempt.taskId),
      followupObligationId: latestFollowup ? String(latestFollowup.id) : null,
      followupState,
      progressionLabel,
      createdAt: String(primaryRow.created_at),
      updatedAt: latestUpdatedAt
    })

    if (groups.length >= limit) break
  }

  return {
    projectId,
    groups,
    totalGroups: groups.length,
    unlinkedInquiryGroups: groups.filter((group) => group.hasUnlinkedInquiry).length
  }
}
