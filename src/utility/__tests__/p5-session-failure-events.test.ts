import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(promptImpl: (options: AgentPromptOptions) => Promise<AgentPromptResult>) {
  const dir = mkdtempSync(join(tmpdir(), 'p5-obs-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  let driverOptions: SessionDriverOptions | null = null
  const handle: AgentSessionHandle = {
    capabilities: { streams: true, structuredOutput: false },
    sessionId: 'native-p5',
    isClosed: false,
    async start() { return { sessionId: 'native-p5' } },
    async prompt(_text, options = {}) { return promptImpl(options) },
    close() {},
    async waitForExit() {}
  }
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (options) => {
      driverOptions = options
      return handle
    }
  })
  cleanups.push(() => { service.closeAll(); store.close() })
  const projectId = store.createProject({ name: 'P5 可观测', category: '玩具' }).id
  return { dir, store, service, projectId, emit: (ev: Parameters<NonNullable<SessionDriverOptions['onEvent']>>[0]) => driverOptions?.onEvent?.(ev) }
}

describe('P5 会话失败可观测（复用 error 事件 + 单次 engine_failure 审计）', () => {
  it('回合抛出的失败在收口处写一次 engine.failure 审计，用户取消不写审计', async () => {
    const { store, service, projectId } = setup(async () => {
      throw new Error('HTTP 429 Too Many Requests, retry after 30s')
    })
    const session = await service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot' })
    await expect(service.send(session.id, 'hi')).rejects.toThrow(/429/)
    const audits = store.db.prepare("SELECT action, reason, metadata_json FROM audit_logs WHERE project_id = ? AND action = 'engine.failure'").all(projectId) as Array<{ metadata_json: string; reason: string }>
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0].metadata_json).kind).toBe('rate_limited')

    // 主动取消不走 engine.failure 审计
    const cancelSetup = setup(async (_options) => {
      const err = new Error('cancelled by user')
      err.name = 'AbortError'
      throw err
    })
    const s2 = await cancelSetup.service.open({ projectId: cancelSetup.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot' })
    await cancelSetup.service.send(s2.id, 'hi').catch(() => undefined)
    const cancelAudits = cancelSetup.store.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE project_id = ? AND action = 'engine.failure'").get(cancelSetup.projectId) as { n: number }
    expect(Number(cancelAudits.n)).toBe(0)
  }, 20_000)

  it('驱动 closed/error 事件写入 type=error 记录时附加 failureKind/failure 摘要且不破坏原文', async () => {
    const fx = setup(async () => ({ stopReason: 'end_turn', text: 'ok' }))
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot' })
    fx.emit({ type: 'closed', error: 'Authentication required: token expired for api_key="sk-livekey1234567890"' })
    const rows = fx.store.listAgentSessionEvents(session.id).filter((r) => r.type === 'error') as Array<{ payload: Record<string, unknown> }>
    expect(rows.length).toBeGreaterThanOrEqual(1)
    const p = rows[rows.length - 1].payload
    expect(p.type).toBe('closed')
    expect(p.failureKind).toBe('auth_required')
    expect(JSON.stringify(p.failure)).not.toContain('sk-livekey1234567890')
    // 日志中的 engine_failure 行也脱敏
    const sessionLog = readFileSync(join(fx.dir, 'agent-sessions', session.id, 'session.log'), 'utf8')
    expect(sessionLog).toContain('[engine_failure]')
    expect(sessionLog).not.toContain('sk-livekey1234567890')
  }, 20_000)
})
