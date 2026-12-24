import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { InputQueueView } from '@shared/chat/input-queue'
import {
  EMPTY_INPUT_QUEUE_VIEW,
  INPUT_QUEUE_POLL_MS,
  PanelInputQueueController,
  queuedDispatchErrorText,
  queuedInputCountLabel,
  summarizeQueuedInputText,
  type InputQueueClient
} from './panel-input-queue'
import { QueuedInputList } from './QueuedInputList'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function viewWith(texts: string[], lastDispatchError: InputQueueView['lastDispatchError'] = null): InputQueueView {
  return {
    items: texts.map((text, index) => ({
      queueItemId: 'turn-' + (index + 1),
      position: index + 1,
      text,
      clientRequestId: 'agent-req-' + (index + 1),
      queuedAt: 1000 + index
    })),
    lastDispatchError
  }
}

function makeTimers() {
  let seq = 0
  const scheduled = new Map<number, { fn: () => void; ms: number }>()
  return {
    scheduled,
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq
      scheduled.set(id, { fn, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      scheduled.delete(handle as unknown as number)
    },
    runAll: () => {
      const entries = [...scheduled.entries()]
      scheduled.clear()
      for (const [, entry] of entries) entry.fn()
    }
  }
}

function makeClient(listImpl: (sessionId: string) => Promise<InputQueueView>, cancelImpl?: (sessionId: string, queueItemId: string) => Promise<boolean>) {
  const listCalls: string[] = []
  const cancelCalls: Array<{ sessionId: string; queueItemId: string }> = []
  const client: InputQueueClient = {
    listQueuedInputs: (sessionId) => {
      listCalls.push(sessionId)
      return listImpl(sessionId)
    },
    cancelQueuedInput: (sessionId, queueItemId) => {
      cancelCalls.push({ sessionId, queueItemId })
      return cancelImpl ? cancelImpl(sessionId, queueItemId) : Promise.resolve(true)
    }
  }
  return { client, listCalls, cancelCalls }
}

describe('面板输入队列投影控制器', () => {
  it('切换会话后读取队列；仍有排队项时按 2 秒轮询，队列清空后停止', async () => {
    let current = viewWith(['第一条排队输入'])
    const { client, listCalls } = makeClient(async () => current)
    const timers = makeTimers()
    const controller = new PanelInputQueueController({
      client,
      pollMs: INPUT_QUEUE_POLL_MS,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    })
    const seen: InputQueueView[] = []
    controller.subscribe((view) => seen.push(view))

    controller.setSession('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(listCalls).toEqual(['s1'])
    expect(controller.getView().items).toHaveLength(1)
    expect(seen.at(-1)?.items[0]?.text).toBe('第一条排队输入')
    expect(timers.scheduled.size).toBe(1)
    expect([...timers.scheduled.values()][0]?.ms).toBe(2000)

    current = EMPTY_INPUT_QUEUE_VIEW
    timers.runAll()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(listCalls).toEqual(['s1', 's1'])
    expect(controller.getView().items).toEqual([])
    expect(timers.scheduled.size).toBe(0)

    controller.dispose()
  })

  it('取消排队项后立刻刷新队列；宿主返回 false（已开始执行）时如实返回 false', async () => {
    let current = viewWith(['第一条', '第二条'])
    const { client, cancelCalls } = makeClient(
      async () => current,
      async (_sessionId, queueItemId) => {
        if (queueItemId === 'turn-2') {
          current = viewWith(['第一条'])
          return true
        }
        return false
      }
    )
    const timers = makeTimers()
    const controller = new PanelInputQueueController({
      client,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    })
    controller.setSession('s1')
    await Promise.resolve()
    await Promise.resolve()

    const cancelled = await controller.cancel('turn-2')
    expect(cancelled).toBe(true)
    expect(cancelCalls).toEqual([{ sessionId: 's1', queueItemId: 'turn-2' }])
    expect(controller.getView().items.map((item) => item.queueItemId)).toEqual(['turn-1'])
    expect(controller.getView().items[0]?.position).toBe(1)

    const stale = await controller.cancel('turn-9')
    expect(stale).toBe(false)
    expect(controller.getView().items).toHaveLength(1)
    controller.dispose()
  })

  it('切换会话时立即清空旧投影，旧会话迟到的队列响应不覆盖新会话', async () => {
    const first = deferred<InputQueueView>()
    const second = deferred<InputQueueView>()
    const { client } = makeClient((sessionId) => (sessionId === 's1' ? first.promise : second.promise))
    const timers = makeTimers()
    const controller = new PanelInputQueueController({
      client,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    })
    controller.setSession('s1')
    controller.setSession('s2')
    expect(controller.getView().items).toEqual([])

    second.resolve(viewWith(['s2 的排队项']))
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.getView().items[0]?.text).toBe('s2 的排队项')

    first.resolve(viewWith(['s1 的旧排队项']))
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.getView().items[0]?.text).toBe('s2 的排队项')

    controller.setSession(null)
    expect(controller.getView().items).toEqual([])
    expect(timers.scheduled.size).toBe(0)
    controller.dispose()
  })

  it('读取队列失败不抛错，并保留上一次投影', async () => {
    let fail = false
    const { client } = makeClient(async () => {
      if (fail) throw new Error('ipc down')
      return viewWith(['保留的排队项'])
    })
    const timers = makeTimers()
    const controller = new PanelInputQueueController({
      client,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer
    })
    controller.setSession('s1')
    await Promise.resolve()
    await Promise.resolve()
    fail = true
    await controller.refresh()
    expect(controller.getView().items[0]?.text).toBe('保留的排队项')
    controller.dispose()
  })
})

describe('排队列表渲染', () => {
  it('显示已排队 N 条、位置序号、原话摘要与取消按钮', () => {
    const view = viewWith(['先帮我检查一下这个目录的构建脚本', '第二行\n  折叠空白并截断：' + '长'.repeat(80)])
    const cancelled: string[] = []
    const html = renderToStaticMarkup(
      createElement(QueuedInputList, {
        view,
        onCancel: (id: string) => {
          cancelled.push(id)
        }
      })
    )
    expect(html).toContain('data-testid="queued-input-list"')
    expect(html).toContain('已排队 2 条')
    expect(html).toContain('data-testid="queued-input-item-turn-1"')
    expect(html).toContain('data-testid="queued-input-item-turn-2"')
    expect(html).toContain('>1.</span>')
    expect(html).toContain('>2.</span>')
    expect(html).toContain('先帮我检查一下这个目录的构建脚本')
    expect(html).toContain('第二行 折叠空白并截断')
    expect(html).toContain('data-testid="queued-input-cancel-turn-1"')
    expect(html).toContain('data-testid="queued-input-cancel-turn-2"')
    expect(html).toContain('取消排队：')
    expect(cancelled).toEqual([])
    expect(html).not.toContain('data-live-stream-key')
  })

  it('lastDispatchError 非空时显示可读提示；空队列无错误时不渲染', () => {
    const view = viewWith([], {
      queueItemId: 'turn-x',
      message: '运行时进程已退出',
      at: 1700000000000
    })
    const html = renderToStaticMarkup(createElement(QueuedInputList, { view, onCancel: () => undefined }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('data-testid="queued-input-dispatch-error"')
    expect(html).toContain('排队项派发失败：运行时进程已退出')

    expect(renderToStaticMarkup(createElement(QueuedInputList, { view: EMPTY_INPUT_QUEUE_VIEW, onCancel: () => undefined }))).toBe('')
    expect(renderToStaticMarkup(createElement(QueuedInputList, { view: null, onCancel: () => undefined }))).toBe('')
  })

  it('摘要与计数文案折叠空白并截断', () => {
    expect(summarizeQueuedInputText('  a\n\n b   c  ')).toBe('a b c')
    const long = '甲'.repeat(100)
    const summary = summarizeQueuedInputText(long, 12)
    expect(summary).toHaveLength(12)
    expect(summary.endsWith('…')).toBe(true)
    expect(queuedInputCountLabel(3)).toBe('已排队 3 条')
    expect(queuedDispatchErrorText(null)).toBeNull()
    expect(queuedDispatchErrorText({ queueItemId: 'q', message: '  ', at: 1 })).toBe('排队项派发失败：宿主未给出失败原因')
  })
})

describe('AgentSessionPanel 在途发送改走入队（接线回归）', () => {
  const source = readFileSync(join(__dirname, 'AgentSessionPanel.tsx'), 'utf8')

  it('busyHere 分支调用非阻塞 enqueueInput 并带 clientRequestId，不再提前 return 丢弃', () => {
    expect(source).toContain('window.ade.agentSession.enqueueInput(selectedId, text, {')
    expect(source).toContain('clientRequestId: attempt.clientRequestId')
    const busyIdx = source.indexOf('if (busyHere) {')
    const sendIdx = source.indexOf('window.ade.agentSession.send(target.id, text, {')
    expect(busyIdx).toBeGreaterThan(-1)
    expect(sendIdx).toBeGreaterThan(busyIdx)
    const busyBlock = source.slice(busyIdx, sendIdx)
    expect(busyBlock).toContain('window.ade.agentSession.enqueueInput')
    expect(busyBlock).toContain('sendAttemptsRef.current.complete(selectedId, attempt.clientRequestId)')
    expect(busyBlock).toContain('setDraft((current) =>')
    expect(busyBlock).toContain('return')
    expect(source).toContain('const response = await window.ade.agentSession.send(target.id, text, {')
    expect(source).not.toContain('if (!text || !selectedProjectId || busyHere ||')
  })

  it('direct 会话同样在途入队并携带 clientRequestId / 引用与回复上下文', () => {
    expect(source).toContain('enqueue: (sessionId, text, sendContext) => window.ade.agentSession.enqueueInput(sessionId, text, {')
    expect(source).toContain('clientRequestId: sendContext.clientRequestId')
    expect(source).toContain('const result = await directController.enqueueInput(quoteRef, followReplyToId)')
    expect(source).toContain('const directBusy =')
    expect(source).toContain('directState.sending || (selectedId !== null && hasTurn(turnStages, selectedId))')
  })

  it('队列视图在输入框上方渲染，取消走 cancelQueuedInput；在途回合仍走 cancelTurn', () => {
    expect(source).toContain('<QueuedInputList')
    expect(source).toContain('contextSlot: composerContextSlot')
    expect(source).toContain('await queueController.cancel(queueItemId)')
    expect(source).toContain('cancelQueuedInput: (sessionId, queueItemId) =>')
    expect(source).toContain('window.ade.agentSession.cancelTurn(session.id)')
  })

  it('发送后、取消后、回合结束/阶段变化后刷新队列，并有低频轮询控制器', () => {
    expect(source).toContain('new PanelInputQueueController({')
    expect(source).toContain('queueController.setSession(selectedId)')
    expect(source).toContain('queueController.subscribe(setQueueView)')
    expect(source).toContain('record.event.type === \'turn-end\'')
    const statusIdx = source.indexOf('window.ade.agentSession.onStatus')
    expect(statusIdx).toBeGreaterThan(-1)
    const statusBlock = source.slice(statusIdx, statusIdx + 500)
    expect(statusBlock).toContain('queueControllerRef.current?.refresh()')
    expect(source).toContain('void queueControllerRef.current?.refresh()')
    expect(source).toContain('allowSendWhileSending: true')
    expect(source).not.toContain('sending: starting,')
    expect(source).not.toContain('!sending &&')
  })

  it('排队项不写进消息流：transcript messages 只来自 sessionTranscript', () => {
    const msgsIdx = source.indexOf('messages: sessionTranscript.page.items')
    expect(msgsIdx).toBeGreaterThan(-1)
    expect(source).not.toContain('messages: [...sessionTranscript')
    expect(source).not.toContain('queuedInput')
  })
})
