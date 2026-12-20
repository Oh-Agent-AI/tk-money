/**
 * 05D D4 · 任务详情工作流面板视图模型的渲染用例（规格 §6「界面最小交付」）。
 *
 * 断言可见文字与按钮集合随状态投影变化：修订 / 分母 / 成功 / 阻塞的汇总行、「库里的
 * 投影」如实写未知（null 不是没有）、候选与版本行、按钮集合等于宿主给的
 * availableActions（终态不给取消；库里-only 不给重试与决定）。宿主拒绝的提示由面板
 * 直接贴宿主原因（在组件里，不在视图模型里），这里核对视图模型不修饰状态。
 */
import { describe, expect, it } from 'vitest'
import type { WorkflowTaskStatusView } from '@shared/workflow-view-contracts'
import { workflowBatchStatusLabel, workflowRunPanelViewOf } from './workflow-run-view'

function pausedView(): WorkflowTaskStatusView {
  return {
    taskId: 'task-1',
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
          candidateDigest: 'digest-abcd1234efgh'
        },
        error: null
      }
    ],
    completedCount: 0,
    failedCount: 0,
    blockedCount: 1,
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
      { kind: 'decision', runId: 'run-1', itemId: 'only', action: 'approve', digest: 'digest-abcd1234efgh', label: 'only：approve' },
      { kind: 'decision', runId: 'run-1', itemId: 'only', action: 'reject', digest: 'digest-abcd1234efgh', label: 'only：reject' }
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
    // 条目行与候选行按冻结清单与运行交付表渲染
    expect(panel.itemLines[0]).toContain('only：停在审批')
    expect(panel.itemLines[0]).toContain('步骤 gate')
    expect(panel.candidateLines[0]).toContain('asset-9（v2）')
    // 摘要只显示前 12 位
    expect(panel.candidateLines[0]).toContain('摘要 digest-abcd1')
  })

  it('按钮集合等于宿主状态投影里的可执行动作：停在审批时是取消加决定，没有重试', () => {
    const panel = workflowRunPanelViewOf(pausedView())
    expect(panel.buttons.map((button) => button.action.kind)).toEqual(['cancel', 'decision', 'decision'])
    const approve = panel.buttons.find((button) => button.label === 'only：approve')!
    if (approve.action.kind !== 'decision') throw new Error('决定按钮的动作类型不对')
    // 决定按钮带上状态投影给出的候选摘要：宿主按它比对，界面不自行拼摘要
    expect(approve.action.digest).toBe('digest-abcd1234efgh')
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
