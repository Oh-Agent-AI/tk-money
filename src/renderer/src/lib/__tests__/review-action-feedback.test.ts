import { describe, expect, it } from 'vitest'
import type { ReviewTaskResult } from '@shared/contracts'
import { reviewActionFeedbackOf, shouldParseReviewActionFeedback } from '../needs-you-items'

function resultOf(rework: ReviewTaskResult['receipt']['rework'], message: string, decision: 'approve' | 'reject' = 'reject'): ReviewTaskResult {
  return {
    task: {} as ReviewTaskResult['task'],
    receipt: {
      decision,
      taskStatus: decision === 'approve' ? 'done' : 'todo',
      candidateArtifactId: null,
      candidateVersionNo: null,
      rework,
      message,
      runId: rework === 'started' ? 'run-1' : null,
      runStatus: rework === 'started' ? 'succeeded' : null,
      workflowRunId: null
    }
  }
}

describe('审查 FIX-01 / FIX-03：关注区验收操作反馈', () => {
  it('只有 approved / 真实 started 用绿色成功；queued 与 pending_manual 用警告色；启动失败如实显示错误但标记退回已生效', () => {
    expect(reviewActionFeedbackOf(resultOf('not_applicable', '验收通过', 'approve')).tone).toBe('success')
    expect(reviewActionFeedbackOf(resultOf('started', '已启动返工')).tone).toBe('success')

    const queued = reviewActionFeedbackOf(resultOf('queued', '已进入队列，尚未启动'))
    expect(queued).toMatchObject({ applied: true, tone: 'warning' })
    const manual = reviewActionFeedbackOf(resultOf('pending_manual', '已退回待修改'))
    expect(manual).toMatchObject({ applied: true, tone: 'warning' })

    const failedStart = reviewActionFeedbackOf(resultOf('start_failed', '退回已记录，启动失败'))
    expect(failedStart).toMatchObject({ applied: true, tone: 'error' })
  })

  it('宿主拒绝（返回 null + store error）时 applied=false，调用方据此保留用户草稿并提示原因', () => {
    const rejectedByHost = reviewActionFeedbackOf(null, '候选版本已变化：请刷新')
    expect(rejectedByHost.applied).toBe(false)
    expect(rejectedByHost.tone).toBe('error')
    expect(rejectedByHost.text).toContain('候选版本已变化')
  })
})


describe('关注区导航与验收响应分流', () => {
  it('打开处理返回 undefined 时不解析验收回执；null 拒绝与结构化决定仍进入反馈判定', () => {
    expect(shouldParseReviewActionFeedback(undefined)).toBe(false)
    expect(shouldParseReviewActionFeedback(null)).toBe(true)
    expect(shouldParseReviewActionFeedback(resultOf('not_applicable', '验收通过', 'approve'))).toBe(true)
  })
})
