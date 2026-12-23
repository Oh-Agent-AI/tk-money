import type { MemberPromptIdentity, ProjectMemberKind } from '../../shared/member-contracts'
import type { AdeStore } from '../db/store'
import {
  ensureManagerAuthorityProfile,
  hasMemberAuthorityTables,
  readMemberProfileTableRow
} from './member-storage'

/**
 * Manager 名称权威已迁至 team_members.display_name；该函数只读权威值，
 * 保留导出名供旧调用方兼容，不再用 bot_profiles 反向覆盖 team_members。
 */
export function syncManagerMemberDisplayName(store: AdeStore, projectId: string, _botName?: string): string {
  if (hasMemberAuthorityTables(store.db)) {
    const seeded = ensureManagerAuthorityProfile(store, projectId)
    if (seeded) return seeded.displayName
  }
  const row = store.db
    .prepare("SELECT display_name FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC, rowid ASC LIMIT 1")
    .get(projectId) as { display_name?: string } | undefined
  return String(row?.display_name ?? '').trim() || '管家'
}

export function getManagerAuthorityBotProfile(
  store: AdeStore,
  projectId: string
): { projectId: string; name: string; tagline: string; instructions: string; updatedAt: string } {
  if (hasMemberAuthorityTables(store.db)) {
    const seeded = ensureManagerAuthorityProfile(store, projectId)
    if (seeded) {
      return {
        projectId,
        name: seeded.displayName,
        tagline: seeded.tagline,
        instructions: seeded.instructions,
        updatedAt: seeded.updatedAt
      }
    }
  }
  const profile = store.getBotProfile(projectId)
  return profile
}

/** §7.3 统一身份读取：权威来源为 team_members + team_member_profiles，不授予任何权限。 */
export function getMemberPromptIdentity(
  store: AdeStore,
  projectId: string,
  memberId: string
): MemberPromptIdentity {
  const row = store.db
    .prepare('SELECT id, kind, display_name, role, status FROM team_members WHERE id = ? AND project_id = ?')
    .get(memberId, projectId) as
    | { id?: string; kind?: string; display_name?: string; role?: string; status?: string }
    | undefined
  if (!row || !row.id) {
    throw new Error(`MEMBER_NOT_FOUND: 成员不存在或不属于当前项目：${memberId}`)
  }
  const kind = String(row.kind) as ProjectMemberKind
  if (kind === 'manager' && hasMemberAuthorityTables(store.db)) {
    const seeded = ensureManagerAuthorityProfile(store, projectId)
    if (seeded && seeded.memberId === memberId) {
      return {
        memberId,
        kind: 'manager',
        displayName: seeded.displayName,
        tagline: seeded.tagline,
        instructions: seeded.instructions
      }
    }
  }
  const profileRow = hasMemberAuthorityTables(store.db)
    ? readMemberProfileTableRow(store, projectId, memberId)
    : undefined
  const tagline = profileRow ? String(profileRow.tagline ?? '') : ''
  const instructions = profileRow ? String(profileRow.instructions ?? '') : ''
  return {
    memberId,
    kind,
    displayName: String(row.display_name ?? ''),
    tagline,
    instructions
  }
}

