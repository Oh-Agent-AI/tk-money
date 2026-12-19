/**
 * V1.5-03 · 剧情图专用校验器（Workflow Kit V0.1；Rev 1.3 CF-02、AT03）。
 * 1. 错误剧情图被拒收，错误定位到书、章与分支；
 * 2. 合法的旧结构化表格照常通过，rows 约束保持不变。
 */
import { describe, expect, it } from 'vitest'
import { assertStructuredCsv, parseStructuredDelivery, structuredDeliveryToCsv } from '../acceptance/structured-data'
import { parseStoryGraph, storyGraphIssues, storyGraphSchema, type StoryGraph, type StoryGraphIssue } from '../acceptance/story-graph'

type Branch = StoryGraph['nodes'][number]['branches'][number]

const scene = (id: string, chapterId: string, branches: Branch[]) => ({ id, chapterId, branches })
const ending = (id: string, chapterId: string) => ({ id, chapterId, ending: true, branches: [] })

/** 一章一个场景，第二章写入 trust 后走向结局。 */
const validGraph = (): StoryGraph => ({
  schema: 'story.graph.v1',
  bookId: 'book-alpha',
  entry: 'alpha:s1',
  variables: ['trust'],
  nodes: [
    scene('alpha:s1', 'alpha:ch1', [{ id: 'b1', to: 'alpha:s2' }]),
    scene('alpha:s2', 'alpha:ch2', [{ id: 'b1', to: 'alpha:end', set: { trust: 1 } }]),
    ending('alpha:end', 'alpha:ch2')
  ]
})

const table = {
  schemaVersion: 1 as const,
  source: 'legacy',
  scope: 'pilot',
  rows: [{ shot: 's1', verdict: 'pass' }, { shot: 's2', verdict: 'pass' }]
}

const locate = (issues: StoryGraphIssue[]) => issues.map((issue) => [issue.code, issue.chapterId, issue.nodeId, issue.branchId])

describe('AT03 · 错误剧情图拒收，合法旧表格通过', () => {
  it('分支指向不存在的结局：拒收，并定位到书、章与分支', () => {
    const broken = validGraph()
    broken.nodes[1].branches.push({ id: 'b3', to: 'alpha:ending-x' })
    expect(storyGraphIssues(broken)).toEqual([
      {
        bookId: 'book-alpha',
        chapterId: 'alpha:ch2',
        nodeId: 'alpha:s2',
        branchId: 'b3',
        code: 'STORY_DEAD_END',
        message: '《book-alpha》章节 alpha:ch2 的分支 b3 指向不存在的场景「alpha:ending-x」'
      }
    ])
    expect(() => parseStoryGraph(JSON.stringify(broken))).toThrow('剧情图无法验收：')
  })

  it('合法的旧表格按原契约通过，可以照常导出 CSV；合法剧情图通过', () => {
    expect(parseStructuredDelivery(JSON.stringify(table))).toEqual(table)
    assertStructuredCsv(structuredDeliveryToCsv(table))
    expect(storyGraphIssues(validGraph())).toEqual([])
    expect(() => parseStoryGraph(JSON.stringify(validGraph()))).not.toThrow()
  })
})

describe('旧 structured_data 的 rows 约束保持不变', () => {
  const body = (rows: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ schemaVersion: 1, source: 'legacy', scope: 'pilot', rows, ...extra })

  it('空表、列不一致、未知字段与坏 CSV 仍然拒收', () => {
    expect(() => parseStructuredDelivery(body([]))).toThrow()
    expect(() => parseStructuredDelivery(body([{ a: 1 }, { b: 2 }]))).toThrow('结构化交付的各行必须使用相同的非空列')
    expect(() => parseStructuredDelivery(body([{ a: 1 }], { extra: true }))).toThrow()
    expect(() => assertStructuredCsv('"a","b"\r\n"1"\r\n')).toThrow('CSV 交付各行列数不一致')
  })
})

describe('剧情图的其余结构问题', () => {
  it('入口场景不存在', () => {
    expect(locate(storyGraphIssues({ ...validGraph(), entry: 'alpha:nowhere' }))).toEqual([
      ['STORY_DEAD_END', null, 'alpha:nowhere', null]
    ])
  })

  it('没有出口的场景，以及沿所有分支都走不到结局的环', () => {
    const noExit: StoryGraph = {
      ...validGraph(),
      nodes: [scene('alpha:s1', 'alpha:ch1', [{ id: 'b1', to: 'alpha:s2' }]), scene('alpha:s2', 'alpha:ch2', [])]
    }
    expect(locate(storyGraphIssues(noExit))).toEqual([['STORY_UNTERMINATED', 'alpha:ch2', 'alpha:s2', null]])

    const loop: StoryGraph = {
      ...validGraph(),
      nodes: [
        scene('alpha:s1', 'alpha:ch1', [{ id: 'b1', to: 'alpha:s2' }]),
        scene('alpha:s2', 'alpha:ch2', [{ id: 'b1', to: 'alpha:s1' }])
      ]
    }
    expect(locate(storyGraphIssues(loop))).toEqual([
      ['STORY_UNTERMINATED', 'alpha:ch1', 'alpha:s1', null],
      ['STORY_UNTERMINATED', 'alpha:ch2', 'alpha:s2', null]
    ])
  })

  it('条件与状态写入只能使用已声明的变量；结局不能再带分支', () => {
    const unknownVariable = validGraph()
    unknownVariable.nodes[0].branches[0].when = { eq: ['fear', 1] }
    unknownVariable.nodes[1].branches[0].set = { courage: 1 }
    expect(locate(storyGraphIssues(unknownVariable))).toEqual([
      ['STORY_UNKNOWN_VARIABLE', 'alpha:ch1', 'alpha:s1', 'b1'],
      ['STORY_UNKNOWN_VARIABLE', 'alpha:ch2', 'alpha:s2', 'b1']
    ])

    const extraEnding: StoryGraph = {
      ...validGraph(),
      nodes: [...validGraph().nodes, { ...ending('alpha:end2', 'alpha:ch2'), branches: [{ id: 'b1', to: 'alpha:s1' }] }]
    }
    expect(locate(storyGraphIssues(extraEnding))).toEqual([['STORY_BAD_ENDING', 'alpha:ch2', 'alpha:end2', null]])
  })

  it('结构是严格的：未知字段被拒收', () => {
    expect(storyGraphSchema.safeParse({ ...validGraph(), script: 'run()' }).success).toBe(false)
    expect(storyGraphSchema.safeParse({ ...validGraph(), nodes: [{ id: 'n', chapterId: 'c', branches: [], code: 'x' }] }).success).toBe(false)
    expect(() => parseStoryGraph(JSON.stringify({ ...validGraph(), nodes: [] }))).toThrow()
  })
})
