import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import evalFixture from './fixtures/context-search-eval.json'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { searchContext, type ContextSearchItem } from '../search/context-query'

// 评测集（规格 V0.3 §6.3）：手写的电商经营场景中文句子，不含真实业务数据。
// N1：全量跑一遍，两字词召回不低于门槛；分词器或排序改动后必跑。
// 门槛 0.9 是规格的推算起点，评测结论（本包选定二元词组）见 docs/TK_MONEY_V1.5_CONTEXT_SEARCH_EVIDENCE.md。

const TWO_CHAR_RECALL_THRESHOLD = 0.9
const OVERALL_RECALL_THRESHOLD = 0.9

interface EvalQuery {
  id: string
  query: string
  expect: string[]
  miss: string[]
  tags: string[]
}

interface EvalFixture {
  records: Array<{ id: string; kind: string; text: string }>
  queries: EvalQuery[]
}

const fixture = evalFixture as unknown as EvalFixture

const dirs: string[] = []
const stores: AdeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

interface EvalRun {
  /** 查询 id → 生产搜索返回的记录 id（top-10） */
  hitsByQuery: Map<string, string[]>
  overallRecall: number
  twoCharRecall: number
  top3Precision: number
  missViolations: Array<string>
  failures: Array<string>
}

/** 把评测集的记录灌进一个真实项目（全部走群消息写入口，与生产同一索引路径），再逐条跑生产搜索 */
function runEvalThroughProduction(): EvalRun {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-context-eval-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  stores.push(store)
  const project = store.createProject({ name: '上下文检索评测项目', category: '解压玩具' })
  ensureDefaultTeam(store, project.id)

  const idByRecord = new Map<string, string>()
  let seq = 0
  for (const record of fixture.records) {
    const receipt = sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: `eval-${++seq}`,
        operationKind: 'message',
        text: record.text,
        mode: 'discuss'
      }
    })
    idByRecord.set(record.id, receipt.messageId)
  }
  const recordByMessage = new Map([...idByRecord].map(([recordId, messageId]) => [messageId, recordId]))

  const hitsByQuery = new Map<string, string[]>()
  let recallSum = 0
  let recallN = 0
  let twoCharSum = 0
  let twoCharN = 0
  let top3Sum = 0
  let top3N = 0
  const missViolations: string[] = []
  const failures: string[] = []

  for (const query of fixture.queries) {
    const result = searchContext(store, { projectId: project.id, query: query.query, limit: 10 })
    const hitRecords = result.items.map((item: ContextSearchItem) => recordByMessage.get(item.refId) ?? '')
    hitsByQuery.set(query.id, hitRecords)

    const top10 = hitRecords.slice(0, 10)
    if (query.expect.length > 0) {
      const found = query.expect.filter((recordId) => top10.includes(recordId)).length
      const recall = found / query.expect.length
      recallSum += recall
      recallN += 1
      if (query.tags.includes('two-char')) {
        twoCharSum += recall
        twoCharN += 1
      }
      top3Sum += hitRecords.slice(0, 3).filter((recordId) => query.expect.includes(recordId)).length / Math.min(3, query.expect.length)
      top3N += 1
      if (recall < 1) {
        failures.push(`${query.id}(${query.query}) recall=${recall.toFixed(2)} got=[${top10.slice(0, 5).join(',')}]`)
      }
    }
    const leaked = query.miss.filter((recordId) => top10.includes(recordId))
    if (leaked.length > 0) {
      missViolations.push(`${query.id}(${query.query}) 混入了不应命中的记录: ${leaked.join(',')}`)
    }
  }

  return {
    hitsByQuery,
    overallRecall: recallN > 0 ? recallSum / recallN : 1,
    twoCharRecall: twoCharN > 0 ? twoCharSum / twoCharN : 1,
    top3Precision: top3N > 0 ? top3Sum / top3N : 1,
    missViolations,
    failures
  }
}

describe('N 评测集（§6.3，生产检索路径全量跑）', () => {
  const evalRun = runEvalThroughProduction()

  it('N1 评测集全量跑：两字词召回不低于门槛，整体召回与 top3 达标，不应命中的记录不出现', () => {
    expect(fixture.queries.length).toBeGreaterThanOrEqual(100)
    expect(fixture.records.length).toBeGreaterThanOrEqual(40)
    // 两字词召回是规格的硬门槛（§6.3：达不到就换分词器）
    expect(evalRun.twoCharRecall).toBeGreaterThanOrEqual(TWO_CHAR_RECALL_THRESHOLD)
    expect(evalRun.overallRecall).toBeGreaterThanOrEqual(OVERALL_RECALL_THRESHOLD)
    expect(evalRun.top3Precision).toBeGreaterThanOrEqual(OVERALL_RECALL_THRESHOLD)
    expect(evalRun.missViolations).toEqual([])
    // 失败明细留在断言消息里，方便分词或排序改动后定位
    expect(evalRun.failures, evalRun.failures.join('\n')).toEqual([])
  })

  it('评测集覆盖规格点名的九类情形', () => {
    const tags = new Set(fixture.queries.flatMap((query) => query.tags))
    for (const required of ['two-char', 'three-char', 'mixed', 'model', 'negation', 'synonym', 'long-contains-short', 'oov-industry', 'filename']) {
      expect(tags.has(required), `评测集缺少覆盖：${required}`).toBe(true)
    }
  })
})
