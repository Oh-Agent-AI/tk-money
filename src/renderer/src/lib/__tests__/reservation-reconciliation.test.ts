import { describe, expect, it } from 'vitest'
import type { ProductionReservation } from '@shared/contracts'
import { RELEASE_ACTION_LABELS, reservationReleaseAction } from '../reservation-reconciliation'

type Shape = Pick<ProductionReservation, 'status' | 'receiptId'>

describe('费用预占的释放动作', () => {
  it('活跃且没有绑定凭证：普通释放', () => {
    expect(reservationReleaseAction({ status: 'reserved', receiptId: null })).toBe('release')
  })

  it('已过期且没有绑定凭证：结果未知，必须明确确认已核实未扣费', () => {
    expect(reservationReleaseAction({ status: 'expired', receiptId: null })).toBe('confirm_not_charged')
  })

  it('已绑定真实凭证的预占在任何未结算状态下都没有释放入口，只能按实际金额结算', () => {
    expect(reservationReleaseAction({ status: 'reserved', receiptId: 'cost_receipt' })).toBeNull()
    expect(reservationReleaseAction({ status: 'expired', receiptId: 'cost_receipt' })).toBeNull()
  })

  it('已结算、已释放的预占没有释放动作', () => {
    expect(reservationReleaseAction({ status: 'settled', receiptId: null })).toBeNull()
    expect(reservationReleaseAction({ status: 'released', receiptId: null })).toBeNull()
  })

  it('两种释放各有自己的按钮、提示与完成文案，不混用', () => {
    expect(RELEASE_ACTION_LABELS.release.placeholder).toContain('确认未调用')
    expect(RELEASE_ACTION_LABELS.confirm_not_charged.placeholder).toContain('核实')
    // 过期预占不占活跃预算，完成文案不能说「预算占用已恢复」
    expect(RELEASE_ACTION_LABELS.confirm_not_charged.done).not.toContain('预算占用')
    expect(RELEASE_ACTION_LABELS.confirm_not_charged.done).toContain('重新预占')
  })
})
