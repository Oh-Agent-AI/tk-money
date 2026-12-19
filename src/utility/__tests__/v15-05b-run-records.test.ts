/**
 * V1.5-05B · 运行关联落库（05 规格 §3.4、§7.1、§7.2「任务关联」「批次清单」）。
 *
 * 运行关联从内存搬到 SQLite 之后，下面这些事在进程之间也成立：
 * - AT07（关联层）：同一（项目、requestId）只产生一个运行——两个协调器实例、
 *   乃至两个各自打开同一数据库文件的 AdeStore 连接，都由库里的唯一约束裁决；
 * - WK05：requestId 绑定请求内容的检查在重启或第二个实例里同样有效；
 * - 取消先持久化取消意图，再发中断信号；
 * - 一个运行的租约只有一个有效持有者；
 * - 运行与条目的状态是查询投影，别的实例也能读到；批次汇总在读的时候现算。
 * 检查点与回执的落库、崩溃后恢复（AT08）不在这一轮。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import type { AdeExecutionPort } from '../workflow/ade-execution-port'
import { AuthorityGrant } from '../workflow/authority'
import { RequestConflictError, WorkflowRunCoordinator } from '../workflow/run'
import type { RunItemSpec } from '../workflow/confirmation'
import { AdeStore } from '../db/store'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import * as novel from './fixtures/workflow-kit/interactive-novel'
import {
  RUN_DEFAULTS,
  createRunFixture,
  disposeRunFixture,
  novelItems,
  novelKitAt,
  planAndConfirm,
  researchItems,
  researchKitAt,
  startConfirmedRun,
  videoCandidateDigest,
  videoItems,
  videoKitAt,
  videoApprove,
  type RunFixture
} from './helpers/workflow-run-fixture'

const fixtures: RunFixture[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) disposeRunFixture(fixture)
})

const makeFixture = (options: Parameters<typeof createRunFixture>[0] = {}): RunFixture => {
  const fixture = createRunFixture(options)
  fixtures.push(fixture)
  return fixture
}

const waitQuiet = async (coordinator: WorkflowRunCoordinator, runId: string): Promise<void> => {
  await coordinator.waitUntilQuiescent(runId)
}

/** 同一个库上的第二个协调器实例：模拟「另一个进程」，内存全部独立，只有数据库是共享的。 */
const anotherCoordinator = (fixture: RunFixture, overrides: { port?: AdeExecutionPort; grant?: AuthorityGrant } = {}): WorkflowRunCoordinator =>
  new WorkflowRunCoordinator({
    registry: fixture.registry,
    grant: overrides.grant ?? fixture.grant,
    port: overrides.port ?? fixture.mock.port,
    store: fixture.store
  })

/** 每次都按这份内容重新试算并确认：planHash 一定与本次请求一致，拒绝只能来自 requestId 冲突。 */
const startNovel = (
  coordinator: WorkflowRunCoordinator,
  fixture: RunFixture,
  requestId: string,
  items: readonly RunItemSpec[]
): ReturnType<WorkflowRunCoordinator['startRun']> => {
  const { confirmed } = planAndConfirm(fixture.registry, novelKitAt(), items, RUN_DEFAULTS)
  return coordinator.startRun({
    projectId: fixture.projectId,
    requestId,
    kit: novelKitAt(),
    confirmed,
    items,
    ...RUN_DEFAULTS
  })
}

/** 让 alpha 的第二章出现悬空分支：alpha 停在 needs_review，beta 照常完成。 */
const danglingAlpha = { danglingBranch: { bookId: 'book-alpha', chapterNumber: 2, branchId: 'b3', to: 'book-alpha:ending-x' } }

describe('AT07（关联层）· 同一（项目、requestId）只产生一个运行', () => {
  const startSameRequest = (
    coordinator: WorkflowRunCoordinator,
    fixture: RunFixture,
    requestId: string
  ): ReturnType<WorkflowRunCoordinator['startRun']> => {
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    return coordinator.startRun({
      projectId: fixture.projectId,
      requestId,
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
  }

  it('两个协调器实例共用一个库：一个 started、一个 deduplicated，库里一行、租约一个持有者、只有第一个实例推进', async () => {
    const fixture = makeFixture()
    const second = anotherCoordinator(fixture)
    const first = startSameRequest(fixture.coordinator, fixture, 'at07-one-run')
    expect(first.status).toBe('started')
    await waitQuiet(fixture.coordinator, first.runId)
    const delegationsAfterFirst = fixture.mock.requests.length
    expect(delegationsAfterFirst).toBeGreaterThan(0)

    const secondAssoc = startSameRequest(second, fixture, 'at07-one-run')
    // 第二个实例拿到的是同一条运行关联，来自库里的投影，而不是又启动了一份图
    expect(secondAssoc.status).toBe('deduplicated')
    expect(secondAssoc.runId).toBe(first.runId)
    expect(secondAssoc.items).toEqual(first.items)
    expect(secondAssoc.revision).toBe(first.revision)
    // 没有第二次委派：只有第一个实例在推进
    expect(fixture.mock.requests).toHaveLength(delegationsAfterFirst)

    // 库里只有一个运行；条目行数等于清单条目数
    const runs = fixture.store.listWorkflowRuns({ projectId: fixture.projectId })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ id: first.runId, requestId: 'at07-one-run' })
    expect(fixture.store.listWorkflowItems(first.runId).map((item) => item.itemId)).toEqual(['A', 'B'])
    // 租约只有一个持有者、版本 1；第二个实例启动后既没有接管也没有加版本
    expect(runs[0].leaseOwner).toMatch(/^coord_/)
    expect(runs[0].leaseVersion).toBe(1)
    expect(runs[0].leaseExpiresAt).not.toBeNull()
  })

  it('两个各自打开同一数据库文件的 AdeStore 连接：裁决同样在数据库', async () => {
    const fixture = makeFixture()
    const storeB = new AdeStore(join(fixture.dataDir, 'store.sqlite'))
    try {
      const second = new WorkflowRunCoordinator({
        registry: fixture.registry,
        grant: fixture.grant,
        port: fixture.mock.port,
        store: storeB
      })
      const { confirmed } = planAndConfirm(fixture.registry, researchKitAt(), researchItems, RUN_DEFAULTS)
      const items = researchItems
      const first = fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'at07-two-connections',
        kit: researchKitAt(),
        confirmed,
        items,
        ...RUN_DEFAULTS
      })
      expect(first.status).toBe('started')
      await waitQuiet(fixture.coordinator, first.runId)
      const delegationsAfterFirst = fixture.mock.requests.length
      expect(delegationsAfterFirst).toBeGreaterThan(0)

      const secondAssoc = second.startRun({
        projectId: fixture.projectId,
        requestId: 'at07-two-connections',
        kit: researchKitAt(),
        confirmed,
        items,
        ...RUN_DEFAULTS
      })
      expect(secondAssoc.status).toBe('deduplicated')
      expect(secondAssoc.runId).toBe(first.runId)
      expect(fixture.mock.requests).toHaveLength(delegationsAfterFirst)
      // 另一个连接看到的也是同一行：库里只有一条运行，租约没有被第二个持有者改写
      const runsFromB = storeB.listWorkflowRuns({ projectId: fixture.projectId })
      expect(runsFromB).toHaveLength(1)
      expect(runsFromB[0]).toMatchObject({ id: first.runId, leaseVersion: 1 })
      expect(runsFromB[0].leaseOwner).not.toBeNull()
    } finally {
      storeB.close()
    }
  })
})

describe('WK05 · requestId 绑定请求内容在第二个实例同样有效', () => {
  it('实例 1 用请求 R 启动，实例 2 提交不同内容报 REQUEST_CONFLICT；相同内容返回 deduplicated', async () => {
    const fixture = makeFixture()
    const second = anotherCoordinator(fixture)
    const [alpha, beta] = novelItems
    const first = startNovel(fixture.coordinator, fixture, 'wk05-cross', [beta])
    await waitQuiet(fixture.coordinator, first.runId)
    const delegationsAfterFirst = fixture.mock.requests.length

    try {
      startNovel(second, fixture, 'wk05-cross', [alpha])
      throw new Error('不同内容复用同一 requestId 不应当成功')
    } catch (error) {
      expect(error).toBeInstanceOf(RequestConflictError)
      const conflict = error as RequestConflictError
      expect(conflict.code).toBe('REQUEST_CONFLICT')
      expect(conflict.runId).toBe(first.runId)
      expect(conflict.actual).not.toBe(conflict.expected)
    }
    // 内容相同：新实例返回原运行，不推进
    const again = startNovel(second, fixture, 'wk05-cross', [beta])
    expect(again.status).toBe('deduplicated')
    expect(again.runId).toBe(first.runId)
    expect(fixture.mock.requests).toHaveLength(delegationsAfterFirst)
    // 原运行还是原来那份内容
    expect(fixture.store.listWorkflowItems(first.runId).map((item) => item.itemId)).toEqual([beta.itemId])
  })

  it('重启用同一请求提交不同内容：同样报 REQUEST_CONFLICT（裁决在库里，不靠本实例内存）', async () => {
    const fixture = makeFixture()
    const [alpha, beta] = novelItems
    const first = startNovel(fixture.coordinator, fixture, 'wk05-restart', [beta])
    await waitQuiet(fixture.coordinator, first.runId)
    // 新实例的内存是空的，唯一共享的是数据库
    const restarted = anotherCoordinator(fixture)
    try {
      startNovel(restarted, fixture, 'wk05-restart', [alpha])
      throw new Error('重启后提交不同内容不应当成功')
    } catch (error) {
      expect(error).toBeInstanceOf(RequestConflictError)
      expect((error as RequestConflictError).runId).toBe(first.runId)
    }
  })
})

describe('取消先落库，再发中断信号', () => {
  it('实例 1 取消后，新实例读到已取消；同一个请求再启动返回的是已取消的原运行，不推进', async () => {
    const fixture = makeFixture({ novelFault: danglingAlpha })
    const first = startNovel(fixture.coordinator, fixture, 'cancel-persist', novelItems)
    await waitQuiet(fixture.coordinator, first.runId)
    const beforeCancel = fixture.coordinator.status(first.runId)
    expect(beforeCancel.cancelled).toBe(false)

    fixture.coordinator.cancelRun(first.runId)
    const afterCancel = fixture.coordinator.status(first.runId)
    expect(afterCancel.cancelled).toBe(true)
    // 取消意图在库里：换了实例也读得到
    expect(fixture.store.getWorkflowRun(first.runId)?.cancelRequestedAt).not.toBeNull()

    const second = anotherCoordinator(fixture)
    const projected = second.status(first.runId)
    expect(projected.cancelled).toBe(true)
    expect(projected.batchStatus).toBe('cancelled')
    // 已取消的批次保留成功项：beta 的完成没有被动过
    expect(projected.items.map((item) => [item.itemId, item.state])).toEqual(
      afterCancel.items.map((item) => [item.itemId, item.state])
    )
    expect(projected.items.find((item) => item.itemId === 'book-beta')?.state).toBe('completed')

    // 同一个请求再启动：返回已取消的原运行，不推进
    const delegations = fixture.mock.requests.length
    const again = startNovel(second, fixture, 'cancel-persist', novelItems)
    expect(again.status).toBe('deduplicated')
    expect(again.runId).toBe(first.runId)
    expect(fixture.mock.requests).toHaveLength(delegations)
    const statusAfter = second.status(first.runId)
    expect(statusAfter.cancelled).toBe(true)
    expect(statusAfter.items.map((item) => item.state)).toEqual(afterCancel.items.map((item) => item.state))
  })

  it('取消在途运行时意图先落库：新实例立刻读得到取消标记', async () => {
    const fixture = makeFixture()
    const first = startConfirmedRun(fixture, videoKitAt(), videoItems(), 'cancel-inflight-05b', {
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(fixture.coordinator, first.assoc.runId)
    expect(fixture.coordinator.cancelRun(first.assoc.runId).cancelled).toBe(true)
    // 另一个实例（只共享数据库）读到取消标记与条目投影
    const second = anotherCoordinator(fixture)
    const projected = second.status(first.assoc.runId)
    expect(projected.cancelled).toBe(true)
    expect(projected.items.every((item) => item.state === 'cancelled')).toBe(true)
    expect(projected.batchStatus).toBe('cancelled')
  })
})

describe('状态投影 · 批次状态的五种类别', () => {
  it('needs_review：一本待处理、一本完成的小说运行，另一个实例读到的条目与批次状态一致', async () => {
    const fixture = makeFixture({ novelFault: danglingAlpha })
    const first = startNovel(fixture.coordinator, fixture, 'projection-needs-review', novelItems)
    await waitQuiet(fixture.coordinator, first.runId)
    const here = fixture.coordinator.status(first.runId)
    expect(here.batchStatus).toBe('needs_review')

    const second = anotherCoordinator(fixture)
    const there = second.status(first.runId)
    expect(there.batchStatus).toBe(here.batchStatus)
    expect(there.coverage).toEqual(here.coverage)
    expect(there.items.map((item) => [item.itemId, item.state])).toEqual(
      here.items.map((item) => [item.itemId, item.state])
    )
    expect(there.items.find((item) => item.itemId === 'book-alpha')?.state).toBe('needs_review')
    expect(there.items.find((item) => item.itemId === 'book-beta')?.state).toBe('completed')
  })

  it('succeeded：全部完成的运行从另一个实例读到 succeeded', async () => {
    const fixture = makeFixture()
    const first = startConfirmedRun(fixture, researchKitAt(), researchItems, 'projection-succeeded')
    await waitQuiet(fixture.coordinator, first.assoc.runId)
    expect(fixture.coordinator.status(first.assoc.runId).batchStatus).toBe('succeeded')
    const second = anotherCoordinator(fixture)
    const projected = second.status(first.assoc.runId)
    expect(projected.batchStatus).toBe('succeeded')
    expect(projected.items.map((item) => item.state)).toEqual(['completed'])
  })

  it('failed：两个条目都被授权拒绝的运行从另一个实例读到 failed', async () => {
    const fixture = makeFixture()
    // 授权清单不带任何能力：小说夹具的 adapt 步骤（structured_generation）对两个条目都被拒
    const restricted = anotherCoordinator(fixture, {
      grant: new AuthorityGrant(fixture.projectId, {
        executors: ['book.parse@1.0.0', 'story.validate@1.0.0', 'story.compile@1.0.0'],
        capabilities: []
      })
    })
    const first = startNovel(restricted, fixture, 'projection-failed', novelItems)
    await waitQuiet(restricted, first.runId)
    const here = restricted.status(first.runId)
    expect(here.batchStatus).toBe('failed')
    const second = anotherCoordinator(fixture)
    const projected = second.status(first.runId)
    expect(projected.batchStatus).toBe('failed')
    expect(projected.items.map((item) => item.state)).toEqual(['failed', 'failed'])
  })

  it('partial：一个完成、一个失败的运行从另一个实例读到 partial', async () => {
    const fixture = makeFixture()
    // 条目 B 的生成委派直接失败：B failed，A 停在人工确认
    const port: AdeExecutionPort = {
      executeAgent(request) {
        if (request.itemId === 'B') throw new Error('B 的生成失败（模拟）')
        return fixture.mock.port.executeAgent(request)
      }
    }
    const partial = anotherCoordinator(fixture, { port })
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const first = partial.startRun({
      projectId: fixture.projectId,
      requestId: 'projection-partial',
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(partial, first.runId)
    expect(partial.status(first.runId).items.find((item) => item.itemId === 'B')?.state).toBe('failed')
    // A 批准通过后完成：部分成功、部分失败，批次是 partial
    const waiting = partial.itemState(first.runId, 'A')
    expect(partial.submitDecision(first.runId, 'A', videoApprove(waiting.outputs?.verdicts as video.QcReport)).status).toBe('accepted')
    await waitQuiet(partial, first.runId)
    const here = partial.status(first.runId)
    expect(here.batchStatus).toBe('partial')

    const second = anotherCoordinator(fixture)
    const projected = second.status(first.runId)
    expect(projected.batchStatus).toBe('partial')
    expect(projected.items.map((item) => [item.itemId, item.state])).toEqual([
      ['A', 'completed'],
      ['B', 'failed']
    ])
  })

  it('cancelled：取消后的批次保留成功项，批次状态为 cancelled', async () => {
    const fixture = makeFixture({ novelFault: danglingAlpha })
    const first = startNovel(fixture.coordinator, fixture, 'projection-cancelled', novelItems)
    await waitQuiet(fixture.coordinator, first.runId)
    fixture.coordinator.cancelRun(first.runId)
    expect(fixture.coordinator.status(first.runId).batchStatus).toBe('cancelled')
    const second = anotherCoordinator(fixture)
    const projected = second.status(first.runId)
    expect(projected.batchStatus).toBe('cancelled')
    // 保留成功项：已完成的 beta 仍是 completed
    expect(projected.items.find((item) => item.itemId === 'book-beta')?.state).toBe('completed')
    expect(projected.items.find((item) => item.itemId === 'book-alpha')?.state).toBe('needs_review')
  })
})

describe('别的实例不能推进库里的运行', () => {
  it('retryItem / submitDecision / deriveRun 明确拒绝，库里的状态不变', async () => {
    const fixture = makeFixture({ novelFault: danglingAlpha })
    const first = startNovel(fixture.coordinator, fixture, 'foreign-advance', novelItems)
    await waitQuiet(fixture.coordinator, first.runId)
    const second = anotherCoordinator(fixture)
    const itemsBefore = fixture.store.listWorkflowItems(first.runId).map((item) => [item.itemId, item.state])
    const runsBefore = fixture.store.listWorkflowRuns({ projectId: fixture.projectId })

    const foreignReason = /已登记在库，但不在本实例内存里/
    expect(() => second.retryItem(first.runId, 'book-beta')).toThrow(foreignReason)
    expect(() =>
      second.submitDecision(first.runId, 'book-beta', { action: 'approve', digest: 'whatever' })
    ).toThrow(foreignReason)
    expect(() => second.deriveRun(first.runId, 'foreign-advance-rev2')).toThrow(foreignReason)

    // 库里的状态没变：没有任何投影被第二个实例改写
    expect(fixture.store.listWorkflowItems(first.runId).map((item) => [item.itemId, item.state])).toEqual(itemsBefore)
    expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toEqual(runsBefore)

    // 连库里都没有的运行按未登记拒绝
    expect(() => second.retryItem('p-demo:no-such-run:0000000000000000', 'book-beta')).toThrow(/未登记/)
  })
})

describe('taskId 挂载到已审批 Task', () => {
  it('给了本项目真实 Task：写进运行关联并用于委派；不给时沿用占位标识', async () => {
    const fixture = makeFixture()
    const task = fixture.store.createTask({ projectId: fixture.projectId, title: '已审批的视频批次任务', agentRole: 'creative' })
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const start = (requestId: string, taskId?: string): ReturnType<WorkflowRunCoordinator['startRun']> =>
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId,
        kit: videoKitAt(),
        confirmed,
        items,
        ...RUN_DEFAULTS,
        ...(taskId !== undefined ? { taskId } : {})
      })

    const bound = start('task-bound', task.id)
    expect(bound.status).toBe('started')
    expect(bound.taskId).toBe(task.id)
    expect(fixture.store.getWorkflowRun(bound.runId)?.taskId).toBe(task.id)
    await waitQuiet(fixture.coordinator, bound.runId)
    // agent 委派请求带的就是这个 Task
    const delegated = fixture.mock.requests.find((entry) => entry.request.workflowRunId === bound.runId)
    expect(delegated?.request.taskId).toBe(task.id)

    const placeholder = start('task-placeholder')
    expect(placeholder.taskId).toBe(`${fixture.projectId}:task:task-placeholder`)
    expect(fixture.store.getWorkflowRun(placeholder.runId)?.taskId).toBeNull()
    // 后台线程还在推进：等它停靠完，别把正在写投影的库关掉
    await waitQuiet(fixture.coordinator, placeholder.runId)
  })

  it('别的项目的 Task 或不存在的 Task：启动被拒，库里没有留下运行行', async () => {
    const fixture = makeFixture()
    fixture.store.db
      .prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('p-other', '别的项目', '夹具', new Date().toISOString(), new Date().toISOString())
    const foreignTask = fixture.store.createTask({ projectId: 'p-other', title: '别的项目的任务', agentRole: 'creative' })
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const start = (taskId: string): unknown =>
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'task-rejected',
        kit: videoKitAt(),
        confirmed,
        items,
        ...RUN_DEFAULTS,
        taskId
      })

    expect(() => start('task-missing')).toThrow(/Task task-missing 不存在/)
    expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toHaveLength(0)
    expect(() => start(foreignTask.id)).toThrow(/属于项目 p-other/)
    expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toHaveLength(0)
    // 被拒的启动没有占掉 requestId：换上真实 Task 照常启动
    const task = fixture.store.createTask({ projectId: fixture.projectId, title: '本项目任务', agentRole: 'creative' })
    const assoc = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'task-rejected',
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      taskId: task.id
    })
    expect(assoc.status).toBe('started')
    await waitQuiet(fixture.coordinator, assoc.runId)
  })
})
