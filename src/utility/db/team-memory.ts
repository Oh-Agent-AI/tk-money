/**
 * D5-E E7-01 团队记忆最小索引：TeamDigest 保存、同键同 inputHash 幂等重放、revision 条件更新、
 * 唯一当前版本、按请求人/受众/当前来源权限/来源版本过滤读取与按需简报键。
 * 不接模型、不做后台提炼、不写 MEMORY.md / TEAM_SUMMARY.md，不改动旧复盘批准与哈希。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import {
  EXTERNAL_MEMORY_UNVERIFIED_NOTE,
  TEAM_DIGEST_AUDIENCE_PROJECT,
  TEAM_DIGEST_DEFAULT_EXTRACTION_TEMPLATE,
  TEAM_DIGEST_KINDS,
  TEAM_DIGEST_LIMITS,
  TEAM_DIGEST_ORIGINS,
  TEAM_DIGEST_STATES,
  TEAM_DIGEST_SUBJECT_NONE,
  TEAM_SOURCE_KINDS,
  type ExportTeamMemoryIndexOptions,
  type ExternalMemoryErasureNotice,
  type ForgetTeamMemoryInput,
  type ForgetTeamMemoryResult,
  type GetTeamDigestQuery,
  type GetTeamDigestResult,
  type ListTeamDigestsQuery,
  type MergeTeamTopicInput,
  type MergeTeamTopicResult,
  type TeamMemoryIndexExport,
  type SaveTeamDigestInput,
  type SaveTeamDigestResult,
  type SaveUserTeamMemoryInput,
  type SplitTeamDigestOptions,
  type TeamBriefMemberEntry,
  type TeamBriefParentTaskResult,
  type TeamBriefQuery,
  type TeamBriefResult,
  type TeamBriefUnansweredItem,
  type TeamDigest,
  type TeamDigestKind,
  type TeamDigestOrigin,
  type TeamDigestPage,
  type TeamDigestPayload,
  type TeamDigestRecord,
  type TeamDigestState,
  type TeamDigestViewer,
  type TeamDigestWithholdReason,
  type TeamMemoryTopicMeta,
  type TeamSourceRef,
  type TeamSourceScope,
  type TransitionTeamDigestStateInput
} from '../../shared/team-memory-contracts'
import { readTeamMemoryAppJson, writeTeamMemoryAppJson } from './team-memory-settings'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import { isLearningDigestCurrentForRecall } from '../memory/organization-learning'
import { syncContextIndexForDigestById, syncContextIndexForDigestRow } from '../search/context-index'

export class TeamMemoryError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'TeamMemoryError'
  }
}

function fail(code: string, message: string): never {
  throw new TeamMemoryError(code, message)
}

const EMPTY_PAYLOAD: TeamDigestPayload = {
  facts: [],
  suggestions: [],
  openQuestions: [],
  nextActions: []
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) out[key] = canonicalize(source[key])
    }
    return out
  }
  return value
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function cleanString(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string') fail('TEAM_DIGEST_INVALID', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) fail('TEAM_DIGEST_INVALID', `${field} 不能为空`)
  if (trimmed.length > max) fail('TEAM_DIGEST_INVALID', `${field} 超过长度上限 ${max}`)
  return trimmed
}

export function normalizeTeamDigestSubject(subjectMemberId?: string | null): string {
  if (subjectMemberId === undefined || subjectMemberId === null) return TEAM_DIGEST_SUBJECT_NONE
  if (typeof subjectMemberId !== 'string') fail('TEAM_DIGEST_INVALID', 'subjectMemberId 必须是字符串')
  const trimmed = subjectMemberId.trim()
  if (!trimmed) return TEAM_DIGEST_SUBJECT_NONE
  if (trimmed === TEAM_DIGEST_SUBJECT_NONE) return TEAM_DIGEST_SUBJECT_NONE
  return cleanString(trimmed, 'subjectMemberId', 128)
}

export function computeTeamDigestLogicalKey(input: {
  projectId: string
  kind: TeamDigestKind
  subjectMemberId?: string | null
  contextKey: string
  audienceRef: string
  topic: string
}): string {
  return sha256Hex(JSON.stringify([
    input.projectId,
    input.kind,
    normalizeTeamDigestSubject(input.subjectMemberId),
    input.contextKey,
    input.audienceRef,
    input.topic
  ]))
}

export function computeTeamDigestInputHash(input: {
  sourceRefs: readonly TeamSourceRef[]
  policyVersion: string
  governancePolicyVersion?: string
  extractionTemplateVersion?: string | null
  planVersion?: number | null
}): string {
  const refs = input.sourceRefs.map((ref) => ({
    kind: ref.kind,
    id: ref.id,
    version: ref.version
  }))
  return sha256Hex(canonicalJson({
    sourceRefs: refs,
    policyVersion: input.policyVersion,
    ...(input.governancePolicyVersion !== undefined ? { governancePolicyVersion: input.governancePolicyVersion } : {}),
    extractionTemplateVersion: input.extractionTemplateVersion || TEAM_DIGEST_DEFAULT_EXTRACTION_TEMPLATE,
    planVersion: input.planVersion ?? null
  }))
}

function parseJsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parsePayload(value: unknown): TeamDigestPayload {
  if (typeof value !== 'string') return { ...EMPTY_PAYLOAD }
  try {
    const parsed = JSON.parse(value) as Partial<TeamDigestPayload> | null
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY_PAYLOAD }
    return {
      facts: Array.isArray(parsed.facts) ? parsed.facts : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      openQuestions: Array.isArray(parsed.openQuestions) ? parsed.openQuestions : [],
      nextActions: Array.isArray(parsed.nextActions) ? parsed.nextActions : [],
      ...(typeof parsed.why === 'string' ? { why: parsed.why } : {}),
      ...(typeof parsed.appliesWhen === 'string' ? { appliesWhen: parsed.appliesWhen } : {})
    }
  } catch {
    return { ...EMPTY_PAYLOAD }
  }
}

export function teamDigestRecordFromRow(row: SqlRow): TeamDigestRecord {
  const subject = String(row.subject_member_id)
  const planVersion = row.plan_version == null ? null : Number(row.plan_version)
  const coveredFrom = row.covered_seq_from == null ? null : Number(row.covered_seq_from)
  const coveredThrough = row.covered_seq_through == null ? null : Number(row.covered_seq_through)
  const audienceMemberIds = parseJsonArray(row.audience_member_ids_json).filter(
    (item): item is string => typeof item === 'string'
  )
  return {
    digest: {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: String(row.kind) as TeamDigestKind,
      ...(subject !== TEAM_DIGEST_SUBJECT_NONE ? { subjectMemberId: subject } : {}),
      contextKey: String(row.context_key),
      audienceRef: String(row.audience_ref),
      sourceRefs: parseJsonArray(row.source_refs_json) as TeamDigest['sourceRefs'],
      inputHash: String(row.input_hash),
      revision: Number(row.revision),
      policyVersion: String(row.policy_version),
      ...(planVersion !== null ? { planVersion } : {}),
      ...(coveredFrom !== null && coveredThrough !== null
        ? { coveredSeq: { from: coveredFrom, through: coveredThrough } }
        : {}),
      origin: String(row.origin) as TeamDigestOrigin,
      state: String(row.state) as TeamDigestState,
      payload: parsePayload(row.payload_json),
      updatedAt: String(row.updated_at)
    },
    topic: String(row.topic),
    authorizationVersion: String(row.authorization_version),
    extractionTemplateVersion: String(row.extraction_template_version),
    audienceMemberIds
  }
}

type RowStore = Pick<AdeStore, 'db'>

function isRestrictedTaskId(store: RowStore, taskId: string | null): boolean {
  if (!taskId) return false
  return Boolean(
    store.db.prepare('SELECT 1 FROM work_order_task_links WHERE task_id = ? LIMIT 1').get(taskId)
  )
}

function memberIdsOfProject(store: RowStore, projectId: string): Set<string> {
  const rows = store.db
    .prepare('SELECT id FROM team_members WHERE project_id = ?')
    .all(projectId) as Array<{ id?: string }>
  return new Set(rows.map((row) => String(row.id)))
}

function isActiveMember(store: RowStore, projectId: string, memberId: string): boolean {
  const row = store.db
    .prepare('SELECT status FROM team_members WHERE id = ? AND project_id = ?')
    .get(memberId, projectId) as { status?: string } | undefined
  return row?.status === 'active'
}

function taskSourceAccess(
  store: RowStore,
  taskId: string | null,
  viewer: TeamDigestViewer | undefined
): { scope: TeamSourceScope; allowed: boolean } {
  if (isRestrictedTaskId(store, taskId)) {
    return {
      scope: 'restricted',
      allowed: viewer
        ? Boolean(taskId && (viewer.grantedRestrictedTaskIds ?? []).includes(taskId))
        : true
    }
  }
  return { scope: 'project', allowed: true }
}

type SourceInspection =
  | { ok: true; token: string; scope: TeamSourceScope }
  | { ok: false; reason: TeamDigestWithholdReason }

function inspectSource(
  store: RowStore,
  projectId: string,
  ref: TeamSourceRef,
  viewer?: TeamDigestViewer
): SourceInspection {
  const db = store.db
  if (ref.kind === 'message') {
    const row = db.prepare('SELECT * FROM team_messages WHERE id = ?').get(ref.id) as SqlRow | undefined
    if (!row) return { ok: false, reason: 'source_missing' }
    if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
    const visibility = String(row.visibility)
    const published = row.published_to_project_at != null
    const taskId = row.task_id == null ? null : String(row.task_id)
    const mentions = parseJsonArray(row.mention_ids_json).filter((m): m is string => typeof m === 'string')
    const audience = String(row.audience ?? 'team')
    if (audience === 'control' || audience === 'private') {
      return { ok: false, reason: 'source_forbidden' }
    }
    let scope: TeamSourceScope
    let allowed = true
    if (visibility === 'project' && published) {
      scope = 'project'
    } else if (visibility === 'restricted') {
      scope = 'restricted'
      if (viewer) allowed = Boolean(taskId && (viewer.grantedRestrictedTaskIds ?? []).includes(taskId))
    } else {
      scope = 'task'
      if (viewer) {
        allowed = row.author_member_id === viewer.principalId ||
          row.principal_id === viewer.principalId ||
          mentions.includes(viewer.principalId) ||
          Boolean(taskId && (
            (viewer.grantedTaskIds ?? []).includes(taskId) ||
            (viewer.grantedRestrictedTaskIds ?? []).includes(taskId)
          ))
      }
    }
    if (viewer && !allowed) return { ok: false, reason: 'source_forbidden' }
    if (Number(row.revision) !== ref.version) return { ok: false, reason: 'source_version_mismatch' }
    const token = sha256Hex(canonicalJson([
      String(row.id),
      Number(row.revision),
      visibility,
      published ? 1 : 0,
      row.body == null ? null : String(row.body),
      String(row.mention_ids_json ?? '[]'),
      taskId,
      row.author_member_id == null ? null : String(row.author_member_id)
    ]))
    return { ok: true, token, scope }
  }

  if (ref.kind === 'task') {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(ref.id) as SqlRow | undefined
    if (!row) return { ok: false, reason: 'source_missing' }
    if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
    const access = taskSourceAccess(store, String(row.id), viewer)
    if (!access.allowed) return { ok: false, reason: 'source_forbidden' }
    const token = sha256Hex(canonicalJson([
      String(row.id), String(row.status), String(row.title), String(row.description ?? ''),
      String(row.assignee ?? ''), row.output_summary == null ? null : String(row.output_summary),
      row.error_message == null ? null : String(row.error_message),
      row.review_feedback == null ? null : String(row.review_feedback), String(row.updated_at)
    ]))
    return { ok: true, token, scope: access.scope }
  }

  if (ref.kind === 'run') {
    const row = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(ref.id) as SqlRow | undefined
    if (!row) return { ok: false, reason: 'source_missing' }
    if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
    const taskId = String(row.task_id)
    const access = taskSourceAccess(store, taskId, viewer)
    if (!access.allowed) return { ok: false, reason: 'source_forbidden' }
    const token = sha256Hex(canonicalJson([
      String(row.id), taskId, String(row.status),
      row.summary == null ? null : String(row.summary),
      row.error_message == null ? null : String(row.error_message),
      row.input_version == null ? null : String(row.input_version),
      String(row.artifact_ids_json ?? '[]'),
      row.finished_at == null ? null : String(row.finished_at)
    ]))
    return { ok: true, token, scope: access.scope }
  }

  if (ref.kind === 'artifact') {
    const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(ref.id) as SqlRow | undefined
    if (!row) return { ok: false, reason: 'source_missing' }
    if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
    const taskId = row.task_id == null ? null : String(row.task_id)
    const access = taskSourceAccess(store, taskId, viewer)
    if (!access.allowed) return { ok: false, reason: 'source_forbidden' }
    if (Number(row.version_no) !== ref.version) return { ok: false, reason: 'source_version_mismatch' }
    const token = sha256Hex(canonicalJson([
      String(row.id), Number(row.version_no), String(row.sha256), String(row.kind), taskId,
      String(row.metadata_json ?? '{}')
    ]))
    return { ok: true, token, scope: access.scope }
  }

  if (ref.kind === 'decision') {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(ref.id) as SqlRow | undefined
    if (!row) return { ok: false, reason: 'source_missing' }
    if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
    const taskId = row.task_id == null ? null : String(row.task_id)
    const access = taskSourceAccess(store, taskId, viewer)
    if (!access.allowed) return { ok: false, reason: 'source_forbidden' }
    const status = String(row.status)
    if (status !== 'approved' && status !== 'rejected') return { ok: false, reason: 'source_invalidated' }
    const token = sha256Hex(canonicalJson([
      String(row.id), status, String(row.kind), String(row.title),
      row.decision_note == null ? null : String(row.decision_note),
      row.resolved_at == null ? null : String(row.resolved_at)
    ]))
    return { ok: true, token, scope: access.scope }
  }

  const row = db.prepare('SELECT * FROM project_memory WHERE id = ?').get(ref.id) as SqlRow | undefined
  if (!row) return { ok: false, reason: 'source_missing' }
  if (String(row.project_id) !== projectId) return { ok: false, reason: 'source_forbidden' }
  const content = String(row.content)
  const approvedHash = row.approved_content_hash == null ? '' : String(row.approved_content_hash)
  if (String(row.source) === 'retro') {
    if (!approvedHash || sha256Hex(content) !== approvedHash) {
      return { ok: false, reason: 'source_invalidated' }
    }
    const retroId = row.source_retrospective_id == null ? '' : String(row.source_retrospective_id)
    const retro = db
      .prepare('SELECT review_status, project_id FROM retrospectives WHERE id = ?')
      .get(retroId) as { review_status?: string; project_id?: string } | undefined
    if (!retro || retro.project_id !== projectId || retro.review_status !== 'approved') {
      return { ok: false, reason: 'source_invalidated' }
    }
  }
  const token = sha256Hex(canonicalJson([
    String(row.id), content, String(row.source), approvedHash,
    row.source_retrospective_id == null ? null : String(row.source_retrospective_id)
  ]))
  return { ok: true, token, scope: 'project' }
}

interface NormalizedSaveInput {
  projectId: string
  kind: TeamDigestKind
  normalizedSubject: string
  contextKey: string
  audienceRef: string
  topic: string
  sourceRefs: TeamSourceRef[]
  payload: TeamDigestPayload
  origin: TeamDigestOrigin
  policyVersion: string
  extractionTemplateVersion: string
  planVersion: number | null
  coveredSeq: { from: number; through: number } | null
  state: 'proposed' | 'current'
  expectedRevision: number | undefined
  audienceMemberIds: string[]
  authorizationVersion: string
  id: string | undefined
  allowExplicitResave: boolean
  tokens: string[]
  scopes: TeamSourceScope[]
}

function normalizePayload(raw: TeamDigestPayload, sourceCount: number): TeamDigestPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('TEAM_DIGEST_INVALID', 'payload 必须是对象')
  }
  const { maxFacts, factMaxChars, maxListItems, listItemMaxChars, textFieldMaxChars } = TEAM_DIGEST_LIMITS
  if (!Array.isArray(raw.facts) || raw.facts.length > maxFacts) {
    fail('TEAM_DIGEST_INVALID', `payload.facts 数量必须在 0..${maxFacts} 之间`)
  }
  const facts = raw.facts.map((fact, index) => {
    if (!fact || typeof fact !== 'object') fail('TEAM_DIGEST_INVALID', `facts[${index}] 必须是对象`)
    const text = cleanString(fact.text, `facts[${index}].text`, factMaxChars)
    if (!Array.isArray(fact.refs)) fail('TEAM_DIGEST_INVALID_REF', `facts[${index}].refs 必须是数组`)
    const refs = fact.refs.map((refIndex) => {
      if (!Number.isInteger(refIndex) || refIndex < 0 || refIndex >= sourceCount) {
        fail('TEAM_DIGEST_INVALID_REF', `facts[${index}].refs 含无效 sourceRefs 下标：${String(refIndex)}`)
      }
      return refIndex
    })
    return { text, refs }
  })
  const cleanList = (value: unknown, field: string): string[] => {
    if (!Array.isArray(value) || value.length > maxListItems) {
      fail('TEAM_DIGEST_INVALID', `${field} 数量必须在 0..${maxListItems} 之间`)
    }
    return value.map((item, index) => cleanString(item, `${field}[${index}]`, listItemMaxChars))
  }
  const cleanOptionalText = (value: unknown, field: string): string | undefined => {
    if (value === undefined || value === null) return undefined
    const text = cleanString(value, field, textFieldMaxChars)
    return text
  }
  const why = cleanOptionalText(raw.why, 'payload.why')
  const appliesWhen = cleanOptionalText(raw.appliesWhen, 'payload.appliesWhen')
  return {
    facts,
    suggestions: cleanList(raw.suggestions, 'payload.suggestions'),
    openQuestions: cleanList(raw.openQuestions, 'payload.openQuestions'),
    nextActions: cleanList(raw.nextActions, 'payload.nextActions'),
    ...(why !== undefined ? { why } : {}),
    ...(appliesWhen !== undefined ? { appliesWhen } : {})
  }
}

function normalizeSaveInput(store: RowStore, input: SaveTeamDigestInput): NormalizedSaveInput {
  if (!input || typeof input !== 'object') fail('TEAM_DIGEST_INVALID', 'input 必须是对象')
  const projectId = cleanString(input.projectId, 'projectId', 128)
  const project = store.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  if (!TEAM_DIGEST_KINDS.includes(input.kind)) fail('TEAM_DIGEST_INVALID', `未知 kind：${String(input.kind)}`)
  if (!TEAM_DIGEST_ORIGINS.includes(input.origin)) fail('TEAM_DIGEST_INVALID', `未知 origin：${String(input.origin)}`)
  const normalizedSubject = normalizeTeamDigestSubject(input.subjectMemberId)
  if (normalizedSubject !== TEAM_DIGEST_SUBJECT_NONE) {
    const member = store.db
      .prepare('SELECT project_id FROM team_members WHERE id = ?')
      .get(normalizedSubject) as { project_id?: string } | undefined
    if (!member || member.project_id !== projectId) {
      fail('TEAM_DIGEST_SUBJECT_INVALID', `主体成员不存在或不属于当前项目：${normalizedSubject}`)
    }
  }
  const contextKey = cleanString(input.contextKey, 'contextKey')
  const audienceRef = cleanString(input.audienceRef, 'audienceRef')
  const topic = cleanString(input.topic, 'topic')
  const policyVersion = cleanString(input.policyVersion, 'policyVersion', 128)
  const authorizationVersion = cleanString(input.authorizationVersion, 'authorizationVersion', 128)
  const extractionTemplateVersion = input.extractionTemplateVersion === undefined
    ? TEAM_DIGEST_DEFAULT_EXTRACTION_TEMPLATE
    : cleanString(input.extractionTemplateVersion, 'extractionTemplateVersion', 64)

  if (!Array.isArray(input.sourceRefs) || input.sourceRefs.length < 1 ||
      input.sourceRefs.length > TEAM_DIGEST_LIMITS.maxSourceRefs) {
    fail('TEAM_DIGEST_INVALID', `sourceRefs 数量必须在 1..${TEAM_DIGEST_LIMITS.maxSourceRefs} 之间`)
  }
  const sourceRefs: TeamSourceRef[] = input.sourceRefs.map((ref, index) => {
    if (!ref || typeof ref !== 'object' || !TEAM_SOURCE_KINDS.includes(ref.kind)) {
      fail('TEAM_DIGEST_INVALID', `sourceRefs[${index}] 来源类型非法`)
    }
    const version = Number(ref.version)
    if (!Number.isInteger(version) || version < 1) {
      fail('TEAM_DIGEST_INVALID', `sourceRefs[${index}].version 必须是正整数`)
    }
    return { kind: ref.kind, id: cleanString(ref.id, `sourceRefs[${index}].id`, 256), version }
  })
  const payload = normalizePayload(input.payload, sourceRefs.length)

  let planVersion: number | null = null
  if (input.planVersion !== undefined && input.planVersion !== null) {
    if (!Number.isInteger(input.planVersion) || input.planVersion < 1) {
      fail('TEAM_DIGEST_INVALID', 'planVersion 必须是正整数')
    }
    planVersion = input.planVersion
  }
  let coveredSeq: { from: number; through: number } | null = null
  if (input.coveredSeq !== undefined && input.coveredSeq !== null) {
    const { from, through } = input.coveredSeq
    if (!Number.isInteger(from) || !Number.isInteger(through) || from < 0 || through < from) {
      fail('TEAM_DIGEST_INVALID', 'coveredSeq 必须是满足 0 <= from <= through 的整数区间')
    }
    coveredSeq = { from, through }
  }
  if (input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)) {
    fail('TEAM_DIGEST_INVALID', 'expectedRevision 必须是非负整数')
  }
  const state = input.state ?? (input.origin === 'model' ? 'proposed' : 'current')
  if (state !== 'proposed' && state !== 'current') {
    fail('TEAM_DIGEST_INVALID_STATE', '保存状态只能是 proposed 或 current')
  }
  if (state === 'current' && input.origin === 'model') {
    fail('TEAM_DIGEST_MODEL_CURRENT_FORBIDDEN', '模型来源摘要未经宿主核实不得直接成为 current')
  }

  const projectMembers = memberIdsOfProject(store, projectId)
  let audienceMemberIds = input.audienceMemberIds === undefined
    ? []
    : [...new Set(input.audienceMemberIds.map((id) => cleanString(id, 'audienceMemberIds', 128)))]
  if (audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT) {
    if (audienceMemberIds.length > 0) {
      fail('TEAM_DIGEST_INVALID_AUDIENCE', 'project 受众不能同时指定 audienceMemberIds')
    }
  } else {
    if (audienceMemberIds.length === 0 && normalizedSubject !== TEAM_DIGEST_SUBJECT_NONE) {
      audienceMemberIds = [normalizedSubject]
    }
    if (audienceMemberIds.length === 0) {
      fail('TEAM_DIGEST_INVALID_AUDIENCE', '非 project 受众必须提供 audienceMemberIds 或有效主体成员')
    }
  }
  for (const memberId of audienceMemberIds) {
    if (!projectMembers.has(memberId)) {
      fail('TEAM_DIGEST_INVALID_AUDIENCE', `受众成员不存在或不属于当前项目：${memberId}`)
    }
  }

  const tokens: string[] = []
  const scopes: TeamSourceScope[] = []
  for (const ref of sourceRefs) {
    const inspected = inspectSource(store, projectId, ref)
    if (!inspected.ok) {
      fail('TEAM_DIGEST_SOURCE_INVALID', `来源不可用（${ref.kind}:${ref.id}）：${inspected.reason}`)
    }
    tokens.push(inspected.token)
    scopes.push(inspected.scope)
  }

  return {
    projectId,
    kind: input.kind,
    normalizedSubject,
    contextKey,
    audienceRef,
    topic,
    sourceRefs,
    payload,
    origin: input.origin,
    policyVersion,
    extractionTemplateVersion,
    planVersion,
    coveredSeq,
    state,
    expectedRevision: input.expectedRevision,
    audienceMemberIds,
    authorizationVersion,
    id: input.id === undefined ? undefined : cleanString(input.id, 'id', 128),
    allowExplicitResave: input.allowExplicitResave === true,
    tokens,
    scopes
  }
}

const SCOPE_RANK: Record<TeamSourceScope, number> = { project: 0, task: 1, restricted: 2 }

/**
 * 混合权限拆分：按每条事实实际引用来源的最高权限级别分组，重排 sourceRefs 并重映射 refs 下标。
 * 无引用字段（suggestions/openQuestions/nextActions/why/appliesWhen）只进入最高权限组，避免向宽权限泄漏。
 */
export function splitTeamDigestByPermissionScope(
  store: AdeStore,
  input: SaveTeamDigestInput,
  options: SplitTeamDigestOptions = {}
): SaveTeamDigestInput[] {
  const normalized = normalizeSaveInput(store, input)
  const groups = new Map<TeamSourceScope, { facts: Array<{ text: string; refs: number[] }>; indices: Set<number> }>()
  const ensureGroup = (scope: TeamSourceScope) => {
    let group = groups.get(scope)
    if (!group) {
      group = { facts: [], indices: new Set<number>() }
      groups.set(scope, group)
    }
    return group
  }
  let overallMaxScope: TeamSourceScope = 'project'
  for (const scope of normalized.scopes) {
    if (SCOPE_RANK[scope] > SCOPE_RANK[overallMaxScope]) overallMaxScope = scope
  }

  for (const fact of normalized.payload.facts) {
    let factScope: TeamSourceScope | null = null
    for (const refIndex of fact.refs) {
      const refScope = normalized.scopes[refIndex]
      if (factScope === null || SCOPE_RANK[refScope] > SCOPE_RANK[factScope]) factScope = refScope
    }
    if (factScope === null) continue // 无 refs 事实归入最高权限组
    const group = ensureGroup(factScope)
    group.facts.push({ text: fact.text, refs: [...fact.refs] })
    for (const refIndex of fact.refs) group.indices.add(refIndex)
  }

  const topGroup = ensureGroup(overallMaxScope)
  topGroup.facts.push(...normalized.payload.facts.filter((fact) => fact.refs.length === 0).map((fact) => ({
    text: fact.text,
    refs: []
  })))
  for (let i = 0; i < normalized.sourceRefs.length; i += 1) {
    if (normalized.scopes[i] === overallMaxScope) topGroup.indices.add(i)
  }

  const orderedScopes = (['restricted', 'task', 'project'] as const).filter((scope) => groups.has(scope))
  const result: SaveTeamDigestInput[] = []
  const projectMemberIds = memberIdsOfProject(store, normalized.projectId)
  for (const scope of orderedScopes) {
    const group = groups.get(scope)!
    const sortedIndices = [...group.indices].sort((a, b) => a - b)
    if (sortedIndices.length === 0) continue
    const remap = new Map<number, number>()
    sortedIndices.forEach((oldIndex, newIndex) => remap.set(oldIndex, newIndex))
    const subSourceRefs = sortedIndices.map((i) => normalized.sourceRefs[i]!)
    const isTop = scope === overallMaxScope
    const subPayload: TeamDigestPayload = {
      facts: group.facts.map((fact) => ({
        text: fact.text,
        refs: fact.refs.map((oldRef) => remap.get(oldRef)!)
      })),
      suggestions: isTop ? [...normalized.payload.suggestions] : [],
      openQuestions: isTop ? [...normalized.payload.openQuestions] : [],
      nextActions: isTop ? [...normalized.payload.nextActions] : [],
      ...(isTop && normalized.payload.why !== undefined ? { why: normalized.payload.why } : {}),
      ...(isTop && normalized.payload.appliesWhen !== undefined ? { appliesWhen: normalized.payload.appliesWhen } : {})
    }

    let audience: { audienceRef: string; audienceMemberIds?: string[] }
    if (options.audienceForScope) {
      audience = options.audienceForScope(scope)
    } else if (scope === 'project') {
      audience = normalized.audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT
        ? { audienceRef: TEAM_DIGEST_AUDIENCE_PROJECT }
        : {
            audienceRef: `${normalized.audienceRef}:project`,
            ...(normalized.audienceMemberIds.length > 0 ? { audienceMemberIds: normalized.audienceMemberIds } : {})
          }
    } else if (normalized.audienceMemberIds.length > 0) {
      audience = {
        audienceRef: `${normalized.audienceRef}:${scope}`,
        audienceMemberIds: [...normalized.audienceMemberIds]
      }
    } else {
      const derived = new Set<string>()
      for (const source of subSourceRefs) {
        if (source.kind !== 'message') continue
        const row = store.db
          .prepare('SELECT author_member_id, mention_ids_json FROM team_messages WHERE id = ?')
          .get(source.id) as SqlRow | undefined
        if (!row) continue
        if (row.author_member_id != null) derived.add(String(row.author_member_id))
        for (const mention of parseJsonArray(row.mention_ids_json)) {
          if (typeof mention === 'string') derived.add(mention)
        }
      }
      const validDerived = [...derived].filter((id) => projectMemberIds.has(id))
      audience = {
        audienceRef: `${normalized.audienceRef}:${scope}`,
        audienceMemberIds: validDerived.length > 0
          ? validDerived
          : (normalized.normalizedSubject !== TEAM_DIGEST_SUBJECT_NONE ? [normalized.normalizedSubject] : [])
      }
    }
    result.push({
      projectId: normalized.projectId,
      kind: normalized.kind,
      subjectMemberId: normalized.normalizedSubject === TEAM_DIGEST_SUBJECT_NONE
        ? null
        : normalized.normalizedSubject,
      contextKey: normalized.contextKey,
      audienceRef: audience.audienceRef,
      ...(audience.audienceMemberIds ? { audienceMemberIds: audience.audienceMemberIds } : {}),
      topic: normalized.topic,
      sourceRefs: subSourceRefs,
      payload: subPayload,
      origin: normalized.origin,
      policyVersion: normalized.policyVersion,
      extractionTemplateVersion: normalized.extractionTemplateVersion,
      planVersion: normalized.planVersion,
      coveredSeq: normalized.coveredSeq,
      state: normalized.state,
      authorizationVersion: normalized.authorizationVersion
    })
  }
  return result
}

export function saveTeamDigest(
  store: AdeStore,
  input: SaveTeamDigestInput,
  options: { now?: string; governancePolicyVersion?: string } = {}
): SaveTeamDigestResult {
  return withTransaction(store, () => {
    const normalized = normalizeSaveInput(store, input)
    if (normalized.audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT &&
        normalized.scopes.some((scope) => scope !== 'project')) {
      fail('TEAM_DIGEST_AUDIENCE_TOO_WIDE', 'project 全项目受众不得包含仅任务或受限来源；请先拆分权限范围')
    }

    const logicalKey = computeTeamDigestLogicalKey({
      projectId: normalized.projectId,
      kind: normalized.kind,
      subjectMemberId: normalized.normalizedSubject,
      contextKey: normalized.contextKey,
      audienceRef: normalized.audienceRef,
      topic: normalized.topic
    })
    const inputHash = computeTeamDigestInputHash({
      sourceRefs: normalized.sourceRefs,
      policyVersion: normalized.policyVersion,
      governancePolicyVersion: options.governancePolicyVersion,
      extractionTemplateVersion: normalized.extractionTemplateVersion,
      planVersion: normalized.planVersion
    })

    const latest = store.db
      .prepare('SELECT * FROM team_memory_digests WHERE logical_key = ? ORDER BY revision DESC LIMIT 1')
      .get(logicalKey) as SqlRow | undefined
    const currentMax = latest ? Number(latest.revision) : 0

    if (normalized.expectedRevision !== undefined && normalized.expectedRevision !== currentMax) {
      fail('TEAM_DIGEST_REVISION_CONFLICT', `expectedRevision=${normalized.expectedRevision} 与当前 revision=${currentMax} 不一致`)
    }
    const forgotten = store.db
      .prepare("SELECT 1 FROM team_memory_digests WHERE logical_key = ? AND state = 'forgotten' LIMIT 1")
      .get(logicalKey)
    const tombstone = readTeamMemoryTombstones(store, normalized.projectId)[logicalKey]
    const hasTombstone = Boolean(forgotten || tombstone)
    if (latest && String(latest.input_hash) === inputHash) {
      const latestRecord = teamDigestRecordFromRow(latest)
      if (latestRecord.digest.state === 'forgotten') {
        if (!normalized.allowExplicitResave) {
          if (normalized.origin === 'user') {
            fail('TEAM_DIGEST_FORGOTTEN', '该逻辑键已忘记；禁止由重放或普通写入复活，需明确重新保存')
          }
          return { record: latestRecord, replayed: true }
        }
      } else {
        const samePayload = JSON.stringify(latestRecord.digest.payload) === JSON.stringify(normalized.payload)
        if (samePayload || normalized.expectedRevision === undefined) {
          return { record: latestRecord, replayed: true }
        }
      }
    }
    if (hasTombstone && !normalized.allowExplicitResave) {
      fail('TEAM_DIGEST_FORGOTTEN', '该逻辑键已忘记；禁止由重放或普通写入复活，需明确重新保存')
    }

    const rejectStale = input.rejectStale ?? (input.origin === 'model')
    if (rejectStale && !normalized.allowExplicitResave) {
      const currentRow = store.db
        .prepare("SELECT * FROM team_memory_digests WHERE logical_key = ? AND state = 'current' ORDER BY revision DESC LIMIT 1")
        .get(logicalKey) as SqlRow | undefined
      if (currentRow) {
        const currentPlan = currentRow.plan_version == null ? null : Number(currentRow.plan_version)
        if (currentPlan !== null && normalized.planVersion !== null && normalized.planVersion < currentPlan) {
          return { record: teamDigestRecordFromRow(currentRow), replayed: false, ignoredStale: true, staleReason: 'plan_version_older' }
        }
        const currentThrough = currentRow.covered_seq_through == null ? null : Number(currentRow.covered_seq_through)
        if (currentThrough !== null && normalized.coveredSeq !== null &&
            normalized.coveredSeq.through < currentThrough && currentPlan === normalized.planVersion) {
          return { record: teamDigestRecordFromRow(currentRow), replayed: false, ignoredStale: true, staleReason: 'covered_seq_older' }
        }
        const currentVersions = new Map<string, number>()
        for (const ref of teamDigestRecordFromRow(currentRow).digest.sourceRefs) {
          currentVersions.set(`${ref.kind}:${ref.id}`, ref.version)
        }
        const hasOlderSource = normalized.sourceRefs.some((ref) => {
          if (ref.kind !== 'message' && ref.kind !== 'artifact' && ref.kind !== 'decision' && ref.kind !== 'memory') return false
          const prior = currentVersions.get(`${ref.kind}:${ref.id}`)
          return prior !== undefined && ref.version < prior
        })
        if (hasOlderSource) {
          return { record: teamDigestRecordFromRow(currentRow), replayed: false, ignoredStale: true, staleReason: 'source_version_older' }
        }
      }
    }

    const now = options.now ?? nowIso()
    const revision = currentMax + 1
    const id = normalized.id ?? newId('tmd')
    const idExists = store.db.prepare('SELECT 1 FROM team_memory_digests WHERE id = ?').get(id)
    if (idExists) fail('TEAM_DIGEST_ID_CONFLICT', `摘要 id 已存在：${id}`)

    const supersededRows =
      normalized.state === 'current'
        ? (store.db
            .prepare("SELECT id, project_id, topic, payload_json, audience_ref, state, updated_at FROM team_memory_digests WHERE logical_key = ? AND state = 'current'")
            .all(logicalKey) as SqlRow[])
        : normalized.state === 'proposed'
          ? (store.db
              .prepare("SELECT id, project_id, topic, payload_json, audience_ref, state, updated_at FROM team_memory_digests WHERE logical_key = ? AND state = 'proposed'")
              .all(logicalKey) as SqlRow[])
          : []

    if (normalized.state === 'current') {
      store.db
        .prepare("UPDATE team_memory_digests SET state = 'superseded', updated_at = ? WHERE logical_key = ? AND state = 'current'")
        .run(now, logicalKey)
    } else if (normalized.state === 'proposed') {
      store.db
        .prepare("UPDATE team_memory_digests SET state = 'superseded', updated_at = ? WHERE logical_key = ? AND state = 'proposed'")
        .run(now, logicalKey)
    }

    store.db.prepare(`
      INSERT INTO team_memory_digests (
        id, project_id, kind, subject_member_id, context_key, audience_ref, audience_member_ids_json,
        topic, logical_key, source_refs_json, source_tokens_json, input_hash, policy_version,
        extraction_template_version, plan_version, covered_seq_from, covered_seq_through,
        origin, state, payload_json, revision, authorization_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      normalized.projectId,
      normalized.kind,
      normalized.normalizedSubject,
      normalized.contextKey,
      normalized.audienceRef,
      JSON.stringify(normalized.audienceMemberIds),
      normalized.topic,
      logicalKey,
      JSON.stringify(normalized.sourceRefs),
      JSON.stringify(normalized.tokens),
      inputHash,
      normalized.policyVersion,
      normalized.extractionTemplateVersion,
      normalized.planVersion,
      normalized.coveredSeq?.from ?? null,
      normalized.coveredSeq?.through ?? null,
      normalized.origin,
      normalized.state,
      JSON.stringify(normalized.payload),
      revision,
      normalized.authorizationVersion,
      now,
      now
    )
    const row = store.db.prepare('SELECT * FROM team_memory_digests WHERE id = ?').get(id) as SqlRow
    // 摘要与检索索引同事务写入（规格 §6.8）：新行进索引（只索引 current），被取代的旧行撤出
    for (const superseded of supersededRows) {
      syncContextIndexForDigestRow(store, { ...superseded, state: 'superseded', updated_at: now })
    }
    syncContextIndexForDigestRow(store, row)
    clearTeamMemoryCache(store, normalized.projectId)
    return { record: teamDigestRecordFromRow(row), replayed: false }
  })
}

export function transitionTeamDigestState(
  store: AdeStore,
  input: TransitionTeamDigestStateInput
): TeamDigestRecord {
  const result = withTransaction(store, () => {
    if (!TEAM_DIGEST_STATES.includes(input.state)) {
      fail('TEAM_DIGEST_INVALID_STATE', `未知状态：${String(input.state)}`)
    }
    const row = store.db
      .prepare('SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ?')
      .get(input.id, input.projectId) as SqlRow | undefined
    if (!row) fail('TEAM_DIGEST_NOT_FOUND', `摘要不存在：${input.id}`)
    if (Number(row.revision) !== input.expectedRevision) {
      fail('TEAM_DIGEST_REVISION_CONFLICT', `摘要 revision 已变化，无法更新状态`)
    }
    if (input.state === 'current' && String(row.origin) === 'model' && input.hostVerified !== true) {
      fail('TEAM_DIGEST_MODEL_CURRENT_FORBIDDEN', '模型来源摘要升级为 current 需要宿主核实')
    }
    const now = input.now ?? nowIso()
    if (input.state === 'forgotten') {
      applyForgetToLogicalKeys(store, input.projectId, [String(row.logical_key)], now)
      const next = store.db.prepare('SELECT * FROM team_memory_digests WHERE id = ?').get(input.id) as SqlRow
      return teamDigestRecordFromRow(next)
    }
    const supersededRows =
      input.state === 'current'
        ? (store.db
            .prepare("SELECT id, project_id, topic, payload_json, audience_ref, state, updated_at FROM team_memory_digests WHERE logical_key = ? AND state = 'current' AND id <> ?")
            .all(String(row.logical_key), input.id) as SqlRow[])
        : []
    if (input.state === 'current') {
      store.db
        .prepare("UPDATE team_memory_digests SET state = 'superseded', updated_at = ? WHERE logical_key = ? AND state = 'current' AND id <> ?")
        .run(now, String(row.logical_key), input.id)
    }
    store.db
      .prepare('UPDATE team_memory_digests SET state = ?, payload_json = ?, updated_at = ? WHERE id = ?')
      .run(input.state, String(row.payload_json), now, input.id)
    const next = store.db.prepare('SELECT * FROM team_memory_digests WHERE id = ?').get(input.id) as SqlRow
    // 状态变化与检索索引同事务写入（规格 §6.8）：离开 current 的行撤出索引
    for (const superseded of supersededRows) {
      syncContextIndexForDigestRow(store, { ...superseded, state: 'superseded', updated_at: now })
    }
    syncContextIndexForDigestRow(store, next)
    clearTeamMemoryCache(store, input.projectId)
    return teamDigestRecordFromRow(next)
  })
  if (input.state === 'forgotten') {
    try { rewriteRegisteredExportsAfterForget(store, input.projectId, input.now ?? nowIso()) } catch { /* 文件导出失败不阻断库内忘记 */ }
  }
  return result
}

type VisibilityResult =
  | { ok: true; record: TeamDigestRecord }
  | { ok: false; reason: TeamDigestWithholdReason }

function evaluateRowVisibility(store: AdeStore, row: SqlRow, viewer: TeamDigestViewer): VisibilityResult {
  if (String(row.state) === 'forgotten') return { ok: false, reason: 'source_missing' }
  const audienceRef = String(row.audience_ref)
  const record = teamDigestRecordFromRow(row)
  if (audienceRef !== TEAM_DIGEST_AUDIENCE_PROJECT &&
      !record.audienceMemberIds.includes(viewer.principalId)) {
    return { ok: false, reason: 'audience_forbidden' }
  }
  const tokens = parseJsonArray(row.source_tokens_json)
  const refs = record.digest.sourceRefs
  if (tokens.length !== refs.length || refs.length === 0) {
    return { ok: false, reason: 'source_missing' }
  }
  let ceilingScope: TeamSourceScope = 'project'
  for (let i = 0; i < refs.length; i += 1) {
    const inspected = inspectSource(store, String(row.project_id), refs[i]!, viewer)
    if (!inspected.ok) return { ok: false, reason: inspected.reason }
    if (String(tokens[i]) !== inspected.token) return { ok: false, reason: 'source_version_mismatch' }
    if (SCOPE_RANK[inspected.scope] > SCOPE_RANK[ceilingScope]) ceilingScope = inspected.scope
  }
  // 防御纵深：project 受众的摘要即使在库中被改为更宽，只要来源当前变受限就不对任何人下发。
  if (audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT && ceilingScope !== 'project') {
    return { ok: false, reason: 'source_forbidden' }
  }
  return { ok: true, record }
}

function normalizeViewer(viewer: TeamDigestViewer): TeamDigestViewer {
  if (!viewer || typeof viewer !== 'object') fail('TEAM_DIGEST_INVALID', 'viewer 必须提供')
  return {
    principalId: cleanString(viewer.principalId, 'viewer.principalId', 128),
    authorizationVersion: cleanString(viewer.authorizationVersion, 'viewer.authorizationVersion', 128),
    ...(viewer.grantedTaskIds !== undefined ? { grantedTaskIds: viewer.grantedTaskIds } : {}),
    ...(viewer.grantedRestrictedTaskIds !== undefined
      ? { grantedRestrictedTaskIds: viewer.grantedRestrictedTaskIds }
      : {})
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf-8').toString('base64url')
}

function decodeCursor(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0
  if (typeof cursor !== 'string') fail('TEAM_DIGEST_CURSOR_INVALID', '游标必须是字符串')
  const text = Buffer.from(cursor, 'base64url').toString('utf-8')
  if (!/^\d+$/.test(text) || encodeCursor(Number(text)) !== cursor) {
    fail('TEAM_DIGEST_CURSOR_INVALID', '无效分页游标')
  }
  return Number(text)
}

function pageSize(rawLimit: number | undefined, fallback: number): number {
  if (rawLimit === undefined) return fallback
  if (!Number.isInteger(rawLimit) || rawLimit < 1) fail('TEAM_DIGEST_INVALID', 'limit 必须是正整数')
  return Math.min(TEAM_DIGEST_LIMITS.maxPageSize, rawLimit)
}

export function listMemoryIndex(store: AdeStore, query: ListTeamDigestsQuery): TeamDigestPage {
  const projectId = cleanString(query?.projectId, 'projectId', 128)
  const viewer = normalizeViewer(query?.viewer)
  const asOf = query.now ?? nowIso()
  const limit = pageSize(query.limit, TEAM_DIGEST_LIMITS.defaultPageSize)
  const offset = decodeCursor(query.cursor)
  const base = {
    asOf,
    projectId,
    principalId: viewer.principalId,
    authorizationVersion: viewer.authorizationVersion
  }

  if (!isActiveMember(store, projectId, viewer.principalId)) {
    return { ...base, items: [], deniedReason: 'principal_not_active', withheld: [], hasMore: false }
  }
  if (query.expectedAuthorizationVersion !== undefined &&
      query.expectedAuthorizationVersion !== viewer.authorizationVersion) {
    return { ...base, items: [], deniedReason: 'authorization_version_mismatch', withheld: [], hasMore: false }
  }

  const states = query.states ?? ['current']
  for (const state of states) {
    if (!TEAM_DIGEST_STATES.includes(state)) fail('TEAM_DIGEST_INVALID_STATE', `未知状态：${String(state)}`)
  }
  if (query.kind !== undefined && !TEAM_DIGEST_KINDS.includes(query.kind)) {
    fail('TEAM_DIGEST_INVALID', `未知 kind：${String(query.kind)}`)
  }
  if (query.planVersion !== undefined &&
      (!Number.isInteger(query.planVersion) || query.planVersion < 1)) {
    fail('TEAM_DIGEST_INVALID', 'planVersion 必须是正整数')
  }

  const clauses = ['project_id = ?', "state <> 'forgotten'"]
  const params: Array<string | number> = [projectId]
  if (states.length === 0) clauses.push('1 = 0')
  else {
    clauses.push(`state IN (${states.map(() => '?').join(', ')})`)
    params.push(...states)
  }
  if (query.kind !== undefined) { clauses.push('kind = ?'); params.push(query.kind) }
  if (query.subjectMemberId !== undefined) {
    clauses.push('subject_member_id = ?')
    params.push(normalizeTeamDigestSubject(query.subjectMemberId))
  }
  if (query.contextKey !== undefined) {
    clauses.push('context_key = ?')
    params.push(cleanString(query.contextKey, 'contextKey'))
  }
  if (query.audienceRef !== undefined) {
    clauses.push('audience_ref = ?')
    params.push(cleanString(query.audienceRef, 'audienceRef'))
  }
  if (query.topic !== undefined) {
    clauses.push('topic = ?')
    params.push(cleanString(query.topic, 'topic'))
  }
  if (query.planVersion !== undefined) { clauses.push('plan_version = ?'); params.push(query.planVersion) }

  const rows = store.db
    .prepare(`SELECT * FROM team_memory_digests WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, revision DESC, id ASC`)
    .all(...params) as SqlRow[]

  const visible: TeamDigestRecord[] = []
  const withheld: Array<{ id: string; reason: TeamDigestWithholdReason }> = []
  for (const row of rows) {
    const result = evaluateRowVisibility(store, row, viewer)
    if (result.ok) visible.push(result.record)
    else if (withheld.length < TEAM_DIGEST_LIMITS.maxPageSize) withheld.push({ id: String(row.id), reason: result.reason })
  }

  const items = visible.slice(offset, offset + limit)
  const hasMore = offset + limit < visible.length
  return {
    ...base,
    items,
    withheld,
    ...(hasMore ? { nextCursor: encodeCursor(offset + limit) } : {}),
    hasMore
  }
}

export function getMemberWorkDigest(
  store: AdeStore,
  input: Omit<ListTeamDigestsQuery, 'kind' | 'subjectMemberId'> & { subjectMemberId: string }
): TeamDigestPage {
  const subjectMemberId = cleanString(input.subjectMemberId, 'subjectMemberId', 128)
  return listMemoryIndex(store, { ...input, kind: 'member_work', subjectMemberId })
}

export function getTeamDigest(store: AdeStore, query: GetTeamDigestQuery): GetTeamDigestResult {
  const projectId = cleanString(query?.projectId, 'projectId', 128)
  const id = cleanString(query?.id, 'id', 128)
  const viewer = normalizeViewer(query?.viewer)
  const asOf = query.now ?? nowIso()
  if (!isActiveMember(store, projectId, viewer.principalId)) {
    return { asOf, item: null, withheldReason: 'principal_not_active' }
  }
  if (query.expectedAuthorizationVersion !== undefined &&
      query.expectedAuthorizationVersion !== viewer.authorizationVersion) {
    return { asOf, item: null, withheldReason: 'authorization_version_mismatch' }
  }
  const row = store.db
    .prepare("SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ? AND state <> 'forgotten'")
    .get(id, projectId) as SqlRow | undefined
  if (!row) return { asOf, item: null, withheldReason: null }
  const result = evaluateRowVisibility(store, row, viewer)
  return result.ok
    ? { asOf, item: result.record, withheldReason: null }
    : { asOf, item: null, withheldReason: result.reason }
}

/**
 * 按需团队简报：仅从当前请求人有权看到的 current 摘要即时聚合。
 * 返回带请求人/授权版本/计划版本/来源版本的 cacheKey，由调用方自行按键隔离；绝不写共享 TEAM_SUMMARY.md。
 */
export function getTeamBrief(store: AdeStore, query: TeamBriefQuery): TeamBriefResult {
  const viewer = normalizeViewer(query?.viewer)
  const page = listMemoryIndex(store, {
    projectId: query.projectId,
    viewer,
    ...(query.contextKey !== undefined ? { contextKey: query.contextKey } : {}),
    ...(query.planVersion !== undefined ? { planVersion: query.planVersion } : {}),
    states: ['current'],
    limit: query.limit ?? TEAM_DIGEST_LIMITS.maxPageSize,
    ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    ...(query.now !== undefined ? { now: query.now } : {})
  })
  const items = page.items.filter((record) =>
    record.digest.kind !== 'memory_candidate' || isLearningDigestCurrentForRecall(store, page.projectId, record)
  )
  const sourceVersions = items
    .flatMap((item) => item.digest.sourceRefs.map((ref) => `${ref.kind}:${ref.id}:${ref.version}`))
    .sort()
  const cacheKey = sha256Hex(canonicalJson({
    projectId: page.projectId,
    principalId: viewer.principalId,
    authorizationVersion: viewer.authorizationVersion,
    planVersion: query.planVersion ?? null,
    contextKey: query.contextKey ?? null,
    sourceVersions,
    learningCandidates: items.filter((item) => item.digest.kind === 'memory_candidate')
      .map(({ digest }) => [digest.id, digest.revision, digest.inputHash])
  }))
  const reasons = new Set<TeamDigestWithholdReason>()
  if (page.deniedReason) reasons.add(page.deniedReason)
  for (const item of page.withheld) reasons.add(item.reason)
  const activeViewerAllowed = !page.deniedReason
  return {
    cacheKey,
    asOf: page.asOf,
    projectId: page.projectId,
    principalId: viewer.principalId,
    authorizationVersion: viewer.authorizationVersion,
    items,
    missingReasons: [...reasons],
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    hasMore: page.hasMore,
    members: activeViewerAllowed ? buildBriefMembers(store, page.projectId, viewer, query.now ?? page.asOf) : [],
    unanswered: activeViewerAllowed ? buildBriefUnanswered(store, page.projectId, viewer) : [],
    parentTaskResults: activeViewerAllowed ? buildBriefParentTaskResults(store, page.projectId, viewer) : []
  }
}

// ==================== E7-04～E7-09：合并、冲突、墓碑、缓存、导出与用户操作 ====================

const TOMBSTONE_KEY_PREFIX = 'team_memory_tombstones:'
const TOPIC_META_KEY_PREFIX = 'team_memory_topic_meta:'
const EXPORT_REGISTRY_KEY_PREFIX = 'team_memory_exports:'

export interface TeamMemoryTombstone {
  logicalKey: string
  revisionAtForget: number
  inputHash: string
  topicHash: string
  revokedAt: string
}

const briefCacheByStore = new WeakMap<AdeStore, Map<string, { projectId: string; result: TeamBriefResult }>>()

function hasDbTable(store: AdeStore, tableName: string): boolean {
  return Boolean(
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  )
}

function emptyPayloadJson(): string {
  return JSON.stringify(EMPTY_PAYLOAD)
}

function storeBriefCache(store: AdeStore): Map<string, { projectId: string; result: TeamBriefResult }> {
  let map = briefCacheByStore.get(store)
  if (!map) {
    map = new Map()
    briefCacheByStore.set(store, map)
  }
  return map
}

export function clearTeamMemoryCache(store: AdeStore, projectId?: string): void {
  const map = briefCacheByStore.get(store)
  if (!map) return
  if (!projectId) {
    map.clear()
    return
  }
  for (const [key, entry] of map) {
    if (entry.projectId === projectId) map.delete(key)
  }
}

export function getCachedTeamBrief(store: AdeStore, query: TeamBriefQuery): TeamBriefResult & { fromCache: boolean } {
  const brief = getTeamBrief(store, query)
  const map = storeBriefCache(store)
  const existing = map.get(brief.cacheKey)
  if (existing) return { ...existing.result, fromCache: true }
  map.set(brief.cacheKey, { projectId: brief.projectId, result: brief })
  return { ...brief, fromCache: false }
}

export function readTeamMemoryTombstones(store: AdeStore, projectId: string): Record<string, TeamMemoryTombstone> {
  const raw = readTeamMemoryAppJson(store, `${TOMBSTONE_KEY_PREFIX}${projectId}`)
  const out: Record<string, TeamMemoryTombstone> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const item = value as Record<string, unknown>
    if (typeof item.logicalKey !== 'string') continue
    out[key] = {
      logicalKey: item.logicalKey,
      revisionAtForget: Math.max(0, Number(item.revisionAtForget) || 0),
      inputHash: typeof item.inputHash === 'string' ? item.inputHash : '',
      topicHash: typeof item.topicHash === 'string' ? item.topicHash : '',
      revokedAt: typeof item.revokedAt === 'string' ? item.revokedAt : ''
    }
  }
  return out
}

function writeTeamMemoryTombstones(
  store: AdeStore,
  projectId: string,
  tombstones: Record<string, TeamMemoryTombstone>,
  now: string
): void {
  writeTeamMemoryAppJson(store, `${TOMBSTONE_KEY_PREFIX}${projectId}`, tombstones, now)
}

function readTopicMetaMap(store: AdeStore, projectId: string): Record<string, TeamMemoryTopicMeta> {
  const raw = readTeamMemoryAppJson(store, `${TOPIC_META_KEY_PREFIX}${projectId}`)
  const out: Record<string, TeamMemoryTopicMeta> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const item = value as Partial<TeamMemoryTopicMeta>
    out[key] = {
      suggestionSources: Array.isArray(item.suggestionSources) ? item.suggestionSources : [],
      conflicts: Array.isArray(item.conflicts) ? item.conflicts : [],
      formalSlots: Array.isArray(item.formalSlots) ? item.formalSlots : []
    }
  }
  return out
}

function writeTopicMetaMap(store: AdeStore, projectId: string, map: Record<string, TeamMemoryTopicMeta>, now: string): void {
  writeTeamMemoryAppJson(store, `${TOPIC_META_KEY_PREFIX}${projectId}`, map, now)
}

export function getTeamMemoryTopicMeta(
  store: AdeStore,
  projectId: string,
  logicalKeyOrQuery: string | { contextKey: string; audienceRef: string; topic: string; kind?: TeamDigestKind; subjectMemberId?: string | null }
): TeamMemoryTopicMeta | null {
  const logicalKey = typeof logicalKeyOrQuery === 'string'
    ? logicalKeyOrQuery
    : computeTeamDigestLogicalKey({
        projectId: projectId,
        kind: logicalKeyOrQuery.kind ?? 'memory_candidate',
        subjectMemberId: logicalKeyOrQuery.subjectMemberId ?? null,
        contextKey: logicalKeyOrQuery.contextKey,
        audienceRef: logicalKeyOrQuery.audienceRef,
        topic: logicalKeyOrQuery.topic
      })
  return readTopicMetaMap(store, projectId)[logicalKey] ?? null
}

function applyForgetToLogicalKeys(
  store: AdeStore,
  projectId: string,
  logicalKeys: readonly string[],
  now: string
): string[] {
  const uniqueKeys = [...new Set(logicalKeys)]
  const tombstones = readTeamMemoryTombstones(store, projectId)
  const topicMeta = readTopicMetaMap(store, projectId)
  const emptyJson = emptyPayloadJson()
  for (const logicalKey of uniqueKeys) {
    const rows = store.db
      .prepare('SELECT id, input_hash, topic, revision FROM team_memory_digests WHERE logical_key = ?')
      .all(logicalKey) as SqlRow[]
    if (rows.length === 0) continue
    let maxRevision = 0
    let latestInputHash = ''
    let topic = ''
    const ids: string[] = []
    for (const row of rows) {
      const rev = Number(row.revision)
      if (rev >= maxRevision) {
        maxRevision = rev
        latestInputHash = String(row.input_hash)
        topic = String(row.topic)
      }
      ids.push(String(row.id))
    }
    store.db
      .prepare("UPDATE team_memory_digests SET state = 'forgotten', payload_json = ?, updated_at = ? WHERE logical_key = ?")
      .run(emptyJson, now, logicalKey)
    for (const id of ids) {
      store.db
        .prepare('UPDATE team_contexts SET summary_ref = NULL, updated_at = ? WHERE project_id = ? AND summary_ref = ?')
        .run(now, projectId, id)
      // 忘记与索引同事务（规格 §6.8）：离开 current 的摘要行撤出检索索引
      syncContextIndexForDigestById(store, projectId, id)
    }
    const prev = tombstones[logicalKey]
    tombstones[logicalKey] = {
      logicalKey,
      revisionAtForget: Math.max(prev?.revisionAtForget ?? 0, maxRevision),
      inputHash: latestInputHash,
      topicHash: sha256Hex(topic),
      revokedAt: now
    }
    delete topicMeta[logicalKey]
  }
  writeTeamMemoryTombstones(store, projectId, tombstones, now)
  writeTopicMetaMap(store, projectId, topicMeta, now)
  clearTeamMemoryCache(store, projectId)
  return uniqueKeys
}

function externalMemoryNotice(store: AdeStore, projectId: string): ExternalMemoryErasureNotice {
  const rows = store.db
    .prepare('SELECT id, member_id, runtime_id FROM agent_sessions WHERE project_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(projectId) as SqlRow[]
  return {
    verified: false,
    canGuaranteeErasure: false,
    note: EXTERNAL_MEMORY_UNVERIFIED_NOTE,
    externalSessions: rows.map((row) => ({
      sessionId: String(row.id),
      memberId: row.member_id == null ? null : String(row.member_id),
      runtimeId: String(row.runtime_id)
    }))
  }
}

export function exportTeamMemoryIndex(
  store: AdeStore,
  options: ExportTeamMemoryIndexOptions
): TeamMemoryIndexExport {
  const viewer = normalizeViewer(options.viewer)
  const items: TeamDigestRecord[] = []
  let cursor: string | null = null
  let guard = 0
  do {
    const page = listMemoryIndex(store, {
      projectId: options.projectId,
      viewer,
      states: ['current', 'proposed', 'stale', 'superseded'],
      limit: TEAM_DIGEST_LIMITS.maxPageSize,
      ...(cursor ? { cursor } : {}),
      ...(options.now !== undefined ? { now: options.now } : {})
    })
    if (page.deniedReason) break
    items.push(...page.items)
    cursor = page.nextCursor ?? null
    guard += 1
  } while (cursor && guard < 50)

  const result: TeamMemoryIndexExport = {
    asOf: options.now ?? nowIso(),
    projectId: options.projectId,
    principalId: viewer.principalId,
    entries: items.map((record) => ({
      id: record.digest.id,
      kind: record.digest.kind,
      contextKey: record.digest.contextKey,
      topic: record.topic,
      subjectMemberId: record.digest.subjectMemberId ?? null,
      state: record.digest.state,
      revision: record.digest.revision,
      updatedAt: record.digest.updatedAt,
      sourceRefs: record.digest.sourceRefs.map((r) => ({ ...r })),
      ...(options.includePayload === true ? { payload: record.digest.payload } : {})
    })),
    externalMemoryNote: EXTERNAL_MEMORY_UNVERIFIED_NOTE,
    ...(options.filePath ? { filePath: options.filePath } : {})
  }

  if (options.filePath) {
    const content = JSON.stringify(result, null, 2)
    writeFileSync(options.filePath, content, 'utf-8')
    const regKey = `${EXPORT_REGISTRY_KEY_PREFIX}${options.projectId}`
    const registry = readTeamMemoryAppJson(store, regKey)
    const existingList = Array.isArray(registry.__files) ? (registry.__files as unknown[]) : []
    const kept = existingList.filter((item) => {
      const r = item as { filePath?: string } | null
      return r?.filePath !== options.filePath
    })
    kept.push({ filePath: options.filePath, viewer, sha256: sha256Hex(content), updatedAt: result.asOf })
    writeTeamMemoryAppJson(store, regKey, { __files: kept }, result.asOf)
  }
  return result
}

function rewriteRegisteredExportsAfterForget(store: AdeStore, projectId: string, now: string): string[] {
  const regKey = `${EXPORT_REGISTRY_KEY_PREFIX}${projectId}`
  const registry = readTeamMemoryAppJson(store, regKey)
  if (!Array.isArray(registry.__files)) return []
  const nextFiles: unknown[] = []
  const rewritten: string[] = []
  for (const entry of registry.__files as Array<Record<string, unknown>>) {
    if (!entry || typeof entry.filePath !== 'string' || !entry.viewer) continue
    const filePath = entry.filePath
    const viewer = entry.viewer as TeamDigestViewer
    try {
      if (existsSync(filePath)) {
        const current = readFileSync(filePath, 'utf-8')
        if (sha256Hex(current) === String(entry.sha256)) {
          const clean = exportTeamMemoryIndex(store, {
            projectId,
            viewer: {
              principalId: viewer.principalId,
              authorizationVersion: viewer.authorizationVersion,
              ...(viewer.grantedTaskIds !== undefined ? { grantedTaskIds: viewer.grantedTaskIds } : {}),
              ...(viewer.grantedRestrictedTaskIds !== undefined ? { grantedRestrictedTaskIds: viewer.grantedRestrictedTaskIds } : {})
            },
            includePayload: false,
            now
          })
          const cleanContent = JSON.stringify(clean, null, 2)
          writeFileSync(filePath, cleanContent, 'utf-8')
          entry.sha256 = sha256Hex(cleanContent)
          entry.updatedAt = now
          rewritten.push(filePath)
        }
      }
    } catch {
      // 导出重写失败不影响库内忘记与墓碑
    }
    nextFiles.push(entry)
  }
  writeTeamMemoryAppJson(store, regKey, { __files: nextFiles }, now)
  return rewritten
}

export function revokeTeamMemoryAccess(store: AdeStore, projectId: string): void {
  clearTeamMemoryCache(store, projectId)
}

export function inspectTeamSourceRefs(
  store: AdeStore,
  projectId: string,
  refs: readonly TeamSourceRef[]
): { ok: boolean; tokens: string[]; scopes: TeamSourceScope[]; reason?: TeamDigestWithholdReason } {
  const tokens: string[] = []
  const scopes: TeamSourceScope[] = []
  for (const ref of refs) {
    const inspected = inspectSource(store, projectId, ref)
    if (!inspected.ok) return { ok: false, tokens: [], scopes: [], reason: inspected.reason }
    tokens.push(inspected.token)
    scopes.push(inspected.scope)
  }
  return { ok: true, tokens, scopes }
}

export function forgetTeamMemory(store: AdeStore, input: ForgetTeamMemoryInput): ForgetTeamMemoryResult {
  const now = input.now ?? nowIso()
  if (!isActiveMember(store, input.projectId, input.actorMemberId)) {
    fail('TEAM_MEMORY_FORBIDDEN', '请求人不是项目当前活跃成员，不能忘记该记录')
  }
  const viewer: TeamDigestViewer = {
    principalId: input.actorMemberId,
    authorizationVersion: input.authorizationVersion ?? 'user-forget'
  }
  const logicalKeys = new Set<string>(input.logicalKeys ?? [])

  const forgottenIds: string[] = []
  let tombstonesWritten = 0
  let exportsRewritten: string[] = []
  withTransaction(store, () => {
    for (const id of input.digestIds ?? []) {
      const row = store.db
        .prepare('SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ?')
        .get(id, input.projectId) as SqlRow | undefined
      if (!row) fail('TEAM_DIGEST_NOT_FOUND', `摘要不存在：${id}`)
      const vis = evaluateRowVisibility(store, row, viewer)
      if (!vis.ok) fail('TEAM_MEMORY_FORBIDDEN', `无权管理该摘要（${vis.reason}）`)
      logicalKeys.add(String(row.logical_key))
    }
    for (const lk of logicalKeys) {
      const rows = store.db
        .prepare('SELECT * FROM team_memory_digests WHERE logical_key = ?')
        .all(lk) as SqlRow[]
      const anyVisible = rows.some((row) => evaluateRowVisibility(store, row, viewer).ok)
      if (rows.length > 0 && !anyVisible) {
        fail('TEAM_MEMORY_FORBIDDEN', '无权管理该逻辑键下的摘要')
      }
      if (rows.length > 0) forgottenIds.push(...rows.map((r) => String(r.id)))
    }
    const beforeTombstones = Object.keys(readTeamMemoryTombstones(store, input.projectId)).length
    const keys = applyForgetToLogicalKeys(store, input.projectId, [...logicalKeys], now)
    const afterTombstones = Object.keys(readTeamMemoryTombstones(store, input.projectId)).length
    tombstonesWritten = Math.max(keys.length, afterTombstones - beforeTombstones)
  })
  try {
    exportsRewritten = rewriteRegisteredExportsAfterForget(store, input.projectId, now)
  } catch {
    exportsRewritten = []
  }
  return {
    forgottenIds: [...new Set(forgottenIds)],
    logicalKeys: [...logicalKeys],
    tombstonesWritten,
    cachesCleared: true,
    exportsRewritten,
    businessEvidencePreserved: true as const,
    externalMemory: externalMemoryNotice(store, input.projectId)
  }
}

export function saveUserTeamMemory(
  store: AdeStore,
  input: SaveUserTeamMemoryInput
): SaveTeamDigestResult {
  if (!isActiveMember(store, input.projectId, input.actorMemberId)) {
    fail('TEAM_MEMORY_FORBIDDEN', '请求人不是项目当前活跃成员')
  }
  const audienceMemberIds = input.audienceMemberIds
  const audienceRef = input.audienceRef ?? TEAM_DIGEST_AUDIENCE_PROJECT
  const saved = saveTeamDigest(store, {
    projectId: input.projectId,
    kind: input.kind ?? 'memory_candidate',
    subjectMemberId: input.subjectMemberId ?? null,
    contextKey: input.contextKey ?? 'default',
    audienceRef,
    ...(audienceMemberIds !== undefined ? { audienceMemberIds } : {}),
    topic: input.topic,
    sourceRefs: input.sourceRefs,
    payload: input.payload,
    origin: 'user',
    state: 'current',
    policyVersion: 'user-explicit-memory-v1',
    authorizationVersion: input.authorizationVersion,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    allowExplicitResave: input.explicitResave === true,
    rejectStale: false
  }, { now: input.now ?? nowIso() })

  const metaMap = readTopicMetaMap(store, input.projectId)
  const lk = computeTeamDigestLogicalKey({
    projectId: saved.record.digest.projectId,
    kind: saved.record.digest.kind,
    subjectMemberId: saved.record.digest.subjectMemberId ?? null,
    contextKey: saved.record.digest.contextKey,
    audienceRef: saved.record.digest.audienceRef,
    topic: saved.record.topic
  })
  metaMap[lk] = {
    suggestionSources: saved.record.digest.payload.suggestions.map(() => ({
      sourceRefs: saved.record.digest.sourceRefs.map((r) => ({ ...r })),
      origin: 'user'
    })),
    conflicts: [],
    formalSlots: []
  }
  writeTeamMemoryAppJson(store, `${TOPIC_META_KEY_PREFIX}${input.projectId}`, metaMap, input.now ?? nowIso())
  return saved
}

export function correctTeamMemory(
  store: AdeStore,
  input: SaveUserTeamMemoryInput & { expectedRevision: number }
): SaveTeamDigestResult {
  return saveUserTeamMemory(store, { ...input, explicitResave: false })
}

export function mergeTeamTopicMemory(store: AdeStore, input: MergeTeamTopicInput): MergeTeamTopicResult {
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    fail('TEAM_DIGEST_INVALID', 'candidates 不能为空')
  }
  const allRefs: TeamSourceRef[] = []
  const allRefIndex = new Map<string, number>()
  const pushGlobalRef = (ref: TeamSourceRef): number => {
    const key = `${ref.kind}:${ref.id}:${ref.version}`
    const existing = allRefIndex.get(key)
    if (existing !== undefined) return existing
    const idx = allRefs.length
    allRefs.push({ kind: ref.kind, id: ref.id, version: ref.version })
    allRefIndex.set(key, idx)
    return idx
  }
  const remapRefs = (refs: number[], candidate: { sourceRefs: TeamSourceRef[] }): number[] => {
    const out: number[] = []
    for (const localIdx of refs) {
      const ref = candidate.sourceRefs[localIdx]
      if (!ref) fail('TEAM_DIGEST_INVALID_REF', `候选来源下标越界：${localIdx}`)
      const g = pushGlobalRef(ref)
      if (!out.includes(g)) out.push(g)
    }
    return out
  }

  const isFormal = (c: MergeTeamTopicInput['candidates'][number]): boolean =>
    (c.trust === 'formal' || c.trust === 'confirmed') && c.origin !== 'model'

  const formalBySlot = new Map<string, MergeTeamTopicInput['candidates']>()
  const inferenceBySlot = new Map<string, MergeTeamTopicInput['candidates']>()
  const suggestions: string[] = []
  const provByText = new Map<string, TeamMemoryTopicMeta['suggestionSources'][number]>()
  const conflicts: MergeTeamTopicResult['conflicts'] = []
  const openQuestions: string[] = []
  const nextActions: string[] = []

  const addSuggestion = (
    text: string,
    candidate: MergeTeamTopicInput['candidates'][number]
  ): void => {
    const trimmed = text.trim()
    if (!trimmed) return
    const existing = provByText.get(trimmed)
    if (!existing) {
      suggestions.push(trimmed)
      provByText.set(trimmed, {
        sourceRefs: candidate.sourceRefs.map((r) => ({ ...r })),
        origin: candidate.origin,
        ...(candidate.authorMemberId ? { authorMemberId: candidate.authorMemberId } : {})
      })
      return
    }
    for (const r of candidate.sourceRefs) {
      if (!existing.sourceRefs.some((p) => p.kind === r.kind && p.id === r.id && p.version === r.version)) {
        existing.sourceRefs.push({ ...r })
      }
    }
  }

  for (const candidate of input.candidates) {
    for (const ref of candidate.sourceRefs) pushGlobalRef(ref)
    for (const n of candidate.payload.nextActions) {
      if (!nextActions.includes(n)) nextActions.push(n)
    }
    if (isFormal(candidate)) {
      const slot = candidate.slot ?? 'default'
      const list = formalBySlot.get(slot) ?? []
      list.push(candidate)
      formalBySlot.set(slot, list)
    } else if (candidate.trust === 'inference') {
      const slot = candidate.slot ?? '__inference__'
      const list = inferenceBySlot.get(slot) ?? []
      list.push(candidate)
      inferenceBySlot.set(slot, list)
      for (const s of candidate.payload.suggestions) addSuggestion(s, candidate)
    } else {
      for (const s of candidate.payload.suggestions) addSuggestion(s, candidate)
    }
  }

  const mergedFacts: Array<{ text: string; refs: number[] }> = []
  const formalSlots: string[] = []
  const formalFactTextBySlot = new Map<string, string>()
  for (const [slot, group] of formalBySlot) {
    const maxPlan = Math.max(...group.map((c) => c.planVersion ?? 0))
    const atMax = group.filter((c) => (c.planVersion ?? 0) === maxPlan)
    const byText = new Map<string, { refs: number[]; firstIndex: number }>()
    atMax.forEach((candidate, idx) => {
      for (const fact of candidate.payload.facts) {
        const entry = byText.get(fact.text)
        const refs = remapRefs(fact.refs, candidate)
        if (entry) {
          for (const r of refs) if (!entry.refs.includes(r)) entry.refs.push(r)
        } else {
          byText.set(fact.text, { refs, firstIndex: idx })
        }
      }
    })
    if (byText.size > 1) {
      conflicts.push({ kind: 'formal_conflict', slot, detail: `同一正式约束槽位 ${slot} 在当前版本存在多个不同表述，留待确认` })
      openQuestions.push(`约束 ${slot} 存在冲突表述，待正式确认`)
      continue
    }
    for (const [text, info] of byText) {
      mergedFacts.push({ text, refs: info.refs })
      formalSlots.push(slot)
      formalFactTextBySlot.set(slot, text)
    }
    for (const candidate of group) {
      if ((candidate.planVersion ?? 0) < maxPlan) {
        conflicts.push({ kind: 'late_version_ignored', slot, detail: `旧版本 planVersion=${candidate.planVersion ?? 0} 未覆盖生效版本 ${maxPlan}` })
      }
    }
  }

  // 推断与正式约束比较：冲突时推断不覆盖约束，保留来源并留待确认
  for (const [slot, group] of inferenceBySlot) {
    for (const candidate of group) {
      const differing = candidate.payload.facts.filter((f) => {
        const formalText = formalFactTextBySlot.get(slot)
        return formalText !== undefined && formalText !== f.text
      })
      const hasConflict = candidate.stance === 'against' || differing.length > 0 ||
        (slot !== '__inference__' && inferenceBySlot.get(slot)!.some((other) =>
          other !== candidate && other.payload.facts.some((f) => candidate.payload.facts.every((cf) => cf.text !== f.text))
        ))
      if (hasConflict) {
        for (const f of candidate.payload.facts) addSuggestion(f.text, candidate)
        conflicts.push({
          kind: formalFactTextBySlot.has(slot) ? 'suggestion_vs_formal' : 'suggestion_conflict',
          slot,
          detail: `槽位 ${slot} 的推断/建议与已有约束或相反建议并存，未替代正式约束`
        })
        if (!openQuestions.includes(`槽位 ${slot} 存在不同建议，待确认`)) {
          openQuestions.push(`槽位 ${slot} 存在不同建议，待确认`)
        }
      } else {
        for (const f of candidate.payload.facts) {
          const refs = remapRefs(f.refs, candidate)
          if (!mergedFacts.some((m) => m.text === f.text)) mergedFacts.push({ text: f.text, refs })
        }
      }
    }
  }

  // 同槽位相反建议保留全部来源与文本，但绝不转为事实/决定
  const sugBySlot = new Map<string, Set<string>>()
  input.candidates.filter((c) => c.trust === 'suggestion' || c.origin === 'model').forEach((candidate) => {
    const slot = candidate.slot ?? '__suggestion__'
    for (const s of candidate.payload.suggestions) {
      const set = sugBySlot.get(slot) ?? new Set<string>()
      set.add(s)
      sugBySlot.set(slot, set)
      addSuggestion(s, candidate)
    }
  })
  for (const [slot, texts] of sugBySlot) {
    if (texts.size > 1) {
      conflicts.push({
        kind: 'suggestion_conflict',
        slot,
        detail: `建议槽位 ${slot} 有 ${texts.size} 条不同建议，已并列保留来源且均未转为决定`
      })
    }
  }

  // 建议与正式约束同槽位但建议文本不同，也记录 suggestion_vs_formal
  for (const candidate of input.candidates) {
    if (isFormal(candidate)) continue
    const slot = candidate.slot
    if (!slot || !formalFactTextBySlot.has(slot)) continue
    if (candidate.stance === 'against') {
      conflicts.push({
        kind: 'suggestion_vs_formal',
        slot,
        detail: `建议与已确认约束槽位 ${slot} 相反，正式约束保持生效`
      })
      if (!openQuestions.includes(`约束 ${slot} 的相反建议待确认`)) {
        openQuestions.push(`约束 ${slot} 的相反建议待确认`)
      }
    }
  }

  const hasHostOrUser = input.candidates.some((c) => isFormal(c) || c.origin === 'user' || c.origin === 'host')
  const origin: TeamDigestOrigin = input.candidates.some((c) => isFormal(c) && c.origin === 'user')
    ? 'user'
    : hasHostOrUser ? 'host' : 'model'
  const maxCandidatePlan = Math.max(0, ...input.candidates.map((c) => c.planVersion ?? 0))

  const mergedSave: SaveTeamDigestInput = {
    projectId: input.projectId,
    kind: input.kind,
    subjectMemberId: input.subjectMemberId ?? null,
    contextKey: input.contextKey,
    audienceRef: input.audienceRef,
    ...(input.audienceMemberIds !== undefined ? { audienceMemberIds: input.audienceMemberIds } : {}),
    topic: input.topic,
    sourceRefs: allRefs,
    payload: {
      facts: mergedFacts.slice(0, TEAM_DIGEST_LIMITS.maxFacts),
      suggestions: suggestions.slice(0, TEAM_DIGEST_LIMITS.maxListItems),
      openQuestions: openQuestions.slice(0, TEAM_DIGEST_LIMITS.maxListItems),
      nextActions: nextActions.slice(0, TEAM_DIGEST_LIMITS.maxListItems),
      why: `同主题合并：${formalSlots.length} 项正式约束、${suggestions.length} 条未决建议，未以最后一句覆盖正式约束`
    },
    origin,
    state: origin === 'model' ? 'proposed' : 'current',
    policyVersion: input.policyVersion ?? TEAM_WORK_MERGE_POLICY_VERSION,
    extractionTemplateVersion: input.extractionTemplateVersion ?? TEAM_DIGEST_DEFAULT_EXTRACTION_TEMPLATE,
    planVersion: maxCandidatePlan > 0 ? maxCandidatePlan : null,
    authorizationVersion: input.authorizationVersion,
    rejectStale: origin === 'model'
  }

  const parts = splitTeamDigestByPermissionScope(store, mergedSave)
  const records: TeamDigestRecord[] = []
  let anyReplayed = true
  let ignoredStale = false
  for (const part of parts) {
    const saved = saveTeamDigest(store, part, { now: input.now ?? nowIso() })
    records.push(saved.record)
    if (!saved.replayed) anyReplayed = false
    if (saved.ignoredStale) ignoredStale = true
    const lk = computeTeamDigestLogicalKey({
      projectId: saved.record.digest.projectId,
      kind: saved.record.digest.kind,
      subjectMemberId: saved.record.digest.subjectMemberId ?? null,
      contextKey: saved.record.digest.contextKey,
      audienceRef: saved.record.digest.audienceRef,
      topic: saved.record.topic
    })
    const metaMap = readTopicMetaMap(store, input.projectId)
    const matchedSources = saved.record.digest.payload.suggestions.map((s) => {
      const found = provByText.get(s)
      return found ?? {
        sourceRefs: saved.record.digest.sourceRefs.map((r) => ({ ...r })),
        origin: saved.record.digest.origin
      }
    })
    metaMap[lk] = { suggestionSources: matchedSources, conflicts, formalSlots }
    writeTopicMetaMap(store, input.projectId, metaMap, input.now ?? nowIso())
  }
  const primary = records[0]!
  return { record: primary, records, conflicts, replayed: anyReplayed, ignoredStale }
}

const TEAM_WORK_MERGE_POLICY_VERSION = 'e7-topic-merge-v1'

export function markTeamDigestsStale(
  store: AdeStore,
  input: { projectId: string; planVersion?: number; contextKey?: string; now?: string }
): string[] {
  const now = input.now ?? nowIso()
  const rows = store.db
    .prepare("SELECT * FROM team_memory_digests WHERE project_id = ? AND state IN ('current', 'proposed')")
    .all(input.projectId) as SqlRow[]
  const staleIds: string[] = []
  for (const row of rows) {
    if (input.contextKey !== undefined && String(row.context_key) !== input.contextKey) continue
    const rowPlan = row.plan_version == null ? null : Number(row.plan_version)
    const planStale = input.planVersion !== undefined && rowPlan !== null && rowPlan < input.planVersion
    let sourceStale = false
    if (!planStale) {
      const record = teamDigestRecordFromRow(row)
      const tokens = parseJsonArray(row.source_tokens_json)
      for (let i = 0; i < record.digest.sourceRefs.length; i += 1) {
        const inspected = inspectSource(store, input.projectId, record.digest.sourceRefs[i]!)
        if (!inspected.ok || tokens[i] !== inspected.token) {
          sourceStale = true
          break
        }
      }
    }
    if (planStale || sourceStale) {
      const nextState = input.planVersion !== undefined && planStale && String(row.state) === 'current' ? 'superseded' : 'stale'
      // 状态更新与索引撤出在同一个保存点里（规格 §6.8）：这个函数本身没有外层事务
      withTransaction(store, () => {
        store.db
          .prepare('UPDATE team_memory_digests SET state = ?, updated_at = ? WHERE id = ?')
          .run(nextState, now, String(row.id))
        // 离开 current 的摘要行撤出检索索引（规格 §6.8）
        if (String(row.state) === 'current') {
          syncContextIndexForDigestRow(store, { ...row, state: nextState, updated_at: now })
        }
      })
      staleIds.push(String(row.id))
    }
  }
  if (staleIds.length > 0) clearTeamMemoryCache(store, input.projectId)
  return staleIds
}

function canInspectMessage(store: AdeStore, projectId: string, row: SqlRow, viewer: TeamDigestViewer): boolean {
  const result = inspectSource(store, projectId, {
    kind: 'message',
    id: String(row.id),
    version: Number(row.revision)
  }, viewer)
  return result.ok
}

function buildBriefMembers(
  store: AdeStore,
  projectId: string,
  viewer: TeamDigestViewer,
  asOf: string
): TeamBriefMemberEntry[] {
  const memberRows = store.db
    .prepare('SELECT * FROM team_members WHERE project_id = ? ORDER BY created_at ASC, id ASC')
    .all(projectId) as SqlRow[]
  const out: TeamBriefMemberEntry[] = []
  for (const m of memberRows) {
    const memberId = String(m.id)
    const contexts = store.db
      .prepare('SELECT * FROM team_contexts WHERE project_id = ? AND member_id = ? ORDER BY updated_at DESC')
      .all(projectId, memberId) as SqlRow[]
    const taskIds = new Set<string>()
    for (const c of contexts) if (c.task_id != null) taskIds.add(String(c.task_id))
    const assignedRows = store.db
      .prepare('SELECT id, status, title, error_message, blocked_reason FROM tasks WHERE project_id = ? AND (assignee_member_id = ? OR (assignee_member_id IS NULL AND assignee = ?))')
      .all(projectId, memberId, memberId) as SqlRow[]
    for (const t of assignedRows) {
      if (taskSourceAccess(store, String(t.id), viewer).allowed) taskIds.add(String(t.id))
    }

    let hasBlocked = false
    let hasRunning = false
    let allDone = taskIds.size > 0
    const visibleTaskIds: string[] = []
    for (const taskId of taskIds) {
      if (!taskSourceAccess(store, taskId, viewer).allowed) continue
      const t = store.getTask(taskId)
      if (!t) continue
      visibleTaskIds.push(taskId)
      if (String(t.status) === 'failed' || t.status === 'needs_you' || Boolean(t.errorMessage)) hasBlocked = true
      if (t.status === 'running' || t.status === 'todo') hasRunning = true
      if (t.status !== 'done') allDone = false
    }

    const digestsPage = listMemoryIndex(store, {
      projectId,
      viewer,
      kind: 'member_work',
      subjectMemberId: memberId,
      states: ['current'],
      limit: 10,
      now: asOf
    })
    const digests = digestsPage.deniedReason ? [] : digestsPage.items
    const hasRuns = Boolean(store.db
      .prepare('SELECT 1 FROM agent_runs WHERE project_id = ? AND task_id IN (SELECT id FROM tasks WHERE project_id = ? AND (assignee_member_id = ? OR (assignee_member_id IS NULL AND assignee = ?))) LIMIT 1')
      .get(projectId, projectId, memberId, memberId))
    const activeSession = Boolean(store.db
      .prepare("SELECT 1 FROM agent_sessions WHERE project_id = ? AND member_id = ? AND status = 'active' LIMIT 1")
      .get(projectId, memberId))

    let continuityMode = 'evidence_only'
    let lastSyncedAt: string | null = contexts[0] ? String(contexts[0].updated_at) : null
    const contRow = store.db
      .prepare('SELECT continuity_mode, created_at FROM team_continuity_records WHERE project_id = ? AND member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(projectId, memberId) as SqlRow | undefined
    if (contRow) continuityMode = String(contRow.continuity_mode)
    for (const d of digests) {
      if (!lastSyncedAt || d.digest.updatedAt > lastSyncedAt) lastSyncedAt = d.digest.updatedAt
    }

    const summaryTexts: string[] = []
    for (const d of digests) {
      for (const f of d.digest.payload.facts.slice(0, 4)) summaryTexts.push(f.text)
    }

    const hasEvidence = visibleTaskIds.length > 0 || hasRuns || digests.length > 0
    let progress: TeamBriefMemberEntry['progress'] = 'tracked'
    let reason: string | null = null
    if (!hasEvidence) {
      progress = 'no_verified_record'
      reason = '暂无可验证记录'
    } else if (hasBlocked) {
      progress = 'blocked'
      reason = '存在受阻任务或错误记录'
    } else if (hasRunning) {
      progress = 'in_progress'
    } else if (allDone) {
      progress = 'completed'
    }

    out.push({
      memberId,
      displayName: String(m.display_name),
      role: String(m.role ?? ''),
      memberStatus: String(m.status) === 'active' ? 'active' : 'inactive',
      departed: String(m.status) !== 'active',
      isOffline: String(m.status) !== 'active' || !activeSession,
      continuityMode,
      lastSyncedAt,
      progress,
      reason,
      taskIds: visibleTaskIds,
      digests,
      summaryTexts: summaryTexts.slice(0, 12)
    })
  }
  return out
}

function buildBriefUnanswered(
  store: AdeStore,
  projectId: string,
  viewer: TeamDigestViewer
): TeamBriefUnansweredItem[] {
  const hasDeliveries = hasDbTable(store, 'team_deliveries')
  const rows = store.db
    .prepare("SELECT * FROM team_messages WHERE project_id = ? AND mode = 'ask' ORDER BY seq ASC LIMIT 500")
    .all(projectId) as SqlRow[]
  const out: TeamBriefUnansweredItem[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = String(row.id)
    if (seen.has(id)) continue
    if (!canInspectMessage(store, projectId, row, viewer)) continue
    const answeredByViewer = Boolean(store.db
      .prepare('SELECT 1 FROM team_messages WHERE project_id = ? AND reply_to_id = ? AND author_member_id = ? LIMIT 1')
      .get(projectId, id, viewer.principalId))
    let deliveryState: string | null = null
    if (hasDeliveries) {
      const d = store.db
        .prepare('SELECT state FROM team_deliveries WHERE message_id = ? AND recipient_member_id = ? LIMIT 1')
        .get(id, viewer.principalId) as SqlRow | undefined
      if (d) deliveryState = String(d.state)
    }
    const pendingDelivery = deliveryState !== null && !['processed', 'cancelled'].includes(deliveryState)
    if (answeredByViewer && !pendingDelivery) continue
    seen.add(id)
    out.push({
      messageId: id,
      seq: Number(row.seq),
      revision: Number(row.revision),
      authorMemberId: row.author_member_id == null ? null : String(row.author_member_id),
      body: String(row.audience) === 'control' || String(row.audience) === 'private' ? '' : String(row.body ?? ''),
      taskId: row.task_id == null ? null : String(row.task_id),
      deliveryState
    })
  }
  return out
}

function buildBriefParentTaskResults(
  store: AdeStore,
  projectId: string,
  viewer: TeamDigestViewer
): TeamBriefParentTaskResult[] {
  const children = store.db
    .prepare('SELECT * FROM tasks WHERE project_id = ? AND parent_task_id IS NOT NULL ORDER BY created_at ASC, id ASC')
    .all(projectId) as SqlRow[]
  const byParent = new Map<string, SqlRow[]>()
  for (const c of children) {
    const pid = String(c.parent_task_id)
    const list = byParent.get(pid) ?? []
    list.push(c)
    byParent.set(pid, list)
  }
  const out: TeamBriefParentTaskResult[] = []
  for (const [parentId, list] of byParent) {
    if (!taskSourceAccess(store, parentId, viewer).allowed) continue
    const parent = store.getTask(parentId)
    if (!parent) continue
    const childResults: TeamBriefParentTaskResult['childResults'] = []
    for (const c of list) {
      const cid = String(c.id)
      if (!taskSourceAccess(store, cid, viewer).allowed) continue
      // 仅展示宿主任务状态与任务成果摘要；不读取子代理会话事件或私人笔记
      childResults.push({
        taskId: cid,
        status: String(c.status),
        summary: c.output_summary == null ? null : String(c.output_summary),
        label: `无独立身份子任务 ${cid}`
      })
    }
    if (childResults.length === 0 && !store.getTask(parentId)) continue
    out.push({
      parentTaskId: parentId,
      title: parent.title,
      status: parent.status,
      summary: parent.outputSummary,
      childResults
    })
  }
  return out
}
