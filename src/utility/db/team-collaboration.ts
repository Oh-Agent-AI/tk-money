/**
 * D5-D DE-Base / D5-E E1 最小共享实现：项目成员、统一消息表、幂等回执与共享变更序列。
 * 不另建 task_comments 表；任务评论与项目群消息是同一 team_messages 行的不同投影。
 */
import { createHash } from 'node:crypto'
import type { BotMessage } from '../../shared/contracts'
import {
  DEFAULT_USER_MESSAGE_AUDIENCE,
  audienceAtLeast,
  isMessageAudience,
  isUserVisibleRestrictedAudience,
  parseMessageAudience,
  type MessageAudience
} from '../../shared/orchestrator-audience'
import type {
  TeamChangeView,
  TeamIncrementalItem,
  TeamIncrementalPage,
  TeamMemberView,
  TeamMessageView,
  TeamMode,
  TeamPage,
  TeamReceipt,
  TeamSend,
  TeamVisibility
} from '../../shared/team-contracts'
import {
  TEAM_MAX_MENTIONS,
  TEAM_PAGE_SIZE,
  TEAM_SEND_ALLOWED_KEYS,
  TEAM_TEXT_MAX_CHARS,
  TEAM_TIMELINE_PAGE_SIZE
} from '../../shared/team-contracts'
import type { WorkerArtifactShare, WorkerMessageArtifactRef, WorkerScope } from '../../shared/worker-collaboration-contracts'
import type { MemberRouteReceipt } from '../../shared/member-contracts'
import { buildManagerRouteReceiptItem, listMemberRouteReceipts } from '../members/group-receipts'
import { getWorkOrderTaskLink } from './work-orders'
import {
  canMemberSeeMessageRow,
  createTeamDeliveriesForMessage,
  emitTeamChangedHint,
  getMemberAuthorizedTaskIds,
  getMemberGrantedRestrictedTaskIds,
  teamReceiptForRow
} from './team-deliveries'
import { getWorkerArtifactShare, getWorkerScope, listWorkerArtifactShares, listWorkerScopes } from './worker-collaboration'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { syncContextIndexForTeamMessageRow } from '../search/context-index'
import {
  isQueuedSendReceipt,
  isUncertainSendReceipt,
  type BotSendResponse
} from '../../shared/chat/send-contract'
import {
  completeChatSendRequest,
  failChatSendRequestBeforeDispatch,
  getChatSendRequest,
  getChatSendRequestById,
  insertChatSendRequest,
  markChatSendRequestDispatched,
  markChatSendRequestUncertain,
  resetChatSendRequestForRetry,
  type ChatSendRequestRecord
} from './chat-send-requests'
import type { AdeStore } from './store'

export class TeamCollaborationError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'TeamCollaborationError'
  }
}

function fail(code: string, message: string): never {
  throw new TeamCollaborationError(code, message)
}

function parseJson<T>(value: unknown, fallback: T): T {
  try {
    if (typeof value !== 'string' || !value) return fallback
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function cleanString(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string') fail('TEAM_INVALID', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) fail('TEAM_INVALID', `${field} 不能为空`)
  if (trimmed.length > max) fail('TEAM_INVALID', `${field} 超过长度上限 ${max}`)
  return trimmed
}

function optionalString(value: unknown, field: string, max = 256): string | null {
  if (value == null) return null
  if (typeof value !== 'string') fail('TEAM_INVALID', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) fail('TEAM_INVALID', `${field} 不能为空字符串`)
  if (trimmed.length > max) fail('TEAM_INVALID', `${field} 超过长度上限 ${max}`)
  return trimmed
}

function requireProject(store: AdeStore, projectId: string): void {
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
}

export function initializeTeamProject(store: AdeStore, projectId: string): void {
  ensureDefaultTeam(store, projectId)
  const now = nowIso()
  store.db.prepare(`
    INSERT INTO team_project_settings (project_id, sync_enabled, enabled_at, created_at, updated_at)
    VALUES (?, 1, ?, ?, ?)
    ON CONFLICT(project_id) DO NOTHING
  `).run(projectId, now, now, now)
}

export function isTeamSyncEnabled(store: AdeStore, projectId: string): boolean {
  const row = store.db.prepare('SELECT sync_enabled FROM team_project_settings WHERE project_id = ?')
    .get(projectId) as { sync_enabled?: number } | undefined
  return Number(row?.sync_enabled ?? 0) === 1
}

export function setTeamSyncEnabled(store: AdeStore, projectId: string, enabled: boolean): void {
  requireProject(store, projectId)
  withTransaction(store, () => {
    const now = nowIso()
    store.db.prepare(`
      INSERT INTO team_project_settings (project_id, sync_enabled, enabled_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        sync_enabled = excluded.sync_enabled,
        enabled_at = CASE WHEN excluded.sync_enabled = 1 THEN COALESCE(team_project_settings.enabled_at, excluded.enabled_at) ELSE team_project_settings.enabled_at END,
        updated_at = excluded.updated_at
    `).run(projectId, enabled ? 1 : 0, enabled ? now : null, now, now)
    if (!enabled) {
      const publishedTasks = store.db.prepare(`
        SELECT * FROM team_messages
         WHERE project_id = ? AND origin_surface = 'task' AND visibility = 'project' AND published_to_project_at IS NOT NULL
      `).all(projectId) as SqlRow[]
      for (const row of publishedTasks) {
        retractRowFromProject(store, row, now)
      }
    }
  })
}

/** 权限收紧/切回仅任务内：群投影撤下并写无正文的 remove 变更供缓存失效，原任务内记录保留。 */
function retractRowFromProject(store: AdeStore, row: SqlRow, now: string): void {
  const id = String(row.id)
  const projectId = String(row.project_id)
  const revision = Number(row.revision) + 1
  store.db.prepare(`
    UPDATE team_messages
       SET visibility = 'task', published_to_project_at = NULL, revision = ?, updated_at = ?
     WHERE id = ? AND project_id = ?
  `).run(revision, now, id, projectId)
  appendTeamChange(store, {
    projectId,
    messageId: id,
    revision,
    op: 'remove',
    taskId: row.task_id == null ? null : String(row.task_id)
  })
  store.db.prepare(`
    UPDATE team_deliveries
       SET state = 'cancelled', reason_code = 'MESSAGE_RETRACTED', lease_until = NULL, updated_at = ?
     WHERE message_id = ? AND state IN ('queued', 'deferred')
  `).run(now, id)
}

export function unpublishTeamMessageReference(store: AdeStore, input: {
  projectId: string
  messageId: string
}): TeamReceipt {
  const projectId = cleanString(input.projectId, 'projectId')
  const messageId = cleanString(input.messageId, 'messageId')
  requireProject(store, projectId)
  const receipt = withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
      .get(messageId, projectId) as SqlRow | undefined
    if (!row) fail('TEAM_MESSAGE_NOT_FOUND', `消息不存在：${messageId}`)
    if (row.published_to_project_at == null || String(row.visibility) !== 'project') {
      return receiptFromRow(store, row)
    }
    retractRowFromProject(store, row, nowIso())
    return receiptFromRow(store, store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(messageId) as SqlRow)
  })
  emitTeamChangedHint(store, projectId, 'team:retract')
  return receipt
}

/** 每个项目一个默认用户成员与一个默认管家成员；重复或并发调用幂等。 */
export function ensureDefaultTeam(store: AdeStore, projectId: string): { user: TeamMemberView; manager: TeamMemberView } {
  requireProject(store, projectId)
  return withTransaction(store, () => {
    const ensure = (kind: 'user' | 'manager', displayName: string, role: string): TeamMemberView => {
      const find = (): TeamMemberView | undefined => {
        const row = store.db.prepare(
          'SELECT * FROM team_members WHERE project_id = ? AND kind = ? ORDER BY created_at ASC, rowid ASC LIMIT 1'
        ).get(projectId, kind) as SqlRow | undefined
        return row ? rowToMember(row) : undefined
      }
      const found = find()
      if (found) return found
      const id = newId('tmm')
      const now = nowIso()
      try {
        store.db.prepare(`
          INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?)
        `).run(id, projectId, kind, displayName, role, now, now)
        return {
          id,
          projectId,
          kind,
          displayName,
          role,
          runtimeBindingRef: null,
          status: 'active',
          createdAt: now
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const winner = message.includes('UNIQUE') ? find() : undefined
        if (winner) return winner
        throw error
      }
    }
    const user = ensure('user', '用户', 'user')
    const manager = ensure('manager', '管家', 'manager')
    return { user, manager }
  })
}

/** 每项目唯一、可跨重启确定性恢复的欢迎消息；不占 team_messages 行也不产生第二份业务正文。 */
export function getTeamWelcome(store: AdeStore, projectId: string): TeamMessageView {
  const project = store.getProject(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  const team = ensureDefaultTeam(store, projectId)
  return {
    id: `twelcome_${projectId}`,
    projectId,
    seq: 0,
    authorMemberId: team.manager.id,
    authorKind: 'manager',
    authorName: team.manager.displayName,
    originSurface: 'system',
    sourceKind: 'team_welcome',
    sourceId: projectId,
    revision: 1,
    mode: 'notice',
    visibility: 'project',
    audience: 'team',
    body: `欢迎来到「${project.name}」项目工作群。在这里直接告诉我目标、预算或范围，我会沿用原计划预览与确认流程推进；也可以点进任务卡讨论具体任务。`,
    replyToId: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    artifactRefs: [],
    publishedToProjectAt: team.manager.createdAt,
    createdAt: team.manager.createdAt
  }
}

function rowToMember(row: SqlRow): TeamMemberView {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: String(row.kind) as TeamMemberView['kind'],
    displayName: String(row.display_name),
    role: String(row.role ?? ''),
    runtimeBindingRef: row.runtime_binding_ref == null ? null : String(row.runtime_binding_ref),
    status: String(row.status) as TeamMemberView['status'],
    createdAt: String(row.created_at)
  }
}

function listTeamMembersRaw(store: AdeStore, projectId: string): TeamMemberView[] {
  const rows = store.db
    .prepare('SELECT * FROM team_members WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToMember)
}

export function listTeamMembers(store: AdeStore, projectId: string): TeamMemberView[] {
  requireProject(store, projectId)
  ensureDefaultTeam(store, projectId)
  return listTeamMembersRaw(store, projectId)
}

/**
 * 只读名册：不补建默认团队、不写库。管家每回合预取的项目状态与只读工具走这里——
 * 读路径不能顺手开写事务；需要保证默认团队存在的路径仍用 listTeamMembers。
 */
export function listTeamMembersReadOnly(store: AdeStore, projectId: string): TeamMemberView[] {
  requireProject(store, projectId)
  return listTeamMembersRaw(store, projectId)
}

export function getDefaultTeamPrincipal(store: AdeStore, projectId: string): TeamMemberView {
  return ensureDefaultTeam(store, projectId).user
}

function validateArtifactRefs(
  store: AdeStore,
  projectId: string,
  raw: unknown
): WorkerMessageArtifactRef[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) fail('TEAM_INVALID', 'artifactRefs 必须是数组')
  if (raw.length > 50) fail('TEAM_INVALID', 'artifactRefs 数量过多')
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('TEAM_INVALID', 'artifactRef 必须是对象')
    const record = item as Record<string, unknown>
    const allowed = new Set(['artifactId', 'versionNo', 'sha256', 'shareId'])
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) fail('TEAM_INVALID', `artifactRef 不接受字段 ${key}`)
    }
    const artifactId = cleanString(record.artifactId, 'artifactRefs.artifactId')
    const versionNo = Number(record.versionNo)
    if (!Number.isInteger(versionNo) || versionNo < 1) fail('TEAM_INVALID', 'artifactRefs.versionNo 必须是正整数')
    const sha256 = cleanString(record.sha256, 'artifactRefs.sha256', 128)
    const shareId = record.shareId == null ? null : cleanString(record.shareId, 'artifactRefs.shareId')
    const asset = store.getAsset(artifactId)
    if (!asset || asset.projectId !== projectId) {
      fail('TEAM_ARTIFACT_INVALID', `产物不存在或不属于当前项目：${artifactId}`)
    }
    if (asset.versionNo !== versionNo || asset.sha256.trim().toLowerCase() !== sha256.trim().toLowerCase()) {
      fail('TEAM_ARTIFACT_INVALID', `产物引用版本或摘要不匹配：${artifactId}`)
    }
    return { artifactId, versionNo, sha256, shareId }
  })
}

function validateTeamSend(store: AdeStore, raw: unknown): TeamSend {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('TEAM_INVALID', 'TeamSend 必须是对象')
  const record = raw as Record<string, unknown>
  const allowed = new Set<string>(TEAM_SEND_ALLOWED_KEYS)
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail('TEAM_INVALID', `TeamSend 不接受字段 ${key}`)
  }
  const projectId = cleanString(record.projectId, 'projectId')
  requireProject(store, projectId)
  const clientRequestId = cleanString(record.clientRequestId, 'clientRequestId', 256)
  if (record.operationKind !== 'message') fail('TEAM_INVALID', 'operationKind 必须是 message')
  if (typeof record.text !== 'string') fail('TEAM_INVALID', 'text 必须是字符串')
  const text = record.text.trim()
  if (!text) fail('TEAM_INVALID', '正文不能为空')
  if (text.length > TEAM_TEXT_MAX_CHARS) {
    fail('TEAM_TEXT_TOO_LONG', `正文超过上限 ${TEAM_TEXT_MAX_CHARS} 字符`)
  }
  const mode = record.mode == null ? 'discuss' : String(record.mode) as TeamMode
  if (!['discuss', 'ask', 'notice'].includes(mode)) fail('TEAM_INVALID', `未知消息模式：${String(record.mode)}`)
  const taskId = optionalString(record.taskId, 'taskId')
  if (taskId) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  }
  const runId = optionalString(record.runId, 'runId')
  if (runId) {
    const run = store.getAgentRun(runId)
    if (!run || run.projectId !== projectId) fail('TEAM_RUN_INVALID', `运行不存在或不属于当前项目：${runId}`)
    if (taskId && run.taskId !== taskId) fail('TEAM_RUN_INVALID', '运行不属于指定任务')
  }
  const replyToId = optionalString(record.replyToId, 'replyToId')
  if (replyToId) {
    const parent = store.db.prepare('SELECT project_id FROM team_messages WHERE id = ?').get(replyToId) as SqlRow | undefined
    if (!parent || String(parent.project_id) !== projectId) fail('TEAM_REPLY_INVALID', '回复的消息不存在或不属于当前项目')
  }
  const mentionIds = record.mentionIds == null ? [] : record.mentionIds
  if (!Array.isArray(mentionIds) || mentionIds.some((id) => typeof id !== 'string')) {
    fail('TEAM_INVALID', 'mentionIds 必须是字符串数组')
  }
  const uniqueMentions = [...new Set((mentionIds as string[]).map((id) => id.trim()).filter(Boolean))]
  if (uniqueMentions.length > TEAM_MAX_MENTIONS) {
    fail('TEAM_TOO_MANY_MENTIONS', `每次明确提及最多 ${TEAM_MAX_MENTIONS} 人`)
  }
  for (const memberId of uniqueMentions) {
    const member = store.db.prepare('SELECT project_id, status FROM team_members WHERE id = ?').get(memberId) as SqlRow | undefined
    if (!member || String(member.project_id) !== projectId) fail('TEAM_MENTION_INVALID', `提及的成员不存在：${memberId}`)
    if (String(member.status) !== 'active') fail('TEAM_MENTION_INVALID', `提及的成员已停用：${memberId}`)
  }
  if (record.publishToProject !== undefined && typeof record.publishToProject !== 'boolean') {
    fail('TEAM_INVALID', 'publishToProject 必须是布尔值')
  }
  if (record.requestReply !== undefined && typeof record.requestReply !== 'boolean') {
    fail('TEAM_INVALID', 'requestReply 必须是布尔值')
  }
  if (record.audience !== undefined && !isMessageAudience(record.audience)) {
    fail('TEAM_INVALID', 'audience 必须是 team、control 或 private')
  }
  const audience = record.audience === undefined ? DEFAULT_USER_MESSAGE_AUDIENCE : record.audience
  if (audience === 'private') {
    for (const memberId of uniqueMentions) {
      const member = store.db.prepare('SELECT kind FROM team_members WHERE id = ?').get(memberId) as { kind?: string } | undefined
      if (member?.kind === 'agent') fail('TEAM_PRIVATE_MENTION', '仅 Manager 可见的消息不能同时 @Agent')
    }
  }
  const artifactRefs = validateArtifactRefs(store, projectId, record.artifactRefs)
  return {
    projectId,
    clientRequestId,
    operationKind: 'message',
    text,
    ...(uniqueMentions.length > 0 ? { mentionIds: uniqueMentions } : {}),
    ...(replyToId ? { replyToId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    ...(record.publishToProject !== undefined ? { publishToProject: Boolean(record.publishToProject) } : {}),
    ...(record.requestReply !== undefined ? { requestReply: Boolean(record.requestReply) } : {}),
    ...(record.mode !== undefined ? { mode } : {}),
    audience
  }
}

function resolveSendAudience(store: AdeStore, send: TeamSend): MessageAudience {
  let audience = send.audience ?? DEFAULT_USER_MESSAGE_AUDIENCE
  if (send.replyToId) {
    const parent = store.db.prepare('SELECT audience FROM team_messages WHERE id = ? AND project_id = ?')
      .get(send.replyToId, send.projectId) as { audience?: string } | undefined
    if (parent) audience = audienceAtLeast(audience, parseMessageAudience(parent.audience, 'team'))
  }
  return audience
}

function normalizedPayloadHash(send: TeamSend): string {
  const canonical = {
    clientRequestId: send.clientRequestId,
    operationKind: send.operationKind,
    projectId: send.projectId,
    text: send.text,
    taskId: send.taskId ?? null,
    runId: send.runId ?? null,
    replyToId: send.replyToId ?? null,
    mode: send.mode ?? 'discuss',
    mentionIds: [...(send.mentionIds ?? [])].sort(),
    artifactRefs: (send.artifactRefs ?? []).map((ref) => ({
      artifactId: ref.artifactId,
      versionNo: ref.versionNo,
      sha256: ref.sha256,
      shareId: ref.shareId ?? null
    })),
    publishToProject: send.publishToProject ?? null,
    requestReply: send.requestReply ?? null,
    audience: send.audience ?? DEFAULT_USER_MESSAGE_AUDIENCE
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

function visibilityRank(visibility: TeamVisibility): number {
  if (visibility === 'restricted') return 0
  if (visibility === 'task') return 1
  return 2
}

function minimumVisibility(a: TeamVisibility, b: TeamVisibility): TeamVisibility {
  return visibilityRank(a) <= visibilityRank(b) ? a : b
}

function isRestrictedTask(store: AdeStore, taskId: string | null | undefined): boolean {
  if (!taskId) return false
  return Boolean(getWorkOrderTaskLink(store, taskId))
}

const PUBLISH_RESTRICTED_REASON = 'PUBLISH_RESTRICTED_CONTENT'
const TEAM_SYNC_DISABLED_REASON = 'TEAM_SYNC_DISABLED'
const ARTIFACT_FORBIDDEN_REASON = 'TEAM_ARTIFACT_FORBIDDEN'
const TEAM_PUBLISH_AUDIT_ACTION = 'team.publish_reference'

interface ActorContext {
  principalId: string
  scope: WorkerScope | null
  hasScopeIdentity: boolean
  memberActive: boolean | null
}

function blockedReceipt(reasonCode: string): TeamReceipt {
  return {
    messageId: '',
    seq: 0,
    status: 'blocked',
    displaySurface: 'task',
    deliveryIds: [],
    reasonCode
  }
}

function resolveActorContext(
  store: AdeStore,
  projectId: string,
  principalId: string,
  runId: string | null = null,
  authorMemberId: string | null = null
): ActorContext {
  const memberRow = store.db.prepare('SELECT kind, status, runtime_binding_ref FROM team_members WHERE id = ? AND project_id = ?')
    .get(principalId, projectId) as SqlRow | undefined
  const memberActive = memberRow ? String(memberRow.status) === 'active' : null
  let scope: WorkerScope | null = null
  let hasScopeIdentity = false

  const bindScope = (candidate: WorkerScope | null | undefined): boolean => {
    hasScopeIdentity = true
    if (!candidate || candidate.projectId !== projectId) {
      scope = null
      return false
    }
    scope = candidate
    return true
  }

  const bindingRef = memberRow?.runtime_binding_ref != null && String(memberRow.runtime_binding_ref).trim() !== ''
    ? String(memberRow.runtime_binding_ref)
    : null
  if (bindingRef) {
    bindScope(getWorkerScope(store, bindingRef))
  } else {
    if (!memberRow || String(memberRow.kind) !== 'user') {
      const direct = getWorkerScope(store, principalId)
      if (direct) bindScope(direct)
    }
    if (!scope && !hasScopeIdentity && runId) {
      const matches = listWorkerScopes(store, { projectId }).filter((item) => item.runId === runId)
      if (matches.length > 0) bindScope(matches.find((item) => item.status === 'active') ?? matches[0])
    }
    if (!scope && !hasScopeIdentity && !memberRow) {
      const matches = listWorkerScopes(store, { projectId }).filter((item) => item.workerId === principalId)
      if (matches.length > 0) bindScope(matches.find((item) => item.status === 'active') ?? matches[0])
    }
    if (!scope && !hasScopeIdentity && authorMemberId) {
      const author = store.db.prepare('SELECT runtime_binding_ref FROM team_members WHERE id = ? AND project_id = ?')
        .get(authorMemberId, projectId) as SqlRow | undefined
      if (author?.runtime_binding_ref != null && String(author.runtime_binding_ref).trim() !== '') {
        bindScope(getWorkerScope(store, String(author.runtime_binding_ref)))
      }
    }
  }
  return { principalId, scope, hasScopeIdentity, memberActive }
}

function taskAudienceActorContext(principalId: string): ActorContext {
  return { principalId, scope: null, hasScopeIdentity: false, memberActive: true }
}

function actorCanUseProject(actor: ActorContext, projectId: string): boolean {
  if (actor.hasScopeIdentity) {
    return Boolean(actor.scope && actor.scope.projectId === projectId && actor.scope.status === 'active')
  }
  return actor.memberActive === true
}

interface ArtifactAudienceResult {
  taskAllowed: boolean
  projectAllowed: boolean
  taskReasonCode: string
}

function activeShareForTask(
  store: AdeStore,
  projectId: string,
  taskId: string,
  artifactId: string,
  orderId?: string
): WorkerArtifactShare | null {
  const shares = listWorkerArtifactShares(store, { projectId, targetTaskId: taskId, artifactId, state: 'active' })
    .filter((share) => share.state === 'active' && (orderId === undefined || share.orderId === orderId))
  return shares[0] ?? null
}

export function evaluateArtifactAudience(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string | null
    ref: WorkerMessageArtifactRef
    actor: ActorContext
    checkActorScope: boolean
  }
): ArtifactAudienceResult {
  const { projectId, taskId, ref, actor } = input
  const asset = store.getAsset(ref.artifactId)
  if (!asset || asset.projectId !== projectId) {
    return { taskAllowed: false, projectAllowed: false, taskReasonCode: 'TEAM_ARTIFACT_INVALID' }
  }
  const snapshotMatches =
    asset.versionNo === ref.versionNo && asset.sha256.trim().toLowerCase() === ref.sha256.trim().toLowerCase()
  const sourceRestricted = isRestrictedTask(store, asset.taskId)
  const scope = actor.hasScopeIdentity ? actor.scope : null

  if (ref.shareId !== null) {
    const share = getWorkerArtifactShare(store, ref.shareId)
    if (
      !share ||
      share.projectId !== projectId ||
      share.artifactId !== ref.artifactId ||
      share.artifactVersionNo !== ref.versionNo ||
      share.artifactSha256.trim().toLowerCase() !== ref.sha256.trim().toLowerCase()
    ) {
      return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
    }
    if (share.state !== 'active') {
      return { taskAllowed: false, projectAllowed: false, taskReasonCode: share.stateCode || ARTIFACT_FORBIDDEN_REASON }
    }
    if (!taskId || share.targetTaskId !== taskId) {
      return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
    }
    if (input.checkActorScope && scope) {
      if (scope.status !== 'active' || scope.taskId !== share.targetTaskId || scope.orderId !== share.orderId) {
        return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
      }
    }
  } else {
    const isOwnTaskAsset = asset.taskId !== null && asset.taskId === taskId
    const isImported = asset.taskId === null
    if (!isOwnTaskAsset && !isImported) {
      if (input.checkActorScope && scope && scope.status !== 'active') {
        return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
      }
      const needsTaskShare = sourceRestricted || scope !== null
      const coveringShare = taskId
        ? activeShareForTask(store, projectId, taskId, asset.id, scope && needsTaskShare ? scope.orderId : undefined)
        : null
      if (needsTaskShare && !coveringShare) {
        return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
      }
      if (input.checkActorScope && scope && (!taskId || scope.taskId !== taskId)) {
        return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
      }
      if (input.checkActorScope && scope && asset.taskId !== scope.taskId) {
        const inManifest = scope.inputManifest.artifacts.some((entry) => entry.artifactId === asset.id)
        if (!inManifest) {
          const scopeShare = activeShareForTask(store, projectId, scope.taskId, asset.id, scope.orderId)
          if (!scopeShare) {
            return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
          }
        }
      }
    } else if (input.checkActorScope && scope && asset.taskId !== null && asset.taskId !== scope.taskId) {
      return { taskAllowed: false, projectAllowed: false, taskReasonCode: ARTIFACT_FORBIDDEN_REASON }
    }
  }

  const projectAllowed =
    !sourceRestricted &&
    snapshotMatches &&
    (!input.checkActorScope || actorCanUseProject(actor, projectId))
  return { taskAllowed: true, projectAllowed, taskReasonCode: 'OK' }
}

function parseRowArtifactRefs(row: SqlRow): WorkerMessageArtifactRef[] {
  const refs = parseJson<WorkerMessageArtifactRef[]>(row.artifact_refs_json, [])
  return Array.isArray(refs) ? refs : []
}

interface EffectiveVisibilityResult {
  visibility: TeamVisibility
  projectAllowed: boolean
  canProjectNow: boolean
  taskAllowed: boolean
  reasonCode: string | null
}

/**
 * 发送、二次公开与项目群读取共用的唯一可见范围计算：任务/工单限制、父消息链（含公开投影与来源）、
 * 产物/Share 权限、当前 actor 授权与项目同步设置都在同一处收敛。
 */
function resolveEffectiveMessageVisibility(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string | null
    replyToId: string | null
    artifactRefs: WorkerMessageArtifactRef[]
    actor: ActorContext
    checkActor: boolean
    publishToProject: boolean | undefined
    checkSync: boolean
    rowId?: string
    visited?: Set<string>
  }
): EffectiveVisibilityResult {
  const visited = input.visited ?? new Set<string>()
  if (input.rowId && visited.has(input.rowId)) {
    return {
      visibility: 'restricted',
      projectAllowed: false,
      canProjectNow: false,
      taskAllowed: true,
      reasonCode: PUBLISH_RESTRICTED_REASON
    }
  }
  const nextVisited = new Set(visited)
  if (input.rowId) nextVisited.add(input.rowId)

  const taskRestricted = isRestrictedTask(store, input.taskId)
  const task = input.taskId ? store.getTask(input.taskId) : null
  const taskInvalid = Boolean(input.taskId && (!task || task.projectId !== input.projectId))
  const taskOnlyVisibility: TeamVisibility = taskRestricted || taskInvalid ? 'restricted' : 'task'

  const scopeMismatch = Boolean(
    input.actor.hasScopeIdentity && input.actor.scope && input.taskId && input.actor.scope.taskId !== input.taskId
  )
  const actorOk = !input.checkActor || (actorCanUseProject(input.actor, input.projectId) && !scopeMismatch)

  let parentProjectOk = true
  let parentCeiling: TeamVisibility = 'project'
  if (input.replyToId) {
    const parent = store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
      .get(input.replyToId, input.projectId) as SqlRow | undefined
    const parentTaskId = parent?.task_id == null ? null : String(parent.task_id)
    const crossTask = Boolean(parentTaskId && input.taskId && parentTaskId !== input.taskId)
    if (!parent || crossTask) {
      parentProjectOk = false
      parentCeiling = 'restricted'
    } else {
      const parentResolution = resolveEffectiveMessageVisibility(store, {
        projectId: input.projectId,
        taskId: parentTaskId,
        replyToId: parent.reply_to_id == null ? null : String(parent.reply_to_id),
        artifactRefs: parseRowArtifactRefs(parent),
        actor: taskAudienceActorContext(String(parent.principal_id ?? '')),
        checkActor: false,
        publishToProject: true,
        checkSync: false,
        rowId: String(parent.id),
        visited: nextVisited
      })
      parentProjectOk =
        String(parent.visibility) === 'project' &&
        parent.published_to_project_at != null &&
        parentResolution.projectAllowed
      parentCeiling = parentProjectOk
        ? 'project'
        : minimumVisibility(String(parent.visibility) as TeamVisibility, parentResolution.visibility === 'restricted' ? 'restricted' : 'task')
    }
  }

  const refChecks = input.artifactRefs.map((ref) =>
    evaluateArtifactAudience(store, {
      projectId: input.projectId,
      taskId: input.taskId,
      ref,
      actor: input.actor,
      checkActorScope: input.checkActor
    })
  )
  const taskAllowed = refChecks.every((check) => check.taskAllowed)
  const refsProjectAllowed = refChecks.every((check) => check.taskAllowed && check.projectAllowed)

  const nonParentProjectAllowed = !taskRestricted && !taskInvalid && actorOk && refsProjectAllowed
  const projectAllowed = nonParentProjectAllowed && parentProjectOk
  const syncOk = !input.checkSync || isTeamSyncEnabled(store, input.projectId)
  const canProjectNow = projectAllowed && syncOk
  const reasonCode = !nonParentProjectAllowed
    ? PUBLISH_RESTRICTED_REASON
    : !syncOk
      ? TEAM_SYNC_DISABLED_REASON
      : !parentProjectOk
        ? PUBLISH_RESTRICTED_REASON
        : null
  const fallbackVisibility = minimumVisibility(
    taskOnlyVisibility,
    minimumVisibility(parentCeiling, refsProjectAllowed ? 'project' : 'task')
  )
  const visibility: TeamVisibility = canProjectNow && input.publishToProject !== false ? 'project' : fallbackVisibility

  return { visibility, projectAllowed, canProjectNow, taskAllowed, reasonCode }
}

function userProjectTimelineSql(): string {
  return `(
    (visibility = 'project' AND published_to_project_at IS NOT NULL)
    OR (visibility = 'restricted' AND task_id IS NULL AND audience IN ('control', 'private'))
  )`
}

export function rowVisibleOnUserProjectTimeline(store: AdeStore, row: SqlRow): boolean {
  const audience = parseMessageAudience(row.audience, 'team')
  if (
    (audience === 'control' || audience === 'private') &&
    String(row.visibility) === 'restricted' &&
    row.task_id == null
  ) {
    return true
  }
  return rowAllowedInProjectAudience(store, row)
}

function rowAllowedInProjectAudience(store: AdeStore, row: SqlRow): boolean {
  if (String(row.visibility) !== 'project' || row.published_to_project_at == null) return false
  const result = resolveEffectiveMessageVisibility(store, {
    projectId: String(row.project_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    replyToId: row.reply_to_id == null ? null : String(row.reply_to_id),
    artifactRefs: parseRowArtifactRefs(row),
    actor: taskAudienceActorContext(String(row.principal_id ?? '')),
    checkActor: false,
    publishToProject: true,
    checkSync: false,
    rowId: String(row.id)
  })
  return result.canProjectNow
}

export function isProjectMessageReadable(store: AdeStore, projectId: string, messageId: string): boolean {
  const row = store.db.prepare('SELECT * FROM team_messages WHERE project_id = ? AND id = ?')
    .get(projectId, messageId) as SqlRow | undefined
  return !!row && parseMessageAudience(row.audience, 'team') === 'team' && rowAllowedInProjectAudience(store, row)
}

export function isRowAllowedInProjectAudience(store: AdeStore, row: SqlRow): boolean {
  return rowAllowedInProjectAudience(store, row)
}

/**
 * 成员视角的消息行可见性统一判定：
 * - 若消息带有 shareId 产物引用且任一 share 已撤销/失效，立即拒绝返回（含项目公开与任务内）；
 * - 若消息标为 project 但不再满足项目公开受众（如任务转受限、父消息撤回、产物 share 撤销），
 *   仅允许对所属任务具备直接任务级授权且产物引用仍有效的成员可见，否则一律拒读并触发 remove。
 */
export function isRowAllowedForMemberAudience(
  store: AdeStore,
  row: SqlRow,
  memberId: string,
  grantedTaskIds: readonly string[],
  grantedRestrictedTaskIds: readonly string[],
  boundTaskId: string | null = null
): boolean {
  if (!canMemberSeeMessageRow(store, row, memberId, grantedTaskIds, grantedRestrictedTaskIds, boundTaskId)) {
    return false
  }
  const refs = parseRowArtifactRefs(row)
  const taskId = row.task_id == null ? null : String(row.task_id)
  if (refs.length > 0) {
    const actor = taskAudienceActorContext(String(row.principal_id ?? ''))
    const allRefsTaskAllowed = refs.every((ref) =>
      evaluateArtifactAudience(store, {
        projectId: String(row.project_id),
        taskId,
        ref,
        actor,
        checkActorScope: false
      }).taskAllowed
    )
    if (!allRefsTaskAllowed) return false
  }
  if (String(row.visibility) === 'project' && row.published_to_project_at != null) {
    if (rowAllowedInProjectAudience(store, row)) return true
    if (taskId === null) return false
    if (isRestrictedTask(store, taskId)) return grantedRestrictedTaskIds.includes(taskId)
    return grantedTaskIds.includes(taskId) || taskId === boundTaskId
  }
  return true
}

export function latestProjectChangeSeq(store: AdeStore, projectId: string): number {
  const row = store.db
    .prepare('SELECT COALESCE(MAX(change_seq), 0) AS m FROM team_changes WHERE project_id = ?')
    .get(projectId) as { m?: number | bigint } | undefined
  return Number(row?.m ?? 0)
}

function rowToTaskAudienceView(store: AdeStore, row: SqlRow): TeamMessageView {
  const view = rowToMessageView(store, row)
  const taskId = view.taskId
  const actor = taskAudienceActorContext(String(row.principal_id ?? ''))
  return {
    ...view,
    artifactRefs: view.artifactRefs.filter(
      (ref) =>
        evaluateArtifactAudience(store, {
          projectId: view.projectId,
          taskId,
          ref,
          actor,
          checkActorScope: false
        }).taskAllowed
    )
  }
}

interface PublishLedgerRecord {
  kind: 'team_publish_reference'
  projectId: string
  operationKind: 'publish'
  principalId: string
  clientRequestId: string
  messageId: string
  taskId: string
  receipt: TeamReceipt
}

function publishLedgerId(projectId: string, principalId: string, clientRequestId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, 'publish', principalId, clientRequestId]))
    .digest('hex')
  return `tpub_${digest}`
}

function readPublishLedger(
  store: AdeStore,
  projectId: string,
  principalId: string,
  clientRequestId: string
): PublishLedgerRecord | null {
  const id = publishLedgerId(projectId, principalId, clientRequestId)
  const row = store.db.prepare('SELECT metadata_json FROM audit_logs WHERE id = ? AND action = ?')
    .get(id, TEAM_PUBLISH_AUDIT_ACTION) as { metadata_json?: string } | undefined
  if (!row) return null
  const record = parseJson<PublishLedgerRecord | null>(row.metadata_json, null)
  if (!record || record.kind !== 'team_publish_reference') return null
  return record
}

function writePublishLedger(store: AdeStore, record: PublishLedgerRecord): void {
  const id = publishLedgerId(record.projectId, record.principalId, record.clientRequestId)
  store.db.prepare(`
    INSERT INTO audit_logs (id, project_id, task_id, actor, action, decision, reason, metadata_json, created_at)
    VALUES (?, ?, NULL, ?, ?, 'allowed', ?, ?, ?)
  `).run(
    id,
    record.projectId,
    record.principalId,
    TEAM_PUBLISH_AUDIT_ACTION,
    '任务消息公开到项目群的幂等回执',
    JSON.stringify(record),
    nowIso()
  )
}

function nextSeq(store: AdeStore, table: 'team_messages' | 'team_changes', column: 'seq' | 'change_seq', projectId: string): number {
  const row = store.db
    .prepare(`SELECT COALESCE(MAX(${column}), 0) + 1 AS next FROM ${table} WHERE project_id = ?`)
    .get(projectId) as { next?: number }
  return Number(row?.next ?? 1)
}

function appendTeamChange(
  store: AdeStore,
  input: { projectId: string; messageId: string; revision: number; op: 'upsert' | 'remove'; taskId: string | null }
): TeamChangeView {
  const now = nowIso()
  let lastError: unknown = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const changeSeq = nextSeq(store, 'team_changes', 'change_seq', input.projectId)
    const id = newId('tchg')
    try {
      store.db.prepare(`
        INSERT INTO team_changes (id, project_id, change_seq, message_id, revision, op, task_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, input.projectId, changeSeq, input.messageId, input.revision, input.op, input.taskId, now)
      return {
        projectId: input.projectId,
        changeSeq,
        messageId: input.messageId,
        revision: input.revision,
        op: input.op,
        taskId: input.taskId,
        createdAt: now
      }
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('UNIQUE')) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法分配变更序列')
}

function insertTeamMessage(
  store: AdeStore,
  input: {
    id: string
    projectId: string
    authorMemberId: string | null
    authorKind?: string | null
    authorNameSnapshot?: string | null
    principalId: string
    originSurface: 'task' | 'project' | 'system'
    sourceKind: string
    sourceId: string | null
    revision: number
    mode: TeamMode
    visibility: TeamVisibility
    audience?: import('../../shared/orchestrator-audience').MessageAudience
    body: string | null
    replyToId: string | null
    mentionIds: string[]
    taskId: string | null
    runId: string | null
    artifactRefs: WorkerMessageArtifactRef[]
    publishedToProjectAt: string | null
    clientRequestId: string | null
    operationKind: string
    payloadHash: string | null
    requestReply: boolean
    now: string
  }
): SqlRow {
  const snapshot = resolveInsertAuthorSnapshot(store, input)
  let lastError: unknown = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const seq = nextSeq(store, 'team_messages', 'seq', input.projectId)
    try {
      store.db.prepare(`
        INSERT INTO team_messages (
          id, project_id, seq, author_member_id, author_kind, author_name_snapshot, principal_id, origin_surface,
          source_kind, source_id, revision, mode, visibility, audience, body, reply_to_id,
          mention_ids_json, task_id, run_id, artifact_refs_json, published_to_project_at,
          client_request_id, operation_kind, payload_hash, request_reply, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.projectId,
        seq,
        input.authorMemberId,
        snapshot.kind,
        snapshot.name,
        input.principalId,
        input.originSurface,
        input.sourceKind,
        input.sourceId,
        input.revision,
        input.mode,
        input.visibility,
        input.audience ?? 'team',
        input.body,
        input.replyToId,
        JSON.stringify(input.mentionIds),
        input.taskId,
        input.runId,
        JSON.stringify(input.artifactRefs),
        input.publishedToProjectAt,
        input.clientRequestId,
        input.operationKind,
        input.payloadHash,
        input.requestReply ? 1 : 0,
        input.now,
        input.now
      )
      const inserted = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(input.id) as SqlRow
      // 消息与检索索引同事务写入（规格 §6.8）：调用方已在发送事务里，这里只补索引行。
      // body 不会就地改写，之后 visibility / revision 的变化不影响索引。
      syncContextIndexForTeamMessageRow(store, inserted)
      return inserted
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('UNIQUE') || !message.includes('project_id')) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法分配消息序号')
}

function isAuthorMemberKind(value: unknown): value is 'user' | 'manager' | 'agent' {
  return value === 'user' || value === 'manager' || value === 'agent'
}

function resolveInsertAuthorSnapshot(
  store: AdeStore,
  input: { authorMemberId: string | null; authorKind?: string | null; authorNameSnapshot?: string | null; sourceKind: string; originSurface: string; operationKind: string; principalId: string }
): { kind: 'user' | 'manager' | 'agent' | 'system'; name: string } {
  const member = input.authorMemberId
    ? (store.db.prepare('SELECT kind, display_name FROM team_members WHERE id = ?').get(input.authorMemberId) as { kind?: string; display_name?: string } | undefined)
    : undefined
  if (member && isAuthorMemberKind(member.kind)) {
    return { kind: member.kind, name: String(member.display_name ?? '') || '成员' }
  }
  const explicitKind = isAuthorMemberKind(input.authorKind) ? input.authorKind : null
  const explicitName = typeof input.authorNameSnapshot === 'string' && input.authorNameSnapshot.trim()
    ? input.authorNameSnapshot.trim()
    : null
  const isSystemEvent =
    input.operationKind === 'system' ||
    (input.originSurface === 'system' && !['message', 'bot_message', 'quote', 'handoff'].includes(input.sourceKind)) ||
    (input.authorMemberId === null && !['message', 'bot_message', 'quote', 'handoff'].includes(input.sourceKind) && (input.principalId === 'host' || input.principalId === 'system'))
  if (isSystemEvent) return { kind: 'system', name: explicitName || '系统' }
  if (input.sourceKind === 'bot_message' && !explicitKind) {
    return { kind: 'manager', name: explicitName || '管家' }
  }
  const kind: 'user' | 'manager' | 'agent' = explicitKind
    ? explicitKind
    : (input.principalId === 'user' ? 'user' : 'agent')
  return { kind, name: explicitName || (kind === 'user' ? '用户' : kind === 'manager' ? '管家' : '已移除成员') }
}

/** 行上的作者署名（快照优先，缺了查成员表）：任务评论的工具返回与成员提示词共用。 */
export function authorInfo(store: AdeStore, row: SqlRow): { kind: TeamMessageView['authorKind']; name: string } {
  const authorMemberId = row.author_member_id == null ? null : String(row.author_member_id)
  const member = authorMemberId
    ? (store.db.prepare('SELECT kind, display_name FROM team_members WHERE id = ?').get(authorMemberId) as { kind?: string; display_name?: string } | undefined)
    : undefined
  const snapshotKind = row.author_kind
  const kind: TeamMessageView['authorKind'] =
    snapshotKind === 'user' || snapshotKind === 'manager' || snapshotKind === 'agent' || snapshotKind === 'system'
      ? snapshotKind
      : member && isAuthorMemberKind(member.kind)
        ? member.kind
        : String(row.source_kind) === 'bot_message'
          ? 'manager'
          : String(row.source_kind) !== 'message'
            ? 'system'
            : 'agent'
  const snapName = typeof row.author_name_snapshot === 'string' && row.author_name_snapshot.trim()
    ? row.author_name_snapshot
    : ''
  const fallback = kind === 'system' ? '系统' : kind === 'user' ? '用户' : kind === 'manager' ? '管家' : '已移除成员'
  return {
    kind,
    name: snapName || (member?.display_name ? String(member.display_name) : fallback)
  }
}

function rowToMessageView(store: AdeStore, row: SqlRow): TeamMessageView {
  const sourceKind = String(row.source_kind)
  const author = authorInfo(store, row)
  const base: TeamMessageView = {
    id: String(row.id),
    projectId: String(row.project_id),
    seq: Number(row.seq),
    authorMemberId: row.author_member_id == null ? null : String(row.author_member_id),
    authorKind: author.kind,
    authorName: author.name,
    originSurface: String(row.origin_surface) as TeamMessageView['originSurface'],
    sourceKind,
    sourceId: row.source_id == null ? null : String(row.source_id),
    revision: Number(row.revision),
    mode: String(row.mode) as TeamMode,
    visibility: String(row.visibility) as TeamVisibility,
    audience: parseMessageAudience(row.audience, 'team'),
    body: row.body == null ? null : String(row.body),
    replyToId: row.reply_to_id == null ? null : String(row.reply_to_id),
    mentionIds: parseJson<string[]>(row.mention_ids_json, []),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    artifactRefs: parseJson<WorkerMessageArtifactRef[]>(row.artifact_refs_json, []),
    publishedToProjectAt: row.published_to_project_at == null ? null : String(row.published_to_project_at),
    createdAt: String(row.created_at),
    clientRequestId: row.client_request_id == null ? null : String(row.client_request_id)
  }
  if (sourceKind === 'message') {
    if (base.sourceId) base.botMessageId = base.sourceId
    return base
  }
  if (sourceKind !== 'bot_message' || !base.sourceId) return base
  const botMessage = store.getBotMessage(base.sourceId)
  if (!botMessage || botMessage.projectId !== base.projectId) {
    return { ...base, body: null, botMessageId: base.sourceId }
  }
  const isUser = botMessage.role === 'user'
  return {
    ...base,
    authorKind: isUser ? 'user' : 'manager',
    authorName: base.authorName && base.authorName !== '已移除成员' ? base.authorName : (isUser ? '用户' : '管家'),
    body: botMessage.text,
    botMessageId: botMessage.id,
    botKind: botMessage.kind,
    plan: botMessage.plan,
    preFlight: botMessage.preFlight,
    actions: botMessage.actions,
    actedAt: botMessage.actedAt
  }
}

function receiptFromRow(store: AdeStore, row: SqlRow): TeamReceipt {
  return teamReceiptForRow(store, row)
}

export function getTeamMessageById(store: AdeStore, projectId: string, messageId: string): TeamMessageView | null {
  const row = store.db
    .prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
    .get(messageId, projectId) as SqlRow | undefined
  return row ? rowToTaskAudienceView(store, row) : null
}

export interface SendTeamMessageInput {
  send: unknown
  /** 宿主根据当前身份派生，前端或模型不能提交作者、角色或系统署名。 */
  authorMemberId?: string | null
  principalId?: string
}

export function sendTeamMessage(store: AdeStore, input: SendTeamMessageInput): TeamReceipt {
  const send = validateTeamSend(store, input.send)
  const team = ensureDefaultTeam(store, send.projectId)
  const authorMemberId = input.authorMemberId === undefined ? team.user.id : input.authorMemberId
  if (authorMemberId !== null) {
    const author = store.db.prepare('SELECT project_id, status FROM team_members WHERE id = ?').get(authorMemberId) as
      | SqlRow
      | undefined
    if (!author || String(author.project_id) !== send.projectId || String(author.status) !== 'active') {
      fail('TEAM_AUTHOR_INVALID', '作者成员不存在、已停用或不属于当前项目')
    }
  }
  const principalId = input.principalId ?? authorMemberId ?? 'user'

  const payloadHash = normalizedPayloadHash(send)
  const parentRow = send.replyToId
    ? store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?').get(send.replyToId, send.projectId) as SqlRow | undefined
    : undefined
  if (parentRow) {
    const parentTaskId = parentRow.task_id == null ? null : String(parentRow.task_id)
    if (parentTaskId && send.taskId && parentTaskId !== send.taskId) {
      fail('TEAM_REPLY_INVALID', '回复不能跨任务扩大可见范围')
    }
    if (parentTaskId && !send.taskId) send.taskId = parentTaskId
  }

  const effectiveTaskId = send.taskId ?? null
  const actor = resolveActorContext(store, send.projectId, principalId, send.runId ?? null, authorMemberId)
  const resolution = resolveEffectiveMessageVisibility(store, {
    projectId: send.projectId,
    taskId: effectiveTaskId,
    replyToId: send.replyToId ?? null,
    artifactRefs: send.artifactRefs ?? [],
    actor,
    checkActor: true,
    publishToProject: send.publishToProject,
    checkSync: true
  })
  if (send.publishToProject === true && !resolution.canProjectNow) {
    return blockedReceipt(resolution.reasonCode ?? PUBLISH_RESTRICTED_REASON)
  }
  if (!resolution.taskAllowed) {
    return blockedReceipt(ARTIFACT_FORBIDDEN_REASON)
  }
  const audience = resolveSendAudience(store, send)
  const restrictedAudience = isUserVisibleRestrictedAudience(audience) && !send.taskId
  const visibility = restrictedAudience ? 'restricted' : resolution.visibility
  const publishedAt = visibility === 'project' ? nowIso() : null
  const storedTaskId = restrictedAudience ? null : effectiveTaskId

  const toReceipt = (row: SqlRow): TeamReceipt => {
    const r = receiptFromRow(store, row)
    if (send.requestReply === false && r.status === 'needs_target') {
      const { reasonCode: _ignored, ...rest } = r
      return { ...rest, status: 'stored' }
    }
    return r
  }
  const receipt = withTransaction(store, () => {
    const existing = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND operation_kind = ? AND principal_id = ? AND client_request_id = ?
    `).get(send.projectId, send.operationKind, principalId, send.clientRequestId) as SqlRow | undefined
    if (existing) {
      if (String(existing.payload_hash ?? '') !== payloadHash) {
        fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
      }
      return toReceipt(existing)
    }
    const now = nowIso()
    const id = newId('tmsg')
    const mode = send.mode ?? 'discuss'
    insertTeamMessage(store, {
      id,
      projectId: send.projectId,
      authorMemberId,
      principalId,
      originSurface: send.taskId ? 'task' : 'project',
      sourceKind: 'message',
      sourceId: null,
      revision: 1,
      mode,
      visibility,
      audience,
      body: send.text,
      replyToId: send.replyToId ?? null,
      mentionIds: send.mentionIds ?? [],
      taskId: storedTaskId,
      runId: send.runId ?? null,
      artifactRefs: send.artifactRefs ?? [],
      publishedToProjectAt: publishedAt,
      clientRequestId: send.clientRequestId,
      operationKind: send.operationKind,
      payloadHash,
      requestReply: send.requestReply === true,
      now
    })
    appendTeamChange(store, {
      projectId: send.projectId,
      messageId: id,
      revision: 1,
      op: 'upsert',
      taskId: storedTaskId
    })
    let authorKind = 'system'
    if (authorMemberId !== null) {
      const authorRow = store.db.prepare('SELECT kind FROM team_members WHERE id = ?').get(authorMemberId) as { kind?: string } | undefined
      authorKind = authorRow?.kind ? String(authorRow.kind) : 'system'
    }
    createTeamDeliveriesForMessage(store, {
      messageId: id,
      projectId: send.projectId,
      mentionIds: send.mentionIds ?? [],
      mode,
      requestReply: send.requestReply,
      authorMemberId,
      authorKind,
      taskId: effectiveTaskId,
      runId: send.runId ?? null,
      replyToId: send.replyToId ?? null,
      revision: 1
    })
    return toReceipt(store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(id) as SqlRow)
  })
  emitTeamChangedHint(store, send.projectId, 'team:message')
  return receipt
}

function decodeCursor(cursor: string | null | undefined): number {
  if (cursor == null || cursor === '') return 0
  const value = Number(cursor)
  if (!Number.isInteger(value) || value < 0) fail('TEAM_CURSOR_INVALID', `无效分页游标：${String(cursor)}`)
  return value
}

function pageRows(
  store: AdeStore,
  rows: SqlRow[],
  limit: number,
  toView: (store: AdeStore, row: SqlRow) => TeamMessageView = rowToMessageView
): { items: TeamMessageView[]; nextCursor?: string; hasMore: boolean } {
  const hasMore = rows.length > limit
  const visible = rows.slice(0, limit).map((row) => toView(store, row))
  return {
    items: visible,
    ...(hasMore && visible.length > 0 ? { nextCursor: String(visible[visible.length - 1]!.seq) } : {}),
    hasMore
  }
}

export function listTaskMessages(
  store: AdeStore,
  projectId: string,
  taskId: string,
  options: { cursor?: string | null; limit?: number } = {}
): TeamPage {
  requireProject(store, projectId)
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  const limit = Math.max(1, Math.min(TEAM_PAGE_SIZE, Math.floor(options.limit ?? TEAM_TIMELINE_PAGE_SIZE)))
  const after = decodeCursor(options.cursor)
  const rows = store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND task_id = ? AND seq > ?
     ORDER BY seq ASC
     LIMIT ?
  `).all(projectId, taskId, after, limit + 1) as SqlRow[]
  return pageRows(store, rows, limit, rowToTaskAudienceView)
}

export interface ListProjectMessagesOptions {
  cursor?: string | null
  beforeSeq?: number | null
  latest?: boolean
  limit?: number
}

function parseBeforeCursor(cursor: string | null | undefined): number | null {
  if (typeof cursor !== 'string' || !cursor.startsWith('before:')) return null
  const value = Number(cursor.slice('before:'.length))
  if (!Number.isInteger(value) || value < 1) fail('TEAM_CURSOR_INVALID', `无效分页游标：${String(cursor)}`)
  return value
}

export function listProjectMessages(
  store: AdeStore,
  projectId: string,
  options: ListProjectMessagesOptions = {}
): TeamPage {
  requireProject(store, projectId)
  const limit = Math.max(1, Math.min(TEAM_PAGE_SIZE, Math.floor(options.limit ?? TEAM_PAGE_SIZE)))
  const beforeFromCursor = parseBeforeCursor(options.cursor)
  const beforeSeq = options.beforeSeq != null
    ? (() => {
        const value = Number(options.beforeSeq)
        if (!Number.isInteger(value) || value < 1) fail('TEAM_CURSOR_INVALID', `无效分页游标：${String(options.beforeSeq)}`)
        return value
      })()
    : beforeFromCursor
  const backwardMode = options.latest === true || beforeSeq !== null
  const batchSize = Math.max(100, (limit + 1) * 4)

  if (backwardMode) {
    let upperBound = beforeSeq
    const rowsDesc: SqlRow[] = []
    while (rowsDesc.length < limit + 1) {
      const batch = (upperBound === null
        ? store.db.prepare(`
            SELECT * FROM team_messages
             WHERE project_id = ? AND ${userProjectTimelineSql()}
             ORDER BY seq DESC
             LIMIT ?
          `).all(projectId, batchSize)
        : store.db.prepare(`
            SELECT * FROM team_messages
             WHERE project_id = ? AND ${userProjectTimelineSql()} AND seq < ?
             ORDER BY seq DESC
             LIMIT ?
          `).all(projectId, upperBound, batchSize)) as SqlRow[]
      if (batch.length === 0) break
      for (const row of batch) {
        if (!rowVisibleOnUserProjectTimeline(store, row)) continue
        rowsDesc.push(row)
        if (rowsDesc.length >= limit + 1) break
      }
      upperBound = Number(batch[batch.length - 1]!.seq)
      if (batch.length < batchSize || upperBound <= 1) break
    }
    const hasMore = rowsDesc.length > limit
    const visible = rowsDesc.slice(0, limit).reverse().map((row) => rowToTaskAudienceView(store, row))
    return {
      items: visible,
      ...(hasMore && visible.length > 0 ? { nextCursor: `before:${visible[0]!.seq}` } : {}),
      hasMore,
      latestChangeSeq: latestProjectChangeSeq(store, projectId)
    }
  }

  let cursorSeq = decodeCursor(options.cursor)
  const rows: SqlRow[] = []
  while (rows.length < limit + 1) {
    const batch = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND ${userProjectTimelineSql()} AND seq > ?
       ORDER BY seq ASC
       LIMIT ?
    `).all(projectId, cursorSeq, batchSize) as SqlRow[]
    if (batch.length === 0) break
    for (const row of batch) {
      if (!rowVisibleOnUserProjectTimeline(store, row)) continue
      rows.push(row)
      if (rows.length >= limit + 1) break
    }
    cursorSeq = Number(batch[batch.length - 1]!.seq)
    if (batch.length < batchSize) break
  }
  return {
    ...pageRows(store, rows, limit, rowToTaskAudienceView),
    latestChangeSeq: latestProjectChangeSeq(store, projectId)
  }
}

export function listTeamChanges(
  store: AdeStore,
  projectId: string,
  afterChangeSeq = 0,
  limit = 100
): TeamChangeView[] {
  requireProject(store, projectId)
  const safeAfter = Number.isFinite(afterChangeSeq) ? Math.max(0, Math.floor(afterChangeSeq)) : 0
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const rows = store.db.prepare(`
    SELECT * FROM team_changes
     WHERE project_id = ? AND change_seq > ?
     ORDER BY change_seq ASC
     LIMIT ?
  `).all(projectId, safeAfter, safeLimit) as SqlRow[]
  return rows.map((row) => ({
    projectId: String(row.project_id),
    changeSeq: Number(row.change_seq),
    messageId: String(row.message_id),
    revision: Number(row.revision),
    op: String(row.op) as TeamChangeView['op'],
    taskId: row.task_id == null ? null : String(row.task_id),
    createdAt: String(row.created_at)
  }))
}

export function publishTeamMessageReference(store: AdeStore, input: {
  projectId: string
  taskId: string
  messageId: string
  clientRequestId: string
  operationKind: 'publish'
  principalId?: string
}): TeamReceipt {
  const projectId = cleanString(input.projectId, 'projectId')
  requireProject(store, projectId)
  const taskId = cleanString(input.taskId, 'taskId')
  const messageId = cleanString(input.messageId, 'messageId')
  const clientRequestId = cleanString(input.clientRequestId, 'clientRequestId', 256)
  if (input.operationKind !== 'publish') fail('TEAM_INVALID', 'operationKind 必须是 publish')
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  const principalId = input.principalId !== undefined
    ? cleanString(input.principalId, 'principalId', 256)
    : getDefaultTeamPrincipal(store, projectId).id

  let publishedNow = false
  const receipt = withTransaction(store, () => {
    const ledger = readPublishLedger(store, projectId, principalId, clientRequestId)
    if (ledger) {
      if (
        ledger.messageId !== messageId ||
        ledger.taskId !== taskId ||
        ledger.operationKind !== input.operationKind ||
        ledger.principalId !== principalId ||
        ledger.projectId !== projectId
      ) {
        fail('REQUEST_CONFLICT', '同一 publish clientRequestId 被用于不同的消息、任务或身份')
      }
      return ledger.receipt
    }

    const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
      .get(messageId, projectId) as SqlRow | undefined
    if (!row) fail('TEAM_MESSAGE_NOT_FOUND', `消息不存在：${messageId}`)
    if (String(row.task_id ?? '') !== taskId) fail('TEAM_TASK_INVALID', '消息不属于指定任务')
    if (String(row.source_kind) !== 'message') fail('TEAM_PUBLISH_INVALID', '系统事件不能作为评论重新公开')

    const publisherActor = resolveActorContext(store, projectId, principalId)
    const resolution = resolveEffectiveMessageVisibility(store, {
      projectId,
      taskId,
      replyToId: row.reply_to_id == null ? null : String(row.reply_to_id),
      artifactRefs: parseRowArtifactRefs(row),
      actor: publisherActor,
      checkActor: true,
      publishToProject: true,
      checkSync: true,
      rowId: String(row.id)
    })
    if (!resolution.canProjectNow) {
      return blockedReceipt(resolution.reasonCode ?? PUBLISH_RESTRICTED_REASON)
    }

    if (row.published_to_project_at != null && String(row.visibility) === 'project') {
      const existingReceipt = receiptFromRow(store, row)
      writePublishLedger(store, {
        kind: 'team_publish_reference',
        projectId,
        operationKind: 'publish',
        principalId,
        clientRequestId,
        messageId,
        taskId,
        receipt: existingReceipt
      })
      return existingReceipt
    }

    const now = nowIso()
    const revision = Number(row.revision) + 1
    store.db.prepare(`
      UPDATE team_messages
         SET visibility = 'project', published_to_project_at = ?, revision = ?, updated_at = ?
       WHERE id = ? AND project_id = ?
    `).run(now, revision, now, messageId, projectId)
    appendTeamChange(store, { projectId, messageId, revision, op: 'upsert', taskId })
    publishedNow = true
    const updated = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(messageId) as SqlRow
    const updatedReceipt = receiptFromRow(store, updated)
    writePublishLedger(store, {
      kind: 'team_publish_reference',
      projectId,
      operationKind: 'publish',
      principalId,
      clientRequestId,
      messageId,
      taskId,
      receipt: updatedReceipt
    })
    return updatedReceipt
  })
  if (publishedNow) emitTeamChangedHint(store, projectId, 'team:publish')
  return receipt
}

/**
 * E4 afterChangeSeq 增量补齐：同一 messageId 只取本窗口最后一次变更（同批折叠旧版），
 * remove 或当前已不可见只返回原 messageId 的无正文失效项，不产生幽灵卡也不泄露撤回正文。
 * 纯只读：不推进任何 team_contexts 消费游标。
 */
export function listTeamIncrementalMessages(
  store: AdeStore,
  input: {
    projectId: string
    afterChangeSeq?: number
    limit?: number
    viewerMemberId?: string
    grantedTaskIds?: readonly string[]
    grantedRestrictedTaskIds?: readonly string[]
  }
): TeamIncrementalPage {
  requireProject(store, input.projectId)
  const after = Number.isFinite(input.afterChangeSeq) ? Math.max(0, Math.floor(input.afterChangeSeq!)) : 0
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 100)))
  const scanLimit = limit * 4
  const rows = store.db.prepare(`
    SELECT * FROM team_changes
     WHERE project_id = ? AND change_seq > ?
     ORDER BY change_seq ASC
     LIMIT ?
  `).all(input.projectId, after, scanLimit + 1) as SqlRow[]

  const hasMore = rows.length > scanLimit
  const scanned = rows.slice(0, scanLimit)
  const latestByMessage = new Map<string, SqlRow>()
  for (const row of scanned) {
    const messageId = String(row.message_id)
    latestByMessage.set(messageId, row)
  }
  const grouped = [...latestByMessage.values()].sort((a, b) => Number(a.change_seq) - Number(b.change_seq))
  const items: TeamIncrementalItem[] = []
  const removedMessageIds: string[] = []
  const viewerGranted = input.grantedTaskIds
    ? [...input.grantedTaskIds]
    : input.viewerMemberId
      ? store.db.prepare('SELECT task_id FROM team_contexts WHERE project_id = ? AND member_id = ? AND task_id IS NOT NULL')
          .all(input.projectId, input.viewerMemberId).map((r) => String((r as { task_id: string }).task_id))
      : []

  for (const change of grouped) {
    const messageId = String(change.message_id)
    const changeSeq = Number(change.change_seq)
    const op = String(change.op) === 'remove' ? 'remove' : 'upsert'
    if (op === 'remove') {
      items.push({ messageId, changeSeq, revision: Number(change.revision), op: 'remove', message: null })
      removedMessageIds.push(messageId)
      continue
    }
    const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
      .get(messageId, input.projectId) as SqlRow | undefined
    if (!row || Number(row.revision) < Number(change.revision)) {
      items.push({ messageId, changeSeq, revision: Number(change.revision), op: 'remove', message: null })
      removedMessageIds.push(messageId)
      continue
    }
    if (input.viewerMemberId) {
      const grantedRestricted = input.grantedRestrictedTaskIds ?? []
      if (!isRowAllowedForMemberAudience(store, row, input.viewerMemberId, viewerGranted, grantedRestricted)) {
        items.push({ messageId, changeSeq, revision: Number(change.revision), op: 'remove', message: null })
        removedMessageIds.push(messageId)
        continue
      }
    } else if (!rowAllowedInProjectAudience(store, row)) {
      if (String(row.visibility) === 'project' || row.published_to_project_at != null) {
        items.push({ messageId, changeSeq, revision: Number(change.revision), op: 'remove', message: null })
        removedMessageIds.push(messageId)
      }
      continue
    }
    items.push({
      messageId,
      changeSeq,
      revision: Number(row.revision),
      op: 'upsert',
      message: rowToTaskAudienceView(store, row)
    })
  }
  const lastChangeSeq = grouped.length > 0 ? Number(grouped[grouped.length - 1]!.change_seq) : after
  return {
    items,
    removedMessageIds: [...new Set(removedMessageIds)],
    nextAfterChangeSeq: lastChangeSeq,
    hasMore
  }
}

export function recordTeamSystemEvent(store: AdeStore, input: {
  projectId: string
  taskId?: string | null
  sourceKind: string
  sourceId: string
  revision: number
  body: string
  /** 可选：指向被回复的群消息（如委派失败时指向委派消息）；缺省 null，与既有系统事件形状一致 */
  replyToId?: string | null
  at?: string
}): TeamMessageView {
  const projectId = cleanString(input.projectId, 'projectId')
  requireProject(store, projectId)
  const sourceKind = cleanString(input.sourceKind, 'sourceKind', 64)
  const sourceId = cleanString(input.sourceId, 'sourceId', 256)
  const body = cleanString(input.body, 'body', TEAM_TEXT_MAX_CHARS)
  const revision = Number(input.revision)
  if (!Number.isInteger(revision) || revision < 1) fail('TEAM_INVALID', '系统事件 revision 必须是正整数')
  const taskId = input.taskId ? cleanString(input.taskId, 'taskId') : null
  if (taskId) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  }
  const replyToId = input.replyToId ? cleanString(input.replyToId, 'replyToId') : null
  if (replyToId) {
    const parent = store.db
      .prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?')
      .get(replyToId, projectId) as { id?: string } | undefined
    if (!parent?.id) fail('TEAM_REPLY_INVALID', `回复目标消息不存在或不属于当前项目：${replyToId}`)
  }
  return withTransaction(store, () => {
    const existing = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND source_kind = ? AND source_id = ? AND revision = ?
    `).get(projectId, sourceKind, sourceId, revision) as SqlRow | undefined
    if (existing) return rowToMessageView(store, existing)
    const restricted = isRestrictedTask(store, taskId)
    const syncEnabled = isTeamSyncEnabled(store, projectId)
    const visibility: TeamVisibility = restricted ? 'restricted' : syncEnabled ? 'project' : 'task'
    const now = input.at ?? nowIso()
    const id = newId('tmsg')
    const inserted = insertTeamMessage(store, {
      id,
      projectId,
      authorMemberId: null,
      principalId: 'host',
      originSurface: 'system',
      sourceKind,
      sourceId,
      revision,
      mode: 'notice',
      visibility,
      body,
      replyToId,
      mentionIds: [],
      taskId,
      runId: null,
      artifactRefs: [],
      publishedToProjectAt: visibility === 'project' ? now : null,
      clientRequestId: null,
      operationKind: 'system',
      payloadHash: null,
      requestReply: false,
      now
    })
    appendTeamChange(store, { projectId, messageId: id, revision, op: 'upsert', taskId })
    return rowToMessageView(store, inserted)
  })
}

export interface RecordMemberReplyInput {
  projectId: string
  memberId: string
  sourceId: string
  body: string
  replyToId?: string | null
  taskId?: string | null
  mode?: TeamMode
  at?: string
}

/**
 * V1.5 管家自主运营（规格 §5.4 末段）：成员回合成功后由宿主写回群聊的成员回复。
 * 作者固定为真实成员（agent + memberId），正文来自回合结果；幂等键 source_kind + source_id + revision。
 */
export function recordMemberReplyMessage(store: AdeStore, input: RecordMemberReplyInput): TeamMessageView {
  const projectId = cleanString(input.projectId, 'projectId')
  requireProject(store, projectId)
  const memberId = cleanString(input.memberId, 'memberId')
  const sourceId = cleanString(input.sourceId, 'sourceId', 256)
  const body = cleanString(input.body, 'body', TEAM_TEXT_MAX_CHARS)
  const replyToId = input.replyToId ? cleanString(input.replyToId, 'replyToId') : null
  const taskId = input.taskId ? cleanString(input.taskId, 'taskId') : null
  if (taskId) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  }
  if (replyToId) {
    const parent = store.db
      .prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?')
      .get(replyToId, projectId) as { id?: string } | undefined
    if (!parent?.id) fail('TEAM_REPLY_INVALID', `回复目标消息不存在或不属于当前项目：${replyToId}`)
  }
  const member = store.db
    .prepare('SELECT id, kind, project_id FROM team_members WHERE id = ? AND project_id = ?')
    .get(memberId, projectId) as { id?: string; kind?: string } | undefined
  if (!member || String(member.kind) !== 'agent') {
    fail('TEAM_AUTHOR_INVALID', '成员回复的作者必须是本项目的 Agent 成员')
  }
  return withTransaction(store, () => {
    const existing = store.db
      .prepare(
        `SELECT * FROM team_messages
          WHERE project_id = ? AND source_kind = 'member_reply' AND source_id = ? AND revision = 1`
      )
      .get(projectId, sourceId) as SqlRow | undefined
    if (existing) return rowToMessageView(store, existing)
    const restricted = isRestrictedTask(store, taskId)
    const syncEnabled = isTeamSyncEnabled(store, projectId)
    const visibility: TeamVisibility = restricted ? 'restricted' : syncEnabled ? 'project' : 'task'
    const now = input.at ?? nowIso()
    const id = newId('tmsg')
    const inserted = insertTeamMessage(store, {
      id,
      projectId,
      authorMemberId: memberId,
      principalId: memberId,
      originSurface: 'project',
      sourceKind: 'member_reply',
      sourceId,
      revision: 1,
      mode: input.mode ?? 'discuss',
      visibility,
      body,
      replyToId,
      mentionIds: [],
      taskId,
      runId: null,
      artifactRefs: [],
      publishedToProjectAt: visibility === 'project' ? now : null,
      clientRequestId: null,
      operationKind: 'message',
      payloadHash: null,
      requestReply: false,
      now
    })
    appendTeamChange(store, { projectId, messageId: id, revision: 1, op: 'upsert', taskId })
    return rowToMessageView(store, inserted)
  })
}

export function countTaskDiscussions(store: AdeStore, projectId: string, taskId: string): number {
  const row = store.db.prepare(`
    SELECT COUNT(*) AS n FROM team_messages
     WHERE project_id = ? AND task_id = ? AND source_kind = 'message' AND mode IN ('discuss', 'ask')
  `).get(projectId, taskId) as { n?: number }
  return Number(row?.n ?? 0)
}

export interface RecordManagerDelegationInput {
  projectId: string
  managerMemberId: string
  targetMemberId: string
  sourceId: string
  instruction: string
  expectedResult: string
  replyToId: string | null
  taskId: string | null
  at?: string
}

/**
 * V1.5 管家自主运营（规格 §5.4）：委派动作生效时由宿主渲染的 @ 成员群消息。
 * 只由真实生效的 delegate_member_work 调用；正文模板固定，模型不写群聊文本。
 * 不写 request_reply、不建 team_deliveries（唤醒走成员回合 / 任务调度）。
 */
export function recordManagerDelegationMessage(
  store: AdeStore,
  input: RecordManagerDelegationInput
): TeamMessageView {
  const projectId = cleanString(input.projectId, 'projectId')
  requireProject(store, projectId)
  const managerMemberId = cleanString(input.managerMemberId, 'managerMemberId')
  const targetMemberId = cleanString(input.targetMemberId, 'targetMemberId')
  const sourceId = cleanString(input.sourceId, 'sourceId', 256)
  const instruction = cleanString(input.instruction, 'instruction', TEAM_TEXT_MAX_CHARS)
  const expectedResult = cleanString(input.expectedResult, 'expectedResult', TEAM_TEXT_MAX_CHARS)
  const replyToId = input.replyToId ? cleanString(input.replyToId, 'replyToId') : null
  const taskId = input.taskId ? cleanString(input.taskId, 'taskId') : null

  const manager = store.db
    .prepare("SELECT id, kind, project_id, status FROM team_members WHERE id = ? AND project_id = ?")
    .get(managerMemberId, projectId) as { id?: string; kind?: string; status?: string } | undefined
  if (!manager || String(manager.kind) !== 'manager') {
    fail('TEAM_AUTHOR_INVALID', '委派消息的作者必须是本项目的管家成员')
  }
  const target = store.db
    .prepare("SELECT id, kind, display_name, status FROM team_members WHERE id = ? AND project_id = ?")
    .get(targetMemberId, projectId) as { id?: string; kind?: string; display_name?: string; status?: string } | undefined
  if (!target || String(target.kind) !== 'agent') {
    fail('TEAM_AUTHOR_INVALID', '委派目标必须是本项目的 Agent 成员')
  }
  if (replyToId) {
    const parent = store.db
      .prepare('SELECT id FROM team_messages WHERE id = ? AND project_id = ?')
      .get(replyToId, projectId) as { id?: string } | undefined
    if (!parent?.id) fail('TEAM_REPLY_INVALID', `回复目标消息不存在或不属于当前项目：${replyToId}`)
  }
  if (taskId) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) fail('TEAM_TASK_INVALID', `任务不存在或不属于当前项目：${taskId}`)
  }

  const displayName = String(target.display_name ?? '').trim() || '成员'
  const body = `@${displayName} ${instruction}\n预期结果：${expectedResult}`
  if (body.length > TEAM_TEXT_MAX_CHARS) {
    fail('TEAM_TEXT_TOO_LONG', `正文超过上限 ${TEAM_TEXT_MAX_CHARS} 字符`)
  }

  return withTransaction(store, () => {
    const existing = store.db
      .prepare(
        `SELECT * FROM team_messages
          WHERE project_id = ? AND source_kind = 'manager_delegation' AND source_id = ? AND revision = 1`
      )
      .get(projectId, sourceId) as SqlRow | undefined
    if (existing) return rowToMessageView(store, existing)
    const now = input.at ?? nowIso()
    const id = newId('tmsg')
    const inserted = insertTeamMessage(store, {
      id,
      projectId,
      authorMemberId: managerMemberId,
      principalId: managerMemberId,
      originSurface: 'project',
      sourceKind: 'manager_delegation',
      sourceId,
      revision: 1,
      mode: 'discuss',
      visibility: 'project',
      body,
      replyToId,
      mentionIds: [targetMemberId],
      taskId,
      runId: null,
      artifactRefs: [],
      publishedToProjectAt: now,
      clientRequestId: null,
      operationKind: 'message',
      payloadHash: null,
      requestReply: false,
      now
    })
    appendTeamChange(store, { projectId, messageId: id, revision: 1, op: 'upsert', taskId })
    return rowToMessageView(store, inserted)
  })
}

export function listTaskMessageRows(store: AdeStore, projectId: string, taskId: string): SqlRow[] {
  return store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND task_id = ?
     ORDER BY created_at ASC, seq ASC
  `).all(projectId, taskId) as SqlRow[]
}

/**
 * 任务卡评论（V1.5 任务卡评论可达性 §2.1）：挂在任务上的用户与成员消息行。
 * bot 投影（source_kind='bot_message'）与系统行不算；管家读时 audience 的 team 与 private 都算、
 * control 不算（control/private 永不进成员提示词与成员工具，成员侧再走 canMemberSeeMessageRow）。
 * 管家摘要、管家工具 get_task_discussion、成员提示词与成员工具 ade_task_discussion_read 都从它取行，不各写一份 SQL。
 */
/** 任务评论行的判定条件：挂在任务上、用户或成员的消息行、受众是 team 或 private。按任务取与按项目取共用，口径不分叉。 */
const TASK_COMMENT_ROW_CONDITION = `source_kind = 'message' AND audience IN ('team', 'private')`

export function listTaskCommentRows(store: AdeStore, projectId: string, taskId: string): SqlRow[] {
  return store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND task_id = ? AND ${TASK_COMMENT_ROW_CONDITION}
     ORDER BY seq ASC
  `).all(projectId, taskId) as SqlRow[]
}

/**
 * 项目里全部任务的评论行（按 seq 升序）。管家每回合预取项目状态时用它一次取齐，
 * 不在每个任务上各查一次；判定条件与 listTaskCommentRows 是同一份。
 */
export function listProjectTaskCommentRows(store: AdeStore, projectId: string): SqlRow[] {
  return store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND task_id IS NOT NULL AND ${TASK_COMMENT_ROW_CONDITION}
     ORDER BY seq ASC
  `).all(projectId) as SqlRow[]
}

/**
 * 成员视角的任务评论行（V1.5 任务卡评论可达性 §2.4 / §2.5）：listTaskCommentRows 之后按
 * canMemberSeeMessageRow 的既有口径逐行过滤，不新写可见性规则。成员提示词把 boundTaskId 传任务 id；
 * 团队 MCP 工具把 boundTaskId 传成员当前上下文绑定的任务。放在本文件是因为
 * team-collaboration → team-deliveries 的依赖方向已经存在，反过来引会成环。
 */
export function listTaskCommentRowsForMember(
  store: AdeStore,
  projectId: string,
  taskId: string,
  memberId: string,
  options: { boundTaskId?: string | null } = {}
): SqlRow[] {
  const grantedTaskIds = [...getMemberAuthorizedTaskIds(store, projectId, memberId)]
  const grantedRestrictedTaskIds = getMemberGrantedRestrictedTaskIds(store, projectId, memberId)
  const boundTaskId = options.boundTaskId === undefined ? taskId : options.boundTaskId
  return listTaskCommentRows(store, projectId, taskId).filter((row) =>
    canMemberSeeMessageRow(store, row, memberId, grantedTaskIds, grantedRestrictedTaskIds, boundTaskId)
  )
}

/**
 * Bot 消息投影到项目群：只在 team_messages 建 sourceKind='bot_message' + sourceId + revision 关联行，
 * body 保持 NULL，正文、计划卡、actions、actedAt 读取时从 bot_messages 原行实时投影，不复制第二份业务正文。
 */
export function projectBotMessagesToTeam(
  store: AdeStore,
  projectId: string,
  botMessages: readonly BotMessage[],
  options?: { replyToId?: string | null }
): TeamMessageView[] {
  requireProject(store, projectId)
  const team = ensureDefaultTeam(store, projectId)
  let insertedCount = 0
  const views = withTransaction(store, () => {
    const linkedIds: string[] = []
    for (const botMessage of botMessages) {
      if (botMessage.projectId !== projectId || botMessage.kind === 'summary') continue
      if (!botMessage.conversationKey) continue
      const projected = botMessage
      const audience = parseMessageAudience(projected.audience, 'private')
      const existing = store.db.prepare(`
        SELECT id FROM team_messages
         WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ? AND revision = 1
      `).get(projectId, botMessage.id) as { id?: string } | undefined
      if (existing?.id) {
        linkedIds.push(String(existing.id))
        continue
      }
      const authorMemberId = projected.role === 'user' ? team.user.id : team.manager.id
      const now = nowIso()
      const id = newId('tmsg')
      try {
        insertTeamMessage(store, {
          id,
          projectId,
          authorMemberId,
          principalId: 'host',
          originSurface: 'project',
          sourceKind: 'bot_message',
          sourceId: projected.id,
          revision: 1,
          mode: projected.role === 'user' ? 'discuss' : 'notice',
          visibility: isUserVisibleRestrictedAudience(audience) ? 'restricted' : 'project',
          audience,
          body: null,
          replyToId: options?.replyToId ?? null,
          mentionIds: [],
          taskId: null,
          runId: null,
          artifactRefs: [],
          publishedToProjectAt: isUserVisibleRestrictedAudience(audience) ? null : (botMessage.createdAt || now),
          clientRequestId: null,
          operationKind: 'message',
          payloadHash: null,
          requestReply: false,
          now
        })
        appendTeamChange(store, { projectId, messageId: id, revision: 1, op: 'upsert', taskId: null })
        insertedCount += 1
        linkedIds.push(id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const winner = message.includes('UNIQUE')
          ? store.db.prepare(`
              SELECT id FROM team_messages
               WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ? AND revision = 1
            `).get(projectId, botMessage.id) as { id?: string } | undefined
          : undefined
        if (!winner?.id) throw error
        linkedIds.push(String(winner.id))
      }
    }
    return linkedIds
      .map((id) => store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(id) as SqlRow)
      .map((row) => rowToMessageView(store, row))
  })
  if (insertedCount > 0) emitTeamChangedHint(store, projectId, 'team:bot_projection')
  return views
}

/** 原 Bot 卡片按钮状态变化后，递增群投影 revision 并发变更提示，让 UI 刷新按钮而不重跑规划。 */
export function touchBotMessageTeamProjection(store: AdeStore, botMessageId: string): void {
  const affected = new Set<string>()
  withTransaction(store, () => {
    const rows = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE source_kind = 'bot_message' AND source_id = ?
         AND (
           (visibility = 'project' AND published_to_project_at IS NOT NULL)
           OR (visibility = 'restricted' AND task_id IS NULL AND audience IN ('control', 'private'))
         )
    `).all(botMessageId) as SqlRow[]
    for (const row of rows) {
      affected.add(String(row.project_id))
      const revision = Number(row.revision) + 1
      const now = nowIso()
      store.db.prepare('UPDATE team_messages SET revision = ?, updated_at = ? WHERE id = ?')
        .run(revision, now, String(row.id))
      appendTeamChange(store, {
        projectId: String(row.project_id),
        messageId: String(row.id),
        revision,
        op: 'upsert',
        taskId: row.task_id == null ? null : String(row.task_id)
      })
    }
  })
  for (const pid of affected) emitTeamChangedHint(store, pid, 'team:bot_card_updated')
}

export interface TeamBotSendOptions {
  teamOrigin?: boolean
  teamSourceMessageId?: string
  replyToId?: string | null
  artifactRefs?: readonly WorkerMessageArtifactRef[]
  audience?: MessageAudience
}

export interface TeamBotSendPort {
  send(
    projectId: string,
    text: string,
    options?: TeamBotSendOptions
  ): Promise<BotMessage[]>
  sendIdempotent?(
    projectId: string,
    text: string,
    options: TeamBotSendOptions & { clientRequestId: string }
  ): Promise<BotSendResponse>
}

const inFlightGroupSends = new Map<string, { hash: string; promise: Promise<TeamReceipt> }>()

function uncertainGroupTeamReceipt(
  store: AdeStore,
  placeholderRow: SqlRow,
  clientRequestId: string
): TeamReceipt {
  return {
    ...receiptFromRow(store, placeholderRow),
    sendState: 'uncertain',
    clientRequestId,
    reasonCode: 'DISPATCH_RECEIPT_UNKNOWN'
  }
}

/**
 * E1 TEAM_SEND 薄路由封装（不改写 sendTeamMessage 语义）：
 * - 任务内评论/回复、notice、非默认用户作者：原样走 sendTeamMessage，零管家调用
 *   （评论的管家唤醒在接口处理函数 utility/index.ts 的 TEAM_SEND 分支里，本函数不变）；
 * - 群里用户普通发言，包括残留的 @成员 文本：宿主派生作者与 principalId，先落幂等占位行并校验 payloadHash，再经 bot.sendIdempotent 路由给管家
 *   （测试 fake 未提供 sendIdempotent 时回退 bot.send）；@ 不再创建成员投递；
 * - 路由账本记录在 chat_send_requests(channel='team')：已完成返回原回执；未越过模型派发边界的失败可用同 clientRequestId
 *   安全继续（team_message、bot user 消息与 team_changes 均不重复）；已派发后回执未知返回 sendState='uncertain' +
 *   reasonCode='DISPATCH_RECEIPT_UNKNOWN' 且不再调用模型；同 ID 异 payload 仍抛 REQUEST_CONFLICT。
 */
export async function routeTeamSend(
  store: AdeStore,
  bot: TeamBotSendPort,
  rawSend: unknown,
  options: {
    authorMemberId?: string | null
    principalId?: string
    beforeBotSend?: (messageId: string, send: ReturnType<typeof validateTeamSend>) => { intercepted: boolean; reasonCode?: string; guidance?: string } | null
  } = {}
): Promise<TeamReceipt> {
  const send = validateTeamSend(store, rawSend)
  const team = ensureDefaultTeam(store, send.projectId)
  const authorMemberId = options.authorMemberId === undefined ? team.user.id : options.authorMemberId
  const principalId = options.principalId ?? authorMemberId ?? team.user.id

  let inheritedTaskId = send.taskId ?? null
  if (send.replyToId) {
    const parent = store.db.prepare('SELECT task_id FROM team_messages WHERE id = ?')
      .get(send.replyToId) as { task_id?: string | null } | undefined
    const parentTaskId = parent?.task_id ? String(parent.task_id) : null
    if (parentTaskId && send.taskId && parentTaskId !== send.taskId) {
      fail('TEAM_REPLY_INVALID', '回复不能跨任务扩大可见范围')
    }
    if (!inheritedTaskId) inheritedTaskId = parentTaskId
  }
  const isUserAuthor = authorMemberId === null || authorMemberId === team.user.id
  // 项目聊天里的普通用户发言，包括残留的 @成员 文本，都交给管家；@ 不再作为派发主路径。
  const usesBotGroupRoute = !inheritedTaskId && send.mode !== 'notice' && isUserAuthor
  const isMixedManagerAgentRoute = false
  const mixedAgentTargetIds: string[] = []

  if (!usesBotGroupRoute) {
    return sendTeamMessage(store, {
      send,
      ...(options.authorMemberId !== undefined ? { authorMemberId: options.authorMemberId } : {}),
      ...(options.principalId !== undefined ? { principalId: options.principalId } : {})
    })
  }
  if (authorMemberId !== null) {
    const author = store.db.prepare('SELECT project_id, status FROM team_members WHERE id = ?')
      .get(authorMemberId) as SqlRow | undefined
    if (!author || String(author.project_id) !== send.projectId || String(author.status) !== 'active') {
      fail('TEAM_AUTHOR_INVALID', '作者成员不存在、已停用或不属于当前项目')
    }
  }

  const actor = resolveActorContext(store, send.projectId, principalId, send.runId ?? null, authorMemberId)
  const resolution = resolveEffectiveMessageVisibility(store, {
    projectId: send.projectId,
    taskId: null,
    replyToId: send.replyToId ?? null,
    artifactRefs: send.artifactRefs ?? [],
    actor,
    checkActor: true,
    publishToProject: send.publishToProject,
    checkSync: false
  })
  if (send.publishToProject === true && !resolution.canProjectNow) {
    return blockedReceipt(resolution.reasonCode ?? PUBLISH_RESTRICTED_REASON)
  }
  if (!resolution.taskAllowed) {
    return blockedReceipt(ARTIFACT_FORBIDDEN_REASON)
  }
  if (resolution.visibility !== 'project') {
    return sendTeamMessage(store, {
      send,
      ...(options.authorMemberId !== undefined ? { authorMemberId: options.authorMemberId } : {}),
      ...(options.principalId !== undefined ? { principalId: options.principalId } : {})
    })
  }

  const payloadHash = normalizedPayloadHash(send)
  const flightKey = JSON.stringify([send.projectId, principalId, send.clientRequestId])
  const inFlight = inFlightGroupSends.get(flightKey)
  if (inFlight) {
    if (inFlight.hash !== payloadHash) {
      fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
    }
    return inFlight.promise
  }

  const ledgerKey = {
    channel: 'team',
    scope: `${send.operationKind}:${principalId}`,
    projectId: send.projectId,
    clientRequestId: send.clientRequestId
  }

  const lookup = withTransaction(store, () => {
    const findExisting = (): SqlRow | undefined => store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND operation_kind = ? AND principal_id = ? AND client_request_id = ?
    `).get(send.projectId, send.operationKind, principalId, send.clientRequestId) as SqlRow | undefined
    const findLedger = (): ChatSendRequestRecord => {
      const found = getChatSendRequest(store.db, ledgerKey)
      if (found) {
        if (found.payloadHash !== payloadHash) {
          fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
        }
        return found
      }
      try {
        return insertChatSendRequest(store.db, { ...ledgerKey, payloadHash })
      } catch (error) {
        const winner = getChatSendRequest(store.db, ledgerKey)
        if (!winner) throw error
        if (winner.payloadHash !== payloadHash) {
          fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
        }
        return winner
      }
    }
    const ledger = findLedger()
    const existing = findExisting()
    if (existing) {
      if (String(existing.payload_hash ?? '') !== payloadHash) {
        fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
      }
      return { row: existing, ledger }
    }
    const now = nowIso()
    const id = newId('tmsg')
    try {
      const inserted = insertTeamMessage(store, {
        id,
        projectId: send.projectId,
        authorMemberId,
        principalId,
        originSurface: 'project',
        sourceKind: 'message',
        sourceId: null,
        revision: 1,
        mode: send.mode ?? 'discuss',
        visibility: isUserVisibleRestrictedAudience(resolveSendAudience(store, send)) ? 'restricted' : 'project',
        audience: resolveSendAudience(store, send),
        body: send.text,
        replyToId: send.replyToId ?? null,
        mentionIds: send.mentionIds ?? [],
        taskId: null,
        runId: send.runId ?? null,
        artifactRefs: send.artifactRefs ?? [],
        publishedToProjectAt: isUserVisibleRestrictedAudience(resolveSendAudience(store, send)) ? null : now,
        clientRequestId: send.clientRequestId,
        operationKind: send.operationKind,
        payloadHash,
        // 仅管家路径由宿主直接路由给项目管家，不返回 needs_target；混合路径保留 requestReply 标记并只为 Agent 建投递
        requestReply: isMixedManagerAgentRoute ? send.requestReply === true : false,
        now
      })
      appendTeamChange(store, { projectId: send.projectId, messageId: id, revision: 1, op: 'upsert', taskId: null })
      if (isMixedManagerAgentRoute) {
        createTeamDeliveriesForMessage(store, {
          messageId: id,
          projectId: send.projectId,
          mentionIds: mixedAgentTargetIds,
          mode: send.mode ?? 'discuss',
          requestReply: true,
          authorMemberId,
          authorKind: 'user',
          taskId: null,
          runId: send.runId ?? null,
          replyToId: send.replyToId ?? null,
          revision: 1
        })
      }
      return { row: inserted, ledger }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const winner = message.includes('UNIQUE') ? findExisting() : undefined
      if (!winner) throw error
      if (String(winner.payload_hash ?? '') !== payloadHash) {
        fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
      }
      return { row: winner, ledger }
    }
  })

  const placeholderId = String(lookup.row.id)
  let execution!: Promise<TeamReceipt>
  execution = (async (): Promise<TeamReceipt> => {
    try {
      const readPlaceholder = (): SqlRow =>
        store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(placeholderId) as SqlRow
      const completeWithReceipt = (receipt: TeamReceipt): TeamReceipt => {
        completeChatSendRequest(store.db, lookup.ledger.id, JSON.stringify(receipt))
        return receipt
      }

      const settleManagerReceipt = (base: TeamReceipt): TeamReceipt => {
        // 管家已接手这次发言时，不再因为 ask / requestReply 且没有成员投递而返回 needs_target。
        if (base.status !== 'needs_target' || base.deliveryIds.length > 0) return base
        const { reasonCode: _ignored, ...rest } = base
        return { ...rest, status: 'stored' }
      }

      const withMixedReceipts = (
        base: TeamReceipt,
        managerItem: MemberRouteReceipt
      ): TeamReceipt => {
        const settled = settleManagerReceipt(base)
        if (!isMixedManagerAgentRoute) return settled
        const agentItems = listMemberRouteReceipts(store, send.projectId, settled.messageId)
          .filter((item) => item.route === 'team_delivery')
        return { ...settled, memberReceipts: [managerItem, ...agentItems] }
      }

      const uncertainMixedReceipt = (reason?: string): TeamReceipt => {
        const base = settleManagerReceipt(uncertainGroupTeamReceipt(store, readPlaceholder(), send.clientRequestId))
        const managerItem = buildManagerRouteReceiptItem(store, send.projectId, {
          status: 'uncertain',
          reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
          reason: reason ?? '群管家请求已越过派发边界但回执未确认'
        })
        if (!isMixedManagerAgentRoute) return { ...base, memberReceipts: [managerItem] }
        return withMixedReceipts(base, managerItem)
      }

      const linkAndCompleteBotResult = (botMessages: BotMessage[]): TeamReceipt => {
        const userBot = botMessages.find((m) => m.role === 'user' && m.projectId === send.projectId) ?? null
        const replyBots = botMessages.filter((m) => m.role === 'bot' && m.projectId === send.projectId)
        const linkedRow = withTransaction(store, () => {
          if (userBot) {
            store.db.prepare(`
              UPDATE team_messages
                 SET source_id = ?, updated_at = ?
               WHERE id = ? AND project_id = ? AND source_kind = 'message' AND (source_id IS NULL OR source_id = ?)
            `).run(userBot.id, nowIso(), placeholderId, send.projectId, userBot.id)
          }
          return readPlaceholder()
        })
        projectBotMessagesToTeam(store, send.projectId, replyBots)
        emitTeamChangedHint(store, send.projectId, 'team:bot_reply')
        const baseReceipt = receiptFromRow(store, linkedRow)
        return completeWithReceipt(withMixedReceipts(
          baseReceipt,
          buildManagerRouteReceiptItem(store, send.projectId, { status: 'completed' })
        ))
      }

      const currentLedger = getChatSendRequestById(store.db, lookup.ledger.id) ?? lookup.ledger
      if (currentLedger.state === 'completed') {
        if (currentLedger.resultJson) {
          try {
            return JSON.parse(currentLedger.resultJson) as TeamReceipt
          } catch {
            // result_json 损坏时回退按占位行构造 stored 回执，不重调模型
          }
        }
        return receiptFromRow(store, readPlaceholder())
      }

      if (
        currentLedger.dispatchedAt !== null ||
        currentLedger.state === 'dispatched' ||
        currentLedger.state === 'uncertain'
      ) {
        if (bot.sendIdempotent) {
          try {
            const replayed = await bot.sendIdempotent(send.projectId, send.text, {
              teamOrigin: true,
              teamSourceMessageId: placeholderId,
              replyToId: send.replyToId ?? null,
              artifactRefs: send.artifactRefs ?? [],
              audience: resolveSendAudience(store, send),
              clientRequestId: `team:${principalId}:${send.clientRequestId}`
            })
            // 内部调用不经过输入队列（队列只包 IPC 派发层）；真收到排队回执就按回执未确认处理，
            // 不写完成回执。
            if (!isUncertainSendReceipt(replayed) && !isQueuedSendReceipt(replayed)) {
              return linkAndCompleteBotResult(replayed.messages)
            }
          } catch {
            // 外层已经越过派发边界；对账失败只保留 uncertain，不按 before-send 重试。
          }
        }
        markChatSendRequestUncertain(
          store.db,
          currentLedger.id,
          currentLedger.error || '群管家请求已越过派发边界但回执未确认'
        )
        return uncertainMixedReceipt(currentLedger.error || undefined)
      }

      resetChatSendRequestForRetry(store.db, currentLedger.id)

      const initialRow = readPlaceholder()
      if (initialRow.source_id != null) {
        return completeWithReceipt(withMixedReceipts(
          receiptFromRow(store, initialRow),
          buildManagerRouteReceiptItem(store, send.projectId, { status: 'completed' })
        ))
      }

      if (options.beforeBotSend) {
        // 拦截判定、提示写入与账本 completed 同事务提交：重试不会重复执行拦截或重复写通知
        const interceptedReceipt = withTransaction(store, () => {
          const intercepted = options.beforeBotSend!(placeholderId, send)
          if (!intercepted?.intercepted) return null
          if (intercepted.guidance) {
            try {
              recordTeamSystemEvent(store, {
                projectId: send.projectId,
                sourceKind: 'team_decision_guidance',
                sourceId: placeholderId,
                revision: 1,
                body: intercepted.guidance
              })
            } catch {
              // 提示写入失败不影响消息落库回执
            }
          }
          const row = readPlaceholder()
          return completeWithReceipt(withMixedReceipts({
            ...receiptFromRow(store, row),
            ...(intercepted.reasonCode ? { reasonCode: intercepted.reasonCode } : {})
          }, buildManagerRouteReceiptItem(store, send.projectId, {
            status: 'completed',
            ...(intercepted.reasonCode ? { reasonCode: intercepted.reasonCode } : {}),
            reason: intercepted.guidance ?? null
          })))
        })
        if (interceptedReceipt) return interceptedReceipt
      }

      const failBeforeBotDispatch = (error: unknown): never => {
        // pre-dispatch 失败（含混合路由）：账本保持未派发 failed 而非 completed，
        // 同 clientRequestId 重试复用占位行与既有 Agent delivery，不重复建投递。
        failChatSendRequestBeforeDispatch(
          store.db,
          currentLedger.id,
          error instanceof Error ? error.message : String(error)
        )
        throw error
      }

      if (bot.sendIdempotent) {
        let botResponse: BotSendResponse
        try {
          botResponse = await bot.sendIdempotent(send.projectId, send.text, {
            teamOrigin: true,
            teamSourceMessageId: placeholderId,
            replyToId: send.replyToId ?? null,
            artifactRefs: send.artifactRefs ?? [],
            audience: resolveSendAudience(store, send),
            clientRequestId: `team:${principalId}:${send.clientRequestId}`
          })
        } catch (error) {
          return failBeforeBotDispatch(error)
        }
        if (isUncertainSendReceipt(botResponse)) {
          const detail = isUncertainSendReceipt(botResponse) ? botResponse.message : 'bot 返回 uncertain'
          markChatSendRequestDispatched(store.db, currentLedger.id)
          markChatSendRequestUncertain(store.db, currentLedger.id, detail)
          return uncertainMixedReceipt(detail)
        }
        if (isQueuedSendReceipt(botResponse)) {
          // 内部调用不经过输入队列（队列只包 IPC 派发层）：出现排队回执说明接线被改坏，
          // 按派发前失败处理，不写完成回执。
          return failBeforeBotDispatch(new Error('内部调用意外收到输入排队回执'))
        }
        return linkAndCompleteBotResult(botResponse.messages)
      }

      // 兼容仅实现 legacy send 的测试 fake：抛错按未派发失败处理（生产 BotRuntime 始终走上面的 sendIdempotent）
      try {
        const botMessages = await bot.send(send.projectId, send.text, {
          teamOrigin: true,
          teamSourceMessageId: placeholderId,
          replyToId: send.replyToId ?? null,
          artifactRefs: send.artifactRefs ?? [],
          audience: resolveSendAudience(store, send)
        })
        return linkAndCompleteBotResult(botMessages)
      } catch (error) {
        return failBeforeBotDispatch(error)
      }
    } catch (error) {
      failChatSendRequestBeforeDispatch(
        store.db,
        lookup.ledger.id,
        error instanceof Error ? error.message : String(error)
      )
      throw error
    } finally {
      if (inFlightGroupSends.get(flightKey)?.promise === execution) {
        inFlightGroupSends.delete(flightKey)
      }
    }
  })()
  inFlightGroupSends.set(flightKey, { hash: payloadHash, promise: execution })
  return execution
}
