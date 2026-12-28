import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AdeStore } from '../src/utility/db/store'
import { AgentSessionService } from '../src/utility/agent-session/service'
import { setTeamWorkMemoryEnabled } from '../src/utility/db/team-contexts'
import { ensureSessionAdapterVerified } from '../src/utility/agent-session/session-adapter-verification'
import { runStructuredCli } from '../src/utility/runtime/cli-runner'
import { z } from 'zod'

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

describe('AIE 0.7.1 ZCode 真机最小验收（本机 zcode app-server）', () => {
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

  it('真机持久会话跨进程续接保留记忆，活动回合可取消', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-zcode-resume-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'business.sqlite')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const modelSelection = { providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' }
    const options = { dataDir: dir, mcpEnabled: false, zcodeModelSelection: modelSelection } as const

    const store1 = new AdeStore(dbPath, dir)
    const service1 = new AgentSessionService(store1, options)
    let projectId = ''
    try {
      projectId = store1.createProject({ name: 'ZCode 持久会话', category: 'SaaS', projectDir: workDir } as Parameters<AdeStore['createProject']>[0]).id
      store1.updateAppSettings({ agentAutoName: false })
      setTeamWorkMemoryEnabled(store1, projectId, true)
      const verified = await ensureSessionAdapterVerified({ service: service1, store: store1, runtimeId: 'cli_zcode' })
      expect(verified.status).toBe('verified')
      expect(service1.resolveSessionPersistence({ projectId, runtimeId: 'cli_zcode', purpose: 'interactive' })).toBe('persistent')
      const opened = await service1.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_zcode', surface: 'bot' })
      expect(opened.nativeSessionId).toMatch(/^sess_/)
      const first = await service1.send(opened.id, '记住代号 ZX-77，然后只回复 OK 两个字母。')
      console.log('[AIE-ZCODE-PERSIST-FIRST]', JSON.stringify({ native: opened.nativeSessionId, text: first.text.slice(0, 80) }))
      expect(first.text.trim().length).toBeGreaterThan(0)
    } finally {
      await service1.closeAllAndWait(10_000)
      store1.close()
    }

    const store2 = new AdeStore(dbPath, dir)
    const service2 = new AgentSessionService(store2, options)
    try {
      const resumed = await service2.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_zcode', surface: 'bot' })
      console.log('[AIE-ZCODE-PERSIST-RESUME]', JSON.stringify({ id: resumed.id, native: resumed.nativeSessionId }))
      const recall = await service2.send(resumed.id, '刚才让你记住的代号是什么？只回答代号。')
      console.log('[AIE-ZCODE-PERSIST-RECALL]', JSON.stringify({ text: recall.text.slice(0, 120), stopReason: recall.stopReason }))
      expect(recall.text).toContain('ZX-77')

      const sending = service2.send(resumed.id, '请从 1 数到 500，每个数字单独一行，不要省略任何数字。', { timeoutMs: 60_000 })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(service2.cancelTurn(resumed.id)).toBe(true)
      const cancelled = await sending
      console.log('[AIE-ZCODE-CANCEL]', JSON.stringify({ stopReason: cancelled.stopReason, textLen: cancelled.text.length }))
      expect(cancelled.stopReason).toBe('cancelled')
      const after = await service2.send(resumed.id, '只回复 OK 两个字母。')
      expect(after.text.trim().length).toBeGreaterThan(0)
    } finally {
      await service2.closeAllAndWait(10_000)
      store2.close()
    }
  }, 180_000)

  it('一次性结构化调用经 AIE ZCode 通道返回通过 Zod 校验的 JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aie-zcode-oneshot-'))
    tempDirs.push(dir)
    const result = await runStructuredCli({
      runtimeId: 'cli_zcode',
      prompt: '请只返回一个 JSON 对象：{"ok": true}，不要任何其他文字。',
      jsonSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false
      },
      zodSchema: z.object({ ok: z.boolean() }),
      workDir: dir,
      logPath: join(dir, 'run.log'),
      modelOverride: 'deepseek/deepseek-flash',
      timeoutMs: 45_000
    })
    console.log('[AIE-ZCODE-ONESHOT]', JSON.stringify({ data: result.data, modelUsed: result.modelUsed }))
    expect(result.data.ok).toBe(true)
  }, 60_000)
})
