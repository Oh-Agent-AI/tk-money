/**
 * 审查 FIX-04 面板文案与轮询判定回归（消费宿主 WorkflowTaskStatusView 字段）：
 * 分母取 declaredCount（冻结清单），覆盖不完整时汇总行绝不出现「全部完成」，明确已完成 X/Y、
 * 缺失数量与 ID，缺失条目行如实标注；候选区标题随 candidateStage 变化。
 */
import { describe, expect, it } from 'vitest'
import type { WorkflowTaskStatusView } from '@shared/workflow-view-contracts'
import {
  WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS,
  WORKFLOW_STATUS_POLL_MS,
  shouldPollWorkflowStatus,
  workflowRunPanelViewOf,
  workflowStatusPollIntervalMs
} from './workflow-run-view'

function baseView(overrides: Partial<WorkflowTaskStatusView>): WorkflowTaskStatusView {
  return {
    taskId: 'task-1',
    projectId: 'proj-1',
    runId: 'run-1',
    requestId: 'req-1',
    kitId: 'research-report',
    kitVersion: '1.0.0',
    revision: 1,
    batchStatus: 'succeeded',
    cancelled: false,
    source: 'stored',
    items: [
      { itemId: 'item-a', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null },
      {
        itemId: 'item-b',
        state: 'missing',
        unresolvedCalls: null,
        drives: null,
        pendingDecision: null,
        error: '冻结清单内条目缺少落库记录'
      }
    ],
    declaredCount: 2,
    storedCount: 1,
    coverageOk: false,
    missingItemIds: ['item-b'],
    extraItemIds: [],
    taskStatus: 'review',
    candidateStage: 'pending_review',
    completedCount: 1,
    failedCount: 0,
    blockedCount: 0,
    candidates: [],
    availableActions: [],
    ...overrides
  }
}

describe('审查 FIX-04：workflowRunPanelViewOf 批次分母与候选标题', () => {
  it('冻结两条只剩一条落库完成行（batchStatus 误算为 succeeded）时：汇总显示已完成 1/2 与缺少项 ID，不说全部完成', () => {
    const view = baseView({})
    const panel = workflowRunPanelViewOf(view)
    expect(panel.summaryLine).not.toContain('全部完成')
    expect(panel.summaryLine).toContain('已完成 1/2')
    expect(panel.summaryLine).toContain('缺少 1 项：item-b')
    expect(panel.itemLines[1]).toContain('item-b：记录缺失')
    expect(panel.receiptLines[1]).toContain('条目记录缺失')
    // 覆盖未补齐前保留异常展示与手动刷新，并只按低频间隔复查
    expect(shouldPollWorkflowStatus(view)).toBe(true)
    expect(workflowStatusPollIntervalMs(view)).toBe(WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS)
  })

  it('同数量替换 ID 时把清单外/重复 ID 一并列出，不计入完成，也不报全部完成', () => {
    const view = baseView({
      storedCount: 2,
      missingItemIds: ['item-b'],
      extraItemIds: ['item-x'],
      items: [
        { itemId: 'item-a', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null },
        {
          itemId: 'item-b',
          state: 'missing',
          unresolvedCalls: null,
          drives: null,
          pendingDecision: null,
          error: null
        }
      ]
    })
    const panel = workflowRunPanelViewOf(view)
    expect(panel.summaryLine).not.toContain('全部完成')
    expect(panel.summaryLine).toContain('缺少 1 项：item-b')
    expect(panel.summaryLine).toContain('清单外/重复 1 项：item-x')
    expect(panel.itemLines.some((line) => line.includes('item-x：清单外/重复条目'))).toBe(true)
  })

  it('覆盖完整时维持原有汇总格式；候选区标题随待验收/已退回/已签收变化', () => {
    const full = baseView({
      batchStatus: 'succeeded',
      coverageOk: true,
      missingItemIds: [],
      storedCount: 2,
      completedCount: 2,
      items: [
        { itemId: 'item-a', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null },
        { itemId: 'item-b', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null }
      ]
    })
    expect(workflowRunPanelViewOf(full).summaryLine).toContain('清单 2 条')
    expect(workflowRunPanelViewOf(full).summaryLine).toContain('全部完成')
    expect(shouldPollWorkflowStatus(full)).toBe(false)
    expect(workflowRunPanelViewOf(full).candidateHeading).toBe('产物候选（待验收）')

    expect(
      workflowRunPanelViewOf({ ...full, candidateStage: 'returned', taskStatus: 'todo' }).candidateHeading
    ).toContain('已退回')
    expect(
      workflowRunPanelViewOf({ ...full, candidateStage: 'accepted', taskStatus: 'done' }).candidateHeading
    ).toContain('已签收')
  })
})


describe('AT-R04：冻结清单永久缺行时的异常轮询策略', () => {
  it('运行中维持正常轮询；终态覆盖异常降为低频；覆盖完整的终态停止轮询', () => {
    const missingTerminal = baseView({ batchStatus: 'succeeded', coverageOk: false })
    expect(workflowStatusPollIntervalMs({ ...missingTerminal, batchStatus: 'running' })).toBe(WORKFLOW_STATUS_POLL_MS)
    expect(workflowStatusPollIntervalMs(missingTerminal)).toBe(WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS)
    expect(WORKFLOW_STATUS_COVERAGE_ERROR_POLL_MS).toBeGreaterThan(WORKFLOW_STATUS_POLL_MS)
    expect(workflowRunPanelViewOf(missingTerminal).summaryLine).toContain('覆盖不完整，不可整批签收')

    const completeTerminal = baseView({
      batchStatus: 'succeeded',
      coverageOk: true,
      missingItemIds: [],
      storedCount: 2,
      completedCount: 2,
      items: [
        { itemId: 'item-a', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null },
        { itemId: 'item-b', state: 'completed', unresolvedCalls: null, drives: null, pendingDecision: null, error: null }
      ]
    })
    expect(workflowStatusPollIntervalMs(completeTerminal)).toBeNull()
    expect(shouldPollWorkflowStatus(completeTerminal)).toBe(false)
    expect(workflowStatusPollIntervalMs(null)).toBeNull()
    expect(workflowStatusPollIntervalMs(undefined)).toBeNull()
  })
})
