/**
 * PEU V0.2 P0-1：统一持久化任务执行授权（单一真值）。
 *
 * 约定：
 * - tasks.origin_kind 仅记录来源，不参与任何执行放行判定。
 * - 待确认的轻量委派/升级任务必须在 task_execution_authorizations 写入 pending_confirmation，
 *   且在 CEO 确认复验通过写入 authorized 之前，禁止被任何入口（pickReadyTask / pickNextReadyTask /
 *   pickWorkflowStartTask / lockTaskForRunningClaim / dispatch_task / delegate_member_work / startMemberExecution）启动。
 * - 对存在授权记录的任务，核对最新授权状态及任务提案摘要；
 *   对无授权记录的 lightweight_delegation / chat_promotion 任务按 fail-closed 返回 false；
 *   无授权记录的历史 manual / plan 任务保持既有兼容性。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import { findConfirmedPlanForTask } from './manager-state'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export type TaskExecutionAuthorizationStatus =
  | 'pending_confirmation'
  | 'authorized'
  | 'revoked'
  | 'superseded'

export type TaskExecutionGrantedBy = 'ceo' | 'manager_policy' | 'plan_confirmation'

export interface TaskExecutionAuthorization {
  id: string
  projectId: string
  taskId: string
  status: TaskExecutionAuthorizationStatus
  proposalHash: string
  expectedVersion: number
  grantedBy: TaskExecutionGrantedBy | null
  requestId: string | null
  reason: string | null
  payloadJson: string
  grantedAt: string | null
  revokedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface TaskExecutionProposalHashInput {
  projectId: string
  sourceMessageId: string | null
  memberId: string | null
  title: string
  deliverable: string
  acceptanceCriteria: readonly string[]
  taskType: string
  executionJson: string | null
}

export function computeTaskExecutionProposalHash(input: TaskExecutionProposalHashInput): string {
  const canonical = JSON.stringify({
    projectId: input.projectId,
    sourceMessageId: input.sourceMessageId ?? null,
    memberId: input.memberId ?? null,
    title: input.title,
    deliverable: input.deliverable,
    acceptanceCriteria: [...input.acceptanceCriteria],
    taskType: input.taskType,
    executionJson: input.executionJson ?? null
  })
  return createHash('sha256').update(canonical).digest('hex')
}

// 生命周期、进度、优先级变化不改变执行范围。旧版摘要仍按原字段复验。
export function taskProposalDigest(task: Task, legacy = false, memberId = task.assigneeMemberId): string {
  const base = computeTaskExecutionProposalHash({
    projectId: task.projectId,
    sourceMessageId: task.sourceMessageId ?? null,
    memberId: memberId ?? null,
    title: task.title,
    deliverable: task.deliverable,
    acceptanceCriteria: task.acceptanceCriteria,
    taskType: task.taskType,
    executionJson: task.execution ? JSON.stringify(task.execution) : null
  })
  if (legacy) return base
  const scope = [base, task.description, task.skuId, task.accountTrackId, task.objectiveId, task.agentRole]
  return 'v2:' + createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

function matchesAuthorizedTask(store: AdeStore, auth: TaskExecutionAuthorization): boolean {
  // 改派预检可能传入候选成员。先验证持久化任务，改派本身另走策略及成员授权。
  const task = store.getTask(auth.taskId)
  if (!task || task.projectId !== auth.projectId) return false
  const legacy = !auth.proposalHash.startsWith('v2:')
  if (taskProposalDigest(task, legacy) === auth.proposalHash) return true
  if (!task.assigneeMemberId) return false
  let original: unknown
  try {
    original = JSON.parse(auth.payloadJson).memberId
  } catch {
    return false
  }
  if (original !== null && typeof original !== 'string') return false
  if (taskProposalDigest(task, legacy, original) !== auth.proposalHash) return false
  return Boolean(store.db.prepare(
    'SELECT 1 FROM team_member_task_grants WHERE project_id = ? AND task_id = ? AND member_id = ?'
  ).get(task.projectId, task.id, task.assigneeMemberId))
}

function rowToAuth(row: SqlRow): TaskExecutionAuthorization {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    status: String(row.status) as TaskExecutionAuthorizationStatus,
    proposalHash: String(row.proposal_hash),
    expectedVersion: Number(row.expected_version),
    grantedBy: row.granted_by == null ? null : (String(row.granted_by) as TaskExecutionGrantedBy),
    requestId: row.request_id == null ? null : String(row.request_id),
    reason: row.reason == null ? null : String(row.reason),
    payloadJson: String(row.payload_json ?? '{}'),
    grantedAt: row.granted_at == null ? null : String(row.granted_at),
    revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }
}

export function getTaskExecutionAuthorization(
  store: AdeStore,
  authorizationId: string
): TaskExecutionAuthorization | null {
  const row = store.db
    .prepare('SELECT * FROM task_execution_authorizations WHERE id = ?')
    .get(authorizationId) as SqlRow | undefined
  return row ? rowToAuth(row) : null
}

export function getLatestTaskExecutionAuthorization(
  store: AdeStore,
  projectId: string,
  taskId: string
): TaskExecutionAuthorization | null {
  const row = store.db
    .prepare(
      `SELECT * FROM task_execution_authorizations
        WHERE project_id = ? AND task_id = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1`
    )
    .get(projectId, taskId) as SqlRow | undefined
  return row ? rowToAuth(row) : null
}

export function findTaskExecutionAuthorizationByRequestId(
  store: AdeStore,
  projectId: string,
  requestId: string
): TaskExecutionAuthorization | null {
  const trimmed = requestId.trim()
  if (!trimmed) return null
  const row = store.db
    .prepare(
      `SELECT * FROM task_execution_authorizations
        WHERE project_id = ? AND request_id = ?
        LIMIT 1`
    )
    .get(projectId, trimmed) as SqlRow | undefined
  return row ? rowToAuth(row) : null
}

export function createPendingTaskExecutionAuthorization(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    proposalHash: string
    expectedVersion: number
    requestId?: string | null
    reason?: string | null
    payloadJson?: string
  }
): TaskExecutionAuthorization {
  const id = `teauth_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO task_execution_authorizations (
         id, project_id, task_id, status, proposal_hash, expected_version,
         granted_by, request_id, reason, payload_json, granted_at, revoked_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'pending_confirmation', ?, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.taskId,
      input.proposalHash,
      input.expectedVersion,
      input.requestId?.trim() || null,
      input.reason ?? null,
      input.payloadJson ?? '{}',
      now,
      now
    )
  return getTaskExecutionAuthorization(store, id)!
}

export function createAuthorizedTaskExecutionAuthorization(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    proposalHash: string
    expectedVersion: number
    grantedBy: TaskExecutionGrantedBy
    requestId?: string | null
    reason?: string | null
    payloadJson?: string
  }
): TaskExecutionAuthorization {
  const id = `teauth_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO task_execution_authorizations (
         id, project_id, task_id, status, proposal_hash, expected_version,
         granted_by, request_id, reason, payload_json, granted_at, revoked_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'authorized', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.taskId,
      input.proposalHash,
      input.expectedVersion,
      input.grantedBy,
      input.requestId?.trim() || null,
      input.reason ?? null,
      input.payloadJson ?? '{}',
      now,
      now,
      now
    )
  return getTaskExecutionAuthorization(store, id)!
}

export function authorizePendingTaskExecution(
  store: AdeStore,
  input: {
    authorizationId: string
    expectedProposalHash: string
    grantedBy: TaskExecutionGrantedBy
    requestId?: string | null
    reason?: string | null
  }
): TaskExecutionAuthorization {
  const now = nowIso()
  const updated = store.db
    .prepare(
      `UPDATE task_execution_authorizations
          SET status = 'authorized',
              granted_by = ?,
              request_id = COALESCE(?, request_id),
              reason = COALESCE(?, reason),
              granted_at = ?,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending_confirmation'
          AND proposal_hash = ?`
    )
    .run(
      input.grantedBy,
      input.requestId?.trim() || null,
      input.reason ?? null,
      now,
      now,
      input.authorizationId,
      input.expectedProposalHash
    )
  if (Number(updated.changes) !== 1) {
    throw new Error('TASK_EXECUTION_AUTH_STALE：任务执行授权已失效、已处理或提案摘要不匹配')
  }
  return getTaskExecutionAuthorization(store, input.authorizationId)!
}

export function revokeTaskExecutionAuthorization(
  store: AdeStore,
  input: { authorizationId: string; reason?: string | null }
): TaskExecutionAuthorization {
  const now = nowIso()
  store.db
    .prepare(
      `UPDATE task_execution_authorizations
          SET status = 'revoked',
              reason = COALESCE(?, reason),
              revoked_at = ?,
              updated_at = ?
        WHERE id = ? AND status IN ('pending_confirmation', 'authorized')`
    )
    .run(input.reason ?? null, now, now, input.authorizationId)
  return getTaskExecutionAuthorization(store, input.authorizationId)!
}

export function hasActiveTaskExecutionAuthorization(
  store: AdeStore,
  projectId: string,
  taskId: string
): boolean {
  const latest = getLatestTaskExecutionAuthorization(store, projectId, taskId)
  return latest?.status === 'authorized' && matchesAuthorizedTask(store, latest)
}

/**
 * 调度器、领取锁与手动运行共用的执行授权底线：
 * - 最新授权必须有效，任务执行范围必须与已批准提案一致；
 * - 若无记录且来源为 lightweight_delegation / chat_promotion，则 fail-closed 拒绝；
 * - 若无记录且来源为历史 manual / plan，沿用既有兼容行为返回 true。
 */
export function isTaskAllowedByExecutionAuthorization(store: AdeStore, task: Task): boolean {
  const latest = getLatestTaskExecutionAuthorization(store, task.projectId, task.id)
  if (latest) return latest.status === 'authorized' && matchesAuthorizedTask(store, latest)
  if (task.originKind === 'lightweight_delegation' || task.originKind === 'chat_promotion') {
    return false
  }
  return true
}

/**
 * Manager 自动派发 / 委派 / 启动成员执行共用的授权判据：
 * 既要通过持久化执行授权底线（无待确认/已撤销阻断），又要具备明确 authorized 记录或已确认计划。
 */
export function isTaskAuthorizedForManagerDispatch(
  store: AdeStore,
  projectId: string,
  task: Task
): boolean {
  if (task.projectId !== projectId) return false
  const latest = getLatestTaskExecutionAuthorization(store, projectId, task.id)
  if (latest) return latest.status === 'authorized' && matchesAuthorizedTask(store, latest)
  if (task.originKind === 'lightweight_delegation' || task.originKind === 'chat_promotion') return false
  return Boolean(findConfirmedPlanForTask(store, projectId, task.id))
}
