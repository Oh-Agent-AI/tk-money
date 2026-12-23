import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentSession } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import {
  appendLiveStreamDelta,
  clearSessionLiveStream,
  reconcileLiveStreamWithTranscript
} from './live-stream-state'
import {
  DirectChatSessionController,
  buildDirectPanelConversation,
  type DirectMemberTarget
} from './direct-binding'
import { ConversationTranscriptController } from '../chat/conversation-transcript-controller'

function chatItem(id: string, seq: number, block: ChatMessage['blocks'][number], user = false): ChatMessage {
  return {
    id,
    projectId: 'p1',
    conversationId: 'direct:p1:m1',
    seq,
    orderKey: `2026-12-23T00:00:00.000Z|seq:${String(seq).padStart(8, '0')}`,
    revision: 1,
    author: user
      ? { kind: 'user', memberId: 'u1', displayName: '用户', canInspectProfile: false }
      : { kind: 'agent', memberId: 'm1', displayName: '成员', canInspectProfile: true },
    createdAt: '2026-12-23T00:00:00.000Z',
    replyToId: null,
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks: [block],
    source: { kind: 'agent_session', id }
  }
}

describe('复审3：Agent 流式正文与 transcript 收敛不重复、后台 turn-end 清流', () => {
  it('流式累积后按已落库正文重叠前缀裁剪，只保留未落库尾部；整段落库后清空预览', () => {
    let stream = appendLiveStreamDelta(undefined, 'thought', '先想A')
    stream = appendLiveStreamDelta(stream, 'thought', '再想B')
    stream = appendLiveStreamDelta(stream, 'text', '第一段')
    stream = appendLiveStreamDelta(stream, 'text', '第二段')
    stream = appendLiveStreamDelta(stream, 'text', '未落库尾巴')

    const afterFlush = reconcileLiveStreamWithTranscript(stream, [
      chatItem('u-1', 1, { kind: 'text', text: '第一段第二段（用户原话不应误裁）', format: 'plain' }, true),
      chatItem('t-1', 2, { kind: 'text', text: '第一段', format: 'markdown' }),
      chatItem('t-2', 3, { kind: 'text', text: '第二段', format: 'markdown' }),
      chatItem('th-1', 4, { kind: 'thought', text: '先想A再想B', collapsedByDefault: true })
    ])
    expect(afterFlush).toEqual({ text: '未落库尾巴', thought: '' })

    expect(reconcileLiveStreamWithTranscript(afterFlush, [
      chatItem('t-3', 5, { kind: 'text', text: '第一段第二段未落库尾巴', format: 'markdown' })
    ])).toBeNull()
  })

  it('后台 session turn-end 清理只删对应 session 流，保留其他在途流；面板 turn-end 分支先于当前选中过滤', () => {
    const streams = {
      s1: { text: 'A1', thought: '' },
      s2: { text: 'B1', thought: 'b' }
    }
    expect(clearSessionLiveStream(streams, 's2')).toEqual({ s1: { text: 'A1', thought: '' } })

    const source = readFileSync(join(__dirname, 'AgentSessionPanel.tsx'), 'utf8')
    const onEventStart = source.indexOf('window.ade.agentSession.onEvent')
    const turnEndIdx = source.indexOf("record.event.type === 'turn-end'", onEventStart)
    const selectedFilterIdx = source.indexOf('record.sessionId !== liveRef.current.id', onEventStart)
    expect(turnEndIdx).toBeGreaterThan(onEventStart)
    expect(turnEndIdx).toBeLessThan(selectedFilterIdx)
    expect(source).toContain("record.event.type === 'tool'")
    expect(source).toContain('reconcileLiveStreamWithTranscript')
  })
})

describe('复审2：direct open blocked / Runtime 失败仍按 direct target 读取既有历史', () => {
  const target: DirectMemberTarget = {
    projectId: 'p1',
    memberId: 'm-agent-1',
    displayName: '阿策',
    role: 'research',
    runtimeId: 'cli_codex'
  }

  it('openMemberContext 抛 Runtime 错误或返回 blocked 时 session 为 null，但 conversation ref 仍指向该成员私聊并拉到历史', async () => {
    for (const mode of ['reject', 'blocked-view'] as const) {
      const controller = new DirectChatSessionController({
        openMemberContext: async () => {
          if (mode === 'reject') throw new Error('Runtime 进程启动失败')
          return {
            session: null,
            continuity: {
              id: 'c1',
              projectId: 'p1',
              memberId: target.memberId,
              contextKey: 'direct',
              continuityMode: 'blocked',
              reason: 'RUNTIME_UNAVAILABLE',
              adeSessionId: null,
              beforeNativeFingerprint: null,
              afterNativeFingerprint: null,
              lastAppliedChangeSeq: 0,
              evidenceRefs: [],
              summaryRef: null,
              summaryIncluded: false,
              nextAction: null,
              createdAt: '2026-12-23T00:00:00.000Z'
            },
            summaryRef: null,
            summaryText: null
          }
        },
        events: async () => [],
        send: async () => ({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
      })
      await controller.open(target)
      const state = controller.getState()
      expect(state.status).toBe('blocked')
      expect(state.session).toBeNull()
      expect(state.error).toContain('无法打开与 阿策 的私聊')

      const ref = buildDirectPanelConversation(target, state.session)
      expect(ref).toEqual({
        kind: 'member_direct',
        projectId: 'p1',
        memberId: target.memberId,
        conversationId: 'direct:p1:m-agent-1'
      })

      const transcript = new ConversationTranscriptController({
        read: async ({ conversation }) => {
          expect(conversation).toEqual(ref)
          return {
            items: [chatItem('hist-1', 3, { kind: 'text', text: '私聊既有历史正文', format: 'markdown' })],
            linkedBotMessages: {},
            linkedHandoffs: {},
            hasMore: false
          }
        }
      })
      await transcript.open(ref!)
      expect(transcript.getState().page.items.map((i) => i.id)).toEqual(['hist-1'])
      expect(transcript.getState().page.items[0]!.blocks[0]).toMatchObject({ text: '私聊既有历史正文' })
      transcript.dispose()
      controller.dispose()
    }
  })

  it('有已打开 session 时显式携带 explicitSessionId；非 direct 返回 null', () => {
    const session = { id: 'sess-9', projectId: 'p1' } as AgentSession
    expect(buildDirectPanelConversation(target, session)).toMatchObject({ explicitSessionId: 'sess-9' })
    expect(buildDirectPanelConversation(null, session)).toBeNull()
  })
})


describe('UCR-FIX-05 direct 私聊 Runtime 选择器', () => {
  it('opening / blocked 且 session 为 null 时仍锁定成员私聊底栏引擎选择', () => {
    const source = readFileSync(join(__dirname, 'AgentSessionPanel.tsx'), 'utf8')
    expect(source).toContain('locked={Boolean(session || direct)}')
  })
})
