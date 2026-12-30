import { dirname } from 'node:path'
import {
  DEFAULT_STAGE_CAPABILITIES,
  type AccountCapabilities,
  type AccountStage,
  type AccountTrack,
  type AgentRole,
  type AgentRun,
  type AgentRunStatus,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionEventType,
  type AgentSessionPurpose,
  type AgentSessionRunLink,
  type AgentSessionStatus,
  type AgentSessionSurface,
  type AgentSessionTitleSource,
  type Approval,
  type ApprovalKind,
  type ApprovalStatus,
  type Asset,
  type AssetVerificationStatus,
  type AuditLog,
  type Benchmark,
  type CloneMode,
  type CostEntry,
  type Platform,
  type ProductionReservation,
  type Project,
  type PublishRecord,
  type RuntimeBinding,
  type RuntimeProviderId,
  type Sku,
  type Sprint,
  type SprintSnapshot,
  type SprintStatus,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type TaskType
} from '../../shared/contracts'
import type { GoalRef } from '../../shared/manager-contracts'
import { readBusinessProfile } from '../business/profile'
import { readStoredExecution } from '../../shared/execution'
import { parseReviewTarget } from '../../shared/review-quality'
import { parseJsonArray, type SqlRow } from './store-shared'
import type { TaskDependencyRecord } from './task-dependencies'

// ==================== Manager 任务契约字段（SPEC V1.1 §7.3） ====================

function validateGoalRefEntry(value: unknown, label: string): GoalRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是 GoalRef 对象`)
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'existing_kr') {
    if (typeof record.id !== 'string' || record.id.trim() === '') {
      throw new Error(`${label} 是 existing_kr，必须提供非空 id`)
    }
    return { kind: 'existing_kr', id: record.id }
  }
  if (record.kind === 'proposed_kr') {
    if (typeof record.key !== 'string' || record.key.trim() === '') {
      throw new Error(`${label} 是 proposed_kr，必须提供非空 key`)
    }
    return { kind: 'proposed_kr', key: record.key }
  }
  throw new Error(`${label} 的 kind 必须是 existing_kr 或 proposed_kr`)
}

/** 校验 GoalRef 数组并归一化为规范结构；非法时抛出明确错误，不静默丢弃。 */
export function validateGoalRefList(value: unknown, label: string): GoalRef[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} 必须是 GoalRef 数组`)
  }
  return value.map((entry, index) => validateGoalRefEntry(entry, `${label}[${index}]`))
}

/** 校验字符串数组；非法时抛出明确错误，不静默丢弃。 */
export function validateInputRefList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} 必须是字符串数组`)
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new Error(`${label}[${index}] 必须是字符串`)
    }
    return entry
  })
}

function parseStoredJsonArray(raw: unknown, column: string, taskId: string): unknown {
  if (typeof raw !== 'string') {
    throw new Error(`任务 ${taskId} 的 ${column} 列不是 JSON 文本`)
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`任务 ${taskId} 的 ${column} 不是合法 JSON: ${detail}`)
  }
}

export function parseTaskGoalRefs(raw: unknown, taskId: string): GoalRef[] | null {
  if (raw == null) return null
  const parsed = parseStoredJsonArray(raw, 'contributes_to', taskId)
  return validateGoalRefList(parsed, `任务 ${taskId} 的 contributes_to`)
}

export function parseTaskInputRefs(raw: unknown, taskId: string): string[] | null {
  if (raw == null) return null
  const parsed = parseStoredJsonArray(raw, 'input_refs', taskId)
  return validateInputRefList(parsed, `任务 ${taskId} 的 input_refs`)
}

export function serializeTaskGoalRefs(value: GoalRef[] | null | undefined): string | null {
  if (value == null) return null
  return JSON.stringify(validateGoalRefList(value, 'contributesTo'))
}

export function serializeTaskInputRefs(value: string[] | null | undefined): string | null {
  if (value == null) return null
  return JSON.stringify(validateInputRefList(value, 'inputRefs'))
}

function parseCapabilities(raw: unknown, stage: AccountStage): AccountCapabilities {
  if (typeof raw === 'string' && raw) {
    try {
      return JSON.parse(raw) as AccountCapabilities
    } catch {
      // fall through to default
    }
  }
  return { ...DEFAULT_STAGE_CAPABILITIES[stage] }
}

export function rowToProject(row: SqlRow): Project {
  const memoryPath = String(row.memory_path)
  const stored = readBusinessProfile(row.business_profile_json)
  return {
    id: String(row.id),
    name: String(row.name),
    market: String(row.market) as Project['market'],
    category: String(row.category),
    budgetDailyUsd: Number(row.budget_daily_usd),
    budgetMonthlyUsd: Number(row.budget_monthly_usd),
    productionBudgetConfirmed: Number(row.production_budget_confirmed) === 1,
    assetRootDir: String(row.asset_root_dir),
    memoryPath,
    projectDir: memoryPath ? dirname(memoryPath) : '',
    status: String(row.status) as Project['status'],
    isDemo: Boolean(row.is_demo),
    businessProfile: stored.profile,
    businessProfileLegacy: stored.legacy,
    singleAccount: Number(row.single_account ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function rowToSku(row: SqlRow): Sku {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    code: String(row.code),
    name: String(row.name),
    category: String(row.category),
    tier: String(row.tier) as Sku['tier'],
    grossMarginRate: Number(row.gross_margin_rate),
    sellingPoints: parseJsonArray<string>(row.selling_points_json),
    budgetDailyUsd: Number(row.budget_daily_usd),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function rowToAsset(row: SqlRow): Asset {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    versionNo: row.version_no == null ? 1 : Number(row.version_no),
    inputHash: row.input_hash == null ? null : String(row.input_hash),
    outputLabel: row.output_label == null ? null : String(row.output_label),
    verificationStatus: (
      row.verification_status ? String(row.verification_status) : 'pending_verification'
    ) as AssetVerificationStatus,
    kind: String(row.kind) as Asset['kind'],
    filePath: String(row.file_path),
    sha256: String(row.sha256),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    metadataJson: String(row.metadata_json),
    createdAt: String(row.created_at)
  }
}

export function rowToBenchmark(row: SqlRow): Benchmark {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    platform: String(row.platform) as Platform,
    sourceUrl: String(row.source_url),
    accountHandle: row.account_handle == null ? null : String(row.account_handle),
    title: String(row.title),
    cloneMode: String(row.clone_mode) as CloneMode,
    blueprintJson: row.blueprint_json == null ? null : String(row.blueprint_json),
    visualLockJson: row.visual_lock_json == null ? null : String(row.visual_lock_json),
    createdAt: String(row.created_at)
  }
}

export function rowToAccountTrack(row: SqlRow): AccountTrack {
  const stage = String(row.stage) as AccountStage
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    platform: String(row.platform) as Platform,
    accountKind: String(row.account_kind) as AccountTrack['accountKind'],
    partitionId: String(row.partition_id),
    proxyUrl: row.proxy_url == null ? null : String(row.proxy_url),
    stage,
    objectiveTitle: String(row.objective_title),
    objectiveTarget: Number(row.objective_target),
    objectiveCurrent: Number(row.objective_current),
    objectiveUnit: String(row.objective_unit),
    dailyPublishLimit: Number(row.daily_publish_limit),
    minPublishIntervalMin: Number(row.min_publish_interval_min),
    dailyBudgetUsd: Number(row.daily_budget_usd),
    capabilities: parseCapabilities(row.capabilities_json, stage),
    statusLight: String(row.status_light) as AccountTrack['statusLight'],
    landingUrlOverride:
      row.landing_url_override == null || String(row.landing_url_override).trim() === ''
        ? null
        : String(row.landing_url_override),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function rowToTask(row: SqlRow): Task {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    accountTrackId: row.account_track_id == null ? null : String(row.account_track_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    benchmarkId: row.benchmark_id == null ? null : String(row.benchmark_id),
    parentTaskId: row.parent_task_id == null ? null : String(row.parent_task_id),
    sprintId: row.sprint_id == null ? null : String(row.sprint_id),
    addedInSprint: Boolean(row.added_in_sprint),
    taskType: (row.task_type ? String(row.task_type) : 'content') as TaskType,
    title: String(row.title),
    deliverable: row.deliverable == null ? '' : String(row.deliverable),
    description: String(row.description),
    assignee: row.assignee == null ? '未指派' : String(row.assignee),
    assigneeMemberId: row.assignee_member_id == null ? null : String(row.assignee_member_id),
    priority: (row.priority ? String(row.priority) : 'P1') as TaskPriority,
    blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
    acceptanceCriteria: parseJsonArray<string>(row.acceptance_criteria_json),
    reviewFeedback: row.review_feedback == null ? null : String(row.review_feedback),
    publishCopy: row.publish_copy == null ? null : String(row.publish_copy),
    targetArtifactId: row.target_artifact_id == null ? null : String(row.target_artifact_id),
    reviewTarget: row.review_target_json == null ? null : parseReviewTarget(String(row.review_target_json)),
    agentRole: String(row.agent_role) as Task['agentRole'],
    skills: parseJsonArray<string>(row.skills_json),
    ...readStoredExecution(row.execution_json),
    objectiveId: row.objective_id == null ? null : String(row.objective_id),
    contributesTo: parseTaskGoalRefs(row.contributes_to, String(row.id)),
    inputRefs: parseTaskInputRefs(row.input_refs, String(row.id)),
    status: String(row.status) as TaskStatus,
    stepCursor: row.step_cursor == null ? null : String(row.step_cursor),
    estimatedCostUsd: Number(row.estimated_cost_usd),
    actualCostUsd: Number(row.actual_cost_usd),
    actualCostRecorded: Number(row.actual_cost_recorded) === 1,
    retryCount: Number(row.retry_count),
    outputSummary: row.output_summary == null ? null : String(row.output_summary),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    isDemo: Boolean(row.is_demo),
    originKind: (row.origin_kind ? String(row.origin_kind) : 'manual') as Task['originKind'],
    sourceMessageId: row.source_message_id == null ? null : String(row.source_message_id),
    obligationId: row.obligation_id == null ? null : String(row.obligation_id),
    startedAt: row.started_at == null ? null : String(row.started_at),
    completedAt: row.completed_at == null ? null : String(row.completed_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function rowToTaskDependency(row: SqlRow): TaskDependencyRecord {
  return {
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    upstreamTaskId: String(row.upstream_task_id),
    ordinal: Number(row.ordinal),
    sourceMask: Number(row.source_mask)
  }
}

export function rowToApproval(row: SqlRow): Approval {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    accountTrackId: row.account_track_id == null ? null : String(row.account_track_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    artifactId: row.artifact_id == null ? null : String(row.artifact_id),
    copyHash: row.copy_hash == null ? null : String(row.copy_hash),
    kind: String(row.kind) as ApprovalKind,
    title: String(row.title),
    detail: String(row.detail),
    screenshotPath: row.screenshot_path == null ? null : String(row.screenshot_path),
    payloadJson: String(row.payload_json),
    status: String(row.status) as ApprovalStatus,
    decisionNote: row.decision_note == null ? null : String(row.decision_note),
    invalidatedReason: row.invalidated_reason == null ? null : String(row.invalidated_reason),
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at == null ? null : String(row.resolved_at)
  }
}

export function rowToCostEntry(row: SqlRow): CostEntry {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    accountTrackId: row.account_track_id == null ? null : String(row.account_track_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    provider: String(row.provider),
    model: String(row.model),
    amountUsd: row.amount_usd == null ? null : Number(row.amount_usd),
    amount: row.amount == null ? (row.amount_usd == null ? null : Number(row.amount_usd)) : Number(row.amount),
    currency: row.currency == null ? (row.amount_usd == null ? null : 'USD') : String(row.currency),
    category: String(row.category) as CostEntry['category'],
    source: String(row.source) as CostEntry['source'],
    evidenceRef: row.evidence_ref == null ? null : String(row.evidence_ref),
    taskRunId: row.run_id == null ? null : String(row.run_id),
    ...(row.reservation_id == null ? {} : {
      reservationId: String(row.reservation_id),
      reservedCostUsd: Number(row.reserved_cost_usd),
      reconciliationStatus: row.amount_usd == null ? 'pending' as const : 'reconciled' as const
    }),
    occurredAt: String(row.occurred_at ?? row.created_at),
    minutes: row.minutes == null ? null : Number(row.minutes),
    reason: row.reason == null ? null : String(row.reason),
    // v28 之前登记的凭证没有这两列
    ...(row.cost_source == null ? {} : { costSource: String(row.cost_source) as CostEntry['costSource'] }),
    ...(row.authorization_id == null ? {} : { authorizationId: String(row.authorization_id) }),
    createdAt: String(row.created_at)
  }
}

export function rowToProductionReservation(row: SqlRow): ProductionReservation {
  const receiptId = row.receipt_id == null ? null : String(row.receipt_id)
  const hadReceiptJoin = row.receipt_entry_id != null
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    accountTrackId: row.account_track_id == null ? null : String(row.account_track_id),
    skuId: row.sku_id == null ? null : String(row.sku_id),
    toolName: String(row.tool_name),
    provider: String(row.provider),
    operationKey: String(row.operation_key),
    maxUsd: Number(row.max_usd),
    estimateUsd: row.estimate_usd == null ? null : Number(row.estimate_usd),
    capEvidenceRef: String(row.cap_evidence_ref),
    receiptId,
    status: String(row.status) as ProductionReservation['status'],
    expiresAt: String(row.expires_at),
    resolvedAt: row.resolved_at == null ? null : String(row.resolved_at),
    releaseReason: row.release_reason == null ? null : String(row.release_reason),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    receipt: hadReceiptJoin
      ? {
          id: String(row.receipt_entry_id),
          amountUsd: row.receipt_amount_usd == null ? null : Number(row.receipt_amount_usd),
          amount: row.receipt_amount == null ? null : Number(row.receipt_amount),
          currency: row.receipt_currency == null ? null : String(row.receipt_currency),
          evidenceRef: row.receipt_evidence_ref == null ? null : String(row.receipt_evidence_ref),
          occurredAt: String(row.receipt_occurred_at ?? row.receipt_created_at),
          createdAt: String(row.receipt_created_at)
        }
      : null,
    ...(row.authorization_id == null ? {} : { authorizationId: String(row.authorization_id) })
  }
}

export function rowToAuditLog(row: SqlRow): AuditLog {
  return {
    id: String(row.id),
    projectId: row.project_id == null ? null : String(row.project_id),
    accountTrackId: row.account_track_id == null ? null : String(row.account_track_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    actor: String(row.actor),
    action: String(row.action),
    eventType: row.event_type == null ? 'audit' : String(row.event_type),
    decision: String(row.decision) as AuditLog['decision'],
    reason: row.reason == null ? null : String(row.reason),
    beforeJson: row.before_json == null ? null : String(row.before_json),
    afterJson: row.after_json == null ? null : String(row.after_json),
    metadataJson: String(row.metadata_json),
    createdAt: String(row.created_at)
  }
}

export function rowToSprint(row: SqlRow): Sprint {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    goal: String(row.goal),
    startDate: String(row.start_date),
    endDate: String(row.end_date),
    status: String(row.status) as SprintStatus,
    createdAt: String(row.created_at),
    closedAt: row.closed_at == null ? null : String(row.closed_at)
  }
}

export function rowToSprintSnapshot(row: SqlRow): SprintSnapshot {
  return {
    id: String(row.id),
    sprintId: String(row.sprint_id),
    projectId: String(row.project_id),
    name: String(row.name),
    goal: String(row.goal),
    startDate: String(row.start_date),
    endDate: String(row.end_date),
    deliveredArtifactCount: Number(row.delivered_artifact_count),
    registeredPublishCount: Number(row.registered_publish_count),
    completedTaskCount: Number(row.completed_task_count),
    carriedOverCount: Number(row.carried_over_count),
    returnedToBacklogCount: Number(row.returned_to_backlog_count),
    cancelledCount: Number(row.cancelled_count),
    snapshotJson: String(row.snapshot_json),
    createdAt: String(row.created_at)
  }
}

export const CONFIGURABLE_RUNTIME_ROLES: readonly AgentRole[] = [
  'coordinator',
  'research',
  'creative',
  'compliance'
]

export function defaultRuntimeBinding(agentRole: AgentRole): RuntimeBinding {
  return {
    agentRole,
    runtimeId: 'local_builtin',
    modelOverride: null,
    effort: null,
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    scope: 'global',
    updatedAt: new Date(0).toISOString()
  }
}

export function rowToRuntimeBinding(row: SqlRow): RuntimeBinding {
  return {
    agentRole: String(row.agent_role) as AgentRole,
    runtimeId: (row.runtime_id ? String(row.runtime_id) : 'local_builtin') as RuntimeProviderId,
    modelOverride: row.model_override == null ? null : String(row.model_override),
    effort: row.effort == null || String(row.effort).trim() === '' ? null : String(row.effort),
    endpointId: row.endpoint_id == null || String(row.endpoint_id).trim() === '' ? null : String(row.endpoint_id),
    mediaRuntimeId:
      row.media_runtime_id == null ? null : (String(row.media_runtime_id) as RuntimeProviderId),
    enableAiMediaGen: Boolean(row.enable_ai_media_gen),
    // 全局表没有这一列，项目覆盖表也没有：scope 由查询方按来源表标记，
    // 这里只在行里真的带 scope 时才用行值（测试或手工构造的行）
    scope: row.scope === 'project' ? 'project' : 'global',
    updatedAt: String(row.updated_at)
  }
}

export function rowToAgentRun(row: SqlRow): AgentRun {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    agentRole: String(row.agent_role) as AgentRole,
    runtimeId: (row.runtime_id ? String(row.runtime_id) : 'local_builtin') as RuntimeProviderId,
    modelUsed: row.model_used == null ? null : String(row.model_used),
    logPath: row.log_path == null ? null : String(row.log_path),
    triggeredBy: String(row.triggered_by),
    status: String(row.status) as AgentRunStatus,
    inputVersion: row.input_version == null ? null : String(row.input_version),
    promptReferences: parseJsonArray<NonNullable<AgentRun['promptReferences']>[number]>(row.prompt_references_json),
    summary: row.summary == null ? null : String(row.summary),
    artifactIds: parseJsonArray<string>(row.artifact_ids_json),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    actualCostRecorded: Number(row.actual_cost_recorded) === 1,
    retryOfRunId: row.retry_of_run_id == null ? null : String(row.retry_of_run_id),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    stopBlockedReason: row.stop_blocked_reason == null ? null : String(row.stop_blocked_reason),
    stopBlockedAt: row.stop_blocked_at == null ? null : String(row.stop_blocked_at),
    launchRequested: parseLaunchSideJson(row.launch_requested_json),
    launchEffective: parseLaunchSideJson(row.launch_effective_json)
  }
}

function parseLaunchSideJson(raw: unknown): AgentRun['launchRequested'] {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as { model?: unknown; effort?: unknown; argNames?: unknown }
    return {
      model: typeof parsed.model === 'string' ? parsed.model : null,
      effort: typeof parsed.effort === 'string' ? parsed.effort : null,
      argNames: Array.isArray(parsed.argNames)
        ? parsed.argNames.filter((item): item is string => typeof item === 'string')
        : []
    }
  } catch {
    return null
  }
}

export function rowToPublishRecord(row: SqlRow): PublishRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    accountTrackId: String(row.account_track_id),
    artifactId: row.artifact_id == null ? null : String(row.artifact_id),
    platform: String(row.platform) as Platform,
    platformContentId: String(row.platform_content_id),
    publishedUrl: row.published_url == null ? null : String(row.published_url),
    source: String(row.source) as PublishRecord['source'],
    registeredBy: String(row.registered_by),
    publishedAt: String(row.published_at),
    manualReceipt: parseJsonValue(row.manual_receipt_json) as PublishRecord['manualReceipt'],
    connectorId: row.connector_id == null ? null : String(row.connector_id),
    siteNamespace: row.site_namespace == null ? null : String(row.site_namespace),
    postId: row.post_id == null ? null : String(row.post_id),
    operationKey: row.operation_key == null ? null : String(row.operation_key),
    outcome: row.outcome == null ? null : String(row.outcome),
    artifactVersion: row.artifact_version == null ? null : Number(row.artifact_version),
    contentHash: row.content_hash == null ? null : String(row.content_hash),
    createdAt: String(row.created_at)
  }
}

function parseJsonValue(raw: unknown): unknown {
  if (raw == null) return null
  try {
    return JSON.parse(String(raw)) as unknown
  } catch {
    return null
  }
}

function parseTitleSource(raw: unknown): AgentSessionTitleSource | null {
  return raw === 'model' || raw === 'user' ? raw : null
}

export function rowToAgentSession(row: SqlRow): AgentSession {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    agentRole: String(row.agent_role) as AgentRole,
    runtimeId: String(row.runtime_id) as RuntimeProviderId,
    nativeSessionId: row.native_session_id == null ? null : String(row.native_session_id),
    modelOverride: row.model_override == null ? null : String(row.model_override),
    effort: row.effort == null ? null : String(row.effort),
    endpointId: row.endpoint_id == null ? null : String(row.endpoint_id),
    status: String(row.status) as AgentSessionStatus,
    title: row.title == null ? null : String(row.title),
    titleSource: parseTitleSource(row.title_source),
    workDir: row.work_dir == null ? null : String(row.work_dir),
    // v11 之前的行没有这一列的值，迁移时统一补成 panel
    surface: (row.surface == null ? 'panel' : String(row.surface)) as AgentSessionSurface,
    // v37 之前的行迁移时统一补成 interactive
    purpose: (row.purpose == null ? 'interactive' : String(row.purpose)) as AgentSessionPurpose,
    ownerKind: (row.owner_kind == null ? 'legacy' : String(row.owner_kind)) as AgentSession['ownerKind'],
    ownerRef: row.owner_ref == null ? '' : String(row.owner_ref),
    memberId: row.member_id == null ? null : String(row.member_id),
    contextKey: row.context_key == null ? null : String(row.context_key),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastActiveAt: String(row.last_active_at)
  }
}

export function rowToAgentSessionEvent(row: SqlRow): AgentSessionEvent {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    seq: Number(row.seq),
    type: String(row.type) as AgentSessionEventType,
    payload: parseJsonValue(row.payload_json),
    createdAt: String(row.created_at)
  }
}

export function rowToAgentSessionRunLink(row: SqlRow): AgentSessionRunLink {
  return {
    runId: String(row.run_id),
    sessionId: String(row.session_id),
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    inputVersion: row.input_version == null ? null : String(row.input_version),
    configurationFingerprint:
      row.configuration_fingerprint == null ? null : String(row.configuration_fingerprint),
    workDir: row.work_dir == null ? null : String(row.work_dir),
    createdAt: String(row.created_at)
  }
}
