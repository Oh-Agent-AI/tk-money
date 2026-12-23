import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  MemberProfileDetail,
  MemberSummary
} from '@shared/member-contracts'
import type { GroupMember } from '@shared/team-contracts'
import {
  filterMentionableMembers,
  memberDetailKey,
  mergeSummariesWithGroupPresence,
  pickNewerDetail,
  summaryFromDetail,
  useMemberDirectoryStore
} from './useMemberDirectoryStore'
import { useTeamStore } from './useTeamStore'
import { useBotStore } from './useBotStore'
import { useAdeStore } from './useAdeStore'

function caps() {
  return {
    canViewProfile: true,
    canEditProfile: true,
    canEditInstructions: true,
    canChangeRuntime: true,
    canStartDirectChat: true,
    canAssignTasks: true,
    canDeactivate: false,
    canManageAgents: false,
    canApprovePlans: false
  }
}

function summary(overrides: Partial<MemberSummary> = {}): MemberSummary {
  return {
    memberId: 'm-mgr',
    projectId: 'p1',
    kind: 'manager',
    displayName: '管家',
    role: 'coordinator',
    status: 'active',
    presence: 'online',
    shortId: 'm001',
    tagline: '统筹',
    mentionLabel: '管家',
    capabilities: caps(),
    ...overrides
  }
}

function detail(overrides: Partial<MemberProfileDetail> = {}): MemberProfileDetail {
  return {
    ...summary(),
    instructions: '原指令',
    runtimePreference: { runtimeId: 'cli_codex', modelOverride: 'gpt-5', effort: 'high', endpointId: null },
    effectiveRuntimeSource: 'member',
    work: null,
    profileRevision: 1,
    ...overrides
  }
}

function groupMember(memberId: string, presence: GroupMember['presence'], status: GroupMember['status'] = 'active') {
  return {
    memberId,
    presence,
    status,
    id: memberId,
    projectId: 'p1',
    kind: 'manager' as const,
    displayName: memberId,
    responsibility: '',
    role: 'coordinator',
    shortId: 'x',
    systemPrompt: '',
    scope: 'project',
    runtimeId: 'cli_codex'
  }
}

let originalWindow: unknown
let originalLoadBindings: unknown

beforeEach(() => {
  originalWindow = (globalThis as { window?: unknown }).window
  originalLoadBindings = useAdeStore.getState().loadRuntimeBindings
  useMemberDirectoryStore.getState().resetForTests()
  useTeamStore.setState({ projectId: null, members: [], groupTitle: null })
})

afterEach(() => {
  useMemberDirectoryStore.getState().resetForTests()
  useAdeStore.setState({ loadRuntimeBindings: originalLoadBindings as never })
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = originalWindow
  }
})

describe('统一成员目录单缓存', () => {
  it('合并 member.list 摘要与群快照实时 presence/status，且公共摘要不带 instructions', async () => {
    const list = [
      summary({ memberId: 'm-mgr' }),
      summary({ memberId: 'm-agent', kind: 'agent', displayName: '阿策', presence: 'online' })
    ]
    const listMock = vi.fn(async () => list)
    const groupMock = vi.fn(async () => ({
      title: '跨境项目组',
      description: '群简介',
      members: [
        groupMember('m-mgr', 'busy'),
        groupMember('m-agent', 'blocked', 'inactive')
      ]
    }))
    useTeamStore.setState({ projectId: 'p1', members: [] })
    ;(globalThis as { window?: unknown }).window = {
      ade: {
        member: { list: listMock },
        team: { group: groupMock }
      }
    }

    const result = await useMemberDirectoryStore.getState().refreshSummaries('p1')
    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({ memberId: 'm-mgr', presence: 'busy' })
    expect(result[1]).toMatchObject({ memberId: 'm-agent', presence: 'offline', status: 'inactive' })
    expect(useTeamStore.getState().members.map((member) => member.id)).toEqual(['m-mgr', 'm-agent'])
    expect('instructions' in result[0]).toBe(false)
    expect('instructions' in summaryFromDetail(detail())).toBe(false)
    expect(useMemberDirectoryStore.getState().groupMetaByProject.p1).toEqual({
      title: '跨境项目组',
      description: '群简介'
    })
  })

  it('并发 refreshSummaries 合并为一次请求；patchPresence 增量更新缓存', async () => {
    let resolveList!: (value: MemberSummary[]) => void
    const listMock = vi.fn(
      () =>
        new Promise<MemberSummary[]>((resolve) => {
          resolveList = resolve
        })
    )
    ;(globalThis as { window?: unknown }).window = {
      ade: { member: { list: listMock }, team: { group: vi.fn(async () => null) } }
    }

    const store = useMemberDirectoryStore.getState()
    const p1 = store.refreshSummaries('p1')
    const p2 = useMemberDirectoryStore.getState().refreshSummaries('p1')
    expect(listMock).toHaveBeenCalledTimes(1)
    resolveList([summary()])
    await Promise.all([p1, p2])

    useMemberDirectoryStore.getState().patchPresence('p1', [
      { memberId: 'm-mgr', presence: 'busy' }
    ])
    expect(useMemberDirectoryStore.getState().summariesByProject.p1[0]?.presence).toBe('busy')
  })

  it('ensureProject 多消费者共享一个 TEAM_CHANGED 订阅和轮询器，引用计数归零时清理', async () => {
    vi.useFakeTimers()
    try {
      const onChangedListeners: Array<(hint: { projectId: string }) => void> = []
      const unsubscribe = vi.fn()
      let listCalls = 0
      ;(globalThis as { window?: unknown }).window = {
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        ade: {
          member: {
            list: vi.fn(async () => {
              listCalls += 1
              return [summary()]
            })
          },
          team: {
            group: vi.fn(async () => null),
            onChanged: vi.fn((cb: (hint: { projectId: string }) => void) => {
              onChangedListeners.push(cb)
              return unsubscribe
            })
          }
        }
      }

      const store = useMemberDirectoryStore.getState()
      const releaseA = store.ensureProject('p1')
      const releaseB = store.ensureProject('p1')
      await vi.advanceTimersByTimeAsync(0)
      const callsAfterInitial = listCalls

      expect(onChangedListeners).toHaveLength(1)
      expect(window.ade.team.onChanged).toHaveBeenCalledTimes(1)

      onChangedListeners[0]!({ projectId: 'p1' })
      await vi.advanceTimersByTimeAsync(200)
      expect(listCalls).toBe(callsAfterInitial + 1)

      releaseA()
      expect(unsubscribe).not.toHaveBeenCalled()
      releaseB()
      expect(unsubscribe).toHaveBeenCalledTimes(1)

      const callsAfterRelease = listCalls
      await vi.advanceTimersByTimeAsync(15_000)
      expect(listCalls).toBe(callsAfterRelease)
    } finally {
      vi.useRealTimers()
    }
  })

  it('资料与 Runtime 保存成功后单点写穿：详情缓存、摘要列表与旧消费快照同步更新', async () => {
    const savedDetail = detail({
      displayName: '新管家名',
      tagline: '新定位',
      instructions: '新指令',
      profileRevision: 2
    })
    const runtimeDetail: MemberProfileDetail = {
      ...savedDetail,
      runtimePreference: { runtimeId: 'cli_dsh', modelOverride: null, effort: null, endpointId: null },
      profileRevision: 3
    }
    const saveProfileMock = vi.fn(async () => savedDetail)
    const saveRuntimeMock = vi.fn(async () => runtimeDetail)
    const loadRuntimeBindingsSpy = vi.fn(async () => [])
    ;(globalThis as { window?: unknown }).window = {
      ade: {
        member: {
          saveProfile: saveProfileMock,
          saveRuntimePreference: saveRuntimeMock
        }
      }
    }
    useAdeStore.setState({ loadRuntimeBindings: loadRuntimeBindingsSpy as never })
    useMemberDirectoryStore.setState({
      summariesByProject: { p1: [summary()] }
    })
    useTeamStore.setState({
      projectId: 'p1',
      members: [
        {
          id: 'm-mgr',
          projectId: 'p1',
          kind: 'manager',
          displayName: '管家',
          role: 'coordinator',
          runtimeBindingRef: null,
          status: 'active',
          createdAt: '2026-12-23T00:00:00.000Z'
        }
      ]
    })
    useBotStore.setState({
      profile: {
        projectId: 'p1',
        name: '管家',
        tagline: '统筹',
        instructions: '原指令',
        updatedAt: '2026-12-23T00:00:00.000Z'
      }
    })

    await useMemberDirectoryStore.getState().saveProfile({
      projectId: 'p1',
      memberId: 'm-mgr',
      displayName: '新管家名',
      tagline: '新定位',
      instructions: '新指令',
      expectedRevision: 1
    })
    expect(useMemberDirectoryStore.getState().summariesByProject.p1[0]?.displayName).toBe('新管家名')
    expect(useMemberDirectoryStore.getState().detailsByKey[memberDetailKey('p1', 'm-mgr')]?.instructions).toBe('新指令')
    expect(useTeamStore.getState().members[0]?.displayName).toBe('新管家名')
    expect(useBotStore.getState().profile?.name).toBe('新管家名')

    await useMemberDirectoryStore.getState().saveRuntimePreference({
      projectId: 'p1',
      memberId: 'm-mgr',
      runtimeId: 'cli_dsh',
      modelOverride: null,
      effort: null,
      expectedRevision: 2
    })
    expect(useMemberDirectoryStore.getState().detailsByKey[memberDetailKey('p1', 'm-mgr')]?.profileRevision).toBe(3)
    expect(loadRuntimeBindingsSpy).toHaveBeenCalledWith('p1')
  })

  it('在途旧详情响应不覆盖刚写穿的新版本（revision 与代际防护）', async () => {
    let resolveGet!: (value: MemberProfileDetail | null) => void
    const getDetailMock = vi.fn(
      () =>
        new Promise<MemberProfileDetail | null>((resolve) => {
          resolveGet = resolve
        })
    )
    ;(globalThis as { window?: unknown }).window = {
      ade: { member: { getDetail: getDetailMock } }
    }

    const store = useMemberDirectoryStore.getState()
    const inflight = store.loadDetail('p1', 'm-mgr', { force: true })
    store.applyProfileDetail(detail({ displayName: '已保存新版', profileRevision: 9 }))
    resolveGet(detail({ displayName: '迟到的旧版', profileRevision: 8 }))
    await inflight

    const cached = store.getDetailCached('p1', 'm-mgr')
    expect(cached?.displayName).toBe('已保存新版')
    expect(pickNewerDetail(cached, detail({ displayName: '迟到的旧版', profileRevision: 8 }))?.displayName).toBe('已保存新版')
  })

  it('@ 候选过滤启用中的非负责人成员，presence 合并不抹掉未知成员', () => {
    const summaries = [
      summary({ memberId: 'u', kind: 'user' }),
      summary({ memberId: 'a1', kind: 'agent', status: 'inactive' }),
      summary({ memberId: 'a2', kind: 'agent', status: 'active' })
    ]
    expect(filterMentionableMembers(summaries).map((m) => m.memberId)).toEqual(['a2'])
    const merged = mergeSummariesWithGroupPresence(summaries, [])
    expect(merged).toHaveLength(3)
  })
})
