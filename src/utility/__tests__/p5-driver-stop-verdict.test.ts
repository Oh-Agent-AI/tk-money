import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AgentInteractionSessionDriver } from '../agent-interaction/session-driver'
import type { AgentInteractionClient } from '../agent-interaction/client'
import { ZCodeAppServerSession } from '../agent-session/zcode-app-server-session'
import { mustHoldResourcesForRunStop } from '../agent-session/stop-result'
import { DshAcpSession } from '../runtime/dsh-acp-client'
import type { ProcessSupervisorVerdict } from '../runtime/process-supervisor'

describe('P5 resident driver stop verdict integration', () => {
  it.each(['unknown', 'requested', 'process_exited', 'tree_cleared'])('Codex AIE stop receipt %s', async (state) => {
    const processStop = vi.fn().mockResolvedValue({ state })
    const client = { setHandlers: vi.fn(), processStop } as unknown as AgentInteractionClient
    const driver = new AgentInteractionSessionDriver({ client, hostSessionId: 'stop', generation: 'g1', workDir: tmpdir() })
    const result = await driver.stopOwnedProcess()
    expect(processStop).toHaveBeenCalledOnce()
    expect(result.descendants === 'released').toBe(state === 'tree_cleared')
    // H5 / SPEC 4.3：只有 tree_cleared 确认整树停止并允许释放资源；process_exited 仅证明根退出
    expect(result.confirmed).toBe(state === 'tree_cleared')
    expect(mustHoldResourcesForRunStop(result)).toBe(state !== 'tree_cleared')
    if (state === 'process_exited') {
      expect(result.processExited).toBe(true)
      expect(result.descendants).toBe('not_verified')
    }
  })

  it.each([
    ['ACP', (dir: string) => new DshAcpSession({ runtimeId: 'cli_dsh', workDir: dir, logPath: join(dir, 'acp.log') })],
    ['ZCode', (dir: string) => new ZCodeAppServerSession({ runtimeId: 'cli_zcode', workDir: dir, logPath: join(dir, 'zcode.log') })]
  ])('%s does not confirm isolation while descendants survive or remain unknown', async (_label, create) => {
    for (const treeCleared of [false, null] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'tk-driver-stop-verdict-'))
      try {
        const session = create(dir)
        const verdict: ProcessSupervisorVerdict = {
          rootExited: true,
          treeCleared,
          outcome: treeCleared === false ? 'timeout' : 'unknown',
          detail: treeCleared === false ? 'descendant survived' : 'tree verification incomplete',
          exitCode: 0,
          signalCode: null
        }
        const stop = vi.fn().mockResolvedValue(verdict)
        const internal = session as unknown as {
          closed: boolean
          child: { pid: number; exitCode: number; signalCode: null }
          supervisor: { stop: typeof stop }
        }
        internal.closed = true
        internal.child = { pid: 999999, exitCode: 0, signalCode: null }
        internal.supervisor = { stop }

        const result = await session.stopOwnedProcess()
        expect(stop).toHaveBeenCalledWith('stopOwnedProcess')
        expect(result).toMatchObject({
          outcome: treeCleared === false ? 'timeout' : 'unknown',
          confirmed: false,
          descendants: 'unknown',
          processExited: true
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
