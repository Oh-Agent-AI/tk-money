import { describe, expect, it } from 'vitest'
import {
  AGENT_SESSION_RUNTIMES,
  CLI_RESUME_RUNTIMES,
  isResumableCliRuntime,
  isSessionCapableRuntime,
  isSessionDriverRuntime,
  NATIVE_SESSION_RUNTIME_IDS,
  RUNTIME_DESCRIPTORS,
  RUNTIME_PROVIDER_IDS,
  runtimeSessionAttachment,
  runtimeToolChannel,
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
      'cli_kimi',
      'cli_mmx',
      'local_builtin'
    ])
    expect([...CONTRACT_PROVIDER_IDS]).toEqual([...RUNTIME_PROVIDER_IDS])
    expect([...CONTRACT_NATIVE_IDS]).toEqual([...NATIVE_SESSION_RUNTIME_IDS])
    for (const descriptor of Object.values(RUNTIME_DESCRIPTORS)) {
      expect(Object.keys(descriptor).every((key) =>
        key === 'sessionAttachment' || key === 'driverKind' || key === 'sessionOrder' ||
        key === 'toolChannel')).toBe(true)
      expect('toolChannel' in descriptor).toBe(true)
      expect('verified' in descriptor).toBe(false)
    }
  })

  it('derives the session runtime lists with identical values and order', () => {
    expect([...SESSION_DRIVER_RUNTIMES]).toEqual([
      'cli_dsh',
      'cli_mcode',
      'cli_codex',
      'cli_agy',
      'cli_kimi',
      'cli_zcode'
    ])
    expect([...CLI_RESUME_RUNTIMES]).toEqual([])
    expect([...AGENT_SESSION_RUNTIMES]).toEqual([
      'cli_dsh',
      'cli_mcode',
      'cli_codex',
      'cli_agy',
      'cli_kimi',
      'cli_zcode'
    ])
    expect([...NATIVE_SESSION_RUNTIME_IDS]).toEqual([
      'cli_dsh',
      'cli_mcode',
      'cli_codex',
      'cli_agy',
      'cli_kimi',
      'cli_zcode'
    ])
    expect((CLI_RESUME_RUNTIMES as readonly string[]).includes('cli_mcode')).toBe(false)
    expect((CLI_RESUME_RUNTIMES as readonly string[]).includes('cli_agy')).toBe(false)
    expect((CLI_RESUME_RUNTIMES as readonly string[]).includes('cli_zcode')).toBe(false)
  })

  it('keeps topology predicates structural and fail closed for unknown ids', () => {
    expect(isSessionDriverRuntime('cli_dsh')).toBe(true)
    expect(isSessionDriverRuntime('cli_mcode')).toBe(true)
    expect(isSessionDriverRuntime('cli_codex')).toBe(true)
    expect(isSessionDriverRuntime('cli_agy')).toBe(true)
    expect(isSessionDriverRuntime('cli_kimi')).toBe(true)
    expect(isSessionDriverRuntime('cli_zcode')).toBe(true)
    expect(isResumableCliRuntime('cli_zcode')).toBe(false)
    expect(RUNTIME_DESCRIPTORS.cli_zcode.driverKind).toBe('zcode_app_server')
    expect(isSessionCapableRuntime('cli_zcode')).toBe(true)
    expect(isSessionCapableRuntime('cli_agy')).toBe(true)
    expect(isSessionCapableRuntime('cli_claude')).toBe(false)
    expect(isSessionCapableRuntime('unknown_runtime')).toBe(false)
    expect(runtimeSessionAttachment('cli_codex')).toBe('persistent')
    expect(runtimeSessionAttachment('cli_agy')).toBe('persistent')
    expect(runtimeSessionAttachment('cli_kimi')).toBe('persistent')
    expect(runtimeSessionAttachment('cli_zcode')).toBe('persistent')
    expect(runtimeSessionAttachment('local_builtin')).toBe('none')
    expect(runtimeSessionAttachment('unknown_runtime')).toBe('none')
  })

  it('names the tool channel per protocol family and fails closed for unknown ids', () => {
    // 只有协议上能挂宿主工具的运行时才有通道；写了通道不等于已经接好
    expect(runtimeToolChannel('cli_dsh')).toBe('session')
    expect(runtimeToolChannel('cli_mcode')).toBe('session')
    expect(runtimeToolChannel('cli_codex')).toBe('thread_config')
    expect(runtimeToolChannel('cli_agy')).toBe('session')
    expect(runtimeToolChannel('cli_kimi')).toBe('session')
    expect(runtimeToolChannel('cli_zcode')).toBe('none')
    expect(runtimeToolChannel('unknown_runtime')).toBe('none')
    // 没有会话的运行时不可能挂工具
    for (const id of RUNTIME_PROVIDER_IDS) {
      if (runtimeSessionAttachment(id) === 'none') {
        expect(runtimeToolChannel(id)).toBe('none')
      }
    }
  })
})
