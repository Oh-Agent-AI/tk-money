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

function chatItem(
  id: string,
  seq: number,
  block: ChatMessage['blocks'][number],
  user = false,
  turnAnchor?: ChatMessage['turnAnchor']
): ChatMessage {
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
    ...(turnAnchor !== undefined ? { turnAnchor } : {}),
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
    expect(afterFlush).toEqual({
      text: '未落库尾巴',
      thought: '',
      streamKey: 'streaming:session:turn',
      turnId: null,
      attemptId: null,
      attribution: 'unknown',
      truncated: false,
      reconcile: 'unverified'
    })

    expect(reconcileLiveStreamWithTranscript(afterFlush, [
      chatItem('t-3', 5, { kind: 'text', text: '第一段第二段未落库尾巴', format: 'markdown' })
    ])).toBeNull()
  })

  it('后台 session turn-end 清理只删对应 session 流，保留其他在途流；面板 turn-end 分支先于当前选中过滤', () => {
    const s1 = appendLiveStreamDelta(undefined, 'text', 'A1')
    const s2 = appendLiveStreamDelta(undefined, 'text', 'B1')
    s2.thought = 'b'
    const streams = { s1, s2 }
    expect(clearSessionLiveStream(streams, 's2')).toEqual({ s1 })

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

describe('P1-2：稳定 streaming 身份与锚点优先的「已到达即隐藏」', () => {
  const known = (turnId: string, attemptId: string) => ({
    turnId,
    attemptId,
    attribution: 'known' as const
  })

  it('锚点命中且 turn-end 已到：直接隐藏实时预览，不做任何字符串比较', () => {
    const anchor = known('turn-1', 'attempt-1')
    const stream = appendLiveStreamDelta(undefined, 'text', '实时正文还在', {
      sessionId: 's1',
      ...anchor
    })
    // 落库正文与实时正文完全不一致：只要同锚点且回合已结束，仍直接隐藏
    const items = [
      chatItem('u-1', 1, { kind: 'text', text: '实时正文还在（用户原话）', format: 'plain' }, true, anchor),
      chatItem('t-1', 2, { kind: 'text', text: '完全不同的落库文本', format: 'markdown' }, false, anchor)
    ]
    expect(reconcileLiveStreamWithTranscript(stream, items, { turnEnded: true })).toBeNull()

    // 同一份在途数据不走 turn-end 隐藏；非前缀不裁剪，保留完整预览
    expect(reconcileLiveStreamWithTranscript(stream, items, { turnEnded: false })).toEqual(stream)
  })

  it('在途锚点命中：只用同锚点条目做严格前缀裁剪，不混入用户原话或其它回合', () => {
    const anchor = known('turn-1', 'attempt-1')
    let stream = appendLiveStreamDelta(undefined, 'text', '第一段第二段尾巴', {
      sessionId: 's1',
      ...anchor
    })
    stream = appendLiveStreamDelta(stream, 'thought', '先想A再想B', { sessionId: 's1', ...anchor })

    const next = reconcileLiveStreamWithTranscript(stream, [
      chatItem('u-1', 1, { kind: 'text', text: '第一段', format: 'plain' }, true, anchor),
      chatItem(
        't-other',
        2,
        { kind: 'text', text: '第二段', format: 'markdown' },
        false,
        known('turn-2', 'attempt-2')
      ),
      chatItem('t-1', 3, { kind: 'text', text: '第一段', format: 'markdown' }, false, anchor),
      chatItem('th-1', 4, { kind: 'thought', text: '先想A', collapsedByDefault: true }, false, anchor)
    ])
    expect(next).toEqual({
      text: '第二段尾巴',
      thought: '再想B',
      streamKey: 'streaming:s1:attempt:attempt-1',
      turnId: 'turn-1',
      attemptId: 'attempt-1',
      attribution: 'known',
      truncated: false
    })
  })

  it('锚点未知的兼容兜底：非前缀不裁剪并标记 unverified；实时文本是落库后缀时隐藏通道', () => {
    const stream = appendLiveStreamDelta(undefined, 'text', '实时完整正文')
    const nonPrefix = reconcileLiveStreamWithTranscript(stream, [
      chatItem('t-1', 1, { kind: 'text', text: '已落库但不是前缀', format: 'markdown' })
    ])
    expect(nonPrefix).toEqual({ ...stream, reconcile: 'unverified' })

    const tail = appendLiveStreamDelta(undefined, 'text', '尾巴')
    expect(
      reconcileLiveStreamWithTranscript(tail, [
        chatItem('t-2', 2, { kind: 'text', text: '第一段尾巴', format: 'markdown' })
      ])
    ).toBeNull()
  })

  it('换回合：两侧锚点均为 known 且不同时清空旧内容并按新锚点重新累积', () => {
    const anchorA = known('turn-1', 'attempt-1')
    const anchorB = known('turn-2', 'attempt-2')
    let stream = appendLiveStreamDelta(undefined, 'text', '旧回合', { sessionId: 's1', ...anchorA })
    const keyA = stream.streamKey
    stream = appendLiveStreamDelta(stream, 'thought', '旧思考', { sessionId: 's1', ...anchorA })
    stream = appendLiveStreamDelta(stream, 'text', '新回合正文', { sessionId: 's1', ...anchorB })
    expect(stream).toEqual({
      text: '新回合正文',
      thought: '',
      streamKey: 'streaming:s1:attempt:attempt-2',
      turnId: 'turn-2',
      attemptId: 'attempt-2',
      attribution: 'known',
      truncated: false
    })
    expect(stream.streamKey).not.toBe(keyA)

    // 同锚点继续追加；新记录 unknown 而当前 known 时保留当前锚点，不清空
    stream = appendLiveStreamDelta(stream, 'text', '继续', { sessionId: 's1', ...anchorB })
    stream = appendLiveStreamDelta(stream, 'text', '仍保留', {
      sessionId: 's1',
      attribution: 'unknown'
    })
    expect(stream.text).toBe('新回合正文继续仍保留')
    expect(stream.attribution).toBe('known')
    expect(stream.attemptId).toBe('attempt-2')
    expect(stream.streamKey).toBe('streaming:s1:attempt:attempt-2')
  })

  it('锚点从 unknown 变为 known：只采纳锚点不清空已累积文本，流身份保持不变', () => {
    let stream = appendLiveStreamDelta(undefined, 'text', '前半段', {
      sessionId: 's1',
      attribution: 'unknown'
    })
    const key = stream.streamKey
    expect(stream.attribution).toBe('unknown')
    expect(key).toBe('streaming:s1:turn')

    stream = appendLiveStreamDelta(stream, 'text', '后半段', {
      sessionId: 's1',
      ...known('turn-1', 'attempt-1')
    })
    expect(stream.text).toBe('前半段后半段')
    expect(stream.turnId).toBe('turn-1')
    expect(stream.attemptId).toBe('attempt-1')
    expect(stream.attribution).toBe('known')
    expect(stream.streamKey).toBe(key)
  })

  it('实时文本发生过截断时不做前缀裁剪，在途保留完整预览（终态靠锚点隐藏收口）', () => {
    const anchor = known('turn-1', 'attempt-1')
    const stream = appendLiveStreamDelta(undefined, 'text', 'A'.repeat(40_001), {
      sessionId: 's1',
      ...anchor
    })
    expect(stream.truncated).toBe(true)
    expect(stream.text).toHaveLength(40_000)

    const next = reconcileLiveStreamWithTranscript(stream, [
      chatItem(
        't-1',
        1,
        { kind: 'text', text: 'A'.repeat(40_000), format: 'markdown' },
        false,
        anchor
      )
    ])
    expect(next?.text).toBe(stream.text)
    expect(next?.truncated).toBe(true)

    // 回合结束后仍按锚点命中直接隐藏
    expect(
      reconcileLiveStreamWithTranscript(
        stream,
        [
          chatItem(
            't-2',
            2,
            { kind: 'text', text: 'A', format: 'markdown' },
            false,
            anchor
          )
        ],
        { turnEnded: true }
      )
    ).toBeNull()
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
