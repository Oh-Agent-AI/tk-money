import { z } from 'zod'

/**
 * story.graph.v1 的专用校验器（Workflow Kit V0.1；Rev 1.3 CF-02）。
 * 剧情图描述读者如何推进剧情：跳转、条件、状态写入与终止路径都必须成立。
 * 与 structured-data.ts 并列：旧的 rows 约束保持不变，新的故事类型走这里。
 */
const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()])

export const storyGraphSchema = z.object({
  schema: z.literal('story.graph.v1'),
  bookId: z.string().trim().min(1),
  entry: z.string().min(1),
  variables: z.array(z.string().min(1)).optional(),
  nodes: z.array(z.object({
    id: z.string().min(1),
    chapterId: z.string().min(1),
    ending: z.boolean().optional(),
    branches: z.array(z.object({
      id: z.string().min(1),
      to: z.string().min(1),
      when: z.object({ eq: z.tuple([z.string().min(1), scalar]) }).strict().optional(),
      set: z.record(z.string().min(1), scalar).optional()
    }).strict())
  }).strict())
}).strict()

export type StoryGraph = z.infer<typeof storyGraphSchema>

export type StoryGraphIssueCode = 'STORY_DEAD_END' | 'STORY_UNTERMINATED' | 'STORY_UNKNOWN_VARIABLE' | 'STORY_BAD_ENDING'

/** 错误定位到书、章与分支。 */
export interface StoryGraphIssue {
  readonly bookId: string
  readonly chapterId: string | null
  readonly nodeId: string
  readonly branchId: string | null
  readonly code: StoryGraphIssueCode
  readonly message: string
}

export function storyGraphIssues(graph: StoryGraph): StoryGraphIssue[] {
  const issues: StoryGraphIssue[] = []
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const))
  const variables = new Set(graph.variables ?? [])
  const noExit = new Set<string>()
  if (!nodeById.has(graph.entry)) {
    issues.push({
      bookId: graph.bookId,
      chapterId: null,
      nodeId: graph.entry,
      branchId: null,
      code: 'STORY_DEAD_END',
      message: `《${graph.bookId}》的入口场景「${graph.entry}」不存在`
    })
  }
  for (const node of graph.nodes) {
    if (node.ending && node.branches.length > 0) {
      issues.push({
        bookId: graph.bookId, chapterId: node.chapterId, nodeId: node.id, branchId: null,
        code: 'STORY_BAD_ENDING', message: `《${graph.bookId}》章节 ${node.chapterId} 的结局「${node.id}」不能再带有分支`
      })
    }
    if (!node.ending && node.branches.length === 0) {
      noExit.add(node.id)
      issues.push({
        bookId: graph.bookId, chapterId: node.chapterId, nodeId: node.id, branchId: null,
        code: 'STORY_UNTERMINATED', message: `《${graph.bookId}》章节 ${node.chapterId} 的场景「${node.id}」没有出口，也没有标记为结局`
      })
    }
    for (const branch of node.branches) {
      const located = { bookId: graph.bookId, chapterId: node.chapterId, nodeId: node.id, branchId: branch.id }
      if (!nodeById.has(branch.to)) {
        issues.push({
          ...located,
          code: 'STORY_DEAD_END',
          message: `《${graph.bookId}》章节 ${node.chapterId} 的分支 ${branch.id} 指向不存在的场景「${branch.to}」`
        })
      }
      if (branch.when && !variables.has(branch.when.eq[0])) {
        issues.push({
          ...located,
          code: 'STORY_UNKNOWN_VARIABLE',
          message: `《${graph.bookId}》章节 ${node.chapterId} 的分支 ${branch.id} 的条件引用了未声明的变量「${branch.when.eq[0]}」`
        })
      }
      for (const name of Object.keys(branch.set ?? {})) {
        if (!variables.has(name)) {
          issues.push({
            ...located,
            code: 'STORY_UNKNOWN_VARIABLE',
            message: `《${graph.bookId}》章节 ${node.chapterId} 的分支 ${branch.id} 写入了未声明的变量「${name}」`
          })
        }
      }
    }
  }
  // 终止路径：从入口可达的每个场景都必须能走到某个结局。
  // 已报过「没有出口」的场景按终点处理，它的上游不再重复报。
  const canReachEnding = new Set([...graph.nodes.filter((node) => node.ending).map((node) => node.id), ...noExit])
  const sourcesOf = new Map<string, string[]>()
  for (const node of graph.nodes) {
    for (const branch of node.branches) {
      sourcesOf.set(branch.to, [...(sourcesOf.get(branch.to) ?? []), node.id])
    }
  }
  const pending = [...canReachEnding]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const source of sourcesOf.get(id) ?? []) {
      if (!canReachEnding.has(source)) {
        canReachEnding.add(source)
        pending.push(source)
      }
    }
  }
  if (nodeById.has(graph.entry)) {
    const reachable = new Set([graph.entry])
    const queue = [graph.entry]
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const branch of nodeById.get(id)?.branches ?? []) {
        if (nodeById.has(branch.to) && !reachable.has(branch.to)) {
          reachable.add(branch.to)
          queue.push(branch.to)
        }
      }
    }
    for (const node of graph.nodes) {
      if (reachable.has(node.id) && !canReachEnding.has(node.id)) {
        issues.push({
          bookId: graph.bookId, chapterId: node.chapterId, nodeId: node.id, branchId: null,
          code: 'STORY_UNTERMINATED',
          message: `《${graph.bookId}》章节 ${node.chapterId} 的场景「${node.id}」沿所有分支都走不到结局`
        })
      }
    }
  }
  return issues
}

const MAX_STORY_GRAPH_BYTES = 1024 * 1024

/** 读取一份剧情图交付：结构、跳转与终止路径任一不成立即拒收，错误定位到书、章与分支。 */
export function parseStoryGraph(body: string): StoryGraph {
  if (Buffer.byteLength(body, 'utf8') > MAX_STORY_GRAPH_BYTES) throw new Error('剧情图交付超过 1 MiB')
  const graph = storyGraphSchema.parse(JSON.parse(body))
  const issues = storyGraphIssues(graph)
  if (issues.length > 0) {
    throw new Error(`剧情图无法验收：${issues.map((issue) => issue.message).join('；')}`)
  }
  return graph
}
