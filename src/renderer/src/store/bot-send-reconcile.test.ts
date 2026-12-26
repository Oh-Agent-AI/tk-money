import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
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

function installBotWindow(options: {
  sendImpl: (projectId: string, text: string, clientRequestId: string) => Promise<unknown>
  listImpl: (projectId: string) => Promise<BotMessage[]>
}) {
  const sendMock = vi.fn(options.sendImpl)
  const listMock = vi.fn(options.listImpl)
  const statusMock = vi.fn(async () => ({ state: 'idle', activeTaskId: null, activeTaskIds: [] }))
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
  return { sendMock, listMock }
}

describe('UCR-FIX-03：ChatStream 切页重挂载后 uncertain 核对恢复', () => {
  beforeEach(() => {
    useBotStore.getState().reset()
  })

  afterEach(() => {
    useBotStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('本地 draft 为空但 store 保留原 attempt：空字符串 reconcile 用原 clientRequestId 与原文核对并收敛 completed', async () => {
    const projectId = `proj-reconcile-${Math.random().toString(36).slice(2, 8)}`
    const userMsg = makeMsg('m-user-1', projectId, 'user', '原始问题正文')
    const botReply = makeMsg('m-bot-1', projectId, 'bot', '已落库的管家正式回复')
    const sentIds: string[] = []
    let round = 0
    const { sendMock } = installBotWindow({
      sendImpl: async (_projectId, _text, clientRequestId) => {
        sentIds.push(clientRequestId)
        round += 1
        if (round === 1) {
          return {
            sendState: 'uncertain',
            clientRequestId,
            reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
            message: '请求已发出但回执未确认'
          }
        }
        return { sendState: 'completed', messages: [userMsg, botReply] }
      },
      listImpl: async () => [userMsg, botReply]
    })

    const first = await useBotStore.getState().send(projectId, '原始问题正文')
    expect(first.state).toBe('uncertain')
    expect(useBotStore.getState().sendState).toBe('uncertain')
    expect(useBotStore.getState().error).toContain('回执未确认')

    // 模拟切页重挂载：ChatStream 本地 draft 为 ''，点击「核对结果」调用 send(projectId, '', true)
    const reconciled = await useBotStore.getState().send(projectId, '', true)
    expect(reconciled.state).toBe('completed')
    expect(useBotStore.getState().sendState).toBe('completed')
    expect(useBotStore.getState().sending).toBe(false)
    expect(useBotStore.getState().messages.some((m) => m.id === botReply.id)).toBe(true)
    expect(sendMock).toHaveBeenCalledTimes(2)
    expect(sentIds[0]).toBe(sentIds[1])
    expect(sendMock.mock.calls[1][1]).toBe('原始问题正文')
  })

  it('对账仍返回 uncertain：保持 uncertain 状态与核对按钮错误横幅，可继续点击核对', async () => {
    const projectId = `proj-reconcile-again-${Math.random().toString(36).slice(2, 8)}`
    let round = 0
    const { sendMock } = installBotWindow({
      sendImpl: async (_projectId, _text, clientRequestId) => {
        round += 1
        if (round < 3) {
          return {
            sendState: 'uncertain',
            clientRequestId,
            reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
            message: `第 ${round} 次核对仍未完成`
          }
        }
        return {
          sendState: 'completed',
          messages: [
            makeMsg('m-u', projectId, 'user', '任务'),
            makeMsg('m-b', projectId, 'bot', '最终回复')
          ]
        }
      },
      listImpl: async () => []
    })

    await useBotStore.getState().send(projectId, '任务')
    const r2 = await useBotStore.getState().send(projectId, '', true)
    expect(r2.state).toBe('uncertain')
    expect(useBotStore.getState().sendState).toBe('uncertain')
    expect(useBotStore.getState().error).toContain('第 2 次核对')

    const r3 = await useBotStore.getState().send(projectId, '', true)
    expect(r3.state).toBe('completed')
    expect(sendMock).toHaveBeenCalledTimes(3)
  })

  it('renderer 重启丢失 attempt：reconcile 安全降级刷新 Transcript 并复位 draft，绝不自动重发', async () => {
    const projectId = `proj-restart-${Math.random().toString(36).slice(2, 8)}`
    const serverMsgs = [
      makeMsg('srv-u', projectId, 'user', '重启前的请求'),
      makeMsg('srv-b', projectId, 'bot', '重启前已落库的回复')
    ]
    const { sendMock, listMock } = installBotWindow({
      sendImpl: async () => {
        throw new Error('重启丢失 attempt 后不应自动调用发送')
      },
      listImpl: async () => serverMsgs
    })
    useBotStore.setState({ sendState: 'uncertain', error: '请求已发出但回执未确认', sending: false })

    const outcome = await useBotStore.getState().send(projectId, '', true)
    expect(outcome.state).toBe('draft')
    expect(useBotStore.getState().sendState).toBe('draft')
    expect(useBotStore.getState().error).toBeNull()
    expect(useBotStore.getState().messages.map((m) => m.id)).toEqual(['srv-u', 'srv-b'])
    expect(sendMock).not.toHaveBeenCalled()
    expect(listMock).toHaveBeenCalledWith(projectId, 200)
  })

  it('ChatStream 源码守卫：reconcile 不因空 draft 早退，核对后刷新 Transcript', () => {
    const repoRoot = resolve(__dirname, '../../../..')
    const src = readFileSync(join(repoRoot, 'src/renderer/src/components/chat/ChatStream.tsx'), 'utf8')
    expect(src).toContain('if ((!text && !reconcile) || !selectedProjectId) return')
    expect(src).not.toContain('if ((!text && !reconcile) || sending || !selectedProjectId) return')
  })
})
