/**
 * TK-Money V1.4 R4 AA-05：长程执行的持久检查点、续跑与跨回合额度。
 *
 * 全部为确定性测试：内存/临时 SQLite、注入的模型桩、注入的未来回执接口；
 * 不调用真实模型、不访问网络、不声称验证了供应商扣费或 72 小时真实演练。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import {
  createManagerEventDispatcher,
  type ManagerLongRunOptions
} from '../bot/manager-events'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { getManagerEvent, enqueueManagerEvent } from '../db/manager-events'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  EMPTY_RUN_CHECKPOINT_USAGE,
  claimRunCheckpointLease,
  evaluateRunCheckpointResume,
  finishRunCheckpoint,
  getLatestRunCheckpoint,
  getRunCheckpoint,
  listRunCheckpoints,
  releaseRunCheckpointLease,
  saveRunCheckpoint,
  type RunCheckpoint,
  type RunCheckpointBudget,
  type RunCheckpointUsage,
  type SaveRunCheckpointInput
} from '../db/run-checkpoints'
import { listActualCosts } from '../db/actual-costs'
import type { runStructuredCli } from '../runtime/cli-runner'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

const T0 = Date.parse('2026-12-17T10:00:00.000Z')
const GATE_NOW = Date.parse('2026-12-17T00:00:00.000Z')

const CORE_BUDGET: RunCheckpointBudget = {
  maxModelCalls: 8,
  maxToolActions: 20,
  maxWallClockMs: 600_000,
  maxCostUsd: 0
}

function coreUsage(over: Partial<RunCheckpointUsage> = {}): RunCheckpointUsage {
  return { ...EMPTY_RUN_CHECKPOINT_USAGE, modelCalls: 4, toolActions: 4, ...over }
}

function saveCoreCheckpoint(
  store: AdeStore,
  projectId: string,
  over: Partial<SaveRunCheckpointInput> = {}
): RunCheckpoint {
  return saveRunCheckpoint(store, {
    projectId,
    scope: 'manager_event',
    scopeKey: 'core-scope',
    attemptKey: 'attempt-1',
    inputVersion: 'input-v1',
    baselineVersion: 'base-v1',
    policyFingerprint: 'policy-v1',
    configFingerprint: 'config-v1',
    usage: coreUsage(),
    budget: CORE_BUDGET,
    progressEvidence: ['action:a1'],
    acceptedOutputs: [{ type: 'manager_action_applied', actionId: 'a1' }],
    externalRequests: [],
    pendingActions: [{ id: 'a2', kind: 'action' }],
    nextAction: '继续处理 1 个未决动作',
    ...over
  }).checkpoint
}

function evaluateCore(
  checkpoint: RunCheckpoint,
  over: Partial<Parameters<typeof evaluateRunCheckpointResume>[1]> = {}
) {
  return evaluateRunCheckpointResume(checkpoint, {
    nowMs: GATE_NOW,
    inputVersion: 'input-v1',
    baselineVersion: 'base-v1',
    policyFingerprint: 'policy-v1',
    configFingerprint: 'config-v1',
    budget: CORE_BUDGET,
    ...over
  })
}

describe('AA-05 持久检查点：字段、幂等与租约围栏', () => {
  it('保存后可读回全部字段；同一 attemptKey 重放只更新同一行，不新增 seq、不重复累计', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'AA05 core', category: 'SaaS' })
      const task = store.createTask({
        projectId: project.id,
        title: 'AA05 core task',
        taskType: 'general',
        agentRole: 'coordinator'
      })
      const created = saveRunCheckpoint(store, {
        projectId: project.id,
        taskId: task.id,
        runId: null,
        scope: 'manager_event',
        scopeKey: 'core-scope',
        attemptKey: 'attempt-1',
        inputVersion: 'input-v1',
        baselineVersion: 'base-v1',
        policyFingerprint: 'policy-v1',
        configFingerprint: 'config-v1',
        usage: coreUsage({ reservedCostUsd: 0.5 }),
        budget: CORE_BUDGET,
        acceptedOutputs: [{ type: 'manager_action_applied', actionId: 'a1' }],
        externalRequests: [{
          requestId: 'manager_model_call:turn-1:1',
          provider: 'cli_codex',
          status: 'settled',
          reservedUsd: 0,
          amountUsd: 0,
          receiptRef: 'cost-1'
        }],
        pendingActions: [{ id: 'a2', kind: 'action', reason: '预算耗尽' }],
        nextAction: '继续处理 1 个未决动作',
        progressEvidence: ['action:a1'],
        reason: '预算耗尽'
      })
      expect(created.created).toBe(true)
      const checkpoint = created.checkpoint
      expect(checkpoint).toMatchObject({
        projectId: project.id,
        taskId: task.id,
        runId: null,
        scope: 'manager_event',
        scopeKey: 'core-scope',
        seq: 1,
        attemptKey: 'attempt-1',
        status: 'active',
        inputVersion: 'input-v1',
        baselineVersion: 'base-v1',
        policyFingerprint: 'policy-v1',
        configFingerprint: 'config-v1',
        nextAction: '继续处理 1 个未决动作',
        leaseVersion: 0,
        leaseOwner: null
      })
      expect(checkpoint.usage).toEqual(coreUsage({ reservedCostUsd: 0.5 }))
      expect(checkpoint.budget).toMatchObject({ maxModelCalls: 8, maxCostUsd: 0 })
      expect(checkpoint.acceptedOutputs).toEqual([{ type: 'manager_action_applied', actionId: 'a1' }])
      expect(checkpoint.externalRequests[0]).toMatchObject({ requestId: 'manager_model_call:turn-1:1', status: 'settled' })
      expect(checkpoint.pendingActions).toEqual([{ id: 'a2', kind: 'action', reason: '预算耗尽' }])
      expect(checkpoint.progressEvidence).toEqual(['action:a1'])

      // 同一个 attempt 重放：更新同一行，seq 不变，usage 被覆盖而不是相加
      const replay = saveRunCheckpoint(store, {
        projectId: project.id,
        taskId: task.id,
        scope: 'manager_event',
        scopeKey: 'core-scope',
        attemptKey: 'attempt-1',
        usage: coreUsage({ modelCalls: 4, toolActions: 4 }),
        budget: CORE_BUDGET,
        progressEvidence: ['action:a1'],
        acceptedOutputs: [{ type: 'manager_action_applied', actionId: 'a1' }]
      })
      expect(replay.created).toBe(false)
      expect(replay.checkpoint.id).toBe(checkpoint.id)
      expect(replay.checkpoint.seq).toBe(1)
      expect(replay.checkpoint.usage.modelCalls).toBe(4)
      expect(listRunCheckpoints(store, { scope: 'manager_event', scopeKey: 'core-scope' })).toHaveLength(1)

      // 下一次尝试才是新的一行
      const next = saveRunCheckpoint(store, {
        projectId: project.id,
        taskId: task.id,
        scope: 'manager_event',
        scopeKey: 'core-scope',
        attemptKey: 'attempt-2',
        usage: coreUsage({ modelCalls: 8, toolActions: 8 }),
        budget: CORE_BUDGET,
        progressEvidence: ['read:q-5']
      })
      expect(next.created).toBe(true)
      expect(next.checkpoint.seq).toBe(2)
      expect(getLatestRunCheckpoint(store, 'manager_event', 'core-scope')?.id).toBe(next.checkpoint.id)
      expect(getRunCheckpoint(store, checkpoint.id)?.usage.modelCalls).toBe(4)
    } finally {
      store.close()
    }
  })

  it('续跑前校验输入/基线/权限/配置版本：任一变化都拒绝旧检查点', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'AA05 gate', category: 'SaaS' })
      const checkpoint = saveCoreCheckpoint(store, project.id)

      expect(evaluateCore(checkpoint)).toMatchObject({ allowed: true, remaining: { modelCalls: 4 } })
      expect(evaluateCore(checkpoint, { inputVersion: 'input-v2' })).toMatchObject({
        allowed: false,
        code: 'INPUT_VERSION_CHANGED'
      })
      expect(evaluateCore(checkpoint, { baselineVersion: 'base-v2' })).toMatchObject({
        allowed: false,
        code: 'BASELINE_VERSION_CHANGED'
      })
      expect(evaluateCore(checkpoint, { policyFingerprint: 'policy-v2' })).toMatchObject({
        allowed: false,
        code: 'POLICY_CHANGED'
      })
      expect(evaluateCore(checkpoint, { configFingerprint: 'config-v2' })).toMatchObject({
        allowed: false,
        code: 'CONFIG_CHANGED'
      })
    } finally {
      store.close()
    }
  })

  it('剩余额度不足或无新增进展时都不续跑；补上新凭证后才能继续', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'AA05 gate2', category: 'SaaS' })
      const checkpoint = saveCoreCheckpoint(store, project.id)

      const noModelBudget = evaluateCore(checkpoint, {
        budget: { ...CORE_BUDGET, maxModelCalls: 4 }
      })
      expect(noModelBudget.allowed).toBe(false)
      if (!noModelBudget.allowed) {
        expect(noModelBudget.code).toBe('QUOTA_EXHAUSTED')
        expect(noModelBudget.reason).toContain('模型调用次数')
      }
      const noActionBudget = evaluateCore(checkpoint, {
        budget: { ...CORE_BUDGET, maxToolActions: 4 }
      })
      expect(noActionBudget.allowed).toBe(false)
      if (!noActionBudget.allowed) expect(noActionBudget.code).toBe('QUOTA_EXHAUSTED')

      const noProgress = saveCoreCheckpoint(store, project.id, {
        attemptKey: 'attempt-no-progress',
        progressEvidence: []
      })
      const denied = evaluateCore(noProgress)
      expect(denied.allowed).toBe(false)
      if (!denied.allowed) expect(denied.code).toBe('NO_NEW_PROGRESS')
      // 新的外部凭证可以重新使检查点可续跑
      expect(evaluateCore(noProgress, { newProgress: ['ceo:补充的验收凭证'] }).allowed).toBe(true)
    } finally {
      store.close()
    }
  })

  it('未知费用与未决外部请求 blocking；回执缺失/未知/对不上都不续跑，成功对账后合并累计', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'AA05 receipts', category: 'SaaS' })
      const unknownCost = saveCoreCheckpoint(store, project.id, {
        attemptKey: 'unknown-cost',
        usage: coreUsage({ costUsd: null, reservedCostUsd: 2 })
      })
      const blocked = evaluateCore(unknownCost)
      expect(blocked.allowed).toBe(false)
      if (!blocked.allowed) expect(blocked.code).toBe('COST_UNKNOWN')

      const withRequest = saveCoreCheckpoint(store, project.id, {
        attemptKey: 'pending-request',
        usage: coreUsage({ costUsd: 0, reservedCostUsd: 2 }),
        externalRequests: [{
          requestId: 'manager_model_call:turn-x:1',
          provider: 'cli_codex',
          status: 'unknown',
          reservedUsd: 2,
          amountUsd: null,
          receiptRef: null
        }]
      })

      const cases: Array<[string, Parameters<typeof evaluateCore>[1]]> = [
        ['无回执', { externalReceipts: [] }],
        ['回执 missing', { externalReceipts: [{ requestId: 'manager_model_call:turn-x:1', status: 'missing' as const }] }],
        ['回执 unknown', { externalReceipts: [{ requestId: 'manager_model_call:turn-x:1', status: 'unknown' as const }] }],
        ['回执 mismatch', { externalReceipts: [{ requestId: 'manager_model_call:turn-x:1', status: 'mismatch' as const }] }]
      ]
      for (const [label, context] of cases) {
        const decision = evaluateCore(withRequest, context)
        expect(decision.allowed, label).toBe(false)
        if (!decision.allowed) {
          expect(decision.code, label).toMatch(/^EXTERNAL_/)
        }
      }

      // 注入回执：已确认金额 1.5，释放原预占 2，累计已确认费用 1.5
      const settled = evaluateCore(withRequest, {
        externalReceipts: [{
          requestId: 'manager_model_call:turn-x:1',
          status: 'settled',
          amountUsd: 1.5,
          receiptRef: 'vendor-receipt-1'
        }]
      })
      expect(settled.allowed).toBe(true)
      if (settled.allowed) {
        expect(settled.usage.costUsd).toBe(1.5)
        expect(settled.usage.reservedCostUsd).toBe(0)
        expect(settled.externalRequests[0]).toMatchObject({
          status: 'settled',
          amountUsd: 1.5,
          receiptRef: 'vendor-receipt-1'
        })
      }

      // 未知费用只能靠对账结果替换，不能凭空变 0
      const reconciled = evaluateCore(unknownCost, { reconciledCostUsd: 1.25 })
      expect(reconciled.allowed).toBe(true)
      if (reconciled.allowed) expect(reconciled.usage.costUsd).toBe(1.25)
    } finally {
      store.close()
    }
  })

  it('租约版本围栏：并发领取被拒，过期租约可被接管，旧处理者回写不生效', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'AA05 lease', category: 'SaaS' })
      const checkpoint = saveCoreCheckpoint(store, project.id)
      const now = GATE_NOW

      const first = claimRunCheckpointLease(store, checkpoint.id, {
        owner: 'worker-1',
        nowMs: now,
        leaseMs: 1_000
      })
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error('claim should succeed')
      expect(first.lease.leaseVersion).toBe(1)

      const held = claimRunCheckpointLease(store, checkpoint.id, {
        owner: 'worker-2',
        nowMs: now + 500,
        leaseMs: 1_000
      })
      expect(held).toMatchObject({ ok: false, code: 'LEASE_HELD' })
      const blockedByLease = evaluateCore(getRunCheckpoint(store, checkpoint.id)!, { nowMs: now + 500 })
      expect(blockedByLease).toMatchObject({ allowed: false, code: 'LEASE_HELD' })

      // 过期后新处理者可接管，版本再 +1
      const takeover = claimRunCheckpointLease(store, checkpoint.id, {
        owner: 'worker-2',
        nowMs: now + 2_000,
        leaseMs: 1_000
      })
      expect(takeover.ok).toBe(true)
      if (!takeover.ok) throw new Error('takeover should succeed')
      expect(takeover.lease.leaseVersion).toBe(2)

      // 旧处理者拿旧 leaseVersion 回写一律失败
      expect(finishRunCheckpoint(store, first.lease, 'completed')).toBeNull()
      expect(releaseRunCheckpointLease(store, first.lease)).toBe(false)
      expect(getRunCheckpoint(store, checkpoint.id)?.leaseOwner).toBe('worker-2')

      const finished = finishRunCheckpoint(store, takeover.lease, 'completed')
      expect(finished?.status).toBe('completed')
      expect(evaluateCore(finished!)).toMatchObject({ allowed: false, code: 'NOT_RESUMABLE' })
    } finally {
      store.close()
    }
  })
})

// ==================== Manager 事件回合：真实执行路径 ====================

interface HarnessState {
  clock: number
  modelCalls: number
  /** 置为 true 后模型桩返回「无后续动作」的最终回复，用于验证成功收口。 */
  finishNow?: boolean
}

interface HarnessOptions {
  totalBudget?: ManagerTurnBudget
  attemptBudget?: ManagerTurnBudget
  lookupExternalReceipt?: ManagerLongRunOptions['lookupExternalReceipt']
  reconciledCostUsd?: number
  readsPerCall?: number
}

const DEFAULT_TOTAL_BUDGET: ManagerTurnBudget = {
  maxModelCalls: 8,
  maxToolActions: 20,
  maxWallClockMs: 600_000,
  maxCostUsd: 0
}

/**
 * 本文件的 drain 次数结构按「每回合 4 次模型调用、总额 8 次」搭建（两次耗尽累计 + 转人工）。
 * V1.5 宿主策略默认解锁把产品默认单回合额度调大到 8 / 12 / 240 秒（DEFAULT_MANAGER_TURN_BUDGET，
 * 钉默认值的用例在 hc-r2-longrun 与 v1.5-host-policy-defaults），这里改成显式夹具以保持
 * 本文件只验证长跑机制本身，不随默认额度变化。
 */
const ATTEMPT_BUDGET_FOR_HARNESS: ManagerTurnBudget = {
  maxModelCalls: 4,
  maxToolActions: 6,
  maxWallClockMs: 120_000,
  maxCostUsd: 0
}

function createHarness(store: AdeStore, projectId: string, state: HarnessState, options: HarnessOptions = {}) {
  const readsPerCall = Math.max(1, options.readsPerCall ?? 1)
  const cliRunner = (async (request: { prompt: string }) => {
    state.modelCalls += 1
    const n = state.modelCalls
    if (state.finishNow) {
      return { data: { reply: '已完成全部只读查询。', actions: [], reads: [] }, rawOutput: '', modelUsed: 'aa05-stub' }
    }
    return {
      data: {
        reply: `第 ${n} 次读取后仍缺最后一项`,
        questions: ['交付数据是否齐全？'],
        reads: Array.from({ length: readsPerCall }, (_, index) => ({
          callId: readsPerCall === 1 ? `q-${n}` : `q-${n}-${index + 1}`,
          tool: 'query_metrics',
          input: { granularity: 'all' }
        }))
      },
      rawOutput: '',
      modelUsed: 'aa05-stub'
    }
  }) as unknown as typeof runStructuredCli

  const runner = createManagerTurnRunner({
    store,
    dataDir: tempDir,
    cliRunnerOverride: cliRunner,
    now: () => state.clock
  })

  const dispatcher = createManagerEventDispatcher({
    store,
    windowMs: 0,
    now: () => state.clock,
    maxAttempts: 5,
    leaseMs: 60_000,
    longRun: {
      totalBudget: options.totalBudget ?? DEFAULT_TOTAL_BUDGET,
      attemptBudget: options.attemptBudget ?? ATTEMPT_BUDGET_FOR_HARNESS,
      ...(options.lookupExternalReceipt ? { lookupExternalReceipt: options.lookupExternalReceipt } : {}),
      ...(options.reconciledCostUsd !== undefined ? { reconciledCostUsd: options.reconciledCostUsd } : {})
    },
    runTurn: async ({ projectId: pid, text, events, turnId, longRun }) => {
      return runner.run({
        projectId: pid,
        text,
        binding: BINDING,
        trigger: 'event',
        turnId,
        ...(longRun ? { budgetOverride: longRun.budget, onCheckpoint: longRun.onCheckpoint } : {})
      })
    }
  })
  return { dispatcher, runner }
}

function enqueueCeoEvent(projectId: string, store: AdeStore, eventId: string): void {
  enqueueManagerEvent(store, projectId, {
    eventId,
    type: 'task_review_ready',
    ref: 'aa05-ref',
    occurredAt: new Date(T0).toISOString(),
    stateVersion: 1
  })
}

describe('AA-05 Manager 事件：预算耗尽保存、重载续跑、两次耗尽累计', () => {
  it('失败前保存检查点；重新打开 store 后按原授权累计续跑两次，额度用尽转 waiting/人工且不再调用模型', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-longrun-'))
    const dbPath = join(tempDir, 'ade.sqlite')
    let store = new AdeStore(dbPath)
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      enqueueCeoEvent(projectId, store, 'aa05-budget')
      let harness = createHarness(store, projectId, state)

      const first = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(first).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(first.result?.stopReason).toBe('model_calls')
      expect(state.modelCalls).toBe(4)

      let checkpoints = listRunCheckpoints(store, { scope: 'manager_event' })
      expect(checkpoints).toHaveLength(1)
      expect(checkpoints[0]).toMatchObject({
        projectId,
        scope: 'manager_event',
        seq: 1,
        status: 'active',
        baselineVersion: 'aa05-budget@1',
        leaseVersion: 0
      })
      expect(checkpoints[0]!.usage).toMatchObject({
        modelCalls: 4,
        toolActions: 4,
        costUsd: 0,
        reservedCostUsd: 0
      })
      expect(checkpoints[0]!.budget).toMatchObject({ maxModelCalls: 8, maxToolActions: 20 })
      expect(checkpoints[0]!.progressEvidence).toHaveLength(4)
      expect(checkpoints[0]!.progressEvidence[0]).toBe('read:q-1')
      expect(checkpoints[0]!.externalRequests).toHaveLength(4)
      expect(checkpoints[0]!.externalRequests.every((request) => request.status === 'settled')).toBe(true)
      expect(checkpoints[0]!.nextAction).toBeTruthy()
      expect(checkpoints[0]!.policyFingerprint).toBeTruthy()
      expect(checkpoints[0]!.configFingerprint).toBeTruthy()
      expect(checkpoints[0]!.attemptKey).toBeTruthy()

      // 模拟进程重启：关掉 store，重新打开（同一 SQLite 文件）并重建 runner/dispatcher
      store.close()
      store = new AdeStore(dbPath)
      expect(getLatestRunCheckpoint(store, 'manager_event', checkpoints[0]!.scopeKey)?.usage.modelCalls).toBe(4)
      harness = createHarness(store, projectId, state)

      state.clock = T0 + 60_000
      const second = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(second).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(second.result?.stopReason).toBe('model_calls')
      expect(state.modelCalls).toBe(8)

      checkpoints = listRunCheckpoints(store, { scope: 'manager_event' })
      expect(checkpoints).toHaveLength(2)
      expect(checkpoints[0]!.status).toBe('superseded')
      expect(checkpoints[1]).toMatchObject({ seq: 2, status: 'active' })
      expect(checkpoints[1]!.usage).toMatchObject({ modelCalls: 8, toolActions: 8, costUsd: 0 })
      expect(checkpoints[1]!.progressEvidence).not.toEqual(checkpoints[0]!.progressEvidence)

      // 原授权 8 次模型调用已全部累计用尽 → 阻塞等待人工，不再发模型调用
      state.clock = T0 + 60_000 + 5 * 60_000
      const third = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(third).toMatchObject({ status: 'failed', failureKind: 'manual' })
      expect(third.needsManualEventIds).toEqual(['aa05-budget'])
      expect(third.error).toContain('QUOTA_EXHAUSTED')
      expect(state.modelCalls).toBe(8)
      expect(getManagerEvent(store, 'aa05-budget')).toMatchObject({ status: 'needs_manual' })

      const latest = getLatestRunCheckpoint(store, 'manager_event', checkpoints[0]!.scopeKey)
      expect(latest?.status).toBe('waiting')
      expect(latest?.usage.modelCalls).toBe(8)
      expect(latest?.reason).toContain('QUOTA_EXHAUSTED')

      // 已阻塞的事件不会被再次领取：幂等重放不产生新的调用或检查点
      const replay = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(replay.status).toBe('empty')
      expect(state.modelCalls).toBe(8)
      expect(listRunCheckpoints(store, { scope: 'manager_event' })).toHaveLength(2)
    } finally {
      try {
        store.close()
      } catch {
        // already closed
      }
    }
  })

  it('回合中预算耗尽：未执行的只读查询写入 pendingActions，下一回合从累计用量继续', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-pending-'))
    const store = new AdeStore(':memory:')
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      enqueueCeoEvent(projectId, store, 'aa05-pending')
      const harness = createHarness(store, projectId, state, {
        readsPerCall: 2,
        totalBudget: { maxModelCalls: 8, maxToolActions: 6, maxWallClockMs: 600_000, maxCostUsd: 0 },
        attemptBudget: { ...DEFAULT_MANAGER_TURN_BUDGET, maxToolActions: 1 }
      })

      const first = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(first).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(first.result?.stopReason).toBe('tool_actions')
      expect(state.modelCalls).toBe(1)
      const firstCheckpoint = listRunCheckpoints(store, { scope: 'manager_event' })[0]!
      expect(firstCheckpoint.usage).toMatchObject({ modelCalls: 1, toolActions: 1 })
      expect(firstCheckpoint.pendingActions).toContainEqual(
        expect.objectContaining({ id: 'q-1-2', kind: 'read' })
      )
      expect(firstCheckpoint.nextAction).toContain('未决动作')
      // 成功的只读查询是新增进展，被预算挡下的不算
      expect(firstCheckpoint.progressEvidence).toEqual(['read:q-1-1'])

      state.clock = T0 + 60_000
      const second = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(second).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(state.modelCalls).toBe(2)
      const checkpoints = listRunCheckpoints(store, { scope: 'manager_event' })
      expect(checkpoints.map((checkpoint) => checkpoint.seq)).toEqual([1, 2])
      expect(checkpoints[0]!.status).toBe('superseded')
      expect(checkpoints[1]!.usage).toMatchObject({ modelCalls: 2, toolActions: 2 })
    } finally {
      store.close()
    }
  })

  it('续跑成功：本回合检查点收口为 completed，最新行不再可续跑', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-success-'))
    const store = new AdeStore(':memory:')
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      enqueueCeoEvent(projectId, store, 'aa05-success')
      const harness = createHarness(store, projectId, state)
      const first = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(first.failureKind).toBe('retryable')
      expect(state.modelCalls).toBe(4)

      state.finishNow = true
      state.clock = T0 + 60_000
      const second = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(second).toMatchObject({ status: 'processed', eventIds: ['aa05-success'] })
      expect(state.modelCalls).toBe(5)
      const checkpoints = listRunCheckpoints(store, { scope: 'manager_event' })
      expect(checkpoints.length).toBeGreaterThanOrEqual(2)
      expect(checkpoints.every((checkpoint) => checkpoint.status === 'completed')).toBe(true)
      expect(checkpoints.at(-1)!.usage.modelCalls).toBe(5)
      expect(getManagerEvent(store, 'aa05-success')?.status).toBe('processed')

      // 已完成的检查点不会再被任何路径当成可续跑
      const after = await harness.dispatcher.drain(projectId, { nowMs: state.clock + 60_000 })
      expect(after.status).toBe('empty')
      expect(state.modelCalls).toBe(5)
      expect(evaluateCore(checkpoints.at(-1)!)).toMatchObject({ allowed: false, code: 'NOT_RESUMABLE' })
    } finally {
      store.close()
    }
  })

  it('版本已变：旧检查点被拒，事件进入人工，模型不再被调用', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-version-'))
    const store = new AdeStore(':memory:')
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      enqueueCeoEvent(projectId, store, 'aa05-version')
      const harness = createHarness(store, projectId, state)
      const first = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(first.failureKind).toBe('retryable')
      expect(state.modelCalls).toBe(4)

      // 事件状态版本在检查点之后发生变化：旧基线/输入都失效
      store.db
        .prepare('UPDATE manager_events SET state_version = state_version + 1 WHERE event_id = ?')
        .run('aa05-version')

      state.clock = T0 + 60_000
      const blocked = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(blocked).toMatchObject({ status: 'failed', failureKind: 'manual' })
      expect(blocked.needsManualEventIds).toEqual(['aa05-version'])
      expect(blocked.error).toContain('INPUT_VERSION_CHANGED')
      expect(state.modelCalls).toBe(4)
      expect(getManagerEvent(store, 'aa05-version')?.status).toBe('needs_manual')
      expect(listRunCheckpoints(store, { scope: 'manager_event' })[0]!.status).toBe('waiting')
    } finally {
      store.close()
    }
  })

  it('未知费用与未决外部请求：下一回合先查回执，查不到就等待人工，不重复调用或重复扣费', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-cost-'))
    const store = new AdeStore(':memory:')
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      confirmCostAuthorization(store, {
        projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 10,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'AA-05 测试：供应商后台单次硬上限（非真实回执）'
      })
      enqueueCeoEvent(projectId, store, 'aa05-cost')
      const harness = createHarness(store, projectId, state)

      const first = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(first.failureKind).toBe('retryable')
      expect(state.modelCalls).toBe(4)
      const checkpoint = listRunCheckpoints(store, { scope: 'manager_event' })[0]!
      expect(checkpoint.usage.costUsd).toBeNull()
      expect(checkpoint.usage.reservedCostUsd).toBe(4)
      expect(checkpoint.externalRequests).toHaveLength(4)
      expect(checkpoint.externalRequests.every((request) => request.status === 'unknown')).toBe(true)
      expect(checkpoint.externalRequests.every((request) => request.reservedUsd === 1)).toBe(true)
      const costEntriesAfterFirst = listActualCosts(store, projectId).length

      state.clock = T0 + 60_000
      const blocked = await harness.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(blocked).toMatchObject({ status: 'failed', failureKind: 'manual' })
      expect(blocked.error).toContain('EXTERNAL_RESULT_UNKNOWN')
      expect(state.modelCalls).toBe(4)
      expect(listActualCosts(store, projectId).length).toBe(costEntriesAfterFirst)
      expect(getManagerEvent(store, 'aa05-cost')?.status).toBe('needs_manual')
      const after = getLatestRunCheckpoint(store, 'manager_event', checkpoint.scopeKey)!
      expect(after.status).toBe('waiting')
      expect(after.usage.costUsd).toBeNull()
      expect(after.usage.reservedCostUsd).toBe(4)
    } finally {
      store.close()
    }
  })

  it('外部回执通过注入接口返回对不上/已确认：对不上不续跑；确认后仍需显式对账费用才能续跑', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-aa05-injected-'))
    const store = new AdeStore(':memory:')
    const state: HarnessState = { clock: T0, modelCalls: 0 }
    try {
      const { projectId } = managerSetupFromStore(store)
      confirmCostAuthorization(store, {
        projectId,
        billingMode: 'pay_as_you_go',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 10,
        perCallCapUsd: 1,
        perCallCapEvidenceRef: 'AA-05 注入测试：单次上限'
      })
      enqueueCeoEvent(projectId, store, 'aa05-injected')
      let mismatch = true
      const lookupExternalReceipt = (request: { requestId: string }) =>
        mismatch
          ? { requestId: request.requestId, status: 'mismatch' as const, note: '注入回执对不上' }
          : { requestId: request.requestId, status: 'settled' as const, amountUsd: 0.25, receiptRef: `fake-${request.requestId}` }

      // 第一轮：带「对不上」的回执注入
      const harnessMismatch = createHarness(store, projectId, state, { lookupExternalReceipt })
      await harnessMismatch.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(state.modelCalls).toBe(4)
      state.clock = T0 + 60_000
      const blocked = await harnessMismatch.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(blocked.failureKind).toBe('manual')
      expect(blocked.error).toContain('EXTERNAL_RECEIPT_MISMATCH')
      expect(state.modelCalls).toBe(4)

      // 注入回执改为已确认：把这条事件从 needs_manual 放回待处理，重新过闸
      mismatch = false
      store.db
        .prepare("UPDATE manager_events SET status = 'pending', next_attempt_at = NULL, last_error = NULL WHERE event_id = ?")
        .run('aa05-injected')
      const harnessSettled = createHarness(store, projectId, state, { lookupExternalReceipt })
      state.clock += 60_000
      const stillBlocked = await harnessSettled.dispatcher.drain(projectId, { nowMs: state.clock })
      // 回执金额已知但累计费用原本是 null：不能把它当作 0，仍需显式对账结果
      expect(stillBlocked.failureKind).toBe('manual')
      expect(stillBlocked.error).toContain('COST_UNKNOWN')
      expect(state.modelCalls).toBe(4)

      // 显式对账费用（模拟人工确认 / 供应商回执合计）后，才允许累计续跑
      store.db
        .prepare("UPDATE manager_events SET status = 'pending', next_attempt_at = NULL, last_error = NULL WHERE event_id = ?")
        .run('aa05-injected')
      const harnessReconciled = createHarness(store, projectId, state, {
        lookupExternalReceipt,
        reconciledCostUsd: 1
      })
      state.clock += 60_000
      const resumed = await harnessReconciled.dispatcher.drain(projectId, { nowMs: state.clock })
      expect(resumed).toMatchObject({ status: 'failed', failureKind: 'retryable' })
      expect(state.modelCalls).toBe(8)
      const latest = listRunCheckpoints(store, { scope: 'manager_event' }).at(-1)!
      expect(latest.seq).toBe(2)
      expect(latest.usage.costUsd).toBeNull()
    } finally {
      store.close()
    }
  })
})

function managerSetupFromStore(store: AdeStore): { projectId: string } {
  const project = store.createProject({
    name: 'AA05 长程续跑',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  updateManagerSettings(store, project.id, { enabled: true })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { projectId: project.id }
}
