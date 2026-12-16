/**
 * ADE-14 生命周期 Hooks 的持久化：来源、密钥、一次性 replay 账本。
 *
 * 外部输入只有通过来源 / 项目 / 签名 / 重放校验后才会进入 lifecycle_hook_deliveries，
 * 并只产生 scheduler_checks 候选事件；它永远不能直接改任务 / 工单 / 预算。
 */
import { randomBytes } from 'node:crypto'
import type { LifecycleHookSourceRecord } from '../../shared/scheduler-contracts'
import { newId, nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export interface LifecycleHookSourceWithSecret extends LifecycleHookSourceRecord {
  /** 仅宿主读取；不要写进审计日志。 */
  secret: string
}

export interface LifecycleHookDeliveryRecord {
  id: string
  sourceId: string
  projectId: string
  replayId: string
  receivedAt: string
  decision: 'accepted' | 'rejected'
  code: string
  reason: string
  payloadHash: string
  payloadJson: string
  checkKey: string | null
}

function rowToSource(row: SqlRow): LifecycleHookSourceWithSecret {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    label: String(row.label ?? ''),
    enabled: Number(row.enabled) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    disabledAt: row.disabled_at == null ? null : String(row.disabled_at),
    secret: String(row.secret)
  }
}

function publicSource(source: LifecycleHookSourceWithSecret): LifecycleHookSourceRecord {
  const { secret: _secret, ...rest } = source
  return rest
}

export function createLifecycleHookSource(
  store: AdeStore,
  input: { projectId: string; label?: string; id?: string; secret?: string; enabled?: boolean; now?: string }
): { source: LifecycleHookSourceRecord; secret: string } {
  if (!store.getProject(input.projectId)) throw new Error('项目不存在: ' + input.projectId)
  const at = input.now ?? nowIso()
  const id = input.id ?? newId('hook')
  const secret = input.secret ?? randomBytes(32).toString('hex')
  if (!secret || secret.length < 16) throw new Error('hook 来源密钥至少 16 个字符')
  const existing = store.db.prepare('SELECT 1 AS ok FROM lifecycle_hook_sources WHERE id = ?').get(id)
  if (existing) throw new Error('hook 来源 id 已存在: ' + id)
  store.db
    .prepare(
      `INSERT INTO lifecycle_hook_sources (id, project_id, label, secret, enabled, created_at, updated_at, disabled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, input.projectId, input.label ?? '', secret, input.enabled === false ? 0 : 1, at, at, input.enabled === false ? at : null)
  const source = getLifecycleHookSource(store, id)!
  return { source, secret }
}

export function getLifecycleHookSource(store: AdeStore, id: string): LifecycleHookSourceWithSecret | null {
  const row = store.db.prepare('SELECT * FROM lifecycle_hook_sources WHERE id = ?').get(id) as SqlRow | undefined
  return row ? rowToSource(row) : null
}

export function listLifecycleHookSources(store: AdeStore, projectId?: string): LifecycleHookSourceRecord[] {
  const rows = (projectId === undefined
    ? store.db.prepare('SELECT * FROM lifecycle_hook_sources ORDER BY created_at ASC, rowid ASC').all()
    : store.db
        .prepare('SELECT * FROM lifecycle_hook_sources WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(projectId)) as SqlRow[]
  return rows.map((row) => publicSource(rowToSource(row)))
}

export function setLifecycleHookSourceEnabled(
  store: AdeStore,
  id: string,
  enabled: boolean,
  at: string = nowIso()
): LifecycleHookSourceRecord | null {
  const current = getLifecycleHookSource(store, id)
  if (!current) return null
  store.db
    .prepare('UPDATE lifecycle_hook_sources SET enabled = ?, disabled_at = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, enabled ? null : current.disabledAt ?? at, at, id)
  const next = getLifecycleHookSource(store, id)!
  return publicSource(next)
}

function rowToDelivery(row: SqlRow): LifecycleHookDeliveryRecord {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    projectId: String(row.project_id),
    replayId: String(row.replay_id),
    receivedAt: String(row.received_at),
    decision: String(row.decision) as LifecycleHookDeliveryRecord['decision'],
    code: String(row.code),
    reason: String(row.reason ?? ''),
    payloadHash: String(row.payload_hash),
    payloadJson: String(row.payload_json ?? '{}'),
    checkKey: row.check_key == null ? null : String(row.check_key)
  }
}

export function findLifecycleHookDelivery(store: AdeStore, sourceId: string, replayId: string): LifecycleHookDeliveryRecord | null {
  const row = store.db
    .prepare('SELECT * FROM lifecycle_hook_deliveries WHERE source_id = ? AND replay_id = ?')
    .get(sourceId, replayId) as SqlRow | undefined
  return row ? rowToDelivery(row) : null
}

export function recordLifecycleHookDelivery(
  store: AdeStore,
  input: {
    sourceId: string
    projectId: string
    replayId: string
    decision: 'accepted' | 'rejected'
    code: string
    reason: string
    payloadHash: string
    payloadJson: string
    checkKey?: string | null
    at?: string
  }
): LifecycleHookDeliveryRecord {
  const id = newId('hookdlv')
  const at = input.at ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO lifecycle_hook_deliveries (
         id, source_id, project_id, replay_id, received_at, decision, code, reason,
         payload_hash, payload_json, check_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.sourceId,
      input.projectId,
      input.replayId,
      at,
      input.decision,
      input.code,
      input.reason,
      input.payloadHash,
      input.payloadJson,
      input.checkKey ?? null
    )
  return findLifecycleHookDelivery(store, input.sourceId, input.replayId)!
}

export function listLifecycleHookDeliveries(
  store: AdeStore,
  filter: { projectId?: string; sourceId?: string; decision?: 'accepted' | 'rejected' } = {}
): LifecycleHookDeliveryRecord[] {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId) }
  if (filter.sourceId !== undefined) { clauses.push('source_id = ?'); params.push(filter.sourceId) }
  if (filter.decision !== undefined) { clauses.push('decision = ?'); params.push(filter.decision) }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
  const rows = store.db
    .prepare(`SELECT * FROM lifecycle_hook_deliveries${where} ORDER BY received_at ASC, rowid ASC`)
    .all(...params) as SqlRow[]
  return rows.map(rowToDelivery)
}
