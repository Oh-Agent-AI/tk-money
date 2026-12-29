import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdeRendererApi } from '@shared/ipc'
import { IPC_CHANNELS } from '@shared/ipc'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => ({ ok: true })),
  exposed: {} as Record<string, AdeRendererApi>
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: AdeRendererApi) => {
      if (name === 'ade') mocks.exposed.ade = api
    }
  },
  ipcRenderer: {
    invoke: mocks.invoke,
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

import './index'

describe('preload conversation.read / agentSession.send quotedMessageRef 桥', () => {
  beforeEach(() => {
    mocks.invoke.mockClear()
  })

  it('conversation.read 透传结构化 ConversationRef 与 options', async () => {
    const api = mocks.exposed.ade!
    const conversation = {
      kind: 'member_direct' as const,
      projectId: 'p1',
      memberId: 'm1',
      conversationId: 'direct:p1:m1' as `direct:${string}:${string}`
    }
    await api.conversation.read({ conversation, options: { limit: 25, sessionId: 'sess-1' } })
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.CONVERSATION_READ, {
      conversation,
      options: { limit: 25, sessionId: 'sess-1' }
    })
  })

  it('agentSession.send 携带 quotedMessageRef 指针，team.messageMemberReceipts 走既有 channel', async () => {
    const api = mocks.exposed.ade!
    const quotedMessageRef = { sourceKind: 'team_message' as const, projectId: 'p1', messageId: 'tm-1' }
    await api.agentSession.send('sess-1', '继续讨论', {
      clientRequestId: 'cr-preload-1',
      expectedProjectId: 'p1',
      expectedMemberId: 'm1',
      direct: true,
      quotedMessageRef
    })
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_SESSION_SEND, {
      sessionId: 'sess-1',
      text: '继续讨论',
      clientRequestId: 'cr-preload-1',
      expectedProjectId: 'p1',
      expectedMemberId: 'm1',
      direct: true,
      quotedMessageRef
    })

    await api.bot.send('p1', '私聊管家继续讨论', 'cr-bot-1', quotedMessageRef)
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.BOT_SEND, {
      projectId: 'p1',
      text: '私聊管家继续讨论',
      clientRequestId: 'cr-bot-1',
      quotedMessageRef
    })

    await api.team.messageMemberReceipts({ projectId: 'p1', messageId: 'tm-1' })
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.TEAM_MESSAGE_MEMBER_RECEIPTS, {
      projectId: 'p1',
      messageId: 'tm-1'
    })
  })

  it('agentSession.listRuntimeModels 仅在 options.force=true 时透传 force', async () => {
    const api = mocks.exposed.ade!
    await api.agentSession.listRuntimeModels('cli_dsh')
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS, {
      runtimeId: 'cli_dsh'
    })
    await api.agentSession.listRuntimeModels('cli_dsh', { force: false })
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS, {
      runtimeId: 'cli_dsh'
    })
    await api.agentSession.listRuntimeModels('cli_dsh', { force: true })
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.AGENT_SESSION_RUNTIME_MODELS, {
      runtimeId: 'cli_dsh',
      force: true
    })
  })
})
