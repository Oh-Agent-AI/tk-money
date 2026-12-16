/**
 * HC-08 / V1.4 R2 §11：浏览器研究来源授权的宿主存储。
 *
 * 为避免本轮引入新的数据库迁移，结构化授权记录保存在既有的 app_settings（key/value）中：
 * 每个项目一个 JSON 文档，按项目隔离，关闭并重新打开数据库后仍可读取与复验。
 * 授权只能由宿主调用这些函数登记；模型、网页内容与执行契约里的 allowedOrigins 都不能直接写入。
 *
 * 候选发现（submitBrowserSourceCandidate）只写入 pending：它不授予任何访问权限。
 * 只有 CEO 显式决定（decideBrowserSourceAuthorization）后，记录才是 active。
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import {
  activeBrowserSourceOrigins,
  browserSourceAuthorizationAppliesTo,
  browserSourceAuthorizationDisplayState,
  BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS,
  type BrowserSourceAuthorization,
  type BrowserSourceAuthorizationSource,
  type BrowserSourceCandidateDiscoveryResult,
  type BrowserSourceRequesterKind
} from '../../shared/browser-source-authorization'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export { BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS }

const STORAGE_PREFIX = 'browserSourceAuthorizations.v1:'
const STATUS_VALUES: readonly string[] = ['pending', 'active', 'rejected', 'revoked']

function storageKey(projectId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(projectId)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 读取时补齐旧记录缺失的审计字段，并将未知/损坏状态按不可授权处理（fail closed）。 */
function normalizeStoredAuthorization(raw: unknown, projectId: string): BrowserSourceAuthorization | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || raw.projectId !== projectId) return null
  if (!Array.isArray(raw.origins) || !raw.origins.every((origin) => typeof origin === 'string')) return null
  if (typeof raw.purpose !== 'string' || typeof raw.expiresAt !== 'string') return null
  if (typeof raw.status !== 'string' || !STATUS_VALUES.includes(raw.status)) return null
  const basis = raw.basis === 'ceo_request' ? 'ceo_request' : 'ceo_approval'
  const sourceRaw = raw.source
  const source: BrowserSourceAuthorizationSource =
    sourceRaw === 'ceo_prompt' || sourceRaw === 'candidate_discovery' || sourceRaw === 'ceo_grant'
      ? sourceRaw
      : basis === 'ceo_request'
        ? 'ceo_prompt'
        : raw.requestedBy === 'ceo'
          ? 'ceo_grant'
          : 'candidate_discovery'
  const revision = Number.isInteger(raw.revision) && (raw.revision as number) > 0 ? (raw.revision as number) : 1
  return {
    ...(raw as unknown as BrowserSourceAuthorization),
    taskId: typeof raw.taskId === 'string' ? raw.taskId : null,
    basis,
    revision,
    source,
    requestedBy: typeof raw.requestedBy === 'string' ? raw.requestedBy : 'unknown',
    requestedAt: typeof raw.requestedAt === 'string' ? raw.requestedAt : '',
    decidedBy: typeof raw.decidedBy === 'string' ? raw.decidedBy : null,
    decidedAt: typeof raw.decidedAt === 'string' ? raw.decidedAt : null,
    revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
    revokedBy: typeof raw.revokedBy === 'string' ? raw.revokedBy : null,
    decisionNote: typeof raw.decisionNote === 'string' ? raw.decisionNote : null,
    evidenceRef: typeof raw.evidenceRef === 'string' ? raw.evidenceRef : null,
    evidenceHash: typeof raw.evidenceHash === 'string' ? raw.evidenceHash : null,
    requestReason: typeof raw.requestReason === 'string' ? raw.requestReason : null,
    revocationReason: typeof raw.revocationReason === 'string' ? raw.revocationReason : null
  }
}

function loadAuthorizations(store: AdeStore, projectId: string): BrowserSourceAuthorization[] {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(storageKey(projectId)) as SqlRow | undefined
  if (!row || typeof row.value !== 'string') return []
  try {
    const parsed = JSON.parse(row.value) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((entry) => normalizeStoredAuthorization(entry, projectId))
      .filter((entry): entry is BrowserSourceAuthorization => entry !== null)
  } catch {
    // 损坏的存储按没有授权处理（fail closed），不猜测或放宽。
    return []
  }
}

function saveAuthorizations(
  store: AdeStore,
  projectId: string,
  authorizations: BrowserSourceAuthorization[],
  now: string
): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(storageKey(projectId), JSON.stringify(authorizations), now)
}

function requireProject(store: AdeStore, projectId: string): void {
  if (!projectId) throw new Error('缺少 projectId')
  if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
}

function requirePurpose(purpose: string): string {
  const trimmed = String(purpose ?? '').trim()
  if (!trimmed) throw new Error('浏览器来源授权必须说明用途（purpose）')
  return trimmed.slice(0, 300)
}

function requireRequestReason(reason: string): string {
  const trimmed = String(reason ?? '').trim()
  if (!trimmed) throw new Error('浏览器来源候选必须说明申请理由（requestReason）')
  return trimmed.slice(0, 2000)
}

function requireDistinctOrigins(origins: readonly string[]): string[] {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error('浏览器来源授权至少需要一个公开来源 origin')
  }
  const normalized = normalizeResearchOrigins(origins)
  if (normalized.rejected.length > 0 || normalized.origins.length === 0) {
    const detail = normalized.rejected.map((item) => `${item.raw}（${item.reason}）`).join('；')
    throw new Error(`浏览器来源授权不合法：${detail || '至少需要一个公开来源 origin'}`)
  }
  return normalized.origins
}

function resolveExpiresAt(input: {
  now: Date
  expiresAt?: string
  ttlMs?: number
  fallbackExpiresAt?: string
}): string {
  if (input.expiresAt !== undefined) {
    const parsed = Date.parse(input.expiresAt)
    if (!Number.isFinite(parsed) || parsed <= input.now.getTime()) {
      throw new Error('浏览器来源授权的到期时间必须是晚于当前时间的有效 ISO 时间')
    }
    return new Date(parsed).toISOString()
  }
  if (input.ttlMs !== undefined) {
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new Error('浏览器来源授权的有效期必须是正数毫秒')
    }
    return new Date(input.now.getTime() + input.ttlMs).toISOString()
  }
  if (input.fallbackExpiresAt !== undefined) {
    const parsed = Date.parse(input.fallbackExpiresAt)
    if (!Number.isFinite(parsed) || parsed <= input.now.getTime()) {
      throw new Error('浏览器来源授权已过期，不能批准；请重新发起带有效期限的授权')
    }
    return new Date(parsed).toISOString()
  }
  return new Date(input.now.getTime() + BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS).toISOString()
}

function newAuthorizationId(): string {
  return `bsa_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

function requireTaskInProject(store: AdeStore, projectId: string, taskId: string | null | undefined): string | null {
  if (taskId === undefined || taskId === null) return null
  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) {
    throw new Error('浏览器来源授权的任务范围不属于当前项目')
  }
  return task.id
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function requireExpectedRevision(current: BrowserSourceAuthorization, expected: number | undefined): void {
  if (expected === undefined) return
  if (!Number.isInteger(expected) || expected < 1) {
    throw new Error('expectedRevision 必须是正整数')
  }
  if (current.revision !== expected) {
    throw new Error(
      `浏览器来源授权已被更新（期望 v${expected}，当前 v${current.revision}），请刷新后再决定`
    )
  }
}

// ---------------------------------------------------------------------------
// zod schemas：IPC 入口与宿主 API 共用，严格拒绝多余字段。
// ---------------------------------------------------------------------------

const projectIdSchema = z.string().trim().min(1, '缺少 projectId').max(200)
const authorizationIdSchema = z.string().trim().min(1, '缺少浏览器来源授权 ID').max(200)
const expectedRevisionSchema = z.number().int().positive()
const noteSchema = z.string().trim().max(1000).nullable().optional()

export const browserSourceProjectSchema = z.object({ projectId: projectIdSchema }).strict()

export const browserSourceCandidateSchema = z
  .object({
    projectId: projectIdSchema,
    origins: z.array(z.string().max(2048)).min(1, '至少需要一个公开来源 origin').max(20),
    purpose: z.string().trim().min(1, '必须说明用途').max(300),
    requestReason: z.string().trim().min(1, '必须说明申请理由').max(2000),
    expiresAt: z.string().trim().min(1).max(100).optional(),
    ttlMs: z.number().finite().int().positive().optional(),
    taskId: z.string().trim().min(1).max(200).nullable().optional(),
    requestedByKind: z.enum(['model', 'worker', 'operator']),
    requestedById: z.string().trim().max(120).nullable().optional(),
    evidenceRef: z.string().trim().max(500).nullable().optional(),
    evidenceText: z.string().max(10000).nullable().optional()
  })
  .strict()

export const browserSourceApproveSchema = z
  .object({
    projectId: projectIdSchema,
    authorizationId: authorizationIdSchema,
    expectedRevision: expectedRevisionSchema.optional(),
    note: noteSchema,
    expiresAt: z.string().trim().min(1).max(100).optional(),
    ttlMs: z.number().finite().int().positive().optional()
  })
  .strict()

export const browserSourceRejectSchema = z
  .object({
    projectId: projectIdSchema,
    authorizationId: authorizationIdSchema,
    expectedRevision: expectedRevisionSchema.optional(),
    note: noteSchema
  })
  .strict()

export const browserSourceRevokeSchema = z
  .object({
    projectId: projectIdSchema,
    authorizationId: authorizationIdSchema,
    expectedRevision: expectedRevisionSchema.optional(),
    reason: z.string().trim().max(1000).nullable().optional()
  })
  .strict()

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || 'input'}：${issue.message}`)
    .join('；')
}

export function parseBrowserSourceCandidateInput(raw: unknown) {
  const parsed = browserSourceCandidateSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`浏览器来源候选输入不合法：${zodMessage(parsed.error)}`)
  return parsed.data
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

export function listBrowserSourceAuthorizations(
  store: AdeStore,
  projectId: string
): BrowserSourceAuthorization[] {
  return loadAuthorizations(store, projectId)
}

export function listActiveBrowserSourceAuthorizations(
  store: AdeStore,
  projectId: string,
  now: Date = new Date()
): BrowserSourceAuthorization[] {
  return loadAuthorizations(store, projectId).filter(
    (authorization) => browserSourceAuthorizationDisplayState(authorization, now) === 'active'
  )
}

/** 待 CEO 决定且尚未到期的候选；过期候选不在此列表（仍可通过 list 读取审计记录）。 */
export function listBrowserSourceCandidates(
  store: AdeStore,
  projectId: string,
  now: Date = new Date()
): BrowserSourceAuthorization[] {
  return loadAuthorizations(store, projectId).filter(
    (authorization) => browserSourceAuthorizationDisplayState(authorization, now) === 'pending'
  )
}

/**
 * 校验/执行前查询：返回当前项目范围与可选任务范围共同覆盖的有效 origin。
 * 过期、待审批、被拒、被撤销、跨项目的授权一律不算。
 */
export function browserSourceOriginsAuthorizedFor(
  store: AdeStore,
  projectId: string,
  options: { taskId?: string | null; now?: Date } = {}
): Set<string> {
  return activeBrowserSourceOrigins(
    loadAuthorizations(store, projectId),
    projectId,
    options.now ?? new Date(),
    { taskId: options.taskId ?? null }
  )
}

// ---------------------------------------------------------------------------
// 候选发现：只产生 pending，不授予任何权限
// ---------------------------------------------------------------------------

/**
 * 模型 / Worker / 运营提交来源候选的宿主 API。
 *
 * - 入参经过 zod 严格校验；origin 由宿主规范化（非公开、环回、内网地址被拒）。
 * - 成功只写 pending；pending 不进入规划校验的 authorized origins。
 * - 同一项目/工单范围里已经有有效授权或待审批候选覆盖的 origin 会被去重，不新建记录。
 * - 到期时间必须晚于 now；evidenceHash 只由宿主对 evidenceText 计算，不接受调用方哈希。
 * - 审计字段 requestedBy / requestedAt / revision / source 由宿主写入。
 */
export function submitBrowserSourceCandidate(
  store: AdeStore,
  raw: unknown,
  options: { now?: Date } = {}
): BrowserSourceCandidateDiscoveryResult {
  const input = parseBrowserSourceCandidateInput(raw)
  requireProject(store, input.projectId)
  const origins = requireDistinctOrigins(input.origins)
  const purpose = requirePurpose(input.purpose)
  const requestReason = requireRequestReason(input.requestReason)
  const now = options.now ?? new Date()
  const taskId = requireTaskInProject(store, input.projectId, input.taskId ?? null)
  const expiresAt = resolveExpiresAt({ now, expiresAt: input.expiresAt, ttlMs: input.ttlMs })
  const evidenceText = typeof input.evidenceText === 'string' ? input.evidenceText.trim() : ''
  const evidenceHash = evidenceText ? sha256(evidenceText) : null
  const evidenceRef = (typeof input.evidenceRef === 'string' ? input.evidenceRef.trim() : '') ||
    (evidenceHash ? `candidate-evidence:${evidenceHash.slice(0, 16)}` : null)
  const requestedById = (input.requestedById ?? '').trim()
  const requestedBy = requestedById ? `${input.requestedByKind}:${requestedById}` : input.requestedByKind

  return withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    const scope = { taskId: taskId ?? null }
    const applicable = existing.filter((authorization) =>
      browserSourceAuthorizationAppliesTo(authorization, input.projectId, scope)
    )
    const active = applicable.filter(
      (authorization) => browserSourceAuthorizationDisplayState(authorization, now) === 'active'
    )
    const pending = applicable.filter(
      (authorization) => browserSourceAuthorizationDisplayState(authorization, now) === 'pending'
    )
    const covered = new Set<string>()
    for (const authorization of [...active, ...pending]) {
      for (const origin of authorization.origins) covered.add(origin)
    }
    const skippedOrigins = origins.filter((origin) => covered.has(origin))
    const remaining = origins.filter((origin) => !covered.has(origin))
    const existingAuthorizations = [...active, ...pending].filter((authorization) =>
      authorization.origins.some((origin) => skippedOrigins.includes(origin))
    )
    if (remaining.length === 0) {
      const message = active.length > 0
        ? `以下来源已在当前项目/工单范围内有效授权，无需重复提交：${skippedOrigins.join('、')}`
        : `以下来源已在待 CEO 审批的候选中，未重复创建：${skippedOrigins.join('、')}`
      return {
        created: false,
        candidate: null,
        skippedOrigins,
        existingAuthorizations,
        message
      }
    }

    const authorization: BrowserSourceAuthorization = {
      id: newAuthorizationId(),
      projectId: input.projectId,
      taskId,
      origins: remaining,
      purpose,
      status: 'pending',
      basis: 'ceo_approval',
      requestedBy,
      requestedAt: now.toISOString(),
      decidedBy: null,
      decidedAt: null,
      expiresAt,
      revokedAt: null,
      revokedBy: null,
      decisionNote: null,
      evidenceRef,
      evidenceHash,
      revision: 1,
      source: 'candidate_discovery',
      requestReason,
      revocationReason: null
    }
    saveAuthorizations(store, input.projectId, [...existing, authorization], nowIso())
    store.recordActivity({
      projectId: input.projectId,
      taskId,
      actor: requestedBy,
      action: 'browser_source.candidate_submitted',
      eventType: 'browser_source_candidate_submitted',
      decision: 'needs_you',
      reason: `提交浏览器来源候选（待 CEO 审批）：${remaining.join('、')}`,
      after: {
        authorizationId: authorization.id,
        origins: remaining,
        purpose,
        requestReason,
        expiresAt,
        requestedByKind: input.requestedByKind,
        evidenceRef,
        evidenceHash,
        revision: authorization.revision
      }
    })
    const message = skippedOrigins.length > 0
      ? `已提交待 CEO 审批的来源候选：${remaining.join('、')}；已有授权/候选被去重：${skippedOrigins.join('、')}`
      : `已提交待 CEO 审批的来源候选：${remaining.join('、')}`
    return {
      created: true,
      candidate: authorization,
      skippedOrigins,
      existingAuthorizations,
      message
    }
  })
}

export interface ProposeBrowserSourceAuthorizationInput {
  projectId: string
  origins: readonly string[]
  purpose: string
  requestedBy?: string
  taskId?: string | null
  expiresAt?: string
  ttlMs?: number
  evidenceRef?: string | null
  evidenceText?: string | null
  requestReason?: string
  now?: Date
}

/**
 * 登记一项待 CEO 决定的新来源提案（兼容旧入口；内部走 submitBrowserSourceCandidate）。
 * pending 状态不授权访问；必须由 decideBrowserSourceAuthorization 以 CEO 决定转为 active。
 */
export function proposeBrowserSourceAuthorization(
  store: AdeStore,
  input: ProposeBrowserSourceAuthorizationInput
): BrowserSourceAuthorization {
  const rawRequester = String(input.requestedBy ?? 'model').trim() || 'model'
  const [kindPart, ...rest] = rawRequester.split(':')
  const requestedByKind: BrowserSourceRequesterKind =
    kindPart === 'worker' || kindPart === 'operator' ? kindPart : 'model'
  const requestedById = rest.join(':').trim() || (kindPart === requestedByKind ? '' : kindPart)
  const result = submitBrowserSourceCandidate(store, {
    projectId: input.projectId,
    origins: [...input.origins],
    purpose: input.purpose,
    requestReason: input.requestReason ?? '模型或工作人员提出的浏览器研究来源候选',
    taskId: input.taskId ?? null,
    expiresAt: input.expiresAt,
    ttlMs: input.ttlMs,
    requestedByKind,
    requestedById: requestedById || null,
    evidenceRef: input.evidenceRef ?? null,
    evidenceText: input.evidenceText ?? null
  })
  if (result.candidate) return result.candidate
  const pending = result.existingAuthorizations.find((authorization) => authorization.status === 'pending')
  if (pending) return pending
  throw new Error(
    `浏览器来源已在当前范围有效授权，无需再次提议：${result.skippedOrigins.join('、')}`
  )
}

// ---------------------------------------------------------------------------
// CEO 的明确决定：approve / reject / revoke
// ---------------------------------------------------------------------------

export interface DecideBrowserSourceAuthorizationInput {
  authorizationId: string
  projectId: string
  decision: 'approve' | 'reject'
  /** 只能由宿主代表 CEO 传入；模型工具、网页内容与运行中的 Worker 不能调用该决定。 */
  decidedBy: 'ceo'
  note?: string | null
  expiresAt?: string
  ttlMs?: number
  expectedRevision?: number
  now?: Date
}

export function decideBrowserSourceAuthorization(
  store: AdeStore,
  input: DecideBrowserSourceAuthorizationInput
): BrowserSourceAuthorization {
  if (input.decidedBy !== 'ceo') throw new Error('只有 CEO 可以决定浏览器来源授权')
  if (input.decision !== 'approve' && input.decision !== 'reject') {
    throw new Error('浏览器来源授权决定只能是 approve 或 reject')
  }
  requireProject(store, input.projectId)
  const now = input.now ?? new Date()
  return withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    const index = existing.findIndex((authorization) => authorization.id === input.authorizationId)
    if (index < 0) throw new Error(`浏览器来源授权不存在：${input.authorizationId}`)
    const current = existing[index]
    requireExpectedRevision(current, input.expectedRevision)
    if (current.status !== 'pending') {
      throw new Error(`浏览器来源授权 ${current.id} 已决定（${current.status}），不能再重复审批`)
    }
    let expiresAt = current.expiresAt
    if (input.decision === 'approve') {
      // 候选过期后不能靠批准“复活”：必须由 CEO 重新发起一份带新期限的候选。
      const currentExpires = Date.parse(current.expiresAt)
      if (!Number.isFinite(currentExpires) || currentExpires <= now.getTime()) {
        throw new Error('候选来源已过期，不能批准；请重新提交带有效期限的来源候选')
      }
      expiresAt = resolveExpiresAt({
        now,
        expiresAt: input.expiresAt,
        ttlMs: input.ttlMs,
        fallbackExpiresAt: current.expiresAt
      })
    }
    const updated: BrowserSourceAuthorization = {
      ...current,
      status: input.decision === 'approve' ? 'active' : 'rejected',
      decidedBy: input.decidedBy,
      decidedAt: now.toISOString(),
      expiresAt,
      decisionNote: input.note?.trim() ? input.note.trim() : null,
      revision: current.revision + 1
    }
    const next = [...existing]
    next[index] = updated
    saveAuthorizations(store, input.projectId, next, nowIso())
    store.recordActivity({
      projectId: input.projectId,
      taskId: current.taskId,
      actor: 'ceo',
      action: input.decision === 'approve'
        ? 'browser_source.authorization_approved'
        : 'browser_source.authorization_rejected',
      eventType: input.decision === 'approve'
        ? 'browser_source_authorization_approved'
        : 'browser_source_authorization_rejected',
      decision: input.decision === 'approve' ? 'allowed' : 'blocked',
      reason: input.note?.trim() || (input.decision === 'approve'
        ? `CEO 明确批准浏览器来源：${current.origins.join('、')}`
        : `CEO 拒绝浏览器来源候选：${current.origins.join('、')}`),
      before: { status: current.status, revision: current.revision },
      after: {
        authorizationId: updated.id,
        status: updated.status,
        revision: updated.revision,
        decidedBy: updated.decidedBy,
        decidedAt: updated.decidedAt,
        expiresAt: updated.expiresAt,
        source: updated.source
      }
    })
    return updated
  })
}

export interface GrantBrowserSourceAuthorizationInput {
  projectId: string
  origins: readonly string[]
  purpose: string
  /** 显式 CEO 授权时由调用方给出；省略则使用默认有效期。 */
  expiresAt?: string
  ttlMs?: number
  taskId?: string | null
  requestedBy?: string
  evidenceRef?: string | null
  evidenceHash?: string | null
  note?: string | null
  now?: Date
}

/**
 * 获准搜索发现候选域名后，由宿主在 CEO 明确同意时登记有效授权。
 * 此函数是宿主管理接口，不是模型可调用的工具；模型只能提交待审批提案。
 */
export function grantBrowserSourceAuthorization(
  store: AdeStore,
  input: GrantBrowserSourceAuthorizationInput
): BrowserSourceAuthorization {
  requireProject(store, input.projectId)
  const origins = requireDistinctOrigins(input.origins)
  const purpose = requirePurpose(input.purpose)
  const now = input.now ?? new Date()
  const expiresAt = resolveExpiresAt({ now, expiresAt: input.expiresAt, ttlMs: input.ttlMs })
  const taskId = requireTaskInProject(store, input.projectId, input.taskId)
  const authorization: BrowserSourceAuthorization = {
    id: newAuthorizationId(),
    projectId: input.projectId,
    taskId,
    origins,
    purpose,
    status: 'active',
    basis: 'ceo_approval',
    requestedBy: String(input.requestedBy ?? 'ceo').trim() || 'ceo',
    requestedAt: now.toISOString(),
    decidedBy: 'ceo',
    decidedAt: now.toISOString(),
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    decisionNote: input.note?.trim() ? input.note.trim() : 'CEO 显式批准的浏览器研究来源',
    evidenceRef: input.evidenceRef ?? null,
    evidenceHash: input.evidenceHash ?? null,
    revision: 1,
    source: 'ceo_grant',
    requestReason: null,
    revocationReason: null
  }
  withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    saveAuthorizations(store, input.projectId, [...existing, authorization], nowIso())
    store.recordActivity({
      projectId: input.projectId,
      taskId,
      actor: 'ceo',
      action: 'browser_source.authorization_granted',
      eventType: 'browser_source_authorization_granted',
      decision: 'allowed',
      reason: `CEO 显式授予浏览器来源：${origins.join('、')}`,
      after: { authorizationId: authorization.id, origins, purpose, expiresAt }
    })
  })
  return authorization
}

export interface RevokeBrowserSourceAuthorizationInput {
  authorizationId: string
  projectId: string
  revokedBy: 'ceo'
  reason?: string | null
  expectedRevision?: number
  now?: Date
}

export function revokeBrowserSourceAuthorization(
  store: AdeStore,
  input: RevokeBrowserSourceAuthorizationInput
): BrowserSourceAuthorization {
  if (input.revokedBy !== 'ceo') throw new Error('只有 CEO 可以撤销浏览器来源授权')
  requireProject(store, input.projectId)
  const now = input.now ?? new Date()
  return withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    const index = existing.findIndex((authorization) => authorization.id === input.authorizationId)
    if (index < 0) throw new Error(`浏览器来源授权不存在：${input.authorizationId}`)
    const current = existing[index]
    requireExpectedRevision(current, input.expectedRevision)
    if (current.status === 'revoked') return current
    if (current.status !== 'active') {
      throw new Error(`只有有效授权可以撤销（当前状态：${current.status}）`)
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    const updated: BrowserSourceAuthorization = {
      ...current,
      status: 'revoked',
      revokedAt: now.toISOString(),
      revokedBy: input.revokedBy,
      revocationReason: reason || null,
      revision: current.revision + 1
    }
    const next = [...existing]
    next[index] = updated
    saveAuthorizations(store, input.projectId, next, nowIso())
    store.recordActivity({
      projectId: input.projectId,
      taskId: current.taskId,
      actor: 'ceo',
      action: 'browser_source.authorization_revoked',
      eventType: 'browser_source_authorization_revoked',
      decision: 'allowed',
      reason: reason || `CEO 撤销浏览器来源授权：${current.origins.join('、')}`,
      before: { status: current.status, revision: current.revision, expiresAt: current.expiresAt },
      after: {
        authorizationId: current.id,
        status: updated.status,
        revision: updated.revision,
        revokedBy: updated.revokedBy,
        revokedAt: updated.revokedAt,
        revocationReason: updated.revocationReason
      }
    })
    return updated
  })
}
