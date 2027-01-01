import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  AgentRun,
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventType,
  AgentSessionRunLink,
  AgentSessionTitleSource,
  AppSettings,
  Approval,
  ApprovalStatus,
  Asset,
  AssetVerificationStatus,
  AuditLog,
  Benchmark,
  BotMessage,
  BotProfile,
  CloseSprintInput,
  CostEntry,
  CreateAccountTrackInput,
  CreateAgentSessionInput,
  CreateProjectInput,
  CreateSkuInput,
  CreateSprintInput,
  CreateTaskInput,
  KeyResult,
  KrEvaluation,
  KrEvaluationKind,
  MetricSnapshot,
  Objective,
  ProductionReservation,
  ProductionReservationFilter,
  ProductionReservationStatus,
  Project,
  ProjectMemoryEntry,
  PublishRecord,
  RegisterPublishInput,
  RetroReviewStatus,
  Retrospective,
  ReviewTaskInput,
  RuntimeBinding,
  SetRuntimeBindingInput,
  Sku,
  Sprint,
  SprintSnapshot,
  StoryboardBlueprint,
  Task,
  TaskStatus,
  TransitionTaskInput,
  UpdateBotProfileInput,
  AgentSessionSummary,
  AgentSessionSurface,
  UpdateAgentSessionInput,
  UpdateTaskInput,
  WorkbenchSummary
} from '../../shared/contracts'
import { openDatabase } from './schema'
import {
  closeObjective,
  createKeyResult,
  createObjective,
  createProjectMemory,
  deleteProjectMemory,
  getActiveObjective,
  getKeyResult,
  getLatestClosedObjective,
  getObjective,
  getProjectMemory,
  listKeyResults,
  listProjectMemory,
  reconfirmProjectMemoryContent,
  updateKeyResultRow,
  updateProjectMemoryContent,
  type CreateKeyResultInput,
  type CreateObjectiveInput,
  type CreateProjectMemoryInput,
  type ReconfirmProjectMemoryOptions,
  type UpdateKeyResultPatch
} from './okr'
import {
  createKrEvaluation,
  createRetrospective,
  getLatestKrEvaluations,
  getRetrospective,
  listKrEvaluations,
  listRetrospectives,
  setRetrospectiveReview,
  type CreateKrEvaluationInput,
  type CreateRetrospectiveInput
} from './okr-reviews'
import {
  insertMetricSnapshot,
  listMetricSnapshots,
  type InsertMetricSnapshotInput,
  type MetricSnapshotFilter
} from './metrics'
import {
  createBotMessage,
  getBotMessage,
  getLatestBotMessage,
  listBotMessages,
  markBotMessageActed,
  type CreateBotMessageInput
} from './bot-messages'
import {
  ensureBotState,
  getBotState,
  setBotPaused,
  setBotPendingPlanToken,
  type BotStateRecord
} from './bot-state'
import {
  nowIso,
  type CreateAgentRunInput,
  type CreateApprovalInput,
  type CreateAssetRecordInput,
  type CreateBenchmarkRecordInput,
  type DailySpendScope,
  type PlanConfirmationRecord,
  type RecordActivityInput,
  type RecordAuditInput,
  type RecordCostInput,
  type UpdateAgentRunInput
} from './store-shared'
import {
  createProject,
  getProject,
  listProjects,
  setProjectDirectory,
  createSku,
  getSku,
  listSkus
} from './projects'
import {
  createAsset,
  createBenchmark,
  getAsset,
  getBenchmark,
  getNextAssetVersion,
  listAssets,
  listBenchmarks,
  listTaskArtifacts,
  updateAssetVerificationStatus,
  updateBenchmarkBlueprint
} from './assets'
import {
  createAccountTrack,
  getAccountTrack,
  listAccountTracks,
  updateAccountProxy,
  updateAccountStage
} from './account-tracks'
import { createTask, getTask, listTasks, updateTask, updateTaskStatus } from './tasks'
import {
  listTaskDependencies,
  listTaskDependents,
  replaceTaskDependencies,
  type ReplaceTaskDependenciesInput,
  type TaskDependencyRecord
} from './task-dependencies'
import { reviewTask, transitionTask } from './task-lifecycle'
import {
  clearProjectRuntimeBinding,
  createAgentRun,
  getAgentRun,
  getRuntimeBinding,
  listAgentRuns,
  listRuntimeBindings,
  setRuntimeBinding,
  updateAgentRun
} from './agent-runs'
import {
  appendAgentSessionEvent,
  closeActiveAgentSessions,
  createAgentSession,
  createAgentSessionRunLink,
  deleteAgentSession,
  getAgentSession,
  getAgentSessionRunLink,
  listAgentSessionEvents,
  listAgentSessionRunLinks,
  listAgentSessions,
  listAgentSessionSummaries,
  setAgentSessionWorkDir,
  updateAgentSession,
  updateAgentSessionTitle,
  type CreateAgentSessionRunLinkInput
} from './agent-sessions'
import { getAppSettings, updateAppSettings } from './settings'
import { getBotProfile, updateBotProfile } from './bot-profiles'
import {
  closeSprint,
  createSprint,
  getActiveSprint,
  getSprint,
  listSprintSnapshots,
  listSprints
} from './sprints'
import { createApproval, getApproval, listApprovals, resolveApproval } from './approvals'
import { listPublishRecords, registerPublish, requestPublishApproval } from './publish'
import {
  getDailyPublishCount,
  getDailySpend,
  getLastPublishTimestamp,
  getMonthlySpend,
  getPlanConfirmation,
  getWorkbenchSummary,
  listAuditLogs,
  recordActivity,
  recordAudit,
  recordCost,
  savePlanConfirmation
} from './analytics'
import { seedDemoProjectIfEmpty } from './demo-seed'
import {
  getProductionReservation,
  listProductionReservations,
  pendingProductionUsd,
  releaseReservation,
  settleReservation,
  type ProductionReservationWindow,
  type ReleaseReservationOptions
} from './actual-costs'
import {
  getWorkflowItem,
  getWorkflowRun,
  getWorkflowRunByRequest,
  listWorkflowItems,
  listWorkflowRuns,
  recordWorkflowCancelIntent,
  registerWorkflowRun,
  updateWorkflowItemState,
  type RegisterWorkflowRunInput,
  type RegisterWorkflowRunResult,
  type WorkflowItemRow,
  type WorkflowItemState,
  type WorkflowRunRow
} from './workflow-runs'

export { computeCopyHash } from './store-shared'
export type {
  CreateAgentRunInput,
  CreateApprovalInput,
  CreateAssetRecordInput,
  CreateBenchmarkRecordInput,
  DailySpendScope,
  PlanConfirmationRecord,
  RecordActivityInput,
  RecordAuditInput,
  RecordCostInput,
  UpdateAgentRunInput
} from './store-shared'
export type { CreateBotMessageInput } from './bot-messages'
export type { BotStateRecord } from './bot-state'
export type {
  ReplaceTaskDependenciesInput,
  TaskDependencyInput,
  TaskDependencyRecord
} from './task-dependencies'
export {
  TASK_DEPENDENCY_SOURCE_EXPLICIT,
  TASK_DEPENDENCY_SOURCE_INPUT
} from './task-dependencies'
export type {
  CreateKeyResultInput,
  CreateObjectiveInput,
  CreateProjectMemoryInput,
  ReconfirmProjectMemoryOptions,
  UpdateKeyResultPatch
} from './okr'
export type { CreateKrEvaluationInput, CreateRetrospectiveInput } from './okr-reviews'
export type { InsertMetricSnapshotInput, MetricSnapshotFilter } from './metrics'
export type {
  RegisterWorkflowRunInput,
  RegisterWorkflowRunResult,
  WorkflowItemRow,
  WorkflowItemState,
  WorkflowRunRow
} from './workflow-runs'

export class AdeStore {
  readonly db: DatabaseSync
  readonly dbPath: string
  readonly dataDir: string | null

  constructor(dbPath: string, dataDir?: string, options?: { recoverInterruptedRuns?: boolean }) {
    this.dbPath = dbPath
    this.dataDir = dataDir ?? (dbPath !== ':memory:' ? dirname(dbPath) : null)

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = openDatabase(dbPath)
    if (options?.recoverInterruptedRuns !== false) this.recoverInterruptedAgentRuns()
  }

  /**
   * Runs left 'running' by a previous process crash would never converge to a
   * terminal state and would block new executions forever. Safe to call at
   * construction time only — no in-flight runs can exist yet.
   */
  private recoverInterruptedAgentRuns(): void {
    const now = nowIso()
    const interrupted = this.db
      .prepare("SELECT id FROM agent_runs WHERE status IN ('running', 'queued')")
      .all() as Array<Record<string, unknown>>
    for (const row of interrupted) {
      const runId = String(row.id)
      this.db
        .prepare(
          `UPDATE agent_runs
           SET status = 'failed',
               error_message = COALESCE(error_message, 'utility 进程中断，执行记录已标记为失败'),
               finished_at = COALESCE(finished_at, ?),
               stop_blocked_reason = COALESCE(stop_blocked_reason, ?),
               stop_blocked_at = COALESCE(stop_blocked_at, ?)
           WHERE id = ?`
        )
        .run(now, `进程中断：遗留 Run 的停止结果未核实（Run ${runId}）`, now, runId)
    }
    // 恢复不能证明外部执行已停止：所有带停止阻断 Run 的 active scope 持有租约都补上释放阻断。
    const stoppedScopes = this.db
      .prepare(
        `SELECT DISTINCT s.id AS scope_id, r.stop_blocked_reason AS reason
         FROM collab_worker_scopes s
         JOIN agent_runs r ON r.id = s.run_id
         WHERE s.status = 'active' AND r.stop_blocked_reason IS NOT NULL`
      )
      .all() as Array<Record<string, unknown>>
    for (const row of stoppedScopes) {
      this.db
        .prepare(
          "UPDATE collab_resource_leases SET release_blocked_reason = COALESCE(release_blocked_reason, ?), release_blocked_at = COALESCE(release_blocked_at, ?) WHERE scope_id = ? AND status = 'held'"
        )
        .run(String(row.reason), now, String(row.scope_id))
    }
    // 启动时仍为 active 且持有 held 租约的 Run 关联 scope 必是上次进程遗留：
    // 无法证明旧执行已停止时保守阻断租约与重派，交给人工对账。
    const orphanScopes = this.db
      .prepare(
        `SELECT DISTINCT s.id AS scope_id, s.run_id AS run_id
         FROM collab_worker_scopes s
         WHERE s.status = 'active' AND s.run_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM collab_resource_leases l WHERE l.scope_id = s.id AND l.status = 'held')`
      )
      .all() as Array<Record<string, unknown>>
    for (const row of orphanScopes) {
      const scopeId = String(row.scope_id)
      const runId = String(row.run_id)
      const reason = `进程中断/升级前遗留：active scope 仍持有租约，停止结果未核实（Run ${runId}）`
      this.db
        .prepare(
          `UPDATE agent_runs
           SET stop_blocked_reason = COALESCE(stop_blocked_reason, ?),
               stop_blocked_at = COALESCE(stop_blocked_at, ?)
           WHERE id = ?`
        )
        .run(reason, now, runId)
      this.db
        .prepare(
          "UPDATE collab_resource_leases SET release_blocked_reason = COALESCE(release_blocked_reason, ?), release_blocked_at = COALESCE(release_blocked_at, ?) WHERE scope_id = ? AND status = 'held'"
        )
        .run(reason, now, scopeId)
    }
  }

  close(): void {
    this.db.close()
  }

  // ==================== Projects ====================

  listProjects(): Project[] {
    return listProjects(this)
  }

  getProject(projectId: string): Project | null {
    return getProject(this, projectId)
  }

  createProject(input: CreateProjectInput & { isDemo?: boolean }): Project {
    return createProject(this, input)
  }

  /** 占位包装：见 projects.ts 中的 setProjectDirectory */
  setProjectDirectory(projectId: string, directory: string): Project {
    return setProjectDirectory(this, projectId, directory)
  }

  // ==================== SKUs ====================

  listSkus(projectId: string): Sku[] {
    return listSkus(this, projectId)
  }

  getSku(skuId: string): Sku | null {
    return getSku(this, skuId)
  }

  createSku(input: CreateSkuInput): Sku {
    return createSku(this, input)
  }

  // ==================== Assets ====================

  listAssets(projectId: string, skuId?: string): Asset[] {
    return listAssets(this, projectId, skuId)
  }

  getAsset(assetId: string): Asset | null {
    return getAsset(this, assetId)
  }

  createAsset(input: CreateAssetRecordInput): Asset {
    return createAsset(this, input)
  }

  updateAssetVerificationStatus(assetId: string, status: AssetVerificationStatus): Asset {
    return updateAssetVerificationStatus(this, assetId, status)
  }

  listTaskArtifacts(taskId: string): Asset[] {
    return listTaskArtifacts(this, taskId)
  }

  getNextAssetVersion(taskId: string | null, benchmarkId?: string | null): number {
    return getNextAssetVersion(this, taskId, benchmarkId)
  }

  // ==================== Benchmarks ====================

  listBenchmarks(projectId: string): Benchmark[] {
    return listBenchmarks(this, projectId)
  }

  getBenchmark(benchmarkId: string): Benchmark | null {
    return getBenchmark(this, benchmarkId)
  }

  createBenchmark(input: CreateBenchmarkRecordInput): Benchmark {
    return createBenchmark(this, input)
  }

  updateBenchmarkBlueprint(benchmarkId: string, blueprint: StoryboardBlueprint): Benchmark {
    return updateBenchmarkBlueprint(this, benchmarkId, blueprint)
  }

  // ==================== Account Tracks ====================

  listAccountTracks(projectId: string): AccountTrack[] {
    return listAccountTracks(this, projectId)
  }

  getAccountTrack(accountId: string): AccountTrack | null {
    return getAccountTrack(this, accountId)
  }

  createAccountTrack(input: CreateAccountTrackInput): AccountTrack {
    return createAccountTrack(this, input)
  }

  updateAccountStage(accountId: string, stage: AccountStage, note?: string): AccountTrack {
    return updateAccountStage(this, accountId, stage, note)
  }

  updateAccountProxy(accountId: string, proxyUrl: string | null): AccountTrack {
    return updateAccountProxy(this, accountId, proxyUrl)
  }

  // ==================== Tasks ====================

  listTasks(projectId: string): Task[] {
    return listTasks(this, projectId)
  }

  getTask(taskId: string): Task | null {
    return getTask(this, taskId)
  }

  createTask(input: CreateTaskInput): Task {
    return createTask(this, input)
  }

  listTaskDependencies(taskId: string): TaskDependencyRecord[] {
    return listTaskDependencies(this, taskId)
  }

  listTaskDependents(projectId: string, upstreamTaskId: string): TaskDependencyRecord[] {
    return listTaskDependents(this, projectId, upstreamTaskId)
  }

  replaceTaskDependencies(input: ReplaceTaskDependenciesInput): TaskDependencyRecord[] {
    return replaceTaskDependencies(this, input)
  }

  updateTask(input: UpdateTaskInput): Task {
    return updateTask(this, input)
  }

  updateTaskStatus(taskId: string, status: TaskStatus, summary?: string): Task {
    return updateTaskStatus(this, taskId, status, summary)
  }

  // ==================== Task State Machine ====================

  transitionTask(input: TransitionTaskInput): Task {
    return transitionTask(this, input)
  }

  reviewTask(input: ReviewTaskInput): Task {
    return reviewTask(this, input)
  }

  // ==================== Agent Runs ====================

  createAgentRun(input: CreateAgentRunInput): AgentRun {
    return createAgentRun(this, input)
  }

  updateAgentRun(runId: string, patch: UpdateAgentRunInput): AgentRun {
    return updateAgentRun(this, runId, patch)
  }

  listAgentRuns(taskId: string): AgentRun[] {
    return listAgentRuns(this, taskId)
  }

  getAgentRun(runId: string): AgentRun | null {
    return getAgentRun(this, runId)
  }

  // ==================== Agent Sessions ====================
  // 常驻会话：native_session_id 用于 session/resume；事件按 seq 重放。

  createAgentSession(input: CreateAgentSessionInput): AgentSession {
    return createAgentSession(this, input)
  }

  getAgentSession(sessionId: string): AgentSession | null {
    return getAgentSession(this, sessionId)
  }

  listAgentSessions(projectId: string): AgentSession[] {
    return listAgentSessions(this, projectId)
  }

  /** 会话列表用的摘要（标题 + 消息条数），只列给某个界面用的会话 */
  listAgentSessionSummaries(
    projectId: string,
    surface: AgentSessionSurface
  ): Array<Omit<AgentSessionSummary, 'resident'>> {
    return listAgentSessionSummaries(this, projectId, surface)
  }

  /** 删除一条会话；它的对话记录随外键级联一起删 */
  deleteAgentSession(sessionId: string): boolean {
    return deleteAgentSession(this, sessionId)
  }

  updateAgentSession(sessionId: string, patch: UpdateAgentSessionInput): AgentSession {
    return updateAgentSession(this, sessionId, patch)
  }

  updateAgentSessionTitle(
    sessionId: string,
    title: string | null,
    source: AgentSessionTitleSource | null
  ): AgentSession {
    return updateAgentSessionTitle(this, sessionId, title, source)
  }

  setAgentSessionWorkDir(sessionId: string, workDir: string | null): AgentSession {
    return setAgentSessionWorkDir(this, sessionId, workDir)
  }

  /** 服务启动时把上次留下的 active 会话记录关掉；返回受影响的行数 */
  closeActiveAgentSessions(): number {
    return closeActiveAgentSessions(this)
  }

  appendAgentSessionEvent(
    sessionId: string,
    type: AgentSessionEventType,
    payload: unknown
  ): AgentSessionEvent {
    return appendAgentSessionEvent(this, sessionId, type, payload)
  }

  listAgentSessionEvents(sessionId: string, afterSeq = 0): AgentSessionEvent[] {
    return listAgentSessionEvents(this, sessionId, afterSeq)
  }

  /** 业务 Run ↔ 根 Session 的显式归属链接（一个 Run 一条根会话链接） */
  createAgentSessionRunLink(input: CreateAgentSessionRunLinkInput): AgentSessionRunLink {
    return createAgentSessionRunLink(this, input)
  }

  getAgentSessionRunLink(runId: string): AgentSessionRunLink | null {
    return getAgentSessionRunLink(this, runId)
  }

  /** 一条会话被哪些 Run 使用过（按建立链接的先后） */
  listAgentSessionRunLinks(sessionId: string): AgentSessionRunLink[] {
    return listAgentSessionRunLinks(this, sessionId)
  }

  // ==================== Runtime Bindings ====================
  // 解析顺序：项目自设 > 全局默认 > 内置兜底；scope 标记来源

  getRuntimeBinding(agentRole: AgentRole, projectId?: string): RuntimeBinding {
    return getRuntimeBinding(this, agentRole, projectId)
  }

  listRuntimeBindings(projectId?: string): RuntimeBinding[] {
    return listRuntimeBindings(this, projectId)
  }

  setRuntimeBinding(input: SetRuntimeBindingInput): RuntimeBinding {
    return setRuntimeBinding(this, input)
  }

  clearProjectRuntimeBinding(projectId: string, agentRole: AgentRole): RuntimeBinding {
    return clearProjectRuntimeBinding(this, projectId, agentRole)
  }

  // ==================== 项目 Bot 的介绍 ====================

  getBotProfile(projectId: string): BotProfile {
    return getBotProfile(this, projectId)
  }

  updateBotProfile(input: UpdateBotProfileInput): BotProfile {
    return updateBotProfile(this, input)
  }

  // ==================== Sprints & Snapshots ====================

  listSprints(projectId: string): Sprint[] {
    return listSprints(this, projectId)
  }

  getSprint(sprintId: string): Sprint | null {
    return getSprint(this, sprintId)
  }

  getActiveSprint(projectId: string): Sprint | null {
    return getActiveSprint(this, projectId)
  }

  createSprint(input: CreateSprintInput): Sprint {
    return createSprint(this, input)
  }

  closeSprint(input: CloseSprintInput): { snapshot: SprintSnapshot; nextSprint: Sprint | null } {
    return closeSprint(this, input)
  }

  listSprintSnapshots(projectId: string): SprintSnapshot[] {
    return listSprintSnapshots(this, projectId)
  }

  // ==================== Approvals & Publish Records ====================

  listApprovals(projectId?: string): Approval[] {
    return listApprovals(this, projectId)
  }

  getApproval(approvalId: string): Approval | null {
    return getApproval(this, approvalId)
  }

  createApproval(input: CreateApprovalInput): Approval {
    return createApproval(this, input)
  }

  resolveApproval(approvalId: string, status: Exclude<ApprovalStatus, 'pending'>, note?: string, actor = 'user'): Approval {
    return resolveApproval(this, approvalId, status, note, actor)
  }

  requestPublishApproval(taskId: string, actor = 'user'): Approval {
    return requestPublishApproval(this, taskId, actor)
  }

  registerPublish(input: RegisterPublishInput): { record: PublishRecord; deduplicated: boolean } {
    return registerPublish(this, input)
  }

  listPublishRecords(projectId: string, taskId?: string): PublishRecord[] {
    return listPublishRecords(this, projectId, taskId)
  }

  // ==================== Plan Confirmations ====================

  savePlanConfirmation(previewToken: string, projectId: string, taskIds: string[]): void {
    return savePlanConfirmation(this, previewToken, projectId, taskIds)
  }

  getPlanConfirmation(previewToken: string): PlanConfirmationRecord | null {
    return getPlanConfirmation(this, previewToken)
  }

  // ==================== Workbench Summary ====================

  getWorkbenchSummary(projectId: string): WorkbenchSummary {
    return getWorkbenchSummary(this, projectId)
  }

  // ==================== Costs & Daily Quotas ====================

  recordCost(input: RecordCostInput): CostEntry {
    return recordCost(this, input)
  }

  getDailySpend(scope: DailySpendScope): number {
    return getDailySpend(this, scope)
  }

  getMonthlySpend(scope: {
    projectId: string
    skuId?: string | null
    accountTrackId?: string | null
  }): number {
    return getMonthlySpend(this, scope)
  }

  /** 活跃 reserved 预占占用，可按 UTC 日/月窗口与 project/account/SKU 维度过滤 */
  pendingProductionUsd(
    scope: { projectId: string; accountTrackId?: string | null; skuId?: string | null },
    window?: ProductionReservationWindow
  ): number {
    return pendingProductionUsd(this, scope, window)
  }

  listProductionReservations(
    projectId: string,
    filter: ProductionReservationStatus | ProductionReservationFilter = {}
  ): ProductionReservation[] {
    return listProductionReservations(this, projectId, filter)
  }

  getProductionReservation(reservationId: string): ProductionReservation | null {
    return getProductionReservation(this, reservationId)
  }

  releaseReservation(
    reservationId: string,
    reason: string,
    actor = 'user',
    options: ReleaseReservationOptions = {}
  ): ProductionReservation {
    return releaseReservation(this, reservationId, reason, actor, options)
  }

  settleReservation(
    reservationId: string,
    input: { amountUsd: number; reason: string; actor?: string } | number,
    positionalReason?: string,
    positionalActor?: string
  ): ProductionReservation {
    return settleReservation(this, reservationId, input, positionalReason, positionalActor)
  }

  getDailyPublishCount(accountTrackId: string): number {
    return getDailyPublishCount(this, accountTrackId)
  }

  getLastPublishTimestamp(accountTrackId: string): string | null {
    return getLastPublishTimestamp(this, accountTrackId)
  }

  // ==================== Audit Logs & Activity ====================

  listAuditLogs(projectId?: string, limit = 100, taskId?: string): AuditLog[] {
    return listAuditLogs(this, projectId, limit, taskId)
  }

  recordAudit(input: RecordAuditInput): AuditLog {
    return recordAudit(this, input)
  }

  recordActivity(input: RecordActivityInput): AuditLog {
    return recordActivity(this, input)
  }

  // ==================== Bot Messages & State ====================

  createBotMessage(input: CreateBotMessageInput): BotMessage {
    return createBotMessage(this, input)
  }

  getBotMessage(messageId: string): BotMessage | null {
    return getBotMessage(this, messageId)
  }

  listBotMessages(projectId: string, limit?: number, offset = 0): BotMessage[] {
    return listBotMessages(this, projectId, limit, offset)
  }

  getLatestBotMessage(projectId: string): BotMessage | null {
    return getLatestBotMessage(this, projectId)
  }

  markBotMessageActed(messageId: string): void {
    markBotMessageActed(this, messageId)
  }

  getBotState(projectId: string): BotStateRecord | null {
    return getBotState(this, projectId)
  }

  ensureBotState(projectId: string): BotStateRecord {
    return ensureBotState(this, projectId)
  }

  setBotPaused(projectId: string, paused: boolean): BotStateRecord {
    return setBotPaused(this, projectId, paused)
  }

  setBotPendingPlanToken(projectId: string, token: string | null): BotStateRecord {
    return setBotPendingPlanToken(this, projectId, token)
  }

  // ==================== Demo Seed ====================

  seedDemoProjectIfEmpty(): Project | null {
    return seedDemoProjectIfEmpty(this)
  }

  // ==================== OKR：目标与关键结果 ====================

  createObjective(input: CreateObjectiveInput): Objective {
    return createObjective(this, input)
  }

  getObjective(objectiveId: string): Objective | null {
    return getObjective(this, objectiveId)
  }

  getActiveObjective(projectId: string): Objective | null {
    return getActiveObjective(this, projectId)
  }

  getLatestClosedObjective(projectId: string): Objective | null {
    return getLatestClosedObjective(this, projectId)
  }

  closeObjective(objectiveId: string, closedAt: string): void {
    return closeObjective(this, objectiveId, closedAt)
  }

  createKeyResult(input: CreateKeyResultInput): KeyResult {
    return createKeyResult(this, input)
  }

  getKeyResult(keyResultId: string): KeyResult | null {
    return getKeyResult(this, keyResultId)
  }

  listKeyResults(objectiveId: string): KeyResult[] {
    return listKeyResults(this, objectiveId)
  }

  updateKeyResultRow(keyResultId: string, patch: UpdateKeyResultPatch): KeyResult {
    return updateKeyResultRow(this, keyResultId, patch)
  }

  // ==================== OKR：评分与复盘 ====================

  createKrEvaluation(input: CreateKrEvaluationInput): KrEvaluation {
    return createKrEvaluation(this, input)
  }

  listKrEvaluations(objectiveId: string, kind?: KrEvaluationKind): KrEvaluation[] {
    return listKrEvaluations(this, objectiveId, kind)
  }

  getLatestKrEvaluations(objectiveId: string): KrEvaluation[] {
    return getLatestKrEvaluations(this, objectiveId)
  }

  createRetrospective(input: CreateRetrospectiveInput): Retrospective {
    return createRetrospective(this, input)
  }

  getRetrospective(retroId: string): Retrospective | null {
    return getRetrospective(this, retroId)
  }

  listRetrospectives(objectiveId: string): Retrospective[] {
    return listRetrospectives(this, objectiveId)
  }

  setRetrospectiveReview(
    retroId: string,
    status: Exclude<RetroReviewStatus, 'pending'>,
    note?: string | null
  ): Retrospective {
    return setRetrospectiveReview(this, retroId, status, note)
  }

  createProjectMemory(input: CreateProjectMemoryInput): ProjectMemoryEntry {
    return createProjectMemory(this, input)
  }

  getProjectMemory(id: string): ProjectMemoryEntry | null {
    return getProjectMemory(this, id)
  }

  updateProjectMemoryContent(id: string, content: string): ProjectMemoryEntry {
    return updateProjectMemoryContent(this, id, content)
  }

  reconfirmProjectMemoryContent(id: string, options: ReconfirmProjectMemoryOptions): ProjectMemoryEntry {
    return reconfirmProjectMemoryContent(this, id, options)
  }

  deleteProjectMemory(id: string): ProjectMemoryEntry | null {
    return deleteProjectMemory(this, id)
  }

  listProjectMemory(projectId: string): ProjectMemoryEntry[] {
    return listProjectMemory(this, projectId)
  }

  // ==================== 应用设置 ====================

  getAppSettings(): AppSettings {
    return getAppSettings(this)
  }

  updateAppSettings(patch: Partial<AppSettings>): AppSettings {
    return updateAppSettings(this, patch)
  }

  // ==================== 指标快照 ====================

  insertMetricSnapshot(input: InsertMetricSnapshotInput): MetricSnapshot {
    return insertMetricSnapshot(this, input)
  }

  listMetricSnapshots(filter: MetricSnapshotFilter): MetricSnapshot[] {
    return listMetricSnapshots(this, filter)
  }

  // ==================== Workflow 运行关联 ====================

  registerWorkflowRun(input: RegisterWorkflowRunInput): RegisterWorkflowRunResult {
    return registerWorkflowRun(this, input)
  }

  getWorkflowRun(runId: string): WorkflowRunRow | null {
    return getWorkflowRun(this, runId)
  }

  getWorkflowRunByRequest(projectId: string, requestId: string): WorkflowRunRow | null {
    return getWorkflowRunByRequest(this, projectId, requestId)
  }

  listWorkflowRuns(filter: { projectId?: string; taskId?: string } = {}): WorkflowRunRow[] {
    return listWorkflowRuns(this, filter)
  }

  getWorkflowItem(runId: string, itemId: string): WorkflowItemRow | null {
    return getWorkflowItem(this, runId, itemId)
  }

  listWorkflowItems(runId: string): WorkflowItemRow[] {
    return listWorkflowItems(this, runId)
  }

  recordWorkflowCancelIntent(runId: string): boolean {
    return recordWorkflowCancelIntent(this, runId)
  }

  updateWorkflowItemState(runId: string, itemId: string, state: WorkflowItemState): boolean {
    return updateWorkflowItemState(this, runId, itemId, state)
  }
}
