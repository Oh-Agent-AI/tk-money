/**
 * 审查修正（真机实测：管家常驻会话隔日 @ 即 invalid_or_expired_credential）：
 * 常驻驱动不会重建，ADE MCP 令牌只在驱动构建时签发（滑动 TTL + 硬寿命上限）。
 * 空闲超过滑动 TTL 后，活驱动手里的令牌已死，后续工具调用全部 401。
 * ensureSession 在临近失效时关闭活驱动重建（DSH/ACP 按原生会话续接，对话上下文不丢）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(readonly driverOptions: SessionDriverOptions) {}

  get sessionId(): string {
    return 'native-1'
  }
  get isClosed(): boolean {
    return this.closed
  }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    return { stopReason: 'end_turn', text: '默认回复' }
  }
  close(): void {
    this.closed = true
  }
  async waitForExit(): Promise<void> {}
}

describe('常驻会话的 ADE MCP 令牌轮换（审查修正）', () => {
  it('空闲超过滑动 TTL 后的下一次发送会重建驱动并重签令牌；滑动期内复用不重建', async () => {
    let clock = 1_700_000_000_000
    const dir = mkdtempSync(join(tmpdir(), 'agent-token-rot-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    const drivers: FakeDriver[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      now: () => clock,
      mcpTokenTtlMs: 300,
      createSession: (opts) => {
        const driver = new FakeDriver(opts)
        drivers.push(driver)
        return driver
      }
    })
    try {
      const session = await service.open({
        projectId: store.createProject({ name: '令牌轮换', category: '童鞋' }).id,
        agentRole: 'coordinator'
      })
      await service.send(session.id, '第一条：构建驱动并签发令牌')
      expect(drivers.length).toBe(1)
      await service.send(session.id, '第二条：滑动期内复用，不重建')
      expect(drivers.length).toBe(1)

      // 空闲 1 小时：滑动 TTL（300ms）早已耗尽，活驱动手里的令牌已死
      clock += 60 * 60_000
      await service.send(session.id, '第三条：应重建驱动并重签令牌')
      expect(drivers.length).toBe(2)

      await service.send(session.id, '第四条：重建后的滑动期内继续复用')
      expect(drivers.length).toBe(2)
    } finally {
      service.closeAll()
      store.close()
    }
  })
})
