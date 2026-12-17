/**
 * TK-Money V1.4 R4 AA-05：长程执行的持久检查点。
 *
 * 检查点保存一次续跑所需的全部状态：project/task/run 关联、输入与基线版本、
 * 已验收输出、已用与预占额度、外部请求 ID、未决动作、下一动作、策略/配置指纹、
 * 租约版本与到期时间。续跑前由 evaluateRunCheckpointResume 校验版本、权限、
 * 剩余额度、新增进展与外部回执，全部通过才返回合并后的累计用量。
 *
 * 注意：费用为 null 表示未知，绝不能按 0 处理。未知费用或未决外部请求在续跑
 * 校验里直接进入 waiting/blocking。这里只做本地账本层面的对账；真实供应商回执
 * 需要通过注入的回执查询接口另行接入与验证。
 */
import { createHash } from 'node:crypto'
import type {
  AgentCostStatus,
  AgentTurnUsage,
  AgentUsageCoverage,
  AgentUsageSource
} from '../../shared/contracts'
import { isAgentCostStatus, isAgentUsageCoverage, isAgentUsageSource, normalizeAgentTurnUsage } from '../../shared/usage-ledger'
import type { AdeStore } from './store'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'

export type RunCheckpointScope = 'manager_event' | 'worker_workspace'
export type RunCheckpointStatus = 'active' | 'waiting' | 'completed' | 'cancelled' | 'superseded'

export interface RunCheckpointUsage {
  /**
   * REL-07：当 usageSource=host_request 时，这个数只代表宿主发起的请求次数，
   * 不冒充底层模型调用次数；真实模型调用数未知时不得推断为 1。
   */
  modelCalls: number
  /** REL-07：null 表示内部工具动作未知（host_request 不冒充 0 次） */
  toolActions: number | null
  turnsUsed: number
  /** REL-07：null 表示内部工具调用未知（host_request 不冒充 0 次） */
  toolCallsUsed: number | null
  /** null 表示费用未知；禁止按 0 处理 */
  costUsd: number | null
  reservedCostUsd: number
  wallClockMs: number
  /** REL-07 账本口径增量字段；旧记录缺失按未知处理 */
  hostRequests?: number
  usageSource?: AgentUsageSource
  usageCoverage?: AgentUsageCoverage
  costStatus?: AgentCostStatus
  /** 本次宿主请求收到的引擎用量报告（usage_update 只落 contextOccupancy） */
  reportedUsage?: AgentTurnUsage | null
}

export interface RunCheckpointBudget {
  /** Manager：跨回合模型调用总数；null/undefined 表示不适用 */
  maxModelCalls?: number | null
  /** Manager：跨回合工具动作总数 */
  maxToolActions?: number | null
  /** Manager：跨回合墙钟总时长（毫秒） */
  maxWallClockMs?: number | null
  /** Manager：费用上限（USD）；0 表示不按费用限制（沿用 ManagerTurnBudget 语义） */
  maxCostUsd?: number
  /** Worker：跨回合轮次总数 */
  maxToolTurns?: number | null
  /** Worker：跨回合工具动作总数 */
  maxActionsPerRun?: number | null
}

export interface RunCheckpointRemaining {
  modelCalls: number | null
  toolActions: number | null
  wallClockMs: number | null
  costUsd: number | null
  toolTurns: number | null
  actionsPerRun: number | null
}

export type RunCheckpointExternalRequestStatus = 'unknown' | 'reserved' | 'settled' | 'released' | 'not_charged'

export interface RunCheckpointExternalRequest {
  requestId: string
  provider: string
  status: RunCheckpointExternalRequestStatus
  reservedUsd: number
  amountUsd: number | null
  receiptRef: string | null
}

export interface RunCheckpointPendingAction {
  id: string
  kind: 'action' | 'read'
  reason?: string
}

export interface RunCheckpoint {
  id: string
  projectId: string
  taskId: string | null
  runId: string | null
  scope: RunCheckpointScope
  scopeKey: string
  seq: number
  attemptKey: string
  status: RunCheckpointStatus
  inputVersion: string | null
  baselineVersion: string | null
  acceptedOutputs: unknown[]
  usage: RunCheckpointUsage
  budget: RunCheckpointBudget
  externalRequests: RunCheckpointExternalRequest[]
  pendingActions: RunCheckpointPendingAction[]
  nextAction: string | null
  progressEvidence: string[]
  policyFingerprint: string | null
  configFingerprint: string | null
  reason: string | null
  leaseOwner: string | null
  leaseVersion: number
  leaseExpiresAt: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export const EMPTY_RUN_CHECKPOINT_USAGE: RunCheckpointUsage = {
  modelCalls: 0,
  toolActions: 0,
  turnsUsed: 0,
  toolCallsUsed: 0,
  costUsd: 0,
  reservedCostUsd: 0,
  wallClockMs: 0
}

function finiteNonNegative(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

export function normalizeRunCheckpointUsage(
  partial: Partial<RunCheckpointUsage> | null | undefined
): RunCheckpointUsage {
  if (!partial || typeof partial !== 'object') return { ...EMPTY_RUN_CHECKPOINT_USAGE }
  const cost = partial.costUsd
  const usage: RunCheckpointUsage = {
    modelCalls: Math.floor(finiteNonNegative(partial.modelCalls)),
    // null 保留为未知（不按 0）；undefined 走旧记录默认 0
    toolActions: partial.toolActions === null ? null : Math.floor(finiteNonNegative(partial.toolActions)),
    turnsUsed: Math.floor(finiteNonNegative(partial.turnsUsed)),
    toolCallsUsed: partial.toolCallsUsed === null ? null : Math.floor(finiteNonNegative(partial.toolCallsUsed)),
    // null 保留为未知；只有数字才是已知费用（0 是明确的零）
    costUsd: cost === null ? null : finiteNonNegative(cost),
    reservedCostUsd: finiteNonNegative(partial.reservedCostUsd),
    wallClockMs: finiteNonNegative(partial.wallClockMs)
  }
  if (isAgentUsageSource(partial.usageSource)) usage.usageSource = partial.usageSource
  if (isAgentUsageCoverage(partial.usageCoverage)) usage.usageCoverage = partial.usageCoverage
  if (isAgentCostStatus(partial.costStatus)) usage.costStatus = partial.costStatus
  else if (cost === null) usage.costStatus = 'unknown'
  if (typeof partial.hostRequests === 'number') {
    usage.hostRequests = Math.floor(finiteNonNegative(partial.hostRequests))
  }
  if (partial.reportedUsage !== undefined) {
    usage.reportedUsage = partial.reportedUsage === null
      ? null
      : normalizeAgentTurnUsage(partial.reportedUsage as Record<string, unknown>)
  }
  return usage
}

export function normalizeRunCheckpointBudget(budget: RunCheckpointBudget | null | undefined): RunCheckpointBudget {
  const b = budget ?? {}
  const opt = (value: unknown): number | null => {
    if (value === null || value === undefined) return null
    return Number.isFinite(value) ? Math.max(0, Number(value)) : null
  }
  return {
    maxModelCalls: opt(b.maxModelCalls),
    maxToolActions: opt(b.maxToolActions),
    maxWallClockMs: opt(b.maxWallClockMs),
    maxCostUsd: finiteNonNegative(b.maxCostUsd),
    maxToolTurns: opt(b.maxToolTurns),
    maxActionsPerRun: opt(b.maxActionsPerRun)
  }
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToRunCheckpoint(row: SqlRow): RunCheckpoint {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    runId: row.run_id == null ? null : String(row.run_id),
    scope: String(row.scope) as RunCheckpointScope,
    scopeKey: String(row.scope_key),
    seq: Number(row.seq),
    attemptKey: String(row.attempt_key),
    status: String(row.status) as RunCheckpointStatus,
    inputVersion: row.input_version == null ? null : String(row.input_version),
    baselineVersion: row.baseline_version == null ? null : String(row.baseline_version),
    acceptedOutputs: parseJson<unknown[]>(row.accepted_outputs_json, []),
    usage: normalizeRunCheckpointUsage(parseJson<Partial<RunCheckpointUsage>>(row.usage_json, {})),
    budget: normalizeRunCheckpointBudget(parseJson<RunCheckpointBudget>(row.budget_json, {})),
    externalRequests: parseJson<RunCheckpointExternalRequest[]>(row.external_requests_json, []),
    pendingActions: parseJson<RunCheckpointPendingAction[]>(row.pending_actions_json, []),
    nextAction: row.next_action == null ? null : String(row.next_action),
    progressEvidence: parseJson<string[]>(row.progress_json, []),
    policyFingerprint: row.policy_fingerprint == null ? null : String(row.policy_fingerprint),
    configFingerprint: row.config_fingerprint == null ? null : String(row.config_fingerprint),
    reason: row.reason == null ? null : String(row.reason),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseVersion: Number(row.lease_version ?? 0),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at)
  }
}

export interface SaveRunCheckpointInput {
  projectId: string
  taskId?: string | null
  runId?: string | null
  scope: RunCheckpointScope
  scopeKey: string
  /** 幂等键：同一个 attempt（回合/运行）重复保存只更新该行，不会新增序号或重复计费 */
  attemptKey: string
  status?: RunCheckpointStatus
  inputVersion?: string | null
  baselineVersion?: string | null
  acceptedOutputs?: unknown[]
  usage: Partial<RunCheckpointUsage>
  budget: RunCheckpointBudget
  externalRequests?: RunCheckpointExternalRequest[]
  pendingActions?: RunCheckpointPendingAction[]
  nextAction?: string | null
  progressEvidence?: string[]
  policyFingerprint?: string | null
  configFingerprint?: string | null
  reason?: string | null
  /** 续跑领取租约后，新 attempt 的首个检查点带上的 lease 归属（仅 INSERT 生效）。 */
  lease?: { owner: string; version: number; expiresAt: string }
  /** 带租约尝试的写入围栏：更新必须仍匹配当前 lease_owner / lease_version。 */
  leaseFence?: { owner: string; version: number }
}

/** 旧 leaseVersion / 旧 owner 的迟到写入会被条件更新拒绝并抛此错误。 */
export class RunCheckpointLeaseFenceError extends Error {
  readonly code = 'LEASE_VERSION_CHANGED'
  constructor(message = '检查点租约已失效：旧 lease 不能再写入检查点') {
    super(message)
    this.name = 'RunCheckpointLeaseFenceError'
  }
}

/**
 * 写入或更新一个 attempt 的检查点。
 * - 同一 (scope, scopeKey, attemptKey) 重放只会更新同一行（不新增 seq，不重复累计）。
 * - 新 attempt 会拿到 seq + 1，并保留旧检查点作为历史证据。
 */
export function saveRunCheckpoint(
  store: AdeStore,
  input: SaveRunCheckpointInput
): { checkpoint: RunCheckpoint; created: boolean } {
  const now = nowIso()
  const usage = normalizeRunCheckpointUsage(input.usage)
  const budget = normalizeRunCheckpointBudget(input.budget)
  if (
    input.lease && input.leaseFence &&
    (input.lease.owner !== input.leaseFence.owner || input.lease.version !== input.leaseFence.version)
  ) {
    throw new RunCheckpointLeaseFenceError('检查点租约围栏与写入的 lease 不一致')
  }
  return withTransaction(store, () => {
    const existing = store.db
      .prepare('SELECT * FROM run_checkpoints WHERE scope = ? AND scope_key = ? AND attempt_key = ?')
      .get(input.scope, input.scopeKey, input.attemptKey) as SqlRow | undefined
    if (existing) {
      const id = String(existing.id)
      const fence = input.leaseFence
      const changes = Number(store.db
        .prepare(
          `UPDATE run_checkpoints
              SET status = ?, input_version = ?, baseline_version = ?, accepted_outputs_json = ?,
                  usage_json = ?, budget_json = ?, external_requests_json = ?, pending_actions_json = ?,
                  next_action = ?, progress_json = ?, policy_fingerprint = ?, config_fingerprint = ?,
                  reason = ?, updated_at = ?
            WHERE id = ?${fence ? ' AND lease_owner = ? AND lease_version = ?' : ''}`
        )
        .run(
          input.status ?? String(existing.status),
          input.inputVersion === undefined ? (existing.input_version == null ? null : String(existing.input_version)) : input.inputVersion,
          input.baselineVersion === undefined ? (existing.baseline_version == null ? null : String(existing.baseline_version)) : input.baselineVersion,
          JSON.stringify(input.acceptedOutputs ?? parseJson<unknown[]>(existing.accepted_outputs_json, [])),
          JSON.stringify(usage),
          JSON.stringify(budget),
          JSON.stringify(input.externalRequests ?? parseJson<unknown[]>(existing.external_requests_json, [])),
          JSON.stringify(input.pendingActions ?? parseJson<unknown[]>(existing.pending_actions_json, [])),
          input.nextAction === undefined ? (existing.next_action == null ? null : String(existing.next_action)) : input.nextAction,
          JSON.stringify(input.progressEvidence ?? parseJson<string[]>(existing.progress_json, [])),
          input.policyFingerprint === undefined
            ? (existing.policy_fingerprint == null ? null : String(existing.policy_fingerprint))
            : input.policyFingerprint,
          input.configFingerprint === undefined
            ? (existing.config_fingerprint == null ? null : String(existing.config_fingerprint))
            : input.configFingerprint,
          input.reason === undefined ? (existing.reason == null ? null : String(existing.reason)) : input.reason,
          now,
          id,
          ...(fence ? [fence.owner, fence.version] : [])
        )
        .changes
      )
      if (changes !== 1) {
        throw new RunCheckpointLeaseFenceError()
      }
      return { checkpoint: getRunCheckpoint(store, id)!, created: false }
    }

    const seqRow = store.db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_checkpoints WHERE scope = ? AND scope_key = ?'
      )
      .get(input.scope, input.scopeKey) as SqlRow
    const seq = Number(seqRow.max_seq ?? 0) + 1
    const id = newId('cp')
    store.db
      .prepare(
        `INSERT INTO run_checkpoints (
            id, project_id, task_id, run_id, scope, scope_key, seq, attempt_key, status,
            input_version, baseline_version, accepted_outputs_json, usage_json, budget_json,
            external_requests_json, pending_actions_json, next_action, progress_json,
            policy_fingerprint, config_fingerprint, reason, lease_owner, lease_version,
            lease_expires_at, created_at, updated_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, NULL)`
      )
      .run(
        id,
        input.projectId,
        input.taskId ?? null,
        input.runId ?? null,
        input.scope,
        input.scopeKey,
        seq,
        input.attemptKey,
        input.status ?? 'active',
        input.inputVersion ?? null,
        input.baselineVersion ?? null,
        JSON.stringify(input.acceptedOutputs ?? []),
        JSON.stringify(usage),
        JSON.stringify(budget),
        JSON.stringify(input.externalRequests ?? []),
        JSON.stringify(input.pendingActions ?? []),
        input.nextAction ?? null,
        JSON.stringify(input.progressEvidence ?? []),
        input.policyFingerprint ?? null,
        input.configFingerprint ?? null,
        input.reason ?? null,
        now,
        now
      )
    if (input.lease) {
      store.db
        .prepare('UPDATE run_checkpoints SET lease_owner = ?, lease_version = ?, lease_expires_at = ? WHERE id = ?')
        .run(input.lease.owner, input.lease.version, input.lease.expiresAt, id)
    }
    return { checkpoint: getRunCheckpoint(store, id)!, created: true }
  })
}

export function getRunCheckpoint(store: AdeStore, id: string): RunCheckpoint | null {
  const row = store.db.prepare('SELECT * FROM run_checkpoints WHERE id = ?').get(id) as SqlRow | undefined
  return row ? rowToRunCheckpoint(row) : null
}

export function getLatestRunCheckpoint(
  store: AdeStore,
  scope: RunCheckpointScope,
  scopeKey: string
): RunCheckpoint | null {
  const row = store.db
    .prepare('SELECT * FROM run_checkpoints WHERE scope = ? AND scope_key = ? ORDER BY seq DESC LIMIT 1')
    .get(scope, scopeKey) as SqlRow | undefined
  return row ? rowToRunCheckpoint(row) : null
}

export function listRunCheckpoints(
  store: AdeStore,
  filter: {
    projectId?: string
    taskId?: string
    scope?: RunCheckpointScope
    scopeKey?: string
    status?: RunCheckpointStatus
  } = {}
): RunCheckpoint[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (filter.projectId) {
    where.push('project_id = ?')
    params.push(filter.projectId)
  }
  if (filter.taskId) {
    where.push('task_id = ?')
    params.push(filter.taskId)
  }
  if (filter.scope) {
    where.push('scope = ?')
    params.push(filter.scope)
  }
  if (filter.scopeKey) {
    where.push('scope_key = ?')
    params.push(filter.scopeKey)
  }
  if (filter.status) {
    where.push('status = ?')
    params.push(filter.status)
  }
  const sql = `SELECT * FROM run_checkpoints${where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''}
    ORDER BY scope_key ASC, seq ASC`
  return (store.db.prepare(sql).all(...params) as SqlRow[]).map(rowToRunCheckpoint)
}

export interface RunCheckpointLease {
  checkpointId: string
  leaseOwner: string
  leaseVersion: number
  leaseExpiresAt: string
}

export type RunCheckpointLeaseClaim =
  | { ok: true; lease: RunCheckpointLease; checkpoint: RunCheckpoint }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_RESUMABLE' | 'LEASE_HELD' | 'LEASE_VERSION_CHANGED'; checkpoint: RunCheckpoint | null }

/**
 * 领取检查点租约：租约版本原子 +1。旧持有者拿旧 leaseVersion 回写会被条件更新拒绝。
 * 过期租约（lease_expires_at <= now）可被新处理者接管，并把版本再 +1。
 */
export function claimRunCheckpointLease(
  store: AdeStore,
  checkpointId: string,
  options: { owner: string; nowMs?: number; leaseMs: number; expectedLeaseVersion?: number }
): RunCheckpointLeaseClaim {
  const nowMs = options.nowMs ?? Date.now()
  const at = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + Math.max(1, options.leaseMs)).toISOString()
  return withTransaction(store, () => {
    const current = getRunCheckpoint(store, checkpointId)
    if (!current) return { ok: false, code: 'NOT_FOUND' as const, checkpoint: null }
    if (current.status !== 'active' && current.status !== 'waiting') {
      return { ok: false, code: 'NOT_RESUMABLE' as const, checkpoint: current }
    }
    if (options.expectedLeaseVersion !== undefined && current.leaseVersion !== options.expectedLeaseVersion) {
      return { ok: false, code: 'LEASE_VERSION_CHANGED' as const, checkpoint: current }
    }
    if (current.leaseOwner !== null && current.leaseExpiresAt !== null) {
      const expiresMs = Date.parse(current.leaseExpiresAt)
      if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
        return { ok: false, code: 'LEASE_HELD' as const, checkpoint: current }
      }
    }
    const changes = Number(
      store.db
        .prepare(
          `UPDATE run_checkpoints
              SET lease_owner = ?, lease_version = lease_version + 1, lease_expires_at = ?, updated_at = ?
            WHERE id = ? AND lease_version = ? AND status IN ('active', 'waiting')`
        )
        .run(options.owner, expiresAt, at, checkpointId, current.leaseVersion).changes
    )
    if (changes !== 1) return { ok: false, code: 'LEASE_VERSION_CHANGED' as const, checkpoint: current }
    const updated = getRunCheckpoint(store, checkpointId)!
    return {
      ok: true as const,
      checkpoint: updated,
      lease: {
        checkpointId,
        leaseOwner: options.owner,
        leaseVersion: updated.leaseVersion,
        leaseExpiresAt: expiresAt
      }
    }
  })
}

/** 只续自己持有的租约（leaseVersion 相同）；返回是否续期成功。 */
export function renewRunCheckpointLease(
  store: AdeStore,
  lease: Pick<RunCheckpointLease, 'checkpointId' | 'leaseVersion'>,
  options: { nowMs?: number; leaseMs: number }
): boolean {
  const nowMs = options.nowMs ?? Date.now()
  const expiresAt = new Date(nowMs + Math.max(1, options.leaseMs)).toISOString()
  const changes = store.db
    .prepare(
      `UPDATE run_checkpoints SET lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND lease_version = ? AND lease_owner IS NOT NULL
          AND status IN ('active', 'waiting')`
    )
    .run(expiresAt, new Date(nowMs).toISOString(), lease.checkpointId, lease.leaseVersion).changes
  return Number(changes) === 1
}

/** 释放自己持有的租约；不改变 leaseVersion（旧版本仍不能回写）。 */
export function releaseRunCheckpointLease(
  store: AdeStore,
  lease: Pick<RunCheckpointLease, 'checkpointId' | 'leaseVersion'>
): boolean {
  const changes = store.db
    .prepare(
      `UPDATE run_checkpoints SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND lease_version = ?`
    )
    .run(nowIso(), lease.checkpointId, lease.leaseVersion).changes
  return Number(changes) === 1
}

export type RunCheckpointTerminalStatus = 'completed' | 'cancelled' | 'waiting' | 'superseded'

/**
 * 带租约围栏的终态提交：leaseVersion 对不上（租约已过期并被接管）时不生效。
 */
export function finishRunCheckpoint(
  store: AdeStore,
  lease: Pick<RunCheckpointLease, 'checkpointId' | 'leaseVersion'>,
  status: RunCheckpointTerminalStatus,
  options: { reason?: string | null; nowMs?: number } = {}
): RunCheckpoint | null {
  const now = options.nowMs !== undefined ? new Date(options.nowMs).toISOString() : nowIso()
  const changes = Number(
    store.db
      .prepare(
        `UPDATE run_checkpoints
            SET status = ?, reason = COALESCE(?, reason), finished_at = CASE WHEN ? IN ('completed', 'cancelled') THEN ? ELSE finished_at END,
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND lease_version = ?`
      )
      .run(status, options.reason ?? null, status, now, now, lease.checkpointId, lease.leaseVersion).changes
  )
  if (changes !== 1) return null
  return getRunCheckpoint(store, lease.checkpointId)
}

export function updateRunCheckpointStatus(
  store: AdeStore,
  checkpointId: string,
  status: RunCheckpointStatus,
  options: { reason?: string | null; nowMs?: number } = {}
): RunCheckpoint | null {
  const now = options.nowMs !== undefined ? new Date(options.nowMs).toISOString() : nowIso()
  const changes = Number(
    store.db
      .prepare(
        `UPDATE run_checkpoints
            SET status = ?, reason = COALESCE(?, reason),
                finished_at = CASE WHEN ? IN ('completed', 'cancelled') THEN COALESCE(finished_at, ?) ELSE finished_at END,
                updated_at = ?
          WHERE id = ?`
      )
      .run(status, options.reason ?? null, status, now, now, checkpointId).changes
  )
  return changes === 1 ? getRunCheckpoint(store, checkpointId) : null
}

// ==================== 续跑校验 ====================

export type RunCheckpointResumeBlockCode =
  | 'NOT_RESUMABLE'
  | 'LEASE_HELD'
  | 'LEASE_VERSION_CHANGED'
  | 'INPUT_VERSION_CHANGED'
  | 'BASELINE_VERSION_CHANGED'
  | 'POLICY_CHANGED'
  | 'CONFIG_CHANGED'
  | 'EXTERNAL_RECEIPT_MISSING'
  | 'EXTERNAL_RESULT_UNKNOWN'
  | 'EXTERNAL_RECEIPT_MISMATCH'
  | 'COST_UNKNOWN'
  | 'QUOTA_EXHAUSTED'
  | 'NO_NEW_PROGRESS'

export interface RunCheckpointExternalReceipt {
  requestId: string
  /**
   * settled = 已确认金额；released / not_charged = 确认未扣费；
   * unknown = 仍未知；missing = 查不到回执；mismatch = 回执与本地请求对不上。
   */
  status: 'settled' | 'released' | 'not_charged' | 'unknown' | 'missing' | 'mismatch'
  amountUsd?: number | null
  reservedUsd?: number
  receiptRef?: string | null
  note?: string
}

export interface EvaluateRunCheckpointResumeInput {
  nowMs: number
  /** 当前输入版本；省略时不校验该维度 */
  inputVersion?: string | null
  baselineVersion?: string | null
  policyFingerprint?: string | null
  configFingerprint?: string | null
  /** 原授权总额度；省略时沿用检查点里保存的 budget */
  budget?: RunCheckpointBudget
  /** 自检查点以来新增的进展凭证（如新回执、新验收输出、CEO 补录） */
  newProgress?: string[]
  /** 外部请求回执查询结果（可来自注入的供应商接口） */
  externalReceipts?: RunCheckpointExternalReceipt[]
  /** 对账后可确认的费用总额（替换 null 的未知费用） */
  reconciledCostUsd?: number
}

export type RunCheckpointResumeDecision =
  | {
      allowed: true
      usage: RunCheckpointUsage
      budget: RunCheckpointBudget
      remaining: RunCheckpointRemaining
      externalRequests: RunCheckpointExternalRequest[]
      progressEvidence: string[]
    }
  | {
      allowed: false
      code: RunCheckpointResumeBlockCode
      reason: string
    }

export function computeRunCheckpointRemaining(
  budget: RunCheckpointBudget,
  usage: RunCheckpointUsage
): RunCheckpointRemaining {
  const b = normalizeRunCheckpointBudget(budget)
  const u = normalizeRunCheckpointUsage(usage)
  // 未知用量（null）不冒充 0：无法证明剩余额度时返回 null（不据此判额度耗尽）。
  const left = (max: number | null | undefined, used: number | null): number | null =>
    max === null || max === undefined || used === null ? null : Math.max(0, max - used)
  return {
    modelCalls: left(b.maxModelCalls, u.modelCalls),
    toolActions: left(b.maxToolActions, u.toolActions),
    wallClockMs: left(b.maxWallClockMs, u.wallClockMs),
    costUsd:
      b.maxCostUsd && b.maxCostUsd > 0
        ? Math.max(0, b.maxCostUsd - (u.costUsd ?? 0) - u.reservedCostUsd)
        : null,
    toolTurns: left(b.maxToolTurns, u.turnsUsed),
    actionsPerRun: left(b.maxActionsPerRun, u.toolCallsUsed)
  }
}

function reconcileExternalRequests(
  checkpoint: RunCheckpoint,
  receipts: readonly RunCheckpointExternalReceipt[],
  usageIn: RunCheckpointUsage
): { ok: true; usage: RunCheckpointUsage; externalRequests: RunCheckpointExternalRequest[] } | { ok: false; code: RunCheckpointResumeBlockCode; reason: string } {
  const usage: RunCheckpointUsage = { ...usageIn }
  const requests = checkpoint.externalRequests.map((request) => ({ ...request }))
  const findReceipt = (requestId: string): RunCheckpointExternalReceipt | undefined =>
    receipts.find((receipt) => receipt.requestId === requestId)

  for (const request of requests) {
    if (request.status !== 'unknown' && request.status !== 'reserved') continue
    const receipt = findReceipt(request.requestId)
    if (!receipt) {
      return {
        ok: false,
        code: 'EXTERNAL_RECEIPT_MISSING',
        reason: `外部请求 ${request.requestId} 已发出但查不到回执，保持等待人工，不能再次发出`
      }
    }
    if (receipt.status === 'missing') {
      return {
        ok: false,
        code: 'EXTERNAL_RECEIPT_MISSING',
        reason: `外部请求 ${request.requestId} 查不到回执，保持等待人工`
      }
    }
    if (receipt.status === 'mismatch') {
      return {
        ok: false,
        code: 'EXTERNAL_RECEIPT_MISMATCH',
        reason: `外部请求 ${request.requestId} 的回执与本地请求对不上${receipt.note ? '：' + receipt.note : ''}`
      }
    }
    if (receipt.status === 'unknown') {
      return {
        ok: false,
        code: 'EXTERNAL_RESULT_UNKNOWN',
        reason: `外部请求 ${request.requestId} 的结果仍未知，先查回执，不得重复调用`
      }
    }
    if (receipt.status === 'settled') {
      const amount = receipt.amountUsd
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        return {
          ok: false,
          code: 'EXTERNAL_RESULT_UNKNOWN',
          reason: `外部请求 ${request.requestId} 的回执没有可核对的金额`
        }
      }
      if (request.amountUsd !== null && Math.abs(request.amountUsd - amount) > 1e-9) {
        return {
          ok: false,
          code: 'EXTERNAL_RECEIPT_MISMATCH',
          reason: `外部请求 ${request.requestId} 的回执金额 ${amount} 与本地记录 ${request.amountUsd} 不一致`
        }
      }
      request.status = 'settled'
      request.amountUsd = amount
      request.receiptRef = receipt.receiptRef ?? request.receiptRef
      usage.reservedCostUsd = Math.max(0, usage.reservedCostUsd - request.reservedUsd)
      if (usage.costUsd !== null) usage.costUsd += amount
      continue
    }
    // released / not_charged：确认没有扣费，释放原预占
    request.status = receipt.status
    request.amountUsd = 0
    request.receiptRef = receipt.receiptRef ?? request.receiptRef
    usage.reservedCostUsd = Math.max(0, usage.reservedCostUsd - request.reservedUsd)
  }
  return { ok: true, usage, externalRequests: requests }
}

/**
 * 续跑前的唯一判定入口。依次检查：
 * 状态 → 租约 → 版本 → 权限（策略）→ 配置 → 外部回执 → 费用未知 → 剩余额度 → 新增进展。
 * 任一失败都返回 { allowed:false, code, reason }，调用方必须让运行停在 waiting，
 * 不能把未知当 0，也不能把对不上的回执当成功。
 */
export function evaluateRunCheckpointResume(
  checkpoint: RunCheckpoint,
  input: EvaluateRunCheckpointResumeInput
): RunCheckpointResumeDecision {
  if (checkpoint.status !== 'active' && checkpoint.status !== 'waiting') {
    return { allowed: false, code: 'NOT_RESUMABLE', reason: `检查点状态为 ${checkpoint.status}，不可续跑` }
  }
  if (checkpoint.leaseOwner !== null && checkpoint.leaseExpiresAt !== null) {
    const expires = Date.parse(checkpoint.leaseExpiresAt)
    if (Number.isFinite(expires) && expires > input.nowMs) {
      return {
        allowed: false,
        code: 'LEASE_HELD',
        reason: `检查点租约仍由 ${checkpoint.leaseOwner} 持有（到期 ${checkpoint.leaseExpiresAt}）`
      }
    }
  }
  if (input.inputVersion != null && checkpoint.inputVersion !== null && input.inputVersion !== checkpoint.inputVersion) {
    return {
      allowed: false,
      code: 'INPUT_VERSION_CHANGED',
      reason: '输入版本已变：旧检查点的输入已不是当前输入，拒绝续跑'
    }
  }
  if (input.baselineVersion != null && checkpoint.baselineVersion !== null && input.baselineVersion !== checkpoint.baselineVersion) {
    return {
      allowed: false,
      code: 'BASELINE_VERSION_CHANGED',
      reason: '基线版本已变：旧检查点的基线成果已不是当前基线，拒绝续跑'
    }
  }
  if (input.policyFingerprint != null && checkpoint.policyFingerprint !== null && input.policyFingerprint !== checkpoint.policyFingerprint) {
    return { allowed: false, code: 'POLICY_CHANGED', reason: '权限/策略已变，旧检查点不能继续自动执行' }
  }
  if (input.configFingerprint != null && checkpoint.configFingerprint !== null && input.configFingerprint !== checkpoint.configFingerprint) {
    return { allowed: false, code: 'CONFIG_CHANGED', reason: '运行配置（Runtime/模型等）已变，旧检查点不能沿用' }
  }

  const reconciled = reconcileExternalRequests(checkpoint, input.externalReceipts ?? [], checkpoint.usage)
  if (!reconciled.ok) {
    return { allowed: false, code: reconciled.code, reason: reconciled.reason }
  }
  const usage = { ...reconciled.usage }

  if (input.reconciledCostUsd !== undefined) {
    if (typeof input.reconciledCostUsd !== 'number' || !Number.isFinite(input.reconciledCostUsd) || input.reconciledCostUsd < 0) {
      return { allowed: false, code: 'COST_UNKNOWN', reason: '对账费用值无效，保持未知' }
    }
    usage.costUsd = input.reconciledCostUsd
    // 对账后确认的费用是已知的：不能让旧的 costStatus=unknown 在续跑里继续冒充未知。
    usage.costStatus = 'known'
  }
  if (usage.costUsd === null || usage.costStatus === 'unknown') {
    return {
      allowed: false,
      code: 'COST_UNKNOWN',
      reason: '费用未知：禁止按 0 续跑，须先取得供应商回执或人工对账'
    }
  }

  const budget = normalizeRunCheckpointBudget(input.budget ?? checkpoint.budget)
  const remaining = computeRunCheckpointRemaining(budget, usage)
  const exhausted: string[] = []
  if (remaining.modelCalls !== null && remaining.modelCalls <= 0) exhausted.push('模型调用次数')
  if (remaining.toolActions !== null && remaining.toolActions <= 0) exhausted.push('工具动作次数')
  if (remaining.wallClockMs !== null && remaining.wallClockMs <= 0) exhausted.push('总时长')
  if (remaining.costUsd !== null && remaining.costUsd <= 0) exhausted.push('费用额度')
  if (remaining.toolTurns !== null && remaining.toolTurns <= 0) exhausted.push('工具轮次')
  if (remaining.actionsPerRun !== null && remaining.actionsPerRun <= 0) exhausted.push('工具动作总额')
  if (exhausted.length > 0) {
    return {
      allowed: false,
      code: 'QUOTA_EXHAUSTED',
      reason: `原授权剩余额度不足：${exhausted.join('、')}已用尽`
    }
  }

  const progress = [...checkpoint.progressEvidence, ...(input.newProgress ?? [])]
  if (progress.length === 0) {
    return {
      allowed: false,
      code: 'NO_NEW_PROGRESS',
      reason: '自上一检查点以来没有新增进展（无新凭证/输出），不自动续跑'
    }
  }

  return {
    allowed: true,
    usage,
    budget,
    remaining,
    externalRequests: reconciled.externalRequests,
    progressEvidence: progress
  }
}

/** 稳定 JSON + SHA-256，供策略/配置/输入指纹共用。 */
export function checkpointContentHash(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical)
    if (input !== null && typeof input === 'object') {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        const item = (input as Record<string, unknown>)[key]
        if (item !== undefined) out[key] = canonical(item)
      }
      return out
    }
    return input
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
