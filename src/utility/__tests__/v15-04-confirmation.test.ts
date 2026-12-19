/**
 * V1.5-04 · AT06：确认摘要 planHash 与启动快照。
 * 试算零副作用；模板、实际依赖、模型配置、输入版本、预算、目标六段任一变化都改变 planHash；
 * 试算后改变其中任何一项，旧的 planHash 不能启动；已启动运行用的是启动时快照，不受后续变化影响。
 * 启动请求按（项目、requestId）去重（Workflow Kit V0.1 §5.2、§5.3）。
 */
import { describe, expect, it } from 'vitest'
import { PlanHashMismatchError, confirmPlan, planRun } from '../workflow/confirmation'
import { compileKit } from '../workflow/compile'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import {
  createRunFixture,
  planAndConfirm,
  videoCandidateDigest,
  videoItems,
  videoKitAt
} from './helpers/workflow-run-fixture'

const waitQuiet = async (fixture: Awaited<ReturnType<typeof createRunFixture>>, runId: string) => {
  await fixture.coordinator.waitUntilQuiescent(runId)
}

describe('AT06 · 试算与确认摘要', () => {
  it('试算列出停靠点、计量操作与未知项，全程零副作用', () => {
    const fixture = createRunFixture()
    const items = videoItems()
    const outcome = compileKit(videoKitAt(), fixture.registry)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const trial = planRun({
      plan: outcome.plan,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      goal: '试算不触发调用'
    })
    expect(trial.inputRange).toEqual({ product: 'product.brief.v1', shotList: 'video.shotlist.v1' })
    expect(trial.maxExpansion).toBe(2)
    expect(trial.requiredCapabilities).toEqual(['video_generation'])
    expect(trial.executors).toEqual(['shot.plan@1.0.0', 'shot.qc@1.0.0', 'video.compose@1.0.0'])
    // 计量工具（合成）与 agent 委派（生成，要调用模型）都是付费操作，费用在模拟层都不可估算
    expect(trial.meteredOps).toEqual(['compose', 'generate'])
    expect(trial.humanDocks).toEqual([{ stepId: 'screen', actions: ['approve', 'reject'] }])
    expect(trial.unknowns).toEqual([
      '步骤 compose 的费用未知，等待明确额度',
      'agent 步骤 generate 的委派费用未知，等待明确额度'
    ])
    expect(fixture.registry.invocations).toBe(0)
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('六段绑定任一变化都改变 planHash，可以定位到具体段', () => {
    const fixture = createRunFixture()
    const kit = videoKitAt()
    const items = videoItems()
    const base = planAndConfirm(fixture.registry, kit, items)
    const recompute = (over: { kit?: typeof kit; items?: typeof items; modelConfig?: unknown; budget?: unknown; goal?: string }) => {
      const outcome = compileKit(over.kit ?? kit, fixture.registry)
      if (!outcome.ok) throw new Error('夹具应当通过校验')
      return planRun({
        plan: outcome.plan,
        items: over.items ?? items,
        modelConfig: over.modelConfig ?? { model: 'mock-generation-v1' },
        budget: over.budget ?? { limit: 1000 },
        goal: over.goal ?? '按既定方法完成本批条目'
      })
    }
    expect(recompute({}).planHash).toBe(base.confirmed.planHash)
    for (const changed of [
      { modelConfig: { model: 'mock-generation-v2' } },
      { budget: { limit: 2000 } },
      { goal: '换了目标' },
      { items: [{ itemId: 'A', input: { product: { ...video.inputs.productA, title: '新版保温杯' }, shotList: video.inputs.shotListA } }] }
    ]) {
      const trial = recompute(changed)
      expect(trial.planHash, JSON.stringify(Object.keys(changed))).not.toBe(base.confirmed.planHash)
      const verdict = confirmPlan(trial)
      expect(verdict.planHash).toBe(trial.planHash)
    }
    // 模板变化：步骤目标改变
    const templateChanged = JSON.parse(JSON.stringify(kit)) as typeof kit
    ;(templateChanged.steps[1] as unknown as { goal: string }).goal = '换一种生成方式'
    expect(recompute({ kit: templateChanged }).planHash).not.toBe(base.confirmed.planHash)
    // 实际依赖变化：同一工具的新版本注册后，引用它的模板依赖段随之变化
    const dependencyChanged = JSON.parse(JSON.stringify(kit)) as typeof kit
    ;(dependencyChanged.steps[0] as unknown as { use: string }).use = 'shot.plan@1.1.0'
    const blocked = compileKit(dependencyChanged, fixture.registry)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.issues.map((issue) => `${issue.code}@${issue.path}`)).toEqual(['VERSION_UNKNOWN@steps.0.use'])
    }
    const upgraded = createRunFixture({ extraGrant: { executors: ['shot.plan@1.1.0'] } })
    upgraded.registry.register(
      {
        id: 'shot.plan',
        version: '1.1.0',
        inputs: { product: 'product.brief.v1', shotList: 'video.shotlist.v1' },
        outputs: { shots: 'video.shots.v1' },
        effect: 'pure',
        capabilities: ['shot_planning'],
        replay: 'safe'
      },
      (input) => input
    )
    const outcome = compileKit(dependencyChanged, upgraded.registry)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const trial = planRun({ plan: outcome.plan, items, modelConfig: { model: 'mock-generation-v1' }, budget: { limit: 1000 }, goal: '按既定方法完成本批条目' })
    expect(trial.executors).toContain('shot.plan@1.1.0')
    expect(trial.planHash).not.toBe(base.confirmed.planHash)
    expect(trial.sections.dependencies).not.toBe(base.confirmed.sections.dependencies)
  })

  it('试算后改变模型配置，旧的 planHash 不能启动', async () => {
    const fixture = createRunFixture()
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items, { modelConfig: { model: 'mock-generation-v1' } })
    // 换了模型配置之后，用旧确认摘要启动被逐段拒绝
    expect(() =>
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'req-m2',
        kit: videoKitAt(),
        confirmed,
        items,
        modelConfig: { model: 'mock-generation-v2' },
        candidateDigest: videoCandidateDigest
      })
    ).toThrow(PlanHashMismatchError)
    try {
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'req-m2b',
        kit: videoKitAt(),
        confirmed,
        items,
        modelConfig: { model: 'mock-generation-v2' },
        candidateDigest: videoCandidateDigest
      })
    } catch (error) {
      expect((error as PlanHashMismatchError).verification.section).toBe('modelConfig')
    }
    // 输入版本变化同理
    const mutatedItems = videoItems()
    ;(mutatedItems[0].input.product as { title: string }).title = '途中被改过的标题'
    try {
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'req-input',
        kit: videoKitAt(),
        confirmed,
        items: mutatedItems,
        modelConfig: { model: 'mock-generation-v1' },
        budget: { limit: 1000 },
        goal: '按既定方法完成本批条目',
        candidateDigest: videoCandidateDigest
      })
    } catch (error) {
      expect((error as PlanHashMismatchError).verification.section).toBe('inputs')
    }
    expect(fixture.registry.invocations).toBe(0)
  })

  it('已启动的运行使用启动时快照：之后改动输入与配置都不影响它，也不影响派生的修订', async () => {
    const fixture = createRunFixture()
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items)
    const association = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'req-snap',
      kit: videoKitAt(),
      confirmed,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      goal: '按既定方法完成本批条目',
      candidateDigest: videoCandidateDigest
    })
    const runId = association.runId
    await waitQuiet(fixture, runId)
    expect(fixture.coordinator.itemState(runId, 'A').state).toBe('waiting_review')

    // 启动后从外部改动调用方的输入对象与配置：已启动快照不受影响
    ;(items[0].input.product as { title: string }).title = '启动后被改掉的标题'
    const derived = fixture.coordinator.deriveRun(runId, 'req-snap-rev2')
    expect(derived.revision).toBe(2)
    expect(derived.parentRunId).toBe(runId)
    await waitQuiet(fixture, derived.runId)
    const item = fixture.coordinator.itemState(derived.runId, 'A')
    expect(item.state).toBe('waiting_review')
    // 派生运行的 planHash 与确认摘要一致：快照没有变化
    expect(derived.planHash).toBe(confirmed.planHash)

    // 同样的改动走一次全新启动：输入段失配，被拒绝
    expect(() =>
      fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'req-after-mutation',
        kit: videoKitAt(),
        confirmed,
        items,
        modelConfig: { model: 'mock-generation-v1' },
        budget: { limit: 1000 },
        goal: '按既定方法完成本批条目',
        candidateDigest: videoCandidateDigest
      })
    ).toThrow(PlanHashMismatchError)
    // 原运行的确认摘要与等待状态保持原样
    expect(fixture.coordinator.status(runId).revision).toBe(1)
    expect(fixture.coordinator.itemState(runId, 'A').state).toBe('waiting_review')
    expect(fixture.coordinator.itemState(runId, 'A').pendingReview?.candidateDigest).toBe(
      fixture.coordinator.itemState(derived.runId, 'A').pendingReview?.candidateDigest
    )
  })

  it('启动请求按（项目、requestId）去重：重复请求返回同一运行，不启动第二份图', async () => {
    const fixture = createRunFixture()
    const items = videoItems()
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items)
    const first = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'same-request',
      kit: videoKitAt(),
      confirmed,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      goal: '按既定方法完成本批条目',
      candidateDigest: videoCandidateDigest
    })
    const second = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'same-request',
      kit: videoKitAt(),
      confirmed,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      goal: '按既定方法完成本批条目',
      candidateDigest: videoCandidateDigest
    })
    expect(second.status).toBe('deduplicated')
    expect(second.runId).toBe(first.runId)
    await waitQuiet(fixture, first.runId)
    // 每个条目只推进了一次
    for (const item of fixture.coordinator.status(first.runId).items) {
      expect(item.drives).toBe(1)
    }
    // 其他 requestId 不受去重影响
    const other = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'other-request',
      kit: videoKitAt(),
      confirmed,
      items,
      modelConfig: { model: 'mock-generation-v1' },
      budget: { limit: 1000 },
      goal: '按既定方法完成本批条目',
      candidateDigest: videoCandidateDigest
    })
    expect(other.status).toBe('started')
    expect(other.runId).not.toBe(first.runId)
    await waitQuiet(fixture, other.runId)
    await waitQuiet(fixture, other.runId)
  })
})
