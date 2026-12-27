import { describe, expect, it } from 'vitest'
import { windowsCodexExecutable } from '../agent-interaction/windows-codex'

describe('Windows Codex launch for the pinned single-executable sidecar', () => {
  const command = {
    executable: 'C:/Program Files/node.exe',
    prefixArgs: ['C:/User Apps/npm/node_modules/@openai/codex/bin/codex.js'],
    resolvedPath: 'C:/User Apps/npm/codex.cmd'
  }
  it('keeps native executables', () => {
    const exe = 'C:/User Apps/codex.exe'
    expect(windowsCodexExecutable({ executable: exe, resolvedPath: exe, prefixArgs: [] })).toBe(exe)
  })
  it.each([['x64','x86_64'], ['arm64','aarch64']])('locates the matching %s payload', (arch, cpu) => {
    const payload = ('C:/User Apps/npm/node_modules/@openai/codex-win32-' + arch +
      '/vendor/' + cpu + '-pc-windows-msvc/codex/codex.exe').replaceAll('/', '\\')
    expect(windowsCodexExecutable(command, arch, path => path === payload)).toBe(payload)
  })
  it('rejects missing payloads and arbitrary scripts', () => {
    expect(() => windowsCodexExecutable(command, 'x64', () => false)).toThrow(/codex.exe/)
    expect(() => windowsCodexExecutable({ ...command, prefixArgs: ['C:/other.js'] }, 'x64', () => true)).toThrow()
  })
})
