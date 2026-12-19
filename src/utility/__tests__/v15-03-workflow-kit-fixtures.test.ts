/**
 * V1.5-03 · 三组跨领域夹具（Workflow Kit V0.1 §6、§7、AT31）。
 * 1. 三组夹具经同一个加载入口与校验器通过，模拟执行器登记进同一个注册表；
 * 2. 电商视频、互动小说、市场调研在故障注入下得到必须观察到的结果（图级编排留给 04 的 LangGraph 运行）；
 * 3. AT31：历史样本只读盘点、不加载脚本；移走原件后仍能加载新定义并跑通等价场景；
 * 4. 通用执行层没有领域判断（WK01 的静态部分）。
 */
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { storyGraphIssues, type StoryGraph } from '../acceptance/story-graph'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import * as novel from './fixtures/workflow-kit/interactive-novel'
import * as research from './fixtures/workflow-kit/market-research'
import { LOOMKIT_ORIGINAL_SHA256, inventoryLoomKit } from './helpers/loomkit-inventory'
import {
  KIT_FILES,
  LOOMKIT_ORIGINAL_NAME,
  LOOMKIT_ORIGINAL_PATH,
  WORKFLOW_KIT_FIXTURE_DIR,
  createFixtureRegistry,
  loadFixtureKits,
  type FixtureRegistry
} from './helpers/workflow-kit-fixture'

const plan = (registry: FixtureRegistry, product: video.ProductBrief, shotList: video.ShotList) =>
  registry.invoke<video.PlannedShots>('shot.plan@1.0.0', { product, shotList }, undefined)
const qc = (registry: FixtureRegistry, candidates: readonly video.Candidate[]) =>
  registry.invoke<video.QcReport>('shot.qc@1.0.0', { candidates }, undefined)
const compose = (
  registry: FixtureRegistry,
  shots: video.PlannedShots,
  verdicts: video.QcReport,
  decision: video.ReviewDecision
) => registry.invoke<video.VideoRender>('video.compose@1.0.0', { shots, verdicts, candidates: [], decision }, undefined)
const approve = (verdicts: readonly video.Verdict[]): video.ReviewDecision => ({
  action: 'approve',
  candidateSetSha256: video.candidateSetSha256(verdicts)
})

const redoCandidate = (shot: video.PlannedShot): video.Candidate => ({
  shotId: shot.shotId,
  index: shot.index,
  productId: shot.itemId.split(':')[0],
  productRef: shot.productRef,
  characterRef: shot.characterRef,
  candidateId: `${shot.shotId}#redo`,
  hardErrors: []
})

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function schemaRefs(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (/^[a-z][a-zA-Z]*(\.[a-zA-Z]+)*\.v\d+$/.test(value)) found.add(value)
  } else if (Array.isArray(value)) {
    for (const item of value) schemaRefs(item, found)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) schemaRefs(item, found)
  }
  return found
}

describe('夹具加载', () => {
  it('三组夹具经同一入口加载，全部引用都能在同一个注册表解析', () => {
    const { registry } = createFixtureRegistry()
    const kits = loadFixtureKits(WORKFLOW_KIT_FIXTURE_DIR, registry)
    expect(Object.values(kits).map((kit) => kit.id)).toEqual(['ecommerce-video', 'fiction-preview', 'market-research'])
    expect(new Set(Object.values(kits).flatMap((kit) => kit.steps.map((step) => step.type)))).toEqual(
      new Set(['agent', 'tool', 'review'])
    )
    expect(registry.invocations).toBe(0)
  })
})

describe('电商视频夹具', () => {
  it('A 第三镜待审不阻塞其余镜头；B 只重做第二镜；每款按序合成一次', async () => {
    const { registry, video: mocks } = createFixtureRegistry({ softFailFirst: ['B-s2'] })
    const agents = video.mockAgents()

    // A：十镜全部通过质检，确认前不能合成
    const shotsA = await plan(registry, video.inputs.productA, video.inputs.shotListA)
    const verdictsA = await qc(registry, agents.video_generation({ shots: shotsA }).candidates)
    expect(verdictsA.verdicts).toHaveLength(10)
    expect(verdictsA.verdicts.every((verdict) => verdict.status === 'pass')).toBe(true)
    await expect(compose(registry, shotsA, verdictsA, { action: 'reject', candidateSetSha256: '' })).rejects.toThrow('人工未确认')
    const renderA = await compose(registry, shotsA, verdictsA, approve(verdictsA.verdicts))

    // B：第二镜首次质检失败，其余九镜照常通过
    const shotsB = await plan(registry, video.inputs.productB, video.inputs.shotListB)
    const candidatesB = agents.video_generation({ shots: shotsB }).candidates
    const first = await qc(registry, candidatesB)
    expect(first.passed).toBe(false)
    expect(first.verdicts.filter((verdict) => verdict.status !== 'pass').map((verdict) => verdict.shotId)).toEqual(['B-s2'])
    const redoShot = shotsB.shots.find((shot) => shot.shotId === 'B-s2')
    if (!redoShot) throw new Error('夹具缺少 B-s2')
    const finalB = await qc(registry, [...candidatesB, redoCandidate(redoShot)])
    expect(finalB.passed).toBe(true)
    // 只有 B-s2 重新生成，其余镜头沿用第一次的结论
    expect(finalB.verdicts.filter((verdict) => verdict.attempts > 1).map((verdict) => verdict.shotId)).toEqual(['B-s2'])
    // 放行的是返工产出的新候选，不是第一次出错的那个
    expect(finalB.verdicts.find((verdict) => verdict.shotId === 'B-s2')).toMatchObject({ status: 'pass', attempts: 2, releasedCandidateId: 'B-s2#redo' })
    const renderB = await compose(registry, shotsB, finalB, approve(finalB.verdicts))

    expect(video.assertOutcome({ shotList: video.inputs.shotListA, verdicts: verdictsA.verdicts, composeCalls: mocks.composeCalls().A, render: renderA, released: [] }, [])).toEqual([])
    expect(video.assertOutcome({ shotList: video.inputs.shotListB, verdicts: finalB.verdicts, composeCalls: mocks.composeCalls().B, render: renderB, released: [] }, ['B-s2'])).toEqual([])
    // 重复合成返回同一份成片，不再次计数
    expect(await compose(registry, shotsA, verdictsA, approve(verdictsA.verdicts))).toEqual(renderA)
    expect(mocks.composeCalls()).toEqual({ A: 1, B: 1 })
    expect(renderB.order).toEqual(video.inputs.shotListB.shots.map((shot) => shot.shotId))
  })

  it('各镜乱序返回不改变质检结论', async () => {
    const { registry } = createFixtureRegistry()
    const agents = video.mockAgents()
    const shots = await plan(registry, video.inputs.productA, video.inputs.shotListA)
    const candidates = agents.video_generation({ shots }).candidates
    const inOrder = await qc(registry, candidates)
    const { registry: shuffledRegistry } = createFixtureRegistry()
    const shuffled = await qc(shuffledRegistry, [...candidates].reverse())
    expect(shuffled).toEqual(inOrder)
    expect(inOrder.verdicts.map((verdict) => verdict.shotId)).toEqual(video.inputs.shotListA.shots.map((shot) => shot.shotId))
  })

  it('三个硬错误候选在任何尝试下都不能放行；只能在符合硬约束的候选中选择；尝试用尽后转人工', async () => {
    const { registry } = createFixtureRegistry()
    const shots = await plan(registry, video.inputs.productA, video.inputs.shotListA)
    const forShot = (candidates: readonly video.Candidate[], shotId: string) => candidates.filter((candidate) => candidate.shotId === shotId)
    const verdictOf = (report: video.QcReport) => report.verdicts[0]

    // A-s1：三个候选各带一种硬错误；重复提交同样的候选不改变结论
    const faulty = video.mockAgents({ hardErrors: { 'A-s1': [...video.HARD_ERRORS] }, candidatesPerShot: 3 })
    const round1 = faulty.video_generation({ shots, round: 1 }).candidates
    const first = await qc(registry, forShot(round1, 'A-s1'))
    expect(first).toMatchObject({ passed: false, verdicts: [{ shotId: 'A-s1', status: 'hard_fail', releasedCandidateId: null, attempts: 1 }] })
    for (const hardError of video.HARD_ERRORS) expect(verdictOf(first).reason).toContain(hardError)
    expect(await qc(registry, forShot(round1, 'A-s1'))).toEqual(first)

    // 连续三轮都只有硬错误候选：第四轮即使给出干净候选也不再放行
    for (const round of [2, 3]) {
      const later = faulty.video_generation({ shots, round }).candidates
      expect(verdictOf(await qc(registry, forShot(later, 'A-s1')))).toMatchObject({ status: 'hard_fail', attempts: round, releasedCandidateId: null })
    }
    const capped = await qc(registry, forShot([{ ...redoCandidate(shots.shots[0]), candidateId: 'A-s1#r4c1' }], 'A-s1'))
    expect(verdictOf(capped)).toMatchObject({ status: 'hard_fail', attempts: 4, releasedCandidateId: null })
    expect(verdictOf(capped).reason).toContain('转人工')

    // A-s2：前两个候选有硬错误，第三个合规，放行第三个
    const mixed = video.mockAgents({ hardErrors: { 'A-s2': ['black_frame', 'wrong_product', ''] }, candidatesPerShot: 3 })
    const report = await qc(registry, forShot(mixed.video_generation({ shots }).candidates, 'A-s2'))
    expect(verdictOf(report)).toMatchObject({ status: 'pass', attempts: 1, releasedCandidateId: 'A-s2#c3' })
    // 放行的候选没有硬错误；A-s1 的失败没有连带影响 A-s2
    expect(video.assertOutcome({ shotList: video.inputs.shotListA, verdicts: [verdictOf(capped)], composeCalls: 0, render: null, released: [] }, [])).not.toEqual([])
  })

  it('审批只对指定候选生效：返工后提交旧候选的审批被拒绝', async () => {
    const { registry } = createFixtureRegistry({ softFailFirst: ['A-s1'] })
    const agents = video.mockAgents()
    const shots = await plan(registry, video.inputs.productA, video.inputs.shotListA)
    const candidates = agents.video_generation({ shots }).candidates
    const first = await qc(registry, candidates)
    const redoShot = shots.shots.find((shot) => shot.shotId === 'A-s1')
    if (!redoShot) throw new Error('夹具缺少 A-s1')
    const final = await qc(registry, [...candidates, redoCandidate(redoShot)])
    expect(final.passed).toBe(true)

    await expect(compose(registry, shots, first, approve(first.verdicts))).rejects.toThrow('还有镜头未通过质检')
    await expect(compose(registry, shots, final, approve(first.verdicts))).rejects.toThrow('审批不指向当前候选版本')
    await expect(compose(registry, shots, final, approve(final.verdicts))).resolves.toMatchObject({ renderId: 'A-render-1' })
  })

  it('断言能发现缺镜、多重做、重复合成、顺序错误与放行硬错误候选', () => {
    const shotList = video.inputs.shotListA
    const passing = shotList.shots.map((shot) => ({ shotId: shot.shotId, index: shot.index, status: 'pass' as const, attempts: 1, releasedCandidateId: `${shot.shotId}#c1`, reason: null }))
    const render = { productId: 'A', renderId: 'A-render-1', order: shotList.shots.map((shot) => shot.shotId) }
    const good: video.VideoOutcome = { shotList, verdicts: passing, composeCalls: 1, render, released: [] }
    expect(video.assertOutcome(good, [])).toEqual([])

    const withHardError: video.Candidate = {
      shotId: 'A-s1',
      index: 1,
      productId: 'A',
      productRef: 'product:A',
      characterRef: 'character:小林',
      candidateId: 'A-s1#late',
      hardErrors: ['black_frame']
    }
    const cases: Array<[Partial<video.VideoOutcome>, string[]]> = [
      [{ verdicts: passing.slice(1) }, ['A-s1']],
      [{ verdicts: passing.map((verdict, i) => (i === 4 ? { ...verdict, attempts: 2 } : verdict)) }, ['A-s5']],
      [{ composeCalls: 2 }, ['合成次数为 2']],
      [{ render: { ...render, order: [...render.order].reverse() } }, ['成片顺序错误']],
      [{ released: [withHardError] }, ['放行了带硬错误的候选']]
    ]
    for (const [patch, fragments] of cases) {
      const problems = video.assertOutcome({ ...good, ...patch }, ['B-s2'])
      expect(problems, JSON.stringify(patch)).toHaveLength(1)
      for (const fragment of fragments) expect(problems[0]).toContain(fragment)
    }
  })
})

describe('互动小说夹具', () => {
  const parse = (registry: FixtureRegistry, book: novel.SourceBook) =>
    registry.invoke<novel.BookStructure>('book.parse@1.0.0', { source: book, limit: novel.inputs.chapterLimit }, undefined)
  const report = (registry: FixtureRegistry, graph: StoryGraph) => registry.invoke<novel.StoryReport>('story.validate@1.0.0', { graph }, undefined)
  const pack = (registry: FixtureRegistry, graph: StoryGraph, review: novel.StoryReport) =>
    registry.invoke<novel.StoryPackage>('story.compile@1.0.0', { graph, report: review }, undefined)
  const broken = { bookId: 'book-alpha', chapterNumber: 2, branchId: 'b3', to: 'book-alpha:ending-x' } as const

  it('错误定位到书、章与分支；另一本可交付', async () => {
    const { registry } = createFixtureRegistry()
    const agents = novel.mockAgents({ danglingBranch: broken })
    const structure = await parse(registry, novel.inputs.alpha)
    expect(structure.chapters.map((chapter) => chapter.chapterId)).toEqual(['book-alpha:ch1', 'book-alpha:ch2', 'book-alpha:ch3'])

    const alpha = agents.structured_generation({ source: structure })
    const alphaReport = await report(registry, alpha)
    expect(alphaReport).toEqual({
      bookId: 'book-alpha',
      passed: false,
      issues: [
        {
          bookId: 'book-alpha',
          chapterId: 'book-alpha:ch2',
          nodeId: 'book-alpha:s2',
          branchId: 'b3',
          code: 'STORY_DEAD_END',
          message: '《book-alpha》章节 book-alpha:ch2 的分支 b3 指向不存在的场景「book-alpha:ending-x」'
        }
      ]
    })
    await expect(pack(registry, alpha, alphaReport)).rejects.toThrow('校验未通过')

    const beta = agents.structured_generation({ source: await parse(registry, novel.inputs.beta) })
    const betaReport = await report(registry, beta)
    expect(betaReport).toEqual({ bookId: 'book-beta', passed: true, issues: [] })
    expect(await pack(registry, beta, betaReport)).toMatchObject({
      bookId: 'book-beta',
      replayPath: ['book-beta:s1', 'book-beta:s2', 'book-beta:s3', 'book-beta:end-good']
    })
  })

  it('修复后只改这一章，并有回放路径', async () => {
    const { registry } = createFixtureRegistry()
    const source = await parse(registry, novel.inputs.alpha)
    const before = novel.sceneDigests(novel.mockAgents({ danglingBranch: broken }).structured_generation({ source }))
    const fixed = novel.mockAgents().structured_generation({ source })
    const after = novel.sceneDigests(fixed)

    expect([...after].filter(([id, digest]) => before.get(id) !== digest).map(([id]) => id)).toEqual(['book-alpha:s2'])
    expect(storyGraphIssues(fixed)).toEqual([])
    const path = novel.replayPath(fixed)
    expect(path[0]).toBe('book-alpha:s1')
    expect(path.at(-1)).toBe('book-alpha:end-good')
  })

  it('重跑清单包含关联场景，无跨书串用', async () => {
    const { registry } = createFixtureRegistry()
    const alpha = novel.mockAgents().structured_generation({ source: await parse(registry, novel.inputs.alpha) })
    const beta = novel.mockAgents().structured_generation({ source: await parse(registry, novel.inputs.beta) })

    // 第二章写入 trust，第三章的分支依赖它：两章的场景（含第二章的结局）都进清单，第一章不受影响
    expect(novel.planRerun(alpha, ['book-alpha:ch2'])).toEqual(['book-alpha:s2', 'book-alpha:s3', 'book-alpha:end-a', 'book-alpha:end-b'])
    // 只改第三章时不回溯第二章
    expect(novel.planRerun(alpha, ['book-alpha:ch3'])).toEqual(['book-alpha:s3', 'book-alpha:end-good', 'book-alpha:end-bad'])
    // 两本书章节号相同，但章节 ID 与场景 ID 都带书名
    expect(novel.planRerun(beta, ['book-alpha:ch2'])).toEqual([])
    expect(novel.planRerun(alpha, ['book-beta:ch2'])).toEqual([])
    expect(novel.planRerun(beta, ['book-beta:ch2'])).toEqual(['book-beta:s2', 'book-beta:s3', 'book-beta:end-a', 'book-beta:end-b'])
  })
})

describe('市场调研夹具', () => {
  it('保留证据定位，重复来源不重复计数，冲突结论标为待核实', () => {
    const agents = research.mockAgents()
    const { facts } = agents.evidence_citation({ sources: research.inputs.sources })
    expect(facts.flatMap((fact) => fact.evidence).map((evidence) => evidence.locator)).toEqual([
      'doc-a#p1', 'doc-a#p2', 'doc-a-copy#p1', 'doc-a-copy#p2', 'doc-c#p1'
    ])

    const { review, openConflicts } = agents.fact_checking({ facts })
    expect(review).toEqual([
      {
        claim: '复购率',
        sourceCount: 2,
        values: ['31%', '38%'],
        status: 'pending_verification',
        evidence: [
          { sourceId: 'doc-a', locator: 'doc-a#p1', contentHash: 'sha-1' },
          { sourceId: 'doc-a-copy', locator: 'doc-a-copy#p1', contentHash: 'sha-1' },
          { sourceId: 'doc-c', locator: 'doc-c#p1', contentHash: 'sha-3' }
        ]
      },
      {
        claim: '新增来源',
        sourceCount: 1,
        values: ['短视频占一半'],
        status: 'verified',
        evidence: [
          { sourceId: 'doc-a', locator: 'doc-a#p2', contentHash: 'sha-1' },
          { sourceId: 'doc-a-copy', locator: 'doc-a-copy#p2', contentHash: 'sha-1' }
        ]
      }
    ])
    expect(openConflicts).toBe(1)
    expect(research.assertReview(review)).toEqual([])
    expect(research.assertReview([{ ...review[0], status: 'verified' }])).toEqual(['结论「复购率」取值相互矛盾，却没有标为待核实'])
    expect(research.assertReview([{ ...review[1], sourceCount: 2 }])).toEqual(['结论「新增来源」的来源数没有按内容去重'])
    expect(research.assertReview([{ ...review[1], evidence: [] }])).toEqual(['结论「新增来源」丢失了证据定位'])
  })

  it('不依赖媒体、镜头或表格', () => {
    const kits = loadFixtureKits(WORKFLOW_KIT_FIXTURE_DIR)
    expect([...schemaRefs(kits.marketResearch)]).toEqual(['research.sources.v1', 'research.facts.v1', 'research.review.v1'])
    expect(schemaRefs(kits.marketResearch).size).toBe(3)
    const all = [...schemaRefs(kits.ecommerceVideo), ...schemaRefs(kits.interactiveNovel)]
    for (const ref of schemaRefs(kits.marketResearch)) expect(all).not.toContain(ref)
    expect(kits.marketResearch.steps.every((step) => step.type === 'agent')).toBe(true)
  })
})

describe('通用执行层没有领域判断', () => {
  it('WK01（静态部分）：共享层源码不出现任何一组夹具的领域名', () => {
    for (const file of ['kit-contract.ts', 'executor-registry.ts', 'artifact-scope.ts']) {
      const source = readFileSync(join(process.cwd(), 'src', 'shared', 'workflow', file), 'utf8')
      expect(source, file).not.toMatch(/video\.|story\.|book\.|research\.|shot|小说|镜头|调研/)
    }
  })
})

describe('AT31 · 历史样本只读盘点', () => {
  it('原件保持只读，盘点数字与登记一致；内嵌脚本只计数', () => {
    expect(inventoryLoomKit(LOOMKIT_ORIGINAL_PATH)).toEqual({
      sha256: LOOMKIT_ORIGINAL_SHA256,
      protocol: 'loomkit/v2',
      templateVersion: '3.0.1',
      nodes: 10,
      edges: 24,
      portBindings: 17,
      specDigests: 9,
      steps: 34,
      embeddedScriptSteps: 23
    })
  })

  it('盘点代码不加载脚本：只把文件当 JSON 数据读取', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'utility', '__tests__', 'helpers', 'loomkit-inventory.ts'), 'utf8')
    expect(source).not.toMatch(/child_process|node:vm|worker_threads|\beval\(|new Function|import\(/)
  })

  it('原件被改动时盘点拒绝', async () => {
    await withTempDir('loomkit-tampered-', async (dir) => {
      const file = join(dir, 'ecom-viral-v2.loomkit')
      const original = readFileSync(LOOMKIT_ORIGINAL_PATH, 'utf8')
      writeFileSync(file, original.replace('"version": "3.0.1"', '"version": "3.0.2"'))
      expect(() => inventoryLoomKit(file)).toThrow('摘要不一致')
    })
  })

  it('移走原件后仍能加载新定义并跑通等价场景；新图不需要满足历史拓扑', async () => {
    await withTempDir('workflow-kit-without-original-', async (dir) => {
      // 拷到不存在的目标路径，内容直接落在 root 下，不依赖 cp 对已存在目录的处理方式
      const root = join(dir, 'workflow-kit')
      cpSync(WORKFLOW_KIT_FIXTURE_DIR, root, { recursive: true })
      const original = join(root, 'loomkit', LOOMKIT_ORIGINAL_NAME)
      chmodSync(original, 0o644)
      rmSync(original)
      expect(existsSync(original)).toBe(false)
      expect(existsSync(join(root, 'kits', KIT_FILES.ecommerceVideo))).toBe(true)

      const { registry, video: mocks } = createFixtureRegistry({ softFailFirst: ['B-s2'] })
      const kits = loadFixtureKits(root, registry)
      expect(Object.keys(kits)).toEqual(['ecommerceVideo', 'interactiveNovel', 'marketResearch'])
      // 历史样本是 10 个节点，新图 5 步、3 步、2 步，数量不需要对齐
      expect(Object.values(kits).map((kit) => kit.steps.length)).toEqual([5, 4, 2])

      // 等价场景：十镜全覆盖、只重做第二镜、按序合成一次
      const agents = video.mockAgents()
      const outcomes: video.VideoOutcome[] = []
      for (const [product, shotList] of [
        [video.inputs.productA, video.inputs.shotListA],
        [video.inputs.productB, video.inputs.shotListB]
      ] as const) {
        const shots = await plan(registry, product, shotList)
        const candidates = agents.video_generation({ shots }).candidates
        const first = await qc(registry, candidates)
        const redoShot = shots.shots.find((shot) => shot.shotId === 'B-s2')
        const final = first.passed || !redoShot ? first : await qc(registry, [...candidates, redoCandidate(redoShot)])
        const render = await compose(registry, shots, final, approve(final.verdicts))
        outcomes.push({ shotList, verdicts: final.verdicts, composeCalls: mocks.composeCalls()[product.productId], render, released: [] })
      }
      expect(video.assertOutcome(outcomes[0], [])).toEqual([])
      expect(video.assertOutcome(outcomes[1], ['B-s2'])).toEqual([])
    })
  })
})
