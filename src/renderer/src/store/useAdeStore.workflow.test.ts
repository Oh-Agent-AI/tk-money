/**
 * 05D D4 · useAdeStore 里工作流状态视图的胶水用例。
 *
 * 复审修正 D4-03：同一个任务先后多次拉取（挂载、自动刷新、手动刷新、动作之后）时，只让
 * 最后一次请求的结果落地——慢的旧请求回来得晚也不覆盖新状态；失败也一样。
 * 复审修正 D4-01：审批确认卡裁决后的提示如实说有没有应用到运行。
 * 只替换 window.ade，其余走真实的 store 代码。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Approval } from '@shared/contracts'
import type { WorkflowTaskStatusView } from '@shared/workflow-view-contracts'
import { useAdeStore } from './useAdeStore'
import { workflowDecisionRelayNote } from '../lib/workflow-decision'

function view(revision: number, batchStatus: WorkflowTaskStatusView['batchStatus']): WorkflowTaskStatusView {
  return {
    taskId: 'task-1',
    projectId: 'proj-1',
    runId: 'run-1',
    requestId: 'req-1',
    kitId: 'research-report',
    kitVersion: '1.0.0',
    revision,
    batchStatus,
    cancelled: false,
    source: 'memory',
    items: [],
    completedCount: 0,
    failedCount: 0,
    blockedCount: 0,
    declaredCount: 0,
    storedCount: 0,
    coverageOk: true,
    missingItemIds: [],
    extraItemIds: [],
    taskStatus: 'todo',
    candidateStage: 'not_in_review',
    candidates: [],
    availableActions: []
  }
}

function installAdeMock(overrides: { workflowStatus?: ReturnType<typeof vi.fn>; resolve?: ReturnType<typeof vi.fn> }) {
  const empty = vi.fn(async () => [])
  const ade = {
    tasks: { list: empty, ...overrides },
    publish: { list: empty },
    approvals: { list: empty, resolve: overrides.resolve },
    workbench: { summary: vi.fn(async () => null) },
    accounts: { list: empty },
    assets: { list: empty },
    audit: { list: empty }
  }
  vi.stubGlobal('window', { ade })
  return ade
}

afterEach(() => {
  vi.unstubAllGlobals()
  useAdeStore.setState({ error: null, notice: null, workflowStatusByTaskId: {}, selectedProjectId: null })
})

describe('loadWorkflowStatus 的请求序号（复审修正 D4-03）', () => {
  it('旧请求回来得晚：不覆盖新请求已经写入的状态', async () => {
    let releaseSlow: ((value: WorkflowTaskStatusView) => void) | null = null
    const workflowStatus = vi.fn(async (taskId: string) => {
      if (workflowStatus.mock.calls.length === 1) {
        // 第一次（旧）请求慢：等第二次落地之后才回来
        return await new Promise<WorkflowTaskStatusView>((resolve) => {
          releaseSlow = resolve
        })
      }
      return view(2, 'running')
    })
    installAdeMock({ workflowStatus })

    const store = useAdeStore.getState()
    const slow = store.loadWorkflowStatus('task-1')
    await store.loadWorkflowStatus('task-1')
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 2, batchStatus: 'running' })

    releaseSlow!(view(1, 'paused'))
    const slowResult = await slow
    // 旧请求的返回值照常给调用方，但不写进缓存
    expect(slowResult?.revision).toBe(1)
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 2, batchStatus: 'running' })
  })

  it('三次连续刷新只认最后一次；旧请求失败也不把新状态清成 null；最新的一次失败才如实清空', async () => {
    const pending: Array<{ resolve: (value: WorkflowTaskStatusView) => void; reject: (error: Error) => void }> = []
    const workflowStatus = vi.fn(
      () =>
        new Promise<WorkflowTaskStatusView>((resolve, reject) => {
          pending.push({ resolve, reject })
        })
    )
    installAdeMock({ workflowStatus })
    const store = useAdeStore.getState()
    const first = store.loadWorkflowStatus('task-1')
    const second = store.loadWorkflowStatus('task-1')
    const third = store.loadWorkflowStatus('task-1')
    expect(pending).toHaveLength(3)

    // 最后一次先回来：落地
    pending[2]!.resolve(view(3, 'succeeded'))
    await third
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 3 })

    // 旧的两次后回来：都不落地（带的是过期状态）
    pending[1]!.resolve(view(2, 'running'))
    await second
    pending[0]!.resolve(view(1, 'paused'))
    await first
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 3 })

    // 旧请求失败（晚于新请求回来）：不清空新状态，也不写 error
    const failingOld = store.loadWorkflowStatus('task-1')
    const newest = store.loadWorkflowStatus('task-1')
    pending[4]!.resolve(view(5, 'running'))
    await newest
    pending[3]!.reject(new Error('旧请求失败'))
    expect(await failingOld).toBeNull()
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 5 })
    expect(useAdeStore.getState().error).toBeNull()

    // 最新的一次失败：如实清成 null 并写 error
    const failingNewest = store.loadWorkflowStatus('task-1')
    pending[5]!.reject(new Error('宿主读取失败'))
    expect(await failingNewest).toBeNull()
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toBeNull()
    expect(useAdeStore.getState().error).toBe('宿主读取失败')
  })
})

describe('审批确认卡裁决后的提示（复审修正 D4-01）', () => {
  function card(payload: Record<string, unknown>, status: Approval['status'] = 'approved'): Approval {
    return {
      id: 'appr-1',
      projectId: 'proj-1',
      accountTrackId: null,
      taskId: 'task-1',
      artifactId: null,
      copyHash: null,
      kind: 'workflow_decision',
      title: '工作流审批：测试',
      detail: '',
      screenshotPath: null,
      payloadJson: JSON.stringify(payload),
      status,
      decisionNote: null,
      invalidatedReason: null,
      createdAt: '2026-12-20T00:00:00.000Z',
      resolvedAt: null
    }
  }

  it('应用结果如实：已应用 / 已应用过 / 没应用；没有应用记录时不说「已放行」', () => {
    expect(workflowDecisionRelayNote(card({ decidedAction: 'approve', relay: { status: 'accepted' } }))).toEqual({
      applied: true,
      text: '你的决定（approve）已应用到运行'
    })
    expect(
      workflowDecisionRelayNote(card({ decidedAction: 'approve', relay: { status: 'duplicate' } }))
    ).toEqual({ applied: true, text: '你的这个决定（approve）之前已经应用过' })
    const failed = workflowDecisionRelayNote(
      card({ decidedAction: 'approve', relay: { status: 'error', reason: '运行不在本实例内存里' } })
    )
    expect(failed).toEqual({ applied: false, text: '决定已记录，但没有应用到运行：运行不在本实例内存里' })
    const rejected = workflowDecisionRelayNote(
      card({ decidedAction: 'approve', relay: { status: 'rejected', reason: 'stale_candidate' } })
    )
    expect(rejected).toEqual({ applied: false, text: '决定已记录，但没有应用到运行（stale_candidate）' })
    // 没有应用记录：返回 null（界面只能说「已记录」，不能说「已放行」）
    expect(workflowDecisionRelayNote(card({ decidedAction: 'approve' }))).toBeNull()
    expect(workflowDecisionRelayNote({ ...card({}), payloadJson: 'not-json' })).toBeNull()
    // 其它种类的审批卡没有这种说明
    expect(workflowDecisionRelayNote({ ...card({}), kind: 'publish_confirm' })).toBeNull()
  })

  it('resolveWorkflowDecision：带上人选的动作去裁决；提示里如实说应用结果，并重拉任务的工作流状态', async () => {
    const workflowStatus = vi.fn(async () => view(1, 'running'))
    const resolve = vi.fn(async () => card({ decidedAction: 'reject', relay: { status: 'accepted' } }))
    installAdeMock({ workflowStatus, resolve })

    const updated = await useAdeStore.getState().resolveWorkflowDecision('appr-1', 'reject', '内容不行')
    expect(updated?.id).toBe('appr-1')
    // 动作原样带给宿主（approve 是批准，其余是驳回）；状态由界面按动作给出，宿主再核对
    expect(resolve).toHaveBeenCalledWith('appr-1', 'rejected', '内容不行', 'reject')
    expect(useAdeStore.getState().notice).toBe('你的决定（reject）已应用到运行')
    expect(useAdeStore.getState().error).toBeNull()
    expect(workflowStatus).toHaveBeenCalledWith('task-1')
    expect(useAdeStore.getState().workflowStatusByTaskId['task-1']).toMatchObject({ revision: 1 })
  })

  it('resolveWorkflowDecision 被宿主拒绝（动作不是停靠点给出的）：原因写进 error，返回 null', async () => {
    const workflowStatus = vi.fn(async () => view(1, 'paused'))
    const resolve = vi.fn(async () => {
      throw new Error('这个审批的可选动作是 approve / reject，请从中选择')
    })
    installAdeMock({ workflowStatus, resolve })

    const updated = await useAdeStore.getState().resolveWorkflowDecision('appr-1', 'ship_it')
    expect(updated).toBeNull()
    expect(useAdeStore.getState().error).toContain('可选动作是 approve / reject')
  })

  it('「需要你处理」里的通用裁决入口：工作流确认卡的提示带应用结果，其它审批卡的提示不变', async () => {
    const workflowStatus = vi.fn(async () => view(1, 'paused'))
    const resolve = vi.fn(async (_id: string, status: string) => {
      if (status === 'approved') {
        return card({ decidedAction: 'approve', relay: { status: 'error', reason: '上游被重新打开' } })
      }
      return { ...card({}), kind: 'publish_confirm', status: 'approved' as const }
    })
    installAdeMock({ workflowStatus, resolve })

    // 工作流确认卡：决定记录了但没有应用——提示如实说，不说「已批准放行」
    await useAdeStore.getState().resolveApproval('appr-1', 'approved')
    expect(useAdeStore.getState().notice).toBe('审批「工作流审批：测试」：决定已记录，但没有应用到运行：上游被重新打开')
    expect(workflowStatus).toHaveBeenCalledWith('task-1')

    // 其它种类的审批卡：提示不变
    await useAdeStore.getState().resolveApproval('appr-1', 'rejected')
    expect(useAdeStore.getState().notice).toBe('审批「工作流审批：测试」已驳回')
  })
})
