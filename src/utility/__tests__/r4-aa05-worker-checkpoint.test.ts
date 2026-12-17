/**
 * TK-Money V1.4 R4 AA-05-W：Worker（generic_agent）执行路径的检查点与续跑闸门。
 *
 * 全部为确定性测试：内存/临时 SQLite、注入的模型桩。没有真实模型调用、没有真实供应商
 * 回执，也没有把续跑重新接回 runWorkspaceAgent；不能据此声称 AT-27 / AT-51 通过。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSpec, Task } from '../../shared/contracts'
import {
  genericDocumentExecution,
  type ExecutionWithWorkspaceLimits
} from '../../shared/execution'
import { AdeStore } from '../db/store'
import {
  EMPTY_RUN_CHECKPOINT_USAGE,
  finishRunCheckpoint,
  getRunCheckpoint,
  listRunCheckpoints,
  type RunCheckpoint,
  type RunCheckpointExternalRequest
} from '../db/run-checkpoints'
import { runTaskExecutor } from '../executor/task-executor'
import {
  addWorkerAttemptUsage,
  getLatestWorkerCheckpoint,
  prepareWorkerCheckpointResume,
  saveWorkerWorkspaceCheckpoint,
  workerCheckpointConfigFingerprint,
  workerCheckpointContextFromResume,
  workerCheckpointPolicyFingerprint,
  workerCheckpointScopeKey,
  type WorkerWorkspaceCheckpointContext,
  type WorkerWorkspaceCheckpointSnapshot
} from '../executor/worker-checkpoints'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-worker-checkpoints-'))
  const dbPath = join(tempDir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const project = store.createProject({ name: 'AA05 Worker 检查点', category: '软件' })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  seedVerifiedCodexObservation(store)
  return { store, guardrails, project, dataDir: join(tempDir, 'data'), dbPath }
}

function output(key: string, required = true, kind: OutputSpec['kind'] = 'document'): OutputSpec {
  return { key, kind, required, acceptanceCriteria: [] }
}

function shaOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function workspaceExecution(
  expectedOutputs: OutputSpec[],
  extra: Partial<ExecutionWithWorkspaceLimits> = {}
): ExecutionWithWorkspaceLimits {
  return { ...genericDocumentExecution([]), runtimeMode: 'workspace', expectedOutputs, ...extra }
}

function respond<T>(req: StructuredCliRequest<T>, data: unknown): StructuredCliResult<T> {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'fake-worker-checkpoint-model',
    durationMs: 1
  }
}

/** 第 1 轮写草稿后，第 2 轮模拟临时供应商错误：留下 waiting 且仍剩 1 轮 / 23 个动作额度。 */
async function seedWaitingCheckpoint(
  f: ReturnType<typeof setup>
): Promise<{ execution: ExecutionWithWorkspaceLimits; task: Task; result: { task: Task; run: { id: string; inputVersion: string | null } }; checkpoint: RunCheckpoint }> {
  const execution = workspaceExecution([output('report')], { maxToolTurns: 3 })
  const task = f.store.createTask({
    projectId: f.project.id,
    title: 'AA05 Worker waiting with remaining budget',
    taskType: 'general',
    agentRole: 'coordinator',
    execution
  })
  let calls = 0
  const result = await runTaskExecutor({
    store: f.store,
    guardrails: f.guardrails,
    dataDir: f.dataDir,
    taskId: task.id,
    cliRunnerOverride: async (req) => {
      calls += 1
      if (calls === 1) {
        return respond(req, {
          actions: [{
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: 'report', body: 'saved draft body' }
          }]
        })
      }
      throw new Error('temporary provider failure')
    }
  })
  const checkpoint = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)
  if (!checkpoint) throw new Error('expected a worker checkpoint')
  return { execution, task, result, checkpoint }
}

function prepareOptions(
  f: ReturnType<typeof setup>,
  taskId: string,
  checkpoint: RunCheckpoint,
  over: Record<string, unknown> = {}
) {
  return {
    projectId: f.project.id,
    taskId,
    nowMs: Date.now(),
    owner: 'resume-1',
    leaseMs: 60_000,
    inputVersion: checkpoint.inputVersion,
    policyFingerprint: checkpoint.policyFingerprint,
    configFingerprint: checkpoint.configFingerprint,
    ...over
  }
}

/** 手工构造一条 Worker 检查点（用于隔离单项闸门条件）。 */
function seedManualCheckpoint(
  f: ReturnType<typeof setup>,
  over: { snapshot?: Partial<WorkerWorkspaceCheckpointSnapshot>; budget?: Record<string, unknown> } = {}
) {
  const task = f.store.createTask({
    projectId: f.project.id,
    title: 'AA05 Worker manual checkpoint',
    taskType: 'general',
    agentRole: 'coordinator'
  })
  const run = f.store.createAgentRun({
    taskId: task.id,
    projectId: f.project.id,
    agentRole: 'coordinator',
    runtimeId: 'cli_codex',
    status: 'running'
  })
  const context: WorkerWorkspaceCheckpointContext = {
    projectId: f.project.id,
    taskId: task.id,
    runId: run.id,
    inputVersion: 'worker-input-v1',
    policyFingerprint: 'worker-policy-v1',
    configFingerprint: 'worker-config-v1',
    budget: {
      maxToolTurns: 2,
      maxActionsPerRun: 5,
      maxWallClockMs: 60_000,
      maxCostUsd: 0,
      ...(over.budget ?? {})
    }
  }
  const saved = saveWorkerWorkspaceCheckpoint(f.store, context, {
    stopKind: 'turn_completed',
    status: 'waiting',
    turn: 1,
    usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 100, costUsd: 0 },
    acceptedOutputs: [],
    progressEvidence: ['manual:progress'],
    nextAction: '继续下一轮',
    reason: '手工测试快照',
    ...(over.snapshot ?? {})
  })
  return { task, run, context, checkpoint: saved.checkpoint }
}

describe('AA-05-W Worker 检查点写入：真实 generic_agent 路径', () => {
  it('预算耗尽时保存 waiting 检查点：关联、版本/指纹、累计用量、草稿、进展、下一步齐备', async () => {
    const f = setup()
    try {
      const execution = workspaceExecution([output('first'), output('second')], { maxToolTurns: 1 })
      const task = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 预算耗尽保存检查点',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const result = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [{
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: 'first', body: 'first body' }
          }]
        })
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_BUDGET_EXHAUSTED')

      const scopeKey = workerCheckpointScopeKey(f.project.id, task.id)
      const checkpoints = listRunCheckpoints(f.store, { scope: 'worker_workspace', scopeKey })
      // 同一 attempt（run）的轮次快照与终止快照只能更新同一行，不新增 seq。
      expect(checkpoints).toHaveLength(1)
      const cp = checkpoints[0]!
      expect(cp).toMatchObject({
        scope: 'worker_workspace',
        scopeKey,
        projectId: f.project.id,
        taskId: task.id,
        runId: result.run.id,
        attemptKey: result.run.id,
        seq: 1,
        status: 'waiting'
      })
      expect(cp.inputVersion).toBe(result.run.inputVersion)
      expect(cp.inputVersion).toBeTruthy()
      expect(cp.policyFingerprint).toBe(workerCheckpointPolicyFingerprint(execution, false))
      expect(cp.configFingerprint).toBe(workerCheckpointConfigFingerprint(
        f.store.getRuntimeBinding('coordinator', f.project.id), execution
      ))
      expect(cp.budget).toEqual({
        maxModelCalls: null,
        maxToolActions: null,
        maxWallClockMs: 180_000,
        maxCostUsd: 0,
        maxToolTurns: 1,
        maxActionsPerRun: 8
      })
      expect(cp.usage).toMatchObject({
        modelCalls: 1,
        turnsUsed: 1,
        toolCallsUsed: 1,
        toolActions: 1,
        costUsd: null,
        reservedCostUsd: 0
      })
      expect(cp.usage.wallClockMs).toBeGreaterThanOrEqual(0)
      expect(cp.acceptedOutputs).toEqual([{
        type: 'worker_workspace_draft',
        key: 'first',
        sha256: shaOf('first body'),
        size: Buffer.byteLength('first body', 'utf8'),
        version: 1,
        status: 'staged'
      }])
      expect(cp.progressEvidence).toContain(`delivery_write:first:${shaOf('first body')}`)
      expect(cp.pendingActions).toEqual([])
      expect(cp.externalRequests).toEqual([])
      expect(cp.nextAction).toContain('second')
      expect(cp.reason).toContain('WORKSPACE_BUDGET_EXHAUSTED')
      expect(cp.leaseOwner).toBeNull()
      expect(cp.leaseVersion).toBe(0)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('工具动作预算耗尽时记录未决动作，而不是静默丢弃即将执行的动作', async () => {
    const f = setup()
    try {
      const execution = workspaceExecution([output('report')], {
        maxToolTurns: 3, maxActionsPerTurn: 2, maxActionsPerRun: 2
      })
      const task = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 动作预算耗尽',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      let calls = 0
      const result = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          const write = {
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: 'report', body: 'budget-limited body' }
          }
          return respond(req, { actions: calls === 1 ? [write] : [write, write] })
        }
      })
      expect(result.run.status).toBe('failed')
      const cp = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)!
      expect(cp.status).toBe('waiting')
      expect(cp.reason).toContain('达到 2 个工具动作预算')
      expect(cp.usage.toolCallsUsed).toBe(2)
      expect(cp.usage.turnsUsed).toBe(2)
      expect(cp.pendingActions).toEqual([{
        id: 'turn-2-action-1',
        kind: 'action',
        reason: expect.stringContaining('达到 2 个工具动作预算')
      }])
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('可恢复拒绝耗尽后保存 waiting 检查点；中断（AbortError）保存 cancelled 检查点', async () => {
    const f = setup()
    try {
      const execution = workspaceExecution([output('report')], { maxToolTurns: 5 })
      const task = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 可恢复拒绝耗尽',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const failed = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [{
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: 'not_declared', body: 'nope' }
          }]
        })
      })
      expect(failed.run.status).toBe('failed')
      expect(failed.run.errorMessage).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      let cp = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)!
      expect(cp.status).toBe('waiting')
      expect(cp.reason).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      expect(cp.usage).toMatchObject({ modelCalls: 3, turnsUsed: 3, toolCallsUsed: 3, costUsd: null })

      const abortTask = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 中断',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: workspaceExecution([output('report')], { maxToolTurns: 2 })
      })
      const cancelled = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: abortTask.id,
        cliRunnerOverride: async () => {
          const error = new Error('cancelled during worker model call')
          error.name = 'AbortError'
          throw error
        }
      })
      expect(cancelled.run.status).toBe('cancelled')
      cp = getLatestWorkerCheckpoint(f.store, f.project.id, abortTask.id)!
      expect(cp.status).toBe('cancelled')
      expect(cp.reason).toContain('受控工作区运行被取消')
      expect(cp.usage).toMatchObject({ modelCalls: 1, turnsUsed: 1, toolCallsUsed: 0, costUsd: null })
      expect(cp.nextAction).toBeNull()
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('成功执行后检查点收口为 completed，并记录宿主已登记产物；之后不可再续跑', async () => {
    const f = setup()
    try {
      const execution = workspaceExecution([output('report')], { maxToolTurns: 2 })
      const task = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 成功收口',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      let calls = 0
      const result = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'report', body: 'completed report body' }
              }]
            })
          }
          return respond(req, { actions: [{ action: 'finish', summary: '交付完成' }] })
        }
      })
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')
      const cp = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)!
      expect(cp.status).toBe('completed')
      expect(cp.usage).toMatchObject({ modelCalls: 2, turnsUsed: 2, toolCallsUsed: 1, costUsd: null })
      expect(cp.usage.costUsd).toBeNull()
      expect(cp.nextAction).toBeNull()
      const asset = f.store.getAsset(result.run.artifactIds[0]!)!
      expect(cp.acceptedOutputs).toEqual([{
        type: 'worker_workspace_asset',
        assetId: asset.id,
        key: 'report',
        kind: asset.kind,
        sha256: asset.sha256,
        versionNo: asset.versionNo
      }])
      const blocked = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, cp, {
        reconciledCostUsd: 0.25
      }))
      expect(blocked).toMatchObject({ allowed: false, code: 'NOT_RESUMABLE' })
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('推理模式也落检查点：失败为 waiting/费用未知，成功收口为 completed', async () => {
    const f = setup()
    try {
      const failedTask = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 推理失败',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: genericDocumentExecution([])
      })
      const failed = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: failedTask.id,
        cliRunnerOverride: async () => { throw new Error('inference backend down') }
      })
      expect(failed.run.status).toBe('failed')
      let cp = getLatestWorkerCheckpoint(f.store, f.project.id, failedTask.id)!
      expect(cp.status).toBe('waiting')
      expect(cp.reason).toContain('inference backend down')
      // REL-07：推理/原生路径只记录一次宿主请求；内部工具调用未知记 null（不冒充 0），
      // 费用未知保持 null，来源/覆盖范围/成本可知性写入同一份账本。
      expect(cp.usage).toMatchObject({
        modelCalls: 1,
        hostRequests: 1,
        turnsUsed: 1,
        toolCallsUsed: null,
        toolActions: null,
        costUsd: null,
        costStatus: 'unknown',
        usageSource: 'host_request',
        usageCoverage: 'unknown'
      })
      expect(cp.budget.maxModelCalls).toBe(1)

      const okTask = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05 Worker 推理成功',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: genericDocumentExecution([])
      })
      const ok = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: okTask.id,
        cliRunnerOverride: async (req) => respond(req, { summary: '已完成', body: '推理交付正文' })
      })
      expect(ok.run.status).toBe('succeeded')
      cp = getLatestWorkerCheckpoint(f.store, f.project.id, okTask.id)!
      expect(cp.status).toBe('completed')
      expect(cp.acceptedOutputs).toContainEqual(expect.objectContaining({
        type: 'worker_workspace_asset', assetId: ok.run.artifactIds[0]
      }))
    } finally {
      f.store.close()
    }
  }, 30_000)
})

describe('AA-05-W Worker 检查点持久化、续跑闸门与租约围栏', () => {
  it('关闭并重新打开 SQLite 后，最新 Worker 检查点仍可读取并用于闸门', async () => {
    const f = setup()
    const { task, checkpoint: before } = await seedWaitingCheckpoint(f)
    f.store.close()
    const reopened = new AdeStore(f.dbPath)
    try {
      const after = getLatestWorkerCheckpoint(reopened, f.project.id, task.id)
      expect(after).not.toBeNull()
      expect(after).toMatchObject({
        id: before.id,
        projectId: before.projectId,
        taskId: before.taskId,
        runId: before.runId,
        seq: before.seq,
        status: 'waiting',
        inputVersion: before.inputVersion,
        policyFingerprint: before.policyFingerprint,
        configFingerprint: before.configFingerprint
      })
      expect(after!.usage).toEqual(before.usage)
      expect(after!.budget).toEqual(before.budget)
      expect(after!.acceptedOutputs).toEqual(before.acceptedOutputs)
      expect(after!.progressEvidence).toEqual(before.progressEvidence)
      // 重新打开后也不把未知费用当 0：不给对账金额时仍被阻断。
      const blocked = prepareWorkerCheckpointResume(reopened, prepareOptions(f, task.id, after!))
      expect(blocked).toMatchObject({ allowed: false, code: 'COST_UNKNOWN' })
    } finally {
      reopened.close()
    }
  }, 30_000)

  it('输入版本、权限/策略指纹、配置指纹任一变化都拒绝旧检查点，且不领取租约', async () => {
    const f = setup()
    try {
      const { task, checkpoint } = await seedWaitingCheckpoint(f)
      const base = prepareOptions(f, task.id, checkpoint, { reconciledCostUsd: 0.5 })
      const inputChanged = prepareWorkerCheckpointResume(f.store, { ...base, inputVersion: 'stale-input' })
      expect(inputChanged).toMatchObject({ allowed: false, code: 'INPUT_VERSION_CHANGED' })
      const policyChanged = prepareWorkerCheckpointResume(f.store, { ...base, policyFingerprint: 'changed-policy' })
      expect(policyChanged).toMatchObject({ allowed: false, code: 'POLICY_CHANGED' })
      const configChanged = prepareWorkerCheckpointResume(f.store, { ...base, configFingerprint: 'changed-config' })
      expect(configChanged).toMatchObject({ allowed: false, code: 'CONFIG_CHANGED' })
      const after = getRunCheckpoint(f.store, checkpoint.id)!
      expect(after.status).toBe('waiting')
      expect(after.leaseVersion).toBe(0)
      expect(after.leaseOwner).toBeNull()
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('未知费用阻断续跑；给出对账金额才放行，并返回跨尝试累计用量与剩余额度', async () => {
    const f = setup()
    try {
      const { task, result, checkpoint } = await seedWaitingCheckpoint(f)
      const unknown = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint))
      expect(unknown).toMatchObject({ allowed: false, code: 'COST_UNKNOWN' })
      const allowed = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        reconciledCostUsd: 0.5
      }))
      expect(allowed.allowed).toBe(true)
      if (!allowed.allowed) throw new Error(allowed.reason)
      expect(allowed.usage).toMatchObject({
        modelCalls: 2,
        turnsUsed: 2,
        toolCallsUsed: 1,
        costUsd: 0.5
      })
      expect(allowed.remaining.toolTurns).toBe(1)
      expect(allowed.remaining.actionsPerRun).toBe(23)
      expect(allowed.attemptLimits).toMatchObject({ maxToolTurns: 1, maxActionsPerRun: 23 })
      expect(allowed.lease.leaseVersion).toBe(1)
      expect(allowed.lease.leaseOwner).toBe('resume-1')
      expect(allowed.progressEvidence).toEqual(checkpoint.progressEvidence)
      expect(result.run.inputVersion).toBe(checkpoint.inputVersion)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('跨尝试累计不重置：续跑后新尝试用量相加，额度耗尽后被 QUOTA_EXHAUSTED 阻断', async () => {
    const f = setup()
    try {
      const { task, result, checkpoint } = await seedWaitingCheckpoint(f)
      const resume = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        reconciledCostUsd: 0.5
      }))
      expect(resume.allowed).toBe(true)
      if (!resume.allowed) throw new Error(resume.reason)

      const nextRun = f.store.createAgentRun({
        taskId: task.id,
        projectId: f.project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        status: 'running'
      })
      const context = workerCheckpointContextFromResume({
        projectId: f.project.id,
        taskId: task.id,
        runId: nextRun.id,
        inputVersion: result.run.inputVersion!,
        policyFingerprint: checkpoint.policyFingerprint!,
        configFingerprint: checkpoint.configFingerprint!,
        budget: checkpoint.budget,
        resume
      })
      const saved = saveWorkerWorkspaceCheckpoint(f.store, context, {
        stopKind: 'turn_completed',
        status: 'active',
        turn: 1,
        usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 5, costUsd: null },
        acceptedOutputs: [],
        progressEvidence: ['manual:second-attempt-progress'],
        nextAction: '继续',
        reason: '第二次尝试快照'
      })
      expect(saved.created).toBe(true)
      expect(saved.checkpoint.id).not.toBe(checkpoint.id)
      expect(saved.checkpoint.seq).toBe(checkpoint.seq + 1)
      expect(saved.checkpoint.attemptKey).toBe(nextRun.id)
      // 累计：2 轮模型调用 + 1 次新尝试；旧 1 个工具动作 + 新 1 个；费用仍未知（新尝试未知）。
      expect(saved.checkpoint.usage).toMatchObject({
        modelCalls: 3,
        turnsUsed: 3,
        toolCallsUsed: 2,
        costUsd: null
      })
      expect(saved.checkpoint.usage.wallClockMs).toBeGreaterThanOrEqual(checkpoint.usage.wallClockMs + 5)
      expect(saved.checkpoint.progressEvidence).toEqual(expect.arrayContaining([
        ...checkpoint.progressEvidence,
        'manual:second-attempt-progress'
      ]))
      expect(saved.checkpoint.acceptedOutputs).toEqual(checkpoint.acceptedOutputs)

      // 3 轮总额度已全部消耗：即便补上对账金额，也不能再续跑。
      const exhausted = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, saved.checkpoint, {
        reconciledCostUsd: 0.5
      }))
      expect(exhausted).toMatchObject({ allowed: false, code: 'QUOTA_EXHAUSTED' })

      finishRunCheckpoint(f.store, resume.lease, 'superseded', { reason: '已由后续尝试接续' })
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('没有新增进展时拒绝（NO_NEW_PROGRESS）；提供新增进展后才放行', async () => {
    const f = setup()
    try {
      const { task, checkpoint } = seedManualCheckpoint(f, {
        snapshot: { progressEvidence: [], usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 100, costUsd: 0 } }
      })
      const blocked = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint))
      expect(blocked).toMatchObject({ allowed: false, code: 'NO_NEW_PROGRESS' })
      const allowed = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        newProgress: ['manual:new-evidence']
      }))
      expect(allowed.allowed).toBe(true)
      if (!allowed.allowed) throw new Error(allowed.reason)
      expect(allowed.progressEvidence).toEqual(['manual:new-evidence'])
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('外部请求回执缺失/未知时阻断；settled 回执对账后才放行并释放预占', async () => {
    const f = setup()
    try {
      const externalRequests: RunCheckpointExternalRequest[] = [{
        requestId: 'worker-ext-1',
        provider: 'provider-x',
        status: 'unknown',
        reservedUsd: 1,
        amountUsd: null,
        receiptRef: null
      }]
      const { task, checkpoint } = seedManualCheckpoint(f, {
        snapshot: {
          usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 100, costUsd: 0, reservedCostUsd: 1 },
          externalRequests,
          progressEvidence: ['manual:progress']
        }
      })
      expect(prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint))).toMatchObject({
        allowed: false, code: 'EXTERNAL_RECEIPT_MISSING'
      })
      expect(prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        externalReceipts: [{ requestId: 'worker-ext-1', status: 'unknown' }]
      }))).toMatchObject({ allowed: false, code: 'EXTERNAL_RESULT_UNKNOWN' })
      const allowed = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        externalReceipts: [{ requestId: 'worker-ext-1', status: 'settled', amountUsd: 1, receiptRef: 'receipt-1' }]
      }))
      expect(allowed.allowed).toBe(true)
      if (!allowed.allowed) throw new Error(allowed.reason)
      expect(allowed.usage.costUsd).toBe(1)
      expect(allowed.usage.reservedCostUsd).toBe(0)
      expect(allowed.externalRequests[0]).toMatchObject({
        requestId: 'worker-ext-1', status: 'settled', amountUsd: 1, receiptRef: 'receipt-1'
      })
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('租约未过期时阻断；过期后可被新 owner 接管并 bump leaseVersion，旧租约回写被围栏拒绝', async () => {
    const f = setup()
    try {
      const { task, checkpoint } = await seedWaitingCheckpoint(f)
      const t0 = Date.now()
      const first = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        reconciledCostUsd: 0.5, nowMs: t0, owner: 'owner-1', leaseMs: 1_000
      }))
      expect(first.allowed).toBe(true)
      if (!first.allowed) throw new Error(first.reason)
      expect(first.lease.leaseVersion).toBe(1)

      const held = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        reconciledCostUsd: 0.5, nowMs: t0, owner: 'owner-2', leaseMs: 1_000
      }))
      expect(held).toMatchObject({ allowed: false, code: 'LEASE_HELD' })
      expect(getRunCheckpoint(f.store, checkpoint.id)!.leaseVersion).toBe(1)

      const taken = prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, checkpoint, {
        reconciledCostUsd: 0.5, nowMs: t0 + 1_001, owner: 'owner-2', leaseMs: 1_000
      }))
      expect(taken.allowed).toBe(true)
      if (!taken.allowed) throw new Error(taken.reason)
      expect(taken.lease.leaseVersion).toBe(2)
      expect(taken.lease.leaseOwner).toBe('owner-2')

      // 旧 owner-1 的租约版本已过期：终态回写必须失败，不能覆盖 owner-2 的接管。
      expect(finishRunCheckpoint(f.store, first.lease, 'completed', { reason: 'stale write' })).toBeNull()
      expect(getRunCheckpoint(f.store, checkpoint.id)!.status).toBe('waiting')
      const finished = finishRunCheckpoint(f.store, taken.lease, 'completed', { reason: 'fresh write' })
      expect(finished?.status).toBe('completed')
      expect(finished?.leaseOwner).toBeNull()
      expect(prepareWorkerCheckpointResume(f.store, prepareOptions(f, task.id, finished!, {
        reconciledCostUsd: 0.5
      }))).toMatchObject({ allowed: false, code: 'NOT_RESUMABLE' })
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('幂等重放：同一 attemptKey 重复保存只更新同一行，不新增 seq，不重复累计', async () => {
    const f = setup()
    try {
      const { task, result, checkpoint } = await seedWaitingCheckpoint(f)
      const context: WorkerWorkspaceCheckpointContext = {
        projectId: f.project.id,
        taskId: task.id,
        runId: result.run.id,
        inputVersion: checkpoint.inputVersion!,
        policyFingerprint: checkpoint.policyFingerprint!,
        configFingerprint: checkpoint.configFingerprint!,
        budget: checkpoint.budget
      }
      const replay = saveWorkerWorkspaceCheckpoint(f.store, context, {
        stopKind: 'failed',
        status: 'waiting',
        turn: 2,
        usage: {
          modelCalls: checkpoint.usage.modelCalls,
          turnsUsed: checkpoint.usage.turnsUsed,
          toolCallsUsed: checkpoint.usage.toolCallsUsed,
          wallClockMs: checkpoint.usage.wallClockMs,
          costUsd: null
        },
        acceptedOutputs: checkpoint.acceptedOutputs,
        progressEvidence: checkpoint.progressEvidence,
        nextAction: checkpoint.nextAction,
        reason: '重放同一 attempt'
      })
      expect(replay.created).toBe(false)
      expect(replay.checkpoint.id).toBe(checkpoint.id)
      expect(replay.checkpoint.seq).toBe(checkpoint.seq)
      expect(replay.checkpoint.usage).toEqual(checkpoint.usage)
      expect(listRunCheckpoints(f.store, {
        scope: 'worker_workspace', scopeKey: workerCheckpointScopeKey(f.project.id, task.id)
      })).toHaveLength(1)
      const replayAgain = saveWorkerWorkspaceCheckpoint(f.store, context, {
        stopKind: 'failed', status: 'waiting', turn: 2,
        usage: {
          modelCalls: checkpoint.usage.modelCalls,
          turnsUsed: checkpoint.usage.turnsUsed,
          toolCallsUsed: checkpoint.usage.toolCallsUsed,
          wallClockMs: checkpoint.usage.wallClockMs,
          costUsd: null
        },
        acceptedOutputs: checkpoint.acceptedOutputs,
        progressEvidence: checkpoint.progressEvidence,
        nextAction: checkpoint.nextAction,
        reason: '再次重放同一 attempt'
      })
      expect(replayAgain.checkpoint.id).toBe(checkpoint.id)
      expect(replayAgain.checkpoint.usage).toEqual(checkpoint.usage)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('纯函数：累计跨尝试用量不重置，未知费用保持 null（绝不按 0）', () => {
    const first = addWorkerAttemptUsage(null, {
      modelCalls: 2, turnsUsed: 2, toolCallsUsed: 3, wallClockMs: 100
    })
    expect(first).toMatchObject({
      modelCalls: 2, turnsUsed: 2, toolCallsUsed: 3, toolActions: 3, wallClockMs: 100, costUsd: null
    })
    const known = addWorkerAttemptUsage(
      { ...first, costUsd: 0.25 },
      { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 2, wallClockMs: 50, costUsd: 0.5 }
    )
    expect(known).toMatchObject({
      modelCalls: 3, turnsUsed: 3, toolCallsUsed: 5, costUsd: 0.75, wallClockMs: 150
    })
    const unknownAgain = addWorkerAttemptUsage(known, {
      modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 10
    })
    expect(unknownAgain.costUsd).toBeNull()
    expect(unknownAgain.modelCalls).toBe(4)
    expect(EMPTY_RUN_CHECKPOINT_USAGE.costUsd).toBe(0)
  }, 30_000)
})