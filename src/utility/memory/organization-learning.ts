/**
 * 工作包 B：组织学习（Organization Learning）核心引擎。
 *
 * 设计约束：
 * 1) 复用 TeamDigest (kind='memory_candidate') 与既有状态机 (proposed/current/stale/superseded/forgotten)，
 *    不建第二套记忆或任务系统，不新增数据库迁移。
 * 2) 严格区分宿主核实事实 (hostFacts -> payload.facts) 与未核实自述/模型推断 (modelInferences -> payload.suggestions)，
 *    禁止伪造来源、跨项目/受限数据越权与全量私聊提取；无有效证据不产生有效候选。
 * 3) 稳定去重、遗忘墓碑防复活、频次限流、版本/哈希/权限/政策版本复核。
 * 4) 仅经同项目活跃有权人（team_members.kind='user' & status='active'）批准指定 revision + inputHash 后才晋升：
 *    - knowledge：走正式 retrospectives + project_memory (approvedContentHash) 路径，复用于 plan-learning；
 *    - skill_change / regression_check：仅生成治理任务与候选提案产物，不自动改权限/Skill/测试/runtime。
 * 5) 拒绝/撤回/政策过期/记忆篡改/来源撤权后，旧批准立即不可继续召回，审计留痕完整。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  Asset,
  Objective,
  ProjectMemoryEntry,
  RetroReport,
  Task
} from '../../shared/contracts'
import {
  LEARNING_CANDIDATE_CONTEXT_KEY,
  LEARNING_CANDIDATE_DEFAULT_POLICY_VERSION,
  LEARNING_CANDIDATE_LIMITS,
  LEARNING_CANDIDATE_TARGET_TYPES,
  LEARNING_CANDIDATE_TEMPLATE_VERSION,
  type ApproveLearningCandidateInput,
  type CollectLearningCandidatesInput,
  type CollectLearningCandidatesResult,
  type LearningCandidateApprovalRecord,
  type LearningCandidateEvidenceSummary,
  type LearningCandidateGovernanceStatus,
  type LearningCandidateHostFact,
  type LearningCandidateMeta,
  type LearningCandidateModelInference,
  type LearningCandidateOverview,
  type LearningCandidateTargetType,
  type LearningCandidateTriggerSource,
  type TerminalLearningFeedback,
  type LearningCandidateView,
  type RejectLearningCandidateInput,
  type RevokeLearningCandidateInput,
  type SetLearningPolicyVersionInput
} from '../../shared/organization-learning-contracts'
import {
  REVIEW_REPORT_SCHEMA,
  type ReviewReportPayload
} from '../../shared/review-quality'
import {
  TEAM_DIGEST_AUDIENCE_PROJECT,
  TEAM_DIGEST_LIMITS,
  type TeamDigestPayload,
  type TeamDigestRecord,
  type TeamDigestState,
  type TeamDigestViewer,
  type TeamSourceRef
} from '../../shared/team-memory-contracts'
import {
  parseWorkBrief,
  WORK_BRIEF_ISSUE_TYPE_LABELS,
  type WorkBrief
} from '../../shared/work-brief'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction, type SqlRow } from '../db/store-shared'
import {
  clearTeamMemoryCache,
  computeTeamDigestInputHash,
  computeTeamDigestLogicalKey,
  getTeamDigest,
  inspectTeamSourceRefs,
  listMemoryIndex,
  readTeamMemoryTombstones,
  saveTeamDigest,
  transitionTeamDigestState
} from '../db/team-memory'
import {
  readTeamMemoryAppJson,
  writeTeamMemoryAppJson
} from '../db/team-memory-settings'
import { listBriefRowsForTask } from '../db/work-brief'
import { terminalFeedbackForTask, terminalFeedbackCurrent } from './terminal-feedback'
import { writeMemoryFileSync } from './memory-file'
import { countMemoryChars, isApprovedRetroMemory } from './prompt-memory'

const META_KEY_PREFIX = 'org_learning_meta:'
const POLICY_KEY_PREFIX = 'org_learning_policy:'
const RATE_KEY_PREFIX = 'org_learning_rate:'
const LEARNING_ARCHIVE_OBJECTIVE_TITLE = '组织学习复盘归档'
const LEARNING_ARCHIVE_CYCLE_DATE = '1970-01-01'
const LEARNING_RETRO_ATTRIBUTION_HEADING = '组织学习来源'

export class OrganizationLearningError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'OrganizationLearningError'
  }
}

function fail(code: string, message: string): never {
  throw new OrganizationLearningError(code, message)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

function fileSha256Hex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function truncateText(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= max) return cleaned
  return `${cleaned.slice(0, Math.max(1, max - 1))}…`
}

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

/** 与 team-work-context 保持同构的 task/run 正整数版本快照，避免循环依赖。 */
function rowSnapshotVersion(row: SqlRow | undefined): number {
  if (!row) return 1
  const hex = sha256Hex(JSON.stringify(row))
  return (parseInt(hex.slice(0, 7), 16) % 2_000_000_000) + 1
}

function taskSnapshotVersion(store: AdeStore, taskId: string): number {
  const row = store.db
    .prepare(
      'SELECT status, title, description, assignee, output_summary, error_message, review_feedback, updated_at FROM tasks WHERE id = ?'
    )
    .get(taskId) as SqlRow | undefined
  return rowSnapshotVersion(row)
}

function runSnapshotVersion(store: AdeStore, runId: string): number {
  const row = store.db
    .prepare(
      'SELECT task_id, status, summary, error_message, input_version, artifact_ids_json, finished_at FROM agent_runs WHERE id = ?'
    )
    .get(runId) as SqlRow | undefined
  return rowSnapshotVersion(row)
}

function isRestrictedTask(store: AdeStore, taskId: string | null | undefined): boolean {
  if (!taskId) return false
  return Boolean(
    store.db.prepare('SELECT 1 FROM work_order_task_links WHERE task_id = ? LIMIT 1').get(taskId)
  )
}

function currentConfirmedPlanVersion(store: AdeStore, projectId: string): number {
  const p1 = store.db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM plan_confirmations WHERE project_id = ?')
    .get(projectId) as SqlRow
  let v = Number(p1.v ?? 0)
  try {
    const p2 = store.db
      .prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM plan_previews WHERE project_id = ? AND status = 'confirmed'"
      )
      .get(projectId) as SqlRow
    v = Math.max(v, Number(p2.v ?? 0))
  } catch {
    // plan_previews 不存在时忽略
  }
  return v
}

// ==================== 元数据 / 政策版本 / 限流持久化（app_settings） ====================

interface StoredLearningMetaMap {
  byDigestId: Record<string, LearningCandidateMeta>
  byMemoryId: Record<string, string>
}

interface StoredLearningPolicy {
  policyVersion: string
  updatedAt: string
  updatedBy: string
  reason: string
}

interface StoredRateState {
  events: Array<{ at: string; digestId: string; logicalKey: string }>
}

function loadMetaMap(store: AdeStore, projectId: string): StoredLearningMetaMap {
  const raw = readTeamMemoryAppJson(store, `${META_KEY_PREFIX}${projectId}`)
  const byDigestId =
    raw.byDigestId && typeof raw.byDigestId === 'object' && !Array.isArray(raw.byDigestId)
      ? (raw.byDigestId as Record<string, LearningCandidateMeta>)
      : {}
  const byMemoryId =
    raw.byMemoryId && typeof raw.byMemoryId === 'object' && !Array.isArray(raw.byMemoryId)
      ? (raw.byMemoryId as Record<string, string>)
      : {}
  return { byDigestId: { ...byDigestId }, byMemoryId: { ...byMemoryId } }
}

function saveMetaMap(
  store: AdeStore,
  projectId: string,
  map: StoredLearningMetaMap,
  now: string
): void {
  writeTeamMemoryAppJson(store, `${META_KEY_PREFIX}${projectId}`, map, now)
}

export function getProjectLearningPolicyVersion(store: AdeStore, projectId: string): string {
  const raw = readTeamMemoryAppJson(store, `${POLICY_KEY_PREFIX}${projectId}`)
  if (typeof raw.policyVersion === 'string' && raw.policyVersion.trim()) {
    return raw.policyVersion.trim()
  }
  return LEARNING_CANDIDATE_DEFAULT_POLICY_VERSION
}

export function desktopLearningAuthorizationVersion(actorMemberId: string, policyVersion: string): string {
  return `host-desktop-ipc:${sha256Hex(JSON.stringify([actorMemberId, policyVersion]))}`
}

function modelLearningAuthorizationPrefix(policyVersion: string): string {
  return `learning-model-v1:${sha256Hex(policyVersion)}:`
}

export function bindModelLearningAuthorization(policyVersion: string, authorizationVersion: string): string {
  return modelLearningAuthorizationPrefix(policyVersion) + sha256Hex(authorizationVersion).slice(0, 32)
}

export function isModelLearningAuthorizationBound(policyVersion: string, authorizationVersion: string): boolean {
  return authorizationVersion.startsWith(modelLearningAuthorizationPrefix(policyVersion))
}

function candidateGovernancePolicy(
  origin: string,
  digestPolicy: string,
  authorizationVersion: string,
  inputHash: string,
  meta: LearningCandidateMeta | undefined
): string | null {
  if (origin !== 'model') return digestPolicy
  const policy = meta?.governancePolicyVersion
  return policy && meta?.inputHash === inputHash && isModelLearningAuthorizationBound(policy, authorizationVersion)
    ? policy
    : null
}

function loadRateState(store: AdeStore, projectId: string): StoredRateState {
  const raw = readTeamMemoryAppJson(store, `${RATE_KEY_PREFIX}${projectId}`)
  const events = Array.isArray(raw.events)
    ? (raw.events as Array<{ at: string; digestId: string; logicalKey: string }>).filter(
        (e) => e && typeof e.at === 'string' && typeof e.digestId === 'string'
      )
    : []
  return { events }
}

function saveRateState(
  store: AdeStore,
  projectId: string,
  state: StoredRateState,
  now: string
): void {
  writeTeamMemoryAppJson(store, `${RATE_KEY_PREFIX}${projectId}`, state, now)
}

// ==================== 身份与审批权核验 ====================

// ==================== IPC 严格入参校验与宿主派生人类动作边界 ====================

const nonEmptyTrimmedString = z.string().trim().min(1)
const positiveInt = z.number().int().positive()

export const learningListIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    includeDecided: z.boolean().optional()
  })
  .strict()

export const learningCollectIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    taskId: nonEmptyTrimmedString.nullable().optional(),
    reviewInstanceId: nonEmptyTrimmedString.nullable().optional(),
    turnId: nonEmptyTrimmedString.nullable().optional()
  })
  .strict()

export const learningApproveIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    candidateId: nonEmptyTrimmedString,
    expectedRevision: positiveInt,
    expectedInputHash: nonEmptyTrimmedString,
    note: nonEmptyTrimmedString.max(1000),
    editedLesson: nonEmptyTrimmedString.optional()
  })
  .strict()

export const learningRejectIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    candidateId: nonEmptyTrimmedString,
    expectedRevision: positiveInt,
    expectedInputHash: nonEmptyTrimmedString,
    reason: nonEmptyTrimmedString.max(1000)
  })
  .strict()

export const learningRevokeIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    candidateId: nonEmptyTrimmedString,
    expectedRevision: positiveInt,
    expectedInputHash: nonEmptyTrimmedString,
    reason: nonEmptyTrimmedString.max(1000)
  })
  .strict()

export const learningPolicySetIpcSchema = z
  .object({
    projectId: nonEmptyTrimmedString,
    policyVersion: nonEmptyTrimmedString.max(128),
    expectedPolicyVersion: nonEmptyTrimmedString.max(128),
    reason: nonEmptyTrimmedString.max(1000)
  })
  .strict()

const HOST_HUMAN_ACTION_BRAND = Symbol('org_learning_host_human_action')

export interface HostAuthorizedHumanAction {
  readonly [HOST_HUMAN_ACTION_BRAND]: true
  readonly projectId: string
  readonly actorMemberId: string
  readonly authorizationVersion: string
  readonly issuedAt: string
  readonly trustSource: 'trusted_desktop_ipc' | 'host_test_harness'
}

export interface LearningHumanActionOptions {
  hostAction: HostAuthorizedHumanAction
  /** 仅 host_test_harness 确定性测试允许注入时间；trusted_desktop_ipc 始终使用宿主时钟。 */
  now?: string
}

export interface CollectLearningCandidatesInternalOptions {
  triggerSource?: LearningCandidateTriggerSource
  authorizationVersion?: string
  now?: string
  rateLimit?: {
    maxPerWindow?: number
    windowMs?: number
  }
}

function listProjectActiveHumanMemberIds(store: AdeStore, projectId: string): string[] {
  const rows = store.db
    .prepare(
      "SELECT id FROM team_members WHERE project_id = ? AND kind = 'user' AND status = 'active' ORDER BY created_at ASC, id ASC"
    )
    .all(projectId) as Array<{ id?: string }>
  return rows.map((r) => String(r.id ?? '')).filter(Boolean)
}

/** 解析当前项目唯一活跃的人类/CEO 主体成员 id（无活跃成员或存在多名活跃用户无法区分时返回 null，fail closed）。 */
export function resolveProjectHumanMemberId(store: AdeStore, projectId: string): string | null {
  const ids = listProjectActiveHumanMemberIds(store, projectId)
  return ids.length === 1 ? ids[0]! : null
}

/** 解析当前项目活跃的 Manager 成员 id（只读查询工具默认视角）。 */
export function resolveProjectManagerMemberId(store: AdeStore, projectId: string): string | null {
  const row = store.db
    .prepare(
      "SELECT id FROM team_members WHERE project_id = ? AND kind = 'manager' AND status = 'active' ORDER BY created_at ASC, id ASC LIMIT 1"
    )
    .get(projectId) as { id?: string } | undefined
  return row?.id ? String(row.id) : null
}

/**
 * 由桌面宿主在已核验受信主窗口顶层 renderer sender 后签发不可伪造的宿主人类动作凭证。
 * - trusted_desktop_ipc：基于本地单 CEO 信任边界，严格要求项目存在且仅存在唯一活跃 user 成员；
 *   不接受任何 caller 自报 actorMemberId / now / authorizationVersion，缺失或多名活跃用户均 fail closed。
 * - host_test_harness：仅用于确定性测试验证权限校验与时钟注入。
 */
export function authorizeHostHumanLearningAction(
  store: AdeStore,
  input:
    | {
        projectId: string
        trustSource: 'trusted_desktop_ipc'
        action: string
        candidateId?: string
      }
    | {
        projectId: string
        trustSource: 'host_test_harness'
        actorMemberId: string
        action: string
        candidateId?: string
        authorizationVersion?: string
        now?: string
      }
): HostAuthorizedHumanAction {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  const project = store.getProject(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)

  const policyVersion = getProjectLearningPolicyVersion(store, projectId)
  if (input.trustSource === 'trusted_desktop_ipc') {
    const activeHumanIds = listProjectActiveHumanMemberIds(store, projectId)
    if (activeHumanIds.length !== 1) {
      store.recordAudit({
        projectId,
        actor: 'host_ipc',
        action: 'learning.approval_unauthorized',
        eventType: 'organization_learning',
        decision: 'blocked',
        reason:
          activeHumanIds.length === 0
            ? `项目缺少活跃人类审批人，拒绝执行 ${input.action}`
            : `项目存在多名活跃人类成员（${activeHumanIds.length}），单 CEO 桌面边界下拒绝模糊回退执行 ${input.action}`,
        metadataJson: JSON.stringify({
          action: input.action,
          candidateId: input.candidateId ?? null,
          activeHumanCount: activeHumanIds.length
        })
      })
      fail(
        'LEARNING_APPROVER_UNAUTHORIZED',
        activeHumanIds.length === 0
          ? '当前项目没有活跃的人类审批人（CEO/用户），拒绝执行此操作'
          : '当前项目存在多名活跃人类成员且缺少逐用户会话绑定，拒绝模糊身份回退'
      )
    }
    const actorMemberId = activeHumanIds[0]!
    return Object.freeze({
      [HOST_HUMAN_ACTION_BRAND]: true as const,
      projectId,
      actorMemberId,
      authorizationVersion: desktopLearningAuthorizationVersion(actorMemberId, policyVersion),
      issuedAt: nowIso(),
      trustSource: 'trusted_desktop_ipc' as const
    })
  }

  const verifiedActor = assertAuthorizedApprover(
    store,
    projectId,
    input.actorMemberId,
    input.action,
    input.candidateId
  )
  return Object.freeze({
    [HOST_HUMAN_ACTION_BRAND]: true as const,
    projectId,
    actorMemberId: verifiedActor,
    authorizationVersion:
      input.authorizationVersion?.trim() || `host-test-harness:${sha256Hex(JSON.stringify([verifiedActor, policyVersion]))}`,
    issuedAt: input.now ?? nowIso(),
    trustSource: 'host_test_harness' as const
  })
}

function assertHostAuthorizedHumanAction(
  store: AdeStore,
  projectId: string,
  hostAction: HostAuthorizedHumanAction | undefined,
  action: string,
  candidateId?: string
): HostAuthorizedHumanAction {
  const isBranded =
    Boolean(hostAction) &&
    typeof hostAction === 'object' &&
    (hostAction as unknown as Record<PropertyKey, unknown>)[HOST_HUMAN_ACTION_BRAND] === true
  if (!isBranded || !hostAction || hostAction.projectId !== projectId) {
    const claimedActor =
      hostAction && typeof hostAction === 'object' && typeof (hostAction as { actorMemberId?: unknown }).actorMemberId === 'string'
        ? (hostAction as { actorMemberId: string }).actorMemberId
        : 'unverified'
    store.recordAudit({
      projectId,
      actor: claimedActor,
      action: 'learning.approval_unauthorized',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason: `缺少宿主签发的有效人类动作授权或项目不匹配，拒绝执行 ${action}`,
      metadataJson: JSON.stringify({
        action,
        candidateId: candidateId ?? null,
        claimedActor,
        claimedProjectId:
          hostAction && typeof hostAction === 'object'
            ? ((hostAction as { projectId?: unknown }).projectId ?? null)
            : null,
        branded: isBranded
      })
    })
    fail(
      'LEARNING_APPROVER_UNAUTHORIZED',
      '缺少宿主核验的人类审批动作凭证（禁止自报或伪造审批人身份）'
    )
  }
  assertAuthorizedApprover(store, projectId, hostAction.actorMemberId, action, candidateId)
  return hostAction
}

function resolveHumanActionClock(options: LearningHumanActionOptions, verified: HostAuthorizedHumanAction): string {
  if (verified.trustSource === 'host_test_harness') {
    return options.now ?? verified.issuedAt
  }
  return verified.issuedAt
}

/**
 * 审批/拒绝/撤回/改政策版本必须由同项目活跃的人类主体（kind='user'）执行。
 * Worker、Manager、停用成员或跨项目成员均无权批准，拒绝并记录审计。
 */
function assertAuthorizedApprover(
  store: AdeStore,
  projectId: string,
  actorMemberId: string | undefined,
  action: string,
  candidateId?: string
): string {
  const trimmed = typeof actorMemberId === 'string' ? actorMemberId.trim() : ''
  if (!trimmed) {
    store.recordAudit({
      projectId,
      actor: 'unknown',
      action: 'learning.approval_unauthorized',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason: `缺少有权审批人身份，拒绝执行 ${action}`,
      metadataJson: JSON.stringify({ action, candidateId: candidateId ?? null })
    })
    fail('LEARNING_APPROVER_UNAUTHORIZED', '必须由同项目活跃的人类审批人（CEO/用户）执行此操作')
  }
  const row = store.db
    .prepare('SELECT id, project_id, kind, status FROM team_members WHERE id = ?')
    .get(trimmed) as { id?: string; project_id?: string; kind?: string; status?: string } | undefined
  if (!row || String(row.project_id) !== projectId || String(row.status) !== 'active' || String(row.kind) !== 'user') {
    store.recordAudit({
      projectId,
      actor: trimmed,
      action: 'learning.approval_unauthorized',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason: `成员 ${trimmed} 无权执行 ${action}（仅同项目活跃人类成员可批准/拒绝/撤回组织学习候选）`,
      metadataJson: JSON.stringify({
        action,
        candidateId: candidateId ?? null,
        actorProjectId: row?.project_id ?? null,
        actorKind: row?.kind ?? null,
        actorStatus: row?.status ?? null
      })
    })
    fail(
      'LEARNING_APPROVER_UNAUTHORIZED',
      `成员 ${trimmed} 无权执行 ${action}：仅同项目活跃人类成员（CEO/用户）有权批准、拒绝或撤回组织学习候选`
    )
  }
  return trimmed
}

// ==================== 候选抽取与去重 ====================

interface ExtractedCandidateDraft {
  targetType: LearningCandidateTargetType
  triggerSource: LearningCandidateTriggerSource
  dedupeFingerprint: string
  problem: string
  suggestion: string
  appliesWhen: string
  sourceRefs: TeamSourceRef[]
  hostFacts: LearningCandidateHostFact[]
  modelInferences: LearningCandidateModelInference[]
  openQuestions: string[]
  nextActions: string[]
  evidenceSummary: LearningCandidateEvidenceSummary
  terminalFeedback?: TerminalLearningFeedback
}

function normalizeSignatureText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(?:task|run|asset|mwt|review|appr|tmd)_[a-z0-9_-]+\b/gi, '<id>')
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/gi, '<ts>')
    .replace(/\d+/g, '<n>')
    .replace(/[^\p{L}\p{N}_:]+/gu, ' ')
    .trim()
    .slice(0, 140)
}

function pushUniqueRef(
  refs: TeamSourceRef[],
  indexByKey: Map<string, number>,
  ref: TeamSourceRef
): number {
  const key = `${ref.kind}:${ref.id}:${ref.version}`
  const existing = indexByKey.get(key)
  if (existing !== undefined) return existing
  const idx = refs.length
  refs.push(ref)
  indexByKey.set(key, idx)
  return idx
}

interface ReviewInstanceRow {
  id: string
  projectId: string
  reviewTaskId: string
  targetTaskId: string
  targetRunId: string | null
  candidateArtifactId: string
  candidateVersionNo: number
  status: string
  reviewerRunId: string | null
  reportArtifactId: string | null
  reportSha256: string | null
  evidence: Array<{ reference: string; artifactId: string; versionNo: number; sha256: string }>
  verdict: string | null
}

function readReviewInstanceRow(row: SqlRow): ReviewInstanceRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    reviewTaskId: String(row.review_task_id),
    targetTaskId: String(row.target_task_id),
    targetRunId: row.target_run_id == null ? null : String(row.target_run_id),
    candidateArtifactId: String(row.candidate_artifact_id),
    candidateVersionNo: Number(row.candidate_version_no),
    status: String(row.status),
    reviewerRunId: row.reviewer_run_id == null ? null : String(row.reviewer_run_id),
    reportArtifactId: row.report_artifact_id == null ? null : String(row.report_artifact_id),
    reportSha256: row.report_sha256 == null ? null : String(row.report_sha256),
    evidence: parseJsonArray<{ reference: string; artifactId: string; versionNo: number; sha256: string }>(
      row.evidence_json
    ),
    verdict: row.verdict == null ? null : String(row.verdict)
  }
}

function verifyAndParseReviewReport(
  store: AdeStore,
  projectId: string,
  instance: ReviewInstanceRow
):
  | {
      ok: true
      reportAsset: Asset
      evidenceAssets: Asset[]
      payload: ReviewReportPayload
      failedChecks: ReviewReportPayload['checks']
    }
  | { ok: false; reason: string } {
  if (instance.projectId !== projectId) return { ok: false, reason: 'CROSS_PROJECT_REVIEW' }
  if (instance.verdict !== 'changes_required') return { ok: false, reason: 'NOT_CHANGES_REQUIRED' }
  if (!instance.reportArtifactId || !instance.reportSha256 || !instance.reviewerRunId) {
    return { ok: false, reason: 'MISSING_REVIEW_REPORT' }
  }
  const reportAsset = store.getAsset(instance.reportArtifactId)
  if (
    !reportAsset ||
    reportAsset.projectId !== projectId ||
    reportAsset.taskId !== instance.reviewTaskId ||
    reportAsset.runId !== instance.reviewerRunId
  ) {
    return { ok: false, reason: 'INVALID_REVIEW_REPORT_OWNERSHIP' }
  }
  if (reportAsset.sha256.trim().toLowerCase() !== instance.reportSha256.trim().toLowerCase()) {
    return { ok: false, reason: 'REVIEW_REPORT_HASH_MISMATCH' }
  }
  if (!existsSync(reportAsset.filePath)) {
    return { ok: false, reason: 'REVIEW_REPORT_FILE_UNREADABLE' }
  }
  let payload: ReviewReportPayload
  try {
    const actualSha = fileSha256Hex(reportAsset.filePath)
    if (actualSha !== instance.reportSha256.trim().toLowerCase()) {
      return { ok: false, reason: 'REVIEW_REPORT_TAMPERED' }
    }
    const parsed = JSON.parse(readFileSync(reportAsset.filePath, 'utf-8')) as ReviewReportPayload
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schema !== REVIEW_REPORT_SCHEMA ||
      parsed.verdict !== 'changes_required' ||
      !Array.isArray(parsed.checks)
    ) {
      return { ok: false, reason: 'REVIEW_REPORT_SCHEMA_INVALID' }
    }
    payload = parsed
  } catch {
    return { ok: false, reason: 'REVIEW_REPORT_PARSE_FAILED' }
  }

  const failedChecks = payload.checks.filter((c) => c.result === 'fail')
  if (failedChecks.length === 0) return { ok: false, reason: 'REVIEW_REPORT_NO_FAILED_CHECK' }
  if (instance.evidence.length === 0) return { ok: false, reason: 'REVIEW_EVIDENCE_MISSING' }

  const evidenceAssets: Asset[] = []
  for (const binding of instance.evidence) {
    const ev = store.getAsset(binding.artifactId)
    if (
      !ev ||
      ev.projectId !== projectId ||
      ev.taskId !== instance.reviewTaskId ||
      ev.runId !== instance.reviewerRunId ||
      ev.versionNo !== binding.versionNo ||
      ev.sha256.trim().toLowerCase() !== binding.sha256.trim().toLowerCase()
    ) {
      return { ok: false, reason: 'REVIEW_EVIDENCE_INVALID' }
    }
    if (!existsSync(ev.filePath)) return { ok: false, reason: 'REVIEW_EVIDENCE_UNREADABLE' }
    try {
      if (fileSha256Hex(ev.filePath) !== binding.sha256.trim().toLowerCase()) {
        return { ok: false, reason: 'REVIEW_EVIDENCE_TAMPERED' }
      }
    } catch {
      return { ok: false, reason: 'REVIEW_EVIDENCE_UNREADABLE' }
    }
    evidenceAssets.push(ev)
  }

  return { ok: true, reportAsset, evidenceAssets, payload, failedChecks }
}

function countReviewCheckRecurrence(
  store: AdeStore,
  projectId: string,
  checkIdsKey: string
): number {
  const rows = store.db
    .prepare(
      "SELECT * FROM task_review_instances WHERE project_id = ? AND verdict = 'changes_required' ORDER BY created_at DESC LIMIT 200"
    )
    .all(projectId) as SqlRow[]
  let count = 0
  for (const row of rows) {
    const inst = readReviewInstanceRow(row)
    if (isRestrictedTask(store, inst.targetTaskId) || isRestrictedTask(store, inst.reviewTaskId)) {
      continue
    }
    const verified = verifyAndParseReviewReport(store, projectId, inst)
    if (!verified.ok) continue
    const idsKey = verified.failedChecks
      .map((c) => c.id)
      .sort()
      .join(',')
    if (idsKey === checkIdsKey) count += 1
  }
  return count
}

function extractDraftFromReviewInstance(
  store: AdeStore,
  projectId: string,
  instance: ReviewInstanceRow
): { ok: true; draft: ExtractedCandidateDraft } | { ok: false; reason: string } {
  const targetTask = store.getTask(instance.targetTaskId)
  const reviewTask = store.getTask(instance.reviewTaskId)
  if (!targetTask || !reviewTask || targetTask.projectId !== projectId || reviewTask.projectId !== projectId) {
    return { ok: false, reason: 'CROSS_PROJECT_OR_MISSING_TASK' }
  }
  if (isRestrictedTask(store, targetTask.id) || isRestrictedTask(store, reviewTask.id)) {
    return { ok: false, reason: 'RESTRICTED_TASK' }
  }
  const verified = verifyAndParseReviewReport(store, projectId, instance)
  if (!verified.ok) return verified

  const refs: TeamSourceRef[] = []
  const idxMap = new Map<string, number>()
  const targetTaskIdx = pushUniqueRef(refs, idxMap, {
    kind: 'task',
    id: targetTask.id,
    version: taskSnapshotVersion(store, targetTask.id)
  })
  const runIds: string[] = []
  if (instance.targetRunId) {
    const targetRun = store.getAgentRun(instance.targetRunId)
    if (targetRun && targetRun.projectId === projectId) {
      pushUniqueRef(refs, idxMap, {
        kind: 'run',
        id: targetRun.id,
        version: runSnapshotVersion(store, targetRun.id)
      })
      runIds.push(targetRun.id)
    }
  }
  const candidateAsset = store.getAsset(instance.candidateArtifactId)
  const artifactIds: string[] = []
  if (candidateAsset && candidateAsset.projectId === projectId) {
    pushUniqueRef(refs, idxMap, {
      kind: 'artifact',
      id: candidateAsset.id,
      version: candidateAsset.versionNo
    })
    artifactIds.push(candidateAsset.id)
  }
  pushUniqueRef(refs, idxMap, {
    kind: 'task',
    id: reviewTask.id,
    version: taskSnapshotVersion(store, reviewTask.id)
  })
  const reviewerRun = store.getAgentRun(instance.reviewerRunId!)
  if (!reviewerRun || reviewerRun.projectId !== projectId) {
    return { ok: false, reason: 'INVALID_REVIEWER_RUN' }
  }
  const reviewerRunIdx = pushUniqueRef(refs, idxMap, {
    kind: 'run',
    id: reviewerRun.id,
    version: runSnapshotVersion(store, reviewerRun.id)
  })
  runIds.push(reviewerRun.id)
  const reportIdx = pushUniqueRef(refs, idxMap, {
    kind: 'artifact',
    id: verified.reportAsset.id,
    version: verified.reportAsset.versionNo
  })
  artifactIds.push(verified.reportAsset.id)
  const evidenceIndices: number[] = []
  const reviewEvidenceArtifactIds: string[] = []
  for (const ev of verified.evidenceAssets) {
    evidenceIndices.push(
      pushUniqueRef(refs, idxMap, { kind: 'artifact', id: ev.id, version: ev.versionNo })
    )
    artifactIds.push(ev.id)
    reviewEvidenceArtifactIds.push(ev.id)
  }

  const failedCheckIds = verified.failedChecks.map((c) => c.id).sort()
  const checkIdsKey = failedCheckIds.join(',')
  const recurrenceCount = Math.max(1, countReviewCheckRecurrence(store, projectId, checkIdsKey))
  const failureSignature = `review_changes_required:${targetTask.taskType}:${checkIdsKey}`

  const findingForCheck = (checkId: string): string => {
    const matched = verified.payload.findings?.find((f) => f.checkId === checkId)
    if (matched?.description) return matched.description
    const first = verified.payload.findings?.[0]?.description
    return first || '见质检报告'
  }

  const hostFacts: LearningCandidateHostFact[] = verified.failedChecks.map((check) => ({
    text: truncateText(
      `独立质检「${reviewTask.title}」判定 changes_required：检查项 ${check.id} 未通过（${findingForCheck(check.id)}）`,
      TEAM_DIGEST_LIMITS.factMaxChars
    ),
    refs: [...new Set([reportIdx, ...evidenceIndices, targetTaskIdx, reviewerRunIdx])],
    sourceKind: 'review_report'
  }))

  const isRepeated = recurrenceCount >= LEARNING_CANDIDATE_LIMITS.repeatFailureThreshold
  const targetType: LearningCandidateTargetType = isRepeated ? 'regression_check' : 'knowledge'
  const problem = truncateText(
    `任务「${targetTask.title}」在独立质检中因检查项 [${checkIdsKey}] 未通过（累计 ${recurrenceCount} 次）`,
    LEARNING_CANDIDATE_LIMITS.maxTextChars
  )
  const firstCheckDetail = verified.failedChecks[0]
    ? findingForCheck(verified.failedChecks[0].id)
    : '符合质检要求'
  const suggestion = isRepeated
    ? truncateCodePoints(
        `为 ${targetTask.taskType}/${targetTask.agentRole} 补充前置回归检查 [${checkIdsKey}]（重复未通过 ${recurrenceCount} 次），需人工与 D5 验收后合入`,
        LEARNING_CANDIDATE_LIMITS.maxLessonChars
      )
    : truncateCodePoints(
        `执行 ${targetTask.taskType} 任务交付前须先自检 [${checkIdsKey}]：${firstCheckDetail}`,
        LEARNING_CANDIDATE_LIMITS.maxLessonChars
      )
  const appliesWhen = `taskType=${targetTask.taskType}; role=${targetTask.agentRole}; checks=${checkIdsKey}`

  return {
    ok: true,
    draft: {
      targetType,
      triggerSource: 'quality_review_changes_required',
      dedupeFingerprint: sha256Hex(
        JSON.stringify([
          'review_changes_required',
          projectId,
          targetType,
          targetTask.taskType,
          targetTask.agentRole,
          checkIdsKey
        ])
      ),
      problem,
      suggestion,
      appliesWhen,
      sourceRefs: refs.slice(0, TEAM_DIGEST_LIMITS.maxSourceRefs),
      hostFacts,
      modelInferences: [],
      openQuestions: isRepeated
        ? [`检查项 [${checkIdsKey}] 已重复失败 ${recurrenceCount} 次，是否立项补充回归检查？`]
        : [],
      nextActions: isRepeated
        ? [`经人工批准后创建回归检查治理任务并走既有 D5 验收，不自动改动测试或权限`]
        : [`经人工批准后写入项目已批准经验，供下一轮规划引用`],
      evidenceSummary: {
        taskIds: [targetTask.id, reviewTask.id],
        runIds,
        artifactIds,
        decisionIds: [],
        reviewInstanceId: instance.id,
        reviewReportArtifactId: verified.reportAsset.id,
        reviewEvidenceArtifactIds,
        workBriefTurnIds: [],
        failureSignature,
        recurrenceCount
      }
    }
  }
}

function countTaskFailureRecurrence(
  store: AdeStore,
  projectId: string,
  signature: string
): number {
  const tasks = store.listTasks(projectId)
  let count = 0
  for (const task of tasks) {
    if (isRestrictedTask(store, task.id)) continue
    const sig = taskFailureSignatureOf(store, task)
    if (sig && sig === signature) count += 1
  }
  return count
}

function taskFailureSignatureOf(store: AdeStore, task: Task): string | null {
  const briefRows = listBriefRowsForTask(store, task.id, 3)
  let briefStop: string | null = null
  let briefLaunchMismatch: string | null = null
  let briefFailed = false
  for (const row of briefRows) {
    const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    if (!brief || brief.projectId !== task.projectId) continue
    if (brief.outcome === 'failed') briefFailed = true
    if (!briefStop && brief.facts.stopReason) briefStop = brief.facts.stopReason
    if (!briefLaunchMismatch && brief.facts.launchMismatch) briefLaunchMismatch = brief.facts.launchMismatch
  }
  const primaryReason =
    task.errorMessage?.trim() ||
    task.reviewFeedback?.trim() ||
    briefStop?.trim() ||
    briefLaunchMismatch?.trim() ||
    (task.status === 'failed' || briefFailed ? task.blockedReason?.trim() : null) ||
    null
  if (!primaryReason) return null
  return `task_failure:${task.taskType}:${task.agentRole}:${normalizeSignatureText(primaryReason)}`
}

function extractDraftFromTaskClosure(
  store: AdeStore,
  projectId: string,
  task: Task,
  triggerSource: LearningCandidateTriggerSource,
  specificTurnId?: string | null
): { ok: true; draft: ExtractedCandidateDraft } | { ok: false; reason: string } {
  if (task.projectId !== projectId) return { ok: false, reason: 'CROSS_PROJECT_TASK' }
  if (isRestrictedTask(store, task.id)) return { ok: false, reason: 'RESTRICTED_TASK' }
  const terminalFeedback = terminalFeedbackForTask(store, projectId, task)
  if (task.status === 'done') {
    if (!terminalFeedback || terminalFeedback.outcome !== 'succeeded') {
      return { ok: false, reason: 'NO_VERIFIED_TERMINAL_RECEIPT' }
    }
    const sourceRefs: TeamSourceRef[] = [
      { kind: 'task', id: task.id, version: taskSnapshotVersion(store, task.id) },
      { kind: 'run', id: terminalFeedback.sourceRunId, version: runSnapshotVersion(store, terminalFeedback.sourceRunId) },
      ...terminalFeedback.evidence.map(e => ({ kind: 'artifact' as const, id: e.artifactId, version: e.version }))
    ]
    return { ok: true, draft: {
      targetType: 'knowledge', triggerSource,
      dedupeFingerprint: sha256Hex(JSON.stringify(['terminal_feedback', projectId, task.id])),
      problem: terminalFeedback.phenomenon,
      suggestion: terminalFeedback.suggestedRule,
      appliesWhen: 'taskType=' + task.taskType + '; role=' + task.agentRole,
      sourceRefs,
      hostFacts: [{ text: terminalFeedback.phenomenon, refs: sourceRefs.map((_, i) => i), sourceKind: 'run' }],
      modelInferences: [],
      openQuestions: ['成功原因未独立核实，不从单次结果泛化因果。'],
      nextActions: ['经人工批准才纳入项目经验；同类任务仍需独立验收。'],
      evidenceSummary: {
        taskIds: [task.id], runIds: [terminalFeedback.sourceRunId],
        artifactIds: terminalFeedback.evidence.map(e => e.artifactId), decisionIds: [],
        reviewInstanceId: null, reviewReportArtifactId: null, reviewEvidenceArtifactIds: [],
        workBriefTurnIds: [], failureSignature: null, recurrenceCount: 1
      },
      terminalFeedback
    }}
  }

  const briefRows = listBriefRowsForTask(store, task.id, 5)
  const briefs: Array<{ turnId: string; brief: WorkBrief }> = []
  for (const row of briefRows) {
    if (specificTurnId && String(row.id) !== specificTurnId) continue
    const parsed = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
    if (parsed && parsed.projectId === projectId && parsed.taskId === task.id) {
      briefs.push({ turnId: String(row.id), brief: parsed })
    }
  }

  const latestBrief = briefs[0]?.brief ?? null
  const hasHostTaskFailure =
    task.status === 'failed' ||
    Boolean(task.errorMessage?.trim()) ||
    Boolean(task.reviewFeedback?.trim()) ||
    (task.status === 'needs_you' && Boolean(task.blockedReason?.trim()))
  const hasHostBriefFailure = Boolean(
    latestBrief &&
      (latestBrief.outcome === 'failed' ||
        latestBrief.facts.stopReason?.trim() ||
        latestBrief.facts.launchMismatch?.trim())
  )

  // 无宿主核实失败/退回/阻断事实（仅靠成员自述或正常完成）不产生有效候选
  if (!hasHostTaskFailure && !hasHostBriefFailure) {
    return { ok: false, reason: 'NO_VERIFIED_HOST_EVIDENCE' }
  }

  const refs: TeamSourceRef[] = []
  const idxMap = new Map<string, number>()
  const taskIdx = pushUniqueRef(refs, idxMap, {
    kind: 'task',
    id: task.id,
    version: taskSnapshotVersion(store, task.id)
  })

  const runIds: string[] = []
  const runIndices: number[] = []
  const candidateRunIds = new Set<string>(latestBrief?.facts.runIds ?? [])
  for (const run of store.listAgentRuns(task.id).slice(0, 5)) {
    if (run.projectId === projectId) candidateRunIds.add(run.id)
  }
  for (const runId of candidateRunIds) {
    const run = store.getAgentRun(runId)
    if (!run || run.projectId !== projectId || run.taskId !== task.id) continue
    runIndices.push(
      pushUniqueRef(refs, idxMap, {
        kind: 'run',
        id: run.id,
        version: runSnapshotVersion(store, run.id)
      })
    )
    runIds.push(run.id)
  }

  const artifactIds: string[] = []
  const artifactIndices: number[] = []
  for (const artRef of latestBrief?.facts.artifacts ?? []) {
    const asset = store.getAsset(artRef.artifactId)
    if (!asset || asset.projectId !== projectId || asset.taskId !== task.id) continue
    if (asset.versionNo !== artRef.versionNo) continue
    artifactIndices.push(
      pushUniqueRef(refs, idxMap, {
        kind: 'artifact',
        id: asset.id,
        version: asset.versionNo
      })
    )
    artifactIds.push(asset.id)
  }
  if (task.targetArtifactId && !artifactIds.includes(task.targetArtifactId)) {
    const asset = store.getAsset(task.targetArtifactId)
    if (asset && asset.projectId === projectId && asset.taskId === task.id) {
      artifactIndices.push(
        pushUniqueRef(refs, idxMap, {
          kind: 'artifact',
          id: asset.id,
          version: asset.versionNo
        })
      )
      artifactIds.push(asset.id)
    }
  }

  const decisionIds: string[] = []
  const decisionIndices: number[] = []
  const approvalRows = store.db
    .prepare(
      "SELECT id, status, title, decision_note FROM approvals WHERE project_id = ? AND task_id = ? AND status IN ('approved', 'rejected') ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT 5"
    )
    .all(projectId, task.id) as SqlRow[]
  for (const row of approvalRows) {
    const apprId = String(row.id)
    decisionIndices.push(pushUniqueRef(refs, idxMap, { kind: 'decision', id: apprId, version: 1 }))
    decisionIds.push(apprId)
  }

  const hostFacts: LearningCandidateHostFact[] = []
  const primaryRefs = [...new Set([taskIdx, ...runIndices.slice(0, 2)])]
  if (terminalFeedback?.outcome === 'failed') {
    const runRefIndex = refs.findIndex(ref => ref.kind === 'run' && ref.id === terminalFeedback.sourceRunId)
    if (runRefIndex < 0) return { ok: false, reason: 'TERMINAL_RUN_REF_MISSING' }
    hostFacts.push({
      text: truncateText(terminalFeedback.phenomenon, TEAM_DIGEST_LIMITS.factMaxChars),
      refs: [taskIdx, runRefIndex], sourceKind: 'run'
    })
  }
  if (task.errorMessage?.trim()) {
    hostFacts.push({
      text: truncateText(
        `任务「${task.title}」宿主状态=${task.status}，宿主错误=${task.errorMessage.trim()}`,
        TEAM_DIGEST_LIMITS.factMaxChars
      ),
      refs: primaryRefs,
      sourceKind: 'task'
    })
  }
  if (task.reviewFeedback?.trim()) {
    hostFacts.push({
      text: truncateText(
        `任务「${task.title}」验收退回意见=${task.reviewFeedback.trim()}`,
        TEAM_DIGEST_LIMITS.factMaxChars
      ),
      refs: [...new Set([taskIdx, ...artifactIndices.slice(0, 2)])],
      sourceKind: 'task'
    })
  }
  if (latestBrief) {
    const briefParts: string[] = [`WorkBrief(${latestBrief.turnId}) 宿主结果=${latestBrief.outcome}`]
    if (latestBrief.facts.stopReason) briefParts.push(`停止/阻塞原因=${latestBrief.facts.stopReason}`)
    if (latestBrief.facts.launchMismatch) briefParts.push(latestBrief.facts.launchMismatch)
    if (latestBrief.facts.hostNote) briefParts.push(`宿主说明=${latestBrief.facts.hostNote}`)
    hostFacts.push({
      text: truncateText(briefParts.join('；'), TEAM_DIGEST_LIMITS.factMaxChars),
      refs: [...new Set([taskIdx, ...runIndices.slice(0, 2), ...artifactIndices.slice(0, 2)])],
      sourceKind: 'work_brief'
    })
  }
  for (const row of approvalRows.slice(0, 2)) {
    const idx = decisionIndices[approvalRows.indexOf(row)]
    if (idx === undefined) continue
    hostFacts.push({
      text: truncateText(
        `关联审批「${String(row.title)}」结果=${String(row.status)}${row.decision_note ? `（${String(row.decision_note)}）` : ''}`,
        TEAM_DIGEST_LIMITS.factMaxChars
      ),
      refs: [idx, taskIdx],
      sourceKind: 'decision'
    })
  }

  if (hostFacts.length === 0) {
    return { ok: false, reason: 'NO_VERIFIED_HOST_EVIDENCE' }
  }

  // 严格区分成员自述（未核实）与宿主事实：自述仅进 modelInferences / openQuestions，绝不进 facts
  const modelInferences: LearningCandidateModelInference[] = []
  const openQuestions: string[] = []
  for (const { brief } of briefs) {
    for (const issue of brief.selfReport?.issues ?? []) {
      modelInferences.push({
        text: truncateText(
          `[成员自述·未核实] (${WORK_BRIEF_ISSUE_TYPE_LABELS[issue.type]}) ${issue.text}`,
          TEAM_DIGEST_LIMITS.listItemMaxChars
        ),
        source: 'member_self_report',
        verified: false
      })
    }
    if (brief.selfReport?.needsDecision) {
      openQuestions.push(
        truncateText(
          `[成员自述待决策] ${brief.selfReport.needsDecision}`,
          TEAM_DIGEST_LIMITS.listItemMaxChars
        )
      )
    }
  }

  const failureSignature =
    taskFailureSignatureOf(store, task) ??
    `task_failure:${task.taskType}:${task.agentRole}:${normalizeSignatureText(hostFacts[0]!.text)}`
  const recurrenceCount = Math.max(1, countTaskFailureRecurrence(store, projectId, failureSignature))
  const isRepeated = recurrenceCount >= LEARNING_CANDIDATE_LIMITS.repeatFailureThreshold

  const hardGuard = terminalFeedback?.ruleKind === 'hard_guard_proposal'
  const targetType: LearningCandidateTargetType = hardGuard ? 'regression_check' : isRepeated
    ? task.reviewFeedback?.trim()
      ? 'regression_check'
      : 'skill_change'
    : 'knowledge'

  const primaryCause =
    task.errorMessage?.trim() ||
    task.reviewFeedback?.trim() ||
    latestBrief?.facts.stopReason?.trim() ||
    latestBrief?.facts.launchMismatch?.trim() ||
    task.blockedReason?.trim() ||
    hostFacts[0]!.text

  const problem = truncateText(
    `任务「${task.title}」(${task.taskType}/${task.agentRole}) 出现已核实失败/阻断：${primaryCause}（同类累计 ${recurrenceCount} 次）`,
    LEARNING_CANDIDATE_LIMITS.maxTextChars
  )
  const suggestion = hardGuard ? terminalFeedback!.suggestedRule : isRepeated
    ? targetType === 'regression_check'
      ? truncateCodePoints(
          `针对 ${task.taskType}/${task.agentRole} 重复退回「${primaryCause}」（${recurrenceCount} 次）建立回归检查提案，待人工与 D5 验收`,
          LEARNING_CANDIDATE_LIMITS.maxLessonChars
        )
      : truncateCodePoints(
          `针对 ${task.taskType}/${task.agentRole} 重复失败「${primaryCause}」（${recurrenceCount} 次）建立技能修订提案，待人工与 D5 验收`,
          LEARNING_CANDIDATE_LIMITS.maxLessonChars
        )
    : truncateCodePoints(
        `规划与执行 ${task.taskType}/${task.agentRole} 任务前须核对：避免「${primaryCause}」`,
        LEARNING_CANDIDATE_LIMITS.maxLessonChars
      )
  const appliesWhen = `taskType=${task.taskType}; role=${task.agentRole}`

  return {
    ok: true,
    draft: {
      targetType,
      triggerSource,
      dedupeFingerprint: sha256Hex(JSON.stringify(['task_closure', projectId, targetType, failureSignature])),
      problem,
      suggestion,
      appliesWhen,
      sourceRefs: refs.slice(0, TEAM_DIGEST_LIMITS.maxSourceRefs),
      hostFacts: hostFacts.slice(0, TEAM_DIGEST_LIMITS.maxFacts),
      modelInferences: modelInferences.slice(0, 10),
      openQuestions: openQuestions.slice(0, 10),
      nextActions: (isRepeated || hardGuard)
        ? [`经人工批准后创建${targetType === 'skill_change' ? '技能修订' : '回归检查'}治理任务，不自动修改权限/Skill/测试/runtime`]
        : ['经人工批准后晋升为项目已批准经验，带来源哈希供下一轮规划引用'],
      evidenceSummary: {
        taskIds: [task.id],
        runIds,
        artifactIds,
        decisionIds,
        reviewInstanceId: null,
        reviewReportArtifactId: null,
        reviewEvidenceArtifactIds: [],
        workBriefTurnIds: briefs.map((b) => b.turnId),
        failureSignature,
        recurrenceCount
      },
      ...(terminalFeedback ? { terminalFeedback } : {})
    }
  }
}

function saveExtractedCandidateDraft(
  store: AdeStore,
  projectId: string,
  draft: ExtractedCandidateDraft,
  options: {
    authorizationVersion: string
    now: string
    maxPerWindow: number
    windowMs: number
  }
):
  | { status: 'created'; record: TeamDigestRecord; meta: LearningCandidateMeta }
  | { status: 'replayed'; record: TeamDigestRecord; meta: LearningCandidateMeta }
  | { status: 'skipped'; reason: string }
  | { status: 'rate_limited'; reason: string } {
  const policyVersion = getProjectLearningPolicyVersion(store, projectId)
  const planVersion = currentConfirmedPlanVersion(store, projectId) || null
  const topic = `org_learning:${draft.targetType}:${draft.dedupeFingerprint.slice(0, 16)}`

  // 1) 来源与权限复核（防跨项目/受限/版本漂移）
  const inspected = inspectTeamSourceRefs(store, projectId, draft.sourceRefs)
  if (!inspected.ok) {
    return { status: 'skipped', reason: `SOURCE_INVALID:${inspected.reason ?? 'unknown'}` }
  }
  if (inspected.scopes.some((scope) => scope !== 'project')) {
    return { status: 'skipped', reason: 'SOURCE_RESTRICTED_OR_TASK_ONLY' }
  }

  const logicalKey = computeTeamDigestLogicalKey({
    projectId,
    kind: 'memory_candidate',
    subjectMemberId: null,
    contextKey: LEARNING_CANDIDATE_CONTEXT_KEY,
    audienceRef: TEAM_DIGEST_AUDIENCE_PROJECT,
    topic
  })
  const inputHash = computeTeamDigestInputHash({
    sourceRefs: draft.sourceRefs,
    policyVersion,
    extractionTemplateVersion: LEARNING_CANDIDATE_TEMPLATE_VERSION,
    planVersion
  })

  // 2) 遗忘墓碑检查：被拒绝或撤回的候选项不得被重放自动复活
  const tombstones = readTeamMemoryTombstones(store, projectId)
  if (tombstones[logicalKey]) {
    return { status: 'skipped', reason: 'FORGOTTEN_TOMBSTONE' }
  }

  // 3) 幂等重放检测：同逻辑键同输入哈希不重复写入、不消耗频次额度
  const existingRow = store.db
    .prepare('SELECT id, input_hash, state FROM team_memory_digests WHERE logical_key = ? ORDER BY revision DESC LIMIT 1')
    .get(logicalKey) as SqlRow | undefined
  if (existingRow && String(existingRow.state) === 'forgotten') {
    return { status: 'skipped', reason: 'FORGOTTEN_TOMBSTONE' }
  }
  const isReplay = Boolean(existingRow && String(existingRow.input_hash) === inputHash)

  // 4) 频次限制（仅对新产生/新版本候选限流）
  const nowMs = Date.parse(options.now)
  const rateState = loadRateState(store, projectId)
  const activeWindowEvents = rateState.events.filter((e) => {
    const ts = Date.parse(e.at)
    return Number.isFinite(ts) && Number.isFinite(nowMs) && nowMs - ts < options.windowMs
  })
  if (!isReplay && activeWindowEvents.length >= options.maxPerWindow) {
    store.recordAudit({
      projectId,
      actor: 'host',
      action: 'learning.candidate_rate_limited',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason: `组织学习候选生成触发频次上限（窗口内已生成 ${activeWindowEvents.length}/${options.maxPerWindow} 条）`,
      metadataJson: JSON.stringify({
        topic,
        targetType: draft.targetType,
        windowMs: options.windowMs,
        maxPerWindow: options.maxPerWindow
      })
    })
    return { status: 'rate_limited', reason: 'RATE_LIMITED' }
  }

  const payload: TeamDigestPayload = {
    facts: draft.hostFacts.map((f) => ({ text: f.text, refs: [...f.refs] })),
    suggestions: [
      draft.suggestion,
      ...draft.modelInferences.map((inf) => inf.text)
    ].slice(0, TEAM_DIGEST_LIMITS.maxListItems),
    openQuestions: draft.openQuestions.slice(0, TEAM_DIGEST_LIMITS.maxListItems),
    nextActions: draft.nextActions.slice(0, TEAM_DIGEST_LIMITS.maxListItems),
    why: draft.problem,
    appliesWhen: draft.appliesWhen
  }

  const saved = saveTeamDigest(
    store,
    {
      projectId,
      kind: 'memory_candidate',
      subjectMemberId: null,
      contextKey: LEARNING_CANDIDATE_CONTEXT_KEY,
      audienceRef: TEAM_DIGEST_AUDIENCE_PROJECT,
      topic,
      sourceRefs: draft.sourceRefs,
      payload,
      origin: 'host',
      // 组织学习候选一律以 proposed 保存，未经有权人工批准绝不直接成为 current
      state: 'proposed',
      policyVersion,
      extractionTemplateVersion: LEARNING_CANDIDATE_TEMPLATE_VERSION,
      planVersion,
      authorizationVersion: options.authorizationVersion,
      rejectStale: true
    },
    { now: options.now }
  )

  if (saved.ignoredStale) {
    return { status: 'skipped', reason: `STALE_IGNORED:${saved.staleReason ?? 'stale'}` }
  }

  const metaMap = loadMetaMap(store, projectId)
  const existingMeta = metaMap.byDigestId[saved.record.digest.id]
  if (saved.replayed && existingMeta) {
    return { status: 'replayed', record: saved.record, meta: existingMeta }
  }

  const meta: LearningCandidateMeta = {
    digestId: saved.record.digest.id,
    logicalKey,
    projectId,
    revision: saved.record.digest.revision,
    inputHash: saved.record.digest.inputHash,
    dedupeFingerprint: draft.dedupeFingerprint,
    targetType: draft.targetType,
    triggerSource: draft.triggerSource,
    problem: draft.problem,
    suggestion: draft.suggestion,
    appliesWhen: draft.appliesWhen,
    scope: 'project',
    hostFacts: draft.hostFacts,
    modelInferences: draft.modelInferences,
    evidenceSummary: draft.evidenceSummary,
    ...(draft.terminalFeedback ? { terminalFeedback: draft.terminalFeedback } : {}),
    policyVersion: saved.record.digest.policyVersion,
    planVersion: saved.record.digest.planVersion ?? null,
    governanceStatus: 'proposed',
    approval: null,
    rejection: null,
    revocation: null,
    auditTrail: [
      {
        at: options.now,
        actor: 'host',
        action: 'collected',
        revision: saved.record.digest.revision,
        inputHash: saved.record.digest.inputHash,
        note: `来源=${draft.triggerSource}，目标类型=${draft.targetType}`
      }
    ],
    createdAt: options.now,
    updatedAt: options.now
  }

  // 同逻辑键旧版本的 proposed 元数据标记 superseded
  for (const prev of Object.values(metaMap.byDigestId)) {
    if (prev.logicalKey === logicalKey && prev.digestId !== meta.digestId && prev.governanceStatus === 'proposed') {
      prev.governanceStatus = 'superseded'
      prev.updatedAt = options.now
    }
  }
  metaMap.byDigestId[meta.digestId] = meta
  saveMetaMap(store, projectId, metaMap, options.now)

  if (saved.replayed) return { status: 'replayed', record: saved.record, meta }
  activeWindowEvents.push({ at: options.now, digestId: meta.digestId, logicalKey })
  saveRateState(store, projectId, { events: activeWindowEvents }, options.now)

  store.recordAudit({
    projectId,
    taskId: draft.evidenceSummary.taskIds[0] ?? null,
    actor: 'host',
    action: 'learning.candidate_collected',
    eventType: 'organization_learning',
    decision: 'allowed',
    reason: `生成组织学习候选 ${meta.digestId}（${meta.targetType}，v${meta.revision}）`,
    metadataJson: JSON.stringify({
      candidateId: meta.digestId,
      targetType: meta.targetType,
      triggerSource: meta.triggerSource,
      revision: meta.revision,
      inputHash: meta.inputHash,
      policyVersion: meta.policyVersion,
      recurrenceCount: meta.evidenceSummary.recurrenceCount,
      sourceRefCount: draft.sourceRefs.length
    })
  })

  return { status: 'created', record: saved.record, meta }
}

/**
 * 从同项目可核实的宿主失败/退回/WorkBrief 事实与 D5 独立质检 changes_required 报告生成组织学习候选。
 * 零模型调用；无有效证据、跨项目、受限任务、私聊或篡改报告一律跳过/拒绝。
 */
export function collectLearningCandidates(
  store: AdeStore,
  input: CollectLearningCandidatesInput,
  internalOptions?: CollectLearningCandidatesInternalOptions
): CollectLearningCandidatesResult {
  const project = store.getProject(input.projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)

  const now = internalOptions?.now ?? nowIso()
  const authorizationVersion = internalOptions?.authorizationVersion ?? 'host-learning-v1'
  const triggerSource = internalOptions?.triggerSource
  const maxPerWindow = Math.max(
    1,
    Math.floor(internalOptions?.rateLimit?.maxPerWindow ?? LEARNING_CANDIDATE_LIMITS.maxCandidatesPerWindow)
  )
  const windowMs = Math.max(
    1_000,
    Math.floor(internalOptions?.rateLimit?.windowMs ?? LEARNING_CANDIDATE_LIMITS.rateLimitWindowMs)
  )

  const createdIds: string[] = []
  const replayedIds: string[] = []
  const skippedReasons: Array<{ ref: string; reason: string }> = []
  let rateLimited = false

  const drafts: Array<{ ref: string; draft: ExtractedCandidateDraft }> = []

  // 1) D5 独立质检 changes_required 实例
  if (input.reviewInstanceId) {
    const row = store.db
      .prepare('SELECT * FROM task_review_instances WHERE id = ?')
      .get(input.reviewInstanceId) as SqlRow | undefined
    if (!row) {
      skippedReasons.push({ ref: input.reviewInstanceId, reason: 'REVIEW_INSTANCE_NOT_FOUND' })
    } else {
      const extracted = extractDraftFromReviewInstance(store, input.projectId, readReviewInstanceRow(row))
      if (extracted.ok) drafts.push({ ref: input.reviewInstanceId, draft: extracted.draft })
      else skippedReasons.push({ ref: input.reviewInstanceId, reason: extracted.reason })
    }
  } else if (!input.taskId && !input.turnId) {
    const rows = store.db
      .prepare(
        "SELECT * FROM task_review_instances WHERE project_id = ? AND status = 'active' AND verdict = 'changes_required' ORDER BY updated_at DESC LIMIT 50"
      )
      .all(input.projectId) as SqlRow[]
    for (const row of rows) {
      const inst = readReviewInstanceRow(row)
      const extracted = extractDraftFromReviewInstance(store, input.projectId, inst)
      if (extracted.ok) drafts.push({ ref: inst.id, draft: extracted.draft })
      else skippedReasons.push({ ref: inst.id, reason: extracted.reason })
    }
  }

  // 2) 任务收口 / 失败 / WorkBrief 宿主事实
  if (input.taskId) {
    const task = store.getTask(input.taskId)
    if (!task) {
      skippedReasons.push({ ref: input.taskId, reason: 'TASK_NOT_FOUND' })
    } else {
      const extracted = extractDraftFromTaskClosure(
        store,
        input.projectId,
        task,
        triggerSource ?? (task.status === 'failed' ? 'task_failed' : 'task_closure'),
        input.turnId
      )
      if (extracted.ok) drafts.push({ ref: task.id, draft: extracted.draft })
      else skippedReasons.push({ ref: task.id, reason: extracted.reason })

      // 若该任务同时有关联的 active changes_required 质检实例，一并采集
      const reviewRows = store.db
        .prepare(
          "SELECT * FROM task_review_instances WHERE project_id = ? AND target_task_id = ? AND status = 'active' AND verdict = 'changes_required' ORDER BY updated_at DESC LIMIT 10"
        )
        .all(input.projectId, task.id) as SqlRow[]
      for (const row of reviewRows) {
        const inst = readReviewInstanceRow(row)
        const revExtracted = extractDraftFromReviewInstance(store, input.projectId, inst)
        if (revExtracted.ok) drafts.push({ ref: inst.id, draft: revExtracted.draft })
        else skippedReasons.push({ ref: inst.id, reason: revExtracted.reason })
      }
    }
  } else if (!input.reviewInstanceId) {
    const tasks = store.listTasks(input.projectId)
    for (const task of tasks) {
      const extracted = extractDraftFromTaskClosure(
        store,
        input.projectId,
        task,
        triggerSource ?? 'manual'
      )
      if (extracted.ok) drafts.push({ ref: task.id, draft: extracted.draft })
      else if (extracted.reason !== 'NO_VERIFIED_HOST_EVIDENCE' && extracted.reason !== 'NO_VERIFIED_TERMINAL_RECEIPT') {
        skippedReasons.push({ ref: task.id, reason: extracted.reason })
      }
    }
  }

  for (const item of drafts) {
    const saved = withTransaction(store, () => saveExtractedCandidateDraft(store, input.projectId, item.draft, {
      authorizationVersion,
      now,
      maxPerWindow,
      windowMs
    }))
    if (saved.status === 'created') {
      createdIds.push(saved.record.digest.id)
    } else if (saved.status === 'replayed') {
      replayedIds.push(saved.record.digest.id)
    } else if (saved.status === 'rate_limited') {
      rateLimited = true
      skippedReasons.push({ ref: item.ref, reason: saved.reason })
    } else {
      skippedReasons.push({ ref: item.ref, reason: saved.reason })
    }
  }

  const viewerId =
    resolveProjectHumanMemberId(store, input.projectId) ??
    resolveProjectManagerMemberId(store, input.projectId)
  const candidates = viewerId
    ? listLearningCandidates(store, {
        projectId: input.projectId,
        viewer: { principalId: viewerId, authorizationVersion },
        now
      }).items
    : []

  return {
    projectId: input.projectId,
    createdIds,
    replayedIds,
    skippedReasons,
    rateLimited,
    candidates
  }
}

/**
 * 接入现有 team-memory-jobs 模型候选管道：为已落库的 model memory_candidate 补登组织学习治理元数据，
 * 明确标注其为未核实的模型推断（verified=false），必须走与宿主候选相同的人工审批路径。
 */
/** Terminal host transitions only; extraction failure cannot roll back the accepted task. */
export function collectTerminalLearningOnTaskClosure(store: AdeStore, task: Task): void {
  if (task.status !== 'done' && task.status !== 'failed') return
  try {
    collectLearningCandidates(store, { projectId: task.projectId, taskId: task.id }, {
      triggerSource: task.status === 'failed' ? 'task_failed' : 'task_closure'
    })
  } catch {
    try {
      store.recordAudit({ projectId: task.projectId, taskId: task.id, actor: 'host',
        action: 'learning.terminal_collection_failed', eventType: 'organization_learning', decision: 'blocked',
        reason: '终态候选采集失败；可重新采集' })
    } catch { /* learning never blocks task closure */ }
  }
}
export function registerModelLearningCandidateMeta(
  store: AdeStore,
  input: {
    projectId: string
    record: TeamDigestRecord
    governancePolicyVersion: string
    targetType?: LearningCandidateTargetType
    now?: string
  }
): LearningCandidateMeta | null {
  const { record, projectId, governancePolicyVersion } = input
  if (record.digest.projectId !== projectId || record.digest.kind !== 'memory_candidate') return null
  if (record.digest.origin !== 'model' || record.digest.sourceRefs.length === 0) return null
  if (
    governancePolicyVersion !== getProjectLearningPolicyVersion(store, projectId) ||
    !isModelLearningAuthorizationBound(governancePolicyVersion, record.authorizationVersion) ||
    record.digest.inputHash !== computeTeamDigestInputHash({
      sourceRefs: record.digest.sourceRefs,
      policyVersion: record.digest.policyVersion,
      governancePolicyVersion,
      extractionTemplateVersion: record.extractionTemplateVersion,
      planVersion: record.digest.planVersion
    })
  ) return null
  const now = input.now ?? record.digest.updatedAt ?? nowIso()
  const logicalKey = computeTeamDigestLogicalKey({
    projectId,
    kind: 'memory_candidate',
    subjectMemberId: record.digest.subjectMemberId ?? null,
    contextKey: record.digest.contextKey,
    audienceRef: record.digest.audienceRef,
    topic: record.topic
  })
  const metaMap = loadMetaMap(store, projectId)
  const existingMeta = metaMap.byDigestId[record.digest.id]
  if (existingMeta) {
    return existingMeta.governancePolicyVersion === governancePolicyVersion &&
      existingMeta.inputHash === record.digest.inputHash ? existingMeta : null
  }

  const targetType: LearningCandidateTargetType =
    input.targetType && LEARNING_CANDIDATE_TARGET_TYPES.includes(input.targetType)
      ? input.targetType
      : 'knowledge'
  const suggestionText =
    record.digest.payload.suggestions[0] ??
    record.digest.payload.facts[0]?.text ??
    record.digest.payload.why ??
    record.topic
  const modelInferences: LearningCandidateModelInference[] = [
    ...record.digest.payload.facts.map((f) => ({
      text: truncateText(`[模型提取·待核实] ${f.text}`, TEAM_DIGEST_LIMITS.listItemMaxChars),
      source: 'model' as const,
      verified: false as const
    })),
    ...record.digest.payload.suggestions.map((s) => ({
      text: truncateText(`[模型建议·待核实] ${s}`, TEAM_DIGEST_LIMITS.listItemMaxChars),
      source: 'model' as const,
      verified: false as const
    }))
  ].slice(0, 12)

  const evidenceSummary: LearningCandidateEvidenceSummary = {
    taskIds: record.digest.sourceRefs.filter((r) => r.kind === 'task').map((r) => r.id),
    runIds: record.digest.sourceRefs.filter((r) => r.kind === 'run').map((r) => r.id),
    artifactIds: record.digest.sourceRefs.filter((r) => r.kind === 'artifact').map((r) => r.id),
    decisionIds: record.digest.sourceRefs.filter((r) => r.kind === 'decision').map((r) => r.id),
    reviewInstanceId: null,
    reviewReportArtifactId: null,
    reviewEvidenceArtifactIds: [],
    workBriefTurnIds: [],
    failureSignature: null,
    recurrenceCount: 1
  }

  const meta: LearningCandidateMeta = {
    digestId: record.digest.id,
    logicalKey,
    projectId,
    revision: record.digest.revision,
    inputHash: record.digest.inputHash,
    dedupeFingerprint: sha256Hex(JSON.stringify(['model', projectId, logicalKey, record.digest.inputHash])),
    targetType,
    triggerSource: 'model_extraction',
    problem: truncateText(
      record.digest.payload.why ?? `模型从可见来源提炼的候选主题：${record.topic}`,
      LEARNING_CANDIDATE_LIMITS.maxTextChars
    ),
    suggestion: truncateCodePoints(suggestionText, LEARNING_CANDIDATE_LIMITS.maxLessonChars),
    appliesWhen: record.digest.payload.appliesWhen ?? `context=${record.digest.contextKey}`,
    scope: record.digest.audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT ? 'project' : 'task',
    // 模型提炼结果不含宿主直接核实事实，全部作为未核实模型推断呈现
    hostFacts: [],
    modelInferences,
    evidenceSummary,
    policyVersion: governancePolicyVersion,
    governancePolicyVersion,
    planVersion: record.digest.planVersion ?? null,
    governanceStatus: record.digest.state === 'proposed' ? 'proposed' : 'stale',
    approval: null,
    rejection: null,
    revocation: null,
    auditTrail: [
      {
        at: now,
        actor: 'model',
        action: 'collected',
        revision: record.digest.revision,
        inputHash: record.digest.inputHash,
        note: '经 team-memory-jobs 模型管道生成，待人工核实审批'
      }
    ],
    createdAt: now,
    updatedAt: now
  }

  metaMap.byDigestId[meta.digestId] = meta
  saveMetaMap(store, projectId, metaMap, now)
  return meta
}

// ==================== 实时有效性评估与只读视图 ====================

function synthesizeFallbackMeta(record: TeamDigestRecord): LearningCandidateMeta {
  const digest = record.digest
  const logicalKey = computeTeamDigestLogicalKey({
    projectId: digest.projectId,
    kind: digest.kind,
    subjectMemberId: digest.subjectMemberId ?? null,
    contextKey: digest.contextKey,
    audienceRef: digest.audienceRef,
    topic: record.topic
  })
  const isModel = digest.origin === 'model'
  return {
    digestId: digest.id,
    logicalKey,
    projectId: digest.projectId,
    revision: digest.revision,
    inputHash: digest.inputHash,
    dedupeFingerprint: sha256Hex(JSON.stringify([digest.projectId, logicalKey])),
    targetType: 'knowledge',
    triggerSource: isModel ? 'model_extraction' : 'manual',
    problem: digest.payload.why ?? `候选主题：${record.topic}`,
    suggestion:
      digest.payload.suggestions[0] ??
      digest.payload.facts[0]?.text ??
      record.topic,
    appliesWhen: digest.payload.appliesWhen ?? `context=${digest.contextKey}`,
    scope: digest.audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT ? 'project' : 'task',
    hostFacts: isModel
      ? []
      : digest.payload.facts.map((f) => ({ text: f.text, refs: [...f.refs], sourceKind: 'task' as const })),
    modelInferences: isModel
      ? [
          ...digest.payload.facts.map((f) => ({
            text: f.text,
            source: 'model' as const,
            verified: false as const
          })),
          ...digest.payload.suggestions.map((s) => ({
            text: s,
            source: 'model' as const,
            verified: false as const
          }))
        ]
      : digest.payload.suggestions.map((s) => ({
          text: s,
          source: 'model' as const,
          verified: false as const
        })),
    evidenceSummary: {
      taskIds: digest.sourceRefs.filter((r) => r.kind === 'task').map((r) => r.id),
      runIds: digest.sourceRefs.filter((r) => r.kind === 'run').map((r) => r.id),
      artifactIds: digest.sourceRefs.filter((r) => r.kind === 'artifact').map((r) => r.id),
      decisionIds: digest.sourceRefs.filter((r) => r.kind === 'decision').map((r) => r.id),
      reviewInstanceId: null,
      reviewReportArtifactId: null,
      reviewEvidenceArtifactIds: [],
      workBriefTurnIds: [],
      failureSignature: null,
      recurrenceCount: 1
    },
    policyVersion: digest.policyVersion,
    planVersion: digest.planVersion ?? null,
    governanceStatus:
      digest.state === 'proposed'
        ? 'proposed'
        : digest.state === 'current'
          ? 'approved'
          : digest.state === 'forgotten'
            ? 'revoked'
            : digest.state === 'superseded'
              ? 'superseded'
              : 'stale',
    approval: null,
    rejection: null,
    revocation: null,
    auditTrail: [],
    createdAt: digest.updatedAt,
    updatedAt: digest.updatedAt
  }
}

function evaluateCandidateFreshness(
  store: AdeStore,
  projectId: string,
  record: TeamDigestRecord,
  meta: LearningCandidateMeta,
  rawRow?: SqlRow
): {
  isCurrentForRecall: boolean
  stalenessReason: string | null
  effectiveGovernanceStatus: LearningCandidateGovernanceStatus
  canApprove: boolean
  canReject: boolean
  canRevoke: boolean
} {
  const digest = record.digest
  const currentPolicy = getProjectLearningPolicyVersion(store, projectId)
  const dbPlan = currentConfirmedPlanVersion(store, projectId)
  const candidatePolicy = candidateGovernancePolicy(
    digest.origin, digest.policyVersion, record.authorizationVersion, digest.inputHash, meta
  )

  let stalenessReason: string | null = null
  if (digest.state === 'forgotten') {
    stalenessReason = meta.revocation
      ? `已撤回：${meta.revocation.reason}`
      : meta.rejection
        ? `已拒绝：${meta.rejection.reason}`
        : '候选已遗忘/撤回'
  } else if (digest.state === 'superseded') {
    stalenessReason = '已被更新版本替代'
  } else if (digest.state === 'stale') {
    stalenessReason = '候选已过期或失效'
  } else if (candidatePolicy === null) {
    stalenessReason = '无法核实候选的项目学习政策版本'
  } else if (candidatePolicy !== currentPolicy) {
    stalenessReason = `政策版本已过期（候选 ${candidatePolicy}，当前 ${currentPolicy}）`
  } else if (digest.state === 'proposed' && digest.planVersion !== undefined && dbPlan > digest.planVersion) {
    stalenessReason = `计划版本已推进（候选 v${digest.planVersion}，当前 v${dbPlan}）`
  }

  // 待审阅与已批准候选均要求全部来源指纹与权限保持有效。
  if (!stalenessReason) {
    const inspected = inspectTeamSourceRefs(store, projectId, digest.sourceRefs)
    if (!inspected.ok) {
      stalenessReason = `来源已失效或不可用（${inspected.reason ?? 'invalid'}）`
    } else if (
      digest.audienceRef === TEAM_DIGEST_AUDIENCE_PROJECT &&
      inspected.scopes.some((s) => s !== 'project')
    ) {
      stalenessReason = '来源权限已收紧为受限/任务私有，不可作为项目级经验'
    } else {
      const savedTokens = parseJsonArray<string>(rawRow?.source_tokens_json)
      const tokenMismatch =
        savedTokens.length !== inspected.tokens.length ||
        savedTokens.some((token, i) => token !== inspected.tokens[i])
      if (tokenMismatch) {
        stalenessReason = '来源内容或版本已变更，需重新生成并复审'
      }
    }
  }

  if (!stalenessReason && meta.terminalFeedback && !terminalFeedbackCurrent(store, projectId, meta.evidenceSummary.taskIds[0] ?? '', meta.terminalFeedback)) {
    stalenessReason = '终态运行回执或已核验文件已变更，需重新复盘'
  }

  // 若为已批准 knowledge，额外校验 project_memory 与复盘批准哈希
  if (!stalenessReason && meta.approval && meta.targetType === 'knowledge') {
    const memory = meta.approval.memoryId ? store.getProjectMemory(meta.approval.memoryId) : null
    if (!memory) {
      stalenessReason = '已晋升的项目记忆已被删除'
    } else if (!isApprovedRetroMemory(store, projectId, memory)) {
      stalenessReason = '已晋升的项目记忆已修改或复盘批准已失效'
    } else if (!isLearningPromotionCurrent(store, projectId, memory)) {
      stalenessReason = '已晋升的项目记忆与原批准记录不一致'
    }
  }

  let effectiveGovernanceStatus: LearningCandidateGovernanceStatus = meta.governanceStatus
  if (meta.revocation) effectiveGovernanceStatus = 'revoked'
  else if (meta.rejection) effectiveGovernanceStatus = 'rejected'
  else if (stalenessReason && digest.state !== 'forgotten') {
    effectiveGovernanceStatus = digest.state === 'superseded' ? 'superseded' : 'stale'
  } else if (meta.approval && digest.state === 'current') {
    effectiveGovernanceStatus = 'approved'
  } else if (digest.state === 'proposed') {
    effectiveGovernanceStatus = 'proposed'
  }

  const isCurrentForRecall =
    stalenessReason === null &&
    // A hard-guard proposal is only a governance work item, never a recalled active rule.
    meta.terminalFeedback?.ruleKind !== 'hard_guard_proposal' &&
    digest.state === 'current' &&
    meta.approval !== null &&
    meta.approval.approvedRevision === digest.revision &&
    meta.approval.approvedInputHash === digest.inputHash

  const canApprove = digest.state === 'proposed' && stalenessReason === null
  const canReject = digest.state === 'proposed'
  const canRevoke = meta.approval !== null && !meta.revocation && digest.state !== 'forgotten'

  return {
    isCurrentForRecall,
    stalenessReason,
    effectiveGovernanceStatus,
    canApprove,
    canReject,
    canRevoke
  }
}

function buildCandidateView(
  store: AdeStore,
  projectId: string,
  record: TeamDigestRecord,
  meta: LearningCandidateMeta,
  rawRow?: SqlRow
): LearningCandidateView {
  const freshness = evaluateCandidateFreshness(store, projectId, record, meta, rawRow)
  return {
    id: record.digest.id,
    projectId: record.digest.projectId,
    kind: 'memory_candidate',
    topic: record.topic,
    contextKey: record.digest.contextKey,
    audienceRef: record.digest.audienceRef,
    origin: record.digest.origin,
    state: record.digest.state,
    revision: record.digest.revision,
    inputHash: record.digest.inputHash,
    policyVersion: candidateGovernancePolicy(
      record.digest.origin, record.digest.policyVersion, record.authorizationVersion, record.digest.inputHash, meta
    ),
    planVersion: record.digest.planVersion ?? null,
    sourceRefs: record.digest.sourceRefs.map((r) => ({ ...r })),
    payload: record.digest.payload,
    updatedAt: record.digest.updatedAt,
    targetType: meta.targetType,
    triggerSource: meta.triggerSource,
    problem: meta.problem,
    suggestion: meta.suggestion,
    appliesWhen: meta.appliesWhen,
    scope: meta.scope,
    hostFacts: meta.hostFacts,
    modelInferences: meta.modelInferences,
    evidenceSummary: meta.evidenceSummary,
    ...(meta.terminalFeedback ? { terminalFeedback: meta.terminalFeedback } : {}),
    governanceStatus: freshness.effectiveGovernanceStatus,
    approval: meta.approval,
    rejection: meta.rejection,
    revocation: meta.revocation,
    auditTrail: meta.auditTrail,
    isCurrentForRecall: freshness.isCurrentForRecall,
    stalenessReason: freshness.stalenessReason,
    canApprove: freshness.canApprove,
    canReject: freshness.canReject,
    canRevoke: freshness.canRevoke
  }
}

export interface ListLearningCandidatesQuery {
  projectId: string
  viewer: TeamDigestViewer
  states?: TeamDigestState[]
  targetTypes?: LearningCandidateTargetType[]
  /** Accepted for compatibility. Forgotten candidate details remain withheld. */
  includeDecided?: boolean
  limit?: number
  now?: string
}

/**
 * 列出当前请求人有权查看的组织学习候选（复用 listMemoryIndex 严格 ACL 校验）。
 * 跨项目、非活跃成员或无权查看的来源均被屏蔽，绝不泄漏正文。
 */
export function listLearningCandidates(
  store: AdeStore,
  query: ListLearningCandidatesQuery
): LearningCandidateOverview {
  const now = query.now ?? nowIso()
  const policyVersion = getProjectLearningPolicyVersion(store, query.projectId)
  const states: TeamDigestState[] = query.states ?? ['proposed', 'current', 'stale', 'superseded']
  const page = listMemoryIndex(store, {
    projectId: query.projectId,
    viewer: query.viewer,
    kind: 'memory_candidate',
    states,
    limit: query.limit ?? TEAM_DIGEST_LIMITS.maxPageSize,
    now
  })

  if (page.deniedReason) {
    return {
      projectId: query.projectId,
      policyVersion,
      asOf: page.asOf,
      items: [],
      deniedReason: page.deniedReason,
      withheldCount: 0,
      counts: { proposed: 0, approved: 0, stale: 0, rejected: 0, revoked: 0 },
      approvedKnowledgeCount: 0,
      governanceTaskCount: 0
    }
  }

  const metaMap = loadMetaMap(store, query.projectId)
  const items: LearningCandidateView[] = []

  for (const record of page.items) {
    // 仅展示纳入组织学习上下文或已登记元数据的候选；不干扰旧测试里不相关的裸 memory_candidate
    const meta = metaMap.byDigestId[record.digest.id]
    if (!meta && record.digest.contextKey !== LEARNING_CANDIDATE_CONTEXT_KEY) continue
    const effectiveMeta = meta ?? synthesizeFallbackMeta(record)
    if (query.targetTypes && !query.targetTypes.includes(effectiveMeta.targetType)) continue
    const rawRow = store.db
      .prepare('SELECT source_tokens_json FROM team_memory_digests WHERE id = ?')
      .get(record.digest.id) as SqlRow | undefined
    items.push(buildCandidateView(store, query.projectId, record, effectiveMeta, rawRow))
  }

  const counts = { proposed: 0, approved: 0, stale: 0, rejected: 0, revoked: 0 }
  let approvedKnowledgeCount = 0
  let governanceTaskCount = 0
  for (const item of items) {
    if (item.governanceStatus === 'proposed') counts.proposed += 1
    else if (item.governanceStatus === 'approved') counts.approved += 1
    else if (item.governanceStatus === 'rejected') counts.rejected += 1
    else if (item.governanceStatus === 'revoked') counts.revoked += 1
    else counts.stale += 1
    if (item.isCurrentForRecall && item.targetType === 'knowledge') approvedKnowledgeCount += 1
    if (item.approval?.governanceTaskId && item.governanceStatus === 'approved') governanceTaskCount += 1
  }

  return {
    projectId: query.projectId,
    policyVersion,
    asOf: page.asOf,
    items,
    withheldCount: page.withheld.length,
    counts,
    approvedKnowledgeCount,
    governanceTaskCount
  }
}

export function getLearningCandidate(
  store: AdeStore,
  query: { projectId: string; candidateId: string; viewer: TeamDigestViewer; now?: string }
): { item: LearningCandidateView | null; withheldReason: string | null } {
  const result = getTeamDigest(store, {
    projectId: query.projectId,
    id: query.candidateId,
    viewer: query.viewer,
    now: query.now
  })
  if (!result.item) {
    return { item: null, withheldReason: result.withheldReason }
  }
  if (result.item.digest.kind !== 'memory_candidate') {
    return { item: null, withheldReason: null }
  }
  const metaMap = loadMetaMap(store, query.projectId)
  const meta = metaMap.byDigestId[result.item.digest.id] ?? synthesizeFallbackMeta(result.item)
  const rawRow = store.db
    .prepare('SELECT source_tokens_json FROM team_memory_digests WHERE id = ?')
    .get(result.item.digest.id) as SqlRow | undefined
  return {
    item: buildCandidateView(store, query.projectId, result.item, meta, rawRow),
    withheldReason: null
  }
}

// ==================== 正式晋升（批准）/ 拒绝 / 撤回 / 政策版本 ====================

function ensureLearningArchiveObjective(
  store: AdeStore,
  projectId: string,
  now: string
): Objective {
  const existing = store.db
    .prepare(
      `SELECT id FROM objectives
       WHERE project_id = ? AND title = ? AND cycle_start = ? AND cycle_end = ? AND status = 'closed'
       ORDER BY created_at ASC LIMIT 1`
    )
    .get(
      projectId,
      LEARNING_ARCHIVE_OBJECTIVE_TITLE,
      LEARNING_ARCHIVE_CYCLE_DATE,
      LEARNING_ARCHIVE_CYCLE_DATE
    ) as { id?: string } | undefined
  if (existing?.id) {
    return store.getObjective(String(existing.id))!
  }
  const created = store.createObjective({
    projectId,
    title: LEARNING_ARCHIVE_OBJECTIVE_TITLE,
    cycleStart: LEARNING_ARCHIVE_CYCLE_DATE,
    cycleEnd: LEARNING_ARCHIVE_CYCLE_DATE,
    source: 'ceo',
    createdAt: now
  })
  store.closeObjective(created.id, now)
  return store.getObjective(created.id)!
}

function buildGovernanceRetroReport(
  lesson: string,
  meta: LearningCandidateMeta,
  sourceRefs: readonly TeamSourceRef[]
): RetroReport {
  return {
    score: { score: null, verdict: 'no_data', evaluatedCount: 0, missingDataCount: 0 },
    keyResults: [],
    attribution: {
      heading: LEARNING_RETRO_ATTRIBUTION_HEADING,
      lines: [
        `候选 ID=${meta.digestId}（v${meta.revision}，inputHash=${meta.inputHash}）`,
        `来源引用=${sourceRefs.map((r) => `${r.kind}:${r.id}:v${r.version}`).join('、')}`
      ]
    },
    workflow: {
      heading: '已核实问题与事实',
      lines: [meta.problem, ...meta.hostFacts.map((f) => f.text)]
    },
    goalSetting: {
      heading: '适用范围',
      lines: [meta.appliesWhen]
    },
    lessons: [lesson],
    skillRevisionProposals: [],
    nextCycleDraft: null
  }
}

function writeGovernanceProposalArtifact(
  store: AdeStore,
  projectId: string,
  task: Task,
  meta: LearningCandidateMeta,
  sourceRefs: readonly TeamSourceRef[],
  note: string,
  approvedBy: string,
  now: string
): Asset | null {
  const project = store.getProject(projectId)
  const dir = project?.projectDir
  if (!dir || !existsSync(dir)) return null
  try {
    if (!statSync(dir).isDirectory()) return null
    const proposalDir = join(dir, 'artifacts', 'learning-proposals')
    mkdirSync(proposalDir, { recursive: true })
    const filePath = join(proposalDir, `${meta.digestId}-r${meta.revision}.md`)
    const label = meta.targetType === 'skill_change' ? '技能修订提案' : '回归检查提案'
    const markdown = [
      `# [组织学习治理] ${label}`,
      '',
      `- 候选 ID：${meta.digestId} (revision ${meta.revision})`,
      `- 输入哈希：\`${meta.inputHash}\``,
      `- 政策版本：${meta.policyVersion}`,
      `- 审批人：${approvedBy} (${now})`,
      `- 审批意见：${note}`,
      `- 适用范围：${meta.appliesWhen}`,
      `- 同类出现次数：${meta.evidenceSummary.recurrenceCount}`,
      '',
      '## 问题描述',
      meta.problem,
      '',
      '## 建议改动（仅提案，未经人工与既有 D5 验收不得生效）',
      meta.suggestion,
      '',
      '## 已核实宿主事实',
      ...(meta.hostFacts.length > 0 ? meta.hostFacts.map((f) => `- ${f.text}`) : ['- （无）']),
      '',
      '## 未核实自述 / 模型推断（仅供参考）',
      ...(meta.modelInferences.length > 0
        ? meta.modelInferences.map((inf) => `- ${inf.text}`)
        : ['- （无）']),
      '',
      '## 来源引用',
      ...sourceRefs.map((r) => `- \`${r.kind}:${r.id}:v${r.version}\``),
      '',
      ...(meta.terminalFeedback ? [
        '## 终态复盘（不等于根因已经证明）',
        '来源运行：' + meta.terminalFeedback.sourceRunId,
        '现象：' + meta.terminalFeedback.phenomenon,
        '根因：' + meta.terminalFeedback.rootCause,
        '建议修复：' + meta.terminalFeedback.proposedFix,
        '验证要求：' + meta.terminalFeedback.verification,
        '规则类型：' + meta.terminalFeedback.ruleKind + '；仅提案',
        ''
      ] : []),
      '## 安全边界',
      '- 本提案不会自动修改任何权限、Skill 文件、测试文件或 Runtime 绑定。',
      '- 须由人工评审并通过既有 D5 验收流程后方可实施。',
      ''
    ].join('\n')
    writeFileSync(filePath, markdown, 'utf-8')
    const sha256 = sha256Hex(markdown)
    return store.createAsset({
      projectId,
      taskId: task.id,
      kind: 'document',
      filePath,
      sha256,
      versionNo: 1,
      verificationStatus: 'pending_verification',
      metadataJson: JSON.stringify({
        source: 'organization_learning_proposal',
        candidateId: meta.digestId,
        candidateRevision: meta.revision,
        candidateInputHash: meta.inputHash,
        targetType: meta.targetType
      })
    })
  } catch {
    // 候选文件落盘失败不阻断治理任务创建
    return null
  }
}

/**
 * 有权人工审批指定 revision + inputHash 的组织学习候选。
 * - knowledge：走正式 retrospectives + project_memory (approvedContentHash) 路径；
 * - skill_change / regression_check：生成治理任务与候选提案产物（绝不自动改权限/Skill/测试/runtime）。
 */
export function approveLearningCandidate(
  store: AdeStore,
  input: ApproveLearningCandidateInput,
  options: LearningHumanActionOptions
): LearningCandidateView {
  const project = store.getProject(input.projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)

  const verifiedAction = assertHostAuthorizedHumanAction(
    store,
    input.projectId,
    options?.hostAction,
    'approve_learning_candidate',
    input.candidateId
  )
  const actorMemberId = verifiedAction.actorMemberId
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (!note) fail('LEARNING_CANDIDATE_INVALID', '批准组织学习候选必须填写审批说明（note）')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    fail('LEARNING_CANDIDATE_INVALID', '必须指定有效的 expectedRevision')
  }
  const expectedInputHash = typeof input.expectedInputHash === 'string' ? input.expectedInputHash.trim() : ''
  if (!expectedInputHash) {
    fail('LEARNING_CANDIDATE_INVALID', '必须指定有效的 expectedInputHash')
  }

  const now = resolveHumanActionClock(options, verifiedAction)
  const row = store.db
    .prepare("SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ? AND kind = 'memory_candidate'")
    .get(input.candidateId, input.projectId) as SqlRow | undefined
  if (!row) fail('LEARNING_CANDIDATE_NOT_FOUND', `组织学习候选不存在：${input.candidateId}`)

  const currentRevision = Number(row.revision)
  const currentInputHash = String(row.input_hash)
  const currentState = String(row.state) as TeamDigestState
  const currentPolicy = getProjectLearningPolicyVersion(store, input.projectId)
  const metaMap = loadMetaMap(store, input.projectId)
  const storedMeta = metaMap.byDigestId[input.candidateId]
  const candidatePolicy = candidateGovernancePolicy(
    String(row.origin), String(row.policy_version), String(row.authorization_version), currentInputHash, storedMeta
  )
  const rowPlan = row.plan_version == null ? null : Number(row.plan_version)

  if (currentRevision !== input.expectedRevision) {
    fail(
      'LEARNING_CANDIDATE_REVISION_MISMATCH',
      `候选版本已变化（预期 v${input.expectedRevision}，当前 v${currentRevision}），请刷新核对后再批准`
    )
  }
  if (currentInputHash !== expectedInputHash) {
    fail(
      'LEARNING_CANDIDATE_HASH_MISMATCH',
      '候选内容/来源哈希已变化，拒绝沿用旧哈希批准'
    )
  }
  if (currentState !== 'proposed') {
    fail(
      'LEARNING_CANDIDATE_STATE_INVALID',
      `只有待审阅（proposed）候选可以批准，当前状态为 ${currentState}`
    )
  }

  if (candidatePolicy !== currentPolicy) {
    transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'stale',
      expectedRevision: currentRevision,
      now
    })
    fail(
      'LEARNING_POLICY_EXPIRED',
      `候选所属政策版本 ${candidatePolicy ?? '未知'} 已过期（当前 ${currentPolicy}），不能批准`
    )
  }

  const dbPlan = currentConfirmedPlanVersion(store, input.projectId)
  if (rowPlan !== null && dbPlan > rowPlan) {
    transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'stale',
      expectedRevision: currentRevision,
      now
    })
    fail(
      'LEARNING_CANDIDATE_EXPIRED',
      `候选基于旧计划版本 v${rowPlan}（当前已生效 v${dbPlan}），已标记过期，请基于当前版本重新采集`
    )
  }

  const sourceRefs = parseJsonArray<TeamSourceRef>(row.source_refs_json)
  const savedTokens = parseJsonArray<string>(row.source_tokens_json)
  const inspected = inspectTeamSourceRefs(store, input.projectId, sourceRefs)
  const tokensValid =
    inspected.ok &&
    inspected.tokens.length === savedTokens.length &&
    savedTokens.every((t, i) => t === inspected.tokens[i])
  const scopeValid =
    String(row.audience_ref) !== TEAM_DIGEST_AUDIENCE_PROJECT ||
    (inspected.ok && inspected.scopes.every((s) => s === 'project'))
  if (!tokensValid || !scopeValid) {
    transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'stale',
      expectedRevision: currentRevision,
      now
    })
    fail(
      'LEARNING_SOURCE_INVALID',
      `候选来源已变更、失效或权限已收紧（${inspected.reason ?? 'token_or_scope_changed'}），拒绝批准`
    )
  }

  const viewer: TeamDigestViewer = {
    principalId: actorMemberId,
    authorizationVersion: verifiedAction.authorizationVersion
  }
  const visible = getTeamDigest(store, {
    projectId: input.projectId,
    id: input.candidateId,
    viewer,
    now
  })
  if (!visible.item) {
    fail(
      'LEARNING_SOURCE_INVALID',
      `审批人当前无权查看候选来源（${visible.withheldReason ?? 'forbidden'}），拒绝批准`
    )
  }

  const meta = storedMeta ?? synthesizeFallbackMeta(visible.item)

  let promotedKnowledge = false
  const updatedView = withTransaction(store, () => {
    if (candidatePolicy !== getProjectLearningPolicyVersion(store, input.projectId)) {
      fail('LEARNING_POLICY_EXPIRED', '候选所属政策版本已过期，不能批准')
    }
    let retrospectiveId: string | null = null
    let memoryId: string | null = null
    let memoryContentHash: string | null = null
    let governanceTaskId: string | null = null
    let governanceArtifactId: string | null = null

    if (meta.targetType === 'knowledge') {
      const finalLesson = (input.editedLesson ?? meta.suggestion).trim()
      if (!finalLesson) {
        fail('LEARNING_CANDIDATE_INVALID', '晋升为已批准经验的文本不能为空')
      }
      if (countMemoryChars(finalLesson) > LEARNING_CANDIDATE_LIMITS.maxLessonChars) {
        fail(
          'LEARNING_CANDIDATE_INVALID',
          `经验文本超过 ${LEARNING_CANDIDATE_LIMITS.maxLessonChars} 字上限`
        )
      }
      const archiveObjective = ensureLearningArchiveObjective(store, input.projectId, now)
      const retro = store.createRetrospective({
        objectiveId: archiveObjective.id,
        projectId: input.projectId,
        report: buildGovernanceRetroReport(finalLesson, meta, sourceRefs),
        createdAt: now
      })
      store.setRetrospectiveReview(retro.id, 'approved', note)
      const memory = store.createProjectMemory({
        projectId: input.projectId,
        content: finalLesson,
        source: 'retro',
        sourceRetrospectiveId: retro.id,
        createdAt: now
      })
      retrospectiveId = retro.id
      memoryId = memory.id
      memoryContentHash = memory.approvedContentHash ?? null
      metaMap.byMemoryId[memory.id] = meta.digestId
      promotedKnowledge = true
    } else {
      const kindLabel = meta.targetType === 'skill_change' ? '技能修订' : '回归检查'
      const governanceTask = store.createTask({
        projectId: input.projectId,
        title: `[组织学习治理·${kindLabel}] ${truncateText(meta.suggestion, 72)}`,
        description: [
          `来源候选：${meta.digestId} (v${meta.revision}, hash=${meta.inputHash})`,
          `问题：${meta.problem}`,
          `建议：${meta.suggestion}`,
          `适用范围：${meta.appliesWhen}`,
          `审批人：${actorMemberId}；审批说明：${note}`,
          '边界声明：本任务仅代表治理提案，系统不会自动修改权限、Skill、测试或 Runtime；实施前须经人工审核与既有 D5 验收。'
        ].join('\n'),
        taskType: 'compliance',
        agentRole: 'growth_analyst',
        priority: 'P1',
        deliverable: `${kindLabel}提案文档与人工/D5 验收记录`,
        acceptanceCriteria: [
          '明确核对原失败/质检证据来源引用，确认提案与事实一致',
          '不自动修改权限、Skill 文件、测试或 Runtime 配置',
          '由人工复核并通过既有 D5 质量验收后再决定是否合入'
        ]
      })
      governanceTaskId = governanceTask.id
      const proposalAsset = writeGovernanceProposalArtifact(
        store,
        input.projectId,
        governanceTask,
        meta,
        sourceRefs,
        note,
        actorMemberId,
        now
      )
      governanceArtifactId = proposalAsset?.id ?? null
    }

    const transitioned = transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'current',
      expectedRevision: input.expectedRevision,
      hostVerified: true,
      now
    })

    const approvalRecord: LearningCandidateApprovalRecord = {
      approvedRevision: transitioned.digest.revision,
      approvedInputHash: transitioned.digest.inputHash,
      approvedBy: actorMemberId,
      approvedAt: now,
      note,
      retrospectiveId,
      memoryId,
      memoryContentHash,
      governanceTaskId,
      governanceArtifactId
    }

    meta.governanceStatus = 'approved'
    meta.approval = approvalRecord
    meta.updatedAt = now
    meta.auditTrail = [
      ...meta.auditTrail,
      {
        at: now,
        actor: actorMemberId,
        action: 'approved',
        revision: transitioned.digest.revision,
        inputHash: transitioned.digest.inputHash,
        note
      }
    ]
    metaMap.byDigestId[meta.digestId] = meta
    saveMetaMap(store, input.projectId, metaMap, now)

    store.recordAudit({
      projectId: input.projectId,
      taskId: governanceTaskId ?? meta.evidenceSummary.taskIds[0] ?? null,
      actor: actorMemberId,
      action: 'learning.candidate_approved',
      eventType: 'organization_learning',
      decision: 'allowed',
      reason: note,
      beforeJson: JSON.stringify({ state: 'proposed', revision: currentRevision, inputHash: currentInputHash }),
      afterJson: JSON.stringify({
        state: 'current',
        revision: transitioned.digest.revision,
        inputHash: transitioned.digest.inputHash,
        targetType: meta.targetType,
        retrospectiveId,
        memoryId,
        memoryContentHash,
        governanceTaskId,
        governanceArtifactId
      }),
      metadataJson: JSON.stringify({
        candidateId: meta.digestId,
        approvedBy: actorMemberId,
        approvedRevision: transitioned.digest.revision,
        approvedInputHash: transitioned.digest.inputHash,
        policyVersion: transitioned.digest.policyVersion
      })
    })

    const freshRow = store.db
      .prepare('SELECT source_tokens_json FROM team_memory_digests WHERE id = ?')
      .get(meta.digestId) as SqlRow | undefined
    return buildCandidateView(store, input.projectId, transitioned, meta, freshRow)
  })

  if (promotedKnowledge) {
    writeMemoryFileSync(store, input.projectId)
  }
  return updatedView
}

/**
 * 拒绝待审阅的组织学习候选：标记为 forgotten 并写入墓碑，防止重放复活，保留完整审计。
 */
export function rejectLearningCandidate(
  store: AdeStore,
  input: RejectLearningCandidateInput,
  options: LearningHumanActionOptions
): LearningCandidateView {
  const project = store.getProject(input.projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)

  const verifiedAction = assertHostAuthorizedHumanAction(
    store,
    input.projectId,
    options?.hostAction,
    'reject_learning_candidate',
    input.candidateId
  )
  const actorMemberId = verifiedAction.actorMemberId
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) fail('LEARNING_CANDIDATE_INVALID', '拒绝候选必须填写原因（reason）')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    fail('LEARNING_CANDIDATE_INVALID', '必须指定有效的 expectedRevision')
  }
  const expectedInputHash = typeof input.expectedInputHash === 'string' ? input.expectedInputHash.trim() : ''
  if (!expectedInputHash) {
    fail('LEARNING_CANDIDATE_INVALID', '必须指定有效的 expectedInputHash')
  }

  const now = resolveHumanActionClock(options, verifiedAction)
  const row = store.db
    .prepare("SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ? AND kind = 'memory_candidate'")
    .get(input.candidateId, input.projectId) as SqlRow | undefined
  if (!row) fail('LEARNING_CANDIDATE_NOT_FOUND', `组织学习候选不存在：${input.candidateId}`)
  if (Number(row.revision) !== input.expectedRevision) {
    fail('LEARNING_CANDIDATE_REVISION_MISMATCH', '候选版本已变化，请刷新后重试')
  }
  if (String(row.input_hash) !== expectedInputHash) {
    fail('LEARNING_CANDIDATE_HASH_MISMATCH', '候选哈希已变化，请刷新后重试')
  }
  if (String(row.state) !== 'proposed') {
    fail('LEARNING_CANDIDATE_STATE_INVALID', `只有 proposed 候选可拒绝，当前状态为 ${String(row.state)}`)
  }

  return withTransaction(store, () => {
    const transitioned = transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'forgotten',
      expectedRevision: input.expectedRevision,
      now
    })
    const metaMap = loadMetaMap(store, input.projectId)
    const meta = metaMap.byDigestId[input.candidateId] ?? synthesizeFallbackMeta(transitioned)
    meta.governanceStatus = 'rejected'
    meta.rejection = { actorMemberId, at: now, reason }
    meta.updatedAt = now
    meta.auditTrail = [
      ...meta.auditTrail,
      {
        at: now,
        actor: actorMemberId,
        action: 'rejected',
        revision: meta.revision,
        inputHash: meta.inputHash,
        note: reason
      }
    ]
    metaMap.byDigestId[meta.digestId] = meta
    saveMetaMap(store, input.projectId, metaMap, now)

    store.recordAudit({
      projectId: input.projectId,
      actor: actorMemberId,
      action: 'learning.candidate_rejected',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason,
      beforeJson: JSON.stringify({ state: 'proposed', revision: meta.revision, inputHash: meta.inputHash }),
      afterJson: JSON.stringify({ state: 'forgotten', governanceStatus: 'rejected' }),
      metadataJson: JSON.stringify({ candidateId: meta.digestId, rejectedBy: actorMemberId })
    })

    return buildCandidateView(store, input.projectId, transitioned, meta)
  })
}

function invalidatePromotedArtifactsForMeta(
  store: AdeStore,
  projectId: string,
  meta: LearningCandidateMeta,
  reason: string,
  now: string
): boolean {
  let memoryTouched = false
  if (meta.approval?.retrospectiveId) {
    const retro = store.getRetrospective(meta.approval.retrospectiveId)
    if (retro && retro.projectId === projectId && retro.reviewStatus === 'approved') {
      store.setRetrospectiveReview(retro.id, 'rejected', reason)
    }
  }
  if (meta.approval?.memoryId) {
    const existing = store.getProjectMemory(meta.approval.memoryId)
    if (existing && existing.projectId === projectId) {
      store.deleteProjectMemory(existing.id)
      memoryTouched = true
    }
  }
  if (meta.approval?.governanceTaskId) {
    const task = store.getTask(meta.approval.governanceTaskId)
    if (task && task.projectId === projectId && task.status === 'todo') {
      store.db
        .prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE id = ?')
        .run(`原组织学习批准已失效：${reason}`, now, task.id)
    }
  }
  return memoryTouched
}

/**
 * 撤回已批准的组织学习候选：
 * - 使关联的复盘批准失效、移除已晋升的 project_memory（及检索索引）、重导 MEMORY.md；
 * - 将 TeamDigest 置为 forgotten 并写墓碑、清缓存；
 * - 后续 plan-learning / Manager / 统一记忆均不可继续召回，审计留痕完整。
 */
export function revokeLearningCandidate(
  store: AdeStore,
  input: RevokeLearningCandidateInput,
  options: LearningHumanActionOptions
): LearningCandidateView {
  const project = store.getProject(input.projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)

  const verifiedAction = assertHostAuthorizedHumanAction(
    store,
    input.projectId,
    options?.hostAction,
    'revoke_learning_candidate',
    input.candidateId
  )
  const actorMemberId = verifiedAction.actorMemberId
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) fail('LEARNING_CANDIDATE_INVALID', '撤回批准必须填写原因（reason）')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    fail('LEARNING_CANDIDATE_INVALID', '撤回批准必须指定有效的 expectedRevision')
  }
  const expectedInputHash = typeof input.expectedInputHash === 'string' ? input.expectedInputHash.trim() : ''
  if (!expectedInputHash) {
    fail('LEARNING_CANDIDATE_INVALID', '撤回批准必须指定有效的 expectedInputHash')
  }

  const now = resolveHumanActionClock(options, verifiedAction)
  const row = store.db
    .prepare("SELECT * FROM team_memory_digests WHERE id = ? AND project_id = ? AND kind = 'memory_candidate'")
    .get(input.candidateId, input.projectId) as SqlRow | undefined
  if (!row) fail('LEARNING_CANDIDATE_NOT_FOUND', `组织学习候选不存在：${input.candidateId}`)

  const currentRevision = Number(row.revision)
  const currentInputHash = String(row.input_hash)
  if (currentRevision !== input.expectedRevision) {
    fail(
      'LEARNING_CANDIDATE_REVISION_MISMATCH',
      `候选版本已变化（预期 v${input.expectedRevision}，当前 v${currentRevision}），拒绝按旧版本撤回`
    )
  }
  if (currentInputHash !== expectedInputHash) {
    fail('LEARNING_CANDIDATE_HASH_MISMATCH', '候选哈希已变化，拒绝按旧哈希撤回')
  }

  const metaMap = loadMetaMap(store, input.projectId)
  const meta = metaMap.byDigestId[input.candidateId]
  if (!meta || !meta.approval) {
    fail('LEARNING_CANDIDATE_STATE_INVALID', '该候选尚未批准，无法撤回（未批准候选请使用拒绝操作）')
  }
  if (meta.revocation) {
    fail('LEARNING_CANDIDATE_STATE_INVALID', '该批准已撤回，不能重复撤回')
  }
  if (
    meta.approval.approvedRevision !== currentRevision ||
    meta.approval.approvedInputHash !== currentInputHash
  ) {
    fail('LEARNING_CANDIDATE_STATE_INVALID', '候选当前版本/哈希与原批准记录不一致，拒绝模糊撤回')
  }

  let memoryTouched = false
  const view = withTransaction(store, () => {
    memoryTouched = invalidatePromotedArtifactsForMeta(
      store,
      input.projectId,
      meta,
      `已撤回：${reason}`,
      now
    )
    const transitioned = transitionTeamDigestState(store, {
      projectId: input.projectId,
      id: input.candidateId,
      state: 'forgotten',
      expectedRevision: Number(row.revision),
      now
    })
    meta.governanceStatus = 'revoked'
    meta.revocation = { actorMemberId, at: now, reason }
    meta.updatedAt = now
    meta.auditTrail = [
      ...meta.auditTrail,
      {
        at: now,
        actor: actorMemberId,
        action: 'revoked',
        revision: meta.revision,
        inputHash: meta.inputHash,
        note: reason
      }
    ]
    metaMap.byDigestId[meta.digestId] = meta
    saveMetaMap(store, input.projectId, metaMap, now)
    clearTeamMemoryCache(store, input.projectId)

    store.recordAudit({
      projectId: input.projectId,
      taskId: meta.approval?.governanceTaskId ?? meta.evidenceSummary.taskIds[0] ?? null,
      actor: actorMemberId,
      action: 'learning.candidate_revoked',
      eventType: 'organization_learning',
      decision: 'blocked',
      reason,
      beforeJson: JSON.stringify({
        state: String(row.state),
        approval: meta.approval
      }),
      afterJson: JSON.stringify({
        state: 'forgotten',
        governanceStatus: 'revoked',
        revokedBy: actorMemberId,
        revokedAt: now
      }),
      metadataJson: JSON.stringify({
        candidateId: meta.digestId,
        memoryId: meta.approval?.memoryId ?? null,
        retrospectiveId: meta.approval?.retrospectiveId ?? null,
        governanceTaskId: meta.approval?.governanceTaskId ?? null
      })
    })

    return buildCandidateView(store, input.projectId, transitioned, meta)
  })

  if (memoryTouched) {
    writeMemoryFileSync(store, input.projectId)
  }
  return view
}

/**
 * 切换项目组织学习政策版本（例如政策更新/合规口径调整）：
 * 旧政策版本下未批准的 proposed 候选与已批准的 current 候选自动标为 stale，
 * 旧政策晋升的 knowledge 立即退出规划与上下文召回，保留审计。
 */
export function setProjectLearningPolicyVersion(
  store: AdeStore,
  input: SetLearningPolicyVersionInput,
  options: LearningHumanActionOptions
): { policyVersion: string; expiredCandidateIds: string[] } {
  const project = store.getProject(input.projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)

  const verifiedAction = assertHostAuthorizedHumanAction(
    store,
    input.projectId,
    options?.hostAction,
    'set_learning_policy_version'
  )
  const actorMemberId = verifiedAction.actorMemberId
  const policyVersion = typeof input.policyVersion === 'string' ? input.policyVersion.trim() : ''
  if (!policyVersion || policyVersion.length > 128) {
    fail('LEARNING_CANDIDATE_INVALID', 'policyVersion 必须为 1..128 字符的非空字符串')
  }
  const expectedPolicyVersion =
    typeof input.expectedPolicyVersion === 'string' ? input.expectedPolicyVersion.trim() : ''
  if (!expectedPolicyVersion || expectedPolicyVersion.length > 128) {
    fail('LEARNING_CANDIDATE_INVALID', '更新政策版本必须指定有效的 expectedPolicyVersion')
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) fail('LEARNING_CANDIDATE_INVALID', '更新政策版本必须填写说明（reason）')

  const now = resolveHumanActionClock(options, verifiedAction)
  const previousPolicy = getProjectLearningPolicyVersion(store, input.projectId)
  if (previousPolicy !== expectedPolicyVersion) {
    fail(
      'LEARNING_POLICY_VERSION_MISMATCH',
      `政策版本已变化（预期 ${expectedPolicyVersion}，当前 ${previousPolicy}），拒绝重放或模糊批量变更`
    )
  }
  if (previousPolicy === policyVersion) {
    return { policyVersion, expiredCandidateIds: [] }
  }

  let memoryTouched = false
  const expiredCandidateIds: string[] = []

  withTransaction(store, () => {
    const policyRecord: StoredLearningPolicy = {
      policyVersion,
      updatedAt: now,
      updatedBy: actorMemberId,
      reason
    }
    writeTeamMemoryAppJson(store, `${POLICY_KEY_PREFIX}${input.projectId}`, policyRecord, now)

    const metaMap = loadMetaMap(store, input.projectId)
    for (const meta of Object.values(metaMap.byDigestId)) {
      if (meta.governanceStatus === 'rejected' || meta.governanceStatus === 'revoked') continue
      const row = store.db
        .prepare('SELECT revision, state, origin, policy_version, input_hash, authorization_version FROM team_memory_digests WHERE id = ? AND project_id = ?')
        .get(meta.digestId, input.projectId) as SqlRow | undefined
      if (row && candidateGovernancePolicy(
        String(row.origin), String(row.policy_version), String(row.authorization_version), String(row.input_hash), meta
      ) === policyVersion) continue
      if (row && (row.state === 'proposed' || row.state === 'current')) {
        transitionTeamDigestState(store, {
          projectId: input.projectId,
          id: meta.digestId,
          state: 'stale',
          expectedRevision: Number(row.revision),
          now
        })
      }
      if (invalidatePromotedArtifactsForMeta(store, input.projectId, meta, `政策已更新为 ${policyVersion}：${reason}`, now)) {
        memoryTouched = true
      }
      meta.governanceStatus = 'stale'
      meta.updatedAt = now
      meta.auditTrail = [
        ...meta.auditTrail,
        {
          at: now,
          actor: actorMemberId,
          action: 'expired',
          revision: meta.revision,
          inputHash: meta.inputHash,
          note: `政策切换 ${previousPolicy} -> ${policyVersion}：${reason}`
        }
      ]
      expiredCandidateIds.push(meta.digestId)
    }
    saveMetaMap(store, input.projectId, metaMap, now)
    clearTeamMemoryCache(store, input.projectId)

    store.recordAudit({
      projectId: input.projectId,
      actor: actorMemberId,
      action: 'learning.policy_version_updated',
      eventType: 'organization_learning',
      decision: 'allowed',
      reason,
      beforeJson: JSON.stringify({ policyVersion: previousPolicy }),
      afterJson: JSON.stringify({ policyVersion, expiredCandidateIds }),
      metadataJson: JSON.stringify({ updatedBy: actorMemberId, expiredCount: expiredCandidateIds.length })
    })
  })

  if (memoryTouched) {
    writeMemoryFileSync(store, input.projectId)
  }
  return { policyVersion, expiredCandidateIds }
}

// ==================== 规划与上下文召回的当前性复核 ====================

/**
 * 供 plan-learning / management-context / team-work-context 复核：
 * 普通 OKR 复盘记忆（未挂接组织学习候选）直接放行，完全不改变旧语义；
 * 由组织学习候选晋升的记忆，必须同时满足：
 * 1) 候选仍为 approved 且对应 digest 仍为 current，revision/inputHash 与批准记录严格一致；
 * 2) 候选 policyVersion 与项目当前学习政策版本一致；
 * 3) 候选所有来源引用当前仍有效、指纹未变且未收紧为受限范围。
 */
function isOrganizationLearningRetroMemory(
  store: AdeStore,
  projectId: string,
  memory: ProjectMemoryEntry
): boolean {
  if (!memory.sourceRetrospectiveId) return false
  const retro = store.getRetrospective(memory.sourceRetrospectiveId)
  if (!retro || retro.projectId !== projectId) return false
  if (retro.report?.attribution?.heading === LEARNING_RETRO_ATTRIBUTION_HEADING) {
    return true
  }
  const objective = store.getObjective(retro.objectiveId)
  if (
    objective &&
    objective.projectId === projectId &&
    objective.title === LEARNING_ARCHIVE_OBJECTIVE_TITLE &&
    objective.cycleStart === LEARNING_ARCHIVE_CYCLE_DATE &&
    objective.cycleEnd === LEARNING_ARCHIVE_CYCLE_DATE
  ) {
    return true
  }
  return false
}

export function isLearningPromotionCurrent(
  store: AdeStore,
  projectId: string,
  memory: ProjectMemoryEntry
): boolean {
  const metaMap = loadMetaMap(store, projectId)
  const digestId = metaMap.byMemoryId[memory.id]
  if (!digestId) {
    return !isOrganizationLearningRetroMemory(store, projectId, memory)
  }

  const meta = metaMap.byDigestId[digestId]
  if (!meta || meta.projectId !== projectId || meta.governanceStatus !== 'approved' || !meta.approval) {
    return false
  }
  if (
    meta.approval.memoryId !== memory.id ||
    !meta.approval.memoryContentHash ||
    meta.approval.memoryContentHash !== memory.approvedContentHash
  ) {
    return false
  }

  const row = store.db
    .prepare(
      "SELECT id, state, revision, input_hash, policy_version, origin, authorization_version, audience_ref, source_refs_json, source_tokens_json FROM team_memory_digests WHERE id = ? AND project_id = ?"
    )
    .get(digestId, projectId) as SqlRow | undefined
  if (!row || String(row.state) !== 'current') return false
  if (
    Number(row.revision) !== meta.approval.approvedRevision ||
    String(row.input_hash) !== meta.approval.approvedInputHash
  ) {
    return false
  }

  if (meta.terminalFeedback && !terminalFeedbackCurrent(store, projectId, meta.evidenceSummary.taskIds[0] ?? '', meta.terminalFeedback)) return false
  const currentPolicy = getProjectLearningPolicyVersion(store, projectId)
  if (candidateGovernancePolicy(
    String(row.origin), String(row.policy_version), String(row.authorization_version), String(row.input_hash), meta
  ) !== currentPolicy) {
    return false
  }

  const sourceRefs = parseJsonArray<TeamSourceRef>(row.source_refs_json)
  const savedTokens = parseJsonArray<string>(row.source_tokens_json)
  const inspected = inspectTeamSourceRefs(store, projectId, sourceRefs)
  if (!inspected.ok) return false
  if (
    savedTokens.length !== inspected.tokens.length ||
    savedTokens.some((token, i) => token !== inspected.tokens[i])
  ) {
    return false
  }
  if (
    String(row.audience_ref) === TEAM_DIGEST_AUDIENCE_PROJECT &&
    inspected.scopes.some((s) => s !== 'project')
  ) {
    return false
  }
  return true
}

/**
 * 受控提交模型生成的组织学习候选（拒绝空来源、伪造来源、跨项目、受限任务或私聊来源）。
 * 始终以 origin='model'、state='proposed' 落库，明确区分模型推断与宿主事实。
 */
export function submitModelLearningCandidate(
  store: AdeStore,
  input: {
    projectId: string
    topic: string
    targetType?: LearningCandidateTargetType
    problem: string
    suggestion: string
    appliesWhen?: string
    sourceRefs: TeamSourceRef[]
    inferences: string[]
    authorizationVersion?: string
    now?: string
  }
): LearningCandidateView {
  if (!store.getProject(input.projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)
  if (!Array.isArray(input.sourceRefs) || input.sourceRefs.length === 0) {
    fail('LEARNING_SOURCE_INVALID', '模型候选缺少有效 sourceRefs，拒绝生成有效候选')
  }
  const inspected = inspectTeamSourceRefs(store, input.projectId, input.sourceRefs)
  if (!inspected.ok) {
    fail('LEARNING_SOURCE_INVALID', `模型候选来源无效或越权（${inspected.reason ?? 'invalid'}）`)
  }
  if (inspected.scopes.some((scope) => scope !== 'project')) {
    fail('LEARNING_SOURCE_INVALID', '模型候选不得将受限或仅任务私有来源提升为项目级候选')
  }
  const now = input.now ?? nowIso()
  const policyVersion = getProjectLearningPolicyVersion(store, input.projectId)
  const planVersion = currentConfirmedPlanVersion(store, input.projectId) || null
  const targetType: LearningCandidateTargetType =
    input.targetType && LEARNING_CANDIDATE_TARGET_TYPES.includes(input.targetType)
      ? input.targetType
      : 'knowledge'
  const cleanInferences = input.inferences
    .map((s) => truncateText(s, TEAM_DIGEST_LIMITS.listItemMaxChars))
    .filter(Boolean)
  const suggestion = truncateCodePoints(input.suggestion, LEARNING_CANDIDATE_LIMITS.maxLessonChars)
  if (!suggestion) fail('LEARNING_CANDIDATE_INVALID', '候选建议不能为空')

  return withTransaction(store, () => {
    const saved = saveTeamDigest(
      store,
      {
        projectId: input.projectId,
        kind: 'memory_candidate',
        subjectMemberId: null,
        contextKey: LEARNING_CANDIDATE_CONTEXT_KEY,
        audienceRef: TEAM_DIGEST_AUDIENCE_PROJECT,
        topic: `org_learning:model:${truncateText(input.topic, 80)}`,
        sourceRefs: input.sourceRefs,
        payload: {
          // 模型提交候选不写入宿主事实；全部作为待核实建议，避免把模型推断伪装成宿主事实
          facts: [],
          suggestions: [suggestion, ...cleanInferences].slice(0, TEAM_DIGEST_LIMITS.maxListItems),
          openQuestions: ['来自模型推断，需人工核实来源证据后方可批准'],
          nextActions: ['由项目有权审批人核实来源并决定批准或拒绝'],
          why: truncateText(input.problem, LEARNING_CANDIDATE_LIMITS.maxTextChars),
          appliesWhen: truncateText(input.appliesWhen ?? 'project', 200)
        },
        origin: 'model',
        state: 'proposed',
        policyVersion,
        extractionTemplateVersion: LEARNING_CANDIDATE_TEMPLATE_VERSION,
        planVersion,
        authorizationVersion: bindModelLearningAuthorization(policyVersion, input.authorizationVersion ?? 'host-model-candidate-v1'),
        rejectStale: true
      },
      { now, governancePolicyVersion: policyVersion }
    )

    if (saved.record.digest.state === 'forgotten') {
      fail('LEARNING_CANDIDATE_FORGOTTEN', '该候选已被拒绝或撤回，禁止重放复活')
    }
    if (saved.ignoredStale) {
      fail('LEARNING_CANDIDATE_EXPIRED', `候选已过期被忽略（${saved.staleReason ?? 'stale'}）`)
    }

    const meta = registerModelLearningCandidateMeta(store, {
      projectId: input.projectId,
      record: saved.record,
      governancePolicyVersion: policyVersion,
      targetType,
      now
    })
    if (!meta) fail('LEARNING_POLICY_EXPIRED', '无法核实候选的项目学习政策版本')
    const rawRow = store.db
      .prepare('SELECT source_tokens_json FROM team_memory_digests WHERE id = ?')
      .get(saved.record.digest.id) as SqlRow | undefined
    return buildCandidateView(store, input.projectId, saved.record, meta, rawRow)
  })
}

/**
 * 供 team-work-context 校验一条 current TeamDigest (kind='memory_candidate') 是否属于已失效/未批准的组织学习候选：
 * - 普通非模型 TeamDigest（无组织学习元数据且非组织学习上下文）按既有逻辑放行；
 * - 组织学习候选仅在 approved + 当前政策 + 来源有效 + (knowledge 时 isApprovedRetroMemory) 时允许召回。
 */
export function isLearningDigestCurrentForRecall(
  store: AdeStore,
  projectId: string,
  record: TeamDigestRecord
): boolean {
  const metaMap = loadMetaMap(store, projectId)
  const meta = metaMap.byDigestId[record.digest.id]
  if (!meta) {
    // 旧模型候选缺失治理政策及审批证据，禁止召回。
    return record.digest.origin !== 'model' && record.digest.contextKey !== LEARNING_CANDIDATE_CONTEXT_KEY
  }
  const rawRow = store.db
    .prepare('SELECT source_tokens_json FROM team_memory_digests WHERE id = ?')
    .get(record.digest.id) as SqlRow | undefined
  return evaluateCandidateFreshness(store, projectId, record, meta, rawRow).isCurrentForRecall
}
