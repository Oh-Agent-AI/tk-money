import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ZCodeAppServerSession } from '../src/utility/agent-session/zcode-app-server-session'

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function makeOpts(dir: string, logName: string, extra: Record<string, unknown> = {}) {
  return {
    runtimeId: 'cli_zcode' as const,
    workDir: dir,
    logPath: join(dir, logName),
    // 本机 ZCode Provider Registry 实测可用模型（默认 GLM-5.4 在该账号未配置）
    modelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' },
    ...extra
  }
}

describe('ZCode 0.18.4 app-server 真机最小往返（真实回合落盘 → 跨进程 resume → session/stop 取消 → 回退 create → closeSession）', () => {
  it('完整生命周期协议实测', async () => {
    const results: Record<string, unknown> = {}
    const dir = mkdtempSync(join(tmpdir(), 'p4-zcode-live-'))
    tempDirs.push(dir)

    const s1 = new ZCodeAppServerSession(makeOpts(dir, 's1.log'))
    const started1 = await s1.start()
    expect(started1.sessionId).toMatch(/^sess_/)
    expect(s1.supportsTurnCancel).toBe(true)

    // 步骤 1：真实模型 prompt 回合（同时让会话记录持久化到 ZCode sessionStore）
    const t0 = Date.now()
    const first = await s1.prompt('请只回复 OK 两个字母，不要调用任何工具。', { timeoutMs: 45_000 })
    results.step1FirstPrompt = { sessionId: started1.sessionId, elapsedMs: Date.now() - t0, stopReason: first.stopReason, text: first.text.slice(0, 80) }
    console.log('[P4-ZCODE-LIVE step1]', JSON.stringify(results.step1FirstPrompt))
    expect(first.text.trim().length).toBeGreaterThan(0)

    // 步骤 2：本地回收 s1 进程（不发 session/close），随后由新进程 s2 续接同一 nativeSessionId
    s1.close()
    const s1Exited = await s1.waitForExitConfirmed(5_000)
    expect(s1Exited).toBe(true)

    const s2 = new ZCodeAppServerSession(makeOpts(dir, 's2.log', { sessionPersistence: 'persistent', resumeSessionId: started1.sessionId }))
    const started2 = await s2.start()
    const log2 = readFileSync(join(dir, 's2.log'), 'utf-8')
    results.step2Resume = { started: started2, fellBack: log2.includes('falling back to session/create') }
    console.log('[P4-ZCODE-LIVE step2]', JSON.stringify(results.step2Resume))
    expect(started2.sessionId).toBe(started1.sessionId)
    expect(log2).not.toContain('falling back to session/create')

    // 步骤 3：活动回合中 abort → 驱动发送真实 session/stop 并核对诊断
    const controller = new AbortController()
    const abortTimer = setTimeout(() => controller.abort(), 500)
    let cancelResult: Record<string, unknown>
    try {
      const r = await s2.prompt('请从 1 数到 500，每个数字单独一行，不要省略任何数字。', {
        signal: controller.signal,
        timeoutMs: 30_000
      })
      cancelResult = { unexpectedCompleted: r.stopReason, textLen: r.text.length, diagnostic: s2.getStopDiagnostic() }
    } catch (err) {
      cancelResult = {
        aborted: controller.signal.aborted,
        errorName: err instanceof Error ? err.name : typeof err,
        message: err instanceof Error ? err.message.slice(0, 200) : String(err),
        diagnostic: s2.getStopDiagnostic()
      }
    } finally {
      clearTimeout(abortTimer)
    }
    results.step3CancelInFlight = cancelResult
    console.log('[P4-ZCODE-LIVE step3]', JSON.stringify(cancelResult))
    expect(controller.signal.aborted).toBe(true)
    expect(s2.getStopDiagnostic()).toMatchObject({ outcome: 'cancelled', confirmed: true, scope: 'root_turn' })

    // 步骤 4：不存在的 nativeSessionId 回退 session/create
    const missingId = `sess_p4_missing_${Date.now()}`
    const s3 = new ZCodeAppServerSession(makeOpts(dir, 's3.log', { sessionPersistence: 'persistent', resumeSessionId: missingId }))
    const started3 = await s3.start()
    results.step4ResumeMissingFallback = { requested: missingId, started: started3 }
    expect(started3.sessionId).toBeTruthy()
    expect(started3.sessionId).not.toBe(missingId)
    expect(readFileSync(join(dir, 's3.log'), 'utf-8')).toContain('falling back to session/create')

    const closed3 = await s3.closeSession({ timeoutMs: 8_000 })
    const closed2 = await s2.closeSession({ timeoutMs: 8_000 })
    results.step5CloseSession = { s2: closed2, s3: closed3 }
    console.log('[P4-ZCODE-LIVE step5]', JSON.stringify(results.step5CloseSession))

    expect(closed2.confirmed).toBe(true)
    expect(closed3.confirmed).toBe(true)
  }, 150_000)
})

describe('ZCode service.verifyAdapter 真机零提示词握手（主路径）', () => {
  it('真实 zcode app-server 经统一 verifyAdapter 零 prompt 握手 + closeSession + 进程退出 verified', async () => {
    const { AgentSessionService } = await import('../src/utility/agent-session/service')
    const { AdeStore } = await import('../src/utility/db/store')
    const dir = mkdtempSync(join(tmpdir(), 'p4-zcode-verify-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: true,
      cliResumeModelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' }
    })
    try {
      const probe = await service.verifyAdapter('cli_zcode', { timeoutMs: 60_000 })
      console.log('[P4-ZCODE-VERIFY]', JSON.stringify({
        ok: probe.ok, outcome: probe.outcome, sessionId: probe.sessionId, mcpAttached: probe.mcpAttached,
        adapterVersion: probe.adapterVersion, closed: probe.closed, processExited: probe.processExited,
        steps: probe.steps, reason: probe.reason
      }, null, 2))
      expect(probe.outcome).toBe('verified')
      expect(probe.steps.map((s) => s.step)).toEqual(['passport', 'start', 'close', 'process_exit'])
    } finally {
      await service.closeAllAndWait(3_000)
      store.close()
    }
  }, 90_000)
})
