/**
 * V1.5-04 · WK03：审批绑定当前候选与修订号。
 * 返工后提交旧候选的审批必须被拒绝；对同一新候选重复确认只能推进一次
 * （Workflow Kit V0.1 §5「等待与重放」、§7 WK03）。
 */
import { describe, expect, it } from 'vitest'
import type { ExecutorDescriptor, WorkflowKit } from '../../shared/workflow/kit-contract'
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

  it('同一候选先后经过两个审批停靠点：第二个停靠点的决定不算重复，同一停靠点重复提交才是重复', async () => {
    const fixture = createRunFixture({ extraGrant: { executors: ['text.echo@1.0.0'] } })
    const echo: ExecutorDescriptor = {
      id: 'text.echo',
      version: '1.0.0',
      inputs: { note: 'string' },
      outputs: { text: 'string' },
      effect: 'pure',
      capabilities: ['text_echo'],
      replay: 'safe'
    }
    expect(fixture.registry.register(echo, (input) => String((input as { note: string }).note))).toBe('registered')
    const kit: WorkflowKit = {
      id: 'two-docks',
      version: '0.1.0',
      inputs: { note: 'string' },
      steps: [
        { id: 'echo', type: 'tool', use: 'text.echo@1.0.0', in: { note: '$input.note' }, out: { text: 'string' } },
        { id: 'first-review', type: 'review', candidate: 'echo.text', actions: ['approve', 'reject'], in: {}, out: { decision: 'review.decision.v1' } },
        // 第二个停靠点把第一个的决定作为输入，保证两者先后发生，而不是同时等待
        {
          id: 'second-review',
          type: 'review',
          candidate: 'echo.text',
          actions: ['approve', 'reject'],
          in: { prior: 'first-review.decision' },
          out: { decision: 'review.decision.v1' }
        }
      ],
      outputs: { text: 'echo.text', first: 'first-review.decision', second: 'second-review.decision' },
      acceptance: { required: ['text', 'first', 'second'], mustPass: [] }
    }
    const { assoc } = startConfirmedRun(fixture, kit, [{ itemId: 'doc-1', input: { note: '同一份候选内容' } }], 'wk03-two-docks')
    await waitQuiet(fixture, assoc.runId)
    const first = fixture.coordinator.itemState(assoc.runId, 'doc-1')
    expect(first.state).toBe('waiting_review')
    expect(first.pendingReview?.stepId).toBe('first-review')
    const digest = first.pendingReview?.candidateDigest ?? ''
    const approve = { action: 'approve', digest, payload: { action: 'approve' } }

    expect(fixture.coordinator.submitDecision(assoc.runId, 'doc-1', approve)).toMatchObject({ status: 'accepted', applied: true })
    await waitQuiet(fixture, assoc.runId)
    const second = fixture.coordinator.itemState(assoc.runId, 'doc-1')
    expect(second.state).toBe('waiting_review')
    expect(second.pendingReview?.stepId).toBe('second-review')
    // 候选没变，摘要相同：这是另一个停靠点的新决定，不能被第一个停靠点的去重记录挡住
    expect(second.pendingReview?.candidateDigest).toBe(digest)
    expect(fixture.coordinator.submitDecision(assoc.runId, 'doc-1', approve)).toMatchObject({ status: 'accepted', applied: true })
    await waitQuiet(fixture, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'doc-1')
    expect(done.state).toBe('completed')
    expect(done.outputs).toMatchObject({
      text: '同一份候选内容',
      first: { action: 'approve' },
      second: { action: 'approve' }
    })

    // 两个停靠点都过完再提交：没有可推进的审批，也不重复应用
    expect(fixture.coordinator.submitDecision(assoc.runId, 'doc-1', approve)).toMatchObject({ status: 'duplicate', applied: false })
  })
})
