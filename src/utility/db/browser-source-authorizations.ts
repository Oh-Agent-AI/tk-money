/**
 * HC-08 / V1.4 R2 §11：浏览器研究来源授权的宿主存储。
 *
 * 为避免本轮引入新的数据库迁移，结构化授权记录保存在既有的 app_settings（key/value）中：
 * 每个项目一个 JSON 文档，按项目隔离，关闭并重新打开数据库后仍可读取与复验。
 * 授权只能由宿主调用这些函数登记；模型、网页内容与执行契约里的 allowedOrigins 都不能直接写入。
 */
import { createHash, randomUUID } from 'node:crypto'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import {
  activeBrowserSourceOrigins,
  browserOriginsInRequest,
  isBrowserSourceAuthorizationActive,
  type BrowserSourceAuthorization
} from '../../shared/browser-source-authorization'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

const STORAGE_PREFIX = 'browserSourceAuthorizations.v1:'
/** 默认有效期：CEO 原话明确给出的来源保留 7 天；候选来源审批可显式覆盖。 */
export const BROWSER_SOURCE_AUTHORIZATION_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

function storageKey(projectId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(projectId)}`
}

function loadAuthorizations(store: AdeStore, projectId: string): BrowserSourceAuthorization[] {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(storageKey(projectId)) as SqlRow | undefined
  if (!row || typeof row.value !== 'string') return []
  try {
    const parsed = JSON.parse(row.value) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is BrowserSourceAuthorization => {
      if (!entry || typeof entry !== 'object') return false
      const record = entry as Record<string, unknown>
      return typeof record.id === 'string' &&
        record.projectId === projectId &&
        Array.isArray(record.origins) &&
        record.origins.every((origin) => typeof origin === 'string') &&
        typeof record.purpose === 'string' &&
        typeof record.status === 'string' &&
        typeof record.expiresAt === 'string'
    })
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
  if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
}

function requirePurpose(purpose: string): string {
  const trimmed = String(purpose ?? '').trim()
  if (!trimmed) throw new Error('浏览器来源授权必须说明用途（purpose）')
  return trimmed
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
  return loadAuthorizations(store, projectId).filter((authorization) =>
    isBrowserSourceAuthorizationActive(authorization, now))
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

export interface CeoPromptSourceAuthorizationInput {
  projectId: string
  /** CEO 本轮明确授权的原文；网页内容、事件上下文和模型输出不得传入这里。 */
  text: string
  purpose: string
  /** 只登记本次计划实际用到的来源；省略时登记原文里所有合法公开来源。 */
  onlyOrigins?: readonly string[]
  now?: Date
  ttlMs?: number
  taskId?: string | null
}

/**
 * 把 CEO 本轮原话里明确给出的公开来源登记为结构化授权。
 * 只在预览通过全部校验后由入口调用，因此被拒绝的提案不会留下授权记录。
 * 同一来源仍有效时不重复登记；旧记录不会自动延长或恢复，CEO 再次明确要求时才会产生新记录。
 */
export function ensureBrowserSourceAuthorizationsFromCeoPrompt(
  store: AdeStore,
  input: CeoPromptSourceAuthorizationInput
): BrowserSourceAuthorization[] {
  requireProject(store, input.projectId)
  const origins = browserOriginsInRequest(input.text)
  const requestedOrigins = input.onlyOrigins === undefined ? [...origins] : [...input.onlyOrigins].filter((origin) => origins.has(origin))
  if (requestedOrigins.length === 0) return []
  const normalized = normalizeResearchOrigins(requestedOrigins)
  if (normalized.origins.length === 0) return []
  const purpose = requirePurpose(input.purpose)
  const now = input.now ?? new Date()
  const taskId = requireTaskInProject(store, input.projectId, input.taskId)
  const expiresAt = resolveExpiresAt({ now, ttlMs: input.ttlMs })
  const evidenceHash = createHash('sha256').update(String(input.text ?? ''), 'utf8').digest('hex')
  const evidenceRef = `ceo-message:${evidenceHash.slice(0, 16)}`

  return withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    const alreadyActive = activeBrowserSourceOrigins(existing, input.projectId, now, {
      taskId: taskId ?? null
    })
    const pendingOrigins = normalized.origins.filter((origin) => !alreadyActive.has(origin))
    if (pendingOrigins.length === 0) return []
    const authorization: BrowserSourceAuthorization = {
      id: newAuthorizationId(),
      projectId: input.projectId,
      taskId,
      origins: pendingOrigins,
      purpose,
      status: 'active',
      basis: 'ceo_request',
      requestedBy: 'ceo',
      requestedAt: now.toISOString(),
      decidedBy: 'ceo',
      decidedAt: now.toISOString(),
      expiresAt,
      revokedAt: null,
      revokedBy: null,
      decisionNote: 'CEO 原话明确给出的公开来源；宿主登记，并非模型或网页自行授权',
      evidenceRef,
      evidenceHash
    }
    saveAuthorizations(store, input.projectId, [...existing, authorization], nowIso())
    return [authorization]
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
  now?: Date
}

/**
 * 登记一项待 CEO 决定的新来源提案（例如受控搜索发现的候选域名）。
 * pending 状态不授权访问；必须由 decideBrowserSourceAuthorization 以 CEO 决定转为 active。
 */
export function proposeBrowserSourceAuthorization(
  store: AdeStore,
  input: ProposeBrowserSourceAuthorizationInput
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
    status: 'pending',
    basis: 'ceo_approval',
    requestedBy: String(input.requestedBy ?? 'model').trim() || 'model',
    requestedAt: now.toISOString(),
    decidedBy: null,
    decidedAt: null,
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    decisionNote: null,
    evidenceRef: input.evidenceRef ?? null,
    evidenceHash: null
  }
  withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    saveAuthorizations(store, input.projectId, [...existing, authorization], nowIso())
  })
  return authorization
}

export interface DecideBrowserSourceAuthorizationInput {
  authorizationId: string
  projectId: string
  decision: 'approve' | 'reject'
  /** 只能由宿主代表 CEO 传入；模型工具、网页内容与运行中的 Worker 不能调用该决定。 */
  decidedBy: 'ceo'
  note?: string | null
  expiresAt?: string
  ttlMs?: number
  now?: Date
}

export function decideBrowserSourceAuthorization(
  store: AdeStore,
  input: DecideBrowserSourceAuthorizationInput
): BrowserSourceAuthorization {
  if (input.decidedBy !== 'ceo') throw new Error('只有 CEO 可以决定浏览器来源授权')
  requireProject(store, input.projectId)
  const now = input.now ?? new Date()
  return withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    const index = existing.findIndex((authorization) => authorization.id === input.authorizationId)
    if (index < 0) throw new Error(`浏览器来源授权不存在：${input.authorizationId}`)
    const current = existing[index]
    if (current.status !== 'pending') {
      throw new Error(`浏览器来源授权 ${current.id} 已决定（${current.status}），不能再重复审批`)
    }
    let expiresAt = current.expiresAt
    if (input.decision === 'approve') {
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
      decisionNote: input.note?.trim() ? input.note.trim() : null
    }
    const next = [...existing]
    next[index] = updated
    saveAuthorizations(store, input.projectId, next, nowIso())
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
    evidenceHash: input.evidenceHash ?? null
  }
  withTransaction(store, () => {
    const existing = loadAuthorizations(store, input.projectId)
    saveAuthorizations(store, input.projectId, [...existing, authorization], nowIso())
  })
  return authorization
}

export interface RevokeBrowserSourceAuthorizationInput {
  authorizationId: string
  projectId: string
  revokedBy: 'ceo'
  reason?: string | null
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
    if (current.status === 'revoked') return current
    const updated: BrowserSourceAuthorization = {
      ...current,
      status: 'revoked',
      revokedAt: now.toISOString(),
      revokedBy: input.revokedBy,
      decisionNote: input.reason?.trim() ? input.reason.trim() : current.decisionNote
    }
    const next = [...existing]
    next[index] = updated
    saveAuthorizations(store, input.projectId, next, nowIso())
    return updated
  })
}
