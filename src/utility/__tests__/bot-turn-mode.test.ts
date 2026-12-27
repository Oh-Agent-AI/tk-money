import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { predictBotTurnMode } from '../bot/turn-mode'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'

// 管家回合的模式预测（spec 管家动作化 §6.4/§6.5）：纯函数加会话服务的总开关判断，
// 不开真实进程、不碰真实数据目录。

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeService(options: { mcpEnabled?: boolean } = {}): {
  service: AgentSessionService
  store: AdeStore
} {
  const dir = mkdtempSync(join(tmpdir(), 'ade-turn-mode-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const service = new AgentSessionService(store, {
    dataDir: dir,
    ...(options.mcpEnabled !== undefined ? { mcpEnabled: options.mcpEnabled } : {})
  })
  return { service, store }
}

describe('predictBotTurnMode', () => {
  it('不是常驻会话驱动的运行时是一次性调用（claude / gemini / 未知 id）', () => {
    expect(predictBotTurnMode('cli_claude', true)).toBe('oneshot')
    expect(predictBotTurnMode('cli_gemini', false)).toBe('oneshot')
    expect(predictBotTurnMode('not_a_runtime', true)).toBe('oneshot')
  })

  it('常驻驱动但协议通道没有可挂的会话 → 信封模式（挂不上不换通道，spec §8.4）', () => {
    // ZCode 已并入常驻 zcode_app_server，但 toolChannel 为 'none'，与总开关关闭一样走信封模式
    expect(predictBotTurnMode('cli_zcode', true)).toBe('envelope')
    expect(predictBotTurnMode('cli_zcode', false)).toBe('envelope')
    expect(predictBotTurnMode('cli_dsh', false)).toBe('envelope')
    expect(predictBotTurnMode('cli_codex', false)).toBe('envelope')
  })

  it('常驻驱动、通道允许且宿主工具可用 → 动作模式', () => {
    expect(predictBotTurnMode('cli_dsh', true)).toBe('action')
    expect(predictBotTurnMode('cli_codex', true)).toBe('action')
    expect(predictBotTurnMode('cli_mcode', true)).toBe('action')
    expect(predictBotTurnMode('cli_agy', true)).toBe('action')
  })
})

describe('AgentSessionService.hostToolsSupported', () => {
  it('总开关开着时按协议通道回答：ACP 与 Codex 真，resume CLI / 结构化 CLI 假', () => {
    const { service, store } = makeService()
    try {
      expect(service.hostToolsSupported('cli_dsh')).toBe(true)
      expect(service.hostToolsSupported('cli_mcode')).toBe(true)
      expect(service.hostToolsSupported('cli_agy')).toBe(true)
      expect(service.hostToolsSupported('cli_codex')).toBe(true)
      expect(service.hostToolsSupported('cli_zcode')).toBe(false)
      expect(service.hostToolsSupported('cli_claude')).toBe(false)
      expect(service.hostToolsSupported('not_a_runtime')).toBe(false)
    } finally {
      service.closeAll()
      store.close()
    }
  })

  it('宿主 MCP 总开关关着时一律为假（ADE_DISABLE_ADE_MCP 的语义）', () => {
    const { service, store } = makeService({ mcpEnabled: false })
    try {
      expect(service.hostToolsSupported('cli_dsh')).toBe(false)
      expect(service.hostToolsSupported('cli_codex')).toBe(false)
    } finally {
      service.closeAll()
      store.close()
    }
  })
})
