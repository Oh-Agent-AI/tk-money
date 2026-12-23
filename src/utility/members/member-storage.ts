import { createHash } from 'node:crypto'
import {
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import type { TeamMemberInviteMode } from '../../shared/manager-contracts'
import type { MemberRuntimePreference } from '../../shared/member-contracts'
import type { RuntimeProviderId } from '../../shared/runtime-descriptors'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import type { AdeStore } from '../db/store'
import { newId, nowIso, type SqlRow } from '../db/store-shared'

export interface MemberLifecycleRecord {
  shortId: string
  scope: string
  mode: TeamMemberInviteMode
  discussOnly: boolean
  tools: string[]
  estimatedCostUsd: number
  createdBy: string
  requestId: string | null
  deactivation: {
    strategy: 'wait' | 'handoff' | 'cancel'
    reason: string
    at: string
    outcome: string
    handoffToMemberId: string | null
  } | null
  reason: string
}

export interface MemberStoredBundle {
  tagline: string
  instructions: string
  profileRevision: number
  profileUpdatedAt: string | null
  runtimePreference: MemberRuntimePreference | null
  lifecycle: MemberLifecycleRecord
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function hasMemberAuthorityTables(db: AdeStore['db']): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_member_profiles'").get()
  )
}

export function defaultShortIdForMember(memberId: string): string {
  return createHash('sha256').update(memberId).digest('hex').slice(0, 6)
}

export function cleanTaglineForStorage(raw: unknown): { value: string; changed: boolean } {
  if (typeof raw !== 'string') return { value: '', changed: raw !== undefined && raw !== null }
  // eslint-disable-next-line no-control-regex
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const codePoints = [...withoutControls]
  const truncated = codePoints.length > 120 ? codePoints.slice(0, 120).join('') : withoutControls
  return { value: truncated, changed: truncated !== raw }
}

export function cleanInstructionsForStorage(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  // 完整保留多行正文，仅去除会破坏存储/协议解析的 NUL 字节。
  return raw.replace(/\u0000/g, '')
}

export function cleanRuntimeIdForStorage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return (RUNTIME_PROVIDER_IDS as readonly string[]).includes(trimmed) ? trimmed : null
}

export function cleanOptionalShortString(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || [...trimmed].length > max) return null
  return trimmed
}

export function parseMemberDeactivation(raw: unknown): MemberLifecycleRecord['deactivation'] {
  if (!isPlainRecord(raw)) return null
  const strategy = raw.strategy
  if (strategy !== 'wait' && strategy !== 'handoff' && strategy !== 'cancel') return null
  return {
    strategy,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    at: typeof raw.at === 'string' ? raw.at : '',
    outcome: typeof raw.outcome === 'string' ? raw.outcome : '',
    handoffToMemberId: typeof raw.handoffToMemberId === 'string' && raw.handoffToMemberId ? raw.handoffToMemberId : null
  }
}

export function readMemberProfileTableRow(
  store: AdeStore,
  projectId: string,
  memberId: string
): SqlRow | undefined {
  return store.db
    .prepare('SELECT * FROM team_member_profiles WHERE project_id = ? AND member_id = ?')
    .get(projectId, memberId) as SqlRow | undefined
}

export function readMemberRuntimePrefRow(
  store: AdeStore,
  projectId: string,
  memberId: string
): SqlRow | undefined {
  return store.db
    .prepare('SELECT * FROM team_member_runtime_prefs WHERE project_id = ? AND member_id = ?')
    .get(projectId, memberId) as SqlRow | undefined
}

export function readMemberLifecycleRow(
  store: AdeStore,
  projectId: string,
  memberId: string
): SqlRow | undefined {
  return store.db
    .prepare('SELECT * FROM team_member_lifecycle WHERE project_id = ? AND member_id = ?')
    .get(projectId, memberId) as SqlRow | undefined
}

export function listMemberGrantTaskIds(store: AdeStore, projectId: string, memberId: string): string[] {
  const rows = store.db
    .prepare('SELECT task_id FROM team_member_task_grants WHERE project_id = ? AND member_id = ? ORDER BY created_at ASC, task_id ASC')
    .all(projectId, memberId) as SqlRow[]
  return rows.map((row) => String(row.task_id))
}

export function upsertMemberProfileFields(
  store: AdeStore,
  input: {
    projectId: string
    memberId: string
    tagline: string
    instructions: string
    revision: number
    updatedAt: string
  }
): void {
  store.db
    .prepare(
      `INSERT INTO team_member_profiles (member_id, project_id, tagline, instructions, revision, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET
         project_id = excluded.project_id,
         tagline = excluded.tagline,
         instructions = excluded.instructions,
         revision = excluded.revision,
         updated_at = excluded.updated_at`
    )
    .run(input.memberId, input.projectId, input.tagline, input.instructions, input.revision, input.updatedAt)
}

export function upsertMemberRuntimePrefFields(
  store: AdeStore,
  input: {
    projectId: string
    memberId: string
    runtimeId: string | null
    modelOverride: string | null
    effort: string | null
    endpointId: string | null
    revision: number
    updatedAt: string
  }
): void {
  store.db
    .prepare(
      `INSERT INTO team_member_runtime_prefs (
         member_id, project_id, runtime_id, model_override, effort, endpoint_id, revision, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET
         project_id = excluded.project_id,
         runtime_id = excluded.runtime_id,
         model_override = excluded.model_override,
         effort = excluded.effort,
         endpoint_id = excluded.endpoint_id,
         revision = excluded.revision,
         updated_at = excluded.updated_at`
    )
    .run(
      input.memberId,
      input.projectId,
      input.runtimeId,
      input.modelOverride,
      input.effort,
      input.endpointId,
      input.revision,
      input.updatedAt
    )
}

export function upsertMemberLifecycleFields(
  store: AdeStore,
  projectId: string,
  memberId: string,
  lifecycle: MemberLifecycleRecord,
  updatedAt: string
): void {
  store.db
    .prepare(
      `INSERT INTO team_member_lifecycle (
         member_id, project_id, short_id, scope, mode, discuss_only, tools_json,
         estimated_cost_usd, created_by, request_id, deactivation_json, reason, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET
         project_id = excluded.project_id,
         short_id = excluded.short_id,
         scope = excluded.scope,
         mode = excluded.mode,
         discuss_only = excluded.discuss_only,
         tools_json = excluded.tools_json,
         estimated_cost_usd = excluded.estimated_cost_usd,
         created_by = excluded.created_by,
         request_id = excluded.request_id,
         deactivation_json = excluded.deactivation_json,
         reason = excluded.reason,
         updated_at = excluded.updated_at`
    )
    .run(
      memberId,
      projectId,
      lifecycle.shortId || defaultShortIdForMember(memberId),
      lifecycle.scope || 'project',
      lifecycle.mode === 'discuss' ? 'discuss' : 'work',
      lifecycle.discussOnly ? 1 : 0,
      JSON.stringify(lifecycle.tools.filter((tool) => typeof tool === 'string')),
      Number.isFinite(lifecycle.estimatedCostUsd) && lifecycle.estimatedCostUsd >= 0 ? lifecycle.estimatedCostUsd : 0,
      lifecycle.createdBy || 'user',
      lifecycle.requestId ?? null,
      lifecycle.deactivation ? JSON.stringify(lifecycle.deactivation) : null,
      lifecycle.reason ?? '',
      updatedAt
    )
}

export function syncMemberTaskGrants(
  store: AdeStore,
  projectId: string,
  memberId: string,
  taskIds: readonly string[],
  now: string,
  grantedBy = 'system'
): void {
  const uniqueIds = [...new Set(taskIds.filter((id) => typeof id === 'string' && id.trim()))]
  const validIds = new Set<string>()
  for (const taskId of uniqueIds) {
    const row = store.db
      .prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?')
      .get(taskId, projectId) as { id?: string } | undefined
    if (row?.id) validIds.add(String(row.id))
  }
  const current = listMemberGrantTaskIds(store, projectId, memberId)
  for (const existing of current) {
    if (!validIds.has(existing)) {
      store.db
        .prepare('DELETE FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?')
        .run(projectId, memberId, existing)
    }
  }
  for (const taskId of validIds) {
    store.db
      .prepare(
        `INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, member_id, task_id) DO NOTHING`
      )
      .run(projectId, memberId, taskId, grantedBy, now)
  }
}

export function readMemberLifecycleRecord(
  store: AdeStore,
  projectId: string,
  memberId: string
): MemberLifecycleRecord | null {
  const row = readMemberLifecycleRow(store, projectId, memberId)
  if (!row) return null
  let tools: string[] = []
  try {
    const parsed: unknown = JSON.parse(String(row.tools_json ?? '[]'))
    if (Array.isArray(parsed)) tools = parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    tools = []
  }
  let deactivation: MemberLifecycleRecord['deactivation'] = null
  try {
    deactivation = row.deactivation_json == null ? null : parseMemberDeactivation(JSON.parse(String(row.deactivation_json)))
  } catch {
    deactivation = null
  }
  const mode: TeamMemberInviteMode = row.mode === 'discuss' ? 'discuss' : 'work'
  return {
    shortId: typeof row.short_id === 'string' && row.short_id ? String(row.short_id) : defaultShortIdForMember(memberId),
    scope: typeof row.scope === 'string' && row.scope ? String(row.scope) : 'project',
    mode,
    discussOnly: Number(row.discuss_only) === 1,
    tools,
    estimatedCostUsd: Number.isFinite(Number(row.estimated_cost_usd)) ? Math.max(0, Number(row.estimated_cost_usd)) : 0,
    createdBy: typeof row.created_by === 'string' && row.created_by ? String(row.created_by) : 'user',
    requestId: row.request_id == null ? null : String(row.request_id),
    deactivation,
    reason: typeof row.reason === 'string' ? String(row.reason) : ''
  }
}

export function runtimePrefFromRow(row: SqlRow | undefined): MemberRuntimePreference | null {
  if (!row) return null
  const runtimeId = cleanRuntimeIdForStorage(row.runtime_id) as RuntimeProviderId | null
  const modelOverride = typeof row.model_override === 'string' && row.model_override ? String(row.model_override) : null
  const effort = typeof row.effort === 'string' && row.effort ? String(row.effort) : null
  const endpointId = typeof row.endpoint_id === 'string' && row.endpoint_id ? String(row.endpoint_id) : null
  if (!runtimeId && !modelOverride && !effort && !endpointId) return null
  return { runtimeId, modelOverride, effort, endpointId }
}

export function readMemberStoredBundle(
  store: AdeStore,
  projectId: string,
  memberId: string
): MemberStoredBundle | null {
  const profileRow = readMemberProfileTableRow(store, projectId, memberId)
  const runtimeRow = readMemberRuntimePrefRow(store, projectId, memberId)
  const lifecycleRow = readMemberLifecycleRow(store, projectId, memberId)
  if (!profileRow && !runtimeRow && !lifecycleRow) return null
  const profileRevision = Math.max(
    Number(profileRow?.revision ?? 0),
    Number(runtimeRow?.revision ?? 0)
  )
  return {
    tagline: profileRow ? String(profileRow.tagline ?? '') : '',
    instructions: profileRow ? String(profileRow.instructions ?? '') : '',
    profileRevision: Number.isFinite(profileRevision) && profileRevision >= 0 ? profileRevision : 0,
    profileUpdatedAt: profileRow?.updated_at == null ? null : String(profileRow.updated_at),
    runtimePreference: runtimePrefFromRow(runtimeRow),
    lifecycle: readMemberLifecycleRecord(store, projectId, memberId) ?? {
      shortId: defaultShortIdForMember(memberId),
      scope: 'project',
      mode: 'work',
      discussOnly: false,
      tools: [],
      estimatedCostUsd: 0,
      createdBy: 'user',
      requestId: null,
      deactivation: null,
      reason: ''
    }
  }
}

export function getManagerMemberRow(
  store: AdeStore,
  projectId: string
): { id: string; displayName: string; status: string } | null {
  const row = store.db
    .prepare("SELECT id, display_name, status FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC, rowid ASC LIMIT 1")
    .get(projectId) as SqlRow | undefined
  if (!row) return null
  return { id: String(row.id), displayName: String(row.display_name ?? ''), status: String(row.status ?? 'active') }
}

/**
 * 确保 Manager 在新权威表中有资料/生命周期行；仅在该成员尚未建立资料行时从
 * bot_profiles / 默认值播种一次，后续读取绝不覆盖新表中的编辑结果。
 */
export function ensureManagerAuthorityProfile(store: AdeStore, projectId: string): {
  memberId: string
  displayName: string
  tagline: string
  instructions: string
  updatedAt: string
} | null {
  if (!hasMemberAuthorityTables(store.db)) return null
  let manager = getManagerMemberRow(store, projectId)
  const now = nowIso()
  if (!manager) {
    const botRow = store.db.prepare('SELECT name FROM bot_profiles WHERE project_id = ?').get(projectId) as SqlRow | undefined
    const botName = botRow && typeof botRow.name === 'string' && botRow.name.trim() ? botRow.name.trim() : ''
    const initialName = botName && botName !== DEFAULT_BOT_NAME ? botName : DEFAULT_BOT_NAME
    manager = { id: newId('tmm'), displayName: initialName, status: 'active' }
    store.db
      .prepare(
        `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
         VALUES (?, ?, 'manager', ?, 'manager', NULL, 'active', ?, ?)`
      )
      .run(manager.id, projectId, initialName, now, now)
  }

  const existingProfile = readMemberProfileTableRow(store, projectId, manager.id)
  if (!existingProfile) {
    const botRow = store.db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(projectId) as SqlRow | undefined
    const botName = botRow && typeof botRow.name === 'string' ? botRow.name.trim() : ''
    const preferredName =
      botName && botName !== DEFAULT_BOT_NAME
        ? botName
        : manager.displayName && manager.displayName !== '管家' && manager.displayName !== DEFAULT_BOT_NAME
          ? manager.displayName
          : DEFAULT_BOT_NAME
    const tagline = botRow ? String(botRow.tagline ?? '') : DEFAULT_BOT_TAGLINE
    const instructions = botRow ? String(botRow.instructions ?? '') : DEFAULT_BOT_INSTRUCTIONS
    const updatedAt = botRow?.updated_at != null ? String(botRow.updated_at) : now
    if (manager.displayName !== preferredName) {
      store.db
        .prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ? AND project_id = ?')
        .run(preferredName, now, manager.id, projectId)
      manager = { ...manager, displayName: preferredName }
    }
    upsertMemberProfileFields(store, {
      projectId,
      memberId: manager.id,
      tagline,
      instructions,
      revision: 0,
      updatedAt
    })
    const existingLifecycle = readMemberLifecycleRow(store, projectId, manager.id)
    if (!existingLifecycle) {
      upsertMemberLifecycleFields(store, projectId, manager.id, {
        shortId: defaultShortIdForMember(manager.id),
        scope: 'project',
        mode: 'work',
        discussOnly: false,
        tools: [],
        estimatedCostUsd: 0,
        createdBy: 'user',
        requestId: null,
        deactivation: null,
        reason: 'manager profile'
      }, now)
    }
    const coordinator = store.db
      .prepare("SELECT runtime_id, model_override, effort FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'coordinator'")
      .get(projectId) as SqlRow | undefined
    const runtimeId = cleanRuntimeIdForStorage(coordinator?.runtime_id)
    const existingPref = readMemberRuntimePrefRow(store, projectId, manager.id)
    if (!existingPref && (runtimeId || coordinator?.model_override || coordinator?.effort)) {
      upsertMemberRuntimePrefFields(store, {
        projectId,
        memberId: manager.id,
        runtimeId,
        modelOverride: coordinator?.model_override == null ? null : String(coordinator.model_override),
        effort: coordinator?.effort == null ? null : String(coordinator.effort),
        endpointId: null,
        revision: 0,
        updatedAt
      })
    }
  }

  const fresh = readMemberProfileTableRow(store, projectId, manager.id)
  return {
    memberId: manager.id,
    displayName: manager.displayName || DEFAULT_BOT_NAME,
    tagline: fresh ? String(fresh.tagline ?? '') : '',
    instructions: fresh ? String(fresh.instructions ?? '') : '',
    updatedAt: fresh ? String(fresh.updated_at) : now
  }
}

/** 同步 Manager 资料到 bot_profiles 兼容投影表；新表仍是权威。 */
export function syncBotProfileProjection(
  store: AdeStore,
  projectId: string,
  value: { name: string; tagline: string; instructions: string; updatedAt: string }
): void {
  store.db
    .prepare(
      `INSERT INTO bot_profiles (project_id, name, tagline, instructions, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         name = excluded.name,
         tagline = excluded.tagline,
         instructions = excluded.instructions,
         updated_at = excluded.updated_at`
    )
    .run(projectId, value.name, value.tagline, value.instructions, value.updatedAt)
}
