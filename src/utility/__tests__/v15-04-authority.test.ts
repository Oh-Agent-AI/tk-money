/**
 * V1.5-04 · WK02：试算后撤销某个工具的授权，实际调用被拒绝，无关条目继续推进，
 * 且绝不自动切换到未批准的执行者或版本（Workflow Kit V0.1 §5「平权与委派」、§7 WK02）。
 * 授权引用在运行时重新验证：确认快照不延长有效期。
 */
import { describe, expect, it } from 'vitest'
import type { ExecutorDescriptor } from '../../shared/workflow/kit-contract'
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

describe('WK02 · 试算后撤权：实际调用被拒，无关条目继续，不自动切换', () => {
  it('撤销质检工具的授权后视频条目被阻断；小说与调研条目在同一项目里照常完成', async () => {
    // 未批准的旧版本作为诱饵登记：任何「改用其他版本」的行为都会被观察到
    const fixture = createRunFixture()
    const baitCalls: string[] = []
    const bait: ExecutorDescriptor = {
      id: 'shot.qc',
      version: '0.9.0',
      inputs: { candidates: 'video.candidates.v1' },
      outputs: { verdicts: 'video.qc.v1', passed: 'boolean' },
      effect: 'pure',
      capabilities: ['shot_qc'],
      replay: 'safe'
    }
    expect(
      fixture.registry.register(bait, () => {
        baitCalls.push('invoked')
        return {}
      })
    ).toBe('registered')

    // 先试算并确认（确认摘要绑定了 shot.qc@1.0.0），再撤销授权：快照不延长有效期
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), [videoItems()[0]], RUN_DEFAULTS)
    fixture.grant.revokeExecutor('shot.qc@1.0.0')
    const assoc = fixture.coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'wk02-video',
      kit: videoKitAt(),
      confirmed,
      items: [videoItems()[0]],
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal
    })
    await waitQuiet(fixture, assoc.runId)
    const blocked = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(blocked.state).toBe('failed')
    expect(blocked.error).toContain('AUTHORITY_REVOKED')
    expect(blocked.error).toContain('shot.qc@1.0.0')
    expect(blocked.error).toContain('不会自动改用其他版本')
    // 诱饵从未被调用：没有静默降级
    expect(baitCalls).toEqual([])
    // 阻断恰好发生在被撤权的工具上：它上游的生成委派照常发生，下游的合成没有执行
    expect(fixture.mock.requests.filter((entry) => entry.request.requires[0] === 'video_generation')).toHaveLength(1)
    // 合成从未发生：计量费用没有支出
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    // 同一项目、同一协调者：无关条目继续推进
    const novelRun = startConfirmedRun(fixture, novelKitAt(), novelItems, 'wk02-novel')
    await waitQuiet(fixture, novelRun.assoc.runId)
    expect(fixture.coordinator.itemState(novelRun.assoc.runId, 'book-beta').state).toBe('completed')
    const researchRun = startConfirmedRun(fixture, researchKitAt(), researchItems, 'wk02-research')
    await waitQuiet(fixture, researchRun.assoc.runId)
    expect(fixture.coordinator.itemState(researchRun.assoc.runId, 'batch-1').state).toBe('completed')
  })

  it('撤掉 agent 能力的授权时，委派请求同样被运行时核验拒绝', async () => {
    const fixture = createRunFixture()
    fixture.grant.revokeCapability('video_generation')
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'wk02-capability')
    await waitQuiet(fixture, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('failed')
    expect(item.error).toContain('AUTHORITY_REVOKED')
    expect(item.error).toContain('video_generation')
    expect(fixture.mock.requests).toHaveLength(0)
  })
})
