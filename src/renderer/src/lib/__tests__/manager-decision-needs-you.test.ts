import { describe, expect, it } from 'vitest'
import type { Approval, WorkbenchSummary } from '@shared/contracts'
import { MANAGER_DECISION_APPROVAL_KIND } from '@shared/manager-decision-contracts'
import { buildNeedsYouItems, type NeedsYouStoreActions } from '../needs-you-items'

function managerDecisionApproval(): Approval {
  return {
    id: 'appr-decision-9',
    projectId: 'p1',
    accountTrackId: null,
    taskId: null,
    artifactId: null,
    copyHash: null,
    kind: MANAGER_DECISION_APPROVAL_KIND,
    title: '创意角色执行引擎要不要切换',
    detail: '新成员按能力档案选用 ZCode CLI，但任务执行按角色绑定走内置本地引擎。',
    screenshotPath: null,
    payloadJson: JSON.stringify({
      v: 1,
      decisionKind: 'request_decision',
      managerActionId: 'decision-1',
      reason: '绑定不可用',
      subject: '创意角色执行引擎要不要切换',
      detail: '新成员按能力档案选用 ZCode CLI，但任务执行按角色绑定走内置本地引擎。',
      options: [
        {
          key: 'switch',
          label: '切换创意角色到 ZCode CLI',
          detail: '把创意角色的执行引擎改到 ZCode CLI',
          recommended: true,
          proposal: { kind: 'role_binding', agentRole: 'creative', runtimeId: 'cli_zcode' }
        },
        { key: 'keep', label: '保持现状', detail: '不改角色绑定' }
      ]
    }),
    status: 'pending',
    decisionNote: null,
    invalidatedReason: null,
    createdAt: '2026-12-26T13:07:33.132Z',
    resolvedAt: null
  }
}

describe('待你处理：管家决策卡投影', () => {
  it('待审批列表按选项生成动作，并把选项 key 一起交给 resolveApproval', async () => {
    const calls: unknown[][] = []
    const actions: NeedsYouStoreActions = {
      resolveApproval: async (...args) => {
        calls.push(args)
      },
      selectTask: () => undefined,
      runTaskExecutor: async () => undefined,
      reviewTask: async () => undefined,
      setPrimaryView: () => undefined
    }
    const workbench: WorkbenchSummary = {
      projectId: 'p1',
      pendingApprovals: [managerDecisionApproval()],
      blockedTasks: [],
      failedTasks: [],
      reviewTasks: [],
      totalActionCount: 1
    }
    const items = buildNeedsYouItems({
      workbench,
      accounts: [],
      skus: [],
      executorCapabilities: [],
      runningTaskIds: {},
      actions
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'approval:appr-decision-9',
      title: '创意角色执行引擎要不要切换',
      summary: '新成员按能力档案选用 ZCode CLI，但任务执行按角色绑定走内置本地引擎。',
      badges: ['管家决策']
    })
    expect(items[0].actions.map((action) => action.label)).toEqual(['切换创意角色到 ZCode CLI', '保持现状'])
    expect(items[0].actions[0].recommended).toBe(true)
    expect(items[0].actions[1].recommended).toBe(false)

    await items[0].actions[0].act('同意切换')
    await items[0].actions[1].act('先保持')
    expect(calls).toEqual([
      ['appr-decision-9', 'resolved', '同意切换', 'switch'],
      ['appr-decision-9', 'resolved', '先保持', 'keep']
    ])
  })
})
