import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_CAPABILITY_KEYS,
  resolveAgentCapability,
  verifiedAgentCapabilityKeys,
  type AgentCapabilityKey,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import { DshAcpSession, dshAcpSessionCapabilitySnapshot, DSH_ACP_SESSION_ADAPTER_VERSION } from '../runtime/dsh-acp-client'
import {
  CodexAppServerSession,
  codexAppServerSessionCapabilitySnapshot,
  CODEX_APP_SERVER_SESSION_ADAPTER_VERSION
} from '../agent-session/codex-app-server-session'
import {
  CliResumeSession,
  cliResumeSessionCapabilitySnapshot,
  CLI_RESUME_SESSION_ADAPTER_VERSION
} from '../agent-session/cli-resume-session'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function stateOf(snapshot: AgentCapabilitySnapshot, key: AgentCapabilityKey): string {
  return resolveAgentCapability(snapshot, key).state
}

function expectNoVerifiedClaims(snapshot: AgentCapabilitySnapshot): void {
  expect(verifiedAgentCapabilityKeys(snapshot)).toEqual([])
  for (const claim of snapshot.claims) {
    expect(claim.state).not.toBe('verified')
  }
}

describe('agent-session capability passports (driver declarations)', () => {
  it('DshAcpSession declares honest ACP claims for both cli_dsh and cli_mcode', () => {
    const dir = tempDir('tk-money-cap-dsh-')
    const dsh = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: dir,
      logPath: join(dir, 'dsh.log')
    })
    const mcode = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'mcode.log')
    })

    // Legacy self-report stays byte-for-byte compatible for existing callers.
    expect(dsh.capabilities).toEqual({ streams: true, structuredOutput: false })
    expect(mcode.capabilities).toEqual({ streams: true, structuredOutput: false })
    expect(dsh.capabilityPassport).toEqual(dshAcpSessionCapabilitySnapshot('cli_dsh'))
    expect(mcode.capabilityPassport).toEqual(dshAcpSessionCapabilitySnapshot('cli_mcode'))

    for (const [snapshot, runtimeId] of [
      [dsh.capabilityPassport, 'cli_dsh'],
      [mcode.capabilityPassport, 'cli_mcode']
    ] as const) {
      expect(snapshot.runtimeId).toBe(runtimeId)
      expect(snapshot.adapterVersion).toBe(DSH_ACP_SESSION_ADAPTER_VERSION)
      expect(snapshot.claims).toHaveLength(AGENT_CAPABILITY_KEYS.length)
      expectNoVerifiedClaims(snapshot)

      // ACP cannot produce structured output.
      expect(stateOf(snapshot, 'structured_output')).toBe('unsupported')
      // DSH-02 real acceptance: session/cancel stops only the root turn and ACP
      // usage_update is root context occupancy, never tree usage/token/cost.
      expect(stateOf(snapshot, 'cancel.descendants')).toBe('unsupported')
      expect(stateOf(snapshot, 'usage.tree')).toBe('unsupported')
      expect(stateOf(snapshot, 'usage.cost')).toBe('unsupported')
      expect(stateOf(snapshot, 'attachments.image')).toBe('unsupported')

      // Implemented code paths still await a host verification record.
      expect(stateOf(snapshot, 'structured_output')).not.toBe('verified')
      expect(stateOf(snapshot, 'events.stream')).toBe('unverified')
      expect(stateOf(snapshot, 'native_session')).toBe('unverified')
      expect(stateOf(snapshot, 'session.resume')).toBe('unverified')
      expect(stateOf(snapshot, 'cancel.turn')).toBe('unverified')
      expect(stateOf(snapshot, 'usage.turn')).toBe('unverified')
      expect(stateOf(snapshot, 'mcp.stdio')).toBe('unverified')
      expect(stateOf(snapshot, 'mcp.http')).toBe('unverified')
      // HC-09/HC-16: no DSH/mcode workspace isolation record.
      expect(stateOf(snapshot, 'tools.workspace')).toBe('unverified')
    }
  })

  it('CodexAppServerSession keeps its legacy booleans but does not borrow HC-16 workspace verification', () => {
    const dir = tempDir('tk-money-cap-codex-')
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'codex.log')
    })
    expect(session.capabilities).toEqual({ streams: true, structuredOutput: true })
    expect(session.capabilityPassport).toEqual(codexAppServerSessionCapabilitySnapshot())

    const snapshot = session.capabilityPassport!
    expect(snapshot.runtimeId).toBe('cli_codex')
    expect(snapshot.adapterVersion).toBe(CODEX_APP_SERVER_SESSION_ADAPTER_VERSION)
    expect(snapshot.claims).toHaveLength(AGENT_CAPABILITY_KEYS.length)
    expectNoVerifiedClaims(snapshot)

    // outputSchema is passed through, but this fingerprint has no host verification record.
    expect(stateOf(snapshot, 'structured_output')).toBe('unverified')
    expect(stateOf(snapshot, 'native_session')).toBe('unverified')
    expect(stateOf(snapshot, 'session.resume')).toBe('unverified')
    expect(stateOf(snapshot, 'events.stream')).toBe('unverified')
    expect(stateOf(snapshot, 'cancel.turn')).toBe('unverified')
    expect(stateOf(snapshot, 'usage.turn')).toBe('unverified')
    // The app-server session is read-only and has no MCP injection / image input.
    expect(stateOf(snapshot, 'cancel.descendants')).toBe('unsupported')
    expect(stateOf(snapshot, 'usage.tree')).toBe('unsupported')
    expect(stateOf(snapshot, 'usage.cost')).toBe('unsupported')
    expect(stateOf(snapshot, 'mcp.stdio')).toBe('unsupported')
    expect(stateOf(snapshot, 'mcp.http')).toBe('unsupported')
    expect(stateOf(snapshot, 'attachments.image')).toBe('unsupported')
    // HC-16's verified `cli_codex` workspace record is for a different adapter
    // (cli-runner), so the session driver must not claim tools.workspace verified.
    expect(stateOf(snapshot, 'tools.workspace')).toBe('unverified')
    expect(resolveAgentCapability(snapshot, 'tools.workspace').verified).toBe(false)
  })

  it('CliResumeSession declares the final-JSON-only shape and no unearned verified capability', () => {
    const dir = tempDir('tk-money-cap-resume-')
    const zcode = new CliResumeSession({
      runtimeId: 'cli_zcode',
      workDir: dir,
      logPath: join(dir, 'zcode.log')
    })
    const mcode = new CliResumeSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'mcode.log')
    })

    expect(zcode.capabilities).toEqual({ streams: false, structuredOutput: false })
    expect(mcode.capabilities).toEqual({ streams: false, structuredOutput: false })
    expect(zcode.capabilityPassport).toEqual(cliResumeSessionCapabilitySnapshot('cli_zcode'))
    expect(mcode.capabilityPassport).toEqual(cliResumeSessionCapabilitySnapshot('cli_mcode'))

    for (const [snapshot, runtimeId] of [
      [zcode.capabilityPassport, 'cli_zcode'],
      [mcode.capabilityPassport, 'cli_mcode']
    ] as const) {
      expect(snapshot.runtimeId).toBe(runtimeId)
      expect(snapshot.adapterVersion).toBe(CLI_RESUME_SESSION_ADAPTER_VERSION)
      expect(snapshot.claims).toHaveLength(AGENT_CAPABILITY_KEYS.length)
      expectNoVerifiedClaims(snapshot)

      // The driver only parses final stdout JSON after the process exits.
      expect(stateOf(snapshot, 'structured_output')).toBe('unsupported')
      expect(stateOf(snapshot, 'events.stream')).toBe('unsupported')
      expect(stateOf(snapshot, 'cancel.turn')).toBe('unsupported')
      expect(stateOf(snapshot, 'cancel.descendants')).toBe('unsupported')
      expect(stateOf(snapshot, 'usage.turn')).toBe('unsupported')
      expect(stateOf(snapshot, 'usage.tree')).toBe('unsupported')
      expect(stateOf(snapshot, 'usage.cost')).toBe('unsupported')
      expect(stateOf(snapshot, 'mcp.stdio')).toBe('unsupported')
      expect(stateOf(snapshot, 'mcp.http')).toBe('unsupported')
      expect(stateOf(snapshot, 'attachments.image')).toBe('unsupported')
      // CLI-level --resume/--session exists, but no host verification record yet.
      expect(stateOf(snapshot, 'native_session')).toBe('unverified')
      expect(stateOf(snapshot, 'session.resume')).toBe('unverified')
      expect(stateOf(snapshot, 'tools.workspace')).toBe('unverified')
    }
  })
})
