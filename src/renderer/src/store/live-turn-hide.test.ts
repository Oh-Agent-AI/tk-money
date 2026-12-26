import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import { useBotStore } from './useBotStore'
import { shouldRenderLiveTurn, type LiveTurnState } from './live-turn'

/**
 * 群聊「落库正文 + 实时预览」两份正文同时可见的回归守卫。
 *
 * 落库正文是唯一权威：这条 prompt 的回复一旦落库，实时块就不能再渲染。
 * 群聊的 BotMessage 没有回合锚点，按 ZCode 口径不得靠「最近一条 assistant」推断归属，
 * 所以隐藏依据只取 send 回执这一权威事实（created 里带了 bot 消息）。
 */

function makeMsg(id: string, projectId: string, role: 'user' | 'bot', text: string): BotMessage {
  return {
    id,
    projectId,
    role,
    kind: 'text',
    text,
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    retrospectiveId: null,
    actedAt: null,
    generatedBy: null,
    createdAt: new Date().toISOString()
  } as BotMessage
}

function makeLiveTurn(projectId: string, overrides: Partial<LiveTurnState> = {}): LiveTurnState {
  return {
    sessionId: 'sess-hide',
    projectId,
    phase: 'interpret',
    stage: 'writing',
    startedAt: 1000,
    promptStartedAt: 2000,
    thought: '',
    text: '管家正在写的回复',
    tools: [],
    repair: false,
    streamKey: 'streaming:sess-hide:1000',
    turnId: null,
    attemptId: null,
    attribution: 'unknown',
    ...overrides
  }
}

function installBotWindow(options: {
  sendImpl: (projectId: string, text: string, clientRequestId: string) => Promise<unknown>
  listImpl: (projectId: string) => Promise<BotMessage[]>
  statusState?: 'idle' | 'planning'
}) {
  const sendMock = vi.fn(options.sendImpl)
  const listMock = vi.fn(options.listImpl)
  const statusMock = vi.fn(async () => ({
    state: options.statusState ?? 'idle',
    activeTaskId: null,
    activeTaskIds: []
  }))
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    ade: {
      bot: {
        send: sendMock,
        listMessages: listMock,
        status: statusMock,
        getProfile: vi.fn(async () => null),
        onStatus: undefined
      }
    }
  })
  return { sendMock, listMock, statusMock }
}

describe('群聊双正文窗口：回复落库后不再渲染实时块', () => {
  beforeEach(() => {
    useBotStore.getState().reset()
  })

  afterEach(() => {
    useBotStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('planning 期间回复已落库：隐藏标记命中当前 prompt，实时块不再渲染', async () => {
    const projectId = 'proj-hide-planning'
    const userMsg = makeMsg('m-u', projectId, 'user', '问题')
    const botReply = makeMsg('m-b', projectId, 'bot', '已落库的管家正式回复')
    installBotWindow({
      sendImpl: async () => ({ sendState: 'completed', messages: [userMsg, botReply] }),
      listImpl: async () => [userMsg, botReply],
      statusState: 'planning'
    })
    const liveTurn = makeLiveTurn(projectId)
    useBotStore.setState({ liveTurn })

    const outcome = await useBotStore.getState().send(projectId, '问题')
    expect(outcome.state).toBe('completed')

    const state = useBotStore.getState()
    // planning：实时回合状态保留（不丢新 prompt 的早期事件），但这条 prompt 的实时块不再渲染
    expect(state.liveTurn).not.toBeNull()
    expect(state.hiddenLiveTurnPromptAt).toBe(liveTurn.promptStartedAt)
    expect(shouldRenderLiveTurn(state.liveTurn, state.hiddenLiveTurnPromptAt)).toBe(false)
    expect(state.messages.some((m) => m.id === botReply.id)).toBe(true)
  })

  it('非 planning：发送收尾同时清空实时回合与隐藏标记', async () => {
    const projectId = 'proj-hide-idle'
    const userMsg = makeMsg('m-u2', projectId, 'user', '问题')
    const botReply = makeMsg('m-b2', projectId, 'bot', '已落库的管家正式回复')
    installBotWindow({
      sendImpl: async () => ({ sendState: 'completed', messages: [userMsg, botReply] }),
      listImpl: async () => [userMsg, botReply],
      statusState: 'idle'
    })
    useBotStore.setState({ liveTurn: makeLiveTurn(projectId) })

    const outcome = await useBotStore.getState().send(projectId, '问题')
    expect(outcome.state).toBe('completed')

    const state = useBotStore.getState()
    expect(state.liveTurn).toBeNull()
    expect(state.hiddenLiveTurnPromptAt).toBeNull()
    expect(shouldRenderLiveTurn(state.liveTurn, state.hiddenLiveTurnPromptAt)).toBe(false)
  })

  it('这次发送没有落库 bot 消息：保留原隐藏标记，不让已隐藏的重复正文重新出现', async () => {
    const projectId = 'proj-hide-keep'
    const userMsg = makeMsg('m-u3', projectId, 'user', '问题')
    installBotWindow({
      sendImpl: async () => ({ sendState: 'completed', messages: [userMsg] }),
      listImpl: async () => [userMsg],
      statusState: 'planning'
    })
    const liveTurn = makeLiveTurn(projectId)
    useBotStore.setState({ liveTurn, hiddenLiveTurnPromptAt: liveTurn.promptStartedAt })

    const outcome = await useBotStore.getState().send(projectId, '问题')
    expect(outcome.state).toBe('completed')

    const state = useBotStore.getState()
    expect(state.liveTurn).not.toBeNull()
    expect(state.hiddenLiveTurnPromptAt).toBe(liveTurn.promptStartedAt)
    expect(shouldRenderLiveTurn(state.liveTurn, state.hiddenLiveTurnPromptAt)).toBe(false)
  })
})

describe('shouldRenderLiveTurn', () => {
  it('没有实时回合时不渲染', () => {
    expect(shouldRenderLiveTurn(null, null)).toBe(false)
    expect(shouldRenderLiveTurn(null, 2000)).toBe(false)
  })

  it('隐藏标记命中当前 prompt 时不渲染', () => {
    const liveTurn = makeLiveTurn('p1')
    expect(shouldRenderLiveTurn(liveTurn, liveTurn.promptStartedAt)).toBe(false)
  })

  it('没有隐藏标记、或新 prompt 改写了 promptStartedAt 时照常渲染', () => {
    const liveTurn = makeLiveTurn('p1')
    expect(shouldRenderLiveTurn(liveTurn, null)).toBe(true)
    expect(shouldRenderLiveTurn(liveTurn, 1000)).toBe(true)
    const nextPrompt = { ...liveTurn, promptStartedAt: 9000, text: '' }
    expect(shouldRenderLiveTurn(nextPrompt, liveTurn.promptStartedAt)).toBe(true)
  })
})
