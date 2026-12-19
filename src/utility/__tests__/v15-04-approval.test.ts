/**
 * V1.5-04 · WK03：审批绑定当前候选与修订号。
 * 返工后提交旧候选的审批必须被拒绝；对同一新候选重复确认只能推进一次
 * （Workflow Kit V0.1 §5「等待与重放」、§7 WK03）。
 */
import { describe, expect, it } from 'vitest'
import * as novel from './fixtures/workflow-kit/interactive-novel'
import * as research from './fixtures/workflow-kit/market-research'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import {
  createRunFixture,
  startConfirmedRun,
  videoApprove,
  videoCandidateDigest,
  videoItems,
  videoKitAt,
  videoVerdictsOf
} from './helpers/workflow-run-fixture'

const waitQuiet = async (fixture: ReturnType<typeof createRunFixture>, runId: string): Promise<void> => {
  await fixture.coordinator.waitUntilQuiescent(runId)
}

describe('WK03 · 审批绑定当前候选与修订号', () => {
  it('返工后提交旧候选的审批被拒绝；同一新候选重复确认只推进一次', async () => {
    // 修订 1：A 的第三镜三个候选都带硬错误，耗尽后转待审（整支条目待处理，没有审批停靠点）
    const fixture = createRunFixture({
      agentFault: { hardErrors: { 'A-s3': [...video.HARD_ERRORS] }, candidatesPerShot: 3 }
    })
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'wk03-rev1', {
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(fixture, assoc.runId)
    const rev1 = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(rev1.state).toBe('needs_review')
    const oldDigest = videoCandidateDigest(rev1.outputs?.verdicts)

    // 人工修复素材来源之后派生修订 2：质检全部通过，停在审批停靠点，候选集是新的
    fixture.mock.setAgents({ video: video.mockAgents(), novel: novel.mockAgents(), research: research.mockAgents() })
    const rev2 = fixture.coordinator.deriveRun(assoc.runId, 'wk03-rev2')
    await waitQuiet(fixture, rev2.runId)
    const waiting = fixture.coordinator.itemState(rev2.runId, 'A')
    expect(waiting.state).toBe('waiting_review')
    const newDigest = waiting.pendingReview?.candidateDigest
    expect(newDigest).toBeDefined()
    expect(newDigest).not.toBe(oldDigest)

    // 旧候选的审批被拒绝，运行保持在原停靠点
    const stale = fixture.coordinator.submitDecision(rev2.runId, 'A', videoApprove(rev1.outputs?.verdicts as video.QcReport))
    expect(stale).toMatchObject({ status: 'rejected', applied: false, reason: 'stale_candidate' })
    expect(fixture.coordinator.itemState(rev2.runId, 'A').state).toBe('waiting_review')
    expect(fixture.coordinator.itemState(rev2.runId, 'A').pendingReview?.candidateDigest).toBe(newDigest)

    // 正确绑定的新候选审批被接受；合成恰好一次
    const accepted = fixture.coordinator.submitDecision(rev2.runId, 'A', videoApprove(waiting.outputs?.verdicts as video.QcReport))
    expect(accepted).toMatchObject({ status: 'accepted', applied: true })
    await waitQuiet(fixture, rev2.runId)
    expect(fixture.coordinator.itemState(rev2.runId, 'A').state).toBe('completed')
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    const drivesAfterApply = fixture.coordinator.itemState(rev2.runId, 'A').drives

    // 同一新候选的重复确认：不再推进，条目保持在已完成状态
    const duplicate = fixture.coordinator.submitDecision(rev2.runId, 'A', videoApprove(waiting.outputs?.verdicts as video.QcReport))
    expect(duplicate).toMatchObject({ status: 'duplicate', applied: false })
    await waitQuiet(fixture, rev2.runId)
    expect(fixture.coordinator.itemState(rev2.runId, 'A').state).toBe('completed')
    expect(fixture.coordinator.itemState(rev2.runId, 'A').drives).toBe(drivesAfterApply)
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })

    // 修订 1 的快照保持原样：没有因为修订 2 的推进而被覆盖
    expect(fixture.coordinator.itemState(assoc.runId, 'A').state).toBe('needs_review')
    expect(videoCandidateDigest(fixture.coordinator.itemState(assoc.runId, 'A').outputs?.verdicts)).toBe(oldDigest)
  })
})
