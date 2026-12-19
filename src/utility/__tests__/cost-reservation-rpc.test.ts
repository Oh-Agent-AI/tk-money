import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProductionReservation, ToolSpec } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { recordActualCost, setProductionBudget } from '../db/actual-costs'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createUtilityRuntime } from '../index'
import { getToolSpec } from '../tools/tool-registry'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

describe('成本预占最小运维 RPC', () => {
  it('list / release / settle 通道可用，人工操作写 user 审计并校验必填原因', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-reservation-rpc-'))
    tempDirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const store = runtime.store
      const project = store.createProject({ name: 'RPC 预占项目', category: '推广' })
      setProductionBudget(store, { projectId: project.id, dailyUsd: 20, monthlyUsd: 100 })
      const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
      const guardrails = new GuardrailEngine(
        store, (name) => name === tool.name ? tool : getToolSpec(name)
      )
      const reserve = (operationKey: string): string => {
        const decision = guardrails.reserveProduction({
          projectId: project.id, agentRole: 'coordinator', toolName: tool.name,
          productionCharge: { maxUsd: 1 }
        }, { provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap' })
        expect(decision.allowed).toBe(true)
        return decision.reservationId!
      }
      const releaseId = reserve('rpc-release')
      const settleId = reserve('rpc-settle')

      const listed = await runtime.handleRequest({
        id: '1', method: IPC_CHANNELS.PROJECT_COSTS_RESERVATIONS_LIST,
        params: { projectId: project.id, filter: { status: 'reserved' } }
      })
      expect(listed.ok).toBe(true)
      expect((listed.result as ProductionReservation[]).map((row) => row.id).sort())
        .toEqual([releaseId, settleId].sort())

      const released = await runtime.handleRequest({
        id: '2', method: IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE,
        params: { reservationId: releaseId, reason: '用户核销：确认未调用供应商' }
      })
      expect(released.ok).toBe(true)
      expect(released.result).toMatchObject({
        id: releaseId, status: 'released', releaseReason: '用户核销：确认未调用供应商'
      })
      expect(store.listAuditLogs(project.id, 100).some(
        (log) => log.action === 'cost.reservation_release' && log.actor === 'user'
      )).toBe(true)

      const settled = await runtime.handleRequest({
        id: '3', method: IPC_CHANNELS.PROJECT_COSTS_RESERVATION_SETTLE,
        params: { reservationId: settleId, amountUsd: 0.5, reason: '用户人工结算' }
      })
      expect(settled.ok).toBe(true)
      expect(settled.result).toMatchObject({ id: settleId, status: 'settled' })
      expect(store.getMonthlySpend({ projectId: project.id })).toBe(0.5)
      expect(store.listAuditLogs(project.id, 100).some(
        (log) => log.action === 'cost.reservation_manual_settle' && log.actor === 'user'
      )).toBe(true)

      const missingReason = await runtime.handleRequest({
        id: '4', method: IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE,
        params: { reservationId: settleId, reason: '   ' }
      })
      expect(missingReason.ok).toBe(false)
      expect(missingReason.error).toContain('原因')
    } finally {
      runtime.store.close()
    }
  })

  it('已绑定凭证的预占经 RPC 也不能释放；过期预占只有带明确的 confirmNotCharged 才能释放', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-reservation-rpc-'))
    tempDirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const store = runtime.store
      const project = store.createProject({ name: 'RPC 对账项目', category: '推广' })
      setProductionBudget(store, { projectId: project.id, dailyUsd: 20, monthlyUsd: 100 })
      const tool: ToolSpec = { ...getToolSpec('generic_text_delivery')!, name: 'charged_fixture' }
      const guardrails = new GuardrailEngine(
        store, (name) => name === tool.name ? tool : getToolSpec(name)
      )
      const reserve = (operationKey: string): string => {
        const decision = guardrails.reserveProduction({
          projectId: project.id, agentRole: 'coordinator', toolName: tool.name,
          productionCharge: { maxUsd: 1 }
        }, { provider: '供应商', operationKey, capEvidenceRef: 'fixture-cap' })
        expect(decision.allowed).toBe(true)
        return decision.reservationId!
      }
      const release = (id: string, reservationId: string, extra: Record<string, unknown> = {}) =>
        runtime.handleRequest({
          id, method: IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE,
          params: { reservationId, reason: '人工核销', ...extra }
        })

      // 供应商已回执、金额未知：面板上没有释放入口，绕过界面直接调 RPC 也一样被拒
      const boundId = reserve('rpc-bound')
      recordActualCost(store, {
        projectId: project.id, provider: '供应商', category: 'production', source: 'manual',
        occurredAt: new Date(Date.now() - 1000).toISOString(), evidenceRef: 'rpc-bound-receipt',
        reservationId: boundId, amount: null, currency: undefined, reason: '回执未提供实际金额'
      })
      const refused = await release('1', boundId, { confirmNotCharged: true })
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('已绑定真实凭证')
      expect(store.getProductionReservation(boundId)?.status).toBe('reserved')

      // 过期、没有凭证：不带确认被拒；确认值不是布尔 true 也按未确认处理
      const expiredId = reserve('rpc-expired')
      store.db.prepare('UPDATE production_cost_reservations SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), expiredId)
      const unconfirmed = await release('2', expiredId)
      expect(unconfirmed.ok).toBe(false)
      expect(unconfirmed.error).toContain('过期')
      const bogus = await release('3', expiredId, { confirmNotCharged: 'yes' })
      expect(bogus.ok).toBe(false)
      expect(store.getProductionReservation(expiredId)?.status).toBe('expired')

      // 明确确认「已向供应商核实未执行、未扣费」：释放，并以 user 身份留下确认记录
      const confirmed = await runtime.handleRequest({
        id: '4', method: IPC_CHANNELS.PROJECT_COSTS_RESERVATION_RELEASE,
        params: { reservationId: expiredId, reason: '已向供应商核实：该调用未执行、未扣费', confirmNotCharged: true }
      })
      expect(confirmed.ok).toBe(true)
      expect(confirmed.result).toMatchObject({ id: expiredId, status: 'released' })
      const audit = store.listAuditLogs(project.id, 100).find((log) =>
        log.action === 'cost.reservation_release' && log.metadataJson.includes(expiredId))
      expect(audit).toMatchObject({ actor: 'user' })
      expect(audit!.metadataJson).toContain('"confirmedNotCharged":true')
    } finally {
      runtime.store.close()
    }
  })
})
