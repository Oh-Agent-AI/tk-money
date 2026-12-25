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
 * - R2：AT-R01 限定异常收口到本次新 Run；AT-R02 覆盖事务内状态复核、候选缺失、双窗口相反决定
 *   与 A→B→下游输入的完整可信交付链。
 */
import { createHash } from 'node:crypto'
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
import { applyReviewDecision } from '../review/apply-review'
import { runTaskExecutor } from '../executor/task-executor'
import { ArtifactInputError, loadArtifactInputs } from '../executor/artifact-input'
import { setAgentRunStopBlock } from '../db/agent-runs'
import { STOP_BLOCK_TASK_GATE_PREFIX } from '../db/stop-block-guard'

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
    guardrails: runtime.guardrails,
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
  tag: string,
  options: { runId?: string | null; outputKey?: string } = {}
) {
  assetSeq += 1
  const filePath = join(dir, `candidate-${task.id}-${tag}-${assetSeq}.txt`)
  const content = `候选内容 ${tag} (${assetSeq})`
  writeFileSync(filePath, content, 'utf8')
  const asset = store.createAsset({
    projectId: task.projectId,
    taskId: task.id,
    runId: options.runId ?? null,
    kind: 'document',
    filePath,
    sha256: createHash('sha256').update(content).digest('hex'),
    versionNo: store.getNextAssetVersion(task.id),
    verificationStatus: 'pending_verification',
    metadataJson: JSON.stringify(options.outputKey ? { outputKey: options.outputKey } : {})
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

  it('Workflow 退回：开关关闭提示先启用宿主门禁；开启且调度明确接收才报 queued，并写调度审计', async () => {
    const fx = setup()
    const prevEnv = process.env[START_ENV]
    const requestWorkflowScheduling = vi.fn()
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
      const review = (target: { taskId: string; assetId: string }, feedback: string) => applyReviewDecision(
        {
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: join(fx.dir, 'data'),
          requestWorkflowScheduling
        },
        {
          taskId: target.taskId,
          decision: 'reject',
          feedback,
          actor: 'user',
          candidateArtifactId: target.assetId
        }
      )

      delete process.env[START_ENV]
      const offRes = await review(makeWf('WF 开关关'), '按意见返工')
      expect(offRes.receipt.rework).toBe('pending_manual')
      expect(offRes.receipt.runId).toBeNull()
      expect(offRes.receipt.message).toContain('需要宿主开启 ADE_WORKFLOW_KIT_START=1')
      expect(offRes.receipt.message).toContain('手动入口也受同一门禁限制')
      expect(requestWorkflowScheduling).not.toHaveBeenCalled()

      process.env[START_ENV] = '1'
      const on = makeWf('WF 开关开')
      requestWorkflowScheduling.mockReturnValueOnce({ accepted: true, alreadyRunning: false, blockedReason: null })
      const onRes = await review(on, '排队返工')
      expect(requestWorkflowScheduling).toHaveBeenCalledWith(fx.projectId)
      expect(onRes.receipt.rework).toBe('queued')
      expect(onRes.receipt.runId).toBeNull()
      expect(onRes.receipt.message).toContain('Project Loop 已接收返工调度')
      expect(onRes.receipt.message).toContain('已唤醒项目循环')
      expect(onRes.receipt.message).toContain('尚未登记新的 Workflow 运行')
      expect(fx.store.listAgentRuns(on.taskId)).toHaveLength(0)
      expect(fx.store.getTask(on.taskId)!.status).toBe('todo')
      expect(fx.store.listAuditLogs(fx.projectId, 50, on.taskId).some(
        (log) => log.action === 'task.review_rework_queued'
      )).toBe(true)
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
    } finally {
      if (prevEnv === undefined) delete process.env[START_ENV]
      else process.env[START_ENV] = prevEnv
      fx.dispose()
    }
  })

  it('Workflow 调度未确认接收：退回仍落 todo，但返回 start_failed，不显示已进入队列', async () => {
    const fx = setup()
    const prevEnv = process.env[START_ENV]
    try {
      process.env[START_ENV] = '1'
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'WF 调度拒收',
        taskType: 'general',
        execution: workflowExecution()
      })
      const result = await applyReviewDecision(
        {
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: join(fx.dir, 'data'),
          requestWorkflowScheduling: vi.fn(() => ({ accepted: false, alreadyRunning: false, blockedReason: null }))
        },
        {
          taskId,
          decision: 'reject',
          feedback: '调度边界退回',
          actor: 'user',
          candidateArtifactId: assetA.id
        }
      )
      expect(result.task.status).toBe('todo')
      expect(result.receipt.rework).toBe('start_failed')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.message).toContain('未接收返工调度')
      expect(result.receipt.message).not.toContain('已进入队列')
      const logs = fx.store.listAuditLogs(fx.projectId, 50, taskId)
      expect(logs.some((log) => log.action === 'task.review_rework_queued')).toBe(false)
      expect(logs.some((log) => log.action === 'task.review_rework_failed')).toBe(true)
    } finally {
      if (prevEnv === undefined) delete process.env[START_ENV]
      else process.env[START_ENV] = prevEnv
      fx.dispose()
    }
  })

  it('R5 项目暂停：保存退回并返回 pending_manual，不把暂停门禁误报为调度失败', async () => {
    const fx = setup()
    const prevEnv = process.env[START_ENV]
    try {
      process.env[START_ENV] = '1'
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'WF 暂停退回',
        taskType: 'general',
        execution: workflowExecution()
      })
      const result = await applyReviewDecision(
        {
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: join(fx.dir, 'data'),
          requestWorkflowScheduling: vi.fn(() => ({
            accepted: false,
            alreadyRunning: false,
            blockedReason: '项目已暂停，退回意见已保存；恢复执行后再调度'
          }))
        },
        { taskId, decision: 'reject', feedback: '暂停期间退回', actor: 'user', candidateArtifactId: assetA.id }
      )
      expect(result.task.status).toBe('todo')
      expect(result.task.reviewFeedback).toBe('暂停期间退回')
      expect(result.receipt).toMatchObject({ rework: 'pending_manual', workflowRunId: null })
      expect(result.receipt.message).toContain('项目已暂停')
    } finally {
      if (prevEnv === undefined) delete process.env[START_ENV]
      else process.env[START_ENV] = prevEnv
      fx.dispose()
    }
  })

  it('R5 调度后启动被拒：任务已停 needs_you 且没有新运行时返回 start_failed 与宿主原因', async () => {
    const fx = setup()
    const prevEnv = process.env[START_ENV]
    try {
      process.env[START_ENV] = '1'
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'WF 启动门禁拒绝',
        taskType: 'general',
        execution: workflowExecution()
      })
      const result = await applyReviewDecision(
        {
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: join(fx.dir, 'data'),
          requestWorkflowScheduling: vi.fn(() => {
            fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'bot', reason: '模拟 Workflow 启动门禁拒绝' })
            return { accepted: true, alreadyRunning: false, blockedReason: null }
          })
        },
        { taskId, decision: 'reject', feedback: '触发启动门禁', actor: 'user', candidateArtifactId: assetA.id }
      )
      expect(result.receipt).toMatchObject({ rework: 'start_failed', workflowRunId: null })
      expect(result.receipt.message).toContain('模拟 Workflow 启动门禁拒绝')
      expect(result.task.status).toBe('needs_you')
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


describe('AT-R01：返工只处理本次执行器返回的新 Run', () => {
  beforeEach(() => {
    mockRunTaskExecutor.mockReset()
  })

  it('历史 Run A 仍在 running、返工 Run B 已成功时，只返回 B 的回执，绝不修改 A', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R01 历史运行保留',
        taskType: 'general'
      })
      const runA = fx.store.createAgentRun({ taskId, status: 'running', errorMessage: '历史状态待恢复' })
      const beforeA = fx.store.getAgentRun(runA.id)!
      mockRunTaskExecutor.mockImplementationOnce(async () => {
        const runB = fx.store.createAgentRun({ taskId, status: 'succeeded', summary: 'B 已完成' })
        return { task: fx.store.getTask(taskId)!, run: runB }
      })

      const response = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '生成 B',
        actor: 'user',
        candidateArtifactId: assetA.id
      })

      expect(response.ok).toBe(true)
      const result = response.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('started')
      expect(result.receipt.runStatus).toBe('succeeded')
      expect(result.receipt.runId).not.toBe(runA.id)
      expect(fx.store.getAgentRun(runA.id)).toEqual(beforeA)
      expect(fx.store.getAgentRun(result.receipt.runId!)?.status).toBe('succeeded')
    } finally {
      fx.dispose()
    }
  })

  it('执行器违反结束契约返回 running 的新 Run B 时，只收口 B；同任务 Run A 保持原样', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R01 新运行异常收口',
        taskType: 'general'
      })
      const runA = fx.store.createAgentRun({ taskId, status: 'running' })
      const beforeA = fx.store.getAgentRun(runA.id)!
      let runBId = ''
      mockRunTaskExecutor.mockImplementationOnce(async () => {
        const runB = fx.store.createAgentRun({ taskId, status: 'running' })
        runBId = runB.id
        return { task: fx.store.getTask(taskId)!, run: runB }
      })

      const response = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '检查异常收口范围',
        actor: 'user',
        candidateArtifactId: assetA.id
      })

      expect(response.ok).toBe(true)
      const result = response.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('start_failed')
      expect(result.receipt.runId).toBe(runBId)
      expect(fx.store.getAgentRun(runBId)).toMatchObject({
        status: 'failed',
        errorMessage: '验收退回后的重试没有正常结束'
      })
      expect(fx.store.getAgentRun(runA.id)).toEqual(beforeA)
    } finally {
      fx.dispose()
    }
  })

  it('执行器返回返工前已存在的 Run 时不认作新回执，也不改写该历史 Run', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R01 旧回执拒绝',
        taskType: 'general'
      })
      const runA = fx.store.createAgentRun({ taskId, status: 'running' })
      const beforeA = fx.store.getAgentRun(runA.id)!
      mockRunTaskExecutor.mockResolvedValueOnce({ task: fx.store.getTask(taskId)!, run: runA })

      const response = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'reject',
        feedback: '拒绝旧回执',
        actor: 'user',
        candidateArtifactId: assetA.id
      })

      expect(response.ok).toBe(true)
      const result = response.result as ReviewTaskResult
      expect(result.receipt.rework).toBe('start_failed')
      expect(result.receipt.runId).toBeNull()
      expect(result.receipt.message).toContain('返工前已存在的 Run')
      expect(fx.store.getAgentRun(runA.id)).toEqual(beforeA)
    } finally {
      fx.dispose()
    }
  })
})

describe('AT-R02：双窗口验收绑定与事务内候选复核', () => {
  beforeEach(() => {
    mockRunTaskExecutor.mockReset()
    mockRunTaskExecutor.mockRejectedValue(new Error('测试未预期调用真实执行器'))
  })

  it('候选在事务前由 verified 变为 unplayable 时，事务内重读并拒绝，任务与候选都不能签收', () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R02 验证状态竞态',
        taskType: 'general',
        execution: humanExecution()
      })
      fx.store.updateAssetVerificationStatus(assetA.id, 'verified')

      let injected = false
      const originalExec = fx.store.db.exec.bind(fx.store.db)
      const execSpy = vi.spyOn(fx.store.db, 'exec').mockImplementation((sql: string) => {
        if (!injected && sql.startsWith('SAVEPOINT')) {
          injected = true
          fx.store.db.prepare("UPDATE assets SET verification_status = 'unplayable' WHERE id = ?").run(assetA.id)
        }
        originalExec(sql)
      })
      try {
        expect(() => fx.store.reviewTask({
          taskId,
          decision: 'approve',
          actor: 'user',
          candidateArtifactId: assetA.id,
          candidateVersionNo: assetA.versionNo
        })).toThrow('检查未通过')
      } finally {
        execSpy.mockRestore()
      }

      expect(injected).toBe(true)
      expect(fx.store.getTask(taskId)!.status).toBe('review')
      expect(fx.store.getAsset(assetA.id)!.verificationStatus).toBe('unplayable')
      const logs = fx.store.listAuditLogs(fx.projectId, 100, taskId)
      expect(logs.some((log) => log.action === 'task.review_approved')).toBe(false)
      expect(logs.some((log) => log.action === 'task.review_blocked' && String(log.reason).includes('检查未通过'))).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('任务绑定到不存在的候选时明确拒绝，不凭相同 ID 字符串签收', () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R02 候选不存在',
        execution: humanExecution()
      })
      const missingId = 'asset-missing-in-review'
      fx.store.db.exec('PRAGMA foreign_keys = OFF')
      fx.store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(missingId, taskId)
      fx.store.db.exec('PRAGMA foreign_keys = ON')

      for (const decision of ['approve', 'reject'] as const) {
        expect(() => fx.store.reviewTask({
          taskId,
          decision,
          feedback: decision === 'reject' ? '候选已经不存在' : undefined,
          actor: 'user',
          candidateArtifactId: missingId
        })).toThrow('不存在或已删除')
        expect(fx.store.getTask(taskId)!.status).toBe('review')
      }
      expect(fx.store.getAsset(assetA.id)).not.toBeNull()
    } finally {
      fx.dispose()
    }
  })

  it('退回在事务内撞上状态变化时同样留 task.review_blocked 审计（E2E-26）', () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'E2E-26 退回撞车留审计',
        execution: humanExecution()
      })
      let injected = false
      const originalExec = fx.store.db.exec.bind(fx.store.db)
      const execSpy = vi.spyOn(fx.store.db, 'exec').mockImplementation((sql: string) => {
        if (!injected && sql.startsWith('SAVEPOINT')) {
          injected = true
          fx.store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(taskId)
        }
        originalExec(sql)
      })
      try {
        expect(() => fx.store.reviewTask({
          taskId,
          decision: 'reject',
          feedback: '迟到的退回',
          actor: 'user',
          candidateArtifactId: assetA.id
        })).toThrow('任务状态已变化')
      } finally {
        execSpy.mockRestore()
      }
      const logs = fx.store.listAuditLogs(fx.projectId, 100, taskId)
      expect(logs.some((log) => log.action === 'task.review_blocked' && String(log.reason).includes('任务状态已变化'))).toBe(true)
      expect(logs.filter((log) => log.action === 'task.review_blocked')).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  })

  it('两个窗口同时提交同一候选的批准与退回时，只有第一个状态决定生效', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'AT-R02 双窗口相反决定',
        taskType: 'general',
        execution: humanExecution()
      })
      const [approve, reject] = await Promise.all([
        fx.call(IPC_CHANNELS.TASKS_REVIEW, {
          taskId,
          decision: 'approve',
          actor: 'user',
          candidateArtifactId: assetA.id,
          candidateVersionNo: assetA.versionNo
        }),
        fx.call(IPC_CHANNELS.TASKS_REVIEW, {
          taskId,
          decision: 'reject',
          feedback: '旧窗口退回',
          actor: 'user',
          candidateArtifactId: assetA.id,
          candidateVersionNo: assetA.versionNo
        })
      ])

      expect(approve.ok).toBe(true)
      expect(reject.ok).toBe(false)
      expect(String(reject.error)).toContain('待验收')
      expect(fx.store.getTask(taskId)!.status).toBe('done')
      const logs = fx.store.listAuditLogs(fx.projectId, 100, taskId)
      expect(logs.filter((log) => log.action === 'task.review_approved')).toHaveLength(1)
      expect(logs.some((log) => log.action === 'task.review_rejected')).toBe(false)
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
    } finally {
      fx.dispose()
    }
  })

  it('完整交付链路：Run A／候选 A 退回，Run B／候选 B 重新提交，旧决定失败，签收 B 后下游获得 B', async () => {
    const fx = setup()
    try {
      const producerExecution = humanExecution()
      producerExecution.expectedOutputs = [{ key: 'doc', kind: 'document', required: true, acceptanceCriteria: [] }]
      const producer = fx.store.createTask({
        projectId: fx.projectId,
        title: 'AT-R02 完整可信交付链',
        taskType: 'general',
        agentRole: 'research',
        execution: producerExecution
      })
      const runA = fx.store.createAgentRun({ taskId: producer.id, status: 'running' })
      fx.store.updateAgentRun(runA.id, { status: 'succeeded', finishedAt: new Date().toISOString() })
      const assetA = addCandidate(fx.store, fx.dir, producer, 'A', { runId: runA.id, outputKey: 'doc' })
      putInReview(fx.store, producer.id)

      const rejected = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId: producer.id,
        decision: 'reject',
        feedback: 'A 需要返工',
        actor: 'user',
        candidateArtifactId: assetA.id,
        candidateVersionNo: assetA.versionNo
      })
      expect(rejected.ok).toBe(true)
      expect((rejected.result as ReviewTaskResult).receipt.rework).toBe('pending_manual')

      const runB = fx.store.createAgentRun({ taskId: producer.id, status: 'succeeded', retryOfRunId: runA.id })
      const assetB = addCandidate(fx.store, fx.dir, fx.store.getTask(producer.id)!, 'B', {
        runId: runB.id,
        outputKey: 'doc'
      })
      putInReview(fx.store, producer.id)

      const stale = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId: producer.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: assetA.id,
        candidateVersionNo: assetA.versionNo
      })
      expect(stale.ok).toBe(false)
      expect(String(stale.error)).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
      expect(fx.store.getTask(producer.id)).toMatchObject({ status: 'review', targetArtifactId: assetB.id })

      const approved = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId: producer.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: assetB.id,
        candidateVersionNo: assetB.versionNo
      })
      expect(approved.ok).toBe(true)
      expect(fx.store.getTask(producer.id)!.status).toBe('done')
      expect(fx.store.getAsset(assetB.id)!.verificationStatus).toBe('verified')
      // R2-04：verified 是宿主对当前交付文件的技术核验结论，不是给已退回历史版本补记人工认可。
      expect(fx.store.getAsset(assetA.id)!.verificationStatus).toBe('pending_verification')
      expect(fx.store.getAgentRun(runA.id)!.status).toBe('succeeded')
      expect(fx.store.getAgentRun(runB.id)!.status).toBe('succeeded')

      const downstreamExecution = agentTextExecution()
      downstreamExecution.inputArtifactIds = [assetB.id]
      const downstream = fx.store.createTask({
        projectId: fx.projectId,
        title: '下游使用已验收 B',
        taskType: 'general',
        agentRole: 'research',
        execution: downstreamExecution
      })
      const inputs = loadArtifactInputs(fx.store, downstream, downstreamExecution)
      expect(inputs.artifacts.map((asset) => asset.id)).toEqual([assetB.id])
      expect(inputs.artifacts[0]).toMatchObject({ version: assetB.versionNo, source: 'accepted_input' })

      const staleInputExecution = agentTextExecution()
      staleInputExecution.inputArtifactIds = [assetA.id]
      const staleDownstream = fx.store.createTask({
        projectId: fx.projectId,
        title: '下游不得消费已退回 A',
        taskType: 'general',
        agentRole: 'research',
        execution: staleInputExecution
      })
      expect(() => loadArtifactInputs(fx.store, staleDownstream, staleInputExecution)).toThrow(ArtifactInputError)
      expect(() => loadArtifactInputs(fx.store, staleDownstream, staleInputExecution)).toThrow('INPUT_NOT_ACCEPTED')
      expect(mockRunTaskExecutor).not.toHaveBeenCalled()
    } finally {
      fx.dispose()
    }
  })
})


describe('R3：事务最终一致性与版本证据', () => {
  beforeEach(() => {
    mockRunTaskExecutor.mockReset()
    mockRunTaskExecutor.mockRejectedValue(new Error('测试未预期调用真实执行器'))
  })

  for (const decision of ['approve', 'reject'] as const) {
    it(`R2-01 ${decision}：SAVEPOINT 前新增停止阻断时最终事务拒绝，不改任务、候选、反馈或共享`, () => {
      const fx = setup()
      try {
        const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
          title: `R2-01 ${decision} 停止竞态`,
          taskType: 'general',
          execution: humanExecution()
        })
        const beforeTask = fx.store.getTask(taskId)!
        const beforeAsset = fx.store.getAsset(assetA.id)!
        let injected = false
        let injectedRunId = ''
        const originalExec = fx.store.db.exec.bind(fx.store.db)
        const execSpy = vi.spyOn(fx.store.db, 'exec').mockImplementation((sql: string) => {
          if (!injected && sql.startsWith('SAVEPOINT')) {
            injected = true
            const run = fx.store.createAgentRun({ taskId, status: 'failed' })
            injectedRunId = run.id
            setAgentRunStopBlock(fx.store, run.id, '停止未确认（事务边界注入）')
          }
          originalExec(sql)
        })
        try {
          expect(() => fx.store.reviewTask({
            taskId,
            decision,
            feedback: decision === 'reject' ? '停止竞态下退回' : undefined,
            actor: 'user',
            candidateArtifactId: assetA.id,
            candidateVersionNo: assetA.versionNo
          })).toThrow(STOP_BLOCK_TASK_GATE_PREFIX)
        } finally {
          execSpy.mockRestore()
        }

        expect(injected).toBe(true)
        expect(fx.store.getTask(taskId)).toEqual(beforeTask)
        expect(fx.store.getAsset(assetA.id)).toEqual(beforeAsset)
        expect(fx.store.listAgentRuns(taskId).map((run) => run.id)).toEqual([injectedRunId])
        expect(fx.store.getAgentRun(injectedRunId)?.stopBlockedReason).toContain('事务边界注入')
        expect(Number((fx.store.db.prepare('SELECT COUNT(*) AS n FROM collab_artifact_shares').get() as { n: number }).n)).toBe(0)
        const logs = fx.store.listAuditLogs(fx.projectId, 100, taskId)
        expect(logs.some((log) => log.action === 'task.review_approved')).toBe(false)
        expect(logs.some((log) => log.action === 'task.review_rejected')).toBe(false)
        expect(mockRunTaskExecutor).not.toHaveBeenCalled()
      } finally {
        fx.dispose()
      }
    })
  }

  it('R2-03：真实 IPC 只提供旧 candidateVersionNo 时拒绝；只提供当前版本号仍兼容并可验收', async () => {
    const fx = setup()
    try {
      const { taskId, assetA } = makeBoundReviewTask(fx.store, fx.dir, {
        title: 'R2-03 只带版本号',
        taskType: 'general',
        execution: humanExecution()
      })
      const assetB = addCandidate(fx.store, fx.dir, fx.store.getTask(taskId)!, 'B')
      expect(assetA.versionNo).toBe(1)
      expect(assetB.versionNo).toBe(2)

      const stale = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'approve',
        actor: 'user',
        candidateVersionNo: assetA.versionNo
      })
      expect(stale.ok).toBe(false)
      expect(String(stale.error)).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
      expect(String(stale.error)).toContain('v1')
      expect(fx.store.getTask(taskId)).toMatchObject({ status: 'review', targetArtifactId: assetB.id })
      expect(fx.store.getAsset(assetA.id)!.verificationStatus).toBe('pending_verification')
      expect(fx.store.getAsset(assetB.id)!.verificationStatus).toBe('pending_verification')

      const current = await fx.call(IPC_CHANNELS.TASKS_REVIEW, {
        taskId,
        decision: 'approve',
        actor: 'user',
        candidateVersionNo: assetB.versionNo
      })
      expect(current.ok).toBe(true)
      expect(fx.store.getTask(taskId)!.status).toBe('done')
      expect(fx.store.getAsset(assetA.id)!.verificationStatus).toBe('pending_verification')
      expect(fx.store.getAsset(assetB.id)!.verificationStatus).toBe('verified')
    } finally {
      fx.dispose()
    }
  })
})
