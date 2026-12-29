import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import type {
  AgentRole,
  AgentRunStatus,
  ApprovalKind,
  Asset,
  AssetVerificationStatus,
  CloneMode,
  Platform,
  PromptReferenceTrace,
  RuntimeProviderId
} from '../../shared/contracts'
import type { AdeStore } from './store'

export type SqlRow = Record<string, unknown>

export interface CreateApprovalInput {
  projectId: string
  accountTrackId?: string | null
  taskId?: string | null
  artifactId?: string | null
  copyHash?: string | null
  kind: ApprovalKind
  title: string
  detail?: string
  screenshotPath?: string | null
  payloadJson?: string
}

export interface RecordCostInput {
  projectId: string
  skuId?: string | null
  accountTrackId?: string | null
  taskId?: string | null
  provider: string
  model: string
  amountUsd: number
}

export interface RecordAuditInput {
  projectId?: string | null
  accountTrackId?: string | null
  taskId?: string | null
  actor: string
  action: string
  eventType?: string
  decision: 'allowed' | 'blocked' | 'needs_you'
  reason?: string | null
  beforeJson?: string | null
  afterJson?: string | null
  metadataJson?: string
}

export interface RecordActivityInput {
  projectId?: string | null
  accountTrackId?: string | null
  taskId?: string | null
  actor: string
  action: string
  eventType: string
  decision?: 'allowed' | 'blocked' | 'needs_you'
  reason?: string | null
  before?: unknown
  after?: unknown
  metadata?: Record<string, unknown>
}

export interface DailySpendScope {
  projectId: string
  skuId?: string | null
  accountTrackId?: string | null
}

export interface CreateAssetRecordInput {
  id?: string
  projectId: string
  skuId?: string | null
  taskId?: string | null
  runId?: string | null
  versionNo?: number
  inputHash?: string | null
  outputLabel?: string | null
  verificationStatus?: AssetVerificationStatus
  kind: Asset['kind']
  filePath: string
  sha256: string
  durationMs?: number | null
  metadataJson?: string
}

export interface CreateBenchmarkRecordInput {
  id?: string
  projectId: string
  platform: Platform
  sourceUrl: string
  accountHandle?: string | null
  title: string
  cloneMode: CloneMode
  blueprintJson?: string | null
  visualLockJson?: string | null
}

export interface CreateAgentRunInput {
  taskId: string
  projectId?: string
  agentRole?: AgentRole
  runtimeId?: RuntimeProviderId
  modelUsed?: string | null
  logPath?: string | null
  triggeredBy?: string
  status?: AgentRunStatus
  inputVersion?: string | null
  promptReferences?: PromptReferenceTrace[]
  summary?: string | null
  artifactIds?: string[]
  errorMessage?: string | null
  /** 省略或 null 表示成本未知；0 仅表示明确的零成本。 */
  costUsd?: number | null
  retryOfRunId?: string | null
  startedAt?: string
  finishedAt?: string | null
  stopBlockedReason?: string | null
  stopBlockedAt?: string | null
}

export interface UpdateAgentRunInput {
  runtimeId?: RuntimeProviderId
  modelUsed?: string | null
  logPath?: string | null
  status?: AgentRunStatus
  inputVersion?: string | null
  promptReferences?: PromptReferenceTrace[]
  summary?: string | null
  artifactIds?: string[]
  errorMessage?: string | null
  /** undefined = 不改；null = 置为未知；数字 = 明确金额。 */
  costUsd?: number | null
  finishedAt?: string | null
  stopBlockedReason?: string | null
  stopBlockedAt?: string | null
}

export interface PlanConfirmationRecord {
  previewToken: string
  projectId: string
  taskIds: string[]
  /** 计划版本计数（SPEC V1.1 §7.4）；每次成功应用 PlanPatch 后单调 +1 */
  version: number
  createdAt: string
}

export function computeCopyHash(publishCopy: string | null | undefined): string {
  return createHash('sha256').update(publishCopy ?? '', 'utf-8').digest('hex')
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function todayUtcPrefix(): string {
  return new Date().toISOString().slice(0, 10)
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function isPathReadable(filePath: string): boolean {
  if (!filePath || !filePath.trim()) return false
  try {
    if (!existsSync(filePath)) return false
    accessSync(filePath, constants.R_OK)
    const stat = statSync(filePath)
    return stat.isFile() || stat.isDirectory()
  } catch {
    return false
  }
}

export function checkAssetReadability(asset: Asset): { readable: boolean; reason?: string } {
  if (asset.verificationStatus === 'unplayable') {
    return { readable: false, reason: '产物被标记为不可播放 (unplayable)' }
  }
  if (!isPathReadable(asset.filePath)) {
    return { readable: false, reason: '产物源文件缺失或不可读 (missing_source)' }
  }
  return { readable: true }
}

const savepointCounters = new WeakMap<AdeStore, number>()

export function withTransaction<T>(store: AdeStore, fn: () => T): T {
  const nextCounter = (savepointCounters.get(store) ?? 0) + 1
  savepointCounters.set(store, nextCounter)
  const spName = `ade_sp_${nextCounter}`
  store.db.exec(`SAVEPOINT ${spName}`)
  try {
    const result = fn()
    store.db.exec(`RELEASE SAVEPOINT ${spName}`)
    return result
  } catch (err) {
    store.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
    store.db.exec(`RELEASE SAVEPOINT ${spName}`)
    throw err
  }
}
