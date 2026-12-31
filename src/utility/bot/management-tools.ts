import { packCandidateSelection, readPackCandidateStatus } from '../workflow/pack-candidate-status'
import { readProjectConfiguration } from './project-configuration-service'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { z } from 'zod'
import { ACCOUNT_STAGES, AGENT_ROLES, TASK_PRIORITIES, TASK_TYPES } from '../../shared/contracts'
import type { AccountTrack, Asset, TaskStatus } from '../../shared/contracts'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { DEFAULT_MANAGER_TURN_BUDGET, MANAGER_READ_TOOL_IDS, type ManagerPlanProposal } from '../../shared/manager-contracts'
import {
  parseWorkBrief,
  type WorkBrief
} from '../../shared/work-brief'
import { ACCEPTED_ARTIFACT_REJECTION, acceptedArtifactRejectionReason, isImportedArtifact } from '../acceptance/accepted-artifact'
import { plannerExecutionCapabilities } from '../coordinator/planner'
import type { AdeStore } from '../db/store'
import { countBriefRowsForTask, listBriefRowsForTask } from '../db/work-brief'
import { authorInfo, listTaskCommentRows } from '../db/team-collaboration'
import { TEXT_INPUT_KINDS } from '../executor/artifact-input'
import {
  buildRuntimeCapabilityProfile,
  createRuntimeProfileReader,
  listRuntimeCapabilityProfiles,
  type RuntimeCapabilityProfile,
  type RuntimeCapabilityVerdict
} from '../runtime/runtime-capability-profile'
import { listBuiltinTools } from '../tools/tool-registry'
import {
  MANAGEMENT_CONTEXT_LIMITS,
  MANAGEMENT_MEMBER_OPEN_TASK_STATUSES,
  buildManagementContext,
  buildManagementTeamRoster,
  renderManagementContextAsText,
  type ManagementContext,
  type ManagementMemberSummary,
  type ManagementMetricSummary
} from './management-context'
import { managerTaskStateVersion } from './manager-versions'
import {
  classifyEngineFailure,
  engineRecoveryHint,
  type EngineFailureKind
} from '../../shared/engine-failure'
import { defaultMemberRuntimeAvailability, resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import type { SqlRow } from '../db/store-shared'
import {
  isManagementSkillId,
  loadManagementSkills,
  resolveManagementSkillsDir
} from '../skills/management-skill-registry'
import { getMemberProgress } from '../db/member-collab'
import { queryProjectFeatureMap } from '../verification/feature-map'
import { FEATURE_MAP_HASH_REGEX, FEATURE_MAP_ID_REGEX, isSafeFeatureMapSourcePath } from '../../shared/feature-map'
import {
  listLearningCandidates,
  resolveProjectManagerMemberId
} from '../memory/organization-learning'

// ==================== 首轮六个管理工具（SPEC V1.1 §7.6） ====================
//
// 与 executor/workspace-tools.ts 同构的小型注册表：输入用 zod 校验，执行前扣动作预算，
// 每次调用都返回执行回执。只读工具由宿主执行并返回结构化结果；
// propose_plan / review_delivery 只产出「提案记录」，绝不写库、不改任何业务状态。

export const MANAGEMENT_TOOL_IDS = [...MANAGER_READ_TOOL_IDS, 'propose_plan', 'review_delivery'] as const

export type ManagementToolId = (typeof MANAGEMENT_TOOL_IDS)[number]

export const MANAGEMENT_TOOL_ERROR_CODES = {
  UNKNOWN_TOOL: 'MANAGEMENT_TOOL_UNKNOWN',
  INVALID_INPUT: 'MANAGEMENT_TOOL_INVALID_INPUT',
  BUDGET_EXHAUSTED: 'MANAGEMENT_TOOL_BUDGET_EXHAUSTED',
  PROJECT_NOT_FOUND: 'MANAGEMENT_PROJECT_NOT_FOUND',
  ARTIFACT_NOT_FOUND: 'MANAGEMENT_ARTIFACT_NOT_FOUND',
  ARTIFACT_PROJECT_MISMATCH: 'MANAGEMENT_ARTIFACT_PROJECT_MISMATCH',
  ARTIFACT_NOT_ACCEPTED: 'MANAGEMENT_ARTIFACT_NOT_ACCEPTED',
  ARTIFACT_READ_FAILED: 'MANAGEMENT_ARTIFACT_READ_FAILED',
  ARTIFACT_READ_OUT_OF_RANGE: 'MANAGEMENT_ARTIFACT_READ_OUT_OF_RANGE',
  ACCOUNT_NOT_FOUND: 'MANAGEMENT_ACCOUNT_NOT_FOUND',
  SKU_NOT_FOUND: 'MANAGEMENT_SKU_NOT_FOUND',
  CONTENT_METRIC_UNPUBLISHED: 'MANAGEMENT_CONTENT_METRIC_UNPUBLISHED',
  TASK_NOT_FOUND: 'MANAGEMENT_TASK_NOT_FOUND',
  MEMBER_NOT_FOUND: 'MANAGEMENT_MEMBER_NOT_FOUND',
  RUNTIME_NOT_FOUND: 'MANAGEMENT_RUNTIME_NOT_FOUND',
  EXECUTION_FAILED: 'MANAGEMENT_TOOL_EXECUTION_FAILED'
} as const

export interface ManagementToolBudget {
  /** 本回合已经执行的动作数（由宿主维护并传入） */
  toolActions: number
  maxToolActions: number
}

export function createManagementToolBudget(
  maxToolActions: number = DEFAULT_MANAGER_TURN_BUDGET.maxToolActions
): ManagementToolBudget {
  return { toolActions: 0, maxToolActions }
}

export interface ManagementToolContext {
  store: AdeStore
  projectId: string
  /** 传同一个对象即可跨多次调用累计动作预算；不传时按默认上限单次计数 */
  budget?: ManagementToolBudget
  now?: () => Date
  /**
   * 本回合的触发文字（CEO 消息或事件说明）：记忆超窗时由宿主代查最相关的几条
   * （V1.5 会话上下文期二 §6.6）。只由宿主装配时传入，不进工具入参；
   * 模型经 reads 自己再查时没有它，自然不带代查。
   */
  relatedQuery?: string
  /** 管理技能目录根；read_management_skill 按此读取 skills/management。 */
  skillsDir?: string
}

export interface ManagementToolReceipt {
  toolId: string
  risk: 'read' | 'propose' | null
  status: 'ok' | 'rejected'
  projectId: string
  code?: string
  actionCount: number
  maxActions: number
  remainingActions: number
  executedAt: string
}

export interface ManagementToolSuccess<T = unknown> {
  ok: true
  toolId: string
  risk: 'read' | 'propose'
  result: T
  receipt: ManagementToolReceipt
}

export interface ManagementToolFailure {
  ok: false
  toolId: string
  code: string
  error: string
  details?: Record<string, unknown>
  receipt: ManagementToolReceipt
}

export type ManagementToolResult<T = unknown> = ManagementToolSuccess<T> | ManagementToolFailure

type ManagementToolOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; error: string; details?: Record<string, unknown> }

export interface ManagementToolDefinition {
  id: ManagementToolId
  description: string
  risk: 'read' | 'propose'
  inputSchema: z.ZodTypeAny
  execute: (input: any, ctx: ManagementToolContext) => ManagementToolOutcome
}

function ok<T>(result: T): ManagementToolOutcome {
  return { ok: true, result }
}

function fail(
  code: string,
  error: string,
  details?: Record<string, unknown>
): ManagementToolOutcome {
  return { ok: false, code, error, ...(details ? { details } : {}) }
}

function nowIso(ctx: ManagementToolContext): string {
  return (ctx.now?.() ?? new Date()).toISOString()
}

function compareIsoDesc(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? 1 : -1
}

function requireProject(store: AdeStore, projectId: string): ManagementToolOutcome | null {
  if (!store.getProject(projectId)) {
    return fail(MANAGEMENT_TOOL_ERROR_CODES.PROJECT_NOT_FOUND, `项目不存在: ${projectId}`)
  }
  return null
}

// ==================== get_project_state ====================

const CONTEXT_OPTIONS_SCHEMA = z
  .object({
    accountLimit: z.number().int().min(1).max(500).optional(),
    skuLimit: z.number().int().min(1).max(500).optional(),
    taskLimit: z.number().int().min(1).max(500).optional(),
    artifactLimit: z.number().int().min(1).max(500).optional(),
    metricLimit: z.number().int().min(1).max(500).optional(),
    publishLimit: z.number().int().min(1).max(500).optional(),
    costLimit: z.number().int().min(1).max(500).optional(),
    memoryLimit: z.number().int().min(1).max(500).optional(),
    approvalLimit: z.number().int().min(1).max(500).optional(),
    sprintLimit: z.number().int().min(1).max(500).optional()
  })
  .strict()

const GET_PROJECT_STATE_SCHEMA = z
  .object({
    includeText: z.boolean().optional(),
    options: CONTEXT_OPTIONS_SCHEMA.optional()
  })
  .strict()

export interface GetProjectStateResult {
  context: ManagementContext
  text: string | null
}

// ==================== query_metrics ====================

const QUERY_METRICS_SCHEMA = z
  .object({
    granularity: z.enum(['account', 'content', 'all']).optional(),
    accountTrackId: z.string().trim().min(1).max(256).optional(),
    platformVideoId: z.string().trim().min(1).max(256).optional(),
    skuId: z.string().trim().min(1).max(256).optional(),
    start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '开始日期须为 YYYY-MM-DD').optional(),
    end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '结束日期须为 YYYY-MM-DD').optional(),
    limit: z.number().int().min(1).max(100).optional()
  })
  .strict()

export interface QueryMetricsResult {
  granularity: 'account' | 'content' | 'all'
  contentPublished: boolean | null
  metrics: ManagementMetricSummary[]
  total: number
  truncated: boolean
  truncationNote: string | null
}

// ==================== search_resources ====================

const RESOURCE_KINDS = [
  'task',
  'artifact',
  'memory',
  'sku',
  'account',
  'capability',
  'tool'
] as const

const SEARCH_RESOURCES_SCHEMA = z
  .object({
    query: z.string().trim().min(1).max(200),
    kinds: z.array(z.enum(RESOURCE_KINDS)).optional(),
    limit: z.number().int().min(1).max(100).optional()
  })
  .strict()

export type ManagementResourceKind = (typeof RESOURCE_KINDS)[number]

export interface ManagementSearchItem {
  kind: ManagementResourceKind
  id: string
  title: string
  snippet: string
}

export interface SearchResourcesResult {
  query: string
  kinds: ManagementResourceKind[]
  items: ManagementSearchItem[]
  total: number
  truncated: boolean
  truncationNote: string | null
}

// ==================== read_artifact ====================

const READ_ARTIFACT_SCHEMA = z
  .object({
    artifactId: z.string().trim().min(1).max(256),
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(1).max(64 * 1024).optional()
  })
  .strict()

const DEFAULT_ARTIFACT_READ_BYTES = 16 * 1024

export interface ReadArtifactSummary {
  id: string
  kind: Asset['kind']
  versionNo: number
  outputLabel: string | null
  verificationStatus: Asset['verificationStatus']
  sha256: string
  taskId: string | null
  runId: string | null
  skuId: string | null
  createdAt: string
  /** 来源：任务产出或导入素材（导入素材必须标明来源） */
  origin: 'task_output' | 'imported_asset'
  originLabel: string
  /**
   * 候选状态：pending_review = 处于 review 的任务的本轮待验收候选（仅供 Manager 验收决策只读质检，
   * 不是已签收正式资产，不得对外引用或作为下游已验收输入）；accepted = 已签收产物或导入素材。
   */
  candidateStatus: 'pending_review' | 'accepted'
}

export interface ReadArtifactTextResult {
  type: 'text'
  artifact: ReadArtifactSummary
  content: string
  offset: number
  nextOffset: number
  totalBytes: number
  eof: boolean
  truncatedByBytes: boolean
}

export interface ReadArtifactMediaResult {
  type: 'media'
  artifact: ReadArtifactSummary
  content: null
  evidence: {
    hostVerified: boolean
    verificationStatus: Asset['verificationStatus']
    evidenceRef: string
    sha256: string
    filePath: string
    durationMs: number | null
    metadataJson: string
    note: string
  }
}

export type ReadArtifactResult = ReadArtifactTextResult | ReadArtifactMediaResult

// ==================== get_task_briefs（V1.5 第二包 §2.3） ====================

const GET_TASK_BRIEFS_SCHEMA = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict()

export interface GetTaskBriefsResult {
  taskId: string
  title: string
  status: TaskStatus
  /** 任务名下简报总数（返回的 briefs 只是从新到旧的前 limit 条） */
  total: number
  /** 完整简报（事实段与成员自述，形状与第一包的 WorkBrief 相同），从新到旧 */
  briefs: WorkBrief[]
}

// ==================== get_team（V1.5 管家团队名册 §2.3） ====================

const GET_TEAM_SCHEMA = z
  .object({
    memberId: z.string().trim().min(1).max(256).optional()
  })
  .strict()

/** 成员引擎的交付实测状态（V1.5 管家自主运营 §5.3：存量成员也要能看出引擎没实测通过）。 */
export interface GetTeamEngineLiveTest {
  runtimeId: string | null
  status: 'passed' | 'failed' | 'not_run'
  verified: boolean
  at: string | null
  detail: string | null
  verdict: RuntimeCapabilityVerdict | null
}

export interface GetTeamTargetRuntimeSummary {
  runtimeId: string | null
  available: boolean
  source: string
  failureKind: EngineFailureKind | null
  reason: string | null
  recoveryHint: string | null
}

export type GetTeamMemberItem = ManagementMemberSummary & {
  engineLiveTest: GetTeamEngineLiveTest
  /** 按成员 5 级规则解析出的目标引擎可用性（只作事实参考，不改成员或任务契约） */
  targetRuntime: GetTeamTargetRuntimeSummary
  /** 最近一次失败成员回合或失败任务的 failureKind（无可靠记录为 null） */
  lastFailureKind: EngineFailureKind | null
  /** 直读失败分类：lastFailureKind 优先，其次目标引擎不可用 failureKind */
  failureKind: EngineFailureKind | null
}

export interface GetTeamResult {
  /** 与团队层同一份摘要（同一装配路径、同一默认上限），带引擎实测状态 */
  members: GetTeamMemberItem[]
  total: number
  truncated: boolean
  truncationNote: string | null
}

export interface GetTeamMemberTaskRef {
  taskId: string
  title: string
  status: TaskStatus
  stateVersion: number
}

export interface GetTeamMemberResult {
  member: GetTeamMemberItem
  /** 这个成员的在办任务清单（按状态版本从新到旧），最多 20 条 */
  openTasks: GetTeamMemberTaskRef[]
  total: number
  truncated: boolean
  truncationNote: string | null
}

/** get_team 单成员分支的在办任务清单上限（规格 §2.3：最多 20 条） */
const GET_TEAM_OPEN_TASK_LIMIT = 20

// ==================== get_task_discussion（V1.5 任务卡评论可达性 §2.3） ====================

const GET_TASK_DISCUSSION_SCHEMA = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    afterSeq: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict()

export interface GetTaskDiscussionItem {
  seq: number
  id: string
  authorName: string
  authorKind: string
  createdAt: string
  text: string
  mode: string
  visibility: string
  /** 是否已同步到项目聊天（published_to_project_at 非空） */
  publishedToProject: boolean
  replyToId: string | null
}

export interface GetTaskDiscussionResult {
  taskId: string
  title: string
  status: TaskStatus
  /** 任务名下评论总数（含 afterSeq 之前的） */
  total: number
  /** 评论行按 seq 升序；管家视角 team 与 private 受众都算，control 不在行源里 */
  items: GetTaskDiscussionItem[]
  /** 续读游标：本页最后一条的 seq；本页为空时等于传入的 afterSeq */
  nextAfterSeq: number
  hasMore: boolean
}
// ==================== get_runtime_capabilities（V1.5 运行时能力档案 §2.3） ====================

const GET_RUNTIME_CAPABILITIES_SCHEMA = z
  .object({
    runtimeId: z.string().trim().min(1).max(64).optional()
  })
  .strict()

export type GetRuntimeCapabilitiesItem = RuntimeCapabilityProfile & {
  /** 引擎不可用时的结构化失败分类；可用引擎为 null */
  failureKind: EngineFailureKind | null
  /** 对应 failureKind 的一句话恢复建议；failureKind 为 null 时为 null */
  recoveryHint: string | null
}

export interface GetRuntimeCapabilitiesResult {
  generatedAt: string
  runtimes: GetRuntimeCapabilitiesItem[]
  note: string
}

function runtimeCapabilityFailureFields(profile: RuntimeCapabilityProfile): {
  failureKind: EngineFailureKind | null
  recoveryHint: string | null
} {
  const availability = defaultMemberRuntimeAvailability(profile.runtimeId)
  if (availability.available && profile.verdict.member !== 'unavailable') {
    return { failureKind: null, recoveryHint: null }
  }
  let kind: EngineFailureKind
  if (profile.install.status === 'missing') {
    kind = 'engine_not_installed'
  } else if (profile.auth.status === 'missing_auth') {
    kind = 'auth_required'
  } else {
    const text = availability.reason ?? (profile.verdict.reasons.join('；') || profile.recent.lastError || '引擎不可用')
    const classified = classifyEngineFailure({ runtime: profile.runtimeId, message: text, source: 'get_runtime_capabilities' })
    kind = classified.kind === 'unknown' ? 'engine_unavailable' : classified.kind
  }
  return { failureKind: kind, recoveryHint: engineRecoveryHint(kind) }
}

function buildGetTeamTargetRuntime(
  store: AdeStore,
  projectId: string,
  member: ManagementMemberSummary
): GetTeamTargetRuntimeSummary {
  if (member.kind !== 'agent') {
    return { runtimeId: null, available: false, source: 'none', failureKind: null, reason: null, recoveryHint: null }
  }
  const resolved = resolveMemberRuntimeForMember(store, { projectId, memberId: member.memberId })
  if (resolved.available) {
    return {
      runtimeId: resolved.runtimeId,
      available: true,
      source: resolved.source,
      failureKind: null,
      reason: null,
      recoveryHint: null
    }
  }
  const classified = classifyEngineFailure({
    runtime: resolved.runtimeId,
    message: resolved.reason ?? resolved.reasonCode ?? 'Runtime 当前不可用',
    source: 'get_team'
  })
  let failureKind: EngineFailureKind = classified.kind
  if (failureKind === 'unknown' || failureKind === 'engine_unavailable') {
    failureKind = resolved.reason?.includes('缺少登录授权') ? 'auth_required' : 'engine_unavailable'
  }
  return {
    runtimeId: resolved.runtimeId,
    available: false,
    source: resolved.source,
    failureKind,
    reason: resolved.reason ?? null,
    recoveryHint: engineRecoveryHint(failureKind)
  }
}

interface LastFailureCandidate {
  at: string
  kind: EngineFailureKind
}

/** 全队一次读最近失败回合与失败任务（各封顶 200/100 行），按成员取最新一条，避免逐成员 N+1 查询。 */
function buildLastFailureKindByMember(
  store: AdeStore,
  projectId: string,
  runtimeByMember: ReadonlyMap<string, string | null>
): Map<string, EngineFailureKind> {
  const best = new Map<string, LastFailureCandidate>()
  const consider = (memberId: string, at: string, text: string, forceResultUnknown: boolean): void => {
    const prev = best.get(memberId)
    if (prev && prev.at > at) return
    let failure = classifyEngineFailure({
      runtime: runtimeByMember.get(memberId) ?? null,
      message: text,
      source: 'get_team_last_failure'
    })
    if (forceResultUnknown && (failure.kind === 'unknown' || failure.kind === 'agent_execution_failed' || failure.kind === 'cancelled')) {
      failure = { ...failure, kind: 'result_unknown', retryable: false }
    }
    best.set(memberId, { at, kind: failure.kind })
  }

  const turnRows = store.db
    .prepare(
      `SELECT member_id, status, blocker_text, result_summary, COALESCE(finished_at, updated_at) AS at
       FROM member_work_turns
       WHERE project_id = ? AND status IN ('failed', 'uncertain')
       ORDER BY at DESC LIMIT 200`
    )
    .all(projectId) as SqlRow[]
  for (const row of turnRows) {
    const text = [row.blocker_text, row.result_summary].filter((v) => typeof v === 'string' && v.trim()).join('：')
    consider(String(row.member_id), String(row.at ?? ''), text || '成员回合失败', row.status === 'uncertain')
  }

  const taskRows = store.db
    .prepare(
      `SELECT assignee_member_id, blocked_reason, error_message, updated_at
       FROM tasks
       WHERE project_id = ? AND status = 'failed' AND assignee_member_id IS NOT NULL
       ORDER BY updated_at DESC LIMIT 100`
    )
    .all(projectId) as SqlRow[]
  for (const row of taskRows) {
    const text = [row.error_message, row.blocked_reason].filter((v) => typeof v === 'string' && v.trim()).join('：')
    consider(String(row.assignee_member_id), String(row.updated_at ?? ''), text || '任务执行失败', false)
  }

  return new Map([...best.entries()].map(([memberId, entry]) => [memberId, entry.kind]))
}

/** 工具出参固定附带的说明：结论是宿主算的信息，不是授权。 */
const GET_RUNTIME_CAPABILITIES_NOTE =
  '结论由宿主按规则算出；记录过期、降级与不可用的原因见 reasons。真实实测未做时 liveTest 为 not_run。'

function readTextRange(
  filePath: string,
  offset: number,
  maxBytes: number
): { content: string; nextOffset: number; totalBytes: number; eof: boolean } {
  const stat = statSync(filePath)
  if (!stat.isFile()) {
    throw new Error('产物路径不是普通文件')
  }
  const totalBytes = stat.size
  if (offset > totalBytes) {
    throw new RangeError(`读取偏移 ${offset} 超出文件大小 ${totalBytes}`)
  }
  const toRead = Math.min(maxBytes, totalBytes - offset)
  if (toRead <= 0) {
    return { content: '', nextOffset: offset, totalBytes, eof: true }
  }
  const buffer = Buffer.alloc(toRead)
  const fd = openSync(filePath, 'r')
  try {
    let read = 0
    while (read < toRead) {
      const count = readSync(fd, buffer, read, toRead - read, offset + read)
      if (!count) break
      read += count
    }
    const content = buffer.subarray(0, read).toString('utf8')
    const nextOffset = offset + read
    return { content, nextOffset, totalBytes, eof: nextOffset >= totalBytes }
  } finally {
    closeSync(fd)
  }
}

function summarizeReadableArtifact(
  asset: Asset,
  candidateStatus: ReadArtifactSummary['candidateStatus']
): ReadArtifactSummary {
  const origin = isImportedArtifact(asset) ? 'imported_asset' : 'task_output'
  const originLabel =
    origin === 'imported_asset'
      ? '导入素材（非任务产出，人工导入）'
      : candidateStatus === 'pending_review'
        ? '任务产出（待验收候选，非已签收资产）'
        : '任务产出（已验收）'
  return {
    id: asset.id,
    kind: asset.kind,
    versionNo: asset.versionNo,
    outputLabel: asset.outputLabel,
    verificationStatus: asset.verificationStatus,
    sha256: asset.sha256,
    taskId: asset.taskId,
    runId: asset.runId,
    skuId: asset.skuId,
    createdAt: asset.createdAt,
    origin,
    originLabel,
    candidateStatus
  }
}

// ==================== propose_plan / review_delivery ====================
// 角色、任务类型、账号阶段与优先级的取值来自 shared/contracts（INT-12），不再手抄。

const KR_METRIC_SPEC_SCHEMA = z
  .object({
    kind: z.enum([
      'platform_metric',
      'cost_per_output',
      'publish_count',
      'task_completion_rate',
      'guardrail_blocks'
    ]),
    baselineUnknown: z.boolean().optional(),
    field: z
      .enum([
        'followers',
        'views',
        'completion_rate',
        'clicks',
        'organic_gmv_usd',
        'paid_gmv_usd',
        'ad_spend_usd'
      ])
      .optional(),
    aggregate: z.enum(['latest', 'avg', 'daily_avg', 'roas']).optional(),
    accountTrackId: z.string().nullable().optional(),
    skuId: z.string().nullable().optional(),
    agentRole: z.enum(AGENT_ROLES).optional(),
    taskType: z.enum(TASK_TYPES).optional(),
    scale: z.number().finite().optional()
  })
  .strict()

const MANAGER_KEY_RESULT_PROPOSAL_SCHEMA = z
  .object({
    key: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(300),
    metric: KR_METRIC_SPEC_SCHEMA,
    direction: z.enum(['higher', 'lower']),
    baseline: z.number().finite(),
    target: z.number().finite(),
    unit: z.string().max(60),
    dataSource: z.string().trim().min(1).max(300),
    weight: z.number().finite().min(0),
    measurementWindow: z.string().max(120).optional(),
    granularity: z.enum(['account', 'content', 'project']).optional()
  })
  .strict()

const GOAL_REF_SCHEMA = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('existing_kr'), id: z.string().trim().min(1) }).strict(),
  z.object({ kind: z.literal('proposed_kr'), key: z.string().trim().min(1) }).strict()
])

const MANAGER_PLAN_ITEM_SCHEMA = z
  .object({
    key: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(300),
    deliverable: z.string().trim().min(1).max(500),
    description: z.string().trim().min(1).max(4000),
    taskType: z.enum(TASK_TYPES),
    agentRole: z.enum(AGENT_ROLES),
    accountTrackId: z.string().nullable().default(null),
    accountName: z.string().nullable().default(null),
    accountStage: z.enum(ACCOUNT_STAGES).nullable().default(null),
    skuId: z.string().nullable().default(null),
    skuCode: z.string().nullable().default(null),
    skills: z.array(z.string()).default([]),
    estimatedCostUsd: z.number().finite().min(0).default(0),
    requiresHumanConfirm: z.boolean().default(false),
    humanConfirmNote: z.string().nullable().default(null),
    dependsOnKey: z.string().nullable().default(null),
    dependsOnKeys: z.array(z.string().trim().min(1)).optional(),
    reviewTarget: z.object({
      taskKey: z.string().trim().min(1),
      required: z.boolean(),
      independentReviewer: z.boolean(),
      checkDefinitionId: z.string().trim().min(1).optional(),
      checkIds: z.array(z.string().trim().min(1)).optional(),
      featureMap: z.object({
        mapId: z.string().trim().min(1).refine((v) => FEATURE_MAP_ID_REGEX.test(v), 'mapId 非法'),
        version: z.string().trim().min(1).max(64),
        definitionHash: z.string().trim().refine((v) => FEATURE_MAP_HASH_REGEX.test(v), 'definitionHash 必须是 64 位 SHA-256'),
        sourcePath: z.string().trim().refine(isSafeFeatureMapSourcePath, 'sourcePath 非法').optional()
      }).strict().optional(),
      candidateRef: z.string().trim().min(1).optional()
    }).strict().optional(),
    artifactBindings: z.record(
      z.string(),
      z.object({
        from: z.literal('task'),
        taskKey: z.string().trim().min(1),
        outputKey: z.string().trim().min(1)
      }).strict()
    ).optional(),
    executorSupported: z.boolean().default(false),
    execution: z.unknown().optional(),
    objective: z.string().max(1000).optional(),
    contributesTo: z.array(GOAL_REF_SCHEMA).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    inputRefs: z.array(z.string()).optional(),
    requiredCapabilities: z.array(z.string()).optional()
  })
  .strict()

const PLAN_LEARNING_SCHEMA = z
  .object({
    evidence: z.array(
      z
        .object({
          memoryId: z.string().min(1),
          retrospectiveId: z.string().min(1),
          contentHash: z.string().min(1)
        })
        .strict()
    ),
    hypotheses: z.array(z.string()),
    verificationPlan: z.string()
  })
  .strict()

const PROPOSE_PLAN_SCHEMA = z
  .object({
    summary: z.string().trim().min(1).max(4000),
    objectiveProposal: z
      .object({
        title: z.string().trim().min(1).max(300),
        cycleDays: z.number().int().min(1).max(3660)
      })
      .strict()
      .optional(),
    keyResultProposals: z.array(MANAGER_KEY_RESULT_PROPOSAL_SCHEMA).optional(),
    strategy: z.string().max(8000).optional(),
    hypotheses: z.array(z.string()).optional(),
    assumptions: z.array(z.string()).optional(),
    items: z.array(MANAGER_PLAN_ITEM_SCHEMA).min(1),
    learning: PLAN_LEARNING_SCHEMA.optional()
  })
  .strict()

const REVIEW_DELIVERY_SCHEMA = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    decision: z.enum(['accept', 'rework']),
    feedback: z.string().max(4000)
  })
  .strict()

export interface ManagementProposalRecord<TPayload = unknown> {
  proposalId: string
  kind: 'propose_plan' | 'review_delivery'
  status: 'proposed'
  projectId: string
  targetRef: string
  reason: string
  createdAt: string
  /** 仅提案记录，绝不表示已生效 */
  applied: false
  payload: TPayload
}

export interface ProposePlanResult {
  proposal: ManagementProposalRecord<ManagerPlanProposal>
  note: string
}

export interface ReviewDeliveryResult {
  proposal: ManagementProposalRecord<{
    taskId: string
    decision: 'accept' | 'rework'
    feedback: string
  }>
  note: string
}

// ==================== 工具实现 ====================

const GET_PROJECT_STATE_TOOL: ManagementToolDefinition = {
  id: 'get_project_state',
  description: '读取项目经营上下文（业务/目标/交付/资源/团队/财务/增长/学习/约束），只读。',
  risk: 'read',
  inputSchema: GET_PROJECT_STATE_SCHEMA,
  execute: (input: z.infer<typeof GET_PROJECT_STATE_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    // 触发文字只走宿主上下文（§6.6）：上下文里的优先，模型给的 options 里没有这个字段
    const context = buildManagementContext(ctx.store, ctx.projectId, {
      ...input.options,
      relatedQuery: ctx.relatedQuery
    })
    const result: GetProjectStateResult = {
      context,
      text: input.includeText ? renderManagementContextAsText(context) : null
    }
    return ok(result)
  }
}

const QUERY_METRICS_TOOL: ManagementToolDefinition = {
  id: 'query_metrics',
  description: '查询账号级与内容级指标快照；带 platformVideoId 时必须关联已登记发布内容。',
  risk: 'read',
  inputSchema: QUERY_METRICS_SCHEMA,
  execute: (input: z.infer<typeof QUERY_METRICS_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing

    const granularity = input.granularity ?? (input.platformVideoId ? 'content' : 'account')
    if (input.platformVideoId && granularity === 'account') {
      return fail(
        MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT,
        '账号级指标不能指定 platformVideoId；查询内容级请使用 content 或 all'
      )
    }
    if (input.start && input.end && input.start > input.end) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT, '开始日期不能晚于结束日期')
    }

    const allAccounts = ctx.store.listAccountTracks(ctx.projectId)
    const accountById = new Map<string, AccountTrack>(allAccounts.map((account) => [account.id, account]))

    if (input.accountTrackId) {
      const account = accountById.get(input.accountTrackId)
      if (!account) {
        return fail(
          MANAGEMENT_TOOL_ERROR_CODES.ACCOUNT_NOT_FOUND,
          `账号不存在或不属于当前项目: ${input.accountTrackId}`,
          { accountTrackId: input.accountTrackId }
        )
      }
    }
    if (input.skuId) {
      const sku = ctx.store.getSku(input.skuId)
      if (!sku || sku.projectId !== ctx.projectId) {
        return fail(MANAGEMENT_TOOL_ERROR_CODES.SKU_NOT_FOUND, `SKU 不存在或不属于当前项目: ${input.skuId}`, {
          skuId: input.skuId
        })
      }
    }

    // 只有带 platformVideoId 的内容级查询才要求关联已登记发布内容（与 okr/service.ts recordMetric 一致）
    let publishedAccountIds: string[] | null = null
    if (input.platformVideoId) {
      const publishes = ctx.store.listPublishRecords(ctx.projectId)
      const matched = publishes.filter((record) => {
        if (record.platformContentId !== input.platformVideoId) return false
        if (input.accountTrackId && record.accountTrackId !== input.accountTrackId) return false
        const account = accountById.get(record.accountTrackId)
        return Boolean(account) && record.platform === account!.platform
      })
      if (matched.length === 0) {
        return fail(
          MANAGEMENT_TOOL_ERROR_CODES.CONTENT_METRIC_UNPUBLISHED,
          '内容指标必须关联当前账号已登记的发布内容',
          {
            platformVideoId: input.platformVideoId,
            accountTrackId: input.accountTrackId ?? null
          }
        )
      }
      publishedAccountIds = Array.from(new Set(matched.map((record) => record.accountTrackId)))
    }

    const accountTrackIds = input.accountTrackId
      ? [input.accountTrackId]
      : publishedAccountIds ?? allAccounts.map((account) => account.id)

    const snapshots = ctx.store.listMetricSnapshots({
      accountTrackIds,
      skuId: input.skuId ?? null,
      start: input.start ?? null,
      end: input.end ?? null
    })

    const filtered = snapshots
      .filter((snapshot) => {
        if (input.platformVideoId && snapshot.platformVideoId !== input.platformVideoId) return false
        if (granularity === 'account') return snapshot.platformVideoId === null
        if (granularity === 'content') return snapshot.platformVideoId !== null
        return true
      })
      .map(
        (snapshot): ManagementMetricSummary => ({
          ...snapshot,
          accountName: accountById.get(snapshot.accountTrackId)?.name ?? null
        })
      )
      .sort((a, b) => {
        const byDate = compareIsoDesc(a.observedDate, b.observedDate)
        if (byDate !== 0) return byDate
        return compareIsoDesc(a.capturedAt, b.capturedAt)
      })

    const limit = input.limit ?? 20
    const truncated = filtered.length > limit
    const result: QueryMetricsResult = {
      granularity,
      contentPublished: input.platformVideoId ? true : null,
      metrics: filtered.slice(0, limit),
      total: filtered.length,
      truncated,
      truncationNote: truncated
        ? `指标快照共 ${filtered.length} 条，这里只带最近 ${limit} 条，更早的没有带`
        : null
    }
    return ok(result)
  }
}

function snippetOf(text: string, max = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized
}

const SEARCH_RESOURCES_TOOL: ManagementToolDefinition = {
  id: 'search_resources',
  description: '按关键词检索任务、产物、经验、SKU、账号、执行能力与工具，只读。',
  risk: 'read',
  inputSchema: SEARCH_RESOURCES_SCHEMA,
  execute: (input: z.infer<typeof SEARCH_RESOURCES_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const kinds = input.kinds && input.kinds.length > 0 ? input.kinds : [...RESOURCE_KINDS]
    const query = input.query.toLowerCase()
    const matches: ManagementSearchItem[] = []
    const includes = (haystack: string): boolean => haystack.toLowerCase().includes(query)

    if (kinds.includes('task')) {
      for (const task of ctx.store.listTasks(ctx.projectId)) {
        if (includes(`${task.title} ${task.deliverable} ${task.description} ${task.agentRole} ${task.status}`)) {
          matches.push({
            kind: 'task',
            id: task.id,
            title: task.title,
            snippet: snippetOf(`[${task.status}] ${task.deliverable} ${task.description}`)
          })
        }
      }
    }
    if (kinds.includes('artifact')) {
      for (const asset of ctx.store.listAssets(ctx.projectId)) {
        if (includes(`${asset.id} ${asset.kind} ${asset.outputLabel ?? ''} ${asset.verificationStatus}`)) {
          matches.push({
            kind: 'artifact',
            id: asset.id,
            title: asset.outputLabel ?? `${asset.kind} v${asset.versionNo}`,
            snippet: snippetOf(`${asset.kind} v${asset.versionNo} ${asset.verificationStatus}`)
          })
        }
      }
    }
    if (kinds.includes('memory')) {
      for (const memory of ctx.store.listProjectMemory(ctx.projectId)) {
        if (includes(`${memory.content} ${memory.source}`)) {
          matches.push({
            kind: 'memory',
            id: memory.id,
            title: memory.source === 'ceo' ? 'CEO 交代' : '复盘记忆',
            snippet: snippetOf(memory.content)
          })
        }
      }
    }
    if (kinds.includes('sku')) {
      for (const sku of ctx.store.listSkus(ctx.projectId)) {
        if (includes(`${sku.code} ${sku.name} ${sku.category} ${sku.sellingPoints.join(' ')}`)) {
          matches.push({
            kind: 'sku',
            id: sku.id,
            title: `${sku.code} ${sku.name}`,
            snippet: snippetOf(`${sku.tier} 级，${sku.category}，卖点：${sku.sellingPoints.join('、')}`)
          })
        }
      }
    }
    if (kinds.includes('account')) {
      for (const account of ctx.store.listAccountTracks(ctx.projectId)) {
        if (
          includes(
            `${account.name} ${account.platform} ${account.accountKind} ${account.stage} ${account.objectiveTitle}`
          )
        ) {
          matches.push({
            kind: 'account',
            id: account.id,
            title: account.name,
            snippet: snippetOf(`${account.platform}，${account.stage}，目标：${account.objectiveTitle}`)
          })
        }
      }
    }
    if (kinds.includes('capability')) {
      for (const capability of plannerExecutionCapabilities()) {
        if (
          includes(
            `${capability.executorId} ${capability.entryTool} ${capability.entryToolStatus} ${capability.allowedRoles.join(' ')}`
          )
        ) {
          matches.push({
            kind: 'capability',
            id: capability.executorId,
            title: capability.executorId,
            snippet: snippetOf(`入口工具 ${capability.entryTool}，角色 ${capability.allowedRoles.join('、')}`)
          })
        }
      }
    }
    if (kinds.includes('tool')) {
      for (const tool of listBuiltinTools()) {
        if (
          includes(
            `${tool.name} ${tool.description} ${tool.riskLevel} ${tool.source} ${tool.status} ${tool.allowedRoles.join(' ')}`
          )
        ) {
          matches.push({
            kind: 'tool',
            id: tool.name,
            title: tool.name,
            snippet: snippetOf(`[${tool.status}] ${tool.description}`)
          })
        }
      }
    }

    const limit = input.limit ?? 20
    const truncated = matches.length > limit
    const result: SearchResourcesResult = {
      query: input.query,
      kinds,
      items: matches.slice(0, limit),
      total: matches.length,
      truncated,
      truncationNote: truncated
        ? `共匹配 ${matches.length} 条，这里只带前 ${limit} 条，其余没有带`
        : null
    }
    return ok(result)
  }
}

const READ_ARTIFACT_TOOL: ManagementToolDefinition = {
  id: 'read_artifact',
  description:
    '读取已验收产物；review 态任务的待验收候选可只读质检并标注 candidateStatus=pending_review（未签收，不得当正式资产）；导入素材标明来源；媒体产物只返回宿主核验的证据引用。',
  risk: 'read',
  inputSchema: READ_ARTIFACT_SCHEMA,
  execute: (input: z.infer<typeof READ_ARTIFACT_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const asset = ctx.store.getAsset(input.artifactId)
    if (!asset) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_NOT_FOUND, `产物不存在: ${input.artifactId}`, {
        artifactId: input.artifactId
      })
    }
    if (asset.projectId !== ctx.projectId) {
      return fail(
        MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_PROJECT_MISMATCH,
        `产物不属于当前项目: ${input.artifactId}`,
        { artifactId: input.artifactId }
      )
    }
    // review 态任务的本轮待验收候选（主候选及同次成功 Run 的必填兄弟产物）允许 Manager 只读质检，
    // 返回 candidateStatus='pending_review' 区分；资产级失败、旧 Run 兄弟产物与非 review 任务仍拒绝。
    const rejection = acceptedArtifactRejectionReason(ctx.store, ctx.projectId, asset, {
      allowReviewCandidate: true
    })
    if (rejection) {
      return fail(
        MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_NOT_ACCEPTED,
        `产物 ${input.artifactId} 不是已验收产物（${rejection}）`,
        { artifactId: input.artifactId, rejectionReason: rejection }
      )
    }

    const strictRejection = acceptedArtifactRejectionReason(ctx.store, ctx.projectId, asset)
    const candidateStatus: ReadArtifactSummary['candidateStatus'] =
      strictRejection === ACCEPTED_ARTIFACT_REJECTION.producerNotDone ? 'pending_review' : 'accepted'
    const summary = summarizeReadableArtifact(asset, candidateStatus)
    const isMedia = !TEXT_INPUT_KINDS.has(asset.kind)
    if (isMedia) {
      const result: ReadArtifactMediaResult = {
        type: 'media',
        artifact: summary,
        content: null,
        evidence: {
          hostVerified: asset.verificationStatus === 'verified',
          verificationStatus: asset.verificationStatus,
          evidenceRef: `artifact:${asset.id}@v${asset.versionNo}`,
          sha256: asset.sha256,
          filePath: asset.filePath,
          durationMs: asset.durationMs,
          metadataJson: asset.metadataJson,
          note: '媒体产物不返回正文内容，只返回宿主核验的证据引用；需要理解画面请派对应能力任务处理'
        }
      }
      return ok(result)
    }

    const offset = input.offset ?? 0
    const maxBytes = input.maxBytes ?? DEFAULT_ARTIFACT_READ_BYTES
    let range: ReturnType<typeof readTextRange>
    try {
      range = readTextRange(asset.filePath, offset, maxBytes)
    } catch (error) {
      if (error instanceof RangeError) {
        return fail(
          MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_READ_OUT_OF_RANGE,
          error.message,
          { artifactId: asset.id, offset }
        )
      }
      return fail(
        MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_READ_FAILED,
        `读取产物失败: ${error instanceof Error ? error.message : String(error)}`,
        { artifactId: asset.id }
      )
    }
    const result: ReadArtifactTextResult = {
      type: 'text',
      artifact: summary,
      content: range.content,
      offset,
      nextOffset: range.nextOffset,
      totalBytes: range.totalBytes,
      eof: range.eof,
      truncatedByBytes: !range.eof
    }
    return ok(result)
  }
}

const GET_TASK_BRIEFS_TOOL: ManagementToolDefinition = {
  id: 'get_task_briefs',
  description:
    '按任务读取成员工作简报历史（事实段与成员自述，从新到旧；「成员自述」是成员的说法，未经核实），只读。规划、返工或处理阻塞之前先看这个任务的简报历史；同一个任务反复出现同类问题时，先检查计划、输入或分工，不要原样再派一次。',
  risk: 'read',
  inputSchema: GET_TASK_BRIEFS_SCHEMA,
  execute: (input: z.infer<typeof GET_TASK_BRIEFS_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const task = ctx.store.getTask(input.taskId)
    if (!task || task.projectId !== ctx.projectId) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND, `任务不存在或不属于当前项目: ${input.taskId}`, {
        taskId: input.taskId
      })
    }
    const limit = input.limit ?? 10
    const briefs: WorkBrief[] = []
    for (const row of listBriefRowsForTask(ctx.store, task.id, limit)) {
      const brief = parseWorkBrief(row.brief_json == null ? null : String(row.brief_json))
      if (brief) briefs.push(brief)
    }
    const result: GetTaskBriefsResult = {
      taskId: task.id,
      title: task.title,
      status: task.status,
      total: countBriefRowsForTask(ctx.store, task.id),
      briefs
    }
    return ok(result)
  }
}

const GET_TEAM_TOOL: ManagementToolDefinition = {
  id: 'get_team',
  description:
    '查看团队名册：每个成员的名字、成员 id、角色、状态、引擎、模型覆盖（modelOverride；null 表示使用 runtime 默认模型）、在办任务数、进行中回合数与最近简报结果，只读。另带 targetRuntime（按成员规则解析的目标引擎可用性及其 failureKind/recoveryHint）、lastFailureKind（最近一次失败回合/任务的 failureKind）与 failureKind（lastFailureKind 优先，否则取目标引擎不可用的 failureKind），用于按结构化 failureKind 判断原因并选替代成员/引擎。modelReadiness 是当前配置的近期观察，unknown 不等于不可用，turn 不代表正式交付实测；不要给替补重复使用已明确失败的同一配置。modelOverride 非空且 failureKind=model_unavailable 说明是该成员的模型覆盖不可用，引擎默认模型与新建成员不受影响。派工、改派、暂停或继续成员的工作之前先看团队，用这里的成员 id；不要凭印象写成员 id。省略 memberId 列全队；传成员 id 看这个成员的在办任务清单。',
  risk: 'read',
  inputSchema: GET_TEAM_SCHEMA,
  execute: (input: z.infer<typeof GET_TEAM_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    // 与团队层同一条装配路径、同一个默认上限；all 是未截断的全量名册，单成员查找不受上限影响
    const roster = buildManagementTeamRoster(ctx.store, ctx.projectId, MANAGEMENT_CONTEXT_LIMITS.members)
    const targetByMemberId = new Map<string, GetTeamTargetRuntimeSummary>()
    const profileFor = createRuntimeProfileReader(ctx.store)
    const requested = input.memberId
      ? roster.all.filter(item => item.memberId === input.memberId)
      : roster.members.items
    for (const item of requested) {
      targetByMemberId.set(item.memberId, buildGetTeamTargetRuntime(ctx.store, ctx.projectId, item))
    }
    const lastFailureByMember = buildLastFailureKindByMember(
      ctx.store,
      ctx.projectId,
      new Map([...targetByMemberId.entries()].map(([id, t]) => [id, t.runtimeId]))
    )
    const withEngineLiveTest = (member: ManagementMemberSummary): GetTeamMemberItem => {
      const targetRuntime = targetByMemberId.get(member.memberId) ?? buildGetTeamTargetRuntime(ctx.store, ctx.projectId, member)
      const lastFailureKind = lastFailureByMember.get(member.memberId) ?? null
      const failureKind = member.modelReadiness?.failureKind ?? targetRuntime.failureKind ??
        (member.modelReadiness?.status === 'available' ? null : lastFailureKind)
      if (!member.runtimeId) {
        return {
          ...member,
          engineLiveTest: {
            runtimeId: null,
            status: 'not_run',
            verified: false,
            at: null,
            detail: null,
            verdict: null
          },
          targetRuntime,
          lastFailureKind,
          failureKind
        }
      }
      const profile = profileFor(member.runtimeId)
      return {
        ...member,
        engineLiveTest: {
          runtimeId: member.runtimeId,
          status: profile.liveTest.status,
          verified: profile.liveTest.status === 'passed',
          at: profile.liveTest.at,
          detail: profile.liveTest.detail,
          verdict: profile.verdict.member
        },
        targetRuntime,
        lastFailureKind,
        failureKind
      }
    }
    if (!input.memberId) {
      const { members } = roster
      const result: GetTeamResult = {
        members: members.items.map(withEngineLiveTest),
        total: members.total,
        truncated: members.truncated,
        truncationNote: members.truncationNote
      }
      return ok(result)
    }
    const member = roster.all.find((entry) => entry.memberId === input.memberId)
    if (!member) {
      return fail(
        MANAGEMENT_TOOL_ERROR_CODES.MEMBER_NOT_FOUND,
        `成员不存在或不属于当前项目: ${input.memberId}`,
        { memberId: input.memberId }
      )
    }
    const memberOpenTasks = ctx.store
      .listTasks(ctx.projectId)
      .filter(
        (task) =>
          task.assigneeMemberId === member.memberId && MANAGEMENT_MEMBER_OPEN_TASK_STATUSES.has(task.status)
      )
      .sort(
        (a, b) =>
          managerTaskStateVersion(b) - managerTaskStateVersion(a) ||
          compareIsoDesc(a.updatedAt, b.updatedAt) ||
          a.id.localeCompare(b.id)
      )
    const truncated = memberOpenTasks.length > GET_TEAM_OPEN_TASK_LIMIT
    const result: GetTeamMemberResult = {
      member: withEngineLiveTest(member),
      openTasks: memberOpenTasks.slice(0, GET_TEAM_OPEN_TASK_LIMIT).map((task) => ({
        taskId: task.id,
        title: task.title,
        status: task.status,
        stateVersion: managerTaskStateVersion(task)
      })),
      total: memberOpenTasks.length,
      truncated,
      truncationNote: truncated
        ? `在办任务共 ${memberOpenTasks.length} 条，这里只带状态版本较新的 ${GET_TEAM_OPEN_TASK_LIMIT} 条，更早的没有带`
        : null
    }
    return ok(result)
  }
}

const GET_TASK_DISCUSSION_TOOL: ManagementToolDefinition = {
  id: 'get_task_discussion',
  description:
    '按任务读取任务卡评论全文（seq 升序，含没有同步到项目聊天的与 private 受众的行）。任务摘要里已带每个任务的评论数与最近一条；处理任务卡评论（task_comment_added 事件）之前先用这个工具读全，再决定返工、改派或回答。只读。',
  risk: 'read',
  inputSchema: GET_TASK_DISCUSSION_SCHEMA,
  execute: (input: z.infer<typeof GET_TASK_DISCUSSION_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const task = ctx.store.getTask(input.taskId)
    if (!task || task.projectId !== ctx.projectId) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND, `任务不存在或不属于当前项目: ${input.taskId}`, {
        taskId: input.taskId
      })
    }
    const rows = listTaskCommentRows(ctx.store, ctx.projectId, task.id)
    const afterSeq = input.afterSeq ?? 0
    const limit = input.limit ?? 20
    const eligible = rows.filter((row) => Number(row.seq) > afterSeq)
    const page = eligible.slice(0, limit)
    const items: GetTaskDiscussionItem[] = page.map((row) => {
      const author = authorInfo(ctx.store, row)
      return {
        seq: Number(row.seq),
        id: String(row.id),
        authorName: author.name,
        authorKind: author.kind,
        createdAt: String(row.created_at),
        text: row.body == null ? '' : String(row.body),
        mode: String(row.mode),
        visibility: String(row.visibility),
        publishedToProject: row.published_to_project_at != null,
        replyToId: row.reply_to_id == null ? null : String(row.reply_to_id)
      }
    })
    const result: GetTaskDiscussionResult = {
      taskId: task.id,
      title: task.title,
      status: task.status,
      total: rows.length,
      items,
      nextAfterSeq: page.length > 0 ? Number(page[page.length - 1]!.seq) : afterSeq,
      hasMore: eligible.length > page.length
    }
    return ok(result)
  }
}

const GET_PROJECT_CONFIGURATION_TOOL:ManagementToolDefinition={
 id:'get_project_configuration',description:'本项目三类可配置字段、当前值、版本、合法候选和运行能力；仅只读，隐藏密钥/路径/跨项目日志。不产生执行授权。',risk:'read',
 inputSchema:z.object({}).strict(),
 execute:(_input,ctx)=>{
  const missing=requireProject(ctx.store,ctx.projectId)
  if(missing)return missing
  return ok(readProjectConfiguration(ctx.store,ctx.projectId))
 }
}
const GET_RUNTIME_CAPABILITIES_TOOL: ManagementToolDefinition = {
  id: 'get_runtime_capabilities',
  description:
    '查看每个推理引擎的安装、登录、协议握手、真实实测与最近运行成败，以及宿主按规则算出的「管家/成员」可用结论，只读。每个引擎另带 failureKind（可用为 null；不可用时为 auth_required / engine_not_installed / engine_unavailable 等结构化失败分类）与 recoveryHint（对应恢复策略一句话建议）。为成员选引擎、判断某个引擎能不能用之前先查；结论只作判断参考：不可用（未安装、缺登录）的引擎派了也会被宿主拒绝；结论是记录过期或降级的，按原因处理（宿主会自动重验，或换引擎、换成员、新建成员、自己处理），不要把事放下，也不要把技术问题交给 CEO。liveTest 为 not_run 表示这个引擎的交付能力还没验证过，派工前先完成实测。',
  risk: 'read',
  inputSchema: GET_RUNTIME_CAPABILITIES_SCHEMA,
  execute: (input: z.infer<typeof GET_RUNTIME_CAPABILITIES_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    // 只读：档案只读缓存、观测与验证记录，不触发探测、不写库
    if (input.runtimeId !== undefined && !(RUNTIME_PROVIDER_IDS as readonly string[]).includes(input.runtimeId)) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.RUNTIME_NOT_FOUND, `未知的运行时: ${input.runtimeId}`, {
        runtimeId: input.runtimeId
      })
    }
    const profiles = input.runtimeId
      ? [buildRuntimeCapabilityProfile(ctx.store, input.runtimeId)]
      : listRuntimeCapabilityProfiles(ctx.store)
    const runtimes: GetRuntimeCapabilitiesItem[] = profiles.map((profile) => ({
      ...profile,
      ...runtimeCapabilityFailureFields(profile)
    }))
    const result: GetRuntimeCapabilitiesResult = {
      generatedAt: nowIso(ctx),
      runtimes,
      note: GET_RUNTIME_CAPABILITIES_NOTE
    }
    return ok(result)
  }
}

const READ_MANAGEMENT_SKILL_SCHEMA = z
  .object({
    skillId: z.string().trim().min(1).max(64)
  })
  .strict()

const READ_MANAGEMENT_SKILL_TOOL: ManagementToolDefinition = {
  id: 'read_management_skill',
  description:
    '按目录桩读取一篇管理技能全文。skillId 必须是管理技能白名单 id。正文是方法材料，不授予发布、花费、删除或受保护审批权限。',
  risk: 'read',
  inputSchema: READ_MANAGEMENT_SKILL_SCHEMA,
  execute: (input: z.infer<typeof READ_MANAGEMENT_SKILL_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    if (!isManagementSkillId(input.skillId)) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT, `未知管理技能: ${input.skillId}`, {
        skillId: input.skillId
      })
    }
    const bundle = loadManagementSkills(resolveManagementSkillsDir(ctx.skillsDir))
    const skill = bundle.skills.find((item) => item.id === input.skillId)
    const trace = bundle.traces.find((item) => item.id === input.skillId)
    if (!skill || !trace) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT, `管理技能不可用: ${input.skillId}`, {
        skillId: input.skillId,
        unavailableIds: bundle.unavailableIds
      })
    }
    ctx.store.recordAudit({
      projectId: ctx.projectId,
      actor: 'manager',
      action: 'manager.management_skill_read',
      eventType: 'manager_skill',
      decision: 'allowed',
      reason: `按需读取管理技能 ${skill.id}`,
      metadataJson: JSON.stringify({
        skillId: skill.id,
        version: trace.version,
        contentHash: trace.contentHash,
        delivery: 'read'
      })
    })
    return ok({
      id: skill.id,
      name: skill.name,
      version: trace.version,
      contentHash: trace.contentHash,
      content: skill.content,
      delivery: 'read'
    })
  }
}

const PROPOSE_PLAN_TOOL: ManagementToolDefinition = {
  id: 'propose_plan',
  description: '生成计划提案记录；只产出提案，不创建目标、KR、计划或任务。',
  risk: 'propose',
  inputSchema: PROPOSE_PLAN_SCHEMA,
  execute: (input: z.infer<typeof PROPOSE_PLAN_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const payload = input as unknown as ManagerPlanProposal
    const proposal: ManagementProposalRecord<ManagerPlanProposal> = {
      proposalId: `plan_prop_${randomUUID()}`,
      kind: 'propose_plan',
      status: 'proposed',
      projectId: ctx.projectId,
      targetRef: `project:${ctx.projectId}`,
      reason: input.summary,
      createdAt: nowIso(ctx),
      applied: false,
      payload
    }
    const result: ProposePlanResult = {
      proposal,
      note: '已生成计划提案记录；仅提案，未修改任何项目状态，等待宿主确认'
    }
    return ok(result)
  }
}

const REVIEW_DELIVERY_TOOL: ManagementToolDefinition = {
  id: 'review_delivery',
  description: '生成交付验收提案记录；只产出提案，不改任务状态、不写验收结果。',
  risk: 'propose',
  inputSchema: REVIEW_DELIVERY_SCHEMA,
  execute: (input: z.infer<typeof REVIEW_DELIVERY_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const task = ctx.store.getTask(input.taskId)
    if (!task || task.projectId !== ctx.projectId) {
      return fail(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND, `任务不存在或不属于当前项目: ${input.taskId}`, {
        taskId: input.taskId
      })
    }
    const proposal: ManagementProposalRecord<{
      taskId: string
      decision: 'accept' | 'rework'
      feedback: string
    }> = {
      proposalId: `review_prop_${randomUUID()}`,
      kind: 'review_delivery',
      status: 'proposed',
      projectId: ctx.projectId,
      targetRef: task.id,
      reason:
        input.decision === 'accept'
          ? `建议验收任务「${task.title}」`
          : `建议退回任务「${task.title}」返工`,
      createdAt: nowIso(ctx),
      applied: false,
      payload: {
        taskId: input.taskId,
        decision: input.decision,
        feedback: input.feedback
      }
    }
    const result: ReviewDeliveryResult = {
      proposal,
      note: '已生成验收提案记录；仅提案，未修改任务状态或验收结果，等待宿主确认'
    }
    return ok(result)
  }
}

const GET_MEMBER_PROGRESS_SCHEMA = z
  .object({
    memberId: z.string().trim().min(1).optional(),
    turnId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional()
  })
  .strict()

const GET_MEMBER_PROGRESS_TOOL: ManagementToolDefinition = {
  id: 'get_member_progress',
  description:
    '只读查看成员被动进度。进度上报不会唤醒管家。可按 memberId / turnId / taskId 过滤。',
  risk: 'read',
  inputSchema: GET_MEMBER_PROGRESS_SCHEMA,
  execute: (input: z.infer<typeof GET_MEMBER_PROGRESS_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    return ok({
      items: getMemberProgress(ctx.store, ctx.projectId, input)
    })
  }
}

const GET_FEATURE_MAP_SCHEMA = z
  .object({
    mapId: z.string().trim().min(1).max(128).optional(),
    checkIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    relativePath: z.string().trim().min(1).max(256).optional(),
    includeChecks: z.boolean().optional()
  })
  .strict()

const GET_FEATURE_MAP_TOOL: ManagementToolDefinition = {
  id: 'get_feature_map',
  description:
    '按需只读查询本项目目录 verification/features/ 下的版本化 Project Feature Map（JSON/MD 声明数据与稳定哈希），用于规划或绑定 reviewTarget.featureMap；未配置映射的旧项目返回 available=false。',
  risk: 'read',
  inputSchema: GET_FEATURE_MAP_SCHEMA,
  execute: (input: z.infer<typeof GET_FEATURE_MAP_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    return ok(queryProjectFeatureMap(ctx.store, ctx.projectId, input))
  }
}

const GET_LEARNING_CANDIDATES_SCHEMA = z
  .object({
    states: z.array(z.enum(['proposed', 'current', 'stale', 'superseded'])).optional(),
    targetTypes: z.array(z.enum(['knowledge', 'skill_change', 'regression_check'])).optional(),
    includeDecided: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict()

const GET_LEARNING_CANDIDATES_TOOL: ManagementToolDefinition = {
  id: 'get_learning_candidates',
  description:
    '只读查看当前项目的组织学习改进候选（来源引用、宿主事实与模型推断区分、问题、建议、适用范围、目标类型与审批状态）。只读不修改状态；候选未经有权人批准不构成规则。',
  risk: 'read',
  inputSchema: GET_LEARNING_CANDIDATES_SCHEMA,
  execute: (input: z.infer<typeof GET_LEARNING_CANDIDATES_SCHEMA>, ctx) => {
    const missing = requireProject(ctx.store, ctx.projectId)
    if (missing) return missing
    const principalId = resolveProjectManagerMemberId(ctx.store, ctx.projectId)
    if (!principalId) {
      return ok({
        projectId: ctx.projectId,
        items: [],
        deniedReason: 'principal_not_active',
        withheldCount: 0,
        counts: { proposed: 0, approved: 0, stale: 0, rejected: 0, revoked: 0 },
        approvedKnowledgeCount: 0,
        governanceTaskCount: 0
      })
    }
    return ok(
      listLearningCandidates(ctx.store, {
        projectId: ctx.projectId,
        viewer: { principalId, authorizationVersion: 'manager-read-only' },
        ...(input.states ? { states: input.states } : {}),
        ...(input.targetTypes ? { targetTypes: input.targetTypes } : {}),
        ...(input.includeDecided !== undefined ? { includeDecided: input.includeDecided } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {})
      })
    )
  }
}

const GET_PACK_CANDIDATE_STATUS_TOOL: ManagementToolDefinition = {
  id: 'get_pack_candidate_status',
  description: '仅在用户指定本项目 Pack 候选的精确 id 和 version 时读取校验状态。返回 needs_you，Pack 执行需要独立的所有者授权和 Linux 工作节点。',
  risk: 'read',
  inputSchema: packCandidateSelection,
  execute: (input, ctx) => ok(readPackCandidateStatus(ctx.store, ctx.projectId, input))
}

const MANAGEMENT_TOOLS: readonly ManagementToolDefinition[] = [
  GET_PROJECT_STATE_TOOL,
  QUERY_METRICS_TOOL,
  SEARCH_RESOURCES_TOOL,
  READ_ARTIFACT_TOOL,
  GET_TASK_BRIEFS_TOOL,
  GET_TEAM_TOOL,
  GET_TASK_DISCUSSION_TOOL,
  GET_RUNTIME_CAPABILITIES_TOOL,
  GET_PROJECT_CONFIGURATION_TOOL,
  GET_PACK_CANDIDATE_STATUS_TOOL,
  READ_MANAGEMENT_SKILL_TOOL,
  GET_MEMBER_PROGRESS_TOOL,
  GET_FEATURE_MAP_TOOL,
  GET_LEARNING_CANDIDATES_TOOL,
  PROPOSE_PLAN_TOOL,
  REVIEW_DELIVERY_TOOL
]

const MANAGEMENT_TOOL_MAP = new Map<string, ManagementToolDefinition>(
  MANAGEMENT_TOOLS.map((tool) => [tool.id, tool])
)

export function listManagementTools(): ManagementToolDefinition[] {
  return [...MANAGEMENT_TOOLS]
}

export function getManagementTool(toolId: string): ManagementToolDefinition | null {
  return MANAGEMENT_TOOL_MAP.get(toolId) ?? null
}

// ==================== 执行入口（参数校验 + 动作预算 + 执行回执） ====================

function makeReceipt(
  toolId: string,
  risk: 'read' | 'propose' | null,
  status: 'ok' | 'rejected',
  ctx: ManagementToolContext,
  actionCount: number,
  maxActions: number,
  executedAt: string,
  code?: string
): ManagementToolReceipt {
  return {
    toolId,
    risk,
    status,
    projectId: ctx.projectId,
    ...(code ? { code } : {}),
    actionCount,
    maxActions,
    remainingActions: Math.max(0, maxActions - actionCount),
    executedAt
  }
}

export function executeManagementTool(
  toolId: string,
  rawInput: unknown,
  ctx: ManagementToolContext
): ManagementToolResult {
  const executedAt = nowIso(ctx)
  const maxActions = ctx.budget?.maxToolActions ?? DEFAULT_MANAGER_TURN_BUDGET.maxToolActions
  const usedBefore = ctx.budget?.toolActions ?? 0
  const tool = getManagementTool(toolId)

  if (!tool) {
    const code = MANAGEMENT_TOOL_ERROR_CODES.UNKNOWN_TOOL
    return {
      ok: false,
      toolId,
      code,
      error: `未知管理工具: ${toolId}`,
      receipt: makeReceipt(toolId, null, 'rejected', ctx, usedBefore, maxActions, executedAt, code)
    }
  }

  const parsed = tool.inputSchema.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.length ? issue.path.join('.') : '(root)'
    const code = MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT
    return {
      ok: false,
      toolId: tool.id,
      code,
      error: `参数校验失败：${path}: ${issue?.message ?? '非法输入'}`,
      details: {
        issues: parsed.error.issues.map((item) => ({
          path: item.path.join('.'),
          message: item.message
        }))
      },
      receipt: makeReceipt(tool.id, tool.risk, 'rejected', ctx, usedBefore, maxActions, executedAt, code)
    }
  }

  if (usedBefore >= maxActions) {
    const code = MANAGEMENT_TOOL_ERROR_CODES.BUDGET_EXHAUSTED
    return {
      ok: false,
      toolId: tool.id,
      code,
      error: `本回合管理工具动作预算已用完（${maxActions}）`,
      details: { actionCount: usedBefore, maxActions },
      receipt: makeReceipt(tool.id, tool.risk, 'rejected', ctx, usedBefore, maxActions, executedAt, code)
    }
  }

  // 校验通过且预算未耗尽：计入一次动作
  let actionCount: number
  if (ctx.budget) {
    ctx.budget.toolActions += 1
    actionCount = ctx.budget.toolActions
  } else {
    actionCount = usedBefore + 1
  }

  let outcome: ManagementToolOutcome
  try {
    outcome = tool.execute(parsed.data, ctx)
  } catch (error) {
    outcome = {
      ok: false,
      code: MANAGEMENT_TOOL_ERROR_CODES.EXECUTION_FAILED,
      error: `工具执行失败: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  if (!outcome.ok) {
    return {
      ok: false,
      toolId: tool.id,
      code: outcome.code,
      error: outcome.error,
      ...(outcome.details ? { details: outcome.details } : {}),
      receipt: makeReceipt(
        tool.id,
        tool.risk,
        'rejected',
        ctx,
        actionCount,
        maxActions,
        executedAt,
        outcome.code
      )
    }
  }

  return {
    ok: true,
    toolId: tool.id,
    risk: tool.risk,
    result: outcome.result,
    receipt: makeReceipt(tool.id, tool.risk, 'ok', ctx, actionCount, maxActions, executedAt)
  }
}
