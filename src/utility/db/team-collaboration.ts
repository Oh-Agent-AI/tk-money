/**
 * D5-D DE-Base / D5-E E1 最小共享实现：项目成员、统一消息表、幂等回执与共享变更序列。
 * 不另建 task_comments 表；任务评论与项目群消息是同一 team_messages 行的不同投影。
 */
import { createHash } from 'node:crypto'
import type {
  TeamChangeView,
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
import { getWorkOrderTaskLink } from './work-orders'
import { getWorkerArtifactShare, getWorkerScope, listWorkerArtifactShares, listWorkerScopes } from './worker-collaboration'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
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
  const now = nowIso()
  store.db.prepare(`
    INSERT INTO team_project_settings (project_id, sync_enabled, enabled_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      sync_enabled = excluded.sync_enabled,
      enabled_at = CASE WHEN excluded.sync_enabled = 1 THEN COALESCE(team_project_settings.enabled_at, excluded.enabled_at) ELSE team_project_settings.enabled_at END,
      updated_at = excluded.updated_at
  `).run(projectId, enabled ? 1 : 0, enabled ? now : null, now, now)
}

/** 每个项目一个默认用户成员与一个默认管家成员；重复调用幂等。 */
export function ensureDefaultTeam(store: AdeStore, projectId: string): { user: TeamMemberView; manager: TeamMemberView } {
  requireProject(store, projectId)
  return withTransaction(store, () => {
    const existing = listTeamMembersRaw(store, projectId)
    const now = nowIso()
    const ensure = (kind: 'user' | 'manager', displayName: string, role: string): TeamMemberView => {
      const found = existing.find((member) => member.kind === kind)
      if (found) return found
      const id = newId('tmm')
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
    }
    const user = ensure('user', '用户', 'user')
    const manager = ensure('manager', '管家', 'manager')
    return { user, manager }
  })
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
    ...(record.mode !== undefined ? { mode } : {})
  }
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
    requestReply: send.requestReply === true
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

function evaluateArtifactAudience(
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

  const projectAllowed =
    !taskRestricted && !taskInvalid && actorOk && refsProjectAllowed && parentProjectOk
  const syncOk = !input.checkSync || isTeamSyncEnabled(store, input.projectId)
  const canProjectNow = projectAllowed && syncOk
  const reasonCode = !projectAllowed
    ? PUBLISH_RESTRICTED_REASON
    : (!syncOk ? TEAM_SYNC_DISABLED_REASON : null)
  const fallbackVisibility = minimumVisibility(
    taskOnlyVisibility,
    minimumVisibility(parentCeiling, refsProjectAllowed ? 'project' : 'task')
  )
  const visibility: TeamVisibility = canProjectNow && input.publishToProject !== false ? 'project' : fallbackVisibility

  return { visibility, projectAllowed, canProjectNow, taskAllowed, reasonCode }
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
    principalId: string
    originSurface: 'task' | 'project' | 'system'
    sourceKind: string
    sourceId: string | null
    revision: number
    mode: TeamMode
    visibility: TeamVisibility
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
    now: string
  }
): SqlRow {
  let lastError: unknown = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const seq = nextSeq(store, 'team_messages', 'seq', input.projectId)
    try {
      store.db.prepare(`
        INSERT INTO team_messages (
          id, project_id, seq, author_member_id, principal_id, origin_surface,
          source_kind, source_id, revision, mode, visibility, body, reply_to_id,
          mention_ids_json, task_id, run_id, artifact_refs_json, published_to_project_at,
          client_request_id, operation_kind, payload_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.projectId,
        seq,
        input.authorMemberId,
        input.principalId,
        input.originSurface,
        input.sourceKind,
        input.sourceId,
        input.revision,
        input.mode,
        input.visibility,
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
        input.now,
        input.now
      )
      return store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(input.id) as SqlRow
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('UNIQUE') || !message.includes('project_id')) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法分配消息序号')
}

function authorInfo(store: AdeStore, authorMemberId: string | null): { kind: TeamMessageView['authorKind']; name: string } {
  if (!authorMemberId) return { kind: 'system', name: '系统' }
  const row = store.db.prepare('SELECT kind, display_name FROM team_members WHERE id = ?').get(authorMemberId) as
    | { kind?: string; display_name?: string }
    | undefined
  if (!row) return { kind: 'system', name: '未知成员' }
  return {
    kind: String(row.kind) as TeamMessageView['authorKind'],
    name: String(row.display_name ?? '')
  }
}

function rowToMessageView(store: AdeStore, row: SqlRow): TeamMessageView {
  const author = authorInfo(store, row.author_member_id == null ? null : String(row.author_member_id))
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    seq: Number(row.seq),
    authorMemberId: row.author_member_id == null ? null : String(row.author_member_id),
    authorKind: String(row.source_kind) !== 'message' ? 'system' : author.kind,
    authorName: String(row.source_kind) !== 'message' ? '系统' : author.name,
    originSurface: String(row.origin_surface) as TeamMessageView['originSurface'],
    sourceKind: String(row.source_kind),
    sourceId: row.source_id == null ? null : String(row.source_id),
    revision: Number(row.revision),
    mode: String(row.mode) as TeamMode,
    visibility: String(row.visibility) as TeamVisibility,
    body: row.body == null ? null : String(row.body),
    replyToId: row.reply_to_id == null ? null : String(row.reply_to_id),
    mentionIds: parseJson<string[]>(row.mention_ids_json, []),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    artifactRefs: parseJson<WorkerMessageArtifactRef[]>(row.artifact_refs_json, []),
    publishedToProjectAt: row.published_to_project_at == null ? null : String(row.published_to_project_at),
    createdAt: String(row.created_at)
  }
}

function receiptFromRow(row: SqlRow, status: TeamReceipt['status'] = 'stored'): TeamReceipt {
  const visibility = String(row.visibility)
  return {
    messageId: String(row.id),
    seq: Number(row.seq),
    status,
    displaySurface: visibility === 'project' && row.published_to_project_at != null ? 'task_and_project' : 'task',
    deliveryIds: []
  }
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

  // 没有完整 E4 投递能力时，请求 Agent 回复只返回阻止原因，不假装已投递或已读。
  if (send.requestReply === true || send.mode === 'ask') {
    return {
      messageId: '',
      seq: 0,
      status: 'blocked',
      deliveryIds: [],
      reasonCode: 'E4_NOT_AVAILABLE'
    }
  }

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
  const visibility = resolution.visibility
  const publishedAt = visibility === 'project' ? nowIso() : null

  return withTransaction(store, () => {
    const existing = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND operation_kind = ? AND principal_id = ? AND client_request_id = ?
    `).get(send.projectId, send.operationKind, principalId, send.clientRequestId) as SqlRow | undefined
    if (existing) {
      if (String(existing.payload_hash ?? '') !== payloadHash) {
        fail('REQUEST_CONFLICT', '同一 clientRequestId 被用于不同正文、目标或公开请求')
      }
      return receiptFromRow(existing)
    }
    const now = nowIso()
    const id = newId('tmsg')
    const inserted = insertTeamMessage(store, {
      id,
      projectId: send.projectId,
      authorMemberId,
      principalId,
      originSurface: send.taskId ? 'task' : 'project',
      sourceKind: 'message',
      sourceId: null,
      revision: 1,
      mode: send.mode ?? 'discuss',
      visibility,
      body: send.text,
      replyToId: send.replyToId ?? null,
      mentionIds: send.mentionIds ?? [],
      taskId: effectiveTaskId,
      runId: send.runId ?? null,
      artifactRefs: send.artifactRefs ?? [],
      publishedToProjectAt: publishedAt,
      clientRequestId: send.clientRequestId,
      operationKind: send.operationKind,
      payloadHash,
      now
    })
    appendTeamChange(store, {
      projectId: send.projectId,
      messageId: id,
      revision: 1,
      op: 'upsert',
      taskId: effectiveTaskId
    })
    return receiptFromRow(inserted)
  })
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

export function listProjectMessages(
  store: AdeStore,
  projectId: string,
  options: { cursor?: string | null; limit?: number } = {}
): TeamPage {
  requireProject(store, projectId)
  const limit = Math.max(1, Math.min(TEAM_PAGE_SIZE, Math.floor(options.limit ?? TEAM_PAGE_SIZE)))
  let cursorSeq = decodeCursor(options.cursor)
  const rows: SqlRow[] = []
  const batchSize = Math.max(100, (limit + 1) * 4)
  while (rows.length < limit + 1) {
    const batch = store.db.prepare(`
      SELECT * FROM team_messages
       WHERE project_id = ? AND visibility = 'project' AND published_to_project_at IS NOT NULL AND seq > ?
       ORDER BY seq ASC
       LIMIT ?
    `).all(projectId, cursorSeq, batchSize) as SqlRow[]
    if (batch.length === 0) break
    for (const row of batch) {
      if (!rowAllowedInProjectAudience(store, row)) continue
      rows.push(row)
      if (rows.length >= limit + 1) break
    }
    cursorSeq = Number(batch[batch.length - 1]!.seq)
    if (batch.length < batchSize) break
  }
  return pageRows(store, rows, limit)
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

  return withTransaction(store, () => {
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
      const receipt = receiptFromRow(row)
      writePublishLedger(store, {
        kind: 'team_publish_reference',
        projectId,
        operationKind: 'publish',
        principalId,
        clientRequestId,
        messageId,
        taskId,
        receipt
      })
      return receipt
    }

    const now = nowIso()
    const revision = Number(row.revision) + 1
    store.db.prepare(`
      UPDATE team_messages
         SET visibility = 'project', published_to_project_at = ?, revision = ?, updated_at = ?
       WHERE id = ? AND project_id = ?
    `).run(now, revision, now, messageId, projectId)
    appendTeamChange(store, { projectId, messageId, revision, op: 'upsert', taskId })
    const updated = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(messageId) as SqlRow
    const receipt = receiptFromRow(updated)
    writePublishLedger(store, {
      kind: 'team_publish_reference',
      projectId,
      operationKind: 'publish',
      principalId,
      clientRequestId,
      messageId,
      taskId,
      receipt
    })
    return receipt
  })
}

export function recordTeamSystemEvent(store: AdeStore, input: {
  projectId: string
  taskId?: string | null
  sourceKind: string
  sourceId: string
  revision: number
  body: string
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
      replyToId: null,
      mentionIds: [],
      taskId,
      runId: null,
      artifactRefs: [],
      publishedToProjectAt: visibility === 'project' ? now : null,
      clientRequestId: null,
      operationKind: 'system',
      payloadHash: null,
      now
    })
    appendTeamChange(store, { projectId, messageId: id, revision, op: 'upsert', taskId })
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

export function listTaskMessageRows(store: AdeStore, projectId: string, taskId: string): SqlRow[] {
  return store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND task_id = ?
     ORDER BY created_at ASC, seq ASC
  `).all(projectId, taskId) as SqlRow[]
}
