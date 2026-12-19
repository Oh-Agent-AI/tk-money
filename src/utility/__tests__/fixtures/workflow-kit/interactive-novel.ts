/**
 * 夹具 · 互动小说（Workflow Kit V0.1 §3 样例、§6）。
 * 两本各三章、章节号相同。一本第二章的分支引用了不存在的结局，修复后只改这一章。
 * 模拟 Agent 注入固定返回，不调用真实模型；校验与打包复用现有产物校验入口，断言供 04 的图运行直接复用。
 */
import { createHash } from 'node:crypto'
import type { ExecutorDescriptor } from '../../../../shared/workflow/kit-contract'
import type { ExecutorImplementation } from '../../../../shared/workflow/executor-registry'
import { storyGraphIssues, type StoryGraph, type StoryGraphIssue } from '../../../acceptance/story-graph'

export const scenario = {
  given: '两本小说各三章，章节号相同。其中一本第二章的分支引用了不存在的结局',
  fault: 'book-alpha 第二章的分支 b3 指向不存在的场景',
  expected: '错误定位到书、章与分支；另一本可交付；修复后只改这一章并有回放路径；重跑清单包含关联场景，无跨书串用'
} as const

export interface SourceChapter {
  readonly chapterId: string
  readonly number: number
  readonly text: string
}
export interface SourceBook {
  readonly bookId: string
  readonly title: string
  readonly chapters: readonly SourceChapter[]
}
export interface BookStructure {
  readonly bookId: string
  readonly title: string
  readonly encoding: 'utf-8'
  readonly sourceHash: string
  readonly chapters: ReadonlyArray<{
    readonly chapterId: string
    readonly number: number
    readonly chapterHash: string
    readonly span: { readonly start: number; readonly end: number }
  }>
}
export interface StoryReport {
  readonly bookId: string
  readonly passed: boolean
  readonly issues: readonly StoryGraphIssue[]
}
export interface StoryPackage {
  readonly bookId: string
  readonly graphSha256: string
  readonly replayPath: readonly string[]
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

function book(bookId: string, title: string, texts: readonly string[]): SourceBook {
  return { bookId, title, chapters: texts.map((text, i) => ({ chapterId: `${bookId}:ch${i + 1}`, number: i + 1, text })) }
}

export const inputs = {
  alpha: book('book-alpha', '雾港来信', [
    '雾从海面漫上码头，她在第七根系船柱下捡到那封信。',
    '信里只有一句话：别相信灯塔。',
    '她沿着堤岸走向灯塔，身后的脚印很快被雾抹平。'
  ]),
  beta: book('book-beta', '北方快车', [
    '末班车驶出站台时，车厢里只剩下三个人。',
    '列车员收走了车票，却没有报出下一站的名字。',
    '隧道尽头亮起灯光，站牌上的字被雪盖住了一半。'
  ]),
  chapterLimit: 3
}

export const EXECUTORS = {
  parse: {
    id: 'book.parse',
    version: '1.0.0',
    inputs: { source: 'book.source.v1', limit: 'positiveInteger' },
    outputs: { chapters: 'book.structure.v1' },
    effect: 'pure',
    capabilities: ['book_parsing'],
    replay: 'safe'
  },
  validate: {
    id: 'story.validate',
    version: '1.0.0',
    inputs: { graph: 'story.graph.v1' },
    outputs: { report: 'story.report.v1', passed: 'boolean' },
    effect: 'pure',
    capabilities: ['story_validation'],
    replay: 'safe'
  },
  compile: {
    id: 'story.compile',
    version: '1.0.0',
    inputs: { graph: 'story.graph.v1', report: 'story.report.v1' },
    outputs: { preview: 'story.package.v1' },
    effect: 'pure',
    capabilities: ['story_compilation'],
    replay: 'safe'
  }
} as const satisfies Record<string, ExecutorDescriptor>

type Branch = StoryGraph['nodes'][number]['branches'][number]

/** 回放路径：从入口沿首个分支走到结局。 */
export function replayPath(graph: StoryGraph): string[] {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const))
  const path: string[] = []
  let current = nodeById.get(graph.entry)
  while (current && path.length <= graph.nodes.length) {
    path.push(current.id)
    if (current.ending || current.branches.length === 0) break
    current = nodeById.get(current.branches[0].to)
  }
  return path
}

export function mockExecutors(): Array<{ descriptor: ExecutorDescriptor; impl: ExecutorImplementation }> {
  const parse: ExecutorImplementation = (input) => {
    const { source, limit } = input as { source: SourceBook; limit: number }
    const chapters = source.chapters.slice(0, limit)
    let offset = 0
    return {
      bookId: source.bookId,
      title: source.title,
      encoding: 'utf-8',
      sourceHash: sha(chapters.map((chapter) => chapter.text).join('\n')),
      chapters: chapters.map((chapter) => {
        const span = { start: offset, end: offset + chapter.text.length }
        offset += chapter.text.length + 1
        return { chapterId: chapter.chapterId, number: chapter.number, chapterHash: sha(chapter.text), span }
      })
    }
  }
  // 复用现有产物校验入口：与结构化表格并列的专用校验器
  const validate: ExecutorImplementation = (input) => {
    const { graph } = input as { graph: StoryGraph }
    const issues = storyGraphIssues(graph)
    return { bookId: graph.bookId, passed: issues.length === 0, issues }
  }
  const compile: ExecutorImplementation = (input) => {
    const { graph, report } = input as { graph: StoryGraph; report: StoryReport }
    if (!report.passed || report.bookId !== graph.bookId) {
      throw new Error('校验未通过：保留报告并转待处理，不能用缺失的预览包签收')
    }
    return { bookId: graph.bookId, graphSha256: sha(JSON.stringify(graph)), replayPath: replayPath(graph) }
  }
  return [
    { descriptor: EXECUTORS.parse, impl: parse },
    { descriptor: EXECUTORS.validate, impl: validate },
    { descriptor: EXECUTORS.compile, impl: compile }
  ]
}

export interface AdaptFault {
  /** 让指定书的某一章的某个分支指向不存在的场景。 */
  readonly danglingBranch?: {
    readonly bookId: string
    readonly chapterNumber: number
    readonly branchId: string
    readonly to: string
  }
}

/** 模拟 Agent：按章节生成剧情场景。第二章写入 trust，第三章的分支依赖它。 */
export function mockAgents(fault: AdaptFault = {}) {
  return {
    structured_generation: (input: { source: BookStructure }): StoryGraph => {
      const bookId = input.source.bookId
      const id = (name: string): string => `${bookId}:${name}`
      const scene = (chapter: number, branches: Branch[]) => ({ id: id(`s${chapter}`), chapterId: `${bookId}:ch${chapter}`, branches })
      const ending = (name: string, chapter: number) => ({ id: id(name), chapterId: `${bookId}:ch${chapter}`, ending: true, branches: [] })
      const patch = (chapter: number, branches: Branch[]): Branch[] => {
        const dangling = fault.danglingBranch
        if (!dangling || dangling.bookId !== bookId || dangling.chapterNumber !== chapter) return branches
        return branches.map((branch) => (branch.id === dangling.branchId ? { ...branch, to: dangling.to } : branch))
      }
      return {
        schema: 'story.graph.v1',
        bookId,
        entry: id('s1'),
        variables: ['trust'],
        nodes: [
          scene(1, [{ id: 'b1', to: id('s2') }]),
          scene(2, patch(2, [
            { id: 'b1', to: id('s3'), set: { trust: 1 } },
            { id: 'b2', to: id('end-a'), when: { eq: ['trust', 0] } },
            { id: 'b3', to: id('end-b') }
          ])),
          scene(3, patch(3, [
            { id: 'b1', to: id('end-good'), when: { eq: ['trust', 1] } },
            { id: 'b2', to: id('end-bad') }
          ])),
          ending('end-a', 2),
          ending('end-b', 2),
          ending('end-good', 3),
          ending('end-bad', 3)
        ]
      }
    }
  }
}

/** 每个场景的内容摘要，用于比较修复前后的改动范围。 */
export function sceneDigests(graph: StoryGraph): ReadonlyMap<string, string> {
  return new Map(graph.nodes.map((node) => [node.id, sha(JSON.stringify(node))] as const))
}

/**
 * 重跑清单：改动章节的场景（含该章的结局），加上分支条件依赖这些场景所写变量的下游场景。
 * 章节 ID 与场景 ID 都带书名，清单只在本书内展开，不会串到另一本。
 */
export function planRerun(graph: StoryGraph, changedChapterIds: readonly string[]): string[] {
  const affected = new Set(graph.nodes.filter((node) => changedChapterIds.includes(node.chapterId)).map((node) => node.id))
  const rewritten = new Set(graph.nodes.filter((node) => affected.has(node.id)).flatMap((node) => node.branches.flatMap((branch) => Object.keys(branch.set ?? {}))))
  let grew = true
  while (grew) {
    grew = false
    for (const node of graph.nodes) {
      if (affected.has(node.id) || !node.branches.some((branch) => branch.when && rewritten.has(branch.when.eq[0]))) continue
      affected.add(node.id)
      for (const variable of node.branches.flatMap((branch) => Object.keys(branch.set ?? {}))) rewritten.add(variable)
      grew = true
    }
  }
  return graph.nodes.filter((node) => affected.has(node.id)).map((node) => node.id)
}
