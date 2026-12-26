import type { RuntimeProviderId } from '../../shared/contracts'
import { displayManagerName } from '../../shared/bot-profile'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import {
  validateMemberProfileDraft,
  type MemberCapabilities,
  type MemberProfileDetail,
  type MemberProfileFieldError,
  type MemberProfileRepository,
  type MemberRuntimePreference,
  type MemberSummary,
  type MemberWorkSummary,
  type ProjectMemberKind,
  type ProjectMemberPresence,
  type SaveMemberProfileInput,
  type SaveMemberRuntimePreferenceInput
} from '../../shared/member-contracts'
import type { TeamMemberPresence, TeamMemberView } from '../../shared/team-contracts'
import {
  ensureOrchestratorConfigState,
  getOrchestratorConfig,
  ORCHESTRATOR_CONFIG_POINTER,
  updateOrchestratorConfig
} from '../db/orchestrator-config'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction, type SqlRow } from '../db/store-shared'
import { ensureDefaultTeam, listTeamMembers } from '../db/team-collaboration'
import {
  getTeamMemberRow,
  resolveMemberPresence,
  teamMemberMentionLabel
} from '../db/team-member-lifecycle'
import { evaluateMemberEngineDeliveryVerification } from '../db/team-member-lifecycle'
import { getMemberPromptIdentity } from './identity'
import {
  defaultShortIdForMember,
  ensureManagerAuthorityProfile,
  readMemberLifecycleRow,
  readMemberProfileTableRow,
  readMemberRuntimePrefRow,
  runtimePrefFromRow,
  upsertMemberLifecycleFields,
  upsertMemberProfileFields,
  upsertMemberRuntimePrefFields
} from './member-storage'
import { resolveMemberRuntimeForMember } from './runtime-resolver'

export { getMemberPromptIdentity } from './identity'

export class MemberProfileError extends Error {
  readonly code: string
  readonly fieldErrors: MemberProfileFieldError[]
  readonly expectedRevision?: number
  readonly actualRevision?: number

  constructor(
    code: string,
    message: string,
    extra?: {
      fieldErrors?: MemberProfileFieldError[]
      expectedRevision?: number
      actualRevision?: number
    }
  ) {
    super(`${code}: ${message}`)
    this.name = 'MemberProfileError'
    this.code = code
    this.fieldErrors = extra?.fieldErrors ?? []
    if (extra?.expectedRevision !== undefined) this.expectedRevision = extra.expectedRevision
    if (extra?.actualRevision !== undefined) this.actualRevision = extra.actualRevision
  }
}

function failMember(
  code: string,
  message: string,
  extra?: ConstructorParameters<typeof MemberProfileError>[2]
): never {
  throw new MemberProfileError(code, message, extra)
}

export function computeMemberCapabilities(
  member: Pick<TeamMemberView, 'kind' | 'status'>
): MemberCapabilities {
  const active = member.status === 'active'
  if (member.kind === 'user') {
    return {
      canViewProfile: true,
      canEditProfile: false,
      canEditInstructions: false,
      canChangeRuntime: false,
      canStartDirectChat: false,
      canAssignTasks: false,
      canDeactivate: false,
      canManageAgents: true,
      canApprovePlans: true
    }
  }
  if (member.kind === 'manager') {
    return {
      canViewProfile: true,
      canEditProfile: active,
      canEditInstructions: active,
      canChangeRuntime: active,
      canStartDirectChat: false,
      canAssignTasks: active,
      canDeactivate: false,
      canManageAgents: active,
      canApprovePlans: false
    }
  }
  return {
    canViewProfile: true,
    canEditProfile: active,
    canEditInstructions: active,
    canChangeRuntime: active,
    canStartDirectChat: active,
    canAssignTasks: active,
    canDeactivate: active,
    canManageAgents: false,
    canApprovePlans: false
  }
}

export interface MemberProfileRepositoryOptions {
  actor?: string
  sessionPresence?: (sessionId: string) => TeamMemberPresence
}

const CONTINUITY_MODES = new Set<MemberWorkSummary['continuity']>([
  'live',
  'resumed',
  'rebuilt',
  'evidence_only',
  'blocked',
  null
])

export interface ExtendedMemberProfileRepository extends MemberProfileRepository {
  listSummaries(projectId: string): MemberSummary[]
  getSummary(projectId: string, memberId: string): MemberSummary | null
}

/**
 * v52 成员资料/偏好仓储：唯一权威为
 * - team_members.display_name（显示名）
 * - team_member_profiles（tagline/instructions/revision）
 * - team_member_runtime_prefs（成员级运行偏好；Manager 与 coordinator 投影同事务同步）
 * - team_member_lifecycle / team_member_task_grants（生命周期与显式任务授权）
 */
export function createMemberProfileRepository(
  store: AdeStore,
  options: MemberProfileRepositoryOptions = {}
): ExtendedMemberProfileRepository {
  const actor = options.actor ?? 'user'

  function ensureRowsForMember(member: TeamMemberView): void {
    if (member.kind === 'manager') {
      ensureManagerAuthorityProfile(store, member.projectId)
      return
    }
    const now = nowIso()
    if (!readMemberProfileTableRow(store, member.projectId, member.id)) {
      upsertMemberProfileFields(store, {
        projectId: member.projectId,
        memberId: member.id,
        tagline: '',
        instructions: '',
        revision: 0,
        updatedAt: now
      })
    }
    if (!readMemberRuntimePrefRow(store, member.projectId, member.id)) {
      upsertMemberRuntimePrefFields(store, {
        projectId: member.projectId,
        memberId: member.id,
        runtimeId: null,
        modelOverride: null,
        effort: null,
        endpointId: null,
        revision: 0,
        updatedAt: now
      })
    }
    if (!readMemberLifecycleRow(store, member.projectId, member.id)) {
      upsertMemberLifecycleFields(store, member.projectId, member.id, {
        shortId: defaultShortIdForMember(member.id),
        scope: 'project',
        mode: 'work',
        discussOnly: false,
        tools: [],
        estimatedCostUsd: 0,
        createdBy: actor,
        requestId: null,
        deactivation: null,
        reason: ''
      }, now)
    }
  }

  function projectPresence(member: TeamMemberView): ProjectMemberPresence {
    if (member.status === 'inactive') return 'offline'
    if (member.kind === 'user') return 'online'
    const sessionRows = store.db
      .prepare(
        `SELECT id, member_id, surface FROM agent_sessions WHERE project_id = ? AND status = 'active'`
      )
      .all(member.projectId) as SqlRow[]
    const sessionPresences: TeamMemberPresence[] = []
    for (const row of sessionRows) {
      const matches =
        row.member_id != null
          ? String(row.member_id) === member.id
          : member.kind === 'manager' && String(row.surface) === 'bot'
      if (!matches) continue
      sessionPresences.push(options.sessionPresence ? options.sessionPresence(String(row.id)) : 'online')
    }
    const deliveries = store.db
      .prepare(
        `SELECT state FROM team_deliveries
          WHERE project_id = ? AND recipient_member_id = ? AND state IN ('processing', 'blocked', 'uncertain')`
      )
      .all(member.projectId, member.id) as SqlRow[]
    const tasks = store.db
      .prepare(
        `SELECT status FROM tasks
          WHERE project_id = ? AND status IN ('running', 'needs_you')
            AND (assignee_member_id = ? OR (assignee_member_id IS NULL AND assignee = ?))`
      )
      .all(member.projectId, member.id, member.displayName) as SqlRow[]
    return resolveMemberPresence(
      member,
      sessionPresences,
      deliveries.map((row) => String(row.state)),
      new Set(tasks.map((row) => String(row.status) as 'running' | 'needs_you'))
    )
  }

  function buildSummary(member: TeamMemberView): MemberSummary {
    const lifecycle = readMemberLifecycleRow(store, member.projectId, member.id)
    const shortId = lifecycle?.short_id ? String(lifecycle.short_id) : defaultShortIdForMember(member.id)
    const profileRow = readMemberProfileTableRow(store, member.projectId, member.id)
    const rawTagline = profileRow ? String(profileRow.tagline ?? '') : ''
    const tagline = member.kind === 'manager' ? rawTagline : (rawTagline || member.role || '')
    const displayName = member.kind === 'manager' ? displayManagerName(member.displayName) : member.displayName
    return {
      memberId: member.id,
      projectId: member.projectId,
      kind: member.kind as ProjectMemberKind,
      displayName,
      role: member.role,
      status: member.status,
      presence: projectPresence(member),
      shortId,
      tagline,
      mentionLabel: teamMemberMentionLabel({ ...member, displayName }, shortId, tagline || member.role),
      capabilities: computeMemberCapabilities(member)
    } satisfies MemberSummary
  }

  function buildWork(member: TeamMemberView): MemberWorkSummary | null {
    if (member.kind === 'user') return null
    const rows = store.db
      .prepare(
        `SELECT id FROM tasks
          WHERE project_id = ? AND status IN ('todo', 'running', 'needs_you')
            AND (
              assignee_member_id = ?
              OR id IN (SELECT task_id FROM team_member_task_grants WHERE project_id = ? AND member_id = ?)
            )
          ORDER BY updated_at DESC, created_at DESC`
      )
      .all(member.projectId, member.id, member.projectId, member.id) as SqlRow[]
    const artifacts = store.db
      .prepare(
        `SELECT a.id FROM assets a
          LEFT JOIN tasks t ON t.id = a.task_id
          WHERE a.project_id = ? AND (
            t.assignee_member_id = ?
            OR (t.assignee_member_id IS NULL AND t.assignee = ?)
            OR (a.run_id IS NOT NULL AND a.run_id IN (
              SELECT l.run_id FROM agent_session_run_links l
               INNER JOIN agent_sessions s ON s.id = l.session_id
               WHERE l.project_id = ? AND s.member_id = ?
            ))
          )
          ORDER BY a.created_at DESC, a.rowid DESC LIMIT 20`
      )
      .all(member.projectId, member.id, member.displayName, member.projectId, member.id) as SqlRow[]
    const continuityRow = store.db
      .prepare(
        `SELECT continuity_mode FROM team_continuity_records
          WHERE project_id = ? AND member_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(member.projectId, member.id) as SqlRow | undefined
    const rawMode = continuityRow ? String(continuityRow.continuity_mode) as MemberWorkSummary['continuity'] : null
    return {
      currentTaskIds: rows.map((row) => String(row.id)),
      recentArtifactRefs: artifacts.map((row) => `artifact:${String(row.id)}`),
      continuity: CONTINUITY_MODES.has(rawMode) ? rawMode : null
    }
  }

  function currentRevision(projectId: string, memberId: string): number {
    const profileRow = readMemberProfileTableRow(store, projectId, memberId)
    const prefRow = readMemberRuntimePrefRow(store, projectId, memberId)
    return Math.max(Number(profileRow?.revision ?? 0), Number(prefRow?.revision ?? 0))
  }

  function getDetail(projectId: string, memberId: string): MemberProfileDetail | null {
    if (!store.getProject(projectId)) return null
    ensureDefaultTeam(store, projectId)
    let member = getTeamMemberRow(store, projectId, memberId)
    if (!member) return null
    if (member.kind === 'manager') {
      ensureManagerAuthorityProfile(store, projectId)
      member = getTeamMemberRow(store, projectId, memberId) ?? member
    }
    const profileRow = readMemberProfileTableRow(store, projectId, memberId)
    const summary = buildSummary(member)
    const managerConfig = member.kind === 'manager' ? getOrchestratorConfig(store, projectId) : null
    const runtimePreference: MemberRuntimePreference | null = managerConfig
      ? managerConfig.runtimeId
        ? {
            runtimeId: managerConfig.runtimeId,
            modelOverride: managerConfig.modelOverride,
            effort: managerConfig.effort,
            endpointId: managerConfig.endpointId
          }
        : null
      : runtimePrefFromRow(readMemberRuntimePrefRow(store, projectId, memberId))
    const resolution = resolveMemberRuntimeForMember(store, { projectId, memberId })
    return {
      ...summary,
      instructions: profileRow ? String(profileRow.instructions ?? '') : '',
      runtimePreference,
      effectiveRuntimeSource: resolution.effectiveRuntimeSource,
      work: buildWork(member),
      // Manager 的保存版本就是配置版本，过期页面不能覆盖更新后的配置。
      profileRevision: managerConfig ? managerConfig.configVersion : currentRevision(projectId, memberId)
    } satisfies MemberProfileDetail
  }

  function assertEditableMember(
    projectId: string,
    memberId: string,
    capability: 'canEditProfile' | 'canChangeRuntime'
  ): TeamMemberView {
    if (!store.getProject(projectId)) failMember('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
    const member = getTeamMemberRow(store, projectId, memberId)
    if (!member) failMember('MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${memberId}`)
    if (member.status !== 'active') failMember('MEMBER_INACTIVE', `成员已停用，不能修改资料或运行偏好：${memberId}`)
    const caps = computeMemberCapabilities(member)
    if (!caps[capability]) failMember('MEMBER_CAPABILITY_DENIED', `当前成员身份不允许执行该操作：${memberId}`)
    return member
  }

  function assertExpectedRevision(projectId: string, memberId: string, expected: number | undefined): number {
    const current = currentRevision(projectId, memberId)
    if (expected !== undefined && expected !== current) {
      failMember('MEMBER_REVISION_CONFLICT', '成员资料已被其他入口修改，请刷新后重试（版本冲突）', {
        expectedRevision: expected,
        actualRevision: current
      })
    }
    return current
  }

  function saveProfile(input: SaveMemberProfileInput): MemberProfileDetail {
    return withTransaction(store, () => {
      const member = assertEditableMember(input.projectId, input.memberId, 'canEditProfile')
      if (member.kind === 'manager') {
        const validation = validateMemberProfileDraft(input)
        if (!validation.ok) {
          failMember('MEMBER_PROFILE_INVALID', validation.fieldErrors[0]!.message, {
            fieldErrors: validation.fieldErrors
          })
        }
        const version = ensureOrchestratorConfigState(store, input.projectId)
        if (input.expectedRevision !== version) {
          failMember('MEMBER_REVISION_CONFLICT', 'Manager 配置已在其他位置修改，请刷新后重试（版本冲突）', {
            expectedRevision: input.expectedRevision,
            actualRevision: version
          })
        }
        const result = updateOrchestratorConfig(store, {
          projectId: input.projectId,
          expectedConfigVersion: input.expectedRevision,
          name: validation.value.displayName,
          tagline: validation.value.tagline,
          instructions: validation.value.instructions
        })
        if (!result.ok) {
          failMember('MEMBER_REVISION_CONFLICT', result.reason ?? ORCHESTRATOR_CONFIG_POINTER)
        }
        return getDetail(input.projectId, input.memberId)!
      }
      const validation = validateMemberProfileDraft(input)
      if (!validation.ok) {
        failMember('MEMBER_PROFILE_INVALID', validation.fieldErrors[0]!.message, {
          fieldErrors: validation.fieldErrors
        })
      }
      const value = validation.value
      ensureRowsForMember(member)
      const rev = assertExpectedRevision(input.projectId, input.memberId, input.expectedRevision)
      const now = nowIso()

      if (member.displayName !== value.displayName) {
        const legacyUnresolved = store.db
          .prepare(
            `SELECT id FROM tasks
              WHERE project_id = ? AND assignee_member_id IS NULL AND (assignee = ? OR assignee = ?)
              LIMIT 1`
          )
          .get(input.projectId, member.displayName, value.displayName) as { id?: string } | undefined
        if (legacyUnresolved) {
          failMember('MEMBER_NAME_AMBIGUOUS', '存在按姓名指派且未消歧的任务，请先按成员 ID 重新指派后再改名')
        }
      }

      store.db
        .prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ? AND project_id = ?')
        .run(value.displayName, now, member.id, input.projectId)
      upsertMemberProfileFields(store, {
        projectId: input.projectId,
        memberId: member.id,
        tagline: value.tagline,
        instructions: value.instructions,
        revision: rev + 1,
        updatedAt: now
      })
      store.db
        .prepare('UPDATE team_member_runtime_prefs SET revision = ?, updated_at = ? WHERE project_id = ? AND member_id = ?')
        .run(rev + 1, now, input.projectId, member.id)

      store.recordAudit({
        projectId: input.projectId,
        actor,
        action: 'member.profile_saved',
        eventType: 'member_profile',
        decision: 'allowed',
        reason: `更新成员「${value.displayName}」资料（版本 ${rev + 1}）`,
        metadataJson: JSON.stringify({
          memberId: member.id,
          profileRevision: rev + 1,
          clientRequestId: input.clientRequestId ?? null
        })
      })
      return getDetail(input.projectId, input.memberId)!
    })
  }

  function cleanRuntimeText(value: unknown, field: string, max: number): string | null {
    if (value === null || value === undefined) return null
    if (typeof value !== 'string') {
      failMember('MEMBER_RUNTIME_INVALID', `${field} 必须是字符串或 null`)
    }
    const trimmed = value.trim()
    if (!trimmed) return null
    if ([...trimmed].length > max) {
      failMember('MEMBER_RUNTIME_INVALID', `${field} 超过长度上限 ${max}`)
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      failMember('MEMBER_RUNTIME_INVALID', `${field} 不能包含控制字符或换行`)
    }
    return trimmed
  }

  function saveRuntimePreference(input: SaveMemberRuntimePreferenceInput): MemberProfileDetail {
    return withTransaction(store, () => {
      const member = assertEditableMember(input.projectId, input.memberId, 'canChangeRuntime')
      if (member.kind === 'manager') {
        const version = ensureOrchestratorConfigState(store, input.projectId)
        if (input.expectedRevision === undefined || input.expectedRevision !== version) {
          failMember('MEMBER_REVISION_CONFLICT', 'Manager 配置已在其他位置修改，请刷新后重试（版本冲突）', {
            expectedRevision: input.expectedRevision,
            actualRevision: version
          })
        }
        // V1.5 绑定门：Manager 也是成员（kind=manager），改绑引擎同样要求有效交付实测。
        if (input.runtimeId !== null && typeof input.runtimeId === 'string') {
          const verification = evaluateMemberEngineDeliveryVerification(store, input.runtimeId)
          if (!verification.verified) {
            failMember(
              'MEMBER_RUNTIME_NOT_VERIFIED',
              `${verification.reason ?? `引擎 ${input.runtimeId} 未通过交付实测`}；${verification.resolution ?? ''}`
            )
          }
        }
        const result = updateOrchestratorConfig(store, {
          projectId: input.projectId,
          expectedConfigVersion: input.expectedRevision,
          runtimeId: input.runtimeId,
          modelOverride: input.modelOverride,
          effort: input.effort,
          ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {}),
          clearProjectRuntime: input.runtimeId === null
        })
        if (!result.ok) {
          failMember('MEMBER_REVISION_CONFLICT', result.reason ?? ORCHESTRATOR_CONFIG_POINTER)
        }
        return getDetail(input.projectId, input.memberId)!
      }
      if (input.runtimeId !== null && (typeof input.runtimeId !== 'string' || !(RUNTIME_PROVIDER_IDS as readonly string[]).includes(input.runtimeId))) {
        failMember('MEMBER_RUNTIME_INVALID', `未知的 Runtime：${String(input.runtimeId)}`)
      }
      const modelOverride = cleanRuntimeText(input.modelOverride, 'modelOverride', 200)
      const effort = cleanRuntimeText(input.effort, 'effort', 80)
      const endpointId = cleanRuntimeText(input.endpointId ?? null, 'endpointId', 128)
      ensureRowsForMember(member)
      const rev = assertExpectedRevision(input.projectId, input.memberId, input.expectedRevision)
      // V1.5 管家自主运营 §5.3 绑定门：成员设置里改绑引擎同样要求当前身份与交付契约版本的
      // passed 交付实测。
      if (input.runtimeId !== null) {
        const verification = evaluateMemberEngineDeliveryVerification(store, input.runtimeId)
        if (!verification.verified) {
          failMember(
            'MEMBER_RUNTIME_NOT_VERIFIED',
            `${verification.reason ?? `引擎 ${input.runtimeId} 未通过交付实测`}；${verification.resolution ?? ''}`
          )
        }
      }
      const now = nowIso()

      upsertMemberRuntimePrefFields(store, {
        projectId: input.projectId,
        memberId: member.id,
        runtimeId: input.runtimeId,
        modelOverride,
        effort,
        endpointId,
        revision: rev + 1,
        updatedAt: now
      })
      store.db
        .prepare('UPDATE team_member_profiles SET revision = ? WHERE project_id = ? AND member_id = ?')
        .run(rev + 1, input.projectId, member.id)

      store.recordAudit({
        projectId: input.projectId,
        actor,
        action: 'member.runtime_preference_saved',
        eventType: 'member_runtime_preference',
        decision: 'allowed',
        reason: `更新成员「${member.displayName}」运行偏好：${input.runtimeId ?? '默认'}（版本 ${rev + 1}）`,
        metadataJson: JSON.stringify({
          memberId: member.id,
          profileRevision: rev + 1,
          runtimeId: input.runtimeId,
          endpointId
        })
      })
      return getDetail(input.projectId, input.memberId)!
    })
  }

  return {
    getDetail,
    saveProfile,
    saveRuntimePreference,
    listSummaries(projectId: string): MemberSummary[] {
      if (!store.getProject(projectId)) return []
      ensureDefaultTeam(store, projectId)
      for (const member of listTeamMembers(store, projectId)) {
        if (member.kind === 'manager') ensureManagerAuthorityProfile(store, projectId)
      }
      return listTeamMembers(store, projectId).map((member) => buildSummary(member))
    },
    getSummary(projectId: string, memberId: string): MemberSummary | null {
      if (!store.getProject(projectId)) return null
      let member = getTeamMemberRow(store, projectId, memberId)
      if (!member) return null
      if (member.kind === 'manager') {
        ensureManagerAuthorityProfile(store, projectId)
        member = getTeamMemberRow(store, projectId, memberId) ?? member
      }
      return buildSummary(member)
    }
  }
}
