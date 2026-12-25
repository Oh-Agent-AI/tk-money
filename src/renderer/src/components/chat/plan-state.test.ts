/** UX-01 / UX-02 计划卡片的显示状态映射：只看宿主回执，不看消息 actedAt。 */
import { describe, expect, it } from 'vitest'
import type { PlanConfirmAttempt, PlanPreviewState } from '@shared/contracts'
import { describePlanCard, formatPlanExpiry } from './plan-state'

function attempt(overrides: Partial<PlanConfirmAttempt> = {}): PlanConfirmAttempt {
  return {
    outcome: 'confirmed',
    createdTaskIds: ['task_1'],
    skipped: [],
    objectiveId: null,
    issues: [],
    warnings: [],
    deduplicated: false,
    at: '2026-12-16T02:00:00.000Z',
    dispatch: { status: 'scheduled', error: null, updatedAt: '2026-12-16T02:00:01.000Z' },
    ...overrides
  }
}

function state(overrides: Partial<PlanPreviewState> = {}): PlanPreviewState {
  return {
    previewToken: 'plan_state_test',
    projectId: 'project_1',
    status: 'pending',
    version: 1,
    createdAt: '2026-12-16T01:00:00.000Z',
    expiresAt: '2026-12-17T01:00:00.000Z',
    supersededBy: null,
    confirmation: null,
    lastFailure: null,
    ...overrides
  }
}

describe('describePlanCard：待确认/确认中/失败/终态', () => {
  it('有效预览：待确认，可确认、可重新生成，并显示到期时间', () => {
    const view = describePlanCard(state())
    expect(view.status).toBe('pending')
    expect(view.label).toBe('待确认')
    expect(view.canConfirm).toBe(true)
    expect(view.canRegenerate).toBe(true)
    expect(view.canOpenNew).toBe(false)
    expect(view.showExpiry).toBe(true)
    expect(view.dispatch).toBe('none')
  })

  it('提交中：确认中，重复入口禁用', () => {
    const view = describePlanCard(state(), true)
    expect(view.status).toBe('confirming')
    expect(view.label).toBe('确认中')
    expect(view.canConfirm).toBe(false)
    expect(view.canRegenerate).toBe(false)
  })

  it('确认失败（lastFailure）：确认失败，可重新确认与重新生成，不展示成已确认', () => {
    const view = describePlanCard(state({
      lastFailure: attempt({
        outcome: 'failed',
        createdTaskIds: [],
        dispatch: null,
        issues: [{
          code: 'RUNTIME_UNAVAILABLE',
          field: 'execution.runtimeId',
          reason: 'Runtime 不可用',
          resolution: '补齐 Runtime 后重试',
          retryable: true
        }]
      })
    }))
    expect(view.status).toBe('failed')
    expect(view.label).toBe('确认失败')
    expect(view.detail).toContain('Runtime 不可用')
    expect(view.canConfirm).toBe(true)
    expect(view.canRegenerate).toBe(true)
    expect(view.showExpiry).toBe(true)
  })

  it('加载中（state=null）不给任何成功/确认入口，避免误点', () => {
    const view = describePlanCard(null)
    expect(view.status).toBe('loading')
    expect(view.canConfirm).toBe(false)
    expect(view.canRegenerate).toBe(false)
    expect(view.canOpenNew).toBe(false)
  })

  it('过期/取消/被替代/缺少快照：均不可确认', () => {
    const expired = describePlanCard(state({ status: 'expired' }))
    expect(expired.status).toBe('expired')
    expect(expired.canConfirm).toBe(false)
    expect(expired.canRegenerate).toBe(true)

    const cancelled = describePlanCard(state({ status: 'cancelled' }))
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.canConfirm).toBe(false)
    expect(cancelled.canRegenerate).toBe(true)

    const superseded = describePlanCard(state({ status: 'superseded', supersededBy: 'plan_newer' }))
    expect(superseded.status).toBe('superseded')
    expect(superseded.canConfirm).toBe(false)
    expect(superseded.canOpenNew).toBe(true)
    expect(superseded.canRegenerate).toBe(true)

    const supersededWithoutTarget = describePlanCard(state({ status: 'superseded', supersededBy: null }))
    expect(supersededWithoutTarget.canOpenNew).toBe(false)
    expect(supersededWithoutTarget.canRegenerate).toBe(true)

    const missing = describePlanCard(state({ status: 'missing', version: null, expiresAt: null }))
    expect(missing.status).toBe('missing')
    expect(missing.label).toContain('缺少')
    expect(missing.canConfirm).toBe(false)
    expect(missing.canRegenerate).toBe(true)
  })
})

describe('describePlanCard：确认记录结果（成功/部分/零任务/调度失败）', () => {
  it('已确认：不发确认入口；显示已创建任务数', () => {
    const view = describePlanCard(state({
      status: 'confirmed',
      confirmation: { ...attempt(), version: 1 }
    }))
    expect(view.status).toBe('confirmed')
    expect(view.label).toBe('已确认')
    expect(view.detail).toContain('1')
    expect(view.canConfirm).toBe(false)
    expect(view.canRetryDispatch).toBe(false)
  })

  it('部分创建：有创建且有明确跳过项', () => {
    const view = describePlanCard(state({
      status: 'confirmed',
      confirmation: {
        ...attempt({
          outcome: 'partial',
          createdTaskIds: ['task_1'],
          skipped: [{ key: 'account-task', title: '账号任务', reason: '账号暂停', issues: [] }]
        }),
        version: 1
      }
    }))
    expect(view.status).toBe('partial')
    expect(view.label).toBe('部分创建')
    expect(view.detail).toContain('1')
    expect(view.canConfirm).toBe(false)
  })

  it('零任务（全部跳过）：显示未创建任务，禁止显示“已确认并执行”', () => {
    const view = describePlanCard(state({
      status: 'confirmed',
      confirmation: {
        ...attempt({
          outcome: 'empty',
          createdTaskIds: [],
          skipped: [{ key: 'a', title: '任务 A', reason: '账号暂停', issues: [] }]
        }),
        version: 1
      }
    }))
    expect(view.status).toBe('empty')
    expect(view.label).toBe('未创建任务')
    expect(view.detail).toContain('没有创建任务')
    expect(view.canConfirm).toBe(false)
  })

  it('调度失败与创建成功分开：仍显示已确认/部分创建，只提供重试调度入口', () => {
    const view = describePlanCard(state({
      status: 'confirmed',
      confirmation: {
        ...attempt({
          dispatch: { status: 'failed', error: 'worker 启动失败', updatedAt: '2026-12-16T02:00:02.000Z' }
        }),
        version: 1
      }
    }))
    expect(view.status).toBe('confirmed')
    expect(view.label).toBe('已确认')
    expect(view.dispatch).toBe('failed')
    expect(view.dispatchError).toBe('worker 启动失败')
    expect(view.canRetryDispatch).toBe(true)
    expect(view.canConfirm).toBe(false)
  })

  it('没有 actedAt 输入：状态只由确认记录/预览状态决定', () => {
    // 即使旧消息带 actedAt，宿主回执仍是 pending 时函数也只能返回 pending
    expect(describePlanCard(state({ status: 'pending' })).status).toBe('pending')
    // 反之确认记录存在时，即使消息的 actedAt 丢了，也显示已确认
    expect(describePlanCard(state({
      status: 'confirmed',
      confirmation: { ...attempt(), version: 1 }
    })).status).toBe('confirmed')
  })
})

describe('describePlanCard：管家自动确认（V1.5 计划自动确认 §2.4）', () => {
  it('E1 自动确认且创建了任务：标签与详情用 §2.4 原文，没有确认入口', () => {
    const view = describePlanCard(state({
      status: 'confirmed',
      confirmation: { ...attempt({ confirmedBy: 'manager' }), version: 1 }
    }))
    expect(view.status).toBe('confirmed')
    expect(view.label).toBe('已自动确认')
    expect(view.detail).toBe('管家已自动确认，创建 1 项任务。可随时在任务卡上查看进度或取消。')
    expect(view.canConfirm).toBe(false)
    expect(view.canRetryDispatch).toBe(false)
  })

  it('E2 部分创建与未创建任务：管家自动确认的部分创建有专属文案，零任务沿用原文', () => {
    const partial = describePlanCard(state({
      status: 'confirmed',
      confirmation: {
        ...attempt({
          outcome: 'partial',
          createdTaskIds: ['task_1'],
          skipped: [{ key: 'a', title: '任务 A', reason: '账号暂停', issues: [] }],
          confirmedBy: 'manager'
        }),
        version: 1
      }
    }))
    expect(partial.status).toBe('partial')
    expect(partial.label).toBe('已自动确认（部分创建）')
    expect(partial.detail).toBe('管家已自动确认，创建 1 项任务，跳过 1 项。')
    expect(partial.canConfirm).toBe(false)

    const empty = describePlanCard(state({
      status: 'confirmed',
      confirmation: {
        ...attempt({
          outcome: 'empty',
          createdTaskIds: [],
          skipped: [{ key: 'a', title: '任务 A', reason: '账号暂停', issues: [] }],
          confirmedBy: 'manager'
        }),
        version: 1
      }
    }))
    expect(empty.status).toBe('empty')
    expect(empty.label).toBe('未创建任务')
    expect(empty.detail).toContain('没有创建任务')
    expect(empty.canConfirm).toBe(false)
  })

  it('E3 CEO 确认或旧记录缺 confirmedBy：文案与改动前一致', () => {
    for (const confirmedBy of ['ceo', 'user', 'tmm_member', undefined]) {
      const view = describePlanCard(state({
        status: 'confirmed',
        confirmation: {
          ...attempt(confirmedBy === undefined ? {} : { confirmedBy }),
          version: 1
        }
      }))
      expect(view.status).toBe('confirmed')
      expect(view.label).toBe('已确认')
      expect(view.detail).toBe('已提交确认记录，创建 1 项任务。')
      const partialView = describePlanCard(state({
        status: 'confirmed',
        confirmation: {
          ...attempt({
            outcome: 'partial',
            createdTaskIds: ['task_1'],
            skipped: [{ key: 'a', title: '任务 A', reason: '账号暂停', issues: [] }],
            ...(confirmedBy === undefined ? {} : { confirmedBy })
          }),
          version: 1
        }
      }))
      expect(partialView.label).toBe('部分创建')
      expect(partialView.detail).toBe('已创建 1 项任务，跳过 1 项。')
    }
  })
})

describe('formatPlanExpiry', () => {
  it('非法/缺失返回 null，合法 ISO 返回可读文本', () => {
    expect(formatPlanExpiry(null)).toBeNull()
    expect(formatPlanExpiry(undefined)).toBeNull()
    expect(formatPlanExpiry('not-a-date')).toBeNull()
    expect(formatPlanExpiry('2026-12-16T08:00:00.000Z')).toBeTruthy()
  })
})
