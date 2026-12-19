/**
 * V1.5-03 · Workflow Kit 最小校验器（Workflow Kit V0.1 §3、§5.1）。
 * 1. 四类步骤的合法定义通过；结构有错时只报结构问题，不带着残缺定义继续核对引用；
 * 2. 未知字段、重复步骤、未知端口、类型错配、非法条件、依赖环、缺失版本与递归子图都定位到步骤与字段；
 * 3. 发现问题时不做替代：未知版本、冲突执行器或被调包的解析结果只报诊断，不改走其他版本。
 */
import { describe, expect, it } from 'vitest'
import type { ExecutorDescriptor, KitIssue, WorkflowKit } from '../../shared/workflow/kit-contract'
import { parseExecutorRef, validateKit } from '../../shared/workflow/kit-contract'

interface LooseStep {
  id: string
  type: string
  use?: string
  goal?: string
  requires?: string[]
  candidate?: string
  actions?: string[]
  in: Record<string, string>
  out: Record<string, string>
  when?: Record<string, unknown>
}

interface LooseKit {
  id: string
  version: string
  inputs: Record<string, string>
  steps: LooseStep[]
  outputs: Record<string, string>
  acceptance: { required: string[]; mustPass: string[] }
}

const DESCRIPTORS: Record<string, ExecutorDescriptor> = {
  'book.parse@1.0.0': {
    id: 'book.parse',
    version: '1.0.0',
    inputs: { source: 'book.source.v1', limit: 'positiveInteger' },
    outputs: { chapters: 'book.structure.v1' },
    effect: 'pure',
    capabilities: [],
    replay: 'safe'
  },
  'story.validate@1.0.0': {
    id: 'story.validate',
    version: '1.0.0',
    inputs: { graph: 'story.graph.v1' },
    outputs: { report: 'story.report.v1', passed: 'boolean' },
    effect: 'pure',
    capabilities: [],
    replay: 'safe'
  },
  'story.compile@1.0.0': {
    id: 'story.compile',
    version: '1.0.0',
    inputs: { graph: 'story.graph.v1', report: 'story.report.v1' },
    outputs: { preview: 'story.package.v1' },
    effect: 'pure',
    capabilities: [],
    replay: 'safe'
  }
}

const resolveExecutor = (ref: string): ExecutorDescriptor | null =>
  Object.prototype.hasOwnProperty.call(DESCRIPTORS, ref) ? DESCRIPTORS[ref] : null

/** Workflow Kit V0.1 §3 的样例：一部小说的试玩包。 */
const sample = (): LooseKit => ({
  id: 'sample',
  version: '0.1.0',
  inputs: { book: 'book.source.v1', chapterLimit: 'positiveInteger' },
  steps: [
    {
      id: 'parse',
      type: 'tool',
      use: 'book.parse@1.0.0',
      in: { source: '$input.book', limit: '$input.chapterLimit' },
      out: { chapters: 'book.structure.v1' }
    },
    {
      id: 'adapt',
      type: 'agent',
      goal: '据原文证据生成有可见后果的互动选择',
      requires: ['structured_generation'],
      in: { source: 'parse.chapters' },
      out: { graph: 'story.graph.v1' }
    },
    {
      id: 'check',
      type: 'tool',
      use: 'story.validate@1.0.0',
      in: { graph: 'adapt.graph' },
      out: { report: 'story.report.v1', passed: 'boolean' }
    },
    {
      id: 'pack',
      type: 'tool',
      use: 'story.compile@1.0.0',
      when: { eq: ['check.passed', true] },
      in: { graph: 'adapt.graph', report: 'check.report' },
      out: { preview: 'story.package.v1' }
    }
  ],
  outputs: { preview: 'pack.preview', report: 'check.report' },
  acceptance: { required: ['preview', 'report'], mustPass: ['check.passed'] }
})

const innerKit = (backTo?: string): WorkflowKit => {
  const count: WorkflowKit['steps'][number] = {
    id: 'count',
    type: 'agent',
    goal: '统计章节数',
    requires: ['counting'],
    in: { chapters: '$input.chapters' },
    out: { total: 'positiveInteger' }
  }
  const back: WorkflowKit['steps'][number] = {
    id: 'back',
    type: 'workflow',
    use: backTo ?? 'unused@0.0.0',
    in: { chapters: '$input.chapters' },
    out: {}
  }
  return {
    id: 'inner',
    version: '1.0.0',
    inputs: { chapters: 'book.structure.v1' },
    steps: backTo ? [count, back] : [count],
    outputs: { total: 'count.total' },
    acceptance: { required: ['total'], mustPass: [] }
  }
}

const located = (issues: KitIssue[]): string[] => issues.map((issue) => `${issue.code}@${issue.path}`)
const sorted = (issues: KitIssue[]): string[] => located(issues).sort()

describe('Workflow Kit 最小校验器', () => {
  it('接受 §3 样例：受控条件与验收引用全部成立', () => {
    expect(validateKit(sample(), { resolveExecutor })).toEqual([])
    expect(validateKit(innerKit())).toEqual([])
  })

  it('agent、tool、workflow、review 四类步骤可以出现在同一份定义里', () => {
    const kit = sample()
    kit.steps.push(
      { id: 'reuse', type: 'workflow', use: 'inner@1.0.0', in: { chapters: 'parse.chapters' }, out: { total: 'positiveInteger' } },
      { id: 'signoff', type: 'review', candidate: 'pack.preview', actions: ['approve', 'reject'], in: {}, out: { decision: 'review.decision.v1' } }
    )
    expect(validateKit(kit, { resolveExecutor, resolveKit: () => innerKit() })).toEqual([])
  })

  it('结构有错时只报结构问题，不带着残缺定义继续核对引用', () => {
    const kit = sample()
    const adapt = kit.steps[1] as unknown as Record<string, unknown>
    adapt.type = 'script'
    adapt.extra = true
    expect(located(validateKit(kit, { resolveExecutor }))).toEqual(['UNKNOWN_FIELD@steps.1.type'])
  })

  it('未知字段在 Kit 与步骤上按路径报出', () => {
    const kit = sample()
    const wide = kit as unknown as Record<string, unknown>
    wide.owner = 'em'
    const parse = kit.steps[0] as unknown as Record<string, unknown>
    parse.retry = 3
    expect(located(validateKit(kit))).toEqual(['UNKNOWN_FIELD@owner', 'UNKNOWN_FIELD@steps.0.retry'])
  })

  it('步骤 ID 决定引用的解析，非法 ID 直接拒收', () => {
    for (const id of ['$input', 'a.b', '', '1st']) {
      const kit = sample()
      kit.steps[0].id = id
      expect(located(validateKit(kit)), id).toEqual(['INVALID_FIELD@steps.0.id'])
    }
  })

  it('重复步骤 ID 与未知端口定位到具体步骤', () => {
    const kit = sample()
    kit.steps.push({ ...kit.steps[0] })
    kit.steps[3].in.report = 'missing.report'
    expect(located(validateKit(kit, { resolveExecutor }))).toEqual([
      'DUPLICATE_STEP_ID@steps.4.id',
      'UNKNOWN_PORT@steps.3.in.report'
    ])
  })

  it('步骤引用自己的输出是最小的依赖环', () => {
    const kit = sample()
    kit.steps[2].in.extra = 'check.report'
    const issues = validateKit(kit, { resolveExecutor })
    expect(located(issues)).toEqual(['UNKNOWN_PORT@steps.2.in.extra', 'DEPENDENCY_CYCLE@steps.2.in.extra'])
    expect(issues[1].message).toContain('check → check')
  })

  it('端口与执行器声明不一致时报类型错配或未知端口，不会静默接线', () => {
    const kit = sample()
    kit.steps[0].out.chapters = 'story.graph.v1'
    kit.steps[0].in.limit = '$input.book'
    kit.steps[0].in.extra = '$input.book'
    expect(sorted(validateKit(kit, { resolveExecutor }))).toEqual([
      'SCHEMA_MISMATCH@steps.0.in.limit',
      'SCHEMA_MISMATCH@steps.0.out.chapters',
      'UNKNOWN_PORT@steps.0.in.extra'
    ])
  })

  it('只接受白名单条件，比较值必须与端口类型一致', () => {
    const scripted = sample()
    scripted.steps[3].when = { gt: ['check.passed', 1] }
    expect(located(validateKit(scripted))).toEqual(['UNSUPPORTED_CONDITION@steps.3.when'])

    const twoOps = sample()
    twoOps.steps[3].when = { eq: ['check.passed', true], exists: 'adapt.graph' }
    expect(located(validateKit(twoOps))).toEqual(['UNSUPPORTED_CONDITION@steps.3.when'])

    const structured = sample()
    structured.steps[3].when = { and: [{ eq: ['check.report', 'x'] }, { exists: 'adapt.graph' }] }
    expect(located(validateKit(structured, { resolveExecutor }))).toEqual([
      'SCHEMA_MISMATCH@steps.3.when.and.0.eq.0'
    ])

    const wrongLiteral = sample()
    wrongLiteral.steps[3].when = { eq: ['check.passed', 'yes'] }
    expect(located(validateKit(wrongLiteral, { resolveExecutor }))).toEqual(['SCHEMA_MISMATCH@steps.3.when.eq.1'])

    const dangling = sample()
    dangling.steps[3].when = { exists: 'check.missing' }
    expect(located(validateKit(dangling, { resolveExecutor }))).toEqual(['UNKNOWN_PORT@steps.3.when.exists'])

    const compound = sample()
    compound.steps[3].when = { or: [{ and: [{ eq: ['check.passed', true] }] }, { exists: 'adapt.graph' }] }
    expect(validateKit(compound, { resolveExecutor })).toEqual([])
  })

  it('依赖环沿引用回边定位，同一个环只报一次', () => {
    const kit = sample()
    kit.steps[1].in.summary = 'pack.preview'
    const issues = validateKit(kit, { resolveExecutor })
    expect(located(issues)).toEqual(['DEPENDENCY_CYCLE@steps.3.in.graph'])
    expect(issues[0].message).toContain('adapt → pack → adapt')
  })

  it('缺失版本、未知版本与冲突执行器都只报诊断，不改用其他版本', () => {
    const bare = sample()
    bare.steps[0].use = 'book.parse'
    expect(located(validateKit(bare))).toEqual(['VERSION_MISSING@steps.0.use'])

    const unknown = sample()
    unknown.steps[0].use = 'book.parse@9.9.9'
    expect(located(validateKit(unknown, { resolveExecutor }))).toEqual(['VERSION_UNKNOWN@steps.0.use'])

    const conflict = validateKit(sample(), { resolveExecutor: () => 'conflict' })
    expect(located(conflict)).toEqual([
      'EXECUTOR_CONFLICT@steps.0.use',
      'EXECUTOR_CONFLICT@steps.2.use',
      'EXECUTOR_CONFLICT@steps.3.use'
    ])

    // 解析钩子若返回了别的执行器，同样按未注册处理
    const swapped = validateKit(sample(), { resolveExecutor: () => DESCRIPTORS['story.validate@1.0.0'] })
    expect(located(swapped)).toEqual(['VERSION_UNKNOWN@steps.0.use', 'VERSION_UNKNOWN@steps.3.use'])
  })

  it('子 Kit 禁止递归引用，未登记的版本不回退', () => {
    const selfReference = sample()
    selfReference.steps.push({ id: 'reuse', type: 'workflow', use: 'sample@0.1.0', in: {}, out: {} })
    expect(located(validateKit(selfReference))).toEqual(['RECURSIVE_WORKFLOW@steps.4.use'])

    const kits: Record<string, WorkflowKit | null> = { 'inner@1.0.0': innerKit('sample@0.1.0'), 'inner@2.0.0': null }
    const resolveKit = (ref: string): WorkflowKit | null => kits[ref] ?? null
    const outer = sample()
    outer.steps.push({ id: 'reuse', type: 'workflow', use: 'inner@1.0.0', in: { chapters: 'parse.chapters' }, out: { total: 'positiveInteger' } })
    const recursive = validateKit(outer, { resolveExecutor, resolveKit })
    expect(located(recursive)).toEqual(['RECURSIVE_WORKFLOW@steps.4.use'])
    expect(recursive[0].message).toContain('sample@0.1.0 → inner@1.0.0 → sample@0.1.0')

    kits['inner@1.0.0'] = innerKit()
    expect(validateKit(outer, { resolveExecutor, resolveKit })).toEqual([])

    outer.steps[4].use = 'inner@2.0.0'
    expect(located(validateKit(outer, { resolveExecutor, resolveKit }))).toEqual(['UNKNOWN_KIT@steps.4.use'])

    outer.steps[4].use = 'inner'
    expect(located(validateKit(outer))).toEqual(['VERSION_MISSING@steps.4.use'])
  })

  it('输出与验收引用必须可解析，必须通过的条件只能是布尔端口', () => {
    const kit = sample()
    kit.outputs.preview = 'pack.missing'
    kit.acceptance.required = ['preview', 'bonus']
    kit.acceptance.mustPass = ['check.report']
    expect(located(validateKit(kit, { resolveExecutor }))).toEqual([
      'UNKNOWN_PORT@outputs.preview',
      'UNKNOWN_FIELD@acceptance.required.1',
      'SCHEMA_MISMATCH@acceptance.mustPass.0'
    ])
  })

  it('每条诊断都定位到具体路径', () => {
    const kit = sample()
    kit.steps[0].use = 'book.parse'
    kit.steps[2].in.graph = 'nowhere.graph'
    const issues = validateKit(kit, { resolveExecutor })
    expect(located(issues)).toEqual(['VERSION_MISSING@steps.0.use', 'UNKNOWN_PORT@steps.2.in.graph'])
  })

  it('parseExecutorRef 只接受 id@精确版本', () => {
    expect(parseExecutorRef('book.parse@1.0.0')).toEqual({ id: 'book.parse', version: '1.0.0' })
    expect(parseExecutorRef(' story.compile@1.0.0-beta+2 ')).toEqual({ id: 'story.compile', version: '1.0.0-beta+2' })
    for (const bad of ['book.parse', 'book.parse@', '@1.0.0', 'book.parse@1.0.0#x', '']) {
      expect(parseExecutorRef(bad), bad).toBeNull()
    }
  })
})
