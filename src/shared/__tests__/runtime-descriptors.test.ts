import { describe, expect, it } from 'vitest'
import {
  AGENT_SESSION_RUNTIMES,
  CLI_RESUME_RUNTIMES,
  isSessionCapableRuntime,
  isSessionDriverRuntime,
  NATIVE_SESSION_RUNTIME_IDS,
  RUNTIME_DESCRIPTORS,
  RUNTIME_PROVIDER_IDS,
  runtimeSessionAttachment,
  SESSION_DRIVER_RUNTIMES
} from '../runtime-descriptors'
import {
  NATIVE_SESSION_RUNTIME_IDS as CONTRACT_NATIVE_IDS,
  RUNTIME_PROVIDER_IDS as CONTRACT_PROVIDER_IDS
} from '../execution-contract'

describe('CLEANUP-02 shared Runtime descriptor table', () => {
  it('exhaustively describes every canonical Runtime id in the historical order', () => {
    expect(Object.keys(RUNTIME_DESCRIPTORS)).toEqual([...RUNTIME_PROVIDER_IDS])
    expect([...RUNTIME_PROVIDER_IDS]).toEqual([
      'cli_agy',
      'cli_codex',
      'cli_claude',
      'cli_gemini',
      'cli_dsh',
      'cli_mcode',
      'cli_zcode',
      'cli_mmx',
      'local_builtin'
    ])
    expect([...CONTRACT_PROVIDER_IDS]).toEqual([...RUNTIME_PROVIDER_IDS])
    expect([...CONTRACT_NATIVE_IDS]).toEqual([...NATIVE_SESSION_RUNTIME_IDS])
    for (const descriptor of Object.values(RUNTIME_DESCRIPTORS)) {
      expect(Object.keys(descriptor).every((key) =>
        key === 'sessionAttachment' || key === 'driverKind' || key === 'sessionOrder')).toBe(true)
      expect('verified' in descriptor).toBe(false)
    }
  })

  it('derives the session runtime lists with identical values and order', () => {
    expect([...SESSION_DRIVER_RUNTIMES]).toEqual(['cli_dsh', 'cli_mcode', 'cli_codex'])
    expect([...CLI_RESUME_RUNTIMES]).toEqual(['cli_zcode'])
    expect([...AGENT_SESSION_RUNTIMES]).toEqual(['cli_dsh', 'cli_mcode', 'cli_codex', 'cli_zcode'])
    expect([...NATIVE_SESSION_RUNTIME_IDS]).toEqual([
      'cli_dsh',
      'cli_mcode',
      'cli_codex',
      'cli_zcode'
    ])
    expect((CLI_RESUME_RUNTIMES as readonly string[]).includes('cli_mcode')).toBe(false)
  })

  it('keeps topology predicates structural and fail closed for unknown ids', () => {
    expect(isSessionDriverRuntime('cli_dsh')).toBe(true)
    expect(isSessionDriverRuntime('cli_mcode')).toBe(true)
    expect(isSessionDriverRuntime('cli_codex')).toBe(true)
    expect(isSessionDriverRuntime('cli_zcode')).toBe(false)
    expect(isSessionCapableRuntime('cli_zcode')).toBe(true)
    expect(isSessionCapableRuntime('cli_agy')).toBe(false)
    expect(isSessionCapableRuntime('unknown_runtime')).toBe(false)
    expect(runtimeSessionAttachment('cli_codex')).toBe('persistent')
    expect(runtimeSessionAttachment('cli_zcode')).toBe('resumable_cli')
    expect(runtimeSessionAttachment('local_builtin')).toBe('none')
    expect(runtimeSessionAttachment('unknown_runtime')).toBe('none')
  })
})
