/**
 * REL-10：停止阻断的人工对账入口。任务卡的"确认已停止并解除阻断"经 IPC 调用的就是
 * reconcileStopBlockedTask；这里固定它的输入约束，以及 utility 与渲染层共用同一套阻断判定。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import {
  isUnresolvedStopBlockReason,
  UNRESOLVED_STOP_BLOCK_PREFIXES
} from '../../shared/stop-reconciliation'
import { reconcileStopBlockedTask } from '../db/worker-collaboration-wiring'
import { AdeStore } from '../db/store'
import * as stopResult from '../agent-session/stop-result'

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function createStore() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name: '停止对账入口', category: 'SaaS' }).id
  return { store, projectId }
}

function stopBlockedTask(store: AdeStore, projectId: string) {
  const task = store.createTask({
    projectId,
    title: '停止未确认的任务',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution([])
  })
  store.transitionTask({
    taskId: task.id,
    toStatus: 'needs_you',
    actor: 'test',
    reason: '停止未确认（timeout）',
    summary: '停止未确认（timeout）'
  })
  return store.getTask(task.id)!
}

describe('停止阻断的识别口径', () => {
  it('只把停止门禁写入的两类前缀当作停止阻断', () => {
    expect([...UNRESOLVED_STOP_BLOCK_PREFIXES]).toEqual(['停止未确认（', '在途操作未结算（'])
    expect(isUnresolvedStopBlockReason('停止未确认（timeout）')).toBe(true)
    expect(isUnresolvedStopBlockReason('在途操作未结算（stopped）')).toBe(true)
    expect(isUnresolvedStopBlockReason('缺少素材，无法继续')).toBe(false)
    expect(isUnresolvedStopBlockReason('执行被停止未确认（timeout）')).toBe(false)
    expect(isUnresolvedStopBlockReason(null)).toBe(false)
    expect(isUnresolvedStopBlockReason(undefined)).toBe(false)
  })

  it('utility 的 stop-result 与渲染层用的是同一个判定函数', () => {
    expect(stopResult.isUnresolvedStopBlockReason).toBe(isUnresolvedStopBlockReason)
  })
})

describe('reconcileStopBlockedTask（任务卡对账按钮调用的函数）', () => {
  it('人工确认后清除任务的停止阻断并留审计；任务不会被自动重新执行', () => {
    const { store, projectId } = createStore()
    const task = stopBlockedTask(store, projectId)
    expect(isUnresolvedStopBlockReason(task.blockedReason)).toBe(true)

    const reconciled = reconcileStopBlockedTask(store, {
      taskId: task.id,
      actor: 'user',
      reason: '已在运行记录里确认进程退出，没有在途操作'
    })

    expect(reconciled.blockedReason).toBeNull()
    expect(reconciled.status).toBe('needs_you')
    const audit = store.listAuditLogs(projectId, 20).find((log) => log.taskId === task.id)
    expect(audit).toMatchObject({ actor: 'user', decision: 'allowed' })
    expect(audit?.reason).toContain('已在运行记录里确认进程退出')
  })

  it('核实说明和操作人都必填', () => {
    const { store, projectId } = createStore()
    const task = stopBlockedTask(store, projectId)
    expect(() =>
      reconcileStopBlockedTask(store, { taskId: task.id, actor: 'user', reason: '   ' })
    ).toThrow(/reason/)
    expect(() =>
      reconcileStopBlockedTask(store, { taskId: task.id, actor: ' ', reason: '已确认' })
    ).toThrow(/actor/)
    // 拒绝对账时任务保持阻断
    expect(isUnresolvedStopBlockReason(store.getTask(task.id)!.blockedReason)).toBe(true)
  })

  it('没有停止阻断的任务不能被"对账"：入口不会变成清除任意阻塞原因的后门', () => {
    const { store, projectId } = createStore()
    const task = store.createTask({
      projectId,
      title: '普通任务',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution([])
    })
    store.transitionTask({
      taskId: task.id,
      toStatus: 'needs_you',
      actor: 'test',
      reason: '缺少素材',
      summary: '缺少素材'
    })
    expect(() =>
      reconcileStopBlockedTask(store, { taskId: task.id, actor: 'user', reason: '随手一点' })
    ).toThrow('STOP_RECONCILIATION_REQUIRED')
    expect(store.getTask(task.id)!.blockedReason).toBe('缺少素材')
  })
})
