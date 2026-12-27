import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AdeStore } from '../db/store'
import { runStructuredCli, getRuntimeRealRuns, resetRuntimeRealRunsForTests } from '../runtime/cli-runner'
import { recordRuntimeRealRunFailure } from '../runtime/real-run-registry'
import { z } from 'zod'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  resetRuntimeRealRunsForTests()
})

function makeSessionHarness(promptImpl: (options: AgentPromptOptions) => Promise<AgentPromptResult>) {
  const dir = mkdtempSync(join(tmpdir(), 'p5-real-run-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const handle: AgentSessionHandle = {
    capabilities: { streams: true, structuredOutput: false },
    sessionId: 'native-real-run',
    isClosed: false,
    async start() { return { sessionId: 'native-real-run' } },
    async prompt(_text, options = {}) { return promptImpl(options) },
    close() {},
    async waitForExit() {}
  }
  const service = new AgentSessionService(store, { dataDir: dir, createSession: () => handle })
  cleanups.push(() => { service.closeAll(); store.close() })
  const projectId = store.createProject({ name: 'P5 最近失败原因', category: '玩具' }).id
  return { dir, store, service, projectId }
}

describe('P5 最近失败原因写入 lastRealRun（诊断面板/徽标复用字段）', () => {
  it('按 kind 写人话前缀并脱敏换行截断；cancelled 不覆盖旧记录', () => {
    recordRuntimeRealRunFailure('cli_codex', {
      kind: 'quota_exhausted',
      message: 'insufficient_quota: api_key="sk-secret123456789"\nAuthorization: Bearer tok1234567890'
    })
    const rec = getRuntimeRealRuns().get('cli_codex')
    expect(rec?.ok).toBe(false)
    expect(rec?.error).toContain('账号额度耗尽：')
    expect(rec?.error).not.toContain('\n')
    expect(rec?.error).not.toContain('sk-secret123456789')
    expect(rec?.error).not.toContain('tok1234567890')

    recordRuntimeRealRunFailure('cli_codex', { kind: 'cancelled', message: 'cancelled by user' })
    expect(getRuntimeRealRuns().get('cli_codex')?.error).toBe(rec?.error)

    recordRuntimeRealRunFailure('cli_agy', { kind: 'timeout', message: 'x'.repeat(600) })
    expect(getRuntimeRealRuns().get('cli_agy')?.error?.startsWith('调用超时：')).toBe(true)
    expect(getRuntimeRealRuns().get('cli_agy')?.error!.length).toBeLessThan(270)
  })

  it('一次性 runStructuredCli 失败同时写 run.log [engine_failure] 与带人话分类的 lastRealRun', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p5-real-run-cli-'))
    tempDirs.push(dir)
    const script = join(dir, 'quota-fail.cjs')
    const logPath = join(dir, 'run.log')
    writeFileSync(script, `process.stdin.resume(); process.stdin.on('end', () => { console.error('Error: 429 insufficient_quota quota exceeded'); process.exit(1); });`, 'utf-8')

    await expect(
      runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: 'ping',
        jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        zodSchema: z.object({ ok: z.boolean() }),
        workDir: dir,
        logPath,
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
      })
    ).rejects.toBeTruthy()

    const rec = getRuntimeRealRuns().get('cli_codex')
    expect(rec?.ok).toBe(false)
    expect(rec?.error).toContain('账号额度耗尽：')
    expect(rec?.error).not.toContain('\n')
    const log = readFileSync(logPath, 'utf-8')
    expect(log).toContain('[engine_failure]')
    expect(log).toContain('kind=quota_exhausted')
  }, 20_000)

  it('会话 send 失败登记 lastRealRun 与单次审计；随后取消回合不清掉失败原因', async () => {
    let mode: 'fail' | 'abort' = 'fail'
    const { store, service, projectId } = makeSessionHarness(async () => {
      if (mode === 'abort') {
        const err = new Error('cancelled by user')
        err.name = 'AbortError'
        throw err
      }
      throw new Error('HTTP 429 Too Many Requests')
    })
    const session = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot' })
    await expect(service.send(session.id, 'hi')).rejects.toThrow(/429/)
    const afterFail = getRuntimeRealRuns().get('cli_codex')
    expect(afterFail?.ok).toBe(false)
    expect(afterFail?.error?.startsWith('引擎限流：')).toBe(true)

    mode = 'abort'
    const s2 = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot', fresh: true })
    await service.send(s2.id, 'stop').catch(() => undefined)
    expect(getRuntimeRealRuns().get('cli_codex')?.at).toBe(afterFail?.at)
    expect(getRuntimeRealRuns().get('cli_codex')?.error).toBe(afterFail?.error)
  }, 20_000)
})
