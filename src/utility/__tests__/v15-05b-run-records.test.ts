/**
 * V1.5-05B · 运行关联落库（05 规格 §3.4、§7.1、§7.2「任务关联」「批次清单」）。
 *
 * 运行关联从内存搬到 SQLite 之后，下面这些事在进程之间也成立：
 * - AT07（关联层）：同一（项目、requestId）只产生一个运行——两个协调器实例、
 *   乃至两个各自打开同一数据库文件的 AdeStore 连接，都由库里的唯一约束裁决；
 * - WK05：requestId 绑定请求内容的检查在重启或第二个实例里同样有效；
 * - 取消先持久化取消意图，再发中断信号；别的实例落的意图，推进中的实例在读得到的地方同步；
 * - 一个运行只由登记它的实例推进（租约这一轮只登记，不围栏）；
 * - 运行与条目的状态是查询投影，别的实例也能读到；批次汇总按规格 §7.1 的词表在读的时候现算，
 *   投影读不到的东西是「未知」，不记成「没有」。
 * 检查点与回执的落库、崩溃后恢复（AT08）不在这一轮：推进中的实例崩溃后，
 * 运行停在库里的投影上，新实例里不能续跑（见 v15-04-receipts 的 AT33 用例）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { AdeExecutionPort, AgentDelegationRequest, AgentDelegationResult } from '../workflow/ade-execution-port'
import { AuthorityGrant } from '../workflow/authority'
import { InvalidRequestIdError, RequestConflictError, WorkflowRunCoordinator } from '../workflow/run'
import type { RunItemSpec } from '../workflow/confirmation'
import { AdeStore } from '../db/store'
import { registerWorkflowRun, workflowBatchStatus, type RegisterWorkflowRunInput } from '../db/workflow-runs'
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

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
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

/** 让第一条指定能力的委派停在半空：请求已发出、结果没回来；放行时由模拟端口给出结果。 */
function holdFirstDelegation(fixture: RunFixture, capability: string): {
  port: AdeExecutionPort
  started: Promise<void>
  release: () => Promise<void>
} {
  const started = deferred<void>()
  const gate = deferred<AgentDelegationResult>()
  let held: AgentDelegationRequest | null = null
  const port: AdeExecutionPort = {
    executeAgent(request) {
      if (request.requires[0] !== capability) return fixture.mock.port.executeAgent(request)
      held = request
      started.resolve()
      return gate.promise
    }
  }
  return {
    port,
    started: started.promise,
    release: async () => {
      gate.resolve(await fixture.mock.port.executeAgent(held!))
    }
  }
}

/**
 * 另一个执行者：真实的工作线程、自己打开的连接，握着同一数据库文件的写锁登记同一请求，
 * 正向用例在 beginHold 后延迟提交；超时用例只在显式 release 后提交。两条实际连接靠数据库裁决冲突；
 * IPC 仅用于同步夹具生命周期，避免测试线程被 CI 调度暂停时锁提前放开。
 */
const LOCK_HOLDER_SOURCE = `
const { DatabaseSync } = require('node:sqlite')
const { parentPort, workerData } = require('node:worker_threads')
const db = new DatabaseSync(workerData.dbPath)
db.exec('PRAGMA foreign_keys = ON')
db.exec('SAVEPOINT holder')
db.prepare(
  'INSERT INTO workflow_runs (id, project_id, request_id, request_digest, kit_id, kit_version, plan_hash, revision, lease_owner, kit_json, items_json, confirmed_json, created_at, updated_at)' +
    " VALUES (?, ?, ?, 'holder-digest', 'demo-kit', '0.1.0', 'holder-hash', 1, 'holder', '{}', '[]', '{}', ?, ?)"
).run(workerData.id, workerData.projectId, workerData.requestId, workerData.now, workerData.now)
// A watchdog aborts/rolls back instead of committing on timeout. A stalled
// contender cannot turn the fixture's watchdog into a successful registration.
const watchdog = setTimeout(() => {
  db.exec('ROLLBACK TO SAVEPOINT holder')
  db.exec('RELEASE SAVEPOINT holder')
  db.close()
  throw new Error('lock holder watchdog: explicit release/commit did not arrive')
}, 8_000)
function commit() {
  db.exec('RELEASE SAVEPOINT holder')
  db.close()
  clearTimeout(watchdog)
  parentPort.postMessage('committed')
  parentPort.close()
}
parentPort.once('message', (message) => {
  if (workerData.holdMs === null) {
    if (message !== 'release') throw new Error('unexpected lock holder message')
    commit()
  } else {
    if (message !== 'beginHold') throw new Error('unexpected lock holder message')
    setTimeout(commit, workerData.holdMs)
  }
})
parentPort.postMessage('locked')
`

async function startLockHolder(
  dbPath: string,
  input: { projectId: string; requestId: string; now: string },
  holdMs: number | null
): Promise<{ worker: Worker; committed: Promise<void>; beginHold: () => void; release: () => void }> {
  const worker = new Worker(LOCK_HOLDER_SOURCE, {
    eval: true,
    workerData: { dbPath, holdMs, id: 'holder-run', ...input }
  })
  // Subscribe to both phases before waiting for the first message; worker
  // failures must reject both phases, not leave committed pending forever.
  let lockedResolve!: () => void
  let lockedReject!: (error: Error) => void
  let commitResolve!: () => void
  let commitReject!: (error: Error) => void
  const locked = new Promise<void>((resolve, reject) => {
    lockedResolve = resolve
    lockedReject = reject
  })
  const committed = new Promise<void>((resolve, reject) => {
    commitResolve = resolve
    commitReject = reject
  })
  // The synchronous contender may throw and leave before awaiting committed.
  // Keep its rejection observable to explicit awaiters without an orphaned
  // unhandled rejection during cleanup.
  void committed.catch(() => {})
  const fail = (error: Error): void => {
    lockedReject(error)
    commitReject(error)
  }
  worker.on('message', (message) => {
    if (message === 'locked') lockedResolve()
    if (message === 'committed') commitResolve()
  })
  worker.on('error', fail)
  worker.on('exit', (code) => fail(new Error(`lock holder exited before completing (code ${code})`)))
  const readyTimeout = setTimeout(() => fail(new Error('lock holder did not acquire the lock')), 5_000)
  try {
    await locked
  } catch (error) {
    await worker.terminate()
    throw error
  } finally {
    clearTimeout(readyTimeout)
  }
  return {
    worker, committed,
    beginHold: () => worker.postMessage('beginHold'),
    release: () => worker.postMessage('release')
  }
}

const busyTimeoutOf = (store: AdeStore): number =>
  Number((store.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout)

/** 后到的一方要登记的请求：与握锁方同一个（项目、requestId），内容摘要不同。 */
const lateRegistration = (projectId: string, requestId: string): RegisterWorkflowRunInput => ({
  id: 'late-run',
  projectId,
  requestId,
  requestDigest: 'late-digest',
  kitId: 'demo-kit',
  kitVersion: '0.1.0',
  planHash: 'late-hash',
  revision: 1,
  leaseOwner: 'late',
  kit: { id: 'demo-kit', version: '0.1.0', inputs: {}, steps: [], outputs: {}, acceptance: { required: [], mustPass: [] } },
  items: [{ itemId: 'A', input: {} }],
  confirmed: {
    kitId: 'demo-kit',
    kitVersion: '0.1.0',
    planHash: 'late-hash',
    sections: { template: 't', dependencies: 'd', modelConfig: 'm', inputs: 'i', budget: 'b', goal: 'g' }
  },
  goal: ''
})

describe('AT07（关联层）· 同一（项目、requestId）只产生一个运行', () => {
  it('真实并发：另一个执行者正握着写锁登记同一请求，后到的等它提交，再由唯一约束裁决', async () => {
    const fixture = makeFixture()
    const dbPath = join(fixture.dataDir, 'store.sqlite')
    const now = new Date().toISOString()
    const late = new AdeStore(dbPath)
    let holder: Awaited<ReturnType<typeof startLockHolder>> | undefined
    try {
      holder = await startLockHolder(dbPath, { projectId: fixture.projectId, requestId: 'at07-contended', now }, 150)
      // 连接默认不等锁；正是这一点让两个真实进程竞争时后到者只拿到「database is locked」
      expect(busyTimeoutOf(late)).toBe(0)
      const startedAt = Date.now()
      holder.beginHold()
      const result = registerWorkflowRun(late, lateRegistration(fixture.projectId, 'at07-contended'))
      // 真的等了握锁的那一方提交，而不是撞锁即失败
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100)
      expect(result).toMatchObject({
        ok: false,
        code: 'REQUEST_ALREADY_BOUND',
        existing: expect.objectContaining({ id: 'holder-run', leaseOwner: 'holder' })
      })
      // 等锁时间只作用于登记这一段：连接恢复原值；库里只有握锁方的那一行
      expect(busyTimeoutOf(late)).toBe(0)
      await holder.committed
      expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toHaveLength(1)
    } finally {
      await holder?.worker.terminate()
      late.close()
    }
  }, 10_000)

  it('等锁有上限：握锁的一方一直不提交时，后到的如实报锁冲突，不登记第二份', async () => {
    const fixture = makeFixture()
    const dbPath = join(fixture.dataDir, 'store.sqlite')
    const now = new Date().toISOString()
    const late = new AdeStore(dbPath)
    let holder: Awaited<ReturnType<typeof startLockHolder>> | undefined
    try {
      holder = await startLockHolder(dbPath, { projectId: fixture.projectId, requestId: 'at07-stuck', now }, null)
      expect(busyTimeoutOf(late)).toBe(0)
      const exec = vi.spyOn(late.db, 'exec')
      const startedAt = performance.now()
      try {
        expect(() => registerWorkflowRun(late, lateRegistration(fixture.projectId, 'at07-stuck'))).toThrow(
          /database is locked/
        )
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(450)
        expect(exec).toHaveBeenCalledWith('PRAGMA busy_timeout = 500')
        expect(exec).toHaveBeenCalledWith('PRAGMA busy_timeout = 0')
      } finally {
        exec.mockRestore()
      }
      expect(busyTimeoutOf(late)).toBe(0)
      // No wall-clock race against a timer that commits automatically:
      // registration returned with the holder still uncommitted. If SQLite
      // waited forever, the watchdog rolls back and committed rejects.
      expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toHaveLength(0)
      holder.release()
      await holder.committed
      // 只有握锁方提交的那一行，后到的没有登记进去
      expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId }).map((run) => run.id)).toEqual(['holder-run'])
    } finally {
      await holder?.worker.terminate()
      late.close()
    }
  }, 10_000)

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
    // 租约只登记：持有者是第一个实例、版本 1；第二个实例启动后既没有接管也没有加版本。
    // 这一轮没有续期也没有接管，所以不设到期时间——写一个时间会让活着的运行看起来被遗弃
    expect(runs[0].leaseOwner).toMatch(/^coord_/)
    expect(runs[0].leaseVersion).toBe(1)
    expect(runs[0].leaseExpiresAt).toBeNull()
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

  it('取消停在审批的运行：意图先落库，新实例立刻读得到取消标记与条目投影', async () => {
    const fixture = makeFixture()
    const first = startConfirmedRun(fixture, videoKitAt(), videoItems(), 'cancel-parked-05b', {
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(fixture.coordinator, first.assoc.runId)
    expect(fixture.coordinator.status(first.assoc.runId).batchStatus).toBe('paused')
    expect(fixture.coordinator.cancelRun(first.assoc.runId).cancelled).toBe(true)
    // 另一个实例（只共享数据库）读到取消标记与条目投影
    const second = anotherCoordinator(fixture)
    const projected = second.status(first.assoc.runId)
    expect(projected.cancelled).toBe(true)
    expect(projected.items.every((item) => item.state === 'cancelled')).toBe(true)
    expect(projected.batchStatus).toBe('cancelled')
  })
})

describe('别的实例落的取消意图，推进中的实例读得到', () => {
  /** 只有 A 一个条目的视频运行，用给定的端口推进。 */
  function startHeldRun(
    fixture: RunFixture,
    port: AdeExecutionPort,
    requestId: string
  ): { driver: WorkflowRunCoordinator; runId: string } {
    const items = [videoItems()[0]]
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port,
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const assoc = driver.startRun({
      projectId: fixture.projectId,
      requestId,
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
    return { driver, runId: assoc.runId }
  }

  it('在途调用返回后即停：实例 2 取消，实例 1 不再开始后续步骤或委派', async () => {
    const fixture = makeFixture()
    const held = holdFirstDelegation(fixture, 'video_generation')
    const { driver, runId } = startHeldRun(fixture, held.port, 'foreign-cancel-inflight')
    await held.started
    const invocationsBefore = fixture.registry.invocations

    // 另一个实例取消：它只能落意图，发不了信号。调用还在途，批次是 cancelling，不能报成已取消
    const bystander = anotherCoordinator(fixture)
    const projected = bystander.cancelRun(runId)
    expect(projected.source).toBe('stored')
    expect(projected.cancelled).toBe(true)
    expect(projected.batchStatus).toBe('cancelling')
    expect(bystander.status(runId).batchStatus).toBe('cancelling')

    // 在途调用返回。这里刻意不读实例 1 的状态：验证的是派工与停靠边界上的同步，
    // 不是读状态触发的同步
    await held.release()
    // 放行的那一笔是取消之前就已经在途的调用，由模拟端口给出结果并记一笔账
    const delegationsAfterRelease = fixture.mock.requests.length
    expect(delegationsAfterRelease).toBe(1)
    await waitQuiet(driver, runId)
    const after = driver.status(runId)
    expect(after.cancelled).toBe(true)
    expect(after.batchStatus).toBe('cancelled')
    expect(after.items[0]!.state).toBe('cancelled')
    // 在途那笔调用的回执照常落定，结果不再未知
    expect(after.items[0]!.unresolvedCalls).toEqual([])
    expect(after.items[0]!.receiptRefs?.generate).toBeDefined()
    // 取消之后质检与合成都没有开始，也没有新的委派
    expect(fixture.mock.requests).toHaveLength(delegationsAfterRelease)
    expect(fixture.registry.invocations).toBe(invocationsBefore)
    expect(fixture.videoMocks.composeCalls()).toEqual({})
  })

  it('在途调用就是最后一步：别的实例取消后，调用返回条目也是 cancelled，不登记产物', async () => {
    // 市场调研夹具只有两步纯委派，最后一步的调用返回后图直接结束，没有下一步替它查取消。
    // 少了图停靠后的同步，这一笔会在「运行已取消」的库里留下一个 completed 条目和登记过的产物
    const fixture = makeFixture()
    const held = holdFirstDelegation(fixture, 'fact_checking')
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port: held.port,
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const items = researchItems
    const { confirmed } = planAndConfirm(fixture.registry, researchKitAt(), items, RUN_DEFAULTS)
    const first = driver.startRun({
      projectId: fixture.projectId,
      requestId: 'foreign-cancel-last-step',
      kit: researchKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS
    })
    await held.started
    expect(driver.status(first.runId).batchStatus).toBe('running')
    anotherCoordinator(fixture).cancelRun(first.runId)
    // 这里刻意不读实例 1 的状态：验证的是图停靠后的同步
    await held.release()
    await waitQuiet(driver, first.runId)
    const after = driver.status(first.runId)
    expect(after.cancelled).toBe(true)
    expect(after.batchStatus).toBe('cancelled')
    expect(after.items[0]!.state).toBe('cancelled')
    expect(after.items[0]!.artifactRefs ?? []).toEqual([])
    expect(fixture.store.listWorkflowItems(first.runId).map((item) => item.state)).toEqual(['cancelled'])
  })

  it('读状态即同步：推进中的实例看到取消，批次是 cancelling 而不是 cancelled', async () => {
    const fixture = makeFixture()
    const held = holdFirstDelegation(fixture, 'video_generation')
    const { driver, runId } = startHeldRun(fixture, held.port, 'foreign-cancel-read')
    await held.started
    expect(driver.status(runId).batchStatus).toBe('running')

    const bystander = anotherCoordinator(fixture)
    bystander.cancelRun(runId)
    const synced = driver.status(runId)
    expect(synced.source).toBe('memory')
    expect(synced.cancelled).toBe(true)
    expect(synced.items[0]!.state).toBe('running')
    expect(synced.batchStatus).toBe('cancelling')
    // 库里的意图只有一份：重复取消不改动任何东西
    const intent = fixture.store.getWorkflowRun(runId)!.cancelRequestedAt
    expect(fixture.coordinator.cancelRun(runId).cancelled).toBe(true)
    expect(fixture.store.getWorkflowRun(runId)!.cancelRequestedAt).toBe(intent)

    await held.release()
    await waitQuiet(driver, runId)
    expect(driver.status(runId).batchStatus).toBe('cancelled')
  })

  /** A 停在人工确认、B 的生成委派失败的运行：用给定协调器启动并等到停靠。 */
  async function parkedWithFailedItem(
    driver: WorkflowRunCoordinator,
    fixture: RunFixture,
    requestId: string
  ): Promise<string> {
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const first = driver.startRun({
      projectId: fixture.projectId,
      requestId,
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(driver, first.runId)
    return first.runId
  }

  /** B 的生成委派第一次就失败的端口；其余委派照常。 */
  function failItemBOnce(fixture: RunFixture): AdeExecutionPort {
    let failed = false
    return {
      executeAgent(request) {
        if (request.itemId === 'B' && !failed) {
          failed = true
          throw new Error('B 的生成失败（模拟）')
        }
        return fixture.mock.port.executeAgent(request)
      }
    }
  }

  it('停在审批的运行被别的实例取消：投影立刻说实话，推进实例读状态即同步', async () => {
    const fixture = makeFixture()
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port: failItemBOnce(fixture),
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const runId = await parkedWithFailedItem(driver, fixture, 'foreign-cancel-parked')
    expect(driver.status(runId).batchStatus).toBe('paused')
    expect(driver.itemState(runId, 'A').pendingReview).toBeDefined()

    const bystander = anotherCoordinator(fixture)
    const projected = bystander.cancelRun(runId)
    // 取消方直接把「停在审批的条目直接结束」落到投影上，不用等推进实例醒来
    expect(projected.cancelled).toBe(true)
    expect(projected.batchStatus).toBe('cancelled')
    expect(projected.items.map((item) => [item.itemId, item.state])).toEqual([
      ['A', 'cancelled'],
      ['B', 'failed']
    ])
    expect(fixture.store.listWorkflowItems(runId).map((item) => item.state)).toEqual(['cancelled', 'failed'])

    // 推进实例读状态即同步：内存里的停靠点被撤掉，待审内容不再展示；已失败的 B 保持原样
    const synced = driver.status(runId)
    expect(synced.cancelled).toBe(true)
    expect(synced.batchStatus).toBe('cancelled')
    expect(synced.items.map((item) => [item.itemId, item.state, item.pendingReview])).toEqual([
      ['A', 'cancelled', undefined],
      ['B', 'failed', undefined]
    ])
  })

  it('决定与重试之前也同步：别的实例取消后，原实例不接受决定、不重派失败的条目', async () => {
    const fixture = makeFixture()
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port: failItemBOnce(fixture),
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const runId = await parkedWithFailedItem(driver, fixture, 'foreign-cancel-advance')
    const parked = driver.itemState(runId, 'A')
    expect(parked.state).toBe('waiting_review')
    expect(driver.itemState(runId, 'B').state).toBe('failed')
    const delegations = fixture.mock.requests.length

    anotherCoordinator(fixture).cancelRun(runId)
    // 这里刻意不先读状态：决定与重试这两个入口自己读库同步
    expect(driver.submitDecision(runId, 'A', videoApprove(parked.outputs?.verdicts as video.QcReport))).toMatchObject({
      status: 'rejected',
      applied: false,
      reason: 'run_cancelled'
    })
    // 没有同步的话，这一步会重派 B 的生成委派——取消之后的一笔付费调用
    expect(() => driver.retryItem(runId, 'B')).toThrow(/已取消/)
    await waitQuiet(driver, runId)
    expect(fixture.mock.requests).toHaveLength(delegations)
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    expect(driver.status(runId).items.map((item) => item.state)).toEqual(['cancelled', 'failed'])
  })
})

describe('状态投影 · 批次状态按规格词表现算（05 规格 §7.1）', () => {
  it('running / paused：还在推进、停在审批的批次都不是 partial，另一个实例读到的一致', async () => {
    const fixture = makeFixture()
    const held = holdFirstDelegation(fixture, 'video_generation')
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port: held.port,
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const first = driver.startRun({
      projectId: fixture.projectId,
      requestId: 'projection-running',
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
    await held.started
    expect(driver.status(first.runId).batchStatus).toBe('running')
    expect(anotherCoordinator(fixture).status(first.runId).batchStatus).toBe('running')

    await held.release()
    await waitQuiet(driver, first.runId)
    // 两个条目都停在审批等人决定：批次是 paused，也不是 partial
    expect(driver.status(first.runId).items.map((item) => item.state)).toEqual(['waiting_review', 'waiting_review'])
    expect(driver.status(first.runId).batchStatus).toBe('paused')
    expect(anotherCoordinator(fixture).status(first.runId).batchStatus).toBe('paused')
  })

  it('口径边界：可运行项耗尽才算 needs_review；部分成功才是 partial；有在途的取消是 cancelling', () => {
    // A 还停在审批，可以靠一个决定继续推进：可运行项没有耗尽，不算 needs_review
    expect(workflowBatchStatus(false, ['waiting_review', 'needs_review'])).toBe('paused')
    expect(workflowBatchStatus(false, ['needs_review', 'completed'])).toBe('needs_review')
    expect(workflowBatchStatus(false, ['needs_review', 'needs_review'])).toBe('needs_review')
    expect(workflowBatchStatus(false, ['completed', 'failed'])).toBe('partial')
    // 已记录取消意图但调用还在途：cancelling；没有在途了才是 cancelled（保留成功项）
    expect(workflowBatchStatus(true, ['running', 'completed'])).toBe('cancelling')
    expect(workflowBatchStatus(true, ['cancelled', 'completed'])).toBe('cancelled')
  })

  it('投影不把未知记成零：账本不可见时未决调用与推进次数是 null，覆盖对照的是冻结清单', async () => {
    const fixture = makeFixture({ novelFault: danglingAlpha })
    const first = startNovel(fixture.coordinator, fixture, 'projection-unknown', novelItems)
    await waitQuiet(fixture.coordinator, first.runId)
    const live = fixture.coordinator.status(first.runId)
    expect(live.source).toBe('memory')
    expect(live.items.every((item) => Array.isArray(item.unresolvedCalls))).toBe(true)
    expect(live.items.every((item) => typeof item.drives === 'number' && item.drives > 0)).toBe(true)

    const second = anotherCoordinator(fixture)
    const projected = second.status(first.runId)
    expect(projected.source).toBe('stored')
    // 投影里只有条目状态可信：读不到账本与图线程的字段是 null / 缺省，不是空数组与 0
    expect(projected.items[0]).toEqual({
      itemId: 'book-alpha',
      threadId: `${first.runId}:book-alpha`,
      state: 'needs_review',
      unresolvedCalls: null,
      drives: null
    })
    expect(projected.items.map((item) => [item.unresolvedCalls, item.drives])).toEqual([
      [null, null],
      [null, null]
    ])
    expect(projected.coverage).toEqual(live.coverage)
    // 条目行丢了一行：声明的条目数取运行行里的冻结清单，丢行看得出来（WK04）
    fixture.store.db
      .prepare("DELETE FROM workflow_items WHERE run_id = ? AND item_id = 'book-beta'")
      .run(first.runId)
    expect(second.status(first.runId).coverage).toMatchObject({ declared: 2, tracked: 1 })
  })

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

describe('requestId 是项目内请求幂等的业务键', () => {
  it('空串、纯空白、超长或不是字符串的 requestId 在任何登记之前被拒绝，不留运行、不发委派', async () => {
    const fixture = makeFixture()
    const startWith = (requestId: unknown): ReturnType<WorkflowRunCoordinator['startRun']> => {
      const items = researchItems
      const { confirmed } = planAndConfirm(fixture.registry, researchKitAt(), items, RUN_DEFAULTS)
      return fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: requestId as string,
        kit: researchKitAt(),
        confirmed,
        items,
        ...RUN_DEFAULTS
      })
    }
    const invalid: Array<[unknown, InvalidRequestIdError['reason']]> = [
      ['', 'empty'],
      ['   ', 'empty'],
      ['x'.repeat(201), 'too_long'],
      // 宿主入口可能传来非字符串：同样按空键拒绝，而不是落一个「undefined」运行
      [undefined, 'empty'],
      [42, 'empty']
    ]
    for (const [requestId, reason] of invalid) {
      let caught: unknown = null
      try {
        startWith(requestId)
      } catch (error) {
        caught = error
      }
      expect(caught, `requestId=${String(requestId)}`).toBeInstanceOf(InvalidRequestIdError)
      expect(caught).toMatchObject({ code: 'INVALID_REQUEST_ID', reason })
    }
    // 被拒的启动没有留下任何运行行与条目行，也没有发出任何委派
    expect(fixture.store.listWorkflowRuns({ projectId: fixture.projectId })).toHaveLength(0)
    expect(fixture.mock.requests).toHaveLength(0)
    // 上限以内的标识照常启动
    const ok = startWith('x'.repeat(200))
    expect(ok.status).toBe('started')
    await waitQuiet(fixture.coordinator, ok.runId)
  })
})

describe('条目投影写不进去时，后台线程不漏出没人接的拒绝', () => {
  it('失败照常落在内存里，投影失败的详情并进条目错误，别的条目不受影响', async () => {
    const fixture = makeFixture()
    let failedOnce = false
    const port: AdeExecutionPort = {
      executeAgent(request) {
        if (request.itemId === 'B' && !failedOnce) {
          failedOnce = true
          throw new Error('B 的生成失败（模拟）')
        }
        return fixture.mock.port.executeAgent(request)
      }
    }
    const driver = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port,
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const first = driver.startRun({
      projectId: fixture.projectId,
      requestId: 'projection-write-fails',
      kit: videoKitAt(),
      confirmed,
      items,
      ...RUN_DEFAULTS,
      candidateDigest: videoCandidateDigest
    })
    // B 的委派已经失败、失败处理还没开始：在这一步之前把 B 的条目行弄丢，
    // 「失败也要写投影」那一步就写不进去。这个用例若漏出拒绝，vitest 会以未处理的拒绝判失败
    fixture.store.db.prepare("DELETE FROM workflow_items WHERE run_id = ? AND item_id = 'B'").run(first.runId)
    await waitQuiet(driver, first.runId)
    const failed = driver.itemState(first.runId, 'B')
    expect(failed.state).toBe('failed')
    expect(failed.error).toContain('B 的生成失败（模拟）')
    expect(failed.error).toContain('写回数据库失败')
    // A 没受影响，照常停在审批
    expect(driver.itemState(first.runId, 'A').state).toBe('waiting_review')
    expect(driver.status(first.runId).coverage).toMatchObject({ declared: 2, tracked: 2 })
  })
})
