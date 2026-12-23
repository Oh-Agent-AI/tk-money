/**
 * TK-Money V1.4 R4 AA-08 — 多 Worker 独立任务并行与跨任务产物/消息交接的持久层。
 *
 * 设计边界：
 * - 这是 store 级能力：数据落在同一 SQLite，所有写入通过事务和数据库约束判定；
 *   没有接入现有 generic-agent / workspace-agent / task-executor 执行循环。
 * - 不改变既有 workspace-task-authorization / guardrails。Worker scope 只冻结
 *   任务现有输入并给出独立目录/预算/租约；跨项目引用一律拒绝。
 * - 同名文件只有在各自 scope 的隔离目录内才允许同时存在：file_write 租约的
 *   resourceKey 是 scope 目录内的绝对路径，因此不同目录的同名文件互不冲突。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Asset } from '../../shared/contracts'
import {
  evaluateWorkerArtifactReadReference,
  evaluateWorkerArtifactShareState,
  evaluateWorkerBudgetCharge,
  WORKER_BUDGET_LIMIT_KEYS,
  WORKER_COLLABORATION_ERROR_CODES as E,
  WorkerCollaborationError,
  type WorkerArtifactRead,
  type WorkerArtifactReadStatus,
  type WorkerArtifactReadView,
  type WorkerArtifactShare,
  type WorkerArtifactShareRecord,
  type WorkerArtifactShareState,
  type WorkerBudgetKey,
  type WorkerCollaborationOverview,
  type WorkerInputManifest,
  type WorkerInputVersionCheck,
  type WorkerLeaseConflict,
  type WorkerLeaseStatus,
  type WorkerMessage,
  type WorkerMessageArtifactRef,
  type WorkerMessageKind,
  type WorkerMessageStatus,
  type WorkerResourceKind,
  type WorkerResourceLease,
  type WorkerScope,
  type WorkerScopeBudget,
  type WorkerScopeBudgetInput,
  type WorkerScopeStatus,
  type WorkerScopeUsage,
  type WorkerScopeUsageMeta
} from '../../shared/worker-collaboration-contracts'
import {
  isAgentCostStatus,
  isAgentUsageCoverage,
  isAgentUsageSource,
  worstAgentUsageCoverage
} from '../../shared/usage-ledger'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { getWorkOrder, getWorkOrderTaskLink } from './work-orders'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export const DEFAULT_WORKER_LEASE_TTL_MS = 5 * 60 * 1000

const USAGE_KEYS: readonly WorkerBudgetKey[] = ['costUsd', 'modelCalls', 'toolActions', 'wallClockMs']
const RESOURCE_KINDS: readonly WorkerResourceKind[] = ['account', 'file_write', 'browser_page', 'publish_target']
const MESSAGE_KINDS: readonly WorkerMessageKind[] = ['request', 'response', 'notice']

// ==================== 通用工具 ====================

function fail(
  code: (typeof E)[keyof typeof E],
  message: string,
  details?: Record<string, unknown>
): never {
  throw new WorkerCollaborationError(code, message, details ? { details } : {})
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function str(row: SqlRow, key: string): string {
  return String(row[key] ?? '')
}

function nullableStr(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value == null ? null : String(value)
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 稳定 JSON：对象键排序，数组保持原顺序，用于指纹与输入版本哈希。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']'
  const record = value as Record<string, unknown>
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stableStringify(record[key]))
      .join(',') +
    '}'
  )
}

function normalizeIso(value: string | undefined, label: string): string {
  const raw = value ?? nowIso()
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) fail(E.INVALID_INPUT, label + ' 不是可解析的时间: ' + String(value))
  return new Date(ms).toISOString()
}

function cleanText(value: unknown, label: string, options: { max?: number } = {}): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(E.INVALID_INPUT, label + ' 不能为空')
  }
  const trimmed = value.trim()
  if ((options.max ?? 4096) < trimmed.length) {
    fail(E.INVALID_INPUT, label + ' 过长')
  }
  return trimmed
}

function isUniqueError(error: unknown): boolean {
  return /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))
}

// ==================== 路径边界 ====================

function comparablePath(pathValue: string): string {
  const absolute = resolve(pathValue)
  let real = absolute
  try {
    real = realpathSync.native(absolute)
  } catch {
    // 路径不存在时退回 resolve 的结果；调用方还会检查最近的已存在祖先。
  }
  return process.platform === 'win32' ? real.toLowerCase() : real
}

function pathWithin(root: string, candidate: string): boolean {
  const rel = relative(comparablePath(root), comparablePath(candidate))
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith('..' + sep)) return false
  return true
}

export function workerWorkspacePathsOverlap(left: string, right: string): boolean {
  const a = comparablePath(left)
  const b = comparablePath(right)
  return pathWithin(a, b) || pathWithin(b, a)
}

/**
 * 将 scope workspace 内的相对路径解析成绝对路径；越界、绝对路径、NUL、符号链接
 * 逃逸都拒绝。写文件和记录 file_write 租约共用这一判定。
 */
export function resolveWorkerWorkspacePath(scope: Pick<WorkerScope, 'workspaceDir'>, relativePath: string): string {
  if (typeof relativePath !== 'string') fail(E.INVALID_INPUT, '路径必须是字符串')
  const trimmed = relativePath.trim()
  if (!trimmed || trimmed.includes('\0')) fail(E.INVALID_INPUT, '路径为空或含 NUL')
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\')) {
    fail(E.WORKSPACE_ESCAPE, '不允许绝对路径: ' + trimmed)
  }
  const root = realpathSync.native(scope.workspaceDir)
  const candidate = resolve(root, trimmed)
  if (comparablePath(candidate) === comparablePath(root) || !pathWithin(root, candidate)) {
    fail(E.WORKSPACE_ESCAPE, '路径越出 worker workspace: ' + trimmed)
  }
  // 最近的已存在祖先也必须仍在 workspace 内（防止符号链接目录逃逸）。
  let probe = dirname(candidate)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync.native(probe)
    if (!pathWithin(root, realProbe)) fail(E.WORKSPACE_ESCAPE, '路径祖先越出 worker workspace: ' + trimmed)
  }
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate)
    if (stat.isSymbolicLink()) fail(E.WORKSPACE_ESCAPE, '不允许通过符号链接访问 workspace 外部: ' + trimmed)
    const realCandidate = realpathSync.native(candidate)
    if (!pathWithin(root, realCandidate)) fail(E.WORKSPACE_ESCAPE, '路径真实地址越出 worker workspace: ' + trimmed)
  }
  return candidate
}

// ==================== 预算 / 输入清单的 JSON 形状 ====================

function emptyUsage(): WorkerScopeUsage {
  return { costUsd: 0, modelCalls: 0, toolActions: 0, wallClockMs: 0 }
}

function budgetFromStored(raw: unknown): WorkerScopeBudget {
  const parsed = parseJson<Record<string, unknown>>(raw, {})
  const num = (key: keyof WorkerScopeBudget): number | null => {
    const value = parsed[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  return {
    maxCostUsd: num('maxCostUsd'),
    maxModelCalls: num('maxModelCalls'),
    maxToolActions: num('maxToolActions'),
    maxWallClockMs: num('maxWallClockMs')
  }
}

function normalizeBudgetInput(input: WorkerScopeBudgetInput | undefined): WorkerScopeBudget {
  const out: WorkerScopeBudget = {
    maxCostUsd: null,
    maxModelCalls: null,
    maxToolActions: null,
    maxWallClockMs: null
  }
  if (input === undefined || input === null) return out
  if (typeof input !== 'object' || Array.isArray(input)) fail(E.INVALID_INPUT, 'budget 必须是对象')
  for (const key of USAGE_KEYS) {
    const limitKey = WORKER_BUDGET_LIMIT_KEYS[key]
    const value = input[limitKey]
    if (value === undefined || value === null) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      fail(E.INVALID_INPUT, limitKey + ' 必须是非负有限数')
    }
    if (key !== 'costUsd' && !Number.isInteger(value)) {
      fail(E.INVALID_INPUT, limitKey + ' 必须是整数')
    }
    out[limitKey] = value
  }
  return out
}

function usageFromStored(raw: unknown): WorkerScopeUsage {
  const parsed = parseJson<Record<string, unknown>>(raw, {})
  const out = emptyUsage()
  for (const key of USAGE_KEYS) {
    const value = parsed[key]
    out[key] = typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  if (isAgentUsageSource(parsed.usageSource)) out.usageSource = parsed.usageSource
  if (isAgentUsageCoverage(parsed.usageCoverage)) out.usageCoverage = parsed.usageCoverage
  if (isAgentCostStatus(parsed.costStatus)) out.costStatus = parsed.costStatus
  if (typeof parsed.hostRequests === 'number' && Number.isFinite(parsed.hostRequests) && parsed.hostRequests >= 0) {
    out.hostRequests = Math.floor(parsed.hostRequests)
  }
  if (typeof parsed.toolActionsKnown === 'boolean') out.toolActionsKnown = parsed.toolActionsKnown
  if (typeof parsed.modelCallsAreHostRequests === 'boolean') {
    out.modelCallsAreHostRequests = parsed.modelCallsAreHostRequests
  }
  return out
}

/** REL-07：只接受已知形状的账本口径元数据；非法值丢弃而不是猜。 */
function normalizeUsageMeta(input: WorkerScopeUsageMeta | undefined): WorkerScopeUsageMeta {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out: WorkerScopeUsageMeta = {}
  if (isAgentUsageSource(input.usageSource)) out.usageSource = input.usageSource
  if (isAgentUsageCoverage(input.usageCoverage)) out.usageCoverage = input.usageCoverage
  if (isAgentCostStatus(input.costStatus)) out.costStatus = input.costStatus
  if (typeof input.hostRequests === 'number' && Number.isFinite(input.hostRequests) && input.hostRequests >= 0) {
    out.hostRequests = Math.floor(input.hostRequests)
  }
  if (typeof input.toolActionsKnown === 'boolean') out.toolActionsKnown = input.toolActionsKnown
  if (typeof input.modelCallsAreHostRequests === 'boolean') {
    out.modelCallsAreHostRequests = input.modelCallsAreHostRequests
  }
  return out
}

function applyUsageMeta(usage: WorkerScopeUsage, meta: WorkerScopeUsageMeta): WorkerScopeUsage {
  if (Object.keys(meta).length === 0) return usage
  const next: WorkerScopeUsage = { ...usage }
  if (meta.usageSource !== undefined) next.usageSource = meta.usageSource
  const coverage = worstAgentUsageCoverage(usage.usageCoverage, meta.usageCoverage)
  if (coverage !== undefined) next.usageCoverage = coverage
  if (meta.costStatus === 'unknown') next.costStatus = 'unknown'
  else if (meta.costStatus !== undefined) {
    next.costStatus = usage.costStatus === 'unknown' ? 'unknown' : meta.costStatus
  }
  if (meta.hostRequests !== undefined) {
    next.hostRequests = (usage.hostRequests ?? 0) + meta.hostRequests
  }
  if (meta.toolActionsKnown === false || usage.toolActionsKnown === false) {
    next.toolActionsKnown = false
  } else if (meta.toolActionsKnown === true) {
    next.toolActionsKnown = true
  }
  if (meta.modelCallsAreHostRequests !== undefined) {
    next.modelCallsAreHostRequests = meta.modelCallsAreHostRequests
  }
  return next
}

function normalizeCharge(charge: Partial<WorkerScopeUsage>): WorkerScopeUsage {
  if (charge === null || typeof charge !== 'object' || Array.isArray(charge)) {
    fail(E.INVALID_INPUT, 'charge 必须是对象')
  }
  const out = emptyUsage()
  for (const key of USAGE_KEYS) {
    const value = charge[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      fail(E.INVALID_INPUT, 'charge.' + key + ' 必须是非负有限数')
    }
    if (key !== 'costUsd' && !Number.isInteger(value)) {
      fail(E.INVALID_INPUT, 'charge.' + key + ' 必须是整数')
    }
    out[key] = value
  }
  return out
}

function manifestFromStored(raw: unknown): WorkerInputManifest {
  const parsed = parseJson<Partial<WorkerInputManifest>>(raw, {})
  const taskInputRefs = Array.isArray(parsed.taskInputRefs)
    ? parsed.taskInputRefs.filter((item): item is string => typeof item === 'string')
    : []
  const artifacts = Array.isArray(parsed.artifacts)
    ? parsed.artifacts
        .filter((item) => Boolean(item) && typeof item === 'object' && typeof item.artifactId === 'string')
        .map((item) => ({
          artifactId: String(item.artifactId),
          versionNo: typeof item.versionNo === 'number' ? item.versionNo : null,
          sha256: typeof item.sha256 === 'string' ? item.sha256 : null
        }))
    : []
  return { taskInputRefs, artifacts }
}

// ==================== Worker scope ====================

function scopeFromRow(row: SqlRow): WorkerScope {
  const status = str(row, 'status') as WorkerScopeStatus
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    taskId: str(row, 'task_id'),
    runId: nullableStr(row, 'run_id'),
    workerId: str(row, 'worker_id'),
    workspaceDir: str(row, 'workspace_dir'),
    inputVersion: str(row, 'input_version'),
    inputHash: str(row, 'input_hash'),
    inputManifest: manifestFromStored(row.input_manifest_json),
    baselineVersion: Number(row.baseline_version),
    budget: budgetFromStored(row.budget_json),
    usage: usageFromStored(row.usage_json),
    status,
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
    closedAt: nullableStr(row, 'closed_at')
  }
}

export interface CreateWorkerScopeInput {
  orderId: string
  taskId: string
  workerId: string
  workspaceDir: string
  runId?: string | null
  inputVersion?: string | null
  budget?: WorkerScopeBudgetInput
  now?: string
}

function buildWorkerInputSnapshot(
  store: AdeStore,
  order: NonNullable<ReturnType<typeof getWorkOrder>>,
  task: NonNullable<ReturnType<AdeStore['getTask']>>
): { manifest: WorkerInputManifest; hash: string } {
  const ids = [
    ...(task.execution?.inputArtifactIds ?? []),
    ...(task.execution?.artifactBindings ?? [])
      .map((binding) => binding.approvedArtifactId)
      .filter((artifactId): artifactId is string => Boolean(artifactId))
  ]
  const seen = new Set<string>()
  const artifacts: WorkerInputManifest['artifacts'] = []
  for (const artifactId of ids) {
    if (seen.has(artifactId)) continue
    seen.add(artifactId)
    const asset = store.getAsset(artifactId)
    if (asset && asset.projectId !== order.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '任务声明的输入产物属于另一个项目: ' + artifactId, {
        artifactId,
        projectId: asset.projectId
      })
    }
    artifacts.push({
      artifactId,
      versionNo: asset ? asset.versionNo : null,
      sha256: asset ? asset.sha256 : null
    })
  }
  const manifest: WorkerInputManifest = {
    taskInputRefs: [...(task.inputRefs ?? [])],
    artifacts
  }
  const payload = {
    schema: 'worker-scope-input-v1',
    orderId: order.id,
    baselineVersion: order.baselineVersion,
    taskId: task.id,
    taskInputRefs: manifest.taskInputRefs,
    artifacts: manifest.artifacts
  }
  return { manifest, hash: sha256Hex(stableStringify(payload)) }
}

export function createWorkerScope(store: AdeStore, input: CreateWorkerScopeInput): WorkerScope {
  if (!input || typeof input !== 'object') fail(E.INVALID_INPUT, 'createWorkerScope 需要输入')
  const workerId = cleanText(input.workerId, 'workerId', { max: 256 })
  const rawWorkspace = typeof input.workspaceDir === 'string' ? input.workspaceDir.trim() : ''
  if (!rawWorkspace || !isAbsolute(rawWorkspace)) {
    fail(E.INVALID_INPUT, 'workspaceDir 必须是宿主的绝对目录')
  }
  const provisionalWorkspace = resolve(rawWorkspace)
  for (const existing of listWorkerScopes(store)) {
    if (workerWorkspacePathsOverlap(existing.workspaceDir, provisionalWorkspace)) {
      fail(E.WORKSPACE_CONFLICT, 'workspace 目录与已有 Worker scope 重叠: ' + existing.id, {
        conflictingScopeId: existing.id,
        conflictingWorkspaceDir: existing.workspaceDir
      })
    }
  }
  let canonicalWorkspace: string
  try {
    mkdirSync(provisionalWorkspace, { recursive: true })
    canonicalWorkspace = realpathSync.native(resolve(rawWorkspace))
    if (!statSync(canonicalWorkspace).isDirectory()) {
      fail(E.INVALID_INPUT, 'workspaceDir 必须是目录')
    }
  } catch (error) {
    if (error instanceof WorkerCollaborationError) throw error
    fail(E.INVALID_INPUT, '无法创建 worker workspace: ' + (error instanceof Error ? error.message : String(error)))
  }
  const now = normalizeIso(input.now, 'now')

  return withTransaction(store, () => {
    const order = getWorkOrder(store, input.orderId)
    if (!order) fail(E.INVALID_INPUT, '工单不存在: ' + input.orderId)
    const task = store.getTask(input.taskId)
    if (!task) fail(E.INVALID_INPUT, '任务不存在: ' + input.taskId)
    if (task.projectId !== order.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '任务与工单不属于同一个项目', {
        taskProjectId: task.projectId,
        orderProjectId: order.projectId
      })
    }
    const link = getWorkOrderTaskLink(store, task.id)
    if (!link || link.orderId !== order.id) {
      fail(E.TASK_NOT_LINKED, '任务尚未关联到该工单')
    }
    if (order.baselineVersion < 1 || link.baselineVersion !== order.baselineVersion) {
      fail(E.BASELINE_VERSION_CONFLICT, '任务关联的工单基线版本不是当前版本', {
        orderBaselineVersion: order.baselineVersion,
        linkBaselineVersion: link.baselineVersion
      })
    }
    if (order.state !== 'active') {
      fail(E.INVALID_INPUT, '只有 active 工单可以启动新的 Worker scope，当前状态: ' + order.state)
    }
    if (input.runId != null) {
      const run = store.getAgentRun(input.runId)
      if (!run || run.taskId !== task.id || run.projectId !== order.projectId) {
        fail(E.INVALID_INPUT, 'runId 不属于该任务或项目: ' + input.runId)
      }
    }
    for (const existing of listWorkerScopes(store)) {
      if (workerWorkspacePathsOverlap(existing.workspaceDir, canonicalWorkspace)) {
        fail(E.WORKSPACE_CONFLICT, 'workspace 目录与已有 Worker scope 重叠: ' + existing.id, {
          conflictingScopeId: existing.id,
          conflictingWorkspaceDir: existing.workspaceDir
        })
      }
    }
    const snapshot = buildWorkerInputSnapshot(store, order, task)
    const suppliedVersion = typeof input.inputVersion === 'string' ? input.inputVersion.trim() : ''
    const inputVersion = suppliedVersion || 'in_' + snapshot.hash.slice(0, 24)
    const budget = normalizeBudgetInput(input.budget)
    const id = newId('wscope')
    try {
      store.db
        .prepare(
          `INSERT INTO collab_worker_scopes (
            id, project_id, order_id, task_id, run_id, worker_id, workspace_dir,
            input_version, input_hash, input_manifest_json, baseline_version,
            budget_json, usage_json, status, created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`
        )
        .run(
          id,
          order.projectId,
          order.id,
          task.id,
          input.runId ?? null,
          workerId,
          canonicalWorkspace,
          inputVersion,
          snapshot.hash,
          JSON.stringify(snapshot.manifest),
          order.baselineVersion,
          JSON.stringify(budget),
          JSON.stringify(emptyUsage()),
          now,
          now
        )
    } catch (error) {
      if (isUniqueError(error)) {
        fail(E.WORKSPACE_CONFLICT, 'workspace 已被另一个 Worker scope 使用', {
          workspaceDir: canonicalWorkspace
        })
      }
      throw error
    }
    return getWorkerScope(store, id)!
  })
}

export function getWorkerScope(store: AdeStore, scopeId: string): WorkerScope | null {
  const row = store.db.prepare('SELECT * FROM collab_worker_scopes WHERE id = ?').get(scopeId) as SqlRow | undefined
  return row ? scopeFromRow(row) : null
}

export interface WorkerScopeFilter {
  projectId?: string
  orderId?: string
  taskId?: string
  status?: WorkerScopeStatus
}

export function listWorkerScopes(store: AdeStore, filter: WorkerScopeFilter = {}): WorkerScope[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  if (filter.taskId !== undefined) { clauses.push('task_id = ?'); params.push(filter.taskId) }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM collab_worker_scopes' + where + ' ORDER BY created_at ASC, rowid ASC')
    .all(...params) as SqlRow[]
  return rows.map(scopeFromRow)
}

function requireWorkerScope(store: AdeStore, scopeId: string): WorkerScope {
  const scope = getWorkerScope(store, scopeId)
  if (!scope) fail(E.SCOPE_NOT_FOUND, 'Worker scope 不存在: ' + String(scopeId))
  return scope
}

/** 用当前任务/工单快照重新算输入哈希；不相等说明输入版本已经漂移。 */
export function checkWorkerScopeInputVersion(store: AdeStore, scopeId: string): WorkerInputVersionCheck {
  const scope = requireWorkerScope(store, scopeId)
  const order = getWorkOrder(store, scope.orderId)
  const task = store.getTask(scope.taskId)
  if (!order || !task) {
    return { scopeId, current: false, frozenHash: scope.inputHash, currentHash: '' }
  }
  let currentHash = ''
  try {
    currentHash = buildWorkerInputSnapshot(store, order, task).hash
  } catch {
    currentHash = ''
  }
  return {
    scopeId,
    current: currentHash.length > 0 && currentHash === scope.inputHash,
    frozenHash: scope.inputHash,
    currentHash
  }
}

export type WorkerBudgetChargeResult =
  | { ok: true; scope: WorkerScope; usage: WorkerScopeUsage }
  | {
      ok: false
      code: typeof E.BUDGET_EXHAUSTED
      limit: WorkerBudgetKey
      limitValue: number
      used: number
      requested: number
      scope: WorkerScope
    }

export function chargeWorkerScopeBudget(
  store: AdeStore,
  input: {
    scopeId: string
    costUsd?: number
    modelCalls?: number
    toolActions?: number
    wallClockMs?: number
    now?: string
    usageMeta?: WorkerScopeUsageMeta
  }
): WorkerBudgetChargeResult {
  const charge = normalizeCharge({
    costUsd: input.costUsd,
    modelCalls: input.modelCalls,
    toolActions: input.toolActions,
    wallClockMs: input.wallClockMs
  })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') fail(E.SCOPE_NOT_ACTIVE, 'Worker scope 已关闭: ' + scope.id)
    const evaluation = evaluateWorkerBudgetCharge(scope.usage, scope.budget, charge)
    if (!evaluation.allowed) {
      return {
        ok: false as const,
        code: E.BUDGET_EXHAUSTED,
        limit: evaluation.limit,
        limitValue: evaluation.limitValue,
        used: evaluation.used,
        requested: evaluation.requested,
        scope
      }
    }
    const nextWithMeta = applyUsageMeta(evaluation.next, normalizeUsageMeta(input.usageMeta))
    store.db
      .prepare('UPDATE collab_worker_scopes SET usage_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nextWithMeta), now, scope.id)
    const updated = requireWorkerScope(store, scope.id)
    return { ok: true as const, scope: updated, usage: updated.usage }
  })
}

/**
 * 预算拒绝后的对账记录：把已经发生、但被 chargeWorkerScopeBudget 整单拒掉的用量
 * 无条件写进 scope 账本（允许 usage 超过预算上限）。全有或全无的扣账在拒绝时会把
 * 已发生的真实用量一起丢掉（少记）；这里不再评估预算，只补记事实。调用方仍须把
 * 拒绝传回执行循环停止后续开销。
 */
export function recordWorkerScopeUsage(
  store: AdeStore,
  input: {
    scopeId: string
    costUsd?: number
    modelCalls?: number
    toolActions?: number
    wallClockMs?: number
    now?: string
    usageMeta?: WorkerScopeUsageMeta
  }
): WorkerScope {
  const delta = normalizeCharge({
    costUsd: input.costUsd,
    modelCalls: input.modelCalls,
    toolActions: input.toolActions,
    wallClockMs: input.wallClockMs
  })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') fail(E.SCOPE_NOT_ACTIVE, 'Worker scope 已关闭: ' + scope.id)
    const next = { ...scope.usage }
    for (const key of USAGE_KEYS) next[key] = scope.usage[key] + delta[key]
    const nextWithMeta = applyUsageMeta(next, normalizeUsageMeta(input.usageMeta))
    store.db
      .prepare('UPDATE collab_worker_scopes SET usage_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nextWithMeta), now, scope.id)
    return requireWorkerScope(store, scope.id)
  })
}

export function closeWorkerScope(
  store: AdeStore,
  input: { scopeId: string; status?: 'completed' | 'cancelled'; now?: string }
): WorkerScope {
  const finalStatus = input.status ?? 'completed'
  if (finalStatus !== 'completed' && finalStatus !== 'cancelled') {
    fail(E.INVALID_INPUT, 'closeWorkerScope 的终态只能是 completed 或 cancelled')
  }
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') {
      if (scope.status === finalStatus) return scope
      fail(E.INVALID_INPUT, 'Worker scope 已处于 ' + scope.status + '，不能改为 ' + finalStatus)
    }
    const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
    if (stopBlockReason) {
      fail(
        E.STOP_RECONCILIATION_REQUIRED,
        'Worker scope 处于停止结果未核实/在途未结算的阻断状态，关闭前必须人工核实并显式对账释放: ' + scope.id
      )
    }
    store.db
      .prepare(
        "UPDATE collab_resource_leases SET status = 'released', released_at = ?, updated_at = ? WHERE scope_id = ? AND status = 'held'"
      )
      .run(now, now, scope.id)
    store.db
      .prepare("UPDATE collab_worker_scopes SET status = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(finalStatus, now, now, scope.id)
    return requireWorkerScope(store, scope.id)
  })
}

// ==================== Worker 隔离目录内的实际文件读写 ====================

export interface WorkerScopedFileWriteResult {
  path: string
  relativePath: string
  sha256: string
  byteLength: number
}

export function writeWorkerScopedFile(
  store: AdeStore,
  input: { scopeId: string; relativePath: string; content: string }
): WorkerScopedFileWriteResult {
  const scope = requireWorkerScope(store, input.scopeId)
  if (scope.status !== 'active') fail(E.SCOPE_NOT_ACTIVE, 'Worker scope 已关闭，不能继续写文件')
  const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
  if (stopBlockReason) {
    fail(
      E.STOP_RECONCILIATION_REQUIRED,
      'Worker scope 处于停止结果未核实/在途未结算的阻断状态，禁止发起新的文件写入: ' + scope.id
    )
  }
  if (typeof input.content !== 'string') fail(E.INVALID_INPUT, 'content 必须是字符串')
  const target = resolveWorkerWorkspacePath(scope, input.relativePath)
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const realParent = realpathSync.native(parent)
  if (!pathWithin(scope.workspaceDir, realParent)) fail(E.WORKSPACE_ESCAPE, '目标目录越出 worker workspace')
  const temp = resolve(parent, '.write-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, input.content, 'utf8')
    renameSync(temp, target)
  } catch (error) {
    fail(E.INVALID_INPUT, '写入 worker 文件失败: ' + (error instanceof Error ? error.message : String(error)))
  }
  const bytes = readFileSync(target)
  const rel = relative(scope.workspaceDir, target).split(sep).join('/')
  return { path: target, relativePath: rel, sha256: sha256Hex(bytes), byteLength: bytes.length }
}

export interface WorkerScopedFileReadResult extends WorkerScopedFileWriteResult {
  content: string
}

export function readWorkerScopedFile(
  store: AdeStore,
  input: { scopeId: string; relativePath: string }
): WorkerScopedFileReadResult {
  const scope = requireWorkerScope(store, input.scopeId)
  const target = resolveWorkerWorkspacePath(scope, input.relativePath)
  if (!existsSync(target)) fail(E.INVALID_INPUT, 'worker 文件不存在: ' + input.relativePath)
  if (!statSync(target).isFile()) fail(E.INVALID_INPUT, 'worker 路径不是文件: ' + input.relativePath)
  const bytes = readFileSync(target)
  return {
    path: target,
    relativePath: relative(scope.workspaceDir, target).split(sep).join('/'),
    sha256: sha256Hex(bytes),
    byteLength: bytes.length,
    content: bytes.toString('utf8')
  }
}

// ==================== 资源租约 ====================

function leaseFromRow(row: SqlRow): WorkerResourceLease {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    scopeId: str(row, 'scope_id'),
    resourceKind: str(row, 'resource_kind') as WorkerResourceKind,
    resourceKey: str(row, 'resource_key'),
    leaseToken: str(row, 'lease_token'),
    fence: Number(row.fence),
    status: str(row, 'status') as WorkerLeaseStatus,
    acquiredAt: str(row, 'acquired_at'),
    expiresAt: str(row, 'expires_at'),
    releasedAt: nullableStr(row, 'released_at'),
    releaseBlockedReason: nullableStr(row, 'release_blocked_reason'),
    releaseBlockedAt: nullableStr(row, 'release_blocked_at'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at')
  }
}

function normalizeLeaseResourceKey(
  store: AdeStore,
  scope: WorkerScope,
  kind: WorkerResourceKind,
  rawKey: unknown
): string {
  if (!RESOURCE_KINDS.includes(kind)) fail(E.INVALID_INPUT, '未知资源租约类型: ' + String(kind))
  const key = cleanText(rawKey, 'resourceKey', { max: 1024 })
  if (kind === 'account') {
    const account = store.getAccountTrack(key)
    if (!account) fail(E.INVALID_INPUT, '账号不存在: ' + key)
    if (account.projectId !== scope.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '不能领取其他项目账号的写租约', {
        accountProjectId: account.projectId,
        scopeProjectId: scope.projectId
      })
    }
    return key
  }
  if (kind === 'file_write') return resolveWorkerWorkspacePath(scope, key)
  return key
}

export interface ClaimWorkerResourceLeaseInput {
  scopeId: string
  resourceKind: WorkerResourceKind
  resourceKey: string
  ttlMs?: number
  now?: string
}

export type WorkerLeaseClaimResult =
  | { acquired: true; lease: WorkerResourceLease; reused: boolean }
  | { acquired: false; code: typeof E.LEASE_FENCE_CONFLICT; holder: WorkerLeaseConflict }

function conflictFromLease(lease: WorkerResourceLease): WorkerLeaseConflict {
  return {
    leaseId: lease.id,
    scopeId: lease.scopeId,
    resourceKind: lease.resourceKind,
    resourceKey: lease.resourceKey,
    fence: lease.fence,
    expiresAt: lease.expiresAt,
    ...(lease.releaseBlockedReason ? { releaseBlockedReason: lease.releaseBlockedReason } : {})
  }
}

export function claimWorkerResourceLease(
  store: AdeStore,
  input: ClaimWorkerResourceLeaseInput
): WorkerLeaseClaimResult {
  const now = normalizeIso(input.now, 'now')
  const nowMs = Date.parse(now)
  const ttlMs = input.ttlMs ?? DEFAULT_WORKER_LEASE_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) fail(E.INVALID_INPUT, 'ttlMs 必须是正数')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') fail(E.SCOPE_NOT_ACTIVE, 'Worker scope 已关闭，不能领取租约')
    const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
    if (stopBlockReason) {
      fail(E.STOP_RECONCILIATION_REQUIRED, 'Worker scope 处于停止结果未核实/在途未结算的阻断状态，禁止领取新资源: ' + scope.id)
    }
    const resourceKey = normalizeLeaseResourceKey(store, scope, input.resourceKind, input.resourceKey)
    // 先清掉同一资源上的过期持有；过期转移在同一事务内完成。停止阻断租约不参与过期。
    store.db
      .prepare(
        "UPDATE collab_resource_leases SET status = 'expired', updated_at = ? WHERE resource_kind = ? AND resource_key = ? AND status = 'held' AND release_blocked_reason IS NULL AND expires_at <= ? AND NOT EXISTS (SELECT 1 FROM collab_worker_scopes s JOIN agent_runs r ON r.id = s.run_id WHERE s.id = collab_resource_leases.scope_id AND r.stop_blocked_reason IS NOT NULL)"
      )
      .run(now, input.resourceKind, resourceKey, now)
    const existingRow = store.db
      .prepare("SELECT * FROM collab_resource_leases WHERE resource_kind = ? AND resource_key = ? AND status = 'held'")
      .get(input.resourceKind, resourceKey) as SqlRow | undefined
    if (existingRow) {
      const existing = leaseFromRow(existingRow)
      if (existing.scopeId === scope.id) return { acquired: true as const, lease: existing, reused: true }
      const holderBlockedReason =
        existing.releaseBlockedReason ?? getWorkerScopeStopBlockReason(store, existing.scopeId) ?? undefined
      return {
        acquired: false as const,
        code: E.LEASE_FENCE_CONFLICT,
        holder: {
          ...conflictFromLease(existing),
          ...(holderBlockedReason ? { releaseBlockedReason: holderBlockedReason } : {})
        }
      }
    }
    const maxRow = store.db
      .prepare('SELECT COALESCE(MAX(fence), 0) AS max_fence FROM collab_resource_leases WHERE resource_kind = ? AND resource_key = ?')
      .get(input.resourceKind, resourceKey) as SqlRow | undefined
    const fence = Number(maxRow?.max_fence ?? 0) + 1
    const id = newId('wlease')
    const token = randomUUID()
    const expiresAt = new Date(nowMs + ttlMs).toISOString()
    try {
      store.db
        .prepare(
          `INSERT INTO collab_resource_leases (
            id, project_id, order_id, scope_id, resource_kind, resource_key, lease_token,
            fence, status, acquired_at, expires_at, released_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, NULL, ?, ?)`
        )
        .run(
          id,
          scope.projectId,
          scope.orderId,
          scope.id,
          input.resourceKind,
          resourceKey,
          token,
          fence,
          now,
          expiresAt,
          now,
          now
        )
    } catch (error) {
      if (isUniqueError(error)) {
        const holderRow = store.db
          .prepare("SELECT * FROM collab_resource_leases WHERE resource_kind = ? AND resource_key = ? AND status = 'held'")
          .get(input.resourceKind, resourceKey) as SqlRow | undefined
        if (holderRow) {
          const holderLease = leaseFromRow(holderRow)
          const holderBlockedReason =
            holderLease.releaseBlockedReason ?? getWorkerScopeStopBlockReason(store, holderLease.scopeId) ?? undefined
          return {
            acquired: false as const,
            code: E.LEASE_FENCE_CONFLICT,
            holder: {
              ...conflictFromLease(holderLease),
              ...(holderBlockedReason ? { releaseBlockedReason: holderBlockedReason } : {})
            }
          }
        }
      }
      throw error
    }
    const row = store.db.prepare('SELECT * FROM collab_resource_leases WHERE id = ?').get(id) as SqlRow
    return { acquired: true as const, lease: leaseFromRow(row), reused: false }
  })
}

export function getWorkerResourceLease(store: AdeStore, leaseId: string): WorkerResourceLease | null {
  const row = store.db.prepare('SELECT * FROM collab_resource_leases WHERE id = ?').get(leaseId) as SqlRow | undefined
  return row ? leaseFromRow(row) : null
}

export type WorkerLeaseRenewalResult =
  | { renewed: true; lease: WorkerResourceLease }
  | {
      renewed: false
      code: typeof E.LEASE_NOT_FOUND | typeof E.LEASE_FENCE_CONFLICT
      lease: WorkerResourceLease | null
    }

export function renewWorkerResourceLease(
  store: AdeStore,
  input: { leaseId: string; leaseToken: string; ttlMs?: number; now?: string }
): WorkerLeaseRenewalResult {
  const now = normalizeIso(input.now, 'now')
  const nowMs = Date.parse(now)
  const ttlMs = input.ttlMs ?? DEFAULT_WORKER_LEASE_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) fail(E.INVALID_INPUT, 'ttlMs 必须是正数')
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM collab_resource_leases WHERE id = ?').get(input.leaseId) as SqlRow | undefined
    if (!row) return { renewed: false as const, code: E.LEASE_NOT_FOUND, lease: null }
    const lease = leaseFromRow(row)
    if (lease.releaseBlockedReason || getWorkerScopeStopBlockReason(store, lease.scopeId)) {
      return { renewed: false as const, code: E.LEASE_FENCE_CONFLICT, lease }
    }
    if (lease.leaseToken !== input.leaseToken || lease.status !== 'held' || lease.expiresAt <= now) {
      if (lease.status === 'held' && lease.expiresAt <= now) {
        store.db
          .prepare("UPDATE collab_resource_leases SET status = 'expired', updated_at = ? WHERE id = ? AND lease_token = ? AND status = 'held' AND release_blocked_reason IS NULL AND NOT EXISTS (SELECT 1 FROM collab_worker_scopes s JOIN agent_runs r ON r.id = s.run_id WHERE s.id = collab_resource_leases.scope_id AND r.stop_blocked_reason IS NOT NULL)")
          .run(now, lease.id, input.leaseToken)
      }
      return { renewed: false as const, code: E.LEASE_FENCE_CONFLICT, lease: getWorkerResourceLease(store, lease.id) }
    }
    const expiresAt = new Date(nowMs + ttlMs).toISOString()
    store.db
      .prepare("UPDATE collab_resource_leases SET expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND status = 'held'")
      .run(expiresAt, now, lease.id, lease.leaseToken)
    return { renewed: true as const, lease: getWorkerResourceLease(store, lease.id)! }
  })
}

export function releaseWorkerResourceLease(
  store: AdeStore,
  input: { leaseId: string; leaseToken: string; now?: string }
): boolean {
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM collab_resource_leases WHERE id = ?').get(input.leaseId) as SqlRow | undefined
    if (!row) return false
    const lease = leaseFromRow(row)
    if (lease.leaseToken !== input.leaseToken) return false
    if (lease.status === 'released') return true
    if (lease.status === 'expired') return false
    // 停止结果未核实/在途未结算：普通释放不可用，必须走显式人工对账
    if (lease.releaseBlockedReason || getWorkerScopeStopBlockReason(store, lease.scopeId)) return false
    if (lease.expiresAt <= now) {
      store.db
        .prepare("UPDATE collab_resource_leases SET status = 'expired', updated_at = ? WHERE id = ? AND lease_token = ? AND status = 'held' AND release_blocked_reason IS NULL AND NOT EXISTS (SELECT 1 FROM collab_worker_scopes s JOIN agent_runs r ON r.id = s.run_id WHERE s.id = collab_resource_leases.scope_id AND r.stop_blocked_reason IS NOT NULL)")
        .run(now, lease.id, lease.leaseToken)
      return false
    }
    store.db
      .prepare("UPDATE collab_resource_leases SET status = 'released', released_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND status = 'held'")
      .run(now, now, lease.id, lease.leaseToken)
    return true
  })
}

/**
 * 停止结果未核实/在途未结算：给该 scope 当前 held 租约打上释放阻断标记。
 * scope 保持 active、租约保持 held；过期不再自动接管，普通释放也会被拒绝，
 * 直到人工核实停止后调用 reconcileStopBlockedWorkerScope 显式对账。
 */
export function blockWorkerScopeLeaseRelease(
  store: AdeStore,
  input: { scopeId: string; reason: string; now?: string }
): WorkerResourceLease[] {
  const reason = cleanText(input.reason, 'reason', { max: 1024 })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') {
      fail(E.SCOPE_NOT_ACTIVE, 'Worker scope 已关闭，不能设置资源释放阻断: ' + scope.id)
    }
    store.db
      .prepare(
        "UPDATE collab_resource_leases SET release_blocked_reason = ?, release_blocked_at = COALESCE(release_blocked_at, ?), updated_at = ? WHERE scope_id = ? AND status = 'held'"
      )
      .run(reason, now, now, scope.id)
    return listWorkerResourceLeases(store, { scopeId: scope.id, status: 'held' })
  })
}

/**
 * 停止请求/停止未确认：给某 Run 下所有 active scope 的 held 租约打释放阻断。
 * 保留租约占有权（禁止其他 Worker 接管），但阻断过期/释放与旧 Worker 继续操作。
 */
export function blockWorkerRunLeaseRelease(
  store: AdeStore,
  input: { runId: string; reason: string; now?: string }
): WorkerResourceLease[] {
  const reason = cleanText(input.reason, 'reason', { max: 1024 })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scopes = store.db
      .prepare("SELECT id FROM collab_worker_scopes WHERE run_id = ? AND status = 'active'")
      .all(input.runId) as SqlRow[]
    const out: WorkerResourceLease[] = []
    for (const scopeRow of scopes) {
      const scopeId = str(scopeRow, 'id')
      store.db
        .prepare(
          "UPDATE collab_resource_leases SET release_blocked_reason = ?, release_blocked_at = COALESCE(release_blocked_at, ?), updated_at = ? WHERE scope_id = ? AND status = 'held'"
        )
        .run(reason, now, now, scopeId)
      out.push(...listWorkerResourceLeases(store, { scopeId, status: 'held' }))
    }
    return out
  })
}

/** 仅在停止结果已确认且结算完成（或显式人工对账）后解除某 Run 的租约释放阻断。 */
export function clearWorkerRunLeaseRelease(
  store: AdeStore,
  input: { runId: string; now?: string }
): number {
  const now = normalizeIso(input.now, 'now')
  const result = store.db
    .prepare(
      "UPDATE collab_resource_leases SET release_blocked_reason = NULL, release_blocked_at = NULL, updated_at = ? WHERE status = 'held' AND scope_id IN (SELECT id FROM collab_worker_scopes WHERE run_id = ?)"
    )
    .run(now, input.runId)
  return Number(result.changes)
}

/**
 * 人工核实停止后的显式对账收口：释放该 scope 的阻断/持有租约并关闭 scope。
 * 只允许由明确的人工/管理对账入口调用，不作为执行器自动收尾路径。
 */
export function reconcileStopBlockedWorkerScope(
  store: AdeStore,
  input: { scopeId: string; reason?: string; now?: string }
): { scope: WorkerScope; releasedLeaseIds: string[]; blockedLeaseIds: string[] } {
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.scopeId)
    if (scope.status !== 'active') {
      fail(E.INVALID_INPUT, '只有 active 的停止阻断 Worker scope 可以人工对账: ' + scope.id)
    }
    const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
    if (!stopBlockReason) {
      fail(E.INVALID_INPUT, 'Worker scope 不在停止阻断状态，拒绝未核实的人工对账: ' + scope.id)
    }
    const heldRows = store.db
      .prepare("SELECT id, release_blocked_reason FROM collab_resource_leases WHERE scope_id = ? AND status = 'held'")
      .all(scope.id) as SqlRow[]
    const blockedLeaseIds = heldRows
      .filter((row) => nullableStr(row, 'release_blocked_reason') !== null)
      .map((row) => str(row, 'id'))
    store.db
      .prepare(
        "UPDATE collab_resource_leases SET status = 'released', released_at = ?, updated_at = ? WHERE scope_id = ? AND status = 'held'"
      )
      .run(now, now, scope.id)
    store.db
      .prepare("UPDATE collab_worker_scopes SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(now, now, scope.id)
    if (scope.runId) {
      // 只解除当前 Scope 的阻断；同一 Run 下仍有其他 active Scope 时保留 Run 级停止阻断，
      // 避免对账一个 Scope 时连带放开尚未核实的资源。
      const otherActiveScope = store.db
        .prepare("SELECT 1 AS present FROM collab_worker_scopes WHERE run_id = ? AND id <> ? AND status = 'active' LIMIT 1")
        .get(scope.runId, scope.id) as SqlRow | undefined
      if (!otherActiveScope) {
        store.db
          .prepare('UPDATE agent_runs SET stop_blocked_reason = NULL, stop_blocked_at = NULL WHERE id = ?')
          .run(scope.runId)
      }
    }
    return {
      scope: requireWorkerScope(store, scope.id),
      releasedLeaseIds: heldRows.map((row) => str(row, 'id')),
      blockedLeaseIds
    }
  })
}

export interface WorkerLeaseFilter {
  scopeId?: string
  projectId?: string
  orderId?: string
  resourceKind?: WorkerResourceKind
  resourceKey?: string
  status?: WorkerLeaseStatus
}

export function listWorkerResourceLeases(store: AdeStore, filter: WorkerLeaseFilter = {}): WorkerResourceLease[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.scopeId !== undefined) { clauses.push('scope_id = ?'); params.push(filter.scopeId) }
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  if (filter.resourceKind !== undefined) { clauses.push('resource_kind = ?'); params.push(filter.resourceKind) }
  if (filter.resourceKey !== undefined) { clauses.push('resource_key = ?'); params.push(filter.resourceKey) }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM collab_resource_leases' + where + ' ORDER BY created_at ASC, rowid ASC')
    .all(...params) as SqlRow[]
  return rows.map(leaseFromRow)
}


/**
 * 查询 Worker scope 是否处于停止阻断状态：
 * - 该 scope 有 held 且带 release_blocked_reason 的租约；或
 * - 该 scope 关联的 AgentRun 持久化了 stop_blocked_reason（先阻断后请求停止/崩溃恢复）。
 * 阻断保留危险资源的占有权，但禁止旧 Worker 继续操作与领取新资源。
 */
export function getWorkerScopeStopBlockReason(store: AdeStore, scopeId: string): string | null {
  const leaseRow = store.db
    .prepare(
      "SELECT release_blocked_reason FROM collab_resource_leases WHERE scope_id = ? AND status = 'held' AND release_blocked_reason IS NOT NULL LIMIT 1"
    )
    .get(scopeId) as SqlRow | undefined
  if (leaseRow && leaseRow.release_blocked_reason != null) {
    return String(leaseRow.release_blocked_reason)
  }
  const scope = getWorkerScope(store, scopeId)
  if (scope?.runId) {
    const runRow = store.db
      .prepare('SELECT stop_blocked_reason FROM agent_runs WHERE id = ?')
      .get(scope.runId) as SqlRow | undefined
    if (runRow && runRow.stop_blocked_reason != null) {
      return String(runRow.stop_blocked_reason)
    }
  }
  return null
}

export function listStopBlockedWorkerLeases(
  store: AdeStore,
  filter: { scopeId?: string; taskId?: string } = {}
): WorkerResourceLease[] {
  const clauses: string[] = ["l.status = 'held'", '(l.release_blocked_reason IS NOT NULL OR r.stop_blocked_reason IS NOT NULL)']
  const params: string[] = []
  if (filter.scopeId !== undefined) {
    clauses.push('l.scope_id = ?')
    params.push(filter.scopeId)
  }
  if (filter.taskId !== undefined) {
    clauses.push('s.task_id = ?')
    params.push(filter.taskId)
  }
  const rows = store.db
    .prepare(
      'SELECT l.* FROM collab_resource_leases l JOIN collab_worker_scopes s ON s.id = l.scope_id LEFT JOIN agent_runs r ON r.id = s.run_id WHERE ' +
        clauses.join(' AND ') +
        ' ORDER BY l.created_at ASC, l.rowid ASC'
    )
    .all(...params) as SqlRow[]
  return rows.map(leaseFromRow)
}

export function expireWorkerResourceLeases(store: AdeStore, input: { now?: string } = {}): number {
  const now = normalizeIso(input.now, 'now')
  const result = store.db
    .prepare(
      "UPDATE collab_resource_leases SET status = 'expired', updated_at = ? WHERE status = 'held' AND release_blocked_reason IS NULL AND expires_at <= ? AND NOT EXISTS (SELECT 1 FROM collab_worker_scopes s JOIN agent_runs r ON r.id = s.run_id WHERE s.id = collab_resource_leases.scope_id AND r.stop_blocked_reason IS NOT NULL)"
    )
    .run(now, now)
  return Number(result.changes)
}

// ==================== 产物共享 ====================

function shareFromRow(row: SqlRow): WorkerArtifactShareRecord {
  const rawStatus = str(row, 'status')
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    sourceScopeId: str(row, 'source_scope_id'),
    sourceTaskId: str(row, 'source_task_id'),
    targetTaskId: str(row, 'target_task_id'),
    artifactId: str(row, 'artifact_id'),
    artifactVersionNo: Number(row.artifact_version_no),
    artifactSha256: str(row, 'artifact_sha256'),
    seriesKey: str(row, 'series_key'),
    status: rawStatus === 'revoked' ? 'revoked' : 'active',
    createdAt: str(row, 'created_at'),
    revokedAt: nullableStr(row, 'revoked_at'),
    revokedBy: nullableStr(row, 'revoked_by'),
    revokeReason: nullableStr(row, 'revoke_reason')
  }
}

function assetSeriesKey(asset: Pick<Asset, 'id' | 'outputLabel'>): string {
  const label = typeof asset.outputLabel === 'string' ? asset.outputLabel.trim() : ''
  return label ? 'label:' + label : 'artifact:' + asset.id
}

function latestSeriesAsset(
  store: AdeStore,
  share: Pick<WorkerArtifactShareRecord, 'sourceTaskId' | 'projectId' | 'seriesKey'>
): { artifactId: string; versionNo: number; sha256: string } | null {
  const rows = store.db
    .prepare(
      'SELECT id, output_label, version_no, sha256 FROM assets WHERE task_id = ? AND project_id = ? ORDER BY version_no DESC, created_at DESC, rowid DESC'
    )
    .all(share.sourceTaskId, share.projectId) as SqlRow[]
  for (const row of rows) {
    const label = String(row.output_label ?? '').trim()
    const key = label ? 'label:' + label : 'artifact:' + String(row.id)
    if (key === share.seriesKey) {
      return {
        artifactId: String(row.id),
        versionNo: Number(row.version_no),
        sha256: String(row.sha256)
      }
    }
  }
  return null
}

function evaluateShare(store: AdeStore, record: WorkerArtifactShareRecord): WorkerArtifactShare {
  if (record.status === 'revoked') {
    const ev = evaluateWorkerArtifactShareState({
      revoked: true,
      shareProjectId: record.projectId,
      shareTaskId: record.sourceTaskId,
      shareArtifactVersionNo: record.artifactVersionNo,
      shareArtifactSha256: record.artifactSha256,
      snapshot: null,
      snapshotAccepted: false,
      latest: null
    })
    return {
      ...record,
      state: ev.state,
      stateCode: ev.code,
      stateReason: ev.reason,
      latestArtifactId: null,
      latestVersionNo: null,
      latestSha256: null
    }
  }
  const asset = store.getAsset(record.artifactId)
  const snapshot = asset
    ? {
        projectId: asset.projectId,
        taskId: asset.taskId,
        versionNo: asset.versionNo,
        sha256: asset.sha256
      }
    : null
  const accepted = asset ? acceptedArtifactRejectionReason(store, record.projectId, asset) === null : false
  const latest = latestSeriesAsset(store, record)
  const ev = evaluateWorkerArtifactShareState({
    revoked: false,
    shareProjectId: record.projectId,
    shareTaskId: record.sourceTaskId,
    shareArtifactVersionNo: record.artifactVersionNo,
    shareArtifactSha256: record.artifactSha256,
    snapshot,
    snapshotAccepted: accepted,
    latest
  })
  return {
    ...record,
    state: ev.state,
    stateCode: ev.code,
    stateReason: ev.reason,
    latestArtifactId: latest?.artifactId ?? null,
    latestVersionNo: latest?.versionNo ?? null,
    latestSha256: latest?.sha256 ?? null
  }
}

export function getWorkerArtifactShare(store: AdeStore, shareId: string): WorkerArtifactShare | null {
  const row = store.db.prepare('SELECT * FROM collab_artifact_shares WHERE id = ?').get(shareId) as SqlRow | undefined
  return row ? evaluateShare(store, shareFromRow(row)) : null
}

function getWorkerArtifactShareRecord(store: AdeStore, shareId: string): WorkerArtifactShareRecord | null {
  const row = store.db.prepare('SELECT * FROM collab_artifact_shares WHERE id = ?').get(shareId) as SqlRow | undefined
  return row ? shareFromRow(row) : null
}

export interface WorkerArtifactShareFilter {
  projectId?: string
  orderId?: string
  sourceScopeId?: string
  sourceTaskId?: string
  targetTaskId?: string
  artifactId?: string
  state?: WorkerArtifactShareState
}

export function listWorkerArtifactShares(
  store: AdeStore,
  filter: WorkerArtifactShareFilter = {}
): WorkerArtifactShare[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  if (filter.sourceScopeId !== undefined) { clauses.push('source_scope_id = ?'); params.push(filter.sourceScopeId) }
  if (filter.sourceTaskId !== undefined) { clauses.push('source_task_id = ?'); params.push(filter.sourceTaskId) }
  if (filter.targetTaskId !== undefined) { clauses.push('target_task_id = ?'); params.push(filter.targetTaskId) }
  if (filter.artifactId !== undefined) { clauses.push('artifact_id = ?'); params.push(filter.artifactId) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM collab_artifact_shares' + where + ' ORDER BY created_at ASC, rowid ASC')
    .all(...params) as SqlRow[]
  const shares = rows.map((row) => evaluateShare(store, shareFromRow(row)))
  return filter.state ? shares.filter((share) => share.state === filter.state) : shares
}

export interface ShareWorkerArtifactInput {
  sourceScopeId: string
  artifactId: string
  targetTaskId: string
  now?: string
}

export function shareWorkerArtifact(
  store: AdeStore,
  input: ShareWorkerArtifactInput
): { share: WorkerArtifactShare; created: boolean } {
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const scope = requireWorkerScope(store, input.sourceScopeId)
    if (scope.status === 'cancelled') fail(E.SCOPE_NOT_ACTIVE, '已取消的 Worker scope 不能共享产物')
    const asset = store.getAsset(input.artifactId)
    if (!asset) fail(E.ARTIFACT_NOT_FOUND, '产物不存在: ' + String(input.artifactId))
    if (asset.projectId !== scope.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '不能共享其他项目的产物', {
        artifactProjectId: asset.projectId,
        scopeProjectId: scope.projectId
      })
    }
    if (asset.taskId !== scope.taskId) {
      fail(E.ARTIFACT_NOT_OWNED, '只有产生该产物的任务所在 scope 才能共享它', {
        artifactTaskId: asset.taskId,
        scopeTaskId: scope.taskId
      })
    }
    if (asset.taskId === null) fail(E.ARTIFACT_NOT_ACCEPTED, '导入素材不是上游已验收产物')
    const rejection = acceptedArtifactRejectionReason(store, scope.projectId, asset)
    if (rejection !== null) {
      fail(E.ARTIFACT_NOT_ACCEPTED, '上游产物尚未通过验收: ' + rejection, { rejection })
    }
    const target = store.getTask(input.targetTaskId)
    if (!target) fail(E.INVALID_INPUT, '目标任务不存在: ' + String(input.targetTaskId))
    if (target.projectId !== scope.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '不能把产物共享给其他项目的任务', {
        targetProjectId: target.projectId,
        scopeProjectId: scope.projectId
      })
    }
    if (target.id === scope.taskId) fail(E.INVALID_INPUT, '跨任务交接的目标不能是来源任务本身')
    const targetLink = getWorkOrderTaskLink(store, target.id)
    if (!targetLink || targetLink.orderId !== scope.orderId) {
      fail(E.TASK_NOT_LINKED, '目标任务不在同一工单中')
    }
    if (targetLink.baselineVersion !== scope.baselineVersion) {
      fail(E.BASELINE_VERSION_CONFLICT, '目标任务关联的基线版本与来源 scope 不一致')
    }
    const existingRow = store.db
      .prepare("SELECT * FROM collab_artifact_shares WHERE artifact_id = ? AND target_task_id = ? AND status = 'active'")
      .get(asset.id, target.id) as SqlRow | undefined
    if (existingRow) {
      return { share: evaluateShare(store, shareFromRow(existingRow)), created: false }
    }
    const seriesKey = assetSeriesKey(asset)
    const id = newId('wshare')
    try {
      store.db
        .prepare(
          `INSERT INTO collab_artifact_shares (
            id, project_id, order_id, source_scope_id, source_task_id, target_task_id,
            artifact_id, artifact_version_no, artifact_sha256, series_key, status,
            created_at, revoked_at, revoked_by, revoke_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, NULL)`
        )
        .run(
          id,
          scope.projectId,
          scope.orderId,
          scope.id,
          scope.taskId,
          target.id,
          asset.id,
          asset.versionNo,
          asset.sha256,
          seriesKey,
          now
        )
    } catch (error) {
      if (isUniqueError(error)) {
        const raced = store.db
          .prepare("SELECT * FROM collab_artifact_shares WHERE artifact_id = ? AND target_task_id = ? AND status = 'active'")
          .get(asset.id, target.id) as SqlRow | undefined
        if (raced) return { share: evaluateShare(store, shareFromRow(raced)), created: false }
      }
      throw error
    }
    return { share: getWorkerArtifactShare(store, id)!, created: true }
  })
}

export interface RevokeWorkerArtifactShareInput {
  shareId: string
  actor: string
  reason: string
  now?: string
}

export function revokeWorkerArtifactShare(
  store: AdeStore,
  input: RevokeWorkerArtifactShareInput
): WorkerArtifactShare {
  const actor = cleanText(input.actor, 'actor', { max: 256 })
  const reason = cleanText(input.reason, 'reason', { max: 2048 })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const record = getWorkerArtifactShareRecord(store, input.shareId)
    if (!record) fail(E.SHARE_NOT_FOUND, '产物共享不存在: ' + String(input.shareId))
    if (record.status !== 'revoked') {
      store.db
        .prepare(
          "UPDATE collab_artifact_shares SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND status = 'active'"
        )
        .run(now, actor, reason, record.id)
      // 若团队消息表存在，为引用该 shareId 的消息追加无正文 remove 变更，确保增量与 MCP 读者即时失效缓存
      const hasTeamTables = Boolean(
        store.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_messages' LIMIT 1")
          .get()
      ) && Boolean(
        store.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_changes' LIMIT 1")
          .get()
      )
      if (hasTeamTables) {
        const affected = store.db
          .prepare('SELECT id, revision, task_id, artifact_refs_json FROM team_messages WHERE project_id = ?')
          .all(record.projectId) as Array<{ id?: string; revision?: number; task_id?: string | null; artifact_refs_json?: string | null }>
        for (const msg of affected) {
          const refsRaw = typeof msg.artifact_refs_json === 'string' ? msg.artifact_refs_json : ''
          if (!refsRaw || !refsRaw.includes(record.id)) continue
          let matchesShare = false
          try {
            const parsed = JSON.parse(refsRaw) as Array<{ shareId?: unknown }>
            matchesShare = Array.isArray(parsed) && parsed.some((r) => r && r.shareId === record.id)
          } catch {
            matchesShare = false
          }
          if (!matchesShare || !msg.id) continue
          const nextRow = store.db
            .prepare('SELECT COALESCE(MAX(change_seq), 0) + 1 AS next FROM team_changes WHERE project_id = ?')
            .get(record.projectId) as { next?: number }
          store.db
            .prepare(
              `INSERT INTO team_changes (id, project_id, change_seq, message_id, revision, op, task_id, created_at)
               VALUES (?, ?, ?, ?, ?, 'remove', ?, ?)`
            )
            .run(
              newId('tchg'),
              record.projectId,
              Number(nextRow?.next ?? 1),
              String(msg.id),
              Number(msg.revision ?? 1),
              msg.task_id == null ? null : String(msg.task_id),
              now
            )
        }
      }
    }
    return getWorkerArtifactShare(store, record.id)!
  })
}

// ==================== 共享产物读取（实际读取版本/哈希） ====================

function readFromRow(row: SqlRow): WorkerArtifactRead {
  return {
    id: str(row, 'id'),
    shareId: str(row, 'share_id'),
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    readerScopeId: str(row, 'reader_scope_id'),
    readerTaskId: str(row, 'reader_task_id'),
    artifactId: str(row, 'artifact_id'),
    artifactVersionNo: Number(row.artifact_version_no),
    sha256: str(row, 'sha256'),
    observedSha256: nullableStr(row, 'observed_sha256'),
    byteLength: row.byte_length == null ? null : Number(row.byte_length),
    status: str(row, 'status') as WorkerArtifactReadStatus,
    errorCode: nullableStr(row, 'error_code'),
    errorMessage: nullableStr(row, 'error_message'),
    readAt: str(row, 'read_at')
  }
}

function viewRead(share: WorkerArtifactShare | null, read: WorkerArtifactRead): WorkerArtifactReadView {
  if (!share) return { ...read, currentStatus: 'stale' }
  const currentStatus = evaluateWorkerArtifactReadReference({
    shareState: share.state,
    shareArtifactVersionNo: share.artifactVersionNo,
    shareArtifactSha256: share.artifactSha256,
    readStatus: read.status,
    readArtifactVersionNo: read.artifactVersionNo,
    readSha256: read.sha256
  })
  return { ...read, currentStatus }
}

export interface ReadWorkerSharedArtifactInput {
  shareId: string
  readerScopeId: string
  now?: string
}

export type ReadWorkerSharedArtifactResult =
  | { ok: true; read: WorkerArtifactReadView; content: string }
  | {
      ok: false
      code: typeof E.SHARE_REVOKED | typeof E.SHARE_STALE | typeof E.ARTIFACT_READ_FAILED | typeof E.ARTIFACT_HASH_MISMATCH
      reason: string
      read: WorkerArtifactReadView
    }

export function readWorkerSharedArtifact(
  store: AdeStore,
  input: ReadWorkerSharedArtifactInput
): ReadWorkerSharedArtifactResult {
  const now = normalizeIso(input.now, 'now')
  const share = getWorkerArtifactShare(store, input.shareId)
  if (!share) fail(E.SHARE_NOT_FOUND, '产物共享不存在: ' + String(input.shareId))
  const reader = requireWorkerScope(store, input.readerScopeId)
  if (reader.projectId !== share.projectId) {
    fail(E.CROSS_PROJECT_REFERENCE, '不能跨项目读取共享产物', {
      readerProjectId: reader.projectId,
      shareProjectId: share.projectId
    })
  }
  if (reader.orderId !== share.orderId || reader.taskId !== share.targetTaskId) {
    fail(E.SHARE_FORBIDDEN, '产物共享未授权给该任务 scope')
  }

  let status: WorkerArtifactReadStatus
  let errorCode: string | null = null
  let errorMessage: string | null = null
  let observedSha256: string | null = null
  let byteLength: number | null = null
  let content = ''
  if (share.state === 'revoked') {
    status = 'revoked'
    errorCode = E.SHARE_REVOKED
    errorMessage = share.stateReason
  } else if (share.state === 'stale') {
    status = 'stale'
    errorCode = share.stateCode
    errorMessage = share.stateReason
  } else {
    const asset = store.getAsset(share.artifactId)
    if (!asset) {
      status = 'failed'
      errorCode = E.ARTIFACT_READ_FAILED
      errorMessage = '产物记录不存在'
    } else {
      try {
        const bytes = readFileSync(asset.filePath)
        observedSha256 = sha256Hex(bytes)
        byteLength = bytes.length
        if (observedSha256 !== share.artifactSha256) {
          status = 'failed'
          errorCode = E.ARTIFACT_HASH_MISMATCH
          errorMessage = '实际读取哈希与共享版本快照不一致'
        } else {
          status = 'valid'
          content = bytes.toString('utf8')
        }
      } catch (error) {
        status = 'failed'
        errorCode = E.ARTIFACT_READ_FAILED
        errorMessage = error instanceof Error ? error.message : String(error)
      }
    }
  }

  const id = newId('wread')
  store.db
    .prepare(
      `INSERT INTO collab_artifact_reads (
        id, share_id, project_id, order_id, reader_scope_id, reader_task_id,
        artifact_id, artifact_version_no, sha256, observed_sha256, byte_length,
        status, error_code, error_message, read_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      share.id,
      share.projectId,
      share.orderId,
      reader.id,
      reader.taskId,
      share.artifactId,
      share.artifactVersionNo,
      share.artifactSha256,
      observedSha256,
      byteLength,
      status,
      errorCode,
      errorMessage,
      now
    )
  const row = store.db.prepare('SELECT * FROM collab_artifact_reads WHERE id = ?').get(id) as SqlRow
  const read = viewRead(share, readFromRow(row))
  if (status === 'valid') return { ok: true, read, content }
  if (status === 'revoked') {
    return { ok: false, code: E.SHARE_REVOKED, reason: errorMessage ?? '共享已撤销', read }
  }
  if (status === 'stale') {
    return { ok: false, code: E.SHARE_STALE, reason: errorMessage ?? '共享依据已过期', read }
  }
  return {
    ok: false,
    code: errorCode === E.ARTIFACT_HASH_MISMATCH ? E.ARTIFACT_HASH_MISMATCH : E.ARTIFACT_READ_FAILED,
    reason: errorMessage ?? '产物读取失败',
    read
  }
}

export interface WorkerArtifactReadFilter {
  shareId?: string
  readerScopeId?: string
  readerTaskId?: string
  orderId?: string
  status?: WorkerArtifactReadStatus
}

export function listWorkerArtifactReads(
  store: AdeStore,
  filter: WorkerArtifactReadFilter = {}
): WorkerArtifactReadView[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.shareId !== undefined) { clauses.push('share_id = ?'); params.push(filter.shareId) }
  if (filter.readerScopeId !== undefined) { clauses.push('reader_scope_id = ?'); params.push(filter.readerScopeId) }
  if (filter.readerTaskId !== undefined) { clauses.push('reader_task_id = ?'); params.push(filter.readerTaskId) }
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM collab_artifact_reads' + where + ' ORDER BY read_at ASC, rowid ASC')
    .all(...params) as SqlRow[]
  const shareCache = new Map<string, WorkerArtifactShare | null>()
  const views: WorkerArtifactReadView[] = []
  for (const row of rows) {
    const read = readFromRow(row)
    if (!shareCache.has(read.shareId)) shareCache.set(read.shareId, getWorkerArtifactShare(store, read.shareId))
    const view = viewRead(shareCache.get(read.shareId) ?? null, read)
    if (filter.status && view.currentStatus !== filter.status) continue
    views.push(view)
  }
  return views
}

// ==================== 协作消息 ====================

function messageFromRow(row: SqlRow): WorkerMessage {
  const resultJsonRaw = row.result_json
  let resultJson: unknown = null
  if (resultJsonRaw != null) {
    try {
      resultJson = JSON.parse(String(resultJsonRaw))
    } catch {
      resultJson = null
    }
  }
  const refs = parseJson<WorkerMessageArtifactRef[]>(row.artifact_refs_json, [])
  return {
    id: str(row, 'id'),
    requestId: str(row, 'request_id'),
    seq: Number(row.seq),
    projectId: str(row, 'project_id'),
    orderId: str(row, 'order_id'),
    kind: str(row, 'kind') as WorkerMessageKind,
    messageVersion: Number(row.message_version),
    sourceScopeId: str(row, 'source_scope_id'),
    sourceTaskId: str(row, 'source_task_id'),
    sourceWorkerId: str(row, 'source_worker_id'),
    targetScopeId: nullableStr(row, 'target_scope_id'),
    targetTaskId: nullableStr(row, 'target_task_id'),
    targetWorkerId: nullableStr(row, 'target_worker_id'),
    baselineVersion: Number(row.baseline_version),
    artifactRefs: refs.map((ref) => ({
      artifactId: String(ref.artifactId),
      versionNo: Number(ref.versionNo),
      sha256: String(ref.sha256),
      shareId: ref.shareId ?? null
    })),
    question: str(row, 'question'),
    status: str(row, 'status') as WorkerMessageStatus,
    result: nullableStr(row, 'result'),
    resultJson,
    replyToRequestId: nullableStr(row, 'reply_to_request_id'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
    readAt: nullableStr(row, 'read_at'),
    readByScopeId: nullableStr(row, 'read_by_scope_id'),
    completedAt: nullableStr(row, 'completed_at'),
    completedByScopeId: nullableStr(row, 'completed_by_scope_id')
  }
}

function isMessageTargetedAtScope(message: WorkerMessage, scope: WorkerScope): boolean {
  if (message.targetScopeId !== null) return message.targetScopeId === scope.id
  if (message.targetTaskId !== null) return message.targetTaskId === scope.taskId
  return message.targetWorkerId !== null && message.targetWorkerId === scope.workerId
}

export interface WorkerMessageArtifactRefInput {
  artifactId: string
  versionNo?: number | null
  sha256?: string | null
  shareId?: string | null
}

export interface SendWorkerMessageInput {
  requestId: string
  sourceScopeId: string
  kind?: WorkerMessageKind
  messageVersion?: number
  targetScopeId?: string
  targetTaskId?: string
  targetWorkerId?: string
  question: string
  artifactRefs?: WorkerMessageArtifactRefInput[]
  replyToRequestId?: string | null
  now?: string
}

export interface SendWorkerMessageResult {
  message: WorkerMessage
  inserted: boolean
}

function normalizeMessageArtifactRefs(
  store: AdeStore,
  scope: WorkerScope,
  refs: WorkerMessageArtifactRefInput[] | undefined
): WorkerMessageArtifactRef[] {
  if (refs === undefined) return []
  if (!Array.isArray(refs)) fail(E.INVALID_INPUT, 'artifactRefs 必须是数组')
  const out: WorkerMessageArtifactRef[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object' || typeof ref.artifactId !== 'string' || ref.artifactId.trim() === '') {
      fail(E.INVALID_INPUT, 'artifactRefs 条目需要 artifactId')
    }
    const artifactId = ref.artifactId.trim()
    const asset = store.getAsset(artifactId)
    if (!asset) fail(E.ARTIFACT_NOT_FOUND, '消息引用的产物不存在: ' + artifactId)
    if (asset.projectId !== scope.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '消息不能引用其他项目的产物: ' + artifactId)
    }
    if (ref.versionNo !== undefined && ref.versionNo !== null && ref.versionNo !== asset.versionNo) {
      fail(E.INVALID_INPUT, '消息引用的产物版本与当前记录不一致: ' + artifactId)
    }
    if (ref.sha256 !== undefined && ref.sha256 !== null && ref.sha256 !== asset.sha256) {
      fail(E.INVALID_INPUT, '消息引用的产物哈希与当前记录不一致: ' + artifactId)
    }
    let shareId: string | null = null
    if (ref.shareId !== undefined && ref.shareId !== null && String(ref.shareId).trim() !== '') {
      shareId = String(ref.shareId).trim()
      const share = getWorkerArtifactShare(store, shareId)
      if (!share) fail(E.SHARE_NOT_FOUND, '消息引用的共享不存在: ' + shareId)
      if (share.projectId !== scope.projectId) fail(E.CROSS_PROJECT_REFERENCE, '消息引用的共享属于其他项目')
    }
    const key = artifactId + '|' + asset.versionNo + '|' + asset.sha256 + '|' + (shareId ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ artifactId, versionNo: asset.versionNo, sha256: asset.sha256, shareId })
  }
  out.sort((a, b) =>
    (a.artifactId + '|' + (a.shareId ?? '')).localeCompare(b.artifactId + '|' + (b.shareId ?? ''))
  )
  return out
}

export function sendWorkerMessage(store: AdeStore, input: SendWorkerMessageInput): SendWorkerMessageResult {
  if (!input || typeof input !== 'object') fail(E.INVALID_INPUT, 'sendWorkerMessage 需要输入')
  const requestId = cleanText(input.requestId, 'requestId', { max: 256 })
  const source = requireWorkerScope(store, input.sourceScopeId)
  if (source.status === 'cancelled') fail(E.SCOPE_NOT_ACTIVE, '已取消的 Worker scope 不能发送消息')
  const kind: WorkerMessageKind = input.kind ?? 'request'
  if (!MESSAGE_KINDS.includes(kind)) fail(E.INVALID_INPUT, '未知消息类型: ' + String(kind))
  const messageVersion = input.messageVersion ?? 1
  if (!Number.isInteger(messageVersion) || messageVersion < 1) {
    fail(E.INVALID_INPUT, 'messageVersion 必须是正整数')
  }
  const question = cleanText(input.question, 'question', { max: 8192 })

  let targetScopeId: string | null = null
  let targetTaskId: string | null = null
  let targetWorkerId: string | null = null
  if (input.targetScopeId !== undefined && input.targetScopeId !== null) {
    const targetScope = requireWorkerScope(store, input.targetScopeId)
    if (targetScope.projectId !== source.projectId) {
      fail(E.CROSS_PROJECT_REFERENCE, '不能给其他项目的 Worker scope 发消息')
    }
    if (targetScope.orderId !== source.orderId) fail(E.INVALID_INPUT, '消息目标 scope 不在同一工单')
    if (input.targetTaskId !== undefined && input.targetTaskId !== null && input.targetTaskId !== targetScope.taskId) {
      fail(E.INVALID_INPUT, 'targetTaskId 与 targetScopeId 对应的任务不一致')
    }
    if (input.targetWorkerId !== undefined && input.targetWorkerId !== null && input.targetWorkerId !== targetScope.workerId) {
      fail(E.INVALID_INPUT, 'targetWorkerId 与 targetScopeId 对应的 worker 不一致')
    }
    targetScopeId = targetScope.id
    targetTaskId = targetScope.taskId
    targetWorkerId = targetScope.workerId
  } else {
    if (input.targetTaskId !== undefined && input.targetTaskId !== null) {
      const task = store.getTask(input.targetTaskId)
      if (!task) fail(E.INVALID_INPUT, '消息目标任务不存在: ' + String(input.targetTaskId))
      if (task.projectId !== source.projectId) {
        fail(E.CROSS_PROJECT_REFERENCE, '不能给其他项目的任务发消息')
      }
      const link = getWorkOrderTaskLink(store, task.id)
      if (!link || link.orderId !== source.orderId) fail(E.TASK_NOT_LINKED, '消息目标任务不在同一工单中')
      if (link.baselineVersion !== source.baselineVersion) {
        fail(E.BASELINE_VERSION_CONFLICT, '消息目标任务关联的基线版本与来源 scope 不一致')
      }
      targetTaskId = task.id
    }
    if (input.targetWorkerId !== undefined && input.targetWorkerId !== null) {
      targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId', { max: 256 })
    }
  }
  if (targetScopeId === null && targetTaskId === null && targetWorkerId === null) {
    fail(E.INVALID_INPUT, '协作消息必须有 targetScopeId、targetTaskId 或 targetWorkerId')
  }
  const artifactRefs = normalizeMessageArtifactRefs(store, source, input.artifactRefs)
  let replyToRequestId: string | null = null
  if (input.replyToRequestId !== undefined && input.replyToRequestId !== null) {
    replyToRequestId = cleanText(input.replyToRequestId, 'replyToRequestId', { max: 256 })
    const replyRow = store.db
      .prepare('SELECT id FROM collab_messages WHERE request_id = ?')
      .get(replyToRequestId) as SqlRow | undefined
    if (!replyRow) fail(E.INVALID_INPUT, 'replyToRequestId 指向的消息不存在')
  }
  const now = normalizeIso(input.now, 'now')
  const fingerprint = sha256Hex(
    stableStringify({
      kind,
      messageVersion,
      sourceScopeId: source.id,
      sourceTaskId: source.taskId,
      sourceWorkerId: source.workerId,
      targetScopeId,
      targetTaskId,
      targetWorkerId,
      orderId: source.orderId,
      baselineVersion: source.baselineVersion,
      question,
      artifactRefs,
      replyToRequestId
    })
  )

  return withTransaction(store, () => {
    const existingRow = store.db
      .prepare('SELECT * FROM collab_messages WHERE request_id = ?')
      .get(requestId) as SqlRow | undefined
    if (existingRow) {
      if (str(existingRow, 'fingerprint') === fingerprint) {
        return { message: messageFromRow(existingRow), inserted: false }
      }
      fail(E.MESSAGE_REQUEST_CONFLICT, '同一 requestId 的重复投递内容不同: ' + requestId, { requestId })
    }
    const seqRow = store.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM collab_messages WHERE order_id = ?')
      .get(source.orderId) as SqlRow | undefined
    const seq = Number(seqRow?.max_seq ?? 0) + 1
    const id = newId('wmsg')
    try {
      store.db
        .prepare(
          `INSERT INTO collab_messages (
            id, request_id, seq, project_id, order_id, kind, message_version,
            source_scope_id, source_task_id, source_worker_id,
            target_scope_id, target_task_id, target_worker_id,
            baseline_version, artifact_refs_json, question, status, result,
            result_json, reply_to_request_id, fingerprint, created_at, updated_at,
            read_at, read_by_scope_id, completed_at, completed_by_scope_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`
        )
        .run(
          id,
          requestId,
          seq,
          source.projectId,
          source.orderId,
          kind,
          messageVersion,
          source.id,
          source.taskId,
          source.workerId,
          targetScopeId,
          targetTaskId,
          targetWorkerId,
          source.baselineVersion,
          JSON.stringify(artifactRefs),
          question,
          replyToRequestId,
          fingerprint,
          now,
          now
        )
    } catch (error) {
      if (isUniqueError(error)) {
        const raced = store.db
          .prepare('SELECT * FROM collab_messages WHERE request_id = ?')
          .get(requestId) as SqlRow | undefined
        if (raced && str(raced, 'fingerprint') === fingerprint) {
          return { message: messageFromRow(raced), inserted: false }
        }
        if (raced) fail(E.MESSAGE_REQUEST_CONFLICT, '同一 requestId 的重复投递内容不同: ' + requestId, { requestId })
      }
      throw error
    }
    const row = store.db.prepare('SELECT * FROM collab_messages WHERE id = ?').get(id) as SqlRow
    return { message: messageFromRow(row), inserted: true }
  })
}

export function getWorkerMessage(store: AdeStore, messageId: string): WorkerMessage | null {
  const row = store.db.prepare('SELECT * FROM collab_messages WHERE id = ?').get(messageId) as SqlRow | undefined
  return row ? messageFromRow(row) : null
}

export function getWorkerMessageByRequestId(store: AdeStore, requestId: string): WorkerMessage | null {
  const row = store.db.prepare('SELECT * FROM collab_messages WHERE request_id = ?').get(requestId) as SqlRow | undefined
  return row ? messageFromRow(row) : null
}

export function listWorkerInbox(
  store: AdeStore,
  scopeId: string,
  options: { status?: WorkerMessageStatus } = {}
): WorkerMessage[] {
  const scope = requireWorkerScope(store, scopeId)
  const rows = store.db
    .prepare(
      `SELECT * FROM collab_messages
       WHERE order_id = ?
         AND (target_scope_id = ?
           OR (target_scope_id IS NULL AND target_task_id = ?)
           OR (target_scope_id IS NULL AND target_task_id IS NULL AND target_worker_id = ?))
       ORDER BY seq ASC, rowid ASC`
    )
    .all(scope.orderId, scope.id, scope.taskId, scope.workerId) as SqlRow[]
  const messages = rows.map(messageFromRow)
  return options.status ? messages.filter((message) => message.status === options.status) : messages
}

export interface WorkerMessageFilter {
  orderId?: string
  status?: WorkerMessageStatus
  kind?: WorkerMessageKind
  sourceScopeId?: string
  targetScopeId?: string
}

export function listWorkerMessages(store: AdeStore, filter: WorkerMessageFilter = {}): WorkerMessage[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.orderId !== undefined) { clauses.push('order_id = ?'); params.push(filter.orderId) }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status) }
  if (filter.kind !== undefined) { clauses.push('kind = ?'); params.push(filter.kind) }
  if (filter.sourceScopeId !== undefined) { clauses.push('source_scope_id = ?'); params.push(filter.sourceScopeId) }
  if (filter.targetScopeId !== undefined) { clauses.push('target_scope_id = ?'); params.push(filter.targetScopeId) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare('SELECT * FROM collab_messages' + where + ' ORDER BY seq ASC, rowid ASC')
    .all(...params) as SqlRow[]
  return rows.map(messageFromRow)
}

export function markWorkerMessageRead(
  store: AdeStore,
  input: { messageId: string; scopeId: string; now?: string }
): { message: WorkerMessage; changed: boolean } {
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM collab_messages WHERE id = ?').get(input.messageId) as SqlRow | undefined
    if (!row) fail(E.MESSAGE_NOT_FOUND, '协作消息不存在: ' + String(input.messageId))
    const message = messageFromRow(row)
    const scope = requireWorkerScope(store, input.scopeId)
    if (!isMessageTargetedAtScope(message, scope)) fail(E.MESSAGE_FORBIDDEN, '该消息不发送给此 Worker scope')
    if (message.status === 'unread') {
      store.db
        .prepare("UPDATE collab_messages SET status = 'read', read_at = ?, read_by_scope_id = ?, updated_at = ? WHERE id = ? AND status = 'unread'")
        .run(now, scope.id, now, message.id)
      return { message: getWorkerMessage(store, message.id)!, changed: true }
    }
    return { message, changed: false }
  })
}

export function completeWorkerMessage(
  store: AdeStore,
  input: { messageId: string; scopeId: string; result: string; resultJson?: unknown; now?: string }
): { message: WorkerMessage; completed: boolean } {
  const result = cleanText(input.result, 'result', { max: 16384 })
  const now = normalizeIso(input.now, 'now')
  return withTransaction(store, () => {
    const row = store.db.prepare('SELECT * FROM collab_messages WHERE id = ?').get(input.messageId) as SqlRow | undefined
    if (!row) fail(E.MESSAGE_NOT_FOUND, '协作消息不存在: ' + String(input.messageId))
    const message = messageFromRow(row)
    const scope = requireWorkerScope(store, input.scopeId)
    if (!isMessageTargetedAtScope(message, scope)) fail(E.MESSAGE_FORBIDDEN, '该消息不发送给此 Worker scope')
    if (message.status === 'cancelled') fail(E.MESSAGE_STATE_CONFLICT, '已取消的消息不能提交处理结果')
    const nextResultJson = input.resultJson === undefined ? null : JSON.stringify(input.resultJson)
    if (message.status === 'completed') {
      const sameJson = JSON.stringify(message.resultJson) === JSON.stringify(input.resultJson === undefined ? null : input.resultJson)
      if (message.result === result && sameJson) return { message, completed: false }
      fail(E.MESSAGE_ALREADY_COMPLETED, '该协作消息已经处理完成，不能改写结果')
    }
    store.db
      .prepare(
        `UPDATE collab_messages
         SET status = 'completed', result = ?, result_json = ?,
             completed_at = ?, completed_by_scope_id = ?,
             read_at = COALESCE(read_at, ?), read_by_scope_id = COALESCE(read_by_scope_id, ?),
             updated_at = ?
         WHERE id = ? AND status IN ('unread', 'read')`
      )
      .run(result, nextResultJson, now, scope.id, now, scope.id, now, message.id)
    return { message: getWorkerMessage(store, message.id)!, completed: true }
  })
}

// ==================== 汇总（未读 / 过期可见） ====================

function remainingBudgetFor(scope: WorkerScope): WorkerScopeBudget {
  const out: WorkerScopeBudget = {
    maxCostUsd: null,
    maxModelCalls: null,
    maxToolActions: null,
    maxWallClockMs: null
  }
  for (const key of USAGE_KEYS) {
    const limit = scope.budget[WORKER_BUDGET_LIMIT_KEYS[key]]
    if (limit !== null) out[WORKER_BUDGET_LIMIT_KEYS[key]] = Math.max(0, limit - scope.usage[key])
  }
  return out
}

export function getWorkerCollaborationOverview(store: AdeStore, scopeId: string): WorkerCollaborationOverview {
  const scope = requireWorkerScope(store, scopeId)
  const inbox = listWorkerInbox(store, scopeId)
  const unreadMessages = inbox.filter((message) => message.status === 'unread')
  const reads = listWorkerArtifactReads(store, { readerScopeId: scopeId })
  const activeShares = listWorkerArtifactShares(store, { targetTaskId: scope.taskId, state: 'active' })
  const activeLeases = listWorkerResourceLeases(store, { scopeId, status: 'held' })
  return {
    scope,
    unreadMessages,
    unreadCount: unreadMessages.length,
    staleReads: reads.filter((read) => read.currentStatus === 'stale'),
    revokedReads: reads.filter((read) => read.currentStatus === 'revoked'),
    activeShares,
    activeLeases,
    remainingBudget: remainingBudgetFor(scope)
  }
}
