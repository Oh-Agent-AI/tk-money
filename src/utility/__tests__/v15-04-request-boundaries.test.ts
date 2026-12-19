/**
 * V1.5-04 · WK04 + WK05（审核补充的请求边界，Workflow Kit V0.1 §5.4「缺项单列，禁止无声丢弃」）。
 * WK04：条目清单里的空 itemId、重复 itemId 在试算与启动两个入口被明确拒绝，
 *       运行状态报告批次覆盖：冻结清单里的每个条目都有归属，数量对得上。
 * WK05：相同（项目、requestId）的相同请求返回原运行；内容不同的请求复用同一 requestId
 *       必须报 REQUEST_CONFLICT，不能把旧运行当成新请求的结果交回去。
 */
import { describe, expect, it } from 'vitest'
import { RequestConflictError } from '../workflow/run'
import { digestOf } from '../workflow/canonical'
import { compileKit } from '../workflow/compile'
import {
  DuplicateItemIdError,
  EmptyItemIdError,
  EmptyRunItemsError,
  InvalidRunItemsError,
  confirmPlan,
  planRun,
  type ConfirmedPlan,
  type RunItemSpec
} from '../workflow/confirmation'
import {
  RUN_DEFAULTS,
  createRunFixture,
  novelItems,
  novelKitAt,
  planAndConfirm,
  researchItems,
  researchKitAt,
  startConfirmedRun,
  videoItems,
  videoKitAt
} from './helpers/workflow-run-fixture'

const waitQuiet = async (fixture: ReturnType<typeof createRunFixture>, runId: string): Promise<void> => {
  await fixture.coordinator.waitUntilQuiescent(runId)
}

const [alpha, beta] = novelItems
const duplicates: RunItemSpec[] = [alpha, { ...beta, itemId: alpha.itemId }]

/**
 * 给一份过不了清单校验的条目造「逐段相符」的确认快照：相当于宿主先对这份清单试算并确认过
 * （修复前的试算不拦截这样的清单）。有了它，启动被拒只能归因于清单校验，而不是 planHash 失配。
 */
const confirmedFor = (
  fixture: ReturnType<typeof createRunFixture>,
  valid: readonly RunItemSpec[],
  actual: readonly RunItemSpec[]
): ConfirmedPlan => {
  const { trial } = planAndConfirm(fixture.registry, novelKitAt(), valid, RUN_DEFAULTS)
  const sections = { ...trial.sections, inputs: digestOf(actual.map((item) => ({ itemId: item.itemId, input: item.input }))) }
  return confirmPlan({ ...trial, sections, planHash: digestOf(sections) })
}

/** 试算并原样返回抛出的错误；没抛就返回 undefined。 */
const trialError = (fixture: ReturnType<typeof createRunFixture>, items: readonly RunItemSpec[]): unknown => {
  const outcome = compileKit(novelKitAt(), fixture.registry)
  if (!outcome.ok) throw new Error('夹具 Kit 应当通过校验')
  try {
    planRun({ plan: outcome.plan, items, ...RUN_DEFAULTS })
    return undefined
  } catch (error) {
    return error
  }
}

/** 启动并原样返回抛出的错误；没抛就返回 undefined（调用方据此断言「确实被拒绝」）。 */
const startError = (
  fixture: ReturnType<typeof createRunFixture>,
  requestId: string,
  confirmed: ConfirmedPlan,
  items: readonly RunItemSpec[]
): unknown => {
  try {
    fixture.coordinator.startRun({ projectId: fixture.projectId, requestId, kit: novelKitAt(), confirmed, items, ...RUN_DEFAULTS })
    return undefined
  } catch (error) {
    return error
  }
}

describe('WK04 · 空与重复的条目标识被明确拒绝，批次数量对得上', () => {
  it('空清单在试算与启动两个入口都被拒绝：不占 requestId，不登记运行', async () => {
    const fixture = createRunFixture()
    const empty = trialError(fixture, [])
    expect(empty).toBeInstanceOf(EmptyRunItemsError)
    expect((empty as InvalidRunItemsError).code).toBe('EMPTY_ITEM_LIST')
    // 不是数组（例如 IPC 传丢了）同样拒绝，而不是在后面某处抛出类型错误
    expect(trialError(fixture, undefined as never)).toBeInstanceOf(EmptyRunItemsError)

    // 启动入口：确认快照与空清单逐段相符（展开量为 0），planHash 核对本来能通过，清单仍然不能启动
    const requestId = 'wk04-empty'
    expect(startError(fixture, requestId, confirmedFor(fixture, [alpha, beta], []), [])).toBeInstanceOf(EmptyRunItemsError)
    expect(fixture.mock.requests).toHaveLength(0)
    expect(fixture.receiptStore.listIntents()).toHaveLength(0)
    // requestId 没有被一次空启动占掉：同一个 requestId 带上真实清单可以正常启动
    const { assoc } = startConfirmedRun(fixture, novelKitAt(), [alpha, beta], requestId)
    expect(assoc.status).toBe('started')
    await waitQuiet(fixture, assoc.runId)
    expect(fixture.coordinator.status(assoc.runId).coverage.declared).toBe(2)
  })

  it('试算入口：重复 itemId 抛出 DuplicateItemIdError，并列出重复的键与位置', () => {
    const fixture = createRunFixture()
    const outcome = compileKit(novelKitAt(), fixture.registry)
    if (!outcome.ok) throw new Error('夹具 Kit 应当通过校验')
    let thrown: unknown
    try {
      planRun({ plan: outcome.plan, items: duplicates, ...RUN_DEFAULTS })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(DuplicateItemIdError)
    const duplicate = thrown as DuplicateItemIdError
    expect(duplicate.code).toBe('DUPLICATE_ITEM_ID')
    expect(duplicate.duplicates).toEqual([{ itemId: alpha.itemId, indexes: [0, 1] }])
    expect(duplicate.message).toContain('book-alpha')
    // 试算零副作用：没有任何委派被发出
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('启动入口：重复 itemId 被拒绝，不登记运行，不发出任何委派', async () => {
    const fixture = createRunFixture()
    const requestId = 'wk04-duplicate'
    // 确认快照与重复清单逐段相符：planHash 核对本来能通过，清单仍然不能启动
    const confirmed = confirmedFor(fixture, [alpha, beta], duplicates)
    expect(startError(fixture, requestId, confirmed, duplicates)).toBeInstanceOf(DuplicateItemIdError)
    // 启动前就被拒绝：一条委派、一笔意图都没有，也没有留下运行
    expect(fixture.mock.requests).toHaveLength(0)
    expect(fixture.receiptStore.listIntents()).toHaveLength(0)
    // 修复前的表现是「状态里 2 个条目共用 1 份状态、book-beta 整本丢失」；现在用合法清单可以正常启动
    const { assoc } = startConfirmedRun(fixture, novelKitAt(), [alpha, beta], requestId)
    await waitQuiet(fixture, assoc.runId)
    const status = fixture.coordinator.status(assoc.runId)
    expect(status.items.map((item) => item.itemId)).toEqual([alpha.itemId, beta.itemId])
    expect(status.items.every((item) => item.state === 'completed')).toBe(true)
    expect(new Set(status.items.map((item) => item.threadId)).size).toBe(2)
  })

  it('清单校验先于去重：已存在的 requestId 下提交重复清单，按无效清单拒绝而不是返回原运行', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, novelKitAt(), [alpha, beta], 'wk04-then-duplicate')
    await waitQuiet(fixture, assoc.runId)
    const confirmed = confirmedFor(fixture, [alpha, beta], duplicates)
    expect(startError(fixture, 'wk04-then-duplicate', confirmed, duplicates)).toBeInstanceOf(DuplicateItemIdError)
    expect(fixture.coordinator.status(assoc.runId).coverage.declared).toBe(2)
  })

  it('空 itemId（空串、纯空白、非字符串）在试算与启动两个入口都被拒绝', () => {
    const fixture = createRunFixture()
    for (const blank of ['', '   ', undefined, 42]) {
      const items = [alpha, { ...beta, itemId: blank as never }]
      // 试算入口
      expect(trialError(fixture, items), JSON.stringify(blank)).toBeInstanceOf(EmptyItemIdError)
      const blankIssue = trialError(fixture, items) as EmptyItemIdError
      expect(blankIssue.code, JSON.stringify(blank)).toBe('EMPTY_ITEM_ID')
      expect(blankIssue.indexes, JSON.stringify(blank)).toEqual([1])
      // 启动入口：确认快照与这份清单逐段相符，仍然被拒绝
      const itemsForStart = [alpha, { ...beta, itemId: blank as never }]
      expect(startError(fixture, 'wk04-blank', confirmedFor(fixture, [alpha, beta], itemsForStart), itemsForStart), JSON.stringify(blank)).toBeInstanceOf(
        EmptyItemIdError
      )
    }
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('两份条目只有首尾空白不同也算同一个键：试算与启动都拒绝', () => {
    const fixture = createRunFixture()
    const nearDuplicates: RunItemSpec[] = [alpha, { ...beta, itemId: ` ${alpha.itemId}` }]
    expect(trialError(fixture, nearDuplicates)).toBeInstanceOf(DuplicateItemIdError)
    expect(startError(fixture, 'wk04-whitespace', confirmedFor(fixture, [alpha, beta], nearDuplicates), nearDuplicates)).toBeInstanceOf(
      DuplicateItemIdError
    )
  })

  it('运行状态报告批次覆盖：冻结清单的每个条目都有归属，各状态数量之和等于清单数量', async () => {
    const fixture = createRunFixture({
      novelFault: { danglingBranch: { bookId: alpha.itemId, chapterNumber: 2, branchId: 'b3', to: `${alpha.itemId}:ending-x` } }
    })
    const { assoc } = startConfirmedRun(fixture, novelKitAt(), [alpha, beta], 'wk04-coverage')
    // 刚登记：两个条目都在运行，覆盖数量已经对得上
    expect(fixture.coordinator.status(assoc.runId).coverage.byState.running).toBe(2)
    await waitQuiet(fixture, assoc.runId)
    const status = fixture.coordinator.status(assoc.runId)
    // 一本待处理、一本完成：两个条目都在，状态各自单列
    expect(status.coverage).toEqual({
      declared: 2,
      tracked: 2,
      byState: { running: 0, waiting_review: 0, needs_review: 1, completed: 1, failed: 0, cancelled: 0 }
    })
    expect(status.items).toHaveLength(assoc.items.length)
    expect(Object.values(status.coverage.byState).reduce((sum, count) => sum + count, 0)).toBe(status.coverage.declared)

    // 取消与失败同样计入覆盖：十镜素材运行里取消后，两个条目都被登记为已取消
    const videoFixture = createRunFixture()
    const videoRun = startConfirmedRun(videoFixture, videoKitAt(), videoItems(), 'wk04-coverage-video')
    await waitQuiet(videoFixture, videoRun.assoc.runId)
    videoFixture.coordinator.cancelRun(videoRun.assoc.runId)
    expect(videoFixture.coordinator.status(videoRun.assoc.runId).coverage).toEqual({
      declared: 2,
      tracked: 2,
      byState: { running: 0, waiting_review: 0, needs_review: 0, completed: 0, failed: 0, cancelled: 2 }
    })
  })
})

describe('WK05 · requestId 绑定请求内容', () => {
  /** 每次都按这份内容重新试算并确认：planHash 一定与本次请求一致，拒绝只能来自 requestId 冲突。 */
  const startNovel = (
    fixture: ReturnType<typeof createRunFixture>,
    requestId: string,
    items: readonly RunItemSpec[],
    extras: { modelConfig?: unknown; goal?: string; budget?: unknown } = {}
  ) => {
    const modelConfig = extras.modelConfig ?? RUN_DEFAULTS.modelConfig
    const budget = extras.budget ?? RUN_DEFAULTS.budget
    const goal = extras.goal ?? RUN_DEFAULTS.goal
    const { confirmed } = planAndConfirm(fixture.registry, novelKitAt(), items, { modelConfig, budget, goal })
    return fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId,
      kit: novelKitAt(),
      confirmed,
      items,
      modelConfig,
      budget,
      goal
    })
  }

  it('内容相同的重复请求返回原运行（对象可以不同），不启动第二份图', async () => {
    const fixture = createRunFixture()
    const first = startNovel(fixture, 'wk05-same', [alpha])
    const second = startNovel(fixture, 'wk05-same', [{ ...alpha, input: { ...alpha.input } }])
    expect(second.status).toBe('deduplicated')
    expect(second.runId).toBe(first.runId)
    await waitQuiet(fixture, first.runId)
    expect(fixture.coordinator.itemState(first.runId, alpha.itemId).drives).toBe(1)
  })

  it('同一 requestId 换一份条目清单：报 REQUEST_CONFLICT，原运行不受影响', async () => {
    const fixture = createRunFixture()
    const first = startNovel(fixture, 'wk05-items', [beta])
    await waitQuiet(fixture, first.runId)
    const requestsBefore = fixture.mock.requests.length
    try {
      startNovel(fixture, 'wk05-items', [alpha])
      throw new Error('不同内容复用同一 requestId 不应当成功')
    } catch (error) {
      expect(error).toBeInstanceOf(RequestConflictError)
      const conflict = error as RequestConflictError
      expect(conflict.code).toBe('REQUEST_CONFLICT')
      expect(conflict.runId).toBe(first.runId)
      expect(conflict.actual).not.toBe(conflict.expected)
    }
    // 原运行还是原来那份内容：条目没被换掉，也没有多发出任何委派
    expect(fixture.coordinator.status(first.runId).items.map((item) => item.itemId)).toEqual([beta.itemId])
    expect(fixture.mock.requests).toHaveLength(requestsBefore)
    // 原内容再来一次仍然幂等
    expect(startNovel(fixture, 'wk05-items', [beta]).status).toBe('deduplicated')
  })

  it('条目顺序、模型配置、预算、目标任一不同都算不同的请求', async () => {
    const fixture = createRunFixture()
    const first = startNovel(fixture, 'wk05-config', [alpha, beta])
    await waitQuiet(fixture, first.runId)
    const requestsBefore = fixture.mock.requests.length
    for (const [label, items, extras] of [
      ['条目顺序', [beta, alpha], {}],
      ['模型配置', [alpha, beta], { modelConfig: { model: 'mock-generation-v2' } }],
      ['预算', [alpha, beta], { budget: { limit: 2000 } }],
      ['目标', [alpha, beta], { goal: '换一个目标' }]
    ] as const) {
      expect(() => startNovel(fixture, 'wk05-config', items as readonly RunItemSpec[], extras), label).toThrow(RequestConflictError)
    }
    expect(fixture.mock.requests).toHaveLength(requestsBefore)
    expect(fixture.coordinator.status(first.runId).items.map((item) => item.itemId)).toEqual([alpha.itemId, beta.itemId])
  })

  it('换一份 Kit 复用同一 requestId 也是冲突', async () => {
    const fixture = createRunFixture()
    const first = startNovel(fixture, 'wk05-kit', [alpha])
    await waitQuiet(fixture, first.runId)
    const { confirmed } = planAndConfirm(fixture.registry, researchKitAt(), researchItems)
    expect(() =>
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'wk05-kit',
        kit: researchKitAt(),
        confirmed,
        items: researchItems,
        ...RUN_DEFAULTS
      })
    ).toThrow(RequestConflictError)
  })

  it('父运行关联不同也是不同的请求：用父运行自己的 requestId 派生修订被拒绝', async () => {
    const fixture = createRunFixture()
    const first = startNovel(fixture, 'wk05-parent', [alpha])
    await waitQuiet(fixture, first.runId)
    expect(() => fixture.coordinator.deriveRun(first.runId, 'wk05-parent')).toThrow(RequestConflictError)
    // 换一个新的 requestId 派生修订照常可以
    const derived = fixture.coordinator.deriveRun(first.runId, 'wk05-parent-rev2')
    expect(derived.revision).toBe(2)
    await waitQuiet(fixture, derived.runId)
  })

  it('别的项目各有各的 requestId 空间', async () => {
    const here = createRunFixture({ projectId: 'p-one' })
    const there = createRunFixture({ projectId: 'p-two' })
    const first = startNovel(here, 'wk05-project', [beta])
    const other = startNovel(there, 'wk05-project', [alpha])
    expect(other.status).toBe('started')
    expect(other.runId).not.toBe(first.runId)
    await waitQuiet(here, first.runId)
    await waitQuiet(there, other.runId)
  })
})
