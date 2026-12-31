import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join, win32 } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { windowsCodexExecutable } from '../agent-interaction/windows-codex'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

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

  it.each([['x64', 'x86_64'], ['arm64', 'aarch64']])('locates the matching %s payload under official vendor/<triple>/bin/codex.exe', (arch, cpu) => {
    const payload = ('C:/User Apps/npm/node_modules/@openai/codex-win32-' + arch +
      '/vendor/' + cpu + '-pc-windows-msvc/bin/codex.exe').replaceAll('/', '\\')
    expect(windowsCodexExecutable(command, arch, path => path === payload)).toBe(payload)
  })

  it('rejects missing payloads, non-official nested codex/ layout and arbitrary scripts', () => {
    expect(() => windowsCodexExecutable(command, 'x64', () => false)).toThrow(/codex\.exe/)
    // 旧错误路径 vendor/<triple>/codex/codex.exe 存在但 bin/codex.exe 不存在时，不得误认（官方实际在 bin/ 下）
    const wrongLayout = /vendor[\\/][^\\/]+[\\/]codex[\\/]codex\.exe$/
    expect(() => windowsCodexExecutable(command, 'x64', (p) => wrongLayout.test(p))).toThrow()
    expect(() => windowsCodexExecutable({ ...command, prefixArgs: ['C:/other.js'] }, 'x64', () => true)).toThrow()
  })

  // 在真实磁盘目录树（三种官方依赖布局）上验证，mock exists 改为只做路径分隔符转换后查真实文件系统
  it('finds real codex.exe on disk across nested, hoisted-scoped and package-vendor layouts (and rejects missing bin layout)', () => {
    const toReal = (p: string): string => p.replace(/\\/g, '/')
    const realExists = (p: string): boolean => {
      return existsSync(toReal(p))
    }

    const cases = [
      (base: string) => `${base}/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe`,
      (base: string) => `${base}/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe`,
      (base: string) => `${base}/node_modules/@openai/codex/vendor/x86_64-pc-windows-msvc/bin/codex.exe`
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const dir = mkdtempSync(join(tmpdir(), `win-codex-layout-${i}-`))
      dirs.push(dir)
      // 三个案例各自独立目录，统一包名基准（entry 里写 case 的实际根）
      const caseEntry = `${dir}/node_modules/@openai/codex/bin/codex.js`
      const caseCmd = { executable: `${dir}/node.exe`, prefixArgs: [caseEntry], resolvedPath: `${dir}/codex.cmd` }
      const nativeReal = cases[i](dir)
      mkdirSync(path.dirname(nativeReal), { recursive: true })
      writeFileSync(nativeReal, 'MZ')
      // 同时放一个错误子目录布局 codex/codex.exe，确保优先/正确识别的是 bin/codex.exe
      const wrongReal = nativeReal.replace('/bin/codex.exe', '/codex/codex.exe')
      mkdirSync(path.dirname(wrongReal), { recursive: true })
      writeFileSync(wrongReal, 'MZ-WRONG')

      const found = windowsCodexExecutable(caseCmd, 'x64', realExists)
      expect(toReal(found)).toBe(toReal(nativeReal))
    }
    expect(win32.join('vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')).toBe('vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe')
  })
})
