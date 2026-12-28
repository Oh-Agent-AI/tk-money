import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import type { ResolvedCommand } from '../runtime/cli-detector'

// The AIE Codex launcher accepts one executable, without a shell or prefix arguments.
// Resolve only the same npm installation's official native payload.
export function windowsCodexExecutable(
  command: ResolvedCommand,
  arch: string = process.arch,
  exists: (path: string) => boolean = existsSync
): string {
  if (!command.prefixArgs.length && /\.exe$/i.test(command.executable)) return command.executable
  const entry = command.prefixArgs[0]
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null
  if (cpu && command.prefixArgs.length === 1 && entry && win32.isAbsolute(entry)
    && /[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.(?:m?js|cjs)$/i.test(entry)) {
    const root = win32.dirname(win32.dirname(entry))
    const vendor = win32.join('vendor', cpu + '-pc-windows-msvc', 'bin', 'codex.exe')
    const pkg = 'codex-win32-' + arch
    const candidates = [
      win32.join(root, 'node_modules', '@openai', pkg, vendor),
      win32.join(win32.dirname(root), pkg, vendor),
      win32.join(root, vendor)
    ]
    const native = candidates.find(exists)
    if (native) return native
  }
  throw new Error('未找到可直接启动的 Windows codex.exe，请安装原生 Codex 或修复 @openai/codex 的平台依赖')
}
