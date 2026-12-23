import type { RuntimeProviderId } from './contracts'

export type ProjectMemberKind = 'user' | 'manager' | 'agent'
export type ProjectMemberStatus = 'active' | 'inactive'
export type ProjectMemberPresence = 'online' | 'busy' | 'blocked' | 'offline'

export interface ProjectMember {
  memberId: string
  projectId: string
  kind: ProjectMemberKind
  displayName: string
  role: string
  status: ProjectMemberStatus
  presence: ProjectMemberPresence
  shortId: string
}

export interface MemberCapabilities {
  canViewProfile: boolean
  canEditProfile: boolean
  canEditInstructions: boolean
  canChangeRuntime: boolean
  canStartDirectChat: boolean
  canAssignTasks: boolean
  canDeactivate: boolean
  canManageAgents: boolean
  canApprovePlans: boolean
}

export interface MemberSummary extends ProjectMember {
  tagline: string
  mentionLabel: string
  capabilities: MemberCapabilities
}

export interface MemberProfile {
  displayName: string
  tagline: string
  instructions: string
}

export interface MemberRuntimePreference {
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
  endpointId: string | null
}

export interface MemberWorkSummary {
  currentTaskIds: string[]
  recentArtifactRefs: string[]
  continuity: 'live' | 'resumed' | 'rebuilt' | 'evidence_only' | 'blocked' | null
}

export interface MemberProfileDetail extends MemberSummary {
  instructions: string
  runtimePreference: MemberRuntimePreference | null
  effectiveRuntimeSource: 'member' | 'project_role' | 'global_default' | 'none'
  work: MemberWorkSummary | null
  profileRevision: number
}

export type MemberProfileDraft = Pick<
  MemberProfile,
  'displayName' | 'tagline' | 'instructions'
>

export const MEMBER_PROFILE_LIMITS = {
  displayName: 80,
  tagline: 120,
  instructions: 4000
} as const

export type MemberProfileFieldName = 'displayName' | 'tagline' | 'instructions'
export type MemberProfileFieldCode = 'REQUIRED' | 'TOO_LONG' | 'CONTROL_CHAR' | 'NEWLINE' | 'INVALID_TYPE'

export interface MemberProfileFieldError {
  field: MemberProfileFieldName
  code: MemberProfileFieldCode
  message: string
}

export type MemberProfileDraftValidationResult =
  | { ok: true; value: MemberProfileDraft }
  | { ok: false; fieldErrors: MemberProfileFieldError[] }

function codePointLength(text: string): number {
  return [...text].length
}

// eslint-disable-next-line no-control-regex
const DISALLOWED_INLINE_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/

/** Manager 与 Agent 共用的资料校验：trim、按码点计数、控制字符与换行规则一致。 */
export function validateMemberProfileDraft(input: {
  displayName: unknown
  tagline: unknown
  instructions: unknown
}): MemberProfileDraftValidationResult {
  const fieldErrors: MemberProfileFieldError[] = []

  if (typeof input.displayName !== 'string') {
    fieldErrors.push({ field: 'displayName', code: 'INVALID_TYPE', message: '名字必须是字符串' })
  }
  if (typeof input.tagline !== 'string') {
    fieldErrors.push({ field: 'tagline', code: 'INVALID_TYPE', message: '一句话定位必须是字符串' })
  }
  if (typeof input.instructions !== 'string') {
    fieldErrors.push({ field: 'instructions', code: 'INVALID_TYPE', message: '工作方式说明必须是字符串' })
  }
  if (fieldErrors.length > 0) return { ok: false, fieldErrors }

  const displayName = (input.displayName as string).trim()
  const tagline = (input.tagline as string).trim()
  const instructions = (input.instructions as string).trim()

  if (!displayName) {
    fieldErrors.push({ field: 'displayName', code: 'REQUIRED', message: '名字不能为空' })
  } else if (codePointLength(displayName) > MEMBER_PROFILE_LIMITS.displayName) {
    fieldErrors.push({
      field: 'displayName',
      code: 'TOO_LONG',
      message: `名字最多 ${MEMBER_PROFILE_LIMITS.displayName} 个字符`
    })
  } else if (/\r|\n/.test(input.displayName as string)) {
    fieldErrors.push({ field: 'displayName', code: 'NEWLINE', message: '名字不能包含换行' })
  } else if (DISALLOWED_INLINE_CONTROL.test(input.displayName as string)) {
    fieldErrors.push({ field: 'displayName', code: 'CONTROL_CHAR', message: '名字不能包含控制字符' })
  }

  if (codePointLength(tagline) > MEMBER_PROFILE_LIMITS.tagline) {
    fieldErrors.push({
      field: 'tagline',
      code: 'TOO_LONG',
      message: `一句话定位最多 ${MEMBER_PROFILE_LIMITS.tagline} 个字符`
    })
  } else if (DISALLOWED_INLINE_CONTROL.test(tagline)) {
    fieldErrors.push({ field: 'tagline', code: 'CONTROL_CHAR', message: '一句话定位不能包含控制字符' })
  }

  if (codePointLength(instructions) > MEMBER_PROFILE_LIMITS.instructions) {
    fieldErrors.push({
      field: 'instructions',
      code: 'TOO_LONG',
      message: `工作方式说明最多 ${MEMBER_PROFILE_LIMITS.instructions} 个字符`
    })
  } else if (DISALLOWED_INLINE_CONTROL.test(instructions)) {
    fieldErrors.push({ field: 'instructions', code: 'CONTROL_CHAR', message: '工作方式说明不能包含控制字符' })
  }

  if (fieldErrors.length > 0) return { ok: false, fieldErrors }
  return { ok: true, value: { displayName, tagline, instructions } }
}

export interface SaveMemberProfileInput {
  projectId: string
  memberId: string
  displayName: string
  tagline: string
  instructions: string
  expectedRevision: number
  clientRequestId?: string
}

export interface SaveMemberRuntimePreferenceInput {
  projectId: string
  memberId: string
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
  endpointId?: string | null
  expectedRevision?: number
}

export interface MemberProfileRepository {
  getDetail(projectId: string, memberId: string): MemberProfileDetail | null
  saveProfile(input: SaveMemberProfileInput): MemberProfileDetail
  saveRuntimePreference(input: SaveMemberRuntimePreferenceInput): MemberProfileDetail
}

export interface MemberPromptIdentity {
  memberId: string
  kind: ProjectMemberKind
  displayName: string
  tagline: string
  instructions: string
}

export type MemberRuntimeResolutionSource =
  | 'run_session_snapshot'
  | 'task_explicit'
  | 'member_preference'
  | 'project_role'
  | 'global_default'
  | 'none'

export interface RuntimeConfigSnapshot {
  runtimeId: string | null
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  nativeSessionId?: string | null
}

export type MemberRuntimeAvailabilityCheck =
  | boolean
  | { available: boolean; reason?: string | null }

export interface ResolveMemberRuntimeInput {
  snapshot?: RuntimeConfigSnapshot | null
  taskExplicit?: RuntimeConfigSnapshot | null
  memberPreference?: MemberRuntimePreference | null
  projectRoleBinding?: RuntimeConfigSnapshot | null
  globalDefault?: RuntimeConfigSnapshot | null
  isRuntimeAvailable?: (runtimeId: string) => MemberRuntimeAvailabilityCheck
}

export interface ResolvedMemberRuntime extends MemberRuntimePreference {
  nativeSessionId: string | null
  source: MemberRuntimeResolutionSource
  priority: 1 | 2 | 3 | 4 | 5 | 0
  effectiveRuntimeSource: 'member' | 'project_role' | 'global_default' | 'none'
  available: boolean
  reasonCode: string | null
  reason: string | null
}

export type MemberRouteReceiptStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'blocked'
  | 'deferred'
  | 'uncertain'
  | 'cancelled'
  | 'stored'

export interface MemberRouteReceipt {
  memberId: string
  kind: ProjectMemberKind
  displayName: string
  route: 'manager_bot' | 'team_delivery'
  status: MemberRouteReceiptStatus
  deliveryId: string | null
  reasonCode: string | null
  reason: string | null
  replyMessageId: string | null
}
