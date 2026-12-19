/**
 * V1.5-04 · 停止与对账（Workflow Kit V0.1 §5 第三个边界）。
 *
 * 取消先停止新的派工：停在审批的条目直接结束，在途的条目在下一个步骤被拒后停下；
 * 已经开始的调用照常写回执，结果未明的调用保持待对账并对外可见，费用风险占用不被掩盖。
 * 取消后不重派；父运行有结果未明的调用时，也不能用派生修订绕过对账另起一笔。
 * 全部用模拟端口与夹具执行器，不涉及真实进程退出——宿主对后代进程的裁决留给 05/06。
 */
import { describe, expect, it } from 'vitest'
import type { AgentDelegationRequest, AgentDelegationResult, AdeExecutionPort } from '../workflow/ade-execution-port'
import { UnresolvedCallsError, type ReconcileResult } from '../workflow/receipts'
import { WorkflowRunCoordinator } from '../workflow/run'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import {
  RUN_DEFAULTS,
  createGrant,
  createRunFixture,
  planAndConfirm,
  startConfirmedRun,
  videoApprove,
  videoCandidateDigest,
  videoItems,
  videoKitAt
} from './helpers/workflow-run-fixture'

const waitQuiet = async (coordinator: WorkflowRunCoordinator, runId: string): Promise<void> => {
  await coordinator.waitUntilQuiescent(runId)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('停止与对账 · 取消先停止新的派工', () => {
  it('取消停在审批的条目：标记取消，不再接受决定，也不重派', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), videoItems(), 'cancel-parked', {
      candidateDigest: videoCandidateDigest
    })
    await waitQuiet(fixture.coordinator, assoc.runId)
    const waiting = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(waiting.state).toBe('waiting_review')
    const decision = videoApprove(waiting.outputs?.verdicts as video.QcReport)
    const delegations = fixture.mock.requests.length

    const status = fixture.coordinator.cancelRun(assoc.runId)
    expect(status.cancelled).toBe(true)
    expect(status.items.map((item) => [item.itemId, item.state])).toEqual([
      ['A', 'cancelled'],
      ['B', 'cancelled']
    ])
    expect(status.items.every((item) => item.pendingReview === undefined)).toBe(true)

    // 取消之后决定不再被接受，失败条目式的重试也被拒绝：没有任何自动或手动的重派
    expect(fixture.coordinator.submitDecision(assoc.runId, 'A', decision)).toMatchObject({
      status: 'rejected',
      applied: false,
      reason: 'run_cancelled'
    })
    expect(() => fixture.coordinator.retryItem(assoc.runId, 'A')).toThrow(/已取消/)
    await waitQuiet(fixture.coordinator, assoc.runId)
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    expect(fixture.mock.requests).toHaveLength(delegations)
    expect(fixture.coordinator.itemState(assoc.runId, 'A').state).toBe('cancelled')
  })

  it('取消时在途的委派照常写回执；之后的步骤不再开始，结果未明前不能派生修订', async () => {
    const fixture = createRunFixture()
    const started = deferred<void>()
    const gate = deferred<AgentDelegationResult>()
    let held: AgentDelegationRequest | null = null
    const port: AdeExecutionPort = {
      executeAgent(request) {
        if (request.requires[0] !== 'video_generation') return fixture.mock.port.executeAgent(request)
        held = request
        started.resolve()
        return gate.promise
      }
    }
    const coordinator = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: fixture.grant,
      port,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const items = [videoItems()[0]]
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), items)
    const assoc = coordinator.startRun({
      projectId: fixture.projectId,
      requestId: 'cancel-inflight',
      kit: videoKitAt(),
      confirmed,
      items,
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal,
      candidateDigest: videoCandidateDigest
    })

    // 委派已经发出、结果还没回来：意图已落定，回执还没有
    await started.promise
    expect(held).not.toBeNull()
    const cancelling = coordinator.cancelRun(assoc.runId)
    expect(cancelling.cancelled).toBe(true)
    expect(cancelling.items[0]!.state).toBe('running')
    expect(cancelling.items[0]!.unresolvedCalls).toHaveLength(1)
    // 这笔调用结果未明：不能靠派生修订另起一笔绕过对账
    expect(() => coordinator.deriveRun(assoc.runId, 'cancel-inflight-rev2')).toThrow(UnresolvedCallsError)
    const delegationsBefore = fixture.mock.requests.length

    // 在途调用返回：回执照常写入，费用与结果不再未知
    gate.resolve(await fixture.mock.port.executeAgent(held!))
    await waitQuiet(coordinator, assoc.runId)
    const item = coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('cancelled')
    expect(item.error).toContain('已取消')
    expect(item.unresolvedCalls).toEqual([])
    expect(item.receiptRefs?.generate).toBeDefined()
    expect(fixture.receiptStore.lookup(item.receiptRefs!.generate!).status).toBe('recorded')
    // 取消之后质检与合成都没有开始：执行器只被调用过一次分镜规划
    expect(fixture.registry.invocations).toBe(1)
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    expect(() => coordinator.retryItem(assoc.runId, 'A')).toThrow(/已取消/)

    // 结果已明之后，人工可以派生新的修订；这是新的决定，不是自动重派
    const derived = coordinator.deriveRun(assoc.runId, 'cancel-inflight-rev2')
    expect(derived.parentRunId).toBe(assoc.runId)
    expect(derived.runId).not.toBe(assoc.runId)
    await waitQuiet(coordinator, derived.runId)
    expect(fixture.mock.requests.length).toBeGreaterThan(delegationsBefore)
  })

  it('结果未明的调用在对账前不能靠派生修订绕过；对账并恢复之后才能派生', async () => {
    const reconciliations: string[] = []
    let crashed = false
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'unresolved-parent', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!crashed && key.includes('video.compose')) {
            crashed = true
            return true
          }
          return false
        }
      },
      reconciler: (intent): ReconcileResult => {
        reconciliations.push(intent.operationKey)
        return { executed: false, note: '对账确认：外部没有执行这笔调用' }
      }
    })
    await waitQuiet(fixture.coordinator, assoc.runId)
    const parked = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(fixture.coordinator.submitDecision(assoc.runId, 'A', videoApprove(parked.outputs?.verdicts as video.QcReport)).status).toBe('accepted')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const failed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(failed.state).toBe('failed')
    expect(failed.unresolvedCalls).toHaveLength(1)
    const delegationsBefore = fixture.mock.requests.length

    expect(() => fixture.coordinator.deriveRun(assoc.runId, 'unresolved-child')).toThrow(UnresolvedCallsError)
    expect(fixture.mock.requests).toHaveLength(delegationsBefore)
    expect(reconciliations).toHaveLength(0)

    // 恢复时先对账：确认外部未执行才重发，合成一次，结果已明
    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    expect(reconciliations).toHaveLength(1)
    expect(done.unresolvedCalls).toEqual([])

    const child = fixture.coordinator.deriveRun(assoc.runId, 'unresolved-child')
    expect(child.parentRunId).toBe(assoc.runId)
    expect(child.revision).toBe(assoc.revision + 1)
  })
})

describe('授权按项目发放', () => {
  it('别的项目的授权清单不能用于本次运行：启动即拒绝，没有任何调用', () => {
    const fixture = createRunFixture()
    const foreign = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: createGrant('p-other'),
      port: fixture.mock.port
    })
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), videoItems())
    expect(() =>
      foreign.startRun({
        projectId: fixture.projectId,
        requestId: 'foreign-grant',
        kit: videoKitAt(),
        confirmed,
        items: videoItems(),
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
    ).toThrow(/授权清单属于项目 p-other/)
    expect(fixture.mock.requests).toHaveLength(0)
    expect(fixture.registry.invocations).toBe(0)
  })
})
