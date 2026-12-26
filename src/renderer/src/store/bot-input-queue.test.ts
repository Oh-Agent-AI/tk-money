import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import type { InputQueueView, QueuedInputItem } from '@shared/chat/input-queue'
import { useBotStore } from './useBotStore'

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

function queuedItem(queueItemId: string, position: number, text: string): QueuedInputItem {
  return {
    queueItemId,
    position,
    text,
    clientRequestId: 'cid-' + queueItemId,
    quotedMessageRef: null,
    queuedAt: 1700000000000
  }
}

function emptyView(): InputQueueView {
  return { items: [], lastDispatchError: null }
}

interface BotWindowOptions {
  sendImpl?: (projectId: string, text: string, clientRequestId: string) => Promise<unknown>
  listImpl?: (projectId: string) => Promise<BotMessage[]>
  statusImpl?: () => Promise<{ state: string; activeTaskId: null; activeTaskIds: string[] }>
  queueListImpl?: (projectId: string) => Promise<InputQueueView>
  queueCancelImpl?: (projectId: string, queueItemId: string) => Promise<boolean>
}

function installBotWindow(options: BotWindowOptions = {}) {
  const defaultSend = async (_projectId: string, _text: string, _clientRequestId: string) => ({
    sendState: 'completed',
    messages: [] as BotMessage[]
  })
  const defaultList = async (_projectId: string): Promise<BotMessage[]> => []
  const defaultStatus = async () => ({ state: 'idle', activeTaskId: null, activeTaskIds: [] })
  const defaultQueueList = async (_projectId: string): Promise<InputQueueView> => emptyView()
  const defaultQueueCancel = async (_projectId: string, _queueItemId: string): Promise<boolean> => false
  const sendMock = vi.fn(options.sendImpl ?? defaultSend)
  const listMock = vi.fn(options.listImpl ?? defaultList)
  const statusMock = vi.fn(options.statusImpl ?? defaultStatus)
  const listQueuedMock = vi.fn(options.queueListImpl ?? defaultQueueList)
  const cancelQueuedMock = vi.fn(options.queueCancelImpl ?? defaultQueueCancel)
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    ade: {
      bot: {
        send: sendMock,
        listMessages: listMock,
        status: statusMock,
        getProfile: vi.fn(async () => null),
        listQueuedInputs: listQueuedMock,
        cancelQueuedInput: cancelQueuedMock,
        onStatus: undefined
      }
    }
  })
  return { sendMock, listMock, statusMock, listQueuedMock, cancelQueuedMock }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('群聊输入队列：queued 回执与排队列表', () => {
  beforeEach(() => {
    useBotStore.getState().reset()
  })

  afterEach(() => {
    useBotStore.getState().reset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('有在途回合时发送走宿主队列：立即返回 queued，不污染在途状态与消息流', async () => {
    const projectId = 'proj-queue-' + Math.random().toString(36).slice(2, 8)
    const first = deferred<unknown>()
    const userMsg = makeMsg('u1', projectId, 'user', '第一条')
    const botMsg = makeMsg('b1', projectId, 'bot', '第一条回复')
    const view: InputQueueView = {
      items: [queuedItem('qin-1', 1, '第二条')],
      lastDispatchError: null
    }
    let round = 0
    const { sendMock, listQueuedMock } = installBotWindow({
      sendImpl: async (_projectId, _text, clientRequestId) => {
        round += 1
        if (round === 1) return first.promise
        return {
          sendState: 'queued',
          clientRequestId,
          queued: { queueItemId: 'qin-1', position: 1 }
        }
      },
      listImpl: async () => [userMsg, botMsg],
      queueListImpl: async () => view
    })

    const firstOutcome = useBotStore.getState().send(projectId, '第一条')
    expect(useBotStore.getState().sending).toBe(true)

    const secondOutcome = await useBotStore.getState().send(projectId, '第二条')
    expect(secondOutcome).toEqual({ state: 'queued', submittedText: '第二条' })

    const during = useBotStore.getState()
    // 在途那一侧的发送状态原样保留
    expect(during.sending).toBe(true)
    expect(during.sendState).toBe('sending')
    // 排队项不写进消息流：只有第一条的临时气泡
    expect(during.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['第一条'])
    // 立即刷新了宿主队列投影
    expect(during.queuedInputs.items.map((item) => item.queueItemId)).toEqual(['qin-1'])
    expect(listQueuedMock).toHaveBeenCalledWith(projectId)
    expect(sendMock).toHaveBeenCalledTimes(2)
    expect(sendMock.mock.calls[0][2]).not.toBe(sendMock.mock.calls[1][2])

    first.resolve({ sendState: 'completed', messages: [userMsg, botMsg] })
    const resolvedFirst = await firstOutcome
    expect(resolvedFirst.state).toBe('completed')
    expect(useBotStore.getState().sending).toBe(false)
    expect(useBotStore.getState().sendState).toBe('completed')
    expect(useBotStore.getState().messages.some((m) => m.id === botMsg.id)).toBe(true)
  })

  it('渲染层空闲但宿主返回 queued：撤销临时气泡、立即展示排队列表', async () => {
    const projectId = 'proj-idle-queued-' + Math.random().toString(36).slice(2, 8)
    const view: InputQueueView = {
      items: [queuedItem('qin-idle', 1, '稍后执行')],
      lastDispatchError: null
    }
    const { listQueuedMock } = installBotWindow({
      sendImpl: async (_projectId, _text, clientRequestId) => ({
        sendState: 'queued',
        clientRequestId,
        queued: { queueItemId: 'qin-idle', position: 1 }
      }),
      listImpl: async () => [],
      queueListImpl: async () => view
    })

    const outcome = await useBotStore.getState().send(projectId, '稍后执行')
    expect(outcome).toEqual({ state: 'queued', submittedText: '稍后执行' })

    const state = useBotStore.getState()
    expect(state.sending).toBe(false)
    expect(state.sendState).toBe('draft')
    // 排队项不进消息流：临时气泡被撤销
    expect(state.messages).toEqual([])
    expect(state.queuedInputs.items.map((item) => item.queueItemId)).toEqual(['qin-idle'])
    expect(listQueuedMock).toHaveBeenCalledWith(projectId)
  })

  it('cancelQueuedInput 调宿主取消并刷新队列投影', async () => {
    const projectId = 'proj-cancel-' + Math.random().toString(36).slice(2, 8)
    let current: InputQueueView = {
      items: [queuedItem('qin-1', 1, '先发'), queuedItem('qin-2', 2, '后发')],
      lastDispatchError: null
    }
    const { cancelQueuedMock, listQueuedMock } = installBotWindow({
      queueListImpl: async () => current,
      queueCancelImpl: async (_projectId, queueItemId) => {
        current = {
          items: current.items
            .filter((item) => item.queueItemId !== queueItemId)
            .map((item, index) => ({ ...item, position: index + 1 })),
          lastDispatchError: null
        }
        return true
      }
    })
    useBotStore.setState({ queuedInputs: current })
    listQueuedMock.mockClear()

    const cancelled = await useBotStore.getState().cancelQueuedInput(projectId, 'qin-1')
    expect(cancelled).toBe(true)
    expect(cancelQueuedMock).toHaveBeenCalledWith(projectId, 'qin-1')
    expect(listQueuedMock).toHaveBeenCalledWith(projectId)
    const state = useBotStore.getState()
    expect(state.queuedInputs.items.map((item) => item.queueItemId)).toEqual(['qin-2'])
    expect(state.queuedInputs.items[0].position).toBe(1)
  })

  it('completed 旧路径不回归：合并落库消息并在 settle 后刷新队列', async () => {
    const projectId = 'proj-completed-' + Math.random().toString(36).slice(2, 8)
    const userMsg = makeMsg('u-done', projectId, 'user', '问题')
    const botMsg = makeMsg('b-done', projectId, 'bot', '正式回复')
    const { listQueuedMock } = installBotWindow({
      sendImpl: async () => ({ sendState: 'completed', messages: [userMsg, botMsg] }),
      listImpl: async () => [userMsg, botMsg],
      queueListImpl: async () => ({
        items: [],
        lastDispatchError: { queueItemId: 'qin-old', message: '排队项派发失败', at: 1700000000000 }
      })
    })

    const outcome = await useBotStore.getState().send(projectId, '问题')
    expect(outcome).toEqual({ state: 'completed', submittedText: '问题' })
    const state = useBotStore.getState()
    expect(state.sending).toBe(false)
    expect(state.sendState).toBe('completed')
    expect(state.messages.some((m) => m.id === botMsg.id)).toBe(true)
    expect(listQueuedMock).toHaveBeenCalledWith(projectId)
    expect(state.queuedInputs.lastDispatchError?.message).toBe('排队项派发失败')
  })

  it('有排队项时按 2 秒节奏刷新队列，队列清空后回到慢心跳', async () => {
    vi.useFakeTimers()
    const projectId = 'proj-poll-' + Math.random().toString(36).slice(2, 8)
    let view: InputQueueView = {
      items: [queuedItem('qin-poll', 1, '等待中')],
      lastDispatchError: null
    }
    const { listQueuedMock } = installBotWindow({
      listImpl: async () => [],
      queueListImpl: async () => view
    })

    await useBotStore.getState().load(projectId)
    expect(useBotStore.getState().queuedInputs.items).toHaveLength(1)
    const afterLoad = listQueuedMock.mock.calls.length

    await vi.advanceTimersByTimeAsync(2000)
    expect(listQueuedMock.mock.calls.length).toBeGreaterThan(afterLoad)

    view = emptyView()
    await vi.advanceTimersByTimeAsync(2000)
    expect(useBotStore.getState().queuedInputs.items).toHaveLength(0)
    const afterEmpty = listQueuedMock.mock.calls.length

    // 队列空后不再按 2 秒刷新；30 秒慢心跳仍保留
    await vi.advanceTimersByTimeAsync(4000)
    expect(listQueuedMock.mock.calls.length).toBe(afterEmpty)
    await vi.advanceTimersByTimeAsync(26000)
    expect(listQueuedMock.mock.calls.length).toBeGreaterThan(afterEmpty)
  })
})

describe('ChatStream 队列接线源码守卫', () => {
  it('在途仍允许发送、queued 回执按已接收处理、输入框上方渲染排队面板', () => {
    const repoRoot = resolve(__dirname, '../../../..')
    const src = readFileSync(
      join(repoRoot, 'src/renderer/src/components/chat/ChatStream.tsx'),
      'utf8'
    )
    expect(src).not.toContain('if ((!text && !reconcile) || sending || !selectedProjectId) return')
    expect(src).not.toContain('!sending && Boolean(selectedProjectId)')
    expect(src).toContain('QueuedInputPanel')
    expect(src).toContain('allowSendWhileSending')
    expect(src).toContain("outcome.state === 'completed' || outcome.state === 'queued'")
  })
})
