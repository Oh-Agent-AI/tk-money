/**
 * REL-10 停止门禁加固：任务级写入路径、Manager/Bot/IPC/内容包、无阻断租约任务、
 * 人工对账严格校验与两道门禁可区分。
 */
import { join as joinPath } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BotAction, BotMessage } from '../../shared/contracts'
import { genericDocumentExecution, humanExecution } from '../../shared/execution'
import { IPC_CHANNELS } from '../../shared/ipc'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { applyBotAction } from '../bot/actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createUtilityRuntime } from '../index'
import { setAgentRunStopBlock } from '../db/agent-runs'
import {
  blockWorkerScopeLeaseRelease,
  claimWorkerResourceLease,
  createWorkerScope,
  getWorkerScopeStopBlockReason,
  listStopBlockedWorkerLeases,
  listWorkerScopes
} from '../db/worker-collaboration'
import {
  beginExecutorWorkerCollaboration,
  reconcileStopBlockedExecutorCollaboration,
  reconcileStopBlockedTask
} from '../db/worker-collaboration-wiring'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { getWorkOrder, transitionWorkOrder } from '../db/work-orders'
import { runTaskExecutor } from '../executor/task-executor'
import { WORKER_COLLABORATION_ERROR_CODES as E } from '../../shared/worker-collaboration-contracts'
import {
  cleanupStopGateFixtures,
  confirmOrderForTest,
  createStopGateFixture,
  stopTextRunner
} from './helpers/stop-gate-fixture'

afterEach(() => {
  cleanupStopGateFixtures()
})

async function captureError(run: () => Promise<unknown> | unknown): Promise<Error> {
  try {
    await run()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('期望操作被拒绝，但实际成功')
}

const STOP_REASON = '停止未确认（timeout）：测试停止结果未核实'

function attachStoppedRun(
  fx: ReturnType<typeof createStopGateFixture>,
  taskId: string,
  options: { status?: 'failed' | 'running'; reason?: string; markNeedsYou?: boolean } = {}
): string {
  const reason = options.reason ?? STOP_REASON
  const run = fx.store.createAgentRun({
    taskId,
    projectId: fx.projectId,
    agentRole: 'coordinator',
    runtimeId: 'cli_codex',
    triggeredBy: 'test',
    status: options.status ?? 'failed'
  })
  setAgentRunStopBlock(fx.store, run.id, reason)
  if (options.markNeedsYou !== false) {
    const current = fx.store.getTask(taskId)!
    if (current.status === 'todo') {
      fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'user', reason })
    }
  }
  return run.id
}

describe('REL-10 任务级门禁与两道门禁可区分', () => {
  it('仅任务级阻断命中 STOP_BLOCK_TASK_GATE，仅租约级阻断命中 STOP_BLOCK_LEASE_GATE', async () => {
    const fx = createStopGateFixture()
    // 仅任务级：有 AgentRun 停止阻断事实，但不持有阻断租约
    const taskOnly = fx.createLinkedTask('仅任务门禁', { accountTrackId: null })
    attachStoppedRun(fx, taskOnly.id)
    expect(listStopBlockedWorkerLeases(fx.store, { taskId: taskOnly.id })).toHaveLength(0)
    const taskError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: taskOnly.id
      })
    )
    expect(taskError.message).toContain('STOP_BLOCK_TASK_GATE')
    expect(taskError.message).toContain('已阻断重新派工')
    expect(taskError.message).not.toContain('STOP_BLOCK_LEASE_GATE')

    // 仅租约级：任务没有 blockedReason 与 Run 停止阻断，但存在 release-blocked held 租约
    const leaseOnly = fx.createLinkedTask('仅租约门禁')
    const datetime = '2026-12-18T01:00:00.000Z'
    const scope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: leaseOnly.id,
      workerId: 'worker-lease-gate',
      workspaceDir: joinPath(fx.dir, 'ws-lease-gate'),
      now: datetime
    })
    const claimed = claimWorkerResourceLease(fx.store, {
      scopeId: scope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:lease-gate',
      now: datetime
    })
    expect(claimed.acquired).toBe(true)
    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: scope.id,
      reason: STOP_REASON,
      now: datetime
    })
    expect(scope.status).toBe('active')
    expect(getWorkerScopeStopBlockReason(fx.store, scope.id)).toContain('停止未确认')
    expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(leaseOnly.id)!)).toBeNull()
    const leaseError = await captureError(() =>
      runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: leaseOnly.id,
        cliRunnerOverride: stopTextRunner('若租约门禁缺失则会执行')
      })
    )
    expect(leaseError.message).toContain('STOP_BLOCK_LEASE_GATE')
    expect(leaseError.message).not.toContain('STOP_BLOCK_TASK_GATE')
  })
})

describe('REL-10 原第 1 条各写入路径逐一拦住', () => {
  it('updateTask 清 blockedReason、updateTaskStatus、transitionTask、reviewTask、内容包保存与终态重开均被拦住', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('写入路径任务')
    attachStoppedRun(fx, task.id)
    const stopped = fx.store.getTask(task.id)!
    expect(stopped.status).toBe('needs_you')
    expect(stopped.blockedReason).toContain('停止未确认')

    // UI / IPC / updateTask 清 blockedReason
    expect(() => fx.store.updateTask({ taskId: task.id, blockedReason: null })).toThrow(
      /STOP_BLOCK_TASK_GATE/
    )
    expect(fx.store.getTask(task.id)?.blockedReason).toContain('停止未确认')

    // updateTaskStatus 原始状态写入
    expect(() => fx.store.updateTaskStatus(task.id, 'todo')).toThrow(/STOP_BLOCK_TASK_GATE/)
    expect(fx.store.getTask(task.id)?.status).toBe('needs_you')

    // TASKS_TRANSITION 经 transitionTask
    expect(() => fx.store.transitionTask({ taskId: task.id, toStatus: 'todo' })).toThrow(
      /STOP_BLOCK_TASK_GATE/
    )
    expect(fx.store.getTask(task.id)?.status).toBe('needs_you')

    // needs_you -> cancelled 允许，但不得清除停止阻断文案；cancelled -> todo 即使带 bypassReason 也拒绝
    const cancelled = fx.store.transitionTask({
      taskId: task.id,
      toStatus: 'cancelled',
      actor: 'bot',
      reason: 'CEO 取消'
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.blockedReason).toContain('停止未确认')
    expect(() =>
      fx.store.transitionTask({
        taskId: task.id,
        toStatus: 'todo',
        actor: 'ceo',
        bypassReason: 'CEO 要求重开'
      })
    ).toThrow(/STOP_BLOCK_TASK_GATE/)
    expect(fx.store.getTask(task.id)?.status).toBe('cancelled')

    // reviewTask 验收/退回同样拒绝
    const reviewTaskStopped = fx.createLinkedTask('验收路径任务')
    fx.store.transitionTask({ taskId: reviewTaskStopped.id, toStatus: 'review', actor: 'user' })
    attachStoppedRun(fx, reviewTaskStopped.id, { markNeedsYou: false })
    expect(() =>
      fx.store.reviewTask({ taskId: reviewTaskStopped.id, decision: 'approve', actor: 'user' })
    ).toThrow(/STOP_BLOCK_TASK_GATE/)

    // 内容包保存（内部会清 blockedReason 并转 review）同样被拦住且不留下资产
    const contentTask = fx.createLinkedTask('内容包保存任务', { taskType: 'content' })
    attachStoppedRun(fx, contentTask.id)
    const beforeAssets = fx.store.listAssets(fx.projectId).length
    await expect(
      assembleContentPackage(fx.store, fx.dir, {
        taskId: contentTask.id,
        type: 'text',
        body: '阻断时不得保存内容包',
        assetIds: []
      })
    ).rejects.toThrow(/STOP_BLOCK_TASK_GATE/)
    expect(fx.store.listAssets(fx.projectId)).toHaveLength(beforeAssets)
    expect(fx.store.getTask(contentTask.id)?.status).toBe('needs_you')
    expect(fx.store.getTask(contentTask.id)?.blockedReason).toContain('停止未确认')
  })

  it('Manager resolve_blocker(retry)、Bot rerun_task 被任务级门禁拒绝', async () => {
    const fx = createStopGateFixture()
    const managerTask = fx.createLinkedTask('Manager 恢复任务')
    attachStoppedRun(fx, managerTask.id)
    const managerStopped = fx.store.getTask(managerTask.id)!
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: { ...DEFAULT_MANAGER_POLICY, autoRecoverFailedTasks: true, maxRecoveryAttempts: 1 }
    })
    const receipt = await tool.execute({
      actionId: 'rel10-manager-recover-1',
      projectId: fx.projectId,
      targetRef: managerTask.id,
      expectedVersion: managerTaskStateVersion(managerStopped),
      reason: '自动重试失败任务',
      action: {
        kind: 'resolve_blocker',
        payload: { taskId: managerTask.id, strategy: 'retry' }
      }
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason ?? '').toContain('STOP_BLOCK_TASK_GATE')
    expect(fx.store.getTask(managerTask.id)?.status).toBe('needs_you')

    const botTask = fx.createLinkedTask('Bot 重跑任务')
    attachStoppedRun(fx, botTask.id)
    const botStopped = fx.store.getTask(botTask.id)!
    const action: BotAction = {
      id: 'bot-rerun-1',
      label: '重跑',
      recommended: true,
      type: 'rerun_task',
      taskId: botTask.id,
      approvalId: null
    }
    const message: BotMessage = {
      id: 'msg-rel10-1',
      projectId: fx.projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '停止未确认',
      plan: null,
      preFlight: [],
      actions: [action],
      taskId: botTask.id,
      runId: null,
      createdAt: new Date().toISOString(),
      actedAt: null,
      retrospectiveId: null,
      generatedBy: null
    }
    let resetCalls = 0
    let workflowCalls = 0
    await expect(
      applyBotAction(
        {
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          runTask: (async () => undefined) as never,
          startWorkflow: () => {
            workflowCalls += 1
          },
          resetTaskFailures: () => {
            resetCalls += 1
          }
        },
        { projectId: fx.projectId, message, action }
      )
    ).rejects.toThrow(/STOP_BLOCK_TASK_GATE/)
    expect(fx.store.getTask(botTask.id)?.status).toBe(botStopped.status)
    expect(resetCalls).toBe(0)
    expect(workflowCalls).toBe(0)
  })

  it('IPC TASKS_TRANSITION / TASKS_UPDATE / TASKS_UPDATE_STATUS 走同一任务级门禁', async () => {
    const fx = createStopGateFixture()
    const runtime = createUtilityRuntime({
      dataDir: fx.dir,
      dbPath: joinPath(fx.dir, 'ipc-ade.sqlite'),
      skillsDir: joinPath(fx.dir, 'empty-skills')
    })
    try {
      const project = runtime.store.createProject({ name: 'IPC 门禁项目', category: 'SaaS' })
      const task = runtime.store.createTask({
        projectId: project.id,
        title: 'IPC 停止任务',
        agentRole: 'coordinator',
        taskType: 'general',
        execution: genericDocumentExecution()
      })
      runtime.store.transitionTask({
        taskId: task.id,
        toStatus: 'needs_you',
        actor: 'user',
        reason: STOP_REASON
      })
      const run = runtime.store.createAgentRun({
        taskId: task.id,
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        triggeredBy: 'test',
        status: 'failed'
      })
      setAgentRunStopBlock(runtime.store, run.id, STOP_REASON)

      const transitionRes = await runtime.handleRequest({
        id: 'rel10-ipc-1',
        method: IPC_CHANNELS.TASKS_TRANSITION,
        params: { taskId: task.id, toStatus: 'todo' }
      })
      expect(transitionRes.ok).toBe(false)
      expect(transitionRes.error ?? '').toContain('STOP_BLOCK_TASK_GATE')

      const updateRes = await runtime.handleRequest({
        id: 'rel10-ipc-2',
        method: IPC_CHANNELS.TASKS_UPDATE,
        params: { taskId: task.id, blockedReason: null }
      })
      expect(updateRes.ok).toBe(false)
      expect(updateRes.error ?? '').toContain('STOP_BLOCK_TASK_GATE')

      const statusRes = await runtime.handleRequest({
        id: 'rel10-ipc-3',
        method: IPC_CHANNELS.TASKS_UPDATE_STATUS,
        params: { taskId: task.id, status: 'todo' }
      })
      expect(statusRes.ok).toBe(false)
      expect(statusRes.error ?? '').toContain('STOP_BLOCK_TASK_GATE')
      expect(runtime.store.getTask(task.id)?.status).toBe('needs_you')
    } finally {
      runtime.store.close()
    }
  })
})

describe('REL-10 无阻断租约任务仍被拦住，人工对账后恢复', () => {
  type Variant = 'unlinked' | 'non_generic_agent' | 'work_order_not_active' | 'no_account'
  const variants: Variant[] = ['unlinked', 'non_generic_agent', 'work_order_not_active', 'no_account']

  for (const variant of variants) {
    it(`${variant}：无阻断租约却改状态/清原因仍被拦住，人工对账后恢复`, async () => {
      const fx = createStopGateFixture()
      const title = '变体任务-' + variant
      let taskId = ''
      let runId = ''
      if (variant === 'unlinked') {
        const task = fx.createTask(title)
        taskId = task.id
        const run = fx.store.createAgentRun({
          taskId,
          projectId: fx.projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          triggeredBy: 'test',
          status: 'failed'
        })
        runId = run.id
        const skipped = beginExecutorWorkerCollaboration(fx.store, {
          task: fx.store.getTask(taskId)!,
          run,
          workspaceDir: joinPath(fx.dir, 'ws-unlinked'),
          nowMs: Date.parse('2026-12-18T01:00:00.000Z')
        })
        expect(skipped).toMatchObject({ kind: 'skipped', reason: 'task_not_linked_to_work_order' })
        setAgentRunStopBlock(fx.store, runId, STOP_REASON)
        fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'user', reason: STOP_REASON })
      } else if (variant === 'non_generic_agent') {
        const task = fx.createTask(title, { execution: humanExecution([]) })
        taskId = task.id
        const run = fx.store.createAgentRun({
          taskId,
          projectId: fx.projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          triggeredBy: 'test',
          status: 'failed'
        })
        runId = run.id
        const skipped = beginExecutorWorkerCollaboration(fx.store, {
          task: fx.store.getTask(taskId)!,
          run,
          workspaceDir: joinPath(fx.dir, 'ws-non-generic'),
          nowMs: Date.parse('2026-12-18T01:00:00.000Z')
        })
        expect(skipped).toMatchObject({ kind: 'skipped', reason: 'not_generic_agent' })
        setAgentRunStopBlock(fx.store, runId, STOP_REASON)
        fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'user', reason: STOP_REASON })
      } else if (variant === 'work_order_not_active') {
        const pausedOrderId = confirmOrderForTest(fx.store, fx.projectId, '暂停工单')
        const task = fx.createLinkedTask(title, {}, pausedOrderId)
        taskId = task.id
        const order = getWorkOrder(fx.store, pausedOrderId)!
        transitionWorkOrder(fx.store, {
          orderId: pausedOrderId,
          expectedRevision: order.revision,
          action: 'pause',
          actor: 'ceo',
          reason: '暂停该工单，制造 work_order_not_active'
        })
        const run = fx.store.createAgentRun({
          taskId,
          projectId: fx.projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          triggeredBy: 'test',
          status: 'failed'
        })
        runId = run.id
        const skipped = beginExecutorWorkerCollaboration(fx.store, {
          task: fx.store.getTask(taskId)!,
          run,
          workspaceDir: joinPath(fx.dir, 'ws-order-paused'),
          nowMs: Date.parse('2026-12-18T01:00:00.000Z')
        })
        expect(skipped).toMatchObject({ kind: 'skipped', reason: 'work_order_not_active' })
        setAgentRunStopBlock(fx.store, runId, STOP_REASON)
        fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'user', reason: STOP_REASON })
      } else {
        const task = fx.createLinkedTask(title, { accountTrackId: null })
        taskId = task.id
        const run = fx.store.createAgentRun({
          taskId,
          projectId: fx.projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          triggeredBy: 'test',
          status: 'failed'
        })
        runId = run.id
        const started = beginExecutorWorkerCollaboration(fx.store, {
          task: fx.store.getTask(taskId)!,
          run,
          workspaceDir: joinPath(fx.dir, 'ws-no-account'),
          nowMs: Date.parse('2026-12-18T01:00:00.000Z')
        })
        expect(started.kind).toBe('started')
        if (started.kind === 'started') {
          expect(started.collaboration.lease).toBeNull()
        }
        setAgentRunStopBlock(fx.store, runId, STOP_REASON)
        fx.store.transitionTask({ taskId, toStatus: 'needs_you', actor: 'user', reason: STOP_REASON })
      }

      // 确认该任务确实没有任何阻断 held 租约
      expect(listStopBlockedWorkerLeases(fx.store, { taskId })).toHaveLength(0)

      // 三条写入路径 + runTaskExecutor 派工仍被拦住
      expect(() => fx.store.updateTask({ taskId, blockedReason: null })).toThrow(
        /STOP_BLOCK_TASK_GATE/
      )
      expect(() => fx.store.updateTaskStatus(taskId, 'todo')).toThrow(/STOP_BLOCK_TASK_GATE/)
      expect(() => fx.store.transitionTask({ taskId, toStatus: 'todo' })).toThrow(
        /STOP_BLOCK_TASK_GATE/
      )

      // 模拟直接改写 task 状态/清除文案（不依赖 Task 字段的持久化阻断仍生效）
      fx.store.db
        .prepare('UPDATE tasks SET status = ?, blocked_reason = NULL, updated_at = ? WHERE id = ?')
        .run('todo', new Date().toISOString(), taskId)
      let modelCalls = 0
      const runner = (async () => {
        modelCalls += 1
        throw new Error('blocked task must not call model')
      }) as never
      const gateError = await captureError(() =>
        runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId,
          cliRunnerOverride: runner
        })
      )
      expect(gateError.message).toMatch(/STOP_BLOCK_TASK_GATE.*已阻断重新派工/s)
      expect(modelCalls).toBe(0)

      // 人工核对后对账恢复
      const reconciled = reconcileStopBlockedTask(fx.store, {
        taskId,
        actor: 'ceo',
        reason: '人工核实该 Run 已停止，解除阻断',
        nowMs: Date.parse('2026-12-18T02:00:00.000Z')
      })
      expect(reconciled.blockedReason).toBeNull()
      expect(getTaskUnresolvedStopBlockReason(fx.store, fx.store.getTask(taskId)!)).toBeNull()
      expect(listStopBlockedWorkerLeases(fx.store, { taskId })).toHaveLength(0)
      expect(listWorkerScopes(fx.store, { taskId, status: 'active' })).toHaveLength(0)
      expect(() =>
        reconcileStopBlockedTask(fx.store, {
          taskId,
          actor: 'ceo',
          reason: '重复对账应被拒绝'
        })
      ).toThrow(/拒绝对账/)

      if (variant === 'unlinked' || variant === 'no_account') {
        const redispatch = await runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId,
          cliRunnerOverride: stopTextRunner('对账后恢复派工')
        })
        expect(redispatch.run.status, redispatch.run.errorMessage ?? undefined).toBe('succeeded')
      }
    })
  }

  it('未核实的人工对账被拒绝：正常 scope / 已关闭 scope / 无阻断任务', async () => {
    const fx = createStopGateFixture()
    const task = fx.createLinkedTask('对账校验任务')
    const scope = createWorkerScope(fx.store, {
      orderId: fx.orderId,
      taskId: task.id,
      workerId: 'worker-reconcile',
      workspaceDir: joinPath(fx.dir, 'ws-reconcile'),
      now: '2026-12-18T01:00:00.000Z'
    })
    const claimed = claimWorkerResourceLease(fx.store, {
      scopeId: scope.id,
      resourceKind: 'browser_page',
      resourceKey: 'browser-tab:reconcile',
      now: '2026-12-18T01:00:00.000Z'
    })
    expect(claimed.acquired).toBe(true)
    // 正常 active scope 但无停止阻断：拒绝对账，且不释放租约
    const invalidReconcile = await captureError(() =>
      reconcileStopBlockedExecutorCollaboration(fx.store, {
        scopeId: scope.id,
        actor: 'ceo',
        reason: '未核实就想释放'
      })
    )
    expect(invalidReconcile).toMatchObject({ code: E.INVALID_INPUT })
    expect(listWorkerScopes(fx.store, { taskId: task.id, status: 'active' })).toHaveLength(1)

    // 无阻断任务不能对账
    expect(() =>
      reconcileStopBlockedTask(fx.store, {
        taskId: task.id,
        actor: 'ceo',
        reason: '未核实就想解除'
      })
    ).toThrow(/拒绝对账/)

    // 正常关闭后再对账必须被拒绝（只允许 active）
    blockWorkerScopeLeaseRelease(fx.store, {
      scopeId: scope.id,
      reason: STOP_REASON,
      now: '2026-12-18T01:00:05.000Z'
    })
    const reconciled = reconcileStopBlockedExecutorCollaboration(fx.store, {
      scopeId: scope.id,
      actor: 'ceo',
      reason: '核实后首次对账'
    })
    expect(reconciled.status).toBe('cancelled')
    const closedReconcile = await captureError(() =>
      reconcileStopBlockedExecutorCollaboration(fx.store, {
        scopeId: scope.id,
        actor: 'ceo',
        reason: '已关闭 scope 再次对账'
      })
    )
    expect(closedReconcile).toMatchObject({ code: E.INVALID_INPUT })
  })
})
