/**
 * TK-Money V1.3 INT-14：计划预览持久化（迁移 v29）。
 *
 * SQLite 是待确认计划的真值来源：预览快照、内容哈希、版本、输入版本、授权版本、
 * 有效期与确认回执都在这里。内存里的 previewCache 只做加速；缓存未命中时
 * confirmPlan 会回读本表（重启后仍可确认）。
 *
 * plan_confirmations 的语义保持不变：它仍是已确认计划的版本来源（version 只由
 * bumpPlanConfirmation 递增）。本表另外记录预览生命周期和最近一次确认尝试的类型化回执。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type {
  PlanConfirmAttempt,
  PlanPreview,
  PlanPreviewInputVersion,
  PlanPreviewSource,
  PlanPreviewState,
  PlanPreviewStatus
} from '../../shared/contracts'
import { getCostAuthorization } from './cost-authorization'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

/** 计划有效期默认 24 小时（保守默认：预览通常在同一次会话内确认）。 */
export const DEFAULT_PLAN_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000
/** 应用级设置键（app_settings 表）：计划预览有效期，毫秒。 */
export const PLAN_PREVIEW_TTL_SETTING_KEY = 'planPreviewTtlMs'
export const PLAN_PREVIEW_TTL_MIN_MS = 60_000
export const PLAN_PREVIEW_TTL_MAX_MS = 30 * 24 * 60 * 60 * 1000

/** 预览不可用时的结构化错误码（由 confirmPlan 映射成 PlanConfirmError.issues）。 */
export const PLAN_PREVIEW_ISSUE_CODES = {
  NOT_FOUND: 'PLAN_PREVIEW_NOT_FOUND',
  EXPIRED: 'PLAN_PREVIEW_EXPIRED',
  CANCELLED: 'PLAN_PREVIEW_CANCELLED',
  SUPERSEDED: 'PLAN_PREVIEW_SUPERSEDED',
  ALREADY_CONFIRMED: 'PLAN_PREVIEW_ALREADY_CONFIRMED',
  CONTENT_HASH_MISMATCH: 'PLAN_PREVIEW_CONTENT_HASH_MISMATCH',
  INPUT_CHANGED: 'PLAN_INPUT_VERSION_CHANGED',
  AUTHORIZATION_REVOKED: 'PLAN_AUTHORIZATION_REVOKED',
  CONFLICT: 'PLAN_PREVIEW_CONFLICT',
  PROJECT_MISMATCH: 'PLAN_PREVIEW_PROJECT_MISMATCH'
} as const

const PLAN_PREVIEW_STATUSES: ReadonlySet<string> = new Set([
  'pending', 'confirmed', 'cancelled', 'expired', 'superseded'
])
const PLAN_PREVIEW_SOURCES: ReadonlySet<string> = new Set(['coordinator', 'manager', 'goal'])

export interface PlanPreviewRecord {
  previewToken: string
  projectId: string
  /** 预览快照版本（同项目单调递增） */
  version: number
  contentHash: string
  preview: PlanPreview
  source: PlanPreviewSource
  inputVersions: PlanPreviewInputVersion[]
  authorizationRevision: string | null
  createdAt: string
  expiresAt: string
  status: PlanPreviewStatus
  supersededBy: string | null
  /** 最近一次确认尝试（成功或失败）；从未尝试为 null */
  lastAttempt: PlanConfirmAttempt | null
  /** 重算 contentHashOf(preview) 是否与落库的 content_hash 一致 */
  contentHashValid: boolean
}

export interface SavePlanPreviewInput {
  preview: PlanPreview
  source?: PlanPreviewSource
  now?: Date
  /** 缺省读取 getPlanPreviewTtlMs() */
  ttlMs?: number
  authorizationRevision?: string | null
  /** 缺省按当前输入产物计算 recordInputVersions() */
  inputVersions?: PlanPreviewInputVersion[]
  /** 默认 true：同一项目旧的 pending 预览在同一事务里标为 superseded */
  supersedePending?: boolean
}

export interface PlanPreviewInputDrift {
  artifactId: string
  taskKeys: string[]
  expectedSha256: string
  expectedFileSha256?: string
  actualSha256: string | null
  actualFileSha256: string | null
  reason: string
}

// ==================== 规范化 JSON 与内容哈希 ====================

function canonicalValue(value: unknown): unknown {
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalValue(entry === undefined ? null : entry))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const source = value as Record<string, unknown>
    for (const key of Object.keys(source).sort()) {
      const entry = source[key]
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
      out[key] = canonicalValue(entry)
    }
    return out
  }
  return null
}

/** 键按字典序排列、缺省 undefined 字段省略的稳定 JSON（用于内容哈希）。 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(canonicalValue(value))
  return text === undefined ? 'null' : text
}

/** 规范化 JSON 的 SHA-256（十六进制小写）。 */
export function contentHashOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

// ==================== 有效期设置 ====================

/** 当前生效的计划预览有效期（毫秒）；设置缺失/非法时回退到默认 24 小时。 */
export function getPlanPreviewTtlMs(store: AdeStore): number {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(PLAN_PREVIEW_TTL_SETTING_KEY) as SqlRow | undefined
  if (!row) return DEFAULT_PLAN_PREVIEW_TTL_MS
  const parsed = Number(row.value)
  if (!Number.isFinite(parsed) || parsed < PLAN_PREVIEW_TTL_MIN_MS || parsed > PLAN_PREVIEW_TTL_MAX_MS) {
    return DEFAULT_PLAN_PREVIEW_TTL_MS
  }
  return Math.floor(parsed)
}

/** 配置应用级计划预览有效期（毫秒）。非法值直接拒绝，不静默改成别的时长。 */
export function setPlanPreviewTtlMs(store: AdeStore, ttlMs: number): number {
  if (
    !Number.isFinite(ttlMs) ||
    !Number.isInteger(ttlMs) ||
    ttlMs < PLAN_PREVIEW_TTL_MIN_MS ||
    ttlMs > PLAN_PREVIEW_TTL_MAX_MS
  ) {
    throw new Error(
      `计划预览有效期必须是 ${PLAN_PREVIEW_TTL_MIN_MS}–${PLAN_PREVIEW_TTL_MAX_MS} 毫秒之间的整数`
    )
  }
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(PLAN_PREVIEW_TTL_SETTING_KEY, String(ttlMs), nowIso())
  return ttlMs
}

// ==================== 输入版本与授权版本 ====================

function fileSha256Of(filePath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

/**
 * 记录预览里每个 execution.inputArtifactIds 对应产物的当前 sha256。
 * 同时记下预览时实际文件内容的哈希（若可读），这样即使登记行没改、磁盘文件被替换，
 * 确认时也能发现「输入在预览后被改动」。同一产物被多个任务引用时合并 taskKeys。
 */
export function recordInputVersions(
  store: AdeStore,
  preview: PlanPreview
): PlanPreviewInputVersion[] {
  const byId = new Map<string, { sha256: string; fileSha256?: string; taskKeys: Set<string> }>()
  for (const item of preview.items) {
    const ids = item.execution?.inputArtifactIds ?? []
    for (const artifactId of ids) {
      let entry = byId.get(artifactId)
      if (!entry) {
        const asset = store.getAsset(artifactId)
        const fileSha = asset ? fileSha256Of(asset.filePath) : null
        entry = {
          sha256: asset?.sha256 ?? '',
          ...(fileSha === null ? {} : { fileSha256: fileSha }),
          taskKeys: new Set<string>()
        }
        byId.set(artifactId, entry)
      }
      entry.taskKeys.add(item.key)
    }
  }
  return [...byId.entries()].map(([artifactId, entry]) => ({
    artifactId,
    sha256: entry.sha256,
    ...(entry.fileSha256 === undefined ? {} : { fileSha256: entry.fileSha256 }),
    taskKeys: [...entry.taskKeys]
  }))
}

/** 预览时项目的计费授权版本（授权 ID + 当时状态）；确认时据此识别「预览后被撤销」。 */
export function currentAuthorizationRevision(store: AdeStore, projectId: string): string | null {
  if (!store.getProject(projectId)) return null
  try {
    const authorization = getCostAuthorization(store, projectId)
    return JSON.stringify({ authorizationId: authorization.authorizationId, status: authorization.status })
  } catch {
    return null
  }
}

/**
 * 确认前逐项比对输入版本。返回空数组＝一致。任一输入不存在、登记哈希变化或
 * 文件内容哈希变化都返回漂移项（调用方整单拒绝）。
 */
export function checkPlanPreviewInputVersions(
  store: AdeStore,
  versions: readonly PlanPreviewInputVersion[]
): PlanPreviewInputDrift[] {
  const drift: PlanPreviewInputDrift[] = []
  for (const version of versions) {
    const asset = store.getAsset(version.artifactId)
    const actualFileSha256 = asset ? fileSha256Of(asset.filePath) : null
    if (!asset) {
      drift.push({
        artifactId: version.artifactId,
        taskKeys: version.taskKeys,
        expectedSha256: version.sha256,
        ...(version.fileSha256 === undefined ? {} : { expectedFileSha256: version.fileSha256 }),
        actualSha256: null,
        actualFileSha256: null,
        reason: `输入产物 ${version.artifactId} 在预览后已不存在，旧计划失效，需要重新生成计划`
      })
      continue
    }
    const registeredChanged = asset.sha256 !== version.sha256
    const fileChanged = version.fileSha256 !== undefined && actualFileSha256 !== version.fileSha256
    if (!registeredChanged && !fileChanged) continue
    const detail: string[] = []
    if (registeredChanged) {
      detail.push(`登记哈希 ${version.sha256 || '（缺失）'} → ${asset.sha256 || '（缺失）'}`)
    }
    if (fileChanged) {
      detail.push(
        `文件内容哈希 ${version.fileSha256 ?? '（缺失）'} → ${actualFileSha256 ?? '（文件缺失或不可读）'}`
      )
    }
    drift.push({
      artifactId: version.artifactId,
      taskKeys: version.taskKeys,
      expectedSha256: version.sha256,
      ...(version.fileSha256 === undefined ? {} : { expectedFileSha256: version.fileSha256 }),
      actualSha256: asset.sha256,
      actualFileSha256,
      reason: `输入产物 ${version.artifactId} 在预览后被改动（${detail.join('；')}），旧计划失效，需要重新生成计划`
    })
  }
  return drift
}

// ==================== 行读取 ====================

function parseAttempt(raw: unknown): PlanConfirmAttempt | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (!['confirmed', 'partial', 'empty', 'failed'].includes(String(parsed.outcome))) return null
    return {
      outcome: parsed.outcome,
      createdTaskIds: Array.isArray(parsed.createdTaskIds) ? parsed.createdTaskIds.map(String) : [],
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [],
      objectiveId: parsed.objectiveId == null ? null : String(parsed.objectiveId),
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [],
      deduplicated: parsed.deduplicated === true,
      at: String(parsed.at ?? ''),
      // 旧记录没有 confirmedBy 字段：保持缺省，界面按「未记录」处理
      ...(typeof parsed.confirmedBy === 'string' ? { confirmedBy: parsed.confirmedBy } : {}),
      dispatch: parsed.dispatch && typeof parsed.dispatch === 'object'
        ? {
            status: ['pending', 'scheduled', 'failed'].includes(String(parsed.dispatch.status))
              ? parsed.dispatch.status
              : 'pending',
            error: parsed.dispatch.error == null ? null : String(parsed.dispatch.error),
            updatedAt: String(parsed.dispatch.updatedAt ?? '')
          }
        : null
    }
  } catch {
    return null
  }
}

function parseInputVersions(raw: unknown): PlanPreviewInputVersion[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.artifactId === 'string')
      .map((entry) => ({
        artifactId: String(entry.artifactId),
        sha256: String(entry.sha256 ?? ''),
        ...(typeof entry.fileSha256 === 'string' ? { fileSha256: entry.fileSha256 } : {}),
        taskKeys: Array.isArray(entry.taskKeys) ? entry.taskKeys.map(String) : []
      }))
  } catch {
    return []
  }
}

function rowToRecord(row: SqlRow): PlanPreviewRecord {
  let preview: PlanPreview | null = null
  try {
    const parsed = JSON.parse(String(row.preview_json))
    if (parsed && typeof parsed === 'object') preview = parsed as PlanPreview
  } catch {
    preview = null
  }
  if (!preview) {
    throw new Error(`计划预览快照损坏，无法读取（previewToken=${String(row.preview_token)}），请重新生成计划预览。`)
  }
  const contentHash = String(row.content_hash)
  const status = String(row.status) as PlanPreviewStatus
  const source = String(row.source ?? 'coordinator') as PlanPreviewSource
  return {
    previewToken: String(row.preview_token),
    projectId: String(row.project_id),
    version: Number(row.version ?? 1),
    contentHash,
    preview,
    source: PLAN_PREVIEW_SOURCES.has(source) ? source : 'coordinator',
    inputVersions: parseInputVersions(row.input_versions_json),
    authorizationRevision: row.authorization_revision == null ? null : String(row.authorization_revision),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    status: PLAN_PREVIEW_STATUSES.has(status) ? status : 'pending',
    supersededBy: row.superseded_by == null ? null : String(row.superseded_by),
    lastAttempt: parseAttempt(row.confirm_result_json),
    contentHashValid: contentHashOf(preview) === contentHash
  }
}

function getRow(store: AdeStore, previewToken: string): SqlRow | undefined {
  return store.db
    .prepare('SELECT * FROM plan_previews WHERE preview_token = ?')
    .get(previewToken) as SqlRow | undefined
}

// ==================== 过期 ====================

/** 把已到期仍为 pending 的预览标记为 expired；返回受影响行数。 */
export function expirePlanPreviews(store: AdeStore, now: Date = new Date()): number {
  const result = store.db
    .prepare(
      `UPDATE plan_previews SET status = 'expired'
        WHERE status = 'pending' AND expires_at <= ?`
    )
    .run(now.toISOString())
  return Number(result.changes)
}

// ==================== 保存与读取 ====================

export function savePlanPreview(store: AdeStore, input: SavePlanPreviewInput): PlanPreviewRecord {
  const preview = input.preview
  const at = input.now ?? new Date()
  const atIso = at.toISOString()
  const hash = contentHashOf(preview)
  const source: PlanPreviewSource = input.source ?? preview.source ?? 'coordinator'
  if (!PLAN_PREVIEW_SOURCES.has(source)) {
    throw new Error(`未知的计划预览来源：${String(source)}`)
  }
  return withTransaction(store, () => {
    const existing = getRow(store, preview.previewToken)
    if (existing) {
      if (String(existing.content_hash) !== hash) {
        throw new Error(`计划预览令牌 ${preview.previewToken} 已存在且内容不同，拒绝覆盖快照`)
      }
      return rowToRecord(existing)
    }
    // 已经到期的旧预览不再算「待确认」，先把它们标成 expired，再把剩下有效的 pending 替换掉
    expirePlanPreviews(store, at)
    if (input.supersedePending !== false) {
      store.db
        .prepare(
          `UPDATE plan_previews
              SET status = 'superseded', superseded_by = ?
            WHERE project_id = ? AND status = 'pending' AND preview_token <> ?`
        )
        .run(preview.previewToken, preview.projectId, preview.previewToken)
    }
    const maxRow = store.db
      .prepare('SELECT COALESCE(MAX(version), 0) AS max_version FROM plan_previews WHERE project_id = ?')
      .get(preview.projectId) as SqlRow | undefined
    const version = Number(maxRow?.max_version ?? 0) + 1
    const ttlMs = input.ttlMs ?? getPlanPreviewTtlMs(store)
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('计划预览有效期必须是正数毫秒')
    }
    const expiresAt = new Date(at.getTime() + ttlMs).toISOString()
    const inputVersions = input.inputVersions ?? recordInputVersions(store, preview)
    const authorizationRevision =
      input.authorizationRevision !== undefined
        ? input.authorizationRevision
        : currentAuthorizationRevision(store, preview.projectId)
    store.db
      .prepare(
        `INSERT INTO plan_previews (
           preview_token, project_id, version, content_hash, preview_json, source,
           input_versions_json, authorization_revision, created_at, expires_at, status,
           superseded_by, confirm_result_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)`
      )
      .run(
        preview.previewToken,
        preview.projectId,
        version,
        hash,
        JSON.stringify(preview),
        source,
        JSON.stringify(inputVersions),
        authorizationRevision,
        atIso,
        expiresAt
      )
    return rowToRecord(getRow(store, preview.previewToken)!)
  })
}

/**
 * 读取预览；pending 但已到期时顺手标为 expired 再返回。
 * 注意：不把缓存当结果，调用方要用返回的 status / contentHashValid 判断可用性。
 */
export function getPlanPreview(
  store: AdeStore,
  previewToken: string,
  options: { now?: Date } = {}
): PlanPreviewRecord | null {
  const row = getRow(store, previewToken)
  if (!row) return null
  if (String(row.status) === 'pending') {
    const at = options.now ?? new Date()
    if (String(row.expires_at) <= at.toISOString()) {
      store.db
        .prepare("UPDATE plan_previews SET status = 'expired' WHERE preview_token = ? AND status = 'pending'")
        .run(previewToken)
      row.status = 'expired'
    }
  }
  return rowToRecord(row)
}

// ==================== 状态迁移 ====================

/** pending → confirmed（同事务保存类型化回执）。条件更新失败返回 false。 */
export function markPlanPreviewConfirmed(
  store: AdeStore,
  previewToken: string,
  attempt: PlanConfirmAttempt
): boolean {
  const result = store.db
    .prepare(
      `UPDATE plan_previews
          SET status = 'confirmed', confirm_result_json = ?
        WHERE preview_token = ? AND status = 'pending'`
    )
    .run(JSON.stringify({ ...attempt, deduplicated: false }), previewToken)
  return Number(result.changes) === 1
}

/** 记录一次失败的确认尝试（不改生命周期状态，预览仍是 pending，可修复后重试）。 */
export function recordFailedPlanPreviewAttempt(
  store: AdeStore,
  previewToken: string,
  attempt: PlanConfirmAttempt
): boolean {
  const result = store.db
    .prepare(
      `UPDATE plan_previews SET confirm_result_json = ?
        WHERE preview_token = ? AND status = 'pending'`
    )
    .run(JSON.stringify({ ...attempt, deduplicated: false }), previewToken)
  return Number(result.changes) === 1
}

/** 保存确认成功后的调度结果（与「任务已创建」分开记，重试调度只改这里）。 */
export function markPlanPreviewDispatch(
  store: AdeStore,
  previewToken: string,
  dispatch: PlanConfirmAttempt['dispatch']
): boolean {
  const row = getRow(store, previewToken)
  if (!row) return false
  const attempt = parseAttempt(row.confirm_result_json)
  if (!attempt || attempt.outcome === 'failed') return false
  const result = store.db
    .prepare('UPDATE plan_previews SET confirm_result_json = ? WHERE preview_token = ?')
    .run(JSON.stringify({ ...attempt, deduplicated: false, dispatch }), previewToken)
  return Number(result.changes) === 1
}

export function markPlanPreviewCancelled(store: AdeStore, previewToken: string): boolean {
  const result = store.db
    .prepare("UPDATE plan_previews SET status = 'cancelled' WHERE preview_token = ? AND status = 'pending'")
    .run(previewToken)
  return Number(result.changes) === 1
}

export function markPlanPreviewExpired(
  store: AdeStore,
  previewToken: string,
  now: Date = new Date()
): boolean {
  const result = store.db
    .prepare(
      `UPDATE plan_previews SET status = 'expired'
        WHERE preview_token = ? AND status = 'pending' AND expires_at <= ?`
    )
    .run(previewToken, now.toISOString())
  return Number(result.changes) === 1
}

export function markPlanPreviewSuperseded(
  store: AdeStore,
  previewToken: string,
  supersededBy: string | null
): boolean {
  const result = store.db
    .prepare(
      `UPDATE plan_previews SET status = 'superseded', superseded_by = ?
        WHERE preview_token = ? AND status = 'pending'`
    )
    .run(supersededBy, previewToken)
  return Number(result.changes) === 1
}

// ==================== 卡片 / RPC 查询 ====================

/**
 * 给界面/调用方的宿主真值：先看 plan_confirmations（已提交确认记录），再看未确认快照。
 * 缺持久快照（旧卡片）返回 status='missing'，由界面提供「基于原需求重新生成」。
 */
export function getPlanPreviewState(
  store: AdeStore,
  previewToken: string,
  options: { now?: Date } = {}
): PlanPreviewState {
  const at = options.now ?? new Date()
  if (getRow(store, previewToken)) expirePlanPreviews(store, at)
  const row = getRow(store, previewToken)
  const confirmation = store.getPlanConfirmation(previewToken)
  const rowAttempt = row ? parseAttempt(row.confirm_result_json) : null
  const base = {
    previewToken,
    version: row ? Number(row.version ?? 1) : null,
    createdAt: row ? String(row.created_at) : null,
    expiresAt: row ? String(row.expires_at) : null,
    supersededBy: row && row.superseded_by != null ? String(row.superseded_by) : null
  }
  if (confirmation) {
    const currentTaskIds = [...confirmation.taskIds]
    let receipt: PlanConfirmAttempt | null =
      rowAttempt && rowAttempt.outcome !== 'failed' ? rowAttempt : null
    if (!receipt) {
      // 旧版本确认记录（没有类型化回执）：只能如实说「已提交确认记录」，创建结果按确认表重建
      const objectiveId = currentTaskIds
        .map((id) => store.getTask(id)?.objectiveId)
        .find((id): id is string => Boolean(id)) ?? null
      receipt = {
        outcome: currentTaskIds.length === 0 ? 'empty' : 'confirmed',
        createdTaskIds: currentTaskIds,
        skipped: [],
        objectiveId,
        issues: [],
        warnings: [],
        deduplicated: false,
        at: confirmation.createdAt,
        dispatch: null
      }
    }
    return {
      ...base,
      projectId: confirmation.projectId,
      status: 'confirmed',
      confirmation: {
        ...receipt,
        // 当前任务清单以确认记录为准（Plan Patch 可能更新 task_ids_json）
        createdTaskIds: currentTaskIds,
        version: confirmation.version
      },
      lastFailure: null
    }
  }
  if (!row) {
    return {
      ...base,
      projectId: null,
      status: 'missing',
      confirmation: null,
      lastFailure: null
    }
  }
  return {
    ...base,
    projectId: String(row.project_id),
    status: String(row.status) as PlanPreviewStatus,
    confirmation: null,
    lastFailure: rowAttempt && rowAttempt.outcome === 'failed' ? rowAttempt : null
  }
}

/** 测试与运维用：列出某项目的预览（最新在前）。 */
export function listPlanPreviews(store: AdeStore, projectId: string): PlanPreviewRecord[] {
  const rows = store.db
    .prepare('SELECT * FROM plan_previews WHERE project_id = ? ORDER BY version DESC, created_at DESC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToRecord)
}
