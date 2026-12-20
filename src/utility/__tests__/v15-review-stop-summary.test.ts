/**
 * 审查 FIX-05 宿主侧回归：批量未解决停止风险摘要与任务/运行/租约门禁及人工对账一致。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS, type AdeRendererApi } from '../../shared/ipc'
import { AdeStore } from '../db/store'
import { setAgentRunStopBlock } from '../db/agent-runs'
import {
  getTaskUnresolvedStopBlockReason,
  getTasksStopSummary,
  taskHasUnresolvedStopBlock
} from '../db/stop-block-guard'
import { reconcileStopBlockedTask } from '../db/worker-collaboration-wiring'
import { createUtilityRuntime } from '../index'

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

describe('审查 FIX-05：批量停止摘要与宿主停止门禁一致', () => {
  it('只记在旧 Run 上的 stopBlockedReason 也能识别（不只看最新 run）；人工对账后摘要恢复无风险', () => {
    const store = newStore()
    const project = store.createProject({ name: '停止摘要', category: '软件推广' })
    const task = store.createTask({ projectId: project.id, title: '带停止风险任务', taskType: 'general', agentRole: 'research' })

    const older = store.createAgentRun({ taskId: task.id, status: 'failed' })
    setAgentRunStopBlock(store, older.id, '停止未确认（外部调用在途）')
    // 更新一条更晚的运行，且自身不带 stopBlockedReason —— 宿主门禁仍被旧 run 阻断
    const newer = store.createAgentRun({
      taskId: task.id,
      status: 'failed',
      startedAt: new Date(Date.now() + 10_000).toISOString()
    })
    expect(newer.id).not.toBe(older.id)

    expect(taskHasUnresolvedStopBlock(store, task)).toBe(true)
    expect(getTaskUnresolvedStopBlockReason(store, task)).toBeTruthy()

    const summaries = getTasksStopSummary(store, [task.id])
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({
      taskId: task.id,
      projectId: project.id,
      stopUnverified: true
    })
    expect(summaries[0]!.reason).toBeTruthy()

    reconcileStopBlockedTask(store, {
      taskId: task.id,
      actor: 'user',
      reason: '人工核实外部进程已经退出'
    })
    const after = getTasksStopSummary(store, [task.id])
    expect(after[0]).toMatchObject({ taskId: task.id, stopUnverified: false, reason: null })
  })

  it('普通业务 blockedReason（非停止前缀）不误判为停止未核实；批量去重、过滤不存在 ID，IPC 一次返回整批', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-stop-summary-ipc-'))
    try {
      const runtime = createUtilityRuntime({
        dataDir: join(dir, 'data'),
        dbPath: join(dir, 'ade.sqlite'),
        skillsDir: join(dir, 'no-skills')
      })
      const store = runtime.store
      const project = store.createProject({ name: '批量', category: '软件推广' })
      const stopTask = store.createTask({ projectId: project.id, title: '停止风险', taskType: 'general', agentRole: 'research' })
      const budgetTask = store.createTask({ projectId: project.id, title: '预算阻塞', taskType: 'general', agentRole: 'research' })
      const cleanTask = store.createTask({ projectId: project.id, title: '干净任务', taskType: 'general', agentRole: 'research' })

      const r = store.createAgentRun({ taskId: stopTask.id, status: 'failed' })
      setAgentRunStopBlock(store, r.id, '停止未确认（等待终止回执）')
      store.transitionTask({ taskId: budgetTask.id, toStatus: 'needs_you', reason: '预算待 CEO 授权' })

      const batch = getTasksStopSummary(store, [
        stopTask.id,
        budgetTask.id,
        cleanTask.id,
        stopTask.id,
        'task-does-not-exist'
      ])
      expect(batch.map((item) => item.taskId)).toEqual([stopTask.id, budgetTask.id, cleanTask.id])
      expect(batch.find((s) => s.taskId === stopTask.id)!.stopUnverified).toBe(true)
      expect(batch.find((s) => s.taskId === budgetTask.id)).toMatchObject({
        stopUnverified: false,
        reason: null
      })
      expect(batch.find((s) => s.taskId === cleanTask.id)).toMatchObject({
        stopUnverified: false,
        reason: null
      })

      const res = (await runtime.handleRequest({
        id: 'rpc-stop-1',
        method: IPC_CHANNELS.TASKS_STOP_SUMMARIES,
        params: { taskIds: [stopTask.id, budgetTask.id] }
      })) as { ok: boolean; result?: unknown }
      expect(res.ok).toBe(true)
      const list = res.result as Awaited<ReturnType<AdeRendererApi['tasks']['stopSummaries']>>
      expect(list.map((item) => item.taskId)).toEqual([stopTask.id, budgetTask.id])

      // 通道名全局唯一，且 main 转发列表与 preload 均包含新增两个通道（类型契约编译期已由 typecheck 校验）
      const values = Object.values(IPC_CHANNELS)
      expect(new Set(values).size).toBe(values.length)
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    }
  })
})
