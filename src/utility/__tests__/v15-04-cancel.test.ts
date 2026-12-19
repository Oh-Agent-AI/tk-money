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
import { AuthorityDeniedError, AuthorityGrant } from '../workflow/authority'
import { ReceiptStore, UnresolvedCallsError, type CallIntent, type ReconcileResult } from '../workflow/receipts'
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
      store: fixture.store,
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

describe('停止与对账 · 对账等待期间的取消', () => {
  /** 合成步骤的意图落定后崩溃一次；重试时对账钩子在对账期间取消运行。 */
  function crashedComposeRun(
    fixture: ReturnType<typeof createRunFixture>,
    requestId: string,
    reconciler: (intent: CallIntent) => ReconcileResult
  ): { assoc: ReturnType<typeof fixture.coordinator.startRun> } {
    let crashed = false
    return startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], requestId, {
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
      reconciler
    })
  }

  /** 停在人工确认的条目批准通过，让计量合成步骤真正走到意图落定。 */
  async function approveThroughScreen(fixture: ReturnType<typeof createRunFixture>, runId: string): Promise<void> {
    await waitQuiet(fixture.coordinator, runId)
    const parked = fixture.coordinator.itemState(runId, 'A')
    expect(fixture.coordinator.submitDecision(runId, 'A', videoApprove(parked.outputs?.verdicts as video.QcReport)).status).toBe('accepted')
    await waitQuiet(fixture.coordinator, runId)
  }

  it('对账期间运行被取消：确认外部未执行也不重发，计量合成不再发生，这笔调用已了结', async () => {
    const fixture = createRunFixture()
    const { assoc } = crashedComposeRun(fixture, 'cancel-during-reconcile', (): ReconcileResult => {
      // 对账向外部核实期间，用户取消了运行
      expect(fixture.coordinator.cancelRun(assoc.runId).cancelled).toBe(true)
      return { executed: false, note: '对账确认：外部没有执行这笔调用' }
    })
    await approveThroughScreen(fixture, assoc.runId)
    const failed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(failed.state).toBe('failed')
    expect(failed.error).toContain('crash_after_intent')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 推进中的实例读得到账本：未决调用是实时的（投影里读不到时这里是 null，不是空数组）
    expect(failed.unresolvedCalls).not.toBeNull()
    const key = failed.unresolvedCalls![0]!
    expect(fixture.receiptStore.lookup(key).status).toBe('intent_only')

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    // 运行已取消：对账说「可以重发」不等于「现在应该重发」，付费的合成没有再发生
    expect(item.state).toBe('cancelled')
    expect(item.error).toContain('已取消')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 没有留下一笔从未发出的「未决调用」：对账结论已落账
    expect(item.unresolvedCalls).toEqual([])
    expect(fixture.receiptStore.lookup(key)).toMatchObject({
      status: 'not_executed', resolution: { note: '对账确认：外部没有执行这笔调用' }
    })
    // 取消之后不能再重试
    expect(() => fixture.coordinator.retryItem(assoc.runId, 'A')).toThrow(/已取消/)
    // 这笔调用已有结论：之后由人派生新的修订，不会被一笔明知未发生的调用挡住
    const derived = fixture.coordinator.deriveRun(assoc.runId, 'cancel-during-reconcile-rev2')
    expect(derived.revision).toBe(assoc.revision + 1)
    await waitQuiet(fixture.coordinator, derived.runId)
  })

  it('对账期间运行被取消：agent 委派同样不再发起，后续步骤也不开始', async () => {
    const fixture = createRunFixture()
    let crashed = false
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'cancel-during-reconcile-agent', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!crashed && key.includes('generate')) {
            crashed = true
            return true
          }
          return false
        }
      },
      reconciler: (): ReconcileResult => {
        fixture.coordinator.cancelRun(assoc.runId)
        return { executed: false, note: '对账确认：外部没有执行这笔委派' }
      }
    })
    await waitQuiet(fixture.coordinator, assoc.runId)
    const failed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(failed.error).toContain('crash_after_intent')
    // 崩溃之前只有分镜规划执行过（一次），委派的意图落定后进程崩溃，没有任何委派发出
    const plannedBefore = fixture.registry.invocations
    expect(plannedBefore).toBe(1)
    expect(fixture.mock.requests).toHaveLength(0)
    expect(failed.unresolvedCalls).not.toBeNull()
    const key = failed.unresolvedCalls![0]!

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('cancelled')
    // 没有新的委派，也没有新的执行器调用
    expect(fixture.mock.requests).toHaveLength(0)
    expect(fixture.registry.invocations).toBe(plannedBefore)
    expect(item.pendingReview).toBeUndefined()
    expect(item.unresolvedCalls).toEqual([])
    expect(fixture.receiptStore.lookup(key).status).toBe('not_executed')
  })

  it('对账确认外部已执行时运行已被取消：采纳回执、不再调用，条目停在当前步骤', async () => {
    const fixture = createRunFixture()
    const externalRender: video.VideoRender = { productId: 'A', renderId: 'external-render', order: ['A-s1'] }
    const { assoc } = crashedComposeRun(fixture, 'cancel-during-reconcile-executed', (intent): ReconcileResult => {
      fixture.coordinator.cancelRun(assoc.runId)
      return {
        executed: true,
        receipt: { operationKey: intent.operationKey, output: externalRender, costUnknown: true, recordedAt: intent.recordedAt },
        note: '对账确认：外部渠道已执行并返回结果'
      }
    })
    await approveThroughScreen(fixture, assoc.runId)
    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('cancelled')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 外部确实执行过：回执落进账本，这笔调用有据可查，不再算结果未明
    expect(item.unresolvedCalls).toEqual([])
    const stored = fixture.receiptStore.lookup(item.receiptRefs!.compose!)
    expect(stored.status).toBe('recorded')
    if (stored.status === 'recorded') expect(stored.receipt.output).toEqual(externalRender)
  })

  it('对账带回的回执不是这笔调用：拒绝采纳，不把别的操作的结果安到这笔上', async () => {
    const fixture = createRunFixture()
    const { assoc } = crashedComposeRun(fixture, 'reconcile-mismatched', (): ReconcileResult => ({
      executed: true,
      receipt: { operationKey: 'p-demo:other:operation', output: { fake: true }, costUnknown: true, recordedAt: 1 },
      note: '对账钩子返回了别的操作'
    }))
    await approveThroughScreen(fixture, assoc.runId)
    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('failed')
    expect(item.error).toContain('不是这笔调用')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 账本里没有混入别的操作的回执
    expect(fixture.receiptStore.lookup('p-demo:other:operation').status).toBe('none')
    expect(item.unresolvedCalls).not.toBeNull()
    expect(fixture.receiptStore.lookup(item.unresolvedCalls![0]!).status).toBe('intent_only')
  })

  it('对账结论落回账本：未执行记为 not_executed，重新登记意图后作废；已执行的回执入账', () => {
    const store = new ReceiptStore()
    const intent: CallIntent = {
      operationKey: 'p:op:target:digest', projectId: 'p', runId: 'run', itemId: 'A', stepId: 'compose',
      executorKey: 'video.compose@1.0.0', requestDigest: 'digest', recordedAt: 1
    }
    expect(store.recordIntent(intent)).toBe('created')
    expect(store.lookup(intent.operationKey).status).toBe('intent_only')
    expect(store.resolveIntent('p:no-such-intent', { note: 'x', resolvedAt: 2 })).toBe('missing')
    expect(store.resolveIntent(intent.operationKey, { note: '外部未执行', resolvedAt: 2 })).toBe('resolved')
    expect(store.lookup(intent.operationKey)).toMatchObject({
      status: 'not_executed', intent, resolution: { operationKey: intent.operationKey, note: '外部未执行', resolvedAt: 2 }
    })
    // 调用方重新发起这笔调用：之前「未执行」的结论作废，回到只有意图的状态
    expect(store.recordIntent(intent)).toBe('existing')
    expect(store.lookup(intent.operationKey).status).toBe('intent_only')
    store.recordReceipt({ operationKey: intent.operationKey, output: { ok: true }, costUnknown: true, recordedAt: 3 })
    expect(store.lookup(intent.operationKey).status).toBe('recorded')
  })
})

describe('停止与对账 · 对账等待期间的撤权', () => {
  /** 真实的授权清单只能撤销、不能恢复；这一份可以恢复，用来核对「授权恢复之后可以重试」。 */
  class SwitchableGrant extends AuthorityGrant {
    private readonly switchedOff = new Set<string>()

    constructor(projectId: string) {
      super(projectId, {
        executors: ['shot.plan@1.0.0', 'shot.qc@1.0.0', 'video.compose@1.0.0'],
        capabilities: ['video_generation']
      })
    }

    switchOff(key: string): void {
      this.switchedOff.add(key)
    }

    switchOn(key: string): void {
      this.switchedOff.delete(key)
    }

    override allowsExecutor(key: string) {
      return this.switchedOff.has(key)
        ? { allowed: false, denial: new AuthorityDeniedError('AUTHORITY_REVOKED', key, `[AUTHORITY_REVOKED] 执行器「${key}」的授权已被撤销`) }
        : super.allowsExecutor(key)
    }
  }

  /** 在给定协调器上启动：合成步骤的意图落定后崩溃一次，重试时对账钩子在「对账期间」执行 during。 */
  function crashedComposeOn(
    coordinator: WorkflowRunCoordinator,
    fixture: ReturnType<typeof createRunFixture>,
    requestId: string,
    during: (intent: CallIntent) => ReconcileResult
  ): ReturnType<typeof coordinator.startRun> {
    let crashed = false
    const { confirmed } = planAndConfirm(fixture.registry, videoKitAt(), [videoItems()[0]])
    return coordinator.startRun({
      projectId: fixture.projectId,
      requestId,
      kit: videoKitAt(),
      confirmed,
      items: [videoItems()[0]],
      ...RUN_DEFAULTS,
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
      reconciler: (intent) => during(intent)
    })
  }

  /** 停在人工确认的条目批准通过，让计量合成步骤真正走到意图落定（作用于给定协调器）。 */
  async function approveOn(coordinator: WorkflowRunCoordinator, runId: string): Promise<void> {
    await waitQuiet(coordinator, runId)
    const parked = coordinator.itemState(runId, 'A')
    expect(coordinator.submitDecision(runId, 'A', videoApprove(parked.outputs?.verdicts as video.QcReport)).status).toBe('accepted')
    await waitQuiet(coordinator, runId)
  }

  it('对账期间执行器的授权被撤销：确认外部未执行也不再调用，条目因撤权失败，这笔调用已了结', async () => {
    const fixture = createRunFixture()
    const assoc = crashedComposeOn(fixture.coordinator, fixture, 'revoke-during-reconcile', () => {
      // 对账向外部核实期间，用户撤销了合成执行器的授权
      fixture.grant.revokeExecutor('video.compose@1.0.0')
      return { executed: false, note: '对账确认：外部没有执行这笔调用' }
    })
    await approveOn(fixture.coordinator, assoc.runId)
    // 崩溃留下一笔结果未明的调用（库里的投影读不到账本时这里是 null，推进中的实例看得到）
    const unresolved = fixture.coordinator.itemState(assoc.runId, 'A').unresolvedCalls
    expect(unresolved).toHaveLength(1)
    const key = unresolved![0]!

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    // 授权已撤销：对账说「可以重发」不等于「现在有权重发」，付费的合成没有发生
    expect(item.state).toBe('failed')
    expect(item.error).toContain('[AUTHORITY_REVOKED]')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 没有留下一笔从未发出的「未决调用」：对账结论已落账
    expect(item.unresolvedCalls).toEqual([])
    expect(fixture.receiptStore.lookup(key).status).toBe('not_executed')
  })

  it('对账确认外部已执行时授权已被撤销：回执照常入账，这一步不再继续', async () => {
    const fixture = createRunFixture()
    const externalRender: video.VideoRender = { productId: 'A', renderId: 'external-render', order: ['A-s1'] }
    const assoc = crashedComposeOn(fixture.coordinator, fixture, 'revoke-during-reconcile-executed', (intent) => {
      fixture.grant.revokeExecutor('video.compose@1.0.0')
      return {
        executed: true,
        receipt: { operationKey: intent.operationKey, output: externalRender, costUnknown: true, recordedAt: intent.recordedAt },
        note: '对账确认：外部渠道已执行并返回结果'
      }
    })
    await approveOn(fixture.coordinator, assoc.runId)
    // 崩溃留下一笔结果未明的调用（库里的投影读不到账本时这里是 null，推进中的实例看得到）
    const unresolved = fixture.coordinator.itemState(assoc.runId, 'A').unresolvedCalls
    expect(unresolved).toHaveLength(1)
    const key = unresolved![0]!

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    // 与进入步骤时被撤权同一条规则：这一步不往下走。本地没有发生任何合成
    expect(item.state).toBe('failed')
    expect(item.error).toContain('[AUTHORITY_REVOKED]')
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    // 外部确实执行过：回执先入账再拒绝，这笔调用有据可查，不会一直算结果未明
    expect(item.unresolvedCalls).toEqual([])
    const stored = fixture.receiptStore.lookup(key)
    expect(stored.status).toBe('recorded')
    if (stored.status === 'recorded') expect(stored.receipt.output).toEqual(externalRender)
  })

  it('对账期间能力的授权被撤销：agent 委派同样不再发起，后续步骤也不开始', async () => {
    const fixture = createRunFixture()
    let crashed = false
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'revoke-during-reconcile-agent', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!crashed && key.includes('generate')) {
            crashed = true
            return true
          }
          return false
        }
      },
      reconciler: (): ReconcileResult => {
        fixture.grant.revokeCapability('video_generation')
        return { executed: false, note: '对账确认：外部没有执行这笔委派' }
      }
    })
    await waitQuiet(fixture.coordinator, assoc.runId)
    const failed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(failed.error).toContain('crash_after_intent')
    // 崩溃之前只有分镜规划执行过（一次），委派的意图落定后进程崩溃，没有任何委派发出
    const plannedBefore = fixture.registry.invocations
    expect(plannedBefore).toBe(1)
    expect(fixture.mock.requests).toHaveLength(0)
    expect(failed.unresolvedCalls).toHaveLength(1)
    const key = failed.unresolvedCalls![0]!

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture.coordinator, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('failed')
    expect(item.error).toContain('[AUTHORITY_REVOKED]')
    // 没有新的委派，也没有新的执行器调用
    expect(fixture.mock.requests).toHaveLength(0)
    expect(fixture.registry.invocations).toBe(plannedBefore)
    expect(item.unresolvedCalls).toEqual([])
    expect(fixture.receiptStore.lookup(key).status).toBe('not_executed')
  })

  it('授权恢复之后重试：不再重复对账，合成恰好发生一次，结果已明', async () => {
    const fixture = createRunFixture()
    const grant = new SwitchableGrant(fixture.projectId)
    const coordinator = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant,
      port: fixture.mock.port,
      store: fixture.store,
      artifacts: fixture.artifacts,
      receiptStore: fixture.receiptStore
    })
    const reconciliations: ReconcileResult[] = []
    const assoc = crashedComposeOn(coordinator, fixture, 'revoke-then-restore', () => {
      grant.switchOff('video.compose@1.0.0')
      const verdict: ReconcileResult = { executed: false, note: '对账确认：外部没有执行这笔调用' }
      reconciliations.push(verdict)
      return verdict
    })
    await approveOn(coordinator, assoc.runId)
    expect(coordinator.itemState(assoc.runId, 'A').error).toContain('crash_after_intent')

    // 授权仍被撤销：重试被拒，合成没有发生
    coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(coordinator, assoc.runId)
    expect(coordinator.itemState(assoc.runId, 'A').error).toContain('[AUTHORITY_REVOKED]')
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    // 授权恢复：对账的结论还在，不再重复对账；这一次有权重发，合成恰好一次
    grant.switchOn('video.compose@1.0.0')
    coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(coordinator, assoc.runId)
    const item = coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('completed')
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    expect(reconciliations).toHaveLength(1)
    expect(item.unresolvedCalls).toEqual([])
  })
})

describe('授权按项目发放', () => {
  it('别的项目的授权清单不能用于本次运行：启动即拒绝，没有任何调用', () => {
    const fixture = createRunFixture()
    const foreign = new WorkflowRunCoordinator({
      registry: fixture.registry,
      grant: createGrant('p-other'),
      port: fixture.mock.port,
      store: fixture.store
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
