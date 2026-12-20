/**
 * 审查 FIX-01 / FIX-03 回归：退回绑定候选版本与真实执行回执。
 *
 * 覆盖审查复现路径：
 * - 双窗口：窗口 1 退回 A → 生成候选 B 进入 review → 窗口 2 针对 A 的迟到 reject 被宿主拒绝，
 *   不改变 B、任务状态、reviewFeedback、运行数、费用或旧退回审计；绑定候选的任务漏传/传 null
 *   candidateArtifactId 或版本号不符同样拒绝；历史无绑定候选任务单独兼容。
 * - 退回回执区分：人工待修改（pending_manual）、缺 Runtime 未自动启动、Workflow 开关关闭待修改 /
 *   开关开启进入队列等待调度（queued，均不伪造 runId）、直接执行有运行回执才报 started、
 *   执行器抛错或运行失败报 start_failed（退回本身已落库并写审计，IPC 返回结构化回执而非笼统报错）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseProposedExecution } from '../../shared/execution'
import { IPC_CHANNELS } from '../../shared/ipc'
import {
  REVIEW_CANDIDATE_CHANGED_PREFIX,
  type ReviewTaskResult,
  type Task,
  type TaskExecution
} from '../../shared/contracts'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import { runTaskExecutor } from '../executor/task-executor'

vi.mock('../executor/task-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../executor/task-executor')>()
  return { ...actual, runTaskExecutor: vi.fn() }
})

const mockRunTaskExecutor = vi.mocked(runTaskExecutor)
const START_ENV = 'ADE_WORKFLOW_KIT_START'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

interface RpcResult {
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-review-fix01-'))
  tempDirs.push(dir)
  const runtime = createUtilityRuntime({
    dataDir: join(dir, 'data'),
    dbPath: join(dir, 'ade.sqlite'),
    skillsDir: join(dir, 'no-skills')
  })
  const store = runtime.store
  const project = store.createProject({ name: '审查回归项目', category: '软件推广' })
  let seq = 0
  return {
    store,
    projectId: project.id,
    dir,
    call: async (method: string, params: unknown): Promise<RpcResult> =>
      (await runtime.handleRequest({ id: `req-${++seq}`, method, params })) as RpcResult,
    dispose: () => store.close()
  }
}

function humanExecution(): TaskExecution {
  const parsed = parseProposedExecution(
    { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [] },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function agentTextExecution(): TaskExecution {
  const parsed = parseProposedExecution(
    {
      mode: 'agent',
      executorId: 'generic_agent',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'doc', kind: 'document', required: true, acceptanceCriteria: [] }]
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

function workflowExecution(): TaskExecution {
  const parsed = parseProposedExecution(
    {
      mode: 'builtin',
      executorId: 'workflow_kit',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: { source: { from: 'literal', value: '审查回归输入' } },
        selectionReason: '审查 FIX-01 / FIX-03 回归'
      }
    },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

let assetSeq = 0
function addCandidate(
  store: AdeStore,
  dir: string,
  task: Task,
  tag: string
) {
  assetSeq += 1
  const filePath = join(dir, `candidate-${task.id}-${tag}-${assetSeq}.txt`)
  writeFileSync(filePath, `候选内容 ${tag} (${assetSeq})`, 'utf8')
  const asset = store.createAsset({
    projectId: task.projectId,
    taskId: task.id,
    runId: null,
    kind: 'document',
    filePath,
    sha256: `sha-${assetSeq}`,
    versionNo: store.getNextAssetVersion(task.id),
    verificationStatus: 'pending_verification',
    metadataJson: '{}'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id, blockedReason: null })
  return asset
}

function putInReview(store: AdeStore, taskId: string): void {
  store.db.prepare("UPDATE tasks SET status = 'review', completed_at = NULL WHERE id = ?").run(taskId)
}

function makeBoundReviewTask(
  store: AdeStore,
  dir: string,
  options: { title: string; taskType?: 'content' | 'general'; agentRole?: 'research' | 'creative'; execution?: TaskExecution }
) {
  const task = store.createTask({
    projectId: store.listProjects()[0]!.id,
    title: options.title,
    taskType: options.taskType ?? 'content',
    agentRole: options.agentRole ?? 'research',
    ...(options.execution ? { execution: options.execution } : {})
  })
  const asset = addCandidate(store, dir, task, 'A')
  putInReview(store, task.id)
  return { taskId: task.id, assetA: store.getAsset(asset.id)! }
}

describe('审查 FIX-01：退回绑定候选版本（宿主 + IPC）', () => {
  beforeEach(() => {
    mockRunTaskExecutor.mockReset()
    mockRunTaskExecutor.mockRejectedValue(new Error('测试未预期调用真实执行器'))
  })

  it('双窗口迟到退回：针对 A 的 reject 不能改变 B 所在任务的状态、反馈、费用或运行数，并留拦截审计', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '内容包 A→B',
        execution: humanExecution()
      })
      // 窗口 1 对候选 A 的退回生效
      const first = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '窗口1：A 的标题不对',
        actor: 'user',
        candidateArtifactId: assetA.id,
        candidateVersionNo: assetA.versionNo
      })
      expect(first.ok).toBe(true)
      expect(fx.store.getTask(taskId)!.status).toBe('todo')

      // 生成候选 B 并再次进入待验收
      const taskAfterA = fx.store.getTask(taskId)!
      const assetB = addCandidate(fx.store, fx.dir, taskAfterA, 'B')
      putInReview(fx.store, taskId)

      const before = fx.store.getTask(taskId)!
      const beforeRuns = fx.store.listAgentRuns(taskId).length
      const beforeRejectedAudits = fx.store
        .listAuditLogs(fx.projectId, 200, taskId)
        .filter((log) => log.action === 'task.review_rejected').length
      const beforeB = fx.store.getAsset(assetB.id)!

      // 窗口 2 仍拿着 A 的 ID 提交迟到退回（审查报告的复现操作）
      const stale = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '窗口2：针对 A 的迟到退回意见',
        actor: 'user',
        candidateArtifactId: assetA.id,
        candidateVersionNo: assetA.versionNo
      })
      expect(stale.ok).toBe(false)
      expect(String(stale.error)).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
      expect(String(stale.error)).toContain('旧审批不能退回')

      const after = fx.store.getTask(taskId)!
      expect(after.status).toBe('review')
      expect(after.targetArtifactId).toBe(assetB.id)
      expect(after.reviewFeedback).toBe(before.reviewFeedback)
      expect(after.actualCostUsd).toBe(before.actualCostUsd)
      expect(fx.store.listAgentRuns(taskId)).toHaveLength(beforeRuns)
      expect(fx.store.getAsset(assetB.id)).toEqual(beforeB)
      const logs = fx.store.listAuditLogs(fx.projectId, 200, taskId)
      expect(logs.filter((log) => log.action === 'task.review_rejected')).toHaveLength(beforeRejectedAudits)
      expect(
        logs.some(
          (log) =>
            log.action === 'task.review_blocked' &&
            String(log.reason).includes(REVIEW_CANDIDATE_CHANGED_PREFIX)
        )
      ).toBe(true)

      // 绑定候选的任务省略或传 null candidateArtifactId 的退回也拒绝；版本号不符拒绝
      const missing = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '漏传候选',
        actor: 'user'
      })
      expect(missing.ok).toBe(false)
      expect(String(missing.error)).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
      const explicitNull = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '传 null 候选',
        actor: 'user',
        candidateArtifactId: null
      })
      expect(explicitNull.ok).toBe(false)
      const wrongVersionNo = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '版本号不对',
        actor: 'user',
        candidateArtifactId: assetB.id,
        candidateVersionNo: assetB.versionNo + 1
      })
      expect(wrongVersionNo.ok).toBe(false)
      expect(fx.store.getTask(taskId)!.status).toBe('review')

      // 刷新后针对当前候选 B 的退回可以正常生效，并返回结构化回执
      const fresh = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '确认 B 后退回',
        actor: 'user',
        candidateArtifactId: assetB.id,
        candidateVersionNo: assetB.versionNo
      })
      expect(fresh.ok).toBe(true)
      const freshResult = fresh.result as ReviewTaskResult
      expect(freshResult.task.status).toBe('todo')
      expect(freshResult.task.reviewFeedback).toBe('确认 B 后退回')
      expect(freshResult.receipt.decision).toBe('reject')
    } finally {
      fx.dispose()
    }
  })

  it('历史无绑定候选任务单独兼容：省略 candidateArtifactId 或传 null 均可退回', () => {
    const fx = setup()
    try {
      const first = makeBoundReviewTask(fx.store, fx.dir, {
        title: '无候选历史任务 1',
        execution: humanExecution()
      })
      fx.store.db.prepare('UPDATE tasks SET target_artifact_id = NULL WHERE id = ?').run(first.taskId)
      const r1 = fx.store.reviewTask({ taskId: first.taskId, decision: 'reject', feedback: '兼容省略' })
      expect(r1.status).toBe('todo')

      const second = makeBoundReviewTask(fx.store, fx.dir, {
        title: '无候选历史任务 2',
        execution: humanExecution()
      })
      fx.store.db.prepare('UPDATE tasks SET target_artifact_id = NULL WHERE id = ?').run(second.taskId)
      const r2 = fx.store.reviewTask({
        taskId: second.taskId,
        decision: 'reject',
        feedback: '兼容 null',
        candidateArtifactId: null
      })
      expect(r2.status).toBe('todo')
    } finally {
      fx.dispose()
    }
  })

  it('批准的 candidateVersionNo 不匹配同样拒绝；通过 approve 与 reject 同一入口核对', () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '版本号核对',
        execution: humanExecution()
      })
      expect(() =>
        fx.store.reviewTask({
          taskId,
          decision: 'approve',
          candidateArtifactId: assetA.id,
          candidateVersionNo: assetA.versionNo + 5
        })
      ).toThrow(new RegExp(REVIEW_CANDIDATE_CHANGED_PREFIX))
      expect(fx.store.getTask(taskId)!.status).toBe('review')
    } finally {
      fx.dispose()
    }
  })
})

describe('审查 FIX-03：退回按真实执行回执反馈（不伪造已重新执行）', () => {
  beforeEach(() => {
    mockRunTaskExecutor.mockReset()
    mockRunTaskExecutor.mockRejectedValue(new Error('测试未预期调用真实执行器'))
  })

  it('人工任务：返回 pending_manual，不调用执行器，不声称已重新执行', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '人工任务',
        taskType: 'general',
        execution: humanExecution()
      })
      const res = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '人工重新整理',
        actor: 'user',
        candidateArtifactId: assetA.id
      })
      expect(res.ok).toBe(true)
      const result = res.result as ReviewTaskResult
      expect(result.task.status).toBe('todo')
      expect(result.receipt.rework).toBe('pending_manual')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.message).toContain('已退回待修改')
      expect(result.receipt.message).not.toContain('已退回并重新执行')
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
      expect(fx.store.listAgentRuns(taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('缺可用 Runtime：返回 pending_manual 并附缺口原因，不尝试启动', async () => {
    const fx = setup()
    try {
      fx.store.setRuntimeBinding({
        agentRole: 'research',
        runtimeId: 'local_builtin',
        projectId: fx.projectId
      })
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '缺 Runtime 的 Agent 任务',
        taskType: 'general',
        execution: agentTextExecution()
      })
      const res = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '补齐能力后重做',
        actor: 'user',
        candidateArtifactId: assetA.id
      })
      expect(res.ok).toBe(true)
      const result = res.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('pending_manual')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.message).toContain('未自动启动')
      expect(result.receipt.message).toContain('local_builtin')
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
      expect(fx.store.listAgentRuns(taskId)).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('Workflow 等待调度：START 开关关闭报 pending_manual；开启报 queued 且如实说明尚未启动运行、不伪造 AgentRun', async () => {
    const fx = setup()
    const prevEnv = process.env[START_ENV]
    try {
      const makeWf = (title: string) => {
        const task = fx.store.createTask({
          projectId: fx.projectId,
          title,
          taskType: 'general',
          agentRole: 'research',
          execution: workflowExecution()
        })
        const asset = addCandidate(fx.store, fx.dir, task, title)
        putInReview(fx.store, task.id)
        return { taskId: task.id, assetId: asset.id }
      }

      delete process.env[START_ENV]
      const off = makeWf('WF 开关关')
      const offRes = (await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId: off.taskId,
        decision: 'reject',
        feedback: '按意见返工',
        actor: 'user',
        candidateArtifactId: off.assetId
      })).result as ReviewTaskResult
      expect(offRes.receipt.rework).toBe('pending_manual')
      expect(offRes.receipt.runId).toBeNull()
      expect(offRes.receipt.message).toContain('ADE_WORKFLOW_KIT_START')

      process.env[START_ENV] = '1'
      const on = makeWf('WF 开关开')
      const onRes = (await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId: on.taskId,
        decision: 'reject',
        feedback: '排队返工',
        actor: 'user',
        candidateArtifactId: on.assetId
      })).result as ReviewTaskResult
      expect(onRes.receipt.rework).toBe('queued')
      expect(onRes.receipt.runId).toBeNull()
      expect(onRes.receipt.message).toContain('已进入队列')
      expect(onRes.receipt.message).toContain('尚未启动运行')
      expect(fx.store.listAgentRuns(on.taskId)).toHaveLength(0)
      expect(fx.store.getTask(on.taskId)!.status).toBe('todo')
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
    } finally {
      if (prevEnv === undefined) delete process.env[START_ENV]
      else process.env[START_ENV] = prevEnv
      fx.dispose()
    }
  })

  it('直接执行已启动：有真实运行回执才报 started 并附 runId', async () => {
    const fx = setup()
    try {
      // execution 为空的历史自动执行任务：canAutoExecute=true 且无 Runtime 契约缺口，便于精确检验 runTaskExecutor 回执
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '直接执行返工',
        taskType: 'general'
      })
      mockRunTaskExecutor.mockImplementationOnce(async () => {
        const run = fx.store.createAgentRun({
          taskId,
          status: 'succeeded',
          finishedAt: new Date().toISOString(),
          summary: '返工产物已生成'
        })
        return { task: fx.store.getTask(taskId)!, run }
      })

      const res = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '重做一版',
        actor: 'user',
        candidateArtifactId: assetA.id
      })
      expect(res.ok).toBe(true)
      const result = res.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('started')
      expect(result.receipt.runId).toBeTruthy()
      expect(result.receipt.runStatus).toBe('succeeded')
      expect(result.receipt.message).toContain(String(result.receipt.runId).slice(0, 12))
      expect(mockRunTaskExecutor).toHaveBeenCalledTimes(1)
      expect(fx.store.listAgentRuns(taskId)).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('启动失败：退回已生效落 todo 并写审计，receipt 报 start_failed，IPC 仍返回结构化结果供界面展示', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: '启动失败返工',
        taskType: 'general'
      })
      mockRunTaskExecutor.mockRejectedValueOnce(new Error('模拟 CLI 启动异常'))

      const res = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '尝试返工',
        actor: 'user',
        candidateArtifactId: assetA.id
      })
      expect(res.ok).toBe(true)
      const result = res.result as ReviewTaskResult
      expect(result.task.status).toBe('todo')
      expect(result.task.reviewFeedback).toBe('尝试返工')
      expect(result.receipt.rework).toBe('start_failed')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.message).toContain('退回理由已记录')
      expect(result.receipt.message).toContain('启动返工失败：模拟 CLI 启动异常')
      const audits = fx.store.listAuditLogs(fx.projectId, 50, taskId)
      expect(audits.some((log) => log.action === 'task.review_rework_failed')).toBe(true)
      expect(audits.some((log) => log.action === 'task.review_rejected')).toBe(true)
    } finally {
      fx.dispose()
    }
  })
})
