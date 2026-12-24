import { describe, expect, it } from 'vitest'
import { ScopeInputQueue } from '../chat/input-queue'

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ScopeInputQueue', () => {
  it('空闲时提交立即派发，调用方拿到结果', async () => {
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(payload.text)
        return `done:${payload.text}`
      }
    })

    const submitted = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    expect(submitted.queued).toBe(false)
    if (submitted.queued) throw new Error('不应入队')
    await expect(submitted.promise).resolves.toBe('done:第一条')
    expect(calls).toEqual(['第一条'])
    expect(queue.list('p1').items).toHaveLength(0)
  })

  it('有在途回合时只入队并立即返回回执，前面的回合结束后按 FIFO 派发', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(payload.text)
        if (payload.text === '第一条') await gate.promise
        return payload.text
      }
    })

    const first = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    const second = queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    const third = queue.submit({ projectId: 'p1', text: '第三条' }, { text: '第三条', clientRequestId: 'r3' })

    expect(first.queued).toBe(false)
    expect(second).toEqual({ queued: true, receipt: { queueItemId: expect.any(String), position: 1 } })
    expect(third).toEqual({ queued: true, receipt: { queueItemId: expect.any(String), position: 2 } })
    expect(calls).toEqual(['第一条'])
    expect(queue.list('p1').items.map((item) => [item.position, item.text])).toEqual([
      [1, '第二条'],
      [2, '第三条']
    ])

    gate.resolve()
    if (first.queued) throw new Error('不应入队')
    await first.promise
    await gate.promise
    // 等队列排空
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual(['第一条', '第二条', '第三条'])
    expect(queue.list('p1').items).toHaveLength(0)
  })

  it('排队项派发失败只记录，不卡住后面的项', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(payload.text)
        if (payload.text === '第一条') await gate.promise
        if (payload.text === '第二条') throw new Error('第二条失败')
        return payload.text
      }
    })

    const first = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    queue.submit({ projectId: 'p1', text: '第三条' }, { text: '第三条', clientRequestId: 'r3' })
    gate.resolve()
    if (first.queued) throw new Error('不应入队')
    await first.promise
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(calls).toEqual(['第一条', '第二条', '第三条'])
    const view = queue.list('p1')
    expect(view.items).toHaveLength(0)
    expect(view.lastDispatchError?.message).toBe('第二条失败')
  })

  it('立即派发失败向调用方抛错，排队项照常排空', async () => {
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(payload.text)
        if (payload.text === '第一条') throw new Error('第一条失败')
        return payload.text
      }
    })

    const first = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    if (first.queued) throw new Error('不应入队')
    await expect(first.promise).rejects.toThrow('第一条失败')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual(['第一条', '第二条'])
  })

  it('取消仍在排队的项；在途项取消不了', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(payload.text)
        if (payload.text === '第一条') await gate.promise
        return payload.text
      }
    })

    const first = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    const second = queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    if (first.queued || !second.queued) throw new Error('入队状态不符')

    expect(queue.cancel('p1', '不存在的项')).toBe(false)
    expect(queue.cancel('p1', second.receipt.queueItemId)).toBe(true)
    expect(queue.list('p1').items).toHaveLength(0)
    gate.resolve()
    if (first.queued) throw new Error('不应入队')
    await first.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual(['第一条'])
  })

  it('同一个幂等键不会排两次', async () => {
    const gate = deferred()
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        if (payload.text === '第一条') await gate.promise
        return payload.text
      }
    })

    queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    const second = queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    const again = queue.submit({ projectId: 'p1', text: '第二条' }, { text: '第二条', clientRequestId: 'r2' })
    if (!second.queued || !again.queued) throw new Error('应入队')

    expect(again.receipt.queueItemId).toBe(second.receipt.queueItemId)
    expect(queue.list('p1').items).toHaveLength(1)
    gate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('不同范围互不阻塞', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new ScopeInputQueue<{ projectId: string; text: string }>({
      scopeOf: (payload) => payload.projectId,
      dispatch: async (payload) => {
        calls.push(`${payload.projectId}:${payload.text}`)
        if (payload.projectId === 'p1') await gate.promise
        return payload.text
      }
    })

    const first = queue.submit({ projectId: 'p1', text: '第一条' }, { text: '第一条', clientRequestId: 'r1' })
    const other = queue.submit({ projectId: 'p2', text: '另一项目' }, { text: '另一项目', clientRequestId: 'r9' })
    expect(other.queued).toBe(false)
    if (other.queued) throw new Error('不应入队')
    await other.promise
    expect(calls).toEqual(['p1:第一条', 'p2:另一项目'])
    gate.resolve()
    if (first.queued) throw new Error('不应入队')
    await first.promise
  })
})

