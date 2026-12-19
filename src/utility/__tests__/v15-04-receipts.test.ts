/**
 * V1.5-04 · AT33：回执重放与恢复。
 * 计量调用先持久化调用意图，再写回执，图内只保存引用（operationKey）。
 * 收到付费回执之后、图写回状态之前崩溃：恢复时已完成的直接读取，不重复付费，回执与产物引用一致；
 * 只有意图没有回执的先对账：对账确认已执行就采纳回执、未执行才重发；
 * 未配置对账钩子时保持未知、拒绝盲目重发（Workflow Kit V0.1 §5「等待与重放」）。
 */
import { describe, expect, it } from 'vitest'
import { digestOf } from '../workflow/canonical'
import type { ReconcileResult } from '../workflow/receipts'
import { WorkflowRunCoordinator } from '../workflow/run'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import {
  RUN_DEFAULTS,
  createRunFixture,
  startConfirmedRun,
  videoApprove,
  videoCandidateDigest,
  videoItems,
  videoKitAt
} from './helpers/workflow-run-fixture'

const waitQuiet = async (fixture: ReturnType<typeof createRunFixture>, runId: string): Promise<void> => {
  await fixture.coordinator.waitUntilQuiescent(runId)
}

const composeKey = (fixture: ReturnType<typeof createRunFixture>): string => {
  const found = fixture.receiptStore.listIntents().find((entry) => entry.executorKey === 'video.compose@1.0.0')
  if (!found) throw new Error('没有找到计量合成的调用意图')
  return found.operationKey
}

/** 单条目视频运行：推进到人工确认并批准，让计量合成步骤真正执行。 */
async function approveThroughScreen(
  fixture: ReturnType<typeof createRunFixture>,
  runId: string
): Promise<void> {
  await waitQuiet(fixture, runId)
  const waiting = fixture.coordinator.itemState(runId, 'A')
  const outcome = fixture.coordinator.submitDecision(runId, 'A', videoApprove(waiting.outputs?.verdicts as video.QcReport))
  expect(outcome.status).toBe('accepted')
}

describe('AT33 · 回执落定后、图写回前崩溃：恢复不重复付费', () => {
  it('重启后重试同一线程：已完成的调用直接读取回执，合成只发生一次', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'at33-receipt', {
      candidateDigest: videoCandidateDigest,
      faults: { crashAfterReceipt: (key) => key.includes('video.compose') }
    })
    await approveThroughScreen(fixture, assoc.runId)
    await waitQuiet(fixture, assoc.runId)
    // 崩溃现场：图没拿到结果，条目失败；但回执已经落定，付费已发生
    const crashed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(crashed.state).toBe('failed')
    expect(crashed.error).toContain('crash_after_receipt')
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    const key = composeKey(fixture)
    const lookup = fixture.receiptStore.lookup(key)
    expect(lookup.status).toBe('recorded')

    // 重启恢复：重建图实例并从检查点重放同一线程；调用不再发生
    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    // 图内保存的引用就是那把 operationKey
    expect(done.receiptRefs?.compose).toBe(key)
    const render = done.outputs?.video as video.VideoRender
    expect(render).toMatchObject({ productId: 'A', renderId: 'A-render-1' })
    expect(render.order).toEqual(video.inputs.shotListA.shots.map((shot) => shot.shotId))
    // 回执与产物引用一致：登记的产物摘要就是回执输出的摘要
    const stored = fixture.receiptStore.lookup(key)
    if (stored.status !== 'recorded') throw new Error('回执丢失')
    const artifact = done.artifactRefs?.find((ref) => ref.schema === 'video.render.v1')
    expect(artifact?.sha256).toBe(digestOf(stored.receipt.output))
  })

  it('只有意图没有回执时先对账：外部未执行才重发，且只重发一次', async () => {
    const fixture = createRunFixture()
    const reconciliations: string[] = []
    // 故障只注入一次：模拟一次性的进程崩溃，而不是每次重试都崩
    let intentCrashed = false
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'at33-intent', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!intentCrashed && key.includes('video.compose')) {
            intentCrashed = true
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
    await approveThroughScreen(fixture, assoc.runId)
    await waitQuiet(fixture, assoc.runId)
    const crashed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(crashed.state).toBe('failed')
    expect(crashed.error).toContain('crash_after_intent')
    // 意图先于调用落定：崩溃时代码还没有真正执行
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    expect(fixture.receiptStore.lookup(composeKey(fixture)).status).toBe('intent_only')

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    // 对账发生了一次；确认未执行后重发，也只重发一次
    expect(reconciliations).toHaveLength(1)
    expect(fixture.videoMocks.composeCalls()).toEqual({ A: 1 })
    expect(done.receiptRefs?.compose).toBe(reconciliations[0])
  })

  it('对账确认外部已执行：采纳当时的回执，不再重新调用', async () => {
    const fixture = createRunFixture()
    const expectedRender: video.VideoRender = {
      productId: 'A',
      renderId: 'A-render-1',
      order: video.inputs.shotListA.shots.map((shot) => shot.shotId)
    }
    let executedFaultFired = false
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'at33-executed', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!executedFaultFired && key.includes('video.compose')) {
            executedFaultFired = true
            return true
          }
          return false
        }
      },
      reconciler: (intent): ReconcileResult => ({
        executed: true,
        receipt: { operationKey: intent.operationKey, output: expectedRender, costUnknown: true, recordedAt: intent.recordedAt },
        note: '对账确认：外部渠道已执行并返回结果'
      })
    })
    await approveThroughScreen(fixture, assoc.runId)
    await waitQuiet(fixture, assoc.runId)
    expect(fixture.coordinator.itemState(assoc.runId, 'A').state).toBe('failed')
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture, assoc.runId)
    const done = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    // 整个生命周期里合成一次都没有发生：结果来自对账采纳的回执
    expect(fixture.videoMocks.composeCalls()).toEqual({})
    expect(done.outputs?.video).toEqual(expectedRender)
    const artifact = done.artifactRefs?.find((ref) => ref.schema === 'video.render.v1')
    expect(artifact?.sha256).toBe(digestOf(expectedRender))
  })

  it('未配置对账钩子时保持未知：拒绝盲目重发，费用风险不被掩盖', async () => {
    const fixture = createRunFixture()
    let unknownFaultFired = false
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'at33-unknown', {
      candidateDigest: videoCandidateDigest,
      faults: {
        crashAfterIntent: (key) => {
          if (!unknownFaultFired && key.includes('video.compose')) {
            unknownFaultFired = true
            return true
          }
          return false
        }
      }
    })
    await approveThroughScreen(fixture, assoc.runId)
    await waitQuiet(fixture, assoc.runId)
    expect(fixture.coordinator.itemState(assoc.runId, 'A').state).toBe('failed')
    expect(fixture.videoMocks.composeCalls()).toEqual({})

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture, assoc.runId)
    const item = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(item.state).toBe('failed')
    expect(item.error).toContain('先对账')
    // 没有对账钩子就不允许重发：合成依旧没有发生
    expect(fixture.videoMocks.composeCalls()).toEqual({})
  })
})

describe('AT33 · agent 委派与进程重启', () => {
  it('agent 委派同样是付费调用：回执后崩溃，重试不重复委派，执行引用留在回执里', async () => {
    const fixture = createRunFixture()
    const { assoc } = startConfirmedRun(fixture, videoKitAt(), [videoItems()[0]], 'at33-delegate', {
      candidateDigest: videoCandidateDigest,
      faults: { crashAfterReceipt: (key) => key.includes('generate') }
    })
    await waitQuiet(fixture, assoc.runId)
    // 生成步骤的委派已经执行并写了回执，图还没拿到结果就崩溃
    const crashed = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(crashed.state).toBe('failed')
    expect(crashed.error).toContain('crash_after_receipt')
    expect(fixture.mock.requests).toHaveLength(1)
    const intent = fixture.receiptStore.listIntents().find((entry) => entry.executorKey === 'agent:generate')
    if (!intent) throw new Error('没有找到 agent 委派的调用意图')
    const stored = fixture.receiptStore.lookup(intent.operationKey)
    if (stored.status !== 'recorded') throw new Error('agent 委派的回执没有落定')
    // 图里只保存引用；执行引用随回执保存在宿主账本里
    expect(stored.receipt.executionRef).toMatch(/^mock-gen:/)

    fixture.coordinator.retryItem(assoc.runId, 'A')
    await waitQuiet(fixture, assoc.runId)
    const waiting = fixture.coordinator.itemState(assoc.runId, 'A')
    expect(waiting.state).toBe('waiting_review')
    expect(waiting.receiptRefs?.generate).toBe(intent.operationKey)
    expect(fixture.mock.requests).toHaveLength(1)
  })

  // 05B 起这条用例证明的范围收窄了，如实写明：
  //   证明的是——重建的协调器实例不会把同一（项目、请求）再启动成第二份图，不重复付费或委派；
  //   以及仍持有图线程的实例重试时，已付费的委派与合成从回执直接读取。
  //   不再证明——「新实例接手后从回执续跑」。05B 之前这条路径存在；现在没有租约心跳，
  //   新实例分不清「别的实例在推进」和「原实例已经没了」，所以一律不推进。也就是说，
  //   真实的进程崩溃之后运行会停在库里的投影上。新实例续跑要等检查点与回执落库、
  //   租约接管那一轮（AT08）回来，把这条用例改回「新实例续跑、不重复付费」。
  it('进程重建后用相同的（项目、请求）再启动：返回库里的原运行，不推进第二份图；原实例重试时回执直接读取', async () => {
    const first = createRunFixture()
    const { assoc, confirmed } = startConfirmedRun(first, videoKitAt(), [videoItems()[0]], 'at33-restart', {
      candidateDigest: videoCandidateDigest,
      faults: { crashAfterReceipt: (key) => key.includes('video.compose') }
    })
    await approveThroughScreen(first, assoc.runId)
    await waitQuiet(first, assoc.runId)
    expect(first.coordinator.itemState(assoc.runId, 'A').state).toBe('failed')
    const delegations = first.mock.requests.length
    expect(first.videoMocks.composeCalls()).toEqual({ A: 1 })

    // 协调器实例重建：它的内存全部丢失，宿主数据库（运行关联）与账本（回执存储）仍在
    const restarted = new WorkflowRunCoordinator({
      registry: first.registry,
      grant: first.grant,
      port: first.mock.port,
      store: first.store,
      artifacts: first.artifacts,
      receiptStore: first.receiptStore
    })
    const again = restarted.startRun({
      projectId: first.projectId,
      requestId: 'at33-restart',
      kit: videoKitAt(),
      confirmed,
      items: [videoItems()[0]],
      modelConfig: RUN_DEFAULTS.modelConfig,
      budget: RUN_DEFAULTS.budget,
      goal: RUN_DEFAULTS.goal,
      candidateDigest: videoCandidateDigest
    })
    // 运行标识由（项目、Kit、请求、父运行）决定：重建后不变，嵌在 operationKey 里的运行部分才稳定。
    // 05B 起同一（项目、请求）的裁决在数据库：库里已有同一内容的运行 → 返回原运行，不推进第二份图
    expect(again.runId).toBe(assoc.runId)
    expect(again.status).toBe('deduplicated')
    expect(first.mock.requests).toHaveLength(delegations)
    expect(first.videoMocks.composeCalls()).toEqual({ A: 1 })
    // 新实例读不到图线程，但读得到库里的条目投影：崩溃现场（条目失败）与实例 1 一致；
    // 账本对它是不可见的：未决调用是 null，不是「没有」
    const crashed = restarted.itemState(again.runId, 'A')
    expect(crashed.state).toBe('failed')
    expect(crashed.unresolvedCalls).toBeNull()
    // 新实例不能续跑这个运行（见本用例开头的说明）：这正是这一轮没收回来的那部分 AT33
    expect(() => restarted.retryItem(again.runId, 'A')).toThrow(/不在本实例内存里/)

    // 续跑只能由仍持有图线程的实例执行：已付费的委派与合成从回执直接读取，不再发生
    first.coordinator.retryItem(assoc.runId, 'A')
    await first.coordinator.waitUntilQuiescent(assoc.runId)
    const done = first.coordinator.itemState(assoc.runId, 'A')
    expect(done.state).toBe('completed')
    // 整个生命周期里委派与合成都只发生过一次
    expect(first.mock.requests).toHaveLength(delegations)
    expect(first.videoMocks.composeCalls()).toEqual({ A: 1 })
    const render = done.outputs?.video as video.VideoRender
    const artifact = done.artifactRefs?.find((ref) => ref.schema === 'video.render.v1')
    expect(artifact?.sha256).toBe(digestOf(render))
    // 库里的投影跟着更新：重建的实例读到的终态与推进中的实例一致
    expect(restarted.itemState(again.runId, 'A').state).toBe('completed')
    expect(restarted.status(again.runId).batchStatus).toBe('succeeded')
  })
})
