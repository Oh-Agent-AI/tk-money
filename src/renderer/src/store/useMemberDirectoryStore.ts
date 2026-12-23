import { useEffect } from 'react'
import { create } from 'zustand'
import type {
  MemberProfileDetail,
  MemberSummary,
  ProjectMemberPresence,
  ProjectMemberStatus,
  SaveMemberProfileInput,
  SaveMemberRuntimePreferenceInput
} from '@shared/member-contracts'
import type { GroupMember } from '@shared/team-contracts'
import { useAdeStore } from './useAdeStore'
import { useBotStore } from './useBotStore'
import { useTeamStore } from './useTeamStore'

export const MEMBER_DIRECTORY_POLL_MS = 5_000
const TEAM_CHANGED_DEBOUNCE_MS = 150

const EMPTY_SUMMARIES: MemberSummary[] = []
const EMPTY_GROUP_META: { title: string; description: string } | null = null

export function memberDetailKey(projectId: string, memberId: string): string {
  return `${projectId}:${memberId}`
}

/** 从详情 DTO 显式摘出公共摘要字段：公共目录绝不携带 instructions。 */
export function summaryFromDetail(detail: MemberProfileDetail): MemberSummary {
  return {
    memberId: detail.memberId,
    projectId: detail.projectId,
    kind: detail.kind,
    displayName: detail.displayName,
    role: detail.role,
    status: detail.status,
    presence: detail.presence,
    shortId: detail.shortId,
    tagline: detail.tagline,
    mentionLabel: detail.mentionLabel,
    capabilities: detail.capabilities
  }
}

export function mergeSummariesWithGroupPresence(
  summaries: readonly MemberSummary[],
  groupMembers: readonly Pick<GroupMember, 'memberId' | 'presence' | 'status'>[] | null | undefined
): MemberSummary[] {
  if (!groupMembers || groupMembers.length === 0) return summaries.slice()
  const byId = new Map(groupMembers.map((m) => [m.memberId, m]))
  return summaries.map((summary) => {
    const live = byId.get(summary.memberId)
    if (!live) return summary
    const nextStatus = live.status ?? summary.status
    return {
      ...summary,
      presence: nextStatus === 'inactive' ? 'offline' : live.presence,
      status: nextStatus
    }
  })
}

export function pickNewerDetail(
  a: MemberProfileDetail | null,
  b: MemberProfileDetail | null
): MemberProfileDetail | null {
  if (!a) return b
  if (!b) return a
  return b.profileRevision >= a.profileRevision ? b : a
}

export function upsertSummaryInList(
  list: readonly MemberSummary[],
  next: MemberSummary
): MemberSummary[] {
  const index = list.findIndex((m) => m.memberId === next.memberId)
  if (index === -1) return [...list, next]
  const copy = list.slice()
  copy[index] = next
  return copy
}

export function filterMentionableMembers(summaries: readonly MemberSummary[]): MemberSummary[] {
  return summaries.filter((m) => m.status === 'active' && m.kind !== 'user')
}

export function formatDirectoryError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return (
    raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '').trim() ||
    '加载成员目录失败'
  )
}

function syncLegacyStoresFromDetail(detail: MemberProfileDetail): void {
  const teamState = useTeamStore.getState()
  if (teamState.projectId === detail.projectId) {
    const nextMembers = teamState.members.map((member) =>
      member.id === detail.memberId
        ? { ...member, displayName: detail.displayName, status: detail.status }
        : member
    )
    if (nextMembers.some((member, index) => member !== teamState.members[index])) {
      useTeamStore.setState({ members: nextMembers })
    }
  }
  if (detail.kind === 'manager') {
    const botState = useBotStore.getState()
    if (botState.profile && botState.profile.projectId === detail.projectId) {
      useBotStore.setState({
        profile: {
          ...botState.profile,
          name: detail.displayName,
          tagline: detail.tagline,
          instructions: detail.instructions
        }
      })
    }
  }
}

export interface MemberDirectoryState {
  summariesByProject: Record<string, MemberSummary[]>
  groupMetaByProject: Record<string, { title: string; description: string }>
  detailsByKey: Record<string, MemberProfileDetail>
  loadingSummariesByProject: Record<string, boolean>
  summariesErrorByProject: Record<string, string | null>
  loadingDetailByKey: Record<string, boolean>
  detailErrorByKey: Record<string, string | null>

  refreshSummaries: (projectId: string) => Promise<MemberSummary[]>
  ensureProject: (projectId: string) => () => void
  loadDetail: (
    projectId: string,
    memberId: string,
    options?: { force?: boolean }
  ) => Promise<MemberProfileDetail | null>
  applyProfileDetail: (detail: MemberProfileDetail) => void
  patchPresence: (
    projectId: string,
    entries: readonly { memberId: string; presence: ProjectMemberPresence; status?: ProjectMemberStatus }[]
  ) => void
  saveProfile: (input: SaveMemberProfileInput) => Promise<MemberProfileDetail>
  saveRuntimePreference: (input: SaveMemberRuntimePreferenceInput) => Promise<MemberProfileDetail>
  saveGroupMeta: (input: { projectId: string; title: string; description: string }) => Promise<{ title: string; description: string }>
  getDetailCached: (projectId: string, memberId: string) => MemberProfileDetail | null
  resetForTests: () => void
}

const initialDirectoryState = {
  summariesByProject: {} as Record<string, MemberSummary[]>,
  groupMetaByProject: {} as Record<string, { title: string; description: string }>,
  detailsByKey: {} as Record<string, MemberProfileDetail>,
  loadingSummariesByProject: {} as Record<string, boolean>,
  summariesErrorByProject: {} as Record<string, string | null>,
  loadingDetailByKey: {} as Record<string, boolean>,
  detailErrorByKey: {} as Record<string, string | null>
}

const summaryInflight = new Map<string, Promise<MemberSummary[]>>()
const summaryGeneration = new Map<string, number>()
const detailInflight = new Map<string, Promise<MemberProfileDetail | null>>()
const detailGeneration = new Map<string, number>()
const projectSubscriptions = new Map<
  string,
  { refs: number; stop: () => void }
>()

function clearSubscriptions(): void {
  for (const entry of projectSubscriptions.values()) entry.stop()
  projectSubscriptions.clear()
}

export const useMemberDirectoryStore = create<MemberDirectoryState>((set, get) => ({
  ...initialDirectoryState,

  refreshSummaries: (projectId) => {
    if (!projectId) return Promise.resolve([])
    const existing = summaryInflight.get(projectId)
    if (existing) return existing
    if (typeof window === 'undefined' || !window.ade?.member) {
      return Promise.reject(new Error('成员目录接口不可用'))
    }

    const gen = (summaryGeneration.get(projectId) ?? 0) + 1
    summaryGeneration.set(projectId, gen)
    set((s) => ({
      loadingSummariesByProject: { ...s.loadingSummariesByProject, [projectId]: true }
    }))

    const task = (async () => {
      try {
        const [list, group] = await Promise.all([
          window.ade.member.list(projectId),
          window.ade.team?.group
            ? window.ade.team.group({ projectId }).catch(() => null)
            : Promise.resolve(null)
        ])
        if (summaryGeneration.get(projectId) !== gen) {
          return get().summariesByProject[projectId] ?? list
        }
        const merged = mergeSummariesWithGroupPresence(list, group?.members)
        set((s) => ({
          summariesByProject: { ...s.summariesByProject, [projectId]: merged },
          groupMetaByProject: group
            ? {
                ...s.groupMetaByProject,
                [projectId]: { title: group.title, description: group.description }
              }
            : s.groupMetaByProject,
          loadingSummariesByProject: { ...s.loadingSummariesByProject, [projectId]: false },
          summariesErrorByProject: { ...s.summariesErrorByProject, [projectId]: null }
        }))
        const teamState = useTeamStore.getState()
        if (group && teamState.projectId === projectId) {
          useTeamStore.setState({ groupTitle: group.title })
        }
        if (teamState.projectId === projectId) {
          const existingById = new Map(teamState.members.map((member) => [member.id, member]))
          const nextMembers = merged.map((summary) => {
            const existing = existingById.get(summary.memberId)
            return existing
              ? {
                  ...existing,
                  displayName: summary.displayName,
                  role: summary.role,
                  status: summary.status
                }
              : {
                  id: summary.memberId,
                  projectId: summary.projectId,
                  kind: summary.kind,
                  displayName: summary.displayName,
                  role: summary.role,
                  runtimeBindingRef: null,
                  status: summary.status,
                  createdAt: ''
                }
          })
          useTeamStore.setState({ members: nextMembers })
        }
        return merged
      } catch (err) {
        if (summaryGeneration.get(projectId) === gen) {
          set((s) => ({
            loadingSummariesByProject: { ...s.loadingSummariesByProject, [projectId]: false },
            summariesErrorByProject: {
              ...s.summariesErrorByProject,
              [projectId]: formatDirectoryError(err)
            }
          }))
        }
        throw err
      }
    })()

    const tracked = task.finally(() => {
      if (summaryInflight.get(projectId) === tracked) {
        summaryInflight.delete(projectId)
      }
    })
    summaryInflight.set(projectId, tracked)
    return tracked
  },

  ensureProject: (projectId) => {
    if (!projectId || typeof window === 'undefined') return () => {}
    const existing = projectSubscriptions.get(projectId)
    if (existing) {
      existing.refs += 1
    } else {
      let timer: ReturnType<typeof setTimeout> | null = null
      const scheduleRefresh = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          void get().refreshSummaries(projectId).catch(() => {})
        }, TEAM_CHANGED_DEBOUNCE_MS)
      }
      const unsubscribeTeam = window.ade?.team?.onChanged?.((hint) => {
        if (hint?.projectId === projectId) scheduleRefresh()
      })
      const interval = setInterval(() => {
        void get().refreshSummaries(projectId).catch(() => {})
      }, MEMBER_DIRECTORY_POLL_MS)
      void get().refreshSummaries(projectId).catch(() => {})

      const stop = () => {
        unsubscribeTeam?.()
        clearInterval(interval)
        if (timer) clearTimeout(timer)
      }
      projectSubscriptions.set(projectId, { refs: 1, stop })
      return () => {
        const current = projectSubscriptions.get(projectId)
        if (!current) return
        current.refs -= 1
        if (current.refs <= 0) {
          current.stop()
          projectSubscriptions.delete(projectId)
        }
      }
    }

    return () => {
      const current = projectSubscriptions.get(projectId)
      if (!current) return
      current.refs -= 1
      if (current.refs <= 0) {
        current.stop()
        projectSubscriptions.delete(projectId)
      }
    }
  },

  loadDetail: (projectId, memberId, options) => {
    const key = memberDetailKey(projectId, memberId)
    if (!options?.force) {
      const cached = get().detailsByKey[key]
      if (cached) return Promise.resolve(cached)
      const inflight = detailInflight.get(key)
      if (inflight) return inflight
    } else {
      const inflight = detailInflight.get(key)
      if (inflight) return inflight
    }
    if (typeof window === 'undefined' || !window.ade?.member) {
      return Promise.resolve(null)
    }

    const gen = (detailGeneration.get(key) ?? 0) + 1
    detailGeneration.set(key, gen)
    set((s) => ({
      loadingDetailByKey: { ...s.loadingDetailByKey, [key]: true },
      detailErrorByKey: { ...s.detailErrorByKey, [key]: null }
    }))

    const task = (async () => {
      try {
        const detail = await window.ade.member.getDetail({ projectId, memberId })
        if (detailGeneration.get(key) === gen) {
          set((s) => ({
            detailsByKey: detail ? { ...s.detailsByKey, [key]: detail } : s.detailsByKey,
            loadingDetailByKey: { ...s.loadingDetailByKey, [key]: false },
            detailErrorByKey: { ...s.detailErrorByKey, [key]: null }
          }))
        }
        return detail
      } catch (err) {
        if (detailGeneration.get(key) === gen) {
          set((s) => ({
            loadingDetailByKey: { ...s.loadingDetailByKey, [key]: false },
            detailErrorByKey: {
              ...s.detailErrorByKey,
              [key]: formatDirectoryError(err)
            }
          }))
        }
        throw err
      }
    })()

    const tracked = task.finally(() => {
      if (detailInflight.get(key) === tracked) {
        detailInflight.delete(key)
      }
    })
    detailInflight.set(key, tracked)
    return tracked
  },

  applyProfileDetail: (detail) => {
    const key = memberDetailKey(detail.projectId, detail.memberId)
    const gen = (detailGeneration.get(key) ?? 0) + 1
    detailGeneration.set(key, gen)
    set((s) => {
      const previousSummary = (s.summariesByProject[detail.projectId] ?? []).find(
        (m) => m.memberId === detail.memberId
      )
      const summary = summaryFromDetail(detail)
      if (previousSummary && detail.status === 'active') {
        summary.presence = previousSummary.presence
      }
      return {
        detailsByKey: { ...s.detailsByKey, [key]: detail },
        summariesByProject: {
          ...s.summariesByProject,
          [detail.projectId]: upsertSummaryInList(
            s.summariesByProject[detail.projectId] ?? [],
            summary
          )
        }
      }
    })
    syncLegacyStoresFromDetail(detail)
  },

  patchPresence: (projectId, entries) => {
    set((s) => {
      const current = s.summariesByProject[projectId]
      if (!current) return s
      const byId = new Map(entries.map((entry) => [entry.memberId, entry]))
      const next = current.map((summary) => {
        const update = byId.get(summary.memberId)
        if (!update) return summary
        return {
          ...summary,
          status: update.status ?? summary.status,
          presence: update.status === 'inactive' ? 'offline' : update.presence
        }
      })
      return { summariesByProject: { ...s.summariesByProject, [projectId]: next } }
    })
  },

  saveProfile: async (input) => {
    const detail = await window.ade.member.saveProfile(input)
    get().applyProfileDetail(detail)
    return detail
  },

  saveRuntimePreference: async (input) => {
    const detail = await window.ade.member.saveRuntimePreference(input)
    get().applyProfileDetail(detail)
    if (useAdeStore.getState().loadRuntimeBindings) {
      await useAdeStore.getState().loadRuntimeBindings(input.projectId).catch(() => {})
    }
    return detail
  },

  saveGroupMeta: async (input) => {
    const saved = await window.ade.team.editGroup({
      projectId: input.projectId,
      kind: 'group',
      title: input.title,
      description: input.description
    })
    const meta = { title: saved.title, description: saved.description }
    set((s) => ({
      groupMetaByProject: { ...s.groupMetaByProject, [input.projectId]: meta }
    }))
    if (useTeamStore.getState().projectId === input.projectId) {
      useTeamStore.setState({ groupTitle: meta.title })
    }
    return meta
  },

  getDetailCached: (projectId, memberId) =>
    get().detailsByKey[memberDetailKey(projectId, memberId)] ?? null,

  resetForTests: () => {
    clearSubscriptions()
    summaryInflight.clear()
    summaryGeneration.clear()
    detailInflight.clear()
    detailGeneration.clear()
    set({ ...initialDirectoryState })
  }
}))

export function useProjectMemberSummaries(projectId: string | null | undefined): MemberSummary[] {
  return useMemberDirectoryStore((s) =>
    projectId ? s.summariesByProject[projectId] ?? EMPTY_SUMMARIES : EMPTY_SUMMARIES
  )
}

export function useProjectMemberDirectory(projectId: string | null | undefined) {
  const members = useProjectMemberSummaries(projectId)
  const groupMeta = useMemberDirectoryStore((s) =>
    projectId ? s.groupMetaByProject[projectId] ?? EMPTY_GROUP_META : EMPTY_GROUP_META
  )
  const loading = useMemberDirectoryStore((s) =>
    projectId ? s.loadingSummariesByProject[projectId] === true : false
  )
  const error = useMemberDirectoryStore((s) =>
    projectId ? s.summariesErrorByProject[projectId] ?? null : null
  )

  useEffect(() => {
    if (!projectId) return
    return useMemberDirectoryStore.getState().ensureProject(projectId)
  }, [projectId])

  return { members, groupMeta, loading, error }
}
