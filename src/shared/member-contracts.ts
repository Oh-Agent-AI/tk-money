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
