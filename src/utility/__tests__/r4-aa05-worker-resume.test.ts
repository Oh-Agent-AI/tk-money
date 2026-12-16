/**
 * TK-Money V1.4 R4 AA-05-R：Worker 检查点接回 runTaskExecutor 的真实续跑切片。
 *
 * 全部为确定性测试（临时 SQLite、注入 fake cliRunner，无真实模型/供应商调用）。
 * 不声称 AT-51（真实 72 小时演练）通过。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSpec } from '../../shared/contracts'
import { genericDocumentExecution, type ExecutionWithWorkspaceLimits } from '../../shared/execution'
import { AdeStore } from '../db/store'
import {
  finishRunCheckpoint,
  getRunCheckpoint,
  listRunCheckpoints,
  type RunCheckpoint,
  type RunCheckpointExternalRequest
} from '../db/run-checkpoints'
import { runTaskExecutor } from '../executor/task-executor'
import { genericAgentCheckpointFacts } from '../executor/generic-agent'
import {
  getLatestWorkerCheckpoint,
  prepareWorkerCheckpointResume,
  saveWorkerWorkspaceCheckpoint,
  workerCheckpointContextFromResume,
  workerCheckpointScopeKey,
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
  tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-worker-resume-'))
  const dbPath = join(tempDir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const project = store.createProject({ name: 'AA05 Worker 续跑', category: '软件' })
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
    modelUsed: 'fake-worker-resume-model',
    durationMs: 1
  }
}

const DRAFT_BODY = 'AA05-R 续跑草稿正文'

/** 第一次 attempt 用 attemptBudget.maxToolTurns=1 提前截断：预算原授权仍剩 1 轮 / 15 个动作。 */
async function seedBudgetExhausted(f: ReturnType<typeof setup>) {
  const execution = workspaceExecution([output('report')], { maxToolTurns: 2 })
  const task = f.store.createTask({
    projectId: f.project.id,
    title: 'AA05-R 预算耗尽后续跑',
    taskType: 'general',
    agentRole: 'coordinator',
    execution
  })
  const first = await runTaskExecutor({
    store: f.store,
    guardrails: f.guardrails,
    dataDir: f.dataDir,
    taskId: task.id,
    attemptBudget: { maxToolTurns: 1 },
    cliRunnerOverride: async (req) => respond(req, {
      actions: [{
        action: 'tool',
        toolId: 'agent_write_delivery',
        input: { key: 'report', body: DRAFT_BODY }
      }]
    })
  })
  const checkpoint = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)
  if (!checkpoint) throw new Error('expected an AA05 worker checkpoint')
  return { execution, task, first, checkpoint }
}

/** 手工造一条与当前输入/配置一致、已有一轮用量与进展的 waiting 检查点，用于逐项闸门矩阵。 */
function seedManualWaitingCheckpoint(f: ReturnType<typeof setup>, over: {
  policyFingerprint?: string
  usage?: WorkerWorkspaceCheckpointSnapshot['usage']
  externalRequests?: RunCheckpointExternalRequest[]
  progressEvidence?: string[]
} = {}) {
  const execution = workspaceExecution([output('report')], { maxToolTurns: 2 })
  const task = f.store.createTask({
    projectId: f.project.id,
    title: 'AA05-R 闸门矩阵',
    taskType: 'general',
    agentRole: 'coordinator',
    execution
  })
  const facts = genericAgentCheckpointFacts({
    store: f.store, task, execution: task.execution!,
    binding: f.store.getRuntimeBinding('coordinator', f.project.id)
  })
  const oldRun = f.store.createAgentRun({
    taskId: task.id, projectId: f.project.id, agentRole: 'coordinator',
    runtimeId: 'cli_codex', status: 'failed'
  })
  const saved = saveWorkerWorkspaceCheckpoint(f.store, {
    projectId: f.project.id,
    taskId: task.id,
    runId: oldRun.id,
    inputVersion: facts.inputVersion,
    policyFingerprint: over.policyFingerprint ?? facts.policyFingerprint,
    configFingerprint: facts.configFingerprint,
    budget: facts.budget
  }, {
    stopKind: 'turn_completed',
    status: 'waiting',
    turn: 1,
    usage: over.usage ?? { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 0, wallClockMs: 10, costUsd: 0 },
    acceptedOutputs: [],
    progressEvidence: over.progressEvidence ?? ['manual:progress'],
    externalRequests: over.externalRequests ?? [],
    nextAction: '继续',
    reason: '手工闸门矩阵检查点'
  })
  return { task, checkpoint: saved.checkpoint }
}

describe('AA-05-R Worker 检查点真实续跑入口', () => {
  it('预算耗尽后从检查点续跑成功：继承 usage、原授权预算，并恢复草稿', async () => {
    const f = setup()
    try {
      const seed = await seedBudgetExhausted(f)
      expect(seed.first.run.status).toBe('failed')
      expect(seed.checkpoint.status).toBe('waiting')
      expect(seed.checkpoint.usage).toMatchObject({
        modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, costUsd: null
      })
      expect(seed.checkpoint.budget).toMatchObject({ maxToolTurns: 2, maxActionsPerRun: 16 })
      const runsBefore = f.store.listAgentRuns(seed.task.id).length
      expect(runsBefore).toBe(1)

      // 未知费用先被真实入口阻断：不创建 AgentRun，也不领取租约。
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        cliRunnerOverride: async () => { throw new Error('cost gate must block before CLI') }
      })).rejects.toMatchObject({ code: 'COST_UNKNOWN' })
      const blocked = getRunCheckpoint(f.store, seed.checkpoint.id)!
      expect(blocked.status).toBe('waiting')
      expect(blocked.leaseVersion).toBe(0)
      expect(blocked.leaseOwner).toBeNull()
      expect(f.store.listAgentRuns(seed.task.id)).toHaveLength(runsBefore)

      const prompts: string[] = []
      let calls = 0
      let resumedTimeoutMs: number | undefined
      const resumed = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5, attemptCostUsd: 0.25, leaseMs: 60_000 },
        cliRunnerOverride: async (req) => {
          calls += 1
          prompts.push(req.prompt)
          resumedTimeoutMs = req.timeoutMs
          return respond(req, { actions: [{ action: 'finish', summary: '续跑交付完成' }] })
        }
      })
      expect(calls).toBe(1)
      expect(resumed.run.status).toBe('succeeded')
      expect(resumed.task.status).toBe('review')
      // 恢复草稿：续跑首轮的 prompt 里已有旧 attempt 的草稿摘要（key/sha256）。
      expect(prompts[0]).toContain('当前草稿摘要')
      expect(prompts[0]).toContain(shaOf(DRAFT_BODY))
      // 新 attempt 的轮次/动作/墙钟上限 = 原授权剩余额，不重置。
      expect(prompts[0]).toContain('当前轮次：1/1')
      expect(prompts[0]).toContain('剩余工具动作预算：15/15')
      const remainingWallClockMs = seed.checkpoint.budget.maxWallClockMs! - seed.checkpoint.usage.wallClockMs
      expect(resumedTimeoutMs).toBeDefined()
      expect(resumedTimeoutMs!).toBeGreaterThan(0)
      expect(resumedTimeoutMs!).toBeLessThanOrEqual(remainingWallClockMs)
      // finish 没有再写草稿，交付仍来自恢复的旧草稿文件。
      const asset = f.store.getAsset(resumed.run.artifactIds[0]!)!
      expect(readFileSync(asset.filePath, 'utf8')).toContain(DRAFT_BODY)

      const checkpoints = listRunCheckpoints(f.store, {
        scope: 'worker_workspace', scopeKey: workerCheckpointScopeKey(f.project.id, seed.task.id)
      })
      expect(checkpoints).toHaveLength(2)
      const [firstCheckpoint, latest] = checkpoints
      expect(firstCheckpoint!.status).toBe('superseded')
      expect(firstCheckpoint!.leaseVersion).toBe(1)
      expect(firstCheckpoint!.leaseOwner).toBeNull()
      expect(latest!.seq).toBe(2)
      expect(latest!.runId).toBe(resumed.run.id)
      expect(latest!.attemptKey).toBe(resumed.run.id)
      expect(latest!.status).toBe('completed')
      expect(latest!.leaseOwner).toBeNull()
      expect(latest!.leaseVersion).toBe(1)
      // 模型调用 / 轮次 / 工具动作 / 费用：旧 attempt 不重置，本次 attempt 继续累加。
      expect(latest!.usage).toMatchObject({
        modelCalls: 2, turnsUsed: 2, toolCallsUsed: 1, costUsd: 0.75
      })
      expect(latest!.usage.wallClockMs).toBeGreaterThanOrEqual(seed.checkpoint.usage.wallClockMs)
      expect(latest!.budget).toEqual(seed.checkpoint.budget)
      expect(latest!.progressEvidence).toEqual(seed.checkpoint.progressEvidence)
      expect(latest!.acceptedOutputs).toHaveLength(1)
      expect(latest!.acceptedOutputs[0]).toMatchObject({
        type: 'worker_workspace_asset',
        key: 'report',
        assetId: resumed.run.artifactIds[0]
      })
      expect(latest!.acceptedOutputs.some((entry) => (entry as { type?: string }).type === 'worker_workspace_draft')).toBe(false)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('输入/配置指纹变化在真实入口拒绝：不新建 AgentRun、不领取租约', async () => {
    const f = setup()
    try {
      const seed = await seedBudgetExhausted(f)
      const runsBefore = f.store.listAgentRuns(seed.task.id).length
      f.store.updateTask({ taskId: seed.task.id, title: 'AA05-R 输入版本已变' })
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5 },
        cliRunnerOverride: async () => { throw new Error('input gate must block before CLI') }
      })).rejects.toMatchObject({ code: 'INPUT_VERSION_CHANGED' })
      expect(f.store.listAgentRuns(seed.task.id)).toHaveLength(runsBefore)
      const afterInput = getRunCheckpoint(f.store, seed.checkpoint.id)!
      expect(afterInput.status).toBe('waiting')
      expect(afterInput.leaseVersion).toBe(0)
      expect(afterInput.leaseOwner).toBeNull()

      // 新任务同一指纹基线 → 改 Runtime 绑定模型，应命中 CONFIG_CHANGED。
      const seed2 = await seedBudgetExhausted(f)
      const runsBefore2 = f.store.listAgentRuns(seed2.task.id).length
      f.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', modelOverride: 'aa05-resume-other-model' })
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed2.task.id,
        resumeFromCheckpointId: seed2.checkpoint.id,
        resume: { reconciledCostUsd: 0.5 },
        cliRunnerOverride: async () => { throw new Error('config gate must block before CLI') }
      })).rejects.toMatchObject({ code: 'CONFIG_CHANGED' })
      expect(f.store.listAgentRuns(seed2.task.id)).toHaveLength(runsBefore2)
      expect(getRunCheckpoint(f.store, seed2.checkpoint.id)!.leaseVersion).toBe(0)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('真实入口逐项阻断：权限指纹、剩余额度、外部回执不明都不新建 AgentRun', async () => {
    const f = setup()
    try {
      const cases: Array<{ code: string; seed: () => { task: { id: string }; checkpoint: RunCheckpoint } }> = [
        {
          code: 'POLICY_CHANGED',
          seed: () => seedManualWaitingCheckpoint(f, { policyFingerprint: 'stale-policy-fingerprint' })
        },
        {
          code: 'QUOTA_EXHAUSTED',
          seed: () => seedManualWaitingCheckpoint(f, {
            usage: { modelCalls: 2, turnsUsed: 2, toolCallsUsed: 16, wallClockMs: 10, costUsd: 0 }
          })
        },
        {
          code: 'EXTERNAL_RECEIPT_MISSING',
          seed: () => seedManualWaitingCheckpoint(f, {
            externalRequests: [{
              requestId: 'worker-ext-unknown',
              provider: 'provider-x',
              status: 'unknown',
              reservedUsd: 1,
              amountUsd: null,
              receiptRef: null
            }]
          })
        }
      ]
      for (const testCase of cases) {
        const { task, checkpoint } = testCase.seed()
        const runsBefore = f.store.listAgentRuns(task.id).length
        await expect(runTaskExecutor({
          store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: task.id,
          resumeFromCheckpointId: checkpoint.id,
          resume: { reconciledCostUsd: 0.5 },
          cliRunnerOverride: async () => { throw new Error('gate must block before CLI') }
        })).rejects.toMatchObject({ code: testCase.code })
        expect(f.store.listAgentRuns(task.id)).toHaveLength(runsBefore)
        expect(f.store.listAgentRuns(task.id).filter((run) => run.status === 'succeeded')).toHaveLength(0)
        const after = getRunCheckpoint(f.store, checkpoint.id)!
        expect(after.leaseVersion).toBe(0)
        expect(after.leaseOwner).toBeNull()
        expect(after.status).toBe('waiting')
      }
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('旧 leaseVersion 回写失败：过期被竞争者接管后，旧 attempt 的续跑写入被围栏拒绝', async () => {
    const f = setup()
    try {
      const seed = await seedBudgetExhausted(f)
      let calls = 0
      let rivalLeaseVersion: number | null = null
      let takeoverCheckpointId: string | null = null
      let rivalAllowed = false
      const result = await runTaskExecutor({
        store: f.store,
        guardrails: f.guardrails,
        dataDir: f.dataDir,
        taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5, leaseMs: 1000 },
        cliRunnerOverride: async (req) => {
          calls += 1
          const latest = getLatestWorkerCheckpoint(f.store, f.project.id, seed.task.id)!
          // 过期后 competitor 用 nowMs 未来时刻领取同一行：leaseVersion 1 → 2。
          const competing = prepareWorkerCheckpointResume(f.store, {
            projectId: f.project.id,
            taskId: seed.task.id,
            nowMs: Date.now() + 5_000,
            owner: 'rival-owner',
            leaseMs: 60_000,
            inputVersion: latest.inputVersion,
            policyFingerprint: latest.policyFingerprint,
            configFingerprint: latest.configFingerprint,
            budget: latest.budget,
            checkpointId: latest.id
          })
          expect(competing.allowed).toBe(true)
          if (!competing.allowed) throw new Error(competing.reason)
          rivalAllowed = true
          rivalLeaseVersion = competing.lease.leaseVersion
          takeoverCheckpointId = latest.id
          return respond(req, { actions: [{ action: 'finish', summary: '旧 owner 的完成尝试' }] })
        }
      })
      expect(rivalAllowed).toBe(true)
      expect(calls).toBe(1)
      expect(result.run.status).toBe('failed')
      expect(result.task.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('租约')
      const latest = getLatestWorkerCheckpoint(f.store, f.project.id, seed.task.id)!
      expect(latest.id).toBe(takeoverCheckpointId)
      expect(latest.leaseOwner).toBe('rival-owner')
      expect(latest.leaseVersion).toBe(rivalLeaseVersion)
      expect(latest.status).toBe('active')
      // 旧 owner 的 leaseVersion 1 终态回写不生效（当前已是 2）。
      expect(finishRunCheckpoint(f.store, { checkpointId: latest.id, leaseVersion: 1 }, 'completed')).toBeNull()
      expect(getRunCheckpoint(f.store, latest.id)!.status).toBe('active')
      expect(f.store.listAgentRuns(seed.task.id).filter((run) => run.status === 'succeeded')).toHaveLength(0)
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('重放不重复：同检查点成功后再次续跑被拒，同 attempt 快照重放不重复累计', async () => {
    const f = setup()
    try {
      const seed = await seedBudgetExhausted(f)
      const resumed = await runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5, attemptCostUsd: 0.25 },
        cliRunnerOverride: async (req) => respond(req, { actions: [{ action: 'finish', summary: '第一次续跑成功' }] })
      })
      expect(resumed.run.status).toBe('succeeded')
      const latest = getLatestWorkerCheckpoint(f.store, f.project.id, seed.task.id)!
      const runsAfterSuccess = f.store.listAgentRuns(seed.task.id).length
      expect(runsAfterSuccess).toBe(2)
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5 },
        cliRunnerOverride: async () => { throw new Error('completed resume must not call CLI') }
      })).rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: latest.id,
        resume: { reconciledCostUsd: 0.5, newProgress: ['manual:replay'] },
        cliRunnerOverride: async () => { throw new Error('completed resume must not call CLI') }
      })).rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
      expect(f.store.listAgentRuns(seed.task.id)).toHaveLength(runsAfterSuccess)
      expect(getLatestWorkerCheckpoint(f.store, f.project.id, seed.task.id)!.usage).toEqual(latest.usage)

      // 同一 attemptKey 的检查点快照重放：同一行、同一 usage，不新增 seq、不重复累计。
      const seed2 = await seedBudgetExhausted(f)
      const prepared = prepareWorkerCheckpointResume(f.store, {
        projectId: f.project.id, taskId: seed2.task.id, nowMs: Date.now(), owner: 'replay-owner',
        leaseMs: 60_000, inputVersion: seed2.checkpoint.inputVersion,
        policyFingerprint: seed2.checkpoint.policyFingerprint,
        configFingerprint: seed2.checkpoint.configFingerprint,
        budget: seed2.checkpoint.budget, checkpointId: seed2.checkpoint.id,
        reconciledCostUsd: 0.5
      })
      expect(prepared.allowed).toBe(true)
      if (!prepared.allowed) throw new Error(prepared.reason)
      const replayRun = f.store.createAgentRun({
        taskId: seed2.task.id, projectId: f.project.id, agentRole: 'coordinator',
        runtimeId: 'cli_codex', status: 'running'
      })
      const replayContext = {
        ...workerCheckpointContextFromResume({
          projectId: f.project.id, taskId: seed2.task.id, runId: replayRun.id,
          inputVersion: seed2.checkpoint.inputVersion!,
          policyFingerprint: seed2.checkpoint.policyFingerprint!,
          configFingerprint: seed2.checkpoint.configFingerprint!,
          budget: seed2.checkpoint.budget, resume: prepared
        }),
        lease: prepared.lease
      }
      const replaySnapshot = {
        stopKind: 'turn_completed' as const,
        status: 'active' as const,
        turn: 1,
        usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 1, wallClockMs: 7, costUsd: 0.25 },
        progressEvidence: ['manual:replay-snapshot'],
        nextAction: '继续'
      }
      const replayFirst = saveWorkerWorkspaceCheckpoint(f.store, replayContext, replaySnapshot)
      const replaySecond = saveWorkerWorkspaceCheckpoint(f.store, replayContext, replaySnapshot)
      expect(replayFirst.created).toBe(true)
      expect(replaySecond.created).toBe(false)
      expect(replaySecond.checkpoint.id).toBe(replayFirst.checkpoint.id)
      expect(replaySecond.checkpoint.seq).toBe(replayFirst.checkpoint.seq)
      expect(replaySecond.checkpoint.usage).toEqual(replayFirst.checkpoint.usage)
      expect(replayFirst.checkpoint.usage).toMatchObject({ modelCalls: 2, turnsUsed: 2, toolCallsUsed: 2, costUsd: 0.75 })
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('没有新增进展的检查点被 NO_NEW_PROGRESS 拒绝，不新建 AgentRun', async () => {
    const f = setup()
    try {
      const execution = workspaceExecution([output('report')], { maxToolTurns: 2 })
      const task = f.store.createTask({
        projectId: f.project.id, title: 'AA05-R 无进展', taskType: 'general',
        agentRole: 'coordinator', execution
      })
      const facts = genericAgentCheckpointFacts({
        store: f.store, task, execution: task.execution!,
        binding: f.store.getRuntimeBinding('coordinator', f.project.id)
      })
      const oldRun = f.store.createAgentRun({
        taskId: task.id, projectId: f.project.id, agentRole: 'coordinator',
        runtimeId: 'cli_codex', status: 'failed'
      })
      const saved = saveWorkerWorkspaceCheckpoint(f.store, {
        projectId: f.project.id, taskId: task.id, runId: oldRun.id,
        inputVersion: facts.inputVersion,
        policyFingerprint: facts.policyFingerprint,
        configFingerprint: facts.configFingerprint,
        budget: facts.budget
      }, {
        stopKind: 'budget_exhausted',
        status: 'waiting',
        turn: 1,
        usage: { modelCalls: 1, turnsUsed: 1, toolCallsUsed: 0, wallClockMs: 10, costUsd: 0 },
        acceptedOutputs: [],
        progressEvidence: [],
        nextAction: '无新增进展应被阻断',
        reason: '手工无进展检查点'
      })
      const runsBefore = f.store.listAgentRuns(task.id).length
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: task.id,
        resumeFromCheckpointId: saved.checkpoint.id,
        cliRunnerOverride: async () => { throw new Error('no-progress gate must block before CLI') }
      })).rejects.toMatchObject({ code: 'NO_NEW_PROGRESS' })
      expect(f.store.listAgentRuns(task.id)).toHaveLength(runsBefore)
      const after = getRunCheckpoint(f.store, saved.checkpoint.id)!
      expect(after.status).toBe('waiting')
      expect(after.leaseVersion).toBe(0)
      expect(after.leaseOwner).toBeNull()
    } finally {
      f.store.close()
    }
  }, 30_000)

  it('续跑时恢复旧的输入读取范围（readRanges）并展示在首轮 prompt 与 Run trace', async () => {
    const f = setup()
    try {
      const inputText = '续跑输入证据。'.repeat(3000)
      const inputPath = join(tempDir, 'resume-input.md')
      writeFileSync(inputPath, inputText, 'utf8')
      const inputAsset = f.store.createAsset({
        projectId: f.project.id,
        kind: 'document',
        filePath: inputPath,
        sha256: shaOf(inputText)
      })
      const execution = workspaceExecution([output('report')], {
        maxToolTurns: 2,
        inputArtifactIds: [inputAsset.id]
      })
      const task = f.store.createTask({
        projectId: f.project.id,
        title: 'AA05-R 恢复已读范围',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const first = await runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: task.id,
        attemptBudget: { maxToolTurns: 1 },
        cliRunnerOverride: async (req) => respond(req, {
          actions: [
            {
              action: 'tool', toolId: 'agent_read_input',
              input: { artifactId: inputAsset.id, offset: 0, maxBytes: 16_384 }
            },
            {
              action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'report', body: DRAFT_BODY }
            }
          ]
        })
      })
      expect(first.run.status).toBe('failed')
      const firstCheckpoint = getLatestWorkerCheckpoint(f.store, f.project.id, task.id)!
      expect(firstCheckpoint.usage.toolCallsUsed).toBe(2)
      const readEvidence = firstCheckpoint.progressEvidence.find((entry) => entry.startsWith('input_read:'))
      expect(readEvidence).toBeTruthy()
      // UTF-8 完整字符边界可能让实际 chunk 比 maxBytes 小 1 字节。
      const readSize = Number(readEvidence!.slice('input_read:'.length).split(':')[2])
      expect(readSize).toBeGreaterThan(0)
      expect(readSize).toBeLessThanOrEqual(16_384)

      let resumedPrompt = ''
      const resumed = await runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: task.id,
        resumeFromCheckpointId: firstCheckpoint.id,
        resume: { reconciledCostUsd: 0.5, attemptCostUsd: 0.25 },
        cliRunnerOverride: async (req) => {
          resumedPrompt = req.prompt
          return respond(req, { actions: [{ action: 'finish', summary: '基于已读范围完成' }] })
        }
      })
      expect(resumed.run.status).toBe('succeeded')
      expect(resumedPrompt).toContain('输入已读范围摘要')
      expect(resumedPrompt).toContain(inputAsset.id)
      expect(resumedPrompt).toContain(`"readBytes":${readSize}`)
      const trace = resumed.run.promptReferences?.find(
        (entry) => entry.kind === 'artifact' && entry.id === inputAsset.id
      ) as { delivery?: string; readBytes?: number; readRanges?: unknown[] } | undefined
      expect(trace).toMatchObject({ delivery: 'read', readBytes: readSize })
      expect(trace?.readRanges).toEqual([
        expect.objectContaining({ offset: 0, size: readSize, sha256: inputAsset.sha256 })
      ])
    } finally {
      f.store.close()
    }
  }, 30_000)
})
  it('旧 staged 草稿缺失时 fail closed：RESUME_STATE_UNAVAILABLE 并释放已领取的租约，不新建 AgentRun', async () => {
    const f = setup()
    try {
      const seed = await seedBudgetExhausted(f)
      rmSync(join(f.dataDir, 'runs', seed.checkpoint.runId!, 'staged'), { recursive: true, force: true })
      const runsBefore = f.store.listAgentRuns(seed.task.id).length
      await expect(runTaskExecutor({
        store: f.store, guardrails: f.guardrails, dataDir: f.dataDir, taskId: seed.task.id,
        resumeFromCheckpointId: seed.checkpoint.id,
        resume: { reconciledCostUsd: 0.5 },
        cliRunnerOverride: async () => { throw new Error('state validation must block before CLI') }
      })).rejects.toMatchObject({ code: 'RESUME_STATE_UNAVAILABLE' })
      expect(f.store.listAgentRuns(seed.task.id)).toHaveLength(runsBefore)
      const after = getRunCheckpoint(f.store, seed.checkpoint.id)!
      expect(after.status).toBe('waiting')
      expect(after.leaseVersion).toBe(1)
      expect(after.leaseOwner).toBeNull()
    } finally {
      f.store.close()
    }
  }, 30_000)
