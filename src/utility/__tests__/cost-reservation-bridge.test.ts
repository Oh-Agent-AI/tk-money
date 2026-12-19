import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { StoryboardBlueprint, ToolSpec } from '../../shared/contracts'
import { setProductionBudget } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runFastCloneReplication } from '../replication/four-a-bridge'
import { attachLocalProcessStopEvidence } from '../agent-session/stop-result'
import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

let tempRoot = ''
let sampleVideoPath = ''
let dataDir = ''
let benchmarkSeq = 0

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-reservation-bridge-'))
  dataDir = join(tempRoot, 'data')
  sampleVideoPath = join(tempRoot, 'mock_mmx_output.mp4')
  await execFileAsync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=#1e293b:s=360x640:r=24:d=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', sampleVideoPath
  ], { timeout: 30_000, windowsHide: true })
})

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

function setupBridge(options: { mockImplementedTool: boolean }) {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'MiniMax 预占生命周期', category: '推广' })
  setProductionBudget(store, { projectId: project.id, dailyUsd: 10, monthlyUsd: 50 })
  const task = store.createTask({
    projectId: project.id, taskType: 'general', agentRole: 'creative', title: 'MiniMax 镜头'
  })
  const tool: ToolSpec = { ...getToolSpec('i2v_slot_generate')!, status: 'implemented' }
  const guardrails = new GuardrailEngine(
    store,
    (name) => name === 'i2v_slot_generate' && options.mockImplementedTool ? tool : getToolSpec(name)
  )
  const benchmarkId = `bm_reservation_mock_${++benchmarkSeq}`
  const blueprint: StoryboardBlueprint = {
    benchmarkId,
    mode: 'fast',
    videoMeta: { durationSec: 1, width: 360, height: 640, fps: 24, hasAudio: false },
    shots: [{
      shotId: 'S01', index: 0, startSec: 0, endSec: 1, durationSec: 1,
      role: 'hook', slotType: 'ai_generated', visualDesc: '产品主体在光下旋转',
      scriptLine: '解压玩具', camera: 'static', transition: 'hard_cut',
      keyframePath: null, boundAssetId: null, boundAssetPath: null, annotationNote: null
    }],
    visualLock: { mustKeep: ['瓶身形状'], mustNot: [], postOnly: [] },
    hookSummary: '测试', pacingNotes: '测试'
  }
  store.createBenchmark({
    id: benchmarkId,
    projectId: project.id,
    platform: 'tiktok',
    sourceUrl: 'mock://mmx-reservation-test',
    title: 'MiniMax 预占四路径测试',
    cloneMode: 'fast',
    blueprintJson: JSON.stringify(blueprint),
    visualLockJson: JSON.stringify(blueprint.visualLock)
  })
  const input = {
    projectId: project.id, benchmarkId, taskId: task.id,
    enableAiMediaGen: true, mediaRuntimeId: 'cli_mmx' as const, exportTarget: 'ffmpeg' as const
  }
  const mmxCharge = { maxUsd: 1.5, capEvidenceRef: 'mock-provider-cap', ttlMs: 24 * 60 * 60 * 1000 }
  return { store, project, task, guardrails, input, mmxCharge }
}

function successGenerator(metadata: Record<string, unknown> | null) {
  return (async (request: { outPath: string }) => {
    mkdirSync(dirname(request.outPath), { recursive: true })
    copyFileSync(sampleVideoPath, request.outPath)
    return { outPath: request.outPath, rawOutput: 'mock-mmx-success', metadata, durationMs: 10 }
  }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
}

describe('four-a-bridge 预占生命周期（mock generator，不调用真实网络）', () => {
  it('成功且回执金额已知：凭证按实际 USD 结算，预占不再按 max 占用，任务成本按实际增加', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    try {
      const result = await runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge,
        mmxGeneratorOverride: successGenerator({ costUsd: 0.75, model: 'mock-minimax' })
      })
      expect(result.mp4Path).toBeTruthy()
      const reservations = f.store.listProductionReservations(f.project.id)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]).toMatchObject({
        status: 'settled', provider: 'MiniMax', maxUsd: 1.5,
        receipt: { amountUsd: 0.75, evidenceRef: `mmx:${reservations[0].id}` }
      })
      // 业务键是稳定的 project/task/provider/shot/内容哈希，不是 runId/runTag
      expect(reservations[0].operationKey).toContain(f.project.id)
      expect(reservations[0].operationKey).toContain(f.task.id)
      expect(reservations[0].operationKey).toContain('S01')
      expect(reservations[0].operationKey).toMatch(/[0-9a-f]{64}/)
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(0)
      expect(f.store.getDailySpend({ projectId: f.project.id })).toBe(0.75)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0.75)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some((log) => log.action === 'cost.reservation_settle')).toBe(true)
      expect(audits.some((log) => log.action === 'cost.reservation_idempotency_risk')).toBe(true)
      expect(audits.some((log) => log.action === 'cost.reservation_exceeded')).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('成功但无法获知实际金额：保持 reserved 待对账（绑定未知金额凭证），不静默释放；同输入重试不再调用供应商', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    try {
      let attempts = 0
      const unknownGenerator = (async (request: { outPath: string }) => {
        attempts += 1
        mkdirSync(dirname(request.outPath), { recursive: true })
        copyFileSync(sampleVideoPath, request.outPath)
        return { outPath: request.outPath, rawOutput: 'mock-mmx-success', metadata: null, durationMs: 10 }
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      const result = await runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: unknownGenerator
      })
      expect(result.mp4Path).toBeTruthy()
      expect(attempts).toBe(1)
      const reservations = f.store.listProductionReservations(f.project.id)
      expect(reservations).toHaveLength(1)
      expect(reservations[0]).toMatchObject({
        status: 'reserved', maxUsd: 1.5,
        receipt: { amountUsd: null, evidenceRef: `mmx:${reservations[0].id}` }
      })
      expect(reservations[0].receiptId).toBeTruthy()
      expect(reservations[0].resolvedAt).toBeNull()
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(1.5)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some((log) => log.action === 'cost.reservation_receipt_pending')).toBe(true)
      expect(audits.some((log) => log.action === 'cost.reservation_release')).toBe(false)

      // 同一业务输入重试：稳定 operationKey 命中同一预占；已有凭证时阻断，不重复扣费也不新增行。
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: unknownGenerator
      })).rejects.toThrow(/已有绑定凭证的预占/)
      expect(attempts).toBe(1)
      expect(f.store.listProductionReservations(f.project.id)).toHaveLength(1)
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(1.5)
    } finally {
      f.store.close()
    }
  })

  it('成功但金额未知，预占 TTL 过期后同一输入重试：过期不等于没执行，不重新预占、不再调用供应商，先对账', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    try {
      let attempts = 0
      const unknownGenerator = (async (request: { outPath: string }) => {
        attempts += 1
        mkdirSync(dirname(request.outPath), { recursive: true })
        copyFileSync(sampleVideoPath, request.outPath)
        return { outPath: request.outPath, rawOutput: 'mock-mmx-success', metadata: null, durationMs: 10 }
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      await runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: unknownGenerator
      })
      expect(attempts).toBe(1)
      const first = f.store.listProductionReservations(f.project.id)[0]

      // 模拟 TTL 到期：只转 expired 待对账，记录与凭证都保留
      f.store.db.prepare('UPDATE production_cost_reservations SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), first.id)
      expect(f.store.getProductionReservation(first.id)?.status).toBe('expired')
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(0)

      // 同一业务输入重试：供应商可能已经执行并扣费，不能当作新请求再调一次
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: unknownGenerator
      })).rejects.toThrow(/已过期且凭证金额未知/)
      expect(attempts).toBe(1)
      const rows = f.store.listProductionReservations(f.project.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: first.id, status: 'expired', receipt: { amountUsd: null } })
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some((log) => log.action === 'cost.reservation_expire')).toBe(true)
      // 只发生过一笔预占，也就只有一次供应商调用
      expect(audits.filter((log) => log.action === 'cost.reserve')).toHaveLength(1)
    } finally {
      f.store.close()
    }
  })

  it('明确失败：释放预占且预算恢复，记释放审计，按原降级路径继续导出', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    try {
      let attempts = 0
      const rejectingGenerator = (async () => {
        attempts += 1
        throw Object.assign(new Error('provider rejected prompt'), { code: 'PROVIDER_REJECTED' })
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      const result = await runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: rejectingGenerator
      })
      expect(attempts).toBe(1)
      expect(result.mp4Path).toBeTruthy()
      expect(result.placeholderShotIds).toContain('S01')
      expect(result.warnings.some((warning) => warning.includes('视频生成失败'))).toBe(true)
      const reservation = f.store.listProductionReservations(f.project.id)[0]
      expect(reservation).toMatchObject({
        status: 'released', resolvedAt: expect.any(String), receiptId: null
      })
      expect(reservation.releaseReason).toContain('供应商明确拒绝')
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(0)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
      expect(f.store.getMonthlySpend({ projectId: f.project.id })).toBe(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some((log) => log.action === 'cost.reservation_release')).toBe(true)
      expect(audits.some((log) => log.action === 'cost.reservation_outcome_unknown')).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('取消：释放预占并重新抛出取消错误；不遗留活跃占用', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    const controller = new AbortController()
    try {
      let attempts = 0
      const cancellingGenerator = (async () => {
        attempts += 1
        controller.abort()
        throw Object.assign(new Error('cancelled by user'), { name: 'AbortError' })
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: cancellingGenerator,
        signal: controller.signal
      })).rejects.toThrow(/cancelled by user/)
      expect(attempts).toBe(1)
      const reservation = f.store.listProductionReservations(f.project.id)[0]
      expect(reservation).toMatchObject({ status: 'released', receiptId: null })
      expect(reservation.releaseReason).toContain('取消')
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(0)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      expect(audits.some((log) => log.action === 'cost.reservation_release')).toBe(true)
    } finally {
      f.store.close()
    }
  })

  it('取消但停止未确认/付费请求可能在途：不释放预占，保持 reserved 待对账并上抛取消错误', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    const controller = new AbortController()
    try {
      const pendingPaidGenerator = (async () => {
        controller.abort()
        attachLocalProcessStopEvidence(controller.signal, {
          started: true,
          processExited: true,
          paidRequestInFlight: true,
          detail: 'MiniMax 进程树已退出，但付费媒体请求可能仍在途'
        })
        throw Object.assign(new Error('cancelled after paid request sent'), { name: 'AbortError' })
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: pendingPaidGenerator,
        signal: controller.signal
      })).rejects.toThrow(/cancelled after paid request sent/)
      const reservation = f.store.listProductionReservations(f.project.id)[0]
      expect(reservation).toMatchObject({ status: 'reserved', receiptId: null, resolvedAt: null })
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(1.5)
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      const unknown = audits.find((log) => log.action === 'cost.reservation_outcome_unknown')
      expect(unknown).toBeTruthy()
      expect(unknown!.metadataJson).toContain('"stopUnconfirmed":true')
      expect(audits.some((log) => log.action === 'cost.reservation_release')).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('超时/结果未知：不释放预占，保持 reserved 并写 outcome_unknown 审计，可从待对账列表看到', async () => {
    const f = setupBridge({ mockImplementedTool: true })
    try {
      const timingOutGenerator = (async () => {
        throw Object.assign(new Error('provider request timed out'), { code: 'ETIMEDOUT', name: 'TimeoutError' })
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      const result = await runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: f.mmxCharge, mmxGeneratorOverride: timingOutGenerator
      })
      expect(result.mp4Path).toBeTruthy()
      expect(result.warnings.some((warning) => warning.includes('保持待对账'))).toBe(true)
      const reservation = f.store.listProductionReservations(f.project.id)[0]
      expect(reservation).toMatchObject({ status: 'reserved', receiptId: null, resolvedAt: null })
      expect(f.store.pendingProductionUsd({ projectId: f.project.id }, 'day')).toBe(1.5)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      const unknown = audits.find((log) => log.action === 'cost.reservation_outcome_unknown')
      expect(unknown).toBeTruthy()
      expect(unknown!.decision).toBe('needs_you')
      expect(unknown!.metadataJson).toContain('"timedOut":true')
      expect(audits.some((log) => log.action === 'cost.reservation_release')).toBe(false)
      // 超时后仍未产生实际花费；预占等待迟到回执或 TTL 过期
      expect(f.store.getTask(f.task.id)?.actualCostUsd).toBe(0)
    } finally {
      f.store.close()
    }
  })

  it('真实 MiniMax 路径仍阻断：始终 maxUsd:null（不伪造额度），不产生预占、不调用 generator', async () => {
    const f = setupBridge({ mockImplementedTool: false })
    try {
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input
      })).rejects.toThrow(/付费生成已暂停/)
      expect(f.store.listProductionReservations(f.project.id)).toHaveLength(0)
      const audits = f.store.listAuditLogs(f.project.id, 200)
      const guardrailAudit = audits.find((log) => log.action === 'guardrail:i2v_slot_generate')
      expect(guardrailAudit).toBeTruthy()
      expect(guardrailAudit!.reason).toContain('费用上限')
      expect(guardrailAudit!.metadataJson).toContain('"maxCostUsd":null')

      // 即使注入 mock generator，只有显式提供测试额度才走预占；maxUsd:null 仍阻断且无新预占
      let calls = 0
      const shouldNotRun = (async () => {
        calls += 1
        throw new Error('should not be called')
      }) as unknown as Parameters<typeof runFastCloneReplication>[0]['mmxGeneratorOverride']
      await expect(runFastCloneReplication({
        store: f.store, guardrails: f.guardrails, dataDir, input: f.input,
        mmxCharge: { maxUsd: null, capEvidenceRef: 'untrusted', ttlMs: 60000 },
        mmxGeneratorOverride: shouldNotRun
      })).rejects.toThrow(/付费生成已暂停/)
      expect(calls).toBe(0)
      expect(f.store.listProductionReservations(f.project.id)).toHaveLength(0)
    } finally {
      f.store.close()
    }
  })
})
