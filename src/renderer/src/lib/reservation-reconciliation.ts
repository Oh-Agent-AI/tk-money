import type { ProductionReservation } from '@shared/contracts'

/**
 * 一笔预占在费用面板上可以走的释放动作。释放表示「明确未产生费用」，同一业务键此后可以重新预占。
 *
 * - `release`：活跃预占且没有绑定凭证——确认未调用，或供应商明确未扣费；
 * - `confirm_not_charged`：已过期且没有绑定凭证——结果未知，必须先向供应商核实未执行、未扣费，
 *   提交时带上 confirmNotCharged；
 * - `null`：已绑定真实凭证的只能按实际金额结算；已结算、已释放的没有释放动作。
 *
 * 与宿主 releaseReservation 的规则一致。界面只负责不给必然被拒的入口，真正的校验在宿主。
 */
export type ReservationReleaseAction = 'release' | 'confirm_not_charged' | null

export function reservationReleaseAction(
  reservation: Pick<ProductionReservation, 'status' | 'receiptId'>
): ReservationReleaseAction {
  if (reservation.receiptId) return null
  if (reservation.status === 'reserved') return 'release'
  if (reservation.status === 'expired') return 'confirm_not_charged'
  return null
}

/** 释放表单里的提示文字：两种释放对用户的含义不同，措辞跟着动作走。 */
export const RELEASE_ACTION_LABELS: Record<Exclude<ReservationReleaseAction, null>, { button: string; placeholder: string; done: string }> = {
  release: {
    button: '人工核销（释放）',
    placeholder: '释放原因（必填；确认未调用或供应商明确未扣费）',
    done: '已释放预占，对应活跃预算占用已恢复'
  },
  confirm_not_charged: {
    button: '核实未扣费（释放）',
    placeholder: '核实说明（必填；已向供应商核实这笔调用未执行、未扣费）',
    done: '已按「供应商未执行、未扣费」的确认释放，同一业务键可以重新预占'
  }
}
