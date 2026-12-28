import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import type { AdeMcpClientHandshake } from '../mcp/ade-mcp-host'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 }) } catch { /* ignore */ }
  }
})

describe('TK-Money AgentInteractionRuntimeHost ↔ real AIE sidecar ACP host/mcp/handshake loop', () => {
  it.runIf(Boolean(resolveLockedSidecarEntry()))(
    'binds protocolSessionId to business mcpSessionId, answers ACP handshake evidence and reaches hostMcpStatus ready',
    async () => {
      const entry = resolveLockedSidecarEntry()!
      const fakeAcp = join(__dirname, 'helpers', 'handshake-acp.mjs')

      const dir = mkdtempSync(join(tmpdir(), 'tk-aie-acp-hs-'))
      tempDirs.push(dir)
      const workDir = join(dir, 'work')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(workDir, { recursive: true })
      const fakeLog = join(dir, 'fake-acp-wire.jsonl')

      const handshakeCalls: string[] = []
      const evidence: AdeMcpClientHandshake = {
        initializeSeen: true,
        initializedNotificationSeen: true,
        toolsListSeen: true,
        initializeAt: new Date().toISOString(),
        initializedNotificationAt: new Date().toISOString(),
        toolsListAt: new Date().toISOString(),
        toolNamesCount: 4,
        lastToolNames: ['ade_project_read', 'ade_context_search', 'ade_context_read', 'ade_context_search'],
        lastSeenAt: new Date().toISOString(),
        methods: ['initialize', 'tools/list']
      }

      const runtimeHost = new AgentInteractionRuntimeHost({
        processManagerOptions: {
          entryPath: entry,
          enforceHashForEntryPath: true,
          allowEnvOverride: false,
          env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
          extraEnv: {
            AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({
              cli_dsh: {
                executable: process.execPath,
                args: [fakeAcp, '--profile', 'acp'],
                env: { FAKE_ACP_LOG_FILE: fakeLog, FAKE_ACP_GENERIC_MODELS: '1' },
                envPolicy: 'isolated'
              }
            })
          }
        },
        onMcpHandshake: (mcpSessionId) => {
          handshakeCalls.push(mcpSessionId)
          return mcpSessionId === 'mcp-business-77' ? evidence : null
        }
      })

      try {
        const driver = await runtimeHost.createDriver({
          hostSessionId: 'dsh-hs-host-1',
          generation: 'g1',
          workDir,
          runtimeId: 'cli_dsh',
          mcpSessionId: 'mcp-business-77',
          mcpServers: [{ name: 'tk-money-ade', url: 'http://127.0.0.1:4545/mcp', token: 'tok-secret-should-not-leak' }],
          hostMcpSettleTimeoutMs: 4_000,
          onPermission: async () => null
        })

        const started = await driver.start()
        expect(started.sessionId).toBeTruthy()
        expect(handshakeCalls.length).toBeGreaterThanOrEqual(1)
        expect(handshakeCalls).toContain('mcp-business-77')
        expect(driver.hostMcpStatus).toBe('ready')

        // Tool-prompt gate passes once handshake is verified ready
        const sendReceipt = await driver.prompt('ping after mcp ready', { timeoutMs: 15_000, attemptId: 'att-acp-1' })
        expect(sendReceipt.stopReason).toBe('end_turn')

        const close = await driver.closeSession({ timeoutMs: 6_000 })
        expect(close.confirmed).toBe(true)
        expect(close.descendants).toBe('released')

        const fakeWire = existsSync(fakeLog) ? readFileSync(fakeLog, 'utf8') : ''
        expect(fakeWire).toContain('session/new')
        expect(fakeWire).not.toContain('host-only-unrelated')
      } finally {
        await runtimeHost.stop()
      }
    },
    45_000
  )
})
