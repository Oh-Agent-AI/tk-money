/**
 * 审核修复 FIX-01（P0-01）：费用预占 TTL 过期后不得重复调用供应商。
 *
 * 预占过期只说明「过了有效期仍未结算」，不说明「供应商没有执行」。同一业务键
 * （项目、供应商、operationKey）的上一笔预占过期后仍在待对账，重新提交必须被拒绝，
 * 不能重新预占、再调一次供应商。重新执行只有两条合法出路：
 *   · 明确未产生费用：人工向供应商核实后带确认标志释放，同一业务键可以重新预占；
 *   · 明确创建新候选：换一个新的 operationKey。
 * 已有凭证但金额未知的过期预占只能按实际金额结算；结算后同一业务键同样禁止重复提交。
 */
import { describe, expect, it } from 'vitest'
import type { ToolSpec } from '../../shared/contracts'
import { pendingProductionUsd, recordActualCost, releaseReservation, setProductionBudget } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

function setupFixture() {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: '过期预占重入', category: '推广' })
  setProductionBudget(store, { projectId: project.id, dailyUsd: 10, monthlyUsd: 50 })
  const sku = store.createSku({ projectId: project.id, code: 'SKU-EXPIRY', name: '过期 SKU', budgetDailyUsd: 100 })
  const account = store.createAccountTrack({
    projectId: project.id, name: '过期账号', platform: 'tiktok', accountKind: 'tiktok_marketing', dailyBudgetUsd: 100
  })
  const task = store.createTask({
    projectId: project.id, skuId: sku.id, accountTrackId: account.id,
    taskType: 'general', agentRole: 'coordinator', title: '过期预占任务'
  })
  const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_expiry_fixture' }
  const guard = new GuardrailEngine(store, (name) => name === tool.name ? tool : getToolSpec(name))
  const reserve = (operationKey: string, maxUsd = 2) =>
    guard.reserveProduction({
      projectId: project.id, taskId: task.id, accountTrackId: account.id, skuId: sku.id,
      agentRole: 'coordinator', toolName: tool.name, productionCharge: { maxUsd }
    }, { provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap' })
  /** 模拟 TTL 到期：把有效期改到过去，下一次读写会把 reserved 转成 expired。 */
  const expire = (reservationId: string): void => {
    store.db.prepare('UPDATE production_cost_reservations SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), reservationId)
  }
  const rowsOf = (operationKey: string) =>
    store.listProductionReservations(project.id).filter((row) => row.operationKey === operationKey)
  const receiptBase = (reservationId: string, evidenceRef: string) => ({
    projectId: project.id, taskId: task.id, accountTrackId: account.id, skuId: sku.id,
    provider: '供应商', category: 'production' as const,
    source: 'manual' as const, occurredAt: new Date(Date.now() - 1000).toISOString(),
    evidenceRef, reservationId
  })
  return { store, project, task, reserve, expire, rowsOf, receiptBase }
}

describe('FIX-01 · 预占过期后同一业务键不得重新预占', () => {
  it('结果未知（过期、没有凭证）：重新提交被拒绝并指向待对账的那笔预占，不新增预占', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-unknown')
      expect(first).toMatchObject({ allowed: true, reservationId: expect.any(String) })
      f.expire(first.reservationId!)
      const retry = f.reserve('shot-unknown')
      expect(retry).toMatchObject({
        allowed: false, requiresApproval: false,
        reservationId: first.reservationId, reservationStatus: 'expired', reservationReused: false
      })
      expect(retry.reason).toMatch(/过期/)
      expect(retry.reason).toMatch(/对账/)
      // 只有一行预占，仍是过期待对账：没有第二笔预占，也就没有第二次调用
      expect(f.rowsOf('shot-unknown').map((row) => row.status)).toEqual(['expired'])
      // 拦截写进了护栏审计
      const audit = f.store.listAuditLogs(f.project.id, 100)
        .find((log) => log.action === 'guardrail:charged_expiry_fixture' && log.decision === 'blocked' &&
          log.metadataJson.includes(first.reservationId!))
      expect(audit).toBeTruthy()
      expect(audit!.metadataJson).toContain('"reservationStatus":"expired"')
    } finally {
      f.store.close()
    }
  })

  it('别的业务键不受影响：过期预占只拦同一个 operationKey，新候选用新操作标识照常可以预占', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-one')
      f.expire(first.reservationId!)
      expect(f.reserve('shot-one').allowed).toBe(false)
      expect(f.reserve('shot-two').allowed).toBe(true)
      expect(f.rowsOf('shot-two')).toHaveLength(1)
    } finally {
      f.store.close()
    }
  })

  it('已有凭证但金额未知的过期预占：仍然不能重新预占，只能按实际金额结算；结算后同键照样禁止', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-pending-amount')
      // 供应商调用成功，但回执没有可核验的实际金额：凭证绑定到预占，金额未知
      const pendingReceipt = f.receiptBase(first.reservationId!, 'rcpt-pending')
      const placeholder = recordActualCost(f.store, {
        ...pendingReceipt, amount: null, currency: undefined, reason: '回执未提供实际金额'
      })
      expect(placeholder).toMatchObject({ amountUsd: null, reservationId: first.reservationId })
      f.expire(first.reservationId!)
      const retry = f.reserve('shot-pending-amount')
      expect(retry).toMatchObject({
        allowed: false, reservationId: first.reservationId, reservationStatus: 'expired'
      })
      expect(retry.reason).toMatch(/金额未知/)
      expect(retry.reason).toMatch(/结算/)
      expect(f.rowsOf('shot-pending-amount')).toHaveLength(1)

      // 对账：同一张凭证补录实际金额，迟到凭证把过期预占结算掉
      const settledReceipt = recordActualCost(f.store, {
        ...pendingReceipt, amount: 1.2, currency: 'USD', reason: '账单已出'
      })
      expect(settledReceipt).toMatchObject({ id: placeholder.id, amountUsd: 1.2 })
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('settled')
      // 已结算的业务操作不能重复提交；要再做一个是新候选，用新的操作标识
      expect(f.reserve('shot-pending-amount').allowed).toBe(false)
      expect(f.reserve('shot-pending-amount-v2').allowed).toBe(true)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(1.2)
    } finally {
      f.store.close()
    }
  })

  it('明确未产生费用：带确认标志才能释放过期预占，释放后同一业务键可以重新预占；迟到的真实凭证仍可结算', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-not-charged')
      f.expire(first.reservationId!)
      // 既有规则不变：不带确认标志不能释放过期预占
      expect(() => f.store.releaseReservation(first.reservationId!, '过期后释放')).toThrow(/过期/)
      expect(() => releaseReservation(f.store, first.reservationId!, '过期后释放', 'user', { confirmNotCharged: false }))
        .toThrow(/过期/)
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('expired')

      // 人工向供应商核实：这笔调用没有执行、没有扣费 → 明确确认后释放，写审计
      const released = releaseReservation(
        f.store, first.reservationId!, '已向供应商核实：该调用未执行、未扣费', 'user', { confirmNotCharged: true }
      )
      expect(released).toMatchObject({ status: 'released', releaseReason: '已向供应商核实：该调用未执行、未扣费' })
      const audit = f.store.listAuditLogs(f.project.id, 100).find((log) =>
        log.action === 'cost.reservation_release' && log.metadataJson.includes(first.reservationId!))
      expect(audit).toBeTruthy()
      expect(audit!.metadataJson).toContain('"confirmedNotCharged":true')
      expect(audit!.metadataJson).toContain('"previousStatus":"expired"')

      // 迟到的真实凭证仍可补结算（释放不丢失对账路径）
      const late = recordActualCost(f.store, {
        ...f.receiptBase(first.reservationId!, 'late-after-release'), amount: 0.8, currency: 'USD'
      })
      expect(late).toMatchObject({ amountUsd: 0.8 })
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('settled')
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(0.8)
    } finally {
      f.store.close()
    }
  })

  it('释放后重新预占：同一业务键得到新的一行，旧的保留为已释放', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-retry')
      f.expire(first.reservationId!)
      releaseReservation(f.store, first.reservationId!, '核实未扣费', 'user', { confirmNotCharged: true })
      const second = f.reserve('shot-retry')
      expect(second).toMatchObject({ allowed: true, reservationReused: false })
      expect(second.reservationId).not.toBe(first.reservationId)
      expect(f.rowsOf('shot-retry').map((row) => row.status)).toEqual(['reserved', 'released'])
      expect(pendingProductionUsd(f.store, { projectId: f.project.id }, 'day')).toBe(2)
    } finally {
      f.store.close()
    }
  })

  it('已绑定凭证的过期预占不能按「未扣费」释放：只能按实际金额结算', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-bound-receipt')
      recordActualCost(f.store, {
        ...f.receiptBase(first.reservationId!, 'rcpt-bound'), amount: null, currency: undefined, reason: '金额未知'
      })
      f.expire(first.reservationId!)
      expect(() => releaseReservation(f.store, first.reservationId!, '声称未扣费', 'user', { confirmNotCharged: true }))
        .toThrow(/凭证/)
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('expired')
      // 同一业务键依旧不能重新预占
      expect(f.reserve('shot-bound-receipt').allowed).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('供应商视角：模拟「调用成功但金额未知 → TTL 过期 → 重新提交」，供应商只被调用一次', () => {
    const f = setupFixture()
    try {
      let vendorCalls = 0
      const submit = (operationKey: string): string => {
        // 宿主的调用约定：只有护栏放行且不是幂等命中，才调用供应商
        const decision = f.reserve(operationKey)
        if (!decision.allowed || decision.reservationReused) return decision.reason
        vendorCalls += 1
        recordActualCost(f.store, {
          ...f.receiptBase(decision.reservationId!, `rcpt-${vendorCalls}`),
          amount: null, currency: undefined, reason: '生成成功但回执未提供实际金额'
        })
        return 'called'
      }
      expect(submit('shot-vendor')).toBe('called')
      f.expire(f.rowsOf('shot-vendor')[0].id)
      expect(submit('shot-vendor')).not.toBe('called')
      expect(vendorCalls).toBe(1)
      expect(f.rowsOf('shot-vendor').map((row) => row.status)).toEqual(['expired'])
    } finally {
      f.store.close()
    }
  })

  it('已绑定凭证的预占在过期前也不能释放：带不带确认标志都只能按实际金额结算', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-bound-before-expiry')
      const pendingReceipt = f.receiptBase(first.reservationId!, 'rcpt-bound-early')
      recordActualCost(f.store, { ...pendingReceipt, amount: null, currency: undefined, reason: '回执未提供实际金额' })
      // 供应商已经回执：预占仍是 reserved，金额未知
      expect(f.store.getProductionReservation(first.reservationId!)).toMatchObject({
        status: 'reserved', receiptId: expect.any(String)
      })
      // 人工核销被拒——费用面板的「人工核销（释放）」走的就是这一条
      expect(() => f.store.releaseReservation(first.reservationId!, '人工核销')).toThrow(/已绑定真实凭证/)
      expect(() => releaseReservation(f.store, first.reservationId!, '声称未扣费', 'user', { confirmNotCharged: true }))
        .toThrow(/已绑定真实凭证/)
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('reserved')

      // 同一业务键没有第二笔预占：只有幂等命中，宿主据此不再调用供应商
      const again = f.reserve('shot-bound-before-expiry')
      expect(again).toMatchObject({ allowed: true, reservationReused: true, reservationId: first.reservationId })
      expect(f.rowsOf('shot-bound-before-expiry')).toHaveLength(1)

      // 唯一的出路是结算：补录金额后同一业务键禁止重复提交
      recordActualCost(f.store, { ...pendingReceipt, amount: 1.1, currency: 'USD', reason: '账单已出' })
      expect(f.store.getProductionReservation(first.reservationId!)?.status).toBe('settled')
      expect(f.reserve('shot-bound-before-expiry').allowed).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('人工确认未扣费并释放之后，供应商迟到的凭证金额未知：撤回释放、重新待对账，供应商不会被调第二次', () => {
    const f = setupFixture()
    try {
      let vendorCalls = 0
      const submit = (operationKey: string): string => {
        const decision = f.reserve(operationKey)
        if (!decision.allowed || decision.reservationReused) return decision.reason
        vendorCalls += 1
        return 'called'
      }
      expect(submit('shot-late-unknown')).toBe('called')
      const reservationId = f.rowsOf('shot-late-unknown')[0]!.id
      // 调用发出去后结果迟迟未回，TTL 过期；人工向供应商核实后确认「未执行、未扣费」并释放
      f.expire(reservationId)
      releaseReservation(f.store, reservationId, '已向供应商核实：该调用未执行、未扣费', 'user', { confirmNotCharged: true })
      expect(f.store.getProductionReservation(reservationId)?.status).toBe('released')

      // 供应商其实执行了，回执来晚了，而且没有可核验的金额
      const lateReceipt = f.receiptBase(reservationId, 'late-unknown-after-release')
      const entry = recordActualCost(f.store, {
        ...lateReceipt, amount: null, currency: undefined, reason: '迟到回执未提供实际金额'
      })
      expect(entry).toMatchObject({ amountUsd: null, reservationId })
      // 「已释放」是人工宣称未扣费；迟到的凭证推翻了它：预占撤回释放，回到待对账
      expect(f.store.getProductionReservation(reservationId)).toMatchObject({ status: 'expired', receiptId: entry.id })
      const reopenedAudit = f.store.listAuditLogs(f.project.id, 100).find((log) =>
        log.action === 'cost.reservation_receipt_pending' && log.metadataJson.includes(reservationId))
      expect(reopenedAudit?.metadataJson).toContain('"previousStatus":"released"')
      expect(reopenedAudit?.metadataJson).toContain('"releaseRevoked":true')
      // 不能再按「未扣费」释放：已经绑定了凭证，只能按实际金额结算
      expect(() => releaseReservation(f.store, reservationId, '再次声称未扣费', 'user', { confirmNotCharged: true }))
        .toThrow(/凭证/)

      // 同一业务键不能重新预占：没有第二笔预占，供应商没有被调第二次
      expect(submit('shot-late-unknown')).not.toBe('called')
      expect(vendorCalls).toBe(1)
      expect(f.rowsOf('shot-late-unknown')).toHaveLength(1)

      // 出路只有一条：按实际金额结算。账单出来之后结清，同一业务键照样禁止重复提交
      const settled = recordActualCost(f.store, { ...lateReceipt, amount: 0.6, currency: 'USD', reason: '账单已出' })
      expect(settled).toMatchObject({ id: entry.id, amountUsd: 0.6 })
      expect(f.store.getProductionReservation(reservationId)?.status).toBe('settled')
      expect(f.reserve('shot-late-unknown').allowed).toBe(false)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(0.6)
    } finally {
      f.store.close()
    }
  })

  it('修复之前留下的「已释放却绑定了金额未知凭证」的旧记录：护栏同样拦住同一业务键的重新预占', () => {
    const f = setupFixture()
    try {
      const first = f.reserve('shot-legacy-released')
      f.expire(first.reservationId!)
      releaseReservation(f.store, first.reservationId!, '核实未扣费', 'user', { confirmNotCharged: true })
      recordActualCost(f.store, {
        ...f.receiptBase(first.reservationId!, 'legacy-late'), amount: null, currency: undefined, reason: '金额未知'
      })
      // 直接改库，复现修复前的数据形态：状态停在 released，凭证已绑定
      f.store.db.prepare("UPDATE production_cost_reservations SET status = 'released' WHERE id = ?").run(first.reservationId!)
      expect(f.store.getProductionReservation(first.reservationId!)).toMatchObject({
        status: 'released', receiptId: expect.any(String)
      })

      const retry = f.reserve('shot-legacy-released')
      expect(retry).toMatchObject({
        allowed: false, reservationId: first.reservationId, reservationStatus: 'released', reservationReused: false
      })
      expect(retry.reason).toMatch(/凭证/)
      expect(f.rowsOf('shot-legacy-released')).toHaveLength(1)
    } finally {
      f.store.close()
    }
  })
})
