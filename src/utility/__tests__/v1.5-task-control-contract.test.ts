/**
 * V1.5 管家任务级运行控制 §3 A 类用例：契约与登记。
 *
 * - A1 zod：两个动作的合法 payload 被解析；缺必填、多未知字段整条拒绝。
 * - A2 提示词：kind 清单含两个动作（组队包同源用例已把「提示词清单与
 *   MANAGER_ACTION_KINDS 完全相等」钉死），有两行 payload 说明与硬规则。
 * - A3 MANAGER_ACTION_TIER 里两个动作都是 pre_authorized；MANAGER_ACTION_KINDS 含两者。
 * - A4 预检口径：targetRef / expectedVersion 与 dispatch_task 一致
 *   （错的项目 → 拒绝；错的版本 → conflict）。
 */
import { describe, expect, it } from 'vitest'
import { parseManagerAction } from '../bot/manager-actions'
import { MANAGER_ACTION_KINDS, createManagerActionTool } from '../bot/manager-executor'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { MANAGER_ACTION_TIER } from '../../shared/manager-contracts'
import { AdeStore } from '../db/store'
import { genericDocumentExecution } from '../../shared/execution'

describe('A 契约与登记（V1.5 任务控制 §3.A）', () => {
  it('A1 zod：合法 payload 解析；缺必填与多未知字段整条拒绝', () => {
    const validReassign = parseManagerAction({
      kind: 'reassign_task',
      payload: { taskId: 'task-1', toMemberId: 'tmm-2', reason: '原成员负载过高', handoffNote: '注意账号 warmup' }
    })
    expect(validReassign.ok).toBe(true)

    const validCancel = parseManagerAction({
      kind: 'cancel_task',
      payload: { taskId: 'task-1', reason: '方向调整，任务不再需要' }
    })
    expect(validCancel.ok).toBe(true)

    // 缺必填：toMemberId / reason / taskId 各自缺一即整条拒绝
    expect(
      parseManagerAction({ kind: 'reassign_task', payload: { taskId: 'task-1', reason: 'r' } }).ok
    ).toBe(false)
    expect(
      parseManagerAction({ kind: 'reassign_task', payload: { taskId: 'task-1', toMemberId: 'tmm-2' } }).ok
    ).toBe(false)
    expect(parseManagerAction({ kind: 'cancel_task', payload: { taskId: 'task-1' } }).ok).toBe(false)
    expect(parseManagerAction({ kind: 'cancel_task', payload: { reason: 'r' } }).ok).toBe(false)

    // 多未知字段：.strict() 整条拒绝
    expect(
      parseManagerAction({
        kind: 'reassign_task',
        payload: { taskId: 'task-1', toMemberId: 'tmm-2', reason: 'r', fromMemberId: 'tmm-1' }
      }).ok
    ).toBe(false)
    expect(
      parseManagerAction({
        kind: 'cancel_task',
        payload: { taskId: 'task-1', reason: 'r', force: true }
      }).ok
    ).toBe(false)
  })

  it('A2 提示词：kind 清单含两个动作，有两行 payload 说明与硬规则', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '任务控制提示词项目', category: 'SaaS' }).id
      const prompt = buildManagerPrompt({ store, projectId, text: '把任务改派并取消另一个任务' }).prompt
      const kindLine = prompt.split('\n').find((candidate) => candidate.startsWith('- kind 只能是：'))
      expect(kindLine).toBeDefined()
      expect(kindLine).toContain('reassign_task')
      expect(kindLine).toContain('cancel_task')
      // 两行 payload 说明（§2.5 的字段清单，取值以执行器预检为准）
      expect(prompt).toContain(
        '- reassign_task: { taskId, toMemberId, reason, handoffNote? } 把任务改派给另一个 active 的 Agent 成员。待办任务直接换归属；进行中的任务宿主会先登记改派、再停止原执行并等停止结果。targetRef 用 taskId，expectedVersion 用该任务 stateVersion。'
      )
      expect(prompt).toContain(
        '- cancel_task: { taskId, reason } 取消任务。进行中的任务宿主先停止原执行，停止确认后才取消；停止未确认时任务会进入「需要你处理」。取消必需质检或发布类任务时回执会标出，转述时原样告诉 CEO。targetRef 用 taskId，expectedVersion 用该任务 stateVersion。'
      )
      // 硬规则：停止未确认时不得宣称生效
      expect(prompt).toContain('改派与取消进行中的任务都要先停止原执行。')
      expect(prompt).toContain('不得宣称新成员已接手或任务已取消')
      expect(prompt).toContain('如实转述原因并引导 CEO 对账')
    } finally {
      store.close()
    }
  })

  it('A3 MANAGER_ACTION_TIER 两个动作都是 pre_authorized；MANAGER_ACTION_KINDS 含两者', () => {
    expect(MANAGER_ACTION_TIER.reassign_task).toBe('pre_authorized')
    expect(MANAGER_ACTION_TIER.cancel_task).toBe('pre_authorized')
    expect(MANAGER_ACTION_KINDS).toContain('reassign_task')
    expect(MANAGER_ACTION_KINDS).toContain('cancel_task')
  })

  it('A4 预检口径与 dispatch_task 一致：错的项目拒绝、错的版本 conflict', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '预检口径项目', category: 'SaaS' }).id
      const otherProjectId = store.createProject({ name: '别的项目', category: 'SaaS' }).id
      const foreignTask = store.createTask({
        projectId: otherProjectId,
        taskType: 'general',
        title: '别的项目的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const ownTask = store.createTask({
        projectId,
        taskType: 'general',
        title: '本项目任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const settingsPolicy = { autoReassignTasks: true, autoCancelTasks: true } as never
      const tool = createManagerActionTool({ store, projectId, policy: settingsPolicy })

      // 错的项目（目标是别的项目的任务）→ rejected，两个动作一致
      const foreignReassign = await tool.execute({
        actionId: 'act-a4-reassign-foreign',
        projectId,
        targetRef: foreignTask.id,
        expectedVersion: managerTaskStateVersion(foreignTask),
        reason: '跨项目改派应被拒',
        action: { kind: 'reassign_task', payload: { taskId: foreignTask.id, toMemberId: 'tmm-x', reason: 'r' } }
      })
      expect(foreignReassign.status).toBe('rejected')
      // 与 dispatch_task 同一归属判定：任务不在当前项目按「目标不存在」拒绝
      expect(foreignReassign.reason).toContain('动作目标不存在')
      const foreignCancel = await tool.execute({
        actionId: 'act-a4-cancel-foreign',
        projectId,
        targetRef: foreignTask.id,
        expectedVersion: managerTaskStateVersion(foreignTask),
        reason: '跨项目取消应被拒',
        action: { kind: 'cancel_task', payload: { taskId: foreignTask.id, reason: 'r' } }
      })
      expect(foreignCancel.status).toBe('rejected')

      // 错的版本 → conflict（与 dispatch_task 同一状态版本口径）
      const staleReassign = await tool.execute({
        actionId: 'act-a4-reassign-stale',
        projectId,
        targetRef: ownTask.id,
        expectedVersion: managerTaskStateVersion(ownTask) + 1,
        reason: '过期改派应 conflict',
        action: { kind: 'reassign_task', payload: { taskId: ownTask.id, toMemberId: 'tmm-x', reason: 'r' } }
      })
      expect(staleReassign.status).toBe('conflict')
      expect(staleReassign.reason).toContain('版本冲突')
      const staleCancel = await tool.execute({
        actionId: 'act-a4-cancel-stale',
        projectId,
        targetRef: ownTask.id,
        expectedVersion: managerTaskStateVersion(ownTask) + 1,
        reason: '过期取消应 conflict',
        action: { kind: 'cancel_task', payload: { taskId: ownTask.id, reason: 'r' } }
      })
      expect(staleCancel.status).toBe('conflict')

      // targetRef 与 payload.taskId 不一致同样按目标不存在拒绝（dispatch_task 同款）
      const mismatch = await tool.execute({
        actionId: 'act-a4-cancel-mismatch',
        projectId,
        targetRef: 'not-the-task',
        expectedVersion: managerTaskStateVersion(ownTask),
        reason: 'targetRef 与 taskId 不一致',
        action: { kind: 'cancel_task', payload: { taskId: ownTask.id, reason: 'r' } }
      })
      expect(mismatch.status).toBe('rejected')
    } finally {
      store.close()
    }
  })
})
