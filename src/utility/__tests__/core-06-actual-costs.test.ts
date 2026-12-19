import { describe, expect, it } from 'vitest'
import type { ActualCostInput, ToolSpec } from '../../shared/contracts'
import { hasUnreconciledProductionCost, listActualCosts, pendingProductionUsd, recordActualCost, setProductionBudget } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import { automationSpendSummary } from '../bot/manager-cost-gate'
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

function budgetFixture(limits: { daily: number; monthly: number; skuDaily: number; accountDaily: number }) {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: '预算维度试点', category: '推广' })
  setProductionBudget(store, {
    projectId: project.id, dailyUsd: limits.daily, monthlyUsd: limits.monthly
  })
  const sku = store.createSku({
    projectId: project.id, code: 'SKU-BUDGET', name: '预算 SKU', budgetDailyUsd: limits.skuDaily
  })
  const account = store.createAccountTrack({
    projectId: project.id, name: '预算账号', platform: 'tiktok', accountKind: 'tiktok_marketing',
    dailyBudgetUsd: limits.accountDaily
  })
  const task = store.createTask({
    projectId: project.id, skuId: sku.id, accountTrackId: account.id,
    taskType: 'general', agentRole: 'coordinator', title: '预算任务'
  })
  const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
  const guard = new GuardrailEngine(store, (name) => name === tool.name ? tool : getToolSpec(name))
  const input = (maxUsd: number) => ({
    projectId: project.id, taskId: task.id, accountTrackId: account.id, skuId: sku.id,
    agentRole: 'coordinator' as const, toolName: tool.name, productionCharge: { maxUsd }
  })
  const reserve = (operationKey: string, maxUsd: number, ttlMs?: number) =>
    guard.reserveProduction(input(maxUsd), {
      provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap', ttlMs
    })
  return { store, project, sku, account, task, tool, guard, input, reserve }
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

  it('项目日/月、SKU 日、账号日预算都计入对应预占；check 与 reserveProduction 同规则且连续预占不可越限', () => {
    const cases = [
      { label: '项目(', limits: { daily: 10, monthly: 100, skuDaily: 100, accountDaily: 100 } },
      { label: 'SKU(', limits: { daily: 50, monthly: 200, skuDaily: 10, accountDaily: 100 } },
      { label: '账号(', limits: { daily: 50, monthly: 200, skuDaily: 100, accountDaily: 10 } }
    ]
    for (const item of cases) {
      const f = budgetFixture(item.limits)
      try {
        const first = f.reserve(`${item.label}-first`, 6)
        expect(first).toMatchObject({ allowed: true, reservationId: expect.any(String) })
        // check() 与 reserveProduction() 都必须看到活跃预占
        expect(f.guard.check(f.input(5))).toMatchObject({
          allowed: false, reason: expect.stringContaining('预算余额不足')
        })
        const second = f.reserve(`${item.label}-second`, 5)
        expect(second).toMatchObject({ allowed: false })
        expect(second.reason).toContain('预算余额不足')
        expect(second.reason).toContain(item.label)
        expect(f.store.listProductionReservations(f.project.id)).toHaveLength(1)
        expect(pendingProductionUsd(f.store, {
          projectId: f.project.id, skuId: f.sku.id, accountTrackId: f.account.id
        }, 'day')).toBe(6)
        // 释放后预算恢复，可以再次预占
        f.store.releaseReservation(first.reservationId!, '未调用供应商，恢复预算')
        expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
        expect(f.reserve(`${item.label}-after-release`, 5).allowed).toBe(true)
      } finally {
        f.store.close()
      }
    }
  })

  it('预占按 UTC 日/月窗口统计；TTL 到期转 expired 待对账，迟到凭证仍可结算并记超额审计', () => {
    const f = budgetFixture({ daily: 10, monthly: 20, skuDaily: 100, accountDaily: 100 })
    try {
      const old = f.reserve('window-op', 4)
      expect(old.allowed).toBe(true)
      const now = new Date()
      const yesterday = new Date(Date.UTC(
        now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 12, 0, 0
      )).toISOString()
      f.store.db.prepare('UPDATE production_cost_reservations SET created_at = ? WHERE id = ?')
        .run(yesterday, old.reservationId!)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id })).toBe(4)

      if (now.getUTCDate() > 1) {
        const earlierThisMonth = new Date(Date.UTC(
          now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0
        )).toISOString()
        f.store.db.prepare('UPDATE production_cost_reservations SET created_at = ? WHERE id = ?')
          .run(earlierThisMonth, old.reservationId!)
        expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
        expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'month')).toBe(4)
      }

      const previousMonth = new Date(Date.UTC(
        now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 0, 0, 0
      )).toISOString()
      f.store.db.prepare('UPDATE production_cost_reservations SET created_at = ? WHERE id = ?')
        .run(previousMonth, old.reservationId!)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'month')).toBe(0)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
      // 旧窗口预占不再挡新预算
      expect(f.guard.check(f.input(5)).allowed).toBe(true)

      const ttlMs = 60 * 60 * 1000
      const ttlReservation = f.reserve('ttl-op', 2, ttlMs)
      expect(ttlReservation.allowed).toBe(true)
      const created = f.store.getProductionReservation(ttlReservation.reservationId!)!
      expect(created).toMatchObject({ status: 'reserved' })
      expect(Date.parse(created.expiresAt) - Date.parse(created.createdAt)).toBeGreaterThanOrEqual(ttlMs - 1000)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(2)

      // 模拟 TTL 到期：只转 expired，不删除记录
      f.store.db.prepare('UPDATE production_cost_reservations SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), ttlReservation.reservationId!)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
      expect(f.store.getProductionReservation(ttlReservation.reservationId!)?.status).toBe('expired')
      const expiredList = f.store.listProductionReservations(f.project.id, { status: 'expired' })
      expect(expiredList).toHaveLength(1)
      expect(expiredList[0].releaseReason).toBe('ttl_expired')
      expect(expiredList[0].resolvedAt).toBeTruthy()
      expect(f.store.listAuditLogs(f.project.id, 100).some(
        (log) => log.action === 'cost.reservation_expire' &&
          log.metadataJson.includes(ttlReservation.reservationId!)
      )).toBe(true)
      expect(() => f.store.releaseReservation(ttlReservation.reservationId!, '过期后释放')).toThrow(/过期/)

      const lateInput = {
        projectId: f.project.id, taskId: f.task.id, provider: '供应商', category: 'production' as const,
        amount: 6, currency: 'USD', source: 'manual' as const, evidenceRef: 'late-invoice',
        reservationId: ttlReservation.reservationId, occurredAt: new Date(Date.now() - 1000).toISOString()
      }
      const late = recordActualCost(f.store, lateInput)
      expect(late).toMatchObject({
        amountUsd: 6, reservationId: ttlReservation.reservationId, reconciliationStatus: 'reconciled'
      })
      const settled = f.store.getProductionReservation(ttlReservation.reservationId!)!
      expect(settled.status).toBe('settled')
      expect(settled.receipt?.amountUsd).toBe(6)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(6)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(6)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(0)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id })).toBe(4)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some(
        (log) => log.action === 'cost.reservation_settle' &&
          log.metadataJson.includes('"lateReconciliation":true')
      )).toBe(true)
      expect(audits.some(
        (log) => log.action === 'cost.reservation_exceeded' &&
          log.metadataJson.includes(ttlReservation.reservationId!)
      )).toBe(true)
      expect(() => recordActualCost(f.store, { ...lateInput, evidenceRef: 'late-other' }))
        .toThrow(/已结算/)
      expect(recordActualCost(f.store, lateInput).id).toBe(late.id)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(6)

      // 释放：必须原因；保留旧记录，同一业务键可重新预占
      expect(() => f.store.releaseReservation(old.reservationId!, '   ')).toThrow(/原因/)
      const released = f.store.releaseReservation(old.reservationId!, '确认未调用供应商')
      expect(released.status).toBe('released')
      expect(released.releaseReason).toBe('确认未调用供应商')
      expect(f.store.releaseReservation(old.reservationId!, '重复调用仍返回已释放记录').status).toBe('released')
      expect(f.store.listAuditLogs(f.project.id, 200).some(
        (log) => log.action === 'cost.reservation_release' &&
          log.metadataJson.includes(old.reservationId!)
      )).toBe(true)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id })).toBe(0)
      const reReserved = f.reserve('window-op', 4)
      expect(reReserved.allowed).toBe(true)
      expect(reReserved.reservationId).not.toBe(old.reservationId)
      const sameKeyRows = f.store.listProductionReservations(f.project.id)
        .filter((row) => row.operationKey === 'window-op')
      expect(sameKeyRows.map((row) => row.status).sort()).toEqual(['released', 'reserved'])
      expect(sameKeyRows.find((row) => row.id === old.reservationId)?.releaseReason)
        .toBe('确认未调用供应商')

      // 人工结算：补录 USD 凭证并结算，重复结算被拒
      const manual = f.store.settleReservation(reReserved.reservationId!, {
        amountUsd: 1.25, reason: '人工确认账单金额'
      })
      expect(manual.status).toBe('settled')
      expect(manual.receipt?.amountUsd).toBe(1.25)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(7.25)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(7.25)
      expect(() => f.store.settleReservation(reReserved.reservationId!, {
        amountUsd: 1, reason: '重复结算'
      })).toThrow(/已结算/)
      expect(f.store.listAuditLogs(f.project.id, 200).some(
        (log) => log.action === 'cost.reservation_manual_settle' &&
          log.metadataJson.includes(reReserved.reservationId!)
      )).toBe(true)
    } finally {
      f.store.close()
    }
  })

  it('稳定 operationKey 幂等/冲突、凭证继承预占维度与 task/run，且已结算不重复记账', () => {
    const f = budgetFixture({ daily: 100, monthly: 500, skuDaily: 100, accountDaily: 100 })
    try {
      const first = f.reserve('stable-op', 3)
      expect(first).toMatchObject({ allowed: true, reservationId: expect.any(String) })
      const replay = f.reserve('stable-op', 3)
      expect(replay).toMatchObject({
        allowed: true, reservationId: first.reservationId, reservationReused: true
      })
      expect(f.store.listProductionReservations(f.project.id)
        .filter((row) => row.operationKey === 'stable-op')).toHaveLength(1)
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(3)

      const conflict = f.reserve('stable-op', 4)
      expect(conflict).toMatchObject({
        allowed: false, reservationConflict: true, reservationId: first.reservationId
      })
      expect(conflict.reason).toMatch(/重复提交|冲突/)

      const anotherSku = f.store.createSku({
        projectId: f.project.id, code: 'SKU-OTHER', name: '另一个 SKU', budgetDailyUsd: 100
      })
      const skuConflict = f.guard.reserveProduction(
        { ...f.input(3), skuId: anotherSku.id },
        { provider: '供应商', operationKey: 'stable-op', capEvidenceRef: 'fixture-cap' }
      )
      expect(skuConflict).toMatchObject({
        allowed: false, reservationConflict: true, reservationId: first.reservationId
      })

      // 无 task 的预占仍保留 account/sku 维度；凭证继承这些维度而不是任务当前绑定
      const anotherAccount = f.store.createAccountTrack({
        projectId: f.project.id, name: '另一个账号', platform: 'tiktok',
        accountKind: 'tiktok_marketing', dailyBudgetUsd: 100
      })
      const unbound = f.guard.reserveProduction({
        projectId: f.project.id, accountTrackId: f.account.id, skuId: f.sku.id,
        agentRole: 'coordinator', toolName: f.tool.name, productionCharge: { maxUsd: 2 }
      }, { provider: '供应商', operationKey: 'unbound-op', capEvidenceRef: 'fixture-cap' })
      expect(unbound.allowed).toBe(true)
      const unboundInvoice = {
        projectId: f.project.id, provider: '供应商', category: 'production' as const,
        amount: 1.5, currency: 'USD', source: 'manual' as const, evidenceRef: 'unbound-invoice',
        reservationId: unbound.reservationId, occurredAt: new Date(Date.now() - 1000).toISOString()
      }
      const inherited = recordActualCost(f.store, unboundInvoice)
      expect(inherited).toMatchObject({
        accountTrackId: f.account.id, skuId: f.sku.id, taskId: null, taskRunId: null,
        reservationId: unbound.reservationId
      })
      expect(f.store.getMonthlySpend({ projectId: f.project.id, accountTrackId: f.account.id })).toBe(1.5)
      expect(f.store.getMonthlySpend({ projectId: f.project.id, skuId: f.sku.id })).toBe(1.5)

      const unbound2 = f.guard.reserveProduction({
        projectId: f.project.id, accountTrackId: f.account.id, skuId: f.sku.id,
        agentRole: 'coordinator', toolName: f.tool.name, productionCharge: { maxUsd: 1 }
      }, { provider: '供应商', operationKey: 'unbound-op-2', capEvidenceRef: 'fixture-cap' })
      expect(unbound2.allowed).toBe(true)
      const mismatchBase = {
        projectId: f.project.id, provider: '供应商', category: 'production' as const,
        amount: 1, currency: 'USD', source: 'manual' as const,
        reservationId: unbound2.reservationId, occurredAt: new Date(Date.now() - 1000).toISOString()
      }
      expect(() => recordActualCost(f.store, {
        ...mismatchBase, evidenceRef: 'wrong-account', accountTrackId: anotherAccount.id
      })).toThrow(/不一致/)
      expect(() => recordActualCost(f.store, {
        ...mismatchBase, evidenceRef: 'wrong-sku', skuId: anotherSku.id
      })).toThrow(/不一致/)
      expect(() => recordActualCost(f.store, {
        ...mismatchBase, evidenceRef: 'wrong-task', taskId: f.task.id
      })).toThrow(/不一致/)
      const unbound2Receipt = recordActualCost(f.store, {
        ...mismatchBase, evidenceRef: 'unbound2-invoice'
      })
      expect(unbound2Receipt).toMatchObject({
        accountTrackId: f.account.id, skuId: f.sku.id, taskId: null, reservationId: unbound2.reservationId
      })

      // 有 task/run 的预占：凭证省略归属字段也会继承并只记一次实际成本
      const run = f.store.createAgentRun({ taskId: f.task.id, status: 'running' })
      const withRun = f.guard.reserveProduction(
        { ...f.input(2), productionCharge: { maxUsd: 2 } },
        { provider: '供应商', operationKey: 'run-op', capEvidenceRef: 'fixture-cap', runId: run.id }
      )
      expect(withRun.allowed).toBe(true)
      // 执行结束后才能登记运行成本
      f.store.updateAgentRun(run.id, { status: 'succeeded', finishedAt: new Date().toISOString() })
      const runInvoice = {
        projectId: f.project.id, provider: '供应商', category: 'production' as const,
        amount: 2, currency: 'USD', source: 'manual' as const, evidenceRef: 'run-invoice',
        reservationId: withRun.reservationId, occurredAt: new Date(Date.now() - 1000).toISOString()
      }
      const runReceipt = recordActualCost(f.store, runInvoice)
      expect(runReceipt).toMatchObject({
        accountTrackId: f.account.id, skuId: f.sku.id, taskId: f.task.id, taskRunId: run.id
      })
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(2)
      expect(f.store.getAgentRun(run.id)?.costUsd).toBe(2)
      expect(recordActualCost(f.store, runInvoice).id).toBe(runReceipt.id)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(2)
      expect(f.store.getAgentRun(run.id)?.costUsd).toBe(2)
      expect(() => recordActualCost(f.store, { ...runInvoice, evidenceRef: 'run-other' }))
        .toThrow(/已结算/)

      // 已结算预占按实际 USD 入账，不再按 max 占用预算
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(3)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(4.5)
      expect(f.store.listProductionReservations(f.project.id, { status: 'reserved' })).toHaveLength(1)
      expect(f.store.listProductionReservations(f.project.id, { status: 'settled', skuId: f.sku.id }))
        .toHaveLength(3)
      expect(f.store.listProductionReservations(f.project.id, 'settled')).toHaveLength(3)
    } finally {
      f.store.close()
    }
  })
})

describe('费用预占与自动化费用闸门', () => {
  it('带授权 ID 的预占计入费用闸门的已占用金额', () => {
    const f = budgetFixture({ daily: 50, monthly: 500, skuDaily: 50, accountDaily: 50 })
    try {
      expect(automationSpendSummary(f.store, f.project.id).committedUsd).toBe(0)
      const decision = f.guard.reserveProduction(f.input(2), {
        provider: '供应商',
        operationKey: 'op-under-authorization',
        capEvidenceRef: 'fixture-cap',
        authorizationId: 'auth-fixture'
      })
      expect(decision.allowed).toBe(true)
      // 费用闸门只统计带授权 ID 的预占：按项目授权发起的调用必须带上，否则它的占用对上限检查不可见
      expect(automationSpendSummary(f.store, f.project.id).committedUsd).toBe(2)
    } finally {
      f.store.close()
    }
  })

  it('自动释放带归属声明：只能释放属于本次运行的预占，别的运行的在途预占原样保留', () => {
    const f = budgetFixture({ daily: 50, monthly: 500, skuDaily: 50, accountDaily: 50 })
    try {
      // 护栏新建预占时要求运行处于 running（端口也是先建运行、再预占）
      const running = (inputVersion: string) =>
        f.store.createAgentRun({
          taskId: f.task.id,
          projectId: f.project.id,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          triggeredBy: 'test',
          status: 'running',
          inputVersion
        }).id
      const holder = { id: running('release-owner-1') }
      const other = { id: running('release-owner-2') }
      const first = f.guard.reserveProduction(f.input(1), {
        provider: '供应商',
        operationKey: 'op-owned-by-holder',
        capEvidenceRef: 'fixture-cap',
        runId: holder.id
      })
      expect(first.allowed).toBe(true)

      // 另一次运行拿着同一个预占标识来释放：事务内拒绝，状态、凭证、审计都不动
      expect(() =>
        f.store.releaseReservation(
          first.reservationId!,
          '派发前核对不通过',
          'workflow_delegation',
          { confirmNotCharged: true, expectedRunId: other.id }
        )
      ).toThrow(/不属于运行/)
      expect(f.store.listProductionReservations(f.project.id)[0]).toMatchObject({
        id: first.reservationId, status: 'reserved', runId: holder.id, receiptId: null
      })
      expect(
        f.store.listAuditLogs(f.project.id, 300).filter((log) => log.eventType === 'production_cost_reservation_released')
      ).toHaveLength(0)
      // 释放之后同一业务键还是不能重新预占：在途的那笔仍然挡着
      expect(f.guard.reserveProduction(f.input(1), {
        provider: '供应商',
        operationKey: 'op-owned-by-holder',
        capEvidenceRef: 'fixture-cap',
        runId: other.id
      })).toMatchObject({ allowed: true, reservationReused: true, reservationId: first.reservationId })

      // 持有它的那次运行来释放：放行
      const released = f.store.releaseReservation(
        first.reservationId!,
        '提示词没有发出，供应商未被调用',
        'workflow_delegation',
        { confirmNotCharged: true, expectedRunId: holder.id }
      )
      expect(released.status).toBe('released')
      // 已经释放的再调一次（哪怕归属对不上）不报错、不改变状态
      expect(
        f.store.releaseReservation(first.reservationId!, '重复调用', 'workflow_delegation', { expectedRunId: other.id }).status
      ).toBe('released')

      // 人工释放不带归属声明：任何预占都能释放（人工核对过），行为不变
      const second = f.guard.reserveProduction(f.input(1), {
        provider: '供应商',
        operationKey: 'op-manual-release',
        capEvidenceRef: 'fixture-cap',
        runId: holder.id
      })
      expect(f.store.releaseReservation(second.reservationId!, '人工核实未扣费').status).toBe('released')
    } finally {
      f.store.close()
    }
  })
})
