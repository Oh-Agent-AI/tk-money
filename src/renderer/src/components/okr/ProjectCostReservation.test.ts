import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ProductionReservation } from '@shared/contracts'
import { ReservationRecord } from './ProjectCostPanel'

function reservation(overrides: Partial<ProductionReservation> = {}): ProductionReservation {
  return {
    id: 'reserve_1',
    projectId: 'p1',
    taskId: null,
    runId: null,
    accountTrackId: null,
    skuId: null,
    toolName: 'i2v_slot_generate',
    provider: 'MiniMax',
    operationKey: 'p1:shot:S01:abc',
    maxUsd: 1.5,
    estimateUsd: null,
    capEvidenceRef: 'cap',
    receiptId: null,
    status: 'reserved',
    expiresAt: '2026-12-20T00:00:00.000Z',
    resolvedAt: null,
    releaseReason: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    receipt: null,
    ...overrides
  }
}

function render(overrides: Partial<ProductionReservation> = {}, action = ''): string {
  return renderToStaticMarkup(createElement(ReservationRecord, {
    reservation: reservation(overrides),
    action,
    busy: false,
    onToggleAction: vi.fn(),
    onRelease: vi.fn(),
    onSettle: vi.fn()
  }))
}

describe('生产费用预占记录（SSR 分支渲染）', () => {
  it('活跃、没有凭证：普通释放入口与结算入口', () => {
    const html = render()
    expect(html).toContain('data-status="reserved"')
    expect(html).toContain('data-receipt-bound="false"')
    expect(html).toContain('人工核销（释放）')
    expect(html).toContain('人工结算')
    expect(html).not.toContain('核实未扣费（释放）')
  })

  it('活跃但已绑定真实凭证（金额未知）：没有释放入口，只能结算', () => {
    const html = render({
      receiptId: 'cost_1',
      receipt: {
        id: 'cost_1', amountUsd: null, amount: null, currency: null,
        evidenceRef: 'mmx:reserve_1', occurredAt: '2026-12-19T00:00:00.000Z', createdAt: '2026-12-19T00:00:00.000Z'
      }
    })
    expect(html).toContain('data-receipt-bound="true"')
    expect(html).toContain('金额未知，待对账')
    expect(html).toContain('人工结算')
    expect(html).not.toContain('人工核销（释放）')
    expect(html).not.toContain('核实未扣费（释放）')
  })

  it('已过期、没有凭证：核实未扣费的释放入口；展开后说明结果未知、须先向供应商核实', () => {
    const html = render({ status: 'expired', releaseReason: 'ttl_expired' })
    expect(html).toContain('data-status="expired"')
    expect(html).toContain('核实未扣费（释放）')
    expect(html).toContain('人工结算')
    // 没展开时不渲染任何表单
    expect(html).not.toContain('<form')

    const expanded = render({ status: 'expired', releaseReason: 'ttl_expired' }, 'release:reserve_1')
    expect(expanded).toContain('这笔预占已过期，结果未知')
    expect(expanded).toContain('已向供应商核实这笔调用未执行、未扣费')
    expect(expanded).toContain('确认释放')
    expect(expanded).not.toContain('确认结算')
  })

  it('已过期但已绑定凭证：同样没有释放入口', () => {
    const html = render({ status: 'expired', receiptId: 'cost_1' })
    expect(html).toContain('data-status="expired"')
    expect(html).toContain('data-receipt-bound="true"')
    expect(html).not.toContain('核实未扣费（释放）')
    expect(html).not.toContain('人工核销（释放）')
    expect(html).toContain('人工结算')
  })

  it('已释放：只剩结算入口（迟到的真实凭证仍可补结算）', () => {
    const html = render({ status: 'released', releaseReason: '确认未调用供应商', resolvedAt: '2026-12-19T01:00:00.000Z' })
    expect(html).toContain('已释放（未扣费）')
    expect(html).toContain('原因：确认未调用供应商')
    expect(html).toContain('人工结算')
    expect(html).not.toContain('（释放）</button>')
  })

  it('已结算：没有任何对账动作', () => {
    const html = render({ status: 'settled', receiptId: 'cost_1', resolvedAt: '2026-12-19T01:00:00.000Z' })
    expect(html).toContain('data-status="settled"')
    expect(html).not.toContain('人工结算')
    expect(html).not.toContain('<button')
  })
})
