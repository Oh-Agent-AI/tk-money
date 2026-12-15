import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProductionReservation, ToolSpec } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { setProductionBudget } from '../db/actual-costs'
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
})
