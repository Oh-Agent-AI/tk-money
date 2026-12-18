/**
 * REL-10 停止门禁加固：阻断租约的关闭/续租/释放/领取/写入/批量过期，
 * 旧 Worker 操作权限与授权撤销，旧 CLI 虚假停止确认 P0，阻断写入失败兜底，
 * 以及崩溃恢复三场景。
 */
import { readFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WORKER_COLLABORATION_ERROR_CODES as E } from '../../shared/worker-collaboration-contracts'
import {
  attachLocalProcessStopEvidence,
  buildLocalProcessStopResult,
  classifyAgentRunStop
} from '../agent-session/stop-result'
import { setAgentRunStopBlock } from '../db/agent-runs'
import {
  assertBrowserPageResourceLease,
  claimBrowserPageResourceLease,
  verifyBrowserWorkerScopePolicy
} from '../db/browser-page-resource-lease'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { AdeStore } from '../db/store'
import {
  blockWorkerScopeLeaseRelease,
  claimWorkerResourceLease,
  closeWorkerScope,
  createWorkerScope,
  expireWorkerResourceLeases,
  getWorkerResourceLease,
  getWorkerScopeStopBlockReason,
  listStopBlockedWorkerLeases,
  listWorkerResourceLeases,
  listWorkerScopes,
  releaseWorkerResourceLease,
  renewWorkerResourceLease,
  writeWorkerScopedFile
} from '../db/worker-collaboration'
import {
  assertExecutorWorkerCollaborationLeaseHeld,
  beginExecutorWorkerCollaboration,
  finishExecutorWorkerCollaboration,
  holdExecutorWorkerCollaborationForStop,
  reconcileStopBlockedExecutorCollaboration,
  reconcileStopBlockedTask,
  renewExecutorWorkerCollaborationLease
} from '../db/worker-collaboration-wiring'
import { cancelTaskRun, runTaskExecutor, stopTaskRun } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { buildSessionExecutionAuthorization } from '../guardrails/execution-authorization-context'
import { AdeMcpLeaseRegistry } from '../mcp/ade-mcp-resources'
import { createAbortError } from '../runtime/run-controller'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import {
  cleanupStopGateFixtures,
  createStopGateFixture,
  stopTextRunner
} from './helpers/stop-gate-fixture'

afterEach(() => {
  cleanupStopGateFixtures()
})

type CliRunner = typeof import('../runtime/cli-runner').runStructuredCli
type CaptureError = Error & { code?: string }

async function captureError(run: () => Promise<unknown> | unknown): Promise<CaptureError> {
  try {
    await run()
  } catch (error) {
    return (error instanceof Error ? error : new Error(String(error))) as CaptureError
  }
  throw new Error('期望操作被拒绝，但实际成功')
}

const STOP_REASON = '停止未确认（timeout）：测试停止结果未核实'
const RUN_STOP_REASON = '停止未确认（unknown）：仅 Run 停止阻断'

describe('REL-10 阻断租约的关闭/续租/释放/领取/写入与过期排除', () => {
  it('阻断租约拒绝关闭/续租/释放/领取/写入，其他 Worker 无法接管（含仅 Run 阻断场景）', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('阻断租约基础')
    const t0 = '2026-12-18T01:00:00.000Z'
    const scope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-block-a',
      workspaceDir: joinPath(fx.dir, 'ws-block-a'),
      now: t0
    })
    const claimed = claimWorkerResourceLease(fx.store, {
      scopeId: scope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:block-a',
      now: t0
    })
    expect(claimed.acquired).toBe(true)
    if (!claimed.acquired) throw new Error('unexpected lease claim failure')

    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: scope.id,
      reason: STOP_REASON,
      now: t0
    })
    expect(getWorkerScopeStopBlockReason(fx.store, scope.id)).toBe(STOP_REASON)
    expect(getWorkerResourceLease(fx.store, claimed.lease.id)).toMatchObject({
      status: 'held',
      releaseBlockedReason: STOP_REASON
    })

    const closeError = await captureError(() =>
      closeWorkerScope(fx.store, { scopeId: scope.id, status: 'cancelled', now: t0 })
    )
    expect(closeError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })
    expect(listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })).toHaveLength(1)

    const renewed = renewWorkerResourceLease(fx.store, {
      leaseId: claimed.lease.id,
      leaseToken: claimed.lease.leaseToken,
      now: t0
    })
    if (renewed.renewed) throw new Error('阻断租约不应续租成功')
    expect(renewed.code).toBe(E.LEASE_FENCE_CONFLICT)
    expect(getWorkerResourceLease(fx.store, claimed.lease.id)?.status).toBe('held')

    expect(
      releaseWorkerResourceLease(fx.store, {
        leaseId: claimed.lease.id,
        leaseToken: claimed.lease.leaseToken,
        now: t0
      })
    ).toBe(false)
    expect(getWorkerResourceLease(fx.store, claimed.lease.id)?.status).toBe('held')

    const writeError = await captureError(() =>
      writeWorkerScopedFile(fx.store, {
        scopeId: scope.id,
        relativePath: 'blocked.md',
        content: '阻断时不得写入'
      })
    )
    expect(writeError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })

    const claimBlockedError = await captureError(() =>
      claimWorkerResourceLease(fx.store, {
        scopeId: scope.id,
        resourceKind: 'browser_page',
        resourceKey: 'browser-tab:block-a-new',
        now: t0
      })
    )
    expect(claimBlockedError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })

    const otherTask = fx.createLinkedTask('其他 Worker 接管尝试')
    const otherScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: otherTask.id,
      workerId: 'worker-block-b',
      workspaceDir: joinPath(fx.dir, 'ws-block-b'),
      now: t0
    })
    const conflict = claimWorkerResourceLease(fx.store, {
      scopeId: otherScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:block-a',
      now: t0
    })
    expect(conflict.acquired).toBe(false)
    if (conflict.acquired) throw new Error('阻断租约不应被其他 Worker 接管')
    expect(conflict.code).toBe(E.LEASE_FENCE_CONFLICT)
    expect(
      (conflict.holder as { releaseBlockedReason?: string } | undefined)?.releaseBlockedReason ?? ''
    ).toContain('停止未确认')

    // 仅 Run 上持久化停止阻断（租约本身没有 release_blocked_reason）同样生效
    const runOnlyTask = fx.createLinkedTask('仅 Run 停止阻断租约')
    const run = fx.store.createAgentRun({
      taskId: runOnlyTask.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const runScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: runOnlyTask.id,
      workerId: 'worker-run-only',
      workspaceDir: joinPath(fx.dir, 'ws-run-only'),
      runId: run.id,
      now: t0
    })
    const runLeaseClaim = claimWorkerResourceLease(fx.store, {
      scopeId: runScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:run-only',
      now: t0
    })
    expect(runLeaseClaim.acquired).toBe(true)
    if (!runLeaseClaim.acquired) throw new Error('unexpected run lease claim failure')
    setAgentRunStopBlock(fx.store, run.id, RUN_STOP_REASON, t0)
    expect(getWorkerScopeStopBlockReason(fx.store, runScope.id)).toBe(RUN_STOP_REASON)
    expect(getWorkerResourceLease(fx.store, runLeaseClaim.lease.id)?.releaseBlockedReason).toBeNull()
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: runOnlyTask.id })).toHaveLength(1)

    const runCloseError = await captureError(() =>
      closeWorkerScope(fx.store, { scopeId: runScope.id, status: 'cancelled', now: t0 })
    )
    expect(runCloseError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })
    const runRenew = renewWorkerResourceLease(fx.store, {
      leaseId: runLeaseClaim.lease.id,
      leaseToken: runLeaseClaim.lease.leaseToken,
      now: t0
    })
    if (runRenew.renewed) throw new Error('仅 Run 阻断时租约不应续租成功')
    expect(runRenew.code).toBe(E.LEASE_FENCE_CONFLICT)
    expect(
      releaseWorkerResourceLease(fx.store, {
        leaseId: runLeaseClaim.lease.id,
        leaseToken: runLeaseClaim.lease.leaseToken,
        now: t0
      })
    ).toBe(false)
    const runWriteError = await captureError(() =>
      writeWorkerScopedFile(fx.store, {
        scopeId: runScope.id,
        relativePath: 'run-only.md',
        content: '阻断时不得写入'
      })
    )
    expect(runWriteError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })
    const runClaimError = await captureError(() =>
      claimWorkerResourceLease(fx.store, {
        scopeId: runScope.id,
        resourceKind: 'browser_page',
        resourceKey: 'browser-tab:run-only-new',
        now: t0
      })
    )
    expect(runClaimError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })

    const runConflict = claimWorkerResourceLease(fx.store, {
      scopeId: otherScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:run-only',
      now: t0
    })
    expect(runConflict.acquired).toBe(false)
    if (runConflict.acquired) throw new Error('仅 Run 阻断的租约不应被接管')
    expect(
      (runConflict.holder as { releaseBlockedReason?: string } | undefined)?.releaseBlockedReason ?? ''
    ).toContain('停止未确认')
  })

  it('expireWorkerResourceLeases 排除 lease 阻断与 Run 阻断租约，普通过期租约可被新 Worker 接管', () => {
    const fx = createStopGateFixture()
    const t0 = '2026-12-18T01:00:00.000Z'
    const future = '2026-12-18T01:10:00.000Z'

    const leaseBlockedTask = fx.createLinkedTask('lease 阻断过期测试')
    const leaseBlockedScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: leaseBlockedTask.id,
      workerId: 'worker-exp-lease-blocked',
      workspaceDir: joinPath(fx.dir, 'ws-exp-lease-blocked'),
      now: t0
    })
    const leaseBlockedClaim = claimWorkerResourceLease(fx.store, {
      scopeId: leaseBlockedScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-lease-blocked',
      now: t0
    })
    expect(leaseBlockedClaim.acquired).toBe(true)
    if (!leaseBlockedClaim.acquired) throw new Error('unexpected lease claim failure')
    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: leaseBlockedScope.id,
      reason: STOP_REASON,
      now: t0
    })

    const runBlockedTask = fx.createLinkedTask('Run 阻断过期测试')
    const runBlockedRun = fx.store.createAgentRun({
      taskId: runBlockedTask.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const runBlockedScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: runBlockedTask.id,
      workerId: 'worker-exp-run-blocked',
      workspaceDir: joinPath(fx.dir, 'ws-exp-run-blocked'),
      runId: runBlockedRun.id,
      now: t0
    })
    const runBlockedClaim = claimWorkerResourceLease(fx.store, {
      scopeId: runBlockedScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-run-blocked',
      now: t0
    })
    expect(runBlockedClaim.acquired).toBe(true)
    if (!runBlockedClaim.acquired) throw new Error('unexpected lease claim failure')
    setAgentRunStopBlock(fx.store, runBlockedRun.id, RUN_STOP_REASON, t0)

    const normalTask = fx.createLinkedTask('普通租约过期测试')
    const normalScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: normalTask.id,
      workerId: 'worker-exp-normal',
      workspaceDir: joinPath(fx.dir, 'ws-exp-normal'),
      now: t0
    })
    const normalClaim = claimWorkerResourceLease(fx.store, {
      scopeId: normalScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-normal',
      now: t0
    })
    expect(normalClaim.acquired).toBe(true)
    if (!normalClaim.acquired) throw new Error('unexpected lease claim failure')

    expect(expireWorkerResourceLeases(fx.store, { now: future })).toBe(1)
    expect(getWorkerResourceLease(fx.store, normalClaim.lease.id)?.status).toBe('expired')
    expect(getWorkerResourceLease(fx.store, leaseBlockedClaim.lease.id)).toMatchObject({
      status: 'held',
      releaseBlockedReason: STOP_REASON
    })
    expect(getWorkerResourceLease(fx.store, runBlockedClaim.lease.id)).toMatchObject({
      status: 'held',
      releaseBlockedReason: null
    })

    const takeoverTask = fx.createLinkedTask('新 Worker 接管测试')
    const takeoverScope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: takeoverTask.id,
      workerId: 'worker-exp-takeover',
      workspaceDir: joinPath(fx.dir, 'ws-exp-takeover'),
      now: future
    })

    const takeoverNormal = claimWorkerResourceLease(fx.store, {
      scopeId: takeoverScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-normal',
      now: future
    })
    expect(takeoverNormal.acquired).toBe(true)
    if (!takeoverNormal.acquired) throw new Error('普通过期租约应可被接管')
    expect(takeoverNormal.lease.scopeId).toBe(takeoverScope.id)

    const takeoverLeaseBlocked = claimWorkerResourceLease(fx.store, {
      scopeId: takeoverScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-lease-blocked',
      now: future
    })
    expect(takeoverLeaseBlocked.acquired).toBe(false)
    if (takeoverLeaseBlocked.acquired) throw new Error('lease 阻断租约不应被接管')
    expect(takeoverLeaseBlocked.code).toBe(E.LEASE_FENCE_CONFLICT)

    const takeoverRunBlocked = claimWorkerResourceLease(fx.store, {
      scopeId: takeoverScope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:exp-run-blocked',
      now: future
    })
    expect(takeoverRunBlocked.acquired).toBe(false)
    if (takeoverRunBlocked.acquired) throw new Error('Run 阻断租约不应被接管')
    expect(takeoverRunBlocked.code).toBe(E.LEASE_FENCE_CONFLICT)
    expect(
      (takeoverRunBlocked.holder as { releaseBlockedReason?: string } | undefined)
        ?.releaseBlockedReason ?? ''
    ).toContain('停止未确认')
  })
})

describe('REL-10 区分资源占有权与操作权限：旧 Worker 停止未知不得领新资源或提交产物', () => {
  it('阻断后旧 Worker 续租/登记交付/关闭 scope/浏览器/文件写入/授权全部被拒绝', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('旧 Worker 权限任务')
    const t0 = '2026-12-18T01:00:00.000Z'
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const started = beginExecutorWorkerCollaboration(fx.store, {
      task: fx.store.getTask(task.id)!,
      run,
      workspaceDir: joinPath(fx.dir, 'ws-old-worker'),
      nowMs: Date.parse(t0)
    })
    if (started.kind !== 'started') throw new Error('期望协作成功启动')
    const collaboration = started.collaboration
    const scope = collaboration.scope
    expect(collaboration.lease).not.toBeNull()

    const tabClaim = claimBrowserPageResourceLease(fx.store, {
      scopeId: scope.id,
      workerId: scope.workerId,
      contextScopeId: 'work_order:' + fx.orderId,
      tabId: 'tab-main'
    })
    expect(tabClaim.acquired).toBe(true)
    if (!tabClaim.acquired) throw new Error('期望浏览器租约领取成功')
    const tabLease = tabClaim.lease

    expect(
      assertBrowserPageResourceLease(fx.store, {
        resourceLeaseId: tabLease.resourceLeaseId,
        leaseToken: tabLease.leaseToken
      }).ok
    ).toBe(true)
    expect(
      verifyBrowserWorkerScopePolicy(fx.store, {
        scopeId: scope.id,
        workerId: scope.workerId,
        contextScopeId: 'work_order:' + fx.orderId,
        taskId: task.id,
        runId: run.id,
        projectId: fx.projectId
      }).ok
    ).toBe(true)

    const session = fx.store.createAgentSession({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'task_run'
    })
    fx.store.createAgentSessionRunLink({
      runId: run.id,
      sessionId: session.id,
      inputVersion: 'in_1',
      configurationFingerprint: 'fp_rel10',
      workDir: scope.workspaceDir
    })
    const beforeBlock = buildSessionExecutionAuthorization(fx.store, session)
    expect(beforeBlock.grant?.status).toBe('active')

    const held = holdExecutorWorkerCollaborationForStop(fx.store, collaboration, {
      reason: STOP_REASON,
      stopDisposition: 'unconfirmed',
      nowMs: Date.parse(t0) + 1000
    })
    expect(held.length).toBeGreaterThanOrEqual(1)
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBe(STOP_REASON)
    expect(getWorkerScopeStopBlockReason(fx.store, scope.id)).toBe(STOP_REASON)

    const renewError = await captureError(() =>
      renewExecutorWorkerCollaborationLease(fx.store, collaboration, Date.parse(t0) + 2000)
    )
    expect(renewError.message).toContain('WORKER_STOP_BLOCKED')

    const assertError = await captureError(() =>
      assertExecutorWorkerCollaborationLeaseHeld(fx.store, collaboration, Date.parse(t0) + 2000)
    )
    expect(assertError.message).toContain('WORKER_STOP_BLOCKED')
    expect(assertError.message).toContain('拒绝登记交付')

    const finishError = await captureError(() =>
      finishExecutorWorkerCollaboration(fx.store, collaboration, {
        outcome: 'completed',
        nowMs: Date.parse(t0) + 2000
      })
    )
    expect(finishError).toMatchObject({ code: E.STOP_RECONCILIATION_REQUIRED })

    const blockedTabClaim = claimBrowserPageResourceLease(fx.store, {
      scopeId: scope.id,
      workerId: scope.workerId,
      contextScopeId: 'work_order:' + fx.orderId,
      tabId: 'tab-second'
    })
    expect(blockedTabClaim.acquired).toBe(false)
    if (blockedTabClaim.acquired) throw new Error('阻断后不得领取新浏览器租约')
    expect(blockedTabClaim.code).toBe('STOP_RECONCILIATION_REQUIRED')

    const blockedTabAssert = assertBrowserPageResourceLease(fx.store, {
      resourceLeaseId: tabLease.resourceLeaseId,
      leaseToken: tabLease.leaseToken
    })
    expect(blockedTabAssert).toEqual({ ok: false, code: 'STOP_RECONCILIATION_REQUIRED' })

    const blockedPolicy = verifyBrowserWorkerScopePolicy(fx.store, {
      scopeId: scope.id,
      workerId: scope.workerId,
      contextScopeId: 'work_order:' + fx.orderId,
      taskId: task.id,
      runId: run.id,
      projectId: fx.projectId
    })
    expect(blockedPolicy).toEqual({ ok: false, code: 'WORKER_SCOPE_STOP_BLOCKED' })

    const registry = new AdeMcpLeaseRegistry()
    const blockedEnsure = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-old-worker',
      scope,
      workspaceRoot: scope.workspaceDir,
      targetPath: joinPath(scope.workspaceDir, 'delivery.md'),
      nowMs: Date.parse(t0) + 2000
    })
    expect(blockedEnsure.ok).toBe(false)
    if (blockedEnsure.ok) throw new Error('阻断后不得领取新文件写入租约')
    expect(blockedEnsure.code).toBe('worker_scope_stop_blocked')

    const blockedAuth = buildSessionExecutionAuthorization(fx.store, session)
    expect(blockedAuth.grant?.status).toBe('revoked')
    expect(blockedAuth.grant?.revokedReason ?? '').toContain('Worker scope 处于停止结果未核实')

    // 即使任务没有 account 租约（协作 lease=null），停止阻断仍必须拒绝续租与提交
    const noLeaseTask = fx.createLinkedTask('无租约协作任务', { accountTrackId: null })
    const noLeaseRun = fx.store.createAgentRun({
      taskId: noLeaseTask.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const noLeaseStarted = beginExecutorWorkerCollaboration(fx.store, {
      task: fx.store.getTask(noLeaseTask.id)!,
      run: noLeaseRun,
      workspaceDir: joinPath(fx.dir, 'ws-no-lease-worker'),
      nowMs: Date.parse(t0)
    })
    if (noLeaseStarted.kind !== 'started') throw new Error('期望无租约协作启动')
    expect(noLeaseStarted.collaboration.lease).toBeNull()
    holdExecutorWorkerCollaborationForStop(fx.store, noLeaseStarted.collaboration, {
      reason: STOP_REASON,
      stopDisposition: 'unconfirmed',
      nowMs: Date.parse(t0) + 3000
    })
    const noLeaseRenew = await captureError(() =>
      renewExecutorWorkerCollaborationLease(
        fx.store,
        noLeaseStarted.collaboration,
        Date.parse(t0) + 4000
      )
    )
    expect(noLeaseRenew.message).toContain('WORKER_STOP_BLOCKED')
    const noLeaseAssert = await captureError(() =>
      assertExecutorWorkerCollaborationLeaseHeld(
        fx.store,
        noLeaseStarted.collaboration,
        Date.parse(t0) + 4000
      )
    )
    expect(noLeaseAssert.message).toContain('WORKER_STOP_BLOCKED')
  })

  it('追踪文件租约驻留后被阻断时拒绝继续操作；仅 Run 阻断撤销授权', () => {
    const fx = createStopGateFixture()
    const t0 = '2026-12-18T01:00:00.000Z'
    const taskA = fx.createLinkedTask('追踪文件租约任务')
    const scopeA = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: taskA.id,
      workerId: 'worker-file-registry',
      workspaceDir: joinPath(fx.dir, 'ws-file-registry'),
      now: t0
    })
    const registry = new AdeMcpLeaseRegistry()
    const first = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-file-registry',
      scope: scopeA,
      workspaceRoot: scopeA.workspaceDir,
      targetPath: joinPath(scopeA.workspaceDir, 'notes.md'),
      nowMs: Date.parse(t0)
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('期望首次文件写入租约领取成功')

    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: scopeA.id,
      reason: STOP_REASON,
      now: t0
    })
    const health = registry.assertTrackedLeasesHealthy(
      fx.store,
      'sess-file-registry',
      Date.parse(t0) + 1000
    )
    expect(health.ok).toBe(false)
    if (health.ok) throw new Error('阻断后追踪租约应判定失效')
    expect(health.code).toBe('lease_lost')
    expect(health.reason).toContain('停止结果未核实')

    const ensureAfterBlock = registry.ensureFileWriteLease({
      store: fx.store,
      sessionId: 'sess-file-registry',
      scope: scopeA,
      workspaceRoot: scopeA.workspaceDir,
      targetPath: joinPath(scopeA.workspaceDir, 'notes-2.md'),
      nowMs: Date.parse(t0) + 1000
    })
    expect(ensureAfterBlock.ok).toBe(false)
    if (ensureAfterBlock.ok) throw new Error('阻断后不得继续领取文件写入租约')
    expect(ensureAfterBlock.code).toBe('worker_scope_stop_blocked')

    // 仅 Run 上存在停止阻断、没有任何 Worker scope 时，授权也必须撤销
    const taskB = fx.createLinkedTask('仅 Run 阻断授权任务')
    const runB = fx.store.createAgentRun({
      taskId: taskB.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const sessionB = fx.store.createAgentSession({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'task_run'
    })
    fx.store.createAgentSessionRunLink({
      runId: runB.id,
      sessionId: sessionB.id,
      inputVersion: 'in_run_only',
      configurationFingerprint: 'fp_run_only',
      workDir: fx.dir
    })
    const beforeBlockB = buildSessionExecutionAuthorization(fx.store, sessionB)
    expect(beforeBlockB.grant?.status).toBe('active')
    setAgentRunStopBlock(fx.store, runB.id, RUN_STOP_REASON, t0)
    const afterBlockB = buildSessionExecutionAuthorization(fx.store, sessionB)
    expect(afterBlockB.grant?.status).toBe('revoked')
    expect(afterBlockB.grant?.revokedReason ?? '').toContain('Run 处于停止结果未核实')
  })
})

describe('REL-10 旧 CLI 停止判定统一口径（P0）', () => {
  it('buildLocalProcessStopResult 按子进程退出证据判定，不再伪造 local_close confirmed:true', () => {
    const missing = buildLocalProcessStopResult('run_unit_missing', null)
    expect(missing).toMatchObject({
      outcome: 'unknown',
      scope: 'process',
      confirmed: false,
      mechanism: 'none',
      descendants: 'unknown',
      stage: 'unknown',
      inFlight: 'pending',
      processExited: false
    })
    expect(classifyAgentRunStop(missing)).toBe('unconfirmed')

    const notStarted = buildLocalProcessStopResult('run_unit_not_started', {
      started: false,
      processExited: true
    })
    expect(notStarted).toMatchObject({
      outcome: 'stopped',
      confirmed: true,
      mechanism: 'none',
      inFlight: 'settled',
      processExited: true
    })
    expect(classifyAgentRunStop(notStarted)).toBe('confirmed')

    const exited = buildLocalProcessStopResult('run_unit_exited', {
      started: true,
      processExited: true
    })
    expect(exited).toMatchObject({
      outcome: 'stopped',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      inFlight: 'settled',
      processExited: true
    })
    expect(classifyAgentRunStop(exited)).toBe('isolated')

    const notExited = buildLocalProcessStopResult('run_unit_running', {
      started: true,
      processExited: false
    })
    expect(notExited).toMatchObject({
      outcome: 'unknown',
      confirmed: false,
      mechanism: 'process_tree',
      descendants: 'unknown',
      inFlight: 'pending',
      processExited: false
    })
    expect(classifyAgentRunStop(notExited)).toBe('unconfirmed')

    const timedOut = buildLocalProcessStopResult('run_unit_timeout', {
      started: true,
      processExited: false,
      timedOut: true
    })
    expect(timedOut).toMatchObject({
      outcome: 'timeout',
      confirmed: false,
      mechanism: 'process_tree',
      descendants: 'unknown',
      inFlight: 'pending',
      processExited: false
    })
    expect(classifyAgentRunStop(timedOut)).toBe('unconfirmed')

    for (const result of [missing, notStarted, exited, notExited, timedOut]) {
      expect(result.mechanism).not.toBe('local_close')
    }
  })

  it('旧 CLI 子进程退出未确认时 stopTaskRun 不标 cancelled，保留阻断并允许人工对账后恢复派工', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('旧 CLI 停止未确认')
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    let abortObserved = false
    const hangingRunner: CliRunner = async <T,>(req: StructuredCliRequest<T>) => {
      notifyStarted()
      attachLocalProcessStopEvidence(req.signal, {
        started: true,
        processExited: false,
        detail: '测试旧 CLI 子进程已启动但退出未确认'
      })
      return await new Promise<StructuredCliResult<T>>((_resolve, reject) => {
        const onAbort = (): void => {
          abortObserved = true
          attachLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: false,
            detail: '取消后子进程退出仍未确认'
          })
          reject(createAbortError('Cancelled by test'))
        }
        if (req.signal?.aborted) {
          onAbort()
          return
        }
        req.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const execPromise = runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: hangingRunner
    })
    await started
    const inFlightRuns = fx.store.listAgentRuns(task.id)
    expect(inFlightRuns).toHaveLength(1)
    const runId = inFlightRuns[0].id
    expect(inFlightRuns[0].status).toBe('running')
    const activeScopes = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })
    expect(activeScopes).toHaveLength(1)

    const stopOutcome = await stopTaskRun(fx.store, runId)
    expect(stopOutcome.cancelled).toBe(true)
    expect(stopOutcome.stop).toBeNull()
    expect(stopOutcome.run?.status).not.toBe('cancelled')
    expect(stopOutcome.run?.stopBlockedReason ?? '').toContain('停止未确认')

    const settled = await execPromise
    expect(abortObserved).toBe(true)
    expect(settled.run.id).toBe(runId)
    expect(settled.run.status).toBe('failed')
    expect(settled.run.status).not.toBe('cancelled')
    expect(settled.task.status).toBe('needs_you')
    expect(settled.task.blockedReason ?? '').toContain('停止未确认')

    const finalRun = fx.store.getAgentRun(runId)!
    expect(finalRun.stopBlockedReason ?? '').toContain('停止未确认')
    expect(finalRun.stopBlockedReason).not.toContain('停止请求已发出')
    const heldLeases = listWorkerResourceLeases(fx.store, {
      scopeId: activeScopes[0].id,
      status: 'held'
    })
    expect(heldLeases).toHaveLength(1)
    expect(heldLeases[0].releaseBlockedReason ?? '').toContain('停止未确认')
    const scopesAfter = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })
    expect(scopesAfter).toHaveLength(1)
    expect(scopesAfter[0].status).toBe('active')

    const logs = fx.store.listAuditLogs(fx.projectId, 50, task.id)
    const stopLog = logs.find((entry) => entry.eventType === 'run_stop_unconfirmed')
    expect(stopLog).toBeTruthy()
    const metadata = JSON.parse(stopLog!.metadataJson ?? '{}') as Record<string, unknown>
    expect(metadata.stopMechanism).toBe('process_tree')
    expect(metadata.stopMechanism).not.toBe('local_close')
    expect(metadata.stopDisposition).toBe('unconfirmed')
    expect(metadata.confirmed).toBe(false)

    const gateError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: stopTextRunner('阻断时不应执行')
      })
    )
    expect(gateError.message).toContain('STOP_BLOCK_TASK_GATE')
    expect(gateError.message).toContain('已阻断重新派工')

    const reconciled = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scopesAfter[0].id,
      actor: 'ceo',
      reason: '人工核实旧 CLI 子进程已退出并完成资源对账',
      nowMs: Date.parse('2026-12-18T03:00:00.000Z')
    })
    expect(reconciled.status).toBe('cancelled')
    expect(fx.store.getTask(task.id)?.blockedReason).toBeNull()
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(task.id)!)).toBeNull()
    expect(fx.store.getAgentRun(runId)?.stopBlockedReason).toBeNull()
    expect(
      listWorkerResourceLeases(fx.store, { scopeId: scopesAfter[0].id, status: 'held' })
    ).toHaveLength(0)

    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('旧 CLI 人工对账后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  })

  it('停止时写阻断标记失败也不能退化成可派工：保留租约阻断并继续拦截重派', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('停止阻断写入失败')
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    const hangingRunner: CliRunner = async <T,>(req: StructuredCliRequest<T>) => {
      notifyStarted()
      attachLocalProcessStopEvidence(req.signal, {
        started: true,
        processExited: false,
        detail: '测试旧 CLI 子进程已启动但退出未确认'
      })
      return await new Promise<StructuredCliResult<T>>((_resolve, reject) => {
        const onAbort = (): void => {
          attachLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: false,
            detail: '取消后子进程退出仍未确认'
          })
          reject(createAbortError('Cancelled by test'))
        }
        if (req.signal?.aborted) {
          onAbort()
          return
        }
        req.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const execPromise = runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: hangingRunner
    })
    await started
    const runId = fx.store.listAgentRuns(task.id)[0]!.id
    const logPath = fx.store.getAgentRun(runId)?.logPath
    expect(logPath).toBeTruthy()

    const cancel = cancelTaskRun(fx.store, runId)
    expect(cancel.cancelled).toBe(true)
    expect(cancel.run?.status).toBe('running')
    expect(cancel.run?.stopBlockedReason ?? '').toContain('停止未确认')

    // 模拟写前阻断落库丢失，并注入后续写非空 stop_blocked_reason 一律失败的数据库故障
    fx.store.db
      .prepare('UPDATE agent_runs SET stop_blocked_reason = NULL, stop_blocked_at = NULL WHERE id = ?')
      .run(runId)
    fx.store.db.exec(
      "CREATE TRIGGER rel10_fail_stop_block BEFORE UPDATE OF stop_blocked_reason ON agent_runs WHEN NEW.stop_blocked_reason IS NOT NULL BEGIN SELECT RAISE(FAIL, 'injected stop block persist failure'); END;"
    )

    try {
      const settled = await execPromise
      expect(settled.run.status).toBe('failed')
      expect(settled.task.status).toBe('needs_you')
      expect(settled.task.blockedReason ?? '').toContain('停止未确认')

      // AgentRun 写入确实失败（保持 null），但不能因此失去停止阻断保护
      const finalRun = fx.store.getAgentRun(runId)!
      expect(finalRun.stopBlockedReason).toBeNull()
      const activeScopesAfter = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })
      expect(activeScopesAfter).toHaveLength(1)
      const heldLeases = listWorkerResourceLeases(fx.store, {
        scopeId: activeScopesAfter[0].id,
        status: 'held'
      })
      expect(heldLeases).toHaveLength(1)
      expect(heldLeases[0].releaseBlockedReason ?? '').toContain('停止未确认')

      const logText = readFileSync(logPath!, 'utf8')
      expect(logText).toContain('run stop-block persist failed')
      expect(logText).toContain('stop-hold failed')

      expect(expireWorkerResourceLeases(fx.store, { now: '2026-12-18T05:00:00.000Z' })).toBe(0)

      // 即使 Task 上的可见阻断文案被清空，租约级门禁仍拒绝重派
      fx.store.db
        .prepare('UPDATE tasks SET blocked_reason = NULL, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), task.id)
      const gateError = await captureError(() =>
        runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId: task.id,
          cliRunnerOverride: stopTextRunner('阻断写入失败也不应派工')
        })
      )
      expect(gateError.message).toContain('STOP_BLOCK_LEASE_GATE')
      expect(gateError.message).not.toContain('STOP_BLOCK_TASK_GATE')
    } finally {
      fx.store.db.exec('DROP TRIGGER IF EXISTS rel10_fail_stop_block')
    }
  })
})

describe('REL-10 崩溃恢复三场景', () => {
  it('场景一：停止请求后阻断落库前崩溃，恢复仍阻断重派与租约过期，人工对账后恢复', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('崩溃场景一')
    const t0 = '2026-12-18T01:00:00.000Z'
    const future = '2026-12-18T02:00:00.000Z'
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const scope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-crash-1',
      workspaceDir: joinPath(fx.dir, 'ws-crash-1'),
      runId: run.id,
      now: t0
    })
    const claimed = claimWorkerResourceLease(fx.store, {
      scopeId: scope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:crash-1',
      now: t0
    })
    expect(claimed.acquired).toBe(true)
    if (!claimed.acquired) throw new Error('unexpected lease claim failure')
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason ?? null).toBeNull()

    fx.store.close()
    fx.store = new AdeStore(fx.dbPath)
    fx.guardrails = new GuardrailEngine(fx.store, getToolSpec)

    const recoveredRun = fx.store.getAgentRun(run.id)!
    expect(recoveredRun.status).toBe('failed')
    expect(recoveredRun.stopBlockedReason ?? '').toContain('进程中断')
    const recoveredLease = getWorkerResourceLease(fx.store, claimed.lease.id)!
    expect(recoveredLease.status).toBe('held')
    expect(recoveredLease.releaseBlockedReason ?? '').toContain('进程中断')
    expect(expireWorkerResourceLeases(fx.store, { now: future })).toBe(0)

    const gateError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: stopTextRunner('崩溃场景一阻断时不应执行')
      })
    )
    expect(gateError.message).toContain('STOP_BLOCK_TASK_GATE')
    expect(gateError.message).toContain('已阻断重新派工')

    const reconciled = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scope.id,
      actor: 'ceo',
      reason: '人工核实崩溃前执行已停止并释放资源',
      nowMs: Date.parse(future)
    })
    expect(reconciled.status).toBe('cancelled')
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBeNull()
    expect(fx.store.getTask(task.id)?.blockedReason).toBeNull()
    expect(
      listWorkerResourceLeases(fx.store, { scopeId: scope.id, status: 'held' })
    ).toHaveLength(0)

    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('崩溃场景一人工对账后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  })

  it('场景二：结算外部操作时崩溃，恢复保留原停止阻断事实与租约阻断，人工对账后恢复', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('崩溃场景二')
    const t0 = '2026-12-18T01:00:00.000Z'
    const future = '2026-12-18T02:00:00.000Z'
    const originalReason = '在途操作未结算（结算外部操作时进程中断）：需人工核对已提交平台动作'
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const scope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-crash-2',
      workspaceDir: joinPath(fx.dir, 'ws-crash-2'),
      runId: run.id,
      now: t0
    })
    const claimed = claimWorkerResourceLease(fx.store, {
      scopeId: scope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:crash-2',
      now: t0
    })
    expect(claimed.acquired).toBe(true)
    if (!claimed.acquired) throw new Error('unexpected lease claim failure')
    setAgentRunStopBlock(fx.store, run.id, originalReason, t0)
    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: scope.id,
      reason: originalReason,
      now: t0
    })
    fx.store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'user',
      reason: originalReason
    })

    fx.store.close()
    fx.store = new AdeStore(fx.dbPath)
    fx.guardrails = new GuardrailEngine(fx.store, getToolSpec)

    const recoveredRun = fx.store.getAgentRun(run.id)!
    expect(recoveredRun.status).toBe('failed')
    expect(recoveredRun.stopBlockedReason).toBe(originalReason)
    const recoveredLease = getWorkerResourceLease(fx.store, claimed.lease.id)!
    expect(recoveredLease.status).toBe('held')
    expect(recoveredLease.releaseBlockedReason).toBe(originalReason)
    expect(getWorkerScopeStopBlockReason(fx.store, scope.id)).toBe(originalReason)
    expect(expireWorkerResourceLeases(fx.store, { now: future })).toBe(0)

    const gateError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: stopTextRunner('崩溃场景二阻断时不应执行')
      })
    )
    expect(gateError.message).toContain('STOP_BLOCK_TASK_GATE')
    expect(gateError.message).toContain('已阻断重新派工')
    expect(gateError.message).toContain(originalReason)

    const reconciled = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scope.id,
      actor: 'ceo',
      reason: '人工核对平台动作结算情况后确认停止',
      nowMs: Date.parse(future)
    })
    expect(reconciled.status).toBe('cancelled')
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBeNull()
    expect(fx.store.getTask(task.id)?.blockedReason).toBeNull()
    expect(
      listWorkerResourceLeases(fx.store, { scopeId: scope.id, status: 'held' })
    ).toHaveLength(0)

    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('崩溃场景二人工对账后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  })

  it('场景三：无阻断租约任务被改写状态/清除 blockedReason 后重启，仍按 Run 阻断事实拦截并可对账恢复', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('崩溃场景三', { accountTrackId: null })
    const t0 = '2026-12-18T01:00:00.000Z'
    const future = '2026-12-18T02:00:00.000Z'
    const customReason = '停止未确认（unknown）：无租约任务的原始停止阻断原因'
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    setAgentRunStopBlock(fx.store, run.id, customReason, t0)
    fx.store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'user',
      reason: customReason
    })
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: task.id })).toHaveLength(0)
    expect(listWorkerScopes(fx.store, { taskId: task.id })).toHaveLength(0)

    // 模拟直接改写可编辑的 Task 状态/文案，清掉可见停止阻断
    fx.store.db
      .prepare('UPDATE tasks SET status = ?, blocked_reason = NULL, updated_at = ? WHERE id = ?')
      .run('todo', new Date().toISOString(), task.id)

    fx.store.close()
    fx.store = new AdeStore(fx.dbPath)
    fx.guardrails = new GuardrailEngine(fx.store, getToolSpec)

    const recoveredRun = fx.store.getAgentRun(run.id)!
    expect(recoveredRun.status).toBe('failed')
    expect(recoveredRun.stopBlockedReason).toBe(customReason)

    let modelCalls = 0
    const failingRunner: CliRunner = async () => {
      modelCalls += 1
      throw new Error('阻断任务不得调用模型或执行器')
    }
    const gateError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: failingRunner
      })
    )
    expect(gateError.message).toContain('STOP_BLOCK_TASK_GATE')
    expect(gateError.message).toContain('已阻断重新派工')
    expect(gateError.message).toContain(customReason)
    expect(modelCalls).toBe(0)

    const reconciledTask = reconcileStopBlockedTask(fx.store, {
      taskId: task.id,
      actor: 'ceo',
      reason: '人工核实无租约任务已停止，解除阻断',
      nowMs: Date.parse(future)
    })
    expect(reconciledTask.blockedReason).toBeNull()
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBeNull()
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(task.id)!)).toBeNull()

    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('崩溃场景三人工对账后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  })
})
