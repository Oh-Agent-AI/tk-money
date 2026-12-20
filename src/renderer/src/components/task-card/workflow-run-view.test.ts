/**
 * 05D D4 · 任务详情工作流面板视图模型的渲染用例（规格 §6「界面最小交付」）。
 *
 * 断言可见文字与按钮集合随状态投影变化：修订 / 分母 / 成功 / 阻塞的汇总行、「库里的
 * 投影」如实写未知（null 不是没有）、候选与版本行、按钮集合等于宿主给的
 * availableActions（终态不给取消；库里-only 不给重试与决定）。宿主拒绝的提示由面板
 * 直接贴宿主原因（在组件里，不在视图模型里），这里核对视图模型不修饰状态。
 * 05D D4 复审修正：决定按钮指向确认卡、动作入参带修订（D4-01 / D4-02）；轮询判定（D4-03）。
 */
import { describe, expect, it } from 'vitest'
import type { WorkflowTaskStatusView } from '@shared/workflow-view-contracts'
import {
  decisionConfirmationLabel,
  shouldPollWorkflowStatus,
  workflowActionInputOf,
  workflowBatchStatusLabel,
  workflowRunPanelViewOf
} from './workflow-run-view'

function pausedView(): WorkflowTaskStatusView {
  return {
    taskId: 'task-1',
    projectId: 'proj-1',
    runId: 'run-1',
    requestId: 'req-1',
    kitId: 'research-report',
    kitVersion: '1.0.0',
    revision: 1,
    batchStatus: 'paused',
    cancelled: false,
    source: 'memory',
    items: [
      {
        itemId: 'only',
        state: 'waiting_review',
        unresolvedCalls: 0,
        drives: 1,
        pendingDecision: {
          stepId: 'gate',
          actions: ['approve', 'reject'],
          candidateDigest: 'digest-abcd1234efgh',
          approvalId: 'appr-1',
          approvalStatus: 'pending'
        },
        error: null
      }
    ],
    completedCount: 0,
    failedCount: 0,
    blockedCount: 1,
    declaredCount: 1,
    storedCount: 1,
    coverageOk: true,
    missingItemIds: [],
    extraItemIds: [],
    taskStatus: 'review',
    candidateStage: 'pending_review',
    candidates: [
      {
        itemId: 'only',
        outputKey: 'answer',
        assetId: 'asset-9',
        assetVersion: 2,
        sha256: 'digest-abcd1234efgh5678'
      }
    ],
    availableActions: [
      { kind: 'cancel', runId: 'run-1', label: '取消运行' },
      { kind: 'decision', runId: 'run-1', itemId: 'only', action: 'approve', approvalId: 'appr-1', label: 'only：approve' },
      { kind: 'decision', runId: 'run-1', itemId: 'only', action: 'reject', approvalId: 'appr-1', label: 'only：reject' }
    ]
  }
}

describe('任务详情工作流面板的视图模型', () => {
  it('汇总行带修订、分母（冻结清单条目数）、成功与阻塞计数和批次状态', () => {
    const panel = workflowRunPanelViewOf(pausedView())
    expect(panel.summaryLine).toContain('修订 1')
    expect(panel.summaryLine).toContain('清单 1 条')
    expect(panel.summaryLine).toContain('成功 0 / 失败 0 / 阻塞 1')
    expect(panel.summaryLine).toContain(workflowBatchStatusLabel('paused'))
    // 条目行与候选行按冻结清单与运行交付表渲染；停在审批的条目如实带确认卡的状态
    expect(panel.itemLines[0]).toContain('only：停在审批')
    expect(panel.itemLines[0]).toContain('步骤 gate')
    expect(panel.itemLines[0]).toContain('确认卡 appr-1：等你裁决')
    expect(panel.candidateLines[0]).toContain('asset-9（v2）')
    // 摘要只显示前 12 位
    expect(panel.candidateLines[0]).toContain('摘要 digest-abcd1')
  })

  it('按钮集合等于宿主状态投影里的可执行动作：停在审批时是取消加决定，没有重试', () => {
    const panel = workflowRunPanelViewOf(pausedView())
    expect(panel.buttons.map((button) => button.action.kind)).toEqual(['cancel', 'decision', 'decision'])
    const approve = panel.buttons.find((button) => button.label === 'only：approve')!
    if (approve.action.kind !== 'decision') throw new Error('决定按钮的动作类型不对')
    // 05D D4 复审修正 D4-01：决定按钮指向确认卡（人在卡上裁决），不带候选摘要
    expect(approve.action.approvalId).toBe('appr-1')
    expect('digest' in approve.action).toBe(false)
  })

  it('动作入参带上状态视图里的修订与确认卡，不带动作与候选摘要（复审修正 D4-01 / D4-02）', () => {
    const approve = pausedView().availableActions[1]!
    expect(workflowActionInputOf('task-1', 3, approve)).toEqual({
      kind: 'decision',
      taskId: 'task-1',
      runId: 'run-1',
      itemId: 'only',
      approvalId: 'appr-1',
      revision: 3
    })
    expect(workflowActionInputOf('task-1', 3, { kind: 'cancel', runId: 'run-1', label: '取消运行' })).toEqual({
      kind: 'cancel',
      taskId: 'task-1',
      runId: 'run-1',
      revision: 3
    })
    expect(
      workflowActionInputOf('task-1', 3, { kind: 'retry', runId: 'run-1', itemId: 'only', label: '重试' })
    ).toEqual({ kind: 'retry', taskId: 'task-1', runId: 'run-1', itemId: 'only', revision: 3 })
  })

  it('确认卡的状态如实写：没有卡、等人裁决、已批准、已驳回、已失效', () => {
    const decision = pausedView().items[0]!.pendingDecision!
    expect(decisionConfirmationLabel(null)).toBe('')
    expect(decisionConfirmationLabel({ ...decision, approvalId: null, approvalStatus: null })).toBe('确认卡还没有生成')
    expect(decisionConfirmationLabel(decision)).toBe('确认卡 appr-1：等你裁决')
    expect(decisionConfirmationLabel({ ...decision, approvalStatus: 'approved' })).toBe('确认卡 appr-1：你已批准')
    expect(decisionConfirmationLabel({ ...decision, approvalStatus: 'rejected' })).toBe('确认卡 appr-1：你已驳回')
    expect(decisionConfirmationLabel({ ...decision, approvalStatus: 'invalidated' })).toContain('已失效')
  })

  it('轮询判定（复审修正 D4-03）：没有视图不轮询；批次没到终态才轮询，终态停', () => {
    expect(shouldPollWorkflowStatus(null)).toBe(false)
    expect(shouldPollWorkflowStatus(undefined)).toBe(false)
    for (const batchStatus of ['running', 'paused', 'cancelling', 'needs_review'] as const) {
      expect(shouldPollWorkflowStatus({ ...pausedView(), batchStatus }), batchStatus).toBe(true)
    }
    for (const batchStatus of ['succeeded', 'partial', 'failed', 'cancelled'] as const) {
      expect(shouldPollWorkflowStatus({ ...pausedView(), batchStatus }), batchStatus).toBe(false)
    }
  })

  it('库里的投影：未决调用与推进次数如实写「未知」，不渲染成「没有」', () => {
    const view = pausedView()
    const stored: WorkflowTaskStatusView = {
      ...view,
      source: 'stored',
      batchStatus: 'running',
      items: [{ ...view.items[0]!, unresolvedCalls: null, drives: null, pendingDecision: null }],
      availableActions: [{ kind: 'cancel', runId: 'run-1', label: '取消运行' }]
    }
    const panel = workflowRunPanelViewOf(stored)
    expect(panel.sourceNote).toContain('库里的投影')
    expect(panel.sourceNote).toContain('未知')
    expect(panel.receiptLines[0]).toContain('未知（库里的投影）')
    expect(panel.receiptLines[0]).toContain('推进 未知')
    // 不把未知渲染成「没有」
    expect(panel.receiptLines[0]).not.toContain('没有未决')
    // 库里-only 的运行没有重试与决定按钮
    expect(panel.buttons.map((button) => button.action.kind)).toEqual(['cancel'])
  })

  it('终态批次：取消按钮消失；失败条目在本进程推进且无未决调用时才有重试入口', () => {
    const view = pausedView()
    const succeeded: WorkflowTaskStatusView = {
      ...view,
      batchStatus: 'succeeded',
      items: [{ ...view.items[0]!, state: 'completed', pendingDecision: null }],
      completedCount: 1,
      blockedCount: 0,
      availableActions: []
    }
    const panel = workflowRunPanelViewOf(succeeded)
    expect(panel.buttons).toEqual([])
    expect(panel.summaryLine).toContain(workflowBatchStatusLabel('succeeded'))

    const failed: WorkflowTaskStatusView = {
      ...view,
      batchStatus: 'partial',
      items: [
        { ...view.items[0]!, state: 'failed', pendingDecision: null, error: '委派被拒：没有授权' },
        {
          itemId: 'second',
          state: 'completed',
          unresolvedCalls: 2,
          drives: 2,
          pendingDecision: null,
          error: null
        }
      ],
      completedCount: 1,
      failedCount: 1,
      blockedCount: 0,
      declaredCount: 2,
      storedCount: 2,
      availableActions: [
        { kind: 'retry', runId: 'run-1', itemId: 'only', label: '重试条目 only' }
      ]
    }
    const failedPanel = workflowRunPanelViewOf(failed)
    expect(failedPanel.buttons.map((button) => button.action.kind)).toEqual(['retry'])
    expect(failedPanel.itemLines[0]).toContain('失败')
    expect(failedPanel.itemLines[0]).toContain('委派被拒：没有授权')
    // 有未决调用的条目不能重试（视图只渲染宿主给的动作，这里宿主没给）
    expect(failedPanel.buttons.some((button) => button.action.kind === 'retry' && button.action.itemId === 'second')).toBe(false)
  })
})
