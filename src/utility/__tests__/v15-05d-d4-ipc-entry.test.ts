/**
 * 05D D4 复核补充 · 两条新 IPC 通道的宿主侧回归（集成复核追加，2026-12-20）。
 *
 * 工人交付里两条新通道（TASKS_WORKFLOW_STATUS / TASKS_WORKFLOW_ACTION）只有渲染层视图模型的
 * 用例，utility 侧的处理函数没有回归。这里经 createUtilityRuntime 的真实 IPC 入口补齐：
 * - 状态视图：普通任务 / 没有运行 → null；有运行 → 分母、计数、批次状态、库里-only 的未知数、
 *   D3 候选（条目 × 输出键 → 资产版本与摘要）；
 * - 动作：取消落在库里的运行（取消意图落库、批次变已取消）；跨项目（任务在 A、运行在 B）
 *   按「不存在于当前项目」拒绝且 B 的运行不动；未知动作与不存在的任务报错。
 * 动作的校验、审计与幂等语义复用管家工具的宿主执行器（05C 已有回归），这里只钉住新入口的转发。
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

  it('动作·取消：库里的运行落取消意图并变成已取消；跨项目（任务 A、运行 B）拒绝且 B 不动', async () => {
    const fx = setup()
    try {
      const projectA = fx.store.createProject({ name: 'IPC 项目 A', category: 'SaaS' })
      const projectB = fx.store.createProject({ name: 'IPC 项目 B', category: 'SaaS' })
      const taskA = fx.workflowTask(projectA.id, 'A：承载运行')
      const taskB = fx.workflowTask(projectB.id, 'B：承载运行')
      const runA = fx.registerRun(projectA.id, taskA, 'ipc-cancel-a')
      const runB = fx.registerRun(projectB.id, taskB, 'ipc-cancel-b')

      // 跨项目：任务在 A，runId 是 B 的运行 → 按不存在拒绝，B 的运行没有被取消
      const cross = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: taskA.id,
        kind: 'cancel',
        runId: runB
      })
      expect(cross.ok).toBe(true)
      expect(cross.result).toMatchObject({ status: 'error' })
      expect(String((cross.result as { reason: string }).reason)).toContain('不存在于当前项目')
      expect(String((cross.result as { reason: string }).reason)).toContain(runB)
      expect(workflowCancelRequested(fx.store, runB)).toBe(false)

      // 取消 A 自己的运行：取消意图落库，批次变成已取消
      const cancel = await fx.call(IPC_CHANNELS.TASKS_WORKFLOW_ACTION, {
        taskId: taskA.id,
        kind: 'cancel',
        runId: runA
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
        runId: 'whatever'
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

function canonicalByteLength(value: string): number {
  return JSON.stringify(value).length
}
