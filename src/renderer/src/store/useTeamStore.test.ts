import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import type {
  InputQueueView,
  QueuedInputDispatchError,
  QueuedInputItem
} from '@shared/chat/input-queue'
import type {
  TeamChangeView,
  TeamMemberView,
  TeamMessageView,
  TeamPage,
  TeamReceipt,
  TeamSend,
  TeamSendResponse
} from '@shared/team-contracts'
import {
  buildTeamSendInput,
  composerAudienceLabel,
  describeTeamReceipt,
  isTeamQueuedInputReceipt,
  isVisibleProjectMessage,
  mergeTeamMessages,
  messageAudienceLabel,
  resolveExplicitMentionIds,
  resolveTeamAuthor,
  useTeamStore
} from './useTeamStore'
import { useBotStore } from './useBotStore'

function makeMember(overrides: Partial<TeamMemberView> = {}): TeamMemberView {
  return {
    id: 'm-user',
    projectId: 'p1',
    kind: 'user',
    displayName: '老板',
    role: 'CEO',
    runtimeBindingRef: null,
    status: 'active',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function makeMessage(overrides: Partial<TeamMessageView> = {}): TeamMessageView {
  return {
    id: 'msg-1',
    projectId: 'p1',
    seq: 1,
    authorMemberId: 'm-user',
    authorKind: 'user',
    authorName: '老板',
    originSurface: 'project',
    sourceKind: 'message',
    sourceId: null,
    revision: 1,
    mode: 'discuss',
    visibility: 'project',
    audience: 'team',
    body: '正常讨论内容',
    replyToId: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    artifactRefs: [],
    publishedToProjectAt: '2026-12-22T00:00:00.000Z',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function makeChange(overrides: Partial<TeamChangeView> = {}): TeamChangeView {
  return {
    projectId: 'p1',
    changeSeq: 1,
    messageId: 'msg-1',
    revision: 1,
    op: 'upsert',
    taskId: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function makeReceipt(overrides: Partial<TeamReceipt> = {}): TeamReceipt {
  return {
    messageId: 'msg-sent',
    seq: 9,
    status: 'stored',
    deliveryIds: [],
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface TeamMockOverrides {
  members?: (projectId: string) => Promise<TeamMemberView[]>
  list?: (input: { projectId: string; cursor?: string | null; limit?: number }) => Promise<TeamPage>
  send?: (input: TeamSend) => Promise<TeamSendResponse>
  changes?: (projectId: string, afterChangeSeq?: number, limit?: number) => Promise<TeamChangeView[]>
  botList?: (projectId: string, limit?: number) => Promise<BotMessage[]>
  listQueuedInputs?: (projectId: string) => Promise<InputQueueView>
  cancelQueuedInput?: (projectId: string, queueItemId: string) => Promise<boolean>
}

function installTeamMock(overrides: TeamMockOverrides = {}) {
  const members = vi.fn(overrides.members ?? (async () => [makeMember()]))
  const list = vi.fn(overrides.list ?? (async () => ({ items: [], hasMore: false })))
  const send = vi.fn(overrides.send ?? (async () => makeReceipt()))
  const changes = vi.fn(overrides.changes ?? (async () => []))
  const botList = vi.fn(overrides.botList ?? (async () => []))
  const listQueuedInputs = vi.fn(
    overrides.listQueuedInputs ?? (async () => ({ items: [], lastDispatchError: null }))
  )
  const cancelQueuedInput = vi.fn(overrides.cancelQueuedInput ?? (async () => true))
  vi.stubGlobal('window', {
    ade: {
      team: { members, list, send, changes, listQueuedInputs, cancelQueuedInput },
      bot: { listMessages: botList }
    }
  })
  return { members, list, send, changes, botList, listQueuedInputs, cancelQueuedInput }
}

beforeEach(() => {
  useTeamStore.getState().reset()
  useBotStore.getState().reset()
})

afterEach(() => {
  useTeamStore.getState().reset()
  useBotStore.getState().reset()
  vi.unstubAllGlobals()
})

describe('useTeamStore', () => {
  beforeEach(() => {
    useTeamStore.getState().reset()
  })

  afterEach(() => {
    useTeamStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('项目快速切换时，旧项目的迟到响应不覆盖当前项目', async () => {
    const pageA = deferred<TeamPage>()
    const membersA = deferred<TeamMemberView[]>()
    installTeamMock({
      members: async (projectId) => {
        if (projectId === 'proj-a') return membersA.promise
        return [makeMember({ id: 'b-user', projectId: 'proj-b' })]
      },
      list: async (input) => {
        if (input.projectId === 'proj-a') return pageA.promise
        return {
          items: [makeMessage({ id: 'm-b', projectId: 'proj-b', body: 'B 项目的消息' })],
          hasMore: false
        }
      }
    })

    const openA = useTeamStore.getState().openProject('proj-a')
    const openB = useTeamStore.getState().openProject('proj-b')
    await openB

    membersA.resolve([makeMember({ id: 'a-user', projectId: 'proj-a' })])
    pageA.resolve({
      items: [makeMessage({ id: 'm-a', projectId: 'proj-a', body: 'A 项目的消息' })],
      hasMore: false
    })
    await openA
    await Promise.resolve()

    const state = useTeamStore.getState()
    expect(state.projectId).toBe('proj-b')
    expect(state.messages.map((m) => m.id)).toEqual(['m-b'])
    expect(state.members.map((m) => m.id)).toEqual(['b-user'])
  })

  it('旧项目迟到发送结果不清空当前项目草稿，切回失败项目仍保留草稿', async () => {
    const sendA = deferred<TeamReceipt>()
    installTeamMock({
      send: (input) => {
        if (input.projectId === 'proj-a') return sendA.promise
        return Promise.resolve(makeReceipt({ messageId: 'b-sent' }))
      }
    })
    await useTeamStore.getState().openProject('proj-a')
    useTeamStore.getState().setDraft('A 的草稿')
    const sendPromise = useTeamStore.getState().send()

    await useTeamStore.getState().openProject('proj-b')
    useTeamStore.getState().setDraft('B 的新草稿')
    sendA.resolve(makeReceipt({ messageId: 'a-sent' }))
    await sendPromise

    expect(useTeamStore.getState().projectId).toBe('proj-b')
    expect(useTeamStore.getState().draft).toBe('B 的新草稿')
    expect(useTeamStore.getState().sending).toBe(false)
  })

  it('游标分页 loadMore 与 afterChangeSeq 增量补拉去重，remove 撤回后移除且不回显受限项', async () => {
    const m1 = makeMessage({ id: 'm1', seq: 1, body: '第一条' })
    const m2 = makeMessage({ id: 'm2', seq: 2, body: '第二条' })
    const restricted = makeMessage({
      id: 'm-restricted',
      seq: 3,
      visibility: 'restricted',
      publishedToProjectAt: null,
      body: '受限私密正文'
    })
    const m3 = makeMessage({ id: 'm3', seq: 4, body: '游标后一条' })
    let listCalls = 0
    let changesCalls = 0
    const mock = installTeamMock({
      list: async (input) => {
        listCalls += 1
        if (input.cursor === '2') return { items: [m1, m3], nextCursor: '4', hasMore: false }
        return { items: listCalls === 1 ? [m1] : [m1, m2, m2, restricted], hasMore: false }
      },
      changes: async (_projectId, afterChangeSeq = 0) => {
        changesCalls += 1
        if (changesCalls === 1) return []
        if (afterChangeSeq === 10) {
          return [
            makeChange({ changeSeq: 11, messageId: 'm2' }),
            makeChange({ changeSeq: 12, messageId: 'm2' }),
            makeChange({ changeSeq: 12, messageId: 'm1', revision: 1 }),
            makeChange({ changeSeq: 13, messageId: 'm-restricted' })
          ]
        }
        if (afterChangeSeq === 13) {
          return [makeChange({ changeSeq: 14, messageId: 'm2', op: 'remove' })]
        }
        if (afterChangeSeq === 14) return []
        return []
      }
    })

    await useTeamStore.getState().openProject('p1')
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m1'])

    useTeamStore.setState({ lastChangeSeq: 10 })
    await useTeamStore.getState().syncChanges()
    expect(mock.changes).toHaveBeenCalledWith('p1', 10, expect.any(Number))
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(useTeamStore.getState().lastChangeSeq).toBe(13)
    expect(JSON.stringify(useTeamStore.getState().messages)).not.toContain('受限私密正文')

    // 下一次补拉从 13 开始，remove 移除消息；再下一次从 14 开始且无新增
    await useTeamStore.getState().syncChanges()
    expect(mock.changes).toHaveBeenCalledWith('p1', 13, expect.any(Number))
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m1'])
    expect(useTeamStore.getState().lastChangeSeq).toBe(14)

    await useTeamStore.getState().syncChanges()
    expect(mock.changes).toHaveBeenLastCalledWith('p1', 14, expect.any(Number))
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m1'])

    // 手动游标分页：按 nextCursor 拉取并与已加载重叠项去重
    useTeamStore.setState({ cursor: '2', hasMore: true })
    await useTeamStore.getState().loadMore()
    expect(mock.list).toHaveBeenCalledWith({ projectId: 'p1', cursor: '2', limit: expect.any(Number) })
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m1', 'm3'])
    expect(useTeamStore.getState().cursor).toBe('4')
    expect(useTeamStore.getState().hasMore).toBe(false)
  })

  it('发送失败保留草稿并用同一 clientRequestId 重试，成功后清空草稿', async () => {
    const payloads: TeamSend[] = []
    let failNext = true
    installTeamMock({
      send: async (input) => {
        payloads.push(input)
        if (failNext) {
          failNext = false
          throw new Error('网络连接中断')
        }
        return makeReceipt({ status: 'stored' })
      }
    })
    await useTeamStore.getState().openProject('p1')
    const text = '请讨论排期\n普通文本 @成员甲\n```\n@成员乙\n```\n邮箱 a@b.com'
    useTeamStore.getState().setDraft(text)

    const failed = await useTeamStore.getState().send()
    expect(failed).toBeNull()
    expect(useTeamStore.getState().draft).toBe(text)
    expect(useTeamStore.getState().sendError).toContain('网络连接中断')
    expect(payloads[0]!.clientRequestId).toBeTruthy()
    expect('mentionIds' in payloads[0]!).toBe(false)
    expect('requestReply' in payloads[0]!).toBe(false)
    expect(payloads[0]!.mode).toBe('discuss')

    const retried = await useTeamStore.getState().send()
    expect(retried && !isTeamQueuedInputReceipt(retried) ? retried.status : null).toBe('stored')
    expect(payloads).toHaveLength(2)
    expect(payloads[1]!.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(payloads[1]!.text).toBe(text.trim())
    expect(useTeamStore.getState().draft).toBe('')
    expect(useTeamStore.getState().sendError).toBeNull()
    expect(useTeamStore.getState().lastFailedAttempt).toBeNull()
  })

  it('发送错误清理 Electron IPC 前缀，保留底层可读原因', async () => {
    installTeamMock({
      send: async () => {
        throw new Error("Error invoking remote method 'ade:team:send': Error: CLI runtime \"cli_zcode\" exited with code 1: Select a model")
      }
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('分析项目进度')
    await useTeamStore.getState().send()
    expect(useTeamStore.getState().sendError).not.toContain('Error invoking remote method')
    expect(useTeamStore.getState().sendError).toContain('CLI runtime "cli_zcode"')
    expect(useTeamStore.getState().sendError).toContain('Select a model')
  })

  it('宿主返回 blocked 回执也保留草稿；修改正文后换用新请求 ID 避免 REQUEST_CONFLICT', async () => {
    const payloads: TeamSend[] = []
    installTeamMock({
      send: async (input) => {
        payloads.push(input)
        if (payloads.length <= 2) {
          return makeReceipt({ messageId: '', seq: 0, status: 'blocked', reasonCode: 'E4_NOT_AVAILABLE' })
        }
        return makeReceipt({ status: 'stored' })
      }
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('原始正文')
    await useTeamStore.getState().send()
    await useTeamStore.getState().send()
    expect(payloads[1]!.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(useTeamStore.getState().draft).toBe('原始正文')

    useTeamStore.getState().setDraft('原始正文（已修改）')
    await useTeamStore.getState().send()
    expect(payloads[2]!.clientRequestId).not.toBe(payloads[0]!.clientRequestId)
    expect(useTeamStore.getState().draft).toBe('')
  })

  it('只有成员选择器显式选中的成员进入 mentionIds；文本 @/代码块不激活', async () => {
    const agentA = makeMember({ id: 'm-agent-a', kind: 'agent', displayName: '成员甲', role: '运营' })
    const agentB = makeMember({ id: 'm-agent-b', kind: 'agent', displayName: '成员乙', role: '投放' })
    const inactive = makeMember({ id: 'm-off', kind: 'agent', displayName: '停用成员', status: 'inactive' })
    const members = [makeMember(), makeMember({ id: 'm-mgr', kind: 'manager', displayName: '小管家' }), agentA, agentB, inactive]
    const payloads: TeamSend[] = []
    installTeamMock({
      members: async () => members,
      send: async (input) => {
        payloads.push(input)
        return makeReceipt()
      }
    })
    await useTeamStore.getState().openProject('p1')

    useTeamStore.getState().setDraft('帮忙看下这个方向')
    useTeamStore.getState().toggleMention(agentA.id)
    useTeamStore.getState().toggleMention(inactive.id)
    expect(useTeamStore.getState().selectedMentionIds).toEqual([agentA.id])
    await useTeamStore.getState().send()
    expect(payloads[0]!.mentionIds).toEqual([agentA.id])

    // 首条发送成功后选择器中的显式提及已消费清空；纯文本 @ 不会重新激活成员
    expect(useTeamStore.getState().selectedMentionIds).toEqual([])
    useTeamStore.getState().setDraft('@成员乙 纯文本提及不会投递')
    await useTeamStore.getState().send()
    expect('mentionIds' in payloads[1]!).toBe(false)

    useTeamStore.getState().toggleMention(agentB.id)
    useTeamStore.getState().setDraft('选择器点名成员乙')
    await useTeamStore.getState().send()
    expect(payloads[2]!.mentionIds).toEqual([agentB.id])

    expect(useTeamStore.getState().selectedMentionIds).toEqual([])
    useTeamStore.getState().setDraft('回到默认路由')
    await useTeamStore.getState().send()
    expect('mentionIds' in payloads[3]!).toBe(false)

    expect(
      resolveExplicitMentionIds([agentA.id, agentB.id, agentA.id, inactive.id, 'missing'], members)
    ).toEqual([agentA.id, agentB.id])
    useTeamStore.getState().toggleMention('m-mgr')
    expect(useTeamStore.getState().selectedMentionIds).toEqual([])
  })

  it('默认发送受众为 team，切到 private 后 payload 带 private；回复更窄消息时锁定受众', async () => {
    const payloads: TeamSend[] = []
    const privateParent = makeMessage({
      id: 'msg-private',
      seq: 2,
      audience: 'private',
      visibility: 'restricted',
      publishedToProjectAt: null,
      body: '仅 Manager 可见的提问'
    })
    installTeamMock({
      list: async () => ({ items: [privateParent], hasMore: false }),
      send: async (input) => {
        payloads.push(input)
        return makeReceipt()
      }
    })
    await useTeamStore.getState().openProject('p1')
    expect(useTeamStore.getState().audience).toBe('team')
    expect(composerAudienceLabel(useTeamStore.getState().audience)).toBe('团队可见')
    useTeamStore.getState().setDraft('公开提问')
    await useTeamStore.getState().send()
    expect(payloads[0]!.audience).toBe('team')

    useTeamStore.getState().setAudience('private')
    expect(composerAudienceLabel(useTeamStore.getState().audience)).toBe('私密 · 仅你与管家可见')
    useTeamStore.getState().setDraft('私下问预算')
    await useTeamStore.getState().send()
    expect(payloads[1]!.audience).toBe('private')

    expect(useTeamStore.getState().messages.map((m) => m.id)).toContain('msg-private')
    useTeamStore.getState().setAudience('team')
    useTeamStore.getState().setReplyTo('msg-private')
    expect(useTeamStore.getState().audience).toBe('private')
    expect(useTeamStore.getState().audienceFloor).toBe('private')
    useTeamStore.getState().setAudience('team')
    expect(useTeamStore.getState().audience).toBe('private')
    useTeamStore.getState().setDraft('回复私密消息')
    await useTeamStore.getState().send()
    expect(payloads[2]).toMatchObject({ audience: 'private', replyToId: 'msg-private' })
    expect(messageAudienceLabel('private')).toBe('私密 · 仅你与管家可见')
    expect(messageAudienceLabel('control')).toBe('管理 · 仅你与管家可见')
    expect(isVisibleProjectMessage(privateParent)).toBe(true)
  })
})

describe('team message pure helpers', () => {
  it('署名区分用户、管家（含 bot_message 投影被宿主标成 system 的情况）、成员与系统', () => {
    const members = [
      makeMember({ id: 'u1', kind: 'user', displayName: 'CEO 本人' }),
      makeMember({ id: 'mgr1', kind: 'manager', displayName: '经营管家' }),
      makeMember({ id: 'a1', kind: 'agent', displayName: '剪辑师小林', role: '视频剪辑' })
    ]
    const botMsg = { id: 'bot-1' } as BotMessage

    expect(
      resolveTeamAuthor(makeMessage({ authorMemberId: 'u1', authorKind: 'user' }), members, '管家')
    ).toEqual({ kind: 'user', label: 'CEO 本人', badge: '用户' })
    expect(
      resolveTeamAuthor(
        makeMessage({ authorKind: 'manager', authorName: '经营管家', authorMemberId: 'mgr1' }),
        members,
        '经营管家'
      ).kind
    ).toBe('manager')
    expect(
      resolveTeamAuthor(
        makeMessage({ sourceKind: 'bot_message', sourceId: 'bot-1', authorKind: 'system', authorName: '系统' }),
        members,
        '小管家',
        botMsg
      )
    ).toEqual({ kind: 'manager', label: '经营管家', badge: '管家' })
    expect(
      resolveTeamAuthor(
        makeMessage({
          sourceKind: 'bot_message',
          sourceId: 'bot-user-1',
          authorKind: 'user',
          authorName: '用户',
          body: '用户原话转投影'
        }),
        members,
        '小管家'
      ).kind
    ).toBe('user')
    expect(
      resolveTeamAuthor(makeMessage({ authorMemberId: 'a1', authorKind: 'agent' }), members, '管家')
    ).toEqual({ kind: 'agent', label: '剪辑师小林', badge: '视频剪辑' })
    expect(
      resolveTeamAuthor(
        makeMessage({ sourceKind: 'task_progress', authorMemberId: null, authorKind: 'system', authorName: '系统' }),
        members,
        '管家'
      ).badge
    ).toBe('系统进度')
  })

  it('mergeTeamMessages 过滤受限、非群公开、跨项目消息并按高 revision 合并', () => {
    const base = makeMessage({ id: 'm1', seq: 1, revision: 1, body: '旧版' })
    const newer = { ...base, revision: 2, body: '新版' }
    const merged = mergeTeamMessages(
      [base, makeMessage({ id: 'keep', seq: 2 })],
      [
        newer,
        newer,
        makeMessage({ id: 'm1', seq: 1, revision: 1, body: '旧版回退' }),
        makeMessage({ id: 'task-only', visibility: 'task', publishedToProjectAt: null, body: '任务内私密' }),
        makeMessage({ id: 'other-proj', projectId: 'other', body: '别的项目' })
      ],
      'p1'
    )
    expect(merged.map((m) => m.id)).toEqual(['m1', 'keep'])
    expect(merged[0]!.body).toBe('新版')
    expect(isVisibleProjectMessage(makeMessage({ publishedToProjectAt: null }))).toBe(false)
    expect(describeTeamReceipt(makeReceipt({ status: 'queued' }))).toContain('尚未执行')
    expect(buildTeamSendInput({
      projectId: 'p1',
      clientRequestId: 'r1',
      text: '  内容  ',
      members: [makeMember()],
      replyToId: null
    })).toEqual({
      projectId: 'p1',
      clientRequestId: 'r1',
      operationKind: 'message',
      text: '内容',
      mode: 'discuss',
      audience: 'team'
    })
  })

  it('#2 / #8 / #9：选 Agent 成员自动开启请求回复、incremental 增量同步不重拉全表、仅任务内回执提示与 taskId 记录', async () => {
    const agent = makeMember({ id: 'm-agent', kind: 'agent', displayName: '成员甲', role: '调研' })
    const m1 = makeMessage({ id: 'm1', seq: 10, body: '最新页首条' })
    const m2 = makeMessage({ id: 'm2', seq: 11, body: '增量新消息' })
    const payloads: TeamSend[] = []
    const list = vi.fn(async () => ({ items: [m1], nextCursor: 'before:10', hasMore: true }))
    const incremental = vi.fn(async (_pid: string, afterSeq = 0) => {
      if (afterSeq === 0) {
        return { items: [], removedMessageIds: [], nextAfterChangeSeq: 20, hasMore: false }
      }
      return {
        items: [
          { messageId: 'm2', changeSeq: 21, revision: 1, op: 'upsert' as const, message: m2 },
          { messageId: 'm1', changeSeq: 22, revision: 2, op: 'remove' as const, message: null }
        ],
        removedMessageIds: ['m1'],
        nextAfterChangeSeq: 22,
        hasMore: false
      }
    })
    const send = vi.fn(async (input: TeamSend) => {
      payloads.push(input)
      return makeReceipt({ status: 'stored', displaySurface: input.taskId ? 'task' : 'task_and_project' })
    })
    vi.stubGlobal('window', {
      ade: {
        team: { members: vi.fn(async () => [makeMember(), agent]), list, send, changes: vi.fn(async () => []), incremental },
        bot: { listMessages: vi.fn(async () => []) }
      }
    })

    await useTeamStore.getState().openProject('p1')
    expect(list).toHaveBeenCalledWith({ projectId: 'p1', latest: true, limit: expect.any(Number) })
    expect(useTeamStore.getState().lastChangeSeq).toBe(20)

    // syncChanges 走 incremental，不再重调 list
    const listCallsBeforeSync = list.mock.calls.length
    await useTeamStore.getState().syncChanges()
    expect(list.mock.calls.length).toBe(listCallsBeforeSync)
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m2'])
    expect(useTeamStore.getState().lastChangeSeq).toBe(22)

    // 选 Agent 自动开 requestReply，可手动关闭
    useTeamStore.getState().toggleMention(agent.id)
    expect(useTeamStore.getState().requestReply).toBe(true)
    useTeamStore.getState().setDraft('请回复')
    await useTeamStore.getState().send()
    expect(payloads[0]).toMatchObject({ mentionIds: [agent.id], requestReply: true })

    useTeamStore.getState().toggleMention(agent.id)
    useTeamStore.getState().setRequestReply(false)
    useTeamStore.getState().setDraft('只通知不回复')
    await useTeamStore.getState().send()
    expect(payloads[1]!.mentionIds).toEqual([agent.id])
    expect('requestReply' in payloads[1]!).toBe(false)

    // #9 仅任务内回执给出明确提示并保留 lastSentTaskId
    useTeamStore.getState().setTaskContext('task-restricted-1')
    useTeamStore.getState().setDraft('关联受限任务发言')
    await useTeamStore.getState().send()
    expect(useTeamStore.getState().lastSentTaskId).toBe('task-restricted-1')
    expect(describeTeamReceipt(useTeamStore.getState().lastReceipt)).toContain('关联任务讨论区')
  })

  it('审计 UI-1 & UI-2：首屏以 latestChangeSeq 建游标不拉旧历史，切项目往返或改选任务时旧回执不清空新 taskId', async () => {
    const m51 = makeMessage({ id: 'm51', projectId: 'proj-a', seq: 51, body: '最新页第一条' })
    const m100 = makeMessage({ id: 'm100', projectId: 'proj-a', seq: 100, body: '最新一条' })
    const sendA = deferred<TeamReceipt>()
    const incremental = vi.fn(async (_pid: string, afterSeq = 0) => ({
      items: [],
      removedMessageIds: [],
      nextAfterChangeSeq: afterSeq,
      hasMore: false
    }))
    vi.stubGlobal('window', {
      ade: {
        team: {
          members: vi.fn(async (pid: string) => [makeMember({ projectId: pid })]),
          list: vi.fn(async (input: { projectId: string }) => ({
            items: input.projectId === 'proj-a' ? [m51, m100] : [],
            nextCursor: input.projectId === 'proj-a' ? 'before:51' : undefined,
            hasMore: input.projectId === 'proj-a',
            latestChangeSeq: input.projectId === 'proj-a' ? 100 : 0
          })),
          send: vi.fn((input: TeamSend) =>
            input.projectId === 'proj-a' ? sendA.promise : Promise.resolve(makeReceipt())
          ),
          changes: vi.fn(async () => []),
          incremental
        },
        bot: { listMessages: vi.fn(async () => []) }
      }
    })

    // UI-2：首次进入 proj-a，lastChangeSeq 直接从 page.latestChangeSeq=100 起步，不会从 0 拉回 1..50 旧历史
    await useTeamStore.getState().openProject('proj-a')
    expect(useTeamStore.getState().messages.map((m) => m.id)).toEqual(['m51', 'm100'])
    expect(useTeamStore.getState().hasMore).toBe(true)
    expect(useTeamStore.getState().lastChangeSeq).toBe(100)
    expect(incremental).toHaveBeenCalledWith('proj-a', 100, expect.any(Number))

    // UI-1：在 proj-a 关联 task-old 发起发送，期间切去 proj-b 再切回 proj-a 并改选 task-new，旧回执不得清空 task-new
    useTeamStore.getState().setTaskContext('task-old')
    useTeamStore.getState().setDraft('A 旧消息')
    const inFlight = useTeamStore.getState().send()

    await useTeamStore.getState().openProject('proj-b')
    await useTeamStore.getState().openProject('proj-a')
    useTeamStore.getState().setTaskContext('task-new')
    useTeamStore.getState().setDraft('A 新草稿')

    sendA.resolve(makeReceipt({ messageId: 'a-old-sent' }))
    await inFlight

    expect(useTeamStore.getState().projectId).toBe('proj-a')
    expect(useTeamStore.getState().taskId).toBe('task-new')
    expect(useTeamStore.getState().draft).toBe('A 新草稿')
  })
})


describe('TEAM_SEND uncertain 回执', () => {
  it('保留草稿并以同一请求 ID 核对，完成后才清空', async () => {
    const payloads: TeamSend[] = []
    installTeamMock({
      send: async (input) => {
        payloads.push(input)
        if (payloads.length === 1) {
          return makeReceipt({
            status: 'stored',
            sendState: 'uncertain',
            clientRequestId: input.clientRequestId,
            reasonCode: 'DISPATCH_RECEIPT_UNKNOWN'
          })
        }
        return makeReceipt({ status: 'stored' })
      }
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('核对这条消息')
    const first = await useTeamStore.getState().send()
    expect(first?.sendState).toBe('uncertain')
    expect(useTeamStore.getState().draft).toBe('核对这条消息')
    expect(useTeamStore.getState().lastFailedAttempt).not.toBeNull()
    await useTeamStore.getState().send()
    expect(payloads).toHaveLength(1)

    await useTeamStore.getState().send(true)
    expect(payloads[1]!.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(useTeamStore.getState().draft).toBe('')
    expect(useTeamStore.getState().lastFailedAttempt).toBeNull()
  })

  it('uncertain 错误展示管家账本中的底层原因', async () => {
    installTeamMock({
      send: async (input) => makeReceipt({
        status: 'stored',
        sendState: 'uncertain',
        clientRequestId: input.clientRequestId,
        memberReceipts: [{
          route: 'manager_bot',
          status: 'uncertain',
          memberId: 'm-manager',
          kind: 'manager',
          displayName: '项目管家',
          deliveryId: null,
          reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
          reason: '请求已发出但回执未确认，请先刷新或核对会话结果，不要直接重发（CLI runtime "cli_zcode" exited with code 1: 无法定位 CLI ZCode Built-in Provider Config）',
          replyMessageId: null
        }]
      })
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('分析项目进度')
    await useTeamStore.getState().send()
    expect(useTeamStore.getState().sendError).toContain('请求已发出但回执未确认')
    expect(useTeamStore.getState().sendError).toContain('CLI runtime "cli_zcode"')
    expect(useTeamStore.getState().sendError).toContain('Built-in Provider Config')
  })
})


describe('TEAM_SEND 核对使用原始请求快照', () => {
  it('当前草稿或关联任务已变化时，仍按原始 payload 和同一请求 ID 核对', async () => {
    const payloads: TeamSend[] = []
    installTeamMock({
      send: async (input) => {
        payloads.push(input)
        return payloads.length === 1
          ? makeReceipt({ status: 'stored', sendState: 'uncertain', clientRequestId: input.clientRequestId })
          : makeReceipt({ status: 'stored' })
      }
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('same text')
    await useTeamStore.getState().send()
    useTeamStore.getState().setTaskContext('task-new')
    useTeamStore.getState().setDraft('new draft')
    await useTeamStore.getState().send(true)
    expect(payloads).toHaveLength(2)
    expect(payloads[1]!.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(payloads[1]!.taskId).toBeUndefined()
    expect(payloads[1]!.text).toBe('same text')
    expect(useTeamStore.getState().draft).toBe('new draft')
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(0)
  })
})

describe('消息落库即释放输入框', () => {
  it('模型回执尚未返回时，同步到已落库用户消息后立即清空草稿并复位发送状态', async () => {
    const pending = deferred<TeamReceipt>()
    installTeamMock({ send: () => pending.promise })
    const sentAt = new Date().toISOString()
    const incremental = vi.fn(async () => ({
      items: [{
        messageId: 'm-user-persisted',
        changeSeq: 1,
        revision: 1,
        op: 'upsert' as const,
        message: makeMessage({
          id: 'm-user-persisted',
          seq: 1,
          body: '可以',
          createdAt: sentAt
        })
      }],
      removedMessageIds: [],
      nextAfterChangeSeq: 1,
      hasMore: false
    }))
    ;(window as unknown as { ade: { team: { incremental: typeof incremental } } }).ade.team.incremental = incremental

    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('可以')
    const sending = useTeamStore.getState().send()
    await new Promise((resolve) => setTimeout(resolve, 260))

    expect(incremental).toHaveBeenCalled()
    expect(useTeamStore.getState().draft).toBe('')
    expect(useTeamStore.getState().sending).toBe(false)
    expect(useTeamStore.getState().messages.some((m) => m.id === 'm-user-persisted')).toBe(true)
    // 输入框释放后 Manager 回合仍开着，实时阶段/思考事件继续被接收。
    expect(useBotStore.getState().teamTurnCount).toBe(1)

    pending.resolve(makeReceipt({ messageId: 'm-user-persisted' }))
    await sending
    expect(useBotStore.getState().teamTurnCount).toBe(0)
  })

  it('uncertain 未决期间切换受众不会清掉核对提示', async () => {
    installTeamMock({
      send: async (input) => makeReceipt({
        status: 'stored',
        sendState: 'uncertain',
        clientRequestId: input.clientRequestId
      })
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('待核对')
    await useTeamStore.getState().send()
    const pending = useTeamStore.getState().lastReceipt
    expect(pending?.sendState).toBe('uncertain')

    useTeamStore.getState().setAudience('private')
    expect(useTeamStore.getState().lastReceipt).toBe(pending)
    expect(useTeamStore.getState().sendError).toContain('请求已发出但回执未确认')
  })
})

describe('并发发送的迟到未决回执', () => {
  it('第二条发送开始后，第一条迟到 uncertain 仍保留并可独立核对', async () => {
    const first = deferred<TeamReceipt>()
    const second = deferred<TeamReceipt>()
    const payloads: TeamSend[] = []
    installTeamMock({
      send: async (input) => {
        payloads.push(input)
        if (payloads.length === 1) return first.promise
        if (payloads.length === 2) return second.promise
        return makeReceipt({ messageId: 'msg-reconciled' })
      }
    })
    const incremental = vi.fn(async () => ({
      items: [{
        messageId: 'm-first',
        changeSeq: 1,
        revision: 1,
        op: 'upsert' as const,
        message: makeMessage({ id: 'm-first', body: '第一条', createdAt: new Date().toISOString() })
      }],
      removedMessageIds: [],
      nextAfterChangeSeq: 1,
      hasMore: false
    }))
    ;(window as unknown as { ade: { team: { incremental: typeof incremental } } }).ade.team.incremental = incremental

    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('第一条')
    const firstSend = useTeamStore.getState().send()
    await new Promise((resolve) => setTimeout(resolve, 260))

    useTeamStore.getState().setDraft('第二条')
    const secondSend = useTeamStore.getState().send()

    first.resolve(makeReceipt({
      status: 'stored',
      sendState: 'uncertain',
      clientRequestId: payloads[0]!.clientRequestId
    }))
    await firstSend
    expect(useTeamStore.getState().sending).toBe(true)
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(1)
    expect(useTeamStore.getState().sendError).toContain('请求已发出但回执未确认')

    second.resolve(makeReceipt({ messageId: 'm-second' }))
    await secondSend
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(1)
    expect(useTeamStore.getState().lastFailedAttempt?.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(useTeamStore.getState().sendError).toContain('仍有 1 条请求回执未确认')

    await useTeamStore.getState().send(true)
    expect(payloads[2]!.clientRequestId).toBe(payloads[0]!.clientRequestId)
    expect(payloads[2]!.text).toBe('第一条')
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(0)
  })
})


describe('TEAM_SEND 输入队列（已排队回执）', () => {
  const queuedItem: QueuedInputItem = {
    queueItemId: 'qin-1',
    position: 1,
    text: '排队的补充说明',
    clientRequestId: 'team-req-queued',
    queuedAt: 1_700_000_000_000
  }

  it('收到 sendState: queued 回执时按已排队处理：清空草稿、不进 uncertainAttempts、刷新队列', async () => {
    const payloads: TeamSend[] = []
    let queuedItems: QueuedInputItem[] = []
    const mock = installTeamMock({
      send: async (input) => {
        payloads.push(input)
        queuedItems = [queuedItem]
        return {
          sendState: 'queued' as const,
          clientRequestId: input.clientRequestId,
          queued: { queueItemId: queuedItem.queueItemId, position: 1 }
        }
      },
      listQueuedInputs: async () => ({ items: queuedItems, lastDispatchError: null })
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('排队的补充说明')
    const receipt = await useTeamStore.getState().send()
    expect(receipt !== null && isTeamQueuedInputReceipt(receipt)).toBe(true)
    if (receipt && isTeamQueuedInputReceipt(receipt)) {
      expect(receipt.queued.queueItemId).toBe('qin-1')
    }
    expect(payloads).toHaveLength(1)
    expect(useTeamStore.getState().draft).toBe('')
    expect(useTeamStore.getState().sending).toBe(false)
    expect(useTeamStore.getState().sendError).toBeNull()
    expect(useTeamStore.getState().lastFailedAttempt).toBeNull()
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(0)
    expect(useTeamStore.getState().lastReceipt).toBeNull()
    expect(mock.listQueuedInputs).toHaveBeenCalledWith('p1')
    expect(useTeamStore.getState().queuedInputs.items).toEqual([queuedItem])
  })

  it('已有在途发送（sending=true）时仍允许再次发送，并接收排队回执', async () => {
    const first = deferred<TeamSendResponse>()
    const payloads: TeamSend[] = []
    installTeamMock({
      send: (input) => {
        payloads.push(input)
        if (payloads.length === 1) return first.promise
        return Promise.resolve({
          sendState: 'queued' as const,
          clientRequestId: input.clientRequestId,
          queued: { queueItemId: 'qin-2', position: 1 }
        })
      }
    })
    await useTeamStore.getState().openProject('p1')
    useTeamStore.getState().setDraft('第一条')
    const firstSend = useTeamStore.getState().send()
    expect(useTeamStore.getState().sending).toBe(true)

    useTeamStore.getState().setDraft('第二条补充')
    const second = await useTeamStore.getState().send()
    expect(payloads).toHaveLength(2)
    expect(payloads[1]!.text).toBe('第二条补充')
    expect(second !== null && isTeamQueuedInputReceipt(second)).toBe(true)
    expect(useTeamStore.getState().draft).toBe('')
    expect(useTeamStore.getState().uncertainAttempts).toHaveLength(0)

    first.resolve(makeReceipt({ messageId: 'msg-first' }))
    await firstSend
  })

  it('syncChanges 后刷新排队列表；取消队列项调用宿主接口并更新列表与错误提示', async () => {
    let items: QueuedInputItem[] = [
      { ...queuedItem },
      { ...queuedItem, queueItemId: 'qin-2', position: 2, text: '第二条排队' }
    ]
    let dispatchError: QueuedInputDispatchError | null = null
    const mock = installTeamMock({
      listQueuedInputs: async () => ({ items: [...items], lastDispatchError: dispatchError }),
      cancelQueuedInput: async (_projectId, queueItemId) => {
        const next = items.filter((item) => item.queueItemId !== queueItemId)
        if (next.length === items.length) return false
        items = next
        return true
      }
    })
    await useTeamStore.getState().openProject('p1')
    await useTeamStore.getState().syncChanges()
    expect(mock.listQueuedInputs).toHaveBeenCalledWith('p1')
    expect(useTeamStore.getState().queuedInputs.items.map((item) => item.queueItemId)).toEqual([
      'qin-1',
      'qin-2'
    ])

    const cancelled = await useTeamStore.getState().cancelQueuedInput('qin-1')
    expect(cancelled).toBe(true)
    expect(mock.cancelQueuedInput).toHaveBeenCalledWith('p1', 'qin-1')
    expect(useTeamStore.getState().queuedInputs.items.map((item) => item.queueItemId)).toEqual([
      'qin-2'
    ])
    expect(useTeamStore.getState().queueError).toBeNull()

    const missing = await useTeamStore.getState().cancelQueuedInput('qin-gone')
    expect(missing).toBe(false)
    expect(useTeamStore.getState().queueError).toContain('不在队列中')

    dispatchError = { queueItemId: 'qin-2', message: '管家派发失败', at: 1_700_000_000_123 }
    await useTeamStore.getState().refreshQueuedInputs()
    expect(useTeamStore.getState().queuedInputs.lastDispatchError?.message).toBe('管家派发失败')
  })
})
