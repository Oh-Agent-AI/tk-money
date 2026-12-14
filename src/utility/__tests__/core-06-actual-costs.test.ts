import { describe, expect, it } from 'vitest'
import type { ActualCostInput, ToolSpec } from '../../shared/contracts'
import { hasUnreconciledProductionCost, listActualCosts, pendingProductionUsd, recordActualCost, setProductionBudget } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

function setup() {
  const store = new AdeStore(':memory:')
  const projectId = store.createProject({ name: '成本试点', category: '推广' }).id
  const taskId = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '内容' }).id
  const billedAt = new Date(Date.now() - 1000).toISOString()
  const base: ActualCostInput = {
    projectId, taskId, provider: '供应商', category: 'production',
    amount: 4, currency: 'USD', source: 'manual', occurredAt: billedAt, evidenceRef: 'invoice-1'
  }
  return { store, projectId, taskId, base }
}

describe('CORE-06 实际成本与预算', () => {
  it('凭证重试只记一次，区分未知、CNY、实际 USD、广告、收入和人工时间', () => {
    const f = setup()
    try {
      const a = recordActualCost(f.store, f.base)
      expect(recordActualCost(f.store, f.base).id).toBe(a.id)
      expect(() => recordActualCost(f.store, { ...f.base, amount: 5 })).toThrow(/不一致/)
      const foreign = recordActualCost(f.store, { ...f.base, currency: 'CNY', amount: 27, evidenceRef: 'cn-1' })
      expect(foreign).toMatchObject({ currency: 'CNY', amount: 27, amountUsd: null })
      recordActualCost(f.store, { ...f.base, category: 'advertising', amount: 30 })
      recordActualCost(f.store, { ...f.base, category: 'income', amount: 90 })
      recordActualCost(f.store, { ...f.base, category: 'human_time', amount: null,
        currency: undefined, minutes: 20, reason: '人工审核' })
      const unknown = { ...f.base, amount: null, currency: undefined, reason: '未出账', evidenceRef: 'pending-1' }
      const pending = recordActualCost(f.store, unknown)
      expect(pending).toMatchObject({ amount: null, amountUsd: null })
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(4)
      expect(f.store.getTask(f.taskId)?.actualCostUsd).toBe(4)
      expect(recordActualCost(f.store, { ...unknown, amount: 3, currency: 'USD' }).id).toBe(pending.id)
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(7)
      expect(f.store.getTask(f.taskId)?.actualCostUsd).toBe(7)
      expect(listActualCosts(f.store, f.projectId)).toHaveLength(6)
      const otherProject = f.store.createProject({ name: '其他', category: '推广' })
      expect(() => recordActualCost(f.store, { ...f.base, projectId: otherProject.id })).toThrow(/不属于/)
    } finally {
      f.store.close()
    }
  })

  it('未授权、明确零预算、未知上限及未对账生产成本阻止新付费', () => {
    const f = setup()
    try {
      const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
      const guard = new GuardrailEngine(f.store, (name) => name === tool.name ? tool : getToolSpec(name))
      const check = (maxUsd: number | null) => guard.check({
        projectId: f.projectId, taskId: f.taskId, agentRole: 'coordinator', toolName: tool.name,
        productionCharge: { maxUsd }
      })
      expect(check(1)).toMatchObject({ allowed: false, reason: expect.stringContaining('未授权') })
      setProductionBudget(f.store, { projectId: f.projectId, dailyUsd: 0, monthlyUsd: 0 })
      expect(check(1)).toMatchObject({ allowed: false, reason: expect.stringContaining('为 0') })
      setProductionBudget(f.store, { projectId: f.projectId, dailyUsd: 50, monthlyUsd: 200 })
      expect(check(null)).toMatchObject({ allowed: false, reason: expect.stringContaining('费用上限') })
      expect(check(1).allowed).toBe(true)
      recordActualCost(f.store, { ...f.base, amount: null, reason: '账单未出' })
      expect(check(1)).toMatchObject({ allowed: false, reason: expect.stringContaining('对账') })
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(0)
      setProductionBudget(f.store, { projectId: f.projectId, dailyUsd: null, monthlyUsd: null })
      expect(check(1)).toMatchObject({ allowed: false, reason: expect.stringContaining('未授权') })
    } finally {
      f.store.close()
    }
  })

  it('预占可核验上限并防止重复提交，凭证对账后以实际花费替代预占', () => {
    const f = setup()
    try {
      const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
      const guard = new GuardrailEngine(f.store, (name) => name === tool.name ? tool : getToolSpec(name))
      setProductionBudget(f.store, { projectId: f.projectId, dailyUsd: 10, monthlyUsd: 20 })
      const reserve = (operationKey: string, maxUsd: number | null, capEvidenceRef = 'provider-limit:fixture') =>
        guard.reserveProduction({
          projectId: f.projectId, taskId: f.taskId, agentRole: 'coordinator', toolName: tool.name,
          estimatedCostUsd: 0.2, productionCharge: { maxUsd }
        }, { provider: f.base.provider, operationKey, capEvidenceRef })

      expect(reserve('no-limit', null).allowed).toBe(false)
      expect(reserve('no-proof', 1, '').allowed).toBe(false)
      const first = reserve('first', 7)
      expect(first).toMatchObject({ allowed: true, reservationId: expect.any(String) })
      expect(reserve('first', 1)).toMatchObject({ allowed: false, reason: expect.stringContaining('重复提交') })
      expect(reserve('would-overbook', 5)).toMatchObject({ allowed: false, reason: expect.stringContaining('预算余额不足') })
      expect(reserve('second', 2).allowed).toBe(true)
      expect(pendingProductionUsd(f.store, { projectId: f.projectId })).toBe(9)
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(0)

      const receipt = { ...f.base, reservationId: first.reservationId, evidenceRef: 'first-receipt' }
      const placeholder = recordActualCost(f.store, { ...receipt, amount: null, currency: undefined, reason: '账单未出' })
      expect(placeholder).toMatchObject({ reservationId: first.reservationId, reservedCostUsd: 7, reconciliationStatus: 'pending' })
      expect(pendingProductionUsd(f.store, { projectId: f.projectId })).toBe(9)
      expect(hasUnreconciledProductionCost(f.store, f.projectId)).toBe(false)
      expect(() => recordActualCost(f.store, { ...receipt, provider: '其他供应商' })).toThrow(/预占/)
      expect(() => recordActualCost(f.store, { ...receipt, evidenceRef: 'second-copy' })).toThrow(/另一笔凭证/)
      expect(recordActualCost(f.store, receipt)).toMatchObject({ id: placeholder.id, reconciliationStatus: 'reconciled' })
      expect(recordActualCost(f.store, receipt).id).toBe(placeholder.id)
      expect(pendingProductionUsd(f.store, { projectId: f.projectId })).toBe(2)
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(4)
      expect(reserve('remaining', 4).allowed).toBe(true)
      expect(reserve('over-budget', 0.01).allowed).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('已知非 USD 生产成本补录美元折算后解除对账锁，不重复计数', () => {
    const f = setup()
    try {
      const cny = recordActualCost(f.store, {
        ...f.base, currency: 'CNY', amount: 70, evidenceRef: 'cn-reconcile'
      })
      expect(cny.amountUsd).toBeNull()
      expect(hasUnreconciledProductionCost(f.store, f.projectId)).toBe(true)
      expect(() => recordActualCost(f.store, {
        ...f.base, currency: 'USD', amount: 70, amountUsd: 10, evidenceRef: 'usd-extra'
      })).toThrow(/不需要/)
      const converted = recordActualCost(f.store, {
        ...f.base, currency: 'CNY', amount: 70, evidenceRef: 'cn-reconcile', amountUsd: 10
      })
      expect(converted).toMatchObject({ id: cny.id, amount: 70, currency: 'CNY', amountUsd: 10 })
      expect(hasUnreconciledProductionCost(f.store, f.projectId)).toBe(false)
      expect(listActualCosts(f.store, f.projectId)).toHaveLength(1)
      expect(f.store.getMonthlySpend({ projectId: f.projectId })).toBe(10)
      expect(f.store.getTask(f.taskId)?.actualCostUsd).toBe(10)
    } finally {
      f.store.close()
    }
  })
})
