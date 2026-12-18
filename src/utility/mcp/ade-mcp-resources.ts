import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentSession } from '../../shared/contracts'
import { pathWithinWorkspaceRoot } from '../../shared/execution-authorization'
import type { WorkerScope } from '../../shared/worker-collaboration-contracts'
import type { AdeStore } from '../db/store'
import {
  claimWorkerResourceLease,
  getWorkerResourceLease,
  getWorkerScopeStopBlockReason,
  listWorkerScopes,
  renewWorkerResourceLease
} from '../db/worker-collaboration'

/**
 * REL-05: host-side workspace path confinement and resource lease bookkeeping
 * for native session ADE MCP tool calls.
 *
 * - Path checks reject lexical escapes and symlink / junction escapes using
 *   realpath on the nearest existing ancestor and the target itself.
 * - File-write leases reuse collab_resource_leases (file_write kind) through
 *   worker-collaboration; every write asserts token + fence + expiry and renews
 *   with a bounded total lifetime so long tasks cannot renew forever.
 */

export interface ConfinedWorkspacePath {
  ok: true
  realRoot: string
  absolutePath: string
  relativePath: string
  existed: boolean
}

export interface ConfinedWorkspacePathDenied {
  ok: false
  code: 'path_outside' | 'symlink_escape' | 'workspace_missing' | 'not_a_file' | 'invalid_path'
  reason: string
}

const DEFAULT_LEASE_TTL_MS = 5 * 60_000
export const REL05_LEASE_TTL_MS = DEFAULT_LEASE_TTL_MS
export const REL05_LEASE_MAX_LIFETIME_MS = 30 * 60_000

function normalizeRelative(root: string, candidate: string): string | null {
  const rel = relative(root, candidate)
  if (!rel || rel === '.' || rel === '..') return null
  if (isAbsolute(rel) || rel.startsWith('..' + sep) || rel.startsWith('../')) return null
  return rel
}

function comparablePath(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function pathWithinRealRoot(root: string, candidate: string): boolean {
  if (comparablePath(root) === comparablePath(candidate)) return true
  const rel = relative(comparablePath(root), comparablePath(candidate))
  if (!rel || rel === '.') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith('../')
}

/**
 * Resolve a requested path inside a host-bound workspace root.
 * Lexical traversal, absolute paths outside the root, and symlink/junction
 * escapes are rejected. For new files the parent chain is resolved through the
 * nearest existing real ancestor so the returned path cannot traverse a link
 * that points outside the root.
 */
export function resolveConfinedWorkspacePath(input: {
  root: string | null | undefined
  requestedPath: string | null | undefined
  mustExist?: boolean
}): ConfinedWorkspacePath | ConfinedWorkspacePathDenied {
  const rootInput = typeof input.root === 'string' ? input.root.trim() : ''
  if (!rootInput) return { ok: false, code: 'workspace_missing', reason: '缺少宿主绑定的工作目录' }
  const requested = typeof input.requestedPath === 'string' ? input.requestedPath.trim() : ''
  if (!requested || requested.includes(String.fromCharCode(0))) {
    return { ok: false, code: 'invalid_path', reason: '路径为空或包含非法字符' }
  }
  let realRoot: string
  try {
    realRoot = realpathSync.native(rootInput)
    if (!statSync(realRoot).isDirectory()) {
      return { ok: false, code: 'workspace_missing', reason: '宿主工作目录不是目录' }
    }
  } catch {
    return { ok: false, code: 'workspace_missing', reason: '宿主工作目录不存在' }
  }
  const lexical = isAbsolute(requested) ? resolve(requested) : resolve(realRoot, requested)
  if (!pathWithinWorkspaceRoot(realRoot, lexical)) {
    return { ok: false, code: 'path_outside', reason: '路径越出当前授权工作目录' }
  }
  let probe = lexical
  const tail: string[] = []
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    tail.unshift(basename(probe))
    probe = parent
  }
  if (!existsSync(probe)) {
    return { ok: false, code: 'workspace_missing', reason: '目标没有可解析的已存在祖先目录' }
  }
  let realProbe: string
  try {
    realProbe = realpathSync.native(probe)
  } catch {
    return { ok: false, code: 'symlink_escape', reason: '目标路径无法解析真实地址' }
  }
  if (!pathWithinRealRoot(realRoot, realProbe)) {
    return { ok: false, code: 'symlink_escape', reason: '目标真实地址越出当前授权工作目录（符号链接/联接逃逸）' }
  }
  const absolutePath = tail.length > 0 ? join(realProbe, ...tail) : realProbe
  if (!pathWithinRealRoot(realRoot, absolutePath)) {
    return { ok: false, code: 'symlink_escape', reason: '目标真实地址越出当前授权工作目录' }
  }
  const rel = normalizeRelative(realRoot, absolutePath)
  if (!rel) {
    return { ok: false, code: 'invalid_path', reason: '不能把工作目录根本身当作文件路径' }
  }
  let existed = false
  let finalPath = absolutePath
  if (existsSync(absolutePath)) {
    existed = true
    let realTarget: string
    try {
      realTarget = realpathSync.native(absolutePath)
    } catch {
      return { ok: false, code: 'symlink_escape', reason: '目标路径无法解析真实地址' }
    }
    if (!pathWithinRealRoot(realRoot, realTarget)) {
      return { ok: false, code: 'symlink_escape', reason: '目标真实地址越出当前授权工作目录' }
    }
    const st = lstatSync(realTarget)
    if (!st.isFile()) {
      return { ok: false, code: 'not_a_file', reason: '目标不是普通文件' }
    }
    finalPath = realTarget
  } else if (input.mustExist === true) {
    return { ok: false, code: 'not_a_file', reason: '目标文件不存在' }
  }
  const finalRelative = normalizeRelative(realRoot, finalPath)
  if (!finalRelative) {
    return { ok: false, code: 'invalid_path', reason: '目标路径不在当前授权工作目录内' }
  }
  return {
    ok: true,
    realRoot,
    absolutePath: finalPath,
    relativePath: finalRelative.split(sep).join('/'),
    existed
  }
}

/** Host-bound WorkerScope for the active business Run of this session, if any. */
export function resolveSessionWorkerScope(
  store: AdeStore,
  session: AgentSession,
  runId: string | null | undefined
): WorkerScope | null {
  if (!runId) return null
  const link = store.getAgentSessionRunLink(runId)
  if (!link || link.sessionId !== session.id) return null
  const scopes = listWorkerScopes(store, { taskId: link.taskId, projectId: session.projectId })
    .filter((scope) => scope.runId === runId && scope.taskId === link.taskId)
  return scopes.find((scope) => scope.status === 'active') ?? null
}

export interface FileWriteLeaseView {
  leaseId: string
  leaseToken: string
  fence: number
  resourceKey: string
  scopeId: string
  expiresAt: string
}

export type FileWriteLeaseResult =
  | { ok: true; lease: FileWriteLeaseView; renewed: boolean }
  | { ok: false; code: string; reason: string; holder?: unknown }

interface LeaseEntry {
  scopeId: string
  resourceKey: string
  leaseId: string
  leaseToken: string
  fence: number
  acquiredAtMs: number
  lostReason: string | null
}

function entryKey(sessionId: string, scopeId: string, resourceKey: string): string {
  return sessionId + '::' + scopeId + '::' + resourceKey
}

/**
 * Per-session file_write lease registry. The first write claims the existing
 * collab_resource_leases file_write row for this WorkerScope; later calls
 * assert the same token + fence and renew with a bounded total lifetime. Once
 * a tracked lease is lost/expired/taken over, this session stays blocked for
 * that resource instead of silently re-claiming a new fence.
 */
export class AdeMcpLeaseRegistry {
  private readonly ttlMs: number
  private readonly maxLifetimeMs: number
  private readonly entries = new Map<string, LeaseEntry>()

  constructor(options: { ttlMs?: number; maxLifetimeMs?: number } = {}) {
    this.ttlMs = options.ttlMs ?? REL05_LEASE_TTL_MS
    this.maxLifetimeMs = options.maxLifetimeMs ?? REL05_LEASE_MAX_LIFETIME_MS
  }

  ensureFileWriteLease(input: {
    store: AdeStore
    sessionId: string
    scope: WorkerScope
    workspaceRoot: string
    targetPath: string
    nowMs: number
  }): FileWriteLeaseResult {
    const { store, sessionId, scope, targetPath, nowMs } = input
    if (scope.status !== 'active') {
      return { ok: false, code: 'worker_scope_unavailable', reason: 'Worker scope 已关闭，不能获取写入租约' }
    }
    const stopBlockReason = getWorkerScopeStopBlockReason(store, scope.id)
    if (stopBlockReason) {
      return {
        ok: false,
        code: 'worker_scope_stop_blocked',
        reason: 'Worker scope 处于停止结果未核实/在途未结算阻断状态，禁止发起新的文件写入：' + stopBlockReason
      }
    }
    let realScopeRoot: string
    try {
      realScopeRoot = realpathSync.native(scope.workspaceDir)
    } catch {
      return { ok: false, code: 'worker_scope_unavailable', reason: 'Worker scope 工作目录不存在' }
    }
    if (!pathWithinRealRoot(realScopeRoot, targetPath)) {
      return { ok: false, code: 'lease_scope_mismatch', reason: '写入目标不在当前 Worker scope 工作目录内' }
    }
    const relativeToScope = normalizeRelative(realScopeRoot, targetPath)
    if (!relativeToScope) {
      return { ok: false, code: 'lease_scope_mismatch', reason: '写入目标必须是 scope 工作目录内的文件' }
    }
    const resourceKeyForEntry = relativeToScope.split(sep).join('/')
    const key = entryKey(sessionId, scope.id, resourceKeyForEntry)
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.lostReason) {
        return { ok: false, code: 'lease_lost', reason: existing.lostReason }
      }
      const current = getWorkerResourceLease(store, existing.leaseId)
      const valid =
        current &&
        current.scopeId === scope.id &&
        current.leaseToken === existing.leaseToken &&
        current.fence === existing.fence &&
        current.status === 'held' &&
        Date.parse(current.expiresAt) > nowMs
      if (!valid || !current) {
        existing.lostReason = '旧执行者的文件写入租约已失效或被接管，拒绝继续写入'
        return { ok: false, code: 'lease_lost', reason: existing.lostReason }
      }
      const elapsed = nowMs - existing.acquiredAtMs
      if (elapsed >= this.maxLifetimeMs) {
        return {
          ok: false,
          code: 'lease_max_lifetime',
          reason: '文件写入租约达到最长有效期 ' + this.maxLifetimeMs + 'ms，需重新建立授权，不能无限续期'
        }
      }
      const ttl = Math.min(this.ttlMs, this.maxLifetimeMs - elapsed)
      const renewed = renewWorkerResourceLease(store, {
        leaseId: existing.leaseId,
        leaseToken: existing.leaseToken,
        ttlMs: ttl,
        now: new Date(nowMs).toISOString()
      })
      if (!renewed.renewed) {
        existing.lostReason = '旧执行者的文件写入租约续租失败，已被释放、过期或接管'
        return { ok: false, code: 'lease_lost', reason: existing.lostReason }
      }
      return {
        ok: true,
        renewed: true,
        lease: {
          leaseId: renewed.lease.id,
          leaseToken: renewed.lease.leaseToken,
          fence: renewed.lease.fence,
          resourceKey: renewed.lease.resourceKey,
          scopeId: renewed.lease.scopeId,
          expiresAt: renewed.lease.expiresAt
        }
      }
    }
    const claim = claimWorkerResourceLease(store, {
      scopeId: scope.id,
      resourceKind: 'file_write',
      resourceKey: relativeToScope,
      ttlMs: Math.min(this.ttlMs, this.maxLifetimeMs),
      now: new Date(nowMs).toISOString()
    })
    if (!claim.acquired) {
      return {
        ok: false,
        code: 'lease_conflict',
        reason:
          '文件写入租约当前由 Worker scope ' +
          claim.holder.scopeId +
          ' 持有（fence ' +
          claim.holder.fence +
          '），不能覆盖写入',
        holder: claim.holder
      }
    }
    const entry: LeaseEntry = {
      scopeId: scope.id,
      resourceKey: claim.lease.resourceKey,
      leaseId: claim.lease.id,
      leaseToken: claim.lease.leaseToken,
      fence: claim.lease.fence,
      acquiredAtMs: nowMs,
      lostReason: null
    }
    this.entries.set(key, entry)
    return {
      ok: true,
      renewed: false,
      lease: {
        leaseId: claim.lease.id,
        leaseToken: claim.lease.leaseToken,
        fence: claim.lease.fence,
        resourceKey: claim.lease.resourceKey,
        scopeId: claim.lease.scopeId,
        expiresAt: claim.lease.expiresAt
      }
    }
  }

  /** Fail closed if any tracked write lease for this session was lost/expired. */
  assertTrackedLeasesHealthy(store: AdeStore, sessionId: string, nowMs: number): { ok: true } | { ok: false; code: string; reason: string } {
    const prefix = sessionId + '::'
    for (const [key, entry] of this.entries.entries()) {
      if (!key.startsWith(prefix)) continue
      if (entry.lostReason) return { ok: false, code: 'lease_lost', reason: entry.lostReason }
      const current = getWorkerResourceLease(store, entry.leaseId)
      if (current && getWorkerScopeStopBlockReason(store, current.scopeId)) {
        entry.lostReason = 'Worker scope 处于停止结果未核实/在途未结算阻断状态，拒绝继续操作或登记交付'
        return { ok: false, code: 'lease_lost', reason: entry.lostReason }
      }
      const valid =
        current &&
        current.leaseToken === entry.leaseToken &&
        current.fence === entry.fence &&
        current.status === 'held' &&
        Date.parse(current.expiresAt) > nowMs
      if (!valid) {
        entry.lostReason = '旧执行者的文件写入租约已失效或被接管，拒绝登记交付'
        return { ok: false, code: 'lease_lost', reason: entry.lostReason }
      }
    }
    return { ok: true }
  }

  clearSession(sessionId: string): void {
    const prefix = sessionId + '::'
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
  }

  clearAll(): void {
    this.entries.clear()
  }
}
