/**
 * 05D D4 复核补充 · 两条新 IPC 通道的宿主侧回归（集成复核追加，2026-12-20）。
 *
 * 工人交付里两条新通道（TASKS_WORKFLOW_STATUS / TASKS_WORKFLOW_ACTION）只有渲染层视图模型的
 * 用例，utility 侧的处理函数没有回归。这里经 createUtilityRuntime 的真实 IPC 入口补齐：
 * - 状态视图：普通任务 / 没有运行 → null；有运行 → 分母、计数、批次状态、库里-only 的未知数、
 *   D3 候选（条目 × 输出键 → 资产版本与摘要）；
 * - 动作：取消落在库里的运行（取消意图落库、批次变已取消）；未知动作与不存在的任务报错。
 * 动作的校验、审计与幂等语义复用管家工具的宿主执行器（05C 已有回归），这里只钉住新入口的转发。
 * 05D D4 复审修正：
 * - D4-02：入口先核对运行登记在这个任务名下、项目一致、修订一致、条目在清单里；同项目不同任务的
 *   取消 / 决定 / 重试一律拒绝，目标运行不动，留审计；
 * - D4-01：审批确认卡的裁决入口——裁决后立刻应用人的决定；动作必须是停靠点给出的；撤销、改判被拒。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseProposedExecution } from '../../shared/execution'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { Task } from '../../shared/contracts'
import {
  linkWorkflowItemOutputAsset,
  persistWorkflowItemOutputs,
  registerWorkflowRun,
  updateWorkflowItemState,
  workflowCancelRequested,
  workflowRunBatchStatus
} from '../db/workflow-runs'
import { digestOf } from '../workflow/canonical'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import type { Approval } from '../../shared/contracts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function workflowExecution() {
  const parsed = parseProposedExecution(
    {
      mode: 'builtin',
      executorId: 'workflow_kit',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: { source: { from: 'literal', value: 'IPC 入口回归的输入材料' } },
        selectionReason: '复核：任务详情入口'
      }
    },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

const FIXTURE_KIT = {
  id: 'research-report',
  version: '1.0.0',
  inputs: { source: 'string' },
  steps: [],
  outputs: { report: 'compose.report' },
  acceptance: { required: ['report'], mustPass: [] }
} as unknown as WorkflowKit

interface RpcResult {
  readonly ok: boolean
  readonly result: unknown
  readonly error?: string
}

interface IpcFixture {
  readonly store: AdeStore
  readonly call: (method: string, params: unknown) => Promise<RpcResult>
  readonly workflowTask: (projectId: string, title: string) => Task
  readonly registerRun: (projectId: string, task: Task, tag: string) => string
  readonly dispose: () => void
}

function setup(): IpcFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-ipc-'))
  tempDirs.push(dir)
  const runtime = createUtilityRuntime({
    dataDir: join(dir, 'data'),
    dbPath: join(dir, 'ade.sqlite'),
    skillsDir: join(dir, 'no-skills')
  })
  const store = runtime.store
  let sequence = 0
  return {
    store,
    call: async (method, params) => {
      const response = (await runtime.handleRequest({
        id: `ipc-${++sequence}`,
        method,
        params
      })) as RpcResult
      return response
    },
    workflowTask: (projectId, title) =>
      store.createTask({
        projectId,
        title,
        taskType: 'general',
        agentRole: 'research',
        execution: workflowExecution()
      }),
    registerRun: (projectId, task, tag) => {
      const runId = `${projectId}:research-report:${task.id}:${tag}`
      const itemId = `item-${tag}-aaaaaaaaaaaaaaaa`
      const registered = registerWorkflowRun(store, {
        id: runId,
        projectId,
        taskId: task.id,
        requestId: `${runId}:req`,
        requestDigest: `digest-${runId}`,
        kitId: 'research-report',
        kitVersion: '1.0.0',
        planHash: 'd4-ipc-plan',
        revision: 1,
        leaseOwner: 'd4-ipc-test',
        kit: FIXTURE_KIT,
        items: [{ itemId, input: { source: '材料' } }],
        modelConfig: null,
        budget: null,
        confirmed: { planHash: 'd4-ipc-plan' } as never,
        goal: task.title
      })
      if (!registered.ok) throw new Error('运行应当能登记')
      return runId
    },
    dispose: () => {
      store.close()
    }
  }
}

interface StatusViewResult {
  runId: string
  source: string
  batchStatus: string
  completedCount: number
  items: Array<{ itemId: string; unresolvedCalls: number | null }>
  availableActions: Array<{ kind: string }>
  candidates: Array<{ itemId: string; outputKey: string; assetId: string; assetVersion: number; sha256: string }>
}

describe('05D D4 复核 · 两条新 IPC 通道（任务详情的状态视图与受控动作）', () => {
  it('状态视图：普通任务与没有运行的工作流任务返回 null；有运行时给出投影与库里-only 的未知数', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 视图', category: 'SaaS' })
      const plain = fx.store.createTask({ projectId: project.id, title: '普通任务', agentRole: 'coordinator' })
      const none = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_STATUS, { taskId: plain.id })
      expect(none.ok).toBe(true)
      expect(none.result).toBeNull()

      const task = fx.workflowTask(project.id, '工作流任务：还没有运行')
      const noRun = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_STATUS, { taskId: task.id })
      expect(noRun.ok).toBe(true)
      expect(noRun.result).toBeNull()

      const runId = fx.registerRun(project.id, task, 'ipc-view')
      for (const item of fx.store.listWorkflowItems(runId)) {
        updateWorkflowItemState(fx.store, runId, item.itemId, 'completed')
      }
      const view = (await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_STATUS, { taskId: task.id })) as {
        ok: true
        result: StatusViewResult
      }
      expect(view.result.runId).toBe(runId)
      expect(view.result.source).toBe('stored')
      expect(view.result.batchStatus).toBe('succeeded')
      expect(view.result.completedCount).toBe(1)
      expect(view.result.items[0]!.unresolvedCalls).toBeNull()
      // 终态批次：界面上没有任何可点动作
      expect(view.result.availableActions).toEqual([])
      expect(view.result.candidates).toEqual([])

      // D3 候选：落库输出回填真实资产后，视图按条目与输出键列出
      const value = '简报：IPC 入口回归。'
      const asset = fx.store.createAsset({
        projectId: project.id,
        taskId: task.id,
        runId: null,
        versionNo: 1,
        verificationStatus: 'pending_verification',
        kind: 'text',
        filePath: join(tempDirs[0]!, 'runs', 'ipc-view', 'report.txt'),
        sha256: digestOf(value),
        metadataJson: '{}'
      })
      persistWorkflowItemOutputs(fx.store, runId, 1, fx.store.listWorkflowItems(runId)[0]!.itemId, [
        {
          outputKey: 'report',
          portSchema: 'string',
          sha256: digestOf(value),
          byteLength: canonicalByteLength(value),
          valueJson: JSON.stringify(value)
        }
      ])
      linkWorkflowItemOutputAsset(fx.store, runId, fx.store.listWorkflowItems(runId)[0]!.itemId, 'report', asset.id, 1)
      const withCandidate = (await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_STATUS, { taskId: task.id })) as {
        ok: true
        result: StatusViewResult
      }
      expect(withCandidate.result.candidates).toHaveLength(1)
      expect(withCandidate.result.candidates[0]).toMatchObject({
        itemId: fx.store.listWorkflowItems(runId)[0]!.itemId,
        outputKey: 'report',
        assetId: asset.id,
        assetVersion: 1
      })
    } finally {
      fx.dispose()
    }
  })

  it('动作·取消：库里的运行落取消意图并变成已取消；跨项目（任务 A、运行 B）在入口拒绝并留审计，B 不动', async () => {
    const fx = setup()
    try {
      const projectA = fx.store.createProject({ name: 'IPC 项目 A', category: 'SaaS' })
      const projectB = fx.store.createProject({ name: 'IPC 项目 B', category: 'SaaS' })
      const taskA = fx.workflowTask(projectA.id, 'A：承载运行')
      const taskB = fx.workflowTask(projectB.id, 'B：承载运行')
      const runA = fx.registerRun(projectA.id, taskA, 'ipc-cancel-a')
      const runB = fx.registerRun(projectB.id, taskB, 'ipc-cancel-b')

      // 跨项目：任务在 A，runId 是 B 的运行 → 入口按「不存在于当前项目」拒绝并留审计，B 的运行没有被取消
      const cross = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: taskA.id,
        kind: 'cancel',
        runId: runB,
        revision: 1
      })
      expect(cross.ok).toBe(false)
      expect(String(cross.error)).toContain('不存在于当前项目')
      expect(String(cross.error)).toContain(runB)
      // 别的项目的状态不外带：不说它登记在哪个任务名下（运行标识本身带着任务号，所以只看措辞）
      expect(String(cross.error)).not.toContain('登记在')
      expect(String(cross.error)).not.toContain('不属于任务')
      expect(workflowCancelRequested(fx.store, runB)).toBe(false)
      const refused = fx.store
        .listAuditLogs(projectA.id, 100)
        .filter((log) => log.eventType === 'workflow_action_refused')
      expect(refused).toHaveLength(1)
      expect(refused[0]).toMatchObject({ taskId: taskA.id, actor: 'user', decision: 'blocked' })
      expect(refused[0]!.metadataJson).toContain(runB)
      // 别的项目的状态不外带：审计里只有界面给的标识
      expect(refused[0]!.metadataJson).not.toMatch(/batchStatus|itemState|kitId/)

      // 取消 A 自己的运行（界面带上状态视图里的修订）：取消意图落库，批次变成已取消
      const cancel = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: taskA.id,
        kind: 'cancel',
        runId: runA,
        revision: 1
      })
      expect(cancel.ok).toBe(true)
      expect(cancel.result).toMatchObject({ status: 'cancel_requested', runId: runA })
      expect(workflowCancelRequested(fx.store, runA)).toBe(true)
      // 库里-only 的运行条目还停在 running：投影如实算「取消中」，要有实例读到意图才终局成已取消
      expect(workflowRunBatchStatus(fx.store, runA)).toBe('cancelling')
    } finally {
      fx.dispose()
    }
  })

  it('动作：未知动作与不存在的任务报错，不在宿主侧留下半次执行', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 项目 C', category: 'SaaS' })
      const task = fx.workflowTask(project.id, 'C：承载运行')
      fx.registerRun(project.id, task, 'ipc-unknown')

      const unknown = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'start',
        runId: 'whatever',
        revision: 1
      })
      expect(unknown.ok).toBe(false)
      expect(String(unknown.error)).toContain('未知的工作流动作')

      const missing = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: 'task-not-exist',
        kind: 'cancel',
        runId: 'whatever'
      })
      expect(missing.ok).toBe(false)
      expect(String(missing.error)).toContain('任务不存在')
    } finally {
      fx.dispose()
    }
  })
})

describe('05D D4 复审修正 D4-02 · 任务详情动作入口：运行必须属于这个任务，修订与条目要对得上', () => {
  const refusedAudits = (fx: IpcFixture, projectId: string) =>
    fx.store
      .listAuditLogs(projectId, 200)
      .filter((log) => log.eventType === 'workflow_action_refused')

  it('同项目不同任务：取消、决定、重试一律拒绝，目标运行不动，留审计；从运行自己的任务发起才放行到宿主执行器', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 同项目', category: 'SaaS' })
      const taskA = fx.workflowTask(project.id, 'A：从这个任务的详情发起动作')
      const taskB = fx.workflowTask(project.id, 'B：真正承载运行的任务')
      const runB = fx.registerRun(project.id, taskB, 'ipc-foreign-task')
      const itemId = fx.store.listWorkflowItems(runB)[0]!.itemId
      const revision = fx.store.getWorkflowRun(runB)!.revision
      const itemStatesBefore = fx.store.listWorkflowItems(runB).map((item) => item.state)

      // 同一个项目、不同的任务：三个动作都被入口拒绝
      for (const kind of ['cancel', 'retry', 'decision'] as const) {
        const refused = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
          taskId: taskA.id,
          kind,
          runId: runB,
          itemId,
          approvalId: 'appr-x',
          revision
        })
        expect(refused.ok, kind).toBe(false)
        expect(String(refused.error), kind).toContain('不属于任务')
        expect(String(refused.error), kind).toContain(taskA.id)
      }
      // 拒绝不改变目标运行：没有取消意图，条目状态不变，B 的任务也没被碰到
      expect(workflowCancelRequested(fx.store, runB)).toBe(false)
      expect(fx.store.listWorkflowItems(runB).map((item) => item.state)).toEqual(itemStatesBefore)
      expect(fx.store.getWorkflowRun(runB)!.taskId).toBe(taskB.id)
      // 留审计：记在任务自己的项目下，带界面给的标识，不外带运行的状态
      const audits = refusedAudits(fx, project.id)
      expect(audits).toHaveLength(3)
      expect(audits.map((log) => (JSON.parse(log.metadataJson) as { kind: string }).kind).sort()).toEqual([
        'cancel',
        'decision',
        'retry'
      ])
      expect(audits.every((log) => log.taskId === taskA.id && log.decision === 'blocked' && log.actor === 'user')).toBe(true)
      expect(audits.every((log) => log.metadataJson.includes(runB))).toBe(true)
      expect(audits.every((log) => !/batchStatus|itemState|kitId/.test(log.metadataJson))).toBe(true)

      // 对照：从运行自己的任务发起同一个取消，入口放行到宿主执行器（库里的运行 → 取消中）
      const own = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: taskB.id,
        kind: 'cancel',
        runId: runB,
        revision
      })
      expect(own.ok).toBe(true)
      expect(own.result).toMatchObject({ status: 'cancel_requested', runId: runB })
      expect(workflowCancelRequested(fx.store, runB)).toBe(true)
      expect(refusedAudits(fx, project.id)).toHaveLength(3)
    } finally {
      fx.dispose()
    }
  })

  it('修订与条目归属：修订对不上、缺修订号、条目不在清单里、缺条目标识都拒绝并留审计；对齐之后照常生效', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 修订', category: 'SaaS' })
      const task = fx.workflowTask(project.id, 'C：承载运行')
      const runId = fx.registerRun(project.id, task, 'ipc-revision')
      const itemId = fx.store.listWorkflowItems(runId)[0]!.itemId

      // 旧界面上的按钮：修订号还是上一版 → 拒绝
      const stale = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'cancel',
        runId,
        revision: 2
      })
      expect(stale.ok).toBe(false)
      expect(String(stale.error)).toContain('当前修订是 1')
      // 没带修订号 → 拒绝
      const missingRevision = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'cancel',
        runId
      })
      expect(missingRevision.ok).toBe(false)
      expect(String(missingRevision.error)).toContain('缺少修订号')
      // 条目不在这次运行的清单里 → 拒绝
      const foreignItem = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'retry',
        runId,
        itemId: 'item-not-in-this-run',
        revision: 1
      })
      expect(foreignItem.ok).toBe(false)
      expect(String(foreignItem.error)).toContain('不在运行')
      // 重试 / 决定必须带条目
      const missingItem = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'decision',
        runId,
        approvalId: 'appr-x',
        revision: 1
      })
      expect(missingItem.ok).toBe(false)
      expect(String(missingItem.error)).toContain('缺少条目标识')
      expect(workflowCancelRequested(fx.store, runId)).toBe(false)
      expect(refusedAudits(fx, project.id)).toHaveLength(4)

      // 界面与宿主的修订对齐之后：取消照常生效
      const aligned = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: task.id,
        kind: 'cancel',
        runId,
        revision: 1
      })
      expect(aligned.ok).toBe(true)
      expect(aligned.result).toMatchObject({ status: 'cancel_requested' })
      expect(workflowCancelRequested(fx.store, runId)).toBe(true)
      expect(refusedAudits(fx, project.id)).toHaveLength(4)
      expect(itemId.length).toBeGreaterThan(0)
    } finally {
      fx.dispose()
    }
  })
})

describe('05D D4 复审修正 D4-01 · 审批裁决入口：工作流确认卡', () => {
  function decisionCard(
    fx: IpcFixture,
    projectId: string,
    taskId: string,
    payload: Record<string, unknown>
  ): Approval {
    return fx.store.createApproval({
      projectId,
      taskId,
      kind: 'workflow_decision',
      title: '工作流审批：测试',
      payloadJson: JSON.stringify(payload)
    })
  }

  it('裁决后宿主记录人选的动作并立刻应用（应用不了也如实写在卡上）；人的裁决留审计；同一裁决幂等', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 裁决', category: 'SaaS' })
      const task = fx.workflowTask(project.id, '裁决：承载运行')
      const runId = fx.registerRun(project.id, task, 'ipc-resolve')
      const itemId = fx.store.listWorkflowItems(runId)[0]!.itemId
      // 运行只存在于库里（本实例没有在推进它）
      const card = decisionCard(fx, project.id, task.id, {
        v: 1,
        runId,
        itemId,
        stepId: 'gate',
        interruptId: 'int-ipc-resolve',
        revision: 1,
        candidateDigest: 'digest-ipc-resolve',
        actions: ['approve', 'reject']
      })

      // 按状态推（批准 = approve）：裁决落库、人选的动作写进卡、人的裁决留审计
      const approved = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: card.id,
        status: 'approved',
        note: 'CEO 批准'
      })
      expect(approved.ok).toBe(true)
      const resolved = fx.store.getApproval(card.id)!
      expect(resolved).toMatchObject({ status: 'approved', decisionNote: 'CEO 批准' })
      const payload = JSON.parse(resolved.payloadJson) as { decidedAction?: string; relay?: { status: string; reason: string | null } }
      expect(payload.decidedAction).toBe('approve')
      // 应用不了（这个实例没有在推进它）：如实写在卡上，不把「没应用」说成「已放行」
      expect(payload.relay?.status).toBe('error')
      expect(payload.relay?.reason).toContain('不在本实例内存里')
      const human = fx.store
        .listAuditLogs(project.id, 100)
        .find((log) => log.eventType === 'approval_approved')
      expect(human).toMatchObject({ actor: 'user', taskId: task.id })
      expect(human!.metadataJson).toContain(card.id)
      // 转达留审计：blocked，带确认卡标识
      const relay = fx.store
        .listAuditLogs(project.id, 100)
        .find((log) => log.eventType === 'workflow_decision')
      expect(relay).toMatchObject({ decision: 'blocked' })
      expect(relay!.metadataJson).toContain(card.id)

      // 同一裁决重复提交：幂等（裁决时间不变）
      const again = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, { approvalId: card.id, status: 'approved' })
      expect(again.ok).toBe(true)
      expect(fx.store.getApproval(card.id)!.resolvedAt).toBe(resolved.resolvedAt)
    } finally {
      fx.dispose()
    }
  })

  it('人选的动作必须是停靠点给出的：卡上没有的动作、状态与动作不一致、撤销、改判都被拒，裁决不变；其它种类的审批卡走原路径', async () => {
    const fx = setup()
    try {
      const project = fx.store.createProject({ name: 'IPC 裁决边界', category: 'SaaS' })
      const task = fx.workflowTask(project.id, '边界：承载运行')
      const runId = fx.registerRun(project.id, task, 'ipc-resolve-edge')
      const itemId = fx.store.listWorkflowItems(runId)[0]!.itemId
      const binding = { v: 1, runId, itemId, stepId: 'gate', interruptId: 'int-edge', revision: 1, candidateDigest: 'digest-edge' }

      const card = decisionCard(fx, project.id, task.id, { ...binding, actions: ['approve', 'reject'] })
      // 卡上没有的动作
      const unknownAction = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: card.id,
        status: 'approved',
        action: 'ship_it'
      })
      expect(unknownAction.ok).toBe(false)
      expect(String(unknownAction.error)).toContain('可选动作是 approve / reject')
      // 状态与动作不一致
      const mismatched = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: card.id,
        status: 'approved',
        action: 'reject'
      })
      expect(mismatched.ok).toBe(false)
      expect(String(mismatched.error)).toContain('不一致')
      // 撤销
      const withdrawn = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: card.id,
        status: 'invalidated'
      })
      expect(withdrawn.ok).toBe(false)
      expect(String(withdrawn.error)).toContain('不能撤销')
      // 按状态推不出动作的停靠（可选动作里没有 approve / reject）
      const exotic = decisionCard(fx, project.id, task.id, { ...binding, actions: ['accept', 'revise'] })
      const cannotDerive = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: exotic.id,
        status: 'approved'
      })
      expect(cannotDerive.ok).toBe(false)
      expect(String(cannotDerive.error)).toContain('可选动作是 accept / revise')
      // 给对动作就可以裁决
      const chosen = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, {
        approvalId: exotic.id,
        status: 'rejected',
        action: 'revise'
      })
      expect(chosen.ok).toBe(true)
      expect(fx.store.getApproval(exotic.id)!.status).toBe('rejected')

      // 裁决不变的那张卡：批准之后改判被拒
      const approved = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, { approvalId: card.id, status: 'rejected' })
      expect(approved.ok).toBe(true)
      const flipped = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, { approvalId: card.id, status: 'approved' })
      expect(flipped.ok).toBe(false)
      expect(String(flipped.error)).toContain('不能改判')
      expect(fx.store.getApproval(card.id)!.status).toBe('rejected')

      // 其它种类的审批卡走原路径：发布确认卡照常批准，不带动作、不应用
      const publish = fx.store.createApproval({
        projectId: project.id,
        kind: 'publish_confirm',
        title: '发布确认：测试'
      })
      const published = await fx.call(IPC_CHANNELS.APPROVALS_RESOLVE, { approvalId: publish.id, status: 'approved' })
      expect(published.ok).toBe(true)
      expect(fx.store.getApproval(publish.id)!.status).toBe('approved')
      expect(fx.store.getApproval(publish.id)!.payloadJson).toBe('{}')
    } finally {
      fx.dispose()
    }
  })
})

function canonicalByteLength(value: string): number {
  return JSON.stringify(value).length
}
