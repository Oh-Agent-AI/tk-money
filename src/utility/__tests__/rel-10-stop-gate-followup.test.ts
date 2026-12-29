/**
 * REL-10 停止门禁第三轮小范围补漏：
 * 1) 自动超时/执行状态未知进入同一停止决策与资源保护；
 * 2) 进程树退出确认（含后代进程）与媒体付费请求在途 fail-closed；
 * 3) 单 Scope 对账不得连带释放同一任务下其他未核实资源。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { genericDocumentExecution } from '../../shared/execution'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { AgentStopResult } from '../agent-session/stop-result'
import {
  attachLocalProcessStopEvidence,
  buildLocalProcessStopResult,
  classifyAgentRunStop,
  createStopTimeoutError,
  getLocalProcessStopEvidence
} from '../agent-session/stop-result'
import { setAgentRunStopBlock } from '../db/agent-runs'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import {
  blockWorkerScopeLeaseRelease,
  claimWorkerResourceLease,
  createWorkerScope,
  expireWorkerResourceLeases,
  getWorkerResourceLease,
  getWorkerScopeStopBlockReason,
  listStopBlockedWorkerLeases,
  listWorkerResourceLeases,
  listWorkerScopes,
  reconcileStopBlockedWorkerScope
} from '../db/worker-collaboration'
import { reconcileStopBlockedExecutorCollaboration } from '../db/worker-collaboration-wiring'
import { runTaskExecutor } from '../executor/task-executor'
import { isProcessAlive, isProcessTreeExited } from '../runtime/run-controller'
import { runStructuredCli, type StructuredCliRequest } from '../runtime/cli-runner'
import { generateVideoWithMmx } from '../runtime/mmx-media-adapter'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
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

const STOP_REASON = '停止未确认（timeout）：补漏测试停止结果未核实'
const NATIVE_DELIVERY = JSON.stringify({
  summary: '原生会话超时恢复后完成',
  body: '这是原生会话超时恢复后的正文',
  outputs: []
})

class NativeFailureDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  private closed = false
  readonly sessionId = 'native-followup-session'

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: {
      firstStopReason: 'timeout' | 'unknown'
      promptCalls: { count: number }
    }
  ) {}

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'native-model' }
  }

  async prompt(_text: string, _options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.behavior.promptCalls.count += 1
    if (this.behavior.promptCalls.count === 1) {
      return { stopReason: this.behavior.firstStopReason, text: '' }
    }
    return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
  }

  async closeSession(): Promise<AgentStopResult> {
    return {
      outcome: 'timeout',
      scope: 'session',
      confirmed: false,
      mechanism: 'session_close',
      descendants: 'unknown',
      processExited: false,
      detail: 'session/close timed out waiting for peer'
    }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

async function runNativeFailureCase(firstStopReason: 'timeout' | 'unknown'): Promise<void> {
  const fx = createStopGateFixture()
  seedVerifiedSessionObservation(fx.store)
  const task = fx.createLinkedTask('原生会话自动超时/未知', {
    execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
  })
  const promptCalls = { count: 0 }
  const service = new AgentSessionService(fx.store, {
    dataDir: fx.dir,
    createSession: (driverOptions) => new NativeFailureDriver(driverOptions, { firstStopReason, promptCalls })
  })
  try {
    const settled = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      agentSessions: service
    })
    expect(settled.run.status).toBe('failed')
    expect(settled.run.status).not.toBe('cancelled')
    expect(settled.run.stopBlockedReason ?? '').toContain('停止未确认')
    expect(settled.task.status).toBe('needs_you')
    expect(settled.task.blockedReason ?? '').toContain('停止未确认')
    expect(getTaskUnresolvedStopBlockReason(fx.store, settled.task)).not.toBeNull()

    const activeScopes = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })
    expect(activeScopes).toHaveLength(1)
    const held = listWorkerResourceLeases(fx.store, {
      scopeId: activeScopes[0].id,
      status: 'held'
    })
    expect(held).toHaveLength(1)
    expect(held[0].releaseBlockedReason ?? '').toContain('停止未确认')
    expect(expireWorkerResourceLeases(fx.store, { now: '2026-12-18T09:00:00.000Z' })).toBe(0)

    const gate = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        agentSessions: service
      })
    )
    expect(gate.message).toContain('STOP_BLOCK_TASK_GATE')

    const reconciled = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: activeScopes[0].id,
      actor: 'ceo',
      reason: '人工核实原生会话已停止',
      nowMs: Date.parse('2026-12-18T09:10:00.000Z')
    })
    expect(reconciled.status).toBe('cancelled')
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(task.id)!)).toBeNull()

    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      agentSessions: service
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  } finally {
    service.closeAll()
  }
}

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是交付 / 停止 / 账本机制本身（桩驱动没有实现探测协议），显式 off 恢复改动前路径，
// 验证记录沿用夹具里手工种下的那条。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('REL-10 补漏一：自动超时与停止状态未知共用停止门禁', () => {
  it('原生 Session 返回 timeout 时不走普通失败释放：保留阻断与资源，人工对账后恢复', async () => {
    await runNativeFailureCase('timeout')
  }, 30_000)

  it('原生 Session 返回 unknown 时不走普通失败释放：保留阻断与资源，人工对账后恢复', async () => {
    await runNativeFailureCase('unknown')
  }, 30_000)

  it('CLI 自动超时错误（非用户取消）进入停止门禁：保留租约阻断且人工对账后恢复派工', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('CLI 自动超时未确认')
    const timingOutRunner: CliRunner = async <T,>(req: StructuredCliRequest<T>) => {
      attachLocalProcessStopEvidence(req.signal, {
        started: true,
        processExited: false,
        timedOut: true,
        detail: 'CLI 自动超时后进程树退出仍未确认'
      })
      throw createStopTimeoutError('CLI runtime "cli_codex" timed out after 500ms')
    }

    const settled = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: timingOutRunner as unknown as CliRunner
    })
    expect(settled.run.status).toBe('failed')
    expect(settled.run.status).not.toBe('cancelled')
    expect(settled.run.stopBlockedReason ?? '').toContain('停止未确认')
    expect(settled.task.status).toBe('needs_you')
    expect(settled.task.blockedReason ?? '').toContain('停止未确认')

    const activeScopes = listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })
    expect(activeScopes).toHaveLength(1)
    const held = listWorkerResourceLeases(fx.store, {
      scopeId: activeScopes[0].id,
      status: 'held'
    })
    expect(held).toHaveLength(1)
    expect(held[0].releaseBlockedReason ?? '').toContain('停止未确认')

    const gate = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: stopTextRunner('阻断时不应执行')
      })
    )
    expect(gate.message).toContain('STOP_BLOCK_TASK_GATE')

    reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: activeScopes[0].id,
      actor: 'ceo',
      reason: '人工核实 CLI 超时进程已停止',
      nowMs: Date.parse('2026-12-18T09:20:00.000Z')
    })
    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('CLI 自动超时人工对账后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  }, 30_000)
})

describe('REL-10 补漏二：进程树退出确认与付费媒体请求在途', () => {
  it('进程树退出判定：仍有后代存活或无法枚举进程表时 fail-closed', () => {
    const snapshot = { rootPid: 100, pids: [100, 101], complete: true }
    expect(isProcessTreeExited(snapshot, (pid) => pid === 100)).toBe(false)
    expect(isProcessTreeExited(snapshot, (pid) => pid === 101)).toBe(false)
    expect(isProcessTreeExited(snapshot, () => false)).toBe(true)
    expect(isProcessTreeExited({ rootPid: 100, pids: [100], complete: false }, () => false)).toBe(false)
    expect(isProcessTreeExited({ rootPid: 100, pids: [], complete: true }, () => true)).toBe(true)
  })

  it('付费媒体请求可能在途时即使本地进程已退出也不得判定 confirmed', () => {
    const paid = buildLocalProcessStopResult('run_paid_in_flight', {
      started: true,
      processExited: true,
      paidRequestInFlight: true,
      detail: '付费媒体请求可能仍在途'
    })
    expect(paid).toMatchObject({
      outcome: 'unknown',
      scope: 'process',
      confirmed: false,
      mechanism: 'process_tree',
      descendants: 'unknown',
      stage: 'unknown',
      inFlight: 'pending',
      processExited: true
    })
    expect(paid.detail ?? '').toContain('付费媒体请求')
    expect(classifyAgentRunStop(paid)).toBe('unconfirmed')

    const paidTimeout = buildLocalProcessStopResult('run_paid_timeout', {
      started: true,
      processExited: true,
      paidRequestInFlight: true,
      timedOut: true
    })
    expect(paidTimeout.outcome).toBe('timeout')
    expect(paidTimeout.confirmed).toBe(false)
    expect(classifyAgentRunStop(paidTimeout)).toBe('unconfirmed')
  })

  it('真实 CLI 自动超时确认整棵进程树（含后代）退出并记录退出证据', async () => {
    const fx = createStopGateFixture()
    const childPidPath = join(fx.dir, 'grandchild.pid')
    const script = join(fx.dir, 'slow-cli-with-child.cjs')
    writeFileSync(
      script,
      [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { stdio: 'ignore' });",
        'writeFileSync(' + JSON.stringify(childPidPath) + ', String(child.pid));',
        'setInterval(() => {}, 5000);'
      ].join('\n'),
      'utf-8'
    )
    const controller = new AbortController()
    const schema = z.object({ ok: z.boolean() })
    const logPath = join(fx.dir, 'cli-timeout.log')
    const startedAt = Date.now()
    const caught = await captureError(() =>
      runStructuredCli({
        runtimeId: 'cli_claude',
        prompt: 'wait until timeout',
        jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        zodSchema: schema,
        workDir: fx.dir,
        logPath,
        timeoutMs: 350,
        signal: controller.signal,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [script],
          resolvedPath: script
        }
      })
    )
    expect(caught.name).toBe('TimeoutError')
    expect(Date.now() - startedAt).toBeLessThan(12_000)

    const evidence = getLocalProcessStopEvidence(controller.signal)
    expect(evidence).toMatchObject({ started: true, processExited: true })
    const stopResult = buildLocalProcessStopResult('run_cli_auto_timeout', evidence)
    expect(stopResult.mechanism).toBe('process_tree')
    expect(stopResult.confirmed).toBe(true)
    expect(classifyAgentRunStop(stopResult)).toBe('isolated')

    const grandchildPid = Number(readFileSync(childPidPath, 'utf-8'))
    expect(Number.isInteger(grandchildPid)).toBe(true)
    expect(isProcessAlive(grandchildPid)).toBe(false)
  }, 30_000)

  it('MiniMax 媒体生成取消接入统一退出证据，付费请求在途时 fail-closed', async () => {
    const fx = createStopGateFixture()
    const slowMmx = join(fx.dir, 'mock-mmx-paid.cjs')
    writeFileSync(slowMmx, 'setInterval(() => {}, 5000);', 'utf-8')
    const controller = new AbortController()
    const cancelPromise = generateVideoWithMmx({
      prompt: 'paid media in flight',
      outPath: join(fx.dir, 'mmx-cancel', 'clip.mp4'),
      logPath: join(fx.dir, 'mmx-cancel', 'mmx.log'),
      timeoutMs: 30_000,
      signal: controller.signal,
      commandOverride: {
        executable: process.execPath,
        prefixArgs: [slowMmx],
        resolvedPath: slowMmx
      }
    })
    setTimeout(() => controller.abort(), 150)
    await expect(cancelPromise).rejects.toMatchObject({ name: 'AbortError' })

    const evidence = getLocalProcessStopEvidence(controller.signal)
    expect(evidence).toMatchObject({
      started: true,
      paidRequestInFlight: true,
      processExited: true
    })
    const stopResult = buildLocalProcessStopResult('run_mmx_paid_cancel', evidence)
    expect(stopResult.confirmed).toBe(false)
    expect(classifyAgentRunStop(stopResult)).toBe('unconfirmed')
    expect(stopResult.detail ?? '').toContain('付费')

    // 启动前取消：没有子进程与付费请求，允许确认
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      generateVideoWithMmx({
        prompt: 'pre aborted',
        outPath: join(fx.dir, 'mmx-pre', 'clip.mp4'),
        logPath: join(fx.dir, 'mmx-pre', 'mmx.log'),
        signal: preAborted.signal,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [slowMmx],
          resolvedPath: slowMmx
        }
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    const preEvidence = getLocalProcessStopEvidence(preAborted.signal)
    expect(preEvidence).toMatchObject({
      started: false,
      processExited: true,
      paidRequestInFlight: false
    })
    expect(classifyAgentRunStop(buildLocalProcessStopResult('run_mmx_pre', preEvidence))).toBe(
      'confirmed'
    )
  }, 30_000)
})

describe('REL-10 补漏三：单 Scope 对账不得连带释放同任务其他未核实资源', () => {
  it('两个 Scope 分别阻断时，对账 Scope A 只释放 A，B 的租约/Run/任务阻断保持', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('单 Scope 对账范围')
    const t0 = '2026-12-18T10:00:00.000Z'
    // 停止未核实的 Run 已经结束为 failed（仍带 stop_blocked_reason 阻断），避免与派工的单活 Run 检查混淆。
    const runA = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'failed'
    })
    const runB = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'failed'
    })
    const scopeA = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-reconcile-a',
      workspaceDir: join(fx.dir, 'ws-reconcile-a'),
      runId: runA.id,
      now: t0
    })
    const scopeB = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-reconcile-b',
      workspaceDir: join(fx.dir, 'ws-reconcile-b'),
      runId: runB.id,
      now: t0
    })
    const leaseA = claimWorkerResourceLease(fx.store, {
      scopeId: scopeA.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:reconcile-a',
      now: t0
    })
    const leaseB = claimWorkerResourceLease(fx.store, {
      scopeId: scopeB.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:reconcile-b',
      now: t0
    })
    if (!leaseA.acquired || !leaseB.acquired) throw new Error('unexpected lease claim failure')
    blockWorkerScopeLeaseRelease(fx.store, { scopeId: scopeA.id, reason: STOP_REASON, now: t0 })
    blockWorkerScopeLeaseRelease(fx.store, { scopeId: scopeB.id, reason: STOP_REASON, now: t0 })
    setAgentRunStopBlock(fx.store, runA.id, STOP_REASON, t0)
    setAgentRunStopBlock(fx.store, runB.id, STOP_REASON, t0)
    fx.store.db
      .prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE id = ?')
      .run(STOP_REASON, t0, task.id)

    const reconciledA = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scopeA.id,
      actor: 'ceo',
      reason: '核实 Scope A 已停止',
      nowMs: Date.parse(t0)
    })
    expect(reconciledA.status).toBe('cancelled')
    expect(getWorkerResourceLease(fx.store, leaseA.lease.id)?.status).toBe('released')

    // Scope B 与同一任务的任务级/Run 级阻断必须原样保留
    expect(fx.store.getTask(task.id)?.blockedReason ?? '').toContain('停止未确认')
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(task.id)!)).not.toBeNull()
    expect(fx.store.getAgentRun(runB.id)?.stopBlockedReason).toBe(STOP_REASON)
    expect(getWorkerScopeStopBlockReason(fx.store, scopeB.id)).toBe(STOP_REASON)
    expect(getWorkerResourceLease(fx.store, leaseB.lease.id)).toMatchObject({
      status: 'held',
      releaseBlockedReason: STOP_REASON
    })
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: task.id })).toHaveLength(1)
    expect(listWorkerScopes(fx.store, { taskId: task.id, status: 'active' }).map((s) => s.id)).toEqual([
      scopeB.id
    ])
    expect(expireWorkerResourceLeases(fx.store, { now: '2026-12-18T12:00:00.000Z' })).toBe(0)

    const gate = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        cliRunnerOverride: stopTextRunner('B 未核实前不得派工')
      })
    )
    expect(gate.message).toContain('STOP_BLOCK_TASK_GATE')

    reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scopeB.id,
      actor: 'ceo',
      reason: '核实 Scope B 已停止',
      nowMs: Date.parse(t0) + 60_000
    })
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(task.id)!)).toBeNull()
    expect(fx.store.getAgentRun(runB.id)?.stopBlockedReason).toBeNull()
    expect(getWorkerResourceLease(fx.store, leaseB.lease.id)?.status).toBe('released')
    const redispatch = await runTaskExecutor({
      store: fx.store,
      guardrails: fx.guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      cliRunnerOverride: stopTextRunner('全部 Scope 核实后恢复派工')
    })
    expect(redispatch.run.status, redispatch.run.errorMessage ?? '').toBe('succeeded')
  }, 30_000)

  it('同一 Run 下有两个 active Scope 时，对账一个 Scope 保留 Run 停止阻断直到另一个也核实', () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('同 Run 单 Scope 对账')
    const t0 = '2026-12-18T11:00:00.000Z'
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      triggeredBy: 'test',
      status: 'running'
    })
    const scopeA = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-same-run-a',
      workspaceDir: join(fx.dir, 'ws-same-run-a'),
      runId: run.id,
      now: t0
    })
    const scopeB = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-same-run-b',
      workspaceDir: join(fx.dir, 'ws-same-run-b'),
      runId: run.id,
      now: t0
    })
    const leaseA = claimWorkerResourceLease(fx.store, {
      scopeId: scopeA.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:same-run-a',
      now: t0
    })
    const leaseB = claimWorkerResourceLease(fx.store, {
      scopeId: scopeB.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:same-run-b',
      now: t0
    })
    if (!leaseA.acquired || !leaseB.acquired) throw new Error('unexpected lease claim failure')
    blockWorkerScopeLeaseRelease(fx.store, { scopeId: scopeA.id, reason: STOP_REASON, now: t0 })
    blockWorkerScopeLeaseRelease(fx.store, { scopeId: scopeB.id, reason: STOP_REASON, now: t0 })
    setAgentRunStopBlock(fx.store, run.id, STOP_REASON, t0)

    const reconciledA = reconcileStopBlockedWorkerScope(fx.store, {
      scopeId: scopeA.id,
      reason: '只核实 Scope A',
      now: t0
    })
    expect(reconciledA.scope.status).toBe('cancelled')
    expect(getWorkerResourceLease(fx.store, leaseA.lease.id)?.status).toBe('released')
    // 同一 Run 仍有其他 active Scope：Run 停止阻断必须保留
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBe(STOP_REASON)
    expect(getWorkerResourceLease(fx.store, leaseB.lease.id)).toMatchObject({
      status: 'held',
      releaseBlockedReason: STOP_REASON
    })
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: task.id })).toHaveLength(1)

    reconcileStopBlockedWorkerScope(fx.store, {
      scopeId: scopeB.id,
      reason: '核实剩余 Scope B',
      now: '2026-12-18T11:05:00.000Z'
    })
    expect(fx.store.getAgentRun(run.id)?.stopBlockedReason).toBeNull()
    expect(getWorkerResourceLease(fx.store, leaseB.lease.id)?.status).toBe('released')
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: task.id })).toHaveLength(0)
  }, 30_000)
})
