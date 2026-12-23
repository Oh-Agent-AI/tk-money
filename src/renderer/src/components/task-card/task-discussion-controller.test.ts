import { describe, expect, it } from 'vitest'
import type {
  TaskTimelineFilter,
  TaskTimelineItemView,
  TaskTimelinePageView,
  TeamReceipt,
  TeamSend
} from '@shared/team-contracts'
import type { TaskHandoffResultView } from '@shared/d5d-handoff-contracts'
import { TaskDiscussionController } from './task-discussion-controller'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function item(id: string, taskId = 't1'): TaskTimelineItemView {
  return {
    sourceKey: `key:${id}`,
    kind: 'comment',
    timestamp: '2026-12-22T00:00:00.000Z',
    authorLabel: '用户',
    authorMemberId: null,
    body: id,
    taskId,
    messageId: id,
    replyToId: null,
    originSurface: 'task',
    sourceKind: 'message',
    sourceId: null,
    artifactRefs: []
  }
}

function handoffResult(projectId: string, taskId: string, label: string): TaskHandoffResultView {
  return {
    current: {
      taskId,
      projectId,
      assignmentVersion: 1,
      planVersion: null,
      previousAssignee: label,
      previousRunId: null,
      candidateArtifactId: null,
      candidateVersionNo: null,
      status: 'current',
      invalidReason: null,
      stopBlocked: false,
      generatedAt: '2026-12-22T00:00:00.000Z',
      dedupKey: `handoff-${label}`,
      completed: [],
      unknownInFlight: [],
      remaining: [],
      nextSteps: [],
      sourceRefs: [],
      zeroLlm: true
    },
    history: []
  }
}

function receipt(status: TeamReceipt['status'] = 'stored', reasonCode?: string): TeamReceipt {
  return {
    messageId: 'msg-receipt',
    seq: 1,
    status,
    deliveryIds: [],
    ...(reasonCode ? { reasonCode } : {})
  }
}

function setup(initialProjectId = 'p1', initialTaskId = 't1') {
  const timelineCalls: Array<{
    projectId: string
    taskId: string
    options: { filter?: TaskTimelineFilter; cursor?: string | null; limit?: number }
    d: Deferred<TaskTimelinePageView>
  }> = []
  const handoffCalls: Array<{
    projectId: string
    taskId: string
    d: Deferred<TaskHandoffResultView>
  }> = []
  const sendCalls: Array<{ input: TeamSend; d: Deferred<TeamReceipt> }> = []
  const boardRefreshes: Array<{ projectId: string; taskIds: string[] }> = []
  let requestSeq = 0

  const controller = new TaskDiscussionController(initialProjectId, initialTaskId, {
    timeline: (projectId, taskId, options) => {
      const d = deferred<TaskTimelinePageView>()
      timelineCalls.push({ projectId, taskId, options, d })
      return d.promise
    },
    handoff: (projectId, taskId) => {
      const d = deferred<TaskHandoffResultView>()
      handoffCalls.push({ projectId, taskId, d })
      return d.promise
    },
    send: (input) => {
      const d = deferred<TeamReceipt>()
      sendCalls.push({ input, d })
      return d.promise
    },
    refreshBoardSummary: (projectId, taskIds) => {
      boardRefreshes.push({ projectId, taskIds })
    },
    createRequestId: () => `req-${++requestSeq}`
  })

  const reloadTimelineCalls = () => timelineCalls.filter((call) => !call.options.cursor)

  const resolveReload = async (
    reloadIndex: number,
    items: TaskTimelineItemView[],
    extra?: { hasMore?: boolean; nextCursor?: string; handoffLabel?: string }
  ): Promise<void> => {
    const tc = reloadTimelineCalls()[reloadIndex]
    const hc = handoffCalls[reloadIndex]
    tc.d.resolve({
      items,
      hasMore: extra?.hasMore ?? false,
      ...(extra?.nextCursor ? { nextCursor: extra.nextCursor } : {})
    })
    hc.d.resolve(handoffResult(tc.projectId, tc.taskId, extra?.handoffLabel ?? tc.taskId))
    await flush()
  }

  return {
    controller,
    timelineCalls,
    handoffCalls,
    sendCalls,
    boardRefreshes,
    reloadTimelineCalls,
    resolveReload
  }
}

describe('TaskDiscussionController 异步竞态', () => {
  it('切换任务后，旧任务的迟到 timeline/handoff 响应不覆盖新任务', async () => {
    const { controller, reloadTimelineCalls, resolveReload } = setup('p1', 't1')
    const first = controller.mountOrSync('p1', 't1')
    expect(controller.getState().loading).toBe(true)

    const second = controller.mountOrSync('p1', 't2')
    expect(controller.getState().taskKey).toBe('p1:t2')
    expect(reloadTimelineCalls()).toHaveLength(2)

    await resolveReload(1, [item('t2-item', 't2')], { handoffLabel: 'handoff-t2' })
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['t2-item'])
    expect(controller.getState().handoff?.current.previousAssignee).toBe('handoff-t2')
    expect(controller.getState().loading).toBe(false)

    await resolveReload(0, [item('t1-stale', 't1')], { handoffLabel: 'handoff-t1-stale' })
    expect(controller.getState().taskKey).toBe('p1:t2')
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['t2-item'])
    expect(controller.getState().handoff?.current.previousAssignee).toBe('handoff-t2')
    await Promise.all([first, second])
  })

  it('切换 projectId 相同 id 的任务时按 projectId:id 复核旧响应', async () => {
    const { controller, resolveReload } = setup('proj-A', 'same-id')
    void controller.mountOrSync('proj-A', 'same-id')
    void controller.mountOrSync('proj-B', 'same-id')
    expect(controller.getState().taskKey).toBe('proj-B:same-id')

    await resolveReload(1, [item('from-B', 'same-id')])
    await resolveReload(0, [item('from-A', 'same-id')])
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['from-B'])
  })

  it('筛选切换时旧筛选的迟到响应和迟到错误都被忽略，loading 不被旧请求提前关闭', async () => {
    const { controller, timelineCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    const filterPromise = controller.setFilter('discuss')
    expect(controller.getState().filter).toBe('discuss')
    expect(timelineCalls[1].options).toEqual({ filter: 'discuss', limit: 30 })

    // 旧筛选的迟到失败：不应把 error 写到新筛选上，也不应把新筛选的 loading 置为 false
    timelineCalls[0].d.reject(new Error('old filter failed'))
    await flush()
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().loading).toBe(true)

    await resolveReload(1, [item('discuss-1')])
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['discuss-1'])
    expect(controller.getState().loading).toBe(false)
    await filterPromise
  })

  it('旧筛选的迟到成功响应在新筛选已落地后返回也不会覆盖', async () => {
    const { controller, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    void controller.setFilter('handoff')
    await resolveReload(1, [item('handoff-row')])
    await resolveReload(0, [item('all-row-stale')])
    expect(controller.getState().filter).toBe('handoff')
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['handoff-row'])
  })

  it('加载更多分页中切换筛选：旧页不追加到新筛选，也不覆盖新分页状态', async () => {
    const { controller, timelineCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    await resolveReload(0, [item('p1-1')], { hasMore: true, nextCursor: 'cursor-1' })

    void controller.loadMore()
    expect(controller.getState().loadingMore).toBe(true)
    expect(timelineCalls[1].options).toEqual({ filter: 'all', cursor: 'cursor-1', limit: 30 })

    void controller.setFilter('changes')
    expect(controller.getState().loadingMore).toBe(false)
    await resolveReload(1, [item('changes-1')], { hasMore: false })

    const moreDeferred = timelineCalls[1].d
    moreDeferred.resolve({ items: [item('old-page-2')], hasMore: false })
    await flush()

    expect(controller.getState().filter).toBe('changes')
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['changes-1'])
    expect(controller.getState().loadingMore).toBe(false)
    expect(controller.getState().error).toBeNull()
  })

  it('加载更多分页中发生后台刷新（任务证据变化/发送后刷新）：旧页不追加到刷新后的第一页', async () => {
    const { controller, timelineCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    await resolveReload(0, [item('m1')], { hasMore: true, nextCursor: 'c1' })

    void controller.loadMore()
    void controller.reload()
    await resolveReload(1, [item('fresh-1'), item('m1')], { hasMore: true, nextCursor: 'c-new' })

    timelineCalls[1].d.resolve({ items: [item('stale-page2')], hasMore: false })
    await flush()

    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['fresh-1', 'm1'])
    expect(controller.getState().timeline.nextCursor).toBe('c-new')
    expect(controller.getState().loadingMore).toBe(false)
  })

  it('加载更多防重入、正常追加去重及当前页错误状态处理', async () => {
    const { controller, timelineCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    await resolveReload(0, [item('a'), item('b')], { hasMore: true, nextCursor: 'c1' })

    void controller.loadMore()
    void controller.loadMore()
    expect(timelineCalls).toHaveLength(2)

    timelineCalls[1].d.resolve({ items: [item('b'), item('c')], hasMore: true, nextCursor: 'c2' })
    await flush()
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['a', 'b', 'c'])
    expect(controller.getState().loadingMore).toBe(false)

    void controller.loadMore()
    timelineCalls[2].d.reject(new Error('page3 network down'))
    await flush()
    expect(controller.getState().loadingMore).toBe(false)
    expect(controller.getState().error).toBe('page3 network down')
  })

  it('发送成功后触发刷新：刷新前发出的旧加载迟到落地也不能把新评论刷没', async () => {
    const { controller, sendCalls, boardRefreshes, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    controller.setDraft('新评论内容')
    const requestIdBeforeSend = controller.getState().requestId

    const sendPromise = controller.send()
    expect(controller.getState().sending).toBe(true)
    expect(sendCalls[0].input).toMatchObject({
      projectId: 'p1',
      taskId: 't1',
      clientRequestId: requestIdBeforeSend,
      text: '新评论内容',
      mode: 'discuss'
    })

    sendCalls[0].d.resolve(receipt('stored'))
    await flush()
    // 发送成功已清空草稿并发起发送后刷新（reload index = 1），此时初始加载 reload 0 仍在途
    expect(controller.getState().draft).toBe('')
    expect(controller.getState().sending).toBe(false)
    expect(controller.getState().loading).toBe(true)

    await resolveReload(1, [item('just-sent'), item('older')])
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['just-sent', 'older'])
    expect(boardRefreshes).toEqual([{ projectId: 'p1', taskIds: ['t1'] }])

    // 初始加载带着旧快照迟到返回
    await resolveReload(0, [item('older')])
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['just-sent', 'older'])
    await sendPromise
  })

  it('发送期间切换任务：旧回执不清新任务草稿、不触发新任务刷新、不改新任务状态', async () => {
    const { controller, timelineCalls, sendCalls, boardRefreshes, resolveReload } = setup('p1', 'task-A')
    void controller.mountOrSync('p1', 'task-A')
    await resolveReload(0, [item('a-1', 'task-A')])

    controller.setDraft('A 的留言')
    const sendA = controller.send()
    expect(controller.getState().sending).toBe(true)

    // 切换到另一项目的另一任务（即使组件未靠 key 重挂载，内部守卫也必须生效）
    void controller.setTask('p2', 'task-B')
    controller.setDraft('B 的新草稿')
    const bDraftRequestId = controller.getState().requestId
    const timelineCountAfterSwitch = timelineCalls.length

    // A 的迟到回执到达：不能清 B 草稿、不能触发 reload、不能改 requestId
    sendCalls[0].d.resolve(receipt('stored'))
    await flush()
    await sendA

    expect(controller.getState().taskKey).toBe('p2:task-B')
    expect(controller.getState().draft).toBe('B 的新草稿')
    expect(controller.getState().requestId).toBe(bDraftRequestId)
    expect(controller.getState().error).toBeNull()
    expect(timelineCalls.length).toBe(timelineCountAfterSwitch)
    expect(boardRefreshes).toEqual([])
  })

  it('发送期间切换任务且 B 也在发送：A 的迟到成功/失败回执不会提前关掉 B 的 sending 或写错误', async () => {
    const { controller, sendCalls } = setup('p1', 'task-A')
    controller.setDraft('from A')
    const sendA = controller.send()

    void controller.setTask('p1', 'task-B')
    controller.setDraft('from B')
    const sendB = controller.send()
    expect(controller.getState().sending).toBe(true)

    // A 迟到成功
    sendCalls[0].d.resolve(receipt('stored'))
    await sendA
    expect(controller.getState().sending).toBe(true)
    expect(controller.getState().draft).toBe('from B')
    expect(controller.getState().error).toBeNull()

    // 再在 B 的发送仍在途时让另一个迟到错误尝试落地（通过新发送场景验证 blocked 迟到路径）
    void controller.setTask('p1', 'task-C')
    controller.setDraft('from C')
    const sendC = controller.send()
    sendCalls[1].d.reject(new Error('B network error'))
    await sendB
    expect(controller.getState().sending).toBe(true)
    expect(controller.getState().error).toBeNull()

    sendCalls[2].d.resolve(receipt('stored'))
    await sendC
  })

  it('发送期间切换任务后收到 blocked 或网络异常：不把旧任务错误写到新任务', async () => {
    const { controller, sendCalls } = setup('p1', 'task-A')
    controller.setDraft('blocked A')
    const sendA = controller.send()
    void controller.setTask('p1', 'task-B')
    sendCalls[0].d.resolve(receipt('blocked', 'policy_blocked'))
    await sendA
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().sending).toBe(false)

    controller.setDraft('fail A')
    void controller.setTask('p1', 'task-A')
    controller.setDraft('fail on A2')
    const sendA2 = controller.send()
    void controller.setTask('p1', 'task-B')
    sendCalls[1].d.reject(new Error('late network failure'))
    await sendA2
    expect(controller.getState().taskKey).toBe('p1:task-B')
    expect(controller.getState().error).toBeNull()
  })

  it('同一任务内：未改动草稿在发送成功后清空并换 requestId；发送中继续输入的新草稿不被清空', async () => {
    const { controller, sendCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    await resolveReload(0, [])

    controller.setDraft('原始草稿')
    const req1 = controller.getState().requestId
    const firstSend = controller.send()
    controller.setDraft('原始草稿 + 继续输入')
    sendCalls[0].d.resolve(receipt('stored'))
    await firstSend
    await flush()
    expect(controller.getState().draft).toBe('原始草稿 + 继续输入')
    expect(controller.getState().requestId).not.toBe(req1)

    // 完成正在进行的 reload 后再次发送（草稿保持不变）
    await resolveReload(1, [])
    const secondSend = controller.send()
    sendCalls[1].d.resolve(receipt('stored'))
    await secondSend
    expect(controller.getState().draft).toBe('')
  })

  it('blocked 在当前任务保留草稿并报错；loading/error 在重试失败后再次成功可恢复', async () => {
    const { controller, timelineCalls, sendCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    controller.setDraft('hello')
    const s1 = controller.send()
    sendCalls[0].d.resolve(receipt('blocked', 'no_permission'))
    await s1
    expect(controller.getState().sending).toBe(false)
    expect(controller.getState().draft).toBe('hello')
    expect(controller.getState().error).toBe('留言未发送：no_permission')

    // 重试 reload（index 1），旧错误被清掉；reload 0 仍在途
    void controller.reload()
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().loading).toBe(true)

    timelineCalls[1].d.reject(new Error('timeline boom'))
    await flush()
    expect(controller.getState().loading).toBe(false)
    expect(controller.getState().error).toBe('timeline boom')

    void controller.reload()
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().loading).toBe(true)
    await resolveReload(2, [item('ok')])
    expect(controller.getState().loading).toBe(false)
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['ok'])
  })

  it('发送网络异常在当前任务展示错误并保留草稿与 requestId 供重试', async () => {
    const { controller, sendCalls } = setup()
    controller.setDraft('retry me')
    const reqId = controller.getState().requestId
    const pending = controller.send()
    sendCalls[0].d.reject(new Error('network offline'))
    await pending
    expect(controller.getState().sending).toBe(false)
    expect(controller.getState().error).toBe('network offline')
    expect(controller.getState().draft).toBe('retry me')
    expect(controller.getState().requestId).toBe(reqId)
  })

  it('dispose 后迟到的加载与发送回执不再落地；StrictMode 式重新挂载可恢复加载', async () => {
    const { controller, sendCalls, resolveReload } = setup()
    void controller.mountOrSync('p1', 't1')
    controller.setDraft('before dispose')
    const sending = controller.send()
    controller.dispose()

    sendCalls[0].d.resolve(receipt('stored'))
    await sending
    await resolveReload(0, [item('after-dispose')])
    expect(controller.getState().timeline.items).toEqual([])
    expect(controller.getState().draft).toBe('before dispose')

    // StrictMode remount：同一 controller 再次 mountOrSync 能重新加载并落地
    void controller.mountOrSync('p1', 't1')
    expect(controller.getState().loading).toBe(true)
    await resolveReload(1, [item('remounted')])
    expect(controller.getState().timeline.items.map((i) => i.body)).toEqual(['remounted'])
    expect(controller.getState().loading).toBe(false)
  })
})


describe('任务讨论 uncertain 回执', () => {
  it('普通发送被拦截，显式核对复用请求 ID', async () => {
    const { controller, sendCalls, resolveReload } = setup()
    controller.setDraft('task comment')
    const first = controller.send()
    const requestId = sendCalls[0]!.input.clientRequestId
    sendCalls[0]!.d.resolve({
      ...receipt(),
      sendState: 'uncertain',
      clientRequestId: requestId,
      reasonCode: 'DISPATCH_RECEIPT_UNKNOWN'
    })
    await first
    expect(controller.getState()).toMatchObject({ sendUncertain: true, draft: 'task comment' })

    await controller.send()
    expect(sendCalls).toHaveLength(1)
    const reconciling = controller.send(true)
    expect(sendCalls[1]!.input.clientRequestId).toBe(requestId)
    sendCalls[1]!.d.resolve(receipt())
    await flush()
    await resolveReload(0, [])
    await reconciling
    expect(controller.getState()).toMatchObject({ sendUncertain: false, draft: '' })
  })
})


describe('Batch5 任务讨论旧 timeline 双查询清理', () => {
  it('loadTimeline=false 时挂载/筛选/发送不再请求 timeline，仅保留已授权的交接卡查询', async () => {
    let timelineCalls = 0
    let handoffCalls = 0
    let sendCalls = 0
    const controller = new TaskDiscussionController('p1', 't1', {
      loadTimeline: false,
      timeline: async () => {
        timelineCalls += 1
        return { items: [], hasMore: false }
      },
      handoff: async () => {
        handoffCalls += 1
        return { current: null, history: [] } as unknown as TaskHandoffResultView
      },
      send: async () => {
        sendCalls += 1
        return { status: 'stored', sendState: 'completed' } as never
      },
      isAvailable: () => true
    })
    await controller.mountOrSync('p1', 't1')
    controller.setFilter('discuss')
    await controller.loadMore()
    controller.setDraft('仅讨论留言')
    await controller.send()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(timelineCalls).toBe(0)
    expect(handoffCalls).toBe(1)
    expect(sendCalls).toBe(1)
    expect(controller.getState().filter).toBe('discuss')
  })
})
