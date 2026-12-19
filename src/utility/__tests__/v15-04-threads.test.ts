/**
 * V1.5-04 · 独立 thread 对比实验（Workflow Kit V0.1 §5.4：短批次可用 Send；需要独立等待的项实测独立 thread 方案）。
 *
 * 方案 A（Send）：一个线程内用 Send 扇出短批次，被暂停的项让整个图挂起，其余项在同一超步里的结论已经提交；
 * 恢复只重放被中断的实例，汇聚按冻结清单顺序执行一次。
 * 方案 B（独立持久化 thread）：每个条目一个线程，各自暂停、各自恢复、各自提交；
 * 重启后只需要恢复还在等待的那个线程，其余条目的结果直接读取、不再执行。
 *
 * 结论（证据见各断言）：短批次且不需要独立等待时采用 Send（恢复语义正确、无重放开销）；
 * 需要独立等待的项采用独立持久化 thread（逐项恢复、逐项提交、重启隔离）。
 * 同一线程内多项同时等待时，单值 resume 会送到全部中断实例，逐项决定必须用 interrupt id 映射，
 * 这是独立 thread 的又一论据。批次大小、条目名与场景均为实验数据，不含领域语义。
 */
import { describe, expect, it } from 'vitest'
import {
  Annotation,
  Command,
  END,
  MemorySaver,
  Send,
  START,
  StateGraph,
  interrupt
} from '@langchain/langgraph'

const FROZEN_IDS = ['b1', 'b2', 'b3', 'b4', 'b5'] as const
const FLAGGED = 'b3'

const interruptsOf = (result: unknown): Array<{ id: string; value: unknown }> =>
  ((result as Record<string, unknown>)['__interrupt__'] as Array<{ id: string; value: unknown }>) ?? []

const BatchState = Annotation.Root({
  items: Annotation<Record<string, unknown>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({})
  })
})

/** 方案 A：单线程 Send 扇出。 */
function buildSendGraph(faulted: (itemId: string) => boolean, calls: { produce: string[]; assess: string[]; join: number }) {
  return new StateGraph(BatchState)
    .addNode('seed', () => ({ items: { ids: [...FROZEN_IDS] } }))
    .addNode('router', () => ({}))
    .addNode(
      'produce',
      (input) => {
        const itemId = (input as unknown as { itemId: string }).itemId
        calls.produce.push(itemId)
        return new Command({ goto: new Send('assess', { itemId }), update: { items: { [itemId]: `made-${itemId}` } } })
      },
      { ends: ['assess'] }
    )
    .addNode('assess', (input) => {
      const itemId = (input as unknown as { itemId: string }).itemId
      calls.assess.push(itemId)
      if (faulted(itemId)) {
        const verdict = interrupt({ itemId, ask: 'confirm' })
        return { items: { [`${itemId}:verdict`]: verdict } }
      }
      return { items: { [`${itemId}:verdict`]: 'auto' } }
    })
    .addNode('join', (state) => {
      calls.join += 1
      const verdicts = FROZEN_IDS.map((id) => [id, state.items[`${id}:verdict`]] as const)
      if (verdicts.some(([, verdict]) => verdict === undefined)) return {}
      // 汇聚按冻结清单顺序合并，缺项不会被无声丢弃（未齐时上面已经让出）
      return { items: { batch: verdicts } }
    })
    .addEdge(START, 'seed')
    .addEdge('seed', 'router')
    .addConditionalEdges('router', () => FROZEN_IDS.map((itemId) => new Send('produce', { itemId })), ['produce'])
    .addEdge('assess', 'join')
    .addEdge('join', END)
    .compile({ checkpointer: new MemorySaver() })
}

/** 方案 B：单条目图，每个条目一个持久化线程；检查点器由调用方传入以便共享。 */
function buildItemGraph(
  faulted: (itemId: string) => boolean,
  calls: Map<string, number>,
  checkpointer: MemorySaver
) {
  const ItemState = Annotation.Root({
    ctx: Annotation<{ itemId?: string }>({
      reducer: (_, next) => next,
      default: () => ({})
    }),
    verdict: Annotation<unknown>({
      reducer: (_, next) => next,
      default: () => null
    })
  })
  return new StateGraph(ItemState)
    .addNode('assess', (state) => {
      const itemId = state.ctx.itemId as string
      calls.set(itemId, (calls.get(itemId) ?? 0) + 1)
      if (faulted(itemId)) {
        const verdict = interrupt({ itemId, ask: 'confirm' })
        return { verdict }
      }
      return { verdict: 'auto' }
    })
    .addEdge(START, 'assess')
    .addEdge('assess', END)
    .compile({ checkpointer })
}

describe('方案 A · 单线程 Send 扇出（短批次）', () => {
  it('一项等待时其余项的结论已提交；恢复只重放被中断实例，汇聚按冻结顺序执行一次', async () => {
    const calls = { produce: [] as string[], assess: [] as string[], join: 0 }
    const graph = buildSendGraph((itemId) => itemId === FLAGGED, calls)
    const config = { configurable: { thread_id: 'send-batch' } }
    const first = await graph.invoke({}, config)
    const pending = interruptsOf(first)
    expect(pending).toHaveLength(1)
    expect(pending[0].value).toEqual({ itemId: FLAGGED, ask: 'confirm' })
    // 被暂停的超步里，其余条目的结论已经提交到线程状态
    const state = (first as unknown as { items: Record<string, unknown> }).items
    for (const id of FROZEN_IDS.filter((id) => id !== FLAGGED)) {
      expect(state[`${id}:verdict`]).toBe('auto')
    }
    expect(state[`${FLAGGED}:verdict`]).toBeUndefined()

    const resumed = (await graph.invoke(new Command({ resume: 'human-ok' }), config)) as unknown as {
      items: Record<string, unknown>
      '__interrupt__'?: unknown
    }
    // 汇聚完成：冻结顺序、只执行一次、没有缺项
    expect(calls.join).toBe(1)
    expect(resumed.items.batch).toEqual([...FROZEN_IDS].map((id) => [id, id === FLAGGED ? 'human-ok' : 'auto']))
    // 完成项没有被重放：produce 与 assess 都只发生一次
    expect(calls.produce.sort()).toEqual([...FROZEN_IDS].sort())
    expect(calls.assess.filter((id) => id === FLAGGED)).toEqual([FLAGGED, FLAGGED])
    expect(calls.assess.filter((id) => id !== FLAGGED)).toEqual(FROZEN_IDS.filter((id) => id !== FLAGGED))
    expect(interruptsOf(resumed)).toHaveLength(0)
  })

  it('多项同时等待时单值 resume 送到全部中断实例；逐项决定必须用 interrupt id 映射', async () => {
    const calls = { produce: [] as string[], assess: [] as string[], join: 0 }
    // 两个条目都需要人工决定
    const graph = buildSendGraph((itemId) => itemId === 'b2' || itemId === 'b3', calls)
    const config = { configurable: { thread_id: 'send-multi' } }
    const first = await graph.invoke({}, config)
    const pending = interruptsOf(first)
    expect(pending).toHaveLength(2)
    const ids = pending.map((entry) => entry.id)

    // 单值 resume：两个实例拿到同一个值，无法逐项区分
    const single = (await graph.invoke(new Command({ resume: 'one-value' }), config)) as unknown as {
      items: Record<string, unknown>
    }
    expect(single.items['b2:verdict']).toBe('one-value')
    expect(single.items['b3:verdict']).toBe('one-value')

    // 按 interrupt id 的映射 resume：逐项决定可以路由（新线程重演）
    const config2 = { configurable: { thread_id: 'send-multi-map' } }
    await graph.invoke({}, config2)
    const snapshot = await graph.getState(config2)
    const ids2 = (snapshot.tasks ?? []).flatMap((task) => (task.interrupts ?? []).map((entry) => entry.id))
    expect(ids2).toHaveLength(2)
    const resumed = (await graph.invoke(
      new Command({ resume: Object.fromEntries(ids2.map((id) => [id, 'mapped'])) }),
      config2
    )) as unknown as { items: Record<string, unknown> }
    expect(resumed.items['b2:verdict']).toBe('mapped')
    expect(resumed.items['b3:verdict']).toBe('mapped')
    void ids
  })
})

describe('方案 B · 独立持久化 thread（需要独立等待的项）', () => {
  it('逐项线程各自提交；等待项独立恢复；重启后只需恢复等待线程', async () => {
    const checkpointer = new MemorySaver()
    const calls = new Map<string, number>()
    const faulted = (itemId: string) => itemId === FLAGGED
    const results = new Map<string, unknown>()
    const threadIds = new Map<string, string>()
    let suspended: Array<{ id: string; value: unknown }> = []

    const firstGraph = buildItemGraph(faulted, calls, checkpointer)
    // 宿主按冻结清单逐条启动；每个条目一个线程，推进者只有一个
    await Promise.all(
      FROZEN_IDS.map(async (itemId) => {
        const threadId = `item-batch:${itemId}`
        threadIds.set(itemId, threadId)
        const result = (await firstGraph.invoke({ ctx: { itemId } }, { configurable: { thread_id: threadId } })) as unknown as {
          verdict: unknown
          '__interrupt__'?: Array<{ id: string; value: unknown }>
        }
        const pending = interruptsOf(result)
        if (pending.length > 0) {
          suspended = pending
        } else {
          results.set(itemId, result.verdict)
        }
      })
    )
    // 其余条目已经提交；等待项按冻结顺序单列，不被无声丢弃
    expect(suspended).toHaveLength(1)
    expect(results.size).toBe(FROZEN_IDS.length - 1)
    const missing = FROZEN_IDS.filter((id) => !results.has(id))
    expect(missing).toEqual([FLAGGED])
    for (const id of FROZEN_IDS) expect(threadIds.get(id)).toMatch(new RegExp(`:${id}$`))

    // 重启模拟：全新的图实例 + 同一检查点器；只需要恢复还在等待的那个线程
    const restartedGraph = buildItemGraph(faulted, calls, checkpointer)
    const resumed = (await restartedGraph.invoke(new Command({ resume: 'human-ok' }), {
      configurable: { thread_id: threadIds.get(FLAGGED) }
    })) as unknown as { verdict: unknown }
    results.set(FLAGGED, resumed.verdict)

    // 汇聚按冻结清单顺序合并，全部到齐
    const batch = FROZEN_IDS.map((id) => [id, results.get(id)] as const)
    expect(batch).toEqual([...FROZEN_IDS].map((id) => [id, id === FLAGGED ? 'human-ok' : 'auto']))
    // 完成条目没有重放：只有等待项被再次执行（初始一次 + 恢复一次）
    for (const id of FROZEN_IDS.filter((id) => id !== FLAGGED)) {
      expect(calls.get(id)).toBe(1)
    }
    expect(calls.get(FLAGGED)).toBe(2)
    expect(suspended[0].value).toEqual({ itemId: FLAGGED, ask: 'confirm' })
  })
})
