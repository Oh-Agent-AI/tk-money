/**
 * V1.5-04 · AT32 + WK01（运行入口）。
 * WK01：三组跨领域夹具与一个新增领域走同一个运行入口，通用层不出现领域判断；
 * AT32：两份各十镜的素材，A 的第三镜待审、B 的第二镜首次质检失败——
 * 其余镜头能完成，其他 Task 可派发，分组无串片，恢复后按序合成一次；
 * 长图登记后立即返回运行关联，等待期间调度槽空闲（Workflow Kit V0.1 §5.4、§6、§7 WK01）。
 */
import { describe, expect, it } from 'vitest'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import type { ExecutorDescriptor, WorkflowKit } from '../../shared/workflow/kit-contract'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import * as novel from './fixtures/workflow-kit/interactive-novel'
import * as research from './fixtures/workflow-kit/market-research'
import {
  RUN_DEFAULTS,
  createRunFixture,
  novelItems,
  novelKitAt,
  planAndConfirm,
  researchItems,
  researchKitAt,
  startConfirmedRun,
  videoApprove,
  videoVerdictsOf,
  videoCandidateDigest,
  videoItems,
  videoKitAt
} from './helpers/workflow-run-fixture'

const waitQuiet = async (
  fixture: ReturnType<typeof createRunFixture>,
  runId: string
): Promise<void> => {
  await fixture.coordinator.waitUntilQuiescent(runId)
}

describe('WK01 · 三组夹具与新增领域走同一个运行入口', () => {
  it('市场调研夹具经运行入口完成：证据保留、重复来源去重、冲突标待核实', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, researchKitAt(), researchItems, 'wk01-research')
    await waitQuiet(fixture, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'batch-1')
    expect(item.state).toBe('completed')
    const review = item.outputs?.review as research.ClaimReview[]
    expect(review).toHaveLength(2)
    expect(review.find((entry) => entry.claim === '复购率')?.status).toBe('pending_verification')
    expect(review.find((entry) => entry.claim === '新增来源')?.status).toBe('verified')
    expect(research.assertReview(review)).toEqual([])
    // 调研夹具没有工具步骤：执行器调用次数为零，全部经执行端口委派
    expect(fixture.registry.invocations).toBe(0)
    expect(fixture.mock.requests.length).toBeGreaterThan(0)
    // 委派方式三：Kit 省略 runtime、只写 requires，请求里不带 runtime，由宿主按能力自动选择
    const extractRequest = fixture.mock.requests.find((entry) => entry.request.nodeId === 'extract')
    expect(extractRequest?.request.runtime).toBeUndefined()
    expect(extractRequest?.request.requires).toEqual(['evidence_citation'])
    expect(extractRequest?.request.outputs).toEqual({ facts: 'research.facts.v1' })
  })

  it('互动小说夹具：一本待处理时另一本照常交付，条目互不串用', async () => {
    const fixture = createRunFixture({ novelFault: { danglingBranch: { bookId: 'book-alpha', chapterNumber: 2, branchId: 'b3', to: 'book-alpha:ending-x' } } })
    const { assoc } = startConfirmedRun(fixture, novelKitAt(), novelItems, 'wk01-novel')
    await waitQuiet(fixture, assoc.runId)
    const alpha = fixture.coordinator.itemState(assoc.runId, 'book-alpha')
    const beta = fixture.coordinator.itemState(assoc.runId, 'book-beta')
    expect(alpha.state).toBe('needs_review')
    expect(alpha.gaps?.join('、')).toContain('preview')
    expect(alpha.gaps?.join('、')).toContain('pack')
    expect(beta.state).toBe('completed')
    const preview = beta.outputs?.preview as novel.StoryPackage
    expect(preview.bookId).toBe('book-beta')
    expect(preview.replayPath.at(-1)).toBe('book-beta:end-good')
    // 错误定位在另一本的校验报告里，没有跨书串用
    const alphaReport = alpha.outputs?.report as novel.StoryReport
    expect(alphaReport.passed).toBe(false)
    expect(alphaReport.issues[0]).toMatchObject({ bookId: 'book-alpha', chapterId: 'book-alpha:ch2', branchId: 'b3' })
  })

  it('电商视频夹具（无故障）：质检通过后停在人工确认，批准后按序合成一次', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'wk01-video', { candidateDigest: videoCandidateDigest })
    await waitQuiet(fixture, assoc.runId)
    const waiting = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(waiting.state).toBe('waiting_review')
    expect(waiting.pendingReview?.stepId).toBe('screen')
    expect(waiting.pendingReview?.actions).toEqual(['approve', 'reject'])
    const decision = videoApprove(waiting.outputs?.verdicts as video.Verdict[])
    const outcome = fixture.coordinator.submitDecision(assoc.runId, 'A', decision)
    expect(outcome.status).toBe('accepted')
    await waitQuiet(fixture, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    expect(done.outputs?.video).toMatchObject({ productId: 'A', renderId: 'A-render-1' })
    expect((done.outputs?.video as video.VideoRender).order).toEqual(video.inputs.shotListA.shots.map((shot) => shot.shotId))
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    expect(done.artifactRefs?.map((ref) => ref.schema)).toEqual(['video.render.v1', 'video.qc.v1'])
  })

  it('新增一种领域只提供执行器、能力、模板与测试数据，通用层零改动', async () => {
    const fixture = createRunFixture({ extraGrant: { executors: ['text.compose@1.0.0'], capabilities: ['polish'] } })
    const textTool: ExecutorDescriptor = {
      id: 'text.compose',
      version: '1.0.0',
      inputs: { greeting: 'string' },
      outputs: { line: 'string' },
      effect: 'pure',
      capabilities: ['text_composing'],
      replay: 'safe'
    }
    expect(fixture.registry.register(textTool, (input) => `${(input as { greeting: string }).greeting}（模板拼装）`)).toBe('registered')
    fixture.mock.onCapability('polish', (input) => `润色后的问候：${(input as { line: string }).line}`)
    const runtimeA = RUNTIME_PROVIDER_IDS[0]
    const runtimeB = RUNTIME_PROVIDER_IDS[1]
    const buildKit = (runtime: unknown): WorkflowKit => ({
      id: 'hello-pipeline',
      version: '0.1.0',
      inputs: { greeting: 'string' },
      steps: [
        { id: 'line', type: 'tool', use: 'text.compose@1.0.0', in: { greeting: '$input.greeting' }, out: { line: 'string' } },
        {
          id: 'polish',
          type: 'agent',
          goal: '润色拼装出的问候语',
          requires: ['polish'],
          in: { line: 'line.line' },
          out: { text: 'string' },
          runtime: runtime as never
        }
      ],
      outputs: { text: 'polish.text' },
      acceptance: { required: ['text'], mustPass: [] }
    })

    // 委派方式一：指定单个 Runtime
    const stringRuntimeKit = buildKit(runtimeA)
    const { assoc } = startConfirmedRun(fixture, stringRuntimeKit, [{ itemId: 'h1', input: { greeting: '你好' } }], 'wk01-hello-string')
    await waitQuiet(fixture, assoc.runId)
    expect(fixture.coordinator.itemState(assoc.runId, 'h1').state).toBe('completed')
    const stringRequest = fixture.mock.requests.find((entry) => entry.request.nodeId === 'polish')
    expect(stringRequest?.request.runtime).toBe(runtimeA)
    expect(stringRequest?.request.goal).toBe('润色拼装出的问候语')
    expect(fixture.coordinator.itemState(assoc.runId, 'h1').outputs?.text).toContain('你好')

    // 委派方式二：preferred + fallback 原样透传，选择不在图内发生
    const objectRuntimeKit = buildKit({ preferred: [runtimeA], fallback: [runtimeB] })
    const { assoc: assoc2 } = startConfirmedRun(fixture, objectRuntimeKit, [{ itemId: 'h2', input: { greeting: '早上好' } }], 'wk01-hello-object')
    await waitQuiet(fixture, assoc2.runId)
    expect(fixture.coordinator.itemState(assoc2.runId, 'h2').state).toBe('completed')
    const objectRequest = [...fixture.mock.requests].reverse().find((entry) => entry.request.nodeId === 'polish')
    expect(objectRequest?.request.runtime).toEqual({ preferred: [runtimeA], fallback: [runtimeB] })
  })
})

describe('AT32 · 两份各十镜素材：第三镜暂停、其余完成、其他任务可派发、恢复后按序合成一次', () => {
  it('A-s3 待审期间 B 全程可推进，调研任务在等待窗口内完成；恢复后两份各合成一次', async () => {
    const fixture = createRunFixture({
      executorFault: { softFailFirst: ['B-s2'] },
      agentFault: { hardErrors: { 'A-s3': [...video.HARD_ERRORS] }, candidatesPerShot: 3 }
    })
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, RUN_DEFAULTS)
    const events: string[] = []
    let slotBusy = false

    // 宿主调度：Task 只派发一次，长图登记后立即返回运行关联并释放调度槽
    const dispatch = (name: string): ReturnType<typeof fixture.coordinator.startRun> => {
      expect(slotBusy).toBe(false)
      slotBusy = true
      events.push(`dispatch:${name}`)
      const assoc = fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: `at32-${name}`,
        kit: videoKitAt(),
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal,
        candidateDigest: videoCandidateDigest
      })
      slotBusy = false
      events.push(`registered:${name}`)
      return assoc
    }
    const videoRun = dispatch('video-task')
    await waitQuiet(fixture, videoRun.runId)
    events.push('parked:video-task')

    const itemA = fixture.coordinator.itemState(videoRun.runId, 'A')
    const itemB = fixture.coordinator.itemState(videoRun.runId, 'B')
    // 汇总按冻结清单排序：A 在前、B 在后
    expect(fixture.coordinator.status(videoRun.runId).items.map((item) => item.itemId)).toEqual(['A', 'B'])
    // A：第三镜耗尽硬错误候选转待审，其余九镜的质检结论已完成并保存在条目输出里
    expect(itemA.state).toBe('needs_review')
    expect(itemA.gaps?.join('、')).toContain('video')
    const verdictsA = videoVerdictsOf(itemA.outputs?.verdicts)
    expect(verdictsA).toHaveLength(10)
    const stuck = verdictsA.find((verdict) => verdict.shotId === 'A-s3')
    expect(stuck).toMatchObject({ status: 'hard_fail', attempts: 1, releasedCandidateId: null })
    for (const hardError of video.HARD_ERRORS) expect(stuck?.reason).toContain(hardError)
    expect(verdictsA.filter((verdict) => verdict.status === 'pass')).toHaveLength(9)
    // B：第二镜首次质检可返工，其余九镜通过
    expect(itemB.state).toBe('needs_review')
    const verdictsB = videoVerdictsOf(itemB.outputs?.verdicts)
    expect(verdictsB.filter((verdict) => verdict.status !== 'pass').map((verdict) => verdict.shotId)).toEqual(['B-s2'])
    // 等待期间尚未合成
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    // 其他已就绪的任务在等待窗口内派发并完成，不占 A/B 的位置
    const researchFixture = planAndConfirm(fixture.registry, researchKitAt(), researchItems, RUN_DEFAULTS)
    expect(slotBusy).toBe(false)
    slotBusy = true
    events.push('dispatch:research-task')
    const researchRun = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'at32-research',
      kit: researchKitAt(),
      confirmed: researchFixture.confirmed,
      items: researchItems,
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal
    })
    await waitQuiet(fixture, researchRun.runId)
    slotBusy = false
    events.push('completed:research-task')
    expect(fixture.coordinator.itemState(researchRun.runId, 'batch-1').state).toBe('completed')
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    // 人工修复 A-s3 的素材来源后，派生修订重跑受影响的条目
    fixture.mock.setAgents({ video: video.mockAgents(), novel: novel.mockAgents(), research: research.mockAgents() })
    const rev2A = fixture.coordinator.deriveRun(videoRun.runId, 'at32-a-rev2')
    const rev2B = fixture.coordinator.deriveRun(videoRun.runId, 'at32-b-rev2')
    await waitQuiet(fixture, rev2A.runId)
    await waitQuiet(fixture, rev2B.runId)
    expect(rev2A.revision).toBe(2)
    expect(rev2B.revision).toBe(2)
    const waitingA = fixture.coordinator.itemState(rev2A.runId, 'A')
    const waitingB = fixture.coordinator.itemState(rev2B.runId, 'B')
    expect(waitingA.state).toBe('waiting_review')
    expect(waitingB.state).toBe('waiting_review')

    // 审批绑定当前候选：批准后各按序合成一次；只重做了各自的失败镜头
    const approveA = videoApprove(waitingA.outputs?.verdicts as video.Verdict[])
    const approveB = videoApprove(waitingB.outputs?.verdicts as video.Verdict[])
    expect(fixture.coordinator.submitDecision(rev2A.runId, 'A', approveA).status).toBe('accepted')
    expect(fixture.coordinator.submitDecision(rev2B.runId, 'B', approveB).status).toBe('accepted')
    await waitQuiet(fixture, rev2A.runId)
    await waitQuiet(fixture, rev2B.runId)
    events.push('resumed:video-task')

    const doneA = fixture.coordinator.itemState(rev2A.runId, 'A')
    const doneB = fixture.coordinator.itemState(rev2B.runId, 'B')
    expect(doneA.state).toBe('completed')
    expect(doneB.state).toBe('completed')
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1, B: 1 })

    const outcomeA: video.VideoOutcome = {
      shotList: video.inputs.shotListA,
      verdicts: videoVerdictsOf(doneA.outputs?.verdicts),
      composeCalls: fixture.videoMocks.composeCalls().A ?? 0,
      render: doneA.outputs?.video as video.VideoRender,
      released: []
    }
    const outcomeB: video.VideoOutcome = {
      shotList: video.inputs.shotListB,
      verdicts: videoVerdictsOf(doneB.outputs?.verdicts),
      composeCalls: fixture.videoMocks.composeCalls().B ?? 0,
      render: doneB.outputs?.video as video.VideoRender,
      released: []
    }
    expect(video.assertOutcome(outcomeA, ['A-s3'])).toEqual([])
    expect(video.assertOutcome(outcomeB, ['B-s2'])).toEqual([])
    // 分组无串片：两个条目的质检结论各自只含本组商品
    expect(outcomeA.verdicts.every((verdict) => verdict.shotId.startsWith('A-'))).toBe(true)
    expect(outcomeB.verdicts.every((verdict) => verdict.shotId.startsWith('B-'))).toBe(true)
    // 成片顺序与冻结清单一致
    expect(outcomeA.render?.order).toEqual(video.inputs.shotListA.shots.map((shot) => shot.shotId))
    expect(outcomeB.render?.order).toEqual(video.inputs.shotListB.shots.map((shot) => shot.shotId))
    // 调度事件顺序：登记 → 停靠 → 其他任务完成 → 恢复
    expect(events).toEqual([
      'dispatch:video-task',
      'registered:video-task',
      'parked:video-task',
      'dispatch:research-task',
      'completed:research-task',
      'resumed:video-task'
    ])
  })
})
