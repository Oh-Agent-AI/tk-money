import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  useConversationQuoteStore,
  directConversationId
} from '@renderer/store/conversation-quote'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import { ProjectTeamChatPanel } from './ProjectTeamChatPanel'

describe('复审1/5/6：群转私聊动作一清引用、目录单源与群 bot.act 失败可见', () => {
  beforeEach(() => {
    useBotStore.setState({
      messages: [],
      status: null,
      acting: false,
      error: null,
      actedMessageIds: []
    } as never)
    useTeamStore.setState({ projectId: null, members: [], messages: [] })
    useMemberDirectoryStore.getState().resetForTests()
    useUiShellStore.getState().resetForTests()
    useConversationQuoteStore.getState().reset()
    const seed = {
      selectedProjectId: 'p1',
      projects: [{ id: 'p1', name: '引用测试项目', productionBudgetConfirmed: false } as Project],
      tasks: [],
      runtimeBindings: []
    }
    useAdeStore.setState(seed)
    Object.assign(useAdeStore.getInitialState(), seed)
    vi.stubGlobal('window', {
      ade: {
        coordinator: { previewState: vi.fn(async () => null) },
        conversation: {
          read: vi.fn(async () => ({
            items: [{
              id: 'tm-g1',
              projectId: 'p1',
              conversationId: 'group:p1',
              seq: 1,
              orderKey: '2026-12-23T00:00:00.000Z|seq:1',
              revision: 1,
              author: { kind: 'manager', memberId: 'm-mgr', displayName: '项目管家', canInspectProfile: true },
              createdAt: '2026-12-23T00:00:00.000Z',
              replyToId: null,
              quotedRef: null,
              mentionIds: [],
              taskId: null,
              runId: null,
              blocks: [{ kind: 'text', text: '管家群消息', format: 'plain' }],
              source: { kind: 'team_message', id: 'tm-g1' }
            }],
            linkedBotMessages: {},
            linkedHandoffs: {},
            hasMore: false
          }))
        },
        team: {
          group: vi.fn(async () => ({ title: '目录群名', description: '', members: [] })),
          members: vi.fn(async () => { throw new Error('不应由群面板并行拉取成员列表') }),
          list: vi.fn(async () => ({ items: [], hasMore: false })),
          incremental: vi.fn(async () => ({ items: [], removedMessageIds: [], nextAfterChangeSeq: 0, hasMore: false })),
          messageMemberReceipts: vi.fn(async () => [])
        },
        member: {
          list: vi.fn(async () => [
            {
              memberId: 'm-mgr', projectId: 'p1', kind: 'manager', displayName: '目录管家', role: 'manager',
              status: 'active', presence: 'online', shortId: 'mgr001', tagline: '', mentionLabel: '目录管家 #mgr001',
              capabilities: {}
            },
            {
              memberId: 'm-agent', projectId: 'p1', kind: 'agent', displayName: '目录成员', role: 'research',
              status: 'active', presence: 'online', shortId: 'ag0001', tagline: '', mentionLabel: '目录成员 #ag0001',
              capabilities: {}
            }
          ])
        },
        bot: { status: vi.fn(async () => null), listMessages: vi.fn(async () => []), act: vi.fn() }
      }
    })
  })

  afterEach(() => {
    useMemberDirectoryStore.getState().resetForTests()
    useConversationQuoteStore.getState().reset()
    useBotStore.setState({ error: null, acting: false, actedMessageIds: [] })
    Object.assign(useBotStore.getInitialState(), { error: null, acting: false, messages: [], actedMessageIds: [] })
    Object.assign(useAdeStore.getInitialState(), { selectedProjectId: null, projects: [] })
    useMemberDirectoryStore.setState({ summariesByProject: {}, groupMetaByProject: {} })
    vi.unstubAllGlobals()
  })

  it('bot.act 失败写入 bot store error 后群面板直接展示可见错误', async () => {
    ;(window.ade.bot.act as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('bot.act 失败：计划确认已过期'))
    await useBotStore.getState().act('p1', 'bot-card-1', 'act-confirm')
    expect(useBotStore.getState().error).toContain('bot.act 失败：计划确认已过期')
    Object.assign(useBotStore.getInitialState(), { error: useBotStore.getState().error })

    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-chat-error-banner"')
    expect(html).toContain('bot.act 失败：计划确认已过期')
  })

  it('群头部与资料预览消费统一目录快照（标题与管家名来自 MemberDirectory）', async () => {
    const summaries = await useMemberDirectoryStore.getState().refreshSummaries('p1')
    expect(summaries.length).toBe(2)
    Object.assign(useMemberDirectoryStore.getInitialState(), {
      summariesByProject: useMemberDirectoryStore.getState().summariesByProject,
      groupMetaByProject: useMemberDirectoryStore.getState().groupMetaByProject
    })
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('目录群名')
    expect(html).toContain('发给目录管家…')
    expect(html).not.toContain('发给：目录管家')
  })

  it('动作一 openMemberChat 清掉该私聊旧 staged quote，不影响其他私聊暂存引用', () => {
    const entryFor = (memberId: string, msgId: string) => ({
      projectId: 'p1',
      targetMemberId: memberId,
      conversationId: directConversationId('p1', memberId),
      pointer: { sourceKind: 'team_message' as const, projectId: 'p1', messageId: msgId },
      preview: { messageId: msgId, authorized: true, authorLabel: '成员', excerpt: '摘要', taskId: null }
    })
    useConversationQuoteStore.getState().stage(entryFor('m-mgr', 'old-mgr-quote'))
    useConversationQuoteStore.getState().stage(entryFor('m-agent', 'keep-agent-quote'))

    useUiShellStore.getState().openMemberChat({
      projectId: 'p1',
      memberId: 'm-mgr',
      displayName: '目录管家',
      role: 'manager',
      runtimeId: 'cli_codex'
    })
    const after = useConversationQuoteStore.getState().byConversationId
    expect(after[directConversationId('p1', 'm-mgr')]).toBeUndefined()
    expect(after[directConversationId('p1', 'm-agent')]?.pointer.messageId).toBe('keep-agent-quote')
  })

  it('源码防退化：群面板消费 MemberDirectory，不在定时器里并行轮询 team.refresh 成员列表', () => {
    // 纯源码结构断言配合上面的运行期渲染，防止后续回退到双 Store 成员轮询
    const src = readFileSync(join(__dirname, 'ProjectTeamChatPanel.tsx'), 'utf8')
    expect(src).toContain('useProjectMemberDirectory(projectId)')
    expect(src).not.toContain('window.ade.team.members(')
    const timerStart = src.indexOf('const timer = setInterval(')
    const timerEnd = src.indexOf('clearInterval(timer)', timerStart)
    expect(src.slice(timerStart, timerEnd)).not.toContain('useTeamStore.getState().refresh()')
  })
})
