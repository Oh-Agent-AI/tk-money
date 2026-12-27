import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CodexAppServerSession } from '../agent-session/legacy/codex-app-server-session'
import { ZCodeAppServerSession } from '../agent-session/zcode-app-server-session'
import { DshAcpSession } from '../runtime/dsh-acp-client'
import type { ProcessSupervisorVerdict } from '../runtime/process-supervisor'

describe('P5 resident driver stop verdict integration', () => {
  it.each([
    ['Codex', (dir: string) => new CodexAppServerSession({ workDir: dir, logPath: join(dir, 'codex.log') })],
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
