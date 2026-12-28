import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AdeStore } from '../src/utility/db/store'
import { AgentSessionService } from '../src/utility/agent-session/service'

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

describe('AIE 0.7.0 ZCode 真机最小验收（本机 zcode app-server）', () => {
  it('verifyAdapter 零 prompt 握手 + 真实回合发送 + closeSession', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-zcode-live-'))
    tempDirs.push(dir)
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      zcodeModelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' }
    })
    try {
      const probe = await service.verifyAdapter('cli_zcode', { timeoutMs: 60_000 })
      console.log('[AIE-ZCODE-VERIFY]', JSON.stringify(probe, null, 2))
      expect(probe.outcome).toBe('verified')

      const project = store.createProject({ name: 'ZCode AIE 真机验收', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0])
      store.updateAppSettings({ agentAutoName: false })
      const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_zcode', surface: 'panel' })
      expect(session.status).toBe('active')
      const sent = await service.send(session.id, '请只回复 OK 两个字母，不要调用任何工具。')
      console.log('[AIE-ZCODE-SEND]', JSON.stringify({ text: sent.text.slice(0, 120), stopReason: sent.stopReason }))
      expect(sent.text.trim().length).toBeGreaterThan(0)
      const close = await service.closeSession(session.id, { timeoutMs: 10_000 })
      console.log('[AIE-ZCODE-CLOSE]', JSON.stringify(close?.stop ?? close))
    } finally {
      await service.closeAllAndWait(10_000)
      store.close()
    }
  }, 150_000)
})
