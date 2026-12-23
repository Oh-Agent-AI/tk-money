import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSession, AgentSessionEvent } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import type { TeamMemberView } from '@shared/team-contracts'
import { DirectChatSessionController } from '@renderer/components/agent-session/direct-binding'
import { formatMemberRouteReceipt } from '@renderer/components/chat/MemberRouteReceiptList'
import {
  buildStagedConversationQuote,
  pickDefaultQuoteTargetMemberId,
  useConversationQuoteStore
} from './conversation-quote'

function member(overrides: Partial<TeamMemberView> = {}): TeamMemberView {
  return {
    id: 'm-agent-1',
    projectId: 'p1',
    kind: 'agent',
    displayName: '市场分析师',
    role: 'research',
    runtimeBindingRef: 'cli_codex',
    status: 'active',
    createdAt: '2026-12-23T00:00:00.000Z',
    ...overrides
  }
}

function groupChatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'tm-group-1',
    projectId: 'p1',
    conversationId: 'group:p1',
    seq: 9,
    orderKey: '2026-12-23T00:00:00.000Z|seq:000000000009',
    revision: 1,
    author: { kind: 'agent', memberId: 'm-agent-1', displayName: '市场分析师', canInspectProfile: true },
    createdAt: '2026-12-23T00:00:00.000Z',
    replyToId: null,
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks: [{ kind: 'text', text: '群里的完整分析正文，只用于本地预览，不应放进结构化指针。', format: 'markdown' }],
    source: { kind: 'team_message', id: 'tm-group-1' },
    ...overrides
  }
}

function userMsgOf(): ChatMessage {
  return groupChatMessage({
    author: { kind: 'user', memberId: 'u1', displayName: '我', canInspectProfile: false }
  })
}

afterEach(() => {
  useConversationQuoteStore.getState().reset()
})

describe('群转私聊结构化引用与分项回执', () => {
  it('结构化 pointer 只含 sourceKind/projectId/messageId，preview 摘要不混入 pointer', () => {
    const staged = buildStagedConversationQuote({ message: groupChatMessage(), targetMemberId: 'm-agent-1' })!
    expect(staged.pointer).toEqual({
      sourceKind: 'team_message',
      projectId: 'p1',
      messageId: 'tm-group-1'
    })
    expect(Object.keys(staged.pointer).sort()).toEqual(['messageId', 'projectId', 'sourceKind'])
    expect(JSON.stringify(staged.pointer)).not.toContain('完整分析正文')
    expect(staged.preview.excerpt).toContain('群里的完整分析正文')
    expect(staged.conversationId).toBe('direct:p1:m-agent-1')
  })

  it('迟到清除不抹掉同会话新暂存的引用；默认目标优先作者，用户作者回退可选 active Agent', () => {
    const first = buildStagedConversationQuote({ message: groupChatMessage(), targetMemberId: 'm-agent-1' })!
    useConversationQuoteStore.getState().stage(first)
    const secondMessage = groupChatMessage({ source: { kind: 'team_message', id: 'tm-group-2' }, id: 'tm-group-2' })
    const second = buildStagedConversationQuote({ message: secondMessage, targetMemberId: 'm-agent-1' })!
    useConversationQuoteStore.getState().stage(second)
    useConversationQuoteStore.getState().clear(first.conversationId, first.pointer.messageId)
    expect(useConversationQuoteStore.getState().byConversationId[first.conversationId]?.pointer.messageId).toBe('tm-group-2')

    const members = [
      member({ id: 'inactive-a', status: 'inactive' }),
      member({ id: 'm-agent-1', displayName: '市场分析师' }),
      member({ id: 'm-agent-2', displayName: '内容策划师' })
    ]
    expect(pickDefaultQuoteTargetMemberId(groupChatMessage(), members)).toBe('m-agent-1')
    const userMsg = groupChatMessage({
      author: { kind: 'user', memberId: 'u1', displayName: '我', canInspectProfile: false }
    })
    expect(pickDefaultQuoteTargetMemberId(userMsg, members)).toBe('m-agent-1')
    expect(pickDefaultQuoteTargetMemberId(userMsg, members, 'm-agent-2')).toBe('m-agent-2')
    expect(pickDefaultQuoteTargetMemberId(userMsg, [member({ status: 'inactive' })])).toBeNull()
  })

  it('复审1：候选与默认目标支持 Manager（作者 Manager 或显式指定 Manager），排除 inactive/user', () => {
    const mgr = member({ id: 'm-mgr', kind: 'manager', displayName: '项目管家' })
    const agent = member({ id: 'm-agent', kind: 'agent' })
    const user = member({ id: 'm-user', kind: 'user' })
    const managerMsg = groupChatMessage({
      author: { kind: 'manager', memberId: 'm-mgr', displayName: '项目管家', canInspectProfile: true }
    })
    expect(pickDefaultQuoteTargetMemberId(managerMsg, [user, mgr, agent])).toBe('m-mgr')
    expect(pickDefaultQuoteTargetMemberId(userMsgOf(), [user, mgr, agent], 'm-mgr')).toBe('m-mgr')
    expect(pickDefaultQuoteTargetMemberId(userMsgOf(), [user, mgr, agent])).toBe('m-agent')
    expect(pickDefaultQuoteTargetMemberId(userMsgOf(), [{ ...mgr, status: 'inactive' }])).toBeNull()

    const staged = buildStagedConversationQuote({ message: managerMsg, targetMemberId: 'm-mgr' })!
    expect(staged.conversationId).toBe('direct:p1:m-mgr')
    expect(staged.pointer).toEqual({ sourceKind: 'team_message', projectId: 'p1', messageId: 'tm-group-1' })
  })

  it('多成员分项回执按各成员真实状态独立展示，不被单一整体状态覆盖', () => {
    const lines = [
      formatMemberRouteReceipt({ memberId: 'a', kind: 'agent', displayName: '市场分析师', route: 'team_delivery', status: 'completed', deliveryId: 'd1', reasonCode: null, reason: null, replyMessageId: 'r1' }),
      formatMemberRouteReceipt({ memberId: 'b', kind: 'agent', displayName: '内容策划师', route: 'team_delivery', status: 'processing', deliveryId: 'd2', reasonCode: null, reason: null, replyMessageId: null }),
      formatMemberRouteReceipt({ memberId: 'c', kind: 'agent', displayName: '数据分析师', route: 'team_delivery', status: 'blocked', deliveryId: 'd3', reasonCode: 'BUDGET_UNAUTHORIZED', reason: '预算未授权', replyMessageId: null })
    ]
    expect(lines).toEqual([
      '✓ 市场分析师 已回复',
      '● 内容策划师 处理中',
      '! 数据分析师 预算未授权'
    ])
  })

  it('DirectChatSessionController 发送只传 quotedMessageRef 指针并参与幂等指纹；成功后允许调用方清理', async () => {
    const session = {
      id: 'sess-b',
      projectId: 'p1',
      purpose: 'interactive',
      status: 'active',
      surface: 'panel',
      runtimeId: 'cli_codex'
    } as AgentSession
    const sentContexts: Array<Record<string, unknown>> = []
    const controller = new DirectChatSessionController({
      openMemberContext: async () => ({
        session,
        continuity: { continuityMode: 'live', reason: null, nextAction: null } as never,
        summaryRef: null,
        summaryText: null
      }),
      events: async (_id: string): Promise<AgentSessionEvent[]> => [],
      send: async (_id, _text, context) => {
        sentContexts.push(context as unknown as Record<string, unknown>)
        throw new Error('before send failed')
      }
    })
    await controller.open({
      projectId: 'p1',
      memberId: 'm-agent-1',
      displayName: '市场分析师',
      role: 'research',
      runtimeId: 'cli_codex'
    })
    controller.setDraft('请结合刚才那条继续分析')
    const staged = buildStagedConversationQuote({ message: groupChatMessage(), targetMemberId: 'm-agent-1' })!

    await controller.send(false, staged.pointer)
    await controller.send(false, staged.pointer)
    expect(sentContexts[0].quotedMessageRef).toEqual(staged.pointer)
    expect(sentContexts[1].clientRequestId).toBe(sentContexts[0].clientRequestId)

    await controller.send(false, { ...staged.pointer, messageId: 'tm-other' })
    expect(sentContexts[2].clientRequestId).not.toBe(sentContexts[1].clientRequestId)
    controller.dispose()
  })
})
